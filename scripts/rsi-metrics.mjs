import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

const text = value => typeof value === 'string' && value.trim().length > 0
const amount = value => Number.isFinite(value) && value >= 0
const stages = value => Array.isArray(value) && value.every(text)
const conditions = {
  permissions: text, environment: text, timing: text, success: text, guardrails: text,
  retryPolicy: text, costBasis: text, timeLimitMs: v => amount(v) && v > 0,
  budgetUsd: amount, repeats: v => Number.isSafeInteger(v) && v > 0,
}

function validateFields(record, fields) {
  for (const [key, valid] of Object.entries(fields)) {
    if (record[key] === null) assert.ok(text(record.missing), 'Explain missing ' + key)
    else assert.ok(valid(record[key]), 'Invalid ' + key)
  }
}

function validate(input) {
  assert.ok(text(input.version) && Array.isArray(input.tasks) && input.tasks.length)
  validateFields(input.conditions, conditions)
  const seen = new Set()
  const samples = new Map()
  for (const task of input.tasks) {
    const { id, source, difficulty, kind, attempts } = task
    assert.ok(text(id) && text(source) && text(difficulty) && kinds.includes(kind))
    const sample = samples.get(id) ?? { source, difficulty, kind, count: 0 }
    assert.ok(sample.source === source && sample.difficulty === difficulty && sample.kind === kind)
    sample.count++
    samples.set(id, sample)
    assert.ok(Array.isArray(attempts) && attempts.length)
    for (const [index, a] of attempts.entries()) {
      assert.ok(text(a.evidence) && !seen.has(a.evidence), 'Missing or repeated evidence')
      seen.add(a.evidence)
      assert.ok(['success', 'failed', 'interrupted'].includes(a.outcome))
      assert.ok(a.outcome !== 'success' || index === attempts.length - 1, 'Retry after success')
      validateFields(a, {
        elapsedMs: amount, costUsd: amount, human: stages, script: stages,
        regressions: v => Number.isSafeInteger(v) && v >= 0,
      })
    }
  }
  if (input.conditions.repeats !== null) {
    for (const sample of samples.values()) assert.equal(sample.count, input.conditions.repeats)
  }
}

function total(values) {
  return values.includes(null) ? null : values.reduce((a, b) => a + b, 0)
}

function taskResult(task) {
  const { attempts } = task
  const success = attempts.at(-1).outcome === 'success'
  return {
    ...task, success,
    elapsedMs: total(attempts.map(a => a.elapsedMs)),
    costUsd: total(attempts.map(a => a.costUsd)),
    human: total(attempts.map(a => a.human?.length ?? null)),
    script: total(attempts.map(a => a.script?.length ?? null)),
  }
}

const kinds = ['known', 'unseen', 'control']

function group(tasks) {
  const solved = tasks.filter(t => t.success).length
  return {
    tasks: tasks.length, solved, attempts: tasks.flatMap(t => t.attempts).length,
    solvedRate: tasks.length ? solved / tasks.length : null,
  }
}

export function summarize(input) {
  validate(input)
  const tasks = input.tasks.map(taskResult)
  const attempts = tasks.flatMap(task => task.attempts)
  const outcomes = { success: 0, failed: 0, interrupted: 0 }
  for (const attempt of attempts) outcomes[attempt.outcome]++
  const elapsedMs = total(tasks.map(t => t.elapsedMs))
  const repairs = tasks.filter(t => t.kind !== 'control')
  return {
    version: input.version, conditions: input.conditions, tasks, outcomes, retries: attempts.length - tasks.length,
    taskCount: tasks.length, attemptCount: attempts.length, solvedRate: group(tasks).solvedRate,
    successRate: outcomes.success / attempts.length,
    firstTryRate: tasks.filter(t => t.attempts[0].outcome === 'success').length / tasks.length,
    groups: Object.fromEntries(kinds.map(kind => [kind, group(tasks.filter(t => t.kind === kind))])),
    regressions: total(attempts.map(a => a.regressions)),
    autonomousRate: !repairs.length || repairs.some(t => t.human === null || t.script === null) ? null
      : repairs.filter(t => t.success && t.human === 0 && t.script === 0).length / repairs.length,
    meanTaskMs: elapsedMs === null ? null : elapsedMs / tasks.length,
    totalCostUsd: total(tasks.map(t => t.costUsd)),
    human: total(tasks.map(t => t.human)),
    script: total(tasks.map(t => t.script)),
  }
}

// Descriptive differences only. Matching metadata does not establish evidence provenance.
export function compare(before, after) {
  const a = summarize(before)
  const b = summarize(after)
  const reasons = []
  const fields = new Set([...Object.keys(a.conditions), ...Object.keys(b.conditions)])
  for (const key of fields) {
    if (a.conditions[key] == null || !isDeepStrictEqual(a.conditions[key], b.conditions[key])) {
      reasons.push('conditions.' + key)
    }
  }
  const samples = report => report.tasks.map(({ id, source, difficulty, kind }) => ({ id, source, difficulty, kind }))
  if (!isDeepStrictEqual(samples(a), samples(b))) reasons.push('samples')
  const evidence = report => report.tasks.flatMap(t => t.attempts.map(attempt => attempt.evidence))
  const prior = new Set(evidence(a))
  if (evidence(b).some(file => prior.has(file))) reasons.push('reused evidence')
  const delta = {}
  for (const key of ['successRate', 'solvedRate', 'firstTryRate', 'autonomousRate', 'meanTaskMs',
    'totalCostUsd', 'human', 'script', 'regressions', 'retries']) {
    if (a[key] === null || b[key] === null) reasons.push('missing ' + key)
    else delta[key] = b[key] - a[key]
  }
  return { comparable: !reasons.length, reasons, delta: reasons.length ? null : delta }
}

if (import.meta.main) {
  const { readFileSync } = await import('node:fs')
  const files = process.argv.slice(2)
  assert.ok(files.length === 1 || files.length === 2, 'node scripts/rsi-metrics.mjs <before.json> [after.json]')
  const [before, after] = files.map(file => JSON.parse(readFileSync(file, 'utf8')))
  console.log(JSON.stringify(files.length === 1 ? summarize(before) : compare(before, after), null, 2))
}
