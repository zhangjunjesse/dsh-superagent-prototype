import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'

test('activation refuses a changed or misplaced release before creating an installation', t => {
  mkdirSync('.artifacts', { recursive: true })
  const dir = mkdtempSync(resolve('.artifacts/rsi-metrics-release-'))
  const bytes = JSON.stringify({ kind: 'metrics-v1-trial', status: 'staged-for-trial', dir })
  writeFileSync(join(dir, 'result.json'), bytes)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const hosts = () => readdirSync('.artifacts').filter(name => name.startsWith('rsi-instance-'))
  const before = hosts()
  const hash = createHash('sha256').update(bytes).digest('hex')
  for (const [path, digest] of [[dir, 'a'.repeat(64)], [resolve(dir, '..'), hash]]) {
    const result = spawnSync(process.execPath, ['scripts/rsi-release-work.mjs', 'activate', path, digest], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /release directory|receipt digest/)
  }
  assert.deepEqual(hosts(), before)
  assert.equal(existsSync(join(dir, 'activation.json')), false)
})
