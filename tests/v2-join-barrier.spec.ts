import { describe, expect, it } from 'vitest'
import { AcceptanceSpecSchema, revalidateCandidate, type AcceptanceSpec, type CandidateBinding } from '../src/core/acceptance-spec.ts'
import { JoinBarrier, joinBarrier, requestDynamicVerification, requiresMergeConfirmation,
  type JoinBarrierInput, type QaVerdict, type QualityVerdict, type ReleaseApproval } from '../src/core/join-barrier.ts'

function fixture(targetMilestone: AcceptanceSpec['targetMilestone'] = 'deployed_prod') {
  const spec = AcceptanceSpecSchema.parse({
    criteria: [{ id: 'entry', description: '用户可从首页打开订单' }, { id: 'save', description: '刷新后订单仍在' }],
    mandatoryIds: ['entry', 'save'], forbiddenChanges: ['不得扩大权限'], targetMilestone,
  })
  const binding: CandidateBinding = { repoId: 'orders', baseRef: 'main', baseSha: '1'.repeat(40), headSha: '2'.repeat(40),
    candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest }
  const qa: QaVerdict = { instanceId: 'independent-qa', binding, verdict: 'passed', suiteEvidence: 'run/100-passed',
    corePathEvidence: 'browser/trace', evidence: spec.mandatoryIds.map(criterionId => ({
      criterionId, verdict: 'passed', evidenceRef: 'browser/' + criterionId,
    })) }
  const review: QualityVerdict = { instanceId: 'quality', binding, verdict: 'passed', codeEvidence: 'static/code',
    permissionsEvidence: 'static/permissions', testIntegrityEvidence: 'static/tests',
    forbiddenChangeEvidence: [{ change: '不得扩大权限', unchanged: true, evidenceRef: 'static/grants' }] }
  const input: JoinBarrierInput = { authorInstanceId: 'developer', binding, spec, currentRemoteState: { ...binding },
    qa, review, action: 'merge', isSelfRepo: false }
  const approval: ReleaseApproval = { userId: 'owner', action: 'merge', manual: false, binding }
  return { input, qa, review, approval, binding }
}

const waiting = 'verified_waiting_user_confirm'
const status = (input: JoinBarrierInput) => joinBarrier.evaluate(input).status

describe('same-candidate parallel reviews', () => {
  it('waits for either producer, then stops for user confirmation and can re-evaluate after a reload', () => {
    const { input, approval } = fixture()
    for (const absent of ['qa', 'review']) expect(status({ ...input, [absent]: undefined, explicitReleaseApproval: approval })).toBe('pending')
    expect(joinBarrier.evaluate(input)).toEqual({ status: waiting, message: '验证已通过 · 等你确认合并/上线' })
    expect(new JoinBarrier().evaluate(JSON.parse(JSON.stringify(input)))).toEqual(joinBarrier.evaluate(input))
    expect(status({ ...input, explicitReleaseApproval: approval })).toBe('approved')
  })

  it('rejects a failed verdict, missing findings, a department covering two roles, and shared evidence', () => {
    const { input, qa, review, approval } = fixture()
    for (const patch of [
      { qa: { ...qa, verdict: 'failed' as const } }, { review: { ...review, verdict: 'failed' as const } },
      { review: { ...review, permissionsEvidence: '' } }, { review: { ...review, testIntegrityEvidence: ' ' } },
      { review: { ...review, codeEvidence: qa.suiteEvidence } }, { review: { ...review, instanceId: qa.instanceId } },
      { authorInstanceId: qa.instanceId }, { authorInstanceId: review.instanceId }, { authorInstanceId: '' },
      { qa: { ...qa, instanceId: ' developer ' } },
    ]) expect(status({ ...input, ...patch, explicitReleaseApproval: approval })).toBe('failed')
  })

  it('requires independent suite and real-path evidence plus every mandatory criterion even with 100 passing tests', () => {
    const { input, qa } = fixture()
    for (const patch of [
      { suiteEvidence: '' }, { corePathEvidence: undefined }, { corePathEvidence: qa.suiteEvidence },
      { evidence: qa.evidence.slice(0, 1) }, { evidence: [qa.evidence[0]!, qa.evidence[0]!] },
    ]) expect(status({ ...input, qa: { ...qa, ...patch } })).toBe('failed')
    expect(status({ ...input, qa: { ...qa, corePathEvidence: undefined, userJourneyEvidence: 'browser/second-route' } })).toBe(waiting)
  })

  it('checks each forbidden change against the original specification, including the finding itself', () => {
    const { input, review } = fixture()
    const proof = review.forbiddenChangeEvidence![0]!
    for (const forbiddenChangeEvidence of [[], [{ ...proof, unchanged: false }], [{ ...proof, change: '只需检查能否打开页面' }], [proof, proof]])
      expect(status({ ...input, review: { ...review, forbiddenChangeEvidence } })).toBe('failed')
    expect(status({ ...input, spec: { ...input.spec, forbiddenChanges: [] } })).toBe('stale')
  })

  it('rejects a single generic finding reused across independent checks even after approval', () => {
    const { input, approval, qa, review } = fixture()
    const approved = { ...input, explicitReleaseApproval: approval }
    for (const ref of [review.permissionsEvidence, review.testIntegrityEvidence, review.forbiddenChangeEvidence![0]!.evidenceRef])
      expect(status({ ...approved, review: { ...review, codeEvidence: ref } })).toBe('failed')
    expect(status({ ...approved, qa: { ...qa, suiteEvidence: qa.evidence[0]!.evidenceRef } })).toBe('failed')
  })

  it('invalidates an approved candidate when main advances after both reviewers pass', () => {
    const { input, approval, binding } = fixture()
    const approved = { ...input, explicitReleaseApproval: approval }
    expect(status(approved)).toBe('approved')
    const currentRemoteState = { ...binding, currentBaseSha: '4'.repeat(40) }
    expect(revalidateCandidate(binding, currentRemoteState)).toBe(false)
    expect(requiresMergeConfirmation({ ...approved, currentRemoteState })).toBe(true)
    expect(status({ ...approved, currentRemoteState })).toBe('stale')
    const rebased = { ...binding, baseSha: currentRemoteState.currentBaseSha }
    expect(status({ ...approved, binding: rebased, currentRemoteState: rebased })).toBe('stale')
  })

  it.each([
    ['repoId', 'other'], ['baseRef', 'develop'], ['baseSha', '5'.repeat(40)], ['headSha', '6'.repeat(40)],
    ['candidateTreeSha', '7'.repeat(40)], ['acceptanceSpecDigest', '8'.repeat(64)],
  ])('fences %s on both verdicts, current observation and explicit approval', (field, value) => {
    const { input, qa, review, approval, binding } = fixture()
    const changed = { ...binding, [field]: value }
    expect(status({ ...input, qa: { ...qa, binding: changed } })).toBe('stale')
    expect(status({ ...input, review: { ...review, binding: changed } })).toBe('stale')
    expect(status({ ...input, currentRemoteState: changed, explicitReleaseApproval: approval })).toBe('stale')
    expect(status({ ...input, explicitReleaseApproval: { ...approval, binding: changed } })).toBe(waiting)
  })

  it('does not accept missing observations or partially deserialized verdict identities', () => {
    const { input, qa, review, approval } = fixture()
    for (const missing of [undefined, null, {}]) {
      for (const patch of [{ binding: missing }, { currentRemoteState: missing }, { spec: missing },
        { qa: { ...qa, binding: missing } }, { review: { ...review, binding: missing } }])
        expect(status({ ...input, ...patch, explicitReleaseApproval: approval } as JoinBarrierInput)).toBe('stale')
    }
  })
})

describe('targeted QA reproduction', () => {
  const dynamicCases = [
    { id: 'retry', reason: '测试替换了网络请求', action: '断网后恢复并重试', expected: '只有一张订单' },
    { id: 'guest', reason: '权限检查有变化', action: '访客查看订单', expected: '看不到订单内容' },
  ]
  it('keeps the static review and requests each specific check from QA even if review finishes first', () => {
    const { input, qa, review, approval } = fixture()
    const requested = { ...review, dynamicCases }
    const request = requestDynamicVerification(requested)
    const current = { ...input, review: requested, explicitReleaseApproval: approval }
    expect(requestDynamicVerification({ ...requested, reviewMode: 'static' })).toEqual(request)
    expect(Object.isFrozen(request.dynamicCases[0])).toBe(true)
    expect(joinBarrier.evaluate({ ...current, qa: undefined })).toMatchObject({
      status: 'dynamic_verification_required', dynamicReviewRequest: request,
    })
    const dynamicEvidence = dynamicCases.map(item => ({ requestId: request.requestId, caseId: item.id, verdict: 'passed' as const,
      evidenceRef: 'reproduction/' + item.id }))
    const partial = joinBarrier.evaluate({ ...current, qa: { ...qa, dynamicEvidence: dynamicEvidence.slice(0, 1) } })
    expect(partial.status).toBe('dynamic_verification_required')
    expect(partial.dynamicReviewRequest).toEqual({ ...request, dynamicCases: [dynamicCases[1]] })
    expect(status({ ...current, qa: { ...qa, dynamicEvidence: [...dynamicEvidence].reverse() } })).toBe('approved')
    expect(status({ ...current, qa: { ...qa, dynamicEvidence: [{ ...dynamicEvidence[0]!, verdict: 'failed' }] } })).toBe('failed')
  })

  it('rejects replay against edited instructions, duplicate checks, copied evidence, and unrequested cases', () => {
    const { input, qa, review } = fixture()
    const requested = { ...review, dynamicCases }
    const { requestId } = requestDynamicVerification(requested)
    const first = { requestId, caseId: 'retry', verdict: 'passed' as const, evidenceRef: 'trace/retry' }
    const second = { ...first, caseId: 'guest', evidenceRef: 'trace/guest' }
    const completed = { ...input, review: requested, qa: { ...qa, dynamicEvidence: [first, second] } }
    expect(status(completed)).toBe(waiting)
    expect(status({ ...completed, review: { ...requested, dynamicCases: [{ ...dynamicCases[0]!, expected: '两张订单' }, dynamicCases[1]!] } })).toBe('stale')
    expect(status({ ...completed, review })).toBe('stale')
    for (const patch of [{ caseId: first.caseId }, { caseId: 'foreign' }, { requestId: 'old' },
      { evidenceRef: qa.suiteEvidence }, { evidenceRef: first.evidenceRef }, { evidenceRef: review.codeEvidence }])
      expect(status({ ...completed, qa: { ...qa, dynamicEvidence: [first, { ...second, ...patch }] } })).toBe('stale')
    for (const cases of [[dynamicCases[0]!, dynamicCases[0]!], [{ ...dynamicCases[0]!, reason: ' ' }]]) {
      expect(() => requestDynamicVerification({ ...review, dynamicCases: cases })).toThrow()
      expect(status({ ...input, review: { ...review, dynamicCases: cases } })).toBe('failed')
    }
  })
})

describe('release authority', () => {
  it('requires separate approvals and a manual user decision before switching SuperJarvis production', () => {
    const { input, approval } = fixture()
    const deploy = { ...input, action: 'deploy' as const }
    const explicitReleaseApproval = { ...approval, action: deploy.action }
    expect(status({ ...deploy, explicitReleaseApproval: approval })).toBe(waiting)
    expect(status({ ...input, explicitReleaseApproval })).toBe(waiting)
    expect(status({ ...deploy, explicitReleaseApproval })).toBe('approved')
    expect(status({ ...deploy, isSelfRepo: true, explicitReleaseApproval })).toBe(waiting)
    expect(status({ ...deploy, isSelfRepo: true, explicitReleaseApproval: { ...explicitReleaseApproval, manual: true } })).toBe('approved')
    for (const invalid of [true, { ...approval, userId: '' }, { ...approval, manual: 'yes' }, { ...approval, action: 'release' }])
      expect(status({ ...input, explicitReleaseApproval: invalid as ReleaseApproval })).toBe(waiting)
  })

  it('does not expand a demo, PR or merge-only milestone into a release', () => {
    for (const milestone of ['demo_only', 'pr_ready', 'merged'] as const) {
      const { input, approval } = fixture(milestone)
      expect(status({ ...input, explicitReleaseApproval: approval })).toBe(milestone === 'merged' ? 'approved' : waiting)
      expect(status({ ...input, action: 'deploy', explicitReleaseApproval: { ...approval, action: 'deploy', manual: true } })).toBe(waiting)
    }
  })
})

describe('handOffIssue diagnostics', () => {
  it('reports missing verification files and Zod field paths consistently with canHandOff', () => {
    const { input, qa, review } = fixture('pr_ready')
    expect(joinBarrier.handOffIssue(input, 'verifier')).toBeUndefined()
    expect(joinBarrier.handOffIssue(input, 'reviewer')).toBeUndefined()
    expect(joinBarrier.canHandOff(input, 'verifier')).toBe(true)
    expect(joinBarrier.canHandOff(input, 'reviewer')).toBe(true)

    const missingQa = joinBarrier.handOffIssue({ ...input, qa: undefined }, 'verifier')
    expect(missingQa).toMatchObject({ status: 'failed' })
    expect(missingQa?.message).toContain('verification/qa.json')
    expect(joinBarrier.canHandOff({ ...input, qa: undefined }, 'verifier')).toBe(false)

    const missingReview = joinBarrier.handOffIssue({ ...input, review: undefined }, 'reviewer')
    expect(missingReview).toMatchObject({ status: 'failed' })
    expect(missingReview?.message).toContain('verification/quality.json')
    expect(joinBarrier.canHandOff({ ...input, review: undefined }, 'reviewer')).toBe(false)

    const badReview = joinBarrier.handOffIssue({ ...input, review: { ...review, codeEvidence: '' } }, 'reviewer')
    expect(badReview).toMatchObject({ status: 'failed' })
    expect(badReview?.message).toContain('review.codeEvidence')

    const dynamicCases = [{ id: 'case-1', reason: '需要实测', action: '点击提交', expected: '正常保存' }]
    const req = requestDynamicVerification({ ...review, dynamicCases })
    const dynamicQa = { ...qa, dynamicEvidence: [{ requestId: req.requestId, caseId: 'case-1', verdict: 'passed' as const, evidenceRef: 'qa/dyn' }] }
    expect(joinBarrier.handOffIssue({ ...input, qa: dynamicQa, review: undefined }, 'verifier')).toMatchObject({ status: 'failed' })
    expect(joinBarrier.handOffIssue({ ...input, qa: dynamicQa, review: { ...review, dynamicCases } }, 'verifier')).toBeUndefined()
    expect(joinBarrier.canHandOff({ ...input, qa: dynamicQa, review: { ...review, dynamicCases } }, 'verifier')).toBe(true)
  })
})
