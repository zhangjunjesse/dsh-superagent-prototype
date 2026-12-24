/** A failed Router turn affects only the relay(s) it actually consumed. Never replace the producer report. */
import { latestAssignment, liveTicket, reportReference, type Assignment, type Evaluation, type ResultReview, type RouterFailure, type Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { ResultReviews } from './result-reviews.ts'

export type RouterRetry = { turn: number; id: string } & (
  { kind: 'candidate'; threadKey: string; triggerId: string } |
  { kind: 'department'; ticketId: string; assignmentId: string } |
  { kind: 'help'; ticketId: string; assignmentId: string } |
  { kind: 'review'; ticketId: string; assignmentId: string })
export const retryRelay = (id: string, turn: number) => 'router-retry:' + id + ':' + turn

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

  /** A failed child still needs its owner's judgement. Never retry the child or replace its report here. */
  private reviewable(ticket: Ticket, assignment: Assignment, review: ResultReview): boolean {
    const report = assignment.report
    if (!report || report.summary !== review.summary) return false
    if (report.state === 'waiting') return true
    return report.state === 'failed' && assignment.state === 'running' && report.at <= review.at
      && !ticket.delivery && !ticket.attention && !ticket.undelivered.length
      && this.options.resultReview?.ownsFailedReview?.(ticket, assignment, review) === true
  }

  /** Match durable DSH message ids through the caller's trusted relay mapping. A restored turn is idempotent. */
  failed({ providerRetryAfterMs, ...event }: Pick<RouterFailure, 'turn' | 'at' | 'code' | 'model' | 'selectedModel'> & { providerRetryAfterMs?: number },
    consumed: (requestId: string) => boolean, interruptedTurn?: number, omissionsOnly = false) {
    return this.repo.atomic(() => {
      let count = 0
      const update = (owner: Evaluation | ResultReview | RouterTodo, original: string, reportRef?: string, kind?: 'department' | 'help') => {
        const prior = owner.modelFailure
        // Ordinary interruptions retain their original assessment / handoff protocol.
        if (!prior && event.code === 'INTERRUPTED' && kind !== 'help') return false
        if (prior && (event.turn <= prior.turn || prior.reportRef !== reportRef)) return false
        const resumed = !prior && 'triggerIds' in owner && interruptedTurn !== undefined && interruptedTurn < event.turn
          && consumed('resume-candidate:' + owner.id + ':' + interruptedTurn)
        if (!resumed && !consumed(prior ? retryRelay(owner.id, prior.turn) : original)) return false
        const attempt = prior && prior.model === event.model ? prior.attempt + 1 : 1
        // A broken response format cannot be fixed by reissuing the same readiness decision every minute.
        const delay = event.code === 'AUTH' || kind === 'department' && event.code === 'MALFORMED_RESPONSE' ? undefined : [30_000, 120_000][attempt - 1]
        owner.modelFailure = { ...event, attempt, ...(reportRef && { reportRef }),
          ...(delay && { retryAt: new Date(Date.parse(event.at) + Math.max(delay, providerRetryAfterMs ?? 0)).toISOString() }) }
        count++
        return true
      }
      this.help?.consumed(event.turn, consumed)
      for (const kind of ['help', 'department'] as const) for (const todo of this[kind]?.pending() ?? []) {
        if (update(todo, todo.id, undefined, kind)) this[kind]!.save(todo)
      }
      if (omissionsOnly) return count
      for (const thread of this.repo.threads.active()) {
        const evaluation = thread.evaluating
        if (evaluation && update(evaluation, 'candidate:' + evaluation.id)) this.repo.threads.save(thread)
      }
      for (const ticket of this.repo.tickets.active()) {
        const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1)
        if (!liveTicket(ticket) || !assignment || assignment.state === 'ended' || !review || review.decision
          || !this.reviewable(ticket, assignment, review)) continue
        if (update(review, review.id, reportReference(assignment))) this.repo.tickets.save(ticket)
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
    for (const ticket of this.repo.tickets.active()) {
      const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1), failure = review?.modelFailure
      if (!liveTicket(ticket) || !assignment || assignment.state === 'ended' || !review || review.decision
        || !failure || failure.reportRef !== reportReference(assignment)) continue
      pending.push({ failure, target: { kind: 'review', id: review.id, turn: failure.turn, ticketId: ticket.id, assignmentId: assignment.id } })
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
    const due = (failure?: RouterFailure) => !!failure && failure.turn === target.turn && !failure.retrySentAt
      && (failure.model !== model && (target.kind !== 'department' || failure.selectedModel !== model)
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
    return !!ticket && liveTicket(ticket) && !ticket.delivery && !ticket.attention && !ticket.undelivered.length
      && assignment?.id === target.assignmentId && assignment.state === 'running'
      && review?.id === target.id && !review.decision && this.reviewable(ticket, assignment, review)
      && due(review.modelFailure) && review.modelFailure!.reportRef === reportReference(assignment)
      && this.options.admission?.resume(ticket) !== false && this.dispatch.revalidate(ticket.mandate)
      && this.options.resultReview?.canRetry?.(ticket) !== false && review.contextRef === this.reviews.context(ticket, assignment)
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
          || review.decision || review.modelFailure?.turn !== target.turn) return
        review.modelFailure.retrySentAt ??= this.now()
        this.repo.tickets.save(ticket)
      }
    })
  }
}
