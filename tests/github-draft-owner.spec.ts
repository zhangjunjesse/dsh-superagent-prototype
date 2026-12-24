import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { deliverRemoteDraft, inspectDraftBranches, type RemoteDraftOwner } from '../src/process-runtime/github-draft-owner.ts'
import { testDeployment } from './fixtures/deployment.ts'

const candidate = {
  operationId: 'group-order-41', repository: 'acme/widgets', head: 'feature/order-41', base: 'main',
  candidateSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
}
const repository = { id: 701, full_name: 'acme/widgets', html_url: 'https://github.com/acme/widgets', permissions: { push: true } }
const authenticated = { login: 'agent-bot' }
function pull(number: number, body: string) {
  return { number, body, html_url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', draft: true, user: authenticated,
    head: { ref: candidate.head, sha: candidate.candidateSha, repo: repository },
    base: { ref: candidate.base, sha: candidate.baseSha, repo: repository } }
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'github-draft-owner-'))
  const database = join(directory, 'core.sqlite')
  let store = new Store(database)
  onTestFinished(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const deployment = testDeployment()
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const pulls: ReturnType<typeof pull>[] = []
  const branches = new Map([[candidate.head, candidate.candidateSha], [candidate.base, candidate.baseSha]])
  const origin = { ...repository, permissions: { push: true } }
  const identity = { ...authenticated, id: 7 }
  const branchErrors = new Map<string, number>()
  const network = { offline: false, loseNextCreation: false, failBeforePosting: false, afterList() {}, afterPost(_pr: ReturnType<typeof pull>) {} }
  const comparisons = new Map<string, unknown>()
  const objects = new Map<string, unknown>()
  const run = vi.spyOn(commands, 'run').mockImplementation(async (program, args) => {
    if (network.offline) throw new Error('CLI connection diagnostic with a private token')
    if (program !== deployment.github.cli || args[0] !== 'api') throw new Error('Unexpected external operation')
    const [route, query] = (args[1] ?? '').split('?')
    const endpoint = route?.slice('repos/acme/widgets/'.length)
    if (route === 'user') return JSON.stringify(identity)
    if (route === 'repos/acme/widgets') return JSON.stringify(origin)
    if (!route?.startsWith('repos/acme/widgets/')) throw new Error('Unexpected repository')
    if (endpoint?.startsWith('compare/')) return JSON.stringify(comparisons.get(endpoint.slice('compare/'.length)))
    if (endpoint?.startsWith('git/')) return JSON.stringify(objects.get(endpoint))
    if (endpoint?.startsWith('branches/')) {
      const name = decodeURIComponent(endpoint.slice('branches/'.length)), sha = branches.get(name)
      if (branchErrors.has(name)) throw new CliError('private token from CLI diagnostics', branchErrors.get(name))
      if (!sha) throw new CliError('Branch missing', 404)
      return JSON.stringify({ name, commit: { sha } })
    }
    if (endpoint === 'pulls' && args.includes('POST')) {
      if (network.failBeforePosting) { network.failBeforePosting = false; throw new Error('Connection closed before reaching GitHub') }
      const field = (name: string) => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1)
      expect([field('head'), field('base'), field('draft')]).toEqual([candidate.head, candidate.base, 'true'])
      const opened = pull(17 + pulls.length, field('body') ?? '')
      opened.head.sha = branches.get(candidate.head)!
      opened.base.sha = branches.get(candidate.base)!
      pulls.push(opened)
      network.afterPost(opened)
      if (network.loseNextCreation) {
        network.offline = true
        network.loseNextCreation = false
        throw new Error('CLI connection diagnostic with a private token')
      }
      return JSON.stringify(opened)
    }
    if (endpoint === 'pulls' && query) {
      expect(new URLSearchParams(query).get('head')).toBe('acme:feature/order-41')
      network.afterList()
      return JSON.stringify(args.includes('--slurp') ? [pulls] : pulls)
    }
    if (endpoint?.startsWith('pulls/')) return JSON.stringify(pulls.find(pr => pr.number === Number(endpoint.slice(6))))
    throw new Error('Unexpected GitHub endpoint')
  })
  const authorize = vi.fn<RemoteDraftOwner['authorize']>(async () => {})
  return { get host() { return { store, commands, authorize } }, authorize, run, pulls, branches, deployment, network, comparisons, objects, origin, identity, branchErrors,
    restart() { store.close(); store = new Store(database) } }
}

it('delivers the authorized remote candidate through the owner account and reads back its draft receipt', async () => {
  const f = fixture()
  await expect(deliverRemoteDraft(f.host, candidate)).resolves.toEqual({
    ...candidate, number: 17, url: 'https://github.com/acme/widgets/pull/17', draft: true, observedBaseSha: candidate.baseSha,
  })
  expect(f.pulls).toHaveLength(1)
  expect(Object.fromEntries(f.branches)).toEqual({ 'feature/order-41': candidate.candidateSha, main: candidate.baseSha })
})

function comparison(from: string, common: string, ahead: number, behind: number) {
  return { base_commit: { sha: from }, merge_base_commit: { sha: common }, ahead_by: ahead, behind_by: behind,
    status: ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : 'identical' }
}

it('keeps the bound baseline and delivers against a forward target whose candidate history and tree diff are unchanged', async () => {
  const f = fixture(), advanced = 'c'.repeat(40)
  f.branches.set(candidate.base, advanced)
  f.comparisons.set(candidate.baseSha + '...' + advanced, comparison(candidate.baseSha, candidate.baseSha, 1, 0))
  f.comparisons.set(candidate.baseSha + '...' + candidate.candidateSha, comparison(candidate.baseSha, candidate.baseSha, 2, 0))
  f.comparisons.set(advanced + '...' + candidate.candidateSha, comparison(advanced, candidate.baseSha, 2, 1))
  await expect(deliverRemoteDraft(f.host, candidate)).resolves.toMatchObject({ number: 17, baseSha: candidate.baseSha, observedBaseSha: advanced })
})

it.each([false, true])('checks the remaining file changes when the target has integrated part of the candidate (unexpected preimage: %s)', async changed => {
  const f = fixture(), advanced = 'c'.repeat(40), integrated = 'd'.repeat(40)
  const id = (n: number) => n.toString(16).padStart(40, '0')
  f.branches.set(candidate.base, advanced)
  f.comparisons.set(candidate.baseSha + '...' + advanced, comparison(candidate.baseSha, candidate.baseSha, 2, 0))
  f.comparisons.set(candidate.baseSha + '...' + candidate.candidateSha, comparison(candidate.baseSha, candidate.baseSha, 3, 0))
  f.comparisons.set(advanced + '...' + candidate.candidateSha, comparison(advanced, integrated, 2, 1))
  f.comparisons.set(candidate.baseSha + '...' + integrated, comparison(candidate.baseSha, candidate.baseSha, 1, 0))
  for (const [commit, tree] of [[candidate.baseSha, id(10)], [integrated, id(20)], [candidate.candidateSha, id(30)]]) {
    f.objects.set('git/commits/' + commit, { sha: commit, tree: { sha: tree } })
  }
  function putTree(serial: number, entries: [string, 'tree' | 'blob', number][]) {
    f.objects.set('git/trees/' + id(serial), { sha: id(serial), truncated: false, tree: entries.map(([path, type, object]) => ({
      path, type, mode: type === 'tree' ? '040000' : '100644', sha: id(object),
    })) })
  }
  putTree(10, [['src', 'tree', 11]])
  putTree(20, [['src', 'tree', 21]])
  putTree(30, [['src', 'tree', 31]])
  putTree(11, [['landed', 'blob', 1], ['remaining', 'blob', 2]])
  putTree(21, [['landed', 'blob', 3], ['remaining', 'blob', changed ? 7 : 2]])
  putTree(31, [['landed', 'blob', 3], ['remaining', 'blob', 4]])
  const delivery = deliverRemoteDraft(f.host, candidate)
  if (changed) {
    await expect(delivery).rejects.toThrow(/无法核清/)
    expect(f.pulls).toHaveLength(0)
  } else await expect(delivery).resolves.toMatchObject({ number: 17, baseSha: candidate.baseSha, observedBaseSha: advanced })
})

it('recovers the same draft after losing the creation response and reopening the owner database', async () => {
  const f = fixture()
  f.network.loseNextCreation = true
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow()
  f.restart()
  f.network.offline = false
  const receipt = await deliverRemoteDraft(f.host, candidate)
  expect([receipt.number, f.pulls.length]).toEqual([17, 1])
})

it('delivers one draft when two requests arrive together, and refuses a separate order for the same branch', async () => {
  const f = fixture()
  const receipts = await Promise.all([deliverRemoteDraft(f.host, candidate), deliverRemoteDraft(f.host, { ...candidate })])
  expect(receipts.map(receipt => receipt.number)).toEqual([17, 17])
  await expect(deliverRemoteDraft(f.host, { ...candidate, operationId: 'separate-order' })).rejects.toThrow(/其他工单/)
  expect(f.pulls).toHaveLength(1)
})

it('reports a lost response without CLI diagnostics, then reconciles the issued request after revocation without another write', async () => {
  const f = fixture()
  f.network.loseNextCreation = true
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/已发出.*结果.*待核实/)
  f.restart()
  f.network.offline = false
  f.authorize.mockRejectedValue(new Error('原工单已取消。'))
  const result = await deliverRemoteDraft(f.host, candidate).catch((error: Error) => error.message)
  expect(result).toContain('原工单已取消')
  expect(result).toContain('https://github.com/acme/widgets/pull/17')
  expect(result).not.toContain('private token')
  expect(f.pulls).toHaveLength(1)
})

it.each(['id', 'permission'] as const)('checks GitHub repository identity and access again at the write boundary (%s)', async change => {
  const f = fixture()
  f.network.afterList = () => {
    if (change === 'id') f.origin.id = 813
    else f.origin.permissions.push = false
  }
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/仓库/)
  expect(f.pulls).toHaveLength(0)
})

it('blocks creating a draft when the configured CLI changes account while the cached deployment still names the original login', async () => {
  const f = fixture()
  f.network.afterList = () => { f.identity.id = 208; f.identity.login = 'replacement-bot' }
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/账号/)
  expect(f.pulls).toHaveLength(0)
})

it('keeps an authorized remote candidate with its original order when the write never reaches GitHub', async () => {
  const f = fixture()
  f.network.failBeforePosting = true
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/已发出/)
  expect(f.pulls).toHaveLength(0)
  f.restart()
  await expect(deliverRemoteDraft(f.host, { ...candidate, operationId: 'different-order-before-first-pr' })).rejects.toThrow(/其他工单/)
  expect(f.pulls).toHaveLength(0)
  await expect(deliverRemoteDraft(f.host, candidate)).resolves.toMatchObject({ number: 17 })
})

it('lets the development ticket discover both commits through the owner, distinguishing a missing source from missing access or target', async () => {
  const f = fixture(), scope = { repository: candidate.repository, head: candidate.head, base: candidate.base }
  const inspect = () => inspectDraftBranches(f.host.commands, scope)
  await expect(inspect()).resolves.toEqual({ ...scope, headSha: candidate.candidateSha, baseSha: candidate.baseSha })
  f.branches.delete(candidate.head)
  await expect(inspect()).resolves.toEqual({ ...scope, headSha: null, baseSha: candidate.baseSha })
  f.branchErrors.set(candidate.head, 403)
  await expect(inspect()).rejects.toThrow(/来源.*403/)
  f.branchErrors.delete(candidate.head)
  f.branches.delete(candidate.base)
  await expect(inspect()).rejects.toThrow(/目标.*404/)
  expect(f.pulls).toHaveLength(0)
})

it('keeps a denied write from reserving the remote candidate', async () => {
  const f = fixture()
  f.authorize.mockImplementation((_request, phase) => { if (phase === 'create') throw new Error('原工单的写入授权已撤回。') })
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/已撤回/)
  expect(f.pulls).toHaveLength(0)
  f.authorize.mockImplementation(() => {})
  await expect(deliverRemoteDraft(f.host, { ...candidate, operationId: 'authorized-order' })).resolves.toMatchObject({ number: 17 })
})

it('holds the first authenticated remote version on the original order across a restart and an outside push', async () => {
  const f = fixture(), scope = { repository: candidate.repository, head: candidate.head, base: candidate.base }
  const inspect = () => inspectDraftBranches(f.host.commands, scope, { store: f.host.store, operationId: candidate.operationId,
    authorize: async () => {} })
  expect((await inspect()).headSha).toBe(candidate.candidateSha)
  f.restart()
  const other = 'e'.repeat(40)
  f.branches.set(candidate.head, other)
  await expect(inspect()).rejects.toThrow(/来源.*变化/)
  await expect(deliverRemoteDraft(f.host, { ...candidate, candidateSha: other })).rejects.toThrow(/已绑定|已登记/)
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/来源分支.*实际/)
  expect(f.pulls).toHaveLength(0)
})

it.each(['foreign repository', 'unexpected link', 'formal PR', 'different candidate'] as const)('requires an independent, matching readback after creating a PR (%s)', async change => {
  const f = fixture()
  f.network.afterPost = pr => {
    if (change === 'foreign repository') pr.head.repo = { ...pr.head.repo, id: 440 }
    if (change === 'unexpected link') pr.html_url = 'https://example.invalid/untrusted'
    if (change === 'formal PR') pr.draft = false
    if (change === 'different candidate') pr.head.sha = 'e'.repeat(40)
  }
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/读回的 PR/)
  expect(f.pulls).toHaveLength(1)
})

it('reports the created PR and both target versions if a target rewrite during creation cannot be attributed', async () => {
  const f = fixture(), updated = 'c'.repeat(40)
  f.network.afterPost = pr => { f.branches.set(candidate.base, updated); pr.base.sha = updated }
  f.comparisons.set(candidate.baseSha + '...' + updated, comparison(candidate.baseSha, 'd'.repeat(40), 2, 1))
  const error = await deliverRemoteDraft(f.host, candidate).catch((failure: Error) => failure.message)
  expect(error).toContain(candidate.baseSha)
  expect(error).toContain(updated)
  expect(error).toContain('https://github.com/acme/widgets/pull/17')
  expect(f.pulls).toHaveLength(1)
})

const v2 = (f: ReturnType<typeof fixture>) => ({ ...f.host, delivery: {
  token: '2a28bbce-f464-4982-a9ce-abb70b4b89d1',
  ownerInstanceId: 'management',
  check() {},
} })

it('V2 does not repeat a possible POST on an empty search, a mixed-version retry, or a replacement candidate', async () => {
  const f = fixture()
  f.network.failBeforePosting = true
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/已发出/)
  f.restart()
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/待核实/)
  await expect(deliverRemoteDraft(f.host, candidate)).rejects.toThrow(/待核实/)
  const other = { ...candidate, candidateSha: 'c'.repeat(40), operationId: 'another-order' }
  f.branches.set(other.head, other.candidateSha)
  await expect(deliverRemoteDraft(f.host, other)).rejects.toThrow(/待核实/)
  expect(f.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(1)
  expect(f.pulls).toHaveLength(0)
})

it('V2 recovers one delayed POST by original marker and current identity after restart', async () => {
  const f = fixture()
  f.network.loseNextCreation = true
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/已发出/)
  const submitted = f.pulls.pop()!
  f.restart()
  f.network.offline = false
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/待核实/)
  f.pulls.push(submitted)
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/原作者身份/)
  submitted.user = { ...f.identity }
  await expect(deliverRemoteDraft(v2(f), candidate)).resolves.toMatchObject({ number: 17 })
  expect(f.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(1)
})

it('V2 can recover against the exact advanced target already verified before POST', async () => {
  const f = fixture(), advanced = 'c'.repeat(40)
  f.branches.set(candidate.base, advanced)
  f.comparisons.set(candidate.baseSha + '...' + advanced, comparison(candidate.baseSha, candidate.baseSha, 1, 0))
  f.comparisons.set(candidate.baseSha + '...' + candidate.candidateSha, comparison(candidate.baseSha, candidate.baseSha, 2, 0))
  f.comparisons.set(advanced + '...' + candidate.candidateSha, comparison(advanced, candidate.baseSha, 2, 1))
  f.network.loseNextCreation = true
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/已发出/)
  f.restart()
  f.network.offline = false
  f.pulls[0]!.user = { ...f.identity }
  await expect(deliverRemoteDraft(v2(f), candidate)).resolves.toMatchObject({ number: 17, observedBaseSha: advanced })
  expect(f.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(1)
})

it('V2 cannot settle a lost creation against a different target even when the new base is a valid advance', async () => {
  const f = fixture(), advanced = 'c'.repeat(40)
  f.network.loseNextCreation = true
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/已发出/)
  f.restart()
  f.network.offline = false
  const pr = f.pulls[0]!
  pr.user = { ...f.identity }
  pr.base.sha = advanced
  f.branches.set(candidate.base, advanced)
  f.comparisons.set(candidate.baseSha + '...' + advanced, comparison(candidate.baseSha, candidate.baseSha, 1, 0))
  f.comparisons.set(candidate.baseSha + '...' + candidate.candidateSha, comparison(candidate.baseSha, candidate.baseSha, 2, 0))
  f.comparisons.set(advanced + '...' + candidate.candidateSha, comparison(advanced, candidate.baseSha, 2, 1))
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/待核实/)
  pr.base.sha = candidate.baseSha
  f.branches.set(candidate.base, candidate.baseSha)
  await expect(deliverRemoteDraft(v2(f), candidate)).resolves.toMatchObject({ number: 17 })
  expect(f.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(1)
})

it('V2 requires the original marker even after a readback if no receipt was committed', async () => {
  const f = fixture()
  f.network.afterPost = pr => {
    pr.user = { ...f.identity }
    f.authorize.mockRejectedValue(new Error('revoked'))
  }
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow()
  f.restart()
  f.authorize.mockResolvedValue(undefined)
  const pr = f.pulls[0]!, original = pr.body
  pr.body = 'edited'
  await expect(deliverRemoteDraft(v2(f), candidate)).rejects.toThrow(/原操作标记/)
  pr.body = original
  await expect(deliverRemoteDraft(v2(f), candidate)).resolves.toMatchObject({ number: 17 })
  expect(f.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(1)
})

it.each(['before registration', 'after registration', 'send already claimed', 'changed revision'] as const)(
  'orders revocation and a single V2 send attempt in the same owner transaction (%s)', async timing => {
    const { registerDraftPermit, consumeDraftPermit, revokeDraftAttempt } = await import('../src/process-runtime/github-draft-attempt.ts')
    const f = fixture(), { operationId: _old, ...scope } = candidate
    const operationId = 'f'.repeat(64), token = v2(f).delivery.token, ownerInstanceId = 'management'
    const hop = { request: { ...scope, ticketId: 'development', assignmentId: 'a' }, ticketId: 'owner', assignmentId: 'b' }
    const input = { token, operationId, phase: 'create', ownerInstanceId, generation: 1, hop }
    const revoke = () => revokeDraftAttempt(f.host.store, { token, operationId })
    let revision = 'd'.repeat(64)
    const register = () => registerDraftPermit(f.host.store, ownerInstanceId, input, () => revision)
    const consume = () => consumeDraftPermit(f.host.store, ownerInstanceId, token, { ...scope, operationId }, 'create', () => revision)
    if (timing === 'before registration') {
      expect(revoke().issued).toEqual([])
      f.restart()
      expect(register).toThrow(/撤销/)
    } else register()
    if (timing === 'after registration') expect(revoke().issued).toEqual([])
    if (timing === 'changed revision') revision = 'e'.repeat(64)
    if (timing === 'send already claimed') {
      f.network.afterPost = pr => { pr.user = { ...f.identity }; expect(revoke().issued).toEqual(['create']) }
      await expect(deliverRemoteDraft({ ...f.host, delivery: { token, ownerInstanceId, check: consume } }, { ...scope, operationId }))
        .resolves.toMatchObject({ number: 17 })
    } else {
      await expect(deliverRemoteDraft({ ...f.host, delivery: { token, ownerInstanceId, check: consume } }, { ...scope, operationId }))
        .rejects.toThrow(/发送资格/)
    }
    f.restart()
    expect(consume).toThrow()
    expect(f.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(timing === 'send already claimed' ? 1 : 0)
  })

it('a cancelled V2 write can settle through the original owner history after a delayed list, without a write or new assignment', async () => {
  const { reconcileIssuedDraft, beginDraftWrite } = await import('../src/process-runtime/github-draft-owner.ts')
  const f = fixture(), request = { ...candidate, operationId: '7'.repeat(64) }
  const record = { ...request, ownerInstanceId: 'management', ticketId: 'ticket-1', workRef: 'JW-1' }
  f.network.loseNextCreation = true
  await expect(deliverRemoteDraft(v2(f), request)).rejects.toThrow(/已发出/)
  const submitted = f.pulls.pop()!
  f.restart()
  f.network.offline = false
  f.authorize.mockRejectedValue(new Error('cancelled'))
  const read = () => reconcileIssuedDraft(f.host, record)
  const conflicting = () => beginDraftWrite(f.host, { ...request, candidateSha: 'e'.repeat(40), operationId: 'a'.repeat(64) }, repository.id, 'create')
  await expect(read()).resolves.toMatchObject({ state: 'pending' })
  expect(conflicting).toThrow(/待核实/)
  f.pulls.push(submitted)
  await expect(read()).resolves.toMatchObject({ state: 'conflict' }) // numeric author missing
  expect(conflicting).toThrow(/待核实/)
  submitted.user = { ...f.identity }
  f.pulls.push({ ...submitted, number: 19, html_url: 'https://github.com/acme/widgets/pull/19' })
  await expect(read()).resolves.toMatchObject({ state: 'conflict' })
  expect(conflicting).toThrow(/待核实/)
  f.pulls.pop()
  await expect(reconcileIssuedDraft(f.host, { ...record, candidateSha: 'e'.repeat(40) })).rejects.toThrow(/不一致/)
  expect(conflicting).toThrow(/待核实/)
  await expect(read()).resolves.toMatchObject({ state: 'pull', pullRead: 'current', pull: { number: 17 } })
  f.restart()
  expect(conflicting).not.toThrow()
  await expect(read()).resolves.toMatchObject({ state: 'pull', pull: { number: 17 } })
  expect(f.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(1)
})
