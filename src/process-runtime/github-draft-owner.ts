/** Delivers a ticket-bound remote candidate through the connection owner's existing GitHub backend. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { family } from '../kv.ts'
import { GithubDraftBranchesSchema, GithubDraftCandidateSchema, GithubDraftHistorySchema, GithubDraftReceiptSchema,
  type GithubDraftCandidate, type GithubDraftHistory, type GithubDraftHistoryRegistration, type GithubDraftLocalProof, type GithubDraftObservation, type GithubDraftReceipt } from './github-draft-contract.ts'

export type RemoteDraftRequest = GithubDraftCandidate & { operationId: string }
export type DraftBranchScope = z.infer<typeof GithubDraftBranchesSchema>
export interface RemoteDraftOwner {
  store: Store
  commands: Commands
  /** Negotiated only on the private V2 channel. check consumes the exact live grant inside the send transaction. */
  delivery?: { token: string; ownerInstanceId: string; check(request: RemoteDraftRequest, phase: 'push' | 'create', repositoryId: number): void }
  /** Re-read the host-owned user grant and live assignment chain. Rejection reasons are safe for the original ticket. */
  authorize(request: Readonly<DraftBranchScope & { operationId: string }>, phase: 'inspect' | 'create' | 'push', repositoryId?: number): void | Promise<void>
}

const sha = z.string().regex(/^[a-f0-9]{40}$/)
const number = z.number().int().positive().safe()
const githubUser = z.object({ id: number, login: z.string().min(1) })
const branch = z.object({ name: z.string(), commit: z.object({ sha }) })
const comparison = z.object({ base_commit: z.object({ sha }), merge_base_commit: z.object({ sha }),
  status: z.enum(['ahead', 'behind', 'identical', 'diverged']), ahead_by: z.number().int().nonnegative(), behind_by: z.number().int().nonnegative() })
const repository = z.object({ id: number, full_name: z.string(), html_url: z.string(), permissions: z.object({ push: z.boolean() }) })
const side = z.object({ ref: z.string(), sha, repo: z.object({ id: number, full_name: z.string() }).nullable() })
const pull = z.object({ number, draft: z.boolean(), state: z.enum(['open', 'closed']), html_url: z.string(),
  body: z.string().nullable(), user: z.object({ id: number.optional(), login: z.string() }).nullable(), head: side, base: side })
type Pull = z.infer<typeof pull>
type Observation = Pick<Pull, 'number' | 'state' | 'draft'> & { url: string; head: string; base: string; headSha: string; baseSha: string }
type DraftStep = { kind: 'registered' } | { kind: 'submitted' } | { kind: 'reported'; number: number }
  | { kind: 'observed'; actual: Observation }
interface DraftOperation {
  request: RemoteDraftRequest
  repositoryId: number
  login: string
  accountId: number
  marker: string
  createBaseSha?: string
  issuedBy?: string
  reconciledAt?: string
  step: DraftStep
  receipt?: GithubDraftReceipt
}
const operations = family<DraftOperation>('process-runtime:github-draft-owner:')
export type DraftIdentity = { repositoryId: number; accountId: number; login: string }
export type DraftRefRead = { headSha: string | null; baseSha: string | null }
type BranchBinding = { repositoryId: number; accountId: number; observation: GithubDraftObservation }
const observedBranches = family<BranchBinding>('process-runtime:github-draft-observed-branches:')
export type DraftPush = DraftIdentity & {
  request: RemoteDraftRequest
  expectedHead: string | null
  pack: GithubDraftLocalProof['pack']
  commitsDigest: string
  objectsDigest: string
  step: 'prepared' | 'submitted' | 'observed' | 'conflict'
  issuedBy?: string
  reconciledAt?: string
  pushBaseSha?: string
  lastRead?: DraftRefRead
}
export const draftPushes = family<DraftPush>('process-runtime:github-draft-push:')
type PendingWrite = { operationId: string; phase: 'push' | 'create'; token: string; ownerInstanceId: string; submittedAt: string }
const pendingWrites = family<PendingWrite, [number, string]>('process-runtime:github-draft-pending:v2:',
  (repositoryId, head) => JSON.stringify([repositoryId, head]))
const pendingMessage = '来源分支已有可能发出的写入，结果待核实，禁止重复提交。'

/** Also fence legacy calls on a resource first claimed by the managed owner. Never re-key an uncertain write. */
export function beginDraftWrite(owner: RemoteDraftOwner, request: RemoteDraftRequest, repositoryId: number, phase: PendingWrite['phase']) {
  const { store, delivery } = owner, key = pendingWrites(repositoryId, request.head)
  if (store.get(key)) throw new DraftError(pendingMessage)
  if (!delivery) return
  // Existing installations can have submitted entries without a V2 resource index. An empty remote list cannot clear those.
  for (const name of store.keys(operations)) {
    const op = store.get(name)!
    if (op.repositoryId === repositoryId && op.request.head === request.head &&
      (op.step.kind === 'submitted' || op.step.kind === 'reported')) throw new DraftError(pendingMessage)
  }
  for (const name of store.keys(draftPushes)) {
    const push = store.get(name)!
    if (push.repositoryId === repositoryId && push.request.head === request.head && push.step === 'submitted') throw new DraftError(pendingMessage)
  }
  try { delivery.check(request, phase, repositoryId) } catch { throw new DraftError('草稿发送资格已撤销、失效或无法核实。') }
  store.set(key, { operationId: request.operationId, phase, token: delivery.token, ownerInstanceId: delivery.ownerInstanceId,
    submittedAt: new Date().toISOString() })
}

/** Never remove another attempt's pending resource, even if its source now points to the same SHA. */
export function settleDraftWrite(store: Store, request: RemoteDraftRequest, repositoryId: number, phase: PendingWrite['phase'], token?: string) {
  const key = pendingWrites(repositoryId, request.head), pending = store.get(key)
  if (pending && pending.phase === phase && pending.operationId === request.operationId && pending.token === token) store.delete(key)
}
const remoteCandidates = family<string, [number, string, string]>('process-runtime:github-draft-candidate-owner:',
  (repoId, head, candidateSha) => JSON.stringify([repoId, head, candidateSha]))
// Runtime holds an exclusive state-directory lock. Within the live owner, serialize the source branch,
// including different orders contending for it. Each caller still runs its own current authorization.
const activeBranches = new Map<string, Promise<void>>()

/** Only controlled domain diagnostics may leave the connection owner. */
export class DraftError extends Error {
  constructor(message: string, readonly httpStatus?: number) { super(message) }
}

/** The remote response identifies a competing PR or a different owner of the known PR number. */
class DraftOwnershipConflict extends DraftError {}

/** GitHub could not return a verifiable response to the owner's API request. */
class DraftApiFailure extends DraftError {}

export async function deliverRemoteDraft(owner: RemoteDraftOwner, input: RemoteDraftRequest,
  prepareSource?: (request: RemoteDraftRequest) => Promise<void>): Promise<GithubDraftReceipt> {
  const { operationId, ...fields } = input
  const valid = GithubDraftCandidateSchema.safeParse(fields)
  if (!valid.success || typeof operationId !== 'string' || !operationId || operationId.length > 200)
    throw new DraftError('交付身份、仓库、分支或完整提交标识无效。')
  const request = Object.freeze({ ...valid.data, operationId })
  return withDraftBranch(request, async () => {
    if (prepareSource) {
      try { await prepareSource(request) } catch (error) {
        const op = registered(owner.store, request)
        if (op && op.step.kind !== 'registered') await reconcile(owner, op).catch(() => undefined)
        throw new DraftError((error instanceof DraftError ? error.message : '管理部未能核实本地候选。') + ' ' + evidence(op))
      }
    }
    return deliver(owner, request)
  })
}

export async function withDraftBranch<T>(request: DraftBranchScope, action: () => Promise<T>): Promise<T> {
  const target = JSON.stringify([request.repository.toLowerCase(), request.head])
  const predecessor = activeBranches.get(target) ?? Promise.resolve()
  const delivery = predecessor.then(action)
  const finished = delivery.then(() => {}, () => {})
  activeBranches.set(target, finished)
  try { return await delivery } finally { if (activeBranches.get(target) === finished) activeBranches.delete(target) }
}

function registered(store: Store, request: RemoteDraftRequest): DraftOperation | undefined {
  const op = store.get(operations(request.operationId))
  if (op && (op.request.head !== request.head || op.request.base !== request.base || op.request.candidateSha !== request.candidateSha
      || op.request.baseSha !== request.baseSha || !sameName(op.request.repository, request.repository)))
    throw new DraftError('本次交付与工单已登记的仓库、分支或版本不符。')
  return op
}

function save(store: Store, op: DraftOperation, step: DraftStep): void {
  store.set(operations(op.request.operationId), { ...op, step })
  op.step = step
}

function configuredLogin(commands: Commands, request: DraftBranchScope): string {
  try {
    const { github, repository: configured } = commands.deployment
    if (github?.login && sameName(configured, request.repository)) return github.login
  } catch { /* Setup diagnostics can include the credential wrapper path. */ }
  throw new DraftError('管理部当前没有连接工单指定的 GitHub 仓库。')
}

async function actualAccount(commands: Commands, request: DraftBranchScope, login: string): Promise<number> {
  if (!sameName(configuredLogin(commands, request), login)) throw new DraftError('管理部的 GitHub 连接账号已变化。')
  try {
    // This fixed identity endpoint is outside the repository namespace of Commands.api. The deployment's
    // existing startup probe encoded the authenticated user's numeric id and login in its noreply address.
    const account = githubUser.parse(await commands.gh<unknown>(['api', 'user']))
    if (sameName(account.login, login) && sameName(commands.github.noreply, account.id + '+' + account.login + '@users.noreply.github.com'))
      return account.id
  } catch { /* Raw CLI errors and credential wrapper paths must stay with the connection owner. */ }
  throw new DraftError('管理部当前 GitHub 连接的实际登录账号与已配置账号不符或无法核实。')
}

type Api = <T>(schema: z.ZodType<T>, path: string, label: string, ...flags: string[]) => Promise<T>
function apiFor(commands: Commands, request: DraftBranchScope, login: string): Api {
  return async (schema, path, label, ...flags) => {
    if (!sameName(configuredLogin(commands, request), login)) throw new DraftError('管理部的 GitHub 连接账号已变化。')
    try { return await commands.api(schema, path, ...flags) } catch (error) {
      const status = error instanceof CliError && error.code && error.code >= 400 && error.code < 600 ? error.code : undefined
      throw new DraftApiFailure('GitHub 未能确认' + label + (status ? '（HTTP ' + status + '）' : '') + '。', status)
    }
  }
}

async function origin(api: Api, request: DraftBranchScope, expectedId?: number) {
  const result = await api(repository, '', '管理部连接的仓库')
  if (!sameName(result.full_name, request.repository) || !sameName(result.html_url, 'https://github.com/' + request.repository)
      || (expectedId !== undefined && expectedId !== result.id)) throw new DraftError('GitHub 读回的仓库与工单绑定的仓库不符。')
  return result
}

async function readBranch(api: Api, ref: string, role: '来源' | '目标'): Promise<string> {
  const result = await api(branch, 'branches/' + encodeURIComponent(ref), role + '分支 ' + ref)
  if (result.name !== ref) throw new DraftError('GitHub 读回了其他' + role + '分支。')
  return result.commit.sha
}

/** Publish either ref only after both reads are bracketed by the original repository and account identities. */
async function readNamedRefs(commands: Commands, input: DraftBranchScope, expected?: DraftIdentity) {
  const parsed = GithubDraftBranchesSchema.safeParse(input)
  if (!parsed.success) throw new DraftError('要查询的仓库、来源分支或目标分支无效。')
  const request = parsed.data, login = configuredLogin(commands, request), api = apiFor(commands, request, login)
  const account = await actualAccount(commands, request, login), repo = await origin(api, request, expected?.repositoryId)
  if (expected && (account !== expected.accountId || !sameName(login, expected.login))) throw new DraftError('管理部的 GitHub 连接账号已变化。')
  function missing(error: unknown): null {
    if (error instanceof DraftError && error.httpStatus === 404) return null
    throw error
  }
  const [head, base] = await Promise.allSettled([
    readBranch(api, request.head, '来源').catch(missing), readBranch(api, request.base, '目标').catch(missing),
  ])
  const current = await origin(api, request, repo.id)
  if (await actualAccount(commands, request, login) !== account) throw new DraftError('管理部的 GitHub 连接账号已变化。')
  return { identity: { repositoryId: repo.id, accountId: account, login }, writable: current.permissions.push, request, head, base }
}

/** Delivery requires authoritative responses for both refs, including an independently confirmed missing ref. */
export async function readDraftRefs(commands: Commands, input: DraftBranchScope, expected?: DraftIdentity) {
  const { identity, writable, request, head, base } = await readNamedRefs(commands, input, expected)
  if (head.status === 'rejected') throw head.reason
  if (base.status === 'rejected') throw base.reason
  return { identity, writable, observation: { ...request, headSha: head.value, baseSha: base.value } }
}

export async function readDraftBranches(commands: Commands, input: DraftBranchScope, expected?: DraftIdentity) {
  const state = await readDraftRefs(commands, input, expected), baseSha = state.observation.baseSha
  if (baseSha === null) throw new DraftError('GitHub 未能确认目标分支 ' + input.base + '（HTTP 404）。', 404)
  return { ...state, observation: { ...state.observation, baseSha } }
}

export function bindDraftBranches(store: Store, operationId: string, identity: DraftIdentity, observation: GithubDraftObservation) {
  return store.atomic(() => {
    const key = observedBranches(operationId), prior = store.get(key)
    if (!prior) {
      const binding = { repositoryId: identity.repositoryId, accountId: identity.accountId, observation }
      store.set(key, binding)
      return binding
    }
    if (prior.repositoryId !== identity.repositoryId || prior.accountId !== identity.accountId ||
      !sameName(prior.observation.repository, observation.repository) || prior.observation.head !== observation.head || prior.observation.base !== observation.base)
      throw new DraftError('本工单最初核实的仓库、账号或分支已变化。')
    return prior
  })
}

/** Read the two named refs by the owner's account. The host verifies the live order before and after this read. */
export async function inspectDraftBranches(commands: Commands, input: DraftBranchScope,
  order?: { store: Store; operationId: string; authorize(): Promise<void> }): Promise<GithubDraftObservation> {
  const { observation, identity } = await readDraftBranches(commands, input)
  if (!order) return observation
  await order.authorize()
  const { observation: first } = bindDraftBranches(order.store, order.operationId, identity, observation)
  if (first.headSha !== observation.headSha &&
    !pushedHead(order.store, order.operationId, identity, first, observation.headSha))
    throw new DraftError('来源分支从本工单首次核实的 ' + (first.headSha ?? '不存在') + ' 变化为 ' + (observation.headSha ?? '不存在') + '。')
  return { ...first, headSha: observation.headSha, ...(observation.baseSha !== first.baseSha && { currentBaseSha: observation.baseSha }) }
}

function pushedHead(store: Store, operationId: string, identity: DraftIdentity, first: GithubDraftObservation, actual: string | null): boolean {
  const push = store.get(draftPushes(operationId))
  return !!push && push.step === 'observed' && push.repositoryId === identity.repositoryId && push.accountId === identity.accountId &&
    sameName(push.login, identity.login) && sameName(push.request.repository, first.repository) && push.request.head === first.head &&
    push.request.base === first.base && push.request.baseSha === first.baseSha && push.expectedHead === first.headSha &&
    push.request.candidateSha === actual && push.lastRead?.headSha === actual
}

export async function authorizeDraft(owner: RemoteDraftOwner, request: DraftBranchScope & { operationId: string },
  phase: 'inspect' | 'create' | 'push', repositoryId?: number): Promise<void> {
  try { await owner.authorize(request, phase, repositoryId) } catch (error) {
    throw new DraftError(error instanceof Error ? error.message : '原工单授权或当前执行方已失效。')
  }
}

function register(store: Store, request: RemoteDraftRequest, repositoryId: number, login: string, accountId: number): DraftOperation {
  return store.atomic(() => {
    const bound = store.get(observedBranches(request.operationId))
    if (bound && (bound.repositoryId !== repositoryId || bound.accountId !== accountId ||
      !sameName(bound.observation.repository, request.repository) || bound.observation.head !== request.head || bound.observation.base !== request.base ||
      bound.observation.baseSha !== request.baseSha || (bound.observation.headSha !== request.candidateSha &&
        !pushedHead(store, request.operationId, { repositoryId, accountId, login }, bound.observation, request.candidateSha))))
      throw new DraftError('此次请求与原工单首次已绑定的远端候选、目标基线或连接不符。')
    const prior = registered(store, request)
    if (prior) {
      if (prior.repositoryId !== repositoryId || prior.accountId !== accountId || !sameName(prior.login, login)) throw new DraftError('此工单的 GitHub 连接或仓库已变化。')
      return prior
    }
    const op: DraftOperation = { request, repositoryId, login, accountId, marker: '<!-- superjarvis-draft:' + randomUUID() + ' -->', step: { kind: 'registered' } }
    store.set(operations(request.operationId), op)
    return op
  })
}

function belongs(op: DraftOperation, pr: Pull): boolean {
  if (op.step.kind === 'registered' || !pr.user || !sameName(pr.user.login, op.login) || pr.user.id !== undefined && pr.user.id !== op.accountId) return false
  if (![pr.head.repo, pr.base.repo].every(repo => repo?.id === op.repositoryId && sameName(repo.full_name, op.request.repository))) return false
  if (!sameName(pr.html_url, 'https://github.com/' + op.request.repository + '/pull/' + pr.number)) return false
  // An independently identified PR keeps its immutable repository/number identity if someone edits its body.
  return op.step.kind === 'observed' && op.step.actual.number === pr.number || pr.body?.split(/\r?\n/).includes(op.marker) === true
}

async function ownedPull(api: Api, op: DraftOperation, prNumber: number): Promise<Pull> {
  const pr = await api(pull, 'pulls/' + prNumber, 'PR #' + prNumber + ' 的实际状态')
  if (pr.number !== prNumber || !belongs(op, pr)) throw new DraftOwnershipConflict('读回的 PR 与本工单或管理部仓库的归属不符。')
  if (op.issuedBy && !op.receipt && (pr.user?.id !== op.accountId || !pr.body?.split(/\r?\n/).includes(op.marker)))
    throw new DraftOwnershipConflict('等待确认草稿的原作者身份和原操作标记。')
  return pr
}

function observation(pr: Pull): Observation {
  return { number: pr.number, url: pr.html_url, state: pr.state, draft: pr.draft, head: pr.head.ref, headSha: pr.head.sha,
    base: pr.base.ref, baseSha: pr.base.sha }
}

async function observe(store: Store, api: Api, op: DraftOperation, prNumber: number): Promise<Pull> {
  const pr = await ownedPull(api, op, prNumber)
  save(store, op, { kind: 'observed', actual: observation(pr) })
  return pr
}

async function findOwnedPull(api: Api, op: DraftOperation, fetchNumber: (number: number) => Promise<Pull>, reconcileOnly: boolean): Promise<Pull | undefined> {
  const known = op.step.kind === 'reported' ? op.step.number : op.step.kind === 'observed' ? op.step.actual.number : undefined
  const prior = known === undefined ? undefined : await fetchNumber(known)
  if (prior && reconcileOnly) return prior
  const related = await relatedPulls(api, op.request, op.repositoryId)
  const owned = related.filter(pr => belongs(op, pr))
  if (owned.length > 1 || (known !== undefined && owned.some(pr => pr.number !== known))) throw new DraftOwnershipConflict('此工单的远端 PR 归属有冲突。')
  const found = prior ?? (owned[0] && await fetchNumber(owned[0].number))
  if (!reconcileOnly && related.some(pr => pr.state === 'open' && !belongs(op, pr))) throw new DraftOwnershipConflict('来源分支已有其他工单的 PR。')
  return found
}

function locate(store: Store, api: Api, op: DraftOperation, reconcileOnly = false): Promise<Pull | undefined> {
  return findOwnedPull(api, op, n => observe(store, api, op, n), reconcileOnly)
}

async function relatedPulls(api: Api, request: DraftBranchScope, repositoryId: number) {
  const source = encodeURIComponent(request.repository.split('/')[0] + ':' + request.head)
  const pages = await api(z.array(z.array(pull)), 'pulls?state=all&head=' + source + '&per_page=100', '来源分支已有的 PR', '--paginate', '--slurp')
  return pages.flat().filter(pr => pr.head.ref === request.head && pr.head.repo?.id === repositoryId)
}

export async function checkDraftPushDestination(owner: RemoteDraftOwner, request: RemoteDraftRequest, identity: DraftIdentity): Promise<void> {
  const existing = registered(owner.store, request), api = apiFor(owner.commands, request, identity.login)
  if (existing) {
    if (existing.repositoryId !== identity.repositoryId || existing.accountId !== identity.accountId) throw new DraftError('此工单的 GitHub 连接或仓库已变化。')
    await locate(owner.store, api, existing)
  } else if ((await relatedPulls(api, request, identity.repositoryId)).some(pr => pr.state === 'open')) {
    throw new DraftError('来源分支已有其他工单的 PR。')
  }
}

export function claimDraftCandidate(store: Store, request: RemoteDraftRequest, repositoryId: number): boolean {
  const claim = remoteCandidates(repositoryId, request.head, request.candidateSha), prior = store.get(claim)
  if (prior !== undefined && prior !== request.operationId) throw new DraftError('该远端来源分支的这个候选版本已由其他工单登记。')
  store.set(claim, request.operationId)
  return prior === undefined
}

export function releaseUnwrittenCandidate(store: Store, request: RemoteDraftRequest, repositoryId: number): void {
  const claim = remoteCandidates(repositoryId, request.head, request.candidateSha)
  if (store.get(claim) === request.operationId) store.delete(claim)
}

async function reconcile(owner: RemoteDraftOwner, op: DraftOperation): Promise<Pull | undefined> {
  if (await actualAccount(owner.commands, op.request, op.login) !== op.accountId) throw new DraftError('管理部的 GitHub 连接账号已变化。')
  const api = apiFor(owner.commands, op.request, op.login)
  await origin(api, op.request, op.repositoryId)
  return locate(owner.store, api, op, true)
}

function evidence(op?: DraftOperation): string {
  if (!op || op.step.kind === 'registered') return '本工单尚未发出创建草稿的请求。'
  if (op.step.kind === 'submitted') return '创建草稿请求已登记，可能已发出，结果尚待核实。'
  if (op.step.kind === 'reported') return 'GitHub 已返回 PR #' + op.step.number + '，实际状态尚待核实。'
  const actual = op.step.actual
  return '最近一次从 GitHub 读回本工单 PR #' + actual.number + ' ' + actual.url + '（' + (actual.state === 'closed' ? '已关闭' : actual.draft ? '草稿' : '正式')
    + '），来源 ' + actual.headSha + '，目标 ' + actual.baseSha + '。'
}

async function compare(api: Api, base: string, head: string) {
  const result = await api(comparison, 'compare/' + base + '...' + head + '?per_page=1', '完整提交之间的历史关系')
  const status = result.ahead_by > 0 ? result.behind_by > 0 ? 'diverged' : 'ahead' : result.behind_by > 0 ? 'behind' : 'identical'
  if (result.base_commit.sha !== base || result.status !== status || status === 'identical' && head !== base
      || result.behind_by === 0 && result.merge_base_commit.sha !== base || result.ahead_by === 0 && result.merge_base_commit.sha !== head)
    throw new DraftError('GitHub 返回的比较基线或提交历史不符。')
  return result
}

const commitTree = z.object({ sha, tree: z.object({ sha }) })
const treeEntry = z.object({ path: z.string().min(1).regex(/^[^/\x00]+$/), sha,
  mode: z.enum(['040000', '100644', '100755', '120000', '160000']), type: z.enum(['tree', 'blob', 'commit']) })
  .refine(entry => entry.type === (entry.mode === '040000' ? 'tree' : entry.mode === '160000' ? 'commit' : 'blob'))
const gitTree = z.object({ sha, truncated: z.boolean(), tree: z.array(treeEntry) })
type TreeEntry = z.infer<typeof treeEntry>
type TreeTriple = [string | undefined, string | undefined, string | undefined]

/** The new diff may omit already-integrated changes. Every remaining path must start at the originally
 * authorized object and mode and end at the same frozen candidate. Equal subtrees prove this without traversal. */
async function remainingDiffIsBound(api: Api, previous: string, current: string, candidate: string): Promise<boolean> {
  async function root(commit: string) {
    const response = await api(commitTree, 'git/commits/' + commit, '候选与比较基线的 Git 树')
    if (response.sha !== commit) throw new DraftError('无法核清 Git 提交对应的目录树。')
    return response.tree.sha
  }
  const entries = new Map<string, Map<string, TreeEntry>>()
  async function contents(id: string | undefined): Promise<Map<string, TreeEntry>> {
    if (!id) return new Map()
    const cached = entries.get(id)
    if (cached) return cached
    const result = await api(gitTree, 'git/trees/' + id, '完整 Git 目录树')
    const tree = new Map(result.tree.map(entry => [entry.path, entry]))
    if (result.sha !== id || result.truncated || tree.size !== result.tree.length) throw new DraftError('无法核清完整的 Git 目录树。')
    entries.set(id, tree)
    return tree
  }
  const pending: TreeTriple[] = [await Promise.all([root(previous), root(current), root(candidate)])]
  const seen = new Set<string>()
  const equal = (a?: TreeEntry, b?: TreeEntry) => a?.sha === b?.sha && a?.mode === b?.mode
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [a, b, c] = next, key = JSON.stringify(next)
    if (b === a || b === c || seen.has(key)) continue
    seen.add(key)
    const [oldTree, newTree, headTree] = await Promise.all([contents(a), contents(b), contents(c)])
    for (const path of new Set([...oldTree.keys(), ...newTree.keys(), ...headTree.keys()])) {
      const old = oldTree.get(path), now = newTree.get(path), end = headTree.get(path)
      if (equal(old, now) || equal(now, end)) continue
      if ([old, now, end].some(entry => entry && entry.type !== 'tree')) return false
      pending.push([old?.sha, now?.sha, end?.sha])
    }
  }
  return true
}

async function confirmAdvance(api: Api, request: RemoteDraftRequest, actual: string): Promise<void> {
  const details = '目标分支 ' + request.base + ' 绑定基线 ' + request.baseSha + '，实际 ' + actual + '。'
  try {
    const advance = await compare(api, request.baseSha, actual)
    if (advance.status !== 'ahead' || advance.merge_base_commit.sha !== request.baseSha || advance.ahead_by < 1 || advance.behind_by !== 0)
      throw new DraftError('目标历史不是从原基线向前推进。')
    const before = await compare(api, request.baseSha, request.candidateSha)
    const after = await compare(api, actual, request.candidateSha)
    // A fast-forward target can only remove commits from the candidate side. With the same merge base,
    // the three-dot tree diff is between exactly the same two immutable Git objects.
    if (after.ahead_by < 1 || after.ahead_by > before.ahead_by)
      throw new DraftError('无法核清候选相对新基线的提交历史和文件差异。')
    const oldCommon = before.merge_base_commit.sha, newCommon = after.merge_base_commit.sha
    if (oldCommon !== newCommon) {
      const integrated = await compare(api, oldCommon, newCommon)
      if (integrated.status !== 'ahead' || !await remainingDiffIsBound(api, oldCommon, newCommon, request.candidateSha))
        throw new DraftError('无法核清已部分纳入目标分支后的剩余文件差异。')
    }
  } catch (error) {
    if (error instanceof DraftApiFailure) throw new DraftApiFailure(details + error.message, error.httpStatus)
    throw new DraftError(details + (error instanceof DraftError ? error.message : '无法核清变更范围。'))
  }
}

async function branches(api: Api, request: RemoteDraftRequest, verifiedBases: Set<string>): Promise<string> {
  const head = await readBranch(api, request.head, '来源'), base = await readBranch(api, request.base, '目标')
  if (head !== request.candidateSha)
    throw new DraftError('来源分支 ' + request.head + ' 期望 ' + request.candidateSha + '，实际 ' + head + '。')
  if (base !== request.baseSha && !verifiedBases.has(base)) {
    await confirmAdvance(api, request, base)
    verifiedBases.add(base)
  }
  return base
}

async function create(owner: RemoteDraftOwner, api: Api, op: DraftOperation, verifiedBases: Set<string>): Promise<Pull> {
  const { request } = op
  if ((owner.delivery || op.issuedBy) && op.step.kind !== 'registered') throw new DraftError(pendingMessage)
  const current = await origin(api, request, op.repositoryId)
  if (!current.permissions.push) throw new DraftError('管理部的 GitHub 连接已失去该仓库的写权限。')
  if (await actualAccount(owner.commands, request, op.login) !== op.accountId) throw new DraftError('管理部的 GitHub 连接账号已变化。')
  const checkedBase = await branches(api, request, verifiedBases)
  await authorizeDraft(owner, request, 'create', op.repositoryId)
  if (!sameName(configuredLogin(owner.commands, request), op.login)) throw new DraftError('管理部的 GitHub 连接账号已变化。')
  const submitted = { kind: 'submitted' } as const
  // The observed remote candidate and named source belong to one order, including the crash window
  // before GitHub receives the POST. Both records must commit before entering the external write.
  owner.store.atomic(() => {
    beginDraftWrite(owner, request, op.repositoryId, 'create')
    claimDraftCandidate(owner.store, request, op.repositoryId)
    if (owner.delivery) {
      op.issuedBy = owner.delivery.token
      op.createBaseSha = checkedBase
    }
    owner.store.set(operations(request.operationId), { ...op, step: submitted })
  })
  op.step = submitted
  let created: { number: number }
  try {
    created = await api(z.object({ number }), 'pulls', '创建草稿的结果', '--method', 'POST', '-f', 'head=' + request.head,
      '-f', 'base=' + request.base, '-f', 'title=' + request.head.slice(0, 180), '-f', 'body=' + op.marker, '-F', 'draft=true')
  } catch (error) {
    // A timeout or CLI failure can follow a successful POST, including a duplicate racing GitHub's open-PR constraint.
    const found = await reconcile(owner, op).catch(() => undefined)
    if (found) return found
    throw error
  }
  save(owner.store, op, { kind: 'reported', number: created.number })
  return observe(owner.store, api, op, created.number)
}

async function deliver(owner: RemoteDraftOwner, request: RemoteDraftRequest): Promise<GithubDraftReceipt> {
  let op = registered(owner.store, request)
  try {
    try { await authorizeDraft(owner, request, 'inspect') } catch (denied) {
      if (op && op.step.kind !== 'registered') await reconcile(owner, op).catch(() => undefined)
      throw denied
    }
    const login = op?.login ?? configuredLogin(owner.commands, request)
    const accountId = await actualAccount(owner.commands, request, login)
    const api = apiFor(owner.commands, request, login)
    const repo = await origin(api, request, op?.repositoryId)
    op = register(owner.store, request, repo.id, login, accountId)
    const prior = await locate(owner.store, api, op)
    if (!repo.permissions.push) throw new DraftError('管理部的 GitHub 连接已失去该仓库的写权限。')
    const verifiedBases = new Set<string>()
    const pr = prior ?? await create(owner, api, op, verifiedBases)
    const base = await branches(api, request, verifiedBases)
    if (op.issuedBy && !op.receipt && base !== (op.createBaseSha ?? request.baseSha))
      throw new DraftError('目标与发送前核实的版本不一致，草稿结果待核实。')
    if (pr.state !== 'open' || !pr.draft || pr.head.ref !== request.head || pr.base.ref !== request.base
        || pr.head.sha !== request.candidateSha || pr.base.sha !== base)
      throw new DraftError('读回的 PR 状态、来源或目标与当前工单分支和提交不符。')
    await authorizeDraft(owner, request, 'inspect')
    const receipt = GithubDraftReceiptSchema.parse({ ...request, number: pr.number, url: pr.html_url, draft: true, observedBaseSha: pr.base.sha })
    const completed = { ...op, receipt }
    owner.store.atomic(() => {
      owner.store.set(operations(request.operationId), completed)
      settleDraftWrite(owner.store, request, completed.repositoryId, 'create', completed.issuedBy)
    })
    return receipt
  } catch (error) {
    const detail = error instanceof DraftError ? error.message : '管理部未能完成远端草稿交付核验。'
    throw new DraftError(detail + ' ' + evidence(op))
  }
}

export type HistoricalOwner = { store: Pick<Store, 'get'>; commands: Commands }

/** Reads objects of a draft already issued for this original order using the owner's verified GET-only connection. */
export async function withDeliveredDraftRead<T>(owner: HistoricalOwner, registration: GithubDraftHistoryRegistration,
  read: (receipt: GithubDraftReceipt, get: Api) => Promise<T>): Promise<T> {
  const { operationId, repository, head, base, candidateSha, baseSha } = registration
  const op = owner.store.get(operations(operationId))
  if (!op || op.step.kind === 'registered' || op.request.operationId !== operationId || !sameName(op.request.repository, repository) ||
      op.request.head !== head || op.request.base !== base || op.request.candidateSha !== candidateSha || op.request.baseSha !== baseSha)
    throw new DraftError('管理部没有该原工单和指定版本已发出的草稿 PR 记录。')
  let receipt: GithubDraftReceipt
  if (op.receipt) {
    receipt = GithubDraftReceiptSchema.parse(op.receipt)
    if (op.step.kind !== 'observed' || op.step.actual.number !== receipt.number || op.step.actual.url !== receipt.url ||
        receipt.operationId !== operationId || !sameName(receipt.repository, repository) || receipt.head !== head || receipt.base !== base ||
        receipt.candidateSha !== candidateSha || receipt.baseSha !== baseSha)
      throw new DraftError('管理部保留的草稿回执与原单、仓库或候选版本不符。')
  } else {
    const history = await observeIssuedDraft(owner, operationId), pull = history.pull
    if (history.state !== 'pull' || !pull?.draft || pull.state !== 'open' || pull.headSha !== candidateSha ||
        history.actualHeadSha !== candidateSha || history.actualBaseSha !== pull.baseSha)
      throw new DraftError('管理部尚无法核实原工单已交付指定版本的草稿 PR。')
    receipt = GithubDraftReceiptSchema.parse({ ...op.request, number: pull.number, url: pull.url, draft: true, observedBaseSha: pull.baseSha })
  }
  const get = await confirmHistoryConnection(owner.commands, op.request, op)
  const result = await read(receipt, get)
  await confirmHistoryConnection(owner.commands, op.request, op)
  return result
}
type PullRead = { actual?: Observation; conflict?: string; incomplete?: string }

function knownPull(op?: DraftOperation): Observation | undefined {
  return op?.step.kind === 'observed' ? op.step.actual : undefined
}

function historyResult(operationId: string, state: GithubDraftHistory['state'], message: string,
  refs?: Partial<DraftRefRead>, pr?: Observation, pullRead?: GithubDraftHistory['pullRead']): GithubDraftHistory {
  const view = pr && { number: pr.number, url: pr.url, state: pr.state, draft: pr.draft, headSha: pr.headSha, baseSha: pr.baseSha }
  return GithubDraftHistorySchema.parse({ operationId, state, message,
    ...(refs?.headSha !== undefined && { actualHeadSha: refs.headSha }), ...(refs?.baseSha !== undefined && { actualBaseSha: refs.baseSha }),
    ...(view && { pull: view, pullRead }) })
}

async function confirmHistoryConnection(commands: Commands, request: DraftBranchScope, identity: DraftIdentity) {
  if (await actualAccount(commands, request, identity.login) !== identity.accountId) throw new DraftError('管理部的 GitHub 连接账号已变化。')
  const connected = apiFor(commands, request, identity.login)
  const api: Api = (schema, path, label, ...flags) => {
    if (flags.some(flag => flag !== '--paginate' && flag !== '--slurp')) throw new DraftError('历史核实仅支持读取 GitHub 状态。')
    return connected(schema, path, label, '--method', 'GET', ...flags)
  }
  await origin(api, request, identity.repositoryId)
  return api
}

async function readIssuedPull(commands: Commands, original: DraftOperation): Promise<PullRead> {
  const api = await confirmHistoryConnection(commands, original.request, original)
  const op = { ...original }, result: PullRead = {}
  try {
    await findOwnedPull(api, op, async n => {
      const pr = await ownedPull(api, op, n)
      result.actual = observation(pr)
      // Only this lookup learns the independently observed repository/number; the active operation belongs to its writer.
      op.step = { kind: 'observed', actual: result.actual }
      return pr
    }, false)
  } catch (error) {
    if (error instanceof DraftOwnershipConflict) result.conflict = error.message
    else result.incomplete = error instanceof DraftError ? error.message : '管理部暂时无法重新核实远端 PR。'
  }
  await confirmHistoryConnection(commands, original.request, original)
  return result
}

function matchingActions(one: DraftPush, two: DraftOperation): boolean {
  const a = one.request, b = two.request
  return one.repositoryId === two.repositoryId && one.accountId === two.accountId && sameName(one.login, two.login) &&
    a.operationId === b.operationId && sameName(a.repository, b.repository) && a.head === b.head && a.base === b.base &&
    a.candidateSha === b.candidateSha && a.baseSha === b.baseSha
}

function priorPush(push?: DraftPush): string {
  if (!push) return ''
  if (push.step === 'observed') return '此前已从 GitHub 读回来源分支指向候选 ' + push.request.candidateSha + '。'
  if (push.step === 'conflict') return '管理部此前登记了来源分支更新冲突。'
  return '管理部已登记推送请求。'
}

function sourceConflict(request: RemoteDraftRequest, refs: Partial<DraftRefRead>, push?: DraftPush, pr?: Observation): string | undefined {
  if (push?.step === 'conflict') return '已登记的来源更新发生冲突。'
  if (pr && (pr.head !== request.head || pr.base !== request.base || pr.headSha !== request.candidateSha ||
      pr.state !== 'open' || !pr.draft)) return '读回的 PR 状态、分支或版本与本工单的草稿交付不符。'
  const pendingAtOriginal = push?.step === 'submitted' && refs.headSha === push.expectedHead && !pr
  if (refs.headSha !== undefined && refs.headSha !== request.candidateSha && !pendingAtOriginal) return '来源分支与本工单已登记的版本不符。'
  if (refs.baseSha === null) return '本工单的目标分支已不存在。'
  if (pr && refs.baseSha !== undefined && pr.baseSha !== refs.baseSha) return '读回的 PR 目标版本与当前目标分支不符。'
}

async function historyTargetConflict(commands: Commands, request: RemoteDraftRequest, identity: DraftIdentity, base: string) {
  const api = await confirmHistoryConnection(commands, request, identity)
  let conflict: string | undefined
  try { await confirmAdvance(api, request, base) } catch (error) {
    if (error instanceof DraftApiFailure) throw error
    conflict = error instanceof DraftError ? error.message : '无法核清新目标的交付范围。'
  }
  await confirmHistoryConnection(commands, request, identity)
  return conflict
}

/** Look up only writes already registered by this owner. No lease, mutable store or new remote action is needed. */
export async function observeIssuedDraft(owner: HistoricalOwner, operationId: string): Promise<GithubDraftHistory> {
  if (!GithubDraftHistorySchema.shape.operationId.safeParse(operationId).success) throw new DraftError('原工单的交付身份无效。')
  const savedPush = owner.store.get(draftPushes(operationId)), savedDraft = owner.store.get(operations(operationId))
  const push = savedPush?.step === 'prepared' ? undefined : savedPush
  const draft = savedDraft?.step.kind === 'registered' ? undefined : savedDraft
  const action = push ?? draft
  if (!action) return historyResult(operationId, 'unissued', '管理部没有为本工单发出分支推送或创建草稿的登记。')
  if (action.request.operationId !== operationId || push && draft && !matchingActions(push, draft))
    return historyResult(operationId, 'conflict', '管理部既有写入登记的工单、候选或连接身份不一致。')
  const request = action.request, scope = { repository: request.repository, head: request.head, base: request.base }
  const pullRead: Promise<PullRead> = draft ? readIssuedPull(owner.commands, draft) : Promise.resolve({})
  const [source, pulls] = await Promise.allSettled([readNamedRefs(owner.commands, scope, action), pullRead])
  const pair = source.status === 'fulfilled' ? source.value : undefined
  const headSha = pair?.head.status === 'fulfilled' ? pair.head.value : undefined
  const baseSha = pair?.base.status === 'fulfilled' ? pair.base.value : undefined
  const refs = { headSha, baseSha }
  const currentPull = pulls.status === 'fulfilled' ? pulls.value.actual : undefined
  const pr = currentPull ?? knownPull(draft)
  const result = (state: GithubDraftHistory['state'], detail: string) =>
    historyResult(operationId, state, detail, refs, pr, currentPull ? 'current' : 'cached')
  const parts = [request.repository + ' 的来源分支 ' + request.head + '，目标分支 ' + request.base +
    '。工单绑定候选 ' + request.candidateSha + '，目标基线 ' + request.baseSha + '。']
  if (push) parts.push('推送登记的来源原值为 ' + (push.expectedHead ?? '不存在') + '。' + priorPush(push))
  if (headSha !== undefined || baseSha !== undefined) {
    const sourceText = headSha === undefined ? '来源待核实' : '本次读回来源 ' + (headSha ?? '不存在')
    const targetText = baseSha === undefined ? '目标待核实' : (headSha === undefined ? '本次读回目标 ' : '目标 ') + (baseSha ?? '不存在')
    parts.push(sourceText + '，' + targetText + '。')
  }
  else if (push?.lastRead) parts.push('上次读回来源 ' + (push.lastRead.headSha ?? '不存在') + '，目标 ' + (push.lastRead.baseSha ?? '不存在') + '。')
  if (currentPull) parts.push('本次读回' + (currentPull.state === 'closed' ? '已关闭的' : currentPull.draft ? '草稿' : '正式') +
    ' PR #' + currentPull.number + ' ' + currentPull.url + '，来源 ' + currentPull.headSha + '，目标 ' + currentPull.baseSha + '。')
  else parts.push(evidence(draft))
  const conflict = (pulls.status === 'fulfilled' && pulls.value.conflict) || sourceConflict(request, refs, push, currentPull)
  const failed = new Set<string>()
  for (const read of [source, pulls, pair?.head, pair?.base]) if (read?.status === 'rejected')
    failed.add(read.reason instanceof DraftError ? read.reason.message : '管理部暂时无法重新核实远端状态。')
  if (pulls.status === 'fulfilled' && pulls.value.incomplete) failed.add(pulls.value.incomplete)
  parts.push(...failed)
  if (conflict) return result('conflict', parts.join('') + conflict)
  if (headSha === undefined || baseSha === undefined || failed.size) return result('unavailable', parts.join(''))
  if (baseSha !== null && baseSha !== request.baseSha && headSha === request.candidateSha &&
    draft?.receipt?.observedBaseSha !== baseSha) {
    try {
      const target = await historyTargetConflict(owner.commands, request, action, baseSha)
      if (target) return result('conflict', parts.join('') + target)
    } catch (error) { return result('unavailable', parts.join('') +
      (error instanceof DraftError ? error.message : '管理部无法重新核实目标分支的范围。')) }
  }
  const state = currentPull ? 'pull' : push && headSha === request.candidateSha ? 'pushed' : 'pending'
  return result(state, parts.join(''))
}

/** A successor may attest only the original owner's live, uniquely marked draft, never a cached observation or an advanced base. */
export async function verifyPriorDraft(owner: HistoricalOwner, registration: GithubDraftHistoryRegistration): Promise<GithubDraftReceipt> {
  const op = owner.store.get(operations(registration.operationId)), { repository, head, base, candidateSha, baseSha } = registration
  if (!op || op.step.kind === 'registered' || op.request.operationId !== registration.operationId ||
      !sameName(op.request.repository, repository) || op.request.head !== head || op.request.base !== base ||
      op.request.candidateSha !== candidateSha || op.request.baseSha !== baseSha)
    throw new DraftError('前序工单没有相符的草稿发送记录。')
  const api = await confirmHistoryConnection(owner.commands, op.request, op)
  const pr = await findOwnedPull(api, op, n => ownedPull(api, op, n), false)
  if (!pr || pr.state !== 'open' || !pr.draft || pr.user?.id !== op.accountId ||
      !pr.body?.split(/\r?\n/).includes(op.marker) || pr.head.ref !== head || pr.base.ref !== base ||
      pr.head.sha !== candidateSha || pr.base.sha !== baseSha || op.receipt && op.receipt.number !== pr.number)
    throw new DraftError('前序工单的草稿标记、连接身份、分支、版本或状态无法核实。')
  const { observation } = await readDraftBranches(owner.commands, { repository, head, base }, op)
  if (observation.headSha !== candidateSha || observation.baseSha !== baseSha) throw new DraftError('前序工单的分支已变化，需重新验证。')
  return GithubDraftReceiptSchema.parse({ ...op.request, number: pr.number, url: pr.html_url, draft: true, observedBaseSha: baseSha })
}

export function draftWritePending(store: Store, operationId: string, token?: string): boolean {
  const action = store.get(operations(operationId)) ?? store.get(draftPushes(operationId))
  if (!action) return false
  const pending = store.get(pendingWrites(action.repositoryId, action.request.head))
  return pending?.operationId === operationId && (token === undefined || pending.token === token)
}

/** Settle only the original V2 owner's pending write. No ticket transition, new grant or external write is permitted. */
export async function reconcileIssuedDraft(owner: Pick<RemoteDraftOwner, 'store' | 'commands'>,
  record: GithubDraftHistoryRegistration): Promise<GithubDraftHistory> {
  const { operationId, ownerInstanceId, repository, head, base, candidateSha, baseSha } = record
  const { store } = owner
  return withDraftBranch(record, async () => {
    const operation = store.get(operations(operationId)), push = store.get(draftPushes(operationId))
    const action = operation ?? push
    if (action && (action.request.operationId !== operationId || !sameName(action.request.repository, repository) ||
        action.request.head !== head || action.request.base !== base ||
        action.request.candidateSha !== candidateSha || action.request.baseSha !== baseSha))
      throw new DraftError('原始登记与待核实的操作不一致。')
    const history = await observeIssuedDraft(owner, operationId)
    if (!action || !operation?.issuedBy && !push?.issuedBy) return history
    const result = (): GithubDraftHistory => ({ ...history,
      reconciliation: draftWritePending(store, operationId) ? 'pending' : 'settled' })
    if (history.actualHeadSha !== candidateSha) return result()
    const key = pendingWrites(action.repositoryId, head)
    store.atomic(() => {
      const pending = store.get(key)
      if (!pending || pending.ownerInstanceId !== ownerInstanceId || pending.operationId !== operationId ||
          store.get(remoteCandidates(action.repositoryId, head, candidateSha)) !== operationId) return
      const reconciledAt = new Date().toISOString()
      // A forward target is valid only if verified and persisted before the write.
      const checkedBase = (pending.phase === 'push' ? push?.pushBaseSha : operation?.createBaseSha) ?? baseSha
      if (history.actualBaseSha !== checkedBase) return
      if (pending.phase === 'push') {
        if (history.state !== 'pushed' || push?.step !== 'submitted' || push.issuedBy !== pending.token ||
            JSON.stringify(store.get(draftPushes(operationId))) !== JSON.stringify(push)) return
        store.set(draftPushes(operationId), { ...push, reconciledAt, step: 'observed', lastRead: { headSha: candidateSha, baseSha: checkedBase } })
      } else {
        const pr = history.pull
        if (history.state !== 'pull' || history.pullRead !== 'current' || !pr?.draft || pr.state !== 'open' ||
            pr.headSha !== candidateSha || pr.baseSha !== checkedBase || operation?.issuedBy !== pending.token ||
            operation.receipt || operation.step.kind === 'registered' ||
            JSON.stringify(store.get(operations(operationId))) !== JSON.stringify(operation)) return
        const receipt = GithubDraftReceiptSchema.parse({ ...operation.request, number: pr.number, url: pr.url, draft: true, observedBaseSha: checkedBase })
        store.set(operations(operationId), { ...operation, reconciledAt, receipt, step: { kind: 'observed', actual: { ...pr, head, base } } })
      }
      settleDraftWrite(store, action.request, action.repositoryId, pending.phase, pending.token)
    })
    return result()
  })
}
