import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import { Engine, latestAssignment, ticketStage, type Ticket } from '../src/core/index.ts'
import { AcceptanceSpecSchema, type CandidateBinding } from '../src/core/acceptance-spec.ts'
import { candidateReview, evaluateStage, type CandidateObservation } from '../src/core/stage.ts'
import { bindCompletionPolicy, completionContext } from '../src/core/completion-policy.ts'
import { requestDynamicVerification } from '../src/core/join-barrier.ts'
import { BusinessVerification, type StageQuery, type StageResponse } from '../src/process-runtime/business-verification.ts'
import { DelegationExecutor, type DelegationBinding } from '../src/process-runtime/delegation-executor.ts'
import { pinPull } from '../src/process-runtime/pull-policy.ts'
import { DelegationCatalogSchema, type Capability, type DelegationLink, type DelegationRequest, type DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
const at = '2026-12-26T00:00:00.000Z'
const accept = { kind: 'accept' as const, summary: '已逐项验证' }

function fixture(targetMilestone: 'merged' | 'deployed_prod' | 'pr_ready' | 'demo_only' = 'merged', bindPull = false,
  allowDelegation = false) {
  const directory = mkdtempSync(join(tmpdir(), 'verification-')), path = join(directory, 'core.sqlite')
  const store = new Store(path)
  cleanup.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const spec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'save', description: '刷新后订单仍在' }],
    mandatoryIds: ['save'], forbiddenChanges: [], targetMilestone })
  const binding: CandidateBinding = { repoId: 'shop', baseRef: 'main', baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40), candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest }
  const target = { repoId: binding.repoId, prNumber: 5, baseRef: binding.baseRef, authorInstanceId: 'dev',
    qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
  const candidate: CandidateObservation = { target,
    pull: { ...binding, prNumber: 5, changedFiles: 2, renamedFiles: 0, state: 'open', isDraft: false, requiredChecks: ['success'],
      changedFilePaths: ['src/cart.ts', 'tests/cart.spec.ts'],
      mergeable: true, testsCommitted: true, selfTestEvidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'dev/1' }] },
    currentRemoteState: binding,
    qa: { instanceId: 'qa', binding, verdict: 'passed', suiteEvidence: '100 tests', userJourneyEvidence: 'browser/1',
      evidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'qa/1' }] }, qaReportRef: 'e'.repeat(64),
    review: { instanceId: 'quality', binding, verdict: 'passed', codeEvidence: 'review/code',
      permissionsEvidence: 'review/access', testIntegrityEvidence: 'review/regressions' } }
  const ticket: Ticket = { id: 'ticket', decisionId: 'decision', title: '订单', acceptanceSpec: spec,
    ...(targetMilestone !== 'demo_only' && { joinBarrier: [target] }),
    createdAt: at, updatedAt: at, origin: { triggerId: 'original', triggerIds: ['original'] },
    assignments: [{ id: 'parallel', acceptanceSpec: spec, state: 'running', createdAt: at,
      executionTargets: ['qa', 'quality'], executionTarget: 'qa' }],
    inputs: [], undelivered: [], channels: [], mandate: { basis: { via: 'listed' }, strength: 'explicit', scope: '订单',
      policyVersion: 'v', actor: { source: 'jarvis', id: 'owner' } } }
  store.tickets.save(ticket)
  const producers = ['qa', 'quality'].map(instanceId => ({ instanceId, ticketId: 'child-' + instanceId, assignmentId: 'task-' + instanceId }))
  const observation: StageResponse['observation'] = { candidates: [candidate] }
  const observeStage = vi.fn(async (query: StageQuery): Promise<StageResponse> =>
    ({ observation, queryDigest: fingerprint(query), sources: producers }))
  const owner = new BusinessVerification(store, Object.assign(async () => undefined, { observeStage }), () => producers)
  // This fixture starts at QA with an approved design. Keep its verifier separate
  // from the user's release approval so tests can revoke either independently.
  if (targetMilestone === 'deployed_prod') owner.requireDesignApproval = current => {
    expect(current.id).toBe(ticket.id)
    expect(current.acceptanceSpec?.acceptanceSpecDigest).toBe(spec.acceptanceSpecDigest)
  }
  const executor = { start: vi.fn(), stop: vi.fn(), deliver: vi.fn() }
  const engine = new Engine({ repo: store, executor, now: () => at, scope: { scope: () => ({ listened: true, observed: false }) },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined }, assessor: { request: vi.fn() },
    ...(allowDelegation && { delegation: { authorize: () => undefined, revalidate: () => true } }),
    policy: () => ({ version: 'v', paused: false, evalTimeoutMs: 1000, revalidate: () => true, admitsInferred: () => false,
      gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }) }),
    resultReview: { request: vi.fn(), authorize: (t, a, decision) => {
      if (decision.kind === 'accept') owner.verify(t, a)
    }, verifyCompletion: (t, a) => owner.verify(t, a) } })
  const read = () => store.tickets.get('ticket')!
  if (bindPull) {
    const bound = engine.bindThread(ticket.id, { source: 'github', id: '5' }, true)
    Object.assign(bound.follows![0]!, { repoId: binding.repoId, repository: 'org/shop', verifiedAuthor: 'publisher' })
    store.tickets.save(bound)
  }
  const stage = () => engine.stageResultReview('ticket', latestAssignment(read())!.id, 'reports', '实测和审核记录')
  const review = stage()
  const refresh = () => owner.refresh('ticket', 'parallel', review.id)
  const resolve = () => engine.resolveResultReview('ticket', 'parallel', review.id, accept)
  const prepareReview = vi.fn()
  const tool = mainTools({ store, engine, requestPass: vi.fn(), prepareReview, prepareAcceptance: refresh } as unknown as MainToolsHost,
    { id: SessionId('main') }).find(item => item.name === 'orchestrator_result_review')!
  const invoke = () => tool.execute(tool.schema.parse({ ticket_id: 'ticket', assignment_id: 'parallel', review_id: review.id, decision: accept }),
    new AbortController().signal)
  const approve = (manual = true) => {
    candidate.explicitReleaseApproval = { binding, userId: 'user', action: targetMilestone === 'deployed_prod' ? 'deploy' : 'merge', manual }
  }
  return { engine, store, owner, candidate, binding, spec, observation, observeStage, review, approve, stage,
    read, refresh, resolve, invoke, executor, prepareReview, producers, path }
}

type RoleHints = Pick<Capability, 'role' | 'roleSkill' | 'roleSkills' | 'workerSkills'>
function dispatchFixture(targets = ['qa', 'quality'], coordinates?: import('../src/process-runtime/artifact-contract.ts').CodeCoordinate[],
  roles?: RoleHints, milestone: 'merged' | 'pr_ready' | 'demo_only' = 'merged', allowDelegation = false) {
  const f = fixture(milestone, false, allowDelegation)
  const ticket = f.read()
  ticket.assignments = [{ id: 'verification', createdAt: at, state: 'running', acceptanceSpec: f.spec,
    executionTarget: targets[0], ...(targets.length > 1 && { executionTargets: targets }) }]
  f.store.tickets.save(ticket)
  f.store.triggers.save({ id: ticket.origin.triggerId, source: 'jarvis', human: true, text: '请核对订单。',
    actor: ticket.mandate.actor, at, threads: [{ source: 'jarvis', id: 'order' }], meta: {} })
  if (!coordinates) pinPull(f.store, ticket, true)
  f.observeStage.mockImplementation(async query => ({
    queryDigest: fingerprint(query), sources: [], observation: f.observation,
  }))
  const send = vi.fn(async (request: DelegationRequest): Promise<DelegationSnapshot> => ({
    delegationId: request.delegationId, parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId,
    childInstanceId: request.targetInstanceId, status: request.operation === 'query' ? 'missing' : 'pending', receipts: {},
  }))
  const open = () => new DelegationExecutor({
    instanceId: 'root', workerTools: ['read'],
    delegationTargets: DelegationCatalogSchema.parse({
      targets: targets.map(instanceId => ({ instanceId, organizationName: instanceId, description: '查验交付', tools: ['read'], ...roles })),
      readyInstanceIds: targets,
    }).targets,
  }, f.store, f.engine, send, () => false, () => true, undefined, undefined, undefined, undefined, undefined,
    coordinates && (() => ({ requirements: [], facts: [], codeCoordinates: coordinates })))
  const proxy = open()
  const start = async () => {
    const current = f.read()
    await proxy.start(current, latestAssignment(current)!)
  }
  return { ...f, send, open, proxy, start }
}

describe('verification delegation admission', () => {
  it('R4-04 · sends a demo to an opaque QA department without a PR and retains the acceptance spec across restart', async () => {
    const f = dispatchFixture(['dept-1'], [], { roleSkills: ['sj-qa-verifier'] }, 'demo_only')
    delete f.observation.candidates
    await f.start()
    expect(f.proxy.list().map(row => row.request.targetInstanceId)).toEqual(['dept-1'])
    await f.open().tick()
    const submissions = f.send.mock.calls.filter(([request]) => request.operation === 'submit')
    expect(submissions).toHaveLength(1)
    expect(submissions[0]![0]).toMatchObject({ targetInstanceId: 'dept-1', acceptanceSpec: f.spec })
    expect(f.observeStage).not.toHaveBeenCalled()
    expect(f.read().joinBarrier).toBeUndefined()
    expect(latestAssignment(f.read())?.verificationCandidates).toBeUndefined()
  })

  it('R4-04 · keeps demo verification independent and bound to the original criteria', async () => {
    const f = fixture('demo_only')
    delete f.observation.candidates
    f.observation.demo = { authorInstanceId: 'qa', qaInstanceId: 'qa', acceptanceSpecDigest: f.spec.acceptanceSpecDigest,
      evidence: [...f.candidate.qa!.evidence] }
    await f.refresh()
    expect(f.resolve).toThrow(/必验项/)
    f.observation.demo.authorInstanceId = 'dev'
    f.observation.demo.acceptanceSpecDigest = 'f'.repeat(64)
    await f.refresh()
    expect(f.resolve).toThrow(/必验项/)
    f.observation.demo.acceptanceSpecDigest = f.spec.acceptanceSpecDigest
    await f.refresh()
    expect(f.resolve().ended?.outcome).toBe('completed')
  })

  it.each([
    { isDraft: true }, { changedFiles: 0 }, { mergeable: false }, { state: 'closed' }, { testsCommitted: false },
    { selfTestEvidence: [] }, { requiredChecks: ['pending'] }, { acceptanceSpecDigest: '0'.repeat(64) },
  ])('rejects %j before creating either child, even when the observer also supplies positive verdicts', async patch => {
    const f = dispatchFixture()
    Object.assign(f.candidate.pull, patch)
    await f.start()
    expect(f.observeStage).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'preflight', assignmentId: 'verification', targets: [f.candidate.target], acceptanceSpec: f.spec,
    }))
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
    expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('拉取请求') })
    expect(latestAssignment(f.read())?.verificationCandidates).toBeUndefined()
  })

  it.each(['qa', 'quality'])('requires a fresh live observation for %s acting alone', async role => {
    const f = dispatchFixture([role])
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '4'.repeat(40) }
    await f.start()
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })

  it.each(['missing observer', 'unavailable', 'unrelated response', 'new input', 'other repository', 'unknown roles'])(
    'blocks an untrusted preflight with %s', async reason => {
      const f = dispatchFixture()
      if (reason === 'missing observer') new BusinessVerification(f.store, undefined, () => [])
      if (reason === 'unavailable') f.observeStage.mockRejectedValueOnce(new Error('private adapter details'))
      if (reason === 'unrelated response') f.observeStage.mockImplementationOnce(async () =>
        ({ queryDigest: 'wrong', sources: [], observation: f.observation }))
      if (reason === 'new input') f.observeStage.mockImplementationOnce(async query => {
        f.engine.note('ticket', '目标改为审核新版。')
        return { queryDigest: fingerprint(query), sources: [], observation: f.observation }
      })
      if (reason === 'other repository') f.candidate.target.repoId = 'other'
      if (reason === 'unknown roles') {
        const current = f.read()
        delete current.joinBarrier
        current.follows = [{ own: true, thread: 'github-pr:org/shop#5', repoId: 'shop' }]
        f.store.tickets.save(current)
      }
      await f.start()
      expect(f.proxy.list()).toEqual([])
      expect(f.send).not.toHaveBeenCalled()
      expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
      expect(JSON.stringify(f.read())).not.toContain('private adapter details')
    })

  it('requires every assigned PR before binding either verifier', async () => {
    const f = dispatchFixture()
    const ticket = f.read()
    ticket.joinBarrier = [f.candidate.target, { ...f.candidate.target, repoId: 'ui' }]
    f.store.tickets.save(ticket)
    await f.start()
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })

  it('uses the authenticated callable when the process boundary cannot transfer observer methods', async () => {
    const f = dispatchFixture()
    const host = vi.fn(async (query: unknown) => ({
      queryDigest: fingerprint(query), sources: [], observation: f.observation,
    }))
    new BusinessVerification(f.store, host, () => [])
    await f.start()
    expect(host).toHaveBeenCalledWith(expect.objectContaining({ phase: 'preflight', targets: [f.candidate.target] }))
    expect(f.proxy.list()).toHaveLength(2)
    expect(f.observeStage).not.toHaveBeenCalled()
  })

  it('pins the same candidate for both departments and checks again before sending each request', async () => {
    const f = dispatchFixture()
    await f.start()
    expect(f.proxy.list().map(row => row.request.targetInstanceId).sort()).toEqual(['qa', 'quality'])
    expect(latestAssignment(f.read())?.verificationCandidates).toEqual([{ ...f.binding, prNumber: 5 }])
    expect(f.send).not.toHaveBeenCalled()
    await f.proxy.tick()
    expect(f.send.mock.calls.filter(([request]) => request.operation === 'submit')).toHaveLength(2)
    expect(new Set(f.observeStage.mock.calls.map(([query]) => query.evidenceRef)).size).toBe(3)
  })

  it('never submits an old binding against a new head after recovery, even if that head passes all checks', async () => {
    const f = dispatchFixture()
    await f.start()
    f.candidate.pull.headSha = '6'.repeat(40)
    f.candidate.currentRemoteState = { ...f.binding, headSha: f.candidate.pull.headSha }
    await f.open().tick()
    expect(f.send.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'query'])
    expect(f.proxy.list().every(row => row.submitAttempted === false)).toBe(true)
    expect(latestAssignment(f.read())?.verificationCandidates).toEqual([{ ...f.binding, prNumber: 5 }])
    expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
    expect(latestAssignment(f.read())?.report?.summary).toContain('候选版本与已固定的验证版本不一致')
  })

  it('rejects an unrelated changed repository even with a pinned verification target', async () => {
    const f = dispatchFixture(['qa', 'quality'], [
      { repoId: 'elsewhere', baseSha: '1'.repeat(40), headSha: '2'.repeat(40) },
    ])
    await f.start()
    expect(latestAssignment(f.read())?.report?.summary).toContain('交接的代码基线或提交版本与拉取请求不一致')
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })

  it('distinguishes a remote head change from movement of the target branch', async () => {
    const f = dispatchFixture()
    f.candidate.currentRemoteState = { ...f.binding, headSha: '6'.repeat(40) }
    await f.start()
    expect(latestAssignment(f.read())?.report?.summary).toContain('拉取请求的提交版本或内容已变化')
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })

  it('rejects conflicting base observations without claiming the current target advanced', async () => {
    const f = dispatchFixture()
    f.candidate.currentRemoteState = { ...f.binding, baseSha: '5'.repeat(40), currentBaseSha: f.binding.baseSha }
    await f.start()
    const report = latestAssignment(f.read())?.report
    expect(report?.summary).toContain('拉取请求的提交版本或内容已变化')
    expect(report?.summary).not.toContain('目标分支已有新提交')
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })

  async function withRunningPeer(failure: 'submit' | 'query', message: string) {
    const f = dispatchFixture()
    await f.start()
    const respond = f.send.getMockImplementation()!
    let running = false
    f.send.mockImplementation(async request => {
      const snapshot = await respond(request)
      if (request.targetInstanceId === 'quality') {
        if (request.operation === failure) throw new Error(message)
        return snapshot
      }
      if (request.operation === 'submit') running = true
      return running ? { ...snapshot, status: 'running' } : snapshot
    })
    await f.proxy.tick()
    expect(running).toBe(true)
    const peer = () => f.proxy.list().find(row => row.request.targetInstanceId === 'quality')!
    expect(peer().error).toContain(message)
    return { ...f, peer }
  }

  it('keeps a retry preflight block visible across peer polls after an offline submit', async () => {
    const f = await withRunningPeer('submit', 'offline')
    expect(f.peer().submitAttempted).toBe(true)
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '5'.repeat(40) }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(f.peer().retryAt! + 1)
    try {
      await f.open().tick()
      expect(f.peer().error).toContain('目标分支已有新提交')
      f.send.mockClear()
      await f.open().tick()
      expect(f.send.mock.calls.map(([r]) => r.targetInstanceId)).toEqual(['qa'])
      const report = latestAssignment(f.read())?.report
      expect(report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('目标分支已有新提交') })
      expect(f.peer().preflightBlocked).toBe(report?.summary)
    } finally { clock.mockRestore() }
  })

  it.each(['query', 'submit'])('clears the preflight block when a recovered %s goes offline', async operation => {
    const f = dispatchFixture(['qa'])
    await f.start()
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '5'.repeat(40) }
    await f.proxy.tick()
    expect(latestAssignment(f.read())?.report?.summary).toContain('目标分支已有新提交')
    f.candidate.currentRemoteState = f.binding
    const respond = f.send.getMockImplementation()!
    f.send.mockImplementation(async request => {
      if (request.operation === operation) throw new Error('offline')
      return respond(request)
    })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(f.proxy.list()[0]!.retryAt! + 1)
    try {
      await f.open().tick()
      const row = f.proxy.list()[0]!
      expect(row.error).toContain('offline')
      expect(row.preflightBlocked).toBeUndefined()
      expect(latestAssignment(f.read())?.report).toMatchObject({
        state: 'blocked', summary: expect.stringContaining('Child connection or command outcome is unavailable'),
      })
    } finally { clock.mockRestore() }
  })

  it.each(['immediate', 'delayed'])('preserves the QA preflight report when a peer goes offline (%s)', async timing => {
    const f = dispatchFixture()
    await f.start()
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '5'.repeat(40) }
    const respond = f.send.getMockImplementation()!
    f.send.mockImplementation(async request => {
      if (request.targetInstanceId === 'qa') return respond(request)
      if (timing === 'delayed') await new Promise<void>(resolve => setImmediate(resolve))
      throw new Error('offline')
    })
    await f.open().tick()
    await f.open().tick()
    const rows = f.proxy.list()
    const qa = rows.find(row => row.request.targetInstanceId === 'qa')!
    const quality = rows.find(row => row.request.targetInstanceId === 'quality')!
    expect(qa.preflightBlocked).toContain('目标分支已有新提交')
    expect(quality.error).toContain('offline')
    expect(quality.preflightBlocked).toBeUndefined()
    expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'blocked', summary: qa.preflightBlocked })
    expect(f.send.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'query'])
  })

  it('shows the remaining QA block immediately when quality recovers from a draft but its submit goes offline', async () => {
    const f = dispatchFixture()
    await f.start()
    const respond = f.send.getMockImplementation()!
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '5'.repeat(40) }
    f.send.mockImplementation(async request => {
      if (request.targetInstanceId === 'quality') {
        await new Promise<void>(resolve => setImmediate(resolve))
        f.candidate.currentRemoteState = f.binding
        f.candidate.pull.isDraft = true
      }
      return respond(request)
    })
    await f.open().tick()
    const child = (id: string) => f.proxy.list().find(row => row.request.targetInstanceId === id)!
    const qaBlock = child('qa').preflightBlocked
    expect(qaBlock).toContain('目标分支已有新提交')
    expect(child('quality').preflightBlocked).toContain('拉取请求状态、合并冲突')
    expect(latestAssignment(f.read())?.report?.summary).toBe(child('quality').preflightBlocked)

    // Only quality is due for a retry. No later QA poll can repair the parent report.
    const qaName = f.store.keys('process-delegation:out:').find(name =>
      f.store.get<DelegationBinding>(name)?.request.targetInstanceId === 'qa')!
    const retryAt = child('quality').retryAt!
    f.store.set(qaName, { ...child('qa'), retryAt: retryAt + 60_000 })
    f.candidate.pull.isDraft = false
    f.send.mockClear().mockImplementation(async request => {
      if (request.operation === 'submit') throw new Error('offline')
      return respond(request)
    })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(retryAt + 1)
    try {
      await f.open().tick()
      expect(f.send.mock.calls.map(([r]) => [r.targetInstanceId, r.operation])).toEqual([['quality', 'query'], ['quality', 'submit']])
      expect(child('quality').error).toContain('offline')
      expect(child('quality').preflightBlocked).toBeUndefined()
      expect(child('qa').preflightBlocked).toBe(qaBlock)
      expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'blocked', summary: qaBlock })
    } finally { clock.mockRestore() }
  })

  it('replaces a recovered preflight report when the required tools become unavailable', async () => {
    const f = dispatchFixture(['qa'])
    await f.start()
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '5'.repeat(40) }
    await f.open().tick()
    const [pending] = f.proxy.list()
    expect(pending?.preflightBlocked).toContain('目标分支已有新提交')
    expect(latestAssignment(f.read())?.report?.summary).toBe(pending?.preflightBlocked)
    f.candidate.currentRemoteState = f.binding
    f.proxy.narrowCapabilities([], [])
    const clock = vi.spyOn(Date, 'now').mockReturnValue(pending!.retryAt! + 1)
    try {
      await f.open().tick()
      const [row] = f.proxy.list()
      const summary = '部门执行权限已变更，缺少任务所需的工具，尚未提交该部门的任务。'
      expect(row?.error).toContain(summary)
      expect(row?.preflightBlocked).toBeUndefined()
      expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'blocked', summary })
      expect(f.send.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'query'])
    } finally { clock.mockRestore() }
  })

  it('clears the preflight block when a verified query finds the child already running', async () => {
    const f = dispatchFixture(['qa'])
    await f.start()
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '5'.repeat(40) }
    await f.proxy.tick()
    const [pending] = f.proxy.list()
    expect(pending?.preflightBlocked).toContain('目标分支已有新提交')
    const respond = f.send.getMockImplementation()!
    f.send.mockImplementation(async request => ({ ...await respond(request), status: 'running',
      ticketId: 'qa-ticket', assignmentId: 'qa-work', receipts: { [pending!.request.commandId]: 'applied' } }))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(pending!.retryAt! + 1)
    try {
      await f.open().tick()
      expect(f.send.mock.calls.map(([r]) => r.operation)).toEqual(['query', 'query'])
      const [active] = f.proxy.list()
      expect(active?.snapshot?.ticketId).toBe('qa-ticket')
      expect(active?.preflightBlocked).toBeUndefined()
      expect(latestAssignment(f.read())?.report?.summary).not.toContain('目标分支已有新提交')
    } finally { clock.mockRestore() }
  })

  it('never treats a connection error quoting the preflight prefix as a trusted preflight block', async () => {
    const prefix = '拉取请求还没通过检查，暂时不能交给独立测试或质量审核。请核对目标分支、提交、合并冲突、自动检查和研发自测记录后重试。'
    const f = await withRunningPeer('query', prefix + '（private connection detail）')
    await f.open().tick()
    expect(f.peer().preflightBlocked).toBeUndefined()
    const report = latestAssignment(f.read())?.report
    expect(report?.summary).not.toContain(prefix)
    expect(report?.summary).not.toContain('private connection detail')
    expect(report?.state).toBe('waiting')
  })

  async function partialVerification() {
    const f = dispatchFixture()
    await f.start()
    let reads = 0
    f.observeStage.mockImplementation(async query => {
      const candidate = structuredClone(f.candidate)
      if (++reads > 1) candidate.currentRemoteState.currentBaseSha = '5'.repeat(40)
      return { queryDigest: fingerprint(query), sources: [], observation: { candidates: [candidate] } }
    })
    const submitted = new Set<string>()
    f.send.mockImplementation(async request => {
      if (request.operation === 'submit') submitted.add(request.targetInstanceId)
      return { delegationId: request.delegationId, parentTicketId: request.parentTicketId,
        parentAssignmentId: request.parentAssignmentId, childInstanceId: request.targetInstanceId,
        status: submitted.has(request.targetInstanceId) ? 'running' : 'missing', receipts: {} }
    })
    await f.proxy.tick()
    expect(submitted.size).toBe(1)
    return { ...f, reads: () => reads }
  }

  it('keeps a preflight failure visible while the other parallel verifier is running and across retries', async () => {
    const f = await partialVerification()
    const blocked = { state: 'blocked', summary: expect.stringContaining('目标分支已有新提交') }
    await f.open().tick()
    expect(latestAssignment(f.read())?.report).toMatchObject(blocked)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000)
    try {
      await f.open().tick()
      expect(f.reads()).toBe(3)
      expect(latestAssignment(f.read())?.report).toMatchObject(blocked)
      expect(f.send.mock.calls.filter(([r]) => r.operation === 'submit')).toHaveLength(1)
    } finally { clock.mockRestore() }
  })

  it.each(['stopped', 'replacement', 'handoff'])('ignores a stored preflight failure on an inactive peer (%s)', async state => {
    const f = await partialVerification()
    const name = f.store.keys('process-delegation:out:').find(id => !f.store.get<DelegationBinding>(id)?.submitAttempted)!
    const row = f.store.get<DelegationBinding>(name)!
    expect(row.error).toContain('目标分支已有新提交')
    if (state === 'stopped') row.stopped = true
    if (state === 'replacement') row.replacement = { operationId: 'replace' }
    if (state === 'handoff') row.handoff = { stopping: false, superseded: true, reviewId: 'r', evidenceRef: 'e' }
    row.retryAt = Date.now() + 60_000
    f.store.set(name, row)
    await f.open().tick()
    expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'waiting', summary: expect.stringContaining('running') })
    expect(f.send.mock.calls.filter(([r]) => r.operation === 'submit')).toHaveLength(1)
  })

  it('restores a cleared preflight diagnostic even if the next submit encounters the same error', async () => {
    const f = dispatchFixture(['qa'])
    await f.start()
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '5'.repeat(40) }
    await f.open().tick()
    const blocked = latestAssignment(f.read())?.report?.summary
    expect(blocked).toContain('目标分支已有新提交')
    f.engine.report('ticket', { state: 'waiting', summary: '等待再次检查' }, 'executor')
    expect(latestAssignment(f.read())?.report?.state).toBe('waiting')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000)
    try {
      await f.open().tick()
      expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'blocked', summary: blocked })
      expect(f.send.mock.calls.map(([r]) => r.operation)).toEqual(['query', 'query'])
    } finally { clock.mockRestore() }
  })

  it('leaves the assigned author able to correct a draft without dispatching any verifier', async () => {
    const f = dispatchFixture(['dev'])
    f.candidate.pull.isDraft = true
    await f.start()
    expect(f.proxy.list().map(row => row.request.targetInstanceId)).toEqual(['dev'])
    expect(f.observeStage).not.toHaveBeenCalled()
  })
})

describe('F02 · discover the published PR when the coordinator predates development', () => {
  const commit = { repoId: 'shop', baseSha: '1'.repeat(40), headSha: '2'.repeat(40) }
  function afterDevelopment(coordinates = [commit], targets = ['qa', 'quality'], roles?: RoleHints) {
    const f = dispatchFixture(targets, coordinates, roles)
    const ticket = f.read()
    delete ticket.joinBarrier
    f.store.tickets.save(ticket)
    return f
  }

  const rebased = { ...commit, baseSha: '4'.repeat(40) }
  function afterRebase(handoff = rebased) {
    const f = afterDevelopment([handoff])
    f.candidate.pull.baseSha = rebased.baseSha
    f.candidate.currentRemoteState = { ...f.binding, baseSha: rebased.baseSha, currentBaseSha: rebased.baseSha }
    return f
  }

  it('admits both reviewers on the rebased handoff when the PR and live target agree', async () => {
    const f = afterRebase()
    await f.start()
    expect(f.observeStage.mock.calls[0]?.[0].codeCoordinates).toEqual([rebased])
    expect(latestAssignment(f.read())?.verificationCandidates).toEqual([{ ...f.binding, ...rebased, prNumber: 5 }])
    await f.proxy.tick()
    expect(f.send.mock.calls.filter(([request]) => request.operation === 'submit')
      .map(([request]) => request.targetInstanceId).sort()).toEqual(['qa', 'quality'])
  })

  it('distinguishes stale handoff and stale target on retry without repeating identical reports', async () => {
    const handoff = { ...commit }
    const f = afterRebase(handoff)
    await f.start()
    const blocked = latestAssignment(f.read())
    expect(blocked?.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('交接的代码基线或提交版本与拉取请求不一致') })
    expect(blocked?.execution?.revision).toBeGreaterThan(0)
    expect(blocked?.verificationCandidates).toBeUndefined()
    expect(f.proxy.list()).toEqual([])
    await f.start()
    expect(latestAssignment(f.read())?.execution?.revision).toBe(blocked?.execution?.revision)

    handoff.baseSha = rebased.baseSha
    f.candidate.currentRemoteState.currentBaseSha = '5'.repeat(40)
    await f.start()
    expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('目标分支已有新提交') })
    expect(latestAssignment(f.read())?.verificationCandidates).toBeUndefined()
    expect(f.read().joinBarrier).toBeUndefined()
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })

  it('preserves the stale target diagnostic when main advances after rebased admission and before submission', async () => {
    const f = afterRebase()
    await f.start()
    f.candidate.currentRemoteState.currentBaseSha = '5'.repeat(40)
    await f.open().tick()
    expect(f.send.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'query'])
    expect(latestAssignment(f.read())?.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining('目标分支已有新提交') })
  })

  it('updates the preflight reason on a resumed submit when a draft is ready but main advanced', async () => {
    const f = afterRebase()
    await f.start()
    f.candidate.pull.isDraft = true
    await f.open().tick()
    expect(latestAssignment(f.read())?.report?.summary).toContain('拉取请求状态、合并冲突')
    f.candidate.pull.isDraft = false
    f.candidate.currentRemoteState.currentBaseSha = '5'.repeat(40)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000)
    try {
      await f.open().tick()
      expect(f.send.mock.calls.map(([request]) => request.operation)).toEqual(['query', 'query', 'query', 'query'])
      expect(latestAssignment(f.read())?.report?.summary).toContain('目标分支已有新提交')
    } finally { clock.mockRestore() }
  })

  it.each([undefined, 5])('pins the host target against the handoff with PR number %s, then rechecks both submissions', async prNumber => {
    const f = afterDevelopment([{ ...commit, ...(prNumber && { prNumber }) }])
    await f.start()
    expect(f.observeStage.mock.calls[0]?.[0]).toMatchObject({ phase: 'preflight', codeCoordinates: [commit] })
    expect(f.read().joinBarrier).toEqual([f.candidate.target])
    expect(latestAssignment(f.read())?.verificationCandidates).toEqual([{ ...f.binding, prNumber: 5 }])
    expect(f.proxy.list()).toHaveLength(2)
    await f.open().tick()
    expect(f.send.mock.calls.filter(([request]) => request.operation === 'submit')).toHaveLength(2)
    expect(f.observeStage.mock.calls.slice(1).map(([query]) => query.targets)).toEqual([[f.candidate.target], [f.candidate.target]])
  })

  it.each(['draft', 'conflict', 'empty', 'no self-test', 'wrong target', 'wrong PR', 'other SHA', 'other repo', 'no PR', 'ambiguous'])(
    'refuses %s on a later candidate without granting either department a binding', async reason => {
      const coordinates = [{ ...commit, ...(reason === 'wrong PR' && { prNumber: 6 }) }]
      const f = afterDevelopment(coordinates)
      if (reason === 'draft') f.candidate.pull.isDraft = true
      if (reason === 'conflict') f.candidate.pull.mergeable = false
      if (reason === 'empty') f.candidate.pull.changedFiles = 0
      if (reason === 'no self-test') f.candidate.pull.selfTestEvidence = []
      if (reason === 'wrong target') f.candidate.target.qaInstanceId = 'other'
      if (reason === 'other SHA') coordinates[0]!.headSha = '8'.repeat(40)
      if (reason === 'other repo') coordinates[0]!.repoId = 'elsewhere'
      if (reason === 'no PR') f.observation.candidates = []
      if (reason === 'ambiguous') {
        const other = structuredClone(f.candidate)
        other.target.prNumber = other.pull.prNumber = 6
        f.observation.candidates!.push(other)
      }
      await f.start()
      expect(f.observeStage).toHaveBeenCalledOnce()
      expect(f.read().joinBarrier).toBeUndefined()
      expect(latestAssignment(f.read())?.verificationCandidates).toBeUndefined()
      expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
      expect(f.proxy.list()).toEqual([])
      expect(f.send).not.toHaveBeenCalled()
    })

  it('does not authorize an unbound QA assignment on the strength of its name alone', async () => {
    const f = afterDevelopment([], ['qa'])
    await f.start()
    expect(f.observeStage).toHaveBeenCalledOnce()
    expect(f.proxy.list()).toEqual([])
    expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
  })

  it.each(['sj-independent-test', 'sj-quality-reviewer', 'sj-quality-review', 'sj-qa-verifier'])(
    'requires discovery for a trusted %s department even if its identifier is opaque', async roleSkill => {
      const f = dispatchFixture(['dept-1'], [], { roleSkill })
      const ticket = f.read()
      delete ticket.joinBarrier
      f.store.tickets.save(ticket)
      await f.start()
      expect(f.observeStage).toHaveBeenCalledOnce()
      expect(f.proxy.list()).toEqual([])
    })

  it('keeps a draft repair with its authenticated author without issuing a verification binding', async () => {
    const f = afterDevelopment([commit], ['dev'])
    f.candidate.pull.isDraft = true
    await f.start()
    expect(f.observeStage).not.toHaveBeenCalled()
    expect(f.proxy.list().map(row => row.request.targetInstanceId)).toEqual(['dev'])
    expect(latestAssignment(f.read())?.verificationCandidates).toBeUndefined()
    await f.proxy.tick()
    expect(f.send.mock.calls.filter(([r]) => r.operation === 'submit')).toHaveLength(1)
  })

  it.each(['empty', 'unchanged', 'draft', 'valid'])(
    'checks an opaque department ID on a continued assignment with a %s handoff', async scenario => {
      const { key } = await import('../src/core/index.ts')
      const f = afterDevelopment(scenario === 'unchanged' ? [{ ...commit, headSha: commit.baseSha }] : [], ['dept-1'],
        { roleSkills: ['sj-qa-verifier'] })
      f.candidate.target.qaInstanceId = 'dept-1'
      f.candidate.target.authorInstanceId = 'root'
      const ticket = f.read()
      const summary = '已提交开发结果'
      ticket.assignments.unshift({ id: 'local-dev', createdAt: at, acceptanceSpec: f.spec, executionTarget: 'local',
        state: 'ended', endedReason: 'continuedAfterReview', report: { state: 'ready', summary, at },
        resultReviews: [{ at, summary, id: 'local-review', contextRef: 'dev',
          evidenceRef: key('local-result', 'local-dev', 'ready', summary, '') }] })
      f.store.tickets.save(ticket)
      if (scenario === 'draft') f.candidate.pull.isDraft = true
      if (scenario === 'empty') f.observation.candidates = []
      f.observeStage.mockImplementation(async query => ({
        queryDigest: fingerprint(query), sources: query.producers, observation: f.observation,
      }))
      await f.start()
      expect(f.observeStage).toHaveBeenCalledOnce()
      expect(f.observeStage.mock.calls[0]?.[0].producers).toEqual([{ instanceId: 'root', ticketId: 'ticket', assignmentId: 'local-dev' }])
      if (scenario === 'valid') {
        expect(f.read().joinBarrier).toEqual([f.candidate.target])
        expect(f.proxy.list().map(row => row.request.targetInstanceId)).toEqual(['dept-1'])
      } else {
        expect(f.proxy.list()).toEqual([])
        expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
      }
    })

  it('refuses a new QA department that is absent from the original verification assignments', async () => {
    const f = dispatchFixture(['dept-1'], undefined, { roleSkill: 'sj-qa-verifier' })
    await f.start()
    expect(f.observeStage).toHaveBeenCalledOnce()
    expect(f.proxy.list()).toEqual([])
    expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
  })

  it('leaves initial development available before any handoff or publication exists', async () => {
    const f = afterDevelopment([], ['dept-1'])
    await f.start()
    expect(f.observeStage).not.toHaveBeenCalled()
    expect(f.proxy.list().map(row => row.request.targetInstanceId)).toEqual(['dept-1'])
  })

  it.each([
    { roles: { roleSkills: ['sj-qa-verifier'] }, target: 'qaInstanceId' },
    { roles: { roleSkills: ['sj-independent-test'] }, target: 'qaInstanceId' },
    { roles: { roleSkills: ['sj-quality-reviewer'] }, target: 'reviewInstanceId' },
    { roles: { workerSkills: ['general', 'sj-quality-review'] }, target: 'reviewInstanceId' },
    { roles: { role: 'qa' }, target: 'qaInstanceId' },
  ] as const)('R3-01 · checks an opaque verifier with catalog metadata $roles before any handoff', async ({ roles, target }) => {
    const f = afterDevelopment([], ['dept-1'], roles)
    f.candidate.target[target] = 'dept-1'
    f.candidate.pull.isDraft = true
    await f.start()
    expect(f.observeStage).toHaveBeenCalledOnce()
    expect(f.observeStage.mock.calls[0]?.[0].phase).toBe('preflight')
    expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
    expect(f.proxy.list()).toEqual([])
    expect(f.send).not.toHaveBeenCalled()
  })

  it('R3-01 · rechecks an opaque reviewer after recovery before submitting to the child', async () => {
    const f = afterDevelopment([commit], ['dept-1'], { roleSkills: ['sj-quality-reviewer'] })
    f.candidate.target.reviewInstanceId = 'dept-1'
    await f.start()
    expect(f.read().joinBarrier).toEqual([f.candidate.target])
    expect(f.proxy.list()).toHaveLength(1)
    f.candidate.pull.selfTestEvidence = []
    await f.open().tick()
    expect(f.observeStage).toHaveBeenCalledTimes(2)
    expect(f.send.mock.calls.map(([r]) => r.operation)).toEqual(['query'])
    expect(latestAssignment(f.read())?.report?.state).toBe('blocked')
  })

  it.each(['planning', 'design_review'])('R3-09 · starts development after %s before a PR exists', async previous => {
    const f = afterDevelopment([], ['dev'], { roleSkills: ['sj-developer'] })
    const ticket = f.read()
    ticket.assignments.unshift({ id: previous, createdAt: at, executionTarget: previous, acceptanceSpec: f.spec,
      state: 'ended', endedReason: 'continuedAfterReview', report: { state: 'ready', summary: '方案已确认', at } })
    f.store.tickets.save(ticket)
    f.observation.candidates = []
    await f.start()
    expect(f.proxy.list().map(row => row.request.targetInstanceId)).toEqual(['dev'])
    await f.open().tick()
    expect(f.send.mock.calls.filter(([r]) => r.operation === 'submit')).toHaveLength(1)
    expect(f.observeStage).not.toHaveBeenCalled()
    expect(latestAssignment(f.read())?.verificationCandidates).toBeUndefined()
  })
})

describe('F10 · verification rework history', () => {
  it('keeps the reviewer, retires the old QA immediately and returns only the new QA once complete', async () => {
    const f = dispatchFixture()
    await f.start()
    const ticket = f.read()
    const previous = latestAssignment(ticket)!
    previous.endedReason = 'continuedAfterReview'
    previous.state = 'ended'
    ticket.assignments.push({ id: 'again', state: 'running', createdAt: at, acceptanceSpec: f.spec, executionTarget: 'qa' })
    f.store.tickets.save(ticket)
    const rows = f.store.keys('process-delegation:out:')
    const complete = (id: string, assignmentId: string) => {
      const row = f.store.get<import('../src/process-runtime/delegation-executor.ts').DelegationBinding>(id)!
      const { delegationId, parentTicketId, parentAssignmentId, parentDecisionId, targetInstanceId: childInstanceId, taskContext, tools } = row.request
      const ticketId = 'child-' + childInstanceId
      const snapshot: DelegationSnapshot = { delegationId, parentTicketId, parentAssignmentId, childInstanceId,
        ticketId, assignmentId, status: 'completed', receipts: {}, executionStopped: true, help: { sequence: 0, requests: [] },
        lineage: [{ delegationId, parentTicketId, parentAssignmentId, parentDecisionId, parentInstanceId: 'root',
          childTicketId: ticketId, childAssignmentId: assignmentId, childInstanceId, childDecisionId: 'child',
          tools, scope: taskContext!.scope, strength: taskContext!.strength, assignment: taskContext!.assignment }] }
      f.store.set(id, { ...row, snapshot, handoff: { stopping: false, stopped: snapshot, reviewId: 'r', evidenceRef: 'e' } })
    }
    for (const id of rows) complete(id, 'A')
    const active = () => f.open().businessProducers(f.read()).map(p => [p.instanceId, p.assignmentId]).sort()
    expect(active()).toEqual([['quality', 'A']])
    await f.start()
    const current = f.store.keys('process-delegation:out:').find(id => !rows.includes(id))!
    expect(active()).toEqual([['quality', 'A']])
    complete(current, 'B')
    expect(active()).toEqual([['qa', 'B'], ['quality', 'A']])
    expect(f.proxy.list()).toHaveLength(3)
  })
})

describe('C-05b / U-04 · independent jobs and static review', () => {
  it('waits for both roles and persists the default user decision point through a new SQLite reader', async () => {
    const f = fixture(), review = f.candidate.review
    delete f.candidate.review
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('pending')
    f.candidate.review = review
    expect(candidateReview(f.read(), f.candidate, 'merge').review?.reviewMode).toBe('static')
    const waiting = { status: 'verified_waiting_user_confirm', reason: '验证已通过 · 等你确认合并/上线' }
    expect(await f.invoke()).toMatchObject(waiting)
    expect(f.resolve).toThrow(/等你确认/)
    const reopened = new Store(f.path)
    try {
      const ticket = reopened.tickets.get('ticket')!
      expect(ticketStage(ticket)).toMatchObject({ stage: 'person', status: waiting.status })
      expect(ticket.ended).toBeUndefined()
      expect(latestAssignment(ticket)?.resultReviews?.at(-1)?.decision).toBeUndefined()
    } finally { reopened.close() }
    expect(f.executor.stop).not.toHaveBeenCalled()
  })

  it('sends the named reproduction through the real continuation, preserving the review and the QA evidence identity', async () => {
    const f = fixture()
    f.candidate.review = { ...f.candidate.review!, dynamicCases: [
      { id: 'reload', action: '刷新订单页', expected: '订单仍在', reason: '测试替换了存储服务' },
    ] }
    const request = requestDynamicVerification(f.candidate.review)
    expect(await f.invoke()).toMatchObject({ dynamicReviewRequest: request })
    expect(f.prepareReview).toHaveBeenCalledWith('ticket', 'qa', 'parallel', f.review.id, [
      expect.objectContaining({ instanceId: 'qa', evidenceRef: f.candidate.qaReportRef, reason: 'acceptance_gap' }),
    ])
    const next = latestAssignment(f.read())!
    expect(next.executionTarget).toBe('qa')
    expect(next.executionTargets).toBeUndefined()
    expect(next.continuation?.instructions).toContain(request.requestId)
    expect(next.acceptanceSpec).toEqual(f.spec)
    expect(f.executor.start).toHaveBeenCalledOnce()
    const followup = f.stage()
    const refresh = () => f.owner.refresh('ticket', next.id, followup.id)
    const original = f.candidate.review
    f.candidate.review = { ...original, dynamicCases: [] }
    await expect(refresh()).rejects.toThrow(/补测/)
    f.candidate.review = original
    f.candidate.qa = { ...f.candidate.qa!, dynamicEvidence: [
      { requestId: request.requestId, caseId: 'reload', evidenceRef: 'reproduction/1', verdict: 'passed' },
    ] }
    await refresh()
    expect(evaluateStage(f.read())?.status).toBe('verified_waiting_user_confirm')
  })

  it('does not dispatch a reproduction after a newer observation invalidates the candidate during preparation', async () => {
    const f = fixture()
    f.candidate.review = { ...f.candidate.review!, dynamicCases: [
      { id: 'save', reason: '检查保存顺序', action: '连续保存两次', expected: '只有一条记录' },
    ] }
    f.prepareReview.mockImplementationOnce(async () => {
      f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '4'.repeat(40) }
      await f.refresh()
    })
    await expect(f.invoke()).rejects.toThrow(/补测/)
    expect(f.executor.start).not.toHaveBeenCalled()
    expect(f.read().assignments).toHaveLength(1)
  })

  it('rejects an unassigned PR or changed reviewer before saving a supplemental test obligation', async () => {
    const f = fixture(), original = f.candidate.target
    const saved = f.candidate.review!
    f.candidate.review = { ...saved, dynamicCases: [{ id: 'save', reason: '存储', action: '刷新', expected: '已保存' }] }
    for (const patch of [{ prNumber: 6 }, { reviewInstanceId: 'other' }, { isSelfRepo: false }]) {
      f.candidate.target = { ...original, ...patch }
      f.candidate.pull.prNumber = f.candidate.target.prNumber
      await expect(f.refresh()).rejects.toThrow(/原任务/)
      expect(latestAssignment(f.read())!.resultReviews!.at(-1)?.dynamicRequests).toBeUndefined()
    }
    f.candidate.target = original
    f.candidate.review = saved
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('verified_waiting_user_confirm')
  })

  it('does not allow an observer to choose the release target on a ticket with no assigned PR', async () => {
    const f = fixture()
    const ticket = f.read()
    delete ticket.joinBarrier
    f.store.tickets.save(ticket)
    const review = f.stage()
    f.approve()
    await expect(f.owner.beforeRelease('ticket', 'parallel', review.id, 'merge', f.candidate.target,
      async () => f.binding)).rejects.toThrow(/原任务/)
    expect(f.read().ended).toBeUndefined()
  })

  it('requires the observer to identify which QA job produced the verdict after a continuation', async () => {
    const f = fixture()
    f.producers.push({ ...f.producers[0]!, assignmentId: 'old-run' })
    await expect(f.refresh()).rejects.toThrow(/执行记录/)
    f.observeStage.mockImplementationOnce(async query => ({ queryDigest: fingerprint(query), observation: f.observation,
      sources: f.producers.slice(0, 2) }))
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('verified_waiting_user_confirm')
  })

  it.each(['missing real path', 'wrong QA', 'copied self-test', 'copied static', 'missing mandatory', 'wrong tree', 'conflicts',
    'wrong repository', 'missing committed test', 'unapproved self-release'])('rejects %s even when the summary says passed', async reason => {
    const f = fixture(), c = f.candidate
    f.approve(reason !== 'unapproved self-release')
    c.released = { action: 'merge', evidenceRef: 'merge/1', binding: f.binding }
    if (reason === 'missing real path') c.qa = { ...c.qa!, userJourneyEvidence: undefined }
    if (reason === 'wrong QA') c.qa = { ...c.qa!, instanceId: 'quality' }
    if (reason === 'copied self-test') c.qa = { ...c.qa!, evidence: c.pull.selfTestEvidence }
    if (reason === 'copied static') c.review = { ...c.review!, codeEvidence: 'dev/1' }
    if (reason === 'missing mandatory') c.qa = { ...c.qa!, evidence: [] }
    if (reason === 'wrong tree') c.review = { ...c.review!, binding: { ...f.binding, candidateTreeSha: '4'.repeat(40) } }
    if (reason === 'conflicts') c.pull.mergeable = false
    if (reason === 'wrong repository') c.pull.repoId = 'other'
    if (reason === 'missing committed test') c.pull.testsCommitted = false
    if (['conflicts', 'wrong repository', 'missing committed test'].includes(reason)) await expect(f.refresh()).rejects.toThrow()
    else await f.refresh()
    expect(f.resolve).toThrow()
    expect(f.read().ended).toBeUndefined()
    expect(f.executor.stop).not.toHaveBeenCalled()
  })

  it('rejects evidence outside the actual producer set and races with newer inputs', async () => {
    const f = fixture()
    f.observeStage.mockImplementationOnce(async query => ({ queryDigest: fingerprint(query), observation: f.observation,
      sources: [{ ...f.producers[0]!, assignmentId: 'another-job' }] }))
    await expect(f.refresh()).rejects.toThrow(/其他工作/)
    f.observeStage.mockImplementationOnce(async query => {
      f.engine.note('ticket', '新增验收项')
      return { queryDigest: fingerprint(query), observation: f.observation, sources: f.producers }
    })
    await expect(f.refresh()).rejects.toThrow(/已经变化/)
    expect(f.resolve).toThrow(/stale/)
  })

  it('checks independent mandatory evidence for a demo without pretending it merged', async () => {
    const f = fixture('demo_only')
    delete f.observation.candidates
    f.observation.demo = { authorInstanceId: 'dev', qaInstanceId: 'qa', acceptanceSpecDigest: f.spec.acceptanceSpecDigest,
      evidence: [] }
    await f.refresh()
    expect(f.resolve).toThrow(/必验项/)
    f.observation.demo.evidence.push(...f.candidate.qa!.evidence)
    await f.refresh()
    expect(f.resolve().ended?.outcome).toBe('completed')
  })
})

describe('R-08 · live release check', () => {
  it.each(['closed', 'merged'] as const)('does not use the preflight snapshot to merge a %s PR again', async outcome => {
    const f = fixture('merged', true)
    f.approve()
    f.engine.threadClosed({ source: 'github', id: '5' }, outcome, at)
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target,
      async () => f.binding)).rejects.toThrow(/关闭|重复/)
    expect(f.read().ended).toBeUndefined()
    expect(f.executor.stop).not.toHaveBeenCalled()
  })

  it.each(['active', 'queued', 'cancelled'] as const)('refuses a release if the assignment becomes %s during the last branch read', async state => {
    const f = fixture()
    f.approve()
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target, async () => {
      const ticket = f.read(), execution = latestAssignment(ticket)!.execution!
      if (state === 'cancelled') execution.userCancelled = true
      else execution.disposition = state
      f.store.tickets.save(ticket)
      return f.binding
    })).rejects.toThrow(/变化/)
    expect(evaluateStage(f.read())?.status).toBe('stale')
    expect(f.resolve).toThrow()
  })

  it('accepts the exact recorded merge commit, rejects a different tree or a subsequent advance, and never re-merges', async () => {
    const f = fixture()
    f.approve()
    const evidenceRef = 'merge/verified'
    f.candidate.released = { binding: f.binding, action: 'merge', evidenceRef }
    const commit = { sha: '4'.repeat(40), treeSha: f.binding.candidateTreeSha, evidenceRef }
    const remote = { ...f.binding, currentBaseSha: commit.sha }
    f.candidate.currentRemoteState = remote
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('stale')
    for (const patch of [{ treeSha: '5'.repeat(40) }, { evidenceRef: 'other' }, { sha: '6'.repeat(40) }]) {
      f.candidate.mergedCommit = { ...commit, ...patch }
      await f.refresh()
      expect(evaluateStage(f.read())?.status).toBe('stale')
    }
    f.candidate.mergedCommit = commit
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target,
      async () => remote)).rejects.toThrow(/重复/)
    expect(evaluateStage(f.read())?.status).toBe('approved')
    f.candidate.currentRemoteState = { ...remote, currentBaseSha: '7'.repeat(40) }
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('stale')
    expect(f.resolve).toThrow()
  })

  it('checks the merged tree again on deployment and refuses to deploy an already released version twice', async () => {
    const f = fixture('deployed_prod')
    f.approve()
    const evidenceRef = 'merge/5', sha = '4'.repeat(40)
    f.candidate.merge = { approval: { ...f.candidate.explicitReleaseApproval!, action: 'merge' }, evidenceRef }
    const release = (currentBaseSha: string) => f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'deploy', f.candidate.target,
      async () => ({ ...f.binding, currentBaseSha }))
    await expect(release(f.binding.baseSha)).rejects.toThrow(/合并后的提交/)
    f.candidate.mergedCommit = { sha, treeSha: f.binding.candidateTreeSha, evidenceRef }
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: sha }
    await expect(release('5'.repeat(40))).rejects.toThrow(/重新验证/)
    await expect(release(sha)).resolves.toEqual(f.binding)
    f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/1' }
    await expect(release(sha)).rejects.toThrow(/重复/)
    expect(f.resolve().ended?.outcome).toBe('completed')
  })

  it('waits for the other repository to merge its exact tree before deploying either one', async () => {
    const f = fixture('deployed_prod', true)
    f.approve()
    const other = structuredClone(f.candidate)
    other.target.repoId = 'client'
    other.pull.repoId = 'client'
    const binding = { ...f.binding, repoId: 'client' }
    other.currentRemoteState = binding
    other.qa = { ...other.qa!, binding }
    other.review = { ...other.review!, binding }
    other.explicitReleaseApproval = { ...other.explicitReleaseApproval!, binding }
    f.observation.candidates!.push(other)
    const second = { source: 'github-pr', id: 'org/client#5' }
    const ticket = f.engine.bindThread('ticket', second, true)
    ticket.follows!.at(-1)!.repoId = 'client'
    ticket.joinBarrier = [f.candidate.target, other.target]
    f.store.tickets.save(ticket)
    const review = f.stage()
    for (const c of [f.candidate, other]) {
      c.merge = { approval: { ...c.explicitReleaseApproval!, action: 'merge' }, evidenceRef: 'merge/' + c.target.repoId }
    }
    f.engine.threadClosed({ source: 'github', id: '5' }, 'merged', at)
    f.candidate.mergedCommit = { sha: '4'.repeat(40), treeSha: f.binding.candidateTreeSha, evidenceRef: 'merge/shop' }
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: f.candidate.mergedCommit.sha }
    const deploy = () => f.owner.beforeRelease('ticket', 'parallel', review.id, 'deploy', f.candidate.target,
      async () => f.candidate.currentRemoteState)
    await expect(deploy()).rejects.toThrow(/所有拉取请求/)
    other.mergedCommit = { sha: '5'.repeat(40), treeSha: binding.candidateTreeSha, evidenceRef: 'merge/client' }
    other.currentRemoteState = { ...binding, currentBaseSha: other.mergedCommit.sha }
    await expect(deploy()).rejects.toThrow(/所有拉取请求/)
    f.engine.threadClosed(second, 'merged', at)
    await expect(deploy()).resolves.toEqual(f.binding)
  })

  it('blocks a one-commit advance on main after QA, quality review and explicit approval', async () => {
    const f = fixture()
    f.approve()
    const check = (currentBaseSha: string) => f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target,
      async () => ({ ...f.binding, currentBaseSha }))
    await expect(check(f.binding.baseSha)).resolves.toEqual(f.binding)
    await expect(check('4'.repeat(40))).rejects.toThrow(/重新验证/)
    expect(f.read().ended).toBeUndefined()
    expect(evaluateStage(f.read())?.status).toBe('stale')
    f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: '4'.repeat(40) }
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('stale')
    expect(f.resolve).toThrow()
  })

  it('does not count approval as a merge and does not let a worker bypass the review', async () => {
    const f = fixture()
    f.approve()
    await f.refresh()
    expect(f.resolve).toThrow(/合并或上线结果/)
    f.candidate.released = { action: 'merge', binding: f.binding, evidenceRef: 'merge/5' }
    await f.refresh()
    expect(f.resolve().ended?.outcome).toBe('completed')
    expect(f.resolve().ended).toBeDefined()
    expect(f.executor.stop).toHaveBeenCalledOnce()
    const other = fixture()
    expect(other.engine.report('ticket', { state: 'ready', summary: '已通过' }).ended).toBeUndefined()
  })

  it('requires both manual confirmations and the actual production receipt on the same tree', async () => {
    const f = fixture('deployed_prod')
    f.approve()
    f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/1' }
    await f.refresh()
    expect(f.resolve).toThrow(/合并结果/)
    f.candidate.merge = { approval: { ...f.candidate.explicitReleaseApproval!, action: 'merge' }, evidenceRef: 'merge/5' }
    await f.refresh()
    expect(f.resolve().ended).toBeDefined()
  })
})

describe('P0-03 · the release owner checks independent evidence and user consent separately', () => {
  it.each(['repoId', 'baseRef', 'baseSha', 'headSha', 'candidateTreeSha', 'acceptanceSpecDigest'] as const)(
    'rejects a changed %s on the live gate receipt, remote observation or approval', async field => {
      const f = fixture()
      f.approve()
      const change = { [field]: field === 'repoId' || field === 'baseRef' ? 'other' : 'a'.repeat(f.binding[field].length) }
      const release = (remote: () => Promise<typeof f.binding>) =>
        f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target, remote)
      await expect(release(async () => {
        const ticket = f.read(), record = latestAssignment(ticket)!.resultReviews!.at(-1)!.verification!
        expect(record.verifiedGateReceipts).toMatchObject([{ ...f.binding, prNumber: 5, verified: true }])
        record.verifiedGateReceipts = [{ ...record.verifiedGateReceipts![0]!, ...change }]
        f.store.tickets.save(ticket)
        return f.binding
      })).rejects.toThrow(/通过记录/)
      await expect(release(async () => ({ ...f.binding, ...change }))).rejects.toThrow(/重新验证/)
      f.candidate.explicitReleaseApproval = { ...f.candidate.explicitReleaseApproval!, binding: { ...f.binding, ...change } }
      await expect(release(async () => f.binding)).rejects.toThrow(/等你确认/)
      f.approve()
      await expect(release(async () => f.binding)).resolves.toEqual(f.binding)
    })

  it('R9-01 · rechecks the saved file status after reading the live branch before a merge', async () => {
    const f = fixture()
    f.approve()
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target, async () => {
      const ticket = f.read(), record = latestAssignment(ticket)!.resultReviews![0]!.verification!
      const saved = record.observation.candidates![0]!
      saved.pull.changedFilePaths = [{ filename: 'src/cart.ts', status: 'pending' }, 'tests/cart.spec.ts']
      f.store.tickets.save(ticket)
      return f.binding
    })).rejects.toThrow(/改动文件清单不完整/)
  })

  it('cannot replace missing gate evidence with an approval, or consent with a successful gate', async () => {
    const f = fixture()
    await f.refresh()
    expect(latestAssignment(f.read())!.resultReviews![0]!.verification?.verifiedGateReceipts).toHaveLength(1)
    expect(evaluateStage(f.read())?.status).toBe('verified_waiting_user_confirm')
    f.approve()
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target, async () => {
      const ticket = f.read()
      delete latestAssignment(ticket)!.resultReviews![0]!.verification!.verifiedGateReceipts
      f.store.tickets.save(ticket)
      return f.binding
    })).rejects.toThrow(/通过记录/)
    delete f.candidate.qa
    await f.refresh()
    expect(latestAssignment(f.read())!.resultReviews![0]!.verification?.verifiedGateReceipts).toEqual([])
    expect(f.resolve).toThrow()
  })
})

describe('P0-07 · check deployed assets against the build during real release review', () => {
  function assets(merged = true) {
    const f = fixture('deployed_prod')
    f.approve()
    const { repoId, baseSha, headSha, candidateTreeSha } = f.binding
    const profile = { projectId: 'shop', environment: 'production', branch: 'main', repoId, baseSha, headSha,
      changedFiles: ['src/shop.css', 'src/shop.js'] }
    const build = { projectId: profile.projectId, environment: profile.environment, repoId, baseSha, headSha,
      files: profile.changedFiles.map((source, index) => ({ source, path: 'public/' + source, sha256: String(index + 1).repeat(64) })) }
    const deployed = structuredClone(build)
    const sha = '4'.repeat(40), evidenceRef = 'merge/5'
    const recordMerge = () => {
      f.candidate.merge = { approval: { ...f.candidate.explicitReleaseApproval!, action: 'merge' }, evidenceRef }
      f.candidate.mergedCommit = { sha, treeSha: candidateTreeSha, evidenceRef }
      f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: sha }
    }
    if (merged) recordMerge()
    const release = () => f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'deploy', f.candidate.target,
      async () => f.candidate.currentRemoteState)
    return { ...f, build, deployed, profile, release, recordMerge }
  }

  it.each([
    { reason: 'missing', paths: undefined },
    { reason: 'empty', paths: [] },
    { reason: 'truncated', paths: ['src/cart.ts'] },
    { reason: 'duplicate', paths: ['src/cart.ts', { filename: 'src/cart.ts' }] },
    { reason: 'GitHub rename', paths: [{ filename: 'src/cart.ts', previous_filename: 'src/old.ts' }] },
    { reason: 'rename', paths: [{ newPath: 'src/cart.ts', oldPath: 'src/old.ts' }] },
    { reason: 'duplicate destination', paths: ['src/cart.ts', { oldPath: 'src/old.ts', newPath: 'src/cart.ts' }] },
    { reason: 'missing rename origin', paths: [{ filename: 'src/cart.ts', status: 'renamed' }, 'tests/cart.ts'] },
    { reason: 'mixed rename keys', paths: [{ filename: 'src/cart.ts', oldPath: 'src/banner.css', newPath: 'src/cart.ts' }, 'tests/cart.ts'] },
    { reason: 'invalid path', paths: ['src/cart.ts', '../tests/cart.ts'] },
  ])('R4-02 rejects a $reason diff before and after deployment even with complete project snapshots', async ({ paths }) => {
    const f = assets()
    if (paths?.some(path => typeof path !== 'string')) delete f.candidate.pull.renamedFiles
    Object.assign(f.candidate.pull, { changedFilePaths: paths })
    f.candidate.projectProfile = f.profile
    f.candidate.assetManifest = { build: f.build, deployed: f.deployed }
    const remote = vi.fn(async () => f.candidate.currentRemoteState)
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'deploy', f.candidate.target, remote))
      .rejects.toThrow(/改动文件清单/)
    expect(remote).not.toHaveBeenCalled()
    f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/5' }
    await expect(f.refresh()).rejects.toThrow(/改动文件清单/)
    expect(f.resolve).toThrow()
    expect(f.read().ended).toBeUndefined()
  })

  it.each(['pending', 'unknown', '', 'queued', 'renamed ', 'deleted'])(
    'R9-01 · zero renames cannot excuse an invalid file status %j during deployment or verification', async status => {
      const f = assets()
      const invalid = [{ filename: 'src/shop.css', status }, 'src/shop.js']
      f.candidate.pull.renamedFiles = 0
      f.candidate.pull.changedFilePaths = f.profile.changedFiles
      f.candidate.assetManifest = { build: f.build, deployed: f.deployed }
      f.candidate.changedFilePaths = invalid
      const remote = vi.fn(async () => f.candidate.currentRemoteState)
      await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'deploy', f.candidate.target, remote))
        .rejects.toThrow(/改动文件清单不完整/)
      expect(remote).not.toHaveBeenCalled()

      delete f.candidate.changedFilePaths
      await expect(f.release()).resolves.toEqual(f.binding)
      f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/5' }
      f.candidate.pull.changedFilePaths = invalid
      await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
      f.candidate.pull.changedFilePaths = f.profile.changedFiles
      await f.refresh()
      const ticket = f.read(), assignment = latestAssignment(ticket)!
      expect(() => f.owner.verify(ticket, assignment)).not.toThrow()
      const saved = assignment.resultReviews!.at(-1)!.verification!.observation.candidates![0]!
      saved.pull.changedFilePaths = invalid
      expect(() => f.owner.verify(ticket, assignment)).toThrow(/改动文件清单不完整/)
    })

  it.each(['pr_ready', 'merged', 'deployed_prod'] as const)(
    'R4-02 validates each supplied list independently for %s', async milestone => {
      const f = fixture(milestone)
      const complete = ['src/order.ts', 'tests/order.ts']
      f.candidate.changedFilePaths = [complete[0]!]
      await expect(f.refresh()).rejects.toThrow(/改动文件清单/)
      f.candidate.changedFilePaths = complete
      f.candidate.pull.changedFilePaths = [complete[1]!]
      await expect(f.refresh()).rejects.toThrow(/改动文件清单/)
      delete f.candidate.pull.changedFilePaths
      await f.refresh()
      expect(evaluateStage(f.read())?.status).toBe(milestone === 'pr_ready' ? 'approved' : 'verified_waiting_user_confirm')
      delete f.candidate.changedFilePaths
      await expect(f.refresh()).rejects.toThrow(/改动文件清单/)
      expect(evaluateStage(f.read())?.status).toBe('stale')
    })

  it('R7-02 · only a complete source can account for a renamed static file before approval', async () => {
    const f = assets()
    delete f.candidate.pull.renamedFiles
    const changed = { filename: 'src/banner.txt', previous_filename: 'src/banner.css', status: 'renamed' }
    const test = 'tests/banner.ts'
    f.candidate.pull.changedFilePaths = [changed, test]
    f.candidate.changedFilePaths = [changed.filename, { filename: test, status: 'added' }]
    await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
    f.candidate.pull.changedFilePaths = [changed, { filename: test, status: 'added' }]
    await expect(f.release()).rejects.toThrow(/构建的静态文件/)
    f.candidate.assetManifest = { build: { ...f.build, files: [
      { source: changed.previous_filename, path: 'dist/banner.css', sha256: null },
    ] } }
    await expect(f.release()).resolves.toEqual(f.binding)
  })

  it('R7-05 · a second review cannot reverse a proven rename while retaining the same expanded paths', async () => {
    const f = fixture('merged')
    const oldPath = 'src/cart.ts', newPath = 'src/basket.ts'
    f.candidate.pull.renamedFiles = 1
    f.candidate.pull.changedFilePaths = [{ oldPath, newPath, status: 'renamed' }, 'tests/cart.spec.ts']
    await f.refresh()
    f.candidate.pull.changedFilePaths = [{ oldPath: newPath, newPath: oldPath }, 'tests/cart.spec.ts']
    await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
    expect(evaluateStage(f.read())?.status).toBe('stale')
  })

  it.each(['dual-conflict', 'dual-reverse'])('R8-05 · %s blocks a release even if the renamed asset is accounted for', async order => {
    const f = assets()
    const filename = 'src/banner.txt', previous_filename = 'src/banner.css', test = 'tests/banner.ts'
    const rename = [{ filename, previous_filename }, test]
    const conflicting = [{ filename, status: 'modified' }, test]
    f.candidate.pull.renamedFiles = 1
    f.candidate.assetManifest = { build: { ...f.build, files: [
      { source: previous_filename, path: 'dist/banner.css', sha256: null },
    ] } }
    f.candidate.changedFilePaths = order === 'dual-conflict' ? rename : conflicting
    f.candidate.pull.changedFilePaths = order === 'dual-conflict' ? conflicting : rename
    await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
    const companion = [{ filename }, test]
    if (order === 'dual-conflict') f.candidate.pull.changedFilePaths = companion
    else f.candidate.changedFilePaths = companion
    await expect(f.release()).resolves.toEqual(f.binding)
    f.candidate.changedFilePaths = conflicting
    f.candidate.pull.changedFilePaths = rename
    await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
  })

  it('R4-02 accepts expanded paths and requires the original static file of a rename to be checked', async () => {
    const f = assets()
    const oldPath = 'src/banner.css', newPath = 'src/banner.txt'
    f.candidate.pull.renamedFiles = 1
    f.candidate.pull.changedFilePaths = [{ oldPath, newPath }, 'tests/banner.ts']
    await expect(f.release()).rejects.toThrow(/构建的静态文件/)
    const build = { ...f.build, files: [{ source: oldPath, path: 'dist/banner.css', sha256: null }] }
    f.candidate.assetManifest = { build }
    await expect(f.release()).resolves.toEqual(f.binding)
    f.candidate.pull.changedFilePaths = [oldPath, newPath, 'tests/banner.ts']
    f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/5' }
    f.candidate.assetManifest.deployed = structuredClone(build)
    await f.refresh()
    const ticket = f.read(), assignment = latestAssignment(ticket)!
    const saved = assignment.resultReviews!.at(-1)!.verification!.observation.candidates![0]!
    saved.pull.changedFilePaths = [newPath]
    expect(() => f.owner.verify(ticket, assignment)).toThrow()
    expect(f.resolve().ended?.outcome).toBe('completed')
  })

  it.each(['qa', 'preview', 'prod', 'Production', 'production-west'])(
    'R4-03 and R4-05 reject %s even when both profiles and all snapshots agree', async environment => {
      const f = assets()
      const ticket = f.read()
      ticket.projectProfile = f.candidate.projectProfile = { ...f.profile, environment }
      f.store.tickets.save(ticket)
      const review = f.stage()
      f.candidate.pull.changedFilePaths = f.profile.changedFiles
      f.candidate.assetManifest = { build: { ...f.build, environment } }
      const remote = vi.fn(async () => f.candidate.currentRemoteState)
      await expect(f.owner.beforeRelease(ticket.id, 'parallel', review.id, 'deploy', f.candidate.target, remote))
        .rejects.toThrow(/生产环境/)
      expect(remote).not.toHaveBeenCalled()
      f.candidate.assetManifest.deployed = { ...f.deployed, environment }
      f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/5' }
      await expect(f.owner.refresh(ticket.id, 'parallel', review.id)).rejects.toThrow(/生产环境/)
    })

  it.each(['build', 'deployed'] as const)('R4-05 checks the %s environment without trusting a default from the snapshot', async part => {
    const f = assets()
    f.candidate.pull.changedFilePaths = f.profile.changedFiles
    const build = { ...f.build, environment: 'qa' }
    f.candidate.assetManifest = part === 'build' ? { build } : { build: f.build, deployed: { ...f.deployed, environment: 'qa' } }
    await expect(f.release()).rejects.toThrow(/静态文件/)
    f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/5' }
    if (part === 'build') f.candidate.assetManifest.deployed = structuredClone(build)
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    expect(f.resolve).toThrow()
  })

  it('R4-05 requires production for a deploy request even when the original milestone was merge', async () => {
    const f = fixture('merged')
    f.candidate.projectProfile = { projectId: 'shop', environment: 'qa' }
    await f.refresh()
    const remote = vi.fn(async () => f.binding)
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'deploy', f.candidate.target, remote))
      .rejects.toThrow(/生产环境/)
    expect(remote).not.toHaveBeenCalled()
  })

  it('R4-03 rejects a nonproduction target even when no assets were touched', async () => {
    const f = assets()
    f.candidate.projectProfile = { projectId: 'shop', environment: 'qa' }
    await expect(f.release()).rejects.toThrow(/生产环境/)
    await expect(f.refresh()).rejects.toThrow(/生产环境/)
    f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/5' }
    await expect(f.refresh()).rejects.toThrow(/生产环境/)
  })

  it('R3-10 completes a merge that changes JS and CSS without asking for a production deployment', async () => {
    const f = fixture('merged')
    f.candidate.pull.changedFilePaths = ['src/shop.js', 'src/shop.css']
    f.approve()
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target,
      async () => f.binding)).resolves.toEqual(f.binding)
    f.candidate.released = { action: 'merge', binding: f.binding, evidenceRef: 'merge/5' }
    await f.refresh()
    expect(f.resolve().ended?.outcome).toBe('completed')
  })

  it('P0-DELTA-1 separates merge, deployment preflight, and live production checks on the same candidate', async () => {
    const f = assets(false)
    delete f.candidate.pull.changedFilePaths
    f.candidate.changedFilePaths = f.profile.changedFiles
    f.candidate.explicitReleaseApproval = { binding: f.binding, manual: true, userId: 'user', action: 'merge' }
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target,
      async () => f.binding)).resolves.toEqual(f.binding)
    f.recordMerge()
    f.approve()
    await f.refresh()
    await expect(f.release()).rejects.toThrow(/构建的静态文件清单/)
    f.candidate.assetManifest = { build: f.build }
    await expect(f.release()).resolves.toEqual(f.binding)

    const released = { action: 'deploy' as const, binding: f.binding, evidenceRef: 'deploy/5' }
    // A stored pre-deploy observation cannot prove a deployment even with a release record.
    const ticket = f.read(), assignment = latestAssignment(ticket)!
    assignment.resultReviews!.at(-1)!.verification!.observation.candidates![0]!.released = released
    expect(() => f.owner.verify(ticket, assignment)).toThrow(/静态文件/)
    f.candidate.released = released
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    f.candidate.assetManifest.deployed = { ...f.deployed, environment: 'preview' }
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    f.deployed.files[0]!.sha256 = 'f'.repeat(64)
    f.candidate.assetManifest.deployed = f.deployed
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    expect(f.resolve).toThrow()
    f.candidate.assetManifest.deployed = structuredClone(f.build)
    await f.refresh()
    const current = f.read()
    expect(() => f.owner.verify(current, latestAssignment(current)!)).not.toThrow()
    expect(f.resolve().ended?.outcome).toBe('completed')
  })

  it.each(['preview', 'staging', 'dev', 'test'])('R3-05 rejects matching %s snapshots even on a pinned profile', async environment => {
    const f = assets()
    const ticket = f.read()
    ticket.projectProfile = { ...f.profile, environment }
    f.store.tickets.save(ticket)
    const review = f.stage()
    f.candidate.assetManifest = { build: { ...f.build, environment }, deployed: { ...f.deployed, environment } }
    f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/1' }
    await expect(f.owner.refresh(ticket.id, 'parallel', review.id)).rejects.toThrow(/静态文件/)
  })

  it.each(['fixed', 'observed'])('R3-05 never substitutes %s profile snapshots for live production observations', async source => {
    const f = assets()
    const profile = { ...f.profile, assetSnapshots: { build: f.build, deployed: f.deployed } }
    if (source === 'fixed') {
      const ticket = f.read()
      ticket.projectProfile = profile
      f.store.tickets.save(ticket)
    } else f.candidate.projectProfile = profile
    const review = f.stage()
    const refresh = () => f.owner.refresh('ticket', 'parallel', review.id)
    f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/1' }
    await expect(refresh()).rejects.toThrow(/静态文件/)
    f.candidate.assetManifest = { build: f.build }
    await expect(refresh()).rejects.toThrow(/静态文件/)
    f.candidate.assetManifest.deployed = structuredClone(f.deployed)
    await refresh()
    expect(evaluateStage(f.read())?.status).toBe('approved')
  })

  it.each(['src/client/text.ts', 'frontend/src/main.ts', 'web/entry.mts', 'ui/widget.cts'])(
    'R3-06 requires the output of %s from deployment preflight onward', async source => {
      const f = assets()
      f.candidate.pull.changedFilePaths = [source, 'src/cart.ts']
      await f.refresh()
      await expect(f.release()).rejects.toThrow(/静态文件/)
      const file = { source, path: 'dist/main.js', sha256: 'a'.repeat(64) }
      const build = { ...f.build, files: [file] }
      f.candidate.assetManifest = { build: { ...build, files: [{ ...file, source: 'src/cart.ts' }] } }
      await expect(f.refresh()).rejects.toThrow(/静态文件/)
      f.candidate.assetManifest = { build }
      await expect(f.release()).resolves.toEqual(f.binding)
      f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/1' }
      await expect(f.refresh()).rejects.toThrow(/静态文件/)
      f.candidate.assetManifest.deployed = structuredClone(build)
      await f.refresh()
      expect(f.resolve().ended?.outcome).toBe('completed')
    })

  it('R3-06 excludes client tests and type declarations from deployment checks', async () => {
    const f = assets()
    delete f.candidate.pull.changedFilePaths
    f.candidate.changedFilePaths = ['src/client/text.spec.ts', 'frontend/main.test.ts', 'ui/widget.d.ts', 'server/start.ts']
    f.candidate.pull.changedFiles = f.candidate.changedFilePaths.length
    await expect(f.release()).resolves.toEqual(f.binding)
    f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/1' }
    await f.refresh()
    expect(f.resolve().ended?.outcome).toBe('completed')
  })

  it.each(['pr_ready', 'merged'] as const)('R3-10 validates optional snapshots before %s', async milestone => {
    const f = fixture(milestone), { build, deployed, profile } = assets()
    delete f.candidate.pull.changedFilePaths
    f.candidate.changedFilePaths = profile.changedFiles
    f.candidate.assetManifest = { build: { ...build, files: build.files.slice(1) } }
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    f.candidate.assetManifest = { build: { ...build, headSha: 'f'.repeat(40) } }
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    deployed.files[0]!.sha256 = 'f'.repeat(64)
    f.candidate.assetManifest = { build, deployed }
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    f.candidate.assetManifest = { build }
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe(milestone === 'pr_ready' ? 'approved' : 'verified_waiting_user_confirm')
  })

  it.each([0, 1])('rejects stale hashes before release and again at completion for file %i', async index => {
    const f = assets()
    f.candidate.projectProfile = f.profile
    f.candidate.assetManifest = { build: f.build, deployed: f.deployed }
    await expect(f.release()).resolves.toEqual(f.binding)
    f.deployed.files[index]!.sha256 = 'f'.repeat(64)
    await expect(f.release()).rejects.toThrow(/静态文件/)
    f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/1' }
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    expect(f.resolve).toThrow()
    expect(f.read().ended).toBeUndefined()
    f.deployed.files[index]!.sha256 = f.build.files[index]!.sha256
    await f.refresh()
    expect(f.resolve().ended?.outcome).toBe('completed')
  })

  it('checks project snapshots even without a separate candidate manifest and rejects conflicting observations', async () => {
    const f = assets()
    f.candidate.projectProfile = { ...f.profile, assetSnapshots: { build: f.build, deployed: f.deployed } }
    f.deployed.files.pop()
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    f.deployed.files.push({ ...f.build.files[1]! })
    const other = structuredClone(f.build)
    other.files[0]!.sha256 = 'e'.repeat(64)
    f.candidate.assetManifest = { build: other, deployed: other }
    await expect(f.release()).rejects.toThrow(/静态文件/)
    delete f.candidate.assetManifest
    await expect(f.release()).resolves.toEqual(f.binding)
  })

  it('rejects missing deployed files and cross-candidate snapshots even after an approved deployment', async () => {
    const f = assets()
    f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'deploy/1' }
    f.candidate.projectProfile = f.profile
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    f.candidate.assetManifest = { build: f.build, deployed: { ...f.deployed, headSha: 'f'.repeat(40) } }
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    expect(f.resolve).toThrow()
  })

  it.each(['css', 'js', 'mjs', 'tsx', 'html', 'svg', 'png', 'webp', 'woff', 'woff2'])(
    'F04 requires build and deployment observations for a changed .%s even without a profile', async extension => {
      const f = assets()
      const changedFilePaths = ['src/app.' + extension, 'tests/regression.ts']
      f.candidate.pull.changedFilePaths = changedFilePaths
      await expect(f.release()).rejects.toThrow('请先提供本次构建的静态文件清单。')
      delete f.candidate.pull.changedFilePaths
      f.candidate.changedFilePaths = changedFilePaths
      f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/1' }
      await expect(f.refresh()).rejects.toThrow('请先提供构建和发布后的静态文件清单。')
      expect(f.resolve).toThrow()
    })

  it('F04 verifies old and new paths including component sources and refuses partial or stale snapshots', async () => {
    const f = assets()
    f.candidate.pull.renamedFiles = 1
    f.candidate.pull.changedFilePaths = [{ previous_filename: 'src/old.css', filename: 'src/app.tsx' }, 'tests/save.ts']
    f.candidate.changedFilePaths = ['src/app.tsx', 'tests/save.ts']
    const asset = { source: 'src/app.tsx', path: 'public/bundle.js', sha256: 'a'.repeat(64) }
    const build = { ...f.build, files: [{ source: 'src/old.css', path: 'public/old.css', sha256: null }, asset] }
    const deployed = structuredClone(build)
    f.candidate.assetManifest = { build, deployed }
    await expect(f.release()).resolves.toEqual(f.binding)
    deployed.files[1]!.sha256 = 'b'.repeat(64)
    await expect(f.release()).rejects.toThrow(/静态文件/)
    for (const index of [0, 1]) {
      const partial = { ...build, files: [build.files[index]!] }
      f.candidate.assetManifest = { build: partial, deployed: partial }
      await expect(f.release()).rejects.toThrow(/静态文件/)
    }
    f.candidate.projectProfile = { ...f.profile, changedFiles: ['tests/save.ts'] }
    f.candidate.assetManifest = { build: { ...build, files: [] }, deployed: { ...build, files: [] } }
    await expect(f.release()).rejects.toThrow(/静态文件/)
  })

  it('F04 keeps a backend-only release open to approval, and enforces an explicit project manifest', async () => {
    const f = assets()
    f.candidate.changedFilePaths = ['src/cart.ts', 'tests/cart.spec.ts']
    await expect(f.release()).resolves.toEqual(f.binding)
    f.candidate.projectProfile = { projectId: 'shop', assetManifest: ['assets/logo.svg'] }
    await expect(f.release()).rejects.toThrow('请先提供本次构建的静态文件清单。')
  })

  it('F04 checks both sides of a static rename but does not require deployment to submit a PR', async () => {
    const f = fixture('pr_ready')
    f.candidate.pull.renamedFiles = 1
    delete f.candidate.pull.changedFilePaths
    f.candidate.changedFilePaths = [{ oldPath: 'src/previous.SVG', newPath: 'src/renamed.txt' }, 'tests/save.ts']
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('approved')
    expect(evaluateStage(f.read(), 'merge', f.candidate.target)?.status).toBe('failed')
    f.candidate.projectProfile = { projectId: 'shop', assetManifest: ['src/previous.SVG'] }
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('approved')
    const g = assets()
    g.candidate.pull.renamedFiles = 1
    delete g.candidate.pull.changedFilePaths
    g.candidate.changedFilePaths = f.candidate.changedFilePaths
    await expect(g.release()).rejects.toThrow(/静态文件/)
  })

  it('F04 permits build-only PR and deploy preflight evidence but requires the live files after release', async () => {
    const f = fixture('pr_ready'), g = assets()
    f.candidate.pull.changedFilePaths = g.candidate.pull.changedFilePaths = g.profile.changedFiles
    f.candidate.assetManifest = g.candidate.assetManifest = { build: g.build }
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('approved')
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target,
      async () => f.binding)).rejects.toThrow(/授权/)
    await expect(g.release()).resolves.toEqual(g.binding)
    g.candidate.released = { action: 'deploy', binding: g.binding, evidenceRef: 'deploy/1' }
    await expect(g.refresh()).rejects.toThrow('请先提供构建和发布后的静态文件清单。')
  })
})

describe('F12 · independent approvals on one multi-PR review', () => {
  function pair(action: 'merge' | 'deploy', sameRepo = false) {
    const f = fixture(action === 'merge' ? 'merged' : 'deployed_prod')
    const first = f.candidate, second = structuredClone(first)
    const repoId = sameRepo ? f.binding.repoId : 'client', prNumber = sameRepo ? 6 : 5
    const binding = { ...f.binding, repoId, headSha: '8'.repeat(40), candidateTreeSha: '9'.repeat(40) }
    Object.assign(second.target, { repoId, prNumber })
    Object.assign(second.pull, binding, { prNumber })
    second.currentRemoteState = binding
    second.qa = { ...second.qa!, binding }
    second.review = { ...second.review!, binding }
    f.observation.candidates!.push(second)
    const ticket = f.read()
    ticket.joinBarrier = [first.target, second.target]
    f.store.tickets.save(ticket)
    const review = f.stage()
    const approve = (candidate: CandidateObservation) => {
      candidate.explicitReleaseApproval = { binding: candidate.qa!.binding, userId: 'user', manual: true, action }
    }
    const release = (candidate: CandidateObservation) => f.owner.beforeRelease(ticket.id, 'parallel', review.id, action,
      candidate.target, async () => candidate.currentRemoteState)
    if (action === 'deploy') for (const [index, candidate] of [first, second].entries()) {
      const evidenceRef = 'merge/' + index, sha = String(index + 4).repeat(40)
      const binding = candidate.qa!.binding
      candidate.merge = { approval: { binding, userId: 'user', manual: true, action: 'merge' }, evidenceRef }
      candidate.mergedCommit = { sha, treeSha: binding.candidateTreeSha, evidenceRef }
      candidate.currentRemoteState = { ...binding, currentBaseSha: sha }
    }
    return { ...f, first, second, release, approve, review }
  }

  it.each(['merge', 'deploy'] as const)('allows sequential %s confirmations, then requires both actual results', async action => {
    const f = pair(action)
    f.approve(f.first)
    await expect(f.release(f.first)).resolves.toEqual(f.binding)
    expect(evaluateStage(f.read())?.status).not.toBe('approved')
    await expect(f.release(f.second)).rejects.toThrow(/等你确认/)
    f.second.explicitReleaseApproval = f.first.explicitReleaseApproval
    await expect(f.release(f.second)).rejects.toThrow(/等你确认/)
    f.first.released = { binding: f.binding, action, evidenceRef: action + '/shop' }
    f.approve(f.second)
    await expect(f.release(f.second)).resolves.toEqual(f.second.qa!.binding)
    await expect(f.release(f.first)).rejects.toThrow(/重复/)
    expect(evaluateStage(f.read())?.status).not.toBe('approved')
    f.second.released = { binding: f.second.qa!.binding, action, evidenceRef: action + '/client' }
    await f.owner.refresh('ticket', 'parallel', f.review.id)
    expect(evaluateStage(f.read())?.status).toBe('approved')
  })

  it('matches the PR number within one repository and still checks the peer gate before each merge', async () => {
    const f = pair('merge', true)
    f.approve(f.second)
    await expect(f.release(f.second)).resolves.toEqual(f.second.qa!.binding)
    await expect(f.release(f.first)).rejects.toThrow(/等你确认/)
    f.first.currentRemoteState = { ...f.binding, currentBaseSha: 'f'.repeat(40) }
    await expect(f.release(f.second)).rejects.toThrow()
    f.first.currentRemoteState = f.binding
    delete f.first.review
    await expect(f.release(f.second)).rejects.toThrow()
  })

  it('requires the exact PR number when two candidates have identical repository and Git bindings', async () => {
    const f = pair('merge', true)
    Object.assign(f.second.pull, f.binding)
    f.second.currentRemoteState = f.binding
    f.second.qa = { ...f.second.qa!, binding: f.binding }
    f.second.review = { ...f.second.review!, binding: f.binding }
    f.approve(f.first)
    f.second.explicitReleaseApproval = f.first.explicitReleaseApproval
    await expect(f.release(f.second)).rejects.toThrow(/等你确认/)
    f.second.explicitReleaseApproval = { ...f.first.explicitReleaseApproval!, prNumber: f.first.target.prNumber }
    await expect(f.release(f.second)).rejects.toThrow(/等你确认/)
    f.second.explicitReleaseApproval = { ...f.first.explicitReleaseApproval!, prNumber: f.second.target.prNumber }
    await expect(f.release(f.second)).resolves.toEqual(f.binding)
    await expect(f.release(f.first)).rejects.toThrow(/等你确认/)
  })
})

describe('persistent review fences', () => {
  it('refreshes the same pending review after its actual bound PR merges, without reusing pre-merge evidence', async () => {
    const f = fixture('merged', true)
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('verified_waiting_user_confirm')
    f.approve()
    f.candidate.released = { action: 'merge', binding: f.binding, evidenceRef: 'merge/5' }
    await f.refresh()
    expect(f.resolve).toThrow(/合并/)
    f.engine.threadClosed({ source: 'github', id: '5' }, 'merged', at)
    expect(f.read().ended).toBeUndefined()
    expect(f.resolve).toThrow(/验证/)
    await f.refresh()
    expect(f.resolve().ended?.outcome).toBe('merged')
  })

  it('refuses to erase the static request through an empty intermediate response', async () => {
    const f = fixture()
    f.candidate.review = { ...f.candidate.review!, dynamicCases: [{ id: 'real', reason: '模拟', action: '刷新', expected: '已保存' }] }
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('dynamic_verification_required')
    f.observation.candidates = []
    await f.refresh()
    f.candidate.review = { ...f.candidate.review, dynamicCases: [] }
    f.observation.candidates = [f.candidate]
    await expect(f.refresh()).rejects.toThrow(/补测/)
    expect(f.resolve).toThrow()
  })

  it('revokes an earlier positive observation before a failed refresh and rejects replay', async () => {
    const f = fixture()
    f.approve()
    f.candidate.released = { action: 'merge', evidenceRef: 'merge/5', binding: f.binding }
    await f.refresh()
    expect(evaluateStage(f.read())?.status).toBe('approved')
    f.observeStage.mockRejectedValueOnce(new Error('offline'))
    await expect(f.refresh()).rejects.toThrow(/offline/)
    expect(f.resolve).toThrow(/失效/)
    expect(f.read().ended).toBeUndefined()
  })

  it('prevents approval of the prior review even after a later instruction was read', async () => {
    const f = fixture()
    f.approve()
    await f.refresh()
    f.engine.note('ticket', '请增加一项验证')
    f.engine.inputsDelivered('ticket', 'parallel', f.read().undelivered)
    expect(f.read().undelivered).toEqual([])
    await expect(f.owner.beforeRelease('ticket', 'parallel', f.review.id, 'merge', f.candidate.target,
      async () => f.binding)).rejects.toThrow(/变化/)
  })
})

describe('PR #83 · 3-level coordinator preflight, ancestor joinBarrier pinning, and pr_ready completion', () => {
  it('allows a delegated coordinator on pr_ready to pass preflight, run qa||quality, and complete with PR still open while refusing release', async () => {
    const f = dispatchFixture(['qa', 'quality'], undefined, { roleSkill: 'sj-qa-verifier' }, 'pr_ready', true)
    const coordinator = f.read()
    delete coordinator.joinBarrier
    coordinator.mandate = {
      ...coordinator.mandate,
      actor: { source: 'delegation', id: 'root' },
      basis: { via: 'delegation', source: 'delegation', scope: { role: 'coordinator' },
        delegation: { parentInstanceId: 'root', parentTicketId: 'root-ticket', parentAssignmentId: 'root-assign',
          parentDecisionId: 'root-decision', delegationId: 'coord-del', tools: ['read'] } },
    }
    coordinator.completionPolicy = { mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] }
    coordinator.assignments = [{ id: 'verification', createdAt: at, state: 'running', acceptanceSpec: f.spec,
      executionTargets: ['qa', 'quality'], executionTarget: 'qa',
      completionPolicy: structuredClone(coordinator.completionPolicy) }]
    f.store.tickets.save(coordinator)
    f.observeStage.mockImplementation(async query => ({
      queryDigest: fingerprint(query),
      sources: query.phase === 'preflight'
        ? [{ instanceId: 'dev', ticketId: 'dev-ticket', assignmentId: 'dev-run' }]
        : f.producers,
      observation: f.observation,
    }))
    const proxy = new DelegationExecutor({
      instanceId: 'coord', workerTools: ['read'],
      delegationTargets: DelegationCatalogSchema.parse({
        targets: [
          { instanceId: 'qa', organizationName: '测试验收部', description: '独立测试', tools: ['read'], roleSkills: ['sj-independent-test'] },
          { instanceId: 'quality', organizationName: '质量审核部', description: '质量审核', tools: ['read'], roleSkills: ['sj-quality-review'] },
        ],
        readyInstanceIds: ['qa', 'quality'],
      }).targets,
    }, f.store, f.engine, f.send, () => false, () => true)
    const producersSpy = vi.spyOn(proxy, 'businessProducers').mockReturnValue([
      { instanceId: 'dev', ticketId: 'dev-ticket', assignmentId: 'dev-run' },
    ])
    await proxy.start(f.read(), latestAssignment(f.read())!)
    expect(f.read().completionPolicy?.mode).toBe('all_deliverables')
    expect(f.read().joinBarrier).toEqual([f.candidate.target])
    expect(proxy.list().map(row => row.request.targetInstanceId).sort()).toEqual(['qa', 'quality'])
    await proxy.tick()
    expect(f.send.mock.calls.filter(([req]) => req.operation === 'submit')).toHaveLength(2)

    producersSpy.mockReturnValue(f.producers)
    const review = f.engine.stageResultReview('ticket', 'verification', 'qa-quality-evidence', '双验证均已完成')
    await f.owner.refresh('ticket', 'verification', review.id)
    expect(evaluateStage(f.read())?.status).toBe('approved')
    expect(evaluateStage(f.read(), 'merge', f.candidate.target)?.status).toBe('failed')
    await expect(f.owner.beforeRelease('ticket', 'verification', review.id, 'merge', f.candidate.target,
      async () => f.candidate.currentRemoteState)).rejects.toThrow(/授权/)
    const done = f.engine.resolveResultReview('ticket', 'verification', review.id, accept)
    expect(done.ended?.outcome).toBe('completed')
    expect(done.follows ?? []).toEqual([])
  })

  it('rejects pr_ready completion if the PR merged or if independent QA or Review is missing', async () => {
    for (const reason of ['missing_qa', 'missing_review', 'merged_pr'] as const) {
      const f = fixture('pr_ready')
      if (reason === 'missing_qa') delete f.candidate.qa
      if (reason === 'missing_review') delete f.candidate.review
      if (reason === 'merged_pr') {
        f.candidate.pull.merged = true
        f.candidate.pull.state = 'closed'
        f.candidate.mergedCommit = { sha: '4'.repeat(40), treeSha: f.binding.candidateTreeSha, evidenceRef: 'org/shop/commit/' + '4'.repeat(40) }
        f.candidate.released = { action: 'merge', binding: f.binding, evidenceRef: f.candidate.mergedCommit.evidenceRef }
      }
      if (reason === 'merged_pr') {
        await expect(f.refresh()).rejects.toThrow()
      } else {
        await f.refresh()
        expect(evaluateStage(f.read())?.status).toBe('pending')
      }
      expect(f.resolve).toThrow()
    }
  })

  it('pins joinBarrier on a 3-level ancestor ticket during stageReview via real producerLineages across coordinator continue rounds', async () => {
    const f = fixture('pr_ready')
    const rootTicket = f.read()
    delete rootTicket.joinBarrier
    rootTicket.completionPolicy = { mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] }
    rootTicket.assignments = [{ id: 'root-run', createdAt: at, state: 'running', acceptanceSpec: f.spec,
      executionTarget: 'coord', completionPolicy: structuredClone(rootTicket.completionPolicy) }]
    f.store.tickets.save(rootTicket)

    const link = (delegationId: string, parentInstanceId: string, parentTicketId: string, parentAssignmentId: string,
      parentDecisionId: string, childInstanceId: string, childTicketId: string, childAssignmentId: string,
      childDecisionId: string): DelegationLink => ({
      delegationId, parentInstanceId, parentTicketId, parentAssignmentId, parentDecisionId,
      childInstanceId, childTicketId, childAssignmentId, childDecisionId,
      tools: ['read'], scope: '订单', strength: 'explicit', assignment: '核对订单',
    })
    const rootToCoordR0 = link('del-coord', 'root', 'ticket', 'root-run', 'decision', 'coord', 'coord-ticket', 'coord-r0', 'coord-dec')
    const rootToCoordR1 = link('del-coord', 'root', 'ticket', 'root-run', 'decision', 'coord', 'coord-ticket', 'coord-r1', 'coord-dec')
    const coordToDev = link('del-dev', 'coord', 'coord-ticket', 'coord-r0', 'coord-dec', 'dev', 'dev-t', 'dev-a', 'dev-dec')
    const coordToQa = link('del-qa', 'coord', 'coord-ticket', 'coord-r1', 'coord-dec', 'qa', 'child-qa', 'task-qa', 'qa-dec')
    const coordToQuality = link('del-quality', 'coord', 'coord-ticket', 'coord-r1', 'coord-dec', 'quality', 'child-quality', 'task-quality', 'quality-dec')

    const devSnapshot: DelegationSnapshot = {
      delegationId: 'del-dev', parentTicketId: 'coord-ticket', parentAssignmentId: 'coord-r0',
      childInstanceId: 'dev', ticketId: 'dev-t', assignmentId: 'dev-a', status: 'completed',
      receipts: { 'sub-dev': 'applied' }, executionStopped: true, lineage: [coordToDev],
    }
    const coordSnapshot: DelegationSnapshot = {
      delegationId: 'del-coord', parentTicketId: 'ticket', parentAssignmentId: 'root-run',
      childInstanceId: 'coord', ticketId: 'coord-ticket', assignmentId: 'coord-r1', status: 'completed',
      receipts: { 'sub-coord': 'applied' },
      lineage: [rootToCoordR1, coordToQa],
      parallelLinks: [coordToQuality],
      producerLineages: [[rootToCoordR0, devSnapshot.lineage![0]!]],
    }
    const resolveJoinBarrier = vi.fn(() => [{ ...f.candidate.target, authorInstanceId: 'spoofed-dev' }])
    const proxy = new DelegationExecutor({
      instanceId: 'root', workerTools: ['read'],
      delegationTargets: [{ instanceId: 'coord', organizationName: '研发管理部', description: '管理', tools: ['read'] }],
      resolveJoinBarrier,
    }, f.store, f.engine, async () => coordSnapshot, () => false, () => true)
    // Persist the genuine root->coord outgoing binding so businessProducers reads real producerLineages (no spy/mock).
    f.store.set('process-delegation:out:' + 'del-coord' as `process-delegation:out:${string}`, {
      request: {
        targetInstanceId: 'coord', delegationId: 'del-coord', parentTicketId: 'ticket', parentAssignmentId: 'root-run',
        parentDecisionId: 'decision', operation: 'submit', commandId: 'sub-coord', tools: ['read'], path: ['root'],
        acceptanceSpec: f.spec,
      },
      accepted: true, submitAttempted: true, commands: {}, snapshot: coordSnapshot,
    })

    // Without mocking businessProducers, root sees [qa, quality, dev] across coordinator's continued round.
    expect(proxy.businessProducers(f.read())).toEqual([
      { instanceId: 'qa', ticketId: 'child-qa', assignmentId: 'task-qa' },
      { instanceId: 'quality', ticketId: 'child-quality', assignmentId: 'task-quality' },
      { instanceId: 'dev', ticketId: 'dev-t', assignmentId: 'dev-a' },
    ])

    // Spoofed authorInstanceId and self-verification (qaInstanceId === 'root') are ignored without poisoning the ticket.
    const stageReview = (proxy as unknown as {
      stageReview(ticket: Ticket, assignmentId: string, evidence: string, summary: string): { id: string; stageContext?: string }
    }).stageReview.bind(proxy)
    const firstReview = stageReview(f.read(), 'root-run', 'coord-ev-1', '研发管理部已完成阶段回报')
    expect(f.read().joinBarrier).toBeUndefined()
    expect(firstReview.id).toBeTruthy()
    resolveJoinBarrier.mockReturnValue([{ ...f.candidate.target, qaInstanceId: 'root' }])
    const selfQaReview = stageReview(f.read(), 'root-run', 'coord-ev-self', '不应允许自己核验')
    expect(f.read().joinBarrier).toBeUndefined()
    expect(selfQaReview.id).toBeTruthy()

    // Authenticated descendant producer pins joinBarrier and requiredPulls inside stageResultReview transaction.
    resolveJoinBarrier.mockReturnValue([f.candidate.target])
    const secondReview = stageReview(f.read(), 'root-run', 'coord-ev-2', '研发管理部已提交待审 PR 与双验证')
    expect(f.read().joinBarrier).toEqual([f.candidate.target])
    expect(f.read().completionPolicy?.requiredPulls).toEqual([{ repoId: f.candidate.target.repoId, prNumber: f.candidate.target.prNumber }])
    expect(secondReview.stageContext).toMatch(/^[a-f0-9]{32}$/)
    expect(secondReview.stageContext).not.toBe(firstReview.stageContext)

    // Conflicting joinBarrier vs pinned requiredPulls fails closed instead of silently skipping.
    const conflicted = f.read()
    delete conflicted.joinBarrier
    f.store.tickets.save(conflicted)
    resolveJoinBarrier.mockReturnValue([{ ...f.candidate.target, prNumber: 999 }])
    expect(() => stageReview(f.read(), 'root-run', 'coord-ev-conflict', '冲突目标')).toThrow(/不一致/)
    // Assignment policy violation inside bindCompletionPolicy is never swallowed.
    const mismatched = f.read()
    mismatched.completionPolicy = { mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] }
    mismatched.assignments[0]!.completionPolicy = { mode: 'all_deliverables', reportRequired: true,
      requiredPulls: [{ repoId: f.candidate.target.repoId, prNumber: 1 }], deliverables: [] }
    f.store.tickets.save(mismatched)
    resolveJoinBarrier.mockReturnValue([f.candidate.target])
    expect(() => stageReview(f.read(), 'root-run', 'coord-ev-mismatch', '要求变化')).toThrow(/交付要求已变化/)
    const restoreBarrier = f.read()
    restoreBarrier.completionPolicy = restoreBarrier.assignments[0]!.completionPolicy = {
      mode: 'all_deliverables', reportRequired: true,
      requiredPulls: [{ repoId: f.candidate.target.repoId, prNumber: f.candidate.target.prNumber }], deliverables: [],
    }
    restoreBarrier.joinBarrier = [f.candidate.target]
    f.store.tickets.save(restoreBarrier)

    f.producers.push({ instanceId: 'dev', ticketId: 'dev-t', assignmentId: 'dev-a' })
    await f.owner.refresh('ticket', 'root-run', secondReview.id)
    expect(evaluateStage(f.read())?.status).toBe('approved')
    const completed = f.engine.resolveResultReview('ticket', 'root-run', secondReview.id, accept)
    expect(completed.ended?.outcome).toBe('completed')
  })

  it('keeps coordinator merged/deployed_prod tickets with empty follows blocked until merge/deploy is verified', async () => {
    for (const milestone of ['merged', 'deployed_prod'] as const) {
      const f = fixture(milestone)
      const ticket = f.read()
      ticket.completionPolicy = { mode: 'all_deliverables', reportRequired: true,
        requiredPulls: [{ repoId: f.candidate.target.repoId, prNumber: f.candidate.target.prNumber }], deliverables: [] }
      ticket.assignments[0]!.completionPolicy = structuredClone(ticket.completionPolicy)
      f.store.tickets.save(ticket)
      f.approve(true)
      const review = f.stage()
      await f.owner.refresh('ticket', 'parallel', review.id)
      expect(() => f.engine.resolveResultReview('ticket', 'parallel', review.id, accept)).toThrow()
      const mergeSha = '4'.repeat(40), mergeRef = 'org/shop/commit/' + mergeSha
      if (milestone === 'merged') {
        // Without mergedCommit, released alone cannot approve evaluateStage when requiredPulls has unfollowed pulls.
        f.candidate.released = { action: 'merge', binding: f.binding, evidenceRef: mergeRef }
        await f.owner.refresh('ticket', 'parallel', review.id)
        expect(evaluateStage(f.read())?.status).toBe('pending')
        expect(() => f.engine.resolveResultReview('ticket', 'parallel', review.id, accept)).toThrow()
        f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: mergeSha }
        f.candidate.mergedCommit = { sha: mergeSha, treeSha: f.binding.candidateTreeSha, evidenceRef: mergeRef }
      } else {
        f.candidate.merge = { approval: { ...f.candidate.explicitReleaseApproval!, action: 'merge' }, evidenceRef: mergeRef }
        f.candidate.released = { action: 'deploy', binding: f.binding, evidenceRef: 'prod/deploy/1' }
        await f.owner.refresh('ticket', 'parallel', review.id)
        expect(evaluateStage(f.read())?.status).toBe('pending')
        expect(() => f.engine.resolveResultReview('ticket', 'parallel', review.id, accept)).toThrow()
        f.candidate.currentRemoteState = { ...f.binding, currentBaseSha: mergeSha }
        f.candidate.mergedCommit = { sha: mergeSha, treeSha: f.binding.candidateTreeSha, evidenceRef: mergeRef }
      }
      await f.owner.refresh('ticket', 'parallel', review.id)
      expect(evaluateStage(f.read())?.status).toBe('approved')
      expect(f.engine.resolveResultReview('ticket', 'parallel', review.id, accept).ended?.outcome).toBe('completed')
    }
  })
})
