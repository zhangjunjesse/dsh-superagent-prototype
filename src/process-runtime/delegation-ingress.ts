import { documentWork, delegatedWorkOf } from '../core/delegated-work.ts'
/** Durable machine ingress. It never creates a human UserTurn or writes a Ticket directly. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertNoAdmittedDelegation, commandIndex, delegationAuthority, delegationTriggerId, incoming, matchesDelegationCommand,
  taskMaterial, triggerTaskContext, verifiedDelegationSubmission } from './delegation-submission.ts'
export { delegationAuthority, verifiedDelegationSubmission } from './delegation-submission.ts'
import { artifactIdentity, type ArtifactReference } from './artifact-contract.ts'
import { isForwardedHelp, workerHelpSnapshot } from '../core/worker-help.ts'
import { dispatchAcceptance } from '../core/dispatch.ts'
import { Engine, failureStatus, key, latestAssignment, liveTicket, reportReference, reviewRecovering, type Assignment, type DelegationAuthority, type Mandate, type Trigger, type Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import type { MasterAssessor } from '../app/assessment.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { DeterministicAdmission, verifyOriginalRequirementRef, type DelegationBrief } from './deterministic-admission.ts'
import { z } from 'zod'
import { family, record } from '../kv.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { DelegationRequestSchema, type DelegationEnvelope, type DelegationRequest, type DelegationSnapshot, type DelegationLink } from './delegation-contract.ts'
import { WorkerToolSchema } from './worker-capabilities.ts'
import { DelegationTaskConstraintSchema } from '../sources/delegation-context.ts'
import { MAX_PREPARATION_ATTEMPTS, PREPARATION_WINDOW_MS, PROCESS_CLOSE_TIMEOUT_MS, PREPARATION_RUN_TIMEOUT_MS,
  continuedPreparation, preparationInvocation, preparationLaunch, preparationMessage, PreparationDeadlineSchema, sameInvocation, type PreparationCall, type PreparationInvocation } from './delegation-preparation.ts'
import { decodeHistory, historyView, inboundHistory, receiveHistory, type HistoryReader } from './delegation-history.ts'
import { hasAutoRepairGrant, researchReceipts } from './research-receipt.ts'
import type { ProcessRunResult } from './runtime.ts'
import { evaluateTaskMaterialAdmission, formatTaskMaterialBlock } from './task-materials.ts'

// Preserve durable command identities across the migration from tagged appends.
export const notePrefix = 'note:v1:'
export function acceptsNote(snapshot: DelegationSnapshot): boolean {
  return !!snapshot.ticketId && !snapshot.executionStopped && ['running', 'blocked'].includes(snapshot.status)
    && snapshot.noteProtocol === 1
}
interface Command { noteReceipt?: 'applied'; helpReceipt?: 'applied' | 'ignored'; request: DelegationRequest; hash: string; at: string; trigger?: Trigger }
interface Continuation { originId: string; previousId: string }
interface PreparationAttempt {
  continuation?: Continuation; completedNormally?: true; deterministic?: true; requirementRef?: string
  number: number; deadlineAt: number; bindingHash: string; retryAt?: number; suspendedNonce?: number; pausedAt?: number
  saved?: { summaryHash: string; call?: PreparationCall }
}
export interface Incoming {
  admissionFence?: DelegationSnapshot['admissionFence']
  source: string; request: DelegationRequest; phase: 'queued' | 'preparing' | 'routed' | 'failed' | 'stopped';
  summary?: string; prepared?: boolean; preparation?: PreparationAttempt; error?: string; commands: Record<string, Command>;
}
// Only the last launch is eligible, so simultaneous submissions and interrupted
// turns cannot attach themselves to the same prior Session, even across a restart.
const preparationHead = family<{ id: string; bindingHash: string }, [string]>('process-delegation:preparation-head:')
const preparationBinding = (source: string, hash: string, continuation?: Continuation) =>
  fingerprint(continuation ? [source, hash, continuation] : [source, hash])
const invocationFor = (id: string, attempt: PreparationAttempt) =>
  preparationInvocation(id, attempt.number, attempt.suspendedNonce ?? 0, attempt.continuation?.originId)
function preparationAuthority(row: Incoming) {
  const { parentTicketId, parentDecisionId, targetInstanceId, tools, path, lineage, taskContext } = row.request
  if (!taskContext || taskContext.researchSource) return
  const { scope, strength, source, sourceInputs, materialRequirements, materialMode } = taskContext
  const original = (value: typeof source) => ({ ...value, gatewaySummary: undefined })
  // Only the receiving assignment of the final ancestor changes on a serial
  // handoff. Ancestor instructions, user input and all grants stay fixed.
  const ancestors = lineage?.map((link, index) => index === lineage.length - 1 ? { ...link, childAssignmentId: undefined } : link)
  return fingerprint([row.source, parentTicketId, parentDecisionId, targetInstanceId, tools, path, ancestors ?? [],
    scope, strength, original(source), sourceInputs?.map(input => ({ ...input, source: original(input.source) })) ?? [], materialRequirements ?? [],
    ...(materialMode ? [materialMode] : []), ...(row.request.acceptanceSpec ? [row.request.acceptanceSpec] : []),
    ...(row.request.delegatedWork ? [row.request.delegatedWork] : [])])
}
/** Current host-verified tool intersection for one configured direct parent. */
export interface DelegationLimit { sourceInstanceId: string; tools: string[] }
const CapabilityLimitsSchema = z.array(z.object({ sourceInstanceId: z.string().min(1).max(200), tools: z.array(WorkerToolSchema) }).strict())
const capabilityLimits = record<z.infer<typeof CapabilityLimitsSchema>>('process-delegation:capability-limits')
const grantedTools = family<z.infer<typeof WorkerToolSchema>[], [string]>('process-delegation:granted-tools:')
export const sameDelegationParent = (a: DelegationRequest, b: DelegationRequest) => a.delegationId === b.delegationId && a.parentTicketId === b.parentTicketId
  && a.parentAssignmentId === b.parentAssignmentId && a.parentDecisionId === b.parentDecisionId && a.targetInstanceId === b.targetInstanceId
  && fingerprint(a.tools) === fingerprint(b.tools) && fingerprint(a.path) === fingerprint(b.path)
  && fingerprint(a.lineage ?? []) === fingerprint(b.lineage ?? [])
  && fingerprint(a.delegatedWork ?? null) === fingerprint(b.delegatedWork ?? null)
  && fingerprint(a.acceptanceSpec ?? null) === fingerprint(b.acceptanceSpec ?? null)
  && fingerprint(taskMaterial(a) ?? null) === fingerprint(taskMaterial(b) ?? null)
type Config = { instanceId: string; allowedParents?: string[]; workerTools: string[]; stateDir?: string; deterministicPreparation?: boolean
  delegationTargets?: readonly unknown[] }
/** Only a receipt read may reconcile an interrupted invocation. */
export interface PreparationHost {
  historyIndex?: HistoryReader
  prepare(id: string, text: string, invocation: PreparationInvocation): Promise<ProcessRunResult>
  settled?(id: string, invocation: PreparationInvocation): Promise<ProcessRunResult | undefined>
  cancel(sessionKey: string, requestId: string): Promise<unknown>
}
const retryFits = (start: number, deadlineAt: number) => start + PREPARATION_RUN_TIMEOUT_MS + PROCESS_CLOSE_TIMEOUT_MS <= deadlineAt

/** Sample before scanning. Never reuse a transaction snapshot, which could be rolled back.
 * total_changes sees this connection's writes and data_version sees commits from other connections. */
export function delegationScanVersion(store: Store): string | undefined {
  return store.committedVersions()?.revision
}

/** Owns durable machine commands and task-specific preparation before core admission. */
export class InboundDelegations {
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly admissions = new Map<string, Promise<void>>()
  private readonly deterministicAdmission: DeterministicAdmission
  private assessor?: MasterAssessor
  private closing = false
  private idleVersion?: string
  // One decoded SQLite row, never an authorization, receipt or file proof.
  private handoffRow?: { id: string; revision: string; row: Incoming }
  private readonly queryRows = new Map<string, { version: symbol; row: Incoming }>()
  constructor(private config: Config, private store: Store, private engine: Engine,
    private callbacks: PreparationHost & { admitted?(id: string): boolean; acceptNew?(): boolean; recovering?(ticket: Ticket): boolean }) {
    this.deterministicAdmission = new DeterministicAdmission(config, store, engine, trigger => {
      const binding = this.authorize(trigger)
      if (!binding) return 'unauthorized'
      if (this.closing || callbacks.admitted?.(binding.delegationId) === false) return
      const row = store.get(incoming(binding.delegationId))
      if (!row || row.phase !== 'routed' || !row.prepared || !row.preparation?.deterministic
        || row.preparation.requirementRef !== trigger.meta.requirementRef || this.blockedMaterials(row.request)) return
      return this.directBrief(row)
    })
  }
  /** The capability owner installs the same assessor and source registry used for ordinary work. */
  bindAssessor(assessor: MasterAssessor, sources: SourceRegistry): void {
    this.assessor = assessor
    this.deterministicAdmission.sources = sources
    assessor.bindDeterministicAdmission(this.deterministicAdmission)
  }
  pendingAdmissionJobs(): string[] { return [...new Set([...this.jobs.keys(), ...this.admissions.keys()])] }
  private directBrief(row: Incoming): DelegationBrief | undefined {
    if (!this.deterministicAdmission.isInternalLeaf() || this.config.deterministicPreparation === false
      || this.config.stateDir && existsSync(join(this.config.stateDir, '.disable-deterministic-preparation'))) return
    const { request, preparation } = row, { delegationId, taskContext } = request
    const command = this.originalSubmit(delegationId, row)
    if (!command || !taskContext || preparation?.continuation || this.allowedTools(row).length !== request.tools.length) return
    // Only a parent-bound index can authorize views. An unindexed structured suffix may
    // still contain earlier work, so send it through preparation without decoding it here.
    const sources = [taskContext.source, ...taskContext.sourceInputs?.map(input => input.source) ?? []]
    if (this.store.get(inboundHistory(delegationId)) || sources.some(({ userContext }) =>
      userContext?.requirements?.rework || userContext?.requirementsBatch?.some(item => item.rework))) return
    const pinned = request.acceptanceSpec && '\n\n' + JSON.stringify({ acceptanceSpec: request.acceptanceSpec })
    if ([taskContext, ...request.lineage ?? []].some(({ assignment }) =>
      (pinned && assignment.endsWith(pinned) ? assignment.slice(0, -pinned.length) : assignment).includes('\n\n{'))) return
    // This path reads and verifies the entire persisted command, including every ancestor
    // and subsequent input. The inline limit only governs what fits in a model preparation turn.
    return verifyOriginalRequirementRef(request, command.hash)
  }

  private related(source: string, request: DelegationRequest): boolean {
    return source !== this.config.instanceId && !!this.config.allowedParents?.includes(source)
      && request.targetInstanceId === this.config.instanceId && request.path.at(-1) === source
  }
  private permitted(source: string, request: DelegationRequest, bound?: Incoming): boolean {
    // When checking the stored request itself there is only one object. External
    // commands still have to match the complete original parent and material.
    return this.related(source, request) && request.tools.length > 0 && (bound ? bound.source === source
        && (bound.request === request || sameDelegationParent(bound.request, request))
        : request.tools.every(tool => this.config.workerTools.includes(tool) && this.parentTools(source)?.includes(tool) !== false))
  }
  /** Compare the full incoming contract once per command, including on a decoded-row hit. */
  private checkPermission(source: string, request: DelegationRequest, row?: Incoming) {
    if (this.permitted(source, request, row)) return
    if (row && (row.source !== source || !sameDelegationParent(row.request, request))) throw new Error('Delegation identity or permission conflict')
    throw new Error('Delegation relationship, path or tools are not allowed')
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
    return delegationAuthority(row.source, row.request)
  }
  listens(meta: Record<string, unknown>): boolean {
    const row = typeof meta.delegationId === 'string' && this.store.get(incoming(meta.delegationId))
    return !!row && this.permitted(row.source, row.request, row)
  }
  authorize(trigger: Trigger): DelegationAuthority | undefined {
    const id = this.store.get(commandIndex(trigger.id))
    if (!id || trigger.meta.delegationId !== id) return
    const row = this.store.get(incoming(id))
    if (row?.request?.delegationId !== id || row.admissionFence !== undefined || !this.permitted(row.source, row.request, row)) return
    const command = row.commands?.[trigger.dispatch?.commandId ?? ''], saved = command?.trigger
    if (!saved || !trigger.dispatch || fingerprint(saved) !== fingerprint(trigger) ||
      !matchesDelegationCommand(row, command, trigger)) return
    try {
      if (trigger.dispatch.operation === 'new') {
        if (row.phase !== 'routed' || this.originalSubmit(id, row) !== command || trigger.text !== row.request.text) return
        const expected = dispatchAcceptance(undefined, row.request.acceptanceSpec).acceptanceSpec
        if (!isDeepStrictEqual(trigger.dispatch.acceptanceSpec, expected)) return
      } else {
        const ticket = this.ticket(row)
        if (!ticket || trigger.dispatch.targetTicketId !== ticket.id ||
          trigger.dispatch.controlPrecondition?.mandateDecisionId !== ticket.decisionId) return
      }
    } catch { return }
    return this.authority(row)
  }
  revalidate(mandate: Mandate): boolean {
    if (mandate.basis.via !== 'delegation') return false
    const row = this.store.get(incoming(mandate.basis.delegation.delegationId))
    return !!row && (!row.request.delegatedWork || !!this.boundSubmit(row.request.delegationId, row))
      && this.matchesAuthority(row, mandate.basis.delegation)
  }
  private matchesAuthority(row: Incoming, authority: DelegationAuthority): boolean {
    return this.permitted(row.source, row.request, row) && fingerprint(this.authority(row)) === fingerprint(authority)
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
    return { delegationId: r.delegationId, parentInstanceId: row.source, parentTicketId: r.parentTicketId,
      parentAssignmentId: r.parentAssignmentId, parentDecisionId: r.parentDecisionId,
      tools: [...r.tools], childInstanceId: this.config.instanceId, childTicketId: ticket.id,
      childAssignmentId: assignment.id, childDecisionId: ticket.decisionId,
      scope: context.scope, strength: context.strength, assignment: context.assignment }
  }
  /** Prove a retained descendant result against the exact receiving assignment that sent it. */
  resultLink(delegationId: string, assignmentId: string): DelegationLink {
    return this.projectIncoming(delegationId, row => {
      const ticket = row && this.ticket(row), assignment = ticket?.assignments.find(item => item.id === assignmentId)
      if (!row || !ticket || !assignment) throw new Error('Artifact path has no matching original receiving assignment')
      return this.link(row, ticket, assignment)
    })
  }
  /** Extend only this incoming ticket's durable binding; never reconstruct ancestry from model text. */
  forward(ticket: Ticket, assignment: Assignment) {
    if (documentWork(delegatedWorkOf(ticket))) throw new Error('文档工作不能转交其他部门执行。')
    if (ticket.mandate.basis.via !== 'delegation') return
    const row = this.store.get(incoming(ticket.mandate.basis.delegation.delegationId))
    if (!row || !this.revalidate(ticket.mandate) || this.ticket(row)?.id !== ticket.id)
      throw new Error('Delegated task no longer has its original authorized parent binding')
    if (row.request.taskContext?.researchSource) throw new Error('Research source cannot be forwarded to another organization')
    const source = row.request.taskContext?.source
    if (!source) throw new Error('Historical delegation has no verified original parent task context for another hop')
    const originInstanceId = row.request.path[0]
    const workspaceOrigin = source.kind === 'jarvis' && source.triggerId.startsWith('jarvis:') && originInstanceId
      ? { originInstanceId, originTriggerId: source.triggerId } : undefined
    if (workspaceOrigin && process.env.SUPERJARVIS_WORKSPACE_PROTOCOL === '1') {
      const submit = this.originalSubmit(row.request.delegationId, row)
      if (row.phase !== 'routed' || !submit?.trigger || submit.trigger.id !== ticket.origin.triggerId)
        throw new Error('无法核对最初交办这项任务的组织，请检查委派记录。')
    }
    const original = this.store.triggers.get(ticket.origin.triggerId)
    if (!original || !this.authorize(original) || original.dispatch?.payloadHash !== fingerprint(row.request))
      throw new Error('无法核对最初交办的要求，请检查委派记录。')
    const { acceptanceSpec } = row.request
    if (acceptanceSpec && (fingerprint(ticket.acceptanceSpec ?? null) !== fingerprint(acceptanceSpec)
      || fingerprint(assignment.acceptanceSpec ?? null) !== fingerprint(acceptanceSpec)))
      throw new Error('这次交办的验收要求已变化，请核对原始要求。')
    return { history: this.history(row), path: [...row.request.path, this.config.instanceId], lineage: [...row.request.lineage ?? [], this.link(row, ticket, assignment)],
      ...dispatchAcceptance(undefined, acceptanceSpec),
      source, workspaceOrigin, sourceInputs: row.request.taskContext?.sourceInputs ?? [], handoff: row.request.taskContext?.handoff ?? [],
      materialMode: row.request.taskContext?.materialMode,
      materialRequirements: row.request.taskContext?.materialRequirements ?? [], materialFacts: row.request.taskContext?.materialFacts ?? [] }
  }
  /** Return only the active, unmodified parent contract. Never rely on the model-facing task summary. */
  operationRequirements(ticket: Ticket) {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') return []
    const id = basis.delegation.delegationId, row = this.store.get(incoming(id))
    if (!row || row.phase !== 'routed' || !this.originalSubmit(id, row) || !this.revalidate(ticket.mandate)
      || this.ticket(row)?.id !== ticket.id || row.request.taskContext?.materialMode !== 'pull')
      throw new Error('The original material authority is no longer valid')
    return row.request.taskContext.materialRequirements ?? []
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
  handoff(ticket: Ticket, localConsumer = false, forwarded?: { id: string; revision: number }) {
    if (ticket.mandate.basis.via !== 'delegation') return []
    const authority = ticket.mandate.basis.delegation, id = authority.delegationId
    const cached = this.handoffRow
    this.handoffRow = undefined
    // A concurrent commit may be unrelated. Retry the whole read once without
    // the memo. Never return a grant assembled across different revisions.
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = delegationScanVersion(this.store)
      const row = attempt === 0 && revision !== undefined && cached && cached.id === id && cached.revision === revision
        ? cached.row : this.store.get(incoming(id))
      if (!row || !this.matchesAuthority(row, authority) || this.ticket(row)?.id !== ticket.id)
        throw new Error('Handoff has no original authorized parent binding')
      if (revision !== undefined) {
        if (revision !== delegationScanVersion(this.store)) continue
        this.handoffRow = { revision, id, row }
      }
      // A caller must never be able to mutate the memo for the next read.
      const declared = row.request.taskContext?.handoff ?? []
      if (row.request.taskContext?.materialMode !== 'pull') return structuredClone(declared)
      if (!this.allowedTools(row).includes('read') || !this.originalSubmit(id, row)) return []
      if (!localConsumer) return structuredClone(declared)
      // Only the verified command on this exact parent edge can add references.
      // The owning parent and producer must independently authorize every actual transfer.
      const additions = Object.values(row.commands).flatMap(command => {
        const reply = command.request.help
        if (command.helpReceipt !== 'applied' || !reply || command.request.operation !== 'help'
            || (forwarded ? reply.id !== forwarded.id || reply.revision !== forwarded.revision : isForwardedHelp(ticket, reply.id))
            || command.hash !== fingerprint(command.request) || !sameDelegationParent(row.request, command.request)
            || !ticket.workerHelp?.requests.some(item => item.id === reply.id && item.revision >= reply.revision)) return []
        return reply.artifacts ?? []
      })
      return structuredClone(forwarded ? additions : [...declared, ...additions])
    }
    throw new Error('Handoff binding changed repeatedly during verification')
  }
  /** Determine whether the answer actually included a file before filtering current read authority. */
  replyFiles(ticket: Ticket, id: string, revision: number): ArtifactReference[] {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') throw new Error('Missing direct parent for Worker help')
    const row = this.store.get(incoming(basis.delegation.delegationId))
    if (!row || !this.matchesTicket(row, ticket) || this.ticket(row)?.id !== ticket.id) throw new Error('Obsolete help request')
    const commands = Object.values(row.commands).filter(command => command.helpReceipt === 'applied'
      && command.request.help?.id === id && command.request.help.revision === revision)
    if (commands.length !== 1 || commands[0]!.hash !== fingerprint(commands[0]!.request))
      throw new Error('Missing or ambiguous answer on original assignment')
    const registered = commands[0]!.request.help!.artifacts ?? []
    if (registered.length && !this.allowedTools(row).includes('read')) throw new Error('Material read permission was withdrawn')
    return registered
  }
  /** Called after direct-edge authorization, solely to locate the additional upstream check. */
  isUpstreamMaterial(ticket: Ticket, artifact: ArtifactReference) {
    const same = (item: ArtifactReference) => artifactIdentity(item) === artifactIdentity(artifact)
    if (this.handoff(ticket, true).some(same)) return true
    return ticket.inputs.some(input => input.kind === 'worker-help' && isForwardedHelp(ticket, input.answer.id)
      && this.handoff(ticket, true, input.answer).some(same))
  }
  private submission(row: Incoming) {
    return verifiedDelegationSubmission(this.store, this.engine, row, this.config.instanceId)
  }
  private ticket(row: Incoming): Ticket | undefined { return this.submission(row).ticket }
  private snapshot(row: Incoming): DelegationSnapshot {
    const { receipt, ticket } = this.submission(row), assignment = ticket && latestAssignment(ticket), report = assignment?.report
    const receipts: DelegationSnapshot['receipts'] = {}
    for (const [id, command] of Object.entries(row.commands)) receipts[id] = command.trigger
      ? id.startsWith(notePrefix) ? 'denied'
        : (id === row.request.commandId ? receipt : this.engine.commandReceipt(command.trigger.id)?.consumption)?.outcome ?? 'pending'
      : command.noteReceipt ?? command.helpReceipt ?? (row.phase === 'stopped' ? (command.request.operation === 'stop' ? 'applied' : 'ignored') : row.phase === 'failed' ? 'unavailable' : 'pending')
    const rejected = receipts[row.request.commandId] && !['pending', 'applied'].includes(receipts[row.request.commandId]!)
    const unanswered = ticket?.attention && !ticket.attention.answeredBy ? ticket.attention : undefined
    const hasUndeliveredControl = !!ticket && ticket.undelivered.some(id => {
      const item = ticket.inputs.find(input => input.id === id)
      return item?.kind === 'trigger' && (item.human || item.delegated) && !item.context
    })
    const failedLaunch = ticket && assignment?.state === 'pending' && !assignment.startedAt && !assignment.deliveredAt
      && report?.state === 'failed' && report.undeliveredAtFailure
      && report.undeliveredAtFailure.length === ticket.undelivered.length
      && report.undeliveredAtFailure.every((id, i) => ticket.undelivered[i] === id)
    // Only the producer can check the live review context and the retry owner. Parents see an
    // ordinary running snapshot until this producer actually needs escalation.
    const stalledReport = ticket && report && (report.state === 'blocked' || report.state === 'failed')
      && (!hasUndeliveredControl || failedLaunch) && failureStatus(ticket, reportReference(assignment!)!, {
        recovering: this.callbacks.recovering ?? (current => reviewRecovering(this.engine.pendingReview(current))),
      }, 'delegation') === 'current' ? report : undefined
    const pendingReview = ticket && assignment && report?.state === 'waiting' && !hasUndeliveredControl
      && liveTicket(ticket) && assignment.state !== 'ended' ? this.engine.pendingReview(ticket) : undefined
    const stalledReview = pendingReview?.modelFailure && !reviewRecovering(pendingReview)
      && !(this.callbacks.recovering?.(ticket!) ?? false) ? pendingReview.modelFailure : undefined
    const status = row.phase === 'stopped' || ticket?.ended?.outcome === 'stopped' ? 'stopped'
      : ticket?.ended?.outcome === 'completed' ? 'completed'
      : row.phase === 'failed' || rejected || stalledReport?.state === 'failed' || !!stalledReview ? 'failed'
      : stalledReport?.state === 'blocked' || unanswered ? 'blocked' : ticket ? 'running' : 'pending'
    const summary = status === 'running' && report && (report.state === 'blocked' || report.state === 'failed')
      ? row.error
      : stalledReview && status === 'failed'
        ? `子部门任务路由复核失败（${'cause' in stalledReview && typeof stalledReview.cause === 'string' ? stalledReview.cause : stalledReview.code}），自动重试已耗尽，请核对并重试或继续处理：\n${report?.summary ?? ''}`
      : failedLaunch && status === 'failed'
        ? `Worker did not start. Review unconsumed inputs before continuing: ${JSON.stringify(report?.undeliveredAtFailure)}\n${report?.summary}`
        : report?.summary ?? row.error
    const launchFailure = failedLaunch && status === 'failed' && ticket && assignment && report?.undeliveredAtFailure
      ? { inputIds: report.undeliveredAtFailure, inputRevision: fingerprint(ticket.inputs), assignmentId: assignment.id } : undefined
    const waiting = new Set(ticket?.undelivered)
    const pendingTriggers = new Set(ticket?.inputs.flatMap(input =>
      input.kind === 'trigger' && waiting.has(input.id) ? [input.triggerId] : []))
    const awaitingWorker = Object.entries(row.commands).flatMap(([id, command]) => {
      if (receipts[id] !== 'applied') return []
      const answer = command.request.help
      if (answer && ticket) {
        const input = ticket.inputs.find(item => item.kind === 'worker-help' && item.answer.id === answer.id && item.answer.revision === answer.revision)
        return !input || input.kind !== 'worker-help' || !input.readAt || waiting.has(input.id) ? [id] : []
      }
      return command.trigger && pendingTriggers.has(command.trigger.id) ? [id] : []
    })
    const researchVerification = status === 'completed' && row.request.taskContext?.researchSource && assignment
      ? this.store.get(researchReceipts(assignment.id)) : undefined
    return { ...(researchVerification ? { researchVerification } : {}), delegationId: row.request.delegationId, parentTicketId: row.request.parentTicketId,
      parentAssignmentId: row.request.parentAssignmentId, childInstanceId: this.config.instanceId, status, receipts,
      ...(ticket && liveTicket(ticket) && (status === 'running' || status === 'blocked')
        && { noteProtocol: 1 as const }),
      ...(row.admissionFence && { admissionFence: { ...row.admissionFence }, executionStopped: true }),
      ...(row.request.taskContext?.materialMode === 'pull' && { help: ticket ? workerHelpSnapshot(ticket) : { sequence: 0, requests: [] } }),
      ...(launchFailure && { launchFailure }),
      ...(awaitingWorker.length && { awaitingWorker }),
      ...(ticket ? { ticketId: ticket.id, assignmentId: assignment?.id } : {}),
      ...(ticket && assignment && row.request.taskContext ? { lineage: [this.link(row, ticket, assignment)] } : {}),
      ...(summary ? { summary } : {}),
      ...(unanswered ? { question: { id: unanswered.id, text: unanswered.question } } : {}) }
  }
  /** Management-only negative admission. A delayed submit cannot cross this binding, even after restart. */
  fenceMissing(envelope: DelegationEnvelope): DelegationSnapshot {
    const request = DelegationRequestSchema.parse(envelope.request), source = envelope.sourceInstanceId
    if (request.operation !== 'submit' || !request.text?.trim() || request.taskContext?.researchSource
      || request.commandId !== key(request.delegationId, 'submit') || !this.permitted(source, request))
      throw new Error('Invalid non-admission request')
    const id = incoming(request.delegationId), requestHash = fingerprint(request)
    return this.store.atomic(() => {
      const existing = this.store.get(id)
      if (existing) {
        if (existing.source !== source || existing.admissionFence?.requestHash !== requestHash)
          throw new Error('Child binding already exists, query the original command')
        return this.snapshot(existing)
      }
      const row: Incoming = { source, request, phase: 'stopped', commands: {},
        error: 'Child explicitly stopped before admission. No work was started.',
        admissionFence: { revision: 1, submitId: request.commandId, requestHash } }
      this.store.set(id, row)
      return this.snapshot(row)
    })
  }
  /** Keep at most one polling batch of decoded rows. Receipts, Ticket and Assignment are read
   * live even when updatedAt is unchanged. Do not combine reads from different commits. */
  private projectIncoming<T>(id: string, project: (row: Incoming | undefined) => T): T {
    const name = incoming(id)
    for (let attempt = 0; attempt < 2; attempt++) {
      const versions = this.store.committedVersions(), cached = this.queryRows.get(id)
      const row = cached && versions && cached.version === versions.row('kv', name) ? cached.row : this.store.get(name)
      const result = project(row)
      if (!versions) return result
      this.queryRows.delete(id)
      if (versions.revision !== delegationScanVersion(this.store)) continue
      if (row) {
        this.queryRows.set(id, { version: versions.row('kv', name), row })
        if (this.queryRows.size > 4) this.queryRows.delete(this.queryRows.keys().next().value!)
      }
      return result
    }
    throw new Error('Delegation binding changed repeatedly during query')
  }
  /** Only an already received, authorized, undelivered command can cross this crash boundary.
   * A query never creates a command, replays a model, or wakes a stopped owner. */
  private async recoverExistingDelegationAdmission(id: string): Promise<void> {
    const pending = this.admissions.get(id)
    if (pending) return pending
    const row = this.store.get(incoming(id))
    if (this.closing || row?.phase !== 'routed' || !row.preparation?.requirementRef
      || this.callbacks.admitted?.(id) === false || !this.deterministicAdmission.isInternalLeaf()) return
    const trigger = this.originalSubmit(id, row)?.trigger
    if (!trigger || this.engine.commandReceipt(trigger.id)?.consumption || !this.authorize(trigger)) return
    const resume = async () => {
      const candidate = this.engine.candidate(trigger.id)
      if (!candidate || candidate.thread.evaluating?.delivered) return
      // The assessment effect owns any fallback delivery. Never deliver it from a query.
      if (this.assessor) await this.assessor.prepareCandidate(candidate)
      else this.deterministicAdmission.accept(candidate)
    }
    const job = resume().finally(() => this.admissions.delete(id))
    this.admissions.set(id, job)
    return job
  }
  private async query(source: string, request: DelegationRequest, readOnly = false): Promise<DelegationSnapshot> {
    const read = () => this.projectIncoming(request.delegationId, row => {
      this.checkPermission(source, request, row)
      const snapshot: DelegationSnapshot = row ? this.snapshot(row) : { delegationId: request.delegationId,
        parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId, childInstanceId: this.config.instanceId, status: 'missing', receipts: {} }
      return { snapshot, recover: row?.phase === 'routed' && !!row.preparation?.requirementRef && snapshot.status === 'pending' }
    })
    const current = read()
    if (readOnly || !current.recover) return current.snapshot
    await this.recoverExistingDelegationAdmission(request.delegationId)
    return read().snapshot
  }
  async receive(envelope: DelegationEnvelope): Promise<DelegationSnapshot> {
    const request = DelegationRequestSchema.parse(envelope.request), source = envelope.sourceInstanceId
    if (!this.related(source, request)) throw new Error('Delegation relationship, path or tools are not allowed')
    if (request.operation === 'query') return this.query(source, request)
    let row = this.store.get(incoming(request.delegationId))
    this.checkPermission(source, request, row)
    const hash = fingerprint(request), old = row?.commands[request.commandId]
    if (old) {
      // A pre-upgrade receipt may match the same fact under its old wire operation.
      // A delegated Trigger is never evidence that a note was accepted.
      const legacy = request.operation === 'note' && request.commandId.startsWith(notePrefix)
        && old.noteReceipt === 'applied' && !old.trigger && old.request.operation === 'append'
        && old.hash === fingerprint({ ...request, operation: 'append' })
      if (old.hash !== hash && !legacy) throw new Error('Command identity was reused with different content')
      if (request.operation === 'submit' && row?.preparation?.requirementRef) return this.query(source, request)
      return this.snapshot(row!)
    }
    if (request.operation === 'note') {
      if (!row || !request.text?.trim()) throw new Error('Invalid delegated note')
      const bound = row, text = request.text
      return this.store.atomic(() => {
        const ticket = this.ticket(bound), snapshot = this.snapshot(bound)
        if (!acceptsNote(snapshot)) return snapshot
        if (this.closing || bound.phase !== 'routed' || !this.originalSubmit(request.delegationId, bound)
          || !ticket || !this.matchesTicket(bound, ticket)) throw new Error('Delegated note has no authorized receiving ticket')
        // Commit the fact and its receipt together. No Trigger, human source or mandate change.
        this.engine.note(ticket.id, text)
        bound.commands[request.commandId] = { request, hash, at: new Date().toISOString(), noteReceipt: 'applied' }
        this.store.set(incoming(request.delegationId), bound)
        return this.snapshot(bound)
      })
    }
    if (request.commandId.startsWith(notePrefix)) throw new Error('A delegated note requires the note operation')
    if (request.operation === 'help') {
      if (!row || !request.help) throw new Error('No original receiving delegation for help')
      return this.receiveHelp(row, request, hash)
    }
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
        assertNoAdmittedDelegation(this.store, this.engine, request.delegationId, undefined, undefined, delegationTriggerId(source, request))
        this.store.set(grantedTools(request.delegationId), this.allowedTools(row!))
        row!.commands[request.commandId] = command; this.store.set(incoming(request.delegationId), row!)
      })
      if (this.directBrief(row)) {
        this.tick(request.delegationId)
        await this.idle(request.delegationId)
      }
    } else {
      const ticket = this.ticket(row)
      if (request.operation === 'stop' && !ticket) {
        // Settle a queued candidate before setting the tombstone; a late brain result cannot create a new one.
        const original = row.commands[row.request.commandId]?.trigger
        if (original && !this.engine.commandReceipt(original.id)?.consumption) this.engine.cancelAssessment(original.id, 'Parent stopped this delegation before execution')
        row.phase = 'stopped'; row.commands[request.commandId] = command
        this.store.set(incoming(request.delegationId), row)
        // A never-admitted submit is fenced by the durable tombstone alone.
        // Management-only owners cannot cancel Sessions or execute preparation.
        if (this.jobs.has(request.delegationId) && row.preparation && !row.preparation.deterministic) {
          const { sessionKey, requestId } = invocationFor(request.delegationId, row.preparation)
          await this.callbacks.cancel(sessionKey, requestId)
        }
      } else {
        if (!ticket) throw new Error('Delegation is awaiting admission; retry this same control command after querying')
        if (request.operation === 'answer' && !request.questionId) throw new Error('Answer requires the current child question identity')
        this.submit(row, command, ticket)
      }
    }
    return this.snapshot(this.store.get(incoming(request.delegationId))!)
  }
  /** Save the directed reply, the new file references and its delivery effect atomically. */
  private receiveHelp(row: Incoming, request: DelegationRequest, hash: string) {
    const { assignmentId, artifacts, ...answer } = request.help!
    return this.store.atomic(() => {
      const ticket = this.ticket(row), active = ticket && latestAssignment(ticket)
      const pending = ticket?.workerHelp?.requests.find(item => item.id === answer.id)
      // A replacement Worker can be admitted before its native launch receipt. Leave the
      // original command unconsumed so the parent can retry it with the same identity.
      if (ticket && liveTicket(ticket) && active?.id === assignmentId && active.state !== 'ended'
        && (this.closing || active.state === 'pending') && pending?.assignmentId === assignmentId
        && pending.status === 'open' && pending.revision === answer.revision)
        throw new Error('Worker help receiver is restarting; retry this command')
      const valid = !this.closing && row.phase === 'routed' && this.originalSubmit(request.delegationId, row)
        && ticket && liveTicket(ticket) && active?.id === assignmentId && active.state === 'running'
        && pending?.status === 'open' && pending.assignmentId === assignmentId && pending.revision === answer.revision
        && this.matchesTicket(row, ticket) && (!artifacts?.length || this.allowedTools(row).includes('read'))
      if (valid && ticket) this.engine.answerWorkerHelp(ticket.id, assignmentId, answer, request.delegationId)
      row.commands[request.commandId] = { request, hash, helpReceipt: valid ? 'applied' : 'ignored', at: new Date().toISOString() }
      this.store.set(incoming(request.delegationId), row)
      return this.snapshot(row)
    })
  }
  private matchesTicket(row: Incoming, ticket: Ticket) {
    const basis = ticket.mandate.basis
    return basis.via === 'delegation' && this.matchesAuthority(row, basis.delegation)
  }
  /** Execute an authenticated fixed parent stop through the original Engine's guarded command consumption. */
  async receiveLifecycle(envelope: DelegationEnvelope): Promise<DelegationSnapshot> {
    const request = DelegationRequestSchema.parse(envelope.request)
    if (!['query', 'stop'].includes(request.operation)) throw new Error('Lifecycle delegation permits query and stop only')
    if (!this.related(envelope.sourceInstanceId, request)) {
      return this.projectIncoming(request.delegationId, row => {
        if (!row || row.source !== envelope.sourceInstanceId || !sameDelegationParent(row.request, request)
          || request.targetInstanceId !== this.config.instanceId || request.path.at(-1) !== envelope.sourceInstanceId)
          throw new Error('Historical delegation does not match the original parent binding')
        const historical = this.snapshot(row)
        if (!['completed', 'stopped'].includes(historical.status)) throw new Error('Historical lifecycle controls require an ended original task')
        return historical
      })
    }
    if (request.operation === 'query') return this.query(envelope.sourceInstanceId, request, true)
    await this.receive({ ...envelope, request })
    const row = this.store.get(incoming(request.delegationId))!, command = row.commands[request.commandId]
    const trigger = command?.trigger
    if (trigger && !this.engine.commandReceipt(trigger.id)?.consumption) {
      const stopReason = request.text?.includes('confirmed this result')
        ? 'Stopped after parent result review handoff.'
        : request.text?.includes('explicit retry')
          ? 'Stopped for parent explicit retry.'
          : 'Owning parent organization stopped.'
      try { this.engine.decide(trigger.id, { kind: 'stop', ticketId: trigger.dispatch!.targetTicketId!, reason: stopReason }) }
      catch (error) {
        if (this.engine.commandReceipt(trigger.id)?.consumption?.outcome !== 'ignored') throw error
      }
    }
    return this.snapshot(this.store.get(incoming(request.delegationId))!)
  }
  private submit(row: Incoming, command: Command, ticket?: Ticket): void {
    const r = command.request, id = delegationTriggerId(row.source, r)
    const taskContext = triggerTaskContext(row.request, r.inputContext)
    const trigger: Trigger = { id, source: 'delegation', threads: [{ source: 'delegation', id }],
      actor: { source: 'delegation', id: row.source }, human: false, addressed: 'direct', at: command.at, text: r.text!,
      meta: { delegationId: r.delegationId, summary: row.summary ?? r.text,
        ...(r.operation === 'submit' && row.preparation?.requirementRef && { requirementRef: row.preparation.requirementRef }),
        ...(row.request.lineage?.length ? { delegationConstraints: row.request.lineage.map(link => DelegationTaskConstraintSchema.parse(link)) } : {}),
        ...(taskContext ? { taskContext } : {}) },
      dispatch: { commandId: r.commandId, payloadHash: command.hash, operation: r.operation === 'submit' ? 'new' : r.operation as 'append' | 'answer' | 'stop',
        ...(r.operation === 'submit' && dispatchAcceptance(undefined, r.acceptanceSpec)),
        expectedInitialRecipients: [], ...(ticket ? { targetTicketId: ticket.id, controlPrecondition: { mandateDecisionId: ticket.decisionId } } : {}),
        ...(r.questionId ? { attentionId: r.questionId } : {}) } }
    this.store.atomic(() => {
      command.trigger = trigger; row.commands[r.commandId] = command; row.phase = 'routed'
      this.store.set(incoming(r.delegationId), row); this.store.set(commandIndex(id), r.delegationId)
      this.engine.receive(trigger)
      // Commit the evaluation and its durable assessment effect with the received command.
      // Retrying a query must never run the clock of an unrelated thread.
      if (r.operation === 'submit' && row.preparation?.requirementRef) this.engine.evaluateDue()
    })
  }
  private boundSubmit(id: string, row: Incoming): Command | undefined {
    const r = row.request, command = row.commands[r.commandId], continuation = row.preparation?.continuation
    if (r.delegationId !== id || r.operation !== 'submit' || !command || !this.related(row.source, r)
      || command.hash !== fingerprint(r) || command.hash !== fingerprint(command.request)
      || row.preparation && row.preparation.bindingHash !== preparationBinding(row.source, command.hash, continuation)
      || continuation && !continuedPreparation(continuation.originId, id) || !this.allowedTools(row).length) return
    return command
  }
  private originalSubmit(id: string, row: Incoming): Command | undefined {
    if (Object.values(row.commands).some(saved => saved.request.operation === 'stop')
      || row.phase === 'preparing' && row.preparation?.continuation && this.allowedTools(row).length !== row.request.tools.length) return
    return this.boundSubmit(id, row)
  }
  private continuation(row: Incoming, head: { id: string; bindingHash: string }): Continuation | undefined {
    const { id: previousId } = head, r = row.request
    if (previousId === r.delegationId || this.jobs.has(previousId) || this.allowedTools(row).length !== r.tools.length) return
    const prior = this.store.get(incoming(previousId)), attempt = prior?.preparation
    if (!prior?.prepared || prior.phase !== 'routed' || !attempt?.completedNormally || attempt.number !== 1 || attempt.suspendedNonce
      || head.bindingHash !== attempt.bindingHash || !attempt.saved?.call || !prior.summary || attempt.saved.summaryHash !== fingerprint(prior.summary)
      || prior.request.parentAssignmentId === r.parentAssignmentId || !this.boundSubmit(previousId, prior)?.trigger
      || !this.store.get(grantedTools(previousId)) || this.allowedTools(prior).length !== prior.request.tools.length
      || Object.values(prior.commands).some(({ request }) => request.operation !== 'submit' &&
        (request.operation !== 'stop' || request.text?.includes('explicit retry')))) return
    // The parent normally stops the old child after result review. That tombstone
    // permits no new commands on the child. Only its settled context may survive.
    const ticket = this.ticket(prior), basis = ticket?.mandate.basis
    if (!ticket?.ended || basis?.via !== 'delegation' || !this.matchesAuthority(prior, basis.delegation)
      || latestAssignment(ticket)?.report?.state === 'failed') return
    const authority = preparationAuthority(row), originId = attempt.continuation?.originId ?? previousId
    if (authority && authority === preparationAuthority(prior) && continuedPreparation(originId, r.delegationId))
      return { originId, previousId }
  }
  private activePreparation(id: string, invocation: PreparationInvocation) {
    const row = this.store.get(incoming(id)), attempt = row?.preparation
    if (!this.closing && row?.phase === 'preparing' && !row.prepared && attempt && attempt.retryAt === undefined
      && sameInvocation(invocationFor(id, attempt), invocation) && this.originalSubmit(id, row)) return { row, attempt }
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
  /** Rebuild for the active invocation only. A checkpoint or prior turn cannot supply this identity. */
  preparationCard(id: string, invocation: PreparationInvocation) {
    return this.preparationPayload(id, invocation).text
  }
  private preparationPayload(id: string, invocation: PreparationInvocation) {
    const active = this.activePreparation(id, invocation)
    if (!active) throw new Error('Delegation preparation is no longer authorized')
    const { request } = active.row, context = request.taskContext
    const index = this.history(active.row)
    // This check only decides whether to include text. Invalid evidence must
    // still reach the authoritative post-preparation check with the same error.
    let inline: PreparationInvocation | undefined
    try {
      if (context && !this.blockedMaterials(request)) inline = invocation
    } catch {
      // Keep the original paged preparation. admitPrepared revalidates unconditionally.
    }
    return preparationMessage(request, index
      ? (position, limit) => index.entries[position] ? this.preparationView(id, invocation, position, limit) : undefined : undefined,
      active.attempt.continuation?.previousId, inline)
  }
  private history(row: Incoming) {
    if (row.request.taskContext?.researchSource) return
    const index = this.store.get(inboundHistory(row.request.delegationId))
    if (index?.version === 2 && index.binding === fingerprint(row.request) && this.originalSubmit(row.request.delegationId, row)) return index
  }
  private view(row: Incoming, role: 'preparation' | 'worker' | 'router', session: string, position: number, limit: number, original: string) {
    const index = this.history(row)
    if (!index || !Number.isInteger(position) || position < 0 || position >= row.request.path.length) return
    const decoded = decodeHistory(row.request, index, position)
    if (decoded) return historyView(decoded, { role, session, position, original,
      authority: fingerprint([index.binding, this.allowedTools(row)]) }, limit)
  }
  preparationView(id: string, invocation: PreparationInvocation, position: number, limit: number) {
    const row = this.activePreparation(id, invocation)?.row
    if (!row) throw new Error('Delegation preparation is no longer authorized')
    const original = position === row.request.path.length - 1 ? 'assignment' : 'ancestor_assignment:' + position
    return this.view(row, 'preparation', invocation.sessionKey, position, limit, original)
  }
  resourceView(trigger: Trigger, session: string, worker: boolean, position: number, limit: number) {
    const id = this.store.get(commandIndex(trigger.id))
    if (!id || !this.store.get(inboundHistory(id))?.entries?.[position]) return
    const authority = this.authorize(trigger), row = authority && this.store.get(incoming(authority.delegationId))
    if (!row || row.phase !== 'routed') return
    const original = 'delegation/' + trigger.id + (position === row.request.path.length - 1 ? '/assignment' : '/ancestor/' + position)
    const ticket = worker ? this.ticket(row) : undefined
    if (worker && (!ticket || session !== 'worker-' + ticket.id || !this.toolsFor(ticket)?.length)) return
    const assignment = ticket && latestAssignment(ticket)?.id
    return this.view(row, worker ? 'worker' : 'router', fingerprint([session, assignment]), position, limit, original)
  }
  private fail(id: string, row: Incoming, error: string) {
    this.store.set(incoming(id), { ...row, phase: 'failed', error })
  }
  private blockedMaterials(request: DelegationRequest) {
    const context = request.taskContext
    const admission = evaluateTaskMaterialAdmission(context?.materialRequirements ?? [], context?.materialFacts ?? [], Date.now(), request.targetInstanceId)
    if (context?.materialMode !== 'pull' && admission.status === 'blocked') return admission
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
      const blocked = this.blockedMaterials(row.request)
      if (blocked) return this.fail(id, row, formatTaskMaterialBlock(blocked))
      if (this.callbacks.admitted?.(id) !== false) this.submit(row, command)
    })
  }
  private finishAttempt(id: string, number: number, result: ProcessRunResult) {
    const row = this.store.get(incoming(id)), attempt = row?.preparation
    if (this.closing || row?.phase !== 'preparing' || row.prepared || !attempt || attempt.number !== number || attempt.retryAt !== undefined) return
    if (!this.originalSubmit(id, row)) return this.fail(id, row, 'The original parent binding or task permission is no longer valid')
    const saved = attempt.saved, hasSummary = !!row.summary && saved?.summaryHash === fingerprint(row.summary)
    const parsed = result.status === 'failed' && PreparationDeadlineSchema.safeParse(result.preparationDeadline)
    const proof = parsed && parsed.success && sameInvocation(invocationFor(id, attempt), parsed.data) ? parsed.data : undefined
    if (hasSummary && (result.status === 'complete' || proof?.kind === 'prepared' && proof.summary === row.summary
      && saved?.call?.sessionId === proof.sessionId && saved.call.turn === proof.turn && saved.call.callId === proof.callId)) {
      if (result.status === 'complete' && number === 1 && !attempt.suspendedNonce) attempt.completedNormally = true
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
  /** Save the whole local result in one commit, without creating a fictitious
   * native turn or a reusable Session. The normal admission transaction follows. */
  private prepareDirectly(id: string, invocation: PreparationInvocation, launch: PreparationAttempt, summary: string, brief?: DelegationBrief) {
    // Business children inherit only an allowlist of environment variables.
    // The instance owner may opt out in its existing state directory.
    if (!this.deterministicAdmission.isInternalLeaf() || launch.number !== 1 || launch.continuation || launch.suspendedNonce || this.config.deterministicPreparation === false
      || this.config.stateDir && existsSync(join(this.config.stateDir, '.disable-deterministic-preparation'))) return false
    return this.store.atomic(() => {
      const active = this.activePreparation(id, invocation)
      if (!active || active.attempt.bindingHash !== launch.bindingHash || active.attempt.saved || active.row.summary !== undefined)
        throw new Error('Delegation changed before saving preparation')
      const { row, attempt } = active
      if (this.allowedTools(row).length !== row.request.tools.length) return false
      attempt.saved = { summaryHash: fingerprint(summary) }
      attempt.deterministic = true; attempt.completedNormally = true
      if (brief) attempt.requirementRef = brief.requirementRef
      row.summary = summary; row.prepared = true
      this.store.set(incoming(id), row)
      return true
    })
  }
  private async runAttempt(id: string, launch: PreparationAttempt, request: DelegationRequest) {
    const { number } = launch
    let result: ProcessRunResult | 'deterministic'
    try {
      const invocation = invocationFor(id, launch)
      const active = () => this.activePreparation(id, invocation)
      const attempt = active()?.attempt
      if (!attempt) throw new Error('Delegation preparation is no longer current')
      const name = inboundHistory(id)
      if (this.callbacks.historyIndex && this.store.get(name) === undefined) {
        const deadline = Math.min(Date.now() + 3000, attempt.deadlineAt - PREPARATION_RUN_TIMEOUT_MS - PROCESS_CLOSE_TIMEOUT_MS)
        const index = await receiveHistory(request, this.callbacks.historyIndex, deadline, () => !!active())
        if (!active()) throw new Error('Delegation changed while reading history')
        this.store.set(name, index ?? null)
      }
      const current = active()
      if (!current) throw new Error('Delegation changed before preparing')
      if (number > 1 && !retryFits(Date.now(), attempt.deadlineAt)) throw new Error('Delegation preparation retry deadline reached')
      const brief = this.directBrief(current.row)
      if (brief && this.prepareDirectly(id, invocation, launch, brief.title, brief)) result = 'deterministic'
      else {
        const { text, summary } = this.preparationPayload(id, invocation)
        result = summary && this.prepareDirectly(id, invocation, launch, summary)
          ? 'deterministic' : await this.callbacks.prepare(id, preparationLaunch(text), invocation)
      }
    }
    catch (error) { result = { status: 'failed', text: '', error: String(error) } }
    if (result === 'deterministic' || this.finishAttempt(id, number, result)) {
      this.admitPrepared(id)
      if (result === 'deterministic') await this.recoverExistingDelegationAdmission(id)
    }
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
  tick(onlyId?: string): void {
    if (this.closing) return
    let idle = delegationScanVersion(this.store)
    if (!onlyId && idle !== undefined && this.idleVersion === idle) return
    for (const name of onlyId ? [incoming(onlyId)] : this.store.keys(incoming)) {
      const row = this.store.get(name)!, id = name.slice(incoming.prefix.length)
      if (row.phase !== 'queued' && row.phase !== 'preparing') continue
      idle = undefined
      if (this.jobs.has(id)) continue
      if (row.prepared) { this.admitPrepared(id); continue }
      const previous = row.preparation, now = Date.now()
      if (previous?.pausedAt !== undefined || row.phase === 'preparing' && previous?.retryAt === undefined) continue
      const command = this.originalSubmit(id, row)
      if (!command || command.trigger || row.summary !== undefined || previous?.saved) {
        this.fail(id, row, 'The original submission or its preparation is no longer authorized'); continue
      }
      // Older suspended checkpoints decremented the attempt index and cleared the deadline.
      // Count the interrupted launches once when upgrading that format.
      const launches = (previous?.number ?? 0) + (previous?.deadlineAt === 0 ? previous.suspendedNonce ?? 0 : 0)
      if (previous && (launches >= MAX_PREPARATION_ATTEMPTS || (previous.deadlineAt > 0 && !retryFits(now, previous.deadlineAt)))) {
        this.fail(id, row, 'Delegation preparation retry deadline or attempt limit reached'); continue
      }
      if (previous?.retryAt !== undefined && now < previous.retryAt || this.callbacks.admitted?.(id) === false) continue
      const number = launches + 1
      const suspendedNonce = previous?.suspendedNonce ?? 0
      const deadlineAt = previous && previous.deadlineAt > 0 ? previous.deadlineAt : now + PREPARATION_WINDOW_MS
      const launch = this.store.atomic(() => {
        const headKey = preparationHead(fingerprint([row.source, row.request.targetInstanceId, row.request.parentTicketId]))
        const head = !previous && this.store.get(headKey)
        const continuation = head && !this.directBrief(row) ? this.continuation(row, head) : undefined
        const bindingHash = preparationBinding(row.source, command.hash, continuation)
        row.phase = 'preparing'; row.preparation = { number, deadlineAt, bindingHash,
          ...(continuation && { continuation }), ...(suspendedNonce > 0 ? { suspendedNonce } : {}) }
        this.store.set(name, row)
        this.store.set(headKey, { id, bindingHash })
        return row.preparation
      })
      this.track(id, number, () => this.runAttempt(id, launch, row.request))
    }
    if (!onlyId) this.idleVersion = idle
  }
  recover(): PreparationInvocation[] {
    const pending: PreparationInvocation[] = []
    const interrupted = 'Interrupted child preparation has an unknown outcome; it was not replayed.'
    for (const name of this.store.keys(incoming)) {
      const row = this.store.get(name)!, attempt = row.preparation, id = name.slice(incoming.prefix.length)
      if (attempt?.pausedAt !== undefined && (row.phase === 'queued' || row.phase === 'preparing' && attempt.retryAt !== undefined)) {
        // Only a deliberate suspension pauses these clocks. Crashes and unknown receipts
        // retain their original absolute bounds. Consume the checkpoint exactly once.
        const downtime = Math.max(0, Date.now() - attempt.pausedAt)
        attempt.deadlineAt += downtime
        if (attempt.retryAt !== undefined) attempt.retryAt += downtime
        delete attempt.pausedAt
        this.store.set(name, row)
      }
      if (row.phase !== 'preparing' || attempt?.retryAt !== undefined) continue
      // A committed local result has no host receipt. Reproduce it from the
      // immutable original command before tick rechecks admission and submits.
      if (attempt?.deterministic) {
        const direct = attempt.requirementRef && verifyOriginalRequirementRef(row.request, attempt.requirementRef)
        const summary = attempt.requirementRef ? direct && direct.title
          : preparationMessage(row.request, undefined, undefined, invocationFor(id, attempt)).summary
        if (!row.prepared || !attempt.completedNormally || attempt.number !== 1 || attempt.continuation || attempt.suspendedNonce
          || !row.summary || attempt.saved?.call || attempt.saved?.summaryHash !== fingerprint(row.summary)
          || !this.originalSubmit(id, row) || summary !== row.summary)
          this.fail(id, row, 'The saved local preparation no longer matches the original delegation')
        continue
      }
      // An older shutdown could write prepared=true from a tool save alone.
      // Verify the original durable receipt again before admitting that checkpoint.
      if (row.prepared && attempt) {
        delete row.prepared
        this.store.set(name, row)
      }
      if (row.prepared) continue
      if (!attempt || !this.callbacks.settled || !this.originalSubmit(id, row)) { this.fail(id, row, interrupted); continue }
      const invocation = invocationFor(id, attempt)
      pending.push(invocation)
      const read = this.callbacks.settled
      this.track(id, attempt.number, async () => {
        const result = await read(id, invocation)
        this.finishAttempt(id, attempt.number, result ?? { status: 'failed', text: '', error: interrupted })
      })
    }
    return pending
  }
  /** Isolate damaged history only in organization views. Commands and direct queries
   * must use snapshot() and cannot act on an unverified ticket or trigger. */
  private inspectIncoming(name: string, row: Incoming | undefined): { snapshot: DelegationSnapshot; triggerId?: string } {
    try {
      if (!row) throw new Error('找不到这次委派的记录。')
      return { snapshot: this.snapshot(row), triggerId: row.commands[row.request.commandId]?.trigger?.id }
    } catch {
      const request = row?.request
      return { snapshot: { delegationId: request?.delegationId ?? name.slice(incoming.prefix.length),
        parentTicketId: request?.parentTicketId ?? '', parentAssignmentId: request?.parentAssignmentId ?? '', childInstanceId: this.config.instanceId,
        status: 'failed', receipts: {}, summary: '无法核对这次委派的记录，请检查原始请求和接单结果。' } }
    }
  }
  list(): DelegationSnapshot[] { return this.store.keys(incoming).map(name => this.inspectIncoming(name, this.store.get(name)).snapshot) }
  /** Exact persisted preparation/admission state; queries do not start or replay work. */
  activity() {
    return this.store.keys(incoming).map(name => {
      const row = this.store.get(name), { snapshot, triggerId } = this.inspectIncoming(name, row)
      return { id: snapshot.delegationId, phase: row?.phase ?? 'failed', status: snapshot.status, title: row?.request?.text ?? '',
        ticketId: snapshot.ticketId, triggerId }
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
  async idle(id: string): Promise<void> {
    await this.jobs.get(id)
    await this.admissions.get(id)
  }
  async close(keepReceipt?: (invocation: PreparationInvocation) => boolean, suspendInFlight = false): Promise<void> {
    if (!this.closing) {
      this.closing = true
      const pausedAt = Date.now()
      for (const name of this.store.keys(incoming)) {
        const row = this.store.get(name)!, attempt = row.preparation, id = name.slice(incoming.prefix.length)
        if (!attempt || row.prepared || attempt.pausedAt !== undefined) continue
        if (row.phase === 'queued' || row.phase === 'preparing' && attempt.retryAt !== undefined) {
          if (suspendInFlight && attempt.deadlineAt > 0) {
            attempt.pausedAt = pausedAt
            this.store.set(name, row)
          }
          continue
        }
        if (row.phase !== 'preparing' || !this.jobs.has(id)) continue
        const invocation = invocationFor(id, attempt)
        if (this.originalSubmit(id, row)) {
          if (keepReceipt?.(invocation)) continue
          if (suspendInFlight) {
            // A tool save proves the summary only. Recovery must still check the
            // original host result and exact call binding through finishAttempt.
            if (attempt.saved) continue
            row.phase = 'queued'
            attempt.pausedAt = pausedAt
            attempt.suspendedNonce = (attempt.suspendedNonce ?? 0) + 1
            this.store.set(name, row)
            continue
          }
        }
        this.fail(id, row, 'Organization stopped during the original delegation preparation')
      }
    }
    await Promise.allSettled([...this.jobs.values(), ...this.admissions.values()])
  }
}
