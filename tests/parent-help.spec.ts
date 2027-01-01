/** Real SQLite owners, Core admission, Worker progress and authenticated submit/query/reply/stop.
 * The fixture supplies controlled model decisions, session ids and host artifact attestations. */
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Context } from '@deepseek-ai/cordis'
import { Effects } from '../src/app/effects.ts'
import { Prompts } from '../src/app/prompts.ts'
import { Sessions } from '../src/app/sessions.ts'
import { ScopedRouter, pendingRouterRequests } from '../src/app/scoped-router.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { controlledNative } from './fixtures/native-ports.ts'
import { RouterTurn } from '../src/app/router-turn.ts'
import { messageId } from '../src/app/delivery.ts'
import { Engine, key, latestAssignment, type Policy, type Trigger } from '../src/core/index.ts'
import { pinPull } from '../src/process-runtime/pull-policy.ts'
import { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { ParentHelp, verifyHelpSnapshot } from '../src/process-runtime/parent-help.ts'
import { type DelegationRequest, type DelegationSnapshot, type VerifiedArtifact } from '../src/process-runtime/delegation-contract.ts'
import type { ArtifactReference } from '../src/process-runtime/artifact-contract.ts'
import type { TaskMaterialRequirement } from '../src/process-runtime/task-materials.ts'
import { AcceptanceSpecSchema } from '../src/core/acceptance-spec.ts'
const opened: { store: Store; directory: string }[] = []
function database() {
  const directory = mkdtempSync(join(tmpdir(), 'parent-help-')), store = new Store(join(directory, 'test.sqlite'))
  opened.push({ store, directory })
  return store
}
afterEach(() => {
  for (const { store, directory } of opened.splice(0)) { store.close(); rmSync(directory, { recursive: true, force: true }) }
})
const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
  gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
  revalidate: () => true, admitsInferred: () => false }
const common = () => ({
  policy: () => policy, scope: { scope: () => ({ listened: true as const, observed: false }) },
  assessor: { request: vi.fn(), release: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
})
function ingress(instanceId: string, parent: string, store: Store, engine: Engine, workerTools = ['read', 'bash']) {
  const inbound: InboundDelegations = new InboundDelegations({ instanceId, workerTools, allowedParents: [parent] }, store, engine, {
    prepare: async (id, _text, invocation) => {
      inbound.prepare(id, 'Check the authorized version.', invocation, { sessionId: 'agent', turn: 1, callId: 'prepare' })
      return { status: 'complete', text: 'Prepared' }
    }, cancel: async () => ({ cancelled: true }),
  })
  return inbound
}
function child(instanceId: string, tools?: string[]) {
  const store = database()
  const engine: Engine = new Engine({ ...common(), repo: store,
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) } })
  const inbound = ingress(instanceId, 'parent', store, engine, tools)
  const result = (snapshot: DelegationSnapshot) => {
    const { ticketId, assignmentId, status } = snapshot
    if (!ticketId || !assignmentId || !['completed', 'stopped'].includes(status)) return snapshot
    const version = { path: 'base.tar', size: 15, sha256: 'a'.repeat(64) }
    const url = '/jarvis/api/system/' + instanceId + '/artifacts/' + ticketId + '/@version/' + assignmentId + '/' + version.sha256 + '/' + version.path
    const file: VerifiedArtifact = { instanceId, title: 'Registered version', ticketId, assignmentId, version, url, downloadUrl: url + '?download=1' }
    return { ...snapshot, executionStopped: true, ...(instanceId === 'dev' && status === 'completed' ? { artifacts: [file] } : {}) }
  }
  const send = async (request: DelegationRequest) => {
    const envelope = { request, sourceInstanceId: 'parent' }
    if (request.operation === 'stop') return result(await inbound.receiveLifecycle(envelope))
    const first = await inbound.receive(envelope)
    if (request.operation !== 'submit') return result(first)
    inbound.tick()
    await inbound.idle(request.delegationId)
    const trigger = store.triggers.byCommand('delegation', request.commandId)!
    engine.evaluateDue()
    const candidate = engine.candidate(trigger.id)!
    const decision = engine.decide(trigger.id, { evalId: candidate.evalId, kind: 'accept', title: 'Inspect', scope: 'Verify the candidate',
      reason: 'Accepted bounded work.' })
    const ticket = store.tickets.get(decision.ticketId!)!, assignment = latestAssignment(ticket)!
    engine.assignmentStarted(ticket.id, assignment.id)
    engine.inputsDelivered(ticket.id, assignment.id, ticket.undelivered)
    engine.inputsRead(ticket.id, ticket.undelivered)
    return result(inbound.list().find(item => item.delegationId === request.delegationId)!)
  }
  const ticket = () => store.tickets.list().at(-1)!
  const ask = (version = 'commit-123', conditionsDigest?: string) => {
    engine.report(ticket().id, { state: 'progress', summary: 'Need a base', workerHelp: { request: {
      ...(conditionsDigest && { preparation: { source: 'registered-input', action: 'build', inputDigest: 'a'.repeat(64),
        dependencyLockDigest: 'b'.repeat(64), conditionsDigest } }),
      missing: 'Base version archive', version, purpose: 'Reproduce build', searched: ['approved catalog'] } } })
    engine.report(ticket().id, { state: 'progress', summary: 'Designing independent checks' })
  }
  const receive = () => {
    const current = ticket()
    engine.inputsDelivered(current.id, latestAssignment(current)!.id, current.undelivered)
    engine.inputsRead(current.id, current.undelivered)
    engine.report(current.id, { state: 'progress', summary: 'Checked the actual file',
      workerHelp: { resolved: current.workerHelp!.requests.map(request => request.id) } })
  }
  const finish = () => engine.report(ticket().id, { state: 'ready', summary: 'Done' })
  return { store, engine, inbound, send, ask, receive, finish, ticket }
}
async function fixture(count = 2, published?: () => ArtifactReference[], requirements?: TaskMaterialRequirement[], delegated = false) {
  // Each synthetic child turn runs synchronously. Let the first live poll of each
  // newly admitted assignment become due before checking its next observation.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  const advance = (ms: number) => { clock.mockReturnValue(Date.now() + ms) }
  onTestFinished(() => { clock.mockRestore() })
  const targets = Array.from({ length: count }, (_, i) => 'qa' + i)
  const children = new Map([...targets, 'dev', 'first'].map(id => [id, child(id)]))
  const config = { instanceId: 'parent', workerTools: ['read','bash'],
    delegationTargets: [...children.keys()].map(instanceId => ({ instanceId, description: instanceId,
      organizationName: instanceId, tools: ['read' as const, 'bash' as const] })) }
  const calls: DelegationRequest[] = [], relays: string[] = [], store = database()
  let proxy: DelegationExecutor
  const engine: Engine = new Engine({ ...common(), repo: store,
    delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) },
    executor: {
      start(ticket, assignment) { pinPull(store, ticket, true); return proxy.start(ticket, assignment) },
      deliver: vi.fn(), stop: (ticket, assignment) => proxy.stop(ticket, assignment),
      requestCancellation: ticket => proxy.requestCancellation(ticket.id),
    }, resultReview: { request: vi.fn(), context: (ticket, assignment) => proxy.reviewContext(ticket, assignment),
      authorize: (ticket, assignment, decision) => proxy.authorizeReview(ticket, assignment, decision) } })
  const inbound = ingress('parent', 'group', store, engine)
  const restart = (delegatedWork?: ScopedRouter['delegatedWork']) => {
    proxy = new DelegationExecutor({ ...config, delegatedWork }, store, engine, async request => {
      calls.push(request)
      // Resolve the supplier query after this round's requester queries. This leaves a deterministic revocation window.
      if (request.targetInstanceId === 'dev' && request.operation === 'query') await new Promise(resolve => setImmediate(resolve))
      return children.get(request.targetInstanceId)!.send(request)
    }, () => false, id => children.has(id), undefined, delegated ? inbound : undefined, published)
    proxy.enableHelp({ relayHelp: id => relays.push(id), promptedId: id => messageId(key(id)) })
    return proxy
  }
  const initial = restart()
  let origin: Trigger = {
    id: 'original', source: 'jarvis', threads: [{ source: 'jarvis', id: 'thread' }], actor: { source: 'jarvis', id: 'user' },
    human: true, addressed: 'direct', at: '2026-11-15T00:00:00.000Z', text: 'Verify the candidate', meta: {},
    dispatch: { commandId: 'command:original', payloadHash: key('original'), operation: 'new', expectedInitialRecipients: [] },
  }
  const request: DelegationRequest = { targetInstanceId: 'parent', delegationId: 'group-request', operation: 'submit',
    parentTicketId: 'group-ticket', parentAssignmentId: 'group-assignment', parentDecisionId: 'group-decision',
    commandId: 'group-submit', text: origin.text, path: ['group'], tools: ['read', 'bash'],
    taskContext: { scope: origin.text, strength: 'explicit', assignment: origin.text, materialMode: 'pull',
      source: { triggerId: origin.id, kind: origin.source, actor: origin.actor, human: true, at: origin.at, text: origin.text } } }
  if (delegated) {
    await inbound.receive({ sourceInstanceId: 'group', request })
    inbound.tick()
    await inbound.idle(request.delegationId)
    origin = store.triggers.byCommand('delegation', request.commandId)!
    engine.evaluateDue()
  } else engine.receive(origin)
  initial.select(origin.id, 'first', requirements)
  const ticketId = engine.decide(origin.id, { evalId: engine.candidate(origin.id)?.evalId,
    kind: 'accept', title: 'Verify', scope: origin.text, reason: 'User request' }).ticketId!
  const current = () => store.tickets.get(ticketId)!
  const assignment = () => latestAssignment(current())!
  await initial.tick()
  expect(initial.list().map(row => row.error)).toEqual([undefined])
  children.get('first')!.finish()
  advance(250)
  await initial.tick()
  const review = assignment().resultReviews!.at(-1)!
  await initial.prepareReview(ticketId, assignment().id, review.id)
  engine.resolveResultReview(ticketId, assignment().id, review.id, { kind: 'continue', targetInstanceIds: targets,
    summary: 'Verify independently', instructions: 'Check the version.' })
  await initial.tick()
  advance(250)
  const qa = targets.map(id => children.get(id)!)
  const resolve = (id: string) => proxy.resolveHelp({ request_id: id, action: 'delegate', target_instance_id: 'dev', summary: 'Prepare base.' })
  const answer = (help: NonNullable<DelegationRequest['help']>) => inbound.receive({ sourceInstanceId: 'group',
    request: { ...request, commandId: 'group-answer', operation: 'help', text: help.text, help } })
  return { calls, relays, engine, store, current, assignment, restart, qa, dev: children.get('dev')!, resolve, advance,
    inbound, answer, get proxy() { return proxy } }
}

it.each(['reentrant', 'overlapping read', 'restart', 'startup', 'paused', 'quarantined', 'retry', 'incomplete history'] as const)('records one scoped help decision before the next pass (%s)', async mode => {
  const h = await fixture(), { store, engine } = h
  h.qa[0]!.ask()
  await h.proxy.tick()
  const id = h.relays[0]!, card = engine.router.help!.card(id)!
  const args = { request_id: id, action: 'source', summary: '请核对原版资料。', source: '原始清单' } as const
  const workRef = 'JW-help', directory = opened.find(row => row.store === store)!.directory
  const states: string[] = [], committed = Promise.withResolvers<void>()
  const resource = 'decision/' + h.current().decisionId
  const native = controlledNative(async turn => {
    if (mode !== 'overlapping read') return
    // The host authorizes a parallel read first. Its invocation reaches the owner after the help decision.
    const read = async () => {
      await turn.authorize('orchestrator_read')
      await committed.promise
      return native.api().tool(turn.sessionId, 'orchestrator_read', { resource }, new AbortController().signal, turn.policy.assignmentId)
    }
    const [decision, result] = await Promise.all([read(), turn.tool('orchestrator_resolve_help', args).finally(committed.resolve)])
    expect(result).toMatchObject({ request_id: id })
    expect(states).toEqual(['decided'])
    expect(decision).toMatchObject({ ticket_id: h.current().id })
    await expect(turn.tool('orchestrator_read', { resource })).resolves.toEqual(decision)
    await expect(turn.tool('orchestrator_resolve_help', args)).rejects.toThrow('这次请求已失效。')
    await expect(native.api().tool(turn.sessionId, 'orchestrator_read', { resource }, new AbortController().signal,
      'router-request:0')).rejects.toThrow('之前的请求')
    native.emit({ kind: 'event', sessionId: turn.sessionId, event: { type: 'turn/end', seq: SessionSeq(5), time: Date.now(),
      data: { turn: 1, reason: { kind: 'completed' } } } })
    await expect(turn.authorize('orchestrator_read')).rejects.toThrow('这次请求已失效。')
  })
  function open() {
    const lifetime = new AbortController(), board = new HealthBoard(), router = new ScopedRouter(store, 'parent', engine.router)
    const context = new Context(), prompts = new Prompts(store, () => 100_000, () => [], () => false)
    const effects = new Effects(store, board)
    const sessions: Sessions = new Sessions({ context, store, prompts, effects, masterDirectory: directory,
      native: native.native.sessions, masterId: 'router', health: board.claim('models'), lifetime: lifetime.signal, closing: () => false,
      scoped: { store, router, work: () => ({ workRef, task: { text: 'Verify the candidate' } }),
        candidate: trigger => engine.candidate(trigger), delivered: evalId => engine.candidateDelivered(evalId) },
      retryReview: vi.fn(), router: () => engine.router, environment: () => [],
      tools: agent => mainTools({ store, sessions, engine, context, prompts, resources: { store },
        resolveHelp: async (input: typeof args) => {
          const result = await h.proxy.resolveHelp(input)
          if (mode === 'overlapping read') {
            // The owner has saved its answer, but only resolve_help may commit the scoped decision.
            await expect(native.deliveries[0]!.tool('orchestrator_read', { resource })).resolves.toMatchObject({ ticket_id: h.current().id })
            expect(router.lookup(id)?.state).toBe('active')
          }
          sessions.resumeRouter() // An unrelated business pass before the tool returns.
          return result
        },
        requestPass: () => {
          states.push(router.lookup(id)!.state)
          sessions.resumeRouter()
          committed.resolve()
        },
      } as unknown as MainToolsHost, agent) })
    sessions.install()
    return { sessions, router, effects, close: async () => { lifetime.abort(); await sessions.drainRouter(); sessions.dispose() } }
  }
  let app = open()
  try {
    await app.sessions.prompt('router', id, card, 'steer')
    await native.idle()
    const turn = native.deliveries[0]!
    expect(native.errors).toEqual([])
    expect(app.router.lookup(id)?.state).toBe(mode === 'overlapping read' ? 'decided' : 'active')
    if (mode === 'retry' || mode === 'incomplete history') {
      await app.close()
      const row = app.router.lookup(id)!, time = Date.now() - 60_000
      const failure = { sessionId: row.sessionId, routerRequestSeq: row.routerRequestSeq, requestId: id, turn: 1,
        code: 'PROVIDER' as const, at: new Date(time).toISOString(), model: 'available' }
      expect(engine.router.failed(failure, check => check === id)).toBe(1)
      const saved = store.get('router:envelope:' + id) as { work: Parameters<ScopedRouter['failed']>[0] }
      app.router.failed(saved.work, row, failure.code)
      h.restart()
      const history: SessionEvent[] = [
        { type: 'turn/start', seq: SessionSeq(1), time, data: { turn: 1 } },
        { type: 'user/message', seq: SessionSeq(2), time, surfaceOp: 'append', data: { id: messageId(turn.requestId),
          role: 'user', source: { kind: 'dsh-superagent', form: 'relay' }, content: [] } },
      ]
      if (mode === 'retry') history.push({ type: 'turn/end', seq: SessionSeq(3), time, data: { turn: 1,
        reason: { kind: 'error', error: { code: 'PROVIDER', message: 'Unavailable' } } } })
      native.native.sessions.inspect = async sessionId => sessionId === row.sessionId ? history : []
      app = open()
      expect(engine.router.eligible(engine.router.pending()[0]!.target, 'available')).toBe(true)
      await app.sessions.ensureRouters(directory)
      app.sessions.resumeRouter()
      const relay = 'router-retry:' + id + ':1:request:' + row.routerRequestSeq
      expect(app.effects.pending('help', relay)).toBe(mode === 'retry')
      await expect(async () => native.api().authorize(turn.sessionId, 'request')).rejects.toThrow('这次请求已失效。')
      expect(native.deliveries).toHaveLength(1)
      return
    }
    if (mode === 'overlapping read') {
      await expect(turn.authorize('orchestrator_read')).rejects.toThrow('这次请求已失效。')
      await expect(native.api().tool(turn.sessionId, 'orchestrator_read', { resource }, new AbortController().signal,
        turn.policy.assignmentId)).rejects.toThrow('这次请求已失效。')
    } else if (mode !== 'reentrant') {
      await app.close()
      // A crash between the help owner's durable decision and the scoped receipt.
      if (mode === 'quarantined') app.router.quarantine(app.router.lookup(id)!)
      else await h.proxy.resolveHelp(args)
      h.restart()
      if (mode === 'paused') store.saveSettings({ ...store.settings(), paused: true })
      app = open()
      if (mode !== 'restart') await app.sessions.ensureRouters(directory)
      if (mode === 'paused') {
        await expect(async () => native.api().authorize(turn.sessionId, 'request')).rejects.toThrow('任务已暂停')
        store.saveSettings({ ...store.settings(), paused: false })
      }
      if (mode === 'quarantined') {
        expect(app.router.lookup(id)?.state).toBe('quarantined')
        await expect(async () => native.api().authorize(turn.sessionId, 'request')).rejects.toThrow('这次请求已失效。')
        await expect(async () => { await native.api().policy(turn.sessionId, false) }).rejects.toThrow('这次请求已失效。')
        expect(native.deliveries).toHaveLength(1)
        return
      }
    } else {
      await expect(turn.tool('orchestrator_resolve_help', args)).resolves.toMatchObject({ request_id: id })
      expect(states).toEqual(['decided'])
    }
    app.sessions.resumeRouter()
    app.sessions.resumeRouter()
    expect(app.router.lookup(id)).toMatchObject({ state: 'decided', decision: { summary: args.summary, outcome: 'deferred' } })
    expect(pendingRouterRequests(store)).toEqual([])
    expect(app.router.decisionLedger.forWork(workRef)).toHaveLength(1)
    expect(native.deliveries).toHaveLength(1)
    expect(await native.api().policy(turn.sessionId, false)).toMatchObject({ sessionId: turn.sessionId })
    await native.api().authorize(turn.sessionId, 'request')
    await expect(turn.tool('orchestrator_resolve_help', args)).rejects.toThrow('这次请求已失效。')
    expect(engine.router.help!.pending()).toEqual([])
    expect(h.proxy.committedHelp(args)?.request_id).toBe(id)
    expect(native.errors).toEqual([])
  } finally { await app.close() }
})

const delegatedFixture = () => fixture(2, undefined, undefined, true)
async function forwardedHelp() {
  const h = await delegatedFixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  const card = h.relays[0]!
  const { forwarded } = await h.proxy.resolveHelp({ request_id: card, action: 'escalate', summary: 'Need the original archive.' })
  expect(h.current().workerHelp?.requests).toMatchObject([{ id: forwarded, status: 'open', forwarded: true }])
  return { h, card, forwarded }
}
async function prepareContinuation(h: Awaited<ReturnType<typeof fixture>>) {
  const ticketId = h.current().id, assignment = h.assignment(), review = assignment.resultReviews!.at(-1)!
  await h.proxy.prepareReview(ticketId, assignment.id, review.id)
  return () => h.engine.resolveResultReview(ticketId, assignment.id, review.id, { kind: 'continue', targetInstanceId: 'dev',
    summary: 'Review the remaining work', instructions: 'Resolve the remaining gap.' })
}

it('JW-1dd60ac787c2 retires a withdrawn supplier’s forwarded request before continuing a reviewed assignment', async () => {
  const h = await delegatedFixture()
  const requester = h.qa[0]!
  requester.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  h.dev.ask()
  await h.proxy.tick()
  const card = h.relays[1]!
  const { forwarded } = await h.proxy.resolveHelp({ request_id: card, action: 'escalate', summary: 'Need the original archive.' })
  expect(h.current().workerHelp?.requests).toMatchObject([{ id: forwarded, status: 'open', forwarded: true }])
  requester.engine.stopTicket(requester.ticket().id, 'Withdrew the only subscription')
  h.qa[1]!.finish()
  h.restart()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.proxy.list().find(row => row.supply)).toMatchObject({ stopped: true, finished: true, supply: { withdrawn: true } })
  expect(h.current().workerHelp?.requests).toMatchObject([{ id: forwarded, status: 'resolved', superseded: true, revision: 2 }])
  expect(h.store.get('process-delegation:help:' + card)).toMatchObject({ superseded: true })
  expect(h.store.get('process-delegation:active-help:' + card)).toBeUndefined()
  const resume = await prepareContinuation(h)
  const next = latestAssignment(resume())!
  expect(next.executionTarget).toBe('dev')
  expect(latestAssignment(resume())?.id).toBe(next.id)
  expect(h.current().workerHelp?.sequence).toBe(2)
})

it.each([true, false])('cancels the parent and retires its forwarding even when work is paused (%s)', async paused => {
  const { h, card, forwarded } = await forwardedHelp()
  policy.paused = paused
  try {
    h.engine.stopTicket(h.current().id, 'Parent is stopping')
    expect(h.current().cancellation).toBeDefined()
    expect(h.current().workerHelp?.requests).toMatchObject([{ id: forwarded, status: 'resolved', superseded: true }])
    h.restart()
    await h.proxy.tick()
    expect(h.proxy.list().filter(row => row.parallelTarget).every(row => row.stopped && row.finished)).toBe(true)
    expect(h.store.get('process-delegation:help:' + card)).toMatchObject({ superseded: true })
    expect(h.current().workerHelp?.sequence).toBe(2)
    expect(h.calls.some(call => call.operation === 'help')).toBe(false)
  } finally { policy.paused = false }
})

it.each(['card', 'index', 'live index'])('uses the actual forwarding owner with a missing %s', async missing => {
  const { h, card, forwarded } = await forwardedHelp()
  h.store.delete((missing === 'card' ? 'process-delegation:help:' : 'process-delegation:active-help:') + card)
  if (missing !== 'live index') h.restart()
  const owner = h.engine.router.help
  if (!(owner instanceof ParentHelp)) throw new Error('Missing coordination')
  owner.retireInactive(h.current())
  expect(h.current().workerHelp?.requests).toMatchObject([{ id: forwarded, status: 'open' }])
  expect(h.store.get('process-delegation:active-help:' + card)).toBe(card)
})

it.each(['healthy', 'missing card', 'missing index', 'missing both after answer', 'old worker queue'] as const)(
  'routes the upstream answer only to the original requester after restart (%s)', async mode => {
    const { h, card } = await forwardedHelp()
    const original = h.current().workerHelp!.requests[0]!
    const artifact = { instanceId: 'group', ticketId: 'group-ticket', assignmentId: 'group-assignment',
      version: { path: 'base.zip', size: 125, sha256: 'd'.repeat(64) } }
    const answer = { id: original.id, revision: original.revision, assignmentId: original.assignmentId,
      text: 'Use the approved base.', artifacts: [artifact] }
    const answered = mode === 'missing both after answer' || mode === 'old worker queue'
    if (answered) await h.answer(answer)
    if (mode === 'missing card' || mode === 'missing both after answer') h.store.delete('process-delegation:help:' + card)
    if (mode === 'missing index' || answered) {
      const ticket = h.current()
      delete ticket.workerHelp!.forwarded
      // A former owner without the index would have queued this coordinator input for a local Worker.
      if (mode === 'old worker queue') ticket.undelivered.push(ticket.inputs.find(input => input.kind === 'worker-help')!.id)
      h.store.tickets.save(ticket)
    }
    h.restart()
    if (!answered) {
      await h.proxy.tick()
      expect(h.current().workerHelp!.requests).toEqual([original])
      await h.answer(answer)
    }
    if (!answered) expect(h.current().undelivered).toEqual([])
    expect(h.inbound.handoff(h.current(), true)).toEqual([])
    expect(h.inbound.isUpstreamMaterial(h.current(), artifact)).toBe(true)
    for (let i = 0; i < 3; ++i) { h.advance(2000); await h.proxy.tick() }
    expect(h.relays).toEqual([card])
    expect(h.calls.filter(request => request.operation === 'help')).toMatchObject([
      { targetInstanceId: 'qa0', help: { text: answer.text, artifacts: [artifact] } },
    ])
    expect(h.qa[0]!.ticket().workerHelp?.requests).toMatchObject([{ status: 'answered' }])
    expect(h.qa[1]!.ticket().inputs.some(input => input.kind === 'worker-help')).toBe(false)
    expect(h.current().undelivered).toEqual([])
    expect(h.current().workerHelp!.requests).toMatchObject([{ id: original.id, status: 'resolved', revision: 3 }])
    expect(h.current().workerHelp!.requests[0]?.superseded).toBeUndefined()
    expect(h.current().inputs.filter(input => input.kind === 'worker-help')).toMatchObject([{ readAt: expect.any(String) }])
  })

it.each(['valid', 'superseded', 'changed input', 'already delivered', 'delivered then superseded'] as const)(
  'recovers only a proven pending command and its artifact grant after losing the card (%s)', async mode => {
    const { h, card } = await forwardedHelp()
    const original = h.current().workerHelp!.requests[0]!
    const artifact = { instanceId: 'group', ticketId: 'group-ticket', assignmentId: 'group-assignment',
      version: { path: 'archive.zip', size: 125, sha256: 'd'.repeat(64) } }
    await h.answer({ id: original.id, revision: original.revision, assignmentId: original.assignmentId,
      text: 'Verified archive', source: 'group', artifacts: [artifact] })
    h.advance(2000)
    await h.proxy.tick()
    expect(h.current().workerHelp!.requests).toMatchObject([{ status: 'resolved' }])
    expect(h.qa[0]!.ticket().workerHelp!.requests).toMatchObject([{ status: 'open' }])
    const pending = h.proxy.list().flatMap(row => Object.values(row.commands)).find(cmd => cmd.request.operation === 'help')!
    expect(pending.request.help?.artifacts).toEqual([artifact])
    expect(h.calls.some(request => request.operation === 'help')).toBe(false)
    const child = h.qa[0]!.ticket()
    const allowed = () => h.proxy.authorizePull('qa0', pending.request.delegationId, artifact, child.id, latestAssignment(child)!.id)
    const delivered = mode === 'already delivered' || mode === 'delivered then superseded'
    if (delivered) {
      h.advance(2000)
      await h.proxy.tick()
      expect(allowed()).toBe(true)
    }
    const ticket = h.current()
    if (mode === 'superseded' || mode === 'delivered then superseded') ticket.workerHelp!.requests[0]!.superseded = true
    if (mode === 'changed input') {
      const input = ticket.inputs.find(input => input.kind === 'worker-help')!
      input.answer.text = 'Different answer'
    }
    h.store.tickets.save(ticket)
    h.store.delete('process-delegation:help:' + card)
    h.restart()
    for (let i = 0; i < 4; ++i) { h.advance(2000); await h.proxy.tick() }
    const sent = mode === 'valid' || delivered
    expect(h.calls.filter(request => request.operation === 'help')).toEqual(sent ? [pending.request] : [])
    expect(h.qa[0]!.ticket().workerHelp!.requests).toMatchObject([{ status: sent ? 'answered' : 'open' }])
    expect(allowed()).toBe(mode === 'valid' || mode === 'already delivered')
    expect(h.proxy.authorizePull('qa1', pending.request.delegationId, artifact, child.id, latestAssignment(child)!.id)).toBe(false)
    if (sent) expect(h.relays).toEqual([card])
  })

async function transferAfterCardLoss(ticks: 1 | 2, lost: 'card' | 'both') {
  const { h, card } = await forwardedHelp()
  const team = h.qa[0]!, child = team.ticket(), previous = latestAssignment(child)!.id
  const original = h.current().workerHelp!.requests[0]!
  const artifact = { instanceId: 'group', ticketId: 'group-ticket', assignmentId: 'group-assignment',
    version: { path: 'archive.zip', size: 125, sha256: 'd'.repeat(64) } }
  await h.answer({ id: original.id, revision: original.revision, assignmentId: original.assignmentId,
    text: 'Verified archive', source: 'group', artifacts: [artifact] })
  const tick = async () => { h.advance(2000); await h.proxy.tick() }
  const replies = () => h.calls.filter(request => request.operation === 'help')
  for (let i = 0; i < ticks; ++i) await tick()
  expect(replies()).toHaveLength(ticks - 1)
  const delegation = h.proxy.list().find(row => row.parallelTarget === 'qa0')!.request.delegationId
  h.store.delete('process-delegation:help:' + card)
  if (lost === 'both') {
    const ticket = h.current()
    delete ticket.workerHelp!.forwarded
    h.store.tickets.save(ticket)
  }
  team.engine.assignmentInterrupted(child.id, previous)
  const replacement = latestAssignment(team.ticket())!.id
  expect(replacement).not.toBe(previous)
  team.engine.assignmentStarted(child.id, replacement)
  const allowed = (assignmentId: string) => h.proxy.authorizePull('qa0', delegation, artifact, child.id, assignmentId)
  expect(allowed(replacement)).toBe(false)
  return { h, team, child, previous, replacement, card, original, artifact, tick, replies, delegation, allowed }
}

it.each([
  { ticks: 1, lost: 'card' }, { ticks: 1, lost: 'both' },
  { ticks: 2, lost: 'card' }, { ticks: 2, lost: 'both' },
] as const)('transfers one forwarded answer across restart (polls=$ticks, lost=$lost)', async ({ ticks, lost }) => {
  const { h, team, child, previous, replacement, card, original, artifact, tick, replies, delegation, allowed } =
    await transferAfterCardLoss(ticks, lost)
  for (let restart = 0; restart < 2; ++restart) {
    h.restart()
    for (let i = 0; i < 4; ++i) await tick()
    expect(h.current().workerHelp!.requests).toMatchObject([{ id: original.id, status: 'resolved' }])
    expect(team.ticket().workerHelp!.requests).toMatchObject([{ status: 'answered', assignmentId: replacement }])
    expect(replies()).toMatchObject([{ targetInstanceId: 'qa0', help: { assignmentId: ticks === 1 ? replacement : previous,
      text: 'Verified archive', artifacts: [artifact] } }])
    expect(h.relays).toEqual([card])
    expect(allowed(previous)).toBe(false)
    expect(allowed(replacement)).toBe(true)
    expect(h.proxy.authorizePull('qa1', delegation, artifact, child.id, replacement)).toBe(false)
    const changed = { ...artifact, version: { ...artifact.version, sha256: 'e'.repeat(64) } }
    expect(h.proxy.authorizePull('qa0', delegation, changed, child.id, replacement)).toBe(false)
  }
  team.receive()
  h.qa.forEach(child => child.finish())
  await tick()
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(true)
})

it('retains proof of a resolved reply after a later replacement without transferring the artifact grant', async () => {
  const { h, team, child, previous, replacement, tick, allowed, replies } = await transferAfterCardLoss(2, 'both')
  h.restart()
  await tick()
  expect(allowed(replacement)).toBe(true)
  team.receive()
  await tick()
  team.engine.assignmentInterrupted(child.id, replacement)
  const next = latestAssignment(team.ticket())!.id
  expect(next).not.toBe(replacement)
  team.engine.assignmentStarted(child.id, next)
  const inputs = team.ticket().undelivered
  team.engine.inputsDelivered(child.id, next, inputs)
  team.engine.inputsRead(child.id, inputs)
  await tick()
  expect([previous, replacement, next].map(allowed)).toEqual([false, false, false])
  h.qa.forEach(child => child.finish())
  h.restart()
  for (let i = 0; i < 4; ++i) await tick()
  expect(replies()).toHaveLength(1)
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(true)
})

it.each(['changed input', 'new revision', 'withdrawn answer', 'revoked access'])(
  'does not transfer an unverified grant after losing both forwarding records (%s)', async mode => {
    const delivered = mode === 'withdrawn answer' || mode === 'revoked access'
    const { h, team, replacement, replies, tick, allowed } = await transferAfterCardLoss(delivered ? 2 : 1, 'both')
    const ticket = h.current()
    if (mode === 'changed input') ticket.inputs.find(input => input.kind === 'worker-help')!.answer.text = 'Different answer'
    if (mode === 'withdrawn answer') ticket.workerHelp!.requests[0]!.superseded = true
    h.store.tickets.save(ticket)
    if (mode === 'new revision') {
      const request = team.ticket().workerHelp!.requests[0]!
      team.engine.report(team.ticket().id, { state: 'progress', summary: 'Need a different version',
        workerHelp: { request: { id: request.id, missing: request.missing, version: 'commit-456' } } })
    }
    h.restart()
    for (let i = 0; i < 4; ++i) await tick()
    if (mode === 'revoked access') {
      expect(allowed(replacement)).toBe(true)
      h.proxy.narrowCapabilities(['bash'], [])
    }
    expect(allowed(replacement)).toBe(false)
    expect(replies()).toHaveLength(delivered ? 1 : 0)
    expect(team.ticket().workerHelp!.requests).toMatchObject([{ status: delivered ? 'answered' : 'open' }])
  })

it('never restores a superseded answer for a newer child revision when the old card was lost', async () => {
  const { h, card } = await forwardedHelp()
  const original = h.current().workerHelp!.requests[0]!
  await h.answer({ id: original.id, revision: original.revision, assignmentId: original.assignmentId, text: 'Old location' })
  h.engine.finishForwardedHelp(h.current().id, original.assignmentId, original.id, true)
  h.store.delete('process-delegation:help:' + card)
  const child = h.qa[0]!, ticket = child.ticket(), old = ticket.workerHelp!.requests[0]!
  child.engine.report(ticket.id, { state: 'progress', summary: 'Need the latest version',
    workerHelp: { request: { id: old.id, missing: old.missing, version: 'commit-456' } } })
  h.restart()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.current().workerHelp!.requests).toMatchObject([{ id: original.id, status: 'resolved', superseded: true }])
  expect(child.ticket().workerHelp!.requests).toMatchObject([{ id: old.id, revision: 2, status: 'open' }])
  expect(h.engine.router.help!.pending()).toMatchObject([{ id: h.relays[1] }])
  expect(h.calls.some(request => request.operation === 'help')).toBe(false)
})

it('retires a stale card on an empty final checkpoint without accepting a rollback of observed help or closing a sibling', async () => {
  const h = await delegatedFixture()
  h.qa.forEach(team => team.ask())
  await h.proxy.tick()
  for (const id of h.relays) await h.proxy.resolveHelp({ request_id: id, action: 'escalate', summary: 'Need the original archive.' })
  const owner = h.engine.router.help
  if (!(owner instanceof ParentHelp)) throw new Error('Missing coordination')
  const row = h.proxy.list().find(row => row.request.targetInstanceId === 'qa0')!
  const snapshot: DelegationSnapshot = { ...row.snapshot!, status: 'completed', executionStopped: true, help: { sequence: 0, requests: [] } }
  expect(() => verifyHelpSnapshot(row, snapshot)).toThrow()
  // A historical card may survive when the corresponding checkpoint was never stored.
  verifyHelpSnapshot({ ...row, snapshot: undefined }, snapshot)
  const card = h.relays.find(id => h.store.get<{ delegationId: string }>('process-delegation:help:' + id)?.delegationId === row.request.delegationId)!
  const record = h.store.get<{ forwarded: { id: string } }>('process-delegation:help:' + card)!
  h.store.atomic(() => owner.observe({ ...row, snapshot }, h.current()))
  expect(h.store.get('process-delegation:help:' + card)).toMatchObject({ superseded: true })
  const state = h.current().workerHelp!
  expect(state.requests.find(r => r.id === record.forwarded.id)).toMatchObject({ status: 'resolved', superseded: true })
  expect(state.requests.find(r => r.id !== record.forwarded.id)).toMatchObject({ status: 'open' })
})

it('removes only the old coordinator queue entry from the ticket being authorized for continuation', async () => {
  const h = await delegatedFixture()
  h.qa.forEach(team => team.finish())
  await h.proxy.tick()
  await prepareContinuation(h)
  const branch = h.proxy.list().find(row => row.request.targetInstanceId === 'qa0')!
  const forward = h.engine.forwardWorkerHelp(h.current().id, h.assignment().id, { id: 'old-help', revision: 1,
    sequence: 1, missing: 'archive', assignmentId: 'child-worker', status: 'open' }, branch.request.delegationId)
  await h.answer({ id: forward.id, revision: forward.revision, assignmentId: forward.assignmentId, text: 'Old answer' })
  h.engine.note(h.current().id, 'Keep this unrelated input')
  const previous = h.current()
  const unrelated = previous.inputs.find(input => input.kind === 'note')!.id
  delete previous.workerHelp!.forwarded
  previous.undelivered.push(previous.inputs.find(input => input.kind === 'worker-help')!.id)
  h.store.tickets.save(previous)
  h.restart()
  const current = h.current()
  h.proxy.authorizeReview(current, latestAssignment(current)!, { kind: 'continue', targetInstanceId: 'dev',
    summary: 'Continue', instructions: 'Review outstanding inputs.' })
  expect(current.undelivered).toEqual([unrelated])
  expect(h.current().undelivered).toEqual([unrelated])
  expect(current.workerHelp?.requests).toMatchObject([{ id: forward.id, status: 'resolved', superseded: true }])
})

it.each(['missing card', 'missing index', 'former assignment'])('repairs an orphaned forwarded request at review commit after restart (%s)', async history => {
  const h = await delegatedFixture()
  h.qa.forEach(team => team.finish())
  await h.proxy.tick()
  const resume = await prepareContinuation(h)
  const target = history === 'former assignment' ? 'first' : 'qa0'
  const branch = h.proxy.list().find(row => row.request.targetInstanceId === target)!
  expect(branch.finished).toBe(true)
  const forward = h.engine.forwardWorkerHelp(h.current().id, h.assignment().id, { id: 'old-help', revision: 1,
    sequence: 1, missing: 'archive', assignmentId: 'child-worker', status: 'open' }, branch.request.delegationId)
  if (history === 'missing index') {
    const ticket = h.current()
    delete ticket.workerHelp!.forwarded
    h.store.tickets.save(ticket)
  } else if (history === 'former assignment') {
    // A retry transferred the outstanding request, but its old child card still names the original assignment.
    const { delegationId, parentAssignmentId } = branch.request
    const id = key('parent-help', delegationId, 'old-help', '1', 'child-worker')
    h.store.set('process-delegation:help:' + id, { id, ticketId: h.current().id, assignmentId: parentAssignmentId, delegationId,
      request: { id: 'old-help', revision: 1, sequence: 1, missing: 'archive', assignmentId: 'child-worker', status: 'open' },
      forwarded: { id: forward.id, revision: 1 } })
  }
  h.restart()
  expect(latestAssignment(resume())?.executionTarget).toBe('dev')
  expect(h.current().workerHelp?.requests).toMatchObject([{ id: forward.id, status: 'resolved', forwarded: true, superseded: true }])
  expect(h.current().workerHelp?.sequence).toBe(2)
})

it.each([2, 8])('joins %i exact demands, survives restart and returns only authorized references to the original assignments', async count => {
  const h = await fixture(count)
  h.qa.forEach(team => team.ask())
  await h.proxy.tick()
  expect(h.relays).toHaveLength(count)
  expect(h.assignment().resultReviews).toBeUndefined()
  const ids = h.relays.map(id => h.resolve(id).supplier)
  expect(new Set(ids).size).toBe(1)
  h.restart()
  h.relays.forEach(id => h.resolve(id))
  await h.proxy.tick()
  const supplies = h.calls.filter(r => r.targetInstanceId === 'dev' && r.operation === 'submit')
  expect(supplies).toHaveLength(1)
  expect(supplies[0]).toMatchObject({ tools: ['read'], taskContext: { materialMode: 'pull', handoff: [] } })
  expect(JSON.stringify(supplies[0])).not.toContain('approved catalog')
  expect(h.dev.store.tickets.list()).toHaveLength(1)
  expect(h.proxy.results(h.current().id)).toHaveLength(count)
  expect(h.proxy.helpReady(h.current(), h.assignment())).toBe(false)
  h.dev.finish()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.calls.filter(r => r.operation === 'help')).toHaveLength(count)
  for (const [index, child] of h.qa.entries()) {
    const received = child.inbound.handoff(child.ticket(), true)
    expect(received).toHaveLength(1)
    const ref = received[0]!, branch = h.proxy.list().find(r => r.parallelTarget === 'qa' + index)!
    expect(h.proxy.authorizePull('qa' + index, branch.request.delegationId, ref)).toBe(true)
    expect(h.proxy.authorizePull('dev', branch.request.delegationId, ref)).toBe(false)
    expect(h.proxy.authorizeHelpArtifact('qa' + index, branch.request.delegationId, ref, child.ticket().id, 'old-assignment')).toBe(false)
    expect(h.proxy.authorizePull('qa' + index, branch.request.delegationId, { ...ref, ticketId: 'foreign' })).toBe(false)
    expect(child.ticket().inputs.filter(input => input.kind === 'worker-help')).toHaveLength(1)
    child.receive()
    child.finish()
  }
  await h.proxy.tick()
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(true)
  expect(h.proxy.artifacts(h.current().id)).toEqual([])
  expect(h.assignment().resultReviews).toHaveLength(1)
  expect(h.calls.filter(r => r.operation === 'submit')).toHaveLength(count + 2)
})

it('does not attribute an unobserved timeout to a native help turn', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  const id = h.relays[0]!, owner = h.engine.router.help!
  const record = () => h.store.get<{ turns?: { turn: number }[] }>('process-delegation:help:' + id)!
  owner.consumed(0, candidate => candidate === id)
  expect(record().turns).toBeUndefined()
  owner.consumed(1, candidate => candidate === id)
  expect(record().turns).toMatchObject([{ turn: 1 }])
})

it('recovers only the omitted card after a successful Router turn and records a new provider failure on retry', async () => {
  const h = await fixture()
  h.qa.forEach(team => team.ask())
  await h.proxy.tick()
  const [first, second] = h.relays
  expect(JSON.parse(h.engine.router.help!.card(first!)!).kind).toBe('worker_help')
  h.proxy.resolveHelp({ request_id: first!, action: 'source', source: 'approved catalog', summary: 'Check the signed source' })
  const router = h.engine.router
  const onOmission = vi.fn((event: Parameters<typeof router.failed>[0], messages: ReadonlySet<string>) =>
    router.failed(event, id => messages.has(messageId(key(id))), undefined, true))
  const tracker = new RouterTurn(() => 'provider/model', vi.fn(), onOmission)
  const time = Date.parse('2026-01-01T00:00:00Z')
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(1), time, data: { turn: 1 } },
    ...h.relays.map((id, i): SessionEvent<'user/message'> => ({ type: 'user/message', seq: SessionSeq(i + 2), time,
      surfaceOp: 'append', data: { id: messageId(key(id)), role: 'user', source: { kind: 'dsh-superagent', form: 'relay' },
        content: [{ type: 'text', text: 'help' }] } })),
    { type: 'turn/end', seq: SessionSeq(4), time, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  tracker.restore(events)
  tracker.restore(events)
  h.restart()
  const pending = router.pending()
  expect(pending).toHaveLength(1)
  const target = pending[0]!.target
  expect(target).toMatchObject({ kind: 'help', id: second })
  expect(router.eligible(target, 'provider/model')).toBe(true)
  router.sent(target)
  expect(router.eligible(target, 'provider/model')).toBe(false)
  expect(router.failed({ turn: 2, model: 'provider/model', at: new Date(time).toISOString(), code: 'PROVIDER' },
    id => id === 'router-retry:' + second + ':1')).toBe(1)
  expect(router.pending()[0]!.failure).toMatchObject({ attempt: 2, code: 'PROVIDER' })
  h.resolve(second!)
  expect(router.pending()).toEqual([])
})

it('routes only a necessary group decision to the original attention and sends the answer to one child', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  const id = h.relays[0]!
  const decision = { request_id: id, action: 'escalate' as const, summary: 'Approve access to the baseline?' }
  expect(() => h.proxy.resolveHelp(decision)).toThrow(/required decision/)
  expect(h.current().attention).toBeUndefined()
  h.proxy.resolveHelp({ ...decision, needs_user: 'authority' })
  const ticket = h.current()
  expect(ticket.attention?.question).toBe(decision.summary)
  expect(h.assignment().execution?.lastWorkerReport).toBeNull()
  await h.proxy.tick()
  expect(h.current().attention).toEqual(ticket.attention)
  const response: Trigger = { id: 'user-answer', source: 'jarvis', threads: [{ source: 'jarvis', id: 'answer-thread' }],
    actor: { source: 'jarvis', id: 'user' }, human: true, addressed: 'direct', at: '2026-11-15T00:00:05.000Z',
    text: 'Use the existing read-only account.', meta: {},
    dispatch: { operation: 'answer', expectedInitialRecipients: [], commandId: 'user-decision', payloadHash: key('user-decision'),
      targetTicketId: ticket.id, attentionId: ticket.attention!.id, controlPrecondition: { mandateDecisionId: ticket.decisionId } } }
  h.engine.receive(response)
  h.engine.attach(ticket.id, response.id)
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.proxy.list().map(row => row.error).filter(Boolean)).toEqual([])
  expect(h.calls.filter(r => r.operation === 'help' || r.operation === 'answer')).toMatchObject([
    { operation: 'help', targetInstanceId: 'qa0', help: { text: response.text } },
  ])
  expect(h.current().undelivered).toHaveLength(1)
  h.qa[0]!.receive()
  await h.proxy.tick()
  expect(h.current().attention).toBeUndefined()
  expect(h.assignment().execution?.lastWorkerReport).toBeNull()
  expect(h.current().undelivered).toEqual([])
})

it('keeps distinct build conditions separate even if the requested version and label match', async () => {
  const h = await fixture(3)
  h.qa.forEach((team, index) => team.ask('same-version', (index === 2 ? 'd' : 'c').repeat(64)))
  await h.proxy.tick()
  const ids = h.relays.map(id => h.resolve(id).supplier)
  expect(ids).toHaveLength(3)
  expect(new Set(ids).size).toBe(2)
})

it('separates versions, stops outstanding supplies and drops late controls when cancelled', async () => {
  const h = await fixture()
  h.qa.forEach((team, i) => team.ask('revision-' + i))
  await h.proxy.tick()
  const ids = h.relays.map(id => h.resolve(id).supplier)
  expect(new Set(ids).size).toBe(2)
  await h.proxy.tick()
  h.engine.stopTicket(h.current().id, 'user cancelled')
  await h.proxy.tick()
  const suppliers = h.proxy.list().filter(row => row.supply)
  expect(suppliers).toHaveLength(2)
  expect(suppliers.every(row => row.snapshot?.executionStopped && row.finished)).toBe(true)
  expect(h.calls.filter(r => r.targetInstanceId === 'dev' && r.operation === 'stop')).toHaveLength(2)
  expect(h.calls.filter(r => r.operation === 'help')).toHaveLength(0)
})

it('retains an unmet check when a supplier fails, then permits review without accepting it as a pass', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  h.dev.engine.report(h.dev.ticket().id, { state: 'failed', summary: 'Missing source' })
  await h.proxy.tick()
  await h.proxy.tick()
  await h.proxy.tick()
  const reply = h.calls.find(r => r.operation === 'help')
  expect(reply?.help?.artifacts).toBeUndefined()
  expect(reply?.help?.text).toContain('未能交付')
  h.qa[0]!.receive()
  h.qa.forEach(team => team.finish())
  await h.proxy.tick()
  expect(h.proxy.helpReady(h.current(), h.assignment())).toBe(true)
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(false)
  expect(() => h.proxy.authorizeReview(h.current(), h.assignment(), { kind: 'accept', summary: 'Attempt' })).toThrow(/help/i)
})

it('withdraws a stopped subscriber without cancelling a peer or exposing materials to the stopped task', async () => {
  const h = await fixture()
  h.qa.forEach(team => team.ask())
  await h.proxy.tick()
  h.relays.forEach(h.resolve)
  await h.proxy.tick()
  const leaving = h.qa[0]!
  leaving.engine.stopTicket(leaving.ticket().id, 'withdrew')
  await h.proxy.tick()
  h.restart()
  h.dev.finish()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.calls.filter(r => r.operation === 'help')).toMatchObject([{ targetInstanceId: 'qa1' }])
  expect(h.calls.filter(r => r.targetInstanceId === 'dev' && r.operation === 'submit')).toHaveLength(1)
})

it.each(['new', 'pending'] as const)('rechecks the execution stage of an untyped %s material request after restart', async mode => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  if (mode === 'pending') h.resolve(h.relays[0]!)
  h.restart(() => { throw new Error('请先核对原方案和独立评审结果。') })
  if (mode === 'new') expect(() => h.resolve(h.relays[0]!)).toThrow()
  await h.proxy.tick()
  expect(h.calls.filter(r => r.operation === 'submit' && r.targetInstanceId === 'dev')).toHaveLength(0)
  expect(h.dev.store.tickets.list()).toEqual([])
})

it('does not submit a material request relabelled as a planning delegation across restart', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  const supplier = h.proxy.list().find(row => row.supply)!
  supplier.request.delegatedWork = { kind: 'planning', designOwnerInstanceId: 'parent' }
  h.store.set('process-delegation:out:' + key('help-supply', supplier.request.delegationId), supplier)
  h.restart()
  await h.proxy.tick()
  expect(h.calls.filter(r => r.operation === 'submit' && r.targetInstanceId === 'dev')).toHaveLength(0)
})

it('fences a revoked supplier grant after registration but before reply delivery', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  h.dev.finish()
  await h.proxy.tick()
  h.proxy.narrowCapabilities(['read','bash'], ['qa0','qa1'].map(instanceId => ({ instanceId, organizationName: instanceId,
    description: instanceId, tools: ['read','bash'] })))
  await h.proxy.tick()
  await h.proxy.tick()
  const answers = h.calls.filter(r => r.operation === 'help')
  expect(answers).toHaveLength(1)
  expect(answers[0]!.help!.artifacts).toBeUndefined()
  expect(answers[0]!.help!.text).toContain('许可')
  expect(h.qa[0]!.inbound.handoff(h.qa[0]!.ticket(), true)).toEqual([])
})

it('rejects a late decision after new evidence, preserves receipt identity and detects dependency cycles', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  const original = h.relays[0]!
  const team = h.qa[0]!, req = team.ticket().workerHelp!.requests[0]!
  team.engine.report(team.ticket().id, { state: 'progress', summary: 'Checked another location',
    workerHelp: { request: { id: req.id, missing: req.missing, searched: ['repository'] } } })
  await h.proxy.tick()
  expect(() => h.resolve(original)).toThrow(/no longer current/)
  const current = h.relays[1]!
  const decision = h.resolve(current)
  expect(h.proxy.committedHelp({ request_id: current, action: 'delegate', target_instance_id: 'dev', summary: 'Prepare base.' })).toEqual(decision)
  expect(() => h.proxy.committedHelp({ request_id: current, action: 'unavailable', summary: 'unavailable' })).toThrow(/different decision/)
  await h.proxy.tick()
  h.dev.ask()
  await h.proxy.tick()
  expect(() => h.proxy.resolveHelp({ request_id: h.relays[2]!, action: 'delegate', target_instance_id: 'qa0', summary: 'ask QA' }))
    .toThrow(/help cycle/)
  expect(h.proxy.list().filter(row => row.supply)).toHaveLength(1)
})

it.each(['before_delivery', 'after_delivery'])('keeps a single valid answer across a verified receiving assignment change %s', async mode => {
  const h = await fixture()
  const team = h.qa[0]!
  team.ask()
  await h.proxy.tick()
  const original = latestAssignment(team.ticket())!.id
  h.proxy.resolveHelp({ request_id: h.relays[0]!, action: 'source', source: 'signed catalog', summary: 'Use the admitted source.' })
  if (mode === 'after_delivery') {
    await h.proxy.tick()
    const ticket = team.ticket()
    team.engine.inputsDelivered(ticket.id, original, ticket.undelivered)
    team.engine.inputsRead(ticket.id, ticket.undelivered)
    await h.proxy.tick()
  }
  team.engine.assignmentInterrupted(team.ticket().id, original)
  const replacement = latestAssignment(team.ticket())!.id
  expect(replacement).not.toBe(original)
  team.engine.assignmentStarted(team.ticket().id, replacement)
  await h.proxy.tick()
  await h.proxy.tick()
  team.receive()
  h.qa.forEach(child => child.finish())
  await h.proxy.tick()
  const replies = h.calls.filter(r => r.operation === 'help')
  expect(replies).toHaveLength(1)
  expect(replies[0]!.help!.assignmentId).toBe(mode === 'before_delivery' ? replacement : original)
  const row = h.proxy.list().find(value => value.parallelTarget === 'qa0')!
  expect(row.error).toBeUndefined()
  expect(Object.values(row.commands).filter(command => command.rejected)).toHaveLength(mode === 'before_delivery' ? 1 : 0)
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(true)
  expect(h.relays).toHaveLength(1)
})

it('rebinds an applied artifact answer to the confirmed successor without re-sending it or keeping the old grant', async () => {
  const h = await fixture()
  const team = h.qa[0]!
  team.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  h.dev.finish()
  await h.proxy.tick()
  await h.proxy.tick()
  const ticket = team.ticket(), previous = latestAssignment(ticket)!.id
  const delegation = h.proxy.list().find(value => value.parallelTarget === 'qa0')!.request.delegationId
  const artifact = team.inbound.handoff(ticket, true)[0]!
  team.engine.inputsDelivered(ticket.id, previous, ticket.undelivered)
  team.engine.inputsRead(ticket.id, ticket.undelivered)
  team.engine.assignmentInterrupted(ticket.id, previous)
  const replacement = latestAssignment(team.ticket())!.id
  expect(replacement).not.toBe(previous)
  team.engine.assignmentStarted(ticket.id, replacement)
  expect(h.proxy.authorizePull('qa0', delegation, artifact, ticket.id, replacement)).toBe(false)
  await h.proxy.tick()
  h.restart()
  expect(h.proxy.authorizePull('qa0', delegation, artifact, ticket.id, previous)).toBe(false)
  expect(h.proxy.authorizePull('qa0', delegation, artifact, ticket.id, replacement)).toBe(true)
  expect(h.calls.filter(r => r.operation === 'help')).toHaveLength(1)
  expect(h.calls.filter(r => r.operation === 'submit' && r.targetInstanceId === 'dev')).toHaveLength(1)
})

it('does not require a nonexistent revision-zero answer for a superseded upstream forwarding', async () => {
  const h = await fixture()
  const team = h.qa[0]!, ticket = team.ticket(), assignmentId = latestAssignment(ticket)!.id
  const forwarded = team.engine.forwardWorkerHelp(ticket.id, assignmentId, { id: 'branch-help', revision: 1,
    sequence: 1, missing: 'base', assignmentId: 'test-assignment', status: 'open' }, 'test-branch')
  await h.proxy.tick()
  expect(h.relays).toHaveLength(1)
  team.engine.finishForwardedHelp(ticket.id, assignmentId, forwarded.id, true)
  h.qa.forEach(child => child.finish())
  await h.proxy.tick()
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(true)
  expect(h.engine.router.help!.pending()).toEqual([])
  expect(h.calls.some(r => r.operation === 'help')).toBe(false)
})

it('reports a recoverable permission failure when the recipient rejects a grant in transit', async () => {
  const h = await fixture()
  const team = h.qa[0]!
  team.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  h.dev.finish()
  await h.proxy.tick()
  team.inbound.configureCapabilityLimits([{ sourceInstanceId: 'parent', tools: ['bash'] }], ['read','bash'])
  await h.proxy.tick()
  await h.proxy.tick()
  await h.proxy.tick()
  const responses = h.calls.filter(r => r.operation === 'help')
  expect(responses).toHaveLength(2)
  expect(responses[0]?.help?.artifacts).toHaveLength(1)
  expect(responses[1]?.help?.artifacts).toBeUndefined()
  expect(responses[1]?.help?.text).toContain('请核实读取许可')
  expect(team.ticket().inputs.filter(input => input.kind === 'worker-help')).toHaveLength(1)
  expect(h.resolve(h.relays[0]!).failure).toContain('权限')
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(false)
})

/** The worker can receive an answer while its previous blocked report is still the most recent report. */
async function nestedHelp(order: 'blocked-first' | 'answer-first' = 'blocked-first') {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  h.dev.ask()
  const blocked = () => h.dev.engine.report(h.dev.ticket().id, { state: 'blocked', summary: 'No source yet' })
  if (order === 'blocked-first') blocked()
  await h.proxy.tick()
  h.proxy.resolveHelp({ request_id: h.relays[1]!, action: 'source', source: 'internal manifest', summary: 'Use the registered source.' })
  await h.proxy.tick()
  if (order === 'answer-first') blocked()
  const producer = () => h.proxy.list().find(row => row.supply)!
  const command = () => Object.values(producer().commands)[0]!
  return { h, producer, command }
}

it.each(['blocked-first', 'answer-first'] as const)('waits for nested consumption, verification and delivery across restart (%s)', async order => {
  const { h, producer, command } = await nestedHelp(order)
  h.restart()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(producer().snapshot?.status).toBe('blocked')
  expect(producer().snapshot?.help?.requests[0]?.status).toBe('answered')
  expect(producer().snapshot?.awaitingWorker).toContain(command().request.commandId)
  expect(command().settled).toBeFalsy()
  expect(h.calls.filter(r => r.operation === 'stop' && r.targetInstanceId === 'dev')).toHaveLength(0)
  expect(() => h.qa[0]!.receive()).toThrow(/Read and verify/)
  const current = h.dev.ticket()
  h.dev.engine.inputsDelivered(current.id, latestAssignment(current)!.id, current.undelivered)
  await h.proxy.tick()
  expect(command().settled).toBeFalsy()
  h.dev.engine.inputsRead(current.id, current.undelivered)
  h.restart()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(command().settled).toBe(true)
  expect(producer().stopped).toBeFalsy()
  expect(h.proxy.helpReady(h.current(), h.assignment())).toBe(false)
  expect(() => h.dev.finish()).toThrow(/Resolve pending/)
  h.dev.receive()
  await h.proxy.tick()
  expect(producer().snapshot?.help?.requests[0]?.status).toBe('resolved')
  expect(producer().finished).toBeFalsy()
  h.dev.finish()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(producer().finished).toBe(true)
  expect(h.calls.filter(r => r.operation === 'stop' && r.targetInstanceId === 'dev')).toHaveLength(0)
  expect(h.calls.filter(r => r.operation === 'help').map(r => r.targetInstanceId)).toEqual(['dev', 'qa0'])
  h.qa[0]!.receive()
  h.qa.forEach(team => team.finish())
  h.advance(2000) // The independent sibling had no help request to wake its next poll.
  await h.proxy.tick()
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(true)
  expect(h.assignment().resultReviews).toHaveLength(1)
})

it('retires an unread nested reply only after actual cancellation and verified cleanup', async () => {
  const { h, producer, command } = await nestedHelp()
  expect(command().settled).toBeFalsy()
  h.engine.stopTicket(h.current().id, 'cancelled by the owner')
  h.restart()
  await h.proxy.tick()
  expect(command()).toMatchObject({ settled: true, rejected: true })
  expect(producer()).toMatchObject({ stopped: true, finished: true, snapshot: { executionStopped: true } })
  expect(h.dev.ticket().ended?.outcome).toBe('stopped')
  expect(h.calls.filter(r => r.operation === 'stop' && r.targetInstanceId === 'dev')).toHaveLength(1)
  expect(h.calls.filter(r => r.operation === 'help' && r.targetInstanceId === 'qa0')).toHaveLength(0)
  expect(h.assignment().resultReviews).toBeUndefined()
})

it('allows a fresh failure after reading a nested answer to proceed to failure review', async () => {
  const { h, producer, command } = await nestedHelp()
  const current = h.dev.ticket()
  h.dev.engine.inputsRead(current.id, current.undelivered)
  h.dev.engine.report(current.id, { state: 'blocked', summary: 'No source yet' })
  await h.proxy.tick()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(producer().supply?.result?.help?.failureAfterRead).toBe(2)
  expect(producer().finished).toBe(true)
  expect(command().settled).toBe(true)
  expect(h.calls.find(r => r.operation === 'help' && r.targetInstanceId === 'qa0')?.help?.text).toContain('未能交付')
  h.qa[0]!.receive()
  h.qa.forEach(team => team.finish())
  h.advance(2000)
  await h.proxy.tick()
  expect(h.assignment().resultReviews).toHaveLength(1)
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(false)
})

it.each(['inflight', 'finished'] as const)('keeps one %s producer when the same requester adds evidence', async status => {
  const h = await fixture()
  const team = h.qa[0]!
  team.ask('commit-123', 'd'.repeat(64))
  await h.proxy.tick()
  const first = h.resolve(h.relays[0]!)
  await h.proxy.tick()
  const req = team.ticket().workerHelp!.requests[0]!
  team.engine.report(team.ticket().id, { state: 'progress', summary: 'Checked another location',
    workerHelp: { request: { id: req.id, missing: status === 'finished' ? '请补齐恢复基线需要的归档。' : req.missing, searched: ['repository'] } } })
  await h.proxy.tick()
  h.restart()
  if (status === 'finished') h.dev.finish()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.calls.filter(r => r.operation === 'help')).toHaveLength(0)
  expect(() => h.resolve(h.relays[0]!)).toThrow(/no longer current/)
  const next = h.resolve(h.relays[1]!)
  expect(next.supplier).toBe(first.supplier)
  expect(next.failure).toBeUndefined()
  if (status === 'inflight') h.dev.finish()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.calls.filter(r => r.operation === 'stop' && r.targetInstanceId === 'dev')).toHaveLength(0)
  expect(h.calls.filter(r => r.operation === 'submit' && r.targetInstanceId === 'dev')).toHaveLength(1)
  expect(h.calls.filter(r => r.operation === 'help')).toMatchObject([{ help: { id: req.id, revision: 2, artifacts: [{ version: { path: 'base.tar' } }] } }])
  expect(h.proxy.list().find(r => r.supply)?.supply?.subscribers).toEqual([h.relays[1]])
  team.receive()
  h.qa.forEach(team => team.finish())
  await h.proxy.tick()
  expect(h.proxy.helpReady(h.current(), h.assignment(), true)).toBe(true)
})

it('detaches a changed dependency and drains its old producer only after the last subscriber changes', async () => {
  const h = await fixture()
  h.qa.forEach(team => team.ask('commit-123', 'b'.repeat(64)))
  await h.proxy.tick()
  const first = h.relays.map(h.resolve)[0]!
  await h.proxy.tick()
  const change = (team: typeof h.dev) => {
    const req = team.ticket().workerHelp!.requests[0]!
    team.engine.report(team.ticket().id, { state: 'progress', summary: 'Runtime has changed',
      workerHelp: { request: { id: req.id, missing: req.missing, preparation: { ...req.preparation!, conditionsDigest: 'e'.repeat(64) } } } })
  }
  change(h.qa[0]!)
  await h.proxy.tick()
  const next = h.resolve(h.relays[2]!)
  expect(next.supplier).not.toBe(first.supplier)
  await h.proxy.tick()
  expect(h.calls.some(call => call.operation === 'stop' && call.delegationId === first.supplier)).toBe(false)
  h.restart()
  change(h.qa[1]!)
  await h.proxy.tick()
  expect(h.resolve(h.relays[3]!).supplier).toBe(next.supplier)
  await h.proxy.tick()
  expect(h.calls.filter(call => call.operation === 'stop' && call.delegationId === first.supplier)).toHaveLength(1)
  expect(h.calls.some(call => call.operation === 'stop' && call.delegationId === next.supplier)).toBe(false)
  expect(h.calls.filter(call => call.operation === 'submit' && call.targetInstanceId === 'dev')).toHaveLength(2)
})

const preparation = { source: 'registered-input', action: 'build', inputDigest: 'a'.repeat(64),
  dependencyLockDigest: 'b'.repeat(64), conditionsDigest: 'c'.repeat(64) }
it.each([false, true])('joins the same production facts across different prose, explicit output = %s', async named => {
  const h = await fixture()
  for (const [i, team] of h.qa.entries()) team.engine.report(team.ticket().id, { state: 'progress', summary: 'Need base',
    workerHelp: { request: { missing: i ? (named ? '还原环境需要对应的基础归档' : 'Please supply the base archive.') : 'Please supply the base archive',
      preparation: { ...preparation, ...(named && { outputId: 'archives/base' }) },
      version: 'commit-123', purpose: named && i ? 'Validate date handling' : 'Reproduce build' } } })
  await h.proxy.tick()
  h.relays.forEach(h.resolve)
  h.restart()
  await h.proxy.tick()
  expect(h.dev.store.tickets.list()).toHaveLength(1)
  expect(h.calls.filter(call => call.operation === 'submit' && call.targetInstanceId === 'dev')).toHaveLength(1)
  expect(h.proxy.list().find(row => row.supply)?.supply?.subscribers).toHaveLength(2)
})

it('separates distinct production outputs, inputs, locks, sources, actions and independent requests', async () => {
  const h = await fixture(8)
  const variants = [{}, { outputId: 'archives/delta' }, { inputDigest: 'e'.repeat(64) }, { dependencyLockDigest: null },
    { source: 'other-source' }, { action: 'package' }, { independent: true as const }, { independent: true as const }]
  for (const [i, team] of h.qa.entries()) team.engine.report(team.ticket().id, { state: 'progress', summary: 'Need deliverable',
    workerHelp: { request: { missing: 'Archive', version: 'commit-123', purpose: 'Reproduce build',
      preparation: { ...preparation, outputId: 'archives/base', ...variants[i] } } } })
  await h.proxy.tick()
  expect(new Set(h.relays.map(id => h.resolve(id).supplier)).size).toBe(8)
})

it('revalidates the published version, active supply assignment and its own operation conditions, never a sibling grant', async () => {
  const delta = { instanceId: 'dev', ticketId: 'old-ticket', assignmentId: 'old-assignment',
    version: { path: 'delta.zip', size: 125, sha256: 'd'.repeat(64) } }
  const privateRef = { ...delta, instanceId: 'qa1', version: { ...delta.version, path: 'private-draft.zip' } }
  const published = [delta]
  const requirements: TaskMaterialRequirement[] = ['dev', 'qa1'].map(targetInstanceId => ({
    id: 'source-' + targetInstanceId, kind: 'artifact', targetInstanceId, resource: targetInstanceId + '-requirement',
    operation: 'read', tool: 'read', required: true, description: 'Only for the named target' }))
  const h = await fixture(2, () => published, requirements)
  h.qa[0]!.ask()
  await h.proxy.tick()
  const id = h.resolve(h.relays[0]!).supplier!
  await h.proxy.tick()
  const submit = h.calls.find(call => call.delegationId === id && call.operation === 'submit')!
  expect(submit.taskContext?.handoff).toEqual([delta])
  expect(submit.taskContext?.materialRequirements).toEqual([requirements[0]])
  expect(JSON.stringify(submit)).not.toContain('qa1-requirement')
  const ticket = h.dev.ticket(), assignment = latestAssignment(ticket)!
  const authorized = () => h.proxy.authorizePull('dev', id, delta, ticket.id, assignment.id)
  expect(authorized()).toBe(true)
  expect(h.proxy.authorizePull('dev', id, delta, ticket.id, 'retired')).toBe(false)
  expect(h.proxy.authorizePull('dev', id, delta, 'another-ticket', assignment.id)).toBe(false)
  expect(h.proxy.authorizePull('qa1', id, delta, ticket.id, assignment.id)).toBe(false)
  expect(h.proxy.authorizePull('dev', id, privateRef, ticket.id, assignment.id)).toBe(false)
  published.splice(0, 1, privateRef)
  expect(authorized()).toBe(false)
  expect(h.proxy.authorizePull('dev', id, privateRef, ticket.id, assignment.id)).toBe(false)
  published.splice(0, 1, delta)
  h.restart()
  expect(authorized()).toBe(true)
  h.proxy.narrowCapabilities(['read', 'bash'], ['qa0', 'qa1'].map(instanceId => ({ instanceId, organizationName: instanceId,
    description: instanceId, tools: ['read', 'bash'] })))
  expect(authorized()).toBe(false)
})

it('does not infer a shared production from a missing version or purpose', async () => {
  const h = await fixture()
  h.qa.forEach(team => team.engine.report(team.ticket().id, { state: 'progress', summary: 'Need deliverable',
    workerHelp: { request: { missing: 'Archive', preparation, purpose: 'Reproduce build' } } }))
  await h.proxy.tick()
  expect(new Set(h.relays.map(id => h.resolve(id).supplier)).size).toBe(2)
})

it.each(['Base version archive.', '原归档仍无法取得，已复查软件仓库，请协助还原当前基线。'])(
  'retains one lookup subscription across new search evidence and an updated description (%s)', async missing => {
  const h = await fixture(), team = h.qa[0]!
  team.ask()
  await h.proxy.tick()
  const first = h.resolve(h.relays[0]!)
  await h.proxy.tick()
  const request = team.ticket().workerHelp!.requests[0]!
  team.engine.report(team.ticket().id, { state: 'progress', summary: 'Checked another location',
    workerHelp: { request: { id: request.id, missing, searched: ['repository'] } } })
  await h.proxy.tick()
  h.restart()
  await h.proxy.tick()
  expect(JSON.parse(h.engine.router.help!.card(h.relays[1]!)!).request).toMatchObject({
    id: request.id, revision: 2, missing, searched: ['approved catalog', 'repository'] })
  expect(h.resolve(h.relays[1]!).supplier).toBe(first.supplier)
  await h.proxy.tick()
  expect(h.calls.filter(call => call.operation === 'stop' && call.targetInstanceId === 'dev')).toHaveLength(0)
  expect(h.calls.filter(call => call.operation === 'submit' && call.targetInstanceId === 'dev')).toHaveLength(1)
})

it('never infers a common default output for distinct platforms without an output id', async () => {
  const h = await fixture()
  for (const [i, team] of h.qa.entries()) team.engine.report(team.ticket().id, { state: 'progress', summary: 'Need archives',
    workerHelp: { request: { missing: i ? 'Produce the Windows executable archive (windows.zip)' : 'Produce the macOS installer archive (apple.zip)',
      preparation, version: 'commit-123', purpose: 'Reproduce build' } } })
  await h.proxy.tick()
  expect(new Set(h.relays.map(id => h.resolve(id).supplier)).size).toBe(2)
  await h.proxy.tick()
  expect(h.dev.store.tickets.list()).toHaveLength(2)
})

/** Re-open the real bindings between admission and first submit, as after a host restart. */
function stagedParent(dual = false, parallel = false) {
  const store = database(), engine = new Engine({ ...common(), repo: store,
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } })
  const tools = ['read', 'write', 'bash'] as const
  const children = new Map(['planner', 'ops'].map(id => [id, child(id, [...tools])]))
  const calls: DelegationRequest[] = []
  const origin: Trigger = {
    id: 'original', source: 'jarvis', threads: [{ source: 'jarvis', id: 'thread' }], actor: { source: 'jarvis', id: 'user' },
    human: true, addressed: 'direct', at: '2026-11-15T00:00:00.000Z', text: '数据库迁移', meta: { workRef: 'work', userContext: { targetMilestone: 'pr_ready' } },
    dispatch: { commandId: 'command:original', payloadHash: key('original'), operation: 'new', expectedInitialRecipients: [] },
  }
  engine.receive(origin)
  const decision = engine.decide(origin.id, { evalId: engine.candidate(origin.id)?.evalId,
    kind: 'accept', title: origin.text, scope: origin.text, reason: 'User request' })
  const ticket = store.tickets.get(decision.ticketId!)!, assignment = latestAssignment(ticket)!
  if (parallel) assignment.executionTargets = [...children.keys()]
  else assignment.executionTarget = 'planner'
  store.tickets.save(ticket)
  pinPull(store, ticket, true)
  const restart = (delegatedWork?: ScopedRouter['delegatedWork'],
    inspectSubmission?: ConstructorParameters<typeof DelegationExecutor>[0]['inspectSubmission']) => new DelegationExecutor({
    instanceId: 'parent', workerTools: [...tools], delegatedWork, inspectSubmission,
    delegationTargets: [...children.keys()].map(instanceId => ({ instanceId, organizationName: instanceId,
      description: instanceId, tools: [...tools], roleSkills: dual ? ['sj-requirements', 'sj-quality-reviewer'] : ['sj-requirements'] })),
  }, store, engine, async request => {
    calls.push(request)
    return children.get(request.targetInstanceId)!.send(request)
  }, () => false, () => true)
  return { store, calls, restart, ticket, assignment }
}

it.each([false, true])('rechecks untyped pending delegations before sending to a child (parallel=%s)', async parallel => {
  const h = stagedParent(false, parallel)
  const old = h.restart()
  await old.start(h.ticket, h.assignment)
  expect(old.list()).toHaveLength(parallel ? 2 : 1)
  expect(old.list().every(row => !row.request.delegatedWork)).toBe(true)
  const fresh = h.restart(() => {
    if (parallel) throw new Error('无法确认这次派工的工作阶段。')
    return { kind: 'planning', designOwnerInstanceId: 'parent' }
  })
  await fresh.tick()
  expect(h.calls.filter(request => request.operation === 'submit')).toEqual([])
})

it('rechecks the original stage after async inspection before submitting to a child', async () => {
  const h = stagedParent()
  let inspected = false
  const stage: ScopedRouter['delegatedWork'] = () => inspected
    ? { kind: 'execution', designOwnerInstanceId: 'parent', requiresDesignReview: false }
    : { kind: 'planning', designOwnerInstanceId: 'parent' }
  await h.restart(stage).start(h.ticket, h.assignment)
  await h.restart(stage, async (_, target) => {
    inspected = true
    return new Map([[target, ['read', 'write', 'bash']]])
  }).tick()
  expect(inspected).toBe(true)
  expect(h.calls.filter(r => r.operation === 'submit')).toEqual([])
})

it.each(['planning', 'design_review', 'execution'] as const)(
  'checks the current %s assignment before requiring a PR from a dual-role planner', async kind => {
    const h = stagedParent(true)
    const stage: ScopedRouter['delegatedWork'] = () => kind === 'planning' ? { kind, designOwnerInstanceId: 'parent' }
      : kind === 'design_review' ? { kind, designOwnerInstanceId: 'parent', authors: ['dev'], planEvidenceId: 'version' }
      : { kind, designOwnerInstanceId: 'parent', requiresDesignReview: false }
    await h.restart(stage).start(h.ticket, h.assignment)
    await h.restart(stage).tick()
    expect(h.calls.filter(r => r.operation === 'submit').map(r => r.delegatedWork?.kind))
      .toEqual(kind === 'execution' ? [] : [kind])
  })

it.each(['planning', 'design_review'] as const)('limits parent material actions on a %s delegation', async kind => {
  const h = stagedParent()
  const proxy = h.restart(() => kind === 'planning' ? { kind, designOwnerInstanceId: 'parent' }
    : { kind, designOwnerInstanceId: 'parent', authors: ['dev'], planEvidenceId: 'version' })
  await proxy.start(h.ticket, h.assignment)
  await proxy.tick()
  const request = h.calls.find(r => r.operation === 'submit')!
  const edge = { receiver: 'planner', parent: { instanceId: 'parent', ticketId: h.ticket.id, assignmentId: h.assignment.id,
    decisionId: h.ticket.decisionId, delegationId: request.delegationId } }
  const scope = proxy.authorizeScope(edge)
  if ('dynamic' in scope) throw new Error('Expected the direct document grant')
  expect(scope.tools).toContain('read')
  expect(scope.tools).toContain('write')
  expect(proxy.authorizeOperation({ ...edge, tool: 'write' }).authorized).toBe(true)
  for (const tool of ['orchestrator_inspect_github_draft', 'orchestrator_prepare_github_draft', 'orchestrator_commit_github_draft',
    'orchestrator_deliver_github_draft', 'orchestrator_verify_prior_github_draft', 'research_propose_candidate', 'run_model_verification',
    'bash', 'pwsh'] as const) {
    expect(scope.tools).not.toContain(tool)
    expect(() => proxy.authorizeOperation({ ...edge, tool })).toThrow()
  }
})

it.each(['deployed_prod', 'independent', 'coordinator'] as const)(
  'does not submit an untyped %s assignment without the stage owner', async requirement => {
    const h = stagedParent()
    if (requirement === 'deployed_prod') {
      h.ticket.acceptanceSpec = h.assignment.acceptanceSpec = AcceptanceSpecSchema.parse({
        ...h.ticket.acceptanceSpec, acceptanceSpecDigest: undefined, targetMilestone: requirement })
      h.store.tickets.save(h.ticket)
    } else {
      const router = new ScopedRouter(h.store, 'parent')
      router.isCoordinator = () => requirement === 'coordinator'
      const turn = router.begin({ workRef: 'work', requestId: 'route', task: { production: true }, text: h.ticket.title })
      if (turn.state !== 'run') throw new Error('Missing router request')
      router.commit(turn.request, () => ({ kind: 'dispatch', id: h.ticket.decisionId, outcome: 'accepted', stage: 'planning',
        ticketId: h.ticket.id, assignmentId: h.assignment.id, summary: h.ticket.title }))
    }
    const proxy = h.restart()
    await proxy.start(h.ticket, h.assignment)
    await proxy.tick()
    expect(h.calls.filter(request => request.operation === 'submit')).toEqual([])
  })

it.each(['deployed_prod', 'independent'] as const)('does not let a legacy %s requester start a supplier without stage authority', async kind => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  const ticket = h.current()
  if (kind === 'deployed_prod') {
    ticket.acceptanceSpec = latestAssignment(ticket)!.acceptanceSpec = AcceptanceSpecSchema.parse({ targetMilestone: kind,
      criteria: [{ id: 'proof', description: '验证发布结果' }], mandatoryIds: ['proof'], forbiddenChanges: [] })
    h.store.tickets.save(ticket)
  } else {
    h.store.set('router:plan-owner:' + key('parent', ticket.id), 'work')
    h.store.set('router:scope:' + key('parent', 'work'), { independent: true, plan: { ticketId: ticket.id } })
  }
  expect(() => h.resolve(h.relays[0]!)).toThrow()
  await h.proxy.tick()
  expect(h.calls.some(request => request.targetInstanceId === 'dev' && request.operation === 'submit')).toBe(false)
})

it.each(['typed', 'legacy'] as const)('revalidates live %s grants and denies revoked or changed design approval', async mode => {
  const h = stagedParent()
  const { id, decisionId, acceptanceSpec } = h.ticket
  const approval = { ownerInstanceId: 'parent', ownerTicketId: id, planEvidenceId: 'version', reviewerInstanceId: 'peer',
    reviewAssignmentId: 'review', reviewDecisionId: 'approved', acceptanceSpecDigest: acceptanceSpec!.acceptanceSpecDigest }
  const stage: ScopedRouter['delegatedWork'] = () => ({ kind: 'execution', designOwnerInstanceId: 'parent',
    requiresDesignReview: true, designApproval: approval })
  const proxy = h.restart(mode === 'typed' ? stage : undefined)
  await proxy.start(h.ticket, h.assignment)
  await proxy.tick()
  const request = h.calls.find(r => r.operation === 'submit')!
  const edge = { receiver: 'planner', parent: { instanceId: 'parent', ticketId: id, assignmentId: h.assignment.id,
    decisionId, delegationId: request.delegationId } }
  expect(h.restart(stage).authorizeScope(edge)).toMatchObject({ tools: expect.arrayContaining(['bash']) })
  const revoked = h.restart(() => { throw new Error('独立评审记录已失效。') })
  expect(() => revoked.authorizeScope(edge)).toThrow('no longer permits')
  expect(() => revoked.authorizeOperation({ ...edge, tool: 'bash' })).toThrow('no longer permits')
  if (mode === 'typed') {
    approval.reviewDecisionId = 'another'
    expect(() => proxy.authorizeScope(edge)).toThrow('no longer permits')
  } else {
    const owner = h.restart(() => ({ kind: 'coordinate', designOwnerInstanceId: 'planner', requiresDesignReview: true }))
    expect(owner.authorizeOperation({ ...edge, tool: 'bash' }).authorized).toBe(true)
    const planner = h.restart(() => ({ kind: 'planning', designOwnerInstanceId: 'parent' }))
    expect(planner.authorizeOperation({ ...edge, tool: 'write' }).authorized).toBe(true)
    expect(() => planner.authorizeOperation({ ...edge, tool: 'bash' })).toThrow('no longer permits')
    expect(() => planner.authorizeOperation({ ...edge, tool: 'orchestrator_deliver_github_draft' })).toThrow('no longer permits')
  }
})

it('resolves a sole department consistently and refuses mixed or conflicting target records', () => {
  const { ticket, store, restart, assignment: first } = stagedParent()
  const router = new ScopedRouter(store, 'parent'), executor = restart()
  delete first.executionTarget
  first.executionTargets = ['coordinator']
  expect(router.participants(ticket, first)).toEqual(['coordinator'])
  expect(executor.remote(ticket, first)).toBe(true)
  expect(executor.reviewContext(ticket, first)).toMatchObject({ target: 'coordinator' })
  first.executionTarget = 'coordinator'
  expect(executor.remote(ticket, first)).toBe(true)
  for (const targets of [['coordinator'], ['coordinator', 'other']]) {
    first.executionTargets = targets
    first.executionTarget = 'other'
    expect(() => router.participants(ticket, first)).toThrow(/执行部门/)
    expect(() => executor.remote(ticket, first)).toThrow(/执行部门/)
    expect(() => executor.reviewContext(ticket, first)).toThrow(/执行部门/)
  }
})

it('preserves a running historical coordinator grant without letting it substitute for design approval', async () => {
  const { ticket, assignment, store, calls, restart } = stagedParent()
  const original = restart()
  await original.start(ticket, assignment)
  await original.tick()
  const request = calls.find(r => r.operation === 'submit')!
  expect(request.delegatedWork).toBeUndefined()
  const router = new ScopedRouter(store, 'parent')
  router.isCoordinator = id => id === request.targetInstanceId
  router.decisionLedger.append('work', { kind: 'dispatch', outcome: 'accepted', stage: 'execution', id: ticket.decisionId,
    ticketId: ticket.id, assignmentId: assignment.id, targets: [request.targetInstanceId], summary: ticket.title })
  store.set('router:scope:' + key('parent', 'work'), { independent: true })
  const edge = { receiver: request.targetInstanceId, parent: { instanceId: 'parent', ticketId: ticket.id, assignmentId: assignment.id,
    decisionId: ticket.decisionId, delegationId: request.delegationId } }
  const resumed = restart(router.delegatedWork.bind(router))
  expect(resumed.authorizeOperation({ ...edge, tool: 'bash' }).authorized).toBe(true)
  expect(() => router.requireDesignApproval(ticket)).toThrow(/独立评审/)
  router.isCoordinator = () => false
  expect(() => resumed.authorizeScope(edge)).toThrow('no longer permits')
})

it.each(['pending', 'inspecting', 'running'] as const)('rechecks unscoped %s delegation membership without PR observations', async phase => {
  for (const target of ['planner', 'local', 'ops', 'conflict']) {
    const h = stagedParent(), proxy = h.restart()
    await proxy.start(h.ticket, h.assignment)
    const edge = { receiver: 'planner', parent: { instanceId: 'parent', ticketId: h.ticket.id, assignmentId: h.assignment.id,
      decisionId: h.ticket.decisionId, delegationId: proxy.list()[0]!.request.delegationId } }
    const change = () => {
      const current = h.store.tickets.get(h.ticket.id)!, assignment = latestAssignment(current)!
      assignment.executionTarget = target === 'conflict' ? 'ops' : target
      if (target === 'conflict') assignment.executionTargets = ['planner']
      h.store.tickets.save(current)
    }
    if (phase === 'running') await proxy.tick()
    if (phase === 'inspecting') {
      const inspect = vi.fn(async () => {
        change()
        return new Map([['planner', ['read', 'write', 'bash']]])
      })
      await h.restart(undefined, inspect).tick()
      expect(inspect).toHaveBeenCalledOnce()
    } else {
      change()
      if (phase === 'pending') await h.restart().tick()
    }
    const valid = target === 'planner'
    expect(h.calls.filter(q => q.operation === 'submit').map(q => q.targetInstanceId), target)
      .toEqual(phase === 'running' || valid ? ['planner'] : [])
    const active = h.restart()
    const scope = () => active.authorizeScope(edge)
    const command = () => active.authorizeOperation({ ...edge, tool: 'bash' })
    if (valid) {
      expect(scope()).toMatchObject({ tools: expect.arrayContaining(['bash']) })
      expect(command().authorized).toBe(true)
    } else {
      expect(scope, target).toThrow()
      expect(command, target).toThrow()
    }
  }
})

it.each(['submit', 'stop'] as const)('isolates conflicting help targets while another ticket can %s on the first tick', async operation => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  const help = h.relays[0]!, ticket = h.current()
  expect(h.proxy.helpTicket(help)?.id).toBe(ticket.id)

  const origin: Trigger = { ...h.store.triggers.get('original')!, id: 'separate', threads: [{ source: 'jarvis', id: 'other' }],
    dispatch: { commandId: 'command:separate', payloadHash: key('separate'), operation: 'new', expectedInitialRecipients: [] } }
  h.engine.receive(origin)
  h.engine.evaluateDue()
  h.proxy.select(origin.id, 'first')
  const id = h.engine.decide(origin.id, { evalId: h.engine.candidate(origin.id)!.evalId, kind: 'accept',
    title: 'Separate', scope: origin.text, reason: 'User request' }).ticketId!
  expect(id).not.toBe(ticket.id)
  if (operation === 'stop') {
    await h.proxy.tick()
    h.engine.stopTicket(id)
  }
  const assignment = latestAssignment(ticket)!
  assignment.executionTargets = ['qa1']
  assignment.executionTarget = 'qa0'
  h.store.tickets.save(ticket)
  const proxy = h.restart()
  const sent = () => h.calls.filter(request => request.parentTicketId === id && request.operation === operation)
  expect(sent()).toHaveLength(0)
  await proxy.tick()
  expect(sent()).toHaveLength(1)
  expect(proxy.helpTicket(help)).toBeUndefined()
  expect(() => h.resolve(help)).toThrow(/no longer current/)
  h.advance(5000)
  await proxy.tick()
  expect(sent()).toHaveLength(1)
  expect(h.calls.some(request => request.targetInstanceId === 'dev')).toBe(false)
})

it.each(['queued', 'running', 'during query', 'forwarded'])(
  'resumes the original help decision exactly once after a temporary target conflict and restart (%s)', async phase => {
    const forwarded = phase === 'forwarded', h = await fixture(2, undefined, undefined, forwarded)
    const tick = async (count = 1) => {
      for (let i = 0; i < count; i++) { h.advance(32_000); await h.proxy.tick() }
    }
    const requester = h.qa[0]!
    requester.ask()
    await tick()
    const id = h.relays[0]!
    const resolve = () => forwarded
      ? h.proxy.resolveHelp({ request_id: id, action: 'escalate', summary: 'Need the original archive.' })
      : h.resolve(id)
    const first = await resolve()
    expect(first.supplier ?? first.forwarded).toBeTruthy()
    if (phase === 'running' || phase === 'during query') await tick()
    const { executionTarget, executionTargets } = h.assignment()
    const conflict = () => {
      const ticket = h.current(), assignment = latestAssignment(ticket)!
      assignment.executionTarget = 'qa0'
      assignment.executionTargets = ['qa1']
      h.store.tickets.save(ticket)
    }
    if (phase === 'during query') {
      const send = h.dev.send
      vi.spyOn(h.dev, 'send').mockImplementationOnce(async request => {
        const result = await send(request)
        conflict()
        return result
      })
    } else conflict()
    const calls = h.calls.length
    h.restart()
    await tick()
    expect(h.proxy.helpTicket(id)).toBeUndefined()
    expect(resolve).toThrow(/no longer current/)
    await tick()
    expect(h.calls.slice(calls).filter(call => call.targetInstanceId === 'dev').map(call => call.operation))
      .toEqual(phase === 'during query' ? ['query'] : [])
    expect(h.calls.filter(call => call.operation === 'help')).toEqual([])
    expect(requester.ticket().workerHelp?.requests[0]?.status).toBe('open')
    if (forwarded) {
      expect(h.current().workerHelp?.requests).toMatchObject([{ id: first.forwarded, status: 'open' }])
    } else {
      const producer = h.proxy.list().find(row => row.supply)!
      expect(producer.supply?.withdrawn).toBeFalsy()
      expect(producer.stopped).toBeFalsy()
      expect(producer.finished).toBeFalsy()
      const request = producer.request
      const edge = { receiver: 'dev', parent: { instanceId: 'parent', ticketId: request.parentTicketId,
        assignmentId: request.parentAssignmentId, decisionId: request.parentDecisionId, delegationId: request.delegationId } }
      expect(() => h.proxy.authorizeScope(edge)).toThrow()
      expect(() => h.proxy.authorizeOperation({ ...edge, tool: 'read' })).toThrow()
    }

    const fixed = h.current()
    Object.assign(latestAssignment(fixed)!, { executionTarget, executionTargets })
    h.store.tickets.save(fixed)
    h.restart()
    await tick(3)
    const replay = await resolve()
    expect(replay.failure).toBeUndefined()
    expect(replay.supplier ?? replay.forwarded).toBe(first.supplier ?? first.forwarded)
    if (forwarded) {
      const request = h.current().workerHelp!.requests[0]!
      const result = await h.answer({ id: request.id, revision: 1, assignmentId: request.assignmentId, text: 'Approved' })
      expect(result.receipts['group-answer']).toBe('applied')
    } else {
      expect(h.calls.filter(call => call.targetInstanceId === 'dev' && call.operation === 'submit')).toHaveLength(1)
      h.dev.finish()
    }
    await tick(3)
    expect(h.engine.router.help!.pending()).toEqual([])
    expect(h.calls.filter(call => call.operation === 'help')).toMatchObject([{ targetInstanceId: 'qa0' }])
    expect(requester.ticket().workerHelp?.requests).toMatchObject([{ status: 'answered' }])
  })

it('drains a running supplier when the parent stops during a target conflict', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  const ticket = h.current()
  Object.assign(latestAssignment(ticket)!, { executionTarget: 'qa0', executionTargets: ['qa1'] })
  h.store.tickets.save(ticket)
  h.engine.stopTicket(ticket.id, 'Parent cancelled')
  h.restart()
  await h.proxy.tick()
  expect(h.proxy.list().find(row => row.supply)).toMatchObject({ stopped: true, finished: true })
  expect(h.calls.filter(call => call.operation === 'stop' && call.targetInstanceId === 'dev')).toHaveLength(1)
  expect(h.calls.some(call => call.operation === 'help')).toBe(false)
})

it('revokes a supplemental grant when the requesting department leaves the current assignment', async () => {
  const h = await fixture()
  h.qa[0]!.ask()
  await h.proxy.tick()
  h.resolve(h.relays[0]!)
  await h.proxy.tick()
  const request = h.proxy.list().find(row => row.supply)!.request
  const edge = { receiver: 'dev', parent: { instanceId: 'parent', ticketId: request.parentTicketId,
    assignmentId: request.parentAssignmentId, decisionId: request.parentDecisionId, delegationId: request.delegationId } }
  expect(h.proxy.authorizeScope(edge)).toEqual({ dynamic: true })
  const ticket = h.current(), assignment = latestAssignment(ticket)!
  assignment.executionTarget = 'qa1'
  assignment.executionTargets = ['qa1']
  h.store.tickets.save(ticket)
  expect(() => h.proxy.authorizeScope(edge)).toThrow()
  expect(() => h.proxy.authorizeOperation({ ...edge, tool: 'read' })).toThrow()
  h.restart()
  await h.proxy.tick()
  expect(h.proxy.list().find(row => row.supply)).toMatchObject({ stopped: true, finished: true, supply: { withdrawn: true } })
  expect(h.calls.filter(call => call.operation === 'stop' && call.targetInstanceId === 'dev')).toHaveLength(1)
})

it.each(['missing', 'unrelated'] as const)('recovers an unindexed coordinator before unscoped dispatch with a %s work reference', async variant => {
  const { store, ticket, assignment, restart, calls } = stagedParent()
  const router = new ScopedRouter(store, 'parent')
  router.isCoordinator = id => id === 'planner'
  const turn = router.begin({ workRef: 'work', requestId: 'prepare', task: { text: ticket.title }, text: ticket.title })
  if (turn.state !== 'run') throw new Error('Expected fresh coordinator dispatch')
  router.commit(turn.request, () => ({ id: ticket.decisionId, assignmentId: assignment.id, ticketId: ticket.id,
    kind: 'dispatch', outcome: 'accepted', stage: 'planning', summary: ticket.title }))
  // Existing coordinator rows predate the owner index and must remain byte-for-byte unchanged on lookup.
  const name = 'router:plan-owner:' + key('parent', ticket.id)
  store.delete(name)
  const origin = store.triggers.get(ticket.origin.triggerId)!
  if (origin.source !== 'jarvis') throw new Error('Unexpected source')
  store.set('router:scope:' + key('parent', 'other'), { independent: false })
  store.triggers.save({ ...origin, meta: { ...origin.meta, workRef: variant === 'unrelated' ? 'other' : undefined } })
  expect(router.delegatedWork(ticket, assignment, 'planner')).toMatchObject({ kind: 'coordinate', requiresDesignReview: true })
  const executor = restart()
  await executor.start(ticket, assignment)
  await executor.tick()
  expect(calls.filter(row => row.operation === 'submit')).toEqual([])
  expect(store.get(name)).toBeUndefined()
})
