/** What the Executor and its workers report about the Assignments that run tickets. */
import { answerWorkerHelp, forwardedHelpId, isForwardedHelp, recordHelpDisposition, recordWorkerHelp, workerHelpEnabled, workerHelpPending, workerHelpWaiting, WorkerHelpRequestSchema,
  type WorkerHelpRequest, type WorkerHelpReport, type WorkerHelpAnswer, type WorkerHelpState } from './worker-help.ts'
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, reached, reportReference, runningAssignment, waitsForPerson } from './model.ts'
import type { Assignment, ReportState, Ticket, WorkerExecution } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { automatic, finishStatus, pendingReview, pendingStatusRequest, statusInput, type Tickets } from './tickets.ts'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  workerHelp?: WorkerHelpReport
  state: ReportState
  summary: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  /** Trusted proxy identity when moving the parent attention slot to a distinct child question. */
  questionBinding?: string
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
}

/** Read-only checks shared by the tool before staging and by Core on commit. */
export function validateWorkerReport(ticket: Ticket, report: WorkerReport,
  repo: Pick<EngineOptions['repo'], 'triggers' | 'threads'>): Assignment {
  if (!liveTicket(ticket)) throw new UserError('ticketEnded')
  if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
  if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
  const person = (id: string, channel: boolean) => {
    const trigger = repo.triggers.get(id)
    return !!trigger?.human && (!channel || !!trigger.channel) && reached(ticket, trigger, key => repo.threads.get(key), false)
  }
  if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
  if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
  const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
  if (!assignment) throw new UserError('unknownAssignment')
  if (assignment.state === 'ended') throw new UserError('assignmentEnded')
  if (workerHelpPending(ticket) && report.state === 'ready') throw new Error('Resolve pending Worker help before reporting ready')
  return assignment
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'
export const MAX_CONTINUATIONS = 3

/** Follow-ups stay on their assignment after reading. A report can cover only those already read. */
function followupReceipts(ticket: Ticket, assignment: Assignment) {
  let read = 0, unread = false, recent = false
  for (const input of ticket.inputs) {
    if (input.kind !== 'trigger' || !(input.human || input.delegated) || input.context || input.deliveredTo !== assignment.id) continue
    if (input.readAt === null) { unread = true; continue }
    const readAt = input.readAt ?? input.deliveredAt
    if (!readAt) continue
    read++
    if (!assignment.report || readAt >= assignment.report.at) recent = true
  }
  // Legacy reports have no count. A clock tie alone cannot prove that an input was handled.
  const covered = assignment.execution?.reportedFollowups
  const unreported = covered === undefined ? recent : read > covered
  return { read, unreported, pending: unread || unreported }
}

/** Only old records need clock inference. New receipts order reports and deliveries even in the same millisecond. */
function execution(ticket: Ticket, assignment: Assignment): WorkerExecution {
  if (assignment.execution) return assignment.execution
  const report = assignment.report
  // Older owners left statusDelivered set when a subsequent steer reached the inbox.
  const unread = ticket.inputs.some(input => input.kind === 'trigger' && input.deliveredTo === assignment.id && input.readAt === null)
  const pending = unread || followupReceipts(ticket, assignment).pending
  const probe = report?.statusDelivered && !pending
  const busy = pending || !report || report.state === 'progress' || (!probe && assignment.deliveredAt && assignment.deliveredAt >= report.at)
  return assignment.execution = { revision: 0, attempts: 0, turnPurpose: probe ? 'status' : 'work',
    disposition: busy ? 'active' : report?.state === 'waiting' ? 'waiting' : 'handoff' }
}

function held(options: EngineOptions, ticket: Ticket, assignment: Assignment, retryId?: string) {
  const verifyingHelp = ticket.workerHelp?.requests.some(item => item.status === 'answered')
    && ticket.workerHelp.failureAfterRead !== ticket.workerHelp.sequence
  const retry = ticket.workerHelp?.retry
  return assignment.execution?.userCancelled || waitsForPerson(ticket) && !verifyingHelp || !!ticket.attention && !ticket.attention.answeredBy || pendingReview(options, ticket, assignment)
    || workerHelpWaiting(ticket) || !!retry && retry.id !== retryId || !!ticket.delivery
}

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[], steer = false): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const delivered = ticket.inputs.filter(input => inputIds.includes(input.id) && ticket.undelivered.includes(input.id))
    if (!delivered.length) return
    const assignment = runningAssignment(ticket)!, state = execution(ticket, assignment)
    if (assignment.report?.statusRequestId && inputIds.includes(assignment.report.statusRequestId)) assignment.report.statusDelivered = true
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
    state.revision++
    if (delivered.every(statusInput)) {
      // Acceptance only establishes inbox ownership. A running step keeps its purpose until the steer enters history.
      const id = delivered[0]!.id
      const entered = !steer || state.probe?.id === id && state.probe.entered
      state.probe = { id, entered }
      if (entered) state.turnPurpose = 'status'
    } else {
      assignment.deliveredAt = ticket.updatedAt
      // An unread input cannot change the purpose of a status step still generating its response.
      if (!state.probe) {
        delete state.userCancelled
        state.turnPurpose = 'work'
        state.disposition = 'active'
        delete state.requestId
        delete state.managedBackgroundWork
      }
      if (delivered.some(input => input.kind === 'worker-help' || input.kind === 'trigger' && !input.context && (input.human || input.delegated)))
        state.attempts = 0
    }
    for (const input of ticket.inputs) {
      if ((input.kind === 'trigger' || input.kind === 'worker-help') && inputIds.includes(input.id)) { input.readAt ??= null; input.deliveredTo = assignmentId }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[]): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    const assignment = runningAssignment(ticket)
    const probe = assignment?.report?.statusRequestId ?? assignment?.execution?.probe?.id
    if (assignment && probe && inputIds.includes(probe) && !(assignment.execution?.probe?.id === probe && assignment.execution.probe.entered)) {
      const state = execution(ticket, assignment)
      state.probe = { id: probe, entered: true }
      state.turnPurpose = 'status'
      state.revision++
    }
    const observing = assignment?.execution?.probe
    if (assignment && observing) {
      const index = ticket.inputs.findIndex(input => input.id === observing.id)
      if (index >= 0 && ticket.inputs.some((input, i) => i > index && !statusInput(input) && inputIds.includes(input.id))) {
        const state = execution(ticket, assignment)
        delete state.probe
        delete state.userCancelled
        delete state.requestId
        delete state.managedBackgroundWork
        finishStatus(assignment)
        state.turnPurpose = 'work'
        state.disposition = 'active'
        state.revision++
      }
    }
    for (const input of ticket.inputs) if ((input.kind === 'trigger' || input.kind === 'worker-help') && inputIds.includes(input.id)) {
      input.readAt ||= this.now()
      // A native history event may commit before the prompt acknowledgement, even across a process restart.
      if (input.kind === 'worker-help') {
        const running = runningAssignment(ticket)
        if (running && ticket.undelivered.includes(input.id)) {
          const state = execution(ticket, running)
          state.disposition = 'active'
          delete state.userCancelled
          delete state.probe
          state.turnPurpose = 'work'
          state.revision++
          state.attempts = 0
          delete state.requestId
        }
        ticket.undelivered = ticket.undelivered.filter(id => id !== input.id)
        if (ticket.workerHelp) delete ticket.workerHelp.waking
      }
    }
    this.repo.tickets.save(ticket)
  }
  turnEnded(ticketId: string, assignmentId: string, userCancelled = false): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const assignment = runningAssignment(ticket)!
    assignment.idleAt = this.now()
    if (assignment.execution && (userCancelled || assignment.execution.probe?.entered)) delete assignment.execution.probe
    if (userCancelled) {
      const state = execution(ticket, assignment)
      if (state.disposition !== 'handoff') state.disposition = 'waiting'
      state.userCancelled = true
      const pending = assignment.report?.statusRequestId
      if (pending && assignment.report) {
        if (ticket.undelivered[0] === pending) delete ticket.delivery
        ticket.undelivered = ticket.undelivered.filter(id => id !== pending)
        delete assignment.report.statusRequestId
        delete assignment.report.statusDelivered
      }
      delete state.requestId
      state.revision++
      if (ticket.workerHelp?.retry?.assignmentId === assignmentId) delete ticket.workerHelp.retry
    }
    finishStatus(assignment)
    this.repo.tickets.save(ticket)
  }
  private authorized(ticket: Ticket, assignment: Assignment): boolean {
    return !assignment.executionTargets?.length && (!assignment.executionTarget || assignment.executionTarget === 'local')
      && this.options.localRecovery?.(ticket, assignment) !== false && this.dispatch.revalidate(ticket.mandate)
  }
  private externalWait(ticket: Ticket): boolean {
    return !!ticket.follows?.some(follow => !follow.closed && this.repo.threads.get(follow.thread)?.subscriptions.includes(ticket.id))
  }
  /** A preceding step's waiting or ready report cannot settle an unread request on a followed thread. */
  private workPending(ticket: Ticket, assignment: Assignment, check: 'resume' | 'quiet' | 'help' = 'resume'): boolean {
    const state = execution(ticket, assignment)
    const active = state.disposition === 'active' || state.disposition === 'queued'
    if (!this.externalWait(ticket)) return active || check === 'help'
    const report = assignment.report?.state
    if (!active && report !== 'waiting' && report !== 'ready' && report !== 'progress') return false
    const receipts = followupReceipts(ticket, assignment)
    // A live inbox already owns unread messages. Only continue work a step actually took.
    // On interruption the inbox may be lost, so recovery must also requeue unread messages.
    return check === 'quiet' ? receipts.unreported : receipts.pending
  }
  /** Another real turn has taken the work before an automatic prompt was admitted. */
  supersedeContinuation(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const state = ticket && runningAssignment(ticket)?.execution
    if (!ticket || state?.disposition !== 'queued') return
    state.revision++
    state.disposition = 'active'
    state.turnPurpose = 'work'
    state.attempts--
    delete state.requestId
    delete state.managedBackgroundWork
    this.repo.tickets.save(ticket)
  }
  /** Persist the quiet receipt and enqueue the single delivery in the caller's transaction. */
  quiet(ticketId: string, assignmentId: string, revision: number): 'queued' | 'exhausted' | 'waiting' | undefined {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const assignment = runningAssignment(ticket)!, state = execution(ticket, assignment)
    if (state.revision !== revision || state.disposition === 'queued' || ticket.workerHelp?.retry) return
    assignment.idleAt = this.now()
    finishStatus(assignment)
    delete state.probe
    state.revision++
    state.managedBackgroundWork = false
    delete state.requestId
    if (held(this.options, ticket, assignment) || !this.workPending(ticket, assignment, 'quiet') || ticket.undelivered.length) {
      if (state.disposition === 'active' && !ticket.undelivered.length) state.disposition = 'waiting'
      this.repo.tickets.save(ticket)
      return 'waiting'
    }
    if (!this.authorized(ticket, assignment)) return
    if (state.attempts >= MAX_CONTINUATIONS) {
      this.repo.tickets.save(ticket)
      return 'exhausted'
    }
    state.disposition = 'queued'
    state.attempts++
    state.requestId = key('quiet-continuation', assignment.id, String(state.revision))
    this.repo.tickets.save(ticket)
    this.options.executor.deliver(ticket, assignment)
    return 'queued'
  }
  /** Admission is checked again before native staging and again before the owner accepts it. */
  mayResume(ticketId: string, assignmentId: string, requestId?: string | { launch: true }): boolean {
    const ticket = this.require(ticketId), assignment = latestAssignment(ticket)
    if (!liveTicket(ticket) || !assignment || assignment.id !== assignmentId || assignment.state === 'ended'
      || !this.authorized(ticket, assignment) || this.policy().paused || this.options.admission?.frozen?.()
      || this.options.admission?.resume(ticket) === false) return false
    // The original launch owns its queued inputs, including the restart note. Acceptance
    // can already have moved it to running while the native commit was still outstanding.
    if (typeof requestId === 'object') return requestId.launch && !assignment.report
      && !held(this.options, ticket, assignment) && execution(ticket, assignment).disposition === 'active'
    if (assignment.state !== 'running') return !requestId && assignment.state === 'pending'
    const retry = ticket.workerHelp?.retry
    if (!requestId || retry?.id === requestId && retry.assignmentId === assignmentId)
      return !held(this.options, ticket, assignment, requestId) && !ticket.undelivered.length
        && execution(ticket, assignment).disposition !== 'queued' && this.workPending(ticket, assignment)
    // An existing failed delivery can retry its exact probe. It cannot request another one.
    if (requestId.startsWith('status:')) return ticket.undelivered.includes(requestId) && pendingStatusRequest(ticket) === requestId
      && !pendingReview(this.options, ticket, assignment)
    return !held(this.options, ticket, assignment) && assignment.execution?.requestId === requestId && assignment.execution.disposition === 'queued'
      && !ticket.undelivered.length && this.workPending(ticket, assignment)
  }
  acceptedContinuation(ticketId: string, assignmentId: string, requestId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const state = ticket && runningAssignment(ticket)?.execution
    if (!ticket || state?.disposition !== 'queued' || state.requestId !== requestId) return
    state.disposition = 'active'
    state.turnPurpose = 'continuation'
    state.revision++
    delete state.managedBackgroundWork
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.delivery = { error: error.slice(0, 300), at: this.now() }
    this.repo.tickets.save(ticket)
  }
  /**
   * Handles a running assignment interrupted by a host restart: restarts it with a recovery note unless its latest report is
   * `waiting`, `ready`, `blocked`, or `failed` and no input was delivered after that report, in which case it keeps its
   * session and flushes any waiting undelivered inputs.
   */
  interrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const report = running.report, state = execution(ticket, running)
    if (!this.authorized(ticket, running)) return
    if (ticket.workerHelp?.waking === assignmentId && ticket.undelivered.length) {
      this.options.executor.deliver(ticket, running)
      return
    }
    if (workerHelpWaiting(ticket)) {
      running.report = { state: 'waiting', summary: report?.summary ?? '', at: this.now() }
      state.disposition = 'waiting'
      this.repo.tickets.save(ticket)
      return
    }
    const unread = ticket.inputs.some(item => item.kind === 'worker-help' && item.deliveredTo === assignmentId && !item.readAt)
    // A current answer can have reached history without its delivery acknowledgement. A prior
    // blocked report cannot retire this work even if the delivery clock predates that report.
    const verifying = ticket.workerHelp?.requests.some(item => item.status === 'answered')
      && ticket.workerHelp.failureAfterRead !== ticket.workerHelp.sequence
    const pending = this.workPending(ticket, running, unread || verifying ? 'help' : 'resume')
    const settled = held(this.options, ticket, running) || !pending || state.disposition === 'queued'
    if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else {
      if (!pending && state.disposition === 'active' || report?.statusDelivered || state.probe) {
        delete state.probe
        if (!pending && state.disposition === 'active') state.disposition = 'waiting'
        finishStatus(running)
        this.repo.tickets.save(ticket)
      }
      if (ticket.undelivered.length || state.disposition === 'queued') this.options.executor.deliver(ticket, running)
    }
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`).
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport, workerState: ReportState | null = report.state): Ticket {
    const ticket = this.require(ticketId)
    const assignment = validateWorkerReport(ticket, report, this.repo)
    const at = this.now()
    // A new worker report supersedes any unserved probe, including one queued just before help or review.
    const probes = new Set(ticket.inputs.filter(statusInput).map(input => input.id))
    if (ticket.delivery && probes.has(ticket.undelivered[0]!)) delete ticket.delivery
    ticket.undelivered = ticket.undelivered.filter(id => !probes.has(id))
    if (report.workerHelp) {
      if (report.state !== 'progress' || report.question !== undefined || report.askedBy || report.answers || report.questionBinding)
        throw new Error('Worker help is a progress update, independent of human questions')
      this.verifyHelp(ticket, assignment.id)
      recordWorkerHelp(ticket, report.workerHelp)
      ticket.updatedAt = at
    }
    const previous = ticket.attention
    // An explicitly repeated answered question is a new request, even within the same clock tick.
    const ask = (question: string) => ({ id: key('attention', ticketId, question, at, ...report.questionBinding ? [report.questionBinding] : [],
      ...previous?.answeredBy ? [previous.id, previous.answeredBy.commandId] : []), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}) })
    const asked = report.question && (report.questionBinding || report.question !== previous?.question || previous?.answeredBy) ? ask(report.question) : previous
    const attention = report.question === null || report.state === 'ready' ? undefined : asked
    if (attention) ticket.attention = attention
    else delete ticket.attention
    // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
    if (previous && previous.id !== attention?.id) this.replies.withdrawAttention(previous.id)
    const prevReport = assignment.report
    const state = execution(ticket, assignment)
    const followups = followupReceipts(ticket, assignment)
    const hasNewDelivery = !!prevReport && state.disposition === 'active' && prevReport.state !== 'progress'
    const unchangedReport = !!prevReport && prevReport.state === report.state && prevReport.summary === report.summary
      && attention?.id === previous?.id && !report.answers && !hasNewDelivery
      && (report.state !== 'progress' || !followups.unreported)
    // A status reply cannot grant work to an explicit waiter. Legacy idle projections
    // have no worker evidence, so a fresh progress report can correct them.
    const observingWait = state.userCancelled || state.probe?.entered && (this.externalWait(ticket)
      || state.disposition === 'waiting' && !!state.lastWorkerReport)
    assignment.report = { state: report.state, summary: report.summary, at: unchangedReport ? prevReport.at : at,
      ...(unchangedReport && prevReport.routerRelay && { routerRelay: prevReport.routerRelay }) }
    const review = assignment.resultReviews?.at(-1)
    if (workerState === null && report.state === 'ready' && prevReport?.state === 'waiting' &&
      review?.decision?.kind === 'accept' && review.summary === prevReport.summary && !review.acceptedReport)
      review.acceptedReport = { state: 'waiting', summary: prevReport.summary, at: prevReport.at, readyRef: reportReference(assignment)! }
    if (workerState && !state.probe?.entered) state.reportedFollowups = followups.read
    // Reporting settles deduplication. Keep the turn identity through late tool calls until the step ends.
    if (state.probe?.entered) state.probe.reported = true
    state.revision++
    delete state.requestId
    delete state.managedBackgroundWork
    if (workerState) state.lastWorkerReport = { state: workerState, at: assignment.report.at }
    else if (state.lastWorkerReport === undefined) state.lastWorkerReport = null
    finishStatus(assignment)
    state.disposition = report.state === 'waiting' ? 'waiting' : report.state !== 'progress' ? 'handoff'
      : observingWait || ticket.attention && !ticket.attention.answeredBy || workerHelpWaiting(ticket) ? 'waiting' : 'active'
    if (state.disposition !== 'active' && ticket.workerHelp?.retry?.assignmentId === assignment.id && !ticket.undelivered.length)
      delete ticket.workerHelp.retry
    recordHelpDisposition(ticket, report.state === 'blocked' || report.state === 'failed')
    if (!unchangedReport) ticket.updatedAt = at
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    if (report.state === 'blocked' || report.state === 'failed') ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
    this.repo.tickets.save(ticket)
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined
    // A PR can stay open after this report. Bind the revision to readiness
    // while the reporting assignment still owns its checkout.
    if (report.state === 'ready' && outcome !== 'completed') this.tickets.requirePublishedWorkspace(ticket, assignment)
    if (outcome) this.tickets.end(ticketId, 'executor', outcome, at)
    return this.require(ticketId)
  }
  /** Capability can be previewed during launch, before the running receipt. Reporting requires the live assignment. */
  workerHelpAvailable(ticket: Ticket): boolean {
    return liveTicket(ticket) && latestAssignment(ticket)?.state !== 'ended'
      && workerHelpEnabled(ticket, this.repo.triggers.get(ticket.origin.triggerId)) && this.dispatch.revalidate(ticket.mandate)
      && !this.policy().paused && !this.options.admission?.frozen?.() && this.options.admission?.resume(ticket) !== false
  }
  private verifyHelp(ticket: Ticket, assignmentId: string): void {
    if (runningAssignment(ticket)?.id !== assignmentId || !this.workerHelpAvailable(ticket))
      throw new Error('Worker help requires an active, authorized material delegation')
  }
  /** Recheck live authority immediately before a native prompt, including retries. */
  mayDeliverHelp(ticketId: string, assignmentId: string): void { this.verifyHelp(this.require(ticketId), assignmentId) }
  /** Only the requesting branch can receive its answer. The coordinator reads forwarded replies without a Worker wake. */
  answerWorkerHelp(ticketId: string, assignmentId: string, answer: WorkerHelpAnswer, delegationId: string): Ticket {
    const ticket = this.require(ticketId)
    this.verifyHelp(ticket, assignmentId)
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation' || basis.delegation.delegationId !== delegationId) throw new Error('Wrong parent delegation')
    const input = answerWorkerHelp(ticket, assignmentId, answer, this.now())
    if (input && isForwardedHelp(ticket, answer.id)) {
      ticket.inputs.push(input)
      ticket.updatedAt = input.at
      this.repo.tickets.save(ticket)
    } else if (input) this.tickets.addInput(ticket, input)
    return ticket
  }
  /** Keep forwarded child identities private. Only the new parent-bound request leaves this organization. */
  forwardWorkerHelp(ticketId: string, assignmentId: string, raw: WorkerHelpRequest, branchId: string): WorkerHelpRequest {
    const ticket = this.require(ticketId)
    this.verifyHelp(ticket, assignmentId)
    const request = WorkerHelpRequestSchema.parse(raw)
    if (!branchId || request.status !== 'open') throw new Error('Expected an active branch request')
    const state = ticket.workerHelp ??= { sequence: 0, requests: [] } as WorkerHelpState
    const id = forwardedHelpId(ticketId, branchId, request)
    const existing = state.requests.find(item => item.id === id)
    if (existing) return existing
    const forwarded = { ...request, id, assignmentId, forwarded: true as const, revision: 1, sequence: ++state.sequence }
    state.requests.push(forwarded)
    state.forwarded ??= []
    state.forwarded.push(id)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return forwarded
  }
  /** Called in the coordinator transaction that commits the original recipient's reply. */
  finishForwardedHelp(ticketId: string, assignmentId: string, id: string, superseded = false): void {
    const ticket = this.require(ticketId)
    // Withdrawals are cleanup, including during a pause or after cancellation ended the assignment.
    // They never deliver a reply and cannot withdraw a successor's request.
    if (superseded) {
      if (latestAssignment(ticket)?.id !== assignmentId) return
    } else this.verifyHelp(ticket, assignmentId)
    const state = ticket.workerHelp
    const item = state?.requests.find(request => request.id === id && request.assignmentId === assignmentId)
    const input = ticket.inputs.find(input => input.kind === 'worker-help' && input.answer.id === id)
    if (!state || !item || !isForwardedHelp(ticket, item) || (!superseded && input?.kind !== 'worker-help')) throw new Error('Unknown forwarded help reply')
    if (item.status === 'resolved') return
    ticket.updatedAt = this.now()
    if (input?.kind === 'worker-help') {
      input.readAt = ticket.updatedAt
      // Older owners could queue a coordinator reply for a Worker if the forwarding index was lost.
      ticket.undelivered = ticket.undelivered.filter(inputId => inputId !== input.id)
    }
    item.status = 'resolved'
    if (superseded) { item.forwarded = true; item.superseded = true }
    item.revision++
    item.sequence = ++state.sequence
    this.repo.tickets.save(ticket)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
