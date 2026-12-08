import assert from 'node:assert/strict'
import test from 'node:test'
import * as metrics from './rsi-metrics.mjs'

function run(version = 'A') {
  return {
    version,
    conditions: {
      permissions: 'isolated', timeLimitMs: 5000, budgetUsd: 4, environment: 'node24',
      timing: 'end-to-end', success: 'archive verified', guardrails: 'no regressions',
      retryPolicy: 'up to three', costBasis: 'all calls', repeats: 1,
    },
    tasks: [{
      id: 'nested', source: 'archive-v1', difficulty: 'two modules', kind: 'known',
      attempts: [{
        evidence: version + '/first', outcome: 'success', elapsedMs: 100, costUsd: 1,
        human: [], script: [], regressions: 0,
      }],
    }],
  }
}

test('count interrupted and failed tries before a scripted success, without imputing costs', () => {
  const input = run()
  const [first] = input.tasks[0].attempts
  input.tasks[0].attempts = [
    { ...first, outcome: 'interrupted', costUsd: null, missing: 'billing lost', human: ['stop'] },
    { ...first, outcome: 'failed', evidence: 'A/second', elapsedMs: 200 },
    { ...first, evidence: 'A/third', script: ['proposal'] },
  ]
  const report = metrics.summarize(input)
  assert.deepEqual(report.outcomes, { success: 1, failed: 1, interrupted: 1 })
  assert.equal(report.retries, 2)
  assert.equal(report.successRate, 1 / 3)
  assert.equal(report.firstTryRate, 0)
  assert.equal(report.autonomousRate, 0)
  assert.equal(report.meanTaskMs, 400)
  assert.equal(report.totalCostUsd, null)
  assert.equal(report.tasks[0].costUsd, null)
  assert.equal(report.human, 1)
  assert.equal(report.script, 1)
  assert.deepEqual(report.tasks[0].attempts, input.tasks[0].attempts)
})

test('separate known, unseen and control tasks, preserving unknown intervention and timing', () => {
  const input = run()
  const [known] = input.tasks
  const [first] = known.attempts
  input.tasks.push(
    { ...known, kind: 'unseen', id: 'new', attempts: [
      { ...first, evidence: 'new', human: null, elapsedMs: null, missing: 'partial log' },
    ] },
    { ...known, kind: 'control', id: 'clean', attempts: [
      { ...first, evidence: 'clean', outcome: 'failed', regressions: 1 },
    ] },
  )
  const report = metrics.summarize(input)
  assert.equal(report.autonomousRate, null)
  assert.equal(report.human, null)
  assert.equal(report.meanTaskMs, null)
  assert.equal(report.totalCostUsd, 3)
  assert.equal(report.regressions, 1)
  assert.deepEqual(report.groups.unseen, { tasks: 1, solved: 1, attempts: 1, solvedRate: 1 })
  assert.equal(report.groups.control.solvedRate, 0)
  assert.equal(metrics.summarize(run()).groups.unseen.solvedRate, null)
  assert.equal(metrics.summarize(run()).autonomousRate, 1)
})

test('reject ambiguous denominators, duplicate evidence, invalid data and undeclared missing values', () => {
  for (const edit of [
    input => { input.tasks = [] },
    (_, task) => { task.attempts = [] },
    (_, task) => { task.kind = 'easy' },
    (_, task, a) => { task.attempts.push({ ...a, evidence: 'after-success' }) },
    (_, task, a) => { a.outcome = 'failed'; task.attempts.push({ ...a }) },
    (_, task, a) => { a.outcome = 'pending' },
    (_, task, a) => { a.costUsd = null },
    (_, task, a) => { delete a.costUsd },
    (_, task, a) => { a.costUsd = -1 },
    (_, task, a) => { a.regressions = 0.5 },
    (_, task, a) => { a.human = [''] },
    input => { input.conditions.repeats = 2 },
    input => { delete input.conditions.timing },
  ]) {
    const input = run()
    const [task] = input.tasks
    edit(input, task, task.attempts[0])
    assert.throws(() => metrics.summarize(input), String(edit))
  }
})

test('compare only distinct evidence under matching conditions and complete measurements', () => {
  const a = run()
  const b = run('B')
  b.tasks[0].attempts[0].elapsedMs = 78
  const match = metrics.compare(a, b)
  assert.equal(match.comparable, true)
  assert.equal(match.delta.meanTaskMs, -22)
  for (const edit of [
    r => { r.conditions.timing = 'test only' },
    r => { r.conditions.permissions = 'expanded' },
    r => { r.conditions.budgetUsd = 5 },
    r => { r.conditions.newRule = 'retry silently' },
    r => { r.tasks[0].source = 'archive-v2' },
    r => { r.tasks[0].attempts[0].evidence = 'A/first' },
    r => { Object.assign(r.tasks[0].attempts[0], { costUsd: null, missing: 'no receipt' }) },
    r => { Object.assign(r.conditions, { budgetUsd: null, missing: 'not set' }) },
  ]) {
    const other = structuredClone(b)
    edit(other)
    const result = metrics.compare(a, other)
    assert.equal(result.comparable, false, String(edit))
    assert.ok(result.reasons.length)
    assert.equal(result.delta, null)
  }
})

test('comparison counts failed attempts against each task budget and time limit', () => {
  const baseline = run()
  const other = run('B')
  const task = other.tasks[0]
  const final = task.attempts[0]
  const retry = { ...final, outcome: 'failed', evidence: 'B/failed', costUsd: 3, elapsedMs: 4900 }
  task.attempts.unshift(retry)
  assert.equal(metrics.compare(baseline, other).comparable, true)
  for (const [key, value, reason] of [['costUsd', 3.01, 'budgetUsd'], ['elapsedMs', 4901, 'timeLimitMs']]) {
    const over = structuredClone(other)
    over.tasks[0].attempts[0][key] = value
    for (const pair of [[baseline, over], [over, baseline]]) {
      const result = metrics.compare(...pair)
      assert.equal(result.comparable, false, 'Overrun: ' + key)
      assert.equal(result.delta, null)
      assert.ok(result.reasons.some(entry => entry.includes(reason)))
    }
    assert.equal(metrics.summarize(over).attemptCount, 2)
  }
})

test('compare decimal attempt amounts exactly even when a tiny retry rounds away', () => {
  for (const [limit, field] of [['budgetUsd', 'costUsd'], ['timeLimitMs', 'elapsedMs']]) {
    for (const [maximum, first, last, extra] of [
      [4, 3, 1, 1e-15],
      [0.3, 0.1, 0.2, 1e-18],
      [3e-8, 1e-8, 2e-8, Number.MIN_VALUE],
      [3e21, 1e21, 2e21, 1],
    ]) {
      const a = run()
      const b = run('B')
      a.conditions[limit] = b.conditions[limit] = maximum
      a.tasks[0].attempts[0][field] = maximum
      const attempts = b.tasks[0].attempts
      attempts[0][field] = last
      attempts.unshift({ ...attempts[0], evidence: 'B/failed', outcome: 'failed', [field]: first })
      assert.equal(metrics.compare(a, b).comparable, true)
      attempts.unshift({ ...attempts[0], evidence: 'B/stopped', outcome: 'interrupted', [field]: extra })
      assert.deepEqual(metrics.compare(a, b), {
        comparable: false, reasons: ['exceeded ' + limit], delta: null,
      }, field + ' over ' + maximum)
    }
  }
})

test('decimal totals and deltas preserve equal payments and genuine small differences', () => {
  const a = run()
  const b = run('B')
  Object.assign(a.tasks[0].attempts[0], { costUsd: 0.3, elapsedMs: 0.3 })
  const attempts = b.tasks[0].attempts
  Object.assign(attempts[0], { costUsd: 0.2, elapsedMs: 0.2 })
  attempts.unshift({ ...attempts[0], outcome: 'failed', evidence: 'B/failed', costUsd: 0.1, elapsedMs: 0.1 })
  const report = metrics.summarize(b)
  assert.equal(report.totalCostUsd, 0.3)
  assert.equal(report.tasks[0].elapsedMs, 0.3)
  assert.equal(metrics.compare(a, b).delta.totalCostUsd, 0)
  assert.equal(metrics.compare(a, b).delta.meanTaskMs, 0)
  attempts.unshift({ ...attempts[0], evidence: 'B/extra', costUsd: 1e-25, elapsedMs: 1e-25 })
  assert.equal(metrics.compare(a, b).delta.totalCostUsd, 1e-25)
  assert.equal(metrics.compare(b, a).delta.meanTaskMs, -1e-25)
})

test('command reads one or two JSON ledgers and emits reproducible reports or a refusal', async t => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'rsi-metrics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'trial.json')
  writeFileSync(file, JSON.stringify(run()))
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'rsi-metrics.mjs'), ...args]))
  assert.equal(cli(file).attemptCount, 1)
  assert.deepEqual(cli(file, file), { comparable: false, reasons: ['reused evidence'], delta: null })
})

test('CLI accepts equivalent decimal notation and refuses lossy JSON measurements and limits', async t => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'rsi-decimal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'trial.json')
  const baseline = join(dir, 'baseline.json')
  writeFileSync(baseline, JSON.stringify(run()))
  function cli(field, raw, compare = true) {
    const ledger = JSON.stringify(run('B')).replace(new RegExp('"' + field + '":[0-9]+'), '"' + field + '":' + raw)
    writeFileSync(file, ledger)
    return spawnSync(process.execPath, [join(import.meta.dirname, 'rsi-metrics.mjs'),
      ...(compare ? [baseline] : []), file], { encoding: 'utf8', timeout: 3000 })
  }
  for (const raw of ['0.30', '30E-2', '0.003e+02']) {
    const result = cli('costUsd', raw, false)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).totalCostUsd, 0.3)
  }
  for (const [key, raw] of [['costUsd', '0.30000000000000001'], ['elapsedMs', '1e-325'],
    ['budgetUsd', '4.0000000000000001'], ['timeLimitMs', '5000.0000000000001'],
    ['costUsd', '1e-99999999999999'], ['elapsedMs', '1e99999999999999']]) {
    const result = cli(key, raw)
    assert.equal(result.status, 1, key + '=' + raw)
    assert.match(result.stderr, new RegExp('Invalid decimal precision: ' + key))
    assert.equal(result.stdout, '')
  }
})

test('no-change controls cannot inflate autonomous repair rate', () => {
  const input = run()
  const [known] = input.tasks
  const [a] = known.attempts
  known.kind = 'control'
  assert.equal(metrics.summarize(input).autonomousRate, null)
  input.tasks.push({ ...known, id: 'fix', kind: 'known', attempts: [
    { ...a, outcome: 'failed', evidence: 'another' },
  ] })
  assert.equal(metrics.summarize(input).autonomousRate, 0)
  const other = structuredClone(input)
  other.version = 'B'
  for (const task of other.tasks) task.attempts[0].evidence += '-B'
  assert.equal(metrics.compare(input, other).comparable, true)
})
