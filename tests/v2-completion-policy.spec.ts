import { describe, expect, it, vi } from 'vitest'
import { Engine, latestAssignment, MemoryRepositories, type EngineOptions, type Ticket } from '../src/core/index.ts'
import { AcceptanceSpecSchema } from '../src/core/acceptance-spec.ts'
import { pullRole } from '../src/core/pull-registry.ts'
import { evaluateStage, requireStageAcceptance, type CandidateObservation } from '../src/core/stage.ts'
import type { DispatchConstraint, Trigger } from '../src/core/model.ts'
import { bindCompletionPolicy, completionContext, completionPolicy, CompletionPolicySchema, recordCompletionEvidence, verifyHandoffPullHead,
  type CompletionFacts, type CompletionPolicy } from '../src/core/completion-policy.ts'

const one = { source: 'github', id: '7' }, two = { source: 'github-pr', id: 'org/client#7' }
const primary = { repoId: 'github', prNumber: 7 }, secondary = { repoId: 'org/client', prNumber: 7 }
const at = '2026-12-27T10:00:00.000Z', later = '2026-12-27T10:00:01.000Z'
const ready = { state: 'ready' as const, summary: '准备好了' }
const sha = 'a'.repeat(40)
const saved = { ...primary, snapshotSha: sha, remoteHeadSha: sha, published: true as const,
  state: 'open' as const, snapshotRef: 'snapshot/1', artifactRefs: ['patch/1'] }
const handoff: CompletionPolicy = { mode: 'stage_handoff', requiredPulls: [primary], deliverables: [] }
const multi: CompletionPolicy = { mode: 'all_deliverables', requiredPulls: [primary, secondary], deliverables: [] }
const obligations: CompletionPolicy['deliverables'] = [{ id: 'smoke', kind: 'post_merge' }, { id: 'release', kind: 'deployment' }]
const results = obligations.map(item => ({ ...item, verdict: 'passed' as const, evidenceRef: 'trace/' + item.id }))

function fixture(policy: CompletionPolicy, verified = true) {
  const repo = new MemoryRepositories()
  const ticket: Ticket = { id: 'child', title: '交付改动', decisionId: 'accepted', completionPolicy: policy,
    createdAt: at, updatedAt: at, channels: [], inputs: [], undelivered: [], origin: { triggerId: 'request', triggerIds: ['request'] },
    assignments: [{ id: 'run', state: 'running', createdAt: at }],
    mandate: { actor: { source: 'delegation', id: 'manager' }, strength: 'explicit', scope: 'release', policyVersion: 'v1',
      basis: { via: 'delegation', source: 'delegation', delegation: { delegationId: 'job', parentInstanceId: 'manager',
        parentAssignmentId: 'batch', parentTicketId: 'parent', parentDecisionId: 'request', tools: ['read'] } } } }
  repo.tickets.save(ticket)
  const executor = { start: vi.fn(), stop: vi.fn(), deliver: vi.fn(), assertWorkspacePublished: vi.fn() }
  const options: EngineOptions = { repo, executor, now: () => at,
    assessor: { request: vi.fn() }, outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
    delegation: { authorize: () => undefined, revalidate: () => verified },
    policy: () => ({ gate: () => ({ admissible: false, reason: 'untrusted' }), version: 'v1', paused: false,
      revalidate: () => true, evalTimeoutMs: 1000, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: true, observed: false }) } }
  const engine = new Engine(options)
  const read = () => repo.tickets.get(ticket.id)!
  const record = (facts: CompletionFacts) => {
    const current = read()
    recordCompletionEvidence(current, completionContext(current), facts)
    repo.tickets.save(current)
  }
  return { repo, engine, executor, read, record, options }
}

describe('A-06b · delegated handoff', () => {
  it('requires a real published snapshot, a valid remote SHA and distinct saved artifacts even on direct checks', () => {
    expect(verifyHandoffPullHead(primary, { handoffs: [saved] })).toBe(true)
    for (const change of [{ snapshotSha: '', remoteHeadSha: '' }, { snapshotRef: ' ' },
      { artifactRefs: ['patch', 'patch'] }, { artifactRefs: [''] }, { remoteHeadSha: 'b'.repeat(40) }]) {
      expect(verifyHandoffPullHead(primary, { handoffs: [{ ...saved, ...change }] })).toBe(false)
    }
  })

  it('ends the ready child and stops its worker with the PR still open, once, after publication', () => {
    const { engine, record, executor, read } = fixture(handoff)
    engine.bindThread('child', one, true)
    record({ handoffs: [saved] })
    const result = engine.report('child', ready)
    expect(result.ended?.outcome).toBe('completed')
    expect(result.assignments[0]?.state).toBe('ended')
    expect(result.follows?.[0]?.closed).toBeUndefined()
    expect(executor.assertWorkspacePublished).toHaveBeenCalledBefore(executor.stop)
    engine.threadClosed(one, 'merged', later)
    expect(executor.stop).toHaveBeenCalledTimes(1)
    expect(read().ended).toEqual(result.ended)
  })

  it('checks the reviewed candidate against the published handoff before returning work to the parent', () => {
    const { engine, repo, read, executor, record } = fixture(handoff)
    const ticket = engine.bindThread('child', one, true)
    const spec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'save', description: '保存订单' }],
      mandatoryIds: ['save'], forbiddenChanges: [], targetMilestone: 'pr_ready' })
    ticket.acceptanceSpec = ticket.assignments[0]!.acceptanceSpec = spec
    const target = { ...primary, baseRef: 'main', authorInstanceId: 'dev', qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
    ticket.joinBarrier = [target]
    repo.tickets.save(ticket)
    const review = engine.stageResultReview('child', 'run', 'publisher', '研发已交付')
    const resolve = () => engine.resolveResultReview('child', 'run', review.id, { kind: 'accept', summary: '已核对交付版本' })
    expect(resolve).toThrow()
    const current = read(), held = current.assignments[0]!.resultReviews![0]!
    const binding = { repoId: primary.repoId, baseRef: 'main', baseSha: 'b'.repeat(40), headSha: sha,
      candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest }
    held.verificationRevision = 1
    held.verification = { revision: 1, queryDigest: 'd'.repeat(64), context: completionContext(current),
      observation: { candidates: [{ target, currentRemoteState: binding, pull: { ...binding, prNumber: 7,
        changedFiles: 2, state: 'open', isDraft: false, mergeable: true, testsCommitted: true, requiredChecks: ['success'],
        selfTestEvidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'dev/1' }] } }] } }
    repo.tickets.save(current)
    record({ handoffs: [{ ...saved, snapshotSha: 'f'.repeat(40), remoteHeadSha: 'f'.repeat(40) }] })
    expect(resolve).toThrow()
    expect(executor.stop).not.toHaveBeenCalled()
    record({ handoffs: [saved] })
    const delayed = read()
    delayed.delivery = { at, error: 'offline' }
    repo.tickets.save(delayed)
    expect(resolve).toThrow()
    expect(read().assignments[0]!.resultReviews![0]!.decision).toBeUndefined()
    delete delayed.delivery
    repo.tickets.save(delayed)
    expect(resolve().ended?.outcome).toBe('completed')
    expect(read().follows?.[0]?.closed).toBeUndefined()
    expect(executor.stop).toHaveBeenCalledOnce()
  })

  it.each(['verifier', 'reviewer'] as const)('returns only the registered %s result while the author PR stays open', role => {
    const { engine, repo, read, record } = fixture(handoff)
    const child = read()
    const spec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'save', description: '保存订单' }],
      mandatoryIds: ['save'], forbiddenChanges: [], targetMilestone: 'pr_ready' })
    child.acceptanceSpec = child.assignments[0]!.acceptanceSpec = spec
    const target = { ...primary, baseRef: 'main', authorInstanceId: 'dev', qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
    child.joinBarrier = [target]
    child.pullGrants = [{ ...primary, workRef: 'work', repository: 'org/service', thread: 'github:7',
      ticketId: child.id, decisionId: child.decisionId, role }]
    repo.tickets.save(child)
    engine.bindThread('child', one, false)
    const review = engine.stageResultReview('child', 'run', 'result', '已验证')
    const resolve = () => engine.resolveResultReview('child', 'run', review.id, { kind: 'accept', summary: '已核对' })
    const current = read(), held = current.assignments[0]!.resultReviews![0]!
    const binding = { repoId: primary.repoId, baseRef: 'main', baseSha: 'b'.repeat(40), headSha: sha,
      candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest }
    const item: CandidateObservation = { target, currentRemoteState: binding, pull: { ...binding, prNumber: 7,
      changedFiles: 2, state: 'open', isDraft: false, mergeable: true, testsCommitted: true, requiredChecks: ['success'],
      selfTestEvidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'dev/1' }] } }
    held.verificationRevision = 1
    held.verification = { revision: 1, queryDigest: 'd'.repeat(64), context: completionContext(current),
      observation: { candidates: [item] } }
    const save = () => { repo.tickets.save(current); record({ handoffs: [saved] }) }
    save()
    expect(resolve).toThrow()
    if (role === 'verifier') item.qa = { binding, instanceId: 'qa', verdict: 'passed', suiteEvidence: 'suite',
      corePathEvidence: 'browser', evidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'qa/save' }] }
    else item.review = { binding, instanceId: 'quality', verdict: 'passed',
      codeEvidence: 'review/code', permissionsEvidence: 'review/auth', testIntegrityEvidence: 'review/tests' }
    item.currentRemoteState = { ...binding, headSha: 'f'.repeat(40) }
    save()
    expect(resolve).toThrow()
    item.currentRemoteState = binding
    save()
    expect(evaluateStage(read(), 'merge')?.status).toBe('failed')
    expect(resolve().ended?.outcome).toBe('completed')
    expect(read().follows?.[0]).toEqual(expect.objectContaining({ own: false, role }))
    expect(read().follows?.[0]?.closed).toBeUndefined()
  })

  it.each(['wrong head', 'different repository', 'missing', 'duplicate', 'not owner', 'revoked', 'unread', 'delivery',
    'late input', 'failed report', 'closed', 'new assignment'])('does not release on %s', reason => {
    const { engine, record, executor, read, repo } = fixture(handoff, reason !== 'revoked')
    engine.bindThread('child', one, reason !== 'not owner')
    if (reason !== 'missing') record({ handoffs: reason === 'duplicate' ? [saved, saved] : [{ ...saved,
      ...(reason === 'wrong head' && { remoteHeadSha: 'b'.repeat(40) }),
      ...(reason === 'different repository' && { repoId: 'elsewhere' }) }] })
    const current = read()
    if (reason === 'unread') current.inputs.push({ id: 'i', kind: 'trigger', triggerId: 'new', human: true, at, readAt: null })
    if (reason === 'delivery') current.delivery = { at, error: 'offline' }
    if (reason === 'new assignment') current.assignments[0]!.id = 'new-run'
    repo.tickets.save(current)
    if (reason === 'late input') engine.note('child', '新要求')
    if (reason === 'closed') engine.threadClosed(one, 'closed', later)
    engine.report('child', reason === 'failed report' ? { ...ready, state: 'failed' } : ready)
    expect(read().ended).toBeUndefined()
    expect(executor.stop).not.toHaveBeenCalled()
  })

  it('rejects empty artifact evidence, stale input snapshots and failed workspace publication', () => {
    const { engine, record, executor, read } = fixture(handoff)
    const before = completionContext(read())
    engine.bindThread('child', one, true)
    expect(() => recordCompletionEvidence(read(), before, { handoffs: [saved] })).toThrow()
    expect(() => record({ handoffs: [{ ...saved, artifactRefs: [] }] })).toThrow()
    record({ handoffs: [saved] })
    executor.assertWorkspacePublished.mockImplementation(() => { throw new Error('not published') })
    expect(() => engine.report('child', ready)).toThrow('not published')
    expect(read().ended).toBeUndefined()
    expect(read().assignments[0]?.report).toBeUndefined()
    expect(executor.stop).not.toHaveBeenCalled()
  })
})

describe('A-06c · all deliveries', () => {
  it.each(['reopen', 'added requirement', 'late input'] as const)(
    'requires a new ready report after %s even for PR-only work and equal timestamps', change => {
      const { engine, read, repo } = fixture(multi)
      engine.bindThread('child', one, true)
      engine.bindThread('child', two, true)
      engine.report('child', ready)
      if (change === 'reopen') {
        engine.threadClosed(one, 'closed', at)
        engine.bindThread('child', one, true)
      } else if (change === 'added requirement') {
        const ticket = read()
        ticket.completionPolicy!.requiredPulls.push({ repoId: 'github', prNumber: 8 })
        repo.tickets.save(ticket)
        const third = { source: 'github', id: '8' }
        engine.bindThread('child', third, true)
        engine.threadClosed(third, 'merged', at)
      } else {
        engine.note('child', '还要再核对一遍')
        engine.inputsDelivered('child', 'run', read().undelivered)
        engine.workerQuiet('child', 'run', read().assignments[0]!.execution!.revision)
      }
      engine.threadClosed(one, 'merged', at)
      engine.threadClosed(two, 'merged', at)
      expect(read().ended).toBeUndefined()
      expect(completionPolicy.evaluate(read())).toBeUndefined()
      expect(engine.report('child', ready).ended?.outcome).toBe('merged')
    })

  it('requires both repositories even for a non-own follow with the same PR number', () => {
    const { engine, read, executor, options } = fixture(multi)
    engine.bindThread('child', one, true)
    engine.bindThread('child', two, false)
    engine.report('child', ready)
    engine.threadClosed(one, 'merged', at)
    expect(read().ended).toBeUndefined()
    const resumed = new Engine(options)
    resumed.threadClosed(two, 'merged', later)
    expect(read().ended).toEqual({ outcome: 'merged', by: 'executor', at: later })
    expect(executor.stop).toHaveBeenCalledTimes(1)
  })

  it('does not count a closed PR and invalidates evidence on reopen, even if timestamps tie', () => {
    const { engine, read, record } = fixture({ ...multi, deliverables: obligations })
    engine.bindThread('child', one, true)
    engine.bindThread('child', two, true)
    engine.report('child', ready)
    engine.threadClosed(one, 'closed', at)
    engine.threadClosed(two, 'merged', at)
    record({ deliverables: results })
    expect(completionPolicy.evaluate(read())).toBeUndefined()
    engine.bindThread('child', one, true)
    engine.threadClosed(one, 'merged', at)
    record({ deliverables: results })
    engine.bindThread('child', two, true)
    engine.threadClosed(two, 'merged', at)
    expect(read().ended).toBeUndefined()
    record({ deliverables: results })
    expect(engine.report('child', ready).ended?.outcome).toBe('merged')
  })

  it('keeps post-merge testing, deployment and newer requirements open until each one has current evidence', () => {
    const { engine, read, record, repo } = fixture({ ...multi, deliverables: obligations })
    engine.bindThread('child', one, true)
    engine.bindThread('child', two, false)
    engine.report('child', ready)
    record({ deliverables: results })
    engine.threadClosed(one, 'merged', later)
    engine.threadClosed(two, 'merged', later)
    expect(read().ended).toBeUndefined()
    for (const deliverables of [results.slice(0, 1), [...results, results[0]!], results.map(r => ({ ...r, verdict: 'pending' as const }))]) {
      record({ deliverables })
      expect(engine.report('child', ready).ended).toBeUndefined()
    }
    record({ deliverables: results })
    const changed = read()
    changed.completionPolicy!.deliverables.push({ id: 'audit', kind: 'verification' })
    repo.tickets.save(changed)
    expect(engine.report('child', ready).ended).toBeUndefined()
    record({ deliverables: [...results, { id: 'audit', kind: 'verification', verdict: 'passed', evidenceRef: 'trace/audit' }] })
    expect(engine.report('child', ready).ended?.outcome).toBe('merged')
  })

  it('does not bypass requirements after unsubscribe or before the first PR has been registered', () => {
    const { engine, read } = fixture(multi)
    expect(engine.report('child', ready).ended).toBeUndefined()
    engine.bindThread('child', one, true)
    engine.bindThread('child', two, true)
    engine.unsubscribe('github-pr:org/client#7')
    engine.threadClosed(one, 'merged', later)
    expect(read().ended).toBeUndefined()
    engine.unsubscribe('github:7')
    expect(engine.report('child', ready).ended).toBeUndefined()
    expect(engine.stopTicket('child').ended?.outcome).toBe('stopped')
  })

  it('keeps newly delivered work open even after a previous ready report', () => {
    const { engine, read } = fixture(multi)
    engine.bindThread('child', one, true)
    engine.bindThread('child', two, true)
    engine.report('child', ready)
    engine.note('child', '再核对订单页')
    engine.inputsDelivered('child', 'run', read().undelivered)
    engine.threadClosed(one, 'merged', later)
    engine.threadClosed(two, 'merged', later)
    expect(read().ended).toBeUndefined()
    expect(engine.report('child', ready).ended?.outcome).toBe('merged')
  })

  it('refuses empty policies and duplicate PRs', () => {
    expect(CompletionPolicySchema.safeParse({ ...multi, requiredPulls: [] }).success).toBe(false)
    expect(CompletionPolicySchema.safeParse({ ...multi, requiredPulls: [primary, primary] }).success).toBe(false)
  })
})

describe('P0-02 · create and dispatch via the real engine', () => {
  function dispatch(input: Partial<DispatchConstraint> = {}, meta: Trigger['meta'] = {}, delegated = false,
    proposal?: DispatchConstraint['acceptanceSpec']) {
    const { options, executor, repo } = fixture(multi)
    const source = delegated ? 'delegation' : 'jarvis'
    const trigger: Trigger = { id: 'new', source, actor: { source, id: delegated ? 'manager' : 'owner' },
      addressed: 'direct', human: !delegated, text: '核对订单数量', at, threads: [{ source, id: 'new' }], meta,
      dispatch: { operation: 'new', commandId: 'new', payloadHash: 'request', expectedInitialRecipients: [], ...input } }
    const basis = repo.tickets.get('child')!.mandate.basis
    const engine = new Engine({ ...options, policy: () => ({ ...options.policy(),
      gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }) }),
      delegation: { authorize: () => basis.via === 'delegation' ? basis.delegation : undefined, revalidate: () => true } })
    engine.receive(trigger)
    engine.evaluateDue()
    const decision = { kind: 'accept' as const, title: trigger.text, scope: trigger.text, reason: 'explicit', acceptanceSpec: proposal }
    const id = engine.decide(trigger.id, decision).ticketId!
    const read = () => repo.tickets.get(id)!
    return { read, repo, engine, id, executor }
  }

  it('pins a default policy before launch and adds each PR without needing a router-provided spec', () => {
    const { read, engine, id, executor } = dispatch()
    const initial = read()
    expect(initial.completionPolicy).toMatchObject({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [] })
    expect(initial.assignments[0]!.completionPolicy).toEqual(initial.completionPolicy)
    expect(executor.start).toHaveBeenCalledWith(initial, initial.assignments[0])
    engine.assignmentStarted(id, initial.assignments[0]!.id)
    const first = { source: 'github-pr', id: 'org/service#7' }
    engine.bindThread(id, first, true)
    engine.bindThread(id, two, false)
    expect(read().completionPolicy?.requiredPulls).toEqual([{ repoId: 'org/service', prNumber: 7 }, secondary])
    expect(read().acceptanceSpec).toBeUndefined()
    engine.report(id, ready)
    engine.threadClosed(first, 'merged', at)
    expect(read().ended).toBeUndefined()
    expect(completionPolicy.evaluate(read())).toBeUndefined()
    expect(() => requireStageAcceptance(read())).toThrow()
    engine.threadClosed(two, 'merged', later)
    expect(read().ended).toMatchObject({ outcome: 'merged', at: later })
  })

  it('does not accept a legacy ready ticket with a second tracked, non-own PR outstanding', () => {
    const { repo, engine, read } = fixture(multi)
    const legacy = read()
    delete legacy.completionPolicy
    legacy.follows = [{ own: true, thread: 'github-pr:org/service#7' }, { own: false, thread: 'github-pr:org/client#7' }]
    repo.tickets.save(legacy)
    engine.threadClosed({ source: 'github-pr', id: 'org/service#7' }, 'merged', at)
    expect(engine.report('child', ready).ended).toBeUndefined()
    expect(() => requireStageAcceptance(read())).toThrow()
    expect(completionPolicy.evaluate(read())).toBeUndefined()
  })

  it('enforces a policy-only verification requirement even before any acceptance snapshot exists', () => {
    const { engine, repo, read } = fixture({ mode: 'all_deliverables', requiredPulls: [], deliverables: [{ id: 'qa', kind: 'verification' }] })
    engine.report('child', ready)
    expect(() => requireStageAcceptance(read())).toThrow()
    const current = read()
    recordCompletionEvidence(current, completionContext(current), { deliverables: [
      { id: 'qa', kind: 'verification', verdict: 'passed', evidenceRef: 'independent/result' },
    ] })
    repo.tickets.save(current)
    expect(() => requireStageAcceptance(read())).not.toThrow()
    expect(engine.report('child', ready).ended?.outcome).toBe('completed')
  })

  it('derives handoff for an internal author and cannot use a merge in place of the published handoff', () => {
    const acceptanceSpec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'save', description: '保存订单' }],
      mandatoryIds: ['save'], forbiddenChanges: [], targetMilestone: 'pr_ready' })
    const { id, engine, read } = dispatch({ acceptanceSpec }, {}, true)
    engine.assignmentStarted(id, read().assignments[0]!.id)
    expect(read().completionPolicy?.mode).toBe('stage_handoff')
    expect(engine.report(id, ready).ended).toBeUndefined()
    engine.bindThread(id, two, true)
    expect(read().assignments[0]!.completionPolicy).toEqual(read().completionPolicy)
    expect(read().completionPolicy?.requiredPulls).toEqual([secondary])
    engine.threadClosed(two, 'merged', at)
    expect(engine.report(id, ready).ended).toBeUndefined()
    expect(() => requireStageAcceptance(read())).toThrow()
  })

  it('pins the exact user checks, project instructions and reviewer identities before the first assignment', () => {
    const target = { ...secondary, repoId: 'client', baseRef: 'main', authorInstanceId: 'dev',
      qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: false }
    const profile = { projectId: 'p', repoId: 'client', branch: 'main', testCommand: 'pnpm test', verificationMethod: '刷新页面' }
    const { id, read, engine } = dispatch({ projectProfile: profile, joinBarrier: [target] },
      { userContext: { requirements: { matterId: 'order', scope: '订单', requirementsRevision: '1'.repeat(64),
        acceptanceCriteria: '只创建一张订单', requiredChecks: ['检查记录'], targetMilestone: '合并 main' } } })
    const ticket = read()
    engine.assignmentStarted(id, ticket.assignments[0]!.id)
    expect(ticket.joinBarrier).toEqual([target])
    expect(ticket.projectProfile).toMatchObject(profile)
    expect(ticket.acceptanceSpec?.criteria.map(item => item.description)).toEqual(['只创建一张订单', '检查记录', 'pnpm test', '刷新页面'])
    expect(ticket.acceptanceSpec?.targetMilestone).toBe('merged')
    expect(ticket.assignments[0]!.acceptanceSpec).toEqual(ticket.acceptanceSpec)
    expect(ticket.completionPolicy?.requiredPulls).toEqual([{ repoId: 'client', prNumber: 7 }])
    expect(engine.report(id, ready).ended).toBeUndefined()
  })

  it('F01 · retains empty-check and mixed-batch Git milestones even before the first PR exists', () => {
    const item = { matterId: 'first', scope: '订单', requirementsRevision: '1'.repeat(64),
      acceptanceCriteria: '', requiredChecks: [], targetMilestone: '已合并' }
    for (const [userContext, expected] of [
      [{ requirements: item }, 'merged'],
      [{ targetMilestone: '提交待审 PR' }, 'pr_ready'],
      [{ targetMilestone: '方案设计', requirementsBatch: [item, { ...item, matterId: 'second', targetMilestone: '已上线生产' }] }, 'deployed_prod'],
    ] as const) {
      const { read } = dispatch({}, { userContext })
      const current = read()
      expect(current.acceptanceSpec?.targetMilestone).toBe(expected)
      expect(current.matterAcceptanceDigest).toBeUndefined()
      expect(current.assignments[0]!.acceptanceSpec).toEqual(current.acceptanceSpec)
      expect(() => requireStageAcceptance(current)).toThrow()
    }
    const downgrade = AcceptanceSpecSchema.parse({ criteria: [{ id: 'request', description: '核对订单数量' }],
      mandatoryIds: ['request'], forbiddenChanges: [], targetMilestone: 'demo_only' })
    expect(() => dispatch({ acceptanceSpec: downgrade }, { userContext: { requirements: item } })).toThrow()
    expect(() => dispatch({}, { userContext: { requirements: item } }, false, downgrade)).toThrow()
  })

  it('refuses duplicate verification roles and a handoff on an external ticket', () => {
    expect(() => dispatch({ joinBarrier: [{ ...secondary, baseRef: 'main', authorInstanceId: 'dev',
      qaInstanceId: 'same', reviewInstanceId: 'same', isSelfRepo: true }] })).toThrow()
    expect(() => dispatch({ completionPolicy: handoff })).toThrow()
  })

  it('cannot drop a project check from the mandatory criteria or remove the pinned policy after dispatch', () => {
    const projectProfile = { projectId: 'shop', repoId: 'ui', testCommand: 'pnpm test' }
    const proposed = { criteria: [{ id: 'order', description: '保存订单' }, { id: 'test', description: 'pnpm test' }],
      mandatoryIds: ['order'], forbiddenChanges: [], targetMilestone: 'pr_ready' }
    expect(() => dispatch({ projectProfile }, {}, false, AcceptanceSpecSchema.parse(proposed))).toThrow()
    const accepted = AcceptanceSpecSchema.parse({ ...proposed, mandatoryIds: ['order', 'test'] })
    expect(dispatch({ projectProfile }, {}, false, accepted).read().acceptanceSpec).toEqual(accepted)
    const current = dispatch().read()
    delete current.completionPolicy
    expect(() => requireStageAcceptance(current)).toThrow(/交付要求/)
  })
})

describe('PR #83 · 3-level coordinator, leaf roles, and pr_ready completion', () => {
  const coordinatorTarget = { ...primary, baseRef: 'main', authorInstanceId: 'dev',
    qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
  const prSpec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'save', description: '保存订单' }],
    mandatoryIds: ['save'], forbiddenChanges: [], targetMilestone: 'pr_ready' })
  const prodSpec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'save', description: '保存订单' }],
    mandatoryIds: ['save'], forbiddenChanges: [], targetMilestone: 'deployed_prod' })
  const prBinding = { repoId: primary.repoId, baseRef: 'main', baseSha: 'b'.repeat(40),
    headSha: sha, candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: prSpec.acceptanceSpecDigest }

  it('keeps delegated coordinator and releaser on all_deliverables across repeated bindCompletionPolicy calls on pr_ready', () => {
    for (const role of ['coordinator', 'releaser'] as const) {
      const { read, repo } = fixture({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] })
      const ticket = read()
      delete ticket.completionPolicy
      delete ticket.assignments[0]!.completionPolicy
      ticket.acceptanceSpec = ticket.assignments[0]!.acceptanceSpec = prSpec
      ticket.mandate.basis.scope = { role }
      bindCompletionPolicy(ticket, true)
      repo.tickets.save(ticket)
      expect(read().completionPolicy?.mode).toBe('all_deliverables')
      const next = read()
      next.joinBarrier = [coordinatorTarget]
      bindCompletionPolicy(next, false)
      repo.tickets.save(next)
      expect(read().completionPolicy?.mode).toBe('all_deliverables')
      expect(read().completionPolicy?.requiredPulls).toEqual([primary])
    }
  })

  it.each(['author', 'verifier', 'reviewer'] as const)('keeps delegated leaf %s on stage_handoff for both pr_ready and deployed_prod even with joinBarrier', role => {
    for (const spec of [prSpec, prodSpec]) {
      const { read, repo } = fixture({ mode: 'stage_handoff', requiredPulls: [primary], deliverables: [] })
      const ticket = read()
      delete ticket.completionPolicy
      delete ticket.assignments[0]!.completionPolicy
      ticket.acceptanceSpec = ticket.assignments[0]!.acceptanceSpec = spec
      ticket.joinBarrier = [coordinatorTarget]
      ticket.mandate.basis.scope = { pullRole: role }
      bindCompletionPolicy(ticket, true)
      repo.tickets.save(ticket)
      expect(read().completionPolicy?.mode).toBe('stage_handoff')
      expect(read().completionPolicy?.requiredPulls).toEqual([primary])
    }
  })

  it('auto-binds pre-authorized verifier/reviewer pullGrants at ticket creation on pr_ready and deployed_prod', () => {
    for (const [role, spec] of [['verifier', prSpec], ['reviewer', prodSpec]] as const) {
      const { repo } = fixture({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] })
      const executor = { start: vi.fn(), stop: vi.fn(), deliver: vi.fn(), assertWorkspacePublished: vi.fn() }
      const grant = { ticketId: 'auto-leaf', decisionId: 'decision-auto', repoId: secondary.repoId,
        repository: 'org/client', prNumber: secondary.prNumber, thread: 'github-pr:org/client#7', workRef: 'work-leaf', role } as const
      const barrierTarget = { ...secondary, baseRef: 'main', authorInstanceId: 'dev',
        qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
      const trigger: Trigger = { id: 'leaf-trigger', source: 'delegation', actor: { source: 'delegation', id: 'manager' },
        addressed: 'direct', human: false, text: '独立核对 PR', at, threads: [{ source: 'delegation', id: 'leaf-trigger' }],
        meta: {}, dispatch: { operation: 'new', commandId: 'leaf-cmd', payloadHash: 'hash',
          expectedInitialRecipients: [], acceptanceSpec: spec, joinBarrier: [barrierTarget] } }
      const engine = new Engine({ repo, executor, now: () => at, assessor: { request: vi.fn() },
        outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
        scope: { scope: () => ({ listened: true, observed: false }) },
        delegation: { authorize: () => ({ delegationId: 'leaf-del', parentInstanceId: 'manager',
          parentTicketId: 'parent', parentAssignmentId: 'batch', parentDecisionId: 'parent-dec', tools: ['read'] }), revalidate: () => true },
        policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 1000, revalidate: () => true, admitsInferred: () => false,
          gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }) }),
        prepareTicket: ticket => {
          ticket.pullGrants = [{ ...grant, ticketId: ticket.id, decisionId: ticket.decisionId }]
          ticket.completionPolicy = { mode: 'stage_handoff', reportRequired: true, requiredPulls: [], deliverables: [] }
          return ticket
        } })
      engine.receive(trigger)
      engine.evaluateDue()
      const created = engine.decide(trigger.id, { kind: 'accept', title: '核对', scope: '核对 PR', reason: 'explicit' }).ticketId!
      const saved = repo.tickets.get(created)!
      expect(saved.completionPolicy).toMatchObject({ mode: 'stage_handoff', requiredPulls: [secondary] })
      expect(saved.follows).toEqual([expect.objectContaining({ thread: grant.thread, own: false, role, repoId: secondary.repoId, repository: 'org/client' })])
    }
  })

  it('requires approved joinBarrier and open PR for all_deliverables pr_ready completion, rejecting merged or unverified PRs', () => {
    const { engine, repo, read } = fixture({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [primary], deliverables: [] })
    const ticket = read()
    ticket.mandate.basis.scope = { role: 'coordinator' }
    ticket.acceptanceSpec = ticket.assignments[0]!.acceptanceSpec = prSpec
    ticket.joinBarrier = [coordinatorTarget]
    const review = { id: 'rv', at, summary: '准备好了', contextRef: 'ctx', evidenceRef: 'ev',
      stageContext: '', verificationRevision: 1 } as NonNullable<typeof ticket.assignments[0]['resultReviews']>[number]
    ticket.assignments[0]!.report = { state: 'waiting', summary: '准备好了', at }
    ticket.assignments[0]!.resultReviews = [review]
    review.stageContext = 'placeholder'
    repo.tickets.save(ticket)
    const refreshed = read()
    const cand: CandidateObservation = {
      target: coordinatorTarget,
      pull: { ...prBinding, prNumber: 7, changedFiles: 2, renamedFiles: 0, state: 'open', isDraft: false,
        mergeable: true, testsCommitted: true, requiredChecks: ['success'],
        selfTestEvidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'dev/save' }] },
      currentRemoteState: prBinding,
      qa: { instanceId: 'qa', binding: prBinding, verdict: 'passed', suiteEvidence: 'qa/suite',
        corePathEvidence: 'qa/core', evidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'qa/save' }] },
      review: { instanceId: 'quality', binding: prBinding, verdict: 'passed', codeEvidence: 'qr/code',
        permissionsEvidence: 'qr/perm', testIntegrityEvidence: 'qr/test' },
    }
    const queryDigest = 'd'.repeat(64)
    const context = completionContext(refreshed)
    expect(evaluateStage(refreshed)?.status).toBe('pending')
    refreshed.assignments[0]!.resultReviews![0]!.verification = {
      context, queryDigest, revision: 1, observation: { candidates: [cand] }, verifiedGateReceipts: [],
    }
    repo.tickets.save(refreshed)
    expect(evaluateStage(read())?.status).toBe('failed')
    expect(() => requireStageAcceptance(read())).toThrow()
    engine.report('child', ready)
    expect(read().ended).toBeUndefined()
  })

  it('normalizes dsh-superagent prefixed roles and keeps coordinator/releaser on all_deliverables even when binding an own PR', () => {
    for (const [rawRole, expected] of [['dsh-superagent-sj-coordinator', 'coordinator'],
      ['dsh-superagent-sj-release-ops', 'releaser'], ['dsh-superagent-sj-qa-verifier', 'verifier']] as const) {
      expect(pullRole(rawRole)).toBe(expected)
    }
    for (const [role, spec] of [['coordinator', prSpec], ['releaser', prodSpec]] as const) {
      const { engine, repo, read } = fixture({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] })
      const ticket = read()
      ticket.acceptanceSpec = ticket.assignments[0]!.acceptanceSpec = spec
      ticket.mandate.basis.scope = { role }
      repo.tickets.save(ticket)
      engine.bindThread('child', { source: 'github-pr', id: 'org/shop#7', repoId: 'shop', repository: 'org/shop', prNumber: 7 }, true)
      expect(read().completionPolicy?.mode).toBe('all_deliverables')
      expect(latestAssignment(read())?.completionPolicy?.mode).toBe('all_deliverables')
    }
  })

  it('rejects non-GitHub, malformed, mismatched, and conflicting pre-existing verifier pullGrants during Tickets.create', () => {
    for (const mode of ['non-github', 'no-colon', 'wrong-decision', 'existing-follow', 'coordinator-role'] as const) {
      const { repo } = fixture({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] })
      const executor = { start: vi.fn(), stop: vi.fn(), deliver: vi.fn(), assertWorkspacePublished: vi.fn() }
      const trigger: Trigger = { id: 'bad-leaf-' + mode, source: 'delegation', actor: { source: 'delegation', id: 'manager' },
        addressed: 'direct', human: false, text: '核对 PR', at, threads: [{ source: 'delegation', id: 'bad-leaf-' + mode }],
        meta: {}, dispatch: { operation: 'new', commandId: 'bad-cmd-' + mode, payloadHash: 'hash',
          expectedInitialRecipients: [], acceptanceSpec: prSpec } }
      const engine = new Engine({ repo, executor, now: () => at, assessor: { request: vi.fn() },
        outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
        scope: { scope: () => ({ listened: true, observed: false }) },
        delegation: { authorize: () => ({ delegationId: 'del-' + mode, parentInstanceId: 'manager',
          parentTicketId: 'parent', parentAssignmentId: 'batch', parentDecisionId: 'parent-dec', tools: ['read'] }), revalidate: () => true },
        policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 1000, revalidate: () => true, admitsInferred: () => false,
          gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }) }),
        prepareTicket: ticket => {
          if (mode === 'coordinator-role') ticket.mandate.basis.scope = { role: 'coordinator' }
          const thread = mode === 'non-github' ? 'feishu:forged' : mode === 'no-colon' ? 'malformed' : 'github-pr:org/shop#7'
          if (mode === 'existing-follow') ticket.follows = [{ thread, own: false }]
          ticket.pullGrants = [{ ticketId: ticket.id,
            decisionId: mode === 'wrong-decision' ? 'forged-decision' : ticket.decisionId,
            repoId: primary.repoId, repository: 'org/shop', prNumber: primary.prNumber, thread, workRef: 'work-leaf', role: 'verifier' }]
          return ticket
        } })
      engine.receive(trigger)
      engine.evaluateDue()
      expect(() => engine.decide(trigger.id, { kind: 'accept', title: '核对', scope: '核对 PR', reason: 'explicit' })).toThrow()
    }
  })
})
