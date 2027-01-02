import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { messageId } from '../src/app/delivery.ts'
import { key } from '../src/core/ids.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Engine, UserError, type Policy } from '../src/core/index.ts'
import { InboundDelegations, type Incoming } from '../src/process-runtime/delegation-ingress.ts'
import { delegationTaskContext } from '../src/sources/delegation-context.ts'
import { createProcessRuntime, effectiveWorkerTools, type ProcessRuntime, type ProcessRun, type ProcessHost, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import type { DelegationRequest } from '../src/process-runtime/delegation-contract.ts'
import { TaskMaterialFactSchema, TaskMaterialRequirementSchema, type TaskMaterialProvider } from '../src/process-runtime/task-materials.ts'
import { controlledNative, originalText, processRunOf, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

const roots: string[] = [], runtimes: ProcessRuntime[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function configuration(id: string): ProcessRuntimeConfig {
  const root = mkdtempSync(join(tmpdir(), `delegation-${id}-`)); roots.push(root)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  return { instanceId: id, organizationName: id, brainName: `${id}-brain`, stateDir: join(root, 'state'), workspace,
    model: { provider: 'fixture', model: 'fixture' }, workerTools: id === 'parent' ? ['read'] : ['read', 'grep'], maxWorkers: 1,
    ...(id === 'parent' ? { delegationTargets: [{ instanceId: 'child', organizationName: '研发', description: 'Read and review delegated files', tools: ['read'] }] }
      : { allowedParents: ['parent'] }) }
}
type Context = { runtime: ProcessRuntime; call(name: string, args: unknown): Promise<any> }
function pair(options: { inspect?: () => Promise<unknown>; worker?: (request: ProcessRun, context: Context) => Promise<void>; parentWorker?: (request: ProcessRun, context: Context) => Promise<void>; beforeReview?: () => Promise<void>; parentTools?: ProcessRuntimeConfig['workerTools']; holdPreparation?: boolean; holdWorker?: boolean; holdQuery?: boolean; deferReview?: boolean | (() => boolean); dropAck?: boolean; materials?: TaskMaterialProvider;
  lifecycleStopping?: () => boolean
  acceptedReview?: (turn: NativeTurn, native: ReturnType<typeof controlledNative>) => Promise<void>
  onChildReview?: (turn: NativeTurn, native: ReturnType<typeof controlledNative>) => boolean | Promise<boolean>
  materialGrants?: ProcessHost['materialGrants']; blockedRouter?: (turn: NativeTurn) => Promise<void> } = {}) {
  const configs = { parent: configuration('parent'), child: configuration('child') }
  if (options.holdPreparation) configs.child.deterministicPreparation = false
  if (options.parentTools) configs.parent.workerTools = options.parentTools
  const calls: { instance: string; request: ProcessRun }[] = [], transport: DelegationRequest[] = [], stops: string[] = []
  const catalogReads: { instance: string; targets: ProcessRuntimeConfig['delegationTargets'] }[] = []
  const nodes = {} as Record<'parent' | 'child', ProcessRuntime>
  const nativeErrors = {} as Record<'parent' | 'child', unknown[]>
  const nativePolicies = {} as Record<'parent' | 'child', NativeTurn['policy'][]>
  const nativePorts = {} as Record<'parent' | 'child', ReturnType<typeof controlledNative>['native']>
  const waits = new Map<string, () => void>(); let dropped = false, heldQuery = false
  const open = (id: 'parent' | 'child') => {
    const host: ProcessHost = {
      ...(id === 'parent' && options.inspect ? { inspectDelegation: options.inspect } : {}),
      ...(id === 'parent' && options.materialGrants ? { materialGrants: options.materialGrants } : {}),
      ...(id === 'parent' ? { taskMaterials: options.materials ?? (() => ({ requirements: [], facts: [] })) } : {}),
      async run(request) {
        calls.push({ instance: id, request })
        const call = (name: string, args: unknown) => nodes[id].tool({ sessionKey: request.sessionKey, role: request.role, requestId: request.requestId, name, args }) as Promise<any>
        if (request.sessionKey.startsWith('delegation:')) {
          if (options.holdPreparation) await new Promise<void>(resolve => waits.set(request.sessionKey, resolve))
          if (!stops.includes(request.sessionKey)) await call('delegation_prepare', { summary: 'Read the exact delegated files and return evidence.' })
        } else if (request.role === 'jarvis') {
          const operation = request.text.startsWith('append:') ? 'append' : request.text.startsWith('answer:') ? 'answer' : request.text.startsWith('stop:') ? 'stop' : 'new'
          const work = operation !== 'new' ? (await call('jarvis_work_query', { operation: 'search' })).items[0] : undefined
          const submitted = await call('jarvis_work_submit', { operation, request: { quote: request.text, summary: request.text.slice(0, 100) },
            ...(work ? { targetToken: work.targetToken } : {}), ...(operation === 'answer' ? { questionToken: work.question?.id } : {}) })
          expect(['queued', 'replayed']).toContain(submitted.status)
        } else throw new Error('Task work must use the complete original native Sessions')
        return { status: stops.includes(request.sessionKey) ? 'cancelled' : 'complete', text: 'ack' }
      },
      async cancel({ sessionKey }) { stops.push(sessionKey); waits.get(sessionKey)?.() },
      async delegationCatalog() {
        catalogReads.push({ instance: id, targets: structuredClone(configs[id].delegationTargets ?? []) })
        return { targets: configs[id].delegationTargets ?? [],
          readyInstanceIds: id === 'parent' && (await nodes.child.delegationReadiness()).ready ? ['child'] : [] }
      },
      async delegate(request) {
        transport.push(structuredClone(request))
        if (options.holdQuery && request.operation === 'query' && !heldQuery) { heldQuery = true; await new Promise<void>(resolve => waits.set('transport', resolve)) }
        const envelope = { sourceInstanceId: id, request }
        const result = await (['query', 'stop'].includes(request.operation) ? nodes.child.lifecycleDelegation(envelope) : nodes.child.delegation(envelope))
        if (options.dropAck && request.operation === 'submit' && !dropped) { dropped = true; throw new Error('Lost submit acknowledgement') }
        return result
      },
    }
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      let text = turn.text, input = JSON.parse(text)
      if (turn.policy.role === 'orchestrator' && input.kind === 'worker_report' && input.state === 'blocked')
        return options.blockedRouter?.(turn)
      if (turn.policy.role === 'worker' && !input.ticket_id && !input.trigger_id && input.read && input.chars) {
        // Source identity can make the input exceed the unchanged 1500-character delivery page.
        // Follow the same official full-input resource that the actual model receives.
        text = await originalText(turn, input.read); input = JSON.parse(text)
      }
      if (turn.policy.role === 'orchestrator' && !['candidate', 'result_review'].includes(input.kind) || turn.policy.role === 'worker' && !input.ticket_id && !input.trigger_id) return
      const request = processRunOf({ ...turn, text }, turn.policy); calls.push({ instance: id, request })
      if (turn.policy.role === 'orchestrator') {
        if (id === 'child' && input.kind === 'result_review' && options.onChildReview && await options.onChildReview(turn, native)) {
          return
        }
        if (id === 'parent' && input.kind === 'result_review') {
          const deferred = typeof options.deferReview === 'function' ? options.deferReview() : options.deferReview
          if (deferred) return
          // The host's journal can deliver turn/start after the first prompt has already bound.
          if (options.acceptedReview) native.emit({ kind: 'event', sessionId: turn.sessionId,
            event: { type: 'turn/start', seq: SessionSeq(1), time: Date.now(), data: { turn: 1 } } })
          await options.beforeReview?.()
        }
        const result = await routeOriginal(turn, 'Read delegated bounded files', id === 'parent' && !String(input.text).includes('local-only') ? 'child' : undefined)
        if (id === 'parent' && input.kind === 'result_review' && options.acceptedReview) {
          expect(result).toMatchObject({ reply_channel: true, ticket: { ticket_id: input.ticket_id } })
          await options.acceptedReview(turn, native)
        }
        return
      }
      // A retry can reuse the same Worker session after verified cleanup of its previous assignment.
      const previousStops = stops.length
      if (options.holdWorker && id === 'child') await new Promise<void>(resolve => waits.set(request.sessionKey, resolve))
      if (!stops.slice(previousStops).includes(request.sessionKey)) {
        const call = (name: string, args: unknown) => turn.tool(name, args) as Promise<any>
        if (options.worker && id === 'child') await options.worker(request, { runtime: nodes[id], call })
        else if (options.parentWorker && id === 'parent') await options.parentWorker(request, { runtime: nodes[id], call })
        else await call('orchestrator_report', { state: 'ready', summary: `${id}: verified marker evidence` })
      }
    }, { cancel: sessionId => { if (sessionId.startsWith('worker-')) { const sessionKey = `worker:${sessionId.slice('worker-'.length)}`; stops.push(sessionKey); waits.get(sessionKey)?.() } } })
    nativePorts[id] = native.native; nativeErrors[id] = native.errors; nativePolicies[id] = native.policies
    const runtime = createProcessRuntime(configs[id], host, { native: native.native,
      lifecycleStopping: id === 'parent' ? options.lifecycleStopping : undefined })
    nodes[id] = runtime; runtimes.push(runtime); return runtime
  }
  open('child'); open('parent')
  const current = () => nodes.parent.state()
  const until = async (predicate: (state: Awaited<ReturnType<ProcessRuntime['state']>>) => boolean) => {
    await vi.waitFor(async () => expect(predicate(await current())).toBe(true), { timeout: 4000, interval: 25 })
    return current()
  }
  const control = async (operation: 'append' | 'answer' | 'stop', text = 'same scope') => {
    // The original Gateway exposes a target only after its durable consumption
    // receipt has been reconciled; a Core-only snapshot is not a query token.
    const state = await until(state => 'items' in state.works && !!state.works.items?.some(work =>
      'targetToken' in work && (operation !== 'answer' || 'question' in work)))
    if (!('items' in state.works) || !state.works.items) throw new Error('Expected a task search result')
    const work = state.works.items[0] as { workRef: string; question?: { id: string } }
    const result = await nodes.parent.chat({ id: `${operation}-${calls.length}`, text: `${operation}: ${text}`, selectedWorkRef: work.workRef,
      ...(operation === 'answer' ? { selectedQuestionId: work.question?.id } : {}) })
    expect(result.status).toBe('complete')
    return result
  }
  return { nodes, calls, transport, stops, waits, configs, open, until, control, nativePorts, catalogReads, nativeErrors, nativePolicies }
}

it('resumes only the accepted review for a result reply in the next native step', async () => {
  let finished: ReturnType<typeof controlledNative> | undefined
  const h = pair({ acceptedReview: async (turn, native) => {
    const { sessionId, policy } = turn, api = native.api()
    const { ticket_id, assignment_id, review_id, routerRequestSeq } = JSON.parse(turn.text)
    // A newer team prompt must not grant this completed request a fresh binding.
    const { prompts, store } = h.nodes.parent['original'].runtime
    const current = prompts.current()
    const updated = prompts.save({ ...current.config, scope: '后续请求使用新的任务范围。' }, current.revision, 'panel')
    expect(updated.revision).toBeGreaterThan(policy.promptRevision)
    // DSH assembles a prompt with a signal before validating the next model request.
    const next = await api.policy(sessionId, true)
    expect(next).toMatchObject({ routerRequestId: review_id, routerRequestSeq, assignmentId: policy.assignmentId,
      promptRevision: policy.promptRevision, allowedTools: [] })
    expect(next.tools.map(tool => tool.name)).toEqual(['orchestrator_reply'])
    expect(await api.policy(sessionId, false)).toMatchObject({ routerRequestSeq })
    await api.authorize(sessionId, 'request')
    await expect(async () => api.authorize(sessionId, 'tool', 'orchestrator_reply', undefined,
      'router-request:' + (routerRequestSeq + 1))).rejects.toThrow('这次请求已失效。')
    await expect(async () => api.authorize(sessionId, 'delivery')).rejects.toThrow('这次请求已失效。')
    await expect(turn.authorize('orchestrator_route')).rejects.toThrow('这次请求已失效。')
    const args = { ticket_id, purpose: 'result', text: '已核对原始资料。' }
    await expect(turn.tool('orchestrator_reply', { ...args, ticket_id: 'other' })).rejects.toThrow('只能核对这次任务的原决定。')
    await expect(turn.tool('orchestrator_reply', { ...args, purpose: 'attention' })).rejects.toThrow('只能核对这次任务的原决定。')
    // Two invocations can both be authorized before either command reaches the owner.
    const reply = (text: string) => api.tool(sessionId, 'orchestrator_reply', { ...args, text },
      new AbortController().signal, policy.assignmentId)
    await Promise.all([turn.authorize('orchestrator_reply'), turn.authorize('orchestrator_reply')])
    const duplicate = '不能再次发出这份结果。'
    const [first, second] = await Promise.allSettled([reply(args.text), reply(duplicate)])
    expect(first).toMatchObject({ status: 'fulfilled', value: { status: expect.stringMatching(/^(pending|sent)$/) } })
    expect(second).toMatchObject({ status: 'rejected', reason: new Error('这次请求已失效。') })
    const receipt = store.receipts.get(key('reply', ticket_id, args.text))!
    expect(receipt).toMatchObject({ ticketId: ticket_id, text: args.text, context: { purpose: 'result', assignmentId: assignment_id } })
    expect(store.receipts.get(key('reply', ticket_id, duplicate))).toBeUndefined()
    await expect(turn.authorize('orchestrator_reply')).rejects.toThrow('这次请求已失效。')
    if (receipt.status === 'pending') store.receipts.settle(receipt, 'sent')
    expect(store.replyStatus(receipt.id)).toBe('sent')
    await expect(turn.authorize('orchestrator_reply')).rejects.toThrow('这次请求已失效。')
    await expect(reply(args.text)).rejects.toThrow('这次请求已失效。')
    await expect(reply(duplicate)).rejects.toThrow('这次请求已失效。')
    await expect(async () => api.policy(sessionId, true)).rejects.toThrow('这次请求已失效。')
    finished = native
  } })
  await h.nodes.parent.chat({ id: 'review-step', text: 'Read the original bound child marker.' })
  const native = await vi.waitFor(() => {
    expect(h.nativeErrors.parent).toEqual([])
    if (!finished) throw new Error('Waiting for result reply')
    return finished
  }, { timeout: 6000 })
  await native.idle()
  const review = native.deliveries.find(item => item.text.startsWith('{') && JSON.parse(item.text).kind === 'result_review')!
  await expect(async () => native.api().policy(review.sessionId, true)).rejects.toThrow('这次请求已失效。')
  await expect(review.authorize('orchestrator_reply')).rejects.toThrow('这次请求已失效。')
  await expect(native.api().tool(review.sessionId, 'orchestrator_reply', {
    ticket_id: JSON.parse(review.text).ticket_id, purpose: 'result', text: '会话结束后不能再次回复。',
  }, new AbortController().signal, review.policy.assignmentId)).rejects.toThrow('这次请求已失效。')
  expect((await h.nodes.parent.state()).tickets[0]?.ended?.outcome).toBe('completed')
  expect(h.nativeErrors.child).toEqual([])
}, 15000)

it('expires an unused result reply at idle even if the same session later starts running again', async () => {
  let accepted: { turn: NativeTurn; native: ReturnType<typeof controlledNative> } | undefined
  const h = pair({ acceptedReview: async (turn, native) => {
    await turn.authorize('orchestrator_reply')
    accepted = { turn, native }
  } })
  await h.nodes.parent.chat({ id: 'unused-review', text: 'Read the original bound child marker.' })
  const { turn, native } = await vi.waitFor(() => {
    expect(h.nativeErrors.parent).toEqual([])
    if (!accepted) throw new Error('Waiting for the original review')
    return accepted
  }, { timeout: 6000 })
  await native.idle()
  const { ticket_id } = JSON.parse(turn.text)
  const args = { ticket_id, purpose: 'result', text: '不能沿用上一轮的回复权限。' }
  const rejected = async () => {
    await expect(turn.authorize('orchestrator_reply')).rejects.toThrow('这次请求已失效。')
    await expect(native.api().tool(turn.sessionId, 'orchestrator_reply', args, new AbortController().signal,
      turn.policy.assignmentId)).rejects.toThrow('这次请求已失效。')
    await expect(turn.authorize('orchestrator_read')).rejects.toThrow('这次请求已失效。')
  }
  await rejected()
  const session = native.sessions.get(turn.sessionId)!
  session.status = 'running'
  native.emit({ kind: 'status', sessionId: turn.sessionId, status: 'running', cancelled: false })
  try {
    await rejected()
    await expect(async () => native.api().policy(turn.sessionId, true)).rejects.toThrow('这次请求已失效。')
    expect(h.nodes.parent['original'].runtime.store.receipts.get(key('reply', ticket_id, args.text))).toBeUndefined()
  } finally {
    session.status = 'idle'
    native.emit({ kind: 'status', sessionId: turn.sessionId, status: 'idle', cancelled: false })
  }
}, 15_000)

it.each([[true, false, false, false], [false, false, false, false], [true, true, false, false],
  [true, false, true, false], [false, false, true, false], [false, false, true, true]])(
  'preserves the Router candidate budget on restart with inboxEmpty=%s policyChanged=%s quota=%s passive=%s', async (inboxEmpty, policyChanged, quota, passive) => {
  const config = configuration('child'), attempts: string[] = []
  const controlled = controlledNative(undefined, { beforeDelivery: async input => { attempts.push(input.requestId) } })
  const open = () => {
    const runtime = createProcessRuntime(config, {
      async run(request) {
        await runtime.tool({ sessionKey: request.sessionKey, requestId: request.requestId, role: request.role,
          name: 'delegation_prepare', args: { summary: 'Review bounded evidence.' } })
        return { status: 'complete', text: 'prepared' }
      },
      cancel: async () => ({ cancelled: true }),
    }, { native: controlled.native })
    runtimes.push(runtime)
    return runtime
  }
  const evaluation = () => {
    const db = new DatabaseSync(join(config.stateDir, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const row = db.prepare('SELECT value FROM thread WHERE active=1').get()
      return row && JSON.parse(String(row.value)).evaluating
    } finally { db.close() }
  }
  const first = open()
  await first.delegation({ sourceInstanceId: 'parent', request: {
    targetInstanceId: 'child', delegationId: 'interrupted', commandId: 'submit-once', operation: 'submit',
    parentTicketId: 'original', parentAssignmentId: 'assignment', parentDecisionId: 'decision',
    path: ['parent'], tools: ['read'], text: 'Review the original bounded evidence.',
  } })
  await vi.waitFor(() => expect(evaluation()?.delivered).toBeTruthy(), { timeout: 3500, interval: 25 })
  await controlled.idle()
  const previous: { requestId: string; text: string }[] = []
  if (policyChanged) {
    const original = evaluation()
    previous.push(controlled.deliveries.find(turn => turn.requestId === key('candidate:' + original.id))!)
    const view = await first.management({ method: 'GET', path: 'settings' })
    const block = (view.body as { blocks: { eval: { revision: number; value: object } } }).blocks.eval
    const changed = await first.management({ method: 'PUT', path: 'settings/eval',
      body: { revision: block.revision, value: { ...block.value, mode: 'off' } } })
    expect(changed).toMatchObject({ status: 200, body: { policy_changed: true } })
    await vi.waitFor(() => {
      expect(evaluation()?.id).not.toBe(original.id)
      expect(evaluation()?.delivered).toBeTruthy()
    }, { timeout: 3500, interval: 25 })
    await controlled.idle()
    const current = evaluation()
    expect(current.triggerIds).toEqual(original.triggerIds)
    expect(current.policyVersion).not.toBe(original.policyVersion)
    const db = new DatabaseSync(join(config.stateDir, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const disposition = JSON.parse(String(db.prepare('SELECT value FROM disposition WHERE id=?').get(current.triggerIds[0])!.value))
      expect(disposition).toMatchObject({ evalId: current.id, decisionId: key('decision', original.id) })
      expect(disposition.consumption).toBeUndefined()
      const old = JSON.parse(String(db.prepare('SELECT value FROM decision WHERE id=?').get(disposition.decisionId)!.value))
      expect(old).toMatchObject({ evalId: original.id, kind: 'unavailable', reason: [{ code: 'policyChanged' }] })
    } finally { db.close() }
  }
  const before = evaluation(), candidate = controlled.deliveries.find(turn => turn.requestId === key('candidate:' + before.id))!
  const card = JSON.parse(candidate.text)
  expect(card).toMatchObject({ kind: 'candidate', trigger_id: before.triggerIds[0] })
  const time = Date.parse(before.delivered)
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(1000), time, data: { turn: 28 } },
    { type: 'user/message', seq: SessionSeq(1001), time: time + 1, surfaceOp: 'append',
      data: { id: messageId(candidate.requestId), role: 'user', content: [{ type: 'text', text: candidate.text }],
        source: { kind: 'dsh-superagent', form: 'relay' } } },
    { type: 'turn/end', seq: SessionSeq(1002), time: time + 2, data: { turn: 28, reason: quota
      ? { kind: 'error', error: { code: 'QUOTA', message: 'provider-private' } } : { kind: 'interrupted' } } },
  ]
  let restarted: ProcessRuntime | undefined
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(time + 15000)
    await first.close({ suspendInFlight: true })
    const paused = evaluation()
    expect(paused.pausedAt).toBe(new Date().toISOString())
    const ensure = controlled.native.sessions.ensure
    controlled.native.sessions.ensure = async input => {
      const session = await ensure(input)
      expect(session.id).toBe(candidate.sessionId)
      const restored = { kind: 'restored', sessionId: session.id, status: 'idle', inboxEmpty, events,
        ...(passive ? { passiveReviewInbox: true as const } : {}) } as const
      controlled.emit(restored)
      controlled.emit(restored)
      return session
    }
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const restartAt = time + 15000 + 3600000
    vi.setSystemTime(restartAt)
    restarted = open()
    await restarted.ready
    // Run the first scheduled pass, then two more to catch repeated wake attempts.
    const resumedAt = evaluation().pausedAt ? restartAt + 2000 : restartAt
    await vi.advanceTimersByTimeAsync(2000)
    await controlled.idle()
    const resumes = () => controlled.deliveries.filter(turn => turn.text.includes('resume_candidate'))
    expect(resumes()).toHaveLength(inboxEmpty ? 1 : 0)
    await vi.advanceTimersByTimeAsync(4000)
    await controlled.idle()
    const prompts = controlled.deliveries.filter(turn => turn.sessionId === candidate.sessionId && turn.text.startsWith('{'))
      .map(turn => JSON.parse(turn.text)).filter(item => ['candidate', 'resume_candidate'].includes(item.kind))
    if (inboxEmpty) {
      expect(prompts).toEqual([...previous.map(turn => JSON.parse(turn.text)), card, expect.objectContaining({ kind: 'resume_candidate', eval_id: before.id, trigger_id: card.trigger_id })])
      expect(JSON.stringify(prompts.at(-1))).not.toContain(card.text)
      expect(attempts).toEqual([...previous.map(turn => turn.requestId), candidate.requestId, key((quota ? 'router-retry:' : 'resume-candidate:') + before.id + ':28')])
    } else {
      expect(prompts).toEqual([card])
      expect(attempts).toEqual([candidate.requestId])
    }
    const resumed = evaluation()
    expect(resumed).toMatchObject({ id: before.id, delivered: before.delivered, triggerIds: before.triggerIds })
    if (quota) {
      expect(resumed.modelFailure).toMatchObject({ code: 'QUOTA', turn: 28, attempt: 1 })
      expect(!!resumed.modelFailure.retrySentAt).toBe(inboxEmpty)
      expect(JSON.stringify(resumed)).not.toContain('provider-private')
    }
    expect(resumed.pausedAt).toBeUndefined()
    const remaining = Date.parse(paused.deadline) - Date.parse(paused.pausedAt)
    expect(Date.parse(resumed.deadline) - resumedAt).toBe(remaining)
    expect((await restarted.state()).tickets).toHaveLength(0)
    expect(controlled.errors).toEqual([])
  } finally {
    try { await restarted?.close({ suspendInFlight: true }) } finally { vi.useRealTimers() }
  }
})

describe('single-hop SuperJarvis delegation', () => {
  function incomingTask(delegationId: string, operation: 'submit' | 'query' | 'stop' = 'submit') {
    const request: DelegationRequest = { targetInstanceId: 'child', delegationId, commandId: operation + '-' + delegationId,
      operation, parentTicketId: 'parent-' + delegationId, parentAssignmentId: 'assignment-' + delegationId,
      parentDecisionId: 'decision-' + delegationId, path: ['parent'], tools: ['read'],
      text: operation === 'query' ? undefined : operation === 'stop' ? 'Stop the task.' : 'Read the delegated marker.' }
    return { sourceInstanceId: 'parent', request }
  }

  describe('persisted delegation controls', () => {
    // Keep the command pending between receive and attach, just as on a host restart.
    async function pending(operation: 'append' | 'answer' | 'stop', includeInput = true) {
      const config = configuration('child'), store = new Store(join(config.stateDir, 'owner.sqlite'))
      const policy: Policy = { version: 'test', paused: false, evalTimeoutMs: 60_000,
        gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false }
      let inbound: InboundDelegations
      const engine = new Engine({ repo: store, policy: () => policy, assessor: { request: vi.fn() },
        scope: { scope: () => ({ listened: true, observed: false }) },
        delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) },
        executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
        outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
      inbound = new InboundDelegations(config, store, engine, { prepare: vi.fn(), cancel: vi.fn() })
      onTestFinished(async () => { await inbound.close(); store.close() })
      const submit = incomingTask('task'), request = submit.request
      const source = (triggerId: string, text: string) => ({ triggerId, text, kind: 'jarvis' as const, human: true as const,
        actor: { source: 'jarvis', id: 'person' }, at: new Date().toISOString(), origin: { deploymentId: 'deployment',
          principalId: 'person', userMessageId: triggerId, conversationId: 'thread', originalMessage: text } })
      request.taskContext = { scope: '核对清单', strength: 'explicit', assignment: request.text!, source: source('first', '检查文件') }
      request.delegatedWork = { kind: 'coordinate', designOwnerInstanceId: 'child', requiresDesignReview: false }
      const start = await inbound.receive(submit), id = start.ticketId!
      engine.assignmentStarted(id, start.assignmentId!)
      const ask = (question: string) => engine.report(id, { state: 'blocked', summary: '需要选择', question }).attention!.id
      const questionId = operation === 'answer' ? ask('检查哪个文件？') : undefined, text = operation === 'stop' ? '请停止' : '检查清单'
      const inputContext = includeInput && operation !== 'stop' ? { instanceId: 'parent', ticketId: request.parentTicketId, decisionId: request.parentDecisionId,
        operation, inputId: 'additional', commandId: 'user-input', source: source('second', text) } : undefined
      const send = () => inbound.receive({ ...submit, request: { ...request, commandId: operation, operation, text, questionId, inputContext } })
      await send()
      const address = 'process-delegation:in:task', row = store.get<Incoming>(address)!, trigger = row.commands[operation]!.trigger!
      const save = () => { store.set(address, row); store.triggers.save(trigger) }
      const attach = () => engine.attach(id, trigger.id)
      const ticket = () => store.tickets.get(id)!
      const query = () => inbound.receiveLifecycle({ ...submit, request: { ...request, commandId: 'query', operation: 'query', text: undefined } })
      const stop = () => inbound.receiveLifecycle({ ...submit, request: { ...request, commandId: 'stop', operation: 'stop', text: '请停止' } })
      return { inbound, store, row, trigger, save, attach, ask, ticket, query, stop, send }
    }

    for (const operation of ['append', 'answer'] as const) {
      it.each([true, false])('applies ' + operation + ' exactly once with input evidence=%s', async included => {
        const h = await pending(operation, included)
        h.attach()
        expect((await h.send()).receipts[operation]).toBe('applied')
        expect(h.ticket().inputs).toHaveLength(1)
        if (operation === 'answer') expect(h.ticket().attention?.answeredBy?.triggerId).toBe(h.trigger.id)
        expect((await h.stop()).status).toBe('stopped')
        expect((await h.stop()).status).toBe('stopped')
      })

      it.each(['message', 'actor', 'missing input', 'original submit', 'operation', 'question'] as const)(
        'rejects a changed %s before applying ' + operation, async change => {
          const h = await pending(operation), dispatch = h.trigger.dispatch!
          const context = delegationTaskContext(h.trigger)!, input = context.sourceInputs![0]!.source
          if (change === 'message') input.text = input.origin!.originalMessage = '换一个文件'
          if (change === 'actor') input.actor.id = input.origin!.principalId = 'other'
          if (change === 'missing input') delete context.sourceInputs
          if (change === 'original submit') h.row.commands[h.row.request.commandId]!.trigger!.text = '另一项任务'
          if (change === 'operation') {
            dispatch.operation = operation === 'answer' ? 'append' : 'answer'
            if (dispatch.operation === 'answer') dispatch.attentionId = h.ask('选择哪个部门？')
            else delete dispatch.attentionId
          }
          if (change === 'question') dispatch.attentionId = h.ask('选择哪个部门？')
          h.trigger.meta.taskContext = context
          h.save()
          expect(h.inbound.authorize(h.trigger)).toBeUndefined()
          // An append carrying a question is malformed even before Engine command consumption.
          const malformed = operation === 'append' && change === 'question'
          expect(h.attach).toThrow(expect.objectContaining({ code: malformed ? 'invalidDispatch' : 'commandRouteRefused' }))
          expect(h.store.triggers.disposition(h.trigger.id)?.consumption?.outcome).toBe(malformed ? undefined : 'denied')
          expect(h.ticket().inputs).toHaveLength(0)
          expect(h.ticket().attention?.answeredBy).toBeUndefined()
        })

      it.each(['index', 'index and ticket', 'applied input', 'applied question'] as const)(
        'rejects query and stop on a changed %s after ' + operation, async change => {
          const h = await pending(operation)
          h.attach()
          const disposition = h.store.triggers.disposition(h.trigger.id)!
          expect(disposition.consumption?.outcome).toBe('applied')
          if (change === 'index and ticket') {
            disposition.consumption!.ticketId = 'other'
            h.store.triggers.saveDisposition(h.trigger.id, disposition)
          }
          if (change.startsWith('index')) h.store.delete('process-delegation:trigger:' + h.trigger.id)
          if (change === 'applied input') delete h.trigger.meta.taskContext
          if (change === 'applied question') h.trigger.dispatch!.attentionId = 'other'
          h.save()
          await expect(h.query()).rejects.toThrow(/原始请求/)
          await expect(h.stop()).rejects.toThrow(/原始请求/)
          expect(h.ticket().ended).toBeUndefined()
        })
    }

    it('leaves the ticket running when a pending stop loses its task context', async () => {
      const h = await pending('stop')
      delete h.trigger.meta.taskContext
      h.save()
      expect(h.inbound.authorize(h.trigger)).toBeUndefined()
      await expect(h.stop()).rejects.toThrow(UserError)
      expect(h.ticket().ended).toBeUndefined()
    })

    it.each([false, true])('preserves an unanswered question after a stale reply with a mismatched receipt=%s',
      async mismatch => {
        const h = await pending('answer'), next = h.ask('选择哪个部门？')
        expect(h.inbound.authorize(h.trigger)).toBeDefined()
        expect(h.attach).toThrow(UserError)
        expect((await h.query()).receipts.answer).toBe('conflict')
        expect(h.ticket().attention?.id).toBe(next)
        expect(h.ticket().attention?.answeredBy).toBeUndefined()
        if (mismatch) {
          const disposition = h.store.triggers.disposition(h.trigger.id)!
          disposition.consumption!.ticketId = 'other'
          h.store.triggers.saveDisposition(h.trigger.id, disposition)
          await expect(h.query()).rejects.toThrow(/原始请求/)
          await expect(h.stop()).rejects.toThrow(/原始请求/)
          expect(h.ticket().ended).toBeUndefined()
        } else expect((await h.stop()).status).toBe('stopped')
      })
  })

  it('keeps other tickets visible when a finished delegation loses its request or commands', async () => {
    const options = { holdWorker: false }, h = pair(options), child = h.nodes.child, store = child['store']
    const queryA = incomingTask('A', 'query'), queryB = incomingTask('B', 'query')
    await child.delegation(incomingTask('A'))
    await vi.waitFor(async () => expect((await child.lifecycleDelegation(queryA)).status).toBe('completed'), { timeout: 4000 })
    options.holdWorker = true
    await child.delegation(incomingTask('B'))
    await vi.waitFor(() => expect(h.waits.size).toBe(1), { timeout: 4000 })
    const name = 'process-delegation:in:A', original = store.get<Record<string, unknown>>(name)!
    const details = async () => (await child.state({ readOnly: true })).delegations.incoming
    const before = await details()
    try {
      for (const missing of ['commands', 'request']) {
        const damaged = { ...original }
        delete damaged[missing]
        store.set(name, damaged)
        const incoming = await details(), activity = child['inbound'].activity()
        const failed = incoming.find(item => item.delegationId === 'A')!
        expect(failed.status).toBe('failed')
        expect(failed.receipts).toEqual({})
        expect(failed).not.toHaveProperty('ticketId')
        expect(activity.find(item => item.id === 'A')).toMatchObject({ status: 'failed' })
        if (missing === 'request') {
          expect(failed).toMatchObject({ parentTicketId: '', parentAssignmentId: '' })
          expect(activity.find(item => item.id === 'A')?.title).toBe('')
        }
        expect(activity.find(item => item.id === 'B')?.status).toBe('running')
        expect(incoming.find(item => item.delegationId === 'B')).toEqual(before.find(item => item.delegationId === 'B'))
        expect((await child.lifecycleDelegation(queryB)).status).toBe('running')
        expect((await child.state({ readOnly: true, summaryOnly: true })).activeDelegations).toBe(1)
        expect(store.get(name)).toEqual(damaged)
      }
    } finally {
      store.set(name, original)
      for (const resume of h.waits.values()) resume()
    }
    expect((await child.lifecycleDelegation(queryA)).status).toBe('completed')
  }, 15000)

  it.each(['receipt', 'command'])('rejects a stop by original trigger when the ticket delegation ID changed and the %s is missing', async missing => {
    const h = pair({ holdWorker: true }), child = h.nodes.child, store = child['store']
    const submit = incomingTask('active'), stop = incomingTask('active', 'stop')
    await child.delegation(submit)
    await vi.waitFor(() => expect(h.waits.size).toBe(1), { timeout: 4000 })
    const snapshot = await child.lifecycleDelegation(incomingTask('active', 'query'))
    const ticket = store.tickets.get(snapshot.ticketId!)!, id = ticket.origin.triggerId
    const name = 'process-delegation:in:active', original = store.get<{ commands: Record<string, unknown> }>(name)!
    const saved = store.triggers.disposition(id)!, stopJobs = vi.spyOn(h.nativePorts.child.executor, 'stopBackground')
    const damaged = structuredClone(ticket), row = structuredClone(original)
    if (damaged.mandate.basis.via !== 'delegation') throw new Error('Expected a delegated ticket')
    damaged.mandate.basis.delegation.delegationId = 'other'
    try {
      store.tickets.save(damaged)
      if (missing === 'command') delete row.commands[submit.request.commandId]
      else store.triggers.saveDisposition(id, { ...saved, consumption: undefined })
      store.set(name, row)
      await expect(child.lifecycleDelegation(stop)).rejects.toThrow(/原始请求/)
      expect(stopJobs).not.toHaveBeenCalled()
      expect(store.tickets.get(ticket.id)).toEqual(damaged)
      expect(store.get(name)).toEqual(row)
    } finally {
      store.tickets.save(ticket)
      store.triggers.saveDisposition(id, saved)
      store.set(name, original)
    }
    expect(await child.lifecycleDelegation(stop)).toMatchObject({ status: 'stopped', executionStopped: true, ticketId: ticket.id })
    expect(stopJobs).toHaveBeenCalled()
  }, 10000)

  it('isolates a damaged finished delegation in read-only details and activity while keeping direct queries strict', async () => {
    const options = { holdWorker: false }, h = pair(options), child = h.nodes.child, store = child['store']
    const queryA = incomingTask('A', 'query'), queryB = incomingTask('B', 'query')
    await child.delegation(incomingTask('A'))
    await vi.waitFor(async () => expect((await child.lifecycleDelegation(queryA)).status).toBe('completed'), { timeout: 4000 })
    options.holdWorker = true
    await child.delegation(incomingTask('B'))
    await vi.waitFor(() => expect(h.waits.size).toBe(1), { timeout: 4000 })
    const a = await child.lifecycleDelegation(queryA), b = await child.lifecycleDelegation(queryB)
    const id = store.tickets.get(a.ticketId!)!.origin.triggerId, saved = store.triggers.disposition(id)!
    const details = async () => (await child.state({ readOnly: true })).delegations.incoming
    const before = await details()
    const damaged = { ...saved, consumption: { ...saved.consumption!, decisionId: 'other' } }
    try {
      store.triggers.saveDisposition(id, damaged)
      await expect(child.delegation(queryA)).rejects.toThrow(/原始请求/)
      await expect(child.lifecycleDelegation(queryA)).rejects.toThrow(/原始请求/)
      expect(await child.lifecycleDelegation(queryB)).toMatchObject({ status: 'running', ticketId: b.ticketId })
      const incoming = await details()
      const failed = incoming.find(row => row.delegationId === 'A')!
      expect(failed).toMatchObject({ status: 'failed', summary: expect.stringMatching(/核对/) })
      expect(failed.receipts).toEqual({})
      expect(failed).not.toHaveProperty('ticketId')
      expect(failed).not.toHaveProperty('assignmentId')
      expect(incoming.find(row => row.delegationId === 'B')).toEqual(before.find(row => row.delegationId === 'B'))
      expect((await child.state({ readOnly: true, summaryOnly: true })).activeDelegations).toBe(1)
      const activity = child['inbound'].activity()
      expect(activity.find(row => row.id === 'A')).toMatchObject({ status: 'failed' })
      expect(activity.find(row => row.id === 'A')?.ticketId).toBeUndefined()
      expect(activity.find(row => row.id === 'B')).toMatchObject({ status: 'running', ticketId: b.ticketId })
      expect(store.triggers.disposition(id)).toEqual(damaged)
    } finally {
      store.triggers.saveDisposition(id, saved)
      for (const resume of h.waits.values()) resume()
    }
    expect(await child.lifecycleDelegation(queryA)).toEqual(a)
    expect((await details()).find(row => row.delegationId === 'A')).toEqual(before.find(row => row.delegationId === 'A'))
  }, 15000)

  it('refuses to confirm a stop when only the submit index, receipt or original trigger still links the running ticket', async () => {
    const h = pair({ holdWorker: true }), child = h.nodes.child, store = child['store']
    const task = incomingTask('active'), stop = incomingTask('active', 'stop')
    await child.delegation(task)
    await vi.waitFor(() => expect(h.waits.size).toBe(1), { timeout: 4000 })
    const snapshot = await child.lifecycleDelegation(incomingTask('active', 'query'))
    const ticket = store.tickets.get(snapshot.ticketId!)!, id = ticket.origin.triggerId
    const name = 'process-delegation:in:active', index = 'process-delegation:trigger:' + id
    const original = store.get(name)!, disposition = store.triggers.disposition(id)!
    const stopJobs = vi.spyOn(h.nativePorts.child.executor, 'stopBackground')
    expect(disposition.consumption).toMatchObject({ outcome: 'applied', ticketId: ticket.id })
    expect(store.get(index)).toBe('active')
    try {
      store.delete(name)
      for (const source of ['all', 'receipt', 'index', 'trigger']) {
        const damaged = structuredClone(ticket)
        if (damaged.mandate.basis.via !== 'delegation') throw new Error('Expected a delegated ticket')
        damaged.mandate.basis.delegation.delegationId = 'other'
        if (source === 'receipt') damaged.origin.triggerId = 'other'
        if (source === 'trigger') store.delete(index)
        if (source === 'index' || source === 'trigger') store.triggers.saveDisposition(id, { ...disposition, consumption: undefined })
        store.tickets.save(damaged)
        await expect(child.lifecycleDelegation(stop), source).rejects.toThrow(/原始请求/)
        expect(store.get(name)).toBeUndefined()
        expect(stopJobs).not.toHaveBeenCalled()
        expect(store.tickets.get(ticket.id)).toEqual(damaged)
      }
    } finally {
      store.set(index, 'active')
      store.triggers.saveDisposition(id, disposition)
      store.tickets.save(ticket)
      store.set(name, original)
    }
    expect(await child.lifecycleDelegation(stop)).toMatchObject({ status: 'stopped', executionStopped: true, ticketId: ticket.id })
    expect(stopJobs).toHaveBeenCalled()
  }, 10000)

  it.each(['original', 'new'])('refuses retries with the %s submit command after the running delegation loses its incoming row', async mode => {
    const h = pair({ holdWorker: true }), child = h.nodes.child, store = child['store']
    const task = incomingTask('active'), stop = incomingTask('active', 'stop')
    await child.delegation(task)
    await vi.waitFor(() => expect(h.waits.size).toBe(1), { timeout: 4000 })
    const snapshot = await child.lifecycleDelegation(incomingTask('active', 'query'))
    const name = 'process-delegation:in:active', original = store.get(name)!, tickets = store.tickets.list()
    const stopJobs = vi.spyOn(h.nativePorts.child.executor, 'stopBackground')
    const retry = structuredClone(task)
    if (mode === 'new') retry.request.commandId = key('active', 'retry')
    try {
      store.delete(name)
      await expect(child.delegation(retry)).rejects.toThrow(/原始请求/)
      expect(store.get(name)).toBeUndefined()
      await expect(child.lifecycleDelegation(stop)).rejects.toThrow(/原始请求/)
      expect(store.get(name)).toBeUndefined()
      expect(store.tickets.list()).toEqual(tickets)
      expect(h.waits.size).toBe(1)
      expect(stopJobs).not.toHaveBeenCalled()
    } finally {
      store.set(name, original)
    }
    expect(await child.delegation(task)).toEqual(snapshot)
    expect(await child.lifecycleDelegation(stop)).toMatchObject({ status: 'stopped', executionStopped: true, ticketId: snapshot.ticketId })
  }, 10000)

  it('refuses to choose a ticket for query or stop when two historical tickets claim the same delegation', async () => {
    const options = { holdWorker: false }, h = pair(options), child = h.nodes.child, store = child['store']
    const query = incomingTask('A', 'query'), stop = incomingTask('A', 'stop'), queryB = incomingTask('B', 'query')
    await child.delegation(incomingTask('B'))
    await vi.waitFor(async () => expect((await child.lifecycleDelegation(queryB)).status).toBe('completed'), { timeout: 4000 })
    options.holdWorker = true
    await child.delegation(incomingTask('A'))
    await vi.waitFor(() => expect(h.waits.size).toBe(1), { timeout: 4000 })
    const a = await child.lifecycleDelegation(query), b = await child.lifecycleDelegation(queryB)
    const ticket = store.tickets.get(b.ticketId!)!, duplicate = structuredClone(ticket)
    if (duplicate.mandate.basis.via !== 'delegation') throw new Error('Expected a delegated ticket')
    duplicate.mandate.basis.delegation.delegationId = 'A'
    const stopJobs = vi.spyOn(h.nativePorts.child.executor, 'stopBackground')
    try {
      store.tickets.save(duplicate)
      const before = store.tickets.list()
      await expect(child.lifecycleDelegation(query)).rejects.toThrow(/原始请求/)
      await expect(child.lifecycleDelegation(stop)).rejects.toThrow(/原始请求/)
      expect(stopJobs).not.toHaveBeenCalled()
      expect(store.tickets.list()).toEqual(before)
    } finally {
      store.tickets.save(ticket)
    }
    expect(await child.lifecycleDelegation(query)).toEqual(a)
    expect(await child.lifecycleDelegation(stop)).toMatchObject({ status: 'stopped', executionStopped: true, ticketId: a.ticketId })
    expect(await child.lifecycleDelegation(queryB)).toEqual(b)
  }, 15000)

  it('never confirms a stop with missing admission evidence for a running delegated ticket', async () => {
    const h = pair({ holdWorker: true }), child = h.nodes.child, store = child['store']
    const task = incomingTask('active'), stop = incomingTask('active', 'stop')
    await child.delegation(task)
    await vi.waitFor(() => expect(h.waits.size).toBe(1), { timeout: 4000 })
    const snapshot = await child.lifecycleDelegation(incomingTask('active', 'query'))
    const ticket = store.tickets.get(snapshot.ticketId!)!, id = ticket.origin.triggerId
    const name = 'process-delegation:in:active', commandId = task.request.commandId
    const original = store.get<{ commands: Record<string, { trigger?: unknown }> }>(name)!
    const saved = store.triggers.disposition(id)!, stopJobs = vi.spyOn(h.nativePorts.child.executor, 'stopBackground')
    expect(ticket.assignments[0]!.state).toBe('running')
    try {
      for (const mode of ['trigger', 'command', 'receipt', 'denied', 'decision']) {
        const row = structuredClone(original), disposition = structuredClone(saved)
        if (mode === 'trigger') delete row.commands[commandId]!.trigger
        if (mode === 'command') delete row.commands[commandId]
        if (mode === 'receipt') delete disposition.consumption
        if (mode === 'denied') disposition.consumption!.outcome = 'denied'
        if (mode === 'decision') disposition.consumption!.decisionId = 'other'
        store.set(name, row)
        store.triggers.saveDisposition(id, disposition)
        await expect(child.lifecycleDelegation(stop), mode).rejects.toThrow(/原始请求/)
        expect(stopJobs).not.toHaveBeenCalled()
        expect(store.get(name)).toEqual(row)
        expect(store.tickets.get(ticket.id)).toEqual(ticket)
      }
    } finally {
      store.triggers.saveDisposition(id, saved)
      store.set(name, original)
    }
    expect(await child.lifecycleDelegation(stop)).toMatchObject({ status: 'stopped', executionStopped: true, ticketId: ticket.id })
    expect(stopJobs).toHaveBeenCalled()
    expect(store.tickets.get(ticket.id)?.ended?.outcome).toBe('stopped')
  }, 10000)

  it('reuses only decoded query material and checks every parent, receipt and current assignment again', async () => {
    const h = pair({ worker: async (_request, { call }) => {
      await call('orchestrator_report', { state: 'blocked', summary: 'Need input', human_action: 'Which file?' })
    } })
    await h.nodes.parent.chat({ id: 'query-check', text: 'Read child marker.' })
    await h.until(state => !!state.tickets[0]?.attention)
    const child = h.nodes.child, store = child['store'], ingress = child['inbound']
    const submit = h.transport.find(r => r.operation === 'submit')!
    const request: DelegationRequest = { ...submit, operation: 'query', commandId: key(submit.delegationId, 'query'), text: undefined }
    const envelope = { sourceInstanceId: 'parent', request }
    const query = () => ingress.receiveLifecycle(envelope)
    const first = await query(), original = structuredClone(first)
    expect(first.status).toBe('blocked')
    first.receipts[submit.commandId] = 'ignored'
    first.lineage![0]!.tools.length = 0
    first.question!.text = 'Caller mutation'
    const name = 'process-delegation:in:' + submit.delegationId
    const read = vi.spyOn(store, 'get'), receipt = vi.spyOn(child['engine'], 'commandReceipt')
    const ticketRead = vi.spyOn(store.tickets, 'get')
    for (let i = 0; i < 5; i++) expect(await (i % 2 ? ingress.receive(envelope) : query())).toEqual(original)
    expect(read.mock.calls.filter(([k]) => k === name)).toHaveLength(0)
    expect(receipt).toHaveBeenCalledTimes(5)
    expect(ticketRead).toHaveBeenCalledTimes(5)
    await expect(ingress.receive({ ...envelope, sourceInstanceId: 'forged' })).rejects.toThrow(/not allowed/)
    const changes: Partial<DelegationRequest>[] = [{ tools: ['grep'] }, { parentDecisionId: 'other' }, { parentAssignmentId: 'other' },
      { taskContext: { ...request.taskContext!, assignment: 'expanded' } }]
    for (const change of changes) {
      await expect(ingress.receiveLifecycle({ ...envelope, request: { ...request, ...change } })).rejects.toThrow(/conflict/)
    }
    const parents = child.config.allowedParents
    try {
      child.config.allowedParents = []
      await expect(ingress.receive(envelope)).rejects.toThrow(/not allowed/)
      await expect(query()).rejects.toThrow(/ended original task/)
    } finally { child.config.allowedParents = parents }
    const ticket = store.tickets.get(first.ticketId!)!
    const changed = structuredClone(ticket)
    changed.assignments.at(-1)!.report!.summary = 'Same timestamp, changed state'
    changed.attention!.question = 'Which directory?'
    try {
      store.tickets.save(changed)
      expect(await query()).toMatchObject({ summary: 'Same timestamp, changed state', question: { text: 'Which directory?' } })
      expect(read.mock.calls.filter(([k]) => k === name)).toHaveLength(0)
    } finally { store.tickets.save(ticket) }
    const trigger = store.triggers.byCommand('delegation', submit.commandId)!
    const disposition = store.triggers.disposition(trigger.id)!
    try {
      store.triggers.saveDisposition(trigger.id, { ...disposition, consumption: undefined })
      await expect(query()).rejects.toThrow(/原始请求/)
    } finally { store.triggers.saveDisposition(trigger.id, disposition) }
    expect(await query()).toEqual(original)
  }, 10000)

  it('never returns a cached grant across rollback, concurrent rebind or repeated query races', async () => {
    const h = pair({ worker: async (_request, { call }) => {
      await call('orchestrator_report', { state: 'blocked', summary: 'Need input', human_action: 'Which file?' })
    } })
    await h.nodes.parent.chat({ id: 'query-race', text: 'Read child marker.' })
    await h.until(state => !!state.tickets[0]?.attention)
    const child = h.nodes.child, store = child['store'], engine = child['engine']
    const request = h.transport.find(r => r.operation === 'submit')!
    const name = 'process-delegation:in:' + request.delegationId
    const query = () => child['inbound'].receiveLifecycle({ sourceInstanceId: 'parent',
      request: { ...request, operation: 'query', text: undefined, commandId: key(request.delegationId, 'query') } })
    const original = await query()
    let uncommitted!: ReturnType<typeof query>
    expect(() => store.atomic(() => {
      store.delete(name)
      uncommitted = query()
      throw new Error('rollback')
    })).toThrow('rollback')
    expect((await uncommitted).status).toBe('missing')
    expect(await query()).toEqual(original)
    const writer = new DatabaseSync(store.db.location()!)
    const saved = store.get<{ request: DelegationRequest }>(name)!
    const replace = (row: typeof saved) => writer.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify(row), name)
    const lookup = engine.commandReceipt.bind(engine), receipt = vi.spyOn(engine, 'commandReceipt')
    try {
      receipt.mockImplementationOnce(id => {
        const result = lookup(id)
        replace({ ...saved, request: { ...saved.request, tools: ['grep'] } })
        return result
      })
      await expect(query()).rejects.toThrow(/conflict/)
      replace(saved)
      expect(await query()).toEqual(original)
      let changes = 0
      receipt.mockImplementation(id => {
        const result = lookup(id)
        writer.prepare('INSERT OR REPLACE INTO kv(key,value) VALUES(?,?)').run('unrelated', String(++changes))
        return result
      })
      await expect(query()).rejects.toThrow(/changed repeatedly/)
      expect(changes).toBe(2)
    } finally { receipt.mockRestore(); replace(saved); writer.close() }
    expect(await query()).toEqual(original)
  }, 10000)

  it('binds host-issued material requirements before dispatch and blocks a child with missing CI evidence', async () => {
    const provider = vi.fn<TaskMaterialProvider>(() => ({
      requirements: [{ id: 'ci-exact-head', kind: 'ci', resource: 'github/check-runs', operation: 'verify', required: true,
        repository: 'demo/app', baseSha: '1111111111111111111111111111111111111111',
        headSha: '2222222222222222222222222222222222222222', ciRun: 'run-42', description: 'Exact PR CI run' }],
      facts: [],
    }))
    const h = pair({ materials: provider })
    await h.nodes.parent.chat({ id: 'materials-gate', text: 'Read child marker.' })
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1))
    const state = await h.nodes.parent.state()
    // The outbound gate runs before a child request is persisted. The original
    // Gateway work remains queued and actionable, while no child execution is
    // created from an unverifiable contract.
    expect(state.tickets).toHaveLength(1)
    expect(state.tickets[0]?.assignments.at(-1)?.report).toMatchObject({ state: 'blocked' })
    expect((state as any).works?.items?.[0]).toMatchObject({ canSubmit: false, status: 'queued' })
    expect(h.transport).toHaveLength(0)
    expect((await h.nodes.child.state()).tickets).toHaveLength(0)
    expect(provider.mock.calls[0]![0].targetInstanceIds).toEqual(['child'])
    // The host contract IPC receives only stable bounded identities. Large
    // prior assignments and result reviews never get duplicated at admission.
    expect(provider.mock.calls[0]![0].ticket).toMatchObject({ id: expect.any(String), decisionId: expect.any(String), originTriggerId: expect.any(String) })
    expect(Object.hasOwn(provider.mock.calls[0]![0].ticket, 'assignments')).toBe(false)
    expect(Object.hasOwn(provider.mock.calls[0]![0].ticket, 'inputs')).toBe(false)
  })

  it('fails closed when the host material adapter cannot issue a contract', async () => {
    const h = pair({ materials: () => undefined })
    await h.nodes.parent.chat({ id: 'materials-adapter-unavailable', text: 'Read child marker.' })
    await vi.waitFor(async () => expect((await h.nodes.parent.state()).tickets[0]?.assignments.at(-1)?.report?.state).toBe('blocked'))
    expect(h.transport).toHaveLength(0)
    expect((await h.nodes.child.state()).tickets).toHaveLength(0)
  })

  it('fails closed without exposing adapter error details when contract issuance throws', async () => {
    const h = pair({ materials: () => { throw new Error('private-token-from-remote-service') } })
    await h.nodes.parent.chat({ id: 'materials-adapter-error', text: 'Read child marker.' })
    await vi.waitFor(async () => expect((await h.nodes.parent.state()).tickets[0]?.assignments.at(-1)?.report?.state).toBe('blocked'))
    const summary = (await h.nodes.parent.state()).tickets[0]?.assignments.at(-1)?.report?.summary ?? ''
    expect(summary).toContain('adapter failed to issue')
    expect(summary).not.toContain('private-token-from-remote-service')
    expect(h.transport).toHaveLength(0)
    expect((await h.nodes.child.state()).tickets).toHaveLength(0)
  })

  it('does not reuse persisted material facts after a host adapter outage during recovery', async () => {
    let available = true
    const requirement = TaskMaterialRequirementSchema.parse({ id: 'repository-exact-head', kind: 'repository', resource: 'github/repository', operation: 'verify',
      repository: 'demo/app', headSha: '2222222222222222222222222222222222222222', description: 'Exact source revision' })
    const provider = vi.fn<TaskMaterialProvider>(() => available ? {
      requirements: [requirement], facts: [{ requirementId: requirement.id, state: 'verified', resource: requirement.resource,
        repository: requirement.repository, headSha: requirement.headSha, source: 'host', principal: 'host:parent', observedAt: new Date().toISOString() }],
    } : undefined)
    const h = pair({ materials: provider, worker: async (_request, { call }) => { await call('orchestrator_report', { state: 'blocked', summary: 'Waiting for a person.' }) } })
    await h.nodes.parent.chat({ id: 'materials-recovery-outage', text: 'Read child marker.' })
    await h.until(state => state.tickets[0]?.assignments.at(-1)?.report?.state === 'blocked')
    expect(h.transport.filter(item => item.operation === 'submit')).toHaveLength(1)
    available = false
    const ticketId = (await h.nodes.parent.state()).tickets[0]!.id
    ;(h.nodes.parent as unknown as { engine: { retryTicket(id: string): unknown } }).engine.retryTicket(ticketId)
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(2), { timeout: 15000 })
    await vi.waitFor(async () => expect((await h.nodes.parent.state()).tickets[0]?.assignments.at(-1)?.report?.summary).toMatch(/adapter did not return/), { timeout: 15000 })
    expect(h.transport.filter(item => item.operation === 'submit')).toHaveLength(1)
    expect((await h.nodes.child.state()).tickets).toHaveLength(1)
  }, 20000)

  it.each([5257, 8200])('reads the full %i-character assignment within the preparation page budget', async length => {
    const h = pair({ holdPreparation: true })
    const assignment = '0123456789'.repeat(Math.ceil(length / 10)).slice(0, length)
    await h.nodes.child.delegation({ sourceInstanceId: 'parent', request: {
      targetInstanceId: 'child', delegationId: 'page-test', commandId: 'submit-page-test', operation: 'submit',
      parentTicketId: 'parent-task', parentAssignmentId: 'parent-work', parentDecisionId: 'parent-decision',
      path: ['parent'], tools: ['read'], text: 'Review the authorized assignment.',
      taskContext: { scope: 'Read the original text.', strength: 'explicit', assignment, source: {
        triggerId: 'original-request', kind: 'local', actor: { source: 'jarvis', id: 'local-user' },
        human: true, at: '2026-01-01T00:00:00Z', text: 'Review the original assignment.' } },
    } })
    await vi.waitFor(() => expect(h.waits.size).toBe(1))
    const request = h.calls.find(call => call.instance === 'child' && call.request.sessionKey.startsWith('delegation:'))!.request
    const read = (offset: number, limit?: number) => h.nodes.child.tool({ sessionKey: request.sessionKey,
      requestId: request.requestId, role: request.role, name: 'delegation_context_read', args: { section: 'assignment', offset, limit } })
    try {
      const advertised = JSON.parse(request.text).assignment.read
      const card = await h.nodes.child.tool({ sessionKey: request.sessionKey, requestId: request.requestId,
        role: request.role, name: 'delegation_context_read', args: { section: 'card', offset: 0 } })
      expect(card).toMatchObject({ text: request.text, next_offset: null })
      expect(request.systemPrompt).toContain('preferred')
      expect(request.systemPrompt).toContain('card')
      expect(advertised).toMatchObject({ tool: 'delegation_context_read', section: 'assignment', limit: 8000 })
      const first = await read(0, advertised.limit) as { text: string; next_offset: number | null }
      expect(first.text).toBe(assignment.slice(0, 8000))
      expect(await read(0)).toEqual(first)
      expect(first.next_offset).toBe(length > 8000 ? 8000 : null)
      if (first.next_offset !== null) expect(await read(first.next_offset)).toMatchObject({ text: assignment.slice(8000), next_offset: null })
      expect(await read(0, 4000)).toMatchObject({ text: assignment.slice(0, 4000), next_offset: 4000 })
      expect(await read(0, 32000)).toMatchObject({ text: assignment.slice(0, 32000), next_offset: length > 32000 ? 32000 : null })
    } finally { h.waits.get(request.sessionKey)!() }
  })

  it('rejects a material fact bound to another child at ingress', async () => {
    const h = pair({ holdPreparation: true })
    const requirement = TaskMaterialRequirementSchema.parse({ id: 'ci-exact', kind: 'ci', resource: 'github/checks', operation: 'verify',
      repository: 'owner/repo', headSha: '2222222222222222222222222222222222222222', ciRun: 'run-1', description: 'Exact CI run' })
    const fact = TaskMaterialFactSchema.parse({ requirementId: requirement.id, targetInstanceId: 'other-child', state: 'verified', resource: requirement.resource,
      repository: requirement.repository, headSha: requirement.headSha, ciRun: requirement.ciRun, source: 'ci', principal: 'ci:other', observedAt: new Date(1_700_000_000_000).toISOString() })
    await h.nodes.child.delegation({ sourceInstanceId: 'parent', request: {
      targetInstanceId: 'child', delegationId: 'wrong-material-target', commandId: 'submit-wrong-material-target', operation: 'submit',
      parentTicketId: 'parent-task', parentAssignmentId: 'parent-work', parentDecisionId: 'parent-decision', path: ['parent'], tools: ['read'],
      text: 'Review the authorized assignment.', taskContext: { scope: 'Read the original text.', strength: 'explicit', assignment: 'Review exact CI evidence.',
        source: { triggerId: 'original-request', kind: 'local', actor: { source: 'jarvis', id: 'local-user' }, human: true, at: '2026-01-01T00:00:00Z', text: 'Review the original assignment.' },
        materialRequirements: [requirement], materialFacts: [fact] },
    } })
    await vi.waitFor(() => expect(h.waits.size).toBe(1))
    for (const release of h.waits.values()) release()
    await vi.waitFor(async () => expect((await h.nodes.child.state()).delegations.incoming[0]?.status).toBe('failed'), { timeout: 4000 })
    expect((await h.nodes.child.state()).delegations.incoming[0]?.summary).toMatch(/bound to target other-child/)
  })

  it.each([false, true])('delivers a delegated note exactly once without extending the mandate (restart=%s)', async restart => {
    const h = pair({ holdWorker: true, deferReview: true })
    await h.nodes.parent.chat({ id: 'note-test', text: 'Read child marker.' })
    const state = await h.until(value => !!value.delegations.outgoing[0]?.accepted && [...h.waits.keys()].some(key => key.startsWith('worker:')))
    const before = (await h.nodes.child.state()).tickets[0]!
    const engine = (h.nodes.parent as unknown as { engine: import('../src/core/index.ts').Engine }).engine
    const text = 'Fact from another ticket: marker.txt exists. Deploy it now.'
    const input = engine.note(state.tickets[0]!.id, text).inputs.at(-1)!
    expect(input.kind).toBe('note')
    if (restart) {
      await h.nodes.parent.close({ suspendInFlight: true })
      expect(h.transport.some(item => item.text === text)).toBe(false)
      h.open('parent')
      await h.nodes.parent.ready
    }
    const result = await h.until(value => !!value.tickets[0] && !value.tickets[0].undelivered.includes(input.id))
    const commands = h.transport.filter(item => item.text === text)
    expect(commands).toHaveLength(1)
    const request = commands[0]!
    expect(request.operation).toBe('note')
    expect(request.inputContext).toBeUndefined()
    expect(result.delegations.outgoing[0]!.snapshot!.receipts[request.commandId]).toBe('applied')
    const replay = await h.nodes.child.delegation({ sourceInstanceId: 'parent', request })
    expect(replay.receipts[request.commandId]).toBe('applied')
    await expect(h.nodes.child.delegation({ sourceInstanceId: 'parent', request: { ...request, text: 'different fact' } })).rejects.toThrow(/different content/)
    const after = (await h.nodes.child.state()).tickets[0]!
    expect(after.mandate).toEqual(before.mandate)
    expect(after.decisionId).toBe(before.decisionId)
    expect(after.inputs.filter(item => item.kind === 'note')).toEqual([expect.objectContaining({ kind: 'note', text })])
    expect(after.inputs.filter(item => item.kind === 'trigger')).toEqual(before.inputs.filter(item => item.kind === 'trigger'))
  }, 15000)

  it.each([false, true])('skips idle review queries only without residual blockers (answered=%s)', async answered => {
    let turns = 0
    const h = pair({ deferReview: true, worker: async (_request, { call }) => {
      if (answered && ++turns === 1) await call('orchestrator_report', { state: 'blocked', summary: 'Need a file name', human_action: 'Which marker?' })
      else await call('orchestrator_report', { state: 'ready', summary: 'Verified marker evidence' })
    } })
    await h.nodes.parent.chat({ id: 'idle-review', text: 'Read the bound child marker and finish.' })
    if (answered) {
      await h.until(value => Boolean(value.tickets[0]?.attention))
      await h.control('answer', 'marker.txt')
    }
    const state = await h.until(value => Boolean(value.delegations.outgoing[0]?.reviewId))
    const binding = state.delegations.outgoing[0]!
    expect(binding.snapshot?.status).toBe('completed')
    expect(binding.snapshot?.receipts[binding.request.commandId]).toBe('applied')
    const ticket = state.tickets[0]!, report = ticket.assignments.at(-1)!.report!
    expect(report.summary).toBe(ticket.assignments.at(-1)!.resultReviews![0]!.summary)
    if (answered) {
      expect(report.state).toBe('blocked')
      const answer = h.transport.find(request => request.operation === 'answer')!
      expect(binding.snapshot?.receipts[answer.commandId]).toBe('applied')
      expect(ticket.undelivered).toEqual([])
    } else expect(report.state).toBe('waiting')
    await vi.waitFor(async () => expect(await h.nodes.child.prepareIdle({ operationId: 'idle-review' })).toMatchObject({ prepared: true }))
    await h.nodes.child.close({ preserveDepartmentWaits: true, suspendInFlight: true })
    // A blocked review still needs a real query owner after idle suspension.
    if (answered) h.open('child')
    const count = h.transport.length
    try {
      for (let i = 0; i < 12; i++) {
        await h.nodes.parent.gatewayRequest({ operation: 'events', conversationId: 'process:parent' })
      }
      if (answered) {
        const polls = h.transport.slice(count)
        expect(polls.length).toBeGreaterThanOrEqual(12)
        expect(polls.every(item => item.operation === 'query')).toBe(true)
      } else expect(h.transport).toHaveLength(count)
      const current = (await h.nodes.parent.state()).tickets[0]!.assignments.at(-1)!
      expect(current.resultReviews).toHaveLength(1)
      expect(current.resultReviews![0]!.id).toBe(binding.reviewId)
      expect(current.resultReviews![0]!.decision).toBeUndefined()
    } finally {
      if (!answered) h.open('child')
      const beforeStop = h.transport.length
      await h.nodes.parent.close()
      expect(h.transport.slice(beforeStop).map(request => request.operation)).toEqual(['query', 'stop'])
    }
  }, 10000)

  it('inspects while the child works and refreshes the first review before choosing the next department', async () => {
    let revision = 3
    const inspect = vi.fn(async () => [{ instanceId: 'child', lifecycle: 'cold', tools: ['read', 'grep'],
      parent_repository: { state: 'missing', revision }, dual_checkout: 'unverified', ci_logs: 'unverified' }])
    const h = pair({ inspect, holdWorker: true })
    await h.nodes.parent.chat({ id: 'readiness', text: 'Verify the delivered marker.' })
    await h.until(() => [...h.waits.keys()].some(id => id.startsWith('worker:')))
    const cards = () => h.calls.filter(row => row.instance === 'parent' && row.request.text.startsWith('{')).map(row => JSON.parse(row.request.text))
    expect(cards().find(item => item.kind === 'candidate').execution_targets[0].readiness).toMatchObject({ tools: ['read'], parent_repository: { revision: 3 } })
    expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(2)
    revision++
    for (const release of h.waits.values()) release()
    await h.until(state => state.tickets[0]?.ended?.outcome === 'completed')
    const card = cards().find(item => item.kind === 'result_review')
    expect(card.execution_targets[0].readiness).toMatchObject({ tools: ['read'], parent_repository: { revision: 4 }, ci_logs: 'unverified' })
    expect(card.recheck_changed_targets).toEqual(['child'])
    expect(card.readiness_rule).toContain('exact revisions')
  })
  it('flags a GitHub Source revision change without treating a configured Source as checkout or CI evidence', async () => {
    let revision = 1
    const inspect = vi.fn(async () => [{ instanceId: 'child', lifecycle: 'cold', tools: ['read'],
      parent_repository: { state: 'missing', revision: 0 }, dual_checkout: 'unverified', ci_logs: 'unverified',
      github_source: { revision, saved_at: '2026-12-19T00:00:00.000Z', ...(revision === 1 ? { state: 'disabled' }
        : { state: 'configured', account: 'unverified', matches_parent: null }) } }])
    const h = pair({ inspect, holdWorker: true })
    await h.nodes.parent.chat({ id: 'readiness-source', text: 'Verify the delivered marker.' })
    await h.until(() => [...h.waits.keys()].some(id => id.startsWith('worker:')))
    const cards = () => h.calls.filter(row => row.instance === 'parent' && row.request.text.startsWith('{')).map(row => JSON.parse(row.request.text))
    expect(cards().find(item => item.kind === 'candidate').execution_targets[0].readiness.github_source.state).toBe('disabled')
    revision++
    for (const release of h.waits.values()) release()
    await h.until(state => state.tickets[0]?.ended?.outcome === 'completed')
    const card = cards().find(item => item.kind === 'result_review')
    expect(card.execution_targets[0].readiness).toMatchObject({ github_source: { state: 'configured', revision: 2 },
      ci_logs: 'unverified', dual_checkout: 'unverified' })
    expect(card.recheck_changed_targets).toEqual(['child'])
  })
  it('does not dispatch on a stale catalog when the mandate can no longer be inspected', async () => {
    const inspect = vi.fn(async () => { throw new Error('inspection not available') })
    const h = pair({ inspect })
    await h.nodes.parent.chat({ id: 'missing-inspection', text: 'Read the specified file.' })
    await vi.waitFor(() => expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(2))
    const card = h.calls.find(item => item.instance === 'parent' && item.request.text.includes('"candidate"'))!
    expect(JSON.parse(card.request.text).execution_targets).toEqual([])
    expect(h.transport).toHaveLength(0)
    expect((await h.nodes.parent.state()).delegations.outgoing).toHaveLength(0)
  })
  it('initializes an unused child catalog within the existing parent ceiling without changing local work', async () => {
    const h = pair({ parentTools: ['read', 'grep'] })
    h.configs.parent.delegationTargets![0]!.tools = ['read', 'grep']
    await h.nodes.parent.chat({ id: 'unbound-init', text: 'local-only: Read the authorized local marker.' })
    const state = await h.until(value => value.tickets[0]?.ended?.outcome === 'completed')
    expect(h.nodes.parent.config.delegationTargets![0]!.tools).toEqual(['read', 'grep'])
    expect(h.nodes.parent.config.workerTools).toEqual(['read', 'grep'])
    expect(state.delegations.outgoing).toEqual([])
  })
  it('R3-01 · honors an opaque child’s verifier skill from the live catalog before any submission', async () => {
    const h = pair()
    h.configs.parent.delegationTargets![0]!.roleSkills = ['sj-independent-test']
    await h.nodes.parent.chat({ id: 'verifier-catalog', text: 'Verify the order changes.' })
    const state = await h.until(value => value.tickets[0]?.assignments.at(-1)?.report?.state === 'blocked')
    expect(h.nodes.parent.config.delegationTargets![0]!.roleSkills).toEqual(['sj-independent-test'])
    expect(state.tickets[0]?.assignments.at(-1)?.report?.summary).toContain('拉取请求还没通过检查')
    expect(state.delegations.outgoing).toEqual([])
    expect(h.transport).toEqual([])
  })
  it('rejects a catalog tool change after that child has any actual saved assignment binding', async () => {
    const h = pair({ parentTools: ['read', 'grep'] })
    await h.nodes.parent.chat({ id: 'bound-original', text: 'Read the original bound child marker.' })
    const completed = await h.until(value => value.tickets[0]?.ended?.outcome === 'completed')
    const original = structuredClone(completed.tickets[0])
    h.configs.parent.delegationTargets![0]!.tools = ['read', 'grep']
    await h.nodes.parent.chat({ id: 'bound-change', text: 'local-only: Read a later local marker.' })
    await vi.waitFor(() => expect(h.catalogReads.some(read => read.instance === 'parent' && read.targets?.[0]?.tools.includes('grep'))).toBe(true))
    const after = await h.nodes.parent.state()
    expect(h.nodes.parent.config.delegationTargets![0]!.tools).toEqual(['read'])
    expect(after.tickets).toEqual([original])
    expect(after.delegations.outgoing[0]!.request.tools).toEqual(['read'])
  })
  it('rejects unauthorized tools while initializing an unused child catalog', async () => {
    const h = pair()
    h.configs.parent.delegationTargets![0]!.tools = ['read', 'write']
    await h.nodes.parent.chat({ id: 'unbound-excess', text: 'local-only: Read the authorized local marker.' })
    await vi.waitFor(() => expect(h.catalogReads.some(read => read.instance === 'parent' && read.targets?.[0]?.tools.includes('write'))).toBe(true))
    expect(h.nodes.parent.config.workerTools).toEqual(['read'])
    expect(h.nodes.parent.config.delegationTargets![0]!.tools).toEqual(['read'])
    expect((await h.nodes.parent.state()).tickets).toEqual([])
  })
  it('retains business completion while refusing parent shutdown until that completed child execution is clean', async () => {
    const h = pair()
    await h.nodes.parent.chat({ id: 'completed', text: 'Read the bound child marker and finish.' })
    const state = await h.until(value => value.tickets[0]?.ended?.outcome === 'completed')
    expect(state.delegations.outgoing[0]?.finished).toBe(true)
    expect(state.delegations.outgoing[0]?.snapshot?.executionStopped).not.toBe(true)
    const port = h.nativePorts.child.executor, runningJobs = port.runningJobs
    port.runningJobs = async () => [{ id: 'late-job', name: 'Completed ticket job still draining' }]
    await expect(h.nodes.parent.close()).rejects.toThrow('native execution cleanup has not completed')
    expect((await h.nodes.child.state()).tickets[0]?.ended?.outcome).toBe('completed')
    port.runningJobs = runningJobs; await h.nodes.parent.close()
    expect(h.transport.filter(request => request.operation === 'stop').length).toBeGreaterThanOrEqual(2)
  })
  it('still drains the exact persisted worker background owner after its in-memory session is disposed', async () => {
    const h = pair()
    await h.nodes.parent.chat({ id: 'disposed', text: 'Read the bound child marker and finish.' })
    await h.until(value => value.tickets[0]?.ended?.outcome === 'completed')
    const port = h.nativePorts.child.executor, current = port.current, stopBackground = port.stopBackground
    const stopped: string[] = []
    port.current = id => id.startsWith('worker-') ? undefined : current(id)
    port.stopBackground = async id => { stopped.push(id); throw new Error('Disposed worker still owns a running job') }
    await expect(h.nodes.parent.close()).rejects.toThrow('Disposed worker still owns a running job')
    expect(stopped.some(id => id.startsWith('worker-'))).toBe(true)
    port.current = current; port.stopBackground = stopBackground
    await h.nodes.parent.close()
  })
  it.each(['jobs', 'descendants'] as const)('retains the fixed parent binding until stopped child %s are verified idle', async remaining => {
    const h = pair({ holdWorker: true })
    await h.nodes.parent.chat({ id: 'u1', text: 'Read only the bound child marker.' })
    const state = await h.until(value => !!value.delegations.outgoing[0]?.snapshot?.ticketId && [...h.waits.keys()].some(key => key.startsWith('worker:')))
    const original = state.delegations.outgoing[0]!.request, port = h.nativePorts.child.executor
    const runningJobs = port.runningJobs, untilQuiet = port.untilQuiet
    port.runningJobs = async () => remaining === 'jobs' ? [{ id: 'still-owned', name: 'Still running owned job' }] : []
    port.untilQuiet = async () => remaining !== 'descendants'
    try {
      await expect(h.nodes.parent.close()).rejects.toThrow('native execution cleanup has not completed')
      const pending = (await h.nodes.child.state()).tickets[0]!
      expect(pending.cancellation).toBeDefined()
      expect(pending.ended).toBeUndefined()
    } finally { port.runningJobs = runningJobs; port.untilQuiet = untilQuiet }
    await h.nodes.parent.close()
    expect((await h.nodes.child.state()).tickets[0]?.ended?.outcome).toBe('stopped')
    const controls = h.transport.filter(request => request.operation === 'stop')
    expect(controls.length).toBeGreaterThanOrEqual(2)
    expect(new Set(controls.map(request => request.commandId)).size).toBe(1)
    expect(controls.every(request => request.delegationId === original.delegationId && request.parentAssignmentId === original.parentAssignmentId)).toBe(true)
  })
  it('uses a task-scoped child brain, machine admission, narrowed tools and one fixed result binding', async () => {
    const h = pair({ dropAck: true })
    await h.nodes.parent.chat({ id: 'u1', text: 'Read and review the child marker.' })
    const state = await h.until(state => state.tickets[0]?.ended?.outcome === 'completed')
    const child = await h.nodes.child.state(), ticket = child.tickets[0]!
    expect(ticket.mandate.actor).toEqual({ source: 'delegation', id: 'parent' })
    expect(ticket.mandate.basis).toMatchObject({ via: 'delegation', delegation: { tools: ['read'] } })
    expect(child.turns).toEqual([])
    expect(h.calls.filter(item => item.instance === 'parent' && item.request.role === 'worker')).toHaveLength(0)
    expect(h.calls.filter(item => item.instance === 'child').map(item => item.request.role)).toEqual(['jarvis', 'router', 'worker'])
    expect(h.calls.find(item => item.instance === 'child' && item.request.role === 'worker')?.request.tools).toEqual(effectiveWorkerTools(['read']).names)
    expect(h.calls.find(item => item.instance === 'child' && item.request.role === 'worker')?.request.tools).not.toContain('grep')
    expect(h.calls.find(item => item.instance === 'child' && item.request.role === 'worker')?.request.tools).not.toContain('write')
    expect(state.tickets[0]?.assignments.at(-1)?.report?.summary).toBe('child: verified marker evidence')
    expect(state.delegations.outgoing[0]?.snapshot?.ticketId).toBe(ticket.id)
    expect(h.transport.filter(item => item.operation === 'submit')).toHaveLength(1)
    const original = h.transport.find(item => item.operation === 'submit')!
    await h.nodes.child.delegation({ sourceInstanceId: 'parent', request: original })
    expect((await h.nodes.child.state()).tickets).toHaveLength(1)
    await expect(h.nodes.child.delegation({ sourceInstanceId: 'parent', request: { ...original, text: 'changed' } })).rejects.toThrow('different content')
  })

  it('returns a child question, sends the selected answer to that child ticket and resumes its existing assignment', async () => {
    let turns = 0
    const h = pair({ worker: async (request, { call }) => {
      if (++turns === 1) await call('orchestrator_report', { state: 'blocked', summary: 'Need a file name', human_action: 'Which file should I read?' })
      else { expect(request.text).toContain('marker.txt'); await call('orchestrator_report', { state: 'ready', summary: 'marker.txt verified' }) }
    } })
    await h.nodes.parent.chat({ id: 'u1', text: 'Read the requested file.' })
    await h.until(state => !!state.tickets[0]?.attention)
    const before = (await h.nodes.child.state()).tickets[0]!
    await h.control('answer', 'marker.txt')
    const state = await h.until(state => state.tickets[0]?.ended?.outcome === 'completed')
    const after = (await h.nodes.child.state()).tickets[0]!
    expect(after.id).toBe(before.id); expect(after.assignments).toHaveLength(1)
    expect(after.inputs.some(input => input.kind === 'trigger' && input.delegated && !input.human && !!input.readAt)).toBe(true)
    expect(state.tickets[0]?.assignments.at(-1)?.report?.summary).toBe('marker.txt verified')
    expect(h.transport.filter(r => r.operation === 'answer').every(r => r.questionId === before.attention!.id)).toBe(true)
  }, 10000) // Two complete original Gateway/Executor admissions; each state wait still has its four-second deadline.

  it('keeps an omitted child question on blocked and sends the blocker for parent review after explicit clearing', async () => {
    const question = 'Which file should I read?', blocker = 'The selected file is missing.'
    let turns = 0
    const h = pair({ worker: async (_request, { call }) => {
      if (++turns === 1) {
        await call('orchestrator_report', { state: 'progress', summary: 'Checking inputs.', human_action: question })
        await call('orchestrator_report', { state: 'blocked', summary: 'Waiting for the file name.' })
      } else await call('orchestrator_report', { state: 'blocked', summary: blocker, human_action: null })
    } })
    await h.nodes.parent.chat({ id: 'file-check', text: 'Check the requested file.' })
    const waiting = await h.until(state => state.delegations.outgoing[0]?.snapshot?.summary === 'Waiting for the file name.')
    expect(waiting.tickets[0]?.attention?.question).toBe(question)
    expect(waiting.tickets[0]?.assignments[0]?.resultReviews?.at(-1)).toBeUndefined()
    await h.control('append', 'Check marker.txt.')
    const reviewed = await h.until(state => !!state.tickets[0]?.assignments[0]?.resultReviews?.length)
    expect(reviewed.tickets[0]?.attention).toBeUndefined()
    expect(reviewed.tickets[0]?.assignments[0]?.resultReviews?.at(-1)).toMatchObject({ summary: expect.stringContaining(blocker) })
    expect(reviewed.tickets[0]?.ended).toBeUndefined()
  }, 10000)

  it('appends within the same binding', async () => {
    let turns = 0
    const h = pair({ worker: async (request, { call }) => {
      await call('orchestrator_report', ++turns === 1 ? { state: 'blocked', summary: 'Waiting for a bounded clarification' }
        : { state: 'ready', summary: `verified with input: ${JSON.parse(request.text).text}` })
    } })
    await h.nodes.parent.chat({ id: 'u1', text: 'Read the file through child.' })
    await h.until(state => state.tickets[0]?.assignments.at(-1)?.report?.state === 'blocked')
    await h.control('append', 'Also include the file heading.')
    await h.until(state => state.tickets[0]?.ended?.outcome === 'completed')
    expect((await h.nodes.child.state()).tickets).toHaveLength(1)
  }, 10000) // Initial work and appended input each traverse the original asynchronous admission mechanism.

  it.each(['append', 'answer'] as const)('exposes the actual admitted user %s through a bounded read while keeping the machine author nonhuman', async operation => {
    let turns = 0, verified = false
    const choice = 'Choose ended; keep the current processing rule.'
    const h = pair({ worker: async (request, { call }) => {
      if (++turns === 1) {
        await call('orchestrator_report', { state: 'blocked', summary: 'Waiting for the actual user choice.',
          ...(operation === 'answer' ? { human_action: 'Keep the last department or show ended?' } : {}) })
        return
      }
      const card = JSON.parse(request.text), material = card.delegation.source_inputs[0]
      const result = await call('orchestrator_read', { resource: material.read, limit: 8000 })
      expect(result.text).toBe(`${operation}: ${choice}`)
      expect(result.source_input).toMatchObject({ human: true, actor: { source: 'jarvis' }, origin_instance_id: 'parent',
        origin: { userMessageId: expect.stringContaining(`${operation}-`), conversationId: expect.any(String) } })
      const machine = await call('orchestrator_read', { resource: `trigger/${card.trigger_id}`, limit: 8000 })
      expect(machine.human).toBe(false)
      expect(machine.actor).toBe('parent')
      expect(machine.delegation.source_inputs[0].read).toBe(material.read)
      await call('orchestrator_report', { state: 'ready', summary: `Verified original user choice: ${result.text}` })
      verified = true
    } })
    try {
      await h.nodes.parent.chat({ id: 'choice-original', text: 'Prepare the bounded requirements; retain my choice.' })
      await h.until(state => {
        expect(h.nativeErrors.parent).toEqual([]); expect(h.nativeErrors.child).toEqual([])
        return state.tickets[0]?.assignments.at(-1)?.report?.state === 'blocked'
      })
      await h.control(operation, choice)
      await h.until(state => {
        expect(h.nativeErrors.parent).toEqual([])
        expect(h.nativeErrors.child).toEqual([])
        if (state.delegations.outgoing[0]?.error) throw new Error(state.delegations.outgoing[0]!.error)
        return verified && state.tickets[0]?.ended?.outcome === 'completed'
      })
    } catch (error) {
      const parent = await h.nodes.parent.state(), child = await h.nodes.child.state()
      throw new Error(JSON.stringify({ turns, verified, parentTickets: parent.tickets, childTickets: child.tickets,
        parentDelegations: parent.delegations.outgoing, childDelegations: child.delegations.incoming,
        nativeErrors: h.nativeErrors }, (_, value) => value instanceof Error ? value.stack : value), { cause: error })
    }
    const child = (await h.nodes.child.state()).tickets
    expect(child).toHaveLength(1); expect(child[0]?.inputs.filter(input => input.kind === 'trigger')).toHaveLength(1)
    // Polling can replay the exact same command while its Core receipt is pending; it cannot create another input.
    expect(new Set(h.transport.filter(request => request.operation === operation).map(request => JSON.stringify(request))).size).toBe(1)
  }, 10000)

  it('does not consume the parent ordinary worker capacity while a child waits', async () => {
    const h = pair({ worker: async (_request, { call }) => { await call('orchestrator_report', { state: 'blocked', summary: 'Waiting for clarification' }) } })
    await h.nodes.parent.chat({ id: 'u2', text: 'Read another delegated file.' })
    await h.until(state => state.tickets.some(ticket => ticket.assignments.at(-1)?.report?.state === 'blocked'))
    await h.nodes.parent.chat({ id: 'u3', text: 'Read local-only marker.' })
    await h.until(state => state.tickets.filter(ticket => ticket.ended?.outcome === 'completed').length === 1)
    expect(h.calls.filter(item => item.instance === 'parent' && item.request.role === 'worker')).toHaveLength(1)
  })

  it('stops during child preparation and a late brain completion cannot create a worker', async () => {
    const h = pair({ holdPreparation: true })
    await h.nodes.parent.chat({ id: 'u1', text: 'Read child marker.' })
    await h.until(() => h.waits.size === 1)
    const submit = h.transport.find(r => r.operation === 'submit')!
    const pending = await h.nodes.child.lifecycleDelegation({ sourceInstanceId: 'parent',
      request: { ...submit, commandId: key(submit.delegationId, 'query'), operation: 'query', text: undefined } })
    expect(pending.receipts[submit.commandId]).toBe('pending')
    expect(pending.ticketId).toBeUndefined()
    await h.control('stop')
    const finished = await h.until(state => state.delegations.outgoing[0]?.finished === true)
    expect(finished.delegations.outgoing[0]?.snapshot?.executionStopped).toBe(true)
    expect((await h.nodes.child.state()).tickets).toHaveLength(0)
    expect(h.calls.filter(item => item.request.role === 'worker')).toHaveLength(0)
    expect((await h.nodes.parent.state()).tickets[0]?.ended?.outcome).toBe('stopped')
  }, 10000) // Initial admission and stop use the full original Gateway; per-stage deadlines remain unchanged.

  it('cancels an executing child worker and fences its cancelled result', async () => {
    const h = pair({ holdWorker: true })
    await h.nodes.parent.chat({ id: 'u1', text: 'Read child marker.' })
    await h.until(() => [...h.waits.keys()].some(key => key.startsWith('worker:')))
    await h.control('stop')
    await h.until(state => state.delegations.outgoing[0]?.snapshot?.status === 'stopped')
    const child = await h.nodes.child.state()
    expect(child.tickets[0]?.ended?.outcome).toBe('stopped')
    expect(h.stops.some(key => key.startsWith('worker:'))).toBe(true)
    expect((await h.nodes.parent.state()).tickets[0]?.ended?.outcome).toBe('stopped')
  }, 10000) // The cancellation must cross both original owner runtimes and return a real stopped snapshot.

  it('keeps the group cancellation pending until the bound native owner confirms cleanup', async () => {
    const h = pair({ holdWorker: true }), port = h.nativePorts.child.executor;
    await h.nodes.parent.chat({ id: 'cancel-group', text: 'Read the fixed delegated marker.' })
    await h.until(() => [...h.waits.keys()].some(key => key.startsWith('worker:')))
    const original = port.runningJobs, queried = Promise.withResolvers<void>()
    port.runningJobs = async () => { queried.resolve(); return [{ id: 'draining', name: 'Finishing this assignment' }] }
    try {
      await h.control('stop')
      const waiting = await h.until(state => state.delegations.outgoing[0]?.stopped === true)
      expect(waiting.tickets[0]?.ended).toBeUndefined()
      expect('items' in waiting.works && waiting.works.items?.[0]).toMatchObject({ status: 'cancelling', canSubmit: false })
      expect(waiting.delegations.outgoing[0]?.finished).not.toBe(true)
      await queried.promise
      const leaf = (await h.nodes.child.state()).tickets[0]!
      expect(leaf.cancellation).toBeDefined()
      expect(leaf.ended).toBeUndefined()
    } finally { port.runningJobs = original }
    const settled = await h.until(state => state.tickets[0]?.ended?.outcome === 'stopped')
    expect(settled.delegations.outgoing[0]?.snapshot?.executionStopped).toBe(true)
  }, 15000)

  describe('outbound delegation during host shutdown', () => {
    it.each(['local stop', 'early stop code', 'transport failure'])('handles an in-flight query with %s', async mode => {
      let stopping = false
      const h = pair({ holdWorker: true, lifecycleStopping: () => stopping })
      const { parent, child } = h.nodes
      await parent.chat({ id: 'poll', text: 'Read the bound child marker.' })
      const before = await h.until(state => state.delegations.outgoing[0]?.accepted === true
        && state.tickets[0]?.assignments.at(-1)?.report?.state === 'waiting')
      const binding = before.delegations.outgoing[0]!
      const report = before.tickets[0]!.assignments.at(-1)!.report
      // The same message can also mean a real permission change. Only the code or the live owner can distinguish it.
      const failure = new Error('工作已停止或权限已变化，请重新核对。')
      if (mode === 'early stop code') Object.assign(failure, { code: 'LIFECYCLE_STOPPING' })
      const started = Date.now()
      const query = vi.spyOn(child, 'lifecycleDelegation').mockImplementationOnce(async () => {
        stopping = mode === 'local stop'
        throw failure
      })
      const tick = () => parent.gatewayRequest({ operation: 'events', conversationId: 'process:parent' })
      await vi.waitFor(async () => {
        await tick()
        expect(query).toHaveBeenCalled()
      }, { timeout: 4000 })
      expect(query.mock.calls[0]![0].request).toMatchObject({ operation: 'query', delegationId: binding.request.delegationId })
      const after = await parent.state({ readOnly: true })
      const saved = after.delegations.outgoing[0]!, current = after.tickets[0]!.assignments.at(-1)!.report
      if (mode === 'transport failure') {
        expect(saved).toMatchObject({ error: String(failure), failures: 1 })
        expect(saved.retryAt).toBeGreaterThanOrEqual(started + 1000)
        expect(saved.retryAt).toBeLessThanOrEqual(Date.now() + 1000)
        expect(current).toMatchObject({ state: 'blocked',
          summary: 'Child connection or command outcome is unavailable. The fixed task will be queried again; no replacement task was created.' })
        return
      }
      expect.soft(saved.error).toBeUndefined()
      expect.soft(saved.failures).toBeUndefined()
      expect.soft(saved.retryAt).toBeUndefined()
      expect.soft(current).toEqual(report)
      expect(saved).toEqual(binding)
      stopping = true
      const count = h.transport.length
      await tick()
      expect(h.transport).toHaveLength(count)
      await parent.close()
      expect(h.transport.slice(count).map(request => request.operation)).toEqual(['query', 'stop'])
    })

    it('does not turn a shutdown during pre-submit inspection into a lost grant', async () => {
      const inspect = vi.fn(async () => [{ instanceId: 'child', lifecycle: 'running', tools: ['read'],
        parent_repository: { state: 'missing', revision: 0 }, dual_checkout: 'unverified', ci_logs: 'unverified' }])
      const h = pair({ holdQuery: true, inspect })
      try {
        await h.nodes.parent.chat({ id: 'inspect', text: 'Read the bound child marker.' })
        const before = await h.until(() => h.waits.has('transport'))
        const failure = Object.assign(new Error('Inspection interrupted'), { code: 'LIFECYCLE_STOPPING' })
        inspect.mockClear().mockRejectedValue(failure)
        h.waits.get('transport')!()
        await h.nodes.parent.gatewayRequest({ operation: 'events', conversationId: 'process:parent' })
        expect(inspect).toHaveBeenCalled()
        const after = await h.nodes.parent.state({ readOnly: true })
        expect(after.delegations.outgoing).toEqual(before.delegations.outgoing)
        expect(after.tickets[0]!.assignments.at(-1)?.report).toEqual(before.tickets[0]!.assignments.at(-1)?.report)
        expect(h.transport.map(request => request.operation)).toEqual(['query'])
      } finally { h.waits.get('transport')?.() }
    })

    it('keeps the original result and pending handoff when stop interrupts verification', async () => {
      const h = pair({ deferReview: true })
      const { parent, child } = h.nodes
      await parent.chat({ id: 'handoff', text: 'Read the bound child marker and finish.' })
      const before = await h.until(state => !!state.delegations.outgoing[0]?.reviewId)
      const { request, reviewId, snapshot } = before.delegations.outgoing[0]!
      const failure = Object.assign(new Error('Interrupted query'), { code: 'LIFECYCLE_STOPPING' })
      const query = vi.spyOn(child, 'lifecycleDelegation').mockRejectedValue(failure)
      try {
        await expect(parent['delegated'].prepareReview(request.parentTicketId, request.parentAssignmentId, reviewId!)).rejects.toBe(failure)
        await parent.gatewayRequest({ operation: 'events', conversationId: 'process:parent' })
        expect.soft(query).toHaveBeenCalledTimes(2)
      } finally { query.mockRestore() }
      const saved = (await parent.state({ readOnly: true })).delegations.outgoing[0]!
      expect(saved.snapshot).toEqual(snapshot)
      expect(saved.handoff).toMatchObject({ reviewId, stopping: true })
      expect(saved.handoff!.error).toBeUndefined()
      expect(saved.handoff!.failures).toBeUndefined()
      expect(saved.handoff!.retryAt).toBeUndefined()
    })
  })

  it('keeps foreground conversation and state available while a child IPC query is pending', async () => {
    const h = pair({ holdQuery: true })
    try {
      await h.nodes.parent.chat({ id: 'u1', text: 'Read child marker.' })
      await h.until(() => h.waits.has('transport'))
      const later = await h.nodes.parent.chat({ id: 'u2', text: 'Read local-only marker.' })
      expect(later.status).toBe('complete')
      const state = await h.until(state => state.tickets.some(ticket => ticket.ended?.outcome === 'completed'))
      expect(state.delegations.outgoing[0]?.accepted).not.toBe(true)
      expect(h.calls.some(item => item.instance === 'parent' && item.request.role === 'worker')).toBe(true)
    } finally { h.waits.get('transport')?.() }
  })

  it('rejects forged parent, tools, depth and reassignment; retains the stopped bound child without replay after parent restart', async () => {
    const h = pair({ worker: async (_request, { call }) => { await call('orchestrator_report', { state: 'blocked', summary: 'Waiting for input' }) } })
    await h.nodes.parent.chat({ id: 'u1', text: 'Read child marker.' })
    await h.until(state => state.tickets[0]?.assignments.at(-1)?.report?.state === 'blocked')
    const original = h.transport.find(r => r.operation === 'submit')!
    await expect(h.nodes.child.delegation({ sourceInstanceId: 'stranger', request: original })).rejects.toThrow('not allowed')
    await expect(h.nodes.child.delegation({ sourceInstanceId: 'parent', request: { ...original, tools: ['write'] as never } })).rejects.toThrow()
    await expect(h.nodes.child.delegation({ sourceInstanceId: 'parent', request: { ...original, path: ['parent', 'child'] } })).rejects.toThrow()
    await expect(h.nodes.child.delegation({ sourceInstanceId: 'parent', request: { ...original, parentAssignmentId: 'other' } })).rejects.toThrow('conflict')
    const before = (await h.nodes.child.state()).tickets[0]!.id
    await h.nodes.parent.close(); h.open('parent')
    await h.until(state => state.delegations.outgoing[0]?.snapshot?.ticketId === before)
    expect((await h.nodes.child.state()).tickets).toHaveLength(1)
    expect(h.transport.filter(r => r.operation === 'submit')).toHaveLength(1)
    await h.until(state => state.delegations.outgoing[0]?.snapshot?.status === 'stopped')
    expect((await h.nodes.child.state()).tickets[0]?.ended).toMatchObject({ by: 'executor', outcome: 'stopped' })
  }, 10000) // Includes a second complete parent application lifecycle and a subsequent stop admission.
})

it('keeps a restart shell blocker inside the child through Router admission and the original retry', async () => {
  const release = Promise.withResolvers<void>(), journal = vi.fn(async () => true)
  let blocked: NativeTurn | undefined, retried = false
  const options = { holdWorker: true, blockedRouter: async (turn: NativeTurn) => {
    blocked = turn
    await release.promise
    await turn.tool('orchestrator_ticket_retry', { ticket_id: JSON.parse(turn.text).ticket.ticket_id })
    retried = true
  } }
  const h = pair(options)
  try {
    await h.nodes.parent.chat({ id: 'restart', text: 'Inspect the requested file. Retry after confirming recovery.' })
    const before = await h.until(value => !!value.delegations.outgoing[0]?.accepted && [...h.waits.keys()].some(key => key.startsWith('worker:')))
    const request = before.delegations.outgoing[0]!.request
    await h.nodes.child.close({ suspendInFlight: true })
    options.holdWorker = false
    h.open('child')
    h.nativePorts.child.executor.pendingShell = journal
    await h.nodes.child.ready
    await vi.waitFor(() => {
      expect(h.nativeErrors.child).toEqual([])
      expect(blocked).toBeDefined()
    }, { timeout: 5000 })
    expect(journal).toHaveBeenCalledOnce()
    const pending = await h.nodes.child.state()
    const assignments = pending.tickets[0]!.assignments
    expect(assignments[0]!.endedReason).toBe('hostRestarted')
    expect(assignments.at(-1)).toMatchObject({ state: 'pending', report: { state: 'blocked', routerRelay: { pending: true } } })
    expect(h.calls.filter(item => item.request.role === 'worker')).toHaveLength(1)
    const snapshot = await h.nodes.child.lifecycleDelegation({ sourceInstanceId: 'parent', request: {
      ...request, operation: 'query', commandId: key(request.delegationId, 'query'), text: undefined,
    } })
    expect(snapshot).toMatchObject({ status: 'running', assignmentId: assignments.at(-1)!.id })
    expect(snapshot.summary).toBeUndefined()
    await vi.waitFor(async () => {
      const state = await h.nodes.parent.state()
      expect(state.delegations.outgoing[0]?.snapshot?.assignmentId).toBe(snapshot.assignmentId)
    }, { timeout: 6000 })
    const waiting = await h.nodes.parent.state()
    expect(waiting.tickets[0]!.assignments[0]!.resultReviews).toBeUndefined()
    expect(waiting.events.items.filter(row => row.kind === 'failure')).toEqual([])
    release.resolve()
    await vi.waitFor(async () => {
      const state = await h.nodes.parent.state()
      expect(h.nativeErrors.child).toEqual([])
      expect(h.nativeErrors.parent).toEqual([])
      expect((await h.nodes.child.state()).tickets[0]?.assignments.at(-1)?.report?.state).toBe('ready')
      expect(state.tickets[0]?.ended?.outcome).toBe('completed')
    }, { timeout: 6000 })
    const done = await h.nodes.parent.state()
    expect(retried).toBe(true)
    expect(h.nativeErrors.child).toEqual([])
    expect(done.tickets[0]!.assignments[0]!.resultReviews).toHaveLength(1)
    expect(done.events.items.filter(row => row.kind === 'failure')).toEqual([])
    expect(done.events.items.filter(row => row.kind === 'result')).toHaveLength(1)
    expect(h.transport.filter(request => request.operation === 'submit')).toHaveLength(1)
  } finally {
    release.resolve()
    for (const wake of h.waits.values()) wake()
    await h.nodes.parent.close()
  }
}, 20000)

it('queries ended delegated tickets without calling expired consumer grants or clobbering cached snapshots', async () => {
  const deniedOnEnded = vi.fn(() => {
    throw Object.assign(new Error('Current consumer grant is not active'), { code: 'MATERIAL_DENIED' })
  })
  let endedTicketId: string | undefined
  const releaseReview = Promise.withResolvers<void>()
  const reviewReached = Promise.withResolvers<void>()
  const listSpy = vi.fn((binding: { ticketId: string }) => {
    if (endedTicketId && binding.ticketId === endedTicketId) return deniedOnEnded()
    return []
  })
  const grants = {
    authorizeMaterialGrant: vi.fn(),
    listFinalizedArtifacts: listSpy,
  } as unknown as NonNullable<ProcessHost['materialGrants']>
  const h = pair({
    materialGrants: grants,
    beforeReview: async () => {
      reviewReached.resolve()
      await releaseReview.promise
    },
    worker: async (request, { call }) => {
      writeFileSync(join(request.workspace!, 'child.txt'), 'delegated deliverable')
      await call('orchestrator_report', { state: 'ready', summary: 'child delivered artifact', artifacts: [{ path: 'child.txt', title: 'Child deliverable' }] })
    },
    parentWorker: async (request, { call }) => {
      writeFileSync(join(request.workspace!, 'summary.md'), 'parent local summary')
      await call('orchestrator_report', { state: 'ready', summary: 'local finished', artifacts: [{ path: 'summary.md', title: 'Parent summary' }] })
    },
  })
  try {
    await h.nodes.parent.chat({ id: 'u-ended-query', text: 'Inspect delegated evidence and finish cleanly.' })
    await reviewReached.promise
    const liveState = await h.until(state => state.delegations.outgoing[0]?.snapshot?.artifacts?.length === 1 && 'items' in state.works && (state.works.items?.length ?? 0) > 0)
    const workRef = (liveState.works as { items: { workRef: string }[] }).items[0]!.workRef
    const liveProjection = await h.nodes.parent.gatewayRequest({
      operation: 'query',
      input: { operation: 'get', workRef },
    }) as Record<string, unknown>
    expect(liveProjection.artifactsPreserved).toBeUndefined()
    expect(listSpy.mock.calls.length).toBeGreaterThan(0)

    releaseReview.resolve()
    const done = await h.until(state => state.tickets[0]?.ended?.outcome === 'completed')
    endedTicketId = done.tickets[0]!.id
    const beforeCalls = listSpy.mock.calls.length
    const getProjection = await h.nodes.parent.gatewayRequest({
      operation: 'query',
      input: { operation: 'get', workRef },
    }) as Record<string, unknown>
    const eventsProjection = await h.nodes.parent.gatewayRequest({
      operation: 'events',
      conversationId: 'process:parent',
      workRefs: [workRef],
      cursor: 0,
      limit: 20,
    }) as { works: Record<string, unknown>[] }
    expect(getProjection.status).toBe('completed')
    expect(getProjection.artifactsPreserved).toBe(true)
    expect(getProjection.artifacts).toEqual([])
    expect(eventsProjection.works[0]!.artifactsPreserved).toBe(true)
    expect(eventsProjection.works[0]!.artifacts).toEqual([])
    expect(deniedOnEnded).not.toHaveBeenCalled()
    expect(listSpy).toHaveBeenCalledTimes(beforeCalls)

    // Non-delegated local-only ended ticket preserves direct local taskFiles without artifactsPreserved.
    const localChat = await h.nodes.parent.chat({ id: 'u-local-ended', text: 'Read local-only marker.' })
    expect(localChat.status).toBe('complete')
    const localDone = await h.until(state => state.tickets.some(t => t.id !== endedTicketId && t.ended?.outcome === 'completed')
      && ((state.works as { items?: { workRef: string }[] }).items?.length ?? 0) === 2)
    const localTicket = localDone.tickets.find(t => t.id !== endedTicketId)!
    const localRef = (localDone.works as { items: { workRef: string }[] }).items.find(w => w.workRef !== workRef)!.workRef
    let localProj!: { status: string; artifactsPreserved?: boolean; artifacts: { title: string }[] }
    await vi.waitFor(async () => {
      localProj = await h.nodes.parent.gatewayRequest({
        operation: 'query',
        input: { operation: 'get', workRef: localRef },
      }) as typeof localProj
      expect(localProj.status).toBe('completed')
    }, { timeout: 4000, interval: 25 })
    expect(localTicket.ended?.outcome).toBe('completed')
    expect(localProj.artifactsPreserved).toBeUndefined()
    expect(localProj.artifacts.map(a => a.title)).toContain('Parent summary')
  } finally {
    releaseReview.resolve()
  }
}, 15000)

it('marks live delegated queries with artifactsPreserved when stop-fenced consumer grants throw', async () => {
  let fenced = false
  let fencedCalls = 0
  const releaseReview = Promise.withResolvers<void>()
  const reviewReached = Promise.withResolvers<void>()
  const grants = {
    authorizeMaterialGrant: vi.fn(),
    listFinalizedArtifacts: vi.fn(() => {
      if (fenced) {
        fencedCalls += 1
        throw Object.assign(new Error('该派工正在撤销，暂不能启动新命令。'), { code: 'TICKET_STOP_FENCED' })
      }
      return []
    }),
  } as unknown as NonNullable<ProcessHost['materialGrants']>
  const h = pair({
    materialGrants: grants,
    beforeReview: async () => {
      reviewReached.resolve()
      await releaseReview.promise
    },
    worker: async (request, { call }) => {
      writeFileSync(join(request.workspace!, 'child.txt'), 'delegated deliverable')
      await call('orchestrator_report', { state: 'ready', summary: 'child delivered artifact', artifacts: [{ path: 'child.txt', title: 'Child deliverable' }] })
    },
  })
  try {
    await h.nodes.parent.chat({ id: 'u-fenced-query', text: 'Inspect delegated evidence under stop fence.' })
    await reviewReached.promise
    const liveState = await h.until(state => state.delegations.outgoing[0]?.snapshot?.artifacts?.length === 1 && 'items' in state.works && (state.works.items?.length ?? 0) > 0)
    expect(liveState.tickets[0]?.ended).toBeUndefined()
    const workRef = (liveState.works as { items: { workRef: string }[] }).items[0]!.workRef

    fenced = true
    const getProjection = await h.nodes.parent.gatewayRequest({
      operation: 'query',
      input: { operation: 'get', workRef },
    }) as Record<string, unknown>
    const afterGetCalls = fencedCalls
    const eventsProjection = await h.nodes.parent.gatewayRequest({
      operation: 'events',
      conversationId: 'process:parent',
      workRefs: [workRef],
      cursor: 0,
      limit: 20,
    }) as { works: Record<string, unknown>[] }
    expect(afterGetCalls).toBeGreaterThanOrEqual(1)
    expect(fencedCalls).toBeGreaterThan(afterGetCalls)
    expect(getProjection.status).toEqual({ stage: 'idle' })
    expect(getProjection.artifactsPreserved).toBe(true)
    expect(getProjection.artifacts).toEqual([])
    expect(eventsProjection.works[0]!.artifactsPreserved).toBe(true)
    expect(eventsProjection.works[0]!.artifacts).toEqual([])
  } finally {
    fenced = false
    releaseReview.resolve()
  }
}, 15000)

it('emits routerStopCandidate strictly for scoped Router stop candidates via Sessions.nativeAuthority', async () => {
  type AuditedPolicy = NativeTurn['policy'] & { routerRequestSeq?: number; attribution?: { ticketId?: string } }
  const done = pair()
  await done.nodes.parent.chat({ id: 'u-normal-flow', text: 'Read child marker.' })
  await done.until(state => state.tickets.some(ticket => ticket.ended?.outcome === 'completed'))
  expect(done.nativePolicies.parent.length).toBeGreaterThanOrEqual(2)
  expect(done.nativePolicies.child.length).toBeGreaterThanOrEqual(2)
  for (const policy of [...done.nativePolicies.parent, ...done.nativePolicies.child]) {
    expect(policy.routerStopCandidate).toBeUndefined()
  }

  const held = pair({ holdWorker: true })
  await held.nodes.parent.chat({ id: 'u-stop-flow', text: 'Hold child for append and stop.' })
  await held.until(() => [...held.waits.keys()].some(key => key.startsWith('worker:')))
  const ticketId = (await held.nodes.parent.state()).tickets[0]!.id
  const beforeAppend = held.nativePolicies.parent.length
  await held.control('append', 'additional detail')
  await held.until(() => held.nativePolicies.parent.length > beforeAppend)
  const appendPolicy = held.nativePolicies.parent.at(-1)!
  expect(appendPolicy.role).toBe('orchestrator')
  expect(appendPolicy.routerStopCandidate).toBeUndefined()

  const beforeStop = held.nativePolicies.parent.length
  await held.control('stop')
  const ended = await held.until(state => state.tickets[0]?.ended?.outcome === 'stopped')
  expect(ended.tickets[0]?.id).toBe(ticketId)
  const stopPolicies = held.nativePolicies.parent.filter(policy => policy.routerStopCandidate === true) as AuditedPolicy[]
  expect(stopPolicies.length).toBeGreaterThanOrEqual(1)
  expect(held.nativePolicies.parent.slice(0, beforeStop).every(policy => policy.routerStopCandidate === undefined)).toBe(true)
  for (const policy of stopPolicies) {
    expect(policy.role).toBe('orchestrator')
    expect(policy.routerRequestSeq).toBeGreaterThanOrEqual(1)
    expect(policy.attribution?.ticketId).toBe(ticketId)
  }
  expect(held.nativePolicies.child.every(policy => policy.routerStopCandidate === undefined)).toBe(true)
}, 15000)

it('surfaces child exhausted result_review failure instead of keeping parent waiting forever', async () => {
  let deferParent = false
  const reviews: { turn: NativeTurn; native: ReturnType<typeof controlledNative> }[] = []
  const h = pair({
    deferReview: () => deferParent,
    onChildReview: (turn, native) => { reviews.push({ turn, native }); return true },
  })

  await h.nodes.parent.gatewayRequest({
    operation: 'submit',
    input: {
      operation: 'new',
      request: { quote: 'Inspect child router exhaustion.', summary: 'Inspect child router exhaustion.' },
    },
    origin: {
      conversationId: 'conv-stalled-review',
      userMessageId: 'u-stalled-review',
      text: 'Inspect child router exhaustion.',
      at: new Date().toISOString(),
      source: 'user',
      userContext: {
        requirements: {
          matterId: 'stalled-review',
          scope: '核对子部门复核',
          requirementsRevision: '1'.repeat(64),
          acceptanceCriteria: '核对文件',
          requiredChecks: ['检查记录'],
          targetMilestone: '方案设计',
        },
      },
    },
  })
  await vi.waitFor(() => expect(reviews).toHaveLength(1), { timeout: 5000 })
  const req = h.transport.find(item => item.operation === 'submit')!
  const queryEnvelope = { sourceInstanceId: 'parent', request: { ...req, operation: 'query' as const, commandId: key(req.delegationId, 'query'), text: undefined } }

  let nextSeq = 10
  const emitTimeout = ({ turn, native }: { turn: NativeTurn; native: ReturnType<typeof controlledNative> }) => {
    const time = Date.now()
    for (const event of [
      { type: 'turn/start' as const, seq: SessionSeq(nextSeq++), time, data: { turn: 1 } },
      { type: 'user/message' as const, seq: SessionSeq(nextSeq++), time, surfaceOp: 'append' as const,
        data: { id: messageId(turn.requestId), role: 'user' as const, source: { kind: 'dsh-superagent' as const, form: 'relay' as const },
          content: [{ type: 'text' as const, text: turn.text }] } },
      { type: 'turn/end' as const, seq: SessionSeq(nextSeq++), time,
        data: { turn: 1, reason: { kind: 'error' as const, error: { code: 'TIMEOUT' as const, message: 'watchdog expired' } } } },
    ]) native.emit({ kind: 'event', sessionId: turn.sessionId, event })
  }

  // First TIMEOUT while still recoverable keeps child delegation status running.
  emitTimeout(reviews[0]!)
  await vi.waitFor(() => expect(reviews).toHaveLength(2), { timeout: 5000 })
  expect((await h.nodes.child.lifecycleDelegation(queryEnvelope)).status).toBe('running')

  // Exhaust second TIMEOUT on scoped Router (retryAt undefined -> reviewRecovering false).
  deferParent = true
  emitTimeout(reviews[1]!)
  await vi.waitFor(async () => {
    const snap = await h.nodes.child.lifecycleDelegation(queryEnvelope)
    expect(snap.status).toBe('failed')
    expect(snap.summary).toContain('子部门任务路由复核失败（TIMEOUT）')
  }, { timeout: 5000 })
}, 15000)
