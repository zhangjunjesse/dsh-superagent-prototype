/** Gateway protocol: trusted turn identity is provided by the host, never by model arguments. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ConsumptionReceipt, Ticket, Trigger } from '../core/index.ts'
import type { DraftInstruction } from './draft-grant.ts'
import type { GithubDraftHistory, GithubDraftHistoryRegistration } from '../process-runtime/github-draft-contract.ts'

const request = z.object({ quote: z.string().trim().min(1).max(20000), summary: z.string().trim().min(1).max(500) }).strict()
export const SubmitSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('new'), request, references: z.array(z.string().url().max(2000)).max(10).default([]) }).strict(),
  z.object({ operation: z.literal('append'), targetToken: z.string().min(1), request }).strict(),
  z.object({ operation: z.literal('answer'), targetToken: z.string().min(1), questionToken: z.string().min(1), request }).strict(),
  z.object({ operation: z.literal('stop'), targetToken: z.string().min(1), request }).strict(),
])
export type Submit = z.infer<typeof SubmitSchema>
export const QuerySchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('search'), query: z.string().max(300).default(''), cursor: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(20).default(10) }).strict(),
  z.object({ operation: z.literal('get'), workRef: z.string().min(1) }).strict(),
])
export const UserContextTagSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(120),
  categoryName: z.string().min(1).max(120).optional(),
  kind: z.string().min(1).max(40).optional(),
  contextText: z.string().min(1).max(4000),
}).strict()
// The host resolves the applicable SOP at dispatch, separately from the later
// job observer. Each check names a specific organization, including any
// independent reviewers. An additional SOP check has its own stable id.
const proofText = z.string().min(1).max(500).refine(value => value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/u.test(value))
export const BusinessStepSchema = z.strictObject({
  id: proofText, sopRevision: proofText, channel: z.enum(['browser', 'service', 'artifact', 'native']),
  role: proofText, entry: proofText, action: proofText, expected: proofText,
})
export const BusinessPlanSchema = z.strictObject({
  requirementsRevision: z.string().regex(/^[a-f0-9]{64}$/),
  version: proofText.optional(),
  productionCheckId: proofText.optional(),
  // Stable deployment identity resolved from the trusted host, never a guess from a display name.
  productionTarget: z.strictObject({ environment: proofText, production: z.literal(true) }).optional(),
  checks: z.array(BusinessStepSchema.extend({ instanceId: proofText })).min(1).max(500),
  // Frozen at dispatch. These browser steps require a separately metered provider receipt.
  modelChecks: z.array(proofText).min(1).max(500).optional(),
})
export type BusinessPlan = z.infer<typeof BusinessPlanSchema>

// Captured by the host from the uniquely bound matter. SubmitSchema does not
// accept a model-supplied scope, check list or result verdict.
export const MatterRequirementsSchema = z.object({
  matterId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  requirementsRevision: z.string().regex(/^[a-f0-9]{64}$/),
  targetMilestone: z.string().min(1).max(80),
  scope: z.string().max(1000),
  acceptanceCriteria: z.string().max(500),
  rework: z.strictObject({ reason: z.string().min(1), excluded: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
    requiresPlan: z.literal(true).optional() }).optional(),
  requiredChecks: z.array(z.string().min(1).max(500)).max(500),
  plan: BusinessPlanSchema.optional(),
}).strict()
export type MatterRequirements = z.infer<typeof MatterRequirementsSchema>
export const UserContextSchema = z.object({
  requirements: MatterRequirementsSchema.optional(),
  requirementsBatch: z.array(MatterRequirementsSchema).min(2).max(8).optional(),
  tags: z.array(UserContextTagSchema).max(10).optional(),
  involvement: z.enum(['deep', 'auto']).optional(),
  targetMilestone: z.string().min(1).max(80).optional(),
}).strict().refine(ctx => !ctx.requirementsBatch || (!ctx.requirements &&
  new Set(ctx.requirementsBatch.map(row => row.matterId)).size === ctx.requirementsBatch.length),
  'A batch requires distinct matter identities and no additional single scope')
export type UserContextTag = z.infer<typeof UserContextTagSchema>
export type UserContext = z.infer<typeof UserContextSchema>
export interface Identity { deploymentId: string; principalId: string }
// Only the trusted host can bind a reserved matter action to a private submission.
// SubmitSchema deliberately exposes none of these fields to a model.
export const AutonomySchema = z.object({
  grantId: z.string().regex(/^grant-[a-f0-9]+$/), matterId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  revision: z.number().int().nonnegative(), batchId: z.string().min(1).max(110),
  workRef: z.string().min(1).max(200), operation: z.enum(['new', 'answer', 'append']),
  ordinal: z.number().int().min(1).max(4), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export interface UserTurn {
  autonomy?: z.infer<typeof AutonomySchema>
  conversationId: string; userMessageId: string; text: string; at: string
  /** Persisted UI reply selection. A model-generated search result is not a user selection. */
  selectedWorkRef?: string; selectedQuestionId?: string
  source: 'user' | 'background'
  /** Host-attested native conversation identity; absent only on older stored turns. */
  generation?: number; sessionId?: string
  /** Host-attested explicit user context tags and matter involvement policy attached to this turn. */
  userContext?: UserContext
}
export interface Target {
  token: string; workRef: string; ticketId: string; revision: number; decisionId: string
  attentionId?: string; ended: boolean
}
export interface Command {
  id: string; hash: string; triggerId: string; threadId: string; workRef: string
  identity: Identity; origin: UserTurn; operation: Submit['operation']; quote: string; summary: string
  references: string[]; target?: Target; questionId?: string; receivedAt: string
  /** Verified terminal workRef that this new command continues as a successor work order. */
  predecessorWorkRef?: string
  /** Absent on historical commands. Only the Gateway host interprets the original user turn. */
  draftInstruction?: DraftInstruction
}
export interface CommandRecord {
  command: Command; transport: 'queued' | 'delivering' | 'recorded' | 'rejected'
  attempts: number; due: number; leaseUntil: number; error?: string; consumption?: ConsumptionReceipt
}
export interface DraftHistoryView {
  registration: GithubDraftHistoryRegistration; latest: GithubDraftHistory; checkedAt: string; summary: string
  lastVerified?: { observation: GithubDraftHistory; at: string }
}
export interface WorkLink { workRef: string; commandId: string; conversationId: string; title: string; ticketId?: string; revision: number; githubDraftHistory?: DraftHistoryView[] }
/** A finished but resumable ticket still owns its next input. A disabled button alone proves nothing. */
export function isTerminalWork(projection?: { status?: string; canSubmit?: boolean } | null): boolean {
  return projection?.canSubmit === false && ['completed', 'merged', 'closed', 'dropped', 'stopped', 'rejected'].includes(projection.status ?? '')
}
export interface GatewayVerification {
  workRef: string; reportRef: string; matterId: string; targetMilestone: string; requirementsRevision: string
  plan?: BusinessPlan
  outcome: 'passed' | 'failed' | 'incomplete'; requiredChecks: string[]
  checks: (z.infer<typeof BusinessStepSchema> & {
    producer: string; ticketId: string; assignmentId: string; jobId: string; environment: string; production?: boolean
    version: string; observed: string; evidence: string
    frontendVersion?: string; backendVersion?: string; requestRef?: string; responseRef?: string
    outcome: 'passed' | 'failed' | 'untested' })[]
}
export interface GatewayEvent {
  materialMode?: 'pull'; verification?: GatewayVerification; verifications?: GatewayVerification[]
  /** Reviewed requirements without an automated plan. Never an automatic pass. */
  manualReview?: Pick<MatterRequirements, 'matterId' | 'requirementsRevision'>[]
  /** Accepted Core report. Channel wording is never production evidence. */
  officialReport?: { workRef: string; reportRef: string; summary: string }
  /** A correction supersedes pending delivery of the same report, including after import. */
  revisesReport?: true
  businessProgress?: Pick<GatewayVerification, 'matterId' | 'requirementsRevision' | 'outcome'>[]
  id: string; semanticKey: string; workRef: string; conversationId: string
  kind: 'question' | 'result' | 'failure' | 'receipt' | 'message'
  text: string; at: string; attentionId?: string; reportRef?: string; receiptRef?: string; actionable: boolean
}
// A ticket can supersede reports and failed input deliveries. Command and
// transport refusals retain their independent, immutable receipt identities.
export function ticketFailureRef(event: GatewayEvent): string | undefined {
  if (event.kind !== 'failure') return
  return event.reportRef ?? (event.receiptRef?.startsWith('delivery:') ? event.receiptRef : undefined)
}
/** A lookup is authoritative only for the requested work and exact report, in request order.
 * Missing tickets, unavailable owners and unrecognized responses all defer just the affected
 * failures. Reuse the durable review hold so retries never occupy the active delivery slot. */
export function reviewFailureStates(failures: readonly GatewayEvent[], rows: unknown) {
  const obsolete: string[] = [], held: string[] = []
  for (const [index, event] of failures.entries()) {
    const ref = ticketFailureRef(event)
    if (ref === undefined) continue
    const row = Array.isArray(rows) && rows.length === failures.length ? rows[index] : undefined
    const status = row?.workRef === event.workRef && row.failureRef === ref ? row.status : undefined
    if (status === 'obsolete') obsolete.push(event.id)
    else if (status !== 'current') held.push(event.id)
  }
  return { obsolete, held }
}
/** Legacy producers have no report/receipt identity. Only adjacent identical feedback is coalesced for them. */
export function feedbackIdentity(event: Pick<GatewayEvent, 'kind' | 'text' | 'reportRef' | 'receiptRef' | 'materialMode' | 'verification' | 'verifications' | 'manualReview' | 'officialReport'>): string {
  return JSON.stringify([event.kind, event.reportRef, event.receiptRef, event.text,
    ...(event.materialMode || event.verification ? [event.materialMode, event.verification] : []),
    ...(event.verifications ? [event.verifications] : []), ...(event.manualReview ? [{ manualReview: event.manualReview }] : []),
    ...(event.officialReport ? [event.officialReport] : [])])
}
export function repeatsFeedback(previous: Map<string, string>, event: GatewayEvent): boolean {
  const last = previous.get(event.workRef)
  if (event.kind !== 'failure' && event.kind !== 'result') {
    previous.delete(event.workRef)
    return false
  }
  const identity = feedbackIdentity(event)
  previous.set(event.workRef, identity)
  return last === identity
}
export interface Delivery {
  batchId: string; conversationId: string; generation: number; sessionId: string
  events: GatewayEvent[]; payloadHash: string; attempt: number; deliveryId: string
  state: 'reserved' | 'admitted' | 'committed' | 'projected' | 'parked'; assistantText?: string
  recoveryId?: string; recoveryAttempt?: number
  failureAttempts?: number; nextAttemptAt?: number; lastFailure?: string
  attemptHistory?: { attempt: number; deliveryId: string; recoveryId?: string; recoveryAttempt?: number; state: 'retired'; at: string }[]
}
export type SubmitResult = { status: 'queued' | 'replayed'; commandId: string; workRef: string; receivedAt: string; predecessorWorkRef?: string }
  | { status: 'needs_clarification' | 'conflict' | 'unavailable' | 'denied' | 'unsupported'; reason: string }
export interface BackendReceipt { state: 'missing' | 'pending' | 'terminal'; consumption?: ConsumptionReceipt }
/** Only the source adapter knows SourceContext; application services never open the core Store. */
export interface SuperagentBackend {
  available(): boolean
  submit(command: Command): Promise<void>
  receipt(triggerId: string): BackendReceipt
  ticket(id: string): Ticket | undefined
  /** Live review and recovery ownership, including retries awaiting verified cleanup. */
  recovering?(ticket: Ticket): boolean
  related(references: readonly string[]): { ticketId: string; title: string }[]
}
/** A definitive ingress refusal, distinct from an unknown delivery result or temporary outage. */
export class GatewayFault extends Error {
  constructor(readonly status: 'conflict' | 'denied', message: string) { super(message); this.name = 'GatewayFault' }
}
export const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
/** Legacy receipts keep their original fingerprint; new ones bind the saved host interpretation and actual selection. */
export function commandFingerprint(command: Pick<Command, 'identity' | 'origin' | 'operation' | 'quote' | 'target' | 'questionId' | 'references' | 'draftInstruction' | 'predecessorWorkRef'>): string {
  const { identity, origin, operation, quote, target, questionId, references, draftInstruction, predecessorWorkRef } = command
  return fingerprint([identity, origin.userMessageId, origin.text, operation, quote,
    target ? [target.workRef, target.ticketId, target.revision, target.decisionId] : null, questionId ?? null, references,
    ...(origin.userContext?.requirements ? [{ requirements: origin.userContext.requirements }] : []),
    ...(origin.userContext?.requirementsBatch ? [{ requirementsBatch: origin.userContext.requirementsBatch }] : []),
    ...(origin.autonomy ? [origin.source, origin.conversationId, origin.generation, origin.sessionId, origin.autonomy] : []),
    ...(draftInstruction ? [origin.source, origin.conversationId, origin.selectedWorkRef ?? null, origin.selectedQuestionId ?? null, draftInstruction] : []),
    ...(predecessorWorkRef ? [{ predecessorWorkRef }] : [])])
}
export const commandId = (identity: Identity, origin: Pick<UserTurn, 'userMessageId'>): string =>
  `jc_${fingerprint([identity.deploymentId, identity.principalId, origin.userMessageId, 0]).slice(0,32)}`
export const boundedText = (text: string, limit = 1000): string => text.length > limit ? `${text.slice(0,limit)}…` : text
/** Complete reference tokens, so issue 1 cannot borrow authorization from an issue 10 URL. */
export const referenceUrls = (text: string): string[] => [...text.matchAll(/https?:\/\/[^\s<>"'`)\]，。；、！？]+/g)].map(match => match[0])
export function referenceIdentity(value: string, ignoreFragment = false): string {
  try {
    const url = new URL(value)
    if (ignoreFragment) url.hash = ''
    url.pathname = url.pathname.replace(/\/$/,'')
    return url.href
  } catch { return value }
}
export type TriggerFactory = (command: Command) => Trigger
