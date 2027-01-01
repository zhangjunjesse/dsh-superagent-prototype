import { DelegatedWorkSchema, matchesDelegatedWork, documentWork, documentCoordinates, type DesignApproval } from '../core/delegated-work.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { WorkerDecisionSchema, type WorkerDecision } from '../app/worker-decisions.ts'
import { AcceptanceSpecSchema } from '../core/acceptance-spec.ts'
import { WorkerSkillsSchema, WorkerToolSchema } from './worker-capabilities.ts'
import { DelegationSourceInputSchema, DelegationTaskContextSchema } from '../sources/delegation-context.ts'
import type { ResearchReceipt } from './research-receipt.ts'
import { WorkerHelpAnswerSchema, type WorkerHelpSnapshot } from '../core/worker-help.ts'
import { ArtifactReferenceSchema, ArtifactVersionSchema } from './artifact-contract.ts'
import { GithubDraftReceiptSchema } from './github-draft-contract.ts'
export { DelegationTaskContextSchema, type DelegationTaskContext } from '../sources/delegation-context.ts'

/** Default and maximum UTF-16 characters per authorized delegation-context read. */
export const DELEGATION_CONTEXT_PAGE_CHARS = 8000
export const DELEGATION_CONTEXT_MAX_PAGE_CHARS = 32000

const id = z.string().min(1).max(200)
export const CapabilitySchema = z.object({
  instanceId: id, organizationName: z.string().min(1).max(200), description: z.string().min(1).max(2000),
  tools: z.array(WorkerToolSchema),
  role: id.optional(), roleSkill: id.optional(),
  roleSkills: WorkerSkillsSchema.readonly().optional(), workerSkills: WorkerSkillsSchema.readonly().optional(),
}).strict()
export type Capability = z.infer<typeof CapabilitySchema>

/** Trusted host catalog: readiness limits new routing without changing fixed task bindings. */
export const DelegationCatalogSchema = z.object({
  targets: z.array(CapabilitySchema), readyInstanceIds: z.array(id),
}).strict().superRefine((catalog, context) => {
  const targets = new Set(catalog.targets.map(target => target.instanceId))
  if (targets.size !== catalog.targets.length) context.addIssue({ code: 'custom', message: 'Duplicate delegation target' })
  if (new Set(catalog.readyInstanceIds).size !== catalog.readyInstanceIds.length)
    context.addIssue({ code: 'custom', message: 'Duplicate ready delegation target' })
  if (catalog.readyInstanceIds.some(target => !targets.has(target)))
    context.addIssue({ code: 'custom', message: 'Ready delegation target is not configured' })
})
export type DelegationCatalog = z.infer<typeof DelegationCatalogSchema>

/** Immutable evidence for one accepted parent assignment and its actual receiving assignment. */
export const DelegationLinkSchema = z.object({
  delegationId: id, parentInstanceId: id, parentTicketId: id, parentAssignmentId: id, parentDecisionId: id,
  childInstanceId: id, childTicketId: id, childAssignmentId: id, childDecisionId: id,
  tools: z.array(WorkerToolSchema).min(1), scope: z.string().min(1).max(20000),
  strength: z.enum(['explicit', 'inferred']), assignment: z.string().max(1_000_000),
}).strict()
export type DelegationLink = z.infer<typeof DelegationLinkSchema>
const LineageSchema = z.array(DelegationLinkSchema).max(60).superRefine((links, context) => {
  const instances = new Set<string>()
  for (const [index, link] of links.entries()) {
    if (!index) instances.add(link.parentInstanceId)
    if (instances.has(link.childInstanceId)) context.addIssue({ code: 'custom', message: 'Delegation lineage contains a cycle' })
    instances.add(link.childInstanceId)
    const previous = links[index - 1]
    if (previous && (previous.childInstanceId !== link.parentInstanceId || previous.childTicketId !== link.parentTicketId
      || previous.childAssignmentId !== link.parentAssignmentId || previous.childDecisionId !== link.parentDecisionId
      || link.tools.some(tool => !previous.tools.includes(tool))))
      context.addIssue({ code: 'custom', message: 'Delegation lineage changed a fixed task, assignment or permission' })
  }
})

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const sourceFile = <P extends string>(path: P) => z.strictObject({
  path: z.literal(path), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  content: z.string().refine(text => text.isWellFormed() && Buffer.byteLength(text) <= 128 * 1024),
}).refine(file => sha256(file.content) === file.sha256, 'Research file digest mismatch')

/** The host supplies these bytes only on the authenticated first hop, never via model context. */
export const ResearchSourceSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.tuple([sourceFile('scripts/rsi-metrics.mjs'), sourceFile('scripts/rsi-metrics.test.mjs')]),
}).refine(snapshot => snapshot.digest === sha256(JSON.stringify(snapshot.files.map(file => [file.path, file.sha256]))),
  'Research snapshot digest mismatch')
export type ResearchSource = z.infer<typeof ResearchSourceSchema>

/** The host binds sourceInstanceId; model tool arguments cannot set any identity or grant. */
export const DelegationRequestSchema = z.object({
  delegatedWork: DelegatedWorkSchema.optional(),
  targetInstanceId: id, delegationId: id, parentTicketId: id, parentAssignmentId: id, parentDecisionId: id,
  operation: z.enum(['submit', 'query', 'append', 'answer', 'stop', 'help', 'note']), commandId: id,
  help: WorkerHelpAnswerSchema.extend({ assignmentId: id, artifacts: z.array(ArtifactReferenceSchema).optional() }).optional(),
  text: z.string().min(1).max(1_000_000).optional(), tools: z.array(WorkerToolSchema),
  questionId: id.optional(), path: z.array(id).min(1).max(60),
  /** Completed receiving bindings preceding this send; absent only for old single-hop records. */
  lineage: LineageSchema.optional(),
  /** A delegated snapshot already has a digest. Only the original acceptance may mint it. */
  acceptanceSpec: z.preprocess((value, context) => {
    if (!value || typeof value !== 'object' || !('acceptanceSpecDigest' in value) || typeof value.acceptanceSpecDigest !== 'string')
      context.addIssue({ code: 'custom', message: '缺少原始验收要求的核对信息。' })
    return value
  }, AcceptanceSpecSchema).optional(),
  /** Optional only for persisted requests from the previous version. Every new proxy start supplies it. */
  taskContext: DelegationTaskContextSchema.extend({ researchSource: ResearchSourceSchema.optional() }).optional(),
  /** Original admitted human material for this control; supplied by the owning runtime, not model arguments. */
  inputContext: DelegationSourceInputSchema.optional(),
}).strict().superRefine((request, context) => {
  if (request.delegatedWork && !documentWork(request.delegatedWork) && request.acceptanceSpec?.targetMilestone === 'deployed_prod'
    && !request.delegatedWork.requiresDesignReview)
    context.addIssue({ code: 'custom', message: '生产上线必须先通过独立评审。' })
  if (request.delegatedWork && !matchesDelegatedWork(request.delegatedWork, request.path.at(-1)!, request.targetInstanceId,
    request.parentTicketId, request.acceptanceSpec?.acceptanceSpecDigest))
    context.addIssue({ code: 'custom', message: '委派阶段与原任务、负责部门或验收要求不符。' })
  if (documentWork(request.delegatedWork) && (request.taskContext?.researchSource ||
    request.taskContext?.materialRequirements?.some(item => !documentCoordinates(item.codeCoordinates))))
    context.addIssue({ code: 'custom', message: '方案工作不能包含代码改动或拉取请求。' })
  if (request.operation === 'note' && (!request.text?.trim() || request.questionId !== undefined || request.inputContext !== undefined))
    context.addIssue({ code: 'custom', message: 'A delegated note requires only factual text without a question or user control' })
  if (request.operation === 'help' ? !request.help || request.taskContext?.materialMode !== 'pull'
    || request.questionId !== undefined || request.inputContext !== undefined || request.text !== undefined && request.text !== request.help.text
    : request.help !== undefined)
    context.addIssue({ code: 'custom', message: 'A help reply requires its own immutable receiving assignment and verified parent context' })
  if (request.taskContext?.researchSource) {
    const { source, researchSource } = request.taskContext
    const markers = source.text.split(/\r?\n/).filter(line => line.startsWith('[RSI-SOURCE/'))
    if (request.operation !== 'submit' || request.targetInstanceId !== 'development' || request.path.length !== 1
      || request.path[0] !== 'root' || !request.tools.includes('read') || !source.human || source.kind !== 'jarvis'
      || source.actor.source !== 'jarvis' || source.origin?.principalId !== source.actor.id || source.origin.originalMessage !== source.text
      || !/^\[RSI-RESEARCH\/[a-f0-9]{64}\]/.test(source.text) || markers.length !== 1 || markers[0] !== `[RSI-SOURCE/${researchSource.digest}]`)
      context.addIssue({ code: 'custom', message: 'Research source requires the original authorized development submission' })
  }
  const links = request.lineage ?? [], last = links.at(-1)
  if (new Set(request.path).size !== request.path.length || request.path.includes(request.targetInstanceId)
    || links.length !== request.path.length - 1 || links.some((link, index) => link.parentInstanceId !== request.path[index]
      || link.childInstanceId !== request.path[index + 1])
    || last && (last.childTicketId !== request.parentTicketId || last.childAssignmentId !== request.parentAssignmentId
      || last.childDecisionId !== request.parentDecisionId || request.tools.some(tool => !last.tools.includes(tool))))
    context.addIssue({ code: 'custom', message: 'Delegation path does not match its immutable task lineage' })
  const origins = [...links.map(link => ({ instanceId: link.parentInstanceId, ticketId: link.parentTicketId, decisionId: link.parentDecisionId })),
    { instanceId: request.path.at(-1), ticketId: request.parentTicketId, decisionId: request.parentDecisionId }]
  const work = request.delegatedWork
  if (work?.kind === 'execution' && work.requiresDesignReview &&
    !origins.some(row => row.instanceId === work.designOwnerInstanceId && row.ticketId === work.designApproval.ownerTicketId))
    context.addIssue({ code: 'custom', message: '未找到负责方案的原部门和工单。' })
  for (const input of [...request.taskContext?.sourceInputs ?? [], ...request.inputContext ? [request.inputContext] : []])
    if (!origins.some(origin => origin.instanceId === input.instanceId && origin.ticketId === input.ticketId && origin.decisionId === input.decisionId))
      context.addIssue({ code: 'custom', message: 'User input does not belong to the fixed accepted task lineage' })
  if (request.inputContext && (!['append', 'answer'].includes(request.operation) || request.text !== request.inputContext.source.text))
    context.addIssue({ code: 'custom', message: 'User input evidence does not match the delegated control text' })
})
export type DelegationRequest = z.infer<typeof DelegationRequestSchema>
export interface DelegationEnvelope { sourceInstanceId: string; request: DelegationRequest }
export const VerifiedArtifactSchema = z.object({ instanceId: id, ticketId: id, title: z.string().min(1).max(1000),
  url: z.string().min(1).max(15000), downloadUrl: z.string().min(1).max(15020), assignmentId: id.optional(), version: ArtifactVersionSchema.optional(),
  originWorkRef: id.optional(), producerTicketId: id.optional(), producerAssignmentId: id.optional() }).strict().refine(item => {
  if (item.originWorkRef !== undefined || item.producerTicketId !== undefined || item.producerAssignmentId !== undefined) {
    if (!item.version || !item.originWorkRef?.trim() || item.producerTicketId !== item.ticketId
      || !item.assignmentId || item.producerAssignmentId !== item.assignmentId) return false
  }
  const prefix = `/jarvis/api/system/${encodeURIComponent(item.instanceId)}/artifacts/${encodeURIComponent(item.ticketId)}/`
  const path = item.version && item.assignmentId ? `@version/${encodeURIComponent(item.assignmentId)}/${item.version.bundle ?? item.version.sha256}/${item.version.path.split('/').map(encodeURIComponent).join('/')}` : undefined
  return item.url.startsWith(prefix) && item.url.length > prefix.length && !/[?#]/.test(item.url) && item.downloadUrl === `${item.url}?download=1`
    && (!item.version || !!item.assignmentId && item.url === prefix + path)
}, 'Artifact URL does not match its fixed instance and ticket')
export type VerifiedArtifact = z.infer<typeof VerifiedArtifactSchema>
export const draftEvidenceLimits = { files: 8, pathBytes: 320, textBytes: 1024, totalTextBytes: 2048 } as const
export const isDraftFileText = (value: string): boolean => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)
const objectSha = z.string().regex(/^[a-f0-9]{40}$/)
const gitEntry = z.object({ mode: z.enum(['100644', '100755', '120000', '160000']), sha: objectSha }).strict()
const changedPath = z.object({ path: z.string().min(1).max(draftEvidenceLimits.pathBytes).refine(path => Buffer.byteLength(path) <= draftEvidenceLimits.pathBytes), status: z.enum(['A', 'M', 'D', 'T']),
  before: gitEntry.nullable(), after: gitEntry.nullable(), bytes: z.number().int().nonnegative().safe().optional(),
  untrustedText: z.string().max(draftEvidenceLimits.textBytes).optional() }).strict().refine(change => {
  if ((change.status === 'A') !== (change.before === null) || (change.status === 'D') !== (change.after === null)) return false
  const regular = change.after?.mode === '100644' || change.after?.mode === '100755'
  if (regular !== (change.bytes !== undefined)) return false
  const text = change.untrustedText
  if (text === undefined) return true
  const size = Buffer.byteLength(text)
  return regular && size === change.bytes && size <= draftEvidenceLimits.textBytes && isDraftFileText(text) &&
    createHash('sha1').update(`blob ${size}\0`).update(text).digest('hex') === change.after?.sha
})
export const GithubDraftFileEvidenceSchema = z.object({ baseSha: objectSha, candidateSha: objectSha, truncated: z.boolean(),
  changes: z.array(changedPath).max(draftEvidenceLimits.files) }).strict().refine(evidence =>
  evidence.changes.reduce((sum, file) => sum + Buffer.byteLength(file.untrustedText ?? ''), 0) <= draftEvidenceLimits.totalTextBytes)
export type GithubDraftFileEvidence = z.infer<typeof GithubDraftFileEvidenceSchema>
export const DelegatedGithubDraftReceiptSchema = z.object({
  instanceId: id, ticketId: id, assignmentId: id, receipt: GithubDraftReceiptSchema, evidence: GithubDraftFileEvidenceSchema.optional(),
}).strict().refine(value => !value.evidence || value.evidence.baseSha === value.receipt.baseSha && value.evidence.candidateSha === value.receipt.candidateSha,
  'Committed file evidence does not match the verified draft versions')
export type DelegatedGithubDraftReceipt = z.infer<typeof DelegatedGithubDraftReceiptSchema>
/** A later assignment can verify a file in the issued draft without becoming the draft's producer. */
export const GithubDraftFileVerificationSchema = z.object({ instanceId: id, ticketId: id, assignmentId: id,
  receipt: GithubDraftReceiptSchema, path: z.string().min(1).max(4096), blobSha: z.string().regex(/^[a-f0-9]{40}$/),
  bytes: z.number().int().nonnegative().safe() }).strict()
export type GithubDraftFileVerification = z.infer<typeof GithubDraftFileVerificationSchema>
/** Immutable missing responsibility, reported by the organization bound to the actual receiving assignment. */
export const DepartmentWaitSchema = z.object({
  id, ownerInstanceId: id, ownerOrganizationName: z.string().min(1).max(200), ticketId: id, assignmentId: id, decisionId: id, reviewId: id,
  responsibility: z.string().min(1).max(2000), requiredTools: z.array(WorkerToolSchema).min(1).max(30),
  instructions: z.string().min(1).max(100000), summary: z.string().min(1).max(1_000_000), at: z.string().min(1),
}).strict()
export type DepartmentWait = z.infer<typeof DepartmentWaitSchema>
export interface DelegationSnapshot {
  designApproval?: DesignApproval;
  /** Receiving owner supports factual inputs without a delegated control Trigger. */
  noteProtocol?: 1;
  delegationId: string; parentTicketId: string; parentAssignmentId: string; childInstanceId: string;
  status: 'pending' | 'running' | 'blocked' | 'failed' | 'completed' | 'stopped' | 'missing';
  ticketId?: string; assignmentId?: string; summary?: string; question?: { id: string; text: string };
  receipts: Record<string, 'pending' | 'applied' | 'denied' | 'conflict' | 'unavailable' | 'ignored'>;
  /** Produced by the child's actual TaskFiles index, never inferred from a model summary. */
  artifacts?: VerifiedArtifact[];
  /** Full, versioned state, independent of the last report and the human question slot. */
  help?: WorkerHelpSnapshot;
  researchVerification?: ResearchReceipt;
  githubDraftReceipt?: DelegatedGithubDraftReceipt;
  githubDraftFileVerification?: GithubDraftFileVerification;
  /** Lifecycle controls acknowledge the bound native turn and background work have drained. */
  executionStopped?: boolean;
  /** A stopped receiver fenced a missing binding before admission. Not a submit or stop receipt. */
  admissionFence?: { revision: 1; submitId: string; requestHash: string };
  launchFailure?: { inputIds: string[]; inputRevision: string; assignmentId: string };
  /** The child Core accepted the commands but the receiving Worker still has no delivery. */
  awaitingWorker?: string[];
  /** Current receiving binding followed by the verified downstream bindings, in execution order. */
  lineage?: DelegationLink[];
  /** Additional live branches, parent before child. Shared prefixes and their assignment text travel only once. */
  parallelLinks?: DelegationLink[];
  /** Prior result paths retained when a later assignment selects a different child or a local Worker. */
  artifactLineages?: DelegationLink[][];
  /** Current missing departments from actual owners on this immutable task path. */
  departmentWaits?: DepartmentWait[];
  /** Structured L1 decisions include the original producer even across later handoffs. */
  workerDecisions?: WorkerDecision[];
  /** Historical decision provenance cannot authorize artifacts, live waits or PR operations. */
  decisionLineages?: DelegationLink[][];
  /** Active producer paths from prior continued rounds for ancestor verification only; grants no artifact or wait authority. */
  producerLineages?: DelegationLink[][];
}
/** Current authority is a tree. Historical artifact paths cannot authorize a live wait or draft. */
export function verifiedCurrentLineages(snapshot: DelegationSnapshot): DelegationLink[][] {
  const primary = verifiedDelegationLineage(snapshot)
  const branches = z.array(DelegationLinkSchema).max(60).parse(snapshot.parallelLinks ?? [])
  if (!branches.length) return primary.length ? [primary] : []
  if (primary.length < 2 || primary.length + branches.length > 60) throw new Error('Invalid parallel delegation tree')
  const paths = new Map(primary.map((link, index) => [link.childInstanceId, primary.slice(0, index + 1)]))
  const parents = new Set(primary.map(link => link.parentInstanceId))
  const ids = new Set(primary.map(link => link.delegationId))
  for (const link of branches) {
    const path = paths.get(link.parentInstanceId)
    if (!path || link.parentInstanceId === primary.at(-1)!.childInstanceId || paths.has(link.childInstanceId) || ids.has(link.delegationId))
      throw new Error('Parallel delegation requires a unique child under its current receiving assignment')
    // Reuse the full single-hop rules for cycles, parent ticket/decision/assignment continuity and grant narrowing.
    paths.set(link.childInstanceId, LineageSchema.parse([...path, link]))
    parents.add(link.parentInstanceId)
    ids.add(link.delegationId)
  }
  return [...paths].filter(([id]) => !parents.has(id)).map(([, path]) => path)
}

/** Compose authenticated current snapshots only. A sibling can supply evidence while another is still pending. */
export function currentDelegationTree(snapshot: DelegationSnapshot, children: DelegationSnapshot[]): Pick<DelegationSnapshot, 'lineage' | 'parallelLinks'> {
  if (!snapshot.lineage) return {}
  const bound = children.filter(child => child.lineage?.length)
  const primary = bound.find(child => child.status !== 'completed') ?? bound[0]
  const lineage = [...snapshot.lineage, ...primary?.lineage ?? []]
  const others = bound.filter(child => child !== primary).flatMap(child => [...child.lineage!, ...child.parallelLinks ?? []])
  const parallelLinks = [...primary?.parallelLinks ?? [], ...others]
  const tree = { lineage, ...(parallelLinks.length ? { parallelLinks } : {}) }
  verifiedCurrentLineages({ ...snapshot, ...tree })
  return tree
}

function currentProducer(snapshot: DelegationSnapshot, bound: { instanceId: string; ticketId: string; assignmentId: string }): boolean {
  return verifiedCurrentLineages(snapshot).some(path => {
    const producer = path.at(-1)!
    return producer.childInstanceId === bound.instanceId && producer.childTicketId === bound.ticketId
      && producer.childAssignmentId === bound.assignmentId
  })
}
/** Only a currently bound leaf producer can supply a draft receipt for this task. */
export function verifiedGithubDraftReceipt(snapshot: DelegationSnapshot): DelegatedGithubDraftReceipt | undefined {
  if (snapshot.githubDraftReceipt === undefined) return
  const bound = DelegatedGithubDraftReceiptSchema.parse(snapshot.githubDraftReceipt)
  if (!currentProducer(snapshot, bound))
    throw new Error('Draft receipt does not belong to the current delegated producer')
  return bound
}
export function verifiedGithubDraftFileCheck(snapshot: DelegationSnapshot): GithubDraftFileVerification | undefined {
  if (!snapshot.githubDraftFileVerification) return
  const check = GithubDraftFileVerificationSchema.parse(snapshot.githubDraftFileVerification)
  if (!currentProducer(snapshot, check)) throw new Error('File verification does not belong to the current reviewing assignment')
  return check
}
export function verifiedDepartmentWaits(snapshot: DelegationSnapshot): DepartmentWait[] {
  const waits = z.array(DepartmentWaitSchema).max(60).parse(snapshot.departmentWaits ?? [])
  const lineage = verifiedCurrentLineages(snapshot).flat()
  if (new Set(waits.map(wait => wait.id)).size !== waits.length || waits.some(wait => !lineage.some(link =>
    link.childInstanceId === wait.ownerInstanceId && link.childTicketId === wait.ticketId
      && link.childAssignmentId === wait.assignmentId && link.childDecisionId === wait.decisionId)))
    throw new Error('Department wait does not belong to the fixed receiving assignment path')
  return waits
}
export function verifiedDelegationLineage(snapshot: DelegationSnapshot): DelegationLink[] {
  const links = LineageSchema.parse(snapshot.lineage ?? []), first = links[0]
  if (first && (first.delegationId !== snapshot.delegationId || first.parentTicketId !== snapshot.parentTicketId
    || first.parentAssignmentId !== snapshot.parentAssignmentId || first.childInstanceId !== snapshot.childInstanceId
    || first.childTicketId !== snapshot.ticketId || first.childAssignmentId !== snapshot.assignmentId))
    throw new Error('Delegation lineage does not match the fixed child task')
  return links
}
function verifiedPriorLineages(rows: DelegationLink[][] | undefined, snapshot: DelegationSnapshot, message: string): DelegationLink[][] {
  const paths = z.array(LineageSchema).parse(rows ?? [])
  for (const path of paths) {
    const first = path[0]
    if (!first || first.delegationId !== snapshot.delegationId || first.parentTicketId !== snapshot.parentTicketId
      || first.parentAssignmentId !== snapshot.parentAssignmentId || first.childInstanceId !== snapshot.childInstanceId
      || first.childTicketId !== snapshot.ticketId) throw new Error(message)
  }
  return paths
}
export function verifiedDecisionLineages(snapshot: DelegationSnapshot): DelegationLink[][] {
  return verifiedPriorLineages(snapshot.decisionLineages, snapshot, 'Worker decision path changed the fixed receiving task')
}
export function verifiedProducerLineages(snapshot: DelegationSnapshot): DelegationLink[][] {
  return verifiedPriorLineages(snapshot.producerLineages, snapshot, 'Producer path changed the fixed receiving task')
}
export function verifiedWorkerDecisions(snapshot: DelegationSnapshot): WorkerDecision[] {
  const rows = z.array(WorkerDecisionSchema).parse(snapshot.workerDecisions ?? [])
  if (!rows.length) return []
  const paths = [...verifiedCurrentLineages(snapshot), ...verifiedDecisionLineages(snapshot)]
  if (new Set(rows.map(row => row.id)).size !== rows.length || rows.some(row =>
    !(row.instanceId === snapshot.childInstanceId && row.ticketId === snapshot.ticketId && row.assignmentId === snapshot.assignmentId)
      && !paths.some(path => {
        const leaf = path.at(-1)!
        return leaf.childInstanceId === row.instanceId && leaf.childTicketId === row.ticketId && leaf.childAssignmentId === row.assignmentId
      }))) throw new Error('Worker decision has no matching delegated producer')
  return rows
}
export function verifiedArtifactLineages(snapshot: DelegationSnapshot): DelegationLink[][] {
  const paths = z.array(LineageSchema).parse(snapshot.artifactLineages ?? [])
  for (const links of paths) {
    const first = links[0]
    if (!first || first.delegationId !== snapshot.delegationId || first.parentTicketId !== snapshot.parentTicketId
      || first.parentAssignmentId !== snapshot.parentAssignmentId || first.childInstanceId !== snapshot.childInstanceId
      || first.childTicketId !== snapshot.ticketId) throw new Error('Artifact lineage does not match the fixed child task')
  }
  return paths
}
export function verifiedDelegationArtifacts(snapshot: DelegationSnapshot): VerifiedArtifact[] {
  const items = z.array(VerifiedArtifactSchema).parse(snapshot.artifacts ?? [])
  const sources = [{ instance: snapshot.childInstanceId, ticket: snapshot.ticketId },
    ...[...verifiedCurrentLineages(snapshot), ...verifiedArtifactLineages(snapshot)].flatMap(path => {
      const leaf = path.at(-1); return leaf ? [{ instance: leaf.childInstanceId, ticket: leaf.childTicketId }] : []
    })]
  if (items.some(item => !sources.some(source => item.instanceId === source.instance && item.ticketId === source.ticket)))
    throw new Error('Artifact does not belong to the fixed child task')
  return items
}
