/** The domain Engine: the single entry point of the core, and the role interfaces its callers receive. */
import { workerHelpPending, type WorkerHelpRequest, type WorkerHelpAnswer } from './worker-help.ts'
import { UserError } from './errors.ts'
import { Dispatches } from './dispatch.ts'
import { isoTime, latestAssignment, liveTicket } from './model.ts'
import { key } from './ids.ts'
import type { Assignment, ChannelRef, CommandReceipt, ConsumptionReceipt, Decision, PolicyEffect, ResultReview, ResultReviewDecision, ThreadRef, Ticket, Trigger } from './model.ts'
import type { Candidate, Repositories } from './ports.ts'
import type { EngineOptions } from './part.ts'
import { Assignments, MAX_CONTINUATIONS, type WorkerReport } from './assignments.ts'
import { Evals, type Outcome } from './evals.ts'
import { Intake, type ReceiveResult } from './intake.ts'
import { Replies, type Reply, type ReplyRequest } from './replies.ts'
import { pendingReview, Tickets } from './tickets.ts'
import { RouterRecovery } from './router-recovery.ts'
import { ResultReviews, type DepartmentMatchOrder, type ResultReportRecovery } from './result-reviews.ts'

export type { EngineOptions } from './part.ts'
export type { WorkerReport } from './assignments.ts'
export type { Outcome } from './evals.ts'
export type { ReceiveResult } from './intake.ts'
export type { Reply, ReplyRequest } from './replies.ts'

/**
 * Single transactional entry point for mutating Triggers, Threads, Decisions, Tickets, and Assignments.
 * Coordinates Intake, Evals, Tickets, Assignments, and Replies inside synchronous repository transactions while queuing side
 * effects through ports. Callers receive role-scoped `Pick` interfaces rather than the full engine.
 */
export class Engine {
  private readonly repo: Repositories
  private readonly replies: Replies
  private readonly tickets: Tickets
  private readonly assignments: Assignments
  private readonly evals: Evals
  private readonly intake: Intake
  private readonly dispatch: Dispatches
  readonly router: RouterRecovery
  private readonly reviews: ResultReviews
  constructor(private readonly options: EngineOptions) {
    this.repo = options.repo
    this.dispatch = new Dispatches(options)
    this.replies = new Replies(options)
    this.tickets = new Tickets(options, this.replies)
    this.assignments = new Assignments(options, this.tickets, this.replies)
    this.reviews = new ResultReviews(options, this.tickets, this.assignments)
    this.router = new RouterRecovery(options, this.reviews)
    this.evals = new Evals(options, this.tickets)
    this.intake = new Intake(options, this.tickets)
  }

  // Sources

  /**
   * A Source's request to take in a Trigger: store it once, fan it out to the tickets that subscribe to its Threads (to an
   * ended one only a person's message, which resumes it at once unless processing is paused, and to none a person stopped),
   * and queue it for Eval on its primary Thread unless a ticket's worker decides it (see `followupOwners`).
   * Triggers that arrive while an Eval of that Thread runs wait together for the next one.
   */
  receive(trigger: Trigger): ReceiveResult { return this.repo.atomic(() => this.intake.receive(trigger)) }
  commandReceipt(triggerId: string): CommandReceipt | undefined { return this.dispatch.lookup(triggerId) }
  /**
   * A Source's request to make an open ticket follow one of its Threads, such as a pull request's, `own` when the ticket
   * opened it: the ticket subscribes to it, and a ready report ends it only once `followsDone` holds (see `Tickets.followsDone`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bindThread(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    return this.repo.atomic(() => this.tickets.bind(ticketId, thread, own))
  }
  /**
   * A Source's fact that a Thread closed, such as its pull request's merge, at the time it happened. An open ticket that
   * follows it ends once it is done with the Threads it follows, unless work resumed since the close has not finished, or
   * its worker took up a person's message the ticket decides after its latest report.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
    this.repo.atomic(() => { this.tickets.threadClosed(thread, outcome, isoTime(at)) })
  }

  // The clock

  /**
   * Requeues overdue Evals up to `REQUEUES` times before recording `unavailable` (undelivered Evals never expire), starts the
   * Evals of Threads whose queued Triggers wait, and resumes ended tickets a person's message reached while processing was
   * paused. While processing is paused, nothing expires: each Eval in progress notes when the pause began, and its deadline
   * moves forward by the pause's length once processing resumes. Each Eval and each ticket update takes one transaction.
   */
  evaluateDue(): void {
    const policy = this.options.policy()
    const frozen = this.options.admission?.frozen?.() === true
    const clockPolicy = frozen ? { ...policy, paused: true } : policy
    for (const thread of this.repo.threads.active()) if (thread.evaluating) this.repo.atomic(() => { this.evals.due(thread, clockPolicy) })
    if (policy.paused || frozen) return
    for (const ticket of this.repo.tickets.active()) {
      if (!liveTicket(ticket) && ticket.undelivered.length) this.repo.atomic(() => { this.tickets.wake(ticket.id) })
    }
    for (const thread of this.repo.threads.active()) {
      if (thread.pending.length && !thread.evaluating) this.repo.atomic(() => { this.evals.start(thread.key, policy) })
    }
  }

  // The main Session

  /** The candidate of the Eval that holds a Trigger, as its assessor sees it; undefined while no Eval holds it. */
  candidate(triggerId: string): Candidate | undefined { return this.evals.candidate(triggerId) }
  /**
   * Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does, such as a person's explicit
   * request the main Session routes. A proactive candidate is accepted only in `auto` mode with enabled rules its assessment
   * matched, and a Trigger that already started a ticket returns that ticket's Decision. An invalid stop is recorded as
   * `ignore`; one judged under an older Policy as `unavailable`.
   * @throws UserError when the Trigger is unknown or not admissible, `outcome.evalId` names an Eval that has finished, a
   * ticket's worker still decides the Trigger and the outcome is not a stop, or an inferred candidate is accepted outside `auto`
   * mode or without enabled matching rules.
   */
  decide(triggerId: string, outcome: Outcome): Decision {
    return this.consume(triggerId, outcome.kind, outcome.kind === 'stop' ? outcome.ticketId : undefined,
      () => this.evals.decide(triggerId, outcome), receipt => receipt.decisionId ? this.repo.decisions.get(receipt.decisionId) : undefined)
  }
  /**
   * Attach a Trigger to a ticket that the message points at: the ticket follows the Trigger's Threads and receives it as an
   * Input with the routing note, and the Eval that holds the Trigger ends, since the ticket has it now; the other Triggers of
   * its batch wait for a fresh Eval. A note for an Input the worker already received goes out as a new Input, and so does a
   * message the ticket let go, read for context only, or had before it ended. An ended ticket resumes under its Mandate, at
   * once unless processing is paused.
   * @throws UserError for a ticket a person stopped, which withdrew its Mandate, or one whose Mandate the Policy no longer holds.
   */
  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    return this.consume(triggerId, 'attach', ticketId, () => {
      // A message this ticket's worker handed back is not its work: attached here, no worker would decide it, and it could not be handed back again.
      const handedBack = this.repo.triggers.disposition(triggerId)?.handbacks?.some(item => item.ticketId === ticketId)
      if (handedBack) throw new UserError('handedBackHere')
      const trigger = this.tickets.attachable(ticketId, triggerId)
      // Tickets.attach revalidates delegated inputs. Keep the pending command
      // visible until its receipt replaces the queue as evidence of ownership.
      this.tickets.attach(ticketId, trigger, note)
      this.dispatch.answer(trigger)
      this.dispatch.commit(trigger, { outcome: 'applied', ticketId,
        inputId: this.repo.tickets.get(ticketId)!.inputs.find(input => input.kind === 'trigger' && input.triggerId === triggerId)?.id })
      this.evals.withdraw(trigger)
      this.evals.routed(triggerId, ticketId)
      this.tickets.wake(ticketId)
      return this.repo.tickets.get(ticketId)!
    }, receipt => receipt.outcome === 'applied' && receipt.ticketId === ticketId ? this.repo.tickets.get(ticketId) : undefined)
  }

  /** Refusals commit their audit/terminal receipt before surfacing as errors; task mutations still roll back together. */
  private consume<T>(triggerId: string, operation: string, ticketId: string | undefined, apply: () => T,
    replay: (receipt: ConsumptionReceipt) => T | undefined): T {
    const result = this.repo.atomic(() => {
      const trigger = this.repo.triggers.get(triggerId)
      if (!trigger) throw new UserError('unknownTrigger')
      this.dispatch.assertConsumptionBatch(trigger)
      if (!trigger.dispatch) return { value: apply() }
      const receipt = this.dispatch.receipt(trigger)
      if (receipt) {
        const value = replay(receipt)
        return value === undefined ? { error: new UserError('commandConsumed') } : { value }
      }
      const proposal = this.dispatch.proposal(trigger, operation, ticketId)
      if (proposal) {
        this.dispatch.attempt(trigger, operation, ticketId, proposal)
        return { error: new UserError('commandRouteRefused', { reason: proposal }) }
      }
      const failure = this.dispatch.admission(trigger) ?? this.dispatch.control(trigger)
      if (failure) {
        this.dispatch.commit(trigger, { ...failure, ...(trigger.dispatch.targetTicketId ? { ticketId: trigger.dispatch.targetTicketId } : {}) })
        this.evals.consumed(triggerId)
        return { error: new UserError('commandRouteRefused', { reason: failure.reason }) }
      }
      return { value: apply() }
    })
    if ('error' in result && result.error) throw result.error
    return result.value!
  }
  /**
   * Request one observation of an open worker without disturbing a pending handoff.
   * @returns whether the worker was asked.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean { return this.repo.atomic(() => this.tickets.requestStatus(ticketId)) }
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where the person's message was
   * written, attention where the message that raised the question was, else, like a result, to the conversation the ticket
   * started in. A message queued before is not queued again (see `Replies.reply`).
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket that
   * is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply { return this.repo.atomic(() => this.replies.reply(request)) }

  // People, through the panel or the main Session

  /** The assessor delivered an Eval's candidate to its Session: the Eval's deadline counts from now. */
  candidateDelivered(evalId: string): void { this.repo.atomic(() => { this.evals.delivered(evalId, this.options.policy()) }) }
  /** Pauses active Eval deadlines across a clean host shutdown so restart downtime does not expire in-flight assessments. */
  pauseEvalsForShutdown(): void { this.repo.atomic(() => { this.evals.pauseForShutdown() }) }
  /**
   * Queue a stored Trigger for a fresh Eval, such as a person's replay; returns false while an Eval holds it.
   * @throws UserError when the trigger is unknown.
   */
  reevaluate(triggerId: string): boolean { return this.repo.atomic(() => this.evals.reevaluate(triggerId)) }
  /** Administrative cancellation of an exact assessment/input; records the original ignored Decision and command receipt. */
  cancelAssessment(triggerId: string, reason: string, expectedEvalId?: string): boolean {
    return this.repo.atomic(() => this.evals.cancel(triggerId, reason, expectedEvalId))
  }
  /**
   * A person dismisses the problem an unavailable Decision shows: the overview lists it no more.
   * @throws UserError for a Decision that is unknown or not unavailable.
   */
  dismiss(decisionId: string): Decision { return this.repo.atomic(() => this.evals.dismiss(decisionId)) }
  /**
   * Drop every ticket's Subscription to a Thread, until a new Decision subscribes one again.
   * @returns whether a Subscription was dropped.
   */
  unsubscribe(thread: string): boolean { return this.repo.atomic(() => this.tickets.dropSubscriptions(thread, 'person')) }
  /**
   * A person stops a ticket, which withdraws its Mandate: it ends and receives nothing more.
   * @throws UserError when the ticket is unknown.
   */
  stopTicket(ticketId: string, reason?: string): Ticket { return this.repo.atomic(() => this.tickets.stop(ticketId, reason)) }
  /** Invoked by the bound executor after all of this ticket's stop acknowledgements have been persisted. */
  confirmCancellation(ticketId: string): void { this.repo.atomic(() => this.tickets.confirmCancellation(ticketId)) }
  /**
   * A person retries a ticket whose worker reported failed or blocked (or whose input delivery failed): the stalled
   * Assignment ends and a new one starts under the same Mandate.
   * An executor owner can retain the request durably and return the current Ticket while its old execution is verified stopped.
   * @throws UserError when the ticket is unknown, has ended, or is not retryable.
   */
  retryTicket(ticketId: string): Ticket { return this.repo.atomic(() => this.tickets.retry(ticketId)) }

  // The Executor

  /**
   * The Executor's fact that an Assignment runs; the Inputs that wait for it go out.
   * @throws UserError when the ticket is unknown.
   */
  assignmentStarted(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.started(ticketId, assignmentId) })
  }
  /**
   * The Executor's fact that Inputs reached the Assignment that runs the ticket, which clears a failed delivery. A fact about
   * an Assignment that no longer runs is dropped. Its worker reads each once its Session takes it into a step (`inputsRead`).
   */
  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[], steer = false): void {
    this.repo.atomic(() => { this.assignments.delivered(ticketId, assignmentId, inputIds, steer) })
  }
  /**
   * The Executor's fact that the worker's Session of an open ticket took the messages that carried Inputs into a step, from
   * which its model reads them: a report or the end of a turn after that counts them as read at the ticket's end.
   * @throws UserError when the ticket is unknown.
   */
  inputsRead(ticketId: string, inputIds: string[]): void {
    this.repo.atomic(() => { this.assignments.read(ticketId, inputIds) })
  }
  /** The Executor's fact that a turn of the worker of the Assignment that runs the ticket ended, after a report too. */
  turnEnded(ticketId: string, assignmentId: string, userCancelled = false): void {
    this.repo.atomic(() => { this.assignments.turnEnded(ticketId, assignmentId, userCancelled) })
  }
  /** A verified quiet turn either rests, queues one more turn, or escalates through the normal review path. */
  workerQuiet(ticketId: string, assignmentId: string, revision: number): Ticket | undefined {
    return this.repo.atomic(() => {
      const result = this.assignments.quiet(ticketId, assignmentId, revision)
      if (result === 'exhausted') return this.blockRecovery(ticketId, assignmentId,
        `已自动续做 ${MAX_CONTINUATIONS} 次，工作仍未完成，也没有后台任务在运行。请核对已有成果和剩余工作后再重试。`)
      return result === 'queued' ? this.repo.tickets.get(ticketId) : undefined
    })
  }
  blockRecovery(ticketId: string, assignmentId: string, summary: string): Ticket | undefined {
    return this.repo.atomic(() => {
      const current = this.repo.tickets.get(ticketId), assignment = current && latestAssignment(current)
      if (!current || !liveTicket(current) || assignment?.id !== assignmentId || assignment.state === 'ended') return
      // A launch refused before admission must not start via ResultReviews.stage and deliver its recovery note.
      const updated = assignment.state === 'pending' ? this.assignments.report(ticketId, { state: 'blocked', summary }, null)
        : this.report(ticketId, { state: 'blocked', summary }, 'executor')
      const state = latestAssignment(updated)!.execution!
      state.managedBackgroundWork = assignment.execution?.managedBackgroundWork
      this.repo.tickets.save(updated)
      return updated
    })
  }
  mayResumeWorker(ticketId: string, assignmentId: string, requestId?: string | { launch: true }): boolean {
    return this.assignments.mayResume(ticketId, assignmentId, requestId)
  }
  continuationAccepted(ticketId: string, assignmentId: string, requestId: string): void {
    this.repo.atomic(() => { this.assignments.acceptedContinuation(ticketId, assignmentId, requestId) })
  }
  supersedeContinuation(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.supersedeContinuation(ticketId, assignmentId) })
  }
  /** The Executor's fact that delivering Inputs to the Assignment that runs the ticket failed; the ticket shows it until a delivery succeeds. */
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    this.repo.atomic(() => { this.assignments.deliveryFailed(ticketId, assignmentId, error) })
  }
  /**
   * A worker's request, through its Executor, to mark a Thread attached to its ticket unrelated, for `reason`: only that
   * ticket's Subscription drops, until a new Decision subscribes it again.
   * @throws UserError when the ticket is unknown, or for the Thread the ticket started on, one a Source bound it to (such as
   * its pull request's), or one it does not follow.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    this.repo.atomic(() => { this.tickets.markUnrelated(ticketId, thread, reason) })
  }
  /**
   * An Executor's Subscription to a Thread it found related, for context: see `Tickets.followForContext` and `Thread.context`.
   * @returns false when the ticket already follows the Thread.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, thread: ThreadRef): boolean {
    return this.repo.atomic(() => this.tickets.followForContext(ticketId, thread))
  }
  /**
   * A fact the main Session gives an open ticket's Executor: see `Tickets.note`.
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket { return this.repo.atomic(() => this.tickets.note(ticketId, text)) }
  /**
   * An Executor's hand-back of a message that reached its ticket but asks for more than it: see `Evals.handback`.
   * @returns whether it was queued for Eval: false while another ticket still decides it, and for one this ticket did not decide (see `Evals.handback`).
   * @throws UserError when the ticket or trigger is unknown, the trigger did not reach the ticket, or the ticket already handed it back.
   */
  handback(ticketId: string, triggerId: string, reason: string): boolean {
    return this.repo.atomic(() => this.evals.handback(ticketId, triggerId, reason))
  }
  /** A status steer cannot revise a handoff or answer a question raised by the preceding work. */
  statusSuperseded(ticket: Ticket): boolean {
    const assignment = latestAssignment(ticket), execution = assignment?.execution
    return liveTicket(ticket) && assignment?.state === 'running' && !!execution?.probe
      && (execution.disposition === 'handoff' || !!ticket.attention && !ticket.attention.answeredBy || !!this.pendingReview(ticket))
  }
  /**
   * Record a report on an open ticket's current Assignment. Its question for a person (`attention`) is asked, kept, or
   * cleared (`null` or a `ready` report), and a replaced attention question whose reply has not been sent yet is withdrawn
   * from the outbox. A `blocked` or `failed` report holds back automated inputs until a human message arrives. A `dropped`
   * report ends the ticket, and a `ready` report ends it: `completed` without followed Threads, else with the `followsDone`
   * outcome once `followsDone` holds. With result-review integration, a reviewed continuation's results, blockers and
   * failures return to the owning main Session; only its current acceptance can complete the original goal.
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question that comes with a ready result or an
   * answer, or a question or answer that names a message that is not a person's or did not reach the ticket.
   */
  report(ticketId: string, report: WorkerReport, origin?: 'worker' | 'executor'): Ticket {
    return this.repo.atomic(() => {
      const ticket = this.repo.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
      // Real executor failures and recovery blockers still belong to the implementation.
      if (ticket && (origin !== 'executor' || report.state === 'progress' || report.state === 'waiting')
        && this.statusSuperseded(ticket)) return ticket
      if (ticket && workerHelpPending(ticket) && report.state === 'ready') throw new Error('Resolve pending Worker help before reporting ready')
      if (report.workerHelp && report.state !== 'progress') throw new Error('Worker help requires a progress report')
      // Child projections and recovery actions are not statements by the local worker.
      const workerState = origin !== 'executor' && ticket && assignment && !assignment.executionTargets?.length
        && (!assignment.executionTarget || assignment.executionTarget === 'local')
        && (origin === 'worker' || this.options.localRecovery?.(ticket, assignment) !== false) ? report.state : null
      // Ordinary local ready reports retain their original semantics. A reviewed task's local continuation returns to its owner.
      const localContinuation = !!assignment && (!!assignment.continuation || !!ticket && report.state === 'ready' && this.options.resultReview?.reviewLocal?.(ticket))
        && (!assignment.executionTarget || assignment.executionTarget === 'local')
        && !assignment.executionTargets?.length
      if (this.options.resultReview && localContinuation && ['ready', 'dropped', 'blocked', 'failed'].includes(report.state)) {
        if (report.state === 'ready' && report.question) throw new UserError('questionWithResult')
        this.reviews.stage(ticketId, assignment.id, key('local-result', assignment.id, report.state, report.summary, report.question ?? ''),
          report.summary, report, undefined, workerState)
        return this.repo.tickets.get(ticketId)!
      }
      return this.assignments.report(ticketId, report, workerState)
    })
  }
  /** The parent transport supplies the authenticated original delegation, never a model-supplied identity. */
  answerWorkerHelp(ticketId: string, assignmentId: string, answer: WorkerHelpAnswer, delegationId: string): Ticket {
    return this.repo.atomic(() => this.assignments.answerWorkerHelp(ticketId, assignmentId, answer, delegationId))
  }
  forwardWorkerHelp(ticketId: string, assignmentId: string, request: WorkerHelpRequest, branchId: string): WorkerHelpRequest {
    return this.repo.atomic(() => this.assignments.forwardWorkerHelp(ticketId, assignmentId, request, branchId))
  }
  finishForwardedHelp(ticketId: string, assignmentId: string, id: string, superseded = false): void {
    this.repo.atomic(() => { this.assignments.finishForwardedHelp(ticketId, assignmentId, id, superseded) })
  }
  workerHelpAvailable(ticket: Ticket): boolean { return this.assignments.workerHelpAvailable(ticket) }
  mayDeliverHelp(ticketId: string, assignmentId: string): void { this.assignments.mayDeliverHelp(ticketId, assignmentId) }
  /** Current report and evidence must still refer to the same request. */
  pendingReview(ticket: Ticket): ResultReview | undefined {
    const assignment = latestAssignment(ticket)
    return assignment && pendingReview(this.options, ticket, assignment)
  }
  /** A verified executor result waits for the owner; recovery can replace only the named stale transport report. */
  stageResultReview(ticketId: string, assignmentId: string, evidenceRef: string, summary: string, recovery?: ResultReportRecovery, report?: WorkerReport): ResultReview {
    return this.repo.atomic(() => this.reviews.stage(ticketId, assignmentId, evidenceRef, summary, report, recovery))
  }
  /** Only for remembering a negative match. Acceptance and continuation use the full execution context. */
  departmentMatchContext(ticket: Ticket, assignment: Assignment, order: DepartmentMatchOrder = 'matching'): string {
    return this.reviews.context(ticket, assignment, order)
  }
  /** Accept evidence or start remaining work under the existing mandate, with stale decisions refused atomically. */
  resolveResultReview(ticketId: string, assignmentId: string, reviewId: string, decision: ResultReviewDecision): Ticket {
    return this.repo.atomic(() => this.reviews.resolve(ticketId, assignmentId, reviewId, decision))
  }
  /**
   * Handles an assignment that was running when the host stopped: restarts it with a recovery note unless its latest report is
   * `waiting`, `ready`, `blocked`, or `failed` and no Input reached its worker after that report, in which case it keeps its
   * Session and state and gets the Inputs that wait for it.
   */
  assignmentInterrupted(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.interrupted(ticketId, assignmentId) })
  }

  // Settings

  /**
   * The Policy changed: each open ticket in `effects` is told how the change bears on it, and Evals in progress start again
   * under the new version.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect> = new Map()): void {
    this.repo.atomic(() => { this.tickets.policyChanged(from, to, effects); this.evals.policyChanged(from, to) })
  }
}

/** What Sources ask and tell the Engine. */
export type EngineForSources = Pick<Engine, 'receive' | 'commandReceipt' | 'bindThread' | 'threadClosed'>
/** What the main Session asks of the Engine. */
export type EngineForMainSession = Pick<Engine, 'candidate' | 'candidateDelivered' | 'decide' | 'attach' | 'reply' | 'requestStatus' | 'note' | 'resolveResultReview'>
/** What people ask of the Engine, through the panel or the main Session. */
export type EngineForPeople = Pick<Engine, 'stopTicket' | 'retryTicket' | 'reevaluate' | 'unsubscribe' | 'dismiss'>
/** What Settings tells the Engine. */
export type EngineForSettings = Pick<Engine, 'policyChanged'>
/** What the Executor tells the Engine, and what its workers ask of it. */
export type EngineForExecutor = Pick<Engine, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed'
  | 'pendingReview' | 'statusSuperseded' | 'workerQuiet' | 'mayResumeWorker' | 'continuationAccepted' | 'supersedeContinuation' | 'blockRecovery'
  | 'mayDeliverHelp' | 'workerHelpAvailable' | 'assignmentInterrupted' | 'report' | 'markUnrelated' | 'handback' | 'followForContext' | 'reply'>
