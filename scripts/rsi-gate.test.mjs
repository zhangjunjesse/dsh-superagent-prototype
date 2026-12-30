import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { assembleSnapshot } from '../jarvis/dsh/self-update-stage.mjs'
import { UPDATER_PROTECTED_FILES } from '../jarvis/dsh/self-update.mjs'
import { applyProposal, repair } from './rsi-package.mjs'

// The RSI fixture deliberately replaces, empties and deletes suites. Keep the actual V2 source
// tree separate: its two entry points must inspect the identical, untouched set of test sites.
function copyRedesignCheckout(cwd) {
  const root = join(cwd, 'redesign')
  const entries = ['scripts/verify-v2-redesign-gate.mjs', 'jarvis/v2-redesign-gate.test.mjs']
  const ledger = 'docs/governance/v2-redesign-ledger.json'
  const { items } = JSON.parse(readFileSync(ledger, 'utf8'))
  const patterns = [...entries, ledger, 'docs/governance/v2-test-baseline.json',
    ...['known-limitations', 'temporary-solutions', 'product-requirements', 'capability-matrix'].map(name => 'docs/governance/' + name + '.md'),
    'tests/**/*.spec.{ts,tsx}', '{scripts,jarvis}/**/*.{test,native,e2e}.mjs',
    ...items.flatMap(item => [...item.productionChecks.flatMap(check => check.anyOfFiles),
      ...(item.antiPatternChecks ?? []).map(check => check.file)])]
  for (const file of new Set(globSync([...new Set(patterns)], { exclude: ['**/node_modules/**', '**/.git/**'] }))) {
    const dest = join(root, file)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(file, dest)
  }
  // The observer hashes every script and requires regular files. Forward all CLI arguments
  // and the actual exit status. Node's test runner registers every case in the imported suite.
  writeFileSync(join(cwd, entries[0]), `
    import { spawnSync } from 'node:child_process'
    const result = spawnSync(process.execPath, ['redesign/scripts/verify-v2-redesign-gate.mjs', ...process.argv.slice(2)],
      { stdio: 'inherit', windowsHide: true })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  `)
  writeFileSync(join(cwd, entries[1]), "import '../redesign/jarvis/v2-redesign-gate.test.mjs'\n")
}

test('the update snapshot and npm package include workspace runtime files and exclude tests at every depth', t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'rsi-hub-package-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const source = join(cwd, 'source'), snapshot = join(cwd, 'snapshot')
  const hub = 'jarvis/workspace-hub'
  const pkg = JSON.parse(readFileSync('package.json'))
  assert.ok(pkg.files.includes(hub))
  assert.ok(pkg.files.includes('!' + hub + '/**/*.test.mjs'))
  assert.ok(UPDATER_PROTECTED_FILES.includes('jarvis/dsh/setup-local.mjs'))
  // The workspace tests create short-lived repositories alongside the modules.
  cpSync(hub, join(source, hub), { recursive: true,
    filter: file => !/^(?:\.|trial-|xcrun_db$)/.test(file.split(/[\\/]/).at(-1)) })
  mkdirSync(join(source, hub, '.case-temp'))
  writeFileSync(join(source, hub, '.case-temp', 'hub.sqlite'), 'test data')
  writeFileSync(join(source, hub, 'xcrun_db'), 'local tool cache')
  mkdirSync(join(source, hub, 'trial-temp'))
  writeFileSync(join(source, hub, 'trial-temp', 'data'), 'local trial')
  mkdirSync(join(source, hub, 'nested'))
  writeFileSync(join(source, hub, 'nested/keep.mjs'), 'export {}')
  writeFileSync(join(source, hub, 'nested/skip.test.mjs'), 'export {}')
  mkdirSync(join(source, 'scripts'))
  for (const file of ['scripts/self-update-stage.mjs', 'scripts/self-update-control.mjs'])
    copyFileSync(file, join(source, file))
  mkdirSync(join(source, 'node_modules'))
  const files = pkg.files.filter(rule => rule.startsWith(hub) || rule.startsWith('!' + hub))
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, files }))
  const info = assembleSnapshot(source, snapshot, { snapshotPath: source }, process.execPath)
  assert.equal(info.dependencyMode, 'shared')
  const packed = spawnSync('npm pack --offline --ignore-scripts --json --dry-run', {
    cwd: source, shell: true, windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, npm_config_cache: join(cwd, 'cache') },
  })
  assert.equal(packed.status, 0, packed.stderr)
  const [archive] = JSON.parse(packed.stdout)
  const listed = new Set(archive.files.map(file => file.path))
  const staged = new Set(readdirSync(join(snapshot, hub), { recursive: true }))
  for (const scratch of ['.case-temp/hub.sqlite', 'xcrun_db', 'trial-temp/data']) {
    assert.ok(!listed.has(hub + '/' + scratch))
    assert.ok(!staged.has(join(scratch)))
  }
  for (const file of readdirSync(join(source, hub), { recursive: true })) {
    if (!file.endsWith('.mjs')) continue
    const include = !file.endsWith('.test.mjs')
    assert.equal(listed.has(hub + '/' + file.replaceAll('\\', '/')), include, file)
    assert.equal(staged.has(file), include, file)
    if (include) assert.deepEqual(readFileSync(join(snapshot, hub, file)), readFileSync(join(source, hub, file)))
  }
})

test('workspace test exclusions can only be repaired for observed nested test files', () => {
  const modules = ['dsh', 'process-runtime', 'operation-logs', 'workspace-hub']
  const from = modules.map(name => '!jarvis/' + name + '/*.test.mjs')
  const to = modules.map(name => '!jarvis/' + name + '/**/*.test.mjs')
  const manifest = JSON.stringify({ files: from })
  const expected = JSON.stringify({ files: to })
  const leaks = modules.map(name => 'jarvis/' + name + '/subdir/extra.test.mjs')
  const proposal = { id: 'four', replacements: from.map((rule, i) => ({ from: rule, to: to[i] })) }
  assert.equal(repair(manifest, leaks), expected)
  assert.equal(applyProposal(manifest, { id: proposal.id, leaks }, proposal), expected)
  for (const invalid of ['jarvis/workspace-hub/../extra.test.mjs', 'jarvis/workspace-hub/subdir/runtime.mjs']) {
    const bad = [...leaks.slice(0, -1), invalid]
    assert.throws(() => repair(manifest, bad), /Unexpected test path/)
    assert.throws(() => applyProposal(manifest, { id: proposal.id, leaks: bad }, proposal), /scope/)
  }
})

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
  const efficiencySuites = manifest.scripts['test:efficiency'].split(/\s+/)
  for (const path of ['jarvis/process-runtime/wave1-runtime.test.mjs', 'jarvis/workspace-hub/workspace-hub.test.mjs',
    'jarvis/dsh/workspace-hub-api.test.mjs', 'jarvis/workspace-hub-ui.test.mjs']) {
    assert.equal(efficiencySuites.filter(file => file === path).length, 1, path)
  }
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'rsi-gate-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts'))
  mkdirSync(join(cwd, 'jarvis/operation-logs'), { recursive: true })
  mkdirSync(join(cwd, 'jarvis/process-runtime'))
  mkdirSync(join(cwd, 'jarvis/model-test'))
  mkdirSync(join(cwd, 'jarvis/workspace-hub'))
  writeFileSync(join(cwd, 'jarvis/config.mjs'), '')
  writeFileSync(join(cwd, 'jarvis/operation-logs/operation-logs.test.mjs'),
    "import test from 'node:test'; test('log privacy', () => {})")
  copyFileSync('package.json', join(cwd, 'package.json'))
  copyFileSync('scripts/rsi-gate.mjs', join(cwd, 'scripts/rsi-gate.mjs'))
  copyFileSync('scripts/rsi-observation.mjs', join(cwd, 'scripts/rsi-observation.mjs'))
  copyRedesignCheckout(cwd)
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
    // Includes the complete V2 gate, its 22 checkout tests and the original serial RSI suites.
    cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, encoding: 'utf8', shell: true, windowsHide: true, timeout: 60000,
  })
  const additionalSuites = ['jarvis/v2-health-inspector.test.mjs', 'jarvis/v2-team-provision.test.mjs',
    'jarvis/v2-idle-management.test.mjs', 'jarvis/v2-workspace-reclaim.test.mjs', 'jarvis/v2-migration.test.mjs',
    'jarvis/chat-send-ui.test.mjs', 'jarvis/plain-language-copy.test.mjs', 'jarvis/dsh/org-management-tools.test.mjs', 'jarvis/dsh/tool-catalog.test.mjs', 'jarvis/dsh/instance-lifecycle-api.test.mjs',
    'jarvis/dsh/self-update-api.test.mjs',
    'jarvis/process-runtime/wave1-runtime.test.mjs', 'jarvis/workspace-hub/workspace-hub.test.mjs',
    'jarvis/dsh/workspace-hub-api.test.mjs', 'jarvis/workspace-hub-ui.test.mjs',
    'jarvis/process-runtime/research-draft-native-binding.test.mjs',
    'jarvis/dsh/gateway.test.mjs', 'jarvis/dsh/gateway-delivery.test.mjs', 'jarvis/dsh/organization-gateway.test.mjs', 'jarvis/autonomous-delegation-closure.test.mjs',
    'jarvis/dsh/credentials.test.mjs', 'jarvis/model-test-ui.test.mjs', 'jarvis/model-test/service.test.mjs',
    'jarvis/model-test/runner.test.mjs', 'jarvis/model-test/vault-client.test.mjs',
    'jarvis/process-runtime/model-verification.test.mjs', 'jarvis/process-runtime/model-isolation.test.mjs',
    'jarvis/process-runtime/operation-stops.test.mjs', 'jarvis/process-runtime/operation-changes.test.mjs',
    'jarvis/process-runtime/operation-recovery.test.mjs', 'jarvis/process-runtime/operation-permits.test.mjs',
    'scripts/delegation-experiment.test.mjs']
  for (const path of additionalSuites) writeFileSync(join(cwd, path), `
    import { appendFileSync } from 'node:fs'
    import test from 'node:test'
    test('execute ${path}', () => appendFileSync('${path}.ran', 'yes'))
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
