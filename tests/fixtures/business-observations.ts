/** Controlled SOP and job records for the business verification adapter tests. */
import { fingerprint, type BusinessPlan } from '../../src/jarvis-gateway/contracts.ts'
import type { BusinessProducer, BusinessQuery } from '../../src/process-runtime/business-verification.ts'

export const browserStep = {
  id: 'visible entry', instanceId: 'test', sopRevision: 'ui-v1', channel: 'browser' as const,
  role: 'ordinary user', entry: 'home', action: 'open', expected: 'visible',
}

export function browserPlan(requirementsRevision: string, instanceId: string): BusinessPlan {
  return { requirementsRevision, checks: [{ ...browserStep, instanceId }] }
}

export function browserJob(query: BusinessQuery, producer: BusinessProducer, steps: BusinessPlan['checks'], version = 'v1') {
  const { matterId, requirementsRevision } = query.requirements
  const jobId = 'job-' + matterId + '-' + producer.assignmentId
  return { id: jobId, producer, workRef: query.workRef, matterId, requirementsRevision, version, finished: true,
    environment: 'isolated-' + producer.instanceId,
    operations: steps.map(({ instanceId: _, ...step }) => ({
      ...step, producer, version, jobId, observed: step.expected, outcome: 'passed',
      evidence: 'trace/' + jobId + '/' + step.id, requestRef: 'request/' + jobId + '/' + step.id,
      responseRef: 'response/' + jobId + '/' + step.id, frontendVersion: version, backendVersion: version,
    })) }
}

export function browserObservations(query: BusinessQuery, producer: BusinessProducer, steps: BusinessPlan['checks'], version = 'v1') {
  return { queryDigest: fingerprint(query), version, jobs: [browserJob(query, producer, steps, version)] }
}
