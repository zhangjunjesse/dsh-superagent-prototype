import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('default check builds before serial npm package, worker, recovery and native checks, and fails on skips', t => {
  const manifest = JSON.parse(readFileSync('package.json'))
  assert.match(manifest.scripts.check, /pnpm build && pnpm check:rsi$/)
  const cwd = mkdtempSync(join(tmpdir(), 'rsi-gate-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts'))
  copyFileSync('package.json', join(cwd, 'package.json'))
  copyFileSync('scripts/rsi-gate.mjs', join(cwd, 'scripts/rsi-gate.mjs'))
  const required = ['package.test', 'package.e2e', 'recovery.test', 'worker.test', 'research.native',
    'gate.test', 'verify.test', 'metrics.test', 'instance.e2e']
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
  const passed = run()
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  assert.deepEqual(readFileSync(join(cwd, 'ran'), 'utf8').trim().split('\n').sort(), required.sort())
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
})
