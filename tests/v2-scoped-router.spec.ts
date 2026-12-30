import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Engine } from '../src/core/index.ts'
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

it('records exactly one dispatch when MasterAssessor releases the evaluation inside the scoped Sessions command', async () => {
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const native = controlledNative()
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '分派组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' },
    workerTools: ['read'], maxWorkers: 1 }, {
    run: async () => { throw new Error('A gateway submission should not require a chat turn') },
    cancel: async () => ({}),
  }, { native: native.native })
  try {
    await runtime.ready
    const app = runtime['original'].runtime
    const release = vi.spyOn(app.assessor, 'release')
    const text = '只读检查本次提交的改动清单。'
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'conversation', userMessageId: 'request', source: 'user', text, at: new Date().toISOString() } })
    const turn = await vi.waitFor(() => {
      const candidate = native.deliveries.find(item => item.text.startsWith('{') && JSON.parse(item.text).kind === 'candidate')
      if (!candidate) throw new Error('Waiting for the original router card')
      return candidate
    }, { timeout: 5000 })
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
  const pending = runScopedRouterTurn(router, input, owner, 100)
  const first = router.lookup(input.requestId)!
  const fresh = router.failed(input, first, 'EMPTY_RESPONSE')
  if (fresh.state !== 'run') throw new Error('Expected new epoch')
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toMatchObject({ state: 'unknown', request: { routerRequestSeq: fresh.request.routerRequestSeq } })
  expect(router.isActive(fresh.request)).toBe(true)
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
