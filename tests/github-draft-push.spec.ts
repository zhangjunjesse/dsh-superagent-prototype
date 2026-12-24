import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { deliverRemoteDraft, draftWritePending, inspectDraftBranches } from '../src/process-runtime/github-draft-owner.ts'
import { deliverLocalDraft, prepareDraftSeed, type LocalDraftOwner } from '../src/process-runtime/github-draft-push.ts'
import { testDeployment } from './fixtures/deployment.ts'

const scope = { repository: 'acme/widgets', head: 'orders/widget', base: 'main' }
const operationId = '7'.repeat(64)
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Worker', GIT_COMMITTER_NAME: 'Worker', GIT_AUTHOR_EMAIL: 'w@example.invalid', GIT_COMMITTER_EMAIL: 'w@example.invalid' }
function git(cwd: string, args: string[], input?: string | Buffer): Buffer {
  return execFileSync('git', args, { cwd, input, env: gitEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}
function text(cwd: string, args: string[]): string { return git(cwd, args).toString().trim() }

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'draft-push-')), stateDir = join(root, 'owner'), remote = join(root, 'remote.git'), work = join(root, 'work')
  mkdirSync(stateDir)
  git(root, ['init', '--bare', '--template=', '--initial-branch=main', remote])
  git(root, ['init', '--template=', '--initial-branch=main', work])
  writeFileSync(join(work, 'widget.txt'), 'old\n')
  git(work, ['add', 'widget.txt'])
  git(work, ['commit', '-m', 'original'])
  const baseSha = text(work, ['rev-parse', 'HEAD'])
  git(work, ['push', remote, 'HEAD:refs/heads/main'])
  git(work, ['switch', '-c', scope.head])
  writeFileSync(join(work, 'widget.txt'), 'candidate\n')
  git(work, ['commit', '-am', 'original order'])
  const candidateSha = text(work, ['rev-parse', 'HEAD']), request = { ...scope, baseSha, candidateSha, operationId }
  const packDir = join(stateDir, 'github-draft-packs')
  mkdirSync(packDir)
  function proof(revisions = candidateSha + '\n^' + baseSha + '\n', options = ['--revs']) {
    const bytes = git(work, ['pack-objects', '--stdout', ...options], revisions), digest = createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(packDir, digest + '.pack'), bytes)
    return { operationId, expectedHead: null as string | null, commits: [candidateSha], pack: { sha256: digest, bytes: bytes.length } }
  }
  const identity = { id: 7, login: 'agent-bot' }, repo = { id: 701, full_name: scope.repository,
    html_url: 'https://github.com/' + scope.repository, permissions: { push: true } }
  const deployment = testDeployment({ stateDir })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  function branch(name: string): string | null {
    try { return text(remote, ['rev-parse', '--verify', 'refs/heads/' + name]) } catch { return null }
  }
  function pr(body: string) {
    return { number: 17, state: 'open', draft: true, html_url: repo.html_url + '/pull/17', user: identity, body,
      head: { ref: scope.head, sha: branch(scope.head), repo }, base: { ref: scope.base, sha: branch(scope.base), repo } }
  }
  const pulls: ReturnType<typeof pr>[] = []
  const network = { offline: false, beforePush() {}, afterPush() {}, afterPost() {}, afterList() {} }
  vi.spyOn(commands, 'run').mockImplementation(async (_program, args) => {
    if (network.offline) throw new Error('private transport failure')
    const path = args[1] ?? '', prefix = 'repos/' + scope.repository
    if (path === 'user') return JSON.stringify(identity)
    if (path === prefix) return JSON.stringify(repo)
    const route = path.slice(prefix.length + 1)
    if (route.startsWith('branches/')) {
      const name = decodeURIComponent(route.slice('branches/'.length)), sha = branch(name)
      if (!sha) throw new CliError('missing branch', 404)
      return JSON.stringify({ name, commit: { sha } })
    }
    if (route.startsWith('pulls?')) { network.afterList(); return JSON.stringify([pulls]) }
    if (route.startsWith('compare/')) {
      const [from, to] = route.slice('compare/'.length).split('?')[0]!.split('...')
      const base = text(remote, ['merge-base', from!, to!])
      const ahead = Number(text(remote, ['rev-list', '--count', to!, '^' + from])), behind = Number(text(remote, ['rev-list', '--count', from!, '^' + to]))
      return JSON.stringify({ base_commit: { sha: from }, merge_base_commit: { sha: base }, ahead_by: ahead, behind_by: behind,
        status: ahead ? behind ? 'diverged' : 'ahead' : behind ? 'behind' : 'identical' })
    }
    if (route.startsWith('git/commits/')) {
      const sha = route.slice('git/commits/'.length)
      return JSON.stringify({ sha, tree: { sha: text(remote, ['rev-parse', sha + '^{tree}']) } })
    }
    if (route.startsWith('git/trees/')) {
      const sha = route.slice('git/trees/'.length), entries = git(remote, ['ls-tree', '-z', sha]).toString().split('\0').filter(Boolean)
      const tree = entries.map(entry => {
        const [object, name] = entry.split('\t'), [mode, type, id] = object!.split(' ')
        return { path: name, sha: id, mode, type }
      })
      return JSON.stringify({ sha, tree, truncated: false })
    }
    if (route === 'pulls' && args.includes('POST')) {
      const created = pr(args.find(value => value.startsWith('body='))!.slice(5))
      pulls.push(created)
      network.afterPost()
      return JSON.stringify(created)
    }
    if (route === 'pulls/17') return JSON.stringify(pulls[0])
    throw new Error('Unexpected fixture API route ' + route)
  })
  const gitTransport = vi.fn<NonNullable<LocalDraftOwner['gitTransport']>>(async ({ directory, url, args }) => {
    expect(url).toBe('https://github.com/acme/widgets.git')
    if (args[0] === 'push') network.beforePush()
    const output = text(directory, args.map(arg => arg === url ? remote : arg))
    if (args[0] === 'push') network.afterPush()
    return output
  })
  const database = join(stateDir, 'core.sqlite')
  let store = new Store(database)
  const authorize = vi.fn<LocalDraftOwner['authorize']>(async () => {})
  const host = (): LocalDraftOwner => ({ store, commands, gitTransport, authorize })
  onTestFinished(() => { store.close(); rmSync(root, { force: true, recursive: true }) })
  return { root, work, remote, packDir, request, proof, pulls, host, branch, network, authorize, gitTransport, identity, repo,
    restart() { store.close(); store = new Store(database) } }
}

it('seeds a separate repository and delivers exactly the frozen commit to its absent source ref and draft', async () => {
  const f = fixture(), seed = await prepareDraftSeed(f.host(), scope, operationId)
  expect(seed).toMatchObject({ ...scope, operationId, baseSha: f.request.baseSha, headSha: null })
  const data = readFileSync(join(f.packDir, seed.seed.sha256 + '.pack')), checkout = join(f.root, 'independent.git')
  expect([createHash('sha256').update(data).digest('hex'), data.length]).toEqual([seed.seed.sha256, seed.seed.bytes])
  git(f.root, ['init', '--bare', '--template=', checkout])
  git(checkout, ['index-pack', '--strict', '--stdin'], data)
  expect(text(checkout, ['show', seed.baseSha + ':widget.txt'])).toBe('old')

  const frozen = f.proof()
  writeFileSync(join(f.work, 'widget.txt'), 'later commit\n')
  git(f.work, ['commit', '-am', 'later work'])
  writeFileSync(join(f.work, 'widget.txt'), 'staged\n')
  git(f.work, ['add', 'widget.txt'])
  writeFileSync(join(f.work, 'widget.txt'), 'dirty\n')
  writeFileSync(join(f.work, 'untracked'), 'private\n')
  const status = text(f.work, ['status', '--porcelain'])
  const receipt = await deliverLocalDraft(f.host(), f.request, frozen)
  expect(receipt).toMatchObject({ ...f.request, number: 17, draft: true, observedBaseSha: seed.baseSha })
  git(checkout, ['fetch', '--no-tags', f.remote, 'refs/heads/' + scope.head + ':refs/heads/verified'])
  expect(text(checkout, ['rev-parse', 'refs/heads/verified'])).toBe(f.request.candidateSha)
  expect(text(checkout, ['rev-list', 'refs/heads/verified', '^' + seed.baseSha])).toBe(f.request.candidateSha)
  expect(text(checkout, ['ls-tree', '-r', '--name-only', 'verified'])).toBe('widget.txt')
  expect(text(checkout, ['show', 'verified:widget.txt'])).toBe('candidate')
  expect(f.branch(scope.base)).toBe(seed.baseSha)
  expect(text(f.work, ['status', '--porcelain'])).toBe(status)
  expect(text(f.work, ['show', ':widget.txt'])).toBe('staged')
  expect(readFileSync(join(f.work, 'widget.txt'), 'utf8')).toBe('dirty\n')
  expect(readFileSync(join(f.work, 'untracked'), 'utf8')).toBe('private\n')
}, 30000)

it('requires provenance for the complete second-parent history before publishing any ref', async () => {
  const f = fixture()
  await prepareDraftSeed(f.host(), scope, operationId)
  git(f.work, ['switch', '-c', 'other-order', f.request.baseSha])
  writeFileSync(join(f.work, 'foreign'), 'another order')
  git(f.work, ['add', 'foreign'])
  git(f.work, ['commit', '-m', 'another order'])
  const foreign = text(f.work, ['rev-parse', 'HEAD'])
  git(f.work, ['switch', scope.head])
  git(f.work, ['merge', '--no-ff', 'other-order', '-m', 'merged'])
  const merged = text(f.work, ['rev-parse', 'HEAD']), proof = f.proof(merged + '\n^' + f.request.baseSha + '\n')
  proof.commits.push(merged)
  await expect(deliverLocalDraft(f.host(), { ...f.request, candidateSha: merged }, proof)).rejects.toThrow(foreign)
  expect(f.gitTransport.mock.calls.filter(([value]) => value.args[0] === 'push')).toHaveLength(0)
  expect([f.branch(scope.head), f.pulls.length]).toEqual([null, 0])
}, 30000)

it.each(['extra', 'incomplete', 'digest', 'length', 'tail'] as const)('validates the actual complete pack, including unreachable objects (%s)', async issue => {
  const f = fixture()
  await prepareDraftSeed(f.host(), scope, operationId)
  const extra = git(f.work, ['hash-object', '-w', '--stdin'], 'irrelevant content').toString().trim()
  const proof = issue === 'incomplete' ? f.proof(f.request.candidateSha + '\n', [])
    : f.proof(f.request.candidateSha + '\n^' + f.request.baseSha + '\n' + (issue === 'extra' ? extra + '\n' : ''))
  if (issue === 'length') proof.pack.bytes++
  if (issue === 'digest') {
    const path = join(f.packDir, proof.pack.sha256 + '.pack'), bytes = readFileSync(path)
    bytes[15] = bytes[15]! ^ 1
    writeFileSync(path, bytes)
  }
  if (issue === 'tail') {
    const bytes = Buffer.concat([readFileSync(join(f.packDir, proof.pack.sha256 + '.pack')), Buffer.from('unindexed')])
    proof.pack = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    writeFileSync(join(f.packDir, proof.pack.sha256 + '.pack'), bytes)
  }
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(issue === 'extra' ? extra : /对象包/)
  expect(f.gitTransport.mock.calls.filter(([value]) => value.args[0] === 'push')).toHaveLength(0)
  expect([f.branch(scope.head), f.pulls.length]).toEqual([null, 0])
}, 30000)

it('requires a comparable target history before creating the local candidate ref', async () => {
  const f = fixture()
  await prepareDraftSeed(f.host(), scope, operationId)
  const orphan = text(f.work, ['commit-tree', f.request.candidateSha + '^{tree}', '-m', 'unrelated history'])
  const proof = { ...f.proof(orphan + '\n^' + f.request.baseSha + '\n'), commits: [orphan] }
  await expect(deliverLocalDraft(f.host(), { ...f.request, candidateSha: orphan }, proof)).rejects.toThrow(/共同历史/)
  expect(f.branch(scope.head)).toBeNull()
}, 30000)

it('requires the original source to be an ancestor even when an explicit lease would permit replacing it', async () => {
  const f = fixture()
  git(f.work, ['switch', '-c', 'other', f.request.baseSha])
  git(f.work, ['commit', '--allow-empty', '-m', 'existing source'])
  const outside = text(f.work, ['rev-parse', 'HEAD'])
  git(f.work, ['push', f.remote, outside + ':refs/heads/' + scope.head])
  const seed = await prepareDraftSeed(f.host(), scope, operationId), proof = { ...f.proof(), expectedHead: outside }
  expect(seed.headSha).toBe(outside)
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(/无法.*快进/)
  expect([f.branch(scope.head), f.pulls.length]).toEqual([outside, 0])
}, 30000)

it.each([false, true])('uses the exact remote old value at Git receive time, including an absent source (exists: %s)', async exists => {
  const f = fixture(), expected = exists ? f.request.baseSha : null, ref = 'refs/heads/' + scope.head
  if (exists) git(f.remote, ['update-ref', ref, f.request.baseSha])
  await prepareDraftSeed(f.host(), scope, operationId)
  git(f.work, ['commit', '--allow-empty', '-m', 'outside'])
  const outside = text(f.work, ['rev-parse', 'HEAD'])
  git(f.work, ['push', f.remote, outside + ':refs/heads/other'])
  f.network.beforePush = () => { git(f.remote, ['update-ref', ref, outside]) }
  const message = await deliverLocalDraft(f.host(), f.request, { ...f.proof(), expectedHead: expected }).catch((e: Error) => e.message)
  expect(message).toContain(outside)
  expect(message).toContain(expected ?? '不存在')
  expect([f.branch(scope.head), f.pulls.length]).toEqual([outside, 0])
}, 30000)

it('resumes an issued push after response loss and a restart, producing just one source update and PR under concurrent retries', async () => {
  const f = fixture(), proof = f.proof()
  await prepareDraftSeed(f.host(), scope, operationId)
  f.network.afterPush = () => { f.network.offline = true; throw new Error('private wrapper diagnostic') }
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(/推送请求已登记/)
  expect(f.branch(scope.head)).toBe(f.request.candidateSha)
  expect(f.pulls).toHaveLength(0)
  f.restart()
  f.network.offline = false
  const receipts = await Promise.all([deliverLocalDraft(f.host(), f.request, proof), deliverLocalDraft(f.host(), f.request, proof)])
  expect(receipts.map(r => r.number)).toEqual([17, 17])
  expect(f.gitTransport.mock.calls.filter(([value]) => value.args[0] === 'push')).toHaveLength(1)
  expect(f.pulls).toHaveLength(1)
}, 30000)

it.each(['push', 'create'] as const)('reads back issued actions on the original account after revocation and restart (%s)', async interrupted => {
  const f = fixture(), proof = f.proof()
  await prepareDraftSeed(f.host(), scope, operationId)
  const lose = () => { f.network.offline = true; throw new Error('private wrapper diagnostic') }
  if (interrupted === 'push') f.network.afterPush = lose
  else f.network.afterPost = lose
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow()
  f.restart()
  f.network.offline = false
  f.authorize.mockRejectedValue(new Error('原工单已撤销。'))
  const result = await deliverLocalDraft(f.host(), f.request, proof).catch((error: Error) => error.message)
  expect(result).toContain('原工单已撤销')
  expect(result).toContain('已从 GitHub 核实来源分支指向候选 ' + f.request.candidateSha)
  expect(result).toContain(interrupted === 'create' ? 'https://github.com/acme/widgets/pull/17' : '尚未发出创建草稿')
  expect(result).not.toContain('private')
  expect(f.gitTransport.mock.calls.filter(([value]) => value.args[0] === 'push')).toHaveLength(1)
  expect(f.pulls.length).toBe(interrupted === 'create' ? 1 : 0)
}, 30000)

it.each(['grant', 'repository', 'account', 'foreign PR'] as const)('rechecks the scope and auth before the source write (%s)', async reason => {
  const f = fixture()
  await prepareDraftSeed(f.host(), scope, operationId)
  if (reason === 'grant') f.authorize.mockImplementation((_request, phase) => { if (phase === 'push') throw new Error('该工单仅限已有远端提交。') })
  if (reason === 'account') f.network.afterList = () => { f.identity.id = 111 }
  if (reason === 'repository') f.network.afterList = () => { f.repo.permissions.push = false }
  if (reason === 'foreign PR') f.pulls.push({ number: 91, state: 'open', draft: true, html_url: f.repo.html_url + '/pull/91', user: f.identity,
    body: 'other order', head: { ref: scope.head, sha: f.request.baseSha, repo: f.repo }, base: { ref: scope.base, sha: f.request.baseSha, repo: f.repo } })
  await expect(deliverLocalDraft(f.host(), f.request, f.proof())).rejects.toThrow(/远端提交|账号|写权限|其他工单/)
  expect(f.gitTransport.mock.calls.filter(([value]) => value.args[0] === 'push')).toHaveLength(0)
  expect(f.branch(scope.head)).toBeNull()
}, 30000)

it('allows a fast-forward from the authenticated source and binds the observed publication to this order', async () => {
  const f = fixture()
  git(f.remote, ['update-ref', 'refs/heads/' + scope.head, f.request.baseSha])
  await prepareDraftSeed(f.host(), scope, operationId)
  await expect(deliverRemoteDraft(f.host(), f.request)).rejects.toThrow(/已绑定/)
  await expect(deliverLocalDraft(f.host(), f.request, { ...f.proof(), expectedHead: f.request.baseSha })).resolves.toMatchObject({ number: 17 })
  const { commands, store } = f.host()
  await expect(inspectDraftBranches(commands, scope, { store, operationId, authorize: async () => {} })).resolves.toMatchObject({
    headSha: f.request.candidateSha, baseSha: f.request.baseSha,
  })
  await expect(deliverRemoteDraft(f.host(), f.request)).resolves.toMatchObject({ number: 17 })
  expect(f.pulls).toHaveLength(1)
}, 30000)

it.each([false, true])('refuses to adopt an outside publication of the exact candidate (during Git negotiation: %s)', async race => {
  const f = fixture(), ref = 'refs/heads/' + scope.head
  await prepareDraftSeed(f.host(), scope, operationId)
  const outside = () => { git(f.work, ['push', f.remote, f.request.candidateSha + ':' + ref]) }
  if (race) f.network.beforePush = outside
  else outside()
  const proof = f.proof()
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(/来源分支期望 不存在/)
  f.restart()
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(/来源分支期望 不存在/)
  await expect(deliverRemoteDraft(f.host(), f.request)).rejects.toThrow(/已绑定/)
  expect(f.branch(scope.head)).toBe(f.request.candidateSha)
  expect(f.pulls).toHaveLength(0)
  await expect(deliverRemoteDraft(f.host(), { ...f.request, operationId: 'other-authorized-order' })).resolves.toMatchObject({ number: 17 })
}, 30000)

it('keeps a recorded source conflict after restart if another caller later puts the candidate there', async () => {
  const f = fixture(), ref = 'refs/heads/' + scope.head, proof = f.proof()
  await prepareDraftSeed(f.host(), scope, operationId)
  f.network.beforePush = () => { git(f.remote, ['update-ref', ref, f.request.baseSha]) }
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(f.request.baseSha)
  git(f.work, ['push', f.remote, f.request.candidateSha + ':' + ref])
  f.restart()
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(/来源分支期望 不存在/)
  expect(f.pulls).toHaveLength(0)
}, 30000)

it('reports a verified source write when the target disappears during that write', async () => {
  const f = fixture()
  await prepareDraftSeed(f.host(), scope, operationId)
  f.network.afterPush = () => { git(f.remote, ['update-ref', '-d', 'refs/heads/' + scope.base]) }
  const reason = await deliverLocalDraft(f.host(), f.request, f.proof()).catch((error: Error) => error.message)
  expect(reason).toContain('已从 GitHub 核实来源分支指向候选 ' + f.request.candidateSha)
  expect(reason).toContain('目标 不存在')
  expect(f.pulls).toHaveLength(0)
}, 30000)

it.each(['unchanged diff', 'partly integrated', 'changed preimage', 'rewritten'] as const)('revalidates the candidate against a moving target before upload (%s)', async update => {
  const f = fixture(), { baseSha } = f.request
  await prepareDraftSeed(f.host(), scope, operationId)
  let tip = f.request.candidateSha, advanced: string, commits = [tip]
  if (update === 'partly integrated' || update === 'changed preimage') {
    advanced = tip
    writeFileSync(join(f.work, update === 'partly integrated' ? 'second.txt' : 'widget.txt'), 'last change')
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-m', 'second own commit'])
    tip = text(f.work, ['rev-parse', 'HEAD'])
    commits = [advanced, tip]
  } else {
    git(f.work, ['switch', 'main'])
    if (update === 'rewritten') advanced = text(f.work, ['commit-tree', 'HEAD^{tree}', '-m', 'unrelated new root'])
    else {
      git(f.work, ['commit', '--allow-empty', '-m', 'other accepted work'])
      advanced = text(f.work, ['rev-parse', 'HEAD'])
    }
  }
  git(f.work, ['push', f.remote, '+' + advanced + ':refs/heads/main'])
  const proof = { ...f.proof(tip + '\n^' + baseSha + '\n'), commits }, request = { ...f.request, candidateSha: tip }
  const delivery = deliverLocalDraft(f.host(), request, proof)
  if (update === 'unchanged diff' || update === 'partly integrated') {
    await expect(delivery).resolves.toMatchObject({ ...request, observedBaseSha: advanced })
    expect(f.branch(scope.head)).toBe(tip)
  } else {
    const result = await delivery.catch((error: Error) => error.message)
    expect(result).toContain(baseSha)
    expect(result).toContain(advanced)
    expect(f.branch(scope.head)).toBeNull()
    expect(f.gitTransport.mock.calls.filter(([value]) => value.args[0] === 'push')).toHaveLength(0)
  }
  expect(f.branch(scope.base)).toBe(advanced)
}, 30000)

it.each(['deleted', 'rewritten'])('V2 keeps a lost push fenced if the selected target was %s', async change => {
  const f = fixture(), proof = f.proof()
  const owner = () => ({ ...f.host(), delivery: {
    token: '2a28bbce-f464-4982-a9ce-abb70b4b89d1', ownerInstanceId: 'management', check() {},
  } })
  await prepareDraftSeed(owner(), scope, operationId)
  f.network.afterPush = () => { f.network.offline = true; throw new Error('lost response') }
  await expect(deliverLocalDraft(owner(), f.request, proof)).rejects.toThrow(/推送请求已登记/)
  const target = 'refs/heads/' + scope.base
  git(f.remote, change === 'deleted' ? ['update-ref', '-d', target] : ['update-ref', target, f.request.candidateSha])
  f.restart()
  f.network.offline = false
  await expect(deliverLocalDraft(owner(), f.request, proof)).rejects.toThrow()
  expect(draftWritePending(owner().store, operationId)).toBe(true)
  expect(f.pulls).toHaveLength(0)
  git(f.remote, ['update-ref', target, f.request.baseSha])
  await expect(deliverLocalDraft(owner(), f.request, proof)).resolves.toMatchObject({ number: 17 })
  expect(draftWritePending(owner().store, operationId)).toBe(false)
  expect(f.gitTransport.mock.calls.filter(([t]) => t.args[0] === 'push')).toHaveLength(1)
  expect(f.pulls).toHaveLength(1)
}, 30000)

it('V2 never issues another push when the original transport failed and the source is still missing', async () => {
  const f = fixture()
  const managed = () => ({ ...f.host(), delivery: {
    token: '2a28bbce-f464-4982-a9ce-abb70b4b89d1', ownerInstanceId: 'management', check() {},
  } })
  await prepareDraftSeed(managed(), scope, operationId)
  const proof = f.proof()
  f.network.beforePush = () => { throw new Error('Transport interrupted') }
  await expect(deliverLocalDraft(managed(), f.request, proof)).rejects.toThrow(/待核实/)
  f.restart()
  f.network.beforePush = () => {}
  await expect(deliverLocalDraft(managed(), f.request, proof)).rejects.toThrow(/待核实/)
  await expect(deliverLocalDraft(f.host(), f.request, proof)).rejects.toThrow(/待核实/)
  expect(f.gitTransport.mock.calls.filter(([t]) => t.args[0] === 'push')).toHaveLength(1)
  expect(f.branch(scope.head)).toBeNull()
  expect(f.pulls).toHaveLength(0)
})
