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
