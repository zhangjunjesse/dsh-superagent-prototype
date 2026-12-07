import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { researchPackage } from './rsi-research.mjs'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { activate, applyProposal, repair, runPackageCycle, writeBack } from './rsi-package.mjs'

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

test('a valid final manifest cannot justify cancelling unauthorized edits', () => {
  const source = '{"name":"demo","files":["!jarvis/dsh/*.test.mjs","!jarvis/operation-logs/*.test.mjs"]}'
  const request = { id: 'sample', leaks: ['jarvis/dsh/a/x.test.mjs'] }
  const fix = { from: '!jarvis/dsh/*.test.mjs', to: '!jarvis/dsh/**/*.test.mjs' }
  for (const [from, to] of [
    ['demo', 'other'],
    ['!jarvis/operation-logs/*.test.mjs', '!jarvis/operation-logs/**/*.test.mjs'],
    [fix.from, '!jarvis/dsh/**'],
  ]) {
    const replacements = [{ from, to }, { from: to, to: from }, fix]
    assert.throws(() => applyProposal(source, request, { id: request.id, replacements }), /scope/)
  }
})

test('only unambiguous files entries for every affected module may become recursive test exclusions', () => {
  const from = '!jarvis/dsh/*.test.mjs'
  const fix = { from, to: '!jarvis/dsh/**/*.test.mjs' }
  const other = { from: '!jarvis/process-runtime/*.test.mjs', to: '!jarvis/process-runtime/**/*.test.mjs' }
  const source = { files: [from, other.from], name: 'stable' }
  const leaks = ['jarvis/dsh/a/x.test.mjs', 'jarvis/dsh/b/c/y.test.mjs', 'jarvis/process-runtime/a/z.test.mjs']
  const submit = (replacements, manifest = source) => applyProposal(
    JSON.stringify(manifest), { id: 'multi', leaks }, { id: 'multi', replacements })
  assert.deepEqual(JSON.parse(submit([other, fix])), { ...source, files: [fix.to, other.to] })
  assert.throws(() => submit([fix]), /scope/)
  assert.throws(() => submit([fix, other], { name: from, files: [other.from] }), /scope/)
  assert.throws(() => submit([fix, other], { name: from, files: source.files }), /scope/)
  assert.throws(() => submit([fix, other], { files: [...source.files, from] }), /scope/)
  for (const to of [
    other.to, '!jarvis/dsh/../**/*.test.mjs', '!jarvis/dsh/**/*.mjs', '!jarvis/dsh/*/*.test.mjs',
    '!jarvis/dsh/{**/*,../**/*}.test.mjs', '!jarvis/dsh/{**/*}.test.mjs',
  ]) assert.throws(() => submit([{ from, to }, other]), /scope/, to)
})

async function proposalFixture(t) {
  const baseline = await runPackageCycle({ root: process.cwd(), check: true })
  assert.equal(baseline.status, 'unchanged', baseline.error)
  const root = mkdtempSync(resolve('.artifacts/rsi-proposal-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync(join(baseline.dir, 'before/package'), root, { recursive: true })
  const path = join(root, 'package.json')
  const from = '!jarvis/dsh/*.test.mjs'
  const old = readFileSync(path, 'utf8').replace('!jarvis/dsh/**/*.test.mjs', from)
  writeFileSync(path, old)
  writeFileSync(join(root, 'jarvis/dsh/root.test.mjs'), 'export {}')
  writeFileSync(join(root, 'jarvis/dsh/panel/new.test.mjs'), 'export {}')
  const submit = to => runPackageCycle({ root, apply: true, research: async ({ id }) => ({
    proposal: { id, replacements: [{ from, to }] },
  }) })
  return { baseline, root, from, path, old, submit }
}

test('invalid JSON from completed work receives bounded feedback and cannot cause a fourth submission', async t => {
  const { root, path, old } = await proposalFixture(t)
  const tickets = new Map()
  const bytes = Buffer.from('invalid JSON')
  const version = { path: 'rsi-package.json', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  const producer = { generation: 1, peer: { call: async () => ({ data: bytes.toString('base64'), nextOffset: null }) } }
  let origin
  const gateway = {
    origin: () => origin,
    runtime: { active: { lease: {} }, assertLease() {} },
    organization: { manager: { ready: () => producer }, operationOwner: () => 'root' },
    submit: async () => {
      const workRef = 'work-' + (tickets.size + 1)
      tickets.set(workRef, { workRef, originalRequest: origin.text, status: 'completed',
        artifacts: [{ instanceId: 'development', ticketId: workRef, assignmentId: workRef, version }] })
      return { status: 'queued', workRef }
    },
    query: async ({ workRef }) => tickets.get(workRef),
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const observed = await researchPackage({ root })
    assert.equal(observed.status, 'awaiting-authorization', observed.error)
    const { request } = observed.research
    assert.equal(request.revision?.attempt ?? 1, attempt)
    if (attempt > 1) assert.equal(request.revision.sha256, version.sha256)
    origin = { conversationId: 'same', userMessageId: 'message-' + attempt, text: request.text }
    const result = await researchPackage({ root, gateway, developerId: 'development', apply: true })
    assert.equal(result.status, 'failed')
    assert.equal(result.research.status, 'completed', result.error)
    assert.match(result.rejection, /JSON/)
    assert.equal(readFileSync(path, 'utf8'), old)
  }
  const stopped = await researchPackage({ root, gateway, developerId: 'development', apply: true })
  assert.equal(stopped.status, 'revision-limit', stopped.error)
  assert.equal(tickets.size, 3)
  assert.equal(readFileSync(path, 'utf8'), old)
})

test('a different recursive test glob can pass the real package and runtime checks', async t => {
  const { baseline, root, from, path, old, submit } = await proposalFixture(t)
  const to = '!jarvis/dsh/{*,**/*}.test.mjs'
  const result = await submit(to)
  assert.equal(result.status, 'applied', result.error)
  assert.deepEqual(result.before.leaks, ['jarvis/dsh/panel/new.test.mjs'])
  assert.deepEqual(result.candidate.leaks, [])
  assert.equal(result.candidate.runtime, baseline.before.runtime)
  assert.equal(readFileSync(path, 'utf8'), old.replace(from, to))
  const clean = await runPackageCycle({ root, check: true })
  assert.equal(clean.status, 'unchanged', clean.error)
})

test('real packaging rejects an authorized glob when it also removes a runtime file', async t => {
  const { root, path, old, submit } = await proposalFixture(t)
  const folder = join(root, 'jarvis/dsh/panel/assets.test.mjs')
  mkdirSync(folder)
  writeFileSync(join(folder, 'keep.mjs'), 'export {}')
  const result = await submit('!jarvis/dsh/**/*.test.mjs')
  assert.equal(result.status, 'failed')
  assert.ok(result.candidateArchive, result.error)
  assert.match(result.error, /runtime/)
  assert.equal(readFileSync(path, 'utf8'), old)
})

test('changes only observed direct exclusions and preserves unrelated settings and formatting', () => {
  const source = '{\r\n  "files": ["!jarvis/dsh/*.test.mjs", "!jarvis/operation-logs/*.test.mjs"], "name": "demo"\r\n}\r\n'
  const next = repair(source, ['jarvis/dsh/a/one.test.mjs', 'jarvis/dsh/b/c/two.test.mjs'])
  assert.equal(next, source.replace('dsh/*', 'dsh/**/*'))
  assert.equal(repair(next, []), next)
})

test('escaped JSON exclusions preserve every unrelated byte in both repair paths', () => {
  const source = '{\r\n "files": ["!jarvis\\/dsh\\/\\u002a.test.mjs"], "other":"a\\/b"\r\n}\r\n'
  const request = { id: 'escaped', leaks: ['jarvis/dsh/panel/example.test.mjs'] }
  const change = { from: '!jarvis/dsh/*.test.mjs', to: '!jarvis/dsh/**/*.test.mjs' }
  const expected = '{\r\n "files": ["!jarvis/dsh/**/*.test.mjs"], "other":"a\\/b"\r\n}\r\n'
  assert.equal(applyProposal(source, request, { id: request.id, replacements: [change] }), expected)
  assert.equal(repair(source, request.leaks), expected)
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
