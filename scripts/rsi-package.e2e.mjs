import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { activate, runPackageCycle } from './rsi-package.mjs'
import { researchPackage } from './rsi-research.mjs'

const read = path => readFileSync(path, 'utf8')
const run = (cwd, ...args) => JSON.parse(execFileSync(process.execPath, args, {
  cwd, timeout: 30000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}))

test('the shipped package excludes tests, repairs a deeper regression and recovers from a broken restart', async () => {
  const baseline = run(process.cwd(), 'scripts/rsi-package.mjs', '--check')
  assert.equal(baseline.status, 'unchanged')
  assert.deepEqual(readFileSync(join(baseline.dir, 'before/package/scripts/rsi-metrics.mjs')),
    readFileSync('scripts/rsi-metrics.mjs'), 'ship the same metrics CLI that the installed endpoint executes')
  const fixture = mkdtempSync(resolve('.artifacts', 'rsi-case-'))
  cpSync(join(baseline.dir, 'before', 'package'), fixture, { recursive: true })
  const manifest = join(fixture, 'package.json')
  const good = read(manifest)
  const old = good.replace('!jarvis/dsh/**/*.test.mjs', '!jarvis/dsh/*.test.mjs')
  assert.notEqual(old, good)
  writeFileSync(manifest, old)
  const nested = 'jarvis/dsh/example/deeper'
  mkdirSync(join(fixture, nested), { recursive: true })
  writeFileSync(join(fixture, nested, 'keep.mjs'), 'export const keep = true')
  writeFileSync(join(fixture, nested, 'extra.test.mjs'), 'export {}')
  const denied = await researchPackage({ root: fixture, apply: true, gateway: { origin: () => undefined } })
  assert.equal(denied.status, 'failed')
  assert.match(denied.error, /authorization/)
  assert.equal(read(manifest), old)
  const stale = await runPackageCycle({ root: fixture, apply: true, research: async request => {
    writeFileSync(join(fixture, nested, 'keep.mjs'), 'export const keep = false')
    return { proposal: { id: request.id, replacements: [{ from: '!jarvis/dsh/*.test.mjs', to: '!jarvis/dsh/**/*.test.mjs' }] } }
  } })
  assert.equal(stale.status, 'failed')
  assert.match(stale.error, /Package changed during research/)
  assert.equal(read(manifest), old)
  writeFileSync(join(fixture, nested, 'keep.mjs'), 'export const keep = true')
  const result = run(fixture, 'scripts/rsi-package.mjs', '--apply')
  assert.equal(result.status, 'applied')
  assert.deepEqual(result.before.leaks, [nested + '/extra.test.mjs'])
  assert.deepEqual(result.candidate.leaks, [])
  assert.equal(read(manifest), good)
  assert.equal(read(join(result.dir, 'candidate', 'package', nested, 'keep.mjs')), 'export const keep = true')
  assert.equal(JSON.parse(read(join(result.replay, 'result.json'))).status, 'unchanged')
  const again = run(fixture, 'scripts/rsi-package.mjs', '--apply')
  assert.equal(again.status, 'unchanged')
  assert.equal(read(manifest), good)

  const probe = resolve('scripts/rsi-package-health.mjs')
  const active = () => join(result.dir, JSON.parse(read(join(result.dir, 'active.json'))), 'package')
  const chat = join(result.dir, 'before', 'package', 'jarvis/public/chat.js')
  renameSync(chat, chat + '.offline')
  assert.throws(() => activate(result.dir, 'before', path => run(fixture, probe, path)), /chat\.js/)
  assert.equal(active(), join(result.dir, 'candidate', 'package'))
  assert.deepEqual(run(fixture, probe, active()), baseline.health)
})
