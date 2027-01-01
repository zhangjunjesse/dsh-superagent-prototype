/** Durable coordination on an original unresolved result review, not a second task lifecycle. */
import { randomUUID } from 'node:crypto'
import { key, latestAssignment, liveTicket, type Assignment, type ResultReview, type ResultReviewDecision, type ResultRework, type Ticket } from '../core/index.ts'
import { retryRelay, type RouterDepartmentOwner, type RouterTodo } from '../core/router-recovery.ts'
import { delegatedDocumentHandoff } from '../core/delegated-work.ts'
import type { Engine, RouterFailure } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import type { Sessions } from '../app/sessions.ts'
import { family } from '../kv.ts'
import { DepartmentRequirementSchema, type DepartmentRequirement } from '../app/department-requirement.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { CapabilitySchema, type Capability, type DepartmentWait } from './delegation-contract.ts'
import type { DelegationExecutor } from './delegation-executor.ts'
const waits = family<DepartmentWait, [string]>('process-department:wait:')
interface ReadyCycle {
  signature: string; generation: number; targets: string[]; owner?: string; decideBy?: number; deferredReason?: string; retryAt?: number; failures?: number
  matchingSignature?: string
  workSignature?: string
  modelFailure?: RouterFailure
  reviewId?: string
  cancelled?: boolean
}
const readyCycles = family<ReadyCycle, [string]>('process-department:readiness:')
const superseded = family<{ wait: DepartmentWait; cycle: ReadyCycle; attestation: string; at: string }>('process-department:superseded:')
const readyAttempt = (waitId: string, cycle: ReadyCycle) => key('department-ready', waitId, String(cycle.generation), cycle.signature)

/** Older cycles hashed the review and the candidate list together. Reuse a refusal only if both can be proved. */
function matchesLegacyRefusal(cycle: ReadyCycle, targets: Capability[], reviews: ResultReview[], latest: ResultReview, context: string): boolean {
  const oldOrder = [...targets].sort((a, b) => cycle.targets.indexOf(a.instanceId) - cycle.targets.indexOf(b.instanceId))
  return reviews.some(entry => entry.contextRef === context && entry.evidenceRef === latest.evidenceRef && entry.summary === latest.summary
    && fingerprint([entry.id, oldOrder]) === cycle.signature)
}

/** A wait belongs to the exact task and assignment that discovered it; only its original owner can resume it. */
export class DepartmentWaits implements RouterDepartmentOwner {
  private readonly owner = randomUUID()
  constructor(private config: { instanceId: string; organizationName: string }, private store: Store, private engine: Engine,
    private sessions: Pick<Sessions, 'relay'>, private canReoffer: (requestId: string) => boolean = () => true,
    private canRetry: (ticket: Ticket) => boolean = () => true,
    private reviewProducers?: DelegationExecutor['reviewProducers']) {
    engine.router.department = this
  }
  private targetsFor?: (ticket: Ticket) => Capability[]

  private current(wait: DepartmentWait): Ticket | undefined {
    const ticket = this.store.tickets.get(wait.ticketId), assignment = ticket && latestAssignment(ticket)
    const reviews = assignment?.resultReviews
    return ticket && liveTicket(ticket) && ticket.decisionId === wait.decisionId && assignment?.id === wait.assignmentId
      && assignment.state !== 'ended' && reviews?.some(review => review.id === wait.reviewId && !review.decision)
      && !reviews.at(-1)?.decision ? ticket : undefined
  }
  forTicket(ticketId: string): DepartmentWait[] {
    return this.store.keys(waits).map(name => this.store.get(name)!).filter(wait => wait.ticketId === ticketId && this.current(wait))
  }
  held(ticket: Ticket): boolean { return this.forTicket(ticket.id).length > 0 }
  active(): DepartmentWait[] { return this.store.keys(waits).map(name => this.store.get(name)!).filter(wait => this.current(wait)) }

  /** Only the original empty readiness cycle can be superseded by a verified historical planning report. */
  static planningWait(store: Pick<Store, 'get'>, id: string) {
    const wait = store.get(waits(id)), cycle = store.get(readyCycles(id))
    if (!wait || wait.id !== id || key('department-wait', wait.ownerInstanceId, wait.ticketId, wait.assignmentId) !== id
      || !cycle || cycle.reviewId !== wait.reviewId || cycle.generation !== 1 || cycle.targets.length
      || cycle.signature !== fingerprint([wait.reviewId, []]) || cycle.modelFailure || cycle.deferredReason || cycle.cancelled
      || store.get(superseded(id))) throw new Error('等待记录已变更，不能恢复这次方案审核。')
    return { wait, cycle }
  }
  static archivedPlanningWait(store: Pick<Store, 'get'>, id: string, digest: string, attestation: string) {
    const saved = store.get(superseded(id))
    return saved?.attestation === attestation && !store.get(waits(id)) && !store.get(readyCycles(id))
      && fingerprint({ wait: saved.wait, cycle: saved.cycle }) === digest
  }
  supersedePlanningWait(id: string, digest: string, attestation: string) {
    this.store.atomic(() => {
      const current = DepartmentWaits.planningWait(this.store, id)
      const { wait } = current, ticket = this.current(wait)
      const assignment = ticket && latestAssignment(ticket)
      if (!ticket || !attestation || ticket.planningAttestation !== attestation || fingerprint(current) !== digest
        || this.config.instanceId !== wait.ownerInstanceId || this.forTicket(wait.ticketId).length !== 1
        || assignment?.resultReviews?.at(-1)?.id !== wait.reviewId
        || delegatedDocumentHandoff(ticket, assignment, 'binding')?.kind !== 'planning')
        throw new Error('无法确认这项工作仍在等待原方案的审核。')
      this.store.set(superseded(id), { ...current, attestation, at: new Date().toISOString() })
      this.store.delete(waits(id))
      this.store.delete(readyCycles(id))
    })
  }

  /** Only the live, undecided offer can own a model incident. Neither wait text nor review id identifies a relay. */
  pending() {
    return this.active().flatMap(wait => {
      const cycle = this.store.get(readyCycles(wait.id))
      return cycle?.targets.length && !cycle.deferredReason && !cycle.cancelled ? [{ id: readyAttempt(wait.id, cycle), ticketId: wait.ticketId,
        // Recompute using today's exact review and target signature. A predecessor with changed inputs cannot match.
        ...(cycle.generation > 1 && { previousId: readyAttempt(wait.id, { ...cycle, generation: cycle.generation - 1 }) }),
        assignmentId: wait.assignmentId, modelFailure: cycle.modelFailure, legacy: !cycle.workSignature }] : []
    })
  }
  /** Verify the old offer's own full candidate set, even when only part of it is online during upgrade. */
  restoreOffer(id: string, text: string): void {
    let card
    try { card = JSON.parse(text) } catch { return }
    if (card?.kind !== 'department_ready' || card.ready_attempt_id !== id || typeof card.wait_id !== 'string') return
    const wait = this.store.get(waits(card.wait_id)), cycle = wait && this.store.get(readyCycles(wait.id))
    const ticket = wait && this.current(wait), assignment = ticket && latestAssignment(ticket)
    const review = assignment?.resultReviews?.find(item => item.id === card.review_id)
    if (!wait || !cycle || cycle.workSignature || !ticket || !assignment || !review || readyAttempt(wait.id, cycle) !== id
      || ticket.id !== card.ticket_id || assignment.id !== card.assignment_id) return
    const targets = CapabilitySchema.array().safeParse(card.execution_targets)
    if (!targets.success || fingerprint([review.id, targets.data]) !== cycle.signature) return
    const context = this.engine.departmentMatchContext(ticket, assignment)
    if (cycle.matchingSignature !== 'v2:' + this.matchHash(review, targets.data)(context)) return
    this.store.set(readyCycles(wait.id), { ...cycle, reviewId: review.id, workSignature: fingerprint([context, review.evidenceRef, review.summary]) })
  }
  save(todo: RouterTodo): void {
    const wait = this.forTicket(todo.ticketId).find(item => item.assignmentId === todo.assignmentId)
    const cycle = wait && this.store.get(readyCycles(wait.id))
    if (!wait || !cycle || cycle.deferredReason || readyAttempt(wait.id, cycle) !== todo.id) return
    const ticket = this.current(wait)!, assignment = latestAssignment(ticket)!, latest = assignment.resultReviews!.at(-1)!
    const original = !cycle.workSignature && latest.id === wait.reviewId && this.engine.router.matchesReview(ticket, assignment, latest)
    this.store.set(readyCycles(wait.id), { ...cycle, modelFailure: todo.modelFailure,
      ...(original && { reviewId: latest.id,
        workSignature: fingerprint([this.engine.departmentMatchContext(ticket, assignment), latest.evidenceRef, latest.summary]) }) })
  }
  /** Rotate the delivery address only on confirmed revocation. Capability cancellation cannot release a retry. */
  withdrawn(id: string, turn: number, state: 'cancelled' | 'revoked'): void {
    for (const wait of this.active()) {
      const cycle = this.store.get(readyCycles(wait.id))
      if (!cycle || cycle.deferredReason || cycle.cancelled || cycle.modelFailure?.turn !== turn
        || cycle.modelFailure.retrySentAt || readyAttempt(wait.id, cycle) !== id) continue
      this.store.set(readyCycles(wait.id), state === 'cancelled' ? { ...cycle, cancelled: true }
        : { ...cycle, generation: cycle.generation + 1 })
    }
  }
  private matchHash(latest: ResultReview, targets: Capability[]) {
    // A refusal applies to the work and eligible departments the owner read, independent of transport and listing order.
    const candidates = targets.map(target => [target.instanceId, target.organizationName, target.description, [...target.tools].sort()] as const)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    return (authority: string) => fingerprint([authority, latest.evidenceRef, latest.summary, candidates])
  }
  /** Rebuild a retry only after this owner has checked the current catalog, permissions and original evidence. */
  card(id: string, turn: number): string | undefined {
    if (!this.targetsFor) return
    for (const wait of this.active()) {
      const cycle = this.store.get(readyCycles(wait.id))
      if (!cycle || cycle.deferredReason || cycle.cancelled || cycle.modelFailure?.turn !== turn || readyAttempt(wait.id, cycle) !== id) continue
      const ticket = this.current(wait)!, assignment = latestAssignment(ticket)!, review = assignment.resultReviews!.at(-1)!
      if (!this.canRetry(ticket) || cycle.reviewId !== review.id || assignment.report?.summary !== review.summary) return
      const targets = this.targetsFor(ticket).filter(target => wait.requiredTools.every(tool => target.tools.some(name => name === tool)))
      if (!targets.length || cycle.matchingSignature !== 'v2:' + this.matchHash(review, targets)(this.engine.departmentMatchContext(ticket, assignment))) return
      // A native receipt binds the exact bytes of this request, including all array and object ordering.
      const ordered = targets.map(({ instanceId, organizationName, description, tools }) =>
        ({ instanceId, organizationName, description, tools: [...tools].sort() }))
        .sort((a, b) => a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0)
      return this.readyCard(wait, ticket, review, ordered, retryRelay(id, turn), turn)
    }
  }

  /** Initial admission can wait before any Worker is launched; partial evidence uses the same saved review. */
  stage(ticketId: string, requirement: DepartmentRequirement, summary: string): DepartmentWait {
    const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
    if (!ticket || !assignment || !liveTicket(ticket)) throw new Error('A department wait requires a live original assignment')
    const existing = this.forTicket(ticketId)[0]
    if (existing) {
      if (fingerprint([existing.responsibility, existing.requiredTools, existing.instructions, existing.summary])
        !== fingerprint([requirement.responsibility, requirement.required_tools, requirement.instructions, summary]))
        throw new Error('The original department wait already has different requirements')
      return existing
    }
    const evidence = key('department-evidence', assignment.id, summary)
    const review = this.engine.stageResultReview(ticketId, assignment.id, evidence, summary)
    return this.hold(ticketId, assignment.id, review.id, requirement, summary)
  }
  hold(ticketId: string, assignmentId: string, reviewId: string, input: DepartmentRequirement, summary: string): DepartmentWait {
    const requirement = DepartmentRequirementSchema.parse(input), ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
    const review = assignment?.resultReviews?.at(-1)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state === 'ended'
      || !review || review.id !== reviewId || review.decision) throw new Error('Department wait requires the current unaccepted original result review')
    const id = key('department-wait', this.config.instanceId, ticketId, assignmentId)
    const previous = this.store.get(waits(id))
    const wait: DepartmentWait = { id, ownerInstanceId: this.config.instanceId, ownerOrganizationName: this.config.organizationName,
      ticketId, assignmentId, decisionId: ticket.decisionId, reviewId, responsibility: requirement.responsibility,
      requiredTools: requirement.required_tools, instructions: requirement.instructions, summary, at: previous?.at ?? new Date().toISOString() }
    if (previous) {
      // The Engine can refresh the review CAS for later inputs; the same missing responsibility keeps its immutable notice identity.
      const identity = (value: DepartmentWait) => fingerprint([value.ticketId, value.assignmentId, value.decisionId,
        value.responsibility, value.requiredTools, value.instructions, value.summary])
      if (identity(previous) !== identity(wait)) throw new Error('The original department wait cannot be rebound')
      return previous
    }
    this.store.set(waits(id), wait)
    return wait
  }
  /** Code checks the entire required set; semantic responsibility matching belongs to the original main Session. */
  authorize(ticket: Ticket, assignment: Assignment, decision: ResultReviewDecision, targets: readonly Capability[]): void {
    const wait = this.forTicket(ticket.id).find(item => item.assignmentId === assignment.id)
    if (!wait) return
    if (decision.kind !== 'continue' || !decision.targetInstanceId || decision.targetInstanceIds?.length) throw new Error('The required department is still missing; the original goal cannot be accepted')
    if (decision.instructions !== wait.instructions) throw new Error('Resume the retained department instructions without replacing the original unfinished work')
    if (!targets.some(target => target.instanceId === decision.targetInstanceId && wait.requiredTools.every(tool => target.tools.some(name => name === tool))))
      throw new Error('The selected direct department is not ready with all required tools within the original task authorization')
  }
  /** Availability observations only schedule original Session reasoning; they never select a department by its name. */
  reconcile(targetsFor: (ticket: Ticket) => Capability[]): void {
    this.targetsFor = targetsFor
    for (const wait of this.active()) this.store.atomic(() => {
      const ticket = this.current(wait)!, assignment = latestAssignment(ticket)!, latest = assignment.resultReviews!.at(-1)!
      const targets = targetsFor(ticket).filter(target => wait.requiredTools.every(tool => target.tools.some(name => name === tool)))
      const previous = this.store.get(readyCycles(wait.id))
      if (previous?.cancelled || previous?.modelFailure && !previous.deferredReason
        && !this.canReoffer(retryRelay(readyAttempt(wait.id, previous), previous.modelFailure.turn))) return
      // A wait retains its instructions. Only the executor can publish replacement evidence or restore a superseded report.
      if (targets.length && assignment.report?.summary !== latest.summary) return
      const context = this.engine.departmentMatchContext(ticket, assignment)
      const matchHash = this.matchHash(latest, targets)
      const matchingSignature = 'v2:' + matchHash(context)
      const workSignature = fingerprint([context, latest.evidenceRef, latest.summary])
      if (previous?.deferredReason) {
        if (previous.matchingSignature === matchingSignature) return
        if (!previous.matchingSignature?.startsWith('v2:')) {
          // Old hashes used the supplied grant order. Try the current and persisted orders with today's full authority.
          const matches = (old: string) => previous.matchingSignature ? previous.matchingSignature === matchHash(old)
            : matchesLegacyRefusal(previous, targets, assignment.resultReviews!, latest, old)
          if (matches(context) || matches(this.engine.departmentMatchContext(ticket, assignment, 'recorded'))
            || matches(this.engine.departmentMatchContext(ticket, assignment, 'configured'))) {
            this.store.set(readyCycles(wait.id), { ...previous, matchingSignature })
            return
          }
        }
      }
      const review = targets.length ? this.engine.stageResultReview(ticket.id, assignment.id, latest.evidenceRef, latest.summary) : latest
      // A model failure hands this offer to RouterRecovery. A timeout, restart, catalog reorder or an
      // empty catalog on cold start must not turn it into a fresh, unbudgeted offer.
      const signature = fingerprint([review.id, targets])
      if (previous?.modelFailure && !previous.deferredReason && (!targets.length || previous.matchingSignature === matchingSignature
        || previous.workSignature === workSignature || previous.reviewId === review.id)) {
        // Changing availability cannot repair a model failure or reset its budget. Refresh the exact bytes for
        // a future retry only after any in-flight admission has settled, under a new delivery address.
        if (targets.length && !previous.modelFailure.retrySentAt && (previous.reviewId !== review.id || previous.matchingSignature !== matchingSignature))
          this.store.set(readyCycles(wait.id), { ...previous, reviewId: review.id, signature, matchingSignature, workSignature,
            targets: targets.map(target => target.instanceId), generation: previous.generation + 1 })
        return
      }
      const now = Date.now()
      if (previous?.signature === signature && !previous.matchingSignature && previous.deferredReason) {
        this.store.set(readyCycles(wait.id), { ...previous, matchingSignature })
        return
      }
      if (previous?.signature === signature && !previous.deferredReason) {
        if (!targets.length) return
        // A delivered card may have been interrupted before a decision. Preserve pending delivery and active reasoning.
        const retryAt = previous.retryAt ?? (previous.owner === this.owner ? previous.decideBy : undefined)
        if ((retryAt ?? 0) > now || !this.canReoffer(readyAttempt(wait.id, previous))) return
      }
      const cycle: ReadyCycle = { signature, matchingSignature, workSignature, reviewId: review.id, generation: (previous?.generation ?? 0) + 1, owner: this.owner,
        decideBy: now + 60_000, targets: targets.map(target => target.instanceId),
        ...(previous?.signature === signature && previous.failures ? { failures: previous.failures } : {}) }
      this.store.set(readyCycles(wait.id), cycle)
      if (!targets.length) return
      const identity = readyAttempt(wait.id, cycle)
      this.sessions.relay(identity, this.readyCard(wait, ticket, review, targets, identity))
    })
  }
  private readyCard(wait: DepartmentWait, ticket: Ticket, review: ResultReview, targets: Capability[], identity: string, turn?: number) {
    // A held review resumes through this card alone, including after a failed Router turn.
    const producers = this.reviewProducers?.(ticket, latestAssignment(ticket)!, review)
    return JSON.stringify({ kind: 'department_ready', ticket_id: ticket.id, assignment_id: wait.assignmentId,
      ...(turn !== undefined && { retry_of_turn: turn }),
      review_id: review.id, wait_id: wait.id, ready_attempt_id: identity, original_request: ticket.mandate.basis.via === 'delegation'
        ? `delegation/${ticket.origin.triggerId}/source` : `trigger/${ticket.origin.triggerId}`,
      original_assignment: `ticket/${ticket.id}/assignment`, inputs: `ticket/${ticket.id}/inputs`,
      history: `ticket/${ticket.id}/assignments`, read: `ticket/${ticket.id}/review/${review.id}`,
      ...((producers?.parallel_producers || producers?.rework_producer) && producers),
      missing_department: { responsibility: wait.responsibility, required_tools: wait.requiredTools, instructions: wait.instructions },
      execution_targets: targets,
      instruction: 'Read the original goal, inputs, evidence and configured responsibilities. Use orchestrator_department_resume for a qualified ready department. If none qualifies, record why with orchestrator_department_defer and the ready_attempt_id from this card. Continue the original mandate without a new user message.' })
  }
  /** A completed negative decision applies only to the exact review and set of candidates the main Session read. */
  defer(ticketId: string, assignmentId: string, reviewId: string, attemptId: string, reason: string): DepartmentWait {
    const wait = this.forTicket(ticketId).find(item => item.assignmentId === assignmentId)
    const ticket = wait && this.current(wait), cycle = wait && this.store.get(readyCycles(wait.id))
    if (!wait || !ticket || latestAssignment(ticket)?.resultReviews?.at(-1)?.id !== reviewId
      || !cycle?.targets.length || cycle.cancelled || (cycle.modelFailure ? retryRelay(readyAttempt(wait.id, cycle), cycle.modelFailure.turn)
        : readyAttempt(wait.id, cycle)) !== attemptId) throw new Error('This readiness decision is no longer current')
    this.store.set(readyCycles(wait.id), { ...cycle, deferredReason: reason, retryAt: undefined })
    return wait
  }
  /** Reject a no-longer-ready or incomplete candidate before attempting any old-execution cleanup. */
  validateResume(ticketId: string, assignmentId: string, reviewId: string, target: string, targets: readonly Capability[]): void {
    const wait = this.forTicket(ticketId).find(item => item.assignmentId === assignmentId), ticket = wait && this.current(wait)
    const assignment = ticket && latestAssignment(ticket)
    if (!wait || !ticket || !assignment || assignment.resultReviews?.at(-1)?.id !== reviewId) throw new Error('The department wait no longer has this current review')
    this.authorize(ticket, assignment, { kind: 'continue', summary: wait.summary, instructions: wait.instructions, targetInstanceId: target }, targets)
  }
  /** A failed real resume retries under backoff; an unselected semantic mismatch never schedules another model turn. */
  failedResume(ticketId: string, assignmentId: string, reviewId: string, target: string): void {
    const wait = this.forTicket(ticketId).find(item => item.assignmentId === assignmentId), ticket = wait && this.current(wait)
    if (!wait || !ticket || latestAssignment(ticket)?.resultReviews?.at(-1)?.id !== reviewId) return
    const cycle = this.store.get(readyCycles(wait.id))
    if (!cycle?.targets.includes(target)) return
    const failures = (cycle.failures ?? 0) + 1
    this.store.set(readyCycles(wait.id), { ...cycle, failures, retryAt: Date.now() + Math.min(30000, 500 * 2 ** Math.min(failures - 1, 6)) })
  }
  /** A duplicate committed continuation is an original Engine read; no second assignment can be launched. */
  resume(ticketId: string, assignmentId: string, reviewId: string, target: string, summary: string, rework?: ResultRework[]): Ticket {
    const wait = this.store.get(waits(key('department-wait', this.config.instanceId, ticketId, assignmentId)))
    if (!wait) throw new Error('No original department wait is bound to this task and assignment')
    return this.engine.resolveResultReview(ticketId, assignmentId, reviewId, { kind: 'continue', summary, instructions: wait.instructions,
      targetInstanceId: target, ...(rework && { rework }) })
  }
}
