/** Deterministic checks over a trusted repository observation. Worker reports cannot set these facts. */
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { BusinessObserver } from './business-verification.ts'
import { AcceptanceEvidenceSchema, CandidateBindingSchema, revalidateCandidate, verifyAcceptanceCoverage,
  type AcceptanceSpec, type CandidateBinding } from '../core/acceptance-spec.ts'

declare module '../core/model.ts' {
  interface Assignment {
    /** The exact PRs admitted for independent verification. Never replaced on a transport retry. */
    verificationCandidates?: readonly (CandidateBinding & { prNumber: number })[]
  }
}

// BusinessVerification and DelegationExecutor share one owner Store. Keep the live reader local
// to that owner, out of SQLite and out of the serializable delegation envelope.
const observers = new WeakMap<Store, BusinessObserver>()
export function bindPreflightObserver(store: Store, observer: BusinessObserver | undefined): void {
  if (observer) observers.set(store, observer)
  else observers.delete(store)
}
export const preflightObserver = (store: Store) => observers.get(store)

// A check run has a status and a terminal conclusion. A commit status has a state.
const check = z.union([z.string(), z.object({
  name: z.string().optional(), context: z.string().optional(), headSha: z.string().optional(),
  __typename: z.enum(['CheckRun', 'StatusContext']).optional(), bucket: z.string().optional(),
  state: z.string().optional(), status: z.string().optional(), conclusion: z.string().nullish(),
})])
const checks = z.array(check).readonly()
export const PullPreflightSchema = z.object({
  repoId: z.string(), prNumber: z.number().int().positive(), baseRef: z.string(), baseSha: z.string(),
  currentBaseSha: z.string().optional(), headSha: z.string(), candidateTreeSha: z.string(),
  acceptanceSpecDigest: z.string().optional(),
  changedFiles: z.number().int(), renamedFiles: z.number().int().nonnegative().optional(),
  state: z.string().toLowerCase(), isDraft: z.boolean(),
  draft: z.boolean().optional(), merged: z.boolean().optional(),
  baseRefName: z.string().optional(), baseRefOid: z.string().optional(), headRefOid: z.string().optional(),
  mergeable: z.union([z.boolean(), z.string()]).optional(), mergeStateStatus: z.string().optional(), hasConflicts: z.boolean().optional(),
  requiredChecks: checks.optional(), statusCheckRollup: checks.optional(),
  selfTestEvidence: z.array(AcceptanceEvidenceSchema).readonly(),
  requiresRepositoryTests: z.boolean().optional(), testsCommitted: z.boolean().optional(),
  testFilesChanged: z.number().int().nonnegative().optional(),
})
export type PullPreflight = z.infer<typeof PullPreflightSchema>

const passed = (status: string) => ['SUCCESS', 'PASSED'].includes(status.toUpperCase())
// A terminal failure or a pending state must not be interpreted as the name of an unrelated successful job.
const nonPassing = new Set(['FAIL', 'FAILURE', 'FAILED', 'ERROR', 'EXPECTED', 'PENDING', 'IN_PROGRESS', 'QUEUED', 'REQUESTED', 'WAITING',
  'CANCELLED', 'ACTION_REQUIRED', 'NEUTRAL', 'SKIPPED', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT', 'UNKNOWN'])
function green(item: z.infer<typeof check>, headSha: string): boolean {
  if (typeof item === 'string') return passed(item)
  if (item.headSha !== undefined && item.headSha !== headSha) return false
  if (item.bucket !== undefined && item.bucket !== 'pass') return false
  if (item.__typename === 'CheckRun' && item.status?.toUpperCase() !== 'COMPLETED') return false
  if (item.__typename === 'StatusContext' && !item.state) return false
  if (item.status?.toUpperCase() === 'COMPLETED' && !item.conclusion) return false
  const results = [item.state, item.conclusion, item.status?.toUpperCase() === 'COMPLETED' ? undefined : item.status]
    .filter(value => value !== undefined)
  return !!results.length && results.every(value => !!value && passed(value))
}

function checksPassed({ requiredChecks, statusCheckRollup, headSha }: PullPreflight): boolean {
  // An explicit empty list means the repository has no required checks. Missing observations are unknown.
  if (!requiredChecks && !statusCheckRollup?.length) return false
  if (statusCheckRollup?.some(item => !green(item, headSha))) return false
  return !requiredChecks || requiredChecks.every(item => green(item, headSha)
    || typeof item === 'string' && !!item.trim() && !nonPassing.has(item.trim().toUpperCase()) && !!statusCheckRollup?.some(observed =>
      typeof observed !== 'string' && (observed.name ?? observed.context) === item))
}

/** A policy flag cannot waive the regression test. Disagreeing observations cannot replace each other. */
export function hasRegressionTests({ testsCommitted, testFilesChanged, changedFiles }: PullPreflight): boolean {
  if (testFilesChanged === undefined) return testsCommitted === true
  return testsCommitted !== false && Number.isSafeInteger(testFilesChanged) && testFilesChanged > 0 && testFilesChanged <= changedFiles
}

/** Only an open, non-draft PR against the independently selected branch can be sent for dual verification. */
export function preflightPull(input: PullPreflight, spec: AcceptanceSpec, expectedBaseRef: string): CandidateBinding {
  const observation = PullPreflightSchema.safeParse(input)
  if (!observation.success) throw new Error('拉取请求的检查记录不完整，请重新获取。')
  const pull = observation.data
  if (pull.changedFiles <= 0) throw new Error('拉取请求没有文件改动，请检查提交内容。')
  if (pull.state !== 'open' || pull.isDraft || pull.draft || pull.merged) throw new Error('请先打开拉取请求并结束草稿状态。')
  if (pull.baseRef !== expectedBaseRef || pull.baseRefName !== undefined && pull.baseRefName !== expectedBaseRef)
    throw new Error('拉取请求的目标分支与任务要求不符。')
  if (pull.baseRefOid !== undefined && pull.baseRefOid !== pull.baseSha || pull.headRefOid !== undefined && pull.headRefOid !== pull.headSha)
    throw new Error('拉取请求的提交已变化，请重新获取并验证。')
  const { mergeable, mergeStateStatus, hasConflicts } = pull
  if (mergeable === undefined && mergeStateStatus === undefined && hasConflicts === undefined
    || mergeable !== undefined && mergeable !== true && String(mergeable).toUpperCase() !== 'MERGEABLE'
    || mergeStateStatus !== undefined && mergeStateStatus.toUpperCase() !== 'CLEAN'
    || hasConflicts === true) throw new Error('拉取请求有冲突或还不能确认能否合并，请核对后重试。')
  if (!checksPassed(pull)) throw new Error('持续集成检查还没有全部通过，请核对必需的检查结果。')
  if (!verifyAcceptanceCoverage(spec, pull.selfTestEvidence)) throw new Error('请按每个必验项提供研发自测通过的记录。')
  if (!hasRegressionTests(pull)) throw new Error('请把回归测试和代码一起提交。')
  const { repoId, baseRef, baseSha, headSha, candidateTreeSha, acceptanceSpecDigest = spec.acceptanceSpecDigest } = pull
  const binding = CandidateBindingSchema.safeParse({ repoId, baseRef, baseSha, headSha, candidateTreeSha, acceptanceSpecDigest })
  if (!binding.success || !revalidateCandidate(binding.data, { ...pull, acceptanceSpecDigest: spec.acceptanceSpecDigest }))
    throw new Error('提交、目标分支或验收要求与候选版本不一致，请重新验证。')
  return binding.data
}
