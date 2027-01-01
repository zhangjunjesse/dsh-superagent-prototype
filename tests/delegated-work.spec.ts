import { it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { recordWorkerDecisions } from '../src/app/worker-decisions.ts'
import { GithubDraftWorker } from '../src/process-runtime/github-draft-worker.ts'
import type { Runtime } from '../src/app/runtime.ts'
import { Store } from '../src/app/store.ts'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { ScopedRouter, type RouterDecision } from '../src/app/scoped-router.ts'
import type { NativeSessionCallbacks } from '../src/app/runtime-ports.ts'
import { MatterRequirementsSchema } from '../src/jarvis-gateway/contracts.ts'
import { modelVerificationTool, type VerifyModel } from '../src/process-runtime/model-verification.ts'
import { AcceptanceSpecSchema } from '../src/core/acceptance-spec.ts'
import { bindCompletionPolicy, completionPolicy, completionContext, stageContext, type CompletionPolicy } from '../src/core/completion-policy.ts'
import { evaluateStage } from '../src/core/stage.ts'
import { bindDocumentAssignment, delegatedDocumentHandoff, delegatedWorkOf, recordDocumentEvidence, DelegatedWorkSchema,
  DesignApprovalSchema, documentCoordinates, type DelegatedWork } from '../src/core/delegated-work.ts'
import { key } from '../src/core/ids.ts'
import { DelegationRequestSchema } from '../src/process-runtime/delegation-contract.ts'
import { sameDelegationParent } from '../src/process-runtime/delegation-ingress.ts'
import type { Ticket } from '../src/core/model.ts'

const at = '2026-12-27T10:00:00.000Z'
function sample(mode: CompletionPolicy['mode'] = 'all_deliverables') {
  const acceptanceSpec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'id', description: 'x' }], mandatoryIds: ['id'],
    forbiddenChanges: [], targetMilestone: 'deployed_prod' })
  const completionPolicy: CompletionPolicy = { mode, reportRequired: true, requiredPulls: [], deliverables: [] }
  const ticket: Ticket = { id: 'child', title: 'planning', decisionId: 'accepted', completionPolicy, acceptanceSpec,
    createdAt: at, updatedAt: at, channels: [], inputs: [], undelivered: [], origin: { triggerId: 'request', triggerIds: ['request'] },
    assignments: [{ id: 'run', state: 'running', createdAt: at, completionPolicy, acceptanceSpec,
      report: { state: 'waiting', summary: 'planning', at }, resultReviews: [{ id: 'r', at, summary: 'planning', contextRef: 'c',
        evidenceRef: key('local-result', 'run', 'ready', 'planning', ''), verificationRevision: 1 }] }],
    mandate: { actor: { source: 'delegation', id: 'manager' }, strength: 'explicit', scope: 'release', policyVersion: 'v1',
      basis: { via: 'delegation', source: 'delegation', delegation: { delegationId: 'job', parentInstanceId: 'manager',
        parentAssignmentId: 'batch', parentTicketId: 'parent', parentDecisionId: 'request', tools: ['read'] } } } }
  return ticket
}

it('rejects an empty stage_handoff even when the observer and the publisher both return empty lists', () => {
  const t = sample('stage_handoff'), context = completionContext(t)
  t.completionEvidence = { context, facts: { handoffs: [], deliverables: [] } }
  t.assignments[0]!.resultReviews![0]!.verification = { context, revision: 1, queryDigest: 'q', observation: { candidates: [] }, verifiedGateReceipts: [] }
  expect(evaluateStage(t)?.status).not.toBe('approved')
})

const plan = { kind: 'planning', designOwnerInstanceId: 'manager' } as const
const design = { kind: 'design_review', designOwnerInstanceId: 'manager', planEvidenceId: 'plan-2', authors: ['author'] } as const
const vote = { id: 'decision', instanceId: 'qa', ticketId: 'child', assignmentId: 'run', title: 'design_review',
  evidence: design.planEvidenceId, chosen: 'approved' }
const files = [{ path: 'docs/plan.md', version: { sha256: 'a'.repeat(64), size: 34 } }]
function documentTicket(work: DelegatedWork = plan, textOnly = false) {
  const ticket = sample(), a = ticket.assignments[0]!, requestHash = 'b'.repeat(64)
  if (textOnly) { delete ticket.acceptanceSpec; delete a.acceptanceSpec }
  if (ticket.mandate.basis.via !== 'delegation') throw new Error('fixture')
  Object.assign(ticket.mandate.basis.delegation, { targetInstanceId: 'qa', requestHash, delegatedWork: work })
  bindDocumentAssignment(ticket, a, 'qa', work, requestHash)
  a.resultReviews![0]!.stageContext = stageContext(ticket)
  recordDocumentEvidence(ticket, a, !textOnly && work.kind === 'planning' ? files : [], work.kind === 'design_review' ? [vote] : [])
  return ticket
}

it('binds a text-only plan or review to its original assignment without granting file or release rights', () => {
  for (const work of [plan, { ...design, authors: [...design.authors] }]) {
    const ticket = documentTicket(work, true), assignment = ticket.assignments[0]!
    expect(delegatedDocumentHandoff(ticket, assignment)).toEqual(work)
    expect(completionPolicy.checkRequirements(ticket)?.outcome).toBe('completed')
    for (const action of ['merge', 'deploy'] as const) expect(evaluateStage(ticket, action)?.status).toBe('failed')
    assignment.documentEvidence!.artifacts = files
    expect(delegatedDocumentHandoff(ticket, assignment)).toBeUndefined()
    assignment.documentEvidence!.artifacts = []
    ticket.acceptanceSpec = assignment.acceptanceSpec = sample().acceptanceSpec
    expect(delegatedDocumentHandoff(ticket, assignment, 'binding')).toBeUndefined()
  }
  const stripped = documentTicket(), assignment = stripped.assignments[0]!
  delete stripped.acceptanceSpec
  delete assignment.acceptanceSpec
  assignment.documentEvidence!.artifacts = []
  expect(delegatedDocumentHandoff(stripped, assignment, 'binding')).toBeUndefined()
})

it('keeps the global milestone and requires registered documents, including when the recipient also reviews PRs', () => {
  for (const targetMilestone of ['pr_ready', 'merged', 'deployed_prod']) {
    const t = documentTicket(), a = t.assignments[0]!
    const { acceptanceSpecDigest: _, ...spec } = t.acceptanceSpec!
    t.acceptanceSpec = a.acceptanceSpec = AcceptanceSpecSchema.parse({ ...spec, targetMilestone })
    a.documentBinding!.acceptanceSpecDigest = t.acceptanceSpec.acceptanceSpecDigest
    t.mandate.basis.scope = { pullRole: 'reviewer' }
    delete t.completionPolicy
    delete a.completionPolicy
    bindCompletionPolicy(t, true)
    a.resultReviews![0]!.stageContext = stageContext(t)
    expect(t.completionPolicy).toMatchObject({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] })
    expect(t.acceptanceSpec.targetMilestone).toBe(targetMilestone)
    expect(completionPolicy.checkRequirements(t)?.outcome).toBe('completed')
    expect(evaluateStage(t)?.status).toBe('approved')
    for (const action of ['merge', 'deploy'] as const) expect(evaluateStage(t, action)?.status).not.toBe('approved')
    recordDocumentEvidence(t, a, [], [])
    expect(completionPolicy.checkRequirements(t)).toBeUndefined()
  }
})

it('does not treat text, a scope hint, a legacy report or a copied assignment as document authority', () => {
  const t = sample(), a = t.assignments[0]!
  t.mandate.basis.scope = { stage: 'planning', delegatedWork: plan }
  expect(delegatedWorkOf(t)).toBeUndefined()
  expect(delegatedDocumentHandoff(t, a)).toBeUndefined()
  expect(completionPolicy.checkRequirements(t)).toBeUndefined()
  expect(evaluateStage(t)?.status).not.toBe('approved')
  const other = documentTicket()
  a.documentBinding = other.assignments[0]!.documentBinding
  a.documentEvidence = other.assignments[0]!.documentEvidence
  expect(delegatedDocumentHandoff(t, a)).toBeUndefined()
})

it('enforces identity and absence of repository, candidate, verification, release and delivery obligations', () => {
  const changes: ((t: Ticket) => void)[] = [
    t => { t.mandate.strength = 'inferred' }, t => { t.mandate.actor.id = 'other' },
    t => { t.id = 'other' }, t => { t.assignments[0]!.id = 'replacement' },
    t => { t.assignments[0]!.documentBinding!.instanceId = 'other' },
    t => { t.assignments[0]!.documentBinding!.requestHash = 'c'.repeat(64) },
    t => { t.assignments[0]!.documentBinding!.authority.parentAssignmentId = 'other' },
    t => { delete t.acceptanceSpec }, t => { delete t.assignments[0]!.acceptanceSpec },
    t => { t.acceptanceSpec = { ...t.acceptanceSpec!, targetMilestone: 'pr_ready' } },
    t => { t.completionPolicy!.requiredPulls.push({ repoId: 'org/app', prNumber: 9 }) },
    t => { t.completionPolicy!.deliverables.push({ kind: 'deployment', id: 'prod' }) },
    t => { t.mandate.basis.scope = { taskContext: { materialRequirements: [
      { codeCoordinates: [{ baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }] }] } } },
    t => { t.joinBarrier = [] }, t => { t.sourcePullThread = 'github-pr:org/app#9' },
    t => { t.assignments[0]!.documentEvidence!.artifacts[0] = { ...files[0]!, path: 'verification/quality.json' } },
    t => { t.assignments[0]!.documentEvidence!.artifacts[0] = { ...files[0]!, path: 'repos/org-app/README.md' } },
    t => { t.assignments[0]!.resultReviews![0]!.summary = 'new' },
    t => { t.assignments[0]!.verificationCandidates = [{ repoId: 'app', prNumber: 5, baseRef: 'main', baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: t.acceptanceSpec!.acceptanceSpecDigest }] },
  ]
  for (const change of changes) {
    const t = documentTicket()
    change(t)
    expect(delegatedDocumentHandoff(t, t.assignments[0]), String(change)).toBeUndefined()
    expect(evaluateStage(t)?.status).not.toBe('approved')
    expect(completionPolicy.checkRequirements(t)).toBeUndefined()
  }
})

it('requires one authenticated decision on the exact plan and returns rejection to the owner for revision', () => {
  const t = documentTicket({ ...design, authors: [...design.authors] }), a = t.assignments[0]!
  for (const chosen of ['approved', 'rejected']) {
    recordDocumentEvidence(t, a, [], [{ ...vote, chosen }])
    expect(evaluateStage(t)?.status).toBe('approved')
  }
  for (const votes of [[], [vote, vote], [{ ...vote, chosen: 'maybe' }], [{ ...vote, instanceId: 'author' }],
    [{ ...vote, evidence: 'old plan' }], [{ ...vote, assignmentId: 'prior' }]]) {
    recordDocumentEvidence(t, a, [], votes)
    expect(evaluateStage(t)?.status).not.toBe('approved')
  }
})

it('binds the incoming stage, reviewer independence and complete proof to the immutable contract', () => {
  const spec = sample().acceptanceSpec!
  const base = { targetInstanceId: 'qa', delegationId: 'job', parentTicketId: 'parent', parentAssignmentId: 'run',
    parentDecisionId: 'd', operation: 'submit', commandId: 'send', text: 'planning', tools: ['read'], path: ['manager'], acceptanceSpec: spec }
  const parse = (delegatedWork?: unknown) => DelegationRequestSchema.parse({ ...base, delegatedWork })
  const execution = { kind: 'execution', designOwnerInstanceId: 'manager', requiresDesignReview: true }
  const proof = { ownerInstanceId: 'manager', ownerTicketId: 'parent', planEvidenceId: 'plan-2',
    reviewerInstanceId: 'qa', reviewAssignmentId: 'r', reviewDecisionId: 'v', acceptanceSpecDigest: spec.acceptanceSpecDigest }
  expect(DesignApprovalSchema.safeParse({ ...proof, approved: true }).success).toBe(false)
  expect(DelegatedWorkSchema.safeParse({ ...execution, requiresDesignReview: false, designApproval: proof }).success).toBe(false)
  expect(() => parse(execution)).toThrow()
  expect(() => parse({ ...execution, requiresDesignReview: false })).toThrow()
  expect(() => parse({ ...design, authors: ['qa'] })).toThrow()
  expect(() => parse({ ...plan, designOwnerInstanceId: 'other' })).toThrow()
  for (const field of ['ownerInstanceId', 'ownerTicketId', 'acceptanceSpecDigest']) {
    expect(() => parse({ ...execution, designApproval: { ...proof, [field]: 'd'.repeat(64) } })).toThrow()
  }
  expect(sameDelegationParent(parse(plan), parse())).toBe(false)
  expect(sameDelegationParent(parse(design), parse({ ...execution, designApproval: proof }))).toBe(false)
  expect(sameDelegationParent(parse(plan), parse(plan))).toBe(true)
  const baseline = { baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40) }
  expect(documentCoordinates([baseline])).toBe(true)
  expect(documentCoordinates([{ ...baseline, prNumber: 1 }])).toBe(false)
  expect(documentCoordinates([{ ...baseline, headSha: 'b'.repeat(40) }])).toBe(false)
})

function workerSession(store: Store, router: ScopedRouter, ticket: Ticket) {
  const verify = vi.fn<VerifyModel>(async () => ({ status: 'blocked', code: 'called', message: 'called' }))
  const step = { id: 'award', sopRevision: 'rev-4', instanceId: 'child', channel: 'browser',
    role: 'development', entry: '/assistant', action: 'award', expected: 'confirm' }
  const requirementsRevision = '1'.repeat(64)
  const requirements = MatterRequirementsSchema.parse({ scope: 'assistant', matterId: 'm-1', targetMilestone: '提交待审 PR',
    requirementsRevision, acceptanceCriteria: 'award', requiredChecks: [step.id],
    plan: { requirementsRevision, version: 'a'.repeat(40), checks: [step], modelChecks: [step.id] } })
  const tool = modelVerificationTool({ ticketId: ticket.id, instanceId: 'child', assignmentId: ticket.assignments.at(-1)!.id,
    decisionId: ticket.decisionId }, [requirements], verify)
  const inspectGithubDraft = vi.fn(async () => { throw new Error('inspection requested') })
  const drafts = new GithubDraftWorker('child', () => ({ store } as Runtime), () => true, { inspectGithubDraft },
    () => { throw new Error('unexpected checkout') })
  const check = vi.fn()
  let api!: NativeSessionCallbacks
  new Sessions({ store, scoped: { store, router }, closing: () => false, lifetime: new AbortController().signal,
    effects: { handle() {} }, native: { install(callbacks: NativeSessionCallbacks) { api = callbacks } },
    checkWorkerOperation: check, tools: () => [tool, ...drafts.tools(ticket)], workerTools: () => ['read', 'write', 'bash', 'run_model_verification'],
  } as unknown as SessionsHost).install()
  const session = 'worker-' + ticket.id
  return { api, session, check, verify, inspectGithubDraft }
}

it.each(['deployed_prod', 'pr_ready'])('keeps an untyped %s worker awaiting design approval read-only with old tools', async targetMilestone => {
  const directory = mkdtempSync(join(tmpdir(), 'legacy-design-'))
  const store = new Store(join(directory, 'core.sqlite'))
  try {
    const ticket = sample(), router = new ScopedRouter(store, 'child')
    if (targetMilestone === 'pr_ready') {
      ticket.acceptanceSpec = ticket.assignments[0]!.acceptanceSpec = AcceptanceSpecSchema.parse({
        ...ticket.acceptanceSpec, acceptanceSpecDigest: undefined, targetMilestone,
      })
      router.begin({ workRef: 'job', requestId: 'task', task: { text: '数据库迁移' }, text: '数据库迁移' })
    }
    store.tickets.save(ticket)
    expect(delegatedWorkOf(ticket)).toBeUndefined()
    expect(router.awaitingDesign(ticket)).toBe(true)
    const { api, session, check, verify } = workerSession(store, router, ticket)
    expect(api.operationPolicy(session).allowedTools).toEqual(['read'])
    await expect(api.tool(session, 'run_model_verification', { acceptance_id: 'award' }, new AbortController().signal, 'run'))
      .rejects.toThrow(/方案/)
    for (const name of ['research_propose_candidate', 'orchestrator_inspect_github_draft', 'orchestrator_verify_prior_github_draft',
      'orchestrator_prepare_github_draft', 'orchestrator_commit_github_draft', 'orchestrator_deliver_github_draft', 'write', 'bash'])
      expect(() => api.authorize(session, 'tool', name, undefined, 'run')).toThrow(/方案/)
    expect(check).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()
    await api.authorize(session, 'tool', 'read', undefined, 'run')
    expect(check).toHaveBeenCalledOnce()
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('withdraws model, draft and write permissions from an active local coordinator when its approval disappears', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'revoked-design-'))
  const store = new Store(join(directory, 'core.sqlite'))
  try {
    const ticket = sample(), router = new ScopedRouter(store, 'child')
    if (ticket.mandate.basis.via !== 'delegation') throw new Error('Expected a delegated coordinator')
    ticket.mandate.basis.delegation.delegatedWork = { kind: 'coordinate', designOwnerInstanceId: 'child', requiresDesignReview: true }
    const commit = (decision: RouterDecision) => {
      const turn = router.begin({ workRef: 'job', requestId: decision.id, task: { production: true }, text: ticket.title,
        ticketId: ticket.id, assignmentId: decision.assignmentId })
      if (turn.state !== 'run') throw new Error('Expected a new dispatch or review')
      router.commit(turn.request, () => { store.tickets.save(ticket); return decision })
    }
    const advance = (id: string) => {
      const previous = ticket.assignments.at(-1)!, review = previous.resultReviews!.at(-1)!
      const instructions = '继续处理'
      previous.state = 'ended'
      previous.endedReason = 'continuedAfterReview'
      review.decision = { kind: 'continue', assignmentId: id, at, summary: instructions, instructions, targetInstanceId: 'local' }
      ticket.assignments.push({ id, createdAt: at, state: 'running', acceptanceSpec: ticket.acceptanceSpec,
        executionTarget: 'local', continuation: { reviewId: review.id, instructions } })
      commit({ id: 'continue-' + id, kind: 'review', outcome: 'continue', summary: instructions,
        assignmentId: previous.id, evidenceRef: review.evidenceRef, ticketId: ticket.id })
      return ticket.assignments.at(-1)!
    }
    const author = ticket.assignments[0]!, planReview = author.resultReviews![0]!
    author.executionTarget = 'author'
    commit({ id: ticket.decisionId, kind: 'dispatch', outcome: 'accepted', stage: 'planning', summary: ticket.title,
      ticketId: ticket.id, assignmentId: author.id })
    const link = { delegationId: 'plan', parentTicketId: ticket.id, parentAssignmentId: author.id }
    store.set('process-delegation:out:' + key(ticket.id, author.id), { accepted: true, commands: {}, reviewId: planReview.id,
      request: { ...link, parentDecisionId: ticket.decisionId, targetInstanceId: 'author', operation: 'submit',
        commandId: 'submit', tools: ['read'], path: ['child'], acceptanceSpec: ticket.acceptanceSpec },
      snapshot: { ...link, childInstanceId: 'author', ticketId: 'plan-ticket', assignmentId: 'plan-run',
        summary: planReview.summary, status: 'completed', receipts: { submit: 'applied' } } })
    const reviewer = advance('review')
    const summary = '已核对方案'
    reviewer.report = { state: 'waiting', at, summary }
    reviewer.resultReviews = [{ id: 'vote', at, summary, contextRef: 'vote-context',
      evidenceRef: key('local-result', reviewer.id, 'ready', summary, '') }]
    recordWorkerDecisions(store, ticket, { instanceId: 'child', organizationName: '管理部' }, [
      { title: 'design_review', situation: summary, chosen: 'approved', evidence: planReview.evidenceRef, rationale: '满足要求' },
    ])
    const active = advance('execute')
    const { api, session, verify, inspectGithubDraft, check } = workerSession(store, router, ticket)
    const invoke = (name: string, args: unknown) => api.tool(session, name, args, new AbortController().signal, active.id)
    const model = () => invoke('run_model_verification', { acceptance_id: 'award' })
    const draft = () => invoke('orchestrator_inspect_github_draft', { repository: 'shop/order', head: 'topic', base: 'main' })
    const expectApproved = async () => {
      expect(router.awaitingDesign(ticket)).toBe(false)
      expect(() => router.requireDesignApproval(ticket)).not.toThrow()
      await model()
      await expect(draft()).rejects.toThrow('inspection requested')
      await api.authorize(session, 'tool', 'write', undefined, active.id)
      expect(verify).toHaveBeenCalledOnce()
      expect(inspectGithubDraft).toHaveBeenCalledOnce()
    }
    const expectReadOnly = async () => {
      check.mockClear()
      verify.mockClear()
      inspectGithubDraft.mockClear()
      expect(() => router.requireDesignApproval(ticket)).toThrow()
      expect(router.awaitingDesign(ticket)).toBe(true)
      expect(api.operationPolicy(session).allowedTools).toEqual(['read'])
      await expect(model()).rejects.toThrow(/方案/)
      await expect(draft()).rejects.toThrow(/方案/)
      for (const tool of ['bash', 'write', 'research_propose_candidate', 'orchestrator_deliver_github_draft'])
        expect(() => api.authorize(session, 'tool', tool, undefined, active.id)).toThrow(/方案/)
      expect(verify).not.toHaveBeenCalled()
      expect(inspectGithubDraft).not.toHaveBeenCalled()
      expect(check).not.toHaveBeenCalled()
      await api.authorize(session, 'tool', 'read', undefined, active.id)
      expect(check).toHaveBeenCalledOnce()
    }

    const scope = 'router:scope:' + key('child', 'job')
    const original = store.get<{ independent: boolean }>(scope)!
    const partial = { ...original, independent: undefined }
    await expectApproved()
    store.set(scope, partial)
    await expectReadOnly()
    store.set(scope, original)
    await expectApproved()
    const owner = 'router:plan-owner:' + key('child', ticket.id)
    store.set(owner, 'unrelated')
    await expectReadOnly()
    store.set(owner, 'job')
    await expectApproved()
    // An authentic approval cannot resolve two competing initial dispatches.
    const { BusinessVerification } = await import('../src/process-runtime/business-verification.ts')
    const { fingerprint } = await import('../src/jarvis-gateway/contracts.ts')
    const observeStage = vi.fn(async (query: unknown) => ({
      queryDigest: fingerprint(query), sources: [], observation: { candidates: [] },
    }))
    const release = new BusinessVerification(store, Object.assign(async () => undefined, { observeStage }), () => [])
    release.requireDesignApproval = router.requireDesignApproval.bind(router)
    active.report = { state: 'waiting', at, summary }
    active.resultReviews = [{ id: 'merge', at, summary, contextRef: 'merge', evidenceRef: 'logs' }]
    active.resultReviews[0]!.stageContext = stageContext(ticket)
    store.tickets.save(ticket)
    const remote = vi.fn(async (): Promise<never> => { throw new Error('Branch read requested') })
    const merge = () => release.beforeRelease(ticket.id, active.id, 'merge', 'merge', { repoId: 'shop', prNumber: 7 }, remote)
    await expect(merge()).rejects.toThrow('Branch read requested')
    expect(remote).toHaveBeenCalledOnce()
    remote.mockClear()
    observeStage.mockClear()
    const expectConflict = async () => {
      await expect(merge()).rejects.toThrow(/原始派工和方案记录/)
      expect(observeStage).not.toHaveBeenCalled()
      expect(remote).not.toHaveBeenCalled()
      await expectReadOnly()
    }
    router.decisionLedger.append('other', { id: ticket.decisionId, kind: 'dispatch', outcome: 'accepted', stage: 'planning',
      summary: ticket.title, ticketId: ticket.id, assignmentId: author.id, targets: ['author'] })
    await expectConflict()
    store.delete(owner)
    await expectConflict()
    const dispatch = 'router:decision:' + key(key('child', 'job'), ticket.decisionId)
    const saved = router.decisionLedger.dispatch('job', ticket.decisionId)!
    store.delete(dispatch)
    await expectConflict()
    store.set(dispatch, saved)
    store.delete('router:decision:' + key(key('child', 'other'), ticket.decisionId))
    // Without an index, a malformed dispatch at the original key must still block the approved plan.
    for (const changed of [{ ticketId: 'foreign' }, { instanceId: 'foreign' }, { id: 'foreign' }, { outcome: 'rejected' },
      { workRef: ' ' }, { workRef: 'other' }, { id: 'foreign', ticketId: 'foreign', instanceId: 'foreign' }]) {
      store.set(dispatch, { ...saved, ...changed })
      await expectConflict()
    }
    store.set(dispatch, saved)
    store.set(owner, 'job')
    await expectApproved()
    store.delete('worker-decisions:' + ticket.id)
    await expectReadOnly()
    store.set(scope, partial)
    await expectReadOnly()
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps a merged worker read-only after losing the independent flag on its original request scope', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'merged-design-'))
  const store = new Store(join(directory, 'core.sqlite'))
  try {
    const ticket = sample(), router = new ScopedRouter(store, 'child'), assignment = ticket.assignments[0]!
    ticket.mandate.basis = { via: 'listed' }
    ticket.mandate.actor = { source: 'jarvis', id: 'owner' }
    assignment.executionTarget = 'local'
    ticket.acceptanceSpec = assignment.acceptanceSpec = AcceptanceSpecSchema.parse({
      ...ticket.acceptanceSpec, acceptanceSpecDigest: undefined, targetMilestone: 'merged',
    })
    const text = '先独立评审方案，再合并 main'
    const turn = router.begin({ workRef: 'work', requestId: 'plan', task: { text }, text })
    if (turn.state !== 'run') throw new Error('Expected a new dispatch')
    store.tickets.save(ticket)
    router.commit(turn.request, () => ({ id: ticket.decisionId, ticketId: ticket.id, assignmentId: assignment.id,
      kind: 'dispatch', outcome: 'accepted', summary: text, stage: 'planning' }))
    const { api, session, verify, inspectGithubDraft, check } = workerSession(store, router, ticket)
    const name = 'router:scope:' + key('child', 'work')
    const original = store.get<{ independent: boolean }>(name)!
    expect(original.independent).toBe(true)
    store.set(name, { ...original, independent: undefined })
    expect(api.operationPolicy(session).allowedTools).toEqual(['read'])
    expect(() => api.authorize(session, 'tool', 'write', undefined, assignment.id)).toThrow(/方案/)
    const invoke = (tool: string, args: unknown) => api.tool(session, tool, args, new AbortController().signal, assignment.id)
    await expect(invoke('run_model_verification', { acceptance_id: 'award' })).rejects.toThrow(/方案/)
    await expect(invoke('orchestrator_inspect_github_draft', { repository: 'shop/order', head: 'topic', base: 'main' }))
      .rejects.toThrow(/方案/)
    expect(verify).not.toHaveBeenCalled()
    expect(inspectGithubDraft).not.toHaveBeenCalled()
    expect(check).not.toHaveBeenCalled()
    await api.authorize(session, 'tool', 'read', undefined, assignment.id)
    expect(check).toHaveBeenCalledOnce()
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
