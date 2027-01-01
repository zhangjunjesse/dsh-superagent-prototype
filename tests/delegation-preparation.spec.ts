import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { ScopedRouter } from '../src/app/scoped-router.ts'
import { Store } from '../src/app/store.ts'
import { Engine, type Policy } from '../src/core/index.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { delegationSourceInputText, delegationSourceText } from '../src/sources/delegation-context.ts'
import type { DelegationEnvelope } from '../src/process-runtime/delegation-contract.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { TaskMaterialFactSchema, TaskMaterialRequirementSchema } from '../src/process-runtime/task-materials.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRun, type ProcessRunResult, type ProcessRuntime, type ProcessRuntimeOptions } from '../src/process-runtime/runtime.ts'
import { controlledNative, routeOriginal } from './fixtures/native-ports.ts'

const roots: string[] = [], owners: ProcessRuntime[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(owners.splice(0).map(owner => owner.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const envelope: DelegationEnvelope = { sourceInstanceId: 'parent', request: {
  targetInstanceId: 'child', delegationId: 'bound-delegation', parentTicketId: 'original-ticket',
  parentAssignmentId: 'original-assignment', parentDecisionId: 'original-decision', operation: 'submit',
  commandId: 'original-submit', text: 'Read the original bounded file.', tools: ['read', 'write'], path: ['parent'],
} }
const summary = 'Read only the bounded file and report its heading.'
const toolCall = { sessionId: 'native-session', turn: 2, callId: 'save-1' }
function deadline(request: ProcessRun, kind: 'prepared' | 'empty'): ProcessRunResult {
  const { sessionKey, requestId } = request, { sessionId, turn, callId } = toolCall
  const turnBinding = { sessionKey, requestId, sessionId, turn }
  return { status: 'failed', text: '', error: 'DSH request deadline exceeded', preparationDeadline: kind === 'empty'
    ? { kind, ...turnBinding } : { kind, ...turnBinding, callId, summary } }
}
function save(owner: ProcessRuntime, request: ProcessRun, text = summary, call = toolCall) {
  return owner.tool({ ...request, name: 'delegation_prepare', args: { summary: text }, preparationCall: call })
}
const wait = (check: () => unknown) => vi.waitFor(check, { timeout: 3500, interval: 25 })
function fixture(run: (request: ProcessRun, owner: ProcessRuntime) => Promise<ProcessRunResult>, ports: Pick<ProcessHost, 'preparationReceipt'> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'delegation-preparation-')); roots.push(directory)
  const workspace = join(directory, 'workspace'); mkdirSync(workspace)
  const requests: ProcessRun[] = [], scopes: string[][] = [], cancelled: Parameters<ProcessHost['cancel']>[0][] = []
  const open = (options: Omit<ProcessRuntimeOptions, 'native'> = {}, allowedParents = ['parent']) => {
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      if (turn.policy.role === 'orchestrator') await routeOriginal(turn, 'Read bounded file')
      else {
        scopes.push(turn.policy.allowedTools)
        await turn.tool('orchestrator_report', { state: 'blocked', summary: 'Waiting for the bounded file.' })
      }
    })
    const owner: ProcessRuntime = createProcessRuntime({ instanceId: 'child', organizationName: 'Child', brainName: 'Child',
      stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
      allowedParents, workerTools: ['read', 'write'] }, {
      ...ports, run: async request => { requests.push(request); return run(request, owner) },
      cancel: async input => { cancelled.push(input); return { cancelled: true } },
    }, { ...options, native: native.native })
    owners.push(owner)
    return owner
  }
  return { owner: open(), open, requests, scopes, cancelled, directory }
}
function database<T>(directory: string, read: (db: DatabaseSync) => T, readOnly = true): T {
  const db = new DatabaseSync(join(directory, 'state', 'orchestrator.sqlite'), { readOnly })
  try { return read(db) } finally { db.close() }
}
const inboundKey = 'process-delegation:in:' + envelope.request.delegationId
function waitingForRetry(directory: string) {
  return wait(() => expect(database(directory, db => db.prepare("SELECT json_extract(value,'$.preparation.retryAt') AS due FROM kv WHERE key=?").get(inboundKey)?.due)).toEqual(expect.any(Number)))
}
function timeOffset() {
  const clock = Date.now.bind(Date)
  let offset = 0
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + offset)
  return (ms: number) => { offset += ms }
}

it('admits one original child ticket after a proven prepared deadline, duplicate submit and owner restart', async () => {
  const h = fixture(async (request, owner) => {
    expect(await save(owner, request)).toEqual({ prepared: true })
    return deadline(request, 'prepared')
  })
  await Promise.all([h.owner.delegation(envelope), h.owner.delegation(envelope)])
  await wait(async () => expect((await h.owner.state()).tickets).toHaveLength(1))
  const snapshot = await h.owner.delegation(envelope)
  expect(snapshot.ticketId).toBeTruthy()
  expect(snapshot.receipts[envelope.request.commandId]).toBe('applied')
  // recordRouterDecision can persist a bare dispatch. Only the original Engine decision can back it.
  const store = h.owner['store'], ticket = store.tickets.get(snapshot.ticketId!)!
  const router = new ScopedRouter(store, 'child')
  const dispatch = router.decisionLedger.dispatch(envelope.request.delegationId, ticket.decisionId)
  expect(dispatch).toMatchObject({ outcome: 'accepted', ticketId: ticket.id })
  for (const field of ['routerRequestSeq', 'assignmentId', 'stage', 'targets']) expect(dispatch).not.toHaveProperty(field)
  expect(router.designApproval(ticket)).toBeUndefined()
  expect(() => router.requireDesignApproval(ticket)).not.toThrow()
  const decision = store.decisions.get(ticket.decisionId)!
  try {
    store.decisions.save({ ...decision, ticketId: 'other' })
    expect(() => router.requireDesignApproval(ticket)).toThrow(/原始派工/)
  } finally { store.decisions.save(decision) }
  await h.owner.close()
  const reopened = h.open()
  expect((await reopened.delegation(envelope)).ticketId).toBe(snapshot.ticketId)
  expect((await reopened.state()).tickets).toHaveLength(1)
  expect(h.requests).toHaveLength(1)
})

it('rejects mismatched tool evidence, stale successes, generic timeouts and cancellation even when a summary exists', async () => {
  const fields = ['sessionKey', 'requestId', 'sessionId', 'turn', 'callId', 'summary', 'no-call-id', 'no-save',
    'empty-after-save', 'earlier-save', 'ordinary-timeout', 'cancelled', 'unsettled IPC'] as const
  const h = fixture(async (request, owner) => {
    const scenario = request.text
    if (scenario === 'unsettled IPC') throw new Error('Pending Session RPC result is unknown')
    if (scenario === 'no-call-id') await owner.tool({ ...request, name: 'delegation_prepare', args: { summary } })
    else if (scenario !== 'no-save') await save(owner, request)
    if (scenario === 'earlier-save') await save(owner, request, summary, { ...toolCall, callId: 'save-2' })
    const result = deadline(request, scenario === 'empty-after-save' ? 'empty' : 'prepared')
    if (scenario === 'ordinary-timeout') return { status: 'failed', text: '', error: result.error }
    if (scenario === 'cancelled') return { ...result, status: 'cancelled' }
    if (fields.slice(0, 6).some(field => field === scenario))
      Object.assign(result.preparationDeadline!, { [scenario]: scenario === 'turn' ? 3 : 'a different value' })
    return result
  })
  for (const scenario of fields) await h.owner.delegation({ sourceInstanceId: 'parent',
    request: { ...envelope.request, delegationId: scenario, commandId: 'submit-' + scenario, text: scenario } })
  await wait(async () => expect((await h.owner.state()).delegations.incoming.filter(row => row.status === 'failed')).toHaveLength(fields.length))
  expect((await h.owner.state()).tickets).toHaveLength(0)
  expect(h.requests).toHaveLength(fields.length)
})

it('resumes a durably scheduled empty preparation in a fresh session on the same command', async () => {
  const advance = timeOffset()
  let calls = 0
  const h = fixture(async (request, owner) => {
    if (++calls === 1) return deadline(request, 'empty')
    await save(owner, request); return deadline(request, 'prepared')
  })
  await h.owner.delegation(envelope); await waitingForRetry(h.directory)
  await h.owner.close()
  const reopened = h.open()
  const pending = await reopened.delegation(envelope)
  expect(pending).toMatchObject({ status: 'pending', receipts: { 'original-submit': 'pending' } })
  expect(h.requests).toHaveLength(1)
  advance(1100)
  await wait(async () => expect((await reopened.state()).tickets).toHaveLength(1))
  expect((await reopened.delegation(envelope)).receipts).toEqual({ 'original-submit': 'applied' })
  expect(h.requests).toHaveLength(2)
  expect(h.requests[1]!.sessionKey).not.toBe(h.requests[0]!.sessionKey)
  expect(h.requests[1]!.requestId).not.toBe(h.requests[0]!.requestId)
  expect(h.requests.map(request => request.text)).toEqual([envelope.request.text, envelope.request.text])
})

it.each(['attempts', 'remaining window'] as const)('exhausts %s across owner restarts without starting another model turn', async limit => {
  const advance = timeOffset()
  const h = fixture(async request => deadline(request, 'empty'))
  await h.owner.delegation(envelope); await waitingForRetry(h.directory)
  await h.owner.close(); const reopened = h.open()
  if (limit === 'attempts') {
    advance(1100); await wait(() => expect(h.requests).toHaveLength(2)); await waitingForRetry(h.directory)
    advance(2100)
  } else advance(201_000)
  await wait(async () => expect((await reopened.delegation(envelope)).status).toBe('failed'))
  await reopened.close(); advance(301_000)
  const ended = h.open()
  expect((await ended.delegation(envelope)).status).toBe('failed')
  expect((await ended.state()).tickets).toHaveLength(0)
  expect(h.requests).toHaveLength(limit === 'attempts' ? 3 : 1)
  expect(new Set(h.requests.map(request => request.sessionKey)).size).toBe(h.requests.length)
})

it.each(['parent', 'maintenance'] as const)('delivers a %s stop to the exact retried session and fences its late prepared result', async source => {
  const advance = timeOffset(), release = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>()
  let calls = 0
  const h = fixture(async (request, owner) => {
    if (++calls === 1) return deadline(request, 'empty')
    await save(owner, request); saved.resolve(); await release.promise
    return deadline(request, 'prepared')
  })
  try {
    await h.owner.delegation(envelope); await waitingForRetry(h.directory); advance(1100); await saved.promise
    await expect(save(h.owner, h.requests[0]!)).rejects.toThrow('active session invocation')
    let stopping: Promise<unknown>
    if (source === 'parent') stopping = h.owner.lifecycleDelegation({ ...envelope,
      request: { ...envelope.request, operation: 'stop', commandId: 'stop-original', text: 'Stop the original assignment.' } })
    else {
      await h.owner.capabilitiesHold({ held: true, operationId: 'confirmed' })
      const frozen = await h.owner.capabilitiesFreeze({ operationId: 'confirmed' })
      stopping = h.owner.capabilitiesStop({ operationId: 'confirmed', fingerprint: frozen.fingerprint })
    }
    const { sessionKey, requestId } = h.requests[1]!
    await wait(() => expect(h.cancelled).toContainEqual({ sessionKey, requestId }))
    release.resolve(); await stopping
    await wait(async () => expect((await h.owner.delegation(envelope)).status).toBe('stopped'))
    expect((await h.owner.state()).tickets).toHaveLength(0)
    expect(h.requests).toHaveLength(2)
  } finally { release.resolve() }
})

it.each([{ remaining: [] }, { remaining: ['read'] }])('rechecks the permanently narrowed grant $remaining after frozen preparation and owner restart', async ({ remaining }) => {
  const saved = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const h = fixture(async (request, owner) => {
    await save(owner, request); saved.resolve(); await release.promise
    return deadline(request, 'prepared')
  })
  try {
    await h.owner.delegation(envelope); await saved.promise
    await h.owner.capabilitiesHold({ held: true, operationId: 'narrow' })
    await h.owner.capabilitiesFreeze({ operationId: 'narrow' }); release.resolve()
    await wait(async () => expect((await h.owner.state()).active).toHaveLength(0))
    expect((await h.owner.state()).tickets).toHaveLength(0)
    await h.owner.close()
    const management = h.open({ managementOnly: true })
    for (const tools of [remaining, ['read', 'write']]) {
      await management.capabilitiesConfigure({ operationId: 'narrow', workerTools: ['read', 'write'], workerSkills: [],
        delegationTargets: [], delegationLimits: [{ sourceInstanceId: 'parent', tools }] })
    }
    await management.capabilitiesHold({ held: false, operationId: 'narrow' }); await management.close()
    const resumed = h.open()
    if (remaining.length) {
      await wait(() => expect(h.scopes).toHaveLength(1))
      expect(h.scopes[0]).toContain('read'); expect(h.scopes[0]).not.toContain('write')
      expect((await resumed.state()).tickets).toHaveLength(1)
    } else {
      await wait(async () => expect((await resumed.delegation(envelope)).status).toBe('failed'))
      expect((await resumed.state()).tickets).toHaveLength(0)
    }
    expect(h.requests).toHaveLength(1)
  } finally { release.resolve() }
})

it.each(['stop', 'revoke'] as const)('refuses a late Router decision after %s on the actual queued preparation trigger', async fence => {
  const directory = mkdtempSync(join(tmpdir(), 'delegation-preparation-')); roots.push(directory)
  const store = new Store(join(directory, 'core.sqlite'))
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60000, gate: () => ({ admissible: false, reason: 'not_human' }),
    revalidate: () => true, admitsInferred: () => false }
  const worker = vi.fn()
  let ingress: InboundDelegations
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: worker, deliver: vi.fn(), stop: vi.fn() },
    delegation: { authorize: trigger => ingress.authorize(trigger), revalidate: mandate => ingress.revalidate(mandate) } })
  ingress = new InboundDelegations({ instanceId: 'child', workerTools: ['read', 'write'], allowedParents: ['parent'] }, store, engine, {
    prepare: async (id, text, invocation) => {
      ingress.prepare(id, summary, invocation, toolCall)
      return deadline({ ...invocation, text, role: 'jarvis', systemPrompt: '' }, 'prepared')
    }, cancel: async () => ({ cancelled: true }),
  })
  try {
    await ingress.receive(envelope); ingress.tick(); await ingress.idle(envelope.request.delegationId)
    const trigger = store.triggers.byCommand('delegation', envelope.request.commandId)!
    engine.evaluateDue()
    const candidate = engine.candidate(trigger.id)!
    expect(candidate.triggers.map(item => item.id)).toEqual([trigger.id])
    if (fence === 'stop') await ingress.receiveLifecycle({ ...envelope, request: { ...envelope.request,
      operation: 'stop', commandId: 'stop-original', text: 'Stop this assignment before a worker starts.' } })
    else ingress.configureCapabilityLimits([{ sourceInstanceId: 'parent', tools: [] }], ['read', 'write'])
    const accept = () => engine.decide(trigger.id, { evalId: candidate.evalId, kind: 'accept',
      title: 'Read', scope: 'Read the file', reason: 'Received the original candidate.' })
    if (fence === 'stop') expect(accept()).toMatchObject({ kind: 'ignore' })
    else expect(accept).toThrow()
    expect(engine.commandReceipt(trigger.id)?.consumption?.outcome).toBe(fence === 'stop' ? 'ignored' : 'denied')
    expect(store.tickets.list()).toHaveLength(0); expect(worker).not.toHaveBeenCalled()
  } finally { await ingress.close(); store.close() }
})

it.each(['settled request', 'host-only receipt', 'stop during recovery', 'repeat disconnect', 'close during recovery', 'unknown request',
  'only legacy summary', 'changed summary', 'changed command', 'removed parent', 'previously failed'] as const)(
  'recovers the exact durable checkpoint with %s', async mode => {
    const saved = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const inspecting = Promise.withResolvers<void>(), finishRead = Promise.withResolvers<void>()
    const advance = mode === 'unknown request' ? timeOffset() : undefined
    let requestsChecked = 0
    const h = fixture(async (request, owner) => {
      await save(owner, request); saved.resolve(); await release.promise
      return deadline(request, 'prepared')
    }, { preparationReceipt: async input => {
      requestsChecked++
      const request = h.requests[0]!
      expect(input).toEqual({ sessionKey: request.sessionKey, requestId: request.requestId,
        requestHash: fingerprint([request.role, request.text, request.systemPrompt]) })
      if (requestsChecked === 1 && ['stop during recovery', 'repeat disconnect', 'close during recovery'].includes(mode)) {
        inspecting.resolve(); await finishRead.promise
      }
      if (advance) { advance(301_000); return null }
      return deadline(request, 'prepared').preparationDeadline!
    },
    })
    try {
      await h.owner.delegation(envelope); await saved.promise
      await h.owner.capabilitiesHold({ held: true, operationId: 'checkpoint' })
      await h.owner.capabilitiesFreeze({ operationId: 'checkpoint' })
      // These are the real durable records between the tool response and return of the model turn.
      const checkpoint = database(h.directory, db => ({
        incoming: String(db.prepare('SELECT value FROM kv WHERE key=?').get(inboundKey)!.value),
        request: db.prepare("SELECT key,value FROM kv WHERE key LIKE 'process-runtime:request:%'").get()!,
      }))
      release.resolve(); await wait(async () => expect((await h.owner.state()).active).toHaveLength(0))
      await h.owner.close()
      database(h.directory, db => {
        const update = db.prepare('UPDATE kv SET value=? WHERE key=?')
        if (['unknown request', 'host-only receipt', 'stop during recovery', 'repeat disconnect', 'close during recovery'].includes(mode))
          update.run(checkpoint.request.value!, checkpoint.request.key!)
        // Restore the incoming record just before its business completion write, or its identified historical variant.
        const row = JSON.parse(checkpoint.incoming)
        if (mode === 'only legacy summary') delete row.preparation
        if (mode === 'changed summary') row.summary = 'A different persisted summary'
        if (mode === 'changed command') row.commands[envelope.request.commandId].request.parentDecisionId = 'different-decision'
        if (mode === 'previously failed') row.phase = 'failed'
        update.run(JSON.stringify(row), inboundKey)
      }, false)
      const resumed = h.open({}, mode === 'removed parent' ? ['another-parent'] : ['parent'])
      await resumed.capabilitiesHold({ held: false, operationId: 'checkpoint' })
      if (mode === 'repeat disconnect' || mode === 'close during recovery') {
        await inspecting.promise
        const finished = mode === 'repeat disconnect' ? resumed.hostDisconnected() : resumed.close()
        finishRead.resolve(); await finished
        const finalOwner = h.open()
        if (mode === 'repeat disconnect') {
          await wait(async () => expect((await finalOwner.state()).tickets).toHaveLength(1))
          expect((await finalOwner.delegation(envelope)).receipts).toEqual({ 'original-submit': 'applied' })
        } else {
          expect((await finalOwner.delegation(envelope)).status).toBe('failed')
          expect((await finalOwner.state()).tickets).toHaveLength(0)
        }
      } else if (mode === 'stop during recovery') {
        await inspecting.promise
        const stopped = resumed.lifecycleDelegation({ ...envelope, request: { ...envelope.request,
          operation: 'stop', commandId: 'stop-before-receipt', text: 'Stop before receipt lookup completes.' } })
        await wait(() => expect(h.cancelled).toHaveLength(1))
        finishRead.resolve()
        expect(await stopped).toMatchObject({ status: 'stopped', executionStopped: true })
        expect((await resumed.state()).tickets).toHaveLength(0)
      } else if (mode === 'settled request' || mode === 'host-only receipt') {
        await wait(async () => expect((await resumed.state()).tickets).toHaveLength(1))
        expect((await resumed.delegation(envelope)).receipts).toEqual({ 'original-submit': 'applied' })
      } else {
        await wait(async () => expect((await resumed.state()).delegations.incoming[0]?.status).toBe('failed'))
        expect((await resumed.state()).tickets).toHaveLength(0)
      }
      expect(h.requests).toHaveLength(1)
      const reads = ['unknown request', 'host-only receipt', 'stop during recovery', 'close during recovery'].includes(mode) ? 1 : 0
      expect(requestsChecked).toBe(mode === 'repeat disconnect' ? 2 : reads)
    } finally { release.resolve(); finishRead.resolve() }
  })

it.each(['prepared', 'empty', 'absent', 'mismatched', 'unreachable', 'stopped', 'ordinary failure'] as const)(
  'reads only a settled original host receipt after a lost response (%s)', async mode => {
    const inspecting = Promise.withResolvers<void>(), finishRead = Promise.withResolvers<void>(), advance = timeOffset()
    let reads = 0, calls = 0
    const h = fixture(async (request, owner) => {
      if (++calls > 1) { await save(owner, request); return { status: 'complete', text: 'Saved during the next authorized preparation.' } }
      if (mode !== 'empty') await save(owner, request)
      if (mode === 'ordinary failure') return { status: 'failed', text: '', error: 'The host confirmed a provider failure' }
      throw new Error('Session response IPC disconnected')
    }, { preparationReceipt: async input => {
      reads++; inspecting.resolve()
      if (mode === 'stopped') await finishRead.promise
      if (mode === 'unreachable') throw new Error('Receipt IPC disconnected')
      const request = h.requests[0]!
      expect(input).toEqual({ sessionKey: request.sessionKey, requestId: request.requestId,
        requestHash: fingerprint([request.role, request.text, request.systemPrompt]) })
      if (mode === 'absent') return null
      const proof = deadline(request, mode === 'empty' ? 'empty' : 'prepared').preparationDeadline!
      return mode === 'mismatched' ? { ...proof, requestId: 'different-request' } : proof
    } })
    try {
      await h.owner.delegation(envelope)
      if (mode === 'stopped') {
        await inspecting.promise
        await expect(save(h.owner, h.requests[0]!)).rejects.toThrow('active session invocation')
        const stopping = h.owner.lifecycleDelegation({ ...envelope, request: { ...envelope.request, operation: 'stop',
          commandId: 'stop-during-lookup', text: 'Stop the original task before the receipt returns.' } })
        await wait(() => expect(h.cancelled).toHaveLength(1))
        finishRead.resolve(); expect(await stopping).toMatchObject({ status: 'stopped', executionStopped: true })
      } else if (mode === 'prepared' || mode === 'empty') {
        if (mode === 'empty') { await waitingForRetry(h.directory); advance(1100) }
        await wait(async () => expect((await h.owner.state()).tickets).toHaveLength(1))
        expect((await h.owner.delegation(envelope)).receipts).toEqual({ 'original-submit': 'applied' })
      } else {
        await wait(async () => expect((await h.owner.delegation(envelope)).status).toBe('failed'))
      }
      expect((await h.owner.state()).tickets).toHaveLength(mode === 'prepared' || mode === 'empty' ? 1 : 0)
      expect(calls).toBe(mode === 'empty' ? 2 : 1); expect(reads).toBe(mode === 'ordinary failure' ? 0 : 1)
    } finally { finishRead.resolve() }
  })

it.each(['host disconnected', 'administrative close', 'parent stopped', 'lifecycle draining'] as const)(
  'handles an unacknowledged saved tool on %s without treating an intentional stop as a lost response', async mode => {
    const toolSaved = Promise.withResolvers<void>(), lostReply = Promise.withResolvers<void>()
    let reads = 0
    const h = fixture(async (request, owner) => {
      await save(owner, request); toolSaved.resolve(); await lostReply.promise
      throw new Error('Original host response disconnected')
    }, { preparationReceipt: async () => {
      reads++
      return deadline(h.requests[0]!, 'prepared').preparationDeadline!
    } })
    try {
      await h.owner.delegation(envelope); await toolSaved.promise
      if (mode === 'parent stopped') await h.owner.delegation({ ...envelope, request: { ...envelope.request,
        operation: 'stop', commandId: 'parent-stopped', text: 'Stop this exact task.' } })
      if (mode === 'lifecycle draining') await h.owner.drainDelegations()
      const closing = mode === 'administrative close' ? h.owner.close() : h.owner.hostDisconnected()
      lostReply.resolve(); await closing
      expect(reads).toBe(0)
      const restarted = h.open()
      if (mode === 'host disconnected') {
        await wait(async () => expect((await restarted.state()).tickets).toHaveLength(1))
        expect((await restarted.delegation(envelope)).receipts).toEqual({ 'original-submit': 'applied' })
      } else {
        await wait(async () => expect((await restarted.delegation(envelope)).status).toBe(mode === 'parent stopped' ? 'stopped' : 'failed'))
        expect((await restarted.state()).tickets).toHaveLength(0)
      }
      expect(reads).toBe(mode === 'host disconnected' ? 1 : 0); expect(h.requests).toHaveLength(1)
    } finally { lostReply.resolve() }
  })

it.each(['prepared', 'empty', 'parent stopped', 'host disconnected', 'expired across restart', 'settled while offline',
  '3611 checkpoint', 'parent removed', 'unknown', 'mismatched receipt'] as const)(
  'reconciles a late preparation receipt on the same command (%s)', async mode => {
    const advance = timeOffset(), firstRead = Promise.withResolvers<void>()
    let state: 'pending' | 'settled' = 'pending', reads = 0, calls = 0
    const h = fixture(async (request, owner) => {
      if (++calls > 1) { await save(owner, request); return { status: 'complete', text: 'Saved for the authorized empty retry.' } }
      if (mode !== 'empty') await save(owner, request)
      throw Object.assign(new Error('IPC session.run timed out; outcome must be checked before retry'), { code: 'PROCESS_RPC_FAILED' })
    }, { preparationReceipt: async input => {
      reads++
      const request = h.requests[0]!
      expect(input).toEqual({ sessionKey: request.sessionKey, requestId: request.requestId, requestHash: fingerprint([request.role, request.text, request.systemPrompt]) })
      firstRead.resolve()
      const proof = deadline(request, mode === 'empty' ? 'empty' : 'prepared').preparationDeadline!
      if (mode === 'mismatched receipt') return { ...proof, requestId: 'some-other-request' }
      if (state === 'pending' || mode === 'unknown') return null // 3611 returns null until its exact request settles.
      return proof
    } })
    await h.owner.delegation(envelope); await firstRead.promise
    let owner = h.owner
    if (mode === 'host disconnected' || mode === 'expired across restart' || mode === 'settled while offline' ||
      mode === '3611 checkpoint' || mode === 'parent removed') {
      await owner.hostDisconnected()
      if (mode === 'expired across restart' || mode === 'settled while offline') advance(301_000)
      if (mode === '3611 checkpoint') database(h.directory, db => {
        db.prepare("UPDATE kv SET value=json_remove(value,'$.receiptDeadlineAt') WHERE key LIKE 'process-runtime:request:%'").run()
      }, false)
      if (mode !== 'expired across restart' && mode !== '3611 checkpoint') state = 'settled'
      owner = h.open({}, mode === 'parent removed' ? [] : ['parent'])
      if (mode === '3611 checkpoint') { await wait(() => expect(reads).toBeGreaterThan(1)); state = 'settled' }
    } else if (mode === 'parent stopped') {
      expect(await owner.lifecycleDelegation({ ...envelope, request: { ...envelope.request,
        commandId: 'stop-late-receipt', operation: 'stop', text: 'Stop the original delegated task.' } })).toMatchObject({ status: 'stopped' })
      state = 'settled'
    } else if (mode === 'unknown') advance(301_000)
    else state = 'settled'
    if (mode === 'empty') { await waitingForRetry(h.directory); advance(1100) }
    const success = mode === 'prepared' || mode === 'empty' || mode === 'host disconnected' || mode === 'settled while offline' || mode === '3611 checkpoint'
    if (success) {
      await wait(async () => expect((await owner.state()).tickets).toHaveLength(1))
      const ticket = (await owner.delegation(envelope)).ticketId
      expect(ticket).toBeTruthy(); expect((await owner.delegation(envelope)).ticketId).toBe(ticket)
    } else {
      await wait(async () => expect((await owner.state()).delegations.incoming[0]?.status).toBe(mode === 'parent stopped' ? 'stopped' : 'failed'))
      expect((await owner.state()).tickets).toHaveLength(0)
    }
    expect(calls).toBe(mode === 'empty' ? 2 : 1)
    expect(new Set(h.requests.map(r => r.requestId)).size).toBe(calls)
    if (mode === 'mismatched receipt' || mode === 'parent stopped' || mode === 'parent removed') expect(reads).toBe(1)
  })

function handoff(id: string): DelegationEnvelope {
  const suffix = fingerprint(id).slice(0, 16)
  return { ...envelope, request: { ...envelope.request, delegationId: id, commandId: 'submit-' + suffix,
    parentAssignmentId: 'assignment-' + suffix, text: 'Prepare the next step ' + suffix,
    taskContext: { scope: 'Inspect the bounded file.', strength: 'explicit', assignment: 'Instruction for ' + suffix,
      source: { triggerId: 'request-a', kind: 'jarvis', actor: { source: 'jarvis', id: 'owner' }, human: true,
        at: new Date(0).toISOString(), text: 'Read the heading of the selected file.' } } } }
}
async function stopAfterAdmission(owner: ProcessRuntime, task: DelegationEnvelope, retry = false) {
  await owner.delegation(task)
  await wait(async () => expect((await owner.delegation(task)).ticketId).toBeTruthy())
  const result = await owner.lifecycleDelegation({ ...task, request: { ...task.request, commandId: 'stop-' + task.request.commandId,
    operation: 'stop', text: retry ? 'Stop this producer for an explicit retry.' : 'The parent confirmed this result and will start the next step.' } })
  expect(result).toMatchObject({ status: 'stopped' })
  return result.ticketId
}
async function saveNormally(request: ProcessRun, owner: ProcessRuntime): Promise<ProcessRunResult> {
  await save(owner, request)
  return { status: 'complete', text: 'Prepared.' }
}

it('withholds inline text for a mismatched material target and rejects admission after the original preparation', async () => {
  const task = handoff('material-target'), context = task.request.taskContext!
  const requirement = TaskMaterialRequirementSchema.parse({ id: 'checks', kind: 'ci', resource: 'github/checks',
    operation: 'verify', repository: 'example/sample', headSha: '2'.repeat(40), ciRun: 'run-1', description: 'Verify checks' })
  context.materialRequirements = [requirement]
  context.materialFacts = [TaskMaterialFactSchema.parse({ requirementId: requirement.id, targetInstanceId: 'other-child',
    state: 'verified', resource: requirement.resource, repository: requirement.repository, headSha: requirement.headSha,
    ciRun: requirement.ciRun, source: 'ci', principal: 'ci:fixture', observedAt: new Date().toISOString() })]
  const h = fixture(saveNormally)
  await h.owner.delegation(task)
  await wait(async () => expect(await h.owner.delegation(task)).toMatchObject({
    status: 'failed', summary: expect.stringContaining('bound to target other-child') }))
  expect(h.requests).toHaveLength(1)
  const card = JSON.parse(h.requests[0]!.text)
  expect(card.inlineContextComplete).toBe(false)
  expect(card.source).not.toHaveProperty('text')
  expect(card.assignment).not.toHaveProperty('text')
  expect((await h.owner.state()).tickets).toHaveLength(0)
})

it('delivers the complete authorized card before the first save and keeps recovery bound to the live invocation', async () => {
  const task = handoff('inline'), r = task.request, context = r.taskContext!
  context.sourceInputs = [{ instanceId: 'parent', ticketId: r.parentTicketId, decisionId: r.parentDecisionId,
    inputId: 'reply', commandId: 'append', operation: 'append',
    source: { ...context.source, human: true, triggerId: 'reply', text: 'Keep both lines.\nInclude the date.' } }]
  r.path = ['root', 'parent']
  r.lineage = [{ delegationId: 'ancestor', parentInstanceId: 'root', parentTicketId: 'ticket', parentAssignmentId: 'assignment',
    parentDecisionId: 'decision', childInstanceId: 'parent', childTicketId: r.parentTicketId, childAssignmentId: r.parentAssignmentId,
    childDecisionId: r.parentDecisionId, tools: r.tools, strength: 'explicit', scope: 'Read one file', assignment: 'Do not edit.' }]
  const h = fixture(saveNormally)
  await h.owner.delegation(task)
  await wait(async () => expect((await h.owner.delegation(task)).ticketId).toBeTruthy())
  expect(h.requests).toHaveLength(1)
  const launch = h.requests[0]!
  expect(launch.systemPrompt).toContain('inlineContextComplete')
  const { inlineBinding, ...card } = JSON.parse(launch.text)
  expect(inlineBinding).toBe(fingerprint([launch.sessionKey, launch.requestId, card]))
  expect(card).toMatchObject({ inlineCardComplete: true, inlineContextComplete: true,
    source: { text: delegationSourceText(context.source) }, assignment: { text: context.assignment },
    source_inputs: [{ text: delegationSourceInputText(context.sourceInputs[0]!) }],
    ancestor_constraints: [{ assignment: { text: 'Do not edit.' } }] })
  await expect(h.owner.tool({ ...launch, name: 'delegation_context_read', args: { section: 'card' } })).rejects.toThrow()
})

it('keeps one authorized preparation Session across serial handoffs and restart, with separate commands, reads, requests and child tickets', async () => {
  const tasks = ['first', 'second', 'third'].map(handoff), reads: string[] = []
  const h = fixture(async (request, owner) => {
    const page = await owner.tool({ ...request, name: 'delegation_context_read', args: { section: 'assignment' } })
    reads.push(JSON.stringify(page))
    if (request.requestId.startsWith('prepare-next:')) await expect(save(owner, h.requests[0]!)).rejects.toThrow()
    return saveNormally(request, owner)
  })
  const firstId = await stopAfterAdmission(h.owner, tasks[0]!)
  await h.owner.close()
  const restored = h.open()
  const secondId = await stopAfterAdmission(restored, tasks[1]!)
  expect((await restored.delegation(tasks[1]!)).ticketId).toBe(secondId)
  const thirdId = await stopAfterAdmission(restored, tasks[2]!)
  expect(new Set([firstId, secondId, thirdId]).size).toBe(3)
  expect(h.requests.map(r => r.sessionKey)).toEqual(Array(3).fill('delegation:first'))
  expect(h.requests.map(r => r.requestId)).toEqual(['prepare:first', ...['second', 'third'].map(id =>
    'prepare-next:' + fingerprint('delegation:first') + ':' + id)])
  for (const [i, task] of tasks.entries()) expect(reads[i]).toContain(task.request.taskContext!.assignment)
  // Two real tickets share the preparation Session. Neither the command nor its receipt may redirect a query.
  const task = tasks[1]!, store = restored['store']
  const second = store.tickets.get(secondId!)!, third = store.tickets.get(thirdId!)!
  const query = () => restored.delegation({ ...task, request: { ...task.request, operation: 'query', text: undefined } })
  const expected = await query()
  expect(expected.ticketId).toBe(secondId)
  const name = 'process-delegation:in:' + task.request.delegationId
  const row = database(h.directory, db => JSON.parse(String(db.prepare('SELECT value FROM kv WHERE key=?').get(name)!.value)))
  const saveRow = (value: typeof row) => database(h.directory, db =>
    db.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify(value), name), false)
  const changed = structuredClone(row)
  changed.commands[task.request.commandId].trigger.id = third.origin.triggerId
  try {
    saveRow(changed)
    await expect(query()).rejects.toThrow(/原始请求/)
  } finally { saveRow(row) }
  const triggerId = second.origin.triggerId, original = store.triggers.disposition(triggerId)!
  try {
    for (const change of [{ ticketId: third.id }, { decisionId: third.decisionId }]) {
      store.triggers.saveDisposition(triggerId, { ...original, consumption: { ...original.consumption!, ...change } })
      await expect(query()).rejects.toThrow(/原始请求/)
    }
  } finally { store.triggers.saveDisposition(triggerId, original) }
  expect(await query()).toEqual(expected)
}, 30_000)

it.each(['ticket', 'parent', 'decision', 'scope', 'strength', 'same assignment', 'source', 'tools', 'input', 'ancestor', 'long id', 'changed binding', 'partial grant', 'explicit retry', 'deadline'] as const)(
  'isolates preparation when continuity cannot be proven (%s)', async change => {
    const before = handoff('before'), after = handoff(change === 'long id' ? 'x'.repeat(160) : 'after')
    const request = after.request, context = request.taskContext!
    if (change === 'ticket') request.parentTicketId = 'unrelated-ticket'
    if (change === 'parent') { after.sourceInstanceId = 'other'; request.path = ['other'] }
    if (change === 'decision') request.parentDecisionId = 'changed-decision'
    if (change === 'scope') context.scope = 'New scope'
    if (change === 'strength') context.strength = 'inferred'
    if (change === 'same assignment') request.parentAssignmentId = before.request.parentAssignmentId
    if (change === 'source') context.source.actor.id = 'different-owner'
    if (change === 'tools') request.tools = ['read']
    if (change === 'input') context.sourceInputs = [{ instanceId: 'parent', ticketId: request.parentTicketId,
      decisionId: request.parentDecisionId, inputId: 'added', commandId: 'append', operation: 'append',
      source: { ...context.source, triggerId: 'new-trigger', text: 'New instructions', human: true } }]
    if (change === 'ancestor') for (const { request: r } of [before, after]) {
      r.path = ['root', 'parent']
      r.lineage = [{ delegationId: 'ancestor', parentInstanceId: 'root', parentTicketId: 'root-ticket', parentAssignmentId: 'root-assignment',
        parentDecisionId: 'root-decision', childInstanceId: 'parent', childTicketId: r.parentTicketId, childAssignmentId: r.parentAssignmentId,
        childDecisionId: r.parentDecisionId, tools: r.tools, strength: 'explicit', scope: 'Read one file', assignment: 'Required by ' + r.delegationId }]
    }
    const h = fixture(async (input, owner) => {
      if (change === 'deadline' && input.requestId === 'prepare:before') { await save(owner, input); return deadline(input, 'prepared') }
      return saveNormally(input, owner)
    })
    await stopAfterAdmission(h.owner, before, change === 'explicit retry')
    if (change === 'changed binding' || change === 'partial grant') database(h.directory, db => {
      if (change === 'changed binding') db.prepare("UPDATE kv SET value=json_set(value,'$.preparation.bindingHash','bad') WHERE key='process-delegation:in:before'").run()
      else db.prepare("INSERT OR REPLACE INTO kv(key,value) VALUES('process-delegation:granted-tools:before',?)").run(JSON.stringify(['read']))
    }, false)
    let owner = h.owner
    if (change === 'parent') { await owner.close(); owner = h.open({}, ['parent', 'other']) }
    await stopAfterAdmission(owner, after)
    expect(h.requests.map(r => r.sessionKey)).toEqual(['delegation:before', 'delegation:' + request.delegationId])
    expect(h.requests[1]!.requestId.length).toBeLessThanOrEqual(200)
  }, 20_000)

it('never joins a busy Session or the failed preparation with the next handoff', async () => {
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
  const h = fixture(async (request, owner) => {
    if (request.requestId.endsWith(':busy')) { entered.resolve(); await release.promise }
    if (request.requestId.endsWith(':failed')) return { status: 'failed', text: '', error: 'Unknown native result' }
    return saveNormally(request, owner)
  })
  await stopAfterAdmission(h.owner, handoff('one'))
  await h.owner.delegation(handoff('busy'))
  try {
    await entered.promise
    await stopAfterAdmission(h.owner, handoff('parallel'))
  } finally { release.resolve() }
  await stopAfterAdmission(h.owner, handoff('busy'))
  await h.owner.delegation(handoff('failed'))
  await wait(async () => expect((await h.owner.delegation(handoff('failed'))).status).toBe('failed'))
  await stopAfterAdmission(h.owner, handoff('last'))
  expect(h.requests.map(r => r.sessionKey)).toEqual(['delegation:one', 'delegation:one', 'delegation:parallel', 'delegation:parallel', 'delegation:last'])
}, 40_000)
