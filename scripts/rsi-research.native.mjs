import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { available, nativeFixture } from '../jarvis/process-runtime/native-host-fixture.mjs'
import { JarvisGateway } from '../jarvis/dsh/gateway.mjs'
import { Store } from '../jarvis/store.mjs'
import { researchPackage } from './rsi-research.mjs'
import { installResponder } from './rsi-research.fixture.mjs'

for (const overbroad of [false, true]) {
  test(overbroad ? 'independent acceptance rejects a completed native ticket that would remove runtime files'
    : 'an authorized observation reaches native development once, survives replay and passes independent acceptance',
  { timeout: 49000 }, async t => {
    assert.ok(available, 'Set JARVIS_DSH_PACKAGE to the installed DSH package')
    const clean = await researchPackage({ root: process.cwd(), gateway: { origin: () => assert.fail('clean package requested work') } })
    assert.equal(clean.status, 'unchanged', clean.error)
    const root = mkdtempSync(resolve('.artifacts', 'rsi-native-'))
    t.diagnostic(root)
    cpSync(join(clean.dir, 'before', 'package'), root, { recursive: true })
    const manifest = join(root, 'package.json')
    const good = readFileSync(manifest, 'utf8')
    const old = good.replace('!jarvis/dsh/**/*.test.mjs', '!jarvis/dsh/*.test.mjs')
    assert.notEqual(old, good)
    writeFileSync(manifest, old)
    const leaked = ['desktop-entry/client', 'desktop-entry/desktop-entry-host', 'desktop-entry/model-host',
      'desktop-entry/model-host-official', 'panel/client'].map(name => 'jarvis/dsh/' + name + '.test.mjs')
    for (const path of leaked) copyFileSync(path, join(root, path))
    const observation = await researchPackage({ root })
    assert.equal(observation.status, 'awaiting-authorization', observation.error)
    const request = observation.research.request
    assert.deepEqual(request.leaks, leaked.sort())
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
    installResponder(f, manager, request, overbroad)
    for (const id of ids) await manager.start(id)
    const store = new Store(join(f.directory, 'conversation.sqlite'))
    const { conversationId, generation, dshSessionId } = store.initializeSessionBinding()
    const lease = {}
    let enabled = false
    const runtime = { ctx: {}, store, allowed: () => enabled, assertLease: current => assert.equal(current, lease) }
    const gateway = new JarvisGateway(runtime)
    gateway.connectOrganization(manager, join(f.directory, 'organization.sqlite'))
    f.beforeClose(async () => { await gateway.close(); store.close() })
    const agent = { id: dshSessionId, session: { snapshotEvents: () => [
      { type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: runtime.active.turn.requestId } } },
    ] } }
    function startTurn(id) {
      const turn = { id, source: 'user', requestId: id, createdAt: new Date().toISOString(),
        user: request.text, conversationId, generation, dshSessionId }
      store.addTurn(turn)
      runtime.active = { kind: 'user', turn, lease }
    }
    const options = { root, gateway, agent, developerId: 'development' }
    startTurn('disabled')
    const denied = await researchPackage(options)
    assert.equal(denied.research.receipt.status, 'denied', denied.error)
    enabled = true
    startTurn('operator-' + request.id)
    const queued = await researchPackage(options)
    assert.equal(queued.research?.receipt?.status, 'queued', queued.error)
    assert.equal(store.turn(runtime.active.turn.id).gatewayReceipts[0].workRef, queued.research.receipt.workRef)
    assert.equal(readFileSync(manifest, 'utf8'), old)
    if (overbroad) startTurn('resume-' + request.id)
    const result = await researchPackage({ ...options, waitMs: 20000, apply: true })
    await Promise.all([...f.ctx.agents.list()].map(agent => agent.whenIdle()))
    const states = await Promise.all(ids.map(id => manager.state(id)))
    writeFileSync(join(root, 'native-result.json'), JSON.stringify({ queued, result, states, calls: f.modelCalls.length,
      errors }, null, 2))
    assert.equal(result.status, overbroad ? 'failed' : 'applied', result.error ?? JSON.stringify(result.research))
    assert.equal(result.research.receipt.status, overbroad ? 'resumed' : 'replayed')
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
    if (overbroad) {
      assert.match(result.error, /scope/)
      assert.equal(readFileSync(manifest, 'utf8'), old)
      assert.equal(JSON.parse(readFileSync(join(result.dir, 'active.json'))), 'before')
      return
    }
    assert.equal(readFileSync(manifest, 'utf8'), good)
    assert.equal(result.candidate.runtime, clean.before.runtime)
    assert.deepEqual(result.health, clean.health)
    assert.deepEqual(result.candidate.leaks, [])
    const replay = JSON.parse(readFileSync(join(result.replay, 'result.json')))
    assert.equal(replay.status, 'unchanged')
    assert.equal(replay.baseArchive, result.candidateArchive)
    assert.equal(replay.baseArchive, clean.baseArchive)
  })
}
