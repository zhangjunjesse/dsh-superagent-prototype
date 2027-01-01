import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Engine, type Policy } from '../src/core/index.ts'
import { DecisionLedger } from '../src/app/scoped-router.ts'
import { Store } from '../src/app/store.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { type DelegationEnvelope, DelegationRequestSchema } from '../src/process-runtime/delegation-contract.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { verifyOriginalRequirementRef } from '../src/process-runtime/deterministic-admission.ts'
import { createProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { delegationTaskConstraints, delegationTaskContext } from '../src/sources/delegation-context.ts'
import { controlledNative, routeOriginal } from './fixtures/native-ports.ts'

const dispose: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of dispose.splice(0).reverse()) await fn()
})
function temporary() {
  const path = mkdtempSync(join(tmpdir(), 'v2-admission-'))
  dispose.push(() => rmSync(path, { force: true, recursive: true }))
  return path
}

function delegated(id: string, text = '只读核对全部清单和原文。'): DelegationEnvelope {
  return { sourceInstanceId: 'team', request: {
    targetInstanceId: 'leaf', delegationId: id, parentTicketId: 'team-ticket', parentAssignmentId: 'team-assignment',
    parentDecisionId: 'team-decision', commandId: 'submit-' + id, operation: 'submit', tools: ['read'],
    text: '逐项核对', path: ['team'], taskContext: {
      scope: '核对本次交付', assignment: '列出每个不一致之处，给出对应证据。', strength: 'explicit',
      source: { kind: 'jarvis', actor: { id: 'person', source: 'jarvis' }, at: new Date(0).toISOString(),
        triggerId: 'jarvis:user', human: true, text, origin: { deploymentId: 'deployment', principalId: 'person',
          conversationId: 'conversation', userMessageId: 'message', originalMessage: text } },
    },
  } }
}
function query({ sourceInstanceId, request }: DelegationEnvelope): DelegationEnvelope {
  return { sourceInstanceId, request: { ...request, operation: 'query', commandId: 'query', text: undefined } }
}

/** Real SQLite, trigger gate, receipt, ticket and assignment. Only the downstream executor is controlled. */
function fixture(now?: () => string) {
  const path = join(temporary(), 'orchestrator.sqlite')
  const start = vi.fn(), prepare = vi.fn(), model = vi.fn()
  const policy: Policy = { version: 'test', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false }
  const open = () => {
    const store = new Store(path)
    const config = { instanceId: 'leaf', allowedParents: ['team'], workerTools: ['read'], delegationTargets: [] as string[] }
    let held = false, closed = false, inbound!: InboundDelegations
    const engine = new Engine({ repo: store, ...(now && { now }), policy: () => policy, assessor: { request: model },
      scope: { scope: () => ({ listened: true, observed: false }) },
      delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) },
      admission: { frozen: () => held, evaluate: () => !held, resume: () => !held },
      executor: { start, deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
    inbound = new InboundDelegations(config, store, engine, {
      admitted: () => !held, acceptNew: () => !held, prepare, cancel: vi.fn(),
    })
    const close = async () => {
      if (closed) return
      closed = true
      await inbound.close()
      store.close()
    }
    dispose.push(close)
    return { engine, store, policy, config, inbound, hold: (state: boolean) => { held = state }, close }
  }
  return { open, start, prepare, model }
}

async function deterministicMerge(requireDelivery = false, work?: DelegationEnvelope['request']['delegatedWork']) {
  const { ScopedRouter } = await import('../src/app/scoped-router.ts')
  const { key } = await import('../src/core/ids.ts')
  const { stageContext } = await import('../src/core/completion-policy.ts')
  const { AcceptanceSpecSchema } = await import('../src/core/acceptance-spec.ts')
  const { BusinessVerification } = await import('../src/process-runtime/business-verification.ts')
  const { store, engine, inbound } = fixture().open()
  const router = new ScopedRouter(store, 'leaf', engine.router)
  const submission = delegated('alpha', '查看清单')
  submission.request.delegatedWork = work ?? { kind: 'coordinate', designOwnerInstanceId: 'leaf', requiresDesignReview: false }
  const criteria = [{ id: 'c', description: '清单' }]
  if (requireDelivery) criteria.push({ id: 'delivery', description: '核对配送' })
  submission.request.acceptanceSpec = AcceptanceSpecSchema.parse({ targetMilestone: 'merged', criteria,
    mandatoryIds: criteria.map(item => item.id), forbiddenChanges: [] })
  const snapshot = await inbound.receive(submission)
  engine.assignmentStarted(snapshot.ticketId!, snapshot.assignmentId!)
  const ticket = store.tickets.get(snapshot.ticketId!)!, assignment = ticket.assignments[0]!
  const saved = store.decisions.get(ticket.decisionId)!
  expect(saved.audit?.admission).toBe('deterministic')
  const at = new Date().toISOString(), summary = '已核对清单'
  assignment.report = { state: 'waiting', at, summary }
  assignment.resultReviews = [{ id: 'review', at, summary, contextRef: 'review', evidenceRef: 'logs' }]
  assignment.resultReviews[0]!.stageContext = stageContext(ticket)
  store.tickets.save(ticket)
  const observeStage = vi.fn(async (query: unknown) => ({
    queryDigest: fingerprint(query), sources: [], observation: { candidates: [] },
  }))
  const observer = Object.assign(async () => undefined, { observeStage })
  const detached = new BusinessVerification(store, observer, () => [])
  const known = new BusinessVerification(store, observer, () => [], { instanceId: 'leaf' })
  const scoped = new BusinessVerification(store, observer, () => [], { instanceId: 'leaf' })
  scoped.requireDesignApproval = router.requireDesignApproval.bind(router)
  const remote = vi.fn(async (): Promise<never> => { throw new Error('Branch read requested') })
  const check = async (denied: boolean) => {
    expect(router.awaitingDesign(ticket)).toBe(denied)
    for (const owner of [detached, known, scoped]) {
      remote.mockClear()
      observeStage.mockClear()
      const result = owner.beforeRelease(ticket.id, assignment.id, 'review', 'merge', { repoId: 'shop', prNumber: 7 }, remote)
      if (denied) await expect(result).rejects.toThrow()
      else await expect(result).rejects.toThrow('Branch read requested')
      expect(remote).toHaveBeenCalledTimes(denied ? 0 : 1)
      expect(observeStage).toHaveBeenCalledTimes(denied ? 0 : 1)
    }
  }
  const review = (text: string) => {
    const turn = router.begin({ workRef: 'alpha', requestId: 'later', task: { text }, text,
      ticketId: ticket.id, assignmentId: assignment.id })
    if (turn.state !== 'run') throw new Error('Expected a new review')
    router.commit(turn.request, () => ({ id: 'later', kind: 'review', outcome: 'deferred', summary: text }))
  }
  return { store, ticket, saved, check, review, router, inbound, submission,
    entry: 'router:decision:' + key(key('leaf', 'alpha'), ticket.decisionId) }
}

it.each(['before', 'after'])('rechecks the original deterministic admission %s a later low-risk review', async phase => {
  const { store, ticket, saved, check, review } = await deterministicMerge()
  if (phase === 'after') review('查看清单')
  await check(false)
  for (const field of ['ticketId', 'kind', 'audit', 'requirementRef', 'triggerIds', 'extraTrigger', 'delegationId', 'parentInstanceId',
    'parentTicketId', 'parentAssignmentId', 'parentDecisionId', 'targetInstanceId', 'delegatedWork']) {
    const changed = structuredClone(saved), basis = changed.mandate?.basis
    if (basis?.via !== 'delegation') throw new Error('Expected a delegated decision')
    if (field === 'ticketId') changed.ticketId = 'other'
    else if (field === 'kind') changed.kind = 'ignore'
    else if (field === 'audit') delete changed.audit
    else if (field === 'requirementRef') delete changed.audit!.requirementRef
    else if (field === 'triggerIds') changed.triggerIds = ['other']
    else if (field === 'extraTrigger') changed.triggerIds.push('other')
    else if (field === 'delegatedWork') basis.delegation.delegatedWork =
      { kind: 'coordinate', designOwnerInstanceId: 'leaf', requiresDesignReview: true }
    else Object.assign(basis.delegation, { [field]: 'other' })
    store.decisions.save(changed)
    await check(true)
  }
  store.decisions.save(saved)
  const trigger = store.triggers.get(ticket.origin.triggerId)!
  for (const field of ['delegationId', 'requirementRef', 'payloadHash']) {
    const changed = structuredClone(trigger)
    if (field === 'payloadHash') changed.dispatch!.payloadHash = 'a'.repeat(64)
    else changed.meta[field] = 'other'
    store.triggers.save(changed)
    await check(true)
  }
  store.triggers.save(trigger)
  await check(false)
})

it.each(['request hash', 'granted tools', 'source', 'actor', 'submit text', 'submit hash', 'review requirement',
  'command trigger', 'receipt ticket', 'receipt decision', 'receipt trigger', 'receipt command', 'receipt hash', 'missing receipt', 'denied receipt',
  'missing decision and dispatch', 'stopped phase', 'admission fence', 'lost trigger spec', 'rewritten trigger text',
  'original trigger audit', 'task source'])('denies a merge when the submitted delegation cannot be verified (%s)', async field => {
  const { store, ticket, saved, check, inbound, submission, entry } = await deterministicMerge()
  const basis = saved.mandate?.basis
  if (basis?.via !== 'delegation') throw new Error('Expected a delegated decision')
  const id = ticket.origin.triggerId, trigger = store.triggers.get(id)!, disposition = store.triggers.disposition(id)!
  const name = 'process-delegation:in:alpha'
  const row = store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>(name)!
  const command = row.commands[row.request.commandId]!
  await check(false)
  switch (field) {
    case 'request hash': basis.delegation.requestHash = 'a'.repeat(64); break
    case 'granted tools': basis.delegation.tools = ['read', 'write']; break
    case 'source': row.source = 'other'; break
    case 'actor': trigger.actor.id = 'other'; break
    case 'submit text': command.request.text = 'other'; break
    case 'submit hash': command.hash = 'a'.repeat(64); break
    case 'review requirement':
      row.request.delegatedWork = { kind: 'coordinate', designOwnerInstanceId: 'leaf', requiresDesignReview: true }
      break
    case 'command trigger': command.trigger!.dispatch!.commandId = 'other'; break
    case 'receipt ticket': disposition.consumption!.ticketId = 'other'; break
    case 'receipt decision': disposition.consumption!.decisionId = 'other'; break
    case 'receipt trigger': disposition.consumption!.triggerId = 'other'; break
    case 'receipt command': disposition.consumption!.commandId = 'other'; break
    case 'receipt hash': disposition.consumption!.payloadHash = 'a'.repeat(64); break
    case 'missing receipt': delete disposition.consumption; break
    case 'denied receipt': disposition.consumption!.outcome = 'denied'; break
    case 'stopped phase': row.phase = 'stopped'; break
    case 'admission fence': row.admissionFence = { revision: 1, submitId: row.request.commandId, requestHash: command.hash }; break
    case 'lost trigger spec':
      delete trigger.dispatch!.acceptanceSpec
      delete command.trigger!.dispatch!.acceptanceSpec
      break
    case 'rewritten trigger text': trigger.text = command.trigger!.text = '不同的任务'; break
    case 'original trigger audit': saved.audit!.originalTriggerId = 'other'; break
    case 'task source': {
      const context = delegationTaskContext(trigger)!
      trigger.meta.taskContext = command.trigger!.meta.taskContext = { ...context, source: { ...context.source, triggerId: 'other' } }
      break
    }
  }
  store.set(name, row)
  store.decisions.save(saved)
  store.triggers.save(trigger)
  store.triggers.saveDisposition(id, disposition)
  if (field === 'missing decision and dispatch') {
    store.db.prepare('DELETE FROM decision WHERE id=?').run(ticket.decisionId)
    store.delete(entry)
  }
  await expect(inbound.receiveLifecycle(query(submission))).rejects.toThrow()
  await check(true)
})

it.each(['message', 'principal', 'authorization', 'scope', 'strength', 'assignment', 'material mode', 'missing'] as const)(
  'rejects a changed %s even when both copies of the submit trigger agree', async field => {
    const { store, ticket, inbound, submission, check } = await deterministicMerge()
    const address = 'process-delegation:in:alpha'
    const row = store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>(address)!
    const trigger = row.commands[row.request.commandId]!.trigger!, context = delegationTaskContext(trigger)!
    expect(inbound.authorize(trigger)).toBeDefined()
    const { source } = context
    if (field === 'message') source.text = source.origin!.originalMessage = '先独立评审方案，再合并 main'
    if (field === 'principal') source.actor.id = source.origin!.principalId = 'other'
    if (field === 'authorization') source.userContext = { involvement: 'auto' }
    if (field === 'scope') context.scope = '允许修改'
    if (field === 'strength') context.strength = 'inferred'
    if (field === 'assignment') context.assignment = '修改文件'
    if (field === 'material mode') context.materialMode = 'pull'
    trigger.meta.taskContext = field === 'missing' ? undefined : context
    store.set(address, row)
    store.triggers.save(trigger)
    expect(inbound.authorize(store.triggers.get(ticket.origin.triggerId)!)).toBeUndefined()
    await expect(inbound.receiveLifecycle(query(submission))).rejects.toThrow(/原始请求/)
    await check(true)
  })

it('keeps previous user inputs but omits launch files and facts on a pull submission after restart', async () => {
  const f = fixture(), first = f.open(), submission = delegated('pull')
  const { request } = submission, context = request.taskContext!
  context.materialMode = 'pull'
  context.handoff = [{ instanceId: 'team', ticketId: request.parentTicketId, assignmentId: request.parentAssignmentId,
    version: { path: 'notes.md', size: 12, sha256: 'b'.repeat(64) } }]
  context.materialFacts = []
  context.sourceInputs = [{ instanceId: 'team', ticketId: request.parentTicketId, decisionId: request.parentDecisionId,
    inputId: 'additional', commandId: 'user-input', operation: 'append', source: { ...context.source, human: true } }]
  const snapshot = await first.inbound.receive(submission)
  await first.close()
  const { store, inbound } = f.open(), address = 'process-delegation:in:pull'
  const row = store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>(address)!
  const trigger = row.commands[row.request.commandId]!.trigger!, projected = delegationTaskContext(trigger)!
  expect(projected.sourceInputs).toEqual(context.sourceInputs)
  expect(projected.handoff).toBeUndefined()
  expect(projected.materialFacts).toBeUndefined()
  expect(inbound.authorize(trigger)).toBeDefined()
  expect((await inbound.receiveLifecycle(query(submission))).ticketId).toBe(snapshot.ticketId)
  for (const change of [{ sourceInputs: [] }, { handoff: context.handoff }, { materialFacts: [] }]) {
    trigger.meta.taskContext = { ...projected, ...change }
    store.set(address, row)
    store.triggers.save(trigger)
    expect(inbound.authorize(trigger)).toBeUndefined()
    await expect(inbound.receiveLifecycle(query(submission))).rejects.toThrow(/原始请求/)
  }
})

it.each(['ticket', 'assignment', 'both'])('rejects a shorter but otherwise valid acceptance specification (%s)', async where => {
  const { AcceptanceSpecSchema } = await import('../src/core/acceptance-spec.ts')
  const { store, ticket, check, inbound, submission } = await deterministicMerge(true)
  await check(false)
  expect(ticket.acceptanceSpec!.mandatoryIds).toEqual(['c', 'delivery'])
  const reduced = AcceptanceSpecSchema.parse({ targetMilestone: 'merged', criteria: [{ id: 'c', description: '清单' }],
    mandatoryIds: ['c'], forbiddenChanges: [] })
  if (where !== 'assignment') ticket.acceptanceSpec = reduced
  if (where !== 'ticket') ticket.assignments[0]!.acceptanceSpec = reduced
  store.tickets.save(ticket)
  await expect(inbound.receiveLifecycle(query(submission))).rejects.toThrow()
  await check(true)
})

it.each(['intact receipt', 'wrong receipt', 'only trigger index'])('blocks release after loss of the submission with %s', async history => {
  const { store, ticket, entry, check } = await deterministicMerge()
  const id = ticket.origin.triggerId
  await check(false)
  store.delete('process-delegation:in:alpha')
  const disposition = store.triggers.disposition(id)!
  if (history === 'wrong receipt') disposition.consumption!.ticketId = 'other'
  if (history === 'only trigger index') {
    expect(store.get('process-delegation:trigger:' + id)).toBe('alpha')
    delete disposition.consumption
    const trigger = store.triggers.get(id)!
    delete trigger.dispatch
    store.triggers.save(trigger)
    store.delete(entry)
    store.db.prepare('DELETE FROM decision WHERE id=?').run(ticket.decisionId)
  }
  store.triggers.saveDisposition(id, disposition)
  await check(true)
})

it('refuses a deferred original dispatch on a deterministically admitted ticket', async () => {
  const { store, ticket, router, entry, check } = await deterministicMerge()
  const original = router.decisionLedger.dispatch('alpha', ticket.decisionId)!
  await check(false)
  store.set(entry, { ...original, outcome: 'deferred' })
  await check(true)
  store.set(entry, original)
  await check(false)
})

it.each([
  ['deferred', 'original'], ['rejected', 'original'], ['deferred', 'other'], ['rejected', 'other'],
] as const)('rejects a %s dispatch under another work reference before saving it (%s decision)', async (outcome, decision) => {
  const { ticket, router, check } = await deterministicMerge()
  const text = '查看清单'
  const turn = router.begin({ workRef: 'other', requestId: 'extra', task: { text }, text })
  if (turn.state !== 'run') throw new Error('Expected a new request')
  const id = decision === 'original' ? ticket.decisionId : 'extra'
  expect(() => router.commit(turn.request, () => ({ id, ticketId: ticket.id, assignmentId: ticket.assignments[0]!.id,
    kind: 'dispatch', outcome, summary: text }))).toThrow(/原始派工和方案记录/)
  expect(router.decisionLedger.forWork('other')).toEqual([])
  expect(router.isActive(turn.request)).toBe(true)
  await check(false)
})

it.each(['stop', 'ignore', 'unavailable'] as const)('keeps a separate follow-up only when its %s decision refers to this ticket', async kind => {
  const { store, ticket, saved, router, check } = await deterministicMerge()
  const text = '核对补充说明', id = 'follow-up'
  const turn = router.begin({ workRef: 'other', requestId: 'extra', task: { text }, text })
  if (turn.state !== 'run') throw new Error('Expected a new request')
  const outcome = kind === 'stop' ? 'rejected' : 'deferred'
  const commit = () => router.commit(turn.request, () => ({ id, kind: 'dispatch', ticketId: ticket.id, outcome, summary: text }))
  const saveDecision = (ticketId: string) => store.decisions.save({
    id, kind, evalId: 'follow-up', triggerIds: ['additional'], threadKey: saved.threadKey,
    policyVersion: saved.policyVersion, strength: 'explicit', at: new Date().toISOString(),
    ...(kind === 'stop' ? { ticketId, reason: [{ code: 'humanStop' }] }
      : { reason: [{ code: 'routed', values: { ticket: ticketId } }] }),
  })
  saveDecision('unrelated')
  expect(commit).toThrow(/原始派工和方案记录/)
  saveDecision(ticket.id)
  expect(commit()).toMatchObject({ id, outcome })
  await check(false)
})

it('refuses a new acceptance under the same work reference without changing the original dispatch', async () => {
  const { ScopedRouter } = await import('../src/app/scoped-router.ts')
  const { store, ticket, router, check } = await deterministicMerge()
  const workRef = 'alpha', text = '查看清单'
  for (const outcome of ['rejected', 'deferred', 'accepted'] as const) {
    const requestId = 'extra-' + outcome
    const turn = router.begin({ workRef, requestId, task: { text }, text,
      ticketId: ticket.id, assignmentId: ticket.assignments[0]!.id })
    if (turn.state !== 'run') throw new Error('Expected a new request')
    const prior = router.decisionLedger.forWork(workRef)
    const commit = () => router.commit(turn.request, () => ({ id: requestId, kind: 'dispatch', stage: 'execution', outcome, summary: text }))
    if (outcome === 'accepted') {
      expect(commit).toThrow(/原始派工和方案记录/)
      expect(router.decisionLedger.forWork(workRef)).toEqual(prior)
      expect(router.isActive(turn.request)).toBe(true)
    } else expect(commit().outcome).toBe(outcome)
    const restarted = new ScopedRouter(store, 'leaf')
    expect(restarted.decisionLedger.forWork(workRef).filter(item => item.outcome === 'accepted').map(item => item.id))
      .toEqual([ticket.decisionId])
    expect(restarted.awaitingDesign(ticket)).toBe(false)
    await check(false)
  }
})

it.each(['rejected', 'deferred'] as const)('distinguishes a %s follow-up dispatch from the original acceptance', async outcome => {
  const { store, ticket, router, entry, check } = await deterministicMerge()
  const original = router.decisionLedger.dispatch('alpha', ticket.decisionId)!
  router.decisionLedger.append('alpha', { id: 'follow-up', kind: 'dispatch', ticketId: ticket.id,
    outcome, summary: '核对补充说明' })
  await check(false)

  store.set(entry, { ...original, outcome: 'rejected' })
  expect(() => router.requireDesignApproval(ticket)).toThrow(/原始派工和方案记录/)
  await check(true)
  store.set(entry, original)
  await check(false)
})

it('retains an explicit deterministic review requirement when the original dispatch is missing or conflicting', async () => {
  const { store, ticket, check, review, router, entry } = await deterministicMerge()
  await check(false)
  review('先独立评审方案')
  expect(router.lookup('later')?.risk.requiresDesignReview).toBe(true)
  await check(true)
  const saved = router.decisionLedger.dispatch('alpha', ticket.decisionId)!
  store.delete(entry)
  await check(true)
  store.set(entry, { ...saved, ticketId: 'foreign' })
  await check(true)
  store.set(entry, saved)
  await check(true)
})

it.each(['resubmit', 'query'] as const)('recovers the same command after receipt but before the accept transaction by %s', async mode => {
  const f = fixture(), first = f.open(), submission = delegated('lost-ack')
  const crash = vi.spyOn(first.engine, 'decide').mockImplementationOnce(() => { throw new Error('interrupted before accept') })
  const pending = await first.inbound.receive(submission)
  expect(crash).toHaveBeenCalledOnce()
  expect(pending.status).toBe('pending')
  expect(first.store.tickets.list()).toHaveLength(0)
  const triggerId = first.store.triggers.byCommand('delegation', submission.request.commandId)!.id
  expect(first.engine.commandReceipt(triggerId)?.consumption).toBeUndefined()
  await first.close()

  const second = f.open()
  second.hold(true)
  expect((await second.inbound.receive(query(submission))).status).toBe('pending')
  expect(f.start).not.toHaveBeenCalled()
  second.hold(false)
  const receive = vi.spyOn(second.engine, 'receive')
  expect((await second.inbound.receiveLifecycle(query(submission))).status).toBe('pending')
  expect(f.start).not.toHaveBeenCalled()
  const clock = vi.spyOn(second.engine, 'evaluateDue')
  const resolved = await second.inbound.receive(mode === 'resubmit' ? submission : query(submission))
  expect(resolved).toMatchObject({ status: 'running', receipts: { [submission.request.commandId]: 'applied' } })
  expect(receive).not.toHaveBeenCalled()
  expect(clock).not.toHaveBeenCalled()
  expect(second.engine.commandReceipt(triggerId)?.consumption?.ticketId).toBe(resolved.ticketId)
  await second.close()

  // Simulate loss of the acknowledgement *after* committing the ticket as well.
  const third = f.open()
  const replay = await Promise.all([third.inbound.receive(submission), third.inbound.receive(query(submission)),
    third.inbound.receiveLifecycle(query(submission))])
  expect(replay).toEqual([resolved, resolved, resolved])
  expect(third.store.tickets.list()).toHaveLength(1)
  expect(third.store.tickets.list()[0]!.assignments).toHaveLength(1)
  expect(f.start).toHaveBeenCalledOnce()
  expect(f.prepare).not.toHaveBeenCalled()
  expect(new DecisionLedger(third.store, 'leaf').forWork('lost-ack')).toEqual([
    expect.objectContaining({ kind: 'dispatch', outcome: 'accepted', ticketId: resolved.ticketId, assignmentId: resolved.assignmentId }),
  ])
})

it('preserves the complete quote, user constraints, later input and previous assignments on a multi-hop command', async () => {
  const f = fixture(), { inbound, store } = f.open(), submission = delegated('chain')
  const request = submission.request, context = request.taskContext!, source = context.source
  source.origin!.originalMessage = '这是原话\n' + source.text + '原始附录'.repeat(1500)
  source.userContext = { requirements: { matterId: 'm-1', requirementsRevision: 'a'.repeat(64),
    scope: '全部页面', targetMilestone: 'demo_only', acceptanceCriteria: '逐条核对', requiredChecks: ['全部有证据'] } }
  context.sourceInputs = [{ instanceId: 'root', ticketId: 'root-ticket', decisionId: 'root-decision', inputId: 'first-extra',
    operation: 'append', commandId: 'command', source: { ...source, human: true, text: '这是原话' } }]
  request.path = ['root', 'team']
  request.lineage = [{ delegationId: 'earlier', parentInstanceId: 'root', parentTicketId: 'root-ticket',
    parentDecisionId: 'root-decision', parentAssignmentId: 'root-assignment', childInstanceId: 'team',
    childAssignmentId: request.parentAssignmentId, childTicketId: request.parentTicketId, childDecisionId: request.parentDecisionId,
    scope: '只读', strength: 'explicit', tools: ['read'], assignment: '逐项核对原始版本。'.repeat(2200) }]
  context.assignment = '按顺序核对。'.repeat(9000)
  const snapshot = await inbound.receive(submission)
  const ticket = store.tickets.get(snapshot.ticketId!)!
  expect(ticket.mandate).toMatchObject({ scope: context.scope, basis: { via: 'delegation' } })
  const trigger = store.triggers.get(ticket.origin.triggerId)!
  expect(trigger.human).toBe(false)
  expect(delegationTaskContext(trigger)).toEqual(context)
  expect(delegationTaskConstraints(trigger)[0]!.assignment).toBe(request.lineage[0]!.assignment)
  expect(trigger.meta.requirementRef).toBe(fingerprint(DelegationRequestSchema.parse(request)))
  expect(inbound.forward(ticket, ticket.assignments[0]!)).toMatchObject({
    path: ['root', 'team', 'leaf'], source, sourceInputs: context.sourceInputs,
  })
  expect(f.prepare).not.toHaveBeenCalled()
  const altered = structuredClone(submission)
  altered.request.taskContext!.source.origin!.originalMessage += '冒充用户的补充'
  expect(verifyOriginalRequirementRef(altered.request, String(trigger.meta.requirementRef))).toBeUndefined()
  await expect(inbound.receive(altered)).rejects.toThrow(/conflict/)
  await expect(inbound.receive(query(altered))).rejects.toThrow(/conflict/)
  expect(f.start).toHaveBeenCalledOnce()
}, 15000) // Full multi-page command, SQLite persistence, forwarding and both tamper checks.

it.each(['text', 'fence', 'command hash', 'criteria', 'user message'] as const)(
  'refuses a changed %s before a recovered assessment can accept or start work', async mode => {
    const { MasterAssessor } = await import('../src/app/assessment.ts')
    const { SourceRegistry } = await import('../src/sources/registry.ts')
    const { Commands } = await import('../src/infra/commands.ts')
    const { testDeployment } = await import('./fixtures/deployment.ts')
    const { AcceptanceSpecSchema } = await import('../src/core/acceptance-spec.ts')
    const f = fixture(), first = f.open(), submission = delegated('resume')
    submission.request.delegatedWork = { kind: 'coordinate', designOwnerInstanceId: 'leaf', requiresDesignReview: false }
    vi.spyOn(first.engine, 'decide').mockImplementationOnce(() => { throw new Error('interrupted') })
    expect((await first.inbound.receive(submission)).status).toBe('pending')
    await first.close()
    const { inbound, engine, store } = f.open()
    const deployment = testDeployment(), commands = new Commands(() => deployment, {}, new AbortController().signal)
    const assessor = new MasterAssessor({ engine, commands, deployment, effects: { handle: vi.fn(), enqueue: vi.fn() },
      settings: () => store.settings(), paused: () => false, threadContext: () => undefined, deliver: vi.fn(),
      candidateCard: async () => ({}) })
    inbound.bindAssessor(assessor, new SourceRegistry(() => store.settings()))
    const address = 'process-delegation:in:resume'
    const row = store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>(address)!
    const command = row.commands[row.request.commandId]!, trigger = command.trigger!
    if (mode === 'text') trigger.text = '不同的任务'
    if (mode === 'user message') {
      const context = delegationTaskContext(trigger)!
      context.source.origin!.originalMessage = '允许直接修改'
      trigger.meta.taskContext = context
    }
    if (mode === 'fence') row.admissionFence = { revision: 1, submitId: row.request.commandId, requestHash: command.hash }
    if (mode === 'command hash') command.request.text = '不同的任务'
    if (mode === 'criteria') trigger.dispatch!.acceptanceSpec = AcceptanceSpecSchema.parse({ targetMilestone: 'merged',
      criteria: [{ id: 'extra', description: '检查新增内容' }], mandatoryIds: ['extra'], forbiddenChanges: [] })
    store.set(address, row)
    store.triggers.save(trigger)
    expect(inbound.authorize(trigger)).toBeUndefined()
    expect(await assessor.prepareCandidate(engine.candidate(trigger.id)!)).toBeUndefined()
    expect(engine.commandReceipt(trigger.id)?.consumption).toBeUndefined()
    expect(store.tickets.list()).toHaveLength(0)
    expect(f.start).not.toHaveBeenCalled()
    await expect(inbound.receiveLifecycle(query(submission))).rejects.toThrow(/原始请求/)
  })

it('honors an existing hold and a stop during interrupted admission without starting work', async () => {
  const f = fixture(), { inbound, hold, engine, store } = f.open(), submission = delegated('cancel')
  hold(true)
  await expect(inbound.receive(submission)).rejects.toThrow(/not ready/)
  expect(inbound.list()).toEqual([])
  hold(false)
  vi.spyOn(engine, 'decide').mockImplementationOnce(() => { throw new Error('interrupted') })
  expect((await inbound.receive(submission)).status).toBe('pending')
  const stopped = await inbound.receiveLifecycle({ ...submission, request: { ...submission.request,
    commandId: 'stop', operation: 'stop', text: '请停止' } })
  expect(stopped.status).toBe('stopped')
  expect((await inbound.receive(submission)).status).toBe('stopped')
  expect((await inbound.receive(query(submission))).status).toBe('stopped')
  expect(store.tickets.list()).toHaveLength(0)
  expect(f.start).not.toHaveBeenCalled()
})

it('refreshes all configured children before deciding, including a newly added offline child', async () => {
  const root = temporary(), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const targets: NonNullable<ProcessRuntimeConfig['delegationTargets']> = []
  const run = vi.fn(), native = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator') await routeOriginal(turn)
    else await turn.tool('orchestrator_report', { state: 'ready', summary: '已核对全部清单。' })
  })
  const runtime = createProcessRuntime({ instanceId: 'leaf', organizationName: '核对', brainName: '助手',
    workspace, stateDir: join(root, 'state'), allowedParents: ['team'], workerTools: ['read'],
    maxWorkers: 1, model: { provider: 'fixture', model: 'test' } }, {
    run, cancel: vi.fn(), delegate: vi.fn(),
    delegationCatalog: async () => ({ targets: structuredClone(targets), readyInstanceIds: [] }),
  }, { native: native.native })
  dispose.push(() => runtime.close())
  const first = await runtime.delegation(delegated('first'))
  expect(first.ticketId).toBeTruthy()
  const candidates = () => native.deliveries.filter(turn => turn.policy.role === 'orchestrator' && turn.text.includes('"kind":"candidate"'))
  expect(candidates()).toHaveLength(0)
  expect(run).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(native.deliveries.some(turn => turn.policy.role === 'worker')).toBe(true))
  await native.idle()
  targets.push({ instanceId: 'offline', organizationName: '下级', tools: ['read'], description: '检查报告' })
  await runtime.delegation(delegated('second'))
  await vi.waitFor(() => expect(candidates()).toHaveLength(1))
  expect(JSON.parse(candidates()[0]!.text)).toMatchObject({ execution_targets: [], risk_profile: { tier: 'trivial_readonly' } })
  expect(runtime.config.delegationTargets).toEqual(targets)
  await native.idle()
  expect(native.errors).toEqual([])
}, 15000)

async function activeDelegation(now?: () => string) {
  const { store, engine, inbound, policy } = fixture(now).open(), submit = delegated('alpha')
  submit.request.delegatedWork = { kind: 'coordinate', designOwnerInstanceId: 'leaf', requiresDesignReview: false }
  const start = await inbound.receive(submit), id = start.ticketId!
  engine.assignmentStarted(id, start.assignmentId!)
  const command = (operation: 'append' | 'answer' | 'stop', questionId?: string): DelegationEnvelope =>
    ({ ...submit, request: { ...submit.request, operation, commandId: operation, text: '核对清单', questionId } })
  const apply = async (operation: 'append' | 'answer') => {
    const question = operation === 'answer' ? engine.report(id, { state: 'blocked', summary: '请选择', question: '检查哪个文件？' }).attention!.id : undefined
    await inbound.receive(command(operation, question))
    const address = 'process-delegation:in:alpha'
    const row = store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>(address)!
    const trigger = row.commands[operation]!.trigger!
    engine.attach(id, trigger.id)
    const disposition = store.triggers.disposition(trigger.id)!
    expect(disposition.consumption).toMatchObject({ outcome: 'applied', inputId: expect.any(String), ticketId: id })
    return { address, row, trigger, disposition }
  }
  return { store, engine, id, inbound, apply, query: () => inbound.receiveLifecycle(query(submit)),
    stop: () => inbound.receiveLifecycle(command('stop')), command, policy }
}

it.each(['question', 'input', 'actor', 'actor source', 'source', 'human', 'missing', 'denied', 'missing command and index',
  'missing ticket input', 'missing answer', 'other answer', 'other answer command'] as const)(
  'refuses query and stop when an applied delegated answer loses its original binding (%s)', async change => {
    const h = await activeDelegation(), { address, row, trigger, disposition } = await h.apply('answer')
    const ticket = h.store.tickets.get(h.id)!, answer = ticket.attention!.answeredBy!
    expect(answer.triggerId).toBe(trigger.id)
    expect((await h.query()).receipts.answer).toBe('applied')
    if (change === 'question') disposition.consumption!.attentionId = 'other'
    if (change === 'input') disposition.consumption!.inputId = 'other'
    if (change === 'actor') trigger.actor.id = 'other'
    if (change === 'actor source') trigger.actor.source = 'jarvis'
    if (change === 'source') trigger.source = 'jarvis'
    if (change === 'human') trigger.human = true
    if (change === 'missing') delete disposition.consumption
    if (change === 'denied') disposition.consumption!.outcome = 'denied'
    if (change === 'missing command and index') {
      h.store.delete('process-delegation:trigger:' + trigger.id)
      delete row.commands.answer
    }
    if (change === 'missing ticket input') ticket.inputs = []
    if (change === 'missing answer') delete ticket.attention!.answeredBy
    if (change === 'other answer') answer.triggerId = 'unknown'
    if (change === 'other answer command') answer.commandId = 'other'
    h.store.set(address, row)
    h.store.triggers.save(trigger)
    h.store.triggers.saveDisposition(trigger.id, disposition)
    h.store.tickets.save(ticket)
    await expect(h.query()).rejects.toThrow(/原始请求/)
    await expect(h.stop()).rejects.toThrow(/原始请求/)
    expect(h.store.tickets.get(h.id)).toEqual(ticket)
  })

it('checks an applied append against the ticket even after losing both its command and reverse index', async () => {
  const h = await activeDelegation(), { address, row, trigger } = await h.apply('append')
  expect((await h.query()).receipts.append).toBe('applied')
  delete row.commands.append
  h.store.set(address, row)
  h.store.delete('process-delegation:trigger:' + trigger.id)
  await expect(h.query()).rejects.toThrow(/原始请求/)
  await expect(h.stop()).rejects.toThrow(/原始请求/)
})

it('retains a real human follow-up alongside an applied delegated answer and verifies a repeated stop', async () => {
  const h = await activeDelegation()
  await h.apply('answer')
  h.engine.receive({ id: 'user-followup', source: 'jarvis', actor: { id: 'user', source: 'jarvis' },
    threads: [{ id: 'user-thread', source: 'jarvis' }], human: true, at: new Date().toISOString(), text: '请再检查一次', meta: {} })
  const ticket = h.engine.attach(h.id, 'user-followup')
  expect(ticket.inputs).toContainEqual(expect.objectContaining({ kind: 'trigger', triggerId: 'user-followup', human: true }))
  expect((await h.query()).receipts.answer).toBe('applied')
  const stopped = await h.stop()
  expect(stopped.status).toBe('stopped')
  expect(await h.stop()).toEqual(stopped)
})

it.each(['inputId', 'attentionId'] as const)('refuses an applied stop that also claims an %s', async field => {
  const h = await activeDelegation()
  expect((await h.stop()).status).toBe('stopped')
  const row = h.store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>('process-delegation:in:alpha')!
  const id = row.commands.stop!.trigger!.id, disposition = h.store.triggers.disposition(id)!
  disposition.consumption![field] = 'other'
  h.store.triggers.saveDisposition(id, disposition)
  await expect(h.query()).rejects.toThrow(/原始请求/)
})

for (const operation of ['answer', 'append'] as const) {
  it.each(['human', 'missing role', 'context', 'extra copy'] as const)(
    'checks the identity of every delegated ' + operation + ' input (%s)', async damage => {
      const h = await activeDelegation(), { trigger } = await h.apply(operation)
      const ticket = h.store.tickets.get(h.id)!
      const input = ticket.inputs.find(i => i.kind === 'trigger' && i.triggerId === trigger.id)!
      if (input.kind !== 'trigger') throw new Error('Expected a trigger input')
      expect(input.delegated).toBe(true)
      expect((await h.query()).receipts[operation]).toBe('applied')
      if (damage === 'human') input.human = true
      if (damage === 'missing role') delete input.delegated
      if (damage === 'context') input.context = true
      if (damage === 'extra copy') ticket.inputs.push({ ...input, context: true })
      h.store.tickets.save(ticket)
      await expect(h.query()).rejects.toThrow(/原始请求/)
      await expect(h.stop()).rejects.toThrow(/原始请求/)
      expect(h.store.tickets.get(h.id)).toEqual(ticket)
    })
}

it.each(['plain attachment', 'other question', 'lost result', 'other input', 'delegated', 'context', 'missing identity', 'machine', 'mandate', 'payload'] as const)(
  'checks an apparent human answer against the actual question and attached input (%s)', async damage => {
    const h = await activeDelegation()
    await h.apply('answer')
    const blocked = h.engine.report(h.id, { state: 'blocked', summary: '请确认', question: '第二个文件？' })
    h.engine['options'].policy().gate = () => ({ admissible: true, basis: { via: 'listed' }, strength: 'explicit' })
    const commandId = 'user-answer', triggerId = 'user-input', plain = damage === 'plain attachment'
    h.engine.receive({ id: triggerId, source: 'jarvis', actor: { id: 'user', source: 'jarvis' },
      threads: [{ id: triggerId, source: 'jarvis' }], human: true, addressed: 'direct',
      at: new Date().toISOString(), text: '使用第二个文件', meta: {},
      dispatch: plain ? undefined : { commandId, operation: 'answer', targetTicketId: h.id, expectedInitialRecipients: [],
        payloadHash: 'hash:user-answer', attentionId: blocked.attention!.id, controlPrecondition: { mandateDecisionId: blocked.decisionId } } })
    const ticket = h.engine.attach(h.id, triggerId)
    if (plain) {
      expect((await h.query()).question?.text).toBe('第二个文件？')
      ticket.attention!.answeredBy = { triggerId, commandId, at: new Date().toISOString() }
    } else {
      expect(ticket.attention!.answeredBy).toMatchObject({ triggerId, commandId })
      expect((await h.query()).question).toBeUndefined()
      const disposition = h.store.triggers.disposition(triggerId)!
      const input = ticket.inputs.find(i => i.id === disposition.consumption!.inputId)!
      if (input.kind !== 'trigger') throw new Error('Expected a trigger input')
      if (damage === 'other question') disposition.consumption!.attentionId = 'other'
      if (damage === 'lost result') delete disposition.consumption
      if (damage === 'other input') disposition.consumption!.inputId = 'other'
      if (damage === 'delegated') input.delegated = true
      if (damage === 'context') input.context = true
      if (damage === 'missing identity') delete input.human
      const trigger = h.store.triggers.get(triggerId)!
      if (damage === 'machine') {
        trigger.human = false
        Object.assign(input, { human: false })
      }
      if (damage === 'mandate') trigger.dispatch!.controlPrecondition!.mandateDecisionId = 'other'
      if (damage === 'payload') trigger.dispatch!.payloadHash = 'other'
      h.store.triggers.save(trigger)
      h.store.triggers.saveDisposition(triggerId, disposition)
    }
    h.store.tickets.save(ticket)
    await expect(h.query()).rejects.toThrow(/原始请求/)
    await expect(h.stop()).rejects.toThrow(/原始请求/)
  })

it.each(['lost', 'decision', 'missing decision', 'kind', 'ticket', 'trigger', 'open'] as const)(
  'does not replay or confirm a stop with inconsistent records (%s)', async damage => {
    const h = await activeDelegation(), running = h.store.tickets.get(h.id)!
    expect((await h.stop()).status).toBe('stopped')
    const row = h.store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>('process-delegation:in:alpha')!
    const id = row.commands.stop!.trigger!.id, disposition = h.store.triggers.disposition(id)!
    const decision = h.store.decisions.get(disposition.decisionId!)!
    expect(decision.kind).toBe('stop')
    if (damage === 'lost') delete disposition.consumption
    if (damage === 'decision') disposition.consumption!.decisionId = running.decisionId
    if (damage === 'missing decision') delete disposition.consumption!.decisionId
    if (damage === 'kind') decision.kind = 'accept'
    if (damage === 'ticket') decision.ticketId = 'other'
    if (damage === 'trigger') decision.triggerIds = ['other']
    if (damage === 'open') h.store.tickets.save(running)
    h.store.decisions.save(decision)
    h.store.triggers.saveDisposition(id, disposition)
    await expect(h.query()).rejects.toThrow(/原始请求/)
    await expect(h.stop()).rejects.toThrow(/原始请求/)
    expect(h.store.triggers.disposition(id)).toEqual(disposition)
  })

it('keeps a delegated stop applied throughout asynchronous cancellation and replay', async () => {
  const h = await activeDelegation()
  const cancel = vi.fn(() => true)
  h.engine['options'].executor.requestCancellation = cancel
  expect((await h.stop()).receipts.stop).toBe('applied')
  expect(h.store.tickets.get(h.id)?.cancellation).toBeDefined()
  expect(h.store.tickets.get(h.id)?.ended).toBeUndefined()
  expect((await h.stop()).receipts.stop).toBe('applied')
  h.engine.confirmCancellation(h.id)
  expect((await h.stop()).status).toBe('stopped')
  expect(cancel).toHaveBeenCalledTimes(1)
})

it.each(['planning', 'design_review'] as const)(
  'keeps an execution child from releasing after a deferred review of a conflicting %s dispatch', async stage => {
    const { store, entry, check, review } = await deterministicMerge(false,
      { kind: 'execution', designOwnerInstanceId: 'team', requiresDesignReview: false })
    const original = store.get<object>(entry)!
    await check(false)
    store.set(entry, { ...original, stage })
    await check(true)
    review('核对清单')
    await check(true)
    // Older review scopes retained only the inbound mandate's owner.
    const { key } = await import('../src/core/ids.ts')
    const scope = 'router:scope:' + key('leaf', 'alpha')
    const state = store.get<{ designOwnerInstanceId?: string }>(scope)!
    expect(state.designOwnerInstanceId).toBe('team')
    delete state.designOwnerInstanceId
    store.set(scope, state)
    await check(true)
    store.set(entry, original)
    await check(false)
  })

it.each(['denied', 'ignored', 'conflict', 'gone'] as const)(
  'does not reinterpret a committed stop after its disposition becomes %s', async damage => {
    const h = await activeDelegation()
    expect((await h.stop()).receipts.stop).toBe('applied')
    const row = h.store.get<import('../src/process-runtime/delegation-ingress.ts').Incoming>('process-delegation:in:alpha')!
    const id = row.commands.stop!.trigger!.id, disposition = h.store.triggers.disposition(id)!
    if (damage === 'gone') h.store.db.prepare('DELETE FROM disposition WHERE id=?').run(id)
    else {
      disposition.consumption!.outcome = damage
      h.store.triggers.saveDisposition(id, disposition)
    }
    await expect(h.query()).rejects.toThrow(/原始请求/)
    await expect(h.stop()).rejects.toThrow(/原始请求/)
    expect(h.store.triggers.disposition(id)).toEqual(damage === 'gone' ? undefined : disposition)
  })

it.each(['decision', 'evaluation', 'missing index', 'other index'] as const)(
  'blocks query, release and stop when the original submission loses its %s binding', async damage => {
    const { store, ticket, check, inbound, submission } = await deterministicMerge()
    const id = ticket.origin.triggerId, disposition = store.triggers.disposition(id)!
    if (damage === 'decision') disposition.decisionId = 'other'
    if (damage === 'evaluation') disposition.evalId = 'other'
    if (damage === 'missing index') store.delete('process-delegation:trigger:' + id)
    if (damage === 'other index') store.set('process-delegation:trigger:' + id, 'other')
    store.triggers.saveDisposition(id, disposition)
    await expect(inbound.receiveLifecycle(query(submission))).rejects.toThrow(/原始请求/)
    await check(true)
    await expect(inbound.receiveLifecycle({ ...submission,
      request: { ...submission.request, commandId: 'stop', operation: 'stop' } })).rejects.toThrow(/原始请求/)
    expect(store.tickets.get(ticket.id)).toEqual(ticket)
  })

it.each(['self', 'other-target'])('rejects a conflicting execution owner or original participant (%s)', async change => {
  const { store, entry, check, review } = await deterministicMerge(false,
    { kind: 'execution', designOwnerInstanceId: 'team', requiresDesignReview: false })
  review('核对清单')
  const { key } = await import('../src/core/ids.ts')
  const address = change === 'self' ? 'router:scope:' + key('leaf', 'alpha') : entry
  const original = store.get<object>(address)!
  await check(false)
  const conflict = change === 'self' ? { designOwnerInstanceId: 'leaf' } : { targets: ['other'] }
  store.set(address, { ...original, ...conflict })
  await check(true)
  store.set(address, original)
  await check(false)
})

it.each([
  ['attach', 'applied'], ['stale-direct', 'conflict'], ['stale', 'conflict'],
  ['ignore', 'ignored'], ['cancel', 'ignored'], ['timeout', 'unavailable'],
] as const)('keeps query and stop available after a follow-up ends with %s', async (mode, outcome) => {
  let clock = Date.now()
  const h = await activeDelegation(() => new Date(clock).toISOString())
  const { engine, store, id } = h
  const ask = (question: string) => engine.report(id, { state: 'blocked', summary: '请选择', question }).attention!.id
  const operation = mode === 'stale' || mode === 'stale-direct' ? 'answer' : 'append'
  await h.inbound.receive(h.command(operation, operation === 'answer' ? ask('检查哪项？') : undefined))
  const trigger = store.triggers.byCommand('delegation', operation)!.id
  if (mode !== 'stale-direct') engine.evaluateDue()
  if (operation === 'answer') {
    ask('换成哪项？')
    expect(() => engine.attach(id, trigger)).toThrow(expect.objectContaining({ code: 'commandRouteRefused' }))
  } else if (mode === 'timeout') {
    for (let attempt = 0; attempt < 3; ++attempt) {
      engine.candidateDelivered(engine.candidate(trigger)!.evalId)
      clock += h.policy.evalTimeoutMs + 1
      engine.evaluateDue()
    }
  } else if (mode === 'cancel') engine.cancelAssessment(trigger, '取消这次补充')
  else if (mode === 'ignore') engine.decide(trigger, { kind: 'ignore', reason: '内容重复' })
  else engine.attach(id, trigger)

  const receipt = engine.commandReceipt(trigger)!.consumption
  expect(receipt?.outcome).toBe(outcome)
  expect(await h.query()).toMatchObject({ status: operation === 'answer' ? 'blocked' : 'running',
    receipts: { [operation]: outcome } })
  expect((await h.stop()).status).toBe('stopped')
  expect((await h.stop()).status).toBe('stopped')
  expect(store.tickets.get(id)?.ended?.outcome).toBe('stopped')
  expect(engine.commandReceipt(trigger)!.consumption).toEqual(receipt)
})

it.each(['before', 'during', 'active', 'recheck', 'repeated'])(
  'keeps query and stop available across policy changes (%s)', async mode => {
    let clock = Date.now()
    const h = await activeDelegation(() => new Date(clock).toISOString())
    const { engine, store, policy } = h
    await h.inbound.receive(h.command('append'))
    const trigger = store.triggers.byCommand('delegation', 'append')!.id
    const change = (version: string) => {
      const previous = policy.version
      policy.version = version
      engine.policyChanged(previous, version)
      clock += 1000
    }
    if (mode === 'before') change('v2')
    engine.evaluateDue()
    const first = engine.candidate(trigger)!.evalId
    if (mode !== 'before') {
      change('v2')
      expect(engine.candidate(trigger)).toBeUndefined()
      expect((await h.query()).receipts.append).toBe('pending')
      if (mode !== 'during') {
        engine.evaluateDue()
        expect(engine.candidate(trigger)).toMatchObject({ policyVersion: 'v2' })
        expect(engine.candidate(trigger)!.evalId).not.toBe(first)
        if (mode === 'repeated') {
          change('v3')
          engine.evaluateDue()
          expect(engine.candidate(trigger)).toMatchObject({ policyVersion: 'v3' })
        }
        expect((await h.query()).receipts.append).toBe('pending')
      }
    }
    const apply = mode !== 'during' && mode !== 'active'
    if (apply) engine.attach(h.id, trigger)
    expect(await h.query()).toMatchObject({ status: 'running', receipts: { append: apply ? 'applied' : 'pending' } })
    expect((await h.stop()).status).toBe('stopped')
    expect(store.tickets.get(h.id)?.ended?.outcome).toBe('stopped')
    expect((await h.query()).status).toBe('stopped')
  })

it('retains the full timeout window after an append is reassessed under a new policy', async () => {
  let clock = Date.now()
  const h = await activeDelegation(() => new Date(clock).toISOString())
  const { engine, store, policy } = h
  await h.inbound.receive(h.command('append'))
  const trigger = store.triggers.byCommand('delegation', 'append')!.id
  engine.evaluateDue()
  policy.version = 'v2'
  engine.policyChanged('test', 'v2')
  engine.evaluateDue()
  for (let attempt = 0; attempt < 3; ++attempt) {
    expect((await h.query()).receipts.append).toBe('pending')
    const candidate = engine.candidate(trigger)!
    expect(candidate.policyVersion).toBe('v2')
    engine.candidateDelivered(candidate.evalId)
    clock += policy.evalTimeoutMs + 1
    engine.evaluateDue()
  }
  expect((await h.query()).receipts.append).toBe('unavailable')
  expect((await h.stop()).status).toBe('stopped')
})

it.each(['active evaluation', 'previous reason', 'previous ticket', 'old decision', 'refused input', 'wrong outcome'])(
  'rejects inconsistent follow-up history after a policy change (%s)', async damage => {
    const h = await activeDelegation()
    const { engine, store, policy } = h
    await h.inbound.receive(h.command('append'))
    const trigger = store.triggers.byCommand('delegation', 'append')!.id
    engine.evaluateDue()
    policy.version = 'v2'
    engine.policyChanged('test', 'v2')
    const previous = store.decisions.get(store.triggers.disposition(trigger)!.decisionId!)!
    engine.evaluateDue()
    expect((await h.query()).receipts.append).toBe('pending')
    if (damage !== 'active evaluation') engine.cancelAssessment(trigger, '取消这次补充')
    const record = store.triggers.disposition(trigger)!
    switch (damage) {
      case 'active evaluation': record.evalId = 'other'; break
      case 'previous reason': store.decisions.save({ ...previous, reason: [{ code: 'timeout' }] }); break
      case 'previous ticket': store.decisions.save({ ...previous, ticketId: h.id }); break
      case 'old decision':
        record.decisionId = previous.id
        record.evalId = previous.evalId
        delete record.consumption
        break
      case 'refused input': record.consumption!.inputId = 'other'; break
      case 'wrong outcome': record.consumption!.outcome = 'unavailable'; break
    }
    store.triggers.saveDisposition(trigger, record)
    await expect(h.query()).rejects.toThrow(/原始请求/)
    await expect(h.stop()).rejects.toThrow(/原始请求/)
    expect(store.tickets.get(h.id)?.ended).toBeUndefined()
  })

it('distinguishes the closed assessment of an attached input from an executed stop', async () => {
  const h = await activeDelegation(), submit = delegated('alpha')
  submit.request.delegatedWork = { kind: 'coordinate', designOwnerInstanceId: 'leaf', requiresDesignReview: false }
  await h.inbound.receive({ ...submit, request: { ...submit.request, operation: 'append', commandId: 'queued' } })
  const id = h.store.triggers.byCommand('delegation', 'queued')!.id
  h.engine.evaluateDue()
  expect(h.engine.candidate(id)).toBeDefined()
  h.engine.attach(h.id, id)
  const disposition = h.store.triggers.disposition(id)!
  expect(disposition.consumption?.decisionId).toBeUndefined()
  const closed = h.store.decisions.get(disposition.decisionId!)!
  expect(closed).toMatchObject({ kind: 'ignore', reason: [{ code: 'routed', values: { ticket: h.id } }] })
  expect((await h.query()).receipts.queued).toBe('applied')
  closed.reason = [{ code: 'routed', values: { ticket: 'other' } }]
  h.store.decisions.save(closed)
  await expect(h.query()).rejects.toThrow(/原始请求/)
})

it('keeps the original delegation queryable and stoppable when orchestrator_route ignores an append', async () => {
  const root = temporary(), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const results: unknown[] = []
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'worker') {
      await turn.tool('orchestrator_report', { state: 'blocked', summary: '等待选择文件。', human_action: '核对哪个文件？' })
      return
    }
    const card = JSON.parse(turn.text)
    if (card.kind === 'candidate' && card.dispatch.operation === 'append')
      results.push(await turn.tool('orchestrator_route', { decisions: [
        { kind: 'ignore', trigger_id: card.trigger_id, reason: '内容重复。' },
      ] }))
  })
  const runtime = createProcessRuntime({ instanceId: 'leaf', organizationName: '核对', brainName: '助手',
    workspace, stateDir: join(root, 'state'), allowedParents: ['team'], workerTools: ['read'],
    maxWorkers: 1, model: { provider: 'fixture', model: 'test' } }, { run: vi.fn(), cancel: vi.fn() }, { native: native.native })
  dispose.push(() => runtime.close())
  const submit = delegated('router-ignore'), { ticketId } = await runtime.delegation(submit)
  const current = () => runtime.lifecycleDelegation(query(submit))
  await vi.waitFor(async () => expect((await current()).status).toBe('blocked'), { timeout: 5000 })
  await runtime.delegation({ ...submit, request: { ...submit.request, operation: 'append', commandId: 'append' } })
  await vi.waitFor(() => expect(results).toMatchObject([{ results: [{ decision: 'ignore' }] }]), { timeout: 5000 })
  expect(native.errors).toEqual([])
  expect(await current()).toMatchObject({ ticketId, status: 'blocked', receipts: { append: 'ignored' } })
  const stop = await runtime.lifecycleDelegation({ ...submit, request: { ...submit.request, operation: 'stop', commandId: 'stop' } })
  expect(stop).toMatchObject({ ticketId, status: 'stopped', executionStopped: true, receipts: { append: 'ignored', stop: 'applied' } })
}, 15000)

/** Persist the PR #89 layout at the transaction boundary between expiration and
 * starting a replacement. The old writer left the expired evaluation ID in place. */
async function interruptedPolicyRetry(operation: 'append' | 'stop') {
  let clock = Date.now()
  const f = fixture(() => new Date(clock).toISOString())
  const { store, engine, inbound, policy, config, close } = f.open()
  const submit = delegated('upgrade')
  const start = await inbound.receive(submit), id = start.ticketId!
  engine.assignmentStarted(id, start.assignmentId!)
  const command = (op: 'append' | 'stop'): DelegationEnvelope =>
    ({ ...submit, request: { ...submit.request, operation: op, commandId: op } })
  await inbound.receive(command(operation))
  const trigger = store.triggers.byCommand('delegation', operation)!.id
  engine.evaluateDue()
  policy.version = 'v2'
  engine.policyChanged('test', 'v2')
  engine.evaluateDue()
  const active = engine.candidate(trigger)!
  engine.candidateDelivered(active.evalId)
  const legacy = store.triggers.disposition(trigger)!
  expect(legacy.evalId).toBe(active.evalId)
  expect(store.decisions.get(legacy.decisionId!)?.evalId).not.toBe(active.evalId)
  clock += policy.evalTimeoutMs + 1
  f.model.mockImplementationOnce(() => { throw new Error('interrupted') })
  expect(() => engine.evaluateDue()).toThrow('interrupted')
  expect(store.threads.get(active.thread.key)).toMatchObject({ pending: [trigger], expired: 1 })
  expect(engine.candidate(trigger)).toBeUndefined()
  store.triggers.saveDisposition(trigger, legacy)
  const file = store.db.location()!, stateDir = dirname(file), workspace = join(stateDir, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId: config.instanceId, workspace }))
  await close()
  const request = DelegationRequestSchema.parse(query(submit).request)
  const manager = '../jarvis/process-runtime/manager.mjs'
  const { readStoppedDelegation } = await import(manager)
  const offline = () => readStoppedDelegation({ ...config, stateDir, workspace },
    submit.sourceInstanceId, request, { tools: config.workerTools }, true)
  return { open: f.open, file, offline, trigger, thread: active.thread.key, id, query: query(submit), stop: command('stop') }
}

it.each(['stop', 'retry', 'attach', 'queued-stop', 'completed-stop'] as const)(
  'recovers a PR #89 interrupted policy retry through live and stopped reads (%s)', async mode => {
    const op = mode === 'completed-stop' || mode === 'queued-stop' ? 'stop' : 'append'
    const h = await interruptedPolicyRetry(op)
    const pending = { ticketId: h.id, status: 'running', receipts: { [op]: 'pending' } }
    const before = readFileSync(h.file)
    expect(h.offline()).toMatchObject(pending)
    expect(readFileSync(h.file).equals(before)).toBe(true)
    const { engine, inbound, store, close } = h.open()
    expect(await inbound.receiveLifecycle(h.query)).toMatchObject(pending)
    if (mode === 'retry') {
      engine.evaluateDue()
      expect(engine.candidate(h.trigger)?.policyVersion).toBe('v2')
      expect(await inbound.receiveLifecycle(h.query)).toMatchObject(pending)
    }
    if (mode === 'completed-stop') {
      engine.report(h.id, { state: 'ready', summary: '已完成。' })
      expect((await inbound.receiveLifecycle(h.stop)).receipts.stop).toBe('ignored')
    } else if (mode === 'attach' || mode === 'retry') {
      const ticket = engine.attach(h.id, h.trigger)
      expect(ticket.inputs.at(-1)).toMatchObject({ triggerId: h.trigger, delegated: true })
      expect(engine.attach(h.id, h.trigger).inputs).toEqual(ticket.inputs)
      expect((await inbound.receiveLifecycle(h.query)).receipts.append).toBe('applied')
    }
    const status = mode === 'completed-stop' ? 'completed' : 'stopped'
    const result = { status, receipts: { stop: mode === 'completed-stop' ? 'ignored' : 'applied' } }
    expect(await inbound.receiveLifecycle(h.stop)).toMatchObject(result)
    expect(await inbound.receiveLifecycle(h.stop)).toMatchObject(result)
    expect(store.tickets.get(h.id)?.ended?.outcome).toBe(status)
    await close()
    expect(h.offline()).toMatchObject({ ticketId: h.id, status })
  })

it.each(['no expiration', 'not pending', 'already applied'] as const)(
  'requires matching queue and consumption evidence for a legacy expired retry (%s)', async damage => {
    const h = await interruptedPolicyRetry('append')
    const { store, engine, inbound, close } = h.open()
    if (damage === 'already applied') engine.attach(h.id, h.trigger)
    const thread = store.threads.get(h.thread)!
    if (damage === 'no expiration') delete thread.expired
    else thread.pending = damage === 'not pending' ? [] : [h.trigger]
    store.threads.save(thread)
    await expect(inbound.receiveLifecycle(h.query)).rejects.toThrow(/原始请求/)
    await expect(inbound.receiveLifecycle(h.stop)).rejects.toThrow(/原始请求/)
    expect(store.tickets.get(h.id)?.ended).toBeUndefined()
    await close()
    expect(h.offline).toThrow(/原始请求/)
  })

it.each(['queued', 'answer', 'stale', 'stopQueued'] as const)(
  'preserves the original delegation when a command finishes before policy reassessment (%s)', async mode => {
    const h = await activeDelegation()
    const { engine, store, id, policy } = h
    const ask = (question: string) => engine.report(id, { state: 'blocked', summary: '请选择', question }).attention!.id
    const operation = mode === 'stopQueued' ? 'stop' : mode === 'queued' ? 'append' : 'answer'
    await h.inbound.receive(h.command(operation, operation === 'answer' ? ask('检查哪个文件？') : undefined))
    const trigger = store.triggers.byCommand('delegation', operation)!.id
    engine.evaluateDue()
    expect(engine.candidate(trigger)).toBeDefined()
    policy.version = 'v2'
    engine.policyChanged('test', 'v2')
    expect(engine.candidate(trigger)).toBeUndefined()
    const currentQuestion = mode === 'stale' ? ask('要换成哪个文件？') : undefined
    if (operation === 'stop') engine.report(id, { state: 'ready', summary: '已完成。' })
    expect((await h.query()).receipts[operation]).toBe('pending')

    if (operation === 'stop') {
      expect(await h.stop()).toMatchObject({ status: 'completed', receipts: { stop: 'ignored' } })
    } else {
      const { mainTools } = await import('../src/app/tools/main.ts')
      const { SessionId } = await import('@deepseek-ai/dsh-session')
      type MainToolsHost = import('../src/app/tools/main.ts').MainToolsHost
      const host: Partial<MainToolsHost> = { engine, store, quietly: run => run(), requestPass: vi.fn() }
      const route = mainTools(host as MainToolsHost, { id: SessionId('main') })
        .find(tool => tool.name === 'orchestrator_route')!
      const args = route.schema.parse({ decisions: [{ trigger_id: trigger, ticket_id: id, kind: 'attach' }] })
      const result = await route.execute(args, new AbortController().signal)
      expect(result).toMatchObject({ results: [mode === 'stale' ? { refused: expect.any(String) } : { ticket: expect.any(Object) }] })
      if (currentQuestion) expect(store.tickets.get(id)?.attention?.id).toBe(currentQuestion)
    }

    const outcome = mode === 'stopQueued' ? 'ignored' : mode === 'stale' ? 'conflict' : 'applied'
    const status = mode === 'stopQueued' ? 'completed' : mode === 'stale' ? 'blocked' : 'running'
    expect(await h.query()).toMatchObject({ ticketId: id, status, receipts: { [operation]: outcome } })
    const end = operation === 'stop' ? 'completed' : 'stopped'
    expect(await h.stop()).toMatchObject({ status: end, receipts: { [operation]: outcome } })
    expect(store.tickets.get(id)?.ended?.outcome).toBe(end)
  })

it.each(['append', 'answer'] as const)('never treats a terminal timeout as a queued %s', async op => {
  const h = await activeDelegation()
  const { engine, store, policy } = h
  const ask = () => engine.report(h.id, { state: 'blocked', summary: '请选择', question: '检查哪个文件？' }).attention!.id
  await h.inbound.receive(h.command(op, op === 'answer' ? ask() : undefined))
  const trigger = store.triggers.byCommand('delegation', op)!.id
  engine.evaluateDue()
  policy.version = 'v2'
  engine.policyChanged('test', 'v2')
  if (op === 'answer') {
    engine.report(h.id, { state: 'blocked', summary: '请选择', question: '是否换一个文件？' })
    expect(() => engine.attach(h.id, trigger)).toThrow()
  } else engine.attach(h.id, trigger)
  expect((await h.query()).receipts[op]).toBe(op === 'answer' ? 'conflict' : 'applied')
  const decision = store.decisions.get(store.triggers.disposition(trigger)!.decisionId!)!
  store.decisions.save({ ...decision, reason: [{ code: 'timeout' }] })
  await expect(h.query()).rejects.toThrow(/原始请求/)
  await expect(h.stop()).rejects.toThrow(/原始请求/)
})
