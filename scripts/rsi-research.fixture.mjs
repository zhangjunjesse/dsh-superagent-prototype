import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const file = 'rsi-package.json'
const scope = '核对实包误收的嵌套测试，仅交付 rsi-package.json 排除规则变更建议'
const textOf = message => typeof message?.content === 'string' ? message.content
  : (message?.content ?? []).map(block => block.text ?? '').join('')

function* emit(text, args) {
  const block = args ? { type: 'tool-call', id: randomUUID(), name: text, arguments: JSON.stringify(args) }
    : { type: 'text', text }
  yield { type: 'block-start', index: 0, blockType: block.type }
  yield args ? { type: 'tool-call-delta', index: 0, id: block.id, name: text, argumentsDelta: block.arguments }
    : { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block }
  yield { type: 'finish', reason: { kind: args ? 'tool-calls' : 'stop' } }
}

export function controlledProposal(source, request, overbroad) {
  assert.equal(source, request.text)
  const { id, leaks, files } = JSON.parse(source.trimEnd().split('\n').at(-1))
  assert.equal(id, request.id)
  assert.deepEqual(leaks, request.leaks)
  assert.deepEqual(files, request.files)
  assert.ok(leaks.length && leaks.every(path => /^jarvis\/dsh\/(?:[^/]+\/)+[^/]+\.test\.mjs$/.test(path)))
  const from = files.find(rule => rule === '!jarvis/dsh/*.test.mjs')
  assert.ok(from)
  const to = overbroad ? '!jarvis/dsh/**' : from.replace('/*.test.mjs', '/**/*.test.mjs')
  return JSON.stringify({ id, replacements: [{ from, to }] }) + '\n'
}

function latestCard(messages) {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') continue
    let card
    try { card = JSON.parse(textOf(message)) } catch { continue }
    if (card?.kind || card?.ticket_id || card?.parent_scope) return card
  }
}

export function installResponder(f, manager, request, propose, worker) {
  const stages = new Map()
  const routed = new Set()
  const summary = '已复读核对 ' + file + '，观测编号 ' + request.id
  let verified
  f.setResponder(async function* ({ tools = [], messages, sessionId }) {
    const owner = [...manager.instances.values()].find(item => item.native?.bindings.has(sessionId)
      || [...item.bridge?.sessions.values() ?? []].some(b => b.agent?.id === sessionId || b.sessionId === sessionId))
    const org = owner?.config.instanceId
    assert.ok(['root', 'development'].includes(org), 'Unknown native session ' + sessionId)
    const has = name => tools.some(tool => tool.name === name)
    const card = latestCard(messages)
    if (!card || has('jarvis_work_submit')) return yield* emit('已保留原通知。')
    const last = messages.findLast(message => message.role === 'tool')
    assert.notEqual(last?.isError, true, textOf(last))
    const key = JSON.stringify([sessionId, card])
    const state = stages.get(key) ?? { step: 0 }
    stages.set(key, state)
    const step = state.step++
    const read = resource => emit('orchestrator_read', { resource, offset: 0, limit: 8000 })

    if (has('delegation_prepare')) {
      const ancestors = card.ancestor_constraints ?? []
      if (!step) return yield* emit('delegation_context_read', { section: 'source', offset: 0 })
      if (step === 1) assert.equal(JSON.parse(textOf(last)).text, request.text)
      if (step <= ancestors.length) return yield* emit('delegation_context_read', {
        section: 'ancestor_assignment', ancestorIndex: step - 1, offset: 0,
      })
      if (step === ancestors.length + 1) return yield* emit('delegation_prepare', { summary: scope })
      return yield* emit('已核对原文及上级授权。')
    }

    if (has('orchestrator_route')) {
      if (card.kind === 'result_review') {
        const resources = [card.read, card.original_request, card.original_assignment, card.inputs, card.history]
        if (step < resources.length) return yield* read(resources[step])
        if (step > resources.length) return yield* emit('已提交复核。')
        const ticket = (await manager.state(org)).tickets.find(t => t.id === card.ticket_id)
        const assignment = ticket.assignments.find(a => a.id === card.assignment_id)
        const review = assignment.resultReviews.find(r => r.id === card.review_id)
        assert.equal(review.evidenceRef, card.evidence_ref)
        assert.ok(review.summary.includes(request.id))
        assert.ok(verified, 'Development must read back the delivered proposal')
        const evidence = JSON.parse(review.summary.trimEnd().split('\n').at(-1))
        assert.equal(evidence.evidence_ref, review.evidenceRef)
        assert.equal(evidence.artifacts.length, 1)
        assert.equal(evidence.artifacts[0].version.sha256, createHash('sha256').update(verified).digest('hex'))
        return yield* emit('orchestrator_result_review', {
          ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
          decision: { kind: 'accept', summary },
        })
      }
      if (card.kind !== 'candidate' || routed.has(card.trigger_id)) return yield* emit('保留原工单。')
      if (org === 'root') assert.ok(card.execution_targets.some(target => target.instanceId === 'development'))
      routed.add(card.trigger_id)
      return yield* emit('orchestrator_route', { decisions: [{
        kind: 'accept', trigger_id: card.trigger_id, title: scope, worktree_name: 'rsi-package',
        acknowledgement: '已受理实包观测。', ...(org === 'root' && { target_instance_id: 'development' }),
      }] })
    }

    if (!has('orchestrator_report')) return yield* emit('已保留原通知。')
    assert.equal(org, 'development')
    assert.ok(has('read') && has('write'))
    const delegation = card.trigger.delegation
    if (worker) {
      const call = await worker.next(sessionId, delegation, textOf(last))
      if (!call) return yield* emit('已提交研发成果。')
      assert.ok(has(call.tool))
      verified = worker.reply
      return yield* emit(call.tool, call.args)
    }
    if (!step) return yield* read(delegation.original_source.read)
    if (step === 1) {
      const source = JSON.parse(textOf(last))
      assert.equal(source.resource, delegation.original_source.read)
      assert.equal(source.text, request.text)
      state.content = propose(source.text)
      return yield* read(delegation.assignment.read)
    }
    if (step === 2) return yield* emit('write', { file_path: file, content: state.content })
    if (step === 3) return yield* emit('read', { file_path: file })
    if (step === 4) {
      assert.ok(state.content.split(/\r?\n/).every(line => textOf(last).includes(line)), 'Native read did not return the written proposal')
      verified = state.content
      return yield* emit('orchestrator_report', { state: 'ready', summary, artifacts: [{ path: file, title: '实包排除规则变更' }] })
    }
    return yield* emit('已提交研发成果。')
  })
}
