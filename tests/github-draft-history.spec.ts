import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { deliverRemoteDraft, draftPushes, inspectDraftBranches, observeIssuedDraft, type DraftPush } from '../src/process-runtime/github-draft-owner.ts'
import { testDeployment } from './fixtures/deployment.ts'

const op = '1'.repeat(64), C = 'a'.repeat(40), B = 'b'.repeat(40), H = '0'.repeat(40), other = 'c'.repeat(40)
const request = { operationId: op, repository: 'acme/widgets', head: 'history/source', base: 'main', candidateSha: C, baseSha: B }
const login = 'agent-bot'
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'draft-history-')), database = join(root, 'core.sqlite')
  let store = new Store(database)
  onTestFinished(() => { store.close(); rmSync(root, { force: true, recursive: true }) })
  const deployment = testDeployment({ stateDir: root }), commands = new Commands(() => deployment, {}, new AbortController().signal)
  const repo = { id: 701, full_name: request.repository, html_url: 'https://github.com/acme/widgets', permissions: { push: true } }
  const account = { login, id: 7 }, refs = new Map([[request.head, C], [request.base, B]])
  const branchErrors = new Map<string, number>()
  const effects = { posts: 0, closed: false, losePost: false, hiddenRefs: false, compareOffline: false, beforeList() {}, beforeBranch(_name: string) {} }
  function pull(number: number, body: string) {
    return { number, body, user: { ...account }, html_url: repo.html_url + '/pull/' + number, state: 'open', draft: true,
      head: { repo: { ...repo }, ref: request.head, sha: C }, base: { repo: { ...repo }, ref: request.base, sha: B } }
  }
  const pulls: ReturnType<typeof pull>[] = []
  const run = vi.spyOn(commands, 'run').mockImplementation(async (_program, args) => {
    if (effects.closed) throw new Error('private credential diagnostics')
    expect(args[0]).toBe('api')
    const route = args[1]!, prefix = 'repos/' + request.repository
    if (route === 'user') return JSON.stringify(account)
    if (route === prefix) return JSON.stringify(repo)
    const path = route.slice(prefix.length + 1)
    if (path.startsWith('branches/')) {
      if (effects.hiddenRefs) throw new CliError('private scope diagnostic', 403)
      const name = decodeURIComponent(path.slice(9)), sha = refs.get(name)
      effects.beforeBranch(name)
      if (branchErrors.has(name)) throw new CliError('private provider diagnostic', branchErrors.get(name))
      if (!sha) throw new CliError('unavailable private data', 404)
      return JSON.stringify({ name, commit: { sha } })
    }
    if (path.startsWith('compare/')) {
      if (effects.compareOffline) throw new CliError('private provider output', 502)
      const pair = path.slice('compare/'.length).split('?')[0]!
      if (pair === B + '...' + C || pair === B + '...' + other)
        return JSON.stringify({ base_commit: { sha: B }, merge_base_commit: { sha: B }, ahead_by: 1, behind_by: 0, status: 'ahead' })
      if (pair === other + '...' + C) return JSON.stringify({
        base_commit: { sha: other }, merge_base_commit: { sha: B }, ahead_by: 1, behind_by: 1, status: 'diverged',
      })
    }
    if (path === 'pulls' && args.includes('POST')) {
      effects.posts++
      const created = pull(17, args.find(arg => arg.startsWith('body='))!.slice(5))
      pulls.push(created)
      if (effects.losePost) { effects.closed = true; throw new Error('private credential diagnostics') }
      return JSON.stringify(created)
    }
    if (path.startsWith('pulls?')) { effects.beforeList(); return JSON.stringify([pulls]) }
    if (path.startsWith('pulls/')) return JSON.stringify(pulls.find(pr => pr.number === Number(path.slice(6))))
    throw new Error('Unexpected API request')
  })
  const owner = () => ({ commands, store, authorize: async () => {} })
  const history = () => observeIssuedDraft({ commands, store }, op)
  function pushRecord(step: DraftPush['step'], expectedHead: string | null = H) {
    const record: DraftPush = { request, repositoryId: 701, login, accountId: 7, step, expectedHead,
      pack: { bytes: 72, sha256: op }, commitsDigest: op, objectsDigest: op,
      ...(step === 'observed' && { lastRead: { headSha: C, baseSha: B } }) }
    store.set(draftPushes(op), record)
    return record
  }
  return { owner, history, pushRecord, run, refs, pulls, effects, account, repo, pull, branchErrors,
    restart() { store.close(); store = new Store(database) } }
}

it('does not contact GitHub for an unknown operation or a prepared but unissued push', async () => {
  const f = fixture()
  expect(await f.history()).toMatchObject({ operationId: op, state: 'unissued' })
  f.pushRecord('prepared')
  expect(await f.history()).toMatchObject({ operationId: op, state: 'unissued' })
  expect(f.run).not.toHaveBeenCalled()
})

it('uses only GETs to recover an attributed PR after response loss and restart', async () => {
  const f = fixture()
  f.effects.losePost = true
  await expect(deliverRemoteDraft(f.owner(), request)).rejects.toThrow()
  f.restart()
  f.effects.closed = false
  f.run.mockClear()
  const put = vi.spyOn(f.owner().store, 'set'), observation = await f.history()
  expect(observation).toMatchObject({ operationId: op, state: 'pull', actualHeadSha: C, actualBaseSha: B,
    pull: { number: 17, url: 'https://github.com/acme/widgets/pull/17', state: 'open', draft: true, headSha: C, baseSha: B } })
  expect(observation.message).toContain('https://github.com/acme/widgets/pull/17')
  expect(f.run.mock.calls.flatMap(([, args]) => args)).not.toContain('POST')
  expect(f.effects.posts).toBe(1)
  expect(put).not.toHaveBeenCalled()
})

it.each([
  ['submitted', H, H, 'pending'], ['submitted', null, null, 'pending'], ['submitted', null, C, 'pushed'],
  ['submitted', H, other, 'conflict'], ['observed', H, H, 'conflict'], ['conflict', H, C, 'conflict'],
] as const)('observes a %s push with expected %s and actual %s as %s, including lost write permission', async (step, expectedHead, actual, state) => {
  const f = fixture(), stored = f.pushRecord(step, expectedHead)
  if (actual) f.refs.set(request.head, actual)
  else f.refs.delete(request.head)
  f.repo.permissions.push = false
  f.restart()
  const observed = await f.history()
  expect(observed).toMatchObject({ state, actualHeadSha: actual, actualBaseSha: B })
  expect(observed.message).toContain(expectedHead ?? '不存在')
  expect(f.owner().store.get(draftPushes(op))).toEqual(stored)
  expect(f.effects.posts).toBe(0)
})

it.each(['offline', 'new account', 'new repository'] as const)('preserves the last independent PR receipt when its connection cannot be reused (%s)', async change => {
  const f = fixture()
  const receipt = await deliverRemoteDraft(f.owner(), request)
  f.restart()
  if (change === 'offline') f.effects.closed = true
  else if (change === 'new account') f.account.id++
  else f.repo.id++
  const result = await f.history()
  expect(result.state).toBe('unavailable')
  expect(result).toHaveProperty('pullRead', 'cached')
  expect(result.pull).toMatchObject({ url: receipt.url, number: 17, headSha: C, baseSha: B })
  expect(result.message).toContain('最近一次从 GitHub 读回')
  expect(result.message).not.toContain('private')
  expect(result).not.toHaveProperty('actualHeadSha')
  expect(f.effects.posts).toBe(1)
})

it.each(['foreign body', 'copied marker', 'connection changed during lookup'] as const)('requires a unique PR belonging to the original account and repository (%s)', async change => {
  const f = fixture()
  f.effects.losePost = true
  await expect(deliverRemoteDraft(f.owner(), request)).rejects.toThrow()
  f.effects.closed = false
  if (change === 'foreign body') f.pulls[0]!.body = 'a different order'
  else if (change === 'copied marker') f.pulls.push(f.pull(18, f.pulls[0]!.body))
  else f.effects.beforeList = () => { f.repo.id++ }
  const result = await f.history()
  expect(result.state).toBe(change === 'connection changed during lookup' ? 'unavailable' : 'conflict')
  expect(result.pull).toBeUndefined()
  expect(f.effects.posts).toBe(1)
})

it.each(['closed', 'formal', 'source moved', 'target missing'] as const)('reports both the original PR and a changed remote state (%s)', async change => {
  const f = fixture()
  await deliverRemoteDraft(f.owner(), request)
  const pr = f.pulls[0]!
  pr.body = 'the operator edited the description'
  if (change === 'closed') pr.state = 'closed'
  if (change === 'formal') pr.draft = false
  if (change === 'source moved') f.refs.set(request.head, other)
  if (change === 'target missing') f.refs.delete(request.base)
  const result = await f.history()
  expect(result).toMatchObject({ state: 'conflict', pull: { number: 17, state: pr.state, draft: pr.draft },
    actualHeadSha: f.refs.get(request.head) ?? null, actualBaseSha: f.refs.get(request.base) ?? null })
  expect(f.effects.posts).toBe(1)
})

it('independently confirms an issued PR while the original account is unable to read refs', async () => {
  const f = fixture()
  f.effects.losePost = true
  await expect(deliverRemoteDraft(f.owner(), request)).rejects.toThrow()
  f.effects.closed = false
  f.effects.hiddenRefs = true
  const result = await f.history()
  expect(result).toMatchObject({ state: 'unavailable', pull: { number: 17, headSha: C, baseSha: B } })
  expect(result).toHaveProperty('pullRead', 'current')
  expect(result.message).toContain('本次读回草稿')
  expect(result).not.toHaveProperty('actualHeadSha')
  expect(f.effects.posts).toBe(1)
})

it.each([
  ['head', true, 'unavailable'], ['head', false, 'conflict'],
  ['base', true, 'unavailable'], ['base', false, 'unavailable'],
] as const)('retains the independently read sibling when %s returns 503 (sibling exists %s)', async (failing, exists, expectedState) => {
  const f = fixture(), failed = failing === 'head' ? request.head : request.base, sibling = failing === 'head' ? request.base : request.head
  f.pushRecord('submitted', null)
  f.branchErrors.set(failed, 503)
  if (!exists) f.refs.delete(sibling)
  const result = await f.history()
  expect(result.state).toBe(expectedState)
  expect(result).not.toHaveProperty(failing === 'head' ? 'actualHeadSha' : 'actualBaseSha')
  expect(result).toHaveProperty(failing === 'head' ? 'actualBaseSha' : 'actualHeadSha', exists ? f.refs.get(sibling) : null)
  expect(result.message).toContain(failing === 'head' ? '来源待核实' : '目标待核实')
  expect(result.message).toContain('HTTP 503')
  expect(result.message).not.toContain('private')
  expect(f.effects.posts).toBe(0)
})

it.each(['repository', 'account'] as const)('withholds a partial read if the original %s changes before verification', async identity => {
  const f = fixture()
  f.pushRecord('submitted', null)
  f.branchErrors.set(request.base, 503)
  f.effects.beforeBranch = name => {
    if (name !== request.base) return
    if (identity === 'repository') f.repo.id++
    else f.account.id++
  }
  const result = await f.history()
  expect(result.state).toBe('unavailable')
  expect(result).not.toHaveProperty('actualHeadSha')
  expect(result).not.toHaveProperty('actualBaseSha')
  expect(f.effects.posts).toBe(0)
})

it.each(['head', 'base'] as const)('requires a complete read before ordinary delivery when %s is unavailable', async failing => {
  const f = fixture()
  f.branchErrors.set(request[failing], 503)
  await expect(inspectDraftBranches(f.owner().commands, { repository: request.repository, head: request.head, base: request.base })).rejects.toThrow('HTTP 503')
  expect(f.effects.posts).toBe(0)
})

it('checks the advanced target against the bound baseline while reading an issued PR', async () => {
  const f = fixture()
  await deliverRemoteDraft(f.owner(), request)
  f.refs.set(request.base, other)
  f.pulls[0]!.base.sha = other
  const result = await f.history()
  expect(result).toMatchObject({ state: 'pull', actualBaseSha: other, pull: { number: 17, baseSha: other } })
  expect(result.message).toContain(B)
  expect(result.message).toContain(other)
  expect(f.effects.posts).toBe(1)
})

it('distinguishes an unavailable target comparison from an independently verified PR', async () => {
  const f = fixture()
  await deliverRemoteDraft(f.owner(), request)
  f.refs.set(request.base, other)
  f.pulls[0]!.base.sha = other
  f.effects.compareOffline = true
  const result = await f.history()
  expect(result).toMatchObject({ state: 'unavailable', actualHeadSha: C, actualBaseSha: other, pull: { number: 17 } })
  expect(result.message).toContain('HTTP 502')
  expect(result.message).not.toContain('private')
})

it('refuses inconsistent durable registrations before contacting either repository', async () => {
  const f = fixture()
  await deliverRemoteDraft(f.owner(), request)
  const push = f.pushRecord('observed')
  f.owner().store.set(draftPushes(op), { ...push, request: { ...request, repository: 'other/project' } })
  f.run.mockClear()
  expect(await f.history()).toMatchObject({ state: 'conflict' })
  expect(f.run).not.toHaveBeenCalled()
})

it('only a fresh GET for the submitted push owner, candidate and exact target can release the pending branch', async () => {
  const { beginDraftWrite, claimDraftCandidate, reconcileIssuedDraft } = await import('../src/process-runtime/github-draft-owner.ts')
  const f = fixture(), owner = f.owner(), delivery = { token: 'be47872d-acd6-43d3-878d-592cf9d86cdd', ownerInstanceId: 'management', check() {} }
  const registration = { ...request, ownerInstanceId: delivery.ownerInstanceId, ticketId: 'owner-ticket', workRef: 'JW-123' }
  const check = () => reconcileIssuedDraft(f.owner(), registration)
  const pending = () => f.owner().store.get(draftPushes(op))!
  const prepared = f.pushRecord('prepared')
  owner.store.atomic(() => {
    beginDraftWrite({ ...owner, delivery }, request, prepared.repositoryId, 'push')
    claimDraftCandidate(owner.store, request, prepared.repositoryId)
    owner.store.set(draftPushes(op), { ...prepared, step: 'submitted', issuedBy: delivery.token })
  })
  f.restart()
  f.refs.set(request.head, H)
  await expect(check()).resolves.toMatchObject({ state: 'pending' })
  f.refs.set(request.head, C)
  f.refs.set(request.base, other)
  await check()
  expect(pending().step).toBe('submitted')
  f.refs.set(request.base, B)
  f.account.id++
  await expect(check()).resolves.toMatchObject({ state: 'unavailable' })
  expect(pending().step).toBe('submitted')
  f.account.id--
  f.repo.permissions.push = false
  await expect(check()).resolves.toMatchObject({ state: 'pushed' })
  f.restart()
  expect(pending()).toMatchObject({ step: 'observed', reconciledAt: expect.any(String), lastRead: { headSha: C, baseSha: B } })
  expect(() => beginDraftWrite(f.owner(), request, prepared.repositoryId, 'create')).not.toThrow()
  expect(f.run.mock.calls.flatMap(([, args]) => args)).not.toContain('POST')
})

it('reports a verified fast-forward separately from settlement of a lost V2 creation', async () => {
  const { reconcileIssuedDraft } = await import('../src/process-runtime/github-draft-owner.ts')
  const f = fixture(), delivery = { token: 'be47872d-acd6-43d3-878d-592cf9d86cdd', ownerInstanceId: 'management', check() {} }
  const record = { ...request, ownerInstanceId: delivery.ownerInstanceId, ticketId: 't1', workRef: 'JW-1' }
  f.effects.losePost = true
  await expect(deliverRemoteDraft({ ...f.owner(), delivery }, request)).rejects.toThrow()
  f.restart(); f.effects.closed = false
  f.refs.set(request.base, other); f.pulls[0]!.base.sha = other
  await expect(reconcileIssuedDraft(f.owner(), record)).resolves.toMatchObject({ state: 'pull', reconciliation: 'pending' })
  f.refs.set(request.base, B); f.pulls[0]!.base.sha = B
  await expect(reconcileIssuedDraft(f.owner(), record)).resolves.toMatchObject({ state: 'pull', reconciliation: 'settled' })
  expect(f.effects.posts).toBe(1)
})
