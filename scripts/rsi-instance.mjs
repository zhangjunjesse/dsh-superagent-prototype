import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { packageEntries } from './rsi-archive.mjs'
import { verifyMetricsRelease } from './rsi-metrics-release.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const metricsFile = 'scripts/rsi-metrics.mjs'

export function metricsProbeRequest() {
  const conditions = { permissions: 'isolated', environment: 'installed-DSH', timing: 'end-to-end',
    success: 'completed', guardrails: 'no regressions', retryPolicy: 'one retry', costBasis: 'all attempts',
    timeLimitMs: 1000, budgetUsd: 0.3, repeats: 1 }
  const attempt = (evidence, outcome, elapsedMs, costUsd) =>
    ({ evidence, outcome, elapsedMs, costUsd, human: [], script: [], regressions: 0 })
  const ledger = (version, attempts) => JSON.stringify({ version, conditions, tasks: [
    { id: 'budget-boundary', source: 'isolated-release', difficulty: 'one retry', kind: 'known', attempts },
  ] })
  return {
    before: ledger('A', [attempt('A/1', 'success', 50, 0.3)]),
    after: ledger('B', [attempt('B/1', 'failed', 7, 0.1), attempt('B/2', 'success', 10, 0.2)]),
  }
}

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

function readPackageEntries(record, stage) {
  const source = join(record.dir, stage)
  const names = readdirSync(source).filter(name => name.endsWith('.tgz'))
  assert.equal(names.length, 1)
  const bytes = readFileSync(join(source, names[0]))
  assert.equal(sha(bytes), stage === 'before' ? record.baseArchive : record.candidateArchive)
  const entries = packageEntries(bytes)
  assert.equal(entries.size, record[stage].count)
  return entries
}

// This entry creates a new local install only. Never target an existing DSH profile.
export function installTrial(record) {
  const metrics = record.kind === 'metrics-v1-trial'
  if (metrics) {
    assert.equal(record.status, 'staged-for-trial')
    assert.notEqual(record.baseArchive, record.candidateArchive)
  } else {
    assert.equal(record.status, 'applied')
    assert.equal(record.candidateArchive, record.writtenArchive)
  }
  const receipt = readFileSync(join(record.dir, 'result.json'))
  assert.deepEqual(JSON.parse(receipt), record)
  assert.equal(realpathSync(resolve('.artifacts')), resolve('.artifacts'))
  const verified = metrics ? verifyMetricsRelease(record) : undefined
  const root = mkdtempSync(resolve('.artifacts/rsi-instance-'))
  assert.equal(realpathSync(root), root)
  for (const stage of ['before', 'candidate']) {
    const entries = verified ? verified[stage] : readPackageEntries(record, stage)
    for (const [name, contents] of entries) {
      const path = join(root, 'deployments', stage, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, contents, { flag: 'wx' })
    }
    verifyDeployment(root, stage, record.transaction)
  }
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction')
  const installation = { ...record.transaction }
  if (metrics) installation.trial = { id: randomUUID(), kind: record.kind, evidence: record.evidence, releaseDigest: sha(receipt) }
  save(join(root, 'installation.json'), installation)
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

function assertTrialRoot(root) {
  assert.equal(dirname(root), resolve('.artifacts'))
  assert.match(root.slice(dirname(root).length + 1), /^rsi-instance-[\w-]{6}$/)
  assert.equal(realpathSync(root), root)
}

export function launchTrialHost(root, phase) {
  assertTrialRoot(root)
  assert.ok(['before', 'candidate', 'restart', 'rollback'].includes(phase))
  const installation = json(join(root, 'installation.json'))
  const active = ['before', 'rollback'].includes(phase) ? 'before' : 'candidate'
  assert.equal(json(join(root, 'active.json')), active)
  verifyDeployment(root, active, installation)
  const launchId = randomUUID()
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'rsi-instance.host.mjs'), root, phase, launchId], {
    timeout: 25000, windowsHide: true, encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.error?.message ?? child.stderr)
  const bytes = readFileSync(join(root, phase + '.json'))
  const report = JSON.parse(bytes)
  assert.equal(report.pid, child.pid)
  if (installation.trial) {
    assert.equal(report.launchId, launchId, 'Mismatched launch identity')
    assert.equal(report.installationId, installation.trial.id, 'Mismatched installation identity')
    const stamp = { launchId, pid: child.pid, installationId: installation.trial.id, reportDigest: sha(bytes) }
    writeFileSync(join(root, phase + '.launch.json'), JSON.stringify(stamp),
      { flag: 'wx', flush: true })
  }
  return report
}

function verifyLaunch(root, report, installationId) {
  const { launchId, pid } = report
  assert.equal(report.installationId, installationId, 'Mismatched installation identity')
  const { reportDigest, ...stamp } = json(join(root, report.phase + '.launch.json'))
  assert.deepEqual(stamp, { launchId, pid, installationId }, 'Mismatched launch identity')
  const bytes = readFileSync(join(root, report.phase + '.json'))
  assert.equal(sha(bytes), reportDigest, 'Host receipt changed after launch')
  assert.deepEqual(JSON.parse(bytes), report, 'Host receipt changed after reading')
}

function verifyObservation(root, report, active, evidence) {
  const { observation } = report
  assert.deepEqual(observation?.request, metricsProbeRequest(), 'Changed metrics probe input')
  const sha256 = active === 'before' ? evidence.originalDigest : evidence.candidateDigest
  assert.deepEqual(observation.modules, [{ path: join(root, 'deployments', active, metricsFile), sha256 }], 'Unexpected loaded metrics module')
  const expected = active === 'before' ? { comparable: false, reasons: ['exceeded budgetUsd'], delta: null }
    : { comparable: true, reasons: [], delta: { solvedRate: 0, successRate: -0.5, firstTryRate: -1,
      autonomousRate: 0, human: 0, script: 0, regressions: 0, retries: 1, meanTaskMs: -33, totalCostUsd: 0 } }
  assert.deepEqual(observation.response, { status: 200, body: expected }, 'Unexpected installed metrics observation')
}

function verifyStoppedHost(root, report, phase, active) {
  assert.equal(report.phase, phase)
  confirmShutdown(report)
  assert.equal(report.active, active)
  assert.equal(report.loaded, join(root, 'deployments', active, 'jarvis/dsh/index.mjs'))
}

export function switchTrial(root, run, { afterVerify } = {}) {
  assertTrialRoot(root)
  const pointer = join(root, 'active.json')
  const receipt = join(root, 'update.json')
  const old = json(join(root, 'before.json'))
  const transaction = json(join(root, 'installation.json'))
  if (transaction.trial) assert.equal(run, undefined, 'Metrics trials require the installed host launcher')
  verifyDeployment(root, 'before', transaction)
  verifyDeployment(root, 'candidate', transaction)
  verifyStoppedHost(root, old, 'before', 'before')
  if (transaction.trial) {
    verifyObservation(root, old, 'before', transaction.trial.evidence)
    verifyLaunch(root, old, transaction.trial.id)
  }
  assert.equal(json(pointer), 'before')
  writeFileSync(receipt, JSON.stringify({ status: 'switching' }), { flag: 'wx', flush: true })
  const started = []
  function verify(phase, expected) {
    verifyDeployment(root, expected, transaction)
    if (phase !== 'rollback') {
      save(receipt, { status: 'switching', phase, transaction: transaction.id })
      started.push(phase)
    }
    const result = run ? run(phase) : launchTrialHost(root, phase)
    verifyDeployment(root, expected, transaction)
    verifyStoppedHost(root, result, phase, expected)
    assert.equal(json(pointer), expected)
    assert.equal(result.sessionId, old.sessionId)
    let history = old.turns
    for (const checkpoint of started) {
      if (checkpoint === result.phase) break
      const path = join(root, checkpoint + '.json')
      const prior = json(path)
      if (transaction.trial) verifyLaunch(root, prior, transaction.trial.id)
      assert.equal(prior.sessionId, old.sessionId)
      assert.deepEqual(prior.turns.slice(0, history.length), history)
      assert.ok(prior.turns.length > history.length)
      history = prior.turns
    }
    assert.deepEqual(result.turns.slice(0, history.length), history)
    assert.ok(result.turns.length > history.length)
    assert.deepEqual(json(join(root, result.phase + '.json')), result)
    if (transaction.trial) {
      verifyLaunch(root, result, transaction.trial.id)
      verifyObservation(root, result, expected, transaction.trial.evidence)
    }
    afterVerify?.(phase, structuredClone(result))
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
        if (transaction.trial) verifyLaunch(root, prior, transaction.trial.id)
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

function verifyRollbackCheckpoint(root, phase, active, trial, previous) {
  const report = json(join(root, phase + '.json'))
  assert.equal(report.phase, phase)
  verifyLaunch(root, report, trial.id)
  verifyStoppedHost(root, report, phase, active)
  verifyObservation(root, report, active, trial.evidence)
  const history = previous?.turns ?? []
  assert.equal(report.turns.length, history.length + 1, 'Incomplete trial history')
  assert.deepEqual(report.turns.slice(0, -1), history, 'Changed trial history')
  if (previous) assert.equal(report.sessionId, previous.sessionId, 'Different trial session')
  return report
}

export function rollbackTrial(root, releaseRecord) {
  assertTrialRoot(root)
  const { trial, ...transaction } = json(join(root, 'installation.json'))
  assert.equal(trial?.kind, 'metrics-v1-trial')
  assert.equal(releaseRecord.kind, trial.kind)
  assert.equal(releaseRecord.status, 'staged-for-trial')
  const staged = readFileSync(join(releaseRecord.dir, 'result.json'))
  assert.deepEqual(JSON.parse(staged), releaseRecord, 'Different staged receipt')
  assert.deepEqual(transaction, releaseRecord.transaction, 'Different staged transaction')
  assert.deepEqual(trial.evidence, releaseRecord.evidence, 'Different staged delivery')
  if (trial.releaseDigest === undefined) {
    // Older installations recorded the transaction trees and delivery, before the full receipt was pinned.
    verifyMetricsRelease(releaseRecord)
  } else {
    assert.equal(sha(staged), trial.releaseDigest, 'Different staged release')
  }

  const receipt = join(root, 'rollback-operation.json')
  const pointer = join(root, 'active.json')
  const identity = { transaction: transaction.id, installationId: trial.id }
  // A crash or failed final write leaves an explicit unresolved operation and blocks a second launch.
  writeFileSync(receipt, JSON.stringify({ ...identity, status: 'recovery-required', error: 'Rollback completion unconfirmed' }),
    { flag: 'wx', flush: true })
  try {
    const activation = json(join(root, 'update.json'))
    assert.deepEqual(activation, { status: 'candidate-verified', phase: 'restart' }, 'Candidate was not verified')
    assert.equal(json(pointer), 'candidate', 'Candidate is not selected')
    assert.ok(!existsSync(join(root, 'rejection.json')), 'Installation has a rejected update')
    assert.ok(!existsSync(join(root, 'rollback.json')) && !existsSync(join(root, 'rollback.launch.json')),
      'Installation already has rollback evidence')
    for (const stage of ['before', 'candidate']) verifyDeployment(root, stage, transaction)
    const before = verifyRollbackCheckpoint(root, 'before', 'before', trial)
    const candidate = verifyRollbackCheckpoint(root, 'candidate', 'candidate', trial, before)
    const restart = verifyRollbackCheckpoint(root, 'restart', 'candidate', trial, candidate)
    assert.equal(realpathSync(join(root, 'home/profiles/rsi-isolated/node_modules/dsh-superagent')),
      join(root, 'deployments', 'candidate'), 'Different candidate installation')
    save(pointer, 'before')
    launchTrialHost(root, 'rollback')
    verifyRollbackCheckpoint(root, 'rollback', 'before', trial, restart)
    for (const prior of [before, candidate, restart]) {
      assert.deepEqual(json(join(root, prior.phase + '.json')), prior, 'Prior host receipt changed during rollback')
      verifyLaunch(root, prior, trial.id)
    }
    assert.deepEqual(json(join(root, 'update.json')), activation)
    for (const stage of ['before', 'candidate']) verifyDeployment(root, stage, transaction)
    assert.equal(json(pointer), 'before')
    save(receipt, { ...identity, status: 'rolled-back', phase: 'rollback' })
  } catch (error) {
    save(receipt, { ...identity, status: 'recovery-required', error: error.message })
  }
  return json(receipt)
}
