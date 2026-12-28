import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('default check builds before serial npm package, worker, recovery and native checks, and fails on skips', t => {
  const manifest = JSON.parse(readFileSync('package.json'))
  // The management integration tests import Jarvis through its compiled gateway.
  assert.deepEqual(manifest.scripts.check.split(/\s*&&\s*/), [
    'pnpm typecheck', 'pnpm build', 'pnpm test', 'pnpm run test:self-update', 'pnpm check:rsi',
  ])
  const updateSuites = manifest.scripts['test:self-update'].split(/\s+/)
  for (const path of ['jarvis/dsh/self-update.test.mjs', 'jarvis/dsh/self-update-worker.test.mjs',
    'jarvis/dsh/self-update-api.test.mjs', 'jarvis/self-update-ui.test.mjs',
    'jarvis/dsh/macos-control.test.mjs', 'jarvis/plain-language-copy.test.mjs']) {
    assert.ok(updateSuites.includes(path), 'Missing self-update suite ' + path)
  }
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'rsi-gate-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts'))
  mkdirSync(join(cwd, 'jarvis/operation-logs'), { recursive: true })
  mkdirSync(join(cwd, 'jarvis/process-runtime'))
  mkdirSync(join(cwd, 'jarvis/model-test'))
  writeFileSync(join(cwd, 'jarvis/config.mjs'), '')
  writeFileSync(join(cwd, 'jarvis/operation-logs/operation-logs.test.mjs'),
    "import test from 'node:test'; test('log privacy', () => {})")
  copyFileSync('package.json', join(cwd, 'package.json'))
  copyFileSync('scripts/rsi-gate.mjs', join(cwd, 'scripts/rsi-gate.mjs'))
  copyFileSync('scripts/rsi-observation.mjs', join(cwd, 'scripts/rsi-observation.mjs'))
  mkdirSync(join(cwd, 'jarvis/dsh'))
  copyFileSync('jarvis/dsh/rsi-evidence.mjs', join(cwd, 'jarvis/dsh/rsi-evidence.mjs'))
  const releaseSuites = ['metrics-release.test', 'release-work.test']
  const required = [...releaseSuites, 'package.test', 'package.e2e', 'recovery.test', 'worker.test', 'research.native',
    'gate.test', 'verify.test', 'metrics.test', 'instance.e2e', 'observation.test', 'intake.test', 'intake.native']
  for (const name of required) {
    writeFileSync(join(cwd, 'scripts/rsi-' + name + '.mjs'), `
      import { writeFileSync, unlinkSync, appendFileSync } from 'node:fs'
      import test from 'node:test'
      test('${name}', async () => {
        if (!process.env.npm_execpath.endsWith('npm-cli.js')) throw Error('npm required')
        writeFileSync('active', '', { flag: 'wx' })
        await new Promise(resolve => setTimeout(resolve, 30))
        appendFileSync('ran', '${name}\\n')
        unlinkSync('active')
      })
    `)
  }
  const run = () => spawnSync('npm run check:rsi', {
    cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, encoding: 'utf8', shell: true, windowsHide: true, timeout: 12000,
  })
  const additionalSuites = ['jarvis/chat-send-ui.test.mjs', 'jarvis/plain-language-copy.test.mjs', 'jarvis/dsh/org-management-tools.test.mjs', 'jarvis/dsh/tool-catalog.test.mjs', 'jarvis/dsh/instance-lifecycle-api.test.mjs',
    'jarvis/dsh/self-update-api.test.mjs',
    'jarvis/process-runtime/research-draft-native-binding.test.mjs',
    'jarvis/dsh/gateway.test.mjs', 'jarvis/dsh/gateway-delivery.test.mjs', 'jarvis/dsh/organization-gateway.test.mjs', 'jarvis/autonomous-delegation-closure.test.mjs',
    'jarvis/dsh/credentials.test.mjs', 'jarvis/model-test-ui.test.mjs', 'jarvis/model-test/service.test.mjs',
    'jarvis/model-test/runner.test.mjs', 'jarvis/model-test/vault-client.test.mjs',
    'jarvis/process-runtime/model-verification.test.mjs', 'jarvis/process-runtime/model-isolation.test.mjs',
    'jarvis/process-runtime/operation-stops.test.mjs', 'jarvis/process-runtime/operation-changes.test.mjs',
    'jarvis/process-runtime/operation-recovery.test.mjs', 'jarvis/process-runtime/operation-permits.test.mjs',
    'scripts/delegation-experiment.test.mjs']
  for (const path of additionalSuites) writeFileSync(join(cwd, path), `
    import { writeFileSync } from 'node:fs'
    import test from 'node:test'
    test('execute ${path}', () => writeFileSync('${path}.ran', 'yes'))
  `)
  const passed = run()
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  for (const path of additionalSuites) assert.equal(readFileSync(join(cwd, path + '.ran'), 'utf8'), 'yes')
  assert.deepEqual(readFileSync(join(cwd, 'ran'), 'utf8').trim().split('\n').sort(), required.sort())
  const ledger = join(cwd, '.artifacts/rsi-observations')
  const reports = () => readdirSync(ledger).map(name => JSON.parse(readFileSync(join(ledger, name))))
  assert.deepEqual(reports().map(report => report.scenario).sort(), ['metrics', 'operation-logs', 'worker'])
  assert.ok(reports().every(report => report.status === 'clean' && report.selected === null))
  const metrics = join(cwd, 'scripts/rsi-metrics.test.mjs')
  const original = readFileSync(metrics)
  writeFileSync(metrics, `
    import test from 'node:test'
    import assert from 'node:assert/strict'
    test('unexpected cost', () => assert.equal(2, 1))
  `)
  const focused = spawnSync(process.execPath, ['scripts/rsi-observation.mjs', '--development'], {
    cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, windowsHide: true, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(focused.status, 1)
  const focusedReports = JSON.parse(focused.stdout)
  assert.deepEqual(focusedReports.map(report => report.scenario).sort(), ['metrics', 'operation-logs', 'worker'])
  assert.equal(focusedReports.find(report => report.scenario === 'metrics').status, 'reproduced')
  const existing = new Set(reports().map(report => report.id))
  const failed = run()
  assert.equal(failed.status, 1, failed.stdout + failed.stderr)
  const fault = reports().find(report => !existing.has(report.id) && report.status === 'reproduced')
  assert.equal(fault.source, 'development')
  assert.equal(fault.selected.name, 'unexpected cost')
  assert.equal(fault.attempts.length, 2)
  writeFileSync(metrics, original)
  for (const suite of releaseSuites) {
    const file = join(cwd, 'scripts/rsi-' + suite + '.mjs')
    const contents = readFileSync(file)
    rmSync(file)
    const missing = run()
    assert.equal(missing.status, 1, 'Gate must fail when missing ' + file)
    assert.ok((missing.stdout + missing.stderr).includes('No tests passed in ' + file), 'Gate must identify ' + file)
    writeFileSync(file, contents)
  }
  writeFileSync(join(cwd, 'scripts/rsi-research.native.mjs'), "import test from 'node:test'; test.skip('DSH missing', () => {})")
  const skipped = run()
  assert.equal(skipped.status, 1, skipped.stdout + skipped.stderr)
  assert.match(skipped.stdout + skipped.stderr, /DSH missing/)
  writeFileSync(join(cwd, 'scripts/rsi-research.native.mjs'), '')
  const empty = run()
  assert.equal(empty.status, 1, empty.stdout + empty.stderr)
  assert.match(empty.stdout + empty.stderr, /No tests.*rsi-research.native.mjs/)
  rmSync(join(cwd, 'scripts/rsi-research.native.mjs'))
  const missing = run()
  assert.equal(missing.status, 1, missing.stdout + missing.stderr)
  assert.match(missing.stdout + missing.stderr, /rsi-research.native.mjs/)
  writeFileSync(join(cwd, 'scripts/rsi-research.native.mjs'), "import test from 'node:test'; test('restored', () => {})")
  for (const suite of ['intake.test', 'intake.native']) {
    rmSync(join(cwd, 'scripts/rsi-' + suite + '.mjs'))
  }
  const noIntake = run()
  assert.equal(noIntake.status, 1)
  for (const suite of ['intake.test', 'intake.native']) {
    assert.ok((noIntake.stdout + noIntake.stderr).includes('No tests passed in ' + join(cwd, 'scripts/rsi-' + suite + '.mjs')))
  }
  assert.equal(manifest.scripts['rsi:diagnose'], 'node scripts/rsi-observation.mjs')
  assert.equal(manifest.scripts['test:rsi:observed'], 'node scripts/rsi-observation.mjs --development')
})
