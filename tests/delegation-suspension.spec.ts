import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import type { DelegationEnvelope } from '../src/process-runtime/delegation-contract.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRun, type ProcessRunResult, type ProcessRuntime } from '../src/process-runtime/runtime.ts'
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
  const requests: ProcessRun[] = [], cancelled: Parameters<ProcessHost['cancel']>[0][] = []
  const open = () => {
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      if (turn.policy.role === 'orchestrator') await routeOriginal(turn, 'Read bounded file')
      else {
        await turn.tool('orchestrator_report', { state: 'blocked', summary: 'Waiting for the bounded file.' })
      }
    })
    const owner: ProcessRuntime = createProcessRuntime({ instanceId: 'child', organizationName: 'Child', brainName: 'Child',
      stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
      allowedParents: ['parent'], workerTools: ['read', 'write'] }, {
      ...ports, run: async request => { requests.push(request); return run(request, owner) },
      cancel: async input => { cancelled.push(input); return { cancelled: true } },
    }, { native: native.native })
    owners.push(owner)
    return owner
  }
  return { owner: open(), open, requests, cancelled, directory }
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

it.each(['cancelled', 'unverified', 'wrong call', 'legacy checkpoint', 'complete', 'prepared'] as const)(
  'reconciles a saved summary with the exact suspended invocation (%s)', async mode => {
    const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    const h = fixture(async (request, owner) => {
      await save(owner, request, summary, mode === 'wrong call' ? { ...toolCall, callId: 'other-call' } : toolCall)
      entered.resolve()
      await gate.promise
      if (mode === 'complete' || mode === 'cancelled') return { status: mode, text: '' }
      if (mode === 'unverified' || mode === 'legacy checkpoint') return { status: 'failed', text: '', error: 'Unknown outcome' }
      return deadline(request, 'prepared')
    })
    await h.owner.delegation(envelope)
    await entered.promise
    const closing = h.owner.close({ suspendInFlight: true })
    gate.resolve()
    await closing
    if (mode === 'legacy checkpoint') {
      database(h.directory, db => db.prepare("UPDATE kv SET value=json_set(value,'$.prepared',json('true')) WHERE key=?").run(inboundKey), false)
    }
    const resumed = h.open(), accepted = mode === 'complete' || mode === 'prepared'
    await wait(async () => expect((await resumed.delegation(envelope)).receipts['original-submit']).toBe(accepted ? 'applied' : 'unavailable'))
    expect((await resumed.state()).tickets).toHaveLength(accepted ? 1 : 0)
    expect(h.requests).toHaveLength(1)
  })

it('cancels the exact new session and request after suspended preparation is resumed', async () => {
  const gate = Promise.withResolvers<void>(), gate2 = Promise.withResolvers<void>()
  let count = 0
  const h = fixture(async () => {
    await (++count === 1 ? gate : gate2).promise
    return { status: 'cancelled', text: '' }
  })
  try {
    await h.owner.delegation(envelope)
    await wait(() => expect(h.requests).toHaveLength(1))
    const closing = h.owner.close({ suspendInFlight: true })
    gate.resolve()
    await closing
    const resumed = h.open()
    await wait(() => expect(h.requests).toHaveLength(2))
    const { sessionKey, requestId } = h.requests[1]!
    expect(sessionKey).not.toBe(h.requests[0]!.sessionKey)
    expect(requestId).not.toBe(h.requests[0]!.requestId)
    h.cancelled.length = 0
    const stop = resumed.lifecycleDelegation({ ...envelope, request: { ...envelope.request, operation: 'stop', commandId: 'stop-1', text: 'Stop' } })
    try { await wait(() => expect(h.cancelled).toEqual([{ sessionKey, requestId }])) }
    finally { gate2.resolve(); await stop }
    expect(await stop).toMatchObject({ status: 'stopped', executionStopped: true })
  } finally { gate.resolve(); gate2.resolve() }
})

it('excludes suspended downtime from both the empty-turn backoff and the preparation deadline', async () => {
  const advance = timeOffset()
  let count = 0
  const h = fixture(async (request, owner) => {
    if (++count === 1) return deadline(request, 'empty')
    await save(owner, request)
    return deadline(request, 'prepared')
  })
  await h.owner.delegation(envelope)
  await waitingForRetry(h.directory)
  await h.owner.close({ suspendInFlight: true })
  advance(301_000)
  const resumed = h.open()
  await resumed.state()
  expect(h.requests).toHaveLength(1)
  advance(1100)
  await wait(async () => expect((await resumed.delegation(envelope)).receipts['original-submit']).toBe('applied'))
  expect(h.requests).toHaveLength(2)
})

it.each([[3, 80_000], [2, 105_000]])(
  'suspension retains the launch limit and active time budget after %d launches of %d ms', async (launches, ms) => {
    const advance = timeOffset(), gates = Array.from({ length: launches + 1 }, () => Promise.withResolvers<void>())
    let count = 0
    const h = fixture(async () => {
      await gates[count++]!.promise
      return { status: 'cancelled', text: '' }
    })
    let owner = h.owner
    await owner.delegation(envelope)
    try {
      for (let i = 0; i < launches; i++) {
        await wait(() => expect(h.requests).toHaveLength(i + 1))
        advance(ms)
        const stop = owner.close({ suspendInFlight: true })
        gates[i]!.resolve()
        await stop
        advance(301_000)
        owner = h.open()
      }
      await wait(async () => expect((await owner.delegation(envelope)).status).toBe('failed'))
      expect(h.requests).toHaveLength(launches)
      expect(new Set(h.requests.map(r => r.requestId)).size).toBe(launches)
    } finally { for (const gate of gates) gate.resolve() }
  })

it('caps the recovery of a legacy running retry at the original overall preparation deadline', async () => {
  const advance = timeOffset(), entered = Promise.withResolvers<void>()
  let calls = 0, reads = 0
  const h = fixture(async request => {
    if (++calls === 1) return deadline(request, 'empty')
    throw Object.assign(new Error('IPC session.run timed out; outcome must be checked before retry'), { code: 'PROCESS_RPC_FAILED' })
  }, { preparationReceipt: async () => { reads++; entered.resolve(); return null } })
  await h.owner.delegation(envelope)
  await waitingForRetry(h.directory)
  advance(96_000)
  await entered.promise
  await h.owner.hostDisconnected()
  const before = reads
  // Old hosts stamped a fresh five-minute receipt window on every retry.
  const changed = database(h.directory, db => db.prepare(
    "UPDATE kv SET value=json_set(value,'$.receiptDeadlineAt',?) WHERE key LIKE 'process-runtime:request:%' AND json_extract(value,'$.status')='running'",
  ).run(Date.now() + 300_000), false)
  expect(changed.changes).toBe(1)
  advance(205_000)
  const resumed = h.open()
  await wait(async () => expect((await resumed.delegation(envelope)).status).toBe('failed'))
  expect(reads - before).toBe(1)
  expect(h.requests).toHaveLength(2)
})

it('suspending receipt reconciliation keeps the original unknown invocation instead of replaying preparation', async () => {
  const advance = timeOffset(), first = Promise.withResolvers<void>(), recovering = Promise.withResolvers<void>()
  const read = Promise.withResolvers<void>()
  let phase = 1
  const h = fixture(async () => {
    throw Object.assign(new Error('IPC session.run timed out; outcome must be checked before retry'), { code: 'PROCESS_RPC_FAILED' })
  }, { preparationReceipt: async request => {
    expect(request.requestId).toBe(h.requests[0]!.requestId)
    if (phase === 1) first.resolve()
    if (phase === 2) { recovering.resolve(); await read.promise }
    return null
  } })
  await h.owner.delegation(envelope)
  await first.promise
  await h.owner.hostDisconnected()
  phase = 2
  const recovered = h.open()
  await recovering.promise
  const closing = recovered.close({ suspendInFlight: true })
  read.resolve()
  await closing
  const checkpoint = database(h.directory, db => db.prepare(
    "SELECT json_extract(value,'$.status') AS status FROM kv WHERE key LIKE 'process-runtime:request:%'",
  ).get())
  expect(checkpoint?.status).toBe('running')
  phase = 3
  advance(301_000)
  const resumed = h.open()
  await wait(async () => expect((await resumed.delegation(envelope)).status).toBe('failed'))
  expect(h.requests).toHaveLength(1)
})
