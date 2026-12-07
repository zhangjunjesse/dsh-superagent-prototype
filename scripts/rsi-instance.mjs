import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { packageEntries } from './rsi-archive.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = file => JSON.parse(readFileSync(file, 'utf8'))

function save(path, data) {
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', flush: true })
  renameSync(tmp, path)
}

function verifyDeployment(root, stage, transaction) {
  const dir = join(root, 'deployments', stage)
  assert.equal(realpathSync(dir), dir)
  const names = []
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    assert.ok(entry.isFile(), 'Unexpected deployment entry')
    names.push(join(entry.parentPath, entry.name).slice(dir.length + 1).replaceAll('\\', '/'))
  }
  const hashes = names.sort().map(name => [name, sha(readFileSync(join(dir, name)))])
  assert.equal(sha(JSON.stringify(hashes)), transaction[stage], 'Deployment changed: ' + stage)
}

// This entry creates a new local install only. Never target an existing DSH profile.
export function installTrial(record) {
  assert.equal(record.status, 'applied')
  assert.equal(record.candidateArchive, record.writtenArchive)
  assert.deepEqual(json(join(record.dir, 'result.json')), record)
  assert.equal(realpathSync(resolve('.artifacts')), resolve('.artifacts'))
  const root = mkdtempSync(resolve('.artifacts/rsi-instance-'))
  assert.equal(realpathSync(root), root)
  for (const stage of ['before', 'candidate']) {
    const source = join(record.dir, stage)
    const names = readdirSync(source).filter(name => name.endsWith('.tgz'))
    assert.equal(names.length, 1)
    const bytes = readFileSync(join(source, names[0]))
    assert.equal(sha(bytes), stage === 'before' ? record.baseArchive : record.candidateArchive)
    const entries = packageEntries(bytes)
    assert.equal(entries.size, record[stage].count)
    for (const [name, contents] of entries) {
      const path = join(root, 'deployments', stage, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, contents, { flag: 'wx' })
    }
    verifyDeployment(root, stage, record.transaction)
  }
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction')
  save(join(root, 'installation.json'), record.transaction)
  save(join(root, 'active.json'), 'before')
  return root
}

function confirmShutdown(report) {
  assert.equal(report.stopped, true)
  for (const pid of [report.pid, ...report.childPids]) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'Recorded process is still running')
  }
  const ports = [report.port, report.provider]
  for (const port of ports) assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 4318)
  // Bind both loopback ports in a short-lived process, without sending anything to a listener.
  execFileSync(process.execPath, ['-e', `
    for (const value of process.argv.slice(1)) {
      const server = require('node:net').createServer()
      server.listen(Number(value), '127.0.0.1', () => server.close())
    }
  `, ...ports.map(String)], { windowsHide: true, timeout: 5000, stdio: 'pipe' })
}

export function switchTrial(root, run) {
  assert.equal(dirname(root), resolve('.artifacts'))
  assert.match(root.slice(dirname(root).length + 1), /^rsi-instance-[\w-]{6}$/)
  assert.equal(realpathSync(root), root)
  const pointer = join(root, 'active.json')
  const receipt = join(root, 'update.json')
  const old = json(join(root, 'before.json'))
  const transaction = json(join(root, 'installation.json'))
  verifyDeployment(root, 'before', transaction)
  verifyDeployment(root, 'candidate', transaction)
  assert.equal(old.active, 'before')
  confirmShutdown(old)
  assert.equal(old.phase, 'before')
  assert.equal(old.loaded, join(root, 'deployments/before/jarvis/dsh/index.mjs'))
  assert.equal(json(pointer), 'before')
  writeFileSync(receipt, JSON.stringify({ status: 'switching' }), { flag: 'wx', flush: true })
  const started = []
  function verify(phase, expected) {
    verifyDeployment(root, expected, transaction)
    if (phase !== 'rollback') {
      save(receipt, { status: 'switching', phase, transaction: transaction.id })
      started.push(phase)
    }
    const result = run(phase)
    verifyDeployment(root, expected, transaction)
    assert.equal(result.phase, phase)
    confirmShutdown(result)
    assert.equal(result.active, expected)
    assert.equal(json(pointer), expected)
    assert.equal(result.loaded, join(root, 'deployments', expected, 'jarvis/dsh/index.mjs'))
    assert.equal(result.sessionId, old.sessionId)
    let history = old.turns
    for (const checkpoint of started) {
      if (checkpoint === result.phase) break
      const path = join(root, checkpoint + '.json')
      const prior = json(path)
      assert.equal(prior.sessionId, old.sessionId)
      assert.deepEqual(prior.turns.slice(0, history.length), history)
      assert.ok(prior.turns.length > history.length)
      history = prior.turns
    }
    assert.deepEqual(result.turns.slice(0, history.length), history)
    assert.ok(result.turns.length > history.length)
    assert.deepEqual(json(join(root, result.phase + '.json')), result)
    return result.phase
  }
  try {
    save(pointer, 'candidate')
    verify('candidate', 'candidate')
    const phase = verify('restart', 'candidate')
    save(receipt, { status: 'candidate-verified', phase })
  } catch (error) {
    const result = { status: 'recovery-required', error: error.message, started, transaction: transaction.id }
    const failureLog = join(root, 'rejection.json')
    try { save(failureLog, result) } catch (failure) { result.journalError = failure.message }
    try { save(receipt, result) } catch (failure) { result.receiptError = failure.message }
    try {
      for (const phase of started) {
        const path = join(root, phase + '.json')
        assert.ok(existsSync(path), 'Host shutdown and history unknown: ' + phase)
        const prior = json(path)
        assert.ok(prior.stopped === true && prior.active === 'candidate' && prior.phase === phase,
          'Host shutdown unconfirmed: ' + phase)
        assert.equal(prior.sessionId, old.sessionId)
        confirmShutdown(prior)
        assert.equal(prior.loaded, join(root, 'deployments/candidate/jarvis/dsh/index.mjs'))
      }
      save(pointer, 'before')
      result.phase = verify('rollback', 'before')
      result.status = 'rolled-back'
    } catch (failure) {
      result.recoveryError = failure.message
    }
    try {
      save(receipt, result)
    } catch (failure) {
      result.status = 'recovery-required'
      result.receiptError = [result.receiptError, failure.message].filter(Boolean).join('; ')
      try { save(failureLog, result) } catch (journalError) { result.journalError = journalError.message }
      return result
    }
  }
  return json(receipt)
}
