import { reportRelay } from '../src/app/notices.ts'
import { workerExecutionFacts } from '../src/app/cards.ts'
import { canRetry } from '../src/core/stage.ts'
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, UserError, followupOwners, key, runningAssignment, ticketOutcome, ticketStage,
  waitsForPerson } from '../src/core/index.ts'
import type { Assessor, Assignment, Candidate, EngineOptions, Executor, OutboundMessage, Outcome, Policy, Ticket, Trigger } from '../src/core/index.ts'

const member = { source: 'chat', id: 'alice' }
const guest = { source: 'chat', id: 'guest' }
function trigger(id: string, overrides: Partial<Trigger> = {}): Trigger {
  return { id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: member, human: true, at: `2026-09-23T00:00:${id.padStart(2, '0')}Z`, text: `message ${id}`, channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {}, ...overrides }
}
interface Hooks {
  emit?: (event: { type: string; data: Record<string, unknown> }) => void
  prepareTicket?: EngineOptions['prepareTicket']
  admission?: EngineOptions['admission']
  delegation?: EngineOptions['delegation']
  resultReview?: EngineOptions['resultReview']
}
function harness(policyOverrides: Partial<Policy> = {}, { emit, prepareTicket, admission, delegation, resultReview }: Hooks = {}) {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const withdrawn: string[] = []
  const requests: Candidate[] = []
  const assessor: Assessor = { request: vi.fn(candidate => { requests.push(candidate) }), release: vi.fn() }
  const launches: [Ticket, Assignment][] = []
  const deliveries = new Set<string>()
  /** Inputs the Executor handed to a running assignment, as [ticket id, input id]. */
  const delivered: [string, string][] = []
  const executor: Executor = {
    start: vi.fn((ticket, assignment) => { launches.push([ticket, assignment]) }), deliver: vi.fn(ticket => { deliveries.add(ticket.id) }), stop: vi.fn(),
  }
  let version = 'v1', paused = false
  const policy: Policy = {
    get version() { return version }, get paused() { return paused }, evalTimeoutMs: 60_000,
    gate: (t, thread) => !t.human ? { admissible: false, reason: 'not human' } : t.actor.id === 'alice' ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : thread.subscriptions.length ? { admissible: true, strength: 'inferred', basis: { via: 'followup' } } : { admissible: false, reason: 'not a member' },
    revalidate: () => version !== 'revoked',
    admitsInferred: rules => rules.length > 0,
    ...policyOverrides,
  }
  let clock = 0
  const scope: EngineOptions['scope'] = { scope: t => t.meta.blocked ? { listened: false, reason: 'chat not allowed' } : { listened: true, observed: false } }
  const queued: EngineOptions['outbox'] = {
    send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
    status: id => outbox.some(item => item.id === id) ? 'pending' : undefined,
    withdraw: id => { withdrawn.push(id) },
  }
  const engine = new Engine({ repo, scope, policy: () => policy, assessor, executor, outbox: queued,
    ...admission ? { admission } : {},
    ...delegation ? { delegation } : {},
    ...resultReview ? { resultReview } : {},
    ...emit ? { emit } : {}, ...prepareTicket ? { prepareTicket } : {}, now: () => new Date(Date.UTC(2026, 8, 23, 0, 0, clock)).toISOString() })
  /** Simulate the executor starting queued assignments (unless `launch` is false) and delivering pending ticket inputs. */
  function settle({ launch = true } = {}) {
    for (;;) {
      const next = launch ? launches.shift() : undefined
      if (next) { engine.assignmentStarted(next[0].id, next[1].id); continue }
      const [ticketId] = deliveries
      if (ticketId === undefined) return
      deliveries.delete(ticketId)
      const ticket = repo.tickets.get(ticketId)!
      const assignment = runningAssignment(ticket)
      if (ticket.ended || !assignment) continue
      for (const inputId of ticket.undelivered) { delivered.push([ticketId, inputId]); engine.inputsDelivered(ticketId, assignment.id, [inputId]) }
    }
  }
  const pump = () => { engine.evaluateDue(); settle() }
  /** Simulate the worker's Session taking the delivered Trigger Inputs it has not yet read into a step. */
  const read = (ticketId: string) => engine.inputsRead(ticketId, repo.tickets.get(ticketId)!.inputs.flatMap(input =>
    input.kind === 'trigger' && input.readAt === null ? [input.id] : []))
  const decide = (candidate: Candidate, outcome: Outcome) => engine.decide(candidate.triggers[0]!.id, { ...outcome, evalId: candidate.evalId })
  return { repo, engine, outbox, withdrawn, requests, assessor, executor, delivered, settle, pump, read, decide,
    setVersion: (value: string) => { version = value }, setPaused: (value: boolean) => { paused = value }, tick: (seconds: number) => { clock += seconds } }
}
function accepted(h: ReturnType<typeof harness>, id = '1', thread = 't1') {
  h.engine.receive(trigger(id, { threads: [{ source: 'chat', id: thread }] })); h.pump()
  const decision = h.decide(h.requests.at(-1)!, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested', acknowledgement: 'ok' })
  h.settle()
  return decision
}

describe('maintenance admission', () => {
  it('cancels only the exact queued input or current assessment and preserves other queued work', () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.engine.receive(trigger('2'))
    expect(h.engine.cancelAssessment('1', 'Confirmed capability maintenance')).toBe(true)
    expect(h.repo.threads.active()[0]?.pending).toEqual(['2'])
    h.pump()
    const original = h.requests[0]!.evalId
    h.engine.candidateDelivered(original); h.tick(61); h.pump()
    expect(h.engine.cancelAssessment('2', 'Stale confirmation', original)).toBe(false)
    expect(h.engine.candidate('2')?.evalId).toBe(h.requests[1]!.evalId)
    expect(h.engine.cancelAssessment('2', 'Current confirmed assessment', h.requests[1]!.evalId)).toBe(true)
    expect(h.engine.candidate('2')).toBeUndefined()
    expect(h.repo.tickets.list()).toHaveLength(0)
  })

  it('keeps the active assessment identity and deadline through a forced-stop freeze', () => {
    let frozen = false
    const h = harness({}, { admission: { evaluate: () => !frozen, resume: () => !frozen, frozen: () => frozen } })
    h.engine.receive(trigger('1')); h.pump()
    const evaluation = h.requests[0]!.evalId
    h.engine.candidateDelivered(evaluation)
    frozen = true; h.pump(); h.tick(120); h.pump()
    expect(h.engine.candidate('1')?.evalId).toBe(evaluation)
    expect(h.requests).toHaveLength(1)
    frozen = false; h.pump()
    expect(h.engine.candidate('1')?.evalId).toBe(evaluation)
    h.tick(61); h.pump()
    expect(h.requests).toHaveLength(2)
  })

  it('retries an admitted assessment without mixing later held inputs from the same Thread', () => {
    let held = false
    const h = harness({}, { admission: { evaluate: item => !held || item.id === '1', resume: () => !held } })
    h.engine.receive(trigger('1')); h.pump()
    h.engine.candidateDelivered(h.requests[0]!.evalId)
    held = true
    h.engine.receive(trigger('2')); h.tick(61); h.pump()
    expect(h.requests).toHaveLength(2)
    expect(h.requests[1]!.triggers.map(item => item.id)).toEqual(['1'])
    expect(h.repo.threads.active()[0]?.pending).toEqual(['2'])
    expect(() => h.engine.decide('2', { kind: 'accept', title: 'Not admitted', scope: 'bounded', reason: 'requested' })).toThrow('admission is held')
    expect(h.repo.tickets.list()).toHaveLength(0)
    h.decide(h.requests[1]!, { kind: 'ignore', reason: 'Finished original assessment' })
    h.pump(); expect(h.requests).toHaveLength(2)
    held = false; h.pump()
    expect(h.requests[2]!.triggers.map(item => item.id)).toEqual(['2'])
  })

  it('stores follow-up input for an ended Ticket and resumes it only after admission is released', () => {
    let held = false
    const h = harness({}, { admission: { evaluate: () => !held, resume: () => !held } })
    const decision = accepted(h), id = decision.ticketId!
    h.engine.report(id, { state: 'ready', summary: 'Finished original task' })
    held = true; h.engine.receive(trigger('2')); h.pump()
    expect(h.repo.tickets.get(id)?.ended?.outcome).toBe('completed')
    expect(h.repo.tickets.get(id)?.assignments).toHaveLength(1)
    expect(h.repo.tickets.get(id)?.undelivered).toHaveLength(1)
    held = false; h.pump()
    expect(h.repo.tickets.get(id)?.ended).toBeUndefined()
    expect(h.repo.tickets.get(id)?.assignments).toHaveLength(2)
    expect(h.repo.tickets.get(id)?.undelivered).toHaveLength(0)
  })
})

describe('intake', () => {
  it('stores a trigger once and records source filtering', () => {
    const h = harness()
    expect(h.engine.receive(trigger('1'))).toBe('stored')
    expect(h.engine.receive(trigger('1'))).toBe('duplicate')
    expect(h.engine.receive(trigger('2', { meta: { blocked: true } }))).toBe('filtered')
    expect(h.repo.triggers.disposition('2')?.filtered).toEqual({ code: 'chat not allowed' })
    expect(h.repo.threads.get('chat:t1')?.pending).toEqual(['1'])
  })
  it('records correlation for a trigger on several threads and evaluates only on the primary one', () => {
    const h = harness()
    h.engine.receive(trigger('1', { threads: [{ source: 'gh', id: 'pr-7' }, { source: 'gh', id: 'run-9' }] }))
    expect(h.repo.threads.get('gh:pr-7')).toMatchObject({ pending: ['1'], correlated: ['gh:run-9'] })
    expect(h.repo.threads.get('gh:run-9')).toMatchObject({ pending: [], correlated: ['gh:pr-7'] })
  })
})
describe('eval', () => {
  it('ignores at the gate without an assessor when nothing is admissible', async () => {
    const h = harness()
    h.engine.receive(trigger('1', { human: false })); h.pump()
    expect(h.assessor.request).not.toHaveBeenCalled()
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([expect.objectContaining({ kind: 'ignore', triggerIds: ['1'] })])
    expect(h.repo.triggers.disposition('1')?.decisionId).toBeDefined()
  })
  it('releases the assessor\'s state for every eval that ends, decided or not', async () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    h.decide(h.requests[0]!, { kind: 'ignore', reason: 'chatter' })
    expect(h.assessor.release).toHaveBeenCalledExactlyOnceWith(h.requests[0]!.evalId)
  })
  it('serializes evals per thread and debounces triggers that arrive meanwhile', async () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    h.engine.receive(trigger('2')); h.engine.receive(trigger('3')); h.pump()
    expect(h.requests).toHaveLength(1)
    expect(h.repo.threads.get('chat:t1')?.pending).toEqual(['2', '3'])
    h.decide(h.requests[0]!, { kind: 'ignore', reason: 'chatter' })
    h.pump()
    expect(h.requests[1]!.triggers.map(t => t.id)).toEqual(['2', '3'])
    expect(h.requests[1]!.strength).toBe('explicit')
  })
  it('accept creates a ticket with a mandate, subscribes the thread, queues the acknowledgement and starts an assignment', async () => {
    const h = harness()
    const decision = accepted(h)
    const ticket = h.repo.tickets.get(decision.ticketId!)!
    expect(ticket).toMatchObject({ title: 'Fix', mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: member, scope: 'small' }, channels: [trigger('1').channel],
      origin: { triggerId: '1', triggerIds: ['1'] } })
    expect(ticket).not.toHaveProperty('ended')
    expect(ticket.assignments).toEqual([expect.objectContaining({ state: 'running', startedAt: expect.any(String) })])
    expect(h.repo.threads.get('chat:t1')?.subscriptions).toEqual([ticket.id])
    expect(h.outbox).toEqual([{ id: key('ack', '1'), channel: trigger('1').channel, text: 'ok', kind: 'acknowledgement', ticketId: ticket.id }])
    expect(h.executor.start).toHaveBeenCalledOnce()
  })
  it('refuses to decide an eval that a later eval replaced, and decides the later one', async () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    const first = h.requests[0]!
    h.setVersion('v2'); h.engine.policyChanged('v1', 'v2'); h.pump()
    const second = h.requests[1]!
    expect(() => h.decide(first, { kind: 'ignore', reason: 'chatter' })).toThrow('has finished or a later eval replaced it')
    expect(h.decide(second, { kind: 'ignore', reason: 'chatter' })).toMatchObject({ kind: 'ignore', evalId: second.evalId })
  })
  it('records an accept with its ticket, subscriptions and acknowledgement together, or none of them', async () => {
    const h = harness({}, { prepareTicket: () => { throw new Error('No directory for the ticket') } })
    h.engine.receive(trigger('1')); h.pump()
    const evalId = h.requests[0]!.evalId
    expect(() => h.decide(h.requests[0]!, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested', acknowledgement: 'ok' })).toThrow('No directory')
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([])
    expect(h.repo.tickets.list()).toEqual([])
    expect(h.repo.threads.get('chat:t1')).toMatchObject({ evaluating: { id: evalId }, subscriptions: [] })
    expect(h.outbox).toEqual([])
  })
  it('records unavailable when the policy version changed during assessment', async () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    h.setVersion('v2')
    const decision = h.decide(h.requests[0]!, { kind: 'accept', title: 'x', scope: 'x', reason: 'x' })
    expect(decision.kind).toBe('unavailable')
    expect(h.repo.tickets.list()).toEqual([])
  })
  it('starts every pending eval in one step, so a second pump starts none of them again', () => {
    const h = harness()
    for (const [id, thread] of [['1', 'A'], ['2', 'B']] as const) h.engine.receive(trigger(id, { threads: [{ source: 'chat', id: thread }] }))
    expect(h.engine.evaluateDue()).toBeUndefined()
    h.engine.evaluateDue()
    expect(h.requests.map(candidate => candidate.thread.key)).toEqual(['chat:A', 'chat:B'])
  })
  it('counts an Eval\'s deadline from its delivery, queues its Triggers again twice when it expires, then records it unavailable', async () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    // A candidate the assessor's Session has not taken does not expire.
    h.tick(600); h.pump()
    expect(h.engine.candidate('1')?.evalId).toBe(h.requests[0]!.evalId)
    const deliver = () => { h.engine.candidateDelivered(h.requests.at(-1)!.evalId) }
    deliver()
    h.tick(59); h.pump()
    expect(h.requests).toHaveLength(1)
    // Expired, it records nothing and queues the Trigger for a fresh Eval, twice.
    h.tick(2); h.pump()
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([])
    expect(h.assessor.release).toHaveBeenCalledWith(h.requests[0]!.evalId)
    expect(h.requests.map(item => item.triggers.map(each => each.id))).toEqual([['1'], ['1']])
    deliver(); h.tick(61); h.pump()
    expect(h.requests).toHaveLength(3)
    // The third expiry is recorded unavailable.
    deliver(); h.tick(61); h.pump()
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([expect.objectContaining({ kind: 'unavailable', reason: [{ code: 'timeout' }] })])
    expect(h.repo.threads.get('chat:t1')).toMatchObject({ pending: [] })
    expect(h.repo.threads.get('chat:t1')).not.toHaveProperty('evaluating')
    expect(h.repo.threads.get('chat:t1')).not.toHaveProperty('expired')
  })
})
describe('subscription fan-out', () => {
  it('delivers a person\'s later message on a subscribed thread to the live ticket as context, and not to Eval', async () => {
    const h = harness()
    const decision = accepted(h)
    const requests = h.requests.length
    h.engine.receive(trigger('2', { actor: guest })); h.pump()
    const ticket = h.repo.tickets.get(decision.ticketId!)!
    expect(ticket.inputs).toEqual([expect.objectContaining({ kind: 'trigger', triggerId: '2' })])
    expect(ticket.undelivered).toEqual([])
    expect(h.delivered).toEqual([[ticket.id, ticket.inputs[0]!.id]])
    expect(h.repo.triggers.disposition('2')).toEqual({ fanout: [ticket.id], at: expect.any(String) })
    // No Eval, so no Decision and no timeout, and the Thread's queue stays free for a new request.
    expect([h.requests.length, h.repo.threads.get('chat:t1')!.pending, h.repo.decisions.byThread('chat:t1').length]).toEqual([requests, [],
      1])
    h.tick(600); h.engine.evaluateDue()
    expect(h.repo.decisions.byThread('chat:t1')).toHaveLength(1)
    // A bot's message there still goes to Eval, which the gate does not admit.
    h.engine.receive(trigger('3', { human: false })); h.pump()
    expect(h.repo.decisions.byThread('chat:t1').at(-1)).toMatchObject({ kind: 'ignore', triggerIds: ['3'] })
  })
  it('keeps inputs undelivered until an assignment is running, and asks to launch one whose launch failed again', () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    const decision = h.decide(h.requests[0]!, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested' })
    h.settle({ launch: false })
    h.engine.receive(trigger('2')); h.engine.evaluateDue(); h.settle({ launch: false })
    const ticket = h.repo.tickets.get(decision.ticketId!)!
    expect(ticket.undelivered).toHaveLength(1)
    expect(h.executor.deliver).not.toHaveBeenCalled()
    expect(h.executor.start).toHaveBeenCalledTimes(2)
    h.engine.assignmentStarted(ticket.id, ticket.assignments[0]!.id); h.settle()
    expect(h.delivered).toEqual([[ticket.id, ticket.undelivered[0]!]])
  })
  it('does not hand a bot\'s message to an ended ticket, and still assesses it', async () => {
    const h = harness()
    const decision = accepted(h)
    h.engine.report(decision.ticketId!, { state: 'ready', summary: 'done' })
    h.engine.receive(trigger('2', { human: false })); h.pump()
    // The Executor reads its threads again when it resumes, so bots and CI neither wake nor queue on an ended ticket.
    expect(h.repo.tickets.get(decision.ticketId!)).toMatchObject({ ended: expect.anything(), undelivered: [] })
    expect(h.executor.start).toHaveBeenCalledOnce()
  })
  it('resumes once however often it pumps, with the resume note ahead of the message, and drops what waited when the policy no longer holds the mandate', async () => {
    const h = harness()
    const decision = accepted(h)
    h.engine.report(decision.ticketId!, { state: 'ready', summary: 'done' })
    h.setVersion('revoked')
    h.engine.receive(trigger('2', { actor: guest })); h.pump()
    expect(h.repo.tickets.get(decision.ticketId!)).toMatchObject({ ended: expect.anything(), undelivered: [] })
    h.setVersion('v1')
    h.pump()
    expect(h.repo.tickets.get(decision.ticketId!)!.ended).toBeDefined()
    h.engine.receive(trigger('3', { actor: guest })); h.pump(); h.pump()
    const ticket = h.repo.tickets.get(decision.ticketId!)!
    expect(ticket.assignments).toHaveLength(2)
    expect(ticket.inputs.filter(input => input.kind === 'resumed')).toHaveLength(1)
  })
  it('takes delivery reports only from the assignment that still runs the open ticket', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const assignment = h.repo.tickets.get(ticketId)!.assignments[0]!.id
    h.engine.receive(trigger('2'))
    const input = key('input', ticketId, 'trigger', '2')
    h.engine.deliveryFailed(ticketId, assignment, 'Session busy')
    expect(h.repo.tickets.get(ticketId)!.delivery).toMatchObject({ error: 'Session busy' })
    h.engine.deliveryFailed(ticketId, 'another', 'other')
    h.engine.inputsDelivered(ticketId, 'another', [input])
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ undelivered: [input], delivery: { error: 'Session busy' } })
    h.engine.inputsDelivered(ticketId, assignment, [input])
    expect(h.repo.tickets.get(ticketId)!.undelivered).toEqual([])
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('delivery')
    h.engine.receive(trigger('3')); h.engine.stopTicket(ticketId)
    h.engine.deliveryFailed(ticketId, assignment, 'late')
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ ended: expect.anything(), undelivered: [] })
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('delivery')
  })
  it('unsubscribing a thread stops fan-out until a new decision subscribes it', async () => {
    const h = harness()
    const decision = accepted(h)
    expect(h.engine.unsubscribe('chat:t1')).toBe(true)
    h.engine.receive(trigger('2')); h.pump()
    expect(h.repo.tickets.get(decision.ticketId!)!.inputs).toEqual([])
  })
  it('lets an Executor drop a thread attached to its ticket, keeping the thread\'s other tickets, but not its own threads', async () => {
    const events: { type: string; data: Record<string, unknown> }[] = []
    const h = harness({}, { emit: event => events.push(event) })
    const first = accepted(h).ticketId!
    const second = accepted(h, '2', 't2').ticketId!
    h.engine.receive(trigger('3', { threads: [{ source: 'chat', id: 't2' }] }))
    // A follow-up of the second ticket goes to the first only once the second's worker hands it back.
    h.engine.handback(second, '3', 'It is about the first fix')
    h.engine.attach(first, '3')
    expect(h.repo.threads.get('chat:t2')!.subscriptions).toEqual([second, first])
    h.engine.markUnrelated(first, 'chat:t2', 'about another fix')
    expect(h.repo.threads.get('chat:t2')!.subscriptions).toEqual([second])
    expect(events.filter(event => event.type === 'thread.unsubscribed').map(event => event.data))
      .toEqual([{ threadKey: 'chat:t2', ticketId: first, by: 'executor', reason: 'about another fix' }])
    expect(() => h.engine.markUnrelated(first, 'chat:t2', 'again')).toThrow(new UserError('notFollowing'))
    expect(() => h.engine.markUnrelated(first, 'chat:t1', 'its own')).toThrow(new UserError('sourceThread'))
    h.engine.bindThread(first, { source: 'gh', id: 'pr-9' }, true)
    expect(() => h.engine.markUnrelated(first, 'gh:pr-9', 'its PR')).toThrow(new UserError('followedThread'))
  })
})
describe('resume and stop', () => {
  async function ended(h: ReturnType<typeof harness>, by: 'executor' | 'human') {
    const decision = accepted(h)
    if (by === 'executor') h.engine.report(decision.ticketId!, { state: 'ready', summary: 'done' })
    else h.engine.stopTicket(decision.ticketId!)
    return decision.ticketId!
  }
  it('resumes an ended ticket on any person\'s message on its thread, under the same mandate and without a Decision', async () => {
    const h = harness()
    const ticketId = await ended(h, 'executor')
    const decisions = h.repo.decisions.byThread('chat:t1').length
    // It resumes as the message arrives, before any Eval of it.
    h.engine.receive(trigger('2', { actor: guest }))
    expect(h.repo.tickets.get(ticketId)!.ended).toBeUndefined()
    h.pump()
    const ticket = h.repo.tickets.get(ticketId)!
    expect(ticket.assignments).toHaveLength(2)
    expect(ticket.mandate.policyVersion).toBe('v1')
    expect(ticket.inputs.map(input => input.kind)).toEqual(['trigger', 'resumed'])
    expect(h.executor.start).toHaveBeenCalledTimes(2)
    // The message still reaches Eval as a follow-up, but no reopen Decision is needed or possible.
    expect(h.repo.decisions.byThread('chat:t1').filter(decision => decision.kind !== 'ignore')).toHaveLength(decisions)
  })
  it('resumes an ended ticket an earlier version left with a person\'s message waiting, on the next pass', async () => {
    const h = harness()
    const ticketId = await ended(h, 'executor')
    h.engine.receive(trigger('2', { actor: guest, threads: [{ source: 'chat', id: 'elsewhere' }] }))
    const stored = h.repo.tickets.get(ticketId)!
    const input = { id: 'waiting', kind: 'trigger' as const, triggerId: '2', at: stored.updatedAt, human: true as const }
    h.repo.tickets.save({ ...stored, inputs: [...stored.inputs, input], undelivered: ['waiting'] })
    h.pump()
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ inputs: expect.arrayContaining([expect.objectContaining({ kind: 'resumed' })]) })
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('ended')
  })
  it('resumes an ended ticket at once when a person attaches a message to it', async () => {
    const h = harness()
    const ticketId = await ended(h, 'executor')
    h.engine.receive(trigger('2', { actor: guest, threads: [{ source: 'chat', id: 'elsewhere' }] }))
    const subject = h.engine.attach(ticketId, '2')
    expect(subject).toMatchObject({ assignments: [expect.anything(), expect.objectContaining({ state: 'pending' })] })
    expect(subject).not.toHaveProperty('ended')
  })
  it('keeps a ticket a person stopped ended: the stop withdrew its mandate', async () => {
    const h = harness()
    const ticketId = await ended(h, 'human')
    expect(h.executor.stop).toHaveBeenCalledOnce()
    h.engine.receive(trigger('2')); h.pump()
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ ended: expect.objectContaining({ by: 'human' }) })
    expect(h.executor.start).toHaveBeenCalledOnce()
  })
  it('keeps a ticket ended when its mandate no longer passes the current policy', async () => {
    const h = harness()
    const ticketId = await ended(h, 'executor')
    h.setVersion('revoked')
    h.engine.receive(trigger('2')); h.pump()
    expect(h.repo.tickets.get(ticketId)!.ended).toBeDefined()
  })
  it('stops a live ticket only on an explicit instruction and ends it by the human', async () => {
    const h = harness()
    const decision = accepted(h)
    // Follow-ups that reached the ticket: the gate judges them when the main Session acts on one, a guest's as inferred.
    h.engine.receive(trigger('2', { actor: guest })); h.pump()
    expect(h.engine.decide('2', { kind: 'stop', ticketId: decision.ticketId!, reason: 'x' })).toMatchObject({ kind: 'ignore',
      strength: 'inferred', reason: [{ code: 'stopNotExplicit' }] })
    h.engine.receive(trigger('3')); h.pump()
    expect(h.engine.decide('3', { kind: 'stop', ticketId: decision.ticketId!, reason: 'human said stop' }).kind).toBe('stop')
    expect(h.repo.tickets.get(decision.ticketId!)).toMatchObject({ ended: expect.objectContaining({ by: 'human' }) })
    expect(h.executor.stop).toHaveBeenCalledOnce()
  })
})
describe('follow-ups', () => {
  it('takes a follow-up an older version queued out of the queue without a Decision, and keeps one sent to Eval again', () => {
    const h = harness()
    accepted(h)
    h.engine.receive(trigger('2', { actor: guest })); h.engine.receive(trigger('3', { actor: guest }))
    // As an older version left them: both queued for Eval; a person sent the second there again.
    const thread = h.repo.threads.get('chat:t1')!
    h.repo.threads.save({ ...thread, pending: ['2', '3'] })
    h.engine.reevaluate('3'); h.pump()
    expect(h.requests.at(-1)!.triggers.map(item => item.id)).toEqual(['3'])
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual([])
    expect(h.repo.decisions.byThread('chat:t1').flatMap(decision => decision.triggerIds)).toEqual(['1'])
  })
  it('decides a follow-up in a gate-only Eval beside the Eval its Thread has in progress, which goes on', () => {
    const h = harness()
    const decision = accepted(h)
    h.engine.receive(trigger('2', { actor: guest })); h.engine.reevaluate('2'); h.pump()
    const evaluating = h.repo.threads.get('chat:t1')!.evaluating!
    h.engine.receive(trigger('3'))
    expect(h.engine.decide('3', { kind: 'stop', ticketId: decision.ticketId!, reason: 'stop it' })).toMatchObject({ kind: 'stop',
      triggerIds: ['3'] })
    expect(h.repo.threads.get('chat:t1')!.evaluating).toEqual(evaluating)
    expect(h.decide(h.requests.at(-1)!, { kind: 'ignore', reason: 'chat' })).toMatchObject({ kind: 'ignore', triggerIds: ['2'] })
  })
  it('leaves the Thread free for a later request that reaches no ticket', () => {
    const h = harness()
    const decision = accepted(h)
    h.engine.receive(trigger('2', { actor: guest })); h.pump()
    h.engine.stopTicket(decision.ticketId!, 'not needed')
    // The follow-up held no Eval while the ticket decided it, so the next request is assessed at once rather than after a
    // timeout, together with the follow-up, which the stop let go of before its worker took it up.
    h.engine.receive(trigger('3')); h.pump()
    expect(h.requests.at(-1)!.triggers.map(item => item.id)).toEqual(['2', '3'])
  })
})
describe('hand-back', () => {
  it('queues a message that reached a ticket for a fresh Eval with the gate\'s strength, once per ticket, and keeps the subscription',
    () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.receive(trigger('2')); h.engine.receive(trigger('3', { actor: guest })); h.pump()
    expect(h.engine.handback(ticketId, '2', 'A new request')).toBe(true); h.pump()
    expect(h.requests.at(-1)).toMatchObject({ strength: 'explicit', triggers: [{ id: '2' }] })
    expect(h.repo.triggers.disposition('2')!.handbacks).toEqual([{ ticketId, reason: 'A new request', at: expect.any(String) }])
    h.decide(h.requests.at(-1)!, { kind: 'ignore', reason: 'chat' })
    expect(() => h.engine.handback(ticketId, '2', 'Again')).toThrow(new UserError('handedBack'))
    expect(h.engine.handback(ticketId, '3', 'A guest asks for more')).toBe(true); h.pump()
    expect(h.requests.at(-1)).toMatchObject({ strength: 'inferred', triggers: [{ id: '3' }] })
    expect(h.repo.threads.get('chat:t1')!.subscriptions).toContain(ticketId)
    // Only a message that reached the ticket can go back.
    h.engine.receive(trigger('4', { threads: [{ source: 'chat', id: 'elsewhere' }] }))
    expect(() => h.engine.handback(ticketId, '4', 'Not mine')).toThrow(new UserError('notReached'))
  })
  it('queues again no message the ticket did not decide: one a person sent to Eval, a bot\'s, or one on a Thread followed for context',
    () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.followForContext(ticketId, { source: 'chat', id: 'issue' })
    h.engine.receive(trigger('2')); h.engine.reevaluate('2')
    h.engine.receive(trigger('3', { human: false })); h.engine.receive(trigger('4', { threads: [{ source: 'chat', id: 'issue' }] })); h.pump()
    for (const candidate of h.requests.slice(-2)) h.decide(candidate, { kind: 'ignore', reason: 'chat' })
    // Each went to Eval without the ticket, and its Decision stands.
    for (const id of ['2', '3', '4']) expect(h.engine.handback(ticketId, id, 'Not this ticket')).toBe(false)
    expect([h.repo.threads.get('chat:t1')!.pending, h.repo.threads.get('chat:issue')!.pending]).toEqual([[], []])
    // The hand-back is recorded all the same, so the main Session does not attach the message back.
    expect(h.repo.triggers.disposition('4')!.handbacks).toEqual([{ ticketId, reason: 'Not this ticket', at: expect.any(String) }])
    expect(() => h.engine.attach(ticketId, '4')).toThrow(new UserError('handedBackHere'))
  })
  it('leaves a message the main Session attached to a ticket to its worker, whose hand-back sends it to Eval', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.receive(trigger('2', { threads: [{ source: 'chat', id: 'x' }] })); h.pump()
    h.engine.attach(ticketId, '2'); h.settle()
    // Routed to the ticket, it is not new work as well.
    expect(() => h.engine.decide('2', { kind: 'accept', title: 'Y', scope: 'small', reason: 'requested' }))
      .toThrow(new UserError('workerDecides', { tickets: ticketId }))
    expect(h.engine.handback(ticketId, '2', 'Asks for another change')).toBe(true)
    expect(h.repo.threads.get('chat:x')!.pending).toEqual(['2'])
  })
})
describe('context threads and notes', () => {
  it('fans a Thread followed for context out to the live ticket, resumes no ended ticket from it, unless it was attached', async () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    expect(h.engine.followForContext(ticketId, { source: 'chat', id: 'issue' })).toBe(true)
    expect(h.engine.followForContext(ticketId, { source: 'chat', id: 'issue' })).toBe(false)
    h.engine.receive(trigger('2', { threads: [{ source: 'chat', id: 'issue' }] })); h.settle()
    expect(h.repo.tickets.get(ticketId)!.inputs.map(input => input.kind === 'trigger' && input.triggerId)).toEqual(['2'])
    h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
    h.engine.receive(trigger('3', { threads: [{ source: 'chat', id: 'issue' }] }))
    expect(h.repo.tickets.get(ticketId)!.ended).toBeDefined()
    // Attached by the main Session, the Thread is the ticket's own, and a person's later message there resumes it.
    h.engine.attach(ticketId, '3'); h.settle()
    expect(h.repo.threads.get('chat:issue')).toMatchObject({ context: [] })
    h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
    expect(h.repo.tickets.get(ticketId)!.ended).toBeDefined()
    h.engine.receive(trigger('4', { threads: [{ source: 'chat', id: 'issue' }] }))
    expect(h.repo.tickets.get(ticketId)!.ended).toBeUndefined()
  })
  it('counts a message on a Thread a ticket follows only for context as none of its follow-ups, and lifts no block with it', () => {
    const h = harness()
    const owner = accepted(h).ticketId!
    const follower = accepted(h, '2', 'other').ticketId!
    h.engine.followForContext(follower, { source: 'chat', id: 't1' })
    h.engine.receive(trigger('3', { actor: guest })); h.pump()
    expect(h.repo.triggers.disposition('3')).toMatchObject({ fanout: [owner, follower], context: [follower] })
    expect(h.repo.tickets.get(follower)!.inputs.at(-1)).toMatchObject({ triggerId: '3', context: true })
    // On the follower's own Thread no longer: a message reaching only it goes to Eval, with the guest's that the stopped owner
    // let go of.
    h.engine.stopTicket(owner, 'done')
    h.engine.report(follower, { state: 'blocked', summary: 'needs a decision' })
    h.engine.receive(trigger('4')); h.pump()
    expect(h.requests.at(-1)!.triggers.map(item => item.id)).toEqual(['3', '4'])
    expect(waitsForPerson(h.repo.tickets.get(follower)!)).toBe(true)
  })
  it('sends a message to Eval when the ticket it reached cannot resume and only a ticket following its Thread for context is left', () => {
    const h = harness()
    const owner = accepted(h).ticketId!
    const follower = accepted(h, '2', 'other').ticketId!
    h.engine.followForContext(follower, { source: 'chat', id: 't1' })
    h.engine.report(owner, { state: 'ready', summary: 'done' })
    h.setVersion('revoked')
    h.engine.receive(trigger('3')); h.setVersion('v1'); h.pump()
    expect(h.repo.triggers.disposition('3')).toMatchObject({ fanout: [follower], context: [follower] })
    expect(h.requests.at(-1)!.triggers.map(item => item.id)).toEqual(['3'])
  })
  it('gives an open ticket\'s worker a note as an Input of its own, held like automatic Input, and refuses one for an ended ticket', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    expect(h.engine.note(ticketId, 'The other ticket renamed the API').inputs.at(-1)).toMatchObject({ kind: 'note',
      text: 'The other ticket renamed the API' })
    // A worker that reported blocked waits for a person: a note does not wake it.
    h.settle()
    h.engine.report(ticketId, { state: 'blocked', summary: 'needs a decision' })
    const note = h.engine.note(ticketId, 'Ticket B changed the schema').inputs.at(-1)!
    h.settle()
    expect(h.delivered.map(([, id]) => id)).not.toContain(note.id)
    expect(h.repo.tickets.get(ticketId)!.inputs).toContainEqual(note)
    h.engine.stopTicket(ticketId, 'done')
    expect(() => h.engine.note(ticketId, 'Too late')).toThrow(new UserError('ticketEnded'))
  })
})
describe('follow-up owners', () => {
  const accept = { kind: 'accept' as const, title: 'Y', scope: 'small', reason: 'requested' }
  const decides = (...tickets: string[]) => new UserError('workerDecides', { tickets: tickets.join(', ') })
  it('lets the main Session take a follow-up as new work once it stopped the ticket on it', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    // "Stop this, and do Y instead": the stop ends the ticket that decided the message, so the request is the main Session's.
    h.engine.receive(trigger('2')); h.settle()
    expect(() => h.engine.decide('2', accept)).toThrow(decides(ticketId))
    expect(h.engine.decide('2', { kind: 'stop', ticketId, reason: 'asked to stop' }).kind).toBe('stop')
    // At the same moment, the accept is a Decision of its own beside the stop's.
    expect(h.engine.decide('2', accept)).toMatchObject({ kind: 'accept', triggerIds: ['2'] })
    expect(h.repo.decisions.byThread('chat:t1').filter(item => item.triggerIds.includes('2')).map(item => item.kind)).toEqual(['stop',
      'accept'])
  })
  it('sends a follow-up its worker never received to Eval when the ticket ends, by a report or a stop', () => {
    for (const end of ['report', 'stop'] as const) {
      const h = harness()
      const ticketId = accepted(h).ticketId!
      h.engine.receive(trigger('2'))
      expect(h.repo.tickets.get(ticketId)!.undelivered).toHaveLength(1)
      if (end === 'report') h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
      else h.engine.stopTicket(ticketId, 'not needed')
      expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
      h.pump()
      expect(h.requests.at(-1)!.triggers.map(item => item.id)).toEqual(['2'])
    }
  })
  it('sends a follow-up its worker got since its last report to Eval when the ticket ends, unless it acknowledged it', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'progress', summary: 'working' })
    // The worker acknowledges one of two messages, and its final report was on its way before it took up the other.
    h.tick(1); h.engine.receive(trigger('2')); h.engine.receive(trigger('3')); h.settle()
    h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '2', text: 'On it' })
    h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['3'])
    // The ticket no longer counts as having reached it, so its candidate names no ticket that gave no reason.
    expect([h.repo.triggers.disposition('2')!.fanout, h.repo.triggers.disposition('3')!.fanout]).toEqual([[ticketId], []])
  })
  it('keeps a ticket open after its pull request merged while its worker is on a person\'s message it took up after its last report',
    () => {
    for (const taken of [true, false]) {
      const h = harness()
      const ticketId = accepted(h).ticketId!
      h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-9' }, true)
      h.engine.report(ticketId, { state: 'ready', summary: 'PR ready' })
      // A person asks for one more change, which the worker takes up or has not yet, and the pull request merges meanwhile.
      h.tick(1); h.engine.receive(trigger('2')); h.settle()
      if (taken) h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '2', text: 'On it' })
      h.engine.threadClosed({ source: 'gh', id: 'pr-9' }, 'merged', '2026-09-23T00:00:01Z')
      // One it has not taken up leaves the merge to end the ticket, and goes to Eval.
      expect([h.repo.tickets.get(ticketId)!.ended?.outcome, h.repo.threads.get('chat:t1')!.pending]).toEqual(taken ? [undefined, []]
        : ['merged', ['2']])
      // The worker's ready report ends it as the pull request did.
      if (taken) h.engine.report(ticketId, { state: 'ready', summary: 'Done' })
      expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'merged' })
    }
  })
  it('gives a follow-up its ended ticket let go to that ticket again when the main Session attaches it there', () => {
    for (const resumed of [false, true]) {
      const h = harness()
      const ticketId = accepted(h).ticketId!
      // The ticket ends before its worker took up a person's message, which goes to Eval; a later message may resume it.
      h.engine.report(ticketId, { state: 'progress', summary: 'working' })
      h.tick(1); h.engine.receive(trigger('2')); h.settle()
      h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
      if (resumed) { h.tick(1); h.engine.receive(trigger('3')) }
      h.pump()
      h.tick(1); h.engine.attach(ticketId, '2'); h.settle()
      // Its worker gets the message again, and an ended ticket resumes for it.
      const copies = h.repo.tickets.get(ticketId)!.inputs.filter(input => input.kind === 'trigger' && input.triggerId === '2')
      expect(h.delivered).toContainEqual([ticketId, copies[1]?.id])
      expect(h.repo.tickets.get(ticketId)!.ended).toBeUndefined()
      expect(followupOwners(trigger('2'), h.repo)).toEqual([ticketId])
    }
  })
  it('wakes an ended ticket for a message attached to it that its worker read only for context or before its last report', () => {
    for (const read of ['context', 'report'] as const) {
      const h = harness()
      const ticketId = accepted(h).ticketId!
      if (read === 'context') h.engine.followForContext(ticketId, { source: 'chat', id: 'issue' })
      h.tick(1); h.engine.receive(trigger('2', { threads: [{ source: 'chat', id: read === 'context' ? 'issue' : 't1' }] })); h.settle()
      // The worker reports after reading it and drops the ticket; a person sends a follow-up it had to Eval from the panel.
      h.tick(1); h.engine.report(ticketId, { state: 'progress', summary: 'read it' })
      h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
      if (read === 'report') h.engine.reevaluate('2')
      h.pump()
      h.tick(1); h.engine.attach(ticketId, '2'); h.settle()
      expect(h.repo.tickets.get(ticketId)!.ended).toBeUndefined()
      expect(followupOwners(h.repo.triggers.get('2')!, h.repo)).toEqual([ticketId])
    }
  })
  it('counts a question the final report answers as taken up, so it does not come back as a candidate beside its answer', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.engine.report(ticketId, { state: 'ready', summary: 'It reads the config.', answers: '2' })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual([])
    expect(h.repo.triggers.disposition('2')).toMatchObject({ fanout: [ticketId], acked: [ticketId] })
  })
  it('sends to Eval a message attached after its Eval was unavailable, once its ticket ends without taking it up', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.receive(trigger('2', { threads: [{ source: 'chat', id: 'x' }] })); h.pump()
    h.decide(h.requests.at(-1)!, { kind: 'unavailable', reason: 'model down' })
    h.tick(1); h.engine.attach(ticketId, '2'); h.settle()
    h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
    expect(h.repo.threads.get('chat:x')!.pending).toEqual(['2'])
  })
  it('counts an acknowledgement an earlier version queued without recording it on the message as taking the message up', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'progress', summary: 'working' })
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.outbox.push({ id: key('ack', '2'), channel: trigger('2').channel!, text: 'On it', kind: 'acknowledgement', ticketId })
    h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
    expect([h.repo.threads.get('chat:t1')!.pending, h.repo.triggers.disposition('2')!.fanout]).toEqual([[], [ticketId]])
  })
  it('counts a message that resumed a ticket as taken up by the report that ends it again, unlike one that came later', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'ready', summary: 'done' })
    // A person's thanks resumes the ticket, and its worker takes it into a step first, a moment after its Assignment started,
    // as the Executor delivers it; a request comes while it reports that nothing is left.
    h.tick(1); h.engine.receive(trigger('2'))
    h.tick(1); h.engine.assignmentStarted(ticketId, h.repo.tickets.get(ticketId)!.assignments.at(-1)!.id)
    h.tick(1); h.settle(); h.read(ticketId)
    h.tick(1); h.engine.receive(trigger('3')); h.settle()
    h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['3'])
  })
  it('sends a follow-up its ticket let go to Eval after a stop on it was refused, but not the one a stop ended it on', () => {
    // A guest's stop is refused, and the worker drops the ticket; a member's stop ends it, and the main Session, which stopped
    // it, decides the rest of the message itself.
    for (const actor of [guest, member]) {
      const h = harness()
      const ticketId = accepted(h).ticketId!
      h.engine.receive(trigger('2', { actor }))
      h.engine.decide('2', { kind: 'stop', ticketId, reason: 'asked to stop' })
      if (actor === guest) h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
      expect(h.repo.threads.get('chat:t1')!.pending).toEqual(actor === guest ? ['2'] : [])
    }
  })
  it('sends the message a stop ended a ticket on to Eval once another ticket it reached ends without taking it up', () => {
    const h = harness()
    const stopped = accepted(h).ticketId!, other = accepted(h, '5', 't5').ticketId!
    h.engine.bindThread(other, { source: 'chat', id: 't1' }, false)
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.engine.decide('2', { kind: 'stop', ticketId: stopped, reason: 'asked to stop' })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual([])
    h.engine.report(other, { state: 'dropped', summary: 'nothing to do' })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
  })
  it('hands the follow-ups on a thread a worker found unrelated back to Eval, with its reason', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const elsewhere = { threads: [{ source: 'chat', id: 'x' }] }
    h.engine.receive(trigger('2', elsewhere)); h.pump()
    h.engine.attach(ticketId, '2'); h.settle()
    h.engine.receive(trigger('3', elsewhere)); h.settle()
    expect(() => h.engine.decide('3', accept)).toThrow(decides(ticketId))
    // The worker finds the attached thread is not its ticket's, and answers nothing there: the message the main Session
    // attached goes back with the later one, and each candidate says why.
    h.engine.markUnrelated(ticketId, 'chat:x', 'about something else')
    expect(h.repo.threads.get('chat:x')!.pending).toEqual(['2', '3'])
    expect(h.repo.triggers.disposition('3')!.handbacks).toEqual([{ ticketId, reason: 'about something else', at: expect.any(String) }])
    h.pump()
    expect(h.requests.at(-1)!.triggers.map(item => item.id)).toEqual(['2', '3'])
  })
  it('keeps a follow-up two tickets reached with the one that did not hand it back, and queues it once neither decides it', () => {
    const h = harness()
    const first = accepted(h).ticketId!
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.engine.handback(first, '2', 'another change'); h.pump()
    const second = h.decide(h.requests.at(-1)!, accept).ticketId!
    h.settle()
    h.tick(1); h.engine.receive(trigger('3')); h.settle()
    expect(h.repo.triggers.disposition('3')!.fanout).toEqual([first, second])
    expect(h.engine.handback(first, '3', 'for the other ticket')).toBe(false)
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual([])
    // The main Session may neither take nor dismiss it while the second ticket's worker decides it.
    expect(() => h.engine.decide('3', accept)).toThrow(decides(second))
    expect(() => h.engine.decide('3', { kind: 'ignore', reason: 'chat' })).toThrow(decides(second))
    expect(h.engine.handback(second, '3', 'neither ticket')).toBe(true)
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['3'])
  })
  it('lets an Eval an earlier version started on a follow-up decide it', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.receive(trigger('2')); h.settle()
    const thread = h.repo.threads.get('chat:t1')!
    h.repo.threads.save({ ...thread, evaluating: { id: 'e-legacy', threadKey: 'chat:t1', triggerIds: ['2'], strength: 'explicit',
      actor: member, basis: { via: 'listed' }, policyVersion: 'v1', startedAt: '2026-09-23T00:00:00Z', deadline: '2026-09-24T00:00:00Z' } })
    expect(followupOwners(trigger('2'), h.repo)).toEqual([])
    expect(h.engine.decide('2', { kind: 'ignore', reason: 'chat', evalId: 'e-legacy' })).toMatchObject({ kind: 'ignore',
      triggerIds: ['2'] })
    expect(h.repo.tickets.get(ticketId)!.ended).toBeUndefined()
  })
})
describe('interrupted assignments', () => {
  it.each(['unread', 'read'])('recovers a %s human follow-up after a legacy waiting report without replaying the probe', receipt => {
    const h = harness(), id = accepted(h).ticketId!
    h.engine.report(id, { state: 'waiting', summary: 'Awaiting next input' })
    h.tick(1)
    expect(h.engine.requestStatus(id)).toBe(true)
    const probe = h.repo.tickets.get(id)!.undelivered[0]!
    h.settle()
    h.tick(1)
    h.engine.receive(trigger('2', { actor: guest }))
    h.settle()
    if (receipt === 'read') h.read(id)
    const ticket = h.repo.tickets.get(id)!, legacy = runningAssignment(ticket)!
    const followup = ticket.inputs.at(-1)!
    expect(ticket.undelivered).toEqual([])
    expect(followup).toMatchObject({ kind: 'trigger', triggerId: '2', human: true, deliveredTo: legacy.id })
    if (receipt === 'read') expect(followup.kind === 'trigger' && followup.readAt! > legacy.report!.at).toBe(true)
    else expect(followup).toMatchObject({ readAt: null })
    // A pre-upgrade row has no execution record and keeps the probe marker on the old report.
    delete legacy.execution
    Object.assign(legacy.report!, { statusRequestId: probe, statusDelivered: true })
    h.repo.tickets.save(ticket)
    h.engine.assignmentInterrupted(id, legacy.id)
    const recovered = h.repo.tickets.get(id)!
    expect(recovered.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    expect(recovered.inputs.at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('host restarted') })
    const replay = receipt === 'read' ? [] : [followup.id]
    expect(recovered.undelivered).toEqual([...replay, recovered.inputs.at(-1)!.id])
    h.settle()
    expect(h.delivered.map(([, input]) => input)).toEqual([probe, followup.id, ...replay, recovered.inputs.at(-1)!.id])
  })
  it('requeues an unread human follow-up despite an open pull request subscription', () => {
    const h = harness(), id = accepted(h).ticketId!
    h.engine.bindThread(id, { source: 'github', id: '7' }, true)
    h.engine.report(id, { state: 'progress', summary: 'Awaiting review on the pull request' })
    h.tick(1)
    h.engine.receive(trigger('2', { actor: guest }))
    h.settle()
    const ticket = h.repo.tickets.get(id)!, assignment = runningAssignment(ticket)!
    const followup = ticket.inputs.at(-1)!
    expect(h.repo.threads.get('github:7')?.subscriptions).toContain(id)
    expect(ticket.undelivered).toEqual([])
    expect(followup).toMatchObject({ kind: 'trigger', human: true, deliveredTo: assignment.id, readAt: null })
    h.engine.assignmentInterrupted(id, assignment.id)
    const recovered = h.repo.tickets.get(id)!
    expect(recovered.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    expect(recovered.inputs.at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('host restarted') })
    expect(recovered.undelivered).toEqual([followup.id, recovered.inputs.at(-1)!.id])
  })
  it.each(['progress', 'waiting', 'ready'] as const)('requeues an unread authorized parent append despite an open pull request and a preceding step reporting %s', state => {
    const source = 'delegation'
    const authority = { delegationId: 'request', parentInstanceId: 'parent', parentTicketId: 'parent-ticket',
      parentAssignmentId: 'parent-assignment', parentDecisionId: 'parent-decision', tools: ['read'] } as const
    const authorized = new Map<string, string>()
    const h = harness({}, { delegation: {
      authorize: item => authorized.get(item.id) === JSON.stringify(item) ? authority : undefined,
      revalidate: mandate => mandate.basis.via === 'delegation' && mandate.basis.delegation.delegationId === authority.delegationId,
    } })
    const command = (id: string, text: string, target?: Ticket): Trigger => ({
      id, text, source, actor: { source, id: authority.parentInstanceId }, human: false, addressed: 'direct',
      threads: [{ source, id }], at: '2026-09-23T00:00:00.000Z', meta: {},
      dispatch: { commandId: id, operation: target ? 'append' : 'new', payloadHash: key(id, text), expectedInitialRecipients: [],
        ...(target && { targetTicketId: target.id, controlPrecondition: { mandateDecisionId: target.decisionId } }) },
    })
    const start = command('start', 'Check the change')
    authorized.set(start.id, JSON.stringify(start))
    h.engine.receive(start)
    const id = h.engine.decide('start', { kind: 'accept', title: 'Inspect', scope: 'Read only', reason: 'Requested' }).ticketId!
    h.settle()
    h.engine.bindThread(id, { source: 'github', id: '7' }, true)
    const progress = h.engine.report(id, { state: 'progress', summary: 'Awaiting review' })
    h.tick(1)
    const append = command('append', 'Check another file', progress)
    authorized.set(append.id, JSON.stringify(append))
    h.engine.receive(append)
    h.engine.attach(id, 'append')
    h.settle()
    if (state !== 'progress') {
      h.tick(1)
      h.engine.report(id, { state, summary: 'The preceding step finished' })
    }
    const ticket = h.repo.tickets.get(id)!, assignment = runningAssignment(ticket)!
    const followup = ticket.inputs.at(-1)!
    expect(h.repo.threads.get('github:7')?.subscriptions).toContain(id)
    expect(ticket.undelivered).toEqual([])
    expect(followup).toMatchObject({ kind: 'trigger', delegated: true, deliveredTo: assignment.id, readAt: null })
    expect(followup).not.toHaveProperty('human')
    if (state !== 'progress') {
      expect(h.engine.workerQuiet(id, assignment.id, assignment.execution!.revision)).toBeUndefined()
      expect(h.engine.mayResumeWorker(id, assignment.id)).toBe(true)
    }
    h.engine.assignmentInterrupted(id, assignment.id)
    const recovered = h.repo.tickets.get(id)!
    expect(recovered.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    expect(recovered.inputs.at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('host restarted') })
    expect(recovered.undelivered).toEqual([followup.id, recovered.inputs.at(-1)!.id])
  })
  it('retains the queued continuation for a read follow-up across quiet and restart with an open pull request', () => {
    const h = harness(), id = accepted(h).ticketId!
    h.engine.bindThread(id, { source: 'github', id: '7' }, true)
    h.engine.report(id, { state: 'waiting', summary: 'Awaiting review' })
    h.tick(1)
    h.engine.receive(trigger('2', { actor: guest }))
    h.settle()
    h.read(id)
    const current = () => runningAssignment(h.repo.tickets.get(id)!)!
    const assignment = current()
    expect(h.engine.mayResumeWorker(id, assignment.id)).toBe(true)
    h.engine.workerQuiet(id, assignment.id, assignment.execution!.revision)
    const request = current().execution!.requestId!
    expect(current().execution).toMatchObject({ disposition: 'queued', attempts: 1 })
    expect(h.engine.mayResumeWorker(id, assignment.id, request)).toBe(true)
    vi.mocked(h.executor.deliver).mockClear()
    h.engine.assignmentInterrupted(id, assignment.id)
    expect(current().execution?.requestId).toBe(request)
    expect(h.executor.deliver).toHaveBeenCalledOnce()
    h.engine.continuationAccepted(id, assignment.id, request)
    expect(h.engine.mayResumeWorker(id, assignment.id)).toBe(true)
    h.engine.assignmentInterrupted(id, assignment.id)
    expect(h.repo.tickets.get(id)!.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    expect(h.repo.tickets.get(id)!.undelivered).toEqual([h.repo.tickets.get(id)!.inputs.at(-1)!.id])
    expect(h.repo.tickets.get(id)!.inputs.at(-1)).toMatchObject({ text: expect.stringContaining('host restarted') })
  })
  it('orders follow-up reads and identical progress reports within one millisecond on an open pull request', () => {
    const h = harness(), id = accepted(h).ticketId!
    h.engine.bindThread(id, { source: 'github', id: '7' }, true)
    const progress = { state: 'progress', summary: 'Awaiting review' } as const
    const original = runningAssignment(h.engine.report(id, progress))!
    for (const message of ['2', '3']) {
      h.engine.receive(trigger(message, { actor: guest }))
      h.settle()
      h.read(id)
      expect(h.repo.tickets.get(id)!.inputs.at(-1)).toMatchObject({ readAt: original.report!.at })
      expect(h.engine.mayResumeWorker(id, original.id)).toBe(true)
      if (message === '2') {
        const updated = h.engine.report(id, progress)
        expect(runningAssignment(updated)!.report?.at).toBe(original.report!.at)
        expect(h.engine.mayResumeWorker(id, original.id)).toBe(false)
        h.engine.assignmentInterrupted(id, original.id)
        expect(h.repo.tickets.get(id)!.assignments).toHaveLength(1)
      }
    }
    h.engine.assignmentInterrupted(id, original.id)
    expect(h.repo.tickets.get(id)!.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    expect(h.repo.tickets.get(id)!.undelivered).toEqual([h.repo.tickets.get(id)!.inputs.at(-1)!.id])
  })
  it('keeps waiting on an open pull request for an unread machine update without verified authority', () => {
    const h = harness(), id = accepted(h).ticketId!
    const pr = { source: 'github', id: '7' }
    h.engine.bindThread(id, pr, true)
    h.engine.report(id, { state: 'progress', summary: 'Awaiting review' })
    h.engine.receive(trigger('2', { source: 'delegation', actor: { source: 'delegation', id: 'parent' }, human: false, threads: [pr] }))
    h.settle()
    const ticket = h.repo.tickets.get(id)!
    expect(ticket.inputs.at(-1)).toMatchObject({ kind: 'trigger', readAt: null })
    expect(ticket.inputs.at(-1)).not.toHaveProperty('delegated')
    h.engine.assignmentInterrupted(id, runningAssignment(ticket)!.id)
    expect(h.executor.start).toHaveBeenCalledTimes(1)
  })
  it('advances identical progress once after reading a new follow-up and keeps waiting on the pull request', () => {
    const h = harness(), id = accepted(h).ticketId!
    h.engine.bindThread(id, { source: 'github', id: '7' }, true)
    const report = { state: 'progress', summary: 'Awaiting review' } as const
    const first = runningAssignment(h.engine.report(id, report))!.report!
    h.tick(1)
    h.engine.receive(trigger('2', { actor: guest }))
    h.settle()
    h.read(id)
    h.tick(1)
    const updated = runningAssignment(h.engine.report(id, report))!
    expect(updated.report!.at > first.at).toBe(true)
    h.tick(1)
    expect(runningAssignment(h.engine.report(id, report))!.report).toEqual(updated.report)
    h.engine.assignmentInterrupted(id, updated.id)
    expect(h.repo.tickets.get(id)!.assignments).toHaveLength(1)
    expect(h.executor.start).toHaveBeenCalledTimes(1)
  })
  it('keeps waiting on an open pull request after reporting on the last human follow-up', () => {
    const h = harness(), id = accepted(h).ticketId!
    h.engine.bindThread(id, { source: 'github', id: '7' }, true)
    h.engine.receive(trigger('2', { actor: guest }))
    h.settle()
    h.read(id)
    h.tick(1)
    const progress = h.engine.report(id, { state: 'progress', summary: 'Awaiting review on the pull request' })
    h.engine.assignmentInterrupted(id, runningAssignment(progress)!.id)
    expect(h.repo.tickets.get(id)!.assignments).toHaveLength(1)
    expect(h.executor.start).toHaveBeenCalledTimes(1)
  })
  it('does not restart an interrupted progress turn with an open pull request subscription', () => {
    const h = harness(), id = accepted(h).ticketId!
    h.engine.bindThread(id, { source: 'github', id: '7' }, true)
    const progress = h.engine.report(id, { state: 'progress', summary: 'Awaiting review on the pull request' })
    const assignment = runningAssignment(progress)!
    expect(assignment.execution?.turnPurpose).toBe('work')
    expect(h.repo.threads.get('github:7')?.subscriptions).toContain(id)
    h.engine.assignmentInterrupted(id, assignment.id)
    const waiting = h.repo.tickets.get(id)!
    expect(waiting.assignments).toHaveLength(1)
    expect(runningAssignment(waiting)?.report).toEqual(assignment.report)
    expect(waiting.undelivered).toEqual([])
    expect(h.executor.start).toHaveBeenCalledTimes(1)
    expect(h.executor.deliver).not.toHaveBeenCalled()
  })
  it('starts an Assignment interrupted mid-work again with a note, and hands one that waits what waits for it', () => {
    const h = harness()
    const interrupted = accepted(h).ticketId!
    const first = h.repo.tickets.get(interrupted)!.assignments[0]!
    const waiting = accepted(h, '2', 't2').ticketId!
    h.engine.report(waiting, { state: 'waiting', summary: 'done for now' })
    h.engine.receive(trigger('3', { threads: [{ source: 'chat', id: 't2' }] }))
    vi.mocked(h.executor.start).mockClear(); vi.mocked(h.executor.deliver).mockClear()
    // The Executor reports each Assignment that was running; a fact about one that no longer runs is dropped.
    for (const id of [interrupted, waiting]) h.engine.assignmentInterrupted(id, runningAssignment(h.repo.tickets.get(id)!)!.id)
    h.engine.assignmentInterrupted(interrupted, first.id)
    const ticket = h.repo.tickets.get(interrupted)!
    expect(ticket.assignments).toEqual([expect.objectContaining({ id: first.id, state: 'ended', endedReason: 'hostRestarted' }),
      expect.objectContaining({ state: 'pending' })])
    expect(ticket.inputs).toEqual([expect.objectContaining({ kind: 'text', text: expect.stringContaining('The host restarted') })])
    expect(ticket.undelivered).toEqual([ticket.inputs[0]!.id])
    expect(h.executor.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: interrupted }), ticket.assignments[1])
    // A worker that waits keeps its Session and gets what waits for it.
    expect(h.repo.tickets.get(waiting)!.assignments).toHaveLength(1)
    expect(h.executor.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: waiting }), expect.objectContaining({ state: 'running' }))
  })
  it('starts again a worker that reported but then got a person\'s message, which it was working on', () => {
    const h = harness()
    const other = accepted(h, '2', 't2').ticketId!
    h.engine.report(other, { state: 'waiting', summary: 'done for now' })
    h.tick(1); h.engine.receive(trigger('3', { actor: guest, threads: [{ source: 'chat', id: 't2' }] })); h.settle()
    const running = runningAssignment(h.repo.tickets.get(other)!)!
    expect(running.deliveredAt! > running.report!.at).toBe(true)
    h.engine.assignmentInterrupted(other, running.id)
    expect(h.repo.tickets.get(other)!.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
  })
})
describe('pause', () => {
  it('lets no Eval expire while processing is paused, and moves its deadline on by the pause\'s length', () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    h.engine.candidateDelivered(h.requests[0]!.evalId)
    const deadline = Date.parse(h.repo.threads.get('chat:t1')!.evaluating!.deadline)
    h.tick(30); h.setPaused(true); h.pump()
    // Paused past the deadline, the Eval waits.
    h.tick(300); h.pump()
    expect(h.engine.candidate('1')).toBeDefined()
    h.setPaused(false); h.pump()
    expect(Date.parse(h.repo.threads.get('chat:t1')!.evaluating!.deadline)).toBe(deadline + 300_000)
    h.tick(29); h.pump()
    expect(h.engine.candidate('1')).toBeDefined()
    // Expired, it queues the Trigger again for a fresh Eval.
    h.tick(1); h.pump()
    expect(h.engine.candidate('1')?.evalId).not.toBe(h.requests[0]!.evalId)
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([])
  })
})
describe('policy change', () => {
  it('tells only the live tickets a change bears on how it does, and restarts in-flight evals under the new version', async () => {
    const h = harness()
    const decision = accepted(h)
    const other = accepted(h, '3', 't3').ticketId!
    h.engine.receive(trigger('2', { threads: [{ source: 'chat', id: 't2' }] })); h.pump()
    const effect = { rules: [{ id: 'copy', name: 'Copy', change: 'changed' as const, instruction: 'Fix typos only.' }] }
    h.setVersion('v2'); h.engine.policyChanged('v1', 'v2', new Map([[decision.ticketId!, effect]]))
    expect(h.repo.tickets.get(decision.ticketId!)!.inputs).toEqual([expect.objectContaining({ kind: 'policy-changed', from: 'v1', to: 'v2', effect })])
    expect(h.repo.tickets.get(other)!.inputs.filter(input => input.kind === 'policy-changed')).toEqual([])
    expect(h.repo.decisions.byThread('chat:t2')).toEqual([expect.objectContaining({ kind: 'unavailable', reason: [{ code: 'policyChanged' }] })])
    expect(h.repo.threads.get('chat:t2')?.pending).toEqual(['2'])
    h.pump()
    expect(h.requests.at(-1)).toMatchObject({ policyVersion: 'v2', triggers: [expect.objectContaining({ id: '2' })] })
    const told = h.repo.tickets.get(decision.ticketId!)!.inputs.find(input => input.kind === 'policy-changed')!
    expect(h.delivered).toEqual([[decision.ticketId, told.id]])
  })
  it('does not start evals while paused', async () => {
    const h = harness({ paused: true })
    h.engine.receive(trigger('1')); h.pump()
    expect(h.assessor.request).not.toHaveBeenCalled()
  })
})

describe('worker reports', () => {
  it('asks, keeps, replaces and clears the question for a person, and says which question a report replaced', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const asked = h.engine.report(ticketId, { state: 'progress', summary: 'need a call', question: 'Which color?', askedBy: '1' })
    expect(asked.attention).toMatchObject({ question: 'Which color?', triggerId: '1' })
    expect(h.engine.report(ticketId, { state: 'blocked', summary: 'still waiting' }).attention).toEqual(asked.attention)
    expect(h.withdrawn).toEqual([])
    const replaced = h.engine.report(ticketId, { state: 'progress', summary: 'other question', question: 'Which size?' })
    expect(replaced.attention).toMatchObject({ question: 'Which size?' })
    expect(replaced.attention).not.toHaveProperty('triggerId')
    // The replaced question is withdrawn from the outbox if its message has not gone out yet.
    expect(h.withdrawn).toEqual([key('attention-reply', asked.attention!.id)])
    const cleared = h.engine.report(ticketId, { state: 'progress', summary: 'answered', question: null })
    expect(cleared).not.toHaveProperty('attention')
    expect(h.withdrawn).toEqual([key('attention-reply', asked.attention!.id), key('attention-reply', replaced.attention!.id)])
  })
  it('ends the ticket on a final report: dropped drops it, ready completes it unless it follows a Source\'s Thread that is open', () => {
    const outcome = (state: 'ready' | 'dropped' | 'failed', follows: boolean, closed = false) => {
      const h = harness()
      const ticketId = accepted(h).ticketId!
      h.engine.report(ticketId, { state: 'progress', summary: 'asking', question: 'Merge it?' })
      if (follows) h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-9' }, false)
      if (follows) h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-10' }, true)
      // Work resumed after both closed ends with its ready report, using the latest close outcome.
      if (closed) {
        h.engine.threadClosed({ source: 'gh', id: 'pr-9' }, 'closed', '2026-09-22T00:00:00Z')
        h.engine.threadClosed({ source: 'gh', id: 'pr-10' }, 'merged', '2026-09-22T00:00:01Z')
      }
      h.engine.report(ticketId, { state, summary: 'done' })
      return h.repo.tickets.get(ticketId)!
    }
    expect(outcome('dropped', true)).toMatchObject({ ended: { by: 'executor', outcome: 'dropped' } })
    expect(outcome('dropped', true).ended).not.toHaveProperty('reason')
    expect(outcome('ready', false)).toMatchObject({ ended: { outcome: 'completed' } })
    expect(outcome('ready', false)).not.toHaveProperty('attention')
    expect(outcome('ready', true)).toMatchObject({ follows: [{ thread: 'gh:pr-9', own: false }, { thread: 'gh:pr-10', own: true }],
      assignments: [expect.objectContaining({ report: expect.objectContaining({ state: 'ready' }) })] })
    expect(outcome('ready', true)).not.toHaveProperty('ended')
    expect(outcome('ready', true)).not.toHaveProperty('attention')
    expect(outcome('ready', true, true)).toMatchObject({ ended: { outcome: 'merged' } })
    expect(outcome('failed', false)).toMatchObject({ attention: { question: 'Merge it?' } })
    expect(outcome('failed', false)).not.toHaveProperty('ended')
  })
  it('refuses a question with a result or an answer, and questions or answers that name no person\'s message of the ticket', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.receive(trigger('2', { human: false, threads: [{ source: 'chat', id: 't1' }] }))
    h.engine.receive(trigger('4', { threads: [{ source: 'chat', id: 'elsewhere' }] }))
    const report = (extra: object) => () => h.engine.report(ticketId, { state: 'progress', summary: 'x', ...extra })
    expect(report({ state: 'ready', question: 'Q?' })).toThrow(new UserError('questionWithResult'))
    expect(report({ question: 'Q?', answers: '1' })).toThrow(new UserError('questionWithResult'))
    expect(report({ askedBy: '1' })).toThrow(new UserError('askerWithoutQuestion'))
    expect(report({ question: 'Q?', askedBy: '2' })).toThrow(new UserError('notAsker'))
    expect(report({ answers: '4' })).toThrow(new UserError('notAnswerable'))
    expect(report({ answers: '1' })()).toMatchObject({ answers: ['1'] })
  })
  it('refuses a report on an ended ticket', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.stopTicket(ticketId)
    expect(() => h.engine.report(ticketId, { state: 'progress', summary: 'x' })).toThrow(new UserError('ticketEnded'))
  })
})
describe('outcomes', () => {
  it('records how a ticket ended', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.stopTicket(ticketId, 'Human asked to stop')
    expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ by: 'human', outcome: 'stopped', reason: 'Human asked to stop' })
    expect(ticketOutcome(h.repo.tickets.get(ticketId)!)).toBe('stopped')
    expect(ticketOutcome({})).toBeUndefined()
  })
})
describe('attach', () => {
  it('sends the routing note for a message the worker has, ends an Eval that holds only that message, and refuses a ticket a person stopped or the Policy no longer holds', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.receive(trigger('2', { actor: guest })); h.pump()
    expect(h.delivered.map(([, input]) => input)).toEqual([key('input', ticketId, 'trigger', '2')])
    // The follow-up reached the ticket without an Eval, and is its worker's to judge; sent to Eval again by a person, it is judged there.
    expect(h.engine.candidate('2')).toBeUndefined()
    expect(() => h.engine.attach(ticketId, '2')).toThrow(new UserError('workerDecides', { tickets: ticketId }))
    expect(h.engine.reevaluate('2')).toBe(true); h.pump()
    expect(h.engine.candidate('2')).toBeDefined()
    const attached = h.engine.attach(ticketId, '2', 'The guest asks for the same fix'); h.settle()
    expect(attached.inputs).toEqual([expect.objectContaining({ triggerId: '2' }), expect.objectContaining({ triggerId: '2', note: 'The guest asks for the same fix' })])
    expect(h.delivered.map(([, input]) => input)).toEqual(attached.inputs.map(input => input.id))
    expect(h.engine.candidate('2')).toBeUndefined()
    expect(h.repo.decisions.byThread('chat:t1').at(-1)).toMatchObject({ kind: 'ignore', reason: [{ code: 'routed', values: { ticket: ticketId } }] })
    // A note for a message that still waits for the worker goes out with it, as for one a person sent to Eval at once.
    h.engine.receive(trigger('5', { actor: guest })); h.engine.reevaluate('5')
    expect(h.engine.attach(ticketId, '5', 'Same fix again').inputs.at(-1)).toMatchObject({ triggerId: '5', note: 'Same fix again' })
    h.settle()
    h.engine.report(ticketId, { state: 'ready', summary: 'done' })
    h.setVersion('revoked')
    expect(() => h.engine.attach(ticketId, '2')).toThrow(new UserError('mandateRevoked'))
    h.setVersion('v1')
    const stopped = accepted(h, '3', 't3').ticketId!
    h.engine.stopTicket(stopped)
    expect(() => h.engine.attach(stopped, '2')).toThrow(new UserError('ticketStopped'))
    expect(() => h.engine.attach('missing', '2')).toThrow(new UserError('unknownTicket'))
  })
  it('ends the batch Eval of a message attached to a ticket and assesses the rest again, leaving the message to that ticket', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!, other = accepted(h, '5', 't5').ticketId!
    const elsewhere = { threads: [{ source: 'chat', id: 'x' }] }
    h.engine.receive(trigger('2', elsewhere)); h.engine.receive(trigger('3', elsewhere)); h.pump()
    h.engine.attach(ticketId, '3'); h.pump()
    expect(h.repo.decisions.byThread('chat:x')).toEqual([expect.objectContaining({ kind: 'unavailable', triggerIds: ['2', '3'],
      reason: [{ code: 'routed', triggerId: '3', values: { ticket: ticketId } }] })])
    expect(h.engine.candidate('2')?.triggers.map(item => item.id)).toEqual(['2'])
    expect(followupOwners(h.repo.triggers.get('3')!, h.repo)).toEqual([ticketId])
    expect(() => h.engine.attach(other, '3')).toThrow(new UserError('workerDecides', { tickets: ticketId }))
  })
  it('names missing things apart from refusals and fills in the values', () => {
    expect([new UserError('unknownTicket').missing, new UserError('ticketEnded').missing]).toEqual([true, false])
    expect(new UserError('notAdmissible', { reason: 'not_a_member' })).toMatchObject({ code: 'notAdmissible', values: { reason: 'not_a_member' }, message: 'Trigger is not admissible: not_a_member' })
  })
})
describe('direct decisions', () => {
  it('decides an explicit request no Eval holds in a direct Eval, refuses a proactive accept without matched rules, and accepts a Trigger once', () => {
    const h = harness()
    h.engine.receive(trigger('1'))
    const decision = h.engine.decide('1', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'routed' })
    expect(decision).toMatchObject({ kind: 'accept', triggerIds: ['1'], strength: 'explicit' })
    expect(h.repo.threads.get('chat:t1')).toMatchObject({ pending: [] })
    expect(h.repo.threads.get('chat:t1')).not.toHaveProperty('evaluating')
    expect(h.engine.decide('1', { kind: 'accept', title: 'Again', scope: 'small', reason: 'routed' })).toEqual(decision)
    // A guest's follow-up reached that ticket without an Eval: its worker decides it, and only what the worker hands back can
    // become new work, under the gate's authority, inferred.
    h.engine.receive(trigger('2', { actor: guest })); h.pump()
    const ticketId = decision.ticketId!
    expect(() => h.engine.decide('2', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'rule', rules: ['r1'] }))
      .toThrow(new UserError('workerDecides', { tickets: ticketId }))
    h.engine.handback(ticketId, '2', 'A different fix')
    expect(() => h.engine.decide('2', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'proactive' })).toThrow(new UserError('notExplicit'))
    expect(h.engine.decide('2', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'rule',
      rules: ['r1'] })).toMatchObject({ kind: 'accept', strength: 'inferred' })
    expect(() => h.engine.decide('missing', { kind: 'ignore', reason: 'x' })).toThrow(new UserError('unknownTrigger'))
  })
  it('accepts an inferred candidate only on rules the Policy admits, whoever names them', () => {
    const h = harness({ admitsInferred: rules => rules.includes('enabled') })
    accepted(h)
    h.engine.receive(trigger('2', { actor: guest })); h.engine.reevaluate('2'); h.pump()
    const candidate = h.requests.at(-1)!
    expect(() => h.decide(candidate, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'rule', rules: ['disabled'] })).toThrow(new UserError('notExplicit'))
    expect(h.decide(candidate, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'rule', rules: ['enabled'] })).toMatchObject({ kind: 'accept' })
  })
  it('ends the Eval of a replayed Trigger that started a ticket, and returns that ticket\'s Decision for it', () => {
    const h = harness()
    const decision = accepted(h)
    h.tick(1)
    expect(h.engine.reevaluate('1')).toBe(true)
    h.pump()
    expect(h.engine.candidate('1')).toBeUndefined()
    expect(h.repo.decisions.byThread('chat:t1').at(-1)).toMatchObject({ kind: 'ignore', triggerIds: ['1'],
      reason: [{ code: 'startedTicket', triggerId: '1', values: { ticket: decision.ticketId } }] })
    expect(h.engine.decide('1', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'again' })).toEqual(decision)
    expect(h.repo.tickets.list()).toHaveLength(1)
    expect(() => h.engine.reevaluate('missing')).toThrow(new UserError('unknownTrigger'))
  })
  it('keeps a replayed Trigger that started a ticket out of the Eval of the Triggers queued with it', () => {
    const h = harness()
    const decision = accepted(h)
    h.engine.receive(trigger('2', { actor: guest })); h.engine.reevaluate('2'); h.engine.reevaluate('1'); h.pump()
    // The member's replayed request lends the guest's message no authority.
    expect(h.engine.candidate('1')).toBeUndefined()
    expect(h.engine.candidate('2')).toMatchObject({ strength: 'inferred', triggers: [{ id: '2' }] })
    expect(() => h.engine.decide('2', { kind: 'accept', title: 'Other', scope: 'small', reason: 'routed' })).toThrow(new UserError('notExplicit'))
    expect(h.engine.decide('1', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'again' })).toEqual(decision)
    expect(h.repo.tickets.list()).toHaveLength(1)
  })
  it('starts a ticket from a request accepted beside a replayed one, with its own origin and acknowledgement', () => {
    const h = harness()
    const first = accepted(h)
    h.tick(1); h.engine.receive(trigger('2')); h.engine.reevaluate('2'); h.engine.reevaluate('1'); h.pump()
    const second = h.decide(h.requests.at(-1)!, { kind: 'accept', title: 'Other', scope: 'small', reason: 'routed', acknowledgement: 'On it' })
    expect(second.ticketId).not.toBe(first.ticketId)
    expect(h.repo.tickets.get(second.ticketId!)!.origin).toEqual({ triggerId: '2', triggerIds: ['2'] })
    expect(h.outbox.find(message => message.id === key('ack', '2'))).toMatchObject({ text: 'On it', kind: 'acknowledgement' })
    // The replayed request still answers with the ticket it started.
    expect(h.engine.decide('1', { kind: 'accept', title: 'Again', scope: 'small', reason: 'again' })).toEqual(first)
  })

})
describe('automatic input', () => {
  it('holds back automatic Input from a worker that reported blocked or failed until a person\'s message arrives', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const bot = (id: string) => trigger(id, { human: false })
    h.engine.receive(bot('2'))
    h.engine.report(ticketId, { state: 'blocked', summary: 'needs a decision' })
    // Both pending and subsequent automated inputs stay queued on the ticket without waking the worker.
    h.engine.receive(bot('3')); h.settle()
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ undelivered: [], inputs: [expect.objectContaining({ triggerId: '2' }), expect.objectContaining({ triggerId: '3' })] })
    expect(h.delivered).toEqual([])
    h.tick(1)
    h.engine.receive(trigger('4', { actor: guest })); h.engine.receive(bot('5')); h.settle()
    expect(h.delivered.map(([, input]) => input)).toEqual([key('input', ticketId, 'trigger', '4'), key('input', ticketId, 'trigger', '5')])
  })
  it('stops waiting for a person on a person\'s message, a later report that is neither blocked nor failed, or a retry', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const ticket = () => h.repo.tickets.get(ticketId)!
    h.engine.report(ticketId, { state: 'blocked', summary: 'needs a decision' })
    expect(waitsForPerson(ticket())).toBe(true)
    expect(ticketStage(ticket())).toEqual({ stage: 'person', action: 'blocked' })
    // The worker has the person's reply, so the stale blocked report no longer holds the ticket.
    h.tick(1); h.engine.receive(trigger('2', { actor: guest })); h.settle()
    expect(waitsForPerson(ticket())).toBe(false)
    expect(ticketStage(ticket())).toEqual({ stage: 'working' })
    h.tick(1); h.engine.report(ticketId, { state: 'failed', summary: 'broke' })
    expect(waitsForPerson(ticket())).toBe(true)
    h.tick(1); h.engine.report(ticketId, { state: 'progress', summary: 'found a way' })
    expect(waitsForPerson(ticket())).toBe(false)
    h.tick(1); h.engine.report(ticketId, { state: 'blocked', summary: 'needs access' })
    h.engine.retryTicket(ticketId)
    expect(waitsForPerson(ticket())).toBe(false)
  })
  it('launches a failed launch again for a person\'s message, but not for a Policy change', () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    const ticketId = h.decide(h.requests.at(-1)!, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested' }).ticketId!
    h.engine.report(ticketId, { state: 'failed', summary: 'The prepare command failed' })
    vi.mocked(h.executor.start).mockClear()
    h.setVersion('v2'); h.engine.policyChanged('v1', 'v2')
    expect(h.executor.start).not.toHaveBeenCalled()
    h.tick(1); h.engine.receive(trigger('2', { actor: guest }))
    expect(h.executor.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ticketId }), expect.objectContaining({ state: 'pending' }))
  })
})
describe('replies', () => {
  it('acknowledges a person\'s message that reached an open ticket once, and refuses others', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    // The acknowledgement of the accept stays; a later request for one reuses it.
    expect(h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '1', text: 'On it' })).toEqual({ id: key('ack', '1'), status: 'pending', reused: true })
    expect(h.outbox.map(message => message.text)).toEqual(['ok'])
    h.engine.receive(trigger('2', { actor: guest }))
    expect(h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '2', text: 'Looking' })).toEqual({ id: key('ack', '2'), status: 'pending', reused: false })
    h.engine.receive(trigger('3', { human: false }))
    expect(() => h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '3', text: 'x' })).toThrow(new UserError('ackNotPerson'))
    h.engine.receive(trigger('6', { threads: [{ source: 'chat', id: 'elsewhere' }] }))
    expect(() => h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '6', text: 'x' })).toThrow(new UserError('notReached'))
    h.engine.stopTicket(ticketId)
    expect(() => h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '2', text: 'x' })).toThrow(new UserError('ackEnded'))
  })
  it('sends an answer only after the worker reported it, a result only for a ready ticket, and attention only for its current question', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const asked = trigger('2', { actor: guest, channel: { source: 'chat', thread: 't1', address: { message: '2' } } })
    h.engine.receive(asked)
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: '2', text: 'Yes' })).toThrow(new UserError('noAnswer'))
    h.engine.report(ticketId, { state: 'progress', summary: 'Yes', answers: '2' })
    expect(h.engine.reply({ purpose: 'answer', triggerId: '2', text: 'Yes' })).toMatchObject({ status: 'pending', reused: false })
    expect(h.outbox.at(-1)).toMatchObject({ channel: asked.channel, text: 'Yes', kind: 'reply' })
    expect(h.repo.tickets.get(ticketId)!.answers).toEqual([])
    expect(() => h.engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toThrow(new UserError('notReady'))
    h.engine.report(ticketId, { state: 'progress', summary: 'asking', question: 'Which color?', askedBy: '2' })
    expect(() => h.engine.reply({ purpose: 'attention', ticketId, question: 'Which size?', text: 'x' })).toThrow(new UserError('notAttention'))
    // Without an open question there is nothing to ask, whether or not a question is named.
    const quiet = accepted(h, '9', 't9').ticketId!
    expect(() => h.engine.reply({ purpose: 'attention', ticketId: quiet, text: 'Anything to send.' })).toThrow(new UserError('notAttention'))
    expect(() => h.engine.reply({ purpose: 'attention', ticketId: quiet, question: '', text: 'Anything to send.' })).toThrow(new UserError('notAttention'))
    const attention = h.repo.tickets.get(ticketId)!.attention!
    expect(h.engine.reply({ purpose: 'attention', ticketId, question: 'Which color?', text: 'Which color?' }).id).toBe(key('attention-reply', attention.id))
    // A question goes where the message that raised it was written.
    expect(h.outbox.at(-1)!.channel).toEqual(asked.channel)
    h.engine.report(ticketId, { state: 'ready', summary: 'Done' })
    expect(h.engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toMatchObject({ status: 'pending' })
    expect(h.outbox.at(-1)!.channel).toEqual(trigger('1').channel)
  })
})
describe('ticket commands', () => {
  it('ends a ticket by the same rule on a close and on a ready report: once no PR it opened is open, as the latest of them ended', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    // It started from someone's PR and opened its own.
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-5' }, false)
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-7' }, true)
    h.engine.threadClosed({ source: 'gh', id: 'pr-7' }, 'merged', '2026-09-23T00:00:00Z')
    expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'merged' })
    // A person's comment resumes it; its ready report ends it again as its own PR did, though the one it started from is open.
    h.tick(10); h.engine.receive(trigger('2', { threads: [{ source: 'gh', id: 'pr-5' }] })); h.settle()
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('ended')
    h.engine.report(ticketId, { state: 'ready', summary: 'Answered' })
    expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'merged' })
    // The PR it started from closing later changes nothing.
    h.engine.threadClosed({ source: 'gh', id: 'pr-5' }, 'closed', '2026-09-23T00:00:30Z')
    expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'merged' })
    // A ticket that opened no PR ends when the one it follows closes, as it did.
    const other = accepted(h, '3', 't3').ticketId!
    h.engine.bindThread(other, { source: 'gh', id: 'pr-8' }, false)
    h.engine.report(other, { state: 'ready', summary: 'Pushed to their branch' })
    expect(h.repo.tickets.get(other)).not.toHaveProperty('ended')
    h.engine.threadClosed({ source: 'gh', id: 'pr-8' }, 'closed', '2026-09-23T00:01:00Z')
    expect(h.repo.tickets.get(other)!.ended).toMatchObject({ outcome: 'closed' })
  })
  it('stops following a Thread whose Subscription a person removes', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-7' }, true)
    expect(h.engine.unsubscribe('gh:pr-7')).toBe(true)
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('follows')
    // Its ready report completes it, since it follows no Thread now.
    h.engine.report(ticketId, { state: 'ready', summary: 'Done' })
    expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'completed' })
  })
  it('follows a Source\'s Threads, and ends once no Thread of its own is open, unless resumed work has not finished', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const close = (id: string, outcome: 'merged' | 'closed', at: string) => {
      const open = h.repo.tickets.open().map(ticket => ticket.id)
      h.engine.threadClosed({ source: 'gh', id }, outcome, at)
      return open.filter(item => h.repo.tickets.get(item)!.ended)
    }
    expect(h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-9' }, false)).toMatchObject({ follows: [{ thread: 'gh:pr-9', own: false }] })
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-10' }, true)
    expect(h.repo.threads.get('gh:pr-9')!.subscriptions).toEqual([ticketId])
    // The Thread it started from closes while its own is open: it records the close and works on.
    expect(close('pr-9', 'closed', '2026-09-23T00:00:00Z')).toEqual([])
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ follows: [{ thread: 'gh:pr-9', closed: { outcome: 'closed' } }, { thread: 'gh:pr-10' }] })
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('ended')
    // Its own closes too: it ends as that one did, when it did, once.
    expect(close('pr-10', 'merged', '2026-09-23T00:00:01Z')).toEqual([ticketId])
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ ended: { by: 'executor', outcome: 'merged', at: '2026-09-23T00:00:01.000Z' } })
    expect(close('pr-10', 'merged', '2026-09-23T00:00:01Z')).toEqual([])
    expect(() => h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-11' }, true)).toThrow(new UserError('ticketEnded'))
    // A ticket retried after its PR closed but before the close was reported works on until it reports ready.
    const other = accepted(h, '2', 't2').ticketId!
    h.engine.bindThread(other, { source: 'gh', id: 'pr-12' }, true)
    h.engine.report(other, { state: 'failed', summary: 'tests fail' })
    h.tick(10); h.engine.retryTicket(other)
    expect(close('pr-12', 'closed', '2026-09-23T00:00:05Z')).toEqual([])
    expect(h.repo.tickets.get(other)!.ended).toBeUndefined()
    h.engine.report(other, { state: 'ready', summary: 'done' })
    expect(h.repo.tickets.get(other)).toMatchObject({ ended: { outcome: 'closed' } })
  })

  it('keeps one status request through delivery, then permits a new request after an identical report in the same tick', () => {
    const h = harness(), ticketId = accepted(h).ticketId!
    const ask = () => h.engine.requestStatus(ticketId)
    const report = { state: 'waiting', summary: 'idle' } as const
    h.engine.report(ticketId, report)
    expect(ask()).toBe(true)
    const queued = h.repo.tickets.get(ticketId)!
    h.tick(1)
    expect(ask()).toBe(false)
    expect(h.repo.tickets.get(ticketId)).toEqual(queued)
    expect(h.executor.deliver).toHaveBeenCalledOnce()
    h.settle()
    expect(ask()).toBe(false)
    h.engine.note(ticketId, 'Another input must not duplicate the request')
    h.settle()
    expect(ask()).toBe(false)
    for (let i = 0; i < 2; i++) {
      h.engine.report(ticketId, report)
      expect(ask()).toBe(true)
      h.settle()
      expect(ask()).toBe(false)
    }
    const requests = h.delivered.filter(([, id]) => id.startsWith('status:'))
    expect(requests).toHaveLength(3)
    expect(new Set(requests.map(([, id]) => id)).size).toBe(3)
    h.engine.stopTicket(ticketId)
    expect(ask()).toBe(false)
    expect(h.repo.tickets.get(ticketId)!.undelivered).toEqual([])
  })

  it('settles a delivered status request when the turn ends without another report', () => {
    const h = harness(), ticketId = accepted(h).ticketId!
    const waiting = h.engine.report(ticketId, { state: 'waiting', summary: 'idle' })
    const assignmentId = runningAssignment(waiting)!.id
    for (let turn = 0; turn < 2; turn++) {
      expect(h.engine.requestStatus(ticketId)).toBe(true)
      expect(h.engine.requestStatus(ticketId)).toBe(false)
      h.settle()
      expect(h.engine.requestStatus(ticketId)).toBe(false)
      h.engine.turnEnded(ticketId, assignmentId)
      expect(ticketStage(h.repo.tickets.get(ticketId)!)).toEqual({ stage: 'idle' })
    }
    // A later, unrelated input cannot put the previous request back in flight.
    h.tick(1)
    h.engine.note(ticketId, 'New evidence')
    h.settle()
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    expect(h.delivered.filter(([, id]) => id.startsWith('status:'))).toHaveLength(2)
  })

  it('keeps the delivered status request active when the preceding turn ended in the same millisecond', () => {
    const h = harness(), ticketId = accepted(h).ticketId!
    const assignmentId = runningAssignment(h.engine.report(ticketId, { state: 'waiting', summary: 'idle' }))!.id
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    const status = h.repo.tickets.get(ticketId)!.undelivered[0]!
    h.engine.turnEnded(ticketId, assignmentId)
    h.engine.inputsDelivered(ticketId, assignmentId, [status])
    expect(h.engine.requestStatus(ticketId)).toBe(false)
    expect(h.executor.deliver).toHaveBeenCalledOnce()
    h.engine.turnEnded(ticketId, assignmentId)
    expect(h.engine.requestStatus(ticketId)).toBe(true)
  })

  it('never revives a settled status request when a previously queued user message reaches the worker later', () => {
    const h = harness(), ticketId = accepted(h).ticketId!
    const assignmentId = runningAssignment(h.engine.report(ticketId, { state: 'waiting', summary: 'idle' }))!.id
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    h.engine.receive(trigger('2'))
    const [status, user] = h.repo.tickets.get(ticketId)!.undelivered
    expect(status).toMatch(/^status:/)
    expect(user).toBeDefined()
    h.engine.inputsDelivered(ticketId, assignmentId, [status!])
    h.tick(1)
    h.engine.turnEnded(ticketId, assignmentId)
    const settled = h.repo.tickets.get(ticketId)!
    expect(settled.undelivered).toEqual([user])
    expect(runningAssignment(settled)!.report).not.toHaveProperty('statusRequestId')
    h.tick(1)
    h.engine.inputsDelivered(ticketId, assignmentId, [user!])
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    expect(h.engine.requestStatus(ticketId)).toBe(false)
    expect(h.repo.tickets.get(ticketId)!.inputs.filter(item => item.id.startsWith('status:'))).toHaveLength(2)
  })

  it('keeps a status request pending if an earlier turn ended before its delivery', () => {
    const h = harness(), ticketId = accepted(h).ticketId!
    const waiting = h.engine.report(ticketId, { state: 'waiting', summary: 'idle' })
    const assignmentId = runningAssignment(waiting)!.id
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    h.tick(1)
    h.engine.turnEnded(ticketId, assignmentId)
    expect(h.engine.requestStatus(ticketId)).toBe(false)
    h.tick(1)
    h.settle()
    expect(h.engine.requestStatus(ticketId)).toBe(false)
    h.engine.turnEnded(ticketId, assignmentId)
    expect(h.engine.requestStatus(ticketId)).toBe(true)
  })

  it.each(['failed', 'blocked', 'delivery'] as const)('expires an undelivered status request on %s before retry, keeping the user input', state => {
    const h = harness(), ticketId = accepted(h).ticketId!
    const waiting = h.engine.report(ticketId, { state: 'waiting', summary: 'idle' })
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    const status = h.repo.tickets.get(ticketId)!.inputs.at(-1)!
    h.engine.receive(trigger('2'))
    const message = h.repo.tickets.get(ticketId)!.inputs.at(-1)!
    expect(message.kind).toBe('trigger')
    if (state === 'delivery') h.engine.deliveryFailed(ticketId, runningAssignment(waiting)!.id, 'unavailable')
    else expect(h.engine.report(ticketId, { state, summary: 'unable to continue' }).undelivered).toEqual([message.id])
    const retried = h.engine.retryTicket(ticketId)
    expect(retried.inputs).toContainEqual(status)
    expect(retried.undelivered).toEqual([message.id])
    h.settle()
    expect(h.delivered).toEqual([[ticketId, message.id]])
    h.engine.report(ticketId, { state: 'waiting', summary: 'idle' })
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    h.settle()
    expect(h.delivered.at(-1)![1]).toMatch('status:' + ticketId + ':' + retried.assignments.at(-1)!.id + ':')
  })

  it('leaves questions and pending reviews intact and scopes a status request to its running assignment', () => {
    const h = harness({}, { resultReview: { request: vi.fn() } }), ticketId = accepted(h).ticketId!
    const ticket = () => h.repo.tickets.get(ticketId)!
    const waiting = { state: 'waiting', summary: 'idle' } as const
    const question = h.engine.report(ticketId, { ...waiting, question: 'Which version?' })
    expect(h.engine.requestStatus(ticketId)).toBe(false)
    expect(ticket()).toEqual(question)
    h.engine.report(ticketId, { ...waiting, question: null })
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    h.settle()
    h.engine.report(ticketId, { state: 'failed', summary: 'Missing material' })
    h.engine.retryTicket(ticketId); h.settle()
    h.engine.report(ticketId, waiting)
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    h.settle()
    const current = runningAssignment(ticket())!
    const review = h.engine.stageResultReview(ticketId, current.id, 'evidence', 'Checked')
    const held = ticket()
    expect(h.engine.requestStatus(ticketId)).toBe(false)
    expect(ticket()).toEqual(held)
    expect([...h.engine.router.reviewRelays()]).toEqual([review.id])
    expect(h.engine.resolveResultReview(ticketId, current.id, review.id, { kind: 'accept', summary: 'Verified' }).ended?.outcome).toBe('completed')
  })

  it('retries a ticket that reported failed with a new Assignment, and asks for status only after the worker has reported', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    expect(() => h.engine.retryTicket(ticketId)).toThrow(new UserError('notRetryable'))
    expect(h.engine.requestStatus(ticketId)).toBe(false)
    expect(h.repo.tickets.get(ticketId)!.inputs).toEqual([])
    h.engine.report(ticketId, { state: 'waiting', summary: 'idle' })
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    expect(h.repo.tickets.get(ticketId)!.inputs).toEqual([expect.objectContaining({ kind: 'text', text: expect.stringContaining('status-only') })])
    h.engine.report(ticketId, { state: 'failed', summary: 'broke' })
    const retried = h.engine.retryTicket(ticketId)
    expect(retried.assignments).toEqual([expect.objectContaining({ state: 'ended', endedReason: 'retried' }), expect.objectContaining({ state: 'pending' })])
    expect(h.executor.stop).toHaveBeenCalledOnce()
    expect(h.executor.start).toHaveBeenLastCalledWith(expect.objectContaining({ id: ticketId }), retried.assignments[1])
  })
})
describe('failed deliveries', () => {
  it('forgets a failed delivery once a new Assignment takes over or the ticket ends', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const failed = () => {
      h.engine.deliveryFailed(ticketId, runningAssignment(h.repo.tickets.get(ticketId)!)!.id, 'Session busy')
      expect(h.repo.tickets.get(ticketId)!.delivery).toMatchObject({ error: 'Session busy' })
    }
    failed()
    h.engine.report(ticketId, { state: 'blocked', summary: 'needs access' })
    h.engine.retryTicket(ticketId); h.settle()
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('delivery')
    failed()
    h.engine.stopTicket(ticketId)
    expect(h.repo.tickets.get(ticketId)).not.toHaveProperty('delivery')
  })
})
describe('problems', () => {
  it('dismisses the problem an unavailable Decision shows, and only such a Decision', () => {
    const h = harness()
    const decision = accepted(h)
    expect(() => h.engine.dismiss(decision.id)).toThrow(new UserError('unknownProblem'))
    h.engine.receive(trigger('2', { threads: [{ source: 'chat', id: 't2' }] })); h.pump()
    const unavailable = h.decide(h.requests.at(-1)!, { kind: 'unavailable', reason: 'model down' })
    expect(h.engine.dismiss(unavailable.id)).toMatchObject({ kind: 'unavailable', dismissed: true })
    expect(h.repo.decisions.get(unavailable.id)).toMatchObject({ dismissed: true })
  })
})
describe('retry after a failed delivery', () => {
  it('starts a new Assignment for a ticket whose Input keeps failing to reach its worker, which takes the Input', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'failed', summary: 'tests fail' })
    // A person's answer goes to the failed worker, and delivering it fails.
    h.tick(5); h.engine.receive(trigger('2'))
    const answered = h.repo.tickets.get(ticketId)!
    expect(answered.undelivered).toHaveLength(1)
    h.engine.deliveryFailed(ticketId, runningAssignment(answered)!.id, 'Session gone')
    expect(ticketStage(h.repo.tickets.get(ticketId)!)).toEqual({ stage: 'person', action: 'delivery' })
    const retried = h.engine.retryTicket(ticketId)
    expect(retried.assignments.map(item => item.state)).toEqual(['ended', 'pending'])
    expect(retried).not.toHaveProperty('delivery')
    expect(retried.undelivered).toHaveLength(1)
  })
})
describe('Evals across Policy versions, revoked Mandates and mixed batches', () => {
  it('queues an Eval\'s batch again when it is decided under an older Policy, such as after an upgrade changed the version', () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    const candidate = h.requests.at(-1)!
    // An upgrade changes the version without a Policy change being reported.
    h.setVersion('v2')
    expect(h.decide(candidate, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'r' })).toMatchObject({ kind: 'unavailable', reason: [{ code: 'policyChanged' }] })
    expect(h.repo.threads.get('chat:t1')).toMatchObject({ pending: ['1'] })
    h.pump()
    expect(h.requests.at(-1)).toMatchObject({ policyVersion: 'v2', triggers: [expect.objectContaining({ id: '1' })] })
  })
  it('queues a person\'s message for Eval when the only ticket it reached cannot resume under the Policy now, and says it reached none', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'ready', summary: 'Done' }); h.settle()
    h.setVersion('revoked')
    h.tick(5); h.engine.receive(trigger('2'))
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ undelivered: [], ended: expect.anything() })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
    expect(followupOwners(trigger('2'), h.repo)).toEqual([])
  })
  it('queues a person\'s message that waited out a pause for Eval when the ticket it reached cannot resume once the pause lifts', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'ready', summary: 'Done' }); h.settle()
    h.setPaused(true)
    h.tick(5); h.engine.receive(trigger('2')); h.pump()
    expect(h.repo.tickets.get(ticketId)!.undelivered).toHaveLength(1)
    h.setVersion('revoked'); h.setPaused(false); h.engine.evaluateDue()
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ undelivered: [], ended: expect.anything() })
    expect(h.repo.threads.get('chat:t1')!.pending.includes('2') || h.engine.candidate('2') !== undefined).toBe(true)
  })
  it('takes a new ticket\'s origin and acknowledgement from the admissible Trigger that gave its batch its strength', () => {
    const h = harness()
    h.engine.receive(trigger('1'))
    h.tick(1); h.engine.receive(trigger('2', { human: false, actor: { source: 'chat', id: 'ci-bot' }, channel: { source: 'chat', thread: 'chat:t1', address: { message: 'bot' } } }))
    h.pump()
    expect(h.requests.at(-1)!.triggers.map(item => item.id)).toEqual(['1', '2'])
    const decision = h.decide(h.requests.at(-1)!, { kind: 'accept', title: 'Fix', scope: 'small', reason: 'r', acknowledgement: 'ok' })
    expect(h.repo.tickets.get(decision.ticketId!)!.origin).toEqual({ triggerId: '1', triggerIds: ['1', '2'] })
    expect(h.outbox).toEqual([expect.objectContaining({ id: key('ack', '1'), channel: trigger('1').channel })])
  })
})
describe('gaps', () => {
  it('takes a mixed batch\'s strength, actor and basis from its strongest admissible Trigger, the latest of equal strength', () => {
    // A guest's message is admitted as inferred, as on a Thread a ticket follows.
    const gate: Policy['gate'] = t => t.actor.id === 'alice' ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } }
      : { admissible: true, strength: 'inferred', basis: { via: 'followup' } }
    for (const order of [['guest', 'alice'], ['alice', 'guest']]) {
      const h = harness({ gate })
      order.forEach((who, index) => { h.tick(1); h.engine.receive(trigger(String(10 + index), { actor: who === 'alice' ? member : guest })) })
      h.pump()
      const alice = String(10 + order.indexOf('alice'))
      expect(h.repo.threads.get('chat:t1')!.evaluating).toMatchObject({ strength: 'explicit', actor: member, basis: { via: 'listed' }, primary: alice })
    }
    const named = harness({ gate: t => ({ admissible: true, strength: 'explicit', basis: { via: 'listed', sender: t.actor.id } }) })
    named.engine.receive(trigger('1', { actor: { source: 'chat', id: 'bob' } }))
    named.tick(1); named.engine.receive(trigger('2', { actor: { source: 'chat', id: 'carol' } }))
    named.pump()
    expect(named.repo.threads.get('chat:t1')!.evaluating).toMatchObject({ actor: { id: 'carol' }, basis: { sender: 'carol' }, primary: '2' })
  })
  it('changes nothing and delivers nothing on a late start of an Assignment a retry replaced', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const first = h.repo.tickets.get(ticketId)!.assignments[0]!.id
    h.engine.report(ticketId, { state: 'failed', summary: 'broke' })
    h.engine.retryTicket(ticketId)
    const before = h.repo.tickets.get(ticketId)!
    const delivered = h.delivered.length
    h.engine.assignmentStarted(ticketId, first); h.settle({ launch: false })
    expect(h.repo.tickets.get(ticketId)!.assignments).toEqual(before.assignments)
    expect(h.delivered).toHaveLength(delivered)
  })
  it('records a stop that names an unknown or ended ticket as ignored', () => {
    const h = harness()
    const ended = accepted(h).ticketId!
    h.engine.report(ended, { state: 'ready', summary: 'Done' })
    for (const [id, ticketId] of [['2', 'missing'], ['3', ended]] as const) {
      h.tick(1); h.engine.receive(trigger(id, { threads: [{ source: 'chat', id: `t${id}` }] })); h.pump()
      expect(h.decide(h.requests.at(-1)!, { kind: 'stop', ticketId, reason: 'stop it' })).toMatchObject({ kind: 'ignore', reason: [{ code: 'stopUnknown' }] })
    }
    expect(h.repo.tickets.get(ended)!.ended).toMatchObject({ by: 'executor', outcome: 'completed' })
  })
  it('refuses a direct decision on a Trigger the gate does not admit, and leaves the queue as it was', () => {
    const h = harness()
    h.engine.receive(trigger('1', { human: false }))
    const pending = h.repo.threads.get('chat:t1')!.pending
    expect(() => h.engine.decide('1', { kind: 'ignore', reason: 'noise' })).toThrow(new UserError('notAdmissible', { reason: 'not human' }))
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(pending)
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([])
  })
  it('refuses to retry a ticket a person stopped after its failed report', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'failed', summary: 'broke' })
    h.engine.stopTicket(ticketId)
    expect(() => h.engine.retryTicket(ticketId)).toThrow(new UserError('notRetryable'))
  })
  it('answers a question once, sends a result only for finished work, and the same result once', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.engine.report(ticketId, { state: 'progress', summary: 'It reads the config.', answers: '2' })
    expect(h.engine.reply({ purpose: 'answer', triggerId: '2', text: 'It reads the config.' })).toMatchObject({ reused: false })
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: '2', text: 'Something else.' })).toThrow(new UserError('noAnswer'))
    expect(() => h.engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toThrow(new UserError('notReady'))
    h.engine.report(ticketId, { state: 'ready', summary: 'Done' })
    const sent = h.outbox.length
    expect(h.engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toMatchObject({ reused: false })
    expect(h.engine.reply({ purpose: 'result', ticketId, text: 'Done' })).toMatchObject({ reused: true })
    expect(h.outbox).toHaveLength(sent + 1)
    // A ticket whose PR closed unmerged, or that a person stopped, has no result to send.
    const closed = accepted(h, '5', 't5').ticketId!
    h.engine.bindThread(closed, { source: 'gh', id: 'pr-1' }, true)
    h.engine.threadClosed({ source: 'gh', id: 'pr-1' }, 'closed', '2026-09-23T00:01:00Z')
    expect(() => h.engine.reply({ purpose: 'result', ticketId: closed, text: 'x' })).toThrow(new UserError('notReady'))
    const stopped = accepted(h, '6', 't6').ticketId!
    h.engine.stopTicket(stopped)
    expect(() => h.engine.reply({ purpose: 'result', ticketId: stopped, text: 'x' })).toThrow(new UserError('notReady'))
  })
  it('keeps an Eval\'s deadline on a repeated delivery, refuses to queue a held Trigger again, and puts expired Triggers first', () => {
    const h = harness()
    h.engine.receive(trigger('1')); h.pump()
    const evalId = h.requests[0]!.evalId
    h.engine.candidateDelivered(evalId)
    const deadline = h.repo.threads.get('chat:t1')!.evaluating!.deadline
    h.tick(30); h.engine.candidateDelivered(evalId)
    expect(h.repo.threads.get('chat:t1')!.evaluating!.deadline).toBe(deadline)
    expect(h.engine.reevaluate('1')).toBe(false)
    // A Trigger that arrives meanwhile queues behind the expired one, and the fresh Eval takes both in that order.
    h.tick(1); h.engine.receive(trigger('2', { actor: guest }))
    h.tick(30); h.engine.evaluateDue()
    expect(h.repo.threads.get('chat:t1')!.evaluating!.triggerIds).toEqual(['1', '2'])
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([])
  })
})
describe('final review', () => {
  it('ignores an Eval an earlier version left holding only a Trigger that started a ticket, instead of recording it unavailable', () => {
    const h = harness()
    const decision = accepted(h)
    // An earlier version could leave an Eval holding the Trigger after it started a ticket.
    const thread = h.repo.threads.get('chat:t1')!
    h.repo.threads.save({ ...thread, evaluating: { id: 'old-eval', threadKey: 'chat:t1', triggerIds: ['1'], primary: '1', strength: 'explicit', actor: member,
      basis: { via: 'listed' }, policyVersion: 'v1', startedAt: '', deadline: '2999-01-01T00:00:00.000Z' } })
    expect(h.engine.decide('1', { kind: 'accept', title: 'Again', scope: 'small', reason: 'replayed' })).toEqual(decision)
    expect(h.repo.decisions.byThread('chat:t1').at(-1)).toMatchObject({ kind: 'ignore', reason: [{ code: 'startedTicket', triggerId: '1',
      values: { ticket: decision.ticketId } }] })
    expect(h.repo.decisions.byThread('chat:t1').some(item => item.kind === 'unavailable')).toBe(false)
    expect(h.repo.threads.get('chat:t1')).not.toHaveProperty('evaluating')
  })
  it('clears the count of expired Evals when the gate ignores what a Thread queued', () => {
    const h = harness()
    h.engine.receive(trigger('1', { human: false }))
    h.repo.threads.save({ ...h.repo.threads.get('chat:t1')!, expired: 1 })
    h.pump()
    expect(h.repo.decisions.byThread('chat:t1')).toEqual([expect.objectContaining({ kind: 'ignore' })])
    expect(h.repo.threads.get('chat:t1')).not.toHaveProperty('expired')
  })
})
describe('final review: Policy transitions', () => {
  it('tells a worker of each Policy change that bears on its ticket, also of one that repeats an earlier transition', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const effect = { requesterAllowed: false as const }
    for (const [from, to] of [['A', 'B'], ['B', 'A'], ['A', 'B']]) { h.tick(1); h.engine.policyChanged(from!, to!, new Map([[ticketId, effect]])) }
    expect(h.repo.tickets.get(ticketId)!.inputs.filter(input => input.kind === 'policy-changed')).toHaveLength(3)
  })
})
describe('final review: Threads followed for context', () => {
  it('lets a worker acknowledge or ask no one on a Thread it follows only for context', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.followForContext(ticketId, { source: 'chat', id: 'side' })
    h.tick(1); h.engine.receive(trigger('5', { threads: [{ source: 'chat', id: 'side' }], channel: { source: 'chat', thread: 'side', address: { message: '5' } } }))
    expect(() => h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '5', text: 'On it' })).toThrow(new UserError('notReached'))
    expect(() => h.engine.report(ticketId, { state: 'progress', summary: 'A question', question: 'Which page?', askedBy: '5' })).toThrow(new UserError('notAsker'))
  })
})
describe('final review: close times', () => {
  it('records a Source\'s close time in the canonical form, and keeps the ticket\'s updatedAt moving forward', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-1' }, true)
    h.tick(30)
    const before = h.repo.tickets.get(ticketId)!.updatedAt
    // GitHub gives whole seconds, and the PR merged before the ticket's last change.
    h.engine.threadClosed({ source: 'gh', id: 'pr-1' }, 'merged', '2026-09-23T00:00:05Z')
    const ended = h.repo.tickets.get(ticketId)!
    expect(ended.ended).toMatchObject({ at: '2026-09-23T00:00:05.000Z', outcome: 'merged' })
    expect(ended.follows).toEqual([{ thread: 'gh:pr-1', own: true, closed: { at: '2026-09-23T00:00:05.000Z', outcome: 'merged' } }])
    expect(ended.updatedAt >= before).toBe(true)
  })
})
describe('model-surface review', () => {
  it('resumes an ended ticket only on a person\'s message, not on a bot\'s that is attached to it', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'ready', summary: 'Done' })
    h.tick(1); h.engine.receive(trigger('2', { human: false, actor: { source: 'chat', id: 'ci' }, threads: [{ source: 'chat', id: 'ci' }] }))
    h.engine.attach(ticketId, '2')
    expect(h.repo.tickets.get(ticketId)!.ended).toBeDefined()
    // A person's message resumes it, with what waited.
    h.tick(1); h.engine.receive(trigger('3'))
    expect(h.repo.tickets.get(ticketId)!.ended).toBeUndefined()
  })
})
describe('follow-up review: turn ends', () => {
  const merge = (h: ReturnType<typeof harness>) => h.engine.threadClosed({ source: 'gh', id: 'pr-9' }, 'merged', '2026-09-23T00:00:01Z')
  it('lets a merge send to Eval only the messages its worker had no turn to read after its ready report', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-9' }, true)
    h.engine.report(ticketId, { state: 'ready', summary: 'PR ready' })
    // A person thanks the worker, which reads it in a turn and leaves it; another message comes after that turn.
    h.tick(1); h.engine.receive(trigger('2')); h.settle(); h.read(ticketId)
    h.tick(1); h.engine.turnEnded(ticketId, runningAssignment(h.repo.tickets.get(ticketId)!)!.id)
    h.tick(1); h.engine.receive(trigger('3')); h.settle()
    merge(h)
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['3'])
  })
  it('keeps a ticket open at a merge while its worker works on a message it took up, also after a progress report', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-9' }, true)
    h.engine.report(ticketId, { state: 'ready', summary: 'PR ready' })
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '2', text: 'On it' })
    // It answers another question in a progress report while it works on the message.
    h.tick(1); h.engine.report(ticketId, { state: 'progress', summary: 'Answered the other question' })
    merge(h)
    expect(h.repo.tickets.get(ticketId)!.ended).toBeUndefined()
  })
  it('ends a ticket whose close it deferred as the close did when its worker then drops the work', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-9' }, true)
    h.engine.report(ticketId, { state: 'ready', summary: 'PR ready' })
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: '2', text: 'On it' })
    merge(h)
    h.engine.report(ticketId, { state: 'dropped', summary: 'Nothing more to do' })
    expect(h.repo.tickets.get(ticketId)!.ended).toMatchObject({ outcome: 'merged' })
  })
  it('sends a message another ticket handed back to Eval when a stop on it ends the ticket that kept it', () => {
    const h = harness()
    const first = accepted(h).ticketId!
    const second = accepted(h, '2', 't2').ticketId!
    h.engine.bindThread(second, { source: 'chat', id: 't1' }, false)
    h.engine.receive(trigger('3')); h.settle()
    expect(h.engine.handback(second, '3', 'It is about the first fix')).toBe(false)
    h.engine.decide('3', { kind: 'stop', ticketId: first, reason: 'asked to stop' })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['3'])
  })
  it('gives a live ticket\'s worker again a message it had that a person sent to Eval and the main Session attached back', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.tick(1); h.engine.report(ticketId, { state: 'progress', summary: 'working' })
    h.engine.reevaluate('2'); h.pump()
    h.engine.attach(ticketId, '2')
    expect(h.repo.tickets.get(ticketId)!.inputs.filter(input => input.kind === 'trigger' && input.triggerId === '2')).toHaveLength(2)
  })
})
describe('follow-up review: turn ends and deliveries', () => {
  it('lets a stop send to Eval a message that waited for delivery when a turn ended, and reached the worker after', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'progress', summary: 'working' })
    h.tick(1); h.engine.receive(trigger('2'))
    const ticket = () => h.repo.tickets.get(ticketId)!, assignmentId = runningAssignment(ticket())!.id
    const [inputId] = ticket().undelivered
    // The turn ends while the message is on its way; it reaches the worker after, and a person stops the ticket in that turn.
    h.tick(1); h.engine.turnEnded(ticketId, assignmentId)
    h.tick(1); h.engine.inputsDelivered(ticketId, assignmentId, [inputId!])
    h.tick(1); h.engine.stopTicket(ticketId, 'not needed')
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
  })
})
describe('follow-up review: delivery times', () => {
  it('lets a stop send to Eval a message that came before the worker\'s waiting report but reached the worker after it', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.tick(1); h.engine.receive(trigger('2'))
    const ticket = () => h.repo.tickets.get(ticketId)!, assignmentId = runningAssignment(ticket())!.id
    const [inputId] = ticket().undelivered
    // The Executor reports the worker waiting while the message is on its way; it reaches the worker after, and a person stops.
    h.tick(1); h.engine.report(ticketId, { state: 'waiting', summary: 'Waiting for input' })
    h.tick(1); h.engine.inputsDelivered(ticketId, assignmentId, [inputId!])
    h.tick(1); h.engine.stopTicket(ticketId, 'not needed')
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
  })
})
describe('routing review', () => {
  it('records two stops of one follow-up that reached two tickets, made in the same moment, as two Decisions', () => {
    const h = harness()
    const first = accepted(h).ticketId!
    const second = accepted(h, '2', 't2').ticketId!
    h.engine.bindThread(second, { source: 'chat', id: 't1' }, false)
    h.engine.receive(trigger('3')); h.settle()
    const stops = [first, second].map(ticketId => h.engine.decide('3', { kind: 'stop', ticketId, reason: 'asked to stop' }))
    expect(new Set(stops.map(stop => stop.id)).size).toBe(2)
    expect(stops.map(stop => h.repo.decisions.get(stop.id)?.ticketId)).toEqual([first, second])
    expect([first, second].map(id => h.repo.tickets.get(id)!.ended?.outcome)).toEqual(['stopped', 'stopped'])
  })
})

describe('what a worker read', () => {
  /** A ticket that ended, resumed by a person's message `2`, whose new Assignment started; its Inputs wait for delivery. */
  function resumed() {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.report(ticketId, { state: 'ready', summary: 'done' })
    h.tick(1); h.engine.receive(trigger('2'))
    const assignmentId = h.repo.tickets.get(ticketId)!.assignments.at(-1)!.id
    h.tick(1); h.engine.assignmentStarted(ticketId, assignmentId)
    const [note, message] = h.repo.tickets.get(ticketId)!.undelivered as [string, string]
    return { h, ticketId, assignmentId, note, message, pending: () => h.repo.threads.get('chat:t1')!.pending }
  }
  it('sends to Eval a message that woke a ticket and reached its worker only after a progress report, at a dropped report', () => {
    const { h, ticketId, assignmentId, note, message, pending } = resumed()
    // Delivering the message fails at first; the worker reports progress, and the retry hands the message over while it
    // writes that nothing is left.
    h.engine.inputsDelivered(ticketId, assignmentId, [note])
    h.engine.deliveryFailed(ticketId, assignmentId, 'Session busy')
    h.tick(1); h.engine.report(ticketId, { state: 'progress', summary: 'Looking' })
    h.tick(1); h.engine.inputsDelivered(ticketId, assignmentId, [message])
    h.tick(1); h.engine.report(ticketId, { state: 'dropped', summary: 'Nothing to do' })
    expect(pending()).toEqual(['2'])
  })
  it('counts a message that woke a ticket as read by a later dropped report once its worker\'s Session took it into a step', () => {
    const { h, ticketId, assignmentId, note, message, pending } = resumed()
    // The Session takes it into the step its arrival starts, before the Executor records the delivery.
    h.engine.inputsRead(ticketId, [message])
    h.engine.inputsDelivered(ticketId, assignmentId, [note, message])
    h.tick(1); h.engine.report(ticketId, { state: 'progress', summary: 'Looking' })
    h.tick(1); h.engine.report(ticketId, { state: 'dropped', summary: 'Nothing to do' })
    expect(pending()).toEqual([])
  })
  it('sends to Eval at a merge a message that reached the worker after its last step, which no step took before its turn ended', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.engine.bindThread(ticketId, { source: 'gh', id: 'pr-9' }, true)
    h.engine.report(ticketId, { state: 'ready', summary: 'PR ready' })
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.tick(1); h.engine.turnEnded(ticketId, runningAssignment(h.repo.tickets.get(ticketId)!)!.id)
    h.engine.threadClosed({ source: 'gh', id: 'pr-9' }, 'merged', '2026-09-23T00:00:01Z')
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
  })
  it('counts a message a retry delivered after a failure and a turn end as read by a dropped report only once a step took it', () => {
    for (const taken of [false, true]) {
      const { h, ticketId, assignmentId, note, message, pending } = resumed()
      h.engine.inputsDelivered(ticketId, assignmentId, [note])
      h.engine.deliveryFailed(ticketId, assignmentId, 'Session busy')
      h.tick(1); h.engine.turnEnded(ticketId, assignmentId)
      h.tick(1); h.engine.inputsDelivered(ticketId, assignmentId, [message])
      if (taken) h.read(ticketId)
      h.tick(1); h.engine.report(ticketId, { state: 'dropped', summary: 'Nothing to do' })
      expect(pending()).toEqual(taken ? [] : ['2'])
    }
  })
  it('counts a message a step took before a restart cut its turn off as read only once the restarted worker reports', () => {
    for (const reported of [false, true]) {
      const h = harness()
      const ticketId = accepted(h).ticketId!
      h.engine.report(ticketId, { state: 'progress', summary: 'working' })
      h.tick(1); h.engine.receive(trigger('2')); h.settle(); h.read(ticketId)
      // The Assignment starts again with a recovery note, in the same Session, which holds the message.
      h.tick(1); h.engine.assignmentInterrupted(ticketId, runningAssignment(h.repo.tickets.get(ticketId)!)!.id); h.settle()
      if (reported) { h.tick(1); h.engine.report(ticketId, { state: 'progress', summary: 'Recovered' }) }
      h.tick(1); h.engine.stopTicket(ticketId, 'not needed')
      expect(h.repo.threads.get('chat:t1')!.pending).toEqual(reported ? [] : ['2'])
    }
  })
})
describe('read claims review', () => {
  it('gives a retry\'s Assignment the messages the failed one had delivered but no step of its worker took', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    const ticket = () => h.repo.tickets.get(ticketId)!
    const inputId = ticket().inputs.find(input => input.kind === 'trigger' && input.triggerId === '2')!.id
    expect(ticket().undelivered).toEqual([])
    h.tick(1); h.engine.report(ticketId, { state: 'failed', summary: 'The turn broke.' })
    h.tick(1); h.engine.retryTicket(ticketId)
    expect(ticket().undelivered).toEqual([inputId])
  })
})
describe('read claims review: retries', () => {
  it('gives a retry only what the Assignment it replaces had delivered and no step took, not what an earlier end let go of', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const ticket = () => h.repo.tickets.get(ticketId)!
    const inputOf = (triggerId: string) => ticket().inputs.find(input => input.kind === 'trigger' && input.triggerId === triggerId)!.id
    // A follow-up reaches the worker, and the ticket ends before any step took it, which sends it to Eval.
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    h.tick(1); h.engine.report(ticketId, { state: 'dropped', summary: 'nothing to do' })
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
    // A person's message resumes the ticket; its worker reports blocked before a step took the message, and a person retries.
    h.tick(1); h.engine.receive(trigger('3')); h.settle()
    h.tick(1); h.engine.report(ticketId, { state: 'blocked', summary: 'Which page?' })
    h.tick(1); h.engine.retryTicket(ticketId)
    expect(ticket().undelivered).toEqual([inputOf('3')])
  })
})
describe('read claims review: restarts', () => {
  it('gives a restart\'s Assignment what the replaced one had delivered and no step took, and a retry of it gets it again', () => {
    const h = harness()
    const ticketId = accepted(h).ticketId!
    const ticket = () => h.repo.tickets.get(ticketId)!
    const inputOf = (triggerId: string) => ticket().inputs.find(input => input.kind === 'trigger' && input.triggerId === triggerId)!.id
    h.tick(1); h.engine.receive(trigger('2')); h.settle()
    // The host restarts mid-work before a step took the message, which a cancel may have dropped: the new Assignment gets it.
    h.tick(1); h.engine.assignmentInterrupted(ticketId, runningAssignment(ticket())!.id)
    expect(ticket().undelivered[0]).toBe(inputOf('2'))
    h.settle()
    // That Assignment blocks before a step took it, and a person retries: the retry's Assignment gets it too.
    h.tick(1); h.engine.report(ticketId, { state: 'blocked', summary: 'Which page?' })
    h.tick(1); h.engine.retryTicket(ticketId)
    expect(ticket().undelivered).toEqual([inputOf('2')])
  })
})
describe('ignores from the card', () => {
  const said = (text: string) => ({ code: 'said', values: { text } })
  it('marks the ignore of an inferred candidate that no assessment judged, unlike an assessed one or an explicit candidate\'s', () => {
    const h = harness()
    accepted(h)
    // A guest's message sent to Eval is an inferred candidate, which the main Session ignores from its card.
    h.engine.receive(trigger('2', { actor: guest })); h.engine.reevaluate('2'); h.pump()
    expect(h.requests.at(-1)).toMatchObject({ strength: 'inferred' })
    expect(h.engine.decide('2', { kind: 'ignore', reason: 'Plain chat.' }).reason).toEqual([{ code: 'ignoredFromCard' }, said('Plain chat.')])
    // An assessment's ignore keeps its rule judgments, without the mark.
    h.engine.receive(trigger('3', { actor: guest })); h.engine.reevaluate('3'); h.pump()
    expect(h.decide(h.requests.at(-1)!, { kind: 'ignore', reason: 'Plain chat.', audit: { rule_assessments: [] } }))
      .toMatchObject({ reason: [said('Plain chat.')], audit: { rule_assessments: [] } })
    // An explicit candidate is always routed from its card.
    h.engine.receive(trigger('4', { threads: [{ source: 'chat', id: 't9' }] })); h.pump()
    expect(h.engine.decide('4', { kind: 'ignore', reason: 'Thanks.' }).reason).toEqual([said('Thanks.')])
    // Accepting an inferred candidate still takes an assessment's matched rules.
    h.engine.receive(trigger('5', { actor: guest })); h.engine.reevaluate('5'); h.pump()
    expect(() => h.engine.decide('5', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'chat' })).toThrow(new UserError('notExplicit'))
  })
})

describe('orchestrator model failure', () => {
  const failure = { turn: 86, at: '2026-09-23T00:00:00.000Z', code: 'QUOTA', model: 'test/a' } as const
  const setup = () => {
    const request = vi.fn()
    const h = harness({}, { resultReview: { request } })
    const create = (id: string) => {
      const ticketId = accepted(h, id, 't' + id).ticketId!
      const assignment = runningAssignment(h.repo.tickets.get(ticketId)!)!
      const review = h.engine.stageResultReview(ticketId, assignment.id, 'evidence-' + id, '等待主会话判断')
      return { ticketId, assignment, review }
    }
    return { ...h, create, request, router: h.engine.router }
  }
  it('only marks exact live relays, preserves evidence and permits one retry after model change', () => {
    const h = setup(), { ticketId, assignment, review } = h.create('1'), other = h.create('2')
    const first = () => runningAssignment(h.repo.tickets.get(ticketId)!)!
    const before = first().report
    expect(h.router.failed(failure, id => id === review.id)).toBe(1)
    expect(h.router.failed(failure, id => id === review.id)).toBe(0)
    expect(first().report).toEqual(before)
    expect(h.engine.stageResultReview(ticketId, assignment.id, 'evidence-1', review.summary).id).toBe(review.id)
    expect(h.request).toHaveBeenCalledTimes(2)
    expect(h.router.pending()).toHaveLength(1)
    const { target } = h.router.pending()[0]!
    expect(target.id).toBe(review.id)
    expect(h.repo.tickets.get(other.ticketId)!.assignments[0]!.resultReviews![0]!.modelFailure).toBeUndefined()
    expect(h.router.eligible(target, failure.model)).toBe(false)
    expect(h.router.eligible(target, 'test/b')).toBe(true)
    h.router.sent(target)
    expect(h.router.eligible(target, 'test/b')).toBe(false)
    h.engine.resolveResultReview(ticketId, assignment.id, review.id, { kind: 'accept', summary: 'verified' })
    expect(h.router.pending()).toHaveLength(0)
    expect(h.router.failed(failure, id => id === review.id)).toBe(0)
  })
  it('does not retry stale, blocked, cancelled, paused or unauthorized reviews', () => {
    const h = setup(), { ticketId, review } = h.create('1')
    h.router.failed(failure, id => id === review.id)
    const { target } = h.router.pending()[0]!
    h.setPaused(true)
    expect(h.router.eligible(target, 'test/b')).toBe(false)
    h.setPaused(false)
    h.setVersion('revoked')
    expect(h.router.eligible(target, 'test/b')).toBe(false)
    h.setVersion('v1')
    h.engine.report(ticketId, { state: 'blocked', summary: '模型暂不可用：需要人工确认权限' })
    expect(h.router.pending()).toHaveLength(0)
    expect(h.router.eligible(target, 'test/b')).toBe(false)
    expect(h.router.failed(failure, () => true)).toBe(0)
    expect(runningAssignment(h.repo.tickets.get(ticketId)!)!.report!.state).toBe('blocked')
    h.engine.stopTicket(ticketId)
    expect(h.router.eligible(target, 'test/b')).toBe(false)
  })
  it('requires a live producer witness for a failed review and never revives a later failure with the same summary', () => {
    let bound = false, explicitRetry = false
    const request = vi.fn()
    const h = harness({}, { resultReview: { request, ownsFailedReview: () => bound, canRetry: () => !explicitRetry } })
    const ticketId = accepted(h, '1', 't1').ticketId!
    const current = () => runningAssignment(h.repo.tickets.get(ticketId)!)!
    const report = { state: 'failed' as const, summary: 'Rejected downstream submission', question: null }
    const review = h.engine.stageResultReview(ticketId, current().id, 'evidence', report.summary, undefined, report)
    const before = structuredClone(current().report)
    const router = h.engine.router, consumed = (id: string) => id === review.id
    expect(router.failed(failure, consumed)).toBe(0)
    bound = true
    expect(router.failed(failure, () => false)).toBe(0)
    expect(router.failed(failure, consumed)).toBe(1)
    const { target } = router.pending()[0]!
    expect(router.eligible(target, 'changed/model')).toBe(true)
    for (const condition of ['proof', 'explicit', 'policy', 'pause']) {
      bound = condition !== 'proof'; explicitRetry = condition === 'explicit'
      h.setVersion(condition === 'policy' ? 'revoked' : 'v1')
      h.setPaused(condition === 'pause')
      expect(router.eligible(target, 'changed/model')).toBe(false)
    }
    h.setPaused(false)
    expect(router.eligible(target, 'changed/model')).toBe(true)
    expect(current().report).toEqual(before)
    h.tick(1)
    h.engine.report(ticketId, { state: 'blocked', summary: 'A new problem' })
    h.tick(1)
    h.engine.report(ticketId, report)
    expect(current().report?.state).toBe('failed')
    expect(router.pending()).toEqual([])
    expect(router.eligible(target, 'changed/model')).toBe(false)
    expect(router.failed({ ...failure, turn: 87 }, consumed)).toBe(0)
    expect(h.repo.tickets.get(ticketId)!.assignments).toHaveLength(1)
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('bounds repeated model failures and cannot replay a stale receipt', () => {
    const h = setup(), { review } = h.create('1')
    h.router.failed(failure, id => id === review.id)
    for (const delay of [30, 120]) {
      const { target } = h.router.pending()[0]!
      h.tick(delay - 1)
      expect(h.router.eligible(target, failure.model)).toBe(false)
      h.tick(1)
      expect(h.router.eligible(target, failure.model)).toBe(true)
      h.router.sent(target)
      const next = { ...failure, turn: target.turn + 1, at: h.router.pending()[0]!.failure.retryAt! }
      expect(h.router.failed(next, id => id === review.id)).toBe(0)
      expect(h.router.failed(next, id => id === 'router-retry:' + review.id + ':' + target.turn)).toBe(1)
      h.router.sent(target)
    }
    h.tick(600)
    const { target, failure: last } = h.router.pending()[0]!
    expect(last.retryAt).toBeUndefined()
    expect(h.router.eligible(target, failure.model)).toBe(false)
    expect(h.router.eligible(target, 'test/b')).toBe(true)
  })
  it('honors longer provider delays and only resumes an authentication failure on another model', () => {
    const h = setup(), { review } = h.create('1')
    h.router.failed({ ...failure, providerRetryAfterMs: 90000 }, id => id === review.id)
    const first = h.router.pending()[0]!
    h.tick(89)
    expect(h.router.eligible(first.target, failure.model)).toBe(false)
    h.tick(1)
    expect(h.router.eligible(first.target, failure.model)).toBe(true)
    h.router.sent(first.target)
    expect(h.router.failed({ ...failure, at: first.failure.retryAt!, turn: 87, code: 'AUTH' },
      id => id === 'router-retry:' + review.id + ':86')).toBe(1)
    h.tick(500)
    const second = h.router.pending()[0]!
    expect(second.failure.retryAt).toBeUndefined()
    expect(h.router.eligible(second.target, failure.model)).toBe(false)
    expect(h.router.eligible(second.target, 'test/b')).toBe(true)
  })
  it('binds a resumed candidate only to its preceding interrupted turn', () => {
    const h = setup()
    h.engine.receive(trigger('1')); h.pump()
    const id = h.requests[0]!.evalId
    h.engine.candidateDelivered(id)
    const resumed = (request: string) => request === 'resume-candidate:' + id + ':85'
    expect(h.router.failed(failure, resumed, 84)).toBe(0)
    expect(h.router.failed(failure, resumed, 85)).toBe(1)
    expect(h.router.pending()[0]!.target).toMatchObject({ kind: 'candidate', id, turn: 86 })
  })
  it('records a failure before any ticket exists and keeps the original deadline', () => {
    const h = setup()
    h.engine.receive(trigger('1')); h.pump()
    const id = h.requests[0]!.evalId
    h.engine.candidateDelivered(id)
    const deadline = h.repo.threads.active()[0]!.evaluating!.deadline
    expect(h.router.failed(failure, request => request === 'candidate:' + id)).toBe(1)
    const target = h.router.pending()[0]!.target
    expect(h.router.eligible(target, 'test/b')).toBe(true)
    expect(h.repo.threads.active()[0]!.evaluating!.deadline).toBe(deadline)
    h.tick(60)
    expect(h.router.eligible(target, 'test/b')).toBe(false)
    h.pump()
    expect(h.router.pending()).toHaveLength(0)
  })
})

describe('quiet Worker recovery and observational probes', () => {
  it('keeps just the latest recovery note pending across consecutive interruptions', () => {
    const h = harness(), id = accepted(h).ticketId!
    const ticket = () => h.repo.tickets.get(id)!
    h.engine.receive(trigger('2'))
    const original = ticket().undelivered[0]!
    for (let i = 0; i < 2; i++) {
      h.engine.assignmentInterrupted(id, runningAssignment(ticket())!.id)
      h.engine.assignmentStarted(id, ticket().assignments.at(-1)!.id)
    }
    const notes = ticket().inputs.filter(input => input.kind === 'text' && input.text.includes('host restarted'))
    expect(notes).toHaveLength(2)
    expect(ticket().undelivered).toEqual([original, notes.at(-1)!.id])
  })

  it('retains the original worker report while the result waits for review', () => {
    const h = harness({}, { resultReview: { request: vi.fn(), reviewLocal: () => true } }), id = accepted(h).ticketId!
    const saved = h.engine.report(id, { state: 'ready', summary: 'Checked' })
    const assignment = runningAssignment(saved)!
    expect(assignment.report?.state).toBe('waiting')
    expect(assignment.execution?.lastWorkerReport?.state).toBe('ready')
    expect(h.engine.requestStatus(id)).toBe(false)
  })

  it('retries the exact failed status request until superseded without masking a work delivery failure', () => {
    const h = harness(), id = accepted(h).ticketId!
    const ticket = () => h.repo.tickets.get(id)!, assignment = runningAssignment(ticket())!.id
    const progress = { state: 'progress', summary: 'Checking' } as const
    h.engine.report(id, progress)
    expect(h.engine.requestStatus(id)).toBe(true)
    const probe = ticket().undelivered[0]!
    h.engine.deliveryFailed(id, assignment, 'Probe unavailable')
    expect(h.engine.requestStatus(id)).toBe(false)
    expect(h.engine.mayResumeWorker(id, assignment, probe)).toBe(true)
    h.engine.report(id, progress)
    expect(ticket().delivery).toBeUndefined()
    expect(ticket().undelivered).toEqual([])
    expect(h.engine.mayResumeWorker(id, assignment, probe)).toBe(false)
    h.engine.receive(trigger('2'))
    expect(h.engine.requestStatus(id)).toBe(true)
    h.engine.deliveryFailed(id, assignment, 'Work unavailable')
    h.engine.report(id, progress)
    expect(ticket().delivery?.error).toBe('Work unavailable')
    expect(ticket().undelivered).toEqual([ticket().inputs.find(input => input.kind === 'trigger')!.id])
  })

  it('orders a pure probe separately from work even in the same tick and across restart', () => {
    const h = harness(), id = accepted(h).ticketId!
    const current = () => runningAssignment(h.repo.tickets.get(id)!)!
    const assignment = current().id
    h.engine.note(id, 'An earlier observation')
    h.settle()
    h.engine.report(id, { state: 'waiting', summary: 'Awaiting an event' })
    expect(current().deliveredAt).toBe(current().report!.at)
    const delivered = current().deliveredAt
    h.tick(1)
    expect(h.engine.requestStatus(id)).toBe(true)
    h.settle()
    expect(current().deliveredAt).toBe(delivered)
    expect(current().execution).toMatchObject({ turnPurpose: 'status', disposition: 'waiting' })
    h.engine.assignmentInterrupted(id, assignment)
    expect(current().id).toBe(assignment)
    expect(h.engine.requestStatus(id)).toBe(true)
    h.engine.receive(trigger('2'))
    h.engine.inputsDelivered(id, assignment, h.repo.tickets.get(id)!.undelivered)
    expect(current().execution?.disposition).toBe('active')
    h.engine.assignmentInterrupted(id, assignment)
    expect(h.repo.tickets.get(id)!.assignments[0]!.endedReason).toBe('hostRestarted')
  })

  it('preserves progress through an observation, deduplicates and bounds retries including restart', () => {
    const h = harness(), id = accepted(h).ticketId!
    const current = () => runningAssignment(h.repo.tickets.get(id)!)!
    const progress = { state: 'progress', summary: 'Checking' } as const
    h.engine.report(id, progress)
    expect(h.engine.requestStatus(id)).toBe(true)
    h.settle()
    h.engine.report(id, progress)
    const queued = new Set<string>()
    for (let attempt = 1; attempt <= 3; attempt++) {
      const assignment = current(), revision = assignment.execution!.revision
      const queuedTicket = h.engine.workerQuiet(id, assignment.id, revision)!
      const record = runningAssignment(queuedTicket)!
      expect(record.report).toMatchObject(progress)
      expect(record.execution).toMatchObject({ disposition: 'queued', attempts: attempt, managedBackgroundWork: false,
        turnPurpose: attempt === 1 ? 'status' : attempt === 2 ? 'work' : 'continuation' })
      const request = record.execution!.requestId!
      queued.add(request)
      expect(h.engine.workerQuiet(id, assignment.id, revision)).toBeUndefined()
      expect(h.engine.workerQuiet(id, assignment.id, record.execution!.revision)).toBeUndefined()
      expect(h.engine.requestStatus(id)).toBe(false)
      h.engine.assignmentInterrupted(id, assignment.id)
      expect(current().execution?.requestId).toBe(request)
      expect(h.engine.mayResumeWorker(id, assignment.id, request)).toBe(true)
      h.engine.continuationAccepted(id, assignment.id, request)
      expect(h.engine.mayResumeWorker(id, assignment.id, request)).toBe(false)
      if (attempt === 1) {
        h.engine.assignmentInterrupted(id, assignment.id)
        h.settle()
        expect(current().id).not.toBe(assignment.id)
        expect(current().execution?.attempts).toBe(1)
      }
      h.engine.report(id, progress)
    }
    expect(queued.size).toBe(3)
    const last = current()
    h.engine.workerQuiet(id, last.id, last.execution!.revision)
    expect(current().report?.state).toBe('blocked')
    expect(current().execution).toMatchObject({ attempts: 3, disposition: 'handoff', lastWorkerReport: { state: 'progress' } })
    h.engine.assignmentInterrupted(id, last.id)
    expect(current().id).toBe(last.id)
  })

  it('recovers a legacy synthetic idle after fresh progress but retains a verified subscription', () => {
    for (const subscribed of [false, true]) {
      const h = harness(), id = accepted(h).ticketId!
      if (subscribed) h.engine.bindThread(id, { source: 'github', id: '7' }, true)
      const ticket = h.repo.tickets.get(id)!, legacy = runningAssignment(ticket)!
      legacy.report = { state: 'waiting', at: ticket.updatedAt, summary: 'Checking' }
      delete legacy.execution
      h.repo.tickets.save(JSON.parse(JSON.stringify(ticket)))
      expect(h.engine.requestStatus(id)).toBe(true)
      h.settle()
      const fresh = h.engine.report(id, { state: 'progress', summary: 'Checking' })
      h.engine.workerQuiet(id, legacy.id, runningAssignment(fresh)!.execution!.revision)
      h.engine.assignmentInterrupted(id, legacy.id)
      const current = runningAssignment(h.repo.tickets.get(id)!)!
      expect(current.id).toBe(legacy.id)
      expect(current.report?.state).toBe('progress')
      expect(current.execution?.disposition).toBe(subscribed ? 'waiting' : 'queued')
    }
  })

  it.each(['question', 'review'] as const)('never probes or resumes a pending %s, even when a probe was queued first', kind => {
    const h = harness({}, { resultReview: { request: vi.fn() } }), id = accepted(h).ticketId!
    const current = () => runningAssignment(h.repo.tickets.get(id)!)!
    const assignment = current().id
    h.engine.report(id, { state: 'progress', summary: 'Working' })
    expect(h.engine.requestStatus(id)).toBe(true)
    const review = kind === 'review' && h.engine.stageResultReview(id, assignment, 'evidence', 'Review this')
    if (!review) h.engine.report(id, { state: 'progress', summary: 'Need details', question: 'Which file?' })
    h.settle()
    expect(h.delivered).toHaveLength(0)
    expect(h.engine.requestStatus(id)).toBe(false)
    h.engine.workerQuiet(id, assignment, current().execution!.revision)
    h.engine.assignmentInterrupted(id, assignment)
    expect(current().id).toBe(assignment)
    expect(current().execution?.disposition).toBe('waiting')
    if (review) expect(h.engine.resolveResultReview(id, assignment, review.id, { kind: 'accept', summary: 'Verified' }).ended?.outcome).toBe('completed')
    else expect(h.repo.tickets.get(id)!.attention?.question).toBe('Which file?')
  })

  it('rolls back a failed queue write and rechecks cancellation, pause and authority at admission', () => {
    const h = harness(), id = accepted(h).ticketId!
    const assignment = runningAssignment(h.repo.tickets.get(id)!)!
    vi.mocked(h.executor.deliver).mockImplementationOnce(() => { throw new Error('queue failure') })
    expect(() => h.engine.workerQuiet(id, assignment.id, 0)).toThrow('queue failure')
    expect(runningAssignment(h.repo.tickets.get(id)!)).toEqual(assignment)
    const queued = h.engine.workerQuiet(id, assignment.id, 0)!
    const request = runningAssignment(queued)!.execution!.requestId!
    const mayResume = () => h.engine.mayResumeWorker(id, assignment.id, request)
    h.setPaused(true)
    expect(mayResume()).toBe(false)
    h.setPaused(false)
    expect(mayResume()).toBe(true)
    h.setVersion('revoked')
    expect(mayResume()).toBe(false)
    h.engine.assignmentInterrupted(id, assignment.id)
    expect(h.repo.tickets.get(id)!.assignments).toHaveLength(1)
    h.setVersion('v1')
    h.engine.stopTicket(id)
    expect(mayResume()).toBe(false)
  })
})

describe('status delivery and result ownership', () => {
  it.each([
    ['blocked', 'ready'], ['blocked', 'dropped'], ['progress', 'progress'],
  ] as const)('preserves an unanswered %s question after a late %s status response', (state, late) => {
    const h = harness(), id = accepted(h).ticketId!
    const assignment = runningAssignment(h.engine.report(id, { state: 'progress', summary: 'Implementing' }))!
    expect(h.engine.requestStatus(id)).toBe(true)
    const probe = h.repo.tickets.get(id)!.undelivered[0]!
    h.engine.inputsDelivered(id, assignment.id, [probe], true)
    h.engine.report(id, { state, summary: 'Need a decision', question: 'Which version?' })
    h.engine.inputsRead(id, [probe])
    const before = h.repo.tickets.get(id)!
    expect(before.attention?.question).toBe('Which version?')
    const result = h.engine.report(id, { state: late, summary: 'Late status', ...(late === 'progress' ? { question: null } : {}) })
    expect(result.ended).toBeUndefined()
    expect(result.attention).toEqual(before.attention)
    expect(h.repo.tickets.get(id)).toEqual(before)
  })

  it.each(['ready', 'dropped', 'progress'] as const)('guards a late %s status response until a newer note is read', late => {
    const h = harness(), id = accepted(h).ticketId!
    const assignment = runningAssignment(h.engine.report(id, { state: 'progress', summary: 'Implementing' }))!
    expect(h.engine.requestStatus(id)).toBe(true)
    const probe = h.repo.tickets.get(id)!.undelivered[0]!
    h.engine.inputsDelivered(id, assignment.id, [probe], true)
    h.engine.inputsRead(id, [probe])
    h.engine.report(id, { state: 'progress', summary: 'Need a decision', question: 'Which version?' })
    const note = h.engine.note(id, 'The compatibility matrix changed').undelivered[0]!
    h.engine.inputsDelivered(id, assignment.id, [note], true)
    const before = h.repo.tickets.get(id)!
    expect(before.undelivered).toEqual([])
    expect(before.attention?.question).toBe('Which version?')
    const result = h.engine.report(id, { state: late, summary: 'Late status', ...(late === 'progress' ? { question: null } : {}) })
    expect(result.ended).toBeUndefined()
    expect(result.attention).toEqual(before.attention)
    expect(h.repo.tickets.get(id)).toEqual(before)
    expect(runningAssignment(before)!.execution?.probe?.entered).toBe(true)
    h.engine.inputsRead(id, [note])
    expect(runningAssignment(h.repo.tickets.get(id)!)!.execution?.probe).toBeUndefined()
    expect(h.engine.report(id, { state: 'progress', summary: 'Decision no longer needed', question: null }).attention).toBeUndefined()
  })

  it.each([true, false])('keeps a status response observational until the newer trigger is read (human=%s)', human => {
    const h = harness(), id = accepted(h).ticketId!
    const assignment = runningAssignment(h.engine.report(id, { state: 'progress', summary: 'Implementing' }))!
    expect(h.engine.requestStatus(id)).toBe(true)
    const probe = h.repo.tickets.get(id)!.undelivered[0]!
    h.engine.inputsDelivered(id, assignment.id, [probe], true)
    h.engine.inputsRead(id, [probe])
    h.engine.report(id, { state: 'progress', summary: 'Need a decision', question: 'Which version?' })
    h.engine.receive(trigger('2', { actor: guest, human }))
    h.settle()
    const before = h.repo.tickets.get(id)!, input = before.inputs.at(-1)!
    expect(input).toMatchObject({ kind: 'trigger', triggerId: '2', readAt: null, deliveredTo: assignment.id })
    expect(before.undelivered).toEqual([])
    expect(before.attention?.question).toBe('Which version?')
    expect(h.engine.report(id, { state: 'ready', summary: 'Late status' })).toEqual(before)
    expect(runningAssignment(before)!.execution).toMatchObject({ turnPurpose: 'status', probe: { id: probe, entered: true } })
    h.engine.inputsRead(id, [input.id])
    const current = runningAssignment(h.repo.tickets.get(id)!)!
    expect(current.execution?.probe).toBeUndefined()
    expect(current.execution).toMatchObject({ turnPurpose: 'work', disposition: 'active' })
    expect(h.engine.report(id, { state: 'progress', summary: 'Question resolved', question: null }).attention).toBeUndefined()
  })

  it('keeps an accepted status steer pending across progress and entry until its report', () => {
    const h = harness(), id = accepted(h).ticketId!
    const assignment = runningAssignment(h.engine.report(id, { state: 'progress', summary: 'Implementing' }))!
    expect(h.engine.requestStatus(id)).toBe(true)
    const probe = h.repo.tickets.get(id)!.undelivered[0]!
    h.engine.inputsDelivered(id, assignment.id, [probe], true)
    const updated = h.engine.report(id, { state: 'progress', summary: 'Tests started' })
    expect(runningAssignment(updated)!.execution?.probe).toEqual({ id: probe, entered: false })
    expect(h.engine.requestStatus(id)).toBe(false)
    expect(h.repo.tickets.get(id)).toEqual(updated)
    h.engine.inputsRead(id, [probe])
    expect(runningAssignment(h.repo.tickets.get(id)!)!.execution?.probe?.entered).toBe(true)
    expect(h.engine.requestStatus(id)).toBe(false)
    expect(h.repo.tickets.get(id)!.inputs.filter(input => input.id.startsWith('status:'))).toHaveLength(1)
    h.engine.report(id, { state: 'progress', summary: 'Tests running' })
    expect(h.engine.requestStatus(id)).toBe(true)
  })

  it.each(['blocked', 'failed', 'ready', 'review'] as const)('a delivered probe cannot overwrite an in-flight %s report', state => {
    const h = harness({}, state === 'review' ? { resultReview: { request: vi.fn(), reviewLocal: () => true } } : {})
    const id = accepted(h).ticketId!
    if (state === 'ready') h.engine.bindThread(id, { source: 'github', id: '17' }, true)
    h.engine.report(id, { state: 'progress', summary: 'Implementing' })
    expect(h.engine.requestStatus(id)).toBe(true)
    h.settle()
    expect(h.delivered.at(-1)?.[1]).toMatch(/^status:/)
    const result = h.engine.report(id, { state: state === 'review' ? 'ready' : state, summary: 'Implementation result',
      ...state === 'blocked' ? { question: 'Which version?' } : {} })
    const before = runningAssignment(result)!
    const late = h.engine.report(id, { state: 'progress', summary: 'Still checking', question: null })
    expect(runningAssignment(late)).toEqual(before)
    expect(late.attention).toEqual(result.attention)
    expect(h.engine.workerQuiet(id, before.id, before.execution!.revision)).toBeUndefined()
    if (state === 'review') {
      const review = before.resultReviews!.at(-1)!
      expect([...h.engine.router.reviewRelays()]).toEqual([review.id])
      expect(h.engine.resolveResultReview(id, before.id, review.id, { kind: 'accept', summary: 'Verified' }).ended?.outcome).toBe('completed')
    }
  })

  it.each(['probe', 'continue', 'restart', 'retry'] as const)('a delivered note invalidates a local review before %s', action => {
    const h = harness({}, { resultReview: { request: vi.fn(), reviewLocal: () => true } })
    const id = accepted(h).ticketId!
    const initial = runningAssignment(h.engine.report(id, { state: 'ready', summary: 'Check the build' }))!
    const review = initial.resultReviews!.at(-1)!
    expect(h.engine.requestStatus(id)).toBe(false)
    h.engine.note(id, 'Check the new input too')
    h.settle()
    const current = () => runningAssignment(h.repo.tickets.get(id)!)!
    expect(current().execution?.disposition).toBe('active')
    expect(h.engine.mayResumeWorker(id, initial.id)).toBe(true)
    expect(() => h.engine.resolveResultReview(id, initial.id, review.id, { kind: 'accept', summary: 'Old result' })).toThrow(/stale/)
    if (action === 'probe') expect(h.engine.requestStatus(id)).toBe(true)
    if (action === 'continue') {
      const queued = h.engine.workerQuiet(id, initial.id, current().execution!.revision)!
      expect(runningAssignment(queued)!.execution).toMatchObject({ disposition: 'queued', attempts: 1 })
    }
    if (action === 'restart') {
      h.engine.assignmentInterrupted(id, initial.id)
      h.settle()
      expect(current().id).not.toBe(initial.id)
      expect(h.repo.tickets.get(id)!.inputs.at(-1)).toMatchObject({ text: expect.stringContaining('host restarted') })
    }
    if (action === 'retry') {
      const blocker = { state: 'blocked', summary: review.summary } as const
      const updated = h.engine.report(id, blocker)
      expect(reportRelay(updated, blocker, h.engine)?.text).toContain('"state":"blocked"')
      expect(canRetry(updated)).toBe(true)
      h.engine.retryTicket(id)
      h.settle()
      expect(current().id).not.toBe(initial.id)
    }
  })

  it('preserves a newer authoritative review even when the old result is still pending', () => {
    const h = harness({}, { resultReview: { request: vi.fn() } }), id = accepted(h).ticketId!
    const assignment = runningAssignment(h.repo.tickets.get(id)!)!.id
    const first = h.engine.stageResultReview(id, assignment, 'first', 'Draft')
    const second = h.engine.stageResultReview(id, assignment, 'second', 'Verified')
    expect(h.engine.pendingReview(h.repo.tickets.get(id)!)).toEqual(second)
    expect(() => h.engine.resolveResultReview(id, assignment, first.id, { kind: 'accept', summary: 'Old' })).toThrow(/stale/)
    expect(h.engine.resolveResultReview(id, assignment, second.id, { kind: 'accept', summary: 'New' }).ended?.outcome).toBe('completed')
  })

  it.each(['single', 'parallel'] as const)('a %s child projection is never a local worker report', kind => {
    const h = harness({}, { prepareTicket(ticket) {
      const assignment = ticket.assignments[0]!
      if (kind === 'single') assignment.executionTarget = 'child'
      else assignment.executionTargets = ['child', 'sibling']
      return ticket
    } })
    const id = accepted(h).ticketId!
    const ticket = h.engine.report(id, { state: 'blocked', summary: 'Child unavailable' })
    expect(runningAssignment(ticket)!.execution!.lastWorkerReport).toBeNull()
    expect(workerExecutionFacts(ticket).last_worker_report).toBeNull()
    delete runningAssignment(ticket)!.execution
    expect(workerExecutionFacts(ticket).last_worker_report).toBeNull()
  })
})
