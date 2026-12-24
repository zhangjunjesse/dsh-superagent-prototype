import { describe, expect, it } from 'vitest'
import {
  evaluateTaskMaterialAdmission,
  formatTaskMaterialBlock,
  TaskMaterialFactSchema,
  TaskMaterialRequirementSchema,
  taskMaterialBundleForTarget,
} from '../src/process-runtime/task-materials.ts'

const base = '1111111111111111111111111111111111111111'
const head = '2222222222222222222222222222222222222222'
const requirement = TaskMaterialRequirementSchema.parse({
  id: 'github-source', kind: 'repository', resource: 'github/owner/repo', operation: 'read',
  repository: 'owner/repo', baseSha: base, headSha: head, description: 'The exact source revisions for independent verification',
})
const ci = TaskMaterialRequirementSchema.parse({
  id: 'github-ci', kind: 'ci', resource: 'github/owner/repo/actions', operation: 'verify',
  repository: 'owner/repo', headSha: head, ciRun: 'run-42', ciAttempt: 1, maxAgeMs: 60_000,
  description: 'The CI run attached to the candidate revision',
})
const verified = (item: typeof requirement, patch: Record<string, unknown> = {}) => TaskMaterialFactSchema.parse({
  requirementId: item.id, state: 'verified', resource: item.resource, repository: item.repository,
  baseSha: item.baseSha, headSha: item.headSha, ciRun: item.ciRun, ciAttempt: item.ciAttempt,
  source: item.kind === 'ci' ? 'ci' : 'immutable-package', principal: 'github-app:jarvis', observedAt: new Date(1_700_000_000_000).toISOString(), ...patch,
})

describe('task material admission', () => {
  it('rejects a repository requirement without an exact head revision', () => {
    expect(() => TaskMaterialRequirementSchema.parse({
      id: 'unbound-source', kind: 'repository', resource: 'github/owner/repo', operation: 'read',
      repository: 'owner/repo', description: 'A repository URL without a candidate revision',
    })).toThrow(/exact head revision/)
  })

  it('admits only when every required exact material is verified', () => {
    const result = evaluateTaskMaterialAdmission([requirement, ci], [verified(requirement), verified(ci)], 1_700_000_001_000)
    expect(result.status).toBe('ready')
    expect(result.requirements.every(item => item.state === 'verified')).toBe(true)
  })

  it('blocks a configured repository when the required CI evidence is missing', () => {
    const result = evaluateTaskMaterialAdmission([requirement, ci], [verified(requirement)], 1_700_000_001_000)
    expect(result.status).toBe('blocked')
    expect(result.requirements.find(item => item.id === 'github-ci')).toMatchObject({ state: 'missing' })
    expect(formatTaskMaterialBlock(result)).toMatch(/github-ci/)
  })

  it.each([
    ['wrong revision', { headSha: base }],
    ['expired', { expiresAt: new Date(1_700_000_000_500).toISOString() }],
    ['forbidden', { state: 'forbidden', detail: 'The GitHub account is not authenticated' }],
  ])('blocks verified-looking but unusable material (%s)', (_label, patch) => {
    const result = evaluateTaskMaterialAdmission([ci], [verified(ci, patch)], 1_700_000_001_000)
    expect(result.status).toBe('blocked')
    expect(result.requirements[0]!.state).not.toBe('verified')
  })

  it('does not block an optional material item, while preserving its state for the UI', () => {
    const optional = TaskMaterialRequirementSchema.parse({ ...ci, id: 'optional-ci', required: false })
    const result = evaluateTaskMaterialAdmission([requirement, optional], [verified(requirement)], 1_700_000_001_000)
    expect(result.status).toBe('ready')
    expect(result.requirements.find(item => item.id === 'optional-ci')).toMatchObject({ state: 'missing' })
  })

  it('rejects duplicate facts instead of selecting an arbitrary source', () => {
    expect(() => evaluateTaskMaterialAdmission([requirement], [verified(requirement), verified(requirement)])).toThrow(/Duplicate material fact/)
    expect(() => evaluateTaskMaterialAdmission([requirement, requirement])).toThrow(/Duplicate material requirement/)
    expect(() => taskMaterialBundleForTarget({ requirements: [requirement, requirement], facts: [] }, 'test', 1)).toThrow(/Duplicate material requirement/)
    expect(() => taskMaterialBundleForTarget({ requirements: [requirement], facts: [verified(requirement), verified(requirement)] }, 'test', 1)).toThrow(/Duplicate material fact/)
  })

  it('rejects a verified fact without source and principal attestation', () => {
    expect(() => TaskMaterialFactSchema.parse({ requirementId: ci.id, state: 'verified', resource: ci.resource,
      repository: ci.repository, headSha: ci.headSha, ciRun: ci.ciRun,
      observedAt: new Date(1_700_000_000_000).toISOString() })).toThrow(/attested source adapter|authenticated principal/)
  })

  it('rejects an unbound fact instead of ignoring a producer mix-up', () => {
    expect(() => evaluateTaskMaterialAdmission([requirement], [verified(ci)])).toThrow(/no declared requirement/)
  })

  it('does not copy an unscoped fact to parallel children', () => {
    const bundle = { requirements: [ci], facts: [verified(ci)] }
    expect(() => taskMaterialBundleForTarget(bundle, 'test', 2)).toThrow(/Parallel material facts must name their target instance/)
  })

  it('selects only the requested child facts for a parallel binding', () => {
    const bundle = { requirements: [ci], facts: [
      verified(ci, { targetInstanceId: 'test' }),
      verified(ci, { targetInstanceId: 'quality', principal: 'github-app:quality' }),
    ] }
    const selected = taskMaterialBundleForTarget(bundle, 'test', 2)
    expect(selected.facts).toHaveLength(1)
    expect(selected.facts[0]!.targetInstanceId).toBe('test')
    expect(evaluateTaskMaterialAdmission(selected.requirements, selected.facts, 1_700_000_001_000, 'test').status).toBe('ready')
    expect(() => evaluateTaskMaterialAdmission(selected.requirements, selected.facts, 1_700_000_001_000, 'quality')).toThrow(/bound to target test/)
  })

  it('keeps an old observation stale instead of refreshing it at admission time', () => {
    const observed = new Date(1_700_000_000_000).toISOString()
    const result = evaluateTaskMaterialAdmission([ci], [verified(ci, { observedAt: observed })], 1_700_000_061_001)
    expect(result.status).toBe('blocked')
    expect(result.requirements[0]).toMatchObject({ id: 'github-ci', state: 'stale' })
  })
})
