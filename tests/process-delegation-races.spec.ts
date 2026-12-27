/** Independent regressions for late IPC responses and newer parent requirements. */
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { delegationWithHostMaterials } from './fixtures/authorized-materials.ts'
import { Context } from '@deepseek-ai/cordis'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { DshExecutor, type ExecutorHost } from '../src/executor/dsh.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { reportRelay } from '../src/app/notices.ts'
import { controlledNative } from './fixtures/native-ports.ts'
import { Engine, key, latestAssignment } from '../src/core/index.ts'
import type { Policy, Ticket, Trigger } from '../src/core/index.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import type { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { delegationTaskCard } from '../src/sources/delegation-context.ts'
import { DelegationRequestSchema, type DelegationRequest, type DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'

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

function fixture(send: (request: DelegationRequest) => Promise<DelegationSnapshot>, task?: { text: string; scope: string; assignment: string }) {
  const directory = mkdtempSync(join(tmpdir(), 'process-delegation-race-')), store = new Store(join(directory, 'core.sqlite'))
  opened.push({ directory, store })
  let clock = 0, proxy: DelegationExecutor, held = false
  const localStarts: string[] = [], reviews: string[] = []
  const config = { instanceId: 'parent', workerTools: ['read'], delegationTargets: [
    { instanceId: 'child', organizationName: 'Child', description: 'Bounded reader', tools: ['read' as const] },
  ] }
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true, admitsInferred: () => false }
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn(), release: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: (ticket, assignment) => proxy.remote(ticket, assignment) ? proxy.start(ticket, assignment) : void localStarts.push(assignment.id),
      deliver: vi.fn(), stop: (ticket, assignment) => proxy.stop(ticket, assignment) },
    resultReview: { request: (_ticket, _assignment, review) => { reviews.push(review.id) },
      context: (ticket, assignment) => proxy.reviewContext(ticket, assignment),
      authorize: (ticket, assignment, decision) => proxy.authorizeReview(ticket, assignment, decision) },
    admission: { evaluate: () => !held, resume: () => !held, frozen: () => held },
    prepareTicket: ticket => task ? { ...ticket, execution: { name: 'bounded-task', directory, assignment: task.assignment } } : ticket,
    now: () => new Date(Date.UTC(2026, 10, 15, 0, 0, clock++)).toISOString() })
  proxy = delegationWithHostMaterials(config, store, engine, send, () => held, id => id === 'child')
  const message = (id: string, operation: 'new' | 'append' | 'answer' = 'new', target?: Ticket): Trigger => ({
    id, source: 'jarvis', threads: [{ source: 'jarvis', id }], actor: { source: 'jarvis', id: 'user' },
    human: true, addressed: 'direct', at: '2026-11-15T00:00:00.000Z', text: `read requirement ${id}`, meta: {},
    dispatch: { commandId: `command:${id}`, payloadHash: key(id, operation), operation, expectedInitialRecipients: [],
      ...(operation === 'answer' && { attentionId: target!.attention!.id }),
      ...(target ? { targetTicketId: target.id, controlPrecondition: { mandateDecisionId: target.decisionId } } : {}) },
  })
  const original = message('original')
  if (task) original.text = task.text
  engine.receive(original); proxy.select(original.id, 'child')
  const decision = engine.decide(original.id, { kind: 'accept', title: 'Inspect', scope: task?.scope ?? original.text, reason: 'explicit user request' })
  const ticketId = decision.ticketId!
  const current = () => store.tickets.get(ticketId)!
  const append = (id: string, text?: string, operation: 'append' | 'answer' = 'append') => {
    const trigger = message(id, operation, current())
    if (text !== undefined) trigger.text = text
    engine.receive(trigger); engine.attach(ticketId, trigger.id)
    return current().inputs.find(input => input.kind === 'trigger' && input.triggerId === trigger.id)!
  }
  const accept = () => {
    const assignment = latestAssignment(current())!, review = assignment.resultReviews!.at(-1)!
    return engine.resolveResultReview(ticketId, assignment.id, review.id, { kind: 'accept', summary: 'Original goal and current evidence verified.' })
  }
  const loseSubmitReceipt = () => {
    const row = proxy.list()[0]!
    delete row.snapshot!.receipts[row.request.commandId]
    store.set(store.keys('process-delegation:out:')[0]!, row)
  }
  return { store, engine, proxy, current, append, accept, config, policy, localStarts, reviews, loseSubmitReceipt, freeze: (value: boolean) => { held = value } }
}

describe('passive result review polling', () => {
  it.each(['completed', 'failed'] as const)('waits locally for a verified %s review and resumes on changed authority and new input', async status => {
    const operations: string[] = [], receipts: DelegationSnapshot['receipts'] = {}
    const send = async (request: DelegationRequest) => {
      operations.push(request.operation)
      if (request.operation === 'append') receipts[request.commandId] = 'applied'
      return childSnapshot(request, { status, receipts: { ...receipts }, ...(status === 'failed' && { executionStopped: true }) })
    }
    const h = fixture(send)
    receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
    await h.proxy.tick()
    const original = latestAssignment(h.current())!.resultReviews!.at(-1)!
    const restarted = delegationWithHostMaterials(h.config, h.store, h.engine, send)
    for (let i = 0; i < 12; i++) await (i % 2 ? restarted : h.proxy).tick()
    expect(operations).toEqual(['query'])
    expect(h.reviews).toEqual([original.id])
    expect(h.proxy.list()[0]!.finished).not.toBe(true)
    expect(h.proxy.list()[0]!.snapshot!.executionStopped).toBe(status === 'failed' ? true : undefined)
    h.policy.version = 'v2'
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query'])
    expect(h.reviews).toHaveLength(2)
    const input = h.append('additional-check')
    await h.proxy.tick()
    expect(operations.slice(-2)).toEqual(['query', 'append'])
    expect(h.current().undelivered).not.toContain(input.id)
    expect(h.reviews).toHaveLength(3)
    await h.proxy.tick()
    expect(operations).toHaveLength(4)
  })

  it('continues polling a recoverable failure through the return to running', async () => {
    let status: DelegationSnapshot['status'] = 'failed'
    const receipts: DelegationSnapshot['receipts'] = {}, operations: string[] = []
    const h = fixture(async request => {
      operations.push(request.operation)
      return childSnapshot(request, { status, receipts })
    })
    receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
    await h.proxy.tick()
    expect(h.reviews).toHaveLength(1)
    expect(h.proxy.list()[0]!.snapshot!.executionStopped).toBeUndefined()
    await h.proxy.tick()
    status = 'running'
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query', 'query'])
    expect(h.proxy.list()[0]!.snapshot!.status).toBe('running')
  })

  it.each(['blocked', 'attention'])('queries a completed child when the parent retains %s', async blocker => {
    const receipts: DelegationSnapshot['receipts'] = {}, operations: string[] = []
    const h = fixture(async request => {
      operations.push(request.operation)
      return childSnapshot(request, { status: 'completed', receipts })
    })
    receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
    await h.proxy.tick()
    const ticket = h.current(), assignment = latestAssignment(ticket)!
    expect(assignment.report!.state).toBe('waiting')
    if (blocker === 'blocked') assignment.report!.state = 'blocked'
    else ticket.attention = { id: 'prior', question: 'Which file?', answeredBy: { commandId: 'cmd', triggerId: 'answer', at: assignment.report!.at } }
    h.store.tickets.save(ticket)
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query'])
  })

  it.each(['completed', 'failed'] as const)('keeps a note unconsumed after a %s result and fences acceptance', async status => {
    const receipts: DelegationSnapshot['receipts'] = {}, operations: string[] = []
    const h = fixture(async request => {
      operations.push(request.operation)
      // Core holds automatic inputs added after a failed report. Queue the fact while running.
      return childSnapshot(request, { status: operations.length === 1 ? 'running' : status, receipts })
    })
    receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
    await h.proxy.tick()
    const note = h.engine.note(h.current().id, 'Another ticket found a missing check').inputs.at(-1)!
    expect(h.current().undelivered).toContain(note.id)
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query'])
    expect(h.proxy.list()[0]!.snapshot!.status).toBe(status)
    expect(h.current().undelivered).toContain(note.id)
    expect(h.accept).toThrow(/Unconsumed task inputs/)
    expect(h.current().ended).toBeUndefined()
  })

  it.each([false, true])('fails closed across a receiver downgrade after query (legacy pending command=%s)', async legacy => {
    const oldOperation = z.enum(['submit', 'query', 'append', 'answer', 'stop', 'help'])
    const receipts: DelegationSnapshot['receipts'] = {}, operations: string[] = [], triggers: string[] = []
    const h = fixture(async request => {
      operations.push(request.operation)
      if (request.operation === 'query') return childSnapshot(request, { receipts, noteProtocol: 1 })
      // A replacement owner parses its legacy operation enum before creating any Trigger.
      const operation = oldOperation.parse(request.operation)
      if (operation === 'append') triggers.push(request.commandId)
      return childSnapshot(request, { receipts })
    })
    const row = h.proxy.list()[0]!
    receipts[row.request.commandId] = 'applied'
    await h.proxy.tick()
    const input = h.engine.note(h.current().id, 'Fact only').inputs.at(-1)!
    const commandId = 'note:v1:' + key(row.request.delegationId, 'note', input.id)
    if (legacy) {
      const saved = h.proxy.list()[0]!
      saved.commands[commandId] = { inputId: input.id, request: { ...saved.request, operation: 'append', text: 'Fact only', commandId } }
      h.store.set(h.store.keys('process-delegation:out:')[0]!, saved)
    }
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query', 'note'])
    expect(triggers).toEqual([])
    expect(h.current().undelivered).toContain(input.id)
    const failed = h.proxy.list()[0]!
    expect(failed.failures).toBe(1)
    expect(failed.commands[commandId]!.request.operation).toBe('note')
    expect(failed.commands[commandId]!.settled).not.toBe(true)
    expect(failed.snapshot!.receipts[commandId]).toBeUndefined()
  })

  it('keeps the parent fact pending on an explicit note rejection', async () => {
    const receipts: DelegationSnapshot['receipts'] = {}, operations: string[] = []
    const h = fixture(async request => {
      operations.push(request.operation)
      if (request.operation === 'note') receipts[request.commandId] = 'denied'
      return childSnapshot(request, { receipts: { ...receipts }, noteProtocol: 1 })
    })
    receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
    await h.proxy.tick()
    const input = h.engine.note(h.current().id, 'Rejected fact').inputs.at(-1)!
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query', 'note'])
    expect(h.current().undelivered).toContain(input.id)
    expect(h.current().delivery).toBeDefined()
  })

  it('never downgrades a note to a legacy append and keeps it when completion races admission', async () => {
    const receipts: DelegationSnapshot['receipts'] = {}, operations: string[] = []
    let supported = false
    const h = fixture(async request => {
      operations.push(request.operation)
      return { ...childSnapshot(request, { status: request.operation === 'note' ? 'completed' : 'running', receipts }),
        ...(supported && { noteProtocol: 1 }) }
    })
    receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
    await h.proxy.tick()
    const input = h.engine.note(h.current().id, 'A late fact').inputs.at(-1)!
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query'])
    expect(h.current().undelivered).toContain(input.id)
    supported = true
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'query', 'query', 'note'])
    expect(h.current().undelivered).toContain(input.id)
    expect(h.accept).toThrow(/Unconsumed task inputs/)
  })

  it('preserves a note across transport failure and reconciles a lost acknowledgement by query', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const receipts: DelegationSnapshot['receipts'] = {}, operations: string[] = []
    try {
      const h = fixture(async request => {
        operations.push(request.operation)
        if (request.operation === 'note') {
          receipts[request.commandId] = 'applied'
          throw new Error('lost note acknowledgement')
        }
        return { ...childSnapshot(request, { receipts: { ...receipts } }), noteProtocol: 1 }
      })
      receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
      await h.proxy.tick()
      const input = h.engine.note(h.current().id, 'Delivery interrupted').inputs.at(-1)!
      await h.proxy.tick()
      expect(h.current().undelivered).toContain(input.id)
      expect(latestAssignment(h.current())!.report!.state).toBe('blocked')
      now.mockReturnValue(2001)
      await h.proxy.tick()
      expect(operations).toEqual(['query', 'query', 'note', 'query'])
      expect(h.current().undelivered).not.toContain(input.id)
    } finally { now.mockRestore() }
  })

  it('polls running work and retries an unconfirmed stop even after a completed offer went quiet', async () => {
    const operations: string[] = [], now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    let completed = false, drained = false
    const receipts: DelegationSnapshot['receipts'] = {}
    const h = fixture(async request => {
      operations.push(request.operation)
      return childSnapshot(request, { status: completed ? 'completed' : 'running', receipts,
        ...(request.operation === 'stop' && drained ? { executionStopped: true } : {}) })
    })
    try {
      receipts[h.proxy.list()[0]!.request.commandId] = 'applied'
      await h.proxy.tick()
      now.mockReturnValue(1250)
      await h.proxy.tick()
      completed = true
      now.mockReturnValue(1750)
      await h.proxy.tick(); await h.proxy.tick()
      expect(operations).toEqual(['query', 'query', 'query'])
      expect(h.proxy.requestCancellation(h.current().id)).toBe(true)
      await h.proxy.tick()
      expect(operations.slice(-2)).toEqual(['query', 'stop'])
      expect(h.proxy.list()[0]).toMatchObject({ stopped: true, finished: false, failures: 1 })
      drained = true; now.mockReturnValue(2751)
      await h.proxy.tick(); await h.proxy.tick()
      expect(operations.slice(3)).toEqual(['query', 'stop', 'query', 'stop'])
      expect(h.proxy.list()[0]).toMatchObject({ finished: true, snapshot: { executionStopped: true } })
    } finally { now.mockRestore() }
  })
})

describe('failed child admission', () => {
  const summary = 'DSH request deadline exceeded; tools are closed and this Session is quarantined'
  const refusal = (request: DelegationRequest, submitId: string) => childSnapshot(request, {
    ticketId: undefined, assignmentId: undefined, status: 'failed', summary, receipts: { [submitId]: 'unavailable' },
  })
  const missing = (request: DelegationRequest) => childSnapshot(request, {
    ticketId: undefined, assignmentId: undefined, status: 'missing', summary: undefined,
  })

  it.each(['live', 'persisted'] as const)('relays the %s failure once and requires confirmed cleanup before any continuation', async mode => {
    const operations: string[] = []
    let submitId: string | undefined, drained = false
    const h = fixture(async request => {
      operations.push(request.operation)
      if (request.operation === 'submit') submitId = request.commandId
      if (!submitId) return missing(request)
      const failed = refusal(request, submitId)
      // The first stop may have reached the child even though cleanup was not yet confirmed.
      if (request.operation === 'stop' || mode === 'persisted' && drained) {
        return { ...failed, status: 'stopped', receipts: { [submitId]: 'ignored' }, executionStopped: request.operation === 'stop' && drained }
      }
      return failed
    })
    const original = h.current(), assignment = latestAssignment(original)!
    if (mode === 'persisted') {
      // An earlier release recorded the failure and hash, without scheduling a review.
      const row = h.proxy.list()[0]!
      submitId = row.request.commandId
      h.engine.assignmentStarted(original.id, assignment.id)
      h.engine.report(original.id, { state: 'failed', summary })
      h.store.set(h.store.keys('process-delegation:out:')[0]!, { ...row, submitAttempted: true,
        snapshot: refusal(row.request, submitId), reportHash: fingerprint(['failed', summary, undefined, undefined, false, false]) })
    }
    await h.proxy.tick()
    await h.proxy.tick()
    expect(h.reviews).toHaveLength(1)
    const reviewId = h.reviews[0]!
    expect(latestAssignment(h.current())).toMatchObject({ report: { state: 'failed', summary }, resultReviews: [{ id: reviewId, summary }] })
    expect(h.current().undelivered).toEqual(original.undelivered)
    expect(operations.filter(op => op === 'submit')).toHaveLength(mode === 'live' ? 1 : 0)
    expect(operations).not.toContain('stop')
    expect(() => h.accept()).toThrow()
    const resume = () => h.engine.resolveResultReview(original.id, assignment.id, reviewId, {
      kind: 'continue', summary: 'The original target did not admit the task.', instructions: 'Inspect the pending request locally.',
    })
    expect(() => resume()).toThrow(/stopped/)
    await expect(h.proxy.prepareReview(original.id, assignment.id, reviewId)).rejects.toThrow(/cleanup/)
    expect(() => resume()).toThrow(/stopped/)
    expect(h.localStarts).toEqual([])
    drained = true
    await h.proxy.prepareReview(original.id, assignment.id, reviewId)
    resume()
    expect(h.localStarts).toHaveLength(1)
    expect(h.current().undelivered).toEqual(original.undelivered)
  })

  it('does not treat an unknown admission or a different command receipt as a terminal refusal', async () => {
    const h = fixture(async request => request.operation === 'query' ? missing(request) : refusal(request, 'unrelated-command'))
    await h.proxy.tick()
    expect(h.reviews).toEqual([])
    expect(h.current().assignments).toHaveLength(1)
    expect(latestAssignment(h.current())?.report?.state).toBe('failed')
  })

  it('preserves a known refusal when the next poll cannot find the submission', async () => {
    const operations: string[] = []
    const h = fixture(async request => {
      operations.push(request.operation)
      return request.operation === 'query' ? missing(request) : refusal(request, request.commandId)
    })
    await h.proxy.tick()
    await h.proxy.tick()
    expect(operations).toEqual(['query', 'submit', 'query'])
    expect(h.reviews).toHaveLength(1)
    expect(h.proxy.list()[0]).toMatchObject({ snapshot: { status: 'failed', summary }, error: expect.stringContaining('changed') })
    expect(h.current().assignments).toHaveLength(1)
  })

  it.each(['pending', 'running', 'blocked', 'completed', 'stopped', 'question'] as const)(
    'does not lose the terminal refusal across a contradictory %s poll followed by a missing record', async status => {
      const operations: string[] = []
      let submitId: string | undefined
      const h = fixture(async request => {
        operations.push(request.operation)
        if (request.operation === 'submit') {
          submitId = request.commandId
          return refusal(request, submitId)
        }
        if (!submitId || operations.length !== 3) return missing(request)
        return status === 'question' ? { ...refusal(request, submitId), question: { id: 'unknown', text: 'Unexpected question' } }
          : { ...missing(request), status, receipts: { [submitId]: 'pending' } }
      })
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
      try {
        await h.proxy.tick()
        await h.proxy.tick()
        now.mockReturnValue(10000)
        await h.proxy.tick()
      } finally { now.mockRestore() }
      expect(operations).toEqual(['query', 'submit', 'query', 'query'])
      expect(h.reviews).toHaveLength(1)
      expect(h.proxy.list()[0]).toMatchObject({ snapshot: { status: 'failed', summary }, error: expect.stringContaining('changed') })
      expect(h.current().assignments).toHaveLength(1)
      expect(h.current().attention).toBeUndefined()
    })

  it('accepts a confirmed shutdown of a rejected submission while retaining the parent ticket', async () => {
    let submitId: string | undefined
    const h = fixture(async request => {
      if (request.operation === 'submit') submitId = request.commandId
      if (!submitId) return missing(request)
      if (request.operation === 'stop') return { ...missing(request), status: 'stopped', executionStopped: true,
        receipts: { [submitId]: 'ignored', [request.commandId]: 'applied' } }
      return refusal(request, submitId)
    })
    await h.proxy.tick()
    await h.proxy.shutdown(h.current().id, () => true)
    expect(h.proxy.list()[0]).toMatchObject({ finished: true, snapshot: { status: 'stopped', executionStopped: true } })
    expect(h.current().ended).toBeUndefined()
    expect(h.current().assignments).toHaveLength(1)
  })

  it('preserves the failure time for a newer follow-up when the receipt has no error text', async () => {
    let submitId: string | undefined
    const h = fixture(async request => {
      if (request.operation === 'submit') submitId = request.commandId
      return submitId ? { ...refusal(request, submitId), summary: undefined } : missing(request)
    })
    await h.proxy.tick()
    const report = latestAssignment(h.current())?.report
    expect(report?.state).toBe('failed')
    const next = h.append('follow-up')
    await h.proxy.tick()
    expect(latestAssignment(h.current())?.report).toEqual(report)
    expect(h.current().undelivered).toContain(next.id)
    expect(h.reviews).toHaveLength(1)
  })

  it('blocks cleanup if the original refusal is lost during verification and does not submit again', async () => {
    const operations: string[] = []
    let submitId: string | undefined, changed = false
    const h = fixture(async request => {
      operations.push(request.operation)
      if (request.operation === 'submit') submitId = request.commandId
      if (!submitId) return missing(request)
      return refusal(request, changed ? 'unrelated-command' : submitId)
    })
    await h.proxy.tick()
    expect(h.reviews).toHaveLength(1)
    changed = true
    await expect(h.proxy.prepareReview(h.current().id, latestAssignment(h.current())!.id, h.reviews[0]!)).rejects.toThrow(/changed/)
    expect(operations).toEqual(['query', 'submit', 'query'])
    expect(h.localStarts).toEqual([])
  })
})

it('stages a non-admission review after an append without fabricating a child receipt or consuming the input', async () => {
  let inbound: InboundDelegations
  const h = fixture(async request => {
    const envelope = { sourceInstanceId: 'parent', request }
    return request.operation === 'submit' ? inbound.fenceMissing(envelope) : inbound.receiveLifecycle(envelope)
  })
  inbound = new InboundDelegations({ instanceId: 'child', allowedParents: ['parent'], workerTools: ['read'] },
    h.store, h.engine, { prepare: vi.fn(), cancel: vi.fn() })
  await h.proxy.tick()
  expect(h.reviews).toHaveLength(1)
  const input = h.append('more')
  await h.proxy.tick()
  await h.proxy.tick()
  expect(h.reviews).toHaveLength(2)
  expect(h.current().undelivered).toContain(input.id)
  expect(h.current().delivery?.error).toContain('no receiving ticket')
  expect(() => h.accept()).toThrow()
  const assignment = latestAssignment(h.current())!, review = assignment.resultReviews!.at(-1)!
  await h.proxy.prepareReview(h.current().id, assignment.id, review.id)
  h.engine.resolveResultReview(h.current().id, assignment.id, review.id, { kind: 'continue', summary: 'No target started', instructions: 'Read the pending input locally' })
  expect(h.localStarts).toHaveLength(1)
  expect(h.current().undelivered).toContain(input.id)
})

describe('idle delegation polling', () => {
  function pollClock() {
    let time = Date.now()
    const now = vi.spyOn(Date, 'now').mockImplementation(() => time)
    onTestFinished(() => now.mockRestore())
    return (elapsed: number) => { time += elapsed }
  }

  function waiting() {
    const operations: string[] = [], receipts: DelegationSnapshot['receipts'] = {}
    const h = fixture(async request => {
      operations.push(request.operation)
      if (request.operation !== 'query') receipts[request.commandId] = 'applied'
      if (request.operation === 'stop') return childSnapshot(request, { status: 'stopped', executionStopped: true, receipts: { ...receipts } })
      if (request.operation === 'answer' || request.operation === 'append') return childSnapshot(request, { receipts: { ...receipts } })
      return childSnapshot(request, { status: 'blocked', noteProtocol: 1, question: { id: 'child-question', text: 'Which file?' },
        receipts: { ...receipts } })
    })
    const name = h.store.keys('process-delegation:out:')[0]!, binding = h.proxy.list()[0]!
    receipts[binding.request.commandId] = 'applied'
    h.store.set(name, { ...binding, submitAttempted: true })
    return { ...h, operations, name }
  }

  it('quietly waits for the mapped question in memory and polls at the deadline without touching the WAL', async () => {
    const h = waiting(), now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      await h.proxy.tick()
      const before = h.proxy.list()[0]!
      expect(before.question).toEqual({ parentId: h.current().attention!.id, childId: 'child-question' })
      const write = vi.spyOn(h.store, 'set'), read = vi.spyOn(h.store, 'get')
      for (const time of [1000, 2000, 3999]) { now.mockReturnValue(time); await h.proxy.tick() }
      expect(h.operations).toEqual(['query'])
      expect(read).not.toHaveBeenCalledWith(h.name)
      now.mockReturnValue(4000)
      await h.proxy.tick()
      expect(h.operations).toEqual(['query', 'query'])
      expect(write).not.toHaveBeenCalled()
      expect(h.proxy.list()[0]).toEqual(before)
    } finally { now.mockRestore() }
  })

  it.each(['answer', 'append', 'held note', 'queued note', 'stop', 'retry'] as const)(
    'wakes the exact waiting binding for %s without waiting for time to advance', async event => {
      const h = waiting()
      await h.proxy.tick()
      await h.proxy.tick()
      expect(h.operations).toEqual(['query'])
      const ticket = h.current(), assignment = latestAssignment(ticket)!
      if (event === 'retry') {
        h.proxy.requestRetry(ticket, assignment, 'retry-now')
        await h.proxy.tick()
        expect(h.operations).toEqual(['query'])
        expect(await h.proxy.prepareRetry(ticket.id, assignment.id, 'retry-now')).toBe(true)
      } else {
        if (event === 'answer' || event === 'append') h.append(event, 'Read marker.txt', event)
        else if (event === 'stop') h.engine.stopTicket(ticket.id, 'Cancelled')
        else {
          const updated = h.engine.note(ticket.id, 'A new fact')
          // Core holds a new automatic note during a blocker. Also exercise an already queued fact.
          if (event === 'queued note') {
            updated.undelivered.push(updated.inputs.at(-1)!.id)
            h.store.tickets.save(updated)
          }
        }
        await h.proxy.tick()
      }
      const operation = event === 'retry' ? 'stop' : event === 'queued note' ? 'note' : event
      expect(h.operations).toEqual(['query', 'query', ...event === 'held note' ? [] : [operation]])
      if (operation === 'stop') expect(h.proxy.list()[0]).toMatchObject({ finished: true, snapshot: { executionStopped: true } })
      else expect(h.current().undelivered).toEqual([])
    })

  it('invalidates quiet waits on another connection, a rollback and same-timestamp ticket changes', async () => {
    const h = waiting(), external = new DatabaseSync(h.store.db.location()!)
    try {
      await h.proxy.tick()
      const row = h.proxy.list()[0]!, ticket = h.current()
      expect(() => h.store.atomic(() => {
        h.store.delete(h.name)
        throw new Error('rollback')
      })).toThrow('rollback')
      await h.proxy.tick()
      external.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify({ ...row, reportHash: 'refresh' }), h.name)
      await h.proxy.tick()
      expect(h.proxy.list()[0]!.reportHash).toBe(row.reportHash)
      await h.proxy.tick()
      expect(h.operations).toHaveLength(3)
      h.store.tickets.save({ ...ticket, attention: undefined })
      await h.proxy.tick()
      await h.proxy.tick()
      expect(h.operations).toHaveLength(5)
    } finally { external.close() }
  })

  it('writes nothing for ten identical running queries, but saves a changed artifact even with the same report hash', async () => {
    const advance = pollClock()
    let title = 'Original'
    const url = '/jarvis/api/system/child/artifacts/child-ticket/file.txt'
    const send = vi.fn(async (request: DelegationRequest) => childSnapshot(request, {
      artifacts: [{ instanceId: 'child', ticketId: 'child-ticket', url, downloadUrl: url + '?download=1', title }],
    }))
    const { proxy, store } = fixture(send)
    await proxy.tick()
    const write = vi.spyOn(store, 'set'), changes = () => store.db.prepare('SELECT total_changes() AS n').get()!.n
    const initial = changes()
    for (let i = 0; i < 10; i++) {
      advance(2000)
      await proxy.tick()
    }
    expect(send).toHaveBeenCalledTimes(11)
    expect(write).not.toHaveBeenCalled()
    expect(changes()).toBe(initial)
    title = 'Updated'
    advance(2000)
    await proxy.tick()
    expect(write).toHaveBeenCalledTimes(1)
    expect(proxy.list()[0]!.snapshot?.artifacts?.[0]?.title).toBe(title)
  })

  it('only decodes locally changed history while a live binding changes on every tick', async () => {
    const advance = pollClock()
    let sequence = 0
    const { proxy, store } = fixture(async request => childSnapshot(request, { summary: 'progress ' + ++sequence }))
    const [live] = store.keys('process-delegation:out:'), initial = proxy.list()[0]!
    const history = Array.from({ length: 40 }, (_, index) => 'process-delegation:out:history-' + index)
    const done = { ...initial, finished: true, request: { ...initial.request, parentTicketId: 'history', text: 'a'.repeat(32000) } }
    for (const name of history) store.set(name, done)
    await proxy.tick()
    const read = vi.spyOn(store, 'get'), historyReads = () => read.mock.calls.map(([name]) => name).filter(name => history.includes(name))
    for (let i = 0; i < 10; i++) {
      store.set('unrelated', i)
      advance(250)
      await proxy.tick()
    }
    expect(historyReads()).toEqual([])
    expect(store.get<typeof initial>(live!)?.snapshot?.summary).toBe('progress 11')
    store.set(history[0]!, { ...done, accepted: true })
    store.delete(history[1]!)
    await proxy.tick()
    expect(historyReads()).toEqual([history[0]])
    store.set(history[1]!, done)
    await proxy.tick()
    expect(historyReads()).toEqual(history.slice(0, 2))
    store.db.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify({ ...done, accepted: true }), history[2]!)
    await proxy.tick()
    expect(historyReads()).toEqual(history.slice(0, 3))
  })

  it('caches finished handoffs, replacements and old controls with exactly their skip dependencies', async () => {
    const send = vi.fn(async (request: DelegationRequest) => childSnapshot(request))
    const { proxy, store, current } = fixture(send)
    const parent = current(), base = proxy.list()[0]!, name = store.keys('process-delegation:out:')[0]!
    latestAssignment(parent)!.state = 'ended'
    store.tickets.save(parent)
    const done = { ...base, finished: true }
    const handoff = { reviewId: 'review', evidenceRef: 'evidence', stopping: false }
    const replacement = { ...done, replacement: { operationId: 'replace' }, error: 'old failure', retryAt: 1 }
    const command = { request: { ...base.request, operation: 'append' as const, commandId: 'late' } }
    store.set(name, { ...done, handoff })
    store.set(name + '-stopped', { ...done, handoff, stopped: true })
    store.set(name + '-replacement', replacement)
    store.set(name + '-unsettled', { ...done, commands: { late: command } })
    const read = vi.spyOn(store, 'get'), ticketRead = vi.spyOn(store.tickets, 'get')
    await proxy.tick()
    expect(read).toHaveBeenCalledTimes(4)
    expect(ticketRead).toHaveBeenCalledTimes(1)
    read.mockClear(); ticketRead.mockClear()
    for (let i = 0; i < 10; i++) await proxy.tick()
    expect(read).not.toHaveBeenCalled()
    expect(ticketRead).not.toHaveBeenCalled()

    store.tickets.save({ ...parent, title: 'Same timestamp, changed parent' })
    await proxy.tick()
    await proxy.tick()
    expect(read.mock.calls).toEqual([[name]])
    expect(ticketRead.mock.calls).toEqual([[parent.id]])
    store.set(name + '-replacement', { ...replacement, retryAt: 2 })
    await proxy.tick()
    await proxy.tick()
    expect(read.mock.calls).toEqual([[name], [name + '-replacement']])
    expect(ticketRead).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['local', 'external'] as const)('recovers a finished handoff when the missing parent is restored (%s writer)', async writer => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed', executionStopped: request.operation === 'stop' }))
    const { store, proxy } = h
    await proxy.tick()
    const parent = h.current(), assignment = latestAssignment(parent)!
    await proxy.prepareReview(parent.id, assignment.id, assignment.resultReviews!.at(-1)!.id)
    const name = store.keys('process-delegation:out:')[0]!
    expect(proxy.list()[0]).toMatchObject({ finished: true, handoff: { stopped: { executionStopped: true } } })
    store.db.prepare('DELETE FROM ticket WHERE id=?').run(parent.id)
    const read = vi.spyOn(store, 'get')
    await proxy.tick()
    await proxy.tick()
    expect(read.mock.calls).toEqual([[name]])

    let scan!: Promise<void>
    expect(() => store.atomic(() => {
      store.tickets.save({ ...parent, cancellation: { by: 'human', at: parent.updatedAt } })
      scan = proxy.tick()
      throw new Error('rollback')
    })).toThrow('rollback')
    await scan
    await proxy.tick()
    await proxy.tick()
    expect(read.mock.calls).toEqual([[name], [name], [name]])
    read.mockClear()
    store.tickets.save({ ...parent, cancellation: { by: 'human', at: parent.updatedAt } })
    await proxy.tick()
    await proxy.tick()
    expect(read.mock.calls).toEqual([[name]])
    store.db.prepare('DELETE FROM ticket WHERE id=?').run(parent.id)
    await proxy.tick()
    await proxy.tick()
    expect(read.mock.calls).toEqual([[name], [name]])
    expect(h.reviews).toHaveLength(1)

    if (writer === 'local') store.tickets.save(parent)
    else {
      const other = new DatabaseSync(store.db.location()!)
      try { other.prepare('INSERT INTO ticket(id,value) VALUES (?,?)').run(parent.id, JSON.stringify(parent)) }
      finally { other.close() }
    }
    await proxy.tick()
    expect(h.reviews).toHaveLength(2)
    expect(proxy.list()[0]!.handoff?.recoveryGeneration).toBe(1)
    await proxy.tick()
    expect(h.reviews).toHaveLength(2)
  })

  it('checks stopped supply proof and settles unread help before caching the post-write version', async () => {
    const { proxy, store } = fixture(async request => childSnapshot(request))
    const base = proxy.list()[0]!, name = store.keys('process-delegation:out:')[0]!
    const help = { id: 'missing', revision: 1, text: 'Found', assignmentId: 'child-assignment' }
    const command = { request: { ...base.request, operation: 'help' as const, commandId: 'reply', help, text: help.text } }
    const row = { ...base, finished: true, stopped: true, supply: { subscribers: [] }, commands: { reply: command } }
    const snapshot = childSnapshot(base.request, { executionStopped: true, receipts: { reply: 'applied' }, awaitingWorker: ['reply'] })
    store.set(name, { ...row, snapshot })
    await expect(proxy.tick()).rejects.toThrow(/execution cleanup/)
    await expect(proxy.tick()).rejects.toThrow(/execution cleanup/)
    store.set(name, { ...row, snapshot: { ...snapshot, status: 'stopped' } })
    await proxy.tick()
    expect(store.get(name)).toMatchObject({ commands: { reply: { settled: true, rejected: true } } })
    const read = vi.spyOn(store, 'get')
    await proxy.tick()
    expect(read).not.toHaveBeenCalled()
  })

  it('drains a previously finished binding reactivated by another writer during the scan', async () => {
    const advance = pollClock()
    const stopped: string[] = []
    const { proxy, store } = fixture(async request => {
      if (request.operation === 'stop') {
        stopped.push(request.delegationId)
        return childSnapshot(request, { status: 'stopped', executionStopped: true })
      }
      return childSnapshot(request)
    })
    const live = store.keys('process-delegation:out:')[0]!, original = proxy.list()[0]!
    const name = 'process-delegation:out:!prior'
    const prior = { ...original, request: { ...original.request, delegationId: 'prior', commandId: key('prior', 'submit'), parentTicketId: 'other' }, submitAttempted: true }
    store.set(name, { ...prior, finished: true })
    await proxy.tick()
    const writer = new DatabaseSync(store.db.location()!), get = store.get.bind(store)
    let changed = false
    const read = vi.spyOn(store, 'get').mockImplementation(key => {
      if (!changed && key === live) {
        writer.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify({ ...prior, stopped: true }), name)
        changed = true
      }
      return get(key)
    })
    try {
      advance(250)
      await proxy.tick()
      expect(stopped).toEqual(['prior'])
      expect(store.get(name)).toMatchObject({ finished: true, snapshot: { executionStopped: true } })
    } finally { read.mockRestore(); writer.close() }
  })

  it('does not remember a finished binding observed inside a rolled-back savepoint or lose a committed reactivation', async () => {
    const send = vi.fn(async (request: DelegationRequest) => childSnapshot(request))
    const { proxy, store } = fixture(send)
    const name = store.keys('process-delegation:out:')[0]!, row = proxy.list()[0]!
    store.set(name, { ...row, finished: true })
    await proxy.tick()
    let scan!: Promise<void>
    store.atomic(() => {
      store.set(name, row)
      expect(() => store.atomic(() => {
        store.set(name, { ...row, finished: true })
        scan = proxy.tick()
        throw new Error('nested rollback')
      })).toThrow('nested rollback')
    })
    await scan
    expect(send).not.toHaveBeenCalled()
    await proxy.tick()
    expect(send).toHaveBeenCalledTimes(1)
    expect(() => store.atomic(() => {
      store.delete(name)
      scan = proxy.tick()
      throw new Error('outer rollback')
    })).toThrow('outer rollback')
    await scan
    await proxy.tick()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('skips unchanged inbound history, never caching a rollback or a pending admission', async () => {
    const h = fixture(async request => childSnapshot(request)), request = h.proxy.list()[0]!.request
    let admitted = false
    const prepare = vi.fn(async () => ({ status: 'failed' as const, text: 'fixture' }))
    const inbound = new InboundDelegations({ instanceId: 'child', allowedParents: ['parent'], workerTools: ['read'] },
      h.store, h.engine, { prepare, cancel: vi.fn(), admitted: () => admitted })
    await inbound.receive({ sourceInstanceId: 'parent', request: { ...request, operation: 'stop', commandId: 'stop' } })
    inbound.tick()
    const read = vi.spyOn(h.store, 'get')
    inbound.tick()
    expect(read).not.toHaveBeenCalled()
    const next = { ...request, delegationId: 'next', commandId: 'next' }
    await inbound.receive({ sourceInstanceId: 'parent', request: next })
    expect(() => h.store.atomic(() => {
      h.store.delete('process-delegation:in:next')
      inbound.tick()
      throw new Error('rollback')
    })).toThrow('rollback')
    inbound.tick()
    expect(prepare).not.toHaveBeenCalled()
    admitted = true
    inbound.tick()
    await inbound.idle('next')
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('invalidates outbound idle scans on either connection and never skips a due retry', async () => {
    const send = vi.fn(async (request: DelegationRequest) => childSnapshot(request))
    const { proxy, store } = fixture(send)
    const binding = proxy.list()[0]!, name = store.keys('process-delegation:out:')[0]!
    store.set(name, { ...binding, finished: true })
    await proxy.tick()
    const read = vi.spyOn(store, 'get')
    await proxy.tick()
    expect(read).not.toHaveBeenCalled()
    const external = new DatabaseSync(store.db.location()!)
    const now = vi.spyOn(Date, 'now').mockReturnValue(100)
    try {
      external.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify({ ...binding, retryAt: 200 }), name)
      await proxy.tick()
      expect(read).toHaveBeenCalledWith(name)
      expect(send).not.toHaveBeenCalled()
      now.mockReturnValue(200)
      await proxy.tick()
      expect(send).toHaveBeenCalledTimes(1)
      store.set(name, { ...binding, finished: true })
      await proxy.tick()
      store.set(name, binding)
      await proxy.tick()
      expect(send).toHaveBeenCalledTimes(2)
    } finally { now.mockRestore(); external.close() }
  })
})

describe('delegation completion fences', () => {
  it.each(['interruption', 'retry'] as const)('preserves the reviewed target and its remaining work on %s', async cause => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed', executionStopped: request.operation === 'stop' }))
    await h.proxy.tick()
    const ticketId = h.current().id, producer = latestAssignment(h.current())!, review = producer.resultReviews!.at(-1)!
    await h.proxy.prepareReview(ticketId, producer.id, review.id)
    const instructions = 'Validate the exact registered revision locally and retain the evidence.'
    h.engine.resolveResultReview(ticketId, producer.id, review.id, { kind: 'continue', instructions, summary: 'Repair complete; validation remains.' })
    const validation = latestAssignment(h.current())!
    h.engine.assignmentStarted(ticketId, validation.id)
    if (cause === 'interruption') h.engine.assignmentInterrupted(ticketId, validation.id)
    else {
      h.engine.report(ticketId, { state: 'failed', summary: 'Transient local validation failure.' })
      h.engine.retryTicket(ticketId)
    }
    const replacement = latestAssignment(h.current())!
    expect(replacement.id).not.toBe(validation.id)
    expect(replacement).toMatchObject({ executionTarget: 'local', continuation: { reviewId: review.id, instructions } })
    expect(h.localStarts).toEqual([validation.id, replacement.id])
    expect(h.proxy.list()).toHaveLength(1)
  })
  it('restages the same stopped producer result when a newer input arrives during cleanup', async () => {
    const entering = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const h = fixture(async request => {
      if (request.operation === 'stop') { entering.resolve(); await release.promise }
      return childSnapshot(request, { status: 'completed', ...(request.operation === 'stop' ? { executionStopped: true } : {}) })
    })
    await h.proxy.tick()
    const first = latestAssignment(h.current())!, review = first.resultReviews!.at(-1)!
    const preparing = h.proxy.prepareReview(h.current().id, first.id, review.id)
    await entering.promise
    const input = h.append('new-input-during-stop', 'Also retain the existing tested revision in the report.')
    release.resolve(); await preparing
    const decision = { kind: 'continue' as const, summary: 'The original validation and new reporting input remain.', instructions: 'Validate the same revision and include the later reporting input.' }
    expect(() => h.engine.resolveResultReview(h.current().id, first.id, review.id, decision)).toThrow('stale')
    expect(h.current().assignments).toHaveLength(1)
    await h.proxy.tick()
    const refreshed = latestAssignment(h.current())!.resultReviews!.at(-1)!
    expect(refreshed.id).not.toBe(review.id)
    expect(refreshed.evidenceRef).toBe(review.evidenceRef)
    await h.proxy.prepareReview(h.current().id, first.id, refreshed.id)
    h.engine.resolveResultReview(h.current().id, first.id, refreshed.id, decision)
    expect(h.current().assignments).toHaveLength(2)
    expect(h.current().undelivered).toContain(input.id)
    expect(h.proxy.list()[0]!.handoff!.stopped!.executionStopped).toBe(true)
  })
  it('keeps the parent ticket open for its own goal verification after a child completes', async () => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed',
      summary: 'Marker A was checked. Marker B has not been verified.' }), {
      text: 'Read marker A and marker B and verify both results.',
      scope: 'Both marker A and marker B must be verified.',
      assignment: 'Verify both marker results before delivering the original request.',
    })

    await h.proxy.tick()

    expect(h.current().ended).toBeUndefined()
  })

  it('does not enqueue a local Worker when an original executor resumes a pending child-owned assignment', () => {
    const h = fixture(async request => childSnapshot(request)), board = new HealthBoard(), effects = new Effects(h.store, board)
    const denied = () => { throw new Error('A child-owned assignment must never enter a local Session') }
    const host: ExecutorHost & { localTicket(ticket: Ticket): boolean } = { context: new Context(),
      native: controlledNative().native.executor, engine: h.engine, store: h.store, effects, health: board.claim('worker'),
      machine: { stateDir: 'unused' }, lifetime: new AbortController().signal,
      sessions: { ensure: denied, prompt: denied, promptedId: denied, relay: denied, holds: denied },
      closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
      localTicket: ticket => !h.proxy.remote(ticket) }
    const executor = new DshExecutor(host)
    try {
      expect(h.current().assignments.at(-1)?.state).toBe('pending')
      executor.resume()
      expect(h.store.db.prepare("SELECT kind,key FROM effect WHERE kind IN ('launch','delivery')").all()).toEqual([])
      expect(h.current().assignments).toHaveLength(1)
      expect(h.proxy.list()).toHaveLength(1)
    } finally { executor.dispose() }
  })

  it('allows a local continuation to withdraw a question without changing its blocker summary', async () => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed', summary: 'Partial repair.',
      ...(request.operation === 'stop' ? { executionStopped: true } : {}) }))
    await h.proxy.tick()
    const { id } = h.current(), first = latestAssignment(h.current())!, review = first.resultReviews!.at(-1)!
    await h.proxy.prepareReview(id, first.id, review.id)
    h.engine.resolveResultReview(id, first.id, review.id, { kind: 'continue', summary: 'Missing validation.', instructions: 'Validate the repair.' })
    const blocker = { state: 'blocked' as const, summary: 'Need evidence of the tested revision.' }
    const question = 'Which revision was tested?'
    h.engine.report(id, { ...blocker, question })
    h.engine.report(id, blocker)
    expect(h.current().attention?.question).toBe(question)
    h.engine.report(id, { ...blocker, question: null })
    expect(h.current().attention).toBeUndefined()
    const latest = latestAssignment(h.current())!
    expect(latest.report).toMatchObject(blocker)
    const next = latest.resultReviews!.at(-1)!
    h.engine.resolveResultReview(id, latest.id, next.id, { kind: 'continue', summary: 'Development can supply the revision.',
      instructions: 'Return the exact tested revision.', targetInstanceId: 'child' })
    expect(latestAssignment(h.current())!.id).not.toBe(latest.id)
  })

  it('continues a partial result locally on the same mandate and reviews the validation before completion', async () => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed', summary: 'Revision abc is repaired; validation is still required.',
      ...(request.operation === 'stop' ? { executionStopped: true } : {}) }))
    await h.proxy.tick()
    const original = h.current(), first = latestAssignment(original)!, review = first.resultReviews!.at(-1)!
    const decision = { kind: 'continue' as const, summary: 'The repair is present but the original validation condition is not evidenced.',
      instructions: 'Validate revision abc, retaining the repair evidence and recording the tested revision and result.' }
    await h.proxy.prepareReview(original.id, first.id, review.id)
    h.engine.resolveResultReview(original.id, first.id, review.id, decision)
    h.engine.resolveResultReview(original.id, first.id, review.id, decision)
    expect(h.current().decisionId).toBe(original.decisionId)
    expect(h.current().mandate).toEqual(original.mandate)
    expect(h.current().assignments).toHaveLength(2)
    expect(h.localStarts).toHaveLength(1)
    expect(h.proxy.remote(h.current())).toBe(false)
    expect(h.proxy.list()[0]?.finished).toBe(true)
    const second = latestAssignment(h.current())!
    expect(second).toMatchObject({ executionTarget: 'local', continuation: { reviewId: review.id, instructions: decision.instructions } })
    expect(h.current().assignments[0]?.resultReviews?.[0]?.summary).toContain('Revision abc is repaired')
    expect(h.current().ended).toBeUndefined()
    h.engine.report(original.id, { state: 'ready', summary: 'Validated revision abc: all original checks passed.' })
    expect(h.current().ended).toBeUndefined()
    expect(latestAssignment(h.current())!.resultReviews?.at(-1)?.summary).toContain('Validated revision abc')
    h.accept()
    expect(h.current().ended?.outcome).toBe('completed')
    expect(h.current().assignments[0]?.resultReviews?.[0]?.decision?.kind).toBe('continue')
    expect(latestAssignment(h.current())!.resultReviews?.at(-1)?.decision?.kind).toBe('accept')
    await h.proxy.tick()
    expect(h.proxy.list()).toHaveLength(1)
  })

  it('creates a new fixed child binding for remaining work and preserves all earlier source material', async () => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed', summary: 'Partial repair revision abc.',
      ...(request.operation === 'stop' ? { executionStopped: true } : {}) }), {
      text: 'Repair and validate this exact revision.\n  Keep original spacing  ', scope: 'Repair and validation', assignment: 'Original instructions',
    })
    await h.proxy.tick()
    const original = h.current(), first = latestAssignment(original)!, review = first.resultReviews!.at(-1)!, binding = structuredClone(h.proxy.list()[0]!.request)
    const decision = { kind: 'continue' as const, summary: 'Validation remains.', instructions: 'Validate the repaired revision abc.', targetInstanceId: 'child' }
    await h.proxy.prepareReview(original.id, first.id, review.id)
    h.engine.resolveResultReview(original.id, first.id, review.id, decision)
    h.engine.resolveResultReview(original.id, first.id, review.id, decision)
    const rows = h.proxy.list(), next = rows.find(row => row.request.parentAssignmentId !== first.id)!
    expect(rows).toHaveLength(2)
    expect(rows.find(row => row.request.parentAssignmentId === first.id)!.request).toEqual(binding)
    expect(next.request.delegationId).not.toBe(binding.delegationId)
    expect(next.request.taskContext!.source).toEqual(binding.taskContext!.source)
    expect(next.request.taskContext!.assignment).toContain('Validate the repaired revision abc.')
    expect(next.request.taskContext!.assignment).toContain('Partial repair revision abc.')
    expect(next.request.tools).toEqual(binding.tools)
    expect(h.current().ended).toBeUndefined()
    await h.proxy.tick()
    h.accept()
    expect(h.current().ended?.outcome).toBe('completed')
  })

  it('keeps an abandoned local continuation open for the parent instead of dropping the original goal', async () => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed', ...(request.operation === 'stop' ? { executionStopped: true } : {}) }))
    await h.proxy.tick()
    const first = latestAssignment(h.current())!, review = first.resultReviews!.at(-1)!
    await h.proxy.prepareReview(h.current().id, first.id, review.id)
    h.engine.resolveResultReview(h.current().id, first.id, review.id,
      { kind: 'continue', summary: 'Validation remains.', instructions: 'Validate the exact repaired revision.' })
    h.engine.report(h.current().id, { state: 'dropped', summary: 'Validation was not performed.' })
    expect(h.current().ended).toBeUndefined()
    expect(latestAssignment(h.current())?.resultReviews?.at(-1)?.summary).toBe('Validation was not performed.')
  })

  it('returns a failed validation to the parent for remaining work without an invented human retry', async () => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed',
      ...(request.operation === 'stop' ? { executionStopped: true } : {}) }))
    await h.proxy.tick()
    const first = latestAssignment(h.current())!, review = first.resultReviews!.at(-1)!
    const decision = { kind: 'continue' as const, summary: 'Validation remains.', instructions: 'Validate the exact repaired revision.' }
    expect(() => h.engine.resolveResultReview(h.current().id, first.id, review.id, decision)).toThrow('not been verified stopped')
    await h.proxy.prepareReview(h.current().id, first.id, review.id)
    h.engine.resolveResultReview(h.current().id, first.id, review.id, decision)
    h.engine.report(h.current().id, { state: 'failed', summary: 'The repaired revision failed its original acceptance check.' })
    const second = latestAssignment(h.current())!, failure = second.resultReviews!.at(-1)!
    expect(second.report?.state).toBe('failed')
    expect(failure.summary).toContain('failed its original acceptance check')
    h.engine.resolveResultReview(h.current().id, second.id, failure.id,
      { kind: 'continue', summary: 'The existing repair needs correction to meet the original check.', instructions: 'Correct the failure and repeat the same acceptance check.' })
    expect(h.current().ended).toBeUndefined()
    expect(h.current().assignments).toHaveLength(3)
    expect(h.current().mandate.basis).toEqual({ via: 'listed' })
  })

  it('deduplicates review relays and immutable acceptance decisions', async () => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed' }))
    await h.proxy.tick(); await h.proxy.tick()
    const first = latestAssignment(h.current())!, review = first.resultReviews!.at(-1)!
    expect(first.resultReviews).toHaveLength(1)
    expect(h.reviews).toHaveLength(1)
    h.accept()
    h.engine.resolveResultReview(h.current().id, first.id, review.id, { kind: 'accept', summary: 'Original goal and current evidence verified.' })
    expect(h.current().assignments).toHaveLength(1)
    expect(() => h.engine.resolveResultReview(h.current().id, first.id, review.id, { kind: 'accept', summary: 'Different judgement' })).toThrow('different decision')
  })

  it.each(['input', 'stop', 'permissions', 'policy', 'freeze'] as const)('refuses an old review after a concurrent %s change', async change => {
    const h = fixture(async request => childSnapshot(request, { status: 'completed' }))
    await h.proxy.tick()
    const first = latestAssignment(h.current())!, review = first.resultReviews!.at(-1)!
    if (change === 'input') h.append('during-review', 'Also verify revision abc against the new requirement.')
    if (change === 'stop') h.engine.stopTicket(h.current().id)
    if (change === 'permissions') h.config.workerTools = []
    if (change === 'policy') h.policy.revalidate = () => false
    if (change === 'freeze') h.freeze(true)
    expect(() => h.engine.resolveResultReview(h.current().id, first.id, review.id, { kind: 'accept', summary: 'The old result suffices.' })).toThrow()
    expect(h.current().ended?.outcome).not.toBe('completed')
    expect(first.resultReviews![0]!.decision).toBeUndefined()
    expect(h.current().assignments).toHaveLength(1)
  })

  it('retains the complete parent source, accepted scope and original assignment through append and owner recovery', async () => {
    const sent: DelegationRequest[] = [], text = `  Requirement with literal spacing\n${'Detailed source material 甲乙丙\n'.repeat(3000)}\tFINAL: keep this detail  `
    const h = fixture(async request => { sent.push(structuredClone(request)); return childSnapshot(request) }, {
      text, scope: 'Inspect only the accepted section', assignment: 'Original executor instructions\n  preserve whitespace  ',
    })
    await h.proxy.tick()
    const context = sent[0]!.taskContext!
    expect(context).toMatchObject({ scope: 'Inspect only the accepted section', strength: 'explicit',
      assignment: 'Original executor instructions\n  preserve whitespace  ', source: { triggerId: 'original', kind: 'jarvis', text } })
    expect(sent[0]!.text).toBeUndefined()
    const recovered = delegationWithHostMaterials({ instanceId: 'parent', workerTools: ['read', 'write'], delegationTargets: [
      { instanceId: 'child', organizationName: 'Child', description: 'Bounded reader', tools: ['read'] },
    ] }, h.store, h.engine, async request => { sent.push(structuredClone(request)); return childSnapshot(request, { receipts: { [request.commandId]: 'applied' } }) })
    const appended = `  ${'补充细节'.repeat(7000)}\nEnd unchanged  `
    h.append('after-recovery', appended); await recovered.tick()
    expect(sent.at(-1)).toMatchObject({ operation: 'append', text: appended, tools: ['read'], taskContext: context })
    expect(DelegationRequestSchema.parse(sent.at(-1)).text).toBe(appended)
    expect(sent.at(-1)!.taskContext!.source.text).toBe(text)
  })

  it('rejects changed task material and capabilities on a persisted child binding before preparation', async () => {
    const parent = fixture(async request => childSnapshot(request), { text: '  source\nkeep original  ', scope: 'Read only', assignment: 'Original assignment' })
    const request = parent.proxy.list()[0]!.request
    const directory = mkdtempSync(join(tmpdir(), 'process-delegation-context-')), store = new Store(join(directory, 'core.sqlite'))
    opened.push({ directory, store })
    const prepare = vi.fn(async () => ({ status: 'complete' as const, text: 'Prepared' })), cancel = vi.fn(async () => {})
    let ingress = new InboundDelegations({ instanceId: 'child', allowedParents: ['parent'], workerTools: ['read', 'write'] }, store, parent.engine, { prepare, cancel })
    await ingress.receive({ sourceInstanceId: 'parent', request })
    ingress = new InboundDelegations({ instanceId: 'child', allowedParents: ['parent'], workerTools: ['read', 'write'] }, store, parent.engine, { prepare, cancel })
    expect(await ingress.receive({ sourceInstanceId: 'parent', request: { ...request, operation: 'query', commandId: 'query', text: undefined } })).toMatchObject({ status: 'pending' })
    await expect(ingress.receive({ sourceInstanceId: 'parent', request: { ...request, operation: 'query', commandId: 'query', text: undefined,
      taskContext: { ...request.taskContext!, source: { ...request.taskContext!.source, text: request.taskContext!.source.text.trim() } } } })).rejects.toThrow('identity or permission conflict')
    await expect(ingress.receive({ sourceInstanceId: 'parent', request: { ...request, operation: 'query', commandId: 'query', tools: ['read', 'write'] } })).rejects.toThrow('identity or permission conflict')
    const card = delegationTaskCard({ ...parent.store.triggers.get('original')!, source: 'delegation', meta: { taskContext: request.taskContext }, id: 'child-trigger' })
    expect(card).toMatchObject({ parent_scope: 'Read only', original_source: { chars: request.taskContext!.source.text.length, read: 'delegation/child-trigger/source' } })
    expect(prepare).not.toHaveBeenCalled()
  })

  it.each(['conflict', 'denied', 'unavailable', 'ignored'] as const)
    ('keeps the parent actionable when its latest input was %s by an already completed child', async receipt => {
      const h = fixture(async request => childSnapshot(request, { status: 'completed',
        receipts: request.operation === 'append' ? { [request.commandId]: receipt } : {} }))
      const input = h.append('latest')
      await h.proxy.tick()
      const ticket = h.current()
      expect(ticket.ended).toBeUndefined()
      expect(latestAssignment(ticket)!.report?.state).toBe('blocked')
      expect(ticket.delivery?.error).toContain(`Child rejected append: ${receipt}`)
      expect(ticket.undelivered).toContain(input.id)
      expect(h.proxy.list()[0]!.finished).not.toBe(true)
    })

  it('forwards a requirement committed during a query before accepting the returned completed result', async () => {
    const queried = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const sent: DelegationRequest[] = [], receipts: DelegationSnapshot['receipts'] = {}
    let holdQuery = true, admit = false
    const h = fixture(async request => {
      sent.push(request)
      if (request.operation === 'query' && holdQuery) { queried.resolve(); await release.promise; holdQuery = false }
      if (request.operation === 'append') receipts[request.commandId] = admit ? 'applied' : 'pending'
      return childSnapshot(request, { status: 'completed', receipts: { ...receipts } })
    })
    const polling = h.proxy.tick()
    await queried.promise
    const input = h.append('during-query')
    release.resolve(); await polling
    expect(sent.filter(request => request.operation === 'append').map(request => request.text)).toEqual(['read requirement during-query'])
    expect(h.current().ended).toBeUndefined()
    expect(h.current().undelivered).toContain(input.id)
    admit = true
    await h.proxy.tick()
    expect(h.current().ended).toBeUndefined()
    h.accept()
    expect(h.current().ended?.outcome).toBe('completed')
    expect(h.current().undelivered).not.toContain(input.id)
  })

  it('fences completion against a requirement committed while the previous control acknowledgement was in flight', async () => {
    const delivering = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const sent: DelegationRequest[] = [], receipts: DelegationSnapshot['receipts'] = {}
    let waitFirst = true
    const h = fixture(async request => {
      sent.push(request)
      if (request.operation === 'append') {
        if (waitFirst) { waitFirst = false; delivering.resolve(); await release.promise }
        receipts[request.commandId] = 'applied'
      }
      return childSnapshot(request, { status: request.operation === 'query' && !Object.keys(receipts).length ? 'running' : 'completed', receipts: { ...receipts } })
    })
    const first = h.append('first'), polling = h.proxy.tick()
    await delivering.promise
    const late = h.append('during-control')
    release.resolve(); await polling
    expect(h.current().ended).toBeUndefined()
    expect(h.current().undelivered).not.toContain(first.id)
    expect(h.current().undelivered).toContain(late.id)
    expect(sent.filter(request => request.operation === 'append')).toHaveLength(1)
    expect(Object.values(h.proxy.list()[0]!.commands).some(command => command.inputId === late.id)).toBe(true)
    await h.proxy.tick()
    expect(sent.filter(request => request.operation === 'append').map(request => request.text)).toEqual([
      'read requirement first', 'read requirement during-control',
    ])
    expect(h.current().ended).toBeUndefined()
    h.accept()
    expect(h.current().ended?.outcome).toBe('completed')
  })

  it('does not create child work after a parent stop committed during a missing-child query', async () => {
    const queried = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const sent: DelegationRequest[] = []
    const h = fixture(async request => {
      sent.push(request)
      if (request.operation === 'query') { queried.resolve(); await release.promise }
      return childSnapshot(request, { status: request.operation === 'query' ? 'missing' : 'stopped', ticketId: undefined, assignmentId: undefined })
    })
    const polling = h.proxy.tick()
    await queried.promise
    h.engine.stopTicket(h.current().id)
    release.resolve(); await polling
    expect(sent.map(request => request.operation)).toEqual(['query'])
    expect(h.current().ended?.outcome).toBe('stopped')
    expect(h.proxy.list()[0]!.finished).toBe(true)
  })

  it('surfaces transport failure, backs off without submitting again and recovers an unchanged child state', async () => {
    let time = Date.UTC(2026, 10, 15), disconnected = false
    const now = vi.spyOn(Date, 'now').mockImplementation(() => time), sent: DelegationRequest[] = []
    const h = fixture(async request => {
      sent.push(request)
      if (disconnected) throw new Error('Child IPC disconnected')
      return childSnapshot(request, { status: 'running', summary: 'Same child still executing' })
    })
    try {
      await h.proxy.tick()
      expect(latestAssignment(h.current())!.report?.state).toBe('waiting')
      expect(latestAssignment(h.current())!.execution?.lastWorkerReport).toBeNull()
      disconnected = true; time += 250
      await h.proxy.tick()
      expect(latestAssignment(h.current())!.report?.state).toBe('blocked')
      expect(latestAssignment(h.current())!.execution?.lastWorkerReport).toBeNull()
      expect(h.current().ended).toBeUndefined()
      expect(h.proxy.list()[0]!.error).toContain('Child IPC disconnected')
      const attempts = sent.length
      await h.proxy.tick()
      expect(sent).toHaveLength(attempts)
      disconnected = false; time += 1001
      await h.proxy.tick()
      expect(latestAssignment(h.current())!.report?.state).toBe('waiting')
      expect(latestAssignment(h.current())!.execution?.lastWorkerReport).toBeNull()
      expect(h.proxy.list()[0]!.error).toBeUndefined()
      expect(h.proxy.list()[0]!.retryAt).toBeUndefined()
      expect(sent.map(request => request.operation)).toEqual(['query', 'query', 'query'])
      expect(new Set(sent.map(request => request.delegationId)).size).toBe(1)
      expect(new Set(sent.map(request => request.parentAssignmentId)).size).toBe(1)
    } finally { now.mockRestore() }
  })

  it.each(['blocked', 'failed'] as const)('restages identical %s evidence only once after a pending append is applied', async status => {
    const receipts: DelegationSnapshot['receipts'] = {}
    let applied = false
    const h = fixture(async request => {
      if (request.operation === 'append') receipts[request.commandId] = applied ? 'applied' : 'pending'
      return childSnapshot(request, { status: request.operation === 'stop' ? 'stopped' : status,
        summary: 'The operation still requires credentials.',
        executionStopped: request.operation === 'stop', receipts: { ...receipts } })
    })
    await h.proxy.tick()
    const first = latestAssignment(h.current())!, original = first.resultReviews!.at(-1)!
    const input = h.append('new-credentials')
    await h.proxy.tick()
    expect(h.current().undelivered).toContain(input.id)
    expect(h.reviews).toEqual([original.id])
    applied = true
    await h.proxy.tick()
    const ticket = h.current(), current = latestAssignment(ticket)!, refreshed = current.resultReviews!.at(-1)!
    expect(ticket.undelivered).not.toContain(input.id)
    expect(refreshed.evidenceRef).toBe(original.evidenceRef)
    expect(refreshed.contextRef).not.toBe(original.contextRef)
    expect(current.report!.at > current.deliveredAt!).toBe(true)
    expect(current.report!.summary).toBe(refreshed.summary)
    await h.proxy.tick()
    expect(latestAssignment(h.current())!.report).toEqual(current.report)
    expect(h.reviews).toEqual([original.id, refreshed.id])
    const decision = { kind: 'continue' as const, summary: 'The supplied credentials did not work.', instructions: 'Verify access locally.' }
    expect(() => h.engine.resolveResultReview(ticket.id, current.id, original.id, decision)).toThrow('stale')
    await h.proxy.prepareReview(ticket.id, current.id, refreshed.id)
    h.engine.resolveResultReview(ticket.id, current.id, refreshed.id, decision)
    expect(latestAssignment(h.current())!.continuation?.reviewId).toBe(refreshed.id)
  })

  it('recovers a completed result with a fresh review after a failed query without reviving the old decision', async () => {
    let time = Date.UTC(2026, 10, 15), disconnected = false
    const now = vi.spyOn(Date, 'now').mockImplementation(() => time)
    const h = fixture(async request => {
      if (disconnected) throw new Error('Completed child temporarily disconnected')
      return childSnapshot(request, { status: 'completed' })
    })
    try {
      await h.proxy.tick()
      const assignment = latestAssignment(h.current())!, review = assignment.resultReviews!.at(-1)!
      const decide = () => h.engine.resolveResultReview(h.current().id, assignment.id, review.id,
        { kind: 'accept', summary: 'The original completed evidence satisfies the goal.' })
      h.loseSubmitReceipt()
      disconnected = true; await h.proxy.tick()
      expect(latestAssignment(h.current())!.report?.summary).toContain('connection or command outcome is unavailable')
      expect(decide).toThrow()
      disconnected = false; time += 1001
      await h.proxy.tick(); await h.proxy.tick()
      const recovered = latestAssignment(h.current())!.resultReviews!.at(-1)!
      expect(h.proxy.list()[0]!.error).toBeUndefined()
      expect(recovered.evidenceRef).toBe(review.evidenceRef)
      expect(latestAssignment(h.current())!.report?.summary).toBe(recovered.summary)
      expect(recovered.id).not.toBe(review.id)
      expect(h.reviews).toEqual([review.id, recovered.id])
      expect(decide).toThrow('stale')
      h.accept()
      expect(h.current().ended?.outcome).toBe('completed')
    } finally { now.mockRestore() }
  })

  it('does not revive an earlier review when previously reviewed evidence returns after a newer result', async () => {
    let summary = 'Verified result A'
    const h = fixture(async request => childSnapshot(request, { status: 'completed', summary }))
    await h.proxy.tick()
    const assignment = latestAssignment(h.current())!, original = assignment.resultReviews!.at(-1)!
    h.loseSubmitReceipt()
    summary = 'Verified result B'; await h.proxy.tick()
    const intermediate = latestAssignment(h.current())!.resultReviews!.at(-1)!
    h.loseSubmitReceipt()
    summary = 'Verified result A'; await h.proxy.tick(); await h.proxy.tick()
    const current = latestAssignment(h.current())!.resultReviews!.at(-1)!
    expect(current.evidenceRef).toBe(original.evidenceRef)
    expect(current.summary).toBe(original.summary)
    expect(current.id).not.toBe(original.id)
    expect(h.reviews).toEqual([original.id, intermediate.id, current.id])
    expect(() => h.engine.resolveResultReview(h.current().id, assignment.id, original.id,
      { kind: 'accept', summary: 'A judgement made before the newer result' })).toThrow('stale')
    h.accept()
    expect(h.current().ended?.outcome).toBe('completed')
  })

  it.each(['report', 'input'] as const)('refuses acceptance when a newer %s supersedes the recovered result review', async change => {
    let disconnected = false, time = Date.UTC(2026, 10, 15)
    const now = vi.spyOn(Date, 'now').mockImplementation(() => time)
    const h = fixture(async request => {
      if (disconnected) throw new Error('Temporary child connection loss')
      return childSnapshot(request, { status: 'completed' })
    })
    try {
      await h.proxy.tick(); disconnected = true; await h.proxy.tick()
      disconnected = false; time += 1001; await h.proxy.tick()
      const assignment = latestAssignment(h.current())!, review = assignment.resultReviews!.at(-1)!
      if (change === 'report') h.engine.report(h.current().id, { state: 'blocked', summary: 'A newer executor observation requires validation.' })
      else h.append('after-reconnect', 'Verify the additional original-scope acceptance condition.')
      expect(() => h.engine.resolveResultReview(h.current().id, assignment.id, review.id,
        { kind: 'accept', summary: 'The older recovered result is sufficient.' })).toThrow(change === 'report' ? 'superseded' : 'stale')
      expect(h.current().ended).toBeUndefined()
      expect(h.current().assignments).toHaveLength(1)
      expect(latestAssignment(h.current())!.resultReviews!.at(-1)!.decision).toBeUndefined()
    } finally { now.mockRestore() }
  })

  async function answerPair() {
    const childDir = mkdtempSync(join(tmpdir(), 'process-delegation-answer-race-')), childStore = new Store(join(childDir, 'core.sqlite'))
    opened.push({ directory: childDir, store: childStore })
    let childClock = 0, childIngress!: InboundDelegations
    const childPolicy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
      gate: trigger => {
        const auth = childIngress.authorize(trigger)
        return auth ? { admissible: true, strength: 'explicit', basis: { via: 'delegation', delegation: auth } } : { admissible: false, reason: 'unauthorized' }
      },
      revalidate: mandate => childIngress.revalidate(mandate), admitsInferred: () => false }
    const childTriggers: string[] = []
    const childEngine = new Engine({ repo: childStore, policy: () => childPolicy, scope: { scope: () => ({ listened: true, observed: false }) },
      assessor: { request: candidate => { for (const t of candidate.triggers) childTriggers.push(t.id) }, release: vi.fn() },
      outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
      executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      delegation: { authorize: trigger => childIngress.authorize(trigger), revalidate: mandate => childIngress.revalidate(mandate) },
      prepareTicket: ticket => ({ ...ticket, execution: { name: 'child-work', directory: childDir, assignment: 'Fix mic icon' } }),
      now: () => new Date(Date.UTC(2026, 11, 14, 15, 20, childClock++)).toISOString() })
    childIngress = new InboundDelegations({ instanceId: 'child', allowedParents: ['parent'], workerTools: ['read'] }, childStore, childEngine, {
      prepare: async (id, _text, inv) => { childIngress.prepare(id, 'Prepared child summary', inv); return { status: 'complete', text: 'Prepared' } },
      cancel: async () => {},
    })

    const receive = (request: DelegationRequest) => childIngress.receive({ sourceInstanceId: 'parent', request })
    const send = vi.fn(receive)
    const parent = fixture(send, { text: 'ai助手的输入框录音图标位置跳动', scope: '修复录音图标位置跳动', assignment: '排查并修复' })
    expect(parent.store.db.location()).not.toBe(childStore.db.location())
    await parent.proxy.tick()
    childIngress.tick()
    await childIngress.idle(parent.proxy.list()[0]!.request.delegationId)
    childEngine.evaluateDue()
    expect(childTriggers.length).toBe(1)
    const accepted = childEngine.decide(childTriggers[0]!, { kind: 'accept', title: 'Child task', scope: '修复录音图标位置跳动', reason: 'delegated' })
    const childTicketId = accepted.ticketId!
    const child = () => childStore.tickets.get(childTicketId)!
    const deliver = () => childEngine.inputsDelivered(childTicketId, latestAssignment(child())!.id, child().undelivered)
    const ask = async () => {
      childEngine.assignmentStarted(childTicketId, latestAssignment(child())!.id)
      deliver()
      childEngine.report(childTicketId, { state: 'blocked', summary: 'Need input', question: 'Which file?' })
      await parent.proxy.tick()
      expect(parent.current().attention?.question).toBe('Which file?')
      send.mockClear()
      await parent.proxy.tick()
      expect(send).not.toHaveBeenCalled()
    }
    return { parent, childEngine, childStore, childIngress, childTriggers, childTicketId, child, send, receive, ask, deliver }
  }

  it('wakes a mapped question on capability changes, including direct grant writes and changes during IPC', async () => {
    const { parent, ask, send, receive, childIngress } = await answerPair()
    try {
      await ask()
      const { store, proxy, config } = parent
      const name = store.keys('process-delegation:target-grant:')[0]!
      const grant = store.get<{ tools: string[] }>(name)!
      store.atomic(() => proxy.narrowCapabilities([], config.delegationTargets))
      expect(store.get(name)).toMatchObject({ tools: [] })
      await proxy.tick()
      await proxy.tick()
      expect(send).toHaveBeenCalledTimes(1)
      store.set(name, { ...grant, tools: [] })
      send.mockImplementationOnce(async request => {
        const result = await receive(request)
        store.delete(name)
        return result
      })
      await proxy.tick()
      await proxy.tick()
      expect(send).toHaveBeenCalledTimes(3)
      // A legacy binding might no longer have a grant row to update.
      proxy.narrowCapabilities([], config.delegationTargets)
      await proxy.tick()
      await proxy.tick()
      expect(send.mock.calls.map(([r]) => r.operation)).toEqual(['query', 'query', 'query', 'query'])
    } finally { await childIngress.close() }
  })

  it('observes an independent same-text question change at three seconds and rotates the parent identity', async () => {
    const { parent, ask, send, childEngine, childTicketId, childIngress, child } = await answerPair()
    const now = vi.spyOn(Date, 'now').mockReturnValue(5000)
    try {
      await ask()
      const old = parent.current().attention!
      childEngine.report(childTicketId, { state: 'blocked', summary: 'Need input', question: old.question, questionBinding: 'second' })
      now.mockReturnValue(7999)
      await parent.proxy.tick()
      expect(send).not.toHaveBeenCalled()
      now.mockReturnValue(8000)
      await parent.proxy.tick()
      expect(send).toHaveBeenCalledTimes(1)
      expect(parent.current().attention!.id).not.toBe(old.id)
      expect(parent.proxy.list()[0]!.question).toEqual({ parentId: parent.current().attention!.id, childId: child().attention!.id })
      await parent.proxy.tick()
      expect(send).toHaveBeenCalledTimes(1)
    } finally { now.mockRestore(); await childIngress.close() }
  })

  it.each(['stopped', 'completed', 'failed', 'cleared', 'replaced', 'retried'] as const)(
    'reconciles an obsolete answer before sending when the independent child is %s', async change => {
      const { parent, ask, send, childEngine, childTicketId, childIngress, child, childTriggers, deliver } = await answerPair()
      try {
        await ask()
        const old = parent.current().attention!, oldChild = child().attention!
        if (change === 'stopped') childEngine.stopTicket(childTicketId, 'Stopped independently')
        if (change === 'completed') childEngine.report(childTicketId, { state: 'ready', summary: 'Finished independently' })
        if (change === 'failed') childEngine.report(childTicketId, { state: 'failed', summary: 'Failed independently' })
        if (change === 'cleared') childEngine.report(childTicketId, { state: 'progress', summary: 'Resuming', question: null })
        if (change === 'replaced') childEngine.report(childTicketId, { state: 'blocked', summary: 'Need location', question: 'Which folder?' })
        if (change === 'retried') {
          const retry = childEngine.retryTicket(childTicketId)
          childEngine.assignmentStarted(childTicketId, latestAssignment(retry)!.id)
          expect(child().attention!.id).toBe(oldChild.id)
        }
        const stale = parent.append('old-answer', 'marker.txt', 'answer')
        await parent.proxy.tick()
        expect(send.mock.calls.map(([r]) => r.operation)).toEqual(['query'])
        const row = parent.proxy.list()[0]!, ticket = parent.current()
        expect(row.snapshot?.status).toBe(change === 'cleared' ? 'running' : ['retried', 'replaced'].includes(change) ? 'blocked' : change)
        expect(row.error).toBeUndefined()
        expect(ticket.delivery).toBeUndefined()
        expect(ticket.undelivered).toEqual([])
        const original = ticket.inputs.find(input => input.id === stale.id)!
        expect(original.kind === 'trigger' && original.readAt).toBeNull()
        expect(original.kind === 'trigger' && original.deliveredTo).toBeUndefined()
        expect(parent.engine.commandReceipt('old-answer')?.consumption).toMatchObject({ outcome: 'applied', attentionId: old.id })
        expect(Object.values(row.commands).find(c => c.inputId === stale.id)).toMatchObject({ settled: true, superseded: true })
        if (change !== 'replaced' && change !== 'retried') {
          expect(row.question).toBeUndefined()
          expect(ticket.attention).toBeUndefined()
          if (change === 'completed') expect(() => parent.accept()).toThrow(/Unconsumed/)
          await parent.proxy.tick()
          expect(parent.current().delivery).toBeUndefined()
          expect(send.mock.calls.some(([r]) => r.operation === 'answer')).toBe(false)
          return
        }
        expect(ticket.attention!.id).not.toBe(old.id)
        expect(ticket.attention!.answeredBy).toBeUndefined()
        expect(row.question).toEqual({ parentId: ticket.attention!.id, childId: child().attention!.id })
        const answer = parent.append('current-answer', 'src', 'answer')
        await parent.proxy.tick()
        childEngine.evaluateDue()
        childEngine.attach(childTicketId, childTriggers[1]!)
        await parent.proxy.tick()
        expect(parent.current().undelivered).toEqual([answer.id])
        deliver()
        childEngine.report(childTicketId, { state: 'ready', summary: 'Used the new choice' })
        await parent.proxy.tick()
        const answers = send.mock.calls.map(([r]) => r).filter(r => r.operation === 'answer')
        expect(answers).toMatchObject([{ text: 'src', questionId: row.question!.childId }])
        expect(parent.current().undelivered).toEqual([])
        expect(parent.current().delivery).toBeUndefined()
        expect(parent.accept().ended?.outcome).toBe('completed')
      } finally { await childIngress.close() }
    })

  it.each(['targetEnded', 'attentionChangedOrAnswered'] as const)(
    'reconciles a real %s conflict after the query without replaying the answer or losing other inputs', async reason => {
      const { parent, ask, send, receive, childEngine, childTicketId, childIngress, childStore } = await answerPair()
      try {
        await ask()
        const answer = parent.append('racing-answer', 'marker.txt', 'answer')
        send.mockImplementation(async request => {
          if (request.operation !== 'answer') return receive(request)
          if (reason === 'targetEnded') childEngine.stopTicket(childTicketId, 'Concurrent stop')
          else childEngine.report(childTicketId, { state: 'blocked', summary: 'Changed', question: 'Which folder?' })
          const pending = await receive(request)
          const trigger = childStore.triggers.byCommand('delegation', request.commandId)!
          expect(() => childEngine.attach(childTicketId, trigger.id)).toThrow()
          expect(childEngine.commandReceipt(trigger.id)?.consumption).toMatchObject({ outcome: 'conflict', reason })
          return reason === 'targetEnded' ? pending : receive(send.mock.calls[0]![0])
        })
        await parent.proxy.tick()
        const sent = send.mock.calls.map(([r]) => r).find(r => r.operation === 'answer')!
        expect(parent.proxy.list()[0]!.error).toBeUndefined()
        if (reason === 'targetEnded') expect(parent.current().undelivered).toContain(answer.id)
        const extra = parent.append('other-input', 'An independent requirement')
        parent.freeze(true)
        await parent.proxy.tick()
        await parent.proxy.tick()
        const binding = parent.proxy.list()[0]!
        expect(binding.snapshot!.receipts[sent.commandId]).toBe('conflict')
        expect(binding.commands[sent.commandId]).toMatchObject({ settled: true, superseded: true })
        expect(send.mock.calls.filter(([r]) => r.operation === 'answer')).toHaveLength(1)
        expect(parent.current().delivery).toBeUndefined()
        expect(parent.current().undelivered).toEqual([extra.id])
        expect(binding.error).toBeUndefined()
        expect(parent.current().attention?.question).toBe(reason === 'targetEnded' ? undefined : 'Which folder?')
      } finally { await childIngress.close() }
    })

  it('checks the response to an earlier append before dispatching an answer from the same batch', async () => {
    const { parent, ask, receive, send, childEngine, childTicketId, childIngress } = await answerPair()
    try {
      await ask()
      const extra = parent.append('append-first')
      const stale = parent.append('old-answer', 'marker.txt', 'answer')
      send.mockImplementation(request => {
        if (request.operation === 'append') childEngine.report(childTicketId, { state: 'blocked', summary: 'Updated', question: 'Which directory?' })
        return receive(request)
      })
      await parent.proxy.tick()
      expect(send.mock.calls.map(([r]) => r.operation)).toEqual(['query', 'append'])
      expect(parent.current().undelivered).toEqual([extra.id])
      expect(parent.current().attention?.question).toBe('Which directory?')
      expect(parent.current().delivery).toBeUndefined()
      const commands = Object.values(parent.proxy.list()[0]!.commands)
      expect(commands.find(c => c.inputId === stale.id)).toMatchObject({ settled: true, superseded: true })
      expect(commands.find(c => c.inputId === extra.id)?.settled).toBeFalsy()
    } finally { await childIngress.close() }
  })

  it.each(['conflict', 'denied'] as const)('reconciles a durable %s receipt after owner restart without masking authorization failures', async outcome => {
    const { parent, ask, send, childEngine, childTicketId, childIngress, childStore } = await answerPair()
    try {
      await ask()
      const input = parent.append('racing-answer', 'marker.txt', 'answer')
      await parent.proxy.tick()
      const sent = send.mock.calls.map(([r]) => r).find(r => r.operation === 'answer')!
      const trigger = childStore.triggers.byCommand('delegation', sent.commandId)!
      childEngine.report(childTicketId, { state: 'blocked', summary: 'Changed', question: 'Which directory?' })
      const parents = childIngress['config'].allowedParents
      try {
        if (outcome === 'denied') childIngress['config'].allowedParents = []
        expect(() => childEngine.attach(childTicketId, trigger.id)).toThrow()
      } finally { childIngress['config'].allowedParents = parents }
      expect(childEngine.commandReceipt(trigger.id)?.consumption?.outcome).toBe(outcome)
      if (outcome === 'conflict') {
        // Reproduce the pre-fix parent record, including its genuine final child receipt.
        const row = parent.proxy.list()[0]!
        row.snapshot = childIngress.list()[0]!
        Object.assign(row.commands[sent.commandId]!, { settled: true, rejected: true })
        parent.store.set(parent.store.keys('process-delegation:out:')[0]!, row)
        parent.engine.deliveryFailed(parent.current().id, row.request.parentAssignmentId, 'Child rejected answer: conflict')
      }
      const restarted = delegationWithHostMaterials(parent.config, parent.store, parent.engine, send)
      await restarted.tick()
      await restarted.tick()
      const binding = restarted.list()[0]!, command = binding.commands[sent.commandId]!
      expect(send.mock.calls.filter(([r]) => r.operation === 'answer')).toHaveLength(1)
      expect(binding.snapshot!.receipts[sent.commandId]).toBe(outcome)
      expect(binding.error).toBeUndefined()
      expect(parent.current().attention?.question).toBe('Which directory?')
      if (outcome === 'conflict') {
        expect(command.superseded).toBe(true)
        expect(parent.current().delivery).toBeUndefined()
        expect(parent.current().undelivered).toEqual([])
      } else {
        expect(command.rejected).toBe(true)
        expect(command.superseded).toBeUndefined()
        expect(parent.current().delivery?.error).toBe('Child rejected answer: denied')
        expect(parent.current().undelivered).toEqual([input.id])
      }
    } finally { await childIngress.close() }
  })

  it.each([false, true])('keeps pre-answer reports stale and distinguishes final failure before delivery (%s)', async beforeDelivery => {
    const { parent, childEngine, childStore, childIngress, childTriggers, childTicketId } = await answerPair()
    try {
      if (beforeDelivery) {
        await parent.proxy.tick()
        const extra = parent.append('early-append', 'Verify the additional request')
        await parent.proxy.tick()
        childEngine.evaluateDue()
        childEngine.attach(childTicketId, childTriggers[1]!)
        await parent.proxy.tick()
        expect(parent.current().undelivered).toContain(extra.id)
        const failed = childEngine.report(childTicketId, { state: 'failed', summary: 'Handoff was revoked' })
        expect(childIngress.list()[0]?.status).toBe('running')
        const assignment = latestAssignment(failed)!
        assignment.report!.undeliveredAtFailure = [...failed.undelivered]
        childStore.tickets.save(failed)
        expect(childIngress.list()[0]).toMatchObject({ status: 'failed',
          launchFailure: { assignmentId: assignment.id, inputIds: failed.undelivered } })
        await parent.proxy.tick()
        await parent.proxy.tick()
        expect(parent.reviews).toHaveLength(1)
        expect(() => parent.accept()).toThrow()
        expect(childStore.tickets.get(childTicketId)!.undelivered).toEqual(failed.undelivered)
        expect(parent.current().undelivered).toContain(extra.id)
        const unconsumed = parent.current().inputs.find(input => input.id === extra.id)!
        expect(unconsumed.kind === 'trigger' && unconsumed.readAt).toBeFalsy()
        return
      }
      childEngine.assignmentStarted(childTicketId, childStore.tickets.get(childTicketId)!.assignments[0]!.id)

      // Child worker reports blocked with a human question
      childEngine.report(childTicketId, { state: 'blocked', summary: 'v0.1 draft ready, awaiting side choice', question: '固定在右侧还是左侧？' })
      await parent.proxy.tick()
      expect(parent.current().attention?.question).toBe('固定在右侧还是左侧？')
      expect(parent.reviews).toEqual([])

      // Parent attaches user's answer and polls child while child Router has received it and attached it, before child Worker emits a new report
      const answerTrigger: Trigger = {
        id: 'user-answer-1', source: 'jarvis', threads: [{ source: 'jarvis', id: 'user-answer-1' }], actor: { source: 'jarvis', id: 'user' },
        human: true, addressed: 'direct', at: '2026-12-14T15:33:05.000Z', text: '固定在右侧', meta: {},
        dispatch: { commandId: 'cmd:user-answer-1', payloadHash: 'hash:ans1', operation: 'answer', expectedInitialRecipients: [],
          targetTicketId: parent.current().id, controlPrecondition: { mandateDecisionId: parent.current().decisionId },
          attentionId: parent.current().attention!.id },
      }
      parent.engine.receive(answerTrigger)
      parent.engine.attach(parent.current().id, answerTrigger.id)
      await parent.proxy.tick()
      childEngine.evaluateDue()
      expect(childTriggers.length).toBe(2)
      childEngine.attach(childTicketId, childTriggers[1]!)

      // Even after child worker marks input delivered (while still thinking before next report), child snapshot must be running with no stale blocked summary or premature review
      const childTicket = childStore.tickets.get(childTicketId)!
      childEngine.inputsDelivered(childTicketId, childTicket.assignments[0]!.id, [...childTicket.undelivered])
      const midSnapshot = childIngress.list()[0]!
      expect(midSnapshot.status).toBe('running')
      expect(midSnapshot.question).toBeUndefined()
      expect(midSnapshot.summary).toBeUndefined()

      await parent.proxy.tick()
      expect(parent.reviews).toEqual([])
      expect(latestAssignment(parent.current())?.report?.state).toBe('waiting')
      expect(parent.current().ended).toBeUndefined()
    } finally {
      await childIngress.close()
    }
  })

  it('suppresses worker_attention and ended worker_report relays on channel-less delegated tickets while keeping relays on channel tickets', () => {
    const delegatedTicket: Ticket = {
      id: 't-del', title: 'Delegated analysis', decisionId: 'd-del',
      mandate: { strength: 'explicit', policyVersion: 'v1', actor: { source: 'delegation', id: 'parent' }, scope: 'bounded',
        basis: { via: 'delegation', delegation: { delegationId: 'del-1', parentInstanceId: 'parent', parentTicketId: 'pt-1',
          parentAssignmentId: 'pa-1', parentDecisionId: 'pd-1', tools: ['read'] } } },
      channels: [], attention: { id: 'att-1', question: 'Left or right?' },
      assignments: [{ id: 'a-1', state: 'running', createdAt: '2026-12-14T15:23:00Z', report: { state: 'blocked', summary: 'draft', at: '2026-12-14T15:24:00Z' } }],
      inputs: [], undelivered: [], createdAt: '2026-12-14T15:23:00Z', updatedAt: '2026-12-14T15:24:00Z',
      origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
    }
    expect(reportRelay(delegatedTicket, { state: 'blocked', summary: 'draft', question: 'Left or right?' })).toBeUndefined()
    const endedDelegated: Ticket = { ...delegatedTicket, attention: undefined, ended: { at: '2026-12-14T15:25:00Z', by: 'executor', outcome: 'completed' } }
    expect(reportRelay(endedDelegated, { state: 'ready', summary: 'done' })).toBeUndefined()

    const channelTicket: Ticket = { ...delegatedTicket, mandate: { ...delegatedTicket.mandate, basis: { via: 'listed' } },
      channels: [{ source: 'jarvis', thread: 'th-1', address: { workRef: 'JW-1' } }] }
    expect(reportRelay(channelTicket, { state: 'blocked', summary: 'draft', question: 'Left or right?' })?.text).toContain('"kind":"worker_attention"')
  })

  it('continues syncing new child questions and blocked reports after an earlier control command is rejected by the child', async () => {
    let phase: 'q1' | 'rejected-q2' = 'q1'
    const receipts: DelegationSnapshot['receipts'] = {}
    const h = fixture(async request => {
      if (request.operation === 'append') {
        receipts[request.commandId] = 'conflict'
        phase = 'rejected-q2'
      }
      return phase === 'q1'
        ? childSnapshot(request, { status: 'blocked', summary: 'Awaiting initial choice', question: { id: 'att-1', text: 'First question?' }, receipts: { ...receipts } })
        : childSnapshot(request, { status: 'blocked', summary: 'Updated question after conflict', question: { id: 'att-2', text: 'Replacement question?' }, receipts: { ...receipts } })
    })
    await h.proxy.tick()
    expect(h.current().attention?.question).toBe('First question?')

    h.append('conflicting-append', 'Additional note while question changed')
    await h.proxy.tick()
    await h.proxy.tick()
    expect(h.current().delivery?.error).toContain('Child rejected append: conflict')
    expect(h.current().attention?.question).toBe('Replacement question?')
  })
})

it('uses only the original parent grant when the outgoing index is replaced, missing, rolled back or updated by another connection', () => {
  const h = fixture(async request => childSnapshot(request)), { store, proxy } = h
  const original = proxy.list()[0]!, id = original.request.parentTicketId
  const name = store.keys('process-delegation:out:')[0]!
  const url = '/jarvis/api/system/child/artifacts/child-ticket/file.txt'
  const artifact = { instanceId: 'child', ticketId: 'child-ticket', title: 'File', url, downloadUrl: url + '?download=1' }
  const delivered = { ...original, snapshot: childSnapshot(original.request, { artifacts: [artifact] }) }
  store.set(name, delivered)
  const assertCurrent = () => {
    expect(proxy.artifacts(id)).toEqual([artifact])
    expect(proxy.artifacts('other')).toEqual([])
  }
  assertCurrent()
  store.db.exec('DROP INDEX process_delegation_parent_v1; CREATE INDEX process_delegation_parent_v1 ON kv(key) WHERE 0')
  assertCurrent()
  expect(store.db.prepare("SELECT sql FROM sqlite_schema WHERE name='process_delegation_parent_v1'").get()?.sql).toContain('parentTicketId')
  store.db.exec('DROP INDEX process_delegation_parent_v1')
  assertCurrent()
  const scan = vi.spyOn(store, 'keys')
  expect(() => store.atomic(() => {
    store.delete(name)
    expect(proxy.artifacts(id)).toEqual([])
    throw new Error('rollback')
  })).toThrow('rollback')
  assertCurrent()
  const writer = new DatabaseSync(join(opened.at(-1)!.directory, 'core.sqlite'))
  try {
    writer.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify(original), name)
    expect(proxy.artifacts(id)).toEqual([])
    writer.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify(delivered), name)
    assertCurrent()
    expect(scan).not.toHaveBeenCalled()
  } finally { writer.close() }
})

it.each(['legacy', 'current'])('keeps %s explicit retry stop bytes after loss of the receipt and owner recovery', async version => {
  const stops: DelegationRequest[] = []
  const send = async (request: DelegationRequest) => {
    if (request.operation === 'stop') {
      stops.push(request)
      if (stops.length === 1) throw new Error('stop receipt lost')
      return childSnapshot(request, { status: 'stopped', executionStopped: true })
    }
    return childSnapshot(request)
  }
  const h = fixture(send), ticket = h.current(), assignment = latestAssignment(ticket)!, operationId = 'retry-1'
  const name = h.store.keys('process-delegation:out:')[0]!
  if (version === 'legacy') h.store.set(name, { ...h.proxy.list()[0]!, replacement: { operationId } })
  else h.proxy.requestRetry(ticket, assignment, operationId)
  await expect(h.proxy.prepareRetry(ticket.id, assignment.id, operationId)).rejects.toThrow('stop receipt lost')
  const recovered = delegationWithHostMaterials(h.config, h.store, h.engine, send, () => false, id => id === 'child')
  recovered.requestRetry(ticket, assignment, operationId)
  expect(await recovered.prepareRetry(ticket.id, assignment.id, operationId)).toBe(true)
  expect(stops).toHaveLength(2)
  expect(stops[1]).toEqual(stops[0])
  expect(stops[0]!.commandId).toBe(key(stops[0]!.delegationId, key('retry', operationId), 'stop'))
  if (version === 'legacy')
    expect(stops[0]!.text).toBe('The owning organization is stopping this exact delegated assignment. Confirm that all of its native execution has drained.')
  else expect(stops[0]!.text).toContain('explicit retry')
})
