/** Real domain commands, durable store, effect queue, Sessions and DshExecutor at the controlled native boundary. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { TextCache } from '../src/app/cache.ts'
import { Commands } from '../src/infra/commands.ts'
import { Effects } from '../src/app/effects.ts'
import { Prompts } from '../src/app/prompts.ts'
import { Sessions } from '../src/app/sessions.ts'
import { readResource } from '../src/app/resources.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { Engine, failureStatus, key, latestAssignment, reportReference, type DelegationAuthority, type Policy, type Trigger } from '../src/core/index.ts'
import { resultRelay } from '../src/app/notices.ts'
import { WorkerHelpRequestSchema, workerHelpNativeRequestId, workerHelpSnapshot, workerHelpWaiting, type WorkerHelpRequest } from '../src/core/worker-help.ts'
import { DshExecutor, workerSessionId } from '../src/executor/dsh.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { controlledNative, type NativeTurn } from './fixtures/native-ports.ts'

const opened: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of opened.splice(0)) await close(); vi.useRealTimers() })
function setup(pull = true, turn?: (turn: NativeTurn) => Promise<void>, reviewResults = false) {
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
  const retryReview = vi.fn()
  const sessions: Sessions = new Sessions({ context, native: native.sessions, store, effects, masterDirectory: directory,
    mayResumeWorker: (ticketId, assignmentId, launch) => engine.mayResumeWorker(ticketId, assignmentId, launch),
    prompts, health: board.claim('models'), masterId: 'router',
    lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: (_agent, ticket) =>
      ticket ? executorTools(toolHost(), ticket) : [], router: () => engine.router, retryReview, workerTools: () => [] })
  const authority: DelegationAuthority = { delegationId: 'parent-link', parentInstanceId: 'parent', parentTicketId: 'upper-ticket',
    parentAssignmentId: 'upper-assignment', parentDecisionId: 'upper-decision', tools: [] }
  const trigger: Trigger = { id: 'request', source: 'delegation', threads: [{ source: 'delegation', id: 'request' }],
    actor: { source: 'delegation', id: 'parent' }, human: false, addressed: 'direct', text: 'Check the UI',
    at: new Date().toISOString(), meta: { delegationId: authority.delegationId, taskContext: pull ? { materialMode: 'pull' } : {} },
    dispatch: { commandId: 'request-command', payloadHash: key('test'), operation: 'new', expectedInitialRecipients: [] } }
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => false, admitsInferred: () => false }
  const authorized = new Map([[trigger.id, JSON.stringify(trigger)]])
  let allowed = true
  const start = vi.fn(), stop = vi.fn()
  const engine: Engine = new Engine({ repo: store, policy: () => policy,
    resultReview: reviewResults ? { request: (ticket, assignment, review) => sessions.relay(review.id, JSON.stringify({
      kind: 'result_review', ticket_id: ticket.id, assignment_id: assignment.id, review_id: review.id, producer_state: assignment.report?.state,
    })) } : undefined,
    scope: { scope: () => ({ listened: true, observed: false }) }, assessor: { request: vi.fn(), release: vi.fn() },
    executor: { start, stop, deliver: (ticket, assignment) => executor.deliver(ticket, assignment) },
    delegation: { authorize: item => authorized.get(item.id) === JSON.stringify(item) ? authority : undefined, revalidate: () => allowed },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  const executor = new DshExecutor({ context, engine, sessions, store, effects, native: native.executor,
    health: board.claim('worker'), machine: { stateDir: directory }, lifetime: new AbortController().signal,
    closing: () => false, paused: () => policy.paused, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined })
  executor.install()
  executor.resume()
  engine.receive(trigger)
  const id = engine.decide(trigger.id, { kind: 'accept', title: 'Test', scope: 'Test UI only', reason: 'delegated' }).ticketId!
  const current = () => store.tickets.get(id)!
  const append = (text: string, attentionId?: string) => {
    const input: Trigger = { ...trigger, id: 'append', text, at: new Date().toISOString(), threads: [{ source: 'delegation', id: 'append' }],
      meta: { delegationId: authority.delegationId },
      dispatch: { commandId: 'append-command', payloadHash: key(text), operation: attentionId ? 'answer' : 'append', expectedInitialRecipients: [],
        ...(attentionId && { attentionId }),
        targetTicketId: id, controlPrecondition: { mandateDecisionId: current().decisionId } } }
    authorized.set(input.id, JSON.stringify(input))
    engine.receive(input)
    engine.attach(id, input.id)
  }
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
    read: (section: string) => readResource(toolHost().resources, 'ticket/' + id + '/' + section, 0, undefined, id, undefined, assignment),
    drain, policy, append, retryReview, revoke() { allowed = false } }
}

// The controlled worker reads its answer but never verifies it. Only the original
// answer is delivered, then bounded recovery must expose that omission.
function expectSingleAnswerAndBoundedRecovery(h: ReturnType<typeof setup>) {
  const messages = h.controlled.deliveries.filter(turn => turn.sessionId === h.session)
  expect(h.controlled.deliveries.filter(turn => turn.text.includes('worker-help'))).toHaveLength(1)
  expect(h.controlled.deliveries).toHaveLength(4)
  expect(messages.filter(turn => turn.text.includes('worker-help'))).toHaveLength(1)
  expect(messages.slice(1).map(turn => turn.text)).toEqual(Array(3).fill(expect.stringContaining('Continue only unfinished work')))
  expect(new Set(messages.map(turn => turn.requestId)).size).toBe(4)
  expect(latestAssignment(h.current())?.report?.state).toBe('blocked')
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
    expect(h.engine.requestStatus(h.id)).toBe(false)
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
    expect(h.engine.requestStatus(h.id)).toBe(false)
    expect(workerHelpWaiting(h.current())).toBe(true)
    h.executor.resume()
    await vi.waitFor(() => expect(latestAssignment(h.current())?.report?.state).toBe('waiting'))
    expect(h.start).toHaveBeenCalledTimes(1)
    h.answer(request)
    h.executor.resume()
    await h.drain()
    expect(h.current().assignments).toHaveLength(1)
    expectSingleAnswerAndBoundedRecovery(h)
    expect(h.current().undelivered).toEqual([])
  })
  it('a user stop overrides help verification and a queued probe until fresh work arrives', () => {
    const h = setup()
    const request = h.ask('file')
    h.answer(request)
    const ids = h.current().undelivered
    h.engine.inputsDelivered(h.id, h.assignment, ids)
    h.engine.inputsRead(h.id, ids)
    h.engine.report(h.id, { state: 'progress', summary: 'Verifying the answer' })
    expect(h.engine.requestStatus(h.id)).toBe(true)
    h.engine.turnEnded(h.id, h.assignment, true)
    h.engine.assignmentInterrupted(h.id, h.assignment)
    expect(h.current().undelivered).toEqual([])
    expect(latestAssignment(h.current())).toMatchObject({ id: h.assignment, execution: { disposition: 'waiting', attempts: 0 } })
    expect(h.engine.mayResumeWorker(h.id, h.assignment)).toBe(false)
    h.engine.note(h.id, 'New input')
    h.engine.inputsDelivered(h.id, h.assignment, h.current().undelivered)
    expect(h.engine.mayResumeWorker(h.id, h.assignment)).toBe(true)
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
    expectSingleAnswerAndBoundedRecovery(h)
    expect(h.controlled.deliveries[0]!.text).toContain(request.id)
  })
  it.each([['human', false], ['delegated', false], ['delegated', true]] as const)(
    'retries a 503 for a read %s follow-up on an open pull request only while unhandled (reported=%s)', async (source, reported) => {
      const error = new Error('HTTP 503 temporarily unavailable')
      const progress = { state: 'progress', summary: 'Awaiting review' } as const
      let first = true
      const h = setup(false, async turn => {
        if (first) {
          first = false
          if (reported) await turn.tool('orchestrator_report', progress)
          throw error
        }
        await turn.tool('orchestrator_report', progress)
      })
      await h.ensure()
      const pr = { source: 'github', id: '7' }
      h.engine.bindThread(h.id, pr, true)
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      h.engine.report(h.id, progress)
      await vi.advanceTimersByTimeAsync(1)
      if (source === 'delegated') h.append('Check the updated file')
      else h.engine.receive({ id: 'comment', source: pr.source, threads: [pr], human: true, actor: { source: pr.source, id: 'reviewer' },
        at: new Date().toISOString(), text: 'Check the updated file', meta: {} })
      await h.drain()
      const input = h.current().inputs.at(-1)!
      expect(input).toMatchObject({ kind: 'trigger', [source]: true, readAt: expect.any(String), deliveredTo: h.assignment })
      expect(h.current().workerHelp).toBeUndefined()
      expect(h.controlled.errors).toEqual([error])
      await vi.advanceTimersByTimeAsync(14_999)
      expect(h.controlled.deliveries).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await h.drain()
      const requests = [key(input.id)]
      if (!reported) requests.push(key(`retry:${h.assignment}:1`))
      expect(h.controlled.deliveries.map(item => item.requestId)).toEqual(requests)
      expect(h.controlled.errors).toEqual([error])
      expect(h.engine.mayResumeWorker(h.id, h.assignment)).toBe(false)
    })
  it('reconciles an accepted 503 retry for a worker without help history and never fails or replays the prompt', async () => {
    const h = setup(false)
    await h.ensure()
    h.engine.report(h.id, { state: 'progress', summary: 'Checking inputs' })
    const before = latestAssignment(h.current())!.report
    const reconcile = vi.fn(async () => true).mockRejectedValueOnce(new Error('Host still unavailable'))
    h.controlled.native.executor.reconcileDeliveries = reconcile
    const send = vi.spyOn(h.controlled.native.sessions, 'deliver').mockImplementationOnce(async (_input, callbacks) => {
      callbacks?.authorize?.()
      callbacks?.accepted?.()
      throw Object.assign(new Error('commitDelivery interrupted'), { name: 'NativeCommitPending' })
    })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    h.controlled.emit({ kind: 'error', sessionId: h.session, error: new Error('HTTP 503 temporarily unavailable') })
    await vi.advanceTimersByTimeAsync(15_000)
    await h.drain()
    expect(send.mock.calls[0]![0].requestId).toBe(key(`retry:${h.assignment}:1`))
    expect(latestAssignment(h.current())?.report).toEqual(before)
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(h.session)
    expect(h.effects.pending('delivery', h.id)).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    await h.drain()
    expect(reconcile).toHaveBeenCalledTimes(2)
    expect(h.effects.pending('delivery', h.id)).toBe(false)
    expect(send).toHaveBeenCalledOnce()
    expect(latestAssignment(h.current())?.report).toEqual(before)
  })
  it.each([false, true])('never replays a 503 after an unconfirmed shell command (help history: %s)', async help => {
    const h = setup()
    await h.ensure()
    if (help) h.ask('source')
    const check = vi.fn(async () => true)
    h.controlled.native.executor.pendingShell = check
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    h.controlled.emit({ kind: 'error', sessionId: h.session, error: new Error('HTTP 503 temporarily unavailable') })
    await vi.advanceTimersByTimeAsync(15_000)
    await h.drain()
    expect(check).toHaveBeenCalledExactlyOnceWith(h.session)
    expect(h.controlled.deliveries).toEqual([])
    expect(latestAssignment(h.current())?.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('命令') })
    expect(h.current().workerHelp?.retry).toBeUndefined()
    expect(h.effects.pending('delivery')).toBe(false)
  })
  it.each([
    { state: 'blocked', question: 'Which input is approved?' },
    { state: 'blocked' },
    { state: 'progress', question: 'Which input is approved?' },
    { state: 'waiting' },
  ] as const)('does not wake a pull delegation on provider retry during a real wait %j', async report => {
    for (const duringBackoff of [false, true]) {
      const h = setup()
      await h.ensure()
      h.ask('source')
      const wait = () => h.engine.report(h.id, { ...report, summary: 'Waiting for confirmation' })
      if (!duringBackoff) wait()
      h.controlled.emit({ kind: 'error', sessionId: h.session, error: new Error('HTTP 503 temporarily unavailable') })
      if (duringBackoff) {
        expect(h.current().workerHelp?.retry).toBeDefined()
        wait()
      }
      const before = h.current()
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now() + 60_000)
      await h.drain()
      expect(h.controlled.deliveries).toEqual([])
      expect(h.current().workerHelp?.retry).toBeUndefined()
      expect(latestAssignment(h.current())?.report).toEqual(latestAssignment(before)?.report)
      expect(h.current().attention).toEqual(before.attention)
      vi.useRealTimers()
    }
  })
  it('preserves a new human blocker while checking an older provider retry against the shell journal', async () => {
    const h = setup()
    await h.ensure()
    h.ask('source')
    const check = Promise.withResolvers<boolean>()
    const journal = vi.fn(() => check.promise)
    h.controlled.native.executor.pendingShell = journal
    vi.useFakeTimers({ toFake: ['Date'] })
    h.controlled.emit({ kind: 'error', sessionId: h.session, error: new Error('HTTP 503 temporarily unavailable') })
    vi.setSystemTime(h.current().workerHelp!.retry!.due)
    const drained = h.drain()
    try {
      await vi.waitFor(() => expect(journal).toHaveBeenCalledOnce())
      h.engine.report(h.id, { state: 'blocked', summary: 'Need approval', question: 'Which source is approved?' })
    } finally { check.resolve(true) }
    await drained
    expect(h.controlled.deliveries).toEqual([])
    expect(h.current().workerHelp?.retry).toBeUndefined()
    expect(latestAssignment(h.current())?.report).toMatchObject({ state: 'blocked', summary: 'Need approval' })
    expect(h.current().attention?.question).toBe('Which source is approved?')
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
    expectSingleAnswerAndBoundedRecovery(h)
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
    expectSingleAnswerAndBoundedRecovery(h)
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
  it('keeps a resolved forwarding unchanged when cleanup repeats after authorization has expired', () => {
    const h = setup()
    const forwarded = h.engine.forwardWorkerHelp(h.id, h.assignment, { id: 'nested', revision: 1, sequence: 1,
      missing: 'archive', status: 'open', assignmentId: 'child' }, 'supplier')
    h.answer(forwarded)
    h.engine.finishForwardedHelp(h.id, h.assignment, forwarded.id)
    const resolved = h.current()
    h.revoke()
    h.engine.finishForwardedHelp(h.id, h.assignment, forwarded.id, true)
    expect(h.current()).toEqual(resolved)
  })
  it('keeps genuine local help pending through a rejected review continuation', () => {
    const h = setup()
    const local = h.ask('local archive')
    const review = h.engine.stageResultReview(h.id, h.assignment, 'evidence', 'Independent checks complete')
    expect(() => h.engine.resolveResultReview(h.id, h.assignment, review.id, { kind: 'continue',
      summary: 'Continue verification', instructions: 'Check the archive.' })).toThrow(/Cannot reassign pending Worker help/)
    expect(h.current().workerHelp?.requests).toEqual([local])
    expect(latestAssignment(h.current())?.resultReviews?.at(-1)?.decision).toBeUndefined()
  })
  it.each(['both', 'index', 'request'])('keeps escalated replies private with forwarding markers on %s', async marker => {
    const h = setup()
    const request: WorkerHelpRequest = { id: 'child-help', revision: 1, sequence: 1, missing: 'base', status: 'open', assignmentId: 'child' }
    const forward = () => h.engine.forwardWorkerHelp(h.id, h.assignment, request, 'one')
    const first = forward()
    expect(forward()).toEqual(first)
    const second = h.engine.forwardWorkerHelp(h.id, h.assignment, request, 'two')
    expect(second.id).not.toBe(first.id)
    const ticket = h.current()
    if (marker === 'request') delete ticket.workerHelp!.forwarded
    if (marker === 'index') delete ticket.workerHelp!.requests[0]!.forwarded
    h.store.tickets.save(ticket)
    h.answer(first)
    expect(h.current().inputs).toMatchObject([{ kind: 'worker-help', answer: { id: first.id } }])
    expect(h.current().undelivered).toEqual([])
    expect(h.effects.pending('delivery')).toBe(false)
    await expect(h.read('inputs')).resolves.toMatchObject({ items: [] })
    await expect(h.read('input/' + h.current().inputs[0]!.id)).rejects.toThrow(/Unknown ticket input/)
    h.engine.finishForwardedHelp(h.id, h.assignment, first.id)
    expect(workerHelpSnapshot(h.current()).requests.map(item => item.status)).toEqual(['resolved', 'open'])
  })
})

function pick(request: WorkerHelpRequest) { return { id: request.id, revision: request.revision } }

describe('guarded local Worker recovery', () => {
  const idle = (h: ReturnType<typeof setup>) => h.controlled.emit({ kind: 'status', sessionId: h.session, status: 'idle', cancelled: false })
  it.each(['revoked mandate', 'new blocker'])('withdraws an accepted recovery launch with a pending restart note after a %s', async change => {
    const h = setup()
    await h.ensure()
    h.engine.report(h.id, { state: 'progress', summary: 'Checking inputs' })
    h.engine.assignmentInterrupted(h.id, h.assignment)
    const assignment = latestAssignment(h.current())!
    expect(h.current().assignments[0]!.endedReason).toBe('hostRestarted')
    expect(h.current().undelivered).toEqual([key('input', h.id, 'restart', assignment.id)])
    h.engine.assignmentStarted(h.id, assignment.id)
    const request = key(`assignment:${h.id}:${assignment.id}`)
    const launch = () => h.sessions.nativePolicy(h.session, false, request)
    expect(launch()).toMatchObject({ assignmentRequestId: request, mayResumeWorker: true })
    expect(h.sessions.nativePolicy(h.session, false, key('unrelated')).mayResumeWorker).toBe(false)
    if (change === 'revoked mandate') h.revoke()
    else h.engine.report(h.id, { state: 'blocked', summary: 'Approval needed' })
    expect(launch().mayResumeWorker).toBe(false)
  })

  it.each(['revoked mandate', 'new blocker'])('withdraws native continuation eligibility after owner acceptance and a %s', async change => {
    const h = setup()
    await h.ensure()
    h.engine.workerQuiet(h.id, h.assignment, 0)
    const request = latestAssignment(h.current())!.execution!.requestId!
    h.engine.continuationAccepted(h.id, h.assignment, request)
    expect(h.engine.mayResumeWorker(h.id, h.assignment)).toBe(true)
    expect(h.sessions.nativePolicy(h.session, false)).toMatchObject({
      mayResumeWorker: true, assignmentRequestId: key(`assignment:${h.id}`),
    })
    if (change === 'revoked mandate') h.revoke()
    else h.engine.report(h.id, { state: 'blocked', summary: 'Approval needed' })
    expect(h.engine.mayResumeWorker(h.id, h.assignment)).toBe(false)
    expect(h.sessions.nativePolicy(h.session, false)).toMatchObject({ mayResumeWorker: false })
    expect(latestAssignment(h.current())!.execution?.userCancelled).toBeUndefined()
  })

  it('a direct user abort recorded only in native history never grants a continuation', async () => {
    const h = setup()
    await h.ensure()
    h.engine.report(h.id, { state: 'progress', summary: 'In progress' })
    vi.spyOn(h.controlled.native.executor, 'events').mockResolvedValueOnce([
      { type: 'turn/end', seq: SessionSeq(1), time: Date.now(), data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    ])
    idle(h)
    await vi.waitFor(() => expect(latestAssignment(h.current())?.execution).toMatchObject({ userCancelled: true, disposition: 'waiting', attempts: 0 }))
    expect(h.engine.mayResumeWorker(h.id, h.assignment)).toBe(false)
    expect(h.sessions.nativePolicy(h.session, false).userCancelled).toBe(true)
    await h.drain()
    expect(h.controlled.deliveries).toEqual([])
    expect(h.effects.pending('delivery')).toBe(false)
  })

  it('relays only a result review for the blocker when a reviewed continuation exhausts all three turns', async () => {
    const h = setup(true, async turn => {
      await turn.tool('orchestrator_report', { state: 'progress', summary: 'Checking remaining work' })
    }, true)
    const initial = h.engine.stageResultReview(h.id, h.assignment, 'partial-result', 'Still missing evidence')
    const next = h.engine.resolveResultReview(h.id, h.assignment, initial.id, {
      kind: 'continue', summary: 'Remaining evidence is required', instructions: 'Check remaining files',
    })
    const assignment = latestAssignment(next)!
    expect(assignment.continuation?.reviewId).toBe(initial.id)
    h.engine.assignmentStarted(h.id, assignment.id)
    await h.ensure()
    const relay = vi.spyOn(h.sessions, 'relay')
    h.engine.report(h.id, { state: 'progress', summary: 'Checking remaining work' })
    idle(h)
    await h.drain()
    await vi.waitFor(() => expect(latestAssignment(h.current())?.report?.state).toBe('blocked'))
    const blocked = latestAssignment(h.current())!
    expect(blocked.execution?.attempts).toBe(3)
    expect(h.controlled.errors).toEqual([])
    expect(h.controlled.deliveries).toHaveLength(3)
    expect(blocked.resultReviews).toHaveLength(1)
    expect(blocked.resultReviews![0]!.summary).toBe(blocked.report!.summary)
    const cards = relay.mock.calls.map(([, text]) => JSON.parse(text))
    expect(cards.map(card => [card.kind, card.state ?? card.producer_state])).toEqual([
      ['worker_report', 'progress'], ['worker_report', 'progress'], ['worker_report', 'progress'], ['result_review', 'blocked'],
    ])
    expect(cards.at(-1)).toMatchObject({ assignment_id: assignment.id, review_id: blocked.resultReviews![0]!.id })
  })
  it.each(['progress', 'waiting'] as const)('a status-only progress reply respects the original %s obligation through idle and restart', async state => {
    const h = setup(true, async turn => {
      await turn.tool('orchestrator_report', { state: 'progress', summary: 'Still checking' })
    })
    await h.ensure()
    h.engine.report(h.id, { state, summary: 'Checking' })
    expect(h.engine.requestStatus(h.id)).toBe(true)
    expect(h.engine.requestStatus(h.id)).toBe(false)
    await h.drain()
    const current = () => latestAssignment(h.current())!
    await vi.waitFor(() => expect(current().execution?.disposition).toBe(state === 'waiting' ? 'waiting' : 'handoff'))
    expect(h.controlled.errors).toEqual([])
    const messages = h.controlled.deliveries.filter(turn => turn.sessionId === h.session)
    expect(messages[0]!.text).toContain('status-only')
    expect(current().deliveredAt).toBeUndefined()
    expect(current().execution?.lastWorkerReport?.state).toBe('progress')
    const reports = h.store.db.prepare("SELECT value FROM effect WHERE kind='relay' ORDER BY seq").all()
      .map(row => JSON.parse(JSON.parse(String(row.value)).text))
    if (state === 'waiting') {
      expect(messages).toHaveLength(1)
      expect(reports).toEqual([])
      expect(current().execution).toMatchObject({ attempts: 0, turnPurpose: 'status', disposition: 'waiting' })
    } else {
      expect(messages.slice(1).map(item => item.text)).toEqual(Array(3).fill(expect.stringContaining('Continue only unfinished work')))
      expect(new Set(messages.map(item => item.requestId)).size).toBe(4)
      expect(current().report?.state).toBe('blocked')
      expect(reports.map(r => r.state)).toEqual(['progress', 'progress', 'progress', 'blocked'])
      expect(reports[0]).toMatchObject({ kind: 'worker_report', last_worker_report: { state: 'progress' },
        managed_background_work: false, turn_purpose: 'status', continuation_required: true })
      expect(reports.at(-1)).toMatchObject({ last_worker_report: { state: 'progress' },
        managed_background_work: false, turn_purpose: 'continuation', continuation_required: false })
    }
    h.executor.resume()
    await h.drain()
    expect(h.current().assignments).toHaveLength(1)
    expect(h.controlled.deliveries).toHaveLength(messages.length)
  })

  it('keeps a failed observation out of implementation retries', async () => {
    const h = setup()
    await h.ensure()
    h.engine.report(h.id, { state: 'waiting', summary: 'Waiting for a reply' })
    expect(h.engine.requestStatus(h.id)).toBe(true)
    h.engine.inputsDelivered(h.id, h.assignment, h.current().undelivered)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    h.controlled.emit({ kind: 'error', sessionId: h.session, error: new Error('HTTP 503 temporarily unavailable') })
    idle(h)
    await vi.advanceTimersByTimeAsync(60_000)
    await h.drain()
    expect(h.controlled.deliveries).toEqual([])
    expect(latestAssignment(h.current())?.report).toMatchObject({ state: 'waiting' })
    expect(h.engine.requestStatus(h.id)).toBe(true)
  })

  it('does not report a delayed retry failure after the owner begins shutdown', async () => {
    const h = setup()
    await h.ensure()
    let stopping = false
    h.controlled.native.executor.lifecycleStopping = () => stopping
    const before = h.current(), gate = Promise.withResolvers<void>()
    const send = vi.spyOn(h.controlled.native.sessions, 'deliver').mockReturnValueOnce(gate.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    h.controlled.emit({ kind: 'error', sessionId: h.session, error: new Error('HTTP 503 temporarily unavailable') })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(send).toHaveBeenCalledOnce()
    stopping = true
    gate.reject(new Error('Stopped during delivery'))
    await new Promise(resolve => setImmediate(resolve))
    expect(h.current()).toEqual(before)
    expect(h.effects.pending('relay')).toBe(false)
  })

  it.each(['cancel', 'stopBackground', 'whenIdle'] as const)('blocks recovery if %s fails before a replacement can run', async method => {
    const h = setup()
    await h.ensure()
    h.engine.report(h.id, { state: 'progress', summary: 'Running' })
    vi.spyOn(h.controlled.native.executor, method).mockRejectedValueOnce(new Error('Stop unconfirmed'))
    h.executor.resume()
    await vi.waitFor(() => expect(latestAssignment(h.current())?.report?.state).toBe('blocked'))
    expect(latestAssignment(h.current())?.execution?.lastWorkerReport).toBeNull()
    expect(h.current().assignments[0]!.execution?.lastWorkerReport?.state).toBe('progress')
    expect(h.controlled.deliveries).toEqual([])
    expect(h.effects.pending('relay')).toBe(true)
  })

  it('expires an older probe before recording a help wait and never wakes the waiter at restart', async () => {
    const h = setup()
    await h.ensure()
    h.engine.report(h.id, { state: 'progress', summary: 'Checking' })
    expect(h.engine.requestStatus(h.id)).toBe(true)
    h.ask('missing input', true)
    expect(workerHelpWaiting(h.current())).toBe(true)
    h.executor.resume()
    await h.drain()
    expect(h.current().assignments).toHaveLength(1)
    expect(h.controlled.deliveries).toEqual([])
    expect(workerHelpWaiting(h.current())).toBe(true)
  })

  it.each(['whenIdle', 'untilQuiet', 'events'] as const)('fences a lifecycle cancellation while awaiting %s', async method => {
    const h = setup()
    await h.ensure()
    const before = h.engine.report(h.id, { state: 'progress', summary: 'Running' })
    const gate = Promise.withResolvers<void>(), port = h.controlled.native.executor
    let stopping = false
    port.lifecycleStopping = () => stopping
    const wait = method === 'events' ? vi.spyOn(port, 'events').mockImplementationOnce(async () => { await gate.promise; return [] })
      : method === 'untilQuiet' ? vi.spyOn(port, 'untilQuiet').mockImplementationOnce(async () => { await gate.promise; return true })
      : vi.spyOn(port, 'whenIdle').mockImplementationOnce(() => gate.promise)
    idle(h)
    await vi.waitFor(() => expect(wait).toHaveBeenCalled())
    stopping = true
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(h.current()).toEqual(before)
    expect(h.effects.pending('delivery')).toBe(false)
    expect(h.effects.pending('relay')).toBe(false)
    stopping = false
    h.engine.assignmentInterrupted(h.id, h.assignment)
    expect(h.current().assignments[0]?.endedReason).toBe('hostRestarted')
    expect(h.current().inputs).toMatchObject([{ text: expect.stringContaining('host restarted') }])
  })

  it.each(['report', 'turn', 'cancel'] as const)('discards an old history result after a newer %s', async change => {
    const h = setup()
    await h.ensure()
    const gate = Promise.withResolvers<void>()
    const history = vi.spyOn(h.controlled.native.executor, 'events').mockImplementationOnce(async () => { await gate.promise; return [] })
    h.engine.report(h.id, { state: 'progress', summary: 'Earlier' })
    idle(h)
    await vi.waitFor(() => expect(history).toHaveBeenCalled())
    if (change === 'report') h.engine.report(h.id, { state: 'progress', summary: 'Later' })
    else h.controlled.emit({ kind: 'status', sessionId: h.session, status: change === 'turn' ? 'running' : 'idle', cancelled: change === 'cancel' })
    const expected = h.current()
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(h.current()).toEqual(expected)
    expect(latestAssignment(h.current())?.idleAt).toBeUndefined()
    expect(h.effects.pending('delivery')).toBe(false)
    expect(h.effects.pending('relay')).toBe(false)
  })

  it.each(['pending', 'unknown', 'ack'] as const)('blocks instead of repeating uncertain execution (%s)', async reason => {
    const h = setup()
    await h.ensure()
    h.controlled.native.executor.pendingShell = async () => {
      if (reason === 'unknown') throw new Error('Journal unavailable')
      return reason === 'pending'
    }
    if (reason === 'ack') vi.spyOn(h.controlled.native.sessions, 'deliver').mockImplementationOnce(async (_input, callbacks) => {
      callbacks?.authorize?.()
      callbacks?.accepted?.()
      throw new Error('Commit acknowledgment lost')
    })
    h.engine.workerQuiet(h.id, h.assignment, 0)
    await h.drain()
    expect(h.controlled.deliveries.filter(turn => turn.sessionId === h.session)).toEqual([])
    expect(latestAssignment(h.current())?.report?.state).toBe('blocked')
    expect(h.effects.pending('relay')).toBe(true)
    h.engine.assignmentInterrupted(h.id, h.assignment)
    expect(h.current().assignments).toHaveLength(1)
  })

  it('keeps the queued request when the old turn wakes during restart cancellation', async () => {
    const h = setup()
    await h.ensure()
    h.engine.workerQuiet(h.id, h.assignment, 0)
    const queued = latestAssignment(h.current())!.execution!
    expect(queued.disposition).toBe('queued')
    const gate = Promise.withResolvers<void>()
    const stopping = vi.spyOn(h.controlled.native.executor, 'stopBackground').mockReturnValueOnce(gate.promise)
    h.executor.resume()
    await vi.waitFor(() => expect(stopping).toHaveBeenCalledOnce())
    h.controlled.emit({ kind: 'status', sessionId: h.session, status: 'running', cancelled: false })
    h.controlled.emit({ kind: 'status', sessionId: h.session, status: 'idle', cancelled: true })
    gate.resolve()
    expect(latestAssignment(h.current())?.execution).toEqual(queued)
    await h.drain()
    expect(h.controlled.deliveries.filter(turn => turn.sessionId === h.session)[0]?.requestId).toBe(key(queued.requestId!))
  })

  it.each([true, false])('distinguishes its own running event before native acceptance from another wake (own=%s)', async own => {
    const h = setup()
    await h.ensure()
    const session = h.controlled.sessions.get(h.session)!
    let accepted = 0
    const send = vi.spyOn(h.controlled.native.sessions, 'deliver').mockImplementationOnce(async (input, callbacks) => {
      callbacks?.authorize?.()
      session.status = 'running'
      h.controlled.emit({ kind: 'status', sessionId: h.session, status: 'running', cancelled: false,
        deliveryMessageId: own ? `dsh-superagent:${input.requestId}` : 'other-producer' })
      callbacks?.authorize?.()
      callbacks?.accepted?.()
      accepted++
    })
    h.engine.workerQuiet(h.id, h.assignment, 0)
    const request = latestAssignment(h.current())!.execution!.requestId!
    await h.drain()
    expect(send).toHaveBeenCalledOnce()
    expect(accepted).toBe(own ? 1 : 0)
    const state = latestAssignment(h.current())!.execution!
    expect(state).toMatchObject({ disposition: 'active', attempts: own ? 1 : 0, turnPurpose: own ? 'continuation' : 'work' })
    expect(state.requestId).toBe(own ? request : undefined)
    if (own) expect(h.effects.pending('delivery')).toBe(false)
  })

  it('retries an accepted status commit from the delivery effect even after the domain inbox empties', async () => {
    const h = setup()
    await h.ensure()
    h.engine.report(h.id, { state: 'waiting', summary: 'Waiting for details' })
    expect(h.engine.requestStatus(h.id)).toBe(true)
    const request = h.current().undelivered[0]!
    const commit = vi.fn(async () => true)
    h.controlled.native.executor.reconcileDeliveries = commit
    const send = vi.spyOn(h.controlled.native.sessions, 'deliver').mockImplementationOnce(async (_input, callbacks) => {
      callbacks?.authorize?.()
      callbacks?.accepted?.()
      throw Object.assign(new Error('commitDelivery interrupted'), { name: 'NativeCommitPending' })
    })
    await h.drain()
    expect(h.current().undelivered).toEqual([])
    expect(h.effects.pending('delivery')).toBe(true)
    expect(commit).not.toHaveBeenCalled()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 5000)
    await h.drain()
    expect(commit).toHaveBeenCalledExactlyOnceWith(h.session)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0].requestId).toBe(key(request))
    expect(h.effects.pending('delivery')).toBe(false)
    expect(latestAssignment(h.current())?.report?.state).toBe('waiting')
  })

  it('cancels a queued continuation when another turn starts during the journal check', async () => {
    const h = setup()
    await h.ensure()
    const gate = Promise.withResolvers<boolean>(), check = vi.fn(() => gate.promise)
    h.controlled.native.executor.pendingShell = check
    h.engine.workerQuiet(h.id, h.assignment, 0)
    const drained = h.drain()
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce())
    h.controlled.emit({ kind: 'status', sessionId: h.session, status: 'running', cancelled: false })
    gate.resolve(false)
    await drained
    expect(h.controlled.deliveries).toEqual([])
    expect(latestAssignment(h.current())?.execution).toMatchObject({ disposition: 'active', attempts: 0 })
  })
})

it.each(['current', 'legacy'] as const)('keeps the %s blocked report after an answered question internal until its own Router turn ends', async version => {
  const h = setup(false)
  const first = h.engine.report(h.id, { state: 'blocked', summary: 'Choose the input', question: 'Which file?' })
  h.append('Use the selected file.', first.attention!.id)
  const answered = h.current()
  expect(answered.attention?.answeredBy).toBeDefined()
  h.engine.inputsDelivered(h.id, h.assignment, answered.undelivered)
  h.engine.inputsRead(h.id, answered.undelivered)
  const report = h.report(), summary = 'The file is unavailable.'
  const block = () => report.execute(report.schema.parse({ state: 'blocked', summary }), new AbortController().signal)
  await block()
  const ticket = h.current(), assignment = latestAssignment(ticket)!, ref = reportReference(assignment)!
  const status = () => failureStatus(h.current(), ref, { recovering: ticket => !!h.engine.pendingReview(ticket) })
  expect(status()).toBe('held')
  let id = assignment.report!.routerRelay!.id
  expect(h.effects.pending('relay', id)).toBe(true)
  if (version === 'legacy') {
    // Older versions saved the original relay in Effects without recording its owner on the report.
    h.effects.cancel('relay', id)
    delete assignment.report!.routerRelay
    h.store.tickets.save(ticket)
    const body = resultRelay(ticket, 'blocked', summary).text
    id = 'report:' + key('worker-result', ticket.id, ticket.updatedAt, summary, body)
    h.effects.enqueue('relay', id, { text: body })
  }
  const sessionId = 'router', time = Date.now()
  const events: SessionEvent[] = [{ type: 'turn/start', seq: SessionSeq(1), time, data: { turn: 1 } }]
  h.controlled.emit({ kind: 'restored', sessionId, status: 'running', events })
  expect(status()).toBe('held')
  const send = (event: SessionEvent) => h.controlled.emit({ kind: 'event', sessionId, event })
  send({ type: 'turn/end', seq: SessionSeq(2), time, data: { turn: 1, reason: { kind: 'completed' } } })
  expect(status()).toBe('held')
  h.effects.cancel('relay', id)
  send({ type: 'turn/start', seq: SessionSeq(3), time, data: { turn: 2 } })
  send({ type: 'user/message', seq: SessionSeq(4), time, surfaceOp: 'append', data: {
    id: h.sessions.promptedId(id), role: 'user', content: [{ type: 'text', text: summary }],
    source: { kind: 'dsh-superagent', form: 'relay' },
  } })
  expect(status()).toBe('held')
  const done = () => send({ type: 'turn/end', seq: SessionSeq(5), time, data: { turn: 2, reason: { kind: 'completed' } } })
  expect(() => h.store.atomic(() => { done(); throw new Error('cursor failure') })).toThrow('cursor failure')
  expect(status()).toBe('held')
  done()
  expect(status()).toBe('current')
  await block()
  expect(status()).toBe('current')
  expect(h.effects.pending('relay')).toBe(false)
})

it.each(['live', 'restored'] as const)('releases the exact %s canceled Router relay only once its effect is settled', async path => {
  const h = setup(false), report = h.report()
  await report.execute(report.schema.parse({ state: 'blocked', summary: 'Missing an input' }), new AbortController().signal)
  const assignment = latestAssignment(h.current())!, id = assignment.report!.routerRelay!.id
  const status = () => failureStatus(h.current(), reportReference(assignment)!)
  const sessionId = 'router', time = Date.now()
  const events: SessionEvent[] = [
    { type: 'agent/inbox/spliced', seq: SessionSeq(1), time, data: {
      target: 'next-step', start: 0, inserted: [{ id: h.sessions.promptedId(id), role: 'user', content: [{ type: 'text', text: 'Missing an input' }],
        source: { kind: 'dsh-superagent', form: 'relay' } }],
    } },
    { type: 'agent/inbox/spliced', seq: SessionSeq(2), time, data: {
      target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
    } },
  ]
  if (path === 'restored') h.controlled.emit({ kind: 'restored', sessionId, status: 'idle', inboxEmpty: true, events })
  else for (const event of events) h.controlled.emit({ kind: 'event', sessionId, event })
  expect(status()).toBe('held')
  h.effects.cancel('relay', id)
  h.sessions.resumeRouter()
  expect(status()).toBe('current')
})

it.each(['idle', 'running', 'queued', 'in-flight', 'unknown'] as const)(
  'reconciles a Router crash after relay acknowledgement but before user/message (%s)', async state => {
    const h = setup(false), report = h.report(), summary = 'Cannot obtain the requested file.'
    await report.execute(report.schema.parse({ state: 'blocked', summary }), new AbortController().signal)
    const assignment = latestAssignment(h.current())!, relay = assignment.report!.routerRelay!
    const status = () => failureStatus(h.current(), reportReference(assignment)!)
    const sessionId = 'router', time = Date.now()
    const queued: SessionEvent = { type: 'agent/inbox/spliced', seq: SessionSeq(1), time, data: {
      target: 'next-step', start: 0, inserted: [{ id: h.sessions.promptedId(relay.id), role: 'user',
        content: [{ type: 'text', text: summary }], source: { kind: 'dsh-superagent', form: 'relay' } }],
    } }
    const dequeue: SessionEvent = { type: 'agent/inbox/spliced', seq: SessionSeq(2), time, data: {
      target: 'next-step', start: 0, removedCount: 1, inserted: [],
    } }
    const events = state === 'queued' ? [queued] : [queued, dequeue]
    // Native acceptance completes the durable delivery without recording a read.
    const deliver = vi.spyOn(h.controlled.native.sessions, 'deliver').mockImplementation(async (_input, admission) => {
      admission?.authorize?.()
      for (const event of events) h.controlled.emit({ kind: 'event', sessionId, event })
      admission?.accepted?.()
    })
    h.effects.start()
    await h.effects.idle('relay')
    expect(deliver).toHaveBeenCalledOnce()
    expect(h.effects.pending('relay', relay.id)).toBe(false)
    expect(status()).toBe('held')
    const restore = () => h.controlled.emit({ kind: 'restored', sessionId, events,
      status: state === 'running' ? 'running' : 'idle',
      inboxEmpty: state === 'unknown' ? undefined : state === 'idle' || state === 'running' })
    expect(() => h.store.atomic(() => { restore(); throw new Error('cursor failure') })).toThrow('cursor failure')
    expect(status()).toBe('held')
    restore()
    expect(status()).toBe(state === 'idle' ? 'current' : 'held')
    h.controlled.emit({ kind: 'status', sessionId, status: 'idle', cancelled: false })
    expect(status()).toBe(state === 'idle' || state === 'running' ? 'current' : 'held')
    if (state === 'queued' || state === 'in-flight' || state === 'unknown') {
      if (state === 'queued') h.controlled.emit({ kind: 'event', sessionId, event: dequeue })
      h.controlled.emit({ kind: 'event', sessionId, event: { type: 'turn/start', seq: SessionSeq(3), time, data: { turn: 1 } } })
      h.controlled.emit({ kind: 'event', sessionId, event: { type: 'user/message', seq: SessionSeq(4), time,
        surfaceOp: 'append', data: queued.data.inserted[0]! } })
      expect(status()).toBe('held')
      h.controlled.emit({ kind: 'event', sessionId, event: { type: 'turn/end', seq: SessionSeq(5), time,
        data: { turn: 1, reason: { kind: 'completed' } } } })
    }
    expect(status()).toBe('current')
    restore()
    expect(status()).toBe('current')
    expect(deliver).toHaveBeenCalledOnce()
  })

it('retains a durable Router delivery through empty recovery and a fresh enqueue', async () => {
  const h = setup(false), report = h.report(), summary = 'Need the original file.'
  await report.execute(report.schema.parse({ state: 'blocked', summary }), new AbortController().signal)
  const assignment = latestAssignment(h.current())!, relay = assignment.report!.routerRelay!
  const status = () => failureStatus(h.current(), reportReference(assignment)!)
  const sessionId = 'router', time = Date.now()
  const queued: SessionEvent = { type: 'agent/inbox/spliced', seq: SessionSeq(1), time, data: {
    target: 'next-turn', start: 0, inserted: [{ id: h.sessions.promptedId(relay.id), role: 'user',
      content: [{ type: 'text', text: summary }], source: { kind: 'dsh-superagent', form: 'relay' } }],
  } }
  h.controlled.emit({ kind: 'restored', sessionId, status: 'idle', events: [], inboxEmpty: true })
  expect(h.effects.pending('relay', relay.id)).toBe(true)
  expect(status()).toBe('held')
  // The native acknowledgement can race ahead of the new queue event on the bridge.
  vi.spyOn(h.controlled.native.sessions, 'deliver').mockResolvedValue(undefined)
  h.effects.start()
  await h.effects.idle('relay')
  expect(h.effects.pending('relay', relay.id)).toBe(false)
  h.sessions.resumeRouter()
  expect(status()).toBe('held')
  h.controlled.emit({ kind: 'event', sessionId, event: queued })
  h.controlled.emit({ kind: 'status', sessionId, status: 'idle', cancelled: false })
  expect(status()).toBe('held')
  h.controlled.emit({ kind: 'event', sessionId, event: { type: 'agent/inbox/spliced', seq: SessionSeq(2), time,
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } })
  expect(status()).toBe('current')
})

it.each(['drained', 'still queued', 'live claim', 'unknown', 'pending effect'] as const)(
  'reconciles an unread pre-crash claim after an unrelated restored Router input (%s)', async state => {
    const h = setup(false), report = h.report(), summary = 'File unavailable'
    await report.execute(report.schema.parse({ state: 'blocked', summary }), new AbortController().signal)
    const assignment = latestAssignment(h.current())!, relay = assignment.report!.routerRelay!
    const status = () => failureStatus(h.current(), reportReference(assignment)!)
    const sessionId = 'router', time = Date.now()
    const message = (id: string) => ({ id: h.sessions.promptedId(id), role: 'user' as const,
      content: [{ type: 'text' as const, text: summary }], source: { kind: 'dsh-superagent' as const, form: 'relay' as const } })
    const other = message('other'), events: SessionEvent[] = [
      { type: 'agent/inbox/spliced', seq: SessionSeq(1), time, data: { target: 'next-step', start: 0, inserted: [message(relay.id)] } },
      { type: 'agent/inbox/spliced', seq: SessionSeq(2), time, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: SessionSeq(3), time, data: { target: 'next-turn', start: 0, inserted: [other] } },
    ]
    if (state !== 'pending effect') h.effects.cancel('relay', relay.id)
    h.controlled.emit({ kind: 'restored', sessionId, status: 'idle', inboxEmpty: state === 'unknown' ? undefined : false, events })
    const send = (event: SessionEvent) => h.controlled.emit({ kind: 'event', sessionId, event })
    const idle = () => h.controlled.emit({ kind: 'status', sessionId, status: 'idle', cancelled: false })
    idle()
    expect(status()).toBe('held')
    send({ type: 'turn/start', seq: SessionSeq(4), time, data: { turn: 1 } })
    send({ type: 'agent/inbox/spliced', seq: SessionSeq(5), time, data: {
      target: 'next-turn', start: 0, removedCount: 1, inserted: [],
    } })
    h.controlled.emit({ kind: 'claimed', sessionId, human: false })
    send({ type: 'user/message', seq: SessionSeq(6), time, surfaceOp: 'append', data: other })
    if (state === 'still queued') send({ type: 'agent/inbox/spliced', seq: SessionSeq(7), time, data: {
      target: 'next-step', start: 0, inserted: [message(relay.id)],
    } })
    if (state === 'live claim') h.controlled.emit({ kind: 'claimed', sessionId, human: false })
    send({ type: 'turn/end', seq: SessionSeq(8), time, data: { turn: 1, reason: { kind: 'completed' } } })
    expect(status()).toBe('held')
    idle()
    expect(status()).toBe(state === 'drained' ? 'current' : 'held')
  })

it.each(['passive', 'unverified', 'queued', 'pending effect'] as const)(
  'distinguishes an acknowledged passive notice from a restored Router delivery (%s)', async state => {
    const h = setup(false), report = h.report(), summary = 'Cannot read the requested file'
    await report.execute(report.schema.parse({ state: 'blocked', summary }), new AbortController().signal)
    const assignment = latestAssignment(h.current())!, relay = assignment.report!.routerRelay!
    const input = { id: h.sessions.promptedId(relay.id), role: 'user' as const, content: [{ type: 'text' as const, text: summary }],
      source: { kind: 'dsh-superagent' as const, form: 'relay' as const } }
    const notice = { ...input, id: h.sessions.promptedId('notice'), source: {
      kind: 'dsh-superagent' as const, form: 'notice' as const, summary: 'Saved context' } }
    const time = Date.now(), events: SessionEvent[] = [
      { type: 'agent/inbox/spliced', seq: SessionSeq(1), time, data: { target: 'next-step', start: 0, inserted: [input] } },
      { type: 'agent/inbox/spliced', seq: SessionSeq(2), time, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: SessionSeq(3), time, data: { target: 'next-step', start: 0,
        inserted: state === 'queued' ? [notice, input] : [notice] } },
    ]
    if (state !== 'pending effect') h.effects.cancel('relay', relay.id)
    h.controlled.emit({ kind: 'restored', sessionId: 'router', status: 'idle', inboxEmpty: false,
      passiveReviewInbox: state === 'unverified' ? undefined : true, events })
    expect(failureStatus(h.current(), reportReference(assignment)!)).toBe(state === 'passive' ? 'current' : 'held')
    expect(h.controlled.deliveries).toEqual([])
  })

it.each(['confirmed', 'queued again', 'legacy', 'running', 'unknown'] as const)(
  'checks the original claim when a different queued input is cancelled without a turn (%s)', async state => {
    const h = setup(false), report = h.report(), summary = 'Input unavailable'
    await report.execute(report.schema.parse({ state: 'blocked', summary }), new AbortController().signal)
    const assignment = latestAssignment(h.current())!, relay = assignment.report!.routerRelay!
    const input = { id: h.sessions.promptedId(relay.id), role: 'user' as const, content: [{ type: 'text' as const, text: summary }],
      source: { kind: 'dsh-superagent' as const, form: 'relay' as const } }
    const other = { ...input, id: h.sessions.promptedId('other') }
    const time = Date.now(), sessionId = 'router', events: SessionEvent[] = [
      { type: 'agent/inbox/spliced', seq: SessionSeq(1), time, data: { target: 'next-step', start: 0, inserted: [input] } },
      { type: 'agent/inbox/spliced', seq: SessionSeq(2), time, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: SessionSeq(3), time, data: { target: 'next-turn', start: 0,
        inserted: state === 'queued again' ? [other, input] : [other] } },
    ]
    h.effects.cancel('relay', relay.id)
    h.controlled.emit({ kind: 'restored', sessionId, status: state === 'running' ? 'running' : 'idle',
      inboxEmpty: state === 'unknown' ? undefined : false, inboxClaimsEmpty: state === 'legacy' ? undefined : true, events })
    h.controlled.emit({ kind: 'event', sessionId, event: { type: 'agent/inbox/spliced', seq: SessionSeq(4), time,
      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } })
    expect(failureStatus(h.current(), reportReference(assignment)!)).toBe(state === 'confirmed' ? 'current' : 'held')
  })

it.each(['read', 'cancelled'])('clears a confirmed stale Router claim so another review can retry after the queue drains (%s)', async mode => {
  const h = setup(false), summary = 'Source unavailable', report = h.report()
  await report.execute(report.schema.parse({ state: 'blocked', summary }), new AbortController().signal)
  const assignment = latestAssignment(h.current())!, relay = assignment.report!.routerRelay!
  h.effects.cancel('relay', relay.id)
  const time = Date.now() - 60_000, sessionId = 'router'
  h.controlled.sessions.set(sessionId, { id: sessionId, status: 'idle' })
  const input = { id: h.sessions.promptedId(relay.id), role: 'user' as const, content: [{ type: 'text' as const, text: summary }],
    source: { kind: 'dsh-superagent' as const, form: 'relay' as const } }
  const other = { ...input, id: h.sessions.promptedId('other') }
  h.controlled.emit({ kind: 'restored', sessionId, status: 'idle', inboxEmpty: false, inboxClaimsEmpty: true, events: [
    { type: 'agent/inbox/spliced', seq: SessionSeq(1), time, data: { target: 'next-step', start: 0, inserted: [input] } },
    { type: 'agent/inbox/spliced', seq: SessionSeq(2), time, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
    { type: 'agent/inbox/spliced', seq: SessionSeq(3), time, data: { target: 'next-turn', start: 0, inserted: [other] } },
  ] })
  expect(failureStatus(h.current(), reportReference(assignment)!)).toBe('current')
  const review = h.engine.stageResultReview(h.id, h.assignment, 'current-result', 'Review updated files')
  expect(h.engine.router.failed({ at: new Date(time).toISOString(), model: 'default', code: 'INTERRUPTED', turn: 1 },
    id => id === review.id)).toBe(1)
  h.sessions.resumeRouter()
  expect(h.retryReview).not.toHaveBeenCalled()
  const send = (event: SessionEvent) => h.controlled.emit({ kind: 'event', sessionId, event })
  if (mode === 'cancelled') {
    send({ type: 'agent/inbox/spliced', seq: SessionSeq(4), time, data: {
      target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
    } })
  } else {
    send({ type: 'turn/start', seq: SessionSeq(4), time, data: { turn: 2 } })
    send({ type: 'agent/inbox/spliced', seq: SessionSeq(5), time, data: {
      target: 'next-turn', start: 0, removedCount: 1, inserted: [],
    } })
    h.controlled.emit({ kind: 'claimed', sessionId, human: false })
    send({ type: 'user/message', seq: SessionSeq(6), time, surfaceOp: 'append', data: other })
    send({ type: 'turn/end', seq: SessionSeq(7), time, data: { turn: 2, reason: { kind: 'completed' } } })
    h.controlled.emit({ kind: 'status', sessionId, status: 'idle', cancelled: false })
  }
  h.sessions.resumeRouter()
  expect(h.retryReview).toHaveBeenCalledWith(h.engine.router.pending()[0]!.target)
})

it.each(['lost', 'running', 'pending effect', 'queued', 'unknown', 'in flight', 'retry', 'completed'] as const)(
  'recovers only a confirmed unread review card after dequeue (%s)', async state => {
    const h = setup(false, undefined, true), summary = 'Review the supplied source'
    const sessionId = 'router', time = Date.now() - 180_000
    h.controlled.sessions.set(sessionId, { id: sessionId, status: 'idle' })
    const review = h.engine.stageResultReview(h.id, h.assignment, 'verified', summary, undefined,
      state === 'completed' ? undefined : { state: 'blocked', summary })
    const router = h.engine.router, ref = reportReference(latestAssignment(h.current())!)!
    const status = () => failureStatus(h.current(), ref)
    if (state === 'retry') {
      h.effects.cancel('relay', review.id)
      expect(router.failed({ turn: 7, at: new Date(time).toISOString(), model: 'default', code: 'QUOTA' },
        id => id === review.id)).toBe(1)
      router.sent(router.pending()[0]!.target)
    }
    const request = [...router.reviewRelays()][0]!
    const input = { id: h.sessions.promptedId(request), role: 'user' as const, content: [{ type: 'text' as const, text: summary }],
      source: { kind: 'dsh-superagent' as const, form: 'relay' as const } }
    const events: SessionEvent[] = [
      { type: 'agent/inbox/spliced', seq: SessionSeq(10), time, data: { target: 'next-turn', start: 0, inserted: [input] } },
      { type: 'agent/inbox/spliced', seq: SessionSeq(11), time, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    ]
    if (state === 'queued') events.push({ type: 'agent/inbox/spliced', seq: SessionSeq(12), time,
      data: { target: 'next-step', start: 0, inserted: [input] } })
    if (state !== 'pending effect') {
      vi.spyOn(h.controlled.native.sessions, 'deliver').mockResolvedValue(undefined)
      h.effects.start()
      await h.effects.idle('relay')
      expect(h.effects.pending('relay', request)).toBe(false)
    }
    const restore = () => h.controlled.emit({ kind: 'restored', sessionId, status: state === 'running' ? 'running' : 'idle',
      inboxEmpty: state === 'unknown' ? undefined : state !== 'queued' && state !== 'in flight', events })
    if (state !== 'completed') expect(status()).toBe('held')
    expect(() => h.store.atomic(() => { restore(); throw new Error('rollback') })).toThrow('rollback')
    expect([...router.reviewRelays()]).toEqual([request])
    restore()
    if (state === 'running') {
      expect(status()).toBe('held')
      h.controlled.emit({ kind: 'status', sessionId, status: 'idle', cancelled: false })
    }
    if (state === 'completed') {
      h.sessions.resumeRouter()
      expect(h.retryReview).toHaveBeenCalledOnce()
      expect(h.retryReview).toHaveBeenCalledWith(router.pending()[0]!.target)
    } else {
      const lost = state === 'lost' || state === 'running' || state === 'retry'
      expect(status()).toBe(lost ? 'current' : 'held')
      if (!lost) return
      expect(router.pending()[0]!.failure).toMatchObject({ code: 'INTERRUPTED', reportRef: ref })
      expect(router.pending()[0]!.failure.retryAt).toBeUndefined()
      expect(router.pending()[0]!.failure.retrySentAt).toBeUndefined()
    }
    expect([...router.reviewRelays()]).not.toEqual([request])
    const pending = router.pending()
    restore()
    expect(router.pending()).toEqual(pending)
    expect(h.engine.pendingReview(h.current())?.id).toBe(review.id)
    if (state === 'completed') {
      // Losing a second acknowledged card before any real turn cannot reuse the first request id.
      const target = pending[0]!.target, [second] = router.reviewRelays()
      router.sent(target)
      events.push({ type: 'agent/inbox/spliced', seq: SessionSeq(12), time, data: {
        target: 'next-turn', start: 0, inserted: [{ ...input, id: h.sessions.promptedId(second!) }],
      } }, { type: 'agent/inbox/spliced', seq: SessionSeq(13), time, data: {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      } })
      restore()
      const [third] = router.reviewRelays()
      expect(third).not.toEqual(second)
      expect(router.eligible(target, 'default')).toBe(false)
      router.sent(target)
      expect(router.pending()[0]!.failure.retrySentAt).toBeUndefined()
      expect(router.eligible(router.pending()[0]!.target, 'default')).toBe(true)
      expect(router.failed({ turn: 1, at: new Date(time).toISOString(), model: 'default', code: 'AUTH' },
        id => id === third)).toBe(1)
      expect(router.pending()[0]!.failure).toMatchObject({ turn: 1, code: 'AUTH', attempt: 3 })
    }
  })
