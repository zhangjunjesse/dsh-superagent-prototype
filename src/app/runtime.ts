/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { lockSync } from 'proper-lockfile'
import { Engine, key, latestAssignment, threadKey, reasonText, type Assignment, type EngineForSettings, type EngineOptions, type Executor, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, executionRoot, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId, type ExecutorHost } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor, type InitialTarget, type InspectedTools } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import type { TaskMaterialRequirement } from '../process-runtime/task-materials.ts'
import { Effects, Later } from './effects.ts'
import { Prompts } from './prompts.ts'
import { managementApi, registerHttp, type HttpHost, type ManagementRequest } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup, type SetupHost } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions, type SessionsHost } from './sessions.ts'
import { ScopedRouter, type RouterWork } from './scoped-router.ts'
import { Settings } from './settings.ts'
import { GithubConnection } from './github-connection.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, routerCanReply, type MainToolsHost } from './tools/main.ts'
import { recordWorkerDecisions } from './worker-decisions.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import type { RuntimeNativePorts } from './runtime-ports.ts'
import { MachineSettings } from './machine-settings.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()
export interface RuntimeOptions {
  routerWork?(trigger: Trigger, ticket?: Ticket): Pick<RouterWork, 'workRef' | 'task'> | undefined
  routerOwnerActive?(): boolean
  checkWorkerOperation?: SessionsHost['checkWorkerOperation']
  materialFetch?: Pick<import('../process-runtime/material-fetch.ts').MaterialFetch, 'tools' | 'read' | 'authorizePath'>
  delegationView?: ResourceHost['delegationView']
  native?: RuntimeNativePorts
  setup?: Pick<SetupHost, 'native' | 'allowLocal'>
  /** Observes the original setup and Session readiness, without replacing any lifecycle checks. */
  startup?: SetupHost['startup']
  /** Management mode owns the same Store lock, without starting Sessions, Sources or business effects. */
  managementOnly?: boolean
  registerHttp?: boolean
  machineSettings?: boolean
  /** Trusted adoption may retain a pre-existing master Session's original directory. */
  masterDirectory?: string
  /** Adoption must match a persisted master; never synthesize a replacement for damaged history. */
  expectedMasterId?: string
  /** New local/task ingress must not run a repository prepare command without repository authority. */
  localTasks?: boolean
  prepareTicketWorkspace?: ExecutorHost['prepareTicketWorkspace']
  releaseTicketWorkspace?: ExecutorHost['releaseTicketWorkspace']
  /** Execution ownership remains fixed when the original local Executor recovers persisted tickets. */
  localTicket?(ticket: Ticket): boolean
  workerTools?(ticket: Ticket): readonly string[]
  workerSkills?(ticket: Ticket): readonly string[]
  /** Re-evaluated at each real assembly. An installation cannot inherit an unrelated task's grant. */
  promptContext?: SessionsHost['promptContext']
  parentRepository?: ExecutorToolsHost['parentRepository']
  githubDraft?: ExecutorToolsHost['githubDraft']
  modelVerificationTools?: ExecutorToolsHost['modelVerificationTools']
  researchTools?: ExecutorToolsHost['researchTools']
  engine?: Pick<EngineOptions, 'delegation' | 'resumeCompletedCommands' | 'admission' | 'resultReview' | 'retry' | 'localRecovery'>
  /** Freezes launches/continuations for an exact forced-stop confirmation; replies remain available. */
  executionHeld?(): boolean
  lifecycleStopping?(): boolean
  beforeWorkerFile?(ticket: Ticket, nativeFileAssignment?: string): void
  beforeWorkerResume?(): Promise<void>
  /** Exact owner check for durable cancellation of an already staged/accepted native input. */
  authorizeCapabilityStop?(operationId: string): void
  scope?: EngineOptions['scope']
  executor?(local: DshExecutor): Executor
  prepareTicket?: EngineOptions['prepareTicket']
  routing?: {
    prepareReviewCard?(ticketId: string, requestId: string, text: string): Promise<string>
    targets(trigger: Trigger): readonly unknown[] | Promise<readonly unknown[]>
    /** Refresh trusted availability before the synchronous target selection transaction. */
    prepare?(triggerId: string, target?: InitialTarget): Promise<void | InspectedTools>
    select(triggerId: string, target?: InitialTarget, materialRequirements?: readonly TaskMaterialRequirement[], inspected?: InspectedTools): void
    prepareAcceptance?: MainToolsHost['prepareAcceptance']
    prepareReview?: MainToolsHost['prepareReview']
    checkRouterRetry?: MainToolsHost['checkRouterRetry']
  }
  confirmHelp?: ExecutorToolsHost['confirmHelp']
  prepareResearch?: ExecutorToolsHost['prepareResearch']
  workerDecisionOwner?: { instanceId: string; organizationName: string }
  reportArtifacts?: ExecutorToolsHost['reportArtifacts']
  prepareHandoff?(ticket: Ticket, assignment: Assignment, register: (verify: () => void) => void): Promise<unknown[]>
  waitForDepartment?: MainToolsHost['waitForDepartment']
  resolveHelp?: MainToolsHost['resolveHelp']
  holdForDepartment?: MainToolsHost['holdForDepartment']
  deferDepartment?: MainToolsHost['deferDepartment']
  resumeDepartment?: MainToolsHost['resumeDepartment']
  reportMissingDepartment?: ExecutorToolsHost['reportMissingDepartment']
  /** Runs after Store/composition is established, before initialize resolves setup. */
  initialize?(runtime: Runtime): void
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly githubConnection: GithubConnection
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly machineSettings?: MachineSettings
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void, private readonly options: RuntimeOptions = {}) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    Store.ensureDirectory(machine.stateDir)
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      options.native?.bindStore?.(store)
      if (options.machineSettings) { this.machineSettings = new MachineSettings(store, machine); this.machine = machine = this.machineSettings.machine }
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart, startup: options.startup, ...options.setup })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const persistedMaster = store.get(KV.runtime.masterId)
      if (options.expectedMasterId && persistedMaster !== options.expectedMasterId) throw new Error('The original persisted master Session identity is missing or different')
      const masterId = this.masterId = persistedMaster ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (!options.managementOnly && kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { materialFetch: options.materialFetch, delegationView: options.delegationView, store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx, native: options.native?.sessions,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      let routerTools: MainToolsHost | undefined
      const scopedRouter = options.native && options.routerWork && !options.managementOnly
        ? new ScopedRouter(store, options.workerDecisionOwner?.instanceId ?? 'standalone') : undefined
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        scoped: scopedRouter && { router: scopedRouter, store, work: options.routerWork!, active: options.routerOwnerActive,
          candidate: id => this.engine.candidate(id), delivered: id => this.engine.candidateDelivered(id) },
        prepareReviewCard: options.routing?.prepareReviewCard,
        cancelRouterSession: sessionId => this.options.native?.executor.cancel(sessionId, false),
        native: options.native?.sessions, masterDirectory: options.masterDirectory ?? machine.stateDir, workerTools: options.workerTools, workerSkills: options.workerSkills,
        promptContext: input => {
          const trigger = input.trigger ?? (input.ticket && sourceTrigger({ store }, input.ticket))
          if (options.promptContext) return options.promptContext({ ...input, trigger })
          const github = setup.configured() && !!setup.deployment.github
          const source = trigger?.source ?? (github ? 'github' : feishu() ? 'feishu' : undefined)
          const channelProfile = source === 'delegation' ? 'internal_delegation'
            : source === 'github' || source === 'feishu' ? source : 'standalone'
          // Original single-repository installations have no project broker. Keep their source
          // protocols, but never convert a linked repository or a read-only tool set into write access.
          const tools = input.ticket && options.workerTools?.(input.ticket)
          const writable = !tools || tools.some(tool => tool === 'write' || tool === 'edit')
          const repoRole = github && (source === 'github' || source === 'feishu')
            ? writable ? 'branch-write' : 'read-verify' : 'none'
          return { channelProfile, repoRole }
        },
        nativeEnvironment: () => setup.workerEnvironment, skillDirectory: () => executionRoot(store.settings(), machine.stateDir),
        localTicket: options.localTicket, executionHeld: options.executionHeld, beforeWorkerFile: options.beforeWorkerFile, materialFetch: options.materialFetch,
        checkWorkerOperation: options.checkWorkerOperation,
        authorizeCapabilityStop: options.authorizeCapabilityStop,
        mayResumeWorker: (ticketId, assignmentId, launch) => this.engine.mayResumeWorker(ticketId, assignmentId, launch),
        router: () => this.engine.router,
        retryReview: target => {
          const ticket = store.tickets.get(target.ticketId), assignment = ticket && latestAssignment(ticket)
          const review = assignment?.resultReviews?.at(-1)
          if (ticket && assignment?.id === target.assignmentId && review?.id === target.id)
            options.engine?.resultReview?.request(ticket, assignment, review, target)
        },
        sourceContext: (sessionId, triggerId) => {
          const trigger = store.triggers.get(triggerId)
          if (!trigger || sessionId !== masterId && sessions.routerTrigger(sessionId)?.id !== triggerId)
            throw new Error('Source context is not owned by this assessment Session')
          const deployed = setup.deployment
          return { trigger, settings: store.settings(), deployment: { stateDir: deployed.stateDir, repository: deployed.repository,
            github: deployed.github, feishu: deployed.feishu }, environment: setup.commandEnvironment }
        },
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        routerCanReply: () => routerCanReply(store),
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(routerTools ?? this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        resolveModel: options.native?.sessions.resolveModel.bind(options.native.sessions),
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.githubConnection = new GithubConnection({ stateDir: machine.stateDir, settings: this.settings, lifetime: this.lifetime })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        native: options.native?.executor, delegationView: options.delegationView, workerEnvironment: () => setup.workerEnvironment,
        localTicket: options.localTicket, prepareHandoff: options.prepareHandoff,
        prepareTicketWorkspace: options.prepareTicketWorkspace, releaseTicketWorkspace: options.releaseTicketWorkspace,
        // The project owner receives the complete command above. The original directory bootstrap
        // belongs to GitHub; unrelated standalone local tasks must never clone its repository.
        allowDirectoryCommand: ticket => !options.localTasks || sourceTrigger({ store }, ticket)?.source === 'github',
        workspaceContext: options.localTasks ? ticket => ({ kind: sourceTrigger({ store }, ticket)?.source === 'github' ? 'github' : 'local',
          directory: ticket.execution?.directory ?? '', ...(sourceTrigger({ store }, ticket)?.source === 'github' ? { repository: setup.deployment.repository } : {}) }) : undefined,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused() || options.executionHeld?.() === true, environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      // A decision on any member of a batch creates a ticket owned by its primary trigger.
      const primary = (id: string) => {
        const trigger = store.triggers.get(id)
        const evaluation = trigger && store.threads.get(threadKey(trigger.threads[0]!))?.evaluating
        return evaluation?.triggerIds.includes(id) ? evaluation.primary ?? evaluation.triggerIds.at(-1)! : id
      }
      const routing = options.routing
      const prepareTarget = routing?.prepare && (async (id: string, target?: InitialTarget) => {
        const checked = primary(id)
        const inspected = await routing.prepare!(checked, target)
        sessions.checkRouterCommand()
        if (primary(id) !== checked) throw new Error('Candidate ownership changed during target preparation')
        return inspected
      })
      // Engine.decide and prepareTicket run synchronously in the same transaction. A policy
      // reassessment must commit its requeue without committing a destination for a future ticket.
      let onAccepted: ((ticket: Ticket) => void) | undefined
      const selectTarget = routing && ((id: string, target: InitialTarget | undefined, run: () => ReturnType<Engine['decide']>,
        materialRequirements?: readonly TaskMaterialRequirement[], inspected?: InspectedTools) => store.atomic(() => {
        const owner = primary(id)
        if (onAccepted) throw new Error('Nested target selection')
        let created = false
        onAccepted = ticket => {
          if (ticket.origin.triggerId !== owner) throw new Error('Candidate ownership changed during ticket creation')
          routing.select(owner, target, materialRequirements, inspected)
          created = true
        }
        let decision
        try { decision = run() } finally { onAccepted = undefined }
        if (decision.kind !== 'accept' || !decision.ticketId) return decision
        const ticket = store.tickets.get(decision.ticketId)
        if (!ticket) throw new Error('Accepted ticket is missing')
        // Replays still have to match the fixed target of the original batch owner.
        if (!created) routing.select(ticket.origin.triggerId, target, materialRequirements, inspected)
        if (Array.isArray(target)) {
          const saved = ticket.assignments[0]?.executionTargets
          if (!saved || saved.length !== target.length || saved.some((id, index) => id !== target[index]))
            throw new Error('The accepted assignment has different fixed parallel targets')
        }
        return decision
      }))
      const decide: Engine['decide'] = (...args) => sessions.applyRouterCommand(() => this.engine.decide(...args))
      this.assessor = new MasterAssessor({ engine: { decide, candidate: id => this.engine.candidate(id),
        candidateDelivered: id => this.engine.candidateDelivered(id) }, commands, get deployment() { return setup.deployment }, effects,
        image: options.native ? (sessionId, trigger, message, imageKey, signal) => options.native!.sessions.readSourceImage(sessionId,
          { trigger, message, imageKey, stateDir: machine.stateDir }, signal) : undefined,
        settings: () => store.settings(), paused: () => this.paused() || options.executionHeld?.() === true, threadContext: trigger => sources.threadContext(trigger),
        interruptedTurn: id => sessions.interruptedAssessment(id),
        resumeAssessment: async (triggerId, evalId, threadKey, turn) => {
          const current = () => {
            const evaluation = store.threads.get(threadKey)?.evaluating
            const disposition = store.triggers.disposition(triggerId)
            if (evaluation?.id !== evalId || !evaluation.delivered || !evaluation.triggerIds.includes(triggerId)
              || disposition?.evalId !== evalId || disposition.consumption) return false
            // Reassessment preserves the previous transient decision on this trigger.
            if (disposition.decisionId) {
              const prior = store.decisions.get(disposition.decisionId)
              if (!prior || prior.evalId === evalId || prior.kind !== 'unavailable' || prior.threadKey !== threadKey
                || !prior.triggerIds.includes(triggerId)) return false
            }
            if (evaluation.pausedAt || this.paused() || options.executionHeld?.() || this.closing()) throw new Later('Assessment suspended')
            return Date.parse(evaluation.deadline) > Date.now()
          }
          if (!current() || sessions.interruptedAssessment(evalId) !== turn || options.native?.sessions.current(masterId)?.status !== 'idle') return
          // Resume the same Eval without replaying its card, resetting its clock or creating a second decision.
          const text = JSON.stringify({ kind: 'resume_candidate', trigger_id: triggerId, eval_id: evalId,
            next_action: 'The previous turn was interrupted. Continue the still-pending candidate under its original constraints. Check its current status before deciding.' })
          await sessions.prompt(masterId, 'resume-candidate:' + evalId + ':' + turn, text, 'steer', () => {
            if (!current()) throw new Error('Interrupted assessment is no longer active')
          })
        },
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: async candidate => ({ ...await candidateCard(links, candidate),
          ...(options.routing ? { execution_targets: await options.routing.targets(candidate.triggers[0]!) } : {}) }),
        prepareTarget, selectTarget })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor } = this, executor = options.executor?.(this.executor) ?? this.executor
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: options.scope ?? sources, policy, assessor, executor,
        ...options.engine,
        managedCommand: trigger => trigger.source === 'jarvis' ? sources.kind(trigger.source)?.managedCommand?.(trigger) : undefined,
        outbox, prepareTicket: (ticket, outcome) => {
          onAccepted?.(ticket)
          const prepared = this.executor.prepare(ticket, outcome)
          return options.prepareTicket ? options.prepareTicket(prepared, outcome) : prepared
        }, emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      if (scopedRouter) engine.router.requests = scopedRouter
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); sessions.resumeRouter(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { materialTools: (ticket: Ticket) => options.materialFetch?.tools(ticket) ?? [], context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        parentRepository: options.parentRepository, githubDraft: options.githubDraft, researchTools: options.researchTools,
        modelVerificationTools: options.modelVerificationTools,
        prepareTarget, selectTarget,
        prepareReview: options.routing?.prepareReview,
        checkRouterRetry: options.routing?.checkRouterRetry,
        prepareAcceptance: options.routing?.prepareAcceptance,
        confirmHelp: options.confirmHelp, prepareResearch: options.prepareResearch, reportArtifacts: options.reportArtifacts,
        reportDecisions: (ticket, inputs) => recordWorkerDecisions(store, ticket,
          options.workerDecisionOwner ?? { instanceId: 'standalone', organizationName: 'Superagent' }, inputs),
        waitForDepartment: options.waitForDepartment,
        resolveHelp: options.resolveHelp,
        holdForDepartment: options.holdForDepartment, deferDepartment: options.deferDepartment, resumeDepartment: options.resumeDepartment,
        reportMissingDepartment: options.reportMissingDepartment,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      if (scopedRouter) {
        // Keep the existing command handlers. The Engine mutation and the scoped decision share a Store transaction.
        const commands: MainToolsHost['engine'] = {
          decide, attach: (...args) => sessions.applyRouterCommand(() => engine.attach(...args)),
          resolveResultReview: (...args) => sessions.applyRouterCommand(() => engine.resolveResultReview(...args)),
          reply: engine.reply.bind(engine), note: engine.note.bind(engine), requestStatus: engine.requestStatus.bind(engine),
          stopTicket: engine.stopTicket.bind(engine), retryTicket: engine.retryTicket.bind(engine),
          reevaluate: engine.reevaluate.bind(engine), unsubscribe: engine.unsubscribe.bind(engine), dismiss: engine.dismiss.bind(engine),
        }
        routerTools = Object.assign(Object.create(this.toolHost), { engine: commands })
      }
      if (options.initialize) {
        options.initialize(this)
        // A synchronous failure in the enclosing owner can stop us before this turn.
        this.ready = Promise.resolve().then(() => this.closing() ? undefined : this.initialize())
      } else this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  /** Replay only a previously authorized standalone result through the normal report transaction. */
  async resumeResearchReport(ticket: Ticket, assignmentId: string, summary: string, artifacts: unknown): Promise<void> {
    this.lifetime.throwIfAborted()
    const report = executorTools(this.toolHost, ticket).find(tool => tool.name === 'orchestrator_report')
    if (!report) throw new Error('Worker report unavailable')
    await report.execute(report.schema.parse({ state: 'ready', summary, artifacts }), this.lifetime, assignmentId)
  }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  async pump(): Promise<void> {
    await this.passes.pump()
    // Let ready in-process candidate cards reach the agent before returning the pass.
    // Never wait for a slow source lookup or a Worker prepare command.
    if (!this.options.native && this.effects.pending('assessment')) await setImmediate()
  }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  management(request: ManagementRequest) { return managementApi(this.httpHost())(request) }
  private closing(): boolean {
    return this.closingFlag || this.options.lifecycleStopping?.() === true || this.options.native?.executor.lifecycleStopping?.() === true
  }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    if (this.options.registerHttp !== false) this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    if (this.options.managementOnly) {
      this.runtimeHealth.set({ state: 'paused', detail: 'Management only; business processing is stopped', at: now() })
      return
    }
    await this.options.startup?.({ stage: 'sessions', status: 'running' })
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensureRouters(this.options.masterDirectory ?? this.machine.stateDir)
    await this.options.startup?.({ stage: 'sessions', status: 'complete' })
    await this.options.startup?.({ stage: 'finalizing', status: 'running' })
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    await this.options.beforeWorkerResume?.()
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    await this.options.startup?.({ stage: 'finalizing', status: 'complete' })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      machineSettings: this.machineSettings,
      githubConnection: this.githubConnection,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() },
      models: () => this.options.native ? this.options.native.sessions.modelCatalog() : this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      if (!this.options.managementOnly) this.engine.pauseEvalsForShutdown()
      await this.githubConnection.drain()
      const ids = [this.masterId, ...this.sessions.activeRouterSessions(), ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      if (this.options.managementOnly) {
        await Promise.allSettled([passes, this.effects.drain()])
      } else if (this.options.native) {
        const loaded = ids.filter(id => this.options.native!.executor.current(id))
        await Promise.allSettled(loaded.map(id => this.options.native!.executor.cancel(id, true)))
        await Promise.allSettled([passes, this.effects.drain(), ...loaded.map(id => this.options.native!.executor.whenIdle(id))])
      } else {
        const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
        for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
        await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      }
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      if (!this.options.managementOnly) await this.executor.shutdown()
      await this.sessions.drainRouter()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      if (this.options.native) await this.options.native.sessions.flush()
      else await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
