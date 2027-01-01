import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Engine, key } from '../src/core/index.ts'
import { retryRelay } from '../src/core/router-recovery.ts'
import { messageId } from '../src/app/delivery.ts'
import { Store } from '../src/app/store.ts'
import { DecisionLedger, pendingRouterRequests, ScopedRouter, type RouterDecision, type ScopedRouterRequest } from '../src/app/scoped-router.ts'
import { runScopedRouterTurn, RouterTurn, type RouterTurnHost } from '../src/app/router-turn.ts'
import { CapabilityDrain } from '../src/process-runtime/capability-drain.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import { controlledNative, routeOriginal } from './fixtures/native-ports.ts'
import type { Runtime } from '../src/app/runtime.ts'
import type { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'

const { SharedTaskStore } = await import(new URL('../jarvis/workspace-hub/shared-task-store.mjs', import.meta.url).href)
const { ExternalOperationLedger } = await import(new URL('../jarvis/workspace-hub/repo-registry.mjs', import.meta.url).href)
const { assertWorkspaceDrained, pendingExternalOperations, CapabilityApplications } =
  await import(new URL('../jarvis/process-runtime/capability-applications.mjs', import.meta.url).href)

const input = { workRef: 'JW-1', requestId: 'review', text: '完整的复核要求', ticketId: 't', assignmentId: 'a', task: { text: '检查日志' } }
const accepted: RouterDecision = { id: 'judge', kind: 'review', outcome: 'accepted', summary: '已逐条核对' }
const refusal: RouterDecision = { id: 'reject', kind: 'review', outcome: 'rejected', summary: '缺少复现证据' }
let directory: string, path: string, store: Store, router: ScopedRouter
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'v2-router-'))
  path = join(directory, 'core.sqlite')
  store = new Store(path)
  router = new ScopedRouter(store, 'dev')
})
afterEach(() => {
  vi.useRealTimers()
  store.close()
  rmSync(directory, { recursive: true, force: true })
})
function restart() {
  store.close()
  store = new Store(path)
  router = new ScopedRouter(store, 'dev')
}
function begin(work = input) {
  const attempt = router.begin(work)
  if (attempt.state !== 'run') throw new Error('Expected new request')
  return attempt.request
}
function host(run: RouterTurnHost['run']): RouterTurnHost {
  return { authorize: vi.fn(), decision: () => undefined, run,
    native: { inspect: vi.fn(async () => []), holds: vi.fn(async () => false), current: () => undefined } }
}
function events(id: string, code: string, turn = 1): SessionEvent[] {
  const time = Date.now()
  return [
    { type: 'turn/start', seq: SessionSeq(1), time, data: { turn } },
    { type: 'user/message', seq: SessionSeq(2), time, surfaceOp: 'append',
      data: { id: messageId(id), role: 'user', source: { kind: 'dsh-superagent', form: 'relay' }, content: [{ type: 'text', text: 'request' }] } },
    { type: 'turn/end', seq: SessionSeq(3), time, data: { turn, reason: { kind: 'error', error: { code, message: 'private body' } } } },
  ]
}

it('isolates work, keeps vetoes in valid 8 KiB JSON, and preserves full immutable decisions on restart', () => {
  const ledger = router.decisionLedger
  ledger.append(input.workRef, refusal)
  ledger.append(input.workRef, { ...refusal, ticketId: undefined })
  expect(() => ledger.append(input.workRef, { ...refusal, summary: '另一种说法' })).toThrow('不能更改')
  for (let i = 0; i < 45; i++) ledger.append(input.workRef, { ...accepted, id: String(i), summary: '多字节😀"\n\0'.repeat(120),
    kind: i % 2 ? 'material_fallback' : 'dispatch' })
  new DecisionLedger(store, 'qa').append(input.workRef, { ...accepted, summary: '其他部门的记录' })
  restart()
  const first = begin(), second = begin({ ...input, workRef: 'JW-2', requestId: 'other' })
  expect(first.sessionKey).toBe('router/dev/JW-1/e1')
  expect(second.sessionKey).toBe('router/dev/JW-2/e1')
  expect(second.routerRequestSeq).toBeGreaterThan(first.routerRequestSeq)
  expect(Buffer.byteLength(first.workStateBrief)).toBeLessThanOrEqual(8192)
  const brief = JSON.parse(first.workStateBrief)
  expect(brief.total).toBe(46)
  expect(brief.decisions[0]).toMatchObject({ ordinal: 1, outcome: 'rejected', summary: refusal.summary })
  expect(brief.decisions.length).toBeLessThan(46)
  expect(brief.decisions[1].ordinal).toBe(46)
  expect(first.workStateBrief).not.toContain('其他部门的记录')
  expect(second.workStateBrief).not.toContain(refusal.summary)
  expect(router.decisionLedger.forWork(input.workRef)).toHaveLength(46)
  expect(router.decisionLedger.forWork(input.workRef).at(-1)?.summary).toBe('多字节😀"\n\0'.repeat(120))
  expect(pendingRouterRequests(store)).toHaveLength(2)
  expect(() => begin({ ...input, requestId: 'blocked' })).toThrow('未确认')
  expect(() => router.begin({ ...input, text: '替换内容' })).toThrow('已改变')
})

function gatewayCandidate() {
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const native = controlledNative()
  const inspect = vi.spyOn(native.native.sessions, 'inspect')
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '分派组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' },
    workerTools: ['read'], maxWorkers: 1 }, {
    run: async () => { throw new Error('A gateway submission should not require a chat turn') },
    cancel: async () => ({}),
  }, { native: native.native })
  const submit = async () => {
    const text = '只读检查本次提交的改动清单。'
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'conversation', userMessageId: 'request', source: 'user', text, at: new Date().toISOString() } })
    return vi.waitFor(() => {
      const candidate = native.deliveries.find(item => item.text.startsWith('{') && JSON.parse(item.text).kind === 'candidate')
      if (!candidate) throw new Error('Waiting for the original router card')
      return candidate
    }, { timeout: 5000 })
  }
  return { runtime, native, inspect, submit }
}

it('keeps a real orchestrator_read alive, cancels only the expired native session and dispatches once', async () => {
  const { runtime, native, inspect, submit } = gatewayCandidate()
  const cancel = vi.spyOn(native.native.executor, 'cancel')
  try {
    await runtime.ready
    // Advance only the watchdog. Evaluation deadlines still use the independent policy clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = await submit(), app = runtime['original'].runtime
    const resource = 'trigger/' + JSON.parse(first.text).trigger_id
    const history = events(first.requestId, 'UNKNOWN')
    history[2] = { type: 'turn/end', seq: SessionSeq(3), time: Date.now(), data: { turn: 1,
      reason: { kind: 'error', error: { code: 'UNKNOWN', message: '这次请求已失效。' } } } }
    inspect.mockResolvedValueOnce(history)
    await vi.advanceTimersByTimeAsync(70_000)
    await first.tool('orchestrator_read', { resource })
    await vi.advanceTimersByTimeAsync(89_999)
    expect(cancel).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(first.sessionId, false)
    expect(inspect).toHaveBeenCalledWith(first.sessionId)
    await expect(first.tool('orchestrator_read', { resource })).rejects.toThrow()
    const second = await vi.waitFor(() => {
      const next = native.deliveries.find(turn => turn.sessionId === first.sessionId.replace(/e1$/, 'e2'))
      if (!next) throw new Error('Waiting for the authorized retry ' + JSON.stringify(pendingRouterRequests(app.store)))
      return next
    })
    await routeOriginal(second)
    expect(app.store.tickets.list()).toHaveLength(1)
    expect(app.engine.router.pending()).toEqual([])
    expect(pendingRouterRequests(app.store)).toEqual([])
    expect(native.errors).toEqual([])
  } finally { vi.useRealTimers(); await runtime.close() }
}, 15_000)

it('records exactly one dispatch when MasterAssessor releases the evaluation inside the scoped Sessions command', async () => {
  const { runtime, native, submit } = gatewayCandidate()
  try {
    await runtime.ready
    const app = runtime['original'].runtime
    const release = vi.spyOn(app.assessor, 'release')
    const turn = await submit()
    const [request] = pendingRouterRequests(app.store)
    expect(request).toMatchObject({ sessionId: turn.sessionId, instanceId: 'root' })
    const ledger = new DecisionLedger(app.store, 'root')
    expect(ledger.forWork(request!.workRef)).toEqual([])
    await routeOriginal(turn)
    const [ticket] = app.store.tickets.list()
    const decision = app.store.decisions.get(ticket!.decisionId)!
    expect(release).toHaveBeenCalledExactlyOnceWith(decision.evalId)
    const history = ledger.forWork(request!.workRef)
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ id: decision.id, ordinal: 1, kind: 'dispatch', outcome: 'accepted', stage: 'execution',
      ticketId: ticket!.id, assignmentId: ticket!.assignments[0]!.id, routerRequestSeq: request!.routerRequestSeq })
    app.assessor.release(decision.evalId)
    expect(ledger.forWork(request!.workRef)).toEqual(history)
    expect(new ScopedRouter(app.store, 'root').lookup(request!.requestId)?.decision).toEqual(history[0])
    expect(pendingRouterRequests(app.store)).toEqual([])
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
}, 15_000)

async function chatBatch({ runtime, native }: ReturnType<typeof gatewayCandidate>, messages: string[], origins: string[] = []) {
  await runtime.ready
  const app = runtime['original'].runtime, settings = app.store.settings()
  const source = 'chat'
  app.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources,
    [source]: { allowed: [{ id: 'person' }], admission: {} } } } })
  const receive = (id: string, thread: string) => app.engine.receive({ id, source, human: true, addressed: 'direct',
    actor: { id: 'person', source }, threads: [{ id: thread, source }], at: new Date().toISOString(), meta: {}, text: '核对文件 ' + id })
  const targets = origins.map(id => {
    receive(id, id)
    const decision = app.engine.decide(id, { kind: 'accept', scope: '核对文件', title: '核对文件', reason: 'direct', name: 'check-file' })
    app.engine.bindThread(decision.ticketId!, { source, id: 'thread' }, false)
    return decision.ticketId!
  })
  // Receive the whole batch before evaluating it. A follow-up already sent to a Worker needs explicit reassessment.
  for (const id of messages) {
    receive(id, 'thread')
    if (targets.length) expect(app.engine.reevaluate(id)).toBe(true)
  }
  await app.pump()
  const turn = await vi.waitFor(() => {
    const card = native.deliveries.find(item => item.text.startsWith('{') && JSON.parse(item.text).kind === 'candidate')
    if (!card) throw new Error('Waiting for batch')
    return card
  }, { timeout: 5000 })
  expect(app.engine.candidate(messages[0]!)?.triggers.map(t => t.id)).toEqual(messages)
  return { app, turn, targets }
}

it('stops both tickets reached by one scoped follow-up without authorizing another invocation', async () => {
  const fixture = gatewayCandidate()
  try {
    const { app, turn, targets } = await chatBatch(fixture, ['w'], ['a', 'b'])
    const decisions = targets.map(ticket_id => ({ kind: 'stop', trigger_id: 'w', ticket_id }))
    await expect(turn.tool('orchestrator_route', { decisions: [...decisions, { ...decisions[0], ticket_id: 'foreign' }] }))
      .rejects.toThrow('只能处理本次分派的任务。')
    for (const id of targets) expect(app.store.tickets.get(id)?.ended).toBeUndefined()
    const result = await turn.tool('orchestrator_route', { decisions })
    expect(result).toMatchObject({ results: targets.map(ticket_id => ({ trigger_id: 'w', decision: 'stop', ticket: { ticket_id } })) })
    // A started Worker must confirm cancellation before its ticket can become stopped.
    for (const id of targets) {
      const ticket = app.store.tickets.get(id)!
      expect(ticket.cancellation ?? ticket.ended).toBeDefined()
    }
    await expect(turn.tool('orchestrator_route', { decisions })).rejects.toThrow('这次请求已失效。')
    await vi.waitFor(() => {
      for (const id of targets) expect(app.store.tickets.get(id)?.ended?.outcome).toBe('stopped')
    }, { timeout: 5000 })
    expect(fixture.native.errors).toEqual([])
  } finally { await fixture.runtime.close() }
}, 15_000)

it('leaves the other trigger for reassessment after a scoped attach instead of consuming it in the old batch', async () => {
  const fixture = gatewayCandidate()
  try {
    const { app, turn, targets } = await chatBatch(fixture, ['w', 'x'], ['a', 'b'])
    const original = app.engine.candidate('w')!.evalId
    const decisions = [{ kind: 'attach', trigger_id: 'w', ticket_id: targets[0] }, { kind: 'ignore', trigger_id: 'x', reason: '无需处理。' }]
    const { results } = await turn.tool('orchestrator_route', { decisions }) as { results: Record<string, unknown>[] }
    expect(results).toMatchObject([
      { trigger_id: 'w', kind: 'attach', ticket: { ticket_id: targets[0] } },
      { trigger_id: 'x', kind: 'ignore', refused: expect.any(String) },
    ])
    expect(results[1]!.refused).not.toMatch(/这次请求已失效|Not recorded/)
    await expect(turn.tool('orchestrator_route', { decisions })).rejects.toThrow(/这次请求已失效|该回复属于之前的请求/)
    await app.pump()
    const next = app.engine.candidate('x')
    expect(next?.triggers.map(item => item.id)).toEqual(['x'])
    expect(next?.evalId).not.toBe(original)
    expect(app.engine.candidate('w')).toBeUndefined()
    expect(fixture.native.errors).toEqual([])
  } finally { await fixture.runtime.close() }
}, 15_000)

it.each(['accept', 'ignore'] as const)('settles a scoped trigger batch once when the first decision is %s', async first => {
  const fixture = gatewayCandidate(), { runtime, native } = fixture
  try {
    const { app, turn } = await chatBatch(fixture, ['w', 'x'])
    const [request] = pendingRouterRequests(app.store)
    const accept = { kind: 'accept', title: '核对文件', worktree_name: 'check-files', acknowledgement: '开始核对文件。' }
    const ignore = { kind: 'ignore', reason: '无需处理。' }
    const decisions = [{ ...(first === 'accept' ? accept : ignore), trigger_id: 'w' },
      { ...accept, trigger_id: 'x', title: '第二个标题' }, { ...ignore, trigger_id: 'x' },
      { ...accept, trigger_id: 'x', target_instance_id: 'another' },
      { ...accept, trigger_id: 'x', acceptanceSpec: { criteria: [{ id: 'extra', description: '额外要求' }],
        mandatoryIds: ['extra'], forbiddenChanges: [], targetMilestone: 'demo_only' } }]
    await expect(turn.tool('orchestrator_route', { decisions: [...decisions, { ...ignore, trigger_id: 'foreign' }] }))
      .rejects.toThrow('只能处理本次分派的任务。')
    expect(app.store.tickets.list()).toHaveLength(0)
    const { results } = await turn.tool('orchestrator_route', { decisions }) as { results: Record<string, unknown>[] }
    const tickets = app.store.tickets.list()
    const settled = 'Decided in this call with w, whose Decision took its batch'
    const conflict = { trigger_id: 'x', kind: 'accept', refused: first === 'accept' ? expect.stringContaining('different immutable envelope') : settled }
    expect(results).toEqual([
      expect.objectContaining({ trigger_id: 'w', decision: first }),
      first === 'accept' ? expect.objectContaining({ trigger_id: 'x', decision: 'accept',
        reason: `Already accepted as ${tickets[0]!.id}; title and acknowledgement unchanged`,
        ticket: expect.objectContaining({ ticket_id: tickets[0]!.id, title: accept.title }) })
        : { trigger_id: 'x', kind: 'accept', refused: settled },
      { trigger_id: 'x', kind: 'ignore', refused: settled },
      conflict, conflict,
    ])
    expect(tickets).toHaveLength(first === 'accept' ? 1 : 0)
    const scoped = new ScopedRouter(app.store, 'root')
    const ledger = scoped.decisionLedger.forWork(request!.workRef)
    expect(ledger).toHaveLength(1)
    expect(scoped.currentDecision(request!)).toMatchObject({ id: ledger[0]!.id, outcome: first === 'accept' ? 'accepted' : 'rejected' })
    for (const id of ['w', 'x']) expect(app.store.triggers.disposition(id)?.decisionId).toBe(ledger[0]!.id)
    await expect(turn.tool('orchestrator_route', { decisions })).rejects.toThrow('这次请求已失效。')
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
}, 15_000)

it('reads policy after dispatch and result review without authorizing a new bind, delivery or tool', async () => {
  const { runtime, native, submit } = gatewayCandidate()
  try {
    await runtime.ready
    const turn = await submit(), api = native.api(), app = runtime['original'].runtime
    const scoped = new ScopedRouter(app.store, 'root')
    const finish = async (sessionId: string, requestId: string) => {
      const row = scoped.lookup(requestId)!
      expect(row.state).toBe('decided')
      expect(await api.policy(sessionId, false)).toMatchObject({ routerRequestSeq: row.routerRequestSeq, routerRequestId: requestId })
      await api.authorize(sessionId, 'request')
      await expect(async () => api.policy(sessionId, true)).rejects.toThrow('这次请求已失效。')
      await expect(async () => api.authorize(sessionId, 'delivery')).rejects.toThrow('这次请求已失效。')
      await expect(async () => api.authorize(sessionId, 'tool')).rejects.toThrow('这次请求已失效。')
      await expect(async () => api.authorize(sessionId, 'tool', 'orchestrator_route')).rejects.toThrow('这次请求已失效。')
      await expect(async () => api.authorize(sessionId, 'request', 'orchestrator_route')).rejects.toThrow('这次请求已失效。')
      await expect(async () => api.authorize(sessionId + '-forged', 'request')).rejects.toThrow('这次请求已失效。')
      await expect(async () => { await api.policy(sessionId + '-forged', false) }).rejects.toThrow('这次请求已失效。')
      await expect(async () => api.authorize(sessionId, 'request', undefined, undefined,
        'router-request:' + (row.routerRequestSeq + 1))).rejects.toThrow('这次请求已失效。')
    }
    const [first] = pendingRouterRequests(app.store)
    await turn.tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: JSON.parse(turn.text).trigger_id,
      title: '检查改动', worktree_name: 'check-changes', acknowledgement: '开始检查。',
      acceptanceSpec: { criteria: [{ id: 'check', description: '改动清单' }], mandatoryIds: ['check'],
        forbiddenChanges: [], targetMilestone: 'demo_only' } }] })
    await finish(turn.sessionId, first!.requestId)
    const worker = await vi.waitFor(() => {
      const item = native.deliveries.find(t => t.policy.role === 'worker')
      if (!item) throw new Error('Waiting for the Worker')
      return item
    }, { timeout: 5000 })
    await worker.tool('orchestrator_report', { state: 'ready', summary: '已检查一部分文件。' })
    const review = await vi.waitFor(() => {
      const item = native.deliveries.find(t => t.text.startsWith('{') && JSON.parse(t.text).kind === 'result_review')
      if (!item) throw new Error('Waiting for the review')
      return item
    }, { timeout: 5000 })
    const { ticket_id, assignment_id, review_id } = JSON.parse(review.text)
    const args = { ticket_id, assignment_id, review_id, decision: { kind: 'continue', summary: '还需检查其他文件。', instructions: '核对剩余清单。' } }
    await review.tool('orchestrator_result_review', args)
    await finish(review.sessionId, review_id)
    await review.tool('orchestrator_result_review', args)
    expect(app.store.tickets.get(ticket_id)!.assignments).toHaveLength(2)
    expect(scoped.currentDecision(first!)).toBeUndefined()
    await expect(api.tool(review.sessionId, 'orchestrator_result_review', args, new AbortController().signal,
      turn.policy.assignmentId)).rejects.toThrow('之前的请求')
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
}, 15000)

it.each(['quarantined', 'failed', 'superseded', 'mismatched decision'])('rejects policy and requests for a %s router turn', async state => {
  const { runtime, native, submit } = gatewayCandidate()
  try {
    await runtime.ready
    const turn = await submit(), api = native.api(), app = runtime['original'].runtime
    const scoped = new ScopedRouter(app.store, 'root'), [first] = pendingRouterRequests(app.store)
    if (state === 'superseded' || state === 'mismatched decision') {
      await routeOriginal(turn)
      if (state === 'superseded') scoped.begin({ ...input, workRef: first!.workRef })
      else {
        const row = scoped.lookup(first!.requestId)!
        app.store.set('router:request:' + key('root', row.requestId),
          { ...row, decision: { ...row.decision!, routerRequestSeq: row.routerRequestSeq + 1 } })
      }
    } else {
      scoped.quarantine(first!)
      if (state === 'failed') {
        const saved = app.store.get('router:envelope:' + first!.requestId) as { work: typeof input }
        scoped.failed(saved.work, first!, 'INTERRUPTED')
      }
    }
    await expect(async () => api.authorize(turn.sessionId, 'request')).rejects.toThrow('这次请求已失效。')
    await expect(async () => { await api.policy(turn.sessionId, false) }).rejects.toThrow('这次请求已失效。')
    await expect(async () => api.policy(turn.sessionId, true)).rejects.toThrow('这次请求已失效。')
    await expect(turn.authorize('orchestrator_route')).rejects.toThrow('这次请求已失效。')
  } finally { await runtime.close() }
}, 15000)

it('reconciles the original timeout record after restart without adding a second dispatch or replacing its content', () => {
  const work = { workRef: 'JW-timeout', requestId: 'candidate:expired', task: { text: '查看日志' }, text: '查看日志' }
  const turn = router.begin(work)
  if (turn.state !== 'run') throw new Error('Expected a new request')
  const timeout = { id: 'expired', kind: 'dispatch', outcome: 'deferred', summary: '分派已超时。' } as const
  const saved = router.decisionLedger.append(work.workRef, timeout)
  router.quarantine(turn.request)
  restart()
  expect(() => router.reconciled(turn.request, { ...timeout, summary: '内容有变化。' })).toThrow('不能更改')
  expect(router.reconciled(turn.request, { ...timeout, stage: 'execution' })).toEqual(saved)
  expect(router.decisionLedger.forWork(work.workRef)).toEqual([saved])
  expect(pendingRouterRequests(store)).toEqual([])
})

it('compacts an oversized epoch without truncating the original input or losing material decisions', () => {
  const text = '完整要求'.repeat(10_000), first = begin({ ...input, text })
  expect(first.text).toBe(text)
  router.commit(first, () => ({ ...accepted, kind: 'material_fallback', outcome: 'fallback', summary: '改用已核对的仓库版本' }))
  const next = begin({ ...input, requestId: 'after' })
  expect(next.sessionId).toBe('router/dev/JW-1/e2')
  expect(next.workStateBrief).toContain('改用已核对的仓库版本')
  expect(next.routerRequestSeq).toBeGreaterThan(first.routerRequestSeq)
})

it('quarantines EMPTY_RESPONSE and retries once with current decisions and full attribution', async () => {
  const calls: ScopedRouterRequest[] = []
  const owner = host(async request => {
    calls.push(request)
    if (calls.length === 1) {
      router.decisionLedger.append(input.workRef, refusal)
      return { state: 'failed', code: 'EMPTY_RESPONSE' }
    }
    return { state: 'decided', decision: accepted }
  })
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'decided', decision: accepted })
  expect(calls.map(c => c.sessionId)).toEqual(['router/dev/JW-1/e1', 'router/dev/JW-1/e2'])
  expect(calls[1]!.attribution).toEqual({ instanceId: 'dev', workRef: 'JW-1', role: 'router', ticketId: 't', assignmentId: 'a' })
  expect(calls[1]!.workStateBrief).toContain(refusal.summary)
  expect(calls[1]!.nativeRequestId).not.toBe(calls[0]!.nativeRequestId)
  const effect = vi.fn(() => refusal)
  expect(() => router.commit(calls[0]!, effect)).toThrow('旧回复')
  expect(effect).not.toHaveBeenCalled()
  restart()
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'decided', decision: accepted })
  expect(calls).toHaveLength(2)
  expect(pendingRouterRequests(store)).toEqual([])
})

it('persists the retry ceiling, even when both sessions break and the owner restarts', async () => {
  const run = vi.fn<RouterTurnHost['run']>(async () => ({ state: 'failed', code: 'EMPTY_RESPONSE' }))
  const owner = host(run)
  expect(await runScopedRouterTurn(router, input, owner)).toEqual({ state: 'failed', code: 'EMPTY_RESPONSE' })
  restart()
  expect(await runScopedRouterTurn(router, input, owner)).toEqual({ state: 'failed', code: 'EMPTY_RESPONSE' })
  expect(run).toHaveBeenCalledTimes(2)
  expect(begin({ ...input, requestId: 'fresh' }).sessionId).toBe('router/dev/JW-1/e3')
})

it('recovers only a matching native terminal event after lost delivery and never sends a third time', async () => {
  const sent = begin()
  restart()
  const run = vi.fn<RouterTurnHost['run']>(async () => ({ state: 'decided', decision: accepted }))
  const owner = host(run)
  owner.native.inspect = async () => events('different', 'EMPTY_RESPONSE')
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'unknown' })
  expect(run).not.toHaveBeenCalled()
  owner.native.inspect = async () => events(sent.nativeRequestId, 'EMPTY_RESPONSE')
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'decided' })
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]![0].sessionId).toBe('router/dev/JW-1/e2')
})

it('persists the issued native address and recovers legacy rows for both attempts without rewriting them', () => {
  const work = { ...input, nativeRelayId: 'review-redelivery:old:1' }
  const first = begin(work)
  expect(first.nativeRequestId).toBe(key(work.nativeRelayId))
  const check = (request: ScopedRouterRequest) => {
    restart()
    const saved = router.lookup(work.requestId)!
    expect(saved.nativeRequestId).toBe(request.nativeRequestId)
    expect(router.request(input, saved).nativeRequestId).toBe(request.nativeRequestId)
    const { nativeRequestId, ...legacy } = saved
    store.set(store.keys('router:request:')[0]!, legacy)
    restart()
    expect(router.begin(work)).toEqual({ state: 'reconcile', request })
    expect(router.lookup(work.requestId)).toEqual(legacy)
  }
  check(first)
  const next = router.failed(work, first, 'TIMEOUT')
  if (next.state !== 'run') throw new Error('Expected one retry')
  expect(next.request.nativeRequestId).not.toBe(first.nativeRequestId)
  check(next.request)
})

it('expires after 80ms of reasoning alone, without waiting for the 320ms total limit', async () => {
  vi.useFakeTimers()
  let think!: () => void
  const owner = host((request, _signal, progress) => {
    const tracker = new RouterTurn(() => 'default', vi.fn(), vi.fn(), request)
    const initial = events(request.nativeRequestId, 'UNKNOWN').slice(0, 2)
    for (const event of initial) tracker.observe(event, true, progress)
    let seq = 2
    think = () => tracker.observe({ type: 'assistant/message', seq: SessionSeq(++seq), time: Date.now(), surfaceOp: 'append',
      data: { turn: 1, step: seq, stream: [], message: { id: messageId(String(seq)), role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'reasoning', text: 'thinking...' }] } } }, true, progress)
    return Promise.withResolvers<never>().promise
  })
  owner.cancel = vi.fn()
  const pending = runScopedRouterTurn(router, input, owner, 80)
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(20)
    think()
  }
  expect(owner.cancel).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(20)
  expect(owner.cancel).toHaveBeenCalledTimes(1)
  expect(await pending).toMatchObject({ state: 'unknown' })
})

it('allows progress past the idle limit and ignores late progress after a decision', async () => {
  vi.useFakeTimers()
  const done = Promise.withResolvers<{ state: 'decided'; decision: RouterDecision }>()
  let progress: (() => void) | undefined
  const owner = host((_request, _signal, touch) => { progress = touch; return done.promise })
  owner.cancel = vi.fn()
  const pending = runScopedRouterTurn(router, input, owner, 100)
  await vi.advanceTimersByTimeAsync(80)
  progress?.()
  await vi.advanceTimersByTimeAsync(80)
  done.resolve({ state: 'decided', decision: accepted })
  expect(await pending).toMatchObject({ state: 'decided', decision: accepted })
  progress?.()
  expect(vi.getTimerCount()).toBe(0)
  expect(owner.cancel).not.toHaveBeenCalled()
  expect(owner.native.inspect).not.toHaveBeenCalled()
})

it.each([[100, 400], [90_000, 300_000]])('caps continuous progress with %i ms idle at %i ms total', async (idle, total) => {
  vi.useFakeTimers()
  const never = Promise.withResolvers<never>()
  let progress: (() => void) | undefined
  const owner = host((_request, _signal, touch) => { progress = touch; return never.promise })
  const activeOnCancel: boolean[] = []
  owner.cancel = request => { activeOnCancel.push(router.isActive(request)); return never.promise }
  const pending = runScopedRouterTurn(router, input, owner, idle)
  for (let elapsed = 0; elapsed < total - 1;) {
    const step = Math.min(idle / 2, total - 1 - elapsed)
    await vi.advanceTimersByTimeAsync(step)
    elapsed += step
    progress?.()
  }
  expect(router.lookup(input.requestId)?.state).toBe('active')
  await vi.advanceTimersByTimeAsync(1)
  expect(await pending).toMatchObject({ state: 'unknown' })
  expect(activeOnCancel).toEqual([false])
  expect(router.lookup(input.requestId)?.state).toBe('quarantined')
  progress?.()
  expect(vi.getTimerCount()).toBe(0)
})

it('leaves a suspended owner’s pending request intact on idle expiry', async () => {
  vi.useFakeTimers()
  const owner = host(() => Promise.withResolvers<never>().promise)
  owner.suspended = () => true
  owner.cancel = vi.fn()
  const pending = runScopedRouterTurn(router, input, owner, 100)
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toMatchObject({ state: 'unknown' })
  expect(owner.cancel).not.toHaveBeenCalled()
  expect(owner.native.inspect).not.toHaveBeenCalled()
  expect(router.lookup(input.requestId)?.state).toBe('active')
})

it.each(['expired', 'aborted', 'interrupted'] as const)('retries a confirmed %s turn after a local timeout on a fresh epoch', async kind => {
  vi.useFakeTimers()
  const calls: ScopedRouterRequest[] = []
  const owner = host(async request => {
    calls.push(request)
    if (calls.length === 1) return Promise.withResolvers<never>().promise
    return { state: 'decided', decision: accepted }
  })
  owner.cancel = vi.fn(() => { throw new Error('Cancellation acknowledgement lost') })
  const pending = runScopedRouterTurn(router, input, owner, 100)
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toMatchObject({ state: 'unknown' })
  const first = calls[0]!
  const history = events(first.nativeRequestId, 'UNKNOWN')
  history[2] = { type: 'turn/end', seq: SessionSeq(3), time: Date.now(), data: { turn: 1, reason:
    kind === 'expired' ? { kind: 'error', error: { code: 'UNKNOWN', message: '这次请求已失效。' } }
      : kind === 'aborted' ? { kind: 'aborted', reason: { kind: 'user' } } : { kind } } }
  restart()
  owner.native.inspect = async () => history
  expect(await runScopedRouterTurn(router, input, owner, 100)).toMatchObject({ state: 'decided', decision: accepted })
  expect(owner.cancel).toHaveBeenCalledExactlyOnceWith(first)
  expect(calls.map(c => c.sessionId)).toEqual(['router/dev/JW-1/e1', 'router/dev/JW-1/e2'])
  expect(calls[1]!.routerRequestSeq).toBeGreaterThan(first.routerRequestSeq)
  expect(router.decisionLedger.forWork(input.workRef)).toHaveLength(1)
})

it('releases a restored quota failure before the same business pass schedules a replacement', async () => {
  const first = begin()
  restart()
  const owner = host(vi.fn())
  owner.restoredFailure = () => 'QUOTA'
  const done = runScopedRouterTurn(router, input, owner)
  const replacement = begin({ ...input, requestId: retryRelay(first.requestId, 86, undefined, first.routerRequestSeq) })
  expect(await done).toEqual({ state: 'failed', code: 'QUOTA' })
  expect(router.isActive(replacement)).toBe(true)
  expect(owner.native.inspect).not.toHaveBeenCalled()
  expect(owner.run).not.toHaveBeenCalled()
})

it('rechecks the journal when a restored run becomes idle while attaching, without delivering again', async () => {
  const sent = begin()
  restart()
  const owner = host(vi.fn())
  const history = events(sent.nativeRequestId, 'FORBIDDEN')
  let running = true
  owner.native.inspect = vi.fn(async () => running ? history.slice(0, 2) : history)
  owner.native.current = id => ({ id, status: running ? 'running' : 'idle' })
  owner.watch = vi.fn<NonNullable<RouterTurnHost['watch']>>(async () => {
    running = false
    return { state: 'unknown' }
  })
  owner.cancel = vi.fn()
  expect(await runScopedRouterTurn(router, input, owner, 80)).toEqual({ state: 'failed', code: 'AUTH' })
  expect(owner.native.inspect).toHaveBeenCalledTimes(2)
  expect(owner.watch).toHaveBeenCalledTimes(1)
  expect(owner.run).not.toHaveBeenCalled()
  expect(owner.cancel).not.toHaveBeenCalled()
})

it.each(['decided', 'failed'] as const)('discards a late %s result from a fenced watcher on the same request', async state => {
  vi.useFakeTimers()
  const first = begin()
  restart()
  const owner = host(vi.fn<RouterTurnHost['run']>(async () => ({ state: 'decided', decision: accepted })))
  owner.native.current = id => ({ id, status: 'running' })
  const gate = Promise.withResolvers<Awaited<ReturnType<RouterTurnHost['run']>>>()
  owner.watch = vi.fn(() => gate.promise)
  const pending = runScopedRouterTurn(router, input, owner, 80)
  await vi.advanceTimersByTimeAsync(0)
  expect(owner.watch).toHaveBeenCalledTimes(1)
  router.invalidateIfActive(first, 'timeout')
  gate.resolve(state === 'decided' ? { state, decision: accepted } : { state, code: 'EMPTY_RESPONSE' })
  expect(await pending).toMatchObject({ state: 'unknown' })
  expect(router.lookup(first.requestId)).toMatchObject({ state: 'quarantined', sessionId: first.sessionId })
  expect(router.decisionLedger.forWork(input.workRef)).toEqual([])
  expect(owner.run).not.toHaveBeenCalled()
})

it.each(['idle', 'running'] as const)('recovers a manually cancelled relay while the native session is %s', async status => {
  const request = begin()
  restart()
  const history = events(request.nativeRequestId, 'UNKNOWN')
  history[2] = { type: 'turn/end', seq: SessionSeq(3), time: Date.now(),
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }
  const owner = host(vi.fn())
  owner.native.current = id => ({ id, status })
  owner.native.inspect = async () => history
  owner.watch = vi.fn(async () => ({ state: 'unknown' as const }))
  owner.cancel = vi.fn()
  await expect(runScopedRouterTurn(router, input, owner)).resolves.toMatchObject({ state: 'failed', code: 'INTERRUPTED' })
  expect(router.lookup(input.requestId)).toMatchObject({ state: 'failed', failure: 'INTERRUPTED', attempt: 1 })
  expect(owner.watch).not.toHaveBeenCalled()
  expect(owner.cancel).not.toHaveBeenCalled()
  expect(owner.run).not.toHaveBeenCalled()
})

it.each([undefined, 'idle'] as const)('never watches an unresolved %s session', async status => {
  begin()
  restart()
  const owner = host(vi.fn())
  owner.native.current = id => status && { id, status }
  owner.watch = vi.fn()
  expect(await runScopedRouterTurn(router, input, owner, 80)).toMatchObject({ state: 'unknown' })
  expect(owner.watch).not.toHaveBeenCalled()
  expect(owner.run).not.toHaveBeenCalled()
})

it('does not turn an unrelated UNKNOWN error into a local timeout', async () => {
  const sent = begin()
  const owner = host(vi.fn())
  owner.native.inspect = async () => events(sent.nativeRequestId, 'UNKNOWN')
  expect(await runScopedRouterTurn(router, input, owner)).toEqual({ state: 'failed', code: 'PROVIDER' })
  expect(owner.run).not.toHaveBeenCalled()
})

it('bounds a hung sender and a hung query, then verifies absence before issuing any new request', async () => {
  vi.useFakeTimers()
  const calls: string[] = [], never = Promise.withResolvers<never>()
  const owner = host(async request => {
    calls.push(request.sessionKey)
    if (calls.length === 1) return never.promise
    return { state: 'decided', decision: accepted }
  })
  owner.native.inspect = () => never.promise
  const pending = runScopedRouterTurn(router, input, owner, 100)
  await vi.advanceTimersByTimeAsync(201)
  expect(await pending).toMatchObject({ state: 'unknown' })
  expect(pendingRouterRequests(store)).toHaveLength(1)
  expect(router.lookup(input.requestId)?.state).toBe('quarantined')
  restart()
  owner.native.inspect = async () => []
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'unknown' })
  owner.confirmedAbsent = async request => { calls.push('checked ' + request.sessionId); return true }
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'decided' })
  expect(calls).toEqual(['router/dev/JW-1/e1', 'checked router/dev/JW-1/e1', 'router/dev/JW-1/e2'])
})

it('uses a committed tool result after a transport failure instead of repeating a dispatch', async () => {
  const run = vi.fn<RouterTurnHost['run']>(async () => { throw new Error('connection lost') })
  const owner = host(run)
  owner.decision = () => accepted
  const result = await runScopedRouterTurn(router, input, owner)
  expect(owner.native.inspect).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ state: 'decided', decision: { ticketId: 't', assignmentId: 'a', id: 'judge' } })
})

it('rejects cross-assignment decisions, rolls back owner changes and refuses callbacks from a timed-out session', () => {
  const first = begin()
  expect(() => router.commit(first, () => {
    store.set('test:rolled-back', true)
    return { ...accepted, assignmentId: 'elsewhere' }
  })).toThrow('另一次')
  expect(store.get('test:rolled-back')).toBeUndefined()
  router.quarantine(first)
  expect(() => router.commit(first, () => accepted)).toThrow('旧回复')
  const result = router.failed(input, first, 'TIMEOUT')
  if (result.state !== 'run') throw new Error('Missing retry')
  const next = result.request
  expect(() => router.reconciled(first, accepted)).toThrow('旧回复')
  expect(() => router.reconciled(next, { ...accepted, routerRequestSeq: first.routerRequestSeq })).toThrow('另一次')
  expect(() => router.reconciled(next, { ...accepted, ticketId: 'foreign' })).toThrow('另一次')
  expect(router.decisionLedger.forWork(input.workRef)).toEqual([])
})

it('compares durable request sequences before help consumption, candidate failure or retry acknowledgment', () => {
  const engine = new Engine({ repo: store,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, revalidate: () => true, admitsInferred: () => true,
      gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct' } }) }),
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), stop: vi.fn(), deliver: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  const at = new Date().toISOString()
  engine.receive({ id: 'source', human: true, text: '核对任务', source: 'jarvis', threads: [{ id: 't', source: 'jarvis' }],
    actor: { id: 'u', source: 'jarvis' }, meta: {}, at })
  engine.evaluateDue()
  const evalId = engine.candidate('source')!.evalId
  engine.candidateDelivered(evalId)
  router = new ScopedRouter(store, 'dev', engine.router)
  const original = { ...input, requestId: 'candidate:' + evalId }, first = begin(original)
  const fail = (req: ScopedRouterRequest, turn: number) => engine.router.failed({ turn, at, model: 'one', code: 'AUTH',
    requestId: req.requestId, sessionId: req.sessionId, routerRequestSeq: req.routerRequestSeq }, id => id === req.requestId)
  expect(fail(first, 123)).toBe(1)
  const old = engine.router.pending()[0]!.target
  router.quarantine(first)
  router.failed(original, first, 'AUTH')
  const retry = begin({ ...input, requestId: retryRelay(old.id, old.turn, undefined, old.routerRequestSeq) })
  expect(retry.routerRequestSeq).toBeGreaterThan(first.routerRequestSeq)
  expect(fail(first, 999)).toBe(0)
  expect(fail({ ...retry, routerRequestSeq: first.routerRequestSeq }, 999)).toBe(0)
  expect(engine.router.failed({ turn: 1000, at, model: 'one', code: 'AUTH' }, () => true)).toBe(0)
  expect(fail(retry, 1)).toBe(1)
  const current = engine.router.pending()[0]!.target
  expect(current).toMatchObject({ turn: 1, routerRequestSeq: retry.routerRequestSeq })
  engine.router.sent({ ...old, turn: 1 })
  expect(engine.router.pending()[0]!.failure.retrySentAt).toBeUndefined()
  expect(fail(retry, 2)).toBe(0)
  expect(retryRelay(current.id, 1, undefined, first.routerRequestSeq)).not.toBe(retryRelay(current.id, 1, undefined, retry.routerRequestSeq))
})

it('classifies a real terminal empty response without copying the provider body or trusting another relay', () => {
  const request = begin(), failed = vi.fn()
  const tracker = new RouterTurn(() => 'current', failed, undefined, request)
  tracker.restore(events('wrong', 'EMPTY_RESPONSE'))
  expect(failed).not.toHaveBeenCalled()
  tracker.restore(events(request.nativeRequestId, 'EMPTY_RESPONSE'))
  expect(failed.mock.calls[0]?.[0]).toMatchObject({ code: 'EMPTY_RESPONSE', turn: 1, routerRequestSeq: request.routerRequestSeq })
  expect(JSON.stringify(failed.mock.calls)).not.toContain('private body')
})

it('invalidates the exact epoch before a synchronous abort listener can publish a late decision', async () => {
  vi.useFakeTimers()
  const calls: ScopedRouterRequest[] = [], effect = vi.fn(() => refusal)
  const observed: boolean[] = []
  const owner = host(async (request, signal) => {
    calls.push(request)
    if (calls.length > 1) return { state: 'decided', decision: accepted }
    return new Promise(resolve => {
      signal.addEventListener('abort', () => {
        observed.push(router.isActive(request))
        try { router.commit(request, effect) } catch { /* a retired request cannot commit */ }
        resolve({ state: 'decided', decision: refusal })
      })
    })
  })
  owner.confirmedAbsent = async () => true
  const pending = runScopedRouterTurn(router, input, owner, 100)
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toMatchObject({ state: 'decided', decision: accepted })
  expect(observed).toEqual([false])
  expect(effect).not.toHaveBeenCalled()
  expect(calls).toHaveLength(2)
  expect(calls[1]!.routerRequestSeq).toBeGreaterThan(calls[0]!.routerRequestSeq)
  expect(calls[1]!.sessionKey).not.toBe(calls[0]!.sessionKey)
  expect(router.decisionLedger.forWork(input.workRef)).toEqual([expect.objectContaining(accepted)])
})

it('does not let an old timeout interrupt an already running replacement', async () => {
  vi.useFakeTimers()
  const never = Promise.withResolvers<never>()
  const owner = host(() => never.promise)
  owner.cancel = vi.fn()
  const pending = runScopedRouterTurn(router, input, owner, 100)
  const first = router.lookup(input.requestId)!
  const fresh = router.failed(input, first, 'EMPTY_RESPONSE')
  if (fresh.state !== 'run') throw new Error('Expected new epoch')
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toMatchObject({ state: 'unknown', request: { routerRequestSeq: fresh.request.routerRequestSeq } })
  expect(router.isActive(fresh.request)).toBe(true)
  expect(owner.cancel).not.toHaveBeenCalled()
  expect(owner.native.inspect).not.toHaveBeenCalled()
})

it('does not start another turn on a late failure from a quarantined sender without native confirmation', async () => {
  const pending = Promise.withResolvers<{ state: 'failed'; code: 'EMPTY_RESPONSE' }>()
  const run = vi.fn<RouterTurnHost['run']>(() => pending.promise)
  const owner = host(run)
  const result = runScopedRouterTurn(router, input, owner)
  const first = router.lookup(input.requestId)!
  router.invalidateIfActive(first)
  pending.resolve({ state: 'failed', code: 'EMPTY_RESPONSE' })
  expect(await result).toMatchObject({ state: 'unknown' })
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'unknown' })
  expect(owner.native.inspect).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledTimes(1)
  expect(router.lookup(input.requestId)).toEqual({ ...first, state: 'quarantined' })
})

it('recovers a completed native relay with no response, keeping the same logical request', async () => {
  const prior = begin()
  const owner = host(async () => ({ state: 'decided', decision: accepted }))
  const history = events(prior.nativeRequestId, 'unused')
  history[2] = { type: 'turn/end', seq: SessionSeq(3), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } }
  owner.native.inspect = async () => history
  expect(await runScopedRouterTurn(router, input, owner)).toMatchObject({ state: 'decided', decision: accepted })
  expect(router.lookup(input.requestId)?.epoch).toBe(2)
})

it('keeps an unknown delivery in the capability and topology checks until the actual request settles', () => {
  const runtime = { store, executor: { activity: () => [] } } as unknown as Runtime
  const jobs: string[] = []
  const inbound = { activity: () => [], pendingAdmissionJobs: () => jobs } as unknown as InboundDelegations
  const drain = new CapabilityDrain(runtime, inbound, () => false, false)
  const first = begin()
  expect(() => drain.freezeTopology('move')).toThrow('稍后重试')
  router.quarantine(first)
  drain.set({ operationId: 'change', held: true, frozen: true })
  expect(drain.snapshot('dev').tasks).toContainEqual(expect.objectContaining({ reasons: ['router_request'] }))
  expect(() => drain.authorizeConfiguration('change')).toThrow('稍后重试')
  router.reconciled(first, accepted)
  expect(() => drain.authorizeConfiguration('change')).not.toThrow()
  drain.set({ operationId: 'change', held: false })
  drain.freezeTopology('move')
  jobs.push('admitting')
  expect(() => drain.authorizeTopology('move')).toThrow('稍后重试')
  drain.releaseTopology('move')
  expect(drain.frozen).toBe(false)
})

it('checks the actual workspace reservation, slot preparation and external ledger for each affected department', async () => {
  const hub = new SharedTaskStore({ dataRoot: directory, tmutil: false })
  try {
    const ledger = new ExternalOperationLedger(hub.db)
    const manager = { workspaceRuntime: { workspaceHub: hub, externalOperationLedger: ledger } }
    const check = () => assertWorkspaceDrained(manager, ['dev'])
    hub.db.exec(`INSERT INTO ticket_workspaces(ticketDir,instanceId,ticketId,workRef,mountId,ownerPid)
      VALUES ('ticket','dev','t','JW-1','mount',1)`)
    expect(check).toThrow('正在准备')
    hub.db.exec(`INSERT INTO ticket_slot_links VALUES ('work','mount','lease',1,'slot');
      INSERT INTO slot_leases(slotId,projectKey,slotIndex,slotPath,leaseId,workRef,lastUsedAt,status,fence)
        VALUES ('slot','project',0,'path','lease','JW-1',1,'leased',1);
      INSERT INTO slot_preparations VALUES ('lease','commit','digest','running',1,NULL)`)
    expect(check).toThrow('正在准备')
    hub.db.exec("UPDATE slot_preparations SET status='completed', completedAt=2")
    expect(check).not.toThrow()
    const op = ledger.prepareOperation({ idempotencyKey: 'push', kind: 'git_push', orgId: 'dev', workRef: 'JW-1',
      runId: 'run', assignmentId: 'a', repoId: 'art', targetRef: 'refs/heads/feature', authorityRevision: 4, executionEpoch: 3,
      expectedBefore: { headSha: 'old', baseSha: 'main' }, expectedAfter: { headSha: 'new', baseSha: 'main' } })
    expect(pendingExternalOperations(manager, 'dev')).toEqual([{ operationId: op.operationId, state: 'prepared' }])
    expect(check).toThrow('仓库操作')
    expect(() => assertWorkspaceDrained(manager, ['other'])).not.toThrow()
    const applications = new CapabilityApplications({ manager, saving: true, nodes: [
      { id: 'old' }, { id: 'new' }, { id: 'team', parent: 'old' }, { id: 'dev', parent: 'team' },
    ] })
    const changed = ['old', 'new', 'team']
    expect(() => applications.assertUnrelated(changed)).toThrow('仓库操作')
    expect(() => applications.assertUnrelated(changed, ['team', 'dev'])).toThrow('仓库操作')
    expect(() => applications.assertUnrelated(changed, [])).not.toThrow()
    await ledger.reconcilePendingOperations()
    expect(check).not.toThrow()
    expect(() => applications.assertUnrelated(changed)).not.toThrow()
  } finally { hub.close() }
})

it('cancels and drops superseded review relays instead of head-of-line blocking newer ordered review relays', async () => {
  const { runtime, native, submit } = gatewayCandidate()
  try {
    await runtime.ready
    const turn = await submit()
    await routeOriginal(turn)
    const app = runtime['original'].runtime
    const [ticket] = app.store.tickets.list()
    const assignment = ticket!.assignments[0]!
    const reviewCard = (reviewId: string, summary: string) => JSON.stringify({
      kind: 'result_review',
      ticket_id: ticket!.id,
      assignment_id: assignment.id,
      review_id: reviewId,
      evidence_ref: `ev-${reviewId}`,
      summary,
      read: `ticket/${ticket!.id}/review/${reviewId}`,
    })

    // 1. Persisted superseded seq:1 review relay is dropped cleanly, unblocking seq:2.
    const oldReview = {
      id: 'rev-superseded', evidenceRef: 'ev-old', contextRef: 'stale-ctx',
      summary: 'superseded summary', at: new Date().toISOString(),
    }
    const freshReview = {
      id: 'rev-fresh', evidenceRef: 'ev-fresh',
      contextRef: app.engine['reviews'].context(ticket!, assignment),
      summary: 'fresh summary', at: new Date().toISOString(),
    }
    app.store.atomic(() => {
      assignment.resultReviews = [oldReview, freshReview]
      assignment.report = { state: 'waiting', summary: 'fresh summary', at: freshReview.at }
      app.store.tickets.save(ticket!)
      app.effects.enqueue('relay', oldReview.id, { text: reviewCard(oldReview.id, oldReview.summary) })
      app.effects.enqueue('relay', freshReview.id, { text: reviewCard(freshReview.id, freshReview.summary) })
    })
    await vi.waitFor(() => {
      expect(app.effects.pending('relay', oldReview.id)).toBe(false)
      expect(native.deliveries.some(item => item.text.includes('rev-fresh'))).toBe(true)
    }, { timeout: 5000 })
    expect(native.deliveries.some(item => item.text.includes('rev-superseded'))).toBe(false)

    // 2. Calling sessions.relay() on a newer review immediately cancels queued prior review & retry rows.
    const settings = app.store.settings()
    app.store.saveSettings(settings.paused ? settings : { ...settings, paused: true })
    const revPrior = {
      id: 'rev-prior', evidenceRef: 'ev-prior', contextRef: 'prior-ctx',
      summary: 'prior summary', at: new Date().toISOString(),
      modelFailure: {
        code: 'PROVIDER' as const, cause: 'TIMEOUT' as const, model: 'test', turn: 1,
        reportRef: 'ref-1', attempt: 1, routerRequestSeq: 99, at: new Date().toISOString(),
      },
    }
    const revNewest = {
      id: 'rev-newest', evidenceRef: 'ev-newest', contextRef: 'mismatch-ctx',
      summary: 'newest summary', at: new Date().toISOString(),
    }
    const priorRetryKey = retryRelay(revPrior.id, revPrior.modelFailure.turn, undefined, revPrior.modelFailure.routerRequestSeq)
    app.store.atomic(() => {
      assignment.resultReviews = [revPrior, revNewest]
      assignment.report = { state: 'waiting', summary: 'newest summary', at: revNewest.at }
      app.store.tickets.save(ticket!)
      app.effects.enqueue('relay', revPrior.id, { text: reviewCard(revPrior.id, revPrior.summary) })
      app.effects.enqueue('relay', priorRetryKey, {
        text: reviewCard(revPrior.id, revPrior.summary),
        retry: {
          kind: 'review', id: revPrior.id, turn: 1, ticketId: ticket!.id,
          assignmentId: assignment.id, routerRequestSeq: 99,
        },
      })
      app.sessions.relay(revNewest.id, reviewCard(revNewest.id, revNewest.summary))
    })
    expect(app.effects.pending('relay', revPrior.id)).toBe(false)
    expect(app.effects.pending('relay', priorRetryKey)).toBe(false)
    expect(app.effects.pending('relay', revNewest.id)).toBe(true)

    // 3. Current undecided review with transient contextRef mismatch stays retryable (not dropped).
    app.store.saveSettings({ ...app.store.settings(), paused: false })
    expect(app.sessions['routerEnvelope'](revNewest.id, reviewCard(revNewest.id, revNewest.summary))).toBeTruthy()
    await expect(app.sessions.prompt(app.masterId, revNewest.id, reviewCard(revNewest.id, revNewest.summary), 'steer'))
      .rejects.toThrow('核对结果已经变化，请重新查看。')
  } finally {
    await runtime.close()
  }
}, 15_000)
