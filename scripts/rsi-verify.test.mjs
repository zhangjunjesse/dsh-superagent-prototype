import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./rsi-verify.mjs', import.meta.url))
const sha = data => createHash('sha256').update(data).digest('hex')

// A synthetic ledger exercises the verifier alone. The native suite owns real delivery.
function fixture(t, rejected = false, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rsi-review-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function put(file, data) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data))
  }
  const from = '!jarvis/dsh/*.test.mjs'
  const to = (options.overbroad ?? rejected) ? '!jarvis/dsh/**' : '!jarvis/dsh/**/*.test.mjs'
  const original = JSON.stringify({ files: [from] })
  const assets = {
    'jarvis/public/index.html': '<link href="/ui.css"><script src="/chat.js"></script><script src="/settings.js"></script>',
    'jarvis/public/chat.js': 'chat()',
    'jarvis/public/dsh-tools.js': 'tools()',
    'lib/organization.js': 'export { mountSuperagentSettings }',
    'jarvis/public/settings.js': 'settings()',
    'jarvis/public/ui.css': 'body{margin:0}',
  }
  const responses = [
    ['/jarvis/', '<link href="/jarvis/ui.css"><script src="/jarvis/chat.js"></script><script src="/jarvis/dsh-tools.js"></script>\n<script src="/jarvis/settings.js"></script>'],
    ['/jarvis/chat.js', assets['jarvis/public/chat.js']],
    ['/jarvis/dsh-tools.js', assets['jarvis/public/dsh-tools.js']],
    ['/jarvis/organization.js', assets['lib/organization.js']],
    ['/jarvis/settings.js', assets['jarvis/public/settings.js']],
    ['/jarvis/ui.css', assets['jarvis/public/ui.css']],
  ]
  const digest = createHash('sha256')
  for (const [url, data] of responses) digest.update(JSON.stringify([url, Buffer.byteLength(data)])).update(data)
  const runtime = Object.keys(assets).sort().map(name => [name, sha(assets[name])])
  for (const [name, data] of Object.entries(assets)) put('package/' + name, data)
  function pack(files, ...paths) {
    put('package/package.json', { files })
    return execFileSync('tar', ['--format', 'ustar', '-czf', '-', 'package/package.json',
      ...Object.keys(assets).map(name => 'package/' + name), ...paths], { cwd: root })
  }
  const leak = 'jarvis/dsh/panel/x.test.mjs'
  put('package/' + leak, 'test')
  const base = pack([from], 'package/' + leak)
  const packed = options.fake ?? pack([options.substitute ?? to], ...options.extra ?? [])
  const baseArchive = sha(base)
  const candidateArchive = sha(packed)
  const id = sha(JSON.stringify([baseArchive, sha(original)]))
  const before = { count: runtime.length + 2, leaks: [leak], runtime: sha(JSON.stringify(runtime)) }
  const candidate = { count: runtime.length + 1, leaks: [], runtime: before.runtime }
  const health = options.noHealth ? undefined : {
    files: options.files ?? responses.map(([url]) => url), digest: options.digest ?? digest.digest('hex'),
  }
  const request = { id, leaks: before.leaks, files: [from], text: 'research ' + id }
  const proposal = { id, replacements: [{ from, to }] }
  const reply = JSON.stringify(proposal)
  const version = { path: 'rsi-package.json', sha256: sha(reply), size: reply.length, bundle: sha('bundle') }
  const producer = { instanceId: 'development', ticketId: 'dev', assignmentId: 'work' }
  const artifact = { ...producer, version }
  const evidence = { evidence_ref: 'ev', producer, artifacts: [artifact] }
  const receipt = { workRef: 'work-ref', commandId: 'cmd', status: 'queued' }
  const queued = { status: 'waiting-for-work', apply: false, check: false, research: { receipt, request }, baseArchive, before, health }
  const ended = { outcome: 'completed' }
  const owner = { id: 'owner', state: 'ended', report: { state: 'ready', summary: id },
    resultReviews: [{ decision: { kind: 'accept', summary: id }, summary: JSON.stringify(evidence), evidenceRef: 'ev' }] }
  const parent = { id: 'parent', ended, origin: { triggerId: 'jarvis:cmd' }, assignments: [owner],
    mandate: { basis: { scope: { workRef: receipt.workRef, originalMessage: request.text } } } }
  const summary = [id, version.sha256, 'dev/@version/work/' + version.bundle + '/' + version.path].join(' ')
  const dev = { id: 'dev', ended, origin: { triggerId: 'link' }, assignments: [
    { id: 'work', state: 'ended', report: { state: 'ready', summary } }],
    mandate: { basis: { scope: { taskContext: { source: { triggerId: 'jarvis:cmd', text: request.text } } } } } }
  const states = [{ instanceId: 'root', tickets: [parent] }, { instanceId: 'development', tickets: [dev] }]
  const dir = '.artifacts/rsi-package/run-main'
  const replay = dir + '/candidate/package/.artifacts/rsi-package/run-replay'
  const result = { dir: '/old/rsi-native-example/' + dir, replay: '/old/rsi-native-example/' + replay,
    status: 'applied', apply: options.apply ?? true, check: false, observationId: id, before, candidate, baseArchive, candidateArchive, writtenArchive: candidateArchive,
    health, research: { request, receipt: { ...receipt, status: 'replayed' }, artifact, proposal, status: 'completed',
      resultRef: 'ticket/parent/report/owner' } }
  if (options.noWritten) delete result.writtenArchive
  if (!rejected && !options.noTransaction && (!options.noWritten || options.transaction)) {
    const next = sha(JSON.stringify({ files: [to] }))
    result.transaction = {
      id: 'current', original: sha(original), next,
      before: sha(JSON.stringify([[leak, sha('test')], ...runtime, ['package.json', sha(original)]])),
      candidate: sha(JSON.stringify([...runtime, ['package.json', next]])),
      rebuild: 'run-11111111-1111-4111-8111-111111111111',
      ...options.transaction,
    }
    if (result.transaction.rebuild) {
      const rebuilt = '.artifacts/rsi-package/' + result.transaction.rebuild
      result.rebuilt = '/old/rsi-native-example/' + rebuilt
      put(rebuilt + '/before/a.tgz', packed)
      put(rebuilt + '/result.json', { dir: result.rebuilt, parentTransaction: result.transaction.id,
        apply: false, check: false, status: 'unchanged', before: candidate, health, baseArchive: candidateArchive })
    }
  }
  if (rejected) {
    result.status = 'failed'
    result.error = 'Proposal exceeds the observed repair scope'
    for (const key of ['replay', 'candidateArchive', 'candidate', 'writtenArchive']) delete result[key]
  }
  put('native-result.json', { queued, result, states, errors: [] })
  put('reply.json', reply)
  put(dir + '/result.json', result)
  put(dir + '/active.json', JSON.stringify(rejected ? 'before' : 'candidate'))
  put(dir + '/before/a.tgz', base)
  for (const stage of rejected ? ['before'] : ['before', 'candidate', ...options.noWritten ? [] : ['written']]) {
    for (const [name, data] of Object.entries(assets)) put(dir + '/' + stage + '/package/' + name, data)
  }
  put(dir + '/before/package/package.json', original)
  put(dir + '/before/package/' + before.leaks[0], 'test')
  const run = (...args) => spawnSync(process.execPath, [cli, 'native-result.json', ...args], { cwd: root, encoding: 'utf8' })
  if (rejected) {
    put('package.json', original)
    return { run, put, dir }
  }
  put(dir + '/original.json', original)
  put(dir + '/recheck/a.tgz', base)
  put(dir + '/candidate/a.tgz', packed)
  if (!options.noWritten) {
    put(dir + '/written/a.tgz', packed)
    put(dir + '/written/package/package.json', { files: [to] })
  }
  put(dir + '/candidate/package/package.json', { files: [to] })
  put('package.json', { files: [to] })
  put(replay + '/before/a.tgz', packed)
  put(replay + '/result.json', { dir: result.replay, apply: false, check: options.replayCheck ?? true,
    status: 'unchanged', before: candidate, health, baseArchive: candidateArchive })
  return { run, put, dir, id, reply }
}

test('verifier follows relocated receipts and rejects a substituted write-back archive', t => {
  const { run, put, dir, id } = fixture(t)
  const verify = () => run('--reply', 'reply.json')
  const first = verify()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).observation, id)
  put(dir + '/written/a.tgz', 'tampered')
  assert.equal(verify().status, 1)
})

test('channel verification binds the report to the latest reviewed reply and rejects nonce reuse', t => {
  const { run, put, id, reply } = fixture(t)
  const source = 'delegation/link/source'
  const assignment = 'delegation/link/assignment'
  const file_path = 'rsi-package.json'
  const actions = [
    { tool: 'orchestrator_read', args: { resource: source, offset: 0, limit: 8000 } },
    { tool: 'orchestrator_read', args: { resource: assignment, offset: 0, limit: 8000 } },
    { tool: 'write', args: { file_path, content: 'bad' } },
    { tool: 'read', args: { file_path } },
    { tool: 'write', args: { file_path, content: reply } },
    { tool: 'read', args: { file_path } },
    { tool: 'orchestrator_report', args: { state: 'ready', summary: id, artifacts: [{ path: file_path, title: 'draft' }] } },
  ]
  const view = value => '<path>/work/rsi-package.json</path>\n<type>file</type>\n<content>\n1: ' + value +
    '\n\n(End of file - total 1 lines)\n</content>'
  const results = [undefined, JSON.stringify({ resource: source, text: 'research ' + id }),
    JSON.stringify({ resource: assignment }), 'written', view('bad'), 'written', view(reply)]
  const turns = actions.map((call, i) => {
    const nonce = '11111111-1111-4111-8111-11111111111' + i
    const turn = { nonce, session: 'worker-dev', source, assignment, previous: actions[i - 1]?.tool, turn: i + 1, result: results[i] }
    if (i === 4) turn.review = { revision: 1, remaining: 2, sha256: sha('bad'), status: 'revise', reason: 'invalid' }
    if (i === 6) turn.review = { revision: 2, remaining: 1, sha256: sha(reply), status: 'eligible' }
    put('channel/' + (i + 1) + '.json', turn)
    put('channel/' + nonce + '.json', call)
    return turn
  })
  const verify = () => run('--channel', 'channel')
  const passed = verify()
  assert.equal(passed.status, 0, passed.stderr)
  assert.deepEqual(JSON.parse(passed.stdout).calls, actions.map(call => call.tool))
  for (const [index, mutate] of [
    [6, a => { delete a.args.artifacts[0].title }],
    [6, a => { a.args.artifacts[0].title = 'x'.repeat(101) }],
    [6, a => { a.args.artifacts[0].extra = true }],
    [2, a => { a.args.unknown = true }],
    [3, a => { a.extra = true }],
  ]) {
    const call = structuredClone(actions[index])
    mutate(call)
    const path = 'channel/' + turns[index].nonce + '.json'
    put(path, call)
    assert.equal(verify().status, 1, String(mutate))
    put(path, actions[index])
  }
  put('channel/5.json', { ...turns[4], review: { ...turns[4].review, status: 'eligible' } })
  assert.equal(verify().status, 1)
  put('channel/5.json', turns[4])
  put('channel/7.json', { ...turns[6], result: results[6] + '\n2: unexpected' })
  assert.equal(verify().status, 1)
  put('channel/7.json', { ...turns[6], review: { ...turns[6].review, sha256: sha('bad') } })
  assert.equal(verify().status, 1)
  put('channel/7.json', { ...turns[6], nonce: turns[0].nonce })
  assert.equal(verify().status, 1)
})

test('the verifier rejects changed runtime files even if the receipts agree', t => {
  const { run, put, dir } = fixture(t)
  put(dir + '/candidate/package/jarvis/new.mjs', 'unexpected')
  const result = run('--reply', 'reply.json')
  assert.equal(result.status, 1)
})

test('completed tickets require explicit rejection mode and the prior active package', t => {
  const { run, put, dir } = fixture(t, true)
  assert.equal(run('--reply', 'reply.json').status, 1)
  const verify = () => run('--reply', 'reply.json', '--expect-rejected')
  const proof = verify()
  assert.equal(proof.status, 0, proof.stderr)
  assert.equal(JSON.parse(proof.stdout).scopeRejected, true)
  put(dir + '/active.json', '"candidate"')
  assert.equal(verify().status, 1)
})

for (const [label, options] of [
  ['a non-archive with consistent hashes', { fake: 'candidate' }],
  ['a different manifest inside all tarballs', { substitute: '!jarvis/dsh/**' }],
  ['a duplicated tar entry', { extra: ['package/package.json'] }],
  ['a forged transaction snapshot', { transaction: { candidate: sha('different') } }],
  ['missing health evidence across every receipt', { noHealth: true }],
  ['an incomplete health asset list across every receipt', { files: ['/jarvis/'] }],
  ['a consistent health digest unrelated to package bytes', { digest: sha('other') }],
  ['an overbroad applied proposal', { overbroad: true }],
  ['missing write-back evidence', { noWritten: true }],
  ['an applied result in observation mode', { apply: false }],
  ['a replay without check mode', { replayCheck: false }],
]) {
  test('verifier rejects ' + label, t => {
    const { run } = fixture(t, false, options)
    assert.equal(run('--reply', 'reply.json').status, 1)
  })
}

test('a valid proposal cannot prove a scope rejection', t => {
  const { run } = fixture(t, true, { overbroad: false })
  assert.equal(run('--reply', 'reply.json', '--expect-rejected').status, 1)
})

test('legacy mode identifies old evidence and cannot bypass current transactions', t => {
  const historical = fixture(t, false, { noWritten: true })
  const proof = historical.run('--reply', 'reply.json', '--legacy')
  assert.equal(proof.status, 0, proof.stderr)
  assert.equal(JSON.parse(proof.stdout).legacy, true)
  assert.equal(JSON.parse(proof.stdout).writtenVerified, false)
  const current = fixture(t, false, { noWritten: true, transaction: {} })
  assert.equal(current.run('--reply', 'reply.json', '--legacy').status, 1)
})

test('removing transaction or source binding cannot downgrade a current proof', t => {
  for (const options of [{ noTransaction: true }, { transaction: { rebuild: undefined } }]) {
    const { run } = fixture(t, false, options)
    assert.equal(run('--reply', 'reply.json').status, 1)
    const old = run('--reply', 'reply.json', '--pre-recheck')
    assert.equal(old.status, 0, old.stderr)
    assert.equal(JSON.parse(old.stdout).sourceBound, false)
  }
  assert.equal(fixture(t).run('--reply', 'reply.json', '--pre-recheck').status, 1)
})

test('the source observation must belong to the same update transaction', t => {
  const rebuild = 'run-11111111-1111-4111-8111-111111111111'
  const { run, put } = fixture(t, false, { transaction: { rebuild } })
  const verify = () => run('--reply', 'reply.json')
  const result = verify()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).rebuilt, true)
  put('.artifacts/rsi-package/' + rebuild + '/result.json', { parentTransaction: 'unrelated' })
  assert.equal(verify().status, 1)
})

test('an applied transaction requires a resolved journal', t => {
  const { run, put } = fixture(t, false, { transaction: {} })
  const verified = run('--reply', 'reply.json')
  assert.equal(verified.status, 0, verified.stderr)
  put('.artifacts/rsi-package/pending-apply.json', { run: 'run-main' })
  assert.equal(run('--reply', 'reply.json').status, 1)
})
