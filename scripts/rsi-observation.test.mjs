import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const cli = 'scripts/rsi-observation.mjs'
const file = 'scripts/rsi-metrics.test.mjs'
const implementation = 'scripts/rsi-metrics.mjs'

function fixture(t, body) {
  const cwd = mkdtempSync(join(tmpdir(), 'rsi-observe-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts'))
  copyFileSync(cli, join(cwd, cli))
  mkdirSync(join(cwd, 'jarvis/dsh'), { recursive: true })
  copyFileSync('jarvis/dsh/rsi-evidence.mjs', join(cwd, 'jarvis/dsh/rsi-evidence.mjs'))
  writeFileSync(join(cwd, implementation), 'export const cost = 2')
  writeFileSync(join(cwd, file), `
    import test from 'node:test'
    import assert from 'node:assert/strict'
    import { appendFileSync, existsSync } from 'node:fs'
    import { cost } from './rsi-metrics.mjs'
    const again = existsSync('runs')
    appendFileSync('runs', 'x')
    ${body}
  `)
  function invoke(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, encoding: 'utf8', windowsHide: true, timeout: 10000,
    })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  }
  function observe(id) {
    const result = id ? invoke('--recheck', id) : invoke('--scenario', 'metrics')
    assert.equal(result.stdout.trim().split(/\r?\n/).length, 1)
    assert.ok(result.stdout.trim(), result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.source, 'scenario')
    assert.match(report.id, /^[a-f0-9]{64}$/)
    assert.equal(result.status === 0, report.status === 'clean', result.stderr)
    if (report.status !== 'reproduced') assert.equal(report.selected, null)
    return report
  }
  return { cwd, invoke, observe }
}

test('recheck executes the same scenario after a repair and retires its previous failure', t => {
  const { cwd, observe } = fixture(t, "test('cost', () => assert.equal(cost, 1, 'private value'))")
  const failure = observe()
  assert.equal(failure.status, 'reproduced')
  assert.equal(failure.selected.file, file)
  assert.equal(failure.selected.name, 'cost')
  assert.equal(readFileSync(join(cwd, 'runs'), 'utf8'), 'xx')
  const receipt = join(cwd, '.artifacts/rsi-observations', failure.id + '.json')
  const original = readFileSync(receipt, 'utf8')
  assert.deepEqual(JSON.parse(original), failure)
  assert.doesNotMatch(original, /private value/)
  writeFileSync(join(cwd, implementation), 'export const cost = 1')
  const fixed = observe(failure.id)
  assert.ok(['clean', 'not-reproduced'].includes(fixed.status))
  assert.equal(fixed.previous, failure.id)
  assert.notEqual(fixed.id, failure.id)
  assert.ok(readFileSync(join(cwd, 'runs'), 'utf8').length > 2)
  assert.equal(readFileSync(receipt, 'utf8'), original)
})

test('removing the original test cannot be mistaken for a fix', t => {
  const { cwd, observe } = fixture(t, "test('original', () => assert.equal(cost, 1))")
  const first = observe()
  writeFileSync(join(cwd, file), "import test from 'node:test'; test('unrelated', () => {})")
  assert.equal(observe(first.id).status, 'inconclusive')
})

test('a same-name replacement without assertions cannot certify a repair', t => {
  const { cwd, observe } = fixture(t, "test('original', () => assert.equal(cost, 1))")
  const first = observe()
  writeFileSync(join(cwd, file), "import test from 'node:test'; test('original', () => {})")
  const next = observe(first.id)
  assert.equal(next.status, 'inconclusive')
  assert.equal(observe(next.id).status, 'inconclusive')
})

test('invoking a trusted observer from another directory does not run that directory’s code', t => {
  const { cwd } = fixture(t, "test('local', () => {})")
  const result = spawnSync(process.execPath, [join(process.cwd(), cli), '--scenario', 'metrics'], {
    cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, windowsHide: true, timeout: 10000,
  })
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(join(cwd, 'runs')), false)
})

test('a modified receipt cannot authorize a fresh execution', t => {
  const { cwd, observe, invoke } = fixture(t, "test('original', () => assert.equal(cost, 1))")
  const first = observe()
  writeFileSync(join(cwd, '.artifacts/rsi-observations', first.id + '.json'), JSON.stringify({ ...first, status: 'clean' }))
  const result = invoke('--recheck', first.id)
  assert.notEqual(result.status, 0)
  assert.equal(readFileSync(join(cwd, 'runs'), 'utf8'), 'xx')
})

test('the gate must reject a foreign checkout before starting any test', t => {
  const { cwd } = fixture(t, "test('local', () => {})")
  for (const name of ['gate.test', 'worker.test']) copyFileSync(join(cwd, file), join(cwd, 'scripts/rsi-' + name + '.mjs'))
  const gate = spawnSync(process.execPath, [join(process.cwd(), 'scripts/rsi-gate.mjs')], {
    cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, windowsHide: true, timeout: 5000,
  })
  assert.equal(gate.status, 1)
  assert.equal(existsSync(join(cwd, 'runs')), false)
})

test('a changed test inventory cannot certify a fix, even on subsequent rechecks', t => {
  const { cwd, observe } = fixture(t, `
    test('cost', () => assert.equal(cost, 1))
    if (cost !== 1) test('other', () => {})
  `)
  const initial = observe()
  assert.equal(initial.status, 'reproduced')
  writeFileSync(join(cwd, implementation), 'export const cost = 1')
  const next = observe(initial.id)
  assert.equal(next.status, 'inconclusive')
  assert.equal(observe(next.id).status, 'inconclusive')
})

test('a passing scenario exits successfully without recommending work', t => {
  assert.equal(fixture(t, "test('cost', () => assert.equal(cost, 2))").observe().status, 'clean')
})

for (const [label, body] of [
  ['same name registered on different lines', `
    function check() { assert.fail('failed') }
    if (again) test('same', check)
    else test('same', check)
  `],
  ['different failing tests', "test('a', () => assert.ok(again)); test('b', () => assert.ok(!again))"],
  ['different assertion values under one message', "test('a', () => assert.equal(again ? 3 : 2, 1, 'cost'))"],
]) {
  test(label + ' cannot establish a repeated failure', t => {
    const { cwd, observe } = fixture(t, body)
    const report = observe()
    assert.equal(readFileSync(join(cwd, 'runs'), 'utf8'), 'xx')
    assert.ok(['not-reproduced', 'inconclusive'].includes(report.status), report.status)
  })
}

for (const [label, body] of [
  ['empty suite', ''],
  ['ordinary exception with an assertion error code', "test('a', () => { throw Object.assign(Error('offline'), { code: 'ERR_ASSERTION' }) })"],
  ['skipped test', "test.skip('missing', () => {})"],
  ['pending test', "test.todo('pending')"],
  ['load failure', "throw new Error('setup failed')"],
  ['runtime error', "test('a', () => { throw new Error('offline') })"],
  ['duplicate name', "test('a', () => assert.fail()); test('a', () => {})"],
  ['missing on repeat', "test('a', () => assert.fail()); if (!again) test('b', () => {})"],
  ['changed source', "test('a', () => { appendFileSync('scripts/rsi-metrics.mjs', ' '); assert.fail() })"],
]) {
  test(label + ' makes the observation inconclusive', t => {
    assert.equal(fixture(t, body).observe().status, 'inconclusive')
  })
}

test('unregistered names, extra arguments and path-like receipt IDs cannot start a test', t => {
  const { cwd, invoke } = fixture(t, "test('a', () => {})")
  for (const args of [['--scenario', file], ['--scenario', 'metrics & echo unsafe > marker'],
    ['--scenario', 'metrics', '--test'], ['--recheck', '../metrics']]) {
    const result = invoke(...args)
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
  }
  assert.equal(existsSync(join(cwd, 'runs')), false)
  assert.equal(existsSync(join(cwd, 'marker')), false)
})

test('recheck does not substitute a different failure for the original one', t => {
  const { cwd, observe } = fixture(t, `
    test('original', () => assert.equal(cost, 1))
    test('other', () => assert.equal(cost, 2))
  `)
  const first = observe()
  assert.equal(first.selected.name, 'original')
  writeFileSync(join(cwd, implementation), 'export const cost = 1')
  const next = observe(first.id)
  assert.equal(next.status, 'not-reproduced')
  assert.equal(next.selected, null)
})
