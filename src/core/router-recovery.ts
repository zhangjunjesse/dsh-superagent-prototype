/** A failed Router turn affects only the relay(s) it actually consumed. Never replace the producer report. */
import { key } from './ids.ts'
import { latestAssignment, liveTicket, reportReference, type Assignment, type Evaluation, type ResultReview, type RouterFailure, type Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { ResultReviews } from './result-reviews.ts'

export type RouterRetry = { turn: number; id: string; deliverySeq?: number } & (
  { kind: 'candidate'; threadKey: string; triggerId: string } |
  { kind: 'department'; ticketId: string; assignmentId: string } |
  { kind: 'help'; ticketId: string; assignmentId: string } |
  { kind: 'review'; ticketId: string; assignmentId: string })
export const retryRelay = (id: string, turn: number, deliverySeq?: number) => deliverySeq === undefined
  ? 'router-retry:' + id + ':' + turn : 'review-redelivery:' + id + ':' + deliverySeq
const retryDelays = [30_000, 120_000]
export type RouterTurnFailure = Pick<RouterFailure, 'turn' | 'at' | 'code' | 'model' | 'selectedModel'> & {
  providerRetryAfterMs?: number
  /** An unclassified error remains an omission for other owners. Only the exact review records the error. */
  reviewError?: { code: RouterFailure['code']; providerRetryAfterMs?: number }
  /** Other owners have their own interruption protocols. This observation cannot establish a missed review. */
  skipReview?: true
}

export interface RouterTodo {
  id: string
  ticketId: string
  assignmentId: string
  modelFailure?: RouterFailure
}
export type RouterHelpTodo = RouterTodo
interface RouterTodoOwner {
  pending(): RouterTodo[]
  save(todo: RouterTodo): void
}
export interface RouterDepartmentOwner extends RouterTodoOwner {
  pending(): (RouterTodo & { previousId?: string; legacy?: boolean })[]
  restoreOffer(id: string, text: string): void
  card(id: string, turn: number): string | undefined
  withdrawn(id: string, turn: number, state: 'cancelled' | 'revoked'): void
}
export interface RouterHelpOwner extends RouterTodoOwner {
  card(id: string): string | undefined
  consumed(turn: number, includes: (id: string) => boolean): void
}

/** Keeps failures with the active Eval or review. The original deadline, mandate and evidence still govern each decision. */
export class RouterRecovery extends EnginePart {
  help?: RouterHelpOwner
  department?: RouterDepartmentOwner
  constructor(options: EngineOptions, private readonly reviews: ResultReviews) { super(options) }

  /** A legacy offer without its original body can use the initial review only while its full execution fence still matches. */
  matchesReview(ticket: Ticket, assignment: Assignment, review: ResultReview): boolean {
    return review.contextRef === this.reviews.context(ticket, assignment)
  }

  /** A prior question blocks a retry, but cannot hide a terminal receipt for a verified failure. */
  private reviewable(ticket: Ticket, assignment: Assignment, review: ResultReview, terminalReceipt = false): boolean {
    // Engine.report binds a local continuation directly to its failed result.
    // Only delegated producers have a separate submission receipt to verify.
    const localFailure = assignment.report?.state === 'failed' && !!assignment.continuation && !assignment.executionTargets?.length
      && (!assignment.executionTarget || assignment.executionTarget === 'local')
      && review.evidenceRef === key('local-result', assignment.id, 'failed', review.summary, '')
    // Unconsumed notes require continuation. A completed child can retain its answered blocker.
    return this.reviews.matchesReport(assignment, review) && !ticket.delivery
      && (!ticket.attention || (assignment.report?.state === 'blocked' || assignment.report?.state === 'failed') && !!ticket.attention.answeredBy
        || terminalReceipt && assignment.report?.state === 'failed')
      && (assignment.report?.state !== 'failed' || localFailure || this.options.resultReview?.ownsFailedReview?.(ticket, assignment, review) === true)
      && this.options.resultReview?.canRetry?.(ticket) !== false && this.matchesReview(ticket, assignment, review)
  }

  private *openReviews() {
    for (const ticket of this.repo.tickets.active()) {
      const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1)
      // Exclude obsolete evidence even on upgrade. Temporary holds must not remove pending failures from the clock.
      if (!liveTicket(ticket) || !assignment || !review || review.decision || !this.reviews.matchesReport(assignment, review)) continue
      yield { ticket, assignment, review }
    }
  }

  /** Only the still-current relay can lack a terminal receipt after a restart, including a lost retry receipt. */
  *reviewRelays() {
    for (const { review } of this.openReviews()) {
      yield review.modelFailure ? retryRelay(review.id, review.modelFailure.turn, review.modelFailure.deliverySeq) : review.id
    }
  }

  /** The host confirmed that an acknowledged input cannot reach a reader. Keep the
   * last real turn as a lower bound and use the lost delivery for retry identity. */
  lostReview(requestId: string, deliverySeq: number, time: number, model: string): boolean {
    if (!Number.isSafeInteger(deliverySeq) || deliverySeq < 0 || !Number.isFinite(time) || Math.abs(time) > 8.63e15) return false
    return this.repo.atomic(() => {
      for (const { ticket, assignment, review } of this.openReviews()) {
        const prior = review.modelFailure, reportRef = reportReference(assignment)
        const current = prior ? retryRelay(review.id, prior.turn, prior.deliverySeq) : review.id
        if (current !== requestId || prior && prior.reportRef !== reportRef || !this.reviewable(ticket, assignment, review, true)) continue
        const attempt = prior && (prior.model === model || prior.selectedModel === model) ? prior.attempt + 1 : 1
        // A blocked or failed producer can now be surfaced. A completed producer
        // still needs a judgement and follows the ordinary bounded retry policy.
        const delay = assignment.report?.state === 'waiting' && retryDelays[attempt - 1]
        review.modelFailure = { code: 'INTERRUPTED', model, turn: prior?.turn ?? 0, deliverySeq, reportRef, attempt,
          at: new Date(time).toISOString(), ...(delay && { retryAt: new Date(time + delay).toISOString() }) }
        this.repo.tickets.save(ticket)
        return true
      }
      return false
    })
  }

  /** Match durable DSH message ids through the caller's trusted relay mapping. A restored turn is idempotent. */
  failed({ providerRetryAfterMs, skipReview, reviewError, ...event }: RouterTurnFailure,
    consumed: (requestId: string) => boolean, interruptedTurn?: number, omissionsOnly = false) {
    return this.repo.atomic(() => {
      let count = 0
      const update = (owner: Evaluation | ResultReview | RouterTodo, kind: RouterRetry['kind'], reportRef?: string, verify?: (terminal: boolean) => boolean, forceTerminal = false) => {
        const prior = owner.modelFailure
        // Ordinary interruptions retain their original assessment / handoff protocol.
        if (!prior && event.code === 'INTERRUPTED' && kind !== 'help' && kind !== 'review') return false
        if (prior && (event.turn < prior.turn || event.turn === prior.turn && prior.deliverySeq === undefined || prior.reportRef !== reportRef)) return false
        const resumed = !prior && 'triggerIds' in owner && interruptedTurn !== undefined && interruptedTurn < event.turn
          && consumed('resume-candidate:' + owner.id + ':' + interruptedTurn)
        const original = kind === 'candidate' ? 'candidate:' + owner.id : owner.id
        if (!resumed && !consumed(prior ? retryRelay(owner.id, prior.turn, prior.deliverySeq) : original)) return false
        const attempt = prior && (prior.model === event.model || kind === 'review' && prior.selectedModel && prior.selectedModel === event.selectedModel)
          ? prior.attempt + 1 : 1
        const { code, providerRetryAfterMs: retryAfter } = kind === 'review' && reviewError
          ? reviewError : { code: event.code, providerRetryAfterMs }
        // A broken response format cannot be fixed by reissuing the same readiness decision every minute.
        const delay = forceTerminal || code === 'AUTH' || kind === 'department' && code === 'MALFORMED_RESPONSE' ? undefined : retryDelays[attempt - 1]
        if (verify && !verify(delay === undefined)) return false
        owner.modelFailure = { ...event, code, attempt, ...(reportRef && { reportRef }),
          ...(delay && { retryAt: new Date(Date.parse(event.at) + Math.max(delay, retryAfter ?? 0)).toISOString() }) }
        count++
        return true
      }
      this.help?.consumed(event.turn, consumed)
      for (const kind of ['help', 'department'] as const) for (const todo of this[kind]?.pending() ?? []) {
        if (update(todo, kind)) this[kind]!.save(todo)
      }
      if (!omissionsOnly) for (const thread of this.repo.threads.active()) {
        const evaluation = thread.evaluating
        if (evaluation && update(evaluation, 'candidate')) this.repo.threads.save(thread)
      }
      if (skipReview) return count
      for (const { ticket, assignment, review } of this.openReviews()) {
        const forceTerminal = assignment.report?.state === 'failed' && !!ticket.attention && !ticket.attention.answeredBy
        const verify = (terminal: boolean) => this.reviewable(ticket, assignment, review, terminal)
        if (update(review, 'review', reportReference(assignment), verify, forceTerminal)) this.repo.tickets.save(ticket)
      }
      return count
    })
  }

  /** Read the current blockers from their owners, including after a restart. Never infer one from report text. */
  pending() {
    const pending: { target: RouterRetry; failure: RouterFailure }[] = []
    for (const thread of this.repo.threads.active()) {
      const evaluation = thread.evaluating, failure = evaluation?.modelFailure
      const triggerId = evaluation?.triggerIds[0]
      if (evaluation && triggerId && failure) pending.push({ failure, target: { kind: 'candidate', id: evaluation.id,
        turn: failure.turn, threadKey: thread.key, triggerId } })
    }
    for (const { ticket, assignment, review } of this.openReviews()) {
      const failure = review.modelFailure
      if (!failure || failure.reportRef !== reportReference(assignment)) continue
      pending.push({ failure, target: { kind: 'review', id: review.id, turn: failure.turn, ticketId: ticket.id, assignmentId: assignment.id,
        ...(failure.deliverySeq !== undefined && { deliverySeq: failure.deliverySeq }) } })
    }
    for (const kind of ['help', 'department'] as const) for (const todo of this[kind]?.pending() ?? []) {
      const failure = todo.modelFailure
      if (failure) pending.push({ failure, target: { kind, id: todo.id, turn: failure.turn,
        ticketId: todo.ticketId, assignmentId: todo.assignmentId } })
    }
    return pending
  }

  authorizeHelp(ticket: Ticket, assignmentId: string): boolean {
    const assignment = latestAssignment(ticket)
    return !this.policy().paused && !this.options.admission?.frozen?.() && liveTicket(ticket)
      && assignment?.id === assignmentId && assignment.state !== 'ended'
      && this.options.admission?.resume(ticket) !== false && this.dispatch.revalidate(ticket.mandate)
  }

  /** Recheck admission immediately before delivery. A changed, applied model can resume an exhausted request. */
  eligible(target: RouterRetry, model: string): boolean {
    const policy = this.policy(), now = this.now()
    if (policy.paused || this.options.admission?.frozen?.()) return false
    const due = (failure?: RouterFailure) => !!failure && failure.turn === target.turn && failure.deliverySeq === target.deliverySeq && !failure.retrySentAt
      && (failure.model !== model && (target.kind !== 'department' && target.kind !== 'review' || failure.selectedModel !== model)
        || !!failure.retryAt && failure.retryAt <= now)
    if (target.kind === 'candidate') {
      const evaluation = this.repo.threads.get(target.threadKey)?.evaluating
      if (evaluation?.id !== target.id || !evaluation.delivered || evaluation.deadline <= now || evaluation.pausedAt
        || evaluation.policyVersion !== policy.version || !due(evaluation.modelFailure) || evaluation.triggerIds[0] !== target.triggerId) return false
      return evaluation.triggerIds.every(id => {
        const trigger = this.repo.triggers.get(id), disposition = this.repo.triggers.disposition(id)
        return !!trigger && disposition?.evalId === target.id && !disposition.consumption &&
          this.options.admission?.evaluate(trigger) !== false && !this.dispatch.admission(trigger)
      })
    }
    const ticket = this.repo.tickets.get(target.ticketId), assignment = ticket && latestAssignment(ticket)
    const review = assignment?.resultReviews?.at(-1)
    if (target.kind === 'help' || target.kind === 'department') return !!ticket && liveTicket(ticket) && assignment?.id === target.assignmentId
      && assignment.state !== 'ended' && this.options.admission?.resume(ticket) !== false && this.dispatch.revalidate(ticket.mandate)
      && due(this[target.kind]?.pending().find(item => item.id === target.id && item.ticketId === ticket.id
        && item.assignmentId === target.assignmentId)?.modelFailure)
      && (target.kind !== 'department' || !!review && !review.decision && review.contextRef === this.reviews.context(ticket, assignment)
        && !!this.department?.card(target.id, target.turn))
    return !!ticket && liveTicket(ticket) && assignment?.id === target.assignmentId && review?.id === target.id && !review.decision
      && due(review.modelFailure) && review.modelFailure!.reportRef === reportReference(assignment)
      && this.reviewable(ticket, assignment, review)
      && this.options.admission?.resume(ticket) !== false && this.dispatch.revalidate(ticket.mandate)
  }

  /** Acknowledgment cannot clear a later failure or replace the original evidence. */
  sent(target: RouterRetry): void {
    this.repo.atomic(() => {
      if (target.kind === 'candidate') {
        const thread = this.repo.threads.get(target.threadKey), evaluation = thread?.evaluating
        if (!thread || evaluation?.id !== target.id || evaluation.modelFailure?.turn !== target.turn) return
        evaluation.modelFailure.retrySentAt ??= this.now()
        this.repo.threads.save(thread)
      } else if (target.kind === 'help' || target.kind === 'department') {
        const todo = this[target.kind]?.pending().find(item => item.id === target.id && item.ticketId === target.ticketId
          && item.assignmentId === target.assignmentId)
        if (todo?.modelFailure?.turn !== target.turn) return
        todo.modelFailure.retrySentAt ??= this.now()
        this[target.kind]!.save(todo)
      } else {
        const ticket = this.repo.tickets.get(target.ticketId), assignment = ticket && latestAssignment(ticket)
        const review = assignment?.resultReviews?.at(-1)
        if (!ticket || !liveTicket(ticket) || assignment?.id !== target.assignmentId || review?.id !== target.id
          || review.decision || review.modelFailure?.turn !== target.turn || !this.reviews.matchesReport(assignment, review)
          || review.modelFailure.deliverySeq !== target.deliverySeq || review.modelFailure.reportRef !== reportReference(assignment)) return
        review.modelFailure.retrySentAt ??= this.now()
        this.repo.tickets.save(ticket)
      }
    })
  }
}
