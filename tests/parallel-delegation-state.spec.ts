/** Real parent Core and SQLite bindings with controlled child responses. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { delegationWithHostMaterials } from './fixtures/authorized-materials.ts'
import { Store } from '../src/app/store.ts'
import { family } from '../src/kv.ts'
import { Engine, key, latestAssignment } from '../src/core/index.ts'
import type { Policy, Ticket, Trigger } from '../src/core/index.ts'
import type { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { type DelegationRequest, type DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'

const opened: { directory: string; store: Store }[] = []
afterEach(() => {
  for (const { directory, store } of opened.splice(0)) {
    store.close(); rmSync(directory, { recursive: true, force: true })
  }
})

const childSnapshot = (request: DelegationRequest, patch: Partial<DelegationSnapshot> = {}): DelegationSnapshot => ({
  delegationId: request.delegationId, parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId,
  childInstanceId: request.targetInstanceId, status: 'running', ticketId: 'child-ticket', assignmentId: 'child-assignment',
  summary: 'Verified child result', receipts: {}, ...patch,
})

type Reply = Partial<DelegationSnapshot>
async function parallelFixture(child: (request: DelegationRequest) => Reply | Promise<Reply>, initial?: 'parallel' | 'missing' | 'single' | 'inspected' | 'recovery', research?: string) {
  const directory = mkdtempSync(join(tmpdir(), 'process-delegation-race-')), store = new Store(join(directory, 'core.sqlite'))
  opened.push({ directory, store })
  let clock = 0, proxy: DelegationExecutor
  const held = false
  const localStarts: string[] = [], reviews: string[] = []
  const tools: ('read' | 'write')[] = initial === 'inspected' || initial === 'recovery' || (initial === 'single' && !research) ? ['read', 'write'] : ['read']
  const selection = initial === 'inspected' ? new Map([['qa', ['read']], ['review', tools]]) : undefined
  const admission = initial === 'inspected' ? new Map([['qa', tools], ['review', ['read']]]) : undefined
  const config = { instanceId: 'parent', workerTools: tools, delegationTargets: [
    { instanceId: 'child', organizationName: 'Child', description: 'Bounded reader', tools },
  ] }
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true, admitsInferred: () => false }
  const engine = new Engine({ repo: store, prepareTicket: ticket => { proxy.bindInitialTargets(ticket); return ticket }, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn(), release: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: (ticket, assignment) => proxy.remote(ticket, assignment) ? proxy.start(ticket, assignment, undefined, admission) : void localStarts.push(assignment.id),
      deliver: vi.fn(), stop: (ticket, assignment) => proxy.stop(ticket, assignment) },
    resultReview: { request: (_ticket, _assignment, review) => { reviews.push(review.id) },
      context: (ticket, assignment) => proxy.reviewContext(ticket, assignment),
      authorize: (ticket, assignment, decision) => proxy.authorizeReview(ticket, assignment, decision) },
    admission: { evaluate: () => !held, resume: () => !held, frozen: () => held },
    now: () => new Date(Date.UTC(2026, 10, 15, 0, 0, clock++)).toISOString() })
  const targets = research ? ['review', 'development'] : ['qa', 'review']
  config.delegationTargets.push(...targets.map(instanceId => ({ instanceId, organizationName: instanceId,
    description: instanceId, tools })))
  const send = async (request: DelegationRequest) => childSnapshot(request, request.targetInstanceId === 'child'
    ? { status: 'completed', executionStopped: request.operation === 'stop' } : await child(request))
  type Inspect = (ticket: Ticket, target: string) => Promise<ReadonlyMap<string, readonly string[]> | undefined>
  const bind = (prepare?: () => Promise<void>, inspectSubmission?: Inspect) => delegationWithHostMaterials({ ...config, inspectSubmission }, store, engine, send, () => held,
    id => id === 'child' || targets.includes(id), undefined, undefined, undefined, prepare)
  proxy = bind()
  const message = (id: string, operation: 'new' | 'append' | 'answer' = 'new', target?: Ticket): Trigger => ({
    id, source: 'jarvis', threads: [{ source: 'jarvis', id }], actor: { source: 'jarvis', id: 'user' },
    human: true, addressed: 'direct', at: '2026-11-15T00:00:00.000Z', text: `read requirement ${id}`, meta: {},
    dispatch: { commandId: `command:${id}`, payloadHash: key(id, operation), operation, expectedInitialRecipients: [],
      ...(operation === 'answer' && { attentionId: target!.attention!.id }),
      ...(target ? { targetTicketId: target.id, controlPrecondition: { mandateDecisionId: target.decisionId } } : {}) },
  })
  const original = message('original')
  if (research) original.text = research
  engine.receive(original)
  proxy.select(original.id, initial === 'single' ? targets[1]! : initial ? targets : 'child', initial === 'missing' ? [{
    id: 'check-input', kind: 'environment', resource: 'input', operation: 'read', required: true, description: 'Verified input', targetInstanceId: 'review',
  }] : undefined, selection)
  const decision = engine.decide(original.id, { kind: 'accept', title: 'Inspect', scope: original.text, reason: 'explicit user request' })
  const ticketId = decision.ticketId!
  const current = () => store.tickets.get(ticketId)!
  const input = (operation: 'append' | 'answer', id: string) => {
    const trigger = message(id, operation, current())
    engine.receive(trigger); engine.attach(ticketId, trigger.id)
    return current().inputs.find(input => input.kind === 'trigger' && input.triggerId === trigger.id)!
  }
  const accept = () => {
    const assignment = latestAssignment(current())!, review = assignment.resultReviews!.at(-1)!
    return engine.resolveResultReview(ticketId, assignment.id, review.id, { kind: 'accept', summary: 'Original goal and current evidence verified.' })
  }
  if (!initial) {
    await proxy.tick()
    const first = latestAssignment(current())!, review = first.resultReviews!.at(-1)!
    await proxy.prepareReview(ticketId, first.id, review.id)
    engine.resolveResultReview(ticketId, first.id, review.id, { kind: 'continue', targetInstanceIds: ['qa', 'review'],
      summary: 'Verify independently', instructions: 'Inspect the result.' })
  }
  const assignment = () => latestAssignment(current())!
  const row = (id: string) => proxy.list().find(binding => binding.parallelTarget === id)!
  return { store, engine, localStarts, get proxy() { return proxy }, restart: (prepare?: () => Promise<void>, inspect?: Inspect) => { proxy = bind(prepare, inspect) }, current, assignment, row, input, accept, reviews }
}

it('recovers a stopped parallel group with one refresh, one generation and one durable review per owner', async () => {
  const h = await parallelFixture(r => ({ status: 'completed', executionStopped: r.operation === 'stop' }))
  await h.proxy.tick()
  const assignment = h.assignment(), review = assignment.resultReviews!.at(-1)!
  await h.proxy.prepareReview(h.current().id, assignment.id, review.id)
  const before = h.reviews.length
  const prepare = vi.fn(async () => { await Promise.resolve() })
  h.restart(prepare)
  await h.proxy.tick()
  await h.proxy.tick()
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(h.reviews).toHaveLength(before + 1)
  for (const target of ['qa', 'review']) {
    expect(h.row(target).handoff?.recoveryGeneration).toBe(1)
    expect(h.row(target).reviewId).toBe(h.reviews.at(-1))
  }
})

it.each(['interrupted', 'not started'])('resumes the second sibling after a restart with its stop %s', async phase => {
  let disconnected = true
  const stops: string[] = []
  const h = await parallelFixture(request => {
    if (request.operation === 'stop') {
      if (request.targetInstanceId === 'review' && disconnected) throw new Error('disconnected')
      stops.push(request.targetInstanceId)
    }
    return { status: 'completed', executionStopped: request.operation === 'stop' }
  })
  await h.proxy.tick()
  const a = h.assignment(), original = a.resultReviews!.at(-1)!
  await expect(h.proxy.prepareReview(h.current().id, a.id, original.id)).rejects.toThrow('disconnected')
  expect(stops).toEqual(['qa'])
  const before = h.reviews.length, pending = h.row('review')
  expect(pending.handoff?.stopping).toBe(true)
  const name = family<typeof pending, [string]>('process-delegation:out:')(key(h.current().id, a.id, 'review'))
  disconnected = false
  h.restart()
  if (phase === 'interrupted') {
    h.store.set(name, { ...pending, handoff: { ...pending.handoff!, retryAt: Date.now() + 30000 } })
    await h.proxy.tick()
    expect(stops).toEqual(['qa'])
    h.store.set(name, { ...pending, handoff: { ...pending.handoff!, retryAt: 0 } })
  } else h.store.set(name, { ...pending, handoff: undefined })
  await h.proxy.tick()
  await h.proxy.tick()
  expect(stops).toEqual(['qa', 'review'])
  expect(h.reviews).toHaveLength(before + 1)
  for (const target of stops) expect(h.row(target).handoff?.recoveryGeneration).toBe(1)
})

it('persists the question and routes the answer even if the sibling is offline and the polling owner is replaced', async () => {
  const sent: DelegationRequest[] = []
  const receipts: DelegationSnapshot['receipts'] = {}
  const h = await parallelFixture(r => {
    if (r.targetInstanceId === 'review') throw new Error('offline')
    if (r.operation === 'answer') { sent.push(r); receipts[r.commandId] = 'applied' }
    return sent.length ? { status: 'running', receipts } : { status: 'blocked', question: { id: 'qa-q', text: 'Which environment?' } }
  })
  await h.proxy.tick()
  const question = h.current().attention!
  expect(h.row('qa').question).toEqual({ parentId: question.id, childId: 'qa-q' })
  h.restart()
  const answer = h.input('answer', 'user-answer')
  await h.proxy.tick()
  await h.proxy.tick()
  expect(sent).toMatchObject([{ questionId: 'qa-q', targetInstanceId: 'qa', text: 'read requirement user-answer' }])
  expect(h.current().undelivered).not.toContain(answer.id)
  expect(h.current().attention).toBeUndefined()
})

it('keeps the first open question stable and serializes same-text sibling questions with separate authority', async () => {
  const sent: DelegationRequest[] = []
  const receipts: DelegationSnapshot['receipts'] = {}
  let qaAsks = false
  const h = await parallelFixture(r => {
    if (!qaAsks && r.targetInstanceId === 'qa') return { status: 'running' }
    if (r.operation === 'answer') { sent.push(r); receipts[r.commandId] = 'applied' }
    return sent.some(command => command.targetInstanceId === r.targetInstanceId)
      ? { status: 'completed', receipts }
      : { status: 'blocked', question: { id: r.targetInstanceId + '-q', text: 'Approve?' } }
  })
  await h.proxy.tick()
  const first = h.current().attention!
  expect(first.question).toBe('Approve?')
  qaAsks = true
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.current().attention).toEqual(first)
  expect(h.assignment().report?.summary).toContain('[review]')
  h.input('answer', 'a1')
  await h.proxy.tick()
  await h.proxy.tick()
  const next = h.current().attention!
  expect(next.question).toBe('Approve?')
  expect(next.id).not.toBe(first.id)
  expect(next.answeredBy).toBeUndefined()
  expect(h.assignment().report?.summary).toContain('[qa]')
  h.restart()
  h.input('answer', 'a2')
  await h.proxy.tick()
  await h.proxy.tick()
  expect(sent.map(r => [r.targetInstanceId, r.questionId, r.text])).toEqual([
    ['review', 'review-q', 'read requirement a1'], ['qa', 'qa-q', 'read requirement a2'],
  ])
  expect(h.current().attention).toBeUndefined()
  expect(h.assignment().resultReviews).toHaveLength(1)
  for (const target of ['qa', 'review']) expect(h.row(target).reviewId).toBe(h.assignment().resultReviews![0]!.id)
})

it('reviews an authentic preparation stop without a ticket alongside the completed sibling', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'parallel-preparation-stop-')), store = new Store(join(directory, 'core.sqlite'))
  opened.push({ directory, store })
  const pending = Promise.withResolvers<{ status: 'cancelled'; text: string }>()
  let ingress: InboundDelegations
  const h = await parallelFixture(r => r.targetInstanceId === 'qa'
    ? { status: 'completed' }
    : ingress.receiveLifecycle({ sourceInstanceId: 'parent', request: r }).then(snapshot =>
      ({ ticketId: undefined, assignmentId: undefined, summary: undefined, ...snapshot })))
  ingress = new InboundDelegations({ instanceId: 'review', allowedParents: ['parent'], workerTools: ['read'] }, store, h.engine,
    { prepare: async () => pending.promise, cancel: async () => pending.resolve({ status: 'cancelled', text: '' }) })
  const request = h.row('review').request
  await ingress.receive({ sourceInstanceId: 'parent', request })
  ingress.tick()
  expect(ingress.activity()[0]?.phase).toBe('preparing')
  await ingress.stop([request.delegationId], 'apply-capabilities')
  await ingress.idle(request.delegationId)
  expect(ingress.list()[0]).toMatchObject({ status: 'stopped', receipts: { [request.commandId]: 'ignored' } })
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.assignment().resultReviews).toHaveLength(1)
  expect(h.assignment().report?.state).toBe('failed')
  expect(h.assignment().report?.summary).toContain('review (stopped)')
  expect(() => h.accept()).toThrow()
})

it('settles rejected controls without consuming user input and issues one fresh review after a refused admission', async () => {
  const receipts: DelegationSnapshot['receipts'] = {}
  let submitId: string
  const h = await parallelFixture(r => {
    if (r.targetInstanceId === 'review') return { status: 'failed', ticketId: undefined, assignmentId: undefined,
      receipts: { [submitId]: 'unavailable' }, summary: 'Failed admission' }
    if (r.operation === 'append') receipts[r.commandId] = 'ignored'
    return { status: 'completed', receipts }
  })
  submitId = h.row('review').request.commandId
  await h.proxy.tick()
  const stale = h.assignment().resultReviews!.at(-1)!
  const addition = h.input('append', 'followup')
  await h.proxy.tick()
  await h.proxy.tick()
  const current = h.assignment()
  expect(current.resultReviews).toHaveLength(2)
  expect(current.resultReviews!.at(-1)?.summary).toEqual(current.report?.summary)
  expect(current.resultReviews!.at(-1)?.id).not.toEqual(stale.id)
  expect(h.current().undelivered).toContain(addition.id)
  expect(Object.values(h.row('review').commands)).toMatchObject([{ settled: true, rejected: true, inputId: addition.id }])
  expect(() => h.accept()).toThrow(/Unconsumed/)
})

it('does not infer a no-ticket refusal from missing evidence', async () => {
  const h = await parallelFixture(r => r.targetInstanceId === 'qa' ? { status: 'completed' }
    : { status: 'stopped', ticketId: undefined, assignmentId: undefined, summary: undefined, receipts: {} })
  await h.proxy.tick()
  expect(h.assignment().resultReviews).toBeUndefined()
})

it('dispatches a ready sibling while the first query is still waiting, and merges in target order', async () => {
  const first = Promise.withResolvers<Reply>(), calls: string[] = []
  const h = await parallelFixture(r => {
    calls.push(r.targetInstanceId)
    return r.targetInstanceId === 'qa' ? first.promise : { status: 'completed', summary: 'fast' }
  })
  const ticking = h.proxy.tick()
  try {
    await new Promise(resolve => setImmediate(resolve))
    expect(calls).toEqual(['qa', 'review'])
    expect(h.row('review').snapshot?.summary).toBe('fast')
    expect(h.assignment().resultReviews).toBeUndefined()
  } finally { first.resolve({ status: 'completed', summary: 'slow' }); await ticking }
  expect(h.assignment().resultReviews?.[0]?.summary).toMatch(/slow[\s\S]+fast/)
})

it('records a durable non-admission fence on the stopped child, without impersonating a submitted command', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'parallel-non-admission-')), store = new Store(join(directory, 'core.sqlite'))
  opened.push({ directory, store })
  let ingress: InboundDelegations
  const h = await parallelFixture(async r => {
    if (r.targetInstanceId === 'qa') return { status: 'completed' }
    const envelope = { sourceInstanceId: 'parent', request: r }
    const result = r.operation === 'submit' ? ingress.fenceMissing(envelope) : await ingress.receiveLifecycle(envelope)
    return { ticketId: undefined, assignmentId: undefined, ...result }
  })
  const open = () => new InboundDelegations({ instanceId: 'review', allowedParents: ['parent'], workerTools: ['read'] }, store, h.engine,
    { prepare: async () => { throw new Error('must not start') }, cancel: async () => {} })
  ingress = open()
  await h.proxy.tick()
  expect(h.assignment().resultReviews).toHaveLength(1)
  expect(h.row('review').snapshot).toMatchObject({ status: 'stopped', executionStopped: true, receipts: {}, admissionFence: { revision: 1 } })
  expect(h.row('review').snapshot!.receipts).toEqual({})
  const request = h.row('review').request
  ingress = open()
  await expect(ingress.receive({ sourceInstanceId: 'parent', request })).rejects.toThrow()
  expect(() => ingress.fenceMissing({ sourceInstanceId: 'other', request })).toThrow()
  expect(() => ingress.fenceMissing({ sourceInstanceId: 'parent', request: { ...request, text: 'changed' } })).toThrow()
  h.restart()
  await h.proxy.tick()
  expect(h.assignment().resultReviews).toHaveLength(1)
  expect(() => h.accept()).toThrow()
})

it('binds the initial group once across owner replacement and rejects a changed sibling', async () => {
  const seen: string[] = []
  const h = await parallelFixture(request => {
    seen.push(request.targetInstanceId)
    return { status: 'completed', summary: request.targetInstanceId }
  }, 'parallel')
  expect(h.current().assignments).toMatchObject([{ executionTargets: ['qa', 'review'], executionTarget: 'qa' }])
  h.restart()
  expect(() => h.proxy.select('original', ['qa', 'child'])).toThrow(/fixed/)
  await h.proxy.start(h.current(), h.assignment())
  await h.proxy.tick()
  expect(h.localStarts).toEqual([])
  expect(seen.sort()).toEqual(['qa', 'review'])
  expect(h.assignment().resultReviews).toHaveLength(1)
  expect(h.proxy.list()).toHaveLength(2)
})

it('withholds the entire initial group when only the second child lacks required evidence', async () => {
  const send = vi.fn(() => ({}))
  const h = await parallelFixture(send, 'missing')
  await h.proxy.tick()
  expect(h.current().assignments).toMatchObject([{ executionTargets: ['qa', 'review'], report: { state: 'blocked' } }])
  expect(h.proxy.list()).toEqual([])
  expect(send).not.toHaveBeenCalled()
  expect(h.localStarts).toEqual([])
})

it('persists only the common tools when grants change between target selection and dispatch', async () => {
  const h = await parallelFixture(() => ({ status: 'completed' }), 'inspected')
  h.restart()
  const grant = family<{ target: string; tools: string[] }, [string]>('process-delegation:target-grant:')
  for (const target of ['qa', 'review']) {
    expect(h.store.get(grant(key(h.current().id, target)))).toMatchObject({ target, tools: ['read'] })
    expect(h.row(target).request.tools).toEqual(['read'])
  }
})

it.each(['single', 'parallel'] as const)('verifies the %s research producer and rejects stale or incomplete evidence', async mode => {
  const sourceDigest = 'a'.repeat(64), testDigest = 'b'.repeat(64), candidateDigest = 'c'.repeat(64)
  const text = ['[RSI-RESEARCH/' + 'd'.repeat(64) + ']', '[RSI-VERIFY/metrics-v1]', '[RSI-SOURCE/' + sourceDigest + ']',
    'scripts/rsi-metrics.test.mjs SHA-256 ' + testDigest].join('\n')
  const ticketId = 'child-ticket', assignmentId = 'child-assignment', path = 'rsi-metrics.mjs'
  const url = `/jarvis/api/system/development/artifacts/${ticketId}/@version/${assignmentId}/${candidateDigest}/${path}`
  const h = await parallelFixture(request => request.targetInstanceId === 'development' ? {
    status: 'completed', researchVerification: { ticketId, assignmentId, status: 'passed', sourceDigest, testDigest, candidateDigest,
      tests: 10, started: '2026-11-15T00:00:00.000Z', finished: '2026-11-15T00:01:00.000Z' },
    artifacts: [{ instanceId: 'development', ticketId, assignmentId, title: 'Candidate', url, downloadUrl: url + '?download=1',
      version: { path, sha256: candidateDigest, size: 12 } }],
  } : { status: 'completed' }, mode, text)
  await h.proxy.tick()
  h.restart()
  const ticket = h.current(), assignment = h.assignment(), trigger = h.store.triggers.get(ticket.origin.triggerId)!
  const verify = () => h.proxy.verifyResearchCompletion(ticket, assignment, trigger)
  expect(verify).not.toThrow()
  expect(() => h.proxy.verifyResearchCompletion(ticket, assignment, undefined)).toThrow()
  const producer = h.proxy.list().find(row => row.request.targetInstanceId === 'development')!
  const binding = family<typeof producer, [string]>('process-delegation:out:')
  const name = (id: string) => binding(mode === 'parallel' ? key(ticket.id, assignment.id, id) : key(ticket.id, assignment.id))
  h.store.set(name('development'), { ...producer, snapshot: { ...producer.snapshot!, researchVerification: {
    ...producer.snapshot!.researchVerification!, assignmentId: 'obsolete' } } })
  expect(verify).toThrow(/verification/)
  if (mode === 'single') return
  h.store.set(name('development'), producer)
  h.store.set(name('review'), { ...h.row('review'), snapshot: undefined })
  expect(verify).toThrow()
})

it.each(['admission', 'poll'])('narrows unsubmitted parallel requests on restart through %s', async path => {
  const submits: DelegationRequest[] = []
  const h = await parallelFixture(request => {
    if (request.operation === 'query') return { status: 'missing', ticketId: undefined, assignmentId: undefined }
    submits.push(request)
    return { status: 'completed' }
  }, 'recovery')
  const original = h.row('qa').request
  expect(h.proxy.list()).toHaveLength(2)
  for (const row of h.proxy.list()) expect(row).toMatchObject({ submitAttempted: false, request: { tools: ['read', 'write'] } })
  const grants = new Map([['qa', ['read']], ['review', ['read', 'write']]])
  h.restart(undefined, path === 'poll' ? async () => grants : undefined)
  if (path === 'admission') {
    await h.proxy.start(h.current(), h.assignment(), undefined, grants)
    expect(h.row('qa').request.tools).toEqual(['read'])
    h.restart()
  }
  await h.proxy.tick()
  expect(submits).toHaveLength(2)
  expect(submits.find(r => r.targetInstanceId === 'qa')).toEqual({ ...original, tools: ['read'] })
  expect(submits.find(r => r.targetInstanceId === 'review')?.tools).toEqual(['read', 'write'])
  const grant = family<{ tools: string[] }, [string]>('process-delegation:target-grant:')
  expect(h.store.get(grant(key(h.current().id, 'qa')))?.tools).toEqual(['read'])
  expect(h.row('qa')).toMatchObject({ submitAttempted: true, request: { tools: ['read'] } })
  expect(h.localStarts).toEqual([])
})

it('does not submit a revoked parallel request or rewrite a sibling whose submission was attempted', async () => {
  const submitted: string[] = []
  const h = await parallelFixture(request => {
    if (request.operation === 'query') return { status: 'missing', ticketId: undefined, assignmentId: undefined }
    submitted.push(request.targetInstanceId)
    return { status: 'running' }
  }, 'recovery')
  h.restart(undefined, async () => new Map([['qa', []], ['review', ['read', 'write']]]))
  await h.proxy.tick()
  expect(submitted).toEqual(['review'])
  expect(h.row('qa').submitAttempted).toBe(false)
  expect(h.row('qa').error).toContain('缺少任务所需的工具')
  const sent = h.row('review').request
  expect(h.row('review').submitAttempted).toBe(true)
  h.restart()
  await h.proxy.start(h.current(), h.assignment(), undefined, new Map([['qa', ['read']], ['review', ['read']]]))
  expect(h.row('review').request).toEqual(sent)
  expect(h.localStarts).toEqual([])
})

it('rechecks the persisted stop after a parallel submission inspection awaits the host', async () => {
  const submitted: string[] = []
  const h = await parallelFixture(request => {
    if (request.operation === 'query') return { status: 'missing', ticketId: undefined, assignmentId: undefined }
    submitted.push(request.targetInstanceId)
    return { status: 'running' }
  }, 'recovery')
  const inspecting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  h.restart(undefined, async (_, id) => {
    inspecting.resolve()
    await resume.promise
    return new Map([[id, ['read']]])
  })
  const polling = h.proxy.tick()
  await inspecting.promise
  h.proxy.stop(h.current(), h.assignment())
  resume.resolve()
  await polling
  expect(submitted).toEqual([])
  for (const row of h.proxy.list()) expect(row).toMatchObject({ stopped: true, submitAttempted: false })
})

it.each(['single', 'parallel'] as const)('rechecks a missing %s child after a crash persisted the attempt before submission', async mode => {
  const submitted: DelegationRequest[] = []
  const h = await parallelFixture(request => {
    if (request.operation === 'query') return { status: 'missing', ticketId: undefined, assignmentId: undefined }
    submitted.push(request)
    return { status: 'running' }
  }, mode === 'single' ? 'single' : 'recovery')
  const rows = h.proxy.list()
  expect(rows).toHaveLength(mode === 'single' ? 1 : 2)
  const binding = family<typeof rows[number], [string]>('process-delegation:out:')
  for (const row of rows) {
    expect(row.request.tools).toEqual(['read', 'write'])
    const id = row.parallelTarget ? key(h.current().id, h.assignment().id, row.parallelTarget) : key(h.current().id, h.assignment().id)
    h.store.set(binding(id), { ...row, submitAttempted: true })
  }
  const inspect = vi.fn(async (_ticket: Ticket, target: string) => new Map([[target, ['read']]]))
  h.restart(undefined, inspect)
  await h.proxy.tick()
  expect(inspect).toHaveBeenCalledTimes(rows.length)
  expect(submitted).toHaveLength(rows.length)
  for (const { request } of rows) expect(submitted).toContainEqual({ ...request, tools: ['read'] })
  h.restart()
  for (const row of h.proxy.list()) expect(row.request.tools).toEqual(['read'])
})

it.each(['single', 'parallel'] as const)('blocks a missing %s child when the configured inspector returns no evidence', async mode => {
  const submitted: DelegationRequest[] = []
  const h = await parallelFixture(request => {
    if (request.operation === 'query') return { status: 'missing', ticketId: undefined, assignmentId: undefined }
    submitted.push(request)
    return { status: 'running' }
  }, mode === 'single' ? 'single' : 'recovery')
  const inspect = vi.fn(async () => undefined)
  h.restart(undefined, inspect)
  await h.proxy.tick()
  expect(inspect).toHaveBeenCalledTimes(mode === 'single' ? 1 : 2)
  expect(submitted).toEqual([])
  expect(h.localStarts).toEqual([])
  for (const row of h.proxy.list()) {
    expect(row.submitAttempted).toBe(false)
    expect(row.error).toContain('缺少任务所需的工具')
  }
})
