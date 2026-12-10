import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runPackageCycle } from './rsi-package.mjs'

const read = path => fs.readFileSync(path, 'utf8')
const json = path => JSON.parse(read(path))
const self = fileURLToPath(import.meta.url)

async function inject(root, fault) {
  const manifest = join(root, 'package.json')
  const rename = fs.renameSync
  const write = fs.writeFileSync
  const remove = fs.rmSync
  fs.rmSync = (path, options) => {
    if (['committed', 'rebuild-crash'].includes(fault) && basename(path) === 'pending-apply.json') process.exit(24)
    remove(path, options)
  }
  fs.writeFileSync = (path, value, ...options) => {
    if (fault === 'double' && path.startsWith(root) && basename(path).startsWith('result.json.')
      && JSON.parse(value).status === 'applied') throw Error('receipt unavailable')
    return write(path, value, ...options)
  }
  fs.renameSync = (from, to) => {
    if (fault === 'rebuild' && basename(to) === 'result.json'
      && dirname(dirname(to)) === join(root, '.artifacts/rsi-package') && json(from).status === 'unchanged') {
      throw Error('source recheck receipt refused')
    }
    if (fault === 'tamper' && basename(to) === 'result.json' && json(from).status === 'applied') {
      write(join(dirname(to), 'before/package/jarvis/dsh/panel/example.test.mjs'), 'altered')
      throw Error('receipt unavailable')
    }
    if (fault === 'repeat' && basename(to) === 'result.json') {
      const { status } = json(from)
      if (status === 'applied' || status === 'rolled-back') throw Error('cannot save ' + status)
    }
    if (['rename', 'undo-crash'].includes(fault) && basename(to) === 'result.json' && json(from).status === 'applied') {
      throw Error('receipt rename refused')
    }
    if (fault === 'double' && to === manifest && read(from).includes('!jarvis/dsh/*.test.mjs')) throw Error('restore denied')
    rename(from, to)
    if (fault === 'undo-crash' && to === manifest && basename(from) !== 'pending.json') process.exit(29)
    if (fault === 'switch' && basename(to) === 'active.json' && json(to) === 'candidate') process.exit(22)
    if (fault === 'pointer' && to === manifest && basename(from) === 'pending.json') {
      write(join(dirname(from), 'active.json'), '"before"')
    }
    if (fault === 'interrupt' && to === manifest) process.exit(23)
    if (fault === 'drift' && to === manifest && basename(from) === 'pending.json') {
      write(join(root, 'jarvis/dsh/panel/late.mjs'), 'export const late = true')
    }
  }
  syncBuiltinESMExports()
  const research = !fault.startsWith('rebuild') ? undefined : async ({ id }) => ({
    proposal: { id, replacements: [{ from: '!jarvis/dsh/*.test.mjs', to: '!jarvis/dsh/**/*.test.mjs' }] },
  })
  console.log(JSON.stringify(await runPackageCycle({ root, apply: true, research })))
}

let clean
async function fixture() {
  clean ??= await runPackageCycle({ root: process.cwd(), check: true })
  assert.equal(clean.status, 'unchanged', clean.error)
  const root = fs.mkdtempSync(resolve('.artifacts/rsi-recovery-'))
  fs.cpSync(join(clean.dir, 'before/package'), root, { recursive: true })
  const manifest = join(root, 'package.json')
  const original = read(manifest).replace('!jarvis/dsh/**/*.test.mjs', '!jarvis/dsh/*.test.mjs')
  fs.writeFileSync(manifest, original)
  fs.writeFileSync(join(root, 'jarvis/dsh/panel/example.test.mjs'), 'export {}')
  return { root, manifest, original }
}

function run(root, fault, code = 0) {
  const child = spawnSync(process.execPath, [self, '--inject', root, fault], {
    timeout: 45000, encoding: 'utf8', windowsHide: true,
  })
  assert.equal(child.status, code, child.stderr || child.error?.message)
  if (!code) return JSON.parse(child.stdout)
}

if (process.argv[2] === '--inject') {
  await inject(process.argv[3], process.argv[4])
} else {
  test('non-boolean write requests and conflicting modes are refused before work starts', async () => {
    const root = fs.mkdtempSync(resolve('.artifacts/rsi-mode-'))
    for (const options of [{ apply: 'false' }, { check: 'false' }, { apply: true, check: true }]) {
      await assert.rejects(runPackageCycle({ root, ...options }), /package mode/)
    }
    assert.deepEqual(fs.readdirSync(root), [])
  })

  test('a damaged original package prevents rollback certification and retains the backup', async () => {
    const { root, manifest, original } = await fixture()
    const result = run(root, 'tamper')
    assert.equal(read(manifest), original)
    assert.equal(result.status, 'recovery-required')
    assert.equal(result.rollbackVerified, false)
    assert.equal(read(join(result.dir, 'original.json')), original)
    assert.match(result.error, /Original package/)
  })

  test('repeated receipt failure preserves both errors until reconciliation', async () => {
    const { root, manifest, original } = await fixture()
    const blocked = run(root, 'repeat')
    assert.equal(blocked.status, 'recovery-required')
    assert.match(blocked.error, /cannot save applied/)
    assert.match(blocked.error, /cannot save rolled-back/)
    assert.equal(read(manifest), original)
    const recovered = await runPackageCycle({ root, apply: true })
    assert.equal(recovered.status, 'rolled-back', recovered.error)
    assert.match(recovered.error, /cannot save applied/)
    assert.match(recovered.error, /cannot save rolled-back/)
    assert.deepEqual(json(join(recovered.dir, 'result.json')), recovered)
  })

  test('committed receipt cannot certify a corrupted candidate on restart', async () => {
    const { root } = await fixture()
    run(root, 'committed', 24)
    const parent = join(root, '.artifacts/rsi-package')
    const dir = join(parent, fs.readdirSync(parent).find(name => name.startsWith('run-')))
    const asset = join(dir, 'candidate/package/jarvis/public/chat.js')
    const original = read(asset)
    fs.writeFileSync(asset, 'throw Error("broken")')
    const blocked = await runPackageCycle({ root, apply: true })
    assert.equal(blocked.status, 'recovery-required')
    fs.writeFileSync(asset, original)
    const resumed = await runPackageCycle({ root, apply: true })
    assert.equal(resumed.status, 'applied', resumed.error)
    assert.equal(resumed.dir, dir)
  })

  test('an unresolved update blocks a clean check and preserves later edits on restart', async () => {
    const { root, manifest } = await fixture()
    run(root, 'interrupt', 23)
    const external = read(manifest) + '\n'
    fs.writeFileSync(manifest, external)
    const check = await runPackageCycle({ root, check: true })
    assert.equal(check.status, 'recovery-required')
    assert.ok(check.error)
    const result = await runPackageCycle({ root, apply: true })
    assert.equal(result.status, 'recovery-required')
    assert.match(result.error, /External manifest change/)
    assert.equal(read(manifest), external)
    assert.equal(result.rollbackVerified, false)
  })

  test('restarting a committed research update requires its original source recheck receipt', async () => {
    const { root } = await fixture()
    run(root, 'rebuild-crash', 24)
    const parent = join(root, '.artifacts/rsi-package')
    const journal = join(parent, 'pending-apply.json')
    const result = json(join(parent, json(journal).run, 'result.json'))
    const receipt = join(result.rebuilt, 'result.json')
    const saved = read(receipt)
    fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(saved), status: 'failed' }))
    assert.equal((await runPackageCycle({ root, apply: true })).status, 'recovery-required')
    assert.ok(fs.existsSync(journal))
    fs.writeFileSync(receipt, saved)
    assert.deepEqual(await runPackageCycle({ root, apply: true }), result)
  })

  test('the independent source recheck receipt must succeed before a research update commits', async () => {
    const { root, manifest, original } = await fixture()
    const result = run(root, 'rebuild')
    assert.equal(result.status, 'rolled-back', result.error)
    assert.match(result.error, /source recheck receipt refused/)
    assert.equal(result.rollbackVerified, true)
    assert.equal(read(manifest), original)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
  })

  test('late drift during write-back rolls back the manifest without clobbering external edits', async () => {
    const { root, manifest, original } = await fixture()
    const result = run(root, 'drift')
    assert.equal(result.status, 'rolled-back', result.error)
    assert.match(result.error, /Written package/)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
    assert.equal(read(manifest), original)
    assert.equal(read(join(root, 'jarvis/dsh/panel/late.mjs')), 'export const late = true')
  })

  test('concurrent apply cannot overtake an authorized writer in another process', async () => {
    const { root, manifest, original } = await fixture()
    let other, reader
    const first = await runPackageCycle({ root, apply: true, research: async () => {
      other = run(root, 'normal')
      reader = await runPackageCycle({ root, check: true })
      return { pending: 'waiting-for-work' }
    } })
    assert.equal(first.status, 'waiting-for-work', first.error)
    assert.equal(other.status, 'busy')
    assert.equal(reader.status, 'busy')
    assert.equal(read(manifest), original)
  })

  test('an interrupted switch is reconciled even before a backup exists', async () => {
    const { root, manifest, original } = await fixture()
    run(root, 'switch', 22)
    const result = await runPackageCycle({ root, apply: true })
    assert.equal(result.status, 'rolled-back', result.error)
    assert.equal(result.rollbackVerified, true)
    assert.equal(read(manifest), original)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
    assert.equal(fs.existsSync(join(result.dir, 'original.json')), false)
  })

  test('a changed pointer at write-back cannot be certified as applied', async () => {
    const { root, manifest, original } = await fixture()
    const result = run(root, 'pointer')
    assert.equal(result.status, 'rolled-back', result.error)
    assert.equal(result.rollbackVerified, true)
    assert.equal(read(manifest), original)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
  })

  test('interruption after manifest replacement is reconciled before another update', async () => {
    const { root, manifest, original } = await fixture()
    run(root, 'interrupt', 23)
    assert.notEqual(read(manifest), original)
    const result = await runPackageCycle({ root, apply: true })
    assert.equal(result.status, 'rolled-back', result.error)
    assert.equal(result.rollbackVerified, true)
    assert.equal(read(manifest), original)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
    assert.deepEqual(json(join(result.dir, 'result.json')), result)
    const retry = await runPackageCycle({ root, apply: true })
    assert.equal(retry.status, 'applied', retry.error)
  })

  test('interruption during rollback preserves the first receipt failure across restart', async () => {
    const { root, manifest, original } = await fixture()
    run(root, 'undo-crash', 29)
    assert.equal(read(manifest), original)
    const result = await runPackageCycle({ root, apply: true })
    assert.equal(result.status, 'rolled-back', result.error)
    assert.equal(result.rollbackVerified, true)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
    assert.match(result.error, /receipt rename refused/)
    assert.deepEqual(json(join(result.dir, 'result.json')), result)
  })

  test('rename failure preserves the first error and records the actual rollback', async () => {
    const { root, manifest, original } = await fixture()
    const result = run(root, 'rename')
    assert.equal(read(manifest), original)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
    assert.equal(result.status, 'rolled-back')
    assert.equal(result.rollbackVerified, true)
    assert.match(result.error, /receipt rename refused/)
    assert.deepEqual(json(join(result.dir, 'result.json')), result)
    assert.deepEqual(fs.readdirSync(result.dir).filter(name => name.startsWith('result.json.')), [])
  })

  test('double failure cannot certify a rollback while the manifest is still changed', async () => {
    const { root, manifest, original } = await fixture()
    const result = run(root, 'double')
    assert.notEqual(read(manifest), original)
    assert.equal(json(join(result.dir, 'active.json')), 'before')
    assert.equal(read(join(result.dir, 'original.json')), original)
    assert.equal(result.status, 'recovery-required')
    assert.equal(result.rollbackVerified, false)
    assert.match(result.error, /receipt unavailable/)
    assert.match(result.error, /restore denied/)
    assert.deepEqual(json(join(result.dir, 'result.json')), result)
  })
}
