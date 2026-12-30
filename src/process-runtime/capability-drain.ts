/** Maintenance admission records attached to the original Store; task state stays in the original Engine. */
import { z } from 'zod'
import { latestAssignment, liveTicket, waitsForPerson, type Ticket, type Trigger } from '../core/index.ts'
import type { Runtime } from '../app/runtime.ts'
import { pendingRouterRequests } from '../app/scoped-router.ts'
import { record } from '../kv.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import type { InboundDelegations } from './delegation-ingress.ts'

export const CapabilityHoldSchema = z.object({ operationId: z.string().min(1).max(200), frozen: z.boolean().optional() }).strict()
export type CapabilityHold = z.infer<typeof CapabilityHoldSchema>
export interface CapabilityTask {
  id: string; kind: 'ticket' | 'assessment' | 'conversation' | 'delegation'; title: string; status: string; reasons: string[];
  ticketId?: string; assignmentId?: string; sessionId?: string; evalId?: string; triggerId?: string; delegationId?: string;
}
interface HoldRecord extends CapabilityHold {
  version: 1; ticketIds: string[]; triggerIds: string[]; delegationIds: string[];
  /** Observed frozen manifests authorize only their exact work identities, even after a restart. */
  manifests: Record<string, CapabilityTask[]>;
}
const held = record<HoldRecord>('process-runtime:capability-hold')
const TaskSchema = z.object({ id: z.string().min(1), kind: z.enum(['ticket', 'assessment', 'conversation', 'delegation']),
  title: z.string(), status: z.string(), reasons: z.array(z.string()), ticketId: z.string().optional(), assignmentId: z.string().optional(),
  sessionId: z.string().optional(), evalId: z.string().optional(), triggerId: z.string().optional(), delegationId: z.string().optional() }).strict()
const StoredHoldSchema = CapabilityHoldSchema.extend({ version: z.literal(1), ticketIds: z.array(z.string().min(1)),
  triggerIds: z.array(z.string().min(1)), delegationIds: z.array(z.string().min(1)), manifests: z.record(z.string(), z.array(TaskSchema)) }).strict()

/** Captures admitted work once and restores that same set before original business effects start. */
export class CapabilityDrain {
  private hold?: HoldRecord
  private topologyOperation?: string
  constructor(private readonly runtime: Runtime, private readonly incoming: InboundDelegations,
    private readonly masterRunning: () => boolean, private readonly processing: boolean, initial?: CapabilityHold) {
    const persisted = runtime.store.get(held)
    this.hold = persisted && StoredHoldSchema.parse(persisted)
    if (initial) this.set({ ...CapabilityHoldSchema.parse(initial), held: true })
    if (processing) incoming.bindAssessor?.(runtime.assessor, runtime.sources)
  }
  get operationId(): string | undefined { return this.hold?.operationId }
  get frozen(): boolean { return !!this.topologyOperation || this.hold?.frozen === true }
  /** Topology fencing is transient: a restarted owner reads the host's committed graph. */
  freezeTopology(operationId: string): void {
    if (this.hold || this.topologyOperation && this.topologyOperation !== operationId) throw new Error('Another maintenance operation owns the topology freeze')
    this.assertJobsSettled()
    this.topologyOperation = operationId
  }
  private topologyOwner(operationId: string): void {
    if (this.topologyOperation !== operationId) throw new Error('The operation does not own the topology freeze')
  }
  authorizeTopology(operationId: string): void {
    this.topologyOwner(operationId)
    this.assertJobsSettled()
  }
  releaseTopology(operationId: string): void {
    if (!this.topologyOperation) return
    // A late job must prevent configuration, never prevent releasing a failed freeze.
    this.topologyOwner(operationId); this.topologyOperation = undefined
    if (this.processing) this.runtime.passes.request()
  }
  private matching(operationId: string): HoldRecord {
    if (!this.hold || this.hold.operationId !== operationId) throw new Error('Worker capability operation does not own the admission hold')
    return this.hold
  }
  set(input: CapabilityHold & { held: boolean }): void {
    if (this.topologyOperation) throw new Error('An organization move owns the topology freeze')
    if (this.hold && this.hold.operationId !== input.operationId) throw new Error('Another Worker capability operation owns the admission hold')
    if (!input.held) {
      if (this.hold) { this.runtime.store.delete(held); this.hold = undefined }
      if (this.processing) this.runtime.passes.request()
      return
    }
    if (!this.hold) {
      this.hold = { version: 1, operationId: input.operationId, frozen: input.frozen ?? false,
        ticketIds: this.runtime.store.tickets.open().map(ticket => ticket.id),
        triggerIds: this.runtime.store.threads.active().flatMap(thread => thread.evaluating?.triggerIds ?? []),
        delegationIds: this.incoming.activity().filter(row => row.phase === 'preparing'
          || row.phase === 'routed' && !row.ticketId && row.status === 'pending').map(row => row.id), manifests: {} }
    } else if (input.frozen !== undefined) {
      if (this.hold.frozen !== input.frozen) this.hold.manifests = {}
      this.hold.frozen = input.frozen
    }
    this.runtime.store.set(held, this.hold)
    if (input.frozen === false && this.processing) this.runtime.passes.request()
  }
  evaluate(trigger: Trigger): boolean {
    if (this.topologyOperation) return false
    if (!this.hold) return true
    if (this.frozen) return false
    if (this.admittedOrigin(trigger)) return true
    const target = trigger.dispatch?.targetTicketId && this.runtime.store.tickets.get(trigger.dispatch.targetTicketId)
    return !!target && this.resume(target)
  }
  private admittedOrigin(trigger: Trigger): boolean {
    return !!this.hold && (this.hold.triggerIds.includes(trigger.id) || trigger.source === 'delegation'
      && typeof trigger.meta.delegationId === 'string' && this.hold.delegationIds.includes(trigger.meta.delegationId))
  }
  resume(ticket: Ticket): boolean {
    if (this.topologyOperation) return false
    if (!this.hold) return true
    if (this.frozen || !liveTicket(ticket)) return false
    return this.hold.ticketIds.includes(ticket.id) || ticket.origin.triggerIds.some(id => {
      const trigger = this.runtime.store.triggers.get(id)
      return !!trigger && this.admittedOrigin(trigger)
    })
  }
  prepare(id: string): boolean { return !this.frozen && (!this.hold || this.hold.delegationIds.includes(id)) }
  freeze(operationId: string): void {
    this.matching(operationId); this.set({ operationId, held: true, frozen: true })
    if (this.processing) this.runtime.engine.evaluateDue()
  }
  /** Native receipt settlement shares this exact frozen maintenance ownership; it grants no execution permission. */
  authorizeStop(operationId: string): void {
    if (!this.matching(operationId).frozen) throw new Error('Native delivery cancellation requires the frozen Worker capability owner')
  }
  /** In-place configuration can change only while this exact maintenance owner fences execution. */
  authorizeConfiguration(operationId: string): void {
    if (!this.matching(operationId).frozen) throw new Error('Worker capability configuration requires its frozen maintenance owner')
    this.assertJobsSettled()
  }
  private assertJobsSettled(): void {
    // A stopped owner may retain unsent effects, but even it cannot assume an
    // unconfirmed native send ended when the previous process exited.
    if (this.hasInFlightSlotsOrRouteJobs()) throw new Error('工作目录或任务分派还没准备好，请稍后重试。')
  }
  hasInFlightSlotsOrRouteJobs(): boolean {
    return this.incoming.pendingAdmissionJobs().length > 0 || this.routeJobs().length > 0
      || this.runtime.executor.activity().some(task => task.reasons.some(reason =>
        reason === 'workspace_preparing' || reason === 'workspace_releasing' || reason === 'worker_launch'))
  }
  /** An effect stays in SQLite throughout its handler. Include its generation
   * in the manifest so a replacement cannot inherit prior stop confirmation. */
  private routeJobs(): CapabilityTask[] {
    const { store } = this.runtime
    const jobs: CapabilityTask[] = pendingRouterRequests(store).map(request => ({
      id: `router:${request.instanceId}:${request.routerRequestSeq}:${request.requestId}`, kind: 'assessment',
      title: '正在核对任务分派结果', sessionId: request.sessionId, status: 'pending', reasons: ['router_request'],
    }))
    if (this.processing || this.topologyOperation || !this.hold) {
      for (const row of store.db.prepare(`SELECT kind, key, seq, generation FROM effect
        WHERE kind IN ('assessment', 'relay', 'help', 'delegationAdmission', 'preflight')`).all()) {
        jobs.push({ id: `route:${row.kind}:${row.seq}:${row.generation}:${row.key}`, kind: 'assessment',
          title: '正在准备或分派任务', status: 'queued_delivery', reasons: ['route_job', String(row.kind)] })
      }
    }
    return jobs
  }
  /** A synchronous observation: installing the hold/freeze always precedes this read. */
  snapshot(instanceId: string, extra: CapabilityTask[] = []) {
    const { runtime } = this, work = new Map(extra.map(task => [task.id, task])), waitingTasks: CapabilityTask[] = []
    for (const task of this.routeJobs()) work.set(task.id, task)
    const activity = new Map(runtime.executor.activity().map(task => [task.ticketId, task]))
    for (const ticket of runtime.store.tickets.list()) {
      const observed = activity.get(ticket.id)
      if (!liveTicket(ticket) && !observed) continue
      const assignment = latestAssignment(ticket)
      const task: CapabilityTask = { id: `ticket:${ticket.id}:${assignment?.id ?? ''}`, kind: 'ticket', title: ticket.title,
        ticketId: ticket.id, assignmentId: assignment?.id, sessionId: `worker-${ticket.id}`,
        status: ticket.ended ? 'stopping' : ticket.attention ? 'awaiting_input' : assignment?.report?.state ?? assignment?.state ?? 'open',
        reasons: [...work.get(`ticket:${ticket.id}:${assignment?.id ?? ''}`)?.reasons ?? [], ...liveTicket(ticket) ? ['open_ticket'] : [],
          ...observed?.reasons ?? [], ...ticket.undelivered.length ? ['pending_inputs'] : []] }
      // A blocked/failed business ticket is durable task state, not an active
      // execution. Its original executor must also have no launch, turn, retry,
      // settling job or stop, and no input may be awaiting delivery. The host
      // separately verifies native inboxes, jobs and subagents under the freeze.
      if (liveTicket(ticket) && waitsForPerson(ticket) && !ticket.undelivered.length && !observed && !work.has(task.id)) {
        waitingTasks.push({ ...task, reasons: ['waiting_for_person'] })
      } else work.set(task.id, task)
    }
    for (const thread of runtime.store.threads.active()) {
      for (const id of thread.pending) {
        const trigger = runtime.store.triggers.get(id)
        if (!trigger || !this.admittedOrigin(trigger)) continue
        const task: CapabilityTask = { id: `assessment-input:${id}`, kind: 'assessment', triggerId: id,
          title: trigger.text.slice(0, 200), status: 'queued_admission', reasons: ['admitted_input_waiting'],
          ...(trigger.source === 'delegation' && typeof trigger.meta.delegationId === 'string' ? { delegationId: trigger.meta.delegationId } : {}) }
        work.set(task.id, task)
      }
      const evaluation = thread.evaluating
      if (!evaluation) continue
      const trigger = runtime.store.triggers.get(evaluation.primary ?? evaluation.triggerIds[0]!)
      const task: CapabilityTask = { id: `assessment:${evaluation.id}`, kind: 'assessment', evalId: evaluation.id,
        triggerId: evaluation.triggerIds[0], title: trigger?.text.slice(0, 200) ?? 'Original task assessment',
        sessionId: runtime.masterId, status: evaluation.delivered ? 'assessing' : 'queued_delivery', reasons: ['active_assessment'] }
      work.set(task.id, task)
    }
    const masterRunning = this.masterRunning()
    if (masterRunning || [...work.values()].some(task => task.kind === 'assessment' && task.sessionId === runtime.masterId)) {
      const task: CapabilityTask = { id: `assessment-session:${runtime.masterId}`, kind: 'assessment', title: 'Original task coordinator',
        sessionId: runtime.masterId, status: masterRunning ? 'running' : 'queued_delivery', reasons: ['coordinator_turn'] }
      work.set(task.id, task)
    }
    const incoming = this.incoming.activity()
    for (const row of incoming) {
      if (row.ticketId || row.phase !== 'preparing' && !(row.phase === 'routed' && row.status === 'pending')) continue
      const task: CapabilityTask = { id: `delegation:${row.id}`, kind: 'delegation', delegationId: row.id,
        title: row.title, status: row.phase === 'preparing' ? 'preparing' : 'queued_admission',
        reasons: [row.phase === 'preparing' ? 'delegation_preparation' : 'delegation_admission'] }
      work.set(task.id, task)
    }
    // A stop can settle the business record before a catalog or repository
    // read returns. Keep the original identity until the actual job exits.
    for (const delegationId of this.incoming.pendingAdmissionJobs()) {
      const id = `delegation:${delegationId}`
      if (!work.has(id)) work.set(id, { id, kind: 'delegation', delegationId, title: '正在等待任务准备结束',
        status: 'pending', reasons: ['delegation_job'] })
    }
    const tasks = [...work.values()].sort((a, b) => a.id.localeCompare(b.id)), hash = fingerprint(tasks.map(task => task.id))
    if (this.hold?.frozen) {
      this.hold.manifests[hash] = tasks
      runtime.store.set(held, this.hold)
    }
    return { instanceId, operationId: this.hold?.operationId ?? null, held: !!this.hold, frozen: this.frozen,
      busy: tasks.length > 0, fingerprint: hash, tasks, waitingTasks: waitingTasks.sort((a, b) => a.id.localeCompare(b.id)),
      queued: { triggers: runtime.store.threads.active().reduce((sum, thread) => sum + thread.pending.length, 0),
        delegations: incoming.filter(row => row.phase === 'queued').length }, blockingReasons: tasks.length ? ['affected_work_active'] : [] }
  }
  confirmed(operationId: string, expected: string, current: readonly CapabilityTask[]): CapabilityTask[] {
    const hold = this.matching(operationId), manifest = hold.manifests[expected]
    if (!hold.frozen || !manifest) throw new Error('Worker capability stop requires a confirmed frozen work snapshot')
    const allowed = new Set(manifest.map(task => task.id))
    if (current.some(task => !allowed.has(task.id))) throw new Error('Affected work changed after confirmation; inspect and confirm the current work')
    return manifest
  }
}
