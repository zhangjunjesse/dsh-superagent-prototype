import { delegatedDocumentHandoff, documentWork, delegatedWorkOf } from '../core/delegated-work.ts'
/** Only a trusted observer of the original jobs may supply business observations.
 * Worker summaries, arbitrary attachments and shell exit codes are never input. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { requiresPersistedDesignReview } from '../app/scoped-router.ts'
import { buildAssetManifest, buildProjectProfile, verifyAssetManifest, type ProjectProfileInput } from '../app/project-profile.ts'
import { latestAssignment, liveTicket, reportReference, type Assignment, type ResultReview, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { BusinessPlanSchema, BusinessStepSchema, fingerprint, UserContextSchema, type GatewayVerification, type MatterRequirements } from '../jarvis-gateway/contracts.ts'
import { requiresMaterialProof, verifyHostAttestedConstraints, type TaskArtifactHost } from './task-files.ts'
import type { ArtifactReference } from './artifact-contract.ts'
import type { TaskMaterialBundle } from './task-materials.ts'
import { isPullTicket } from './pull-policy.ts'
import { AcceptanceSpecSchema, revalidateCandidate, type AcceptanceSpec, type CandidateBinding, type CurrentRemoteState } from '../core/acceptance-spec.ts'
import { completionContext, hasPendingWork, recordCompletionEvidence, reportOnly, stageContext, type CompletionFacts, type CompletionPolicy } from '../core/completion-policy.ts'
import { matchesReviewReport } from '../core/result-reviews.ts'
import { milestoneFor, requestedMilestone } from '../core/dispatch.ts'
import { requestDynamicVerification, type ReleaseApproval } from '../core/join-barrier.ts'
import { businessReviewOnly, candidateProfile, checkObservedPull, diffIdentity, evaluateStage, historicalPullDiff, incompleteDiff, requireStageAcceptance,
  revalidateStageCandidate, verifiedGateReceipt,
  type CandidateObservation, type StageObservation, type VerificationTarget, type VerifiedGateReceipt } from '../core/stage.ts'
import { bindPreflightObserver } from './pr-preflight.ts'

const text = BusinessStepSchema.shape.id
const producer = z.strictObject({ instanceId: text, ticketId: text, assignmentId: text })
export type BusinessProducer = z.infer<typeof producer>
export interface BusinessQuery {
  workRef: string; ticketId: string; decisionId: string; assignmentId: string; reviewId: string; evidenceRef: string
  requirements: MatterRequirements; producers: BusinessProducer[]
}
export interface StageQuery {
  phase?: 'preflight' | 'verification'
  codeCoordinates?: TaskMaterialBundle['codeCoordinates']
  projectProfile?: ProjectProfileInput
  ticketId: string; decisionId: string; assignmentId: string; reviewId: string; evidenceRef: string
  context: string; revision: number; producers: BusinessProducer[]
  acceptanceSpec?: AcceptanceSpec; completionPolicy?: CompletionPolicy; targets?: readonly VerificationTarget[]
}
export interface StageResponse {
  queryDigest: string
  observation: StageObservation
  sources: BusinessProducer[]
  completion?: CompletionFacts
}
/** The same trusted job reader may supply PR and publication facts. This channel is never a model tool. */
export interface BusinessObserver extends VerificationHost {
  (query: BusinessQuery): Promise<unknown>
  observeStage?(query: StageQuery): Promise<StageResponse>
}

/** In-process observers expose observeStage. Across IPC the same owner receives
 * phase-tagged queries on the existing private businessEvidence channel. */
export async function readStageObservation(observer: BusinessObserver, query: StageQuery): Promise<StageResponse> {
  const input = structuredClone(query)
  const response = structuredClone(observer.observeStage ? await observer.observeStage(input)
    : await Reflect.apply(observer, undefined, [input]))
  if (!response || typeof response !== 'object' || !('queryDigest' in response) || response.queryDigest !== fingerprint(query)
    || !('observation' in response) || !response.observation || typeof response.observation !== 'object'
    || !('sources' in response) || !z.array(producer).safeParse(response.sources).success)
    throw new Error('本次工作还缺少可核实的验证记录，或验收要求已经变化。')
  return response as StageResponse
}

type AssetVerificationMode = 'refresh' | 'merge' | 'deploy_preflight' | 'complete'
const missingAssets = '请先提供构建和发布后的静态文件清单。'

/** Keep the old file count and digest across empty observations, including
 * legacy lists that expanded renames. Only a checked refresh can upgrade them. */
function retainPriorDiffs(ticket: Ticket, review: ResultReview) {
  for (const prior of review.verification?.observation.candidates ?? []) {
    if (prior.changedFilePaths === undefined && prior.pull.changedFilePaths === undefined) continue
    const id = diffIdentity(prior)
    const history = review.candidateDiffs ??= {}
    const saved = history[id]
    if (saved === null || typeof saved === 'object' && 'renames' in saved) continue
    try {
      history[id] = historicalPullDiff(ticket, prior)
    } catch (error) {
      if (!(error instanceof Error) || error.message !== incompleteDiff) throw error
      history[id] = null
    }
  }
}

function verifyCandidateAssets(ticket: Ticket, candidate: CandidateObservation, { binding, changedFilePaths, production }: ReturnType<typeof checkObservedPull>,
  mode: AssetVerificationMode = 'refresh'): void {
  const fixed = candidateProfile(ticket, candidate.target), observed = candidate.projectProfile
  if (fixed && observed && (fixed.projectId !== observed.projectId || fixed.environment && fixed.environment !== observed.environment
    || fixed.changedFiles && observed.changedFiles && !isDeepStrictEqual(new Set(fixed.changedFiles), new Set(observed.changedFiles))))
    throw new Error('项目、发布环境或改动清单与原任务不一致。')
  const pairs = [fixed?.assetSnapshots, observed?.assetSnapshots, candidate.assetManifest].filter(pair => pair !== undefined)
  const productionGoal = ticket.acceptanceSpec?.targetMilestone === 'deployed_prod'
  const postDeploy = candidate.released?.action === 'deploy'
    || (mode === 'complete' && productionGoal && ticket.completionPolicy?.mode !== 'stage_handoff')
  const declared = [...fixed?.assetManifest ?? [], ...observed?.assetManifest ?? []]
  try {
    // Project files extend the asset checks, never the independently counted PR entries.
    const changedFiles = [...new Set([...changedFilePaths, ...fixed?.changedFiles ?? [], ...observed?.changedFiles ?? []])]
    const required = new Set([...declared, ...buildAssetManifest(changedFiles)])
    if (!required.size && !pairs.length) return
    // Only the current candidate can attest what is live. Profile snapshots
    // still have to agree with the build, but cannot replace that observation.
    if (postDeploy && (!candidate.assetManifest?.build || !candidate.assetManifest.deployed)) throw new Error(missingAssets)
    if (!pairs.length) {
      if (mode === 'deploy_preflight') throw new Error(missingAssets)
      return
    }
    const first = pairs[0]!.build
    const profile = buildProjectProfile({ ...fixed, ...observed,
      projectId: fixed?.projectId ?? observed?.projectId ?? first.projectId,
      environment: production ? 'production' : fixed?.environment ?? observed?.environment ?? first.environment,
      repoId: binding.repoId, baseSha: binding.baseSha, headSha: binding.headSha, changedFiles })
    for (const pair of pairs) {
      verifyAssetManifest(profile, pair.build, pair.build)
      if (pair.deployed !== undefined) verifyAssetManifest(profile, pair.build, pair.deployed)
      if (pair.build !== first) verifyAssetManifest(profile, first, pair.build)
      const sources = new Set(pair.build.files.map(file => file.source))
      for (const path of required) if (!sources.has(path)) throw new Error(missingAssets)
    }
  } catch (cause) {
    const message = !postDeploy && !pairs.length && mode === 'deploy_preflight'
      ? '请先提供本次构建的静态文件清单。' : missingAssets
    throw new Error(message, { cause })
  }
}

// The trusted adapter reads original events from completed jobs. It cannot
// submit the plan here or choose which criterion represents production.
const observation = BusinessStepSchema.extend({
  jobId: text, version: text, observed: text, evidence: text, producer,
  frontendVersion: text.optional(), backendVersion: text.optional(), requestRef: text.optional(), responseRef: text.optional(),
  outcome: z.enum(['passed', 'failed', 'untested']),
})
const observationSet = z.strictObject({
  queryDigest: z.string().length(64), version: text,
  jobs: z.array(z.strictObject({ id: text, producer, workRef: text, matterId: text, requirementsRevision: text, version: text,
    environment: text, production: z.boolean().optional(), finished: z.literal(true), operations: z.array(observation).min(1).max(500) })).min(1).max(500),
})
type Assessment = Omit<GatewayVerification, 'reportRef'>
const results = family<{ ticketId: string; assignmentId: string; assessedAt: string; binding: string; assessment: Assessment; observations: unknown; reportRef?: string }, [string]>('process-delegation:business-results:')
const same = (a: BusinessProducer, b: BusinessProducer) => a.instanceId === b.instanceId && a.ticketId === b.ticketId && a.assignmentId === b.assignmentId

export function assessBusiness(query: BusinessQuery, raw: unknown): Assessment {
  const { workRef, requirements: { matterId, requiredChecks, targetMilestone, requirementsRevision } } = query
  const base = { workRef, matterId, targetMilestone, requirementsRevision, requiredChecks }
  const incomplete = { ...base, outcome: 'incomplete' as const, checks: [] }
  const original = BusinessPlanSchema.safeParse(query.requirements.plan)
  const parsed = observationSet.safeParse(raw)
  if (!original.success || !parsed.success || parsed.data.queryDigest !== fingerprint(query)
    || !requiredChecks.length || new Set(requiredChecks).size !== requiredChecks.length) return incomplete
  const plan = original.data, { version, jobs } = parsed.data
  const ids = plan.checks.map(step => step.id)
  const metered = new Set(plan.modelChecks)
  if (metered.size !== (plan.modelChecks?.length ?? 0) || metered.size && (!plan.version ||
    [...metered].some(id => id === plan.productionCheckId || !plan.checks.some(step => step.id === id && step.channel === 'browser'))))
    return incomplete
  const positions = new Map(ids.map((id, index) => [id, index]))
  if (plan.requirementsRevision !== requirementsRevision || plan.version && plan.version !== version
    || positions.size !== ids.length || !requiredChecks.every(id => positions.has(id))
    || milestoneFor(targetMilestone) === 'deployed_prod' && !plan.productionTarget
    || plan.productionTarget && !plan.productionCheckId
    || plan.productionCheckId && !positions.has(plan.productionCheckId)) return incomplete

  const excluded = new Set(query.requirements.rework?.excluded)
  const jobIds = new Set<string>(), evidence = new Set<string>(), traces = new Map<string, string>()
  const checks: Assessment['checks'] = []
  for (const job of jobs) {
    if (excluded.has(fingerprint(['job', [job.producer.instanceId, job.id]]))) return incomplete
    if (jobIds.has(job.id) || job.workRef !== workRef || job.matterId !== matterId || job.requirementsRevision !== requirementsRevision
      || job.version !== version || !query.producers.some(p => same(p, job.producer))) return incomplete
    // The designated production check must run on the pinned deployment.
    // Other SOP work (for example an isolated audit) need not use production.
    const target = plan.productionTarget
    if (target && (job.operations.some(op => op.id === plan.productionCheckId) || job.production || job.environment === target.environment)
      && (job.production !== true || job.environment !== target.environment)) return incomplete
    jobIds.add(job.id)
    let prior = -1
    for (const op of job.operations) {
      if (excluded.has(fingerprint(['evidence', op.evidence]))) return incomplete
      const index = positions.get(op.id)
      if (index === undefined || index <= prior || checks[index] || evidence.has(op.evidence)
        || op.jobId !== job.id || op.version !== version || !same(op.producer, job.producer)) return incomplete
      prior = index
      evidence.add(op.evidence)
      const step = plan.checks[index]!
      if (metered.has(step.id) && (job.environment !== 'isolated-browser' || job.production !== false ||
        !/^test-[a-f0-9]{64}$/.test(job.id) || !/^model-[a-f0-9]{64}$/.test(op.evidence))) return incomplete
      if (op.producer.instanceId !== step.instanceId || op.sopRevision !== step.sopRevision
        || op.channel !== step.channel || op.role !== step.role || op.entry !== step.entry
        || op.action !== step.action || op.expected !== step.expected) return incomplete
      if (op.channel === 'browser' && (op.frontendVersion !== version || op.backendVersion !== version
        || !op.requestRef || !op.responseRef)) return incomplete
      // Multiple assertions may refer to one request in a single trace, but
      // independent jobs must never borrow another job's browser traffic.
      for (const ref of [op.requestRef, op.responseRef]) {
        if (!ref) continue
        if (traces.has(ref) && traces.get(ref) !== job.id) return incomplete
        traces.set(ref, job.id)
      }
      const { producer: actor, ...detail } = op
      const outcome = op.outcome === 'passed' && op.observed !== op.expected ? 'failed' : op.outcome
      checks[index] = { ...detail, producer: actor.instanceId, ticketId: actor.ticketId,
        assignmentId: actor.assignmentId, environment: job.environment,
        ...(job.production !== undefined && { production: job.production }), outcome }
    }
  }
  if (evidence.size !== ids.length) return incomplete
  return { ...base, plan, requiredChecks: ids, checks, outcome: checks.some(c => c.outcome === 'failed') ? 'failed'
    : checks.some(c => c.outcome !== 'passed') ? 'incomplete' : 'passed' }
}

export interface VerificationHost extends TaskArtifactHost {
  /** Resolve the complete registered bundle, never paths supplied in a review or report. */
  verificationOutputs?(binding: BusinessProducer): ArtifactReference[]
}

/** Verify each actual producer independently, including a local report without a business plan. */
export function verifyProducerConstraints(host: VerificationHost, ticket: Ticket, assignment: Assignment,
  producers: () => BusinessProducer[]) {
  if (!host.constraintsRequired && !host.verifyHostAttestedConstraints && !host.mustNotTouch
    && !host.materialGrants?.verifyHostAttestedConstraints) return
  const owner = { instanceId: host.instanceId ?? '', ticketId: ticket.id, assignmentId: assignment.id }
  const bindings = producers()
  // A parent that requires the original cannot accept an unconstrained child as a substitute.
  const required = requiresMaterialProof(host, owner)
  for (const binding of bindings.length ? bindings : [owner]) {
    const outputs = host.verificationOutputs?.(binding)
    if (outputs && !outputs.every(output => same(binding, output))) throw new Error('成果与本次交办的工作不符，请核对原件。')
    verifyHostAttestedConstraints(host, { ...binding, stage: 'verification', outputs, constraintsRequired: required })
  }
}

/** The original review owns the conclusion. Recovery and both gateway delivery paths read that same record. */
export class BusinessVerification {
  requireDesignApproval: (ticket: Ticket) => void = ticket => {
    const work = delegatedWorkOf(ticket)
    if (ticket.acceptanceSpec?.targetMilestone === 'deployed_prod' || !documentWork(work) &&
      (work?.requiresDesignReview || requiresPersistedDesignReview(this.store, ticket, this.materials?.instanceId)))
      throw new Error('无法核对独立评审结果，暂时不能合并或上线。')
  }
  constructor(private readonly store: Store, private readonly observer: BusinessObserver | undefined,
    private readonly producers: (ticket: Ticket) => BusinessProducer[],
    private readonly materials: VerificationHost | undefined = observer) {
    bindPreflightObserver(store, observer)
  }
  scope(ticket: Ticket) {
    const original = this.matterScope(ticket)
    if (original) return original
    // reviewLocal uses this same predicate before a ready report can bypass its owner.
    const host = this.materials, assignment = latestAssignment(ticket)
    const required = host && assignment && requiresMaterialProof(host, {
      instanceId: host.instanceId ?? '', ticketId: ticket.id, assignmentId: assignment.id,
    })
    if (ticket.acceptanceSpec || ticket.joinBarrier || ticket.completionPolicy && !reportOnly(ticket.completionPolicy) || required || host?.mustNotTouch)
      return { workRef: undefined, items: [] as MatterRequirements[] }
  }
  private matterScope(ticket: Ticket) {
    if (!isPullTicket(this.store, ticket)) return
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    if (origin?.source !== 'jarvis') return
    const ids = [...new Set([ticket.origin.triggerId, ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])])]
    const scopes = new Map<string, MatterRequirements>()
    const automated = new Set<string>(), revisions = new Map<string, string>()
    for (const id of ids) {
      const trigger = id === ticket.origin.triggerId ? origin : this.store.triggers.get(id)
      if (trigger?.source !== 'jarvis') continue
      const meta = trigger.meta as Record<string, unknown> | undefined
      if (!meta?.userContext) continue
      const context = UserContextSchema.parse(meta.userContext)
      const items = context.requirementsBatch ?? (context.requirements ? [context.requirements] : [])
      const established = scopes.size > 0
      for (const item of items) {
        const prior = scopes.get(item.matterId)
        if (established && !prior) throw new Error('原工单关联的事项不一致')
        const revision = item.matterId + ':' + item.requirementsRevision
        const digest = fingerprint(item)
        if (revisions.has(revision) && revisions.get(revision) !== digest)
          throw new Error('同一事项修订的验收计划发生变化')
        revisions.set(revision, digest)
        if (item.plan !== undefined || item.rework?.requiresPlan) automated.add(item.matterId)
        scopes.set(item.matterId, item)
      }
    }
    // A later revision can restore a missing plan. Never substitute an earlier
    // revision's successful observations for that latest revision.
    for (const id of automated) if (scopes.get(id)?.plan === undefined)
      throw new Error('原工单安排了自动检查，请先核对新要求对应的检查项目。')
    const workRef = (origin.meta as Record<string, unknown> | undefined)?.workRef
    if (scopes.size && typeof workRef === 'string') return { workRef, items: [...scopes.values()] }
  }
  private queries(ticket: Ticket, assignment: Assignment) {
    const scope = this.matterScope(ticket)
    if (!scope) return
    const review = assignment.resultReviews?.at(-1)
    if (!review) throw new Error('必须按原验收标准复核本次报告')
    // All scoped work still needs the original review. Only an explicit plan
    // authorizes an observer query. Keep the original batch identity for retries.
    const planned = scope.items.filter(item => item.plan !== undefined)
    const manual = scope.items.filter(item => item.plan === undefined)
    const producers = planned.length ? this.producers(ticket) : []
    const queries = planned.map(requirements => ({ workRef: scope.workRef, requirements, ticketId: ticket.id,
      decisionId: ticket.decisionId, assignmentId: assignment.id, reviewId: review.id, evidenceRef: review.evidenceRef, producers }))
    return { workRef: scope.workRef, batch: scope.items.length > 1, queries, manual }
  }
  // Preserve existing single-matter keys. All members of a batch share the review but own different evidence.
  private recordKey(query: BusinessQuery, batch: boolean) {
    return results(batch ? fingerprint([query.reviewId, query.requirements.matterId]) : query.reviewId)
  }
  private stageQuery(ticket: Ticket, assignment: Assignment): StageQuery | undefined {
    // Older tickets could carry a matching business digest despite a Git
    // milestone, or even lack an acceptance snapshot altogether. Re-check
    // the original request and any updated matter before taking a shortcut.
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    const initial = origin?.source === 'jarvis' && origin.meta.userContext
      ? requestedMilestone(UserContextSchema.parse(origin.meta.userContext)) : undefined
    const scope = this.matterScope(ticket)
    const current = scope && requestedMilestone({ requirementsBatch: scope.items, targetMilestone: initial })
    const target = current ?? initial
    if (target && target !== 'demo_only' && target !== ticket.acceptanceSpec?.targetMilestone
      || assignment.acceptanceSpec && !ticket.acceptanceSpec)
      throw new Error('原事项需要核对拉取请求及对应版本，请先按原目标重新验证。')
    const handoff = delegatedDocumentHandoff(ticket, assignment)
    if (handoff) {
      if (evaluateStage(ticket)?.status !== 'approved') throw new Error('本次文档和评审记录已变化。')
      return
    }
    if (businessReviewOnly(ticket) || !ticket.acceptanceSpec && !ticket.joinBarrier
      && !ticket.completionPolicy?.deliverables.length && ticket.completionPolicy?.mode !== 'stage_handoff') return
    const review = assignment.resultReviews?.at(-1)
    if (!review) throw new Error('请先提交本次工作结果，再核对验证记录。')
    if (review.stageContext !== stageContext(ticket)) throw new Error('工作要求已经变化，请先重新提交工作结果。')
    let acceptanceSpec: AcceptanceSpec | undefined
    if (ticket.acceptanceSpec) {
      const { criteria, mandatoryIds, forbiddenChanges, targetMilestone, acceptanceSpecDigest } = AcceptanceSpecSchema.parse(ticket.acceptanceSpec)
      if (acceptanceSpecDigest !== assignment.acceptanceSpec?.acceptanceSpecDigest) throw new Error('原验收要求已经变化。')
      acceptanceSpec = { criteria, mandatoryIds, forbiddenChanges, targetMilestone, acceptanceSpecDigest }
    }
    return { phase: 'verification', projectProfile: ticket.projectProfile,
      ticketId: ticket.id, decisionId: ticket.decisionId, assignmentId: assignment.id, reviewId: review.id,
      evidenceRef: review.evidenceRef, context: completionContext(ticket), revision: review.verificationRevision ?? 0,
      ...(assignment.verificationCandidates?.length && { codeCoordinates: assignment.verificationCandidates.map(
        ({ repoId, baseSha, headSha, prNumber }) => ({ repoId, baseSha, headSha, prNumber })) }),
      producers: this.producers(ticket), acceptanceSpec, completionPolicy: ticket.completionPolicy, targets: ticket.joinBarrier }
  }

  private async refreshStage(ticketId: string, assignmentId: string, reviewId: string, mode: AssetVerificationMode = 'refresh') {
    const read = () => {
      const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
      const review = assignment?.resultReviews?.at(-1)
      if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || review?.id !== reviewId)
        throw new Error('原指派或报告已变更')
      return { ticket, assignment, review, query: this.stageQuery(ticket, assignment) }
    }
    // Retire the previous authorization before I/O. A timeout, crash or late response cannot restore it.
    const query = this.store.atomic(() => {
      const { ticket, assignment, review, query } = read()
      if (!query) return
      if (review.decision || !matchesReviewReport(assignment, review) || assignment.report?.state !== 'waiting')
        throw new Error('本次工作报告已经变化。')
      query.revision++
      review.verificationRevision = query.revision
      delete ticket.completionEvidence
      this.store.tickets.save(ticket)
      return query
    })
    if (!query) return
    if (!this.observer) throw new Error('本次工作还缺少可核实的验证记录。')
    const digest = fingerprint(query)
    const response = await readStageObservation(this.observer, query)
    this.store.atomic(() => {
      const { ticket, assignment, review, query: latest } = read()
      if (!latest || review.decision || fingerprint(latest) !== digest || response.queryDigest !== digest
        || !matchesReviewReport(assignment, review) || assignment.report?.state !== 'waiting')
        throw new Error('验收要求、执行方或报告已经变化，请重新验证。')
      const { observation, sources, completion } = response
      if (!sources.every(source => query.producers.some(current => same(source, current))))
        throw new Error('验证结果来自其他工作，请核对执行记录。')
      // A continuation may leave several completed jobs for one department. The observer must
      // identify the one it read, not return the entire history as proof of a verdict.
      const from = (id: string) => sources.filter(source => source.instanceId === id).length === 1
      if (observation.demo && !from(observation.demo.qaInstanceId)) throw new Error('缺少演示的独立测试记录。')
      retainPriorDiffs(ticket, review)
      const diffs = { ...review.candidateDiffs }
      const verifiedGateReceipts: VerifiedGateReceipt[] = []
      for (const candidate of observation.candidates ?? []) {
        const checked = checkObservedPull(ticket, candidate, mode === 'deploy_preflight' ? 'deploy' : 'verification')
        const { binding } = checked
        verifyCandidateAssets(ticket, candidate, checked, mode)
        if (candidate.qa && !from(candidate.qa.instanceId) || candidate.review && !from(candidate.review.instanceId))
          throw new Error('找不到本次独立测试或质量审核的执行记录。')
        diffs[diffIdentity(candidate)] = checked.proof
        // A missing candidate in a later observation must not erase a QA obligation.
        const { prNumber } = candidate.target
        const request = candidate.review?.dynamicCases?.length && candidate.review.instanceId === candidate.target.reviewInstanceId
          && revalidateCandidate(candidate.review.binding, binding) ? requestDynamicVerification(candidate.review) : undefined
        for (const prior of ticket.assignments.flatMap(a => a.resultReviews ?? [])) {
          for (const required of prior.dynamicRequests ?? []) {
            if ((required.prNumber === undefined || required.prNumber === prNumber) && revalidateCandidate(required.binding, binding)
              && request?.requestId !== required.requestId)
              throw new Error('请保留原质量审核指定的补测要求。')
          }
        }
        if (request && !review.dynamicRequests?.some(item => item.requestId === request.requestId && item.prNumber === prNumber))
          (review.dynamicRequests ??= []).push({ ...request, prNumber })
        if (candidate.qa && candidate.review) {
          // Keep negative observations so the owner can explain the failure.
          // Only a successful independent join can issue a gate receipt.
          try {
            const receipt = verifiedGateReceipt(ticket, candidate, digest)
            if (receipt) verifiedGateReceipts.push(receipt)
          } catch { /* evaluateStage reports the conflicting evidence */ }
        }
      }
      if (completion) recordCompletionEvidence(ticket, query.context, completion)
      else if (ticket.completionPolicy) delete ticket.completionEvidence
      if (observation.candidates?.length) review.candidateDiffs = diffs
      review.verification = { context: query.context, queryDigest: digest, revision: query.revision, observation, verifiedGateReceipts }
      this.store.tickets.save(ticket)
    })
    return query.revision
  }

  private verifyCandidate(binding: CandidateBinding, candidate: CandidateObservation, current: CurrentRemoteState) {
    if (!revalidateStageCandidate(binding, candidate, current)) throw new Error('目标分支或候选版本已变化，请重新验证。')
  }

  /** Called by the release owner immediately before its conditional operation. Re-read the branch last. */
  async beforeRelease(ticketId: string, assignmentId: string, reviewId: string, action: ReleaseApproval['action'],
    target: Pick<VerificationTarget, 'repoId' | 'prNumber'>, remote: () => Promise<CurrentRemoteState>): Promise<CandidateBinding> {
    const initial = this.store.tickets.get(ticketId)
    if (!initial || documentWork(delegatedWorkOf(initial))) throw new Error('这项工作没有合并或上线授权。')
    this.requireDesignApproval(initial)
    const mode = action === 'deploy' ? 'deploy_preflight' : 'merge'
    const revision = await this.refreshStage(ticketId, assignmentId, reviewId, mode)
    if (!revision) throw new Error('这项工作没有合并或上线授权。')
    let invalidated = true
    try {
      const current = await remote()
      return this.store.atomic(() => {
        const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
        const review = assignment?.resultReviews?.at(-1), record = review?.verification
        if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || review?.id !== reviewId || review.decision
          || !record || record.revision !== revision || !matchesReviewReport(assignment, review) || assignment.report?.state !== 'waiting'
          || this.store.settings().paused || ticket.mandate.strength !== 'explicit'
          || ticket.completionPolicy?.mode === 'stage_handoff' || hasPendingWork(ticket)
          || record.queryDigest !== fingerprint(this.stageQuery(ticket, assignment)))
          throw new Error('原任务或验证记录已变化，请先重新核对。')
        this.requireDesignApproval(ticket)
        const candidate = record.observation.candidates?.find(c => c.target.repoId === target.repoId && c.target.prNumber === target.prNumber)
        if (!candidate) throw new Error('这个拉取请求没有验证记录。')
        const checked = checkObservedPull(ticket, candidate, action === 'deploy' ? 'deploy' : 'verification')
        const { binding } = checked
        this.verifyCandidate(binding, candidate, current)
        verifyCandidateAssets(ticket, candidate, checked, mode)
        const result = evaluateStage(ticket, action, target)
        // A fresh verification waiting only for consent must retain its user-visible status.
        invalidated = result?.status === 'stale'
        if (result?.status !== 'approved') throw new Error(result?.message ?? '这个版本尚未通过验证。')
        return binding
      })
    } catch (error) {
      if (!invalidated) throw error
      this.store.atomic(() => {
        const ticket = this.store.tickets.get(ticketId), review = ticket && latestAssignment(ticket)?.resultReviews?.at(-1)
        if (ticket && review?.id === reviewId && !review.decision && review.verificationRevision === revision) {
          review.verificationRevision++
          this.store.tickets.save(ticket)
        }
      })
      throw error
    }
  }
  async refresh(ticketId: string, assignmentId: string, reviewId: string) {
    await this.refreshStage(ticketId, assignmentId, reviewId)
    const read = () => {
      const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
      if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.resultReviews?.at(-1)?.id !== reviewId)
        throw new Error('原指派或报告已变更')
      return this.queries(ticket, assignment)
    }
    const scope = read()
    // A manual matter remains a manual review. It never authorizes a Git
    // action, and a failed refresh must retire even a previously valid review.
    const markMatterReview = (passed: boolean) => {
      const ticket = this.store.tickets.get(ticketId)
      if (!ticket || !businessReviewOnly(ticket)) return
      const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1)
      if (!assignment || review?.id !== reviewId || review.decision || !matchesReviewReport(assignment, review)
        || review.stageContext !== stageContext(ticket) || assignment.report?.state !== 'waiting' || this.stageQuery(ticket, assignment))
        throw new Error('验收要求或报告已经变化，请重新核对。')
      if (passed) review.matterReviewContext = completionContext(ticket)
      else delete review.matterReviewContext
      this.store.tickets.save(ticket)
    }
    this.store.atomic(() => markMatterReview(!!scope && !scope.queries.length))
    if (!scope?.queries.length) return
    const { queries, batch } = scope
    const pending = await Promise.all(queries.map(async query => {
      // Retrying one failed member must not start its siblings again. The immutable review,
      // evidence, producer set and requirements all participate in checked()'s binding.
      const key = this.recordKey(query, batch)
      const existing = batch && this.checked(query, batch)
      if (existing) return { key, value: existing }
      let observations: unknown = null
      try { observations = await this.observer?.(structuredClone(query)) ?? null }
      catch { /* Record this matter as incomplete. A peer's observations remain independent. */ }
      const assessment = assessBusiness(query, observations)
      return { key, value: { ticketId, assignmentId,
        assessedAt: new Date().toISOString(), binding: fingerprint(query), assessment, observations: assessment.checks.length ? observations : null } }
    }))
    this.store.atomic(() => {
      if (fingerprint(read()) !== fingerprint(scope)) throw new Error('验收期间执行方或原要求发生变化')
      for (const { key, value } of pending) this.store.set(key, value)
      markMatterReview(pending.every(item => item.value.assessment.outcome === 'passed'))
    })
    if (batch && pending.some(item => item.value.assessment.outcome !== 'passed')) {
      const items = pending.map(({ value: { assessment: { matterId, requirementsRevision, outcome } } }) =>
        ({ matterId, requirementsRevision, outcome }))
      return { workRef: queries[0]!.workRef, reviewId, items }
    }
  }
  private checked(query: BusinessQuery, batch: boolean) {
    const record = this.store.get(this.recordKey(query, batch))
    if (record?.binding === fingerprint(query) && record.assessment.outcome === 'passed'
        && fingerprint(assessBusiness(query, record.observations)) === fingerprint(record.assessment)) return record
  }
  verify(ticket: Ticket, assignment: Assignment, summary = assignment.report?.summary) {
    if (this.materials) verifyProducerConstraints(this.materials, ticket, assignment, () => this.producers(ticket))
    const stage = this.stageQuery(ticket, assignment)
    if (!stage && businessReviewOnly(ticket)) requireStageAcceptance(ticket)
    if (stage) {
      const record = assignment.resultReviews?.at(-1)?.verification
      if (!record || record.queryDigest !== fingerprint(stage))
        throw new Error('独立验证对应的工作已变化，请重新核对。')
      const candidates = record.observation.candidates ?? []
      const checks = candidates.map(candidate => ({ candidate, checked: checkObservedPull(ticket, candidate) }))
      requireStageAcceptance(ticket)
      for (const { candidate, checked } of checks) verifyCandidateAssets(ticket, candidate, checked, 'complete')
    }
    const scope = this.queries(ticket, assignment)
    if (!scope?.queries.length) return
    const { queries, batch } = scope
    const verified = queries.map(query => {
      const key = this.recordKey(query, batch)
      const record = this.checked(query, batch)
      if (!record) {
        const reason = this.store.get(key)?.assessment.outcome === 'failed' ? '实测失败' : '缺少同版本的完整实测记录'
        throw new Error(query.requirements.matterId + ' ' + reason + '，请交回失败或未测项并继续协调，不能通过验收。')
      }
      return { key, record }
    })
    if (!matchesProduction(summary, verified.map(item => item.record.assessment), scope.manual))
      throw new Error('生产实测与原计划指定的角色、入口、操作或证据不符')
    if (assignment.report?.state === 'ready') {
      const reportRef = reportReference(assignment)
      for (const { key, record } of verified) {
        if (record.reportRef && record.reportRef !== reportRef) throw new Error('验收报告已变更')
        this.store.setIfChanged(key, { ...record, reportRef })
      }
    }
  }
  project(ticketId: string, workRef: string, reportRef?: string) {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket || !isPullTicket(this.store, ticket)) return {}
    const mode = { materialMode: 'pull' as const }
    const assignment = latestAssignment(ticket)
    if (!assignment || !reportRef || ticket.cancellation || assignment.report?.state !== 'ready'
      || reportReference(assignment) !== reportRef) return mode
    if (!ticket.ended && this.scope(ticket)) return { ...mode, deferResult: true }
    if (ticket.ended?.outcome !== 'completed' && ticket.ended?.outcome !== 'merged'
      || assignment.resultReviews?.at(-1)?.decision?.kind !== 'accept') return mode
    const scope = this.queries(ticket, assignment)
    if (!scope || scope.workRef !== workRef) return mode
    const officialReport = { workRef, reportRef, summary: assignment.report.summary }
    const { queries, batch, manual } = scope
    const verifications: GatewayVerification[] = []
    for (const query of queries) {
      const record = this.checked(query, batch)
      if (!record || record.reportRef !== reportRef) return mode
      verifications.push({ ...record.assessment, reportRef })
    }
    if (!matchesProduction(assignment.report.summary, verifications, manual)) return mode
    const manualReview = manual.map(({ matterId, requirementsRevision }) => ({ matterId, requirementsRevision }))
    return { ...mode, officialReport, ...(manualReview.length && { manualReview }),
      ...(verifications.length && (batch ? { verifications } : { verification: verifications[0]! })) }
  }
}

function matchesProduction(summary: string | undefined, assessments: Assessment[], manual: MatterRequirements[]) {
  const expected = assessments.filter(item => milestoneFor(item.targetMilestone) === 'deployed_prod')
  if (!assessments.length) return true
  const lines = summary?.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('生产实测 ')) ?? []
  const optional = new Set(manual.filter(item => milestoneFor(item.targetMilestone) === 'deployed_prod').map(item => item.matterId))
  if (!expected.length && !optional.size) return true
  const sources = new Set(assessments.flatMap(item => item.checks.map(check => check.evidence.trim())))
  const missing = new Set(expected.map(item => item.matterId))
  for (const line of lines) {
    let row: Record<string, unknown>
    try { row = JSON.parse(line.slice('生产实测 '.length)) } catch { return false }
    if (!row || typeof row !== 'object') return false
    if (typeof row.matterId === 'string' && optional.delete(row.matterId)) {
      if (typeof row.evidence !== 'string' || !row.evidence.trim() || sources.has(row.evidence.trim())) return false
      sources.add(row.evidence.trim())
      continue
    }
    const item = !manual.length && assessments.length === 1 && row.matterId === undefined ? expected[0] : expected.find(a => a.matterId === row.matterId)
    if (!item || !missing.delete(item.matterId)) return false
    const op = item.checks.find(c => c.id === item.plan?.productionCheckId)
    if (!op || !(['version','role','entry','action','observed','evidence'] as const).every(field =>
      op[field] === row[field] && op[field].length <= 240)) return false
  }
  return missing.size === 0
}
