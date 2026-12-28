/** Bounded transport/reconciliation steps. All recovery work is selected from durable state. */
import { failureStatus, latestAssignment, recoveryPending, reportReference, type ConsumptionReceipt, type Ticket } from '../core/index.ts'
import { fingerprint, GatewayFault, type Command, type GatewayEvent, type SuperagentBackend, type WorkLink } from './contracts.ts'
import type { GatewayLedger } from './ledger.ts'

export type VerificationProjection = (ticketId: string, workRef: string, reportRef?: string) =>
  Pick<GatewayEvent, 'materialMode' | 'verification' | 'verifications' | 'manualReview' | 'officialReport'> & { deferResult?: boolean }
export type WorkerStopNotice = { operationId: string; ticketId: string; decisionId: string; phase: 'pending' | 'settled' }
type StopFence = { notice: WorkerStopNotice; pendingAck?: boolean; sending?: Promise<void>; retryAt?: number }

/** Runs one bounded page at a time; the host lifecycle owns its timer and shutdown. */
export class GatewayPump {
  private running = false
  private storeVersion?: () => string | undefined
  private sweep?: { revision: string; next: number }
  private idle?: { revision: string; command: number; draft: number }
  /** Only a backend whose complete projection is covered by this store may opt in.
   * Unversioned adapters retain the original unconditional reconciliation. */
  observeStore(version: () => string | undefined): void {
    this.storeVersion = version
    this.idle = this.sweep = undefined
  }
  private revision(): string | undefined {
    const core = this.storeVersion?.()
    if (core === undefined) return
    const ledger = this.ledger.committedRevision()
    if (ledger !== undefined) return core + '/' + ledger
  }
  /** A completed sweep stays valid only until the first independent deadline. */
  idleRevision(includeDrafts = false): string | undefined {
    const idle = this.idle
    if (!idle || this.stops.size || this.running) return
    const now = this.clock()
    if (now >= idle.command || includeDrafts && now >= idle.draft) return
    if (idle.revision === this.revision()) return idle.revision
  }
  private readonly stops = new Map<string, StopFence>()
  constructor(private readonly ledger: GatewayLedger, private readonly backend: SuperagentBackend,
    private readonly clock: () => number = Date.now, private readonly project?: VerificationProjection,
    private readonly notifyStop?: (input: WorkerStopNotice) => Promise<void>) {
    const ids = notifyStop ? ledger.trackWorkerStops() : ledger.outstandingWorkerStops()
    for (const id of ids) this.stops.set(id, { notice: ledger.workerStop(id)! })
  }
  workerStopPending(ticketId: string, decisionId: string): boolean {
    for (const { notice } of this.stops.values()) if (notice.ticketId === ticketId && notice.decisionId === decisionId) return true
    return false
  }
  get delayedStopCount(): number {
    let count = 0
    for (const fence of this.stops.values()) if (fence.retryAt !== undefined) count++
    return count
  }
  /** Reassert pending stops even while a previous transport lease is still in force. */
  async recoverWorkerStops(): Promise<void> {
    // Restored entries already block the affected tickets. A lost host reply
    // must not make unrelated tickets in the same organization unavailable.
    await Promise.all([...this.stops].map(([id, fence]) => this.finishStop(id, fence)))
  }
  /** Submit and polling share the same acknowledgement. Only a final host ACK removes the durable intent. */
  async fenceStop(id: string): Promise<void> {
    const notice = this.ledger.workerStop(id)
    if (!notice) return
    if (!this.notifyStop) throw new Error('Host cannot acknowledge a persisted worker stop')
    const fence: StopFence = this.stops.get(id) ?? { notice }
    if (fence.sending) return fence.sending
    if (notice.phase === 'pending' && fence.pendingAck) return
    fence.notice = notice
    this.stops.set(id, fence)
    fence.sending = this.notifyStop({ ...notice }).then(() => {
      fence.retryAt = undefined
      if (notice.phase === 'pending') fence.pendingAck = true
      else {
        this.ledger.acknowledgeWorkerStop(id)
        this.stops.delete(id)
      }
    }).finally(() => { fence.sending = undefined })
    return fence.sending
  }
  private async finishStop(id: string, fence: StopFence): Promise<void> {
    try { await this.fenceStop(id) }
    catch { fence.retryAt = this.clock() + 2000 }
  }
  async tick(held?: () => boolean): Promise<void> {
    if (this.running || held?.() || this.idleRevision() !== undefined || !this.backend.available()) return
    this.idle = undefined
    this.running = true
    try {
      for (const [id, fence] of this.stops) {
        if (fence.retryAt !== undefined && this.clock() >= fence.retryAt) await this.finishStop(id, fence)
        if (held?.()) return
      }
      for (const record of this.ledger.claim(this.clock())) {
        const command = record.command
        if (command.operation === 'stop' && !this.stops.get(command.id)?.pendingAck) {
          const stop = this.stops.get(command.id)
          // Recovery and the retry loop above own delayed notices, even if transport is also due.
          if (stop?.retryAt !== undefined) {
            this.ledger.failed(command.id, this.clock(), 'Waiting for the stop acknowledgement from the host')
            continue
          }
          try { await this.fenceStop(command.id) }
          catch {
            if (held?.()) return
            // The host may already be holding this operation. A lost ACK is never a command refusal.
            const pending = this.stops.get(command.id)
            if (pending) pending.retryAt = this.clock() + 2000
            this.ledger.failed(command.id, this.clock(), 'Waiting for the stop acknowledgement from the host')
            continue
          }
          if (held?.()) return
        }
        try {
          let receipt = this.backend.receipt(command.triggerId)
          if (receipt.state === 'missing') {
            await this.backend.submit(command)
            // A hold can start during IPC. Leave the lease to expire and
            // reconcile the durable receipt after release, without replay.
            if (held?.()) return
            receipt = this.backend.receipt(command.triggerId)
          }
          if (receipt.consumption) {
            this.settle(command,receipt.consumption)
          } else if (receipt.state === 'pending') this.ledger.pending(command.id,this.clock())
          else throw new Error('Backend did not durably record the command')
        } catch (error) {
          if (held?.()) return
          if (error instanceof GatewayFault) {
            // Even an apparent permanent error can follow a committed request; historical truth wins when it matches.
            const observed = this.backend.receipt(command.triggerId), receipt = observed.consumption
            if (receipt && receipt.commandId === command.id && receipt.payloadHash === command.hash) this.settle(command,receipt)
            else if (command.operation === 'stop' && observed.state !== 'missing') this.ledger.pending(command.id, this.clock())
            else this.ledger.reject(command.id,error.message,{ id:`transport:${command.id}`,semanticKey:`transport:${command.id}`,
              workRef:command.workRef,conversationId:command.origin.conversationId,kind:'failure',text:`${command.workRef}：${error.message}`,
              at:new Date(this.clock()).toISOString(),actionable:true,receiptRef:`transport:${command.id}` })
          } else this.ledger.failed(command.id,this.clock(), error instanceof Error ? error.message : String(error))
        }
        const fence = this.stops.get(command.id)
        if (fence) {
          const current = this.ledger.command(command.id)
          if (current?.consumption || current?.transport === 'rejected') await this.finishStop(command.id, fence)
          if (held?.()) return
        }
      }
      // Start after command IPC. A mutation during a page or between pages
      // requires another complete sweep, including any prefix before restart.
      const revision = this.revision()
      const { page, offset, next } = this.ledger.reconcileWindow()
      let contiguous = offset === 0 || this.sweep?.next === offset && this.sweep.revision === revision
      this.sweep = undefined
      for (const work of page) {
        if (!work.ticketId) continue
        let ticket: Ticket | undefined
        try { ticket = this.backend.ticket(work.ticketId) }
        catch {
          // Retry this work on the next sweep. Do not clear its last known question
          // or prevent other tickets on this page from publishing their results.
          contiguous = false
          continue
        }
        if (!ticket) continue
        const events = snapshotEvents(work,ticket,this.project,this.backend)
        this.ledger.atomic(() => {
          this.ledger.currentQuestion(work.workRef,events.find(event => event.kind === 'question')?.attentionId)
          for (const event of events) this.ledger.receiveSnapshot(event)
        })
      }
      if (revision !== undefined && contiguous) {
        if (next) this.sweep = { revision, next }
        else {
          const deadlines = this.ledger.nextDeadlines()
          if (revision === this.revision()) this.idle = { revision, ...deadlines }
        }
      }
    } finally { this.running = false }
  }
  private settle(command: Command, outcome: ConsumptionReceipt): void {
    const failure = outcome.outcome !== 'applied'
    this.ledger.settle(command.id,outcome, {
      id: `command:${command.id}:${outcome.outcomeRevision}`, semanticKey: `command:${command.id}:${outcome.outcomeRevision}`,
      workRef: command.workRef, conversationId: command.origin.conversationId, kind: failure ? 'failure' : 'receipt',
      text: failure ? `${command.workRef}：${outcome.outcome}。${outcome.reason ?? ''}` : `${command.workRef} 已被执行底座接收。`,
      at: outcome.at, actionable: failure, ...(failure ? { receiptRef: `command:${command.id}:${outcome.outcomeRevision}` } : {}),
    })
  }
}
export function semanticKey(workRef: string, kind: GatewayEvent['kind'], identity: string): string { return `${workRef}:${kind}:${identity}` }
export function ticketFailureStatus(ticket: Ticket, ref: string, owner?: Pick<SuperagentBackend, 'recovering'>) {
  if (!ref.startsWith('delivery:')) return failureStatus(ticket, ref, owner)
  if (!ticket.delivery || ticket.cancellation || ref !== `delivery:${fingerprint(ticket.delivery)}`) return 'obsolete'
  return recoveryPending(ticket, owner) ? 'held' : 'current'
}
/** Current actionable state compensation; does not claim to reconstruct transient historical states. */
export function snapshotEvents(work: WorkLink, ticket: Ticket, project?: VerificationProjection,
  owner?: Pick<SuperagentBackend, 'recovering'>): GatewayEvent[] {
  const events: GatewayEvent[] = []
  const add = (kind: GatewayEvent['kind'], identity: string, text: string, extra: Partial<GatewayEvent> = {}) => {
    const key = semanticKey(work.workRef,kind,identity)
    const { deferResult, ...proof } = project?.(ticket.id, work.workRef, extra.reportRef) ?? {}
    if (deferResult && (kind === 'result' || kind === 'failure' && extra.reportRef)) return
    events.push({ id: key, semanticKey: key, workRef: work.workRef, conversationId: work.conversationId,
      kind, text: proof.officialReport?.summary ?? text, at: ticket.updatedAt, actionable: true, ...extra, ...proof })
  }
  if (ticket.cancellation) {
    add('receipt', ticket.ended ? 'cancelled' : 'cancelling', ticket.ended ? '已取消' : '正在取消，等待确认', { actionable: false })
    return events
  }
  if (!ticket.ended && ticket.attention && !ticket.attention.answeredBy) add('question',ticket.attention.id,ticket.attention.question,{ attentionId: ticket.attention.id })
  const assignment = latestAssignment(ticket), report = assignment?.report
  if (assignment && report && ['ready','failed','blocked'].includes(report.state)) {
    const ref = reportReference(assignment)!
    if (report.state === 'ready') add('result',ref,report.summary,{ reportRef: ref })
    else if (ticketFailureStatus(ticket, ref, owner) === 'current') add('failure',ref,report.summary,{ reportRef: ref })
  }
  if (ticket.delivery) {
    const receiptRef = `delivery:${fingerprint(ticket.delivery)}`
    if (ticketFailureStatus(ticket, receiptRef, owner) === 'current') add('failure', receiptRef, ticket.delivery.error, { receiptRef })
  }
  return events
}
