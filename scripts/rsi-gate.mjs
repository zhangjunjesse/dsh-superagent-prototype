import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { globSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'
import { watchDevelopment } from './rsi-observation.mjs'

assert.equal(realpathSync('.'), dirname(dirname(fileURLToPath(import.meta.url))), 'Run the gate from its own checkout')

// Run every group even on failure. Both package scripts use the same V2 inventory.
function runCommand(args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', windowsHide: true })
  if (result.error || result.status !== 0) {
    console.error('Failed: node ' + args.join(' '), result.error ?? result.signal ?? result.status)
    process.exitCode = 1
  }
}
runCommand('scripts/verify-v2-redesign-gate.mjs --batch all'.split(' '))
const specs = globSync('tests/v2-*.spec.ts').sort()
if (specs.length) runCommand(['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=2', '--no-cache', ...specs])

// Expand here so the selection also works without shell globbing on Windows.
const v2 = new Set([
  'jarvis/v2-redesign-gate.test.mjs', 'jarvis/v2-health-inspector.test.mjs',
  'jarvis/v2-team-provision.test.mjs', 'jarvis/v2-idle-management.test.mjs',
  'jarvis/v2-workspace-reclaim.test.mjs', 'jarvis/v2-migration.test.mjs',
  ...globSync(['jarvis/v2-*.test.mjs', 'jarvis/workspace-hub/repo-registry.test.mjs',
    'jarvis/workspace-hub/slot-mount-and-isolation.test.mjs', 'jarvis/process-runtime/host-repo-broker.test.mjs',
    'jarvis/process-runtime/code-coordinates.test.mjs']).map(file => file.replaceAll('\\', '/')).sort(),
])

// Keep required files explicit so deleting a suite cannot silently remove it from the gate.
const files = new Set([
  'rsi-gate.test.mjs', 'rsi-verify.test.mjs', 'rsi-package.test.mjs', 'rsi-worker.test.mjs', 'rsi-package.e2e.mjs',
  'rsi-recovery.test.mjs', 'rsi-research.native.mjs', 'rsi-metrics.test.mjs', 'rsi-instance.e2e.mjs',
  'rsi-observation.test.mjs', 'rsi-intake.test.mjs', 'rsi-intake.native.mjs',
  'rsi-metrics-release.test.mjs', 'rsi-release-work.test.mjs',
])
for (const name of readdirSync('scripts').sort()) {
  if (/^rsi-.*\.(test|native|e2e)\.mjs$/.test(name)) files.add(name)
}
const paths = [...v2]
if (!process.argv.includes('--v2-only')) paths.push(...Array.from(files, name => 'scripts/' + name),
  'jarvis/operation-logs/operation-logs.test.mjs', 'jarvis/chat-send-ui.test.mjs', 'jarvis/plain-language-copy.test.mjs',
  'jarvis/dsh/self-update-api.test.mjs',
  'jarvis/process-runtime/wave1-runtime.test.mjs', 'jarvis/workspace-hub/workspace-hub.test.mjs',
  'jarvis/dsh/workspace-hub-api.test.mjs', 'jarvis/workspace-hub-ui.test.mjs',
  'jarvis/dsh/org-management-tools.test.mjs', 'jarvis/dsh/tool-catalog.test.mjs', 'jarvis/dsh/instance-lifecycle-api.test.mjs', 'jarvis/process-runtime/research-draft-native-binding.test.mjs',
  'jarvis/dsh/gateway.test.mjs', 'jarvis/dsh/gateway-delivery.test.mjs', 'jarvis/dsh/organization-gateway.test.mjs', 'jarvis/autonomous-delegation-closure.test.mjs',
  'jarvis/dsh/credentials.test.mjs', 'jarvis/model-test-ui.test.mjs', 'jarvis/model-test/service.test.mjs',
  'jarvis/model-test/runner.test.mjs', 'jarvis/model-test/vault-client.test.mjs',
  'jarvis/process-runtime/model-verification.test.mjs', 'jarvis/process-runtime/model-isolation.test.mjs',
  'jarvis/process-runtime/operation-stops.test.mjs', 'jarvis/process-runtime/operation-changes.test.mjs',
  'jarvis/process-runtime/operation-recovery.test.mjs', 'jarvis/process-runtime/operation-permits.test.mjs',
  'scripts/delegation-experiment.test.mjs')
const results = run({ files: paths, concurrency: 1 })
const finish = watchDevelopment(results, paths)
const missing = new Set(paths.map(file => resolve(file)))
results.on('test:fail', () => { process.exitCode = 1 })
results.on('test:pass', event => {
  if (event.skip || event.todo) process.exitCode = 1
  // Node reports an empty module as a passing test named after the file itself.
  if (event.file && event.details.type === 'test' && resolve(event.name) !== event.file) {
    missing.delete(event.entryFile ?? event.file)
  }
})
const done = new Promise(resolve => results.once('end', resolve))
results.compose(spec).pipe(process.stdout)
await done
for (const file of missing) {
  console.error('No tests passed in ' + file)
  process.exitCode = 1
}
for (const report of await finish()) {
  console.log('RSI', report.scenario, report.status, report.id)
  if (report.status !== 'clean') process.exitCode = 1
}
