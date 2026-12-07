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

// Only normalize text here. A JSON exponent can be arbitrarily large and must
// never determine the size of a BigInt or a padded string.
function decimal(source) {
  const [mantissa, exponent = '0'] = source.split(/e/i)
  const [whole, fraction = ''] = mantissa.replace(/^-/, '').split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  if (!digits) return { digits: '0', power: 0 }
  let end = digits.length
  while (digits[end - 1] === '0') end--
  return { digits: digits.slice(0, end), power: Number(exponent) - fraction.length + (digits.length - end) }
}

function readMeasurement(key, value, context) {
  if (typeof value === 'number' && ['costUsd', 'elapsedMs', 'budgetUsd', 'timeLimitMs'].includes(key)) {
    assert.ok(amount(value) && isDeepStrictEqual(decimal(context.source), decimal(String(value))),
      'Invalid decimal precision: ' + key)
  }
  return value
}

function total(values) {
  return values.includes(null) ? null : values.reduce((a, b) => a + b, 0)
}

// Finite validated Numbers have a bounded decimal range. Use a common unit
// even for subnormal values and round only when returning a report number.
const unitPower = decimal(String(Number.MIN_VALUE)).power

function units(value) {
  const { digits, power } = decimal(String(value))
  return BigInt(digits) * 10n ** BigInt(power - unitPower)
}

function measured(attempts, field) {
  let sum = 0n
  for (const attempt of attempts) {
    if (attempt[field] === null) return null
    sum += units(attempt[field])
  }
  return sum
}

function reportNumber(sum, divisor = 1) {
  if (sum === null) return null
  if (divisor === 1) return Number(sum + 'e' + unitPower)
  // Divide before conversion so averaging large finite durations cannot overflow.
  const guard = 20
  const quotient = sum * 10n ** BigInt(guard) / BigInt(divisor)
  return Number(quotient + 'e' + (unitPower - guard))
}

function taskResult(task) {
  const { attempts } = task
  const success = attempts.at(-1).outcome === 'success'
  return {
    ...task, success,
    elapsedMs: reportNumber(measured(attempts, 'elapsedMs')),
    costUsd: reportNumber(measured(attempts, 'costUsd')),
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
    meanTaskMs: reportNumber(measured(attempts, 'elapsedMs'), tasks.length),
    totalCostUsd: reportNumber(measured(attempts, 'costUsd')),
    human: total(tasks.map(t => t.human)),
    script: total(tasks.map(t => t.script)),
  }
}

function exceedsLimit(attempts, field, maximum) {
  const spent = measured(attempts, field)
  return maximum !== null && spent !== null && spent > units(maximum)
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
  // Limits apply to the complete task, including failed and interrupted attempts.
  for (const [limit, field] of [['budgetUsd', 'costUsd'], ['timeLimitMs', 'elapsedMs']]) {
    const exceeded = [a, b].some(report => report.tasks.some(task =>
      exceedsLimit(task.attempts, field, report.conditions[limit])))
    if (exceeded) reasons.push('exceeded ' + limit)
  }
  const delta = {}
  for (const key of ['successRate', 'solvedRate', 'firstTryRate', 'autonomousRate',
    'human', 'script', 'regressions', 'retries']) {
    if (a[key] === null || b[key] === null) reasons.push('missing ' + key)
    else delta[key] = b[key] - a[key]
  }
  for (const [key, field, divisor] of [['meanTaskMs', 'elapsedMs', a.taskCount], ['totalCostUsd', 'costUsd', 1]]) {
    const sum = report => measured(report.tasks.flatMap(task => task.attempts), field)
    if (a[key] === null || b[key] === null) reasons.push('missing ' + key)
    else delta[key] = reportNumber(sum(b) - sum(a), divisor)
  }
  return { comparable: !reasons.length, reasons, delta: reasons.length ? null : delta }
}

if (import.meta.main) {
  const { readFileSync } = await import('node:fs')
  const files = process.argv.slice(2)
  assert.ok(files.length === 1 || files.length === 2, 'node scripts/rsi-metrics.mjs <before.json> [after.json]')
  const [before, after] = files.map(file => JSON.parse(readFileSync(file, 'utf8'), readMeasurement))
  console.log(JSON.stringify(files.length === 1 ? summarize(before) : compare(before, after), null, 2))
}
