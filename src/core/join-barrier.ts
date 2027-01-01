/** Combine authenticated observations only. Neither worker summaries nor tool arguments can grant release authority. */
import { z } from 'zod'
import { key } from './ids.ts'
import { AcceptanceEvidenceSchema, AcceptanceSpecSchema, CandidateBindingSchema, VerificationReferenceSchema as ref,
  revalidateCandidate, verifyAcceptanceCoverage, type AcceptanceSpec, type CandidateBinding, type CurrentRemoteState } from './acceptance-spec.ts'

const verdict = z.enum(['passed', 'failed'])
const producer = { instanceId: ref, binding: CandidateBindingSchema, verdict }
const text = z.string().max(20000).refine(value => value.isWellFormed() && !!value.trim())
const dynamicCase = z.strictObject({ id: ref, reason: text, action: text, expected: text }).readonly()
const reproduction = z.strictObject({ requestId: ref, caseId: ref, verdict, evidenceRef: ref }).readonly()
const unchanged = z.strictObject({ change: text, unchanged: z.boolean(), evidenceRef: ref }).readonly()
export const QaVerdictSchema = z.strictObject({
  ...producer, evidence: z.array(AcceptanceEvidenceSchema).max(500).readonly(), suiteEvidence: ref,
  corePathEvidence: ref.optional(), userJourneyEvidence: ref.optional(),
  dynamicEvidence: z.array(reproduction).max(500).readonly().optional(),
}).readonly()
export const QualityVerdictSchema = z.strictObject({
  ...producer, reviewMode: z.literal('static').optional(), codeEvidence: ref, permissionsEvidence: ref, testIntegrityEvidence: ref,
  forbiddenChangeEvidence: z.array(unchanged).max(500).readonly().optional(),
  dynamicCases: z.array(dynamicCase).max(500).refine(cases => new Set(cases.map(item => item.id)).size === cases.length)
    .readonly().optional(),
}).readonly()
export const ReleaseApprovalSchema = z.strictObject({
  binding: CandidateBindingSchema, action: z.enum(['merge', 'deploy']), userId: ref, manual: z.boolean(),
}).readonly()
export type QaVerdict = z.infer<typeof QaVerdictSchema>
export type QualityVerdict = z.infer<typeof QualityVerdictSchema>
export type ReleaseApproval = z.infer<typeof ReleaseApprovalSchema>

/** The caller resolves actors from their original assignments and approval from the authenticated user command. */
export interface JoinBarrierInput {
  spec: AcceptanceSpec
  binding: CandidateBinding
  currentRemoteState: CurrentRemoteState
  authorInstanceId: string
  qa?: QaVerdict
  review?: QualityVerdict
  isSelfRepo: boolean
  action: ReleaseApproval['action']
  explicitReleaseApproval?: ReleaseApproval
}

/** Bind every requested case to its exact instructions, reviewer, static findings and candidate across restarts. */
export function requestDynamicVerification(review: QualityVerdict) {
  const parsed = QualityVerdictSchema.safeParse(review)
  if (!parsed.success || !parsed.data.dynamicCases?.length) throw new Error('请写清需要补测的操作、原因和预期结果。')
  const { binding, dynamicCases, instanceId, codeEvidence, permissionsEvidence, testIntegrityEvidence, forbiddenChangeEvidence } = parsed.data
  const requestId = key('dynamic-review', instanceId, JSON.stringify(binding), codeEvidence, permissionsEvidence,
    testIntegrityEvidence, JSON.stringify(forbiddenChangeEvidence ?? []), JSON.stringify(dynamicCases))
  return Object.freeze({ requestId, binding, dynamicCases })
}
export type DynamicReviewRequest = ReturnType<typeof requestDynamicVerification>
export interface JoinResult {
  status: 'pending' | 'failed' | 'stale' | 'dynamic_verification_required' | 'verified_waiting_user_confirm' | 'approved'
  message: string
  dynamicReviewRequest?: DynamicReviewRequest
}

function current({ spec, binding, currentRemoteState }: JoinBarrierInput): boolean {
  return revalidateCandidate(binding, currentRemoteState) && AcceptanceSpecSchema.safeParse(spec).success
    && binding.acceptanceSpecDigest === spec.acceptanceSpecDigest
}

function staleReason(input: JoinBarrierInput): string {
  const { repoId, baseRef, baseSha, headSha, candidateTreeSha, acceptanceSpecDigest } = input.binding ?? {}
  const remote = input.currentRemoteState
  if (!remote || remote.repoId !== repoId || remote.baseRef !== baseRef) return '仓库或目标分支已变化，请重新核对拉取请求。'
  if ((remote.currentBaseSha ?? remote.baseSha) !== baseSha)
    return '目标分支已有新提交，请基于最新提交重新检查合并结果并验证。'
  if (remote.headSha !== headSha || remote.candidateTreeSha !== candidateTreeSha)
    return '代码或合并后的文件已变化，请重新验证。'
  if (remote.acceptanceSpecDigest !== acceptanceSpecDigest || input.spec?.acceptanceSpecDigest !== acceptanceSpecDigest)
    return '验收要求已变化，请按最新要求重新验证。'
  return '验证记录与当前候选版本不符，请重新验证。'
}

/** Merge and production are separate actions. No grant can expand the original milestone or survive candidate drift. */
export function requiresMergeConfirmation(input: JoinBarrierInput): boolean {
  const approval = ReleaseApprovalSchema.safeParse(input.explicitReleaseApproval)
  if (!approval.success || !current(input) || approval.data.action !== input.action
    || !revalidateCandidate(approval.data.binding, input.binding) || typeof input.isSelfRepo !== 'boolean'
    || (input.isSelfRepo && !approval.data.manual)) return true
  return input.spec.targetMilestone !== 'deployed_prod' && !(input.spec.targetMilestone === 'merged' && input.action === 'merge')
}

function reviewedScope(spec: AcceptanceSpec, review: QualityVerdict) {
  const changes = new Set(spec.forbiddenChanges)
  for (const item of review.forbiddenChangeEvidence ?? []) {
    if (!changes.delete(item.change) || !item.unchanged) return false
  }
  return changes.size === 0
}

function checkReproduction(review: QualityVerdict, qa: QaVerdict | undefined, used: Set<string>): JoinResult | undefined {
  const results = qa?.dynamicEvidence ?? []
  if (!review.dynamicCases?.length) {
    if (results.length) return { status: 'stale', message: '补测记录没有对应的审核要求，请核对原始审核记录。' }
    return
  }
  const request = requestDynamicVerification(review)
  const remaining = new Set(request.dynamicCases.map(item => item.id))
  for (const result of results) {
    if (result.requestId !== request.requestId || !remaining.delete(result.caseId) || used.has(result.evidenceRef))
      return { status: 'stale', message: '补测记录与本次要求不符或证据重复，请按最新要求重新测试。' }
    if (result.verdict !== 'passed') return { status: 'failed', message: '指定的补测没有通过，请先修复问题。' }
    used.add(result.evidenceRef)
  }
  if (remaining.size) {
    // Keep the original request identity so a retry can contribute only the missing observations.
    const dynamicCases = Object.freeze(request.dynamicCases.filter(item => remaining.has(item.id)))
    return { status: 'dynamic_verification_required', dynamicReviewRequest: Object.freeze({ ...request, dynamicCases }),
      message: '质量审核提出了补测要求，请独立测试人员核对指定操作和结果。' }
  }
}

/** Either department may finish first. Re-evaluate both persisted verdicts against a fresh remote observation on every use. */
export class JoinBarrier {
  /** A child returns its own verified work to its parent. It cannot grant a
   * merge, and it need not wait for the other department to finish. */
  handOffIssue(input: JoinBarrierInput, role: 'verifier' | 'reviewer'): JoinResult | undefined {
    if (role === 'reviewer') {
      if (!input.review) {
        return {
          status: 'failed',
          message: '缺少本部门的结构化质量审核记录（请在本次提交的制品中包含 verification/quality.json，内含 prNumber、6 字段 binding 与 verdict 对象）。',
        }
      }
      return this.invalidEvidence({ ...input, qa: undefined }, new Set())
    }
    if (!input.qa) {
      return {
        status: 'failed',
        message: '缺少本部门的结构化独立测试记录（请在本次提交的制品中包含 verification/qa.json，内含 prNumber、6 字段 binding 与 verdict 对象）。',
      }
    }
    const used = new Set<string>()
    if (!input.qa.dynamicEvidence?.length) return this.invalidEvidence({ ...input, review: undefined }, used)
    if (!input.review) {
      return {
        status: 'failed',
        message: '存在补测结果 dynamicEvidence 时，需要同时核对质量审核部的审核记录。',
      }
    }
    return this.invalidEvidence(input, used) ?? checkReproduction(input.review, input.qa, used)
  }

  canHandOff(input: JoinBarrierInput, role: 'verifier' | 'reviewer'): boolean {
    return !this.handOffIssue(input, role)
  }

  private invalidEvidence(input: JoinBarrierInput, used: Set<string>): JoinResult | undefined {
    const { qa, review, authorInstanceId, binding, spec } = input
    if (!current(input) || qa && !revalidateCandidate(qa.binding, binding) || review && !revalidateCandidate(review.binding, binding))
      return { status: 'stale', message: staleReason(input) }
    const parsedQa = qa ? QaVerdictSchema.safeParse(qa) : undefined
    const parsedReview = review ? QualityVerdictSchema.safeParse(review) : undefined
    if (!ref.safeParse(authorInstanceId).success || (parsedQa && !parsedQa.success)
      || (parsedReview && !parsedReview.success)) {
      const details = [
        ...(!ref.safeParse(authorInstanceId).success ? ['authorInstanceId'] : []),
        ...(parsedQa && !parsedQa.success ? parsedQa.error.issues.map(i => `qa.${i.path.join('.') || '<root>'}:${i.message}`) : []),
        ...(parsedReview && !parsedReview.success ? parsedReview.error.issues.map(i => `review.${i.path.join('.') || '<root>'}:${i.message}`) : []),
      ].slice(0, 3)
      return {
        status: 'failed',
        message: details.length
          ? `缺少完整的独立测试或质量审核记录，请核对参与部门和证据（${details.join('；')}）。`
          : '缺少完整的独立测试或质量审核记录，请核对参与部门和证据。',
      }
    }
    if (authorInstanceId === qa?.instanceId || authorInstanceId === review?.instanceId || qa && qa.instanceId === review?.instanceId)
      return { status: 'failed', message: '研发、独立测试和质量审核需要由不同部门完成。' }
    if (review) {
      if (!(review.verdict === 'passed' && reviewedScope(spec, review)))
        return { status: 'failed', message: '质量审核未通过，或尚未逐项确认禁止修改的内容保持不变。' }
      for (const evidence of [review.codeEvidence, review.permissionsEvidence, review.testIntegrityEvidence,
        ...review.forbiddenChangeEvidence?.map(item => item.evidenceRef) ?? []]) {
        if (used.has(evidence)) return { status: 'failed', message: '请为各项质量检查分别提供证据。' }
        used.add(evidence)
      }
    }
    if (qa) {
      if (!(qa.verdict === 'passed' && verifyAcceptanceCoverage(spec, qa.evidence)))
        return { status: 'failed', message: '独立测试未通过，或仍有必验项缺少通过记录。' }
      if (!qa.corePathEvidence && !qa.userJourneyEvidence || qa.suiteEvidence === qa.corePathEvidence || qa.suiteEvidence === qa.userJourneyEvidence
        || qa.evidence.some(item => item.evidenceRef === qa.suiteEvidence))
        return { status: 'failed', message: '请分别提供测试套件结果和实际用户操作的记录。' }
      const evidence = [qa.suiteEvidence, qa.corePathEvidence, qa.userJourneyEvidence, ...qa.evidence.map(item => item.evidenceRef)]
      if (evidence.some(item => item && used.has(item))) return { status: 'failed', message: '独立测试和质量审核需要分别提供证据。' }
      for (const item of evidence) if (item) used.add(item)
    }
  }

  evaluate(input: JoinBarrierInput): JoinResult {
    const { qa, review } = input
    const used = new Set<string>()
    const invalid = this.invalidEvidence(input, used)
    if (invalid) return invalid
    const reproduction = review && checkReproduction(review, qa, used)
    if (reproduction) return reproduction
    if (!qa || !review) return { status: 'pending', message: '还在等独立测试和质量审核的结果。' }
    if (requiresMergeConfirmation(input))
      return { status: 'verified_waiting_user_confirm', message: '验证已通过 · 等你确认合并/上线' }
    return { status: 'approved', message: input.action === 'merge' ? '验证已通过，你已同意合并。' : '验证已通过，你已同意上线。' }
  }
}
export const joinBarrier = new JoinBarrier()
