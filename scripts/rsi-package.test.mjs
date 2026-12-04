import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { activate, applyProposal, repair, writeBack } from './rsi-package.mjs'

test('a delivery is scoped to one observation and cannot change a second field or omit the fix', () => {
  const source = '{"name":"keep","files":["!jarvis/dsh/*.test.mjs","!jarvis/operation-logs/*.test.mjs"]}'
  const request = { id: 'observation', leaks: ['jarvis/dsh/panel/client.test.mjs'] }
  const fix = { from: '!jarvis/dsh/*.test.mjs', to: '!jarvis/dsh/**/*.test.mjs' }
  const submit = (replacements, id = request.id) => applyProposal(source, request, { id, replacements })
  assert.equal(submit([fix]), source.replace('dsh/*', 'dsh/**/*'))
  assert.throws(() => submit([fix], 'other'), /another observation/)
  assert.throws(() => submit([]))
  assert.throws(() => submit([{ ...fix, to: '!jarvis/dsh/**' }]), /scope/)
  assert.throws(() => submit([fix, { from: 'keep', to: 'changed' }]), /scope/)
  assert.throws(() => submit([{ ...fix, extra: true }]))
})

test('changes only observed direct exclusions and preserves unrelated settings and formatting', () => {
  const source = '{\r\n  "files": ["!jarvis/dsh/*.test.mjs", "!jarvis/operation-logs/*.test.mjs"], "name": "demo"\r\n}\r\n'
  const next = repair(source, ['jarvis/dsh/a/one.test.mjs', 'jarvis/dsh/b/c/two.test.mjs'])
  assert.equal(next, source.replace('dsh/*', 'dsh/**/*'))
  assert.equal(repair(next, []), next)
})

test('refuses to invent missing exclusions or rewrite another field', () => {
  const file = 'jarvis/dsh/other/new.test.mjs'
  assert.throws(() => repair('{"files":[]}', [file]))
  assert.throws(() => repair('{"files":[]}', ['jarvis/unknown/nested/new.test.mjs']))
  assert.throws(() => repair('{"other":"!jarvis/dsh/*.test.mjs","files":["!jarvis/dsh/*.test.mjs"]}', [file]))
})

test('an unsuccessful restart restores the prior selection before returning the failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-switch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pointer = join(dir, 'active.json')
  writeFileSync(pointer, '"before"')
  const active = () => JSON.parse(readFileSync(pointer, 'utf8'))
  assert.throws(() => activate(dir, 'candidate', path => {
    assert.equal(path, join(dir, 'candidate', 'package'))
    assert.equal(active(), 'candidate')
    throw new Error('unhealthy')
  }), /unhealthy/)
  assert.equal(active(), 'before')
  activate(dir, 'candidate', () => assert.equal(active(), 'candidate'))
  assert.equal(active(), 'candidate')
})

test('if the final receipt cannot be saved, restore both the manifest and selection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-receipt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const manifest = join(dir, 'package.json')
  const pointer = join(dir, 'active.json')
  writeFileSync(manifest, 'old')
  writeFileSync(pointer, '"before"')
  assert.throws(() => activate(dir, 'candidate', () => {
    writeBack(dir, manifest, 'old', 'new', () => {
      assert.equal(readFileSync(manifest, 'utf8'), 'new')
      throw new Error('disk full')
    })
  }), /disk full/)
  assert.equal(readFileSync(manifest, 'utf8'), 'old')
  assert.equal(readFileSync(pointer, 'utf8'), '"before"')
})
