import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeFixture } from '../jarvis/process-runtime/native-host-fixture.mjs'
import { JarvisGateway } from '../jarvis/dsh/gateway.mjs'
import { Store } from '../jarvis/store.mjs'
import { researchPackage } from './rsi-research.mjs'
import { installResponder } from './rsi-research.fixture.mjs'

async function waitForDevelopment(manager) {
  const parent = manager.ready('root')
  const generation = parent.generation
  const deadline = Date.now() + 10000
  do {
    const catalog = await manager.delegationCatalog(parent, generation)
    if (catalog.readyInstanceIds.includes('development')) return
    await delay(150)
  } while (Date.now() < deadline)
  assert.fail('Development did not confirm admission before submission')
}

export async function deliver(t, { root, request, propose, worker, resume = false, afterDelivery }) {
  assert.notEqual(Boolean(worker), Boolean(propose))
  const manifest = join(root, 'package.json')
  const old = readFileSync(manifest, 'utf8')
  const f = await nativeFixture(t, { managementOnly: true, realCapabilities: true, inherited: [], local: [], allowedTools: [] })
  const Manager = await f.managerClass()
  const ids = ['root', 'development']
  const rootDir = join(f.directory, 'organizations')
  const instances = ids.map(instanceId => ({
    instanceId, organizationName: instanceId, brainName: instanceId + ' brain',
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'),
    model: f.config.model, maxWorkers: 1, workerTools: ['read', 'write'],
    ...(instanceId === 'root' ? { children: ['development'] } : { parents: ['root'] }),
  }))
  const manager = new Manager(f.ctx, { rootDir, instances })
  f.beforeClose(() => manager.close())
  const errors = []
  f.beforeClose(f.ctx.on('agent/error', ({ agent, error }) => errors.push({ session: agent.id, message: error.message })))
  installResponder(f, manager, request, propose, worker)
  for (const id of ids) await manager.start(id)
  const store = new Store(join(f.directory, 'conversation.sqlite'))
  const { conversationId, generation, dshSessionId } = store.initializeSessionBinding()
  const lease = {}
  let enabled = false
  const runtime = { ctx: {}, store, allowed: () => enabled, assertLease: current => assert.equal(current, lease) }
  const gateway = new JarvisGateway(runtime)
  gateway.connectOrganization(manager, join(f.directory, 'organization.sqlite'))
  f.beforeClose(async () => { await gateway.close(); store.close() })
  if (worker) f.beforeClose(worker.close)
  const agent = { id: dshSessionId, session: { snapshotEvents: () => [
    { type: 'turn/start' }, { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: runtime.active.turn.requestId } } },
  ] } }
  function startTurn(id, text = request.text) {
    const turn = { id, source: 'user', requestId: id, createdAt: new Date().toISOString(),
      user: text, conversationId, generation, dshSessionId }
    store.addTurn(turn)
    runtime.active = { kind: 'user', turn, lease }
  }
  const options = { root, gateway, agent, developerId: 'development' }
  startTurn('disabled')
  const denied = await researchPackage(options)
  assert.equal(denied.research.receipt.status, 'denied', denied.error)
  await waitForDevelopment(manager)
  enabled = true
  startTurn('operator-' + request.id)
  const queued = await researchPackage(options)
  assert.equal(queued.research?.receipt?.status, 'queued', queued.error)
  assert.equal(store.turn(runtime.active.turn.id).gatewayReceipts[0].workRef, queued.research.receipt.workRef)
  assert.equal(readFileSync(manifest, 'utf8'), old)
  // A synchronous re-pack can starve the host's admission RPC while routing is in flight.
  const deadline = Date.now() + 10000
  while (!(await manager.state('development')).tickets.length) {
    assert.ok(!errors.length, errors[0]?.message)
    assert.ok(Date.now() < deadline, 'Development did not receive the queued work')
    await delay(150)
  }
  if (worker) {
    const until = Date.now() + 320000
    const workRef = queued.research.receipt.workRef
    for (;;) {
      const detail = await gateway.query({ operation: 'get', workRef }, lease)
      assert.equal(detail.workRef, workRef)
      if (detail.status === 'completed') break
      const failure = errors.find(error => error.message !== 'Ticket ended; new work needs a new authorized ticket')
      assert.ok(!failure, failure?.message)
      assert.ok(detail.status === 'queued' || ['working', 'idle'].includes(detail.status?.stage)
        || (detail.status?.stage === 'person' && detail.status.action === 'review'), JSON.stringify(detail.status))
      assert.ok(Date.now() < until, 'Worker did not finish')
      await delay(500)
    }
  }
  if (resume) startTurn('resume-' + request.id)
  const result = await researchPackage({ ...options, waitMs: 20000, apply: true })
  await Promise.all([...f.ctx.agents.list()].map(agent => agent.whenIdle()))
  const states = await Promise.all(ids.map(id => manager.state(id)))
  writeFileSync(join(root, 'native-result.json'), JSON.stringify({ queued, result, states, calls: f.modelCalls.length,
    errors }, null, 2))
  assert.ok(result.research?.artifact, result.error ?? JSON.stringify(result.research))
  assert.equal(result.research.receipt.status, resume ? 'resumed' : 'replayed')
  assert.equal(result.research.receipt.workRef, queued.research.receipt.workRef)
  for (const state of states) {
    assert.equal(state.tickets.length, 1)
    assert.equal(state.tickets[0].ended?.outcome, 'completed')
  }
  assert.equal(result.research.artifact.instanceId, 'development')
  assert.equal(result.research.artifact.ticketId, states[1].tickets[0].id)
  assert.equal(states[0].tickets[0].origin.triggerId, 'jarvis:' + result.research.receipt.commandId)
  assert.equal(errors.length, f.errors.length)
  for (const error of errors) {
    assert.equal(error.session, 'worker-' + states[1].tickets[0].id)
    assert.equal(error.message, 'Ticket ended; new work needs a new authorized ticket')
  }
  if (afterDelivery) await afterDelivery({
    result, options, startTurn, manager, errors,
    settle: () => Promise.all([...f.ctx.agents.list()].map(agent => agent.whenIdle())),
    respond: (next, proposal) => installResponder(f, manager, next, proposal),
  })
  return result
}
