/** Run the installed-DSH permission suite and evaluate only evidence from this invocation. */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'
import { available } from '../jarvis/process-runtime/native-host-fixture.mjs'

const suite = 'jarvis/process-runtime/operation-permit-process.test.mjs'
const count = 147

function benchmark(directory, name) {
  const file = join(name, 'evidence.json')
  const data = JSON.parse(readFileSync(join(directory, file), 'utf8'))
  const { legacy, width, pids, events, invocations, starts, durationMs } = data
  assert.equal(typeof legacy, 'boolean')
  assert.ok([1, 3].includes(width))
  assert.ok(name.startsWith((legacy ? 'legacy-' : 'reused-') + width + '-'))
  assert.equal(new Set(pids).size, 3)
  assert.equal(invocations.length, count)
  assert.equal(Object.keys(starts).length, count)
  assert.ok(Number.isFinite(durationMs) && durationMs > 0)
  const latency = invocations.map((row, index) => {
    assert.equal(row.file, 'permit-' + index + '.txt')
    assert.equal(row.output, index + '\n')
    assert.equal(row.error, undefined)
    assert.equal(starts[row.file].length, 1)
    const elapsed = starts[row.file][0] - row.at
    assert.ok(Number.isFinite(elapsed) && elapsed > 0 && elapsed <= durationMs)
    assert.equal(row.latency, elapsed)
    return elapsed
  })
  const waitMs = latency.reduce((sum, value) => sum + value, 0)
  latency.sort((a, b) => a - b)
  const p95Ms = latency[Math.ceil(latency.length * 0.95) - 1]
  assert.equal(waitMs, data.latencyMs.total)
  assert.equal(p95Ms, data.latencyMs.p95)
  const upper = events.filter(row => row.method.startsWith('taskMaterials.permit'))
  assert.equal(upper.length, legacy ? count * 4 : 2)
  for (const id of ['management', 'root']) {
    assert.equal(upper.filter(row => row.id === id).length, legacy ? count * 2 : 1)
  }
  for (const row of upper) {
    assert.equal(row.method, legacy ? 'taskMaterials.permit' : 'taskMaterials.permitScope')
    assert.equal(row.from, 'host')
    assert.equal(row.failed, false)
    assert.ok(row.sqlite?.calls.get > 0)
  }
  for (const method of ['policy', 'authorize', 'taskMaterials.check']) {
    const calls = events.filter(row => row.id === 'development' && row.method === method)
    assert.equal(calls.length, count, method)
    assert.ok(calls.every(row => row.failed === false))
    if (method === 'policy') assert.ok(calls.every(row => row.policy === (legacy ? 'full' : 'operation')))
  }
  const phases = {}
  for (const key of ['journalMs', 'preparationMs', 'lockWaitMs', 'lockedMs']) {
    const values = invocations.map(row => row[key]).sort((a, b) => a - b)
    assert.ok(values.every(v => Number.isFinite(v) && v >= 0))
    phases[key] = { sum: values.reduce((a, b) => a + b), p95: values[Math.ceil(values.length * 0.95) - 1] }
  }
  return { file, legacy, width, phases, commands: latency.length, upperIpc: upper.length,
    upperSqlGets: upper.reduce((sum, row) => sum + row.sqlite.calls.get, 0),
    upperSqlMs: upper.reduce((sum, row) => sum + row.sqlite.elapsedMs, 0),
    durationMs, waitMs, medianMs: latency[Math.floor(latency.length / 2)], p95Ms, maxMs: latency.at(-1) }
}

async function main() {
  if (!available) throw new Error('缺少本机 DSH 安装包，请将 JARVIS_DSH_PACKAGE 设为包含 package.json 的 DSH 绝对目录。')
  if (process.platform === 'win32') throw new Error('当前验收需要可执行本机 Bash 的 macOS 或 Linux。')
  assert.equal(realpathSync('.'), dirname(dirname(import.meta.filename)), '请在当前检出的项目根目录运行。')
  assert.ok(existsSync('lib/process-runtime.js'), '缺少已构建的业务进程，请先运行 pnpm build。')
  const root = resolve('.artifacts/operation-permit-process')
  mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(join(root, 'check-'))
  process.env.JARVIS_OPERATION_PERMIT_RUN = basename(directory)
  const report = { passed: [], failed: [], skipped: [], benchmarks: [], comparisons: [], ok: false }
  const output = join(directory, 'summary.json')
  console.log('本次验收记录', output)
  try {
    const tests = run({ files: [suite], concurrency: 1 })
    tests.on('test:fail', event => report.failed.push(event.name))
    tests.on('test:pass', event => {
      if (event.skip || event.todo) report.skipped.push(event.name)
      else if (event.file && event.details.type === 'test' && resolve(event.name) !== event.file) report.passed.push(event.name)
    })
    const done = new Promise((resolve, reject) => { tests.once('end', resolve); tests.once('error', reject) })
    tests.compose(spec).pipe(process.stdout)
    await done
    const dirs = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
    for (const name of dirs.filter(name => /^(legacy|reused)-/.test(name))) report.benchmarks.push(benchmark(directory, name))
    assert.equal(report.benchmarks.length, 4, '本次必须包含新旧两种模式的串行与三路并发实测。')
    for (const width of [1, 3]) {
      const before = report.benchmarks.find(row => row.width === width && row.legacy)
      const after = report.benchmarks.find(row => row.width === width && !row.legacy)
      assert.ok(before && after)
      const comparison = { width }
      for (const key of ['upperIpc', 'durationMs', 'waitMs', 'p95Ms']) comparison[key] = [before[key], after[key]]
      comparison.improved = after.waitMs < before.waitMs && after.p95Ms < before.p95Ms
      report.comparisons.push(comparison)
    }
    console.table(report.benchmarks)
    assert.equal(report.failed.length + report.skipped.length, 0, '存在失败或跳过的验收项。')
    assert.ok(report.passed.length >= 17 && dirs.length === report.passed.length, '验收项目或独立记录不完整。')
    assert.ok(report.comparisons.every(row => row.improved), '串行、三路并发均须降低累计启动等待和 P95。已保留本轮结果。')
    report.ok = true
  } catch (error) {
    report.error = error.message
    throw error
  } finally {
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
  }
}

await main().catch(error => {
  console.error('权限复用验收失败', error.message)
  process.exitCode = 1
})
