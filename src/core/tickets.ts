import { bindDocumentAssignment, delegatedDocumentHandoff, delegatedWorkOf, documentWork } from './delegated-work.ts'
/** Tickets: their lifecycle from an accept to their end, their Subscriptions and their Inputs. */
import { transferWorkerHelp, workerHelpPending, workerHelpWaiting } from './worker-help.ts'
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, latestReport, liveTicket, readUntil, reportReference, runningAssignment, settled, threadKey, waitsForPerson, withdrawn } from './model.ts'
import type { Assignment, ChannelRef, Evaluation, Follow, Mandate, PolicyEffect, ThreadRef, Ticket, TicketEndBy, TicketInput, TicketOutcome,
  Trigger, TriggerDisposition } from './model.ts'
import type { AssessmentOutcome } from './ports.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { matchesReviewReport, reviewContext } from './result-reviews.ts'
import { canRetry, evaluateStage } from './stage.ts'
import { matchesPullClose, pullIdentity, PullRegistry, ticketPullIdentity } from './pull-registry.ts'
import { bindCompletionPolicy, evaluateCompletionPolicy, preservesAssignmentPolicy, reportOnly, stageContext, trackedPulls, type Completion } from './completion-policy.ts'
import { deriveAcceptance, dispatchAcceptance, dispatchRequirements } from './dispatch.ts'
import type { AcceptanceSpec } from './acceptance-spec.ts'

const sameChannel = (a: ChannelRef, b: ChannelRef): boolean => JSON.stringify(a) === JSON.stringify(b)
const STATUS_REQUEST = 'Report the current ticket status with orchestrator_report. This is a status-only request: do not resume implementation or perform external actions.'
export const statusInput = (input: TicketInput | undefined) =>
  input?.kind === 'text' && input.id.startsWith('status:') && input.text === STATUS_REQUEST
/** Whether an Input is ordinary automation without human or verified delegated authority. */
export const automatic = (input: TicketInput | undefined): boolean => statusInput(input) || input?.kind === 'note'
  || (input?.kind === 'trigger' && !input.human && !input.delegated)
/**
 * Whether a ticket's worker read a Trigger Input before `until`, its latest report or turn end: its Session took the message
 * into a step before then. One delivered before reads were recorded counts as read once it reached the worker by then.
 */
const readBefore = (input: Extract<TicketInput, { kind: 'trigger' }>, until: string): boolean => input.readAt === undefined
  ? (input.deliveredAt && input.deliveredAt > input.at ? input.deliveredAt : input.at) <= until : !!input.readAt && input.readAt < until

// Delivery and idle can share a millisecond. Only a later receipt ends a delivered probe.
export function finishStatus(assignment: Assignment) {
  if (assignment.report?.statusDelivered) {
    delete assignment.report.statusDelivered
    delete assignment.report.statusRequestId
  }
  if (assignment.idleBeforeStatus) {
    assignment.idleAt ??= assignment.idleBeforeStatus
    delete assignment.idleBeforeStatus
  }
}

export function pendingReview(options: EngineOptions, ticket: Ticket, assignment: Assignment) {
  const review = assignment.resultReviews?.at(-1)
  return review && !review.decision && matchesReviewReport(assignment, review)
    && review.contextRef === reviewContext(options, ticket, assignment) ? review : undefined
}

function workerReadUntil(ticket: Ticket, progress = true) {
  return ticket.assignments.reduce((until, { idleBeforeStatus }) =>
    idleBeforeStatus && idleBeforeStatus > until ? idleBeforeStatus : until, readUntil(ticket, progress))
}

/** Never steer a status probe into a handoff or a scheduled recovery. */
function observableAssignment(ticket: Ticket) {
  const assignment = runningAssignment(ticket), report = assignment?.report
  if (!liveTicket(ticket) || !assignment || !report || !['waiting', 'progress'].includes(report.state)
    || ticket.attention && !ticket.attention.answeredBy || workerHelpWaiting(ticket) || ticket.workerHelp?.retry
    || assignment.execution?.disposition === 'queued' || assignment.executionTargets?.length
    || assignment.executionTarget && assignment.executionTarget !== 'local') return
  return assignment
}

/** The waiting report survives delivery. A new report replaces it, and a quiet turn can end without a report. */
export function pendingStatusRequest(ticket: Ticket) {
  const assignment = observableAssignment(ticket), report = assignment?.report
  if (!assignment || !report) return
  // An implementation report can replace the report before the accepted steer enters history.
  const probe = assignment.execution?.probe
  const pending = probe && !probe.reported ? probe.id : report.statusRequestId
  return ticket.inputs.findLast(input => statusInput(input)
    && (input.id.startsWith(`status:${ticket.id}:${assignment.id}:`) || input.id.startsWith(`status:${ticket.id}:${report.at}`))
    && (ticket.undelivered.includes(input.id) || input.id === pending))?.id
}

/**
 * Manages each ticket's lifecycle: creates the ticket for an accept decision with its Mandate, Subscriptions, and first
 * Assignment, binds and attaches Threads, adds Inputs, resumes, retries, restarts, and ends tickets, and drops Subscriptions.
 * Coordinates with Replies for the acknowledgement an accept carries and with Executor to start, deliver to, and stop assignments.
 * Intake, Evals, Assignments, and Engine delegate ticket and subscription mutations here.
 */
export class Tickets extends EnginePart {
  private readonly pullRegistry: PullRegistry
  constructor(options: EngineOptions, private readonly replies: Replies) {
    super(options)
    this.pullRegistry = PullRegistry.forOwner(this.repo.tickets, mandate => this.dispatch.revalidate(mandate))
  }

  /** The report owner binds its staged revision inside the same transaction.
   * Reviewed continuations must already have a published revision. */
  requirePublishedWorkspace(ticket: Ticket, assignment: Assignment): void {
    const executor: EngineOptions['executor'] & {
      assertWorkspacePublished?(ticket: Ticket, assignment: Assignment): void
    } = this.options.executor
    executor.assertWorkspacePublished?.(ticket, assignment)
  }

  /**
   * Create the ticket an accept decided, under `mandate`, with the Channels and Threads of the Eval's Triggers, its first
   * Assignment, and the acknowledgement the accept carries, and queue its launch. Its origin is the admissible Trigger that
   * gave the Eval its strength, or the Eval's last Trigger for an Eval recorded before `primary` existed.
   */
  create(id: string, decisionId: string, mandate: Mandate, evaluation: Pick<Evaluation, 'triggerIds' | 'primary'>,
    outcome: Extract<AssessmentOutcome, { kind: 'accept' }> & { acceptanceSpec?: AcceptanceSpec }, at: string): void {
    const { triggerIds } = evaluation
    // Fall back to the last trigger for Evals recorded before `primary` existed.
    const primary = this.repo.triggers.get(evaluation.primary ?? triggerIds.at(-1)!)
    const origin = { triggerId: primary?.id ?? triggerIds[0]!, triggerIds }
    const acceptance = dispatchAcceptance(outcome.acceptanceSpec, primary?.dispatch?.acceptanceSpec)
    const requirements = dispatchRequirements(primary?.dispatch)
    let ticket: Ticket = { id, title: outcome.title, decisionId, mandate, ...acceptance, ...structuredClone(requirements),
      channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: at, updatedAt: at, origin }
    if (primary?.source === 'github' || primary?.source === 'feishu') {
      const sources: EngineOptions['scope'] & {
        instance?(id: string): { enabled: boolean; config: { repository?: unknown } } | undefined
      } = this.options.scope
      const github = sources.instance?.('github')
      if (github?.enabled && typeof github.config.repository === 'string' && github.config.repository)
        ticket.birthRepository = github.config.repository.toLowerCase()
    }
    for (const triggerId of triggerIds) {
      const channel = this.repo.triggers.get(triggerId)?.channel
      if (channel && !ticket.channels.some(item => sameChannel(item, channel))) ticket.channels.push(channel)
    }
    // The owner fixes the initial assignment's destinations before persistence and launch.
    this.newAssignment(ticket)
    ticket = this.options.prepareTicket?.(ticket, outcome) ?? ticket
    const assignment = latestAssignment(ticket)
    if (!assignment || ticket.assignments.length !== 1 || assignment.state !== 'pending') throw new Error('Missing initial assignment')
    // A host can fill missing targets, but cannot replace the original dispatch.
    for (const field of ['completionPolicy', 'joinBarrier', 'projectProfile'] as const) {
      if (requirements[field] && JSON.stringify(requirements[field]) !== JSON.stringify(ticket[field])) throw new UserError('commandConflict')
    }
    const derived = primary?.dispatch?.acceptanceSpec ? undefined : deriveAcceptance(ticket, primary)
    const pinned = dispatchAcceptance(ticket.acceptanceSpec ?? acceptance.acceptanceSpec ?? derived, acceptance.acceptanceSpec)
    if (pinned.acceptanceSpec) {
      ticket.acceptanceSpec = assignment.acceptanceSpec = pinned.acceptanceSpec
      // The original worker and delegated assignment readers both page this text. Keep the original
      // instructions and include the complete criteria. No authorization is parsed from this projection.
      if (ticket.execution) ticket.execution.assignment = [ticket.execution.assignment, JSON.stringify(pinned)].filter(Boolean).join('\n\n')
    }
    const work = delegatedWorkOf(ticket)
    if (documentWork(work) && ticket.mandate.basis.via === 'delegation') {
      const { requestHash, targetInstanceId } = ticket.mandate.basis.delegation
      if (!requestHash || !targetInstanceId || primary?.dispatch?.payloadHash !== requestHash ||
        primary.dispatch.acceptanceSpec?.acceptanceSpecDigest !== ticket.acceptanceSpec?.acceptanceSpecDigest) throw new UserError('commandConflict')
      bindDocumentAssignment(ticket, assignment, targetInstanceId, work, requestHash)
    }
    bindCompletionPolicy(ticket, true)
    this.repo.tickets.save(ticket)
    for (const grant of ticket.pullGrants ?? []) {
      if (grant.role !== 'verifier' && grant.role !== 'reviewer') continue
      const colon = grant.thread.indexOf(':')
      const source = colon > 0 ? grant.thread.slice(0, colon) : ''
      const threadId = colon > 0 ? grant.thread.slice(colon + 1) : ''
      const grantId = pullIdentity(grant)
      if (!grantId || (source !== 'github' && source !== 'github-pr') || grant.ticketId !== id
        || grant.decisionId !== decisionId || grantId.repoId !== grant.repoId || grantId.prNumber !== grant.prNumber)
        throw new Error('这个拉取请求已关联其他工作，请核对仓库、编号和工单授权。')
      this.bind(id, {
        source,
        id: threadId,
        repoId: grant.repoId,
        repository: grant.repository,
        prNumber: grant.prNumber,
      }, false)
    }
    for (const triggerId of triggerIds) for (const ref of this.repo.triggers.get(triggerId)?.threads ?? []) this.subscribe(id, ref)
    if (outcome.acknowledgement && primary) this.replies.acknowledgeAccepted(id, primary, outcome.acknowledgement)
    this.options.executor.start(this.require(id), assignment)
    this.emit('ticket.created', { ticketId: id, decisionId, strength: mandate.strength })
  }
  /**
   * Subscribes an open ticket to `thread` and records it in `ticket.follows` (`own` when opened by the ticket).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bind(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    this.pullRegistry.bind(ticket, thread, own)
    if (thread.source === 'github' && !ticket.pullRepositories?.[threadKey(thread)]) {
      const follow = ticket.follows!.find(item => item.thread === threadKey(thread))!
      const identity = ticketPullIdentity(ticket, follow)
      if (identity?.repository && !follow.repository) {
        follow.repository = identity.repository
        if (identity.repoId !== identity.repository) follow.repoId = identity.repoId
      }
    }
    // A mounted project can first become known after the worker starts.
    if (!ticket.acceptanceSpec && (ticket.pullGrants?.length || ticket.execution?.taskBranchBindings?.length)) {
      const spec = deriveAcceptance(ticket, this.repo.triggers.get(ticket.origin.triggerId))
      const assignment = latestAssignment(ticket)
      if (spec && assignment) ticket.acceptanceSpec = assignment.acceptanceSpec = spec
    }
    bindCompletionPolicy(ticket)
    this.subscribe(ticketId, thread)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return ticket
  }
  /**
   * Record that a Thread open tickets follow closed, and end each one done with its Threads (see `followsDone`), unless its
   * work has not finished (see `unfinished`); such work ends the ticket once it reports ready.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    const open = this.repo.tickets.open()
    for (const ticket of open) {
      const follow = ticket.follows?.find(item => !item.closed && matchesPullClose(ticket, item, thread, open))
      if (!follow) continue
      follow.closed = { at, outcome }
      this.repo.tickets.save(ticket)
      const done = this.followsDone(ticket, 'close')
      if (!done || this.unfinished(ticket, at)) continue
      // Work resumed after the close and finished ends now.
      const resumed = Date.parse(latestAssignment(ticket)?.createdAt ?? '') > Date.parse(at)
      this.end(ticket.id, 'executor', done.outcome, resumed ? this.now() : done.at)
    }
  }
  /**
   * All delivery PRs count, including those opened by other departments. Only
   * non-PR conversations retain the original own-thread completion rule.
   */
  followsDone(ticket: Ticket, event: 'report' | 'close' = 'report'): Follow['closed'] | Completion {
    if (!preservesAssignmentPolicy(ticket)) return
    if (ticket.completionPolicy !== undefined && !reportOnly(ticket.completionPolicy)) {
      const assignment = latestAssignment(ticket)
      // Only the reporting transaction may attest which inputs and PR generations it covered.
      // In particular, a close after a reopen cannot renew an old ready report, even on a clock tie.
      if (event === 'report' && assignment?.report?.state === 'ready') {
        assignment.readyContext = stageContext(ticket)
        this.repo.tickets.save(ticket)
      } else if (event === 'close' && !assignment?.readyContext) return
      return evaluateCompletionPolicy(this.reportedWork(ticket))
    }
    const follows = ticket.follows ?? []
    const pulls = trackedPulls(ticket)
    if (pulls.length) {
      if (pulls.some(p => !p.follow.closed)) return
      const rejected = pulls.find(p => p.follow.closed?.outcome === 'closed')
      if (rejected) return rejected.follow.closed
      return pulls.map(p => p.follow.closed!).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
    }
    const own = follows.filter(item => item.own)
    const counted = own.length ? own : follows
    if (!counted.length || counted.some(item => !item.closed)) return undefined
    return counted.map(item => item.closed!).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  }

  /** A standalone source can deliver a new message after the last step. The
   * original hand-back path sends an untouched message to a fresh evaluation
   * on close. It must never be counted as accepted or discarded by this PR. */
  private reportedWork(ticket: Ticket): Ticket {
    const policy = ticket.completionPolicy, assignment = latestAssignment(ticket)
    if (!ticket.birthRepository || !policy?.reportRequired || policy.requiredPulls.length !== 1
      || policy.deliverables.length || ticket.acceptanceSpec || ticket.joinBarrier || assignment?.report?.state !== 'ready'
      || !assignment.idleAt || assignment.resultReviews?.length) return ticket
    const { idleAt, report } = assignment
    const inputs = ticket.inputs.filter(input => {
      if (input.kind !== 'trigger' || !input.human || input.readAt !== null || input.deliveredTo !== assignment.id
        || input.at <= report.at || input.at > idleAt) return true
      const trigger = this.repo.triggers.get(input.triggerId)
      return !trigger || !this.owners(trigger).includes(ticket.id) || this.takenUp(ticket, trigger)
    })
    return inputs.length === ticket.inputs.length ? ticket : { ...ticket, inputs }
  }
  /**
   * The Trigger to attach to a ticket, once the ticket may take it.
   * @throws UserError when the trigger or ticket is unknown, a ticket's worker still decides the trigger, a person stopped the ticket, or an ended ticket's Mandate no longer revalidates.
   */
  attachable(ticketId: string, triggerId: string): Trigger {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // A follow-up that reached a ticket goes elsewhere only once the workers that decide it hand it back.
    this.leftToWorkers(trigger)
    const current = this.require(ticketId)
    if (withdrawn(current)) throw new UserError('ticketStopped')
    if (this.options.admission?.resume(current) === false) throw new Error('Task continuation is held for a pending Worker capability change')
    if (!liveTicket(current) && !this.dispatch.revalidate(current.mandate)) throw new UserError('mandateRevoked')
    return trigger
  }
  /**
   * Subscribe a ticket to an attached Trigger's Threads and add the Trigger as an Input, with its note. The ticket's worker
   * then decides it, as it decides a message that reached the ticket on its own Thread; a worker that does not hold the
   * message as its ticket's takes it as a new Input, which wakes an ended ticket as any attached message does.
   */
  attach(ticketId: string, trigger: Trigger, note?: string): void {
    for (const ref of trigger.threads) this.subscribe(ticketId, ref)
    // A person's sending it to Eval, which routed it here, is over, and so is the ticket's reading it for context only.
    const current: TriggerDisposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const { context, requeued, ...disposition } = current
    const followed = context?.filter(id => id !== ticketId)
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: [...new Set([...disposition.fanout, ticketId])],
      ...followed?.length ? { context: followed } : {} })
    const ticket = this.require(ticketId)
    const id = key('input', ticketId, 'trigger', trigger.id)
    const existing = ticket.inputs.find(input => input.id === id)
    const at = this.now()
    const delegated = !trigger.human && trigger.dispatch && !this.dispatch.admission(trigger) && !this.dispatch.control(trigger)
    const input = (inputId: string): TicketInput => ({ id: inputId, kind: 'trigger', triggerId: trigger.id, at, ...(note ? { note } : {}),
      ...trigger.human ? { human: true } : {}, ...delegated ? { delegated: true } : {} })
    if (existing?.kind !== 'trigger') this.addInput(ticket, input(id))
    else if (note && ticket.undelivered.includes(id)) { existing.note = note; ticket.updatedAt = at; this.repo.tickets.save(ticket) }
    // A person sent it to Eval, or the ticket let it go before its worker took it up, read it for context only, or ended after
    // its worker had it, so the worker gets it again.
    else if (requeued || !current.fanout.includes(ticketId) || context?.includes(ticketId) || !liveTicket(ticket)) {
      this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'attached', at)))
    }
    // The worker has the message already, so the note comes with it again.
    else if (note) this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'note', note)))
  }
  /**
   * Ask for a status update without changing the underlying work or waiting obligation.
   * @returns whether the status request input was queued.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean {
    const ticket = this.require(ticketId), assignment = observableAssignment(ticket)
    if (!assignment || ticket.delivery || pendingReview(this.options, ticket, assignment) || pendingStatusRequest(ticket) || !this.dispatch.revalidate(ticket.mandate)
      || this.options.localRecovery?.(ticket, assignment) === false) return false
    const id = `status:${ticketId}:${assignment.id}:${key(reportReference(assignment)!, String(ticket.inputs.length))}`
    assignment.report = { ...assignment.report!, statusRequestId: id, statusDelivered: false }
    this.addInput(ticket, { id, kind: 'text', text: STATUS_REQUEST, at: this.now() })
    return true
  }
  /**
   * Stops a ticket on behalf of a human, ending any active assignments.
   * @throws UserError when the ticket is unknown.
   */
  stop(ticketId: string, reason?: string): Ticket {
    this.end(ticketId, 'human', 'stopped', this.now(), reason)
    return this.require(ticketId)
  }
  /**
   * Ends the stalled assignment of a retryable open ticket (`failed`, `blocked`, or failed input delivery) and starts a new one.
   * A configured retry owner can first retain this intent without ending the original assignment until scoped cleanup is ready.
   * @throws UserError when the ticket is unknown or not retryable.
   */
  retry(ticketId: string): Ticket {
    const ticket = this.require(ticketId)
    if (this.options.admission?.resume(ticket) === false) throw new Error('Task continuation is held for a pending Worker capability change')
    const latest = latestAssignment(ticket)
    if (!latest || !liveTicket(ticket)) throw new UserError('notRetryable')
    if (this.options.retry) {
      if (!this.dispatch.revalidate(ticket.mandate)) throw new UserError('mandateRevoked')
      if (this.options.retry.request(ticket, latest, canRetry(ticket)) === 'pending') return ticket
    } else if (!canRetry(ticket)) throw new UserError('notRetryable')
    this.endAssignment(ticket, latest, 'retried')
    this.requeueUntaken(ticket, latest)
    const assignment = this.newAssignment(ticket, latest)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, latest, 'retried')
    this.options.executor.start(ticket, assignment)
    return ticket
  }
  /** Replace a reviewed executor result with remaining authorized work, keeping all original inputs and evidence. */
  continueReviewed(ticket: Ticket, previous: Assignment, reviewId: string, instructions: string, targetInstanceId?: string, targetInstanceIds?: string[]): Assignment {
    if (workerHelpPending(ticket)) throw new Error('Cannot reassign pending Worker help to another recipient')
    if (latestAssignment(ticket)?.id !== previous.id || previous.state === 'ended')
      throw new Error('上一轮工作已变化，请重新查看任务结果。')
    this.requirePublishedWorkspace(ticket, previous)
    this.endAssignment(ticket, previous, 'continuedAfterReview')
    this.requeueUntaken(ticket, previous)
    const assignment = this.newAssignment(ticket)
    if (targetInstanceIds && targetInstanceIds.length > 1) {
      assignment.executionTargets = [...targetInstanceIds]
      assignment.executionTarget = targetInstanceIds[0]!
    } else {
      assignment.executionTarget = targetInstanceIds?.[0] ?? targetInstanceId ?? 'local'
    }
    assignment.continuation = { reviewId, instructions }
    ticket.updatedAt = this.now()
    delete ticket.attention
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, previous, 'continuedAfterReview')
    this.options.executor.start(ticket, assignment)
    return assignment
  }
  /**
   * Drops a ticket's Subscription to a Thread its worker found unrelated, and hands back, with `reason`, the person's messages there that the ticket decides.
   * @throws UserError when the ticket is unknown, or `thread` is an origin thread, a bound `follows` thread, or not subscribed.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    const ticket = this.require(ticketId)
    if (this.source(ticket)?.threads.some(ref => threadKey(ref) === thread)) throw new UserError('sourceThread')
    if (ticket.follows?.some(item => item.thread === thread)) throw new UserError('followedThread')
    if (!this.repo.threads.get(thread)?.subscriptions.includes(ticketId)) throw new UserError('notFollowing')
    this.dropSubscriptions(thread, 'executor', ticketId, reason)
    // Its worker found the Thread is not its ticket's: it hands back, with its reason, the person's messages there it decides.
    for (const trigger of this.triggersOf(ticket)) {
      if (trigger.threads.some(ref => threadKey(ref) === thread) && this.owners(trigger).includes(ticketId)) this.handBack(ticketId, trigger, reason)
    }
  }
  /**
   * Tell each open ticket a Policy change bears on how it does, oldest first, so their deliveries queue in the order they
   * were accepted; the others are left alone.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect>): void {
    const at = this.now()
    // Iterate tickets oldest first so deliveries queue in acceptance order.
    for (const ticket of this.repo.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const effect = effects.get(ticket.id)
      // Include `at` in the input key so repeated transitions between the same policy versions still record a new input.
      if (effect) this.addInput(ticket, { id: key('input', ticket.id, 'policy', from, to, at), kind: 'policy-changed', from, to, at, effect })
    }
  }
  /**
   * Drop a Thread's Subscriptions, every ticket's or only `ticketId`'s, and say so; false when none dropped. A ticket that
   * followed the Thread follows it no more, so its close no longer ends the ticket. Each ticket keeps deciding the messages
   * it received from the Thread.
   */
  dropSubscriptions(thread: string, by: 'person' | 'executor', ticketId?: string, reason?: string): boolean {
    const current = this.repo.threads.get(thread)
    const tickets = current?.subscriptions.filter(id => ticketId === undefined || id === ticketId) ?? []
    if (!current || !tickets.length) return false
    current.subscriptions = current.subscriptions.filter(id => !tickets.includes(id))
    this.repo.threads.save(current)
    for (const id of tickets) {
      const ticket = this.repo.tickets.get(id)
      if (!ticket?.follows?.some(item => item.thread === thread)) continue
      const { follows: before, ...rest } = ticket
      const follows = before.filter(item => item.thread !== thread)
      this.repo.tickets.save(follows.length ? { ...rest, follows } : rest)
    }
    for (const id of tickets) this.emit('thread.unsubscribed', { threadKey: current.key, ticketId: id, by, ...(reason ? { reason } : {}) })
    return true
  }
  /**
   * Add an Input once (idempotently) and ask the Executor to deliver it, or to launch again a pending Assignment whose launch
   * failed once no person is waited for: a Policy change alone does not launch it again.
   */
  addInput(ticket: Ticket, input: TicketInput): void {
    if (ticket.inputs.some(existing => existing.id === input.id)) return
    ticket.inputs.push(input); ticket.updatedAt = this.now()
    // Hold back automated inputs while the worker is waiting on a person.
    const held = liveTicket(ticket) && automatic(input) && waitsForPerson(ticket)
    if (!held) ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    if (!liveTicket(ticket) || held) return
    const running = runningAssignment(ticket), latest = latestAssignment(ticket)
    if (running) this.options.executor.deliver(ticket, running)
    else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.options.executor.start(ticket, latest)
  }
  /**
   * Resume an ended ticket under its unchanged Mandate when a person's message on one of its Threads waits for it: no Eval
   * and no Decision, since nothing new is authorized. One whose Mandate the current Policy no longer holds stays ended and
   * takes nothing (see `refuse`). While processing is paused the message waits, and the first pass after the pause resumes
   * the ticket under the Policy then. Reads the ticket afresh, so it is idempotent and leaves an already-resumed ticket alone.
   */
  wake(ticketId: string): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || liveTicket(ticket) || withdrawn(ticket) || !ticket.undelivered.length) return
    if (this.options.admission?.resume(ticket) === false) return
    const policy = this.policy()
    if (policy.paused) return
    if (!this.dispatch.revalidate(ticket.mandate)) { this.refuse(ticket); return }
    // The only machine input eligible for resume is a registered managed append
    // to this exact resumable ticket. Ordinary bot/CI inputs still wait.
    const first = ticket.undelivered.map(id => ticket.inputs.find(input => input.id === id)).find(input => {
      if (input?.kind !== 'trigger') return false
      if (input.human) return true
      const trigger = input.delegated && this.repo.triggers.get(input.triggerId)
      return trigger && trigger.dispatch?.operation === 'append' && trigger.dispatch.targetTicketId === ticketId
        && !!this.options.managedCommand?.(trigger) && !this.dispatch.admission(trigger) && !this.dispatch.control(trigger)
    })
    if (first?.kind !== 'trigger') return
    const at = this.now()
    delete ticket.ended; ticket.updatedAt = at
    for (const follow of ticket.follows ?? []) {
      if (follow.closed) continue
      const ref = this.repo.threads.get(follow.thread)?.ref
      if (ref) this.pullRegistry.link(ticket, ref, follow.own)
    }
    const assignment = this.newAssignment(ticket)
    // A resumed ticket uses its original route. Never silently collapse a group to its first child.
    const original = ticket.assignments[0]!
    if (original.executionTargets?.length) {
      assignment.executionTargets = [...original.executionTargets]
      assignment.executionTarget = original.executionTargets[0]!
    }
    // Prepend the resumed marker so it is delivered ahead of the waiting messages.
    const resumed: TicketInput = { id: key('input', ticket.id, 'resumed', first.triggerId), kind: 'resumed', triggerId: first.triggerId, at }
    ticket.inputs.push(resumed); ticket.undelivered.unshift(resumed.id)
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
    this.emit('ticket.resumed', { ticketId, triggerId: first.triggerId })
  }
  /** The Triggers of a ticket's trigger Inputs, or of those of them whose Input ids are `ids`. */
  private triggersOf(ticket: Ticket, ids?: readonly string[]): Trigger[] {
    return ticket.inputs.flatMap(input => input.kind === 'trigger' && (!ids || ids.includes(input.id))
      ? this.repo.triggers.get(input.triggerId) ?? [] : [])
  }
  /**
   * Whether a ticket's worker took a person's message up, by acknowledging or answering it. A message acknowledged before
   * acknowledgements were recorded on it has only the acknowledgement's message in the outbox.
   */
  private takenUp(ticket: Ticket, trigger: Trigger): boolean {
    const acked = this.repo.triggers.disposition(trigger.id)?.acked
    return acked ? acked.includes(ticket.id) : this.options.outbox.status(key('ack', trigger.id)) !== undefined
  }
  /** The person's messages among a ticket's Inputs `ids` that it decides and its worker did not take up. */
  private untaken(ticket: Ticket, ids: readonly string[]): Trigger[] {
    return this.triggersOf(ticket, ids).filter(trigger => this.owners(trigger).includes(ticket.id) && !this.takenUp(ticket, trigger))
  }
  /**
   * A ticket that ended, or cannot resume, lets go of the messages its worker never received, `waiting`, and of the person's
   * messages it decided but may not have taken up, `left`: it no longer counts as having reached them, and each of `left`
   * that no other ticket decides goes to Eval, as a person's message that reached no ticket does, unless a ticket took it
   * up, a Decision settled it, or it is the message a stop ended this ticket on.
   */
  private letGo(ticketId: string, waiting: readonly Trigger[], left: readonly Trigger[]): void {
    for (const trigger of [...waiting, ...left]) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      if (disposition?.fanout.includes(ticketId)) {
        this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: disposition.fanout.filter(id => id !== ticketId) })
      }
    }
    for (const trigger of left) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      const decision = disposition?.decisionId ? this.repo.decisions.get(disposition.decisionId) : undefined
      // The main Session that stopped this ticket on the message decides the rest of it itself, unless a ticket handed it back.
      const stopped = decision?.kind === 'stop' && decision.ticketId === ticketId && !disposition?.handbacks?.length
      const decided = !!decision && (settled(decision) || stopped)
      if (!this.owners(trigger).length && !disposition?.acked?.length && !decided) this.queueForEval(trigger)
    }
  }
  /** An ended ticket that cannot resume takes none of the messages that waited for it (see `letGo`). */
  private refuse(ticket: Ticket): void {
    const waiting = this.triggersOf(ticket, ticket.undelivered), left = this.untaken(ticket, ticket.undelivered)
    ticket.undelivered = []
    this.repo.tickets.save(ticket)
    this.letGo(ticket.id, waiting, left)
  }
  /** Replace a ticket's running Assignment with a new one that receives `note` first, and queue it for launch. */
  restart(ticket: Ticket, running: Assignment, reason: string, note: string): void {
    this.endAssignment(ticket, running, reason)
    this.requeueUntaken(ticket, running)
    // A second interruption before the first recovery note was delivered replaces only that note.
    const previousNote = key('input', ticket.id, 'restart', running.id)
    ticket.undelivered = ticket.undelivered.filter(id => id !== previousNote)
    const assignment = this.newAssignment(ticket, running)
    // A process restart is not a fresh grant of automatic recovery attempts.
    if (running.execution?.attempts) assignment.execution = { disposition: 'active', turnPurpose: 'work',
      attempts: running.execution.attempts, revision: 0 }
    const at = this.now()
    const input: TicketInput = { id: key('input', ticket.id, 'restart', assignment.id), kind: 'text', text: note, at }
    ticket.inputs.push(input); ticket.undelivered.push(input.id); ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.options.executor.start(ticket, assignment)
  }
  /**
   * Put back, ahead of what waits, the Trigger Inputs delivered to `replaced` that no step of its worker took: a cancel may
   * have dropped them, or a step that claimed them was cut off, and the new Assignment's launch takes a copy still waiting
   * in the Session out, so its delivery is the only one. An earlier end let go of what earlier Assignments left.
   */
  private requeueUntaken(ticket: Ticket, replaced: Assignment): void {
    const untaken = ticket.inputs.filter(input => (input.kind === 'trigger' || input.kind === 'worker-help') && input.readAt === null && input.deliveredTo === replaced.id
      && !ticket.undelivered.includes(input.id))
    ticket.undelivered.unshift(...untaken.map(input => input.id))
  }
  /**
   * End a ticket with its outcome. `at` records when the ending fact happened, such as a PR merge, and `reason` says
   * why in words, by default the outcome. The ticket lets go (see `letGo`) of the messages its worker never received, and of
   * the person's messages it decides that its worker did not read before its latest report or turn end, the report that
   * ends the ticket included (see `readBefore`), and neither acknowledged, answered nor handed back: one may have come while
   * the worker wrote the report that ends the ticket, or after its turn ended, and either way it can no longer hand it back.
   */
  end(ticketId: string, by: TicketEndBy, outcome: TicketOutcome, at = this.now(), reason?: string): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    const current = latestAssignment(ticket)
    if (outcome === 'completed' || outcome === 'merged') {
      if (current?.documentBinding && (outcome !== 'completed' || !delegatedDocumentHandoff(ticket, current))) return
      if (!preservesAssignmentPolicy(ticket)) return
      if (ticket.completionPolicy !== undefined && !reportOnly(ticket.completionPolicy)
        && evaluateCompletionPolicy(this.reportedWork(ticket))?.outcome !== outcome) return
      if (outcome === 'merged' && trackedPulls(ticket).some(p => p.follow.closed?.outcome !== 'merged')) return
      const stage = evaluateStage(ticket)
      if (stage && (stage.status !== 'approved' || current?.resultReviews?.at(-1)?.decision?.kind !== 'accept'
        || current.report?.state !== 'ready' || ticket.undelivered.length || ticket.delivery || ticket.attention || workerHelpPending(ticket))) return
      if ((stage || ticket.completionPolicy && !reportOnly(ticket.completionPolicy)) && !this.dispatch.revalidate(ticket.mandate)) return
    }
    if (current && (outcome === 'completed' || outcome === 'merged')) {
      this.options.resultReview?.verifyCompletion?.(ticket, current)
      // A ready report following a PR checked its revision when submitted.
      // A remote merge can also arrive without a local report. Its stop
      // schedules workspace release after commit, outside the source poll.
      if (outcome === 'completed') this.requirePublishedWorkspace(ticket, current)
    }
    const stopping = ticket.assignments.filter(assignment => assignment.state !== 'ended')
    const why = reason && reason !== outcome ? { reason } : {}
    const until = workerReadUntil(ticket)
    const waiting = this.triggersOf(ticket, ticket.undelivered)
    const left = this.untaken(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger'
      && (!readBefore(input, until) || ticket.undelivered.includes(input.id)) ? [input.id] : []))
    // An end dated earlier, such as a PR's merge, does not move the ticket's last change back.
    if (outcome === 'stopped' && this.options.executor.requestCancellation?.(ticket)) ticket.cancellation = { at, by, ...why }
    else ticket.ended = { at, by, outcome, ...why }
    ticket.undelivered = []; ticket.updatedAt = this.now()
    delete ticket.attention; delete ticket.delivery
    // The Assignments the end stops end with it; the ticket's end says why.
    for (const assignment of stopping) { assignment.state = 'ended'; assignment.endedAt = at }
    this.repo.tickets.save(ticket)
    this.letGo(ticketId, waiting, left)
    if (ticket.ended) this.emit('ticket.ended', { ticketId, by, outcome, ...why })
    for (const assignment of stopping) this.options.executor.stop(ticket, assignment, reason ?? outcome)
  }
  confirmCancellation(ticketId: string): void {
    const ticket = this.require(ticketId), pending = ticket.cancellation
    if (!pending || ticket.ended) return
    const at = this.now()
    ticket.ended = { at, by: pending.by, outcome: 'stopped', reason: pending.reason }
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.emit('ticket.ended', { ticketId, by: pending.by, outcome: 'stopped', reason: pending.reason })
  }
  /**
   * Whether a ticket's work has not finished at a close at `at`: its worker took up a person's message the ticket decides and
   * has not reported other than progress, or ended a turn, since its Session took that message into a step, or work resumed
   * after the close, whose Assignment started after it, has no ready report or Input arrived after that report; a Policy
   * change asks for no work.
   */
  private unfinished(ticket: Ticket, at: string): boolean {
    if (workerHelpPending(ticket)) return true
    const review = latestAssignment(ticket)?.resultReviews?.at(-1)
    if (review && !review.decision) return true
    const until = workerReadUntil(ticket, false)
    const taken = this.triggersOf(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger' && !readBefore(input, until) ? [input.id] : []))
      .some(trigger => this.owners(trigger).includes(ticket.id) && this.takenUp(ticket, trigger))
    const latest = latestAssignment(ticket)
    if (taken || !(Date.parse(latest?.createdAt ?? '') > Date.parse(at))) return taken
    const report = latest?.report
    const later = ticket.inputs.some(input => input.kind !== 'policy-changed' && !statusInput(input) && Date.parse(input.at) > Date.parse(report?.at ?? ''))
    return report?.state !== 'ready' || ticket.undelivered.length > 0 || later
  }
  /** Add a pending Assignment; a failed delivery to the one before it no longer concerns the ticket. */
  private newAssignment(ticket: Ticket, replaced?: Assignment): Assignment {
    const assignment: Assignment = { id: key('assignment', ticket.id, String(ticket.assignments.length)), state: 'pending', createdAt: this.now() }
    if (ticket.acceptanceSpec) assignment.acceptanceSpec = dispatchAcceptance(undefined, ticket.acceptanceSpec).acceptanceSpec
    if (ticket.completionPolicy) assignment.completionPolicy = structuredClone(ticket.completionPolicy)
    if (replaced?.executionTarget) assignment.executionTarget = replaced.executionTarget
    if (replaced?.executionTargets?.length) assignment.executionTargets = [...replaced.executionTargets]
    if (replaced?.continuation) assignment.continuation = { ...replaced.continuation }
    const previous = latestAssignment(ticket)
    if (previous?.documentBinding) {
      const { instanceId, work, requestHash } = previous.documentBinding
      bindDocumentAssignment(ticket, assignment, instanceId, work, requestHash)
    }
    ticket.assignments.push(assignment)
    if (replaced) transferWorkerHelp(ticket, assignment.id)
    delete ticket.delivery
    return assignment
  }
  private endAssignment(ticket: Ticket, assignment: Assignment, reason: string): void {
    // Status pings target this worker alone. Preserve the original input and all unrelated queued deliveries.
    ticket.undelivered = ticket.undelivered.filter(id => !id.startsWith('status:'))
    assignment.state = 'ended'; assignment.endedAt = this.now(); assignment.endedReason = reason
    this.emit('assignment.ended', { ticketId: ticket.id, assignmentId: assignment.id, reason })
  }
  /**
   * Give an open ticket's Executor a fact as a note Input, such as what another ticket found; it grants nothing (see `TicketInput`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const at = this.now()
    this.addInput(ticket, { id: key('input', ticketId, 'note', at, text), kind: 'note', text, at })
    return this.require(ticketId)
  }
  /**
   * Subscribe an open ticket to a Thread its Executor found related, for context: see `Thread.context`.
   * @returns false when the ticket follows the Thread already.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, ref: ThreadRef): boolean {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    if (this.thread(ref).subscriptions.includes(ticketId)) return false
    this.subscribe(ticketId, ref)
    const thread = this.thread(ref)
    thread.context = [...thread.context ?? [], ticketId]
    this.repo.threads.save(thread)
    return true
  }
  /** Subscribe a ticket to a Thread; later Triggers on it reach the ticket as Inputs, as the ticket's own once it was for context. */
  private subscribe(ticketId: string, ref: ThreadRef): void {
    this.dispatch.assertSubscription(ticketId, ref)
    const thread = this.thread(ref)
    if (!thread.subscriptions.includes(ticketId)) { thread.subscriptions.push(ticketId); this.emit('thread.subscribed', { threadKey: thread.key, ticketId }) }
    if (thread.context?.includes(ticketId)) thread.context = thread.context.filter(id => id !== ticketId)
    this.repo.threads.save(thread)
  }
}
