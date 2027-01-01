/** The owner chooses the job at dispatch. Neither work instructions nor a Worker report grant a stage. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { AcceptanceSpecSchema, AcceptanceSpecDigestSchema as digest, VerificationReferenceSchema as id } from './acceptance-spec.ts'
import { latestAssignment, type Assignment, type DelegationAuthority, type Ticket } from './model.ts'
import { key } from './ids.ts'

export const DesignApprovalSchema = z.strictObject({
  ownerInstanceId: id, ownerTicketId: id, planEvidenceId: id, reviewerInstanceId: id,
  reviewAssignmentId: id, reviewDecisionId: id, acceptanceSpecDigest: digest,
})
export type DesignApproval = z.infer<typeof DesignApprovalSchema>

export const DelegatedWorkSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('coordinate'), designOwnerInstanceId: id, requiresDesignReview: z.boolean() }),
  z.strictObject({ kind: z.literal('planning'), designOwnerInstanceId: id }),
  z.strictObject({ kind: z.literal('design_review'), designOwnerInstanceId: id, planEvidenceId: id,
    authors: z.array(id).min(1).refine(values => new Set(values).size === values.length) }),
  z.discriminatedUnion('requiresDesignReview', [
    z.strictObject({ kind: z.literal('execution'), designOwnerInstanceId: id, requiresDesignReview: z.literal(false) }),
    z.strictObject({ kind: z.literal('execution'), designOwnerInstanceId: id, requiresDesignReview: z.literal(true),
      designApproval: DesignApprovalSchema }),
  ]),
]).refine(work => work.kind !== 'execution' || !work.requiresDesignReview || work.designApproval.ownerInstanceId === work.designOwnerInstanceId)
export type DelegatedWork = z.infer<typeof DelegatedWorkSchema>
type DocumentWork = Extract<DelegatedWork, { kind: 'planning' | 'design_review' }>
/** Core saves the first participant as the primary target, including on a retry.
 * A contradictory pair cannot be reconciled by preferring either field. */
export function assignmentTargets(assignment: Assignment | undefined, fallback: () => string | undefined): string[] {
  const targets = assignment?.executionTargets, primary = assignment?.executionTarget
  if (targets?.length) {
    if (!Array.isArray(targets) || targets.some(id => typeof id !== 'string' || !id.trim()) ||
      new Set(targets).size !== targets.length || targets.length > 1 && targets.includes('local') ||
      primary !== undefined && primary !== targets[0]) throw new Error('派工记录中的执行部门不一致，请重新核对。')
    return [...targets]
  }
  const target = primary ?? fallback()
  return target ? [target] : []
}

export function documentWork(work?: DelegatedWork): work is DocumentWork {
  return work?.kind === 'planning' || work?.kind === 'design_review'
}
/** A plain report uses the original report and non-PR thread lifecycle. */
export function reportOnly(policy: Ticket['completionPolicy']) {
  return policy?.reportRequired === true && policy.mode === 'all_deliverables'
    && !policy.requiredPulls.length && !policy.deliverables.length
}

/** No assignment on a plain-text task can carry a structured or repository obligation. */
export function textReport(ticket: Ticket) {
  return !ticket.acceptanceSpec && !ticket.matterAcceptanceDigest && !ticket.joinBarrier && !ticket.follows?.length && !ticket.pullGrants?.length &&
    !ticket.sourcePullThread && !ticket.execution?.taskBranchBindings?.length && reportOnly(ticket.completionPolicy) &&
    ticket.assignments.every(a => !a.acceptanceSpec && !a.verificationCandidates?.length && reportOnly(a.completionPolicy))
}
/** The immutable owner ticket identifies a text-only approval. It cannot satisfy a later code specification. */
export function designDigest(ownerInstanceId: string, ownerTicketId: string, spec?: string) {
  return spec ?? createHash('sha256').update(JSON.stringify(['design-without-spec', ownerInstanceId, ownerTicketId])).digest('hex')
}
export function matchesDelegatedWork(work: DelegatedWork, parent: string, target: string, parentTicket: string, spec?: string) {
  if (parent === target) return false
  if (work.kind === 'coordinate') return work.designOwnerInstanceId === target
  if (documentWork(work)) return work.designOwnerInstanceId === parent && (work.kind !== 'design_review' || !work.authors.includes(target))
  return !work.requiresDesignReview || work.designApproval.acceptanceSpecDigest ===
    designDigest(work.designOwnerInstanceId, work.designApproval.ownerTicketId, spec)
    && (parent !== work.designOwnerInstanceId || work.designApproval.ownerTicketId === parentTicket)
}

export interface DocumentBinding {
  ticketId: string; decisionId: string; assignmentId: string; instanceId: string; requestHash: string
  work: DocumentWork; authority: DelegationAuthority; acceptanceSpecDigest?: string
}
type Artifact = { path: string; version?: { sha256: string; size: number; bundle?: string; path?: string } }
type Vote = { id: string; instanceId: string; ticketId: string; assignmentId: string; title: string; chosen: string; evidence?: string }
export type DocumentEvidence = { reviewId: string; report: string; artifacts: Artifact[]; votes: Vote[] }
export function delegatedWorkOf(ticket: Ticket) {
  const basis = ticket.mandate?.basis
  if (basis?.via !== 'delegation') return
  if (basis.delegation.delegatedWork !== undefined) return DelegatedWorkSchema.parse(basis.delegation.delegatedWork)
  const binding = latestAssignment(ticket)?.documentBinding
  if (ticket.planningAttestation && binding?.work.kind === 'planning') return binding.work
}

export function bindDocumentAssignment(ticket: Ticket, assignment: Assignment, instanceId: string, work: DelegatedWork, requestHash: string) {
  const { basis } = ticket.mandate
  if (!documentWork(work) || basis.via !== 'delegation' || !digest.safeParse(requestHash).success)
    throw new Error('找不到这次文档工作的原始委派。')
  assignment.documentBinding = { ticketId: ticket.id, decisionId: ticket.decisionId, assignmentId: assignment.id,
    instanceId, requestHash, work: structuredClone(work), authority: structuredClone(basis.delegation),
    acceptanceSpecDigest: designDigest(work.designOwnerInstanceId, basis.delegation.parentTicketId, ticket.acceptanceSpec?.acceptanceSpecDigest) }
}

const documentTools: ReadonlySet<string> = new Set(['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'read_project_repository'])
export function permitsDocumentTool(tool: string, spec?: Ticket['acceptanceSpec']) {
  return documentTools.has(tool) && (!!spec || tool !== 'write' && tool !== 'edit')
}
// Project just the authenticated code claims. The transport validates all other material fields.
const materialContext = z.object({ materialRequirements: z.array(z.object({
  codeCoordinates: z.array(z.object({ baseSha: id, headSha: id, prNumber: z.number().optional() })).optional(),
})).optional() })
export function documentCoordinates(items?: readonly { baseSha: string; headSha: string; prNumber?: number }[]) {
  return !items?.some(item => !/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.baseSha) || item.baseSha !== item.headSha || item.prNumber !== undefined)
}
export function documentPath(path: string) {
  return !/^(?:repos?|verification)(?:\/|$)/iu.test(path) && !/[\\:\0]/u.test(path) && !path.split('/').some(part => !part || part.startsWith('.') || part.toLowerCase() === 'verification')
    && /\.(md|mdx|txt|rst|adoc)$/iu.test(path)
}

function reportIdentity(assignment: Assignment) {
  const review = assignment.resultReviews?.at(-1)
  return key('document-report', assignment.id, review?.id ?? '', review?.summary ?? '', review?.evidenceRef ?? '')
}
export function recordDocumentEvidence(ticket: Ticket, assignment: Assignment, artifacts: readonly Artifact[], votes: readonly Vote[]) {
  const review = assignment.resultReviews?.at(-1)
  if (!review || !delegatedDocumentHandoff(ticket, assignment, 'binding')) throw new Error('本次文档工作与原委派不符。')
  assignment.documentEvidence = { reviewId: review.id, report: reportIdentity(assignment),
    artifacts: artifacts.map(({ path, version }) => ({ path, version })),
    votes: votes.filter(v => v.assignmentId === assignment.id && v.title === 'design_review') }
}

/** 'binding' is for tool confinement and policy construction. Acceptance always needs the saved report. */
export function delegatedDocumentHandoff(ticket: Ticket, assignment: Assignment | undefined, phase: 'binding' | 'complete' = 'complete'): DocumentWork | undefined {
  const b = assignment?.documentBinding
  if (!b || !assignment || assignment !== latestAssignment(ticket) || !digest.safeParse(b.acceptanceSpecDigest).success
    || ticket.mandate?.basis?.via !== 'delegation') return
  const { basis, actor, strength } = ticket.mandate
  if (strength !== 'explicit' || basis.source !== 'delegation' || actor?.source !== 'delegation'
    || actor.id !== basis.delegation.parentInstanceId
    || !isDeepStrictEqual(b.authority, basis.delegation) || b.ticketId !== ticket.id || b.assignmentId !== assignment.id
    || b.decisionId !== ticket.decisionId || !id.safeParse(b.instanceId).success || !digest.safeParse(b.requestHash).success) return
  const auth = basis.delegation, work = DelegatedWorkSchema.safeParse(b.work).data
  const textOnly = !ticket.acceptanceSpec
  if (textOnly && (!auth.delegatedWork || !textReport(ticket))) return
  if (![auth.delegationId, auth.parentTicketId, auth.parentInstanceId, auth.parentAssignmentId, auth.parentDecisionId]
    .every(value => id.safeParse(value).success)) return
  if (!documentWork(work) || !matchesDelegatedWork(work, auth.parentInstanceId, b.instanceId, auth.parentTicketId)
    || (auth.delegatedWork ? auth.targetInstanceId !== b.instanceId || auth.requestHash !== b.requestHash || !isDeepStrictEqual(work, auth.delegatedWork)
      : work.kind !== 'planning' || !digest.safeParse(ticket.planningAttestation).success)) return
  for (const item of [ticket, assignment]) {
    if (item.acceptanceSpec
      ? item.acceptanceSpec.acceptanceSpecDigest !== b.acceptanceSpecDigest ||
        AcceptanceSpecSchema.safeParse(item.acceptanceSpec).data?.acceptanceSpecDigest !== b.acceptanceSpecDigest
      : !textOnly || b.acceptanceSpecDigest !== designDigest(auth.parentInstanceId, auth.parentTicketId)) return
    const p = item.completionPolicy
    if (!p && phase === 'complete' || p && (p.mode !== 'all_deliverables' || p.reportRequired !== true || p.deliverables.length || p.requiredPulls.length)) return
  }
  const context = basis.scope?.taskContext
  if (context !== undefined) {
    const requirements = materialContext.safeParse(context)
    if (!requirements.success || requirements.data.materialRequirements?.some(item => !documentCoordinates(item.codeCoordinates))) return
  }
  if (ticket.joinBarrier !== undefined || ticket.follows?.length || ticket.pullGrants?.length || ticket.sourcePullThread
    || ticket.completionEvidence?.facts.handoffs?.length || ticket.completionEvidence?.facts.deliverables?.length
    || ticket.assignments.some(a => a.verificationCandidates?.length
      || a.resultReviews?.some(r => r.verification?.observation.candidates?.length || r.verification?.observation.demo
        || r.verification?.verifiedGateReceipts?.length || r.candidateDiffs || r.dynamicRequests?.length))) return
  if (phase === 'binding') return work
  const report = assignment.report, proof = assignment.documentEvidence, review = assignment.resultReviews?.at(-1)
  if (!report || !review?.summary.trim() || review.evidenceRef !== key('local-result', assignment.id, 'ready', review.summary, '')
    || !proof || proof.reviewId !== review.id || proof.report !== reportIdentity(assignment)
    || (report.state === 'ready' ? review.decision?.kind !== 'accept' : report.state !== 'waiting' || report.summary !== review.summary)
    || proof.artifacts.some(({ path, version }) => !documentPath(path) || !version || version.path && version.path !== path
      || !digest.safeParse(version.sha256).success || !Number.isSafeInteger(version.size) || version.size <= 0
      || version.bundle !== undefined && !digest.safeParse(version.bundle).success)) return
  if (textOnly && proof.artifacts.length) return
  if (work.kind === 'planning') return (textOnly || proof.artifacts.length) && !proof.votes.length ? work : undefined
  const [vote] = proof.votes
  if (proof.votes.length === 1 && vote && vote.instanceId === b.instanceId && vote.ticketId === ticket.id
    && vote.assignmentId === assignment.id && vote.title === 'design_review' && vote.evidence === work.planEvidenceId
    && id.safeParse(vote.id).success && ['approved', 'rejected'].includes(vote.chosen)) return work
}
