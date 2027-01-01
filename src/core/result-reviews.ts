import { delegatedDocumentHandoff } from './delegated-work.ts'
/** Main-Session result acceptance and remaining work, under the ticket's existing mandate. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, type Assignment, type ResultReview, type ResultReviewDecision, type Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Tickets } from './tickets.ts'
import type { Assignments, WorkerReport } from './assignments.ts'
import { evaluateStage, requireStageAcceptance } from './stage.ts'
import { completionPolicy, hasPendingWork, reviewFollows, stageContext } from './completion-policy.ts'

/** A trusted executor may replace only this exact stale transport or failure report. */
export type ResultReportRecovery = { state: 'blocked' | 'failed'; summary: string; at: string }

const transportFields = Symbol('review transport fields')
const grantOrder = Symbol('recorded grant order')
export type DepartmentMatchOrder = 'matching' | 'configured' | 'recorded'

/** Only explicit permission lists are sets. Keep their configured order for execution and their old binding for upgrades. */
export function reviewGrantSet<T extends string>(values: readonly T[], recorded?: readonly T[]) {
  return Object.assign([...values], { [grantOrder]: recorded ?? values })
}

/** Both views retain the same authority. Only the execution fence includes transient transport observations. */
export function withReviewTransport<T extends object, U extends object>(authority: T, transport: U) {
  return { ...authority, ...transport, [transportFields]: Object.keys(transport) }
}

function matchingValue(value: unknown, order: DepartmentMatchOrder): unknown {
  if (Array.isArray(value) && grantOrder in value) {
    if (order === 'matching') return [...new Set(value)].sort()
    if (order === 'recorded') {
      // Restore listing order only. A historical binding must never restore a removed permission.
      const recorded = value[grantOrder] as readonly string[]
      return [...new Set([...recorded.filter(name => value.includes(name)), ...value])]
    }
  }
  if (!value || typeof value !== 'object' || !(transportFields in value)) return value
  const fields = value[transportFields] as string[]
  return Object.fromEntries(Object.entries(value).filter(([name]) => !fields.includes(name)))
}

/** Admission, notifications and resolution must compare the same request and authority. */
export function reviewContext(options: EngineOptions, ticket: Ticket, assignment: Assignment,
  purpose: 'execution' | DepartmentMatchOrder = 'execution'): string {
  // Delivery/read receipts do not change the request. Text, routing notes, policy and authority do.
  const inputs = ticket.inputs.map(input => {
    if (input.kind !== 'trigger') return input
    const { readAt: _read, deliveredAt: _at, deliveredTo: _to, ...material } = input
    return { ...material, trigger: options.repo.triggers.get(input.triggerId) }
  })
  const material = { inputs, mandate: ticket.mandate, documentBinding: assignment.documentBinding, planningAttestation: ticket.planningAttestation,
    execution: ticket.execution, follows: reviewFollows(ticket), policy: options.policy().version,
    acceptanceSpec: ticket.acceptanceSpec, completionPolicy: ticket.completionPolicy, joinBarrier: ticket.joinBarrier,
    pullRevision: ticket.pullRevision, pullGrants: ticket.pullGrants,
    authority: options.resultReview?.context?.(ticket, assignment) }
  // Providers may embed a delegated binding inside other grants. Preserve every unmarked grant in either view.
  const json = purpose === 'execution' ? JSON.stringify(material) : JSON.stringify(material, (_key, value) => matchingValue(value, purpose))
  return key('review-context', ticket.decisionId, assignment.id, json)
}

/** A committed continuation retains the same producer report that Core reviewed. */
export function matchesReviewedContent(report: Assignment['report'], review: ResultReview): report is NonNullable<Assignment['report']> {
  return !!report && (report.state === 'waiting' || report.state === 'blocked' || report.state === 'failed')
    && report.summary === review.summary
}

export function matchesReviewReport(assignment: Assignment, review: ResultReview): boolean {
  const report = assignment.report
  return assignment.state === 'running' && matchesReviewedContent(report, review) && report.at <= review.at
}

/** Reuse the authorized continuation and completed-producer rework checks. The reviewer cannot select a recipient. */
export function dynamicVerificationDecision(ticket: Ticket): Extract<ResultReviewDecision, { kind: 'continue' }> | undefined {
  const result = evaluateStage(ticket)
  if (!result?.dynamicReviewRequest) return
  const { qaTarget, qaReportRef, dynamicReviewRequest } = result
  if (!qaTarget || qaTarget === 'local') throw new Error('找不到获授权的独立测试部门。')
  const detail = '质量审核要求复现指定操作，请逐项提供实际结果和证据。'
  return { kind: 'continue', targetInstanceId: qaTarget, summary: detail,
    instructions: detail + '\n' + JSON.stringify(dynamicReviewRequest),
    ...(qaReportRef && { rework: [{ instanceId: qaTarget, evidenceRef: qaReportRef, reason: 'acceptance_gap', detail }] }) }
}

/** Holds executor evidence until the owner judges the original goal; decisions and continuation commit atomically. */
export class ResultReviews extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly assignments: Assignments) { super(options) }

  context(ticket: Ticket, assignment: Assignment, purpose: 'execution' | DepartmentMatchOrder = 'execution'): string {
    return reviewContext(this.options, ticket, assignment, purpose)
  }
  /** Repeated text cannot bind a newer producer report to a historical review. */
  matchesReport(assignment: Assignment, review: ResultReview): boolean {
    return matchesReviewReport(assignment, review)
  }

  private current(ticketId: string, assignmentId: string): { ticket: Ticket; assignment: Assignment } {
    const ticket = this.require(ticketId), assignment = latestAssignment(ticket)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (!assignment || assignment.id !== assignmentId || assignment.state === 'ended') throw new UserError('assignmentEnded')
    return { ticket, assignment }
  }
  private reportAcceptance(ticket: Ticket, assignment: Assignment, judgement: string): Ticket {
    requireStageAcceptance(ticket)
    const summary = this.options.resultReview?.acceptedSummary?.(ticket, assignment, judgement) ?? judgement
    return this.assignments.report(ticket.id, { state: 'ready', summary, question: null }, null)
  }
  /** The trusted executor supplies an evidence identity after checking its actual producer binding. */
  stage(ticketId: string, assignmentId: string, evidenceRef: string, summary: string, report?: WorkerReport, recovery?: ResultReportRecovery,
    workerState: WorkerReport['state'] | null = null): ResultReview {
    if (!evidenceRef.trim() || !summary.trim()) throw new Error('Result review requires evidence identity and summary')
    let { ticket, assignment } = this.current(ticketId, assignmentId)
    const contextRef = this.context(ticket, assignment), previous = assignment.resultReviews?.at(-1)
    const recovering = !!recovery && assignment.report?.state === recovery.state && assignment.report.summary === recovery.summary
      && assignment.report.at === recovery.at
    // The same blocker can be handed off after its human question becomes obsolete.
    const clearsAttention = !!ticket.attention && (report?.question === null || report?.state === 'ready')
    const scoped = ticket.acceptanceSpec || ticket.joinBarrier || ticket.completionPolicy
    if (!clearsAttention && previous?.evidenceRef === evidenceRef && previous.contextRef === contextRef && previous.summary === summary
      && (!scoped || previous.stageContext === stageContext(ticket))
      && (previous.decision || this.matchesReport(assignment, previous))) {
      // Recovered transport does not revoke an already committed judgement about this exact evidence and request.
      if (recovering && previous.decision?.kind === 'accept' && !ticket.delivery && !ticket.attention && !ticket.undelivered.length)
        this.reportAcceptance(ticket, assignment, previous.decision.summary)
      return previous
    }
    // The same evidence can return after a newer report or a transport failure. Restore its report and relay atomically
    // under a fresh CAS; chaining the last review prevents a historical decision from becoming current again.
    const id = key('result-review', ticketId, assignmentId, evidenceRef, contextRef, ...previous ? [previous.id] : [])
    if (assignment.state === 'pending') this.assignments.started(ticketId, assignmentId)
    // Blocked delivery remains visible; the owner can arrange remaining work with the undelivered input intact.
    const blocked = !!ticket.delivery || (!!ticket.attention && !clearsAttention) || report?.state === 'blocked' || report?.state === 'failed'
      || !recovering && (assignment.report?.state === 'blocked' || assignment.report?.state === 'failed')
    this.assignments.report(ticketId, { ...report, state: report?.state === 'failed' ? 'failed' : blocked ? 'blocked' : 'waiting', summary,
      question: clearsAttention ? null : report?.question }, workerState)
    ;({ ticket, assignment } = this.current(ticketId, assignmentId))
    const review: ResultReview = { id, evidenceRef, contextRef, summary, at: this.now() }
    assignment.resultReviews = [...assignment.resultReviews ?? [], review]
    if (scoped) review.stageContext = stageContext(ticket)
    this.repo.tickets.save(ticket)
    this.options.resultReview?.request(ticket, assignment, review)
    return review
  }
  resolve(ticketId: string, assignmentId: string, reviewId: string, decision: ResultReviewDecision): Ticket {
    // A committed duplicate is a read, even when its continuation has already produced another assignment.
    const saved = this.require(ticketId), prior = saved.assignments.find(item => item.id === assignmentId)?.resultReviews?.find(item => item.id === reviewId)
    if (prior?.decision) {
      const { at: _at, assignmentId: _next, ...committed } = prior.decision
      const identity = (value: ResultReviewDecision) => value.kind === 'accept' ? key(value.kind, value.summary)
        : key(value.kind, value.summary, value.instructions, JSON.stringify(value.targetInstanceIds?.length ? value.targetInstanceIds : [value.targetInstanceId ?? 'local']),
          JSON.stringify(value.rework?.map(item => [item.instanceId, item.evidenceRef, item.reason, item.detail]) ?? []))
      if (identity(committed) !== identity(decision)) throw new Error('Result review already has a different decision')
      return saved
    }
    const { ticket, assignment } = this.current(ticketId, assignmentId)
    const review = assignment.resultReviews?.at(-1)
    if (!review || review.id !== reviewId || review.contextRef !== this.context(ticket, assignment)) throw new Error('Result review is stale; read the current task and evidence')
    if (!this.matchesReport(assignment, review)) throw new Error('Result review was superseded by a newer executor report')
    if (this.policy().paused || this.options.admission?.frozen?.() || this.options.admission?.resume(ticket) === false) throw new Error('Result review is held by maintenance or pause')
    if (!this.dispatch.revalidate(ticket.mandate)) throw new UserError('mandateRevoked')
    if (!decision.summary.trim() || decision.kind === 'continue' && !decision.instructions.trim()) throw new Error('Result review requires its judgement and remaining work')
    if (decision.kind === 'accept' && ticket.undelivered.length) throw new Error('Unconsumed task inputs prevent completion; arrange the remaining work')
    if (decision.kind === 'accept') {
      if ((ticket.acceptanceSpec || ticket.joinBarrier) && hasPendingWork(ticket))
        throw new Error('还有未处理的消息或工作，请核对后再验收。')
      if (assignment.documentBinding && !delegatedDocumentHandoff(ticket, assignment)) throw new Error('请核对这次提交的文档和评审记录。')
      requireStageAcceptance(ticket)
      if (ticket.completionPolicy !== undefined && !completionPolicy.checkRequirements(ticket))
        throw new Error('还有交付要求没有满足，请核对所有拉取请求和验证结果。')
    }
    this.options.resultReview?.authorize?.(ticket, assignment, decision)
    review.decision = { ...decision, at: this.now() }
    this.repo.tickets.save(ticket)
    if (decision.kind === 'accept') return this.reportAcceptance(ticket, assignment, decision.summary)
    const next = this.tickets.continueReviewed(ticket, assignment, review.id, decision.instructions, decision.targetInstanceId, decision.targetInstanceIds)
    review.decision.assignmentId = next.id
    this.repo.tickets.save(ticket)
    return this.require(ticketId)
  }
}
