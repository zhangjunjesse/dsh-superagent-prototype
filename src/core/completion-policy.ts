import { delegatedDocumentHandoff, delegatedWorkOf, documentWork, reportOnly } from './delegated-work.ts'
/** The ticket owner fixes the obligations. Only observation of the actual work can settle them. */
import { z } from 'zod'
import { key } from './ids.ts'
import { latestAssignment, liveTicket, type Follow, type Ticket } from './model.ts'
import { pullRole, ticketPullIdentity } from './pull-registry.ts'
import { evaluateStage } from './stage.ts'
import { workerHelpPending } from './worker-help.ts'

const text = z.string().min(1).refine(value => value === value.trim() && !value.includes('\0') && value.isWellFormed())
const pull = z.strictObject({ repoId: text, prNumber: z.number().int().positive() })
type PullKey = z.infer<typeof pull>
const identity = ({ repoId, prNumber }: PullKey) => JSON.stringify([repoId, prNumber])
const obligation = z.strictObject({ id: text, kind: z.enum(['artifact', 'verification', 'post_merge', 'deployment']) })
export const CompletionPolicySchema = z.strictObject({
  mode: z.enum(['stage_handoff', 'all_deliverables']),
  // The initial dispatch may precede publication of the first PR. In that case
  // require a current report even when there are no repository obligations yet.
  reportRequired: z.literal(true).optional(),
  requiredPulls: z.array(pull),
  deliverables: z.array(obligation),
}).refine(p => new Set(p.requiredPulls.map(identity)).size === p.requiredPulls.length
  && new Set(p.deliverables.map(d => d.id)).size === p.deliverables.length
  && (p.mode === 'stage_handoff' ? (p.requiredPulls.length > 0 || p.reportRequired) && p.deliverables.every(d => d.kind === 'artifact')
    : p.requiredPulls.length + p.deliverables.length > 0 || p.reportRequired))
export type CompletionPolicy = z.infer<typeof CompletionPolicySchema>

const sha = z.string().regex(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const handoff = pull.extend({
  snapshotSha: sha, remoteHeadSha: sha, snapshotRef: text, published: z.literal(true),
  state: z.literal('open'), artifactRefs: z.array(text).min(1).refine(refs => new Set(refs).size === refs.length),
})
const facts = z.strictObject({
  handoffs: z.array(handoff).optional(),
  deliverables: z.array(obligation.extend({ evidenceRef: text, verdict: z.enum(['passed', 'failed', 'pending']) })).optional(),
})
export type CompletionFacts = z.infer<typeof facts>
declare module './model.ts' {
  interface Assignment {
    completionPolicy?: CompletionPolicy
    /** Exact work and PR generations the ready report covered, independent of the time of a later merge. */
    readyContext?: string
  }
  interface Ticket {
    completionPolicy?: CompletionPolicy
    completionEvidence?: { context: string; facts: CompletionFacts }
    /** A PR that reopened at the same head still needs a new observation. */
    pullRevision?: number
  }
}

/** Only the original discussion is context once the ticket publishes a different PR.
 * A registered verification/review follow is always a real dependency. */
export function trackedPulls(ticket: Ticket) {
  const follows = ticket.follows ?? []
  const legacySource = !ticket.completionPolicy && follows.some(f => f.own && ticketPullIdentity(ticket, f))
  return follows.flatMap(follow => {
    if (legacySource && !follow.own && !follow.role && follow.thread === ticket.sourcePullThread) return []
    const id = ticketPullIdentity(ticket, follow)
    return id ? [{ ...id, follow }] : []
  })
}

export { reportOnly }

/** Subsequent dispatch may add obligations but cannot remove a pinned one. */
export function preservesAssignmentPolicy(ticket: Ticket) {
  const fixed = latestAssignment(ticket)?.completionPolicy
  if (!fixed) return true
  const current = CompletionPolicySchema.safeParse(ticket.completionPolicy).data
  return !!current && fixed.mode === current.mode && (!fixed.reportRequired || current.reportRequired === true)
    && fixed.requiredPulls.every(p => current.requiredPulls.some(item => identity(item) === identity(p)))
    && fixed.deliverables.every(d => current.deliverables.some(item => item.id === d.id && item.kind === d.kind))
}

/** Never remove a required PR on unsubscribe. A PR newly learned at publication
 * joins the same obligations as the ones fixed by the owner at dispatch. */
export function bindCompletionPolicy(ticket: Ticket, initial = false): void {
  if (!preservesAssignmentPolicy(ticket)) throw new Error('本次派工的交付要求已变化，请重新核对。')
  if (documentWork(delegatedWorkOf(ticket)) || latestAssignment(ticket)?.documentBinding) {
    const assignment = latestAssignment(ticket)
    if (!assignment) throw new Error('找不到本次方案的派工记录。')
    ticket.completionPolicy ??= { mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] }
    assignment.completionPolicy ??= structuredClone(ticket.completionPolicy)
    if (!delegatedDocumentHandoff(ticket, assignment, 'binding')) throw new Error('文档工作不能包含代码交付要求。')
    return
  }
  const pulls = trackedPulls(ticket)
  const delegated = ticket.mandate.basis.via === 'delegation'
  const ownOrReviewFollow = pulls.some(p => p.follow.own || p.follow.role === 'verifier' || p.follow.role === 'reviewer')
  const scopeRole = pullRole(ticket.mandate.basis.scope?.pullRole ?? ticket.mandate.basis.scope?.role)
  const stageRole = scopeRole === 'author' || scopeRole === 'verifier' || scopeRole === 'reviewer'
    || !!ticket.pullGrants?.some(grant => grant.role === 'author' || grant.role === 'verifier' || grant.role === 'reviewer')
  const nonStageRole = scopeRole === 'coordinator' || scopeRole === 'releaser'
    || !!ticket.pullGrants?.some(grant => grant.role === 'releaser' || grant.role === 'coordinator')
    || (initial && ticket.completionPolicy?.mode === 'all_deliverables')
  const internalStage = delegated && (ownOrReviewFollow
    || (stageRole && ticket.acceptanceSpec?.targetMilestone !== 'demo_only' && !nonStageRole)
    || (!pulls.length && ticket.acceptanceSpec?.targetMilestone === 'pr_ready' && !nonStageRole))
  if (!initial && !ticket.completionPolicy && !pulls.some(p => p.follow.role)
    && !internalStage && !(pulls.some(p => p.follow.own) && pulls.some(p => !p.follow.own))) return
  const policy = CompletionPolicySchema.parse(ticket.completionPolicy ?? {
    mode: internalStage ? 'stage_handoff' : 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [],
  })
  if (policy.mode === 'stage_handoff' && !delegated) throw new Error('只有受委派的任务可以按阶段交付。')
  if (delegated && ownOrReviewFollow && !nonStageRole && reportOnly(policy)) policy.mode = 'stage_handoff'
  const required = new Set(policy.requiredPulls.map(identity))
  for (const item of [...ticket.joinBarrier ?? [], ...pulls]) {
    const { repoId, prNumber } = item
    if (required.has(identity(item))) continue
    required.add(identity(item))
    policy.requiredPulls.push({ repoId, prNumber })
  }
  ticket.completionPolicy = CompletionPolicySchema.parse(policy)
  const assignment = latestAssignment(ticket)
  if (assignment) assignment.completionPolicy = structuredClone(ticket.completionPolicy)
}

/** Closing a PR changes the evidence needed, but leaves the original review able to request it.
 * Reopening is a new candidate generation and invalidates the review itself. */
export function reviewFollows(ticket: Ticket) {
  return ticket.completionPolicy && !reportOnly(ticket.completionPolicy) || ticket.acceptanceSpec || ticket.joinBarrier
    ? ticket.follows?.map(({ closed: _closed, ...follow }) => follow) : ticket.follows
}

export function stageContext(ticket: Ticket): string {
  const assignment = latestAssignment(ticket)
  return key('completion', ticket.id, ticket.decisionId, assignment?.id ?? '', assignment?.resultReviews?.at(-1)?.id ?? '',
    JSON.stringify(ticket.completionPolicy), ticket.acceptanceSpec?.acceptanceSpecDigest ?? '', String(ticket.pullRevision ?? 0),
    JSON.stringify(ticket.inputs), JSON.stringify(reviewFollows(ticket) ?? []), JSON.stringify(ticket.joinBarrier ?? []),
    JSON.stringify(ticket.mandate), JSON.stringify(ticket.pullGrants ?? []), JSON.stringify(ticket.execution ?? null),
    JSON.stringify(ticket.projectProfile ?? null), JSON.stringify(assignment?.verificationCandidates ?? []),
    JSON.stringify(ticket.pullRepositories ?? {}), ticket.sourcePullThread ?? '',
    ...assignment?.documentBinding ? [JSON.stringify(assignment.documentBinding), ticket.planningAttestation ?? ''] : [])
}

export function completionContext(ticket: Ticket): string {
  return key(stageContext(ticket), JSON.stringify(ticket.follows?.map(f => f.closed) ?? []))
}

/** Called by a trusted publisher/observer in the ticket transaction, never from a Worker report. */
export function recordCompletionEvidence(ticket: Ticket, observedContext: string, observations: CompletionFacts): void {
  if (!ticket.completionPolicy || !liveTicket(ticket) || completionContext(ticket) !== observedContext)
    throw new Error('工作要求或提交已变化，请重新核对交付结果。')
  ticket.completionEvidence = { context: observedContext, facts: facts.parse(observations) }
}

/** Check these before recording an acceptance too. A premature decision would strand the review. */
export function hasPendingWork(ticket: Ticket) {
  const assignment = latestAssignment(ticket)
  if (!liveTicket(ticket) || !assignment || assignment.state !== 'running' || !assignment.report
    || assignment.execution?.disposition === 'active' || assignment.execution?.disposition === 'queued'
    || assignment.execution?.userCancelled || ticket.delivery || ticket.attention || ticket.undelivered.length
    || workerHelpPending(ticket)) return true
  const reportedAt = assignment.report.at
  return ticket.inputs.some(input => ((input.kind === 'trigger' || input.kind === 'worker-help')
    && (input.readAt === null || (input.readAt ?? '') > reportedAt)) || input.at > reportedAt)
}

export function verifyHandoffPullHead(required: PullKey, observations: CompletionFacts): boolean {
  const matches = observations.handoffs?.filter(item => identity(item) === identity(required))
  if (matches?.length !== 1) return false
  const saved = handoff.safeParse(matches[0])
  return saved.success && saved.data.snapshotSha === saved.data.remoteHeadSha
}

/** A registered tester or reviewer can return evidence on the author's
 * published PR. A plain subscription is never a verification assignment. */
export function handoffRole(ticket: Ticket, required: PullKey, follow: Follow) {
  if (follow.own) return !follow.role || follow.role === 'author' ? 'author' : undefined
  const { role } = follow
  if ((role !== 'verifier' && role !== 'reviewer') || !ticket.acceptanceSpec
    || !ticket.joinBarrier?.some(target => identity(target) === identity(required))) return
  const grants = ticket.pullGrants?.filter(grant => grant.thread === follow.thread)
  const grant = grants?.[0]
  if (grant && grants?.length === 1 && grant.ticketId === ticket.id && grant.decisionId === ticket.decisionId
    && identity(grant) === identity(required) && grant.repository.toLowerCase() === follow.repository?.toLowerCase()
    && grant.role === role && grant.workRef && grant.workRef === follow.workRef && grant.parentWorkRef === follow.parentWorkRef)
    return role
}

export type Completion = { at: string; outcome: 'merged' | 'completed' }

/** Re-evaluate against the entire live follow set, even if this event concerns only one repository. */
export function evaluateCompletionPolicy(ticket: Ticket): Completion | undefined {
  const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1)
  if (assignment?.report?.state !== 'ready' || review && review.decision?.kind !== 'accept') return
  if (ticket.follows?.length && assignment.readyContext !== undefined && assignment.readyContext !== stageContext(ticket)) return
  const result = completionPolicy.checkRequirements(ticket)
  if (!result) return
  const stage = evaluateStage(ticket)
  if (stage && stage.status !== 'approved') return
  return result
}

export const completionPolicy = {
  verifyHandoffPullHead,
  evaluate: evaluateCompletionPolicy,
  /** The review must remain undecided while any obligation is missing. */
  checkRequirements(ticket: Ticket): Completion | undefined {
    if (!preservesAssignmentPolicy(ticket)) return
    const parsed = CompletionPolicySchema.safeParse(ticket.completionPolicy)
    if (!parsed.success) return
    const { mode, requiredPulls, deliverables } = parsed.data
    const current = latestAssignment(ticket)
    if (current?.documentBinding || documentWork(delegatedWorkOf(ticket))) {
      if (current?.report && !hasPendingWork(ticket) && delegatedDocumentHandoff(ticket, current) && evaluateStage(ticket)?.status === 'approved')
        return { outcome: 'completed', at: current.report.at }
      return
    }
    if (reportOnly(parsed.data) && (ticket.acceptanceSpec || current?.acceptanceSpec || ticket.joinBarrier)
      && evaluateStage(ticket)?.status !== 'approved') return
    const followed = trackedPulls(ticket)
    // A review of a non-code response can account for delivered follow-ups
    // read after the report. Its owner still checks the current review and input set.
    if (reportOnly(parsed.data) && !ticket.acceptanceSpec && !ticket.joinBarrier && !followed.length) {
      const assignment = latestAssignment(ticket), report = assignment?.report
      if (liveTicket(ticket) && assignment?.state === 'running' && report && !ticket.undelivered.length
        && !ticket.delivery && !ticket.attention && !workerHelpPending(ticket) && !assignment.execution?.userCancelled
        && (report.state === 'ready' || report.state === 'waiting' && assignment.resultReviews?.length
          || assignment.resultReviews?.at(-1)?.decision?.kind === 'accept'))
        return { outcome: 'completed', at: report.at }
      return
    }
    if (hasPendingWork(ticket)) return
    const unique = new Map(followed.map(p => [identity(p), p.follow]))
    if (unique.size !== followed.length) return
    const proof = ticket.completionEvidence
    const observed = proof?.context === completionContext(ticket) ? facts.safeParse(proof.facts).data : undefined
    const results = observed?.deliverables ?? []
    if (!deliverables.every(({ id, kind }) => {
      const matches = results.filter(item => item.id === id)
      return matches.length === 1 && matches[0]!.kind === kind && matches[0]!.verdict === 'passed'
    })) return
    const at = latestAssignment(ticket)?.report?.at ?? ticket.updatedAt
    if (mode === 'stage_handoff') {
      if (!requiredPulls.length || unique.size !== requiredPulls.length
        || !requiredPulls.every(required => unique.has(identity(required)))
        || ticket.mandate.basis.via !== 'delegation' || ticket.mandate.strength !== 'explicit'
        || !observed || observed.handoffs?.length !== requiredPulls.length || !requiredPulls.every(required => {
        const follow = unique.get(identity(required))!
        return !!handoffRole(ticket, required, follow) && !follow.closed && this.verifyHandoffPullHead(required, observed)
      })) return
      return { outcome: 'completed', at }
    }
    if (ticket.acceptanceSpec?.targetMilestone === 'pr_ready') {
      const barrier = ticket.joinBarrier
      if (!barrier?.length
        || !requiredPulls.every(required => barrier.some(target => identity(target) === identity(required)))
        || !followed.every(p => !p.follow.closed && barrier.some(target => identity(target) === identity(p)))
        || evaluateStage(ticket)?.status !== 'approved') return
      return { outcome: 'completed', at }
    }
    if (!followed.every(p => requiredPulls.some(required => identity(required) === identity(p)))) return
    const candidates = latestAssignment(ticket)?.resultReviews?.at(-1)?.verification?.observation.candidates
    let stageApproved: boolean | undefined
    const pullDone = (required: PullKey) => {
      const follow = unique.get(identity(required))
      if (follow) return follow.closed?.outcome === 'merged'
      if (!ticket.joinBarrier?.some(target => identity(target) === identity(required))) return false
      stageApproved ??= evaluateStage(ticket)?.status === 'approved'
      if (!stageApproved) return false
      const candidate = candidates?.find(item => item.target.repoId === required.repoId && item.target.prNumber === required.prNumber)
      return !!(candidate?.mergedCommit && candidate?.released)
    }
    if (!requiredPulls.every(pullDone)) return
    return { outcome: requiredPulls.length && unique.size === requiredPulls.length ? 'merged' : 'completed',
      at: followed.length ? followed.reduce((last, { follow }) => follow.closed!.at > last ? follow.closed!.at : last, at) : at }
  },
}
