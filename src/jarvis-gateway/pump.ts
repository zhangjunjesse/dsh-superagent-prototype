/** Bounded transport/reconciliation steps. All recovery work is selected from durable state. */
import { latestAssignment, reportReference, type ConsumptionReceipt, type Ticket } from '../core/index.ts'
import { fingerprint, GatewayFault, type Command, type GatewayEvent, type SuperagentBackend, type WorkLink } from './contracts.ts'
import type { GatewayLedger } from './ledger.ts'

export type VerificationProjection = (ticketId: string, workRef: string, reportRef?: string) => Pick<GatewayEvent, 'materialMode' | 'verification' | 'verifications'>
export type WorkerStopNotice = { operationId: string; ticketId: string; decisionId: string; phase: 'pending' | 'settled' }
type StopFence = { notice: WorkerStopNotice; pendingAck?: boolean; sending?: Promise<void>; retryAt?: number }

/** Runs one bounded page at a time; the host lifecycle owns its timer and shutdown. */
export class GatewayPump {
  private running = false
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
  async tick(): Promise<void> {
    if (this.running || !this.backend.available()) return
    this.running = true
    try {
      for (const [id, fence] of this.stops) {
        if (fence.retryAt !== undefined && this.clock() >= fence.retryAt) await this.finishStop(id, fence)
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
            // The host may already be holding this operation. A lost ACK is never a command refusal.
            const pending = this.stops.get(command.id)
            if (pending) pending.retryAt = this.clock() + 2000
            this.ledger.failed(command.id, this.clock(), 'Waiting for the stop acknowledgement from the host')
            continue
          }
        }
        try {
          let receipt = this.backend.receipt(command.triggerId)
          if (receipt.state === 'missing') { await this.backend.submit(command); receipt = this.backend.receipt(command.triggerId) }
          if (receipt.consumption) {
            this.settle(command,receipt.consumption)
          } else if (receipt.state === 'pending') this.ledger.pending(command.id,this.clock())
          else throw new Error('Backend did not durably record the command')
        } catch (error) {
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
        }
      }
      for (const work of this.ledger.reconcilePage()) {
        if (!work.ticketId) continue
        const ticket = this.backend.ticket(work.ticketId)
        if (!ticket) continue
        this.ledger.currentQuestion(work.workRef,ticket.ended || ticket.attention?.answeredBy ? undefined : ticket.attention?.id)
        for (const event of snapshotEvents(work,ticket,this.project)) this.ledger.receiveEvent(`snapshot:${event.semanticKey}`,event.semanticKey,event)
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
/** Current actionable state compensation; does not claim to reconstruct transient historical states. */
export function snapshotEvents(work: WorkLink, ticket: Ticket, project?: VerificationProjection): GatewayEvent[] {
  const events: GatewayEvent[] = []
  const add = (kind: GatewayEvent['kind'], identity: string, text: string, extra: Partial<GatewayEvent> = {}) => {
    const key = semanticKey(work.workRef,kind,identity)
    events.push({ id: key, semanticKey: key, workRef: work.workRef, conversationId: work.conversationId,
      kind, text, at: ticket.updatedAt, actionable: true, ...extra, ...project?.(ticket.id, work.workRef, extra.reportRef) })
  }
  if (ticket.cancellation) {
    add('receipt', ticket.ended ? 'cancelled' : 'cancelling', ticket.ended ? '已取消' : '正在取消，等待确认', { actionable: false })
    return events
  }
  if (!ticket.ended && ticket.attention && !ticket.attention.answeredBy) add('question',ticket.attention.id,ticket.attention.question,{ attentionId: ticket.attention.id })
  const assignment = latestAssignment(ticket), report = assignment?.report
  if (assignment && report && ['ready','failed','blocked'].includes(report.state)) {
    const ref = reportReference(assignment)!
    add(report.state === 'ready' ? 'result' : 'failure',ref,report.summary,{ reportRef: ref })
  }
  if (ticket.delivery) {
    const receiptRef = `delivery:${fingerprint(ticket.delivery)}`
    add('failure', receiptRef, ticket.delivery.error, { receiptRef })
  }
  return events
}
