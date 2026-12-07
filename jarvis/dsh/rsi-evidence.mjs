import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Only reviewed local tests may be repeated. Never interpret a log, title or CLI argument as a command.
export const scenarios = new Map([
  ['metrics', 'scripts/rsi-metrics.test.mjs'],
  ['worker', 'scripts/rsi-worker.test.mjs'],
  ['operation-logs', 'jarvis/operation-logs/operation-logs.test.mjs'],
])
export const sha = data => createHash('sha256').update(data).digest('hex')

// A run owns its receipt. Finishing an older run cannot publish over a newer one.
export function developmentHead(root, scenario) {
  assert.ok(scenarios.has(scenario))
  function read(name) {
    const path = resolve(root, '.artifacts/rsi-development', name)
    const stat = lstatSync(path)
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 128 && realpathSync(path) === path)
    return readFileSync(path, 'utf8')
  }
  const run = read(scenario + '.current')
  assert.match(run, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const id = read(run + '.receipt')
  assert.match(id, /^[0-9a-f]{64}$/)
  return { run, id }
}

export function observationInputs(root, scenario, capture) {
  const file = scenarios.get(scenario)
  assert.ok(file, 'Unknown observation scenario')
  const dirs = scenario === 'operation-logs' ? ['jarvis/operation-logs', 'jarvis/process-runtime'] : ['scripts']
  const paths = dirs.flatMap(dir => readdirSync(join(root, dir)).filter(name => name.endsWith('.mjs')).map(name => dir + '/' + name))
  if (scenario === 'operation-logs') paths.push('jarvis/config.mjs')
  assert.ok(paths.includes(file), 'Scenario is not available in this checkout')
  const files = paths.sort().map(path => {
    const stat = lstatSync(join(root, path))
    assert.ok(stat.isFile() && realpathSync(join(root, path)) === resolve(root, path), 'Expected local source files')
    const share = capture?.paths.includes(path)
    if (share) assert.ok(stat.nlink === 1 && stat.size > 0 && stat.size <= 128 * 1024, 'Invalid or linked research input')
    const bytes = readFileSync(join(root, path))
    const digest = sha(bytes)
    if (share) {
      const content = bytes.toString('utf8')
      assert.ok(sha(content) === digest && !content.includes('\0'), 'Expected UTF-8 source')
      capture.files.push({ path, sha256: digest, content })
    }
    return [path, digest]
  })
  return { digest: sha(JSON.stringify([process.version, process.platform, files])),
    testHash: files.find(([name]) => name === file)[1] }
}
