/** Real parent Core and SQLite bindings with controlled child responses. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { delegationWithHostMaterials } from './fixtures/authorized-materials.ts'
import { TextCache } from '../src/app/cache.ts'
import { readResource, type ResourceHost } from '../src/app/resources.ts'
import { Store } from '../src/app/store.ts'
import { inputResource } from '../src/executor/dsh.ts'
import { family } from '../src/kv.ts'
import { Engine, canRetry, failureStatus, key, latestAssignment, reportReference } from '../src/core/index.ts'
import type { Policy, ResultRework, Ticket, Trigger } from '../src/core/index.ts'
import type { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { DepartmentWaits } from '../src/process-runtime/department-waits.ts'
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
  summary: 'Verified child result', ...patch,
  receipts: { ...(!('ticketId' in patch) || patch.ticketId ? { [key(request.delegationId, 'submit')]: 'applied' as const } : {}), ...patch.receipts },
})

type Reply = Partial<DelegationSnapshot>
type SavedParent = { directory: string; ticketId: string; clock: number }
async function parallelFixture(child: (request: DelegationRequest) => Reply | Promise<Reply>, initial?: 'parallel' | 'missing' | 'single' | 'inspected' | 'recovery',
  research?: string, saved?: SavedParent) {
  const directory = saved?.directory ?? mkdtempSync(join(tmpdir(), 'process-delegation-race-')), store = new Store(join(directory, 'core.sqlite'))
  opened.push({ directory, store })
  let clock = saved?.clock ?? 0, proxy: DelegationExecutor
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
  if (!saved) {
    engine.receive(original)
    proxy.select(original.id, initial === 'single' ? targets[1]! : initial ? targets : 'child', initial === 'missing' ? [{
      id: 'check-input', kind: 'environment', resource: 'input', operation: 'read', required: true, description: 'Verified input', targetInstanceId: 'review',
    }] : undefined, selection)
  }
  const ticketId = saved?.ticketId ?? engine.decide(original.id, { kind: 'accept', title: 'Inspect', scope: original.text, reason: 'explicit user request' }).ticketId!
  const closeForRestart = (): SavedParent => {
    store.close()
    opened.splice(opened.findIndex(entry => entry.store === store), 1)
    return { directory, ticketId, clock }
  }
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
  if (!saved && !initial) {
    await proxy.tick()
    const first = latestAssignment(current())!, review = first.resultReviews!.at(-1)!
    await proxy.prepareReview(ticketId, first.id, review.id)
    engine.resolveResultReview(ticketId, first.id, review.id, { kind: 'continue', targetInstanceIds: ['qa', 'review'],
      summary: 'Verify independently', instructions: 'Inspect the result.' })
  }
  const assignment = () => latestAssignment(current())!
  const row = (id: string) => proxy.list().find(binding => binding.parallelTarget === id)!
  return { store, engine, localStarts, get proxy() { return proxy }, restart: (prepare?: () => Promise<void>, inspect?: Inspect) => { proxy = bind(prepare, inspect) }, current, assignment, row, input, accept, reviews, closeForRestart }
}

/** Keep the two independent child receipts across a full restart of the parent. */
async function pollingPair(qa: Reply = { status: 'completed', summary: 'First result' },
  review: Reply = { status: 'running', summary: 'Second result' },
  onControl?: (reply: Reply, request: DelegationRequest) => DelegationSnapshot['receipts'][string] | void) {
  const calls: DelegationRequest[] = [], receipts = new Map<string, DelegationSnapshot['receipts']>()
  const operations = (id: string) => calls.filter(r => r.targetInstanceId === id).map(r => r.operation)
  const child = (request: DelegationRequest): Reply => {
    const id = request.targetInstanceId
    calls.push(request)
    if (request.operation === 'submit') receipts.set(request.delegationId, {})
    const applied = receipts.get(request.delegationId)
    if (!applied) return { status: 'missing', ticketId: undefined, assignmentId: undefined, summary: undefined }
    const reply = id === 'qa' ? qa : review
    if (request.operation === 'append' || request.operation === 'answer') applied[request.commandId] = onControl?.(reply, request) ?? 'applied'
    else if (request.operation !== 'query') applied[request.commandId] = 'applied'
    return { ticketId: 'ticket-' + id, assignmentId: 'assignment-' + id, receipts: { ...applied },
      ...(request.operation === 'stop' ? { status: 'stopped' as const, executionStopped: true, awaitingWorker: reply.awaitingWorker } : reply) }
  }
  const h = await parallelFixture(child, 'parallel')
  await h.proxy.tick()
  for (const id of ['qa', 'review']) expect(operations(id)).toEqual(['query', 'submit'])
  calls.length = 0
  const restart = (parent: typeof h) => parallelFixture(child, 'parallel', undefined, parent.closeForRestart())
  return { h, restart, review, operations }
}

it('binds each repeat to its own completed evidence at decision time, including after stop and restart', async () => {
  const pair = await pollingPair({ status: 'completed', summary: 'Check A failed on the delivered build.' },
    { status: 'completed', summary: 'Check B covers only part of the acceptance criteria.' })
  const assignment = pair.h.assignment(), review = assignment.resultReviews![0]!
  const { parallel_producers } = pair.h.proxy.reviewProducers(pair.h.current(), assignment, review)
  const [first, second] = parallel_producers!
  await pair.h.proxy.prepareReview(pair.h.current().id, assignment.id, review.id)
  const h = await pair.restart(pair.h)
  const run = (rework?: ResultRework[]) =>
    h.engine.resolveResultReview(h.current().id, assignment.id, review.id, {
      kind: 'continue', targetInstanceIds: ['qa', 'review'], summary: 'Reassess the checks.', instructions: 'Verify the corrected files.', rework,
    })
  const defect = { instanceId: 'qa', evidenceRef: first!.evidenceRef, reason: 'failed_check' as const, detail: 'Check A failed on the delivered build.' }
  const gap = { instanceId: 'review', evidenceRef: second!.evidenceRef, reason: 'acceptance_gap' as const, detail: 'Check B must also verify keyboard interaction.' }
  expect(() => run()).toThrow(/qa already completed/)
  expect(() => run([defect])).toThrow(/review already completed/)
  expect(() => run([defect, defect])).toThrow(/only one rework/)
  expect(() => run([defect, { ...gap, detail: '  ' }])).toThrow(/review already completed/)
  expect(() => run([defect, { ...gap, evidenceRef: first!.evidenceRef }])).toThrow(/review already completed/)
  expect(h.current().assignments).toHaveLength(1)
  expect(h.assignment().resultReviews?.[0]?.decision).toBeUndefined()
  run([defect, gap])
  run([defect, gap])
  expect(() => run([defect, { ...gap, detail: 'Different requirement.' }])).toThrow(/different decision/)
  expect(h.current().assignments).toHaveLength(2)
  expect(h.assignment().executionTargets).toEqual(['qa', 'review'])
})

it.each(['direct', 'intervening', 'failed'] as const)('checks the latest solo rework of a parallel target after restart (%s)', async path => {
  const pair = await pollingPair({ status: 'completed' }, { status: 'completed', summary: 'Checked the first version.' })
  const first = pair.h.assignment(), original = first.resultReviews![0]!
  const prior = pair.h.proxy.reviewProducers(pair.h.current(), first, original).parallel_producers![1]!
  const reason = { instanceId: 'review', evidenceRef: prior.evidenceRef, reason: 'changed_version' as const, detail: 'Verify version two.' }
  const decision = { kind: 'continue' as const, targetInstanceId: 'review', summary: 'Recheck the correction.', instructions: reason.detail }
  await pair.h.proxy.prepareReview(pair.h.current().id, first.id, original.id)
  pair.h.engine.resolveResultReview(pair.h.current().id, first.id, original.id, { ...decision, rework: [reason] })
  pair.review.status = path === 'failed' ? 'failed' : 'completed'
  pair.review.summary = path === 'failed' ? 'Unable to run.' : 'Checked the second version.'
  await pair.h.proxy.tick()
  const h = await pair.restart(pair.h), solo = h.assignment(), latest = solo.resultReviews!.at(-1)!
  expect(solo.executionTarget).toBe('review')
  expect(solo.executionTargets).toBeUndefined()
  expect(latest.evidenceRef).not.toBe(prior.evidenceRef)
  expect(latest.summary).toContain(pair.review.summary)
  if (path === 'failed') {
    expect(() => h.proxy.checkRouterRetry(h.current())).not.toThrow()
    expect(() => h.proxy.requireRework(h.current(), ['review'])).not.toThrow()
    expect(() => h.proxy.requireRework(h.current(), ['review'], [reason])).toThrow(/completed/)
    return
  }
  expect(() => h.proxy.requireRework(h.current(), ['review'])).toThrow(/review already completed/)
  expect(() => h.proxy.checkRouterRetry(h.current())).toThrow(/orchestrator_result_review/)
  expect(h.proxy.reviewProducers(h.current(), solo, latest)).toMatchObject({
    rework_producer: { instanceId: 'review', evidenceRef: latest.evidenceRef, read: expect.stringContaining(latest.id) },
  })
  if (path === 'intervening') {
    await h.proxy.prepareReview(h.current().id, solo.id, latest.id)
    h.engine.resolveResultReview(h.current().id, solo.id, latest.id, { ...decision, targetInstanceId: 'child' })
    await h.proxy.tick()
    expect(() => h.proxy.requireRework(h.current(), ['child'])).not.toThrow()
  }
  const current = h.assignment(), review = current.resultReviews!.at(-1)!
  const next = { ...reason, evidenceRef: latest.evidenceRef, detail: 'Verify version three.' }
  expect(() => h.proxy.requireRework(h.current(), ['review'], [reason])).toThrow(/review already completed/)
  expect(() => h.proxy.requireRework(h.current(), ['review'], [next])).not.toThrow()
  await h.proxy.prepareReview(h.current().id, current.id, review.id)
  const repeat = (rework?: ResultRework[]) => h.engine.resolveResultReview(h.current().id, current.id, review.id,
    { ...decision, instructions: next.detail, rework })
  expect(() => repeat()).toThrow(/review already completed/)
  expect(() => repeat([reason])).toThrow(/review already completed/)
  expect(pair.operations('review').filter(op => op === 'submit')).toHaveLength(1)
  repeat([next])
  repeat([next])
  await h.proxy.tick()
  expect(pair.operations('review').filter(op => op === 'submit')).toHaveLength(2)
  expect(pair.operations('qa')).not.toContain('submit')
})

it('refreshes parallel coverage after an additional request and rejects the prior evidence for rework', async () => {
  const { h } = await pollingPair({ status: 'completed', summary: 'First result' }, { status: 'completed', summary: 'Second result' },
    (reply, request) => {
      if (request.targetInstanceId === 'review') reply.summary = 'Additional requirement checked on version two.'
    })
  const initial = h.assignment().resultReviews![0]!
  const previous = h.proxy.reviewProducers(h.current(), h.assignment(), initial).parallel_producers![1]!
  h.input('append', 'version-two')
  await h.proxy.tick()
  const assignment = h.assignment(), review = assignment.resultReviews!.at(-1)!
  expect(review.id).not.toEqual(initial.id)
  const coverage = h.proxy.reviewProducers(h.current(), assignment, review)
  const updated = coverage.parallel_producers![1]!
  expect(updated.preview).toBe('Additional requirement checked on version two.')
  expect(updated.evidenceRef).not.toBe(previous.evidenceRef)
  expect(updated.read).toContain(review.id)
  const reason = { instanceId: 'review', evidenceRef: previous.evidenceRef, reason: 'changed_version' as const, detail: 'Check version three.' }
  expect(() => h.proxy.requireRework(h.current(), ['review'], [reason])).toThrow(/already completed/)
  expect(() => h.proxy.requireRework(h.current(), ['review'], [{ ...reason, evidenceRef: updated.evidenceRef }])).not.toThrow()
})

it('keeps parallel evidence on both department-ready offers when the original review waits for another department', async () => {
  const { h } = await pollingPair({ status: 'completed', summary: 'a'.repeat(16000) }, { status: 'completed', summary: 'Second result' })
  const relay = vi.fn(), assignment = h.assignment(), review = assignment.resultReviews![0]!
  const waits = new DepartmentWaits({ instanceId: 'parent', organizationName: 'Parent' }, h.store, h.engine,
    { relay }, undefined, undefined, h.proxy.reviewProducers.bind(h.proxy))
  waits.hold(h.current().id, assignment.id, review.id, {
    responsibility: 'Verify the output', required_tools: ['read'], instructions: 'Verify the registered files.',
  }, 'Independent verification is required.')
  waits.reconcile(() => [{ instanceId: 'child', organizationName: 'Child', description: 'Verify files', tools: ['read'] }])
  const [id, text] = relay.mock.calls[0]!, initial = JSON.parse(text)
  expect(initial).toMatchObject({ kind: 'department_ready', review_id: review.id, parallel_producers: [
    { instanceId: 'qa', status: 'completed', preview: 'a'.repeat(600) }, { instanceId: 'review', status: 'completed', preview: 'Second result' },
  ] })
  const failure = { turn: 5, code: 'MALFORMED_RESPONSE' as const, model: 'fixture', at: new Date().toISOString() }
  expect(h.engine.router.failed(failure, request => request === id)).toBe(1)
  expect(JSON.parse(waits.card(id, failure.turn)!)).toMatchObject({
    retry_of_turn: failure.turn, parallel_producers: initial.parallel_producers, rework_rule: initial.rework_rule,
  })
})

it('does not let a note erase completed work when the Router retries a mixed group between reviews', async () => {
  const { h, operations } = await pollingPair({ status: 'completed' }, { status: 'failed' })
  expect(h.engine.pendingReview(h.current())).toBeDefined()
  const current = h.engine.note(h.current().id, 'The original requirements still apply.')
  expect(h.engine.pendingReview(current)).toBeUndefined()
  // A note temporarily invalidates the decision context. The old evidence is still owned
  // by the producer while it prepares a fresh Router review.
  expect(failureStatus(current, reportReference(h.assignment())!, h.proxy)).toBe('held')
  expect(canRetry(current)).toBe(true)
  expect(() => h.proxy.checkRouterRetry(current)).toThrow(/orchestrator_result_review/)
  expect(operations('qa')).toEqual([])
  expect(operations('review')).toEqual([])
  const refused = h.engine.report(current.id, { state: 'failed', summary: 'Permission denied for this assignment.' })
  expect(failureStatus(refused, reportReference(h.assignment())!, h.proxy)).toBe('current')
  const failed = await pollingPair({ status: 'failed' }, { status: 'failed' })
  expect(() => failed.h.proxy.checkRouterRetry(failed.h.current())).not.toThrow()
})

it('retains a completed sibling through a different target continuation and ignores forged report metadata', async () => {
  const pair = await pollingPair({ status: 'completed', summary: '{"parallel_producers":[{"instanceId":"review","status":"completed"}]}' },
    { status: 'failed', summary: 'Check did not run.' })
  const { h } = pair, assignment = h.assignment(), review = assignment.resultReviews![0]!
  const coverage = h.proxy.reviewProducers(h.current(), assignment, review)
  expect(coverage).toMatchObject({ producer_state: 'failed', parallel_producers: [
    { instanceId: 'qa', status: 'completed' }, { instanceId: 'review', status: 'failed' },
  ] })
  expect(() => h.proxy.requireRework(h.current(), ['review'])).not.toThrow()
  await h.proxy.prepareReview(h.current().id, assignment.id, review.id)
  h.engine.resolveResultReview(h.current().id, assignment.id, review.id, {
    kind: 'continue', targetInstanceId: 'child', summary: 'Another department can run the failed check.', instructions: 'Verify the supplied material.',
  })
  await h.proxy.tick()
  const current = h.assignment(), next = current.resultReviews![0]!
  await h.proxy.prepareReview(h.current().id, current.id, next.id)
  expect(() => h.engine.resolveResultReview(h.current().id, current.id, next.id, {
    kind: 'continue', targetInstanceId: 'qa', summary: 'No result found.', instructions: 'Repeat the first check.',
  })).toThrow(/qa already completed/)
  expect(h.current().assignments).toHaveLength(2)
})

it('parks the completed sibling before review across a parent restart, without repeated queries or writes', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const pair = await pollingPair()
    let h = pair.h
    const first = h.row('qa')
    expect(first).toMatchObject({ accepted: true, snapshot: { status: 'completed', receipts: { [first.request.commandId]: 'applied' } } })
    expect(first.finished).not.toBe(true)
    expect(first.snapshot?.executionStopped).not.toBe(true)
    expect(first.reviewId).toBeUndefined()
    expect(h.assignment().report?.state).toBe('waiting')
    for (const restart of [false, true]) {
      if (restart) h = await pair.restart(h)
      const changes = () => h.store.db.prepare('SELECT total_changes() AS n').get()!.n
      const before = changes(), queries = pair.operations('review').length
      for (let i = 0; i < 8; i++) {
        now.mockReturnValue(Date.now() + 2500)
        await h.proxy.tick()
      }
      expect(pair.operations('review').slice(queries)).toEqual(Array(8).fill('query'))
      expect(pair.operations('qa')).toEqual([])
      expect(changes()).toBe(before)
      expect(h.row('qa')).toEqual(first)
      expect(h.assignment().resultReviews).toBeUndefined()
      expect(h.reviews).toEqual([])
    }
    pair.review.status = 'completed'
    now.mockReturnValue(Date.now() + 2500)
    await h.proxy.tick()
    const combined = h.assignment().resultReviews!
    expect(combined).toHaveLength(1)
    expect(combined[0]!.summary).toMatch(/First result[\s\S]+Second result/)
    expect(h.reviews).toEqual([combined[0]!.id])
    for (const id of ['qa', 'review']) expect(h.row(id).reviewId).toBe(combined[0]!.id)
    const resumed = await pair.restart(h)
    await resumed.proxy.tick()
    expect(resumed.proxy.canIdle).toBe(true)
    expect(resumed.assignment().resultReviews).toEqual(combined)
    expect(resumed.reviews).toEqual([])
    expect(pair.operations('qa')).toEqual([])
    expect(pair.operations('review')).toHaveLength(17)
  } finally { now.mockRestore() }
})

it('assembles one local review on recovery when both terminal snapshots predate the group review', async () => {
  const pair = await pollingPair(), pending = pair.h.row('review')
  const name = family<typeof pending, [string]>('process-delegation:out:')(key(pair.h.current().id, pair.h.assignment().id, 'review'))
  pair.review.status = 'completed'
  pair.h.store.set(name, { ...pending, snapshot: { ...pending.snapshot!, status: 'completed' } })
  expect(pair.h.assignment().resultReviews).toBeUndefined()
  const h = await pair.restart(pair.h)
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.assignment().resultReviews).toHaveLength(1)
  const review = h.assignment().resultReviews![0]!
  expect(review.summary).toMatch(/First result[\s\S]+Second result/)
  expect(h.reviews).toEqual([review.id])
  for (const id of ['qa', 'review']) {
    expect(h.row(id).reviewId).toBe(review.id)
    expect(pair.operations(id)).toEqual([])
  }
})

it.each(['denied', 'missing', 'awaiting worker'] as const)('refreshes an inconsistent settled append (%s) before local recovery', async fault => {
  const qa: Reply = { status: 'running' }
  const pair = await pollingPair(qa), { h, operations } = pair
  const inputs = [h.input('append', 'first'), h.input('append', 'second')]
  await h.proxy.tick()
  expect(h.current().undelivered).toEqual([])
  qa.status = 'completed'
  h.restart()
  await h.proxy.tick()
  const first = h.row('qa'), second = h.row('review')
  const binding = family<typeof first, [string]>('process-delegation:out:')
  const ticketId = h.current().id, assignmentId = h.assignment().id
  const name = (target: string) => binding(key(ticketId, assignmentId, target))
  const command = Object.values(first.commands).find(c => c.inputId === inputs[0]!.id)!
  expect(command).toMatchObject({ settled: true, request: { operation: 'append' } })
  const id = command.request.commandId, snapshot = first.snapshot!
  expect(snapshot.receipts[id]).toBe('applied')
  if (fault === 'missing') delete snapshot.receipts[id]
  else if (fault === 'awaiting worker') snapshot.awaitingWorker = [id]
  else snapshot.receipts[id] = 'denied'
  h.store.set(name('qa'), first)
  h.store.set(name('review'), { ...second, snapshot: { ...second.snapshot!, status: 'completed' } })
  pair.review.status = 'completed'
  const resumed = await pair.restart(h), before = operations('qa').length
  const poll = resumed.proxy.tick()
  expect(resumed.reviews).toEqual([])
  await poll
  expect(operations('qa').slice(before)).toEqual(['query'])
  expect(resumed.row('qa').snapshot!.receipts[id]).toBe('applied')
  expect(resumed.reviews).toHaveLength(1)
  const bad = resumed.row('qa')
  bad.snapshot!.receipts[id] = 'denied'
  resumed.store.set(name('qa'), bad)
  expect(() => resumed.accept()).toThrow(/append/i)
  await resumed.proxy.tick()
  expect(operations('qa').slice(before)).toEqual(['query', 'query'])
  expect(resumed.reviews).toHaveLength(1)
  resumed.accept()
})

it.each(['cancel', 'shutdown'])('drains a requeued applied append during %s', async mode => {
  const qa: Reply = { status: 'running' }
  const { h, operations } = await pollingPair(qa)
  const input = h.input('append', 'update')
  await h.proxy.tick()
  const row = h.row('qa'), command = Object.values(row.commands).find(c => c.inputId === input.id)!
  expect(command).toMatchObject({ settled: true, request: { operation: 'append' } })
  const id = command.request.commandId
  expect(row.snapshot!.receipts[id]).toBe('applied')
  qa.awaitingWorker = [id]
  if (mode === 'shutdown') await h.proxy.shutdown()
  else {
    h.engine.stopTicket(h.current().id, 'Cancel the group')
    await h.proxy.tick()
  }
  for (const branch of ['qa', 'review']) {
    expect(operations(branch)).toEqual(['query', 'append', 'query', 'stop'])
    expect(h.row(branch)).toMatchObject({ finished: true, stopped: true, snapshot: { executionStopped: true } })
    expect(h.row(branch).error).toBeUndefined()
  }
  expect(h.row('qa').snapshot!.awaitingWorker).toEqual([id])
  expect(h.reviews).toEqual([])
})

for (const operation of ['submit', 'answer'] as const) {
  it.each(['denied', 'missing', 'awaiting worker'])('requires the original ' + operation + ' receipt after a second answer (%s)', async fault => {
    const pair = await pollingPair({ status: 'blocked', question: { id: 'one', text: 'First?' } }, undefined, (reply, request) => {
      if (request.questionId === 'one') reply.question = { id: 'two', text: 'Second?' }
      else { delete reply.question; reply.status = 'completed' }
    })
    const { h, operations } = pair
    const first = h.input('answer', 'first')
    await h.proxy.tick()
    expect(h.current().attention?.question).toBe('Second?')
    h.input('answer', 'second')
    await h.proxy.tick()
    const qa = h.row('qa'), review = h.row('review')
    expect(qa.question?.childId).toBe('two')
    expect(Object.values(qa.commands).map(c => c.settled)).toEqual([true, true])
    const id = operation === 'submit' ? qa.request.commandId : Object.values(qa.commands).find(c => c.inputId === first.id)!.request.commandId
    const snapshot = qa.snapshot!
    expect(snapshot.receipts[id]).toBe('applied')
    if (fault === 'missing') delete snapshot.receipts[id]
    else if (fault === 'awaiting worker') snapshot.awaitingWorker = [id]
    else snapshot.receipts[id] = 'denied'
    const binding = family<typeof qa, [string]>('process-delegation:out:')
    const name = (target: string) => binding(key(qa.request.parentTicketId, qa.request.parentAssignmentId, target))
    h.store.set(name('qa'), qa)
    h.store.set(name('review'), { ...review, snapshot: { ...review.snapshot!, status: 'completed' } })
    pair.review.status = 'completed'
    const resumed = await pair.restart(h), before = operations('qa').length
    const poll = resumed.proxy.tick()
    expect(resumed.reviews).toEqual([])
    await poll
    expect(operations('qa').slice(before)).toEqual(['query'])
    expect(resumed.row('qa').snapshot!.receipts[id]).toBe('applied')
    expect(resumed.reviews).toHaveLength(1)
    const bad = resumed.row('qa')
    bad.snapshot!.receipts[id] = 'denied'
    resumed.store.set(name('qa'), bad)
    expect(() => resumed.accept()).toThrow(new RegExp(operation))
    await resumed.proxy.tick()
    expect(operations('qa').slice(before)).toEqual(['query', 'query'])
    expect(resumed.reviews).toHaveLength(1)
    resumed.accept()
  })
}

it.each(['running', 'completed', 'failed'] as const)('parks a completed sibling through a question and an answer returning %s', async status => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const pair = await pollingPair(undefined, { status: 'blocked', question: { id: 'choice', text: 'Proceed?' } }, reply => {
      delete reply.question
      reply.status = status
      if (status === 'failed') reply.executionStopped = true
    })
    const { h, operations } = pair
    const advance = async (ticks: number) => {
      for (let i = 0; i < ticks; i++) {
        now.mockReturnValue(Date.now() + 250)
        await h.proxy.tick()
      }
    }
    expect(h.current().attention?.question).toBe('Proceed?')
    await advance(24)
    expect(operations('qa')).toEqual([])
    expect(operations('review')).toEqual(['query', 'query'])
    h.input('answer', 'reply')
    await h.proxy.tick()
    expect(operations('review').slice(-2)).toEqual(['query', 'answer'])
    expect(h.current().attention).toBeUndefined()
    if (status === 'running') {
      await advance(15)
      expect(operations('review')).toHaveLength(8)
      pair.review.status = 'completed'
      await advance(8)
    }
    expect(h.reviews).toHaveLength(1)
    expect(h.assignment().report?.state).toBe(status === 'failed' ? 'failed' : 'waiting')
    const calls = operations('review')
    await advance(24)
    if (status === 'completed') {
      // Older owners cleared attention but kept the question's report state.
      const ticket = h.current()
      expect(latestAssignment(ticket)!.resultReviews?.at(-1)?.answeredTriggerId).toBe('reply')
      latestAssignment(ticket)!.report!.state = 'blocked'
      h.store.tickets.save(ticket)
    }
    if (status === 'failed') expect(h.assignment().resultReviews?.at(-1)?.answeredTriggerId).toBeUndefined()
    const restarted = await pair.restart(h)
    await restarted.proxy.tick()
    expect(operations('qa')).toEqual([])
    expect(operations('review')).toEqual(calls)
    if (status === 'failed') expect(() => restarted.accept()).toThrow()
    else restarted.accept()
  } finally { now.mockRestore() }
})

it('backs off an unchanged running sibling while another branch waits on a mapped question', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const { h, operations } = await pollingPair({ status: 'running' }, { status: 'blocked', question: { id: 'choice', text: 'Proceed?' } })
    for (let i = 1; i <= 15; i++) {
      now.mockReturnValue(1000 + i * 250)
      await h.proxy.tick()
    }
    expect(operations('qa')).toEqual(Array(4).fill('query'))
    expect(operations('review')).toEqual(['query'])
    h.input('append', 'both')
    await h.proxy.tick()
    for (const id of ['qa', 'review']) expect(operations(id).slice(-2)).toEqual(['query', 'append'])
  } finally { now.mockRestore() }
})

it('backs off only unchanged running observations and resets the delay after real progress', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const { h, review, operations } = await pollingPair()
    const expectDelay = async (delay: number) => {
      const count = operations('review').length, due = Date.now() + delay
      now.mockReturnValue(due - 1)
      await h.proxy.tick()
      expect(h.proxy.canIdle).toBe(false)
      expect(operations('review')).toHaveLength(count)
      now.mockReturnValue(due)
      await h.proxy.tick()
      expect(operations('review')).toEqual(Array(count + 1).fill('query'))
    }
    for (const delay of [250, 500, 1000, 2000]) await expectDelay(delay)
    review.summary = 'New progress'
    await expectDelay(2000)
    expect(h.row('review').snapshot?.summary).toBe(review.summary)
    await expectDelay(250)
    expect(operations('qa')).toEqual([])
  } finally { now.mockRestore() }
})

it('polls pending admission promptly, backs off, then wakes on a changed grant or a new owner', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const receipts: DelegationSnapshot['receipts'] = {}
    let polls = 0
    const h = await parallelFixture(request => {
      if (request.operation === 'query') polls++
      if (request.operation === 'submit') receipts[request.commandId] = 'pending'
      return { status: Object.keys(receipts).length ? 'pending' : 'missing', ticketId: undefined, assignmentId: undefined,
        summary: undefined, receipts: { ...receipts } }
    }, 'single')
    await h.proxy.tick()
    await h.proxy.tick()
    expect(polls).toBe(2)
    now.mockReturnValue(1249)
    await h.proxy.tick()
    expect(polls).toBe(2)
    now.mockReturnValue(1250)
    await h.proxy.tick()
    now.mockReturnValue(1749)
    await h.proxy.tick()
    expect(polls).toBe(3)
    h.proxy.narrowCapabilities(['read'], [{ instanceId: 'review', organizationName: 'Review', description: 'Reviewer', tools: ['read'] }])
    await h.proxy.tick()
    expect(polls).toBe(4)
    h.restart()
    await h.proxy.tick()
    expect(polls).toBe(5)
  } finally { now.mockRestore() }
})

it('keeps the receipt of a delivered answer without treating the old mapping as an open question', async () => {
  const receipts: DelegationSnapshot['receipts'] = {}
  const calls: string[] = []
  let answered = false
  const h = await parallelFixture(request => {
    if (request.targetInstanceId !== 'qa') return { status: 'running' }
    calls.push(request.operation)
    if (request.operation !== 'query') receipts[request.commandId] = 'applied'
    if (request.operation === 'answer') answered = true
    if (!Object.keys(receipts).length) return { status: 'missing', ticketId: undefined, assignmentId: undefined }
    return answered ? { status: 'completed', receipts: { ...receipts } }
      : { status: 'blocked', question: { id: 'choice', text: 'Proceed?' }, receipts: { ...receipts } }
  }, 'parallel')
  await h.proxy.tick()
  h.input('answer', 'response')
  await h.proxy.tick()
  expect(h.current().attention).toBeUndefined()
  expect(h.row('qa').question?.childId).toBe('choice')
  expect(h.row('qa').snapshot?.status).toBe('completed')
  h.restart()
  await h.proxy.tick()
  await h.proxy.tick()
  expect(calls).toEqual(['query', 'submit', 'query', 'answer'])
})

it('drains both fixed producers on shutdown even when one is parked and the other is backing off', async () => {
  const { h, operations } = await pollingPair()
  await h.proxy.shutdown(h.current().id)
  for (const id of ['qa', 'review']) {
    expect(operations(id)).toEqual(['query', 'stop'])
    expect(h.row(id)).toMatchObject({ finished: true, stopped: true, snapshot: { executionStopped: true } })
  }
})

it.each(['failed', 'stopped'] as const)('requires actual stop proof to park a %s sibling', async status => {
  const qa: Reply = { status }
  const { h, operations } = await pollingPair(qa)
  await h.proxy.tick()
  expect(operations('qa')).toEqual(['query'])
  qa.executionStopped = true
  await h.proxy.tick()
  expect(h.row('qa').snapshot?.executionStopped).toBe(true)
  await h.proxy.tick()
  expect(operations('qa')).toEqual(['query', 'query'])
  expect(h.row('qa').finished).not.toBe(true)
})

it.each(['unrelated receipt', 'pending receipt', 'missing assignment', 'undelivered submit'] as const)(
  'rechecks a completed sibling with incomplete evidence (%s)', async reason => {
    const { h, operations } = await pollingPair()
    const row = h.row('qa'), name = family<typeof row, [string]>('process-delegation:out:')(key(h.current().id, h.assignment().id, 'qa'))
    const snapshot = structuredClone(row.snapshot!)
    if (reason === 'unrelated receipt') snapshot.receipts = { unrelated: 'applied' }
    if (reason === 'pending receipt') snapshot.receipts.extra = 'pending'
    if (reason === 'missing assignment') delete snapshot.assignmentId
    if (reason === 'undelivered submit') snapshot.awaitingWorker = [row.request.commandId]
    h.store.set(name, { ...row, snapshot })
    await h.proxy.tick()
    expect(operations('qa')).toEqual(['query'])
    expect(h.row('qa').snapshot).toEqual(row.snapshot)
    expect(h.assignment().resultReviews).toBeUndefined()
  })

it('immediately delivers stop to both the parked and the throttled branch', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const { h, operations } = await pollingPair()
    h.engine.stopTicket(h.current().id, 'Cancel the group')
    await h.proxy.tick()
    for (const id of ['qa', 'review']) {
      expect(operations(id)).toEqual(['query', 'stop'])
      expect(h.row(id)).toMatchObject({ finished: true, snapshot: { executionStopped: true } })
    }
    expect(h.reviews).toEqual([])
  } finally { now.mockRestore() }
})

it.each(['completed', 'failed', 'stopped', 'completion race'] as const)(
  'keeps a parallel append visible for combined review without polling the finished sibling (%s)', async scenario => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const race = scenario === 'completion race'
      const qa: Reply = { status: race ? 'running' : scenario, executionStopped: scenario === 'failed' || scenario === 'stopped' }
      const { h, review, operations } = await pollingPair(qa, undefined, (reply, request) => {
        if (request.targetInstanceId === 'qa') { reply.status = 'completed'; return 'conflict' }
      })
      const failures = vi.spyOn(h.engine, 'deliveryFailed')
      const before = h.row('qa'), input = h.input('append', 'followup')
      await h.proxy.tick()
      const sent = race ? ['query', 'append'] : []
      expect(operations('qa')).toEqual(sent)
      if (race) expect(h.row('qa').snapshot?.receipts[key(before.request.delegationId, 'input', input.id)]).toBe('conflict')
      else expect(h.row('qa')).toEqual(before)
      expect(operations('review')).toEqual(['query', 'append'])
      const id = key(h.row('review').request.delegationId, 'input', input.id)
      expect(h.row('review').commands[id]).toMatchObject({ inputId: input.id, settled: true, request: { text: 'read requirement followup' } })
      expect(h.row('review').snapshot?.receipts[id]).toBe('applied')
      expect(h.current().delivery).toBeUndefined()
      expect(failures).not.toHaveBeenCalled()
      expect(h.current().undelivered).toEqual([])
      expect(h.current().inputs.find(i => i.id === input.id)).toMatchObject({ deliveredTo: h.assignment().id, readAt: expect.any(String) })
      for (let i = 0; i < 15; i++) {
        now.mockReturnValue(Date.now() + 250)
        await h.proxy.tick()
      }
      expect(operations('review').slice(2)).toEqual(Array(4).fill('query'))
      expect(h.reviews).toEqual([])
      review.status = 'completed'
      now.mockReturnValue(Date.now() + 2000)
      await h.proxy.tick()
      expect(operations('qa')).toEqual(sent)
      expect(h.reviews).toHaveLength(1)
      const host = { store: h.store, masterId: 'parent', pages: new TextCache(10000), sourceLink: async () => ({}) } as unknown as ResourceHost
      const read = (path: string) => readResource(host, path, undefined, undefined)
      const resource = inputResource(h.current().id, input.id)
      expect(await read(`ticket/${h.current().id}/review/${h.reviews[0]}`)).toMatchObject({
        dossier: { inputs: { items: expect.arrayContaining([expect.objectContaining({ trigger_id: 'followup', read: resource })]) } },
      })
      expect(await read(resource)).toMatchObject({ text: expect.stringContaining('read requirement followup') })
      if (qa.status === 'completed') expect(h.accept().ended?.outcome).toBe('completed')
      else expect(() => h.accept()).toThrow()
    } finally { now.mockRestore() }
  })

it.each(['failed', 'stopped'] as const)('still broadcasts an append without proof that a %s child stopped', async status => {
  const { h, operations } = await pollingPair({ status })
  h.input('append', 'followup')
  await h.proxy.tick()
  for (const target of ['qa', 'review']) expect(operations(target)).toEqual(['query', 'append'])
  expect(h.current().undelivered).toEqual([])
})

it.each(['applied', 'conflict'] as const)('waits for the other append RPC before reporting a terminal refusal (%s)', async outcome => {
  const slow = Promise.withResolvers<Reply>()
  const h = await parallelFixture(request => {
    if (request.operation !== 'append') return { status: 'running' }
    if (request.targetInstanceId === 'review') return slow.promise
    return { status: 'completed', receipts: { [request.commandId]: 'conflict' } }
  }, 'parallel')
  await h.proxy.tick()
  const input = h.input('append', 'followup')
  const failures = vi.spyOn(h.engine, 'deliveryFailed')
  const ticking = h.proxy.tick()
  await new Promise(resolve => setImmediate(resolve))
  const command = Object.values(h.row('review').commands)[0]!
  try {
    expect(Object.values(h.row('qa').commands)).toMatchObject([{ settled: true, rejected: true }])
    expect(command.settled).not.toBe(true)
    expect(h.current().undelivered).toContain(input.id)
    expect(h.current().delivery).toBeUndefined()
    expect(failures).not.toHaveBeenCalled()
  } finally {
    slow.resolve({ status: outcome === 'applied' ? 'running' : 'completed', receipts: { [command.request.commandId]: outcome } })
    await ticking
  }
  if (outcome === 'applied') {
    expect(failures).not.toHaveBeenCalled()
    expect(h.current().delivery).toBeUndefined()
    expect(h.current().undelivered).toEqual([])
  } else {
    expect(failures).toHaveBeenCalledTimes(1)
    expect(h.current().delivery?.error).toContain('rejected append: conflict')
    expect(h.current().undelivered).toEqual([input.id])
  }
})

it.each(['conflict', 'missing', 'legacy'] as const)('keeps an unconfirmed append when the first query after transport loss shows completion (%s)', async receipt => {
  let refused: string | undefined
  let attempts = 0
  const applied: DelegationSnapshot['receipts'] = {}
  const child = (request: DelegationRequest): Reply => {
    if (request.targetInstanceId === 'qa') {
      if (request.operation === 'append') {
        attempts++
        refused = request.commandId
        throw new Error(receipt === 'conflict' ? 'Child refused while running, reply lost' : 'Request lost')
      }
      if (refused) return { status: 'completed', receipts: receipt === 'conflict' ? { [refused]: 'conflict' } : {} }
    }
    if (request.operation === 'append') applied[request.commandId] = 'applied'
    return { status: 'running', receipts: { ...applied } }
  }
  const h = await parallelFixture(child, 'parallel')
  await h.proxy.tick()
  const input = h.input('append', 'lost')
  await h.proxy.tick()
  expect(h.row('qa').snapshot?.status).toBe('running')
  expect(h.row('qa').error).toContain(receipt === 'conflict' ? 'reply lost' : 'Request lost')
  const row = h.row('qa')
  expect(row.commands[refused!]?.appendAttempt).toBe('sent')
  if (receipt === 'legacy') {
    delete row.commands[refused!]!.appendAttempt
    h.store.set(family<typeof row, [string]>('process-delegation:out:')(key(h.current().id, h.assignment().id, 'qa')), row)
  }
  expect(Object.values(h.row('review').commands)).toMatchObject([{ settled: true, inputId: input.id }])
  const now = vi.spyOn(Date, 'now').mockReturnValue(h.row('qa').retryAt! + 1)
  try {
    const resumed = await parallelFixture(child, 'parallel', undefined, h.closeForRestart())
    await resumed.proxy.tick()
    expect(resumed.row('qa').snapshot?.status).toBe('completed')
    expect(resumed.row('qa').snapshot?.receipts[refused!]).toBe(receipt === 'conflict' ? 'conflict' : undefined)
    expect(resumed.row('qa').commands[refused!]).toMatchObject({ settled: true, rejected: true })
    expect(resumed.current().undelivered).toEqual([input.id])
    expect(resumed.current().delivery?.error).toContain(receipt === 'conflict' ? 'rejected append: conflict' : '无法确认追加内容是否送达')
    expect(resumed.current().inputs.find(i => i.id === input.id)).not.toHaveProperty('deliveredTo')
    await resumed.proxy.tick()
    expect(resumed.current().undelivered).toEqual([input.id])
    expect(attempts).toBe(1)
  } finally { now.mockRestore() }
})

it('recovers a persisted direct terminal conflict only once the sibling Worker consumes that exact append', async () => {
  let rejected!: DelegationRequest
  const qa: Reply = { status: 'running' }
  const pair = await pollingPair(qa, undefined, (reply, request) => {
    if (request.targetInstanceId === 'qa') { reply.awaitingWorker = [request.commandId]; return }
    rejected = request
    reply.status = 'completed'
    return 'conflict'
  })
  const { h, operations } = pair, input = h.input('append', 'followup')
  const failures = vi.spyOn(h.engine, 'deliveryFailed')
  await h.proxy.tick()
  expect(h.current().undelivered).toContain(input.id)
  expect(failures).not.toHaveBeenCalled()
  expect(h.row('review').commands[rejected.commandId]).toMatchObject({ settled: true, rejected: true, inputId: input.id })
  // A delivery error can survive a restart separately from the direct reply.
  h.engine.deliveryFailed(h.current().id, h.assignment().id, 'Child review rejected append: conflict')
  const resumed = await pair.restart(h)
  await resumed.proxy.tick()
  expect(resumed.current().undelivered).toContain(input.id)
  delete qa.awaitingWorker
  await resumed.proxy.tick()
  expect(operations('review')).toEqual(['query', 'append'])
  expect(resumed.current().undelivered).toEqual([])
  expect(resumed.current().delivery).toBeUndefined()
  for (const target of ['qa', 'review']) expect(operations(target).filter(op => op === 'append')).toHaveLength(1)
  const calls = operations('review')
  resumed.restart()
  await resumed.proxy.tick()
  expect(operations('review')).toEqual(calls)
})

it.each([false, true])('never treats a legacy terminal snapshot as a direct refusal (inferred flag %s)', async inferred => {
  const qa: Reply = { status: 'running' }
  const pair = await pollingPair(qa, undefined, (reply, request) => {
    if (request.targetInstanceId === 'qa') { reply.awaitingWorker = [request.commandId]; return }
    reply.status = 'completed'
    return 'conflict'
  })
  const { h } = pair, input = h.input('append', 'followup')
  await h.proxy.tick()
  const row = h.row('review')
  const id = key(row.request.delegationId, 'input', input.id)
  row.commands[id] = { request: row.commands[id]!.request, inputId: input.id, settled: true, rejected: true,
    ...(inferred && { terminalConflict: true }) }
  h.store.set(family<typeof row, [string]>('process-delegation:out:')(key(h.current().id, h.assignment().id, 'review')), row)
  h.engine.deliveryFailed(h.current().id, h.assignment().id, 'Child review rejected append: conflict')
  const resumed = await pair.restart(h)
  await resumed.proxy.tick()
  expect(resumed.current().undelivered).toContain(input.id)
  delete qa.awaitingWorker
  await resumed.proxy.tick()
  expect(resumed.current().undelivered).toEqual([input.id])
  expect(resumed.current().delivery?.error).toContain('rejected append: conflict')
  expect(resumed.row('review').commands[id]).toMatchObject({ settled: true, rejected: true })
})

it.each(['both conflict', 'running conflict', 'terminal denial', 'answer denial'] as const)(
  'retains the delivery error and original input after a parallel rejection (%s)', async fault => {
    const answering = fault === 'answer denial'
    const qa: Reply = answering ? { status: 'blocked', question: { id: 'choice', text: 'Proceed?' } } : { status: 'running' }
    const { h, operations } = await pollingPair(qa, undefined, (reply, request) => {
      if (fault === 'both conflict') { reply.status = 'completed'; return 'conflict' }
      if (request.targetInstanceId !== 'qa') return
      if (fault === 'terminal denial') reply.status = 'completed'
      return fault === 'running conflict' ? 'conflict' : 'denied'
    })
    const operation = answering ? 'answer' : 'append', input = h.input(operation, 'followup')
    await h.proxy.tick()
    expect(operations('qa')).toEqual(['query', operation])
    if (!answering) expect(operations('review')).toEqual(['query', 'append'])
    expect(h.current().delivery?.error).toContain(`rejected ${operation}:`)
    expect(h.current().undelivered).toContain(input.id)
    expect(h.current().inputs.find(i => i.id === input.id)).not.toHaveProperty('deliveredTo')
    if (fault === 'both conflict') expect(() => h.accept()).toThrow(/Unconsumed/)
  })

it.each(['running', 'completed'] as const)('preserves the first rejection when the second append succeeds (%s)', async status => {
  const { h } = await pollingPair({ status: 'running' }, undefined, (reply, request) => {
    if (request.targetInstanceId !== 'qa') return
    if (request.text === 'read requirement first') return 'conflict'
    reply.status = status
  })
  const first = h.input('append', 'first'), second = h.input('append', 'second')
  await h.proxy.tick()
  expect(h.current().undelivered).toEqual([first.id])
  expect(h.current().delivery?.error).toContain('rejected append: conflict')
  expect(h.current().inputs.find(i => i.id === second.id)).toMatchObject({ deliveredTo: h.assignment().id })
})

it('does not excuse a persisted running rejection when the first query after restart shows completion', async () => {
  const qa: Reply = { status: 'running' }
  const pair = await pollingPair(qa, undefined, (_, r) => r.targetInstanceId === 'qa' ? 'conflict' : undefined)
  const h = pair.h, first = h.input('append', 'first')
  await h.proxy.tick()
  const row = h.row('qa')
  delete row.commands[key(row.request.delegationId, 'input', first.id)]!.appendAttempt
  h.store.set(family<typeof row, [string]>('process-delegation:out:')(key(h.current().id, h.assignment().id, 'qa')), row)
  qa.status = 'completed'
  const resumed = await pair.restart(h)
  await resumed.proxy.tick()
  expect(resumed.current().undelivered).toEqual([first.id])
  expect(resumed.current().delivery?.error).toContain('rejected append: conflict')
})

it('keeps a completed sibling parked when the only open recipient refuses an append', async () => {
  const { h, operations } = await pollingPair(undefined, undefined, () => 'denied')
  const input = h.input('append', 'rejected')
  for (let count = 0; count < 4; count++) await h.proxy.tick()
  expect(operations('qa')).toEqual([])
  expect(h.current().delivery?.error).toContain('rejected append: denied')
  expect(h.current().undelivered).toContain(input.id)
})

it.each(['completed', 'running'] as const)('retains the verified stop when the other producer changes to %s during handoff', async status => {
  const pair = await pollingPair(), { h, review, operations } = pair
  review.status = 'failed'
  h.restart()
  await h.proxy.tick()
  const previous = h.assignment().resultReviews!.at(-1)!
  expect(h.assignment().report?.state).toBe('failed')
  review.status = status
  await expect(h.proxy.prepareReview(h.current().id, h.assignment().id, previous.id)).rejects.toThrow(/result changed/)
  expect(operations('qa')).toEqual(['query', 'stop'])
  expect(h.row('qa')).toMatchObject({ finished: true, snapshot: { status: 'completed', executionStopped: true } })
  const resumed = await pair.restart(h)
  if (status === 'running') {
    expect(resumed.assignment().report?.summary).toContain('in progress')
    expect(resumed.assignment().resultReviews).toEqual([previous])
    review.status = 'completed'
  }
  await resumed.proxy.tick()
  await resumed.proxy.tick()
  const current = resumed.assignment(), next = current.resultReviews!.at(-1)!
  expect(current.resultReviews).toHaveLength(2)
  expect(next.id).not.toBe(previous.id)
  expect(current.report).toMatchObject({ state: 'waiting', summary: next.summary })
  expect(next.summary).toMatch(/First result[\s\S]+Second result/)
  expect(operations('qa')).toEqual(['query', 'stop'])
  expect(operations('review')).not.toContain('stop')
  expect(resumed.row('qa').handoff?.error).toBeUndefined()
  const decision = { kind: 'continue' as const, summary: 'Check again', instructions: 'Inspect the new result' }
  expect(() => resumed.engine.resolveResultReview(resumed.current().id, current.id, next.id, decision)).toThrow(/verified stopped/)
  await resumed.proxy.prepareReview(resumed.current().id, current.id, next.id)
  for (const id of ['qa', 'review']) expect(resumed.row(id).handoff).toMatchObject({
    reviewId: next.id, evidenceRef: next.evidenceRef, stopping: false, stopped: { executionStopped: true },
  })
  resumed.engine.resolveResultReview(resumed.current().id, current.id, next.id, decision)
})

it('protects the review during a slow sibling handoff, including a poll already in flight', async () => {
  const waiting = Promise.withResolvers<void>(), late = Promise.withResolvers<void>()
  let phase = 'initial', ordinaryQueries = 0
  const h = await parallelFixture(async request => {
    const first = request.targetInstanceId === 'qa'
    if (request.operation === 'query' && phase === 'poll' && !first) {
      await late.promise
      return { status: 'running' }
    }
    if (request.operation === 'query' && phase === 'handoff') {
      if (first) await waiting.promise
      else ordinaryQueries++
    }
    return { status: first ? 'completed' : request.operation === 'stop' ? 'stopped' : 'failed', executionStopped: request.operation === 'stop' }
  }, 'parallel')
  await h.proxy.tick()
  const { id, report, resultReviews } = h.assignment()
  phase = 'poll'
  const polling = h.proxy.tick()
  phase = 'handoff'
  const preparing = h.proxy.prepareReview(h.current().id, id, resultReviews![0]!.id)
  late.resolve()
  await polling
  await h.proxy.tick()
  expect(ordinaryQueries).toBe(0)
  expect(h.assignment().report).toEqual(report)
  expect(h.assignment().resultReviews).toEqual(resultReviews)
  phase = 'finish'
  waiting.resolve()
  await preparing
  expect(h.assignment().report).toEqual(report)
})

it('discards an ordinary poll that returns after a changed handoff has already been retired', async () => {
  const late = Promise.withResolvers<Reply>()
  let phase = 'initial'
  const h = await parallelFixture(request => {
    if (request.targetInstanceId === 'qa') return { status: 'completed', executionStopped: request.operation === 'stop' }
    if (phase === 'poll') return late.promise
    return { status: phase === 'initial' ? 'failed' : 'running' }
  }, 'parallel')
  await h.proxy.tick()
  const { id, resultReviews } = h.assignment()
  phase = 'poll'
  const poll = h.proxy.tick()
  phase = 'prepare'
  await expect(h.proxy.prepareReview(h.current().id, id, resultReviews![0]!.id)).rejects.toThrow(/result changed/)
  late.resolve({ status: 'failed' })
  await poll
  expect(h.row('review').snapshot?.status).toBe('running')
  expect(h.assignment().report?.summary).toContain('in progress')
  expect(h.assignment().resultReviews).toEqual(resultReviews)
})

it.each(['before query', 'after stop', 'legacy before query', 'legacy after stop'] as const)(
  'resumes only the original handoff intent across a disconnect (%s)', async phase => {
    let disconnected = false, changed = false
    const calls: string[] = []
    const h = await parallelFixture(request => {
      const first = request.targetInstanceId === 'qa'
      calls.push(request.targetInstanceId + '/' + request.operation)
      if (disconnected && first && request.operation === (phase.endsWith('after stop') ? 'stop' : 'query')) throw new Error('interrupted')
      return { status: first ? 'completed' : changed ? 'running' : 'failed', executionStopped: request.operation === 'stop' }
    }, 'parallel')
    await h.proxy.tick()
    const { id, report, resultReviews } = h.assignment()
    disconnected = true
    await expect(h.proxy.prepareReview(h.current().id, id, resultReviews![0]!.id)).rejects.toThrow(/interrupted/)
    const first = h.row('qa'), second = h.row('review')
    const binding = family<typeof first, [string]>('process-delegation:out:')
    const name = (target: string) => binding(key(h.current().id, id, target))
    disconnected = false
    changed = true
    calls.length = 0
    h.store.set(name('qa'), { ...first, handoff: { ...first.handoff!, retryAt: Date.now() + 30000 } })
    h.restart()
    await h.proxy.tick()
    expect(calls).toEqual([])
    expect(h.assignment().report).toEqual(report)
    if (phase.startsWith('legacy')) {
      h.store.set(name('review'), { ...second, snapshot: { ...second.snapshot!, status: 'running' } })
    }
    h.store.set(name('qa'), { ...first, handoff: { ...first.handoff!, retryAt: 0 } })
    await h.proxy.tick()
    expect(calls).not.toContain('review/stop')
    if (phase === 'legacy before query') expect(calls).not.toContain('qa/stop')
    else expect(h.row('qa')).toMatchObject({ finished: true, handoff: { superseded: true } })
    expect(h.row('review').snapshot?.status).toBe('running')
    expect(h.assignment().report?.summary).toContain('in progress')
    expect(h.assignment().resultReviews).toEqual(resultReviews)
  })

for (const operation of ['submit', 'append', 'answer'] as const) {
  it.each(['denied', 'missing', 'awaitingWorker'])('rechecks the saved handoff stop ' + operation + ' receipt before acceptance (%s)', async fault => {
    const qa: Reply = { status: 'blocked', question: { id: 'choice', text: 'Proceed?' } }
    const pair = await pollingPair(qa, undefined, reply => { delete reply.question; reply.status = 'running' })
    const { h, operations } = pair
    h.input('answer', 'choice')
    await h.proxy.tick()
    h.input('append', 'update')
    await h.proxy.tick()
    qa.status = pair.review.status = 'completed'
    h.restart()
    await h.proxy.tick()
    const assignment = h.assignment(), review = assignment.resultReviews!.at(-1)!
    await h.proxy.prepareReview(h.current().id, assignment.id, review.id)
    h.proxy.verifyStoppedResult(h.current(), h.assignment(), review)
    const row = h.row('qa'), proof = row.handoff!.stopped!
    const id = operation === 'submit' ? row.request.commandId
      : Object.values(row.commands).find(command => command.request.operation === operation)!.request.commandId
    expect(row.snapshot!.receipts[id]).toBe('applied')
    expect(proof.receipts[id]).toBe('applied')
    if (fault === 'missing') delete proof.receipts[id]
    else if (fault === 'denied') proof.receipts[id] = 'denied'
    else proof.awaitingWorker = [id]
    h.store.set(family<typeof row, [string]>('process-delegation:out:')(key(h.current().id, assignment.id, 'qa')), row)
    const resumed = await pair.restart(h)
    expect(() => resumed.proxy.verifyStoppedResult(resumed.current(), resumed.assignment(), review)).toThrow()
    expect(() => resumed.accept()).toThrow(new RegExp(operation + ' receipt'))
    const before = operations('qa').length, peer = operations('review')
    if (fault === 'denied') await resumed.proxy.tick()
    else await resumed.proxy.prepareReview(resumed.current().id, assignment.id, review.id)
    expect(operations('qa').slice(before)).toEqual(['query', 'stop'])
    expect(operations('review')).toEqual(peer)
    expect(resumed.row('qa').snapshot).toEqual(row.snapshot)
    const current = resumed.assignment()
    resumed.proxy.verifyStoppedResult(resumed.current(), current, current.resultReviews!.at(-1)!)
    expect(resumed.accept().ended?.outcome).toBe('completed')
  })
}

it('repairs an append receipt on a drained sibling without replacing its result with the stop response', async () => {
  const qa: Reply = { status: 'running' }
  const pair = await pollingPair(qa), { h, review, operations } = pair
  h.input('append', 'more')
  await h.proxy.tick()
  qa.status = 'completed'
  review.status = 'failed'
  h.restart()
  await h.proxy.tick()
  review.status = 'running'
  await expect(h.proxy.prepareReview(h.current().id, h.assignment().id, h.reviews.at(-1)!)).rejects.toThrow(/result changed/)
  const row = h.row('qa'), original = structuredClone(row.snapshot)
  const id = Object.keys(row.commands)[0]!
  row.snapshot!.receipts[id] = 'denied'
  h.store.set(family<typeof row, [string]>('process-delegation:out:')(key(h.current().id, h.assignment().id, 'qa')), row)
  const before = operations('qa').length
  h.restart()
  await h.proxy.tick()
  expect(operations('qa').slice(before)).toEqual(['query'])
  expect(h.row('qa').snapshot).toEqual(original)
  expect(h.row('qa').handoff?.stopped).toEqual(row.handoff?.stopped)
})

it('parks completed siblings and backs off a running producer after a review is superseded, even after restart', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const pair = await pollingPair(), { h, review, operations } = pair
    review.status = 'failed'
    now.mockReturnValue(1250)
    await h.proxy.tick()
    const previous = h.assignment().resultReviews!.at(-1)!
    review.status = 'running'
    await h.proxy.tick()
    expect(h.assignment().report?.summary).toContain('in progress')
    expect(h.assignment().resultReviews).toEqual([previous])
    const before = operations('qa').length
    const resumed = await pair.restart(h)
    await resumed.proxy.tick()
    for (const delay of [250, 500, 1000, 2000]) {
      const count = operations('review').length, due = Date.now() + delay
      now.mockReturnValue(due - 1)
      await resumed.proxy.tick()
      expect(operations('review')).toHaveLength(count)
      now.mockReturnValue(due)
      await resumed.proxy.tick()
      expect(operations('review')).toHaveLength(count + 1)
    }
    review.status = 'completed'
    now.mockReturnValue(Date.now() + 2000)
    await resumed.proxy.tick()
    expect(resumed.assignment().resultReviews).toHaveLength(2)
    expect(operations('qa')).toHaveLength(before)
  } finally { now.mockRestore() }
})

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
