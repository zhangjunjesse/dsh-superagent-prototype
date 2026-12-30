/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, latestAssignment, liveTicket, threadKey, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import { pullRole, ticketPullIdentity, verifiedPullRef, type PullGrant, type PullRegistry } from '../core/pull-registry.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubAddress, githubPage, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  base: z.looseObject({ repo: z.looseObject({ full_name: z.string() }).nullish() }).optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number; repository?: string; repoId?: string }
export interface PullContext extends SourceContext {
  /** Read-only preflight with the owner's live mandate check. Only the engine binds a thread. */
  pullRegistry?: Pick<PullRegistry, 'link'>
  readRepositoryPull?(input: { ticketId: string; repoId?: string; repository?: string; number: number; signal?: AbortSignal }): Promise<unknown>
  recordPullBinding?: {
    (ticketId: string, thread: string, binding: { repository: string; verifiedAuthor: string; repoId?: string }): void
    pullRegistry?: Pick<PullRegistry, 'link'>
  }
}
const secondarySource = 'github-pr'
const validSlug = (slug: string): boolean => /^[\w.-]+\/[\w.-]+$/.test(slug) && !slug.split('/').some(part => part === '.' || part === '..')
const defaultRepository = (ctx: SourceContext) => ctx.configured() ? ctx.deployment.repository : ''
const defaultLogin = (ctx: SourceContext) => ctx.configured() ? ctx.deployment.github?.login : undefined
const repositoryOf = (pr: Pull) => pr.repository ?? pr.base?.repo?.full_name ??
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\//i.exec(pr.html_url)?.[1] ?? ''
const parsePull = (thread: string) => {
  const match = /^(?:github:|github-pr:([\w.-]+\/[\w.-]+)#)([1-9]\d*)$/.exec(thread)
  return match ? { repository: match[1], number: Number(match[2]) } : undefined
}
/** A numeric thread predates repository keys. An explicit binding always wins over today's default. */
function matchesPull(ticket: Ticket, follow: Follow, repository: string, number: number, repoId?: string): boolean {
  const pull = ticketPullIdentity(ticket, follow)
  if (pull?.prNumber !== number || pull.repository && pull.repository !== repository.toLowerCase()) return false
  const savedId = follow.repoId ?? ticket.pullRepositories?.[follow.thread]?.repoId
    ?? (pull.repoId !== pull.repository && pull.repoId !== 'github' ? pull.repoId : undefined)
  if (repoId && savedId) return repoId === savedId
  return !!pull.repository
}
function followRef(follow: Pick<Follow, 'thread'>) {
  const [source, id] = follow.thread.split(':') as [string, string]
  return { source, id }
}
const deniedGrant = '无法确认这张工单对该拉取请求的权限，请核对仓库、编号和工单授权。'
const unknownRepository = '没有找到这张工单当时使用的唯一仓库，请先核对原来的仓库和拉取请求。'
function requireLegacyIdentity(ticket: Ticket, number: number) {
  if (ticket.follows?.some(item => item.thread === 'github:' + number && !ticketPullIdentity(ticket, item)?.repository))
    throw new Error(unknownRepository)
}
/** A branch name or a shared GitHub login cannot establish a department's role. */
function workerPullRole(ctx: PullContext, ticket: Ticket) {
  const capabilities = ctx.state.get<{ skills: string[]; tools: string[] }>('process-runtime:worker-capabilities:' + ticket.id)
  const selected = new Set(capabilities?.skills.map(pullRole).filter(role => role !== undefined))
  const scope = ticket.mandate.basis.scope
  for (const value of [scope?.pullRole, scope?.role]) {
    if (value === undefined) continue
    const role = pullRole(value)
    if (!role) throw new Error(deniedGrant)
    selected.add(role)
  }
  if (!selected.size && ticket.mandate.basis.via !== 'delegation' && ticket.mandate.basis.source === 'jarvis'
    && capabilities?.skills.length === 0 && capabilities.tools.includes('write') && capabilities.tools.includes('read'))
    selected.add('author')
  if (selected.size > 1 || capabilities && (!selected.size || !capabilities.tools.includes('read'))) throw new Error(deniedGrant)
  return [...selected][0]
}
/** The mount and capabilities are private, owner-written records. A reported PR cannot name its role or work. */
function proposedGrant(ctx: PullContext, ticket: Ticket, repository: string, prNumber: number): PullGrant | undefined {
  const { basis } = ticket.mandate
  if (basis.via !== 'delegation' && basis.source !== 'jarvis') return
  const bindings = ticket.execution?.taskBranchBindings?.filter(item => item.repository && sameName(item.repository, repository))
  if (!bindings?.length || !ctx.readRepositoryPull) return
  const repoId = bindings[0]!.repoId
  if (!repoId || bindings.some(item => item.repoId !== repoId)) throw new Error(deniedGrant)
  const assignment = latestAssignment(ticket)
  const mount = assignment && ctx.state.get<{ ticketId: string; decisionId: string; workRef?: string }>(
    'process-runtime:workspace-publication:' + assignment.id)
  if (mount && (mount.ticketId !== ticket.id || mount.decisionId !== ticket.decisionId
    || mount.workRef && basis.scope?.workRef !== undefined && mount.workRef !== basis.scope.workRef)) throw new Error(deniedGrant)
  const workRef = mount?.workRef ?? basis.scope?.workRef, parentWorkRef = basis.scope?.parentWorkRef
  const role = workerPullRole(ctx, ticket)
  if (!role || typeof workRef !== 'string' || parentWorkRef !== undefined && typeof parentWorkRef !== 'string')
    throw new Error(deniedGrant)
  const prior = ticket.follows?.find(item => matchesPull(ticket, item, repository, prNumber))
  const thread = prior?.thread ?? secondarySource + ':' + repository.toLowerCase() + '#' + prNumber
  return { ticketId: ticket.id, decisionId: ticket.decisionId, repository: repository.toLowerCase(), repoId,
    workRef, ...(parentWorkRef !== undefined && { parentWorkRef }), thread, prNumber, role }
}
/** A saved follow identifies the pull, but cannot authorize another read or a reopen. */
function authorizedGrant(ctx: PullContext, ticket: Ticket, repository: string, number: number): PullGrant | undefined {
  requireLegacyIdentity(ticket, number)
  const prior = ticket.follows?.find(item => matchesPull(ticket, item, repository, number))
  const grants = ticket.pullGrants?.filter(item => item.prNumber === number && sameName(item.repository, repository))
  const pullRegistry = ctx.pullRegistry ?? ctx.recordPullBinding?.pullRegistry
  const proposal = !grants?.length && !prior?.role && !prior?.workRef && !prior?.parentWorkRef
    ? proposedGrant(ctx, ticket, repository, number) : undefined
  if (!ticket.pullGrants && !proposal && !prior?.role && !prior?.workRef && !prior?.parentWorkRef) return
  const grant = grants?.[0] ?? proposal
  if (!pullRegistry || !grant || (grants?.length ?? 0) > 1 || grant.ticketId !== ticket.id ||
      grant.decisionId !== ticket.decisionId || (prior && prior.thread !== grant.thread))
    throw new Error(deniedGrant)
  // Recheck old grants too. An earlier version could save an author grant
  // for a verifier whose legacy skill name it did not recognize.
  if (!proposal) {
    const role = workerPullRole(ctx, ticket)
    if (role && role !== grant.role) throw new Error(deniedGrant)
  }
  const proposed = proposal ? { ...ticket, pullGrants: [...ticket.pullGrants ?? [], proposal] } : ticket
  const binding = pullRegistry.link(proposed, followRef(grant), grant.role === 'author')
  if (!binding || binding.repoId !== grant.repoId || binding.role !== grant.role || binding.repository !== grant.repository ||
      binding.workRef !== grant.workRef || binding.parentWorkRef !== grant.parentWorkRef)
    throw new Error(deniedGrant)
  return grant
}

function currentGrantTicket(ctx: PullContext, grant: PullGrant): Ticket {
  const current = ctx.tickets.get(grant.ticketId)
  const active = current && liveTicket(current) && authorizedGrant(ctx, current, grant.repository, grant.prNumber)
  if (!current || !active || active.role !== grant.role || active.repoId !== grant.repoId || active.thread !== grant.thread ||
      active.decisionId !== grant.decisionId || active.workRef !== grant.workRef || active.parentWorkRef !== grant.parentWorkRef)
    throw new Error(deniedGrant)
  return current
}
/** A department role alone cannot select an arbitrary PR from the same project. */
function candidateMatches(ctx: PullContext, ticket: Ticket, grant: PullGrant, pr: Pull): boolean {
  if (ticket.pullGrants?.some(item => item.thread === grant.thread)) return true
  if (ticket.joinBarrier?.some(item => item.repoId === grant.repoId && item.prNumber === grant.prNumber)) return true
  // link() already checked the originating ticket's decision, live grant and work lineage.
  if (ctx.tickets.open().some(row => row.follows?.some(item => !item.closed && item.own && item.role === 'author'
    && item.thread === grant.thread && item.repoId === grant.repoId))) return true
  // Different departments can use separate ticket stores. Their authenticated task mounts use the same work branch.
  const branch = pr.head.ref.replace(/^refs\/heads\//, '')
  return branch.startsWith('sj/' + (grant.parentWorkRef ?? grant.workRef) + '/')
    && pullBinding(ctx, ticket, pr)?.repoId === grant.repoId
    && sameName(pr.head.repo?.full_name ?? '', grant.repository)
}
function pullRef(ctx: PullContext, pr: Pull, ticket?: Ticket) {
  const repository = repositoryOf(pr)
  const prior = ticket?.follows?.find(item => matchesPull(ticket, item, repository, pr.number))
  if (prior) return followRef(prior)
  // Keep numeric source subscriptions in standalone mode. Registered repositories
  // keep a stable key even if the default is changed by a later project edit.
  const numeric = { source: SOURCE, id: String(pr.number) }
  if (sameName(repository, defaultRepository(ctx)) && !ctx.readRepositoryPull &&
      !ticket?.execution?.taskBranchBindings?.some(item => item.repository && sameName(item.repository, repository)) &&
      !ctx.tickets.open().some(row => row.follows?.some(item => item.thread === threadKey(numeric) &&
        !matchesPull(row, item, repository, pr.number)))) return numeric
  return { source: secondarySource, id: repository.toLowerCase() + '#' + pr.number }
}
/** The configured repository's numeric poller must never read another repository's PR with the same number. */
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).flatMap(item => {
    const pull = parsePull(item.thread)
    return pull && !pull.repository && (!open || !item.closed) ? [pull.number] : []
  })
export const hasOpenPull = (ticket: Pick<Ticket, 'follows'>): boolean =>
  !!ticket.follows?.some(item => !item.closed && parsePull(item.thread))
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => {
  const follows = ticket.follows?.filter(item => parsePull(item.thread))
  return parsePull((follows?.findLast(item => !item.closed) ?? follows?.at(-1))?.thread ?? '')?.number
}
function checkedPull(data: z.infer<typeof PullSchema>, number: number, repository: string, repoId?: string): Pull {
  const base = data.base?.repo?.full_name
  if (base && !sameName(base, repository)) throw new Error('拉取请求的目标仓库与所选仓库不一致，请核对后重试。')
  if (data.number !== undefined && data.number !== number) throw new Error('拉取请求编号不一致，请核对后重试。')
  return { ...data, number, repository, repoId }
}
const readPrimaryPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull> =>
  checkedPull(await ctx.commands.withSignal(signal).api(PullSchema, 'pulls/' + number), number, defaultRepository(ctx))

/** The numeric poller also needs the registered account when it is following a mounted primary repository. */
export async function readPull(ctx: PullContext, number: number, signal?: AbortSignal): Promise<Pull> {
  const primary = defaultRepository(ctx)
  let unresolved = false
  for (const ticket of ctx.tickets.open()) {
    const follow = ticket.follows?.find(item => !item.closed && item.thread === 'github:' + number)
    if (!follow) continue
    const identity = ticketPullIdentity(ticket, follow)
    if (!identity?.repository) { unresolved = true; continue }
    if (sameName(identity.repository, primary))
      return readBoundPull(ctx, ticket, identity.repository, number, signal, follow)
  }
  if (unresolved) throw new Error(unknownRepository)
  if (!defaultLogin(ctx)) throw new Error(deniedGrant)
  return readPrimaryPull(ctx, number, signal)
}

/** A PR in a different repository may still match an unqualified number. */
class UnownedPull extends Error {}

/** Previously registered numeric follows may retain a repository ID but
 * no spelling of its name. Only the project owner can resolve that ID. */
async function readBySavedId(ctx: PullContext, ticket: Ticket, follow: Follow, number: number, signal?: AbortSignal) {
  const { repoId } = follow
  if (!ctx.readRepositoryPull || !repoId || !follow.own || follow.role || follow.workRef || follow.parentWorkRef
    || ticket.pullGrants?.length || !Number.isSafeInteger(number)) throw new Error(unknownRepository)
  const data = await ctx.readRepositoryPull({ ticketId: ticket.id, repoId, number, signal })
  signal?.throwIfAborted()
  const parsed = PullSchema.safeParse(data)
  if (!parsed.success) throw new Error(deniedGrant)
  const repository = parsed.data.base?.repo?.full_name
  if (!repository || !validSlug(repository) || parsed.data.repoId !== undefined && parsed.data.repoId !== repoId
    || parsed.data.number !== number) throw new Error(deniedGrant)
  const pull = checkedPull(parsed.data, number, repository, repoId)
  const current = ctx.tickets.get(ticket.id)
  if (!current || current.decisionId !== ticket.decisionId || !liveTicket(current)
    || !current.follows?.some(item => item.thread === follow.thread && item.own && !item.closed && item.repoId === repoId
      && matchesPull(current, item, repository, number, repoId))) throw new Error(deniedGrant)
  const binding = { repository, repoId, verifiedAuthor: follow.verifiedAuthor ?? pull.user.login }
  if (ctx.recordPullBinding) ctx.atomic(() => ctx.recordPullBinding?.(ticket.id, follow.thread, binding))
  return pull
}

/** Never try another account after a registered repository read fails. */
async function readBoundPull(ctx: PullContext, ticket: Ticket, repository: string, number: number, signal?: AbortSignal, follow?: Follow): Promise<Pull> {
  const grant = authorizedGrant(ctx, ticket, repository, number)
  if (grant) {
    if (!ctx.readRepositoryPull) throw new Error(deniedGrant)
    ticket = currentGrantTicket(ctx, grant)
  }
  const primary = sameName(repository, defaultRepository(ctx))
  const bindings = ticket.execution?.taskBranchBindings?.filter(item => item.repository && sameName(item.repository, repository))
  const prior = follow ?? ticket.follows?.find(item => !item.closed && matchesPull(ticket, item, repository, number))
  const repoId = grant?.repoId ?? prior?.repoId ?? ticket.pullRepositories?.[prior?.thread ?? '']?.repoId ?? bindings?.[0]?.repoId
  if (!validSlug(repository) || !Number.isSafeInteger(number) || number <= 0 || bindings?.some(item => item.repoId !== repoId)
    || (follow && !matchesPull(ticket, follow, repository, number)) || (!primary && !repoId && !prior))
    throw new Error('这个仓库不在本工单的工作目录中，请核对仓库名称。')
  signal?.throwIfAborted()
  let pr: Pull
  if (ctx.readRepositoryPull && (repoId || prior || !primary)) {
    const data = await ctx.readRepositoryPull({ ticketId: ticket.id, ...(repoId && { repoId }), repository, number, signal })
    signal?.throwIfAborted()
    if (data && typeof data === 'object' && 'notFound' in data && data.notFound === true)
      throw Object.assign(new Error('未找到此拉取请求。'), { code: 404 })
    const parsed = PullSchema.parse(data)
    pr = checkedPull(parsed, number, repository, repoId)
    if (follow?.own && !follow.repository && !parsePull(follow.thread)?.repository && ctx.recordPullBinding) {
      const binding = { repository, verifiedAuthor: follow.verifiedAuthor ?? pr.user.login, ...(repoId && { repoId }) }
      ctx.atomic(() => ctx.recordPullBinding?.(ticket.id, follow.thread, binding))
    }
  } else if (!defaultLogin(ctx)) throw new Error(deniedGrant)
  else if (primary) pr = await readPrimaryPull(ctx, number, signal)
  else {
    const data = await ctx.commands.withSignal(signal).gh(['api', 'repos/' + repository + '/pulls/' + number])
    pr = checkedPull(PullSchema.parse(data), number, repository, repoId)
  }
  // Only the poller can supply an existing Follow. Reviewers follow without claiming authorship.
  if (grant) {
    ticket = currentGrantTicket(ctx, grant)
    if (grant.role !== 'author') {
      if (!candidateMatches(ctx, ticket, grant, pr)) throw new UnownedPull(deniedGrant)
      return pr
    }
  }
  if (follow?.own) return pr
  const refusal = ownershipError(ctx, ticket, pr, !!grant)
  if (refusal) throw new UnownedPull(refusal)
  return pr
}
/** Without a repository hint, require a unique authorized match across the mounted repositories. */
export async function readTicketPull(ctx: PullContext, ticket: Ticket, number: number, signal: AbortSignal, repository?: string): Promise<Pull> {
  requireLegacyIdentity(ticket, number)
  if (repository) return readBoundPull(ctx, ticket, repository, number, signal)
  const repositories = new Set<string>()
  for (const grant of ticket.pullGrants ?? []) if (grant.prNumber === number) repositories.add(grant.repository.toLowerCase())
  for (const item of ticket.follows ?? []) {
    const pull = ticketPullIdentity(ticket, item)
    if (!item.closed && pull?.prNumber === number && pull.repository) repositories.add(pull.repository)
  }
  if (!repositories.size) {
    for (const item of ticket.execution?.taskBranchBindings ?? []) if (item.repository) repositories.add(item.repository.toLowerCase())
    if (!ticket.pullGrants && defaultLogin(ctx) && (!ctx.readRepositoryPull || !repositories.size))
      repositories.add(defaultRepository(ctx).toLowerCase())
  }
  if (!repositories.size) throw new Error(deniedGrant)
  if (repositories.size === 1) return readBoundPull(ctx, ticket, [...repositories][0]!, number, signal)
  let match: Pull | undefined, failure: unknown
  for (const slug of repositories) {
    signal.throwIfAborted()
    let pr: Pull
    try { pr = await readBoundPull(ctx, ticket, slug, number, signal) }
    catch (error) {
      if (error instanceof UnownedPull) { failure = error; continue }
      if (error && typeof error === 'object' && 'code' in error && error.code === 404) { failure ??= error; continue }
      throw error
    }
    const refusal = claimPull(ctx, ticket.id, pr, true)
    if (refusal) { failure = new Error(refusal); continue }
    if (match) throw new Error('多个仓库都有符合条件的拉取请求，请填写仓库名称。')
    match = pr
  }
  if (!match) throw failure ?? new Error('未找到属于本工单的拉取请求。')
  return match
}
/** Only an active inbox owns primary numeric reads. With the inbox off, the
 * project reader still checks existing follows, including old numeric ones. */
export async function pollSecondaryPulls(ctx: PullContext, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  const primaryWatched = !!defaultLogin(ctx) && !!ctx.config(SOURCE)
  if (!ctx.readRepositoryPull && !primaryWatched) return
  for (const ticket of ctx.tickets.open()) {
    for (const follow of ticket.follows ?? []) {
      const pull = parsePull(follow.thread)
      if (follow.closed || !pull) continue
      if (signal?.aborted) return
      try {
        const repository = ticketPullIdentity(ticket, follow)?.repository
        if (!pull.repository && primaryWatched && repository && sameName(repository, defaultRepository(ctx))) continue
        const pr = repository ? await readBoundPull(ctx, ticket, repository, pull.number, signal, follow)
          : await readBySavedId(ctx, ticket, follow, pull.number, signal)
        if (signal?.aborted) return
        await observePull(ctx, pr)
        ctx.threads.patch(follow.thread, { pollError: undefined })
      } catch (error) {
        if (signal?.aborted) return
        ctx.threads.patch(follow.thread, { pollError: String(error) })
      }
    }
  }
}
/** True when the PR was opened by the agent account from a branch in the configured repository (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'>, login = deployment.github?.login): boolean =>
  !!login && sameName(pr.user.login, login) && sameName(pr.head?.repo?.full_name ?? '', deployment.repository)
/** Match complete host-bound branches as well as the legacy `agent/<ticket name>` convention. */
export function ticketBranch(ticket: Pick<Ticket, 'execution'>, ref: string, repository?: string): boolean {
  const shortRef = ref.replace(/^refs\/heads\//, '')
  const bindings = ticket.execution?.taskBranchBindings?.filter(item => item.branch === shortRef)
  if (bindings?.length) return !repository || bindings.some(item => item.repository && sameName(item.repository, repository)) ||
    bindings.every(item => !item.repository)
  return ticket.execution?.taskBranches?.includes(shortRef) === true ||
    !!ticket.execution?.name && shortRef.split('/').at(-1) === ticket.execution.name
}
function pullBinding(ctx: SourceContext, ticket: Ticket, pr: Pull) {
  const repository = repositoryOf(pr)
  const branch = pr.head.ref.replace(/^refs\/heads\//, '')
  const bindings = ticket.execution?.taskBranchBindings?.filter(item => item.branch === branch)
  return bindings?.find(item => item.repository && sameName(item.repository, repository))
    ?? (sameName(repository, defaultRepository(ctx)) ? bindings?.find(item => !item.repository) : undefined)
}
function openedByTicket(ctx: SourceContext, ticket: Ticket, pr: Pull): boolean {
  const repository = repositoryOf(pr), binding = pullBinding(ctx, ticket, pr)
  if (!agentPull(pr, { repository }, binding?.login ?? defaultLogin(ctx))) return false
  if (!sameName(repository, defaultRepository(ctx))) return !!binding
  return ticketBranch(ticket, pr.head.ref, repository)
}
function ownershipError(ctx: SourceContext, ticket: Ticket, pr: Pull, requireAuthor = false): string | undefined {
  if (openedByTicket(ctx, ticket, pr)) return
  // A ticket can also have originated from a person's PR. Preserve that
  // exception only for the original thread outside the bound task branches.
  const branch = pr.head.ref.replace(/^refs\/heads\//, '')
  const bound = ticket.execution?.taskBranchBindings?.some(item => item.branch === branch && (item.repository || item.login))
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const address = source?.url && githubAddress(source.url, repositoryOf(pr))
  if (!requireAuthor && !bound && source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number
    && address && address.number === pr.number && address.pr) return
  const login = pullBinding(ctx, ticket, pr)?.login ?? defaultLogin(ctx)
  return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a registered task branch or a branch ending in DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
}
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * External pulls remain exclusive. Only the registry can authorize other departments to follow a pull.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: PullContext, ticketId: string, pr: Pull, validateOnly = false,
  record = ctx.recordPullBinding): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const repository = repositoryOf(pr)
  if (!validSlug(repository) || !Number.isSafeInteger(pr.number) || pr.number <= 0 ||
      pr.base?.repo && !sameName(pr.base.repo.full_name, repository)) return deniedGrant
  let grant: PullGrant | undefined
  try { grant = authorizedGrant(ctx, ticket, repository, pr.number) }
  catch { return deniedGrant }
  const binding = pullBinding(ctx, ticket, pr)
  if (pr.repoId && (grant?.repoId ?? binding?.repoId) !== pr.repoId) return deniedGrant
  if (!defaultLogin(ctx) && !(ctx.readRepositoryPull && (grant || binding?.repoId && binding.login)))
    return '没有找到对这个仓库有效的 GitHub 账号，请核对项目的仓库设置。'
  if (!grant || grant.role === 'author') {
    const refusal = ownershipError(ctx, ticket, pr, !!grant)
    if (refusal) return refusal
  } else if (!candidateMatches(ctx, ticket, grant, pr)) return deniedGrant
  const opened = grant ? grant.role === 'author' : openedByTicket(ctx, ticket, pr)
  if (!grant && ctx.tickets.open().some(item => item.id !== ticketId && item.follows?.some(follow =>
    !follow.closed && matchesPull(item, follow, repository, pr.number)))) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => matchesPull(ticket, item, repository, pr.number))
  if (!validateOnly && pr.state === 'open' && (!follow || follow.closed || (grant && !follow.role) || (opened && (!follow.own || (record && !follow.verifiedAuthor)))))
    bind(ctx, ticket, pr, opened, record, grant)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: PullContext, pr: Pull): Promise<boolean> {
  const repository = repositoryOf(pr)
  if (!validSlug(repository) || pr.base?.repo && !sameName(pr.base.repo.full_name, repository)) throw new Error(deniedGrant)
  const matches = (ticket: Ticket, item: Follow) => matchesPull(ticket, item, repository, pr.number, pr.repoId)
  const owner = ctx.tickets.open().find(ticket => ticket.follows?.some(item => !item.closed && matches(ticket, item)))
  let thread = threadKey(pullRef(ctx, pr, owner))
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) closePull(ctx, pr)
  else {
    // Reopen each existing internal subscription through the same grant check as a fresh claim.
    // A reviewer sharing the author's account is never a second branch owner.
    const tickets = ctx.tickets.open()
    for (const row of tickets) {
      const closed = row.follows?.find(item => item.closed && matches(row, item))
      if (closed?.role && closed.role !== 'author' && !claimPull(ctx, row.id, pr)) thread = closed.thread
    }
    const matching = tickets.filter(ticket => openedByTicket(ctx, ticket, pr))
    const authors = matching.filter(ticket => ticket.pullGrants?.some(grant =>
      grant.role === 'author' && grant.prNumber === pr.number && sameName(grant.repository, repository)))
    const candidates = authors.length ? authors.filter(ticket => !claimPull(ctx, ticket.id, pr, true))
      : matching.filter(ticket => !ticket.pullGrants)
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => matches(ticket, item) && item.closed)
    if (ticket && (reopened || !ticket.follows?.some(item => !item.closed && parsePull(item.thread) && !matches(ticket, item)))) {
      if (!claimPull(ctx, ticket.id, pr) && !owner) thread = threadKey(pullRef(ctx, pr, ctx.tickets.get(ticket.id)))
    }
  }
  ctx.threads.describe(thread, { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: PullContext, ticket: Ticket, pr: Pull, own: boolean, record: PullContext['recordPullBinding'], grant?: PullGrant): void {
  ctx.atomic(() => {
    const ref = grant ? followRef(grant) : pullRef(ctx, pr, ticket), thread = threadKey(ref)
    const repoId = grant?.repoId ?? pullBinding(ctx, ticket, pr)?.repoId
    ctx.tickets.bindThread(ticket.id, verifiedPullRef(ref, ticket, repositoryOf(pr), repoId, grant, !own && !grant), own)
    if (own) {
      record?.(ticket.id, thread, { repository: repositoryOf(pr), verifiedAuthor: pr.user.login, ...(repoId && { repoId }) })
    }
    ctx.threads.patch(thread, { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull): void {
  const repository = repositoryOf(pr)
  const refs = new Map<string, Follow>()
  for (const ticket of ctx.tickets.open()) for (const follow of ticket.follows ?? []) {
    if (follow.closed || !matchesPull(ticket, follow, repository, pr.number, pr.repoId)) continue
    // A scoped API response identifies a PR even after its author disappears
    // or the department changes accounts. Ignore contradictory unscoped hints.
    if (follow.verifiedAuthor && !pr.repository && pr.user && pr.user.login !== 'ghost' && !sameName(pr.user.login, follow.verifiedAuthor)) continue
    refs.set(follow.thread, follow)
  }
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  for (const follow of refs.values()) {
    const event = Object.freeze({ ...followRef(follow), repository, ...(pr.repoId && { repoId: pr.repoId }), prNumber: pr.number })
    ctx.tickets.threadClosed(event, pr.merged ? 'merged' : 'closed', at)
  }
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && parsePull(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const { number, repository: slug } = parsePull(follow.thread)!
  const url = githubPage(follow.repository ?? slug ?? repository, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', slug ? follow.thread : String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
