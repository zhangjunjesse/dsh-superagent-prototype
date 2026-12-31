/** Work identities and decisions are supplied by the owner of the original Engine command. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { key, reportReference, type Assignment, type Reply, type ResultReview, type Ticket } from '../core/index.ts'
import { currentRouterRequest, type RouterFailureCode, type RouterRecovery, type RouterRequestIdentity,
  type RouterRequestRecord, type RouterTurnFailure } from '../core/router-recovery.ts'
import { family, record } from '../kv.ts'
import type { Store } from './store.ts'
import { ResolveHelpSchema } from './help.ts'
import { workerDecisionHistory } from './worker-decisions.ts'
import { verifiedWorkerDecisions } from '../process-runtime/delegation-contract.ts'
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
    const saved = this.store.get(entries(key(key(this.instanceId, workRef), decisionId)))
    if (saved?.kind === 'dispatch' && saved.workRef === workRef && saved.instanceId === this.instanceId && saved.id === decisionId)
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
  epoch: number; turns: number; bytes: number; pending?: string
  latestSeq?: number
  planFirst?: boolean; independent?: boolean; singleTarget?: boolean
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
// The first single-child selection precedes its outgoing submit. Continuations carry their own fixed targets.
const selections = family<string | { target: string }>('process-delegation:route:')
const outgoing = family<DelegationBinding>('process-delegation:out:')
// Read the original ParentHelp record, including when it has already left the pending index.
const helpRecords = family<{ id: string; ticketId: string; assignmentId: string; decision?: unknown }>('process-delegation:help:')
const requests = family<Request>('router:request:')
const pending = family<RouterRequestIdentity & { workRef: string; instanceId: string }>('router:pending:')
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

/** A single active request per work. Other work has independent epochs, native sessions and retry budgets. */
export class ScopedRouter {
  readonly decisionLedger: DecisionLedger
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

  /** Reopen the exact phase after a process restart, without trusting a model-supplied stage or participant. */
  private planFor(workRef: string, ticketId: string) {
    const state = this.store.get(scopes(key(this.instanceId, workRef)))
    const plan = state?.plan
    if (!state?.independent || !plan || plan.ticketId !== ticketId) return
    return plan
  }

  awaitingDesign(ticket: Ticket): boolean {
    const workRef = this.store.get(planOwners(key(this.instanceId, ticket.id)))
    if (!workRef) return false
    const plan = this.planFor(workRef, ticket.id)
    if (!plan) throw new Error('找不到这项任务的原方案记录。')
    return !plan.reviewed
  }

  participants(ticket: Ticket, assignment: Assignment): string[] {
    if (assignment.executionTargets?.length) return assignment.executionTargets
    const first = this.store.get(selections(ticket.origin.triggerId))
    const target = assignment.executionTarget ?? (typeof first === 'string' ? first : first?.target)
    return [!target || target === 'local' ? this.instanceId : target]
  }

  /** A delegated step returns its result to the parent. Only the owner of the original task advances its plan. */
  planStep(workRef: string, ticket: Ticket, assignment: Assignment, review: ResultReview) {
    const plan = this.planFor(workRef, ticket.id)
    if (!plan || plan.reviewed || ticket.mandate.basis.via === 'delegation') return
    const { authors, evidenceRef: planEvidenceId, reviewerInstanceId } = plan
    const producer = reviewerInstanceId ?? authors[0]
    if (!producer || assignment.id !== (plan.reviewAssignmentId ?? plan.assignmentId) ||
      !isDeepStrictEqual(this.participants(ticket, assignment), [producer]) ||
      assignment.resultReviews?.at(-1)?.id !== review.id || assignment.report?.summary !== review.summary)
      throw new Error('当前结果与原方案的派工记录不符。')
    const local = producer === this.instanceId
    const row = !local ? this.store.get(outgoing(key(ticket.id, assignment.id))) : undefined
    const snapshot = row?.snapshot
    const ready = assignment.report.state === 'waiting' && (local
      ? review.evidenceRef === key('local-result', assignment.id, 'ready', review.summary, '')
      : row && !row.parallelTarget && !row.supply && row.reviewId === review.id &&
        row.request.parentTicketId === ticket.id && row.request.parentAssignmentId === assignment.id &&
        row.request.parentDecisionId === ticket.decisionId && row.request.targetInstanceId === producer &&
        snapshot?.status === 'completed' && snapshot.delegationId === row.request.delegationId &&
        snapshot.childInstanceId === producer && snapshot.parentTicketId === ticket.id && snapshot.parentAssignmentId === assignment.id)
    // With on-demand material access the raw prior report stays with its owner. Only the identifier and
    // authorized references in the continuation cross the department boundary.
    const planText = (report: ResultReview) => isPullTicket(this.store, ticket) ? undefined : report.summary
    if (!reviewerInstanceId) return ready
      ? { stage: 'design_review' as const, authors, planEvidenceId: review.evidenceRef, planSummary: planText(review) }
      : { stage: 'planning' as const, authors, unassigned: departmentEvidence(assignment, review) }
    const original = ticket.assignments.find(item => item.id === plan.assignmentId)?.resultReviews?.at(-1)
    if (!planEvidenceId || original?.evidenceRef !== planEvidenceId || original.decision?.assignmentId !== assignment.id ||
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
    if (row) RequestSchema.parse(row)
    if (row && (row.instanceId !== this.instanceId || row.requestId !== requestId ||
        row.sessionId !== sessionKey(this.instanceId, row.workRef, row.epoch))) throw new Error('当前任务与会话不匹配。')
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
    let state = this.store.get(scopes(scope)) ?? { epoch: 1, turns: 0, bytes: 0 }
    if (state.pending || this.store.get(pending(scope))) throw new Error('这项任务还有请求未确认，请先核对上次结果。')
    const brief = this.buildWorkStateBrief(workRef, input), bytes = Buffer.byteLength(input.text) + Buffer.byteLength(brief)
    if (state.turns >= 16 || state.turns && state.bytes + bytes > 64 * 1024)
      state = { ...state, epoch: increment(state.epoch), turns: 0, bytes: 0 }
    const routerRequestSeq = this.nextRouterRequestSeq()
    const identity = { instanceId, workRef, requestId, sessionId: sessionKey(instanceId, workRef, state.epoch), routerRequestSeq }
    const row: Request = { ...identity, nativeRequestId: nativeAddress(input, identity, attempt),
      ticketId: input.ticketId, assignmentId: input.assignmentId,
      digest, risk, attempt, brief, epoch: state.epoch, state: 'active' }
    this.store.set(scopes(scope), { ...state, turns: state.turns + 1, bytes: state.bytes + bytes, pending: requestId, latestSeq: routerRequestSeq,
      planFirst: state.planFirst || risk.planFirst, independent: state.independent || risk.requiresDesignReview,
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
    const scope = key(this.instanceId, row.workRef), state = this.store.get(scopes(scope))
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
    this.store.set(scopes(scope), { ...state, pending: undefined })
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

  private record(row: Request, scope: string, state: WorkState, decision: RouterDecision) {
    if (decision.routerRequestSeq !== undefined && decision.routerRequestSeq !== row.routerRequestSeq ||
        row.ticketId && decision.ticketId && decision.ticketId !== row.ticketId ||
        row.assignmentId && decision.assignmentId && decision.assignmentId !== row.assignmentId)
      throw new Error('回复属于另一次任务或派工，不能用于这次决定。')
    const bound = decisionSchema.parse({ ...decision, routerRequestSeq: row.routerRequestSeq,
      ...(row.ticketId && { ticketId: row.ticketId }), ...(row.assignmentId && { assignmentId: row.assignmentId }) })
    let handoff = false
    if (state.independent && state.plan && !state.plan.reviewed && bound.kind === 'review' &&
      (bound.outcome === 'continue' || bound.outcome === 'accepted') && state.plan.ticketId) {
      const ticket = this.store.tickets.get(state.plan.ticketId)
      const assignment = ticket?.assignments.find(item => item.id === bound.assignmentId)
      const review = assignment?.resultReviews?.at(-1)
      if (!ticket || !assignment || !review?.decision || bound.ticketId !== ticket.id || bound.evidenceRef !== review.evidenceRef)
        throw new Error('请核对原派工和方案记录。')
      const step = this.planStep(row.workRef, ticket, assignment, review)
      handoff = ticket.mandate.basis.via === 'delegation' && review.decision.kind === 'accept' && !bound.stage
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
        if (step.stage === 'execution') state.plan.reviewed = true
      }
    }
    if (!handoff) this.checkRoute(state, bound)
    if (state.independent && state.plan?.ticketId && bound.stage === 'planning' && state.plan.ticketId === bound.ticketId)
      this.store.set(planOwners(key(this.instanceId, state.plan.ticketId)), row.workRef)
    // A timeout can release the evaluation outside the native command. Reconcile its exact original row.
    const prior = bound.kind === 'dispatch' && this.decisionLedger.dispatch(row.workRef, bound.id)
    const saved = prior && !prior.routerRequestSeq && prior.ticketId === bound.ticketId && prior.outcome === bound.outcome &&
      prior.summary === bound.summary && !prior.assignmentId && !prior.stage && !prior.targets
      ? prior : this.decisionLedger.append(row.workRef, bound)
    this.finish({ ...row, state: 'decided', decision: saved }, scope, state)
    return saved
  }

  /** Only the owner may supply actual participants and evidence. A suggestion in model text is never approval. */
  private checkRoute(state: WorkState, decision: RouterDecision) {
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
    if (outcome !== 'continue' && (kind !== 'dispatch' || outcome !== 'accepted')) return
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
      return this.record(row, scope, state, decision)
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
