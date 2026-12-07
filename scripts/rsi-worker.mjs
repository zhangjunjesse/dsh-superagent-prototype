import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const file = z.literal('rsi-package.json')
const action = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('orchestrator_read'), args: z.strictObject({
    resource: z.string(), offset: z.literal(0), limit: z.literal(8000),
  }) }),
  z.strictObject({ tool: z.literal('write'), args: z.strictObject({
    file_path: file, content: z.string().min(1).refine(text => Buffer.byteLength(text) <= 16384),
  }) }),
  z.strictObject({ tool: z.literal('read'), args: z.strictObject({ file_path: file }) }),
  z.strictObject({ tool: z.literal('orchestrator_report'), args: z.strictObject({
    state: z.literal('ready'), summary: z.string().min(1).max(500),
    artifacts: z.tuple([z.strictObject({ path: file, title: z.string().min(1).max(100) })]),
  }) }),
])

function publish(path, data) {
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(data), { flag: 'wx' })
  try { linkSync(tmp, path) } finally { unlinkSync(tmp) }
}

async function receive(path, deadline, signal) {
  while (!existsSync(path)) {
    signal?.throwIfAborted()
    assert.ok(Date.now() < deadline, 'Timed out waiting for ' + path)
    await delay(150)
  }
  assert.ok(statSync(path).size <= 131072)
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function workerChannel(folder, request) {
  mkdirSync(folder)
  let session, previous, content, verified
  const seen = new Set()
  let turn = 0
  const deadline = Date.now() + 300000
  const controller = new AbortController()
  return {
    close: () => controller.abort(),
    get reply() { return verified },
    async next(sessionId, delegation, result) {
      session ??= sessionId
      assert.equal(sessionId, session)
      const source = delegation.original_source.read
      const assignment = delegation.assignment.read
      if (previous?.tool === 'orchestrator_read') {
        const data = JSON.parse(result)
        assert.equal(data.resource, previous.args.resource)
        if (data.resource === source) assert.equal(data.text, request.text)
        seen.add(data.resource)
      }
      if (previous?.tool === 'read') {
        assert.ok(content.split(/\r?\n/).every(line => result.includes(line)), 'Read-back mismatch')
        verified = content
      }
      if (previous?.tool === 'orchestrator_report') return
      assert.ok(++turn <= 12, 'Worker tool budget exhausted')
      const nonce = randomUUID()
      publish(join(folder, turn + '.json'), { session, turn, nonce, source, assignment,
        task: '读取原文与委派要求，完成原文要求的文件，复读核对。提交报告时在 summary 中包含完整观测编号。',
        tools: z.toJSONSchema(action), previous: previous?.tool, result: previous && result })
      const response = await receive(join(folder, nonce + '.json'), deadline, controller.signal)
      const { tool, args } = action.parse(response)
      if (tool === 'orchestrator_read') assert.ok([source, assignment].includes(args.resource))
      if (tool === 'write') {
        assert.ok(seen.has(source) && seen.has(assignment), 'Read both authorized resources first')
        content = args.content
        verified = undefined
      }
      if (tool === 'read') assert.ok(content, 'No proposal written')
      if (tool === 'orchestrator_report') {
        assert.ok(verified, 'Read back the latest proposal before reporting')
        assert.ok(args.summary.includes(request.id), 'Report must identify the observation')
      }
      previous = { tool, args }
      return previous
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [folder, index, input] = process.argv.slice(2)
  const turn = Number(index)
  assert.ok(Number.isInteger(turn) && turn > 0 && turn <= 12)
  const prompt = await receive(join(folder, turn + '.json'), Date.now() + 20000)
  assert.equal(prompt.turn, turn)
  assert.match(prompt.nonce, /^[a-f0-9-]{36}$/)
  if (!input) console.log(JSON.stringify(prompt))
  else {
    const call = action.parse(JSON.parse(input))
    publish(join(folder, prompt.nonce + '.json'), call)
    if (call.tool !== 'orchestrator_report') {
      const next = await receive(join(folder, (turn + 1) + '.json'), Date.now() + 20000)
      console.log(JSON.stringify({ ...next, tools: undefined }))
    } else console.log('Report submitted. Check the host receipt for acceptance.')
  }
}
