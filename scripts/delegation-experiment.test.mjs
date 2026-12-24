import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { evaluateExperiment, verifyEvidenceFiles } from './delegation-experiment.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const fixed = 'a'.repeat(64)

function ledger({ phase = 'real-calibration', cost = null, cacheState = 'hot' } = {}) {
  const conditions = { permission: 'isolated-read', environment: 'node24', model: 'controlled', prompt: fixed }
  return {
    schemaVersion: 1, experimentId: 'efficiency-calibration-001', phase,
    baseline: { commit: 'base-commit', packageDigest: fixed },
    candidate: { commit: 'candidate-commit', packageDigest: 'b'.repeat(64) },
    conditions,
    stopConditions: ['budget exceeded', 'acceptance failure', 'manual abort'],
    budget: { maxRuns: phase === 'real-calibration' ? 12 : 2, maxAttempts: phase === 'real-calibration' ? 12 : 2,
      maxWallMs: 20000, maxCostUsd: cost === null ? null : 12, ...(cost === null && { costMissing: 'No billing was authorized for this ledger' }) },
    observedWallMs: 15000, externalCalls: phase === 'offline-replay' ? 0 : 12,
    pairs: Array.from({ length: phase === 'real-calibration' ? 6 : 1 }, (_, index) => {
      const scenario = { scenarioId: 'small-change-' + index, inputDigest: fixed, permissionDigest: fixed,
        promptDigest: fixed, toolsDigest: fixed, cacheState, conditions }
      const attempt = (arm, elapsedMs, costUsd = cost) => ({
        outcome: 'success', evidence: (phase === 'offline-replay' ? 'replay/' : 'runs/') + 'p' + index + '-' + arm + '.json', evidenceSha256: digest('evidence'),
        elapsedMs, humanInterventions: 0, retries: 0, costUsd,
        ...(costUsd === null && { missing: 'No billing receipt' }),
        usage: { inputTokens: 1000 + index * 5, cacheReadTokens: 100 + index, outputTokens: 200 },
        acceptance: { passed: true },
      })
      return { pairId: 'pair-' + index, scenario,
        baseline: { runId: 'base-run-' + index, attempts: [attempt('base', 1000 + index * 10)] },
        candidate: { runId: 'candidate-run-' + index, attempts: [attempt('candidate', 800 + index * 10)] } }
    }),
  }
}

test('six-pair calibration is conservative when billing is not authorized', () => {
  const report = evaluateExperiment(ledger())
  assert.equal(report.status, 'partial')
  assert.equal(report.claims.elapsed, true)
  assert.equal(report.claims.nonCachedInput, true)
  assert.equal(report.claims.cost, false)
  assert.equal(report.claims.full, false)
  assert.equal(report.summary.missingCostPairs, 6)
  assert.equal(report.primaryRuns, 12)
  assert.equal(report.attempts, 12)
})

test('a complete cost ledger becomes eligible while keeping paired reductions', () => {
  const report = evaluateExperiment(ledger({ cost: 1 }))
  assert.equal(report.status, 'eligible')
  assert.equal(report.claims.full, true)
  assert.ok(report.summary.medianElapsedReduction > 0)
  assert.equal(report.summary.observedCostUsd, 12)
})

test('offline replay has no external calls and uses replay evidence only', () => {
  const report = evaluateExperiment(ledger({ phase: 'offline-replay' }))
  assert.equal(report.phase, 'offline-replay')
  assert.equal(report.externalCalls, 0)
  assert.equal(report.status, 'component-only')
  assert.equal(report.performanceClaimAllowed, false)
  assert.equal(report.claims.full, false)
  assert.equal(report.componentMetrics.elapsed, true)
  assert.equal(report.componentMetrics.nonCachedInput, true)
  assert.equal(report.componentMetrics.cost, false)
  assert.equal(report.primaryRuns, 2)
})

test('rejects a changed frozen condition, duplicate evidence or an unknown cache stratum', () => {
  const changed = ledger()
  changed.pairs[1].scenario.conditions = { ...changed.conditions, model: 'other' }
  assert.throws(() => evaluateExperiment(changed), /changed frozen conditions/)
  const duplicate = ledger()
  duplicate.pairs[1].baseline.attempts[0].evidence = duplicate.pairs[0].baseline.attempts[0].evidence
  assert.throws(() => evaluateExperiment(duplicate), /Evidence is reused/)
  const unknown = ledger({ cacheState: 'unknown' })
  const report = evaluateExperiment(unknown)
  assert.equal(report.comparablePairs, 0)
  assert.equal(report.summary.failedPairs, 0)
  assert.equal(report.summary.missingCostPairs, 6)
  assert.equal(report.claims.elapsed, false)
})

test('keeps cold and hot cache measurements separate instead of pooling them', () => {
  const value = ledger()
  value.pairs[1].scenario.cacheState = 'cold'
  const report = evaluateExperiment(value)
  assert.equal(report.summary.mixedCacheStates, true)
  assert.equal(report.summary.medianElapsedReduction, null)
  assert.equal(report.summary.byCacheState.hot.pairs, 5)
  assert.equal(report.summary.byCacheState.cold.pairs, 1)
})

test('rejects a ledger without explicit stop conditions', () => {
  const value = ledger()
  delete value.stopConditions
  assert.throws(() => evaluateExperiment(value), /stopConditions are required/)
})

test('rejects unrecorded external calls and wall time below measured attempts', () => {
  const calls = ledger()
  calls.externalCalls = 13
  assert.throws(() => evaluateExperiment(calls), /externalCalls must equal recorded model attempts/)
  const wall = ledger()
  wall.observedWallMs = 100
  assert.throws(() => evaluateExperiment(wall), /observedWallMs is below recorded attempt time/)
})

test('rejects retries beyond the declared attempt budget and wall-time overrun', () => {
  const attempts = ledger()
  attempts.budget.maxAttempts = 12
  attempts.pairs[0].baseline.attempts = [
    { ...attempts.pairs[0].baseline.attempts[0], outcome: 'failed', evidence: 'runs/p0-base-failed.json', evidenceSha256: 'c'.repeat(64), acceptance: { passed: false, reason: 'controlled failure' } },
    attempts.pairs[0].baseline.attempts[0],
  ]
  assert.throws(() => evaluateExperiment(attempts), /attempt budget exceeded/)
  const wall = ledger()
  wall.observedWallMs = 20001
  assert.throws(() => evaluateExperiment(wall), /wall-time budget exceeded/)
})

test('CLI emits JSON without contacting an external model or service', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'delegation-experiment-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'ledger.json')
  const value = ledger()
  for (const pair of value.pairs) for (const arm of [pair.baseline, pair.candidate]) for (const attempt of arm.attempts) {
    mkdirSync(join(directory, attempt.evidence.split('/').slice(0, -1).join('/')), { recursive: true })
    writeFileSync(join(directory, attempt.evidence), 'evidence')
  }
  writeFileSync(file, JSON.stringify(value))
  const { execFileSync, spawnSync } = await import('node:child_process')
  const output = execFileSync(process.execPath, ['scripts/delegation-experiment.mjs', file], { encoding: 'utf8' })
  assert.equal(JSON.parse(output).primaryRuns, 12)
  writeFileSync(join(directory, 'runs/p0-base.json'), 'tampered')
  const failed = spawnSync(process.execPath, ['scripts/delegation-experiment.mjs', file], { encoding: 'utf8' })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /Evidence hash mismatch/)
})

test('mixed v1 missing data never hides an already exhausted budget, including a partially billed retry', () => {
  const input = ledger({ cost: null })
  input.budget.maxCostUsd = 12
  const arm = input.pairs[0].candidate
  const first = { ...arm.attempts[0], costUsd: 30, outcome: 'failed', evidence: 'runs/failed.json',
    acceptance: { passed: false, reason: 'job failed' } }
  arm.attempts.unshift(first)
  input.budget.maxAttempts = ++input.externalCalls
  assert.throws(() => evaluateExperiment(input), /cost budget exceeded/)
  first.costUsd = 12
  const report = evaluateExperiment(input)
  assert.equal(report.summary.knownCostUsd, 12)
  assert.equal(report.summary.observedCostUsd, null)
  assert.equal(report.claims.cost, false)
  first.retries = 2
  assert.throws(() => evaluateExperiment(input), /retries/)
})

function originalJob(arm, action) {
  const { evidence, evidenceSha256, ...operation } = action
  return JSON.stringify({ workRef: arm.workRef, runId: arm.runId, operation })
}

function detailedLedger() {
  const input = ledger({ cost: 0.1 })
  input.schemaVersion = 2
  input.conditions.provider = 'fixture'
  input.comparison = 'same-conditions'
  input.billing = []
  input.budget.maxModelRequests = 13
  for (const pair of input.pairs) {
    const check = { id: 'visible-entry', executor: 'independent-test', operationDigest: digest('open home and click visible entry'), version: 'application-build' }
    pair.scenario.checks = [check]
    for (const side of ['baseline', 'candidate']) {
      const arm = pair[side], attempt = arm.attempts[0], runId = arm.runId, attemptId = runId + '-first'
      arm.observed = Object.fromEntries(['permissionDigest', 'inputDigest', 'toolsDigest', 'promptDigest'].map(name => [name, pair.scenario[name]]))
      arm.workRef = 'work-' + runId
      const request = { requestId: attemptId + '-model', attemptId, model: input.conditions.model, provider: 'fixture',
        outcome: 'success', usage: { ...attempt.usage }, costUsd: 0.1 }
      input.billing.push({ requestId: request.requestId, billingId: 'invoice-' + request.requestId, costUsd: request.costUsd })
      const operation = (kind, at, extra = {}) => ({ kind, at, id: attemptId + '-' + kind, attemptId, checkId: check.id, ...extra })
      const action = operation('business', side === 'candidate' ? 405 : 705, { operationDigest: check.operationDigest,
        executor: check.executor, version: check.version, outcome: 'success', jobId: 'job-' + attemptId, evidence: 'runs/job-' + attemptId + '.json' })
      action.evidenceSha256 = digest(originalJob(arm, action))
      const operations = [operation('prepare', 1, { endAt: 100 }), operation('handoff', 105), operation('worker-received', 112),
        operation('fetch', 115), operation('help', 120), operation('transfer', 122, { bytes: 200, endAt: 135 }),
        operation('wait', 121, { endAt: 172 }), operation('wait', 132, { id: attemptId + '-parallel', endAt: 174 }), action]
      const binding = { workRef: arm.workRef, version: input[side].commit, revision: 1 }
      const evidence = { ...binding, confirmed: true, at: 750, checks: [{ checkId: check.id, operationId: action.id,
        jobId: action.jobId, evidenceSha256: action.evidenceSha256 }] }
      const delivery = { ...binding, startedAt: 0, outcome: 'completed', conversationId: runId, facts: {
        approval: { ...binding, confirmed: true, at: 2 }, evidence, delivery: { ...binding, confirmed: true, at: 755 },
        conversation: { ...binding, confirmed: true, at: attempt.elapsedMs, conversationId: runId } } }
      Object.assign(attempt, { runId, attemptId, requests: [request], operations, startedAt: 0, endedAt: attempt.elapsedMs, delivery })
    }
  }
  return input
}

test('v2 reconciles twelve primary runs with thirteen provider receipts, retaining model retries separately', () => {
  const input = detailedLedger()
  const attempt = input.pairs[0].baseline.attempts[0], original = attempt.requests[0]
  const first = { ...original, requestId: 'failed-call', outcome: 'failed', usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 }, costUsd: 0.2 }
  original.retryOf = first.requestId
  attempt.requests.unshift(first)
  attempt.costUsd = 0.3
  attempt.retries++
  input.billing.push({ requestId: first.requestId, billingId: 'invoice-failed', costUsd: first.costUsd })
  input.externalCalls++
  input.budget.maxCostUsd = 1.4
  const report = evaluateExperiment(input)
  assert.equal(report.primaryRuns, 12)
  assert.equal(report.attempts, 12)
  assert.equal(report.modelRequests, 13)
  assert.equal(report.runRetries, 0)
  assert.equal(report.modelRetries, 1)
  assert.equal(report.summary.observedCostUsd, 1.4)
  assert.equal(report.performanceClaimAllowed, false)
  input.billing.at(-1).costUsd = 0.1
  assert.throws(() => evaluateExperiment(input), /billing amount/)
  input.billing.at(-1).costUsd = 0.2
  attempt.retries = 0
  assert.throws(() => evaluateExperiment(input), /retry count/)
  attempt.retries = 1
  original.retryOf = 'unknown'
  assert.throws(() => evaluateExperiment(input), /retry must follow/)
})

test('v2 preserves a missing receipt, rejects duplicate or orphan invoices and checks known lower bounds', t => {
  const input = detailedLedger(), attempt = input.pairs[0].baseline.attempts[0]
  input.billing.push({ ...input.billing[0] })
  assert.throws(() => evaluateExperiment(input), /billed request/)
  input.billing.pop()
  input.billing.push({ requestId: 'orphan', billingId: 'extra', costUsd: 1 })
  assert.throws(() => evaluateExperiment(input), /unmatched/)
  input.billing.pop()
  input.billing.shift()
  attempt.missing = attempt.requests[0].missing = 'pending'
  attempt.costUsd = attempt.requests[0].costUsd = null
  const source = calibrationFiles(t, input)
  const report = evaluateExperiment(input, source)
  assert.equal(report.status, 'partial')
  assert.equal(report.claims.elapsed, true)
  assert.equal(report.summary.missingCostPairs, 1)
  assert.equal(report.summary.failedPairs, 0)
  assert.ok(report.caveats.some(item => item.includes('no billing receipt')))
  assert.deepEqual(report.pendingCharges, [attempt.requests[0].requestId])
  assert.equal(report.claims.cost, false)
  assert.equal(report.summary.knownCostUsd, 1.1)
  assert.equal(report.summary.medianCostReduction, null)
  assert.equal(report.summary.byCacheState.hot.medianCostReduction, null)
  assert.equal(report.summary.observedCostUsd, null)
  const next = input.pairs[0].candidate.attempts[0]
  next.costUsd = next.requests[0].costUsd = input.billing[0].costUsd = 30
  assert.throws(() => evaluateExperiment(input), /cost budget exceeded/)
})

test('v2 measures original checks through the first actual business operation, irrespective of early starts or task splits', t => {
  const input = detailedLedger(), attempt = input.pairs[0].candidate.attempts[0]
  const source = calibrationFiles(t, input)
  const report = evaluateExperiment(input, source), row = report.pairs[0].candidate
  assert.equal(row.checks[0].workerWaitMs, 7)
  assert.equal(row.checks[0].handoffWaitMs, 300)
  assert.equal(row.preparationJobs, 1)
  assert.equal(row.preparationMs, 99)
  assert.equal(row.waitMs, 53)
  assert.equal(row.transferredBytes, 200)
  assert.equal(report.summary.medianHandoffWaitReduction, 0.5)
  for (let index = 0; index < 8; index++) attempt.operations.push({ ...attempt.operations[3], id: 'fetch-' + index })
  assert.equal(evaluateExperiment(input).pairs[0].candidate.checks[0].handoffWaitMs, 300)
  attempt.operations.at(-1).checkId = 'synthetic-check'
  assert.throws(() => evaluateExperiment(input), /original check/)
})

test('v2 rejects stale, failed or cancelled evidence and mismatched approvals even with a passed flag', () => {
  for (const mutate of [
    item => { item.delivery.outcome = 'cancelled' },
    item => { item.operations.at(-1).version = 'old' },
    item => { item.operations.at(-1).outcome = 'failed' },
    item => { item.delivery.facts.evidence.checks[0].jobId = 'different-job' },
    item => { item.delivery.facts.approval.revision++ },
  ]) {
    const input = detailedLedger()
    mutate(input.pairs[0].candidate.attempts[0])
    assert.throws(() => evaluateExperiment(input), /endpoint|business/)
  }
})

test('v2 separates full changes from single-path calibration and refuses a disguised downgrade', () => {
  const input = detailedLedger(), replacement = digest('new tool catalog')
  for (const pair of input.pairs) pair.candidate.observed.toolsDigest = replacement
  assert.throws(() => evaluateExperiment(input), /changed frozen/)
  input.comparison = 'full-change'
  assert.throws(() => evaluateExperiment(input), /approved plan/)
  input.changePlan = { approvalId: 'approval-1', differences: 'new catalog', baseline: { promptDigest: fixed, toolsDigest: fixed },
    candidate: { promptDigest: fixed, toolsDigest: replacement } }
  const report = evaluateExperiment(input)
  assert.equal(report.status, 'full-change-only')
  assert.equal(report.claims.full, false)
  input.schemaVersion = 1
  assert.throws(() => evaluateExperiment(input), /version 1/)
})

test('v2 checks original attempt data even if the modified file carries a new matching hash', t => {
  const directory = mkdtempSync(join(tmpdir(), 'delegation-attempt-record-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(directory, 'runs'))
  const input = detailedLedger()
  for (const pair of input.pairs) for (const arm of [pair.baseline, pair.candidate]) for (const attempt of arm.attempts) {
    const action = attempt.operations.at(-1)
    writeFileSync(join(directory, action.evidence), originalJob(arm, action))
    const data = JSON.stringify({ ...attempt, billing: input.billing.filter(line => line.requestId === attempt.requests[0].requestId) })
    attempt.evidenceSha256 = digest(data)
    writeFileSync(join(directory, attempt.evidence), data)
  }
  assert.equal(verifyEvidenceFiles(input, directory).length, 24)
  const attempt = input.pairs[0].candidate.attempts[0]
  attempt.humanInterventions++
  assert.throws(() => verifyEvidenceFiles(input, directory), /humanInterventions/)
  attempt.humanInterventions--
  const action = attempt.operations.at(-1)
  const original = originalJob(input.pairs[0].candidate, action)
  writeFileSync(join(directory, action.evidence), original.replace('success', 'failed'))
  assert.throws(() => verifyEvidenceFiles(input, directory), /hash mismatch/)
  writeFileSync(join(directory, action.evidence), original)
  const wrong = JSON.stringify({ ...attempt, outcome: 'failed' })
  attempt.evidenceSha256 = digest(wrong)
  writeFileSync(join(directory, attempt.evidence), wrong)
  assert.throws(() => verifyEvidenceFiles(input, directory), /evidence record differs/)
})

test('v2 checks authorisation before business, prerequisite waits and actual handover order', () => {
  for (const [mutate, error] of [
    [a => { a.delivery.facts.approval.at = 720 }, /predates approval/],
    [a => { a.delivery.facts.delivery.at = 730 }, /precedes its evidence/],
    [a => { a.operations.at(-1).at = 112 }, /predates completion/],
  ]) {
    const input = detailedLedger()
    mutate(input.pairs[0].candidate.attempts[0])
    assert.throws(() => evaluateExperiment(input), error)
  }
  const input = detailedLedger(), attempt = input.pairs[0].candidate.attempts[0]
  const action = attempt.operations.at(-1)
  attempt.operations.push({ ...attempt.operations.at(-2), id: 'follow-up', at: 630, endAt: 675, afterOperationId: action.id })
  assert.equal(evaluateExperiment(input).pairs[0].candidate.waitMs, 98)
})

test('v2 rejects cross-arm jobs and reused original evidence even when the delivery facts agree', () => {
  for (const field of ['jobId', 'evidenceSha256', 'both']) {
    const input = detailedLedger(), pair = input.pairs[0]
    const original = pair.baseline.attempts[0].operations.at(-1)
    const item = pair.candidate.attempts[0]
    for (const key of field === 'both' ? ['jobId', 'evidenceSha256'] : [field]) {
      item.operations.at(-1)[key] = original[key]
      item.delivery.facts.evidence.checks[0][key] = original[key]
    }
    assert.throws(() => evaluateExperiment(input), /business job reused|business evidence digest/)
  }
})

test('v2 cannot use an earlier success while another result for the same check is conflicting or newer', () => {
  for (const [at, outcome] of [[500, 'failed'], [500, 'success'], [400, 'timeout']]) {
    const input = detailedLedger(), item = input.pairs[0].candidate.attempts[0]
    item.operations.push({ ...item.operations.at(-1), at, outcome, id: 'more', evidence: 'runs/more.json', evidenceSha256: digest('more') })
    assert.throws(() => evaluateExperiment(input), /business proof conflicts/)
  }
})

test('v2 rejects changed provider and successful runs without a successful provider response', () => {
  const input = detailedLedger(), call = input.pairs[0].candidate.attempts[0].requests[0]
  call.provider = 'other'
  assert.throws(() => evaluateExperiment(input), /frozen provider/)
  call.provider = input.conditions.provider
  for (const outcome of ['timeout', 'failed', 'interrupted', 'cancelled']) {
    call.outcome = outcome
    assert.throws(() => evaluateExperiment(input), /lacks successful provider/)
  }
})

test('v2 separates a failed whole attempt from a provider retry and counts every charged request', t => {
  const input = detailedLedger(), arm = input.pairs[0].candidate
  const attempt = arm.attempts[0]
  const first = { ...attempt, attemptId: 'earlier', outcome: 'timeout', elapsedMs: 100, endedAt: 100,
    operations: [], acceptance: { passed: false, reason: 'provider timeout' }, evidence: 'runs/failed.json',
    requests: [{ ...attempt.requests[0], attemptId: 'earlier', requestId: 'request-earlier', outcome: 'timeout' }] }
  delete first.delivery
  arm.attempts.unshift(first)
  attempt.startedAt += 105
  attempt.endedAt += 105
  for (const event of attempt.operations) {
    event.at += 105
    if (event.endAt) event.endAt += 105
  }
  for (const fact of Object.values(attempt.delivery.facts)) fact.at += 105
  input.billing.push({ requestId: 'request-earlier', billingId: 'bill-earlier', costUsd: first.costUsd })
  input.budget.maxAttempts++
  input.externalCalls++
  const report = evaluateExperiment(input)
  assert.equal(report.runRetries, 1)
  assert.equal(report.modelRetries, 0)
  assert.equal(report.modelRequests, 13)
  assert.equal(report.pairs[0].candidate.elapsedMs, 905)
  assert.equal(report.pairs[0].candidate.modelTimeouts, 1)
  assert.equal(report.pairs[0].candidate.failures, 1)
  assert.equal(report.summary.observedCostUsd, 1.3)
  const changed = structuredClone(input)
  const source = calibrationFiles(t, input)
  const checked = evaluateExperiment(input, source)
  assert.equal(checked.evidence.length, 25)
  assert.equal(checked.comparablePairs, 6)
  assert.equal(checked.summary.failedPairs, 0)
  assert.equal(checked.summary.observedCostUsd, 1.3)
  const badRetry = calibrationFiles(t, changed, { mutateRecord(record) {
    if (record.attemptId === 'earlier') delete record.observed.toolsDigest
  } })
  assert.throws(() => evaluateExperiment(changed, badRetry), /original observation.*observed/)
})

test('v2 preserves higher intervention counts and costs without treating a complete ledger as an improvement', t => {
  const input = detailedLedger(), attempt = input.pairs[0].candidate.attempts[0]
  attempt.humanInterventions = 50
  attempt.costUsd = attempt.requests[0].costUsd = input.billing[1].costUsd = 0.4
  const source = calibrationFiles(t, input)
  const report = evaluateExperiment(input, source)
  assert.equal(report.status, 'eligible')
  assert.equal(report.claims.full, false)
  assert.equal(report.performanceClaimAllowed, false)
  assert.deepEqual(report.regressions, [
    { pairId: 'pair-0', metric: 'costUsd', before: 0.1, after: 0.4 },
    { pairId: 'pair-0', metric: 'humanInterventions', before: 0, after: 50 },
  ])
})

test('v2 rejects a shortened clock when dependent operations already began before approval, handoff or Worker receipt', () => {
  const changed = mutate => {
    const input = detailedLedger()
    for (const pair of input.pairs) mutate(pair.candidate.attempts[0])
    return input
  }
  assert.throws(() => evaluateExperiment(changed(a => { a.delivery.facts.approval.at = 404 })), /predates approval/)
  for (const [start, received] of [[404, 405], [405, 405]]) {
    assert.throws(() => evaluateExperiment(changed(a => {
      a.operations[1].at = start
      a.operations[2].at = received
    })), /predates its original handoff/)
  }
  for (const kind of ['wait', 'transfer', 'verify', 'worker-received', 'lookup', 'fetch', 'help']) {
    const input = changed(a => a.operations.push({ id: 'early-' + a.attemptId, attemptId: a.attemptId,
      checkId: 'visible-entry', kind, at: 104, endAt: 108, bytes: 5 }))
    assert.throws(() => evaluateExperiment(input), /predates its original handoff/)
  }
  for (const kind of ['lookup', 'fetch', 'help']) {
    const input = changed(a => a.operations.push({ id: 'early-' + a.attemptId, attemptId: a.attemptId,
      checkId: 'visible-entry', kind, at: 111 }))
    assert.throws(() => evaluateExperiment(input), /predates its Worker receipt/)
  }
  const baseline = detailedLedger()
  baseline.pairs[0].baseline.attempts[0].operations.find(item => item.kind === 'transfer').at = 106
  const row = evaluateExperiment(baseline).pairs[0].baseline
  assert.equal(row.checks[0].handoffWaitMs, 600)
  assert.equal(row.preparationMs, 99)
  assert.equal(row.transferMs, 29)
})

test('v2 retains the earliest handoff across retries without borrowing another attempt’s Worker receipt', () => {
  const input = detailedLedger(), arm = input.pairs[0].candidate, attempt = arm.attempts[0]
  const earlier = { ...attempt, attemptId: 'interrupted', outcome: 'interrupted', elapsedMs: 40, endedAt: 40,
    operations: attempt.operations.slice(1, 3).map(event => ({ ...event, id: 'old-' + event.id, attemptId: 'interrupted', at: event.at - 100 })),
    acceptance: { passed: false, reason: 'interrupted' }, evidence: 'runs/interrupted.json',
    requests: [{ ...attempt.requests[0], attemptId: 'interrupted', requestId: 'request-interrupted', outcome: 'interrupted' }] }
  delete earlier.delivery
  arm.attempts.unshift(earlier)
  attempt.startedAt = 40
  attempt.elapsedMs -= 40
  attempt.operations[0].at = 41
  input.billing.push({ requestId: 'request-interrupted', billingId: 'invoice-interrupted', costUsd: earlier.costUsd })
  input.budget.maxAttempts++
  input.externalCalls++
  const row = evaluateExperiment(input).pairs[0].candidate
  assert.equal(row.checks[0].registeredAt, 5)
  assert.equal(row.checks[0].handoffWaitMs, 400)
  attempt.operations.splice(2, 1)
  assert.throws(() => evaluateExperiment(input), /predates its Worker receipt/)
})

function evidenceDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'delegation-calibration-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(directory, 'runs'))
  return directory
}

function fullChange() {
  const input = detailedLedger(), toolsDigest = digest('new tool catalog')
  input.comparison = 'full-change'
  input.changePlan = { approvalId: 'approval-1', differences: 'new catalog', baseline: { promptDigest: fixed, toolsDigest: fixed },
    candidate: { promptDigest: fixed, toolsDigest } }
  for (const pair of input.pairs) pair.candidate.observed.toolsDigest = toolsDigest
  return input
}

test('v2 review #9: identical original files cannot become same-conditions by changing only the summary', t => {
  const input = fullChange(), directory = evidenceDirectory(t)
  for (const pair of input.pairs) for (const arm of [pair.baseline, pair.candidate]) {
    const attempt = arm.attempts[0], action = attempt.operations.at(-1)
    writeFileSync(join(directory, action.evidence), originalJob(arm, action))
    const data = JSON.stringify({ ...attempt, observed: arm.observed, comparison: input.comparison,
      billing: input.billing.filter(line => line.requestId === attempt.requests[0].requestId) })
    attempt.evidenceSha256 = digest(data)
    writeFileSync(join(directory, attempt.evidence), data)
  }
  const files = verifyEvidenceFiles(input, directory)
  assert.equal(files.length, 24)
  assert.equal(digest(JSON.stringify(files)), 'b571db0c67d6c81344c595b48f8b32f2b90926c079d7eabe1ba27458866c4116')
  assert.equal(evaluateExperiment(input, { directory }).status, 'full-change-only')
  const rewritten = structuredClone(input)
  delete rewritten.changePlan
  rewritten.comparison = 'same-conditions'
  assert.throws(() => evaluateExperiment(rewritten), /changed frozen toolsDigest/)
  for (const pair of rewritten.pairs) pair.candidate.observed.toolsDigest = fixed
  const report = evaluateExperiment(rewritten)
  assert.equal(report.status, 'inconclusive')
  assert.equal(report.claims.full, false)
  assert.equal(report.comparablePairs, 0)
  assert.equal(report.summary.observedCostUsd, 1.2)
  assert.equal(report.summary.failedPairs, 0)
  assert.equal(report.summary.missingCostPairs, 0)
  assert.ok(!report.caveats.some(item => item.includes('no billing receipt')))
  assert.throws(() => verifyEvidenceFiles(rewritten, directory), /original observation.*comparison/)
  assert.throws(() => evaluateExperiment(rewritten, { directory }), /original observation.*comparison/)
  assert.deepEqual(verifyEvidenceFiles(input, directory), files)
  const old = ledger({ cost: 0.1 })
  for (const [idx, pair] of old.pairs.entries()) for (const side of ['baseline', 'candidate']) {
    const attempt = input.pairs[idx][side].attempts[0]
    pair[side].attempts[0].evidenceSha256 = attempt.evidenceSha256
  }
  assert.throws(() => evaluateExperiment(old, { directory }), /version 1 cannot reuse v2 evidence/)
  // Old v2 job receipts predate the extra comparison/observed fields. A rewritten
  // summary could otherwise invent lower costs using just those job files.
  for (const prefix of ['', '\ufeff']) {
    for (const [idx, pair] of old.pairs.entries()) for (const side of ['baseline', 'candidate']) {
      const attempt = input.pairs[idx][side].attempts[0], job = attempt.operations.at(-1)
      const target = pair[side].attempts[0]
      const body = prefix + originalJob(input.pairs[idx][side], job)
      writeFileSync(join(directory, job.evidence), body)
      job.evidenceSha256 = digest(body)
      attempt.delivery.facts.evidence.checks[0].evidenceSha256 = job.evidenceSha256
      target.evidence = job.evidence
      target.evidenceSha256 = job.evidenceSha256
      if (side === 'candidate') target.costUsd = 0.05
      const file = join(directory, attempt.evidence)
      const data = prefix + JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')),
        operations: attempt.operations, delivery: attempt.delivery })
      writeFileSync(file, data)
      attempt.evidenceSha256 = digest(data)
    }
    assert.equal(evaluateExperiment(input, { directory }).status, 'full-change-only')
    assert.throws(() => evaluateExperiment(old, { directory }), /version 1 cannot reuse v2 evidence/)
    for (const [idx, pair] of old.pairs.entries()) for (const side of ['baseline', 'candidate']) {
      const { evidence, evidenceSha256 } = input.pairs[idx][side].attempts[0]
      Object.assign(pair[side].attempts[0], { evidence, evidenceSha256 })
    }
    assert.throws(() => evaluateExperiment(old, { directory }), /version 1 cannot reuse v2 evidence/)
  }
})

// Controlled external approver and run recorder. The product only reads the files.
// Convert the existing relative-clock fixture to one wall clock shared by the plan and receipts.
function calibrationFiles(t, input, { mutatePlan, mutateRecord } = {}) {
  const directory = evidenceDirectory(t)
  const planFile = join(directory, 'plan.json')
  const start = Date.UTC(2026, 11, 1)
  Object.assign(input.conditions, { modelParametersDigest: digest('settings'), dependenciesDigest: digest('dependencies'),
    dataDigest: digest('data snapshot'), machineDigest: digest('machine and concurrency') })
  const { schemaVersion, experimentId, phase, comparison, baseline, candidate, conditions, budget, stopConditions, changePlan } = input
  const plan = structuredClone({ schemaVersion, experimentId, phase, comparison, baseline, candidate, conditions, budget, stopConditions,
    changePlan, approvalId: 'approval-1', frozenAt: start - 1, pairs: input.pairs.map(pair => ({
      pairId: pair.pairId, scenario: pair.scenario, baseline: { runId: pair.baseline.runId }, candidate: { runId: pair.candidate.runId },
    })) })
  mutatePlan?.(plan)
  const bytes = JSON.stringify(plan)
  writeFileSync(planFile, bytes, { flag: 'wx' })
  const approvedPlanSha256 = digest(bytes)
  for (const pair of input.pairs) for (const side of ['baseline', 'candidate']) {
    const arm = pair[side]
    const binding = { comparison, observed: arm.observed, experimentId, pairId: pair.pairId, scenarioId: pair.scenario.scenarioId,
      side, workRef: arm.workRef, version: input[side], conditions, cacheState: pair.scenario.cacheState, planSha256: approvedPlanSha256 }
    const record = (target, value) => {
      const original = structuredClone({ ...value, ...binding })
      mutateRecord?.(original)
      const data = JSON.stringify(original)
      writeFileSync(join(directory, target.evidence), data)
      target.evidenceSha256 = digest(data)
    }
    for (const attempt of arm.attempts) {
      attempt.startedAt += start
      attempt.endedAt += start
      if (attempt.delivery) {
        attempt.delivery.startedAt += start
        for (const fact of Object.values(attempt.delivery.facts)) fact.at += start
      }
      for (const event of attempt.operations) {
        event.at += start
        if (event.endAt !== undefined) event.endAt += start
        if (event.kind !== 'business') continue
        record(event, JSON.parse(originalJob(arm, event)))
        const proof = attempt.delivery?.facts.evidence.checks.find(item => item.operationId === event.id)
        if (proof) proof.evidenceSha256 = event.evidenceSha256
      }
      const ids = new Set(attempt.requests.map(item => item.requestId))
      record(attempt, { ...attempt, billing: input.billing.filter(line => ids.has(line.requestId)) })
    }
  }
  return { directory, planFile, approvedPlanSha256 }
}

test('v2 checks a pinned pre-run plan and every original job before including pairs, through API and CLI', async t => {
  const { spawnSync } = await import('node:child_process')
  const input = detailedLedger(), source = calibrationFiles(t, input)
  const report = evaluateExperiment(input, source)
  assert.equal(report.conditionsVerified, true)
  assert.equal(report.frozenPlan.sha256, source.approvedPlanSha256)
  assert.equal(report.evidence.length, 24)
  assert.equal(report.status, 'eligible')
  assert.equal(report.claims.full, true)
  assert.equal(report.performanceClaimAllowed, false)
  assert.equal(report.comparablePairs, 6)
  input.approvedPlanSha256 = source.approvedPlanSha256
  input.conditionsVerified = true
  input.frozenPlan = report.frozenPlan
  input.evidence = report.evidence
  const file = join(source.directory, 'ledger.json')
  writeFileSync(file, JSON.stringify(input))
  const cli = (...args) => spawnSync(process.execPath, ['scripts/delegation-experiment.mjs', file, ...args], { encoding: 'utf8' })
  const verified = cli(source.planFile, source.approvedPlanSha256)
  assert.equal(verified.status, 0, verified.stderr)
  assert.deepEqual(JSON.parse(verified.stdout), report)
  for (const result of [evaluateExperiment(input), evaluateExperiment(input, { directory: source.directory }), JSON.parse(cli().stdout)]) {
    assert.equal(result.conditionsVerified, false)
    assert.equal(result.status, 'inconclusive')
    assert.equal(result.claims.full, false)
    assert.equal(result.claims.cost, false)
    assert.equal(result.summary.medianHandoffWaitReduction, null)
    assert.equal(result.summary.observedCostUsd, 1.2)
    assert.equal(result.comparablePairs, 0)
    assert.equal(result.summary.failedPairs, 0)
    assert.equal(result.summary.missingCostPairs, 0)
    assert.ok(!result.caveats.some(item => item.includes('no billing receipt')))
  }
  assert.throws(() => evaluateExperiment(input, { directory: source.directory, planFile: source.planFile }), /independently approved/)
  const failed = cli(source.planFile, fixed)
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /frozen plan hash mismatch/)
  writeFileSync(source.planFile, '{}')
  assert.throws(() => evaluateExperiment(input, source), /frozen plan hash mismatch/)
})

test('v2 retains separately approved tool and prompt changes without accepting a rewritten plan or summary', t => {
  const input = fullChange()
  const newPrompt = digest('different effective prompt')
  input.changePlan.candidate.promptDigest = newPrompt
  for (const pair of input.pairs) pair.candidate.observed.promptDigest = newPrompt
  const source = calibrationFiles(t, input)
  const report = evaluateExperiment(input, source)
  assert.equal(report.status, 'full-change-only')
  assert.equal(report.conditionsVerified, true)
  assert.equal(report.comparablePairs, 6)
  assert.equal(report.claims.full, false)
  assert.equal(report.claims.cost, false)
  assert.equal(report.performanceClaimAllowed, false)
  const changed = structuredClone(input)
  changed.comparison = 'same-conditions'
  assert.throws(() => evaluateExperiment(changed), /cannot carry a change plan/)
  delete changed.changePlan
  for (const pair of changed.pairs) pair.candidate.observed = { ...pair.baseline.observed }
  assert.throws(() => evaluateExperiment(changed, source), /frozen plan: comparison/)
  for (const mutate of [
    x => { x.budget.maxModelRequests++ },
    x => { x.stopConditions.pop() },
    x => { x.changePlan.differences = 'other change' },
    x => { x.candidate.packageDigest = fixed },
    x => { x.conditions.dataDigest = fixed },
    x => { x.pairs.at(-1).scenario.cacheState = 'cold' },
    x => { x.pairs.at(-1).scenario.inputDigest = x.pairs.at(-1).candidate.observed.inputDigest = x.pairs.at(-1).baseline.observed.inputDigest = digest('other') },
  ]) {
    const copy = structuredClone(input)
    mutate(copy)
    assert.throws(() => evaluateExperiment(copy, source), /frozen plan/)
  }
})

test('v2 rejects a late or incomplete freeze even if the supplied digest matches', t => {
  for (const [mutatePlan, error] of [
    [plan => { plan.frozenAt++ }, /before every attempt/],
    [plan => { plan.frozenAt += 5000 }, /before every attempt/],
    [plan => { delete plan.approvalId }, /missing approval/],
    [plan => { plan.approvalId = 'other' }, /full-change approval/],
    [plan => { plan.pairs.at(-1).scenario.checks = [] }, /frozen plan/],
    [plan => { plan.pairs.at(-1).candidate.runId = 'other' }, /frozen plan/],
  ]) {
    const input = fullChange()
    assert.throws(() => evaluateExperiment(input, calibrationFiles(t, input, { mutatePlan })), error)
  }
  for (const key of ['machineDigest', 'dataDigest', 'dependenciesDigest', 'modelParametersDigest', 'environment']) {
    const input = detailedLedger()
    const source = calibrationFiles(t, input, { mutatePlan(plan) { delete plan.conditions[key] } })
    delete input.conditions[key]
    assert.throws(() => evaluateExperiment(input, source), /missing frozen condition/)
  }
})

test('v2 rejects missing or conflicting observations on the last attempt and job even with fresh file and delivery hashes', t => {
  for (const job of [true, false]) for (const mutate of [
    row => { delete row.comparison },
    row => { row.comparison = 'full-change' },
    row => { delete row.observed },
    row => { row.planSha256 = fixed },
    row => { delete row.planSha256 },
    row => { row.conditions.model = 'other' },
    row => { row.conditions.provider = 'other' },
    row => { row.cacheState = 'cold' },
    row => { row.version.packageDigest = fixed },
    row => { row.pairId = 'pair-0' },
    row => { row.side = 'baseline' },
    ...['toolsDigest', 'promptDigest', 'inputDigest', 'permissionDigest'].flatMap(key => [
      row => { delete row.observed[key] },
      row => { row.observed[key] = digest('changed') },
    ]),
  ]) {
    const input = detailedLedger(), source = calibrationFiles(t, input, { mutateRecord(row) {
      if (row.pairId === 'pair-5' && row.side === 'candidate' && !!row.operation === job) mutate(row)
    } })
    assert.throws(() => evaluateExperiment(input, source), /original observation differs or is missing/)
  }
})

test('genuine v1 binary, plain and BOM JSON receipts remain valid and zero-dollar bills remain present', t => {
  const input = ledger({ cost: 0.1 }), directory = evidenceDirectory(t)
  const samples = [Buffer.from([0xff, 0x00, 0xab]), 'plain receipt', '\ufeff{"runId":"old","operation":{"kind":"business"}}']
  for (const [index, pair] of input.pairs.entries()) for (const side of ['baseline', 'candidate']) {
    const attempt = pair[side].attempts[0]
    const body = samples[index % samples.length]
    writeFileSync(join(directory, attempt.evidence), body)
    attempt.evidenceSha256 = digest(body)
  }
  assert.equal(evaluateExperiment(input, { directory }).status, 'eligible')
  input.pairs[0].baseline.attempts[0].costUsd = 0
  const report = evaluateExperiment(input, { directory })
  assert.equal(report.summary.missingCostPairs, 0)
  assert.equal(report.claims.cost, false)
  assert.equal(report.summary.medianCostReduction, null)
  assert.ok(!report.caveats.some(item => item.includes('no billing receipt')))
})

test('v2 requires workRef on every approved run and receipt, including failures before business operations', t => {
  const failedRun = () => {
    const input = detailedLedger()
    const arm = input.pairs.at(-1).candidate, attempt = arm.attempts[0]
    Object.assign(attempt, { outcome: 'failed', acceptance: { passed: false, reason: 'no job' }, operations: [] })
    delete attempt.delivery
    return { input, arm }
  }
  for (const workRef of [undefined, null, '  ', 123]) {
    const { input, arm } = failedRun()
    if (workRef === undefined) delete arm.workRef
    else arm.workRef = workRef
    const source = calibrationFiles(t, input)
    assert.throws(() => evaluateExperiment(input, source), /needs a workRef/)
  }
  const { input: missing } = failedRun()
  const incomplete = calibrationFiles(t, missing, { mutateRecord(row) {
    if (row.outcome === 'failed') delete row.workRef
  } })
  assert.throws(() => evaluateExperiment(missing, incomplete), /original observation.*workRef/)
  const { input } = failedRun()
  const source = calibrationFiles(t, input)
  const report = evaluateExperiment(input, source)
  assert.equal(report.status, 'partial')
  assert.equal(report.comparablePairs, 5)
  assert.equal(report.summary.failedPairs, 1)
  assert.equal(report.summary.observedCostUsd, 1.2)
  assert.equal(report.summary.missingCostPairs, 0)
  assert.ok(!report.caveats.some(item => item.includes('no billing receipt')))
})
