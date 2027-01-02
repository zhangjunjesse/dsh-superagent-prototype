import { assignmentTargets, delegatedDocumentHandoff, delegatedWorkOf, DelegatedWorkSchema, documentCoordinates,
  documentWork, matchesDelegatedWork, permitsDocumentTool, type DelegatedWork } from '../core/delegated-work.ts'
/** Proxy executor: persistent bindings and polling, without occupying a local Worker slot. */
import { randomUUID } from 'node:crypto'
import { Engine, REWORK_REASONS, key, latestAssignment, liveTicket, reviewGrantSet, reviewRecovering, withReviewTransport, type Assignment, type ResultReview, type ResultReviewDecision, type ResultRework, type Ticket, type TicketInput, type Trigger, type WorkerReport } from '../core/index.ts'
import { dispatchAcceptance, VerificationTargetsSchema } from '../core/dispatch.ts'
import { revalidateCandidate, VerificationReferenceSchema } from '../core/acceptance-spec.ts'
import { bindCompletionPolicy, completionContext, reportOnly, trackedPulls } from '../core/completion-policy.ts'
import { pullRole } from '../core/pull-registry.ts'
import { checkPullPreflight, evaluateStage, type CandidateObservation, type VerificationTarget } from '../core/stage.ts'
import { readStageObservation, verifyProducerConstraints, type StageQuery, type VerificationHost } from './business-verification.ts'
import { preflightObserver } from './pr-preflight.ts'
import { listFinalizedArtifacts, verifyHostAttestedConstraints } from './task-files.ts'
import type { Sessions } from '../app/sessions.ts'
import { requiresPersistedDesignReview } from '../app/scoped-router.ts'
import type { ResolveHelp } from '../app/help.ts'
import { ParentHelp, inactiveForHelp, pendingHelp, settleStoppedHelp, verifyHelpSnapshot, type Supply } from './parent-help.ts'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { DelegationRequestSchema, VerifiedArtifactSchema, verifiedArtifactLineages, verifiedCurrentLineages, verifiedDecisionLineages, verifiedProducerLineages, verifiedWorkerDecisions, verifiedDelegationArtifacts, verifiedDelegationLineage, verifiedDepartmentWaits, verifiedGithubDraftReceipt, verifiedGithubDraftFileCheck, type Capability, type DelegationLink, type DelegationRequest, type DelegationSnapshot, type VerifiedArtifact } from './delegation-contract.ts'
import { DelegationSourceInputSchema, DelegationTaskContextSchema, delegationSourceOf, mergeDelegationSourceInputs, safeEnd, type DelegationSourceInput } from '../sources/delegation-context.ts'
import { acceptsNote, notePrefix, type InboundDelegations } from './delegation-ingress.ts'
import { isPullTicket } from './pull-policy.ts'
import { hasOperationGrant, type OperationAuthority, type OperationScope } from './material-checks.ts'
import { artifactIdentity, ArtifactReferenceSchema, type ArtifactReference } from './artifact-contract.ts'
import { Later } from '../app/effects.ts'
import { until } from '../executor/background.ts'
import { buildHistoryIndex, catalogLocators, delegatedSummary, encodeHistory, historyPage, outboundHistory, type HistoryQuery } from './delegation-history.ts'
import { verifyResearchReceipt } from './research-receipt.ts'
import { evaluateTaskMaterialAdmission, formatTaskMaterialBlock, MaterialToolSchema, refreshCodeCoordinates, TaskMaterialBundleSchema, TaskMaterialRequirementSchema, taskMaterialBundleForTarget, taskRequirementsForTarget, taskMaterialRequirementsDigest, type TaskMaterialBindingInput, type TaskMaterialBundle, type TaskMaterialProvider, type TaskMaterialRequirement } from './task-materials.ts'

export interface DelegationBinding {
  request: DelegationRequest; accepted?: boolean; stopped?: boolean; finished?: boolean;
  parallelTarget?: string;
  supply?: Supply;
  commands: Record<string, { request: DelegationRequest; inputId?: string; settled?: boolean; rejected?: boolean; superseded?: true;
    appendAttempt?: 'queued' | 'sent' | 'terminal-conflict' }>;
  snapshot?: DelegationSnapshot; reportHash?: string; question?: { parentId: string; childId: string }; error?: string;
  /** Only the local submit check can set this. Transport errors may quote arbitrary text. */
  preflightBlocked?: string;
  retryAt?: number; failures?: number; submitAttempted?: boolean;
  reviewId?: string;
  /** Durable cleanup proof is separate from the result being judged; stopping execution does not rewrite its evidence. */
  handoff?: { reviewId: string; evidenceRef: string; stopping: boolean; queried?: DelegationSnapshot; stopAttempted?: boolean; stopped?: DelegationSnapshot;
    error?: string; retryAt?: number; failures?: number; recoveryGeneration?: number; superseded?: true };
  /** An accepted ordinary retry fences inputs to the old producer until its scoped cleanup has settled. */
  replacement?: { operationId: string; stopped?: DelegationSnapshot; followupInputId?: string; needsDecision?: true; explicitReason?: true };
}
type InspectedTools = ReadonlyMap<string, readonly string[]>
type Selection = { target: string; targets?: string[]; inspected?: { id: string; tools: string[] }[]; materialRequirements?: TaskMaterialRequirement[] }
const selections = family<string | Selection, [string]>('process-delegation:route:')
type Binding = DelegationBinding
const outgoing = family<Binding, [string]>('process-delegation:out:')
type BindingKey = ReturnType<typeof outgoing>
const questionPollMs = 3_000
// SQLite derives these keys from the authoritative row itself. INSERT, UPDATE, DELETE, rollback and
// WAL recovery advance the row and its index under the same SQLite commit sequence, including old writers.
const parentIndex = 'process_delegation_parent_v1'
const outgoingRows = "lower(key) GLOB 'process-delegation:out:*'"
const parentId = "json_extract(value,'$.request.parentTicketId')"
const targetColumn = "json_extract(value,'$.request.targetInstanceId')"
const delegationColumn = "json_extract(value,'$.request.delegationId')"
const indexes = {
  [parentIndex]: parentId,
  process_delegation_target_v1: `${targetColumn}, ${parentId}`,
  process_delegation_id_v1: delegationColumn,
}

/** Build from existing rows on first use. Never trust a same-named index with a different definition. */
function bindingSource(store: Store, name: keyof typeof indexes): string {
  const { db } = store, sql = `CREATE INDEX ${name} ON kv(${indexes[name]}) WHERE ${outgoingRows}`
  const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(name)
  if (definition?.sql !== sql) {
    try { store.atomic(() => db.exec(`DROP INDEX IF EXISTS ${name}; ${sql}`)) }
    catch {
      // A read-only or busy database still has the authoritative rows. Ignore any incompatible index.
      return `kv NOT INDEXED WHERE ${outgoingRows}`
    }
  }
  return `kv INDEXED BY ${name} WHERE ${outgoingRows}`
}

function bindingEntriesFor(store: Store, ticketId: string, order: 'key' | 'rowid' = 'key', target?: string) {
  const { db } = store
  const matches = (row: Binding) => row.request.parentTicketId === ticketId && (target === undefined || row.request.targetInstanceId === target)
  if (db) {
    const source = bindingSource(store, target === undefined ? parentIndex : 'process_delegation_target_v1')
    // Preserve the persisted key for legacy parallel assignments and the artifact projection's row order.
    const parameters = target === undefined ? [ticketId] : [ticketId, target]
    const records = db.prepare(`SELECT key, value FROM ${source} AND ${parentId}=?
      ${target === undefined ? '' : `AND ${targetColumn}=?`} ORDER BY ${order}`).all(...parameters).map(record => ({
      name: String(record.key) as BindingKey, row: JSON.parse(String(record.value)) as Binding,
    }))
    if (records.every(({ row }) => matches(row))) return records
  }
  return store.keys(outgoing).map(name => ({ name, row: store.get(name)! })).filter(({ row }) => matches(row))
}

function bindingsFor(store: Store, ticketId: string, target?: string): Binding[] {
  return bindingEntriesFor(store, ticketId, 'key', target).map(entry => entry.row)
}

const targetGrants = family<{ ticketId: string; target: string; tools: string[] }, [string]>('process-delegation:target-grant:')
type PollGrant = { name: string; version: symbol; generation: number }
type PollWait = { kind: 'question' | 'progress'; grant: PollGrant; since: number; delay: number }
type IdleBinding =
  | { version: symbol; ticketId?: never; ticket?: never; wait?: never; siblings?: never }
  | { version: symbol; ticketId: string; ticket: symbol; wait?: PollWait; siblings?: number }
type ProgressPoll = { name: BindingKey; version: symbol; grant: PollGrant; since: number; previous?: IdleBinding }
/** Root contracts are fixed at the first host admission and reused by retries. */
const taskMaterialBindings = family<TaskMaterialBundle, [string]>('process-delegation:task-materials:')
// Keep this exact legacy projection recognizable after restart, including rows whose error/hash were already cleared.
const TRANSPORT_UNAVAILABLE = 'Child connection or command outcome is unavailable. The fixed task will be queried again; no replacement task was created.'
const INPUT_PENDING = 'Child completed before the newer input was admitted; review the result and pending request.'
const TOOLS_UNAVAILABLE = '部门执行权限已变更，缺少任务所需的工具，尚未提交该部门的任务。'
const PREFLIGHT_BLOCKED = '拉取请求还没通过检查，暂时不能交给独立测试或质量审核。请核对目标分支、提交、合并冲突、自动检查和研发自测记录后重试。'
function formatPreflightBlocked(reason?: string): string {
  return reason ? `${PREFLIGHT_BLOCKED}（${reason}）` : PREFLIGHT_BLOCKED
}
function isPreflightBlocked(summary?: string): boolean {
  return typeof summary === 'string' && (summary === PREFLIGHT_BLOCKED || summary.startsWith(`${PREFLIGHT_BLOCKED}（`))
}
function activePreflightBlock(entries: readonly { name: BindingKey; row: Binding }[], excludeName?: BindingKey): string | undefined {
  return entries.map(({ name, row }) => name !== excludeName && !row.stopped && !row.replacement
    && !row.handoff && !row.snapshot?.ticketId ? row.preflightBlocked : undefined).find(Boolean)
}
/** Marks a local preflight block so transport errors with matching text cannot masquerade as preflight failures. */
class PreflightBlockedError extends Later {}
type PreflightRead = { context: string; candidates: CandidateObservation[]; authors: Set<string>; producerDigest: string }
type PreflightResult = { ok: true; candidates: Assignment['verificationCandidates'] | undefined } | { ok: false; reason?: string }
type Coordinates = NonNullable<TaskMaterialBundle['codeCoordinates']>
const NO_CHILD_TICKET = 'The failed child has no receiving ticket. Its pending input could not be delivered.'
function parallelSection(snapshot: DelegationSnapshot) {
  return { heading: `### Parallel Target: ${snapshot.childInstanceId} (${snapshot.status})\n`,
    body: snapshot.summary ?? `Child delegation ${snapshot.status}` }
}
type ReviewProducer = { instanceId: string; status: DelegationSnapshot['status']; evidenceRef: string; read: string }
type ReviewCoverage = {
  producer_state: DelegationSnapshot['status'] | WorkerReport['state'] | undefined
  rework_rule?: string
  rework_producer?: ReviewProducer
  parallel_producers?: (ReviewProducer & {
    organizationName?: string; ticketId: string | null; assignmentId: string | null
    preview: string; chars: number; summary_range_utf16: number[]
  })[]
}
type HelpResolution = ReturnType<ParentHelp['resolve']>
// Legacy callers can read an immediate decision. An inspection in progress has no decision fields.
type PendingSupply = Promise<HelpResolution> & { [field in keyof HelpResolution]?: never }
type Config = VerificationHost & Pick<ConstructorParameters<typeof ParentHelp>[0], 'supplyAction' | 'missingMaterial'> & {
  instanceId: string; workerTools: string[]; delegationTargets?: Capability[]; materialContractRequired?: boolean
  lifecycleStopping?: () => boolean
  delegatedWork?: (ticket: Ticket, assignment: Assignment, target: string) => DelegatedWork | undefined
  inspectSubmission?: (ticket: Ticket, target: string) => Promise<InspectedTools | undefined>
  resolveJoinBarrier?: (ticket: Ticket) => readonly VerificationTarget[] | undefined
}

function admissionRejected(snapshot: DelegationSnapshot, commandId: string): boolean {
  if (snapshot.admissionFence?.submitId === commandId && snapshot.status === 'stopped'
      && snapshot.executionStopped && !snapshot.ticketId && !snapshot.assignmentId) return true
  const receipt = snapshot.receipts[commandId]
  return (snapshot.status === 'failed' || snapshot.status === 'stopped') && !snapshot.ticketId && !snapshot.assignmentId
    && !!receipt && ['denied', 'conflict', 'unavailable', 'ignored'].includes(receipt)
}

function failedSubmission(row: Binding, snapshot: DelegationSnapshot): boolean {
  return !!row.submitAttempted && !row.accepted && !snapshot.question && snapshot.status === 'failed'
    && admissionRejected(snapshot, row.request.commandId)
}

/** A failed Worker can still recover until its execution is confirmed stopped.
 * Completion can wait for review while the parent retains cleanup ownership. */
function terminalForPolling(row: Binding, snapshot: DelegationSnapshot): boolean {
  return snapshot.status === 'completed' || snapshot.executionStopped === true
    && (snapshot.status === 'failed' || !!row.parallelTarget && snapshot.status === 'stopped')
}

function consumed(snapshot: DelegationSnapshot, id: string): boolean {
  return snapshot.receipts?.[id] === 'applied' && !snapshot.awaitingWorker?.includes(id)
}

/** A failed admission, a missing ticket or a disputed receipt is not proof of a closed recipient. */
function closedForAppend(row: Binding, snapshot = row.snapshot): boolean {
  return !!row.parallelTarget && !row.stopped && !row.replacement && !!snapshot?.ticketId && !!snapshot.assignmentId
    && terminalForPolling(row, snapshot) && (snapshot.status === 'stopped' || !!snapshot.summary?.trim())
    && !snapshot.question && !snapshot.awaitingWorker?.length && consumed(snapshot, row.request.commandId)
    && !disputedInput(row, snapshot) && !disputedReviewInput(row)
}

/** A later query can prove the receipt but cannot date the refusal. Older
 * bindings lack a first-attempt marker, even when they inferred a terminal conflict. */
function directTerminalConflict(command: Binding['commands'][string], snapshot: DelegationSnapshot) {
  return command.request.operation === 'append' && !command.request.help && command.appendAttempt === 'terminal-conflict'
    && snapshot.receipts[command.request.commandId] === 'conflict'
}

/** Only check deliveries actually claimed by the parent. A refusal or an obsolete
 * question does not claim delivery. A completed result always requires a submit. */
function* deliveredInputs(row: Binding, snapshot: DelegationSnapshot): Generator<[string, DelegationRequest]> {
  if (row.accepted || snapshot.status === 'completed') yield [row.request.commandId, row.request]
  for (const [id, command] of Object.entries(row.commands)) {
    if (command.settled && !command.rejected && !command.superseded
      && (command.request.operation === 'append' || command.request.operation === 'answer')) yield [id, command.request]
  }
}

/** A Worker interruption can legitimately requeue a delivered input. That blocks
 * reliance on the result, never a fresh query or cancellation of the producer. */
function disputedInput(row: Binding, snapshot: DelegationSnapshot) {
  // A ticket implies admission, even before the Worker consumes the submit.
  if (snapshot.ticketId && snapshot.receipts?.[row.request.commandId] !== 'applied') return 'submit'
  for (const [id, request] of deliveredInputs(row, snapshot)) {
    if (id !== request.commandId || !consumed(snapshot, id)) return request.operation
  }
}

/** The retained result and the later stop acknowledgement must agree on delivery. */
function disputedReviewInput(row: Binding) {
  return (row.snapshot && disputedInput(row, row.snapshot))
    || (row.handoff?.stopped && disputedInput(row, row.handoff.stopped))
}

function verifyInputReceipts(row: Binding, snapshot: DelegationSnapshot): void {
  const disputed = disputedInput(row, snapshot)
  if (disputed) throw new Error(`Child response contradicted a settled ${disputed} receipt`)
}

function answeredQuestion(row: Binding, snapshot: DelegationSnapshot, inputId?: string): boolean {
  return !!row.question && Object.values(row.commands).some(({ request, settled, superseded, rejected, inputId: delivered }) =>
    settled && !superseded && !rejected && (!inputId || delivered === inputId)
    && request.operation === 'answer' && request.questionId === row.question!.childId
    && consumed(snapshot, request.commandId))
}

/** Only the answer to this exact question can explain a blocked report followed by completion. */
function reviewedAnswer(ticket: Ticket, rows: Binding[]) {
  const attention = ticket.attention, answer = attention?.answeredBy
  if (!answer) return
  const input = ticket.inputs.find(item => item.kind === 'trigger' && item.triggerId === answer.triggerId)
  if (input && rows.some(row => row.question?.parentId === attention.id && row.snapshot && answeredQuestion(row, row.snapshot, input.id)))
    return answer
}

/** The old group lost its authority to continue. A producer it already drained stays stopped. */
function supersededStop(row: Binding): boolean {
  return !!row.parallelTarget && !!row.finished && !!row.snapshot?.executionStopped && !!row.handoff?.superseded
    && !row.handoff.stopping && !row.handoff.error && !!row.handoff.stopped?.executionStopped
}

function currentReview(assignment: Assignment) {
  const review = assignment.resultReviews?.at(-1), report = assignment.report
  return review && (review.decision || report && report.summary === review.summary && report.at <= review.at
    && ['waiting', 'blocked', 'failed'].includes(report.state)) ? review : undefined
}

/** A retry can keep the attention id while replacing its receiving assignment. */
function openQuestion(snapshot?: DelegationSnapshot) {
  if (snapshot?.ticketId && snapshot.assignmentId && !snapshot.executionStopped && !snapshot.launchFailure
    && (snapshot.status === 'blocked' || snapshot.status === 'running')) return snapshot.question
}
function sameQuestion(row: Binding, snapshot: DelegationSnapshot): boolean {
  const question = openQuestion(snapshot), previous = row.snapshot
  return !!question && row.question?.childId === question.id && previous?.question?.id === question.id
    && previous.question.text === question.text && previous.ticketId === snapshot.ticketId && previous.assignmentId === snapshot.assignmentId
}

/** Withdrawing a stale delivery does not authorize completion over the user's last answer. */
function unconsumedAnswer(row: Binding, ticket: Ticket): boolean {
  if (!Object.values(row.commands).some(command => command.superseded && command.request.operation === 'answer')) return false
  for (let i = ticket.inputs.length - 1; i >= 0; i--) {
    const id = key(row.request.delegationId, 'input', ticket.inputs[i]!.id), command = row.commands[id]
    if (command?.request.operation === 'answer') return !!command.superseded || !command.settled || !!command.rejected
      || row.snapshot?.receipts[id] !== 'applied' || !!row.snapshot.awaitingWorker?.includes(id)
  }
  return true
}

export function isLifecycleStopError(error: unknown): error is { code: 'LIFECYCLE_STOPPING' } {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'LIFECYCLE_STOPPING'
}

/** Keeps one parent Assignment bound to one child and reconciles its commands and evidence. */
export class DelegationExecutor {
  /** Durable intent survives a crash; only a live promise can hold off another attempt in this owner. */
  private readonly preparing = new Map<string, Promise<void>>()
  private readonly parallelPolls = new Set<{ group: BindingKey }>()
  /** One fresh review CAS per owner boot; repeated poll ticks do not repeatedly wake the main Session. */
  private readonly recovered = new Set<string>()
  private scan?: { directory: symbol; names: BindingKey[] }
  private capabilityGeneration = 0
  /** Cache only the dependencies of the decision to skip this binding. */
  private readonly idle = new Map<BindingKey, IdleBinding>()
  private quiet = false
  /** The outer runtime may sleep on its committed revision only when no poll deadline remains. */
  get canIdle(): boolean { return this.quiet }
  constructor(private config: Config, private store: Store, private engine: Engine,
    private send?: (request: DelegationRequest) => Promise<DelegationSnapshot>, private frozen: () => boolean = () => false,
    private ready: (instanceId: string) => boolean = () => false,
    private toolsFor?: (ticket: Ticket) => readonly string[], private incoming?: InboundDelegations,
    private handoffFor?: (ticket: Ticket) => ArtifactReference[], private prepareRecovery?: () => Promise<void>,
    private originalAppend?: (ticket: Ticket, input: TicketInput, trigger?: Trigger) => string | undefined,
    private taskMaterials?: TaskMaterialProvider) {}

  private coordination?: ParentHelp
  enableHelp(sessions: Pick<Sessions, 'relayHelp' | 'promptedId'>): void {
    this.engine.router.help = this.coordination = new ParentHelp({
      supplyAction: this.config.supplyAction, missingMaterial: this.config.missingMaterial,
      instanceId: this.config.instanceId, delegatedWork: this.config.delegatedWork,
      store: this.store, engine: this.engine, sessions, targetConflict: ticket => this.hasTargetConflict(ticket),
      current: row => {
        const ticket = this.current(row)
        if (!ticket) return
        // A supplier is outside the assignment. ParentHelp follows its subscriptions
        // to find a requester that is still a participant.
        try {
          const targets = this.targets(ticket)
          if (row.supply || targets.includes(row.request.targetInstanceId)) return ticket
        } catch {
          // Conflicting targets invalidate this help request without stopping other tickets' polls.
          return
        }
      }, frozen: this.frozen,
      rows: ticketId => ticketId ? bindingsFor(this.store, ticketId) : this.list(),
      forwarded: (ticket, request) => this.incoming?.handoff(ticket, true, request) ?? [],
      published: ticket => this.handoffFor?.(ticket) ?? [],
      requirements: (ticket, target) => {
        if (ticket.mandate.basis.via !== 'delegation')
          return taskRequirementsForTarget(this.materialRequirementsFor(ticket.origin.triggerId) ?? [], target)
        if (!this.incoming) throw new Error('Cannot verify the original material requirements')
        return taskRequirementsForTarget(this.incoming.operationRequirements(ticket), target)
      },
      save: row => this.store.setIfChanged(this.rowKey(row), row), targets: () => this.config.delegationTargets ?? [],
      ready: id => !!this.send && this.ready(id), tools: (ticket, target) => this.targetTools(ticket, target),
      pinned: (ticket, target, tools) => {
        const name = targetGrants(key(ticket.id, target.instanceId))
        if (!this.store.get(name)) this.store.set(name, { ticketId: ticket.id, target: target.instanceId, tools })
      },
    })
  }
  committedHelp(args: ResolveHelp) { return this.coordination?.committed(args) }
  helpTicket(id: string) { return this.coordination?.ticket(id) }
  resolveHelp(args: ResolveHelp): HelpResolution | PendingSupply {
    if (!this.coordination) throw new Error('Help coordination is not configured on this Router')
    // Keep synchronous validation for legacy coordinators without material inspection.
    if (!this.config.supplyAction && !this.config.missingMaterial) return this.coordination.resolve(args)
    return this.resolveWithSupply(args)
  }
  private async resolveWithSupply(args: ResolveHelp) {
    if (!this.coordination) throw new Error('Help coordination is not configured on this Router')
    return await this.coordination.resolveWithSupply(args)
  }
  /** The index locates the original record, never a cached grant. Duplicate identities cannot choose a recipient. */
  private delegationEntry(id: string, target?: string) {
    const { db } = this.store
    const records = db
      ? db.prepare(`SELECT key, value FROM ${bindingSource(this.store, 'process_delegation_id_v1')}
          AND ${delegationColumn}=? LIMIT 2`).all(id).map(record => ({
          name: String(record.key) as BindingKey, row: JSON.parse(String(record.value)) as Binding,
        }))
      : this.store.keys(outgoing).map(name => ({ name, row: this.store.get(name)! })).filter(({ row }) => row.request.delegationId === id)
    const entry = records[0]
    if (records.length === 1 && entry?.row.request.delegationId === id
        && (target === undefined || entry.row.request.targetInstanceId === target)) return entry
  }
  findByDelegationId(id: string, target?: string): DelegationBinding | undefined {
    return this.delegationEntry(id, target)?.row
  }
  hasTarget(target: string): boolean {
    const { db } = this.store
    if (!db) return this.list().some(row => row.request.targetInstanceId === target)
    const source = bindingSource(this.store, 'process_delegation_target_v1')
    return !!db.prepare(`SELECT 1 FROM ${source} AND ${targetColumn}=? LIMIT 1`).get(target)
  }
  authorizeHelpArtifact(receiverInstanceId: string, delegationId: string, artifact: ArtifactReference,
    receivingTicketId?: string, receivingAssignmentId?: string): boolean {
    const row = this.findByDelegationId(delegationId, receiverInstanceId)
    return !!row && !!this.coordination?.authorize(row, artifact, receivingTicketId, receivingAssignmentId)
  }
  helpReady(ticket: Ticket, assignment: Assignment, accepting = false) {
    return bindingsFor(this.store, ticket.id).filter(row => row.request.parentAssignmentId === assignment.id)
      .every(row => this.coordination?.ready(row, accepting) ?? (!row.supply && !row.snapshot?.help?.requests.length))
  }
  private retireHelp(row: Binding): void {
    if (!this.coordination || !inactiveForHelp(row)) return
    const ticket = this.store.tickets.get(row.request.parentTicketId)
    if (ticket) this.coordination.retireInactive(ticket, row.request.delegationId)
  }
  /** Commit loss of the child's ownership and retirement of its requests together. */
  private saveBinding(name: BindingKey, row: Binding): void {
    if (!this.coordination || !inactiveForHelp(row)) return this.store.setIfChanged(name, row)
    this.store.atomic(() => {
      this.store.setIfChanged(name, row)
      this.retireHelp(row)
    })
  }

  /** Stored selection outlives catalog readiness; retries cannot move an existing task. */
  private selection(triggerId: string): Selection | undefined {
    const raw = this.store.get(selections(triggerId))
    if (typeof raw === 'string') return { target: raw }
    return raw && typeof raw.target === 'string' ? raw : undefined
  }
  selected(triggerId: string): string | undefined { return this.selection(triggerId)?.target }
  materialRequirementsFor(triggerId: string): TaskMaterialRequirement[] | undefined {
    return this.selection(triggerId)?.materialRequirements?.map(item => TaskMaterialRequirementSchema.parse(item))
  }

  select(triggerId: string, target?: string | readonly string[], rawRequirements?: readonly TaskMaterialRequirement[], inspected?: InspectedTools): void {
    const prior = this.selection(triggerId)
    const ids = target === undefined ? [] : typeof target === 'string' ? [target] : [...target]
    if (typeof target !== 'string' && target !== undefined && (ids.length < 2 || ids.length > 8 || new Set(ids).size !== ids.length))
      throw new Error('Choose 2–8 distinct direct children')
    if (prior && fingerprint(prior.targets ?? [prior.target]) !== fingerprint(ids.length ? ids : ['local']))
      throw new Error('Task execution target is already fixed')
    const trigger = this.store.triggers.get(triggerId)
    const ceiling = trigger && this.incoming?.toolsForTrigger(trigger)
    for (const id of ids) {
      const child = this.config.delegationTargets?.find(item => item.instanceId === id)
      if (!id || id === 'local' || id === this.config.instanceId || !this.send || !child)
        throw new Error('Unknown or unavailable delegation target')
      if (!prior && !this.ready(id)) throw new Error('The selected child is not ready for new tasks')
      if (!child.tools.some(tool => this.config.workerTools.includes(tool) && (!ceiling || ceiling.includes(tool))
        && (!inspected || inspected.get(id)?.includes(tool))))
        throw new Error('The selected child has no capability within the original task grant')
    }
    const requirements = rawRequirements === undefined ? undefined : rawRequirements.map(item => TaskMaterialRequirementSchema.parse(item))
    if (requirements?.some(item => item.codeCoordinates)) throw new Error('交接的代码版本只能由已登记的仓库提供。')
    if (prior?.materialRequirements && JSON.stringify(prior.materialRequirements) !== JSON.stringify(requirements ?? []))
      throw new Error('Task material contract is already fixed')
    if (prior) return
    this.store.set(selections(triggerId), { target: ids[0] ?? 'local', ...(ids.length > 1 && { targets: ids }),
      ...(inspected && { inspected: ids.map(id => ({ id, tools: [...inspected.get(id)!] })) }),
      ...(requirements !== undefined ? { materialRequirements: requirements } : {}) })
  }
  bindInitialTargets(ticket: Ticket): void {
    const selection = this.selection(ticket.origin.triggerId)
    if (!selection?.targets) return
    const assignment = latestAssignment(ticket)
    if (!assignment || ticket.assignments.length !== 1 || assignment.state !== 'pending')
      throw new Error('Parallel routing requires a new assignment')
    assignment.executionTargets = [...selection.targets]
    assignment.executionTarget = selection.target
  }
  private targets(ticket: Ticket, assignment = latestAssignment(ticket)): string[] {
    const targets = assignmentTargets(assignment, () => this.selected(ticket.origin.triggerId))
    return targets[0] === 'local' ? [] : targets
  }
  private hasTargetConflict(ticket: Ticket): boolean {
    try { this.targets(ticket); return false } catch { return true }
  }
  remote(ticket: Ticket, assignment = latestAssignment(ticket)): boolean {
    return this.targets(ticket, assignment).length > 0
  }
  private name(ticketId: string, assignmentId: string, parallelTarget?: string) {
    return outgoing(parallelTarget ? key(ticketId, assignmentId, parallelTarget) : key(ticketId, assignmentId))
  }
  private rowKey(row: Binding) {
    if (row.supply) return outgoing(key('help-supply', row.request.delegationId))
    return this.name(row.request.parentTicketId, row.request.parentAssignmentId, row.parallelTarget)
  }
  private entriesFor(ticketId: string, assignmentId: string): { name: ReturnType<typeof outgoing>; row: Binding }[] {
    const ticket = this.store.tickets.get(ticketId)
    const assignment = ticket?.assignments.find(item => item.id === assignmentId)
    if (assignment?.executionTargets && assignment.executionTargets.length > 1) {
      return assignment.executionTargets.flatMap(targetId => {
        const name = this.name(ticketId, assignmentId, targetId), row = this.store.get(name)
        return row ? [{ name, row }] : []
      })
    }
    const singleName = this.name(ticketId, assignmentId), singleRow = this.store.get(singleName)
    if (singleRow) return [{ name: singleName, row: singleRow }]
    return bindingEntriesFor(this.store, ticketId).filter(({ row }) => !row.supply && row.request.parentAssignmentId === assignmentId)
  }
  private targetTools(ticket: Ticket, capability: Capability): string[] {
    const saved = this.store.get(targetGrants(key(ticket.id, capability.instanceId)))
    const history = saved ? [] : bindingsFor(this.store, ticket.id, capability.instanceId)
    const ceiling = this.toolsFor?.(ticket) ?? this.config.workerTools
    return capability.tools.filter(tool => this.config.workerTools.includes(tool) && ceiling.includes(tool)
      && (saved ? saved.tools.includes(tool) : history.every(row => row.request.tools.some(name => name === tool))))
  }
  private sourceInput(ticket: Ticket, input: Ticket['inputs'][number]): DelegationSourceInput | undefined {
    if (input.kind !== 'trigger' || input.context) return
    const trigger = this.store.triggers.get(input.triggerId), receipt = this.engine.commandReceipt(input.triggerId)?.consumption
    if (!trigger || receipt?.outcome !== 'applied' || receipt.ticketId !== ticket.id
      || trigger.dispatch?.targetTicketId !== ticket.id || trigger.dispatch.controlPrecondition?.mandateDecisionId !== ticket.decisionId
      || !['append', 'answer'].includes(trigger.dispatch.operation)) return
    if (!trigger.human) return this.incoming?.sourceInput(ticket, trigger)
    return DelegationSourceInputSchema.parse({ instanceId: this.config.instanceId, ticketId: ticket.id, decisionId: ticket.decisionId,
      inputId: input.id, commandId: trigger.dispatch.commandId, operation: trigger.dispatch.operation, source: delegationSourceOf(trigger) })
  }
  /** A target already used by this task cannot regain capabilities removed by later settings. */
  narrowCapabilities(workerTools: readonly string[], targets: readonly Capability[]): void {
    // configureCapabilities also covers pre-grant bindings and polls already awaiting a reply.
    this.capabilityGeneration++
    this.quiet = false
    for (const [name, entry] of this.idle) if (entry.wait || entry.siblings) this.idle.delete(name)
    for (const name of this.store.keys(targetGrants)) {
      const saved = this.store.get(name)!, target = targets.find(item => item.instanceId === saved.target)
      this.store.set(name, { ...saved, tools: saved.tools.filter(tool => workerTools.includes(tool) && target?.tools.some(name => name === tool)) })
    }
  }
  /** An older producer stays locked until scoped cleanup is acknowledged, regardless of its stopped/finished flags. */
  assertReplacement(ticket: Ticket, assignment: Assignment): void {
    for (const row of bindingsFor(this.store, ticket.id).filter(item => item.request.parentAssignmentId !== assignment.id)) {
      const proof = row.replacement?.stopped ?? row.handoff?.stopped ?? row.snapshot
      if (!proof?.executionStopped) throw new Later('The previous assignment execution has not been verified stopped')
      this.verify(row, proof)
      this.stoppedSnapshot(row, proof)
    }
  }
  start(ticket: Ticket, assignment: Assignment, signal?: AbortSignal, inspected?: InspectedTools): Promise<void> {
    // Core starts the replacement inside a synchronous SQLite transaction.
    // An unverified stop must roll it back before any host IPC can begin.
    this.assertReplacement(ticket, assignment)
    return this.admit(ticket, assignment, signal, inspected)
  }
  /** Narrow before the first attempt or after a verified missing query. Never rewrite an accepted binding. */
  private narrowPending(name: BindingKey, row: Binding, ticket: Ticket, inspected?: InspectedTools): boolean {
    const request = row.request, id = request.targetInstanceId
    if ((row.parallelTarget !== undefined && row.parallelTarget !== id) || request.parentDecisionId !== ticket.decisionId
      || row.accepted || row.snapshot?.ticketId || row.stopped || this.pollSuperseded(row)) return false
    const target = this.config.delegationTargets?.find(item => item.instanceId === id)
    if (!target || !this.ready(id)) throw new Later('Delegation target is no longer ready')
    const allowed = this.targetTools(ticket, target)
    const tools = request.tools.filter(tool => allowed.includes(tool) && (!inspected || inspected.get(id)?.includes(tool)))
    if (tools.length === request.tools.length && tools.length) return true
    this.store.setIfChanged(targetGrants(key(ticket.id, id)), { ticketId: ticket.id, target: id, tools })
    const context = request.taskContext
    if (!tools.length || context?.materialRequirements?.some(item => item.required && item.tool && !hasOperationGrant(item.tool, tools))
      || !tools.includes('read') && (context?.materialMode === 'pull' && context.handoff?.length
        || context?.materialRequirements?.some(item => item.codeCoordinates))) return false
    const narrowed = DelegationRequestSchema.parse({ ...request, tools })
    const history = outboundHistory(request.delegationId), index = this.store.get(history)
    if (index) {
      if (index.binding !== fingerprint(request)) throw new Error('Delegation history binding mismatch')
      this.store.set(history, { ...index, binding: fingerprint(narrowed) })
    }
    row.request = narrowed
    this.store.setIfChanged(name, row)
    return true
  }
  /** A role hint may require a check. Only a verified owner response can
   * identify the actual PR and the departments allowed to check it. */
  private verificationRole(ticket: Ticket, id: string) {
    const target = this.config.delegationTargets?.find(t => t.instanceId === id)
    const skills = [target?.role, target?.roleSkill, ...target?.roleSkills ?? [], ...target?.workerSkills ?? []]
    const verifies = (name?: string) => {
      const role = pullRole(name)
      return role === 'verifier' || role === 'reviewer' || name === 'read-verify'
    }
    if (skills.some(verifies)) return true
    // Older catalogs used a role as the instance ID. A generic "review"
    // department on a non-code task is not by itself a PR reviewer.
    return !skills.some(pullRole) && verifies(id) && !!(ticket.joinBarrier?.length
      || ticket.acceptanceSpec && ticket.acceptanceSpec.targetMilestone !== 'demo_only'
      || ticket.completionPolicy?.requiredPulls.length || ticket.pullGrants?.length)
  }
  /** Use the same canonical form as the persisted DelegationRequest. A missing
   * stage in an old submit is significant whenever the current route has one. */
  private dispatchWork(ticket: Ticket, assignment: Assignment, target: string, pending?: DelegationRequest) {
    // A pending request or a live grant cannot keep a removed department on the
    // assignment. Recheck before and after inspection, even without a stage router.
    if (!this.targets(ticket, assignment).includes(target)) throw new Error('执行部门已经改变，请重新核对派工。')
    const stage = this.config.delegatedWork?.(ticket, assignment, target)
    const work = stage === undefined ? undefined : DelegatedWorkSchema.parse(stage)
    if (!work && (ticket.acceptanceSpec?.targetMilestone === 'deployed_prod' || delegatedWorkOf(ticket) ||
      requiresPersistedDesignReview(this.store, ticket, this.config.instanceId)))
      throw new Error('无法确认这次派工的工作阶段。')
    if (work && !matchesDelegatedWork(work, this.config.instanceId, target, ticket.id, ticket.acceptanceSpec?.acceptanceSpecDigest))
      throw new Error('无法确认这次派工的工作阶段。')
    if (pending && (target !== pending.targetInstanceId || fingerprint(work ?? null) !== fingerprint(pending.delegatedWork ?? null)))
      throw new Error('委派阶段已经变化。')
    return work
  }
  private needsPreflight(ticket: Ticket, targets: readonly string[], pending?: DelegationRequest): boolean {
    const assignment = latestAssignment(ticket)
    if (assignment && targets.length === 1 && documentWork(this.dispatchWork(ticket, assignment, targets[0]!, pending))) return false
    // Demo QA verifies the original criteria and an independent author in the stage review.
    if (ticket.acceptanceSpec?.targetMilestone === 'demo_only') return false
    return targets.some(id => this.verificationRole(ticket, id)
      || ticket.joinBarrier?.some(item => id === item.qaInstanceId || id === item.reviewInstanceId))
  }
  /** Fetch outside the write transaction. A fresh nonce prevents reuse of an earlier read at the same head. */
  private async readPreflight(ticket: Ticket, assignment: Assignment, coordinates?: Coordinates, signal?: AbortSignal): Promise<PreflightRead | undefined> {
    const observer = preflightObserver(this.store)
    if (!observer || !ticket.acceptanceSpec) return
    try {
      const current = this.store.tickets.get(ticket.id), active = current && latestAssignment(current)
      if (!current || !liveTicket(current) || active?.id !== assignment.id || active.state === 'ended'
        || active.execution?.userCancelled || completionContext(current) !== completionContext(ticket)) return
      const query: StageQuery = {
        phase: 'preflight', ticketId: ticket.id, decisionId: ticket.decisionId, assignmentId: assignment.id,
        reviewId: key('preflight', ticket.id, assignment.id), evidenceRef: randomUUID(),
        context: completionContext(ticket), revision: ticket.pullRevision ?? 0, producers: this.businessProducers(ticket),
        acceptanceSpec: ticket.acceptanceSpec, completionPolicy: ticket.completionPolicy, targets: ticket.joinBarrier,
        projectProfile: ticket.projectProfile,
        ...(coordinates?.length && { codeCoordinates: coordinates }),
      }
      const response = await until(readStageObservation(observer, query), signal, 30_000)
      if (!response || preflightObserver(this.store) !== observer
        || !Array.isArray(response.observation?.candidates)) return
      // Neither previous verdicts nor a release approval from this read are usable for acceptance.
      const authors = new Set(response.sources.filter(source => query.producers.some(p =>
        p.instanceId === source.instanceId && p.ticketId === source.ticketId && p.assignmentId === source.assignmentId))
        .map(source => source.instanceId))
      return { context: query.context, candidates: response.observation.candidates, authors, producerDigest: fingerprint(query.producers) }
    } catch {
      // The repository adapter can return credentials or HTTP details. Report only the failed check.
      return
    }
  }
  /** The coordinator may have been created before development opened a PR.
   * Match the host's current published targets to an independent handoff,
   * registered grant or original dispatch. A bare subscription is not proof. */
  private publishedTargets(ticket: Ticket, observation: PreflightRead, coordinates?: Coordinates) {
    const parsed = VerificationTargetsSchema.safeParse(observation.candidates.map(candidate => candidate.target))
    if (!parsed.success) return
    const published = parsed.data
    const assigned = [...ticket.completionPolicy?.requiredPulls ?? [], ...ticket.pullGrants ?? []]
    const changed = coordinates?.filter(c => c.prNumber || c.baseSha !== c.headSha) ?? []
    if (changed.some(c => published.filter(t => t.repoId === c.repoId
      && (c.prNumber === undefined || t.prNumber === c.prNumber)).length !== 1)) return
    if (published.some(t => !observation.authors.has(t.authorInstanceId)
      && !assigned.some(p => p.repoId === t.repoId && p.prNumber === t.prNumber)
      && !changed.some(c => c.repoId === t.repoId && (c.prNumber === undefined || c.prNumber === t.prNumber)))) return
    return published
  }
  /** Re-read the exact owner inside the binding/submit transaction. One bad PR stops the entire group. */
  private checkPreflight(ticket: Ticket, assignment: Assignment, targets: string[], observation: PreflightRead | undefined,
    coordinates?: Coordinates, pending?: DelegationRequest): PreflightResult {
    try {
      if (targets.length === 1 && documentWork(this.dispatchWork(ticket, assignment, targets[0]!, pending))
        && !documentCoordinates(coordinates)) return { ok: false }
      if (!this.needsPreflight(ticket, targets, pending))
        return observation || assignment.verificationCandidates ? { ok: false } : { ok: true, candidates: undefined }
      if (!observation || observation.context !== completionContext(ticket) || assignment.execution?.userCancelled
        || observation.producerDigest !== fingerprint(this.businessProducers(ticket)))
        return { ok: false, reason: '拉取请求检查记录已过期或与当前分工不一致' }
      const mismatch: PreflightResult = { ok: false, reason: '拉取请求记录与当前任务目标或负责部门不一致' }
      const expected = ticket.joinBarrier?.length ? ticket.joinBarrier : this.publishedTargets(ticket, observation, coordinates)
      if (!expected?.length || observation.candidates.length !== expected.length) return mismatch
      const verifier = (id: string) => expected.some(t => t.qaInstanceId === id || t.reviewInstanceId === id)
      if (!targets.some(verifier) || targets.some(id => !verifier(id) && (!ticket.joinBarrier?.length || this.verificationRole(ticket, id)))) return mismatch
      const matches = (item: { repoId: string; prNumber: number }) =>
        expected.some(t => t.repoId === item.repoId && t.prNumber === item.prNumber)
      if (new Set(expected.map(t => JSON.stringify([t.repoId, t.prNumber]))).size !== expected.length
        || ticket.completionPolicy?.requiredPulls.some(item => !matches(item))
        || ticket.pullGrants?.some(item => !matches(item))
        || trackedPulls(ticket).some(item => item.follow.closed || !matches(item))) return mismatch
      const coordinateMismatch: PreflightResult = { ok: false, reason: '交接的代码基线或提交版本与拉取请求不一致，请同步最新目标分支并重新交付' }
      if (coordinates?.some(c => c.prNumber ? !matches({ repoId: c.repoId, prNumber: c.prNumber })
        : c.baseSha !== c.headSha && !expected.some(t => t.repoId === c.repoId))) return coordinateMismatch
      const pinnedMismatch: PreflightResult = { ok: false, reason: '候选版本与已固定的验证版本不一致' }
      const bindings = []
      for (const target of expected) {
        const actors = [target.authorInstanceId, target.qaInstanceId, target.reviewInstanceId]
        const candidate = observation.candidates.find(c =>
          c.target.repoId === target.repoId && c.target.prNumber === target.prNumber)
        if (!candidate || candidate.mergedCommit || candidate.merge || candidate.released
          || typeof target.isSelfRepo !== 'boolean' || new Set(actors).size !== actors.length
          || actors.some(id => !VerificationReferenceSchema.safeParse(id).success))
          return { ok: false, reason: '拉取请求或负责部门信息不完整' }
        let binding
        try {
          binding = checkPullPreflight({ ...ticket, joinBarrier: expected }, candidate)
        } catch (error) {
          if (error instanceof Error && error.message.includes('候选版本与开始独立验证时不同')) return pinnedMismatch
          return { ok: false, reason: '拉取请求状态、合并冲突、自动检查或研发自测记录尚未满足要求' }
        }
        const remote = candidate.currentRemoteState
        if (!revalidateCandidate(binding, remote)) {
          const currentBase = remote?.currentBaseSha ?? remote?.baseSha
          const onlyBaseChanged = !!remote && remote.repoId === binding.repoId && remote.baseRef === binding.baseRef
            && remote.headSha === binding.headSha && remote.candidateTreeSha === binding.candidateTreeSha
            && remote.acceptanceSpecDigest === binding.acceptanceSpecDigest
            && currentBase !== binding.baseSha
            && (remote.baseSha === undefined || remote.baseSha === currentBase || remote.baseSha === binding.baseSha)
          return { ok: false, reason: onlyBaseChanged ? '目标分支已有新提交，请先同步最新目标分支并更新拉取请求'
            : '拉取请求的提交版本或内容已变化，请重新核对候选版本' }
        }
        if (coordinates?.some(c => c.repoId === binding.repoId && (c.prNumber === undefined || c.prNumber === target.prNumber)
          && (c.baseSha !== binding.baseSha || c.headSha !== binding.headSha))) return coordinateMismatch
        bindings.push({ ...binding, prNumber: target.prNumber })
      }
      if (assignment.verificationCandidates && fingerprint(assignment.verificationCandidates) !== fingerprint(bindings)) return pinnedMismatch
      // Saved with verificationCandidates and the outbound submissions in
      // the same transaction, never on a failed or stale observation.
      if (!ticket.joinBarrier?.length) ticket.joinBarrier = expected
      return { ok: true, candidates: bindings }
    } catch { return { ok: false } }
  }
  private async admit(ticket: Ticket, assignment: Assignment, signal?: AbortSignal, inspected?: InspectedTools): Promise<void> {
    if (signal?.aborted) throw new Later('Delegation admission is suspended')
    const targetIds = this.targets(ticket, assignment)
    // An effect can survive a crash between the atomic binding and queue cleanup.
    if (targetIds.length && targetIds.every(id => this.store.get(this.name(ticket.id, assignment.id, targetIds.length > 1 ? id : undefined)))) {
      if (targetIds.length > 1 && inspected) this.store.atomic(() => {
        for (const { name, row } of this.entriesFor(ticket.id, assignment.id)) {
          const owner = this.current(row)
          // Attempted and legacy requests must wait for a query confirming the child is missing.
          if (row.submitAttempted === false && owner && owner.decisionId === ticket.decisionId)
            this.narrowPending(name, row, owner, inspected)
        }
      })
      return
    }
    const inherited = this.incoming?.forward(ticket, assignment)
    // Descendants inherit all material grants. The one new observation they
    // may request is the Git manifest of a completed predecessor.
    const declaredRequirements = !inherited ? this.materialRequirementsFor(ticket.origin.triggerId) : undefined
    let providerFailed = false
    let produced: TaskMaterialBundle | undefined
    const pull = isPullTicket(this.store, ticket)
    const workspaceProtocol = process.env.SUPERJARVIS_WORKSPACE_PROTOCOL === '1'
    const workspaceOrigin = workspaceProtocol ? inherited?.workspaceOrigin : undefined
    const original = !inherited && pull && workspaceProtocol
      ? this.store.triggers.get(ticket.origin.triggerId) : undefined
    const context = original?.source === 'jarvis' ? delegationSourceOf(original).userContext : undefined
    const codeCoordinatesOnly = !!(workspaceOrigin || context?.tags?.some(item =>
      item.kind === 'project' || item.kind === 'matter' ||
      item.kind === 'org' && !!item.id?.startsWith('org:') && item.id.slice(4).length > 0 && item.id.slice(4) !== 'root')
      || context?.requirements || context?.requirementsBatch?.length)
    if (codeCoordinatesOnly && !this.taskMaterials) throw new Error('无法核对交接的代码版本，请检查项目仓库。')
    if (((!inherited && !pull) || codeCoordinatesOnly) && this.taskMaterials) {
      if (!this.authorizeDispatch(ticket, assignment)) return
      try {
        const bundleOrPromise = this.taskMaterials({
          // Keep the host IPC request bounded. The adapter receives stable
          // identities and can query its own authenticated source records. It
          // must not receive the whole transcript, prior reviews or assignment
          // history just to decide whether a child may be admitted.
          ticket: { id: ticket.id, title: ticket.title, decisionId: ticket.decisionId, scope: ticket.mandate.scope,
            strength: ticket.mandate.strength, originTriggerId: ticket.origin.triggerId, ...(ticket.execution?.name ? { executionName: ticket.execution.name } : {}) },
          assignment: { id: assignment.id, state: assignment.state, ...(assignment.executionTarget ? { executionTarget: assignment.executionTarget } : {}),
            ...(assignment.executionTargets ? { executionTargets: assignment.executionTargets } : {}) },
          targetInstanceIds: targetIds, ...(workspaceOrigin && { workspaceOrigin }),
          ...(codeCoordinatesOnly ? { codeCoordinatesOnly: true } : { declaredRequirements }) })
        const bundle = bundleOrPromise && typeof (bundleOrPromise as Promise<unknown>).then === 'function'
          ? await until(Promise.resolve(bundleOrPromise), signal) : bundleOrPromise
        produced = bundle === undefined ? undefined : TaskMaterialBundleSchema.parse(bundle)
        if (codeCoordinatesOnly && !produced) throw new Error('未能读取交接的代码版本。')
      } catch {
        // Adapter details can contain credentials or remote error bodies. Keep
        // them out of the ticket while making the admission failure durable.
        if (codeCoordinatesOnly) throw new Error('无法核对交接的代码版本，请检查项目仓库。')
        providerFailed = true
      }
    }
    if (signal?.aborted) throw new Later('Delegation admission is suspended')
    let observation: PreflightRead | undefined
    const coordinates = produced?.codeCoordinates ?? (inherited?.materialRequirements ?? produced?.requirements)
      ?.flatMap(item => item.codeCoordinates ?? [])
    if (!this.authorizeDispatch(ticket, assignment)) return
    if (this.needsPreflight(ticket, targetIds)) {
      observation = await this.readPreflight(ticket, assignment, coordinates, signal)
      if (signal?.aborted) throw new Later('Delegation admission is suspended')
    }
    // The host may have been awaiting IPC during a cancellation or a replacement.
    // Re-read all grants, source inputs and the exact assignment in the binding transaction.
    this.store.atomic(() => {
      const current = this.store.tickets.get(ticket.id), active = current && latestAssignment(current)
      if (!current || !liveTicket(current) || current.decisionId !== ticket.decisionId || !active || active.id !== assignment.id || active.state === 'ended') return
      this.assertReplacement(current, active)
      if (fingerprint(this.targets(current, active)) !== fingerprint(targetIds)) throw new Error('The delegation targets changed during host admission')
      this.bind(current, active, targetIds, declaredRequirements, produced, providerFailed, inspected, workspaceOrigin, observation)
    })
  }
  private dispatchSpec(ticket: Ticket, assignment: Assignment) {
    const source = this.store.triggers.get(ticket.origin.triggerId)
    if (!source) throw new Error('A delegated task requires its actual original source record')
    const spec = dispatchAcceptance(undefined, ticket.acceptanceSpec)
    const digest = spec.acceptanceSpec?.acceptanceSpecDigest
    if (dispatchAcceptance(undefined, assignment.acceptanceSpec).acceptanceSpec?.acceptanceSpecDigest !== digest
      || source.dispatch?.acceptanceSpec && dispatchAcceptance(undefined, source.dispatch.acceptanceSpec).acceptanceSpec?.acceptanceSpecDigest !== digest)
      throw new Error('验收要求已经改变，请重新核对。')
    return spec
  }
  /** Pin the original before creating a binding and recheck it after asynchronous inspection. */
  private authorizeDispatch(ticket: Ticket, assignment: Assignment, pending?: DelegationRequest) {
    const summary = '无法核实需要沿用的原件或验收要求，已暂停交办。'
    if (assignment.report?.summary === summary && ticket.attention && !ticket.attention.answeredBy) return
    try {
      if (delegatedDocumentHandoff(ticket, assignment, 'binding') || assignment.documentBinding)
        throw new Error('文档工作只能交回原负责部门。')
      if (pending) this.dispatchWork(ticket, assignment, pending.targetInstanceId, pending)
      else for (const target of this.targets(ticket, assignment)) this.dispatchWork(ticket, assignment, target)
      const spec = this.dispatchSpec(ticket, assignment)
      if (pending && dispatchAcceptance(undefined, pending.acceptanceSpec).acceptanceSpec?.acceptanceSpecDigest
        !== spec.acceptanceSpec?.acceptanceSpecDigest) throw new Error('验收要求已经改变，请重新核对。')
      verifyHostAttestedConstraints(this.config, { stage: 'dispatch', instanceId: this.config.instanceId,
        ticketId: ticket.id, assignmentId: assignment.id })
      return spec
    } catch {
      // Keep the parent visible even when this is called inside Tickets.create.
      this.store.afterCommit(() => {
        const current = this.store.tickets.get(ticket.id), active = current && latestAssignment(current)
        if (current && liveTicket(current) && current.decisionId === ticket.decisionId && active?.id === assignment.id
          && active.state !== 'ended' && (!current.attention || current.attention.answeredBy))
          this.report(current, { state: 'blocked', summary, question: '请提供原件并确认验收要求，是否继续？',
            questionBinding: key('material', ticket.id, assignment.id) })
      })
    }
  }
  private bind(ticket: Ticket, assignment: Assignment, targetIds: string[], declaredRequirements: TaskMaterialRequirement[] | undefined,
    produced: TaskMaterialBundle | undefined, providerFailed: boolean, inspected?: InspectedTools,
    workspaceOrigin?: TaskMaterialBindingInput['workspaceOrigin'], observation?: PreflightRead): void {
    const acceptance = this.authorizeDispatch(ticket, assignment)
    if (!acceptance) return
    const selected = ticket.assignments[0]?.id === assignment.id ? this.selection(ticket.origin.triggerId)?.inspected : undefined
    const isParallel = targetIds.length > 1
    const resolved = targetIds.map(targetId => {
      const capability = this.config.delegationTargets?.find(item => item.instanceId === targetId)
      if (!capability) throw new Error('The fixed child target is no longer configured')
      if (isParallel && !this.ready(targetId)) throw new Later('A parallel child is no longer ready for admission')
      // Both the original selection and the current admission bound this request, even after recovery.
      const original = selected?.find(item => item.id === targetId)
      const tools = this.targetTools(ticket, capability).filter(tool =>
        (!selected || original?.tools.includes(tool)) && (!inspected || inspected.get(targetId)?.includes(tool)))
      if (!tools.length) throw new Error('Parent and child have no common execution capability')
      return { capability, tools }
    })
    const source = this.store.triggers.get(ticket.origin.triggerId)
    if (!source) throw new Error('A delegated task requires its actual original source record')
    const inherited = this.incoming?.forward(ticket, assignment)
    if (workspaceOrigin && (inherited?.workspaceOrigin?.originInstanceId !== workspaceOrigin.originInstanceId
      || inherited?.workspaceOrigin?.originTriggerId !== workspaceOrigin.originTriggerId))
      throw new Error('交办这项任务的组织已改变，请重新核对。')
    const pull = isPullTicket(this.store, ticket)
    if (inherited && pull !== (inherited.materialMode === 'pull')) throw new Error('Material protocol changed during delegation')
    const sourceInputs = mergeDelegationSourceInputs(inherited?.sourceInputs ?? [],
      ticket.inputs.flatMap(input => this.sourceInput(ticket, input) ?? []))
    const prefix = ticket.execution?.assignment ?? ''
    // Keep raw prior reports, targeted answers, control messages and local inputs in
    // their owner Store. Never place them in a common assignment or searchable index.
    const encoded = ticket.assignments.length > 1 && pull ? encodeHistory(prefix, {
      ...(assignment.continuation && { remaining_work: assignment.continuation }),
      previous_results: [], previous_executions: [], inputs: [],
      retry_guidance: 'Check the current state before repeating side effects. Use only your authorized sources and versioned materials.',
    }) : ticket.assignments.length > 1 ? encodeHistory(prefix, { ...(assignment.continuation ? { remaining_work: assignment.continuation } : {}),
      previous_results: ticket.assignments.flatMap(item => item.resultReviews ?? []),
      previous_executions: bindingsFor(this.store, ticket.id).map(row => ({
        delegationId: row.request.delegationId, instanceId: row.request.targetInstanceId, ticketId: row.snapshot?.ticketId,
        assignmentId: row.snapshot?.assignmentId, status: row.snapshot?.status, summary: row.snapshot?.summary,
        executionStopped: row.snapshot?.executionStopped === true,
      })),
      retry_guidance: 'Continue from retained evidence and the actual current state. Prior execution may have made changes even without registered artifacts; inspect before repeating side effects.',
      inputs: ticket.inputs.map(input => {
        if (input.kind !== 'trigger') return input
        const source = this.store.triggers.get(input.triggerId), originalMessage = this.originalAppend?.(ticket, input, source)
        return { ...input, source, ...(originalMessage && originalMessage !== source?.text && { originalMessage }) }
      }) }) : undefined
    const issued = new Map(produced?.requirements.map(item => [item.id, item]))
    const incomplete = produced && declaredRequirements?.some(item => {
      const actual = issued.get(item.id)
      return !actual || taskMaterialRequirementsDigest([item]) !== taskMaterialRequirementsDigest([actual])
    })
    const saved = !inherited && !pull ? this.store.get(taskMaterialBindings(ticket.id)) : undefined
    // A persisted bundle is an immutable contract identity, never a cache of
    // authorization evidence. Every new root admission must obtain fresh host
    // facts so an adapter outage cannot dispatch against stale checkout or CI
    // state.
    if (!pull && !inherited && targetIds.length && (!produced || incomplete)) {
      const summary = incomplete
        ? 'Delegation admission is blocked. The host omitted or changed a declared material requirement.'
        : providerFailed
        ? 'Delegation admission is blocked. The host material adapter failed to issue a contract.'
        : 'Delegation admission is blocked. The host material adapter did not return a contract.'
      this.store.afterCommit(() => {
        const current = this.store.tickets.get(ticket.id), currentAssignment = current && latestAssignment(current)
        if (current && liveTicket(current) && currentAssignment?.id === assignment.id && currentAssignment.state !== 'ended'
          && currentAssignment.report?.summary !== summary)
          this.report(current, { state: 'blocked', summary })
      })
      return
    }
    if (saved && produced && taskMaterialRequirementsDigest(saved.requirements) !== taskMaterialRequirementsDigest(produced.requirements))
      throw new Error('The host material contract changed after the task was accepted')
    const rootMaterials = inherited
      ? { requirements: inherited.materialRequirements ?? [], facts: inherited.materialFacts ?? [] }
      : produced
    if (!pull && !inherited && targetIds.length && this.config.materialContractRequired
      && (!rootMaterials || rootMaterials.requirements.length === 0)) {
      const summary = 'Delegation admission is blocked. The host did not issue a material contract for this child task.'
      this.store.afterCommit(() => {
        const current = this.store.tickets.get(ticket.id), currentAssignment = current && latestAssignment(current)
        if (current && liveTicket(current) && currentAssignment?.id === assignment.id && currentAssignment.state !== 'ended'
          && currentAssignment.report?.summary !== summary)
          this.report(current, { state: 'blocked', summary })
      })
      return
    }
    const handoff = this.handoffFor?.(ticket) ?? []
    const catalogs = pull ? undefined : catalogLocators(this.store, ticket, encoded?.decoded, handoff)
    const contract = pull ? { requirements: inherited?.materialRequirements ?? declaredRequirements ?? [], facts: [] } : rootMaterials
    const bundle = contract && (pull || inherited ? refreshCodeCoordinates(contract, produced?.codeCoordinates) : contract)
    const coordinates = bundle?.codeCoordinates ?? bundle?.requirements.flatMap(item => item.codeCoordinates ?? [])
    const preflight = this.checkPreflight(ticket, assignment, targetIds, observation, coordinates)
    if (!preflight.ok) {
      const blockedMessage = formatPreflightBlocked(preflight.reason)
      this.store.afterCommit(() => {
        const current = this.store.tickets.get(ticket.id), active = current && latestAssignment(current)
        if (current && liveTicket(current) && current.decisionId === ticket.decisionId && active?.id === assignment.id
          && active.state !== 'ended' && !active.execution?.userCancelled && active.report?.summary !== blockedMessage)
          this.report(current, { state: 'blocked', summary: blockedMessage })
      })
      return
    }
    const { candidates } = preflight
    if (!inherited && !pull && produced && !saved) this.store.set(taskMaterialBindings(ticket.id), produced)
    const contexts = resolved.map(({ capability, tools }) => {
      const materials = bundle && taskMaterialBundleForTarget(bundle, capability.instanceId, targetIds.length)
      if (!tools.includes('read') && materials?.requirements.some(item => item.codeCoordinates))
        throw new Error('接收部门没有读取交接仓库的权限。')
      const inputs = pull ? sourceInputs.filter(input => input.operation !== 'answer' ||
        bindingsFor(this.store, ticket.id, capability.instanceId).some(row =>
          Object.values(row.commands).some(c => c.request.inputContext?.commandId === input.commandId))) : sourceInputs
      const taskContext = DelegationTaskContextSchema.parse({ scope: ticket.mandate.scope, strength: ticket.mandate.strength,
        handoff: pull && !tools.includes('read') ? [] : handoff, ...(pull && { materialMode: 'pull' }),
        assignment: encoded?.assignment ?? prefix, source: inherited?.source ?? delegationSourceOf(source),
        ...(inputs.length ? { sourceInputs: inputs } : {}),
        ...(materials?.requirements.length ? { materialRequirements: materials.requirements } : {}),
        ...(materials?.facts.length ? { materialFacts: materials.facts } : {}) })
      const materialAdmission = evaluateTaskMaterialAdmission(taskContext.materialRequirements ?? [], taskContext.materialFacts ?? [], Date.now(), capability.instanceId)
      return { capability, tools, taskContext, materialAdmission }
    })
    const blocked = !pull && contexts.find(item => item.materialAdmission.status === 'blocked')
    if (blocked) {
      const summary = formatTaskMaterialBlock(blocked.materialAdmission)
      // Keep the accepted parent ticket durable and visible. Throwing `Later`
      // from Tickets.create would roll back the ticket and leave only an
      // unexplained queued Gateway work item. The report runs after the outer
      // Core transaction commits, with no child transport or worker launch.
      this.store.afterCommit(() => {
        const current = this.store.tickets.get(ticket.id), currentAssignment = current && latestAssignment(current)
        if (current && liveTicket(current) && currentAssignment?.id === assignment.id && currentAssignment.state !== 'ended'
          && currentAssignment.report?.summary !== summary)
          this.report(current, { state: 'blocked', summary })
      })
      return
    }
    if (candidates && !assignment.verificationCandidates) {
      assignment.verificationCandidates = candidates
      this.store.tickets.save(ticket)
    }
    for (const { capability, tools, taskContext } of contexts) {
      const parallelTarget = isParallel ? capability.instanceId : undefined
      const name = this.name(ticket.id, assignment.id, parallelTarget)
      if (this.store.get(name)) continue
      this.store.set(targetGrants(key(ticket.id, capability.instanceId)), { ticketId: ticket.id, target: capability.instanceId, tools })
      const delegationId = isParallel
        ? key('delegation', this.config.instanceId, ticket.id, assignment.id, capability.instanceId)
        : key('delegation', this.config.instanceId, ticket.id, assignment.id)
      const delegatedWork = this.dispatchWork(ticket, assignment, capability.instanceId)
      const request: DelegationRequest = DelegationRequestSchema.parse({ ...acceptance, ...(delegatedWork && { delegatedWork }), targetInstanceId: capability.instanceId, delegationId, parentTicketId: ticket.id,
        parentAssignmentId: assignment.id, parentDecisionId: ticket.decisionId, operation: 'submit', commandId: key(delegationId, 'submit'),
        text: ticket.title, tools, path: inherited?.path ?? [this.config.instanceId], lineage: inherited?.lineage ?? [], taskContext })
      const index = buildHistoryIndex(request, encoded?.decoded, inherited?.history, catalogs)
      this.store.set(name, { request, commands: {}, submitAttempted: false, ...(parallelTarget ? { parallelTarget } : {}) })
      if (index) this.store.set(outboundHistory(delegationId), index)
    }
  }
  /** The supervisor supplies the real caller. This lookup can never admit, wake or advance a delegation. */
  private operationGrant({ receiver, parent }: OperationScope) {
    const entry = this.delegationEntry(parent.delegationId, receiver)
    const row = entry?.row
    const target = this.config.delegationTargets?.find(item => item.instanceId === receiver)
    const ticket = row && this.current(row)
    if (!row || !ticket || !target || parent.ticketId !== row.request.parentTicketId
      || parent.instanceId !== this.config.instanceId || parent.assignmentId !== row.request.parentAssignmentId
      || parent.decisionId !== row.request.parentDecisionId || ticket.decisionId !== parent.decisionId || !isPullTicket(this.store, ticket)
      || this.frozen() || this.store.settings().paused || !row.submitAttempted || row.stopped || row.finished || row.handoff || row.replacement
      || row.supply && !this.engine.router.authorizeHelp(ticket, row.request.parentAssignmentId)
      || row.request.taskContext?.materialMode !== 'pull')
      throw new Error('The original delegation no longer permits this operation')
    // Recompute authority on every operation. A supplier acts for its requesting
    // participant. Only an already running legacy edge can lack the original stage.
    const origin = row.supply ? this.coordination?.requester(row) : row
    if (!origin) throw new Error('The original delegation no longer permits this operation')
    let work: DelegatedWork | undefined
    try {
      const { request } = origin
      work = this.dispatchWork(ticket, latestAssignment(ticket)!, request.targetInstanceId, request.delegatedWork ? request : undefined)
    } catch {
      throw new Error('The original delegation no longer permits this operation')
    }
    const ceiling = this.targetTools(ticket, target).filter(name => row.request.tools.some(item => item === name))
    const document = documentWork(work)
    // Apply the stage restriction to concrete operations *after* expansion.
    // In particular, native write must not imply a grant to create a PR.
    const tools = MaterialToolSchema.options.filter(tool => hasOperationGrant(tool, ceiling)
      && (!document || permitsDocumentTool(tool, row.request.acceptanceSpec)))
    if (!tools.length) throw new Error('The original delegation no longer permits this operation')
    const basis = ticket.mandate.basis
    const authority: { authorized: true; parent?: OperationScope['parent'] } = { authorized: true }
    if (basis.via === 'delegation') {
      const grant = basis.delegation
      authority.parent = { instanceId: grant.parentInstanceId, delegationId: grant.delegationId,
        ticketId: grant.parentTicketId, assignmentId: grant.parentAssignmentId, decisionId: grant.parentDecisionId }
    }
    // A supplemental command stays on the per-invocation path. While the
    // command is waiting to spawn, use the original owner predicate on a
    // changed request. A second live subscriber can still need this work.
    const needed = row.supply ? () => {
      const current = this.store.get(entry.name)
      return !!current?.supply && current.request.delegationId === parent.delegationId && !!this.coordination?.needed(current)
    } : undefined
    return { authority, tools, needed }
  }
  /** Legacy callers still ask about one action and receive no other permissions. */
  authorizeOperation(input: OperationAuthority, observe?: (needed: () => boolean) => void) {
    const { authority, tools, needed } = this.operationGrant(input)
    if (!tools.includes(input.tool)) throw new Error('The original delegation no longer permits this operation')
    if (needed) observe?.(needed)
    return authority
  }
  /** Map the original local capability ceiling to actions before the supervisor intersects hops.
   * Supplemental work also depends on live help requests and must keep the per-action checks. */
  authorizeScope(input: OperationScope) {
    const grant = this.operationGrant(input)
    if (grant.needed) return { dynamic: true as const }
    return { ...grant.authority, tools: grant.tools }
  }
  /** A catalog reference is never a grant. Check the exact active edge and the retained producer registration again. */
  authorizePull(target: string, delegationId: string, selected: ArtifactReference | readonly ArtifactReference[],
    receivingTicketId?: string, receivingAssignmentId?: string): boolean {
    const row = this.findByDelegationId(delegationId, target)
    const ticket = row && this.current(row), grant = this.config.delegationTargets?.find(item => item.instanceId === target)
    if (!row || !ticket || !grant || this.frozen() || !row.submitAttempted || row.stopped || row.finished || row.handoff || row.replacement
      || ticket.decisionId !== row.request.parentDecisionId || !isPullTicket(this.store, ticket)
      || receivingTicketId && row.snapshot?.ticketId && row.snapshot.ticketId !== receivingTicketId
      || receivingAssignmentId && row.snapshot?.assignmentId && row.snapshot.assignmentId !== receivingAssignmentId
      || row.supply && (!this.coordination?.needed(row) || !this.engine.router.authorizeHelp(ticket, row.request.parentAssignmentId))
      || row.request.taskContext?.materialMode !== 'pull' || !row.request.tools.includes('read')
      || !this.targetTools(ticket, grant).includes('read')) return false
    // One live catalog per synchronous edge check. Supplemental replies keep their own recipient checks.
    const artifacts = 'version' in selected ? [selected] : selected
    const offered = new Set(row.request.taskContext.handoff?.map(artifactIdentity))
    let published: Set<string> | undefined
    return artifacts.length > 0 && artifacts.every(artifact => {
      const identity = artifactIdentity(artifact)
      if (offered.has(identity)) {
        published ??= new Set(this.handoffFor?.(ticket).map(artifactIdentity))
        if (published.has(identity)) return true
      }
      return !!this.coordination?.authorize(row, artifact, receivingTicketId, receivingAssignmentId)
    })
  }
  /** A private, read-only request from the authenticated direct recipient of an existing submit. */
  historyIndex(target: string, query: HistoryQuery) {
    const index = this.store.get(outboundHistory(query.delegationId))
    if (!index) return null
    const row = this.entriesFor(query.ticketId, query.assignmentId).find(({ row }) => row.request.targetInstanceId === target)?.row
    const ticket = row && this.current(row), grant = this.config.delegationTargets?.find(item => item.instanceId === target)
    if (!row || !ticket || !grant || this.frozen() || !row.submitAttempted || row.stopped || row.finished || row.handoff || row.replacement ||
        this.config.instanceId !== query.parent || row.request.delegationId !== query.delegationId || fingerprint(row.request) !== query.binding ||
        ticket.decisionId !== row.request.parentDecisionId || row.request.tools.some(tool => !this.targetTools(ticket, grant).includes(tool)))
      throw new Error('Delegation history no longer matches the authorized outbound binding')
    return historyPage(index, query)
  }
  stop(ticket: Ticket, assignment: Assignment): void {
    for (const { name, row } of bindingEntriesFor(this.store, ticket.id)) {
      if (row.request.parentAssignmentId !== assignment.id || row.finished) continue
      // Completion of this proxy's own verified report is not a new stop request.
      if (!row.supply && row.snapshot?.status === 'completed' && (assignment.report?.state === 'ready' || assignment.endedReason === 'continuedAfterReview'))
        row.finished = true
      else row.stopped = true
      this.saveBinding(name, row)
    }
  }
  owns(ticket: Ticket): boolean { return this.remote(ticket) }
  /** A result identity includes its actual producer and artifact references, never the child's completion word alone. */
  private evidence(snapshot: DelegationSnapshot): string {
    const draft = verifiedGithubDraftReceipt(snapshot), file = verifiedGithubDraftFileCheck(snapshot)
    return fingerprint([snapshot.delegationId, snapshot.childInstanceId, snapshot.ticketId, snapshot.assignmentId,
      snapshot.status, snapshot.summary, verifiedDelegationArtifacts(snapshot), ...draft ? [draft] : [], ...file ? [file] : [],
      ...snapshot.admissionFence ? [snapshot.admissionFence] : [], ...snapshot.launchFailure ? [snapshot.launchFailure] : [],
      ...snapshot.researchVerification ? [snapshot.researchVerification] : [], ...snapshot.help ? [snapshot.help] : [],
      ...snapshot.designApproval ? [snapshot.designApproval] : []])
  }
  private combinedEvidence(entries: readonly { row: Binding }[]): string | undefined {
    if (!entries.length || entries.some(item => !item.row.snapshot)) return undefined
    if (entries.length === 1 && !entries[0]!.row.parallelTarget) return this.evidence(entries[0]!.row.snapshot!)
    return fingerprint(entries.map(item => this.evidence(item.row.snapshot!)))
  }
  /** Only an applied submission with its original failed evidence can authorize a review relay. */
  ownsFailedReview(ticket: Ticket, assignment: Assignment, review: { id: string; evidenceRef: string }): boolean {
    return this.matchesReviewedBindings(ticket, assignment, review, 'failed')
  }
  private matchesReviewedBindings(ticket: Ticket, assignment: Assignment, review: { id: string; evidenceRef: string },
    outcome: 'completed' | 'failed', polling = false): boolean {
    const targets = this.targets(ticket, assignment)
    if (!this.helpReady(ticket, assignment) || !targets.length || new Set(targets).size !== targets.length) return false
    const entries = this.entriesFor(ticket.id, assignment.id)
    if (entries.length !== targets.length) return false
    let failed = false, answered = false
    try {
      for (const [index, { row }] of entries.entries()) {
        const { request, snapshot } = row
        if (!row.accepted || row.stopped || row.error || row.replacement || (row.finished || row.handoff) && !supersededStop(row)
          || row.reviewId !== review.id || request.operation !== 'submit' || request.targetInstanceId !== targets[index]
          || request.parentTicketId !== ticket.id || request.parentAssignmentId !== assignment.id || request.parentDecisionId !== ticket.decisionId
          || !snapshot?.ticketId || !snapshot.assignmentId || snapshot.question || snapshot.admissionFence || snapshot.awaitingWorker?.length
          || disputedReviewInput(row)
          || (polling ? !terminalForPolling(row, snapshot) : !['completed', 'failed'].includes(snapshot.status))
          || Object.values(row.commands).some(command => !command.settled || command.rejected) || unconsumedAnswer(row, ticket)) return false
        if (polling) {
          if (row.supply || row.retryAt !== undefined || row.failures || snapshot.departmentWaits?.length
            || pendingHelp(row, snapshot) || Object.values(snapshot.receipts).includes('pending')) return false
          // The question mapping survives a delivered answer. Only a matching receipt can retire it for polling.
          if (row.question) {
            if (!answeredQuestion(row, snapshot)) return false
            answered = true
          }
        } else if (row.question) return false
        this.verify(row, snapshot)
        if (snapshot.status === 'failed' || snapshot.status === 'stopped') failed = true
      }
      // Older combined reviews inherited the question's blocked state, even
      // after clearing its attention. Never relax an unrelated parent block.
      if (polling && assignment.report?.state === 'blocked' && (targets.length < 2 || !answered)) return false
      return failed === (outcome === 'failed') && this.combinedEvidence(entries) === review.evidenceRef
    } catch { return false }
  }
  /** Broadcast only to open siblings. If everyone has already ended, retain
   * the normal refusal path rather than silently consuming the parent's input. */
  private skipAppend(row: Binding, ticket: Ticket, snapshot: DelegationSnapshot, inputId: string): boolean {
    if (!closedForAppend(row, snapshot)) return false
    const targets = latestAssignment(ticket)?.executionTargets
    if (!targets || targets.length < 2 || !targets.includes(row.request.targetInstanceId)) return false
    const peers = this.entriesFor(ticket.id, row.request.parentAssignmentId)
    return peers.length === targets.length && peers.some(({ row: peer }) => {
      if (peer.parallelTarget === row.parallelTarget || peer.stopped || peer.finished || peer.replacement
        || peer.request.parentDecisionId !== ticket.decisionId || peer.parallelTarget !== peer.request.targetInstanceId) return false
      const snap = peer.snapshot
      if (!snap || !terminalForPolling(peer, snap)) return true
      const id = key(peer.request.delegationId, 'input', inputId)
      return peer.commands[id]?.request.operation === 'append' && consumed(snap, id)
    })
  }
  /** A mapped answer wakes only the receiving branch. A broadcast append
   * wakes every open branch without querying a verified closed sibling. */
  private passiveInputs(row: Binding, ticket: Ticket): boolean {
    const attention = ticket.attention
    if (attention) {
      const assignment = latestAssignment(ticket)!
      if (!row.parallelTarget || assignment.id !== row.request.parentAssignmentId || assignment.report?.state !== 'blocked') return false
      const owners = this.entriesFor(ticket.id, assignment.id).filter(({ row }) => row.question?.parentId === attention.id)
      const owner = owners[0], sibling = owner?.row, question = openQuestion(sibling?.snapshot)
      if (owners.length !== 1 || !owner || !sibling?.parallelTarget || sibling.parallelTarget === row.parallelTarget
        || owner.name !== this.rowKey(sibling) || sibling.parallelTarget !== sibling.request.targetInstanceId
        || sibling.request.parentDecisionId !== ticket.decisionId || sibling.stopped || sibling.finished
        || sibling.replacement || sibling.handoff || !question || sibling.question?.childId !== question.id
        || question.text !== attention.question) return false
    }
    let skippedAppend = false
    for (const id of ticket.undelivered) {
      const input = ticket.inputs.find(item => item.id === id)
      if (input?.kind !== 'trigger') return false
      if (ticket.origin.triggerIds.includes(input.triggerId) || attention?.answeredBy?.triggerId === input.triggerId) continue
      if (!row.parallelTarget || !row.snapshot || this.store.triggers.get(input.triggerId)?.dispatch?.operation !== 'append'
        || !this.skipAppend(row, ticket, row.snapshot, id)) return false
      skippedAppend = true
    }
    // A sibling's refusal or an older review cannot give the closed child
    // somewhere to deliver this append. The parent still owns the failure.
    return skippedAppend || !ticket.delivery && !currentReview(latestAssignment(ticket)!)
  }
  private passive(row: Binding, ticket: Ticket, snapshot: DelegationSnapshot): boolean {
    const { request } = row
    return !row.supply && !row.stopped && !row.replacement && (!row.finished && !row.handoff || supersededStop(row))
      && !disputedReviewInput(row)
      && row.error === undefined && row.retryAt === undefined && !row.failures
      && request.operation === 'submit' && request.parentTicketId === ticket.id && request.parentDecisionId === ticket.decisionId
      && !ticket.cancellation && this.passiveInputs(row, ticket)
      && !snapshot.question && !snapshot.admissionFence && !snapshot.launchFailure && !snapshot.awaitingWorker?.length
      && !snapshot.departmentWaits?.length && !pendingHelp(row, snapshot) && !snapshot.help?.requests.some(item => item.status === 'open')
      && (!row.question || answeredQuestion(row, snapshot))
      && !Object.values(row.commands).some(command => !command.settled || command.rejected
        && !(directTerminalConflict(command, snapshot) && command.inputId
          && ticket.undelivered.includes(command.inputId) && this.skipAppend(row, ticket, snapshot, command.inputId)))
      && !unconsumedAnswer(row, ticket)
      && !Object.entries(snapshot.receipts).some(([id, receipt]) => receipt === 'pending'
        && !(snapshot.status === 'pending' && id === request.commandId))
  }
  /** A result can wait locally without relinquishing ownership of the producer. */
  private canWaitForParallelSiblings(row: Binding, ticket: Ticket): boolean {
    const { request, snapshot, parallelTarget } = row
    const assignment = latestAssignment(ticket), targets = assignment?.executionTargets
    if (!parallelTarget || !assignment || assignment.id !== request.parentAssignmentId || assignment.state !== 'running'
      || !targets || targets.length < 2 || new Set(targets).size !== targets.length
      || !targets.includes(parallelTarget) || parallelTarget !== request.targetInstanceId
      || row.accepted !== true || !snapshot?.ticketId || !snapshot.assignmentId || snapshot.receipts?.[request.commandId] !== 'applied'
      || !terminalForPolling(row, snapshot)) return false
    try {
      if (!this.passive(row, ticket, snapshot) || (snapshot.status !== 'stopped' && !snapshot.summary?.trim())) return false
      this.verify(row, snapshot)
      return true
    } catch { return false }
  }
  /** A durable offer waits locally. It is neither acceptance nor proof of native cleanup. */
  private waitingForReview(row: Binding, ticket: Ticket): boolean {
    if (!row.reviewId || row.supply || row.stopped || row.handoff && !supersededStop(row) || row.replacement || row.error
      || ticket.cancellation || ticket.delivery || ticket.attention || ticket.undelivered.length) return false
    const assignment = latestAssignment(ticket)!, review = currentReview(assignment), report = assignment.report
    if (assignment.state !== 'running' || !review || review.id !== row.reviewId || review.decision
      || !report) return false
    return this.matchesReviewedBindings(ticket, assignment, review, report.state === 'failed' ? 'failed' : 'completed', true)
      && this.engine.router.matchesReview(ticket, assignment, review)
  }
  /** A producer query or a new note can temporarily invalidate the decision context. Until
   * the review is refreshed its exact evidence still belongs to the producer, even after a restart. */
  recovering(ticket: Ticket): boolean {
    const assignment = latestAssignment(ticket), report = assignment?.report
    if (!assignment || !report || !this.remote(ticket, assignment)) return false
    const review = currentReview(assignment)
    return this.entriesFor(ticket.id, assignment.id).some(({ row }) =>
      !row.stopped && !row.replacement && row.request.parentDecisionId === ticket.decisionId && row.request.parentAssignmentId === assignment.id
      && (row.handoff?.stopping || review && reviewRecovering(review) && row.reviewId === review.id
        || !!row.error && row.retryAt !== undefined && report.summary === TRANSPORT_UNAVAILABLE))
  }
  retryNeedsDecision(ticket: Ticket, operationId: string): boolean {
    const assignment = latestAssignment(ticket)
    return !!assignment && this.entriesFor(ticket.id, assignment.id).some(({ row }) =>
      row.request.parentDecisionId === ticket.decisionId && row.replacement?.operationId === operationId && row.replacement.needsDecision)
  }
  /** Included in the Core review CAS so changed evidence, transport uncertainty or narrowed capabilities invalidate it. */
  reviewContext(ticket: Ticket, assignment: Assignment, tools: readonly string[] = reviewGrantSet(this.toolsFor?.(ticket) ?? this.config.workerTools)): unknown {
    const targets = assignmentTargets(assignment, () => this.selected(ticket.origin.triggerId))
    if (targets.length > 1) {
      const entries = this.entriesFor(ticket.id, assignment.id)
      const authority = { targets, tools,
        ...(entries.length ? { result: this.combinedEvidence(entries), stopped: entries.some(e => e.row.stopped) } : {}) }
      return withReviewTransport(authority, { error: entries.find(e => e.row.error)?.row.error,
        ...(entries[0]?.row.handoff?.recoveryGeneration ? { recoveryGeneration: entries[0].row.handoff.recoveryGeneration } : {}) })
    }
    const target = targets[0], row = this.store.get(this.name(ticket.id, assignment.id))
    const authority = { target, tools,
      ...(row && { result: row.snapshot && this.evidence(row.snapshot), stopped: row.stopped }) }
    return withReviewTransport(authority, { error: row?.error,
      ...(row?.handoff?.recoveryGeneration ? { recoveryGeneration: row.handoff.recoveryGeneration } : {}) })
  }
  /** Query and drain only an existing producer binding; the caller persists proof and decides whether its intent is still current. */
  async confirmStopped(ticketId: string, assignmentId: string, operationId: string, beforeStop?: (query: DelegationSnapshot) => void, parallelTarget?: string): Promise<{
    query: DelegationSnapshot; stopped: DelegationSnapshot; current: boolean
  }> {
    const name = this.name(ticketId, assignmentId, parallelTarget), initial = this.store.get(name)
    if (!initial || !this.send) throw new Error('The original child binding or transport is unavailable')
    const reload = () => {
      const row = this.store.get(name)
      if (!row || fingerprint(row.request) !== fingerprint(initial.request)) throw new Error('The original child binding changed during cleanup')
      return row
    }
    const query = await this.send({ ...initial.request, operation: 'query', commandId: key(initial.request.delegationId, operationId, 'query'), text: undefined })
    let row = reload(); this.verify(row, query)
    if (!row.replacement?.followupInputId && this.missingBeforeSubmit(row, query)) return { query, stopped: this.stoppedSnapshot(row, query), current: !!this.current(row) && !row.stopped }
    // Cancellation supersedes a continuation's result checks, but still drains only this fixed producer.
    if (this.current(row) && !row.stopped) beforeStop?.(query)
    row = reload()
    const stopped = await this.send({ ...row.request, operation: 'stop', commandId: key(initial.request.delegationId, operationId, 'stop'),
      text: row.replacement?.explicitReason && operationId === key('retry', row.replacement.operationId)
        ? 'The owning organization is stopping this exact delegated assignment for an explicit retry. Confirm that all of its native execution has drained.'
        : 'The owning organization is stopping this exact delegated assignment. Confirm that all of its native execution has drained.' })
    row = reload(); this.verify(row, stopped, 'stop')
    return { query, stopped: this.stoppedSnapshot(row, stopped), current: !!this.current(row) && !row.stopped }
  }
  /** Record the user's retry atomically with its Core admission, before polling can deliver more inputs to this producer. */
  requestRetry(ticket: Ticket, assignment: Assignment, operationId: string): void {
    if (!this.remote(ticket, assignment)) return
    const entries = this.entriesFor(ticket.id, assignment.id)
    if (!entries.length || entries.some(e => e.row.request.parentDecisionId !== ticket.decisionId)) throw new Error('The original retry producer binding is unavailable')
    for (const { name, row } of bindingEntriesFor(this.store, ticket.id)) {
      if (row.supply && row.request.parentAssignmentId === assignment.id && !row.finished)
        this.saveBinding(name, { ...row, stopped: true, retryAt: undefined })
    }
    for (const { name, row } of entries) {
      if (row.replacement && row.replacement.operationId !== operationId) throw new Error('The original assignment already has another retry intent')
      // A contradictory read-back requires a fresh explicit decision before cleanup may stop a live producer.
      // A pre-upgrade retry may already have sent its immutable stop command. Keep its original bytes on recovery.
      const replacement = row.replacement?.operationId === operationId ? row.replacement : undefined
      this.saveBinding(name, { ...row, replacement: replacement?.needsDecision
        ? { operationId, ...(replacement.explicitReason && { explicitReason: true }) } : replacement ?? { operationId, explicitReason: true } })
    }
  }
  retryReady(ticket: Ticket, assignment: Assignment, operationId: string): boolean {
    const entries = this.entriesFor(ticket.id, assignment.id)
    if (!entries.length || bindingsFor(this.store, ticket.id).some(row => row.supply && row.request.parentAssignmentId === assignment.id
      && !row.snapshot?.executionStopped)) return false
    for (const { row } of entries) {
      if (row.replacement?.operationId !== operationId || !row.replacement.stopped?.executionStopped || !this.current(row) || row.stopped) return false
      this.verify(row, row.replacement.stopped); this.stoppedSnapshot(row, row.replacement.stopped)
    }
    return true
  }
  /** A retry may discover newer results; retain their actual registered versions while confirming the exact old executor stopped. */
  async prepareRetry(ticketId: string, assignmentId: string, operationId: string): Promise<boolean> {
    const entries = this.entriesFor(ticketId, assignmentId)
    if (!entries.length || entries.some(e => e.row.replacement?.operationId !== operationId)) throw new Error('No explicit retry is bound to the original producer')
    if (entries.some(e => e.row.replacement?.needsDecision)) throw new Later('Awaiting an explicit retry of the changed child execution')
    for (const { row, name } of bindingEntriesFor(this.store, ticketId)) {
      if (!row.supply || row.request.parentAssignmentId !== assignmentId || row.snapshot?.executionStopped) continue
      await this.pollBinding(name)
      if (!this.store.get(name)?.snapshot?.executionStopped) throw new Later('Waiting for the help producer to stop')
    }
    const cleanupId = key('retry', operationId)
    let allCurrent = true
    for (const { name, row: before } of entries) {
      const { stopped, current } = await this.confirmStopped(ticketId, assignmentId, cleanupId, query => {
        if (!before.replacement?.followupInputId || admissionRejected(query, before.request.commandId)) return
        const stopId = key(before.request.delegationId, cleanupId, 'stop')
        if (query.status === 'stopped' && !query.ticketId && query.receipts[stopId] === 'applied') return
        const retained = this.store.get(name)!
        this.store.atomic(() => {
          this.store.setIfChanged(name, { ...retained, replacement: { ...before.replacement!, needsDecision: true } })
          this.engine.deliveryFailed(ticketId, assignmentId, 'The child admission outcome changed. Inspect the original execution before retrying.')
        })
        throw new Later('Child admission failure is no longer confirmed')
      }, before.parallelTarget)
      const row = this.store.get(name)!
      this.saveBinding(name, { ...row, finished: true, snapshot: stopped,
        replacement: { operationId, stopped, ...(before.replacement?.explicitReason && { explicitReason: true }) }, error: undefined, retryAt: undefined })
      if (!current) allCurrent = false
    }
    return allCurrent
  }
  /** Query the exact producer before stopping it. Lost acknowledgements can retry only this binding, never create another Worker. */
  prepareReview(ticketId: string, assignmentId: string, reviewId: string): Promise<void> {
    return this.prepare(ticketId, assignmentId, reviewId, false)
  }
  private prepare(ticketId: string, assignmentId: string, reviewId: string, recovering: boolean): Promise<void> {
    const name = this.name(ticketId, assignmentId), active = this.preparing.get(name)
    if (active) return active
    // A query started before the handoff can return even after its intent was retired.
    for (const poll of this.parallelPolls) if (poll.group === name) this.parallelPolls.delete(poll)
    const pending = this.prepareBoundReview(ticketId, assignmentId, reviewId, recovering).finally(() => {
      if (this.preparing.get(name) === pending) this.preparing.delete(name)
    })
    this.preparing.set(name, pending)
    return pending
  }
  private async prepareBoundReview(ticketId: string, assignmentId: string, reviewId: string, recovering: boolean): Promise<void> {
    const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
    // Later inputs can refresh the review CAS while IPC is interrupted. The old saved result still owns this cleanup intent.
    const review = recovering ? assignment?.resultReviews?.find(item => item.id === reviewId) : assignment?.resultReviews?.at(-1)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || review?.id !== reviewId || review.decision) throw new Error('Result review is no longer current')
    if (!this.remote(ticket, assignment)) return
    if (!this.helpReady(ticket, assignment)) throw new Error('Outstanding help or producer cleanup must be reconciled before handoff')
    const entries = this.entriesFor(ticketId, assignmentId)
    if (!entries.length || !this.send || entries.some(e => !e.row.snapshot)) throw new Error('The original child binding or result is unavailable')
    for (const { row } of entries) this.verify(row, row.snapshot!, 'review')
    const evidenceRef = review.evidenceRef, changed = this.combinedEvidence(entries) !== evidenceRef
    // A legacy owner could poll a sibling after the first stop lost its acknowledgement.
    // Finish only that already-issued stop. No new producer can be stopped for the stale review.
    if (changed && !recovering) throw new Error('The result evidence changed; read the current review')
    for (const { name } of entries) {
      const initial = this.store.get(name)!
      if (!this.current(initial) || initial.stopped || initial.replacement) throw new Error('The original assignment changed during handoff')
      if (changed && (!initial.handoff?.stopping || !initial.handoff.stopAttempted || initial.handoff.reviewId !== reviewId)) continue
      if (initial.handoff?.stopped?.executionStopped && !initial.handoff.superseded && !disputedReviewInput(initial)
        && initial.handoff.reviewId === reviewId && initial.handoff.evidenceRef === evidenceRef) continue
      const singleEvidence = this.evidence(initial.snapshot!)
      const prior = initial.handoff?.evidenceRef === evidenceRef || supersededStop(initial) ? initial.handoff : undefined
      this.saveBinding(name, { ...initial, handoff: { ...prior, reviewId, evidenceRef, stopping: true,
        superseded: undefined, stopped: undefined, error: undefined } })
      try {
        const { query, stopped, current } = await this.confirmStopped(ticketId, assignmentId, key('handoff', reviewId), query => {
          this.verify(initial, query, 'review')
          const retryStopped = prior?.stopAttempted && query.status === 'stopped'
            && fingerprint([query.help]) === fingerprint([initial.snapshot?.help])
            && fingerprint(verifiedDelegationArtifacts(query)) === fingerprint(verifiedDelegationArtifacts(initial.snapshot!))
          if (this.evidence(query) !== singleEvidence && !retryStopped) {
            this.changedHandoff(name, query)
            throw new Error('The producer result changed during verification; read the current review before reassigning')
          }
          for (const artifact of verifiedDelegationArtifacts(query)) {
            if (!artifact.version || !artifact.assignmentId) throw new Error('Historical result has no verified immutable version for handoff')
            ArtifactReferenceSchema.parse({ instanceId: artifact.instanceId, ticketId: artifact.ticketId, assignmentId: artifact.assignmentId, version: artifact.version })
          }
          const beforeStop = this.store.get(name)!
          this.store.setIfChanged(name, { ...beforeStop, handoff: { ...beforeStop.handoff!, queried: query, stopAttempted: true } })
        }, initial.parallelTarget)
        const row = this.store.get(name)!
        // Cleanup alone can drain requeued work. Using this stop for a review
        // also requires the producer to confirm every previously delivered input.
        if (current) verifyInputReceipts(row, stopped)
        if (fingerprint([query.help]) !== fingerprint([stopped.help])) {
          this.changedHandoff(name, stopped)
          throw new Error('The final help checkpoint changed during cleanup. Review the updated evidence.')
        }
        // Cleanup may change the status/summary; the registered artifact versions must stay identical.
        if (fingerprint(verifiedDelegationArtifacts(stopped)) !== fingerprint(verifiedDelegationArtifacts(query))) throw new Error('Producer artifacts changed while stopping; inspect the current versions before handoff')
        this.saveBinding(name, { ...row, finished: true, error: undefined, retryAt: undefined, failures: undefined, snapshot: { ...row.snapshot!, executionStopped: true },
          handoff: { ...row.handoff!, reviewId, evidenceRef, stopping: false, stopped, error: undefined, retryAt: undefined } })
        if (!current) throw new Error('The original assignment was cancelled or replaced during handoff cleanup')
      } catch (error) {
        const row = this.store.get(name)!
        if (row.handoff && this.current(row) && !row.stopped) this.failedHandoff(name, error)
        throw error
      }
    }
  }
  private changedHandoff(name: BindingKey, snapshot: DelegationSnapshot): void {
    this.store.atomic(() => {
      const row = this.store.get(name)!
      delete row.handoff
      delete row.finished
      this.apply(row, snapshot)
      this.saveBinding(name, row)
    })
  }
  // The remote owner can reject a poll before the local stop notification arrives.
  private isLifecycleStopping(error?: unknown): boolean {
    return this.config.lifecycleStopping?.() === true || isLifecycleStopError(error)
  }
  private failedHandoff(name: ReturnType<DelegationExecutor['name']>, error: unknown): void {
    if (this.isLifecycleStopping(error)) return
    const row = this.store.get(name)!, handoff = row.handoff
    if (!handoff || row.stopped || !this.current(row)) return
    const failures = (handoff.failures ?? 0) + 1
    this.store.setIfChanged(name, { ...row, handoff: { ...handoff, error: String(error), failures,
      retryAt: Date.now() + Math.min(30000, 500 * 2 ** Math.min(failures - 1, 6)) } })
  }
  /** A stopped producer's result must survive the stop projection. Repair only
   * the disputed receipts, from a fresh response for the exact same binding. */
  private async refreshHandoffReceipts(name: BindingKey, row: Binding): Promise<void> {
    const { request, handoff } = row
    const refreshStop = handoff?.stopped && disputedInput(row, handoff.stopped)
    const check = (response: DelegationSnapshot) => {
      this.verify(row, response, 'review')
      if (response.assignmentId !== row.snapshot!.assignmentId) throw new Error('Child assignment changed during receipt verification')
      if (refreshStop && fingerprint([response.help, verifiedDelegationArtifacts(response)]) !==
          fingerprint([row.snapshot!.help, verifiedDelegationArtifacts(row.snapshot!)]))
        throw new Error('The producer checkpoint changed during receipt verification')
    }
    let snapshot: DelegationSnapshot
    if (refreshStop) {
      // An older owner may have committed a contradictory stop. Reissue only
      // that exact cleanup operation, even if the group has since moved on.
      const confirmed = await this.confirmStopped(request.parentTicketId, request.parentAssignmentId, key('handoff', handoff.reviewId),
        query => {
          check(query)
          if (query.status !== 'stopped' && this.evidence(query) !== this.evidence(row.snapshot!))
            throw new Error('The producer result changed during receipt verification')
        }, row.parallelTarget)
      if (!confirmed.current) return
      snapshot = confirmed.stopped
    } else {
      snapshot = await this.send!({ ...request, operation: 'query', commandId: key(request.delegationId, 'query'), text: undefined })
    }
    check(snapshot)
    this.store.atomic(() => {
      const latest = this.store.get(name)
      if (!latest || fingerprint(latest) !== fingerprint(row) || !this.current(latest)) return
      const saved = latest.snapshot!
      for (const [id] of deliveredInputs(latest, saved)) {
        saved.receipts[id] = snapshot.receipts[id]!
        if (saved.awaitingWorker?.includes(id)) saved.awaitingWorker = saved.awaitingWorker.filter(item => item !== id)
      }
      this.verify(latest, saved, 'review')
      if (latest.handoff) {
        if (refreshStop) latest.handoff.stopped = snapshot
        delete latest.handoff.error; delete latest.handoff.retryAt; delete latest.handoff.failures
      }
      this.store.setIfChanged(name, latest)
    })
  }
  private async recoverHandoff(name: ReturnType<DelegationExecutor['name']>): Promise<void> {
    let row = this.store.get(name)!
    const groupKey = this.name(row.request.parentTicketId, row.request.parentAssignmentId)
    if (this.preparing.has(groupKey) || !row.handoff) return
    // The first persisted member may already be stopped. The crash can be
    // between members, before the next one even acquired a handoff record.
    const group = this.entriesFor(row.request.parentTicketId, row.request.parentAssignmentId)
    if (group.some(e => e.row.stopped || e.row.replacement)) return
    if (group.some(e => (e.row.handoff?.retryAt ?? 0) > Date.now())) return
    const disputed = group.find(e => e.row.snapshot && disputedReviewInput(e.row))
    if (disputed) return this.refreshHandoffReceipts(disputed.name, disputed.row)
    if (row.handoff.superseded) return
    const pending = group.find(e => e.row.handoff?.stopping)?.row.handoff
    if (row.parallelTarget && group.every(e => e.row.snapshot) && this.combinedEvidence(group) !== row.handoff.evidenceRef) {
      if (pending?.stopAttempted) await this.prepare(row.request.parentTicketId, row.request.parentAssignmentId, pending.reviewId, true)
      this.store.atomic(() => {
        const ticket = this.current(row)
        if (!ticket) return
        const fresh = this.entriesFor(ticket.id, row.request.parentAssignmentId)
        if (fresh.some(e => e.row.stopped || e.row.replacement) || this.combinedEvidence(fresh) === row.handoff!.evidenceRef) return
        for (const entry of fresh) {
          const intent = entry.row.handoff
          if (intent?.stopping && !intent.stopAttempted && intent.evidenceRef === row.handoff!.evidenceRef) {
            delete entry.row.handoff
            this.store.setIfChanged(entry.name, entry.row)
          }
        }
        this.reconcileParallel(ticket, row.request.parentAssignmentId, fresh)
      })
      return
    }
    if (pending || group.some(e => e.row.handoff?.superseded || !e.row.handoff?.stopped?.executionStopped)) {
      await this.prepare(row.request.parentTicketId, row.request.parentAssignmentId, pending?.reviewId ?? row.handoff.reviewId, true)
    }
    const entries = this.entriesFor(row.request.parentTicketId, row.request.parentAssignmentId)
    row = this.store.get(name)!
    if (!this.current(row) || !entries.length || entries.some(e => e.row.stopped || !e.row.handoff?.stopped?.executionStopped || !e.row.snapshot)) return
    if (!this.recovered.has(groupKey)) await this.prepareRecovery?.()
    this.store.atomic(() => {
      const announce = !this.recovered.has(groupKey)
      const freshEntries = this.entriesFor(row.request.parentTicketId, row.request.parentAssignmentId)
      const first = freshEntries[0]?.row
      const ticket = first && this.current(first), handoff = first?.handoff
      if (!ticket || !handoff || freshEntries.some(e => e.row.stopped || !e.row.handoff?.stopped?.executionStopped || e.row.handoff.superseded
        || e.row.handoff.stopping || e.row.handoff.evidenceRef !== handoff.evidenceRef || !e.row.snapshot)
        || this.combinedEvidence(freshEntries) !== handoff.evidenceRef) return
      for (const { row } of freshEntries) {
        this.verify(row, row.snapshot!, 'review')
        this.verify(row, row.handoff!.stopped!, 'review')
      }
      const assignment = latestAssignment(ticket)!, original = assignment.resultReviews?.find(review => review.evidenceRef === handoff.evidenceRef)
      if (!original || assignment.resultReviews?.at(-1)?.decision) return
      // An unchanged review awaiting a person's release decision has already reached its destination.
      // Reissuing the relay would replace the review and discard the verification that decision needs.
      const latest = assignment.resultReviews?.at(-1)
      if (latest?.verification && latest.evidenceRef === handoff.evidenceRef
        && freshEntries.every(({ row }) => row.reviewId === latest.id && row.handoff?.reviewId === latest.id)
        && this.engine.pendingReview(ticket)?.id === latest.id && evaluateStage(ticket)?.status === 'verified_waiting_user_confirm') {
        if (announce) this.store.afterCommit(() => this.recovered.add(groupKey))
        return
      }
      // A fresh CAS also creates a fresh durable main-Session relay after an earlier relay was already consumed before the crash.
      for (const item of freshEntries) {
        if (announce) item.row.handoff!.recoveryGeneration = (item.row.handoff!.recoveryGeneration ?? 0) + 1
        delete item.row.handoff!.error; delete item.row.handoff!.retryAt
        this.store.setIfChanged(item.name, item.row)
      }
      const review = this.stageReview(ticket, assignment.id, handoff.evidenceRef, original.summary)
      for (const item of freshEntries) {
        item.row.reviewId = review.id; item.row.handoff!.reviewId = review.id; this.store.setIfChanged(item.name, item.row)
      }
      if (announce) this.store.afterCommit(() => this.recovered.add(groupKey))
    })
  }
  verifyResearchCompletion(ticket: Ticket, assignment: Assignment, trigger: Trigger | undefined): void {
    const research = (text: string | undefined) => text?.startsWith('[RSI-RESEARCH/') && text.includes('[RSI-SOURCE/')
    if (trigger && !research(trigger.text)) return
    const entries = this.entriesFor(ticket.id, assignment.id)
    if (!trigger && !entries.some(({ row }) => research(row.request.taskContext?.source.text))) return
    const targets = this.targets(ticket, assignment)
    if (!trigger || trigger.id !== ticket.origin.triggerId || !entries.length || entries.length !== targets.length)
      throw new Error('Missing current research assignment')
    for (const [index, { row }] of entries.entries()) {
      const { request, snapshot } = row
      if (!snapshot || row.stopped || row.error || snapshot.status !== 'completed' || snapshot.question ||
        request.parentDecisionId !== ticket.decisionId || request.targetInstanceId !== targets[index] ||
        request.taskContext?.source.text !== trigger.text || request.taskContext.source.triggerId !== trigger.id ||
        request.parentAssignmentId !== assignment.id || request.parentTicketId !== ticket.id)
        throw new Error('Missing current research assignment')
      this.verify(row, snapshot, 'review')
    }
    // Only the authorized producer can supply the receipt, regardless of sibling order.
    const producer = entries.find(({ row }) => row.request.targetInstanceId === 'development')
    verifyResearchReceipt(trigger.text, producer?.row.snapshot)
  }
  /** A continuation can send just one member of a former group back for another check.
   * The original assignment still identifies the member, even across restarts. */
  private parallelMember(ticket: Ticket, target: string): boolean {
    return ticket.assignments.some(item => item.executionTargets && item.executionTargets.length > 1 && item.executionTargets.includes(target))
  }
  /** A new note invalidates a pending review, never the sibling's completion. Only a reviewed
   * continuation can justify repeating that work. Explicit human retries keep their own path. */
  checkRouterRetry(ticket: Ticket): void {
    if (this.targets(ticket).some(target => this.parallelMember(ticket, target)) && this.results(ticket.id).some(item => item.status === 'completed'))
      throw new Error('A parallel target already completed. Use orchestrator_result_review on the current review to assign only outstanding checks or justify rework.')
  }
  /** Check before stopping any producer and again in the decision transaction. An intervening
   * assignment to another department does not erase a sibling's verified completion. */
  requireRework(ticket: Ticket, targets: readonly string[], rework: readonly ResultRework[] = []): void {
    const remaining = new Set(targets), reasons = new Map(rework.map(item => [item.instanceId, item]))
    const completed = new Map<string, { evidenceRef: string; read: string }>()
    if (reasons.size !== rework.length) throw new Error('Specify only one rework reason per target')
    for (const assignment of ticket.assignments.toReversed()) {
      if (!remaining.size) break
      const review = assignment.resultReviews?.at(-1)
      if (!review || assignment !== latestAssignment(ticket) && assignment.endedReason !== 'continuedAfterReview') continue
      if (assignment.executionTargets && !assignment.executionTargets.some(id => remaining.has(id))) continue
      if (!assignment.executionTargets && assignment.executionTarget && !remaining.has(assignment.executionTarget)) continue
      const { parallel_producers, rework_producer } = this.reviewProducers(ticket, assignment, review)
      // The latest verified result supersedes older evidence, including when a
      // new check failed and the same department still has work left to do.
      for (const producer of parallel_producers ?? (rework_producer ? [rework_producer] : [])) {
        if (remaining.delete(producer.instanceId) && producer.status === 'completed') completed.set(producer.instanceId, producer)
      }
    }
    // Explain refusals in the order requested, independent of which sibling last worked alone.
    for (const target of targets) {
      const producer = completed.get(target)
      if (!producer) continue
      const reason = reasons.get(target)
      if (!reason || reason.evidenceRef !== producer.evidenceRef || !REWORK_REASONS.includes(reason.reason) || !reason.detail.trim())
        throw new Error(`${target} already completed this task. Read ${producer.read} (evidenceRef ${producer.evidenceRef}). Only repeat with an explicit rework reason for a changed version, failed check or unmet requirement.`)
      reasons.delete(target)
    }
    if (reasons.size) throw new Error('Rework must reference the latest completed reports for the selected parallel targets')
  }
  authorizeReview(ticket: Ticket, assignment: Assignment, decision: ResultReviewDecision): void {
    if (decision.kind === 'accept') verifyProducerConstraints(this.config, ticket, assignment, () => this.businessProducers(ticket))
    const ceiling = this.toolsFor?.(ticket) ?? this.config.workerTools
    if (!ceiling.length) throw new Error('The original task has no remaining execution capability')
    if (this.remote(ticket, assignment)) {
      if (!this.helpReady(ticket, assignment, decision.kind === 'accept')) throw new Error('Unresolved Worker help or producer cleanup')
      const expectedCount = this.targets(ticket, assignment).length
      const entries = this.entriesFor(ticket.id, assignment.id)
      if (entries.length !== expectedCount || entries.some(e => e.row.stopped || e.row.error || e.row.request.parentDecisionId !== ticket.decisionId || !e.row.snapshot)) {
        throw new Error('The child result no longer has an available current binding')
      }
      for (const { row } of entries) {
        this.verify(row, row.snapshot!, 'review')
        if (row.handoff?.stopped) this.verify(row, row.handoff.stopped, 'review')
        // failedHandoff preserves the old result. A retry clears its error
        // before IPC, so the in-flight intent must also fence direct acceptance.
        if (decision.kind === 'accept' && (row.handoff?.stopping || row.handoff?.error))
          throw new Error('The child handoff must be verified before accepting this result')
        if (decision.kind === 'accept' && (row.snapshot!.status !== 'completed' || row.snapshot!.question)) {
          throw new Error('The child did not complete the task; arrange remaining work or ask the user through the parent conversation')
        }
        if (decision.kind === 'accept' && (!row.accepted || !row.snapshot!.ticketId || row.snapshot!.awaitingWorker?.length
          || Object.values(row.commands).some(command => !command.settled || command.rejected) || unconsumedAnswer(row, ticket)))
          throw new Error('Unconsumed task inputs prevent completion; arrange the remaining work')
        if (decision.kind === 'continue') {
          const review = assignment.resultReviews?.at(-1), handoff = row.handoff
          if (!review || !handoff?.stopped?.executionStopped || handoff.stopping || handoff.superseded || handoff.error
            || handoff.reviewId !== review.id || handoff.evidenceRef !== review.evidenceRef) {
            throw new Error('The original child execution has not been verified stopped for this result')
          }
        }
      }
    }
    if (decision.kind !== 'continue') return
    const nextTargets = decision.targetInstanceIds?.length
      ? decision.targetInstanceIds
      : (decision.targetInstanceId ? [decision.targetInstanceId] : [])
    this.requireRework(ticket, nextTargets, decision.rework)
    if (new Set(nextTargets).size !== nextTargets.length) throw new Error('Parallel continuation targets must be distinct child instances')
    for (const targetId of nextTargets) {
      const target = this.config.delegationTargets?.find(item => item.instanceId === targetId)
      if (!this.send || !target || !this.ready(target.instanceId)) throw new Error('The selected child is not ready for remaining work')
      if (ticket.mandate.basis.via === 'delegation' && !this.incoming?.forward(ticket, assignment))
        throw new Error('The original parent binding is unavailable for remaining work')
      if (!this.targetTools(ticket, target).length) throw new Error('Remaining work has no common authorized capability')
    }
    // ResultReviews saves this very object before continuing. Preserve its assignment and
    // review identities, but use the coordinator's committed help and input read receipts.
    if (this.coordination) {
      this.coordination.retireInactive(ticket)
      const current = this.store.tickets.get(ticket.id)!
      ticket.workerHelp = current.workerHelp
      ticket.inputs = current.inputs
      ticket.undelivered = current.undelivered
      ticket.updatedAt = current.updatedAt
    }
  }
  private current(row: Binding): Ticket | undefined {
    const ticket = this.store.tickets.get(row.request.parentTicketId)
    return ticket && liveTicket(ticket) && latestAssignment(ticket)?.id === row.request.parentAssignmentId && latestAssignment(ticket)?.state !== 'ended' ? ticket : undefined
  }
  private verify(row: Binding, snapshot: DelegationSnapshot, intent?: 'stop' | 'review'): void {
    const r = row.request
    if (snapshot.delegationId !== r.delegationId || snapshot.parentTicketId !== r.parentTicketId
      || snapshot.parentAssignmentId !== r.parentAssignmentId || snapshot.childInstanceId !== r.targetInstanceId) throw new Error('Child response does not match the fixed assignment')
    verifyHelpSnapshot(row, snapshot)
    if (intent === 'review') verifyInputReceipts(row, snapshot)
    const fence = snapshot.admissionFence
    if (fence && (fence.revision !== 1 || fence.submitId !== r.commandId || fence.requestHash !== fingerprint(r)
      || snapshot.status !== 'stopped' || snapshot.executionStopped !== true || snapshot.ticketId || snapshot.assignmentId
      || row.accepted || snapshot.receipts[r.commandId])) throw new Error('Invalid non-admission proof')
    if (row.snapshot?.ticketId && snapshot.ticketId !== row.snapshot.ticketId) throw new Error('Child ticket binding changed')
    // Never replace a terminal refusal with an intermediate state. A later missing query
    // would otherwise authorize another submit. Explicit retries have their own protocol.
    if (!row.stopped && !row.replacement && row.snapshot && failedSubmission(row, row.snapshot)) {
      const sameRefusal = failedSubmission(row, snapshot) && snapshot.receipts[r.commandId] === row.snapshot.receipts[r.commandId]
      const stopping = snapshot.status === 'stopped' && !snapshot.ticketId && !snapshot.assignmentId
        && (intent === 'stop' || row.handoff?.stopAttempted || row.handoff?.stopped?.executionStopped)
      if (!sameRefusal && !stopping) throw new Error('Child admission receipt changed')
    }
    if (snapshot.awaitingWorker?.some(id => !snapshot.ticketId || snapshot.receipts[id] !== 'applied'
        || id !== r.commandId && !row.commands[id])) throw new Error('Invalid undelivered command binding')
    if (snapshot.launchFailure && (snapshot.status !== 'failed' || !snapshot.ticketId || !snapshot.assignmentId
        || snapshot.launchFailure.assignmentId !== snapshot.assignmentId || !snapshot.launchFailure.inputRevision))
      throw new Error('Invalid Worker launch failure')
    const starts = [verifiedDelegationLineage(snapshot)[0], ...verifiedArtifactLineages(snapshot).map(path => path[0]),
      ...verifiedDecisionLineages(snapshot).map(path => path[0]), ...verifiedProducerLineages(snapshot).map(path => path[0])]
    if (starts.some(first => first && (first.parentInstanceId !== this.config.instanceId || first.parentDecisionId !== r.parentDecisionId
      || fingerprint(first.tools) !== fingerprint(r.tools) || r.taskContext && (first.scope !== r.taskContext.scope
        || first.strength !== r.taskContext.strength || first.assignment !== r.taskContext.assignment))))
      throw new Error('Child lineage changed the accepted parent scope or grant')
    verifiedDelegationArtifacts(snapshot)
    const decisions = verifiedWorkerDecisions(snapshot)
    if (row.snapshot?.workerDecisions?.some(previous => !decisions.some(item => item.id === previous.id
      && fingerprint(item) === fingerprint(previous)))) throw new Error('Child response withdrew a committed Worker decision')
    verifiedDepartmentWaits(snapshot)
    verifiedGithubDraftReceipt(snapshot)
    verifiedGithubDraftFileCheck(snapshot)
  }
  private controls(row: Binding, ticket: Ticket, snapshot: DelegationSnapshot, phase: 'send' | 'apply'): void {
    if (row.supply) return
    for (const input of ticket.inputs.filter(input => ticket.undelivered.includes(input.id))) {
      if (input.kind === 'note') {
        const commandId = notePrefix + key(row.request.delegationId, 'note', input.id)
        if (acceptsNote(snapshot)) {
          // Upgrade a pending pre-migration command before it can reach a different owner.
          const saved = row.commands[commandId]
          if (!saved) row.commands[commandId] = { inputId: input.id, request: { ...row.request, operation: 'note', commandId, text: input.text } }
          else if (!saved.settled && saved.request.operation === 'append') saved.request.operation = 'note'
        } else if (['completed', 'failed', 'stopped'].includes(snapshot.status) && !snapshot.receipts[commandId] && !row.commands[commandId]?.settled) {
          // Completion raced delivery. A fresh review can continue with the unconsumed note.
          delete row.commands[commandId]
        }
        continue
      }
      if (input.kind !== 'trigger' || ticket.origin.triggerIds.includes(input.triggerId)) continue
      const trigger = this.store.triggers.get(input.triggerId), operation = trigger?.dispatch?.operation
      if (!trigger || !operation || !['append', 'answer'].includes(operation)) continue
      const commandId = key(row.request.delegationId, 'input', input.id)
      const saved = row.commands[commandId]
      if (operation === 'append' && (!saved || !saved.settled && saved.appendAttempt === 'queued') && !snapshot.receipts[commandId]
        && this.skipAppend(row, ticket, snapshot, input.id)) {
        // An input can arrive during query IPC, before a queued command was sent.
        delete row.commands[commandId]
        continue
      }
      if (saved) continue
      if (operation === 'answer') {
        if (this.coordination?.userAnswer(ticket, row, trigger, input.id)) continue
        if (row.parallelTarget) {
          if (row.question?.parentId !== trigger.dispatch?.attentionId) {
            const siblings = this.entriesFor(ticket.id, row.request.parentAssignmentId)
            const expected = this.targets(ticket, latestAssignment(ticket)).length
            const anyMatch = siblings.some(entry => entry.row.question?.parentId === trigger.dispatch?.attentionId
              || Object.values(entry.row.commands).some(c => c.inputId === input.id && c.request.operation === 'answer'))
            if (!anyMatch && siblings.length === expected && siblings.every(entry => !!entry.row.snapshot)) {
              this.engine.deliveryFailed(ticket.id, row.request.parentAssignmentId, 'Parent question no longer maps to any parallel child question')
              throw new Error('Parent question no longer maps to any parallel child question')
            }
            continue
          }
        } else if (row.question?.parentId !== trigger.dispatch?.attentionId) {
          throw new Error('Parent question no longer maps to the child question')
        }
        // Record an already obsolete input only in the atomic reconciliation below. It must
        // never appear as an outstanding delivery intent, even across a process interruption.
        if (phase === 'send' && !sameQuestion(row, snapshot)) continue
      }
      const inputContext = this.sourceInput(ticket, input)
      row.commands[commandId] = { inputId: input.id, ...(row.parallelTarget && operation === 'append' && { appendAttempt: 'queued' }),
        request: { ...row.request, operation: operation as 'append' | 'answer', commandId,
          text: trigger.text, ...(inputContext ? { inputContext } : {}), ...(operation === 'answer' ? { questionId: row.question!.childId } : {}) } }
    }
  }
  /** Match only the original, admitted parent answer. Never redirect its text to a new question. */
  private answerInput(row: Binding, ticket: Ticket, command: Binding['commands'][string]) {
    const input = ticket.inputs.find(item => item.id === command.inputId)
    const receipt = input?.kind === 'trigger' && this.engine.commandReceipt(input.triggerId)?.consumption
    if (!input || input.kind !== 'trigger' || !receipt || receipt.outcome !== 'applied' || !receipt.attentionId
      || receipt.triggerId !== input.triggerId || row.commands[command.request.commandId] !== command
      || receipt.ticketId !== ticket.id || receipt.inputId !== input.id || ticket.decisionId !== row.request.parentDecisionId
      || command.request.commandId !== key(row.request.delegationId, 'input', input.id))
      throw new Error('Delegated answer no longer matches its admitted parent input')
    return { input, parentId: receipt.attentionId }
  }

  /** An absent command on a fresh query or a final conflict can prove that an answer expired.
   * Pending and applied receipts still belong to the normal admission/Worker delivery protocol. */
  private reconcileAnswers(row: Binding, ticket: Ticket, snapshot: DelegationSnapshot, mapped: boolean): void {
    if (!ticket.undelivered.length || !snapshot.ticketId || !snapshot.assignmentId || snapshot.status === 'pending') return
    let changed = false
    for (const [id, command] of Object.entries(row.commands)) {
      if (command.request.operation !== 'answer' || command.superseded || !command.inputId
        || !ticket.undelivered.includes(command.inputId)) continue
      const receipt = snapshot.receipts[id]
      if (receipt !== undefined && receipt !== 'conflict') continue
      const conflict = row.parallelTarget ? `Child ${row.request.targetInstanceId} rejected answer: conflict` : 'Child rejected answer: conflict'
      if (command.settled && !(command.rejected && receipt === 'conflict' && ticket.delivery?.error === conflict)) continue
      const { input, parentId } = this.answerInput(row, ticket, command)
      if (mapped && row.question?.childId === command.request.questionId && row.question?.parentId === parentId) continue
      // Retire this one obsolete address atomically with the new projection. Retain the input,
      // original command and actual receipt, without claiming the child received or read it.
      if (command.settled && ticket.delivery?.error === conflict) delete ticket.delivery
      command.settled = true
      command.superseded = true
      delete command.rejected
      ticket.undelivered = ticket.undelivered.filter(item => item !== input.id)
      input.readAt ??= null
      changed = true
    }
    if (changed) this.store.tickets.save(ticket)
  }
  /** Mark the original fixed bindings before awaiting any remote control. */
  requestCancellation(ticketId: string): boolean {
    const pending = bindingsFor(this.store, ticketId).filter(row => row.snapshot?.executionStopped !== true)
    for (const row of pending) this.saveBinding(this.rowKey(row),
      { ...row, stopped: true, finished: false, retryAt: undefined })
    return pending.length > 0
  }
  /** A missing record alone cannot prove cleanup after a submitted or historically unknown attempt. */
  private missingBeforeSubmit(row: Binding, snapshot: DelegationSnapshot): boolean {
    return snapshot.status === 'missing' && row.submitAttempted === false && !row.accepted && !row.snapshot?.ticketId
  }
  private stoppedSnapshot(row: Binding, snapshot: DelegationSnapshot): DelegationSnapshot {
    if (this.missingBeforeSubmit(row, snapshot)) return { ...snapshot, executionStopped: true }
    if (!['stopped', 'completed'].includes(snapshot.status) || snapshot.executionStopped !== true)
      throw new Error('Bound child stop has not acknowledged execution cleanup')
    return snapshot
  }
  async shutdown(ticketId?: string, preserveWait?: (ticket: Ticket) => boolean): Promise<void> {
    // A completed business report can precede native job/subagent cleanup.
    // Only a verified lifecycle acknowledgement releases this parent's ownership.
    const candidates = (ticketId ? bindingsFor(this.store, ticketId) : this.list()).filter(row => !row.finished || row.snapshot?.executionStopped !== true)
    const retained = new Set(candidates.filter(row => { const ticket = this.current(row); return ticket && preserveWait?.(ticket) }).map(row => row.request.delegationId))
    // A restart of the parent must not cancel a descendant whose original task is durably waiting for a department.
    const rows = candidates.filter(row => !(retained.has(row.request.delegationId)
      && (row.replacement || row.snapshot && verifiedDepartmentWaits(row.snapshot).length)))
    for (const row of rows) {
      const ticket = this.current(row)
      if (ticket && !retained.has(row.request.delegationId)) this.engine.stopTicket(ticket.id, 'Owning organization runtime stopped.')
      if (!retained.has(row.request.delegationId)) this.saveBinding(this.rowKey(row), { ...this.store.get(this.rowKey(row))!, stopped: true })
    }
    const errors: Error[] = []
    for (const pending of rows) {
      const name = this.rowKey(pending), row = this.store.get(name)!
      try {
        if (!this.send) throw new Error('Bound child delegation transport is unavailable')
        let snapshot = await this.send({ ...row.request, operation: 'query', commandId: key(row.request.delegationId, 'query'), text: undefined })
        this.verify(row, snapshot, 'stop')
        if (!this.missingBeforeSubmit(row, snapshot)) {
          const request: DelegationRequest = { ...row.request, operation: 'stop', commandId: key(row.request.delegationId, 'stop'), text: 'Parent ended this assignment. Stop this delegated task.' }
          snapshot = await this.send(request); this.verify(row, snapshot, 'stop')
        }
        const finished = { ...this.store.get(name)!, stopped: retained.has(row.request.delegationId) ? row.stopped : true, finished: true,
          snapshot: this.stoppedSnapshot(row, snapshot), error: undefined, retryAt: undefined }
        settleStoppedHelp(finished)
        this.saveBinding(name, finished)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.saveBinding(name, { ...this.store.get(name)!, stopped: retained.has(row.request.delegationId) ? row.stopped : true, error: message })
        errors.push(new Error(`${row.request.targetInstanceId}/${row.request.delegationId}: ${message}`))
      }
    }
    if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '))
  }
  // Core holds automatic inputs on a local blocked/failed report. A remote
  // report cannot acknowledge a parent's queued facts. Preserve just those
  // still pending *after* applying receipts, in the same commit as the report.
  private relay<T>(ticket: Ticket, emit: () => T): T {
    if (!ticket.undelivered.length || !ticket.inputs.some(input => input.kind === 'note' && ticket.undelivered.includes(input.id))) return emit()
    return this.store.atomic(() => {
      const before = this.store.tickets.get(ticket.id)!
      const result = emit()
      const after = this.store.tickets.get(ticket.id)!
      if (!liveTicket(after) || latestAssignment(before)?.id !== latestAssignment(after)?.id) return result
      const queued = new Set(before.undelivered), pending = new Set(after.undelivered)
      for (const input of before.inputs) {
        if (input.kind === 'note' && queued.has(input.id)) pending.add(input.id)
      }
      if (pending.size > after.undelivered.length) {
        after.undelivered = [...before.undelivered.filter(id => pending.has(id)), ...after.undelivered.filter(id => !queued.has(id))]
        this.store.tickets.save(after)
      }
      return result
    })
  }
  private report(ticket: Ticket, report: WorkerReport) {
    // A single remote target can be bound by the trigger alone. Its status
    // and transport failures are never reports by the local worker.
    return this.relay(ticket, () => this.engine.report(ticket.id, report, 'executor'))
  }
  private stageReview(ticket: Ticket, assignmentId: string, evidence: string, summary: string,
    recovery?: Parameters<Engine['stageResultReview']>[4], report?: WorkerReport, answeredTriggerId?: string) {
    const result = this.relay(ticket, () => this.store.atomic(() => {
      const current = this.store.tickets.get(ticket.id)
      if (current && liveTicket(current) && latestAssignment(current)?.id === assignmentId
        && report?.state !== 'blocked' && report?.state !== 'failed'
        && !current.joinBarrier?.length && current.acceptanceSpec
        && current.acceptanceSpec.targetMilestone !== 'demo_only'
        && current.completionPolicy?.mode !== 'stage_handoff'
        && this.config.resolveJoinBarrier) {
        let candidateTargets: unknown
        try { candidateTargets = this.config.resolveJoinBarrier(current) } catch { /* Host PR discovery may wait for stage observation */ }
        const parsed = Array.isArray(candidateTargets) && candidateTargets.length
          ? VerificationTargetsSchema.safeParse(candidateTargets) : undefined
        if (parsed?.success) {
          const producers = new Set(this.businessProducers(current).map(p => p.instanceId))
          const targets = parsed.data
          const validRoles = targets.every(t => producers.has(t.authorInstanceId)
            && t.qaInstanceId !== t.authorInstanceId && t.reviewInstanceId !== t.authorInstanceId
            && t.qaInstanceId !== t.reviewInstanceId && t.qaInstanceId !== this.config.instanceId
            && t.reviewInstanceId !== this.config.instanceId)
          const uniquePulls = new Set(targets.map(t => JSON.stringify([t.repoId, t.prNumber]))).size === targets.length
          if (uniquePulls && validRoles) {
            const sameTarget = (item: { repoId: string; prNumber: number }) =>
              targets.some(t => t.repoId === item.repoId && t.prNumber === item.prNumber)
            if (current.completionPolicy?.requiredPulls.some(item => !sameTarget(item))
              || current.pullGrants?.some(item => !sameTarget(item))
              || trackedPulls(current).some(item => item.follow.closed || !sameTarget(item)))
              throw new Error('拉取请求或交付目标与已登记的工单要求不一致，请重新核对。')
            current.joinBarrier = [...targets]
            bindCompletionPolicy(current)
            this.store.tickets.save(current)
          }
        }
      }
      return this.engine.stageResultReview(ticket.id, assignmentId, evidence, summary, recovery, report)
    }))
    if (answeredTriggerId) {
      const current = this.store.tickets.get(ticket.id)!, review = latestAssignment(current)!.resultReviews!.at(-1)!
      if (review.id === result.id && !review.decision && !review.answeredTriggerId) {
        review.answeredTriggerId = answeredTriggerId
        this.store.tickets.save(current)
      }
    }
    return result
  }
  private applyParallel(row: Binding, snapshot: DelegationSnapshot, ticket: Ticket): void {
    const assignmentId = row.request.parentAssignmentId
    const selfName = this.rowKey(row)
    if (latestAssignment(ticket)?.state === 'pending') this.engine.assignmentStarted(ticket.id, assignmentId)
    if (snapshot.ticketId && consumed(snapshot, row.request.commandId)) row.accepted = true
    for (const command of Object.values(row.commands)) {
      if (command.request.help) continue
      const receipt = snapshot.receipts[command.request.commandId]
      if (snapshot.awaitingWorker?.includes(command.request.commandId) && !command.settled) {
        if (snapshot.launchFailure || snapshot.status === 'stopped') {
          command.settled = true; command.rejected = true
          this.engine.deliveryFailed(ticket.id, assignmentId, 'Child ' + row.request.targetInstanceId + ' did not deliver the input to its Worker.')
        }
      } else if (receipt === 'applied' && !command.settled) {
        command.settled = true
      } else if (!command.settled && admissionRejected(snapshot, row.request.commandId)) {
        // The original admission failed definitively. There is no ticket to receive this or any later control.
        command.settled = true; command.rejected = true
        this.engine.deliveryFailed(ticket.id, assignmentId, 'Child ' + row.request.targetInstanceId + ': ' + NO_CHILD_TICKET)
      } else if (!command.settled && !receipt && command.request.operation === 'append' && command.inputId
        && command.appendAttempt !== 'queued' && closedForAppend(row, snapshot)) {
        // An attempted command (including a legacy one) cannot become a skipped
        // recipient after transport loss. End retries and surface the unknown delivery.
        command.settled = true; command.rejected = true
      } else if (receipt && receipt !== 'pending' && receipt !== 'applied' && !command.settled) {
        command.settled = true; command.rejected = true
        // A closed recipient's direct conflict is provisional until the other
        // recipients settle. Never publish a failure just to clear it later.
        if (!directTerminalConflict(command, snapshot))
          this.engine.deliveryFailed(ticket.id, assignmentId, `Child ${row.request.targetInstanceId} rejected ${command.request.operation}: ${receipt}`)
      }
    }
    delete row.error
    this.store.setIfChanged(selfName, row)

    // SQLite reads return detached copies. The caller also saves its current row after apply, so all
    // aggregate mutations, including the question binding and review id, must reach that very row.
    const entries = this.entriesFor(ticket.id, assignmentId).map(entry => entry.name === selfName ? { ...entry, row } : entry)
    this.reconcileParallel(ticket, assignmentId, entries)
  }
  /** Called inside the same transaction as the last reply, or from an all-local recovery scan. */
  private reconcileParallel(ticket: Ticket, assignmentId: string, entries: { name: BindingKey; row: Binding }[]): void {
    const targets = this.targets(ticket), expectedCount = targets.length
    if (entries.some(({ name, row }) => name !== this.rowKey(row) || row.request.parentTicketId !== ticket.id
      || row.request.parentAssignmentId !== assignmentId || row.request.parentDecisionId !== ticket.decisionId
      || row.parallelTarget !== row.request.targetInstanceId || !targets.includes(row.request.targetInstanceId)))
      throw new Error('Parallel result does not match its fixed parent and target')
    // Never consume a pending input from a sibling's detached local flags. Leave
    // that binding eligible for a fresh query without blaming the healthy peer.
    if (entries.some(({ row }) => disputedReviewInput(row))) return
    const drains = entries.filter(({ row }) => row.handoff && !row.handoff.superseded)
    if (drains.length) {
      // A crash between stops leaves the same evidence with an incomplete group.
      // Only changed evidence retires that intent. Keep each verified stop separate
      // from authorization to continue a subsequent review.
      const evidence = this.combinedEvidence(entries)
      if (!evidence || entries.length !== expectedCount || drains.some(({ row }) => row.handoff!.stopping
        || !row.finished || !row.snapshot?.executionStopped || !row.handoff!.stopped?.executionStopped
        || row.handoff!.evidenceRef === evidence)) return
      for (const { name, row } of drains) {
        const handoff = row.handoff!
        this.verify(row, handoff.stopped!, 'stop')
        this.stoppedSnapshot(row, handoff.stopped!)
        row.handoff = { ...handoff, superseded: true, error: undefined, retryAt: undefined, failures: undefined }
        this.saveBinding(name, row)
      }
    }
    if (entries.length === expectedCount && entries.every(e => e.row.accepted)) {
      const originIds = ticket.inputs.filter(input => input.kind === 'trigger' && ticket.origin.triggerIds.includes(input.triggerId) && ticket.undelivered.includes(input.id)).map(input => input.id)
      if (originIds.length) {
        this.engine.inputsDelivered(ticket.id, assignmentId, originIds)
        this.engine.inputsRead(ticket.id, originIds)
      }
    }
    const pendingAppends = new Set<string>()
    for (const inputId of ticket.undelivered) {
      const matchingCmds = entries.flatMap(e => Object.values(e.row.commands).filter(c => c.inputId === inputId))
      if (!matchingCmds.length) continue
      const isAnswer = matchingCmds.some(c => c.request.operation === 'answer')
      const append = matchingCmds.every(c => c.request.operation === 'append' && !c.request.help)
      let allApplied: boolean
      if (append && expectedCount >= 2 && entries.length === expectedCount) {
        const outcome = this.parallelAppendDelivery(entries, inputId)
        if (outcome === 'pending') pendingAppends.add(inputId)
        allApplied = outcome === 'delivered'
      } else allApplied = isAnswer
        ? matchingCmds.some(c => c.settled && !c.rejected && !c.superseded)
        : entries.length === expectedCount && matchingCmds.length === expectedCount && matchingCmds.every(c => c.settled && !c.rejected)
      if (allApplied) {
        this.engine.inputsDelivered(ticket.id, assignmentId, [inputId])
        this.engine.inputsRead(ticket.id, [inputId])
      }
    }
    // Core clears the previous delivery error on any successful input. Another
    // append or answer can still be rejected in the same batch.
    if (ticket.undelivered.length) {
      const current = this.store.tickets.get(ticket.id)!
      if (!current.delivery && current.undelivered.length) {
        for (const { row } of entries) {
          const failed = Object.values(row.commands).find(c => c.rejected && c.inputId
            && current.undelivered.includes(c.inputId) && !pendingAppends.has(c.inputId))
          if (!failed) continue
          const receipt = row.snapshot?.receipts[failed.request.commandId]
          this.engine.deliveryFailed(ticket.id, assignmentId, receipt && receipt !== 'applied'
            ? `Child ${row.request.targetInstanceId} rejected ${failed.request.operation}: ${receipt}`
            : !receipt && failed.request.operation === 'append' && row.snapshot?.ticketId
            ? '部门已结束任务，无法确认追加内容是否送达。请核对本次交付是否包含追加要求。'
            : `Child ${row.request.targetInstanceId} did not deliver the input to its Worker.`)
          break
        }
      }
    }

    // One visible parent question at a time. A later question cannot displace it, even if it is
    // earlier in the target list. Keep the binding while the accepted answer is still being routed.
    const active = entries.find(({ row }) => row.question && row.question.parentId === ticket.attention?.id
      && row.question.childId === openQuestion(row.snapshot)?.id)
    if (active) return
    const questionEntry = entries.find(e => openQuestion(e.row.snapshot))
    if (questionEntry?.row.snapshot?.question) {
      const qSnap = questionEntry.row.snapshot, question = qSnap.question!
      const qHash = fingerprint(['parallel-question', qSnap.childInstanceId, question])
      const attention = this.report(ticket, {
        state: 'blocked',
        summary: '[' + qSnap.childInstanceId + '] ' + (qSnap.summary ?? 'Child delegation blocked awaiting answer'),
        question: question.text, questionBinding: key(questionEntry.row.request.delegationId, qSnap.assignmentId!, question.id),
      }).attention
      if (!attention) throw new Error('Missing parent question for delegated answer')
      questionEntry.row.question = { parentId: attention.id, childId: question.id }
      questionEntry.row.reportHash = qHash
      this.store.setIfChanged(questionEntry.name, questionEntry.row)
      return
    }

    const isSettled = (item: Binding): boolean => {
      const snap = item.snapshot
      if (!snap || openQuestion(snap) || item.error || item.stopped || item.replacement
        || (item.finished || item.handoff) && !supersededStop(item)) return false
      if (Object.values(item.commands).some(c => !c.settled)) return false
      if (admissionRejected(snap, item.request.commandId)) return true
      return ['completed', 'blocked', 'failed', 'stopped'].includes(snap.status)
        && !!snap.ticketId && !!snap.assignmentId && (snap.status === 'stopped' || !!snap.summary?.trim())
    }

    if (entries.length < expectedCount || !entries.every(e => isSettled(e.row)) || !this.helpReady(ticket, latestAssignment(ticket)!)) {
      // A running peer must not hide the reason another verifier cannot start.
      const blockedSummary = activePreflightBlock(entries)
      const state = blockedSummary ? 'blocked' : 'waiting'
      const statusSummary = entries.map(e => `${e.row.request.targetInstanceId}: ${e.row.snapshot?.status ?? 'pending'}`).join(', ')
      const summary = blockedSummary ?? `Parallel child execution in progress (${statusSummary}).`
      const current = this.store.tickets.get(ticket.id)!, assignment = latestAssignment(current)!, report = assignment.report
      if (report?.state !== state || report.summary !== summary || current.attention
        || current.workerHelp?.failureAfterRead !== undefined || assignment.deliveredAt && assignment.deliveredAt > report.at)
        this.report(current, { state, summary, question: null })
      return
    }

    for (const { row } of entries) this.verify(row, row.snapshot!)
    const evidence = this.combinedEvidence(entries)!
    const allCompleted = entries.every(e => e.row.snapshot?.status === 'completed')
    const anyFailed = entries.some(e => ['failed', 'stopped'].includes(e.row.snapshot?.status ?? ''))
    const sections = entries.map(e => {
      const { heading, body } = parallelSection(e.row.snapshot!)
      return heading + body
    }).join('\n\n')
    const summary = delegatedSummary(this.store, ticket.id, assignmentId, sections, allCompleted ? 'completed' : anyFailed ? 'failed' : 'blocked', {
      parallel_producers: entries.map(e => ({
        instanceId: e.row.snapshot!.childInstanceId,
        ticketId: e.row.snapshot!.ticketId,
        assignmentId: e.row.snapshot!.assignmentId,
        status: e.row.snapshot!.status,
        evidence_ref: this.evidence(e.row.snapshot!),
        ...(e.row.snapshot!.researchVerification && { researchVerification: e.row.snapshot!.researchVerification }),
        ...(e.row.snapshot!.githubDraftReceipt && { githubDraftReceipt: e.row.snapshot!.githubDraftReceipt }),
        ...(e.row.snapshot!.githubDraftFileVerification && { githubDraftFileVerification: e.row.snapshot!.githubDraftFileVerification }),
      })),
      evidence_ref: evidence,
      artifacts: this.artifacts(ticket.id),
    })
    const assignment = latestAssignment(ticket)!, priorReport = assignment.report, previous = currentReview(assignment)
    const answered = allCompleted ? reviewedAnswer(ticket, entries.map(entry => entry.row)) : undefined
    const recovery = allCompleted && priorReport && (priorReport.state === 'blocked' && (priorReport.summary === TRANSPORT_UNAVAILABLE || answered)
      || priorReport.state === 'failed' && previous && !previous.decision && previous.evidenceRef !== evidence)
      ? { ...priorReport, state: priorReport.state } : undefined
    const reviewReport = !allCompleted
      ? { state: (anyFailed ? 'failed' : 'blocked') as 'failed' | 'blocked', summary, question: null }
      : ticket.attention ? { state: 'waiting' as const, summary, question: null } : undefined
    const reviewId = this.stageReview(ticket, assignmentId, evidence, summary, recovery, reviewReport, answered?.triggerId).id
    for (const e of entries) {
      e.row.reviewId = reviewId
      e.row.reportHash = evidence
      this.store.setIfChanged(e.name, e.row)
    }
  }
  private parallelAppendDelivery(entries: { name: BindingKey; row: Binding }[], inputId: string): 'pending' | 'failed' | 'delivered' {
    let applied = false, pending = false
    const conflicts = []
    for (const entry of entries) {
      const { row } = entry, snapshot = row.snapshot
      const id = key(row.request.delegationId, 'input', inputId), command = row.commands[id]
      if (command && (command.inputId !== inputId || command.request.commandId !== id || command.request.operation !== 'append'
        || command.superseded)) return 'failed'
      // The peer may still be querying before enqueueing, sending the RPC or
      // waiting for the Worker. Continue checking for definitive refusals.
      if (command ? !command.settled : !closedForAppend(row, snapshot)) { pending = true; continue }
      if (command && !command.rejected) {
        if (!snapshot || !consumed(snapshot, id)) return 'failed'
        applied = true
        continue
      }
      if (!snapshot || !closedForAppend(row, snapshot) || row.error || !row.accepted) return 'failed'
      this.verify(row, snapshot, 'review')
      if (!command) {
        if (snapshot.receipts[id] !== undefined) return 'failed'
        continue
      }
      if (!directTerminalConflict(command, snapshot)) return 'failed'
      conflicts.push({ ...entry, command })
    }
    if (pending) return 'pending'
    if (!applied) return 'failed'
    // Keep the original command and refusal for recovery. Never claim this
    // recipient consumed it or exempt any of its earlier delivered inputs.
    for (const { name, row, command } of conflicts) {
      command.superseded = true
      delete command.rejected
      this.store.setIfChanged(name, row)
    }
    return 'delivered'
  }
  private apply(row: Binding, snapshot: DelegationSnapshot): void {
    this.verify(row, snapshot)
    const mapped = sameQuestion(row, snapshot), question = openQuestion(snapshot)
    row.snapshot = snapshot
    const before = this.current(row)
    if (!before) return
    this.coordination?.observe(row, before)
    const ticket = this.coordination ? this.current(row) : before
    if (!ticket) return
    if (row.supply) {
      if (snapshot.ticketId) row.accepted = true
      if (['failed', 'stopped', 'blocked', 'completed'].includes(snapshot.status)
          && !pendingHelp(row, snapshot)) {
        row.supply.result = snapshot
        if (snapshot.status !== 'completed') row.supply.failure = '补件部门未能交付，请核实缺口或更换获准来源。'
        if (snapshot.executionStopped) { row.finished = true; settleStoppedHelp(row) }
        else row.stopped = true
      }
      return
    }
    // IPC yields to user turns. Capture all inputs committed while a child reply was in flight.
    this.controls(row, ticket, snapshot, 'apply')
    this.reconcileAnswers(row, ticket, snapshot, mapped)
    // Retain the existing delivery proof for a normally answered question. A withdrawal,
    // replacement or retry must instead retire its old parent token, even with identical text.
    const expired = !!row.question && !mapped && (!!question || !Object.values(row.commands).some(({ request }) =>
      request.operation === 'answer' && request.questionId === row.question!.childId && snapshot.receipts[request.commandId] === 'applied'))
    if (expired) { delete row.question; delete row.reportHash }
    if (row.request.taskContext?.materialMode === 'pull' && this.coordination?.asking(ticket)) return
    if (row.parallelTarget) {
      this.applyParallel(row, snapshot, ticket)
      return
    }
    const assignmentId = row.request.parentAssignmentId
    if (latestAssignment(ticket)?.state === 'pending') this.engine.assignmentStarted(ticket.id, assignmentId)
    if (snapshot.ticketId && !row.accepted && consumed(snapshot, row.request.commandId)) {
      const ids = ticket.inputs.filter(input => input.kind === 'trigger' && ticket.origin.triggerIds.includes(input.triggerId)).map(input => input.id)
      this.engine.inputsDelivered(ticket.id, assignmentId, ids); this.engine.inputsRead(ticket.id, ids); row.accepted = true
    }
    for (const command of Object.values(row.commands)) {
      if (command.request.help) continue
      const receipt = snapshot.receipts[command.request.commandId]
      if (snapshot.awaitingWorker?.includes(command.request.commandId) && !command.settled) {
        if (snapshot.launchFailure || snapshot.status === 'stopped') {
          command.settled = true; command.rejected = true
          this.engine.deliveryFailed(ticket.id, assignmentId, 'The child did not deliver the input to its Worker.')
        }
      } else if (snapshot.admissionFence && !command.settled) {
        command.settled = true; command.rejected = true
        this.engine.deliveryFailed(ticket.id, assignmentId, NO_CHILD_TICKET)
      } else if (receipt === 'applied' && command.inputId && !command.settled) {
        this.engine.inputsDelivered(ticket.id, assignmentId, [command.inputId]); this.engine.inputsRead(ticket.id, [command.inputId]); command.settled = true
      } else if (receipt && receipt !== 'pending' && receipt !== 'applied' && !command.settled) {
        command.settled = true; command.rejected = true; this.engine.deliveryFailed(ticket.id, assignmentId, `Child rejected ${command.request.operation}: ${receipt}`)
      }
    }
    // Never accept a result while a newer user input is still awaiting child admission.
    if (snapshot.help) this.store.setIfChanged(this.rowKey(row), row)
    const unsettled = !!disputedInput(row, snapshot) || Object.values(row.commands).some(command => !command.settled)
      || !this.helpReady(ticket, latestAssignment(ticket)!)
    const rejected = Object.values(row.commands).some(command => command.rejected) || unconsumedAnswer(row, ticket)
    const hash = fingerprint([snapshot.status, snapshot.summary, question, snapshot.departmentWaits, unsettled, rejected])
    // Older bindings may already have a failed report and its hash, but no review. A terminal
    // receipt authorizes review only, never consumption of the input or proof of native cleanup.
    const refused = failedSubmission(row, snapshot)
    // Keep the same fallback as the report, including when a later append is still pending.
    // Changing the report timestamp would make that human input look older than the failure.
    const reportSummary = snapshot.summary?.trim() ? snapshot.summary : `Child delegation ${snapshot.status}`
    if ((snapshot.admissionFence || refused) && !unsettled) {
      const summary = refused ? reportSummary : snapshot.summary || 'Child was explicitly stopped before admission. No input was consumed.'
      delete row.error
      this.store.setIfChanged(this.name(ticket.id, assignmentId), row)
      row.reviewId = this.stageReview(ticket, assignmentId, this.evidence(snapshot), summary, undefined,
        { state: 'failed', summary, question: null }).id
      row.reportHash = hash
      return
    }
    if (snapshot.status === 'completed' && unsettled) {
      if (row.reportHash !== hash) {
        this.report(ticket, { state: 'blocked', summary: INPUT_PENDING,
          ...(expired && { question: null }) })
      }
      row.reportHash = hash
      return
    }
    const repeated = hash === row.reportHash && snapshot.status !== 'completed' && !row.error
    if (['completed', 'blocked', 'failed', 'stopped'].includes(snapshot.status) && !question
      && snapshot.ticketId && snapshot.assignmentId && snapshot.summary?.trim() && !unsettled) {
      const evidence = this.evidence(snapshot)
      // Persist the transport binding in the same transaction as the review relay; completion remains the parent's decision.
      delete row.error
      this.store.setIfChanged(this.name(ticket.id, assignmentId), row)
      const reviewPrefix = snapshot.status === 'completed' && rejected
        ? 'Child completed before the newer input was admitted; review the result and arrange remaining work for the unconsumed input.\n\n'
        : ''
      const summary = delegatedSummary(this.store, ticket.id, assignmentId, reviewPrefix + snapshot.summary, snapshot.status, {
        producer: { instanceId: snapshot.childInstanceId,
        ticketId: snapshot.ticketId, assignmentId: snapshot.assignmentId }, evidence_ref: evidence, artifacts: verifiedDelegationArtifacts(snapshot),
        ...(snapshot.researchVerification && { researchVerification: snapshot.researchVerification }),
        ...(snapshot.githubDraftReceipt && { githubDraftReceipt: snapshot.githubDraftReceipt }),
        ...(snapshot.githubDraftFileVerification && { githubDraftFileVerification: snapshot.githubDraftFileVerification }) })
      const assignment = latestAssignment(ticket)!, priorReport = assignment.report, previous = currentReview(assignment)
      // A child may complete on the first poll after a follow-up, with no
      // intermediate running report to retire the old blocker. Match the
      // question or the exact blocked review and the consumed input.
      const answer = !rejected && snapshot.status === 'completed' ? reviewedAnswer(ticket, [row]) : undefined
      const holdAnswer = answer && reportOnly(ticket.completionPolicy) && !ticket.acceptanceSpec && !ticket.joinBarrier
        && !trackedPulls(ticket).length
      const appended = !rejected && previous && previous.id === row.reviewId && !previous.decision && previous.evidenceRef !== evidence
        && ticket.inputs.some(input => {
          const id = key(row.request.delegationId, 'input', input.id), command = row.commands[id]
          return input.at >= previous.at && command?.inputId === input.id && command.request.operation === 'append'
            && command.settled && !command.superseded && consumed(snapshot, id)
        })
      const recovery = snapshot.status === 'completed' && priorReport?.state === 'blocked'
        && (priorReport.summary === TRANSPORT_UNAVAILABLE || priorReport.summary === INPUT_PENDING && !rejected
          || expired || appended || answer && !holdAnswer)
        ? { ...priorReport, state: 'blocked' as const } : undefined
      // Identical child evidence can follow a new input or permission change. Let Core compare the
      // full review context before publishing either the report or its relay, as for parallel results.
      const reviewReport = snapshot.status === 'completed'
        ? (expired || answer ? { state: holdAnswer ? 'blocked' as const : 'waiting' as const, summary, question: null } : undefined)
        : { state: (snapshot.status === 'blocked' ? 'blocked' : 'failed') as 'blocked' | 'failed', summary, question: null }
      row.reviewId = this.stageReview(ticket, assignmentId, evidence, summary, recovery, reviewReport, holdAnswer ? answer.triggerId : undefined).id
    } else if (repeated) return
    else if (question || ['blocked', 'failed', 'stopped'].includes(snapshot.status)) {
      const hasPendingControl = !!snapshot.ticketId && Object.values(row.commands).some(command => !command.settled)
      if (hasPendingControl && snapshot.status !== 'stopped' && !expired) return
      const previous = latestAssignment(ticket)?.report
      // A transport interruption can clear the cached hash. Re-reading the identical refusal is not a new failure after the person's input.
      if (previous?.state === 'failed' && previous.summary === reportSummary && admissionRejected(snapshot, row.request.commandId)) {
        row.reportHash = hash; return
      }
      this.report(ticket, { state: question || snapshot.status === 'blocked' ? 'blocked' : 'failed',
        summary: reportSummary, question: question?.text ?? null,
        ...(question && !mapped && { questionBinding: key(row.request.delegationId, snapshot.assignmentId!, question.id) }) })
      const attention = this.store.tickets.get(ticket.id)?.attention
      if (question && attention) row.question = { parentId: attention.id, childId: question.id }
    } else {
      // Keep the original question mapping until the child reports its result.
      const answering = row.question && ticket.attention?.id === row.question.parentId && ticket.attention.answeredBy
      if (!answering || answeredQuestion(row, snapshot)) this.report(ticket, { state: 'waiting', summary: snapshot.departmentWaits?.length
        ? `Waiting for required departments: ${snapshot.departmentWaits.map(wait => wait.responsibility).join('; ')}`
        : snapshot.ticketId ? 'Child accepted the task and is executing.' : 'Waiting for child admission.', question: answering ? undefined : null })
    }
    row.reportHash = hash
  }
  /** A terminal rejection without a child ticket cannot consume a later append. Its human author can resume the original work. */
  private recoverUndeliveredAppend(row: Binding, snapshot: DelegationSnapshot): void {
    if (row.parallelTarget || snapshot.status !== 'failed' || snapshot.ticketId || snapshot.assignmentId) return
    const ticket = this.current(row), report = ticket && latestAssignment(ticket)?.report
    if (!ticket || ticket.delivery && ticket.delivery.error !== NO_CHILD_TICKET || !report || !['blocked', 'failed'].includes(report.state)) return
    const pending = Object.values(row.commands).filter(command => command.request.operation === 'append' && !command.settled)
    const inputs = ticket.inputs.filter(input => ticket.undelivered.includes(input.id) && pending.some(command => command.inputId === input.id))
    if (!inputs.length) return
    const assignmentId = row.request.parentAssignmentId
    if (!ticket.delivery) this.engine.deliveryFailed(ticket.id, assignmentId, NO_CHILD_TICKET)
    if (row.accepted || !admissionRejected(snapshot, row.request.commandId) || this.frozen()) return
    const followup = inputs.find(input => {
      if (input.kind !== 'trigger' || !input.human || input.context || input.at <= report.at) return false
      const source = this.store.triggers.get(input.triggerId)
      return !!source && source.at > report.at && !!this.originalAppend?.(ticket, input, source)
    })
    const target = this.config.delegationTargets?.find(target => target.instanceId === row.request.targetInstanceId)
    if (!followup || !target || !this.targetTools(ticket, target).length) return
    try {
      this.engine.retryTicket(ticket.id)
      const name = this.name(ticket.id, assignmentId), accepted = this.store.get(name)
      if (accepted?.replacement) this.store.setIfChanged(name, { ...accepted, replacement: { ...accepted.replacement, followupInputId: followup.id } })
    }
    catch (error) {
      // The original policy or admission fence can reject recovery. Keep a truthful, actionable failure.
      this.engine.deliveryFailed(ticket.id, assignmentId, `The child could not receive the follow-up. ${String(error)}`)
    }
  }
  /** Only arm after a successful poll. Re-read the committed mapping, including inputs that arrived
   * during IPC. Even an automatic note held by Core updates the ticket and wakes the next tick. */
  private waitForAnswer(name: BindingKey, grant: PollGrant): void {
    const versions = this.store.committedVersions()
    if (!versions || grant.generation !== this.capabilityGeneration || grant.version !== versions.row('kv', grant.name)) return
    const version = versions.row('kv', name), row = this.store.get(name), snapshot = row?.snapshot
    if (!row?.accepted || row.finished || row.stopped || row.supply || row.handoff || row.replacement
      || row.error || row.failures || row.retryAt !== undefined || !row.question || snapshot?.status !== 'blocked'
      || !snapshot.ticketId || !snapshot.assignmentId || snapshot.executionStopped || snapshot.question?.id !== row.question.childId
      || snapshot.launchFailure || disputedInput(row, snapshot) || snapshot.awaitingWorker?.length || snapshot.departmentWaits?.length || pendingHelp(row, snapshot)
      || Object.values(snapshot.receipts).includes('pending') || Object.values(row.commands).some(c => !c.settled || c.rejected)) return
    const ticketId = row.request.parentTicketId, token = versions.row('ticket', ticketId), ticket = this.current(row)
    if (!ticket || ticket.decisionId !== row.request.parentDecisionId || ticket.delivery || ticket.undelivered.length
      || ticket.attention?.id !== row.question.parentId || ticket.attention.answeredBy
      || ticket.attention.question !== snapshot.question.text || latestAssignment(ticket)?.report?.state !== 'blocked') return
    this.idle.set(name, { version, ticketId, ticket: token, wait: { kind: 'question', grant, since: Date.now(), delay: questionPollMs } })
  }
  /** Hold only a local deadline. A new owner always polls live work immediately. Any change
   * to the complete binding (including receipts and artifacts), ticket or grant resets it. */
  private waitForProgress({ name, grant, previous, version, since }: ProgressPoll): void {
    const versions = this.store.committedVersions()
    if (!versions || grant.generation !== this.capabilityGeneration || grant.version !== versions.row('kv', grant.name)
      || version !== versions.row('kv', name)) return
    const row = this.store.get(name), snapshot = row?.snapshot
    if (!row || !snapshot || snapshot.executionStopped) return
    const receipt = snapshot.receipts[row.request.commandId]
    if (snapshot.status === 'pending' ? receipt !== 'pending'
      : snapshot.status !== 'running' || !row.accepted || !snapshot.ticketId || !snapshot.assignmentId || receipt !== 'applied') return
    const ticketId = row.request.parentTicketId, token = versions.row('ticket', ticketId), ticket = this.current(row)
    if (!ticket || !this.passive(row, ticket, snapshot) || latestAssignment(ticket)?.state !== 'running') return
    const delay = previous?.wait?.kind === 'progress' && previous.version === version && previous.ticket === token
      ? Math.min(previous.wait.delay * 2, 2000) : 250
    this.idle.set(name, { version, ticketId, ticket: token, wait: { kind: 'progress', grant, since, delay } })
  }
  /** A restart can find every receipt committed but no combined offer. Re-read the entire
   * fixed group under the write lock before staging, including the parent and its inputs. */
  private recoverParallel(name: BindingKey): void {
    this.store.atomic(() => {
      const row = this.store.get(name), ticket = row && this.current(row)
      if (!ticket) return
      const assignment = latestAssignment(ticket)!, entries = this.entriesFor(ticket.id, assignment.id)
      if (entries.length !== assignment.executionTargets?.length
        || !entries.every(({ row }, i) => row.parallelTarget === assignment.executionTargets![i] && this.canWaitForParallelSiblings(row, ticket))
        || !this.helpReady(ticket, assignment)) return
      this.reconcileParallel(ticket, assignment.id, entries)
    })
  }
  private pollQueue(versions: ReturnType<Store['committedVersions']>): BindingKey[] {
    const names = versions && this.scan?.directory === versions.directory ? this.scan.names : this.store.keys(outgoing)
    if (versions && names !== this.scan?.names) {
      const present = new Set(names)
      for (const name of this.idle.keys()) if (!present.has(name)) this.idle.delete(name)
      this.scan = { directory: versions.directory, names }
    }
    const urgent: BindingKey[] = []
    const byTicket = new Map<string, typeof urgent>()
    const recovering = new Set<string>()
    const settled = new Map<string, number>()
    const complete: BindingKey[] = []
    const park = (name: BindingKey, ticketId: string, expected: number) => {
      const count = (settled.get(ticketId) ?? 0) + 1
      settled.set(ticketId, count)
      // One local reconciliation, isolated by the same retry handling as a remote reply.
      if (count === expected) complete.push(name)
    }
    let timed = false
    for (const name of names) {
      let version = versions?.row('kv', name)
      const cached = this.idle.get(name)
      if (versions && cached && cached.version === version
        && (cached.ticketId === undefined || cached.ticket === versions.row('ticket', cached.ticketId))) {
        const wait = cached.wait
        if (!wait) {
          if (cached.ticketId && cached.siblings) park(name, cached.ticketId, cached.siblings)
          continue
        }
        const elapsed = Date.now() - wait.since
        if (elapsed < 0 || wait.grant.version !== versions.row('kv', wait.grant.name)) this.idle.delete(name)
        else if (elapsed < wait.delay) { timed = true; continue }
      } else this.idle.delete(name)
      const row = this.store.get(name)
      if (!row) continue
      // A pre-upgrade stop could commit the cleanup proof while leaving its unread command in flight.
      if (row.supply && row.finished && row.snapshot?.executionStopped && Object.values(row.commands).some(c => c.request.help && !c.settled)) {
        this.verify(row, row.snapshot, 'stop')
        this.stoppedSnapshot(row, row.snapshot)
        settleStoppedHelp(row)
        this.store.setIfChanged(name, row)
        version = versions?.row('kv', name)
      }
      // A previous owner may have persisted the stop without retiring the corresponding cards.
      this.retireHelp(row)
      if (row.finished) {
        if (!row.handoff || row.stopped) {
          if (version) this.idle.set(name, { version })
          continue
        }
        // Only an unstopped handoff can need recovery. Observe even an absent parent before
        // checking current(), so inserting or restoring that ticket wakes this binding.
        const ticketId = row.request.parentTicketId, ticket = versions?.row('ticket', ticketId)
        if (!this.current(row)) {
          if (version && ticket) this.idle.set(name, { version, ticketId, ticket })
          continue
        }
      }
      if (row.stopped) { urgent.push(name); continue }
      if (row.reviewId || row.parallelTarget && row.snapshot && ['completed', 'failed', 'stopped'].includes(row.snapshot.status)) {
        const ticket = this.current(row)
        // A bad review context must go through the binding's normal error and retry
        // handling. It must never abort the scan before another ticket can stop.
        try { if (ticket && this.waitingForReview(row, ticket)) continue }
        catch { /* Recheck inside pollBinding. */ }
        if (ticket && this.canWaitForParallelSiblings(row, ticket)) {
          const siblings = latestAssignment(ticket)!.executionTargets!.length
          if (version && versions) this.idle.set(name, { version, ticketId: ticket.id, ticket: versions.row('ticket', ticket.id), siblings })
          park(name, ticket.id, siblings)
          continue
        }
      }
      if (row.handoff && !row.handoff.superseded) {
        const group = this.name(row.request.parentTicketId, row.request.parentAssignmentId)
        if (recovering.has(group)) continue
        recovering.add(group)
      }
      const id = row.request.parentTicketId
      const queue = byTicket.get(id) ?? []
      queue.push(name)
      byTicket.set(id, queue)
    }
    // Take one binding per ticket per round. A slow target must not hold up
    // independent peers. Only the I/O overlaps, each apply reloads and commits synchronously.
    const queue = [...urgent]
    for (let i = 0, more = true; more; i++) {
      more = false
      for (const group of byTicket.values()) {
        if (group[i]) queue.push(group[i]!)
        if (group.length > i + 1) more = true
      }
    }
    // A foreign commit can race the directory or a cached skip. Rebuild from the database
    // without reusing or publishing tokens in that case. Never keep a transaction across IPC.
    if (versions && versions.external !== this.store.committedVersions()?.external) return this.pollQueue(undefined)
    queue.push(...complete)
    this.quiet = !timed && !queue.length
    return queue
  }
  async tick(): Promise<void> {
    this.quiet = false
    if (!this.send) { this.quiet = !this.list().some(row => !row.finished || row.handoff && !row.stopped); return }
    const queue = this.pollQueue(this.store.committedVersions())
    const progress: ProgressPoll[] = []
    let next = 0
    const run = async () => {
      while (next < queue.length && !this.isLifecycleStopping()) await this.pollBinding(queue[next++]!, progress)
    }
    const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, queue.length) }, run))
    // A later sibling may acknowledge the common submission or update the waiting report.
    // Observe that final revision, rechecking inputs and every binding touched during IPC.
    for (const poll of progress) this.waitForProgress(poll)
    for (const result of outcomes) if (result.status === 'rejected') throw result.reason
  }
  private async pollBinding(name: BindingKey, progress?: ProgressPoll[]): Promise<void> {
    if (!this.send) return
    const previous = this.idle.get(name)
    this.idle.delete(name)
    let row = this.store.get(name)!
    if (!row) return
    if (row.replacement && !row.stopped) return
    if (row.handoff && (!row.handoff.superseded || disputedReviewInput(row))
      && this.current(row) && !row.stopped) {
      try { await this.recoverHandoff(name) } catch (error) {
        if (this.isLifecycleStopping(error)) return
        if ((this.store.get(name)?.handoff?.retryAt ?? 0) <= Date.now()) this.failedHandoff(name, error)
      }
      return
    }
    // Human cancellation drains the fixed binding even if a continuation's query/stop was interrupted or is still awaiting IPC.
    if ((row.retryAt ?? 0) > Date.now()) return
    const poll = row.parallelTarget && !row.stopped ? { group: this.name(row.request.parentTicketId, row.request.parentAssignmentId) } : undefined
    if (poll) {
      if (this.preparing.has(poll.group) || row.reviewId && this.entriesFor(row.request.parentTicketId, row.request.parentAssignmentId)
        .some(entry => entry.row.handoff && !entry.row.handoff.superseded)) return
      this.parallelPolls.add(poll)
    }
    const superseded = (binding: Binding) => this.pollSuperseded(binding) || !!poll && !this.parallelPolls.has(poll)
    // Reload unconditionally after IPC. Between synchronous checks, a local update, foreign
    // commit or open transaction forces another read, including before applying a late reply.
    let version: symbol | undefined
    const reload = () => {
      version = this.store.committedVersions()?.row('kv', name)
      return this.store.get(name)!
    }
    const refresh = () => version && version === this.store.committedVersions()?.row('kv', name) ? row : reload()
    try {
      const ticket = this.current(row)
      if (ticket && this.waitingForReview(row, ticket)) return
      if (ticket && this.canWaitForParallelSiblings(row, ticket)) { this.recoverParallel(name); return }
      if (row.finished) return
      // A conflicting participant list suspends authority but does not cancel a subscription.
      // Recheck after IPC, without delaying the stop of an ended or cancelled assignment.
      if (ticket && row.supply && !row.stopped && this.hasTargetConflict(ticket)) return
      if ((!ticket || row.supply && !this.coordination?.needed(row)) && !row.stopped) {
        if (ticket && row.supply) row.supply.withdrawn = true
        row.stopped = true
        this.saveBinding(name, row)
      }
      const grantName = targetGrants(key(row.request.parentTicketId, row.request.targetInstanceId))
      const grantVersion = this.store.committedVersions()?.row('kv', grantName), generation = this.capabilityGeneration
      let snapshot = await this.send({ ...row.request, operation: 'query', commandId: key(row.request.delegationId, 'query'), text: undefined })
      row = reload()
      if (superseded(row)) return
      this.verify(row, snapshot)
      const owner = this.current(row)
      if (row.supply && owner && !row.stopped) {
        if (this.hasTargetConflict(owner)) return
        const target = this.config.delegationTargets?.find(t => t.instanceId === row.request.targetInstanceId)
        if (!target || !row.request.tools.every(tool => this.targetTools(owner, target).includes(tool))) {
          row.supply.failure = '补件部门授权已变更，已停止补件。'
          row.stopped = true
        } else if (!this.coordination?.needed(row)) { row.supply.withdrawn = true; row.stopped = true }
      }
      if (!owner || row.stopped) { row.stopped = true; this.saveBinding(name, row) }
      // Query before every possible submit: a lost acknowledgement never creates another task.
      if (row.stopped && this.missingBeforeSubmit(row, snapshot)) {
        this.store.atomic(() => {
          delete row.preflightBlocked
          row.snapshot = this.stoppedSnapshot(row, snapshot)
          row.finished = true
          settleStoppedHelp(row)
          this.saveBinding(name, row)
          if (row.supply) this.coordination?.complete(row)
        })
        return
      }
      const submitting = snapshot.status === 'missing' && !row.stopped
      if (submitting) {
        if (!owner || this.frozen()) return
        const pending = row, targetId = pending.request.targetInstanceId
        const checkSupply = (active: Ticket) => {
          if (!row.supply) return row.request
          const target = this.config.delegationTargets?.find(t => t.instanceId === targetId)
          const requester = this.coordination?.requester(row)
          if (!target || !this.ready(targetId) || !requester
            || !this.engine.router.authorizeHelp(active, row.request.parentAssignmentId)
            || !row.request.tools.every(tool => this.targetTools(active, target).includes(tool)))
            throw new Later('Supplemental producer is no longer ready or authorized')
          return requester.request
        }
        if (!this.authorizeDispatch(owner, latestAssignment(owner)!, checkSupply(owner))) return
        // A crash can leave the attempt marker set before transport. Inspect every missing child,
        // then recheck ownership and cancellation without holding a transaction across host IPC.
        const inspect = this.config.inspectSubmission
        const inspected = inspect ? await inspect(owner, targetId) : undefined
        // Admission and transport can be separated by a restart. A missing child still requires
        // a fresh remote read before the first submit, even when a peer already started work.
        const coordinates = pending.request.taskContext?.materialRequirements?.flatMap(item => item.codeCoordinates ?? [])
        let observation: PreflightRead | undefined
        if (!pending.supply && this.needsPreflight(owner, this.targets(owner), pending.request)) {
          observation = await this.readPreflight(owner, latestAssignment(owner)!, coordinates)
        }
        const allowed = this.store.atomic(() => {
          row = reload()
          if (superseded(row) || row.stopped || this.frozen() || row.submitAttempted !== pending.submitAttempted
            || row.parallelTarget !== pending.parallelTarget || fingerprint(row.request) !== fingerprint(pending.request)) return
          const active = this.current(row)
          if (!active || active.decisionId !== owner.decisionId) return
          // Check the supplier's own tools and the requesting participant's committed stage.
          const dispatch = checkSupply(active)
          if (inspect && !inspected?.has(targetId)) return false
          if (!this.narrowPending(name, row, active, inspected)) return false
          if (!this.authorizeDispatch(active, latestAssignment(active)!, dispatch)) return
          if (!row.supply) {
            const assignment = latestAssignment(active)!
            const targets = this.targets(active)
            const preflight = this.checkPreflight(active, assignment, targets, observation, coordinates, row.request)
            if (!preflight.ok) throw new PreflightBlockedError(formatPreflightBlocked(preflight.reason))
            const { candidates } = preflight
            if (candidates && !assignment.verificationCandidates) {
              assignment.verificationCandidates = candidates
              this.store.tickets.save(active)
            }
          }
          delete row.preflightBlocked
          row.submitAttempted = true
          this.store.setIfChanged(name, row)
          return true
        })
        if (allowed === false) throw new Later(TOOLS_UNAVAILABLE)
        if (!allowed) return
        snapshot = await this.send(row.request)
        row = reload()
        if (superseded(row)) return
        this.verify(row, snapshot)
      }
      row = refresh()
      if (superseded(row)) return
      if (row.stopped) {
        const request: DelegationRequest = { ...row.request, operation: 'stop', commandId: key(row.request.delegationId, 'stop'), text: 'Parent ended this assignment. Stop this delegated task.' }
        snapshot = await this.send(request)
        row = reload()
        if (superseded(row)) return
        this.verify(row, snapshot, 'stop')
        delete row.preflightBlocked
        row.snapshot = snapshot
        this.stoppedSnapshot(row, snapshot)
        row.finished = true
        settleStoppedHelp(row)
        if (row.handoff) row.handoff = { ...row.handoff, stopping: false, stopped: snapshot, error: undefined, retryAt: undefined }
      } else {
        const current = this.current(row)
        if (!current || row.supply && this.hasTargetConflict(current)) return
        if (current.undelivered.length) this.store.atomic(() => {
          this.controls(row, current, snapshot, 'send')
          this.store.setIfChanged(name, row)
        })
        if (snapshot.ticketId) for (const id of Object.keys(row.commands)) {
          row = refresh()
          if (superseded(row)) return
          const command = row.commands[id]
          if (!command || command.settled) continue
          if (snapshot.receipts[command.request.commandId] === 'applied') continue
          if (row.parallelTarget && command.request.operation === 'append' && !command.request.help && command.inputId
            && (snapshot.receipts[id] === 'conflict' || !snapshot.receipts[id] && (command.appendAttempt === 'queued'
              ? this.skipAppend(row, current, snapshot, command.inputId) : closedForAppend(row, snapshot)))) continue
          if (command.request.help && (!snapshot.help?.requests.some(req => req.id === command.request.help!.id
            && req.revision === command.request.help!.revision && req.assignmentId === command.request.help!.assignmentId
            && req.status === 'open') || snapshot.receipts[command.request.commandId])) continue
          if (command.request.operation === 'note' && !acceptsNote(snapshot)) continue
          if (command.request.operation === 'append' && command.request.commandId.startsWith(notePrefix)) continue
          if (this.frozen()) break
          const owner = this.current(row)
          if (row.stopped || !owner) break
          if (command.request.operation === 'answer') {
            // A response to an earlier control in this batch can also have changed the question.
            // Never replay a recorded command. apply() reconciles it from the latest receipts.
            if (snapshot.receipts[id] || !sameQuestion(row, snapshot) || command.request.questionId !== row.question?.childId) continue
            const { input, parentId } = this.answerInput(row, owner, command)
            if (parentId !== row.question?.parentId || owner.attention?.id !== parentId
              || owner.attention.answeredBy?.triggerId !== input.triggerId || !owner.undelivered.includes(input.id)) continue
          }
          if (command.request.help && !this.coordination?.maySend(row, command.request.commandId)) continue
          // Commit the attempt before IPC. After a lost reply or restart a
          // retry can only replay a receipt whose original timing is unknown.
          const firstAppend = row.parallelTarget && command.appendAttempt === 'queued' && command.inputId
            && command.request.operation === 'append' && !command.request.help && !snapshot.receipts[id]
            && command.request.commandId === id && id === key(row.request.delegationId, 'input', command.inputId)
          if (firstAppend) {
            command.appendAttempt = 'sent'
            this.store.setIfChanged(name, row)
          }
          snapshot = await this.send(command.request)
          row = reload()
          if (superseded(row)) return
          this.verify(row, snapshot)
          const saved = row.commands[id]
          if (firstAppend && saved?.appendAttempt === 'sent' && !saved.settled && saved.inputId === command.inputId
            && snapshot.receipts[id] === 'conflict' && closedForAppend(row, snapshot)
            && fingerprint(saved.request) === fingerprint(command.request)) {
            saved.appendAttempt = 'terminal-conflict'
            this.store.setIfChanged(name, row)
          }
        }
        // A stop during control delivery fences late reports as well.
        row = refresh()
        if (superseded(row) || row.stopped) return
        this.store.atomic(() => {
          // Do not mark a late terminal snapshot finished while delivery is suspended.
          const current = row.supply && this.current(row)
          if (current && this.hasTargetConflict(current)) return
          delete row.preflightBlocked
          this.apply(row, snapshot)
          this.saveBinding(name, row)
          if (row.supply && row.finished) this.coordination?.complete(row)
        })
      }
      this.store.atomic(() => {
        if (row.stopped || row.error !== undefined || row.retryAt !== undefined || row.failures !== undefined) {
          delete row.error; delete row.retryAt; delete row.failures
          this.saveBinding(name, row)
        }
        if (row.supply) this.coordination?.complete(row)
        else if (!row.stopped) this.recoverUndeliveredAppend(row, snapshot)
      })
      if (grantVersion) {
        const grant = { name: grantName, version: grantVersion, generation }
        if (row.question && snapshot.status === 'blocked' && snapshot.question) this.waitForAnswer(name, grant)
        else if (progress && (snapshot.status === 'running' || snapshot.status === 'pending' && !submitting)) {
          const version = this.store.committedVersions()?.row('kv', name)
          if (version) progress.push({ name, grant, previous, version, since: Date.now() })
        }
      }
    } catch (error) {
      if (this.isLifecycleStopping(error)) return
      const latest = this.store.get(name)!
      if (superseded(latest)) return
      const message = String(error), ticket = this.current(latest)
      const assignment = ticket && latestAssignment(ticket), report = assignment?.report
      const preflightBlock = error instanceof PreflightBlockedError ? error.message : undefined
      const siblingPreflight = ticket && assignment ? activePreflightBlock(this.entriesFor(ticket.id, assignment.id), name) : undefined
      const effectivePreflight = preflightBlock ?? siblingPreflight
      const summary = effectivePreflight ?? (error instanceof Later && error.message === TOOLS_UNAVAILABLE ? error.message : TRANSPORT_UNAVAILABLE)
      const priorWasPreflight = report?.state === 'blocked' && isPreflightBlocked(report.summary)
      const replacePreflight = Boolean(effectivePreflight && report?.summary !== effectivePreflight
        || !effectivePreflight && priorWasPreflight)
      const preserve = assignment?.resultReviews?.at(-1)?.decision?.kind === 'accept'
        || report && ['blocked', 'failed'].includes(report.state) && report.summary !== TRANSPORT_UNAVAILABLE && !replacePreflight
      if (ticket && !latest.supply && !preserve && (latest.error !== message || replacePreflight))
        this.report(ticket, { state: 'blocked', summary })
      delete latest.reportHash
      const failures = (latest.failures ?? 0) + 1
      const updated = { ...latest, error: message, failures, retryAt: Date.now() + Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5)) }
      if (preflightBlock !== undefined) updated.preflightBlocked = preflightBlock
      else delete updated.preflightBlocked
      this.store.setIfChanged(name, updated)
    } finally {
      if (poll) this.parallelPolls.delete(poll)
    }
  }
  /** Late replies from ordinary polling cannot deliver inputs or overwrite another operation's cleanup proof. */
  private pollSuperseded(row: Binding): boolean {
    return !row || !!row.finished || (!row.stopped && (!!row.replacement || !!row.handoff))
  }
  list() { return this.store.keys(outgoing).map(name => this.store.get(name)!) }
  /** Give the Router verified admission facts separately from the producer's free-form error. */
  failedAdmissions(ticket: Ticket, assignment: Assignment) {
    return this.entriesFor(ticket.id, assignment.id).flatMap(({ row }) => {
      const { snapshot, request } = row
      if (!snapshot || row.error || request.parentDecisionId !== ticket.decisionId || !failedSubmission(row, snapshot)) return []
      this.verify(row, snapshot)
      return [{ instance_id: snapshot.childInstanceId, submit_receipt: snapshot.receipts[request.commandId],
        child_ticket_created: false, worker_consumed_input: false, stop_confirmed: row.handoff?.stopped?.executionStopped === true }]
    })
  }
  results(ticketId: string): DelegationSnapshot[] {
    const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
    if (!assignment) return []
    const entries = this.entriesFor(ticketId, assignment.id)
    if (!entries.length) return []
    const snapshots: DelegationSnapshot[] = []
    for (const e of entries) {
      if (!e.row.snapshot) continue
      this.verify(e.row, e.row.snapshot)
      snapshots.push(e.row.snapshot)
    }
    return snapshots
  }
  /** Build coverage from fixed bindings in target order. Never infer identities or status from report prose. */
  reviewProducers(ticket: Ticket, assignment: Assignment, review: ResultReview): ReviewCoverage {
    const entries = this.entriesFor(ticket.id, assignment.id)
    if ((assignment.executionTargets?.length ?? 0) < 2 && entries.length < 2) {
      const row = entries[0]?.row
      if (row?.snapshot) this.verify(row, row.snapshot)
      const instanceId = assignment.executionTarget
      if (instanceId && this.parallelMember(ticket, instanceId)) {
        if (!row?.snapshot || row.parallelTarget || row.supply || entries[0]!.name !== this.rowKey(row)
          || row.request.parentTicketId !== ticket.id || row.request.parentAssignmentId !== assignment.id
          || row.request.parentDecisionId !== ticket.decisionId || row.request.targetInstanceId !== instanceId
          || this.evidence(row.snapshot) !== review.evidenceRef)
          throw new Error('Individual review no longer matches the original parallel target and its latest report')
        const status = row.snapshot.status
        return { producer_state: status,
          rework_producer: { instanceId, status, evidenceRef: review.evidenceRef, read: `ticket/${ticket.id}/review/${review.id}` },
          ...(status === 'completed' && { rework_rule: 'This parallel target completed its individual check. To repeat it, supply rework using the latest rework_producer instanceId and evidenceRef as instance_id and evidence_ref, plus reason and detail for the changed version, failed check or unmet requirement.' }) }
      }
      return { producer_state: row?.snapshot?.status ?? assignment.report?.state }
    }
    const targets = assignment.executionTargets ?? entries.map(({ row }) => row.request.targetInstanceId)
    if (targets.length !== entries.length || new Set(targets).size !== entries.length || this.combinedEvidence(entries) !== review.evidenceRef)
      throw new Error('Parallel review no longer matches the full set of producer results')
    let offset = 0
    const parallel_producers = entries.map(({ name, row }, index) => {
      const { snapshot, request } = row
      if (!snapshot || name !== this.rowKey(row) || request.parentTicketId !== ticket.id || request.parentAssignmentId !== assignment.id
        || request.parentDecisionId !== ticket.decisionId || request.targetInstanceId !== targets[index] || row.parallelTarget !== request.targetInstanceId)
        throw new Error('Parallel review does not match its fixed assignment')
      this.verify(row, snapshot)
      const instanceId = snapshot.childInstanceId, { heading, body } = parallelSection(snapshot)
      if (!review.summary.startsWith(heading + body + '\n\n', offset)) throw new Error('Parallel report section changed')
      const start = offset + heading.length, end = start + body.length
      offset = end + 2
      return { instanceId, organizationName: this.config.delegationTargets?.find(target => target.instanceId === instanceId)?.organizationName,
        status: snapshot.status, ticketId: snapshot.ticketId ?? null, assignmentId: snapshot.assignmentId ?? null,
        evidenceRef: this.evidence(snapshot), read: `ticket/${ticket.id}/review/${review.id}`,
        preview: body.slice(0, safeEnd(body, 0, 600)), chars: body.length, summary_range_utf16: [start, end] }
    })
    const producer_state = parallel_producers.every(item => item.status === 'completed') ? 'completed'
      : parallel_producers.some(item => item.status === 'failed' || item.status === 'stopped') ? 'failed' : 'blocked'
    return { producer_state, parallel_producers,
      rework_rule: 'Read each parallel_producers entry and its full report. Each summary_range_utf16 is [start,end) in the decoded review.summary. An unseen result is not missing. When repeating a completed target, give rework with instance_id, evidence_ref from evidenceRef, reason and detail specifying the changed version, failed check or unmet acceptance condition.' }
  }
  result(ticketId: string): DelegationSnapshot | undefined {
    const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
    if (!assignment) return
    const entries = this.entriesFor(ticketId, assignment.id)
    if (!entries.length || entries.some(e => !e.row.snapshot)) return
    for (const e of entries) this.verify(e.row, e.row.snapshot!)
    if (entries.length === 1) return entries[0]!.row.snapshot
    return entries.find(e => e.row.snapshot!.status !== 'completed')?.row.snapshot ?? entries[0]!.row.snapshot
  }
  workerDecisions(ticketId: string) {
    return bindingsFor(this.store, ticketId).flatMap(row => {
      if (row.supply || !row.snapshot?.workerDecisions?.length) return []
      this.verify(row, row.snapshot)
      return verifiedWorkerDecisions(row.snapshot)
    })
  }
  requireCompletedReview(ticket: Ticket, assignment: Assignment) {
    const rows = this.entriesFor(ticket.id, assignment.id)
    if (!rows.length || rows.length !== this.targets(ticket, assignment).length || !this.helpReady(ticket, assignment, true)
      || rows.some(({ row }) => row.error || row.stopped || row.request.parentDecisionId !== ticket.decisionId
        || row.snapshot?.status !== 'completed' || disputedInput(row, row.snapshot))) throw new Error('请先处理各部门尚未交回的工作或求助')
  }
  verifyStoppedResult(ticket: Ticket, assignment: Assignment, review: { id: string; evidenceRef: string }) {
    const rows = this.entriesFor(ticket.id, assignment.id)
    if (!rows.length || this.combinedEvidence(rows) !== review.evidenceRef || rows.length !== this.targets(ticket, assignment).length
      || rows.some(({ row }) => row.error || row.stopped || row.snapshot?.status !== 'completed' || disputedReviewInput(row)
        || !row.snapshot.executionStopped || !row.handoff?.stopped?.executionStopped || row.handoff.stopping || row.handoff.superseded || row.handoff.error
        || row.handoff.reviewId !== review.id || row.handoff.evidenceRef !== review.evidenceRef))
      throw new Error('请先核实全部交付部门的实际作业已结束，报告版本与当前指派一致')
  }
  private activeProducerEntries(ticket: Ticket) {
    // A rework request retires that department's prior evidence immediately,
    // including while the replacement is blocked. Unchanged siblings keep
    // their completed observations. SQLite row order is not the round order.
    const latest = latestAssignment(ticket)
    const rounds = new Map<string, number>()
    const active = new Map<string, number>()
    for (const [index, item] of ticket.assignments.entries()) {
      if (item !== latest && item.endedReason !== 'continuedAfterReview') continue
      rounds.set(item.id, index)
      const targets = this.targets(ticket, item)
      for (const id of targets.length ? targets : [this.config.instanceId]) active.set(id, index)
    }
    const entries: { producer: { instanceId: string; ticketId: string; assignmentId: string }; path?: DelegationLink[]; round: number }[] = []
    for (const row of bindingsFor(this.store, ticket.id)) {
      const round = rounds.get(row.request.parentAssignmentId)
      if (documentWork(row.request.delegatedWork) || row.supply || row.error || row.stopped || row.snapshot?.status !== 'completed'
        || row.request.parentDecisionId !== ticket.decisionId || round === undefined
        || row.request.parentAssignmentId !== latest?.id && !row.handoff?.stopped?.executionStopped) continue
      this.verify(row, row.snapshot)
      const paths = [...verifiedCurrentLineages(row.snapshot), ...verifiedProducerLineages(row.snapshot)]
      for (const path of paths) {
        const leaf = path.at(-1)
        if (!leaf || paths.some(other => other.some(step => step.parentTicketId === leaf.childTicketId
          && step.parentAssignmentId === leaf.childAssignmentId && step.parentInstanceId === leaf.childInstanceId))) continue
        // A nested department may also be reached through a coordinator.
        active.set(leaf.childInstanceId, Math.max(round, active.get(leaf.childInstanceId) ?? -1))
        entries.push({ producer: { instanceId: leaf.childInstanceId, ticketId: leaf.childTicketId, assignmentId: leaf.childAssignmentId },
          path, round })
      }
    }
    for (const item of ticket.assignments) {
      const round = rounds.get(item.id)
      if (round === undefined || this.remote(ticket, item)) continue
      const review = item.resultReviews?.at(-1)
      if (!review || review.evidenceRef !== key('local-result', item.id, 'ready', review.summary, '')
        || item.report?.state === 'blocked' || item.report?.state === 'failed') continue
      entries.push({ producer: { instanceId: this.config.instanceId, ticketId: ticket.id, assignmentId: item.id }, round })
    }
    return entries.filter(item => active.get(item.producer.instanceId) === item.round)
  }
  producerLineages(ticketId: string): DelegationLink[][] {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket) return []
    const paths = this.activeProducerEntries(ticket).flatMap(entry => entry.path ? [entry.path] : [])
    return [...new Map(paths.map(path => [fingerprint(path), path])).values()]
  }
  businessProducers(ticket: Ticket) {
    const current = this.activeProducerEntries(ticket).map(entry => entry.producer)
    return [...new Map(current.map(item => [fingerprint(item), item])).values()]
  }
  decisionLineages(ticketId: string) {
    const paths = bindingsFor(this.store, ticketId).flatMap(row => {
      if (row.supply || !row.snapshot?.workerDecisions?.length) return []
      this.verify(row, row.snapshot)
      const decisions = verifiedWorkerDecisions(row.snapshot)
      return [...verifiedCurrentLineages(row.snapshot), ...verifiedDecisionLineages(row.snapshot)].filter(path => {
        const leaf = path.at(-1)!
        return decisions.some(item => item.instanceId === leaf.childInstanceId && item.ticketId === leaf.childTicketId
          && item.assignmentId === leaf.childAssignmentId)
      })
    })
    return [...new Map(paths.map(path => [fingerprint(path), path])).values()]
  }
  /** Only the receiving assignment's current grants may outlive a producer. */
  private listFinalizedArtifacts(ticket: Ticket) {
    const assignment = latestAssignment(ticket)
    if (!assignment || !this.config.materialGrants || !liveTicket(ticket) || assignment.state === 'ended') return []
    return listFinalizedArtifacts(this.config.materialGrants, {
      receiver: this.config.instanceId, ticketId: ticket.id, assignmentId: assignment.id,
    })
  }
  hasDelegatedArtifacts(ticketId: string) {
    return bindingsFor(this.store, ticketId).some(row => !row.supply && Boolean(row.snapshot?.artifacts?.length))
  }
  artifactLineages(ticketId: string) {
    const granted = this.config.materialGrants && this.artifacts(ticketId)
    const paths = bindingsFor(this.store, ticketId).filter(row => !row.supply && row.snapshot).flatMap(row => {
      this.verify(row, row.snapshot!)
      const snapshot = row.snapshot!, artifacts = granted ?? verifiedDelegationArtifacts(snapshot)
      return [...verifiedCurrentLineages(snapshot), ...verifiedArtifactLineages(snapshot)].filter(path => {
        const leaf = path.at(-1)
        return leaf && artifacts.some(item => item.instanceId === leaf.childInstanceId && item.ticketId === leaf.childTicketId
          && (!granted || item.assignmentId === leaf.childAssignmentId))
      })
    })
    return [...new Map(paths.map(path => [fingerprint(path), path])).values()]
  }
  private static isInactiveConsumerGrantError(error: unknown) {
    const code = (error as { code?: unknown } | undefined)?.code
    return code === 'MATERIAL_DENIED' || code === 'TICKET_STOP_FENCED'
  }
  artifacts(ticketId: string, releasedOnly = false, onGrantUnavailable?: () => void): VerifiedArtifact[] {
    const artifacts = new Map<string, VerifiedArtifact>()
    const ticket = this.config.materialGrants && this.store.tickets.get(ticketId)
    if (this.config.materialGrants && !ticket) return []
    let finalized: ReturnType<DelegationExecutor['listFinalizedArtifacts']> | undefined
    if (ticket) {
      try { finalized = this.listFinalizedArtifacts(ticket) }
      catch (error) {
        if (!onGrantUnavailable || !DelegationExecutor.isInactiveConsumerGrantError(error)) throw error
        onGrantUnavailable()
        finalized = []
      }
    }
    for (const { row } of bindingEntriesFor(this.store, ticketId, 'rowid')) {
      const snapshot = row.snapshot
      if (row.supply || !snapshot) continue
      if (!finalized && releasedOnly && (snapshot.status !== 'completed' || !(snapshot.executionStopped || row.handoff?.stopped?.executionStopped))) continue
      this.verify(row, snapshot)
      const reported = verifiedDelegationArtifacts(snapshot)
      if (!finalized) {
        for (const artifact of reported) artifacts.set(artifact.url, artifact)
        continue
      }
      if (ticket?.decisionId !== row.request.parentDecisionId || !ticket.assignments.some(a => a.id === row.request.parentAssignmentId)) continue
      const sources = [snapshot, ...[...verifiedCurrentLineages(snapshot), ...verifiedArtifactLineages(snapshot)]
        .map(path => path.at(-1)!).map(leaf => ({ childInstanceId: leaf.childInstanceId, ticketId: leaf.childTicketId,
          assignmentId: leaf.childAssignmentId }))]
      for (const artifact of finalized) {
        const { instanceId, ticketId, assignmentId, version } = artifact
        if (!sources.some(item => item.childInstanceId === instanceId && item.ticketId === ticketId && item.assignmentId === assignmentId)) continue
        const path = version.path.split('/').map(encodeURIComponent).join('/')
        const url = `/jarvis/api/system/${encodeURIComponent(instanceId)}/artifacts/${encodeURIComponent(ticketId)}/@version/${encodeURIComponent(assignmentId)}/${version.bundle}/${path}`
        const title = reported.find(item => item.url === url)?.title ?? version.path
        artifacts.set(url, VerifiedArtifactSchema.parse({ ...artifact, title, url, downloadUrl: url + '?download=1' }))
      }
    }
    return [...artifacts.values()]
  }
}
