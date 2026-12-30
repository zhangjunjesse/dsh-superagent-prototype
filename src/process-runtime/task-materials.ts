/**
 * Host-verified prerequisites for a delegated task.
 *
 * A configured repository URL or a worker tool is only a possible transport.
 * Admission needs a requirement, an attested fact for that exact requirement,
 * and a freshness check bound to the assignment.  This module has no network
 * or model dependency so every adapter can use the same decision function.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { CodeCoordinatesSchema } from './artifact-contract.ts'

const id = z.string().min(1).max(200)
const gitVersions = 'workspace:git-versions'
const sha = z.string().regex(/^[a-f0-9]{40,64}$/)
const repository = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(300)

export const TaskMaterialKindSchema = z.enum(['repository', 'ci', 'artifact', 'environment', 'credential'])
export type TaskMaterialKind = z.infer<typeof TaskMaterialKindSchema>

/** Only operations with an actual Worker execution boundary may narrow a prerequisite to a tool. */
export const MaterialToolSchema = z.enum([
  'read', 'read_image', 'glob', 'grep', 'edit', 'write', 'web_search', 'web_fetch', 'bash', 'pwsh',
  'read_project_repository', 'orchestrator_read_delivered_github_file', 'orchestrator_inspect_github_draft',
  'orchestrator_verify_prior_github_draft', 'orchestrator_prepare_github_draft', 'orchestrator_commit_github_draft',
  'orchestrator_deliver_github_draft', 'research_propose_candidate', 'run_model_verification',
])
export type MaterialTool = z.infer<typeof MaterialToolSchema>
/** A requirement is issued by the owning runtime and travels with its binding. */
export const TaskMaterialRequirementSchema = z.object({
  id,
  kind: TaskMaterialKindSchema,
  targetInstanceId: id.optional(),
  tool: MaterialToolSchema.optional(),
  resource: z.string().min(1).max(1000),
  operation: z.enum(['read', 'verify', 'execute']),
  repository: repository.optional(),
  baseSha: sha.optional(),
  headSha: sha.optional(),
  ciRun: id.optional(),
  ciAttempt: z.number().int().positive().safe().optional(),
  expectedDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  maxAgeMs: z.number().int().positive().safe().optional(),
  required: z.boolean().default(true),
  description: z.string().trim().min(1).max(2000),
  codeCoordinates: CodeCoordinatesSchema.optional(),
}).strict().superRefine((value, context) => {
  // This record identifies the handoff. Repository access and the exact Git
  // objects must still be verified by the receiving workspace owner.
  if (value.codeCoordinates !== undefined && (!value.codeCoordinates.length || value.id !== gitVersions
    || value.kind !== 'artifact' || value.resource !== gitVersions || value.operation !== 'read' || value.required || value.tool))
    context.addIssue({ code: 'custom', path: ['codeCoordinates'], message: '请核对交接的仓库和提交编号。' })
  if (value.kind === 'repository' && !value.repository) context.addIssue({ code: 'custom', path: ['repository'], message: 'Repository material needs a repository identity' })
  // A repository prerequisite must name the exact candidate revision. A bare
  // repository URL is only a transport hint and would let the fallback host
  // adapter attest whichever single commit happens to be present.
  if (value.kind === 'repository' && !value.headSha)
    context.addIssue({ code: 'custom', path: ['headSha'], message: 'Repository material needs the exact head revision' })
  if (value.kind === 'ci' && (!value.repository || !value.headSha || !value.ciRun))
    context.addIssue({ code: 'custom', path: ['ciRun'], message: 'CI material needs repository, head SHA and run identity' })
  if (value.baseSha && value.headSha && value.baseSha === value.headSha)
    context.addIssue({ code: 'custom', path: ['headSha'], message: 'Base and head must be distinct' })
})
export type TaskMaterialRequirement = z.infer<typeof TaskMaterialRequirementSchema>

export const TaskMaterialStateSchema = z.enum(['verified', 'missing', 'forbidden', 'stale', 'unknown'])
export type TaskMaterialState = z.infer<typeof TaskMaterialStateSchema>

/** Facts are produced by a trusted source adapter, never accepted from model text. */
export const TaskMaterialFactSchema = z.object({
  requirementId: id,
  /** The child whose host adapter observed this fact. Omit only for a single-target binding. */
  targetInstanceId: id.optional(),
  state: TaskMaterialStateSchema,
  resource: z.string().min(1).max(1000),
  repository: repository.optional(),
  baseSha: sha.optional(),
  headSha: sha.optional(),
  ciRun: id.optional(),
  ciAttempt: z.number().int().positive().safe().optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  source: z.enum(['github', 'ci', 'immutable-package', 'local-mirror', 'host']).optional(),
  principal: id.optional(),
  observedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  detail: z.string().max(2000).optional(),
}).strict().superRefine((value, context) => {
  // A "verified" fact is an attestation, not merely a shape-matching
  // observation.  Bind it to the adapter and authenticated principal that
  // observed the exact resource.  Non-verified facts may explain why the
  // adapter could not attest them without inventing an identity.
  if (value.state === 'verified') {
    if (!value.source) context.addIssue({ code: 'custom', path: ['source'], message: 'Verified material needs an attested source adapter' })
    if (!value.principal) context.addIssue({ code: 'custom', path: ['principal'], message: 'Verified material needs an authenticated principal' })
  }
})
export type TaskMaterialFact = z.infer<typeof TaskMaterialFactSchema>

/**
 * The complete host-issued material binding for one delegation.  This is the
 * only shape accepted from a ProcessHost producer.  It deliberately contains
 * no model-facing free-form command or permission field.
 */
export const TaskMaterialBundleSchema = z.object({
  requirements: z.array(TaskMaterialRequirementSchema).max(64),
  facts: z.array(TaskMaterialFactSchema).max(64),
  codeCoordinates: CodeCoordinatesSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.codeCoordinates?.length && (value.requirements.length === 64 || value.requirements.some(item => item.id === gitVersions)))
    context.addIssue({ code: 'custom', path: ['codeCoordinates'], message: '无法添加仓库版本，请检查交接清单是否重复或过长。' })
  const requirementIds = new Set<string>()
  for (const [index, requirement] of value.requirements.entries()) {
    if (requirementIds.has(requirement.id))
      context.addIssue({ code: 'custom', path: ['requirements', index, 'id'], message: 'Duplicate material requirement' })
    requirementIds.add(requirement.id)
  }
  const factKeys = new Set<string>()
  for (const [index, fact] of value.facts.entries()) {
    // Parallel bundles may carry one attestation per target. The same
    // requirement cannot have two competing facts for one target.
    const key = `${fact.targetInstanceId ?? ''}:${fact.requirementId}`
    if (factKeys.has(key))
      context.addIssue({ code: 'custom', path: ['facts', index, 'requirementId'], message: 'Duplicate material fact for target' })
    factKeys.add(key)
  }
})
export type TaskMaterialBundle = z.infer<typeof TaskMaterialBundleSchema>

/** Context passed to the trusted host producer at the outbound admission boundary. */
export interface TaskMaterialTicket {
  /** Bounded identity only. Full inputs, assignments and reviews never cross the host IPC boundary. */
  readonly id: string
  readonly title: string
  readonly decisionId: string
  readonly scope: string
  readonly strength: 'explicit' | 'inferred'
  readonly originTriggerId: string
  readonly executionName?: string
}
export interface TaskMaterialAssignment {
  readonly id: string
  readonly state: 'pending' | 'running' | 'ended'
  readonly executionTarget?: string
  readonly executionTargets?: readonly string[]
}
export interface TaskMaterialBindingInput {
  readonly ticket: TaskMaterialTicket
  readonly assignment: TaskMaterialAssignment
  readonly targetInstanceIds: readonly string[]
  /** Read only the host's existing Git handoff. Pull tasks do not run a launch-time availability check. */
  readonly codeCoordinatesOnly?: true
  /** Derived from the authenticated inbound path, never from a routing argument. */
  readonly workspaceOrigin?: { readonly originInstanceId: string; readonly originTriggerId: string }
  readonly declaredRequirements?: readonly TaskMaterialRequirement[]
  /** Supplied by the authenticated executor at use time. No model arguments or credentials cross this boundary. */
  readonly invocation?: {
    readonly tool: MaterialTool
    readonly operations: readonly TaskMaterialRequirement['operation'][]
    readonly parent?: { instanceId: string; delegationId: string; ticketId: string; assignmentId: string; decisionId: string }
  }
}
export type TaskMaterialProvider = (input: TaskMaterialBindingInput) => TaskMaterialBundle | undefined | Promise<TaskMaterialBundle | undefined>

/**
 * Select the attested facts for one child. A parallel binding must carry an
 * explicit target on every fact. An unscoped fact cannot be copied to sibling
 * departments because their repository, credential and CI access may differ.
 */
export function taskRequirementsForTarget(requirements: readonly TaskMaterialRequirement[], targetInstanceId: string) {
  return requirements.filter(item => !item.codeCoordinates && (!item.targetInstanceId || item.targetInstanceId === targetInstanceId))
}

/** Keep the inherited material contract intact. Only the host can replace
 * the previous version manifest after an intervening producer finishes. */
export function refreshCodeCoordinates(bundle: TaskMaterialBundle, fresh: TaskMaterialBundle['codeCoordinates']): TaskMaterialBundle {
  if (!fresh?.length) return bundle
  const previous = TaskMaterialBundleSchema.parse(bundle)
  return TaskMaterialBundleSchema.parse({
    requirements: previous.requirements.filter(item => !item.codeCoordinates),
    facts: previous.facts,
    codeCoordinates: fresh,
  })
}

export function taskMaterialBundleForTarget(bundle: TaskMaterialBundle, targetInstanceId: string, targetCount: number): TaskMaterialBundle {
  const parsed = TaskMaterialBundleSchema.parse(bundle)
  const requirements = taskRequirementsForTarget(parsed.requirements, targetInstanceId)
  // The strict machine-delegation envelope already authenticates and persists
  // the material list, including on pull tickets. Carry the compact manifest
  // there exactly once. It conveys no file grant or adapter attestation.
  const codeCoordinates = parsed.codeCoordinates ?? parsed.requirements.find(item => item.codeCoordinates
    && (!item.targetInstanceId || item.targetInstanceId === targetInstanceId))?.codeCoordinates
  if (codeCoordinates?.length) requirements.push(TaskMaterialRequirementSchema.parse({
    id: gitVersions, resource: gitVersions, kind: 'artifact', operation: 'read', required: false,
    description: '请在工单目录中使用指定提交的仓库。', codeCoordinates,
  }))
  if (targetCount <= 1) return { requirements, facts: parsed.facts }
  const unscoped = parsed.facts.filter(fact => !fact.targetInstanceId)
  if (unscoped.length) throw new Error('Parallel material facts must name their target instance')
  const targetFacts = parsed.facts.filter(fact => fact.targetInstanceId === targetInstanceId)
  return { requirements, facts: targetFacts }
}

export const TaskMaterialAdmissionSchema = z.object({
  status: z.enum(['ready', 'blocked']),
  requirements: z.array(z.object({ id, state: TaskMaterialStateSchema, reason: z.string().min(1).max(2000) }).strict()),
  checkedAt: z.string().datetime({ offset: true }),
}).strict()
export type TaskMaterialAdmission = z.infer<typeof TaskMaterialAdmissionSchema>

export function taskMaterialRequirementDigest(requirement: TaskMaterialRequirement): string {
  return createHash('sha256').update(JSON.stringify(TaskMaterialRequirementSchema.parse(requirement))).digest('hex')
}

/** Stable identity of the host-issued contract, independent of its facts. */
export function taskMaterialRequirementsDigest(requirements: readonly TaskMaterialRequirement[]): string {
  return createHash('sha256').update(JSON.stringify(requirements.map(item => TaskMaterialRequirementSchema.parse(item)))).digest('hex')
}

function checkFact(requirement: TaskMaterialRequirement, fact: TaskMaterialFact | undefined, now: number): { state: TaskMaterialState; reason: string } {
  if (!fact) return { state: 'missing', reason: `Missing required material ${requirement.id}` }
  if (fact.requirementId !== requirement.id || fact.resource !== requirement.resource)
    return { state: 'unknown', reason: `Material ${requirement.id} is bound to a different resource` }
  if (fact.state !== 'verified') return { state: fact.state, reason: fact.detail || `Material ${requirement.id} is ${fact.state}` }
  const observed = Date.parse(fact.observedAt), expires = fact.expiresAt ? Date.parse(fact.expiresAt) : undefined
  if (!Number.isFinite(observed) || observed > now) return { state: 'unknown', reason: `Material ${requirement.id} has an invalid observation time` }
  if (expires !== undefined && (!Number.isFinite(expires) || expires <= now)) return { state: 'stale', reason: `Material ${requirement.id} has expired` }
  if (requirement.maxAgeMs !== undefined && now - observed > requirement.maxAgeMs)
    return { state: 'stale', reason: `Material ${requirement.id} is older than its allowed freshness window` }
  for (const key of ['repository', 'baseSha', 'headSha', 'ciRun', 'ciAttempt'] as const) {
    const expected = requirement[key], actual = fact[key]
    if (expected !== undefined && expected !== actual) return { state: 'unknown', reason: `Material ${requirement.id} does not match ${key}` }
  }
  if (requirement.expectedDigest !== undefined && fact.digest !== requirement.expectedDigest)
    return { state: 'unknown', reason: `Material ${requirement.id} digest does not match the authorized version` }
  return { state: 'verified', reason: `Material ${requirement.id} is verified` }
}

/**
 * Evaluate every requirement in one deterministic pass.  Optional material
 * can be absent, while a required item in any non-verified state blocks the
 * dependent assignment with an actionable reason.
 */
export function evaluateTaskMaterialAdmission(requirements: readonly TaskMaterialRequirement[], facts: readonly TaskMaterialFact[] = [], now = Date.now(), targetInstanceId?: string): TaskMaterialAdmission {
  const parsed = requirements.map(item => TaskMaterialRequirementSchema.parse(item))
  const requirementIds = new Set(parsed.map(item => item.id))
  if (requirementIds.size !== parsed.length) throw new Error('Duplicate material requirement')
  const byId = new Map<string, TaskMaterialFact>()
  for (const raw of facts) {
    const fact = TaskMaterialFactSchema.parse(raw)
    if (targetInstanceId && fact.targetInstanceId && fact.targetInstanceId !== targetInstanceId)
      throw new Error(`Material fact ${fact.requirementId} is bound to target ${fact.targetInstanceId}, not ${targetInstanceId}`)
    if (byId.has(fact.requirementId)) throw new Error(`Duplicate material fact ${fact.requirementId}`)
    if (!requirementIds.has(fact.requirementId)) throw new Error(`Material fact ${fact.requirementId} has no declared requirement`)
    byId.set(fact.requirementId, fact)
  }
  const checks = parsed.map(requirement => {
    const result = checkFact(requirement, byId.get(requirement.id), now)
    return { id: requirement.id, state: result.state, reason: result.reason, required: requirement.required }
  })
  const requirementsResult = checks.map(({ id, state, reason }) => ({ id, state, reason }))
  return TaskMaterialAdmissionSchema.parse({
    status: checks.some(item => item.required && item.state !== 'verified') ? 'blocked' : 'ready',
    requirements: requirementsResult,
    checkedAt: new Date(now).toISOString(),
  })
}

export function formatTaskMaterialBlock(admission: TaskMaterialAdmission): string {
  const missing = admission.requirements.filter(item => item.state !== 'verified').map(item => item.reason)
  return missing.length ? `Delegation admission is blocked. ${missing.join('；')}` : 'Delegation materials are verified'
}
