/** Real SQLite owners, Core admission, Worker progress and authenticated submit/query/reply/stop.
 * The fixture supplies controlled model decisions, session ids and host artifact attestations. */
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Store } from '../src/app/store.ts'
import { RouterTurn } from '../src/app/router-turn.ts'
import { messageId } from '../src/app/delivery.ts'
import { Engine, key, latestAssignment, type Policy, type Trigger } from '../src/core/index.ts'
import { pinPull } from '../src/process-runtime/pull-policy.ts'
import { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { type DelegationRequest, type DelegationSnapshot, type VerifiedArtifact } from '../src/process-runtime/delegation-contract.ts'
import type { ArtifactReference } from '../src/process-runtime/artifact-contract.ts'
import type { TaskMaterialRequirement } from '../src/process-runtime/task-materials.ts'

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
function child(instanceId: string) {
  const store = database()
  let inbound: InboundDelegations
  const engine = new Engine({ ...common(), repo: store,
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) } })
  inbound = new InboundDelegations({ instanceId, workerTools: ['read', 'bash'], allowedParents: ['parent'] }, store, engine, {
    prepare: async (id, _text, invocation) => {
      inbound.prepare(id, 'Check the authorized version.', invocation, { sessionId: 'agent', turn: 1, callId: 'prepare' })
      return { status: 'complete', text: 'Prepared' }
    }, cancel: async () => ({ cancelled: true }),
  })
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
async function fixture(count = 2, published?: () => ArtifactReference[], requirements?: TaskMaterialRequirement[]) {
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
  const engine = new Engine({ ...common(), repo: store, executor: {
    start(ticket, assignment) { pinPull(store, ticket, true); return proxy.start(ticket, assignment) },
    deliver: vi.fn(), stop: (ticket, assignment) => proxy.stop(ticket, assignment),
  }, resultReview: { request: vi.fn(), context: (ticket, assignment) => proxy.reviewContext(ticket, assignment),
    authorize: (ticket, assignment, decision) => proxy.authorizeReview(ticket, assignment, decision) } })
  const restart = () => {
    proxy = new DelegationExecutor(config, store, engine, async request => {
      calls.push(request)
      // Resolve the supplier query after this round's requester queries. This leaves a deterministic revocation window.
      if (request.targetInstanceId === 'dev' && request.operation === 'query') await new Promise(resolve => setImmediate(resolve))
      return children.get(request.targetInstanceId)!.send(request)
    }, () => false, id => children.has(id), undefined, undefined, published)
    proxy.enableHelp({ relayHelp: id => relays.push(id), promptedId: id => messageId(key(id)) })
    return proxy
  }
  const initial = restart()
  const origin: Trigger = {
    id: 'original', source: 'jarvis', threads: [{ source: 'jarvis', id: 'thread' }], actor: { source: 'jarvis', id: 'user' },
    human: true, addressed: 'direct', at: '2026-11-15T00:00:00.000Z', text: 'Verify the candidate', meta: {},
    dispatch: { commandId: 'command:original', payloadHash: key('original'), operation: 'new', expectedInitialRecipients: [] },
  }
  engine.receive(origin)
  initial.select(origin.id, 'first', requirements)
  const ticketId = engine.decide(origin.id, { kind: 'accept', title: 'Verify', scope: origin.text, reason: 'User request' }).ticketId!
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
  return { calls, relays, engine, store, current, assignment, restart, qa, dev: children.get('dev')!, resolve, advance, get proxy() { return proxy } }
}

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
