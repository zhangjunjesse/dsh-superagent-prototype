/** Internal delegation admission. The Engine owns all command, evaluation and ticket state. */
import type { AssessorHost } from '../app/assessment.ts'
import { DecisionLedger, evaluateTaskRiskProfile, ScopedRouter } from '../app/scoped-router.ts'
import type { Store } from '../app/store.ts'
import { key, reasonText, type Candidate, type Engine, type Trigger } from '../core/index.ts'
import { requestedMilestone } from '../core/dispatch.ts'
import { fingerprint, UserContextSchema } from '../jarvis-gateway/contracts.ts'
import { delegationTaskContext } from '../sources/delegation-context.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { DelegationRequest } from './delegation-contract.ts'

/** Reference into the authenticated submit. The original source, every ancestor, subsequent
 * human input and exact handoff contract stay on that submit and the Engine's Trigger. */
export interface DelegationBrief {
  readonly requirementRef: string
  readonly originalTriggerId: string
  readonly title: string
  readonly scope: string
}

/** Check a parsed parent envelope against its immutable saved command, never against a model summary. */
export function verifyOriginalRequirementRef(request: DelegationRequest, payloadHash: string): DelegationBrief | undefined {
  const context = request.taskContext, source = context?.source, origin = source?.origin
  if (request.operation !== 'submit' || !request.text?.trim() || request.questionId || request.inputContext
    || !context || context.researchSource || context.strength !== 'explicit' || !context.scope.trim()
    || !source?.human || source.kind !== 'jarvis' || source.actor.source !== 'jarvis' || !source.text.trim()
    || !origin || source.actor.id !== origin.principalId || !origin.originalMessage.includes(source.text)
    || request.lineage?.some(link => link.strength !== 'explicit')
    || context.sourceInputs?.some(input => input.source.kind !== 'jarvis' || input.source.actor.source !== 'jarvis')
    || fingerprint(request) !== payloadHash) return
  // A legacy title alone does not specify this department's job. On the pull protocol
  // explicit assignments can omit the routing note, including on a later handoff.
  if (!context.assignment.trim() && !context.materialMode && !request.lineage?.length
    && !source.userContext?.requirements && !source.userContext?.requirementsBatch?.length && context.scope !== source.text) return
  return Object.freeze({ requirementRef: payloadHash, originalTriggerId: source.triggerId, title: request.text, scope: context.scope })
}

/** Examine the original request and user-selected constraints, never a routing note or model-supplied flags. */
export function internalTaskRiskInput(trigger: Trigger) {
  if (trigger.dispatch?.operation !== 'new' || !['jarvis', 'delegation'].includes(trigger.source)) return
  const delegated = delegationTaskContext(trigger)
  const source = delegated?.source
  if (trigger.source === 'delegation' && source?.kind !== 'jarvis') return
  const text = source?.origin?.originalMessage ?? source?.text ??
    (typeof trigger.meta.originalMessage === 'string' ? trigger.meta.originalMessage : trigger.text)
  const context = source?.userContext ?? (trigger.source === 'jarvis' && trigger.meta.userContext
    ? UserContextSchema.parse(trigger.meta.userContext) : undefined)
  const followups = delegated?.sourceInputs ?? []
  const contexts = [context, ...followups.map(item => item.source.userContext)]
  const requirements = contexts.flatMap(item => item?.requirementsBatch ?? (item?.requirements ? [item.requirements] : []))
  return { text: [text, ...followups.map(input => input.source.origin?.originalMessage ?? input.source.text),
    ...contexts.flatMap(item => item?.tags?.map(tag => tag.contextText) ?? []),
    ...requirements.flatMap(item => [item.scope, item.acceptanceCriteria, item.rework?.reason])].join('\n'),
    requirePlan: requirements.some(item => item.rework?.requiresPlan),
    production: trigger.dispatch.acceptanceSpec?.targetMilestone === 'deployed_prod'
      || contexts.some(item => requestedMilestone(item) === 'deployed_prod') }
}

/** A single owner per receiving Engine. Recheck the topology, sources, admission hold
 * and durable command after the asynchronous catalog lookup, in the acceptance transaction. */
export class DeterministicAdmission {
  sources?: Pick<SourceRegistry, 'instance'>
  constructor(private readonly config: { instanceId: string; delegationTargets?: readonly unknown[] },
    private readonly store: Store, private readonly engine: Engine,
    private readonly original: (trigger: Trigger) => DelegationBrief | 'unauthorized' | undefined) {}

  /** A report-only local plan must reach the same result owner as a child report, even without a PR or matter. */
  bindPlanReview(): void {
    const router = this.engine.router.requests
    if (!(router instanceof ScopedRouter)) return
    const options = this.engine['options'], owner = options.resultReview
    if (owner) options.resultReview = { ...owner, reviewLocal: ticket =>
      owner.reviewLocal?.(ticket) || router.awaitingDesign(ticket) }
  }

  isInternalLeaf(): boolean {
    const childNodes = this.config.delegationTargets ?? []
    const settings = this.store.settings()
    const enabled = (id: string) => this.sources?.instance(id, settings)?.enabled ?? settings.sources[id]?.enabled
    const hasExternalSources = enabled('github') || enabled('feishu')
    return childNodes.length === 0 && !hasExternalSources && !settings.paused
  }

  /** Evals releases its assessor in the same transaction as the original decision,
   * before Tickets.create. Never invent an assignment for a rejected decision. */
  recordRouterDecision(evalId: string): void {
    const decision = this.store.decisions.get(key('decision', evalId))
    if (!decision || decision.audit?.admission === 'deterministic' || decision.triggerIds.length !== 1) return
    const trigger = this.store.triggers.get(decision.triggerIds[0]!)
    if (trigger?.dispatch?.operation !== 'new') return
    const workRef = trigger.source === 'jarvis' ? trigger.meta.workRef
      : trigger.source === 'delegation' ? trigger.meta.delegationId : undefined
    if (typeof workRef !== 'string' || !workRef) return
    const router = this.engine.router.requests
    if (router instanceof ScopedRouter && router.ownsDispatch(workRef, evalId)) return
    const decisionLedger = new DecisionLedger(this.store, this.config.instanceId)
    if (decisionLedger.dispatch(workRef, decision.id)) return
    decisionLedger.append(workRef, { id: decision.id, kind: 'dispatch', ...(decision.ticketId && { ticketId: decision.ticketId }),
      outcome: decision.kind === 'accept' ? 'accepted' : decision.kind === 'unavailable' ? 'deferred' : 'rejected',
      summary: decision.mandate?.scope.trim() || reasonText(decision.reason).trim() || trigger.text })
  }

  /** A delivered or interrupted evaluation already belongs to the router's recovery protocol. */
  accept(candidate: Candidate, selectTarget?: AssessorHost['selectTarget']): boolean {
    const trigger = candidate.triggers[0], evaluation = candidate.thread.evaluating
    if (!trigger || candidate.triggers.length !== 1 || candidate.strength !== 'explicit'
      || evaluation?.basis.via !== 'delegation' || evaluation.delivered || evaluation.pausedAt
      || trigger.human || trigger.channel || trigger.source !== 'delegation' || trigger.actor.source !== 'delegation'
      || trigger.dispatch?.operation !== 'new' || !trigger.meta.requirementRef) return false
    const workRef = evaluation.basis.delegation.delegationId
    const risk = internalTaskRiskInput(trigger)
    if (!risk || evaluateTaskRiskProfile(risk).firstStage === 'planning') return false
    return this.store.atomic(() => {
      if (this.engine.candidate(trigger.id)?.evalId !== candidate.evalId) return true
      if (!this.isInternalLeaf()) return false
      const brief = this.original(trigger)
      // Like a stale evaluation, a revoked command must neither start work nor
      // fall through to a Router card. Temporary admission holds still retry.
      if (brief === 'unauthorized') return true
      if (!brief || brief.title !== trigger.text || brief.requirementRef !== trigger.meta.requirementRef
        || brief.requirementRef !== trigger.dispatch?.payloadHash
        || workRef !== trigger.meta.delegationId) throw new Error('无法核对原始要求或委派权限，请检查这次交办。')
      const run = () => this.engine.decide(trigger.id, { kind: 'accept', evalId: candidate.evalId,
        title: brief.title, name: 'delegated-work', scope: brief.scope, reason: { code: 'explicitRouted' },
        audit: { admission: 'deterministic', originalTriggerId: brief.originalTriggerId, requirementRef: brief.requirementRef } })
      const decision = selectTarget ? selectTarget(trigger.id, undefined, run) : run()
      // A policy change can requeue this exact trigger. Only a committed accept owns an assignment.
      if (decision.kind === 'accept') {
        const ticket = decision.ticketId && this.store.tickets.get(decision.ticketId)
        if (!ticket || ticket.origin.triggerId !== trigger.id || !ticket.assignments[0])
          throw new Error('未能核对这次委派的工单，请重试。')
        const spec = trigger.dispatch?.acceptanceSpec
        if (spec && (fingerprint(ticket.acceptanceSpec ?? null) !== fingerprint(spec)
          || fingerprint(ticket.assignments[0].acceptanceSpec ?? null) !== fingerprint(spec)))
          throw new Error('这次交办的验收要求已变化，请核对原始要求。')
        const decisionLedger = new DecisionLedger(this.store, this.config.instanceId)
        decisionLedger.append(workRef, { id: decision.id, kind: 'dispatch', outcome: 'accepted',
          summary: brief.title, ticketId: ticket.id, assignmentId: ticket.assignments[0].id })
      }
      return true
    })
  }
}
