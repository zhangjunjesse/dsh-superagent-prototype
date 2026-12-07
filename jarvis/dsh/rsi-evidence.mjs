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

export function observationInputs(root, scenario) {
  const file = scenarios.get(scenario)
  assert.ok(file, 'Unknown observation scenario')
  const dirs = scenario === 'operation-logs' ? ['jarvis/operation-logs', 'jarvis/process-runtime'] : ['scripts']
  const paths = dirs.flatMap(dir => readdirSync(join(root, dir)).filter(name => name.endsWith('.mjs')).map(name => dir + '/' + name))
  if (scenario === 'operation-logs') paths.push('jarvis/config.mjs')
  assert.ok(paths.includes(file), 'Scenario is not available in this checkout')
  const files = paths.sort().map(path => {
    assert.ok(lstatSync(join(root, path)).isFile() && realpathSync(join(root, path)) === resolve(root, path), 'Expected local source files')
    return [path, sha(readFileSync(join(root, path)))]
  })
  return { digest: sha(JSON.stringify([process.version, process.platform, files])),
    testHash: files.find(([name]) => name === file)[1] }
}
