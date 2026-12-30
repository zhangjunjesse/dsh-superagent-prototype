import { describe, expect, it } from 'vitest'
import { AcceptanceSpecInputSchema, AcceptanceSpecSchema, acceptanceSpecDigest,
  revalidateCandidate, verifyAcceptanceCoverage, type AcceptanceEvidence } from '../src/core/acceptance-spec.ts'
import { dispatchAcceptance } from '../src/core/dispatch.ts'
import { preflightPull, type PullPreflight } from '../src/process-runtime/pr-preflight.ts'
import { feishu, startRuntime } from './fixtures/host.ts'

const requirements = () => ({
  criteria: [{ id: 'open', description: '能从首页打开提醒' }, { id: 'once', description: '积分只计一次' }],
  mandatoryIds: ['open', 'once'], forbiddenChanges: ['不得扩大访问权限'], targetMilestone: 'pr_ready' as const,
})
const spec = AcceptanceSpecSchema.parse(requirements())
const proof = (criterionId: string, evidenceRef = 'qa/' + criterionId): AcceptanceEvidence =>
  ({ criterionId, evidenceRef, verdict: 'passed' })
const pull: PullPreflight = {
  repoId: 'reminders', prNumber: 42, baseRef: 'main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
  candidateTreeSha: 'c'.repeat(40), changedFiles: 3, state: 'open', isDraft: false, mergeable: true,
  requiredChecks: ['build', 'test'], statusCheckRollup: [
    { context: 'build', state: 'SUCCESS' }, { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ],
  testsCommitted: true, selfTestEvidence: spec.mandatoryIds.map(id => proof(id, 'dev/' + id)),
}
const binding = { repoId: pull.repoId, baseRef: pull.baseRef, baseSha: pull.baseSha, headSha: pull.headSha,
  candidateTreeSha: pull.candidateTreeSha, acceptanceSpecDigest: spec.acceptanceSpecDigest }

describe('AcceptanceSpec', () => {
  it('copies and freezes the nested criteria and can validate the stored snapshot without changing its digest', () => {
    const source = requirements(), original = AcceptanceSpecSchema.parse(source)
    source.criteria[0]!.description = '改成只查接口'
    source.mandatoryIds.pop()
    source.forbiddenChanges.length = 0
    expect(original).toEqual(spec)
    const persisted = AcceptanceSpecSchema.parse(JSON.parse(JSON.stringify(original)))
    expect(persisted).toEqual(original)
    for (const value of [persisted, persisted.criteria, ...persisted.criteria, persisted.mandatoryIds, persisted.forbiddenChanges])
      expect(Object.isFrozen(value)).toBe(true)
    expect(AcceptanceSpecInputSchema.safeParse(persisted).success).toBe(false)
  })

  it('covers every requirement, including forbidden changes and the target milestone, independently of object key order', () => {
    const { criteria, mandatoryIds, forbiddenChanges, targetMilestone } = requirements()
    const reordered = { targetMilestone, forbiddenChanges, mandatoryIds, criteria: criteria.map(({ id, description }) => ({ description, id })) }
    expect(acceptanceSpecDigest(reordered)).toMatch(/^[a-f0-9]{64}$/)
    expect(acceptanceSpecDigest(reordered)).toBe(spec.acceptanceSpecDigest)
    for (const update of [{ mandatoryIds: ['open'] }, { forbiddenChanges: [] }, { targetMilestone: 'merged' },
      { criteria: criteria.map(item => ({ ...item, description: item.description + '。' })) }]) {
      expect(AcceptanceSpecSchema.parse({ ...reordered, ...update }).acceptanceSpecDigest).not.toBe(spec.acceptanceSpecDigest)
      expect(AcceptanceSpecSchema.safeParse({ ...spec, ...update }).success).toBe(false)
    }
  })

  it.each(['demo_only', 'pr_ready', 'merged', 'deployed_prod'])('keeps target milestone %s', targetMilestone => {
    expect(AcceptanceSpecSchema.parse({ ...requirements(), targetMilestone }).targetMilestone).toBe(targetMilestone)
  })

  it.each([
    { criteria: [] }, { mandatoryIds: [] }, { mandatoryIds: ['missing'] }, { mandatoryIds: ['open', 'open'] },
    { criteria: [...spec.criteria, spec.criteria[0]] }, { criteria: [{ id: 'open', description: ' ' }, spec.criteria[1]] },
    { forbiddenChanges: ['  '] }, { targetMilestone: 'published' }, { explicitReleaseApproval: true },
  ])('rejects contradictory, empty and unauthorized fields %j', update => {
    expect(AcceptanceSpecSchema.safeParse({ ...requirements(), ...update }).success).toBe(false)
  })

  it('R-09: 100 passing tests cannot substitute for the missing end-user criterion', () => {
    const suite = Array.from({ length: 100 }, (_, i) => ({ id: 'unit-' + i, description: '检查函数 ' + i }))
    const complete = AcceptanceSpecSchema.parse({ ...requirements(), criteria: [...suite, ...spec.criteria] })
    const passed = suite.map(item => proof(item.id))
    expect(verifyAcceptanceCoverage(complete, [...passed, proof('open')])).toBe(false)
    expect(verifyAcceptanceCoverage(complete, [...passed, proof('open'), proof('once')])).toBe(true)
    expect(verifyAcceptanceCoverage(complete, [proof('once'), proof('open')])).toBe(true)
  })

  it('rejects failed, contradictory, borrowed, corrupt and stale criterion evidence', () => {
    for (const invalid of [[], [proof('open')], [proof('once', ' ')], [proof('once', 'qa/open')],
      [{ ...proof('once'), verdict: 'failed' as const }], [proof('once'), proof('once', 'different')],
      [proof('once'), proof('unknown')]]) {
      expect(verifyAcceptanceCoverage(spec, [proof('open'), ...invalid])).toBe(false)
    }
    expect(verifyAcceptanceCoverage({ ...spec, mandatoryIds: ['open'] }, [proof('open')])).toBe(false)
  })
})

describe('AcceptanceSpec dispatch', () => {
  it('refuses a missing or stale source digest even if the router supplies valid criteria', () => {
    for (const source of [{ ...spec, acceptanceSpecDigest: undefined }, { ...spec, mandatoryIds: ['open'] }]) {
      expect(() => dispatchAcceptance(requirements(), source as typeof spec)).toThrow(expect.objectContaining({ code: 'invalidDispatch' }))
    }
  })

  it('keeps malformed and authority-bearing specs out of the store without discarding a valid sibling decision', async () => {
    const host = await startRuntime()
    try {
      type RouteSchema = { parameters: { properties: { decisions: { items: { properties: {
        acceptanceSpec: { properties: Record<string, unknown> }
      } } } } } }
      const route = host.tools.get(host.runtime.masterId)!.get('orchestrator_route') as unknown as RouteSchema
      const schema = route.parameters.properties.decisions.items.properties.acceptanceSpec
      expect(schema).not.toHaveProperty('default')
      expect(Object.keys(schema.properties).sort()).toEqual(['criteria', 'forbiddenChanges', 'mandatoryIds', 'targetMilestone'])
      expect(JSON.stringify(schema)).not.toContain('"readOnly":true')
      const triggers = ['211', '212', '213'].map(id => feishu(id, '@bot 检查提醒功能。'))
      for (const trigger of triggers) host.runtime.receive(trigger)
      await host.runtime.idle()
      const items = [{ ...requirements(), mandatoryIds: [] }, { ...requirements(), explicitReleaseApproval: true }, requirements()]
      const decisions = items.map((acceptanceSpec, i) => ({ kind: 'accept', trigger_id: triggers[i]!.id, title: '检查提醒',
        acknowledgement: '我会核对提醒功能。', worktree_name: 'verify-reminders', acceptanceSpec }))
      const result = await host.runTool(host.runtime.masterId, 'orchestrator_route', { decisions })
      expect(result).toMatchObject({ results: [{ refused: expect.any(String) }, { refused: expect.any(String) }, { decision: 'accept' }] })
      await host.runtime.idle()
      expect(host.runtime.store.tickets.list()).toMatchObject([{ origin: { triggerId: triggers[2]!.id }, acceptanceSpec: spec }])
    } finally { await host.stop() }
  })

  it('preserves the tool field through routing, storage and retry and rejects a replay that drops a mandatory item', async () => {
    const host = await startRuntime()
    try {
      const trigger = feishu('201', '@bot 修复提醒重复计分的问题。')
      host.runtime.receive(trigger)
      await host.runtime.idle()
      const item = { kind: 'accept', trigger_id: trigger.id, title: '提醒计分', worktree_name: 'fix-reminders',
        acknowledgement: '我会修复重复计分的问题。', acceptanceSpec: requirements() }
      const accepted = await host.route(item)
      await host.runtime.idle()
      const id = (accepted.ticket as { ticket_id: string }).ticket_id
      const saved = () => host.runtime.store.tickets.get(id)!
      expect(saved()).toMatchObject({ acceptanceSpec: spec, assignments: [{ acceptanceSpec: spec }] })
      expect(saved().execution?.assignment).toContain(JSON.stringify({ acceptanceSpec: spec }))
      expect(await host.route(item)).toMatchObject({ ticket: { ticket_id: id } })
      await expect(host.route({ ...item, acceptanceSpec: { ...requirements(), mandatoryIds: ['open'] } })).rejects.toThrow()
      expect(host.runtime.store.tickets.list()).toHaveLength(1)
      await host.runTool('worker-' + id, 'orchestrator_report', { state: 'failed', summary: '运行测试时连接中断。' })
      await host.runTool(host.runtime.masterId, 'orchestrator_ticket_retry', { ticket_id: id })
      await host.runtime.idle()
      expect(saved()).toMatchObject({ acceptanceSpec: spec, assignments: [{ acceptanceSpec: spec }, { acceptanceSpec: spec }] })
    } finally { await host.stop() }
  })

  it('inherits the original command spec when omitted and refuses a router override or conflicting source replay', async () => {
    const host = await startRuntime()
    try {
      const trigger = feishu('202', '@bot 修复提醒重复计分的问题。')
      trigger.dispatch = { operation: 'new', commandId: 'reminders', payloadHash: 'original', expectedInitialRecipients: [], acceptanceSpec: spec }
      host.runtime.receive(trigger)
      await host.runtime.idle()
      const item = { kind: 'accept', trigger_id: trigger.id, title: '提醒计分', worktree_name: 'fix-reminders',
        acknowledgement: '我会修复重复计分的问题。' }
      const other = { ...requirements(), forbiddenChanges: [] }
      await expect(host.route({ ...item, acceptanceSpec: other })).rejects.toThrow()
      expect(host.runtime.store.tickets.list()).toHaveLength(0)
      await host.route(item)
      await host.runtime.idle()
      expect(() => host.runtime.receive({ ...trigger, dispatch: { ...trigger.dispatch!, acceptanceSpec: AcceptanceSpecSchema.parse(other) } }))
        .toThrow()
      expect(host.runtime.store.tickets.list()).toMatchObject([{ acceptanceSpec: spec, assignments: [{ acceptanceSpec: spec }] }])
    } finally { await host.stop() }
  })
})

describe('PR preflight', () => {
  it('accepts consistent GitHub observations and rejects stale ref aliases, contradictory states and incomplete check runs', () => {
    const observed = { ...pull, state: 'OPEN', draft: false, merged: false, baseRefName: 'main', baseRefOid: pull.baseSha,
      headRefOid: pull.headSha, statusCheckRollup: [
        { __typename: 'StatusContext' as const, context: 'build', state: 'SUCCESS' },
        { __typename: 'CheckRun' as const, name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ] }
    expect(preflightPull(observed, spec, 'main')).toEqual(binding)
    for (const invalid of [{ draft: true }, { merged: true }, { baseRefName: 'release' }, { headRefOid: 'd'.repeat(40) },
      { baseRefOid: 'd'.repeat(40) }, { requiredChecks: [{ state: 'success', bucket: 'fail' }] },
      { requiredChecks: [{ __typename: 'CheckRun' as const, conclusion: 'SUCCESS' }] },
      { requiredChecks: [{ __typename: 'StatusContext' as const, status: 'SUCCESS' }] }]) {
      expect(() => preflightPull({ ...observed, ...invalid }, spec, 'main')).toThrow()
    }
  })

  it('binds a ready PR to the exact six fields and accepts positive checks in either CI format', () => {
    const candidate = preflightPull(pull, spec, 'main')
    expect(candidate).toEqual(binding)
    expect(Object.isFrozen(candidate)).toBe(true)
    for (const checks of [{ requiredChecks: undefined }, { requiredChecks: ['success'], statusCheckRollup: undefined },
      { requiredChecks: [{ status: 'passed', headSha: pull.headSha }], statusCheckRollup: undefined },
      { requiredChecks: [], statusCheckRollup: undefined }]) {
      expect(preflightPull({ ...pull, ...checks }, spec, 'main')).toEqual(binding)
    }
  })

  it.each([
    { changedFiles: 0 }, { changedFiles: -1 }, { changedFiles: 0.5 }, { prNumber: 0 }, { isDraft: true },
    { state: 'closed' }, { baseRef: 'staging' }, { hasConflicts: true }, { mergeable: false },
    { mergeable: 'CONFLICTING' }, { mergeable: 'UNKNOWN' }, { mergeable: undefined }, { mergeStateStatus: 'DIRTY' },
    { requiredChecks: ['failure'] }, { requiredChecks: [{ state: 'pending' }] }, { requiredChecks: ['missing'] },
    { requiredChecks: ['failure'], statusCheckRollup: [{ context: 'failure', state: 'SUCCESS' }] },
    { requiredChecks: undefined, statusCheckRollup: undefined }, { requiredChecks: [], statusCheckRollup: ['failure'] },
    { requiredChecks: [{ status: 'completed', conclusion: null }] }, { requiredChecks: [{ status: 'queued', conclusion: 'success' }] },
    { requiredChecks: [{ status: 'success', headSha: 'f'.repeat(40) }] },
    { statusCheckRollup: [{ context: 'build', state: 'success' }, { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }] },
    { selfTestEvidence: [] }, { selfTestEvidence: [proof('open')] }, { testsCommitted: false },
    { testsCommitted: undefined }, { testFilesChanged: 0 }, { testFilesChanged: 4 }, { testsCommitted: false, testFilesChanged: 1 },
    { currentBaseSha: 'f'.repeat(40) }, { acceptanceSpecDigest: 'f'.repeat(64) }, { headSha: pull.baseSha },
    { baseSha: 'bad' }, { headSha: '0'.repeat(40) }, { candidateTreeSha: 'f'.repeat(64) },
  ])('refuses an unverified candidate %j', overrides => {
    expect(() => preflightPull({ ...pull, ...overrides }, spec, 'main')).toThrow()
  })

  it('U-04: accepts observed regression files and refuses any flag that would waive committed tests', () => {
    const { testsCommitted: _, ...withoutTests } = pull
    expect(preflightPull({ ...withoutTests, testFilesChanged: 1 }, spec, 'main')).toEqual(binding)
    expect(() => preflightPull({ ...withoutTests, requiresRepositoryTests: false }, spec, 'main')).toThrow(/回归测试/)
    expect(() => preflightPull({ ...withoutTests, requiresRepositoryTests: true }, spec, 'main')).toThrow(/回归测试/)
  })

  it('requires consistent Git object formats, including for repositories using SHA-256', () => {
    const hashes = { baseSha: 'a'.repeat(64), headSha: 'b'.repeat(64), candidateTreeSha: 'c'.repeat(64) }
    const candidate = preflightPull({ ...pull, ...hashes, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }, spec, 'main')
    expect(candidate).toEqual({ ...binding, ...hashes })
    expect(revalidateCandidate(candidate, { ...candidate, currentBaseSha: hashes.baseSha })).toBe(true)
  })
})

describe('R-08: candidate revalidation', () => {
  it('rejects a one-commit main advance even when the observation still carries the original baseSha', () => {
    const { baseSha, ...other } = binding
    expect(revalidateCandidate(binding, binding)).toBe(true)
    expect(revalidateCandidate(binding, { ...other, currentBaseSha: baseSha })).toBe(true)
    expect(revalidateCandidate(binding, { ...binding, currentBaseSha: 'd'.repeat(40) })).toBe(false)
    expect(revalidateCandidate(binding, { ...binding, currentBaseSha: baseSha, baseSha: 'd'.repeat(40) })).toBe(false)
  })

  it.each([{ repoId: 'other' }, { baseRef: 'next' }, { baseSha: 'd'.repeat(40) }, { headSha: 'd'.repeat(40) },
    { candidateTreeSha: 'd'.repeat(40) }, { acceptanceSpecDigest: 'd'.repeat(64) }])('invalidates drift in %j', change => {
    expect(revalidateCandidate(binding, { ...binding, ...change })).toBe(false)
  })

  it('rejects a malformed candidate even when both reports contain the same empty tree hash', () => {
    const missing = { ...binding, candidateTreeSha: '' }
    expect(revalidateCandidate(missing, missing)).toBe(false)
  })
})
