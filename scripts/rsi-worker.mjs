import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { applyProposal } from './rsi-package.mjs'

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

const maxRevisions = 3
const maxTools = 12

function reviewDraft(content, request, revision) {
  const draft = { revision, remaining: maxRevisions - revision, sha256: createHash('sha256').update(content).digest('hex') }
  try {
    // Only the observed rules are available here. The host still checks the full manifest and package.
    applyProposal(JSON.stringify({ files: request.files }), request, JSON.parse(content))
    return { ...draft, status: 'eligible' }
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'Invalid JSON'
      : /^(Proposal exceeds the observed repair scope|Proposal belongs to another observation|Proposed rule not found)/.test(error.message)
        ? error.message : 'Invalid proposal format. Check id and the from/to replacements against the request.'
    return { ...draft, status: draft.remaining ? 'revise' : 'stopped', reason }
  }
}

export function workerChannel(folder, request) {
  mkdirSync(folder)
  let session, previous, content, verified
  const seen = new Set()
  let turn = 0
  let revision = 0
  const deadline = Date.now() + 300000
  const controller = new AbortController()
  return {
    close: () => controller.abort(),
    get reply() { return verified },
    async next(sessionId, delegation, result) {
      controller.signal.throwIfAborted()
      session ??= sessionId
      assert.equal(sessionId, session)
      const source = delegation.original_source.read
      const assignment = delegation.assignment.read
      let review
      if (previous?.tool === 'orchestrator_read') {
        const data = JSON.parse(result)
        assert.equal(data.resource, previous.args.resource)
        if (data.resource === source) assert.equal(data.text, request.text)
        seen.add(data.resource)
      }
      if (previous?.tool === 'read') {
        const lines = content.replace(/\r?\n$/, '').split(/\r?\n/)
        const numbered = lines.map((line, i) => (i + 1) + ': ' + line).join('\n')
        const view = result.replaceAll('\r\n', '\n')
        const header = /^<path>[^<>\n]*[\\/]rsi-package\.json<\/path>\n<type>file<\/type>\n<content>\n/.exec(view)
        assert.ok(header && view.slice(header[0].length) === numbered +
          '\n\n(End of file - total ' + lines.length + ' lines)\n</content>', 'Read-back mismatch')
        review = reviewDraft(content, request, revision)
        verified = review.status === 'eligible' ? content : undefined
      }
      if (previous?.tool === 'orchestrator_report') return
      turn++
      // A final receipt may follow the last tool. It cannot open a new turn.
      const revisionsExhausted = review?.status === 'stopped'
      if (turn > maxTools && !revisionsExhausted) {
        const reason = ['Worker tool budget exhausted', review?.reason].filter(Boolean).join(': ')
        review = { ...review, revision, remaining: 0, status: 'stopped', reason }
      }
      const context = { session, turn, source, assignment, review, previous: previous?.tool, result: previous && result }
      if (review?.status === 'stopped') {
        verified = undefined
        controller.abort()
        publish(join(folder, turn + '.json'), context)
        assert.fail(revisionsExhausted ? 'Worker revision budget exhausted: ' + review.reason : review.reason)
      }
      const nonce = randomUUID()
      publish(join(folder, turn + '.json'), { ...context, nonce,
        task: '读取原文与委派要求，完成原文要求的文件，复读核对。最多写入三版。review 为 revise 时按原因修订并重新写入、复读。只有 eligible 可提交报告，summary 中须包含完整观测编号。最终以宿主实包验收为准。',
        tools: z.toJSONSchema(action) })
      const response = await receive(join(folder, nonce + '.json'), deadline, controller.signal)
      const { tool, args } = action.parse(response)
      if (tool === 'orchestrator_read') assert.ok([source, assignment].includes(args.resource))
      if (tool === 'write') {
        assert.ok(seen.has(source) && seen.has(assignment), 'Read both authorized resources first')
        assert.ok(revision < maxRevisions, 'Worker revision budget exhausted')
        revision++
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
  assert.ok(Number.isInteger(turn) && turn > 0 && turn <= maxTools + 1)
  const prompt = await receive(join(folder, turn + '.json'), Date.now() + 20000)
  assert.equal(prompt.turn, turn)
  if (prompt.review?.status === 'stopped') {
    assert.equal(prompt.nonce, undefined)
    assert.ok(!input, 'Worker budget exhausted')
  } else {
    assert.ok(turn <= maxTools, 'Worker tool budget exhausted')
    assert.match(prompt.nonce, /^[a-f0-9-]{36}$/)
  }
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
