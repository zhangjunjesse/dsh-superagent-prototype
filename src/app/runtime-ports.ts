/** Native DSH boundary for the original application mechanisms.
 *
 * The application owns Store/Engine/Settings/Prompts and original execution rules. A transport
 * implements these ports with real DSH Agents, AgentDelivery, jobs and subagents in the host.
 * A session view is an observation, never authority to execute a tool or deliver new work.
 */
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { RoleModel } from '../policy.ts'
import type { Trigger } from '../core/index.ts'
import type { Settings } from '../policy.ts'
import type { Deployment } from '../deployment.ts'
import type { Store } from './store.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'

export interface NativeSession { id: string; status: 'idle' | 'running' }
export type NativeDeliveryMode = 'queue' | 'steer' | { inject: string }
export interface NativeTool { name: string; description: string; parameters: Record<string, unknown> }
export interface NativeSkill { name: string; description: string; content: string; resourceDirectory?: string }
/** Current identity and native tool ceiling only. Never substitutes for a bound Session policy. */
export interface NativeSessionAuthority {
  sessionId: string; role: 'orchestrator' | 'worker'; ticketId?: string; assignmentId?: string;
  routerStopCandidate?: true;
  documentOnly?: true;
  /** Original role limits intersected with configured organization/mandate capabilities. */
  allowedTools: string[];
}
export interface NativeSessionPolicy extends NativeSessionAuthority {
  /** A previous receipt may no longer authorize restarting the current Worker's cancelled turn. */
  userCancelled?: true;
  /** Launch identity identifies pending initial inputs. Every queue entry requires live owner eligibility. */
  assignmentRequestId?: string;
  mayResumeWorker?: boolean;
  cwd: string;
  promptRevision: number; prompt: string; complete: boolean;
  /** Original Settings/environment.root, sampled with this policy; distinct from a ticket's cwd. */
  skillDirectory: string;
  skills: NativeSkill[]; tools: NativeTool[];
  /** Organization-selected native skills; loading a skill never grants its referenced tools. */
  selectedSkills?: string[];
  initialModel: RoleModel | null;
  environment: Record<string, string | undefined>;
}
/** Live reasoning advances the idle clock without counting as a completed response. */
export function isRouterActivity(frame: AssistantStreamFrame): boolean {
  if (frame?.type !== 'chunk') return false
  const { chunk } = frame
  switch (chunk?.type) {
    case 'reasoning-delta':
    case 'text-delta': return !!chunk.text.trim()
    case 'tool-call-delta': return !!(chunk.name?.trim() || chunk.argumentsDelta.trim())
    case 'block-start': return chunk.blockType === 'tool-call'
    case 'block-end': return chunk.block.type === 'tool-call' || chunk.block.type === 'text' && !!chunk.block.text.trim()
    default: return false
  }
}

export type NativeSessionEvent =
  /** Transient stream activity only. No message content or terminal result crosses this boundary. */
  | { kind: 'activity'; sessionId: string }
  /** Captured synchronously on real attachment and ordered before subsequent native events. */
  | { kind: 'restored'; sessionId: string; status: 'idle' | 'running'; inboxEmpty?: boolean;
    /** An idle Router has queued messages but no input currently claimed by the native agent. */
    inboxClaimsEmpty?: true;
    /** Only host-acknowledged next-step notices, with no pending turn or claimed input. */
    passiveReviewInbox?: true; events: readonly SessionEvent[] }
  | { kind: 'status'; sessionId: string; status: 'idle' | 'running'; cancelled: boolean; lifecycleStopping?: true;
    /** Only a running event emitted synchronously by that exact native inbox insertion. */
    deliveryMessageId?: string }
  | { kind: 'claimed'; sessionId: string; human: boolean }
  | { kind: 'event'; sessionId: string; event: SessionEvent; internalCancellation?: true }
  | { kind: 'error'; sessionId: string; error: unknown; lifecycleStopping?: true }
  | { kind: 'disposed'; sessionId: string }

export interface NativeSessionCallbacks {
  /** Called before each real prompt assembly; bind=true persists its original prompt revision. */
  policy(sessionId: string, bind: boolean, queueRequestId?: string): Promise<NativeSessionPolicy> | NativeSessionPolicy;
  /** Synchronous live lookup for native Worker shell invocations. Authorize still runs separately. */
  operationPolicy(sessionId: string): NativeSessionAuthority;
  /** Validate against the actual owner before native execution, never a copied Ticket. */
  authorize(sessionId: string, operation: 'request' | 'tool' | 'delivery', toolName?: string,
    fileInvocation?: { assignmentId?: string; nativeFileAccess: boolean; materialPath?: string }, invocationAssignment?: string): Promise<void | { materialRead: true }> | void;
  /** Synchronously authorize receipt cancellation; the transport writes its terminal receipt without an await. */
  authorizeCapabilityStop(operationId: string): void;
  /** Synchronous owner state for atomic receipt arbitration; never grants execution authority. */
  capabilityFrozen(): boolean;
  tool(sessionId: string, name: string, args: unknown, signal: AbortSignal, assignmentId?: string, nativeFileAccess?: boolean): Promise<unknown>;
  event(event: NativeSessionEvent): void;
  /** Resolved from the actual instance owner for an already-scoped source image read. */
  sourceContext?(sessionId: string, triggerId: string): NativeSourceContext;
}
export interface NativeSourceContext {
  trigger: Trigger; settings: Settings;
  deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'feishu'>;
  environment: Record<string, string | undefined>;
}

export interface SessionNativePort {
  /** Attest that the original live native Worker can still read and write during a draft search. */
  assertResearchDraftAccess?(sessionId: string, assignmentId: string, signal: AbortSignal): Promise<void>;
  /** Installation is scoped to one durable instance binding and is released on owner shutdown. */
  install(callbacks: NativeSessionCallbacks): () => void;
  /** New/rebound Agents publish their actual restored snapshot through the ordered event journal;
   * its owner acknowledgment precedes this return, so a separate history read cannot overwrite newer events.
   */
  ensure(input: { sessionId: string; cwd: string; title: string; role: 'orchestrator' | 'worker'; model: RoleModel | null;
    recoverAssignmentId?: string }): Promise<NativeSession>;
  /** Conservative host observation for display/slot accounting; absence/uncertainty must not grant admission. */
  current(sessionId: string): NativeSession | undefined;
  holds(sessionId: string, requestId: string): Promise<boolean>;
  /** The host uses the original AgentDelivery and flushes real Session persistence before returning.
   * Transport staging, exact operation identity and revocation are durable. The host cannot start
   * the admitted model request before the owning application acknowledges its accepted receipt.
   */
  deliver(input: { sessionId: string; requestId: string; text: string; mode: NativeDeliveryMode },
    callbacks?: { authorize?: () => void; accepted?: () => void }): Promise<void>;
  /** A staged native transport must settle this immutable department recovery before changing its address. */
  recoverRouterDelivery?(input: { sessionId: string; requestId: string; text: string; mode: 'steer' },
    withdraw: boolean, authorize: () => void): Promise<'accepted' | 'revoked' | 'cancelled' | 'absent'>;
  inspect(sessionId: string): Promise<readonly SessionEvent[]>;
  /** Preserve the original source image reader and actual model/attachment validation. */
  readSourceImage(sessionId: string, input: { trigger: Trigger; message: { id: string; text: string }; imageKey: string; stateDir: string }, signal: AbortSignal): Promise<unknown>;
  flush(): Promise<void>;
  modelCatalog(): Promise<ModelCatalog>;
  resolveModel(model: RoleModel): Promise<RoleModel>;
}

export interface ExecutorNativePort {
  /** Retry accepted native receipts. False requires reopening the original Session first. */
  reconcileDeliveries?(sessionId: string): Promise<boolean>;
  /** Set by the owner before lifecycle cancellation, including while a quiet check is outstanding. */
  lifecycleStopping?(): boolean;
  /** The original shell journal also accounts for detached jobs and disposed descendants. */
  pendingShell?(sessionId: string): Promise<boolean>;
  current(sessionId: string): NativeSession | undefined;
  /** Ordered host events have durable cursors; transport retries must not repeat domain effects. */
  listen(listener: (event: NativeSessionEvent) => void): () => void;
  cancel(sessionId: string, keepInbox: boolean): Promise<void>;
  whenIdle(sessionId: string): Promise<void>;
  removePending(sessionId: string, messageIds: string[]): Promise<void>;
  events(sessionId: string): Promise<readonly SessionEvent[]>;
  runPrepare(command: string, cwd: string, environment: Record<string, string | undefined>, signal: AbortSignal): Promise<void>;
  verifyDirectory(directory: string, signal: AbortSignal, environment?: Record<string, string | undefined>): Promise<void>;
  stopBackground(sessionId: string, reason: string, keepInbox: boolean): Promise<void>;
  stopSubagents(sessionId: string, keepInbox: boolean): Promise<void>;
  runningJobs(sessionId: string, except?: ReadonlySet<string>): Promise<{ id: string; name: string }[]>;
  collectJob(sessionId: string, job: { id: string; name: string }, signal: AbortSignal): Promise<{ name: string; status: string } | undefined>;
  untilQuiet(sessionId: string, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean>;
  killJobs(sessionId: string, reason: string, except?: ReadonlySet<string>): Promise<void>;
}

/** Setup/Commands need per-operation environments: changing process.env would cross organizations. */
export interface DeploymentNativePort {
  probe(argv: string[], cwd: string, environment: Record<string, string | undefined>, signal: AbortSignal): Promise<string>;
  modelCatalog(): Promise<ModelCatalog>;
  resolveModel(model: RoleModel): Promise<RoleModel>;
}

export interface RuntimeNativePorts {
  sessions: SessionNativePort; executor: ExecutorNativePort; deployment: DeploymentNativePort;
  /** Bind event consumption and its transport cursor to the real owner's transaction. */
  bindStore?(store: Pick<Store, 'atomic' | 'get' | 'set'>): void;
}
