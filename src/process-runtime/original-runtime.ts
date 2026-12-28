/** Composition of the original complete application in an independent organization owner. */
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { workerDecisionHistory } from '../app/worker-decisions.ts'
import { Runtime } from '../app/runtime.ts'
import { replyCapability } from '../app/cards.ts'
import { tool } from '../app/tools/tool.ts'
import { retryRelay } from '../core/router-recovery.ts'
import { key, latestAssignment, liveTicket, reviewGrantSet, reviewRecovering, type Assignment, type ResultRework, type Ticket, type TicketInput, type Trigger } from '../core/index.ts'
import type { RuntimeNativePorts } from '../app/runtime-ports.ts'
import type { Machine } from '../deployment.ts'
import type { StartupObserver } from '../setup.ts'
import { family, KV } from '../kv.ts'
import { LIMITS } from '../limits.ts'
import { SettingsSchema } from '../policy.ts'
import { GatewayLedger } from '../jarvis-gateway/ledger.ts'
import { GatewayService } from '../jarvis-gateway/service.ts'
import { GatewayPump } from '../jarvis-gateway/pump.ts'
import { jarvisKind, SourceBackend } from '../jarvis-gateway/source.ts'
import * as github from '../sources/github.ts'
import * as feishu from '../sources/feishu.ts'
import { delegationScanVersion, InboundDelegations, type DelegationLimit, type PreparationHost } from './delegation-ingress.ts'
import { localLinks, localLinkText, reviewView } from './delegation-history.ts'
import { DelegationExecutor } from './delegation-executor.ts'
import { CapabilitySchema, DelegationCatalogSchema, GithubDraftFileVerificationSchema, verifiedDepartmentWaits, verifiedGithubDraftReceipt, verifiedGithubDraftFileCheck, type GithubDraftFileVerification, type Capability, type VerifiedArtifact } from './delegation-contract.ts'
import { deliveredGithubFileTool, DeliveredGithubFileSchema } from './github-draft-file.ts'
import { EngineConfigSchema, normalizeEngineConfig } from './engine-config.ts'
import { initializeOriginalConfiguration } from './original-config.ts'
import { COPY_SEED_FAILED_FILE, consumeCopySeed, reapplyCopySeed } from './copy-seed.ts'
import { researchReceipts, verifyAppliedRepair, type ResearchReceipt, type ResearchRejection } from './research-receipt.ts'
import { verifyResearchCandidate, type ResearchRepair } from './research-verification.ts'
import { ResearchDraftSearches } from './research-draft-worker.ts'
import { handoffTicket, receiveHandoff } from './handoff.ts'
import { GithubSourceFact } from './github-source-inspection.ts'
import { TaskMaterialBundleSchema, TaskMaterialRequirementSchema, taskRequirementsForTarget, type TaskMaterialBindingInput, type TaskMaterialBundle } from './task-materials.ts'
import { TaskFiles, type ArtifactInput } from './task-files.ts'
import { ArtifactReferenceSchema, artifactIdentity, type ArtifactReference } from './artifact-contract.ts'
import { effectiveWorkerTools, WorkerSkillsSchema, WorkerToolSchema } from './worker-capabilities.ts'
import { CapabilityDrain, type CapabilityHold } from './capability-drain.ts'
import type { ProcessHost, ProcessRuntimeConfig } from './runtime.ts'
import { executionRoot } from '../app/execution-environment.ts'
import { DepartmentWaits } from './department-waits.ts'
import { ExplicitRetries } from './explicit-retries.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { BusinessVerification } from './business-verification.ts'
import { approvedModelStep, delegatedModelPlans, modelVerificationTool, VerificationSelection } from './model-verification.ts'
import { isPullTicket, pinPull, pullOrigin, pullRule } from './pull-policy.ts'
import { MaterialFetch } from './material-fetch.ts'
import { checkWorkerOperation, hasOperationGrant } from './material-checks.ts'
import { ParentRepository, repositoryOperation } from './parent-repository.ts'
import { GithubDraftWorker, githubDraftSummary } from './github-draft-worker.ts'
import { GithubDraftLocal, quoteDraftFileData } from './github-draft-local.ts'
import { PriorDraftChecks } from './github-draft-prior.ts'
import { GithubDraftBranchesSchema, GithubDraftReceiptSchema, githubDraftOperationId } from './github-draft-contract.ts'

/** Search needs both its own native capability and the same exact-file authorization as read.
 * Sessions deliberately rejects directory grants. Pass it one canonical file at a time. */
function withMaterialSearch(native: RuntimeNativePorts): RuntimeNativePorts {
  const { sessions } = native
  return { ...native, bindStore: native.bindStore?.bind(native), sessions: { ...sessions,
    install: callbacks => sessions.install({ ...callbacks, authorize(id, op, tool, file, assignment) {
      if (op !== 'tool' || (tool !== 'glob' && tool !== 'grep') || file?.materialPath === undefined)
        return callbacks.authorize(id, op, tool, file, assignment)
      const search = { assignmentId: file.assignmentId, nativeFileAccess: file.nativeFileAccess }
      return Promise.resolve(callbacks.authorize(id, op, tool, search, assignment)).then(async () => {
        const permission = await callbacks.authorize(id, op, 'read', file, assignment)
        await callbacks.authorize(id, op, tool, search, assignment)
        return permission
      })
    } }),
  } }
}

const absolute = z.string().refine(isAbsolute)
const machineDefaults = z.object({
  promptMaxChars: z.number().int().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max),
  admissionContextMaxPages: z.number().int().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max),
  admissionContextTimeoutMs: z.number().int().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max),
}).strict()
export const OriginalAdoptionSchema = z.object({
  version: z.literal(1), instanceId: z.string().min(1),
  identity: z.object({ deploymentId: z.string().min(1), principalId: z.string().min(1) }).strict(),
  masterId: z.string().min(1), sessions: z.array(z.object({ sessionId: z.string().min(1), role: z.enum(['orchestrator', 'worker']),
    ticketId: z.string().min(1).optional(), cwd: absolute }).strict()),
  sourcePaths: z.object({ core: absolute, gateway: absolute, stateDir: absolute }).strict(),
  sourceHashes: z.object({ core: z.string().regex(/^[a-f0-9]{64}$/), gateway: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  completedAt: z.string().min(1), journalPath: absolute,
  machineDefaults,
  legacyDefaults: z.object({ engine: EngineConfigSchema, source: z.object({ reference: z.string().min(1), revision: z.number().int().nonnegative().optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict() }).strict().optional(),
}).strict()
export type OriginalAdoption = z.infer<typeof OriginalAdoptionSchema>
export interface ProcessRuntimeOptions {
  native: RuntimeNativePorts; managementOnly?: boolean; adoption?: OriginalAdoption;
  /** Restarts only this business owner after the original settings service schedules it. */
  restart?(): void;
  /** Installed from durable host coordination before original Sources or effects can admit work. */
  capabilityHold?: CapabilityHold;
  /** Rebuild current admission from the host's committed graph after any interrupted move. */
  delegationLimits?: DelegationLimit[];
  /** Stage-only observation of the original setup and native Session initialization. */
  startup?: StartupObserver;
}
const WorkerCapabilityBindingSchema = z.object({ version: z.union([z.literal(1), z.literal(2)]), tools: z.array(WorkerToolSchema), skills: WorkerSkillsSchema }).strict()
const workerCapabilities = family<z.infer<typeof WorkerCapabilityBindingSchema>, [string]>('process-runtime:worker-capabilities:')
type ResearchFailure = ResearchRejection & {
  sourceDigest: string; testDigest: string; failedComparison?: string; pendingOperation?: string; appliedIdentity?: string
  pendingReady?: { operation: string; summary: string; artifacts: ArtifactInput[]; reportAt?: string; deliveredAt?: string }
}
const researchFailures = family<ResearchFailure[]>('process-runtime:research-failures:')
const researchSummary = (receipt: ResearchReceipt) => 'RSI-VERIFY/metrics-v1 ' + JSON.stringify(receipt)
const localRetryStops = family<{ operationId: string; decisionId: string }, [string]>('process-runtime:local-retry-stop:')
const localHandoffs = family<{ reviewId: string; evidenceRef: string }, [string]>('process-runtime:local-handoff:')
const InspectionSchema = z.object({
  instanceId: z.string().max(200), tools: z.array(WorkerToolSchema), lifecycle: z.enum(['running', 'cold', 'forbidden', 'unknown']),
  parent_repository: z.discriminatedUnion('state', [
    z.object({ state: z.literal('single_commit'), revision: z.number().int().nonnegative(), repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/).max(300), commit: z.string().regex(/^[\da-f]{40}$/) }).strict(),
    z.object({ state: z.literal('missing'), revision: z.number().int().nonnegative() }).strict(),
    z.object({ state: z.enum(['forbidden', 'unknown']) }).strict(),
  ]), github_source: GithubSourceFact.optional(), dual_checkout: z.literal('unverified'), ci_logs: z.literal('unverified'),
}).strict()
type Inspection = z.infer<typeof InspectionSchema>
/** In-memory wrapper retaining when the authenticated host inspection was sampled. */
type ReadinessObservation = Inspection & { observedAtMs: number }
const inspectionRecords = family<{ at: number; facts: Inspection[] }, [string]>('process-runtime:inspection:')
const reviewCards = family<{ ticketId: string; body: string }, [string]>('process-runtime:review-card:')
const readinessRule = 'Separate the requested endpoint, evidence, dependencies and stop conditions. Cold wake is not access. A parent selection supplies at most one read-only object. Before independent verification requiring base/head or CI, verify actual access to both exact revisions and the CI run/attempt, or obtain an authorized immutable source and log package first. For unknowns dispatch evidence collection, in parallel with any already equipped independent reviewer. Do not delegate dependent verification on promises. Report missing authority through the original request.'
const draftFileChecks = family<GithubDraftFileVerification, [string, string]>('process-runtime:github-draft:file-check:', (ticket, assignment) => JSON.stringify([ticket, assignment]))

/** Validate adopted identities against the actual locked Store rather than trusting transport observations. */
function verifyAdoption(runtime: Runtime, config: ProcessRuntimeConfig, adoption: OriginalAdoption): void {
  if (adoption.instanceId !== config.instanceId || runtime.masterId !== adoption.masterId) throw new Error('Adopted Core master identity does not match the organization')
  const { store } = runtime, master = adoption.sessions.filter(item => item.role === 'orchestrator')
  if (master.length !== 1 || master[0]!.sessionId !== runtime.masterId || master[0]!.ticketId || relative(resolve(master[0]!.cwd), resolve(adoption.sourcePaths.stateDir)) !== '') throw new Error('Adopted master Session binding is invalid')
  if (new Set(adoption.sessions.map(item => item.sessionId)).size !== adoption.sessions.length) throw new Error('Duplicate adopted Session binding')
  for (const binding of adoption.sessions.filter(item => item.role === 'worker')) {
    const ticket = binding.ticketId && store.tickets.get(binding.ticketId)
    if (!ticket || binding.sessionId !== `worker-${ticket.id}` || !ticket.execution?.directory || relative(resolve(binding.cwd), resolve(ticket.execution.directory)) !== '') throw new Error('Adopted Worker does not match its actual Core ticket directory')
  }
  const source = store.settings().sources.jarvis?.config
  // The original plugin only registers jarvisKind. Absent/partial stored config
  // is resolved by that kind's identity defaults; it is not a missing identity.
  // GatewayLedger below independently verifies the paired database metadata.
  if (source && (source.deploymentId !== undefined && source.deploymentId !== adoption.identity.deploymentId
    || source.principalId !== undefined && source.principalId !== adoption.identity.principalId)) throw new Error('Adopted source identity does not match the original Gateway')
}

/** A synchronous constructor cannot return the partial owner. Retain its cleanup for the IPC caller. */
export class ProcessInitializationError extends Error {
  private readonly settled: Promise<PromiseSettledResult<void>[]>
  constructor(cause: unknown, cleanup: Promise<void>) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    // Observe a rejection immediately, even for synchronous callers that handle the error later.
    this.settled = Promise.allSettled([cleanup])
  }
  async waitForCleanup(): Promise<void> {
    const [result] = await this.settled
    if (result?.status === 'rejected') throw result.reason
  }
}

/** Owns no replacement task loop: all local business rules are the original Runtime's. */
export class OriginalProcess {
  readonly runtime: Runtime
  readonly directory: string
  readonly workspace: string
  readonly identity: { deploymentId: string; principalId: string }
  private readonly githubDraftWorker: GithubDraftWorker
  readonly priorDrafts: PriorDraftChecks
  readonly githubDraftLocal: GithubDraftLocal
  readonly ledger: GatewayLedger
  readonly gateway: GatewayService
  readonly pump: GatewayPump
  private readonly business: BusinessVerification
  readonly inbound: InboundDelegations
  readonly delegated: DelegationExecutor
  readonly materialFetch: MaterialFetch
  readonly taskFiles: TaskFiles
  readonly capabilityDrain: CapabilityDrain
  readonly departments: DepartmentWaits
  readonly retries: ExplicitRetries
  readonly ready: Promise<void>
  private readonly context = new Context()
  private unregister?: () => void
  private sourceScopes: { dispose(): Promise<void> }[] = []
  private closing?: Promise<void>
  private draining = false
  private quiescing?: Promise<void>
  private readyTargets = new Set<string>()
  private readinessFacts: ReadinessObservation[] = []
  private catalogRefresh?: Promise<void>
  private noDepartmentWaits?: { revision: string; tickets: Set<string> }
  private readonly localCleanup = new Map<string, { context: string; settled: boolean; work: Promise<boolean> }>()
  private readonly researchDrafts: ResearchDraftSearches

  /** Settle a catalog read admitted before the host fenced the graph. */
  async freezeTopology(operationId: string): Promise<void> {
    this.capabilityDrain.freezeTopology(operationId)
    await this.catalogRefresh
  }
  /** A private host operation changes relationships without replacing task or Session owners. */
  configureTopology(input: { operationId: string; allowedParents: string[]; delegationTargets: Capability[]; delegationLimits: DelegationLimit[] }): void {
    this.capabilityDrain.authorizeTopology(input.operationId)
    if (input.delegationTargets.some(target => target.instanceId === this.config.instanceId || target.tools.some(tool => !this.config.workerTools.includes(tool)))
      || input.allowedParents.includes(this.config.instanceId)) throw new Error('Organization topology exceeds the current capability or identity')
    const previous = this.config.allowedParents
    this.config.allowedParents = [...input.allowedParents]
    try { this.inbound.configureTopology(input.delegationLimits) }
    catch (error) { this.config.allowedParents = previous; throw error }
    this.config.delegationTargets = structuredClone(input.delegationTargets)
    this.readyTargets = new Set()
  }

  constructor(readonly config: ProcessRuntimeConfig, private readonly host: ProcessHost, readonly options: ProcessRuntimeOptions, preparation: PreparationHost) {
    this.researchDrafts = new ResearchDraftSearches(config.maxWorkers)
    if (!options?.native) throw new Error('The original complete task runtime requires its shared DSH native ports')
    const directory = this.directory = realpathSync.native(config.stateDir), workspace = this.workspace = realpathSync.native(config.workspace)
    const marker = join(directory, 'process-instance.json'), ownership = { instanceId: config.instanceId, workspace }
    if (existsSync(marker)) {
      const previous = JSON.parse(readFileSync(marker, 'utf8'))
      if (previous.instanceId !== ownership.instanceId || relative(resolve(previous.workspace), workspace) !== '') throw new Error('State directory belongs to another instance or workspace')
    } else {
      if (existsSync(join(directory, 'orchestrator.sqlite')) && !options.adoption) throw new Error('Existing Core state has no organization ownership or trusted adoption record')
      writeFileSync(marker, JSON.stringify(ownership), { flag: 'wx', mode: 0o600 })
    }
    const adoption = options.adoption && OriginalAdoptionSchema.parse(options.adoption)
    if (existsSync(join(directory, 'original-adoption.json')) && !adoption) throw new Error('Adopted state requires its host-verified handover record')
    const identity = this.identity = adoption?.identity ?? { deploymentId: config.instanceId, principalId: 'local-user' }
    const reference = (value: number) => ({ get: () => value as never })
    const defaults = adoption?.machineDefaults ?? { promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }
    const machine: Machine = { stateDir: directory, promptMaxChars: reference(defaults.promptMaxChars), admissionContextMaxPages: reference(defaults.admissionContextMaxPages), admissionContextTimeoutMs: reference(defaults.admissionContextTimeoutMs) }
    let ledger: GatewayLedger | undefined, runtime: Runtime | undefined
    try {
      const parentRepository = new ParentRepository({ stateDir: directory, store: () => runtime!.store,
        parents: () => config.allowedParents ?? [], canRead: ticket => this.workerCapabilities(ticket).tools.includes('read') })
      this.githubDraftWorker = new GithubDraftWorker(config.instanceId, () => this.runtime,
        ticket => this.isGithubDraftWorker(ticket), host, () => this.githubDraftLocal)
      // Verify the actual paired Gateway identity before the original application
      // can initialize Sessions, Sources or effects, including schema-default Sources.
      this.ledger = ledger = new GatewayLedger(join(directory, 'jarvis-gateway.sqlite'), identity)
      const isPull = (ticket: Ticket) => isPullTicket(runtime!.store, ticket)
      this.materialFetch = new MaterialFetch({
        store: () => runtime!.store, files: () => this.taskFiles, host, receiver: config.instanceId, isPull,
        permits: (ticket, assignment) => isPull(ticket) && this.activeExplicitAssignment(ticket)
          && !this.pump.workerStopPending(ticket.id, ticket.decisionId)
          && latestAssignment(ticket)?.id === assignment.id && !this.delegated.remote(ticket, assignment)
          && this.workerCapabilities(ticket).tools.includes('read') && this.capabilityDrain.resume(ticket),
        authorized: (ticket, assignment) => this.handoffArtifacts(ticket, assignment),
        pullParent: ticket => {
          const basis = ticket.mandate.basis
          if (basis.via === 'delegation') return { instanceId: basis.delegation.parentInstanceId, delegationId: basis.delegation.delegationId }
        },
        requiresParent: (ticket, artifact) => this.inbound.isUpstreamMaterial(ticket, artifact),
        upstreamPull: (receiver, delegationId, artifact) => {
          const row = this.delegated.findByDelegationId(delegationId, receiver)
          const ticket = row && runtime!.store.tickets.get(row.request.parentTicketId)
          if (!row || !ticket) throw new Error('Missing original parent ticket')
          if (ticket.mandate.basis.via === 'delegation' && this.inbound.isUpstreamMaterial(ticket, artifact))
            return { ticketId: ticket.id, assignmentId: row.request.parentAssignmentId }
        },
        parentAllowsPull: (receiver, delegationId, artifact, ticketId, assignmentId) => !this.closing && !this.draining && !runtime!.store.settings().paused
          && this.delegated.authorizePull(receiver, delegationId, artifact, ticketId, assignmentId),
      })
      this.runtime = runtime = new Runtime(this.context, machine, () => { options.restart?.() }, {
        native: withMaterialSearch(options.native), managementOnly: options.managementOnly, registerHttp: false, machineSettings: true, localTasks: true,
        startup: options.managementOnly ? undefined : options.startup,
        setup: { native: options.native.deployment, allowLocal: true },
        masterDirectory: adoption?.sessions.find(item => item.role === 'orchestrator')?.cwd,
        expectedMasterId: adoption?.masterId,
        delegationView: (...args) => this.inbound?.resourceView(...args),
        workerTools: ticket => effectiveWorkerTools(this.workerCapabilities(ticket).tools).names,
        checkWorkerOperation: (ticket, name, assignmentId) => checkWorkerOperation({
          store: runtime!.store, instanceId: config.instanceId, pull: isPull, provider: host.taskMaterials, verified: host.workerContract,
          requirements: current => current.mandate.basis.via === 'delegation' ? this.inbound.operationRequirements(current)
            : this.delegated.materialRequirementsFor(current.origin.triggerId) ?? [],
          permits: (current, assignment, tool) => this.activeExplicitAssignment(current)
            && !this.pump.workerStopPending(current.id, current.decisionId)
            && !this.delegated.remote(current, assignment) && this.capabilityDrain.resume(current)
            && hasOperationGrant(tool, this.workerCapabilities(current).tools),
        }, ticket, repositoryOperation(name), assignmentId),
        workerSkills: ticket => this.workerCapabilities(ticket).skills,
        confirmHelp: async (ticket, ids, signal) => {
          const checks: Array<() => void> = []
          for (const id of new Set(ids)) {
            const request = ticket.workerHelp?.requests.find(item => item.id === id)
            if (!request || request.status !== 'answered') continue // Core checks unknown, open and duplicate ids.
            const files = this.inbound.replyFiles(ticket, id, request.revision - 1)
            if (files.length) checks.push(await this.materialFetch.confirmReply(ticket, request.assignmentId, files, signal))
          }
          return () => { for (const confirm of checks) confirm() }
        },
        materialFetch: this.materialFetch, resolveHelp: async args => {
          const prior = this.delegated.committedHelp(args)
          if (prior) return prior
          if (args.action === 'delegate' && args.target_instance_id) {
            await this.refreshDelegationCatalog()
            const ticket = this.delegated.helpTicket(args.request_id)
            if (!ticket) throw new Error('This Worker request is no longer active')
            this.requireInspection([args.target_instance_id], await this.inspectReadiness(this.workerCapabilities(ticket).tools))
          }
          return this.delegated.resolveHelp(args)
        },
        parentRepository, githubDraft: { tools: ticket => [...this.githubDraftWorker.tools(ticket), ...this.draftFileTools(ticket)] },
        modelVerificationTools: ticket => this.modelVerificationTools(ticket),
        researchTools: ticket => this.researchDraftTools(ticket),
        prepareTicket: ticket => {
          this.delegated.bindInitialTargets(ticket)
          runtime!.store.set(workerCapabilities(ticket.id), WorkerCapabilityBindingSchema.parse({ version: 2, ...this.workerCapabilities(ticket) }))
          parentRepository.bind(ticket, pinPull(runtime!.store, ticket, !!host.authorizePull))
          return ticket
        },
        localTicket: ticket => !this.delegated.remote(ticket) && !this.departments?.held(ticket) && !this.retries?.pending(ticket),
        prepareHandoff: async (ticket, assignment, register) => {
          const original = ticket.assignments[0]
          if (original && runtime!.store.get(researchFailures(original.id))?.[0]?.pendingOperation)
            throw new Error('Research recovery must finish before handing off this workspace')
          this.delegated.assertReplacement(ticket, assignment)
          if (isPull(ticket)) return []
          const artifacts = this.handoffArtifacts(ticket, assignment)
          const snapshot = this.inbound.researchSource(ticket)
          if (snapshot) {
            if (!this.workerCapabilities(ticket).tools.includes('read')) throw new Error('Research source requires Worker read access')
            this.taskFiles.materializeResearch(ticket.id, snapshot)
          }
          const readTicket = handoffTicket(runtime!.store, ticket.id)
          const current = () => {
            const next = readTicket(), active = next && latestAssignment(next)
            if (this.closing || this.draining || runtime!.lifetime.aborted || !next || !liveTicket(next)
              || active?.id !== assignment.id || active.state === 'ended' || !this.capabilityDrain.resume(next))
              throw new Error('The current Worker handoff was stopped or superseded')
            return next
          }
          return receiveHandoff(runtime!.store, this.taskFiles, host, config.instanceId, ticket.id, assignment.id,
            artifacts, current, () => this.handoffArtifacts(current(), assignment), verify => register(() => {
              verify()
              if (snapshot) this.taskFiles.assertResearchInputs(ticket.id, snapshot)
            }))
        },
        executionHeld: () => this.draining || (this.capabilityDrain?.frozen ?? false),
        lifecycleStopping: () => this.draining,
        beforeWorkerFile: (ticket, assignment) => this.reconcileResearch(ticket, assignment),
        beforeWorkerResume: () => this.recoverResearchBeforeRestart(),
        authorizeCapabilityStop: operationId => this.capabilityDrain.authorizeStop(operationId),
        engine: { resumeCompletedCommands: true,
          localRecovery: (ticket, assignment) => !this.closing && !this.pump.workerStopPending(ticket.id, ticket.decisionId)
            && !this.localCleanup.has(assignment.id) && !this.retries.pending(ticket) && !this.departments.held(ticket)
            && !this.delegated.remote(ticket, assignment),
          retry: { request: (ticket, assignment, eligible) => this.retries.request(ticket, assignment, eligible) },
          admission: { evaluate: trigger => !this.draining && this.capabilityDrain.evaluate(trigger), resume: ticket => !this.draining && this.capabilityDrain.resume(ticket),
            frozen: () => this.draining || this.capabilityDrain.frozen },
          delegation: { authorize: trigger => this.inbound?.authorize(trigger), revalidate: mandate => this.inbound?.revalidate(mandate) ?? false },
          resultReview: {
            reviewLocal: ticket => !!this.business.scope(ticket),
            verifyCompletion: (ticket, assignment) => this.verifyOriginalResult(ticket, assignment),
            acceptedSummary: (ticket, assignment, summary) => {
              const receipt = runtime!.store.get(researchReceipts(assignment.id))
              if (receipt) return summary + '\n\n' + researchSummary(receipt)
              const prior = this.priorDrafts.verified(ticket, assignment.id)
              if (prior) return summary + '\n\n已核实前序工单 ' + prior.link.registration.workRef + ' 的履约记录。本单仅复核，未创建或推送。\n' +
                githubDraftSummary(prior.verification.receipt)
              const draft = this.githubDraftReceipt(ticket.id, assignment.id)
              let evidence: string
              if (draft) evidence = githubDraftSummary(draft.receipt, draft.evidence)
              else {
                const verified = this.githubDraftFileVerification(ticket.id, assignment.id)
                if (!verified) return summary
                evidence = `${githubDraftSummary(verified.receipt)}\n已核验文件 ${quoteDraftFileData(verified.path)} · blob ${verified.blobSha} · ${verified.bytes} 字节`
              }
              return summary.includes(evidence) ? summary : `${summary}\n\n${evidence}`
            },
            context: (ticket, assignment) => {
              const capabilities = this.workerCapabilities(ticket, true)
              return { delegation: this.delegated.reviewContext(ticket, assignment, capabilities.tools), capabilities }
            },
            authorize: (ticket, assignment, decision) => {
              if (this.retries.pending(ticket)) throw new Error('This result review is held by the explicit retry of its original assignment')
              this.departments.authorize(ticket, assignment, decision, this.departmentTargets(ticket))
              if (decision.kind === 'continue' && !this.delegated.remote(ticket, assignment)) {
                const review = assignment.resultReviews?.at(-1), proof = runtime!.store.get(localHandoffs(assignment.id))
                if (!review || proof?.reviewId !== review.id || proof.evidenceRef !== review.evidenceRef || this.localCleanup.get(assignment.id)?.settled === false)
                  throw new Error('The original Worker execution has not been verified stopped for this result')
              }
              this.delegated.authorizeReview(ticket, assignment, decision)
              if (decision.kind === 'accept') this.verifyOriginalResult(ticket, assignment, decision.summary)
            },
            canRetry: ticket => !this.retries.pending(ticket) && !this.departments?.held(ticket),
            ownsFailedReview: (ticket, assignment, review) => this.delegated.ownsFailedReview(ticket, assignment, review),
            request: (ticket, assignment, review, retry) => {
              // A retained department wait resumes through its original ready/resume path after the new review CAS is staged.
              if (this.departments?.held(ticket)) return
              const view = reviewView(runtime!.store, ticket.id, assignment.id, review, runtime!.masterId, false)
              const resource = `ticket/${ticket.id}/review/${review.id}`
              const producers = this.delegated.reviewProducers(ticket, assignment, review)
              const failedAdmissions = producers.producer_state === 'failed' || assignment.report?.state === 'failed'
                ? this.delegated.failedAdmissions(ticket, assignment) : []
              runtime!.sessions.relay(retry ? retryRelay(review.id, retry.turn, retry.deliverySeq) : review.id, JSON.stringify({ kind: 'result_review', ...replyCapability(ticket, runtime!.store.triggers),
              ...(retry && (retry.deliverySeq === undefined ? { retry_of_turn: retry.turn } : { retry_of_delivery: retry.deliverySeq })),
              ticket_id: ticket.id, assignment_id: assignment.id, review_id: review.id, evidence_ref: review.evidenceRef,
              scope: ticket.mandate.scope, original_request: ticket.mandate.basis.via === 'delegation'
                ? `delegation/${ticket.origin.triggerId}/source` : `trigger/${ticket.origin.triggerId}`,
              ...(ticket.attention ? { human_action: ticket.attention.question, attention_id: ticket.attention.id } : {}),
              original_assignment: `ticket/${ticket.id}/assignment`, inputs: `ticket/${ticket.id}/inputs`,
              history: `ticket/${ticket.id}/assignments`, read: resource, dossier: { resource },
              ...(view && { preferred: view.preferred }),
              summary: producers.parallel_producers?.map(item => `${item.instanceId} (${item.status})`).join(', ') ?? review.summary.slice(0, 600),
              chars: review.summary.length, ...producers,
              ...(isPull(ticket) && { material_mode: 'pull', readiness_rule: pullRule }),
              ...(failedAdmissions.length && { failed_admissions: failedAdmissions }),
              execution_targets: (config.delegationTargets ?? []).map(target => ({ ...target,
                tools: target.tools.filter(tool => this.workerCapabilities(ticket).tools.includes(tool)) }))
                .filter(target => target.tools.length && this.readyTargets.has(target.instanceId)),
              user_path_evidence: 'For user-facing changes, send independent testers and reviewers the original acceptance criteria and exact build. Require the normal user role and starting screen, visible entry, actions actually performed, result after reload, downstream effects and trace or screenshot references for that build. API-only tests, direct state injection and deployment health cannot prove a visible flow. For production claims check the deployed version within existing authority. When verified, include a single separate line starting with "生产实测 " followed by one JSON object in the final acceptance summary. Use keys version (deployed build), role (user or caller), entry (actual starting point), action (performed operation), observed (read-back and downstream results), evidence (trace or screenshot location). For a batch, emit one such line for each production matter and include its matterId. Each value must be an actual observation of at most 240 characters. For non-UI releases use the actual caller and functional operation. Omit the record if evidence is missing. If unavailable, record the gap and continue verification or report the blocker.',
              instruction: 'Start with orchestrator_read using dossier. Check the original request, complete review, all later inputs and prior results before handoff. Follow unread_resources. Join the original review JSON from offset 0 using each next_resource and next_offset for complete versions in generated.artifacts. If stale, discard earlier pages and restart at offset 0. Skip covered rows. Batch small missing reads with resources. Put verified findings, version and authorized delegation/... or artifact references in the instructions for remaining_work. Never direct a child to read your ticket/... resources. Judge every original goal and completion condition against actual evidence for the delivered version. A child completion is only a result to review. Use orchestrator_result_review: accept only with sufficient evidence, otherwise continue the remaining work under the same mandate. If the producer cannot execute, choose a direct department with suitable responsibility and tools and retain the reason. When 2+ independent direct child departments can verify the same immutable version simultaneously (for example independent testing and quality review on the same commit/artifacts), pass their instance IDs together in target_instance_ids to execute them in parallel and receive one combined result review. Continue from the registered version and remaining work; the business owner queries and confirms the old execution stopped before handoff. Connection loss or an unknown result is not evidence of no changes. If a necessary direct department is missing, use orchestrator_department_wait with the responsibility, all required tools and the remaining instructions. The original review resumes when a suitable department is ready. Ask the user through the original group conversation if the task needs a different goal or more authority. Do not report completion to the user before acceptance.' }), host.inspectDelegation ? ticket.id : undefined, retry)
            },
          } },
        scope: { scope: input => input.source === 'delegation'
          ? this.inbound?.listens(input.meta) ? { listened: true, observed: false } : { listened: false, reason: 'delegation_not_allowed' }
          : this.runtime.sources.scope(input) },
        routing: {
          // A configured host adapter may derive the contract from the
          // authenticated task. The local fallback requires a structured
          // host contract before allowing child admission or transport.
          prepareReviewCard: (ticket, id, text) => this.prepareReviewCard(ticket, id, text),
          targets: async trigger => {
            await this.refreshDelegationCatalog()
            const ceiling = this.inbound.toolsForTrigger(trigger)
            const targets = this.inspectTargets(ceiling, await this.inspectReadiness(ceiling))
            return pullOrigin(trigger, !!host.authorizePull) ? targets.map(target => ({ ...target, material_mode: 'pull', readiness_rule: pullRule })) : targets
          },
          prepare: async (id, target) => {
            if (!target || this.delegated.selected(id)) return
            await this.refreshDelegationCatalog()
            const trigger = runtime!.store.triggers.get(id)
            return this.inspectGrants(typeof target === 'string' ? [target] : target, trigger && this.inbound.toolsForTrigger(trigger))
          },
          select: (id, target, materialRequirements, inspected) => this.delegated.select(id, target, materialRequirements, inspected),
          prepareAcceptance: async (ticketId, assignmentId, reviewId) => {
            await this.priorDrafts.refresh({ ticketId, assignmentId, reviewId }, this.host.refreshPriorDraft)
            const ticket = this.runtime.store.tickets.get(ticketId)
            if (ticket && isPull(ticket)) {
              const assignment = latestAssignment(ticket)
              if (assignment && this.delegated.remote(ticket, assignment)) this.delegated.requireCompletedReview(ticket, assignment)
              else if (assignment) this.requireReadyLocalReport(assignment)
              await this.prepareReview(ticketId, undefined, assignmentId, reviewId)
            }
            const progress = await this.business.refresh(ticketId, assignmentId, reviewId)
            if (progress) {
              const work = this.ledger.work(progress.workRef)
              // A local Worker can finish before the pump applies the original intake receipt.
              const order = work && this.ledger.command(work.commandId)?.command
              if (!work || !order || order.workRef !== work.workRef || order.origin.conversationId !== work.conversationId ||
                  order.triggerId !== ticket?.origin.triggerId || (work.ticketId && work.ticketId !== ticketId))
                throw new Error('批量验收工单绑定已变更')
              const id = 'verification-progress:' + fingerprint(progress)
              const labels = { passed: '已核实', failed: '实测失败', incomplete: '待补证据' }
              this.ledger.receiveEvent(id, progress, { id, semanticKey: id, workRef: progress.workRef,
                conversationId: work.conversationId, at: new Date().toISOString(), kind: 'message', actionable: true,
                businessProgress: progress.items,
                text: '批量实测进度（尚未整单送验）\n' + progress.items.map(item => item.matterId + ' · ' + labels[item.outcome]).join('\n') })
            }
          },
          prepareReview: (id, target, assignmentId, reviewId, rework) => this.prepareReview(id, target, assignmentId, reviewId, rework),
          checkRouterRetry: ticket => this.delegated.checkRouterRetry(ticket),
        },
        executor: local => ({
          requestCancellation: ticket => this.delegated.requestCancellation(ticket.id)
            || !this.delegated.remote(ticket) && ticket.assignments.some(assignment => assignment.startedAt),
          start: (ticket, assignment) => {
            this.delegated.assertReplacement(ticket, assignment)
            if (host.inspectDelegation && config.delegationTargets?.length)
              runtime!.effects.enqueue('preflight', assignment.id, { ticketId: ticket.id })
            if (!this.delegated.remote(ticket, assignment)) return local.start(ticket, assignment)
            // Core commits synchronously. Record the host check in the same transaction,
            // so a suspended owner can resume it without a second routing decision.
            runtime!.effects.enqueue('delegationAdmission', assignment.id, { ticketId: ticket.id, decisionId: ticket.decisionId })
          },
          deliver: (ticket, assignment) => { if (!this.delegated.remote(ticket)) local.deliver(ticket, assignment) },
          stop: (ticket, assignment, reason) => {
            if (this.delegated.remote(ticket, assignment)) {
              runtime!.effects.cancel('delegationAdmission', assignment.id)
              this.delegated.stop(ticket, assignment)
            }
            // A locked management owner has no loaded native execution. Its
            // guarded domain stop is durable; only the live business owner can cancel Sessions.
            else if (!options.managementOnly) {
              const retry = runtime!.store.get(localRetryStops(assignment.id)), review = runtime!.store.get(localHandoffs(assignment.id))
              const prepared = this.localCleanup.get(assignment.id)?.settled === true && (reason === 'retried' && retry?.decisionId === ticket.decisionId
                || reason === 'continuedAfterReview' && !!review && review.reviewId === assignment.resultReviews?.at(-1)?.id
                  && review.evidenceRef === assignment.resultReviews?.at(-1)?.evidenceRef)
              local.stop(ticket, assignment, reason, prepared)
              if (prepared) runtime!.store.afterCommit(() => { this.localCleanup.delete(assignment.id) })
            }
          },
        }),
        prepareResearch: (ticket, artifacts, ready, nativeFileAssignment, summary) =>
          this.prepareResearch(ticket, artifacts, ready, nativeFileAssignment, undefined, summary),
        workerDecisionOwner: config,
        reportArtifacts: (ticketId, artifacts, receipt, presentation) => {
          const ticket = runtime!.store.tickets.get(ticketId)
          if (!ticket) throw new Error('Missing artifact ticket')
          const snapshot = this.inbound.researchSource(ticket)
          if (snapshot && (!receipt || receipt.sourceDigest !== snapshot.digest || receipt.ticketId !== ticketId
            || receipt.assignmentId !== latestAssignment(ticket)?.id || !this.inbound.researchVerificationAuthorized(ticket)))
            throw new Error('Missing current research verification')
          const applied = receipt?.autoRepair && runtime!.store.get(researchFailures(receipt.assignmentId))?.[0]
          if (receipt?.autoRepair && (!applied?.appliedIdentity || applied.automatic !== 'applied'
            || applied.repair?.candidateDigest !== receipt.candidateDigest)) throw new Error('Research repair identity unavailable')
          this.taskFiles.register(ticketId, artifacts, snapshot, receipt?.candidateDigest, applied?.appliedIdentity)
          if (receipt) {
            const { store } = runtime!
            store.set(researchReceipts(receipt.assignmentId), receipt)
            const key = researchFailures(receipt.assignmentId), failures = store.get(key)
            if (failures?.[0]?.pendingReady) {
              delete failures[0].pendingReady
              store.set(key, failures)
            }
          }
          const generated = this.taskFiles.links(config.instanceId, ticketId).map(item => ({ ...item, instanceId: config.instanceId, ticketId }))
          const assignment = latestAssignment(ticket)
          const links = presentation && assignment && !receipt
            ? localLinks(runtime!.store, ticketId, assignment.id, presentation.prefix, presentation.status, generated) : localLinkText(generated)
          return receipt ? links + '\n\n' + researchSummary(receipt) : links
        },
        waitForDepartment: (ticketId, requirement, summary) => this.departments.stage(ticketId, requirement, summary),
        reportMissingDepartment: (ticketId, requirement, summary) => this.departments.stage(ticketId, requirement, summary),
        holdForDepartment: (ticketId, assignmentId, reviewId, requirement, summary) => this.departments.hold(ticketId, assignmentId, reviewId, requirement, summary),
        deferDepartment: (ticketId, assignmentId, reviewId, attemptId, reason) => this.departments.defer(ticketId, assignmentId, reviewId, attemptId, reason),
        resumeDepartment: async (ticketId, assignmentId, reviewId, target, summary, rework) => {
          const committed = runtime!.store.tickets.get(ticketId)?.assignments.find(item => item.id === assignmentId)?.resultReviews?.find(item => item.id === reviewId)?.decision
          if (committed) return this.departments.resume(ticketId, assignmentId, reviewId, target, summary, rework)
          try {
            await this.refreshDelegationCatalog()
            const ticket = runtime!.store.tickets.get(ticketId)
            this.departments.validateResume(ticketId, assignmentId, reviewId, target, ticket ? this.departmentTargets(ticket) : [])
            await this.prepareReview(ticketId, target, assignmentId, reviewId, rework)
            return this.departments.resume(ticketId, assignmentId, reviewId, target, summary, rework)
          } catch (error) {
            this.departments.failedResume(ticketId, assignmentId, reviewId, target)
            throw error
          }
        },
        initialize: original => {
          if (adoption) verifyAdoption(original, config, adoption)
          if (!options.managementOnly && existsSync(join(directory, COPY_SEED_FAILED_FILE))) {
            throw new Error('复制配置未生效，请在组织设置中重新应用或放弃复制配置后再启动')
          }
          const before = original.store.settings().sources.jarvis?.config
          if (before && (before.deploymentId !== undefined && before.deploymentId !== identity.deploymentId
            || before.principalId !== undefined && before.principalId !== identity.principalId)) throw new Error('Persisted Jarvis identity belongs to another principal or deployment')
          const seedResult = consumeCopySeed({
            stateDir: directory,
            instanceId: config.instanceId,
            workspace,
            identity,
            store: original.store,
            prompts: original.prompts,
            machineSettings: original.machineSettings,
            defaultPromptMaxChars: defaults.promptMaxChars,
          })
          if (seedResult.failed && !options.managementOnly) {
            throw new Error(`复制配置未生效：${seedResult.reason}`)
          }
          initializeOriginalConfiguration({ store: original.store, prompts: original.prompts, instanceId: config.instanceId,
            legacyEngine: normalizeEngineConfig(config.engine), source: { reference: `organization:${config.instanceId}:legacy-engine` },
            legacyDefaults: adoption?.legacyDefaults,
            initialSettings: SettingsSchema.parse({ sources: { jarvis: { enabled: true, config: identity }, github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} } },
              policy: { sources: { jarvis: { allowed: [{ id: identity.principalId }] } } },
              eval: { model: config.roleModels?.router ?? config.model }, executor: { model: config.roleModels?.worker ?? config.model,
                maxWorkers: config.maxWorkers, directory: workspace } }) })
        },
      })
      this.githubDraftLocal = new GithubDraftLocal(runtime.store, directory)
      this.taskFiles = new TaskFiles(directory, workspace, { store: runtime.store, executionDirectory: id => runtime!.store.tickets.get(id)?.execution?.directory,
        assignmentId: id => runtime!.store.tickets.get(id)?.assignments.at(-1)?.id,
        assignmentExists: (id, assignmentId) => runtime!.store.tickets.get(id)?.assignments.some(item => item.id === assignmentId) ?? false })
      this.business = new BusinessVerification(runtime.store, host.businessEvidence, ticket => this.delegated.businessProducers(ticket))
      const project = this.business.project.bind(this.business)
      const kind = jarvisKind(ledger, identity, project)
      this.unregister = runtime.sources.register(kind)
      runtime.effects.handle('preflight', async ({ ticketId }, assignmentId) => {
        const ticket = this.runtime.store.tickets.get(ticketId)
        if (!ticket || latestAssignment(ticket)?.id !== assignmentId || this.runtime.store.get(inspectionRecords(assignmentId))) return
        const facts = await this.inspectReadiness(this.workerCapabilities(ticket).tools)
        const current = this.runtime.store.tickets.get(ticketId)
        if (!current || !liveTicket(current) || latestAssignment(current)?.id !== assignmentId || current.decisionId !== ticket.decisionId) return
        this.runtime.store.set(inspectionRecords(assignmentId), { at: Date.now(), facts })
      })
      const recovering = (ticket: Ticket) => {
        const retry = this.retries.pendingId(ticket)
        if (retry) return !this.delegated.retryNeedsDecision(ticket, retry)
        return reviewRecovering(runtime!.engine.pendingReview(ticket)) || this.departments.held(ticket) || this.delegated.recovering(ticket)
      }
      this.inbound = new InboundDelegations(config, runtime.store, runtime.engine,
        { ...preparation, admitted: id => this.delegationReady(id), acceptNew: () => this.delegationReady(), recovering })
      if (options.delegationLimits) this.inbound.configureTopology(options.delegationLimits)
      // The runtime replaces both arrays on catalog refresh and grant changes.
      // Keep the executor on the current verified catalog, including revocations.
      this.delegated = new DelegationExecutor({
        instanceId: config.instanceId, materialContractRequired: !host.taskMaterials,
        inspectSubmission: async (ticket, target) => {
          await this.refreshDelegationCatalog()
          const ceiling = this.workerCapabilities(ticket).tools
          if (host.inspectDelegation) return this.inspectGrants([target], ceiling)
          // Catalog-only hosts still need an explicit, currently ready target and a nonempty grant.
          const ready = this.inspectTargets(ceiling, []).find(item => item.instanceId === target)
          return ready && new Map([[target, ready.tools]])
        },
        get workerTools() { return config.workerTools },
        get delegationTargets() { return config.delegationTargets },
      }, runtime.store, runtime.engine, host.delegate?.bind(host),
        () => this.capabilityDrain?.frozen ?? false, id => this.readyTargets.has(id), ticket => this.workerCapabilities(ticket).tools, this.inbound,
        ticket => this.handoffArtifacts(ticket), () => this.refreshDelegationCatalog(), (ticket, input, source) => this.originalAppend(ticket, input, source),
        host.taskMaterials ?? (input => this.taskMaterials(input)))
      this.delegated.enableHelp(runtime.sessions)
      runtime.effects.handle('delegationAdmission', async ({ ticketId, decisionId }, assignmentId) => {
        const ticket = this.runtime.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
        if (!ticket || !liveTicket(ticket) || ticket.decisionId !== decisionId || !assignment || assignment.id !== assignmentId
          || assignment.state === 'ended' || !this.delegated.remote(ticket, assignment)) return
        let inspected
        if (assignment.executionTargets?.length) {
          // Recovery may start with an empty catalog. Refresh the whole group before material admission.
          await this.refreshDelegationCatalog()
          inspected = await this.inspectGrants(assignment.executionTargets, this.workerCapabilities(ticket).tools)
        }
        await this.delegated.start(ticket, assignment, this.runtime.lifetime, inspected)
      }, { limit: () => this.draining || this.capabilityDrain.frozen ? 0 : 4 })
      this.departments = new DepartmentWaits(config, runtime.store, runtime.engine, runtime.sessions,
        id => !runtime!.effects.pending('relay', id) && !runtime!.effects.pending('help', id) && options.native.sessions.current(runtime!.masterId)?.status !== 'running',
        ticket => this.delegationReady() && !this.retries.pending(ticket), this.delegated.reviewProducers.bind(this.delegated))
      this.capabilityDrain = new CapabilityDrain(runtime, this.inbound,
        () => options.native.sessions.current(runtime!.masterId)?.status === 'running', !options.managementOnly, options.capabilityHold)
      this.retries = new ExplicitRetries({ store: runtime.store, effects: runtime.effects, engine: runtime.engine,
        paused: () => this.draining || !this.delegationReady(),
        accepted: (ticket, assignment, operationId) => this.delegated.requestRetry(ticket, assignment, operationId),
        prepare: async (ticket, assignment, operationId) => {
          if (this.delegated.remote(ticket, assignment)) return this.delegated.prepareRetry(ticket.id, assignment.id, operationId)
          const current = await this.stopLocalExecution(ticket.id, assignment.id)
          if (current) runtime!.store.set(localRetryStops(assignment.id), { operationId, decisionId: ticket.decisionId })
          return current
        },
        ready: (ticket, assignment, operationId) => this.delegated.remote(ticket, assignment)
          ? this.delegated.retryReady(ticket, assignment, operationId)
          : runtime!.store.get(localRetryStops(assignment.id))?.operationId === operationId && this.localCleanup.get(assignment.id)?.settled === true })
      const backend = new SourceBackend(runtime.context(kind), identity, recovering)
      this.gateway = new GatewayService(ledger, backend, identity, Date.now, { resumeCompletedCommands: true, canResumeCompleted: ticket => !this.delegated.remote(ticket) })
      this.pump = new GatewayPump(ledger, backend, Date.now, project, host.fenceWorkerStop?.bind(host))
      if (options.managementOnly) {
        const unregisterGithub = runtime.sources.register(github.githubKind), unregisterFeishu = runtime.sources.register(feishu.feishuKind)
        this.sourceScopes = [{ dispose: async () => { unregisterGithub() } }, { dispose: async () => { unregisterFeishu() } }]
      } else this.sourceScopes = [this.context.plugin(github), this.context.plugin(feishu)]
      this.priorDrafts = new PriorDraftChecks(runtime.store, this.gateway, config.instanceId, ticketId => this.delegated.results(ticketId))
      this.ready = runtime.ready
    } catch (error) {
      if (runtime) throw new ProcessInitializationError(error, this.abortInitialization(runtime))
      ledger?.close()
      throw error
    }
  }
  private async abortInitialization(runtime: Runtime): Promise<void> {
    // Stop synchronously before the deferred startup can install sessions. Keep the ledger
    // and transport available until the nested owner has flushed and released its lock.
    this.draining = true
    const results = await Promise.allSettled([runtime.stop(), runtime.ready,
      ...this.sourceScopes.reverse().map(async scope => scope.dispose())])
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    try { this.unregister?.() } catch (error) { failures.push(error) }
    try { this.ledger.close() } catch (error) { failures.push(error) }
    if (failures.length) throw new AggregateError(failures, failures.map(String).join(', '))
  }
  async reapplyCopySeed() {
    return reapplyCopySeed({
      stateDir: this.directory,
      instanceId: this.config.instanceId,
      workspace: this.workspace,
      identity: this.identity,
      runtime: this.runtime,
    })
  }

  /** Recover the full source text only for the exact user command the Core applied to this input. It is context, never a new grant. */
  private originalAppend(ticket: Ticket, input: TicketInput, trigger?: Trigger): string | undefined {
    const dispatch = trigger?.dispatch
    if (!trigger?.human || trigger.source !== 'jarvis' || dispatch?.operation !== 'append' || dispatch.targetTicketId !== ticket.id
      || dispatch.controlPrecondition?.mandateDecisionId !== ticket.decisionId) return
    const command = this.ledger.command(dispatch.commandId)?.command, receipt = this.runtime.engine.commandReceipt(trigger.id)?.consumption
    if (receipt?.outcome !== 'applied' || receipt.ticketId !== ticket.id || receipt.inputId !== input.id
      || receipt.commandId !== dispatch.commandId || receipt.payloadHash !== dispatch.payloadHash || command?.hash !== receipt.payloadHash
      || command.operation !== 'append' || command.triggerId !== trigger.id || command.target?.ticketId !== ticket.id
      || command.target.decisionId !== ticket.decisionId || command.origin.source !== 'user' || command.quote !== trigger.text) return
    return command.origin.text
  }
  /** Existing task grants can only narrow; changing instance settings never grants an old task new tools or skills. */
  private workerCapabilities(ticket: Ticket, forReview = false) {
    const stored = this.runtime.store.get(workerCapabilities(ticket.id)), saved = stored && WorkerCapabilityBindingSchema.parse(stored)
    const tools = (this.inbound?.toolsFor(ticket) ?? this.config.workerTools)
      .filter(tool => this.config.workerTools.includes(tool) && (!saved || saved.tools.some(name => name === tool)))
    const skills = (this.config.workerSkills ?? []).filter(skill => !saved || saved.skills.includes(skill))
    return { tools: forReview ? reviewGrantSet(tools, saved?.tools) : tools, skills }
  }
  /** The current organization, ticket grant and inbound capability ceiling all restrict remote delivery. */
  private activeExplicitAssignment(ticket: Ticket): boolean {
    const assignment = latestAssignment(ticket)
    return !this.options.managementOnly && !this.draining && !this.closing && !this.capabilityDrain.frozen && !this.runtime.store.settings().paused
      && liveTicket(ticket) && assignment?.state === 'running' && !this.localCleanup.has(assignment.id) && ticket.mandate.strength === 'explicit'
      && !this.retries.pending(ticket) && !this.departments.held(ticket)
  }
  private modelVerificationTools(ticket: Ticket) {
    const verify = this.host.modelVerification, assignment = latestAssignment(ticket)
    if (!verify || !assignment || !this.activeExplicitAssignment(ticket) || this.delegated.remote(ticket, assignment)
      || this.pump.workerStopPending(ticket.id, ticket.decisionId) || !this.capabilityDrain.resume(ticket)
      || !this.workerCapabilities(ticket).tools.includes('run_model_verification') || !isPullTicket(this.runtime.store, ticket)) return []
    const items = ticket.mandate.basis.via === 'delegation' ? delegatedModelPlans(this.runtime.store, ticket)
      : this.business.scope(ticket)?.items ?? []
    return [modelVerificationTool({ ticketId: ticket.id, assignmentId: assignment.id, decisionId: ticket.decisionId,
      instanceId: this.config.instanceId }, items, verify)]
  }
  /** The original group owner binds the execution to its current decision and original acceptance steps. */
  modelVerificationScope(raw: unknown) {
    const { ticketId, assignmentId, decisionId, selection } = z.strictObject({
      ticketId: z.string().min(1), assignmentId: z.string().min(1), decisionId: z.string().min(1), selection: VerificationSelection,
    }).parse(raw)
    const ticket = this.runtime.store.tickets.get(ticketId)
    if (this.config.instanceId !== 'root' || !ticket || ticket.decisionId !== decisionId
      || latestAssignment(ticket)?.id !== assignmentId || !this.activeExplicitAssignment(ticket)
      || this.pump.workerStopPending(ticket.id, decisionId) || !this.workerCapabilities(ticket).tools.includes('run_model_verification'))
      throw new Error('Original model verification authorization changed')
    const scope = this.business.scope(ticket), step = scope && approvedModelStep(scope.items, selection)
    if (scope && step) return { ...step, workRef: scope.workRef }
  }
  canRequestGithubDraft(ticket: Ticket): boolean {
    return this.activeExplicitAssignment(ticket) && this.workerCapabilities(ticket).tools.some(tool => ['write', 'edit', 'bash', 'pwsh'].includes(tool))
  }
  canReadDeliveredGithubFile(ticket: Ticket): boolean {
    return this.activeExplicitAssignment(ticket) && this.workerCapabilities(ticket).tools.includes('read')
  }
  private draftFileTools(ticket: Ticket) {
    const assignment = latestAssignment(ticket), read = this.host.readDeliveredGithubFile
    if (!assignment || ticket.mandate.basis.via !== 'delegation' || this.delegated.remote(ticket, assignment) || !this.canReadDeliveredGithubFile(ticket)) return []
    const lookup = this.host.verifyPriorDraft
    const prior = lookup ? [tool({ name: 'orchestrator_verify_prior_github_draft', requiresAssignment: true,
      description: 'Verify an existing draft PR only when the user explicitly requested verification and reuse of the predecessor order. No write or new PR is performed. Report the verified original link and versions without claiming a new delivery.',
      schema: GithubDraftBranchesSchema,
      execute: async (branches, signal) => {
        signal.throwIfAborted()
        const receipt = GithubDraftReceiptSchema.parse(await lookup({ ...branches, ticketId: ticket.id, assignmentId: assignment.id }))
        signal.throwIfAborted()
        const current = this.runtime.store.tickets.get(ticket.id)
        if (!current || latestAssignment(current)?.id !== assignment.id || !this.canReadDeliveredGithubFile(current) ||
            receipt.repository.toLowerCase() !== branches.repository.toLowerCase() || receipt.head !== branches.head || receipt.base !== branches.base)
          throw new Error('前序核验请求已失效。')
        return { prior: true, receipt }
      } })] : []
    if (!read) return prior
    return [...prior, deliveredGithubFileTool({ ticketId: ticket.id, assignmentId: assignment.id }, async request => {
      const file = DeliveredGithubFileSchema.parse(await read(request))
      const current = this.runtime.store.tickets.get(ticket.id)
      if (!current || latestAssignment(current)?.id !== assignment.id || !this.canReadDeliveredGithubFile(current) || this.delegated.remote(current))
        throw new Error('The file verification is no longer assigned to this worker')
      if (file.path !== request.path || file.receipt.candidateSha !== request.candidateSha || file.receipt.head !== request.head ||
          file.receipt.base !== request.base || file.receipt.repository.toLowerCase() !== request.repository.toLowerCase())
        throw new Error('The returned file does not match this order and candidate')
      const proof = GithubDraftFileVerificationSchema.parse({ instanceId: this.config.instanceId, ticketId: current.id,
        assignmentId: assignment.id, receipt: file.receipt, path: file.path, blobSha: file.blobSha, bytes: file.bytes })
      this.runtime.store.set(draftFileChecks(ticket.id, assignment.id), proof)
      return file
    })]
  }
  githubDraftFileVerification(ticketId: string, assignmentId: string): GithubDraftFileVerification | undefined {
    const ticket = this.runtime.store.tickets.get(ticketId), current = ticket && latestAssignment(ticket)
    if (!ticket || current?.id !== assignmentId) return
    if (!this.delegated.remote(ticket, current)) return this.runtime.store.get(draftFileChecks(ticketId, assignmentId))
    for (const downstream of this.delegated.results(ticketId)) {
      const check = verifiedGithubDraftFileCheck(downstream)
      if (check) return check
    }
    return undefined
  }
  private isGithubDraftWorker(ticket: Ticket): boolean {
    const assignment = latestAssignment(ticket)
    if (!assignment || ticket.mandate.basis.via !== 'delegation' || !this.canRequestGithubDraft(ticket) || this.delegated.remote(ticket, assignment)) return false
    // Legacy delegations and replaced admissions can have a read grant without an authenticated path back to the original task.
    try { return !!this.inbound.forward(ticket, assignment) } catch { return false }
  }
  githubDraftReceipt(ticketId: string, assignmentId: string) {
    const ticket = this.runtime.store.tickets.get(ticketId), current = ticket && latestAssignment(ticket)
    if (!ticket || current?.id !== assignmentId) return
    if (!this.delegated.remote(ticket, current)) return this.githubDraftWorker.receipt(ticketId, assignmentId)
    for (const downstream of this.delegated.results(ticketId)) {
      const receipt = verifiedGithubDraftReceipt(downstream)
      if (receipt) return receipt
    }
    return undefined
  }
  private originalResearchWorker(ticket: Ticket): boolean {
    const tools = this.workerCapabilities(ticket).tools
    return ticket.assignments.length === 1 && this.activeExplicitAssignment(ticket)
      && !this.capabilityDrain.operationId && !this.delegated.remote(ticket)
      && tools.includes('read') && tools.includes('write')
  }
  private canRepairResearch(ticket: Ticket): boolean {
    return this.originalResearchWorker(ticket) && this.inbound.researchAutoRepairAuthorized(ticket)
  }
  private researchDraftSource(ticket: Ticket, assignmentId: string) {
    if (ticket.assignments[0]?.id !== assignmentId || this.config.instanceId !== 'development'
      || !this.inbound.researchDraftAuthorized(ticket) || !this.originalResearchWorker(ticket)
      || this.runtime.store.get(researchFailures(assignmentId))?.length || this.runtime.store.get(researchReceipts(assignmentId))
      || this.taskFiles.links(this.config.instanceId, ticket.id).length) return
    try { return this.inbound.researchSource(ticket) } catch { return }
  }
  private researchDraftTools(ticket: Ticket) {
    const assignment = latestAssignment(ticket)
    const sessions = this.options.native.sessions
    const assertNativeAccess = sessions.assertResearchDraftAccess?.bind(sessions)
    if (!assignment || !assertNativeAccess || !this.researchDraftSource(ticket, assignment.id)) return []
    const currentSource = () => {
      const current = this.runtime.store.tickets.get(ticket.id)
      const snapshot = current && this.researchDraftSource(current, assignment.id)
      if (!snapshot) throw new Error('The original Worker is no longer authorized to request a research draft')
      this.taskFiles.assertResearchInputs(ticket.id, snapshot)
      return snapshot
    }
    const instruction = 'Call research_propose_candidate with {} for a draft from the original inputs. If proposed, write the returned content to rsi-metrics.mjs with native write, then submit the usual ready report with that artifact.'
    return [tool({ name: 'research_propose_candidate', description: instruction,
      schema: z.strictObject({}), requiresAssignment: true,
      execute: async (_args, signal, nativeAssignment) => {
        if (nativeAssignment !== assignment.id) throw new Error('Research drafts require original native Worker read and write access')
        const snapshot = currentSource()
        return this.researchDrafts.run(assignment.id, snapshot, signal, async trialSignal => {
          await assertNativeAccess(`worker-${ticket.id}`, assignment.id, trialSignal)
          trialSignal.throwIfAborted()
          if (currentSource().digest !== snapshot.digest) throw new Error('Original research source changed')
        })
      },
    })]
  }
  /** A normal executor resume may immediately replace the original assignment. Ask
   * the existing native Worker to attest its live access before that can happen. */
  private async recoverResearchBeforeRestart(): Promise<void> {
    const { store, engine } = this.runtime
    for (const ticket of store.tickets.open()) {
      const first = ticket.assignments[0]
      if (!first) continue
      const key = researchFailures(first.id), failures = store.get(key), failure = failures?.[0]
      if (!failure?.pendingOperation && !failure?.pendingReady) continue
      const intent = failure.pendingReady
      if (intent && (first.report?.at !== intent.reportAt || first.deliveredAt !== intent.deliveredAt)) continue
      try {
        if (!ticket.execution?.directory || !this.canRepairResearch(ticket)) throw new Error('Recovery authority unavailable')
        // Cleanup may have committed just before the owner died. Require a fresh native
        // callback to check the same file identity even when both sidecars are gone.
        if (intent && !failure.pendingOperation && failures) {
          if (failure.automatic !== 'applied' || !failure.appliedIdentity) throw new Error('Missing repair identity')
          failure.pendingOperation = intent.operation
          store.set(key, failures)
        }
        await this.options.native.sessions.ensure({ sessionId: `worker-${ticket.id}`, role: 'worker',
          cwd: ticket.execution.directory, title: ticket.title, model: store.settings().executor.model, recoverAssignmentId: first.id })
        const recovered = store.get(key)
        if (recovered?.[0]?.pendingOperation) throw new Error('Recovery was not acknowledged')
        if (!intent || !recovered?.[0]?.pendingReady) continue
        const current = store.tickets.get(ticket.id), active = current && latestAssignment(current)
        if (!current || !active || active.id !== first.id || !this.canRepairResearch(current)
          || active.report?.at !== intent.reportAt || active.deliveredAt !== intent.deliveredAt
          || recovered.length !== 1 || recovered[0].automatic !== 'applied'
          || !isDeepStrictEqual(recovered[0].pendingReady, intent))
          throw new Error('Research recovery authority changed')
        await this.runtime.resumeResearchReport(current, active.id, intent.summary, intent.artifacts)
      } catch (error) {
        // Keep the original attempt and its files intact. A conflict in one workspace
        // must not prevent unrelated tickets in the organization from starting.
        const current = store.tickets.get(ticket.id)
        const reason = error instanceof Error ? error.message : ''
        const detail = /permission|authority|authorization|file access/i.test(reason) ? 'original file permissions unavailable'
          : /conflict|candidate|input changed|digest|identity/i.test(reason) ? 'file conflict'
          : 'original Worker or recovery evidence unavailable'
        if (current && liveTicket(current) && latestAssignment(current)?.id === first.id && latestAssignment(current)?.state === 'running'
          && latestAssignment(current)?.report?.at === first.report?.at
          && (store.get(key)?.[0]?.pendingOperation || store.get(key)?.[0]?.pendingReady) && !this.closing)
          engine.report(ticket.id, { state:'blocked', summary:`Research recovery blocked due to ${detail}. Preserve the workspace for review.` }, 'executor')
      }
    }
  }
  /** The rejection is durable before any move. Keep the link proving ownership until
   * the applied record commits, then clean up in a second, independently repeatable step. */
  private reconcileResearch(ticket: Ticket, nativeFileAssignment?: string, begin?: string): void {
    const first = ticket.assignments[0]
    if (!first) return
    const store = this.runtime.store, key = researchFailures(first.id)
    const operation = begin ?? store.get(key)?.[0]?.pendingOperation
    if (!operation) return
    const settle = (start: boolean) => store.atomic(() => {
      const failures = store.get(key), failure = failures?.[0]
      if (!failures || !failure || failure.pendingOperation !== operation) {
        if (start) throw new Error('Research repair already reconciled')
        return false
      }
      const current = store.tickets.get(ticket.id)
      if (!current || first.id !== nativeFileAssignment || latestAssignment(current)?.id !== first.id
        || !this.canRepairResearch(current) || !this.inbound.researchVerificationAuthorized(current))
        throw new Error('Research recovery requires the original active file permissions')
      const snapshot = this.inbound.researchSource(current), repair = failure.repair
      if (!snapshot || !repair || failures.length !== 1 || failure.sourceDigest !== snapshot.digest ||
        failure.testDigest !== snapshot.files[1].sha256 || failure.candidateDigest !== repair.baseDigest ||
        (failure.automatic !== 'attempted' && failure.automatic !== 'applied'))
        throw new Error('Research recovery evidence changed')
      // Acquire the SQLite writer before touching disk, including when two owners race to recover.
      store.set(key, failures)
      if (start) {
        if (failure.automatic !== 'attempted') throw new Error('Research repair already applied')
        this.taskFiles.applyResearchRepair(ticket.id, first.id, snapshot, repair, operation)
      }
      const applied = failure.automatic === 'applied'
      if (applied !== !!failure.appliedIdentity) throw new Error('Missing research repair file identity')
      const result = this.taskFiles.recoverResearchRepair(ticket.id, first.id, snapshot, repair, operation, failure.appliedIdentity)
      if (start && result.state !== 'applied') throw new Error('Research repair did not reach the candidate')
      const cleanup = !applied && result.state === 'applied'
      if (cleanup) {
        failure.automatic = 'applied'
        failure.appliedIdentity = result.identity
      } else {
        delete failure.pendingOperation
        if (result.state !== 'applied') delete failure.pendingReady
      }
      store.set(key, failures)
      return cleanup
    })
    if (settle(!!begin)) settle(false)
  }
  private prepareResearch(ticket: Ticket, artifacts: ArtifactInput[], ready: boolean,
    nativeFileAssignment?: string, expectedRepair?: ResearchRepair, summary?: string): ResearchReceipt | { blocked: string } | undefined {
    this.reconcileResearch(ticket, nativeFileAssignment)
    const snapshot = this.inbound.researchSource(ticket)
    if (!snapshot) return
    const assignment = latestAssignment(ticket)
    if (!assignment || assignment.state === 'ended') throw new Error('No active research assignment')
    const store = this.runtime.store, key = researchFailures(assignment.id)
    if (!this.inbound.researchVerificationAuthorized(ticket))
      return { blocked: 'Original verification authorization missing. Escalate for a new authorized research order.' }
    const failures = store.get(key) ?? []
    const limit = 'Research verification limit reached. Stop and escalate for review before retrying.'
    if (failures.length >= 3) return { blocked: limit }
    store.delete(researchReceipts(assignment.id))
    let reason: string, candidateDigest: string | undefined, failedComparison: string | undefined, repair: ResearchRepair | undefined
    try {
      if (!ready) throw new Error('Research delivery requires a standalone ready report')
      const pending = failures[0]?.pendingReady && failures[0]
      const candidate = this.taskFiles.researchCandidate(ticket.id, artifacts, snapshot, pending?.appliedIdentity)
      candidateDigest = createHash('sha256').update(candidate).digest('hex')
      if (pending && (!pending.appliedIdentity || candidateDigest !== pending.repair?.candidateDigest))
        return { blocked: 'Research repair file conflict. Preserve the workspace for review.' }
      if (expectedRepair && candidateDigest !== expectedRepair.candidateDigest)
        return { blocked: 'Research repair changed before verification. Review the current assignment.' }
      if (this.taskFiles.links(this.config.instanceId, ticket.id).some(item => item.assignmentId === assignment.id
        && item.version?.sha256 !== candidateDigest))
        return { blocked: 'Research version already registered. Escalate for a new assignment before replacing it.' }
      const result = verifyResearchCandidate(snapshot, candidate, failures.flatMap(f => f.failedComparison ?? []))
      if (result.status === 'passed') {
        const prior = failures.find(f => f.automatic === 'applied' && f.repair?.candidateDigest === result.candidateDigest)
        const autoRepair = prior?.repair && { ...prior.repair, rejectedAt: prior.at, reason: prior.reason }
        if (autoRepair && !this.canRepairResearch(ticket)) return { blocked: 'Research repair authority changed.' }
        return { ...result, ticketId: ticket.id, assignmentId: assignment.id, ...(autoRepair && { autoRepair }) }
      }
      reason = result.reason
      failedComparison = result.failedComparison
      // Older test failures lack the expression needed to rule out an equivalent retry.
      if (failures.length < 2 && !failures.some(f => !f.failedComparison && f.reason.startsWith('Original tests failed:')))
        repair = result.repair
    } catch (error) {
      if (failures[0]?.pendingReady && error instanceof Error && error.message === 'Research candidate identity conflict')
        return { blocked: 'Research repair file conflict. Preserve the workspace for review.' }
      reason = error instanceof Error && error.message.startsWith('Research') ? error.message : 'Invalid or missing research candidate or inputs'
    }
    const current = store.tickets.get(ticket.id)
    const attempt = repair && !expectedRepair && failures.length === 0 && nativeFileAssignment === assignment.id
      && current && latestAssignment(current)?.id === assignment.id && this.canRepairResearch(current)
    const failure: ResearchFailure = { at: new Date().toISOString(), reason, sourceDigest: snapshot.digest,
      testDigest: snapshot.files[1].sha256, ...(candidateDigest && { candidateDigest }),
      ...(failedComparison && { failedComparison }), ...(repair && { repair }),
      ...(attempt && {automatic:'attempted', pendingOperation:randomUUID()}) }
    if (failure.pendingOperation && summary && ready) failure.pendingReady = {
      operation: failure.pendingOperation, summary, artifacts, reportAt: assignment.report?.at, deliveredAt: assignment.deliveredAt,
    }
    store.atomic(() => {
      if (!isDeepStrictEqual(store.get(key) ?? [], failures)) throw new Error('Research attempts changed during verification')
      if (failures[0]) delete failures[0].pendingReady
      failures.push(failure)
      store.set(key, failures)
    })
    if (failures.length >= 3) return { blocked: reason + '. ' + limit }
    if (failure.pendingOperation && repair && current) {
      this.reconcileResearch(current, nativeFileAssignment, failure.pendingOperation)
      return this.prepareResearch(current, artifacts, true, nativeFileAssignment, repair)
    }
    throw new Error(reason + '. Repair and report again on this assignment. Attempts remaining: ' + (3 - failures.length)
      + (repair ? '\nUnverified proposal. Apply only to the matching candidate, then report for verification.\nRSI-REPAIR/metrics-v1 ' + JSON.stringify(repair) : ''))
  }
  /** Reopen the actual registered bytes for both review acceptance and terminal completion. */
  private verifyResearchResult(ticket: Ticket, assignment: Assignment): void {
    const snapshot = this.inbound.researchSource(ticket)
    if (!snapshot) return
    const proof = this.runtime.store.get(researchReceipts(assignment.id))
    const versions = this.taskFiles.links(this.config.instanceId, ticket.id).filter(item => item.assignmentId === assignment.id)
    const version = versions[0]?.version
    if (!this.inbound.researchVerificationAuthorized(ticket) || !proof || proof.status !== 'passed' || proof.tests !== 10
      || proof.ticketId !== ticket.id || proof.assignmentId !== assignment.id || proof.sourceDigest !== snapshot.digest
      || proof.testDigest !== snapshot.files[1].sha256 || versions.length !== 1 || version?.path !== 'rsi-metrics.mjs'
      || version.sha256 !== proof.candidateDigest)
      throw new Error('Research completion requires the verified candidate of this assignment')
    const chunk = this.taskFiles.read({ artifact: { instanceId: this.config.instanceId, ticketId: ticket.id, assignmentId: assignment.id, version },
      offset: 0, limit: 128 * 1024 })
    const first = this.runtime.store.get(researchFailures(assignment.id))?.[0]
    if (proof.autoRepair || first?.automatic === 'applied' && first.repair?.candidateDigest === version.sha256) {
      if (!proof.autoRepair || ticket.assignments.length !== 1 || !this.inbound.researchAutoRepairAuthorized(ticket)
        || first?.sourceDigest !== snapshot.digest || first.testDigest !== proof.testDigest || chunk.nextOffset !== null)
        throw new Error('Automatic repair lacks its original authorization or evidence')
      verifyAppliedRepair(Buffer.from(chunk.data, 'base64').toString('utf8'), proof.autoRepair, first)
    }
  }
  // Stage can show a waiting report for a dropped Worker. The authenticated
  // evidence reference retains the actual state the producer submitted.
  private requireReadyLocalReport(assignment: Assignment) {
    const review = assignment.resultReviews?.at(-1)
    if (!review || review.evidenceRef !== key('local-result', assignment.id, 'ready', review.summary, '')
        || assignment.report?.state === 'failed' || assignment.report?.state === 'blocked')
      throw new Error('当前报告未交付成功，不能沿用上次的验收结果')
  }
  private verifyOriginalResult(ticket: Ticket, assignment: Assignment, summary?: string): void {
    if (isPullTicket(this.runtime.store, ticket)) {
      if (!this.delegated.helpReady(ticket, assignment, true))
        throw new Error('本单仍有部门求助、补件或收尾结果待核实，不能验收。')
      const review = assignment.resultReviews?.at(-1)
      if (review) {
        if (this.delegated.remote(ticket, assignment)) this.delegated.verifyStoppedResult(ticket, assignment, review)
        else {
          this.requireReadyLocalReport(assignment)
          const proof = this.runtime.store.get(localHandoffs(assignment.id))
          if (proof?.reviewId !== review.id || proof.evidenceRef !== review.evidenceRef || this.localCleanup.get(assignment.id)?.settled === false)
            throw new Error('请先核实当前报告对应的 Worker 已结束执行')
        }
      }
    }
    if (ticket.mandate.basis.via === 'delegation') return this.verifyResearchResult(ticket, assignment)
    this.business.verify(ticket, assignment, summary)
    if (this.config.instanceId === 'root')
      this.delegated.verifyResearchCompletion(ticket, assignment, this.runtime.store.triggers.get(ticket.origin.triggerId))
    const required = this.gateway.draftRequirement(ticket.id)
    if (!required || this.priorDrafts.verified(ticket, assignment.id)) return
    const checked = this.delegated.remote(ticket, assignment) && this.delegated.result(ticket.id)?.status === 'completed'
      ? this.githubDraftFileVerification(ticket.id, assignment.id)?.receipt : undefined
    const registered = checked && this.ledger.draftRegistration(checked.operationId)
    const receipt = this.githubDraftReceipt(ticket.id, assignment.id)?.receipt ??
      (registered?.ticketId === ticket.id && registered.candidateSha === checked?.candidateSha && registered.baseSha === checked?.baseSha ? checked : undefined)
    if (!receipt || required.ticketId !== ticket.id || required.decisionId !== ticket.decisionId
      || receipt.repository.toLowerCase() !== required.repository.toLowerCase() || receipt.head !== required.head || receipt.base !== required.base
      || receipt.operationId !== githubDraftOperationId(this.config.instanceId, required.workRef, required.repository, required.head, required.base))
      throw new Error('原工单尚未收到与本次交办、仓库及分支相符的已验证草稿回执。请让研发部在原工单交付并回传。')
  }
  private collectPredecessorChainArtifacts(startWorkRef: string | undefined, conversationId: string | undefined, releasedOnly = false): VerifiedArtifact[] {
    if (!startWorkRef || !conversationId) return []
    const collected: VerifiedArtifact[] = []
    const visited = new Set<string>()
    let currentRef: string | undefined = startWorkRef
    for (let depth = 0; currentRef && depth < 8 && !visited.has(currentRef); depth++) {
      visited.add(currentRef)
      const predWork = this.ledger.work(currentRef)
      if (!predWork || predWork.conversationId !== conversationId) break
      if (predWork.ticketId) {
        const predTicket = this.runtime.store.tickets.get(predWork.ticketId)
        if (!predTicket || !predTicket.ended) break
        const predOwn = this.taskFiles.links(this.config.instanceId, predTicket.id)
          .filter(item => !releasedOnly || predTicket.assignments.some(a => a.id === item.assignmentId && a.report?.state === 'ready'))
          .filter(item => Boolean(item.version && item.assignmentId))
          .map(item => ({ ...item, instanceId: this.config.instanceId, ticketId: predTicket.id }))
        const predDelegated = this.delegated.artifacts(predTicket.id, releasedOnly)
          .filter(item => Boolean(item.version && item.assignmentId))
        collected.unshift(...predOwn, ...predDelegated)
        const triggerMeta = this.runtime.store.triggers.get(predTicket.origin.triggerId)?.meta
        currentRef = typeof triggerMeta?.predecessorWorkRef === 'string' ? triggerMeta.predecessorWorkRef : undefined
      } else {
        currentRef = this.ledger.command(predWork.commandId)?.command.predecessorWorkRef
      }
    }
    return [...new Map(collected.map(item => [item.url, item])).values()]
  }
  predecessorArtifacts(ticket: Ticket): VerifiedArtifact[] {
    const triggerMeta = this.runtime.store.triggers.get(ticket.origin.triggerId)?.meta
    const startRef = typeof triggerMeta?.predecessorWorkRef === 'string' ? triggerMeta.predecessorWorkRef : undefined
    if (!startRef) return []
    const jarvisChan = ticket.channels.find(channel => channel.source === 'jarvis')
    const conversationId = (jarvisChan?.address as { conversationId?: string } | undefined)?.conversationId
      ?? (typeof triggerMeta?.conversationId === 'string' ? triggerMeta.conversationId : undefined)
    return this.collectPredecessorChainArtifacts(startRef, conversationId, isPullTicket(this.runtime.store, ticket))
  }
  predecessorArtifactsForWork(workRef: string): VerifiedArtifact[] {
    const work = this.ledger.work(workRef)
    if (!work) return []
    if (work.ticketId) {
      const ticket = this.runtime.store.tickets.get(work.ticketId)
      if (ticket) return this.predecessorArtifacts(ticket)
    }
    const startRef = this.ledger.command(work.commandId)?.command.predecessorWorkRef
    return this.collectPredecessorChainArtifacts(startRef, work.conversationId)
  }
  /** Legacy files may stay in their original local workspace, but are never evidence for a transfer. */
  handoffArtifacts(ticket: Ticket, localAssignment?: Assignment): ArtifactReference[] {
    if (localAssignment) {
      const current = this.runtime.store.tickets.get(ticket.id), assignment = current && latestAssignment(current)
      if (!current || !liveTicket(current) || assignment?.id !== localAssignment.id || this.delegated.remote(current, assignment)
        || !ticket.execution?.directory || relative(this.taskFiles.directory(ticket.id), realpathSync.native(ticket.execution.directory)) !== '')
        throw new Error('Local artifact reuse requires the current assignment in its original execution directory')
    }
    const pull = isPullTicket(this.runtime.store, ticket)
    const own = this.taskFiles.links(this.config.instanceId, ticket.id)
      .filter(item => !pull || ticket.assignments.some(a => a.id === item.assignmentId && a.report?.state === 'ready'))
      // An old index has neither version nor assignment. The local Worker is
      // already in that verified directory; it needs no copy or invented hash.
      .filter(item => !localAssignment || item.version || item.assignmentId)
      .map(item => ({ ...item, instanceId: this.config.instanceId, ticketId: ticket.id }))
    const predecessor = this.predecessorArtifacts(ticket)
    const published = [...predecessor, ...own, ...this.delegated.artifacts(ticket.id, pull)]
      .filter(item => !pull || item.version && item.assignmentId)
    const input = [...this.inbound.handoff(ticket, !!localAssignment), ...published.map(item => {
      if (!item.version || !item.assignmentId) throw new Error('Historical result has no verified version for handoff')
      return { instanceId: item.instanceId, ticketId: item.ticketId, assignmentId: item.assignmentId, version: item.version }
    })]
    const references = input.map(item => ArtifactReferenceSchema.parse(item))
    return [...new Map(references.map(item => [artifactIdentity(item), item])).values()]
  }
  /** Produce host-owned facts from the last authenticated readiness inspection. */
  private taskMaterials(input: TaskMaterialBindingInput): TaskMaterialBundle {
    const requirements = (input.declaredRequirements ?? []).map(item => TaskMaterialRequirementSchema.parse(item))
    const observed = this.readinessFacts.filter(item => input.targetInstanceIds.includes(item.instanceId))
    const facts = input.targetInstanceIds.flatMap(targetId => {
      const target = observed.find(item => item.instanceId === targetId)
      const observedAt = target ? new Date(target.observedAtMs).toISOString() : new Date().toISOString()
      return taskRequirementsForTarget(requirements, targetId).map(requirement => {
        const repository = target?.parent_repository
        if (requirement.kind === 'repository' && target && repository?.state === 'single_commit'
          && requirement.headSha === repository.commit && requirement.baseSha === undefined) {
          return { requirementId: requirement.id, targetInstanceId: input.targetInstanceIds.length > 1 ? targetId : undefined,
            state: 'verified' as const, resource: requirement.resource, repository: repository.repository, headSha: repository.commit,
            source: 'local-mirror' as const, principal: `manager:${targetId}`, observedAt }
        }
        const github = target?.github_source
        const state = requirement.kind === 'ci'
          ? github?.state === 'forbidden' ? 'forbidden' as const
            : github?.state === 'missing' || github?.state === 'disabled' ? 'missing' as const : 'unknown' as const
          : 'unknown' as const
        return { requirementId: requirement.id, targetInstanceId: input.targetInstanceIds.length > 1 ? targetId : undefined,
          state, resource: requirement.resource, observedAt,
          detail: state === 'unknown' ? 'No host adapter has verified the exact requested material' : undefined }
      })
    })
    return TaskMaterialBundleSchema.parse({ requirements, facts })
  }
  private async inspectReadiness(ceiling?: readonly string[]): Promise<ReadinessObservation[]> {
    if (!this.host.inspectDelegation || !this.config.delegationTargets?.length) {
      this.readinessFacts = []
      return []
    }
    try {
      const facts = InspectionSchema.array().parse(await this.host.inspectDelegation())
      if (new Set(facts.map(item => item.instanceId)).size !== facts.length) {
        this.readinessFacts = []
        return []
      }
      const observedAtMs = Date.now()
      const normalized = facts.flatMap(item => {
        const config = this.config.delegationTargets?.find(target => target.instanceId === item.instanceId)
        if (!config) return []
        const tools = item.tools.filter(tool => config.tools.includes(tool) && (!ceiling || ceiling.includes(tool)))
        return [{ ...item, observedAtMs, tools, parent_repository: tools.includes('read') ? item.parent_repository : { state: 'forbidden' as const },
          github_source: tools.includes('read') ? item.github_source ?? { state: 'unknown' as const } : { state: 'forbidden' as const } }]
      })
      this.readinessFacts = normalized
      return normalized
    } catch {
      this.readinessFacts = []
      return []
    } // Absent evidence never establishes access.
  }
  private async inspectGrants(ids: readonly string[], ceiling?: readonly string[]) {
    if (!this.host.inspectDelegation) return
    const facts = await this.inspectReadiness(ceiling)
    this.requireInspection(ids, facts)
    const grants = new Map(this.inspectTargets(ceiling, facts).map(target => [target.instanceId, target.tools]))
    if (ids.some(id => !grants.get(id)?.length)) throw new Error('The selected child has no current confirmed delegation grant')
    return grants
  }
  private requireInspection(ids: readonly string[], facts: Inspection[]) {
    if (!this.host.inspectDelegation) return
    for (const id of ids) {
      const fact = facts.find(item => item.instanceId === id)
      if (!fact || !['cold', 'running'].includes(fact.lifecycle) || !fact.tools.length)
        throw new Error('The selected child has no current confirmed delegation grant. Recheck readiness or report the missing capability.')
    }
  }
  private inspectTargets(ceiling: readonly string[] | undefined, facts: Inspection[]) {
    return (this.config.delegationTargets ?? []).flatMap(target => {
      const tools = target.tools.filter(tool => !ceiling || ceiling.includes(tool))
      if (!tools.length || !this.readyTargets.has(target.instanceId)) return []
      const fact = facts.find(item => item.instanceId === target.instanceId)
      if (!this.host.inspectDelegation) return [{ ...target, tools }]
      if (!fact || !['cold', 'running'].includes(fact.lifecycle) || !fact.tools.length) return []
      return [{ ...target, tools: fact.tools, readiness: fact }]
    })
  }
  private async prepareReviewCard(ticketId: string, id: string, text: string): Promise<string> {
    const stored = this.runtime.store.get(reviewCards(id))
    if (stored?.ticketId === ticketId) return stored.body
    if (!this.host.inspectDelegation || !this.config.delegationTargets?.length) return text
    await this.refreshDelegationCatalog().catch(() => {}) // Failed catalog clears readyTargets.
    const ticket = this.runtime.store.tickets.get(ticketId)
    const card = JSON.parse(text)
    const expected = card.retry_of_turn === undefined && card.retry_of_delivery === undefined
      ? card.review_id : retryRelay(card.review_id, card.retry_of_turn, card.retry_of_delivery)
    if (id !== expected || !ticket || latestAssignment(ticket)?.resultReviews?.at(-1)?.id !== card.review_id) return text
    const tools = this.workerCapabilities(ticket).tools
    const facts = await this.inspectReadiness(tools)
    const live = this.runtime.store.tickets.get(ticketId)
    if (!live || !liveTicket(live) || latestAssignment(live)?.resultReviews?.at(-1)?.id !== card.review_id) return text
    const previous = this.runtime.store.get(inspectionRecords(card.assignment_id))
    const changed = previous && facts.filter(now => {
      const then = previous.facts.find(old => old.instanceId === now.instanceId)
      return !then || !isDeepStrictEqual(now.parent_repository, then.parent_repository) || !isDeepStrictEqual(now.github_source, then.github_source)
        || !isDeepStrictEqual(then.tools, now.tools) || then.lifecycle === 'forbidden' && now.lifecycle !== 'forbidden'
    }).map(item => item.instanceId)
    const body = JSON.stringify({ ...card, execution_targets: this.inspectTargets(tools, facts), readiness_rule: isPullTicket(this.runtime.store, ticket) ? pullRule : readinessRule,
      ...(changed?.length ? { recheck_changed_targets: changed } : {}) })
    // Persist the exact payload before delivery. A lost response must never change an idempotent request.
    this.runtime.store.set(reviewCards(id), { ticketId, body })
    return body
  }
  /** Shared by normal reviews and missing-department resumes; no second execution starts before the old one is known quiet. */
  async prepareReview(ticketId: string, target?: string | readonly string[], assignmentId?: string, reviewId?: string, rework?: ResultRework[]): Promise<void> {
    const requestedTargets = Array.isArray(target) ? [...target] : (typeof target === 'string' && target ? [target] : [])
    if (requestedTargets.length) await this.refreshDelegationCatalog()
    const original = this.runtime.store.tickets.get(ticketId)
    const facts = requestedTargets.length && original ? await this.inspectReadiness(this.workerCapabilities(original).tools) : []
    this.requireInspection(requestedTargets, facts)
    for (const targetId of requestedTargets) {
      if (!this.config.delegationTargets?.some(item => item.instanceId === targetId) || !this.readyTargets.has(targetId)) {
        throw new Error('The selected child is not ready for remaining work')
      }
    }
    const ticket = this.runtime.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
    const review = assignment?.resultReviews?.at(-1)
    if (!ticket || !liveTicket(ticket) || !assignment || assignmentId && assignment.id !== assignmentId || !review || reviewId && review.id !== reviewId) throw new Error('Result review is no longer current')
    this.delegated.requireRework(ticket, requestedTargets, rework)
    if (this.delegated.remote(ticket, assignment)) return this.delegated.prepareReview(ticketId, assignment.id, review.id)
    // A newer note can invalidate this review without changing either ID. Never stop its worker for stale evidence.
    if (this.runtime.engine.pendingReview(ticket)?.id !== review.id) throw new Error('Result review is stale; read the current task and evidence')
    const stopping = this.stopLocalExecution(ticketId, assignment.id)
    if (!await stopping) throw new Error('The original Worker assignment changed while stopping execution')
    const current = this.runtime.store.tickets.get(ticketId)
    if (!current || this.runtime.engine.pendingReview(current)?.id !== review.id) {
      const cleanup = this.localCleanup.get(assignment.id)
      if (cleanup?.work === stopping && cleanup.settled && !this.retries.pending(ticket)) this.localCleanup.delete(assignment.id)
      throw new Error('Result review is stale; read the current task and evidence')
    }
    this.runtime.store.set(localHandoffs(assignment.id), { reviewId: review.id, evidenceRef: review.evidenceRef })
  }
  /** Review and retry share every cleanup invocation so no old stop can arrive after a replacement reuses the Worker Session. */
  private stopLocalExecution(ticketId: string, assignmentId: string): Promise<boolean> {
    const current = () => {
      const ticket = this.runtime.store.tickets.get(ticketId)
      return ticket && liveTicket(ticket) && latestAssignment(ticket)?.id === assignmentId ? ticket : undefined
    }
    const ticket = current()
    if (!ticket) return Promise.resolve(false)
    const context = fingerprint(ticket.inputs), prior = this.localCleanup.get(assignmentId)
    const native = this.options.native.executor, sessionId = `worker-${ticketId}`
    if (prior && (!prior.settled || prior.context === context && native.current(sessionId)?.status !== 'running')) return prior.work
    this.host.withdrawWorker?.(ticketId, assignmentId)
    const entry = { context, settled: false, work: Promise.resolve(false) }
    entry.work = (async () => {
      if (native.current(sessionId)) await native.cancel(sessionId, false)
      if (!current()) return false
      await native.stopBackground(sessionId, 'The owning organization is arranging replacement work', false)
      if (!current()) return false
      if (native.current(sessionId)) {
        await native.whenIdle(sessionId)
        if (!current()) return false
        if (!await native.untilQuiet(sessionId, AbortSignal.timeout(1000)) || (await native.runningJobs(sessionId)).length || native.current(sessionId)?.status !== 'idle')
          throw new Error('The original Worker execution cleanup has not completed')
      }
      await this.options.native.sessions.flush()
      return !!current()
    })().then(result => { entry.settled = true; return result }, error => { if (this.localCleanup.get(assignmentId) === entry) this.localCleanup.delete(assignmentId); throw error })
    this.localCleanup.set(assignmentId, entry)
    return entry.work
  }
  /** Catch up a catalog addition already committed by the host before validating the unchanged relationships. */
  async prepareCapabilityConfiguration(targets: readonly Capability[]): Promise<void> {
    const known = new Set((this.config.delegationTargets ?? []).map(target => target.instanceId))
    // A failed host commit may replay configuration after this owner updated its
    // tools. Do not compare that new descriptor with the still-old host tools.
    if (targets.some(target => !known.has(target.instanceId))) await this.refreshDelegationCatalog()
  }
  /** Called synchronously under the frozen owner after both business and native work have drained. */
  configureCapabilities(input: { workerTools: string[]; workerSkills: string[]; delegationTargets: Capability[]; delegationLimits: DelegationLimit[] }): void {
    const previous = new Map((this.config.delegationTargets ?? []).map(target => [target.instanceId, target]))
    if (input.delegationTargets.length !== previous.size || new Set(input.delegationTargets.map(target => target.instanceId)).size !== previous.size
      || input.delegationTargets.some(target => {
        const prior = previous.get(target.instanceId)
        return !prior || target.organizationName !== prior.organizationName || target.description !== prior.description
          || target.tools.some(tool => !input.workerTools.includes(tool))
      })) throw new Error('Worker capability configuration cannot change delegation relationships or organization identities')
    this.inbound.validateCapabilityLimits(input.delegationLimits, input.workerTools)
    const limits = new Map(input.delegationLimits.map(limit => [limit.sourceInstanceId, limit.tools]))
    this.runtime.store.atomic(() => {
      // Include ended tickets: their authorized continuation must not acquire a
      // newly enabled capability, or regain one removed by an earlier change.
      for (const ticket of this.runtime.store.tickets.list()) {
        const current = this.workerCapabilities(ticket)
        const basis = ticket.mandate.basis, parentTools = basis.via === 'delegation' ? limits.get(basis.delegation.parentInstanceId) ?? [] : undefined
        this.runtime.store.set(workerCapabilities(ticket.id), WorkerCapabilityBindingSchema.parse({ version: 2,
          tools: current.tools.filter(tool => input.workerTools.includes(tool) && (!parentTools || parentTools.includes(tool))),
          skills: current.skills.filter(skill => input.workerSkills.includes(skill)) }))
      }
      this.delegated.narrowCapabilities(input.workerTools, input.delegationTargets)
      this.inbound.configureCapabilityLimits(input.delegationLimits, input.workerTools)
    })
    this.config.workerTools = [...input.workerTools]
    this.config.workerSkills = [...input.workerSkills]
    this.config.delegationTargets = structuredClone(input.delegationTargets)
  }
  /** Additions and unused-target initialization preserve every existing task's bound descriptor. */
  private refreshDelegationCatalog(): Promise<void> {
    return this.catalogRefresh ??= this.readDelegationCatalog().catch(error => {
      this.readyTargets = new Set(); throw error
    }).finally(() => { this.catalogRefresh = undefined })
  }
  private async readDelegationCatalog(): Promise<void> {
    if (!this.host.delegate || !this.host.delegationCatalog) { this.readyTargets = new Set(); return }
    const catalog = DelegationCatalogSchema.parse(await this.host.delegationCatalog())
    const byId = new Map(catalog.targets.map(target => [target.instanceId, target]))
    const identity = (target: Capability) => JSON.stringify(CapabilitySchema.parse(target))
    for (const target of this.config.delegationTargets ?? []) {
      const current = byId.get(target.instanceId)
      if (!current) throw new Error('A running delegation catalog may only add targets')
      if (identity(current) === identity(target)) continue
      const bound = this.delegated.hasTarget(target.instanceId)
        || this.runtime.store.tickets.list().some(ticket => ticket.assignments.some(assignment =>
          assignment.executionTarget === target.instanceId || assignment.executionTargets?.includes(target.instanceId))
          || this.delegated.selected(ticket.origin.triggerId) === target.instanceId)
      if (bound || identity({ ...current, tools: target.tools }) !== identity(target)) throw new Error('A running delegation catalog may only add targets or initialize an unbound target capability')
    }
    for (const target of catalog.targets) {
      if (target.instanceId === this.config.instanceId || target.tools.some(tool => !this.config.workerTools.includes(tool)))
        throw new Error('Delegation catalog exceeds the current organization capability')
    }
    this.config.delegationTargets = catalog.targets
    this.readyTargets = new Set(catalog.readyInstanceIds)
  }
  /** The original admission owner is available without consuming or disturbing current work. */
  delegationReady(admittedId?: string): boolean {
    const available = !this.options.managementOnly && !this.draining && !this.closing && !this.runtime.lifetime.aborted
      && this.runtime.configured() && !this.runtime.store.settings().paused
      && (admittedId === undefined ? !this.capabilityDrain.operationId && !this.capabilityDrain.frozen : this.capabilityDrain.prepare(admittedId))
    if (!available) return false
    try { return [this.config.stateDir, this.config.workspace, executionRoot(this.runtime.store.settings(), this.runtime.machine.stateDir)]
      .every(directory => statSync(directory).isDirectory()) }
    catch { return false }
  }
  /** The existing Gateway ledger owns original-conversation delivery and durable semantic deduplication. */
  reconcileDepartmentNotices(): void {
    // Gateway associations can change independently of the Store. Always reread them, but
    // skip tickets proven to have no waits at this committed revision. Never cache a delivery.
    const revision = delegationScanVersion(this.runtime.store)
    const previous = revision !== undefined && this.noDepartmentWaits?.revision === revision
      ? this.noDepartmentWaits.tickets : undefined
    const empty = new Set<string>()
    for (let offset = 0;; offset += 20) {
      const works = this.ledger.works('', offset, 20)
      for (const work of works) {
        if (!work.ticketId) continue
        const waits = previous?.has(work.ticketId) ? [] : this.departmentWaitsForTicket(work.ticketId)
        if (!waits.length) empty.add(work.ticketId)
        for (const wait of waits) {
          const identity = `${work.workRef}:department:${wait.id}`
          this.ledger.receiveEvent(`department:${wait.id}`, wait, { id: identity, semanticKey: identity, workRef: work.workRef,
            conversationId: work.conversationId, kind: 'message', at: wait.at, actionable: true,
            text: `原工单正在等待“${wait.ownerOrganizationName}”（${wait.ownerInstanceId}）下能承担以下职责的直属部门就绪：${wait.responsibility}。所需工具：${wait.requiredTools.join('、')}。如已有对应部门，请检查运行状态和工具权限。如尚未设置，可创建并配置该部门。部门就绪后会在原工单核对职责和授权，符合条件时自动继续。` })
        }
      }
      if (works.length < 20) break
    }
    if (revision !== undefined && revision === delegationScanVersion(this.runtime.store))
      this.noDepartmentWaits = { revision, tickets: empty }
  }
  workerDecisionsForTicket(ticket?: Ticket) {
    if (!ticket) return []
    const rows = [...workerDecisionHistory(this.runtime.store, ticket, this.config.instanceId), ...this.delegated.workerDecisions(ticket.id)]
    return [...new Map(rows.map(row => [row.id, row])).values()].sort((a, b) => a.at.localeCompare(b.at))
  }
  departmentWaitsForTicket(ticketId: string) {
    const downstreamWaits = this.delegated.results(ticketId).flatMap(snapshot => verifiedDepartmentWaits(snapshot))
    return [...this.departments.forTicket(ticketId), ...downstreamWaits]
  }
  private departmentTargets(ticket: Ticket): Capability[] {
    const tools = this.workerCapabilities(ticket).tools
    return (this.config.delegationTargets ?? []).filter(target => this.readyTargets.has(target.instanceId))
      .map(target => ({ ...target, tools: target.tools.filter(tool => tools.includes(tool)) }))
  }
  /** Called by the existing process reconciliation owner; there is no additional background task or service. */
  async reconcileDepartments(): Promise<void> {
    if (!this.departments.active().length || !this.delegationReady()) return
    await this.refreshDelegationCatalog()
    this.departments.reconcile(ticket => this.departmentTargets(ticket))
  }
  close(): Promise<void> { return this.closing ??= this.shutdown() }
  get shuttingDown(): boolean { return this.draining }
  /** Fence original admission and drain the original pass/source owners without closing their Store. */
  beginShutdown(): Promise<void> {
    this.draining = true
    return this.quiescing ??= (async () => {
      await Promise.allSettled(this.sourceScopes.reverse().map(scope => scope.dispose()))
      await this.runtime.passes.stop()
    })()
  }
  private async shutdown(): Promise<void> {
    try {
      // Source loops release before their Core owner, retaining the original poll cursors and cancellation behavior.
      await this.beginShutdown()
      await this.runtime.stop()
    } finally { this.unregister?.(); this.ledger.close() }
  }
}
