/** Versioned local results passed only through verified task and assignment bindings. */
import { z } from 'zod'

/** A handoff identifies immutable Git objects. It grants neither a path nor a repository permission. */
const objectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const repositoryName = z.string().min(1).max(200).refine(name => name.isWellFormed() && name === name.trim()
  && !/[\\/:*?"<>|\x00-\x1f\x7f]|[.]$/.test(name))
const branchName = z.string().min(1).max(255).refine(name => name.isWellFormed() && !name.startsWith('-')
  && !/[\x00-\x20\x7f~^:?*\\\[]|\.\.|@\{|[.]$/.test(name)
  && name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')))
export const CodeCoordinateSchema = z.strictObject({
  repoId: repositoryName, alias: repositoryName.optional(),
  slug: z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/).max(300).optional(),
  branch: branchName.optional(), baseSha: objectId, headSha: objectId, treeSha: objectId.optional(),
  prNumber: z.number().int().positive().safe().optional(),
}).refine(value => value.baseSha.length === value.headSha.length && (!value.treeSha || value.treeSha.length === value.headSha.length),
  '同一仓库的 Git 编号格式不一致，请核对后再交接。')
export type CodeCoordinate = z.infer<typeof CodeCoordinateSchema>
export const CODE_COORDINATES_MAX_BYTES = 4096
export const CodeCoordinatesSchema = z.array(CodeCoordinateSchema).max(8).refine(items => {
  const aliases = items.flatMap(item => item.alias ? [item.alias.normalize('NFC').toLowerCase()] : [])
  return new Set(aliases).size === aliases.length && new Set(items.map(item => item.repoId.normalize('NFC'))).size === items.length
}, '同一仓库或别名重复出现，请核对要交接的版本。')
  .refine(codeCoordinates => Buffer.byteLength(JSON.stringify({ codeCoordinates })) < CODE_COORDINATES_MAX_BYTES, '仓库版本信息过长，请缩短别名或分支名称。')

/** Check every path segment, including entries inside archives inspected during registration. */
export function repositoryPayloadPath(path: string): boolean {
  return path.normalize('NFKC').replaceAll('\\', '/').split('/').some(part =>
    /^(?:\.git|node_modules|\.venv|venv|__pycache__)$|(?:\.git|(?:^|[._-])node_modules)\.(?:tar(?:\.(?:gz|xz|bz2|zst))?|tgz|zip|7z|rar)$/i.test(part.replace(/[. ]+$/, '')))
}
export const repositoryHandoffError = '部门之间不能直接传送代码仓库或依赖目录，请改传仓库的 Git 分支和提交编号（SHA）。'
const repositoryPayloadIssue = { message: repositoryHandoffError, params: { reason: 'repository-payload' } }

export const artifactPath = z.string().min(1).max(1000).refine(value => !value.includes('\\') && !value.includes(':') && !value.includes('\0')
  && !value.startsWith('/') && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'), 'Artifact path must stay within its task')
export const ArtifactVersionSchema = z.object({ path: artifactPath, sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().nonnegative(),
  /** Files registered together share a version URL directory, preserving relative HTML/CSS/image references. */
  bundle: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict()
export const ArtifactReferenceSchema = z.object({ instanceId: z.string().min(1).max(200), ticketId: z.string().min(1).max(200),
  assignmentId: z.string().min(1).max(200), version: ArtifactVersionSchema }).strict()
export type ArtifactReference = z.infer<typeof ArtifactReferenceSchema>
export const ArtifactReadSchema = z.object({ artifact: ArtifactReferenceSchema, offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(262144).default(262144) }).strict()
export type ArtifactRead = z.infer<typeof ArtifactReadSchema>
export const ArtifactTransferSchema = ArtifactReadSchema.extend({ ticketId: z.string().min(1), assignmentId: z.string().min(1) }).strict()
export interface ArtifactChunk { data: string; nextOffset: number | null }
/** Producer-issued metadata, retained only by the real host and never accepted from a transfer caller. */
export const ArtifactVerificationSchema = z.object({ artifact: ArtifactReferenceSchema, file: z.string().min(1).max(12000),
  stamp: z.string().max(256).regex(/^-?\d+(?::-?\d+){5}$/) }).strict()
export type ArtifactVerification = z.infer<typeof ArtifactVerificationSchema>
/** These envelopes belong to the private host-to-producer IPC, not the receiver transfer API. */
export const ArtifactHostReadSchema = ArtifactReadSchema.extend({ verification: ArtifactVerificationSchema.optional() }).strict()
export const ArtifactHostChunkSchema = z.object({ chunk: z.object({ data: z.string().max(349528), nextOffset: z.number().int().nonnegative().nullable() }).strict(),
  verification: ArtifactVerificationSchema }).strict()
export type ArtifactHostChunk = z.infer<typeof ArtifactHostChunkSchema>
export interface HandoffFile extends ArtifactReference { path: string }
/** A version identity includes its original producer and assignment, not a mutable filename alone. */
export function artifactIdentity(item: ArtifactReference) {
  // Match the historical schema order across persisted JSON and normalized transport records.
  const { path, sha256, size, bundle } = item.version
  return JSON.stringify([item.instanceId, item.ticketId, item.assignmentId, { path, sha256, size, bundle }])
}

/** Batch control messages stay small. The ordinary read and transfer schemas above remain strict. */
// The legacy schemas remain strict. Pull stamps are accepted only on the separate authenticated wire variants.
const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const PullStampSchema = z.object({ id: digest, revision: digest, scope: digest }).strict()
export type PullStamp = z.infer<typeof PullStampSchema>
export const ArtifactWireTransferSchema = ArtifactTransferSchema.extend({ pull: PullStampSchema.optional() }).strict()
  .refine(input => !repositoryPayloadPath(input.artifact.version.path), repositoryPayloadIssue)
export const ArtifactProducerReadSchema = ArtifactReadSchema.extend({ pull: PullStampSchema.optional() }).strict()
export type ArtifactProducerRead = z.infer<typeof ArtifactProducerReadSchema>
export const ArtifactProducerHostReadSchema = ArtifactHostReadSchema.extend({ pull: PullStampSchema.optional() }).strict()
export type ArtifactTransfer = z.infer<typeof ArtifactWireTransferSchema>
const participant = z.string().min(1).max(200)
export const PullGrantRequestSchema = z.object({
  parent: z.object({ instanceId: participant, delegationId: participant }).strict(),
  ticketId: participant, assignmentId: participant, artifacts: z.array(ArtifactReferenceSchema),
  operation: z.enum(['catalog', 'activate', 'confirm']), pull: PullStampSchema.optional(),
}).strict().refine(input => !input.artifacts.some(item => repositoryPayloadPath(item.version.path)), repositoryPayloadIssue)
export type PullGrantRequest = z.infer<typeof PullGrantRequestSchema>
export const PullGrantEnvelopeSchema = z.object({ receiver: participant, request: PullGrantRequestSchema }).strict()
export const ArtifactBatchGrantSchema = z.object({
  first: ArtifactWireTransferSchema, manifest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type ArtifactBatchGrant = z.infer<typeof ArtifactBatchGrantSchema>
export interface ArtifactDeadline {
  readonly signal: AbortSignal
  remaining(cleanup?: boolean): number
}
export interface ArtifactLease {
  read(transfer: ArtifactTransfer): Promise<ArtifactChunk>
  close(success: boolean): Promise<void>
}
