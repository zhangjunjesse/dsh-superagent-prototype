/** Work identities and decisions are supplied by the owner of the original Engine command. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { key, reportReference, type Assignment, type Reply, type ResultReview, type Ticket } from '../core/index.ts'
import { assignmentTargets, delegatedDocumentHandoff, delegatedWorkOf, designDigest, DesignApprovalSchema, documentWork, matchesDelegatedWork,
  type DelegatedWork, type DesignApproval } from '../core/delegated-work.ts'
import { dispatchAcceptance } from '../core/dispatch.ts'
import { matchesReviewedContent } from '../core/result-reviews.ts'
import { currentRouterRequest, matchesRetryRelay, type RouterFailureCode, type RouterRecovery, type RouterRequestIdentity,
  type RouterRequestRecord, type RouterTurnFailure } from '../core/router-recovery.ts'
import { family, record } from '../kv.ts'
import type { Store } from './store.ts'
import { ResolveHelpSchema } from './help.ts'
import { workerDecisionHistory } from './worker-decisions.ts'
import { verifiedCurrentLineages, verifiedDecisionLineages, verifiedWorkerDecisions } from '../process-runtime/delegation-contract.ts'
import { commandIndex, incoming as submissions, matchesDelegationCommand, verifiedDelegationSubmission } from '../process-runtime/delegation-submission.ts'
import { delegationTaskContext } from '../sources/delegation-context.ts'
import type { DelegationBinding } from '../process-runtime/delegation-executor.ts'
import { isPullTicket } from '../process-runtime/pull-policy.ts'

export interface TaskRiskInput {
  text?: string
  planFirst?: boolean
  requirePlan?: boolean
  requiresDesignReview?: boolean
  readOnly?: boolean
  newFeature?: boolean
  production?: boolean
  destructive?: boolean
  securitySensitive?: boolean
}
export interface TaskRiskProfile {
  tier: 'trivial_readonly' | 'standard_change' | 'high_risk_prod'
  change: 'read' | 'maintenance' | 'feature' | 'high_risk'
  planFirst: boolean
  requiresDesignReview: boolean
  firstStage: 'planning' | 'execution'
  maxInitialTargets: number
}

/** Preferences constrain the first step, including for a read. Risk never supplies permission to write or publish. */
export function evaluateTaskRiskProfile(input: TaskRiskInput): TaskRiskProfile {
  const text = (input.text ?? '').normalize('NFKC')
  let requested = false
  if (input.planFirst || input.requirePlan || input.requiresDesignReview) requested = true
  else requested = /先(?:给我|让我|提供|提交|看|出|写|做|拟|列|给|设计|评审|确认|一份|一个|一下|个|份|把|\s)*(?:方案|计划|设计稿)|(?:方案|设计).{0,8}(?:确认|通过|评审)后再|\b(?:plan|proposal|design) first\b|\b(?:plan|proposal|design) before\b/i
    .test(text.replace(/(?:不需要|不用|不必|不要|无需)先.{0,8}?(?:方案|设计|计划)/g, ''))
  const review = input.requiresDesignReview || /(?:独立|单独)(?:审查|评审|审核)(?:设计|方案)|(?:设计|方案)(?:需|要)?独立评审|\bindependent design review\b/i.test(text)
  const explicitChange = text.replace(/(?:无需|不用|不必|不得|不要|禁止|不)(?:做任何|做|再)?(?:改动|修改|写入|更改|改|部署|发布|上线|执行)|\b(?:do not|don't|without) (?:edit|modify|change|write|deploy)\b/gi, '')
  const feature = input.newFeature || /新(?:增|功能|建)|开发.{0,8}功能|\b(?:new feature|implement|add)\b/i.test(explicitChange)
  const high = input.production || input.destructive || input.securitySensitive ||
    /上线|部署|发布到|生产(?:环境|库|数据).{0,12}(?:写入|变更|修改|删除|回滚)|(?:改|写入|变更|删除|清空|回滚).{0,10}(?:线上|生产|权限|凭据|密钥)|(?:数据(?:库)?|表结构)迁移|迁移(?:生产|数据)|删库|清空数据|\b(?:deploy|rollout|drop table|database migration|rotate (?:keys|credentials)|(?:change|delete|update|write to|release to) (?:production|prod|permissions))\b/i.test(explicitChange)
  const writes = /修改|改动|更改|调整|修复|修正|写入|删除|更新|提交|推送|重构|\b(?:write|edit|modify|change|fix|delete|remove|update|push|commit|refactor)\b/i.test(explicitChange)
  const read = !feature && !writes && (input.readOnly ?? /只读|仅(?:查|看|分析)|查看|检查|核对|解释|总结|查阅|查询|读取|列出|分析|\b(?:read[- ]only|read|inspect|explain|summarize|list|look up)\b/i.test(text))
  const planFirst = !!(requested || review || high || feature)
  return { tier: high ? 'high_risk_prod' : read ? 'trivial_readonly' : 'standard_change',
    change: high ? 'high_risk' : feature ? 'feature' : read ? 'read' : 'maintenance',
    planFirst, firstStage: planFirst ? 'planning' : 'execution', requiresDesignReview: !!(high || review),
    maxInitialTargets: read || planFirst ? 1 : 8 }
}

type Storage = Pick<Store, 'get' | 'set' | 'delete' | 'atomic' | 'keys'>
const identifier = z.string().min(1).max(200).refine(s => s.trim() === s && s.isWellFormed() && !/[\u0000-\u001f]/u.test(s))
const seq = z.number().int().positive().safe()
const decisionSchema = z.strictObject({
  id: identifier, kind: z.enum(['dispatch', 'review', 'material_fallback']),
  outcome: z.enum(['accepted', 'rejected', 'deferred', 'continue', 'fallback']),
  summary: z.string().trim().min(1), ticketId: identifier.optional(), assignmentId: identifier.optional(),
  stage: z.enum(['planning', 'design_review', 'execution']).optional(),
  targets: z.array(identifier).min(1).max(8).optional(), evidenceRef: identifier.optional(),
  planEvidenceId: identifier.optional(), reviewerInstanceId: identifier.optional(),
  reviewDecisionId: identifier.optional(), nextAssignmentId: identifier.optional(),
  routerRequestSeq: seq.optional(),
})
export type RouterDecision = z.input<typeof decisionSchema>
const entrySchema = decisionSchema.extend({ instanceId: identifier, workRef: identifier, ordinal: seq, at: z.iso.datetime() })
export type DecisionEntry = z.output<typeof entrySchema>
const entries = family<DecisionEntry>('router:decision:')
const ordinals = family<number>('router:decision-order:')
const order = family<string>('router:decision-id:')
const veto = family<string>('router:decision-veto:')
const limit = 8192
const isVeto = (d: RouterDecision) => d.outcome === 'rejected' || d.outcome === 'continue'
const increment = (n: number | undefined) => seq.parse(z.number().int().nonnegative().safe().parse(n ?? 0) + 1)

/** Immutable, ordered history in the same SQLite transaction as each dispatch, review or material decision. */
export class DecisionLedger {
  constructor(private readonly store: Storage, private readonly instanceId: string) { identifier.parse(instanceId) }

  dispatch(workRef: string, decisionId: string): DecisionEntry | undefined {
    return DecisionLedger.readDispatch(this.store, this.instanceId, workRef, decisionId)
  }

  /** A historical inspection must not open a second writable Store on another owner's directory. */
  static readDispatch(store: Pick<Storage, 'get'>, instanceId: string, workRef: string, decisionId: string): DecisionEntry | undefined {
    const saved = store.get(entries(key(key(instanceId, workRef), decisionId)))
    if (saved?.kind === 'dispatch' && saved.workRef === workRef && saved.instanceId === instanceId && saved.id === decisionId)
      return entrySchema.parse(saved)
  }

  append(workRef: string, input: RouterDecision): DecisionEntry {
    const instanceId = this.instanceId, scope = key(instanceId, identifier.parse(workRef))
    const decision = decisionSchema.parse(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)))
    const name = key(scope, decision.id)
    return this.store.atomic(() => {
      const saved = this.store.get(entries(name))
      if (saved) {
        const { ordinal, at, ...prior } = entrySchema.parse(saved)
        if (!isDeepStrictEqual(prior, { ...decision, instanceId, workRef })) throw new Error('这个决定已有记录，内容不能更改。')
        return saved
      }
      const ordinal = increment(this.store.get(ordinals(scope)))
      const row = { ...decision, instanceId, workRef, ordinal, at: new Date().toISOString() }
      this.store.set(entries(name), row)
      this.store.set(order(key(scope, String(ordinal))), name)
      this.store.set(ordinals(scope), ordinal)
      if (isVeto(row)) this.store.set(veto(scope), name)
      return row
    })
  }

  /** A compact read includes the most recent veto even if it predates the window. Full history stays available. */
  forWork(workRef: string, recent?: number): DecisionEntry[] {
    const scope = key(this.instanceId, identifier.parse(workRef))
    const last = z.number().int().nonnegative().safe().parse(this.store.get(ordinals(scope)) ?? 0)
    const start = recent === undefined ? 1 : Math.max(1, last - seq.parse(recent) + 1)
    const read = (name: string) => {
      const row = entrySchema.parse(this.store.get(entries(name)))
      if (row.instanceId !== this.instanceId || row.workRef !== workRef || name !== key(scope, row.id))
        throw new Error('这条决定与当前任务不符。')
      return row
    }
    const rows: DecisionEntry[] = []
    const priorVeto = start > 1 && this.store.get(veto(scope))
    if (priorVeto) {
      const row = read(priorVeto)
      if (row.ordinal < start) rows.push(row)
    }
    for (let ordinal = start; ordinal <= last; ++ordinal) {
      const row = read(identifier.parse(this.store.get(order(key(scope, String(ordinal))))))
      if (row.ordinal !== ordinal) throw new Error('任务的决定顺序有误，请核对记录。')
      rows.push(row)
    }
    return rows
  }
}

export interface RouterWork {
  workRef: string
  /** Original authenticated source of a candidate that does not have a ticket yet. */
  delegationTriggerId?: string
  /** Stable logical relay id. Recovery addresses can predate the sequence suffix. */
  requestId: string
  nativeRelayId?: string
  ticketId?: string
  assignmentId?: string
  task: TaskRiskInput
  /** The complete, authorized candidate/review/help card. The brief never replaces it. */
  text: string
}
export interface RouterAttribution {
  instanceId: string
  workRef: string
  ticketId?: string
  assignmentId?: string
  role: 'router'
}
export interface ScopedRouterRequest extends RouterRequestIdentity {
  sessionKey: string
  nativeRequestId: string
  role: 'router'
  attribution: RouterAttribution
  workStateBrief: string
  riskProfile: TaskRiskProfile
  text: string
}
interface WorkState {
  /** Older scopes only have a hashed address and may have to be identified by plan.ticketId. */
  instanceId?: string; workRef?: string
  epoch: number; turns: number; bytes: number; pending?: string
  latestSeq?: number
  planFirst?: boolean; independent?: boolean; singleTarget?: boolean
  /** Frozen with the dispatch. A later change of department roles cannot move design ownership. */
  designOwnerInstanceId?: string
  /** The delegating router must verify the owner's approval, without running its own plan. */
  coordinatorRequiresDesignReview?: boolean
  plan?: { authors: string[]; ticketId?: string; assignmentId?: string; evidenceRef?: string
    reviewerInstanceId?: string; reviewAssignmentId?: string; reviewed?: boolean }
}
// Older request rows predate the persisted native relay address.
const RequestSchema = z.object({ nativeRequestId: z.string().min(1).optional(), watchdogExpired: z.literal(true).optional(),
  resultReplyId: identifier.optional() })
interface Request extends RouterRequestRecord, z.infer<typeof RequestSchema> {
  workRef: string; instanceId: string; digest: string; attempt: 1 | 2; epoch: number
  ticketId?: string; assignmentId?: string
  brief: string; risk: TaskRiskProfile; failure?: RouterFailureCode; decision?: DecisionEntry
}
const serial = record<number>('router:request-seq')
const scopes = family<WorkState>('router:scope:')
const planOwners = family<string>('router:plan-owner:')
const departmentWaits = family<{ ticketId: string; assignmentId: string; decisionId: string }>('process-department:wait:')
// The first single-child selection precedes its outgoing submit. Continuations carry their own fixed targets.
const selections = family<string | { target: string }>('process-delegation:route:')
const outgoing = family<DelegationBinding>('process-delegation:out:')
// Read the original ParentHelp record, including when it has already left the pending index.
const helpRecords = family<{ id: string; ticketId: string; assignmentId: string; decision?: unknown }>('process-delegation:help:')
const requests = family<Request>('router:request:')
const pending = family<RouterRequestIdentity & { workRef: string; instanceId: string }>('router:pending:')

const ownerMismatch = () => new Error('无法核对这项任务的原始派工和方案记录。')

function workScope(store: Store, instanceId: string, workRef: string) {
  const state = store.get(scopes(key(instanceId, workRef)))
  if (state?.instanceId !== undefined && state.instanceId !== instanceId ||
    state?.workRef !== undefined && state.workRef !== workRef) throw ownerMismatch()
  return state
}

function requestForTicket(name: string, row: Request, ticket: Ticket) {
  const decision = row.decision
  const linked = row.ticketId === ticket.id || decision?.id === ticket.decisionId ||
    decision?.ticketId === ticket.id && (decision.kind !== 'dispatch' || decision.outcome === 'accepted' ||
      decision.assignmentId !== undefined)
  // Validate before filtering by namespace. A damaged row can lose every hint
  // about its instance while still naming this ticket or its original decision.
  if (linked && (!identifier.safeParse(row.instanceId).success || !identifier.safeParse(row.requestId).success ||
    name !== requests(key(row.instanceId, row.requestId)) ||
    decision?.instanceId !== undefined && decision.instanceId !== row.instanceId))
    throw ownerMismatch()
  return linked
}

/** A damaged instance field cannot hide a request identified by its address or its decision. */
function belongsToInstance(name: string, row: Request, instanceId: string) {
  const addressed = typeof row.requestId === 'string' && name === requests(key(instanceId, row.requestId))
  if (!addressed && row.instanceId !== instanceId && row.decision?.instanceId !== instanceId) return false
  if (!addressed || row.instanceId !== instanceId ||
    row.decision?.instanceId !== undefined && row.decision.instanceId !== instanceId) throw ownerMismatch()
  return true
}

function persistedRequestRefs(store: Store, instanceId: string, ticket: Ticket) {
  const refs = new Set<string>()
  for (const name of store.keys(requests)) {
    const row = store.get(name)
    if (!row) continue
    // A request created before the ticket may only be linked through the local plan.
    const linked = requestForTicket(name, row, ticket) || !row.ticketId && !row.decision?.ticketId &&
      store.get(scopes(key(instanceId, row.workRef)))?.plan?.ticketId === ticket.id
    if (linked && belongsToInstance(name, row, instanceId)) refs.add(row.workRef)
  }
  return refs
}

/** Engine.routed persists an attach as a routed reason on the original evaluation. */
function genuineFollowup(store: Store, ticket: Ticket, bound: RouterDecision): boolean {
  if (bound.assignmentId || bound.id === ticket.decisionId) return false
  const saved = store.decisions?.get?.(bound.id)
  if (!saved || saved.id !== bound.id || saved.ticketId && saved.ticketId !== ticket.id) return false
  const kind: string = saved.kind
  if (bound.outcome === 'rejected') return kind === 'stop' && saved.ticketId === ticket.id
  return bound.outcome === 'deferred' && (kind === 'attach' ||
    (kind === 'ignore' || kind === 'unavailable') &&
    !!saved.reason?.some(reason => reason.code === 'routed' && reason.values?.ticket === ticket.id))
}

/** Check the address as well as the contents. A damaged dispatch must never look absent.
 * Later rejected or deferred dispatches can legitimately share the ticket ID. */
function originalDispatchRef(store: Store, instanceId: string, ticket: Ticket, refs: ReadonlySet<string>) {
  const direct = new Set([...refs].map(ref => entries(key(key(instanceId, ref), ticket.decisionId))))
  let original: string | undefined
  for (const name of store.keys(entries)) {
    const entry = store.get(name)
    if (!direct.has(name) && entry?.id !== ticket.decisionId &&
      !(entry?.kind === 'dispatch' && entry.outcome === 'accepted' && entry.ticketId === ticket.id)) continue
    if (!entry || original !== undefined || entry.kind !== 'dispatch' ||
      entry.instanceId !== instanceId || entry.ticketId !== ticket.id || entry.id !== ticket.decisionId ||
      !identifier.safeParse(entry.workRef).success || name !== entries(key(key(instanceId, entry.workRef), ticket.decisionId)))
      throw ownerMismatch()
    // Only an accepted ticket with its original department wait can defer dispatch.
    if (entry.outcome !== 'accepted') {
      const owner = workScope(store, instanceId, entry.workRef)?.designOwnerInstanceId
      const first = ticket.assignments[0]
      if (entry.outcome !== 'deferred' || !first || entry.assignmentId !== first.id ||
        owner && owner !== instanceId || !canDeferDispatch(store, ticket)) throw ownerMismatch()
      const wait = store.get(departmentWaits(key('department-wait', instanceId, ticket.id, first.id)))
      if (wait?.ticketId !== ticket.id || wait.assignmentId !== first.id || wait.decisionId !== ticket.decisionId ||
        !first.resultReviews?.some(review => departmentEvidence(first, review))) throw ownerMismatch()
    }
    original = entry.workRef
  }
  return original
}

function canDeferDispatch(store: Store, ticket: Ticket) {
  const decision = store.decisions?.get?.(ticket.decisionId)
  return decision?.kind === 'accept' && decision.ticketId === ticket.id && decision.id === ticket.decisionId &&
    decision.audit?.admission !== 'deterministic'
}

function workHint(store: Store, ticket: Ticket) {
  const source = store.triggers?.get(ticket.origin.triggerId)
  return source?.source === 'jarvis' ? source.meta.workRef : source && key('source-work', source.source, source.id)
}

/** The ordinal index can locate the original work after its dispatch was lost.
 * It recovers obligations only. An index entry never proves approval. */
function decisionIndexWorkRefs(store: Store, instanceId: string | undefined, ticket: Ticket) {
  const addresses = new Set(store.keys(order).map(name => store.get(name)))
  const found: { instanceId: string; workRef: string }[] = []
  for (const name of store.keys(scopes)) {
    const address = key(name.slice(scopes.prefix.length), ticket.decisionId)
    if (!addresses.has(address)) continue
    const state = store.get(name)
    if (!state) throw ownerMismatch()
    // A recovery attestation can bind today's assignment, but cannot change
    // whether the original mandate and scope predate typed delegation.
    const basis = ticket.mandate.basis
    let { instanceId: owner, workRef } = state
    if (owner === undefined && workRef === undefined && state.designOwnerInstanceId === undefined &&
      state.coordinatorRequiresDesignReview === undefined &&
      (basis.via !== 'delegation' || basis.delegation.delegatedWork === undefined)) {
      const original = store.get(entries(address))
      if (original?.kind !== 'dispatch' || original.outcome !== 'accepted' || original.id !== ticket.decisionId ||
        original.ticketId !== ticket.id || !original.assignmentId || original.assignmentId !== ticket.assignments[0]?.id ||
        (basis.via === 'delegation' && original.workRef !== basis.delegation.delegationId))
        throw ownerMismatch()
      owner = original.instanceId
      workRef = original.workRef
    }
    if (!owner || !workRef || !identifier.safeParse(owner).success || !identifier.safeParse(workRef).success ||
      name !== scopes(key(owner, workRef))) throw ownerMismatch()
    if (instanceId === undefined || owner === instanceId) found.push({ instanceId: owner, workRef })
  }
  return found
}

/** Read and write paths must agree on a single work identity. A trigger supplies a
 * lookup hint only, never a replacement for a committed request or delegation. */
function ownerReferences(store: Store, instanceId: string, ticket: Ticket) {
  const basis = ticket.mandate.basis
  const delegated = basis.via === 'delegation' ? basis.delegation.delegationId : undefined
  const bound = store.get(planOwners(key(instanceId, ticket.id)))
  const hint = workHint(store, ticket)
  const refs = persistedRequestRefs(store, instanceId, ticket)
  for (const match of decisionIndexWorkRefs(store, instanceId, ticket)) refs.add(match.workRef)
  if (delegated !== undefined) refs.add(delegated)
  if (bound !== undefined) refs.add(bound)
  let planScope: { name: string; state: WorkState } | undefined
  for (const name of store.keys(scopes)) {
    const state = store.get(name)
    if (state?.plan?.ticketId !== ticket.id) continue
    if (planScope || state.instanceId !== undefined && state.instanceId !== instanceId) throw ownerMismatch()
    planScope = { name, state }
    if (state.workRef !== undefined) refs.add(state.workRef)
  }
  const addresses = new Set(refs)
  if (typeof hint === 'string' && hint) addresses.add(hint)
  const original = originalDispatchRef(store, instanceId, ticket, addresses)
  if (original) refs.add(original)
  const ref = refs.values().next().value
  if (refs.size > 1 || refs.size && !identifier.safeParse(ref).success) throw ownerMismatch()
  if (ref && planScope && planScope.name !== scopes(key(instanceId, ref))) throw ownerMismatch()
  const usableHint = typeof hint === 'string' && hint && (!planScope || planScope.name === scopes(key(instanceId, hint)))
  return { ref, original, bound, delegated, planScope, hint: usableHint ? hint : undefined }
}

/** Verify the Engine acceptance independently of any later router session. */
function engineAcceptance(store: Store, instanceId: string | undefined, ticket: Ticket) {
  const basis = ticket.mandate.basis
  const submission = basis.via === 'delegation' ? store.get(submissions(basis.delegation.delegationId)) : undefined
  const decision = store.decisions?.get?.(ticket.decisionId)
  const triggerId = ticket.origin.triggerId
  const trigger = basis.via === 'delegation' ? store.triggers?.get(triggerId) : undefined
  if (basis.via === 'delegation') {
    const receipt = store.triggers?.disposition?.(triggerId)?.consumption
    const dispatch = trigger?.dispatch
    if (receipt !== undefined || dispatch?.commandId !== undefined) {
      if (receipt?.outcome !== 'applied' || receipt.triggerId !== triggerId || receipt.ticketId !== ticket.id ||
        receipt.decisionId !== ticket.decisionId || dispatch?.commandId !== undefined &&
        (receipt.commandId !== dispatch.commandId || receipt.payloadHash !== dispatch.payloadHash)) throw ownerMismatch()
    }
    if (submission === undefined && (decision?.audit?.admission === 'deterministic' ||
      dispatch?.commandId !== undefined || store.get(commandIndex(triggerId)) !== undefined)) throw ownerMismatch()
  }
  if (!decision) {
    if (submission !== undefined) throw ownerMismatch()
    return
  }
  if (decision.id !== ticket.decisionId || decision.kind !== 'accept' || decision.ticketId !== ticket.id) throw ownerMismatch()
  if (submission !== undefined)
    verifiedDelegationSubmission(store, { ticket, decision }, submission, instanceId ?? submission.request.targetInstanceId)
  const saved = decision.mandate?.basis
  if (basis.via !== 'delegation') {
    if (saved?.via === 'delegation' || decision.audit?.admission === 'deterministic') throw ownerMismatch()
    return decision
  }
  if (saved?.via !== 'delegation' || !Array.isArray(decision.triggerIds) ||
    !decision.triggerIds.includes(ticket.origin.triggerId)) throw ownerMismatch()
  const db = saved.delegation, tb = basis.delegation
  if (db.delegationId !== tb.delegationId || db.parentInstanceId !== tb.parentInstanceId ||
    db.parentTicketId !== tb.parentTicketId || db.parentAssignmentId !== tb.parentAssignmentId ||
    db.parentDecisionId !== tb.parentDecisionId || !isDeepStrictEqual(db.delegatedWork ?? null, tb.delegatedWork ?? null))
    throw ownerMismatch()
  const targets = [instanceId, db.targetInstanceId, tb.targetInstanceId, trigger?.meta.targetInstanceId,
    submission?.request.targetInstanceId].filter(id => id !== undefined)
  if (new Set(targets).size > 1) throw ownerMismatch()
  if (decision.audit?.admission === 'deterministic') {
    const ref = decision.audit.requirementRef
    const sourceTriggerId = trigger && delegationTaskContext(trigger)?.source.triggerId
    if (decision.triggerIds.length !== 1 || typeof ref !== 'string' || !ref.trim() ||
      typeof sourceTriggerId !== 'string' || !sourceTriggerId.trim() || sourceTriggerId !== decision.audit.originalTriggerId ||
      trigger?.id !== ticket.origin.triggerId || trigger.meta.delegationId !== tb.delegationId ||
      trigger.meta.requirementRef !== ref || trigger.dispatch?.payloadHash !== undefined && trigger.dispatch.payloadHash !== ref)
      throw ownerMismatch()
  }
  return decision
}

function persistedOwnerState(store: Store, instanceId: string, ticket: Ticket) {
  const decision = engineAcceptance(store, instanceId, ticket)
  const { ref, original, bound, delegated, hint, planScope } = ownerReferences(store, instanceId, ticket)
  const workRef = ref ?? hint
  const saved = workRef ? workScope(store, instanceId, workRef) : planScope?.state
  // Resolve the upstream owner before checking local stages, including when
  // the scope was first created by a later review of an automatic admission.
  const work = decision?.mandate?.basis.via === 'delegation' && decision.mandate.basis.delegation.delegatedWork
  let state = saved
  if (saved && work && work.kind === 'execution' && delegated && store.get(submissions(delegated)) !== undefined) {
    if (saved.designOwnerInstanceId !== undefined && saved.designOwnerInstanceId !== work.designOwnerInstanceId)
      throw ownerMismatch()
    if (!saved.plan) state = { ...saved, designOwnerInstanceId: work.designOwnerInstanceId }
  }
  if (state?.plan?.ticketId && state.plan.ticketId !== ticket.id) throw ownerMismatch()
  const external = state?.designOwnerInstanceId && state.designOwnerInstanceId !== instanceId
  if (bound && !external && state?.plan?.ticketId !== ticket.id) throw ownerMismatch()
  const dispatch = original ? DecisionLedger.readDispatch(store, instanceId, original, ticket.decisionId) : undefined
  if (original && !dispatch) throw ownerMismatch()
  if (state && external) {
    if (state.plan !== undefined || state.planFirst || state.independent ||
      planningStage(dispatch?.stage) ||
      workRef !== undefined && persistedRequestPlanning(store, instanceId, workRef, ticket)) throw ownerMismatch()
    // A coordinator is the parent's sole target. A delegated execution instead
    // names its upstream design owner, not the worker assigned on this ticket.
    const incoming = delegatedWorkOf(ticket)
    const executionFromOwner = incoming?.kind === 'execution' && incoming.designOwnerInstanceId === state.designOwnerInstanceId
    if (!executionFromOwner) {
      const targets = [state.designOwnerInstanceId], first = ticket.assignments[0]
      if (dispatch?.stage !== undefined || typeof state.coordinatorRequiresDesignReview !== 'boolean' ||
        (bound || original) && !isDeepStrictEqual(dispatch?.targets, targets) ||
        first && !isDeepStrictEqual(assignmentParticipants(store, instanceId, ticket, first), targets) ||
        workRef !== undefined && persistedRequestMatches(store, instanceId, workRef, ticket, row =>
          row.decision?.kind === 'dispatch' && row.decision.id === ticket.decisionId &&
          (row.decision.stage !== undefined ||
            row.decision.targets !== undefined && !isDeepStrictEqual(row.decision.targets, targets)))) throw ownerMismatch()
    }
  }
  if (dispatch) {
    const first = ticket.assignments[0]
    if (dispatch.targets !== undefined && (!first ||
      !isDeepStrictEqual(dispatch.targets, assignmentParticipants(store, instanceId, ticket, first)))) throw ownerMismatch()
    // recordRouterDecision can run before Tickets.create. Only a matching Engine
    // acceptance can authenticate this unassigned, stage-less receipt.
    const unscoped = !bound && !external && dispatch.routerRequestSeq === undefined &&
      dispatch.stage === undefined && dispatch.targets === undefined
    if (unscoped && dispatch.assignmentId === undefined) {
      if (!decision) throw ownerMismatch()
      return { workRef, state }
    }
    if (!dispatch.assignmentId || dispatch.assignmentId !== ticket.assignments[0]?.id) throw ownerMismatch()
    // Automatic leaf admission is the only unscoped receipt with an assignment.
    // A later review may have created a scope but cannot replace its original audit.
    if (unscoped && delegated && decision?.audit?.admission !== 'deterministic') throw ownerMismatch()
  }
  if (!state && ref && !(delegated && !bound && !dispatch) && decision?.audit?.admission !== 'deterministic')
    throw ownerMismatch()
  return { workRef, state }
}

/** The request records the original risk before a dispatch has a ticket ID.
 * A later scope update cannot remove an earlier review requirement. */
function persistedRequestMatches(store: Store, instanceId: string, workRef: string, ticket: Ticket,
  matches: (row: Request) => boolean) {
  let found = false
  for (const name of store.keys(requests)) {
    const row = store.get(name)
    if (row?.workRef === workRef && (requestForTicket(name, row, ticket) || !row.ticketId && !row.decision?.ticketId) &&
      belongsToInstance(name, row, instanceId) && matches(row)) found = true
  }
  return found
}

function planningStage(stage: DecisionEntry['stage']) {
  return stage === 'planning' || stage === 'design_review'
}

function persistedRequestPlanning(store: Store, instanceId: string, workRef: string, ticket: Ticket) {
  return persistedRequestMatches(store, instanceId, workRef, ticket, row => planningStage(row.decision?.stage))
}

function persistedRequestRequiresDesignReview(store: Store, instanceId: string, workRef: string, ticket: Ticket) {
  return persistedRequestMatches(store, instanceId, workRef, ticket, row => row.risk?.requiresDesignReview === true)
}

function requiresPlan(store: Store, instanceId: string, ticket: Ticket, workRef?: string, state?: WorkState) {
  if (state?.designOwnerInstanceId && state.designOwnerInstanceId !== instanceId) return false
  return !!(state?.planFirst || state?.plan?.ticketId === ticket.id ||
    workRef !== undefined && (planningStage(DecisionLedger.readDispatch(store, instanceId, workRef, ticket.decisionId)?.stage) ||
      persistedRequestPlanning(store, instanceId, workRef, ticket) ||
      persistedRequestMatches(store, instanceId, workRef, ticket, row => row.risk?.planFirst === true || row.risk?.firstStage === 'planning')))
}

function recordedDesignReview(store: Store, instanceId: string | undefined, ticket: Ticket, workRef?: string, state?: WorkState) {
  const basis = store.decisions?.get?.(ticket.decisionId)?.mandate?.basis
  const work = basis?.via === 'delegation' ? basis.delegation.delegatedWork : undefined
  return !!(!documentWork(work) && work?.requiresDesignReview || state?.independent || state?.coordinatorRequiresDesignReview ||
    instanceId && workRef && persistedRequestRequiresDesignReview(store, instanceId, workRef, ticket))
}

function assignmentParticipants(store: Store, instanceId: string, ticket: Ticket, assignment: Assignment): string[] {
  const targets = assignmentTargets(assignment, () => {
    const first = store.get(selections(ticket.origin.triggerId))
    return typeof first === 'string' ? first : first?.target
  })
  return !targets.length || targets[0] === 'local' ? [instanceId] : targets
}

/** Apply the same evidence and participant checks at commit and on historical replay. */
function matchesContinuation(instanceId: string, review: ResultReview, next: Assignment, actors: readonly string[]) {
  const decision = review.decision
  if (!next.continuation || typeof review.id !== 'string' || !review.id.trim() ||
    review.id !== next.continuation.reviewId || !identifier.safeParse(review.evidenceRef).success ||
    decision?.kind !== 'continue' || decision.assignmentId !== next.id ||
    typeof decision.instructions !== 'string' || !decision.instructions.trim() ||
    decision.instructions !== next.continuation.instructions) return false
  const { targetInstanceId, targetInstanceIds } = decision
  if (targetInstanceIds !== undefined && (!Array.isArray(targetInstanceIds) ||
    targetInstanceId !== undefined && !isDeepStrictEqual(targetInstanceIds, [targetInstanceId]))) return false
  const targets = targetInstanceIds ?? [targetInstanceId ?? 'local']
  return isDeepStrictEqual(actors, targets.map(target => target === 'local' ? instanceId : target))
}

/** Resolve the exact committed assignment, not the last stage mentioned for the job.
 * Every continuation has two durable halves: Core's review decision and the router entry. */
function committedRoute(store: Store, instanceId: string, ticket: Ticket, assignment: Assignment, workRef: string, history?: DecisionEntry[], legacyCoordinator = false) {
  const assigned = originalAssignment(ticket, assignment)
  const actors = assignmentParticipants(store, instanceId, ticket, assigned)
  if (!assigned.continuation) {
    const dispatch = DecisionLedger.readDispatch(store, instanceId, workRef, ticket.decisionId)
    if (ticket.assignments[0]?.id === assigned.id && dispatch?.assignmentId === assigned.id &&
      dispatch.ticketId === ticket.id && dispatch.outcome === 'accepted' && isDeepStrictEqual(dispatch.targets, actors)) return dispatch
    return
  }
  const previous = ticket.assignments[ticket.assignments.indexOf(assigned) - 1]
  const review = previous?.resultReviews?.at(-1)
  if (previous?.state !== 'ended' || previous.endedReason !== 'continuedAfterReview' ||
    !review || !matchesContinuation(instanceId, review, assigned, actors)) return
  const matches = (history ?? new DecisionLedger(store, instanceId).forWork(workRef)).filter(entry => entry.ticketId === ticket.id &&
    entry.kind === 'review' && entry.outcome === 'continue' && entry.assignmentId === previous.id &&
    (entry.nextAssignmentId === assigned.id || legacyCoordinator && entry.nextAssignmentId === undefined && !entry.stage) &&
    entry.evidenceRef === review.evidenceRef && entry.summary === review.decision?.summary &&
    isDeepStrictEqual(entry.targets, actors))
  if (matches.length === 1) return matches[0]
}

function planReport(assignment: Assignment, review: ResultReview) {
  const report = assignment.report
  if (review.decision?.kind !== 'accept') return report
  const original = review.acceptedReport
  if (report?.state === 'ready' && original && original.readyRef === reportReference(assignment)) return original
}

// Validate the local calendar date before applying the zone offset. Date.parse alone rolls February 30 into March.
const planTimestamp = z.union([z.iso.datetime({ offset: true, precision: 0 }), z.iso.datetime({ offset: true, precision: 3 })])
function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && planTimestamp.safeParse(value).success && Number.isFinite(Date.parse(value))
}

function chronological(...times: Array<string | undefined>): boolean {
  let previous = -Infinity
  for (const at of times) {
    if (!validTimestamp(at) || Date.parse(at) < previous) return false
    previous = Date.parse(at)
  }
  return true
}

function matchesPlanResult(store: Store, instanceId: string, ticket: Ticket, workRef: string,
  plan: NonNullable<WorkState['plan']>, creator: Assignment, review: ResultReview, history?: DecisionEntry[]) {
  const report = planReport(creator, review)
  return plan.ticketId === ticket.id && !plan.reviewAssignmentId && !!plan.assignmentId &&
    plan.authors.length === 1 && isDeepStrictEqual(assignmentParticipants(store, instanceId, ticket, creator), plan.authors) &&
    originalAssignment(ticket, creator).id === plan.assignmentId && identifier.safeParse(review.evidenceRef).success &&
    !departmentEvidence(creator, review) && report?.state === 'waiting' && report.summary === review.summary &&
    chronological(creator.createdAt, report.at, review.at) &&
    committedRoute(store, instanceId, ticket, creator, workRef, history)?.stage === 'planning'
}

function validRequestSession(row: Request) {
  return RequestSchema.safeParse(row).success && seq.safeParse(row.epoch).success &&
    row.sessionId === sessionKey(row.instanceId, row.workRef, row.epoch)
}

function acceptedPlanRequest(store: Store, instanceId: string, workRef: string, ticket: Ticket,
  creator: Assignment, review: ResultReview, entry: DecisionEntry) {
  // Read both attempts using the same address, session and assignment checks.
  const related: Request[] = []
  for (const name of store.keys(requests)) {
    const row = store.get(name)
    if (row?.instanceId === instanceId && row.workRef === workRef && row.ticketId === ticket.id &&
      row.assignmentId === creator.id && identifier.safeParse(row.requestId).success &&
      name === requests(key(instanceId, row.requestId)) && validRequestSession(row)) related.push(row)
  }
  // The caller already verified the unique accepted ledger entry for this review.
  const row = related.find(item => item.state === 'decided' && item.routerRequestSeq === entry.routerRequestSeq &&
    isDeepStrictEqual(item.decision, entry))
  if (!row) return false
  const failure = review.modelFailure
  if (!failure) return row.requestId === review.id
  if (!chronological(review.at, failure.at, review.decision?.at) ||
    !matchesRetryRelay(row.requestId, review.id, failure, row.routerRequestSeq) ||
    failure.reportRef !== reportReference({ id: creator.id, report: planReport(creator, review) })) return false
  // Pre-scoped retries still bind the exact failure and original producer report.
  if (failure.routerRequestSeq === undefined) return true
  return related.some(prior => prior.state === 'failed' && prior.requestId !== row.requestId &&
    prior.routerRequestSeq === failure.routerRequestSeq &&
    (failure.sessionId === undefined || prior.sessionId === failure.sessionId) &&
    (failure.requestId === undefined || prior.requestId === failure.requestId) &&
    (prior.requestId === review.id || matchesRetryRelay(prior.requestId, review.id, undefined, prior.routerRequestSeq)))
}

function superseded(attempt: Assignment) {
  return attempt.endedReason === 'retried' || attempt.endedReason === 'hostRestarted'
}

function validSupersededAttempt(attempt: Assignment, successor: Assignment) {
  return attempt.state === 'ended' && superseded(attempt) &&
    chronological(attempt.createdAt, attempt.endedAt, successor.createdAt) &&
    (!attempt.report || chronological(attempt.createdAt, attempt.report.at, attempt.endedAt)) &&
    (attempt.resultReviews ?? []).every(review => chronological(attempt.createdAt, review.at, attempt.endedAt))
}

/** Execution and coordination share Core's history. A replacement inherits the
 * review of its original assignment, but still has to follow its own predecessor. */
function validSuccessor(ticket: Ticket, index: number) {
  const item = ticket.assignments[index]!, prev = ticket.assignments[index - 1]!
  if (superseded(prev)) {
    if (!validSupersededAttempt(prev, item)) return false
    if (!item.continuation) return true
  } else if (!item.continuation || prev.state !== 'ended' ||
    !chronological(prev.createdAt, prev.endedAt, item.createdAt)) return false
  const assigned = originalAssignment(ticket, item)
  const source = ticket.assignments[ticket.assignments.indexOf(assigned) - 1]
  const prior = source?.resultReviews?.at(-1)
  return source?.state === 'ended' && !!prior && matchesReviewedContent(source.report, prior) &&
    typeof prior.decision?.summary === 'string' && !!prior.decision.summary.trim() &&
    chronological(source.createdAt, source.report.at, prior.at, prior.decision.at,
      source.endedAt, assigned.createdAt, item.createdAt)
}

/** Both sides of the decision must still be present. A cached reviewed flag is never proof. */
function verifiedPlanCompletion(store: Store, instanceId: string, ticket: Ticket, workRef?: string, state?: WorkState): boolean {
  const plan = state?.plan
  if (!workRef || !plan || plan.reviewed !== true || !plan.assignmentId) return false
  let index = ticket.assignments.findIndex(item => item.id === plan.assignmentId)
  // A retry retains the original route. matchesPlanResult checks every link
  // back to the recorded assignment, including participants and continuation.
  if (index < 0) return false
  while (superseded(ticket.assignments[index]!)) {
    const successor = ticket.assignments[index + 1]
    if (!successor || !validSupersededAttempt(ticket.assignments[index]!, successor)) return false
    ++index
  }
  const creator = ticket.assignments[index], review = creator?.resultReviews?.at(-1)
  if (!creator || !review?.decision || !identifier.safeParse(review.id).success ||
    typeof review.decision.summary !== 'string' || !review.decision.summary.trim() ||
    !validTimestamp(review.at) || !validTimestamp(review.decision.at) || Date.parse(review.at) > Date.parse(review.decision.at)) return false
  const history = new DecisionLedger(store, instanceId).forWork(workRef)
  if (!matchesPlanResult(store, instanceId, ticket, workRef, plan, creator, review, history)) return false
  const decided = Date.parse(review.decision.at)
  if (review.decision.kind === 'accept') {
    if (creator.id !== ticket.assignments.at(-1)?.id || !validTimestamp(creator.report?.at) ||
      decided > Date.parse(creator.report.at) ||
      creator.endedAt !== undefined && (!chronological(creator.createdAt, review.decision.at, creator.endedAt) ||
        ticket.ended && Date.parse(creator.endedAt) > Date.parse(ticket.ended.at)) ||
      ticket.ended && (!validTimestamp(ticket.ended.at) || decided > Date.parse(ticket.ended.at))) return false
    const accepted = history.filter(entry => entry.ticketId === ticket.id &&
      entry.kind === 'review' && entry.outcome === 'accepted' && entry.assignmentId === creator.id &&
      entry.evidenceRef === review.evidenceRef && entry.summary === review.decision?.summary)
    return accepted.length === 1 && acceptedPlanRequest(store, instanceId, workRef, ticket, creator, review, accepted[0]!)
  }
  if (review.decision.kind !== 'continue' || creator.endedReason !== 'continuedAfterReview') return false
  const next = ticket.assignments.findIndex(item => item.id === review.decision?.assignmentId)
  if (next !== index + 1) return false
  let earliest = decided
  for (let i = next; i < ticket.assignments.length; i++) {
    const assignment = ticket.assignments[i]!
    if (!validSuccessor(ticket, i) || Date.parse(assignment.createdAt) < earliest) return false
    earliest = Date.parse(assignment.createdAt)
    const entry = committedRoute(store, instanceId, ticket, assignment, workRef, history)
    if (entry?.stage !== 'execution' || entry.kind !== 'review' || entry.outcome !== 'continue') return false
  }
  return true
}

function pendingPlan(store: Store, instanceId: string, ticket: Ticket, workRef?: string, state?: WorkState) {
  return requiresPlan(store, instanceId, ticket, workRef, state) &&
    !verifiedPlanCompletion(store, instanceId, ticket, workRef, state)
}

/** Without a verifier, a saved requirement cannot be treated as an approval. */
export function requiresPersistedDesignReview(store: Store, ticket: Ticket, instanceId?: string): boolean {
  const checkOwner = (inst: string) => {
    const { workRef, state } = persistedOwnerState(store, inst, ticket)
    return recordedDesignReview(store, inst, ticket, workRef, state) || pendingPlan(store, inst, ticket, workRef, state)
  }
  if (instanceId) return checkOwner(instanceId)

  // The plan index uses a hash of (instance, ticket). Recover the namespaces
  // independently of the dispatch itself, which may be missing on a detached read.
  const instances = new Set(['root']), linked = new Set<string>(), hinted = new Set<string>()
  const hint = workHint(store, ticket)
  const basis = ticket.mandate.basis
  const authority = basis.via === 'delegation' ? basis.delegation : undefined
  if (authority?.targetInstanceId) linked.add(authority.targetInstanceId)
  for (const match of decisionIndexWorkRefs(store, undefined, ticket)) linked.add(match.instanceId)
  // A local plan can predate the explicit owner field. Recover its instance from
  // the exact scope key of the request or decision, even if the trigger is lost.
  const plans = new Set<string>()
  let localReview = false
  for (const name of store.keys(scopes)) {
    const state = store.get(name)
    if (!state) continue
    instances.add(state.instanceId ?? 'root')
    if (state.designOwnerInstanceId) instances.add(state.designOwnerInstanceId)
    if (state.plan?.ticketId !== ticket.id) continue
    plans.add(name)
    const owner = state.instanceId ?? state.designOwnerInstanceId
    if (owner) linked.add(owner)
    if (recordedDesignReview(store, undefined, ticket, undefined, state)) localReview = true
  }
  const collect = (row: Request | DecisionEntry, matched: boolean) => {
    instances.add(row.instanceId)
    if (matched || authority && row.workRef === authority.delegationId ||
      plans.has(scopes(key(row.instanceId, row.workRef)))) linked.add(row.instanceId)
  }
  for (const name of store.keys(requests)) {
    const row = store.get(name)
    if (!row) continue
    collect(row, requestForTicket(name, row, ticket))
    if (hint && row.workRef === hint && !row.ticketId && !row.decision?.ticketId &&
      name === requests(key(row.instanceId, row.requestId))) hinted.add(row.instanceId)
  }
  for (const name of store.keys(entries)) {
    const entry = store.get(name)
    if (entry) collect(entry, entry.ticketId === ticket.id || entry.id === ticket.decisionId)
  }
  for (const inst of instances) {
    if (store.get(planOwners(key(inst, ticket.id))) !== undefined ||
      typeof hint === 'string' && hint && store.get(scopes(key(inst, hint))) !== undefined) linked.add(inst)
  }
  // An unticketed request can recover a lost scope, but the same workRef in
  // another organization cannot override an owner already bound to the ticket.
  if (!linked.size) for (const inst of hinted) linked.add(inst)
  if (!linked.size) engineAcceptance(store, undefined, ticket)
  for (const inst of linked) {
    if (!identifier.safeParse(inst).success) throw ownerMismatch()
    if (checkOwner(inst)) localReview = true
  }
  return localReview || !!(plans.size && !linked.size) || recordedDesignReview(store, undefined, ticket)
}

export function pendingRouterRequests(store: Pick<Store, 'keys' | 'get'>) {
  return store.keys(pending).map(name => {
    const item = store.get(name)
    if (!item || name !== pending(key(item.instanceId, item.workRef))) throw new Error('无法核对正在处理的任务，请稍后重试。')
    return item
  })
}

export type RouterAttempt = { state: 'run' | 'reconcile'; request: ScopedRouterRequest }
  | { state: 'decided'; decision: DecisionEntry } | { state: 'failed'; code: RouterFailureCode }
const sessionKey = (instanceId: string, workRef: string, epoch: number) =>
  `router/${encodeURIComponent(instanceId)}/${encodeURIComponent(workRef)}/e${epoch}`
const nativeAddress = (input: RouterWork, identity: RouterRequestIdentity, attempt: Request['attempt']) =>
  attempt === 1 && input.nativeRelayId ? key(input.nativeRelayId) : key(identity.sessionId, identity.requestId, String(identity.routerRequestSeq))
const excerpt = (text: string, length: number) => text.length <= length ? text : text.slice(0, length).toWellFormed() + '…'

/** A department wait stages a review for its later continuation, not for immediate evaluation. */
export function departmentEvidence(assignment: Assignment, review: ResultReview) {
  return review.evidenceRef === key('department-evidence', assignment.id, review.summary)
}

/** Core copies the target and continuation only on retries and interrupted Worker recovery.
 * An ordinary resumed assignment has no right to a former document handoff. */
function originalAssignment(ticket: Ticket, assignment: Assignment): Assignment {
  let index = ticket.assignments.findIndex(item => item.id === assignment.id)
  let current = ticket.assignments[index]
  if (!current || !isDeepStrictEqual(current, assignment)) throw new Error('派工记录已经变化，请重新核对。')
  while (index > 0) {
    const previous = ticket.assignments[index - 1]!
    if (!superseded(previous)) break
    if (previous.state !== 'ended' || previous.executionTarget !== current.executionTarget ||
      !isDeepStrictEqual(previous.executionTargets, current.executionTargets) ||
      !isDeepStrictEqual(previous.continuation, current.continuation)) throw new Error('重试不能更换原任务或执行部门。')
    current = previous
    index--
  }
  return current
}

function approvalDigest(ticket: Ticket, ownerInstanceId: string, ownerTicketId: string) {
  const digest = dispatchAcceptance(undefined, ticket.acceptanceSpec).acceptanceSpec?.acceptanceSpecDigest
  if (ticket.assignments.some(a => dispatchAcceptance(undefined, a.acceptanceSpec).acceptanceSpec?.acceptanceSpecDigest !== digest))
    throw new Error('本次验收要求与原方案不一致。')
  return designDigest(ownerInstanceId, ownerTicketId, digest)
}

/** A single active request per work. Other work has independent epochs, native sessions and retry budgets. */
export class ScopedRouter {
  readonly decisionLedger: DecisionLedger
  isCoordinator: (target: string) => boolean = () => false
  private dispatch?: { workRef: string; evalId: string }
  constructor(private readonly store: Store, readonly instanceId: string, recovery?: RouterRecovery) {
    this.decisionLedger = new DecisionLedger(store, instanceId)
    if (recovery) recovery.requests = this
  }

  /** Evals releases the assessor synchronously before the ticket exists. Only this command owns that dispatch. */
  applyingDispatch<T>(request: ScopedRouterRequest, evalId: string, apply: () => T): T {
    const { row } = this.checked(request)
    const previous = this.dispatch
    this.dispatch = { workRef: row.workRef, evalId }
    try { return apply() } finally { this.dispatch = previous }
  }

  ownsDispatch(workRef: string, evalId: string): boolean {
    return this.dispatch?.workRef === workRef && this.dispatch.evalId === evalId
  }

  private ownerState(ticket: Ticket) {
    const saved = persistedOwnerState(this.store, this.instanceId, ticket)
    const owner = saved.state?.designOwnerInstanceId
    if (!delegatedWorkOf(ticket) && owner && owner !== this.instanceId && !this.isCoordinator(owner)) throw ownerMismatch()
    return saved
  }

  private designOwner(ticket: Ticket, state: WorkState): string | undefined {
    const incoming = delegatedWorkOf(ticket)
    if (incoming) return incoming.designOwnerInstanceId
    if (state.designOwnerInstanceId) return state.designOwnerInstanceId
    // Older coordinators have no inbound stage. Only a real, non-local, persisted
    // assignment can establish their ownership. No document permission is inferred here.
    const author = state.plan?.authors[0]
    if (ticket.mandate.basis.via === 'delegation') return author && author !== this.instanceId ? this.instanceId : undefined
    // Before localized milestones were normalized the root could have an execution
    // dispatch to the coordinator with no plan of its own. Check the original target.
    const original = ticket.assignments[0]
    const targets = original && this.participants(ticket, original)
    const target = targets?.length === 1 ? targets[0] : undefined
    return target && target !== this.instanceId && this.isCoordinator(target) ? target : this.instanceId
  }

  private hasStageApproval(ticket: Ticket, state?: WorkState, workRef?: string): boolean {
    // An independent approval already verifies the planning route, the separate
    // review assignment, its vote and the resulting execution chain.
    if (this.requiresIndependentReview(ticket, state, workRef)) return !!this.designApproval(ticket)
    return !pendingPlan(this.store, this.instanceId, ticket, workRef, state)
  }

  private requiresIndependentReview(ticket: Ticket, state?: WorkState, workRef?: string): boolean {
    const work = delegatedWorkOf(ticket)
    return !!(!documentWork(work) && work?.requiresDesignReview ||
      ticket.acceptanceSpec?.targetMilestone === 'deployed_prod' ||
      recordedDesignReview(this.store, this.instanceId, ticket, workRef, state))
  }

  awaitingDesign(ticket: Ticket): boolean {
    try {
      const incoming = delegatedWorkOf(ticket)
      if (documentWork(incoming)) return false
      const { state, workRef } = this.ownerState(ticket)
      // An untyped legacy leaf cannot organize a review or authorize execution.
      if (ticket.mandate.basis.via === 'delegation' && !incoming &&
        (state?.independent || ticket.acceptanceSpec?.targetMilestone === 'deployed_prod') &&
        (!state || !this.designOwner(ticket, state))) return true
      return !this.hasStageApproval(ticket, state, workRef)
    } catch {
      // Keep reads available when the persisted owner or approval cannot be verified.
      return true
    }
  }

  participants(ticket: Ticket, assignment: Assignment): string[] {
    return assignmentParticipants(this.store, this.instanceId, ticket, assignment)
  }

  /** Root continuations keep the same sole owner. Older root review receipts did not
   * record nextAssignmentId. Accept that layout only for an untyped historical edge,
   * with the Core successor, review, evidence and original dispatch still intact. */
  private coordinatorRoute(ticket: Ticket, owner: string, workRef: string, state: WorkState) {
    const history = this.decisionLedger.forWork(workRef)
    const legacy = !state.designOwnerInstanceId && !state.plan && ticket.mandate.basis.via !== 'delegation' &&
      !delegatedWorkOf(ticket) && this.isCoordinator(owner)
    let last: DecisionEntry | undefined
    for (const [index, item] of ticket.assignments.entries()) {
      if (index > 0 && !validSuccessor(ticket, index)) return
      if (!isDeepStrictEqual(this.participants(ticket, item), [owner])) return
      const old = legacy && !!item.continuation && !this.store.get(outgoing(key(ticket.id, item.id)))?.request.delegatedWork
      const entry = committedRoute(this.store, this.instanceId, ticket, item, workRef, history, old)
      if (!entry || entry.kind !== (item.continuation ? 'review' : 'dispatch')) return
      last = entry
    }
    return last
  }

  /** Only the committed parent route may create a delegated stage. Reuse a verified
   * execution approval across development, parallel verification, and later rework. */
  delegatedWork(ticket: Ticket, assignment: Assignment, target: string): DelegatedWork | undefined {
    if (ticket.assignments.at(-1)?.id !== assignment.id || !this.participants(ticket, assignment).includes(target))
      throw new Error('请核对当前任务、派工和执行部门。')
    const { workRef, state } = this.ownerState(ticket)
    const incoming = delegatedWorkOf(ticket)
    if (incoming?.kind === 'planning' || incoming?.kind === 'design_review')
      throw new Error('请完成上级安排的方案工作并交回结果。')
    const requiresDesignReview = this.requiresIndependentReview(ticket, state, workRef)
    const designOwnerInstanceId = (state && this.designOwner(ticket, state)) ?? this.instanceId
    if (!incoming && state && designOwnerInstanceId !== this.instanceId) {
      if (target !== designOwnerInstanceId || !this.isCoordinator(designOwnerInstanceId) ||
        !workRef || !this.coordinatorRoute(ticket, target, workRef, state))
        throw new Error('请核对负责方案的部门。')
      return { kind: 'coordinate', designOwnerInstanceId, requiresDesignReview }
    }
    const entry = workRef ? committedRoute(this.store, this.instanceId, ticket, assignment, workRef) : undefined
    if (!entry?.stage || !state) {
      if (requiresDesignReview || requiresPlan(this.store, this.instanceId, ticket, workRef, state)) throw new Error('无法确认这次派工的工作阶段。')
      return
    }
    if (incoming?.kind === 'execution') {
      this.requireDesignApproval(ticket)
      return incoming
    }
    const plan = state.plan
    if (entry.stage === 'planning' || entry.stage === 'design_review') {
      const initial = originalAssignment(ticket, assignment)
      if (!plan || plan.reviewed || plan.ticketId !== ticket.id || this.participants(ticket, assignment).length !== 1)
        throw new Error('无法核对本次方案的派工记录。')
      if (entry.stage === 'planning' && initial.id === plan.assignmentId && !plan.reviewAssignmentId &&
        isDeepStrictEqual(plan.authors, [target])) return { kind: 'planning', designOwnerInstanceId }
      if (entry.stage === 'design_review' && initial.id === plan.reviewAssignmentId && target === plan.reviewerInstanceId &&
        plan.evidenceRef && entry.planEvidenceId === plan.evidenceRef && !plan.authors.includes(target))
        return { kind: 'design_review', designOwnerInstanceId, planEvidenceId: plan.evidenceRef, authors: [...plan.authors] }
      throw new Error('请核对原方案和独立评审部门。')
    }
    if (!requiresDesignReview) {
      if (pendingPlan(this.store, this.instanceId, ticket, workRef, state)) throw new Error('请先核对原方案和审核决定。')
      return { kind: 'execution', designOwnerInstanceId, requiresDesignReview: false }
    }
    const designApproval = this.designApproval(ticket)
    if (!designApproval) throw new Error('方案还没通过独立评审，暂时不能执行。')
    return { kind: 'execution', designOwnerInstanceId, requiresDesignReview: true, designApproval }
  }

  /** A coordinator's authenticated snapshot carries its approval plus the original
   * reviewer's decision. Neither a summary nor a vote elsewhere in the tree suffices. */
  private coordinatorApproval(ticket: Ticket, owner: string, workRef: string, state: WorkState) {
    const assignment = ticket.assignments.at(-1)
    const entry = this.coordinatorRoute(ticket, owner, workRef, state)
    if (!assignment || !entry) return
    const row = this.store.get(outgoing(key(ticket.id, assignment.id)))
    const work = row?.request.delegatedWork
    if (work ? work.kind !== 'coordinate' || work.designOwnerInstanceId !== owner || !work.requiresDesignReview
      : state.designOwnerInstanceId || entry.nextAssignmentId) return
    const snapshot = row?.snapshot
    if (!row?.accepted || row.stopped || row.replacement || row.parallelTarget || row.supply || row.error ||
      row.request.operation !== 'submit' || row.request.parentDecisionId !== ticket.decisionId ||
      row.request.parentTicketId !== ticket.id || row.request.parentAssignmentId !== assignment.id ||
      row.request.acceptanceSpec?.acceptanceSpecDigest !== ticket.acceptanceSpec?.acceptanceSpecDigest ||
      row.request.targetInstanceId !== owner ||
      !snapshot?.ticketId || !snapshot.assignmentId || snapshot.childInstanceId !== owner ||
      snapshot.status !== 'completed' && snapshot.status !== 'running' ||
      snapshot.delegationId !== row.request.delegationId || snapshot.parentTicketId !== ticket.id ||
      snapshot.parentAssignmentId !== assignment.id || snapshot.receipts[row.request.commandId] !== 'applied' ||
      !snapshot.designApproval) return
    const proof = DesignApprovalSchema.parse(snapshot.designApproval)
    if (proof.ownerInstanceId !== owner || proof.ownerTicketId !== snapshot.ticketId ||
      proof.acceptanceSpecDigest !== approvalDigest(ticket, owner, snapshot.ticketId)) return
    const paths = [...verifiedCurrentLineages(snapshot), ...verifiedDecisionLineages(snapshot)]
    const receipt = snapshot.lineage?.[0]
    if (!receipt || receipt.parentDecisionId !== ticket.decisionId || receipt.parentInstanceId !== this.instanceId) return
    const decisions = verifiedWorkerDecisions(snapshot).filter(vote => vote.title === 'design_review' &&
      vote.instanceId === proof.reviewerInstanceId && paths.some(path => {
        const first = path[0]!, last = path.at(-1)!
        return first.parentInstanceId === this.instanceId && first.parentDecisionId === ticket.decisionId &&
          first.childDecisionId === receipt.childDecisionId &&
          first.childAssignmentId === proof.reviewAssignmentId && path.length === (owner === vote.instanceId ? 1 : 2) &&
          last.childInstanceId === vote.instanceId && last.childTicketId === vote.ticketId && last.childAssignmentId === vote.assignmentId
      }))
    const vote = decisions[0]
    if (decisions.length === 1 && vote?.id === proof.reviewDecisionId && vote.chosen === 'approved' &&
      vote.evidence === proof.planEvidenceId) return proof
  }

  /** Recompute from the original approved transition, even after a later QA round
   * has replaced the active assignment. A cached reviewed flag cannot grant authority. */
  designApproval(ticket: Ticket): DesignApproval | undefined {
    const incoming = delegatedWorkOf(ticket)
    if (incoming?.kind === 'planning' || incoming?.kind === 'design_review') return
    if (incoming?.kind === 'execution') {
      if (!incoming.requiresDesignReview || ticket.mandate.basis.via !== 'delegation') return
      const authority = ticket.mandate.basis.delegation
      if (!matchesDelegatedWork(incoming, authority.parentInstanceId, this.instanceId, authority.parentTicketId,
        ticket.acceptanceSpec?.acceptanceSpecDigest)) return
      const proof = DesignApprovalSchema.parse(incoming.designApproval)
      if (proof.ownerInstanceId === incoming.designOwnerInstanceId &&
        proof.acceptanceSpecDigest === approvalDigest(ticket, proof.ownerInstanceId, proof.ownerTicketId)) return proof
      return
    }
    const { workRef, state } = this.ownerState(ticket)
    if (!workRef || !state) return
    const owner = this.designOwner(ticket, state)
    if (!owner) return
    if (owner !== this.instanceId) return this.coordinatorApproval(ticket, owner, workRef, state)
    const plan = state.plan
    if (!state.independent || plan?.ticketId !== ticket.id || !plan.reviewed || !plan.reviewAssignmentId ||
      !plan.evidenceRef || !plan.reviewerInstanceId) return
    const history = this.decisionLedger.forWork(workRef)
    const creator = ticket.assignments.find(item => item.id === plan.assignmentId)
    const created = creator?.resultReviews?.at(-1)
    if (!creator || !created || committedRoute(this.store, this.instanceId, ticket, creator, workRef, history)?.stage !== 'planning' ||
      this.reviewStep(ticket, creator, created, { authors: plan.authors, assignmentId: originalAssignment(ticket, creator).id }).stage !== 'design_review') return
    const reviewer = ticket.assignments.find(item => item.endedReason === 'continuedAfterReview' &&
      originalAssignment(ticket, item).id === plan.reviewAssignmentId)
    const review = reviewer?.resultReviews?.at(-1)
    if (!reviewer || !review || review.decision?.kind !== 'continue') return
    const reviewEntry = committedRoute(this.store, this.instanceId, ticket, reviewer, workRef, history)
    if (reviewEntry?.stage !== 'design_review' || reviewEntry.planEvidenceId !== plan.evidenceRef ||
      reviewEntry.reviewerInstanceId !== plan.reviewerInstanceId) return
    const next = ticket.assignments.findIndex(item => item.id === review.decision?.assignmentId)
    if (next < 0) return
    const routes = ticket.assignments.slice(next).map(item => committedRoute(this.store, this.instanceId, ticket, item, workRef, history))
    if (routes.some(entry => entry?.stage !== 'execution' || entry.planEvidenceId !== plan.evidenceRef ||
      entry.reviewerInstanceId !== plan.reviewerInstanceId)) return
    const execution = routes[0]
    const step = this.reviewStep(ticket, reviewer, review, plan)
    if (step.stage !== 'execution' || execution?.stage !== 'execution' || execution.planEvidenceId !== step.planEvidenceId ||
      execution.reviewerInstanceId !== step.reviewerInstanceId || execution.reviewDecisionId !== step.reviewDecisionId) return
    return DesignApprovalSchema.parse({ ownerInstanceId: owner, ownerTicketId: ticket.id,
      planEvidenceId: step.planEvidenceId, reviewerInstanceId: step.reviewerInstanceId, reviewAssignmentId: reviewer.id,
      reviewDecisionId: step.reviewDecisionId, acceptanceSpecDigest: approvalDigest(ticket, owner, ticket.id) })
  }

  private isPlanResult(ticket: Ticket, assignment: Assignment, workRef: string, state: WorkState): boolean {
    const plan = state.plan, review = assignment.resultReviews?.at(-1)
    return !!(state.planFirst && plan && !plan.reviewed && review &&
      this.designOwner(ticket, state) === this.instanceId && !this.requiresIndependentReview(ticket, state, workRef) &&
      matchesPlanResult(this.store, this.instanceId, ticket, workRef, plan, assignment, review))
  }

  /** Engine checks the result twice inside the same review transaction, before record()
   * can mark a plan reviewed. This permission never applies to operations or releases. */
  requireResultApproval(ticket: Ticket, assignment: Assignment): void {
    this.checkResultApproval(ticket, assignment)
  }

  private checkResultApproval(ticket: Ticket, assignment: Assignment, reconciled?: RouterRequestIdentity): void {
    // Document handoffs (including attested historical plans) are checked against
    // their own binding and evidence. Their parent owns the planning decision.
    if (documentWork(delegatedWorkOf(ticket))) return this.requireDesignApproval(ticket)
    const { state, workRef } = this.ownerState(ticket)
    const active = state?.pending && this.lookup(state.pending)
    const restoring = active && active.state === 'quarantined' && reconciled &&
      active.requestId === reconciled.requestId && active.sessionId === reconciled.sessionId &&
      active.routerRequestSeq === reconciled.routerRequestSeq
    if (active && (active.state === 'active' || restoring) && active.workRef === workRef && active.ticketId === ticket.id &&
      active.assignmentId === assignment.id && assignment.id === ticket.assignments.at(-1)?.id &&
      this.isPlanResult(ticket, assignment, active.workRef, state)) return
    this.requireDesignApproval(ticket)
  }

  requireDesignApproval(ticket: Ticket): void {
    const incoming = delegatedWorkOf(ticket)
    if (incoming?.kind === 'planning' || incoming?.kind === 'design_review') {
      if (!delegatedDocumentHandoff(ticket, ticket.assignments.at(-1))) throw new Error('请先核对本次文档和评审记录。')
      return
    }
    const { state, workRef } = this.ownerState(ticket)
    if (!this.hasStageApproval(ticket, state, workRef))
      throw new Error('请先核对原方案和独立评审结果。')
  }

  /** A coordinator can own a plan even when the original task was delegated to it. */
  planStep(workRef: string, ticket: Ticket, assignment: Assignment, review: ResultReview):
    ReturnType<ScopedRouter['reviewStep']> | undefined {
    const { state, workRef: bound } = this.ownerState(ticket)
    const plan = state?.plan
    if (bound !== workRef || !state || plan?.ticketId !== ticket.id || plan.reviewed ||
      this.designOwner(ticket, state) !== this.instanceId) return
    if (state.independent) return this.reviewStep(ticket, assignment, review, plan)
    if (state.planFirst && !plan.reviewAssignmentId && originalAssignment(ticket, assignment).id === plan.assignmentId &&
      isDeepStrictEqual(plan.authors, this.participants(ticket, assignment))) {
      const unassigned = departmentEvidence(assignment, review)
      if (unassigned || planReport(assignment, review)?.state !== 'waiting')
        return { stage: 'planning', authors: plan.authors, unassigned }
    }
  }

  private reviewStep(ticket: Ticket, assignment: Assignment, review: ResultReview, plan: NonNullable<WorkState['plan']>) {
    const { authors, evidenceRef: planEvidenceId, reviewerInstanceId } = plan
    const producer = reviewerInstanceId ?? authors[0]
    const initial = originalAssignment(ticket, assignment)
    if (!producer || initial.id !== (plan.reviewAssignmentId ?? plan.assignmentId) ||
      !isDeepStrictEqual(this.participants(ticket, assignment), [producer]) ||
      assignment.resultReviews?.at(-1)?.id !== review.id || assignment.report?.summary !== review.summary)
      throw new Error('当前结果与原方案的派工记录不符。')
    const local = producer === this.instanceId
    const row = !local ? this.store.get(outgoing(key(ticket.id, assignment.id))) : undefined
    const snapshot = row?.snapshot
    const ready = assignment.report.state === 'waiting' && (local
      ? review.evidenceRef === key('local-result', assignment.id, 'ready', review.summary, '')
      : row?.accepted && !row.parallelTarget && !row.supply && !row.error && !row.stopped && !row.replacement &&
        row.reviewId === review.id && row.request.operation === 'submit' &&
        row.request.acceptanceSpec?.acceptanceSpecDigest === ticket.acceptanceSpec?.acceptanceSpecDigest &&
        row.request.parentTicketId === ticket.id && row.request.parentAssignmentId === assignment.id &&
        row.request.parentDecisionId === ticket.decisionId && row.request.targetInstanceId === producer &&
        snapshot?.status === 'completed' && snapshot.delegationId === row.request.delegationId &&
        snapshot.ticketId && snapshot.assignmentId && snapshot.receipts[row.request.commandId] === 'applied' &&
        snapshot.childInstanceId === producer && snapshot.parentTicketId === ticket.id && snapshot.parentAssignmentId === assignment.id)
    // With on-demand material access the raw prior report stays with its owner. Only the identifier and
    // authorized references in the continuation cross the department boundary.
    const planText = (report: ResultReview) => isPullTicket(this.store, ticket) ? undefined : report.summary
    if (!reviewerInstanceId) return ready
      ? { stage: 'design_review' as const, authors, planEvidenceId: review.evidenceRef, planSummary: planText(review) }
      : { stage: 'planning' as const, authors, unassigned: departmentEvidence(assignment, review) }
    const original = ticket.assignments.find(item => item.id === plan.assignmentId)?.resultReviews?.at(-1)
    if (!planEvidenceId || original?.evidenceRef !== planEvidenceId || original.decision?.kind !== 'continue' ||
      original.decision.assignmentId !== initial.id ||
      assignment.continuation?.reviewId !== original.id || authors.includes(reviewerInstanceId))
      throw new Error('请由其他部门核对同一份方案。')
    // Only this assignment's own recorded decision counts. Neither forwarded decisions nor a text summary can approve it.
    const decisions = local ? workerDecisionHistory(this.store, ticket, producer).filter(d => d.assignmentId === assignment.id)
      : snapshot ? verifiedWorkerDecisions(snapshot).filter(d => d.instanceId === producer &&
        d.ticketId === snapshot.ticketId && d.assignmentId === snapshot.assignmentId) : []
    const votes = decisions.filter(d => d.title === 'design_review')
    const vote = ready && votes.length === 1 && votes[0]!.evidence === planEvidenceId ? votes[0] : undefined
    if (vote?.chosen !== 'approved') return { stage: 'planning' as const, authors, planEvidenceId, reviewerInstanceId,
      reviewDecisionId: vote?.chosen === 'rejected' ? vote.id : undefined }
    return { stage: 'execution' as const, authors, planEvidenceId, reviewerInstanceId, reviewDecisionId: vote.id,
      planSummary: planText(original) }
  }

  nextRouterRequestSeq(): number {
    return this.store.atomic(() => {
      const routerRequestSeq = increment(this.store.get(serial))
      this.store.set(serial, routerRequestSeq)
      return routerRequestSeq
    })
  }

  lookup(requestId: string): Request | undefined {
    const row = this.store.get(requests(key(this.instanceId, requestId)))
    if (row && (row.instanceId !== this.instanceId || row.requestId !== requestId ||
        !validRequestSession(row))) throw new Error('当前任务与会话不匹配。')
    return row
  }

  buildWorkStateBrief(workRef: string, current?: RouterWork): string {
    const history = this.decisionLedger.forWork(workRef, 32)
    const brief = { workRef, ticketId: current?.ticketId, assignmentId: current?.assignmentId,
      task: excerpt(current?.task.text ?? '', 320), decisions: [] as object[], total: history.at(-1)?.ordinal ?? 0 }
    // Measure the serialized form, including escaped control characters, quotes and multibyte text.
    const newest = history.reverse()
    for (const row of [...newest.filter(isVeto), ...newest.filter(d => !isVeto(d))]) {
      const { ordinal, kind, outcome, stage, summary, planEvidenceId, reviewerInstanceId } = row
      brief.decisions.push({ ordinal, kind, outcome, stage, planEvidenceId, reviewerInstanceId, summary: excerpt(summary, 320) })
      if (Buffer.byteLength(JSON.stringify(brief)) > limit) brief.decisions.pop()
    }
    const json = JSON.stringify(brief)
    if (Buffer.byteLength(json) > limit) throw new Error('任务摘要过长，请核对任务编号。')
    return json
  }

  begin(input: RouterWork): RouterAttempt {
    return this.store.atomic(() => {
      const workRef = identifier.parse(input.workRef), requestId = identifier.parse(input.requestId)
      if (input.ticketId !== undefined) identifier.parse(input.ticketId)
      if (input.assignmentId !== undefined) identifier.parse(input.assignmentId)
      const risk = evaluateTaskRiskProfile(input.task)
      const digest = key(workRef, input.ticketId ?? '', input.assignmentId ?? '', input.text, input.task.text ?? '', JSON.stringify(risk),
        ...(input.nativeRelayId === undefined ? [] : [identifier.parse(input.nativeRelayId)]))
      const existing = this.lookup(requestId)
      if (existing) {
        if (existing.digest !== digest) throw new Error('同一次请求的任务内容已改变，请核对原始要求。')
        if (existing.state === 'decided') return { state: 'decided', decision: existing.decision! }
        if (existing.state === 'failed') return { state: 'failed', code: existing.failure! }
        return { state: 'reconcile', request: this.request(input, existing) }
      }
      return this.issue(input, digest, risk, 1)
    })
  }

  private issue(input: RouterWork, digest: string, risk: TaskRiskProfile, attempt: 1 | 2): RouterAttempt {
    const { instanceId } = this, { workRef, requestId } = input, scope = key(instanceId, workRef)
    let state = workScope(this.store, instanceId, workRef) ?? { epoch: 1, turns: 0, bytes: 0 }
    if (state.pending || this.store.get(pending(scope))) throw new Error('这项任务还有请求未确认，请先核对上次结果。')
    // A historical plan-only scope can predate its first Router session.
    // Initialize counters only for a fresh request, never repair a saved request's identity.
    if (state.epoch === undefined && state.turns === undefined && state.bytes === undefined &&
      state.latestSeq === undefined && !this.store.keys(requests).some(name => {
        const prior = this.store.get(name)
        return prior?.workRef === workRef && belongsToInstance(name, prior, instanceId)
      })) state = { ...state, epoch: 1, turns: 0, bytes: 0 }
    if (!seq.safeParse(state.epoch).success) throw ownerMismatch()
    // The candidate text retains the parent's full risk. Do not create a second
    // local planning obligation on an execution already assigned by that parent.
    if (!state.designOwnerInstanceId && !state.plan) {
      const origin = input.ticketId ? this.store.tickets?.get(input.ticketId)?.origin?.triggerId : input.delegationTriggerId
      const submission = origin && this.store.get(commandIndex(origin)) === workRef && this.store.get(submissions(workRef))
      if (origin && submission && submission.request.delegatedWork?.kind === 'execution') {
        const request = submission.request, command = submission.commands[request.commandId]
        const trigger = this.store.triggers.get(origin)
        if (submission.phase !== 'routed' || submission.admissionFence !== undefined || request.operation !== 'submit' ||
          request.delegationId !== workRef || request.targetInstanceId !== instanceId ||
          trigger?.id !== origin || !command || !isDeepStrictEqual(request, command.request) ||
          !isDeepStrictEqual(trigger, command.trigger) || !matchesDelegationCommand(submission, command, trigger))
          throw ownerMismatch()
        state = { ...state, designOwnerInstanceId: submission.request.delegatedWork.designOwnerInstanceId }
      }
    }
    const brief = this.buildWorkStateBrief(workRef, input), bytes = Buffer.byteLength(input.text) + Buffer.byteLength(brief)
    if (state.turns >= 16 || state.turns && state.bytes + bytes > 64 * 1024)
      state = { ...state, epoch: increment(state.epoch), turns: 0, bytes: 0 }
    const routerRequestSeq = this.nextRouterRequestSeq()
    const identity = { instanceId, workRef, requestId, sessionId: sessionKey(instanceId, workRef, state.epoch), routerRequestSeq }
    const row: Request = { ...identity, nativeRequestId: nativeAddress(input, identity, attempt),
      ticketId: input.ticketId, assignmentId: input.assignmentId,
      digest, risk, attempt, brief, epoch: state.epoch, state: 'active' }
    this.store.set(scopes(scope), { ...state, instanceId, workRef, turns: state.turns + 1, bytes: state.bytes + bytes, pending: requestId, latestSeq: routerRequestSeq,
      ...(state.designOwnerInstanceId && state.designOwnerInstanceId !== instanceId
        ? { coordinatorRequiresDesignReview: state.coordinatorRequiresDesignReview || risk.requiresDesignReview }
        : { planFirst: state.planFirst || risk.planFirst, independent: state.independent || risk.requiresDesignReview }),
      singleTarget: state.singleTarget || risk.tier === 'trivial_readonly' })
    this.store.set(requests(key(instanceId, requestId)), row)
    this.store.set(pending(scope), identity)
    return { state: 'run', request: this.request(input, row) }
  }

  request(input: RouterWork, row: Request): ScopedRouterRequest {
    const { instanceId, workRef, requestId, sessionId, routerRequestSeq, brief, risk } = row
    return { sessionId, sessionKey: sessionId, requestId, routerRequestSeq, role: 'router',
      nativeRequestId: row.nativeRequestId ?? nativeAddress(input, row, row.attempt),
      attribution: { instanceId, workRef, ticketId: input.ticketId, assignmentId: input.assignmentId, role: 'router' },
      workStateBrief: brief, riskProfile: risk, text: input.text }
  }

  /** Called at the actual tool/decision boundary, including after any asynchronous material preparation. */
  isActive(event: RouterRequestIdentity): boolean {
    return currentRouterRequest(event, this.lookup(event.requestId))
  }

  helpDecision(work: RouterWork, ownerId: string): RouterDecision | undefined {
    const item = this.store.get(helpRecords(ownerId))
    if (!item || item.id !== ownerId || item.ticketId !== work.ticketId || item.assignmentId !== work.assignmentId) return
    const decision = ResolveHelpSchema.safeParse(item.decision)
    if (!decision.success || decision.data.request_id !== ownerId) return
    return { id: key('router-receipt', work.requestId), kind: 'review', outcome: 'deferred', summary: decision.data.summary }
  }

  /** Only the most recent turn of this work may read back its own committed decision. */
  currentDecision(event: RouterRequestIdentity): DecisionEntry | undefined {
    return this.decidedRequest(event)?.decision
  }

  decidedRequest(event: RouterRequestIdentity): Request | undefined {
    const row = this.lookup(event.requestId)
    if (row?.state !== 'decided' || row.sessionId !== event.sessionId || row.routerRequestSeq !== event.routerRequestSeq) return
    const decision = row.decision
    if (!decision || decision.instanceId !== row.instanceId || decision.workRef !== row.workRef ||
      decision.routerRequestSeq !== row.routerRequestSeq || row.ticketId && decision.ticketId !== row.ticketId ||
      row.assignmentId && decision.assignmentId !== row.assignmentId) return
    const state = this.store.get(scopes(key(this.instanceId, row.workRef)))
    if (state?.latestSeq === row.routerRequestSeq && state.epoch === row.epoch && !state.pending) return row
  }

  /** Link the accepted review to its actual Outbox message before delivery can start.
   * The Outbox owns retries and status. Changing the message text cannot create a second reply. */
  queueResultReply(event: RouterRequestIdentity, enqueue: () => Reply): Reply {
    return this.store.atomic(() => {
      const row = this.decidedRequest(event)
      if (row?.decision?.kind !== 'review' || row.decision.outcome !== 'accepted' || row.resultReplyId ||
        !row.ticketId || !row.assignmentId) throw new Error('这次请求已失效。')
      const reply = enqueue()
      const receipt = this.store.receipts.get(reply.id)
      const assignment = this.store.tickets.get(row.ticketId)?.assignments.at(-1)
      if (!receipt || receipt.kind !== 'reply' || receipt.ticketId !== row.ticketId || assignment?.id !== row.assignmentId ||
        receipt.context && (receipt.context.purpose !== 'result' || receipt.context.assignmentId !== assignment.id ||
          receipt.context.reportRef !== reportReference(assignment))) throw new Error('无法核对本次任务的回复。')
      this.store.set(requests(key(this.instanceId, row.requestId)), { ...row, resultReplyId: receipt.id })
      return reply
    })
  }

  /** A delayed timer must not retire a new attempt or a decision that already committed. */
  invalidateIfActive(event: RouterRequestIdentity, reason?: 'timeout'): boolean {
    return this.store.atomic(() => {
      if (!this.isActive(event)) return false
      this.quarantine(event, reason)
      return true
    })
  }

  private checked(event: RouterRequestIdentity, reconciled = false) {
    const row = this.lookup(event.requestId)
    if (!row || row.routerRequestSeq !== event.routerRequestSeq || row.sessionId !== event.sessionId
        || row.state !== 'active' && !(reconciled && row.state === 'quarantined')) throw new Error('上次请求已停止，旧回复没有生效。')
    const scope = key(this.instanceId, row.workRef), state = workScope(this.store, this.instanceId, row.workRef)
    if (!state || state.pending !== row.requestId || this.store.get(pending(scope))?.routerRequestSeq !== event.routerRequestSeq)
      throw new Error('这条回复与当前任务不符。')
    return { row, scope, state }
  }

  /** Invalidate the native epoch before waiting for a lost delivery receipt. Unknown work stays visible to drain. */
  quarantine(event: RouterRequestIdentity, reason?: 'timeout'): void {
    this.store.atomic(() => {
      const { row, scope, state } = this.checked(event, true)
      if (row.state === 'quarantined') return
      this.store.set(scopes(scope), { ...state, epoch: increment(row.epoch), turns: 0, bytes: 0 })
      this.store.set(requests(key(this.instanceId, row.requestId)), { ...row, state: 'quarantined',
        ...(reason === 'timeout' && { watchdogExpired: true }) })
    })
  }

  private finish(row: Request, scope: string, state: WorkState) {
    this.store.set(scopes(scope), { ...state, instanceId: this.instanceId, workRef: row.workRef, pending: undefined })
    this.store.delete(pending(scope))
    this.store.set(requests(key(this.instanceId, row.requestId)), row)
  }

  /** The callback runs synchronously under both the sequence check and the original Store savepoint. */
  commit(event: RouterRequestIdentity, apply: () => RouterDecision): DecisionEntry {
    return this.store.atomic(() => {
      this.checked(event)
      const decision = apply()
      // Engine callbacks may themselves retire this request synchronously.
      const { row, scope, state } = this.checked(event)
      return this.record(row, scope, state, decision)
    })
  }

  private record(row: Request, scope: string, state: WorkState, decision: RouterDecision, reconciled = false) {
    if (decision.routerRequestSeq !== undefined && decision.routerRequestSeq !== row.routerRequestSeq ||
        row.ticketId && decision.ticketId && decision.ticketId !== row.ticketId ||
        row.assignmentId && decision.assignmentId && decision.assignmentId !== row.assignmentId)
      throw new Error('回复属于另一次任务或派工，不能用于这次决定。')
    const bound = decisionSchema.parse({ ...decision, routerRequestSeq: row.routerRequestSeq,
      ...(row.ticketId && { ticketId: row.ticketId }), ...(row.assignmentId && { assignmentId: row.assignmentId }) })
    const current = bound.ticketId ? this.store.tickets.get(bound.ticketId) : undefined
    const incoming = current && delegatedWorkOf(current)
    const delegatedStep = incoming && incoming.kind !== 'coordinate'
    let handoff = false
    const acceptedInitialDispatch = bound.kind === 'dispatch' && current !== undefined &&
      bound.id === current.decisionId && !!bound.assignmentId && bound.assignmentId === current.assignments[0]?.id &&
      (bound.outcome === 'accepted' || bound.outcome === 'deferred' && canDeferDispatch(this.store, current))
    if (bound.kind === 'dispatch' && current) {
      if (!genuineFollowup(this.store, current, bound)) {
        const { ref, planScope } = ownerReferences(this.store, this.instanceId, current)
        if (ref && ref !== row.workRef || planScope && planScope.name !== scopes(scope)) throw ownerMismatch()
      }
      if (bound.outcome === 'accepted' && bound.id !== current.decisionId ||
        bound.id === current.decisionId && (bound.outcome === 'rejected' ||
          bound.outcome === 'deferred' && !acceptedInitialDispatch)) throw ownerMismatch()
    }
    if (acceptedInitialDispatch && current) {
      const assigned = current.assignments[0]!
      bound.targets = this.participants(current, assigned)
      const target = bound.targets.length === 1 ? bound.targets[0] : undefined
      if (delegatedStep) {
        if (incoming.kind !== 'execution' && target !== this.instanceId)
          throw new Error('请由指定部门完成方案工作。')
        if (incoming.kind === 'execution') this.requireDesignApproval(current)
        bound.stage = incoming.kind
        handoff = true
      } else if (!incoming && target && target !== this.instanceId && this.isCoordinator(target)) {
        if (state.plan !== undefined) throw ownerMismatch()
        // The coordinator records its own plan. The parent's initial route only transfers ownership.
        delete bound.stage
        state.designOwnerInstanceId = target
        this.store.set(planOwners(key(this.instanceId, current.id)), row.workRef)
        state.coordinatorRequiresDesignReview = !!state.independent || current.acceptanceSpec?.targetMilestone === 'deployed_prod'
        delete state.independent
        delete state.planFirst
        handoff = true
      } else {
        if (incoming && incoming.designOwnerInstanceId !== this.instanceId) throw new Error('请核对负责方案的部门。')
        // The accepted specification can be stronger than the initial candidate card.
        if (incoming?.kind === 'coordinate' && incoming.requiresDesignReview || current.acceptanceSpec?.targetMilestone === 'deployed_prod') {
          state.independent = state.planFirst = true
          bound.stage = 'planning'
        }
        if (!incoming && current.mandate.basis.via === 'delegation' && target === this.instanceId)
          delete state.designOwnerInstanceId
        else state.designOwnerInstanceId = this.instanceId
      }
    }
    let completedPlan: WorkState['plan']
    if (bound.kind === 'review' && current) {
      const prior = current.assignments.find(item => item.id === bound.assignmentId)
      const review = prior?.resultReviews?.at(-1)
      const owner = !incoming && this.designOwner(current, state)
      const coordinator = !!owner && owner !== this.instanceId
      if (coordinator && (bound.outcome === 'accepted' && review?.decision?.kind !== 'accept' ||
        bound.outcome === 'continue' && review?.decision?.kind !== 'continue'))
        throw new Error('请核对原派工和审核记录。')
      if (bound.outcome === 'continue' && review?.decision?.kind === 'continue') {
        if (delegatedStep && incoming.kind !== 'execution') throw new Error('请将当前方案结果交回上级核对。')
        const next = current.assignments.find(item => item.id === review.decision?.assignmentId)
        const targets = next && this.participants(current, next)
        if (!next || !targets || !matchesContinuation(this.instanceId, review, next, targets) || bound.evidenceRef !== review.evidenceRef)
          throw new Error('请核对原派工和方案记录。')
        bound.targets = targets
        bound.nextAssignmentId = next.id
        if (coordinator && !isDeepStrictEqual(bound.targets, [owner])) throw new Error('请继续交给原先负责方案的部门。')
        handoff = coordinator || !!delegatedStep
        const stayInPlanning = state.planFirst && state.plan && !state.plan.reviewed && prior &&
          (departmentEvidence(prior, review) || prior.report?.state !== 'waiting')
        if (handoff || state.plan?.reviewed || !state.independent && !stayInPlanning) bound.stage = 'execution'
        if (delegatedStep) this.requireDesignApproval(current)
      }
      if (bound.outcome === 'accepted' && review?.decision?.kind === 'accept') {
        if (coordinator && (prior?.id !== current.assignments.at(-1)?.id || review.evidenceRef !== bound.evidenceRef))
          throw new Error('请核对负责部门的最新结果。')
        handoff = !!delegatedStep || coordinator
        if (!handoff && prior) this.checkResultApproval(current, prior, reconciled ? row : undefined)
        else this.requireDesignApproval(current)
      }
    }
    if (!handoff && (state.independent || state.planFirst) && state.plan && !state.plan.reviewed && bound.kind === 'review' &&
      (bound.outcome === 'continue' || bound.outcome === 'accepted') && state.plan.ticketId) {
      const ticket = this.store.tickets.get(state.plan.ticketId)
      const assignment = ticket?.assignments.find(item => item.id === bound.assignmentId)
      const review = assignment?.resultReviews?.at(-1)
      if (!ticket || !assignment || !review?.decision || bound.ticketId !== ticket.id || bound.evidenceRef !== review.evidenceRef)
        throw new Error('请核对原派工和方案记录。')
      const step = this.planStep(row.workRef, ticket, assignment, review)
      if (step) {
        const next = ticket.assignments.find(item => item.id === review.decision?.assignmentId)
        if (review.decision.kind !== 'continue' || !next || next.continuation?.reviewId !== review.id ||
          bound.outcome !== 'continue' || bound.stage && bound.stage !== step.stage ||
          bound.planEvidenceId && bound.planEvidenceId !== step.planEvidenceId ||
          bound.reviewerInstanceId && bound.reviewerInstanceId !== step.reviewerInstanceId ||
          bound.reviewDecisionId && bound.reviewDecisionId !== step.reviewDecisionId)
          throw new Error('方案还没通过独立评审，暂时不能执行。')
        bound.targets = this.participants(ticket, next)
        if (step.stage === 'planning' && !step.unassigned && !state.plan.authors.includes(bound.targets[0]!))
          throw new Error('请将方案交回原部门修改。')
        bound.stage = step.stage
        bound.planEvidenceId = step.planEvidenceId
        bound.reviewerInstanceId = step.reviewerInstanceId
        bound.reviewDecisionId = step.reviewDecisionId
        bound.nextAssignmentId = next.id
        if (step.stage === 'design_review') state.plan.assignmentId = assignment.id
        if (step.stage === 'planning') {
          if (state.plan.reviewAssignmentId) state.plan.reviewAssignmentId = assignment.id
          else state.plan.assignmentId = assignment.id
        }
        if (step.stage === 'execution') state.plan.reviewed = true
      } else {
        if (review.decision.kind !== (bound.outcome === 'continue' ? 'continue' : 'accept') ||
          !this.isPlanResult(ticket, assignment, row.workRef, state))
          throw new Error('请先核对原方案和评审结果。')
        completedPlan = state.plan
      }
    }
    const standalone = !current && bound.kind === 'dispatch' && bound.outcome === 'accepted'
    if (!handoff) this.checkRoute(state, bound, acceptedInitialDispatch || standalone)
    if (completedPlan) completedPlan.reviewed = true
    if ((state.independent || state.planFirst) && state.plan?.ticketId && bound.stage === 'planning' && state.plan.ticketId === bound.ticketId)
      this.store.set(planOwners(key(this.instanceId, state.plan.ticketId)), row.workRef)
    // A timeout can release the evaluation outside the native command. Reconcile its exact original row.
    const prior = bound.kind === 'dispatch' && this.decisionLedger.dispatch(row.workRef, bound.id)
    const saved = prior && !prior.routerRequestSeq && prior.ticketId === bound.ticketId && prior.outcome === bound.outcome &&
      prior.summary === bound.summary && !prior.assignmentId && !prior.stage && !prior.targets
      ? prior : this.decisionLedger.append(row.workRef, bound)
    // The historical verifier must see the exact decided request. Both callers
    // hold a Store savepoint, so a failed proof rolls back the entire transition.
    this.finish({ ...row, state: 'decided', decision: saved }, scope, state)
    if (!handoff && current && bound.kind === 'review' && (bound.stage === 'execution' || bound.outcome === 'accepted') &&
      !this.requiresIndependentReview(current, state, row.workRef) &&
      pendingPlan(this.store, this.instanceId, current, row.workRef, state))
      throw new Error('请先核对原方案和审核决定。')
    return saved
  }

  /** Only the owner may supply actual participants and evidence. A suggestion in model text is never approval. */
  private checkRoute(state: WorkState, decision: RouterDecision, acceptedInitialDispatch: boolean) {
    const { stage, kind, outcome } = decision
    const evidenceRef = decision.evidenceRef ?? (stage === 'design_review' ? decision.planEvidenceId : undefined)
    const actors = (decision.targets ?? [this.instanceId]).map(id => id === 'local' ? this.instanceId : id)
    const plan = state.plan
    if (new Set(actors).size !== actors.length) throw new Error('同一部门不能重复参与同一次派工。')
    if (stage === 'design_review' && kind === 'review' && outcome !== 'continue') {
      // A standalone owner may supply a completed review. A bound continuation must use its actual report below.
      if (!plan || plan.reviewAssignmentId || !evidenceRef || evidenceRef !== plan.evidenceRef ||
          actors.length !== 1 || plan.authors.includes(actors[0]!) ||
          plan.reviewerInstanceId && plan.reviewerInstanceId !== actors[0] ||
          decision.reviewerInstanceId && decision.reviewerInstanceId !== actors[0] ||
          decision.planEvidenceId && decision.planEvidenceId !== evidenceRef)
        throw new Error('请由其他部门核对同一份方案。')
      decision.planEvidenceId = evidenceRef
      decision.reviewerInstanceId = plan.reviewerInstanceId = actors[0]
      plan.reviewed = outcome === 'accepted'
      return
    }
    if (kind === 'review' && outcome === 'accepted' && state.independent && !plan?.reviewed)
      throw new Error('方案还没通过独立评审，暂时不能完成任务。')
    if (outcome !== 'continue' && !acceptedInitialDispatch) return
    if (state.singleTarget && actors.length > 1) throw new Error('这项只读任务只需交给一个部门。')
    if (stage === 'planning') {
      if (actors.length !== 1) throw new Error('请先交给一个部门准备方案。')
      if (kind === 'review' && (!plan ||
        decision.assignmentId !== (plan.reviewAssignmentId ?? plan.assignmentId) || !decision.nextAssignmentId))
        throw new Error('请将方案交回原部门修改。')
      const ref = kind === 'dispatch' ? decision.planEvidenceId ?? evidenceRef : undefined
      if (ref && evidenceRef && ref !== evidenceRef) throw new Error('请核对同一份方案。')
      state.plan = { authors: actors, ticketId: decision.ticketId, assignmentId: decision.nextAssignmentId ?? decision.assignmentId,
        evidenceRef: ref }
      return
    }
    if (state.planFirst && !state.plan) throw new Error('请先准备方案，再安排后续工作。')
    if (stage === 'design_review') {
      if (!plan || actors.length !== 1 || plan.authors.includes(actors[0]!) ||
        decision.reviewerInstanceId && decision.reviewerInstanceId !== actors[0]) throw new Error('请由其他部门检查方案。')
      if (!evidenceRef || decision.planEvidenceId && decision.planEvidenceId !== evidenceRef ||
        plan.evidenceRef && plan.evidenceRef !== evidenceRef || plan.reviewAssignmentId ||
        plan.ticketId && plan.ticketId !== decision.ticketId ||
        plan.assignmentId && (plan.assignmentId !== decision.assignmentId || !decision.nextAssignmentId || kind !== 'review'))
        throw new Error('请核对同一份方案和原派工记录。')
      decision.planEvidenceId = plan.evidenceRef = evidenceRef
      decision.reviewerInstanceId = plan.reviewerInstanceId = actors[0]
      plan.reviewAssignmentId = decision.nextAssignmentId
      plan.reviewed = false
      return
    }
    if (!state.independent) return
    if (!plan?.reviewed || !plan.evidenceRef || !plan.reviewerInstanceId || plan.authors.includes(plan.reviewerInstanceId))
      throw new Error('方案还没通过独立评审，暂时不能执行。')
    if (plan.ticketId && plan.ticketId !== decision.ticketId ||
      kind === 'dispatch' && evidenceRef && evidenceRef !== plan.evidenceRef ||
      decision.planEvidenceId && decision.planEvidenceId !== plan.evidenceRef ||
      decision.reviewerInstanceId && decision.reviewerInstanceId !== plan.reviewerInstanceId)
      throw new Error('请核对同一份方案和原评审部门。')
    decision.planEvidenceId = plan.evidenceRef
    decision.reviewerInstanceId = plan.reviewerInstanceId
  }

  /** Only trusted native reconciliation may confirm an already committed decision on a quarantined epoch. */
  reconciled(event: RouterRequestIdentity, decision: RouterDecision): DecisionEntry {
    return this.store.atomic(() => {
      const { row, scope, state } = this.checked(event, true)
      return this.record(row, scope, state, decision, true)
    })
  }

  /** A fenced native turn cannot run tools. Its pending receipt still owns the exact failure until finish().
   * Only the synchronous recovery transaction may consume that receipt, never a live event listener. */
  private recordReceipt(scope: string, row: Request, owner: RouterRecovery, failure: RouterTurnFailure, code: RouterFailureCode) {
    const receipt = this.store.get(pending(scope))
    if (!receipt || receipt.instanceId !== this.instanceId || receipt.workRef !== row.workRef ||
      receipt.requestId !== row.requestId || receipt.sessionId !== row.sessionId || receipt.routerRequestSeq !== row.routerRequestSeq ||
      (failure.reviewError?.code ?? failure.code) !== code || owner.requests !== this)
      throw new Error('无法确认这次失败属于当前请求。')
    const pendingReceipt: RouterRequestRecord = { ...receipt, state: 'active' }
    if (!currentRouterRequest(failure, pendingReceipt)) throw new Error('无法确认这次失败属于当前请求。')
    const matches = (id: string) => id === receipt.requestId
    // The pending receipt remains current until finish(). Give only this invocation a view of
    // that receipt. Reentrant listeners and tool calls still see the original, fenced index.
    const recovery: RouterRecovery = Object.create(owner)
    recovery.requests = { lookup: id => matches(id) ? pendingReceipt : undefined }
    recovery.failed(failure, matches)
  }

  /** A confirmed empty or lost request gets exactly one new epoch, including across process restarts. */
  failed(input: RouterWork, event: RouterRequestIdentity, code: RouterFailureCode,
    receipt?: { owner: RouterRecovery; failure: RouterTurnFailure }): RouterAttempt {
    return this.store.atomic(() => {
      const retryable = code === 'EMPTY_RESPONSE' || code === 'TIMEOUT'
      if (retryable) this.quarantine(event)
      const { row, scope, state } = this.checked(event, true)
      if (this.begin(input).state !== 'reconcile' || input.requestId !== row.requestId) throw new Error('请核对待重试的任务。')
      if (receipt && !(retryable && row.attempt === 1)) this.recordReceipt(scope, row, receipt.owner, receipt.failure, code)
      this.finish({ ...row, state: 'failed', failure: code }, scope, state)
      if (retryable && row.attempt === 1) return this.issue(input, row.digest, row.risk, 2)
      return { state: 'failed', code }
    })
  }
}
