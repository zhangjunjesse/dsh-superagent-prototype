/** Real domain commands, durable store, effect queue, Sessions and DshExecutor at the controlled native boundary. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { TextCache } from '../src/app/cache.ts'
import { Commands } from '../src/infra/commands.ts'
import { Effects } from '../src/app/effects.ts'
import { Prompts } from '../src/app/prompts.ts'
import { Sessions } from '../src/app/sessions.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { Engine, key, latestAssignment, type DelegationAuthority, type Policy, type Trigger } from '../src/core/index.ts'
import { WorkerHelpRequestSchema, workerHelpNativeRequestId, workerHelpSnapshot, workerHelpWaiting, type WorkerHelpRequest } from '../src/core/worker-help.ts'
import { DshExecutor, workerSessionId } from '../src/executor/dsh.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { controlledNative } from './fixtures/native-ports.ts'

const opened: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of opened.splice(0)) await close(); vi.useRealTimers() })
function setup(pull = true, turn?: () => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'worker-help-'))
  const store = new Store(join(directory, 'core.sqlite'))
  const board = new HealthBoard(), effects = new Effects(store, board)
  const context = new Context(), controlled = controlledNative(turn), native = controlled.native
  const prompts = new Prompts(store, () => 100_000, () => [], () => false)
  const commands = new Commands(() => { throw new Error('No external deployment') }, {}, new AbortController().signal)
  const toolHost = (): ExecutorToolsHost => ({ store, sessions, engine,
    github: { configured: () => false } as ExecutorToolsHost['github'],
    resources: { store, context, native: native.sessions, prompts, commands, masterId: 'router', pages: new TextCache(100_000),
      promptVersion: () => prompts.current(), mayRead: () => true, feishuPageSize: () => 20, sourceLink: async () => ({}) },
    sendReplies: async () => {} })
  const sessions: Sessions = new Sessions({ context, native: native.sessions, store, effects, masterDirectory: directory,
    prompts, health: board.claim('models'), masterId: 'router',
    lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: (_agent, ticket) =>
      ticket ? executorTools(toolHost(), ticket) : [], router: () => engine.router, retryReview: () => {}, workerTools: () => [] })
  const authority: DelegationAuthority = { delegationId: 'parent-link', parentInstanceId: 'parent', parentTicketId: 'upper-ticket',
    parentAssignmentId: 'upper-assignment', parentDecisionId: 'upper-decision', tools: [] }
  const trigger: Trigger = { id: 'request', source: 'delegation', threads: [{ source: 'delegation', id: 'request' }],
    actor: { source: 'delegation', id: 'parent' }, human: false, addressed: 'direct', text: 'Check the UI',
    at: new Date().toISOString(), meta: { delegationId: authority.delegationId, taskContext: pull ? { materialMode: 'pull' } : {} },
    dispatch: { commandId: 'request-command', payloadHash: key('test'), operation: 'new', expectedInitialRecipients: [] } }
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => false, admitsInferred: () => false }
  let allowed = true
  const start = vi.fn(), stop = vi.fn()
  const engine: Engine = new Engine({ repo: store, policy: () => policy,
    scope: { scope: () => ({ listened: true, observed: false }) }, assessor: { request: vi.fn(), release: vi.fn() },
    executor: { start, stop, deliver: (ticket, assignment) => executor.deliver(ticket, assignment) },
    delegation: { authorize: item => item.id === trigger.id ? authority : undefined, revalidate: () => allowed },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  const executor = new DshExecutor({ context, engine, sessions, store, effects, native: native.executor,
    health: board.claim('worker'), machine: { stateDir: directory }, lifetime: new AbortController().signal,
    closing: () => false, paused: () => policy.paused, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined })
  executor.install()
  executor.resume()
  engine.receive(trigger)
  const id = engine.decide(trigger.id, { kind: 'accept', title: 'Test', scope: 'Test UI only', reason: 'delegated' }).ticketId!
  const current = () => store.tickets.get(id)!
  const assignment = latestAssignment(current())!.id
  engine.assignmentStarted(id, assignment)
  const session = workerSessionId(id)
  sessions.install()
  controlled.sessions.set(session, { id: session, status: 'idle' })
  // The native fixture creates a history when a Session is first ensured.
  const ensure = () => native.sessions.ensure({ sessionId: session, cwd: directory, title: 'Check UI', role: 'worker', model: null })
  const report = () => executorTools(toolHost(), current())
    .find(tool => tool.name === 'orchestrator_report')!
  const ask = (missing: string, wait = false) => engine.report(id, { state: 'progress', summary: 'Working',
    workerHelp: { request: { missing, wait } } }).workerHelp!.requests.at(-1)!
  const answer = (request: WorkerHelpRequest, text = 'See verified source') =>
    engine.answerWorkerHelp(id, assignment, { id: request.id, revision: request.revision, text }, authority.delegationId)
  const drain = async () => { effects.start(); await effects.idle('delivery'); await controlled.idle(); await Promise.resolve() }
  opened.push(async () => {
    await effects.drain()
    await controlled.idle()
    await new Promise(resolve => setImmediate(resolve))
    executor.dispose(); sessions.dispose(); store.close(); rmSync(directory, { recursive: true, force: true })
  })
  return { id, current, report, sessions, ask, answer, store, engine, start, executor, effects, controlled, ensure, session, assignment,
    drain, policy, revoke() { allowed = false } }
}

describe('Worker help within the original pull delegation', () => {
  it('requires an authenticated pull delegation and prevents role or authority injection', async () => {
    const old = setup(false)
    expect(() => old.ask('base')).toThrow(/authorized/)
    expect(() => old.report().schema.parse({ state: 'progress', summary: 'gap', help: { missing: 'base' } })).toThrow()
    const h = setup(), report = h.report()
    const args = { state: 'progress', summary: 'gap', help: { missing: 'base' } }
    expect(() => report.schema.parse({ ...args, help: { ...args.help, assignmentId: 'forged' } })).toThrow()
    await expect(report.execute(report.schema.parse({ ...args, human_action: 'help' }), new AbortController().signal)).rejects.toThrow(/separately/)
    await expect(report.execute(report.schema.parse(args), new AbortController().signal)).resolves.toMatchObject({
      worker_help: { sequence: 1, requests: [{ missing: 'base', status: 'open', assignmentId: h.assignment }] } })
    const request = h.current().workerHelp!.requests[0]!
    expect(() => h.engine.answerWorkerHelp(h.id, h.assignment, { ...pick(request), text: 'wrong parent' }, 'other')).toThrow(/parent/)
    h.policy.paused = true
    expect(() => h.answer(request)).toThrow(/authorized/)
    h.policy.paused = false
    h.revoke()
    expect(() => h.answer(request)).toThrow(/authorized/)
    expect(h.current().inputs).toHaveLength(0)
  })
  it('keeps human attention, prevents false readiness, and applies each answer once after native consumption', async () => {
    const h = setup()
    await h.ensure()
    h.engine.report(h.id, { state: 'progress', summary: 'Question', question: 'Choose theme' })
    const attention = h.current().attention
    const first = h.ask('base')
    expect(h.ask('base')).toEqual(first)
    const second = h.ask('candidate', true)
    expect(workerHelpWaiting(h.current())).toBe(true)
    h.engine.report(h.id, { state: 'progress', summary: 'Later progress' })
    expect(workerHelpSnapshot(h.current()).requests).toHaveLength(2)
    const resolve = () => h.engine.report(h.id, { state: 'progress', summary: 'Verified', workerHelp: { resolved: [first.id, second.id] } })
    const ready = () => h.engine.report(h.id, { state: 'ready', summary: 'Done' })
    expect(ready).toThrow(/Worker help/)
    h.answer(second); h.answer(first); h.answer(second)
    expect(() => h.answer(first, 'conflict')).toThrow(/Conflicting/)
    expect(h.current().inputs).toHaveLength(2)
    expect(workerHelpWaiting(h.current())).toBe(false)
    expect(resolve).toThrow(/Read/)
    expect(ready).toThrow(/Worker help/)
    await h.drain()
    expect(h.controlled.deliveries).toHaveLength(1)
    expect(JSON.parse(h.controlled.deliveries[0]!.text).answers.map((answer: { id: string }) => answer.id)).toEqual([second.id, first.id])
    expect(h.current().attention).toEqual(attention)
    expect(h.current().inputs.every(row => row.kind === 'worker-help' && row.readAt && row.deliveredTo === h.assignment)).toBe(true)
    expect(ready).toThrow(/Worker help/)
    expect(resolve().workerHelp!.sequence).toBe(6)
    expect(ready().ended?.outcome).toEqual('completed')
  })
  it('resumes verification after a history-first read despite an older blocked report and no delivery acknowledgement', () => {
    const h = setup()
    const request = h.ask('source')
    h.engine.report(h.id, { state: 'blocked', summary: 'Waiting for a source' })
    h.answer(request)
    h.engine.inputsRead(h.id, h.current().undelivered)
    h.engine.assignmentInterrupted(h.id, h.assignment)
    const replacement = latestAssignment(h.current())!
    expect(replacement.id).not.toBe(h.assignment)
    expect(h.current().workerHelp!.requests).toMatchObject([{ id: request.id, status: 'answered', assignmentId: replacement.id }])
    expect(h.current().undelivered).not.toContain(h.current().inputs[0]!.id)
  })
  it('retains explicit wait across restart, but never sleeps through an earlier committed answer', async () => {
    const h = setup()
    await h.ensure()
    const request = h.ask('base', true)
    h.executor.resume()
    await vi.waitFor(() => expect(latestAssignment(h.current())?.report?.state).toBe('waiting'))
    expect(h.start).toHaveBeenCalledTimes(1)
    h.answer(request)
    h.executor.resume()
    await h.drain()
    expect(h.current().assignments).toHaveLength(1)
    expect(h.controlled.deliveries).toHaveLength(1)
    expect(h.current().undelivered).toEqual([])
  })
  it('preserves the request identity and requeues unread answers only on a confirmed transfer', () => {
    const h = setup()
    const first = h.ask('base'), second = h.ask('candidate')
    h.answer(first); h.answer(second)
    const ids = h.current().undelivered
    h.engine.inputsRead(h.id, [ids[0]!])
    h.engine.inputsDelivered(h.id, h.assignment, ids)
    h.engine.assignmentInterrupted(h.id, h.assignment)
    const next = h.current()
    expect(next.undelivered).not.toContain(ids[0])
    expect(next.undelivered).toContain(ids[1])
    const transferred = workerHelpSnapshot(next)
    expect(transferred.transferCount).toBe(2)
    expect(transferred.requests.map(item => item.id)).toEqual([first.id, second.id])
    expect(transferred.requests.every(item => item.assignmentId === latestAssignment(next)?.id)).toBe(true)
    expect(() => h.answer(first)).toThrow(/authorized/)
  })
  it('keeps the original answer ids but replaces an acknowledged unread native offer after the worker stops', async () => {
    const h = setup()
    await h.ensure()
    const both = [h.ask('base'), h.ask('version')]
    both.forEach(item => h.answer(item))
    const ids = h.current().undelivered
    const offers: string[] = []
    vi.spyOn(h.controlled.native.sessions, 'deliver').mockImplementationOnce(async (input, callbacks) => {
      offers.push(input.requestId)
      callbacks?.authorize?.()
      callbacks?.accepted?.()
    })
    await h.drain()
    expect(offers).toEqual([key(workerHelpNativeRequestId(h.assignment, ids))])
    expect(h.current().undelivered).toEqual([])
    expect(h.current().inputs.map(row => row.kind === 'worker-help' && row.readAt)).toEqual([null, null])
    // A late idle report cannot consume the input the old Worker never took.
    h.engine.report(h.id, { state: 'waiting', summary: 'Finishing prior work' })
    h.executor.resume()
    await vi.waitFor(() => expect(h.current().assignments.length).toBe(2))
    const replacement = latestAssignment(h.current())!
    expect(h.current().undelivered.slice(0, 2)).toEqual(ids)
    h.engine.assignmentStarted(h.id, replacement.id)
    await h.drain()
    const answers = h.controlled.deliveries.filter(item => item.text.includes('worker-help'))
    expect(answers).toHaveLength(1)
    expect(answers[0]!.requestId).not.toBe(offers[0])
    expect(answers[0]!.requestId).toBe(key(workerHelpNativeRequestId(replacement.id, ids)))
    expect(h.current().inputs.slice(0, 2).every(row => row.kind === 'worker-help' && row.readAt && row.deliveredTo === replacement.id)).toBe(true)
    expect(workerHelpSnapshot(h.current()).requests.map(item => item.id)).toEqual(both.map(item => item.id))
  })
  it('retains the inbox if a native prompt returns without either an acceptance or a persisted input', async () => {
    const h = setup()
    await h.ensure()
    h.answer(h.ask('base'))
    vi.spyOn(h.controlled.native.sessions, 'deliver').mockResolvedValueOnce()
    await h.drain()
    expect(h.current().undelivered).toHaveLength(1)
    expect(h.current().delivery?.error).toContain('missing from native inbox')
  })
  it('supersedes a transient retry with a queued answer after the original cooldown, even after recovery', async () => {
    const h = setup()
    await h.ensure()
    const request = h.ask('base')
    h.controlled.emit({ kind: 'error', sessionId: h.session, error: new Error('HTTP 503 temporarily unavailable') })
    const due = h.current().workerHelp!.retry!.due
    expect(due).toBeGreaterThan(Date.now())
    h.answer(request)
    h.executor.resume()
    await h.drain()
    expect(h.controlled.deliveries).toHaveLength(0)
    expect(h.current().workerHelp!.retry!.due).toBe(due)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(due + 3000)
    await h.drain()
    expect(h.current().workerHelp!.retry).toBeUndefined()
    expect(h.controlled.deliveries).toHaveLength(1)
    expect(h.controlled.deliveries[0]!.text).toContain(request.id)
  })
  it('charges consecutive transient failures to the same retry budget even when every failed turn goes idle', async () => {
    const error = new Error('HTTP 503 temporarily unavailable')
    const h = setup(true, async () => { throw error })
    await h.ensure()
    h.ask('base')
    vi.useFakeTimers({ toFake: ['Date'] })
    h.controlled.emit({ kind: 'error', sessionId: h.session, error })
    h.controlled.emit({ kind: 'status', sessionId: h.session, status: 'idle', cancelled: false })
    await h.drain()
    for (let attempt = 1; attempt <= 3; ++attempt) {
      const retry = h.current().workerHelp?.retry
      expect(retry?.attempts).toBe(attempt)
      expect(retry!.due - Date.now()).toBe(15_000 * 2 ** (attempt - 1))
      vi.setSystemTime(retry!.due)
      await h.drain()
    }
    expect(h.current().workerHelp?.retry).toBeUndefined()
    expect(latestAssignment(h.current())?.report?.state).toBe('failed')
    expect(h.controlled.deliveries).toHaveLength(3)
  })
  it('rechecks the native assignment and current delegation even without native file access', async () => {
    const h = setup()
    await h.ensure()
    const ask = (assignment: string) => h.controlled.api().tool(h.session, 'orchestrator_report',
      { state: 'progress', summary: 'Checking', help: { missing: 'source' } }, new AbortController().signal, assignment, false)
    await expect(ask('different')).rejects.toThrow(/obsolete/)
    await expect(ask(h.assignment)).resolves.toMatchObject({ worker_help: { sequence: 1 } })
    h.answer(h.current().workerHelp!.requests[0]!)
    h.revoke()
    await expect(ask(h.assignment)).rejects.toThrow()
    await h.drain()
    expect(h.controlled.deliveries).toHaveLength(0)
    expect(h.current().delivery?.error).toContain('authorized')
    expect(h.current().undelivered).toHaveLength(1)
  })
  it('does not borrow the extra human slot when a second Worker is running', async () => {
    const h = setup()
    await h.ensure()
    const settings = h.store.settings()
    settings.executor.maxWorkers = 1
    vi.spyOn(h.store, 'settings').mockReturnValue(settings)
    const busy = { ...h.current(), id: 'occupied' }
    h.store.tickets.save(busy)
    h.controlled.sessions.set(workerSessionId(busy.id), { id: workerSessionId(busy.id), status: 'running' })
    h.answer(h.ask('base', true))
    await h.drain()
    expect(h.controlled.deliveries).toHaveLength(0)
    expect(h.current().undelivered).toHaveLength(1)
    h.controlled.sessions.get(workerSessionId(busy.id))!.status = 'idle'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 3000)
    await h.drain()
    expect(h.controlled.deliveries).toHaveLength(1)
  })
  it('discards a stale idle callback when a reply arrives during the native quiet check', async () => {
    const h = setup()
    await h.ensure()
    const request = h.ask('base', true)
    const look = Promise.withResolvers<boolean>()
    const quiet = vi.spyOn(h.controlled.native.executor, 'untilQuiet').mockReturnValueOnce(look.promise)
    h.controlled.emit({ kind: 'status', sessionId: h.session, status: 'idle', cancelled: false })
    await vi.waitFor(() => expect(quiet).toHaveBeenCalledTimes(1))
    h.answer(request)
    look.resolve(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(latestAssignment(h.current())?.report?.state).toBe('progress')
    expect(workerHelpWaiting(h.current())).toBe(false)
    await h.drain()
    expect(h.controlled.deliveries).toHaveLength(1)
  })
  it('lets only the coordinator retire a forwarded revision when its child has replaced it', () => {
    const h = setup()
    const request: WorkerHelpRequest = { id: 'child', revision: 1, sequence: 1, missing: 'base', status: 'open', assignmentId: 'child' }
    const first = h.engine.forwardWorkerHelp(h.id, h.assignment, request, 'one')
    expect(first.forwarded).toBe(true)
    expect(() => h.report().schema.parse({ state: 'progress', summary: 'done', help: { missing: 'base', forwarded: true } })).toThrow()
    expect(() => h.engine.report(h.id, { state: 'progress', summary: 'done', workerHelp: { resolved: [first.id] } })).toThrow()
    expect(() => h.engine.finishForwardedHelp(h.id, h.assignment, first.id)).toThrow()
    h.engine.finishForwardedHelp(h.id, h.assignment, first.id, true)
    h.engine.finishForwardedHelp(h.id, h.assignment, first.id, true)
    const current = workerHelpSnapshot(h.current())
    expect(current.sequence).toBe(2)
    expect(current.requests).toMatchObject([{ id: first.id, forwarded: true, superseded: true, status: 'resolved', revision: 2 }])
    expect(() => WorkerHelpRequestSchema.parse({ ...request, status: 'resolved', superseded: true })).toThrow()
    expect(() => h.answer(first)).toThrow(/Stale/)
    const own = h.ask('base')
    expect(() => h.engine.finishForwardedHelp(h.id, h.assignment, own.id, true)).toThrow()
    expect(() => h.engine.report(h.id, { state: 'ready', summary: 'done' })).toThrow(/Worker help/)
  })
  it('keeps an escalated reply on the coordinator without any local or sibling delivery', () => {
    const h = setup()
    const request: WorkerHelpRequest = { id: 'child-help', revision: 1, sequence: 1, missing: 'base', status: 'open', assignmentId: 'child' }
    const forward = () => h.engine.forwardWorkerHelp(h.id, h.assignment, request, 'one')
    const first = forward()
    expect(forward()).toEqual(first)
    const second = h.engine.forwardWorkerHelp(h.id, h.assignment, request, 'two')
    expect(second.id).not.toBe(first.id)
    h.answer(first)
    expect(h.current().inputs).toMatchObject([{ kind: 'worker-help', answer: { id: first.id } }])
    expect(h.current().undelivered).toEqual([])
    expect(h.effects.pending('delivery')).toBe(false)
    h.engine.finishForwardedHelp(h.id, h.assignment, first.id)
    expect(workerHelpSnapshot(h.current()).requests.map(item => item.status)).toEqual(['resolved', 'open'])
  })
})

function pick(request: WorkerHelpRequest) { return { id: request.id, revision: request.revision } }
