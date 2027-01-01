import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { workerDecisionHistory } from '../src/app/worker-decisions.ts'
import type { AcceptanceSpec, CandidateBinding } from '../src/core/acceptance-spec.ts'
import { key } from '../src/core/ids.ts'
import { verifiedPullRef } from '../src/core/pull-registry.ts'
import { evaluateStage, ticketStage, type CandidateObservation } from '../src/core/stage.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { ArtifactVersionSchema } from '../src/process-runtime/artifact-contract.ts'
import type { StageQuery, StageResponse } from '../src/process-runtime/business-verification.ts'
import { verifiedWorkerDecisions, type DelegationRequest } from '../src/process-runtime/delegation-contract.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

const skills = { group: 'sj-group-intake', management: 'sj-coordinator', requirements: 'sj-requirements',
  development: 'sj-developer', quality: 'sj-quality-reviewer', qa: 'sj-qa-verifier' }
type Department = keyof typeof skills
const leaves = ['requirements', 'quality', 'development', 'qa'] as const
const target = { repoId: 'shop', prNumber: 5, baseRef: 'main', authorInstanceId: 'development',
  qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
const repository = 'org/shop', thread = 'github-pr:org/shop#5'

function documents(revision: number) {
  const prefix = '第' + revision + '次方案。'
  return new Map([
    ['requirements-spec.md', prefix + '迁移订单数据。'],
    ['acceptance-checklist.md', prefix + '核对迁移前后的订单数量。'],
    ['execution-plan-risks-recovery.md', prefix + '先记录订单数量。' + (revision === 1 ? '' : '核对失败时恢复上一版本。')],
  ])
}
async function reviewPlanFiles(turn: NativeTurn, revision: number) {
  const docs = documents(revision)
  const page = z.object({ items: z.array(z.object({ ref: z.string(), producer: z.string(), version: ArtifactVersionSchema })) })
    .parse(await turn.tool('orchestrator_read', { resource: 'ticket/' + turn.policy.ticketId + '/materials' }))
  const files = page.items.filter(f => f.producer === 'requirements' && docs.has(f.version.path) &&
    f.version.sha256 === createHash('sha256').update(docs.get(f.version.path)!).digest('hex'))
  expect(files.map(f => f.version.path).sort()).toEqual([...docs.keys()].sort())
  const result = z.object({ verified: z.literal(true), files: z.array(z.object({ read: z.string(), version: ArtifactVersionSchema })) })
    .parse(await turn.tool('orchestrator_fetch', { refs: files.map(f => f.ref), purpose: '逐项核对本轮需求、验收清单和恢复步骤。' }))
  const fetched = new Map<string, string>()
  for (const file of result.files) fetched.set(file.version.path, await originalText(turn, file.read))
  expect(fetched).toEqual(docs)
  return fetched.get('execution-plan-risks-recovery.md')!.includes('恢复上一版本') ? 'approved' : 'rejected'
}

/** Controlled GitHub observation. A verdict can be returned only for the producer and assignment that published it. */
function repositoryHost() {
  const records = new Map<string, string>()
  const observed: StageQuery[] = []
  const approvals = new Map<'merge' | 'deploy', CandidateBinding>()
  const mergedSha = '4'.repeat(40)
  let published: CandidateBinding | undefined, merged = false, deployed = false
  const binding = (spec: AcceptanceSpec): CandidateBinding => ({ repoId: target.repoId, baseRef: target.baseRef,
    baseSha: '1'.repeat(40), headSha: '2'.repeat(40), candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest })
  const remote = () => {
    if (!published) throw new Error('尚未提交拉取请求')
    return { ...published, ...(merged && { currentBaseSha: mergedSha }) }
  }
  const handoff = { snapshotSha: '2'.repeat(40), snapshotRef: 'snapshot/5', published: true as const,
    state: 'open' as const, artifactRefs: ['verification/development.json'] }
  const evidence = (spec: AcceptanceSpec, owner: string) => spec.mandatoryIds.map(criterionId =>
    ({ criterionId, verdict: 'passed' as const, evidenceRef: owner + '/' + criterionId }))
  function verdicts(spec: AcceptanceSpec) {
    const version = binding(spec)
    return {
      qa: { instanceId: 'qa', binding: version, verdict: 'passed' as const, suiteEvidence: 'qa/suite',
        userJourneyEvidence: 'qa/browser', evidence: evidence(spec, 'qa') },
      quality: { instanceId: 'quality', binding: version, verdict: 'passed' as const,
        codeEvidence: 'quality/code', permissionsEvidence: 'quality/access', testIntegrityEvidence: 'quality/tests' },
    }
  }
  const ticketPolicy: NonNullable<ProcessHost['ticketPolicy']> = ({ instanceId, ticketId, decisionId }) => {
    if (!records.has('development')) return
    const role = instanceId === 'qa' ? 'verifier' : instanceId === 'quality' ? 'reviewer' : undefined
    return { joinBarrier: [target], ...(role && { pullGrants: [{ role, ticketId, decisionId, workRef: 'pipeline',
      thread, repository, repoId: target.repoId, prNumber: target.prNumber }] }) }
  }
  const observeStage = async (query: StageQuery): Promise<StageResponse> => {
    observed.push(query)
    const queryDigest = fingerprint(query)
    if (!records.has('development')) return { queryDigest, sources: [], observation: { candidates: [] },
      completion: { handoffs: [], deliverables: [] } }
    const spec = query.acceptanceSpec!, version = binding(spec)
    const sources = query.producers.filter(p => records.get(p.instanceId) === p.assignmentId)
    const verified = (id: string) => query.phase !== 'preflight' && sources.some(p => p.instanceId === id)
    const approval = (action: 'merge' | 'deploy') => ({ action, binding: approvals.get(action)!, manual: true, userId: 'operator' })
    const candidate: CandidateObservation = { target, currentRemoteState: remote(),
      ...(approvals.has('merge') && { explicitReleaseApproval: approval(approvals.has('deploy') ? 'deploy' : 'merge') }),
      ...(merged && { merge: { approval: approval('merge'), evidenceRef: 'merge/5' },
        mergedCommit: { sha: mergedSha, treeSha: version.candidateTreeSha, evidenceRef: 'merge/5' } }),
      ...(deployed && { released: { binding: version, action: 'deploy', evidenceRef: 'deployment/5' } }),
      pull: { ...version, prNumber: target.prNumber, changedFiles: 2, renamedFiles: 0, changedFilePaths: ['src/cart.ts', 'tests/cart.spec.ts'],
        state: 'open', isDraft: false, requiredChecks: ['success'], mergeable: true, testsCommitted: true, selfTestEvidence: evidence(spec, 'development') },
      ...(verified('qa') && { qa: verdicts(spec).qa }), ...(verified('quality') && { review: verdicts(spec).quality }) }
    return { queryDigest, sources, observation: { candidates: [candidate] },
      completion: { handoffs: [{ ...handoff, repoId: target.repoId, prNumber: target.prNumber, remoteHeadSha: version.headSha }] } }
  }
  async function publish(id: 'development' | 'qa' | 'quality', turn: NativeTurn, node: ProcessRuntime) {
    const { store, engine } = node['original'].runtime
    const ticket = store.tickets.get(turn.policy.ticketId!)!, spec = ticket.acceptanceSpec!
    expect(ticket.completionPolicy?.mode).toBe('stage_handoff')
    if (id === 'development') {
      // Same trusted source boundary as the GitHub adapter, without a remote account or a live PR.
      const ref = verifiedPullRef({ source: 'github-pr', id: 'org/shop#5' }, ticket, repository, target.repoId, undefined, false)
      engine.bindThread(ticket.id, ref, true)
      published = binding(spec)
    } else {
      const role = id === 'qa' ? 'verifier' : 'reviewer'
      expect(ticket.follows).toMatchObject([{ thread, role }])
      expect(ticket.pullGrants).toMatchObject([{ role, ticketId: ticket.id, decisionId: ticket.decisionId,
        thread, repository, repoId: target.repoId, prNumber: target.prNumber }])
      expect(ticket.joinBarrier).toEqual([target])
    }
    const path = 'verification/' + id + '.json'
    const file = { prNumber: target.prNumber, binding: binding(spec),
      ...(id === 'development' ? { selfTestEvidence: evidence(spec, id), handoff } : { verdict: verdicts(spec)[id] }) }
    mkdirSync(join(turn.policy.cwd, 'verification'), { recursive: true })
    writeFileSync(join(turn.policy.cwd, path), JSON.stringify(file))
    records.set(id, turn.policy.assignmentId!)
    await turn.tool('orchestrator_report', { state: 'ready', summary: id + ' 已提交本次版本的验证记录。', artifacts: [{ path }] })
  }
  type ReleaseCheck = Parameters<NonNullable<ProcessHost['registerReleaseCheck']>>[0]
  let check: ReleaseCheck
  const registerReleaseCheck = (fn: ReleaseCheck) => { check = fn }
  const beforeRelease = async () => remote()
  async function confirmRelease(ids: Pick<Parameters<ReleaseCheck>[0], 'ticketId' | 'assignmentId' | 'reviewId'>, spec: AcceptanceSpec) {
    for (const action of ['merge', 'deploy'] as const) {
      await expect(check({ ...ids, action, target })).rejects.toThrow(/等你确认/)
      approvals.set(action, binding(spec))
      expect(await check({ ...ids, action, target })).toEqual(binding(spec))
      if (action === 'merge') merged = true
      else deployed = true
    }
  }
  return { ticketPolicy, publish, observed, registerReleaseCheck, confirmRelease,
    businessEvidence: Object.assign(async () => undefined, { observeStage, beforeRelease }) }
}

it.each([['deployed_prod', false], ['deployed_prod', true], ['merged', false], ['pr_ready', false]] as const)(
  'preserves %s through delegated plan rejection, revision, approval, development and independent PR verification (coordinator retry %s)', async (targetMilestone, retry) => {
    const root = mkdtempSync(join(tmpdir(), 'delegated-pipeline-'))
    const nodes = new Map<string, ProcessRuntime>(), repository = repositoryHost()
    const errors: unknown[][] = [], attempts: DelegationRequest[] = [], workers: string[] = [], plans: string[] = []
    const roles = (id: Department) => id === 'requirements' && targetMilestone === 'merged'
      ? [skills.requirements, skills.quality] : [skills[id]]
    const read = (id: string) => nodes.get(id)!['original'].runtime.store.tickets.list()
    let waitingReviewId: string | undefined
    let done = false, continued = false
    async function worker(id: Department, turn: NativeTurn) {
      workers.push(id)
      const preparingPlan = !workers.includes('development')
      if (preparingPlan) {
        expect(turn.policy.documentOnly).toBe(true)
        expect(turn.policy.allowedTools).not.toContain('bash')
        await expect(turn.authorize('bash')).rejects.toThrow(/方案|文档/)
        await expect(turn.tool('orchestrator_report', { state: 'ready', summary: '尝试关联代码', pr_number: 99 }))
          .rejects.toThrow(/文档/)
        await expect(turn.tool('orchestrator_report', { state: 'ready', summary: '尝试提交验证结果',
          artifacts: [{ path: 'verification/quality.json' }] })).rejects.toThrow(/文档/)
      }
      if (id === 'requirements') {
        await turn.authorize('write')
        const docs = documents(plans.length + 1)
        for (const [path, content] of docs) writeFileSync(join(turn.policy.cwd, path), content)
        await turn.tool('orchestrator_report', { state: 'ready', summary: '本次方案见三份文档。', artifacts: [...docs.keys()].map(path => ({ path })) })
      } else if (id === 'quality' && preparingPlan) {
        const ticket = read(id).find(t => t.id === turn.policy.ticketId)!
        const assignment = await originalText(turn, 'delegation/' + ticket.origin.triggerId + '/assignment')
        expect(assignment).toContain(plans.at(-1))
        expect(assignment).toContain('design_review')
        const chosen = await reviewPlanFiles(turn, plans.length)
        const rationale = chosen === 'rejected' ? '缺少失败恢复步骤。' : '已说明如何恢复上一版本。'
        await turn.tool('orchestrator_report', { state: 'ready', summary: rationale, decisions: [
          { title: 'design_review', situation: '核对本次方案', chosen, evidence: plans.at(-1), rationale },
        ] })
      } else if (id === 'development' || id === 'qa' || id === 'quality') {
        expect(turn.policy.documentOnly).toBeUndefined()
        expect(turn.policy.allowedTools).toContain('bash')
        expect(plans).toHaveLength(2)
        await repository.publish(id, turn, nodes.get(id)!)
      } else throw new Error('Unexpected local worker in ' + id)
    }
    async function run(id: Department, turn: NativeTurn) {
      if (!turn.text.startsWith('{')) return
      let card = JSON.parse(turn.text)
      if (turn.policy.role === 'worker') {
        if (!card.ticket_id && !card.trigger_id && card.read && card.chars) card = JSON.parse(await originalText(turn, card.read))
        if (card.ticket_id || card.trigger_id) await worker(id, turn)
        return
      }
      if (card.kind === 'candidate') {
        if (id === 'group') expect(card.riskProfile).toMatchObject({ tier: 'high_risk_prod', planFirst: true, requiresDesignReview: true })
        else expect(card.delegatedWork).toEqual(attempts.findLast(r => r.targetInstanceId === id)?.delegatedWork)
        const target = id === 'group' ? 'management' : id === 'management' ? 'requirements' : undefined
        const response = await routeOriginal(turn, '按本次分工处理订单变更', target)
        expect(response, id).toMatchObject({ results: [{ decision: 'accept' }] })
        return
      }
      if (card.kind !== 'result_review') return
      const advance = (instructions: string, recipient: string | string[]) => turn.tool('orchestrator_result_review', {
        ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
        decision: { kind: 'continue', summary: instructions, instructions, ...(typeof recipient === 'string'
          ? { target_instance_id: recipient } : { target_instance_ids: recipient }) },
      })
      if (id === 'group' && retry && !continued) {
        expect(card.producer_state).toBe('failed')
        await originalText(turn, card.read)
        await advance('仍由原负责部门组织方案评审并完成订单迁移。', 'management')
        continued = true
        return
      }
      expect(['waiting', 'completed', undefined], card.summary).toContain(card.producer_state)
      if (id !== 'management') {
        await acceptOriginalReview(turn)
        if (id === 'group') done = true
        return
      }
      if (workers.at(-1) === 'requirements') {
        expect(card.nextStage).toBe('design_review')
        expect(card.planEvidenceId).toBe(card.evidence_ref)
        expect(plans).not.toContain(card.planEvidenceId)
        plans.push(card.planEvidenceId)
        await expect(acceptOriginalReview(turn)).rejects.toThrow(/方案|评审/)
        await expect(advance('自行评审', 'requirements')).rejects.toThrow(/其他部门|独立评审/)
        await advance('独立评审恢复步骤。', 'quality')
      } else if (!workers.includes('development')) {
        expect(card.planEvidenceId).toBe(plans.at(-1))
        expect(card.reviewerInstanceId).toBe('quality')
        expect(card.nextStage).toBe(plans.length === 1 ? 'planning' : 'execution')
        if (plans.length === 1) {
          await expect(advance('开始执行。', 'development')).rejects.toThrow(/方案|评审/)
          await advance('补充失败恢复步骤。', 'requirements')
        } else await advance('执行已通过评审的方案。', 'development')
      } else if (workers.at(-1) === 'development') {
        await expect(acceptOriginalReview(turn)).rejects.toThrow(/独立测试|质量审核/)
        await advance('分别测试和审核这份改动。', ['qa', 'quality'])
      } else {
        const result = await acceptOriginalReview(turn)
        if (targetMilestone !== 'pr_ready') {
          expect(result).toMatchObject({ status: 'verified_waiting_user_confirm' })
          if (targetMilestone === 'merged') {
            waitingReviewId = card.review_id
            done = true
          } else {
            const current = read('management')[0]!
            expect(ticketStage(current)).toMatchObject({ stage: 'person', action: 'review', status: 'verified_waiting_user_confirm' })
            expect(evaluateStage(current, 'merge', target)?.status).toBe('verified_waiting_user_confirm')
            expect(evaluateStage(current, 'deploy', target)?.status).toBe('pending')
            await repository.confirmRelease({ ticketId: card.ticket_id, assignmentId: card.assignment_id, reviewId: card.review_id },
              current.acceptanceSpec!)
            await acceptOriginalReview(turn)
          }
        }
      }
    }

    try {
      for (const id of [...leaves, 'management', 'group'] as const) {
        const workspace = join(root, id, 'work')
        mkdirSync(workspace, { recursive: true })
        const children: Department[] = id === 'group' ? ['management'] : id === 'management' ? [...leaves] : []
        const config: ProcessRuntimeConfig = { instanceId: id, organizationName: id, brainName: id, workspace,
          stateDir: join(root, id, 'state'), model: { provider: 'controlled', model: 'fixture' }, maxWorkers: 1,
          workerTools: ['read', 'write', 'bash'], workerSkills: roles(id),
          ...(id !== 'group' && { allowedParents: [id === 'management' ? 'group' : 'management'] }),
          delegationTargets: children.map(instanceId => ({ instanceId, organizationName: instanceId, description: skills[instanceId],
            roleSkills: roles(instanceId), tools: ['read', 'write', 'bash'] })) }
        const host: ProcessHost = {
          taskMaterials: declaredTaskMaterials, businessEvidence: repository.businessEvidence, ticketPolicy: repository.ticketPolicy,
          ...(id === 'management' && { registerReleaseCheck: repository.registerReleaseCheck }),
          async cancel() {},
          async run(request) {
            if (!request.sessionKey.startsWith('delegation:')) throw new Error('Unexpected chat')
            if (id === 'management' && retry && !continued)
              return { status: 'failed', text: '', error: '首次准备工作未完成，请重新安排。' }
            await nodes.get(id)!.tool({ ...request, name: 'delegation_prepare', args: { summary: '按上级指定的步骤处理。' } })
            return { status: 'complete', text: '已接收。' }
          },
          async delegationCatalog() { return { targets: config.delegationTargets ?? [], readyInstanceIds: children } },
          async delegate(request) {
            if (request.operation === 'submit') attempts.push(request)
            const node = nodes.get(request.targetInstanceId)!, input = { sourceInstanceId: id, request }
            return ['query', 'stop'].includes(request.operation) ? node.lifecycleDelegation(input) : node.delegation(input)
          },
          async authorizePull(request) { return nodes.get(request.parent.instanceId)!.authorizePull({ receiver: id, request }) },
          async readArtifact(input) {
            nodes.get(id)!.authorizeArtifact(input)
            return nodes.get(input.artifact.instanceId)!.readArtifact({ artifact: input.artifact,
              offset: input.offset, limit: input.limit, ...(input.pull && { pull: input.pull }) })
          },
        }
        const native = controlledNative(turn => run(id, turn))
        errors.push(native.errors)
        const node = createProcessRuntime(config, host, { native: native.native })
        nodes.set(id, node)
        await node.ready
      }
      const text = '请处理订单数据库迁移。'
      await nodes.get('group')!.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
        origin: { conversationId: 'conversation', userMessageId: 'order', source: 'user', text, at: new Date().toISOString(),
          userContext: { targetMilestone } } })
      await vi.waitUntil(() => {
        const failure = errors.flat()[0]
        if (failure) throw failure
        return done
      }, { timeout: 45_000 })
      if (targetMilestone === 'merged') {
        // Normal polling must preserve the user's current approval request and its gate receipt.
        const management = nodes.get('management')!['original']
        for (let i = 0; i < 2; i++) {
          await management.delegated.tick()
          const ticket = read('management')[0]!
          expect(ticket.assignments.at(-1)!.resultReviews!.at(-1)!.id).toBe(waitingReviewId)
          expect(ticketStage(ticket)).toMatchObject({ stage: 'person', action: 'review', status: 'verified_waiting_user_confirm' })
        }
      }
      expect(workers.slice(0, 5)).toEqual(['requirements', 'quality', 'requirements', 'quality', 'development'])
      expect(workers.slice(5).sort()).toEqual(['qa', 'quality'])
      expect(continued).toBe(retry)
      if (retry) {
        const first = attempts[0]!, second = attempts[1]!
        expect(first.delegatedWork).toEqual({ kind: 'coordinate', designOwnerInstanceId: 'management', requiresDesignReview: true })
        expect(second.delegatedWork).toEqual(first.delegatedWork)
        expect(second.parentTicketId).toBe(first.parentTicketId)
        expect(second.parentAssignmentId).not.toBe(first.parentAssignmentId)
        const [original, next] = read('group')[0]!.assignments
        expect(original!.resultReviews!.at(-1)!.decision).toMatchObject({ kind: 'continue', assignmentId: next!.id })
        expect(next!.resultReviews!.at(-1)!.decision?.kind).toBe('accept')
      }
      const submitted = retry ? attempts.slice(1) : attempts
      expect(submitted.map(item => item.targetInstanceId).slice(0, 6)).toEqual(['management', ...workers.slice(0, 5)])
      expect(submitted.slice(6).map(item => item.targetInstanceId).sort()).toEqual(['qa', 'quality'])
      const [group] = read('group'), [manager] = read('management')
      const spec = group!.acceptanceSpec!
      expect(spec.targetMilestone).toBe(targetMilestone)
      for (const id of Object.keys(skills)) for (const ticket of read(id)) {
        expect(ticket.acceptanceSpec).toEqual(spec)
        for (const a of ticket.assignments) expect(a.acceptanceSpec).toEqual(spec)
        if (id === 'group' || id === 'management') continue
        expect(ticket.ended?.outcome).toBe('completed')
        expect(evaluateStage(ticket, 'merge', target)?.status).toBe('failed')
        expect(evaluateStage(ticket, 'deploy', target)?.status).toBe('failed')
        const { basis } = ticket.mandate
        if (basis.via !== 'delegation') throw new Error('Missing delegation')
        const work = basis.delegation.delegatedWork!
        if (work.kind === 'execution') {
          expect(ticket.completionPolicy).toMatchObject({ mode: 'stage_handoff', requiredPulls: [{ repoId: 'shop', prNumber: 5 }] })
          expect(ticket.assignments.at(-1)?.resultReviews?.at(-1)?.verification?.observation.candidates).toHaveLength(1)
        } else {
          expect(work.kind).toBe(id === 'requirements' ? 'planning' : 'design_review')
          expect(ticket.completionPolicy).toEqual({ mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] })
          expect(repository.observed.filter(q => q.ticketId === ticket.id)).toEqual([])
        }
      }
      expect(manager!.assignments).toHaveLength(6)
      expect(submitted.map(request => request.delegatedWork?.kind)).toEqual([
        'coordinate', 'planning', 'design_review', 'planning', 'design_review', 'execution', 'execution', 'execution',
      ])
      const qualityStore = nodes.get('quality')!['original'].runtime.store
      const decisions = read('quality').flatMap(t => workerDecisionHistory(qualityStore, t, 'quality'))
      expect(decisions).toHaveLength(2)
      expect(decisions).toContainEqual(expect.objectContaining({ chosen: 'rejected', evidence: plans[0] }))
      const approval = decisions.find(v => v.chosen === 'approved')!
      expect(approval.evidence).toBe(plans[1])
      const designApproval = { ownerInstanceId: 'management', ownerTicketId: manager!.id, planEvidenceId: plans[1],
        reviewerInstanceId: 'quality', reviewAssignmentId: manager!.assignments[3]!.id,
        reviewDecisionId: approval.id, acceptanceSpecDigest: spec.acceptanceSpecDigest }
      for (const request of submitted.slice(5)) expect(request.delegatedWork).toEqual({
        kind: 'execution', designOwnerInstanceId: 'management', requiresDesignReview: true, designApproval,
      })
      const original = submitted[0]!
      const snapshot = await nodes.get('management')!.lifecycleDelegation({ sourceInstanceId: 'group', request: {
        ...original, operation: 'query', commandId: key(original.delegationId, 'query'), text: undefined,
      } })
      expect(snapshot.designApproval).toEqual(designApproval)
      expect(verifiedWorkerDecisions(snapshot)).toContainEqual(approval)
      expect(manager!.completionPolicy?.mode).toBe('all_deliverables')
      expect(manager!.joinBarrier).toEqual([target])
      const parallel = manager!.assignments.at(-1)!
      expect(parallel.executionTargets).toEqual(['qa', 'quality'])
      const preflight = repository.observed.filter(q => q.phase === 'preflight')
      expect(preflight.length).toBeGreaterThan(0)
      const [author] = read('development')
      for (const query of preflight) {
        expect(query).toMatchObject({ ticketId: manager!.id, assignmentId: parallel.id, acceptanceSpec: spec })
        expect(query.producers).toContainEqual({ instanceId: 'development', ticketId: author!.id, assignmentId: author!.assignments[0]!.id })
      }
      expect(parallel.resultReviews?.at(-1)?.verification?.verifiedGateReceipts).toHaveLength(1)
      if (targetMilestone === 'pr_ready') {
        expect(manager!.ended?.outcome).toBe('completed')
        expect(group!.ended?.outcome).toBe('completed')
        expect(evaluateStage(group!, 'merge', target)?.status).toBe('failed')
      } else if (targetMilestone === 'deployed_prod') {
        for (const t of [manager!, group!]) {
          expect(t.ended?.outcome).toBe('completed')
          expect(t.assignments.at(-1)!.resultReviews!.at(-1)!.verification!.observation.candidates![0]!.released)
            .toMatchObject({ action: 'deploy', evidenceRef: 'deployment/5' })
        }
      } else {
        expect(manager!.ended).toBeUndefined()
        expect(group!.ended).toBeUndefined()
        expect(ticketStage(manager!)).toMatchObject({ stage: 'person', action: 'review', status: 'verified_waiting_user_confirm' })
        expect(evaluateStage(manager!, 'merge', target)?.status).toBe('verified_waiting_user_confirm')
        expect(evaluateStage(manager!, 'deploy', target)?.status).toBe('pending')
      }
    } finally {
      for (const node of [...nodes.values()].reverse()) await node.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
