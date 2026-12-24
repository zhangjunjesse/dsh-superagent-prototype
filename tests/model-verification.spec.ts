import { expect, it, vi } from 'vitest'
import { assessBusiness, type BusinessQuery } from '../src/process-runtime/business-verification.ts'
import { browserObservations } from './fixtures/business-observations.ts'
import { MatterRequirementsSchema, type MatterRequirements } from '../src/jarvis-gateway/contracts.ts'
import { hasOperationGrant } from '../src/process-runtime/material-checks.ts'
import { approvedModelStep, modelVerificationTool, type VerifyModel } from '../src/process-runtime/model-verification.ts'
import { effectiveWorkerTools } from '../src/process-runtime/worker-capabilities.ts'

const owner = { ticketId: 'dev-ticket', instanceId: 'development', assignmentId: 'dev-assignment', decisionId: 'dev-decision' }
const revision = '1'.repeat(64)
const step = { id: 'award', sopRevision: 'rev-4', instanceId: owner.instanceId, channel: 'browser' as const,
  role: 'development', entry: '/assistant', action: 'award', expected: 'confirm' }
const plan = { requirementsRevision: revision, version: 'a'.repeat(40), checks: [step], modelChecks: [step.id] }
const original = MatterRequirementsSchema.parse({ scope: 'assistant', matterId: 'm-1', targetMilestone: '提交待审 PR',
  requirementsRevision: revision, acceptanceCriteria: 'award', requiredChecks: [step.id], plan })
const args = { acceptance_id: step.id }
const receipt = { status: 'verified', code: 'ok', message: 'Verified', jobId: 'job-1', evidenceRef: 'evidence-1' }
function fixture(items: MatterRequirements[] = [original]) {
  const run = vi.fn<VerifyModel>(async () => receipt)
  const tool = modelVerificationTool(owner, items, run)
  const controller = new AbortController()
  const invoke = (input: unknown = args, assignmentId: string | undefined = owner.assignmentId) =>
    tool.execute(input, controller.signal, undefined, assignmentId)
  return { tool, run, controller, invoke }
}

it('requires an explicit independent grant and a current Worker. Neither native tools nor subagents inherit this grant', async () => {
  const { tool, invoke, run } = fixture()
  expect(tool.name).toBe('run_model_verification')
  expect(hasOperationGrant('run_model_verification', ['read', 'write', 'bash', 'web_fetch'])).toBe(false)
  expect(hasOperationGrant('run_model_verification', [tool.name])).toBe(true)
  expect(effectiveWorkerTools([tool.name]).names).not.toContain('subagent')
  expect(effectiveWorkerTools(['read', tool.name]).tools.find(row => row.name === 'subagent')?.requires).toEqual(['read'])
  expect(tool.requiresAssignment).toBe(true)
  expect(tool.workerInstructions).toContain(JSON.stringify([step.id]))
  for (const key of ['project', 'account', 'model', 'key', 'url', 'test', 'binding', 'ticketId', 'revision', 'step']) {
    const forged = { ...args, [key]: 'forged' }
    expect(tool.schema.safeParse(forged).success).toBe(false)
    await expect(invoke(forged)).rejects.toThrow()
  }
  await expect(invoke(args, 'old')).rejects.toThrow(/assignment/)
  expect(run).not.toHaveBeenCalled()
  await expect(invoke()).resolves.toEqual(receipt)
  const [selection, signal] = run.mock.calls[0]!
  expect(signal.aborted).toBe(false)
  expect(selection).toEqual({ ...owner, acceptanceId: step.id, binding: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(approvedModelStep([original], selection)).toEqual({ matterId: 'm-1', requirementsRevision: revision, version: plan.version, step })
  for (const stale of [{ ...original, matterId: 'm-2' }, { ...original, scope: 'different' },
    { ...original, plan: { ...plan, version: 'b'.repeat(40) } },
    { ...original, plan: { ...plan, checks: [{ ...step, action: 'different' }] } }])
    expect(approvedModelStep([stale], selection)).toBeUndefined()
})

it('exposes no payable check for a missing, stale, wrong department, production or ambiguous plan', async () => {
  const rows: MatterRequirements[][] = [
    [], [{ ...original, plan: undefined }], [{ ...original, plan: { ...plan, modelChecks: undefined } }], [{ ...original, requiredChecks: ['unknown'] }],
    [{ ...original, plan: { ...plan, version: undefined } }], [{ ...original, requiredChecks: [step.id, step.id] }],
    [{ ...original, plan: { ...plan, requirementsRevision: 'b'.repeat(64) } }],
    [{ ...original, plan: { ...plan, checks: [{ ...step, instanceId: 'test' }] } }],
    [{ ...original, plan: { ...plan, checks: [{ ...step, channel: 'service' }] } }],
    [{ ...original, plan: { ...plan, productionCheckId: step.id } }],
    [{ ...original, plan: { ...plan, checks: [step, step] } }],
    [original, { ...original, matterId: 'm-2' }],
  ]
  for (const row of rows) {
    const { invoke, run, tool } = fixture(row)
    expect(tool.workerInstructions).not.toContain(step.id)
    await expect(invoke()).resolves.toMatchObject({ status: 'blocked', code: 'plan_missing' })
    expect(run).not.toHaveBeenCalled()
  }
})

it('requires a receipt with evidence, never exposes private diagnostics or automatically replays an uncertain send', async () => {
  const { invoke, run, controller } = fixture()
  const unknown = { status: 'unverified', code: 'receipt_unknown', message: expect.not.stringContaining('private') }
  run.mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce({ ...receipt, evidenceRef: undefined })
    .mockResolvedValueOnce({ ...receipt, diagnostics: 'private' })
  for (let index = 0; index < 3; index++) await expect(invoke()).resolves.toEqual(unknown)
  expect(run).toHaveBeenCalledTimes(3)
  run.mockImplementationOnce(async () => { controller.abort(); return receipt })
  await expect(invoke()).rejects.toMatchObject({ name: 'AbortError' })
  await expect(invoke()).rejects.toMatchObject({ name: 'AbortError' })
  expect(run).toHaveBeenCalledTimes(4)
})

it('the original business review refuses an ordinary browser pass for a metered step', () => {
  const { instanceId, ticketId, assignmentId } = owner
  const producer = { instanceId, ticketId, assignmentId }
  const query: BusinessQuery = {
    workRef: 'JW-1', ticketId: 'root', assignmentId: 'root-assignment', decisionId: 'decision',
    reviewId: 'review', evidenceRef: 'review-proof', requirements: original, producers: [producer],
  }
  const observations = browserObservations(query, producer, [step], plan.version)
  expect(assessBusiness(query, observations).outcome).toBe('incomplete')
  const job = observations.jobs[0]!
  const op = job.operations[0]!
  job.id = op.jobId = 'test-' + 'a'.repeat(64)
  job.environment = 'isolated-browser'
  const metered = { ...observations, jobs: [{ ...job, production: false }] }
  expect(assessBusiness(query, metered).outcome).toBe('incomplete')
  op.evidence = 'model-' + 'b'.repeat(64)
  expect(assessBusiness(query, metered).outcome).toBe('passed')
  op.observed = 'unexpected'
  expect(assessBusiness(query, metered).outcome).toBe('failed')
})
