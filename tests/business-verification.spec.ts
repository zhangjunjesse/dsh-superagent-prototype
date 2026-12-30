/** A controlled observer supplies original job events. No external service or business claim. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Store as CoreStore } from '../src/app/store.ts'
import type { Ticket, Trigger } from '../src/core/index.ts'
import { AcceptanceSpecSchema } from '../src/core/acceptance-spec.ts'
import { deriveAcceptance } from '../src/core/dispatch.ts'
import { bindCompletionPolicy, completionContext, stageContext } from '../src/core/completion-policy.ts'
import { verifiedPullRef } from '../src/core/pull-registry.ts'
import { businessReviewOnly, diffIdentity, requireStageAcceptance, type CandidateObservation } from '../src/core/stage.ts'
import { fingerprint, UserContextSchema, type BusinessPlan, type GatewayEvent } from '../src/jarvis-gateway/contracts.ts'
import { GatewayLedger } from '../src/jarvis-gateway/ledger.ts'
import { jarvisKind, triggerFor } from '../src/jarvis-gateway/source.ts'
import { assessBusiness, BusinessVerification, type BusinessQuery, type StageQuery, type StageResponse } from '../src/process-runtime/business-verification.ts'
import { pinPull } from '../src/process-runtime/pull-policy.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import { acceptOriginalReview, controlledNative, routeOriginal } from './fixtures/native-ports.ts'
import { browserJob, browserObservations, browserStep } from './fixtures/business-observations.ts'

const plan: BusinessPlan = { requirementsRevision: 'a'.repeat(64), version: 'released', checks: [
  { ...browserStep, id: '可见操作入口', action: 'click', expected: 'visible' },
  { ...browserStep, id: '刷新后积分正确', action: 'reload', expected: '42' },
] }
const requirements = { matterId: 'm-abc', requirementsRevision: 'a'.repeat(64), targetMilestone: '提交待审 PR',
  scope: '从用户首页进入提醒', acceptanceCriteria: '可见操作入口；刷新后积分正确', requiredChecks: ['可见操作入口', '刷新后积分正确'], plan }
const producer = { instanceId: 'test', assignmentId: 'assignment', ticketId: 'test-ticket' }
const query: BusinessQuery = { workRef: 'work', ticketId: 'original', decisionId: 'decision', assignmentId: 'parent',
  reviewId: 'review', evidenceRef: 'evidence', requirements, producers: [producer] }
function fixture(q = query) {
  return browserObservations(q, q.producers[0]!, plan.checks, 'released')
}

it.each([
  ['pr_ready', 'pr_ready'], ['提交待审 PR', 'pr_ready'], ['merged', 'merged'], ['已合并', 'merged'], ['合并 main', 'merged'],
  ['deployed_prod', 'deployed_prod'], ['已上线生产', 'deployed_prod'], ['更新生产', 'deployed_prod'],
  ['交互 Demo', 'demo_only'],
] as const)('F01 · a manual matter review cannot substitute for the %s milestone', async (targetMilestone, expected) => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-review-')), store = new CoreStore(join(dir, 'state.sqlite'))
  const id = 'matter', at = new Date().toISOString(), actor = { source: 'jarvis', id: 'owner' }
  const { plan: _, ...manual } = { ...requirements, targetMilestone }
  const trigger: Trigger = { id, source: 'jarvis', actor, human: true, threads: [{ source: 'jarvis', id }],
    text: '按原目标完成', at, meta: { workRef: 'work', userContext: { requirements: manual } } }
  const ticket: Ticket = { id, title: id, decisionId: id, channels: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    origin: { triggerId: id, triggerIds: [id] }, mandate: { actor, scope: id, strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' } },
    assignments: [{ id, state: 'running', createdAt: at, report: { state: 'waiting', summary: id, at },
      resultReviews: [{ id, at, evidenceRef: id, contextRef: id, summary: id }] }] }
  const observeStage = vi.fn(async (q: StageQuery) => ({ observation: {}, queryDigest: fingerprint(q), sources: [] }))
  const business = vi.fn(async () => undefined)
  const owner = new BusinessVerification(store, Object.assign(business, { observeStage }), () => [])
  try {
    store.triggers.save(trigger)
    expect(pinPull(store, ticket, true)).toBe(true)
    const assignment = ticket.assignments[0]!, review = assignment.resultReviews![0]!
    const spec = deriveAcceptance(ticket, trigger)!
    expect(spec.targetMilestone).toBe(expected)
    ticket.acceptanceSpec = assignment.acceptanceSpec = spec
    bindCompletionPolicy(ticket, true)
    review.stageContext = stageContext(ticket)
    if (expected !== 'demo_only') {
      expect(ticket.matterAcceptanceDigest).toBeUndefined()
      // A pre-fix snapshot can already contain a matching digest and an earlier manual decision.
      ticket.matterAcceptanceDigest = spec.acceptanceSpecDigest
      review.matterReviewContext = completionContext(ticket)
      expect(businessReviewOnly(ticket)).toBe(false)
      expect(() => requireStageAcceptance(ticket)).toThrow()
    }
    store.tickets.save(ticket)
    await owner.refresh(id, id, id)
    const current = store.tickets.get(id)!
    const verify = () => owner.verify(current, current.assignments[0]!)
    expect(business).not.toHaveBeenCalled()
    if (expected === 'demo_only') {
      expect(observeStage).not.toHaveBeenCalled()
      expect(() => requireStageAcceptance(current)).not.toThrow()
      expect(verify).not.toThrow()
    } else {
      expect(observeStage).toHaveBeenCalledOnce()
      expect(() => requireStageAcceptance(current)).toThrow(/拉取请求/)
      expect(verify).toThrow(/拉取请求/)
      delete current.acceptanceSpec
      delete current.assignments[0]!.acceptanceSpec
      expect(verify).toThrow(/拉取请求/)
      store.tickets.save(current)
      await expect(owner.refresh(id, id, id)).rejects.toThrow(/拉取请求/)
    }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

function deploymentWithRename() {
  const dir = mkdtempSync(join(tmpdir(), 'review-rename-')), store = new CoreStore(join(dir, 'state.sqlite'))
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const spec = AcceptanceSpecSchema.parse({ targetMilestone: 'deployed_prod', forbiddenChanges: [],
    criteria: [{ id: 'cart', description: '购物车样式正确' }], mandatoryIds: ['cart'] })
  const target = { repoId: 'shop', prNumber: 7, baseRef: 'main', authorInstanceId: 'dev',
    qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
  const at = new Date().toISOString()
  const ticket: Ticket = { id: 'order', title: '订单', decisionId: 'decision', createdAt: at, updatedAt: at,
    origin: { triggerId: 'original', triggerIds: ['original'] }, channels: [], inputs: [], undelivered: [],
    mandate: { actor: { source: 'jarvis', id: 'owner' }, strength: 'explicit', policyVersion: 'v', scope: '订单', basis: { via: 'listed' } },
    acceptanceSpec: spec, joinBarrier: [target], assignments: [{ id: 'run', state: 'running', createdAt: at, acceptanceSpec: spec,
      report: { state: 'waiting', at, summary: '订单' }, resultReviews: [{ id: 'review', at, summary: '订单', evidenceRef: 'logs', contextRef: 'context' }] }] }
  const save = (current = ticket) => {
    current.assignments[0]!.resultReviews![0]!.stageContext = stageContext(current)
    store.tickets.save(current)
  }
  save()
  const binding = { repoId: target.repoId, baseRef: target.baseRef, baseSha: '1'.repeat(40), headSha: '2'.repeat(40),
    candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest }
  const sha = '4'.repeat(40), approval = { binding, manual: true, userId: 'owner' }
  const rename = { filename: 'src/basket.ts', previous_filename: 'src/cart.ts', status: 'renamed' }
  const test = 'tests/cart.spec.ts', css = 'src/shop.css'
  const flat = [rename.previous_filename, rename.filename, test]
  const build = { projectId: 'shop', repoId: binding.repoId, environment: 'production', baseSha: binding.baseSha,
    headSha: binding.headSha, files: [{ source: css, path: 'dist/shop.css', sha256: 'a'.repeat(64) }] }
  const candidate: CandidateObservation = { target, changedFilePaths: [rename, test, css],
    pull: { ...binding, prNumber: target.prNumber, state: 'open', isDraft: false, mergeable: true,
      changedFiles: 3, renamedFiles: 1, testsCommitted: true, requiredChecks: ['success'],
      selfTestEvidence: [{ criterionId: 'cart', verdict: 'passed', evidenceRef: 'dev/cart' }] },
    currentRemoteState: { ...binding, currentBaseSha: sha },
    qa: { instanceId: 'qa', binding, verdict: 'passed', suiteEvidence: 'suite', userJourneyEvidence: 'trace',
      evidence: [{ criterionId: 'cart', verdict: 'passed', evidenceRef: 'qa/cart' }] },
    review: { instanceId: 'quality', binding, verdict: 'passed', codeEvidence: 'code', permissionsEvidence: 'policy', testIntegrityEvidence: 'tests' },
    merge: { approval: { ...approval, action: 'merge' }, evidenceRef: 'merge/7' },
    mergedCommit: { sha, treeSha: binding.candidateTreeSha, evidenceRef: 'merge/7' },
    explicitReleaseApproval: { ...approval, action: 'deploy' } }
  const sources = ['qa', 'quality'].map(instanceId => ({ instanceId, ticketId: 'job-' + instanceId, assignmentId: 'run-' + instanceId }))
  const observeStage = vi.fn(async (q: StageQuery): Promise<StageResponse> =>
    ({ queryDigest: fingerprint(q), sources, observation: { candidates: [structuredClone(candidate)] } }))
  const owner = new BusinessVerification(store, Object.assign(async () => undefined, { observeStage }), () => sources)
  const remote = vi.fn(async () => candidate.currentRemoteState)
  const release = () => owner.beforeRelease(ticket.id, 'run', 'review', 'deploy', target, remote)
  const refresh = () => owner.refresh(ticket.id, 'run', 'review')
  const read = () => store.tickets.get(ticket.id)!
  const verify = (current = read()) => owner.verify(current, current.assignments.at(-1)!)
  return { binding, candidate, ticket, flat, rename, test, css, build, observeStage, remote, release, refresh, read, save, verify }
}

it.each(['flat-truncated', 'mixed-object', 'mixed-modified', 'mixed-companion', 'conflicting filename', 'conflicting oldPath'])(
  'R7-02 / R7-05 · rejects %s before deployment and on a live or saved review', async scenario => {
    const f = deploymentWithRename()
    const { candidate, rename, test, flat } = f
    const { previous_filename: from, filename: to } = rename
    delete candidate.pull.renamedFiles
    candidate.changedFilePaths = flat
    if (scenario === 'mixed-object') candidate.changedFilePaths = [from, to, { filename: test }]
    if (scenario === 'mixed-modified') candidate.changedFilePaths = [from, to, { filename: test, status: 'modified' }]
    if (scenario === 'mixed-companion') {
      candidate.changedFilePaths = [{ filename: from, status: 'added' }, to, test]
      candidate.pull.changedFilePaths = [from, { filename: to, status: 'modified' }, { filename: test, status: 'modified' }]
    }
    if (scenario.startsWith('conflicting')) {
      candidate.pull.renamedFiles = 1
      // Simulate malformed data from an untyped remote reader, despite a matching rename count.
      const entry = scenario === 'conflicting filename' ? { ...rename, status: 'modified' }
        : { oldPath: from, newPath: to, status: 'added' }
      Object.assign(candidate, { changedFilePaths: [entry, test, 'src/checkout.ts'] })
    }
    await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
    expect(f.remote).not.toHaveBeenCalled()
    candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
    await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
    const invalid = structuredClone(candidate)
    candidate.changedFilePaths = flat
    delete candidate.pull.changedFilePaths
    candidate.pull.renamedFiles = 0
    await f.refresh()
    expect(f.verify).not.toThrow()
    const saved = f.read(), review = saved.assignments[0]!.resultReviews![0]!
    delete review.candidateDiffs
    review.verification!.observation.candidates = [invalid]
    expect(() => f.verify(saved)).toThrow(/改动文件清单不完整/)
  })

it.each(['candidate', 'pull'])('R7-02 · one complete %s list with a destination-only companion establishes a rename', async source => {
  const f = deploymentWithRename()
  const full = [f.rename, { filename: f.css, status: 'modified' }, { filename: f.test, status: 'ADDED' }]
  const names = [f.test, f.css, f.rename.filename]
  f.candidate.changedFilePaths = source === 'candidate' ? full : names
  f.candidate.pull.changedFilePaths = source === 'pull' ? full : names
  delete f.candidate.pull.renamedFiles
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).resolves.toEqual(f.binding)
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  await expect(f.refresh()).rejects.toThrow(/静态文件/)
  f.candidate.assetManifest.deployed = structuredClone(f.build)
  await f.refresh()
  expect(f.verify).not.toThrow()
})

async function legacyFlatReview() {
  const f = deploymentWithRename()
  f.candidate.changedFilePaths = f.flat
  f.candidate.pull.renamedFiles = 0
  await f.refresh()
  const saved = f.read(), review = saved.assignments[0]!.resultReviews![0]!
  delete review.candidateDiffs
  const legacy = review.verification!.observation.candidates![0]!
  delete legacy.pull.renamedFiles
  return { ...f, saved, legacy }
}

it.each(['explicit zero', 'full statuses'])('R7-04 · %s backfills a matching legacy flat review without trusting the old list alone', async evidence => {
  const f = await legacyFlatReview()
  f.save(f.saved)
  delete f.candidate.pull.renamedFiles
  await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.remote).not.toHaveBeenCalled()
  if (evidence === 'explicit zero') f.candidate.pull.renamedFiles = 0
  else f.candidate.changedFilePaths = f.flat.map(filename => ({ filename, status: 'modified' }))
  await expect(f.release()).resolves.toEqual(f.binding)
  const review = f.read().assignments[0]!.resultReviews![0]!
  expect(review.candidateDiffs?.[diffIdentity(f.candidate)]).toMatchObject({
    changedFiles: 3, digest: fingerprint([...f.flat].sort()), renames: [],
  })
  delete f.candidate.pull.renamedFiles
  f.candidate.changedFilePaths = [...f.flat].reverse()
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  await f.refresh()
  expect(f.verify).not.toThrow()
  const latest = f.read(), earlier = f.saved.assignments[0]!.resultReviews![0]!
  earlier.id = 'legacy-review'
  latest.assignments[0]!.resultReviews!.unshift(earlier)
  expect(() => f.verify(latest)).not.toThrow()
  f.legacy.changedFilePaths = [f.rename.filename, f.test, 'src/other.ts']
  expect(() => f.verify(latest)).toThrow(/改动文件清单不完整/)
})

it('R7-04 · an empty refresh retains a legacy digest for comparison but cannot promote it to verified evidence', async () => {
  const f = await legacyFlatReview()
  f.save(f.saved)
  f.observeStage.mockImplementationOnce(async q => ({ queryDigest: fingerprint(q), sources: [], observation: { candidates: [] } }))
  await f.refresh()
  const review = f.read().assignments[0]!.resultReviews![0]!
  expect(review.candidateDiffs?.[diffIdentity(f.candidate)]).toEqual({ changedFiles: 3, legacyDigest: fingerprint([...f.flat].sort()) })
  delete f.candidate.pull.renamedFiles
  await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  f.candidate.pull.renamedFiles = 0
  f.candidate.changedFilePaths = [f.rename.filename, f.test, 'src/other.ts']
  await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.remote).not.toHaveBeenCalled()
  f.candidate.changedFilePaths = f.flat
  await expect(f.release()).resolves.toEqual(f.binding)
})

it.each(['truncated', 'duplicate', 'invalid path'])('R7-04 · an empty refresh retains a block for %s legacy history', async issue => {
  const f = await legacyFlatReview()
  const paths = f.flat.slice(0, 2)
  if (issue === 'duplicate') paths.push(paths[0]!)
  if (issue === 'invalid path') paths.push('../tests/cart.ts')
  f.legacy.changedFilePaths = paths
  f.save(f.saved)
  f.observeStage.mockImplementationOnce(async q => ({ queryDigest: fingerprint(q), sources: [], observation: { candidates: [] } }))
  await f.refresh()
  expect(f.read().assignments[0]!.resultReviews![0]!.candidateDiffs?.[diffIdentity(f.candidate)]).toBeNull()
  await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.remote).not.toHaveBeenCalled()
})

it.each(['expanded-none', 'expanded-digest', 'expanded-digest-current-full'])(
  'R8-04 · %s reconciles the old expanded paths only after a trusted rename observation', async scenario => {
    const f = await legacyFlatReview()
    const id = diffIdentity(f.candidate), paths = [f.css, ...f.flat], digest = fingerprint([...paths].sort())
    f.legacy.changedFilePaths = paths
    const review = f.saved.assignments[0]!.resultReviews![0]!
    if (scenario !== 'expanded-none') review.candidateDiffs = { [id]: digest }
    f.save(f.saved)

    f.candidate.assetManifest = { build: f.build }
    delete f.candidate.pull.renamedFiles
    f.candidate.changedFilePaths = [...paths].reverse()
    await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
    expect(f.remote).not.toHaveBeenCalled()

    if (scenario === 'expanded-digest-current-full') {
      f.candidate.changedFilePaths = [f.rename, { filename: f.test, status: 'added' }, { filename: f.css, status: 'modified' }]
    } else {
      f.candidate.pull.renamedFiles = 1
      f.candidate.changedFilePaths = [f.rename, f.test, f.css]
    }
    await expect(f.release()).resolves.toEqual(f.binding)
    expect(f.read().assignments[0]!.resultReviews![0]!.candidateDiffs?.[id]).toEqual({
      changedFiles: 3, digest, destinations: fingerprint([f.rename.filename, f.test, f.css].sort()),
      renames: [[f.rename.filename, f.rename.previous_filename]],
    })
    delete f.candidate.pull.renamedFiles
    f.candidate.changedFilePaths = paths
    f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
    await expect(f.refresh()).rejects.toThrow(/静态文件/)
    f.candidate.assetManifest.deployed = structuredClone(f.build)
    await f.refresh()
    expect(f.verify).not.toThrow()
  })

it.each(['valid', 'too many', 'duplicate', 'invalid path'])(
  'R8-04 · an empty refresh retains the correct constraint for %s expanded history', async scenario => {
    const f = await legacyFlatReview()
    const paths = [...f.flat, f.css]
    if (scenario === 'too many') paths.push('src/one.ts', 'src/two.ts', 'src/three.ts')
    if (scenario === 'duplicate') paths.push(f.css)
    if (scenario === 'invalid path') paths.push('../src/cart.ts')
    f.legacy.changedFilePaths = paths
    f.save(f.saved)
    f.observeStage.mockImplementationOnce(async q => ({ queryDigest: fingerprint(q), sources: [], observation: { candidates: [] } }))
    await f.refresh()
    const saved = f.read().assignments[0]!.resultReviews![0]!.candidateDiffs?.[diffIdentity(f.candidate)]
    expect(saved).toEqual(scenario === 'valid' ? { changedFiles: 3, legacyDigest: fingerprint([...paths].sort()) } : null)
    f.candidate.assetManifest = { build: f.build }
    f.candidate.pull.renamedFiles = 1
    f.candidate.changedFilePaths = [f.rename, 'tests/other.spec.ts', f.css]
    await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
    expect(f.remote).not.toHaveBeenCalled()
    f.candidate.changedFilePaths = [f.rename, f.test, f.css]
    if (scenario === 'valid') await expect(f.release()).resolves.toEqual(f.binding)
    else await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  })

it('R6-02 · a first flat-truncated list without a rename count cannot authorize or prove a deployment', async () => {
  const f = deploymentWithRename()
  f.candidate.changedFilePaths = f.flat
  delete f.candidate.pull.renamedFiles
  await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.remote).not.toHaveBeenCalled()
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.read().assignments[0]!.resultReviews![0]!.verification).toBeUndefined()
})

it('R6-02 · an explicit zero permits flat paths, then only the same verified diff can replay without a count', async () => {
  const f = deploymentWithRename()
  f.candidate.changedFilePaths = f.flat
  f.candidate.pull.renamedFiles = 0
  await expect(f.release()).resolves.toEqual(f.binding)
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  delete f.candidate.pull.renamedFiles
  f.candidate.changedFilePaths = [...f.flat].reverse()
  await f.refresh()
  expect(f.verify).not.toThrow()
  const saved = f.read()
  delete saved.assignments[0]!.resultReviews![0]!.candidateDiffs
  expect(() => f.verify(saved)).toThrow(/改动文件清单不完整/)
  f.candidate.changedFilePaths = [f.rename.filename, 'src/other.ts', f.test]
  await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
})

it('R6-02 · a previous zero-rename review permits an identical CSS diff but still requires the deployed files', async () => {
  const f = deploymentWithRename()
  f.candidate.changedFilePaths = [f.rename.filename, f.test, f.css]
  f.candidate.pull.renamedFiles = 0
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).resolves.toEqual(f.binding)
  const original = f.read().assignments[0]!.resultReviews![0]!
  original.id = 'earlier-review'
  delete original.candidateDiffs
  delete f.candidate.pull.renamedFiles
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  await expect(f.refresh()).rejects.toThrow(/静态文件/)
  f.candidate.assetManifest.deployed = structuredClone(f.build)
  await f.refresh()
  const ticket = f.read(), reviews = ticket.assignments[0]!.resultReviews!
  delete reviews[0]!.candidateDiffs
  reviews.unshift(original)
  expect(() => f.verify(ticket)).not.toThrow()
  original.verification!.observation.candidates![0]!.pull.headSha = '5'.repeat(40)
  expect(() => f.verify(ticket)).toThrow(/改动文件清单不完整/)
})

it.each(['flat-truncated', 'expanded'])('R5-02 · stops a %s rename before release even with a matching asset snapshot', async kind => {
  const f = deploymentWithRename()
  f.candidate.assetManifest = { build: f.build }
  if (kind === 'expanded') delete f.candidate.pull.renamedFiles
  f.candidate.changedFilePaths = kind === 'expanded' ? [...f.flat, f.css] : f.flat
  await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.remote).not.toHaveBeenCalled()
})

it('R5-02 · flat-after cannot erase a CSS change between deployment and the next observation of the same review', async () => {
  const f = deploymentWithRename()
  await expect(f.release()).rejects.toThrow(/构建的静态文件/)
  expect(f.remote).not.toHaveBeenCalled()
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).resolves.toEqual(f.binding)
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  delete f.candidate.assetManifest
  delete f.candidate.pull.renamedFiles
  f.candidate.changedFilePaths = f.flat
  await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.verify).toThrow()
  // A failed read must not replace the pre-deploy diff, even on retry.
  await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
  f.candidate.changedFilePaths = [{ filename: f.css, status: 'modified' }, { filename: f.test, status: 'added' },
    { oldPath: f.rename.previous_filename, newPath: f.rename.filename }]
  f.candidate.assetManifest = { build: f.build }
  await expect(f.refresh()).rejects.toThrow(/静态文件/)
  f.candidate.assetManifest.deployed = { ...f.build, files: [{ ...f.build.files[0]!, sha256: 'f'.repeat(64) }] }
  await expect(f.refresh()).rejects.toThrow(/静态文件/)
  f.candidate.assetManifest.deployed = structuredClone(f.build)
  await f.refresh()
  expect(f.verify).not.toThrow()
  const saved = f.read(), latest = saved.assignments[0]!.resultReviews![0]!.verification!.observation.candidates![0]!
  latest.changedFilePaths = f.flat
  delete latest.assetManifest
  expect(() => f.verify(saved)).toThrow(/改动文件清单不完整/)
})

it('R5-02 · a verified rename allows its exact expanded paths across refreshes but never a subsequent truncation', async () => {
  const f = deploymentWithRename()
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).resolves.toEqual(f.binding)
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  f.candidate.changedFilePaths = [f.css, ...f.flat]
  await expect(f.refresh()).rejects.toThrow(/静态文件/)
  f.candidate.assetManifest.deployed = structuredClone(f.build)
  await f.refresh()
  expect(f.verify).not.toThrow()
  delete f.candidate.pull.renamedFiles
  f.candidate.changedFilePaths = [...f.flat, f.css]
  await f.refresh()
  expect(f.verify).not.toThrow()
  for (const paths of [f.flat, [...f.flat, 'src/other.css'], [...f.flat, f.css, f.css]]) {
    f.candidate.changedFilePaths = paths
    await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
  }
})

it('R5-02 · an earlier structured review can verify a legacy expanded list on the same candidate', async () => {
  const f = deploymentWithRename()
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).resolves.toEqual(f.binding)
  const original = f.read().assignments[0]!.resultReviews![0]!
  original.id = 'earlier-review'
  delete original.candidateDiffs
  f.candidate.changedFilePaths = [...f.flat, f.css]
  f.candidate.assetManifest.deployed = structuredClone(f.build)
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  await f.refresh()
  const ticket = f.read(), reviews = ticket.assignments[0]!.resultReviews!
  delete reviews[0]!.candidateDiffs
  expect(() => f.verify(ticket)).toThrow(/改动文件清单不完整/)
  reviews.unshift(original)
  expect(() => f.verify(ticket)).not.toThrow()
  f.save(ticket)
  await f.refresh()
  expect(f.verify).not.toThrow()
})

it.each(['legacy', 'current'])('R5-02 · an empty intermediate observation cannot erase the diff from a %s review', async version => {
  const f = deploymentWithRename()
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).resolves.toEqual(f.binding)
  if (version === 'legacy') {
    const prior = f.read()
    delete prior.assignments[0]!.resultReviews![0]!.candidateDiffs
    f.save(prior)
  }
  f.observeStage.mockImplementationOnce(async q => ({ queryDigest: fingerprint(q), sources: [], observation: { candidates: [] } }))
  await f.refresh()
  expect(f.read().assignments[0]!.resultReviews![0]!.verification!.observation.candidates).toEqual([])
  delete f.candidate.assetManifest
  delete f.candidate.pull.renamedFiles
  f.candidate.changedFilePaths = f.flat
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
})

it('R5-02 · a conflicting legacy diff only blocks its original Git candidate', async () => {
  const f = deploymentWithRename()
  f.candidate.assetManifest = { build: f.build }
  await f.refresh()
  const ticket = f.read(), review = ticket.assignments[0]!.resultReviews![0]!
  delete review.candidateDiffs
  const prior = review.verification!.observation.candidates![0]!
  prior.changedFilePaths = [...f.flat, 'src/other.css']
  delete prior.pull.renamedFiles
  prior.pull.headSha = '5'.repeat(40)
  f.save(ticket)
  await expect(f.release()).resolves.toEqual(f.binding)
  f.candidate.pull.headSha = prior.pull.headSha
  await expect(f.refresh()).rejects.toThrow(/改动文件清单不完整/)
})

it('R5-02 · verify checks earlier assignments for a different diff on the same repository, PR and Git candidate', async () => {
  const f = deploymentWithRename()
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  f.candidate.assetManifest = { build: f.build, deployed: structuredClone(f.build) }
  await f.refresh()
  const ticket = f.read(), previous = structuredClone(ticket.assignments[0]!)
  previous.id = 'prior-run'
  previous.state = 'ended'
  const review = previous.resultReviews![0]!
  review.id = 'prior-review'
  // Older records have the original observation without a separate diff fingerprint.
  delete review.candidateDiffs
  const prior = review.verification!.observation.candidates![0]!
  prior.pull.renamedFiles = 0
  prior.changedFilePaths = f.flat
  ticket.assignments.unshift(previous)
  expect(() => f.verify(ticket)).toThrow(/改动文件清单不完整/)
  prior.target.prNumber++
  expect(() => f.verify(ticket)).not.toThrow()
  prior.target.prNumber--
  prior.pull.headSha = '5'.repeat(40)
  expect(() => f.verify(ticket)).not.toThrow()
})

it.each(['fixed', 'observed'])('R5-02 · the %s profile cannot hide a truncated PR after a verified rename', async profileSource => {
  const f = deploymentWithRename()
  const profile = { projectId: 'shop', changedFiles: [...f.flat, f.css] }
  if (profileSource === 'fixed') {
    f.ticket.projectProfile = profile
    f.save()
  } else f.candidate.projectProfile = profile
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).resolves.toEqual(f.binding)
  f.remote.mockClear()
  delete f.candidate.pull.renamedFiles
  f.candidate.changedFilePaths = f.flat
  await expect(f.release()).rejects.toThrow(/改动文件清单不完整/)
  expect(f.remote).not.toHaveBeenCalled()
  f.candidate.pull.renamedFiles = 1
  f.candidate.changedFilePaths = [f.rename, f.test, f.css]
  await expect(f.release()).resolves.toEqual(f.binding)
})

it.each(['fixed', 'observed'])('F04 · combines the PR and %s profile assets when the other profile has no file list', async source => {
  const f = deploymentWithRename()
  const extra = { source: 'src/theme.css', path: 'dist/theme.css', sha256: 'b'.repeat(64) }
  const profile = { projectId: 'shop', changedFiles: [extra.source] }
  f.ticket.projectProfile = source === 'fixed' ? profile : { projectId: 'shop' }
  f.candidate.projectProfile = source === 'observed' ? profile : { projectId: 'shop' }
  f.save()
  for (const files of [f.build.files, [extra]]) {
    f.candidate.assetManifest = { build: { ...f.build, files } }
    await expect(f.release()).rejects.toThrow(/静态文件/)
  }
  expect(f.remote).not.toHaveBeenCalled()
  const build = { ...f.build, files: [...f.build.files, extra] }
  f.candidate.assetManifest = { build }
  await expect(f.release()).resolves.toEqual(f.binding)
  f.candidate.released = { binding: f.binding, action: 'deploy', evidenceRef: 'deploy/7' }
  f.candidate.assetManifest.deployed = f.build
  await expect(f.refresh()).rejects.toThrow(/静态文件/)
  f.candidate.assetManifest.deployed = structuredClone(build)
  await f.refresh()
  expect(f.verify).not.toThrow()
})

it('F04 · two explicit project change lists must agree regardless of order', async () => {
  const f = deploymentWithRename()
  f.ticket.projectProfile = { projectId: 'shop', changedFiles: [f.test, f.css] }
  f.save()
  f.candidate.projectProfile = { projectId: 'shop', changedFiles: [f.css] }
  f.candidate.assetManifest = { build: f.build }
  await expect(f.release()).rejects.toThrow(/改动清单/)
  expect(f.remote).not.toHaveBeenCalled()
  f.candidate.projectProfile = { projectId: 'shop', changedFiles: [f.css, f.test] }
  await expect(f.release()).resolves.toEqual(f.binding)
})

it.each(['ordinary', 'no observer', 'invalid plan', 'mixed batch', 'live files'])('reviews production with the original requirements — %s', async scenario => {
  const dir = mkdtempSync(join(tmpdir(), 'review-production-')), workspace = join(dir, 'workspace')
  mkdirSync(workspace)
  const { plan: _, ...plain } = { ...requirements, targetMilestone: '更新生产' }
  const planned = { ...plain, matterId: 'planned', plan: { ...plan, productionCheckId: plan.checks[0]!.id,
    productionTarget: { environment: 'release', production: true as const },
    checks: plan.checks.map(step => ({ ...step, instanceId: 'root' })) } }
  const mixed = scenario === 'mixed batch', blocked = scenario === 'no observer' || scenario === 'invalid plan'
  if (scenario === 'invalid plan') planned.plan.productionCheckId = 'unknown'
  for (const bad of [null, false, {}, { ...plan, checks: [] }]) {
    expect(UserContextSchema.safeParse({ requirements: { ...plain, plan: bad } }).success).toBe(false)
  }
  const userContext = mixed ? { requirementsBatch: [plain, planned] } : { requirements: blocked ? planned : plain }
  const quote = '生产实测 ' + JSON.stringify({ matterId: plain.matterId, version: 'released', role: '用户', entry: '首页',
    action: '打开详情', observed: '显示详情', evidence: 'trace/details' })
  let line = '', reviewed = false
  const observer = vi.fn(async (q: BusinessQuery) => {
    const data = browserObservations(q, q.producers[0]!, planned.plan.checks, 'released')
    Object.assign(data.jobs[0]!, { environment: 'release', production: true })
    const { role, entry, action, version, observed, evidence } = data.jobs[0]!.operations[0]!
    line = '生产实测 ' + JSON.stringify({ matterId: planned.matterId, version, role, entry, action, observed, evidence })
    return data
  })
  // The business plan and production quote are checked in addition to a
  // candidate-bound release. Supply the independent job records explicitly.
  const target = { repoId: scenario === 'live files' ? 'shop' : 'org/shop', prNumber: 7, baseRef: 'main', authorInstanceId: 'dev',
    qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
  const sources = ['qa', 'quality'].map(instanceId => ({ instanceId, ticketId: 'job-' + instanceId, assignmentId: 'run-' + instanceId }))
  let liveFiles: 'missing' | 'preview' | 'stale' | 'production' = 'missing'
  let changedFilePaths: string[] | undefined = ['src/cart.ts', 'tests/cart.spec.ts']
  const observeStage = vi.fn(async (q: StageQuery): Promise<StageResponse> => {
    expect(q.targets).toEqual([target])
    const { acceptanceSpecDigest, mandatoryIds } = q.acceptanceSpec!
    const evidence = (role: string) => mandatoryIds.map(criterionId => ({ criterionId, verdict: 'passed' as const,
      evidenceRef: role + '/' + criterionId }))
    const binding = { repoId: target.repoId, baseRef: 'main', baseSha: '1'.repeat(40), headSha: '2'.repeat(40),
      candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest }
    const approval = { binding, manual: true, userId: 'owner' }
    const sha = '4'.repeat(40)
    const source = 'src/client/text.ts'
    const build = { projectId: 'shop', repoId: binding.repoId, environment: 'production',
      baseSha: binding.baseSha, headSha: binding.headSha, files: [{ source, path: 'dist/app.js', sha256: 'a'.repeat(64) }] }
    const deployed = structuredClone(build)
    if (liveFiles === 'preview') deployed.environment = 'preview'
    if (liveFiles === 'stale') deployed.files[0]!.sha256 = 'b'.repeat(64)
    return { queryDigest: fingerprint(q), sources, observation: { candidates: [{ target,
      changedFilePaths,
      ...(scenario === 'live files' && { assetManifest: { build, ...(liveFiles !== 'missing' && { deployed }) } }),
      pull: { ...binding, prNumber: target.prNumber, state: 'open', isDraft: false, mergeable: true, changedFiles: 2, renamedFiles: 0,
        testsCommitted: true, requiredChecks: ['success'], selfTestEvidence: evidence('dev') },
      currentRemoteState: { ...binding, currentBaseSha: sha },
      qa: { instanceId: 'qa', binding, verdict: 'passed', evidence: evidence('qa'), suiteEvidence: 'suite', userJourneyEvidence: 'trace' },
      review: { instanceId: 'quality', binding, verdict: 'passed', codeEvidence: 'code', permissionsEvidence: 'policy', testIntegrityEvidence: 'tests' },
      merge: { approval: { ...approval, action: 'merge' }, evidenceRef: 'merge/7' },
      mergedCommit: { sha, treeSha: binding.candidateTreeSha, evidenceRef: 'merge/7' },
      explicitReleaseApproval: { ...approval, action: 'deploy' },
      released: { binding, action: 'deploy', evidenceRef: 'deploy/7' },
    }] } }
  })
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (turn.policy.role !== 'orchestrator') {
      const { engine, store } = node['original'].runtime
      const ref = { source: 'github-pr', id: 'org/shop#7' }
      const ticket = store.tickets.get(turn.policy.ticketId!)!
      engine.bindThread(ticket.id, scenario === 'live files'
        ? verifiedPullRef(ref, ticket, 'org/shop', target.repoId, undefined, false) : ref, false)
      engine.threadClosed(ref, 'merged', new Date().toISOString())
      await turn.tool('orchestrator_report', { state: 'ready', summary: '已完成测试和复核。' })
    } else if (card.kind === 'candidate') await routeOriginal(turn, 'Review the release')
    else if (card.kind === 'result_review') {
      if (blocked) await expect(acceptOriginalReview(turn, quote)).rejects.toThrow(/缺少同版本/)
      else if (mixed) {
        await expect(acceptOriginalReview(turn, quote)).rejects.toThrow(/生产实测/)
        await expect(acceptOriginalReview(turn, quote + '\n' + line.replace('released', 'stale'))).rejects.toThrow(/生产实测/)
        const duplicate = line.replace('"matterId":"planned"', '"matterId":"' + plain.matterId + '"')
        await expect(acceptOriginalReview(turn, duplicate + '\n' + line)).rejects.toThrow(/生产实测/)
        await expect(acceptOriginalReview(turn, quote.replace('"matterId":"' + plain.matterId + '",', '') + '\n' + line)).rejects.toThrow(/生产实测/)
        await acceptOriginalReview(turn, quote + '\n' + line)
      } else {
        if (scenario === 'live files') {
          // R4-02: a matching build and deployed bundle cannot fill gaps in the PR diff.
          liveFiles = 'production'
          for (const paths of [undefined, ['src/client/text.ts'], ['src/client/text.ts', 'src/client/text.ts']]) {
            changedFilePaths = paths
            await expect(acceptOriginalReview(turn, quote)).rejects.toThrow(/改动文件清单/)
          }
          changedFilePaths = ['src/client/text.ts', 'tests/cart.spec.ts']
          for (const state of ['missing', 'preview', 'stale'] as const) {
            liveFiles = state
            await expect(acceptOriginalReview(turn, quote)).rejects.toThrow(/静态文件/)
          }
          liveFiles = 'production'
        }
        await acceptOriginalReview(turn, '已上线，请验收。\n' + quote)
      }
      reviewed = true
    }
  })
  const node = createProcessRuntime({ instanceId: 'root', organizationName: 'root', brainName: 'root', stateDir: join(dir, 'state'),
    workspace, model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read'], maxWorkers: 1 }, {
    async authorizePull() { throw new Error('No transfer') }, async cancel() {}, async run() { throw new Error('No chat') },
    ticketPolicy: () => ({ joinBarrier: [target] }),
    businessEvidence: Object.assign(scenario === 'no observer' ? async () => undefined : observer, { observeStage }),
  }, { native: native.native })
  try {
    const delegated = node['original'].delegated
    const local = delegated.businessProducers.bind(delegated)
    vi.spyOn(delegated, 'businessProducers').mockImplementation(ticket => [...local(ticket), ...sources])
    const text = '请核对本次生产更新'
    await node.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'one', userMessageId: 'turn', source: 'user', text, at: new Date().toISOString(), userContext } })
    await vi.waitFor(async () => {
      const { items } = await node.gatewayRequest({ operation: 'events', conversationId: 'one' }) as { items: GatewayEvent[] }
      expect(native.errors).toEqual([])
      expect(reviewed).toBe(true)
      expect(observeStage).toHaveBeenCalled()
      const results = items.filter(item => item.kind === 'result')
      expect(results).toHaveLength(blocked ? 0 : 1)
      expect(observer.mock.calls.every(([q]) => q.requirements.matterId === planned.matterId)).toBe(true)
      if (!blocked && !mixed) expect(observer).not.toHaveBeenCalled()
      const records = node['original'].runtime.store.db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:business-results:%'").all()
      expect(records).toHaveLength(blocked || mixed ? 1 : 0)
      if (blocked) expect(JSON.parse(String(records[0]!.value)).assessment.outcome).toBe('incomplete')
      else {
        expect(results[0]).toMatchObject({ materialMode: 'pull', manualReview: [{ matterId: plain.matterId,
          requirementsRevision: plain.requirementsRevision }] })
        expect(results[0]?.verification).toBeUndefined()
        if (mixed) expect(results[0]?.verifications).toMatchObject([{ matterId: planned.matterId, outcome: 'passed' }])
        else expect(results[0]?.verifications).toBeUndefined()
      }
    }, { timeout: 6000 })
    if (scenario === 'no observer') {
      const store = node['original'].runtime.store, ticket = store.tickets.list()[0]!
      const origin = store.triggers.get(ticket.origin.triggerId)!
      const next = { ...plain, matterId: planned.matterId, requirementsRevision: 'b'.repeat(64) }
      store.triggers.save({ ...origin, id: 'revision', meta: { userContext: { requirements: next } },
        dispatch: { operation: 'append', commandId: 'revise', payloadHash: fingerprint(next), expectedInitialRecipients: [],
          targetTicketId: ticket.id, controlPrecondition: { mandateDecisionId: ticket.decisionId } } })
      ticket.inputs.push({ kind: 'trigger', id: 'additional', triggerId: 'revision', at: origin.at })
      expect(() => node['original']['business'].verify(ticket, ticket.assignments.at(-1)!)).toThrow(/原工单安排了自动检查/)
      const revision = 'c'.repeat(64)
      const restored = { ...planned, requirementsRevision: revision, plan: { ...planned.plan, requirementsRevision: revision } }
      store.triggers.save({ ...origin, id: 'restore', meta: { userContext: { requirements: restored } },
        dispatch: { operation: 'append', commandId: 'restore', payloadHash: fingerprint(restored), expectedInitialRecipients: [],
          targetTicketId: ticket.id, controlPrecondition: { mandateDecisionId: ticket.decisionId } } })
      ticket.inputs.push({ kind: 'trigger', id: 'new-revision', triggerId: 'restore', at: origin.at })
      expect(node['original']['business'].scope(ticket)?.items).toEqual([restored])
      // R2 must no longer block R3, but R3 still needs its own observations.
      expect(() => node['original']['business'].verify(ticket, ticket.assignments.at(-1)!)).toThrow(/工作要求已经变化/)
    }
    if (scenario === 'ordinary') {
      const owner = node['original'], ticket = owner.runtime.store.tickets.list()[0]!
      const result = owner.ledger.eventPage('one').items.find(event => event.kind === 'result')!
      const work = owner.ledger.work(result.workRef)!, order = owner.ledger.command(work.commandId)!
      const official = ticket.assignments.at(-1)!.report!.summary
      expect(official).toContain(quote)
      expect(result).toMatchObject({ officialReport: { workRef: work.workRef, reportRef: result.reportRef, summary: official } })
      // Exercise the channel winning the race with the next snapshot sweep.
      const ledger = new GatewayLedger(join(dir, 'outbox.sqlite'), order.command.identity)
      try {
        ledger.enqueue(order.command)
        ledger.settle(order.command.id, order.consumption!)
        const channel = jarvisKind(ledger, order.command.identity, owner['business'].project.bind(owner['business'])).channel!
        await channel.send({} as never, { id: 'short-notice', ticketId: ticket.id, channel: triggerFor(order.command).channel!,
          kind: 'reply', text: '生产实测 {"evidence":"unrelated"}', context: { purpose: 'result', reportRef: result.reportRef } })
        const published = ledger.eventPage('one').items
        expect(published).toHaveLength(1)
        expect(published[0]).toMatchObject({ text: official, officialReport: result.officialReport, manualReview: result.manualReview })
        ledger.receiveSnapshot(result)
        expect(ledger.eventPage('one').items).toEqual(published)
      } finally { ledger.close() }
    }
  } finally { await node.close(); rmSync(dir, { recursive: true, force: true }) }
}, 12000)

it('requires a plan and fresh job evidence on a new rework ticket without predecessor inputs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rework-')), store = new CoreStore(join(root, 'state.sqlite'))
  const at = new Date().toISOString(), actor = { source: 'jarvis', id: 'user' }
  const old = fixture().jobs[0]!, revision = 'b'.repeat(64)
  const rework = { reason: '请重新核对', requiresPlan: true as const,
    excluded: [fingerprint(['job', [producer.instanceId, old.id]]), fingerprint(['evidence', old.operations[0]!.evidence])] }
  const reviewer = new BusinessVerification(store, async q => {
    const result = fixture(q)
    if (reuse === 'evidence') result.jobs[0]!.operations[0]!.evidence = old.operations[0]!.evidence
    return result
  }, () => [reuse === 'job' ? producer : { ...producer, assignmentId: 'retest' }])
  let reuse = 'job'
  try {
    for (const id of ['missing', 'restored']) {
      const scope = { ...requirements, targetMilestone: '交互 Demo', requirementsRevision: revision, rework,
        plan: id === 'missing' ? undefined : { ...plan, requirementsRevision: revision } }
      store.triggers.save({ id, source: 'jarvis', actor, threads: [{ source: 'jarvis', id }], human: true, at,
        text: rework.reason, meta: { predecessorWorkRef: query.workRef, workRef: id, userContext: { requirements: scope } } })
      const ticket: Ticket = { id, title: id, decisionId: id, channels: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
        origin: { triggerId: id, triggerIds: [id] }, mandate: { actor, scope: id, strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' } },
        assignments: [{ id, state: 'running', createdAt: at, resultReviews: [{ id, at, evidenceRef: id, contextRef: id, summary: id }] }] }
      store.tickets.save(ticket)
      expect(pinPull(store, ticket, true)).toBe(true)
      const verify = () => reviewer.verify(ticket, ticket.assignments[0]!)
      if (id === 'missing') {
        expect(verify).toThrow(/原工单安排了自动检查/)
        continue
      }
      expect(verify).toThrow(/缺少同版本/)
      for (reuse of ['job', 'evidence', 'neither']) {
        await reviewer.refresh(id, id, id)
        if (reuse === 'neither') expect(verify).not.toThrow()
        else expect(verify).toThrow(/缺少同版本/)
      }
    }
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

it('requires all checks and their source job with the same actor, action, version and observations', () => {
  expect(assessBusiness(query, fixture()).outcome).toBe('passed')
  const qa = { instanceId: 'qa', ticketId: 'qa-ticket', assignmentId: 'review' }
  const check = { ...plan.checks[0]!, id: '独立质审复核入口', instanceId: qa.instanceId, sopRevision: 'qa-v2' }
  const independent = { ...query, producers: [producer, qa], requirements: { ...requirements,
    plan: { ...plan, checks: [...plan.checks, check] } } }
  const two = fixture(independent)
  expect(assessBusiness(independent, two).outcome).toBe('incomplete')
  two.jobs.push(browserJob(independent, qa, [check], 'released'))
  expect(assessBusiness(independent, two)).toMatchObject({ outcome: 'passed', requiredChecks: [...requirements.requiredChecks, check.id] })
  expect(assessBusiness(query, { ...fixture(), queryDigest: 'x'.repeat(64) }).outcome).toBe('incomplete')
  for (const changes of [{ action: 'API substitute' }, { version: 'stale' }, { id: 'invented' }, { outcome: 'failed' },
    { jobId: 'borrowed' }, { producer: { ...producer, instanceId: 'sibling' } }, { evidence: '' }, { observed: 'wrong' }, { outcome: 'untested' }]) {
    const receipt = fixture()
    Object.assign(receipt.jobs[0]!.operations[0]!, changes)
    expect(assessBusiness(query, receipt).outcome).not.toBe('passed')
  }
  for (const change of ['removed', 'conflict', 'old-job', 'running', 'old-criteria']) {
    const receipt = fixture(), job = receipt.jobs[0]!
    if (change === 'removed') job.operations.pop()
    if (change === 'conflict') job.operations.push({ ...job.operations[0]!, outcome: 'failed' })
    if (change === 'old-job') job.workRef = 'predecessor'
    if (change === 'running') job.finished = false
    if (change === 'old-criteria') job.requirementsRevision = 'b'.repeat(64)
    expect(assessBusiness(query, receipt).outcome).not.toBe('passed')
  }
})

it('does not let a Worker summary close a scoped task and delivers one verified verdict on its original gateway report', async () => {
  const root = mkdtempSync(join(tmpdir(), 'business-check-')), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  let calls = 0, reviewed = false
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (turn.policy.role !== 'orchestrator') {
      await turn.tool('orchestrator_report', { state: 'ready', summary: 'A self-declared success cannot end this task.' })
    } else if (card.kind === 'candidate') await routeOriginal(turn, 'Check the user path')
    else if (card.kind === 'result_review') {
      await expect(acceptOriginalReview(turn)).rejects.toThrow(/实测/)
      await expect(acceptOriginalReview(turn)).rejects.toThrow(/实测/)
      await acceptOriginalReview(turn)
      reviewed = true
    }
  })
  const node = createProcessRuntime({ instanceId: 'root', organizationName: 'root', brainName: 'root', stateDir: join(root, 'state'), workspace,
    model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read'], maxWorkers: 1 }, {
    async authorizePull() { throw new Error('No transfer expected') }, async cancel() {}, async run() { throw new Error('No chat expected') },
    async businessEvidence(q) {
      if (++calls === 1) return null
      const receipt = browserObservations(q, q.producers[0]!, q.requirements.plan!.checks, 'released')
      if (calls === 2) receipt.jobs[0]!.operations[1]!.observed = '41'
      return receipt
    },
  }, { native: native.native })
  try {
    const local = { ...requirements, targetMilestone: '交互 Demo',
      plan: { ...plan, checks: plan.checks.map(step => ({ ...step, instanceId: 'root' })) } }
    const text = 'Check both original requirements. Old log follows.\n[RSI-NOTE] diagnostic reference'
    await node.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'one', userMessageId: 'turn', source: 'user', text, at: new Date().toISOString(), userContext: { requirements: local } } })
    await vi.waitFor(async () => {
      const result = await node.gatewayRequest({ operation: 'events', conversationId: 'one' }) as { items: { kind: string; reportRef?: string }[] }
      expect(native.errors).toEqual([])
      expect(reviewed).toBe(true)
      const reports = result.items.filter(item => item.kind === 'result')
      expect(reports).toHaveLength(1)
      expect(reports[0]).toMatchObject({ materialMode: 'pull', verification: { reportRef: reports[0]!.reportRef, outcome: 'passed',
        requirementsRevision: requirements.requirementsRevision, requiredChecks: requirements.requiredChecks } })
      expect(calls).toBe(3)
    }, { timeout: 6000 })
  } finally { await node.close(); rmSync(root, { recursive: true, force: true }) }
}, 12000)

it('pins the ordinary user journey and the independent audit before execution and rechecks the production quote after restart', async () => {
  const { Store } = await import(new URL('../jarvis/store.mjs', import.meta.url).href)
  const { extractAndApplyMatterUpdate, getMatterById, matterRequirements, mutateMatter, requirementReceiptFor } =
    await import(new URL('../jarvis/projects-matters.mjs', import.meta.url).href)
  const dir = mkdtempSync(join(tmpdir(), 'business-path-')), file = join(dir, 'state.sqlite')
  let store = new Store(file)
  const workRef = 'JW-reminder', matterId = 'reminder', conversationId = 'one', reportRef = 'a'.repeat(32)
  const user = { kind: 'user', conversationId, contextTags: [{ kind: 'matter', matterId }] }
  const qa = { instanceId: 'qa', ticketId: 'qa-ticket', assignmentId: 'qa-assignment' }
  const version = 'v2.03'
  const normal = { ...browserStep, role: '普通用户', entry: '首页打开明日提醒' }
  const steps = [
    { ...normal, id: '提醒入口可见', action: '打开详情', expected: '可见提前完成按钮' },
    { ...normal, id: '提前完成', action: '点击提前完成', expected: '明日提醒显示已完成' },
    { ...normal, id: '刷新后状态', action: '刷新日历', expected: '明日提醒仍显示已完成' },
    { ...normal, id: '积分只计一次', action: '重新登录并核对流水', expected: '积分流水一条' },
    { ...normal, id: '重复操作', action: '重复点击后再次对账', expected: '积分流水仍只有一条' },
    { ...normal, instanceId: 'qa', sopRevision: 'review-v2', id: '独立复验',
      action: '从首页进入、提前完成、刷新和重新登录后对账', expected: '日历完成且积分仅计一次' },
  ]
  const read = () => getMatterById(store, matterId).matter
  try {
    await mutateMatter(store, { revision: store.setting('projects-matters').revision, action: 'create', id: matterId,
      title: '未来提醒', scope: '普通用户从正常入口提前完成', targetMilestone: '更新生产', acceptanceCriteria: '提醒入口可见；积分只计一次', status: 'active' })
    const original = matterRequirements(read(), undefined, ({ requirementsRevision }: { requirementsRevision: string }) =>
      ({ requirementsRevision, version, checks: steps, productionCheckId: '提前完成',
        productionTarget: { environment: 'deployment-42', production: true } }))
    extractAndApplyMatterUpdate(store, { ...user, turn: { assistant: '已交办' },
      gatewayReceipts: [{ operation: 'new', workRef, ...requirementReceiptFor(original) }] })
    const q: BusinessQuery = { ...query, workRef, requirements: original, producers: [producer, qa] }
    const observations = () => ({ queryDigest: fingerprint(q), version, jobs: [
      browserJob(q, qa, steps.slice(-1), version),
      { ...browserJob(q, producer, steps.slice(0, -1), version), environment: 'deployment-42', production: true },
    ] })
    const verdict = assessBusiness(q, observations())
    expect(verdict.outcome).toBe('passed')
    expect(verdict.checks.map(c => c.id)).toEqual(steps.map(c => c.id))
    const { role, entry, action, observed, evidence } = verdict.checks[1]!
    const record = { version, role, entry, action, observed, evidence }
    const report = (path = record, claim = verdict) => {
      const event = { workRef, conversationId, kind: 'result', reportRef, text: '生产实测 ' + JSON.stringify(path),
        materialMode: 'pull', verification: { ...claim, reportRef } }
      const assistant = ['```jarvis-matter', JSON.stringify({ op: 'update', status: 'done', matterId }), '```'].join('\n')
      extractAndApplyMatterUpdate(store, { kind: 'background', conversationId, workRefs: [workRef], deliveryEvents: [event], turn: { assistant } })
      return read()
    }
    // The old record attested its own plan, skipped QA and silently replaced a browser action with an API call.
    const unplanned: BusinessQuery = { ...q, requirements: matterRequirements(read()) }
    const substitute = unplanned.requirements.requiredChecks.map((id: string, i: number) => ({
      id, producer, action: i ? '读积分流水' : '直接读API', expected: i ? '积分流水一条' : 'HTTP 200',
    }))
    const raw = { queryDigest: fingerprint(unplanned), version, plan: substitute, jobs: [{ id: 'job', producer, workRef,
      requirementsRevision: original.requirementsRevision, version, finished: true,
      operations: substitute.map(row => ({ ...row, jobId: 'job', version, observed: row.expected, outcome: 'passed', evidence: 'trace/' + row.id })) }] }
    const denied = assessBusiness(unplanned, raw)
    expect(denied.outcome).toBe('incomplete')
    expect(report({ version, role: '管理员', entry: '后台管理深链', action: '直接更新数据库',
      observed: '积分流水一条', evidence: 'trace/积分只计一次' }, denied).actionType).toBe('clarify')
    expect(assessBusiness(q, { ...observations(), plan: substitute }).outcome).toBe('incomplete')
    expect(assessBusiness(unplanned, { ...observations(), queryDigest: fingerprint(unplanned) }).outcome).toBe('incomplete')
    // A real deployment and a local build can share an exact version. The
    // independently observed job must identify the pinned production target.
    expect(verdict.checks[1]).toMatchObject({ environment: 'deployment-42', production: true })
    expect(verdict.checks.at(-1)?.environment).toBe('isolated-qa')
    for (const patch of [
      { environment: 'local-isolation', production: false }, { environment: 'deployment-43', production: true },
      { environment: 'deployment-42', production: false }, { environment: 'deployment-42', production: undefined },
      { environment: 'production', production: true }, { production: 'true' },
    ]) {
      const raw = observations()
      Object.assign(raw.jobs[1]!, patch)
      expect(assessBusiness(q, raw).outcome, JSON.stringify(patch)).toBe('incomplete')
      const changed = structuredClone(verdict)
      for (const check of changed.checks) if (check.producer === producer.instanceId) Object.assign(check, patch)
      expect(report(record, changed).actionType).toBe('clarify')
    }
    const old = structuredClone(q)
    delete old.requirements.plan!.productionTarget
    expect(assessBusiness(old, { ...observations(), queryDigest: fingerprint(old) }).outcome).toBe('incomplete')
    const withoutQA = observations()
    withoutQA.jobs.shift()
    expect(assessBusiness(q, withoutQA).outcome).toBe('incomplete')
    const alias = observations()
    alias.jobs[0]!.operations[0]!.evidence = alias.jobs[1]!.operations[0]!.evidence
    expect(assessBusiness(q, alias).outcome).toBe('incomplete')
    const sharedTrace = observations()
    sharedTrace.jobs[0]!.operations[0]!.requestRef = sharedTrace.jobs[1]!.operations[0]!.requestRef
    expect(assessBusiness(q, sharedTrace).outcome).toBe('incomplete')
    const reversed = observations()
    reversed.jobs[1]!.operations.reverse()
    expect(assessBusiness(q, reversed).outcome).toBe('incomplete')
    for (const patch of [{ channel: 'service', action: '直接读API', observed: 'HTTP 200', expected: 'HTTP 200' },
      { channel: 'service' }, { role: '管理员' }, { entry: '后台管理深链' }, { action: '直接更新数据库' },
      { expected: 'HTTP 200', observed: 'HTTP 200' }, { sopRevision: 'old' }, { frontendVersion: 'old' },
      { backendVersion: 'old' }, { requestRef: '' }, { responseRef: '' }]) {
      const receipt = observations()
      Object.assign(receipt.jobs[1]!.operations[1]!, patch)
      expect(assessBusiness(q, receipt).outcome, JSON.stringify(patch)).toBe('incomplete')
    }
    for (const patch of [{ environment: '' }, { matterId: 'other' }, { producer }]) {
      const receipt = observations()
      Object.assign(receipt.jobs[0]!, patch)
      if ('producer' in patch) receipt.jobs[0]!.operations[0]!.producer = producer
      expect(assessBusiness(q, receipt).outcome).toBe('incomplete')
    }
    for (const patch of [{ role: '管理员' }, { entry: '后台管理深链' }, { action: '直接更新数据库' },
      { evidence: verdict.checks[3]!.evidence, observed: verdict.checks[3]!.observed }]) {
      expect(report({ ...record, ...patch }).actionType).toBe('clarify')
    }
    const swapped = structuredClone(verdict)
    swapped.plan!.checks[1]!.role = '管理员'
    swapped.checks[1]!.role = '管理员'
    expect(report({ ...record, role: '管理员' }, swapped).actionType).toBe('clarify')
    store.close()
    store = new Store(file)
    expect(report()).toMatchObject({ status: 'attention', actionType: 'accept', productionCheck: record })
    store.close()
    store = new Store(file)
    expect(read().actionType).toBe('accept')
    const settings = store.setting('projects-matters')
    settings.value.matters[0].productionCheck.role = '管理员'
    store.save('projects-matters', settings.revision, settings.value)
    expect(read().actionType).toBe('clarify')
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('allows a service operation when the original SOP calls for it, and rejects a replaced, reduced or stale plan', () => {
  const service = { ...browserStep, id: '余额', instanceId: 'test', role: '报表服务', channel: 'service' as const,
    entry: 'read-only API', action: 'read', expected: '42' }
  const original = { ...requirements, scope: '报表服务读取余额', acceptanceCriteria: '余额', requiredChecks: ['余额'],
    plan: { requirementsRevision: requirements.requirementsRevision, checks: [service] } }
  const q: BusinessQuery = { ...query, requirements: original }
  const { instanceId: _, ...step } = service
  const job = { id: 'service-job', workRef: q.workRef, matterId: original.matterId, environment: 'isolated-service',
    producer, requirementsRevision: original.requirementsRevision, version: 'v3', finished: true,
    operations: [{ ...step, producer, version: 'v3', jobId: 'service-job', observed: '42', evidence: 'trace/service', outcome: 'passed' }] }
  const receipt = (scope: BusinessQuery) => ({ queryDigest: fingerprint(scope), version: 'v3', jobs: [job] })
  expect(assessBusiness(q, receipt(q)).outcome).toBe('passed')
  for (const requirements of [
    { ...original, targetMilestone: '更新生产' },
    { ...original, requiredChecks: ['余额', '明细'] },
    { ...original, plan: { ...original.plan, requirementsRevision: 'b'.repeat(64) } },
    { ...original, plan: { ...original.plan, version: 'v4' } },
    { ...original, plan: { ...original.plan, checks: [service, service] } },
    { ...original, plan: { ...original.plan, checks: [{ ...service, role: '人工审核' }] } },
  ]) {
    const changed = { ...q, requirements }
    expect(assessBusiness(changed, receipt(changed)).outcome).toBe('incomplete')
  }
})
