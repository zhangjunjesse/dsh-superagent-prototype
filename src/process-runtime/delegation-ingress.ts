/** Durable machine ingress. It never creates a human UserTurn or writes a Ticket directly. */
import { Engine, key, latestAssignment, waitsForPerson, type Assignment, type DelegationAuthority, type Mandate, type Trigger, type Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import { z } from 'zod'
import { family, record } from '../kv.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { DelegationRequestSchema, type DelegationEnvelope, type DelegationRequest, type DelegationSnapshot, type DelegationLink } from './delegation-contract.ts'
import { WorkerToolSchema } from './worker-capabilities.ts'
import { DelegationTaskConstraintSchema, mergeDelegationSourceInputs } from '../sources/delegation-context.ts'
import { MAX_PREPARATION_ATTEMPTS, PREPARATION_WINDOW_MS, PROCESS_CLOSE_TIMEOUT_MS, PROCESS_RUN_TIMEOUT_MS,
  preparationInvocation, preparationText, PreparationDeadlineSchema, sameInvocation, type PreparationCall, type PreparationInvocation } from './delegation-preparation.ts'
import { hasAutoRepairGrant, researchReceipts } from './research-receipt.ts'
import type { ProcessRunResult } from './runtime.ts'

interface Command { request: DelegationRequest; hash: string; at: string; trigger?: Trigger }
interface PreparationAttempt {
  number: number; deadlineAt: number; bindingHash: string; retryAt?: number
  saved?: { summaryHash: string; call?: PreparationCall }
}
interface Incoming {
  source: string; request: DelegationRequest; phase: 'queued' | 'preparing' | 'routed' | 'failed' | 'stopped';
  summary?: string; prepared?: boolean; preparation?: PreparationAttempt; error?: string; commands: Record<string, Command>;
}
const incoming = family<Incoming, [string]>('process-delegation:in:')
const commandIndex = family<string, [string]>('process-delegation:trigger:')
/** Current host-verified tool intersection for one configured direct parent. */
export interface DelegationLimit { sourceInstanceId: string; tools: string[] }
const CapabilityLimitsSchema = z.array(z.object({ sourceInstanceId: z.string().min(1).max(200), tools: z.array(WorkerToolSchema) }).strict())
const capabilityLimits = record<z.infer<typeof CapabilityLimitsSchema>>('process-delegation:capability-limits')
const grantedTools = family<z.infer<typeof WorkerToolSchema>[], [string]>('process-delegation:granted-tools:')
// Only the submit carries host-owned bytes. The original source text still binds their digest on every control.
function taskMaterial(request: DelegationRequest) {
  if (!request.taskContext) return
  const { researchSource: _snapshot, ...material } = request.taskContext
  return material
}
const sameParent = (a: DelegationRequest, b: DelegationRequest) => a.delegationId === b.delegationId && a.parentTicketId === b.parentTicketId
  && a.parentAssignmentId === b.parentAssignmentId && a.parentDecisionId === b.parentDecisionId && a.targetInstanceId === b.targetInstanceId
  && fingerprint(a.tools) === fingerprint(b.tools) && fingerprint(a.path) === fingerprint(b.path)
  && fingerprint(a.lineage ?? []) === fingerprint(b.lineage ?? [])
  && fingerprint(taskMaterial(a) ?? null) === fingerprint(taskMaterial(b) ?? null)
type Config = { instanceId: string; allowedParents?: string[]; workerTools: string[] }
/** Only a receipt read may reconcile an interrupted invocation. */
export interface PreparationHost {
  prepare(id: string, text: string, invocation: PreparationInvocation): Promise<ProcessRunResult>
  settled?(id: string, invocation: PreparationInvocation): Promise<ProcessRunResult | undefined>
  cancel(sessionKey: string, requestId: string): Promise<unknown>
}
const retryFits = (start: number, deadlineAt: number) => start + PROCESS_RUN_TIMEOUT_MS + PROCESS_CLOSE_TIMEOUT_MS <= deadlineAt

/** Owns durable machine commands and task-specific preparation before core admission. */
export class InboundDelegations {
  private readonly jobs = new Map<string, Promise<void>>()
  private closing = false
  constructor(private config: Config, private store: Store, private engine: Engine,
    private callbacks: PreparationHost & { admitted?(id: string): boolean; acceptNew?(): boolean }) {}

  private related(source: string, request: DelegationRequest): boolean {
    return source !== this.config.instanceId && !!this.config.allowedParents?.includes(source)
      && request.targetInstanceId === this.config.instanceId && request.path.at(-1) === source
  }
  private permitted(source: string, request: DelegationRequest, bound?: Incoming): boolean {
    return this.related(source, request) && request.tools.length > 0 && (bound ? bound.source === source && sameParent(bound.request, request)
        : request.tools.every(tool => this.config.workerTools.includes(tool) && this.parentTools(source)?.includes(tool) !== false))
  }
  private parentTools(source: string): readonly string[] | undefined {
    const stored = this.store.get(capabilityLimits)
    return stored && (CapabilityLimitsSchema.parse(stored).find(limit => limit.sourceInstanceId === source)?.tools ?? [])
  }
  private allowedTools(row: Incoming): z.infer<typeof WorkerToolSchema>[] {
    const saved = this.store.get(grantedTools(row.request.delegationId)), parent = this.parentTools(row.source)
    const granted = saved && z.array(WorkerToolSchema).parse(saved)
    return row.request.tools.filter(tool => this.config.workerTools.includes(tool) && (!parent || parent.includes(tool))
      && (!granted || granted.includes(tool)))
  }
  /** The private host supplies the complete current set, never a model-selected permission override. */
  validateCapabilityLimits(limits: DelegationLimit[], workerTools: readonly string[]): void {
    const parents = new Set(this.config.allowedParents ?? []), provided = new Set(limits.map(limit => limit.sourceInstanceId))
    if (provided.size !== limits.length || provided.size !== parents.size
      || limits.some(limit => !parents.has(limit.sourceInstanceId) || limit.tools.some(tool => !workerTools.includes(tool))))
      throw new Error('Worker capability configuration requires the exact configured parent relationships and their tool intersection')
  }
  /** Preserve immutable requests and mandates; only their execution grant is narrowed, including queued preparations. */
  configureCapabilityLimits(limits: DelegationLimit[], workerTools: readonly string[]): void {
    this.validateCapabilityLimits(limits, workerTools)
    for (const name of this.store.keys(incoming)) {
      const row = this.store.get(name)!, parent = limits.find(limit => limit.sourceInstanceId === row.source)?.tools ?? []
      this.store.set(grantedTools(row.request.delegationId), this.allowedTools(row).filter(tool => workerTools.includes(tool) && parent.includes(tool)))
    }
    this.store.set(capabilityLimits, CapabilityLimitsSchema.parse(limits))
  }
  /** Change current admission only; original requests, task grants and parent bindings remain immutable. */
  configureTopology(limits: DelegationLimit[]): void {
    this.validateCapabilityLimits(limits, this.config.workerTools)
    this.store.set(capabilityLimits, CapabilityLimitsSchema.parse(limits))
  }
  private authority(row: Incoming): DelegationAuthority {
    const r = row.request
    return { delegationId: r.delegationId, parentInstanceId: row.source, parentTicketId: r.parentTicketId,
      parentAssignmentId: r.parentAssignmentId, parentDecisionId: r.parentDecisionId, tools: r.tools }
  }
  listens(meta: Record<string, unknown>): boolean {
    const row = typeof meta.delegationId === 'string' && this.store.get(incoming(meta.delegationId))
    return !!row && this.permitted(row.source, row.request, row)
  }
  authorize(trigger: Trigger): DelegationAuthority | undefined {
    const id = this.store.get(commandIndex(trigger.id)), row = id && this.store.get(incoming(id))
    if (!id || !row || !this.permitted(row.source, row.request, row)) return
    const saved = row.commands[trigger.dispatch?.commandId ?? '']?.trigger
    if (saved && fingerprint(saved) === fingerprint(trigger)
      && (trigger.dispatch?.operation !== 'new' || row.phase === 'routed' && this.originalSubmit(id, row))) return this.authority(row)
  }
  revalidate(mandate: Mandate): boolean {
    if (mandate.basis.via !== 'delegation') return false
    const row = this.store.get(incoming(mandate.basis.delegation.delegationId))
    return !!row && this.permitted(row.source, row.request, row) && fingerprint(this.authority(row)) === fingerprint(mandate.basis.delegation)
  }
  toolsFor(ticket: Ticket): string[] | undefined {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') return
    const row = this.store.get(incoming(basis.delegation.delegationId))
    return row && this.revalidate(ticket.mandate) ? this.allowedTools(row).filter(tool => basis.delegation.tools.includes(tool)) : []
  }
  /** The candidate catalog uses the same verified incoming grant as the eventual Worker. */
  toolsForTrigger(trigger: Trigger): string[] | undefined {
    if (trigger.source !== 'delegation') return
    const authority = this.authorize(trigger), row = authority && this.store.get(incoming(authority.delegationId))
    return row ? this.allowedTools(row) : []
  }
  private link(row: Incoming, ticket: Ticket, assignment: Assignment): DelegationLink {
    const r = row.request, context = r.taskContext
    if (!context) throw new Error('Historical delegation has no verified original parent task context for another hop')
    return { ...this.authority(row), tools: [...r.tools], childInstanceId: this.config.instanceId, childTicketId: ticket.id,
      childAssignmentId: assignment.id, childDecisionId: ticket.decisionId,
      scope: context.scope, strength: context.strength, assignment: context.assignment }
  }
  /** Prove a retained descendant result against the exact receiving assignment that sent it. */
  resultLink(delegationId: string, assignmentId: string): DelegationLink {
    const row = this.store.get(incoming(delegationId)), ticket = row && this.ticket(row)
    const assignment = ticket?.assignments.find(item => item.id === assignmentId)
    if (!row || !ticket || !assignment) throw new Error('Artifact path has no matching original receiving assignment')
    return this.link(row, ticket, assignment)
  }
  /** Extend only this incoming ticket's durable binding; never reconstruct ancestry from model text. */
  forward(ticket: Ticket, assignment: Assignment) {
    if (ticket.mandate.basis.via !== 'delegation') return
    const row = this.store.get(incoming(ticket.mandate.basis.delegation.delegationId))
    if (!row || !this.revalidate(ticket.mandate) || this.ticket(row)?.id !== ticket.id)
      throw new Error('Delegated task no longer has its original authorized parent binding')
    if (row.request.taskContext?.researchSource) throw new Error('Research source cannot be forwarded to another organization')
    return { path: [...row.request.path, this.config.instanceId], lineage: [...row.request.lineage ?? [], this.link(row, ticket, assignment)],
      source: row.request.taskContext!.source, sourceInputs: row.request.taskContext?.sourceInputs ?? [], handoff: row.request.taskContext?.handoff ?? [] }
  }
  /** Read evidence only from the exact authenticated stored command that Core admitted to this ticket. */
  sourceInput(ticket: Ticket, trigger: Trigger) {
    const authority = this.authorize(trigger), basis = ticket.mandate.basis
    if (!authority || basis.via !== 'delegation' || fingerprint(authority) !== fingerprint(basis.delegation)) return
    const row = this.store.get(incoming(authority.delegationId))
    if (!row || this.ticket(row)?.id !== ticket.id) return
    return row.commands[trigger.dispatch!.commandId]?.request.inputContext
  }
  /** Recheck the durable submit and current grant at launch, including after recovery. */
  researchSource(ticket: Ticket) {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') return
    const id = basis.delegation.delegationId, row = this.store.get(incoming(id))
    if (!row?.request.taskContext?.researchSource) return
    if (!this.originalSubmit(id, row) || !this.revalidate(ticket.mandate) || this.ticket(row)?.id !== ticket.id
      || !this.allowedTools(row).includes('read')) throw new Error('Research source authorization is no longer current')
    return DelegationRequestSchema.parse(row.request).taskContext?.researchSource
  }
  researchVerificationAuthorized(ticket: Ticket): boolean {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') return false
    const original = this.store.get(incoming(basis.delegation.delegationId))?.request.taskContext?.source.origin?.originalMessage
    const markers = original?.split(/\r?\n/).filter(line => line.startsWith('[RSI-VERIFY/'))
    return markers?.length === 1 && markers[0] === '[RSI-VERIFY/metrics-v1]'
  }
  researchAutoRepairAuthorized(ticket: Ticket): boolean {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') return false
    const source = this.store.get(incoming(basis.delegation.delegationId))?.request.taskContext?.source
    return !!source && source.text === source.origin?.originalMessage && hasAutoRepairGrant(source.text)
  }
  researchDraftAuthorized(ticket: Ticket): boolean {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') return false
    const source = this.store.get(incoming(basis.delegation.delegationId))?.request.taskContext?.source
    if (!source || source.text !== source.origin?.originalMessage || !this.researchVerificationAuthorized(ticket)) return false
    const markers = source.text.split(/\r?\n/).filter(line => line.startsWith('[RSI-DRAFT/'))
    return markers.length === 1 && markers[0] === '[RSI-DRAFT/metrics-v1]'
  }
  /** Version grants are inherited only from this ticket's verified original machine binding. */
  handoff(ticket: Ticket) {
    if (ticket.mandate.basis.via !== 'delegation') return []
    const row = this.store.get(incoming(ticket.mandate.basis.delegation.delegationId))
    if (!row || !this.revalidate(ticket.mandate) || this.ticket(row)?.id !== ticket.id) throw new Error('Handoff has no original authorized parent binding')
    return row.request.taskContext?.handoff ?? []
  }
  private ticket(row: Incoming): Ticket | undefined {
    const command = row.commands[row.request.commandId], trigger = command?.trigger
    const receipt = trigger && this.engine.commandReceipt(trigger.id)?.consumption
    return receipt?.outcome === 'applied' && receipt.ticketId ? this.store.tickets.get(receipt.ticketId) : undefined
  }
  private snapshot(row: Incoming): DelegationSnapshot {
    const ticket = this.ticket(row), assignment = ticket && latestAssignment(ticket), report = assignment?.report
    const receipts: DelegationSnapshot['receipts'] = {}
    for (const [id, command] of Object.entries(row.commands)) receipts[id] = command.trigger
      ? this.engine.commandReceipt(command.trigger.id)?.consumption?.outcome ?? 'pending'
      : row.phase === 'stopped' ? (command.request.operation === 'stop' ? 'applied' : 'ignored') : row.phase === 'failed' ? 'unavailable' : 'pending'
    const rejected = receipts[row.request.commandId] && !['pending', 'applied'].includes(receipts[row.request.commandId]!)
    const unanswered = ticket?.attention && !ticket.attention.answeredBy ? ticket.attention : undefined
    const hasUndeliveredControl = !!ticket && ticket.undelivered.some(id => {
      const item = ticket.inputs.find(input => input.id === id)
      return item?.kind === 'trigger' && (item.human || item.delegated) && !item.context
    })
    const stalledReport = ticket && report && (report.state === 'blocked' || report.state === 'failed')
      && waitsForPerson(ticket) && !hasUndeliveredControl ? report : undefined
    const status = row.phase === 'stopped' || ticket?.ended?.outcome === 'stopped' ? 'stopped'
      : ticket?.ended?.outcome === 'completed' ? 'completed'
      : row.phase === 'failed' || rejected || stalledReport?.state === 'failed' ? 'failed'
      : stalledReport?.state === 'blocked' || unanswered ? 'blocked' : ticket ? 'running' : 'pending'
    const summary = status === 'running' && report && (report.state === 'blocked' || report.state === 'failed')
      ? row.error
      : report?.summary ?? row.error
    const researchVerification = status === 'completed' && row.request.taskContext?.researchSource && assignment
      ? this.store.get(researchReceipts(assignment.id)) : undefined
    return { ...(researchVerification ? { researchVerification } : {}), delegationId: row.request.delegationId, parentTicketId: row.request.parentTicketId,
      parentAssignmentId: row.request.parentAssignmentId, childInstanceId: this.config.instanceId, status, receipts,
      ...(ticket ? { ticketId: ticket.id, assignmentId: assignment?.id } : {}),
      ...(ticket && assignment && row.request.taskContext ? { lineage: [this.link(row, ticket, assignment)] } : {}),
      ...(summary ? { summary } : {}),
      ...(unanswered ? { question: { id: unanswered.id, text: unanswered.question } } : {}) }
  }
  async receive(envelope: DelegationEnvelope): Promise<DelegationSnapshot> {
    const request = DelegationRequestSchema.parse(envelope.request), source = envelope.sourceInstanceId
    if (!this.related(source, request)) throw new Error('Delegation relationship, path or tools are not allowed')
    let row = this.store.get(incoming(request.delegationId))
    if (row && (row.source !== source || !sameParent(row.request, request))) throw new Error('Delegation identity or permission conflict')
    if (!this.permitted(source, request, row)) throw new Error('Delegation relationship, path or tools are not allowed')
    if (request.operation === 'query') return row ? this.snapshot(row) : { delegationId: request.delegationId,
      parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId, childInstanceId: this.config.instanceId, status: 'missing', receipts: {} }
    const hash = fingerprint(request), old = row?.commands[request.commandId]
    if (old) { if (old.hash !== hash) throw new Error('Command identity was reused with different content'); return this.snapshot(row!) }
    if (!request.text?.trim()) throw new Error('A delegation command requires text')
    if (!row) {
      if (request.operation !== 'submit' && request.operation !== 'stop') throw new Error('Unknown delegation; no control target exists')
      // Validate at the actual first durable admission. Replayed commands and
      // bound lifecycle controls above retain their original semantics.
      if (request.operation === 'submit' && (this.closing || this.callbacks.acceptNew?.() === false)) throw new Error('Child organization is not ready to admit new delegations')
      // An authenticated stop also fences a submit whose acknowledgement was lost or that is still in transit.
      // Persist it through the normal stopped path below before acknowledging; it never admits task work.
      row = { source, request, phase: 'queued', commands: {} }
    } else if (request.operation === 'submit') throw new Error('Delegation already has its original submit command')
    const command: Command = { request, hash, at: new Date().toISOString() }
    if (request.operation === 'submit') {
      this.store.atomic(() => {
        this.store.set(grantedTools(request.delegationId), this.allowedTools(row!))
        row!.commands[request.commandId] = command; this.store.set(incoming(request.delegationId), row!)
      })
    } else {
      const ticket = this.ticket(row)
      if (request.operation === 'stop' && !ticket) {
        // Settle a queued candidate before setting the tombstone; a late brain result cannot create a new one.
        const original = row.commands[row.request.commandId]?.trigger
        if (original && !this.engine.commandReceipt(original.id)?.consumption) this.engine.cancelAssessment(original.id, 'Parent stopped this delegation before execution')
        row.phase = 'stopped'; row.commands[request.commandId] = command
        this.store.set(incoming(request.delegationId), row)
        const { sessionKey, requestId } = preparationInvocation(request.delegationId, row.preparation?.number ?? 1)
        await this.callbacks.cancel(sessionKey, requestId)
      } else {
        if (!ticket) throw new Error('Delegation is awaiting admission; retry this same control command after querying')
        if (request.operation === 'answer' && !request.questionId) throw new Error('Answer requires the current child question identity')
        this.submit(row, command, ticket)
      }
    }
    return this.snapshot(this.store.get(incoming(request.delegationId))!)
  }
  /** Execute an authenticated fixed parent stop through the original Engine's guarded command consumption. */
  async receiveLifecycle(envelope: DelegationEnvelope): Promise<DelegationSnapshot> {
    const request = DelegationRequestSchema.parse(envelope.request)
    if (!['query', 'stop'].includes(request.operation)) throw new Error('Lifecycle delegation permits query and stop only')
    if (!this.related(envelope.sourceInstanceId, request)) {
      const row = this.store.get(incoming(request.delegationId))
      if (!row || row.source !== envelope.sourceInstanceId || !sameParent(row.request, request)
        || request.targetInstanceId !== this.config.instanceId || request.path.at(-1) !== envelope.sourceInstanceId)
        throw new Error('Historical delegation does not match the original parent binding')
      const historical = this.snapshot(row)
      if (!['completed', 'stopped'].includes(historical.status)) throw new Error('Historical lifecycle controls require an ended original task')
      return historical
    }
    const snapshot = await this.receive({ ...envelope, request })
    if (request.operation !== 'stop') return snapshot
    const row = this.store.get(incoming(request.delegationId))!, command = row.commands[request.commandId]
    const trigger = command?.trigger
    if (trigger && !this.engine.commandReceipt(trigger.id)?.consumption) {
      try { this.engine.decide(trigger.id, { kind: 'stop', ticketId: trigger.dispatch!.targetTicketId!, reason: 'Owning parent organization stopped.' }) }
      catch (error) {
        if (this.engine.commandReceipt(trigger.id)?.consumption?.outcome !== 'ignored') throw error
      }
    }
    return this.snapshot(this.store.get(incoming(request.delegationId))!)
  }
  private submit(row: Incoming, command: Command, ticket?: Ticket): void {
    const r = command.request, id = key('delegation', row.source, r.delegationId, r.commandId)
    const sourceInputs = mergeDelegationSourceInputs(row.request.taskContext?.sourceInputs ?? [], r.inputContext ? [r.inputContext] : [])
    const trigger: Trigger = { id, source: 'delegation', threads: [{ source: 'delegation', id }],
      actor: { source: 'delegation', id: row.source }, human: false, addressed: 'direct', at: command.at, text: r.text!,
      meta: { delegationId: r.delegationId, summary: row.summary ?? r.text,
        ...(row.request.lineage?.length ? { delegationConstraints: row.request.lineage.map(link => DelegationTaskConstraintSchema.parse(link)) } : {}),
        ...(row.request.taskContext ? { taskContext: { ...taskMaterial(row.request), ...(sourceInputs.length ? { sourceInputs } : {}) } } : {}) },
      dispatch: { commandId: r.commandId, payloadHash: command.hash, operation: r.operation === 'submit' ? 'new' : r.operation as 'append' | 'answer' | 'stop',
        expectedInitialRecipients: [], ...(ticket ? { targetTicketId: ticket.id, controlPrecondition: { mandateDecisionId: ticket.decisionId } } : {}),
        ...(r.questionId ? { attentionId: r.questionId } : {}) } }
    this.store.atomic(() => {
      command.trigger = trigger; row.commands[r.commandId] = command; row.phase = 'routed'
      this.store.set(incoming(r.delegationId), row); this.store.set(commandIndex(id), r.delegationId)
      this.engine.receive(trigger)
    })
  }
  private originalSubmit(id: string, row: Incoming): Command | undefined {
    const r = row.request, command = row.commands[r.commandId]
    if (r.delegationId !== id || r.operation !== 'submit' || !command || !this.related(row.source, r)
      || command.hash !== fingerprint(r) || command.hash !== fingerprint(command.request)
      || row.preparation && row.preparation.bindingHash !== fingerprint([row.source, command.hash])
      || Object.values(row.commands).some(saved => saved.request.operation === 'stop') || !this.allowedTools(row).length) return
    return command
  }
  private activePreparation(id: string, invocation: PreparationInvocation) {
    const row = this.store.get(incoming(id)), attempt = row?.preparation
    if (!this.closing && row?.phase === 'preparing' && !row.prepared && attempt && attempt.retryAt === undefined
      && sameInvocation(preparationInvocation(id, attempt.number), invocation) && this.originalSubmit(id, row)) return { row, attempt }
  }
  /** The original deadline is available only while this exact preparation and its parent grant are still current. */
  preparationReceiptDeadline(id: string, invocation: PreparationInvocation): number | undefined {
    return this.activePreparation(id, invocation)?.attempt.deadlineAt
  }
  prepare(id: string, summary: string, invocation: PreparationInvocation, call?: PreparationCall): void {
    const active = this.activePreparation(id, invocation)
    if (!active) throw new Error('Delegation preparation is no longer active or authorized')
    const { row, attempt } = active
    attempt.saved = { summaryHash: fingerprint(summary), ...(call && { call }) }
    row.summary = summary; this.store.set(incoming(id), row)
  }
  preparationContext(id: string, invocation: PreparationInvocation) {
    const row = this.activePreparation(id, invocation)?.row
    if (!row) throw new Error('Delegation preparation is no longer authorized')
    if (!row.request.taskContext) throw new Error('This historical delegation has no original parent task material')
    return { ...taskMaterial(row.request)!, ancestors: row.request.lineage ?? [] }
  }
  private fail(id: string, row: Incoming, error: string) {
    this.store.set(incoming(id), { ...row, phase: 'failed', error })
  }
  private admitPrepared(id: string) {
    if (this.closing) return
    this.store.atomic(() => {
      const row = this.store.get(incoming(id))
      if (row?.phase !== 'preparing' || !row.prepared) return
      const command = this.originalSubmit(id, row)
      if (!command || command.trigger || !row.summary?.trim()
        || row.preparation && row.preparation.saved?.summaryHash !== fingerprint(row.summary))
        return this.fail(id, row, 'The original preparation, parent binding or task permission is no longer valid')
      if (this.callbacks.admitted?.(id) !== false) this.submit(row, command)
    })
  }
  private finishAttempt(id: string, number: number, result: ProcessRunResult) {
    const row = this.store.get(incoming(id)), attempt = row?.preparation
    if (this.closing || row?.phase !== 'preparing' || row.prepared || !attempt || attempt.number !== number || attempt.retryAt !== undefined) return
    if (!this.originalSubmit(id, row)) return this.fail(id, row, 'The original parent binding or task permission is no longer valid')
    const saved = attempt.saved, hasSummary = !!row.summary && saved?.summaryHash === fingerprint(row.summary)
    const parsed = result.status === 'failed' && PreparationDeadlineSchema.safeParse(result.preparationDeadline)
    const proof = parsed && parsed.success && sameInvocation(preparationInvocation(id, number), parsed.data) ? parsed.data : undefined
    if (hasSummary && (result.status === 'complete' || proof?.kind === 'prepared' && proof.summary === row.summary
      && saved?.call?.sessionId === proof.sessionId && saved.call.turn === proof.turn && saved.call.callId === proof.callId)) {
      row.prepared = true; this.store.set(incoming(id), row)
      return true
    }
    if (proof?.kind === 'empty' && !saved && row.summary === undefined) {
      const retryAt = Date.now() + number * 1000
      if (number < MAX_PREPARATION_ATTEMPTS && retryFits(retryAt, attempt.deadlineAt)) {
        attempt.retryAt = retryAt; this.store.set(incoming(id), row)
        return
      }
      return this.fail(id, row, 'Delegation preparation timed out without a saved summary; its retry limit was reached')
    }
    this.fail(id, row, result.error ?? 'Child brain did not prepare the delegated task')
  }
  private async runAttempt(id: string, number: number, request: DelegationRequest) {
    let result: ProcessRunResult
    try { result = await this.callbacks.prepare(id, preparationText(request), preparationInvocation(id, number)) }
    catch (error) { result = { status: 'failed', text: '', error: String(error) } }
    if (this.finishAttempt(id, number, result)) this.admitPrepared(id)
  }
  private track(id: string, number: number, start: () => Promise<void>) {
    const job = Promise.withResolvers<void>()
    this.jobs.set(id, job.promise)
    const run = async () => {
      try { await start() }
      catch (error) {
        const current = this.store.get(incoming(id))
        if (!this.closing && current?.phase === 'preparing' && current.preparation?.number === number) this.fail(id, current, String(error))
      } finally { if (this.jobs.get(id) === job.promise) this.jobs.delete(id) }
    }
    void run().then(job.resolve, job.reject)
  }
  tick(): void {
    if (this.closing) return
    for (const name of this.store.keys(incoming)) {
      const row = this.store.get(name)!, id = name.slice(incoming.prefix.length)
      if (row.phase !== 'queued' && row.phase !== 'preparing' || this.jobs.has(id)) continue
      if (row.prepared) { this.admitPrepared(id); continue }
      const previous = row.preparation, now = Date.now()
      if (row.phase === 'preparing' && previous?.retryAt === undefined) continue
      const command = this.originalSubmit(id, row)
      if (!command || command.trigger || row.summary !== undefined || previous?.saved) {
        this.fail(id, row, 'The original submission or its preparation is no longer authorized'); continue
      }
      if (previous && (previous.number >= MAX_PREPARATION_ATTEMPTS || !retryFits(now, previous.deadlineAt))) {
        this.fail(id, row, 'Delegation preparation retry deadline or attempt limit reached'); continue
      }
      if (previous?.retryAt !== undefined && now < previous.retryAt || this.callbacks.admitted?.(id) === false) continue
      const number = (previous?.number ?? 0) + 1
      row.phase = 'preparing'; row.preparation = { number, deadlineAt: previous?.deadlineAt ?? now + PREPARATION_WINDOW_MS,
        bindingHash: fingerprint([row.source, command.hash]) }
      this.store.set(name, row)
      this.track(id, number, () => this.runAttempt(id, number, row.request))
    }
  }
  recover(): PreparationInvocation[] {
    const pending: PreparationInvocation[] = []
    const interrupted = 'Interrupted child preparation has an unknown outcome; it was not replayed.'
    for (const name of this.store.keys(incoming)) {
      const row = this.store.get(name)!, attempt = row.preparation, id = name.slice(incoming.prefix.length)
      if (row.phase !== 'preparing' || row.prepared || attempt?.retryAt !== undefined) continue
      if (!attempt || !this.callbacks.settled || !this.originalSubmit(id, row)) { this.fail(id, row, interrupted); continue }
      const invocation = preparationInvocation(id, attempt.number)
      pending.push(invocation)
      const read = this.callbacks.settled
      this.track(id, attempt.number, async () => {
        const result = await read(id, invocation)
        this.finishAttempt(id, attempt.number, result ?? { status: 'failed', text: '', error: interrupted })
      })
    }
    return pending
  }
  list(): DelegationSnapshot[] { return this.store.keys(incoming).map(name => this.snapshot(this.store.get(name)!)) }
  /** Exact persisted preparation/admission state; queries do not start or replay work. */
  activity() {
    return this.store.keys(incoming).map(name => {
      const row = this.store.get(name)!
      return { id: row.request.delegationId, phase: row.phase, status: this.snapshot(row).status, title: row.request.text ?? '', ticketId: this.ticket(row)?.id,
        triggerId: row.commands[row.request.commandId]?.trigger?.id }
    })
  }
  /** Stop only the confirmed incoming identities, through the same authenticated parent stop path. */
  async stop(ids: readonly string[], operationId: string): Promise<void> {
    for (const id of ids) {
      const row = this.store.get(incoming(id))
      if (!row || row.phase === 'stopped' || row.phase === 'failed') continue
      await this.receive({ sourceInstanceId: row.source, request: { ...row.request, taskContext: taskMaterial(row.request), operation: 'stop',
        commandId: key(id, 'capability-stop', operationId), text: 'Stopped to apply the confirmed Worker capability change.' } })
    }
  }
  /** Wait for only this fixed delegation's preparation turn to settle after cancellation. */
  async idle(id: string): Promise<void> { await this.jobs.get(id) }
  async close(keepReceipt?: (invocation: PreparationInvocation) => boolean): Promise<void> {
    if (!this.closing) {
      this.closing = true
      for (const id of this.jobs.keys()) {
        const row = this.store.get(incoming(id)), attempt = row?.preparation
        if (row?.phase !== 'preparing' || row.prepared || !attempt || attempt.retryAt !== undefined) continue
        if (this.originalSubmit(id, row) && keepReceipt?.(preparationInvocation(id, attempt.number))) continue
        this.fail(id, row, 'Organization stopped during the original delegation preparation')
      }
    }
    await Promise.allSettled([...this.jobs.values()])
  }
}
