import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { messageId } from '../src/app/delivery.ts'
import { key } from '../src/core/ids.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProcessRuntime, effectiveWorkerTools, type ProcessRuntime, type ProcessRun, type ProcessHost, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import type { DelegationRequest } from '../src/process-runtime/delegation-contract.ts'
import { TaskMaterialFactSchema, TaskMaterialRequirementSchema, type TaskMaterialProvider } from '../src/process-runtime/task-materials.ts'
import { controlledNative, originalText, processRunOf, routeOriginal } from './fixtures/native-ports.ts'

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
function pair(options: { inspect?: () => Promise<unknown>; worker?: (request: ProcessRun, context: Context) => Promise<void>; parentTools?: ProcessRuntimeConfig['workerTools']; holdPreparation?: boolean; holdWorker?: boolean; holdQuery?: boolean; dropAck?: boolean; materials?: TaskMaterialProvider } = {}) {
  const configs = { parent: configuration('parent'), child: configuration('child') }
  if (options.parentTools) configs.parent.workerTools = options.parentTools
  const calls: { instance: string; request: ProcessRun }[] = [], transport: DelegationRequest[] = [], stops: string[] = []
  const catalogReads: { instance: string; targets: ProcessRuntimeConfig['delegationTargets'] }[] = []
  const nodes = {} as Record<'parent' | 'child', ProcessRuntime>
  const nativeErrors = {} as Record<'parent' | 'child', unknown[]>
  const nativePorts = {} as Record<'parent' | 'child', ReturnType<typeof controlledNative>['native']>
  const waits = new Map<string, () => void>(); let dropped = false, heldQuery = false
  const open = (id: 'parent' | 'child') => {
    const host: ProcessHost = {
      ...(id === 'parent' && options.inspect ? { inspectDelegation: options.inspect } : {}),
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
      if (turn.policy.role === 'worker' && !input.ticket_id && !input.trigger_id && input.read && input.chars) {
        // Source identity can make the input exceed the unchanged 1500-character delivery page.
        // Follow the same official full-input resource that the actual model receives.
        text = await originalText(turn, input.read); input = JSON.parse(text)
      }
      if (turn.policy.role === 'orchestrator' && !['candidate', 'result_review'].includes(input.kind) || turn.policy.role === 'worker' && !input.ticket_id && !input.trigger_id) return
      const request = processRunOf({ ...turn, text }, turn.policy); calls.push({ instance: id, request })
      if (turn.policy.role === 'orchestrator') {
        await routeOriginal(turn, 'Read delegated bounded files', id === 'parent' && !String(input.text).includes('local-only') ? 'child' : undefined)
        return
      }
      if (options.holdWorker && id === 'child') await new Promise<void>(resolve => waits.set(request.sessionKey, resolve))
      if (!stops.includes(request.sessionKey)) {
        const call = (name: string, args: unknown) => turn.tool(name, args) as Promise<any>
        if (options.worker && id === 'child') await options.worker(request, { runtime: nodes[id], call })
        else await call('orchestrator_report', { state: 'ready', summary: `${id}: verified marker evidence` })
      }
    }, { cancel: sessionId => { if (sessionId.startsWith('worker-')) { const sessionKey = `worker:${sessionId.slice('worker-'.length)}`; stops.push(sessionKey); waits.get(sessionKey)?.() } } })
    nativePorts[id] = native.native; nativeErrors[id] = native.errors
    const runtime = createProcessRuntime(configs[id], host, { native: native.native }); nodes[id] = runtime; runtimes.push(runtime); return runtime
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
  return { nodes, calls, transport, stops, waits, configs, open, until, control, nativePorts, catalogReads, nativeErrors }
}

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
        nativeErrors: h.nativeErrors }), { cause: error })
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
    await h.control('stop')
    await h.until(state => state.delegations.outgoing[0]?.finished === true)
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
