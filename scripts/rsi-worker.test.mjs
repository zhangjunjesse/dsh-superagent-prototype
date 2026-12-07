import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { workerChannel } from './rsi-worker.mjs'

const delegation = { original_source: { read: 'source' }, assignment: { read: 'assignment' } }
const path = 'rsi-package.json'
const read = resource => ({ tool: 'orchestrator_read', args: { resource, offset: 0, limit: 8000 } })
const write = content => ({ tool: 'write', args: { file_path: path, content } })
const report = { tool: 'orchestrator_report', args: {
  state: 'ready', summary: 'observed abc', artifacts: [{ path, title: 'proposal' }],
} }

function open(t) {
  const base = mkdtempSync(join(tmpdir(), 'worker-channel-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const folder = join(base, 'channel')
  const request = { id: 'abc', text: 'task' }
  const worker = workerChannel(folder, request)
  assert.throws(() => workerChannel(folder, request), { code: 'EEXIST' })
  let turn = 0
  return async (action, result = '') => {
    const pending = worker.next('worker-one', delegation, result)
    const prompt = JSON.parse(readFileSync(join(folder, ++turn + '.json')))
    assert.equal(prompt.session, 'worker-one')
    const target = join(folder, prompt.nonce + '.json')
    writeFileSync(target, JSON.stringify(action), { flag: 'wx' })
    assert.deepEqual(await pending, action)
  }
}

test('the worker cannot widen its resources, paths, tools or report before reading', async t => {
  for (const invalid of [read('other'), write('early'), report, { tool: 'shell', args: {} },
    { tool: 'read', args: { file_path: '../other' } }, write('文'.repeat(6000))]) {
    await assert.rejects(open(t)(invalid))
  }
})

test('the report must identify the observation and cover the latest read-back', async t => {
  const send = open(t)
  await send(read('source'))
  await send(read('assignment'), JSON.stringify({ resource: 'source', text: 'task' }))
  await send(write('proposal'), JSON.stringify({ resource: 'assignment' }))
  await send({ tool: 'read', args: { file_path: path } }, 'ok')
  await send(report, 'proposal')
})

test('a second write invalidates review of the first version', async t => {
  const send = open(t)
  await send(read('assignment'))
  await send(read('source'), JSON.stringify({ resource: 'assignment' }))
  await send(write('first'), JSON.stringify({ resource: 'source', text: 'task' }))
  await send({ tool: 'read', args: { file_path: path } }, 'ok')
  await send(write('second'), 'first')
  await assert.rejects(send(report, 'ok'), /latest proposal/)
})

test('closing the host cancels an outstanding model request', async t => {
  const base = mkdtempSync(join(tmpdir(), 'worker-close-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const worker = workerChannel(join(base, 'channel'), { id: 'abc', text: 'task' })
  const pending = worker.next('worker-one', delegation, '')
  worker.close()
  await assert.rejects(pending, { name: 'AbortError' })
})
