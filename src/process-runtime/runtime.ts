/** Independent business owner of the original complete Superagent; native DSH stays shared. */
import { buildRoleContext, roleGuidance, type ChannelProfile, type RepoRole } from './role-guidance.ts'
export { buildRoleContext, fixedRoleInstructions } from './role-guidance.ts'
import { Prompts } from '../app/prompts.ts'
import { loadVersionedSkills, selectedRoleSkills } from '../app/skill-files.ts'
export { canonicalRoleSkill, loadVersionedSkills, SOURCE_SKILL_NAMESPACE } from '../app/skill-files.ts'
export { routerInboxOwns, ROUTER_PRESET, WORKER_PRESET } from '../app/sessions.ts'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Engine, Thread, Ticket } from '../core/index.ts'
import { key, latestAssignment, liveTicket, recoveryPending, ticketStage } from '../core/index.ts'
import { SCHEMA_VERSION, Store } from '../app/store.ts'
import { OLDEST_SCHEMA } from '../app/migration.ts'
import { HealthBoard } from '../infra/health.ts'
import { family, KV } from '../kv.ts'
import { RoleModelSchema, SettingsSchema } from '../policy.ts'
import { GatewayLedger } from '../jarvis-gateway/ledger.ts'
import type { GatewayService } from '../jarvis-gateway/service.ts'
import type { GatewayPump, WorkerStopNotice } from '../jarvis-gateway/pump.ts'
import { AutonomySchema, QuerySchema, SubmitSchema, UserContextSchema, fingerprint, type UserTurn } from '../jarvis-gateway/contracts.ts'
import { CapabilitySchema, currentDelegationTree, verifiedCurrentLineages, verifiedProducerLineages, DelegationRequestSchema, DELEGATION_CONTEXT_MAX_PAGE_CHARS, DELEGATION_CONTEXT_PAGE_CHARS, type Capability, type DelegationCatalog, type DelegationLink, type DelegationRequest, type DelegationSnapshot, type DelegationEnvelope, type VerifiedArtifact } from './delegation-contract.ts'
import { HistoryQuerySchema, type HistoryReader } from './delegation-history.ts'
export { HistoryQuerySchema, HistoryPageSchema } from './delegation-history.ts'
import type { InboundDelegations } from './delegation-ingress.ts'
import { PREPARATION_WINDOW_MS, PreparationCallSchema, PreparationDeadlineSchema, sameInvocation, type PreparationCall, type PreparationDeadline, type PreparationInvocation } from './delegation-preparation.ts'
export { PROCESS_RUN_TIMEOUT_MS, PREPARATION_RUN_TIMEOUT_MS, PROCESS_CLOSE_TIMEOUT_MS, MAX_PREPARATION_ATTEMPTS, preparationInvocation } from './delegation-preparation.ts'
import { isLifecycleStopError, type DelegationBinding, type DelegationExecutor } from './delegation-executor.ts'
import { WorkerToolSchema, WorkerSkillsSchema } from './worker-capabilities.ts'
import { EngineConfigSchema, type EngineConfig } from './engine-config.ts'
import type { TaskFiles } from './task-files.ts'
import { OriginalAdoptionSchema, OriginalProcess, type ProcessMaterialHost, type ProcessRuntimeOptions as OriginalRuntimeOptions } from './original-runtime.ts'
import { inspectGithubSource } from './github-source-inspection.ts'
export { inspectGithubSource, GithubSourceFact } from './github-source-inspection.ts'
import type { ManagementRequest } from '../app/http.ts'
import { originalConfigurationMigrations } from './original-config.ts'
import { COPY_SEED_FAILED_FILE, readCopySource, readCopySeedStatus, discardCopySeed } from './copy-seed.ts'
import { executionRoot } from '../app/execution-environment.ts'
import { textPage } from '../app/context.ts'
import { delegationSourceOf, delegationSourceInputCard, delegationSourceInputText, delegationSourceText } from '../sources/delegation-context.ts'
import { CapabilityHoldSchema, type CapabilityTask } from './capability-drain.ts'
import { manifestDigest } from './handoff.ts'
import { ArtifactBatchGrantSchema, type ArtifactBatchGrant, type ArtifactDeadline, type ArtifactLease, ArtifactProducerHostReadSchema, ArtifactProducerReadSchema, ArtifactWireTransferSchema, type ArtifactTransfer, type PullGrantRequest, artifactIdentity, type ArtifactChunk, type ArtifactHostChunk } from './artifact-contract.ts'
import { githubDraftOperationId, GithubDraftBranchesSchema, GithubDraftCandidateSchema, GithubDraftHopSchema, GithubDraftLinkSchema, GithubDraftObservationSchema,
  GithubDraftReceiptSchema, GithubDraftRequestSchema, GithubDraftLocalProofSchema, GithubDraftSeedSchema,
  type GithubDraftSeed, type GithubDraftInspectionRequest, type GithubDraftObservation,
  type GithubDraftRequest, type GithubDraftReceipt } from './github-draft-contract.ts'
import { PriorCheckRequest, type PriorCheck } from './github-draft-prior.ts'
import { deliverRemoteDraft, inspectDraftBranches, draftWritePending, reconcileIssuedDraft, verifyPriorDraft } from './github-draft-owner.ts'
import { consumeDraftPermit, registerDraftPermit, revokeDraftAttempt, type DraftPermit } from './github-draft-attempt.ts'
import { GithubDraftHistoryTracker } from './github-draft-history.ts'
import { DeliveredGithubFileOwnerRequestSchema, readDeliveredGithubFile, type DeliveredGithubFile, type DeliveredGithubFileRequest } from './github-draft-file.ts'
import { GithubDraftHistoryRegistrationSchema, GithubDraftHistorySchema, type GithubDraftHistory } from './github-draft-contract.ts'
import { deliverLocalDraft, prepareDraftSeed } from './github-draft-push.ts'
export { evaluateTaskMaterialAdmission } from './task-materials.ts'
import type { TaskMaterialProvider } from './task-materials.ts'
import { OperationAuthoritySchema, OperationScopeSchema } from './material-checks.ts'
export { GithubDraftRequestSchema, GithubDraftReceiptSchema, GithubDraftInspectionRequestSchema, GithubDraftObservationSchema, GithubDraftSeedSchema } from './github-draft-contract.ts'
export { GithubDraftHistorySchema } from './github-draft-contract.ts'
export { DeliveredGithubFileRequestSchema, DeliveredGithubFileSchema } from './github-draft-file.ts'
export { ArtifactWireTransferSchema, PullGrantRequestSchema, ArtifactHostChunkSchema, ArtifactReadSchema, ArtifactReferenceSchema, ArtifactTransferSchema } from './artifact-contract.ts'
export { DelegationRequestSchema, verifiedCurrentLineages, verifiedProducerLineages } from './delegation-contract.ts'
export { inspectParentSelection } from './parent-repository.ts'
export { sameDelegationParent, verifiedDelegationSubmission } from './delegation-ingress.ts'
export { canVerifyResearchSource, verifyResearchCandidate } from './research-verification.ts'
export { WORKER_TOOL_NAMES, WorkerSkillsSchema, effectiveWorkerTools } from './worker-capabilities.ts'
export { EngineConfigSchema, normalizeEngineConfig, defaultEngineConfig } from './engine-config.ts'
export { OriginalAdoptionSchema, ProcessInitializationError, type OriginalAdoption } from './original-runtime.ts'
export { CapabilityHoldSchema } from './capability-drain.ts'
export { AgentDelivery, messageId } from '../app/delivery.ts'
export { localExecutorNative } from '../executor/native.ts'
export { initializeRoleModel, resolveRoleModel } from '../app/role-models.ts'
export { WORK_TOOLS, noWait } from '../app/sessions.ts'
export { SourceRegistry } from '../sources/registry.ts'
export { Commands } from '../infra/commands.ts'
export { githubKind } from '../sources/github.ts'
export { feishuKind } from '../sources/feishu.ts'
export { agentVariables, credentialHelper, runAsWorker, withoutDirectory, workerBin } from '../infra/environment.ts'
export { executable } from '../deployment.ts'
export { Store } from '../app/store.ts'
export { readExecutionSummary } from './execution-summary.ts'
export {
  COPY_SEED_FILE, COPY_SEED_APPLIED_FILE, COPY_SEED_FAILED_FILE, DEFAULT_PROMPT_MAX_CHARS,
  CopyOriginSchema, CopySeedOriginMetaSchema, CopySeedBodySchema, CopySeedSchema,
  canonicalJson, computeCopySeedDigest, sanitizeCopiedSettings, validateCopySeedBody, readCopySource,
  consumeCopySeed, readCopySeedStatus, reapplyCopySeed, discardCopySeed,
} from './copy-seed.ts'

export type ProcessRole = 'jarvis' | 'router' | 'worker'
export interface ProcessRuntimeOptions extends OriginalRuntimeOptions {
  /** The parent can announce shutdown before it asks this process to close. */
  lifecycleStopping?: () => boolean
  /** Open only the read side until the parent confirms the candidate release. */
  executionHeld?: boolean
}

// ProcessPeer forwards only the message of a thrown error. Carry this one
// failure as a value on both delegation hops, never as a business snapshot.
export function delegationRpcFailure(error: unknown) {
  if (!(error instanceof Error) || !isLifecycleStopError(error)) throw error
  return { code: error.code, error: error.message.slice(0, 1000) }
}
export function unwrapDelegationReply<T>(reply: T): T {
  if (isLifecycleStopError(reply) && 'error' in reply && typeof reply.error === 'string')
    throw Object.assign(new Error(reply.error), { code: reply.code })
  return reply
}

export interface ProcessRuntimeConfig {
  instanceId: string; organizationName: string; brainName: string; stateDir: string; workspace: string
  model: { provider: string; model: string; reasoningEffort?: string }; workerTools: string[]; maxWorkers: number
  description?: string; allowedParents?: string[]; delegationTargets?: Capability[]
  /** Trusted owner setting. A delegated card cannot choose how it is admitted. */
  deterministicPreparation?: boolean
  roleModels?: { worker?: ProcessRuntimeConfig['model']; router?: ProcessRuntimeConfig['model'] }
  workerSkills?: string[]
  engine?: EngineConfig
}
export interface ProcessRun {
  sessionKey: string; role: ProcessRole; requestId: string; text: string; systemPrompt: string
  tools?: string[]
  workspace?: string
}
export interface ProcessRunResult { text: string; status: 'complete' | 'failed' | 'cancelled'; error?: string; preparationDeadline?: PreparationDeadline }
export interface ProcessHost extends ProcessMaterialHost {
  run(request: ProcessRun): Promise<ProcessRunResult>
  cancel(request: { sessionKey: string; requestId?: string }): Promise<unknown>
  /** Read the exact already-settled preparation from this owner's bridge journal, without starting a Session. */
  preparationReceipt?(input: PreparationInvocation & { requestHash: string }): Promise<PreparationDeadline | null>
  historyIndex?: HistoryReader
  delegate?(request: DelegationRequest): Promise<DelegationSnapshot>
  /**
   * Host-owned material contract producer. It runs at the outbound admission
   * boundary and is never exposed as a model tool. The provider must return
   * facts for the exact requirements it issues. A task with no material
   * prerequisite must return an explicit empty bundle. `undefined` means the
   * adapter could not issue a current contract and blocks admission.
   */
  taskMaterials?: TaskMaterialProvider
  /** The host authenticates the specific Worker invocation and rechecks its grant before each real send. */
  modelVerification?: import('./model-verification.ts').VerifyModel
  businessEvidence?: import('./business-verification.ts').BusinessObserver
  /** Authenticated host observation; model tools cannot supply a catalog or readiness. */
  delegationCatalog?(): Promise<DelegationCatalog>
  inspectDelegation?(): Promise<unknown>
  /** Private host transfer. Source authorization and producer registration are checked by the actual business owners. */
  beginArtifactBatch?(input: ArtifactBatchGrant, budget: ArtifactDeadline): Promise<ArtifactLease | undefined>
  readArtifact?(input: ArtifactTransfer): Promise<ArtifactChunk>
  authorizePull?(request: PullGrantRequest): Promise<{ authorized: true }>
  deliverGithubDraft?(input: GithubDraftRequest): Promise<GithubDraftReceipt>
  prepareGithubDraft?(input: GithubDraftInspectionRequest): Promise<GithubDraftSeed>
  deliverLocalGithubDraft?(input: GithubDraftRequest): Promise<GithubDraftReceipt>
  inspectGithubDraft?(input: GithubDraftInspectionRequest): Promise<GithubDraftObservation>
  readDeliveredGithubFile?(input: DeliveredGithubFileRequest): Promise<DeliveredGithubFile>
  verifyPriorDraft?(input: GithubDraftInspectionRequest): Promise<GithubDraftReceipt>
  refreshPriorDraft?(input: PriorCheck): Promise<GithubDraftReceipt>
  readGithubDraftHistory?(input: { operationId: string }): Promise<GithubDraftHistory>
  draftDeliveryProtocol?: 2
  revokeGithubDrafts?(input: { ticketId: string }): Promise<void>
  /** Revoke outstanding local launches before clearing the current Worker. */
  withdrawWorker?(ticket: string, assignment: string): void
  workerContract?(ticket: string, assignment: string, key: string): void
  /** Resolve only after the host acknowledges this exact ticket, mandate, operation and phase. */
  fenceWorkerStop?(input: WorkerStopNotice): Promise<void>
  authorizeGithubDraft?(input: { token: string; phase: 'inspect' | 'create' | 'push'; repositoryId?: number; checkOnly?: boolean }): Promise<{ authorized: true; allowPush: boolean; repositoryId?: number }>
}
export interface ProcessToolCall {
  sessionKey: string; role: ProcessRole; requestId: string; name: string; args: unknown
  preparationCall?: PreparationCall
}
export interface ProcessTurn {
  id: string; user: string; assistant: string; at: string; status: 'running' | ProcessRunResult['status']
  error?: string; needsRetry?: boolean; stream?: boolean
  selectedWorkRef?: string; selectedQuestionId?: string
}
interface RequestRecord extends ProcessRunResult {
  sessionKey: string; role: ProcessRole; requestId: string; hash: string; needsRetry?: boolean; progressSequence?: number
  /** Fixed at model admission so restarts share one window for reading this attempt's receipt. */
  receiptDeadlineAt?: number
}
interface ActiveRequest extends ProcessRun { origin?: UserTurn; delegationId?: string; cancelRequested?: boolean; checkingReceipt?: boolean; partialText?: string }
const turns = family<ProcessTurn, [string]>('process-runtime:turn:')
const requests = family<Omit<RequestRecord, 'status'> & { status: 'running' | ProcessRunResult['status'] }, [string]>('process-runtime:request:')
// Read only the identity and relationship fields of the atomically committed control file.
// Model and tool permissions stay with the running owner and its live capability catalog.
const OrganizationSnapshot = z.object({
  version: z.literal(1), revision: z.number().int().positive(), identities: z.record(z.string(), z.string().refine(isAbsolute)),
  nodes: z.array(z.object({ id: z.string(), name: z.string(), parent: z.string().nullable(),
    workspace: z.string().refine(isAbsolute) })).min(1).max(60),
})
const ConfigSchema = z.object({
  instanceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/), organizationName: z.string().trim().min(1).max(200),
  brainName: z.string().trim().min(1).max(200), stateDir: z.string().refine(isAbsolute), workspace: z.string().refine(isAbsolute),
  model: RoleModelSchema, workerTools: z.array(WorkerToolSchema), maxWorkers: z.number().int().min(1).max(16),
  roleModels: z.object({ worker: RoleModelSchema.optional(), router: RoleModelSchema.optional() }).strict().optional(),
  workerSkills: WorkerSkillsSchema.optional(),
  deterministicPreparation: z.boolean().optional(),
  engine: EngineConfigSchema.optional(),
  description: z.string().max(2000).optional(), allowedParents: z.array(z.string().min(1)).optional(), delegationTargets: z.array(CapabilitySchema).optional(),
}).strict()
const PrepareSchema = z.object({ summary: z.string().trim().min(1).max(2000) }).strict()
const PreparationReadSchema = z.object({ section: z.enum(['card', 'source', 'assignment', 'ancestor_assignment', 'input', 'view', 'item']),
  handle: z.string().regex(/^[vi]\.[0-9]+\.(?:[0-9]+\.)?[a-f0-9]{32}$/).max(80).optional(), ancestorIndex: z.number().int().min(0).max(59).optional(),
  inputIndex: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(DELEGATION_CONTEXT_MAX_PAGE_CHARS).default(DELEGATION_CONTEXT_PAGE_CHARS) }).strict().superRefine((input, context) => {
  if ((input.section === 'view' || input.section === 'item') !== (input.handle !== undefined))
    context.addIssue({ code: 'custom', message: 'Only view and item reads require a host-issued handle' })
  if ((input.section === 'ancestor_assignment') !== (input.ancestorIndex !== undefined))
    context.addIssue({ code: 'custom', message: 'Ancestor assignment reads require exactly one ancestor index' })
  if ((input.section === 'input') !== (input.inputIndex !== undefined))
    context.addIssue({ code: 'custom', message: 'Source input reads require exactly one input index' })
})
const ChatSchema = z.object({ id: z.string().min(1).max(200), text: z.string().min(1).max(20000).refine(value => !!value.trim()),
  selectedWorkRef: z.string().min(1).max(200).optional(), selectedQuestionId: z.string().min(1).max(200).optional() }).strict()
const StopChatSchema = z.object({ id: z.string().min(1).max(200) }).strict()
const ConversationSchema = z.union([
  z.object({ turnId: z.string().min(1).max(200) }).strict(),
  z.object({ before: z.string().min(1).max(200).optional(), limit: z.number().int().min(1).max(50).default(20) }).strict(),
])
const FeedbackSchema = z.object({ cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.number().int().min(1).max(50).default(20), readOnly: z.boolean().optional() }).strict()
const StateSchema = z.object({ readOnly: z.boolean().optional(), summaryOnly: z.boolean().optional() }).strict()
  .refine(input => !input.summaryOnly || input.readOnly, 'An activity summary must be read-only')
const ProgressSchema = z.object({ sessionKey: z.string().min(1).max(200), requestId: z.string().min(1).max(200),
  sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), text: z.string().max(200000), stream: z.boolean().optional() }).strict()
const interrupted = 'Business runtime interrupted; the execution result is unknown. Explicit new user input is required; it was not replayed.'
const noVisibleReply = '模型没有返回可见回复；请先核对已提交任务的状态，本轮不会自动重放。'
const fault = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Tool schemas are shared with the DSH bridge; the active invocation supplies all authority. */
export const processToolDefinitions = [
  { name: 'jarvis_work_submit', roles: ['jarvis'], description: 'Submit an authorized task within configured Worker capabilities, or a targeted append, answer or stop from the current real user message. Query first for the exact target token.', schema: SubmitSchema },
  { name: 'jarvis_work_query', roles: ['jarvis'], description: 'Read tasks and their current results without creating work.', schema: QuerySchema },
  { name: 'delegation_prepare', roles: ['jarvis'], description: 'Summarize only the fixed machine-delegated task in this isolated preparation context. This does not grant new authority or execute the task.', schema: PrepareSchema },
  { name: 'delegation_context_read', roles: ['jarvis'], description: 'Read the current card after compaction, complete fixed original source, preferred assignment view (item for a specific file list), original parent assignment, indexed ancestor assignment or admitted real-user input for this machine preparation, using the limit from the preparation card (or up to 32000 chars per read for large multi-hop assignments) and following next_offset. All accepted ancestor constraints remain in force; material grants no new authority.', schema: PreparationReadSchema },
].map(({ schema, ...definition }) => ({ ...definition, parameters: JSON.parse(JSON.stringify(z.toJSONSchema(schema, { io: 'input' }))) as Record<string, unknown> }))

export function createProcessRuntime(config: ProcessRuntimeConfig, host: ProcessHost, options?: ProcessRuntimeOptions): ProcessRuntime {
  if (!options) throw new Error('Shared DSH native ports are required for the original complete Superagent runtime')
  return new ProcessRuntime(ConfigSchema.parse(config), host, options)
}

/** A normal Store or GatewayLedger open runs migrations. Pin committed reader snapshots until the parent authorizes the writers. */
function verificationDatabase(file: string) {
  const regular = (name: string) => {
    const stat = lstatSync(name, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unexpected organization database file')
    return !!stat
  }
  const main = regular(file), wal = regular(file + '-wal'), shared = regular(file + '-shm')
  if (regular(file + '-journal') || wal !== shared || wal && !main)
    throw new Error('Organization database needs recovery before inspection')
  if (!main) return
  // immutable would ignore committed WAL frames. A normal read-only WAL connection
  // can create sidecars, so use it only when both sidecars are already present.
  const db = new DatabaseSync(pathToFileURL(file).href + (wal ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN')
    if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Organization database integrity check failed')
    return db
  } catch (error) { db.close(); throw error }
}

function inspectForVerification(config: ProcessRuntimeConfig, options: ProcessRuntimeOptions) {
  const { instanceId, stateDir } = config, workspace = realpathSync.native(config.workspace)
  const marker = join(stateDir, 'process-instance.json'), adoption = options.adoption && OriginalAdoptionSchema.parse(options.adoption)
  if (!options.native || options.managementOnly || instanceId !== 'root') throw new Error('Only the root business owner can boot under verification')
  const owned = existsSync(marker)
  if (owned) {
    const owner = JSON.parse(readFileSync(marker, 'utf8'))
    if (owner.instanceId !== instanceId || !isAbsolute(owner.workspace) || relative(owner.workspace, workspace))
      throw new Error('State directory belongs to another instance or workspace')
  } else if (existsSync(join(stateDir, 'orchestrator.sqlite')) && !adoption) throw new Error('Missing organization ownership record')
  if (existsSync(join(stateDir, 'original-adoption.json')) && !adoption || adoption && adoption.instanceId !== instanceId)
    throw new Error('Missing or mismatched adoption record')
  if (existsSync(join(stateDir, COPY_SEED_FAILED_FILE))) throw new Error('Organization settings require recovery')
  const identity = adoption?.identity ?? { deploymentId: instanceId, principalId: 'local-user' }
  const core = verificationDatabase(join(stateDir, 'orchestrator.sqlite'))
  let gateway: DatabaseSync | undefined
  const close = () => { try { gateway?.close() } finally { core?.close() } }
  try {
    gateway = verificationDatabase(join(stateDir, 'jarvis-gateway.sqlite'))
    if (!!core !== !!gateway || !core && (owned || adoption)) throw new Error('Missing paired organization database')
    // Use the same read methods as execution-summary.ts, with query_only enforced by SQLite.
    const store: Pick<Store, 'get' | 'keys'> | undefined = core && Object.create(Store.prototype, { db: { value: core } })
    const ledger: GatewayLedger | undefined = gateway && Object.create(GatewayLedger.prototype, { db: { value: gateway }, identity: { value: identity } })
    const schema = store?.get(KV.store.schema), revision = store?.get(KV.settings.revision)
    const version = revision && store?.get(KV.settings.version(revision))
    const revisions = { eval: store?.get(KV.settings.block('eval')) ?? 0, executor: store?.get(KV.settings.block('executor')) ?? 0 }
    const ticket = (id: string): Ticket | undefined => {
      const row = core?.prepare('SELECT value FROM ticket WHERE id=?').get(id)
      return row && JSON.parse(String(row.value))
    }
    if (store) {
      if (!schema || !Number.isInteger(schema) || schema < OLDEST_SCHEMA || schema > SCHEMA_VERSION) throw new Error('Unsupported organization schema')
      if (!revision || !Number.isSafeInteger(revision) || revision < 1 || !version || version.revision !== revision || !version.settings
        || Object.values(revisions).some(value => !Number.isSafeInteger(value) || value < 0 || value > revision))
        throw new Error('Invalid organization settings revision')
      if (adoption) {
        const master = adoption.sessions.filter(binding => binding.role === 'orchestrator')
        if (store.get(KV.runtime.masterId) !== adoption.masterId || master.length !== 1 || master[0]!.sessionId !== adoption.masterId
          || master[0]!.ticketId || relative(master[0]!.cwd, adoption.sourcePaths.stateDir)
          || new Set(adoption.sessions.map(binding => binding.sessionId)).size !== adoption.sessions.length)
          throw new Error('Adopted master Session identity mismatch')
        for (const binding of adoption.sessions) if (binding.role === 'worker') {
          const current = binding.ticketId && ticket(binding.ticketId)
          if (!current || !current.execution?.directory || binding.sessionId !== `worker-${current.id}` || relative(binding.cwd, current.execution.directory))
            throw new Error('Adopted worker Session identity mismatch')
        }
      }
      const metadata = gateway!.prepare('SELECT value FROM metadata WHERE key=?')
      if (metadata.get('schema')?.value !== '1' || metadata.get('identity')?.value !== JSON.stringify(identity))
        throw new Error('Gateway schema or identity mismatch')
      core!.prepare('SELECT id, value, open FROM ticket')
      core!.prepare('SELECT key, value, active FROM thread')
      core!.prepare('SELECT kind, key, value FROM effect')
      core!.prepare('SELECT id, value FROM outbox')
      ledger!.nextDeadlines()
      ledger!.eventPage('process:' + instanceId, 0, 1)
      ledger!.works('', 0, 1)
    }
    const settings = SettingsSchema.parse(version ? version.settings : {
      eval: { model: config.roleModels?.router ?? config.model }, executor: { model: config.roleModels?.worker ?? config.model,
        maxWorkers: config.maxWorkers, directory: workspace },
    })
    const source = settings.sources.jarvis?.config
    if (source && (source.deploymentId !== undefined && source.deploymentId !== identity.deploymentId ||
        source.principalId !== undefined && source.principalId !== identity.principalId)) throw new Error('Organization source identity mismatch')
    const execution = { evalModel: settings.eval.model, workerModel: settings.executor.model, maxWorkers: settings.executor.maxWorkers,
      directory: executionRoot(settings, stateDir), revisions }
    const rows = <T>(sql: string): T[] => core?.prepare(sql).all().map(row => JSON.parse(String(row.value)) as T) ?? []
    return { store, ledger, execution, close, ticket,
      tickets: (open: boolean) => rows<Ticket>('SELECT value FROM ticket' + (open ? ' WHERE open = 1' : '') + ' ORDER BY rowid DESC'),
      threads: () => rows<Thread>('SELECT value FROM thread WHERE active = 1'),
      outgoing: () => rows<DelegationBinding>("SELECT value FROM kv WHERE key LIKE 'process-delegation:out:%'"),
    }
  } catch (error) { close(); throw error }
}

/** Owns one instance's durable Core/Gateway business state and bound remote execution lifecycle. */
export class ProcessRuntime {
  ready: Promise<void>
  private inspection?: ReturnType<typeof inspectForVerification>
  get executionHeld() { return !!this.inspection }
  get verificationExecution() { return this.inspection?.execution }
  private original!: OriginalProcess
  private store!: Store
  private engine!: Engine
  private ledger!: GatewayLedger
  private gateway!: GatewayService
  private draftHistory!: GithubDraftHistoryTracker
  private pump!: GatewayPump
  private inbound!: InboundDelegations
  private delegated!: DelegationExecutor
  private taskFiles!: TaskFiles
  private readonly board = new HealthBoard()
  private readonly active = new Map<string, ActiveRequest>()
  private readonly disconnectedPreparations = new Set<string>()
  private lostHost = false
  private readonly chatting = new Map<string, Promise<ProcessTurn>>()
  private readonly conversationId: string
  private timer?: ReturnType<typeof setInterval>
  private stopping = false
  private suspending = false
  private closed = false
  private closing?: Promise<void>
  private ticking?: Promise<void>
  private idleRevision?: string
  private activeRevision?: string
  private lastTopologyRevision?: number
  private reparentFreeze?: { operationId: string; topologyRevision?: string | number; allowedParents: string[] }
  private readonly pumpHealth = this.board.claim('process-pump')

  constructor(readonly config: ProcessRuntimeConfig, private readonly host: ProcessHost, private readonly options: ProcessRuntimeOptions) {
    this.conversationId = `process:${config.instanceId}`
    if (options.executionHeld) {
      this.inspection = inspectForVerification(config, options)
      this.ready = Promise.resolve()
    } else this.ready = this.start()
  }

  /** Only the owner of the private process channel can promote a verified, read-only root. */
  releaseExecutionHold(): Promise<void> {
    if (this.stopping || this.closed) return Promise.reject(new Error('Business runtime is stopping'))
    if (!this.inspection) return this.ready
    this.inspection.close()
    this.inspection = undefined
    try { this.ready = this.start() }
    catch (error) { this.ready = Promise.reject(error) }
    return this.ready
  }

  /** Standalone runtimes have no SystemControl tree. Never infer a graph from the task workspace. */
  private readRoleContext(channelProfile: ChannelProfile, repoRole: RepoRole, available: ReadonlySet<string> = new Set(),
    parents = this.config.allowedParents ?? []) {
    if (this.options.roleContextFor) return this.options.roleContextFor(channelProfile, repoRole, available)
    const { instanceId, stateDir, workspace, delegationTargets } = this.config
    const root = resolve(stateDir, '../../..')
    if (relative(join(root, 'instances', instanceId, 'state'), stateDir)) return
    const file = join(root, 'system-config.json')
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat && this.lastTopologyRevision === undefined) return
    if (!stat?.isFile()) throw new Error('无法核实组织信息，请重新读取。')
    const { nodes, identities, revision } = OrganizationSnapshot.parse(JSON.parse(readFileSync(file, 'utf8')))
    const byId = new Map(nodes.map(node => [node.id, node]))
    const node = byId.get(instanceId)
    if (!node || byId.size !== nodes.length || !Object.hasOwn(identities, instanceId) ||
        relative(node.workspace, workspace) || relative(identities[instanceId]!, workspace) ||
        revision < (this.lastTopologyRevision ?? 0) || parents.length !== Number(node.parent !== null) ||
        (node.parent && node.parent !== parents[0])) throw new Error('部门归属或组织版本已变化，请重新核对。')
    const parent = node.parent ? byId.get(node.parent) : undefined
    const context = buildRoleContext({ instanceId, organizationName: node.name, parentInstanceId: node.parent,
      parentName: parent?.name, topologyRevision: revision, repoRole, channelProfile,
      childNodes: nodes.filter(child => child.parent === instanceId).map(({ id, name }) => ({
        id, name, parent: instanceId, topologyRevision: revision,
        available: available.has(id) && !!delegationTargets?.some(target => target.instanceId === id && target.tools.length),
      })) })
    this.lastTopologyRevision = revision
    return context
  }

  private brainPrompt(delegation: boolean) {
    const context = this.readRoleContext(delegation ? 'internal_delegation' : 'standalone', 'none')
    const title = `你是${JSON.stringify(this.config.brainName)}，属于${JSON.stringify(context?.organizationName ?? this.config.organizationName)}`
    const role = delegation ? 'delegation-brain' : 'jarvis'
    const guidance = delegation ? roleGuidance.preparation : roleGuidance.chat + JSON.stringify(this.config.workerTools) + roleGuidance.operations
    return `ROLE: ${role}\n${title}${guidance}${context ? '\n' + context.text : ''}`
  }

  private start() {
    const { config, host, options } = this
    // Pin the first committed revision before admitting requests. Losing the file later cannot
    // turn a managed instance into a standalone one that would reuse its launch-time name.
    if (!options.roleContextFor) this.readRoleContext('standalone', 'none')
    Store.ensureDirectory(config.stateDir)
    this.original = new OriginalProcess(config, host, { ...options,
      lifecycleStopping: () => this.stopping || this.options.lifecycleStopping?.() === true,
      routerOwnerActive: () => !this.stopping && !this.closed && !this.lostHost && !this.executionHeld &&
        !this.original?.capabilityDrain?.frozen && options.routerOwnerActive?.() !== false,
      roleContextFor: (channel, role, available) => this.readRoleContext(channel, role, available),
    }, {
      historyIndex: host.historyIndex?.bind(host),
      prepare: (id, text, invocation) => this.run({ ...invocation, role: 'jarvis', delegationId: id, text,
        systemPrompt: this.brainPrompt(true) }),
      settled: (id, invocation) => this.settledPreparation(id, invocation),
      cancel: (sessionKey, requestId) => this.host.cancel({ sessionKey, requestId }),
    })
    const original = this.original
    this.store = original.runtime.store; this.engine = original.runtime.engine
    this.ledger = original.ledger; this.gateway = original.gateway; this.pump = original.pump
    this.pump.observeStore(() => this.store.committedVersions()?.revision)
    this.draftHistory = new GithubDraftHistoryTracker(this.store, this.ledger, this.gateway)
    this.inbound = original.inbound; this.delegated = original.delegated; this.taskFiles = original.taskFiles
    return original.ready.then(async () => {
      await this.pump.recoverWorkerStops()
      if (this.stopping || options.managementOnly) return
      this.recover()
      this.pumpHealth.set({ state: 'ready', detail: 'Gateway reconciliation ready' })
      this.timer = setInterval(() => { void this.tick().catch(error => this.pumpHealth.set({ state: 'error', detail: fault(error) })) }, 250)
      this.timer.unref?.()
    })
  }

  private available(readOnly = false): void {
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    if (this.executionHeld && !readOnly) throw new Error('Organization execution is held during verification')
    if (this.options.managementOnly) throw new Error('The organization is stopped; only its complete management API is available')
  }
  private async tick(): Promise<void> {
    if (this.stopping || this.closed || this.executionHeld) return
    const idle = this.pump.idleRevision(!!this.host.readGithubDraftHistory)
    if (idle !== undefined && idle === this.idleRevision && this.delegated.canIdle) return
    this.idleRevision = undefined
    if (this.host.readGithubDraftHistory) void this.draftHistory.poll(record =>
      this.host.readGithubDraftHistory!({ operationId: record.operationId })).catch(error => this.pumpHealth.set({ state: 'error', detail: fault(error) }))
    return this.ticking ??= (async () => {
      this.inbound.tick(); await this.pump.tick(); await this.delegated.tick()
      if (this.stopping || this.closed) return
      await this.original.reconcileDepartments()
      if (this.stopping || this.closed) return
      this.original.reconcileDepartmentNotices()
      const cancelling = this.store.tickets.cancelling()
      if (!cancelling.length) {
        // Keep the native retry, preparation, question and catalog timers in
        // charge whenever their owners still have work, including handoffs.
        if (idle === undefined || !this.delegated.canIdle || idle === this.activeRevision) return
        if (!this.original.departments.active().length &&
          !this.store.db.prepare(`SELECT 1 FROM kv WHERE lower(key) GLOB 'process-delegation:in:*'
            AND json_extract(value,'$.phase') IN ('queued','preparing') LIMIT 1`).get() &&
          idle === this.pump.idleRevision(!!this.host.readGithubDraftHistory)) this.idleRevision = idle
        else this.activeRevision = idle
        return
      }
      const outstanding = new Set(this.delegated.list().filter(row => row.snapshot?.executionStopped !== true).map(row => row.request.parentTicketId))
      const localStops = cancelling.filter(ticket => !outstanding.has(ticket.id))
      const results = await Promise.allSettled(localStops.map(async ticket => {
        await this.stopNativeTicket(ticket.id)
        this.engine.confirmCancellation(ticket.id)
      }))
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    })().finally(() => { this.ticking = undefined })
  }
  private recover(): void {
    const checking = new Set(this.inbound.recover().map(({ sessionKey, requestId }) => requests(key(sessionKey, requestId))))
    for (const name of this.store.keys(requests)) {
      const request = this.store.get(name)!
      if (request.status === 'running' && !checking.has(name)) this.store.set(name, { ...request, status: 'failed', error: interrupted, needsRetry: true })
    }
    for (const name of this.store.keys(turns)) {
      const turn = this.store.get(name)!
      if (turn.status === 'running') this.store.set(name, { ...turn, status: 'failed', error: interrupted, needsRetry: true })
    }
  }

  async chat(raw: { id: string; text: string; selectedWorkRef?: string; selectedQuestionId?: string }): Promise<ProcessTurn> {
    await this.ready
    this.available()
    const input = ChatSchema.parse(raw), previous = this.store.get(turns(input.id))
    if (previous && (previous.user !== input.text || previous.selectedWorkRef !== input.selectedWorkRef || previous.selectedQuestionId !== input.selectedQuestionId)) throw new Error('User message identity was already used for different text or selection')
    const pending = this.chatting.get(input.id)
    if (pending) return pending
    if (previous) return previous
    if (this.original.capabilityDrain.frozen) throw new Error('New conversation replies are frozen for the confirmed Worker capability change')
    if (this.active.has('jarvis')) throw new Error('Jarvis already has an active user turn')
    const selection = { ...(input.selectedWorkRef ? { selectedWorkRef: input.selectedWorkRef } : {}), ...(input.selectedQuestionId ? { selectedQuestionId: input.selectedQuestionId } : {}) }
    const turn: ProcessTurn = { id: input.id, user: input.text, assistant: '', at: new Date().toISOString(), status: 'running', ...selection }
    const systemPrompt = this.brainPrompt(false)
    this.store.set(turns(input.id), turn)
    const origin: UserTurn = { conversationId: this.conversationId, userMessageId: input.id, text: input.text, at: turn.at, source: 'user', ...selection }
    const work = this.run({ sessionKey: 'jarvis', role: 'jarvis', requestId: `user:${key(input.id)}`, text: input.text,
      systemPrompt, origin })
      .then(result => {
        const saved = this.closed ? turn : this.store.get(turns(input.id)) ?? turn
        const completed: ProcessTurn = { ...saved, assistant: result.text, status: result.status, ...(result.error ? { error: result.error } : {}),
          ...(result.status !== 'complete' ? { needsRetry: true } : {}) }
        if (!this.closed) this.store.set(turns(input.id), completed)
        return completed
      }).finally(() => { this.chatting.delete(input.id) })
    this.chatting.set(input.id, work)
    return work
  }

  /** User-facing projection; internal tickets, Sessions and health are not conversation messages. */
  async conversation(raw: { before?: string; limit?: number; turnId?: string } = {}) {
    await this.ready
    this.available(true)
    const store = this.inspection ? this.inspection.store : this.store
    const input = ConversationSchema.parse(raw), active = this.active.get('jarvis')
    const snapshot = (page: ProcessTurn[], nextCursor: string | null) => ({ instanceId: this.config.instanceId, conversationId: this.conversationId, turns: page,
      activeUserTurnId: active?.role === 'jarvis' && active.origin?.source === 'user' ? active.origin.userMessageId : null, nextCursor })
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value)), limitBytes = 1024 * 1024
    if ('turnId' in input) {
      const turn = store?.get(turns(input.turnId)), result = snapshot(turn ? [turn] : [], null)
      if (bytes(result) > limitBytes) throw new Error('Conversation turn exceeds the 1 MiB transport limit')
      return result
    }
    const all = (store?.keys(turns).map(name => store.get(name)!) ?? []).sort((first, second) => {
      const firstKey = [first.at, first.id], secondKey = [second.at, second.id]
      for (let index = 0; index < firstKey.length; index++) {
        if (firstKey[index]! < secondKey[index]!) return -1
        if (firstKey[index]! > secondKey[index]!) return 1
      }
      return 0
    })
    const end = input.before === undefined ? all.length : all.findIndex(turn => turn.id === input.before)
    if (end < 0) throw new Error('Unknown conversation cursor')
    const page = all.slice(Math.max(0, end - input.limit), end)
    for (const turn of page) if (bytes(snapshot([turn], null)) > limitBytes) throw new Error('Conversation turn exceeds the 1 MiB transport limit')
    let start = end - page.length, result = snapshot(page, start > 0 ? page[0]!.id : null)
    while (bytes(result) > limitBytes && page.length > 1) {
      page.shift(); start++
      result = snapshot(page, start > 0 ? page[0]!.id : null)
    }
    if (bytes(result) > limitBytes) throw new Error('Conversation page exceeds the 1 MiB transport limit')
    return result
  }

  /** Resolve each linked ticket once. A failed lookup must neither clear cached
   * questions and artifacts nor prevent the other events from being read. */
  private feedbackSnapshot({ workRef, ticketId }: { workRef: string; ticketId?: string }) {
    if (!ticketId) return { ticket: undefined, question: { workRef, questionId: null } }
    try {
      const ticket = this.inspection ? this.inspection.ticket(ticketId)
        : this.gateway.backend.available() ? this.gateway.backend.ticket(ticketId) : undefined
      if (!ticket || ticket.id !== ticketId) return
      const questionId = !ticket.ended && !ticket.attention?.answeredBy ? ticket.attention?.id ?? null : null
      return { ticket, question: { workRef, questionId } }
    } catch { return }
  }
  async feedback(raw: z.input<typeof FeedbackSchema> = {}) {
    await this.ready
    this.available(true)
    const input = FeedbackSchema.parse(raw)
    if (!this.executionHeld && !input.readOnly) {
      await this.pump.tick()
      this.original.reconcileDepartmentNotices()
    }
    const questionStates: { workRef: string; questionId: string | null }[] = []
    const ledger = this.inspection ? this.inspection.ledger : this.ledger
    if (!ledger) return { items: [], nextCursor: input.cursor, questionStates }
    for (let offset = 0;; offset += 20) {
      const works = ledger.works('', offset, 20)
      for (const work of works) {
        if (work.conversationId !== this.conversationId) continue
        const snapshot = this.feedbackSnapshot(work)
        if (snapshot) questionStates.push(snapshot.question)
      }
      if (works.length < 20) break
    }
    return { ...ledger.eventPage(this.conversationId, input.cursor, input.limit), questionStates }
  }

  async stopChat(raw: { id: string }): Promise<{ stopped: boolean }> {
    await this.ready
    this.available()
    const { id } = StopChatSchema.parse(raw), request = this.active.get('jarvis')
    if (request?.role !== 'jarvis' || request.origin?.source !== 'user' || request.origin.userMessageId !== id || request.cancelRequested) return { stopped: false }
    request.cancelRequested = true
    try {
      const result = await this.host.cancel({ sessionKey: request.sessionKey, requestId: request.requestId })
      if (!result || typeof result !== 'object' || !('cancelled' in result) || result.cancelled !== true) {
        if (this.active.get('jarvis') === request) request.cancelRequested = false
        return { stopped: false }
      }
    }
    catch (error) { if (this.active.get('jarvis') === request) request.cancelRequested = false; throw error }
    return { stopped: true }
  }

  /** Cumulative text replaces the previous partial; only this exact active user invocation can advance it. */
  async progress(raw: { sessionKey: string; requestId: string; sequence: number; text: string; stream?: boolean }): Promise<{ accepted: boolean }> {
    await this.ready
    this.available()
    const input = ProgressSchema.parse(raw), request = this.active.get(input.sessionKey)
    if (input.sessionKey !== 'jarvis' || request?.role !== 'jarvis' || request.origin?.source !== 'user' ||
      request.requestId !== input.requestId || request.cancelRequested) return { accepted: false }
    const name = requests(key(request.sessionKey, request.requestId)), record = this.store.get(name), turn = this.store.get(turns(request.origin.userMessageId))
    if (record?.status !== 'running' || turn?.status !== 'running' || input.sequence <= (record.progressSequence ?? -1)) return { accepted: false }
    const stream = input.stream ?? true
    if (turn.stream !== undefined && turn.stream !== stream) return { accepted: false }
    this.store.atomic(() => {
      this.store.set(name, { ...record, text: input.text, progressSequence: input.sequence })
      this.store.set(turns(turn.id), { ...turn, assistant: input.text, stream })
    })
    request.partialText = input.text
    return { accepted: true }
  }

  private async run(request: ActiveRequest): Promise<ProcessRunResult> {
    this.available()
    const name = requests(key(request.sessionKey, request.requestId)), hash = fingerprint([request.role, request.text, request.systemPrompt, ...(request.tools ? [request.tools] : []), ...(request.workspace ? [request.workspace] : [])])
    const old = this.store.get(name)
    if (old) {
      if (old.hash !== hash) throw new Error('Session request identity conflicts with its persisted payload')
      return { text: old.text, status: old.status === 'running' ? 'failed' : old.status, error: old.error ?? (old.status === 'running' ? interrupted : undefined),
        ...(request.delegationId && old.status === 'failed' && old.preparationDeadline && { preparationDeadline: old.preparationDeadline }) }
    }
    if (this.active.has(request.sessionKey)) throw new Error('A session already has an active invocation')
    this.store.set(name, { sessionKey: request.sessionKey, role: request.role, requestId: request.requestId, hash, text: '', status: 'running',
      ...(request.delegationId && { receiptDeadlineAt: this.inbound.preparationReceiptDeadline(request.delegationId, request) ?? Date.now() + PREPARATION_WINDOW_MS }) })
    this.active.set(request.sessionKey, request)
    let result: ProcessRunResult
    try { result = await this.host.run({ sessionKey: request.sessionKey, role: request.role, requestId: request.requestId, text: request.text, systemPrompt: request.systemPrompt,
      ...(request.tools ? { tools: request.tools } : {}), ...(request.workspace ? { workspace: request.workspace } : {}) }) }
    catch (error) {
      result = { status: 'failed', text: '', error: fault(error) }
      if (request.delegationId) {
        request.checkingReceipt = true
        // Older peers report the local IPC timer through this existing error contract. It grants only additional reads.
        const timedOut = error instanceof Error && 'code' in error && error.code === 'PROCESS_RPC_FAILED' &&
          error.message === 'IPC session.run timed out; outcome must be checked before retry'
        result = await this.hostPreparationResult(request.delegationId, request, hash, timedOut) ?? result
      }
    }
    // Keep the actual host outcome for reconciliation of a suspended preparation.
    // Administrative stops and unrelated turns still invalidate the pending response.
    if (this.stopping && !(this.suspending && request.delegationId)) result = { text: result.text, status: 'failed', error: interrupted }
    else if (request.delegationId && request.cancelRequested) result = { text: result.text, status: 'cancelled' }
    if (request.sessionKey === 'jarvis' && request.role === 'jarvis' && request.origin?.source === 'user' &&
      result.status === 'complete' && !result.text.trim()) result = { ...result, status: 'failed', text: '', error: noVisibleReply }
    const partial = this.closed ? undefined : this.store.get(name), partialText = partial?.text ?? request.partialText
    if (result.status !== 'complete' && !result.text && partialText) result = { ...result, text: partialText }
    if (!this.closed && !this.disconnectedPreparations.has(name)) this.store.set(name, { ...partial, sessionKey: request.sessionKey, role: request.role, requestId: request.requestId, hash, ...result,
      ...(result.status !== 'complete' ? { needsRetry: true } : {}) })
    if (this.active.get(request.sessionKey) === request) this.active.delete(request.sessionKey)
    return result
  }
  private async hostPreparationResult(id: string, invocation: PreparationInvocation, requestHash: string, waitForSettlement: boolean): Promise<ProcessRunResult | undefined> {
    const { sessionKey, requestId } = invocation, name = requests(key(sessionKey, requestId))
    const deadline = () => {
      if (this.stopping || this.closed || this.active.get(sessionKey)?.cancelRequested) return
      const attemptDeadline = this.inbound.preparationReceiptDeadline(id, invocation), row = this.store.get(name)
      if (attemptDeadline !== undefined && row?.status === 'running' && row.role === 'jarvis' && sameInvocation(row, invocation) && row.hash === requestHash)
        return Math.min(row.receiptDeadlineAt ?? attemptDeadline, attemptDeadline)
    }
    if (!this.host.preparationReceipt) return
    const localLimit = performance.now() + PREPARATION_WINDOW_MS
    let interval = 250
    for (;;) {
      const until = deadline()
      if (until === undefined || !Number.isSafeInteger(until)) return
      let receipt: PreparationDeadline | null
      try { receipt = await this.host.preparationReceipt({ sessionKey, requestId, requestHash }) }
      catch { if (!waitForSettlement) return; receipt = null }
      if (deadline() !== until) return
      if (receipt !== null) {
        const proof = PreparationDeadlineSchema.safeParse(receipt)
        if (proof.success && sameInvocation(proof.data, invocation))
          return { text: '', status: 'failed', error: 'DSH preparation deadline confirmed by the original host receipt', preparationDeadline: proof.data }
        return
      }
      // The 3611 bridge returns null both before a late settlement and for an unknown request. Neither admits work.
      // A restarted owner may read a proof already on disk even after expiry, but never renews the wait.
      const remaining = Math.min(until - Date.now(), localLimit - performance.now())
      if (!waitForSettlement || remaining <= 0) return
      await delay(Math.min(interval, remaining))
      interval = Math.min(2000, interval * 2)
    }
  }
  private async settledPreparation(id: string, invocation: PreparationInvocation): Promise<ProcessRunResult | undefined> {
    const name = requests(key(invocation.sessionKey, invocation.requestId)), saved = this.store.get(name)
    if (saved?.role !== 'jarvis' || !sameInvocation(saved, invocation)) return
    if (saved.status !== 'running')
      return { status: saved.status, text: saved.text, error: saved.error, preparationDeadline: saved.preparationDeadline }
    const result = await this.hostPreparationResult(id, invocation, saved.hash, true) ?? { text: saved.text, status: 'failed', error: interrupted } satisfies ProcessRunResult
    if (!this.closed && !this.disconnectedPreparations.has(name)) {
      const current = this.store.get(name)
      if (current?.status === 'running' && current.hash === saved.hash && sameInvocation(current, invocation))
        this.store.set(name, { ...current, ...result, needsRetry: true })
    }
    return result
  }

  async tool(call: ProcessToolCall): Promise<unknown> {
    this.available()
    const request = this.active.get(call.sessionKey)
    if (!request || request.cancelRequested || request.checkingReceipt || request.role !== call.role || request.requestId !== call.requestId) throw new Error('Tool call is not bound to an active session invocation')
    if (request.delegationId && call.role === 'jarvis' && call.name === 'delegation_prepare') {
      const input = PrepareSchema.parse(call.args)
      const source = call.preparationCall === undefined ? undefined : PreparationCallSchema.parse(call.preparationCall)
      this.inbound.prepare(request.delegationId, input.summary, request, source)
      return { prepared: true }
    }
    if (request.delegationId && call.role === 'jarvis' && call.name === 'delegation_context_read') {
      const input = PreparationReadSchema.parse(call.args)
      if (input.section === 'card')
        return textPage('delegation:' + request.delegationId + ':card', this.inbound.preparationCard(request.delegationId, request), input.offset, input.limit)
      if (input.section === 'view' || input.section === 'item') {
        const handle = input.handle!, position = Number(handle.split('.')[1])
        const view = this.inbound.preparationView(request.delegationId, request, position, input.limit)
        if (!view) throw new Error('No verified delegation view. Read the complete original resource')
        return view.read({ ...input, handle, section: input.section })
      }
      const context = this.inbound.preparationContext(request.delegationId, request)
      const ancestor = input.ancestorIndex === undefined ? undefined : context.ancestors[input.ancestorIndex]
      if (input.section === 'ancestor_assignment' && !ancestor) throw new Error('Unknown delegation ancestor constraint')
      if (input.section === 'input') {
        const source = context.sourceInputs?.[input.inputIndex!]
        if (!source) throw new Error('Unknown delegated source input')
        const resource = `delegation:${request.delegationId}:input:${input.inputIndex}`
        return { source_input: delegationSourceInputCard(source, resource), ...textPage(resource, delegationSourceInputText(source), input.offset, input.limit) }
      }
      return textPage(`delegation:${request.delegationId}:${input.section}${input.ancestorIndex === undefined ? '' : `:${input.ancestorIndex}`}`,
        input.section === 'source' ? delegationSourceText(context.source) : ancestor?.assignment ?? context.assignment, input.offset, input.limit)
    }
    if (call.role === 'jarvis' && call.sessionKey === 'jarvis') {
      if (call.name === 'jarvis_work_query') { await this.pump.tick(); return this.gateway.query(call.args) }
      if (call.name === 'jarvis_work_submit') {
        if (this.original.capabilityDrain.frozen) throw new Error('Task submission is frozen for the confirmed Worker capability change')
        const input = SubmitSchema.parse(call.args)
        if (request.origin?.source !== 'user') throw new Error('Background expression cannot grant user authorization')
        const result = this.gateway.submit(input, request.origin)
        await this.fenceChangedWork(result)
        void this.tick().catch(() => {})
        return result
      }
    }
    throw new Error(`Tool ${call.name} is not registered in this conversation; task tools belong to the original Sessions mechanism`)
  }

  async management(request: ManagementRequest) {
    if (this.stopping || this.closed || this.executionHeld) throw new Error('Management is unavailable')
    await this.ready
    if (request.method === 'GET' && request.path === 'configuration-migrations') return { status: 200, body: { items: originalConfigurationMigrations(this.store, this.config.instanceId) } }
    if (request.method === 'GET' && request.path === 'copy-source') return { status: 200, body: readCopySource(this.original.runtime) }
    if (request.method === 'GET' && request.path === 'copy-seed/status') return { status: 200, body: readCopySeedStatus(this.original.directory) }
    if (request.method === 'POST' && request.path === 'copy-seed/reapply') return this.original.reapplyCopySeed()
    if (request.method === 'POST' && request.path === 'copy-seed/discard') return { status: 200, body: discardCopySeed(this.original.directory) }
    return this.original.runtime.management(request)
  }

  /** Private host IPC entry. Model arguments never choose a principal, engine or trusted turn identity. */
  async gatewayRequest(raw: unknown) {
    await this.ready
    this.available()
    const origin = z.object({ conversationId: z.string().min(1).max(200), userMessageId: z.string().min(1).max(200),
      text: z.string().min(1).max(32000), at: z.string().min(1).max(100), source: z.enum(['user', 'background']), autonomy: AutonomySchema.optional(),
      generation: z.number().int().nonnegative().optional(), sessionId: z.string().min(1).max(200).optional(),
      selectedWorkRef: z.string().min(1).max(200).optional(), selectedQuestionId: z.string().min(1).max(200).optional(),
      userContext: UserContextSchema.optional() }).strict()
    const request = z.discriminatedUnion('operation', [
      z.object({ operation: z.literal('submit'), input: SubmitSchema, origin }).strict(),
      z.object({ operation: z.literal('resolveAutonomy'), origin }).strict(),
      z.object({ operation: z.literal('query'), input: QuerySchema }).strict(),
      z.object({ operation: z.literal('workAvailability'), workRefs: z.array(z.string().min(1).max(200)).min(1).max(200),
        includeStatus: z.boolean().optional() }).strict(),
      z.object({ operation: z.literal('failureStates'), conversationId: z.string().min(1).max(200),
        reports: z.array(z.object({ workRef: z.string().min(1).max(200), failureRef: z.string().min(1).max(200) }).strict()).min(1).max(10) }).strict(),
      z.object({ operation: z.literal('events'), conversationId: z.string().min(1).max(200),
        workRefs: z.array(z.string().min(1).max(200)).max(50).optional(),
        cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), limit: z.number().int().min(1).max(50).default(20) }).strict(),
    ]).parse(raw)
    if (request.operation === 'resolveAutonomy') return this.gateway.resolveAutonomy(request.origin)
    // This private list read observes committed state. It must not wake a
    // scheduler, wait behind an outstanding tick or deliver pending work.
    if (request.operation === 'workAvailability') return this.gateway.submissionHints(request.workRefs, request)
    if (request.operation === 'failureStates') return this.gateway.failureStates(request.conversationId, request.reports)
    if (request.operation === 'submit') {
      if (this.original.capabilityDrain.frozen) throw new Error('Task submission is frozen while organization configuration changes')
      const result = request.origin.source === 'background'
        ? this.gateway.submitAutonomous(request.input, request.origin)
        : this.gateway.submit(request.input, request.origin)
      await this.fenceChangedWork(result)
      return result
    }
    await this.tick()
    if (request.operation === 'query') {
      const projection = this.gateway.query(request.input)
      if (request.input.operation !== 'get') return projection
      const ticketId = this.ledger.work(request.input.workRef)?.ticketId
      const ticket = ticketId ? this.store.tickets.get(ticketId) : undefined
      return { ...projection, ...this.queryArtifacts(ticket, request.input.workRef),
        workerDecisions: this.original.workerDecisionsForTicket(ticket),
        departmentWaits: ticketId ? this.original.departmentWaitsForTicket(ticketId) : [] }
    }
    const page = this.ledger.eventPage(request.conversationId, request.cursor, request.limit)
    const refs = new Set(page.items.map(event => event.workRef))
    for (const workRef of request.workRefs ?? []) refs.add(workRef)
    const questionStates: { workRef: string; questionId: string | null }[] = []
    const works = [...refs].flatMap(workRef => {
      // A failed link read can be retried by the same conversation after the cursor advances.
      let work
      try { work = this.ledger.work(workRef) } catch { return [] }
      if (!work || work.conversationId !== request.conversationId) return []
      const snapshot = this.feedbackSnapshot(work)
      if (snapshot) questionStates.push(snapshot.question)
      return [{ ...work, receivedAt: this.ledger.command(work.commandId)?.command.receivedAt ?? '',
        ...(snapshot && { workerDecisions: this.original.workerDecisionsForTicket(snapshot.ticket),
          ...this.queryArtifacts(snapshot.ticket, workRef) }) }]
    })
    return { ...page, works, questionStates }
  }
  /** Inspect the live owners directly. A frozen capability snapshot would persist a cancellation manifest. */
  private readOnlyActivity(tickets: Ticket[]) {
    const threads = this.inspection ? this.inspection.threads() : this.store.threads.active()
    const ledger = this.inspection ? this.inspection.ledger : this.ledger
    const workers = this.inspection ? [] : this.original.runtime.executor.activity().map(task => ({ kind: 'ticket', ...task }))
    const masterId = !this.inspection && this.original.runtime.masterId
    const master = masterId && this.options.native.sessions.current(masterId)?.status === 'running'
    const routes = this.inspection ? [] : this.original.runtime.sessions.activeRouterSessions()
    const waitingTasks = tickets.filter(ticket => ticketStage(ticket).stage === 'person').map(ticket => ({ ticketId: ticket.id }))
    const pendingWork = !this.inspection && (this.pump.delayedStopCount > 0 || this.original.runtime.effects.pending('delegationAdmission')
      || tickets.some(ticket => !ticket.ended && (ticket.cancellation || this.original.retries.pending(ticket) || recoveryPending(ticket)))
    )
    return {
      evaluating: threads.filter(thread => thread.evaluating).length,
      pendingTriggers: threads.reduce((count, thread) => count + thread.pending.length, 0),
      // A submitted command can be durable before the next tick places its trigger on a thread.
      queuedCommands: Number.isFinite(ledger?.nextDeadlines().command),
      activity: { work: [...workers, ...(master ? [{ kind: 'assessment', sessionId: masterId }] : []),
        ...routes.map(sessionId => ({ kind: 'assessment', sessionId })),
        ...(pendingWork ? [{ kind: 'lifecycle' }] : [])], runtime: { waitingTasks } },
    }
  }
  private activeRequests() {
    return [...this.active.values()].map(({ sessionKey, role, requestId }) => ({ sessionKey, role, requestId }))
  }
  /** Project only activity and counts onto IPC. In particular, never send ticket text, deliveries or past turns. */
  private activitySummary() {
    // Store.open() excludes cancelling tickets. Retain these until the original executor confirms shutdown.
    const tickets = this.inspection ? this.inspection.tickets(true) : [...this.store.tickets.open(), ...this.store.tickets.cancelling()]
    const { activity, ...queue } = this.readOnlyActivity(tickets)
    const active = this.activeRequests(), waiting = new Set(activity.runtime.waitingTasks.map(item => item.ticketId))
    const runningAssignments = tickets.filter(ticket => {
      const last = latestAssignment(ticket)
      if (ticket.cancellation || last?.report?.routerRelay?.pending || last?.execution?.disposition === 'active'
        || last?.execution?.disposition === 'queued') return true
      if (!waiting.has(ticket.id)) return !!ticket.undelivered.length || !!last && ticketStage(ticket).stage === 'working'
      if (!ticket.undelivered.length || ticket.delivery) return false
      // A launch that failed before delivery preserves its original inputs for explicit human retry.
      const retained = last?.report?.undeliveredAtFailure
      return !(last?.state === 'pending' && !last.startedAt && !last.deliveredAt && last.report?.state === 'failed'
        && retained?.length === ticket.undelivered.length && retained.every((id, index) => id === ticket.undelivered[index]))
    }).length
    const pending = (snapshot: DelegationSnapshot) => snapshot.status === 'pending' || snapshot.status === 'running'
      || Object.values(snapshot.receipts).includes('pending')
      || !!snapshot.awaitingWorker?.length && !(snapshot.status === 'failed' && snapshot.launchFailure)
    const outgoing = this.inspection ? this.inspection.outgoing() : this.delegated.list()
    const activeDelegations = outgoing.filter(row => row.stopped && row.snapshot?.executionStopped !== true
      || !row.finished && (!row.snapshot || pending(row.snapshot))).length +
      (this.inspection ? 0 : this.inbound.list().filter(pending).length)
    // Native shell invocations and jobs belong to the host. ProcessManager merges its live activity after this reply.
    return { instanceId: this.config.instanceId, pid: process.pid, executionHeld: this.executionHeld, active, ...queue,
      openTickets: tickets.length, waitingHuman: waiting.size, runningAssignments, activeDelegations,
      queuedTriggers: queue.pendingTriggers, activity: { work: activity.work } }
  }
  private readOnlyWorks() {
    // GatewayService.query registers new target tokens. Inspection needs only the durable links.
    const page = (this.inspection ? this.inspection.ledger : this.ledger)?.works('', 0, 21) ?? []
    return { items: page.slice(0, 20).map(({ workRef, title, ticketId }) => ({ workRef, title, ticketId })),
      nextCursor: page.length > 20 ? 20 : null }
  }
  state(options: { readOnly: true; summaryOnly: true }): Promise<ReturnType<ProcessRuntime['activitySummary']>>
  state(options?: { readOnly?: boolean; summaryOnly?: false }): Promise<ReturnType<ProcessRuntime['stateDetails']>>
  async state(options: z.input<typeof StateSchema> = {}) {
    const { readOnly, summaryOnly } = StateSchema.parse(options)
    await this.ready
    this.available(true)
    if (summaryOnly) return this.activitySummary()
    if (!this.executionHeld && !readOnly) await this.pump.tick()
    return this.stateDetails(this.executionHeld || !!readOnly)
  }
  private stateDetails(readOnly: boolean) {
    const held = this.inspection
    const store = held ? held.store : this.store, ledger = held ? held.ledger : this.ledger
    const health = { ...(!held && this.original.runtime.health), ...this.board.all }
    const delayed = !held && this.pump.delayedStopCount
    if (delayed) health['worker-stop'] = { state: 'error', detail: `${delayed} 条取消请求还没确认结果，已暂停相关工单的新命令，正在重试。` }
    const tickets = held ? held.tickets(false) : this.store.tickets.list()
    const execution = held?.execution ?? this.executionSettings()
    // A verification owner can only be root, with no upstream delegator.
    const delegations = held ? { incoming: [], outgoing: held.outgoing() } : { incoming: this.inbound.list(), outgoing: this.delegated.list() }
    return { instanceId: this.config.instanceId, organizationName: this.config.organizationName, brainName: this.config.brainName, pid: process.pid,
      ...(held && { executionHeld: true }),
      turns: (store?.keys(turns).map(name => store.get(name)!) ?? []).sort((a, b) => a.at.localeCompare(b.at)), tickets,
      ...(readOnly && this.readOnlyActivity(tickets)),
      works: readOnly ? this.readOnlyWorks() : this.gateway.query({ operation: 'search', query: '', cursor: 0, limit: 20 }),
      events: ledger?.eventPage(this.conversationId, 0, 50) ?? { items: [], nextCursor: 0 }, delegations,
      departmentWaits: held ? delegations.outgoing.flatMap(row => row.snapshot?.departmentWaits ?? [])
        : this.store.tickets.open().flatMap(ticket => this.original.departmentWaitsForTicket(ticket.id)),
      execution, health, active: this.activeRequests() }
  }
  private executionSettings() {
    const settings = this.store.settings()
    return { evalModel: settings.eval.model, workerModel: settings.executor.model, maxWorkers: settings.executor.maxWorkers,
      directory: executionRoot(settings, this.original.runtime.machine.stateDir) }
  }
  private queryArtifacts(ticket?: Ticket, workRef?: string): { artifacts: VerifiedArtifact[]; inheritedArtifactCount: number; artifactsPreserved?: boolean } {
    let grantUnavailable = false
    const projected = this.artifactProjection(ticket, workRef, () => { grantUnavailable = true })
    const endedConsumer = Boolean(ticket && this.host?.materialGrants && (!liveTicket(ticket) || latestAssignment(ticket)?.state === 'ended'))
    // Host consumer grants expire or freeze under pending stop fences; mark snapshot so OrganizationGateway keeps cached delegated deliverables.
    return grantUnavailable || endedConsumer && (!projected.artifacts?.length || this.delegated?.hasDelegatedArtifacts(ticket!.id))
      ? { ...projected, artifactsPreserved: true }
      : projected
  }
  private artifactProjection(ticket?: Ticket, workRef?: string, onGrantUnavailable?: () => void): { artifacts: VerifiedArtifact[]; inheritedArtifactCount: number } {
    const inherited = ticket ? this.original.predecessorArtifacts(ticket)
      : workRef ? this.original.predecessorArtifactsForWork(workRef) : []
    const own = ticket ? [
      ...this.taskFiles.links(this.config.instanceId, ticket.id).map(item => ({ ...item, instanceId: this.config.instanceId, ticketId: ticket.id })),
      ...this.delegated.artifacts(ticket.id, false, onGrantUnavailable),
    ] : []
    // The organization cache may show all artifacts but must never re-export
    // inherited ones as this ticket's own contribution to the next eight hops.
    const artifacts = [...new Map([...inherited, ...own].map(item => [item.url, item])).values()]
    return { artifacts, inheritedArtifactCount: inherited.length }
  }
  private async fenceChangedWork(result: ReturnType<GatewayService['submit']>) {
    if (!('commandId' in result) || !this.host.fenceWorkerStop && !this.host.revokeGithubDrafts) return
    const command = this.ledger.command(result.commandId)?.command
    if (!command?.target) return
    await Promise.all([
      command.operation === 'stop' ? this.pump.fenceStop(result.commandId) : undefined,
      this.host.revokeGithubDrafts?.({ ticketId: command.target.ticketId }),
    ])
  }
  private draftPermitRevision(permit: DraftPermit) {
    if (this.host.draftDeliveryProtocol !== 2 || this.lostHost) throw new Error('当前宿主未启用受管草稿发送。')
    const { hop, phase, operationId } = permit, binding = this.githubDraftBinding(hop)
    const ticket = this.store.tickets.get(hop.ticketId)!
    if (!binding.parent && (binding.operationId !== operationId || phase === 'push' && !binding.allowPush))
      throw new Error('当前集团授权不允许本次草稿操作。')
    const grant = !binding.parent ? this.gateway.draftGrant(hop.ticketId) : undefined
    return fingerprint([binding, grant, ticket.decisionId, ticket.inputs, this.store.get(KV.settings.revision)])
  }
  registerGithubDraftPermit(raw: unknown) {
    return registerDraftPermit(this.store, this.config.instanceId, raw, permit => this.draftPermitRevision(permit))
  }
  revokeGithubDraftPermit(raw: unknown) {
    const ack = revokeDraftAttempt(this.store, raw)
    return { ...ack, pending: draftWritePending(this.store, ack.operationId, ack.token) }
  }
  /** Each running owner attests its own incoming and outgoing assignments from the current Core records. */
  githubDraftBinding(raw: unknown) {
    return this.boundGithubDraft(raw, false)
  }
  githubDraftFileBinding(raw: unknown) {
    return this.boundGithubDraft(raw, true)
  }
  githubPriorBinding(raw: unknown) { return this.boundGithubDraft(raw, 'prior') }
  recordPriorDraft(raw: unknown) { return this.original.priorDrafts.record(raw, hop => this.githubPriorBinding(hop)) }
  priorReviewBinding(raw: unknown) {
    this.available()
    const proof = this.original.priorDrafts.check(PriorCheckRequest.parse(raw))
    if (!proof || this.original.capabilityDrain.frozen) throw new Error('本轮前序核验未获授权。')
    return { registration: proof.link.registration, revision: proof.link.revision, path: proof.verification.path }
  }
  async verifyPriorDraft(raw: unknown) {
    this.available()
    const { groupInstanceId, record } = z.object({ groupInstanceId: z.string().min(1).max(200),
      record: GithubDraftHistoryRegistrationSchema }).strict().parse(raw)
    if (record.ownerInstanceId !== this.config.instanceId || this.original.capabilityDrain.frozen ||
        githubDraftOperationId(groupInstanceId, record.workRef, record.repository, record.head, record.base) !== record.operationId)
      throw new Error('前序工单连接已改变。')
    return verifyPriorDraft({ store: this.store, commands: this.original.runtime.commands }, record)
  }
  private boundGithubDraft(raw: unknown, fileRead: boolean | 'prior') {
    this.available()
    const { request, ticketId, assignmentId, child } = GithubDraftHopSchema.parse(raw)
    const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'running' ||
      ticket.mandate.strength !== 'explicit' || this.original.capabilityDrain.frozen ||
      !(fileRead ? this.original.canReadDeliveredGithubFile(ticket) : this.original.canRequestGithubDraft(ticket)))
      throw new Error(fileRead ? 'The original ticket has no active read-capable assignment for file verification' :
        'The original ticket has no active write-capable assignment for draft delivery')
    if (child) {
      const binding = this.delegated.list().find(row => row.request.delegationId === child.delegationId)
      if (!binding || !this.delegated.remote(ticket, assignment) || binding.stopped || binding.finished || binding.handoff || binding.replacement ||
        child.parentInstanceId !== this.config.instanceId || child.parentTicketId !== ticketId ||
        child.parentAssignmentId !== assignmentId || child.parentDecisionId !== ticket.decisionId ||
        binding.request.parentTicketId !== ticketId || binding.request.parentAssignmentId !== assignmentId ||
        binding.request.parentDecisionId !== ticket.decisionId || binding.request.targetInstanceId !== child.childInstanceId ||
        (binding.snapshot?.ticketId && binding.snapshot.ticketId !== child.childTicketId))
        throw new Error('The parent no longer delegates this task to the requesting department')
    } else if (ticketId !== request.ticketId || assignmentId !== request.assignmentId || this.delegated.remote(ticket, assignment)) {
      throw new Error('Only the local worker currently carrying this delegated ticket can deliver its draft')
    }
    const inherited = this.inbound.forward(ticket, assignment)
    if (inherited) {
      const current = inherited.lineage.at(-1)!
      const { delegationId, parentInstanceId, parentTicketId, parentAssignmentId, parentDecisionId,
        childInstanceId, childTicketId, childAssignmentId, childDecisionId } = current
      if (!this.config.allowedParents?.includes(parentInstanceId)) throw new Error('The original parent relationship was removed')
      return { parent: GithubDraftLinkSchema.parse({ delegationId, parentInstanceId, parentTicketId, parentAssignmentId, parentDecisionId,
        childInstanceId, childTicketId, childAssignmentId, childDecisionId }) }
    }
    if (!child) throw new Error('A parent connection requires an admitted delegated ticket')
    if (fileRead === 'prior') {
      const link = this.original.priorDrafts.link(ticket)
      if (!link || link.current.repository.toLowerCase() !== request.repository.toLowerCase() ||
          link.current.head !== request.head || link.current.base !== request.base) throw new Error('本单没有对应前序核验授权。')
      return { operationId: link.registration.operationId, registration: link.registration, revision: link.revision }
    }
    if (fileRead) {
      const requirement = this.gateway.draftRequirement(ticketId)
      if (!requirement || requirement.ticketId !== ticketId || requirement.decisionId !== ticket.decisionId ||
          requirement.repository.toLowerCase() !== request.repository.toLowerCase() || requirement.head !== request.head || requirement.base !== request.base)
        throw new Error('本集团原单没有与文件核验相符的已授权交付。')
      const operationId = githubDraftOperationId(this.config.instanceId, requirement.workRef, request.repository, request.head, request.base)
      const registration = this.draftHistory.lookup(operationId)
      if (!registration || registration.operationId !== operationId || registration.ticketId !== ticketId || registration.workRef !== requirement.workRef ||
          registration.repository.toLowerCase() !== request.repository.toLowerCase() || registration.head !== request.head || registration.base !== request.base)
        throw new Error('本集团原单尚未登记指定仓库及分支的交付。')
      return { operationId, registration }
    }
    const grant = this.gateway.draftGrant(ticketId)
    if (grant.decisionId !== ticket.decisionId || grant.repository.toLowerCase() !== request.repository.toLowerCase() ||
      grant.head !== request.head || grant.base !== request.base || grant.draft !== true)
      throw new Error('The repository or branches do not match the user grant on the group ticket')
    return { operationId: githubDraftOperationId(this.config.instanceId, grant.workRef, request.repository, request.head, request.base),
      allowPush: grant.allowPush }
  }
  rememberGithubDraft(raw: unknown) {
    const { hop, ownerInstanceId, operationId } = z.object({ hop: GithubDraftHopSchema, ownerInstanceId: z.string().min(1),
      operationId: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(raw)
    const binding = this.githubDraftBinding(hop)
    if (binding.operationId !== operationId) throw new Error('The original order no longer authorizes this delivery')
    const { workRef } = this.gateway.draftGrant(hop.ticketId)
    const { ticketId: _worker, assignmentId: _assignment, ...candidate } = GithubDraftRequestSchema.parse(hop.request)
    this.draftHistory.remember({ ...candidate, operationId, ownerInstanceId, ticketId: hop.ticketId, workRef })
    return { registered: true }
  }
  githubDraftHistoryBinding(raw: unknown) {
    this.available()
    const { operationId } = z.object({ operationId: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(raw)
    return this.draftHistory.lookup(operationId) ?? null
  }
  async observeGithubDraftHistory(raw: unknown) {
    this.available()
    const { groupInstanceId, record } = z.object({ groupInstanceId: z.string().min(1),
      record: GithubDraftHistoryRegistrationSchema }).strict().parse(raw)
    if (record.ownerInstanceId !== this.config.instanceId ||
      githubDraftOperationId(groupInstanceId, record.workRef, record.repository, record.head, record.base) !== record.operationId)
      throw new Error('The recorded observation belongs to another original order or connection owner')
    return GithubDraftHistorySchema.parse(await reconcileIssuedDraft({ store: this.store, commands: this.original.runtime.commands }, record))
  }
  async readDeliveredGithubFile(raw: unknown) {
    this.available()
    const { groupInstanceId, registration, path } = DeliveredGithubFileOwnerRequestSchema.parse(raw)
    if (registration.ownerInstanceId !== this.config.instanceId ||
        githubDraftOperationId(groupInstanceId, registration.workRef, registration.repository, registration.head, registration.base) !== registration.operationId)
      throw new Error('文件读取指向其他原工单或连接所属方。')
    return readDeliveredGithubFile({ store: this.store, commands: this.original.runtime.commands }, registration, path)
  }
  async inspectGithubDraftBranches(raw: unknown) {
    this.available()
    const { branches, operationId, token } = z.object({ branches: GithubDraftBranchesSchema,
      operationId: z.string().regex(/^[a-f0-9]{64}$/), token: z.string().uuid() }).strict().parse(raw)
    return GithubDraftObservationSchema.parse(await inspectDraftBranches(this.original.runtime.commands, branches,
      { store: this.store, operationId, authorize: () => this.authorizeDraftPhase(token, 'inspect') }))
  }
  private async authorizeDraftPhase(token: string, phase: 'inspect' | 'create' | 'push', repositoryId?: number): Promise<void> {
    this.available()
    const managed = this.host.draftDeliveryProtocol === 2
    const admitted = await this.host.authorizeGithubDraft?.({ token, phase,
      ...(managed && phase === 'push' && !repositoryId && { checkOnly: true }), ...(managed && repositoryId && { repositoryId }) })
    if (!admitted?.authorized || managed && repositoryId && admitted.repositoryId !== repositoryId || this.original.capabilityDrain.frozen) throw new Error('The draft no longer has its original task authorization')
  }
  private draftOwner(token: string, protocol?: 1 | 2) {
    if (protocol && (this.host.draftDeliveryProtocol ?? 1) !== protocol) throw new Error('草稿发送协议不一致，已暂停写入。')
    const delivery = protocol === 2 ? { token, ownerInstanceId: this.config.instanceId,
      check: (request: import('./github-draft-owner.ts').RemoteDraftRequest, phase: DraftPermit['phase'], repositoryId: number) =>
        consumeDraftPermit(this.store, this.config.instanceId, token, request, phase, permit => this.draftPermitRevision(permit), repositoryId) } : undefined
    return { store: this.store, commands: this.original.runtime.commands, delivery,
      authorize: (_: unknown, phase: 'inspect' | 'create' | 'push', repositoryId?: number) => this.authorizeDraftPhase(token, phase, repositoryId) }
  }
  async prepareGithubDraftSeed(raw: unknown) {
    this.available()
    const { branches, operationId, token } = z.object({ branches: GithubDraftBranchesSchema, operationId: z.string().regex(/^[a-f0-9]{64}$/),
      token: z.string().uuid() }).strict().parse(raw)
    return GithubDraftSeedSchema.parse(await prepareDraftSeed(this.draftOwner(token), branches, operationId))
  }
  async exportGithubDraftCandidate(raw: unknown) {
    this.available()
    const { request, operationId } = z.object({ request: GithubDraftRequestSchema, operationId: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(raw)
    const check = () => { this.githubDraftBinding({ request, ticketId: request.ticketId, assignmentId: request.assignmentId }) }
    check()
    const ticket = this.store.tickets.get(request.ticketId)
    if (!ticket?.execution?.directory) throw new Error('The active development order has no original workspace')
    const proof = GithubDraftLocalProofSchema.parse(await this.original.githubDraftLocal.exportCandidate({ ...request, directory: ticket.execution.directory, check }))
    check()
    if (proof.operationId !== operationId) throw new Error('The committed objects belong to a different original order')
    return proof
  }
  async performLocalGithubDraft(raw: unknown, protocol: 1 | 2 = 1) {
    this.available()
    const { request, proof, operationId, token } = z.object({ request: GithubDraftRequestSchema, proof: GithubDraftLocalProofSchema,
      operationId: z.string().regex(/^[a-f0-9]{64}$/), token: z.string().uuid() }).strict().parse(raw)
    if (proof.operationId !== operationId) throw new Error('The verified local candidate belongs to a different original order')
    const { ticketId: _ticketId, assignmentId: _assignmentId, ...candidate } = request
    return GithubDraftReceiptSchema.parse(await deliverLocalDraft(this.draftOwner(token, protocol), { ...candidate, operationId }, proof))
  }
  /** Only called by the authenticated supervisor in the connection owner's process. */
  async performGithubDraft(raw: unknown, protocol: 1 | 2 = 1) {
    this.available()
    const { request, operationId, token } = z.object({ request: GithubDraftRequestSchema, operationId: z.string().regex(/^[a-f0-9]{64}$/),
      token: z.string().uuid() }).strict().parse(raw)
    const { ticketId: _ticketId, assignmentId: _assignmentId, ...candidate } = request
    return GithubDraftReceiptSchema.parse(await deliverRemoteDraft(this.draftOwner(token, protocol),
      { ...GithubDraftCandidateSchema.parse(candidate), operationId }))
  }
  /** Read-only proof of an active original delegation for the next dependent operation. */
  authorizeWorkerOperation(raw: unknown, observe?: (needed: () => boolean) => void) {
    this.available()
    const input = OperationAuthoritySchema.parse(raw)
    if (this.pump.workerStopPending(input.parent.ticketId, input.parent.decisionId)) throw new Error('Worker stop pending')
    return this.delegated.authorizeOperation(input, observe)
  }
  /** This proof comes from the original group ticket, never a delegated summary. */
  modelVerificationScope(raw: unknown) {
    this.available()
    return this.original.modelVerificationScope(raw)
  }
  /** Only the authenticated supervisor may query the full operation set for a bound edge. */
  authorizeWorkerScope(raw: unknown) {
    this.available()
    const input = OperationScopeSchema.parse(raw)
    if (this.pump.workerStopPending(input.parent.ticketId, input.parent.decisionId)) throw new Error('Worker stop pending')
    return this.delegated.authorizeScope(input)
  }
  /** Only the authenticated direct child can request a grant. Never an instruction from a model. */
  authorizePull(raw: unknown): Promise<{ authorized: true }> {
    this.available()
    return this.original.materialFetch.authorizePull(raw)
  }
  /** A bounded digest binds the whole producer group. No manifest is transported as an IPC payload. */
  authorizeArtifactBatch(raw: unknown): { authorized: true } {
    const { first, manifest } = ArtifactBatchGrantSchema.parse(raw)
    const group = this.artifactGrants(first).filter(item => item.instanceId === first.artifact.instanceId)
    if (manifestDigest(group) !== manifest) throw new Error('The authorized artifact batch changed')
    return { authorized: true }
  }
  /** The host checks this again for every transfer chunk; a model cannot supply an additional handoff grant. */
  authorizeArtifact(raw: unknown): { authorized: true } {
    this.artifactGrants(ArtifactWireTransferSchema.parse(raw))
    return { authorized: true }
  }
  private artifactGrants(input: ArtifactBatchGrant['first']) {
    const ticket = this.store.tickets.get(input.ticketId), assignment = ticket && latestAssignment(ticket)
    const authorized = !this.closed && !this.stopping && ticket && liveTicket(ticket) && assignment?.id === input.assignmentId
      && assignment.state !== 'ended' && this.original.capabilityDrain.resume(ticket)
    if (input.pull || (ticket && this.original.materialFetch.isPull(ticket))) {
      if (!authorized || !input.pull) throw new Error('A pull transfer requires an active material grant')
      return this.original.materialFetch.grants(input)
    }
    const grants = authorized ? this.original.handoffArtifacts(ticket, assignment) : []
    if (authorized && input.artifact.instanceId === this.config.instanceId && input.artifact.ticketId === ticket.id
      && this.taskFiles.isLegacyArtifact(ticket.id, input.artifact.version.path))
      throw new Error('Historical result has no verified version for handoff')
    if (!grants.some(item => artifactIdentity(item) === artifactIdentity(input.artifact)))
      throw new Error('Artifact has no authorized handoff in the current task assignment')
    return grants
  }
  /** Only fixed registered producer/task/assignment/version references are served; paths are derived under the producer root. */
  readArtifact(raw: unknown): ArtifactChunk {
    const input = ArtifactProducerReadSchema.parse(raw)
    if (input.artifact.instanceId !== this.config.instanceId) throw new Error('Artifact producer identity does not match this owner')
    return this.taskFiles.read(input)
  }
  /** Private host IPC carries only verification that this producer previously issued to that host. */
  readArtifactForHost(raw: unknown): ArtifactHostChunk {
    const { verification, ...input } = ArtifactProducerHostReadSchema.parse(raw)
    if (input.artifact.instanceId !== this.config.instanceId) throw new Error('Artifact producer identity does not match this owner')
    return this.taskFiles.readForHost(input, verification)
  }
  /** The host asks during the outbound submit itself. Never pump or accept a reconstructed model request. */
  authorizeResearch(raw: unknown): boolean {
    if (this.closed || this.stopping || this.config.instanceId !== 'root') return false
    const parsed = DelegationRequestSchema.safeParse(raw)
    if (!parsed.success) return false
    const request = parsed.data, source = request.taskContext?.source
    if (request.operation !== 'submit' || request.targetInstanceId !== 'development' || request.path.length !== 1
      || request.path[0] !== 'root' || !request.tools.includes('read') || request.taskContext?.researchSource
      || !source?.human || source.kind !== 'jarvis' || source.origin?.originalMessage !== source.text
      || !/^\[RSI-RESEARCH\/[a-f0-9]{64}\]/.test(source.text) || !/^\[RSI-SOURCE\/[a-f0-9]{64}\]$/m.test(source.text)) return false
    const row = this.delegated.list().find(item => item.request.delegationId === request.delegationId)
    if (!row?.submitAttempted || row.stopped || row.finished || fingerprint(row.request) !== fingerprint(request)) return false
    const ticket = this.store.tickets.get(request.parentTicketId), assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || ticket.decisionId !== request.parentDecisionId || ticket.origin.triggerId !== source.triggerId
      || assignment?.id !== request.parentAssignmentId || assignment.state === 'ended') return false
    const trigger = this.store.triggers.get(ticket.origin.triggerId)
    return !!trigger && fingerprint(delegationSourceOf(trigger)) === fingerprint(source)
  }
  inspectGithubSource(raw: unknown) {
    if (this.closed || this.stopping || this.original.capabilityDrain.frozen) return { state: 'unknown' }
    return inspectGithubSource(this.config, raw, this.store.db)
  }
  delegationHistoryIndex(raw: unknown) {
    this.available()
    const { target, query } = z.strictObject({ target: z.string().min(1).max(200), query: HistoryQuerySchema }).parse(raw)
    return this.delegated.historyIndex(target, query)
  }
  async delegation(envelope: DelegationEnvelope): Promise<DelegationSnapshot> {
    await this.ready
    this.available()
    const snapshot = await this.inbound.receive(envelope)
    return this.delegationResult(snapshot)
  }
  /** Admission readiness uses the original Core and maintenance owner, not process liveness alone. */
  async delegationReadiness(raw: unknown = {}): Promise<{ ready: boolean }> {
    z.object({}).strict().parse(raw)
    if (this.stopping || this.closed || this.executionHeld || this.options.managementOnly) return { ready: false }
    await this.ready
    return { ready: !this.stopping && !this.closed && this.original.delegationReady() }
  }
  private delegationResult(snapshot: DelegationSnapshot): DelegationSnapshot {
    const downstream = snapshot.ticketId ? this.delegated.results(snapshot.ticketId) : []
    const tree = currentDelegationTree(snapshot, downstream)
    const ticket = snapshot.ticketId ? this.store.tickets.get(snapshot.ticketId) : undefined
    const designApproval = this.original.designApprovalForTicket(ticket)
    const workerDecisions = this.original.workerDecisionsForTicket(ticket)
    const leaves = snapshot.ticketId ? verifiedCurrentLineages({ ...snapshot, ...tree }).map(path => path.at(-1)!) : []
    const decisionLineages = []
    if (snapshot.ticketId && workerDecisions.length) {
      const history = this.delegated.decisionLineages(snapshot.ticketId)
      const priorLocal = new Set(workerDecisions.filter(row => row.instanceId === this.config.instanceId
        && row.assignmentId !== snapshot.assignmentId).map(row => row.assignmentId))
      for (const id of priorLocal) decisionLineages.push([this.inbound.resultLink(snapshot.delegationId, id)])
      for (const path of history) {
        const leaf = path.at(-1)!
        if (!leaves.some(item => item.childInstanceId === leaf.childInstanceId && item.childTicketId === leaf.childTicketId
          && item.childAssignmentId === leaf.childAssignmentId))
          decisionLineages.push([this.inbound.resultLink(snapshot.delegationId, path[0]!.parentAssignmentId), ...path])
      }
    }
    const producerLineages: DelegationLink[][] = []
    if (snapshot.ticketId && ticket) {
      for (const item of ticket.assignments) {
        if (item.id === snapshot.assignmentId || item.endedReason !== 'continuedAfterReview'
          || this.delegated.remote(ticket, item)) continue
        const review = item.resultReviews?.at(-1)
        if (!review || review.evidenceRef !== key('local-result', item.id, 'ready', review.summary, '')
          || item.report?.state === 'blocked' || item.report?.state === 'failed') continue
        producerLineages.push([this.inbound.resultLink(snapshot.delegationId, item.id)])
      }
      for (const path of this.delegated.producerLineages(snapshot.ticketId)) {
        const leaf = path.at(-1)!
        if (!leaves.some(item => item.childInstanceId === leaf.childInstanceId && item.childTicketId === leaf.childTicketId
          && item.childAssignmentId === leaf.childAssignmentId))
          producerLineages.push([this.inbound.resultLink(snapshot.delegationId, path[0]!.parentAssignmentId), ...path])
      }
    }
    const paths = snapshot.ticketId ? this.delegated.artifactLineages(snapshot.ticketId).map(path =>
      [this.inbound.resultLink(snapshot.delegationId, path[0]!.parentAssignmentId), ...path]) : []
    const receipt = snapshot.ticketId && snapshot.assignmentId && this.original.githubDraftReceipt(snapshot.ticketId, snapshot.assignmentId)
    const file = snapshot.ticketId && snapshot.assignmentId && this.original.githubDraftFileVerification(snapshot.ticketId, snapshot.assignmentId)
    return { ...snapshot, artifacts: this.artifactProjection(ticket).artifacts, ...(receipt && { githubDraftReceipt: receipt }),
      ...(file && { githubDraftFileVerification: file }),
      ...(snapshot.ticketId ? { departmentWaits: this.original.departmentWaitsForTicket(snapshot.ticketId) } : {}),
      ...tree, ...(designApproval && { designApproval }), ...(workerDecisions.length ? { workerDecisions } : {}), ...(decisionLineages.length ? { decisionLineages } : {}),
      ...(producerLineages.length ? { producerLineages } : {}),
      ...(paths.length ? { artifactLineages: paths } : {}) }
  }
  async fenceMissingDelegation(envelope: DelegationEnvelope): Promise<DelegationSnapshot> {
    await this.ready
    if (!this.options.managementOnly || this.closed || this.stopping) throw new Error('Missing offline admission owner')
    return this.inbound.fenceMissing(envelope)
  }
  /** Private lifecycle-only control; it cannot submit, append, answer or resume work. */
  async lifecycleDelegation(envelope: DelegationEnvelope): Promise<DelegationSnapshot> {
    await this.ready
    if (!['query', 'stop'].includes(envelope.request.operation) || this.closed) throw new Error('Lifecycle delegation permits bound query and stop only')
    const snapshot = await this.inbound.receiveLifecycle(envelope)
    if (envelope.request.operation !== 'stop') return this.delegationResult(snapshot)
    const ticket = snapshot.ticketId && this.store.tickets.get(snapshot.ticketId)
    if (!['stopped', 'completed', 'missing'].includes(snapshot.status) && !(ticket && ticket.cancellation)) return this.delegationResult(snapshot)
    await this.inbound.idle(envelope.request.delegationId)
    if (snapshot.ticketId) {
      await this.delegated.shutdown(snapshot.ticketId)
      await this.stopNativeTicket(snapshot.ticketId)
      this.engine.confirmCancellation(snapshot.ticketId)
    }
    await this.options.native.sessions.flush()
    const verified = await this.inbound.receiveLifecycle({ ...envelope, request: { ...envelope.request, operation: 'query' } })
    return { ...this.delegationResult(verified), executionStopped: true }
  }
  private async stopNativeTicket(ticketId: string): Promise<void> {
    const sessionId = `worker-${ticketId}`
    if (this.options.managementOnly) {
      await this.options.native.executor.stopBackground(sessionId, 'Owning parent organization stopped', false)
    }
    if (!this.options.managementOnly) {
      const loaded = this.options.native.executor.current(sessionId)
      if (loaded) await this.options.native.executor.cancel(sessionId, false)
      // Persisted Session ownership outlives an in-memory Agent. Its background
      // jobs must still be stopped and verified by the native owner port.
      await this.options.native.executor.stopBackground(sessionId, 'Owning parent organization stopped', false)
      if (loaded) {
        await this.options.native.executor.whenIdle(sessionId)
        const quiet = await this.options.native.executor.untilQuiet(sessionId, AbortSignal.timeout(1000))
        const remaining = await this.options.native.executor.runningJobs(sessionId)
        if (!quiet || remaining.length || this.options.native.executor.current(sessionId)?.status !== 'idle') throw new Error('Bound child native execution cleanup has not completed')
      }
    }
    await this.options.native.sessions.flush()
  }
  private async drainDelegationsInternal(preserveDepartmentWaits = false): Promise<void> {
    await this.original.beginShutdown()
    if (!preserveDepartmentWaits) for (const ticket of this.store.tickets.open()) {
      const assignment = latestAssignment(ticket)
      // A manual stop also owns a pending admission without an outbound row yet.
      if (this.original.retries.pending(ticket) || assignment && this.original.runtime.effects.pending('delegationAdmission', assignment.id))
        this.engine.stopTicket(ticket.id, 'Owning organization runtime stopped.')
    }
    await this.delegated.shutdown(undefined, preserveDepartmentWaits
      ? ticket => this.original.retries.pending(ticket) || this.original.departmentWaitsForTicket(ticket.id).length > 0 : undefined)
    for (const ticket of this.store.tickets.cancelling()) {
      await this.stopNativeTicket(ticket.id)
      this.engine.confirmCancellation(ticket.id)
    }
  }
  /** A stopped management owner can finish persisted controls without starting Sources, Router or Workers. */
  async drainDelegations(raw: unknown = {}): Promise<void> {
    const { preserveDepartmentWaits, suspendInFlight } = z.object({
      preserveDepartmentWaits: z.boolean().optional(),
      suspendInFlight: z.boolean().optional(),
    }).strict().parse(raw)
    await this.ready
    if (suspendInFlight || this.executionHeld) return
    await this.drainDelegationsInternal(preserveDepartmentWaits)
  }
  /** Installs or releases the durable owner admission fence before reporting activity. */
  async capabilitiesHold(raw: unknown) {
    await this.ready
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    const input = CapabilityHoldSchema.extend({ held: z.boolean() }).parse(raw)
    this.original.capabilityDrain.set(input)
    return this.capabilitiesActivity()
  }
  /** Observes the real Engine, original executor and active foreground/preparation requests. */
  async capabilitiesActivity(raw: unknown = {}) {
    await this.ready
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    const input = z.object({ operationId: z.string().min(1).max(200).optional() }).strict().parse(raw)
    if (input.operationId && this.original.capabilityDrain.operationId !== input.operationId) throw new Error('Worker capability operation does not own the admission hold')
    return this.capabilitySnapshot()
  }
  private capabilitySnapshot() {
    const extra: CapabilityTask[] = [...this.active.values()].map(request => ({
      id: `conversation:${request.sessionKey}:${request.requestId}`, kind: request.delegationId ? 'delegation' : 'conversation',
      title: request.origin?.text ?? request.text.slice(0, 200), status: request.cancelRequested ? 'stopping' : 'running',
      sessionId: request.sessionKey, ...(request.delegationId ? { delegationId: request.delegationId } : {}), reasons: ['active_request'] }))
    for (const row of this.delegated.list()) {
      if (!row.stopped || row.finished) continue
      const ticket = this.store.tickets.get(row.request.parentTicketId)
      extra.push({ id: `ticket:${row.request.parentTicketId}:${row.request.parentAssignmentId}`, kind: 'ticket',
        title: ticket?.title ?? row.request.text ?? 'Delegated task', ticketId: row.request.parentTicketId,
        assignmentId: row.request.parentAssignmentId, status: 'stopping', reasons: ['delegation_stop_pending'] })
    }
    return this.original.capabilityDrain.snapshot(this.config.instanceId, extra)
  }
  /** Hold admission across the final owner-side idle check. No history crosses IPC. */
  async prepareIdle(raw: unknown) {
    await this.ready
    this.available()
    const { operationId } = z.object({ operationId: z.string().min(1).max(200) }).strict().parse(raw)
    const busy = () => this.capabilitySnapshot().busy || this.store.tickets.open().length > 0
      || this.store.tickets.cancelling().length > 0 || this.store.threads.active().length > 0
      || this.delegated.list().some(row => !row.finished)
      || this.inbound.activity().some(row => !['completed', 'stopped', 'failed'].includes(row.status))
    if (busy()) return { prepared: false }
    try {
      await this.original.freezeTopology(operationId)
      if (!busy()) return { prepared: true }
      this.original.capabilityDrain.releaseTopology(operationId)
      return { prepared: false }
    } catch (error) {
      try { this.original.capabilityDrain.releaseTopology(operationId) } catch { /* Another operation owns the fence. */ }
      throw error
    }
  }
  /** Unlike Worker maintenance, a graph move must also wait for parked business tickets. */
  private topologySnapshot() {
    const activity = this.capabilitySnapshot(), tasks = [...activity.tasks, ...activity.waitingTasks]
    for (const sessionId of this.original.runtime.sessions.activeRouterSessions()) {
      if (!tasks.some(task => task.sessionId === sessionId)) tasks.push({ id: 'route:' + sessionId, kind: 'assessment',
        title: '正在分派任务', status: 'running', sessionId, reasons: ['router_active'] })
    }
    for (const row of this.delegated.list()) {
      if (!row.stopped || row.snapshot?.executionStopped === true) continue
      const id = `ticket:${row.request.parentTicketId}:${row.request.parentAssignmentId}`
      if (!tasks.some(task => task.id === id)) tasks.push({ id, kind: 'ticket', title: 'Delegated task cleanup is not confirmed',
        ticketId: row.request.parentTicketId, assignmentId: row.request.parentAssignmentId,
        status: 'stopping', reasons: ['delegation_stop_pending'] })
    }
    for (const row of this.inbound.activity()) {
      if (row.phase === 'stopped' || ['completed', 'stopped'].includes(row.status) || row.ticketId) continue
      if (!tasks.some(task => task.delegationId === row.id)) tasks.push({ id: `delegation:${row.id}`, kind: 'delegation',
        title: row.title, delegationId: row.id, status: row.phase, reasons: ['unfinished_delegation'] })
    }
    for (const thread of this.store.threads.active()) for (const id of thread.pending) {
      if (tasks.some(task => task.triggerId === id)) continue
      const trigger = this.store.triggers.get(id)
      tasks.push({ id: `pending:${id}`, kind: 'assessment', title: trigger?.text.slice(0, 200) ?? 'Pending task',
        triggerId: id, status: 'queued', reasons: ['pending_admission'] })
    }
    return { instanceId: this.config.instanceId, busy: tasks.length > 0, tasks }
  }
  /** Private host IPC: observe unfinished work without disturbing an active owner. */
  async topologyActivity() {
    await this.ready
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    return this.topologySnapshot()
  }
  private verifyParentRevision(operationId: string) {
    const freeze = this.reparentFreeze
    if (freeze?.operationId !== operationId) throw new Error('Organization topology freeze changed')
    // A tentative configuration can already point at the new parent. Until the atomic commit
    // (including a compensating configure), the saved tree must still be the one we froze.
    const topologyRevision = this.readRoleContext('internal_delegation', 'none', new Set(), freeze.allowedParents)?.topologyRevision
    const pending = this.original.capabilityDrain.hasInFlightSlotsOrRouteJobs()
    if (freeze.topologyRevision !== topologyRevision || pending) throw new Error('Organization topology or pending work changed during the move')
  }
  async topologyPrepare(raw: unknown) {
    await this.ready
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    const { operationId } = z.object({ operationId: z.string().min(1).max(200) }).strict().parse(raw)
    const before = this.topologySnapshot()
    if (before.busy) return { ...before, prepared: false }
    if (this.reparentFreeze && this.reparentFreeze.operationId !== operationId) throw new Error('Another operation owns the topology freeze')
    this.reparentFreeze ??= { operationId, allowedParents: [...this.config.allowedParents ?? []],
      topologyRevision: this.readRoleContext('internal_delegation', 'none')?.topologyRevision }
    try {
      await this.original.freezeTopology(operationId)
      this.verifyParentRevision(operationId)
      return { ...this.topologySnapshot(), prepared: true }
    } catch (error) {
      if (this.reparentFreeze?.operationId === operationId) this.reparentFreeze = undefined
      try { this.original.capabilityDrain.releaseTopology(operationId) } catch { /* Keep another maintenance owner's fence intact. */ }
      throw error
    }
  }
  /** Private host IPC: update only the graph while all original work is fenced and drained. */
  async topologyConfigure(raw: unknown) {
    await this.ready
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    const ids = z.array(z.string().min(1).max(200)).refine(value => new Set(value).size === value.length)
    const input = z.object({ operationId: z.string().min(1).max(200), allowedParents: ids,
      delegationTargets: z.array(CapabilitySchema).refine(value => new Set(value.map(target => target.instanceId)).size === value.length),
      delegationLimits: z.array(z.object({ sourceInstanceId: z.string().min(1).max(200), tools: z.array(WorkerToolSchema) }).strict()) }).strict().parse(raw)
    this.original.capabilityDrain.authorizeTopology(input.operationId)
    this.verifyParentRevision(input.operationId)
    if (this.topologySnapshot().busy) throw new Error('Organization topology must wait for unfinished work')
    this.original.configureTopology(input)
    return { configured: true, instanceId: this.config.instanceId }
  }
  async topologyRelease(raw: unknown) {
    await this.ready
    const { operationId } = z.object({ operationId: z.string().min(1).max(200) }).strict().parse(raw)
    this.original.capabilityDrain.releaseTopology(operationId)
    if (this.reparentFreeze?.operationId === operationId) this.reparentFreeze = undefined
    return { released: true, instanceId: this.config.instanceId }
  }
  async capabilitiesFreeze(raw: unknown) {
    await this.ready
    this.available()
    const { operationId } = z.object({ operationId: z.string().min(1).max(200) }).strict().parse(raw)
    this.original.capabilityDrain.freeze(operationId)
    return this.capabilitySnapshot()
  }
  /** Private host IPC only: update Worker policy in place while preserving original task and Session owners. */
  async capabilitiesConfigure(raw: unknown) {
    await this.ready
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    const input = z.object({ operationId: z.string().min(1).max(200), workerTools: z.array(WorkerToolSchema),
      workerSkills: WorkerSkillsSchema, delegationTargets: z.array(CapabilitySchema),
      delegationLimits: z.array(z.object({ sourceInstanceId: z.string().min(1).max(200), tools: z.array(WorkerToolSchema) }).strict()) }).strict().parse(raw)
    this.original.capabilityDrain.authorizeConfiguration(input.operationId)
    await this.original.prepareCapabilityConfiguration(input.delegationTargets)
    if (this.stopping || this.closed) throw new Error('Business runtime is stopping')
    this.original.capabilityDrain.authorizeConfiguration(input.operationId)
    // A management-only owner has no Sessions, Sources or effects running. The
    // host verified its stopped native owner before opening this Store; durable
    // pending tickets/effects can be preserved and tightened without executing.
    if (this.capabilitySnapshot().busy && !this.options.managementOnly) throw new Error('Worker capability configuration requires all active execution to drain')
    // Keep validation, grant tightening and policy replacement in one turn;
    // frozen execution cannot enter between the observation and the change.
    this.original.configureCapabilities(input)
    return { configured: true, instanceId: this.config.instanceId }
  }
  /** Stops only identities present in the confirmed frozen manifest, through original domain operations. */
  async capabilitiesStop(raw: unknown) {
    await this.ready
    this.available()
    const { operationId, fingerprint } = z.object({ operationId: z.string().min(1).max(200), fingerprint: z.string().min(1) }).strict().parse(raw)
    const current = this.capabilitySnapshot(), confirmed = this.original.capabilityDrain.confirmed(operationId, fingerprint, current.tasks)
    const active = new Set(current.tasks.map(task => task.id))
    const tasks = confirmed.filter(task => active.has(task.id))
    // No await between validation and domain stops: a new admission cannot enter the confirmed set.
    for (const task of tasks) {
      if (task.kind === 'assessment' && task.triggerId)
        this.engine.cancelAssessment(task.triggerId, 'Stopped to apply the confirmed Worker capability change.', task.evalId)
      if (task.ticketId) {
        const ticket = this.store.tickets.get(task.ticketId)
        if (ticket && liveTicket(ticket) && latestAssignment(ticket)?.id === task.assignmentId)
          this.engine.stopTicket(ticket.id, 'Stopped to apply the confirmed Worker capability change.')
      }
    }
    const cancellations: Promise<unknown>[] = []
    const sessions = new Set(tasks.filter(task => task.kind === 'assessment').flatMap(task => task.sessionId ? [task.sessionId] : []))
    for (const sessionId of sessions) cancellations.push(this.options.native.executor.cancel(sessionId, false))
    for (const task of tasks) {
      if (task.kind !== 'conversation' && task.kind !== 'delegation' || !task.sessionId) continue
      const request = this.active.get(task.sessionId)
      if (request && task.id === `conversation:${request.sessionKey}:${request.requestId}`) {
        request.cancelRequested = true
        cancellations.push(this.host.cancel({ sessionKey: request.sessionKey, requestId: request.requestId }))
      }
    }
    const incomingIds = [...new Set(tasks.flatMap(task => task.delegationId ? [task.delegationId] : []))]
    cancellations.push(this.inbound.stop(incomingIds, operationId))
    const results = await Promise.allSettled(cancellations)
    const failed = results.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    await this.tick()
    return this.capabilitySnapshot()
  }
  close(raw: unknown = {}): Promise<void> {
    const { preserveDepartmentWaits, suspendInFlight } = z.object({
      preserveDepartmentWaits: z.boolean().optional(),
      suspendInFlight: z.boolean().optional(),
    }).strict().parse(raw)
    return this.closing ??= this.shutdown(preserveDepartmentWaits, suspendInFlight).catch(error => { this.closing = undefined; throw error })
  }
  /** The authenticated IPC owner vanished. Keep pending preparations and in-flight tickets intact for recovery. */
  hostDisconnected(): Promise<void> {
    if (this.closing) return this.closing
    this.lostHost = !this.stopping && !this.original?.shuttingDown
    return this.close({ preserveDepartmentWaits: true, suspendInFlight: this.lostHost })
  }
  private async shutdown(preserveDepartmentWaits = false, suspendInFlight = false): Promise<void> {
    this.suspending = suspendInFlight
    this.stopping = true; clearInterval(this.timer)
    if (!this.original) {
      this.inspection?.close()
      this.inspection = undefined
      this.closed = true
      return
    }
    const preparations = this.inbound.close(invocation => {
      const active = this.active.get(invocation.sessionKey)
      // A receipt lookup has no fresh model turn to suspend. Reopening must
      // continue reconciling its old invocation without renewing its deadline.
      if (active?.cancelRequested || !this.lostHost && !(suspendInFlight && (!active || active.checkingReceipt))) return false
      const name = requests(key(invocation.sessionKey, invocation.requestId)), saved = this.store.get(name)
      if (saved?.role !== 'jarvis' || !sameInvocation(saved, invocation)) return false
      if (saved.status === 'running') this.disconnectedPreparations.add(name)
      return true
    }, suspendInFlight)
    this.draftHistory.close()
    await Promise.all([this.original.beginShutdown(),
      Promise.allSettled([...this.active.values()].map(request => this.host.cancel({ sessionKey: request.sessionKey })))])
    await preparations
    await this.ticking?.catch(error => {
      // Wait for any in-flight background tick to settle before closing Store,
      // without letting a shutdown-fenced background RPC abort close().
      // Explicit non-suspend shutdown still runs drainDelegationsInternal() below.
      this.pumpHealth.set({ state: 'error', detail: fault(error) })
    })
    await this.ready.catch(() => {})
    if (!this.options.managementOnly && !suspendInFlight) await this.drainDelegationsInternal(preserveDepartmentWaits)
    await this.original.close(); this.closed = true
  }

}
export { verifiedDelegationArtifacts } from './delegation-contract.ts'

/** Read-only check verifying an instance's saved prompt revision can assemble its startup coordinator (and optional worker) prompts cleanly without writing SQLite. */
export function checkStoredStartupPrompts(stateDir: string, selectedSkills: readonly string[] = [],
  { includeWorker = false }: { includeWorker?: boolean } = {}) {
  const file = join(stateDir, 'orchestrator.sqlite')
  const db = verificationDatabase(file)
  if (!db) return { ok: true, revision: 0 }
  try {
    const kv = new Map(db.prepare('SELECT key, value FROM kv').all().map(row => [String(row.key), String(row.value)]))
    const get = (key: string) => { const raw = kv.get(key); return raw === undefined ? undefined : JSON.parse(raw) }
    const store = {
      get,
      set() { throw new Error('Read-only store') },
      delete() { throw new Error('Read-only store') },
      atomic: <T>(fn: () => T) => fn(),
      committedVersions: () => undefined,
      settings: () => {
        const rev = get(KV.settings.revision)
        const ver = typeof rev === 'number' ? get(KV.settings.version(rev)) as { settings?: unknown } | undefined : undefined
        return SettingsSchema.parse(ver?.settings ?? {})
      },
    } as unknown as Store
    const prompts = new Prompts(store, () => 200_000, () => [], () => false)
    const version = prompts.current()
    const roles = selectedRoleSkills(selectedSkills)
    const orchestratorSkill = roles.has('sj-coordinator') ? 'sj-coordinator' as const
      : roles.has('sj-requirements') ? 'sj-requirements' as const : undefined
    const orchestratorContext = { channelProfile: 'standalone' as const, repoRole: 'none' as const,
      ...(orchestratorSkill ? { roleSkill: orchestratorSkill } : {}) }
    prompts.compose(version.config, 'orchestrator', undefined, orchestratorContext)
    prompts.skills(version.config, orchestratorContext)
    if (includeWorker) {
      const qa = roles.has('sj-qa-verifier'), audit = roles.has('sj-quality-reviewer')
      const workerRepoRole = !roles.has('sj-requirements') && qa !== audit ? 'read-verify' as const : 'none' as const
      const workerSkill = roles.has('sj-requirements') ? 'sj-requirements' as const
        : qa !== audit ? (qa ? 'sj-qa-verifier' as const : 'sj-quality-reviewer' as const)
        : roles.has('sj-coordinator') && roles.size === 1 ? 'sj-coordinator' as const : undefined
      const workerContext = { channelProfile: 'standalone' as const, repoRole: workerRepoRole,
        ...(workerSkill ? { roleSkill: workerSkill } : {}) }
      prompts.compose(version.config, 'worker', undefined, workerContext)
      prompts.skills(version.config, workerContext)
    }
    return { ok: true, revision: version.revision }
  } finally {
    db.close()
  }
}

export * from '../core/delegated-work.ts'
export { ScopedRouter } from '../app/scoped-router.ts'
export { delegationAuthority } from './delegation-ingress.ts'
export { recoverPlanningHandoff } from './recover-planning-handoff.ts'
