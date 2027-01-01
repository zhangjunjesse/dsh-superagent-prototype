import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DecisionLedger, evaluateTaskRiskProfile, ScopedRouter, type RouterDecision, type TaskRiskInput } from '../src/app/scoped-router.ts'
import { designDigest, delegatedWorkOf } from '../src/core/delegated-work.ts'
import { Store } from '../src/app/store.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal } from './fixtures/native-ports.ts'

it.each(['planFirst', 'requirePlan', 'requiresDesignReview'] as const)('honors %s before a read-only shortcut', preference => {
  const profile = evaluateTaskRiskProfile({ text: '查看日志', readOnly: true, [preference]: true })
  expect(profile).toMatchObject({ tier: 'trivial_readonly', firstStage: 'planning', planFirst: true, maxInitialTargets: 1,
    requiresDesignReview: preference === 'requiresDesignReview' })
})

it.each([
  ['先出方案，再改按钮', 'standard_change', 'planning'],
  ['请先给我一份方案，只读检查即可', 'trivial_readonly', 'planning'],
  ['不用先出方案，修复这个小问题', 'standard_change', 'execution'],
  ['查看生产环境的日志，不要修改代码', 'trivial_readonly', 'execution'],
  ['只读核对，不改动文件', 'trivial_readonly', 'execution'],
  ['仅修复拼写错误', 'standard_change', 'execution'],
  ['新增按日期导出功能', 'standard_change', 'planning'],
  ['检查后部署到生产环境', 'high_risk_prod', 'planning'],
  ['数据库迁移', 'high_risk_prod', 'planning'],
  ['Inspect the log, then deploy to production', 'high_risk_prod', 'planning'],
  ['处理一下', 'standard_change', 'execution'],
])('routes %s', (text, tier, firstStage) => {
  expect(evaluateTaskRiskProfile({ text })).toMatchObject({ tier, firstStage })
})
it('does not downgrade an explicit production operation even with a read-only label', () => {
  expect(evaluateTaskRiskProfile({ text: '查看日志', production: true, readOnly: true })).toMatchObject({
    tier: 'high_risk_prod', requiresDesignReview: true, firstStage: 'planning' })
  expect(evaluateTaskRiskProfile({ text: '修正一个字' }).change).toBe('maintenance')
  expect(evaluateTaskRiskProfile({ newFeature: true }).change).toBe('feature')
})

function withRouter(test: (route: (task: TaskRiskInput, decision: Partial<RouterDecision>) => void) => void) {
  const root = mkdtempSync(join(tmpdir(), 'risk-routing-')), store = new Store(join(root, 'core.sqlite'))
  try {
    let id = 1
    const router = new ScopedRouter(store, 'org')
    test((task, decision) => {
      const attempt = router.begin({ workRef: 'work', requestId: String(id), task, text: '完整任务' })
      if (!('request' in attempt)) throw new Error('Expected pending task')
      router.commit(attempt.request, () => ({ id: String(id), kind: 'dispatch', outcome: 'accepted', summary: '处理任务', ...decision }))
      id++
    })
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
}

it('refuses five-way dispatch of one read even if the caller ignores the recommendation', () => {
  withRouter(route => {
    const task = { text: '只读检查' }
    expect(() => route(task, { targets: ['a', 'b', 'c', 'd', 'e'] })).toThrow('一个部门')
    route(task, { targets: ['a'] })
    expect(() => route({ text: '继续' }, { kind: 'review', outcome: 'continue', targets: ['a', 'b'] })).toThrow('一个部门')
  })
})
it('requires planning before execution and a separate review of the precise high-risk design', () => {
  withRouter(route => {
    const task = { text: '部署到生产环境' }
    expect(() => route(task, { stage: 'execution' })).toThrow('先准备方案')
    route(task, { stage: 'planning', targets: ['design'], evidenceRef: 'design-v1' })
    const next = { text: '继续' }
    expect(() => route(next, { stage: 'execution' })).toThrow('独立评审')
    expect(() => route(next, { kind: 'review', outcome: 'continue' })).toThrow('独立评审')
    const review = { stage: 'design_review', kind: 'review', targets: ['qa'], evidenceRef: 'design-v1' } as const
    expect(() => route(next, { ...review, targets: ['design'] })).toThrow('其他部门')
    expect(() => route(next, { ...review, targets: ['qa'], evidenceRef: 'design-v2' })).toThrow('同一份方案')
    route(next, { ...review, targets: ['qa'], outcome: 'rejected' })
    expect(() => route(next, { stage: 'execution' })).toThrow('独立评审')
    route(next, { ...review, targets: ['qa'] })
    route(next, { stage: 'execution', targets: ['engineering'] })
  })
})

it('retains the designated reviewer and rejects a changed plan, reviewer or premature result', () => {
  withRouter(route => {
    const task = { production: true }, next = { text: '继续' }
    route(task, { stage: 'planning', targets: ['author'], evidenceRef: 'plan-one' })
    expect(() => route(next, { stage: 'design_review', targets: ['qa'], planEvidenceId: 'plan-two' })).toThrow('同一份方案')
    route(next, { stage: 'design_review', targets: ['qa'], planEvidenceId: 'plan-one' })
    expect(() => route(next, { kind: 'review', outcome: 'accepted' })).toThrow('独立评审')
    const approval = { kind: 'review', stage: 'design_review', planEvidenceId: 'plan-one' } as const
    expect(() => route(next, { ...approval, targets: ['substitute'] })).toThrow('同一份方案')
    route(next, { ...approval, targets: ['qa'] })
    const execution = { stage: 'execution', planEvidenceId: 'plan-one', reviewerInstanceId: 'qa' } as const
    expect(() => route(next, { ...execution, planEvidenceId: 'plan-two' })).toThrow('同一份方案')
    expect(() => route(next, { ...execution, reviewerInstanceId: 'substitute' })).toThrow('原评审部门')
    route(next, execution)
  })
})

it.each([
  { planner: 'parent', reviewer: 'peer', valid: true, executor: 'parent' },
  { planner: 'peer', reviewer: 'parent', valid: true, executor: 'parent' },
  { planner: 'parent', reviewer: 'peer', valid: false, executor: 'parent' },
  { planner: 'peer', reviewer: 'parent', valid: true, executor: 'peer' },
] as const)('binds planning by $planner and review by $reviewer to one plan (matching vote $valid, executor $executor)', async ({ planner, reviewer, valid, executor }) => {
  const directory = mkdtempSync(join(tmpdir(), 'risk-stages-'))
  const ids = ['peer', 'parent'] as const
  type Id = typeof ids[number]
  const nodes = {} as Record<Id, ProcessRuntime>, errors: unknown[][] = [], workers: Id[] = []
  const plan = '先核对版本，再切换服务，检查失败时恢复上一版本。'
  let planEvidenceId = '', workRef = '', accepted = false
  try {
    for (const id of ids) {
      const workspace = join(directory, id)
      mkdirSync(workspace)
      const config: ProcessRuntimeConfig = {
        instanceId: id, organizationName: id, brainName: id, stateDir: join(directory, id + '-state'), workspace,
        model: { provider: 'fixture', model: 'test' }, workerTools: ['read', 'write', 'edit', 'bash'], maxWorkers: 1,
        ...(id === 'parent' ? { delegationTargets: [{ instanceId: 'peer', organizationName: '协作组',
          description: '编写或评审发布方案', tools: ['read', 'write', 'edit', 'bash'] }] } : { allowedParents: ['parent'] }),
      }
      const host: ProcessHost = {
        taskMaterials: declaredTaskMaterials, cancel: async () => ({ cancelled: true }),
        delegationCatalog: async () => ({ targets: config.delegationTargets ?? [], readyInstanceIds:
          id === 'parent' && (await nodes.peer.delegationReadiness()).ready ? ['peer'] : [] }),
        delegate: async request => {
          const envelope = { sourceInstanceId: id, request }
          return ['query', 'stop'].includes(request.operation)
            ? nodes.peer.lifecycleDelegation(envelope) : nodes.peer.delegation(envelope)
        },
        run: async request => {
          if (!request.sessionKey.startsWith('delegation:')) throw new Error('Unexpected chat turn')
          await nodes[id].tool({ sessionKey: request.sessionKey, role: request.role, requestId: request.requestId,
            name: 'delegation_prepare', args: { summary: '按指定分工处理发布方案。' } })
          return { status: 'complete', text: '已接收。' }
        },
      }
      const native = controlledNative(async turn => {
        if (!turn.text.startsWith('{')) return
        const card = JSON.parse(turn.text)
        if (turn.policy.role === 'worker') {
          if (!card.ticket_id && !card.trigger_id) return
          workers.push(id)
          if (workers.length < 3) expect(turn.policy.allowedTools).not.toContain('write')
          if (id === 'peer' && workers.length < 3) {
            const task = nodes.peer['original'].runtime.store.tickets.get(card.ticket_id)!
            expect(task.acceptanceSpec).toBeUndefined()
            expect(delegatedWorkOf(task)?.kind).toBe(workers.length === 1 ? 'planning' : 'design_review')
            expect(turn.policy.documentOnly).toBe(true)
            expect(turn.policy.allowedTools).toEqual(['read'])
            await turn.authorize('read')
            for (const name of ['write', 'edit', 'bash', 'pwsh', 'orchestrator_inspect_github_draft',
              'orchestrator_prepare_github_draft', 'orchestrator_commit_github_draft', 'orchestrator_deliver_github_draft',
              'orchestrator_verify_prior_github_draft', 'research_propose_candidate', 'run_model_verification'])
              await expect(turn.authorize(name)).rejects.toThrow(/方案|文档/)
            await expect(turn.tool('orchestrator_report', { state: 'ready', summary: '附加文件', artifacts: [{ path: 'plan.md' }] }))
              .rejects.toThrow(/文字/)
          }
          if (workers.length === 2) {
            expect(id).toBe(reviewer)
            const ticket = await turn.tool('orchestrator_read', { resource: 'ticket/' + card.ticket_id }) as { trigger_id: string }
            const assignment = id === 'peer' ? await originalText(turn, 'delegation/' + ticket.trigger_id + '/assignment')
              : JSON.stringify(card.remaining_work)
            expect(assignment).toContain(planEvidenceId)
            expect(assignment).toContain(plan)
            expect(assignment).toContain('design_review')
            const decisions = [{ title: 'design_review', situation: '核对本次发布方案', chosen: 'approved',
              rationale: '版本检查和失败后的恢复步骤齐全。', evidence: valid ? planEvidenceId : 'different-plan' }]
            await expect(turn.tool('orchestrator_report', { state: 'progress', summary: '仍在核对。', decisions }))
              .rejects.toThrow(/完整评审/)
            await turn.tool('orchestrator_report', { state: 'ready', summary: '已独立核对，方案可执行。',
              decisions })
          } else if (workers.length === 1) {
            await turn.tool('orchestrator_report', { state: 'ready', summary: plan })
          } else {
            expect(workers).toEqual([planner, reviewer, executor])
            expect(turn.policy.allowedTools).toContain('write')
            if (id === 'peer') {
              const task = nodes.peer['original'].runtime.store.tickets.get(card.ticket_id)!
              const owner = nodes.parent['original'].runtime.store.tickets.list()[0]!
              expect(turn.policy.documentOnly).toBeUndefined()
              expect(delegatedWorkOf(task)).toMatchObject({ kind: 'execution', requiresDesignReview: true,
                designApproval: { planEvidenceId, reviewerInstanceId: reviewer, acceptanceSpecDigest: designDigest('parent', owner.id) } })
            } else expect(JSON.stringify(card.remaining_work)).toContain(planEvidenceId)
            await turn.tool('orchestrator_report', { state: 'ready', summary: '已在测试环境验证方案的执行步骤。' })
          }
          return
        }
        if (id === 'peer') { await routeOriginal(turn, '处理指定方案'); return }
        if (card.kind === 'candidate') {
          expect(card.riskProfile).toMatchObject({ firstStage: 'planning', requiresDesignReview: true })
          workRef = card.attribution.workRef
          await routeOriginal(turn, '准备发布方案', planner === 'parent' ? undefined : planner)
          return
        }
        if (card.kind !== 'result_review') return
        const decide = (decision: object) => turn.tool('orchestrator_result_review', {
          ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id, decision,
        })
        if (workers.length === 1) {
          expect(card.summary).toContain(plan)
          expect(card.planEvidenceId).toBe(card.evidence_ref)
          planEvidenceId = card.planEvidenceId
          expect(planEvidenceId).toBeTruthy()
          await expect(decide({ kind: 'accept', summary: '直接完成。' })).rejects.toThrow(/方案|评审/)
          expect(card.nextStage).toBe('design_review')
          const review = { kind: 'continue', summary: '方案需要独立评审。', instructions: '核对恢复步骤。' }
          await expect(decide({ ...review, ...(planner === 'peer' && { target_instance_id: planner }) })).rejects.toThrow(/其他部门|独立评审|自行评审/)
          expect((await nodes.parent.state()).tickets[0]!.assignments).toHaveLength(1)
          await decide({ ...review, ...(reviewer === 'peer' && { target_instance_id: reviewer }) })
        } else if (workers.length === 2) {
          expect(card.planEvidenceId).toBe(planEvidenceId)
          expect(card.reviewerInstanceId).toBe(reviewer)
          if (!valid) {
            expect(card.producer_state).toBe('blocked')
            expect(card.nextStage).toBe('planning')
            await expect(decide({ kind: 'continue', target_instance_id: reviewer, summary: '直接执行。', instructions: '继续。' }))
              .rejects.toThrow(/独立评审/)
            accepted = true
            return
          }
          expect(card.nextStage).toBe('execution')
          await decide({ kind: 'continue', summary: '指定方案已通过独立评审。', instructions: '按已通过评审的方案执行。',
            ...(executor === 'peer' && { target_instance_id: executor }) })
        } else {
          await acceptOriginalReview(turn, '已完成指定方案的执行验证。')
          accepted = true
        }
      })
      errors.push(native.errors)
      nodes[id] = createProcessRuntime(config, host, { native: native.native })
      await nodes[id].ready
    }
    const text = executor === 'peer' ? '数据库迁移' : '部署到生产环境'
    await nodes.parent.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'conversation', userMessageId: 'deployment', source: 'user', text, at: new Date().toISOString() } })
    await vi.waitFor(() => { expect(errors.flat()).toEqual([]); expect(accepted).toBe(true) }, { timeout: 15_000 })
    const app = nodes.parent['original'].runtime, [ticket] = app.store.tickets.list()
    expect(workers).toEqual(valid ? [planner, reviewer, executor] : [planner, reviewer])
    expect(ticket!.assignments).toHaveLength(valid ? 3 : 2)
    expect(ticket!.assignments[0]!.resultReviews![0]!.evidenceRef).toBe(planEvidenceId)
    const ledger = new DecisionLedger(app.store, 'parent').forWork(workRef)
    expect(ledger.slice(0, 2)).toMatchObject([
      { ordinal: 1, stage: 'planning', targets: [planner] },
      { ordinal: 2, stage: 'design_review', planEvidenceId, reviewerInstanceId: reviewer, nextAssignmentId: ticket!.assignments[1]!.id },
    ])
    if (valid) expect(ledger[2]).toMatchObject({ ordinal: 3, stage: 'execution', planEvidenceId,
      reviewerInstanceId: reviewer, reviewDecisionId: expect.stringMatching(/^dec-/), nextAssignmentId: ticket!.assignments[2]!.id })
    else expect(ledger).toHaveLength(2)
  } finally {
    for (const node of Object.values(nodes).reverse()) await node.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
