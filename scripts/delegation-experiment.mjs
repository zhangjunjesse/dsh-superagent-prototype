/**
 * Validate and compare a bounded delegation-efficiency experiment ledger.
 *
 * This module never calls a model, GitHub, CI, or a business runtime. It only
 * reads a JSON ledger that was produced by an already-authorized experiment.
 * A calibration ledger has exactly six scenario pairs and twelve primary runs.
 * Retries are retained and counted against the declared attempt budget.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  decodeExperimentJson, knownCost, requestLedger, verifyAttemptRecord, verifyBusinessRecord, verifyFrozenPlan, verifyObservation,
} from './delegation-experiment-v2.mjs'

export const CALIBRATION_PAIRS = 6
export const CALIBRATION_RUNS = CALIBRATION_PAIRS * 2

const phases = new Set(['offline-replay', 'real-calibration'])
const outcomes = new Set(['success', 'failed', 'interrupted'])
const cacheStates = new Set(['cold', 'hot', 'unknown'])

const text = value => typeof value === 'string' && value.trim().length > 0
const integer = value => Number.isSafeInteger(value) && value >= 0
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const decimal = value => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const relativeEvidence = value => text(value) && !value.startsWith('/') && !value.includes('\\') && !value.split('/').some(part => !part || part === '.' || part === '..')

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  return JSON.stringify(value)
}

function same(left, right, message) {
  assert.equal(canonical(left), canonical(right), message)
}

function sum(values) {
  return values.every(value => value !== null) ? values.reduce((total, value) => total + value, 0) : null
}

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function reduction(before, after) {
  if (before === null || after === null || before === 0) return null
  return 1 - after / before
}

function validateAttempt(attempt, label, evidence, phase, version) {
  assert.ok(attempt && typeof attempt === 'object', label + ' must be an object')
  assert.ok(outcomes.has(attempt.outcome) || version === 2 && ['cancelled', 'timeout'].includes(attempt.outcome), label + ' has an invalid outcome')
  assert.ok(text(attempt.evidence) && relativeEvidence(attempt.evidence), label + ' needs a relative evidence path')
  assert.ok(sha256(attempt.evidenceSha256), label + ' needs an evidenceSha256')
  assert.ok(!evidence.has(attempt.evidence), 'Evidence is reused: ' + attempt.evidence)
  evidence.add(attempt.evidence)
  if (version === 2) {
    assert.ok(Array.isArray(attempt.operations), 'provide the original operation records')
    for (const item of attempt.operations.filter(event => event.kind === 'business')) {
      assert.ok(relativeEvidence(item.evidence) && !evidence.has(item.evidence), 'invalid or reused business evidence path')
      if (phase === 'offline-replay') assert.ok(item.evidence.startsWith('replay/'), 'offline business evidence must be under replay/')
      evidence.add(item.evidence)
    }
  }
  if (phase === 'offline-replay') assert.ok(attempt.evidence.startsWith('replay/'), label + ' offline evidence must be under replay/')
  assert.ok(integer(attempt.elapsedMs) || attempt.elapsedMs === null, label + ' has invalid elapsedMs')
  assert.ok(integer(attempt.humanInterventions) || attempt.humanInterventions === null, label + ' has invalid humanInterventions')
  assert.ok(integer(attempt.retries) || attempt.retries === null, label + ' has invalid retries')
  if (version === 1) {
    assert.ok(!('requests' in attempt), 'version 1 cannot account for multiple provider requests')
    assert.ok(!('operations' in attempt), 'version 1 cannot reinterpret versioned operations')
    assert.ok(!attempt.retries, 'version 1 cannot reconcile internal retries, use a request ledger')
  }
  assert.ok(decimal(attempt.costUsd), label + ' has invalid costUsd')
  if ([attempt.elapsedMs, attempt.humanInterventions, attempt.retries, attempt.costUsd].includes(null))
    assert.ok(text(attempt.missing), label + ' must explain missing measurements')
  const usage = attempt.usage
  assert.ok(usage && typeof usage === 'object', label + ' needs usage')
  for (const key of ['inputTokens', 'cacheReadTokens', 'outputTokens'])
    assert.ok(integer(usage[key]) || usage[key] === null, label + ' has invalid ' + key)
  if ([usage.inputTokens, usage.cacheReadTokens, usage.outputTokens].includes(null))
    assert.ok(text(attempt.missing), label + ' must explain missing usage')
  if (usage.inputTokens !== null && usage.cacheReadTokens !== null)
    assert.ok(usage.cacheReadTokens <= usage.inputTokens, label + ' cacheReadTokens exceeds inputTokens')
  assert.ok(attempt.acceptance && typeof attempt.acceptance.passed === 'boolean', label + ' needs acceptance evidence')
  assert.ok(attempt.acceptance.passed === true || text(attempt.acceptance.reason), label + ' must explain rejected acceptance')
}

function validateArm(arm, label, evidence, phase, version) {
  assert.ok(arm && typeof arm === 'object', label + ' must be an object')
  if (version === 1) assert.ok(!('observed' in arm), 'version 1 cannot reinterpret versioned observations')
  assert.ok(text(arm.runId), label + ' needs runId')
  assert.ok(Array.isArray(arm.attempts) && arm.attempts.length > 0, label + ' needs attempts')
  for (const [index, attempt] of arm.attempts.entries()) validateAttempt(attempt, label + '.attempts[' + index + ']', evidence, phase, version)
  for (const attempt of arm.attempts.slice(0, -1)) assert.notEqual(attempt.outcome, 'success', label + ' retries after success')
  return {
    runId: arm.runId,
    outcome: arm.attempts.at(-1).outcome,
    elapsedMs: sum(arm.attempts.map(attempt => attempt.elapsedMs)),
    costUsd: arm.attempts.some(attempt => attempt.costUsd === null) ? null : knownCost(arm.attempts.map(attempt => attempt.costUsd), null),
    inputTokens: sum(arm.attempts.map(attempt => attempt.usage.inputTokens)),
    cacheReadTokens: sum(arm.attempts.map(attempt => attempt.usage.cacheReadTokens)),
    outputTokens: sum(arm.attempts.map(attempt => attempt.usage.outputTokens)),
    humanInterventions: sum(arm.attempts.map(attempt => attempt.humanInterventions)),
    retries: arm.attempts.length - 1,
    accepted: arm.attempts.at(-1).acceptance.passed,
  }
}

function validateTopLevel(input) {
  assert.ok(input?.schemaVersion === 1 || input?.schemaVersion === 2, 'schemaVersion must be 1 or 2')
  if (input.schemaVersion === 1) assert.ok(!('billing' in input || 'comparison' in input || 'changePlan' in input),
    'version 1 cannot reinterpret versioned billing')
  assert.ok(text(input.experimentId), 'experimentId is required')
  assert.ok(phases.has(input.phase), 'phase must be offline-replay or real-calibration')
  assert.ok(input.baseline && input.candidate, 'baseline and candidate versions are required')
  for (const [name, version] of Object.entries({ baseline: input.baseline, candidate: input.candidate })) {
    assert.ok(text(version.commit), name + '.commit is required')
    assert.ok(text(version.packageDigest) && sha256(version.packageDigest), name + '.packageDigest is required')
  }
  if (input.phase === 'real-calibration') assert.notEqual(input.baseline.commit, input.candidate.commit, 'calibration arms must use distinct commits')
  assert.ok(input.conditions && typeof input.conditions === 'object' && Object.keys(input.conditions).length > 0, 'conditions are required')
  assert.ok(Array.isArray(input.stopConditions) && input.stopConditions.length > 0 && input.stopConditions.every(text), 'stopConditions are required')
  assert.ok(input.budget && typeof input.budget === 'object', 'budget is required')
  assert.ok(positiveInteger(input.budget.maxRuns), 'budget.maxRuns is required')
  assert.ok(positiveInteger(input.budget.maxAttempts), 'budget.maxAttempts is required')
  assert.ok(integer(input.budget.maxWallMs) && input.budget.maxWallMs > 0, 'budget.maxWallMs is required')
  assert.ok(decimal(input.budget.maxCostUsd), 'budget.maxCostUsd is invalid')
  if (input.budget.maxCostUsd === null) assert.ok(text(input.budget.costMissing), 'missing cost budget needs an explanation')
  assert.ok(integer(input.observedWallMs) || input.observedWallMs === null, 'observedWallMs is required')
  if (input.observedWallMs === null) assert.ok(text(input.observedMissing), 'missing observedWallMs needs an explanation')
  assert.ok(integer(input.externalCalls), 'externalCalls is required')
  if (input.phase === 'offline-replay') assert.equal(input.externalCalls, 0, 'offline replay cannot make external calls')
  if (input.phase === 'real-calibration') assert.ok(input.externalCalls >= CALIBRATION_RUNS, 'real calibration needs external model calls')
  assert.ok(Array.isArray(input.pairs) && input.pairs.length > 0, 'pairs are required')
  if (input.phase === 'real-calibration') {
    assert.equal(input.pairs.length, CALIBRATION_PAIRS, 'real calibration requires exactly six pairs')
    assert.equal(input.budget.maxRuns, CALIBRATION_RUNS, 'real calibration requires twelve primary runs')
  }
  return input
}

/** A v2 summary alone supports accounting, never calibration. Read the approved plan
 *  and all evidence in this call so a previous verification cannot certify new data.
 */
export function evaluateExperiment(input, source) {
  validateTopLevel(input)
  const detailed = input.schemaVersion === 2 ? requestLedger(input) : null
  const evidence = new Set(), runIds = new Set(), pairIds = new Set(), rows = []
  let attemptCount = 0, failedPairs = 0, missingCostPairs = 0
  for (const [index, pair] of input.pairs.entries()) {
    assert.ok(pair && typeof pair === 'object', 'pairs[' + index + '] must be an object')
    assert.ok(text(pair.pairId) && !pairIds.has(pair.pairId), 'pairId is missing or repeated')
    pairIds.add(pair.pairId)
    assert.ok(pair.scenario && typeof pair.scenario === 'object', pair.pairId + ' needs scenario')
    assert.ok(text(pair.scenario.scenarioId), pair.pairId + ' needs scenarioId')
    for (const key of ['inputDigest', 'permissionDigest', 'promptDigest', 'toolsDigest'])
      assert.ok(text(pair.scenario[key]) && sha256(pair.scenario[key]), pair.pairId + ' needs ' + key)
    assert.ok(cacheStates.has(pair.scenario.cacheState), pair.pairId + ' has invalid cacheState')
    same(pair.scenario.conditions, input.conditions, pair.pairId + ' changed frozen conditions')
    const summaries = {}
    for (const [armName, arm] of [['baseline', pair.baseline], ['candidate', pair.candidate]]) {
      assert.ok(!runIds.has(arm?.runId), 'runId is missing or repeated')
      runIds.add(arm?.runId)
      attemptCount += arm?.attempts?.length ?? 0
      const summary = validateArm(arm, pair.pairId + '.' + armName, evidence, input.phase, input.schemaVersion)
      summaries[armName] = detailed ? detailed.arm(pair, armName, summary) : summary
    }
    const before = summaries.baseline, after = summaries.candidate
    // Comparability, final outcome and missing bills are independent observations.
    const succeeded = [before, after].every(arm => arm.outcome === 'success' && arm.accepted)
    if (!succeeded) failedPairs++
    if (before.costUsd === null || after.costUsd === null) missingCostPairs++
    rows.push({
      pairId: pair.pairId, scenarioId: pair.scenario.scenarioId, cacheState: pair.scenario.cacheState,
      baseline: before, candidate: after,
      elapsedReduction: reduction(before.elapsedMs, after.elapsedMs),
      ...(detailed ? { handoffWaitReduction: median(before.checks.flatMap((item, i) => {
        const delta = reduction(item.handoffWaitMs, after.checks[i].handoffWaitMs)
        return delta === null ? [] : [delta]
      })) } : {}),
      nonCachedInputReduction: reduction(before.inputTokens === null || before.cacheReadTokens === null ? null : before.inputTokens - before.cacheReadTokens,
        after.inputTokens === null || after.cacheReadTokens === null ? null : after.inputTokens - after.cacheReadTokens),
      outputReduction: reduction(before.outputTokens, after.outputTokens),
      costReduction: reduction(before.costUsd, after.costUsd),
      comparable: pair.scenario.cacheState !== 'unknown' && succeeded,
    })
  }
  assert.equal(runIds.size, input.pairs.length * 2, 'each pair needs one distinct baseline and candidate run')
  assert.ok(input.pairs.length * 2 <= input.budget.maxRuns, 'primary run budget exceeded')
  assert.ok(attemptCount <= input.budget.maxAttempts, 'attempt budget exceeded')
  const accounting = detailed?.finish()
  if (!detailed && input.phase === 'real-calibration') assert.equal(input.externalCalls, attemptCount, 'externalCalls must equal recorded model attempts')
  const recordedElapsed = rows.flatMap(row => [row.baseline.elapsedMs, row.candidate.elapsedMs]).filter(value => value !== null)
  // Runs may be scheduled sequentially or in parallel. The wall clock cannot
  // be below the longest recorded arm, while sum would reject valid parallel runs.
  const knownElapsed = input.pairs.flatMap(pair => [pair.baseline, pair.candidate].map(arm =>
    arm.attempts.reduce((amount, item) => amount + (item.elapsedMs ?? 0), 0)))
  const measuredElapsed = Math.max(...recordedElapsed, ...knownElapsed)
  assert.ok(measuredElapsed <= input.budget.maxWallMs, 'wall-time budget exceeded by recorded attempts')
  if (input.observedWallMs !== null) {
    assert.ok(input.observedWallMs <= input.budget.maxWallMs, 'wall-time budget exceeded')
    if (measuredElapsed !== null) assert.ok(input.observedWallMs >= measuredElapsed, 'observedWallMs is below recorded attempt time')
  }
  const attempts = input.pairs.flatMap(pair => [...pair.baseline.attempts, ...pair.candidate.attempts])
  const knownCostUsd = accounting?.knownCostUsd ?? knownCost(attempts.map(item => item.costUsd), input.budget.maxCostUsd)
  const observedCost = attempts.some(item => item.costUsd === null) ? null : knownCostUsd
  const checked = source && verifySources(input, source)
  const unverified = !!detailed && !checked?.frozenPlan
  if (unverified) for (const row of rows) row.comparable = false
  const values = key => rows.filter(row => row.comparable && row[key] !== null).map(row => row[key])
  const elapsed = values('elapsedReduction'), tokens = values('nonCachedInputReduction'), output = values('outputReduction'), cost = values('costReduction')
  const comparablePairs = rows.filter(row => row.comparable).length
  const complete = comparablePairs === rows.length && input.observedWallMs !== null && attempts.every(item => item.retries !== null)
    && rows.every(row =>
    [row.baseline.elapsedMs, row.candidate.elapsedMs, row.baseline.inputTokens, row.candidate.inputTokens,
      row.baseline.cacheReadTokens, row.candidate.cacheReadTokens, row.baseline.outputTokens, row.candidate.outputTokens,
      row.baseline.humanInterventions, row.candidate.humanInterventions, row.baseline.retries, row.candidate.retries]
      .every(value => value !== null))
  const strata = Object.fromEntries([...new Set(rows.map(row => row.cacheState))].map(state => {
    const selected = rows.filter(row => row.cacheState === state && row.comparable)
    return [state, {
      pairs: selected.length,
      ...(detailed ? { medianHandoffWaitReduction: median(selected.map(row => row.handoffWaitReduction).filter(value => value !== null)) } : {}),
      medianElapsedReduction: median(selected.map(row => row.elapsedReduction).filter(value => value !== null)),
      medianNonCachedInputReduction: median(selected.map(row => row.nonCachedInputReduction).filter(value => value !== null)),
      medianOutputReduction: median(selected.map(row => row.outputReduction).filter(value => value !== null)),
      medianCostReduction: selected.every(row => row.costReduction !== null) ? median(selected.map(row => row.costReduction)) : null,
    }]
  }))
  const mixedCacheStates = Object.keys(strata).length > 1
  // A reconciled calibration is still useful if it shows a regression. Never classify it as a full improvement.
  const regressions = detailed ? rows.flatMap(row =>
    ['costUsd', 'humanInterventions', 'failures', 'timeouts', 'modelFailures', 'modelTimeouts'].flatMap(metric => {
      const before = row.baseline[metric], after = row.candidate[metric]
      return before !== null && after !== null && after > before ? [{ pairId: row.pairId, metric, before, after }] : []
    })) : []
  const componentMetrics = {
    elapsed: complete && elapsed.length === rows.length,
    nonCachedInput: complete && tokens.length === rows.length,
    output: complete && output.length === rows.length,
    cost: complete && cost.length === rows.length,
    full: !regressions.length && complete && elapsed.length === rows.length && tokens.length === rows.length && cost.length === rows.length,
  }
  const claims = input.phase === 'offline-replay' || input.comparison === 'full-change'
    ? { elapsed: false, nonCachedInput: false, output: false, cost: false, full: false }
    : componentMetrics
  return {
    ...checked,
    ...(detailed ? { conditionsVerified: !unverified } : {}),
    schemaVersion: input.schemaVersion, ...(detailed ? { comparison: input.comparison, regressions, ...accounting,
      runRetries: attemptCount - runIds.size } : {}), experimentId: input.experimentId, phase: input.phase,
    versions: input.baseline.commit === input.candidate.commit ? null : { baseline: input.baseline, candidate: input.candidate },
    budget: input.budget, stopConditions: input.stopConditions, primaryRuns: input.pairs.length * 2, attempts: attemptCount,
    observedWallMs: input.observedWallMs, externalCalls: input.externalCalls,
    comparablePairs, pairs: rows,
    claims,
    componentMetrics: input.phase === 'offline-replay' ? componentMetrics : null,
    performanceClaimAllowed: false,
    summary: {
      medianElapsedReduction: mixedCacheStates ? null : median(elapsed), medianNonCachedInputReduction: mixedCacheStates ? null : median(tokens),
      medianOutputReduction: mixedCacheStates ? null : median(output), medianCostReduction: mixedCacheStates || cost.length !== rows.length ? null : median(cost),
      byCacheState: strata, mixedCacheStates,
      failedPairs, missingCostPairs,
      observedCostUsd: observedCost, knownCostUsd,
      ...(detailed ? { medianHandoffWaitReduction: mixedCacheStates ? null : median(values('handoffWaitReduction')) } : {}),
    },
    status: input.phase === 'offline-replay' ? 'component-only' : input.comparison === 'full-change' ? 'full-change-only'
      : complete && elapsed.length === rows.length && tokens.length === rows.length && cost.length === rows.length
        ? 'eligible' : comparablePairs ? 'partial' : 'inconclusive',
    caveats: [
      'This report validates a ledger and performs no model, GitHub, CI, or business-runtime calls.',
      ...(unverified ? ['No independently pinned pre-run plan and original observations verified. Runs are excluded from comparison.'] : []),
      ...(input.comparison === 'full-change' ? ['Tool or prompt changes are a separate comparison and cannot establish single-path calibration.'] : []),
      ...(input.phase === 'offline-replay' ? ['Offline metrics are component-only and cannot establish model, provider cost, or end-to-end performance claims.'] : []),
      'A calibration result is not a formal performance claim. Formal claims require the frozen approval, quality review and sample plan.',
      ...(regressions.length ? ['Higher cost, failures, timeouts or manual interventions are recorded separately and prevent a full improvement claim.'] : []),
      ...(mixedCacheStates ? ['Cold and hot cache strata are reported separately; pooled medians are suppressed.'] : []),
      ...(missingCostPairs ? ['Cost is not claimable because at least one arm has no billing receipt.'] : []),
      ...(rows.some(row => row.baseline.costUsd === 0) ? ['A zero baseline cost has no relative reduction.'] : []),
    ],
  }
}

function verifySources(input, { directory, planFile, approvedPlanSha256 }) {
  let frozenPlan
  if (planFile !== undefined || approvedPlanSha256 !== undefined) {
    assert.ok(input.schemaVersion === 2 && text(planFile) && sha256(approvedPlanSha256),
      'v2 verification needs a frozen plan file and its independently approved SHA-256')
    const bytes = readFileSync(planFile)
    const actual = createHash('sha256').update(bytes).digest('hex')
    assert.equal(actual, approvedPlanSha256, 'frozen plan hash mismatch')
    const plan = decodeExperimentJson(bytes)
    verifyFrozenPlan(input, plan)
    frozenPlan = { sha256: actual, approvalId: plan.approvalId, frozenAt: plan.frozenAt }
  }
  const evidence = verifyEvidenceFiles(input, directory, frozenPlan?.sha256)
  return frozenPlan ? { frozenPlan, evidence } : { evidence }
}

// V1 evidence may be opaque bytes. Detect the v2 receipt shape even when someone
// strips all the new fields from the summary and changes its declared version.
function verifyLegacyEvidence(bytes) {
  let record
  try { record = decodeExperimentJson(bytes) } catch { return }
  const attempt = Array.isArray(record?.requests) && Array.isArray(record?.operations)
  const operation = record?.operation
  const job = operation?.kind === 'business' && text(record.runId) && text(operation.attemptId) && text(operation.jobId)
  assert.ok(!attempt && !job && !(record?.comparison && record?.observed), 'version 1 cannot reuse v2 evidence')
}

/** Verify every recorded evidence hash against the ledger directory. */
export function verifyEvidenceFiles(input, directory, planSha256) {
  const checks = []
  const root = realpathSync(directory)
  const load = item => {
    assert.ok(relativeEvidence(item.evidence), 'invalid relative evidence path')
    const file = realpathSync(resolve(root, item.evidence))
    const path = relative(root, file)
    assert.ok(path && !isAbsolute(path) && !path.startsWith('..' + sep) && path !== '..', 'evidence escapes its ledger directory')
    const bytes = readFileSync(file)
    const actual = createHash('sha256').update(bytes).digest('hex')
    assert.equal(actual, item.evidenceSha256, 'Evidence hash mismatch: ' + item.evidence)
    checks.push({ path: item.evidence, sha256: actual, bytes: bytes.length })
    return bytes
  }
  for (const pair of input.pairs ?? []) {
    for (const side of ['baseline', 'candidate']) {
      const arm = pair[side]
      for (const attempt of arm.attempts ?? []) {
        const bytes = load(attempt)
        if (input.schemaVersion === 2) {
          verifyObservation(input, pair, side, verifyAttemptRecord(input, attempt, bytes), planSha256)
          for (const event of attempt.operations.filter(item => item.kind === 'business'))
            verifyObservation(input, pair, side, verifyBusinessRecord(arm, event, load(event)), planSha256)
        } else verifyLegacyEvidence(bytes)
      }
    }
  }
  return checks
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok([3, 5].includes(process.argv.length),
    'Usage: node scripts/delegation-experiment.mjs <ledger.json> [<frozen-plan.json> <approved-plan-sha256>]')
  const [, , ledgerFile, planFile, approvedPlanSha256] = process.argv
  const input = decodeExperimentJson(readFileSync(ledgerFile))
  const report = evaluateExperiment(input, { directory: dirname(resolve(ledgerFile)), planFile, approvedPlanSha256 })
  console.log(JSON.stringify(report, null, 2))
}
