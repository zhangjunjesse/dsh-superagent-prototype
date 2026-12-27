/** Shared base class and configuration for Engine domain parts. */
import { UserError } from './errors.ts'
import { Dispatches } from './dispatch.ts'
import { followupOwners, reached, threadKey } from './model.ts'
import type { Assignment, ResultReview, ResultReviewDecision, Thread, ThreadRef, Ticket, Trigger } from './model.ts'
import type { Assessor, AssessmentOutcome, DelegationAdmission, DomainEvent, DomainEvents, Executor, Outbox, Policy, Repositories, SourceScope } from './ports.ts'

export interface EngineOptions {
  repo: Repositories
  policy: () => Policy
  /** Decides whether a Source listens to a trigger; one it does not listen to is stored with a `filtered` disposition. */
  scope: SourceScope
  assessor: Assessor
  executor: Executor
  outbox: Outbox
  /** Authenticated machine delegation only; ordinary Sources and human admission retain the configured Policy. */
  delegation?: DelegationAdmission
  /** Exact command checked by its registered source against the host's durable authorization. */
  managedCommand?: (trigger: Trigger) => string | undefined
  /** Local artifact workflows may accept a new human append to a completed, still-authorized task. */
  resumeCompletedCommands?: boolean
  /** Maintenance admission keeps queued source inputs durable while already admitted work drains. */
  admission?: { evaluate(trigger: Trigger): boolean; resume(ticket: Ticket): boolean; frozen?(): boolean }
  /** Original owner veto for automatic local work, including a stop already accepted upstream. */
  localRecovery?(ticket: Ticket, assignment: Assignment): boolean
  prepareTicket?: (ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>) => Ticket
  /** An executor owner may durably defer explicit replacement until scoped cleanup has been verified. */
  retry?: { request(ticket: Ticket, assignment: Assignment, eligible: boolean): 'pending' | 'ready' }
  /** The original main Session judges evidence; the runtime supplies only authenticated bindings and authority. */
  resultReview?: {
    request(ticket: Ticket, assignment: Assignment, review: ResultReview, retry?: import('./router-recovery.ts').RouterRetry): void
    reviewLocal?(ticket: Ticket): boolean
    canRetry?(ticket: Ticket): boolean
    /** Authenticate a failed producer result independently of the failed Router turn. */
    ownsFailedReview?(ticket: Ticket, assignment: Assignment, review: ResultReview): boolean
    context?(ticket: Ticket, assignment: Assignment): unknown
    authorize?(ticket: Ticket, assignment: Assignment, decision: ResultReviewDecision): void
    /** Attach current producer evidence to the ready report while retaining the reviewer's exact decision for replay. */
    acceptedSummary?(ticket: Ticket, assignment: Assignment, summary: string): string
    /** Validate required external delivery evidence even when a local report can otherwise close the order directly. */
    verifyCompletion?(ticket: Ticket, assignment: Assignment): void
  }
  now?: () => string
  emit?: (event: DomainEvent) => void
}

/**
 * Base class for Intake, Evals, Tickets, Assignments, and Replies providing shared access to repositories, policy, clock, and event emission.
 * Each subclass mutates its own domain aggregates and delegates cross-aggregate changes to sibling parts within the transaction opened by Engine.
 */
export abstract class EnginePart {
  protected readonly repo: Repositories
  protected readonly dispatch: Dispatches
  constructor(protected readonly options: EngineOptions) { this.repo = options.repo; this.dispatch = new Dispatches(options) }
  protected now(): string { return this.options.now?.() ?? new Date().toISOString() }
  protected policy(): Policy { return this.options.policy() }
  /** The tickets whose worker decides a person's follow-up: see `followupOwners`. */
  protected owners(trigger: Trigger): string[] { return followupOwners(trigger, this.repo) }
  /** Refuse a main-Session routing of a follow-up a ticket's worker still decides. */
  protected leftToWorkers(trigger: Trigger): void {
    const owners = this.owners(trigger)
    if (owners.length) throw new UserError('workerDecides', { tickets: owners.join(', ') })
  }
  /**
   * Record that a ticket's worker hands back a Trigger that reached the ticket, with why, and queue it for Eval when the
   * ticket decided it and no other ticket still does. One the ticket did not decide, such as a bot's, one a person sent to
   * Eval or one on a Thread it follows for context, went to Eval without it.
   * @returns whether it was queued.
   */
  protected handBack(ticketId: string, trigger: Trigger, reason: string): boolean {
    const decided = this.owners(trigger).includes(ticketId)
    const disposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const handbacks = [...disposition.handbacks ?? [], { ticketId, reason, at: this.now() }]
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, handbacks })
    return decided && !this.owners(trigger).length && this.queueForEval(trigger)
  }
  /** Record that a ticket's worker took a person's message up as within the ticket, by acknowledging or answering it. */
  protected takeUp(ticketId: string, triggerId: string): void {
    const disposition = this.repo.triggers.disposition(triggerId)
    if (disposition && !disposition.acked?.includes(ticketId)) {
      this.repo.triggers.saveDisposition(triggerId, { ...disposition, acked: [...disposition.acked ?? [], ticketId] })
    }
  }
  /** Queue a Trigger on its primary Thread for the next Eval, unless it waits there already or an Eval holds it. */
  protected queueForEval(trigger: Trigger): boolean {
    if (trigger.dispatch && this.dispatch.receipt(trigger)) return false
    const primary = this.thread(trigger.threads[0]!)
    if (primary.pending.includes(trigger.id) || primary.evaluating?.triggerIds.includes(trigger.id)) return false
    primary.pending.push(trigger.id)
    this.repo.threads.save(primary)
    return true
  }
  protected emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void {
    this.options.emit?.({ type, at: this.now(), data } as DomainEvent)
  }
  protected require(ticketId: string): Ticket { const ticket = this.repo.tickets.get(ticketId); if (!ticket) throw new UserError('unknownTicket'); return ticket }
  /** Returns the stored Thread or an unsaved empty Thread aggregate. */
  protected thread(ref: ThreadRef): Thread {
    const k = threadKey(ref)
    return this.repo.threads.get(k) ?? { key: k, ref: { source: ref.source, id: ref.id }, createdAt: this.now(), subscriptions: [], correlated: [], pending: [], meta: {} }
  }
  protected ticketsOnThread(thread: Thread): Ticket[] {
    return thread.subscriptions.flatMap(id => { const ticket = this.repo.tickets.get(id); return ticket ? [ticket] : [] })
  }
  protected source(ticket: Ticket): Trigger | undefined { return this.repo.triggers.get(ticket.origin.triggerId) }
  protected reaches(ticket: Ticket, trigger: Trigger, context = true): boolean {
    return reached(ticket, trigger, k => this.repo.threads.get(k), context)
  }
}
