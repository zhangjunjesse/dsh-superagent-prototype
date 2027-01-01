/** Immutable criteria and the exact Git candidate to which observations apply. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { GithubDraftBranchSchema } from '../github-draft-refs.ts'

const identifier = z.string().min(1).max(500).refine(value =>
  value === value.trim() && value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value))
export { identifier as VerificationReferenceSchema }
const text = z.string().max(20000).refine(value => !!value.trim() && value.isWellFormed())
const digest = z.string().regex(/^[a-f0-9]{64}$/)
export { digest as AcceptanceSpecDigestSchema }
const criterion = z.strictObject({ id: identifier, description: text })

/** Input fields are separate so the orchestrator cannot choose a digest or supply verification facts. */
export const AcceptanceSpecInputSchema = z.strictObject({
  criteria: z.array(criterion).min(1).max(500),
  mandatoryIds: z.array(identifier).min(1).max(500),
  forbiddenChanges: z.array(text).max(500),
  targetMilestone: z.enum(['demo_only', 'pr_ready', 'merged', 'deployed_prod']),
}).refine(({ criteria, mandatoryIds }) => {
  const ids = new Set(criteria.map(item => item.id))
  return ids.size === criteria.length && new Set(mandatoryIds).size === mandatoryIds.length
    && mandatoryIds.every(id => ids.has(id))
}, '验收项编号不能重复，每个必验项都要有对应的要求。')

// Freeze only the parsed copy. Marking the tool's input fields as readOnly would prevent a caller from supplying them.
function snapshotFields({ criteria, mandatoryIds, forbiddenChanges, targetMilestone }: z.infer<typeof AcceptanceSpecInputSchema>) {
  return { criteria: Object.freeze(criteria.map(item => Object.freeze(item))), mandatoryIds: Object.freeze(mandatoryIds),
    forbiddenChanges: Object.freeze(forbiddenChanges), targetMilestone }
}
export type AcceptanceSpecInput = ReturnType<typeof snapshotFields>

/** Preserve the user's text and ordering. Neither object key order nor a stored digest is part of the input. */
export function acceptanceSpecDigest({ criteria, mandatoryIds, forbiddenChanges, targetMilestone }: AcceptanceSpecInput): string {
  const fields = { criteria: criteria.map(({ id, description }) => ({ id, description })), mandatoryIds, forbiddenChanges, targetMilestone }
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/** A serialized snapshot must also validate when loaded again from the ticket store. */
export const AcceptanceSpecSchema = AcceptanceSpecInputSchema.safeExtend({ acceptanceSpecDigest: digest.optional() })
  .transform((spec, context) => {
    const calculated = acceptanceSpecDigest(spec)
    if (spec.acceptanceSpecDigest !== undefined && spec.acceptanceSpecDigest !== calculated) {
      context.addIssue({ code: 'custom', message: '验收要求已变化，请按最新要求重新验证。' })
      return z.NEVER
    }
    return { ...snapshotFields(spec), acceptanceSpecDigest: calculated }
  }).readonly()
export type AcceptanceSpec = z.infer<typeof AcceptanceSpecSchema>

export const AcceptanceEvidenceSchema = z.strictObject({
  criterionId: identifier, verdict: z.enum(['passed', 'failed']), evidenceRef: identifier,
}).readonly()
export type AcceptanceEvidence = z.infer<typeof AcceptanceEvidenceSchema>
const evidenceSet = z.array(AcceptanceEvidenceSchema).max(500)

/** Check one authenticated producer's observations at a time. Never combine self-tests with independent QA. */
export function verifyAcceptanceCoverage(spec: AcceptanceSpec, evidence: readonly AcceptanceEvidence[]): boolean {
  const snapshot = AcceptanceSpecSchema.safeParse(spec), observations = evidenceSet.safeParse(evidence)
  if (!snapshot.success || snapshot.data.acceptanceSpecDigest !== spec.acceptanceSpecDigest || !observations.success) return false
  const criteria = new Set(spec.criteria.map(item => item.id)), refs = new Set<string>()
  const verdicts = new Map<string, AcceptanceEvidence['verdict']>()
  for (const { criterionId, verdict, evidenceRef } of observations.data) {
    if (!criteria.has(criterionId) || verdicts.has(criterionId) || refs.has(evidenceRef)) return false
    verdicts.set(criterionId, verdict)
    refs.add(evidenceRef)
  }
  return spec.mandatoryIds.every(id => verdicts.get(id) === 'passed')
}

const objectId = z.string().regex(/^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
export const CandidateBindingSchema = z.strictObject({
  repoId: identifier, baseRef: GithubDraftBranchSchema, baseSha: objectId, headSha: objectId,
  candidateTreeSha: objectId, acceptanceSpecDigest: digest,
}).refine(({ baseSha, headSha, candidateTreeSha }) => baseSha !== headSha
  && baseSha.length === headSha.length && headSha.length === candidateTreeSha.length).readonly()
export type CandidateBinding = z.infer<typeof CandidateBindingSchema>
export type CurrentRemoteState = Omit<CandidateBinding, 'baseSha'> &
  ({ baseSha: string; currentBaseSha?: string } | { baseSha?: string; currentBaseSha: string })

/** The branch observer can return the original baseSha and the newer currentBaseSha together. Both must agree. */
export function revalidateCandidate(binding: CandidateBinding, currentRemoteState: CurrentRemoteState): boolean {
  if (!CandidateBindingSchema.safeParse(binding).success || !currentRemoteState) return false
  const { repoId, baseRef, baseSha, currentBaseSha = baseSha, headSha, candidateTreeSha, acceptanceSpecDigest } = currentRemoteState
  return repoId === binding.repoId && baseRef === binding.baseRef && currentBaseSha === binding.baseSha
    && (baseSha === undefined || baseSha === binding.baseSha) && headSha === binding.headSha
    && candidateTreeSha === binding.candidateTreeSha && acceptanceSpecDigest === binding.acceptanceSpecDigest
}
