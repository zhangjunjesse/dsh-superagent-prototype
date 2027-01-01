import { DelegatedWorkSchema, matchesDelegatedWork } from './delegated-work.ts'
/** Persistent command ceilings shared by ingress, subscriptions, and every consumption path. */
import { UserError } from './errors.ts'
import { DELEGATION_TOOLS, liveTicket, threadKey } from './model.ts'
import type { CommandReceipt, ConsumptionOutcome, ConsumptionReceipt, DelegationAuthority, Mandate, Thread, ThreadRef, Ticket, Trigger } from './model.ts'
import type { GateResult, Policy } from './ports.ts'
import type { EngineOptions } from './part.ts'
import { AcceptanceSpecDigestSchema, AcceptanceSpecSchema, VerificationReferenceSchema, type AcceptanceSpec, type AcceptanceSpecInput } from './acceptance-spec.ts'
import { CompletionPolicySchema, type CompletionPolicy } from './completion-policy.ts'
import { buildProjectProfile, type ProjectProfileInput } from '../app/project-profile.ts'
import type { VerificationTarget } from './stage.ts'
import { UserContextSchema, type UserContext } from '../jarvis-gateway/contracts.ts'
import { GithubDraftBranchSchema } from '../github-draft-refs.ts'
import { z } from 'zod'

declare module './model.ts' {
  interface DispatchConstraint {
    acceptanceSpec?: AcceptanceSpec
    completionPolicy?: CompletionPolicy
    joinBarrier?: readonly VerificationTarget[]
    projectProfile?: ProjectProfileInput
  }
  interface Ticket {
    acceptanceSpec?: AcceptanceSpec
    projectProfile?: ProjectProfileInput
    /** Only a non-code matter can be settled by its original business review. */
    matterAcceptanceDigest?: string
  }
  interface Assignment { acceptanceSpec?: AcceptanceSpec }
}

const actor = VerificationReferenceSchema
export const VerificationTargetsSchema = z.array(z.strictObject({
  repoId: actor, prNumber: z.number().int().positive(), baseRef: GithubDraftBranchSchema,
  authorInstanceId: actor, qaInstanceId: actor, reviewInstanceId: actor, isSelfRepo: z.boolean(),
}).refine(t => new Set([t.authorInstanceId, t.qaInstanceId, t.reviewInstanceId]).size === 3)).min(1)
  .refine(rows => new Set(rows.map(t => JSON.stringify([t.repoId, t.prNumber]))).size === rows.length)

/** Only the authenticated dispatch supplies repository targets and obligations.
 * These fields are deliberately absent from the routing tool's schema. */
export function dispatchRequirements(dispatch?: Trigger['dispatch']) {
  if (!dispatch) return {}
  const { completionPolicy, joinBarrier, projectProfile } = dispatch
  if (completionPolicy === undefined && joinBarrier === undefined && projectProfile === undefined) return {}
  if (dispatch.operation !== 'new') throw new UserError('invalidDispatch')
  try {
    return {
      ...(completionPolicy !== undefined && { completionPolicy: CompletionPolicySchema.parse(completionPolicy) }),
      ...(joinBarrier !== undefined && { joinBarrier: VerificationTargetsSchema.parse(joinBarrier) }),
      ...(projectProfile !== undefined && { projectProfile: buildProjectProfile(projectProfile) }),
    }
  } catch { throw new UserError('invalidDispatch') }
}

const milestones = new Map<string, AcceptanceSpec['targetMilestone']>([
  ['方案设计', 'demo_only'], ['交互 Demo', 'demo_only'], ['提交待审 PR', 'pr_ready'], ['合并 main', 'merged'], ['更新生产', 'deployed_prod'],
  ['已合并', 'merged'], ['已上线生产', 'deployed_prod'],
  ['demo_only', 'demo_only'], ['pr_ready', 'pr_ready'], ['merged', 'merged'], ['deployed_prod', 'deployed_prod'],
])

export function milestoneFor(value: string) {
  return milestones.get(value.trim())
}

/** Keep the strongest proof obligation in a mixed batch. This does not grant
 * authority to release any PR. Each candidate needs its own approval. */
export function requestedMilestone(context?: UserContext) {
  const matters = context?.requirementsBatch ?? (context?.requirements ? [context.requirements] : [])
  const requested = new Set([context?.targetMilestone ?? '', ...matters.map(item => item.targetMilestone)].map(milestoneFor))
  return (['deployed_prod', 'merged', 'pr_ready', 'demo_only'] as const).find(target => requested.has(target))
}

/** Keep the original acceptance text, every explicitly required check, and
 * project verification instructions. Never infer release authority from prose. */
export function deriveAcceptance(ticket: Ticket, source?: Trigger): AcceptanceSpec | undefined {
  const context = source?.source === 'jarvis' && source.meta.userContext
    ? UserContextSchema.parse(source.meta.userContext) : undefined
  const matters = context?.requirementsBatch ?? (context?.requirements ? [context.requirements] : [])
  const criteria: Array<{ id: string; description: string }> = []
  for (const item of matters) {
    if (item.acceptanceCriteria.trim()) criteria.push({ id: item.matterId, description: item.acceptanceCriteria })
    item.requiredChecks.forEach((description, index) => criteria.push({ id: item.matterId + '/check/' + index, description }))
  }
  const profile = ticket.projectProfile
  if (profile?.testCommand) criteria.push({ id: 'project/test', description: profile.testCommand })
  if (profile?.verificationMethod) criteria.push({ id: 'project/verify', description: profile.verificationMethod })
  const milestone = requestedMilestone(context)
  const code = milestone !== undefined && milestone !== 'demo_only'
    || ticket.joinBarrier?.length || ticket.completionPolicy?.mode === 'stage_handoff'
    || ticket.completionPolicy?.deliverables.some(item => item.kind === 'verification')
    || ticket.execution?.taskBranchBindings?.length || profile?.testCommand || profile?.verificationMethod
    || profile?.assetManifest?.length || ticket.pullGrants?.length
  if (!criteria.length && !code) return
  const hasInstructions = criteria.length > 0
  if (!hasInstructions) criteria.push({ id: 'request', description: source?.text.trim() || ticket.mandate.scope || ticket.title })
  const targetMilestone = milestone ?? (code ? 'pr_ready' : 'demo_only')
  // A proposal may add details. Each owner-specified instruction still has to
  // appear as a mandatory check, even if the router chose different IDs.
  const proposal = ticket.acceptanceSpec
  if (proposal && !source?.dispatch?.acceptanceSpec) {
    if (milestone && proposal.targetMilestone !== milestone) throw new UserError('commandConflict')
    const mandatory = proposal.criteria.filter(item => proposal.mandatoryIds.includes(item.id))
    if (hasInstructions) for (const item of criteria) {
      const index = mandatory.findIndex(check => check.description === item.description)
      if (index < 0) throw new UserError('commandConflict')
      mandatory.splice(index, 1)
    }
  }
  const spec = AcceptanceSpecSchema.parse({ criteria, mandatoryIds: criteria.map(item => item.id), forbiddenChanges: [], targetMilestone })
  if (!code && targetMilestone === 'demo_only' && matters.length) ticket.matterAcceptanceDigest = spec.acceptanceSpecDigest
  else delete ticket.matterAcceptanceDigest
  return spec
}

/** A router may describe the criteria, but cannot override the authenticated source's original requirements. */
export function dispatchAcceptance(acceptanceSpec?: AcceptanceSpecInput, original?: AcceptanceSpec): { acceptanceSpec?: AcceptanceSpec } {
  if (original === undefined && acceptanceSpec === undefined) return {}
  const source = original === undefined ? undefined : AcceptanceSpecSchema.safeParse(original)
  if (source && (!source.success || source.data.acceptanceSpecDigest !== original?.acceptanceSpecDigest))
    throw new UserError('invalidDispatch')
  if (acceptanceSpec === undefined) return { acceptanceSpec: source?.data }
  const proposal = AcceptanceSpecSchema.safeParse(acceptanceSpec)
  if (!proposal.success) throw new UserError('invalidDispatch')
  if (source && source.data.acceptanceSpecDigest !== proposal.data.acceptanceSpecDigest) throw new UserError('commandConflict')
  return { acceptanceSpec: source?.data ?? proposal.data }
}

export interface DispatchFailure { outcome: 'denied' | 'conflict' | 'ignored'; reason: string }
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const validAuthority = (value: DelegationAuthority): boolean =>
  [value.delegationId, value.parentInstanceId, value.parentTicketId, value.parentAssignmentId, value.parentDecisionId].every(present)
  && Array.isArray(value.tools) && value.tools.every(tool => DELEGATION_TOOLS.includes(tool))
  && new Set(value.tools).size === value.tools.length
  && (value.delegatedWork === undefined || actor.safeParse(value.targetInstanceId).success
    && AcceptanceSpecDigestSchema.safeParse(value.requestHash).success && DelegatedWorkSchema.safeParse(value.delegatedWork).success)

/** Enforces the same immutable command identity, target, and terminal result across domain entry points. */
export class Dispatches {
  constructor(private readonly options: EngineOptions) {}
  private get repo() { return this.options.repo }
  private now() { return this.options.now?.() ?? new Date().toISOString() }

  /** Called before any intake write or fanout, including for unconstrained requests. */
  ingress(trigger: Trigger): boolean {
    const previous = this.repo.triggers.get(trigger.id)
    if (previous) {
      if ((previous.dispatch || trigger.dispatch) && canonical(previous) !== canonical(trigger)) throw new UserError('commandConflict')
      return true
    }
    for (const ref of trigger.threads) if (this.repo.threads.get(threadKey(ref))?.commandBinding) throw new UserError('commandThreadReserved')
    if (!trigger.dispatch) return false
    this.validate(trigger)
    if (this.repo.triggers.byCommand(trigger.source, trigger.dispatch.commandId)) throw new UserError('commandConflict')
    const ref = trigger.threads[0]!, thread = this.repo.threads.get(threadKey(ref))
    if (thread?.subscriptions.length || thread?.context?.length || thread?.pending.length || thread?.evaluating
      || this.repo.triggers.byThread(threadKey(ref)).length) throw new UserError('commandThreadReserved')
    return false
  }

  private validate(trigger: Trigger): void {
    const c = trigger.dispatch!
    dispatchRequirements(c)
    if (c.acceptanceSpec !== undefined) {
      if (c.operation !== 'new') throw new UserError('invalidDispatch')
      dispatchAcceptance(undefined, c.acceptanceSpec)
      if (trigger.source === 'jarvis' && trigger.meta.userContext) {
        const target = requestedMilestone(UserContextSchema.parse(trigger.meta.userContext))
        if (target && target !== c.acceptanceSpec.targetMilestone) throw new UserError('commandConflict')
      }
    }
    const target = c.operation !== 'new'
    if (!present(c.commandId) || !present(c.payloadHash) || !['new', 'append', 'answer', 'stop'].includes(c.operation)
      || !Array.isArray(c.expectedInitialRecipients) || c.expectedInitialRecipients.length
      || trigger.threads.length !== 1 || trigger.threads[0]!.source !== trigger.source
      || !trigger.addressed || !present(trigger.actor.id)
      || (!trigger.human && (trigger.addressed !== 'direct' || trigger.actor.source !== trigger.source))
      || (target ? !present(c.targetTicketId) || !present(c.controlPrecondition?.mandateDecisionId)
        : c.targetTicketId !== undefined || c.controlPrecondition !== undefined)
      || (c.operation === 'answer' ? !present(c.attentionId) : c.attentionId !== undefined)
      || (c.bindingRevision !== undefined && (!Number.isSafeInteger(c.bindingRevision) || c.bindingRevision < 0))) {
      throw new UserError('invalidDispatch')
    }
  }

  claim(trigger: Trigger, thread: Thread): void {
    const c = trigger.dispatch
    if (!c) return
    thread.commandBinding = { ownerSource: trigger.source, ownerCommandId: c.commandId, ownerTriggerId: trigger.id,
      payloadHash: c.payloadHash, ...(c.targetTicketId ? { allowedTicketId: c.targetTicketId } : {}) }
    this.repo.threads.save(thread)
  }

  assertOwner(trigger: Trigger): void {
    if (!trigger.dispatch) return
    this.validate(trigger)
    const binding = this.repo.threads.get(threadKey(trigger.threads[0]!))?.commandBinding
    if (!binding || binding.ownerSource !== trigger.source || binding.ownerTriggerId !== trigger.id
      || binding.ownerCommandId !== trigger.dispatch.commandId || binding.payloadHash !== trigger.dispatch.payloadHash) {
      throw new UserError('commandThreadReserved')
    }
  }

  /** An ordinary trigger cannot be used as the entry point to a batch carrying a command. */
  assertBatch(ids: readonly string[], thread?: Thread): void {
    const triggers = ids.map(id => this.repo.triggers.get(id))
    const constrained = triggers.filter(trigger => trigger?.dispatch)
    if (!constrained.length && !thread?.commandBinding) return
    if (ids.length !== 1 || constrained.length !== 1 || !constrained[0]) throw new UserError('commandBatchMixed')
    this.assertOwner(constrained[0])
    if (thread && thread.commandBinding?.ownerTriggerId !== constrained[0].id) throw new UserError('commandBatchMixed')
  }

  assertConsumptionBatch(trigger: Trigger): void {
    const thread = this.repo.threads.get(threadKey(trigger.threads[0]!))
    if (thread?.evaluating?.triggerIds.includes(trigger.id)) this.assertBatch(thread.evaluating.triggerIds, thread)
    else if (thread?.pending.includes(trigger.id)) this.assertBatch(thread.pending, thread)
    if (trigger.dispatch) this.assertOwner(trigger)
  }

  assertSubscription(ticketId: string, ref: ThreadRef): void {
    const binding = this.repo.threads.get(threadKey(ref))?.commandBinding
    if (!binding) return
    const owner = this.repo.triggers.get(binding.ownerTriggerId)
    if (!owner?.dispatch || owner.dispatch.operation === 'stop' || binding.allowedTicketId !== ticketId) {
      throw new UserError('commandThreadReserved')
    }
    this.assertOwner(owner)
  }

  bindNew(trigger: Trigger, ticketId: string): void {
    if (!trigger.dispatch) return
    this.assertOwner(trigger)
    const thread = this.repo.threads.get(threadKey(trigger.threads[0]!))!
    if (trigger.dispatch.operation !== 'new' || thread.commandBinding!.allowedTicketId) throw new UserError('commandConflict')
    thread.commandBinding!.allowedTicketId = ticketId
    this.repo.threads.save(thread)
  }

  proposal(trigger: Trigger, operation: string, ticketId?: string): string | undefined {
    const c = trigger.dispatch
    if (!c || operation === 'ignore' || operation === 'unavailable') return undefined
    const allowed = c.operation === 'new' ? 'accept' : c.operation === 'stop' ? 'stop' : 'attach'
    return operation !== allowed || (allowed !== 'accept' && ticketId !== c.targetTicketId) ? 'Command action or target does not match its immutable constraint' : undefined
  }

  admission(trigger: Trigger): DispatchFailure | undefined {
    if (!trigger.dispatch) return undefined
    if (!this.options.scope.scope(trigger).listened) return { outcome: 'denied', reason: 'sourceNotListening' }
    const thread = this.repo.threads.get(threadKey(trigger.threads[0]!))!
    const tickets = thread.subscriptions.flatMap(id => this.repo.tickets.get(id) ?? [])
    const gate = this.gate(trigger, thread, tickets)
    if (!gate.admissible || gate.strength !== 'explicit') return { outcome: 'denied', reason: 'commandNotExplicit' }
    const basis = thread.evaluating?.basis
    if (!trigger.human && basis && canonical(basis) !== canonical(gate.basis)) return { outcome: 'denied', reason: 'delegationChanged' }
    return undefined
  }

  /** Machine commands need an independent trusted proof; a permissive human or bot Policy cannot grant one. */
  gate(trigger: Trigger, thread: Thread, tickets: Ticket[], policy: Policy = this.options.policy()): GateResult {
    if (trigger.human || !trigger.dispatch) return policy.gate(trigger, thread, tickets)
    const principalId = this.options.managedCommand?.(trigger)
    if (principalId && trigger.dispatch.operation !== 'stop') {
      const basis = { via: 'autonomy' as const, source: trigger.source, scope: trigger.meta, addressed: 'direct' as const,
        commandId: trigger.dispatch.commandId, principalId }
      if (!this.revalidate({ actor: trigger.actor, basis, strength: 'explicit', scope: '', policyVersion: policy.version }))
        return { admissible: false, reason: 'mandateRevoked' }
      return { admissible: true, strength: 'explicit', basis }
    }
    const authority = this.options.delegation?.authorize(trigger)
    if (!authority || !validAuthority(authority) || trigger.actor.id !== authority.parentInstanceId
      || authority.delegatedWork && trigger.dispatch.operation === 'new' && (authority.requestHash !== trigger.dispatch.payloadHash ||
        !matchesDelegatedWork(authority.delegatedWork, authority.parentInstanceId, authority.targetInstanceId!,
          authority.parentTicketId, trigger.dispatch.acceptanceSpec?.acceptanceSpecDigest))
      || trigger.actor.source !== trigger.source || trigger.addressed !== 'direct') return { admissible: false, reason: 'delegationUnverified' }
    return { admissible: true, strength: 'explicit', basis: { via: 'delegation', source: trigger.source, scope: trigger.meta,
      addressed: 'direct', delegation: structuredClone(authority) } }
  }

  /** Delegated mandates are revalidated by their trusted owner, never by the human sender list. */
  revalidate(mandate: Mandate): boolean {
    if (mandate.basis.via === 'autonomy') {
      const { source, commandId, principalId } = mandate.basis
      const trigger = source && this.repo.triggers.byCommand(source, commandId)
      return !!trigger && !trigger.human && mandate.strength === 'explicit' && trigger.actor.id === mandate.actor.id
        && trigger.actor.source === mandate.actor.source && this.options.managedCommand?.(trigger) === principalId
        && this.options.policy().revalidate({ ...mandate, actor: { source, id: principalId } })
    }
    if (mandate.basis.via !== 'delegation') return this.options.policy().revalidate(mandate)
    const { delegation, source } = mandate.basis
    return mandate.strength === 'explicit' && validAuthority(delegation) && mandate.actor.source === source
      && mandate.actor.id === delegation.parentInstanceId && this.options.delegation?.revalidate(mandate) === true
  }

  control(trigger: Trigger): DispatchFailure | undefined {
    const c = trigger.dispatch
    if (!c?.targetTicketId) return undefined
    const ticket = this.repo.tickets.get(c.targetTicketId)
    if (!ticket) return { outcome: 'conflict', reason: 'unknownTarget' }
    if (ticket.decisionId !== c.controlPrecondition?.mandateDecisionId) return { outcome: 'conflict', reason: 'mandateChanged' }
    const managed = !trigger.human && c.operation !== 'stop' && this.options.managedCommand?.(trigger)
    if (managed) {
      const owner = ticket.mandate.basis.via === 'autonomy' ? ticket.mandate.basis.principalId : ticket.mandate.actor.id
      if (ticket.mandate.actor.source !== trigger.source || owner !== managed || ticket.mandate.strength !== 'explicit'
        || ticket.mandate.basis.via === 'delegation') return { outcome: 'denied', reason: 'delegationTargetMismatch' }
    } else if (!trigger.human) {
      const authority = this.options.delegation?.authorize(trigger)
      if (!authority || ticket.mandate.basis.via !== 'delegation' || ticket.mandate.actor.source !== trigger.source
        || ticket.mandate.actor.id !== trigger.actor.id || canonical(authority) !== canonical(ticket.mandate.basis.delegation)) {
        return { outcome: 'denied', reason: 'delegationTargetMismatch' }
      }
    }
    const resumesCompleted = this.options.resumeCompletedCommands === true && (trigger.human || !!managed) && c.operation === 'append'
      && ticket.ended?.outcome === 'completed' && ticket.ended.by !== 'human'
    if (!liveTicket(ticket) && !resumesCompleted) return { outcome: c.operation === 'stop' ? 'ignored' : 'conflict', reason: 'targetEnded' }
    if (!this.revalidate(ticket.mandate)) return { outcome: 'denied', reason: 'mandateRevoked' }
    if (c.operation === 'answer' && (!ticket.attention || ticket.attention.id !== c.attentionId || ticket.attention.answeredBy)) {
      return { outcome: 'conflict', reason: 'attentionChangedOrAnswered' }
    }
    return undefined
  }

  answer(trigger: Trigger): void {
    const c = trigger.dispatch
    if (c?.operation !== 'answer') return
    const ticket = this.repo.tickets.get(c.targetTicketId!)!
    ticket.attention!.answeredBy = { commandId: c.commandId, triggerId: trigger.id, at: this.now() }
    this.repo.tickets.save(ticket)
  }

  receipt(trigger: Trigger): ConsumptionReceipt | undefined {
    const receipt = this.repo.triggers.disposition(trigger.id)?.consumption
    if (receipt && (receipt.commandId !== trigger.dispatch?.commandId || receipt.payloadHash !== trigger.dispatch.payloadHash)) throw new UserError('commandConflict')
    return receipt
  }

  commit(trigger: Trigger, result: { outcome: ConsumptionOutcome; decisionId?: string; ticketId?: string; inputId?: string; reason?: string }): ConsumptionReceipt | undefined {
    const c = trigger.dispatch
    if (!c) return undefined
    const previous = this.receipt(trigger)
    if (previous) return previous
    const disposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const receipt: ConsumptionReceipt = { commandId: c.commandId, payloadHash: c.payloadHash, triggerId: trigger.id,
      outcomeRevision: 1, at: this.now(), ...result, ...(c.attentionId ? { attentionId: c.attentionId } : {}) }
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, consumption: receipt })
    return receipt
  }

  attempt(trigger: Trigger, operation: string, ticketId: string | undefined, reason: string): void {
    const disposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const attempt = { operation, ...(ticketId ? { targetTicketId: ticketId } : {}), reason, at: this.now() }
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, dispatchAttempts: [...disposition.dispatchAttempts ?? [], attempt] })
  }

  lookup(triggerId: string): CommandReceipt | undefined {
    const trigger = this.repo.triggers.get(triggerId), c = trigger?.dispatch
    if (!trigger || !c) return undefined
    const consumption = this.receipt(trigger)
    return { triggerId, commandId: c.commandId, payloadHash: c.payloadHash, status: consumption?.outcome ?? 'pending',
      ...(consumption ? { consumption } : {}) }
  }
}
