import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { workerChannel } from './rsi-worker.mjs'

const delegation = { original_source: { read: 'source' }, assignment: { read: 'assignment' } }
const path = 'rsi-package.json'
const read = resource => ({ tool: 'orchestrator_read', args: { resource, offset: 0, limit: 8000 } })
const write = content => ({ tool: 'write', args: { file_path: path, content } })
const report = { tool: 'orchestrator_report', args: {
  state: 'ready', summary: 'observed abc', artifacts: [{ path, title: 'proposal' }],
} }

const from = '!jarvis/dsh/*.test.mjs'
const proposal = to => JSON.stringify({ id: 'abc', replacements: [{ from, to }] })
const valid = proposal('!jarvis/dsh/**/*.test.mjs')
const invalid = proposal('!jarvis/dsh/**')
const reread = { tool: 'read', args: { file_path: path } }

function open(t) {
  const base = mkdtempSync(join(tmpdir(), 'worker-channel-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const folder = join(base, 'channel')
  const request = { id: 'abc', text: 'task', files: [from], leaks: ['jarvis/dsh/ui/client.test.mjs'] }
  const worker = workerChannel(folder, request)
  assert.throws(() => workerChannel(folder, request), { code: 'EEXIST' })
  let turn = 0
  let previous
  const send = async (action, result = '') => {
    if (previous === 'read' && !result.startsWith('<path>')) {
      result = '<path>/work/rsi-package.json</path>\n<type>file</type>\n<content>\n1: ' + result +
        '\n\n(End of file - total 1 lines)\n</content>'
    }
    previous = action.tool
    const pending = worker.next('worker-one', delegation, result)
    const file = join(folder, ++turn + '.json')
    if (!existsSync(file)) return pending
    const prompt = JSON.parse(readFileSync(file))
    if (!prompt.nonce) return pending
    assert.equal(prompt.session, 'worker-one')
    const target = join(folder, prompt.nonce + '.json')
    writeFileSync(target, JSON.stringify(action), { flag: 'wx' })
    assert.deepEqual(await pending, action)
    return prompt
  }
  return Object.assign(send, { worker, folder })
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
  await send(write(valid), JSON.stringify({ resource: 'assignment' }))
  await send({ tool: 'read', args: { file_path: path } }, 'ok')
  await send(report, valid)
})

test('read-back rejects extra file contents even when the entire proposal appears', async t => {
  const send = await draft(t)
  await send(write(valid), invalid)
  await send(reread, 'ok')
  const result = '<path>/work/rsi-package.json</path>\n<type>file</type>\n<content>\n1: ' + valid +
    '\n2: unexpected\n\n(End of file - total 2 lines)\n</content>'
  await assert.rejects(send(report, result), /Read-back mismatch/)
  assert.equal(send.worker.reply, undefined)
})

test('a second write invalidates review of the first version', async t => {
  const send = open(t)
  await send(read('assignment'))
  await send(read('source'), JSON.stringify({ resource: 'assignment' }))
  await send(write(valid), JSON.stringify({ resource: 'source', text: 'task' }))
  await send({ tool: 'read', args: { file_path: path } }, 'ok')
  await send(write('second'), valid)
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

async function draft(t) {
  const send = open(t)
  await send(read('source'))
  await send(read('assignment'), JSON.stringify({ resource: 'source', text: 'task' }))
  await send(write(invalid), JSON.stringify({ resource: 'assignment' }))
  await send(reread, 'ok')
  return send
}

test('an overbroad proposal gets feedback and a revised draft must pass a fresh read in the same session', async t => {
  const send = await draft(t)
  const feedback = await send(write(valid), invalid)
  assert.equal(feedback.result, '<path>/work/rsi-package.json</path>\n<type>file</type>\n<content>\n1: ' +
    invalid + '\n\n(End of file - total 1 lines)\n</content>')
  assert.equal(feedback.review?.status, 'revise')
  assert.match(feedback.review.reason, /scope/)
  assert.equal(feedback.review.sha256, createHash('sha256').update(invalid).digest('hex'))
  assert.equal(feedback.review.revision, 1)
  assert.equal(send.worker.reply, undefined)
  await send(reread, 'ok')
  const revised = await send(report, valid)
  assert.equal(revised.review.status, 'eligible')
  assert.equal(revised.review.revision, 2)
  assert.equal(send.worker.reply, valid)
})

test('rejected revisions cannot be reported and the third rejection leaves a terminal receipt', async t => {
  const first = await draft(t)
  await assert.rejects(first(report, invalid), /latest proposal/)
  assert.equal(first.worker.reply, undefined)

  const send = await draft(t)
  const retry = await send(write('malformed'), invalid)
  assert.equal(retry.review.remaining, 2)
  await send(reread, 'ok')
  const last = await send(write(invalid), 'malformed')
  assert.match(last.review.reason, /JSON/)
  assert.equal(last.review.remaining, 1)
  await send(reread, 'ok')
  await assert.rejects(send(report, invalid), /revision budget exhausted/)
  const stop = JSON.parse(readFileSync(join(send.folder, '9.json')))
  assert.equal(stop.nonce, undefined)
  assert.equal(stop.review.status, 'stopped')
  assert.equal(stop.review.remaining, 0)
  assert.equal(stop.review.sha256, retry.review.sha256)
  assert.equal(stop.review.revision, 3)
  assert.equal(send.worker.reply, undefined)
  await assert.rejects(send(report, valid), { name: 'AbortError' })
})

test('the last allowed read still records the third rejection without authorizing another tool', async t => {
  const send = await draft(t)
  await send(write(invalid), invalid)
  await send(reread, 'ok')
  await send(read('source'), invalid)
  const source = JSON.stringify({ resource: 'source', text: 'task' })
  for (let i = 0; i < 3; i++) await send(read('source'), source)
  await send(write(invalid), source)
  await send(reread, 'ok')
  await assert.rejects(send(report, invalid), /revision budget exhausted/)
  const cli = fileURLToPath(new URL('./rsi-worker.mjs', import.meta.url))
  const args = [cli, send.folder, '13']
  const stop = JSON.parse(execFileSync(process.execPath, args))
  assert.equal(stop.nonce, undefined)
  assert.equal(stop.review.status, 'stopped')
  assert.equal(stop.review.revision, 3)
  assert.match(stop.review.reason, /scope/)
  assert.throws(() => execFileSync(process.execPath, [...args, JSON.stringify(report)], { stdio: 'pipe' }), /budget exhausted/)
  assert.equal(send.worker.reply, undefined)
  await assert.rejects(send(report, valid), { name: 'AbortError' })
  assert.equal(existsSync(join(send.folder, '14.json')), false)
})

test('tool exhaustion clears an eligible draft when there is no turn left to report', async t => {
  const send = await draft(t)
  await send(read('source'), invalid)
  const source = JSON.stringify({ resource: 'source', text: 'task' })
  for (let i = 0; i < 5; i++) await send(read('source'), source)
  await send(write(valid), source)
  await send(reread, 'ok')
  await assert.rejects(send(report, valid), /tool budget exhausted/)
  assert.equal(send.worker.reply, undefined)
  const stop = JSON.parse(readFileSync(join(send.folder, '13.json')))
  assert.equal(stop.nonce, undefined)
  assert.equal(stop.review.status, 'stopped')
  assert.match(stop.review.reason, /tool budget exhausted/)
  assert.equal(stop.review.sha256, createHash('sha256').update(valid).digest('hex'))
  await assert.rejects(send(report, valid), { name: 'AbortError' })
})
