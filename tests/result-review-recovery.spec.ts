/** Real SQLite and Effects resume an undelivered result review without duplicate task work. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { messageId } from '../src/app/delivery.ts'
import { ScopedRouter, pendingRouterRequests } from '../src/app/scoped-router.ts'
import { Sessions } from '../src/app/sessions.ts'
import { Prompts } from '../src/app/prompts.ts'
import { controlledNative } from './fixtures/native-ports.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { delegationWithHostMaterials } from './fixtures/authorized-materials.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { canRetry, Engine, failureStatus, key, latestAssignment, reportReference, type Policy, type Ticket, type Trigger } from '../src/core/index.ts'
import { retryRelay } from '../src/core/router-recovery.ts'
import { HealthBoard } from '../src/infra/health.ts'
import type { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import type { Capability, DelegationRequest, DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'

const opened: { directory: string; store: Store }[] = []
afterEach(() => { for (const item of opened.splice(0)) { item.store.close(); rmSync(item.directory, { recursive: true, force: true }) } })
const config = { instanceId: 'parent', workerTools: ['read'], delegationTargets: [
  { instanceId: 'child', organizationName: 'Child', description: 'Checks the source', tools: ['read'] },
] as Capability[] }
function owner(store: Store, canRetryReview?: (ticket: Ticket) => boolean) {
  const effects = new Effects(store, new HealthBoard()), local = vi.fn()
  let proxy: DelegationExecutor
  const policy: Policy = { version: 'policy-v1', paused: false, evalTimeoutMs: 60000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true, admitsInferred: () => false }
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: (ticket, assignment) => proxy.remote(ticket, assignment) ? proxy.start(ticket, assignment) : local(ticket, assignment),
      deliver: vi.fn(), stop: (ticket, assignment) => proxy.stop(ticket, assignment) },
    resultReview: { request: (ticket, assignment, review) => effects.enqueue('relay', review.id,
      { text: JSON.stringify({ ticketId: ticket.id, assignmentId: assignment.id, review }) }),
      canRetry: canRetryReview, context: (ticket, assignment) => proxy.reviewContext(ticket, assignment),
      authorize: (ticket, assignment, decision) => proxy.authorizeReview(ticket, assignment, decision) } })
  const send = vi.fn(async (request: DelegationRequest): Promise<DelegationSnapshot> => ({ delegationId: request.delegationId,
    parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId, childInstanceId: 'child',
    ticketId: 'child-ticket', assignmentId: 'child-assignment', status: 'completed', summary: 'Repair revision abc, validation outstanding.',
    receipts: { [key(request.delegationId, 'submit')]: 'applied' },
    ...(request.operation === 'stop' ? { executionStopped: true } : {}) }))
  proxy = delegationWithHostMaterials(config, store, engine, send, () => false, () => true)
  const loseSubmitReceipt = () => {
    const row = proxy.list()[0]!
    delete row.snapshot!.receipts[row.request.commandId]
    store.set(store.keys('process-delegation:out:')[0]!, row)
  }
  return { effects, engine, proxy, send, local, loseSubmitReceipt }
}

async function stagedReview() {
  const directory = mkdtempSync(join(tmpdir(), 'review-fences-')), store = new Store(join(directory, 'core.sqlite'))
  opened.push({ directory, store })
  const h = owner(store)
  const trigger: Trigger = { id: 'review', source: 'jarvis', threads: [{ source: 'jarvis', id: 'review' }],
    actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Verify result.', meta: {} }
  h.engine.receive(trigger); h.proxy.select(trigger.id, 'child')
  const ticketId = h.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!
  await h.proxy.tick()
  const ticket = () => store.tickets.get(ticketId)!, assignment = latestAssignment(ticket())!
  return { ...h, ticket, ticketId, assignment, review: assignment.resultReviews!.at(-1)!, router: h.engine.router, store, directory }
}

function openReviewSessions(store: Store, directory: string, native: ReturnType<typeof controlledNative>,
  { engine, effects }: ReturnType<typeof owner>) {
  const lifetime = new AbortController(), retryReview = vi.fn()
  const scoped = new ScopedRouter(store, 'parent', engine.router)
  const sessions = new Sessions({ context: new Context(), native: native.native.sessions, store, effects, masterDirectory: directory,
    cancelRouterSession: sessionId => native.native.executor.cancel(sessionId, false),
    scoped: { router: scoped, store, work: () => ({ workRef: 'JW-review', task: { text: 'Verify result.' } }),
      candidate: id => engine.candidate(id), delivered: id => engine.candidateDelivered(id) },
    prompts: new Prompts(store, () => 100_000, () => [], () => false), health: new HealthBoard().claim('models'), masterId: 'router',
    lifetime: lifetime.signal, closing: () => false, environment: () => [], tools: () => [], router: () => engine.router, retryReview })
  sessions.install()
  return { sessions, scoped, retryReview, close: async () => {
    lifetime.abort()
    await sessions.drainRouter()
    sessions.dispose()
  } }
}

it.each(['idle', 'streaming', 'deferred', 'cancelled', 'cancelled before idle', 'blocked', 'max-tokens',
  'cancelled in history', 'cancelled in snapshot'] as const)(
  'watches a review after reopening (%s), then retries only on proof', async mode => {
    const h = await stagedReview(), { store, directory, ticketId, assignment, review } = h
    const native = controlledNative(), cancel = vi.spyOn(native.native.executor, 'cancel')
    let running = openReviewSessions(store, directory, native, h)
    vi.useFakeTimers()
    try {
      await running.sessions.prompt('router', review.id, JSON.stringify({ kind: 'result_review', ticket_id: ticketId,
        assignment_id: assignment.id, review_id: review.id }), 'steer')
      await native.idle()
      const { sessionId, requestId } = native.deliveries[0]!
      const turn = 7, time = Date.now()
      const history: SessionEvent[] = [
        { type: 'turn/start', seq: SessionSeq(1), time, data: { turn } },
        { type: 'user/message', seq: SessionSeq(2), time, surfaceOp: 'append', data: {
          id: messageId(requestId), role: 'user', source: { kind: 'dsh-superagent', form: 'relay' }, content: [] } },
      ]
      await running.close()
      expect(cancel).not.toHaveBeenCalled()
      store.close()
      const reopened = new Store(join(directory, 'core.sqlite'))
      opened.find(item => item.store === store)!.store = reopened
      native.sessions.get(sessionId)!.status = 'running'
      if (mode === 'deferred') history.push({ type: 'turn/end', seq: SessionSeq(3), time, data: { turn,
        reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } } } })
      if (mode === 'cancelled in history' || mode === 'cancelled in snapshot')
        history.push({ type: 'turn/end', seq: SessionSeq(3), time, data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
      if (mode === 'cancelled in snapshot') history.push({ type: 'turn/start', seq: SessionSeq(4), time, data: { turn: turn + 1 } })
      // The restored event can be the only surviving copy of this relay's terminal receipt.
      native.native.sessions.inspect = async id => id === sessionId && mode !== 'cancelled in snapshot' ? history : []
      // A cancellation transport can acknowledge before the original Agent becomes idle.
      const expectsWatchdog = mode === 'idle' || mode === 'streaming' || mode === 'deferred'
      if (expectsWatchdog) cancel.mockImplementationOnce(async () => {})
      running = openReviewSessions(reopened, directory, native, owner(reopened))
      native.emit({ kind: 'restored', sessionId, status: 'running', inboxEmpty: true,
        events: mode === 'cancelled in history' ? history.slice(0, 2) : history })
      running.sessions.resumeRouter()
      await vi.advanceTimersByTimeAsync(0)
      if (mode === 'cancelled' || mode === 'cancelled before idle' || mode === 'blocked' || mode === 'max-tokens') {
        const end: SessionEvent = { type: 'turn/end', seq: SessionSeq(3), time: Date.now(), data: { turn,
          reason: mode === 'blocked' || mode === 'max-tokens' ? { kind: mode } : { kind: 'aborted', reason: { kind: 'user' } } } }
        history.push(end)
        native.emit({ kind: 'event', sessionId, event: end })
        if (mode !== 'cancelled before idle') {
          native.sessions.get(sessionId)!.status = 'idle'
          native.emit({ kind: 'status', sessionId, status: 'idle', cancelled: mode === 'cancelled' })
        }
        await vi.advanceTimersByTimeAsync(0)
      }
      if (!expectsWatchdog) {
        expect(running.scoped.lookup(review.id)).toMatchObject({ state: 'failed', failure: 'INTERRUPTED', attempt: 1 })
        await vi.advanceTimersByTimeAsync(310_000)
        running.sessions.resumeRouter()
        expect(running.scoped.lookup(review.id)).toMatchObject({ state: 'failed', failure: 'INTERRUPTED', attempt: 1 })
        expect(pendingRouterRequests(reopened)).toEqual([])
        expect(native.deliveries).toHaveLength(1)
        expect(cancel).not.toHaveBeenCalled()
        expect(running.retryReview).not.toHaveBeenCalled()
        return
      }
      const deadline = mode === 'streaming' ? 30 : 9
      for (let tick = 1; tick <= 31; tick++) {
        native.emit({ kind: 'activity', sessionId: mode === 'streaming' ? sessionId : sessionId + '-other' })
        running.sessions.resumeRouter()
        await vi.advanceTimersByTimeAsync(10_000)
        expect(cancel).toHaveBeenCalledTimes(tick < deadline ? 0 : 1)
      }
      expect(cancel).toHaveBeenCalledExactlyOnceWith(sessionId, false)
      expect(native.deliveries).toHaveLength(1)
      expect(running.scoped.lookup(review.id)).toMatchObject({ state: 'quarantined', watchdogExpired: true })
      native.sessions.get(sessionId)!.status = 'idle'
      if (mode !== 'deferred') history.push({ type: 'turn/end', seq: SessionSeq(3), time: Date.now(), data: { turn,
        reason: { kind: 'aborted', reason: { kind: 'user' } } } })
      running.sessions.resumeRouter()
      await vi.advanceTimersByTimeAsync(0)
      expect(native.deliveries).toHaveLength(2)
      expect(native.deliveries[1]!.sessionId).not.toBe(sessionId)
      expect(running.scoped.lookup(review.id)).toMatchObject({ state: 'active', attempt: 2 })
      expect(running.retryReview).not.toHaveBeenCalled()
    } finally { await running.close(); vi.useRealTimers() }
  })

it.each(['live', 'late history', 'cancelled before delivery', 'auth after disposal', 'auth during cancellation'] as const)(
  'extends a review on tool activity and reports the second failure with %s', async mode => {
    const h = await stagedReview(), { store, router, directory, ticket, assignment, review, local } = h
    const observations: (string | undefined)[] = []
    router.help = { pending: () => [], save: vi.fn(), card: () => undefined,
      consumed: () => { observations.push(router.requests?.lookup(review.id)?.state) } }
    const native = controlledNative(), cancel = vi.spyOn(native.native.executor, 'cancel')
    const { scoped, sessions, retryReview, close } = openReviewSessions(store, directory, native, h)
    const histories = new Map<string, SessionEvent[]>()
    native.native.sessions.inspect = async id => histories.get(id) ?? []
    const start = (index: number) => {
      const { sessionId, requestId } = native.deliveries[index]!
      const turn = 42, time = Date.now()
      const history: SessionEvent[] = [
        { type: 'turn/start', seq: SessionSeq(1), time, data: { turn } },
        { type: 'user/message', seq: SessionSeq(2), time, surfaceOp: 'append', data: {
          id: messageId(requestId), role: 'user', source: { kind: 'dsh-superagent', form: 'relay' }, content: [] } },
      ]
      const emit = (event: SessionEvent) => native.emit({ kind: 'event', sessionId, event })
      if (!index || mode === 'live' || mode.startsWith('auth')) history.forEach(emit)
      histories.set(sessionId, history)
      return { sessionId, emit, history, turn }
    }
    cancel.mockImplementation(async sessionId => {
      const history = histories.get(sessionId)!
      const event: SessionEvent = { type: 'turn/end', seq: SessionSeq(6), time: Date.now(),
        data: { turn: 42, reason: { kind: 'aborted', reason: { kind: 'user' } } } }
      history.push(event)
      native.emit({ kind: 'event', sessionId, event })
    })
    vi.useFakeTimers()
    try {
      await sessions.prompt('router', review.id, JSON.stringify({ kind: 'result_review', ticket_id: ticket().id,
        assignment_id: assignment.id, review_id: review.id }), 'steer')
      await native.idle()
      const first = start(0)
      await vi.advanceTimersByTimeAsync(80_000)
      const activity: SessionEvent = { type: 'tool/call', seq: SessionSeq(3), time: Date.now(),
        data: { turn: first.turn, step: 1, callId: ToolCallId('read'), name: 'orchestrator_read', arguments: '{}' } }
      first.emit(activity)
      first.history.push(activity)
      await vi.advanceTimersByTimeAsync(80_000)
      expect(scoped.lookup(review.id)?.state).toBe('active')
      first.emit(activity)
      first.emit({ ...activity, seq: SessionSeq(4), data: { ...activity.data, turn: first.turn - 1 } })
      first.emit({ type: 'assistant/attempt', seq: SessionSeq(5), time: Date.now(), data: { turn: first.turn, step: 1,
        stream: [{ type: 'chunk', time: Date.now(), chunk: { type: 'finish', reason: { kind: 'error',
          failure: { code: 'UNKNOWN', message: 'failed stream' } } } }] } })
      if (mode === 'late history') cancel.mockImplementationOnce(async () => {})
      await vi.advanceTimersByTimeAsync(10_000)
      expect(cancel).toHaveBeenCalledExactlyOnceWith(first.sessionId, false)
      expect(router.pending()).toEqual([])
      if (mode === 'late history') {
        expect(scoped.lookup(review.id)?.state).toBe('quarantined')
        expect(native.deliveries).toHaveLength(1)
        const { sessionId, history, turn } = first
        history.push({ type: 'turn/end', seq: SessionSeq(6), time: Date.now(), data: { turn,
          reason: { kind: 'error', error: { code: 'UNKNOWN', message: '这次请求已失效。' } } } })
        native.sessions.get(sessionId)!.status = 'running'
        native.emit({ kind: 'restored', sessionId, status: 'running', inboxEmpty: true, events: history })
        native.sessions.get(sessionId)!.status = 'idle'
        native.emit({ kind: 'status', sessionId, status: 'idle', cancelled: true })
        sessions.resumeRouter()
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(native.deliveries).toHaveLength(2)
      const second = start(1)
      if (mode === 'cancelled before delivery') {
        second.history.length = 0
        native.native.sessions.holds = async () => false
        native.native.sessions.recoverRouterDelivery = async () => 'cancelled'
        cancel.mockImplementationOnce(async () => {})
      }
      expect(second.sessionId).not.toBe(first.sessionId)
      const auth = mode.startsWith('auth')
      if (auth) {
        second.history.push({ type: 'turn/end', seq: SessionSeq(6), time: Date.now(), data: { turn: second.turn,
          reason: { kind: 'error', error: { code: 'UNKNOWN', status: 401, message: 'private response' } } } })
        cancel.mockImplementationOnce(async () => {})
      }
      if (mode === 'auth after disposal') {
        native.emit({ kind: 'disposed', sessionId: second.sessionId })
        await vi.advanceTimersByTimeAsync(0)
      } else {
        await vi.advanceTimersByTimeAsync(90_000)
        expect(cancel).toHaveBeenLastCalledWith(second.sessionId, false)
      }
      expect(scoped.lookup(review.id)).toMatchObject({ state: 'failed', attempt: 2, failure: auth ? 'AUTH' : 'TIMEOUT' })
      expect(observations).toEqual(['quarantined'])
      expect(pendingRouterRequests(store)).toEqual([])
      expect(router.pending()).toMatchObject([{ target: { kind: 'review', id: review.id },
        failure: { ...auth ? { code: 'AUTH' } : { cause: 'TIMEOUT' }, turn: mode === 'cancelled before delivery' ? 0 : second.turn,
          routerRequestSeq: scoped.lookup(review.id)!.routerRequestSeq } }])
      sessions.resumeRouter()
      expect(retryReview).not.toHaveBeenCalled()
      expect(native.deliveries).toHaveLength(2)
      expect(ticket().assignments[0]?.report).toEqual(assignment.report)
      expect(local).not.toHaveBeenCalled()
    } finally { await close(); vi.useRealTimers() }
  })

it('recovers the new review after an undelivered note without accepting it or repeating the handoff', async () => {
  const { engine, proxy, router, ticket, ticketId, assignment, review, local } = await stagedReview()
  const instructions = 'Also verify the published version.'
  const note = engine.note(ticketId, instructions).inputs.at(-1)!
  expect(note).toMatchObject({ kind: 'note', text: instructions })
  await proxy.tick()
  const current = latestAssignment(ticket())!.resultReviews!.at(-1)!
  expect(current.id).not.toBe(review.id)
  expect([...router.reviewRelays()]).toEqual([current.id])
  expect(ticket().undelivered).toContain(note.id)
  const fail = (id: string) => router.failed({ turn: 146, at: current.at, model: 'test/router', code: 'INTERRUPTED' }, key => key === id, undefined, true)
  expect(fail(review.id)).toBe(0)
  expect(fail(current.id)).toBe(1)
  expect(fail(current.id)).toBe(0)
  const held = ticket()
  expect(engine.requestStatus(ticketId)).toBe(false)
  expect(ticket()).toEqual(held)
  expect(router.eligible(router.pending()[0]!.target, 'test/replacement')).toBe(true)
  expect(() => engine.resolveResultReview(ticketId, assignment.id, current.id, { kind: 'accept', summary: 'Ignore note' })).toThrow('Unconsumed')
  await proxy.prepareReview(ticketId, assignment.id, current.id)
  const decision = { kind: 'continue' as const, summary: 'Note remains', instructions }
  engine.resolveResultReview(ticketId, assignment.id, current.id, decision)
  engine.resolveResultReview(ticketId, assignment.id, current.id, decision)
  expect(local).toHaveBeenCalledTimes(1)
  expect(ticket().undelivered).toContain(note.id)
  expect(ticket().ended).toBeUndefined()
})

it.each([false, true])('releases a failed local continuation after an authentication error (prior question: %s)', async priorQuestion => {
  const { engine, proxy, router, ticket, ticketId, assignment, review, local } = await stagedReview()
  await proxy.prepareReview(ticketId, assignment.id, review.id)
  engine.resolveResultReview(ticketId, assignment.id, review.id, {
    kind: 'continue', summary: 'Validation is outstanding.', instructions: 'Verify the supplied revision locally.',
  })
  const resumed = latestAssignment(ticket())!
  engine.assignmentStarted(ticketId, resumed.id)
  if (priorQuestion) engine.report(ticketId, { state: 'blocked', summary: 'Waiting for a choice.', question: 'Which file?' })
  engine.report(ticketId, { state: 'failed', summary: 'The local check failed.' }, 'executor')
  const current = latestAssignment(ticket())!, ref = reportReference(current)!, pending = engine.pendingReview(ticket())!
  const failure = { turn: 7, at: pending.at, code: 'AUTH', model: 'test/router' } as const
  expect(failureStatus(ticket(), ref)).toBe('held')
  expect(router.failed(failure, id => id === review.id)).toBe(0)
  expect(router.failed(failure, id => id === pending.id)).toBe(1)
  expect(router.failed(failure, id => id === pending.id)).toBe(0)
  const recorded = engine.pendingReview(ticket())!.modelFailure!
  expect(recorded).toMatchObject({ ...failure, reportRef: ref, attempt: 1 })
  expect(recorded.retryAt).toBeUndefined()
  expect(failureStatus(ticket(), ref)).toBe('current')
  expect(router.eligible(router.pending()[0]!.target, failure.model)).toBe(false)
  expect(router.eligible(router.pending()[0]!.target, 'test/replacement')).toBe(!priorQuestion)
  if (priorQuestion) expect(ticket().attention?.question).toBe('Which file?')
  expect(latestAssignment(ticket())!.report).toEqual(current.report)
  expect(local).toHaveBeenCalledTimes(1)
  // An unrelated review of the same summary cannot claim the local producer's identity.
  const other = engine.stageResultReview(ticketId, current.id, 'other-evidence', pending.summary, undefined,
    { state: 'failed', summary: pending.summary })
  expect(router.failed({ ...failure, turn: 8 }, id => id === other.id)).toBe(0)
  expect(engine.pendingReview(ticket())!.modelFailure).toBeUndefined()
})

it.each(['question', 'delivery', 'cleared'] as const)('checks the blocked review gate with %s', async blocker => {
  const { engine, router, ticketId, assignment, ticket } = await stagedReview()
  engine.report(ticketId, { state: 'blocked', summary: 'Need confirmation', question: 'Which file?' })
  if (blocker !== 'question') engine.report(ticketId, { state: 'blocked', summary: 'Confirmed', question: null })
  if (blocker === 'delivery') engine.deliveryFailed(ticketId, assignment.id, 'Delivery blocked')
  const review = engine.stageResultReview(ticketId, assignment.id, 'verified-result', 'Child finished')
  expect(latestAssignment(ticket())!.report?.state).toBe('blocked')
  if (blocker === 'cleared') expect([...router.reviewRelays()]).toEqual([review.id])
  const count = router.failed({ turn: 146, at: review.at, model: 'test/router', code: 'INTERRUPTED' }, id => id === review.id, undefined, true)
  expect(count).toBe(blocker === 'cleared' ? 1 : 0)
  if (blocker === 'cleared') expect(router.eligible(router.pending()[0]!.target, 'test/replacement')).toBe(true)
  else expect(router.pending()).toEqual([])
})

it.each(['stage', 'accept', 'continue'] as const)('fences %s after a newer report repeats the reviewed summary', async operation => {
  const { engine, ticketId, assignment, review, ticket, router, effects } = await stagedReview()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(Date.parse(review.at) + 1000)
    engine.report(ticketId, { state: 'progress', summary: 'New work' })
    engine.report(ticketId, { state: 'waiting', summary: review.summary })
    if (operation !== 'stage') {
      const decision = operation === 'accept' ? { kind: operation, summary: 'Verified' }
        : { kind: operation, summary: 'Need validation', instructions: 'Check the version' }
      expect(() => engine.resolveResultReview(ticketId, assignment.id, review.id, decision)).toThrow('superseded')
      expect(latestAssignment(ticket())!.resultReviews![0]!.decision).toBeUndefined()
    }
    const stage = () => engine.stageResultReview(ticketId, assignment.id, review.evidenceRef, review.summary)
    const next = stage()
    expect(next.id).not.toBe(review.id)
    expect(stage()).toEqual(next)
    expect(latestAssignment(ticket())!.resultReviews).toHaveLength(2)
    expect(effects.pending('relay', next.id)).toBe(true)
    expect([...router.reviewRelays()]).toEqual([next.id])
    engine.resolveResultReview(ticketId, assignment.id, next.id, { kind: 'accept', summary: 'Verified again' })
    expect(ticket().ended?.outcome).toBe('completed')
  } finally { vi.useRealTimers() }
})

it.each(['drained', 'next-step', 'next-turn', 'in flight', 'extra claim', 'canceled', 'unknown'] as const)(
  'reconciles a running inbox snapshot between turn start and claim (%s)', async remaining => {
    const { store, effects, router, directory, review } = await stagedReview()
    const native = controlledNative(), retryReview = vi.fn(), sessionId = 'router'
    const sessions = new Sessions({ context: new Context(), native: native.native.sessions, store, effects, masterDirectory: directory,
      prompts: new Prompts(store, () => 100_000, () => [], () => false), health: new HealthBoard().claim('models'), masterId: sessionId,
      lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [], router: () => router, retryReview })
    sessions.install()
    try {
      native.sessions.set(sessionId, { id: sessionId, status: 'running' })
      const time = Date.now() - 60_000
      const message = (id: string): SessionEvent<'agent/inbox/spliced'>['data']['inserted'][number] => ({
        id: sessions.promptedId(id), role: 'user', content: [{ type: 'text', text: id }], source: { kind: 'dsh-superagent', form: 'relay' },
      })
      const relay = message(review.id), other = message('other')
      const events: SessionEvent[] = [
        { type: 'agent/inbox/spliced', seq: SessionSeq(7236), time, data: { target: 'next-step', start: 0, inserted: [relay] } },
        { type: 'turn/start', seq: SessionSeq(7237), time, data: { turn: 146 } },
      ]
      const emit = (event: SessionEvent) => native.emit({ kind: 'event', sessionId, event })
      native.emit({ kind: 'restored', sessionId, status: 'running', inboxEmpty: remaining === 'unknown' ? undefined : false, events })
      sessions.resumeRouter()
      const pop: SessionEvent = { type: 'agent/inbox/spliced', seq: SessionSeq(7238), time,
        data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } }
      emit(pop); emit(pop)
      native.emit({ kind: 'claimed', sessionId, human: false })
      emit({ type: 'user/message', seq: SessionSeq(7239), time, surfaceOp: 'append', data: relay })
      if (remaining === 'extra claim') native.emit({ kind: 'claimed', sessionId, human: true })
      if (remaining === 'next-step' || remaining === 'next-turn' || remaining === 'in flight' || remaining === 'canceled') {
        emit({ type: 'agent/inbox/spliced', seq: SessionSeq(7240), time,
          data: { target: remaining === 'next-turn' ? 'next-turn' : 'next-step', start: 0, inserted: [other] } })
        if (remaining === 'in flight') emit({ ...pop, seq: SessionSeq(7241) })
        if (remaining === 'canceled') emit({ ...pop, seq: SessionSeq(7241), data: { ...pop.data, outcome: 'canceled' } })
      }
      emit({ type: 'turn/end', seq: SessionSeq(7281), time, data: { turn: 146, reason: { kind: 'completed' } } })
      expect(router.pending()[0]!.failure).toMatchObject({ turn: 146, attempt: 1 })
      sessions.resumeRouter()
      expect(retryReview).not.toHaveBeenCalled()
      native.sessions.get(sessionId)!.status = 'idle'
      native.emit({ kind: 'status', sessionId, status: 'idle', cancelled: false })
      sessions.resumeRouter()
      const drained = remaining === 'drained' || remaining === 'canceled'
      expect(retryReview).toHaveBeenCalledTimes(drained ? 1 : 0)
      if (drained) expect(retryReview).toHaveBeenCalledWith(router.pending()[0]!.target)
    } finally { sessions.dispose() }
  })

it.each(['completed', 'interrupted'] as const)('bounds %s omissions on the consumed review only and retains exhaustion across restart', async kind => {
  const directory = mkdtempSync(join(tmpdir(), 'review-omission-')), file = join(directory, 'core.sqlite')
  const item = { directory, store: new Store(file) }; opened.push(item)
  let held = false
  const h = owner(item.store, () => !held), router = h.engine.router
  const input = (id: string): Trigger => ({ id, source: 'jarvis', threads: [{ source: 'jarvis', id }],
    actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Verify the result.', meta: {} })
  const create = (id: string) => {
    const trigger = input(id)
    h.engine.receive(trigger); h.proxy.select(id, 'child')
    return h.engine.decide(id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!
  }
  const ticketId = create('reviewed'), other = create('untouched')
  await h.proxy.tick()
  const current = () => latestAssignment(item.store.tickets.get(ticketId)!)!
  const review = current().resultReviews!.at(-1)!, report = current().report
  const untouched = item.store.tickets.get(other)!
  h.engine.receive(input('candidate')); h.engine.evaluateDue()
  const evalId = h.engine.candidate('candidate')!.evalId
  h.engine.candidateDelivered(evalId)
  const candidate = h.engine.candidate('candidate')
  const model = 'test/actual', selectedModel = 'test/alias'
  const fail = (turn: number, request: string, at: string) => router.failed({ turn, at, model, selectedModel, code: 'INTERRUPTED' },
    id => id === request || id === 'candidate:' + evalId, undefined, kind === 'completed')
  let at = new Date(Date.now() - 600000).toISOString(), relay = review.id
  held = true
  expect(fail(145, relay, at)).toBe(0)
  held = false
  expect(fail(145, 'unconsumed', at)).toBe(0)
  for (const [i, delay] of [30_000, 120_000, 0].entries()) {
    const turn = 146 + i
    expect(fail(turn, relay, at)).toBe(1)
    expect(fail(turn, relay, at)).toBe(0)
    expect(fail(turn + 1, review.id, at)).toBe(0)
    expect(router.pending()).toHaveLength(1)
    const { target, failure } = router.pending()[0]!
    expect(target).toMatchObject({ id: review.id, kind: 'review', ticketId, turn })
    expect(failure).toMatchObject({ attempt: i + 1, model, selectedModel, at })
    expect(current().report).toEqual(report)
    expect(current().resultReviews![0]!.decision).toBeUndefined()
    expect(item.store.tickets.get(other)).toEqual(untouched)
    expect(h.engine.candidate('candidate')).toEqual(candidate)
    if (!delay) break
    at = new Date(Date.parse(at) + delay).toISOString()
    expect(failure.retryAt).toBe(at)
    expect(router.eligible(target, selectedModel)).toBe(true)
    router.sent(target)
    expect(router.eligible(target, selectedModel)).toBe(false)
    relay = retryRelay(review.id, turn)
  }
  item.store.close(); item.store = new Store(file)
  const restarted = owner(item.store), recovered = restarted.engine.router
  const { target, failure } = recovered.pending()[0]!
  expect(failure.retryAt).toBeUndefined()
  expect(failure.retrySentAt).toBeUndefined()
  expect(recovered.eligible(target, model)).toBe(false)
  expect(recovered.eligible(target, selectedModel)).toBe(false)
  expect(recovered.eligible(target, 'test/replacement')).toBe(true)
  expect(item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
  expect(restarted.send).not.toHaveBeenCalled()
})

it.each(['INTERRUPTED', 'RATE_LIMIT', 'QUOTA', 'PROVIDER', 'AUTH', 'MALFORMED_RESPONSE'] as const)(
  'refuses %s on a newer waiting report with the original summary, including a stale persisted retry', async code => {
    const directory = mkdtempSync(join(tmpdir(), 'review-report-time-')), store = new Store(join(directory, 'core.sqlite'))
    opened.push({ directory, store })
    const h = owner(store), router = h.engine.router
    const trigger: Trigger = { id: 'review', source: 'jarvis', threads: [{ source: 'jarvis', id: 'review' }],
      actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Verify result.', meta: {} }
    h.engine.receive(trigger); h.proxy.select(trigger.id, 'child')
    const ticketId = h.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!
    await h.proxy.tick()
    const original = latestAssignment(store.tickets.get(ticketId)!)!, review = original.resultReviews!.at(-1)!
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.parse(review.at) + 1000)
      h.engine.report(ticketId, { state: 'progress', summary: 'New executor activity' })
      h.engine.report(ticketId, { state: 'waiting', summary: review.summary })
    } finally { vi.useRealTimers() }
    const saved = store.tickets.get(ticketId)!, assignment = latestAssignment(saved)!
    expect(assignment.report!.at > review.at).toBe(true)
    expect(assignment.report!.summary).toBe(review.summary)
    const failure = { turn: 146, at: review.at, code, model: 'test/router' }
    expect(router.failed(failure, id => id === review.id)).toBe(0)
    expect(store.tickets.get(ticketId)).toEqual(saved)
    // Recreate the older release's erroneous binding: even a matching hash cannot authorize this report.
    assignment.resultReviews!.at(-1)!.modelFailure = { ...failure, attempt: 1, reportRef: reportReference(assignment) }
    store.tickets.save(saved)
    expect(router.eligible({ kind: 'review', ticketId, assignmentId: assignment.id, id: review.id, turn: 146 }, 'test/other')).toBe(false)
    expect(router.pending()).toEqual([])
    expect([...router.reviewRelays()]).toEqual([])
    // This producer was already complete at the initial query, so even one submission would duplicate work.
    expect(h.send.mock.calls.map(([request]) => request.operation)).toEqual(['query'])
  })

it('recovers the pending relay and one immutable continuation from the original Store', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'result-review-recovery-')), file = join(directory, 'core.sqlite')
  const openedOwner = { directory, store: new Store(file) }; opened.push(openedOwner)
  const first = owner(openedOwner.store)
  const trigger: Trigger = { id: 'human-request', source: 'jarvis', threads: [{ source: 'jarvis', id: 'request' }], actor: { source: 'jarvis', id: 'human' },
    human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Repair and validate the exact revision.', meta: {} }
  first.engine.receive(trigger); first.proxy.select(trigger.id, 'child')
  const ticketId = first.engine.decide(trigger.id, { kind: 'accept', title: 'Repair and validation', scope: trigger.text, reason: 'explicit' }).ticketId!
  await first.proxy.tick()
  const saved = openedOwner.store.tickets.get(ticketId)!, assignment = latestAssignment(saved)!, review = assignment.resultReviews![0]!
  expect(saved.ended).toBeUndefined()
  expect(first.effects.pending('relay', review.id)).toBe(true)
  const originalBinding = structuredClone(first.proxy.list()[0]!.request)
  // No stop/close command is sent: reopen the durable owner state as after a process loss.
  openedOwner.store.close(); openedOwner.store = new Store(file)
  const recovered = owner(openedOwner.store), delivered: string[] = []
  recovered.effects.handle('relay', async (payload, requestId) => { delivered.push(requestId); expect(JSON.parse(payload.text).review).toEqual(review) })
  recovered.effects.start(); await recovered.effects.idle()
  await recovered.proxy.tick(); await recovered.effects.idle()
  expect(delivered).toEqual([review.id])
  expect(recovered.send.mock.calls.every(([request]) => request.operation === 'query')).toBe(true)
  expect(recovered.proxy.list()[0]!.request).toEqual(originalBinding)
  const decision = { kind: 'continue' as const, summary: 'The exact revision needs validation.', instructions: 'Validate revision abc without repeating the repair.' }
  const current = () => openedOwner.store.tickets.get(ticketId)!
  await recovered.proxy.prepareReview(ticketId, assignment.id, review.id)
  recovered.engine.resolveResultReview(ticketId, assignment.id, review.id, decision)
  recovered.engine.resolveResultReview(ticketId, assignment.id, review.id, decision)
  expect(recovered.local).toHaveBeenCalledTimes(1)
  expect(current().assignments).toHaveLength(2)
  expect(current().mandate).toEqual(saved.mandate)
  expect(current().ended).toBeUndefined()
  openedOwner.store.close(); openedOwner.store = new Store(file)
  const afterCommit = owner(openedOwner.store)
  afterCommit.engine.resolveResultReview(ticketId, assignment.id, review.id, decision)
  expect(afterCommit.local).not.toHaveBeenCalled()
  expect(current().assignments).toHaveLength(2)
  expect(latestAssignment(current())?.continuation?.instructions).toBe(decision.instructions)
})

it('keeps a followed-thread close from bypassing a pending goal review', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'result-review-follow-')), store = new Store(join(directory, 'core.sqlite')); opened.push({ directory, store })
  const h = owner(store), trigger: Trigger = { id: 'request', source: 'jarvis', threads: [{ source: 'jarvis', id: 'request' }],
    actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Repair and validate.', meta: {} }
  h.engine.receive(trigger); h.proxy.select(trigger.id, 'child')
  const ticketId = h.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!
  const pull = { source: 'github', id: 'pull-7' }
  h.engine.bindThread(ticketId, pull, true)
  await h.proxy.tick()
  const review = latestAssignment(store.tickets.get(ticketId)!)!.resultReviews![0]!
  h.engine.threadClosed(pull, 'merged', new Date().toISOString())
  expect(store.tickets.get(ticketId)!.ended).toBeUndefined()
  expect(() => h.engine.resolveResultReview(ticketId, latestAssignment(store.tickets.get(ticketId)!)!.id, review.id,
    { kind: 'accept', summary: 'Stale pre-merge judgement' })).toThrow('stale')
  await h.proxy.tick()
  const current = store.tickets.get(ticketId)!, assignment = latestAssignment(current)!
  h.engine.resolveResultReview(ticketId, assignment.id, assignment.resultReviews!.at(-1)!.id,
    { kind: 'accept', summary: 'The exact merged revision satisfies both repair and validation.' })
  expect(store.tickets.get(ticketId)!.ended?.outcome).toBe('merged')
})

it('reopens a completed result after a lost connection with a fresh report and relay while rejecting the pre-failure review', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'result-review-reconnect-')), file = join(directory, 'core.sqlite'), item = { directory, store: new Store(file) }
  opened.push(item)
  const first = owner(item.store), trigger: Trigger = { id: 'original', source: 'jarvis', threads: [{ source: 'jarvis', id: 'original' }],
    actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Verify the completed original goal.', meta: {} }
  first.engine.receive(trigger); first.proxy.select(trigger.id, 'child')
  const ticketId = first.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!
  await first.proxy.tick()
  const assignment = latestAssignment(item.store.tickets.get(ticketId)!)!, prior = assignment.resultReviews!.at(-1)!
  first.loseSubmitReceipt()
  first.send.mockRejectedValueOnce(new Error('Completed child disconnected before acceptance'))
  await first.proxy.tick()
  expect(first.proxy.list()[0]!.error).toContain('disconnected before acceptance')
  const afterBackoff = Date.now() + 1001, now = vi.spyOn(Date, 'now').mockReturnValue(afterBackoff)
  try {
    item.store.close(); item.store = new Store(file)
    const recovered = owner(item.store)
    await recovered.proxy.tick(); await recovered.proxy.tick()
    const current = latestAssignment(item.store.tickets.get(ticketId)!)!.resultReviews!.at(-1)!
    expect(current.evidenceRef).toBe(prior.evidenceRef)
    expect(current.id).not.toBe(prior.id)
    expect(latestAssignment(item.store.tickets.get(ticketId)!)!.report?.summary).toBe(current.summary)
    expect(recovered.effects.pending('relay', current.id)).toBe(true)
    expect(recovered.send.mock.calls.every(([request]) => request.operation === 'query')).toBe(true)
    expect(() => recovered.engine.resolveResultReview(ticketId, assignment.id, prior.id, { kind: 'accept', summary: 'Old judgement' })).toThrow('stale')
    recovered.engine.resolveResultReview(ticketId, assignment.id, current.id, { kind: 'accept', summary: 'Original goal verified from the recovered evidence.' })
    expect(item.store.tickets.get(ticketId)!.ended?.outcome).toBe('completed')
    expect(item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
  } finally { now.mockRestore() }
})

it('keeps an accepted review and ready report unchanged while its followed thread remains open', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'result-review-follow-accepted-')), store = new Store(join(directory, 'core.sqlite')); opened.push({ directory, store })
  const h = owner(store), trigger: Trigger = { id: 'accepted', source: 'jarvis', threads: [{ source: 'jarvis', id: 'accepted' }],
    actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Verify the original result and follow the exact pull request.', meta: {} }
  h.engine.receive(trigger); h.proxy.select(trigger.id, 'child')
  const ticketId = h.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!, pull = { source: 'github', id: 'pull-accepted' }
  h.engine.bindThread(ticketId, pull, true); await h.proxy.tick()
  const assignment = latestAssignment(store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!, summary = 'The completed evidence satisfies the original goal; waiting for the followed merge.'
  h.engine.resolveResultReview(ticketId, assignment.id, review.id, { kind: 'accept', summary })
  expect(h.engine.router.failed({ turn: 146, at: new Date().toISOString(), model: 'test/model', code: 'INTERRUPTED' },
    id => id === review.id, undefined, true)).toBe(0)
  expect([...h.engine.router.reviewRelays()]).toEqual([])
  expect(store.tickets.get(ticketId)!.ended).toBeUndefined()
  await h.proxy.tick(); await h.proxy.tick()
  const unchanged = latestAssignment(store.tickets.get(ticketId)!)!
  expect(unchanged.resultReviews).toHaveLength(1)
  expect(unchanged.resultReviews![0]!.decision).toMatchObject({ kind: 'accept', summary })
  expect(unchanged.report).toMatchObject({ state: 'ready', summary })
  h.engine.threadClosed(pull, 'merged', new Date().toISOString())
  expect(store.tickets.get(ticketId)!.ended?.outcome).toBe('merged')
})

// Exact pre-fix persisted projection: a successful poll could clear the transport error while leaving this report behind.
const transportFailure = 'Child connection or command outcome is unavailable. The fixed task will be queried again; no replacement task was created.'
async function acceptedFollow() {
  const directory = mkdtempSync(join(tmpdir(), 'result-review-accepted-recovery-')), file = join(directory, 'core.sqlite')
  const item = { directory, store: new Store(file) }; opened.push(item)
  const first = owner(item.store), trigger: Trigger = { id: 'accepted-recovery', source: 'jarvis', threads: [{ source: 'jarvis', id: 'accepted-recovery' }],
    actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Verify the exact result and follow its pull request.', meta: {} }
  first.engine.receive(trigger); first.proxy.select(trigger.id, 'child')
  const ticketId = first.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!
  const pull = { source: 'github', id: 'pull-accepted-recovery' }
  first.engine.bindThread(ticketId, pull, true); await first.proxy.tick()
  const assignment = latestAssignment(item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  const summary = 'The original result is verified; waiting for its pull request to merge.'
  first.engine.resolveResultReview(ticketId, assignment.id, review.id, { kind: 'accept', summary })
  const current = () => item.store.tickets.get(ticketId)!
  expect(latestAssignment(current())!.report).toMatchObject({ state: 'ready', summary })
  return { item, file, first, trigger, ticketId, pull, assignment, review, summary, current }
}

it.each([false, true])('restores an accepted result after reconnect without another judgement or retry (restart: %s)', async restart => {
  const h = await acceptedFollow()
  h.first.send.mockRejectedValueOnce(new Error('Accepted child temporarily disconnected'))
  await h.first.proxy.tick()
  expect(latestAssignment(h.current())!.report).toMatchObject({ state: 'ready', summary: h.summary })
  expect(h.first.proxy.list()[0]!.error).toContain('temporarily disconnected')
  expect(canRetry(h.current())).toBe(false)
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
  try {
    if (restart) { h.item.store.close(); h.item.store = new Store(h.file) }
    const recovered = restart ? owner(h.item.store) : h.first
    await recovered.proxy.tick(); await recovered.proxy.tick()
    const assignment = latestAssignment(h.current())!
    expect(assignment.resultReviews).toHaveLength(1)
    expect(assignment.resultReviews![0]!.decision).toEqual({ kind: 'accept', summary: h.summary, at: expect.any(String) })
    expect(assignment.report).toMatchObject({ state: 'ready', summary: h.summary })
    expect(canRetry(h.current())).toBe(false)
    expect(() => recovered.engine.retryTicket(h.ticketId)).toThrow()
    expect(recovered.proxy.list()[0]!.error).toBeUndefined()
    expect(recovered.send.mock.calls.every(([request]) => request.operation === 'query')).toBe(true)
    recovered.engine.threadClosed(h.pull, 'merged', new Date().toISOString())
    expect(h.current().ended?.outcome).toBe('merged')
    expect(h.current().assignments).toHaveLength(1)
  } finally { now.mockRestore() }
})

it('repairs an old accepted transport report after restart even when the saved error is clear and its hash is current', async () => {
  const h = await acceptedFollow(), hash = h.first.proxy.list()[0]!.reportHash
  h.first.engine.report(h.ticketId, { state: 'blocked', summary: transportFailure })
  expect(h.first.proxy.list()[0]!).toMatchObject({ reportHash: hash })
  expect(h.first.proxy.list()[0]!.error).toBeUndefined()
  h.item.store.close(); h.item.store = new Store(h.file)
  const recovered = owner(h.item.store)
  await recovered.proxy.tick(); await recovered.proxy.tick()
  expect(latestAssignment(h.current())!.report).toMatchObject({ state: 'ready', summary: h.summary })
  expect(latestAssignment(h.current())!.resultReviews).toHaveLength(1)
  expect(canRetry(h.current())).toBe(false)
  recovered.engine.threadClosed(h.pull, 'merged', new Date().toISOString())
  expect(h.current().ended?.outcome).toBe('merged')
})

it('still completes an accepted result when its pull request merges during an outage', async () => {
  const h = await acceptedFollow()
  h.first.send.mockRejectedValueOnce(new Error('The accepted producer is offline'))
  await h.first.proxy.tick()
  h.first.engine.threadClosed(h.pull, 'merged', new Date().toISOString())
  expect(h.current().ended?.outcome).toBe('merged')
  expect(h.current().assignments).toHaveLength(1)
})

it.each(['blocked', 'failed'] as const)('retains a real %s across a failed query and permits its ordinary retry after cleanup', async state => {
  const h = await acceptedFollow(), original = await h.first.send.mock.results[0]!.value, mandate = h.current().mandate
  const report = { state, summary: 'A real task failure requires a new execution.' }
  h.first.engine.report(h.ticketId, report)
  h.first.send.mockRejectedValueOnce(new Error('A subsequent transport failure'))
  await h.first.proxy.tick()
  expect(latestAssignment(h.current())!.report).toMatchObject(report)
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
  try {
    h.first.send.mockImplementation(async () => ({ ...original, executionStopped: true }))
    await h.first.proxy.tick()
    expect(latestAssignment(h.current())!.report).toMatchObject(report)
    expect(canRetry(h.current())).toBe(true)
    h.first.engine.retryTicket(h.ticketId)
    expect(h.current().assignments).toHaveLength(2)
    expect(latestAssignment(h.current())!.id).not.toBe(h.assignment.id)
    expect(h.current().mandate).toEqual(mandate)
  } finally { now.mockRestore() }
})

it('retains a real child blockage even when its summary equals the legacy transport projection', async () => {
  const h = await acceptedFollow(), original = await h.first.send.mock.results[0]!.value
  h.first.send.mockImplementation(async () => ({ ...original, status: 'blocked', summary: transportFailure }))
  await h.first.proxy.tick()
  const assignment = latestAssignment(h.current())!
  expect(assignment.report?.state).toBe('blocked')
  expect(assignment.resultReviews!.at(-1)!.decision).toBeUndefined()
  expect(canRetry(h.current())).toBe(true)
})

it('keeps a legitimate new input while invalidating the old acceptance during transport recovery', async () => {
  const h = await acceptedFollow()
  h.first.engine.report(h.ticketId, { state: 'blocked', summary: transportFailure })
  const input: Trigger = { ...h.trigger, id: 'follow-up', threads: [{ source: 'jarvis', id: 'follow-up' }], text: 'Also verify the newly supplied file.' }
  h.first.engine.receive(input); h.first.engine.attach(h.ticketId, input.id)
  const undelivered = [...h.current().undelivered]
  expect(undelivered.length).toBeGreaterThan(0)
  await h.first.proxy.tick()
  let assignment = latestAssignment(h.current())!, review = assignment.resultReviews!.at(-1)!
  expect(review.id).not.toBe(h.review.id)
  expect(review.decision).toBeUndefined()
  expect(assignment.report?.state).not.toBe('ready')
  expect(h.current().undelivered).toEqual(undelivered)
  expect(() => h.first.engine.resolveResultReview(h.ticketId, assignment.id, review.id, { kind: 'accept', summary: 'Ignore the new input' })).toThrow('Unconsumed')
  h.first.engine.inputsDelivered(h.ticketId, assignment.id, undelivered); h.first.engine.inputsRead(h.ticketId, undelivered)
  await h.first.proxy.tick()
  assignment = latestAssignment(h.current())!; review = assignment.resultReviews!.at(-1)!
  expect(review.decision).toBeUndefined()
  expect(assignment.report).toMatchObject({ state: 'waiting', summary: review.summary })
  h.first.engine.resolveResultReview(h.ticketId, assignment.id, review.id, { kind: 'accept', summary: 'Verified the original result and the new file.' })
  h.first.engine.threadClosed(h.pull, 'merged', new Date().toISOString())
  expect(h.current().ended?.outcome).toBe('merged')
})

it('requires a fresh judgement for new evidence and for a historical result returning after that evidence', async () => {
  const h = await acceptedFollow(), original = await h.first.send.mock.results[0]!.value
  h.first.engine.report(h.ticketId, { state: 'blocked', summary: transportFailure })
  h.first.send.mockImplementation(async request => ({ ...original, delegationId: request.delegationId, summary: 'Different producer result B; check the new revision.' }))
  await h.first.proxy.tick()
  const changed = latestAssignment(h.current())!, review = changed.resultReviews!.at(-1)!
  expect(review.evidenceRef).not.toBe(h.review.evidenceRef)
  expect(review.decision).toBeUndefined()
  expect(changed.report).toMatchObject({ state: 'waiting', summary: review.summary })
  h.first.loseSubmitReceipt()
  h.first.send.mockImplementation(async () => original)
  await h.first.proxy.tick()
  const returned = latestAssignment(h.current())!, returnedReview = returned.resultReviews!.at(-1)!
  expect(returnedReview.evidenceRef).toBe(h.review.evidenceRef)
  expect(returnedReview.id).not.toBe(h.review.id)
  expect(returnedReview.decision).toBeUndefined()
  expect(returned.report?.state).toBe('waiting')
  expect(h.current().ended).toBeUndefined()
})

it.each(['blocked', 'failed', 'question', 'delivery'] as const)('does not erase a genuine %s while a recovered query is in flight', async blocker => {
  const h = await acceptedFollow(), original = await h.first.send.mock.results[0]!.value
  h.first.engine.report(h.ticketId, { state: 'blocked', summary: transportFailure })
  const reply = Promise.withResolvers<DelegationSnapshot>()
  h.first.send.mockImplementationOnce(() => reply.promise)
  const polling = h.first.proxy.tick()
  if (blocker === 'delivery') h.first.engine.deliveryFailed(h.ticketId, h.assignment.id, 'A newer task input could not be delivered.')
  else h.first.engine.report(h.ticketId, { state: blocker === 'failed' ? 'failed' : 'blocked', summary: 'A real blocker arrived after the outage.',
    ...(blocker === 'question' ? { question: 'Which exact revision should be used?' } : {}) })
  const before = h.current()
  reply.resolve(original); await polling
  expect(latestAssignment(h.current())!.report).toEqual(latestAssignment(before)!.report)
  expect(h.current().delivery).toEqual(before.delivery)
  expect(h.current().attention).toEqual(before.attention)
  expect(canRetry(h.current())).toBe(true)
  expect(h.current().ended).toBeUndefined()
})

it('does not wedge a failed local resume review on non-AUTH Router failure with an answered or unanswered prior question', () => {
  const directory = mkdtempSync(join(tmpdir(), 'result-review-failed-question-')), store = new Store(join(directory, 'core.sqlite'))
  opened.push({ directory, store })
  const h = owner(store)
  const makeLocalFailed = (id: string, answered: boolean) => {
    const now = new Date().toISOString()
    const trigger: Trigger = { id, source: 'jarvis', threads: [{ source: 'jarvis', id }],
      actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: now, text: 'Run local recovery.', meta: {} }
    h.engine.receive(trigger)
    const ticketId = h.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit' }).ticketId!
    h.engine.report(ticketId, { state: 'blocked', summary: 'Need clarification before continuing.', question: 'Confirm scope?' })
    const saved = store.tickets.get(ticketId)!
    if (answered) saved.attention!.answeredBy = { commandId: 'cmd-' + id, triggerId: 'reply-' + id, at: now }
    saved.assignments.push({
      id: 'cont-' + id, state: 'running', createdAt: now, startedAt: now,
      executionTarget: 'local', continuation: { reviewId: 'prev-' + id, instructions: 'Continue local check.' },
    })
    store.tickets.save(saved)
    h.engine.report(ticketId, { state: 'failed', summary: 'Local resume failed with non-recoverable error.' })
    const appended = latestAssignment(store.tickets.get(ticketId)!)!
    return { ticketId, reviewId: appended.resultReviews!.at(-1)!.id, reportRef: reportReference(appended)! }
  }

  // Case A: answered prior question + RATE_LIMIT -> records retryable modelFailure (does not wedge silently with undefined modelFailure)
  const answered = makeLocalFailed('answered-case', true)
  expect(h.engine.router.failed({ turn: 10, at: new Date().toISOString(), model: 'test/model', code: 'RATE_LIMIT' },
    id => id === answered.reviewId)).toBe(1)
  const answeredTicket = store.tickets.get(answered.ticketId)!
  expect(latestAssignment(answeredTicket)!.resultReviews![0]!.modelFailure).toMatchObject({ code: 'RATE_LIMIT', attempt: 1 })
  expect(latestAssignment(answeredTicket)!.resultReviews![0]!.modelFailure?.retryAt).toBeTruthy()
  expect(h.engine.router.pending().some(item => item.target.kind === 'review' && item.target.id === answered.reviewId)).toBe(true)

  // Case B: unanswered prior question + RATE_LIMIT -> records terminal modelFailure (retryAt undefined) and releases failureStatus to 'current'
  const unanswered = makeLocalFailed('unanswered-case', false)
  expect(failureStatus(store.tickets.get(unanswered.ticketId)!, unanswered.reportRef)).toBe('held')
  expect(h.engine.router.failed({ turn: 11, at: new Date().toISOString(), model: 'test/model', code: 'RATE_LIMIT' },
    id => id === unanswered.reviewId)).toBe(1)
  const unansweredTicket = store.tickets.get(unanswered.ticketId)!
  const mf = latestAssignment(unansweredTicket)!.resultReviews![0]!.modelFailure
  expect(mf).toMatchObject({ code: 'RATE_LIMIT', attempt: 1 })
  expect(mf?.retryAt).toBeUndefined()
  expect(failureStatus(unansweredTicket, unanswered.reportRef)).toBe('current')
})
