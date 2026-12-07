import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { runPackageCycle } from './rsi-package.mjs'
import { installTrial, switchTrial } from './rsi-instance.mjs'

const read = file => readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
let source

async function trial(t) {
  if (!source) {
    const clean = await runPackageCycle({ root: process.cwd(), check: true })
    assert.equal(clean.status, 'unchanged', clean.error)
    const root = mkdtempSync(resolve('.artifacts/rsi-staging-'))
    cpSync(join(clean.dir, 'before/package'), root, { recursive: true })
    const file = join(root, 'package.json')
    writeFileSync(file, read(file).replace('!jarvis/dsh/**/*.test.mjs', '!jarvis/dsh/*.test.mjs'))
    writeFileSync(join(root, 'jarvis/dsh/panel/install.test.mjs'), 'export {}')
    source = await runPackageCycle({ root, apply: true })
    assert.equal(source.status, 'applied', source.error)
  }
  const root = installTrial(source)
  t.diagnostic(root)
  for (const stage of ['before', 'candidate']) {
    const dir = join(root, 'deployments', stage)
    assert.equal(existsSync(join(dir, '.artifacts')), false)
    assert.equal(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).length, source[stage].count)
  }
  assert.equal(json(join(root, 'active.json')), 'before')
  return root
}

function start(root, phase, active, previous) {
  const child = spawnSync(process.execPath, ['scripts/rsi-instance.fixture.mjs', root, phase], {
    timeout: 25000, windowsHide: true, encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.error?.message ?? child.stderr)
  const receipt = json(join(root, phase + '.json'))
  assert.equal(receipt.pid, child.pid)
  assert.ok(receipt.childPids.length > 0)
  assert.notEqual(receipt.provider, receipt.port)
  assert.equal(receipt.active, active)
  assert.equal(receipt.loaded, join(root, 'deployments', active, 'jarvis/dsh/index.mjs'))
  assert.equal(receipt.stopped, true)
  assert.notEqual(receipt.port, 4318)
  assert.ok(receipt.sessionId)
  assert.equal(receipt.turns.length, (previous?.turns.length ?? 0) + 1)
  if (previous) {
    assert.equal(receipt.sessionId, previous.sessionId)
    assert.deepEqual(receipt.turns.slice(0, -1), previous.turns)
  }
  return receipt
}

test('installed candidate starts from the archive, keeps history and survives a fresh host', async t => {
  const root = await trial(t)
  const old = start(root, 'before', 'before')
  const plugin = join(root, 'home/profiles/rsi-isolated/plugin.mjs')
  const saved = read(plugin)
  try {
    writeFileSync(plugin, saved + '\n// changed after the first boot')
    const refused = spawnSync(process.execPath, ['scripts/rsi-instance.fixture.mjs', root, 'candidate'], {
      timeout: 5000, windowsHide: true, encoding: 'utf8',
    })
    assert.equal(refused.status, 1, refused.error?.message)
    assert.match(refused.stderr, /failed at profile/)
    assert.equal(existsSync(join(root, 'candidate.json')), false)
  } finally {
    writeFileSync(plugin, saved)
  }
  let last = old
  const result = switchTrial(root, phase => {
    last = start(root, phase, phase === 'rollback' ? 'before' : 'candidate', last)
    return last
  })
  assert.equal(result.status, 'candidate-verified', result.error)
  assert.equal(last.phase, 'restart')
  assert.equal(json(join(root, 'active.json')), 'candidate')
  assert.deepEqual(json(join(root, 'update.json')), result)
})

test('a failed post-upgrade check returns to the old host without losing candidate history', async t => {
  const root = await trial(t)
  const old = start(root, 'before', 'before')
  let current = old
  const result = switchTrial(root, phase => {
    if (phase === 'rollback') return start(root, phase, 'before', current)
    current = start(root, phase, 'candidate', current)
    throw Error('forced post-upgrade rejection')
  })
  assert.equal(result.status, 'rolled-back', result.error)
  assert.match(result.error, /forced post-upgrade rejection/)
  assert.equal(json(join(root, 'active.json')), 'before')
  assert.deepEqual(json(join(root, 'update.json')), result)
})

test('a changed deployment is rejected before any candidate code executes', async t => {
  const root = await trial(t)
  const loaded = join(root, 'deployments/before/jarvis/dsh/index.mjs')
  const before = { phase: 'before', active: 'before', sessionId: 'test', turns: [{ id: 1 }], loaded, stopped: true }
  writeFileSync(join(root, 'before.json'), JSON.stringify(before))
  writeFileSync(join(root, 'deployments/candidate/jarvis/dsh/index.mjs'), 'throw Error("modified")')
  let called = false
  assert.throws(() => switchTrial(root, () => { called = true }), /Deployment changed/)
  assert.equal(called, false)
  assert.equal(json(join(root, 'active.json')), 'before')
})

function fakeHost(root, phase, active, ids, overrides) {
  const child = spawnSync(process.execPath, ['-e', `
    const net = require('node:net')
    for (let i = 0; i < 2; i++) {
      const server = net.createServer()
      server.listen(0, '127.0.0.1', () => { console.log(server.address().port); server.close() })
    }
  `], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
  assert.equal(child.status, 0)
  const [port, provider] = child.stdout.trim().split(/\s+/).map(Number)
  const result = { phase, active, sessionId: 'session', stopped: true, turns: ids.map(id => ({ id })),
    loaded: join(root, 'deployments', active, 'jarvis/dsh/index.mjs'), pid: child.pid,
    childPids: [], port, provider, ...overrides }
  writeFileSync(join(root, phase + '.json'), JSON.stringify(result))
  return result
}

test('stopped flag alone cannot authorize a restart while a recorded process is alive', async t => {
  const root = await trial(t)
  fakeHost(root, 'before', 'before', [1], { childPids: [process.pid] })
  let called = false
  assert.throws(() => switchTrial(root, () => { called = true }), /still running/)
  assert.equal(called, false)
  assert.equal(json(join(root, 'active.json')), 'before')
})

test('a lost host receipt blocks any restart until shutdown and history are known', async t => {
  const root = await trial(t)
  fakeHost(root, 'before', 'before', [1])
  const phases = []
  const result = switchTrial(root, phase => {
    phases.push(phase)
    throw Error('host timed out after possible write')
  })
  assert.deepEqual(phases, ['candidate'])
  assert.equal(result.status, 'recovery-required')
  assert.match(result.error, /timed out/)
  assert.match(result.recoveryError, /shutdown/)
  assert.equal(json(join(root, 'active.json')), 'candidate')
  assert.deepEqual(json(join(root, 'update.json')), result)
})

test('receipt failure during rejection preserves the first error and still verifies recovery', async t => {
  const root = await trial(t)
  const receipt = fakeHost.bind(null, root)
  receipt('before', 'before', [1])
  const rename = fs.renameSync
  let refused = false
  fs.renameSync = (from, to) => {
    if (!refused && to === join(root, 'update.json') && json(from).status === 'recovery-required') {
      refused = true
      throw Error('receipt write refused')
    }
    rename(from, to)
  }
  syncBuiltinESMExports()
  try {
    const result = switchTrial(root, phase => {
      if (phase === 'rollback') return receipt(phase, 'before', [1, 2, 3])
      receipt(phase, 'candidate', [1, 2])
      throw Error('candidate rejected')
    })
    assert.equal(refused, true)
    assert.equal(result.status, 'rolled-back')
    assert.match(result.error, /candidate rejected/)
    assert.match(result.receiptError, /receipt write refused/)
    assert.deepEqual(json(join(root, 'update.json')), result)
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
})

test('a rollback missing a confirmed candidate turn is never certified by the coordinator', async t => {
  // Fault injection isolates what the coordinator itself verifies, without a running host.
  const root = await trial(t)
  const receipt = fakeHost.bind(null, root)
  receipt('before', 'before', [1])
  writeFileSync(join(root, 'active.json'), '"before"')
  const result = switchTrial(root, phase => {
    if (phase === 'rollback') return receipt(phase, 'before', [1, 3])
    receipt(phase, 'candidate', [1, 2])
    throw Error('post-upgrade rejection')
  })
  assert.equal(result.status, 'recovery-required')
  assert.match(result.error, /post-upgrade rejection/)
  assert.ok(result.recoveryError)
  assert.deepEqual(json(join(root, 'update.json')), result)
  assert.throws(() => switchTrial(root, () => assert.fail('unresolved installation must stop')), /EEXIST/)
})
