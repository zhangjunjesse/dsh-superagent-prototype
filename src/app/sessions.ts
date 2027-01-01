import { permitsDocumentTool, delegatedWorkOf, documentWork, delegatedDocumentHandoff } from '../core/delegated-work.ts'
import { MaterialToolSchema } from '../process-runtime/task-materials.ts'
/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, latestAssignment, liveTicket, reasonText, type Engine, type Reply, type Ticket, type Trigger } from '../core/index.ts'
import { assignmentRequestId, mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import { Later, type Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { modelName, RouterTurn, runScopedRouterTurn, type RouterTurnHost } from './router-turn.ts'
import { departmentEvidence, pendingRouterRequests, type RouterDecision, type RouterWork, type ScopedRouter, type ScopedRouterRequest } from './scoped-router.ts'
import { legacyBlockedRelayId } from './notices.ts'
import { retryRelay, type RouterRecovery, type RouterRetry, type RouterTurnFailure } from '../core/router-recovery.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills, loadVersionedSkills } from './skill-files.ts'
import { defaultPrompts, freezeSnapshot, SKILL_PREFIX, type PromptContext, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { family, KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import { isRouterActivity, type NativeSession, type NativeSessionAuthority, type NativeSessionEvent,
  type NativeSessionPolicy, type NativeSourceContext, type SessionNativePort } from './runtime-ports.ts'

interface SessionSkillContext {
  roleSkill?: PromptContext['roleSkill']
  repoRole?: PromptContext['repoRole']
  projectId?: string
  repoId?: string
  runbook?: string
}

// Shared sections describe both sides of a handoff. Make the owner explicit when binding
// those packaged instructions to a single tool set. Never rewrite a saved override.
function bindRoleInstructions(text: string, config: PromptVersion['config'], role: NativeSessionAuthority['role']) {
  const defaults = defaultPrompts()
  if (role === 'orchestrator') {
    if (!config.overrides?.['runtime/replies']) text = text.replace('Start each upward handoff or orchestrator_report summary',
      'Workers start each upward handoff or orchestrator_report summary')
    if (config.delivery === defaults.delivery) text = text.replace('record the uncredited reviewer in orchestrator_report',
      'the worker records the uncredited reviewer in orchestrator_report')
    if (config.communication === defaults.communication) text = text.replace('Record run/version ID, count and disposition in orchestrator_report',
      'Workers record run/version ID, count and disposition in orchestrator_report')
    return text
  }
  if (!config.overrides?.['runtime/replies']) text = text
    .replace('不得用 CLI 或 orchestrator_reply 重发', '不得用 CLI 重发，也不能请 orchestrator 用 orchestrator_reply 重发')
    .replace('工单空闲时可用 orchestrator_ticket_request_status', '工单空闲时 orchestrator 可用 orchestrator_ticket_request_status')
  if (config.scope === defaults.scope) text = text.replace('Then report blocked, or dropped on a proactive ticket.',
    'Use dropped for out-of-scope proactive work. Otherwise use the blocked report.')
  if (!config.overrides?.['runtime/work']) text = text
    .replace('help is unavailable or exhausted, report blocked.', 'help is unavailable or exhausted, use the blocked report. Drop out-of-scope proactive work instead.')
    .replace('requires access you cannot provide, report blocked and explain the gap.', 'requires access you cannot provide, explain the gap in a blocked report.')
    .replace('report blocked with the missing prerequisites.', 'name the missing prerequisites in a blocked report.')
  return text
}

interface RouterEnvelope {
  work: RouterWork
  kind: RouterRetry['kind']
  planStep?: ReturnType<ScopedRouter['planStep']>
  triggerId: string
  ownerId: string
  reviewId?: string
  retry?: RouterRetry
}
interface RouterBinding {
  envelope: RouterEnvelope
  request: ScopedRouterRequest
}
interface RouterCommand extends RouterBinding {
  tool: string
  requestPass?: () => void
}
interface RouterRun extends RouterBinding {
  mode: 'run' | 'watch'
  finish: (result: Awaited<ReturnType<RouterTurnHost['run']>>) => void
  touch?: () => void
}
type RouterInbox = 'clear' | 'passive' | 'pending' | RestoredRouterInbox
interface RouterSession {
  id: string
  tracker: RouterTurn
  inbox: RouterInbox
  /** Only a prompt bound before the decision can continue in this native turn. */
  boundRevision?: number
  failure?: RouterTurnFailure['code']
}
// The effect is acknowledged on transport acceptance. Keep its exact bytes for crash recovery
// until the native outcome and the Engine command have been reconciled.
const routerEnvelopes = family<RouterEnvelope>('router:envelope:')
const routerBindings = family<{ requestId: string; routerRequestSeq: number }>('router:binding:')
const planningOnly = '首轮只准备方案，说明步骤、风险和恢复办法。独立评审通过前不要执行。'
function stepInstructions(step: NonNullable<RouterEnvelope['planStep']>): string {
  if (step.stage === 'planning' && !step.planEvidenceId)
    return step.unassigned ? '请先准备方案，说明步骤、风险和恢复办法。方案确认前不要执行。'
      : '请根据反馈补齐方案，说明步骤、风险和恢复办法。方案确认前不要执行。'
  if (step.stage === 'planning') return '请根据反馈重新准备方案，修改后的方案仍需独立评审。不要执行。'
  if (step.stage === 'execution') return `方案 ${step.planEvidenceId} 已由 ${step.reviewerInstanceId} 独立评审通过。请只在原授权范围内执行，涉及发布仍需用户明确确认。`
  return `只评审方案 ${step.planEvidenceId}，不要执行。核对方案原文和依据后，用 orchestrator_report 提交，state 选 ready，decisions 中写一条决定，title 填 design_review，evidence 填 ${step.planEvidenceId}，chosen 填 approved 或 rejected，situation 和 rationale 写明情况和理由。缺少方案原文时请先索取。`
}
function continuation(step: NonNullable<RouterEnvelope['planStep']>, instructions: string) {
  const rule = stepInstructions(step)
  if (step.planSummary) {
    const full = [rule, JSON.stringify({ plan: step.planSummary }), instructions].join('\n')
    if (full.length <= 100_000) return full
  }
  const text = [rule, step.stage !== 'planning' && '请通过获准的材料核对方案原文。找不到对应版本时，请先索取，不要执行。',
    instructions].filter(Boolean).join('\n')
  if (text.length > 100_000) throw new Error('后续工作说明过长，请保留方案依据并缩短说明。')
  return text
}
const retryId = (retry: RouterRetry) => retryRelay(retry.id, retry.turn, retry.deliverySeq, retry.routerRequestSeq)

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  readonly scoped?: {
    router: ScopedRouter
    store: Store
    work(trigger: Trigger, ticket?: Ticket): Pick<RouterWork, 'workRef' | 'task'> | undefined
    active?(): boolean
    candidate: Engine['candidate']
    delivered: Engine['candidateDelivered']
  }
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  /** Omit for the original same-process DSH path. */
  readonly native?: SessionNativePort
  cancelRouterSession?(sessionId: string): Promise<void> | void
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys' | 'afterCommit'>
  readonly prompts: Pick<Prompts, 'current' | 'runtimeVersion' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'> & Partial<Pick<Effects, 'cancel'>>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly masterDirectory?: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Live presentation only. The reply owner always checks the exact channel. */
  routerCanReply?(): boolean
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Pick<Agent, 'id'>, ticket?: Ticket): Tool[]
  /** Organization and delegated-mandate ceiling, intersected with the original role tools. */
  workerTools?(ticket: Ticket): readonly string[]
  workerSkills?(ticket: Ticket): readonly string[]
  promptContext?(input: { role: NativeSessionAuthority['role']; ticket?: Ticket; trigger?: import('../core/index.ts').Trigger
    version: PromptVersion; selectedSkills?: readonly string[] }): PromptContext
  prepareReviewCard?(ticketId: string, requestId: string, text: string): Promise<string>
  sourceContext?(sessionId: string, triggerId: string): NativeSourceContext
  nativeEnvironment?(): Record<string, string | undefined>
  skillDirectory?(): string
  localTicket?(ticket: Ticket): boolean
  mayResumeWorker?(ticketId: string, assignmentId: string, launch?: { launch: true }): boolean
  /** Freeze new model requests and input deliveries while an exact stop set is confirmed. */
  executionHeld?(): boolean
  materialFetch?: Pick<import('../process-runtime/material-fetch.ts').MaterialFetch, 'authorizePath'>
  checkWorkerOperation?(ticket: Ticket, name: string, assignmentId?: string): Promise<void> | void
  beforeWorkerFile?(ticket: Ticket, nativeFileAssignment?: string): void
  /** Independent of execution admission: permits only exact frozen-owner receipt cancellation. */
  authorizeCapabilityStop?(operationId: string): void
  router(): RouterRecovery
  retryReview(target: Extract<RouterRetry, { kind: 'review' }>): void
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { entries: NativeSessionPolicy['skills']; dispose: () => void }; subagent?: true }

const byName = (a: { name: string }, b: { name: string }) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0

// Tool factories rebuild Zod objects even for unchanged inputs. Include nested checks and
// metadata (notably the report's deployment-dependent descriptions), never the executor.
const schemaKeys = new WeakMap<z.ZodType, string>()
const dynamicInputs = new WeakMap<object, number>()
let nextInput = 0
function schemaSignature(schema: z.ZodType): string {
  const cached = schemaKeys.get(schema)
  if (cached) return cached
  const signature = JSON.stringify(schema, (name, value) => {
    if (value instanceof z.ZodType) return [value.def, value.meta()]
    if (value instanceof z.core.$ZodCheck) return value._zod.def
    if (value instanceof RegExp) return value.toString()
    if (name === 'shape' && value && typeof value === 'object')
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    // Distinguish different catch/lazy providers without invoking them just to look up a schema.
    if ((name === 'catchValue' || name === 'getter') && typeof value === 'function') {
      if (!dynamicInputs.has(value)) dynamicInputs.set(value, ++nextInput)
      return dynamicInputs.get(value)
    }
    return value
  })
  schemaKeys.set(schema, signature)
  return signature
}

/** Strip Zod's hidden metadata. Only required names are unordered, never reorder tuple or union alternatives. */
function parametersFor(schema: z.ZodType): Record<string, unknown> {
  const json = JSON.stringify(z.toJSONSchema(schema), (name, value) => {
    if (Array.isArray(value)) return name === 'required' && value.every(item => typeof item === 'string') ? [...value].sort() : value
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    return value
  })
  return freezeSnapshot(JSON.parse(json) as Record<string, unknown>)
}

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
export const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
const designTools = new Set(['read', 'read_image', 'read_project_repository', 'glob', 'grep', 'web_search', 'web_fetch', 'skill', 'todo_write'])
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them. Inspect job_output with wait: false or omit wait. For a brief wait set timeout_ms <= 5000. Do not poll.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/** PowerShell's direct sleep command and built-in alias at command positions; this is a responsiveness guard, not a shell sandbox. */
const POWERSHELL_SLEEP = /(?:^|[;&|({\n])\s*(?:&\s*)?(?:Microsoft\.PowerShell\.Utility\\)?(?:Start-Sleep|sleep)\b/i
/**
 * The main Session's guard: it refuses a shell command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
export function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash' || name === 'pwsh') {
    const sleeps = typeof args.command === 'string' && (name === 'pwsh' ? POWERSHELL_SLEEP : SLEEP).test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * A running attachment can already contain turn/start while the input is still queued.
 * Follow both durable queues until the controller confirms idle. A claim is not consumption.
 */
class RestoredRouterInbox {
  private readonly queues = { 'next-step': [] as MessageId[], 'next-turn': [] as MessageId[] }
  private readonly claimed = new Map<MessageId, { seq: number; time: number }>()
  readonly unreadReviews = new Map<MessageId, { requestId: string; seq: number; time: number }>()
  private readonly restoredClaims = new Set<MessageId>()
  readonly dropped = new Set<MessageId>()
  readonly missingOnRestore = new Set<MessageId>()
  private notifications = 0
  private seq = -1
  private turn?: number
  private valid = true
  private ended = false

  constructor(events: readonly SessionEvent[], expectQueued = true, noLiveClaims = false) {
    for (const event of events) this.observe(event)
    // Discard historical claims from the retry barrier immediately when the
    // idle host attests that its only remaining inputs are still queued.
    if (noLiveClaims) this.claimed.clear()
    // A nonempty host snapshot without a corresponding queue or claim is not proof of a drain.
    if (expectQueued && this.empty) this.valid = false
    // A subsequent cancellation may empty an idle queue without starting a turn.
    this.ended = noLiveClaims
  }

  private get queued() { return this.queues['next-step'].length || this.queues['next-turn'].length }
  private get empty() { return !this.queued && !this.claimed.size }
  get drained() { return this.valid && this.ended && this.empty }
  get verified() { return this.valid }
  claimedOnly(id: MessageId): boolean {
    return this.valid && this.claimed.has(id) && !this.queues['next-step'].includes(id) && !this.queues['next-turn'].includes(id)
  }
  trackReview(id: MessageId, requestId: string): boolean {
    if (!this.claimedOnly(id)) return false
    this.unreadReviews.set(id, { requestId, ...this.claimed.get(id)! })
    return true
  }
  /** A nonempty snapshot can contain another pending message beside a lost pre-crash claim.
   * A lone claim may itself be in flight and cannot be discarded on idle alone. */
  trackRestoredClaim(id: MessageId): void {
    if (this.queued && this.claimedOnly(id)) this.restoredClaims.add(id)
  }
  releaseAfterDrain(dropped: Set<MessageId>): void {
    if (!this.valid || !this.ended || this.queued || this.notifications || !this.restoredClaims.size) return
    for (const id of this.claimed.keys()) if (!this.restoredClaims.has(id)) return
    for (const id of this.claimed.keys()) dropped.add(id)
    this.claimed.clear()
    this.restoredClaims.clear()
  }
  owns(id: MessageId): boolean {
    return this.valid && (this.claimed.has(id) || this.queues['next-step'].includes(id) || this.queues['next-turn'].includes(id))
  }

  claim(): void {
    // Native notifications follow the durable splice and carry no message identity of their own.
    if (++this.notifications > this.claimed.size) this.valid = false
  }

  observe(event: SessionEvent): void {
    if (!this.valid || event.seq <= this.seq) return
    this.seq = event.seq
    if (event.type === 'turn/start') {
      this.turn = event.data.turn
      this.ended = false
    } else if (event.type === 'turn/end') {
      this.ended = this.turn === event.data.turn
      this.turn = undefined
    } else if (event.type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted, outcome } = event.data
      const queue = this.queues[target]
      if (!queue || !Number.isSafeInteger(start) || !Number.isSafeInteger(removedCount)
        || start < 0 || removedCount < 0 || start + removedCount > queue.length) {
        this.valid = false
        return
      }
      const removed = queue.splice(start, removedCount, ...inserted.map(message => message.id))
      if (outcome === 'canceled') for (const id of removed) this.dropped.add(id)
      else for (const id of removed) {
        if (this.claimed.has(id)) this.valid = false
        this.claimed.set(id, { seq: event.seq, time: event.time })
      }
      for (const item of inserted) {
        this.unreadReviews.delete(item.id)
        if (this.restoredClaims.delete(item.id)) this.claimed.delete(item.id)
        this.dropped.delete(item.id)
        this.missingOnRestore.delete(item.id)
      }
    } else if (event.type === 'user/message' && this.turn !== undefined) {
      this.restoredClaims.delete(event.data.id)
      if (this.claimed.delete(event.data.id) && this.notifications) this.notifications--
    }
  }
}

/** A closed native Session has no live inbox. Replay its exact durable splice sequence without waking it. */
export function routerInboxOwns(events: readonly SessionEvent[], requestId: string): boolean {
  if (!requestId || !Array.isArray(events) || events.some((event, index) =>
    !Number.isSafeInteger(event.seq) || event.seq < 0 || index > 0 && event.seq <= events[index - 1]!.seq))
    throw new Error('无法确认任务的消息顺序。')
  const inbox = new RestoredRouterInbox(events, false)
  if (!inbox.verified) throw new Error('无法确认任务的消息是否已送达。')
  const id = messageId(requestId)
  return inbox.owns(id) || events.some(event => event.type === 'user/message' && event.data.id === id &&
    event.data.role === 'user' && event.data.source.kind === 'dsh-superagent' && event.data.source.form === 'relay')
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly routerRuns = new Map<string, RouterRun>()
  private readonly routerSessions = new Map<number, RouterSession>()
  private readonly routerDrives = new Map<string, { delivery: Promise<void>; done: Promise<void> }>()
  private readonly routerCommand = new AsyncLocalStorage<RouterCommand>()
  private readonly agentDelivery?: AgentDelivery
  private nativeDispose?: () => void
  private streamDispose?: () => void
  private interrupted?: { turn: number; previous?: number; messages: Set<string> }
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly skillSets = new WeakMap<[string, string][], Map<string, NativeSessionPolicy['skills']>>()
  private readonly reportParameters = new Map<string, Record<string, unknown>>()
  private readonly surfaces = new Map<string, { signature: string; skills: NativeSessionPolicy['skills']; tools: NativeSessionPolicy['tools']; instructions: string }>()
  private readonly retryHealth = new RetryHealth()
  private restoredInbox: RouterInbox = 'clear'
  // Scan persisted owners once on startup. Only this Session listener can add new Router failures.
  private checkRouterFailures = true
  private readonly consumedRelays = new Set<string>()
  private relayInbox = new RestoredRouterInbox([], false)
  private readonly routerTurn = new RouterTurn(() => this.routerModel(), (event, messages, previous) => {
    this.host.router().failed(event, id => messages.has(this.promptedId(id)), previous)
    this.checkRouterFailures = true
    this.refreshRouterHealth()
  }, (event, messages) => {
    const router = this.host.router()
    if (router.failed(event, id => messages.has(this.promptedId(id)), undefined, true)) {
      this.checkRouterFailures = true
      this.refreshRouterHealth()
    }
  })
  private lastModelFailure?: { detail: string; at: string }
  private appliedModel?: string
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    if (!host.native) this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', async ({ text, inspectReview, retry }, requestId) => {
      const current = () => !retry || requestId === retryId(retry) && this.canResume(retry)
      if (!current() || (retry && !this.routerIdle(retry))) return
      const body = inspectReview && host.prepareReviewCard ? await host.prepareReviewCard(inspectReview, requestId, text) : text
      if (!retry) return this.prompt(host.masterId, requestId, body, 'steer')
      if (!current() || !this.routerIdle(retry)) return
      await this.prompt(host.masterId, requestId, body, 'steer', () => {
        if (!current()) throw new Error('Router request was suspended or superseded')
      }, undefined, retry)
      host.router().sent(retry)
    }, { ordered: true })
    host.effects.handle('help', async (payload, requestId) => {
      if ('text' in payload) return this.retryDepartment(payload.retry, requestId, payload.text)
      const { id, retry } = payload
      const router = host.router()
      if (!router.help) throw new Later('Waiting for the delegation owner')
      const card = router.help.card(id)
      if (!card || requestId !== (retry ? retryId(retry) : id)) return
      if (retry && (!this.canResume(retry) || !this.routerIdle(retry))) return
      if (this.host.executionHeld?.()) throw new Later('Worker capability update')
      await this.prompt(host.masterId, requestId, card, 'steer', () => {
        if (!router.help?.card(id) || retry && !this.canResume(retry)) throw new Later('Help request changed')
      }, undefined, retry)
      if (retry) router.sent(retry)
    })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Resolve a lost native acknowledgement before inspecting a newer review or resending an old card. */
  private async retryDepartment(retry: Extract<RouterRetry, { kind: 'department' }>, requestId: string, text: string): Promise<void> {
    const host = this.host, router = host.router()
    if (requestId !== retryId(retry) || !router.department) return
    const current = () => this.canResume(retry) && router.department?.card(retry.id, retry.turn) === text
    const withdraw = !current() || !this.routerIdle(retry)
    let staged = false
    const authorize = () => {
      if (!current() || !staged && !this.routerIdle(retry)) throw new Later('Department readiness changed before admission')
      staged = true // The native stage itself may wake this Session before the second check.
    }
    if (this.retrySequence(retry) !== undefined && host.scoped) {
      if (withdraw) return
      await this.prompt(host.masterId, requestId, text, 'steer', authorize, undefined, retry)
      return router.sent(retry)
    }
    if (host.native?.recoverRouterDelivery) {
      const state = await host.native.recoverRouterDelivery({ sessionId: host.masterId, requestId: key(requestId), text, mode: 'steer' }, withdraw, authorize)
      if (state === 'accepted') return router.sent(retry)
      if (state === 'revoked' || state === 'cancelled') router.department.withdrawn(retry.id, retry.turn, state)
      return
    }
    if (withdraw) return
    await this.prompt(host.masterId, requestId, text, 'steer', authorize)
    router.sent(retry)
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    if (this.host.native) {
      if (this.nativeDispose) return
      this.nativeDispose = this.host.native.install({
        policy: (id, bind, queueRequestId) => this.nativePolicy(id, bind, queueRequestId),
        operationPolicy: id => this.nativeAuthority(id, this.ticketForId(id)),
        authorize: (id, operation, tool, file, invocationAssignment) => {
          this.authorizeNative(id, operation, tool, invocationAssignment)
          if (operation === 'tool' && tool && !file && WORK_TOOLS.includes(tool)) {
            const ticket = this.ticketForId(id)
            if (ticket) return this.host.checkWorkerOperation?.(ticket, tool, invocationAssignment)
          }
          if (operation === 'tool' && file) {
            const ticket = this.ticketForId(id)
            if (tool === 'read_image' && (!ticket || !file.assignmentId || latestAssignment(ticket)?.id !== file.assignmentId
              || latestAssignment(ticket)?.state === 'ended')) throw new Error('The image read requires the current Worker assignment')
            if (ticket) this.host.beforeWorkerFile?.(ticket, file.nativeFileAccess === true ? file.assignmentId : undefined)
            if (file.materialPath !== undefined) {
              if (!ticket || !file.assignmentId || !this.host.materialFetch || (tool !== 'read' && tool !== 'read_image'))
                throw new Error('Native material read requires the original Worker')
              return this.host.materialFetch.authorizePath(ticket, file.assignmentId, file.materialPath)
            }
          }
        },
        authorizeCapabilityStop: operationId => {
          if (this.host.closing() || this.host.lifetime.aborted) throw new Error('Superagent is stopping')
          if (!this.host.authorizeCapabilityStop) throw new Error('Native delivery cancellation has no capability maintenance owner')
          return this.host.authorizeCapabilityStop(operationId)
        },
        capabilityFrozen: () => Boolean(this.host.executionHeld?.()),
        tool: async (id, name, args, signal, assignmentId, nativeFileAccess) => {
          this.authorizeNative(id, 'tool', name)
          const ticket = this.ticketForId(id)
          const definition = this.host.tools({ id: id as SessionId }, ticket).find(tool => tool.name === name)
          if (!definition) throw new Error('Tool is not registered for this Session')
          const binding = this.routerBinding(id)
          if (binding) {
            signal.throwIfAborted()
            const input = definition.schema.parse(args)
            return this.executeRouterTool(binding, name, input, assignmentId, () => definition.execute(input, signal))
          }
          if (ticket && (assignmentId !== undefined || definition.requiresAssignment) && (!assignmentId || latestAssignment(ticket)?.id !== assignmentId))
            throw new Error('Worker tool invocation belongs to an obsolete or unknown assignment')
          if (ticket && name === 'orchestrator_report') {
            const report = args as { state?: string; missing_department?: unknown; decisions?: { title?: string }[] }
            if (Array.isArray(report?.decisions) && report.decisions.some(vote => vote?.title?.trim() === 'design_review') &&
              (report.state !== 'ready' || report.missing_department))
              throw new Error('请在提交完整评审结果时再记录方案是否通过。')
          }
          signal.throwIfAborted()
          const check = ticket && this.host.checkWorkerOperation?.(ticket, name, assignmentId)
          if (check) {
            await check
            signal.throwIfAborted()
            this.authorizeNative(id, 'tool', name)
            const current = this.ticketForId(id)
            if (!current || latestAssignment(current)?.id !== assignmentId) throw new Error('Obsolete Worker invocation')
            const fresh = this.host.tools({ id: id as SessionId }, current).find(tool => tool.name === name)
            if (!fresh) throw new Error('Worker tool permission changed')
            return fresh.execute(fresh.schema.parse(args), signal, nativeFileAccess ? assignmentId : undefined, assignmentId)
          }
          return definition.execute(definition.schema.parse(args), signal, nativeFileAccess && ticket ? assignmentId : undefined, ticket ? assignmentId : undefined)
        },
        event: event => this.nativeEvent(event),
        sourceContext: this.host.sourceContext?.bind(this.host),
      })
      return
    }
    const ctx = this.ctx
    this.streamDispose ??= ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (agent.id.startsWith('router/') && isRouterActivity(frame)) this.routerActivity(agent.id)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      if (agent.id === this.host.masterId) this.observeRouter(event)
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (agent.id === this.host.masterId && status === 'idle') this.routerBecameIdle()
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Reconcile durable decisions before asking the native host to authorize journal attachment. */
  async ensureRouters(cwd: string): Promise<void> {
    const { scoped, masterId, native } = this.host
    this.resumeScopedRouter('restore')
    const ids = new Set(this.activeRouterSessions())
    const failed = new Map<string, number>()
    let master = !!native?.recoverRouterDelivery || !!native?.current(masterId)
    if (scoped) {
      for (const { failure, target } of this.host.router().pending()) {
        const id = 'sessionId' in failure && typeof failure.sessionId === 'string' ? failure.sessionId
          : target.kind === 'department' && scoped.router.lookup(target.id)?.sessionId
        const seq = this.retrySequence(target)
        if (id && seq !== undefined && this.routerBinding(id)?.request.routerRequestSeq === seq) {
          ids.add(id)
          failed.set(id, target.turn)
        } else master = true
      }
    }
    if (master || !ids.size) await this.ensure(masterId, cwd, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of ids) {
      const binding = this.routerBinding(id)
      if (!binding || !scoped) continue
      if (scoped.router.isActive(binding.request)) {
        if (!this.routerPaused()) await this.ensure(id, cwd, '任务分派', 'orchestrator')
      } else if (failed.has(id) && scoped.router.lookup(binding.request.requestId)?.state === 'failed') {
        await this.restoreFailedRouter(binding, failed.get(id)!)
      }
    }
  }
  /** A failed request cannot authorize ensure(). Only replay a fully consumed, idle journal for retry accounting. */
  private async restoreFailedRouter(binding: RouterBinding, turn: number) {
    const { sessionId, routerRequestSeq, nativeRequestId } = binding.request, { native } = this.host
    if (!native || native.current(sessionId)?.status !== 'idle' || this.routerSessions.has(routerRequestSeq)) return
    const events = await native.inspect(sessionId)
    // Never replace a newer live observation with the result of the asynchronous read.
    if (this.routerSessions.has(routerRequestSeq) || native.current(sessionId)?.status !== 'idle' ||
      this.routerBinding(sessionId)?.request.routerRequestSeq !== routerRequestSeq || this.host.lifetime.aborted) return
    const inbox = new RestoredRouterInbox([], false)
    let consumed = false, current: number | undefined, seq = -1
    for (const event of events) {
      if (!Number.isSafeInteger(event.seq) || event.seq <= seq) return
      seq = event.seq
      inbox.observe(event)
      if (event.type === 'turn/start') { current = event.data.turn; consumed = false }
      if (event.type === 'turn/end') current = undefined
      if (event.type === 'user/message' && current === turn && event.data.id === messageId(nativeRequestId) &&
        event.data.role === 'user' && event.data.source.kind === 'dsh-superagent' && event.data.source.form === 'relay') consumed = true
    }
    if (!consumed || !inbox.drained) return
    this.scopedSession(binding).inbox = 'clear'
    this.restoreScopedSession(binding, events, true)
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<Agent | NativeSession> {
    if (role === 'worker' && this.host.executionHeld?.()) throw new Later('Worker creation is frozen for a pending capability change')
    if (this.host.native) {
      const settings = this.host.store.settings()
      // Attachment snapshots and following events share the native journal's
      // order. A separate inspect/restore here can race a newer retry event.
      const session = await this.host.native.ensure({ sessionId: id, cwd, title, role,
        model: role === 'orchestrator' ? settings.eval.model : settings.executor.model })
      if (role === 'orchestrator') this.appliedModel = modelName(settings.eval.model)
      return session
    }
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model,
      { syncExisting: role === 'orchestrator' })
    if (role === 'orchestrator') {
      this.appliedModel = modelName(settings.eval.model)
      const { session, status, inbox } = result.agent
      this.restoreRouter(session.snapshotEvents(), status === 'idle', !inbox.nextStep.length && !inbox.nextTurn.length)
    }
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** Syncs the live orchestrator Session's model to the current `eval.model` setting when already loaded. */
  async syncOrchestratorModel(): Promise<void> {
    const model = this.host.store.settings().eval.model
    if (!model || this.host.closing() || this.host.lifetime.aborted) return
    if (this.host.native) {
      if (this.host.executionHeld?.()) return
      const ids = new Set([this.host.masterId, ...Array.from(this.routerSessions.values(), session => session.id)])
      for (const sessionId of ids) {
        if (!this.host.native.current(sessionId)) continue
        if (sessionId !== this.host.masterId) {
          const binding = this.routerBinding(sessionId)
          if (!binding || !this.host.scoped?.router.isActive(binding.request) || this.routerPaused()) continue
        }
        await this.host.native.ensure({ sessionId, cwd: this.host.masterDirectory ?? '',
          title: sessionId === this.host.masterId ? 'dsh-superagent orchestrator' : '任务分派', role: 'orchestrator', model })
      }
      this.appliedModel = modelName(model)
      return
    }
    const live = this.ctx.agents.get(this.host.masterId as SessionId)
    if (!live) return
    await initializeRoleModel(this.ctx, live, model, { syncExisting: true })
    this.appliedModel = modelName(model)
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    if (this.host.native) return this.host.native.holds(sessionId, key(requestId))
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery!.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void, retry?: RouterRetry): Promise<void> {
    if (this.host.scoped && sessionId === this.host.masterId && mode === 'steer') {
      const envelope = this.routerEnvelope(requestId, text, retry)
      if (envelope === null) return
      if (envelope) return this.driveRouter(envelope, authorize, accepted)
    }
    if (this.host.native) return this.host.native.deliver({ sessionId, requestId: key(requestId), text, mode }, { authorize, accepted })
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery!.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** Journal a passive job result under the original delivery identity. It must never start a turn. */
  async injectShellEvidence(sessionId: string, requestId: string, text: string, summary: string): Promise<void> {
    const ticket = this.ticketForId(sessionId), assignment = ticket && latestAssignment(ticket)
    if (!ticket || !assignment || !requestId || !text.trim()) throw new Error('无法确认命令结果所属的任务。')
    const authorize = () => {
      this.authorizeNative(sessionId, 'delivery')
      const current = this.ticketForId(sessionId)
      if (!current || current.decisionId !== ticket.decisionId || latestAssignment(current)?.id !== assignment.id)
        throw new Error('任务已经变化，不能把之前的命令结果交给新任务。')
    }
    authorize()
    await this.prompt(sessionId, requestId, text, { inject: summary }, authorize)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string, inspectReview?: string, retry?: RouterRetry): void {
    // Augment the original review before the durable enqueue. Replays must retain the exact stored body.
    if (retry?.kind === 'review') {
      const card = JSON.parse(text)
      card.instruction += ' The previous turn left this review undecided. Plain text cannot resolve it. You must call orchestrator_result_review'
        + ' to accept verified evidence or continue authorized work. If a department is missing, use orchestrator_department_wait.'
        + ' Check all inputs, including notes. If any remain unconsumed, accept is forbidden. Use orchestrator_result_review with decision.kind=continue to arrange the remaining work.'
        + ' Read any recorded answer before requesting human input. Do not repeat an answered question.'
        + ' If human input is necessary, specify the exact question for the original conversation. Only a Worker can call orchestrator_report with state=blocked and human_action to record that question.'
      text = JSON.stringify(card)
    }
    if (text.startsWith('{')) {
      try {
        const card = JSON.parse(text) as { kind?: unknown; ticket_id?: unknown; assignment_id?: unknown; review_id?: unknown } | null
        if (card?.kind === 'result_review' && typeof card.ticket_id === 'string'
          && typeof card.assignment_id === 'string' && typeof card.review_id === 'string') {
          const ticket = this.host.store.tickets.get(card.ticket_id)
          const assignment = ticket && latestAssignment(ticket)
          if (assignment?.id === card.assignment_id) {
            for (const prior of assignment.resultReviews ?? []) {
              if (prior.id === card.review_id) continue
              this.host.effects.cancel?.('relay', prior.id)
              if (prior.modelFailure) {
                const priorRetry: Extract<RouterRetry, { kind: 'review' }> = {
                  kind: 'review', id: prior.id, turn: prior.modelFailure.turn, ticketId: ticket!.id, assignmentId: assignment.id,
                  ...(prior.modelFailure.deliverySeq !== undefined && { deliverySeq: prior.modelFailure.deliverySeq }),
                  ...('routerRequestSeq' in prior.modelFailure && typeof prior.modelFailure.routerRequestSeq === 'number'
                    && { routerRequestSeq: prior.modelFailure.routerRequestSeq }),
                }
                this.host.effects.cancel?.('relay', retryId(priorRetry))
              }
            }
          }
        }
      } catch { /* Leave malformed or non-review payloads untouched for downstream guards. */ }
    }
    this.host.effects.enqueue('relay', requestId, { text, ...(retry && { retry }), ...(inspectReview ? { inspectReview } : {}) })
  }
  relayHelp(id: string, retry?: Extract<RouterRetry, { kind: 'help' }>): void {
    this.host.effects.enqueue('help', retry ? retryId(retry) : id, { id, ...(retry && { retry }) })
  }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    if (this.host.native) {
      if (!this.host.native.current(this.host.masterId)) return
      const text = JSON.stringify(value)
      return this.host.native.deliver({ sessionId: this.host.masterId, requestId: `notice:${name}:${key(text)}`, text, mode: { inject: summary } })
    }
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery!.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      const loaded = this.host.native ? this.host.native.current(sessionId) : this.ctx.agents.get(sessionId as SessionId)
      return loaded && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Share only the frozen report projection. Its structural key includes the account description and help/artifact fields. */
  private wireParameters(name: string, schema: z.ZodType): Record<string, unknown> {
    if (name !== 'orchestrator_report') return parametersFor(schema)
    const signature = schemaSignature(schema)
    const cached = this.reportParameters.get(signature)
    if (cached) return cached
    const parameters = parametersFor(schema)
    this.reportParameters.set(signature, parameters)
    if (this.reportParameters.size > 16) this.reportParameters.delete(this.reportParameters.keys().next().value!)
    return parameters
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      const parameters = this.wireParameters(name, schema)
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters,
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    if (this.lastModelFailure) {
      this.host.health.set({ state: 'error', detail: `Router 模型异常 · ${this.lastModelFailure.detail}`, at: this.lastModelFailure.at })
      return
    }
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private routerModel(): string { return this.appliedModel ?? modelName(this.host.store.settings().eval.model) }
  /** A recovered readiness cycle can predate sequenced failures. Its issued offer still identifies the native turn. */
  private retrySequence(target: Pick<RouterRetry, 'kind' | 'routerRequestSeq'> & { id?: string }): number | undefined {
    return target.routerRequestSeq ?? (target.kind === 'department' && target.id
      ? this.host.scoped?.router.lookup(target.id)?.routerRequestSeq : undefined)
  }
  private canResume(target: RouterRetry): boolean {
    const seq = this.retrySequence(target), session = seq && this.routerSessions.get(seq)
    return !this.host.closing() && !this.host.lifetime.aborted && !this.host.executionHeld?.()
      && this.host.router().eligible(target, session ? session.tracker.model : this.routerTurn.model)
  }
  private refreshRouterHealth() {
    const pending = this.host.router().pending()
    const blocked = pending.find(({ target, failure }) => target.kind === 'review' && !failure.retryAt && !failure.retrySentAt)
    const first = (blocked ?? pending[0])?.failure
    const recovery = blocked?.target.kind === 'review'
      ? ` · 工单 ${blocked.target.ticketId} 复核受阻，${blocked.failure.code === 'AUTH' ? '模型认证失败' : '自动重试次数已耗尽'}，请检查并切换任务路由模型后继续复核`
      : pending[0]?.target.kind === 'department' && first?.code === 'MALFORMED_RESPONSE' && !first.retrySentAt
      ? ' · 已暂停重复检查部门，切换任务路由模型后可继续' : ''
    this.lastModelFailure = first && { at: first.at, detail: first.model + ' · ' + first.code + ' · ' + pending.length + ' 项待处理' + recovery }
    this.updateModelHealth()
    return pending
  }
  private routerIdle(target: Pick<RouterRetry, 'kind' | 'routerRequestSeq'> & { id?: string }): boolean {
    const seq = this.retrySequence(target)
    if (seq !== undefined) {
      const session = this.routerSessions.get(seq)
      return !!session && (session.inbox === 'clear' || session.inbox === 'passive' && target.kind !== 'candidate')
        && this.host.native?.current(session.id)?.status === 'idle'
    }
    const id = this.host.masterId
    if (this.host.native) return (this.restoredInbox === 'clear' || this.restoredInbox === 'passive' && target.kind !== 'candidate')
      && this.host.native.current(id)?.status === 'idle'
    const master = this.ctx.agents.get(id as SessionId)
    return master?.status === 'idle' && !master.inbox.nextStep.length && !master.inbox.nextTurn.length
  }
  canReofferDepartment(id: string): boolean {
    const row = this.host.scoped?.router.lookup(id)
    if (!row) return this.host.native?.current(this.host.masterId)?.status !== 'running'
    return row.state === 'failed' || this.routerIdle({ kind: 'department', routerRequestSeq: row.routerRequestSeq })
  }
  /** Run on a normal business pass. Only an idle Router can receive a new recovery relay. */
  resumeRouter(): void {
    this.resumeScopedRouter()
    if (this.relayInbox.dropped.size) this.settleBlockers(false)
    // The first pass can precede the idle event and find no failures. Check deferred receipts before the fast path.
    if (this.routerTurn.hasDeferredReview && this.routerIdle({ kind: 'review' })) {
      this.routerTurn.flushDeferredReview((event, messages) => {
        const router = this.host.router(), reviews = new Set(router.reviewRelays())
        if (router.failed(event, id => reviews.has(id) && messages.has(this.promptedId(id)), undefined, true))
          this.checkRouterFailures = true
      })
    }
    if (!this.checkRouterFailures) return
    const pending = this.refreshRouterHealth()
    if (!pending.length) { this.checkRouterFailures = false; return }
    for (const { target } of pending) {
      if (!this.routerIdle(target)) continue
      const requestId = retryId(target)
      if (this.host.effects.pending(target.kind === 'help' || target.kind === 'department' ? 'help' : 'relay', requestId) || !this.canResume(target)) continue
      if (target.kind === 'candidate') {
        this.relay(requestId, JSON.stringify({ kind: 'resume_candidate', eval_id: target.id, trigger_id: target.triggerId,
          retry_of_turn: target.turn, next_action: 'The model request failed. Check this still-pending candidate and decide under its original constraints.' }), undefined, target)
      } else if (target.kind === 'help') this.relayHelp(target.id, target)
      else if (target.kind === 'department') {
        const card = this.host.router().department?.card(target.id, target.turn)
        if (card) this.host.effects.enqueue('help', requestId, { text: card, retry: target })
      } else this.host.retryReview(target)
      break
    }
  }
  /** Resolve only durable owners. A quoted card, title or workRef is never a routing credential. */
  private routerEnvelope(requestId: string, text: string, retry?: RouterRetry): RouterEnvelope | null | undefined {
    const scoped = this.host.scoped!
    const currentReview = (ticketId: string | undefined, assignmentId: string | undefined, reviewId: string) => {
      const t = ticketId ? scoped.store.tickets.get(ticketId) : undefined
      const a = t && latestAssignment(t)
      const latest = a?.resultReviews?.at(-1)
      return !!t && liveTicket(t) && !!a && a.id === assignmentId && !!latest && latest.id === reviewId
        && !latest.decision && !departmentEvidence(a, latest)
    }
    const saved = scoped.store.get(routerEnvelopes(requestId)), row = saved && scoped.router.lookup(requestId)
    if (row) {
      if (row.state !== 'active' && row.state !== 'quarantined') return null
      if (saved.kind === 'review' && !currentReview(saved.work.ticketId, saved.work.assignmentId, saved.ownerId)) return null
      return saved
    }
    let card: Record<string, unknown>
    try { card = JSON.parse(text) } catch { return }
    const kind = card?.kind === 'candidate' || card?.kind === 'resume_candidate' ? 'candidate'
      : card?.kind === 'result_review' ? 'review' : card?.kind === 'worker_help' ? 'help'
      : card?.kind === 'department_ready' ? 'department' : undefined
    if (!kind) return
    const ticket = typeof card.ticket_id === 'string' && kind !== 'candidate' ? scoped.store.tickets.get(card.ticket_id) : undefined
    const triggerId = kind === 'candidate' ? card.trigger_id : ticket?.origin.triggerId
    const trigger = typeof triggerId === 'string' && scoped.store.triggers.get(triggerId)
    if (!trigger) return null
    if (kind === 'department' && retry && card.ready_attempt_id !== retryRelay(retry.id, retry.turn)) return null
    const ownerId = kind === 'candidate' ? scoped.candidate(trigger.id)?.evalId
      : kind === 'review' ? card.review_id : kind === 'help' ? card.request_id : retry?.id ?? card.ready_attempt_id
    if (typeof ownerId !== 'string') return null
    if (retry ? retry.kind !== kind || retry.id !== ownerId || requestId !== retryId(retry)
      : kind === 'candidate' ? requestId !== 'candidate:' + ownerId && !requestId.startsWith('resume-candidate:' + ownerId + ':')
        : requestId !== ownerId) return null
    if (kind !== 'candidate' && (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== card.assignment_id)) return null
    const target = ticket ?? (trigger.dispatch?.targetTicketId ? scoped.store.tickets.get(trigger.dispatch.targetTicketId) : undefined)
    const basis = scoped.work(trigger, target)
    if (!basis) return
    const assignment = ticket && latestAssignment(ticket)
    if (kind === 'review' && !currentReview(ticket?.id, assignment?.id, String(card.review_id))) return null
    const review = (kind === 'review' || kind === 'department') && assignment?.resultReviews?.find(item => item.id === card.review_id)
    if (kind === 'review' && review && assignment && departmentEvidence(assignment, review)) return null
    const planStep = review && ticket && assignment ? scoped.router.planStep(basis.workRef, ticket, assignment, review) : undefined
    if (planStep) text = JSON.stringify({ ...card, nextStage: planStep.stage, planEvidenceId: planStep.planEvidenceId,
      planAuthors: planStep.authors, reviewerInstanceId: planStep.reviewerInstanceId, reviewDecisionId: planStep.reviewDecisionId,
      routing: (kind === 'department' ? '请核对待选部门是否符合要求。' : '使用 orchestrator_result_review 选择 continue，传递已核实的方案内容或有权读取的材料。') +
        (planStep.stage === 'design_review' ? '只交给一个未参与撰写方案的部门。' : '') + stepInstructions(planStep) })
    const work: RouterWork = { ...basis, requestId, text, ...(target && { ticketId: target.id, assignmentId: latestAssignment(target)?.id }),
      ...(!target && trigger.source === 'delegation' && { delegationTriggerId: trigger.id }),
      ...(retry && { nativeRelayId: retryRelay(retry.id, retry.turn, retry.deliverySeq) }) }
    return { work, kind, ownerId, triggerId: trigger.id, retry, planStep, ...(typeof card.review_id === 'string' && { reviewId: card.review_id }) }
  }

  /** A restored Session can ask for its original policy before the current owner reattaches. */
  private routerBinding(sessionId: string): RouterBinding | undefined {
    const scoped = this.host.scoped
    if (!scoped || !sessionId.startsWith('router/')) return
    const run = this.routerRuns.get(sessionId)
    if (run) return run
    const saved = scoped.store.get(routerBindings(sessionId))
    const envelope = saved && scoped.store.get(routerEnvelopes(saved.requestId))
    const row = saved && scoped.router.lookup(saved.requestId)
    if (!envelope || !row || row.routerRequestSeq !== saved.routerRequestSeq || row.sessionId !== sessionId) return
    return { envelope, request: scoped.router.request(envelope.work, row) }
  }
  routerTrigger(sessionId: string): Trigger | undefined {
    const binding = this.routerBinding(sessionId)
    return binding && this.host.scoped!.store.triggers.get(binding.envelope.triggerId)
  }
  routerTicket(sessionId: string): Ticket | undefined {
    const id = this.routerBinding(sessionId)?.request.attribution.ticketId
    return id ? this.host.store.tickets.get(id) : undefined
  }
  activeRouterSessions(): string[] {
    const scoped = this.host.scoped
    return scoped ? [...new Set([...this.routerRuns.keys(), ...pendingRouterRequests(scoped.store)
      .filter(item => item.instanceId === scoped.router.instanceId).map(item => item.sessionId)])] : []
  }
  async drainRouter(): Promise<void> {
    await Promise.allSettled([...this.routerDrives.values()].map(run => run.done))
  }

  private routerPaused() {
    const { scoped } = this.host
    return this.host.closing() || this.host.lifetime.aborted || this.host.executionHeld?.() || scoped?.active?.() === false ||
      scoped?.store.settings().paused
  }
  /** Only a continuation for the accepted result may reuse the original turn's prompt revision. */
  private authorizeRouter(envelope: RouterEnvelope, request?: ScopedRouterRequest,
    access?: 'read' | 'bind' | { tool: string }): number | undefined {
    const scoped = this.host.scoped!, { triggerId, kind, ownerId, work } = envelope
    if (this.routerPaused()) throw new Later('任务已暂停，请稍后再试。')
    const trigger = scoped.store.triggers.get(triggerId)
    const ticket = work.ticketId ? this.host.store.tickets.get(work.ticketId) : undefined
    if (!trigger || scoped.work(trigger, ticket)?.workRef !== work.workRef) throw new Error('请求与原任务不符。')
    const tool = typeof access === 'object' ? access.tool : undefined
    const session = request && this.routerSessions.get(request.routerRequestSeq)
    const running = session?.boundRevision !== undefined && session.id === request?.sessionId &&
      this.host.native?.current(session.id)?.status === 'running'
    if (request && !scoped.router.isActive(request)) {
      const row = scoped.router.decidedRequest(request), saved = row?.decision
      if (!saved) throw new Error('这次请求已失效。')
      if (access === 'read') return
      if (tool === 'orchestrator_read' && running) return
      if (kind !== 'review' || ticket?.origin.triggerId !== trigger.id || saved.kind !== 'review')
        throw new Error('这次请求已失效。')
      const proof = this.routerDecision({ envelope, request })
      if (!proof || saved.id !== proof.id || saved.outcome !== proof.outcome || saved.evidenceRef !== proof.evidenceRef)
        throw new Error('这次请求已失效。')
      // Replaying an exact judgement is a read, even if the continuation already created a new assignment.
      if (tool === 'orchestrator_result_review') return
      if (running && saved.outcome === 'accepted' && !row.resultReplyId && !ticket.cancellation &&
        latestAssignment(ticket)?.id === work.assignmentId && (trigger.channel || ticket.channels.length)) {
        if (tool === 'orchestrator_reply') return
        if (access === 'bind') return session.boundRevision
      }
      throw new Error('这次请求已失效。')
    }
    if (kind === 'candidate') {
      const evaluation = scoped.candidate(trigger.id)?.thread.evaluating
      if (evaluation?.id !== ownerId || evaluation.pausedAt || evaluation.delivered && Date.parse(evaluation.deadline) <= Date.now() ||
        work.ticketId && (!ticket || trigger.dispatch?.targetTicketId !== ticket.id || latestAssignment(ticket)?.id !== work.assignmentId))
        throw new Error('本次任务分派已结束。')
      return
    }
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || ticket.origin.triggerId !== trigger.id || !assignment || assignment.id !== work.assignmentId)
      throw new Error('任务已经变化，请按最新要求处理。')
    const router = this.host.router()
    if (kind === 'review') {
      const review = assignment.resultReviews?.at(-1)
      if (!review || review.id !== ownerId || review.decision || departmentEvidence(assignment, review) ||
        !router.matchesReview(ticket, assignment, review))
        throw new Error('核对结果已经变化，请重新查看。')
    } else if (!router[kind]?.pending().some(item => item.id === ownerId && item.ticketId === ticket.id && item.assignmentId === assignment.id)) {
      // ParentHelp persists before the resolving tool returns. A parallel read can land in this gap.
      if (kind === 'help' && request && running && tool === 'orchestrator_read' && this.routerDecision({ envelope, request })) return
      throw new Error('这次协助请求已经结束。')
    }
  }

  /** Recheck the bound request after asynchronous target selection, before the Engine writes anything. */
  checkRouterCommand(): void {
    const binding = this.routerCommand.getStore()
    if (binding) this.authorizeRouter(binding.envelope, binding.request, binding)
  }
  /** Help commits in its own transaction. Schedule the pass only after this command's scoped decision. */
  requestPassAfterDecision(requestPass: () => void): void {
    const command = this.routerCommand.getStore()
    if (command) command.requestPass = requestPass
    else this.host.store.afterCommit(requestPass)
  }
  /** The original reply command queues synchronously. Sending still happens outside the transaction. */
  queueRouterReply(enqueue: () => Reply): Reply {
    const command = this.routerCommand.getStore()
    if (!command || command.envelope.kind !== 'review' || this.host.scoped!.router.isActive(command.request)) return enqueue()
    this.checkRouterCommand()
    return this.host.scoped!.router.queueResultReply(command.request, enqueue)
  }
  applyRouterCommand<T>(apply: () => T): T {
    const binding = this.routerCommand.getStore()
    if (!binding) return apply()
    const { store, router } = this.host.scoped!
    // Several stops for one follow-up share the outer synchronous dispatch and its authorization.
    if (binding.tool === 'orchestrator_route' && router.ownsDispatch(binding.envelope.work.workRef, binding.envelope.ownerId) &&
      router.isActive(binding.request)) return apply()
    return store.atomic(() => {
      this.checkRouterCommand()
      const value = binding.envelope.kind === 'candidate'
        ? router.applyingDispatch(binding.request, binding.envelope.ownerId, apply) : apply()
      if (router.isActive(binding.request)) {
        const proof = this.routerDecision(binding)
        if (proof) this.commitRouterDecision(binding, proof)
      }
      return value
    })
  }
  private commitRouterDecision({ request }: RouterBinding, decision: RouterDecision): void {
    const { router, store } = this.host.scoped!
    const saved = router.commit(request, () => decision)
    store.afterCommit(() => {
      const run = this.routerRuns.get(request.sessionId)
      if (run?.request.routerRequestSeq === request.routerRequestSeq) run.finish({ state: 'decided', decision: saved })
    })
  }
  /** Only the original owner's persisted decision is proof of success. */
  private routerDecision({ request, envelope }: RouterBinding): RouterDecision | undefined {
    const scoped = this.host.scoped!
    const { kind, ownerId, work, reviewId, triggerId } = envelope
    const id = key('router-decision', request.requestId, String(request.routerRequestSeq))
    if (kind === 'candidate') {
      const decision = scoped.store.decisions.get(key('decision', ownerId))
      if (!decision || decision.evalId !== ownerId || !decision.triggerIds.includes(triggerId)) return
      const ticket = decision.ticketId ? scoped.store.tickets.get(decision.ticketId) : undefined
      const first = work.assignmentId ? ticket?.assignments.find(item => item.id === work.assignmentId) :
        decision.kind === 'accept' ? ticket?.assignments[0] : undefined
      return { id: decision.id, kind: 'dispatch', ticketId: ticket?.id, assignmentId: first?.id,
        outcome: decision.kind === 'accept' ? 'accepted' : decision.kind === 'unavailable' ? 'deferred' : 'rejected',
        targets: ticket && first ? scoped.router.participants(ticket, first) : undefined,
        stage: request.riskProfile.firstStage, summary: decision.mandate?.scope.trim() || reasonText(decision.reason) || decision.kind }
    }
    const ticket = work.ticketId && scoped.store.tickets.get(work.ticketId)
    const assignment = ticket ? ticket.assignments.find(item => item.id === work.assignmentId) : undefined
    if (!ticket || ticket.origin.triggerId !== triggerId || !assignment) return
    if (kind === 'help') {
      const { retry } = envelope
      if (retry ? retry.kind !== 'help' || retry.id !== ownerId || work.requestId !== retryId(retry) : work.requestId !== ownerId) return
      return scoped.router.helpDecision(work, ownerId)
    }
    const review = assignment.resultReviews?.find(item => item.id === reviewId)
    const decision = review?.decision
    if (!decision) return
    const targets = decision.kind === 'continue' ? decision.targetInstanceIds ?? (decision.targetInstanceId ? [decision.targetInstanceId] : undefined) : undefined
    return { id, kind: 'review', outcome: decision.kind === 'accept' ? 'accepted' : 'continue', summary: decision.summary,
      evidenceRef: review?.evidenceRef, targets }
  }

  /** The pending evaluation carries the authenticated parent assignment. Instructions
   * are for the participants only. They are never read back as stage authority. */
  private assignmentGuidance(request: ScopedRouterRequest) {
    const scoped = this.host.scoped
    const envelope = scoped?.store.get(routerEnvelopes(request.requestId))
    if (!scoped || envelope?.kind !== 'candidate') return
    const candidate = scoped.candidate(envelope.triggerId)
    if (!candidate || candidate.evalId !== envelope.ownerId) return
    const basis = candidate.thread.evaluating?.basis
    const work = basis?.via === 'delegation' ? basis.delegation.delegatedWork : undefined
    if (work?.kind === 'planning') {
      const format = scoped.store.triggers.get(envelope.triggerId)?.dispatch?.acceptanceSpec
        ? '请把方案文档放在任务目录中。' : '请直接提交文字方案，不能写入文件。'
      return { delegatedWork: work,
        routing: '本次只负责方案。请整理需求、验收标准、风险和恢复方法。' + format + '不要修改代码或创建拉取请求。' }
    }
    if (work?.kind === 'design_review') return { delegatedWork: work,
      routing: stepInstructions({ stage: 'design_review', planEvidenceId: work.planEvidenceId, authors: work.authors, planSummary: undefined }) }
    if (work?.kind === 'execution') return { delegatedWork: work, routing:
      (work.requiresDesignReview ? '方案 ' + work.designApproval.planEvidenceId + ' 已通过独立评审。' : '') +
      '请完成上级安排的执行或验证工作，按原验收要求提交证据。合并或上线仍需用户确认。' }
    if (work?.kind === 'coordinate') return { delegatedWork: work, routing:
      (work.requiresDesignReview ? planningOnly : '') + '由你安排各部门协作，核对全部验收要求后再将结果交回上级。' }
    if (request.riskProfile.requiresDesignReview && basis?.via !== 'delegation') return { routing: planningOnly }
  }

  private routerDelivery(request: ScopedRouterRequest) {
    const { sessionId, nativeRequestId, attribution, routerRequestSeq, workStateBrief, riskProfile } = request
    const card = JSON.parse(request.text)
    const text = JSON.stringify({ ...card, attribution, routerRequestSeq,
      ...this.assignmentGuidance(request),
      workStateBrief: JSON.parse(workStateBrief), riskProfile })
    return { sessionId, requestId: nativeRequestId, text, mode: 'steer' as const }
  }
  /** A reply or stop addressed to this ticket must not wait behind its own unanswered review.
   * Fence the old turn first, including any asynchronous review tool that has not yet executed the Engine CAS. */
  private supersedeOpenReview(envelope: RouterEnvelope): void {
    const { work, kind, triggerId } = envelope
    if (kind !== 'candidate' || !work.ticketId || !work.assignmentId) return
    const { router, store } = this.host.scoped!
    const dispatch = store.triggers.get(triggerId)?.dispatch
    if (!dispatch || dispatch.operation === 'new' || dispatch.targetTicketId !== work.ticketId) return
    const old = pendingRouterRequests(store).find(row => row.instanceId === router.instanceId && row.workRef === work.workRef)
    if (!old || old.requestId === work.requestId) return
    const prior = store.get(routerEnvelopes(old.requestId))
    if (prior?.kind !== 'review' || prior.work.ticketId !== work.ticketId || prior.work.assignmentId !== work.assignmentId) return
    const ticket = store.tickets.get(work.ticketId), review = ticket && latestAssignment(ticket)?.resultReviews?.at(-1)
    if (review?.id !== prior.ownerId || review.decision) return
    store.atomic(() => {
      router.invalidateIfActive(old)
      router.failed(prior.work, old, 'INTERRUPTED')
      store.afterCommit(() => this.routerRuns.get(old.sessionId)?.finish({ state: 'failed', code: 'INTERRUPTED' }))
    })
  }
  /** A new readiness cycle can replace only the expired offer of this very same department wait. */
  private supersedeDepartmentOffer({ kind, work, ownerId, reviewId }: RouterEnvelope): void {
    if (kind !== 'department') return
    const { router, store } = this.host.scoped!
    const offers = this.host.router().department?.pending()
    const current = offers?.find(todo => todo.id === ownerId && todo.ticketId === work.ticketId && todo.assignmentId === work.assignmentId)
    if (!current) return
    // A catalog change gives the replacement offer a new signature. Only retire the idle, obsolete
    // offer for this same assignment and review, never another pending decision or a recovery relay.
    const pending = pendingRouterRequests(store).find(row => row.instanceId === router.instanceId && row.workRef === work.workRef)
    if (!pending || pending.requestId === work.requestId) return
    const old = router.lookup(pending.requestId)
    if (!old || old.state !== 'active' || old.workRef !== work.workRef || old.ticketId !== work.ticketId ||
      old.assignmentId !== work.assignmentId || !this.canReofferDepartment(old.requestId)) return
    const previous = store.get(routerEnvelopes(old.requestId))
    if (previous?.kind !== 'department' || previous.reviewId !== reviewId || previous.retry ||
      offers?.some(todo => todo.id === previous.ownerId)) return
    store.atomic(() => {
      router.failed(previous.work, old, 'INTERRUPTED')
      store.afterCommit(() => {
        const run = this.routerRuns.get(old.sessionId)
        if (run?.request.routerRequestSeq === old.routerRequestSeq) run.finish({ state: 'failed', code: 'INTERRUPTED' })
      })
    })
  }
  private finishRouterFailure(request: ScopedRouterRequest, session: RouterSession, code: RouterTurnFailure['code']) {
    this.host.store.afterCommit(() => {
      session.failure = code
      const run = this.routerRuns.get(request.sessionId)
      if (run?.request.routerRequestSeq === request.routerRequestSeq) run.finish({ state: 'failed', code })
    })
  }
  private finishStoppedReview({ request, envelope }: RouterBinding, session: RouterSession) {
    // Manual cancellation is final even before idle. A watchdog cancellation already
    // fenced its request and must instead be reconciled against that durable timeout.
    if (envelope.kind === 'review' && !this.host.closing() && !this.host.lifetime.aborted &&
        this.host.scoped?.router.isActive(request)) this.finishRouterFailure(request, session, 'INTERRUPTED')
  }
  private restoreScopedSession(binding: RouterBinding, events: readonly SessionEvent[], idle: boolean) {
    const session = this.scopedSession(binding)
    const ids = new Set([messageId(binding.request.nativeRequestId)])
    if (session.tracker.restore(events, ids, idle) === 'interrupted') this.finishStoppedReview(binding, session)
  }
  private scopedSession({ request, envelope }: RouterBinding): RouterSession {
    const { router } = this.host.scoped!, { requestId, routerRequestSeq, sessionId } = request
    const existing = this.routerSessions.get(routerRequestSeq)
    if (existing) return existing
    const failure = (event: RouterTurnFailure, _messages: ReadonlySet<string>, previous?: number) => {
      if (event.skipReview && envelope.kind === 'review' || !router.isActive(request)) return
      const retrying = (event.code === 'EMPTY_RESPONSE' || event.code === 'TIMEOUT') && router.lookup(requestId)?.attempt === 1
      if (!retrying && this.host.router().failed(event, id => id === requestId, previous)) {
        this.checkRouterFailures = true
        this.refreshRouterHealth()
      }
      this.finishRouterFailure(request, session, event.reviewError?.code ?? event.code)
    }
    const session: RouterSession = { id: sessionId, inbox: 'pending', tracker: new RouterTurn(() => this.routerModel(), failure, failure, request) }
    this.routerSessions.set(routerRequestSeq, session)
    return session
  }
  private routerActivity(sessionId: string) {
    const run = this.routerRuns.get(sessionId)
    if (run && !this.host.lifetime.aborted && !this.host.closing() && this.host.scoped?.router.isActive(run.request))
      run.touch?.()
  }
  /** The transport receipt releases the delivery effect. The turn remains tracked independently until a real outcome. */
  private driveRouter(envelope: RouterEnvelope, authorize?: () => void, accepted?: () => void): Promise<void> {
    const scoped = this.host.scoped!, native = this.host.native!, { work } = envelope
    const previous = this.routerDrives.get(work.requestId)
    if (previous) return previous.delivery
    const delivery = Promise.withResolvers<void>()
    let acknowledged = false
    const acknowledge = () => {
      if (acknowledged) return
      if (envelope.kind === 'candidate') scoped.delivered(envelope.ownerId)
      accepted?.()
      acknowledged = true
      delivery.resolve()
    }
    const check = () => {
      this.authorizeRouter(envelope)
      if (!acknowledged) authorize?.()
      this.supersedeOpenReview(envelope)
      this.supersedeDepartmentOffer(envelope)
    }
    // A restored turn shares the live event and cancellation path, but never enters delivery.
    const observe = (mode: RouterRun['mode']): RouterTurnHost['run'] => async (request, signal, onProgress) => {
      const { sessionId, requestId, routerRequestSeq } = request
      const terminal = Promise.withResolvers<Awaited<ReturnType<RouterTurnHost['run']>>>()
      const run: RouterRun = { request, envelope, mode, finish: terminal.resolve, touch: onProgress }
      const session = this.scopedSession(run)
      if (mode === 'run') scoped.store.set(routerBindings(sessionId), { requestId, routerRequestSeq })
      this.routerRuns.set(sessionId, run)
      const stop = () => terminal.resolve({ state: 'unknown' })
      const admit = () => {
        signal.throwIfAborted()
        check()
        if (!scoped.router.isActive(request)) throw new Error('请求已经失效。')
      }
      const launch = async () => {
        admit()
        await this.ensure(sessionId, this.host.masterDirectory ?? '', '任务分派', 'orchestrator')
        admit()
        await native.deliver(this.routerDelivery(request), { authorize: admit, accepted: acknowledge })
        if (!signal.aborted && !this.host.lifetime.aborted) acknowledge()
        return terminal.promise
      }
      signal.addEventListener('abort', stop, { once: true })
      this.host.lifetime.addEventListener('abort', stop, { once: true })
      try {
        if (mode === 'run') return await Promise.race([launch(), terminal.promise])
        // Check again after installing the listener. An idle transition or a committed
        // decision between inspection and registration requires one last journal read.
        if (session.failure || !scoped.router.isActive(request) || native.current(sessionId)?.status !== 'running') stop()
        return await terminal.promise
      } finally {
        signal.removeEventListener('abort', stop)
        this.host.lifetime.removeEventListener('abort', stop)
        if (this.routerRuns.get(sessionId) === run) this.routerRuns.delete(sessionId)
      }
    }
    scoped.store.set(routerEnvelopes(work.requestId), envelope)
    const host: RouterTurnHost = {
      suspended: () => this.host.lifetime.aborted || this.host.closing(),
      cancel: request => {
        if (!this.host.lifetime.aborted && !this.host.closing()) return this.host.cancelRouterSession?.(request.sessionId)
      },
      recovery: this.host.router(),
      model: request => this.routerSessions.get(request.routerRequestSeq)?.tracker.model ?? this.routerModel(),
      restoredFailure: request => this.routerSessions.get(request.routerRequestSeq)?.failure,
      native: {
        current: id => native.current(id),
        inspect: async id => {
          const events = await native.inspect(id)
          if (this.host.lifetime.aborted) return events
          // The owner's event cursor can already cover the terminal turn after a crash. Recover its
          // provider incident with the original request sequence, never the new session's turn number.
          const binding = this.routerBinding(id)
          if (binding?.request.requestId === work.requestId && scoped.router.isActive(binding.request))
            this.restoreScopedSession(binding, events, native.current(id)?.status !== 'running')
          return events
        },
        holds: async (id, nativeId) => {
          const held = await native.holds(id, nativeId)
          if (held && !this.host.lifetime.aborted && this.routerBinding(id)?.request.nativeRequestId === nativeId)
            acknowledge()
          return held
        },
      },
      authorize: check,
      decision: request => this.routerDecision({ envelope, request }),
      confirmedAbsent: async (request, signal) => {
        if (!native.recoverRouterDelivery || this.host.lifetime.aborted) return false
        const status = await native.recoverRouterDelivery(this.routerDelivery(request), true, () => {
          throw new Error('只能核对原请求，不能重新发送。')
        })
        signal.throwIfAborted()
        return status === 'absent' || status === 'cancelled' || status === 'revoked'
      },
      run: observe('run'),
      watch: observe('watch'),
    }
    const done = runScopedRouterTurn(scoped.router, work, host).then(result => {
      if (result.state === 'unknown') {
        delivery.reject(new Later('上次分派结果还没有确认。'))
      } else {
        if (result.state === 'failed' && !this.host.lifetime.aborted) {
          this.checkRouterFailures = true
          this.refreshRouterHealth()
        }
        if (!acknowledged) delivery.resolve()
      }
    }).catch(error => {
      delivery.reject(error)
      if (acknowledged && !this.host.lifetime.aborted) this.ctx.logger.warn('Router outcome: %s', String(error))
    }).finally(() => this.routerDrives.delete(work.requestId))
    this.routerDrives.set(work.requestId, { delivery: delivery.promise, done })
    return delivery.promise
  }

  private resumeScopedRouter(mode: 'restore' | 'resume' = 'resume'): void {
    const scoped = this.host.scoped
    if (!scoped || this.routerPaused()) return
    const requests = pendingRouterRequests(scoped.store)
    // A completed turn need not retain its full card and message history in memory. Keep its
    // durable binding for tool replays and retain the model and inbox for any unresolved failure.
    if (this.routerSessions.size > requests.length) {
      const retain = new Set(requests.map(item => item.routerRequestSeq))
      for (const { target } of this.host.router().pending()) {
        const sequence = this.retrySequence(target)
        if (sequence !== undefined) retain.add(sequence)
      }
      for (const [seq, session] of this.routerSessions) {
        if (!retain.has(seq) && (session.boundRevision === undefined || this.host.native?.current(session.id)?.status !== 'running'))
          this.routerSessions.delete(seq)
      }
    }
    for (const item of requests) {
      if (item.instanceId !== scoped.router.instanceId || this.routerDrives.has(item.requestId) ||
        this.routerCommand.getStore()?.request.requestId === item.requestId) continue
      const envelope = scoped.store.get(routerEnvelopes(item.requestId))
      if (!envelope || envelope.work.workRef !== item.workRef || envelope.work.requestId !== item.requestId) continue
      // After a restart the owner may already have committed, so its pending predicate no longer applies.
      const row = scoped.router.lookup(item.requestId)
      if (!row || row.sessionId !== item.sessionId || row.routerRequestSeq !== item.routerRequestSeq) continue
      const request = scoped.router.request(envelope.work, row)
      const decision = this.routerDecision({ envelope, request })
      if (decision) {
        if (scoped.router.begin(envelope.work).state === 'reconcile') scoped.router.reconciled(request, decision)
        continue
      }
      // A later Engine transition (for example an expired evaluation) fences the old request permanently.
      try { this.authorizeRouter(envelope) } catch (error) {
        if (!(error instanceof Later)) scoped.store.atomic(() => {
          scoped.router.invalidateIfActive(item)
          scoped.router.failed(envelope.work, item, 'INTERRUPTED')
          scoped.store.afterCommit(() => this.routerRuns.get(item.sessionId)?.finish({ state: 'failed', code: 'INTERRUPTED' }))
        })
        continue
      }
      if (mode === 'restore') continue
      void this.driveRouter(envelope).catch(error => {
        if (!(error instanceof Later) && !this.host.lifetime.aborted) this.ctx.logger.warn('Router recovery: %s', String(error))
      })
    }
  }

  /** Correlate arguments with the operation that actually started this native tool, including after an epoch change. */
  private async executeRouterTool(binding: RouterBinding, name: string, args: unknown, assignmentId: string | undefined,
    execute: () => Promise<unknown> | unknown): Promise<unknown> {
    const { envelope, request } = binding, { kind, work, ownerId, triggerId, reviewId } = envelope
    const scoped = this.host.scoped!
    if (assignmentId !== 'router-request:' + request.routerRequestSeq)
      throw new Error('该回复属于之前的请求。')
    this.authorizeRouter(envelope, request, { tool: name })
    const input = args as Record<string, unknown>
    if (name !== 'orchestrator_read' && !scoped.router.isActive(request) && (input?.ticket_id !== work.ticketId ||
      (name === 'orchestrator_reply' ? input.purpose !== 'result' : input.assignment_id !== work.assignmentId || input.review_id !== reviewId)))
      throw new Error('只能核对这次任务的原决定。')
    const items = Array.isArray(input?.decisions) ? input.decisions : [input]
    const candidate = kind === 'candidate' && scoped.candidate(triggerId)
    const belongs = (id: unknown) => id === triggerId || candidate && candidate.triggers.some(item => item.id === id)
    if (items.some(item => item && (
      item.trigger_id && !belongs(item.trigger_id) ||
      item.ticket_id && (candidate ? !candidate.tickets.some(ticket => ticket.id === item.ticket_id) &&
        !candidate.triggers.some(trigger => trigger.id === item.trigger_id && trigger.dispatch?.targetTicketId === item.ticket_id)
        : item.ticket_id !== work.ticketId) ||
      item.assignment_id && item.assignment_id !== work.assignmentId ||
      item.review_id && item.review_id !== reviewId ||
      item.request_id && item.request_id !== ownerId ||
      item.ready_attempt_id && item.ready_attempt_id !== (kind === 'department' && envelope.retry
        ? retryRelay(ownerId, envelope.retry.turn) : ownerId))))
      throw new Error('只能处理本次分派的任务。')
    if ((name === 'orchestrator_route' || name === 'orchestrator_eval_decide') && !candidate ||
      name === 'orchestrator_result_review' && kind !== 'review' ||
      name === 'orchestrator_resolve_help' && kind !== 'help' ||
      name === 'orchestrator_department_wait' && kind !== 'review' ||
      (name === 'orchestrator_department_defer' || name === 'orchestrator_department_resume') && kind !== 'department')
      throw new Error('这项操作不属于当前请求。')
    if (candidate && name === 'orchestrator_route' && request.riskProfile.requiresDesignReview) {
      const basis = candidate.thread.evaluating?.basis
      // Design and execution assignments already carry the owner's exact continuation.
      if (basis?.via !== 'delegation' || basis.delegation.delegatedWork?.kind === 'coordinate')
        for (const item of items) if (item.kind === 'accept' && !item.note) item.note = planningOnly
    }
    const step = envelope.planStep
    if (step && name === 'orchestrator_department_wait') input.instructions = continuation(step, String(input.instructions))
    if (step && (name === 'orchestrator_result_review' || name === 'orchestrator_department_resume' ||
      name === 'orchestrator_reply' && input.purpose === 'result')) {
      const resume = name === 'orchestrator_department_resume'
      const decision = (resume ? { ...input, kind: 'continue' } : input.decision) as
        { kind: string; instructions: string; target_instance_id?: string; target_instance_ids?: string[] } | undefined
      if (decision?.kind !== 'continue') throw new Error(step.stage === 'planning' && !step.planEvidenceId
        ? '方案还没满足交付要求，请先补齐方案。' : '方案还需独立评审和执行，不能提前完成任务。')
      const target = decision.target_instance_id ?? scoped.router.instanceId
      if (step.stage === 'design_review' && (decision.target_instance_ids || step.authors.includes(target)))
        throw new Error('请由其他部门独立评审这份方案。')
      if (step.stage === 'planning' && (decision.target_instance_ids || !step.unassigned && !step.authors.includes(target)))
        throw new Error(step.planEvidenceId ? '方案还没通过独立评审，请交回原部门修改。' : '请把方案交回原部门修改。')
      if (!resume) decision.instructions = continuation(step, decision.instructions)
    }
    const run = this.routerRuns.get(request.sessionId)
    if (run?.request.routerRequestSeq === request.routerRequestSeq && scoped.router.isActive(request)) run.touch?.()
    const command: RouterCommand = { ...binding, tool: name }
    const result = await this.routerCommand.run(command, execute)
    if (scoped.router.isActive(request)) {
      if (run?.request.routerRequestSeq === request.routerRequestSeq) run.touch?.()
      if (name === 'orchestrator_read') return result
      const decision = this.routerDecision(binding)
      if (decision) this.commitRouterDecision(binding, decision)
      else if (name === 'orchestrator_department_wait' || name === 'orchestrator_department_defer') {
        // These original command handlers return only after their own durable owner has committed the receipt.
        this.commitRouterDecision(binding, { id: key('router-receipt', work.requestId), kind: 'review', outcome: 'deferred',
          summary: typeof input.summary === 'string' && input.summary.trim() || '已记录协助请求的处理结果。' })
      }
    }
    if (command.requestPass && scoped.router.currentDecision(request)) scoped.store.afterCommit(command.requestPass)
    return result
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    return this.ticketForId(agent.id)
  }
  private ticketForId(sessionId: string): Ticket | undefined {
    const ticketId = ticketOfSession(sessionId)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private designOnly(ticket: Ticket): boolean {
    return documentWork(delegatedWorkOf(ticket)) || !!this.host.scoped?.router.awaitingDesign(ticket)
  }
  private documentWrite(ticket: Ticket, name: string) {
    return (name === 'write' || name === 'edit') && permitsDocumentTool(name, ticket.acceptanceSpec)
      && !!delegatedDocumentHandoff(ticket, latestAssignment(ticket), 'binding')
  }
  private authorizeNative(sessionId: string, operation: 'request' | 'tool' | 'delivery' | 'bind', toolName?: string,
    invocationAssignment?: string): number | undefined {
    if (operation !== 'tool' && this.host.executionHeld?.()) throw new Later('Task execution is frozen for a pending Worker capability change')
    if (this.host.closing() || this.host.lifetime.aborted) throw new Error('Superagent is stopping')
    if (sessionId === this.host.masterId) return
    const binding = this.routerBinding(sessionId)
    if (binding) {
      if (invocationAssignment !== undefined && invocationAssignment !== 'router-request:' + binding.request.routerRequestSeq)
        throw new Error('这次请求已失效。')
      const access = operation === 'bind' ? 'bind' : operation === 'request' && toolName === undefined ? 'read'
        : operation === 'tool' && toolName ? { tool: toolName } : undefined
      return this.authorizeRouter(binding.envelope, binding.request, access)
    }
    if (sessionId.startsWith('router/')) throw new Error('这次请求已失效。')
    const ticket = this.ticketForId(sessionId)
    if (!ticket) throw new Error('Session does not belong to this application')
    if (this.host.localTicket?.(ticket) === false) throw new Error('Ticket execution belongs to a child instance')
    if (!liveTicket(ticket)) throw new Error('Ticket ended; new work needs a new authorized ticket')
    if (operation === 'tool' && toolName && (WORK_TOOLS.includes(toolName) || MaterialToolSchema.safeParse(toolName).success)) {
      if (documentWork(delegatedWorkOf(ticket)) && !permitsDocumentTool(toolName, ticket.acceptanceSpec))
        throw new Error(ticket.acceptanceSpec ? '方案工作只能读取材料和编写文档。' : '本次只能读取材料并以文字提交方案或评审意见。')
      if (!designTools.has(toolName) && this.designOnly(ticket) && !this.documentWrite(ticket, toolName))
        throw new Error('方案通过独立评审前，只能读取材料并提交方案或评审意见。')
    }
    if (operation === 'tool' && toolName && WORK_TOOLS.includes(toolName)) {
      const ceiling = this.host.workerTools?.(ticket)
      if (ceiling && !ceiling.includes(toolName)) throw new Error('Tool is outside the organization or delegated capability')
    }
  }
  /** Derive the same identity and native tools at binding time and on each shell invocation. */
  private nativeAuthority(sessionId: string, ticket: Ticket | undefined): NativeSessionAuthority {
    const binding = this.routerBinding(sessionId), request = binding?.request
    const master = sessionId === this.host.masterId || !!request
    if (!master && !ticket) throw new Error('Session does not belong to this application')
    const ceiling = ticket && this.host.workerTools?.(ticket)
    const designOnly = ticket && this.designOnly(ticket)
    const stopCandidate = binding?.envelope.kind === 'candidate'
      && this.host.scoped?.store.triggers.get(binding.envelope.triggerId)?.dispatch?.operation === 'stop'
    return { sessionId, role: master ? 'orchestrator' : 'worker', ...(ticket ? { ticketId: ticket.id, assignmentId: latestAssignment(ticket)?.id } : {}),
      ...(request && { routerRequestSeq: request.routerRequestSeq, routerRequestId: request.requestId,
        routerNativeRequestId: request.nativeRequestId, attribution: request.attribution }),
      ...(stopCandidate && { routerStopCandidate: true }),
      ...(!master && ticket && documentWork(delegatedWorkOf(ticket)) && { documentOnly: true as const }),
      allowedTools: request ? ['skill', 'read', 'read_image']
        : master ? ['skill', 'bash', 'pwsh', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
        : WORK_TOOLS.filter(name => (!ceiling || ceiling.includes(name)) && (!ticket || !documentWork(delegatedWorkOf(ticket)) || permitsDocumentTool(name, ticket.acceptanceSpec))
          && (!designOnly || designTools.has(name) || this.documentWrite(ticket!, name))) }
  }
  private promptContext(id: string, version: PromptVersion, worker?: Ticket, selectedSkills?: readonly string[]): PromptContext {
    const ticket = worker ?? this.routerTicket(id)
    const trigger = worker ? undefined : this.routerTrigger(id)
    const context: PromptContext = this.host.promptContext?.({ role: worker ? 'worker' : 'orchestrator', version, ticket,
      trigger, selectedSkills }) ??
      { channelProfile: ticket?.mandate.basis.via === 'delegation' ? 'internal_delegation' : 'standalone', repoRole: 'none' }
    // Scoped routing can precede a checkout or resume after it is gone. Keep the owner's
    // pinned requirements for both native and local composition, never the card's text.
    // Never bring a pinned single-project profile back after the owner found conflicting projects.
    if (worker || context.projectScope || context.projectProfile || context.projectBinding) return context
    const projectProfile = ticket ? ticket.projectProfile : trigger?.dispatch?.projectProfile
    return projectProfile ? { ...context, projectProfile } : context
  }
  /** Uses the same original composition, skill text and version binding as the local DSH path. */
  nativePolicy(sessionId: string, bind: boolean, queueRequestId?: string): NativeSessionPolicy & { skillContext: SessionSkillContext } {
    // The result reply reuses the existing prompt. It cannot bind a new revision or start a delivery.
    const revision = bind ? this.authorizeNative(sessionId, 'bind') : undefined
    const resultReply = revision !== undefined
    if (!bind && sessionId.startsWith('router/')) this.authorizeNative(sessionId, 'request')
    const ticket = this.ticketForId(sessionId), authority = this.nativeAuthority(sessionId, ticket)
    const master = authority.role === 'orchestrator'
    const version = revision === undefined ? this.versionFor(sessionId, bind) : this.host.prompts.version(revision)
    const settings = this.host.store.settings()
    const selectedSkills = ticket && this.host.workerSkills ? [...this.host.workerSkills(ticket)].sort() : undefined
    const promptContext = this.promptContext(sessionId, version, ticket, selectedSkills)
    const composed = this.host.prompts.compose(version.config, authority.role, ticket ? this.host.environment(ticket) : undefined, promptContext)
    const prompt = bindRoleInstructions(composed, version.config, authority.role) + (authority.documentOnly
      ? ticket?.acceptanceSpec ? '\n本次只编写方案或评审文档。请把文档放在任务目录内，不能修改仓库、发布代码或提交代码验证结果。'
        : '\n本次只能读取材料并以文字提交方案或评审意见。不能修改或提交文件、发布代码或提交代码验证结果。' : '')
    const hideReply = master && this.host.routerCanReply?.() === false
    const tools = this.host.tools({ id: sessionId as SessionId }, ticket)
      .filter(tool => tool.name === 'orchestrator_reply' ? !hideReply : !resultReply).sort(byName)
    const skills = this.skillsFor(version, promptContext)
    const { roleSkill, repoRole, projectProfile } = promptContext
    const skillContext = { roleSkill, repoRole, ...(projectProfile && { projectId: projectProfile.projectId, repoId: projectProfile.repoId,
      ...(!master && !promptContext.projectScope && repoRole === 'release-merge' && projectProfile.repoId && { runbook: projectProfile.runbook }) }) }
    const skillDirectory = this.host.skillDirectory?.() ?? this.host.masterDirectory ?? ''
    const signature = JSON.stringify([authority.role, version.revision, authority.allowedTools, hideReply, selectedSkills, skillDirectory,
      tools.map(tool => [tool.name, tool.description, tool.workerInstructions, tool.requiresAssignment, schemaSignature(tool.schema)])])
    // Keep just the last presentation per recent Session. Authorization, handlers, paths and model settings stay live.
    let surface = this.surfaces.get(sessionId)
    if (surface?.signature !== signature || surface.skills !== skills) {
      const instructions = ticket ? tools.flatMap(tool => tool.workerInstructions ? [tool.workerInstructions] : []).join('\n') : ''
      surface = { signature, skills, instructions, tools: freezeSnapshot(tools.map(({ name, description, schema }) =>
        ({ name, description, parameters: this.wireParameters(name, schema) }))) }
      this.surfaces.set(sessionId, surface)
      if (this.surfaces.size > 32) this.surfaces.delete(this.surfaces.keys().next().value!)
    }
    const { instructions } = surface
    const assignment = ticket && latestAssignment(ticket)
    const launch = ticket && assignment && key(assignmentRequestId(ticket, assignment))
    const binding = bind && this.routerBinding(sessionId)
    const request = binding && binding.request
    if (binding && !resultReply) this.scopedSession(binding).boundRevision = version.revision
    const ticketEnv = ticket
      ? Object.fromEntries(this.host.environment(ticket).filter(v => v.owner === 'executor').map(v => [v.key, v.value]))
      : {}
    return { ...authority, skillContext, ...(resultReply && { allowedTools: [] }),
      // The original transport carries tool identity in assignmentId. The host separates it from Worker ownership.
      ...(request && { assignmentId: 'router-request:' + request.routerRequestSeq }),
      ...(ticket && assignment && {
        ...(assignment.execution?.userCancelled && { userCancelled: true as const }),
        assignmentRequestId: launch,
        mayResumeWorker: this.host.mayResumeWorker?.(ticket.id, assignment.id,
          launch && launch === queueRequestId ? { launch: true } : undefined) === true,
      }),
      cwd: ticket?.execution?.directory ?? this.host.masterDirectory ?? '', promptRevision: version.revision,
      prompt: `[dsh-superagent prompt revision ${version.revision}]\n${prompt}\n${ticket ? mandateInstructions(ticket.mandate) : ''}${instructions ? '\n' + instructions : ''}`,
      complete: master, skillDirectory, skills, environment: { ...(this.host.nativeEnvironment?.() ?? {}), ...ticketEnv },
      ...(selectedSkills && { selectedSkills }), tools: surface.tools,
      initialModel: master ? settings.eval.model : settings.executor.model }
  }
  /** Only the last interrupted turn can prove that a restored idle Router consumed a specific relay. */
  private interruptedInput(event: Extract<NativeSessionEvent, { kind: 'restored' }>): Sessions['interrupted'] {
    if (event.status !== 'idle' || !event.inboxEmpty) return
    const end = event.events.findLastIndex(item => item.type === 'turn/end' || item.type === 'turn/start')
    const last = event.events[end]
    if (last?.type !== 'turn/end' || last.data.reason.kind !== 'interrupted') return
    const messages = new Set<string>()
    for (let i = end - 1; i >= 0; i--) {
      const item = event.events[i]!
      if (item.type === 'turn/end') return
      if (item.type === 'turn/start') {
        if (item.data.turn !== last.data.turn || !messages.size) return
        for (let j = i - 1; j >= 0; j--) {
          const prior = event.events[j]!
          if (prior.type === 'turn/end') return { turn: last.data.turn, previous: prior.data.turn, messages }
        }
        return { turn: last.data.turn, messages }
      }
      if (item.type === 'user/message' && item.data.source.kind === 'dsh-superagent' && item.data.source.form === 'relay')
        messages.add(item.data.id)
    }
  }
  /** Request identities, never model text, bind an original or previously resumed candidate to its interrupted turn. */
  interruptedAssessment(evalId: string): number | undefined {
    const row = this.interrupted
    if (!row) return
    if (row.messages.has(this.promptedId('candidate:' + evalId)) || row.previous !== undefined &&
        row.messages.has(this.promptedId('resume-candidate:' + evalId + ':' + row.previous))) return row.turn
  }
  /** An older readiness owner persists the failure against its offer id. Keep the request
   * sequence on the scoped offer so it can never be reassigned to another session. */
  private restoreDepartmentOffer(event: Extract<NativeSessionEvent, { kind: 'restored' }>, binding: RouterBinding): void {
    const { envelope, request } = binding, owner = this.host.router().department
    if (!owner || envelope.retry || !this.host.scoped!.router.isActive(request)) return
    const todo = owner.pending().find(item => item.id === envelope.ownerId && item.assignmentId === envelope.work.assignmentId &&
      item.ticketId === envelope.work.ticketId && !item.modelFailure)
    if (!todo) return
    const id = messageId(request.nativeRequestId)
    if (todo.legacy) for (const item of event.events) {
      if (item.type !== 'user/message' || item.data.id !== id || item.data.role !== 'user' ||
        item.data.source.kind !== 'dsh-superagent' || item.data.source.form !== 'relay') continue
      const body = item.data.content[0]
      if (body?.type === 'text') owner.restoreOffer(todo.id, body.text)
    }
    this.restoreDepartmentFailure(event, binding)
    if (this.host.native?.recoverRouterDelivery || todo.modelFailure) return
    const offer = new RouterTurn(() => this.routerModel(), failure => {
      if (failure.code !== 'MALFORMED_RESPONSE' || failure.skipReview) return
      const { turn, at, code, model, selectedModel } = failure
      owner.save({ ...todo, modelFailure: { turn, at, code, model, selectedModel, attempt: 1 } })
      this.checkRouterFailures = true
      this.refreshRouterHealth()
    }, undefined, request)
    offer.restore(event.events, new Set([id]), event.status === 'idle')
  }
  /** Older releases could redeliver a malformed readiness request immediately before shutdown.
   * Require both consumed relay ids and matching turns. Aborting a normal offer alone is not a model fault. */
  private restoreDepartmentFailure(event: Extract<NativeSessionEvent, { kind: 'restored' }>, binding?: RouterBinding): void {
    const owner = this.host.router().department
    if (!owner) return
    const message = (id: string) => {
      if (!binding) return this.promptedId(id)
      const { router, store } = this.host.scoped!
      const row = router.lookup(id), prior = store.get(routerEnvelopes(id))
      if (!row || row.sessionId !== event.sessionId || prior?.kind !== 'department' ||
        prior.reviewId !== binding.envelope.reviewId || row.routerRequestSeq >= binding.request.routerRequestSeq) return
      return messageId(router.request(prior.work, row).nativeRequestId)
    }
    const events = event.events, start = events.findLastIndex(item => item.type === 'turn/start')
    const first = events[start], end = events.findLast(item => item.type === 'turn/end')
    if (start <= 0 || first?.type !== 'turn/start' || end?.data.reason.kind !== 'aborted' || first.data.turn !== end.data.turn) return
    const aborted = new Set(events.slice(start).flatMap(item => item.type === 'user/message' && item.seq < end.seq
      && item.data.role === 'user' && item.data.source.kind === 'dsh-superagent' && item.data.source.form === 'relay' ? [item.data.id] : []))
    const candidates = owner.pending().filter(item => !item.modelFailure && item.previousId && (binding
      ? binding.envelope.ownerId === item.id && aborted.has(messageId(binding.request.nativeRequestId))
      : aborted.has(this.promptedId(item.id))))
    if (!candidates.length) return
    const previous = new RouterTurn(() => this.routerModel(), (failure, messages) => {
      if (failure.code !== 'MALFORMED_RESPONSE' || failure.turn >= end.data.turn) return
      for (const item of candidates) {
        const prior = item.previousId && message(item.previousId)
        if (!prior || !messages.has(prior)) continue
        owner.save({ ...item, modelFailure: { turn: failure.turn, at: failure.at, code: failure.code, model: failure.model,
          selectedModel: failure.selectedModel, previousRelay: item.previousId, attempt: 1 } })
        this.checkRouterFailures = true
        this.refreshRouterHealth()
      }
    })
    previous.restore(events.slice(0, start), new Set(candidates.flatMap(item => message(item.previousId!) ?? [])))
  }
  /** A delivery acknowledgement or an unrelated turn ending does not consume queued work. */
  private recordRelay(event: SessionEvent): void {
    if (event.type === 'user/message' && event.data.role === 'user' && event.data.source.kind === 'dsh-superagent'
      && event.data.source.form === 'relay') {
      this.relayInbox.dropped.delete(event.data.id)
      this.relayInbox.missingOnRestore.delete(event.data.id)
      this.relayInbox.unreadReviews.delete(event.data.id)
      this.consumedRelays.add(event.data.id)
    }
  }
  /** Only a verified nonempty snapshot can later prove a drain. Unknown snapshots stay pending. */
  private trackedRouterInbox(): RestoredRouterInbox | undefined {
    if (!this.host.native) return this.relayInbox
    return this.restoredInbox instanceof RestoredRouterInbox ? this.restoredInbox : undefined
  }
  /** A crash can leave a historical claim without a user/message. Require a confirmed
   * empty or fully drained inbox and an idle Router before releasing it. */
  private routerBecameIdle(): void {
    const { missingOnRestore, dropped } = this.relayInbox
    const tracked = this.trackedRouterInbox()
    tracked?.releaseAfterDrain(dropped)
    if (tracked?.drained && tracked === this.restoredInbox) this.restoredInbox = 'clear'
    for (const id of missingOnRestore) dropped.add(id)
    missingOnRestore.clear()
    this.settleBlockers()
  }
  private settleBlockers(turnEnded = true): void {
    const dropped = this.relayInbox.dropped
    if (!(turnEnded && this.consumedRelays.size) && !dropped.size) return
    const retired = new Set(dropped)
    for (const id of dropped) {
      const claim = this.relayInbox.unreadReviews.get(id)
      if (!claim) continue
      if (this.host.effects.pending('relay', claim.requestId)) { retired.delete(id); continue }
      if (this.host.router().lostReview(claim.requestId, claim.seq, claim.time, this.routerTurn.model))
        this.checkRouterFailures = true
    }
    for (const ticket of this.host.store.tickets.active()) {
      const relay = latestAssignment(ticket)?.report?.routerRelay
      if (!relay?.pending) continue
      const id = this.promptedId(relay.id)
      if (!turnEnded || !this.consumedRelays.has(id)) {
        if (!dropped.has(id)) continue
        // The native inbox dropped this exact unconsumed relay. It can still arrive if the
        // durable effect has not settled. Recheck that receipt on the next business pass.
        if (this.host.effects.pending('relay', relay.id)) { retired.delete(id); continue }
      }
      relay.pending = false
      this.host.store.tickets.save(ticket)
    }
    // A native cursor write can roll back these receipts. Retain the exact ids for a replayed
    // turn/end until the entire transaction succeeds.
    const settled = turnEnded ? [...this.consumedRelays] : []
    this.host.store.afterCommit(() => {
      for (const id of settled) this.consumedRelays.delete(id)
      for (const id of retired) dropped.delete(id)
    })
  }
  private observeRouter(event: SessionEvent): void {
    this.routerTurn.observe(event)
    this.recordRelay(event)
    this.relayInbox.observe(event)
    if (event.type === 'turn/end') this.settleBlockers()
    else if (event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled') this.settleBlockers(false)
  }
  /** Track completed history even on a busy master. Delivery still requires an idle master and a safe inbox. */
  private restoreRouter(events: readonly SessionEvent[], idle: boolean, inboxEmpty: boolean,
    untracked = new Set<string>(), inboxClaimsEmpty = false): void {
    for (const id of this.host.router().reviewRelays()) untracked.add(this.promptedId(id))
    this.routerTurn.restore(events, untracked, idle)
    // Upgrade an older queued or already admitted relay only when native history or the
    // durable effect still proves its identity. An ordinary unresolved blocker stays visible.
    this.relayInbox = new RestoredRouterInbox(events, false)
    for (const requestId of this.host.router().reviewRelays()) {
      const id = this.promptedId(requestId)
      if (!this.relayInbox.trackReview(id, requestId)) continue
      if (inboxEmpty || inboxClaimsEmpty || this.restoredInbox === 'passive') this.relayInbox.missingOnRestore.add(id)
      else this.trackedRouterInbox()?.trackRestoredClaim(id)
    }
    for (const ticket of this.host.store.tickets.active()) {
      const report = latestAssignment(ticket)?.report
      if (report?.state !== 'blocked') continue
      if (!report.routerRelay) {
        if (ticket.attention && !ticket.attention.answeredBy) continue
        const id = legacyBlockedRelayId(ticket, report.summary), message = this.promptedId(id)
        if (!this.host.effects.pending('relay', id) && !this.relayInbox.owns(message)
          && !events.some(event => event.type === 'user/message' && event.data.id === message
            && event.data.role === 'user' && event.data.source.kind === 'dsh-superagent' && event.data.source.form === 'relay')) continue
        report.routerRelay = { id, pending: true }
        this.host.store.tickets.save(ticket)
      }
      if (report.routerRelay.pending) {
        const message = this.promptedId(report.routerRelay.id)
        // A different queued input may be cancelled without starting a turn. With host proof
        // of no in-flight inputs, only a historical claim absent from both queues can expire.
        // An older host's passive-only attestation supplies the same proof.
        const lostClaim = (inboxClaimsEmpty || this.restoredInbox === 'passive') && this.relayInbox.claimedOnly(message)
        if (!inboxEmpty && !lostClaim) {
          this.trackedRouterInbox()?.trackRestoredClaim(message)
          continue
        }
        // A never-admitted effect may still enqueue *after* this snapshot. Its acknowledgement
        // can reach us before the live splice, so never infer a lost delivery from it later.
        if (this.relayInbox.owns(message) || !this.host.effects.pending('relay', report.routerRelay.id))
          this.relayInbox.missingOnRestore.add(message)
      }
    }
    this.consumedRelays.clear()
    if (this.relayInbox.dropped.size) this.settleBlockers(false)
    const lastEnd = events.findLastIndex(event => event.type === 'turn/end')
    for (const [i, event] of events.entries()) {
      this.recordRelay(event)
      if (i === lastEnd) this.settleBlockers()
    }
    if (idle) this.routerBecameIdle()
  }
  private restoredRouterInbox(event: Extract<NativeSessionEvent, { kind: 'restored' }>): RouterInbox {
    return event.inboxEmpty === true ? 'clear'
      : event.inboxEmpty !== false ? 'pending'
      : event.status === 'idle' && event.passiveReviewInbox === true ? 'passive'
      : new RestoredRouterInbox(event.events, true, event.status === 'idle' && event.inboxClaimsEmpty === true)
  }
  private nativeEvent(event: NativeSessionEvent): void {
    if (event.kind === 'activity') {
      if (event.sessionId.startsWith('router/')) this.routerActivity(event.sessionId)
      return
    }
    if (event.sessionId.startsWith('router/') && this.host.scoped) {
      const binding = this.routerBinding(event.sessionId)
      if (!binding) return
      const session = this.scopedSession(binding), { tracker } = session
      // The host may deliver turn/start after binding the prompt. Only a turn boundary that ends ownership expires it.
      if (event.kind === 'disposed' || event.kind === 'restored' || event.kind === 'status' && (event.cancelled || event.status === 'idle') ||
        event.kind === 'event' && event.event.type === 'turn/end') delete session.boundRevision
      if (event.kind === 'restored') {
        session.inbox = this.restoredRouterInbox(event)
        if (binding.envelope.kind === 'department') this.restoreDepartmentOffer(event, binding)
        this.restoreScopedSession(binding, event.events, event.status !== 'running')
      }
      if (event.kind === 'claimed') {
        if (session.inbox instanceof RestoredRouterInbox) session.inbox.claim()
        else session.inbox = 'pending'
      }
      if (event.kind === 'event') {
        const item = event.event
        if (session.inbox instanceof RestoredRouterInbox) {
          session.inbox.observe(item)
          if (session.inbox.drained) session.inbox = 'clear'
        } else if (item.type === 'agent/inbox/spliced') session.inbox = 'pending'
        else if (item.type === 'user/message' && item.data.role === 'user' && item.data.source.kind === 'dsh-superagent'
          && item.data.source.form === 'relay' && item.data.id === messageId(binding.request.nativeRequestId)) session.inbox = 'clear'
        tracker.observe(item, true, this.routerRuns.get(event.sessionId)?.touch)
        if (!event.internalCancellation && tracker.endedWithoutReview(item)) this.finishStoppedReview(binding, session)
      }
      if (event.kind === 'status' && event.status === 'idle' && !event.cancelled && !event.lifecycleStopping &&
        !this.host.closing() && !this.host.lifetime.aborted) tracker.flushDeferredReview()
      const run = this.routerRuns.get(event.sessionId)
      if (run && (event.kind === 'disposed' || event.kind === 'status' &&
        (event.cancelled || run.mode === 'watch' && event.status === 'idle')))
        this.host.store.afterCommit(() => run.finish({ state: 'unknown' }))
      return
    }
    if (event.sessionId === this.host.masterId) {
      if (event.kind === 'restored') {
        this.restoredInbox = this.restoredRouterInbox(event)
        const departments = this.host.router().department
        const untracked = departments?.pending().filter(item => !item.modelFailure) ?? []
        const legacy = new Map(untracked.filter(item => item.legacy).map(item => [this.promptedId(item.id), item.id]))
        if (legacy.size) for (const item of event.events) {
          if (item.type !== 'user/message' || item.data.role !== 'user' || item.data.source.kind !== 'dsh-superagent'
            || item.data.source.form !== 'relay') continue
          const id = legacy.get(item.data.id), body = item.data.content?.[0]
          if (id && body?.type === 'text') departments!.restoreOffer(id, body.text)
        }
        this.restoreRouter(event.events, event.status === 'idle', event.inboxEmpty === true,
          new Set(untracked.map(item => this.promptedId(item.id))),
          event.status === 'idle' && event.inboxEmpty === false && event.inboxClaimsEmpty === true)
        this.restoreDepartmentFailure(event)
      }
      // A host attestation covers only the snapshot that produced it.
      if (this.restoredInbox === 'passive' && (event.kind === 'claimed' ||
        event.kind === 'event' && event.event.type === 'agent/inbox/spliced')) this.restoredInbox = 'pending'
      if (this.restoredInbox instanceof RestoredRouterInbox) {
        if (event.kind === 'event') {
          this.restoredInbox.observe(event.event)
          if (event.event.type === 'agent/inbox/spliced' && event.event.data.outcome === 'canceled' && this.restoredInbox.drained)
            this.restoredInbox = 'clear'
        } else if (event.kind === 'claimed') this.restoredInbox.claim()
      } else if (event.kind === 'event' && event.event.type === 'turn/start') this.restoredInbox = 'clear'
      if (event.kind === 'event') this.observeRouter(event.event)
      if (event.kind === 'status' && event.status === 'idle') this.routerBecameIdle()
      if (event.kind === 'restored') this.interrupted = this.interruptedInput(event)
      else if (event.kind === 'disposed' || event.kind === 'event' && event.event.type === 'turn/start') this.interrupted = undefined
    }
    // The original local listener observes only this application's main and
    // ticket Workers. A guarded native subagent is not an additional managed
    // Worker and must not contribute to the application's model health.
    if (event.sessionId !== this.host.masterId && !this.ticketForId(event.sessionId)) return
    if (event.kind === 'restored') {
      this.retryHealth.restore(event.sessionId, event.events)
      if (event.status === 'idle') this.retryHealth.clear(event.sessionId)
    }
    if (event.kind === 'event') this.retryHealth.observe(event.sessionId, event.event)
    if (event.kind === 'disposed' || event.kind === 'status' && event.status === 'idle' && !this.host.closing()) this.retryHealth.clear(event.sessionId)
    this.updateModelHealth()
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const current = ticket && host.store.tickets.get(ticket.id)
      const bind = context.signal !== undefined
      const version = this.versionFor(agent.id, bind)
      const promptContext = this.promptContext(agent.id, version, current, current && host.workerSkills?.(current))
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker',
        current ? host.environment(current) : undefined, promptContext)
      if (bind) this.bindSkills(binding, version, promptContext)
      const prompt = bindRoleInstructions(composed, version.config, master ? 'orchestrator' : 'worker')
      return `[dsh-superagent prompt revision ${version.revision}]\n${prompt}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      const version = host.prompts.runtimeVersion()
      const current = ticket && host.store.tickets.get(ticket.id)
      this.bindSkills(binding, version, this.promptContext(agent.id, version, current, current && host.workerSkills?.(current)))
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of [...host.tools(agent, ticket)].sort(byName)) register(tool.name, tool.description, tool.schema, tool.execute)
    // Include inherited tools in the ordering, and sample Router visibility on every assembly.
    binding.disposers.push(agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembly = await next()
      const hideReply = master && host.routerCanReply?.() === false
      return { ...assembly, tools: assembly.tools.filter(tool => !hideReply || tool.name !== 'orchestrator_reply').sort(byName) }
    }))
    if (master) {
      // Windows presets inherit pwsh instead of bash; DSH rejects restrictions naming absent tools.
      const parent = scopeParentOf(agent)
      const allow = (agent.id.startsWith('router/')
        ? ['skill', 'read', 'read_image']
        : ['skill', 'bash', 'pwsh', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']).filter(name => agent.ctx.tools.get(name, parent))
      binding.disposers.push(agent.ctx.tools.restrict({ allow }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const ticket = store.tickets.get(ticketId), ceiling = ticket && this.host.workerTools?.(ticket)
    const allow = WORK_TOOLS.filter(name => (!ceiling || ceiling.includes(name)) && agent.ctx.tools.get(name, parent))
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      if (current && this.host.localTicket?.(current) === false) return 'Ticket execution belongs to a child instance'
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion, promptContext: PromptContext): void {
    const { scope, skills: previous } = binding
    if (!scope) return
    const entries = this.skillsFor(version, promptContext)
    if (previous?.entries === entries) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const skill of entries) {
      disposers.push(scope.skills.register({ name: skill.name, description: skill.description, content: skill.content, source: 'runtime',
        ...(skill.resourceDirectory ? { resourceBase: { kind: 'directory' as const, path: skill.resourceDirectory } } : {}) }))
    }
    binding.skills = { entries, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  private versionFor(sessionId: string, bind: boolean): PromptVersion {
    const version = this.host.prompts.runtimeVersion()
    if (!bind) return version
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(sessionId)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(sessionId), bound)
    return version
  }
  private skillsFor(version: PromptVersion, promptContext: PromptContext) {
    // Base identity also changes when a source becomes available. No ticket, topology or project
    // details are cached in a skill: the only variable content here is the selected card set.
    const base = this.host.prompts.skills(version.config)
    const variants = this.skillSets.get(base) ?? new Map<string, NativeSessionPolicy['skills']>()
    const selection = JSON.stringify([promptContext.channelProfile, promptContext.repoRole,
      promptContext.roleSkill, promptContext.projectScope, promptContext.projectProfile?.runbook])
    const cached = variants.get(selection)
    if (cached) return cached
    const entries = this.host.prompts.skills(version.config, promptContext)
    const catalog = loadVersionedSkills()
    const skills = freezeSnapshot(entries.map(([name, content]) => {
      const card = catalog.get(name)
      if (card) return { name, content, description: card.description, resourceDirectory: card.resourceDirectory }
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      return { name: `${SKILL_PREFIX}${name}`, description: bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.'),
        content, ...(bundled ? { resourceDirectory: dirname(bundled.path) } : {}) }
    }))
    variants.set(selection, skills)
    this.skillSets.set(base, variants)
    return skills
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    this.nativeDispose?.(); this.nativeDispose = undefined
    this.streamDispose?.(); this.streamDispose = undefined
    this.surfaces.clear()
    this.reportParameters.clear()
    for (const agent of [...this.bindings.keys()]) this.release(agent)
  }
}
