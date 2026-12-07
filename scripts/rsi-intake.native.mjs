import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { JarvisGateway } from '../jarvis/dsh/gateway.mjs'
import { available, nativeFixture } from '../jarvis/process-runtime/native-host-fixture.mjs'
import { Store } from '../jarvis/store.mjs'

function observe(t) {
  const root = mkdtempSync(join(tmpdir(), 'rsi-native-intake-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'jarvis/dsh'), { recursive: true })
  const cli = 'scripts/rsi-observation.mjs'
  for (const path of [cli, 'jarvis/dsh/rsi-evidence.mjs']) copyFileSync(path, join(root, path))
  writeFileSync(join(root, 'scripts/rsi-metrics.test.mjs'), `
    import assert from 'node:assert/strict'
    import test from 'node:test'
    test('budget exceeds limit', () => assert.ok(20 <= 10))
  `)
  const result = spawnSync(process.execPath, [cli, '--scenario', 'metrics'], {
    cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
  assert.equal(result.status, 1, result.stderr)
  const record = JSON.parse(result.stdout)
  assert.equal(record.status, 'reproduced')
  assert.equal(record.attempts.length, 2)
  assert.equal(record.selected.file, 'scripts/rsi-metrics.test.mjs')
  t.diagnostic(JSON.stringify({ id: record.id, selected: record.selected }))
  return { root, id: record.id }
}

async function until(predicate, message) {
  const deadline = Date.now() + 10000
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, message)
    await delay(100)
  }
}

async function organization(t, root) {
  const f = await nativeFixture(t, { managementOnly: true, realCapabilities: true, inherited: [], local: [], allowedTools: [] })
  const Manager = await f.managerClass()
  const rootDir = join(f.directory, 'organizations')
  const ids = ['root', 'development']
  const instances = ids.map(instanceId => ({
    instanceId, organizationName: instanceId, brainName: instanceId + ' brain',
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'),
    model: f.config.model, maxWorkers: 1, workerTools: ['read'],
    ...(instanceId === 'root' ? { children: ['development'] } : { parents: ['root'] }),
  }))
  const manager = new Manager(f.ctx, { rootDir, instances })
  f.beforeClose(() => manager.close())
  const sources = []
  routeAndRead(f, sources)
  for (const id of ids) await manager.start(id)
  const store = new Store(join(f.directory, 'conversation.sqlite'))
  const { conversationId, generation, dshSessionId } = store.initializeSessionBinding()
  assert.ok(Number.isSafeInteger(generation))
  const lease = {}
  const runtime = { ctx: {}, store, config: { workspace: root }, assertLease: current => assert.equal(current, lease) }
  const gateway = new JarvisGateway(runtime)
  gateway.connectOrganization(manager, join(f.directory, 'organization.sqlite'))
  f.beforeClose(async () => { await gateway.close(); store.close() })
  const agent = { id: dshSessionId, session: { snapshotEvents: () => [
    { type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: runtime.active.turn.requestId } } },
  ] } }
  function turn(id, user, enabled = true) {
    const turn = { id, source: 'user', requestId: id, createdAt: new Date().toISOString(), user, conversationId, generation, dshSessionId }
    store.addTurn(turn)
    runtime.active = { kind: 'user', turn, lease }
    runtime.allowed = () => enabled
    const origin = gateway.origin(agent)
    assert.equal(origin.conversationId, conversationId)
    assert.equal(origin.generation, generation)
    assert.equal(origin.sessionId, dshSessionId)
  }
  const parent = manager.ready('root')
  await until(async () => (await manager.delegationCatalog(parent, parent.generation)).readyInstanceIds.includes('development'),
    'Development did not confirm admission')
  return { gateway, agent, turn, manager, store, f, sources }
}

function* reply(text, args) {
  const block = args ? { type: 'tool-call', id: randomUUID(), name: text, arguments: JSON.stringify(args) }
    : { type: 'text', text }
  yield { type: 'block-start', index: 0, blockType: block.type }
  yield args ? { type: 'tool-call-delta', index: 0, id: block.id, name: text, argumentsDelta: block.arguments }
    : { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block }
  yield { type: 'finish', reason: { kind: args ? 'tool-calls' : 'stop' } }
}

const textOf = message => typeof message?.content === 'string' ? message.content
  : (message?.content ?? []).map(block => block.text ?? '').join('')

// Only routing and reading are scripted. Do not report completion or invent a repair.
function routeAndRead(f, sources) {
  const steps = new Map()
  const summary = '调查指标测试重复失败并交付验证证据'
  f.setResponder(async function* ({ tools = [], messages, sessionId }) {
    const has = name => tools.some(tool => tool.name === name)
    let card
    for (const message of [...messages].reverse()) {
      if (message.role !== 'user') continue
      try { card = JSON.parse(textOf(message)) } catch { continue }
      if (card?.kind || card?.ticket_id || card?.parent_scope) break
    }
    if (!card) return yield* reply('已保留通知。')
    const key = JSON.stringify([sessionId, card])
    const step = steps.get(key) ?? 0
    steps.set(key, step + 1)
    const last = messages.findLast(message => message.role === 'tool')
    assert.notEqual(last?.isError, true, textOf(last))
    if (has('delegation_prepare')) {
      if (!step) return yield* reply('delegation_context_read', { section: 'source', offset: 0 })
      const ancestors = card.ancestor_constraints?.length ?? 0
      if (step <= ancestors) return yield* reply('delegation_context_read', {
        section: 'ancestor_assignment', ancestorIndex: step - 1, offset: 0,
      })
      if (step === ancestors + 1) return yield* reply('delegation_prepare', { summary })
    } else if (has('orchestrator_route') && card.kind === 'candidate' && !step) {
      const delegate = card.execution_targets?.some(target => target.instanceId === 'development')
      return yield* reply('orchestrator_route', { decisions: [{
        kind: 'accept', trigger_id: card.trigger_id, title: summary, worktree_name: 'metrics-intake',
        acknowledgement: '已受理测试失败调查。', ...(delegate && { target_instance_id: 'development' }),
      }] })
    } else if (has('orchestrator_report')) {
      const resource = card.trigger.delegation.original_source.read
      if (!step) return yield* reply('orchestrator_read', { resource, offset: 0, limit: 8000 })
      if (step === 1) {
        const original = JSON.parse(textOf(last))
        assert.equal(original.resource, resource)
        sources.push({ session: sessionId, text: original.text })
      }
    }
    yield* reply('已保留原请求。')
  })
}

test('authorized metrics failure reaches native development once with the original request', { timeout: 32000 }, async t => {
  assert.ok(available, 'Set JARVIS_DSH_PACKAGE to the installed DSH package')
  const observation = observe(t)
  const { intakeObservation } = await import('../jarvis/dsh/rsi-intake.mjs')
  const preview = await intakeObservation(observation)
  assert.equal(preview.status, 'awaiting-authorization')
  const { request } = preview
  assert.ok(request.text.includes(observation.id))
  assert.ok(request.text.includes('scripts/rsi-metrics.test.mjs'))
  const { gateway, agent, turn, manager, store, f, sources } = await organization(t, observation.root)
  const intake = () => intakeObservation({ ...observation, gateway, agent })
  turn('disabled', request.text, false)
  const denied = await intake()
  assert.equal(denied.status, 'denied')
  turn('wrong', request.text + ' and publish')
  await assert.rejects(intake(), /authorization/)
  const malformed = await gateway.submit(agent, {
    operation: 'new', request: { quote: request.text, summary: request.summary },
  })
  assert.equal(malformed.status, 'denied')
  for (const id of ['disabled', 'wrong']) assert.equal(store.turn(id).gatewayReceipts?.length ?? 0, 0)
  for (const id of ['root', 'development']) assert.equal((await manager.state(id)).tickets.length, 0)

  turn('approved', request.text)
  const queued = await intake()
  assert.equal(queued.status, 'queued')
  const { commandId, workRef } = queued.receipt
  assert.ok(commandId && workRef)
  assert.equal(store.turn('approved').gatewayReceipts[0].workRef, workRef)
  const replay = await intake()
  assert.deepEqual(replay.receipt, { ...queued.receipt, status: 'replayed' })
  assert.equal(store.turn('approved').gatewayReceipts.length, 1)
  await until(() => sources.length || f.errors.length, 'Development did not read the original request')
  await Promise.all([...f.ctx.agents.list()].map(agent => agent.whenIdle()))
  assert.deepEqual(f.errors, [])
  turn('repeat', request.text)
  const repeat = await intake()
  assert.equal(repeat.status, 'resumed')
  assert.deepEqual(repeat.receipt, { ...queued.receipt, status: 'resumed' })
  const [parent, child] = await Promise.all(['root', 'development'].map(id => manager.state(id)))
  assert.equal(parent.tickets.length, 1)
  assert.equal(child.tickets.length, 1)
  assert.equal(parent.tickets[0].origin.triggerId, 'jarvis:' + commandId)
  assert.deepEqual(sources, [{ session: 'worker-' + child.tickets[0].id, text: request.text }])
  t.diagnostic(JSON.stringify({ disabled: denied.status, malformed: malformed.status, generation: gateway.origin(agent).generation,
    queued: queued.receipt, replay: replay.receipt, repeat: repeat.receipt,
    root: parent.tickets[0].id, development: child.tickets[0].id, sources }))
})
