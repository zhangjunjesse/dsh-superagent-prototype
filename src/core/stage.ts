import { delegatedDocumentHandoff, delegatedWorkOf, documentWork, type DelegatedWork } from './delegated-work.ts'
/** Ticket stage classification and retry eligibility (docs/003). */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { latestAssignment, liveTicket, reportReference, waitsForPerson, type ResultReview, type Ticket } from './model.ts'
import { matchesReviewReport } from './result-reviews.ts'
import { AcceptanceEvidenceSchema, AcceptanceSpecSchema, CandidateBindingSchema, VerificationReferenceSchema, revalidateCandidate, verifyAcceptanceCoverage,
  type AcceptanceEvidence, type CandidateBinding, type CurrentRemoteState } from './acceptance-spec.ts'
import { completionContext, completionPolicy, handoffRole, preservesAssignmentPolicy, reportOnly, stageContext, trackedPulls } from './completion-policy.ts'
import { requestedMilestone } from './dispatch.ts'
import { fingerprint, UserContextSchema } from '../jarvis-gateway/contracts.ts'
import { key } from './ids.ts'
import type { AssetSnapshot, ProjectProfileInput } from '../app/project-profile.ts'
import { artifactPath } from '../process-runtime/artifact-contract.ts'
import { QaVerdictSchema, QualityVerdictSchema, joinBarrier, requiresMergeConfirmation, type DynamicReviewRequest, type JoinBarrierInput, type JoinResult, type QaVerdict, type QualityVerdict, type ReleaseApproval } from './join-barrier.ts'
import { hasRegressionTests, preflightPull, type PullPreflight } from '../process-runtime/pr-preflight.ts'

/** Fixed by the project owner, independently of the branch and verdicts observed on GitHub. */
export interface VerificationTarget {
  repoId: string
  prNumber: number
  baseRef: string
  authorInstanceId: string
  qaInstanceId: string
  reviewInstanceId: string
  isSelfRepo: boolean
}
const filePath = artifactPath.refine(value => value.isWellFormed() && !!value.trim() && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value))
const VALID_PR_FILE_STATUSES = new Set(['added', 'modified', 'removed', 'renamed', 'copied', 'changed', 'unchanged'])
const fileStatus = z.string().toLowerCase().refine(status => status.trim() === status && VALID_PR_FILE_STATUSES.has(status))
const changedFile = z.union([
  filePath,
  z.object({ filename: filePath, previous_filename: filePath.optional(), status: fileStatus.optional(),
    oldPath: z.never().optional(), newPath: z.never().optional() })
    .refine(file => !('oldPath' in file || 'newPath' in file)
      && (file.previous_filename === undefined ? file.status !== 'renamed' : file.status === undefined || file.status === 'renamed')),
  z.object({ oldPath: filePath, newPath: filePath, status: fileStatus.pipe(z.literal('renamed')).optional(),
    filename: z.never().optional(), previous_filename: z.never().optional() }),
])
export type ChangedFilePath = z.input<typeof changedFile>
/** Compare claims only after the schema has validated the original status. */
function claimedStatus(file: z.output<typeof changedFile>): string | undefined {
  if (typeof file === 'string') return
  if ((file.oldPath ?? file.previous_filename) !== undefined) return 'renamed'
  return file.status === 'changed' ? 'modified' : file.status
}
type CandidateApproval = ReleaseApproval & { prNumber?: number }
export interface CandidateObservation {
  target: VerificationTarget
  /** Preserve the checked pre-merge PR. The release receipt and live branch read are separate observations. */
  pull: PullPreflight & { changedFilePaths?: readonly ChangedFilePath[] }
  changedFilePaths?: readonly ChangedFilePath[]
  currentRemoteState: CurrentRemoteState
  projectProfile?: ProjectProfileInput
  assetManifest?: { build: AssetSnapshot; deployed?: AssetSnapshot }
  qa?: QaVerdict
  qaReportRef?: string
  review?: QualityVerdict
  explicitReleaseApproval?: CandidateApproval
  /** Production also needs the original, separately confirmed merge of this tree. */
  merge?: { approval: CandidateApproval; evidenceRef: string }
  /** Read from the successful merge. It can explain only that exact change of the live base. */
  mergedCommit?: { sha: string; treeSha: string; evidenceRef: string }
  /** An approval is not evidence that the action succeeded. */
  released?: { binding: CandidateBinding; action: ReleaseApproval['action']; evidenceRef: string }
}
export type VerifiedGateReceipt = CandidateBinding & {
  verified: true; prNumber: number; queryDigest: string; evidenceDigest: string
}
export interface StageObservation {
  candidates?: CandidateObservation[]
  demo?: { authorInstanceId: string; qaInstanceId: string; evidence: AcceptanceEvidence[]; acceptanceSpecDigest: string }
}
interface PullDiffProof {
  changedFiles: number
  digest: string
  destinations: string
  renames: [destination: string, source: string][]
}
type LegacyDiff = { changedFiles: number; legacyDigest: string }
type StoredDiff = PullDiffProof | LegacyDiff | string | null
declare module './model.ts' {
  interface Ticket { joinBarrier?: readonly VerificationTarget[] }
  interface ResultReview {
    /** The delegated producer completed after consuming this answer to its own question. */
    answeredTriggerId?: string
    stageContext?: string
    verificationRevision?: number
    /** A legacy digest constrains a later comparison but cannot authorize it. Null marks corrupt data. */
    candidateDiffs?: Record<string, StoredDiff>
    dynamicRequests?: (DynamicReviewRequest & { prNumber?: number })[]
    matterReviewContext?: string
    verification?: { context: string; queryDigest: string; revision: number; observation: StageObservation
      verifiedGateReceipts?: readonly VerifiedGateReceipt[] }
  }
}

export type StageResult = JoinResult & { qaTarget?: string; qaReportRef?: string }
const pending = (message: string): StageResult => ({ status: 'pending', message })
const failed = (message: string): StageResult => ({ status: 'failed', message })

const samePull = (a: Pick<VerificationTarget, 'repoId' | 'prNumber'>, b: Pick<VerificationTarget, 'repoId' | 'prNumber'>) =>
  a.repoId === b.repoId && a.prNumber === b.prNumber

/** The observer reports facts. It cannot select the release target or change who must verify it. */
function matchesTarget(ticket: Ticket, target: VerificationTarget) {
  return ticket.joinBarrier?.some(t => samePull(t, target) && t.baseRef === target.baseRef && t.isSelfRepo === target.isSelfRepo
    && t.authorInstanceId === target.authorInstanceId && t.qaInstanceId === target.qaInstanceId && t.reviewInstanceId === target.reviewInstanceId)
}

/** A ticket-level profile belongs to its repository, not every other PR in a release. */
export function candidateProfile(ticket: Ticket, target: VerificationTarget) {
  const profile = ticket.projectProfile
  if (profile?.repoId && profile.repoId !== target.repoId && ticket.joinBarrier?.some(t => t.repoId === profile.repoId)
    && matchesTarget(ticket, target)) return
  return profile
}

const changedList = z.array(changedFile).min(1)
export const incompleteDiff = '拉取请求的改动文件清单不完整，请重新读取全部改动。'

export function diffIdentity({ target, pull }: CandidateObservation) {
  return JSON.stringify([target.repoId, target.prNumber, pull.baseSha, pull.headSha, pull.candidateTreeSha])
}

/** Readers can omit metadata, but explicit statuses and rename origins must agree.
 * A legacy digest constrains comparisons without establishing a trusted diff. */
function parsePullDiff(candidate: CandidateObservation, prior?: PullDiffProof) {
  const { changedFiles, renamedFiles } = candidate.pull
  const origins = new Map<string, string>()
  const explicitStatuses = new Map<string, string>()
  let destinations: Set<string> | undefined
  let expanded: string[] | undefined
  let mostRenames = 0
  let hasFullProvenance = false
  for (const input of [candidate.changedFilePaths, candidate.pull.changedFilePaths]) {
    if (input === undefined) continue
    if (!Number.isSafeInteger(changedFiles) || changedFiles < 1) throw new Error(incompleteDiff)
    // Zod's optional status accepts explicit undefined. Only an omitted key may leave the status unknown.
    if (!Array.isArray(input) || input.some(entry => entry !== null && typeof entry === 'object'
      && Object.hasOwn(entry, 'status') && typeof entry.status !== 'string')) throw new Error(incompleteDiff)
    const files = changedList.safeParse(input)
    if (!files.success) throw new Error(incompleteDiff)
    // A flat list can replay a known rename (from prior review or paired structured sibling), never establish one alone.
    if (files.data.length > changedFiles) {
      if (files.data.length > changedFiles * 2 || !files.data.every(file => typeof file === 'string')) throw new Error(incompleteDiff)
      const unique = [...new Set(files.data)].sort()
      if (unique.length !== files.data.length || expanded && !isDeepStrictEqual(expanded, unique)) throw new Error(incompleteDiff)
      expanded = unique
      continue
    }
    if (files.data.length !== changedFiles) throw new Error(incompleteDiff)
    // Do not assemble a trusted list out of two partially annotated lists.
    const names = new Set<string>()
    let count = 0
    let complete = true
    for (const file of files.data) {
      const name = typeof file === 'string' ? file : file.filename ?? file.newPath
      names.add(name)
      const status = claimedStatus(file)
      if (status === undefined) complete = false
      else {
        const claimed = explicitStatuses.get(name)
        if (claimed !== undefined && claimed !== status) throw new Error(incompleteDiff)
        explicitStatuses.set(name, status)
      }
      if (typeof file === 'string') continue
      const previous = file.oldPath ?? file.previous_filename
      if (previous === undefined) continue
      if (previous === name || origins.has(name) && origins.get(name) !== previous) throw new Error(incompleteDiff)
      origins.set(name, previous)
      count++
    }
    if (names.size !== changedFiles || destinations && !isDeepStrictEqual(destinations, names))
      throw new Error(incompleteDiff)
    hasFullProvenance ||= complete
    destinations = names
    mostRenames = Math.max(mostRenames, count)
  }
  if (origins.size !== new Set(origins.values()).size
    || destinations && renamedFiles !== undefined && (origins.size !== renamedFiles || mostRenames !== renamedFiles))
    throw new Error(incompleteDiff)
  if (expanded && !destinations && !prior) {
    // Old flat snapshots sometimes used zero for an unknown rename count.
    // Only their expanded paths survive. A live check rejects this weak proof.
    return { changedFilePaths: expanded, proof: { changedFiles, legacyDigest: fingerprint(expanded) } }
  }
  const names = destinations ? [...destinations].sort() : []
  const changedFilePaths = [...new Set([...names, ...origins.values()])].sort()
  const proof: PullDiffProof = { changedFiles, digest: fingerprint(changedFilePaths), destinations: fingerprint(names), renames: [...origins] }
  if (expanded) {
    const reference = destinations && proof.renames.length ? proof : prior
    if (!reference?.renames.length || reference.changedFiles !== changedFiles || fingerprint(expanded) !== reference.digest)
      throw new Error(incompleteDiff)
    if (prior && destinations && proof.digest !== prior.digest) throw new Error(incompleteDiff)
    const verified = new Map(reference.renames)
    if (renamedFiles !== undefined && verified.size !== renamedFiles
      || destinations && fingerprint(names) !== reference.destinations
      || [...origins].some(([name, previous]) => verified.get(name) !== previous))
      throw new Error(incompleteDiff)
    if (!destinations) return { changedFilePaths: expanded, proof: reference }
  }
  if (destinations && renamedFiles === undefined && !hasFullProvenance) {
    const replay = prior && prior.changedFiles === changedFiles && prior.digest === proof.digest
      && prior.destinations === proof.destinations && isDeepStrictEqual(new Map(prior.renames), origins)
    if (!replay) return { changedFilePaths, proof: { changedFiles, legacyDigest: proof.digest } }
  }
  return { changedFilePaths, proof }
}

function pullFileDiff(candidate: CandidateObservation, prior?: PullDiffProof) {
  const { changedFilePaths, proof } = parsePullDiff(candidate, prior)
  if ('legacyDigest' in proof) throw new Error(incompleteDiff)
  return { changedFilePaths, proof }
}

/** A standalone diff has no previous review to establish an expanded rename. */
export function pullFilePaths(candidate: CandidateObservation): string[] {
  return pullFileDiff(candidate).changedFilePaths
}

/** Read the same evidence for preflight, receipt creation and later replay.
 * Never let the current observation supply its own exception for extra paths. */
function diffHistory(ticket: Ticket, candidate: CandidateObservation) {
  const id = diffIdentity(candidate)
  let prior: PullDiffProof | undefined
  let digest: string | undefined
  let changedFiles: number | undefined
  function compare(saved: StoredDiff) {
    if (saved === null) throw new Error(incompleteDiff)
    let expected: string
    if (typeof saved === 'string') expected = saved
    else {
      if (changedFiles !== undefined && saved.changedFiles !== changedFiles) throw new Error(incompleteDiff)
      changedFiles = saved.changedFiles
      if ('legacyDigest' in saved) expected = saved.legacyDigest
      else {
        // The same expanded paths can describe opposite rename directions.
        if (prior && (prior.destinations !== saved.destinations
          || !isDeepStrictEqual(new Map(prior.renames), new Map(saved.renames)))) throw new Error(incompleteDiff)
        prior = saved
        expected = saved.digest
      }
    }
    if (digest !== undefined && expected !== digest) throw new Error(incompleteDiff)
    digest = expected
  }
  for (const review of ticket.assignments.flatMap(a => a.resultReviews ?? [])) {
    const saved = review.candidateDiffs?.[id]
    if (saved !== undefined) compare(saved)
    for (const earlier of review.verification?.observation.candidates ?? []) {
      if (earlier === candidate || diffIdentity(earlier) !== id) continue
      // Extract each historical record independently, regardless of review order.
      if (earlier.changedFilePaths !== undefined || earlier.pull.changedFilePaths !== undefined)
        compare(parsePullDiff(earlier).proof)
    }
  }
  return { prior, compare }
}

/** Archive a structurally valid old observation even if it lacks file statuses.
 * Its digest is a comparison constraint, never evidence of zero renames. */
export function historicalPullDiff(ticket: Ticket, candidate: CandidateObservation) {
  const history = diffHistory(ticket, candidate)
  const { proof } = parsePullDiff(candidate)
  history.compare(proof)
  return proof
}

export function checkPullDiff(ticket: Ticket, candidate: CandidateObservation) {
  const history = diffHistory(ticket, candidate)
  const result = pullFileDiff(candidate, history.prior)
  history.compare(result.proof)
  return result
}

function bindCandidatePull(ticket: Ticket, { pull, target }: CandidateObservation): CandidateBinding {
  if (!ticket.acceptanceSpec || pull.repoId !== target.repoId || pull.prNumber !== target.prNumber)
    throw new Error('仓库或拉取请求编号与原任务不一致。')
  if ((ticket.joinBarrier || ticket.completionPolicy?.mode !== 'stage_handoff') && !matchesTarget(ticket, target))
    throw new Error('请先核对原任务指定的仓库、拉取请求、目标分支和验证部门。')
  if (!hasRegressionTests(pull))
    throw new Error('本次代码改动缺少一起提交的回归测试。')
  const pinned = latestAssignment(ticket)?.verificationCandidates
  const acceptanceSpecDigest = ticket.acceptanceSpec.acceptanceSpecDigest
  if (pinned && !pinned.some(({ prNumber, ...candidate }) => prNumber === target.prNumber
    && revalidateCandidate(candidate, { ...pull, acceptanceSpecDigest })))
    throw new Error('候选版本与开始独立验证时不同，请重新验证。')
  return preflightPull(pull, ticket.acceptanceSpec, target.baseRef)
}

/** Early non-production PR discovery can precede a full diff. Every live
 * review and every production candidate must have the complete file list. */
export function checkObservedPull(ticket: Ticket, observed: CandidateObservation,
  phase: 'preflight' | 'verification' | 'deploy' = 'verification') {
  const binding = bindCandidatePull(ticket, observed)
  const profiles = [candidateProfile(ticket, observed.target), observed.projectProfile]
  for (const profile of profiles) {
    if (profile && (profile.repoId && profile.repoId !== binding.repoId || profile.branch && profile.branch !== binding.baseRef
      || profile.baseSha && profile.baseSha !== binding.baseSha || profile.headSha && profile.headSha !== binding.headSha))
      throw new Error('拉取请求与项目指定的仓库、分支或版本不一致。')
  }
  const { changedFilePaths, proof } = checkPullDiff(ticket, observed)
  const production = phase === 'deploy' || ticket.acceptanceSpec?.targetMilestone === 'deployed_prod' || observed.released?.action === 'deploy'
  if ((phase !== 'preflight' || production || observed.pull.renamedFiles) && !changedFilePaths.length) throw new Error(incompleteDiff)
  if (production) {
    // Check the target even on backend-only changes with no asset snapshots.
    const pairs = [observed.assetManifest, ...profiles.map(profile => profile?.assetSnapshots)]
    if (profiles.some(profile => profile?.environment !== undefined && profile.environment !== 'production')
      || pairs.some(pair => pair !== undefined && (pair?.build?.environment !== 'production'
        || pair.deployed !== undefined && pair.deployed?.environment !== 'production')))
      throw new Error('发布目标或静态文件清单与生产环境不符，请重新核对。')
  }
  return { binding, changedFilePaths, production, proof }
}

export function checkPullPreflight(ticket: Ticket, observed: CandidateObservation): CandidateBinding {
  return checkObservedPull(ticket, observed, 'preflight').binding
}

/** A post-merge read must identify the exact commit from the receipt, including its actual tree.
 * Any other movement of the branch still invalidates both reviews. Never use this for a new merge. */
export function revalidateStageCandidate(binding: CandidateBinding, observed: CandidateObservation, remote: CurrentRemoteState): boolean {
  const commit = observed.mergedCommit
  if (!commit) return revalidateCandidate(binding, remote)
  const receipt = observed.merge ?? (observed.released?.action === 'merge' ? observed.released : undefined)
  if (!receipt || !VerificationReferenceSchema.safeParse(commit.evidenceRef).success || commit.evidenceRef !== receipt.evidenceRef
    || !revalidateCandidate('approval' in receipt ? receipt.approval.binding : receipt.binding, binding)
    || !/^(?!0+$)[0-9a-f]+$/.test(commit.sha) || commit.sha.length !== binding.baseSha.length || commit.sha === binding.baseSha
    || commit.treeSha !== binding.candidateTreeSha || (remote.currentBaseSha ?? remote.baseSha) !== commit.sha
    || remote.baseSha !== undefined && remote.baseSha !== binding.baseSha && remote.baseSha !== commit.sha) return false
  return revalidateCandidate(binding, { ...remote, baseSha: binding.baseSha, currentBaseSha: binding.baseSha })
}

/** The host looks up an approval inside this exact repo/PR. If the observer
 * also supplies the PR number it must agree, even on identical Git trees. */
function scopedApproval(target: VerificationTarget, approval?: CandidateApproval, requireNumber = false): ReleaseApproval | undefined {
  if (!approval) return
  const { prNumber, ...consent } = approval
  if ((!requireNumber && prNumber === undefined) || prNumber === target.prNumber) return consent
}

export function candidateReview(ticket: Ticket, observed: CandidateObservation, action: ReleaseApproval['action']): JoinBarrierInput {
  const phase = action === 'deploy' ? 'deploy' : ticket.completionPolicy?.mode === 'stage_handoff' ? 'preflight' : 'verification'
  const { binding } = checkObservedPull(ticket, observed, phase)
  const { target, qa, review, currentRemoteState, explicitReleaseApproval } = observed
  const actors = [target.authorInstanceId, target.qaInstanceId, target.reviewInstanceId]
  if (typeof target.isSelfRepo !== 'boolean' || new Set(actors).size !== 3 || actors.some(id => !id.trim() || id !== id.trim())
    || qa && qa.instanceId !== target.qaInstanceId
    || review && review.instanceId !== target.reviewInstanceId)
    throw new Error('执行验证的部门或仓库与原任务不一致。')
  const self = new Set(observed.pull.selfTestEvidence.map(item => item.evidenceRef))
  if (review && [review.codeEvidence, review.permissionsEvidence, review.testIntegrityEvidence,
    ...review.forbiddenChangeEvidence?.map(item => item.evidenceRef) ?? []].some(ref => self.has(ref)))
    throw new Error('质量审核不能复用研发自测记录。')
  if (qa) {
    if ([qa.suiteEvidence, qa.corePathEvidence, qa.userJourneyEvidence, ...qa.evidence.map(item => item.evidenceRef),
      ...qa.dynamicEvidence?.map(item => item.evidenceRef) ?? []].some(ref => ref && self.has(ref)))
      throw new Error('独立测试不能复用研发自测记录。')
  }
  return { binding, spec: ticket.acceptanceSpec!, currentRemoteState, qa, review: review && { reviewMode: 'static', ...review },
    authorInstanceId: target.authorInstanceId, isSelfRepo: target.isSelfRepo, action,
    explicitReleaseApproval: scopedApproval(target, explicitReleaseApproval) }
}

/** Issued only after the owner authenticates both producers. Consent is
 * deliberately excluded: it cannot turn incomplete evidence into a pass. */
export function verifiedGateReceipt(ticket: Ticket, candidate: CandidateObservation, queryDigest: string): VerifiedGateReceipt | undefined {
  const input = candidateReview(ticket, candidate, 'merge')
  const { binding } = input
  if (!revalidateStageCandidate(binding, candidate, input.currentRemoteState)) return
  const result = joinBarrier.evaluate({ ...input, currentRemoteState: binding, explicitReleaseApproval: undefined })
  if (result.status !== 'verified_waiting_user_confirm') return
  const evidenceDigest = key(queryDigest, JSON.stringify([candidate.target, candidate.pull, candidate.qa, candidate.review,
    candidate.projectProfile, candidate.assetManifest, candidate.changedFilePaths]))
  return { ...binding, verified: true, prNumber: candidate.target.prNumber, queryDigest, evidenceDigest }
}

function originalCodeTarget(ticket: Ticket) {
  const raw = ticket.mandate.basis.scope?.userContext
  if (!raw) return
  const target = requestedMilestone(UserContextSchema.parse(raw))
  return target !== 'demo_only' ? target : undefined
}

export function businessReviewOnly(ticket: Ticket) {
  return ticket.acceptanceSpec?.targetMilestone === 'demo_only' && !originalCodeTarget(ticket)
    && !!ticket.matterAcceptanceDigest && ticket.matterAcceptanceDigest === ticket.acceptanceSpec.acceptanceSpecDigest
    && !ticket.joinBarrier && !trackedPulls(ticket).length && reportOnly(ticket.completionPolicy)
}

/** Recompute from the current review, including after a restart. No cached status grants approval. */
type ReleaseTarget = Pick<VerificationTarget, 'repoId' | 'prNumber'>
export function evaluateStage(ticket: Ticket, operation?: ReleaseApproval['action'], selected?: ReleaseTarget): StageResult | undefined {
  try { return assessStage(ticket, operation, selected) }
  catch { return failed('验证记录不完整或拉取请求未通过检查，请核对后重试。') }
}

export function evaluateDocumentHandoff(ticket: Ticket, assignment: NonNullable<ReturnType<typeof latestAssignment>>, handoff: DelegatedWork,
  operation?: ReleaseApproval['action']): StageResult {
  if (operation) return failed('文档工作不能授权合并或上线。')
  if (!isDeepStrictEqual(delegatedDocumentHandoff(ticket, assignment), handoff)
    || assignment.resultReviews?.at(-1)?.stageContext !== stageContext(ticket))
    return failed('请核对原委派、本次文档和评审记录。')
  return { status: 'approved', message: '已核对本次文档工作。' }
}

function assessStage(ticket: Ticket, operation?: ReleaseApproval['action'], selected?: ReleaseTarget): StageResult | undefined {
  const spec = ticket.acceptanceSpec, assignment = latestAssignment(ticket)
  const target = originalCodeTarget(ticket)
  if (target && target !== spec?.targetMilestone) return failed('原事项需要核对拉取请求及对应版本，请先按原目标重新验证。')
  if (assignment?.documentBinding || documentWork(delegatedWorkOf(ticket))) {
    const handoff = delegatedDocumentHandoff(ticket, assignment)
    return assignment && handoff ? evaluateDocumentHandoff(ticket, assignment, handoff, operation) : failed('请核对本次文档和评审记录。')
  }
  if (ticket.completionPolicy?.mode === 'stage_handoff' && !ticket.completionPolicy.requiredPulls.length)
    return failed('缺少本次交付的拉取请求。')
  if (!spec && !assignment?.acceptanceSpec && ticket.joinBarrier === undefined && !ticket.matterAcceptanceDigest) return
  const review = assignment?.resultReviews?.at(-1), record = review?.verification
  if (!spec || !assignment || assignment.acceptanceSpec?.acceptanceSpecDigest !== spec.acceptanceSpecDigest
    || !AcceptanceSpecSchema.safeParse(assignment.acceptanceSpec).success || !AcceptanceSpecSchema.safeParse(spec).success)
    return failed('验收要求与本次工作不一致，请重新核对。')
  if (businessReviewOnly(ticket)) {
    if (operation) return failed('核对事项结果不能授权合并或上线。')
    if (review?.matterReviewContext !== completionContext(ticket)) return pending('缺少同版本的完整实测记录，请先核对原事项。')
    return { status: 'approved', message: '已核对原事项的验收记录。' }
  }
  if (record && record.revision !== review?.verificationRevision)
    return { status: 'stale', message: '之前的验证记录已失效，请按当前版本重新核对。' }
  if (!record || record.context !== completionContext(ticket)) return pending('还没有本次工作的独立验证记录。')
  const candidates = record.observation.candidates ?? []
  if (ticket.joinBarrier && (ticket.joinBarrier.length !== candidates.length
    || new Set(ticket.joinBarrier.map(t => JSON.stringify([t.repoId, t.prNumber]))).size !== candidates.length
    || !candidates.every(c => matchesTarget(ticket, c.target))))
    return failed('验证目标与原任务不一致。')
  if (operation && (spec.targetMilestone === 'demo_only' || spec.targetMilestone === 'pr_ready'
    || ticket.completionPolicy?.mode === 'stage_handoff')) return failed('这项工作没有合并或上线授权。')
  if (ticket.completionPolicy?.mode === 'stage_handoff') {
    // A child hands back its own work. The parent must still join both independent results.
    const handoffs = ticket.completionEvidence?.facts.handoffs
    const tracked = trackedPulls(ticket)
    if (ticket.completionEvidence?.context !== record.context || !handoffs) return pending('还在核对交付的版本。')
    let handoffIssue: ReturnType<typeof joinBarrier.handOffIssue>
    if (candidates.length !== ticket.completionPolicy.requiredPulls.length || !ticket.completionPolicy.requiredPulls.every(required => {
      const item = record.observation.candidates?.find(value => samePull(value.target, required))
      const saved = handoffs.find(value => samePull(value, required))
      const follow = tracked.find(value => samePull(value, required))?.follow
      const role = follow && handoffRole(ticket, required, follow)
      if (!item || !saved || !role || item.mergedCommit || item.merge || item.released) return false
      const input = candidateReview(ticket, item, 'merge')
      if (input.binding.headSha !== saved.remoteHeadSha || !revalidateCandidate(input.binding, item.currentRemoteState)) return false
      const issue = role === 'author' ? undefined : joinBarrier.handOffIssue(input, role)
      if (issue) { handoffIssue = issue; return false }
      return true
    })) return failed(handoffIssue
      ? `交付版本与拉取请求不一致，或本部门的验证记录不完整：${handoffIssue.message}`
      : '交付版本与拉取请求不一致，或本部门的验证记录不完整。')
    return { status: 'approved', message: '已核对本阶段的交付记录。' }
  }
  if (spec.targetMilestone === 'demo_only') {
    const demo = record.observation.demo
    if (ticket.joinBarrier || candidates.length || !demo || !VerificationReferenceSchema.safeParse(demo.authorInstanceId).success
      || !VerificationReferenceSchema.safeParse(demo.qaInstanceId).success || demo.qaInstanceId === demo.authorInstanceId
      || demo.acceptanceSpecDigest !== spec.acceptanceSpecDigest || !verifyAcceptanceCoverage(spec, demo.evidence))
      return failed('演示缺少独立验证的必验项。')
    return { status: 'approved', message: '演示已通过逐项验证。' }
  }
  if (!candidates.length) return pending('请先核对拉取请求和检查结果。')
  const follows = trackedPulls(ticket).map(({ follow, ...id }) => ({ ...id, closed: follow.closed }))
  if (follows.some(f => f.closed?.outcome === 'closed')) return failed('拉取请求已关闭且未合并，请重新核对。')
  const required = ticket.completionPolicy?.requiredPulls ?? follows
  if (!ticket.joinBarrier?.length || selected && !candidates.some(c => samePull(c.target, selected))
    || required.length && (required.length !== candidates.length || !required.every(p => candidates.some(c => samePull(c.target, p))))
    || !follows.every(p => candidates.some(c => samePull(c.target, p))))
    return failed('还没有逐一核对全部指定仓库、部门和拉取请求。')
  const action = operation ?? (spec.targetMilestone === 'deployed_prod' ? 'deploy' : 'merge')
  const results = candidates.map((observed): StageResult | undefined => {
    if (candidates.filter(item => samePull(item.target, observed.target)).length !== 1) return failed('同一拉取请求出现了重复的验证结果。')
    const input = candidateReview(ticket, observed, action)
    const follow = follows.find(f => samePull(f, observed.target))
    // Production depends on the complete set of merged trees. Only the duplicate-operation
    // check is local to the repository about to be switched.
    if (operation === 'deploy' && (!observed.mergedCommit || follow && !follow.closed))
      return pending('还没有核实所有拉取请求合并后的提交和实际代码，请先核对再上线。')
    const peer = operation && selected && !samePull(observed.target, selected)
    if (operation && !peer) {
      if (observed.released?.action === operation || operation === 'merge'
        && (follow?.closed || observed.merge || observed.mergedCommit || observed.released))
        return failed('已有这次操作的结果，请先核对记录，不要重复执行。')
    }
    if (observed.mergedCommit) {
      if (!revalidateStageCandidate(input.binding, observed, input.currentRemoteState))
        return { status: 'stale', message: '合并提交或实际代码与已验证的版本不一致，请重新验证。' }
      // The live branch was checked against the exact result. Join the reviews on their original pre-merge binding.
      input.currentRemoteState = input.binding
    }
    // A Git binding alone cannot disambiguate two PRs on the same tree.
    // Older approvals without a number remain usable for a unique binding.
    const requireNumber = candidates.some(other => other !== observed && revalidateCandidate(input.binding,
      { ...other.pull, acceptanceSpecDigest: spec.acceptanceSpecDigest }))
    if (requireNumber) input.explicitReleaseApproval = scopedApproval(observed.target, observed.explicitReleaseApproval, true)
    const result = joinBarrier.evaluate(input)
    if (result.status === 'failed' && input.qa) {
      const complete = verifyAcceptanceCoverage(spec, input.qa.evidence)
      if (!complete) {
        const passed = new Set(input.qa.evidence.filter(e => e.verdict === 'passed').map(e => e.criterionId))
        const missing = spec.mandatoryIds.filter(id => !passed.has(id))
        if (missing.length) return failed(missing.join('、') + ' 还没有通过独立验证。')
      }
    }
    if (result.dynamicReviewRequest) return { ...result, qaTarget: observed.target.qaInstanceId, qaReportRef: observed.qaReportRef }
    // Check every peer's independent results, including the persisted receipt.
    // Only the PR being acted on needs consent for this operation. The final
    // ticket decision still requires every approval and every release result.
    const prReady = !operation && spec.targetMilestone === 'pr_ready'
    if (result.status !== 'approved' && !(peer && result.status === 'verified_waiting_user_confirm')
      && !(prReady && result.status === 'verified_waiting_user_confirm')) return result
    const receipts = record.verifiedGateReceipts?.filter(item => samePull(item, observed.target))
    const expected = verifiedGateReceipt(ticket, observed, record.queryDigest)
    if (!expected || receipts?.length !== 1 || JSON.stringify(receipts[0]) !== JSON.stringify(expected))
      return failed('缺少这个版本的独立测试和质量审核通过记录，请重新验证。')
    if (prReady) {
      if (observed.mergedCommit || observed.merge || observed.released || follows.some(f => samePull(f, observed.target) && f.closed))
        return failed('待审拉取请求应保持未合并状态，请重新核对。')
      return { status: 'approved', message: '拉取请求已通过独立测试和质量审核，可以提交待审。' }
    }
    if (action === 'deploy' && (!observed.merge || !VerificationReferenceSchema.safeParse(observed.merge.evidenceRef).success
      || requiresMergeConfirmation({ ...input, action: 'merge',
        explicitReleaseApproval: scopedApproval(observed.target, observed.merge.approval, requireNumber) })))
      return pending('请先确认并核实这个版本的合并结果。')
    if (peer) return
    if (operation) return result
    const released = observed.released
    if (!released || !VerificationReferenceSchema.safeParse(released.evidenceRef).success || released.action !== action || !revalidateCandidate(released.binding, input.binding)
      || action === 'deploy' && observed.merge?.evidenceRef === released.evidenceRef)
      return pending('已获得你的确认，还在等对应版本的合并或上线结果。')
    // Each sibling reports its own outstanding approval or merge.
    if (follows.some(f => samePull(f, observed.target) && f.closed?.outcome !== 'merged'))
      return pending('还在核对这个拉取请求是否已合并。')
    if (!follows.some(f => samePull(f, observed.target))
      && ticket.completionPolicy?.requiredPulls.some(p => samePull(p, observed.target))
      && !observed.mergedCommit)
      return pending('还在核对这个拉取请求合并后的提交。')
    return result
  }).filter(result => result !== undefined)
  return results.find(r => r.status === 'failed' || r.status === 'stale') ?? results.find(r => r.dynamicReviewRequest)
    ?? results.find(r => r.status === 'pending') ?? results.find(r => r.status === 'verified_waiting_user_confirm') ?? results[0]
}

export function requireStageAcceptance(ticket: Ticket): void {
  if (!preservesAssignmentPolicy(ticket)) throw new Error('本次派工的交付要求已变化，请重新核对。')
  const result = evaluateStage(ticket)
  if (result && result.status !== 'approved') throw new Error(result.message)
  // Keep the answered blocker visible until the owner actually reviews the
  // completed child. Only the exact consumed answer can retire it, in the
  // same transaction as the owner's authorization and the normal policy check.
  const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1)
  if (!result && reportOnly(ticket.completionPolicy) && !trackedPulls(ticket).length
    && assignment?.report?.state === 'blocked' && review?.answeredTriggerId && !review.decision
    && matchesReviewReport(assignment, review) && review.stageContext === stageContext(ticket)
    && ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === review.answeredTriggerId
      && input.deliveredTo === assignment.id && !!input.readAt && input.readAt <= review.at))
    assignment.report.state = 'waiting'
  if (ticket.completionPolicy && !completionPolicy.checkRequirements(ticket)
    || !ticket.completionPolicy && trackedPulls(ticket).some(p => p.follow.closed?.outcome !== 'merged'))
    throw new Error('还有拉取请求或交付要求没有完成，请核对合并和验证结果。')
}

/** High-level execution stage of a ticket: waiting on a person, actively working or queued, idle between turns, or ended. */
export type TicketStage = { stage: 'person'; action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed'; status?: 'verified_waiting_user_confirm'; message?: string }
  | { stage: 'working'; action?: 'queued' } | { stage: 'idle' } | { stage: 'ended' }

/** Classifies a ticket's stage; the rules follow the table in docs/003 in order, where the first matching row wins. */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) return { stage: 'ended' }
  if (ticket.delivery) return { stage: 'person', action: 'delivery' }
  if (ticket.attention && !ticket.attention.answeredBy) return { stage: 'person', action: 'answer' }
  const assignment = latestAssignment(ticket)
  const report = assignment?.report?.state
  if (assignment?.resultReviews?.at(-1)?.verification && report === 'waiting') {
    const result = evaluateStage(ticket)
    if (result?.status === 'verified_waiting_user_confirm')
      return { stage: 'person', action: 'review', status: result.status, message: result.message }
  }
  if (report === 'ready' && assignment?.execution?.disposition !== 'active' && assignment?.execution?.disposition !== 'queued')
    return { stage: 'person', action: 'review' }
  // A human follow-up after a blocked or failed report returns the ticket to the executor.
  if ((report === 'blocked' || report === 'failed') && waitsForPerson(ticket)) return { stage: 'person', action: report }
  if (!assignment || assignment.state === 'pending') return { stage: 'working', action: 'queued' }
  if (assignment.execution?.disposition === 'queued') return { stage: 'working', action: 'queued' }
  if (assignment.execution?.disposition === 'waiting') return { stage: 'idle' }
  if (assignment.execution?.disposition === 'active') return { stage: 'working' }
  if (report === 'waiting' || assignment.state === 'ended') return { stage: 'idle' }
  return { stage: 'working' }
}

/** True when an open ticket is stalled on a blocked/failed report without a newer human follow-up, or has a failed input delivery. */
export function canRetry(ticket: Ticket): boolean {
  return !ticket.ended && !ticket.cancellation && (waitsForPerson(ticket) || !!ticket.delivery)
}

/** A report can belong to a local recovery turn long before that turn requests its retry.
 * Questions have their own identity. A newer input, assignment or report retires the old failure. */
export function failureStatus(ticket: Ticket, reportRef: string, owner?: { recovering?(ticket: Ticket): boolean },
  destination: 'notification' | 'delegation' = 'notification'): 'current' | 'held' | 'obsolete' {
  const assignment = latestAssignment(ticket), report = assignment?.report
  // A blocked request for input is already represented by the question. An executor
  // failure has its own identity even if the earlier question has not been answered.
  if (destination === 'notification' && report?.state === 'blocked' && ticket.attention && !ticket.attention.answeredBy)
    return 'obsolete'
  if (!liveTicket(ticket) || !assignment || assignment.state === 'ended' || !report
    || (report.state !== 'blocked' && report.state !== 'failed') || reportReference(assignment) !== reportRef
    || !waitsForPerson(ticket)
    || assignment.execution?.disposition === 'active' || assignment.execution?.disposition === 'queued') return 'obsolete'
  return recoveryPending(ticket, owner) ? 'held' : 'current'
}

/** Undecided evidence remains available to the original reviewer even after retries stop.
 * A replacement model can still claim it, but only a sent retry restores the hold. */
export function reviewRecovering(review: ResultReview | undefined): boolean {
  const failure = review?.modelFailure
  return !!review && !review.decision && (!failure || failure.retryAt !== undefined || failure.retrySentAt !== undefined)
}

/** Input delivery failures can refer to the same work still being reviewed or recovered. */
export function recoveryPending(ticket: Ticket, owner?: { recovering?(ticket: Ticket): boolean }): boolean {
  const assignment = latestAssignment(ticket)
  if (assignment?.report?.routerRelay?.pending) return true
  if (owner?.recovering) return owner.recovering(ticket)
  // Read-only older adapters cannot authenticate the context. Respect active reviews on matching reports.
  const review = assignment?.resultReviews?.at(-1)
  return !!assignment && !!review && matchesReviewReport(assignment, review) && reviewRecovering(review)
}

const nonEmptyRef = z.string().min(1).refine(value => value === value.trim() && !value.includes('\0') && value.isWellFormed())
const hexSha = z.string().regex(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const devHandoffSchema = z.object({
  prNumber: z.number().int().positive(),
  binding: CandidateBindingSchema,
  selfTestEvidence: z.array(AcceptanceEvidenceSchema).max(500),
  handoff: z.object({
    snapshotSha: hexSha,
    snapshotRef: nonEmptyRef,
    published: z.literal(true),
    state: z.literal('open'),
    artifactRefs: z.array(nonEmptyRef).min(1).refine(refs => new Set(refs).size === refs.length),
  }),
})
const handoffArtifactFiles = {
  author: 'verification/development.json',
  verifier: 'verification/qa.json',
  reviewer: 'verification/quality.json',
} as const

export interface PendingPullCoordinate {
  repoId?: string
  prNumber: number
  headSha?: string
  baseRef?: string
  baseSha?: string
}

function handoffSkeleton(role: 'author' | 'verifier' | 'reviewer', spec: z.infer<typeof AcceptanceSpecSchema>,
  repoId: string, prNumber: number, barrierTarget: VerificationTarget | undefined, pendingPull?: PendingPullCoordinate): string {
  const binding = {
    repoId,
    baseRef: pendingPull?.baseRef ?? barrierTarget?.baseRef ?? 'main',
    baseSha: pendingPull?.baseSha ?? '<40位基线SHA>',
    headSha: pendingPull?.headSha ?? '<40位候选SHA>',
    candidateTreeSha: '<40位合并树SHA>',
    acceptanceSpecDigest: spec.acceptanceSpecDigest,
  }
  const sampleId = spec.mandatoryIds[0] ?? 'check-0'
  if (role === 'author') {
    return JSON.stringify({
      prNumber, binding,
      selfTestEvidence: spec.mandatoryIds.map(id => ({ criterionId: id, verdict: 'passed', evidenceRef: `dev/${prNumber}/${id}` })),
      handoff: {
        snapshotSha: binding.headSha,
        snapshotRef: 'refs/heads/sj/<workRef>/<alias>',
        published: true,
        state: 'open',
        artifactRefs: [handoffArtifactFiles.author],
      },
    }, null, 2)
  }
  if (role === 'verifier') {
    return JSON.stringify({
      prNumber, binding,
      verdict: {
        instanceId: barrierTarget?.qaInstanceId ?? '<本独立测试部门 instanceId>',
        binding, verdict: 'passed',
        suiteEvidence: `qa/${prNumber}/suite`,
        corePathEvidence: `qa/${prNumber}/core-path`,
        evidence: [{ criterionId: sampleId, verdict: 'passed', evidenceRef: `qa/${prNumber}/${sampleId}` }],
      },
    }, null, 2)
  }
  return JSON.stringify({
    prNumber, binding,
    verdict: {
      instanceId: barrierTarget?.reviewInstanceId ?? '<本质量审核部门 instanceId>',
      binding, verdict: 'passed', reviewMode: 'static',
      codeEvidence: `quality/${prNumber}/code-review`,
      permissionsEvidence: `quality/${prNumber}/permissions`,
      testIntegrityEvidence: `quality/${prNumber}/test-integrity`,
      ...(spec.forbiddenChanges.length ? {
        forbiddenChangeEvidence: spec.forbiddenChanges.map((change, index) => ({
          change, unchanged: true, evidenceRef: `quality/${prNumber}/forbidden-${index}`,
        })),
      } : {}),
    },
  }, null, 2)
}

function uniqueEvidenceRefs(refs: readonly (string | undefined)[]): boolean {
  const seen = new Set<string>()
  for (const item of refs) {
    if (!item) continue
    if (seen.has(item)) return false
    seen.add(item)
  }
  return true
}

/** Fail closed synchronously at orchestrator_report(state="ready") before Router review begins.
 * Reuses the exact same CandidateBinding/QaVerdict/QualityVerdict contracts as #stageProducers and joinBarrier. */
export function validateStageHandoffArtifacts(
  ticket: Ticket,
  artifacts: readonly { path: string }[] | undefined,
  readArtifactJson: (path: string) => unknown,
  pendingPull?: PendingPullCoordinate,
): void {
  if (ticket.completionPolicy?.mode !== 'stage_handoff') return
  const parsedSpec = AcceptanceSpecSchema.safeParse(ticket.acceptanceSpec)
  if (!parsedSpec.success) return
  const spec = parsedSpec.data
  const tracked = trackedPulls(ticket)
  const checks: { required: { repoId: string; prNumber: number }; role: 'author' | 'verifier' | 'reviewer' }[] = []
  for (const required of ticket.completionPolicy.requiredPulls) {
    const follow = tracked.find(item => samePull(item, required))?.follow
    const role = (follow && handoffRole(ticket, required, follow))
      ?? (pendingPull && pendingPull.prNumber === required.prNumber && (!pendingPull.repoId || pendingPull.repoId === required.repoId)
        ? 'author' : undefined)
    if (role) checks.push({ required, role })
  }
  if (pendingPull && !checks.some(c => c.required.prNumber === pendingPull.prNumber
    && (!pendingPull.repoId || c.required.repoId === pendingPull.repoId))) {
    const fallbackRepoId = pendingPull.repoId ?? ticket.joinBarrier?.find(t => t.prNumber === pendingPull.prNumber)?.repoId
    if (fallbackRepoId) checks.push({ required: { repoId: fallbackRepoId, prNumber: pendingPull.prNumber }, role: 'author' })
  }
  if (!checks.length) return

  for (const { required, role } of checks) {
    const expectedFile = handoffArtifactFiles[role]
    const barrierTarget = ticket.joinBarrier?.find(item => samePull(item, required))
    const matches = (artifacts ?? []).filter(item => item.path === expectedFile || item.path.endsWith('/' + expectedFile))
    if (matches.length === 0) {
      const skeleton = handoffSkeleton(role, spec, required.repoId, required.prNumber, barrierTarget, pendingPull)
      throw new Error(`提交阶段交接报告时缺少必需的验证文件 ${expectedFile}，请在 artifacts 中一并提交并按如下预填模板填写：\n${skeleton}`)
    }
    if (matches.length > 1) {
      throw new Error(`提交了多个同名验证文件 ${expectedFile}（${matches.map(item => item.path).join('、')}），每个角色每次只能提交唯一一份。`)
    }
    const matched = matches[0]!
    let raw: unknown
    try { raw = readArtifactJson(matched.path) }
    catch (error) {
      throw new Error(`验证文件 ${matched.path} 读取或解析失败：${error instanceof Error ? error.message : String(error)}。`)
    }
    const entries = Array.isArray(raw) ? raw : [raw]
    const objects: Record<string, unknown>[] = []
    for (const item of entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`验证文件 ${matched.path} 中的每条记录都必须是 JSON 对象。`)
      }
      objects.push(item as Record<string, unknown>)
    }
    const matchedEntries = objects.filter(item => {
      const candidateBinding = item.binding && typeof item.binding === 'object' && !Array.isArray(item.binding)
        ? item.binding as { repoId?: unknown } : undefined
      return item.prNumber === required.prNumber && candidateBinding?.repoId === required.repoId
    })
    if (matchedEntries.length === 0) {
      throw new Error(`验证文件 ${matched.path} 中缺少匹配 repoId=${required.repoId}、prNumber=${required.prNumber} 的记录。`)
    }
    if (matchedEntries.length > 1) {
      throw new Error(`验证文件 ${matched.path} 中存在多条匹配 repoId=${required.repoId}、prNumber=${required.prNumber} 的重复记录。`)
    }
    const entry = matchedEntries[0]!
    const parsedBinding = CandidateBindingSchema.safeParse(entry.binding)
    if (!parsedBinding.success) {
      const details = parsedBinding.error.issues.map(i => `binding.${i.path.join('.') || '<root>'}: ${i.message}`).slice(0, 3).join('；')
      throw new Error(`验证文件 ${matched.path} 的 binding 必须是精确 6 字段 CandidateBinding（repoId/baseRef/baseSha/headSha/candidateTreeSha/acceptanceSpecDigest）：${details}。`)
    }
    const binding = parsedBinding.data
    if (binding.acceptanceSpecDigest !== spec.acceptanceSpecDigest) {
      throw new Error(`验证文件 ${matched.path} 的 binding.acceptanceSpecDigest（${binding.acceptanceSpecDigest}）与当前验收要求不一致（${spec.acceptanceSpecDigest}）。`)
    }
    if (barrierTarget && binding.baseRef !== barrierTarget.baseRef) {
      throw new Error(`验证文件 ${matched.path} 的 binding.baseRef 必须为 ${barrierTarget.baseRef}。`)
    }
    if (pendingPull && pendingPull.prNumber === required.prNumber && (!pendingPull.repoId || pendingPull.repoId === required.repoId)) {
      if (pendingPull.headSha && binding.headSha !== pendingPull.headSha)
        throw new Error(`验证文件 ${matched.path} 的 binding.headSha 必须为当前 PR 提交 ${pendingPull.headSha}。`)
      if (pendingPull.baseRef && binding.baseRef !== pendingPull.baseRef)
        throw new Error(`验证文件 ${matched.path} 的 binding.baseRef 必须为 ${pendingPull.baseRef}。`)
      if (pendingPull.baseSha && binding.baseSha !== pendingPull.baseSha)
        throw new Error(`验证文件 ${matched.path} 的 binding.baseSha 必须为 ${pendingPull.baseSha}。`)
    }

    if (role === 'author') {
      const parsedDev = devHandoffSchema.safeParse(entry)
      if (!parsedDev.success) {
        const details = parsedDev.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).slice(0, 3).join('；')
        throw new Error(`验证文件 ${matched.path} 格式无效（${details}）。`)
      }
      if (parsedDev.data.handoff.snapshotSha !== binding.headSha) {
        throw new Error(`验证文件 ${matched.path} 的 handoff.snapshotSha 必须严格等于 binding.headSha（${binding.headSha}）。`)
      }
      if (!verifyAcceptanceCoverage(spec, parsedDev.data.selfTestEvidence)) {
        throw new Error(`验证文件 ${matched.path} 的 selfTestEvidence 未完整覆盖全部必验项（mandatoryIds）或存在重复 evidenceRef。`)
      }
      continue
    }

    const rawVerdict = entry.verdict
    if (!rawVerdict || typeof rawVerdict !== 'object' || Array.isArray(rawVerdict)) {
      throw new Error(`验证文件 ${matched.path} 的顶层 verdict 必须为包含 instanceId、binding 与 verdict("passed"|"failed") 的对象，不能直接写字符串。`)
    }
    const expectedOrg = role === 'verifier' ? barrierTarget?.qaInstanceId : barrierTarget?.reviewInstanceId
    if (expectedOrg && (rawVerdict as { instanceId?: unknown }).instanceId !== expectedOrg) {
      throw new Error(`验证文件 ${matched.path} 的 verdict.instanceId 必须为当前部门 ${expectedOrg}。`)
    }
    if (!isDeepStrictEqual((rawVerdict as { binding?: unknown }).binding, entry.binding)) {
      throw new Error(`验证文件 ${matched.path} 的 verdict.binding 必须与外层 binding 完全一致。`)
    }

    if (role === 'verifier') {
      const parsedQa = QaVerdictSchema.safeParse(rawVerdict)
      if (!parsedQa.success) {
        const details = parsedQa.error.issues.map(i => `verdict.${i.path.join('.') || '<root>'}: ${i.message}`).slice(0, 3).join('；')
        throw new Error(`验证文件 ${matched.path} 的 verdict 结构无效（${details}）。`)
      }
      const qa = parsedQa.data
      if (!qa.corePathEvidence && !qa.userJourneyEvidence) {
        throw new Error(`验证文件 ${matched.path} 必须至少提供 corePathEvidence 或 userJourneyEvidence 之一。`)
      }
      if (!uniqueEvidenceRefs([qa.suiteEvidence, qa.corePathEvidence, qa.userJourneyEvidence,
        ...qa.evidence.map(item => item.evidenceRef), ...(qa.dynamicEvidence?.map(item => item.evidenceRef) ?? [])])) {
        throw new Error(`验证文件 ${matched.path} 的 suiteEvidence、corePathEvidence/userJourneyEvidence 与各项 evidenceRef 必须互不重复。`)
      }
      if (qa.verdict === 'passed' && qa.dynamicEvidence?.some(item => item.verdict !== 'passed')) {
        throw new Error(`验证文件 ${matched.path} 为通过（passed）时，verdict.dynamicEvidence 中不能包含未通过项。`)
      }
      if (qa.verdict === 'passed' && !verifyAcceptanceCoverage(spec, qa.evidence)) {
        throw new Error(`验证文件 ${matched.path} 为通过（passed）时，verdict.evidence 必须覆盖全部必验项且 evidenceRef 互不重复。`)
      }
      continue
    }

    const parsedQuality = QualityVerdictSchema.safeParse(rawVerdict)
    if (!parsedQuality.success) {
      const details = parsedQuality.error.issues.map(i => `verdict.${i.path.join('.') || '<root>'}: ${i.message}`).slice(0, 3).join('；')
      throw new Error(`验证文件 ${matched.path} 的 verdict 结构无效（${details}）。`)
    }
    const review = parsedQuality.data
    if (!uniqueEvidenceRefs([review.codeEvidence, review.permissionsEvidence, review.testIntegrityEvidence,
      ...(review.forbiddenChangeEvidence?.map(item => item.evidenceRef) ?? [])])) {
      throw new Error(`验证文件 ${matched.path} 的 codeEvidence、permissionsEvidence、testIntegrityEvidence 与 forbiddenChangeEvidence[].evidenceRef 必须互不重复。`)
    }
    if (review.verdict === 'passed') {
      const remainingForbidden = new Set(spec.forbiddenChanges)
      for (const item of review.forbiddenChangeEvidence ?? []) {
        if (!remainingForbidden.delete(item.change) || !item.unchanged) {
          throw new Error(`验证文件 ${matched.path} 为通过（passed）时，verdict.forbiddenChangeEvidence 必须与禁止改动项一一对应且全部为 unchanged: true（${item.change}）。`)
        }
      }
      if (remainingForbidden.size > 0) {
        throw new Error(`验证文件 ${matched.path} 为通过（passed）时，verdict.forbiddenChangeEvidence 缺少禁止改动项的确认记录：${[...remainingForbidden].join('、')}。`)
      }
    }
  }
}
