import { createHash } from 'node:crypto'
import { z } from 'zod'
import { GithubDraftBranchSchema, GithubDraftRepositorySchema } from '../github-draft-refs.ts'

const id = z.string().min(1).max(200)
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const branches = z.object({ repository: GithubDraftRepositorySchema, head: GithubDraftBranchSchema, base: GithubDraftBranchSchema }).strict()
const candidate = branches.extend({ candidateSha: sha, baseSha: sha })
const distinct = (value: { head: string; base: string }) => value.head !== value.base
/** The original user order identifies the same delivery through retries and both levels of review. */
export function githubDraftOperationId(instanceId: string, workRef: string, repository: string, head: string, base: string): string {
  return createHash('sha256').update(JSON.stringify([instanceId, workRef, repository.toLowerCase(), head, base])).digest('hex')
}
export const GithubDraftBranchesSchema = branches.refine(distinct, 'Source and target branches must differ')
export const GithubDraftInspectionRequestSchema = branches.extend({ ticketId: id, assignmentId: id }).refine(distinct)
export const GithubDraftObservationSchema = branches.extend({ headSha: sha.nullable(), baseSha: sha, currentBaseSha: sha.optional() }).refine(distinct)
export type GithubDraftInspectionRequest = z.infer<typeof GithubDraftInspectionRequestSchema>
export type GithubDraftObservation = z.infer<typeof GithubDraftObservationSchema>
export const GithubDraftCandidateSchema = candidate.refine(distinct, 'Source and target branches must differ')
export const GithubDraftRequestSchema = candidate.extend({ ticketId: id, assignmentId: id }).strict().refine(distinct)
export const GithubDraftReceiptSchema = candidate.extend({
  operationId: id, number: z.number().int().positive().safe(), url: z.string().url(),
  draft: z.literal(true), observedBaseSha: sha,
}).strict().refine(distinct).refine(value =>
  value.url.toLowerCase() === `https://github.com/${value.repository}/pull/${value.number}`.toLowerCase(),
'Draft receipt URL does not name this repository and PR')
export type GithubDraftCandidate = z.infer<typeof GithubDraftCandidateSchema>
export type GithubDraftRequest = z.infer<typeof GithubDraftRequestSchema>
export type GithubDraftReceipt = z.infer<typeof GithubDraftReceiptSchema>

const pack = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().positive().safe() }).strict()
export const GithubDraftSeedSchema = branches.extend({ baseSha: sha, headSha: sha.nullable(),
  operationId: z.string().regex(/^[a-f0-9]{64}$/), seed: pack }).strict().refine(distinct)
export type GithubDraftSeed = z.infer<typeof GithubDraftSeedSchema>
export const GithubDraftLocalProofSchema = z.object({ operationId: z.string().regex(/^[a-f0-9]{64}$/),
  expectedHead: sha.nullable(), commits: z.array(sha).min(1), pack }).strict()
export type GithubDraftLocalProof = z.infer<typeof GithubDraftLocalProofSchema>

const operationId = z.string().regex(/^[a-f0-9]{64}$/)
export const GithubDraftHistoryRegistrationSchema = candidate.extend({ operationId, ownerInstanceId: id, ticketId: id, workRef: id }).strict().refine(distinct)
export type GithubDraftHistoryRegistration = z.infer<typeof GithubDraftHistoryRegistrationSchema>
export const GithubDraftHistorySchema = z.object({
  operationId, state: z.enum(['unissued', 'pending', 'pushed', 'pull', 'conflict', 'unavailable']),
  message: z.string().min(1).max(6000), actualHeadSha: sha.nullable().optional(), actualBaseSha: sha.nullable().optional(),
  reconciliation: z.enum(['pending', 'settled']).optional(),
  pullRead: z.enum(['current', 'cached']).optional(),
  pull: z.object({ number: z.number().int().positive().safe(), url: z.string().url(),
    state: z.enum(['open', 'closed']), draft: z.boolean(), headSha: sha, baseSha: sha }).strict().optional(),
}).strict().refine(value => value.state !== 'pull' || value.pull !== undefined && value.pullRead !== 'cached')
  .refine(value => !value.pullRead || value.pull !== undefined)
export type GithubDraftHistory = z.infer<typeof GithubDraftHistorySchema>

/** The two owners independently attest both sides of the persisted delegation. */
export const GithubDraftLinkSchema = z.object({
  delegationId: id, parentInstanceId: id, parentTicketId: id, parentAssignmentId: id, parentDecisionId: id,
  childInstanceId: id, childTicketId: id, childAssignmentId: id, childDecisionId: id,
}).strict()
export type GithubDraftLink = z.infer<typeof GithubDraftLinkSchema>
export const GithubDraftHopSchema = z.object({
  request: z.union([GithubDraftRequestSchema, GithubDraftInspectionRequestSchema]), ticketId: id, assignmentId: id, child: GithubDraftLinkSchema.optional(),
}).strict()
