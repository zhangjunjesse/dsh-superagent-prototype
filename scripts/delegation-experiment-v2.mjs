/** Offline reconciliation only. Version 2 separates whole-run retries, provider calls and invoiced provider retries. */
import assert from 'node:assert/strict'
import { deliveryEndpoint } from './delegation-evidence.mjs'

const text = value => typeof value === 'string' && value.trim()
const count = value => Number.isSafeInteger(value) && value >= 0
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const money = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const outcomes = new Set(['success', 'failed', 'interrupted', 'cancelled', 'timeout'])
const fields = ['inputTokens', 'cacheReadTokens', 'outputTokens']
const kinds = new Set(['handoff', 'worker-received', 'lookup', 'fetch', 'help', 'prepare', 'transfer', 'wait', 'verify', 'business'])

// Use the same UTF-8 and BOM handling when reading receipts and detecting a downgrade.
export function decodeExperimentJson(bytes) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

// Compare decimal amounts exactly, even for sub-cent invoices. A rounded JS total cannot authorize an overrun.
function units(value) {
  assert.ok(money(value), 'invalid USD measurement')
  const [mantissa, exponent = '0'] = String(value).split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  return BigInt(whole + fraction) * 10n ** BigInt(324 + Number(exponent) - fraction.length)
}
const total = values => values.reduce((sum, value) => sum + units(value), 0n)
export function knownCost(values, max) {
  const measured = total(values.filter(value => value != null))
  if (max !== null) assert.ok(measured <= units(max), 'cost budget exceeded by known charges')
  return Number(measured + 'e-324')
}

function unique(id, set, label) {
  assert.ok(text(id) && !set.has(id), label + ' missing or repeated')
  set.add(id)
}
function unionMs(intervals) {
  let end = 0, elapsed = 0
  for (const item of intervals.sort((a, b) => a.at - b.at)) {
    elapsed += Math.max(0, item.endAt - Math.max(item.at, end))
    end = Math.max(end, item.endAt)
  }
  return elapsed
}
const first = rows => rows.reduce((at, row) => at === null || row.at < at ? row.at : at, null)

// An attempt owns its receipts. The original clock still spans all attempts for each frozen check.
// A producer may prepare earlier and an older workflow may transfer before the Worker starts.
function verifyHandoffOrder(events, checks) {
  for (const check of checks) {
    const rows = events.filter(event => event.checkId === check.id)
    const handoff = first(rows.filter(event => event.kind === 'handoff'))
    const received = first(rows.filter(event => event.kind === 'worker-received'))
    for (const event of rows) {
      if (event.kind === 'prepare') continue
      assert.ok(handoff !== null && handoff <= event.at, 'operation predates its original handoff in this attempt')
      if (['lookup', 'fetch', 'help', 'business'].includes(event.kind))
        assert.ok(received !== null && received <= event.at, 'operation predates its Worker receipt in this attempt')
    }
  }
}

// The plan is an independently approved input. Never derive its digest, freeze time or
// comparison from an experiment report, even if all of that report's hashes agree.
export function verifyFrozenPlan(input, plan) {
  assert.ok(text(plan?.approvalId) && count(plan.frozenAt) && plan.frozenAt > 0, 'missing approval or freeze time')
  for (const key of ['schemaVersion', 'experimentId', 'phase', 'comparison', 'changePlan', 'baseline', 'candidate',
    'conditions', 'budget', 'stopConditions'])
    assert.deepEqual(input[key], plan[key], 'ledger differs from the frozen plan: ' + key)
  if (plan.comparison === 'full-change') {
    assert.equal(plan.approvalId, plan.changePlan.approvalId, 'full-change approval differs from the frozen plan')
  }
  for (const key of ['modelParametersDigest', 'dependenciesDigest', 'dataDigest', 'machineDigest'])
    assert.ok(digest(plan.conditions[key]), 'missing frozen condition: ' + key)
  assert.ok(text(plan.conditions.environment), 'missing frozen condition: environment')
  // Run identities and the entire original check set are fixed before collecting outcomes.
  assert.deepEqual(input.pairs.map(({ pairId, scenario, baseline, candidate }) => ({
    pairId, scenario, baseline: { runId: baseline.runId }, candidate: { runId: candidate.runId },
  })), plan.pairs, 'pairs, run identities or scenarios differ from the frozen plan')
  for (const pair of input.pairs) for (const side of ['baseline', 'candidate']) {
    const arm = pair[side]
    assert.ok(text(arm.workRef), 'every run, including failed runs, needs a workRef')
    assert.deepEqual(arm.observed, expectedObservation(input, pair, side), 'observed conditions differ from the frozen plan')
    for (const attempt of arm.attempts)
      assert.ok(plan.frozenAt < attempt.startedAt, 'plan must be frozen before every attempt starts')
  }
}

function expectedObservation(input, pair, side) {
  const { permissionDigest, inputDigest } = pair.scenario
  const source = input.comparison === 'full-change' ? input.changePlan[side] : pair.scenario
  return { permissionDigest, inputDigest, promptDigest: source?.promptDigest, toolsDigest: source?.toolsDigest }
}

/** Old receipts can be checked for integrity but cannot establish comparability.
 *  With a pinned plan every attempt, including failed ones, and every original job
 *  must independently identify the same conditions, approval and run.
 */
export function verifyObservation(input, pair, side, record, planSha256) {
  const expected = {
    comparison: input.comparison, observed: expectedObservation(input, pair, side),
    experimentId: input.experimentId, pairId: pair.pairId, scenarioId: pair.scenario.scenarioId,
    side, workRef: pair[side].workRef, version: input[side], conditions: input.conditions,
    cacheState: pair.scenario.cacheState,
  }
  if (planSha256) expected.planSha256 = planSha256
  for (const [key, value] of Object.entries(expected)) {
    if (planSha256 || Object.hasOwn(record, key))
      assert.deepEqual(record[key], value, 'original observation differs or is missing: ' + key)
  }
}

export function requestLedger(input) {
  assert.ok(['same-conditions', 'full-change'].includes(input.comparison), 'specify the frozen comparison')
  assert.ok(text(input.conditions.model) && text(input.conditions.provider), 'missing frozen model or provider')
  assert.ok(count(input.budget.maxModelRequests), 'missing provider request budget')
  assert.ok(Array.isArray(input.billing), 'billing must list request receipts')
  const invoices = new Map(), receiptIds = new Set(), requestIds = new Set(), attemptIds = new Set(), operationIds = new Set()
  const pending = [], known = []
  const jobs = new Map(), proofIds = new Set()
  const bindJob = (event, attempt) => {
    // One real job may perform several checks. An unrelated run cannot borrow that producer.
    const owner = [attempt.attemptId, event.executor, event.version]
    if (jobs.has(event.jobId)) assert.deepEqual(jobs.get(event.jobId), owner, 'business job reused outside its original attempt')
    else jobs.set(event.jobId, owner)
    unique(event.evidenceSha256, proofIds, 'business evidence digest')
  }
  let retries = 0
  for (const line of input.billing) {
    assert.ok(text(line.requestId) && !invoices.has(line.requestId), 'duplicate or missing billed request')
    unique(line.billingId, receiptIds, 'billingId')
    assert.ok(money(line.costUsd), 'invalid invoiced amount')
    invoices.set(line.requestId, line)
  }
  if (input.comparison === 'full-change') {
    assert.ok(text(input.changePlan?.approvalId) && text(input.changePlan?.differences), 'full-change requires a separately approved plan')
  } else assert.ok(!('changePlan' in input), 'same-conditions cannot carry a change plan')
  function requests(attempt) {
    assert.ok(Array.isArray(attempt.requests), 'requests are required for every attempt')
    const seen = new Map(), retried = new Set(), charges = []
    for (const request of attempt.requests) {
      unique(request.requestId, requestIds, 'requestId')
      assert.equal(request.attemptId, attempt.attemptId, 'model request belongs to another attempt')
      assert.ok(request.provider === input.conditions.provider && request.model === input.conditions.model, 'changed frozen provider or model')
      assert.ok(outcomes.has(request.outcome), 'unknown provider outcome')
      if (request.retryOf !== undefined) {
        const previous = seen.get(request.retryOf)
        assert.ok(previous && previous.outcome !== 'success' && !retried.has(request.retryOf), 'model retry must follow its failed request once')
        retried.add(request.retryOf)
      }
      seen.set(request.requestId, request)
      const line = invoices.get(request.requestId)
      if (line) {
        assert.ok(money(request.costUsd) && units(request.costUsd) === units(line.costUsd), 'model request and billing amount disagree')
        invoices.delete(request.requestId)
        charges.push(line.costUsd)
      } else {
        assert.ok(text(request.missing) && (request.costUsd === null || money(request.costUsd)), 'unbilled request needs an explanation')
        pending.push(request.requestId)
      }
      known.push(request.costUsd)
      for (const field of fields)
        assert.ok(count(request.usage?.[field]) || request.usage?.[field] === null && text(request.missing), 'unknown model usage needs an explanation')
      const { inputTokens, cacheReadTokens } = request.usage
      if (inputTokens !== null && cacheReadTokens !== null) assert.ok(cacheReadTokens <= inputTokens, 'invalid model cache usage')
    }
    if (input.phase === 'real-calibration' && attempt.outcome === 'success') {
      assert.ok(attempt.requests.some(request => request.outcome === 'success'), 'successful primary attempt lacks successful provider response')
    }
    for (const field of fields) {
      const values = attempt.requests.map(request => request.usage[field])
      const amount = values.includes(null) ? null : values.reduce((sum, value) => sum + value, 0)
      assert.equal(amount, attempt.usage[field], 'model request usage does not reconcile: ' + field)
    }
    assert.equal(attempt.retries, retried.size, 'provider retry count conflicts with request links')
    retries += retried.size
    if (charges.length === attempt.requests.length) {
      assert.ok(money(attempt.costUsd) && units(attempt.costUsd) === total(charges), 'invoices do not reconcile with attempt cost')
    } else {
      assert.equal(attempt.costUsd, null, 'attempt cost cannot be complete while any bill is pending')
    }
  }
  function arm(pair, side, summary) {
    const current = pair[side], scenario = pair.scenario
    for (const [field, expected] of Object.entries(expectedObservation(input, pair, side))) {
      assert.ok(digest(expected) && current.observed?.[field] === expected, 'changed frozen ' + field)
    }
    const checks = scenario.checks
    assert.ok(Array.isArray(checks) && checks.length, 'freeze the original checks before comparing arms')
    const byId = new Map()
    for (const check of checks) {
      assert.ok(text(check.id) && !byId.has(check.id) && digest(check.operationDigest) && text(check.executor)
        && text(check.version), 'invalid or duplicate frozen check')
      byId.set(check.id, check)
    }
    const operations = [], starts = current.attempts[0].startedAt
    let end = starts
    for (const attempt of current.attempts) {
      unique(attempt.attemptId, attemptIds, 'attemptId')
      assert.equal(attempt.runId, current.runId, 'attempt belongs to another primary run')
      assert.ok(count(attempt.startedAt) && attempt.startedAt >= end && count(attempt.endedAt) && attempt.endedAt >= attempt.startedAt
        && attempt.endedAt - attempt.startedAt === attempt.elapsedMs, 'inconsistent primary run clock')
      end = attempt.endedAt
      requests(attempt)
      assert.ok(Array.isArray(attempt.operations), 'provide the original operation records')
      for (const event of attempt.operations) {
        unique(event.id, operationIds, 'operationId')
        assert.ok(event.attemptId === attempt.attemptId && kinds.has(event.kind) && count(event.at)
          && event.at >= attempt.startedAt && event.at <= end, 'operation outside its original attempt')
        assert.ok(byId.has(event.checkId), 'operation must identify the original check')
        if (['prepare', 'wait', 'transfer'].includes(event.kind)) assert.ok(count(event.endAt)
          && event.endAt >= event.at && event.endAt <= end, 'invalid preparation, waiting or transfer duration')
        if (event.kind === 'transfer') assert.ok(count(event.bytes), 'transfer bytes missing')
        if (event.kind === 'business') {
          const check = byId.get(event.checkId)
          assert.ok(event.operationDigest === check.operationDigest && event.executor === check.executor && event.version === check.version
            && text(event.jobId) && text(event.evidence) && digest(event.evidenceSha256) && outcomes.has(event.outcome), 'wrong business operation, executor, version or missing evidence')
          bindJob(event, attempt)
        }
        operations.push(event)
      }
      verifyHandoffOrder(attempt.operations, checks)
      if (attempt.outcome !== 'success') {
        assert.ok(!attempt.acceptance.passed, 'a failed or cancelled run cannot pass')
        continue
      }
      const delivered = attempt.delivery
      assert.ok(delivered && delivered.startedAt === starts && delivered.version === input[side].commit
        && delivered.workRef === current.workRef && text(current.workRef)
        && deliveryEndpoint(delivered) === end, 'delivery endpoint missing, cancelled, stale or inconsistent')
      const { approval, evidence, delivery, conversation } = delivered.facts
      assert.ok(operations.every(event => event.kind === 'prepare' || event.at >= approval.at),
        'handoff or dependent action predates approval')
      assert.ok(evidence.at <= delivery.at && delivery.at <= conversation.at
        && (!delivered.matterId || evidence.at <= delivered.facts.acceptance.at), 'delivery endpoint precedes its evidence')
      const proofs = evidence.checks
      assert.ok(Array.isArray(proofs) && proofs.length === checks.length, 'missing original business checks')
      for (const check of checks) {
        const proof = proofs.find(item => item.checkId === check.id)
        const actions = attempt.operations.filter(item => item.kind === 'business' && item.checkId === check.id)
        const action = actions.find(item => item.id === proof?.operationId)
        assert.ok(action && actions.every(item => item.outcome === 'success' && item.at <= action.at),
          'business proof conflicts with a failed or later operation in the same attempt')
        assert.ok(action && action.checkId === check.id && action.outcome === 'success' && action.at <= delivered.facts.evidence.at
          && proof.jobId === action.jobId && proof.evidenceSha256 === action.evidenceSha256, 'business evidence is stale, failed or unverified')
      }
    }
    const readings = checks.map(check => {
      const rows = operations.filter(event => event.checkId === check.id)
      const handoff = first(rows.filter(event => event.kind === 'handoff'))
      const received = first(rows.filter(event => event.kind === 'worker-received'))
      const started = first(rows.filter(event => event.kind === 'business'))
      if (started !== null) {
        for (const item of rows.filter(row => ['wait', 'transfer', 'prepare'].includes(row.kind))) {
          if (item.endAt <= started) continue
          // Later work may wait again. It must identify the operation it follows rather than moving the first clock.
          assert.ok(rows.some(action => action.kind === 'business' && action.attemptId === item.attemptId
            && action.id === item.afterOperationId && action.at <= item.at),
            'business action predates completion of its preparation, transfer or wait')
        }
      }
      return { checkId: check.id, registeredAt: handoff, firstWorkerReceiptAt: received, firstBusinessOperationAt: started,
        workerWaitMs: received === null ? null : received - handoff, handoffWaitMs: started === null ? null : started - handoff }
    })
    const of = kind => operations.filter(event => event.kind === kind)
    const calls = current.attempts.flatMap(item => item.requests)
    if (input.phase === 'real-calibration') assert.ok(calls.length > 0, 'real calibration run has no provider requests')
    if (current.runRetries !== undefined) assert.equal(current.runRetries, current.attempts.length - 1, 'primary retry count conflicts with attempts')
    return { ...summary, elapsedMs: end - starts, checks: readings, runRetries: current.attempts.length - 1,
      modelRequests: calls.length, modelRetries: calls.filter(item => item.retryOf !== undefined).length,
      modelTimeouts: calls.filter(item => item.outcome === 'timeout').length,
      modelFailures: calls.filter(item => item.outcome !== 'success').length,
      preparationJobs: of('prepare').length, preparationMs: unionMs(of('prepare')), waitMs: unionMs(of('wait')),
      transferredBytes: of('transfer').reduce((sum, item) => sum + item.bytes, 0), transferMs: unionMs(of('transfer')),
      helpRequests: of('help').length, timeouts: current.attempts.filter(item => item.outcome === 'timeout').length,
      failures: current.attempts.filter(item => item.outcome !== 'success').length }
  }
  function finish() {
    assert.equal(invoices.size, 0, 'unmatched provider billing receipt')
    if (input.phase === 'real-calibration') assert.equal(requestIds.size, input.externalCalls, 'externalCalls must equal actual provider requests')
    assert.ok(requestIds.size <= input.budget.maxModelRequests, 'model request budget exceeded')
    return { modelRequests: requestIds.size, modelRetries: retries, pendingCharges: pending,
      knownCostUsd: knownCost(known, input.budget.maxCostUsd) }
  }
  return { arm, finish }
}

/** The immutable per-attempt JSON must match the exact request, operation and receipt data being summarized. */
export function verifyAttemptRecord(input, attempt, bytes) {
  const record = decodeExperimentJson(bytes)
  for (const field of ['runId', 'attemptId', 'startedAt', 'endedAt', 'elapsedMs', 'humanInterventions', 'retries', 'outcome',
    'usage', 'costUsd', 'missing', 'acceptance', 'requests', 'operations', 'delivery'])
    assert.deepEqual(record[field], attempt[field], 'attempt evidence record differs: ' + field)
  const ids = new Set(attempt.requests.map(request => request.requestId))
  assert.deepEqual(record.billing, input.billing.filter(line => ids.has(line.requestId)), 'invoices differ from the original evidence')
  return record
}

/** A check points to the original job receipt, not another summary inside the mutable comparison. */
export function verifyBusinessRecord(arm, event, bytes) {
  const record = decodeExperimentJson(bytes)
  const { evidence, evidenceSha256, ...operation } = event
  assert.ok(record.workRef === arm.workRef && record.runId === arm.runId, 'business evidence belongs to another run')
  assert.deepEqual(record.operation, operation, 'business evidence does not match the underlying job')
  return record
}
