import { describe, expect, it } from 'vitest'
import { canRetry, ticketStage, type Assignment, type ReportState, type Ticket } from '../src/core/index.ts'
import { AcceptanceSpecSchema, type CandidateBinding } from '../src/core/acceptance-spec.ts'
import { bindCompletionPolicy, completionContext } from '../src/core/completion-policy.ts'
import { checkObservedPull, checkPullDiff, diffIdentity, evaluateStage, historicalPullDiff, pullFilePaths, requireStageAcceptance, verifiedGateReceipt, type CandidateObservation } from '../src/core/stage.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { PullPreflightSchema } from '../src/process-runtime/pr-preflight.ts'

const assignment = (overrides: Partial<Assignment> = {}): Assignment => ({ id: 'a', state: 'running', createdAt: '', ...overrides })
const reported = (state: ReportState, overrides: Partial<Assignment> = {}) => assignment({ report: { state, summary: '', at: '' }, ...overrides })
const ticket = (overrides: Partial<Ticket> = {}): Ticket => ({ id: 't', title: 'x', decisionId: 'd', mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou' }, scope: '' },
  channels: [], assignments: [assignment()], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 'x', triggerIds: ['x'] }, ...overrides })
const attention = { id: 'q', question: '?' }
/** A person's message that reached the Ticket after its report. */
const answered = { inputs: [{ id: 'i', kind: 'trigger' as const, triggerId: 'e', at: 'later', human: true as const }] }
const reportedAt = (state: ReportState) => reported(state, { report: { state, summary: '', at: 'earlier' } })
const ended = { at: '', by: 'executor' as const, reason: 'closed', outcome: 'closed' as const }

describe('R5-02 · retain one entry per PR file before expanding renames', () => {
  const rename = { filename: 'src/basket.ts', previous_filename: 'src/cart.ts', status: 'renamed' }
  const test = 'tests/cart.spec.ts', css = 'src/shop.css'
  const flat = [rename.previous_filename, rename.filename, test]
  const modified = (filename: string) => ({ filename, status: 'modified' })
  const proper = [rename, modified(test), modified(css)]
  const spec = AcceptanceSpecSchema.parse({ targetMilestone: 'deployed_prod', forbiddenChanges: [], mandatoryIds: ['cart'],
    criteria: [{ id: 'cart', description: '购物车样式正确' }] })
  const target = { repoId: 'shop', prNumber: 7, baseRef: 'main', authorInstanceId: 'dev',
    qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }
  const binding = { repoId: target.repoId, baseRef: target.baseRef, baseSha: '1'.repeat(40), headSha: '2'.repeat(40),
    candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest }
  const pull: CandidateObservation['pull'] = { ...binding, prNumber: target.prNumber, state: 'open', isDraft: false,
    mergeable: true, requiredChecks: [], changedFiles: 3, testsCommitted: true,
    selfTestEvidence: [{ criterionId: 'cart', verdict: 'passed', evidenceRef: 'dev/cart' }] }
  const current = ticket({ acceptanceSpec: spec, joinBarrier: [target] })
  function check(paths: CandidateObservation['changedFilePaths'], metadata: Partial<typeof pull> = {}) {
    return checkObservedPull(current, { target, currentRemoteState: binding, pull: { ...pull, ...metadata }, changedFilePaths: paths }, 'deploy')
  }

  it.each([
    { reason: 'mixed-object', paths: [flat[0]!, flat[1]!, { filename: test }] },
    { reason: 'mixed-modified', paths: [flat[0]!, flat[1]!, modified(test)] },
    { reason: 'mixed-companion', paths: flat, companion: [modified(flat[0]!), flat[1]!, modified(test)] },
    { reason: 'two complementary partial lists', paths: [flat[0]!, modified(flat[1]!), test],
      companion: [modified(flat[0]!), flat[1]!, modified(test)] },
    { reason: 'bare filename on every entry', paths: flat.map(filename => ({ filename })) },
    { reason: 'unknown status', paths: [modified(flat[0]!), modified(flat[1]!), { filename: test, status: 'unknown' }] },
    { reason: 'partial rename evidence', paths: [rename, test, css] },
  ])('R7-02 · $reason cannot establish a first diff without a rename count', ({ paths, companion }) => {
    const item: CandidateObservation = { target, currentRemoteState: binding, pull: { ...pull, changedFilePaths: companion },
      changedFilePaths: paths }
    expect(() => pullFilePaths(item)).toThrow(/改动文件清单不完整/)
    expect(() => checkPullDiff(current, item)).toThrow(/改动文件清单不完整/)
    expect(() => checkObservedPull(current, item)).toThrow(/改动文件清单不完整/)
  })

  it.each(['added', 'modified', 'removed', 'changed', 'copied', 'unchanged'])(
    'R7-02 · accepts an explicit %s status with a proven rename in either representation', status => {
      const file = { filename: test, status }
      const pair = { oldPath: rename.previous_filename, newPath: rename.filename, status: 'renamed' as const }
      expect(check([pair, file, modified(css)]).changedFilePaths).toEqual([...flat, css].sort())
      expect(check([rename, file, modified(css)]).changedFilePaths).toEqual([...flat, css].sort())
      expect(check([rename, test, css], { renamedFiles: 1 }).changedFilePaths).toEqual([...flat, css].sort())
    })

  it.each(['pending', 'unknown', '', ' ', 'queued', 'renamed ', 'deleted', 'DELETED', ' modified ', ' added', 'removed\n'])(
    'R9-01 · rejects status %j even with a rename count or a complete companion list', status => {
      const invalid = { filename: test, status }
      const paths = [rename.filename, invalid, css]
      const item: CandidateObservation = { target, currentRemoteState: binding,
        pull: { ...pull, renamedFiles: 0 }, changedFilePaths: paths }
      expect(() => pullFilePaths(item)).toThrow(/改动文件清单不完整/)
      expect(() => checkPullDiff(current, item)).toThrow(/改动文件清单不完整/)
      expect(() => checkObservedPull(current, item)).toThrow(/改动文件清单不完整/)
      expect(() => check([rename, invalid, css], { renamedFiles: 1 })).toThrow(/改动文件清单不完整/)
      const complete = [modified(rename.filename), modified(test), modified(css)]
      expect(() => check(complete, { changedFilePaths: paths })).toThrow(/改动文件清单不完整/)
      expect(() => check(paths, { changedFilePaths: complete })).toThrow(/改动文件清单不完整/)
    })

  it('R9-01 · rejects a non-string file status at the observation boundary', () => {
    for (const status of [null, 0, false, {}, ['modified']]) {
      const item: CandidateObservation = { target, currentRemoteState: binding, pull: { ...pull, renamedFiles: 0 } }
      Object.assign(item.pull, { changedFilePaths: [rename.filename, { filename: test, status }, css] })
      expect(() => checkObservedPull(current, item)).toThrow(/改动文件清单不完整/)
    }
  })

  it.each([0, 1])('R10-02 · a companion may omit status but cannot supply undefined with %i renames', renamedFiles => {
    const full = renamedFiles ? proper : [modified(rename.filename), modified(test), modified(css)]
    const companion = [{ filename: rename.filename }, test, css]
    const invalid = [{ filename: rename.filename, status: undefined }, test, css]
    expect(check(companion, { renamedFiles, changedFilePaths: full }).changedFilePaths)
      .toEqual(check(full, { renamedFiles }).changedFilePaths)
    expect(() => check(invalid, { renamedFiles, changedFilePaths: full })).toThrow(/改动文件清单不完整/)
    expect(() => check(full, { renamedFiles, changedFilePaths: invalid })).toThrow(/改动文件清单不完整/)
  })

  it('R10-02 · both rename formats can omit status but must reject an explicit undefined', () => {
    for (const entry of [{ oldPath: 'a.ts', newPath: 'b.ts' }, { previous_filename: 'a.ts', filename: 'b.ts' }]) {
      expect(check([entry, test, css], { renamedFiles: 1 }).changedFilePaths).toEqual(['a.ts', 'b.ts', css, test])
      expect(() => check([{ ...entry, status: undefined }, test, css], { renamedFiles: 1 })).toThrow(/改动文件清单不完整/)
    }
  })

  it.each(['candidate', 'pull'])('R9-01 · normalizes GitHub status case on the %s list', source => {
    const names = [test, css, rename.filename]
    const observe = (status: string) => {
      const full = [rename, modified(css), { filename: test, status }]
      return source === 'candidate' ? check(full, { changedFilePaths: names }) : check(names, { changedFilePaths: full })
    }
    expect(observe('ADDED')).toEqual(observe('added'))
    expect(observe('added').changedFilePaths).toEqual([...flat, css].sort())
  })

  it('R9-01 · normalizes both rename formats and still requires a distinct origin', () => {
    const pair = { oldPath: rename.previous_filename, newPath: rename.filename, status: 'RENAMED' }
    const other = [{ ...rename, status: 'Renamed' }, { filename: test, status: 'CHANGED' }, modified(css)]
    expect(check([pair, { filename: test, status: 'MODIFIED' }, css], { changedFilePaths: other }).changedFilePaths)
      .toEqual([...flat, css].sort())
    expect(() => check([{ filename: rename.filename, status: 'RENAMED' }, test, css], { renamedFiles: 0 }))
      .toThrow(/改动文件清单不完整/)
    expect(() => check([{ ...pair, oldPath: pair.newPath }, test, css], { renamedFiles: 1 }))
      .toThrow(/改动文件清单不完整/)
  })

  it.each([
    { oldPath: rename.previous_filename, newPath: rename.filename, status: 'modified' },
    { ...rename, status: 'modified' },
    { ...rename, status: 'added' },
    { filename: rename.filename, status: 'renamed' },
  ])('R7-05 · rejects inconsistent status and rename metadata even with a count: %j', file => {
    const item: CandidateObservation = { target, currentRemoteState: binding, pull: { ...pull, renamedFiles: 1 } }
    Object.assign(item, { changedFilePaths: [file, modified(test), modified(css)] })
    expect(() => pullFilePaths(item)).toThrow(/改动文件清单不完整/)
    expect(() => checkObservedPull(current, item)).toThrow(/改动文件清单不完整/)
  })

  it('R7-04 · legacy paths constrain an independent verification without granting permission to replay', () => {
    const paths = ['src/a.ts', test, css]
    const earlier: CandidateObservation = { target, currentRemoteState: binding, pull, changedFilePaths: paths }
    const history = ticket({ ...current, assignments: [assignment({ resultReviews: [{
      id: 'legacy', at: '', contextRef: 'original', evidenceRef: 'tests', summary: '', verification: {
        context: 'original', queryDigest: 'a'.repeat(64), revision: 1, observation: { candidates: [earlier] },
      },
    }] })] })
    const next = { ...earlier, changedFilePaths: [...paths].reverse() }
    expect(() => checkPullDiff(history, next)).toThrow(/改动文件清单不完整/)
    expect(() => checkObservedPull(history, next)).toThrow(/改动文件清单不完整/)
    const verified = { ...next, pull: { ...pull, renamedFiles: 0 } }
    expect(checkObservedPull(history, verified).changedFilePaths).toEqual([...paths].sort())
    expect(checkPullDiff(history, { ...next, changedFilePaths: paths.map(modified) }).proof.renames).toEqual([])
    expect(() => checkPullDiff(history, { ...verified, changedFilePaths: flat })).toThrow(/改动文件清单不完整/)
    earlier.changedFilePaths = [paths[0]!, test, test]
    expect(() => checkPullDiff(history, verified)).toThrow(/改动文件清单不完整/)
  })

  it.each(['expanded-none', 'expanded-digest', 'expanded-digest-current-full', 'expanded-legacy-zero'])(
    'R8-04 · %s compares legacy paths only after establishing the current rename independently', scenario => {
      const paths = [...flat, css].sort()
      const earlier: CandidateObservation = { target, currentRemoteState: binding, pull: { ...pull }, changedFilePaths: [...paths].reverse() }
      if (scenario === 'expanded-legacy-zero') earlier.pull.renamedFiles = 0
      const digest = fingerprint(paths)
      const id = diffIdentity(earlier)
      const history = ticket({ ...current, assignments: [assignment({ resultReviews: [{
        id: 'legacy', at: '', contextRef: 'original', evidenceRef: 'tests', summary: '',
        candidateDiffs: scenario === 'expanded-none' ? undefined : { [id]: digest },
        verification: { context: 'original', queryDigest: 'a'.repeat(64), revision: 1, observation: { candidates: [earlier] } },
      }] })] })
      expect(historicalPullDiff(history, earlier)).toEqual({ changedFiles: 3, legacyDigest: digest })
      expect(() => checkPullDiff(history, { ...earlier, changedFilePaths: paths })).toThrow(/改动文件清单不完整/)
      expect(() => checkObservedPull(history, { ...earlier, changedFilePaths: [rename, test, css] })).toThrow(/改动文件清单不完整/)
      const trusted = scenario === 'expanded-digest-current-full'
        ? { ...earlier, changedFilePaths: proper }
        : { ...earlier, pull: { ...pull, renamedFiles: 1 }, changedFilePaths: [rename, test, css] }
      expect(checkObservedPull(history, trusted)).toMatchObject({ changedFilePaths: paths,
        proof: { changedFiles: 3, digest, renames: [[rename.filename, rename.previous_filename]] } })
      expect(() => checkPullDiff(history, { ...trusted, changedFilePaths: [rename, modified(test), modified('other.css')] }))
        .toThrow(/改动文件清单不完整/)
      expect(() => checkPullDiff(history, { ...earlier, changedFilePaths: paths, pull: { ...pull, changedFiles: 4, renamedFiles: 0 } }))
        .toThrow(/改动文件清单不完整/)
    })

  it('R8-04 · archives up to two unique legacy paths per change and rejects inconsistent flat sources', () => {
    const paths = [...flat, css, 'old/test.ts', 'old/shop.css']
    const earlier: CandidateObservation = { target, currentRemoteState: binding, pull: { ...pull, changedFilePaths: paths },
      changedFilePaths: [...paths].reverse() }
    expect(historicalPullDiff(current, earlier)).toEqual({ changedFiles: 3, legacyDigest: fingerprint([...paths].sort()) })
    expect(() => checkPullDiff(current, earlier)).toThrow(/改动文件清单不完整/)
    earlier.changedFilePaths = [...flat, css]
    expect(() => historicalPullDiff(current, earlier)).toThrow(/改动文件清单不完整/)
    delete earlier.changedFilePaths
    for (const invalid of [[...paths, 'extra.ts'], [...flat, test], [...flat, '../invalid']]) {
      earlier.pull.changedFilePaths = invalid
      expect(() => historicalPullDiff(current, earlier)).toThrow(/改动文件清单不完整/)
    }
  })

  it.each(['candidate', 'pull', 'both'])('R6-02 · rejects an initial flat-truncated list on %s unless zero renames are explicit', source => {
    const item: CandidateObservation = { target, currentRemoteState: binding, pull: { ...pull } }
    if (source !== 'pull') item.changedFilePaths = flat
    if (source !== 'candidate') item.pull.changedFilePaths = [...flat].reverse()
    for (const renamedFiles of [undefined, 1]) {
      item.pull.renamedFiles = renamedFiles
      expect(() => pullFilePaths(item)).toThrow(/改动文件清单不完整/)
      expect(() => checkPullDiff(current, item)).toThrow(/改动文件清单不完整/)
      expect(() => checkObservedPull(current, item)).toThrow(/改动文件清单不完整/)
    }
    item.pull.renamedFiles = 0
    expect(pullFilePaths(item)).toEqual([...flat].sort())
    expect(checkPullDiff(current, item).changedFilePaths).toEqual([...flat].sort())
    expect(checkObservedPull(current, item).changedFilePaths).toEqual([...flat].sort())
  })

  it('R6-02 · only replays an identical verified zero-rename diff when the count is missing', () => {
    const paths = ['src/a.ts', 'tests/a.spec.ts', css]
    const { proof } = check(paths, { renamedFiles: 0 })
    expect(check([{ filename: paths[0]! }, ...paths.slice(1)], { renamedFiles: 0 }).changedFilePaths).toEqual([...paths].sort())
    const item: CandidateObservation = { target, currentRemoteState: binding, pull, changedFilePaths: [...paths].reverse() }
    const id = diffIdentity(item)
    const review = { id: 'history', at: '', contextRef: 'request', evidenceRef: 'tests', summary: '' }
    const prior = (saved: typeof proof | string) => ticket({ ...current, assignments: [
      assignment({ resultReviews: [{ ...review, candidateDiffs: { [id]: saved } }] }),
    ] })
    expect(checkObservedPull(prior(proof), item).changedFilePaths).toEqual([...paths].sort())
    expect(() => checkObservedPull(prior(proof.digest), item)).toThrow(/改动文件清单不完整/)
    expect(() => checkObservedPull(prior(proof), { ...item, changedFilePaths: flat })).toThrow(/改动文件清单不完整/)
  })

  it.each([
    { reason: 'missing', paths: undefined },
    { reason: 'incomplete', paths: [rename.filename, test] },
    { reason: 'renamed but missing CSS', paths: [rename, test] },
    { reason: 'flat-truncated', paths: flat, renamedFiles: 1 },
    { reason: 'expanded flat list', paths: [...flat, css] },
    { reason: 'duplicate destination', paths: [rename, rename.filename, css] },
    { reason: 'rename without a source', paths: [{ filename: rename.filename, status: 'renamed' }, test, css] },
    { reason: 'self rename', paths: [{ ...rename, previous_filename: rename.filename }, test, css] },
    { reason: 'reused source', paths: [rename, { oldPath: rename.previous_filename, newPath: test }, css] },
    { reason: 'unexpected rename', paths: proper, renamedFiles: 0 },
  ])('rejects $reason', ({ paths, renamedFiles }) => {
    expect(() => check(paths, { renamedFiles })).toThrow('拉取请求的改动文件清单不完整，请重新读取全部改动。')
  })

  it('accepts proper equivalent entries in either order and preserves the rename count on preflight', () => {
    const parsed = PullPreflightSchema.parse({ ...pull, renamedFiles: 1 })
    expect(parsed.renamedFiles).toBe(1)
    for (const renamedFiles of [-1, 0.5]) expect(PullPreflightSchema.safeParse({ ...pull, renamedFiles }).success).toBe(false)
    const paths = [css, test, { oldPath: rename.previous_filename, newPath: rename.filename }]
    expect(check(proper, { ...parsed, changedFilePaths: paths }).changedFilePaths).toEqual([...flat, css].sort())
    expect(check(undefined, { changedFilePaths: paths, renamedFiles: 1 }).changedFilePaths).toEqual([...flat, css].sort())
  })

  it('allows a flat replay only for the original repository, PR, Git comparison and file count', () => {
    const earlier: CandidateObservation = { target: { ...target }, currentRemoteState: binding, pull: { ...pull }, changedFilePaths: proper }
    const replay = { ...earlier, target, pull, changedFilePaths: [...flat, css] }
    const prior = ticket({ acceptanceSpec: spec, joinBarrier: [target], assignments: [assignment({ resultReviews: [
      { id: 'history', at: '', contextRef: 'request', evidenceRef: 'tests', summary: '', verification: {
        context: 'original', queryDigest: 'a'.repeat(64), revision: 1, observation: { candidates: [earlier] } } },
    ] })] })
    expect(() => pullFilePaths(replay)).toThrow(/改动文件清单不完整/)
    expect(checkObservedPull(prior, replay).changedFilePaths).toEqual([...flat, css].sort())
    for (const patch of [{ repoId: 'other' }, { prNumber: 8 }]) {
      earlier.target = { ...target, ...patch }
      expect(() => checkObservedPull(prior, replay)).toThrow(/改动文件清单不完整/)
    }
    earlier.target = target
    for (const field of ['baseSha', 'headSha', 'candidateTreeSha'] as const) {
      earlier.pull = { ...pull, [field]: '8'.repeat(40) }
      expect(() => checkObservedPull(prior, replay)).toThrow(/改动文件清单不完整/)
    }
    earlier.pull = { ...pull, changedFiles: 4, renamedFiles: 0 }
    earlier.changedFilePaths = replay.changedFilePaths
    expect(() => checkObservedPull(prior, replay)).toThrow(/改动文件清单不完整/)
  })

  it.each([undefined, 1])('keeps a rename source supplied by either list (renamedFiles = %s)', renamedFiles => {
    const destinations = [css, rename.filename, test]
    const expected = [...flat, css].sort()
    expect(check(proper, { renamedFiles, changedFilePaths: destinations }).changedFilePaths).toEqual(expected)
    expect(check(destinations, { renamedFiles, changedFilePaths: proper }).changedFilePaths).toEqual(expected)
  })

  it.each(['modified', 'added', 'removed'])('R8-05 · dual-conflict and dual-reverse reject %s versus renamed', status => {
    const companion = [{ filename: rename.filename, status }, modified(test), modified(css)]
    for (const renamedFiles of [undefined, 1]) {
      expect(() => check(proper, { renamedFiles, changedFilePaths: companion })).toThrow(/改动文件清单不完整/)
      expect(() => check(companion, { renamedFiles, changedFilePaths: proper })).toThrow(/改动文件清单不完整/)
    }
  })

  it('R8-05 · explicit status aliases agree, different non-rename statuses conflict and omitted claims stay neutral', () => {
    const pair = { oldPath: rename.previous_filename, newPath: rename.filename }
    const source = [pair, modified(test), { filename: css, status: 'removed' }]
    for (const destination of [rename.filename, { filename: rename.filename }]) {
      const companion = [destination, { filename: test, status: 'changed' }, { filename: css, status: 'removed' }]
      for (const [first, second] of [[source, companion], [companion, source]] as const)
        expect(check(first, { changedFilePaths: second }).changedFilePaths).toEqual([...flat, css].sort())
    }
    const conflicting = [{ filename: rename.filename, status: 'added' }, test, css]
    expect(() => check(source, { renamedFiles: 1, changedFilePaths: conflicting })).toThrow(/改动文件清单不完整/)
    const plain = [modified(rename.filename), modified(test), modified(css)]
    expect(() => check(plain, { renamedFiles: 0, changedFilePaths: conflicting })).toThrow(/改动文件清单不完整/)
    expect(() => check(conflicting, { changedFilePaths: plain })).toThrow(/改动文件清单不完整/)
  })

  const stylesheet = { oldPath: 'src/cart.css', newPath: css }
  const otherRename = [rename.filename, test, stylesheet]
  it('keeps both rename sources when one reader omits a source and the provider reports no rename count', () => {
    const both = [rename, modified(test), stylesheet]
    expect(check(both, { changedFilePaths: otherRename }).changedFilePaths).toEqual([...flat, css, stylesheet.oldPath].sort())
    expect(() => check(proper, { changedFilePaths: otherRename })).toThrow(/改动文件清单不完整/)
  })

  it.each([
    { count: 1, problem: 'the union has more renames than declared' },
    { count: 2, problem: 'neither list provides every declared rename' },
  ])('rejects partial rename lists when $problem', ({ count }) => {
    expect(() => check([rename, test, css], { renamedFiles: count, changedFilePaths: otherRename })).toThrow(/改动文件清单不完整/)
  })

  it('rejects swapped origins even when the destination and expanded path sets match', () => {
    const swapped = [{ oldPath: stylesheet.oldPath, newPath: rename.filename }, test, { oldPath: rename.previous_filename, newPath: css }]
    expect(() => check([rename, test, stylesheet], { renamedFiles: 2, changedFilePaths: swapped })).toThrow(/改动文件清单不完整/)
  })

  it.each([
    { reason: 'incomplete second list', paths: [rename.filename, test] },
    { reason: 'duplicate destination', paths: [rename.filename, test, test] },
    { reason: 'conflicting origin', paths: [{ oldPath: 'src/other.ts', newPath: rename.filename }, test, css] },
    { reason: 'origin reused by a different destination', paths: [rename.filename, { oldPath: rename.previous_filename, newPath: test }, css] },
    { reason: 'substituted file', paths: [rename, test, 'src/other.css'] },
    { reason: 'reversed rename', paths: [{ oldPath: rename.filename, newPath: rename.previous_filename }, test, css] },
  ])('rejects inconsistent lists ($reason)', ({ paths }) => {
    expect(() => check(proper, { changedFilePaths: paths })).toThrow(/改动文件清单不完整/)
  })
})

// The rows of the docs/003 table, in order; a Ticket that matches several rows takes the first.
describe('ticketStage', () => {
  it.each([
    ['an undelivered Input', ticket({ delivery: { error: 'offline', at: '' } }), { stage: 'person', action: 'delivery' }],
    ['delivery before answer and review', ticket({ delivery: { error: 'offline', at: '' }, attention, assignments: [reported('ready')] }), { stage: 'person', action: 'delivery' }],
    ['an Attention', ticket({ attention }), { stage: 'person', action: 'answer' }],
    ['an answered Attention whose worker is resuming', ticket({ attention: { ...attention, answeredBy: { commandId: 'c1', triggerId: 'e', at: 'later' } }, ...answered, assignments: [reportedAt('blocked')] }), { stage: 'working' }],
    ['answer before review', ticket({ attention, assignments: [reported('ready')] }), { stage: 'person', action: 'answer' }],
    ['answer before a failure', ticket({ attention, assignments: [reported('failed')] }), { stage: 'person', action: 'answer' }],
    ['a ready Report', ticket({ assignments: [reported('ready')] }), { stage: 'person', action: 'review' }],
    ['a ready Report of an ended Assignment', ticket({ assignments: [reported('ready', { state: 'ended' })] }), { stage: 'person', action: 'review' }],
    ['a blocked Report', ticket({ assignments: [reported('blocked')] }), { stage: 'person', action: 'blocked' }],
    ['a failed Report', ticket({ assignments: [reported('failed')] }), { stage: 'person', action: 'failed' }],
    ['a blocked Report a person answered since', ticket({ ...answered, assignments: [reportedAt('blocked')] }), { stage: 'working' }],
    ['no Assignment', ticket({ assignments: [] }), { stage: 'working', action: 'queued' }],
    ['a pending Assignment', ticket({ assignments: [reported('failed', { state: 'ended' }), assignment({ state: 'pending' })] }), { stage: 'working', action: 'queued' }],
    ['a waiting Report', ticket({ assignments: [reported('waiting')] }), { stage: 'idle' }],
    ['an ended Assignment', ticket({ assignments: [assignment({ state: 'ended' })] }), { stage: 'idle' }],
    ['a running Assignment', ticket(), { stage: 'working' }],
    ['a progress Report', ticket({ assignments: [reported('progress')] }), { stage: 'working' }],
    ['an ended Ticket', ticket({ ended, attention, assignments: [reported('failed')] }), { stage: 'ended' }],
  ])('%s', (_name, value, stage) => { expect(ticketStage(value)).toEqual(stage) })

  it.each([['shop', 2], ['client', 1]] as const)(
    'R4-11 · after shop#1 merges, show the outstanding confirmation for %s#%i', (repoId, prNumber) => {
      const spec = AcceptanceSpecSchema.parse({ targetMilestone: 'merged', forbiddenChanges: [], mandatoryIds: ['save'],
        criteria: [{ id: 'save', description: '刷新后订单仍在' }] })
      const candidate = (repoId: string, prNumber: number, base: string, head: string, tree: string): CandidateObservation => {
        const binding: CandidateBinding = { repoId, baseRef: 'main', baseSha: base.repeat(40), headSha: head.repeat(40),
          candidateTreeSha: tree.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest }
        return {
          target: { repoId, prNumber, baseRef: 'main', authorInstanceId: 'dev', qaInstanceId: 'qa',
            reviewInstanceId: 'quality', isSelfRepo: true },
          pull: { ...binding, prNumber, state: 'open', isDraft: false, mergeable: true, requiredChecks: ['success'],
            changedFiles: 2, renamedFiles: 0, changedFilePaths: ['src/order.ts', 'tests/order.spec.ts'], testsCommitted: true,
            selfTestEvidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'dev/save' }] },
          currentRemoteState: binding,
          qa: { binding, instanceId: 'qa', verdict: 'passed', suiteEvidence: 'qa/tests', userJourneyEvidence: 'qa/browser',
            evidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'qa/save' }] },
          review: { binding, instanceId: 'quality', verdict: 'passed', codeEvidence: 'code',
            permissionsEvidence: 'permissions', testIntegrityEvidence: 'regressions' },
        }
      }
      const first = candidate('shop', 1, '1', '2', '3'), second = candidate(repoId, prNumber, '4', '5', '6')
      const candidates = [first, second]
      const merge = (item: CandidateObservation, sha: string) => {
        const binding = item.qa!.binding, evidenceRef = 'merge/' + sha
        item.explicitReleaseApproval = { binding, userId: 'owner', action: 'merge', manual: true, prNumber: item.target.prNumber }
        item.released = { binding, action: 'merge', evidenceRef }
        item.mergedCommit = { sha, treeSha: binding.candidateTreeSha, evidenceRef }
        item.currentRemoteState = { ...binding, currentBaseSha: sha }
      }
      merge(first, '4'.repeat(40))
      const current = reported('waiting', { acceptanceSpec: spec, resultReviews: [
        { id: 'review', at: '', contextRef: 'request', evidenceRef: 'results', summary: '', verificationRevision: 1 },
      ] })
      const follows: NonNullable<Ticket['follows']> = candidates.map(({ target }) => ({ own: true, repoId: target.repoId,
        thread: 'github-pr:org/' + target.repoId + '#' + target.prNumber }))
      follows[0]!.closed = { outcome: 'merged', at: '2026-12-26T01:00:00.000Z' }
      const value = ticket({ acceptanceSpec: spec, assignments: [current], joinBarrier: candidates.map(c => c.target), follows })
      bindCompletionPolicy(value, true)
      const refresh = () => {
        const queryDigest = completionContext(value)
        current.resultReviews![0]!.verification = { context: queryDigest, revision: 1, queryDigest, observation: { candidates },
          verifiedGateReceipts: candidates.map(c => verifiedGateReceipt(value, c, queryDigest)!) }
      }
      refresh()
      expect(ticketStage(value)).toMatchObject({ stage: 'person', action: 'review', status: 'verified_waiting_user_confirm' })
      expect(() => requireStageAcceptance(value)).toThrow()
      merge(second, '7'.repeat(40))
      refresh()
      expect(evaluateStage(value)?.status).toBe('pending')
      expect(() => requireStageAcceptance(value)).toThrow()
      follows[1]!.closed = { outcome: 'merged', at: '2026-12-26T02:00:00.000Z' }
      refresh()
      expect(() => requireStageAcceptance(value)).not.toThrow()
    })
})

describe('canRetry', () => {
  it.each([
    ['a failed open Ticket', true, ticket({ assignments: [reported('failed')] })],
    ['a blocked open Ticket', true, ticket({ assignments: [reported('blocked')] })],
    ['a failed Ticket that also awaits an answer', true, ticket({ attention, assignments: [reported('failed')] })],
    ['a blocked Ticket whose Input is undelivered', true, ticket({ delivery: { error: 'offline', at: '' }, assignments: [reported('blocked')] })],
    ['a failed Ticket that ended', false, ticket({ ended, assignments: [reported('failed')] })],
    ['a Ticket retried already, whose new Assignment is pending', false, ticket({ assignments: [reported('failed', { state: 'ended' }), assignment({ state: 'pending' })] })],
    ['a ready Ticket', false, ticket({ assignments: [reported('ready')] })],
    ['a running Ticket', false, ticket()],
    ['a Ticket without an Assignment', false, ticket({ assignments: [] })],
    // The worker has the person's message, as the Ticket's stage says, so a retry would only interrupt it.
    ['a failed Ticket a person answered since', false, ticket({ ...answered, assignments: [reportedAt('failed')] })],
    // Unless delivering that message failed: a new Assignment starts the worker again and takes the message.
    ['a failed Ticket whose delivery of a person\'s answer failed', true,
      ticket({ ...answered, delivery: { error: 'offline', at: '' }, assignments: [reportedAt('failed')] })],
    ['a working Ticket whose Input could not be delivered', true, ticket({ delivery: { error: 'offline', at: '' } })],
    ['an ended Ticket whose Input could not be delivered', false, ticket({ ended, delivery: { error: 'offline', at: '' } })],
  ])('%s: %s', (_name, expected, value) => { expect(canRetry(value)).toBe(expected) })
  it('offers a retry in each person stage a new Assignment remedies', () => {
    const delivery = ticket({ ...answered, delivery: { error: 'offline', at: '' }, assignments: [reportedAt('failed')] })
    expect(ticketStage(delivery)).toEqual({ stage: 'person', action: 'delivery' })
    expect(canRetry(delivery)).toBe(true)
  })
})
