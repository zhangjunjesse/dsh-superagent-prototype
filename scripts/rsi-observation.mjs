import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { run } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

// Only reviewed local tests may be repeated. Never interpret a log, title or CLI argument as a command.
const scenarios = new Map([
  ['metrics', 'scripts/rsi-metrics.test.mjs'],
  ['worker', 'scripts/rsi-worker.test.mjs'],
  ['operation-logs', 'jarvis/operation-logs/operation-logs.test.mjs'],
])
const sha = data => createHash('sha256').update(data).digest('hex')
const ledger = resolve('.artifacts/rsi-observations')
const checkout = dirname(dirname(fileURLToPath(import.meta.url)))

function inputs(scenario) {
  assert.equal(realpathSync('.'), checkout, 'Run the observer from its own checkout')
  const file = scenarios.get(scenario)
  assert.ok(file, 'Unknown observation scenario')
  const dirs = scenario === 'operation-logs' ? ['jarvis/operation-logs', 'jarvis/process-runtime'] : ['scripts']
  const paths = dirs.flatMap(dir => readdirSync(dir).filter(name => name.endsWith('.mjs')).map(name => dir + '/' + name))
  if (scenario === 'operation-logs') paths.push('jarvis/config.mjs')
  assert.ok(paths.includes(file), 'Scenario is not available in this checkout')
  const files = paths.sort().map(path => {
    assert.ok(lstatSync(path).isFile() && realpathSync(path) === resolve(path), 'Expected local source files')
    return [path, sha(readFileSync(path))]
  })
  return { digest: sha(JSON.stringify([process.version, process.platform, files])),
    testHash: files.find(([name]) => name === file)[1] }
}

function collect(stream, scenario, before = inputs(scenario)) {
  const file = resolve(scenarios.get(scenario))
  const started = new Date().toISOString()
  const cases = []
  const names = new Set()
  let summary
  let invalid = false
  function note(event, passed) {
    if (event.entryFile !== file) return
    if (event.details.type !== 'test' || event.file !== file || event.skip || event.todo ||
      resolve(event.name) === file || names.has(event.name)) invalid = true
    names.add(event.name)
    const item = { name: event.name, line: event.line, column: event.column, passed }
    if (!passed) {
      const error = event.details.error?.cause
      if (error?.code !== 'ERR_ASSERTION' || error.name !== 'AssertionError' ||
        typeof error.operator !== 'string' || event.details.error.failureType !== 'testCodeFailure') invalid = true
      // Assertion text may contain user data. Keep only its signature, never the values.
      item.signature = sha(JSON.stringify([error?.code, error?.operator, error?.message, error?.stack?.split('\n    at ')[1]]))
    }
    cases.push(item)
  }
  stream.on('test:pass', event => note(event, true))
  stream.on('test:fail', event => note(event, false))
  stream.on('test:summary', event => {
    if (event.file === file) summary = event
  })
  return () => {
    const after = inputs(scenario)
    const counts = summary?.counts
    const failed = cases.filter(item => !item.passed)
    const complete = !invalid && before.digest === after.digest && cases.length > 0 && counts?.tests === cases.length &&
      counts.failed === failed.length && counts.passed + counts.failed === counts.tests &&
      !counts.cancelled && !counts.skipped && !counts.todo && summary.success === (failed.length === 0)
    return { started, before: before.digest, after: after.digest, testHash: before.testHash,
      complete, cases, counts, elapsedMs: summary?.duration_ms }
  }
}

async function execute(scenario) {
  const before = inputs(scenario)
  const stream = run({ files: [scenarios.get(scenario)], concurrency: 1, timeout: 30000 })
  const finish = collect(stream, scenario, before)
  for await (const event of stream) { /* Consume the test runner without printing user data. */ }
  return finish()
}

const inventoryOf = attempt => attempt.cases.map(({ name, line, column }) => [name, line, column])

function decision(attempts, target) {
  if (attempts.some(a => !a.complete)) return { status: 'inconclusive', selected: null }
  const [first, again] = attempts
  if (target && !first.cases.some(item => item.name === target.name)) return { status: 'inconclusive', selected: null }
  if (!again) return { status: 'clean', selected: null }
  if (first.after !== again.before || !isDeepStrictEqual(inventoryOf(first), inventoryOf(again))) {
    return { status: 'inconclusive', selected: null }
  }
  // Prefer the first repeatable failure in declaration order. Keep all other findings in the receipt.
  const repeated = first.cases.find((item, index) => !item.passed && item.signature === again.cases[index].signature &&
    (!target || (item.name === target.name && item.signature === target.signature)))
  return repeated ? { status: 'reproduced', selected: repeated } : { status: 'not-reproduced', selected: null }
}

function directory() {
  for (const path of [resolve('.artifacts'), ledger]) {
    if (!existsSync(path)) mkdirSync(path, { recursive: true })
    assert.ok(lstatSync(path).isDirectory() && realpathSync(path) === path)
  }
}

async function assess(scenario, source, first, prior) {
  const attempts = first ? [first] : []
  if (first?.complete && first.counts.failed) attempts.push(await execute(scenario))
  const target = prior?.target ?? prior?.selected
  const inventory = prior ? prior.inventory : inventoryOf(first)
  const { status, selected } = first && isDeepStrictEqual(inventoryOf(first), inventory)
    ? decision(attempts, target) : { status: 'inconclusive', selected: null }
  const file = scenarios.get(scenario)
  const record = { run: randomUUID(), source, scenario, file, previous: prior?.id, target, status, attempts,
    inventory, testHash: prior ? prior.testHash : first.testHash,
    unavailable: first ? undefined : 'Original test source missing or changed',
    selected: selected && { file, name: selected.name, line: selected.line, signature: selected.signature,
      reason: 'Same assertion failed twice on unchanged local sources' } }
  const id = sha(JSON.stringify(record))
  directory()
  writeFileSync(join(ledger, id + '.json'), JSON.stringify({ id, ...record }), { flag: 'wx', flush: true })
  return { id, ...record }
}

export function watchDevelopment(stream, files) {
  const tracked = [...scenarios].filter(([, file]) => files.includes(file))
    .map(([scenario]) => [scenario, collect(stream, scenario)])
  return async () => {
    const reports = []
    for (const [scenario, finish] of tracked) reports.push(await assess(scenario, 'development', finish()))
    return reports
  }
}

export async function observeScenario(scenario) {
  assert.ok(scenarios.has(scenario), 'Unknown observation scenario')
  return assess(scenario, 'scenario', await execute(scenario))
}

export async function recheck(id) {
  assert.equal(realpathSync('.'), checkout, 'Run the observer from its own checkout')
  assert.match(id, /^[a-f0-9]{64}$/)
  directory()
  const path = join(ledger, id + '.json')
  assert.ok(lstatSync(path).isFile() && realpathSync(path) === path)
  const { id: recorded, ...record } = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(recorded === id && sha(JSON.stringify(record)) === id, 'Observation changed')
  assert.ok(scenarios.has(record.scenario) && scenarios.get(record.scenario) === record.file)
  const first = existsSync(record.file) && inputs(record.scenario).testHash === record.testHash
    ? await execute(record.scenario) : undefined
  return assess(record.scenario, record.source, first, { id, ...record })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, value, ...extra] = process.argv.slice(2)
  if (mode === '--development' && value === undefined) {
    const files = [...scenarios.values()]
    for (const scenario of scenarios.keys()) inputs(scenario)
    const stream = run({ files, concurrency: 1, timeout: 30000 })
    const finish = watchDevelopment(stream, files)
    for await (const event of stream) {
      if (event.type === 'test:fail') process.exitCode = 1
    }
    const reports = await finish()
    console.log(JSON.stringify(reports))
    if (reports.some(report => report.status !== 'clean')) process.exitCode = 1
  } else {
    assert.ok(['--scenario', '--recheck'].includes(mode) && value && !extra.length)
    const result = await (mode === '--scenario' ? observeScenario(value) : recheck(value))
    console.log(JSON.stringify(result))
    if (result.status !== 'clean') process.exitCode = 1
  }
}
