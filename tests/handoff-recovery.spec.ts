/** Recovery is driven through the original durable Engine and public proxy transport, never by editing stored handoff flags. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { delegationWithHostMaterials } from './fixtures/authorized-materials.ts'
import { Store } from '../src/app/store.ts'
import { DatabaseSync } from 'node:sqlite'
import { handoffTicket } from '../src/process-runtime/handoff.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { Engine, key, latestAssignment, type Policy, type Trigger } from '../src/core/index.ts'
import type { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { retryRelay } from '../src/core/router-recovery.ts'
import { DepartmentWaits } from '../src/process-runtime/department-waits.ts'
import type { Capability, DelegationRequest, DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'

const opened: { directory: string; store: Store }[] = []
afterEach(() => {
  for (const item of opened.splice(0)) { item.store.close(); rmSync(item.directory, { recursive: true, force: true }) }
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const config = { instanceId: 'management', workerTools: ['read'], delegationTargets: [
  { instanceId: 'author', organizationName: 'Author', description: 'Produces the original bounded result', tools: ['read'] },
] as Capability[] }
const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const artifact = { instanceId: 'author', ticketId: 'author-ticket', assignmentId: 'author-assignment', title: 'Registered version',
  url: `/jarvis/api/system/author/artifacts/author-ticket/@version/author-assignment/${sha256}/result.txt`,
  downloadUrl: `/jarvis/api/system/author/artifacts/author-ticket/@version/author-assignment/${sha256}/result.txt?download=1`,
  version: { path: 'result.txt', sha256, size: 3 } }
const result = (request: DelegationRequest, patch: Partial<DelegationSnapshot> = {}): DelegationSnapshot => ({
  delegationId: request.delegationId, parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId,
  childInstanceId: 'author', ticketId: 'author-ticket', assignmentId: 'author-assignment', status: 'completed',
  summary: 'The registered result is produced; original validation remains.', artifacts: [artifact], ...patch,
  receipts: { [key(request.delegationId, 'submit')]: 'applied', ...patch.receipts },
})
function owner(store: Store, send: (request: DelegationRequest) => Promise<DelegationSnapshot>, targets = config.delegationTargets,
  grants?: () => string[]) {
  let proxy: DelegationExecutor
  const reviews: { id: string; evidenceRef: string }[] = []
  const policy: Policy = { version: 'original-policy', paused: false, evalTimeoutMs: 60000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true, admitsInferred: () => false }
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: (ticket, assignment) => { if (proxy.remote(ticket, assignment)) proxy.start(ticket, assignment) }, deliver: vi.fn(),
      requestCancellation: ticket => proxy.requestCancellation(ticket.id), stop: (ticket, assignment) => proxy.stop(ticket, assignment) },
    resultReview: { context: (ticket, assignment) => ({ delegation: proxy.reviewContext(ticket, assignment), skills: grants?.() }),
      authorize: (ticket, assignment, decision) => proxy.authorizeReview(ticket, assignment, decision),
      request: (_ticket, _assignment, review) => { reviews.push({ id: review.id, evidenceRef: review.evidenceRef }) } } })
  proxy = delegationWithHostMaterials({ ...config, delegationTargets: targets }, store, engine, send, () => false, () => true)
  // A due retry wakes an ordinary poll without changing the evidence under review.
  const retryPoll = () => store.set(store.keys('process-delegation:out:')[0]!, { ...proxy.list()[0]!, failures: 1, retryAt: Date.now() })
  return { engine, proxy, reviews, retryPoll }
}
function database() {
  const directory = mkdtempSync(join(tmpdir(), 'handoff-recovery-')), file = join(directory, 'core.sqlite'), item = { directory, store: new Store(file) }
  opened.push(item)
  return { item, reopen() { item.store.close(); item.store = new Store(file); return item.store } }
}
it('reads a large transfer ticket once per committed revision and never reuses a provisional or rolled-back ticket', () => {
  const { item } = database(), { store } = item
  const id = accept(owner(store, async r => result(r)))
  const get = vi.spyOn(store.tickets, 'get'), read = handoffTicket(store, id)
  const original = read()!
  for (let i = 0; i < 978; i++) expect(read()).toBe(original)
  expect(get).toHaveBeenCalledTimes(1)
  expect(() => store.atomic(() => {
    store.tickets.save({ ...original, title: 'in transaction' })
    expect(read()?.title).toBe('in transaction')
    throw new Error('rollback')
  })).toThrow('rollback')
  expect(read()?.title).toBe(original.title)
  store.tickets.save({ ...original, title: 'next revision' })
  expect(read()?.title).toBe('next revision')
  const other = new DatabaseSync(join(item.directory, 'core.sqlite'))
  try { other.prepare('DELETE FROM ticket WHERE id=?').run(id) } finally { other.close() }
  expect(read()).toBeUndefined()
})

function incomingHandoff() {
  const { item: { store, directory } } = database()
  const child = { instanceId: 'review', allowedParents: ['management'], workerTools: ['read'] }
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60000,
    gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false }
  let ingress: InboundDelegations
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    delegation: { authorize: trigger => ingress.authorize(trigger), revalidate: mandate => ingress.revalidate(mandate) } })
  ingress = new InboundDelegations(child, store, engine, {
    prepare: async (id, text, invocation) => { ingress.prepare(id, text, invocation); return { status: 'complete', text } },
    cancel: vi.fn(),
  })
  async function admit(id: string) {
    const commandId = 'submit-' + id, text = 'Inspect ' + id
    const file = { instanceId: artifact.instanceId, ticketId: artifact.ticketId, assignmentId: artifact.assignmentId,
      version: { ...artifact.version, path: id + '.txt' } }
    await ingress.receive({ sourceInstanceId: 'management', request: {
      targetInstanceId: child.instanceId, delegationId: id, parentTicketId: 'original-' + id, parentAssignmentId: 'assignment-' + id,
      parentDecisionId: 'decision-' + id, operation: 'submit', commandId, text, tools: ['read'], path: ['management'],
      taskContext: { scope: text, strength: 'explicit', assignment: text, handoff: [file],
        source: { triggerId: 'request-' + id, kind: 'jarvis', actor: { source: 'jarvis', id: 'user' },
          human: true, at: new Date().toISOString(), text } },
    } })
    ingress.tick(); await ingress.idle(id)
    engine.evaluateDue()
    const trigger = store.triggers.byCommand('delegation', commandId)!
    const decision = engine.decide(trigger.id, { kind: 'accept', title: text, scope: text, reason: 'Delegated inspection' })
    const ticket = store.tickets.get(decision.ticketId!)!
    return { ticket, file, read: () => ingress.handoff(ticket), binding: 'process-delegation:in:' + id }
  }
  return { store, directory, child, engine, ingress, admit }
}

it('decodes one inbound row per unchanged handoff without caching its authority, receipt or caller mutations', async () => {
  const { store, child, engine, ingress, admit } = incomingHandoff()
  try {
    const first = await admit('first'), second = await admit('second')
    const get = vi.spyOn(store, 'get'), receipt = vi.spyOn(engine, 'commandReceipt')
    const returned = first.read()
    returned[0]!.version.path = 'changed.txt'
    returned.pop()
    for (let i = 0; i < 32; i++) expect(first.read()).toEqual([first.file])
    expect(get.mock.calls.filter(([key]) => key === first.binding)).toHaveLength(1)
    expect(receipt).toHaveBeenCalledTimes(33)
    expect(second.read()).toEqual([second.file])
    expect(first.read()).toEqual([first.file])
    child.allowedParents.length = 0
    expect(first.read).toThrow(/authorized parent binding/)
    child.allowedParents.push('management')
    expect(first.read()).toEqual([first.file])
    const replaced = structuredClone(first.ticket)
    if (replaced.mandate.basis.via !== 'delegation') throw new Error('Expected an accepted delegated ticket')
    replaced.mandate.basis.delegation.parentAssignmentId = 'replaced'
    expect(() => ingress.handoff(replaced)).toThrow(/authorized parent binding/)
    expect(first.read()).toEqual([first.file])
    receipt.mockReturnValueOnce(undefined)
    expect(first.read).toThrow(/authorized parent binding/)
    expect(first.read()).toEqual([first.file])
    expect(() => ingress.handoff({ ...first.ticket, id: second.ticket.id })).toThrow(/authorized parent binding/)
  } finally { await ingress.close() }
})

it('invalidates inbound handoff data on local writes, rollback and external commits', async () => {
  const { store, directory, ingress, admit } = incomingHandoff()
  const other = new Store(join(directory, 'core.sqlite'))
  try {
    const { binding, read, file } = await admit('revision')
    expect(read()).toEqual([file])
    expect(() => store.atomic(() => {
      store.delete(binding)
      expect(read).toThrow(/authorized parent binding/)
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(read()).toEqual([file])
    const original = store.get(binding)!
    store.delete(binding)
    expect(read).toThrow(/authorized parent binding/)
    expect(() => store.atomic(() => {
      store.set(binding, original)
      expect(read()).toEqual([file])
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(read).toThrow(/authorized parent binding/)
    store.set(binding, original)
    expect(read()).toEqual([file])
    other.delete(binding)
    expect(read).toThrow(/authorized parent binding/)
  } finally { other.close(); await ingress.close() }
})

it.each(['unrelated change', 'changed parent grant', 'deleted binding'] as const)(
  'rechecks an inbound handoff after an external commit during receipt lookup (%s)', async change => {
    const { directory, ingress, engine, admit } = incomingHandoff()
    const other = new Store(join(directory, 'core.sqlite'))
    try {
      const { binding, read, file } = await admit('concurrent')
      expect(read()).toEqual([file])
      const lookup = engine.commandReceipt.bind(engine)
      const receipt = vi.spyOn(engine, 'commandReceipt').mockImplementationOnce(id => {
        const result = lookup(id)
        if (change === 'unrelated change') other.set('unrelated-note', 'changed')
        else if (change === 'deleted binding') other.delete(binding)
        else {
          const row = other.get<{ request: DelegationRequest }>(binding)!
          row.request.parentAssignmentId = 'replacement'
          other.set(binding, row)
        }
        return result
      })
      if (change === 'unrelated change') {
        expect(read()).toEqual([file])
        expect(receipt).toHaveBeenCalledTimes(2)
      } else {
        expect(read).toThrow(/authorized parent binding/)
        expect(read).toThrow(/authorized parent binding/)
      }
    } finally { other.close(); await ingress.close() }
  })

it('refuses an inbound handoff when a second external commit removes the binding during revalidation', async () => {
  const { directory, ingress, engine, admit } = incomingHandoff()
  const other = new Store(join(directory, 'core.sqlite'))
  try {
    const { binding, read, file } = await admit('repeated-commit')
    expect(read()).toEqual([file])
    const lookup = engine.commandReceipt.bind(engine)
    const receipt = vi.spyOn(engine, 'commandReceipt')
      .mockImplementationOnce(id => {
        const result = lookup(id)
        other.set('unrelated-note', 'changed')
        return result
      })
      .mockImplementationOnce(id => {
        const result = lookup(id)
        other.delete(binding)
        return result
      })
    expect(read).toThrow(/Handoff binding changed repeatedly/)
    expect(receipt).toHaveBeenCalledTimes(2)
    expect(read).toThrow(/authorized parent binding/)
  } finally { other.close(); await ingress.close() }
})

function accept(h: ReturnType<typeof owner>) {
  const trigger: Trigger = { id: 'original-request', source: 'jarvis', threads: [{ source: 'jarvis', id: 'original-thread' }],
    actor: { source: 'jarvis', id: 'human' }, human: true, addressed: 'direct', at: new Date().toISOString(), text: 'Produce and validate the exact version.', meta: {} }
  h.engine.receive(trigger); h.proxy.select(trigger.id, 'author')
  return h.engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'Explicit bounded original request' }).ticketId!
}

it('persists a terminal readiness failure on the consumed offer only, surviving 127 rechecks, restart, and stale events', async () => {
  const db = database(), cards: { review_id: string; ready_attempt_id: string }[] = []
  let skills = ['verify']
  const inspector: Capability = { instanceId: 'inspect', organizationName: 'Inspector', description: 'Validate the file', tools: ['read', 'grep'] }
  const other: Capability = { ...inspector, instanceId: 'audit', organizationName: 'Audit' }
  function open(store: Store) {
    const h = owner(store, async request => result(request), config.delegationTargets, () => skills)
    const waits = new DepartmentWaits({ instanceId: 'management', organizationName: 'Management' }, store, h.engine,
      { relay: (_id, text) => { cards.push(JSON.parse(text)) } })
    return { ...h, waits, router: h.engine.router }
  }
  let h = open(db.item.store)
  const ticketId = accept(h)
  await h.proxy.tick()
  const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  h.waits.hold(ticketId, assignment.id, review.id, { responsibility: 'Verify the file', required_tools: ['read'],
    instructions: 'Validate the registered original file.' }, 'Validation remains.')
  h.waits.reconcile(() => [inspector, other])
  const id = cards[0]!.ready_attempt_id, model = 'service/deepseek'
  const event = { turn: 285, model, selectedModel: 'service/original-alias', code: 'MALFORMED_RESPONSE' as const, at: new Date().toISOString() }
  expect(h.router.failed(event, request => request === 'different-request')).toBe(0)
  expect(h.router.failed({ ...event, code: 'INTERRUPTED' }, request => request === id)).toBe(0)
  expect(h.router.failed(event, request => request === id)).toBe(1)
  expect(h.router.failed(event, request => request === id)).toBe(0)
  const clock = vi.spyOn(Date, 'now'), start = Date.now()
  for (let minute = 1; minute <= 127; minute++) {
    clock.mockReturnValue(start + minute * 60_000)
    if (minute === 30) h = open(db.reopen())
    h.waits.reconcile(() => minute === 30 ? [] : minute % 2 ? [other, inspector] : [inspector, other])
  }
  expect(cards).toHaveLength(1)
  expect(h.router.pending()).toHaveLength(1)
  const { target, failure } = h.router.pending()[0]!
  expect(failure).toEqual({ ...event, attempt: 1 })
  expect(h.router.eligible(target, model)).toBe(false)
  expect(h.router.eligible(target, event.selectedModel)).toBe(false)
  expect(h.router.eligible(target, 'service/replacement')).toBe(true)
  const retryId = retryRelay(id, event.turn)
  expect(JSON.parse(h.waits.card(id, event.turn)!)).toMatchObject({ ready_attempt_id: retryId, review_id: review.id })
  const staged = h.waits.card(id, event.turn)
  h.waits.reconcile(() => [inspector, { ...other, tools: [...other.tools].reverse() }])
  expect(h.waits.card(id, event.turn)).toBe(staged)
  h.router.sent(target)
  expect(h.router.eligible(target, 'service/replacement')).toBe(false)
  expect(h.router.failed({ ...event, turn: 286 }, request => request === id)).toBe(0)
  expect(h.router.failed({ ...event, turn: 287, model: 'service/replacement' }, request => request === retryId)).toBe(1)
  h.router.sent(target)
  expect(h.router.pending()[0]?.failure).toMatchObject({ model: 'service/replacement', turn: 287, attempt: 1 })
  for (let index = 0; index < 127; index++) {
    clock.mockReturnValue(start + (128 + index) * 60_000)
    h.waits.reconcile(() => index % 2 ? [inspector] : [inspector, other])
    expect(h.router.eligible(h.router.pending()[0]!.target, 'service/replacement')).toBe(false)
  }
  expect(cards).toHaveLength(1)
  expect(db.item.store.tickets.get(ticketId)!.assignments).toEqual([assignment])
  const rotated = h.router.pending()[0]!.target
  h.waits.withdrawn(rotated.id, rotated.turn, 'revoked')
  expect(h.router.pending()[0]!.target.id).not.toBe(rotated.id)
  expect(h.router.pending()[0]!.failure).toMatchObject({ model: 'service/replacement', turn: 287, attempt: 1 })
  skills = []
  h.waits.reconcile(() => [{ ...inspector, description: 'Reassess the newly provided requirements' }, other])
  expect(cards).toHaveLength(2)
  expect(h.router.pending()).toEqual([])
  expect(h.router.failed({ ...event, turn: 288 }, request => request === retryId)).toBe(0)
  const next = cards[1]!
  h.waits.defer(ticketId, assignment.id, next.review_id, next.ready_attempt_id, 'These departments do not match.')
  expect(h.router.failed({ ...event, turn: 289 }, request => request === next.ready_attempt_id)).toBe(0)
  expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
})

it.each(['AUTH', 'QUOTA'] as const)('does not treat the configured alias as a model change after %s', async code => {
  const { item: { store } } = database(), h = owner(store, async request => result(request))
  const waits = new DepartmentWaits({ instanceId: 'management', organizationName: 'Management' }, store, h.engine, { relay: vi.fn() })
  const ticketId = accept(h)
  await h.proxy.tick()
  const assignment = latestAssignment(store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  waits.hold(ticketId, assignment.id, review.id, { responsibility: 'Verify the file', required_tools: ['read'],
    instructions: 'Validate the registered original file.' }, 'Validation remains.')
  waits.reconcile(() => [{ instanceId: 'inspect', organizationName: 'Inspector', description: 'Verify the file', tools: ['read'] }])
  const id = waits.pending()[0]!.id, selectedModel = 'service/alias', router = h.engine.router
  vi.useFakeTimers({ toFake: ['Date'] })
  const attempts = code === 'AUTH' ? 1 : 3
  for (let turn = 1; turn <= attempts; turn++) {
    const request = turn === 1 ? id : retryRelay(id, turn - 1)
    const event = { code, model: 'service/resolved', selectedModel, turn, at: new Date(Date.now()).toISOString() }
    expect(router.failed(event, candidate => candidate === request)).toBe(1)
    const { target, failure } = router.pending()[0]!
    expect(failure.attempt).toBe(turn)
    expect(router.eligible(target, selectedModel)).toBe(false)
    vi.setSystemTime(Date.now() + 3600_000)
    expect(router.eligible(target, selectedModel)).toBe(turn < attempts)
    if (turn < attempts) router.sent(target)
    else expect(router.eligible(target, 'service/new')).toBe(true)
  }
})

it('remembers a department mismatch through a producer outage and SQLite restart, but reopens a changed offer', async () => {
  const db = database(), cards: { review_id: string; ready_attempt_id: string }[] = []
  let offline = false, summary = 'Draft ready for validation', skills = ['verify']
  const send = async (request: DelegationRequest) => {
    if (offline) throw new Error('temporarily offline')
    return result(request, { status: 'blocked', summary })
  }
  function open(store: Store) {
    const h = owner(store, send, config.delegationTargets, () => skills)
    const waits = new DepartmentWaits({ instanceId: 'management', organizationName: 'Management' }, store, h.engine,
      { relay: (_id, text) => { cards.push(JSON.parse(text)) } })
    return { ...h, waits }
  }
  let h = open(db.item.store)
  const ticketId = accept(h)
  await h.proxy.tick()
  const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  h.waits.hold(ticketId, assignment.id, review.id, { responsibility: 'Validate the draft', required_tools: ['read'],
    instructions: 'Inspect the published version.' }, 'Validation remains.')
  const invoice: Capability = { instanceId: 'finance', organizationName: 'Finance', description: 'Reads invoices', tools: ['read', 'grep'] }
  const hr: Capability = { instanceId: 'hr', organizationName: 'HR', description: 'Reads payroll', tools: ['read'] }
  const defer = (card: typeof cards[number]) => h.waits.defer(ticketId, assignment.id, card.review_id, card.ready_attempt_id, 'No matching responsibility.')
  h.waits.reconcile(() => [hr, invoice])
  expect(cards).toHaveLength(1)
  defer(cards[0]!)
  h = open(db.reopen())
  offline = true
  await h.proxy.tick()
  expect(h.proxy.list()[0]?.error).toBeTruthy()
  const sameCandidates = () => [{ ...invoice, tools: [...invoice.tools].reverse() }, hr]
  h.waits.reconcile(sameCandidates)
  expect(cards).toHaveLength(1)
  offline = false
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000)
  await h.proxy.tick()
  expect(h.proxy.list()[0]?.error).toBeUndefined()
  h.waits.reconcile(sameCandidates)
  expect(cards).toHaveLength(1)
  summary = 'The producer has submitted new results'
  await h.proxy.tick()
  h.waits.reconcile(sameCandidates)
  expect(cards).toHaveLength(2)
  expect(() => defer(cards[0]!)).toThrow('current')
  defer(cards[1]!)
  const changedRole = () => [hr, { ...invoice, description: 'Verifies the delivered version' }]
  h.waits.reconcile(changedRole)
  expect(cards).toHaveLength(3)
  expect(() => defer(cards[1]!)).toThrow('current')
  defer(cards[2]!)
  h.waits.reconcile(changedRole)
  expect(cards).toHaveLength(3)
  const candidateAdded = () => [...changedRole(), { ...hr, instanceId: 'audit', organizationName: 'Audit' }]
  h.waits.reconcile(candidateAdded)
  expect(cards).toHaveLength(4)
  defer(cards[3]!)
  const change: Trigger = { ...db.item.store.triggers.get('original-request')!, id: 'updated-request', threads: [{ source: 'jarvis', id: 'update' }],
    text: 'Also verify the invoice totals.', dispatch: { commandId: 'change', payloadHash: 'change', operation: 'append', expectedInitialRecipients: [],
      targetTicketId: ticketId, controlPrecondition: { mandateDecisionId: db.item.store.tickets.get(ticketId)!.decisionId } } }
  h.engine.receive(change); h.engine.attach(ticketId, change.id)
  h.waits.reconcile(candidateAdded)
  expect(cards).toHaveLength(5)
  expect(() => defer(cards[3]!)).toThrow('current')
  defer(cards[4]!)
  skills = []
  h.waits.reconcile(candidateAdded)
  expect(cards).toHaveLength(6)
  expect(() => defer(cards[4]!)).toThrow('current')
  defer(cards[5]!)
  h.waits.reconcile(() => [])
  h.waits.reconcile(candidateAdded)
  expect(cards).toHaveLength(7)
  expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
})

it.each(['completed', 'blocked'] as const)('hands off the latest %s child artifact after a department wait survives restart', async status => {
  const db = database(), inspector: Capability = { instanceId: 'inspector', organizationName: 'Inspector', description: 'Validate the file', tools: ['read'] }
  const targets = [...config.delegationTargets, inspector], requests: DelegationRequest[] = []
  const updatedHash = 'b'.repeat(64)
  const updated = { ...artifact, version: { ...artifact.version, sha256: updatedHash }, url: artifact.url.replace(sha256, updatedHash),
    downloadUrl: artifact.downloadUrl.replace(sha256, updatedHash) }
  let published = artifact, producerStatus: DelegationSnapshot['status'] = 'blocked'
  const send = async (request: DelegationRequest) => {
    requests.push(request)
    if (request.targetInstanceId === inspector.instanceId) {
      const received = requests.some(item => item.targetInstanceId === inspector.instanceId && item.operation === 'submit')
      return result(request, { childInstanceId: inspector.instanceId, ticketId: received ? 'inspection' : undefined,
        assignmentId: received ? 'inspection-worker' : undefined, status: received ? 'running' : 'missing', artifacts: [] })
    }
    return result(request, { status: request.operation === 'stop' ? 'stopped' : producerStatus, artifacts: [published], executionStopped: request.operation === 'stop' })
  }
  const cards: { review_id: string; ready_attempt_id: string }[] = []
  function open(store: Store) {
    const h = owner(store, send, targets)
    const waits = new DepartmentWaits({ instanceId: config.instanceId, organizationName: 'Management' }, store, h.engine,
      { relay: (_id, text) => { cards.push(JSON.parse(text)) } })
    return { ...h, waits }
  }
  const first = open(db.item.store), ticketId = accept(first)
  await first.proxy.tick()
  const source = latestAssignment(db.item.store.tickets.get(ticketId)!)!, old = source.resultReviews!.at(-1)!
  const requirement = { responsibility: 'Inspect the latest registered version', required_tools: inspector.tools, instructions: 'Verify the saved file.' }
  const wait = first.waits.hold(ticketId, source.id, old.id, requirement, 'An inspector is required.')
  first.waits.reconcile(() => [])
  const recovered = open(db.reopen())
  published = updated; producerStatus = status
  for (let poll = 0; poll < 5; poll++) {
    await recovered.proxy.tick()
    recovered.waits.reconcile(() => [inspector])
  }
  const ticket = () => db.item.store.tickets.get(ticketId)!
  const reviews = latestAssignment(ticket())!.resultReviews!
  expect(reviews).toHaveLength(2)
  const current = reviews.at(-1)!
  expect(current.summary).toContain(updatedHash)
  expect(current.evidenceRef).not.toBe(old.evidenceRef)
  expect(cards).toMatchObject([{ review_id: current.id }])
  expect(recovered.waits.forTicket(ticketId)).toMatchObject([{ id: wait.id, instructions: requirement.instructions }])
  expect(() => recovered.waits.validateResume(ticketId, source.id, old.id, 'inspector', [inspector])).toThrow()
  expect(requests.filter(request => request.operation === 'stop')).toHaveLength(0)
  recovered.waits.validateResume(ticketId, source.id, current.id, 'inspector', [inspector])
  await recovered.proxy.prepareReview(ticketId, source.id, current.id)
  for (let i = 0; i < 2; i++) recovered.waits.resume(ticketId, source.id, current.id, 'inspector', 'Inspect the updated file.')
  await recovered.proxy.tick()
  expect(ticket().assignments).toHaveLength(2)
  const inspection = latestAssignment(ticket())!
  expect(inspection.continuation).toMatchObject({ reviewId: current.id, instructions: requirement.instructions })
  expect(ticket().assignments[0]!.resultReviews!.at(-1)?.decision).toMatchObject({ kind: 'continue', assignmentId: inspection.id })
  const submits = requests.filter(request => request.targetInstanceId === 'inspector' && request.operation === 'submit')
  expect(submits).toHaveLength(1)
  expect(submits[0]!.parentAssignmentId).toBe(inspection.id)
  expect(submits[0]!.taskContext?.assignment).toContain(current.id)
  expect(recovered.proxy.artifacts(ticketId)).toEqual([updated])
})

it('recovers a handoff interrupted before producer query after SQLite reopens and preserves the exact version', async () => {
  const db = database(); let interrupt = false
  const never = Promise.withResolvers<DelegationSnapshot>()
  const first = owner(db.item.store, async request => interrupt ? never.promise : result(request))
  const ticketId = accept(first); await first.proxy.tick()
  const original = db.item.store.tickets.get(ticketId)!, assignment = latestAssignment(original)!, review = assignment.resultReviews!.at(-1)!
  interrupt = true
  void first.proxy.prepareReview(ticketId, assignment.id, review.id).catch(() => {})
  const transport = vi.fn(async (request: DelegationRequest) => result(request, request.operation === 'stop' ? { status: 'stopped', executionStopped: true } : {}))
  const recovered = owner(db.reopen(), transport)
  await recovered.proxy.tick(); await recovered.proxy.tick()
  expect(transport.mock.calls.some(([request]) => request.operation === 'query')).toBe(true)
  expect(transport.mock.calls.some(([request]) => request.operation === 'stop')).toBe(true)
  expect(transport.mock.calls.some(([request]) => request.operation === 'submit')).toBe(false)
  expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
  expect(db.item.store.tickets.get(ticketId)!.mandate).toEqual(original.mandate)
  expect(recovered.proxy.artifacts(ticketId)).toEqual([artifact])
  expect(recovered.reviews).toHaveLength(1)
  expect(recovered.reviews[0]!.id).not.toBe(review.id)
  expect(recovered.reviews[0]!.evidenceRef).toBe(review.evidenceRef)
  expect(latestAssignment(db.item.store.tickets.get(ticketId)!)!.resultReviews?.[0]?.id).toBe(review.id)
})

for (const phase of ['query', 'stop'] as const) {
  it.each(['missing', 'denied', 'awaitingWorker'])('blocks stale acceptance after a contradictory handoff ' + phase + ' (%s)', async fault => {
    const db = database(), calls: string[] = []
    let failing = false, stopped = false
    const h = owner(db.item.store, async request => {
      calls.push(request.operation)
      if (request.operation === 'stop') stopped = true
      const response = result(request, stopped ? { status: 'stopped', executionStopped: true } : {})
      if (failing && request.operation === phase) {
        const id = key(request.delegationId, 'submit')
        if (fault === 'missing') delete response.receipts[id]
        else if (fault === 'denied') response.receipts[id] = 'denied'
        else response.awaitingWorker = [id]
      }
      return response
    })
    const ticketId = accept(h)
    await h.proxy.tick()
    const before = h.proxy.list()[0]!.snapshot
    const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
    const prepare = () => h.proxy.prepareReview(ticketId, assignment.id, review.id)
    const complete = () => h.engine.resolveResultReview(ticketId, assignment.id, review.id, { kind: 'accept', summary: 'Verified result.' })
    calls.length = 0
    failing = true
    await expect(prepare()).rejects.toThrow(/submit receipt/)
    expect(calls).toEqual(phase === 'query' ? ['query'] : ['query', 'stop'])
    expect(h.proxy.list()[0]!.snapshot).toEqual(before)
    expect(h.proxy.list()[0]!.handoff?.error).toMatch(/submit receipt/)
    expect(complete).toThrow(/handoff/i)
    expect(db.item.store.tickets.get(ticketId)!.ended).toBeUndefined()
    failing = false
    const retry = prepare()
    expect(complete).toThrow(/handoff/i)
    await retry
    expect(calls.slice(-2)).toEqual(['query', 'stop'])
    expect(complete().ended?.outcome).toBe('completed')
  })
}

it('gives user cancellation priority over a failed handoff and confirms only after the fixed producer is really stopped', async () => {
  const db = database(); let unavailable = false
  const transport = vi.fn(async (request: DelegationRequest) => {
    if (unavailable) throw new Error('Producer connection unavailable; execution outcome unknown')
    return result(request, request.operation === 'stop' ? { status: 'stopped', executionStopped: true } : {})
  })
  const h = owner(db.item.store, transport), ticketId = accept(h); await h.proxy.tick()
  const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  unavailable = true
  await expect(h.proxy.prepareReview(ticketId, assignment.id, review.id)).rejects.toThrow('outcome unknown')
  unavailable = false; transport.mockClear()
  h.engine.stopTicket(ticketId, 'The user cancelled this original task')
  expect(db.item.store.tickets.get(ticketId)!.cancellation).toBeDefined()
  expect(db.item.store.tickets.get(ticketId)!.ended).toBeUndefined()
  await h.proxy.tick()
  expect(transport.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'stop'])
  expect(h.proxy.result(ticketId)?.executionStopped).toBe(true)
  h.engine.confirmCancellation(ticketId)
  await h.proxy.tick()
  expect(db.item.store.tickets.get(ticketId)!.ended?.outcome).toBe('stopped')
  expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
  expect(h.reviews).toHaveLength(1)
})

it('cancels while an older handoff query is still awaiting IPC and fences its late acknowledgement', async () => {
  const db = database(), entered = Promise.withResolvers<DelegationRequest>(), held = Promise.withResolvers<DelegationSnapshot>()
  let hold = false
  const transport = vi.fn(async (request: DelegationRequest) => {
    if (hold && request.operation === 'query') { hold = false; entered.resolve(request); return held.promise }
    return result(request, request.operation === 'stop' ? { status: 'stopped', executionStopped: true } : {})
  })
  const h = owner(db.item.store, transport), ticketId = accept(h); await h.proxy.tick()
  const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  hold = true
  const preparing = h.proxy.prepareReview(ticketId, assignment.id, review.id)
  const query = await entered.promise
  await h.proxy.tick() // A live preparation alone is not a crash and cannot trigger another query.
  expect(transport.mock.calls.filter(([request]) => request.operation === 'query')).toHaveLength(2)
  h.engine.stopTicket(ticketId, 'Cancel while the handoff outcome is unknown')
  await h.proxy.tick()
  expect(h.proxy.result(ticketId)?.executionStopped).toBe(true)
  h.engine.confirmCancellation(ticketId)
  held.resolve(result(query))
  await expect(preparing).rejects.toThrow('cancelled or replaced')
  await h.proxy.tick()
  expect(db.item.store.tickets.get(ticketId)!.ended?.outcome).toBe('stopped')
  expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
  expect(transport.mock.calls.filter(([request]) => request.operation === 'submit')).toHaveLength(0)
  expect(h.reviews).toHaveLength(1)
})

it('reconciles a lost stop acknowledgement after SQLite reopens without changing the original version or sending a new task', async () => {
  const db = database(); let loseStop = false, stopId = ''
  const first = owner(db.item.store, async request => {
    if (loseStop && request.operation === 'stop') { stopId = request.commandId; throw new Error('Stop was applied but its acknowledgement was lost') }
    return result(request)
  })
  const ticketId = accept(first); await first.proxy.tick()
  const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, original = assignment.resultReviews!.at(-1)!
  loseStop = true
  await expect(first.proxy.prepareReview(ticketId, assignment.id, original.id)).rejects.toThrow('acknowledgement was lost')
  const transport = vi.fn(async (request: DelegationRequest) => result(request, { status: 'stopped', summary: 'The same registered version was stopped.',
    ...(request.operation === 'stop' ? { executionStopped: true } : {}) }))
  const recovered = owner(db.reopen(), transport)
  const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 1000)
  await recovered.proxy.tick(); await recovered.proxy.tick()
  expect(transport.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'stop'])
  expect(transport.mock.calls[1]![0].commandId).toBe(stopId)
  expect(recovered.proxy.result(ticketId)?.summary).toBe(assignment.report!.summary.split('\n\n')[0])
  expect(recovered.proxy.artifacts(ticketId)).toEqual([artifact])
  expect(recovered.reviews).toHaveLength(1)
  expect(recovered.reviews[0]!.evidenceRef).toBe(original.evidenceRef)
  const reviewId = recovered.reviews[0]!.id
  // A later owner must wake the same original Session again if its previously admitted review was interrupted.
  const nextTransport = vi.fn(async (request: DelegationRequest) => result(request))
  const next = owner(db.reopen(), nextTransport)
  await next.proxy.tick(); await next.proxy.tick()
  expect(next.reviews).toHaveLength(1)
  expect(next.reviews[0]!.id).not.toBe(reviewId)
  expect(next.reviews[0]!.evidenceRef).toBe(original.evidenceRef)
  expect(nextTransport).not.toHaveBeenCalled()
  expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
})

it('automatically retries a transient query failure under backoff while retaining the same producer and review evidence', async () => {
  const db = database(); let fail = false
  const transport = vi.fn(async (request: DelegationRequest) => {
    if (fail) { fail = false; throw new Error('Transient producer query failure') }
    return result(request, request.operation === 'stop' ? { status: 'stopped', executionStopped: true } : {})
  })
  const h = owner(db.item.store, transport), ticketId = accept(h); await h.proxy.tick()
  const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  fail = true
  await expect(h.proxy.prepareReview(ticketId, assignment.id, review.id)).rejects.toThrow('Transient producer')
  transport.mockClear()
  await h.proxy.tick()
  expect(transport).not.toHaveBeenCalled()
  clock.mockReturnValue(now + 1000)
  await h.proxy.tick(); await h.proxy.tick()
  expect(transport.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'stop'])
  expect(h.reviews).toHaveLength(2)
  expect(h.reviews[1]!.evidenceRef).toBe(review.evidenceRef)
  expect(h.proxy.artifacts(ticketId)).toEqual([artifact])
})

it('clears earlier transport uncertainty only after the exact result and native stop have been verified', async () => {
  const db = database(); let unavailable = false
  const h = owner(db.item.store, async request => {
    if (unavailable) throw new Error('Original producer polling disconnected')
    return result(request, request.operation === 'stop' ? { status: 'stopped', executionStopped: true } : {})
  })
  const ticketId = accept(h); await h.proxy.tick()
  const assignment = latestAssignment(db.item.store.tickets.get(ticketId)!)!, review = assignment.resultReviews!.at(-1)!
  h.retryPoll()
  unavailable = true; await h.proxy.tick()
  expect(h.proxy.list()[0]!.error).toContain('Original producer polling disconnected')
  unavailable = false
  await h.proxy.prepareReview(ticketId, assignment.id, review.id)
  await h.proxy.tick()
  const current = latestAssignment(db.item.store.tickets.get(ticketId)!)!.resultReviews!.at(-1)!
  h.engine.resolveResultReview(ticketId, assignment.id, current.id, { kind: 'continue', summary: 'The verified original version still needs validation.',
    instructions: 'Validate only the registered original version under the same mandate.', targetInstanceId: 'author' })
  expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(2)
  expect(h.proxy.artifacts(ticketId)).toEqual([artifact])
})

it.each(['stopping-query', 'stopped-query', 'stopped-control-error'] as const)('fences an older ordinary poll when %s hands ownership to the verified handoff', async mode => {
  const db = database(), entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>()
  const stopEntered = Promise.withResolvers<void>(), stopRelease = Promise.withResolvers<void>()
  const operations: { operation: string; stopping: boolean; nativeStopped: boolean }[] = []
  let h: ReturnType<typeof owner>, holdNext = false, intercepted = false, nativeStopped = false
  h = owner(db.item.store, async request => {
    operations.push({ operation: request.operation, stopping: h.proxy.list()[0]?.handoff?.stopping === true, nativeStopped })
    const gated = mode === 'stopped-control-error' ? request.operation === 'append' : request.operation === 'query'
    if (holdNext && gated && !intercepted) {
      intercepted = true; entered.resolve(); await held.promise
      if (mode === 'stopped-control-error') throw new Error('Old control acknowledgement lost after verified handoff stop')
    }
    if (request.operation === 'stop') { stopEntered.resolve(); await stopRelease.promise; nativeStopped = true; return result(request, { executionStopped: true }) }
    return result(request, request.operation === 'append' ? { receipts: { [request.commandId]: 'denied' } } : {})
  })
  const ticketId = accept(h); await h.proxy.tick()
  const original = db.item.store.tickets.get(ticketId)!, assignment = latestAssignment(original)!, review = assignment.resultReviews!.at(-1)!
  const append = (id: string) => {
    const trigger: Trigger = { id, source: 'jarvis', threads: [{ source: 'jarvis', id }], actor: { source: 'jarvis', id: 'human' },
      human: true, addressed: 'direct', at: new Date().toISOString(), text: id, meta: {}, dispatch: { commandId: id, payloadHash: id,
        operation: 'append', expectedInitialRecipients: [], targetTicketId: ticketId, controlPrecondition: { mandateDecisionId: original.decisionId } } }
    h.engine.receive(trigger); h.engine.attach(ticketId, trigger.id)
  }
  if (mode === 'stopped-control-error') append('earlier-input-with-pending-control-ack')
  else h.retryPoll()
  holdNext = true
  const poll = h.proxy.tick(); await entered.promise
  const preparing = h.proxy.prepareReview(ticketId, assignment.id, review.id); await stopEntered.promise
  try {
    append('later-input-belongs-to-the-next-assignee')
    if (mode === 'stopping-query') { held.resolve(); await poll; stopRelease.resolve(); await preparing }
    else { stopRelease.resolve(); await preparing; held.resolve(); await poll }
    // The later real input makes the old main turn stale, so this old assignment legitimately remains current after cleanup.
    expect(() => h.engine.resolveResultReview(ticketId, assignment.id, review.id,
      { kind: 'continue', summary: 'Old pre-input judgement', instructions: 'Old pre-input remaining work' })).toThrow('stale')
    expect(operations.filter(item => item.operation === 'append' && (item.stopping || item.nativeStopped))).toEqual([])
    const row = h.proxy.list()[0]!
    expect(row.handoff?.stopped?.executionStopped).toBe(true)
    expect(row.snapshot?.executionStopped).toBe(true)
    expect(row.finished).toBe(true)
    expect(row.error).toBeUndefined()
    expect(h.proxy.artifacts(ticketId)).toEqual([artifact])
    await h.proxy.tick()
    const current = latestAssignment(db.item.store.tickets.get(ticketId)!)!.resultReviews!.at(-1)!
    await h.proxy.prepareReview(ticketId, assignment.id, current.id)
    h.engine.resolveResultReview(ticketId, assignment.id, current.id, { kind: 'continue', summary: 'Verified original version and later inputs still require validation.',
      instructions: 'Validate only the retained original version and handle the later original-task inputs.' })
    expect(db.item.store.tickets.get(ticketId)!.assignments).toHaveLength(2)
    expect(db.item.store.tickets.get(ticketId)!.mandate).toEqual(original.mandate)
  } finally { held.resolve(); stopRelease.resolve(); await Promise.allSettled([poll, preparing]) }
})
