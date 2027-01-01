import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DepartmentRequirement } from '../src/app/department-requirement.ts'
import { Effects } from '../src/app/effects.ts'
import { Prompts } from '../src/app/prompts.ts'
import { ScopedRouter, type RouterDecision } from '../src/app/scoped-router.ts'
import { Sessions } from '../src/app/sessions.ts'
import { Store } from '../src/app/store.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import { recordWorkerDecisions, workerDecisionHistory } from '../src/app/worker-decisions.ts'
import { AcceptanceSpecSchema } from '../src/core/acceptance-spec.ts'
import { bindDocumentAssignment, recordDocumentEvidence } from '../src/core/delegated-work.ts'
import { Engine, key, type Assignment, type Policy, type ResultReview, type Ticket } from '../src/core/index.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { family } from '../src/kv.ts'
import type { DelegationLink } from '../src/process-runtime/delegation-contract.ts'
import type { DelegationBinding } from '../src/process-runtime/delegation-executor.ts'
import { DepartmentWaits } from '../src/process-runtime/department-waits.ts'
import { internalTaskRiskInput } from '../src/process-runtime/deterministic-admission.ts'

const outgoing = family<DelegationBinding>('process-delegation:out:')
const spec = AcceptanceSpecSchema.parse({ targetMilestone: 'deployed_prod', criteria: [{ id: 'c', description: '检查日志' }],
  mandatoryIds: ['c'], forbiddenChanges: [] })
const at = '2027-01-01T00:00:00Z'
let dir: string, store: Store, router: ScopedRouter
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'delegated-design-'))
  store = new Store(join(dir, 'core.sqlite'))
  router = new ScopedRouter(store, 'manager')
})
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })

it.each([false, true])('resumes the original department_ready request after orchestrator_route (missing_department=%s)', async missing => {
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000, admitsInferred: () => false,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true }
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn(), release: vi.fn() }, resultReview: { request: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  const workRef = 'work', text = '核对清单', task = { text }
  const context = new Context(), board = new HealthBoard(), prompts = new Prompts(store, () => 100_000, () => [], () => false)
  const sessions = new Sessions({ context, store, prompts, effects: new Effects(store, board), health: board.claim('models'),
    masterId: 'router', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
    scoped: { store, router, work: () => ({ workRef, task }), candidate: id => engine.candidate(id),
      delivered: id => engine.candidateDelivered(id) }, router: () => engine.router, retryReview: vi.fn() })
  const relay = vi.fn<Sessions['relay']>()
  const waits = new DepartmentWaits({ instanceId: router.instanceId, organizationName: '管理部' }, store, engine, { relay })
  engine.receive({ id: 'original', source: 'jarvis', threads: [{ source: 'jarvis', id: 'thread' }],
    actor: { source: 'jarvis', id: 'user' }, human: true, addressed: 'direct', at, text, meta: { workRef },
    dispatch: { commandId: 'command', payloadHash: key('original'), operation: 'new', expectedInitialRecipients: [] } })
  const turn = router.begin({ workRef, requestId: 'route', task, text })
  if (turn.state !== 'run') throw new Error('Expected a fresh request')
  const { request } = turn
  expect(request.riskProfile.requiresDesignReview).toBe(false)
  const host: Partial<MainToolsHost> = { context, store, sessions, engine, prompts, scopedRouter: router, requestPass: vi.fn(),
    routerRequest: () => ({ ...request, stage: request.riskProfile.firstStage }), waitForDepartment: waits.stage.bind(waits) }
  const route = mainTools(host as MainToolsHost, { id: SessionId(request.sessionId) }).find(t => t.name === 'orchestrator_route')!
  const requirement: DepartmentRequirement = { responsibility: '核对清单', required_tools: ['read'], instructions: '核对每条记录。' }
  await expect(route.execute(route.schema.parse({ decisions: [{ kind: 'accept', trigger_id: 'original', title: text,
    worktree_name: 'verify', acknowledgement: '收到。', ...(missing && { missing_department: requirement }) }] }),
  new AbortController().signal)).resolves.toMatchObject({ results: [{ decision: 'accept' }] })
  const ticket = store.tickets.list()[0]!, assignment = ticket.assignments[0]!
  if (!missing) waits.stage(ticket.id, requirement, '等待核对清单。')
  const original = router.decisionLedger.dispatch(workRef, ticket.decisionId)!
  expect(original).toMatchObject({ outcome: missing ? 'deferred' : 'accepted', ticketId: ticket.id, assignmentId: assignment.id })
  expect(store.decisions.get(ticket.decisionId)?.kind).toBe('accept')
  waits.reconcile(() => [{ instanceId: 'dev', organizationName: '研发部', description: text, tools: ['read'] }])
  expect(relay).toHaveBeenCalledOnce()
  const [id, card] = relay.mock.calls[0]!
  expect(JSON.parse(card)).toMatchObject({ kind: 'department_ready', ticket_id: ticket.id, assignment_id: assignment.id })
  const resume = () => sessions['routerEnvelope'](id, card)
  expect(router.awaitingDesign(ticket)).toBe(false)
  expect(resume()).toMatchObject({ kind: 'department', work: { ticketId: ticket.id, assignmentId: assignment.id } })
  if (!missing) return
  const waitKey = 'process-department:wait:' + key('department-wait', router.instanceId, ticket.id, assignment.id)
  const wait = store.get<Record<string, unknown>>(waitKey)!
  for (const change of [undefined, { decisionId: 'other' }, { assignmentId: 'other' }, { ticketId: 'other' }]) {
    if (change) store.set(waitKey, { ...wait, ...change })
    else store.delete(waitKey)
    expect(router.awaitingDesign(ticket)).toBe(true)
    expect(resume).toThrow(/原始派工和方案记录/)
  }
  store.set(waitKey, wait)
  const altered = structuredClone(ticket)
  altered.assignments[0]!.resultReviews!.at(-1)!.evidenceRef = 'other'
  store.tickets.save(altered)
  expect(router.awaitingDesign(altered)).toBe(true)
  expect(() => router.requireDesignApproval(altered)).toThrow(/原始派工和方案记录/)
  expect(resume).toThrow(/原始派工和方案记录/)
  store.tickets.save(ticket)
  expect(resume()?.kind).toBe('department')
  const address = 'router:decision:' + key(key(router.instanceId, workRef), ticket.decisionId)
  for (const change of [{ outcome: 'rejected' }, { assignmentId: 'foreign' }, { ticketId: 'foreign' }]) {
    store.set(address, { ...original, ...change })
    expect(router.awaitingDesign(ticket)).toBe(true)
    expect(resume).toThrow(/原始派工和方案记录/)
  }
  store.set(address, original)
  expect(resume()?.kind).toBe('department')
  store.db.prepare('DELETE FROM decision WHERE id=?').run(ticket.decisionId)
  expect(router.awaitingDesign(ticket)).toBe(true)
  expect(resume).toThrow(/原始派工和方案记录/)
})

it.each(['更新生产', '已上线生产', 'deployed_prod'])('recognizes the production milestone %s without deployment keywords', targetMilestone => {
  expect(internalTaskRiskInput({ id: 't', source: 'jarvis', threads: [], actor: { source: 'jarvis', id: 'person' },
    human: true, at, text: '核对订单', meta: { userContext: { targetMilestone } },
    dispatch: { operation: 'new', commandId: 'c', payloadHash: 'hash', expectedInitialRecipients: [] },
  })?.production).toBe(true)
})

function ticketFor(target: string): Ticket {
  return { id: 'job', title: '发布日志', decisionId: 'decision', mandate: { strength: 'explicit', scope: '发布日志',
    actor: { id: 'root', source: 'delegation' }, policyVersion: 'p', basis: { via: 'delegation', delegation: {
      delegationId: 'work', parentInstanceId: 'root', parentTicketId: 'root-ticket', parentDecisionId: 'root-decision',
      parentAssignmentId: 'root-assignment', tools: ['read'] } } }, channels: [], createdAt: at, updatedAt: at,
    origin: { triggerId: 'trigger', triggerIds: ['trigger'] }, acceptanceSpec: spec, inputs: [], undelivered: [],
    assignments: [{ id: 'first', executionTarget: target, state: 'running', createdAt: at, acceptanceSpec: spec }] }
}

function commit(ticket: Ticket, decision: RouterDecision) {
  const turn = router.begin({ workRef: 'work', requestId: decision.id, task: { production: true }, text: ticket.title,
    ticketId: ticket.id, assignmentId: decision.assignmentId })
  if (turn.state !== 'run' && turn.state !== 'reconcile') throw new Error('Expected active turn')
  return router.commit(turn.request, () => {
    store.tickets.save(ticket)
    return decision
  })
}
function dispatch(target: string) {
  const ticket = ticketFor(target)
  commit(ticket, { kind: 'dispatch', outcome: 'accepted', id: ticket.decisionId, summary: '工作安排',
    stage: 'planning', targets: [target], assignmentId: 'first' })
  return ticket
}

function report(ticket: Ticket, producer: string) {
  const assignment = ticket.assignments.at(-1)!
  const summary = '已提交结果'
  const review: ResultReview = { id: 'r-' + assignment.id, summary, at, contextRef: 'context',
    evidenceRef: producer === router.instanceId ? key('local-result', assignment.id, 'ready', summary, '') : 'e-' + assignment.id }
  assignment.report = { state: 'waiting', summary, at }
  assignment.resultReviews = [review]
  if (producer !== router.instanceId) {
    const link = { delegationId: 'out-' + assignment.id, parentTicketId: ticket.id, parentAssignmentId: assignment.id }
    store.set(outgoing(key(ticket.id, assignment.id)), { commands: {}, accepted: true, reviewId: review.id,
      request: { ...link, targetInstanceId: producer, parentDecisionId: ticket.decisionId, operation: 'submit', path: ['manager'],
        commandId: 'submit', tools: ['read'], acceptanceSpec: spec },
      snapshot: { ...link, childInstanceId: producer, ticketId: producer + '-job', assignmentId: producer + '-assignment',
        summary, status: 'completed', receipts: { submit: 'applied' } } })
  }
  return { assignment, review }
}

function advance(ticket: Ticket, targets: string[], legacy = false) {
  const previous = ticket.assignments.at(-1)!, review = previous.resultReviews!.at(-1)!
  const next: Assignment = { id: 'next-' + previous.id, createdAt: at, state: 'running', acceptanceSpec: spec,
    executionTarget: targets[0], ...(targets.length > 1 && { executionTargets: targets }),
    continuation: { reviewId: review.id, instructions: '接续处理' } }
  previous.state = 'ended'
  Object.assign(previous, { endedReason: 'continuedAfterReview', endedAt: next.createdAt })
  review.decision = { kind: 'continue', assignmentId: next.id, at, summary: '继续', instructions: '接续处理',
    ...(targets.length > 1 ? { targetInstanceIds: targets } : { targetInstanceId: targets[0] }) }
  ticket.assignments.push(next)
  const decision: RouterDecision = { id: 'd-' + next.id, kind: 'review', outcome: 'continue', summary: '继续',
    assignmentId: previous.id, evidenceRef: review.evidenceRef, ticketId: ticket.id, targets }
  if (legacy) {
    router.decisionLedger.append('work', decision)
    store.tickets.save(ticket)
  } else commit(ticket, decision)
  return next
}

it('restores the actual plan owner on an old three-level delegation and binds later QA to the original vote', () => {
  const ticket = dispatch('planner')
  store.set('router:scope:' + key('manager', 'work'), { epoch: 1, turns: 1, bytes: 100, independent: true, planFirst: true,
    plan: { ticketId: ticket.id, assignmentId: 'first', authors: ['planner'] } })
  const { assignment, review } = report(ticket, 'planner')
  expect(router.planStep('work', ticket, assignment, review)?.stage).toBe('design_review')
  const reviewer = advance(ticket, ['local'])
  report(ticket, 'manager')
  recordWorkerDecisions(store, ticket, { instanceId: 'manager', organizationName: '管理部' }, [
    { title: 'design_review', situation: '核对方案', chosen: 'approved', evidence: review.evidenceRef, rationale: '满足原要求' },
  ])
  const developer = advance(ticket, ['dev'])
  const vote = workerDecisionHistory(store, ticket, 'manager')[0]!
  const approval = { ownerInstanceId: 'manager', ownerTicketId: ticket.id, planEvidenceId: review.evidenceRef,
    reviewerInstanceId: 'manager', reviewAssignmentId: reviewer.id, reviewDecisionId: vote.id,
    acceptanceSpecDigest: spec.acceptanceSpecDigest }
  expect(router.delegatedWork(ticket, developer, 'dev')).toMatchObject({ kind: 'execution', designApproval: approval })
  report(ticket, 'dev')
  const parallel = advance(ticket, ['qa', 'quality'])
  store.close()
  store = new Store(join(dir, 'core.sqlite'))
  router = new ScopedRouter(store, 'manager')
  const restored = store.tickets.get(ticket.id)!
  expect(router.designApproval(restored)).toEqual(approval)
  for (const target of ['qa', 'quality']) expect(router.delegatedWork(restored, parallel, target))
    .toMatchObject({ kind: 'execution', requiresDesignReview: true, designApproval: approval })
  expect(() => router.delegatedWork(restored, parallel, 'another')).toThrow()
  const changed = { ...restored, acceptanceSpec: AcceptanceSpecSchema.parse({ ...spec, targetMilestone: 'merged',
    acceptanceSpecDigest: undefined }) }
  expect(() => router.requireDesignApproval(changed)).toThrow()
  restored.assignments.at(-1)!.continuation!.reviewId = 'foreign'
  expect(() => router.delegatedWork(restored, restored.assignments.at(-1)!, 'qa')).toThrow()
  expect(() => router.requireDesignApproval(restored)).toThrow()
  store.delete('worker-decisions:' + ticket.id)
  expect(() => router.requireDesignApproval(ticket)).toThrow()
})

it('accepts an attested historical planning result on the replacement assignment without claiming a new plan', () => {
  const ticket = dispatch('local')
  const prior = ticket.assignments[0]!
  prior.state = 'ended'
  prior.endedReason = 'hostRestarted'
  const assignment: Assignment = { ...prior, id: 'replacement', state: 'running', endedReason: undefined }
  ticket.assignments.push(assignment)
  ticket.mandate.basis.source = 'delegation'
  const { review } = report(ticket, router.instanceId)
  ticket.completionPolicy = assignment.completionPolicy = {
    mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [],
  }
  expect(() => router.requireDesignApproval(ticket)).toThrow()
  ticket.planningAttestation = 'a'.repeat(64)
  bindDocumentAssignment(ticket, assignment, router.instanceId, { kind: 'planning', designOwnerInstanceId: 'root' }, '1'.repeat(64))
  expect(router.awaitingDesign(ticket)).toBe(false)
  expect(() => router.requireDesignApproval(ticket)).toThrow()
  recordDocumentEvidence(ticket, assignment, [{ path: 'requirements-spec.md', version: { sha256: 'e'.repeat(64), size: 12 } }], [])
  expect(router.planStep('work', ticket, assignment, review)).toBeUndefined()
  review.decision = { kind: 'accept', at, summary: '交回方案' }
  assignment.report = { state: 'ready', summary: review.decision.summary, at }
  const result = commit(ticket, { id: 'accept', kind: 'review', outcome: 'accepted', summary: review.decision.summary,
    assignmentId: assignment.id, evidenceRef: review.evidenceRef })
  expect(result.outcome).toBe('accepted')
  expect(router.designApproval(ticket)).toBeUndefined()
})

it('keeps a previously admitted high-risk leaf read-only until its stage is verified', () => {
  const ticket = dispatch('local')
  const { assignment, review } = report(ticket, router.instanceId)
  expect(router.awaitingDesign(ticket)).toBe(true)
  expect(router.planStep('work', ticket, assignment, review)).toBeUndefined()
  expect(() => router.requireDesignApproval(ticket)).toThrow()
  delete ticket.acceptanceSpec
  delete assignment.acceptanceSpec
  ticket.completionPolicy = assignment.completionPolicy = {
    mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [],
  }
  expect(router.awaitingDesign(ticket)).toBe(true)
  expect(() => router.requireDesignApproval(ticket)).toThrow()
})

it.each(['retried', 'hostRestarted'])('keeps the fixed stage on %s without treating an unrelated resume as a plan', reason => {
  const ticket = dispatch('planner')
  const replace = () => {
    const previous = ticket.assignments.at(-1)!
    const next: Assignment = { ...previous, id: 'replacement-' + previous.id }
    previous.endedReason = reason
    previous.state = 'ended'
    ticket.assignments.push(next)
    return next
  }
  const planner = replace()
  expect(router.delegatedWork(ticket, planner, 'planner')).toEqual({ kind: 'planning', designOwnerInstanceId: 'manager' })
  const { review } = report(ticket, 'planner')
  const firstReview = advance(ticket, ['quality'])
  const reviewer = replace()
  expect(router.delegatedWork(ticket, reviewer, 'quality')).toEqual({ kind: 'design_review',
    designOwnerInstanceId: 'manager', planEvidenceId: review.evidenceRef, authors: ['planner'] })
  firstReview.endedReason = 'completed'
  expect(() => router.delegatedWork(ticket, reviewer, 'quality')).toThrow()
})

it.each(['current', 'legacy', 'current-continue', 'legacy-continue', 'legacy-new'] as const)(
  'verifies the coordinator and exact decision path for a %s root dispatch', generation => {
  const legacy = generation.startsWith('legacy')
  router.isCoordinator = target => target === 'coordinator'
  const ticket = ticketFor('coordinator')
  ticket.mandate.basis = { via: 'addressed', addressed: 'direct', source: 'jarvis' }
  store.triggers.save({ id: ticket.origin.triggerId, source: 'jarvis', threads: [{ source: 'jarvis', id: 'work' }],
    actor: { id: 'person', source: 'jarvis' }, human: true, at, text: '核对订单',
    meta: { workRef: 'work', userContext: { targetMilestone: '更新生产' } } })
  const route = { kind: 'dispatch' as const, outcome: 'accepted' as const, id: ticket.decisionId, summary: '工作安排',
    ticketId: ticket.id, targets: ['coordinator'], assignmentId: 'first' }
  if (legacy) {
    // Older versions did not recognize the Chinese production milestone. The original
    // coordinator received an execution dispatch with no parent plan or typed work.
    router.decisionLedger.append('work', { ...route, stage: 'execution' })
    store.set('router:scope:' + key('manager', 'work'), { epoch: 1, turns: 1, bytes: 100, independent: false })
    store.tickets.save(ticket)
  } else {
    commit(ticket, { ...route, stage: 'planning' })
    router = new ScopedRouter(store, 'manager')
  }
  if (generation.includes('-')) {
    report(ticket, 'coordinator')
    advance(ticket, ['coordinator'], generation === 'legacy-continue')
    router = new ScopedRouter(store, 'manager')
  }
  router.isCoordinator = id => id === 'coordinator'
  const { assignment, review } = report(ticket, 'coordinator')
  const work = router.delegatedWork(ticket, assignment, 'coordinator')
  expect(work).toEqual({ kind: 'coordinate', designOwnerInstanceId: 'coordinator', requiresDesignReview: true })
  expect(router.planStep('work', ticket, assignment, review)).toBeUndefined()
  expect(router.awaitingDesign(ticket)).toBe(true)
  expect(() => router.requireDesignApproval(ticket)).toThrow()
  const address = outgoing(key(ticket.id, assignment.id))
  const row = store.get(address)!, snapshot = row.snapshot!
  if (!legacy || generation === 'legacy-new') row.request.delegatedWork = work
  const worker = { ...ticketFor('local'), id: 'review-ticket' }
  recordWorkerDecisions(store, worker, { instanceId: 'quality', organizationName: '质量审核部' }, [
    { title: 'design_review', situation: '核对方案', chosen: 'approved', evidence: 'version-1', rationale: '符合要求' },
  ])
  const vote = workerDecisionHistory(store, worker, 'quality')[0]!
  const ownerLink: DelegationLink = { delegationId: snapshot.delegationId, parentAssignmentId: assignment.id,
    parentDecisionId: ticket.decisionId, parentTicketId: ticket.id, parentInstanceId: 'manager',
    childInstanceId: 'coordinator', childTicketId: snapshot.ticketId!, childAssignmentId: snapshot.assignmentId!,
    childDecisionId: 'coordinator-decision', assignment: '', scope: '发布', strength: 'explicit', tools: ['read'] }
  const reviewerLink: DelegationLink = { ...ownerLink, parentInstanceId: 'coordinator', parentTicketId: snapshot.ticketId!,
    parentDecisionId: 'coordinator-decision', parentAssignmentId: 'owner-review', delegationId: 'delegated-review',
    childInstanceId: vote.instanceId, childTicketId: vote.ticketId, childAssignmentId: vote.assignmentId,
    childDecisionId: worker.decisionId }
  snapshot.lineage = [ownerLink]
  snapshot.decisionLineages = [[{ ...ownerLink, childAssignmentId: reviewerLink.parentAssignmentId }, reviewerLink]]
  snapshot.designApproval = { ownerInstanceId: 'coordinator', ownerTicketId: snapshot.ticketId!,
    planEvidenceId: vote.evidence!, reviewAssignmentId: 'owner-review', reviewerInstanceId: vote.instanceId,
    reviewDecisionId: vote.id, acceptanceSpecDigest: spec.acceptanceSpecDigest }
  store.set(address, row)
  expect(() => router.requireDesignApproval(ticket)).toThrow()
  snapshot.workerDecisions = [vote]
  store.set(address, row)
  expect(router.designApproval(ticket)).toEqual(snapshot.designApproval)
  expect(() => router.requireDesignApproval(ticket)).not.toThrow()
  expect(router.awaitingDesign(ticket)).toBe(false)
  const trigger = store.triggers.get(ticket.origin.triggerId)!
  if (trigger.source !== 'jarvis') throw new Error('Expected a Jarvis trigger')
  for (const workRef of [undefined, 'unrelated']) {
    store.triggers.save({ ...trigger, meta: { ...trigger.meta, workRef } })
    expect(router.designApproval(ticket)).toEqual(snapshot.designApproval)
  }
  store.triggers.save(trigger)
  if (row.request.delegatedWork?.kind === 'coordinate') {
    for (const delegatedWork of [undefined, { ...row.request.delegatedWork, requiresDesignReview: false }]) {
      store.set(address, { ...row, request: { ...row.request, delegatedWork } })
      expect(() => router.requireDesignApproval(ticket)).toThrow()
    }
    store.set(address, row)
  }
  if (assignment.continuation) {
    checkCoordinatorHistory(ticket)
    for (const missing of [undefined, '', ' ']) {
      for (const field of ['id', 'instructions']) {
        const broken = structuredClone(ticket)
        const previous = broken.assignments[0]!.resultReviews!.at(-1)!
        const continuation = broken.assignments[1]!.continuation!
        Object.assign(continuation, { [field === 'id' ? 'reviewId' : field]: missing })
        Object.assign(field === 'id' ? previous : previous.decision!, { [field]: missing })
        expect(() => router.requireDesignApproval(broken)).toThrow()
      }
    }
    const conflict = structuredClone(ticket)
    Object.assign(conflict.assignments[1]!, { executionTargets: ['coordinator'], executionTarget: 'other' })
    expect(() => router.requireDesignApproval(conflict)).toThrow()
    expect(() => router.participants(conflict, conflict.assignments[1]!)).toThrow()
    const old = structuredClone(ticket)
    old.assignments[0]!.executionTarget = 'substitute'
    expect(() => router.requireDesignApproval(old)).toThrow()
    const changed = structuredClone(ticket)
    changed.assignments[1]!.continuation!.reviewId = 'foreign'
    expect(() => router.requireDesignApproval(changed)).toThrow()
    const address = 'router:decision:' + key(key('manager', 'work'), 'd-' + assignment.id)
    const saved = store.get<RouterDecision>(address)!
    for (const evidenceRef of [undefined, '', '   ', ' padded ']) {
      const missing = structuredClone(ticket)
      Object.assign(missing.assignments[0]!.resultReviews![0]!, { evidenceRef })
      store.set(address, { ...saved, evidenceRef })
      expect(() => router.requireDesignApproval(missing)).toThrow()
    }
    store.set(address, saved)
    const contradictory = structuredClone(ticket)
    const previous = contradictory.assignments[0]!.resultReviews![0]!.decision!
    Object.assign(previous, { targetInstanceId: 'other', targetInstanceIds: ['coordinator'] })
    expect(() => router.requireDesignApproval(contradictory)).toThrow()
    Object.assign(previous, { targetInstanceId: 'coordinator' })
    expect(() => router.requireDesignApproval(contradictory)).not.toThrow()
    for (const wrong of [{ nextAssignmentId: 'foreign' }, { targets: ['foreign'] }, { evidenceRef: 'foreign' },
      ...(generation !== 'legacy-continue' ? [{ nextAssignmentId: undefined }] : [])]) {
      store.set(address, { ...saved, ...wrong })
      expect(() => router.requireDesignApproval(ticket)).toThrow()
    }
    store.set(address, saved)
  }
  for (const field of ['ownerTicketId', 'reviewAssignmentId', 'reviewerInstanceId', 'planEvidenceId', 'reviewDecisionId', 'acceptanceSpecDigest'] as const) {
    store.set(address, { ...row, snapshot: { ...snapshot, designApproval: { ...snapshot.designApproval, [field]: 'a'.repeat(64) } } })
    expect(() => router.requireDesignApproval(ticket)).toThrow()
  }
  review.decision = { kind: 'accept', at, summary: '确认完成' }
  const accept = () => commit(ticket, { id: 'final', kind: 'review', outcome: 'accepted', assignmentId: assignment.id,
    evidenceRef: review.evidenceRef, summary: '确认完成' })
  expect(accept).toThrow()
  expect(router.awaitingDesign(ticket)).toBe(true)
  store.set(address, row)
  expect(accept().outcome).toBe('accepted')
})

it('keeps external design responsibility across turns and refuses reassignment to another department', () => {
  router.isCoordinator = id => id === 'coordinator'
  const ticket = ticketFor('coordinator')
  ticket.mandate.basis = { via: 'addressed', addressed: 'direct', source: 'jarvis' }
  store.triggers.save({ id: 'trigger', source: 'jarvis', threads: [], actor: { id: 'person', source: 'jarvis' },
    human: true, at, text: '数据库迁移', meta: { workRef: 'work' } })
  commit(ticket, { kind: 'dispatch', outcome: 'accepted', id: ticket.decisionId, summary: '交给管理部',
    assignmentId: 'first', stage: 'planning' })
  const scope = () => store.get<{plan?: unknown; independent?: boolean; planFirst?: boolean}>('router:scope:' + key('manager', 'work'))!
  expect(scope().plan).toBeUndefined()
  expect(scope().independent).toBeFalsy()
  expect(scope().planFirst).toBeFalsy()
  report(ticket, 'coordinator')
  expect(() => advance(structuredClone(ticket), ['other'])).toThrow()
  const next = advance(ticket, ['coordinator'])
  expect(scope().plan).toBeUndefined()
  expect(scope().independent).toBeFalsy()
  expect(scope().planFirst).toBeFalsy()
  expect(router.delegatedWork(ticket, next, 'coordinator')).toMatchObject({ kind: 'coordinate', requiresDesignReview: true })
})

async function resumeMissingDepartment(text: string, direct: boolean) {
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000, admitsInferred: () => false,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true }
  const { OriginalProcess } = await import('../src/process-runtime/original-runtime.ts')
  const verifier = Object.assign(Object.create(OriginalProcess.prototype), {
    runtime: { store, engine: { router: { requests: router } } }, business: { verify: vi.fn() },
    config: { instanceId: 'manager' }, gateway: { draftRequirement: () => undefined },
  })
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn(), release: vi.fn() }, resultReview: {
      request: vi.fn(),
      authorize: (ticket, assignment, decision) => {
        if (decision.kind !== 'accept') return
        expect(() => router.requireDesignApproval(ticket)).toThrow()
        verifier.verifyOriginalResult(ticket, assignment, decision.summary)
        expect(router.awaitingDesign(ticket)).toBe(true)
      },
      verifyCompletion: (ticket, assignment) => verifier.verifyOriginalResult(ticket, assignment),
    },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  const workRef = 'work', task = { text }
  const context = new Context(), board = new HealthBoard(), prompts = new Prompts(store, () => 100_000, () => [], () => false)
  const sessions = new Sessions({ context, store, prompts, effects: new Effects(store, board), health: board.claim('models'),
    masterId: 'router', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
    scoped: { store, router, work: () => ({ workRef, task }), candidate: id => engine.candidate(id),
      delivered: id => engine.candidateDelivered(id) }, router: () => engine.router, retryReview: vi.fn() })
  const relay = vi.fn<Sessions['relay']>()
  const waits = new DepartmentWaits({ instanceId: router.instanceId, organizationName: '管理部' }, store, engine, { relay })
  engine.receive({ id: 'original', source: 'jarvis', threads: [{ source: 'jarvis', id: 'thread' }],
    actor: { source: 'jarvis', id: 'user' }, human: true, addressed: 'direct', at, text, meta: { workRef },
    dispatch: { commandId: 'command', payloadHash: key('original'), operation: 'new', expectedInitialRecipients: [] } })
  engine.evaluateDue()
  const candidate = sessions['routerEnvelope']('candidate:' + engine.candidate('original')!.evalId,
    JSON.stringify({ kind: 'candidate', trigger_id: 'original' }))!
  const turn = router.begin(candidate.work)
  if (turn.state !== 'run') throw new Error('Expected a fresh request')
  const { request } = turn
  const host: Partial<MainToolsHost> = { context, store, sessions, engine, prompts, requestPass: vi.fn(),
    waitForDepartment: waits.stage.bind(waits) }
  if (!direct) {
    const decide = engine.decide.bind(engine)
    vi.spyOn(engine, 'decide').mockImplementation((...args) => sessions.applyRouterCommand(() => decide(...args)))
  }
  const initial = direct ? { ...host, scopedRouter: router, routerRequest: () => ({ ...request, stage: request.riskProfile.firstStage }) } : host
  const route = mainTools(initial as MainToolsHost, { id: SessionId(request.sessionId) }).find(t => t.name === 'orchestrator_route')!
  const requirement: DepartmentRequirement = { responsibility: '核对清单', required_tools: ['read'], instructions: text }
  const input = route.schema.parse({ decisions: [{ kind: 'accept', trigger_id: 'original', title: text,
    worktree_name: 'verify', acknowledgement: '收到。', missing_department: requirement }] })
  const apply = () => route.execute(input, new AbortController().signal)
  expect(await (direct ? apply() : sessions['executeRouterTool']({ envelope: candidate, request }, route.name, input,
    'router-request:' + request.routerRequestSeq, apply))).toMatchObject({ results: [{ decision: 'accept' }] })
  const ticket = store.tickets.list()[0]!, first = ticket.assignments[0]!
  expect(router.decisionLedger.dispatch(workRef, ticket.decisionId)?.outcome).toBe(direct ? 'deferred' : 'accepted')
  expect(first.resultReviews?.at(-1)?.summary).toBe('Waiting for required responsibility: ' + requirement.responsibility)
  waits.reconcile(() => [{ instanceId: 'dev', organizationName: '研发部', description: text, tools: ['read'] }])
  expect(relay).toHaveBeenCalledOnce()
  const [id, card] = relay.mock.calls[0]!
  const envelope = sessions['routerEnvelope'](id, card)!
  const ready = router.begin(envelope.work)
  if (ready.state !== 'run') throw new Error('Expected a department offer')
  host.resumeDepartment = async (ticketId, assignmentId, reviewId, target, summary, rework) => {
    waits.validateResume(ticketId, assignmentId, reviewId, target, JSON.parse(card).execution_targets)
    return waits.resume(ticketId, assignmentId, reviewId, target, summary, rework)
  }
  const tool = mainTools(host as MainToolsHost, { id: SessionId(ready.request.sessionId) }).find(t => t.name === 'orchestrator_department_resume')!
  const args = tool.schema.parse({ ticket_id: ticket.id, assignment_id: first.id, review_id: envelope.reviewId,
    target_instance_id: 'dev', summary: '核对清单' })
  await sessions['executeRouterTool']({ envelope, request: ready.request }, tool.name, args, 'router-request:' + ready.request.routerRequestSeq,
    () => tool.execute(args, new AbortController().signal))
  const latest = store.tickets.get(ticket.id)!, next = latest.assignments.at(-1)!
  expect(latest.assignments).toHaveLength(2)
  expect(waits.held(latest)).toBe(false)
  expect(router.isActive(ready.request)).toBe(false)
  return { latest, next, engine, host, sessions, step: envelope.planStep }
}

for (const direct of [false, true]) {
  it.each([
    { text: '核对清单', stage: 'execution', after: 'execute' },
    { text: '先独立评审方案，再合并 main', stage: 'planning', after: 'independent review' },
    { text: '先出方案，再改按钮', stage: 'planning', after: 'continue' },
    { text: '先出方案，再改按钮', stage: 'planning', after: 'accept' },
  ])('resumes $text at $stage after missing_department via ' + (direct ? 'mainTools' : 'Sessions') + ' ($after)', async ({ text, stage, after }) => {
    const { latest, next, engine, host, sessions, step } = await resumeMissingDepartment(text, direct)
    expect(router.delegatedWork(latest, next, 'dev')?.kind).toBe(stage)
    if (stage === 'planning') expect(step).toMatchObject({ stage, unassigned: true })
    else expect(step).toBeUndefined()
    expect(router.awaitingDesign(latest)).toBe(stage === 'planning')
    if (after !== 'continue' && after !== 'accept') return
    const review = engine.stageResultReview(latest.id, next.id, key('plan', next.id), '已写好修改按钮的方案。')
    const envelope = sessions['routerEnvelope'](review.id, JSON.stringify({ kind: 'result_review', ticket_id: latest.id,
      assignment_id: next.id, review_id: review.id }))!
    const turn = router.begin(envelope.work)
    if (turn.state !== 'run') throw new Error('Expected a plan review')
    const resolve = engine.resolveResultReview.bind(engine)
    vi.spyOn(engine, 'resolveResultReview').mockImplementation((...args) => sessions.applyRouterCommand(() => resolve(...args)))
    const tool = mainTools(host as MainToolsHost, { id: SessionId(turn.request.sessionId) }).find(t => t.name === 'orchestrator_result_review')!
    const args = tool.schema.parse({ ticket_id: latest.id, assignment_id: next.id, review_id: review.id,
      decision: after === 'accept' ? { kind: 'accept', summary: '方案已确认。' }
        : { kind: 'continue', target_instance_id: 'dev', summary: '方案已确认。', instructions: '按方案修改按钮。' } })
    await sessions['executeRouterTool']({ envelope, request: turn.request }, tool.name, args, 'router-request:' + turn.request.routerRequestSeq,
      () => tool.execute(args, new AbortController().signal))
    const updated = store.tickets.get(latest.id)!
    expect(router.awaitingDesign(updated)).toBe(false)
    if (after === 'accept') expect(updated.assignments.at(-1)?.resultReviews?.at(-1)?.decision?.kind).toBe('accept')
    else expect(router.delegatedWork(updated, updated.assignments.at(-1)!, 'dev')).toMatchObject({ kind: 'execution', requiresDesignReview: false })
  })
}

async function plainPlanReview(state: 'waiting' | 'blocked' | 'failed' = 'waiting', retry = false) {
  const { latest, next: original, engine, host, sessions } = await resumeMissingDepartment('先出方案，再改按钮', false)
  let next = original
  if (retry) {
    engine.assignmentStarted(latest.id, original.id)
    engine.stageResultReview(latest.id, original.id, 'failed', '未能完成方案。', undefined, { state: 'failed', summary: '未能完成方案。' })
    const retried = engine.retryTicket(latest.id)
    next = retried.assignments.at(-1)!
    expect(next.id).not.toBe(original.id)
    expect(router.delegatedWork(retried, next, 'dev')?.kind).toBe('planning')
    engine.assignmentStarted(latest.id, next.id)
  }
  const summary = state === 'waiting' ? '已写好修改按钮的方案。' : '未能完成方案。'
  const review = engine.stageResultReview(latest.id, next.id, key('plan', next.id), summary, undefined, { state, summary })
  const envelope = sessions['routerEnvelope'](review.id, JSON.stringify({ kind: 'result_review', ticket_id: latest.id,
    assignment_id: next.id, review_id: review.id }))!
  const turn = router.begin(envelope.work)
  if (turn.state !== 'run') throw new Error('Expected a plan review')
  const resolve = engine.resolveResultReview.bind(engine)
  vi.spyOn(engine, 'resolveResultReview').mockImplementation((...args) => sessions.applyRouterCommand(() => resolve(...args)))
  const tool = mainTools(host as MainToolsHost, { id: SessionId(turn.request.sessionId) }).find(t => t.name === 'orchestrator_result_review')!
  const ticket = () => store.tickets.get(latest.id)!
  const submit = async (action: 'accept' | 'continue') => {
    const args = tool.schema.parse({ ticket_id: latest.id, assignment_id: next.id, review_id: review.id,
      decision: action === 'accept' ? { kind: 'accept', summary: '方案已确认。' }
        : { kind: 'continue', target_instance_id: 'dev', summary: '请继续处理。', instructions: '请重新提交方案。' } })
    await sessions['executeRouterTool']({ envelope, request: turn.request }, tool.name, args, 'router-request:' + turn.request.routerRequestSeq,
      () => tool.execute(args, new AbortController().signal))
  }
  return { ticket, submit, envelope, assignmentId: next.id, review }
}

for (const action of ['continue', 'accept'] as const) {
  it('checks the successful retry of a plain plan before ' + action, async () => {
    const { ticket, submit, assignmentId } = await plainPlanReview('waiting', true)
    expect(router.awaitingDesign(ticket())).toBe(true)
    await submit(action)
    const current = ticket()
    expect(current.assignments.find(item => item.id === assignmentId)?.resultReviews?.at(-1)?.decision?.kind).toBe(action)
    expect(router.awaitingDesign(current)).toBe(false)
    expect(() => router.requireDesignApproval(current)).not.toThrow()
    if (action === 'accept') expect(current.ended?.outcome).toBe('completed')
    else expect(router.delegatedWork(current, current.assignments.at(-1)!, 'dev')?.kind).toBe('execution')
  })

  it.each(['author', 'reviewer'] as const)('rolls back ' + action + ' when the plain plan %s changes before the decision', async field => {
    const { ticket, submit } = await plainPlanReview()
    const name = 'router:scope:' + key(router.instanceId, 'work')
    const scope = store.get<{ plan: { authors: string[]; reviewAssignmentId?: string } }>(name)!
    if (field === 'author') scope.plan.authors = ['other']
    else scope.plan.reviewAssignmentId = 'other'
    store.set(name, scope)
    const before = ticket(), history = router.decisionLedger.forWork('work')
    await expect(submit(action)).rejects.toThrow()
    expect(ticket()).toEqual(before)
    expect(router.decisionLedger.forWork('work')).toEqual(history)
    expect(router.awaitingDesign(ticket())).toBe(true)
    expect(() => router.requireDesignApproval(ticket())).toThrow()
  })
}

it.each(['failed', 'blocked'] as const)('keeps a %s plain plan in planning when requesting a replacement', async state => {
  const { ticket, submit, envelope, assignmentId } = await plainPlanReview(state)
  const prior = ticket().assignments.at(-1)!
  expect(prior.report?.state).toBe(state)
  await expect(submit('accept')).rejects.toThrow()
  expect(ticket().assignments.at(-1)).toEqual(prior)
  await submit('continue')
  const result = ticket(), replacement = result.assignments.at(-1)!
  expect(result.assignments).toHaveLength(3)
  expect(replacement.id).not.toBe(assignmentId)
  expect(router.delegatedWork(result, replacement, 'dev')?.kind).toBe('planning')
  expect(router.awaitingDesign(result)).toBe(true)
  expect(() => router.requireDesignApproval(result)).toThrow()
  expect(envelope.planStep).toMatchObject({ stage: 'planning', unassigned: false, authors: ['dev'] })
  expect(replacement.continuation?.instructions).toContain('请重新提交方案。')
  expect(replacement.continuation?.instructions).not.toContain('独立评审')
})

it('rechecks the original plain plan and unique approval after plan-only acceptance', async () => {
  const { ticket, submit, assignmentId, review } = await plainPlanReview()
  await submit('accept')
  const accepted = ticket()
  expect(accepted.ended?.outcome).toBe('completed')
  expect(router.awaitingDesign(accepted)).toBe(false)
  expect(() => router.requireDesignApproval(accepted)).not.toThrow()
  const revised = ticket()
  revised.assignments.at(-1)!.report!.summary = '其他任务的结果。'
  expect(() => router.requireDesignApproval(revised)).toThrow()
  const missing = ticket()
  delete missing.assignments.at(-1)!.resultReviews!.at(-1)!.acceptedReport
  expect(router.awaitingDesign(missing)).toBe(true)
  const changed = ticket()
  delete changed.assignments.at(-1)!.resultReviews!.at(-1)!.decision
  expect(router.awaitingDesign(changed)).toBe(true)
  const proof = router.decisionLedger.forWork('work').find(d => d.kind === 'review' && d.assignmentId === assignmentId)!
  expect(proof).toMatchObject({ outcome: 'accepted', evidenceRef: review.evidenceRef })
  const address = 'router:decision:' + key(key(router.instanceId, 'work'), proof.id)
  store.set(address, { ...proof, evidenceRef: 'different' })
  expect(() => router.requireDesignApproval(accepted)).toThrow()
  store.set(address, proof)
  expect(() => router.requireDesignApproval(accepted)).not.toThrow()
  router.decisionLedger.append('work', { id: 'duplicate', kind: 'review', outcome: 'accepted',
    ticketId: accepted.id, assignmentId, evidenceRef: review.evidenceRef, summary: proof.summary })
  expect(router.awaitingDesign(accepted)).toBe(true)
})

it.each([true, false])('rejects a plan-only acceptance reverted to waiting (original report present=%s)', async retained => {
  const { ticket, submit } = await plainPlanReview()
  await submit('accept')
  const current = ticket(), creator = current.assignments.at(-1)!, review = creator.resultReviews!.at(-1)!
  expect(creator.report?.state).toBe('ready')
  expect(review.acceptedReport?.summary).toBe(review.summary)
  expect(router.awaitingDesign(current)).toBe(false)
  creator.report = { state: 'waiting', summary: review.summary, at: review.acceptedReport!.at }
  if (!retained) delete review.acceptedReport
  expect(router.awaitingDesign(current)).toBe(true)
  expect(() => router.requireDesignApproval(current)).toThrow()
})

for (const action of ['continue', 'accept'] as const) {
  it('requires an ordered report, review and decision with a summary after ' + action, async () => {
    const { ticket, submit, assignmentId } = await plainPlanReview()
    await submit(action)
    const original = ticket()
    expect(() => router.requireDesignApproval(original)).not.toThrow()
    for (const change of ['missing report time', 'late report', 'invalid review time', 'early decision', 'invalid decision time',
      'empty summary', 'missing summary']) {
      const current = structuredClone(original)
      const creator = current.assignments.find(a => a.id === assignmentId)!, review = creator.resultReviews!.at(-1)!
      const report = action === 'accept' ? review.acceptedReport! : creator.report!
      const decision = review.decision!
      if (change === 'missing report time') Reflect.deleteProperty(report, 'at')
      if (change === 'late report') report.at = new Date(Date.parse(review.at) + 1).toISOString()
      if (change === 'invalid review time') review.at = 'invalid'
      if (change === 'early decision') decision.at = new Date(Date.parse(review.at) - 1).toISOString()
      if (change === 'invalid decision time') decision.at = '  '
      if (change === 'empty summary') decision.summary = '  '
      if (change === 'missing summary') Reflect.deleteProperty(decision, 'summary')
      expect(router.awaitingDesign(current), change).toBe(true)
      expect(() => router.requireDesignApproval(current), change).toThrow()
    }
  })
}
for (const action of ['accept', 'continue'] as const) {
  it('checks calendar dates and decision deadlines after plan ' + action, async () => {
    const { ticket, submit, assignmentId } = await plainPlanReview()
    await submit(action)
    const current = ticket(), creator = current.assignments.find(a => a.id === assignmentId)!
    const review = creator.resultReviews!.at(-1)!, decision = review.decision!
    const report = action === 'accept' ? review.acceptedReport! : creator.report!
    const result = current.assignments.at(-1)!
    creator.createdAt = '2024-02-28T00:00:00Z'
    report.at = '2024-02-29T23:00:00-02:00'
    expect(() => router.requireDesignApproval(current)).not.toThrow()
    for (const invalid of ['2026-02-30T00:00:00.000Z', '2025-02-29T00:00:00+02:00', '2024-04-31T23:00:00-02:00', '2025-01-01']) {
      report.at = invalid
      expect(router.awaitingDesign(current), invalid).toBe(true)
      expect(() => router.requireDesignApproval(current), invalid).toThrow()
    }
    report.at = '2024-02-29T23:00:00.000Z'
    const afterResult = Date.parse(action === 'accept' ? creator.report!.at : result.createdAt) + 1
    decision.at = new Date(afterResult).toISOString()
    if (current.ended) current.ended.at = decision.at
    expect(router.awaitingDesign(current)).toBe(true)
    expect(() => router.requireDesignApproval(current)).toThrow()
    if (action === 'continue') expect(() => router.delegatedWork(current, result, 'dev')).toThrow()
    else {
      const ended = ticket()
      ended.ended!.at = new Date(Date.parse(ended.assignments.at(-1)!.resultReviews!.at(-1)!.decision!.at) - 1).toISOString()
      expect(() => router.requireDesignApproval(ended)).toThrow()
    }
  })
}

it('requires the accepted plan to identify its original decided review request', async () => {
  const { ticket, submit, review, assignmentId } = await plainPlanReview()
  await submit('accept')
  const saved = router.lookup(review.id)!, address = 'router:request:' + key(router.instanceId, review.id)
  expect(saved).toMatchObject({ state: 'decided', assignmentId, decision: { kind: 'review', outcome: 'accepted' } })
  expect(router.awaitingDesign(ticket())).toBe(false)
  for (const id of [undefined, 'other', '  ']) {
    const changed = ticket(), last = changed.assignments.at(-1)!.resultReviews!.at(-1)!
    if (id === undefined) Reflect.deleteProperty(last, 'id')
    else last.id = id
    expect(router.awaitingDesign(changed)).toBe(true)
    expect(() => router.requireDesignApproval(changed)).toThrow()
  }
  store.delete(address)
  expect(router.awaitingDesign(ticket())).toBe(true)
  for (const change of [{ state: 'failed' }, { assignmentId: 'other' }, { ticketId: 'other' },
    { decision: { ...saved.decision, id: 'other' } }, { decision: { ...saved.decision, evidenceRef: 'other' } }]) {
    store.set(address, { ...saved, ...change })
    expect(() => router.requireDesignApproval(ticket())).toThrow()
  }
  store.set(address, saved)
  expect(router.awaitingDesign(ticket())).toBe(false)
})

async function planReviewRequest() {
  const { latest, next, engine, sessions } = await resumeMissingDepartment('先出方案，再改按钮', false)
  const summary = '已写好修改按钮的方案。'
  const review = engine.stageResultReview(latest.id, next.id, key('plan', next.id), summary, undefined, { state: 'waiting', summary })
  const card = JSON.stringify({ kind: 'result_review', ticket_id: latest.id, assignment_id: next.id, review_id: review.id })
  const begin = () => {
    engine.router.requests = router
    const envelope = sessions['routerEnvelope'](review.id, card)!
    store.set('router:envelope:' + review.id, envelope)
    const started = router.begin(envelope.work)
    if (started.state !== 'run') throw new Error('Expected a fresh plan review')
    return { request: started.request, work: envelope.work }
  }
  return { latest, next, engine, sessions, summary, review, card, begin }
}

async function acceptPlanAfterFailure(deliverySeq: number | undefined, scoped: boolean) {
  const { retryRelay } = await import('../src/core/router-recovery.ts')
  const { latest, next, engine, sessions, summary, review, card, begin } = await planReviewRequest()
  // A legacy review had no scoped request. New failures retain the exact first request identity.
  const first = scoped ? begin() : undefined
  const owner = engine.router
  if (deliverySeq === undefined) {
    const identity = first && { requestId: first.request.requestId, sessionId: first.request.sessionId,
      routerRequestSeq: first.request.routerRequestSeq }
    expect(owner.failed({ ...identity, turn: 2, code: 'INTERRUPTED', model: 'old', at: review.at },
      id => id === review.id)).toBe(1)
  } else expect(owner.lostReview(review.id, deliverySeq, Date.now(), 'old', first?.request)).toBe(true)
  if (first) router.failed(first.work, first.request, 'INTERRUPTED')
  const retry = owner.pending()[0]!.target
  expect(retry.kind).toBe('review')
  expect(retry.routerRequestSeq).toBe(first?.request.routerRequestSeq)
  expect(retry.deliverySeq).toBe(deliverySeq)
  expect(owner.eligible(retry, 'new')).toBe(true)
  const id = retryRelay(retry.id, retry.turn, retry.deliverySeq, retry.routerRequestSeq)
  const envelope = sessions['routerEnvelope'](id, card, retry)!
  const turn = router.begin(envelope.work)
  if (turn.state !== 'run') throw new Error('Expected a fresh review attempt')
  owner.sent(retry)
  router.commit(turn.request, () => {
    engine.resolveResultReview(latest.id, next.id, review.id, { kind: 'accept', summary })
    return { id: 'accept', kind: 'review', outcome: 'accepted', summary, evidenceRef: review.evidenceRef }
  })
  const accepted = store.tickets.get(latest.id)!
  const saved = router.lookup(id)!
  expect(saved).toMatchObject({ state: 'decided', ticketId: latest.id, assignmentId: next.id })
  expect(() => router.requireDesignApproval(accepted)).not.toThrow()
  const address = (requestId: string) => 'router:request:' + key(router.instanceId, requestId)
  return { accepted, saved, retry, review, id, address, retryRelay }
}

it.each([
  [undefined, false], [0, false], [undefined, true], [2, true],
] as const)('checks the accepted plan after retryRelay with delivery %s and scoped request %s', async (deliverySeq, scoped) => {
  const { accepted, saved, retry, review, id, address, retryRelay } = await acceptPlanAfterFailure(deliverySeq, scoped)
  const other = retryRelay(review.id + '-other', retry.turn, deliverySeq, retry.routerRequestSeq)
  store.delete(address(id))
  store.set(address(other), { ...saved, requestId: other })
  expect(() => router.requireDesignApproval(accepted)).toThrow()
  store.delete(address(other))
  store.set(address(id), saved)
  expect(router.awaitingDesign(accepted)).toBe(false)
  accepted.assignments.at(-1)!.resultReviews!.at(-1)!.id = review.id + ':2'
  expect(router.awaitingDesign(accepted)).toBe(true)
})

for (const action of ['accept', 'continue'] as const) {
  it.each([false, true])('restores a committed plan ' + action + ' exactly once after timeout=%s', async timeout => {
    const { latest, next, engine, sessions, summary, review, begin } = await planReviewRequest()
    const { request } = begin()
    const ledger = () => router.decisionLedger.forWork('work')
    const before = ledger().length
    engine.resolveResultReview(latest.id, next.id, review.id, action === 'accept' ? { kind: action, summary }
      : { kind: action, summary, instructions: '改按钮', targetInstanceId: 'dev' })
    const committed = store.tickets.get(latest.id)!
    if (timeout) {
      expect(router.invalidateIfActive(request, 'timeout')).toBe(true)
      expect(router.lookup(review.id)?.state).toBe('quarantined')
      expect(() => router.requireResultApproval(committed, committed.assignments.find(a => a.id === next.id)!)).toThrow()
      expect(() => router.commit(request, () => { throw new Error('Unexpected live commit') })).toThrow(/旧回复/)
    }
    expect(router.awaitingDesign(committed)).toBe(true)
    for (let i = 0; i < 2; ++i) {
      expect(() => sessions['resumeScopedRouter']('restore')).not.toThrow()
      const ticket = store.tickets.get(latest.id)!
      expect(ticket).toEqual(committed)
      expect(ticket.ended?.outcome).toBe(action === 'accept' ? 'completed' : undefined)
      expect(router.lookup(review.id)?.state).toBe('decided')
      expect(ledger()).toHaveLength(before + 1)
      expect(router.awaitingDesign(ticket)).toBe(false)
      if (action === 'continue') expect(router.delegatedWork(ticket, ticket.assignments.at(-1)!, 'dev')?.kind).toBe('execution')
    }
  })
}

it.each(['ticketId', 'assignmentId', 'workRef', 'instanceId', 'routerRequestSeq', 'summary'] as const)(
  'rejects a changed %s inside the persisted retry decision', async field => {
    const { accepted, saved, id, address } = await acceptPlanAfterFailure(0, true)
    const decision = saved.decision!
    store.set(address(id), { ...saved, decision: { ...decision, [field]: field === 'routerRequestSeq' ? saved.routerRequestSeq + 1 : 'other' } })
    expect(router.awaitingDesign(accepted)).toBe(true)
    expect(() => router.requireDesignApproval(accepted)).toThrow()
    store.set(address(id), saved)
    expect(router.awaitingDesign(accepted)).toBe(false)
  })

it.each(['missing', 'changed delivery', 'future request', 'future failure', 'same request', 'negative turn'] as const)(
  'rejects a plan retry without a matching earlier failure (%s)', async change => {
    const { accepted, saved, id, address, retry, retryRelay } = await acceptPlanAfterFailure(0, true)
    const review = accepted.assignments.at(-1)!.resultReviews!.at(-1)!
    expect(review.modelFailure).toMatchObject({ deliverySeq: 0, routerRequestSeq: retry.routerRequestSeq })
    const requestSeq = saved.routerRequestSeq + (change === 'same request' ? 0 : 1)
    if (change === 'missing') delete review.modelFailure
    else if (change === 'changed delivery') review.modelFailure!.deliverySeq = 1
    else if (change === 'negative turn') review.modelFailure!.turn = -1
    else {
      if (change !== 'future request') Object.assign(review.modelFailure!, { routerRequestSeq: requestSeq })
      const requestId = retryRelay(review.id, retry.turn, retry.deliverySeq, requestSeq)
      store.delete(address(id))
      store.set(address(requestId), { ...saved, requestId })
    }
    expect(router.awaitingDesign(accepted)).toBe(true)
    expect(() => router.requireDesignApproval(accepted)).toThrow()
  })

for (const mode of ['first', 'turn', 'delivery'] as const) {
  it.each(['session', 'epoch', 'invalid request'] as const)(
    'rejects an accepted ' + mode + ' review when lookup rejects its %s', async damage => {
      const initial = mode === 'first' ? await plainPlanReview() : undefined
      if (initial) await initial.submit('accept')
      const { accepted, id } = initial ? { accepted: initial.ticket(), id: initial.review.id }
        : await acceptPlanAfterFailure(mode === 'delivery' ? 0 : undefined, true)
      const saved = router.lookup(id)!
      const address = 'router:request:' + key(router.instanceId, id)
      const damaged = { ...saved }
      if (damage === 'session') damaged.sessionId = 'other'
      if (damage === 'epoch') damaged.epoch++
      if (damage === 'invalid request') damaged.nativeRequestId = ''
      store.set(address, damaged)
      expect(() => router.lookup(id)).toThrow()
      expect(router.awaitingDesign(accepted)).toBe(true)
      expect(() => router.requireDesignApproval(accepted)).toThrow()
      store.set(address, saved)
      expect(() => router.requireDesignApproval(accepted)).not.toThrow()
    })
}

for (const mode of ['turn', 'delivery'] as const) {
  it.each(['missing', 'sequence', 'state', 'session', 'epoch', 'assignment', 'unrelated review'] as const)(
    'requires the failed request behind an accepted ' + mode + ' retry (%s)', async damage => {
      const { accepted, review, saved, address } = await acceptPlanAfterFailure(mode === 'turn' ? undefined : 0, true)
      const prior = router.lookup(review.id)!
      expect(prior.state).toBe('failed')
      const damaged = { ...prior }
      if (damage === 'sequence') damaged.routerRequestSeq = saved.routerRequestSeq + 1
      if (damage === 'state') damaged.state = 'active'
      if (damage === 'session') damaged.sessionId = 'other'
      if (damage === 'epoch') damaged.epoch++
      if (damage === 'assignment') damaged.assignmentId = 'other'
      if (damage === 'unrelated review') damaged.requestId = 'other'
      store.delete(address(review.id))
      if (damage !== 'missing') store.set(address(damaged.requestId), damaged)
      expect(router.awaitingDesign(accepted)).toBe(true)
      expect(() => router.requireDesignApproval(accepted)).toThrow()
      store.delete(address(damaged.requestId))
      store.set(address(review.id), prior)
      expect(() => router.requireDesignApproval(accepted)).not.toThrow()
    })

  it.each([true, false])('checks the original report of a ' + mode + ' retry (scoped=%s)', async scoped => {
    const { accepted } = await acceptPlanAfterFailure(mode === 'turn' ? undefined : 0, scoped)
    const failure = accepted.assignments.at(-1)!.resultReviews!.at(-1)!.modelFailure!
    const report = failure.reportRef
    failure.reportRef = 'other'
    expect(() => router.requireDesignApproval(accepted)).toThrow()
    failure.reportRef = report
    expect(() => router.requireDesignApproval(accepted)).not.toThrow()
  })

  it.each([true, false])('rejects a ' + mode + ' retry moved to the original review ID (scoped=%s)', async scoped => {
    const { accepted, review, saved, id, address } = await acceptPlanAfterFailure(mode === 'turn' ? undefined : 0, scoped)
    const previous = router.lookup(review.id)
    expect(previous?.state).toBe(scoped ? 'failed' : undefined)
    store.delete(address(id))
    store.set(address(review.id), { ...saved, requestId: review.id })
    expect(() => router.requireDesignApproval(accepted)).toThrow()
    store.delete(address(review.id))
    if (previous) store.set(address(review.id), previous)
    store.set(address(id), saved)
    expect(router.awaitingDesign(accepted)).toBe(false)
  })
}

function checkCoordinatorHistory(ticket: Ticket) {
  for (const damage of ['missing report', 'different summary', 'blank decision', 'changed decision', 'early decision', 'overlap']) {
    const changed = structuredClone(ticket)
    const first = changed.assignments[0]!, review = first.resultReviews![0]!
    if (damage === 'missing report') delete first.report
    if (damage === 'different summary') first.report!.summary = 'other'
    if (damage === 'blank decision') review.decision!.summary = ''
    if (damage === 'changed decision') review.decision!.summary = 'other'
    if (damage === 'early decision') review.decision!.at = '2000-01-01T00:00:00Z'
    if (damage === 'overlap') first.endedAt = '2099-01-01T00:00:00Z'
    expect(() => router.requireDesignApproval(changed), damage).toThrow()
    expect(() => router.delegatedWork(changed, changed.assignments.at(-1)!, 'coordinator'), damage).toThrow()
  }
  expect(router.delegatedWork(ticket, ticket.assignments.at(-1)!, 'coordinator')?.kind).toBe('coordinate')
  for (const endedReason of ['retried', 'hostRestarted'] as const) {
    const retried = structuredClone(ticket)
    const attempt = retried.assignments.at(-1)!
    const successor: Assignment = { id: 'replacement', state: 'running', createdAt: at,
      executionTarget: 'coordinator', continuation: attempt.continuation, acceptanceSpec: spec }
    Object.assign(attempt, { state: 'ended', endedReason, endedAt: at })
    retried.assignments.push(successor)
    const stage = () => router.delegatedWork(retried, successor, 'coordinator')
    expect(stage()?.kind).toBe('coordinate')
    attempt.report!.at = '2099-01-01T00:00:00Z'
    expect(stage).toThrow()
  }
}

for (const action of ['accept', 'continue'] as const) {
  it.each(['overlap', 'missing end', 'late report', 'late review', 'creator end', 'decision summary'] as const)(
    'checks the full plan retry history on ' + action + ' (%s)', async damage => {
      const { ticket, submit, assignmentId } = await plainPlanReview('waiting', true)
      await submit(action)
      const current = ticket()
      const index = current.assignments.findIndex(item => item.id === assignmentId)
      const prior = current.assignments[index - 1]!, creator = current.assignments[index]!
      const review = creator.resultReviews!.at(-1)!
      expect(prior.endedReason).toBe('retried')
      expect(router.lookup(review.id)?.decision?.summary).toBe(review.decision!.summary)
      expect(() => router.requireDesignApproval(current)).not.toThrow()
      const later = new Date(Date.parse(creator.createdAt) + 1).toISOString()
      if (damage === 'overlap') prior.endedAt = later
      if (damage === 'missing end') delete prior.endedAt
      if (damage === 'late report') prior.report!.at = later
      if (damage === 'late review') prior.resultReviews!.at(-1)!.at = later
      if (damage === 'creator end') creator.endedAt = '2000-01-01T00:00:00Z'
      if (damage === 'decision summary') review.decision!.summary = 'other'
      expect(router.awaitingDesign(current)).toBe(true)
      expect(() => router.requireDesignApproval(current)).toThrow()
      expect(() => router.requireDesignApproval(ticket())).not.toThrow()
    })
}

it('rejects a plan assignment ending after its ticket', async () => {
  const { ticket, submit } = await plainPlanReview()
  await submit('accept')
  const current = ticket()
  current.assignments.at(-1)!.endedAt = new Date(Date.parse(current.ended!.at) + 1).toISOString()
  expect(() => router.requireDesignApproval(current)).toThrow()
})

for (const mode of ['turn', 'delivery'] as const) {
  it.each(['future relay', 'same sequence', 'early failure', 'late failure'] as const)(
    'checks the ' + mode + ' retry order (%s)', async damage => {
      const { accepted, review, saved, address, retryRelay } = await acceptPlanAfterFailure(mode === 'turn' ? undefined : 0, true)
      const prior = router.lookup(review.id)!
      const result = accepted.assignments.at(-1)!.resultReviews!.at(-1)!
      if (damage === 'early failure') result.modelFailure!.at = new Date(Date.parse(result.at) - 1).toISOString()
      else if (damage === 'late failure') result.modelFailure!.at = new Date(Date.parse(result.decision!.at) + 1).toISOString()
      else {
        const seq = damage === 'future relay' ? saved.routerRequestSeq + 1 : prior.routerRequestSeq
        const requestId = retryRelay(review.id, 1, undefined, seq)
        store.delete(address(review.id))
        store.set(address(requestId), { ...prior, requestId })
      }
      expect(router.awaitingDesign(accepted)).toBe(true)
      expect(() => router.requireDesignApproval(accepted)).toThrow()
    })
}

it.each(['sessionId', 'requestId'] as const)('checks the exact failed turn %s on retry', async field => {
  const { accepted, review } = await acceptPlanAfterFailure(undefined, true)
  const prior = router.lookup(review.id)!
  const failure = accepted.assignments.at(-1)!.resultReviews!.at(-1)!.modelFailure!
  expect(failure).toMatchObject({ sessionId: prior.sessionId, requestId: prior.requestId })
  Object.assign(failure, { [field]: 'other' })
  expect(() => router.requireDesignApproval(accepted)).toThrow()
  Object.assign(failure, { [field]: prior[field] })
  expect(() => router.requireDesignApproval(accepted)).not.toThrow()
})
