/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { workerHelpNativeRequestId, type WorkerHelpState } from '../core/worker-help.ts'
import { pendingStatusRequest, statusInput } from '../core/tickets.ts'
import { key, latestAssignment, liveTicket, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketInput, Trigger }
  from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { queueReport, resultRelay } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { until } from './background.ts'
import { localExecutorNative } from './native.ts'
import type { ExecutorNativePort, NativeSession } from '../app/runtime-ports.ts'
import { type DelegationViewProvider, delegationTaskCard, formatUserAuthorizationContext } from '../sources/delegation-context.ts'
import { UserContextSchema } from '../jarvis-gateway/contracts.ts'

const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Only the assignment launch may have follow-ups waiting behind it at native admission. */
export const assignmentRequestId = (ticket: Ticket, assignment: Assignment): string =>
  ticket.assignments.length > 1 ? `assignment:${ticket.id}:${assignment.id}` : `assignment:${ticket.id}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, server-guided cooldown waits, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_COOLDOWN_TRIES = 4, TRANSIENT_BACKOFF_MS = 15_000
/** Safety buffer added past a server-reported retry deadline, and maximum delay honored from an error hint. */
const RETRY_HINT_BUFFER_MS = 5_000, MAX_RETRY_HINT_MS = 10 * 60_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
// A job label is ordinarily the first line of the command. It can contain
// credentials, shell substitutions or model instructions. Keep a stable
// identity and only display simple, argument-free package script names.
function jobEvidenceName({ id, name }: { id: string; name: string }): string {
  if (!/^[a-zA-Z0-9_.:-]{1,96}$/.test(id)) return key('job', id)
  const label = name.startsWith(id) ? name.slice(id.length) : ''
  return /^ \((?:npm|pnpm|yarn|bun) (?:run )?(?:test|dev|build|start|lint|typecheck|check)\)$/.test(label) ? name : id
}
/** Failed native waits switch to status checks after these retries. A person's server may legitimately run indefinitely. */
const JOB_WAIT_RETRIES_MS = [250, 1000, 2500]
const CONTINUE_WORK = 'The previous turn ended with no managed background work. The status-only request, if any, is over. '
  + 'Check the current assignment, workspace and external results first. Never repeat a completed or uncertain operation. '
  + 'Continue only unfinished work within the existing mandate. Report the result or the concrete blocker with orchestrator_report.'
const SHELL_UNCERTAIN = '上次命令的执行结果尚未核实，已暂停自动续做。请先核对作业和外部结果，确认安全后再重试。'
const nativeCommitPending = (error: unknown): boolean => error instanceof Error && error.name === 'NativeCommitPending'
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * Preparation may have external effects. Await an explicit retry instead of replaying a partially completed command.
 */
class PrepareFailed extends Error {}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4]|529)\\b'].join('|'), 'i')
function errorFields(error: unknown): { name?: string; message?: string; code?: string; status?: number } | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const record = error as { name?: unknown; message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown }
  const status = typeof record.status === 'number' && Number.isFinite(record.status) ? record.status
    : typeof record.statusCode === 'number' && Number.isFinite(record.statusCode) ? record.statusCode : undefined
  return {
    ...(typeof record.name === 'string' && record.name ? { name: record.name } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(record.code !== undefined && record.code !== null && String(record.code) ? { code: String(record.code) } : {}),
    ...(status !== undefined ? { status } : {}),
  }
}
/** Formats Error instances, plain serialized error objects from IPC, or arbitrary thrown values without returning `[object Object]`. */
export function formatError(error: unknown): string {
  if (error instanceof Error) return String(error)
  const fields = errorFields(error)
  if (fields?.message !== undefined) {
    const base = fields.name ? `${fields.name}: ${fields.message}` : fields.message
    return base || fields.name || 'Unknown error'
  }
  if (error !== null && typeof error === 'object') {
    try { return JSON.stringify(error) } catch { return String(error) }
  }
  return String(error)
}
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const fields = errorFields(error)
  if (fields?.status !== undefined) return fields.status === 408 || fields.status === 429 || fields.status >= 500
  const text = fields && (fields.name || fields.message !== undefined || fields.code)
    ? `${fields.name ?? ''} ${fields.message ?? ''} ${fields.code ?? ''}`
    : String(error)
  return PASSING.test(text)
}
function retryAfterHintMs(error: unknown, nowMs: number): number | undefined {
  if (error !== null && typeof error === 'object') {
    const record = error as { retryAfterMs?: unknown; retryAfter?: unknown }
    if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs) && record.retryAfterMs > 0) {
      return Math.ceil(record.retryAfterMs)
    }
    if (typeof record.retryAfter === 'number' && Number.isFinite(record.retryAfter) && record.retryAfter > 0) {
      return Math.ceil(record.retryAfter * 1000)
    }
    if (typeof record.retryAfter === 'string') {
      const trimmed = record.retryAfter.trim()
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const seconds = Number(trimmed)
        if (seconds > 0) return Math.ceil(seconds * 1000)
      } else if (trimmed) {
        const parsed = Date.parse(trimmed)
        if (Number.isFinite(parsed) && parsed > nowMs) return parsed - nowMs + RETRY_HINT_BUFFER_MS
      }
    }
  }
  const text = formatError(error)
  const wallMatch = /\bnot asked again before\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*UTC([+-]\d{1,2})(?::(\d{2}))?\b/i.exec(text)
  if (wallMatch) {
    const hasSeconds = wallMatch[3] !== undefined
    const offsetRaw = wallMatch[4] ?? ''
    const hour = Number(wallMatch[1]), minute = Number(wallMatch[2]), second = Number(wallMatch[3] ?? 0)
    const offsetSign = offsetRaw.startsWith('-') ? -1 : 1
    const offsetHour = Math.abs(Number(offsetRaw)), offsetMinute = Number(wallMatch[5] ?? 0)
    if (hour <= 23 && minute <= 59 && second <= 59 && offsetHour <= 14 && offsetMinute <= 59) {
      const offsetMinutes = offsetSign * (offsetHour * 60 + offsetMinute)
      const localNow = new Date(nowMs + offsetMinutes * 60_000)
      let targetUtcMs = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), hour, minute, second) - offsetMinutes * 60_000
      if (!hasSeconds) targetUtcMs += 60_000
      if (targetUtcMs <= nowMs - 12 * 3_600_000) targetUtcMs += 24 * 3_600_000
      else if (targetUtcMs > nowMs + 12 * 3_600_000) targetUtcMs -= 24 * 3_600_000
      const delta = targetUtcMs - nowMs
      if (delta > 0) return delta + RETRY_HINT_BUFFER_MS
    }
  }
  const relMatch = /\b(?:retry[- ]after|try again in)\s*:?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?)\b/i.exec(text)
  if (relMatch) {
    const value = Number(relMatch[1]), unit = (relMatch[2] ?? '').toLowerCase()
    const factor = unit.startsWith('ms') || unit.startsWith('millisecond') ? 1
      : unit.startsWith('m') ? 60_000 : 1000
    const ms = value * factor
    if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms) + RETRY_HINT_BUFFER_MS
  }
  return undefined
}
/** Computes the transient retry delay for `error` at attempt `tries`, honoring server cooldown hints up to `MAX_RETRY_HINT_MS`. */
export function transientRetryDelayMs(error: unknown, tries: number, nowMs = Date.now()): number {
  const base = TRANSIENT_BACKOFF_MS * 2 ** Math.max(0, tries - 1)
  const hint = retryAfterHintMs(error, nowMs)
  return hint !== undefined && hint > 0 ? Math.max(base, Math.min(hint, MAX_RETRY_HINT_MS)) : base
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** The Session always belongs to the ticket. Only repository mounts can be returned to the pool. */
export interface TicketWorkspace {
  managed: boolean
  repositories?: string[]
}
interface WorkspaceAttempt {
  ticket: Ticket
  assignment: Assignment
  controller: AbortController
  ready: Promise<TicketWorkspace>
  result?: TicketWorkspace
  stopBeforeRelease?: () => Promise<void>
  releasing?: Promise<void>
}
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  delegationView?: DelegationViewProvider
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  readonly native?: ExecutorNativePort
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted' | 'mayDeliverHelp' | 'pendingReview' | 'workerQuiet' | 'mayResumeWorker' | 'continuationAccepted' | 'supersedeContinuation' | 'blockRecovery'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'set' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'cancel'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds'> & Partial<Pick<Sessions, 'injectShellEvidence'>>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  workerEnvironment?(): Record<string, string | undefined>
  prepareCommand?(ticket: Ticket, configured: string): string
  allowDirectoryCommand?(ticket: Ticket): boolean
  prepareTicketWorkspace?(ticket: Ticket, assignment: Assignment, options: {
    signal: AbortSignal; prepareCommand: string; environment: Variable[]; prepareDirectory(): Promise<void>
  }): Promise<TicketWorkspace>
  releaseTicketWorkspace?(ticket: Ticket, assignment: Assignment, options?: { finalize: true }): Promise<void>
  workspaceContext?(ticket: Ticket): { kind: 'local' | 'github'; directory: string; repository?: string }
  /** False for an assignment owned by a configured child Executor, including during recovery. */
  localTicket?(ticket: Ticket): boolean
  prepareHandoff?(ticket: Ticket, assignment: Assignment, register: (verify: () => void) => void): Promise<unknown[]>
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/** Non-authoritative context label attached when a foreground Jarvis Gateway summary supplements a short user quote. */
export const GATEWAY_SUMMARY_NOTE = 'Foreground Jarvis summary of conversation context; background context only and does not expand user authorization beyond text.'
/** Authoritative label attached when explicit user-selected context tags or involvement policy accompany a real user turn. */
export const USER_AUTHORIZATION_NOTE = 'Explicit user-selected context tags and involvement policy attached to this real user turn; carries direct user authority alongside text.'
/** Extracts a bounded Jarvis Gateway summary when it differs from the trigger text, keeping non-Jarvis triggers untouched. */
export function gatewaySummaryFields(trigger: Trigger): { gateway_summary: string; gateway_summary_note: string } | Record<string, never> {
  if (trigger.source !== 'jarvis' || typeof trigger.meta.summary !== 'string') return {}
  const summary = trigger.meta.summary.trim()
  if (!summary || summary === trigger.text.trim()) return {}
  return { gateway_summary: summary.slice(0, 500), gateway_summary_note: GATEWAY_SUMMARY_NOTE }
}
const USER_AUTH_CHARS = 4000
/** Returns full formatted host-attested user context tags and involvement policy when attached to a Jarvis user turn. */
export function userAuthorizationText(trigger: Trigger): string | undefined {
  if (trigger.source !== 'jarvis' || trigger.meta.userContext === undefined) return undefined
  const parsed = UserContextSchema.safeParse(trigger.meta.userContext)
  if (!parsed.success) return undefined
  const formatted = formatUserAuthorizationContext(parsed.data)
  return formatted || undefined
}
/** Extracts host-attested user context tags and involvement policy when attached to a Jarvis user turn. */
export function userAuthorizationFields(trigger: Trigger): {
  user_authorization: string
  user_authorization_note: string
  user_authorization_chars?: number
  user_authorization_read?: string
} | Record<string, never> {
  const formatted = userAuthorizationText(trigger)
  if (!formatted) return {}
  return formatted.length <= USER_AUTH_CHARS
    ? { user_authorization: formatted, user_authorization_note: USER_AUTHORIZATION_NOTE }
    : {
        user_authorization: `${formatted.slice(0, USER_AUTH_CHARS)}…`,
        user_authorization_note: USER_AUTHORIZATION_NOTE,
        user_authorization_chars: formatted.length,
        user_authorization_read: `trigger/${trigger.id}/authorization`,
      }
}
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger,
  view?: Parameters<typeof delegationTaskCard>[1]) {
  const delegated = delegationTaskCard(trigger, view, 8000)
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...gatewaySummaryFields(trigger), ...userAuthorizationFields(trigger), ...link, ...(note ? { routing_note: note } : {}),
    ...(delegated ? { delegation: delegated } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'worker-help') return JSON.stringify({ kind: 'worker-help', ...input.answer,
    instructions: 'Parent response. Verify the dependency before use. Report progress with help_resolved=[id] after checking it.' })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): void {
    if (this.starting.has(ticketId)) return
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended. */
  free(ticketId: string): void { this.starting.delete(ticketId) }
  /** Snapshot of reservations so maintenance observes launches before their first model request. */
  reservations(): ReadonlyMap<string, 'launch' | 'wake' | 'person'> { return new Map(this.starting) }
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly native: ExecutorNativePort
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** Transient failure counts tried so far (blind attempts vs server-guided cooldown waits): keyed by `assignment.id` or `launch:<assignment.id>`. */
  private readonly transient = new Map<string, { attempts: number; cooldowns: number }>()
  /** Monotonic count of transient retry prompts scheduled per assignment so reset budgets never reuse a prompt request ID. */
  private readonly retryCount = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /** Never deliver into an interrupted Worker until the old native turn and inbox have been reconciled. */
  private readonly reconciling = new Set<string>()
  /** Staging this very prompt may emit running before its native acceptance callback. */
  private readonly admitting = new Map<string, { requestId: string; running: boolean }>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** Covers FIFO waiting, checkout, preparation and release, including before a Session exists. */
  private readonly workspaces = new Map<string, WorkspaceAttempt>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, {
    jobs: Set<string>; collect: AbortController; scanning: boolean; assignment: Assignment; stop: Promise<void> | undefined
  }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Whether startup `resume()` has reconciled pre-restart running assignments so replayed pre-resume `idle` events cannot prematurely settle interrupted turns. */
  private resumed = false
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    if (!!host.prepareTicketWorkspace !== !!host.releaseTicketWorkspace) throw new Error('Workspace preparation and release must be configured together')
    this.native = host.native ?? localExecutorNative(host.context)
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket, command: string, lifetime = this.host.lifetime): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const env = { ...this.host.workerEnvironment?.(), ...Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value])) }
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    signal.throwIfAborted()
    if (command) await this.native.runPrepare(command, dirname(directory), env, signal)
      .catch(async (error: unknown) => {
        // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
        await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : formatError(error)}`)
      })
    await mkdir(directory, { recursive: true })
    await this.native.verifyDirectory(directory, lifetime, env)
  }
  /** Resolve the current assignment's lease before consulting the legacy directory-exists rule. */
  private async prepareWorkspace(ticket: Ticket, assignment: Assignment, launch: boolean): Promise<TicketWorkspace> {
    const prior = this.workspaces.get(ticket.id)
    if (prior) {
      if (prior.controller.signal.aborted || prior.assignment.id !== assignment.id) {
        // A failed stop or release leaves the old lease fenced. Retry cleanup before
        // admitting another turn, even when the same assignment resumes after a pause.
        if (prior.controller.signal.aborted && !prior.releasing) await this.releaseWorkspace(prior.ticket, prior.assignment)
        throw new Later('Waiting for the previous workspace to close')
      }
      return prior.ready
    }
    const directory = ticket.execution?.directory
    if (!directory) throw new PrepareFailed('Missing ticket directory')
    const configured = this.host.store.settings().executor.prepare.trim()
    const command = this.host.prepareCommand?.(ticket, configured) ?? configured
    const controller = new AbortController()
    const signal = AbortSignal.any([this.host.lifetime, controller.signal])
    const prepareDirectory = () => this.prepareDirectory(ticket, command, signal)
    const prepare = async (): Promise<TicketWorkspace> => {
      signal.throwIfAborted()
      const result = this.host.prepareTicketWorkspace && await this.host.prepareTicketWorkspace(ticket, assignment, {
        prepareCommand: command, environment: this.host.environment(ticket), signal, prepareDirectory,
      })
      signal.throwIfAborted()
      if (result?.managed) {
        await this.native.verifyDirectory(directory, signal, { ...this.host.workerEnvironment?.(),
          ...Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value])) })
      } else if (launch && !await stat(directory).then(() => true, () => false)) {
        // Standalone GitHub and historical worktrees retain their original one-time directory setup.
        await this.prepareDirectory(ticket, this.host.allowDirectoryCommand?.(ticket) === false ? '' : command, signal)
      }
      signal.throwIfAborted()
      return result ?? { managed: false }
    }
    // Publish the reservation synchronously; lifecycle cancellation can arrive on the first await.
    const attempt: WorkspaceAttempt = { ticket, assignment, controller, ready: Promise.resolve().then(prepare) }
    this.workspaces.set(ticket.id, attempt)
    try {
      const result = attempt.result = await attempt.ready
      if (!result.managed) this.workspaces.delete(ticket.id)
      return result
    } catch (error) {
      await this.releaseWorkspace(ticket, assignment)
      if (this.host.closing() || error instanceof Later || error instanceof PrepareFailed) throw error
      if (this.host.paused()) throw new Later('Workspace preparation paused')
      throw new PrepareFailed(formatError(error))
    }
  }
  /** Only this exact assignment can release its mount. A late cancellation may race the allocation reply. */
  private releaseWorkspace(ticket: Ticket, assignment: Assignment, stop?: () => Promise<void>, finalize = false): Promise<void> {
    const attempt = this.workspaces.get(ticket.id)
    if (!attempt || attempt.assignment.id !== assignment.id) return stop?.() ?? Promise.resolve()
    if (attempt.releasing) return Promise.all([attempt.releasing, stop?.()]).then(() => {})
    attempt.ticket = ticket
    if (stop) attempt.stopBeforeRelease = stop
    attempt.controller.abort()
    return attempt.releasing = (async () => {
      await Promise.all([attempt.stopBeforeRelease?.(), attempt.ready.catch(() => undefined)])
      attempt.stopBeforeRelease = undefined
      if (attempt.result?.managed !== false) {
        if (finalize) await this.host.releaseTicketWorkspace?.(ticket, assignment, { finalize: true })
        else await this.host.releaseTicketWorkspace?.(ticket, assignment)
      }
      if (this.workspaces.get(ticket.id) === attempt) this.workspaces.delete(ticket.id)
    })().finally(() => { attempt.releasing = undefined })
  }
  /** Native direct input and reviewed continuations can both follow a suspended turn. */
  async resumeTicketWorkspace(ticket: Ticket, assignment: Assignment, forReview = false): Promise<void> {
    await this.stopped(ticket.id)
    const active = this.host.store.tickets.get(ticket.id)
    if (!active || !liveTicket(active) || latestAssignment(active)?.id !== assignment.id || this.host.closing()
      || this.host.paused() || this.host.localTicket?.(active) === false && !(forReview && this.host.engine.pendingReview(active)))
      throw new Error('工单状态已改变，请稍后重试。')
    const mounted = await this.prepareWorkspace(active, assignment, false)
    if (!mounted.managed) throw new Error('未能恢复原来的仓库，请检查工单后重试。')
  }
  /** Await the host acknowledgement outside Core's synchronous write transaction. */
  async finalizeTicketWorkspace(ticket: Ticket, assignment: Assignment): Promise<void> {
    await this.stopped(ticket.id)
    let attempt = this.workspaces.get(ticket.id)
    if (attempt?.releasing) {
      await attempt.releasing
      attempt = this.workspaces.get(ticket.id)
    }
    if (!attempt) await this.resumeTicketWorkspace(ticket, assignment, true)
    const current = this.host.store.tickets.get(ticket.id)
    if (!current || !liveTicket(current) || latestAssignment(current)?.id !== assignment.id
      || this.workspaces.get(ticket.id)?.assignment.id !== assignment.id || this.host.closing())
      throw new Error('当前工单已改变，无法保存仓库版本。')
    await this.releaseWorkspace(current, assignment, undefined, true)
  }
  /** The host promoted the staged report and already released this assignment's mount. */
  forgetPublishedWorkspace(ticketId: string, assignmentId: string): void {
    const attempt = this.workspaces.get(ticketId)
    if (attempt?.assignment.id === assignmentId && attempt.result?.managed) this.workspaces.delete(ticketId)
  }
  /** Only an affirmative quiet check can release a checkout. A timeout is inconclusive. */
  private async shellPending(sessionId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.native.pendingShell) return false
    const result = await until(this.native.pendingShell(sessionId).then(pending => ({ pending })), signal, SHUTDOWN_STOP_MS)
    return !result || result.pending
  }
  /** A ready report can arrive before the native idle event has registered preview jobs. */
  async hasActiveHandoffJobs(ticketId: string): Promise<boolean> {
    const watched = this.left.get(ticketId)
    if (watched?.jobs.size || watched?.scanning) return true
    const sessionId = workerSessionId(ticketId)
    if (!this.native.current(sessionId)) return false
    try {
      const jobs = await until(this.native.runningJobs(sessionId), this.host.lifetime, SHUTDOWN_STOP_MS)
      if (!jobs || jobs.length) return true
      return await this.shellPending(sessionId, this.host.lifetime)
    } catch {
      // A failed inspection cannot authorize killing a preview. The publication watcher retries it.
      return true
    }
  }
  /** Watch the published checkout without interrupting the still-running report tool. */
  watchPublishedWorkspace(ticketId: string, assignmentId: string): void {
    const ticket = this.host.store.tickets.get(ticketId), assignment = ticket && runningAssignment(ticket)
    const workspace = this.workspaces.get(ticketId)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || workspace?.assignment.id !== assignmentId
      || !workspace.result?.managed || workspace.controller.signal.aborted || this.host.closing()) return
    const agent = this.native.current(workerSessionId(ticketId))
    if (agent) this.watchHandoffJobs(ticketId, agent, assignment)
  }
  /** Stop queue waits before draining the effects that are awaiting those same promises. */
  abortWorkspacePreparations(): void {
    for (const attempt of this.workspaces.values()) if (!attempt.result) attempt.controller.abort()
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || this.host.localTicket?.(ticket) === false || !liveTicket(ticket) || waitsForPerson(ticket)
      || assignment?.id !== assignmentId || assignment.state !== 'pending') return
    this.slots.reserve(ticketId, 'launch')
    let beforeDelivery = false
    try { await this.launch(ticket, assignment, () => { beforeDelivery = true }); this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // Failed preparation awaits a new human input or explicit retry.
      if (this.host.closing()) throw error
      if (error instanceof Later) {
        if (this.host.paused() && !this.native.current(workerSessionId(ticketId)))
          await this.releaseWorkspace(ticket, assignment)
        throw error
      }
      if (!(error instanceof PrepareFailed) && this.retries(`launch:${assignmentId}`, error) !== undefined) throw error
      this.launchFailed(ticketId, assignmentId, error, beforeDelivery)
      const current = this.host.store.tickets.get(ticketId)
      if (current && latestAssignment(current)?.id === assignmentId && !runningAssignment(current))
        await this.releaseWorkspace(current, assignment)
    } finally { this.slots.free(ticketId) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    if (first && this.host.localTicket?.(first) === false) return
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target) return
    if (this.reconciling.has(target.id)) throw new Later('Checking the original Worker inbox')
    if (this.host.prepareTicketWorkspace) {
      try { await this.prepareWorkspace(first, target, false) }
      catch (error) {
        if (this.host.closing() || this.host.paused() || error instanceof Later) throw error
        const current = this.host.store.tickets.get(ticketId)
        if (current && liveTicket(current) && runningAssignment(current)?.id === target.id)
          this.host.engine.deliveryFailed(ticketId, target.id, formatError(error))
        // The effect is quiet. Commit this attempt as dealt with and leave the
        // undelivered input intact for an explicit retry or a new user message.
        return
      }
      const active = this.host.store.tickets.get(ticketId)
      if (!active || !liveTicket(active) || runningAssignment(active)?.id !== target.id) return
      if (this.host.closing() || this.host.paused() || this.stopping.has(ticketId)) throw new Later('Worker delivery paused')
    }
    const retry = first.workerHelp?.retry
    if (retry) {
      if (retry.assignmentId !== target.id) throw new Error('Worker retry is bound to a stale assignment')
      if (Date.now() < retry.due) throw new Later('Waiting for the original provider cooldown')
      if (!first.undelivered.length) return this.retryWorkerHelp(first, target, retry)
    }
    if (!first.undelivered.length) {
      const state = target.execution
      if (state?.disposition === 'queued' && state.requestId) await this.continueWorker(first, target, state.requestId)
      // The durable owner transaction can commit before the host RPC fails.
      // An empty domain queue does not prove that the native gate was released.
      else if (await this.native.reconcileDeliveries?.(workerSessionId(ticketId)) === false)
        await this.host.sessions.ensure(workerSessionId(ticketId), first.execution?.directory ?? '', first.title, 'worker')
      return
    }
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || assignment.id !== target.id || inputId === undefined) return
        if (ticket.workerHelp?.retry && ticket.workerHelp.retry.due > Date.now()) throw new Later('Provider cooldown')
        const input = ticket.inputs.find(item => item.id === inputId)
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = input?.kind !== 'worker-help' && ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        try {
          // Recreate the worker session if it was externally deleted.
          if (!this.native.current(sessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker')
          }
          if (input?.kind === 'worker-help') {
            await this.deliverHelp(ticket, assignment, input)
            continue
          }
          if (input) await this.deliverInput(ticket, assignment, input)
          if (retry) this.clearRetry(ticketId, retry.id)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          // Keep the effect on an unconfirmed commit even if a report retired the
          // probe. An already accepted input no longer needs deliveryFailed.
          if (!current.undelivered.includes(inputId)) throw error
          this.host.engine.deliveryFailed(ticketId, assignment.id, formatError(error))
          throw error
        }
        if (!input) throw new Error('Missing queued Worker input')
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }
  private blockRecovery(ticket: Ticket, assignment: Assignment, summary: string): void {
    this.host.store.atomic(() => {
      const updated = this.host.engine.blockRecovery(ticket.id, assignment.id, summary)
      if (updated && !this.host.engine.pendingReview(updated)) queueReport(this.host, updated, resultRelay(updated, 'blocked', summary))
    })
  }
  /** The durable delivery row owns this wake. It uses neither a user slot nor a fresh mandate. */
  private async continueWorker(ticket: Ticket, assignment: Assignment, requestId: string): Promise<void> {
    const { engine, sessions } = this.host, session = workerSessionId(ticket.id)
    const eligible = () => !this.host.closing() && !this.host.paused() && !this.stopping.has(ticket.id)
      && !this.resuming.has(assignment.id) && !this.reconciling.has(assignment.id)
      && engine.mayResumeWorker(ticket.id, assignment.id, requestId)
    const authorize = () => { if (!eligible()) throw new Later('Worker continuation superseded or paused') }
    if (!eligible() || this.running(ticket)) throw new Later('Waiting for an authorized quiet Worker')
    this.slots.reserve(ticket.id, 'wake')
    try {
      if (!this.native.current(session)) await sessions.ensure(session, ticket.execution?.directory ?? '', ticket.title, 'worker')
      authorize()
      if (this.native.current(session)?.status !== 'idle') throw new Later('Worker already running')
      const pending = await this.native.pendingShell?.(session).catch(() => true)
      authorize()
      if (this.native.current(session)?.status !== 'idle') throw new Later('Worker already running')
      if (pending) return this.blockRecovery(ticket, assignment, SHELL_UNCERTAIN)
      const stage = { requestId, running: false }
      await sessions.prompt(session, requestId, CONTINUE_WORK, 'queue', () => {
        authorize()
        const status = this.native.current(session)?.status
        if (status !== 'idle' && !(status === 'running' && stage.running)) throw new Later('Worker already running')
        this.admitting.set(assignment.id, stage)
      },
        () => engine.continuationAccepted(ticket.id, assignment.id, requestId))
      if (eligible()) this.blockRecovery(ticket, assignment, '未能确认续做请求是否送达。请核对工作记录后再重试。')
    } catch (error) {
      if (this.host.closing() || error instanceof Later || nativeCommitPending(error)) throw error
      const current = this.host.store.tickets.get(ticket.id)
      if (current && runningAssignment(current)?.execution?.requestId === requestId && !current.undelivered.length)
        this.blockRecovery(ticket, assignment, '未能确认续做请求是否送达。请核对工作记录后再重试。')
      throw error
    } finally { this.admitting.delete(assignment.id); this.slots.free(ticket.id) }
  }
  /** A contiguous group of answers wakes once. Persist the exact native identity before attempting the prompt. */
  private async deliverHelp(ticket: Ticket, assignment: Assignment, first: Extract<TicketInput, { kind: 'worker-help' }>): Promise<void> {
    const { engine, store, sessions } = this.host
    const session = workerSessionId(ticket.id)
    const batch = store.atomic(() => {
      engine.mayDeliverHelp(ticket.id, assignment.id)
      const active = store.tickets.get(ticket.id)!
      const rows: typeof first[] = []
      for (const id of active.undelivered) {
        const input = active.inputs.find(item => item.id === id)
        if (input?.kind !== 'worker-help' || input.nativeRequestId !== first.nativeRequestId) break
        if (!active.workerHelp?.requests.some(item => item.assignmentId === assignment.id && item.id === input.answer.id
          && item.status === 'answered' && item.revision === input.answer.revision + 1) || active.workerHelp.forwarded?.includes(input.answer.id))
          throw new Error('Worker help recipient changed')
        rows.push(input)
      }
      if (rows[0]?.id !== first.id) throw new Later('Worker inbox changed')
      const ids = rows.map(row => row.id)
      const request = workerHelpNativeRequestId(assignment.id, ids)
      for (const row of rows) row.nativeRequestId = request
      store.tickets.save(active)
      return { request, ids, rows }
    })
    const authorize = () => {
      engine.mayDeliverHelp(ticket.id, assignment.id)
      const current = store.tickets.get(ticket.id)!
      if (this.host.closing() || this.stopping.has(ticket.id) || this.reconciling.has(assignment.id)
        || current.workerHelp?.retry && current.workerHelp.retry.due > Date.now()
        || batch.ids.some((id, i) => current.undelivered[i] !== id)) throw new Later('Worker delivery changed')
    }
    const accepted = () => store.atomic(() => {
      engine.inputsDelivered(ticket.id, assignment.id, batch.ids)
      if (ticket.workerHelp?.retry) this.clearRetry(ticket.id, ticket.workerHelp.retry.id)
    })
    const text = batch.rows.length === 1 ? inputMessage(first)! : JSON.stringify({ kind: 'worker-help',
      answers: batch.rows.map(row => ({ id: row.answer.id, revision: row.answer.revision,
        ...capped(inputMessage(row)!, ASSIGNMENT_CHARS, inputResource(ticket.id, row.id)) })) })
    if (await sessions.holds(session, batch.request)) {
      const events = await this.native.events(session)
      if (events.some(event => event.type === 'user/message' && event.data.source.kind === 'dsh-superagent'
        && event.data.id === sessions.promptedId(batch.request))) {
        store.atomic(() => { accepted(); engine.inputsRead(ticket.id, batch.ids) })
        return
      }
      // A staged inbox entry still needs its owner's receipt. Reconcile it with the same immutable native identity.
    }
    await sessions.prompt(session, batch.request, text, 'steer', authorize, accepted)
    if (store.tickets.get(ticket.id)?.undelivered.includes(first.id)) {
      if (!await sessions.holds(session, batch.request)) throw new Error('Worker answer missing from native inbox and history')
      authorize()
      accepted()
    }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      if (this.host.closing()) throw new Later('Worker stopping')
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      if (statusInput(input) && !this.host.engine.mayResumeWorker(ticket.id, assignment.id, input.id)) throw new Later('Status request superseded')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    const steer = statusInput(input) && this.native.current(workerSessionId(ticket.id))?.status === 'running'
    const accepted = () => this.host.engine.inputsDelivered(ticket.id, assignment.id, [input.id], steer)
    // A question or result may have replaced the report while the probe was queued.
    if (statusInput(input) && pendingStatusRequest(ticket) !== input.id) return accepted()
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return accepted()
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(workerSessionId(ticket.id), input.id, text, 'steer', live, accepted)
    // Already-accepted native receipts do not invoke the callback again.
    if (!this.host.closing() && this.host.store.tickets.get(ticket.id)?.undelivered.includes(input.id)) accepted()
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent,
      position => this.host.delegationView?.(trigger, workerSessionId(ticket.id), true, position, 8000))
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   * A trusted owner that already verified scoped cleanup can retire bookkeeping without issuing a second stop to the reused Session.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string, executionStopped = false): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`); this.retryCount.delete(assignment.id)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      // While waiting in the FIFO there may be no Session yet. A native cancel against
      // an unknown Session would prevent the actual queue cancellation from settling.
      const workspace = this.workspaces.get(ticket.id)
      const cancel = () => !executionStopped && !ownTurn && (!workspace || this.native.current(sessionId))
        ? this.native.cancel(sessionId, false) : undefined
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      const jobs = () => !executionStopped ? this.native.stopBackground(sessionId, reason, false) : undefined
      if (workspace?.assignment.id === assignment.id) {
        this.track(ticket.id, this.releaseWorkspace(ticket, assignment, async () => {
          const results = await Promise.allSettled([cancel(), jobs()])
          for (const task of results) if (task.status === 'rejected') throw task.reason
        }))
      } else {
        const cancellation = cancel(), stopping = jobs()
        if (cancellation) void this.background(cancellation)
        if (stopping) this.track(ticket.id, stopping)
      }
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
    })
  }
  /** A user interruption keeps the ticket and the native inbox, while releasing its code for a later wake. */
  private userCancelled(ticket: Ticket, assignment: Assignment): void {
    this.host.engine.turnEnded(ticket.id, assignment.id, true)
    if (this.workspaces.get(ticket.id)?.assignment.id !== assignment.id) return
    this.host.store.afterCommit(() => {
      this.track(ticket.id, this.releaseWorkspace(ticket, assignment,
        () => this.native.stopBackground(workerSessionId(ticket.id), 'Worker paused', true)))
    })
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    const agents = this.host.store.tickets.list().map(ticket => this.native.current(workerSessionId(ticket.id)))
      .filter((agent): agent is NativeSession => agent !== undefined)
    const stop = async () => {
      const jobs = await Promise.allSettled(agents.map(agent => this.native.stopBackground(agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => this.native.current(agent.id)?.status !== 'idle')
      const cancellations = await Promise.allSettled(running.map(agent => this.native.cancel(agent.id, true)))
      const idle = await Promise.allSettled(running.map(agent => this.native.whenIdle(agent.id)))
      if (this.workspaces.size) for (const task of [...jobs, ...cancellations, ...idle])
        if (task.status === 'rejected') throw task.reason
    }
    const quiet = await until(stop(), undefined, SHUTDOWN_STOP_MS)
    if (this.workspaces.size && quiet === false) throw new Error('Unable to confirm the Worker stopped before releasing its workspace')
    const releases = await Promise.allSettled([...this.workspaces.values()].map(({ ticket, assignment }) =>
      this.releaseWorkspace(this.host.store.tickets.get(ticket.id) ?? ticket, assignment)))
    for (const release of releases) if (release.status === 'rejected') throw release.reason
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Observe the original executor's starts, retries, job settling and stops without creating a second lifecycle. */
  activity(): { ticketId: string; sessionId: string; reasons: string[] }[] {
    const starting = this.slots.reservations()
    return this.host.store.tickets.list().flatMap(ticket => {
      const workspace = this.workspaces.get(ticket.id)
      if (!workspace && this.host.localTicket?.(ticket) === false) return []
      const sessionId = workerSessionId(ticket.id), assignment = latestAssignment(ticket), reasons: string[] = []
      if (workspace?.controller.signal.aborted) reasons.push('workspace_releasing')
      else if (workspace && !workspace.result) reasons.push('workspace_preparing')
      if (this.native.current(sessionId)?.status === 'running') reasons.push('worker_turn')
      if (starting.has(ticket.id)) reasons.push(`worker_${starting.get(ticket.id)}`)
      const left = this.left.get(ticket.id)
      if (this.settling.has(ticket.id) || left?.scanning) reasons.push('background_settling')
      if (this.stopping.has(ticket.id)) reasons.push('background_stopping')
      if (assignment && this.resuming.has(assignment.id)) reasons.push('continuation_backoff')
      if (left?.jobs.size) reasons.push('background_jobs_left_for_person')
      return reasons.length ? [{ ticketId: ticket.id, sessionId, reasons }] : []
    })
  }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (this.host.localTicket?.(ticket) === false) return false
    if (!runningAssignment(ticket)) return false
    return this.native.current(workerSessionId(ticket.id))?.status === 'running' || this.settling.has(ticket.id)
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown, beforeDelivery: boolean): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    if (!beforeDelivery) return this.failed(ticketId, formatError(error))
    this.host.store.atomic(() => {
      const latest = latestAssignment(this.host.store.tickets.get(ticketId)!)
      if (latest?.id !== assignmentId || latest.state !== 'pending' || latest.startedAt || latest.deliveredAt) return
      // A control may have re-enqueued this very launch while the handoff was
      // pending. Fence that effect in the same transaction as the failure.
      this.host.effects.cancel('launch', assignmentId)
      const summary = formatError(error)
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary }, 'executor')
      latestAssignment(updated)!.report!.undeliveredAtFailure = [...updated.undelivered]
      this.host.store.tickets.save(updated)
      if (!this.host.engine.pendingReview(updated)) this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  /** Records a `failed` report on the ticket and relays the failure to the main Session in one transaction. */
  private failed(ticketId: string, summary: string, assignmentId?: string): void {
    if (this.host.closing() || this.host.lifetime.aborted || this.native.lifecycleStopping?.()) return
    this.host.store.atomic(() => {
      if (assignmentId) {
        const current = this.host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignmentId) return
      }
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary }, 'executor')
      if (!this.host.engine.pendingReview(updated)) this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  private async launch(ticket: Ticket, assignment: Assignment, markUndelivered: () => void): Promise<void> {
    const previous = ticket.assignments.at(-2)
    const restarting = previous?.endedReason === 'hostRestarted'
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      if (restarting && stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
        && !this.host.engine.mayResumeWorker(ticket.id, assignment.id)) throw new Later('Recovery authorization unavailable')
      return !!stored && liveTicket(stored) && !waitsForPerson(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    if (!current()) return
    // Never remount over an earlier assignment's pending scrub or cancellation.
    await this.stopped(ticket.id)
    if (!current()) return
    const mount = await this.prepareWorkspace(ticket, assignment, true)
    if (!current()) return
    const sessionId = workerSessionId(ticket.id)
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker')
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    if (restarting && this.native.pendingShell) {
      const pending = await this.native.pendingShell(agent.id).catch(() => true)
      if (!current()) return
      if (pending) return this.blockRecovery(ticket, assignment, SHELL_UNCERTAIN)
    }
    let verifyHandoff: (() => void) | undefined
    let handoff: unknown[] | undefined = undefined
    const deliveryFailure = async () => {
      // A recovered pending assignment may already have reached the native
      // inbox. An unavailable receipt is never proof of absence.
      const request = assignmentRequestId(ticket, assignment)
      if (current() && await this.host.sessions.holds(sessionId, request).catch(() => undefined) === false) markUndelivered()
    }
    try { handoff = await this.host.prepareHandoff?.(ticket, assignment, verify => { verifyHandoff = verify }) }
    catch (error) { await deliveryFailure(); throw error }
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    const pending = this.host.store.tickets.get(ticket.id)
    const expired = ticket.inputs.filter(statusInput).map(input => input.id)
    if (previous) expired.push(key('input', ticket.id, 'restart', previous.id))
    if (previous?.execution?.requestId) expired.push(previous.execution.requestId)
    await this.native.removePending(agent.id, [...expired, ...pending?.undelivered ?? []].map(id => {
      const item = pending?.inputs.find(input => input.id === id)
      return this.host.sessions.promptedId(item?.kind === 'worker-help' ? item.nativeRequestId ?? id : id)
    }))
    if (!current()) return
    // A late event may have reached native history just before pending removal. Reconcile it before resealing
    // an unread offer for this assignment. The original assignment's acknowledgement cannot consume a new one.
    const oldAnswers = pending?.inputs.filter((item): item is Extract<TicketInput, { kind: 'worker-help' }> =>
      item.kind === 'worker-help' && !item.readAt && !!item.nativeRequestId && pending.undelivered.includes(item.id)) ?? []
    if (oldAnswers.length) {
      const events = await this.native.events(agent.id)
      if (!current()) return
      const history = new Set(events.flatMap(e => e.type === 'user/message' && e.data.source.kind === 'dsh-superagent' ? [e.data.id] : []))
      const read = oldAnswers.filter(item => history.has(this.host.sessions.promptedId(item.nativeRequestId!)))
      if (read.length) this.host.engine.inputsRead(ticket.id, read.map(item => item.id))
    }
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    // A recovery blocked before launch still owns its original restart
    // instructions. Deliver those exact bytes with the authorized retry,
    // before a fast Worker can submit a result. Other inputs keep their own
    // queue positions, identities and independent delivery acknowledgements.
    const restartId = previous?.endedReason === 'retried' && previous.report?.state === 'blocked' && !previous.startedAt
      ? key('input', ticket.id, 'restart', previous.id) : undefined
    const recovery = restartId && pending?.undelivered.includes(restartId)
      ? pending.inputs.find(input => input.id === restartId && input.kind === 'text') : undefined
    const retried = previous?.endedReason === 'retried'
      ? { note: RETRIED, ...(recovery && { recovery_note: inputMessage(recovery) }) } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const execution = this.host.workspaceContext?.(ticket)
    const context = execution ? { execution: { ...execution,
      ...(mount.managed && { repo: 'repo', repositories: mount.repositories ?? ['repo'] }),
      ...(handoff?.length ? { handoff } : {}) } } : {}
    const continuation = assignment.continuation ? { remaining_work: capped(assignment.continuation.instructions, ASSIGNMENT_CHARS,
      `ticket/${ticket.id}/continuation/${assignment.id}`), review_id: assignment.continuation.reviewId,
      evidence: `ticket/${ticket.id}/assignments` } : {}
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...context, ...retried, ...continuation })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...context, ...retried, ...continuation })
    const requestId = assignmentRequestId(ticket, assignment)
    let acknowledged = false
    const accepted = () => {
      if (recovery) this.host.store.atomic(() => {
        this.host.engine.assignmentStarted(ticket.id, assignment.id)
        this.host.engine.inputsDelivered(ticket.id, assignment.id, [recovery.id])
      })
      else this.host.engine.assignmentStarted(ticket.id, assignment.id)
      acknowledged = true
    }
    let rejected = false
    try {
      await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
        () => {
          if (!current()) throw new Error('Launch authorization changed before worker delivery')
          try { verifyHandoff?.() } catch (error) { rejected = true; throw error }
        },
        accepted)
    } catch (error) {
      if (rejected) await deliveryFailure()
      throw error
    }
    // Replayed delivery receipts may resolve without a new callback.
    if (!acknowledged) {
      if (recovery && !await this.host.sessions.holds(sessionId, requestId)) throw new Later('Waiting for the recovery launch receipt')
      accepted()
    }
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: NativeSession): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    this.disposers.push(this.native.listen(event => {
      const agent = this.native.current(event.sessionId)
      if (event.kind === 'disposed' || event.kind === 'restored') this.settling.get(ticketOfSession(event.sessionId) ?? '')?.abort()
      if (event.kind === 'status') {
        const status = event.status
        // Invalidate an older look synchronously, including for cancellation during a history read.
        this.settling.get(ticketOfSession(event.sessionId) ?? '')?.abort()
        if (status === 'running' && agent && this.resumed && !this.host.closing() && !event.lifecycleStopping && !this.native.lifecycleStopping?.()) {
          const ticket = this.ticketOf(agent), assignment = ticket && runningAssignment(ticket)
          if (ticket && assignment?.execution?.disposition === 'queued'
            && !this.reconciling.has(assignment.id) && !this.stopping.has(ticket.id)) {
            const stage = this.admitting.get(assignment.id)
            // Local insertion and acceptance run synchronously. Across IPC only the
            // matching inbox message proves that this wake came from our own request.
            if (stage && stage.requestId === assignment.execution.requestId &&
              (!this.host.native || event.deliveryMessageId === this.host.sessions.promptedId(stage.requestId)))
              stage.running = true
            else this.host.engine.supersedeContinuation(ticket.id, assignment.id)
          }
        }
        // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's, nor is a pre-restart idle replayed before resume().
        if (status !== 'idle' || event.cancelled || event.lifecycleStopping || !this.resumed || this.host.closing() || !agent) return
        const ticket = this.ticketOf(agent)
        const assignment = ticket && runningAssignment(ticket)
        if (ticket && assignment && liveTicket(ticket) && this.host.localTicket?.(ticket) !== false)
          void this.background(this.workerIdle(ticket, assignment, agent))
      }
      // A person's message typed into a worker's Session, which the ticket does not record.
      if (event.kind === 'claimed') {
        const ticketId = ticketOfSession(event.sessionId)
        if (ticketId !== undefined && event.human) this.personal.set(ticketId, now())
      }
      // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
      // history: a step that claimed it may be cancelled or fail before, which drops it.
      if (event.kind === 'event') {
        const ticketId = ticketOfSession(event.sessionId), entry = event.event
        if (entry.type === 'turn/end' && entry.data.reason.kind === 'aborted' && entry.data.reason.reason.kind === 'user'
          && !event.internalCancellation && ticketId !== undefined && !this.host.closing()
          && !this.native.lifecycleStopping?.() && !this.stopping.has(ticketId)) {
          const ticket = this.host.store.tickets.get(ticketId), assignment = ticket && runningAssignment(ticket)
          if (ticket && assignment && !this.reconciling.has(assignment.id) && this.host.localTicket?.(ticket) !== false) {
            this.settling.get(ticketId)?.abort()
            this.userCancelled(ticket, assignment)
          }
        }
        if (entry.type === 'assistant/message' && ticketId !== undefined && !this.host.closing()) {
          const ticket = this.host.store.tickets.get(ticketId)
          const assignment = ticket && runningAssignment(ticket)
          if (assignment && !ticket?.workerHelp?.retry) this.transient.delete(assignment.id)
        }
        if (entry.type !== 'user/message' || ticketId === undefined || entry.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
        const message = entry.data
        const consumed = () => {
          const ticket = this.host.store.tickets.get(ticketId)
          if (!ticket) return
          const assignment = runningAssignment(ticket)
          const probe = assignment?.report?.statusRequestId ?? assignment?.execution?.probe?.id
          const read = ticket.inputs.filter(input => (input.id === probe || probe && input.kind === 'note'
            || (input.kind === 'trigger' || input.kind === 'worker-help') && !input.readAt)
            && this.host.sessions.promptedId(input.kind === 'worker-help' ? input.nativeRequestId ?? input.id : input.id) === message.id).map(input => input.id)
          if (read.length) this.host.engine.inputsRead(ticketId, read)
        }
        if (this.host.native) consumed()
        else void this.background(Promise.resolve().then(consumed))
      }
      if (event.kind === 'error') {
        if (!agent || event.lifecycleStopping) return
        const error = event.error
        const ticket = this.ticketOf(agent)
        const assignment = ticket && runningAssignment(ticket)
        if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing() || this.native.lifecycleStopping?.()
          || this.reconciling.has(assignment.id)) return
        // A failed observation never schedules an implementation retry. Its idle
        // receipt will settle the probe under the original work or wait obligation.
        if (assignment.execution?.probe?.entered) return
        const nowMs = Date.now()
        const tries = this.retries(assignment.id, error, nowMs)
        if (tries !== undefined) { this.resumeAfter(ticket.id, assignment.id, error, tries, nowMs); return }
        // The native event cursor commits with this failure report. Deferring it would acknowledge
        // the only durable error before its domain transition and lose that transition on a crash.
        if (this.host.native) this.failed(ticket.id, formatError(error), assignment.id)
        else void this.background(Promise.resolve().then(() => { this.failed(ticket.id, formatError(error), assignment.id) }))
      }
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const look of this.settling.values()) look.abort()
    this.settling.clear()
    for (const { collect } of this.left.values()) collect.abort()
    this.left.clear()
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (this.host.localTicket?.(ticket) === false) continue
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        if (this.reconciling.has(running.id)) continue
        this.reconciling.add(running.id)
        if (ticket.workerHelp) {
          this.track(ticket.id, this.recoverHelp(ticket, running))
          continue
        }
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        this.track(ticket.id, this.stopInterrupted(ticket, running))
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
    this.resumed = true
  }
  /** No launch or delivery may race an older turn, even if cancellation fails. */
  private async stopInterrupted(ticket: Ticket, assignment: Assignment): Promise<void> {
    const session = workerSessionId(ticket.id)
    try {
      const loaded = this.native.current(session)
      const stops = await Promise.allSettled([
        loaded && this.native.cancel(session, true),
        this.native.stopBackground(session, 'dsh-superagent restarted', true),
      ])
      for (const stop of stops) if (stop.status === 'rejected') throw stop.reason
      if (loaded && (await until(this.native.whenIdle(session), this.host.lifetime, SHUTDOWN_STOP_MS) === false
        || this.native.current(session)?.status !== 'idle')) throw new Error('Previous Worker still running')
      this.reconciling.delete(assignment.id)
    } catch (error) {
      if (this.host.closing() || this.host.lifetime.aborted) return
      const stored = this.host.store.tickets.get(ticket.id), current = stored && latestAssignment(stored)
      if (stored && liveTicket(stored) && current) {
        if (current.id === assignment.id)
          this.host.engine.deliveryFailed(ticket.id, assignment.id, '上次工作是否已停止还不确定，请先核对工作记录。')
        else if (current.state === 'pending' && stored.assignments.at(-2)?.id === assignment.id
          && stored.assignments.at(-2)?.endedReason === 'hostRestarted')
          this.blockRecovery(stored, current, '上次工作是否已停止还不确定。已暂停自动续做，请先核对工作记录。')
      }
      throw error
    }
  }
  /** Freeze the old turn, then reconcile native history before restarting an unfinished assignment. */
  private async recoverHelp(ticket: Ticket, assignment: Assignment): Promise<void> {
    const session = workerSessionId(ticket.id)
    const { store, engine, sessions } = this.host
    try {
      if (!this.native.current(session)) await sessions.ensure(session, ticket.execution?.directory ?? '', ticket.title, 'worker')
      await this.native.cancel(session, true)
      await this.native.stopBackground(session, 'dsh-superagent restarted', true)
      await this.native.whenIdle(session)
      const events = await this.native.events(session)
      const read = new Set(events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'dsh-superagent' ? [event.data.id] : []))
      if (this.host.closing()) return
      if (this.native.current(session)?.status !== 'idle') throw new Error('The previous Worker has not stopped')
      store.atomic(() => {
        const active = store.tickets.get(ticket.id)
        if (!active || !liveTicket(active) || runningAssignment(active)?.id !== assignment.id) return
        const seen = active.inputs.filter(row => row.kind === 'worker-help' && !row.readAt && !active.workerHelp?.forwarded?.includes(row.answer.id)
          && read.has(sessions.promptedId(row.nativeRequestId ?? row.id)))
        if (seen.length) engine.inputsRead(ticket.id, seen.map(row => row.id))
        const retry = active.workerHelp?.retry
        if (retry) {
          this.transient.set(assignment.id, { attempts: retry.attempts, cooldowns: retry.cooldowns })
          if (!read.has(sessions.promptedId(retry.id))) this.deliver(active, assignment)
          else { this.clearRetry(ticket.id, retry.id); engine.assignmentInterrupted(ticket.id, assignment.id) }
        } else engine.assignmentInterrupted(ticket.id, assignment.id)
      })
      this.reconciling.delete(assignment.id)
    } catch (error) {
      if (!this.host.closing()) engine.deliveryFailed(ticket.id, assignment.id, 'Worker recovery needs confirmation: ' + formatError(error))
      throw error
    }
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: formatError(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry budget remaining under `key`, mutating `this.transient`:
   * server-guided future cooldown waits use a separate bounded `cooldowns` counter so gate rejections do not consume blind retry attempts.
   * Returns the 1-based attempt number for backoff calculation, or `undefined` when non-transient or out of budget.
   */
  private retries(key: string, error: unknown, nowMs = Date.now()): number | undefined {
    if (!transient(error)) { this.transient.delete(key); return undefined }
    const state = this.transient.get(key) ?? { attempts: 0, cooldowns: 0 }
    if (retryAfterHintMs(error, nowMs) !== undefined) {
      if (state.cooldowns >= TRANSIENT_COOLDOWN_TRIES) { this.transient.delete(key); return undefined }
      const cooldowns = state.cooldowns + 1
      this.transient.set(key, { attempts: state.attempts, cooldowns })
      return cooldowns
    }
    if (state.attempts >= TRANSIENT_TRIES) { this.transient.delete(key); return undefined }
    const attempts = state.attempts + 1
    this.transient.set(key, { attempts, cooldowns: state.cooldowns })
    return attempts
  }
  private clearRetry(ticketId: string, id: string): void {
    this.host.store.atomic(() => {
      const current = this.host.store.tickets.get(ticketId)
      if (current?.workerHelp?.retry?.id !== id) return
      delete current.workerHelp.retry
      this.host.store.tickets.save(current)
    })
  }
  /** Provider backoff cannot certify that a shell command from the failed turn stopped. */
  private async retryProvider(ticket: Ticket, assignment: Assignment, request: string, text: string,
    validate: () => void, accepted?: () => void): Promise<void> {
    const session = workerSessionId(ticket.id)
    const authorize = () => {
      if (this.host.closing() || this.host.lifetime.aborted || this.native.lifecycleStopping?.()
        || this.stopping.has(ticket.id) || this.reconciling.has(assignment.id)) throw new Later('Worker retry superseded')
      validate()
    }
    authorize()
    const pending = await this.native.pendingShell?.(session).catch(() => true)
    authorize()
    if (pending) {
      this.host.store.atomic(() => {
        if (ticket.workerHelp?.retry?.id === request) this.clearRetry(ticket.id, request)
        this.blockRecovery(ticket, assignment, SHELL_UNCERTAIN)
      })
      return
    }
    await this.host.sessions.prompt(session, request, text, 'queue', authorize, accepted)
  }
  private async retryWorkerHelp(ticket: Ticket, assignment: Assignment, retry: NonNullable<WorkerHelpState['retry']>): Promise<void> {
    const { store, engine, sessions } = this.host
    const session = workerSessionId(ticket.id)
    const live = () => {
      const active = store.tickets.get(ticket.id)
      return !!active && liveTicket(active) && active.workerHelp?.retry?.id === retry.id && runningAssignment(active)?.id === assignment.id
        && active.inputs.length === retry.inputs && active.workerHelp.sequence === retry.sequence && !active.undelivered.length
        && engine.mayResumeWorker(ticket.id, assignment.id, retry.id)
    }
    if (!live()) { this.clearRetry(ticket.id, retry.id); return }
    const authorize = () => {
      if (!live()) throw new Later('Worker retry superseded')
      engine.mayDeliverHelp(ticket.id, assignment.id)
    }
    if (this.running(ticket)) throw new Later('Waiting for an idle Worker')
    this.slots.reserve(ticket.id, 'wake')
    try {
      if (!await sessions.holds(session, retry.id)) await this.retryProvider(ticket, assignment, retry.id,
        'The last turn had a transient failure. Check the current assignment and resume only unfinished work.', authorize,
        () => this.clearRetry(ticket.id, retry.id))
      this.clearRetry(ticket.id, retry.id)
    } finally { this.slots.free(ticket.id) }
  }
  /** Schedules a worker turn retry with exponential backoff or server-guided cooldown wait after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown, tries: number, nowMs = Date.now()): void {
    const current = this.host.store.tickets.get(ticketId)
    if (current?.workerHelp) {
      // Use the existing single-flight delivery effect, coalescing new answers with an outstanding retry even after a crash.
      this.host.store.atomic(() => {
        const active = this.host.store.tickets.get(ticketId)
        const assignment = active && runningAssignment(active)
        if (!active?.workerHelp || !liveTicket(active) || !assignment || assignment.id !== assignmentId || active.workerHelp.retry) return
        if (!active.undelivered.length && !this.host.paused() && !this.host.engine.mayResumeWorker(ticketId, assignmentId)) return
        const state = active.workerHelp
        const count = state.retryCount = (state.retryCount ?? 0) + 1
        state.retry = { assignmentId, id: `retry:${assignmentId}:${count}`, inputs: active.inputs.length, sequence: state.sequence,
          due: nowMs + transientRetryDelayMs(error, tries, nowMs), ...this.transient.get(assignmentId)! }
        this.host.store.tickets.save(active)
        this.deliver(active, assignment)
      })
      return
    }
    const retrySeq = (this.retryCount.get(assignmentId) ?? 0) + 1
    this.retryCount.set(assignmentId, retrySeq)
    const text = `Your last turn failed for a passing reason (${formatError(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      const sent = this.retryProvider(ticket, assignment, `retry:${assignmentId}:${retrySeq}`, text, () => {
        if (!this.host.engine.mayResumeWorker(ticketId, assignmentId)) throw new Later('Worker retry superseded')
      })
      void this.background(sent.finally(() => { if (waking) this.slots.free(ticketId); this.resuming.delete(assignmentId) })
        .catch(failure => {
          // Timer retries have no delivery row. Let the durable queue reconcile the accepted receipt without resending.
          if (nativeCommitPending(failure)) this.deliver(ticket, assignment)
          else if (!(failure instanceof Later)) this.failed(ticketId, formatError(failure), assignmentId)
        }))
    }
    this.after(transientRetryDelayMs(error, tries, nowMs), go)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * Handoff frees worker concurrency and stops subagents. A preview can keep its checkout until the job or
   * assignment ends. Collecting each result prevents it from waking the worker outside a worker slot.
   */
  private handOff(ticketId: string, agent: NativeSession, assignment: Assignment): void {
    this.watchHandoffJobs(ticketId, agent, assignment, true)
  }
  /** Treat a synchronous native-port error as the same retryable failure as an IPC rejection. */
  private async stopHandoffSubagents(sessionId: string): Promise<void> {
    await this.native.stopSubagents(sessionId, true)
  }
  private emitShellEvidence(sessionId: string, requestId: string, note: string, summary: string): Promise<void> {
    const { sessions } = this.host
    return sessions.injectShellEvidence
      ? sessions.injectShellEvidence(sessionId, requestId, note, summary)
      : sessions.prompt(sessionId, requestId, note, { inject: summary })
  }
  private watchHandoffJobs(ticketId: string, agent: NativeSession, assignment: Assignment, handoff = false): void {
    const left = this.left.get(ticketId) ?? {
      jobs: new Set<string>(), collect: new AbortController(), scanning: false, assignment, stop: undefined,
    }
    const stopSubagents = () => {
      const stop = this.stopHandoffSubagents(agent.id)
      this.track(ticketId, stop)
      return stop
    }
    left.assignment = assignment
    if (handoff) left.stop = stopSubagents()
    this.left.set(ticketId, left)
    if (left.scanning) return
    const retire = () => {
      if (!left.scanning && !left.jobs.size && this.left.get(ticketId) === left) this.left.delete(ticketId)
    }
    const active = () => !left.collect.signal.aborted && !this.host.closing() && this.left.get(ticketId) === left
    const collect = async (job: { id: string; name: string }, retry = 0): Promise<void> => {
      if (!active() || !left.jobs.has(job.id)) return
      let ended: Awaited<ReturnType<ExecutorNativePort['collectJob']>>
      if (retry <= JOB_WAIT_RETRIES_MS.length) {
        // A failed native wait may reject over IPC or resolve without a result locally.
        try { ended = await this.native.collectJob(agent.id, job, left.collect.signal) }
        catch { ended = undefined }
      }
      if (!active()) return
      if (!ended) {
        // Query the entire live list, including the IDs normally excluded from idle checks.
        // Never infer a job has ended from a transport failure.
        const recheck = () => this.after(JOB_WAIT_RETRIES_MS[retry] ?? SLOT_WAIT_MS,
          () => { if (active()) void this.background(collect(job, retry + 1)) })
        try {
          const jobs = await until(this.native.runningJobs(agent.id), left.collect.signal, SHUTDOWN_STOP_MS)
          if (!active()) return
          if (!jobs || jobs.some(current => current.id === job.id)) return recheck()
        } catch (error) {
          if (active()) recheck()
          throw error
        }
      }
      left.jobs.delete(job.id)
      if (!left.jobs.size && !left.scanning) {
        if (this.workspaces.has(ticketId)) startScan()
        else retire()
      }
      // A tracked native shell publishes its own producer-confirmed result
      // (including exit code) on the next actual step. Do not echo it here.
      if (!ended || 'shellEvidence' in ended && ended.shellEvidence === true) return
      const status = ['completed', 'failed', 'killed'].includes(ended.status) ? ended.status : 'unknown'
      const note = `Your background job ${jobEvidenceName(job)} ended: ${status}.`
      await this.emitShellEvidence(agent.id, `ended:${job.id}`, note, 'Background job ended')
    }
    // Keep the owner visible to lifecycle drains through the stop and the release.
    // A rejected stop needs a new native request, while a confirmed one is reusable.
    const startScan = () => {
      const observed = left.assignment, workspace = this.workspaces.get(ticketId)
      left.scanning = true
      const scan = async (retry: number): Promise<void> => {
        if (!active()) return
        const recheck = () => this.after(JOB_WAIT_RETRIES_MS[retry] ?? SLOT_WAIT_MS,
          () => { if (active()) void this.background(scan(retry + 1)) })
        try {
          if (left.assignment !== observed) return startScan()
          if (!left.stop && this.native.current(agent.id)?.status !== 'idle') return recheck()
          const stop = left.stop ??= stopSubagents()
          try { await stop }
          catch (error) {
            if (left.stop === stop) left.stop = undefined
            throw error
          }
          if (!active()) return
          if (left.assignment !== observed || left.stop !== stop) return startScan()
          const jobs = await until(this.native.runningJobs(agent.id, left.jobs), left.collect.signal, SHUTDOWN_STOP_MS)
          if (!active()) return
          if (!jobs) return recheck()
          for (const job of jobs) {
            if (left.jobs.has(job.id)) continue
            left.jobs.add(job.id)
            void this.background(collect(job))
          }
          if (!left.jobs.size && workspace?.result?.managed) {
            const pending = await this.shellPending(agent.id, left.collect.signal)
            if (!active()) return
            if (pending) return recheck()
          }
          if (left.assignment !== observed || left.stop !== stop) return startScan()
          if (!left.jobs.size && workspace?.result?.managed && workspace.assignment.id === observed.id
            && this.workspaces.get(ticketId) === workspace) {
            const ticket = this.host.store.tickets.get(ticketId)
            const current = ticket && runningAssignment(ticket)
            if (ticket && liveTicket(ticket) && current?.id === observed.id) {
              // A newer turn owns the checkout until its own idle observation.
              if (ticket.undelivered.length || current.execution?.revision !== observed.execution?.revision
                || current.execution?.disposition === 'queued' || this.native.current(agent.id)?.status !== 'idle') return recheck()
              const release = this.releaseWorkspace(ticket, observed)
              this.track(ticketId, release)
              await release
              if (!active()) return
              if (left.assignment !== observed || left.stop !== stop) return startScan()
            }
          }
        } catch (error) {
          if (active()) recheck()
          throw error
        }
        left.scanning = false
        retire()
      }
      void this.background(scan(0))
    }
    startScan()
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: NativeSession): Promise<void> {
    const { engine, store, lifetime } = this.host
    const look = new AbortController()
    const signal = AbortSignal.any([lifetime, look.signal])
    // Install the turn fence before the very first await. A later running/idle pair can
    // have the same Session, assignment and timestamps as this one.
    this.settling.set(ticket.id, look)
    const fresh = () => {
      if (signal.aborted || this.host.closing() || this.native.lifecycleStopping?.() || this.settling.get(ticket.id) !== look
        || this.resuming.has(idle.id) || this.reconciling.has(idle.id) || this.native.current(agent.id)?.status !== 'idle') return
      const current = store.tickets.get(ticket.id), assignment = current && runningAssignment(current)
      if (!current || !liveTicket(current) || this.host.localTicket?.(current) === false || assignment?.id !== idle.id
        || current.workerHelp?.retry || current.workerHelp?.sequence !== ticket.workerHelp?.sequence
        || assignment.execution?.disposition === 'queued' || assignment.execution?.revision !== idle.execution?.revision
        || current.inputs.length !== ticket.inputs.length || assignment.deliveredAt !== idle.deliveredAt
        || JSON.stringify(assignment.report) !== JSON.stringify(idle.report)
        || JSON.stringify(current.attention) !== JSON.stringify(ticket.attention)
        || JSON.stringify(current.undelivered) !== JSON.stringify(ticket.undelivered)
        || assignment.resultReviews?.at(-1)?.id !== idle.resultReviews?.at(-1)?.id) return
      return current
    }
    try {
      if (!fresh()) return
      await this.native.whenIdle(agent.id)
      const before = fresh()
      if (!before) return
      this.transient.delete(idle.id)
      const report = idle.report, person = this.personal.get(ticket.id)
      const since = idle.execution ? idle.execution.disposition === 'active'
        : !!idle.deliveredAt && !!report && idle.deliveredAt >= report.at
      const handedOff = (report?.state === 'ready' || !!before.attention && !before.attention.answeredBy) && !since || waitsForPerson(before)
      if (handedOff && !(report && person && person > report.at)) {
        engine.turnEnded(ticket.id, idle.id)
        this.handOff(ticket.id, agent, idle)
        return
      }
      const limit = new AbortController(), left = this.left.get(ticket.id)?.jobs
      const untilQuiet = async (waiting: AbortSignal) => {
        try { return await this.native.untilQuiet(agent.id, waiting, left) }
        catch (error) {
          // A cancelled local wait resolves false. Across IPC the same abort
          // can reject with an ordinary Error, so use our own signal as proof.
          if (!waiting.aborted) throw error
          return false
        }
      }
      const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
      timer.unref?.()
      let quiet: boolean
      try { quiet = await untilQuiet(AbortSignal.any([signal, limit.signal])) }
      finally { clearTimeout(timer) }
      const current = fresh()
      if (!current || !quiet && !limit.signal.aborted) return
      if (current.workerHelp && (current.undelivered.length || current.inputs.some(input =>
        (input.kind === 'worker-help' || input.kind === 'trigger') && input.readAt === null))) return
      let stopped = ''
      if (!quiet) {
        const minutes = BACKGROUND_LIMIT_MS / 60_000
        const jobs = (await this.native.runningJobs(agent.id, left)).map(jobEvidenceName)
        if (!fresh()) return
        if (jobs.length) {
          await this.native.killJobs(agent.id, 'The job ran past its limit', left)
          if (!fresh()) return
          const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
          await this.emitShellEvidence(agent.id, `killed:${jobs.join(',')}`, note, 'Background jobs killed')
          if (!fresh()) return
        }
        stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
          : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
      }
      // A native owner can attach after the direct cancel. Only a final abort from
      // this turn counts, never one that precedes another start or input.
      const events = await this.native.events(agent.id).catch(() => [])
      if (!fresh()) return
      const boundary = events.findLast(event => event.type === 'turn/end' || event.type === 'turn/start' || event.type === 'user/message')
      if (boundary?.type === 'turn/end' && boundary.data.reason.kind === 'aborted' && boundary.data.reason.reason.kind === 'user') {
        this.userCancelled(ticket, idle)
        return
      }
      const last = events.slice(events.findLastIndex(event => event.type === 'turn/start' || event.type === 'user/message') + 1)
        .findLast(event => event.type === 'assistant/message')
      const text = last?.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() ?? ''
      if (!quiet) {
        // Timeout is evidence that managed work was still present. Never replay a killed command.
        const summary = [text, stopped].filter(Boolean).join('\n\n')
        store.atomic(() => {
          const active = fresh()
          if (!active) return
          const updated = report?.state === 'progress' ? active : engine.report(ticket.id, { state: 'waiting', summary }, 'executor')
          const assignment = runningAssignment(updated)!
          const state = assignment.execution ??= { disposition: 'active', revision: 0, turnPurpose: 'work', attempts: 0 }
          state.disposition = idle.execution?.disposition === 'waiting' ? 'waiting' : 'active'
          state.managedBackgroundWork = true
          store.tickets.save(updated)
          this.relay(resultRelay(updated, 'waiting', summary))
          idle = assignment
        })
        if (!fresh() || !await untilQuiet(signal) || !fresh()) return
      }
      store.atomic(() => {
        if (!fresh()) return
        const updated = engine.workerQuiet(ticket.id, idle.id, idle.execution?.revision ?? 0)
        if (!updated) return
        const assignment = runningAssignment(updated)!
        if (assignment.execution?.disposition === 'waiting' || assignment.execution?.disposition === 'handoff')
          store.afterCommit(() => {
            if (this.workspaces.get(ticket.id)?.result?.managed) this.watchHandoffJobs(ticket.id, agent, assignment)
          })
        if (assignment.report?.state === 'blocked' && assignment.execution?.disposition === 'handoff') {
          if (!engine.pendingReview(updated)) queueReport(this.host, updated, resultRelay(updated, 'blocked', assignment.report.summary))
        } else {
          const summary = report?.state === 'progress' ? report.summary : 'Worker ended without a status report. Continuation queued.'
          this.relay(resultRelay(updated, 'progress', summary))
        }
      })
    } finally {
      if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id)
    }
  }
}
