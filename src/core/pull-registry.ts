/** A PR remains a followed Thread. Its assignment to a department is a separate, owner-issued fact. */
import { liveTicket, threadKey, type Follow, type Mandate, type ThreadRef, type Ticket } from './model.ts'
import type { Repositories } from './ports.ts'

export type PullRole = 'author' | 'verifier' | 'reviewer' | 'releaser' | 'coordinator' | 'requirements'
export interface PullIdentity { repoId: string; prNumber: number; repository?: string }
export interface PullReference extends PullIdentity {
  ticketId: string
  thread: string
  workRef?: string
  role?: PullRole
  parentWorkRef?: string
}
/** Supplied by the trusted ticket owner, never by a worker, PR description or ThreadRef. */
export interface PullGrant extends Required<Omit<PullReference, 'parentWorkRef'>> {
  decisionId: string
  parentWorkRef?: string
}

declare module './model.ts' {
  interface Ticket {
    pullGrants?: readonly PullGrant[]
    /** Only sampled at initial acceptance by the original, single-repository source. */
    birthRepository?: string
    /** Keep the original source thread key for subscriptions, even after a repository switch. */
    pullRepositories?: Record<string, { repository: string; repoId?: string }>
    sourcePullThread?: string
  }
  interface ThreadRef { readonly repository?: string; readonly repoId?: string; readonly prNumber?: number }
  interface Follow { role?: PullRole; workRef?: string; parentWorkRef?: string }
}

const present = (value: unknown): value is string => typeof value === 'string' && !!value && value.trim() === value
  && value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
const slug = (value: string) => /^[\w.-]+\/[\w.-]+$/.test(value) && !value.split('/').some(part => part === '.' || part === '..')
const conflict = () => new Error('这个拉取请求已关联其他工作，请核对仓库、编号和工单授权。')
const roleNames = new Map<string, PullRole>([
  ['dev', 'author'], ['qa', 'verifier'], ['review', 'reviewer'], ['release', 'releaser'],
  ['author', 'author'], ['verifier', 'verifier'], ['reviewer', 'reviewer'], ['releaser', 'releaser'], ['coordinator', 'coordinator'],
  // Stored worker grants can predate the role-card migration. Keep requirements
  // read-only and distinct from both development and independent QA.
  ['sj-development', 'author'], ['sj-developer', 'author'],
  ['sj-independent-test', 'verifier'], ['sj-qa-verifier', 'verifier'],
  ['sj-quality-review', 'reviewer'], ['sj-quality-reviewer', 'reviewer'],
  ['sj-release', 'releaser'], ['sj-ops', 'releaser'], ['sj-release-ops', 'releaser'],
  ['sj-group-intake', 'coordinator'], ['sj-rd-management', 'coordinator'], ['sj-coordinator', 'coordinator'],
  ['sj-requirements', 'requirements'], ['requirements', 'requirements'],
])
export function pullRole(value: unknown): PullRole | undefined {
  return typeof value === 'string' ? roleNames.get(value.replace(/^dsh-superagent-/, '')) : undefined
}

/** Old primary follows have only a numeric thread. Never guess a mounted repository from a number. */
export function pullIdentity(follow: Pick<Follow, 'thread' | 'repository' | 'repoId'>): PullIdentity | undefined {
  const match = /^(?:github:|github-pr:([\w.-]+\/[\w.-]+)#)([1-9]\d*)$/.exec(follow.thread)
  if (!match) return
  const prNumber = Number(match[2])
  const repository = (follow.repository ?? match[1])?.toLowerCase()
  if (!Number.isSafeInteger(prNumber) || (repository !== undefined && !slug(repository))
    || (match[1] && repository !== match[1].toLowerCase()) || (follow.repoId !== undefined && !present(follow.repoId))) throw conflict()
  return { repoId: follow.repoId ?? repository ?? 'github', prNumber, ...(repository && { repository }) }
}

/** Only persisted ticket data may disambiguate a legacy subscription. A current default is never evidence. */
export function ticketPullIdentity(ticket: Ticket, follow: Follow): PullIdentity | undefined {
  const saved = ticket.pullRepositories?.[follow.thread]
  if (saved && (follow.repository && follow.repository.toLowerCase() !== saved.repository.toLowerCase()
    || saved.repoId && follow.repoId && saved.repoId !== follow.repoId)) throw conflict()
  const known = pullIdentity({ thread: follow.thread, repository: follow.repository ?? saved?.repository,
    repoId: follow.repoId ?? saved?.repoId })
  if (!known || known.repository) return known
  const grants = ticket.pullGrants?.filter(g => g.thread === follow.thread && g.ticketId === ticket.id
    && g.decisionId === ticket.decisionId && g.prNumber === known.prNumber)
  const bindings = grants?.length ? grants : ticket.execution?.taskBranchBindings ?? []
  if (!bindings.length && ticket.birthRepository && !follow.repoId)
    return pullIdentity({ thread: follow.thread, repository: ticket.birthRepository })
  const possible = bindings.filter(item => !follow.repoId || item.repoId === follow.repoId)
  const unique = new Map(possible.map(item => [JSON.stringify([item.repoId, item.repository?.toLowerCase()]), item]))
  const bound = unique.size === 1 ? possible[0] : undefined
  return bound?.repository ? pullIdentity({ thread: follow.thread, repoId: bound.repoId, repository: bound.repository }) : known
}

/** The engine forwards the original event, including its coordinates, without extending the subscription key. */
export function matchesPullClose(ticket: Ticket, follow: Follow, ref: ThreadRef, open: Ticket[]): boolean {
  const thread = threadKey(ref)
  const current = ticketPullIdentity(ticket, follow)
  if (!current) return follow.thread === thread && ref.prNumber === undefined && ref.repository === undefined && ref.repoId === undefined
  const event = pullIdentity({ thread, repository: ref.repository, repoId: ref.repoId })
  if (!event || current.prNumber !== event.prNumber || ref.prNumber !== undefined && ref.prNumber !== event.prNumber) return false
  if (event.repository || ref.repoId) {
    const savedId = follow.repoId ?? ticket.pullRepositories?.[follow.thread]?.repoId
      ?? (current.repoId !== current.repository && current.repoId !== 'github' ? current.repoId : undefined)
    if (ref.repoId && savedId && savedId !== ref.repoId || event.repository && current.repository
      && current.repository !== event.repository) return false
    if (!(ref.repoId && savedId === ref.repoId || event.repository && current.repository === event.repository)) return false
  } else {
    // Old callers sent just a thread. Even that form cannot close two different repositories.
    const legacyPrimary = !ticket.completionPolicy?.reportRequired && ticket.completionPolicy?.requiredPulls.some(p =>
      p.repoId === 'github' && p.prNumber === current.prNumber)
    if (follow.thread !== thread || !current.repository && !follow.repoId && !legacyPrimary) return false
    for (const other of open) for (const item of other.follows ?? []) {
      if (item.thread !== thread) continue
      const id = ticketPullIdentity(other, item)
      if (id?.repoId !== current.repoId || id.repository !== current.repository) return false
    }
  }
  const repository = current.repository ?? event.repository
  if (repository && !follow.repository && follow.thread.startsWith('github:') && !ticket.pullRepositories?.[follow.thread]) {
    follow.repository = repository
    if (current.repoId !== repository) follow.repoId = current.repoId
  }
  return true
}

// A serialized ThreadRef (including one from a worker) cannot carry this source attestation.
const attestation = Symbol('verified GitHub pull')
type AttestedRef = ThreadRef & { [attestation]?: {
  ticketId: string; decisionId: string; repository: string; repoId?: string; grant?: PullGrant; source: boolean
} }
export function verifiedPullRef(ref: ThreadRef, ticket: Ticket, repository: string, repoId: string | undefined,
  grant: PullGrant | undefined, source: boolean): ThreadRef {
  return Object.defineProperty({ ...ref }, attestation, { value: { ticketId: ticket.id, decisionId: ticket.decisionId,
    repository, repoId, grant, source } })
}

/** Two sibling assignments may be consecutive. The parent decision must still be the same. */
function sameOwner(left: Ticket, right: Ticket): boolean {
  const a = left.mandate.basis, b = right.mandate.basis
  if (a.via === 'delegation' && a.delegation.parentTicketId === right.id && a.delegation.parentDecisionId === right.decisionId) return true
  if (b.via === 'delegation' && b.delegation.parentTicketId === left.id && b.delegation.parentDecisionId === left.decisionId) return true
  if (a.via === 'delegation' || b.via === 'delegation') return a.via === 'delegation' && b.via === 'delegation'
    && a.delegation.parentInstanceId === b.delegation.parentInstanceId
    && a.delegation.parentTicketId === b.delegation.parentTicketId && a.delegation.parentDecisionId === b.delegation.parentDecisionId
  return a.scope?.deploymentId === b.scope?.deploymentId && a.scope?.principalId === b.scope?.principalId
    && a.scope?.workRef === b.scope?.workRef
}

/**
 * Transactional index over ticket follows. The engine saves the returned fields with the subscription, so
 * close, reopen, unsubscribe, rollback and process restarts do not leave a second, stale ownership table.
 */
export class PullRegistry {
  // The Source facade wraps the ticket port. Its owner and report tools use the same port and live authority.
  private static readonly owners = new WeakMap<Repositories['tickets'], PullRegistry>()
  static forOwner(tickets: Repositories['tickets'], revalidate: (mandate: Mandate) => boolean) {
    const registry = new PullRegistry(tickets, revalidate)
    this.owners.set(tickets, registry)
    return registry
  }
  static owner(tickets: Repositories['tickets']) { return this.owners.get(tickets) }

  constructor(private readonly tickets: Pick<Repositories['tickets'], 'open'>,
    private readonly revalidate?: (mandate: Mandate) => boolean) {}

  /** Current references, including old source-owned follows. Reading never grants access to a repository. */
  references(repoId: string, prNumber: number): PullReference[] {
    if (!present(repoId) || !Number.isSafeInteger(prNumber) || prNumber <= 0) throw conflict()
    return this.tickets.open().flatMap(ticket => (ticket.follows ?? []).flatMap(follow => {
      if (follow.closed) return []
      const identity = ticketPullIdentity(ticket, follow)
      if (identity?.repoId !== repoId || identity.prNumber !== prNumber) return []
      const role = follow.role ?? (follow.own ? 'author' : undefined)
      return [{ ...identity, ticketId: ticket.id, thread: follow.thread, ...(role && { role }),
        ...(follow.workRef && { workRef: follow.workRef }), ...(follow.parentWorkRef && { parentWorkRef: follow.parentWorkRef }) }]
    }))
  }

  /** A lookup identifies one active follow. It is not an ownership or read grant. */
  lookup(repoId: string, prNumber: number, ticketId: string): PullReference | undefined {
    const matches = this.references(repoId, prNumber).filter(item => item.ticketId === ticketId)
    if (matches.length > 1) throw conflict()
    return matches[0]
  }

  /** For authenticated adapters: a prior follow alone cannot authorize a fresh internal PR read. */
  resolve(repoId: string, prNumber: number, ticketId: string): PullGrant | undefined {
    const reference = this.lookup(repoId, prNumber, ticketId)
    if (!reference?.workRef) return
    const ticket = this.tickets.open().find(item => item.id === ticketId)
    const follow = ticket?.follows?.find(item => !item.closed && item.thread === reference.thread)
    if (!ticket || !follow) throw conflict()
    const grant = this.grant(ticket, reference.thread, follow.own, follow)
    if (!grant || grant.repoId !== repoId || grant.prNumber !== prNumber) throw conflict()
    return structuredClone(grant)
  }

  /**
   * The owner can first learn a PR number after publishing. Stage its verified grant on the ticket,
   * saving the aggregate in the owner's transaction. Engine.bindThread still owns subscriptions.
   */
  register(ticket: Ticket, grant: PullGrant): void {
    if (!pullIdentity(grant)) throw conflict()
    const [source, id] = grant.thread.split(':') as [string, string]
    const existing = ticket.pullGrants?.find(item => item.thread === grant.thread)
    if (existing && (existing.ticketId !== grant.ticketId || existing.decisionId !== grant.decisionId
      || existing.prNumber !== grant.prNumber || existing.repoId !== grant.repoId || existing.repository !== grant.repository
      || existing.workRef !== grant.workRef || existing.parentWorkRef !== grant.parentWorkRef || existing.role !== grant.role)) throw conflict()
    const pullGrants = existing ? ticket.pullGrants : [...ticket.pullGrants ?? [], structuredClone(grant)]
    const follow = ticket.follows?.find(item => item.thread === grant.thread)
    if (follow?.closed || follow && follow.own !== (grant.role === 'author')) throw conflict()
    const binding = this.link({ ...ticket, pullGrants }, { source, id }, grant.role === 'author')
    if (!binding) throw conflict()
    ticket.pullGrants = pullGrants
    if (follow) Object.assign(follow, binding)
  }

  private grant(ticket: Ticket, thread: string, own: boolean, prior?: Follow): PullGrant | undefined {
    if (!ticket.pullGrants && !prior?.role && !prior?.workRef && !prior?.parentWorkRef) return
    const grants = ticket.pullGrants?.filter(item => item.thread === thread)
    const grant = grants?.[0], { mandate } = ticket, { basis } = mandate
    const role = basis.scope?.pullRole ?? basis.scope?.role
    if (!grant || grants?.length !== 1 || grant.ticketId !== ticket.id || grant.decisionId !== ticket.decisionId
      || !present(grant.repoId) || !present(grant.repository) || !present(grant.workRef)
      || grant.parentWorkRef !== undefined && !present(grant.parentWorkRef)
      || pullRole(grant.role) !== grant.role || role !== undefined && pullRole(role) !== grant.role
      || own !== (grant.role === 'author') || pullIdentity(grant)?.prNumber !== grant.prNumber
      || mandate.strength !== 'explicit' || !this.revalidate?.(mandate)) throw conflict()
    if (basis.via !== 'delegation' && (mandate.actor.source !== 'jarvis' || basis.source !== 'jarvis'
      || basis.scope?.workRef !== grant.workRef || !present(basis.scope.deploymentId)
      || grant.parentWorkRef !== undefined && grant.parentWorkRef !== basis.scope.workRef
      || !present(basis.scope.principalId) || basis.scope.principalId !== (basis.via === 'autonomy' ? basis.principalId : mandate.actor.id))) throw conflict()
    if (basis.via === 'delegation' && (basis.scope?.workRef !== undefined && basis.scope.workRef !== grant.workRef
      || basis.scope?.parentWorkRef !== undefined && basis.scope.parentWorkRef !== grant.parentWorkRef)) throw conflict()
    const repository = grant.repository.toLowerCase()
    if (ticket.execution?.taskBranchBindings?.some(binding => binding.repository
      && (binding.repoId === grant.repoId) !== (binding.repository.toLowerCase() === repository))) throw conflict()
    if (prior) {
      if (prior.repoId !== grant.repoId || prior.repository?.toLowerCase() !== repository) throw conflict()
      // Only a source-verified author may adopt a grant after a source observed its PR first.
      const published = prior.own && present(prior.verifiedAuthor) && !prior.role && !prior.workRef && !prior.parentWorkRef
      if (!published && (prior.role !== grant.role || prior.workRef !== grant.workRef || prior.parentWorkRef !== grant.parentWorkRef)) throw conflict()
    }
    return grant
  }

  /** Validate every active reference before the caller subscribes the ticket. A role never confers write permission. */
  link(ticket: Ticket, ref: ThreadRef, own: boolean): Partial<Follow> | undefined {
    if (ref.source !== 'github' && ref.source !== 'github-pr') return
    const thread = threadKey(ref), prior = ticket.follows?.find(item => item.thread === thread)
    // GitHub also has opaque discussion threads. Only numeric primary keys identify source PRs.
    if (ref.source === 'github' && !/^\d+$/.test(ref.id) && !ticket.pullGrants?.some(g => g.thread === thread)) return
    const grant = this.grant(ticket, thread, own || !!prior?.own, prior)
    const identity = grant ? pullIdentity(grant) : ticketPullIdentity(ticket, prior ?? { thread, own })
    if (!liveTicket(ticket) || !identity) throw conflict()
    for (const other of this.tickets.open()) for (const follow of other.follows ?? []) {
      if (follow.closed || other.id === ticket.id && follow.thread === thread) continue
      const current = ticketPullIdentity(other, follow)
      if (!current || current.prNumber !== identity.prNumber) continue
      if (other.id !== ticket.id && !current.repository && !follow.repoId && identity.repository) throw conflict()
      if (identity.repository && current.repository && identity.repository !== current.repository
        && identity.repoId !== current.repoId && follow.thread === thread && !grant && !follow.role) continue
      if (follow.thread !== thread && current.repoId !== identity.repoId
        && (!current.repository || current.repository !== identity.repository)) continue
      // A second spelling for one pull would split the source's close/reopen observations.
      if (!grant || follow.thread !== thread || identity.repoId !== current.repoId || identity.repository !== current.repository
        || (own || prior?.own) && follow.own) throw conflict()
      const existing = this.grant(other, follow.thread, follow.own, follow)
      if (!existing || !sameOwner(ticket, other)
        || (existing.parentWorkRef ?? existing.workRef) !== (grant.parentWorkRef ?? grant.workRef)) throw conflict()
    }
    if (!grant) return
    return { repoId: grant.repoId, repository: grant.repository, role: grant.role, workRef: grant.workRef,
      ...(grant.parentWorkRef && { parentWorkRef: grant.parentWorkRef }) }
  }

  /** Mutate the aggregate only after checking the new or reopened reference. Tickets owns the transaction. */
  bind(ticket: Ticket, ref: ThreadRef, own: boolean): void {
    const thread = threadKey(ref)
    const proof = (ref as AttestedRef)[attestation]
    if (proof) {
      if (ticket.id !== proof.ticketId || ticket.decisionId !== proof.decisionId
        || !pullIdentity({ thread, repository: proof.repository, repoId: proof.repoId })) throw conflict()
      if (proof.grant && !ticket.pullGrants?.some(item => item.thread === thread)) this.register(ticket, proof.grant)
      if (proof.source && !own) ticket.sourcePullThread = thread
      if (ref.source === 'github') {
        const saved = ticket.pullRepositories?.[thread]
        if (saved && (saved.repository.toLowerCase() !== proof.repository.toLowerCase()
          || saved.repoId && saved.repoId !== proof.repoId)) throw conflict()
        ticket.pullRepositories = { ...ticket.pullRepositories, [thread]: { repository: proof.repository, repoId: proof.repoId } }
      }
    }
    const binding = this.link(ticket, ref, own) ?? (proof && ref.source === 'github-pr'
      ? { repository: proof.repository, ...(proof.repoId && { repoId: proof.repoId }) } : undefined)
    const follow = ticket.follows?.find(item => item.thread === thread)
    if ((!follow || follow.closed) && (ticket.completionPolicy || ticket.acceptanceSpec || ticket.joinBarrier))
      ticket.pullRevision = (ticket.pullRevision ?? 0) + 1
    if (follow) { follow.own ||= own; delete follow.closed; Object.assign(follow, binding) }
    else ticket.follows = [...ticket.follows ?? [], { thread, own, ...binding }]
  }
}
