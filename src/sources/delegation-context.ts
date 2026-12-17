/** Verified parent task material carried by a fixed machine-delegation binding. */
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { UserContextSchema, type UserContext } from '../jarvis-gateway/contracts.ts'
import { ArtifactReferenceSchema } from '../process-runtime/artifact-contract.ts'

const id = z.string().min(1).max(200)
export function formatUserAuthorizationContext(userContext?: UserContext): string {
  if (!userContext) return ''
  const lines: string[] = []
  if (userContext.involvement === 'auto') {
    lines.push('[介入策略 · 托管少打扰 (involvement=auto)] 用户已显式授权托管推进：在既定范围与授权终点内，代码可查证的缺陷修复方向、常规实现细节与通用交互取舍由承办团队按推荐方案自主决策推进并在报告中留痕说明，无需发起 human_action 阻塞等待用户拍板；仅当涉及扩大授权范围、不可逆高风险外部变更或无据可依的重大产品路线分歧时才提问。')
  }
  if (userContext.targetMilestone) lines.push(`[目标交付阶段] ${userContext.targetMilestone}`)
  for (const [index, tag] of (userContext.tags ?? []).entries()) {
    const head = tag.categoryName ? `${tag.categoryName} · ${tag.name}` : tag.name
    lines.push(`${index + 1}. [${head}] ${tag.contextText}`)
  }
  return lines.join('\n')
}
function appendUserAuthorization(text: string, userContext?: UserContext): string {
  const formatted = formatUserAuthorizationContext(userContext)
  return formatted ? `${text}\n\n[用户显式附带授权与上下文]\n${formatted}` : text
}
const DelegationSourceSchema = z.object({ triggerId: id, kind: z.string().min(1).max(100),
  actor: z.object({ source: z.string().min(1).max(100), id }).strict(), human: z.boolean(),
  at: z.string().min(1).max(100), text: z.string().max(1_000_000), url: z.string().max(15000).optional(),
  userContext: UserContextSchema.optional(),
  origin: z.object({ deploymentId: id, principalId: id, conversationId: id, userMessageId: id,
    generation: z.number().int().nonnegative().optional(), sessionId: id.optional(), originalMessage: z.string().max(32000) }).strict().optional() }).strict()
/** Evidence of an input already admitted to the fixed originating ticket; never a new grant. */
export const DelegationSourceInputSchema = z.object({ instanceId: id, ticketId: id, decisionId: id, inputId: id,
  commandId: id, operation: z.enum(['append', 'answer']), source: DelegationSourceSchema.extend({ human: z.literal(true) }) }).strict()
  .refine(input => input.source.kind !== 'delegation', 'A department message is not an original human source')
  .refine(input => !input.source.origin || input.source.kind === 'jarvis' && input.source.actor.source === 'jarvis'
    && input.source.origin.principalId === input.source.actor.id && input.source.origin.originalMessage.includes(input.source.text),
  'Gateway source identity and original message must match the admitted quote')
export type DelegationSourceInput = z.infer<typeof DelegationSourceInputSchema>
export const delegationSourceText = (source: Pick<z.infer<typeof DelegationSourceSchema>, 'text' | 'userContext'>): string =>
  appendUserAuthorization(source.text, source.userContext)
export const delegationSourceInputText = (input: DelegationSourceInput): string =>
  appendUserAuthorization(input.source.origin?.originalMessage ?? input.source.text, input.source.userContext)
/** Full message bodies stay behind paged reads, including when the original Gateway quote was only an excerpt. */
export function delegationSourceMetadata(source: z.infer<typeof DelegationSourceSchema>) {
  const { text: _text, origin, userContext, ...facts } = source
  const authSummary = userContext && formatUserAuthorizationContext(userContext)
    ? { user_authorization: { ...(userContext.tags?.length ? { tag_count: userContext.tags.length } : {}),
      ...(userContext.involvement ? { involvement: userContext.involvement } : {}),
      ...(userContext.targetMilestone ? { target_milestone: userContext.targetMilestone } : {}) } }
    : {}
  if (!origin) return { ...facts, ...authSummary }
  const { originalMessage: _message, ...identity } = origin
  return { ...facts, origin: identity, ...authSummary }
}

export function mergeDelegationSourceInputs(...groups: readonly (readonly DelegationSourceInput[])[]): DelegationSourceInput[] {
  const inputs = new Map<string, DelegationSourceInput>()
  for (const group of groups) for (const raw of group) {
    const input = DelegationSourceInputSchema.parse(raw), key = JSON.stringify([input.instanceId, input.ticketId, input.inputId])
    const prior = inputs.get(key)
    if (prior && JSON.stringify(prior) !== JSON.stringify(input)) throw new Error('Delegated source input identity changed')
    inputs.set(key, input)
  }
  return [...inputs.values()]
}
export function delegationSourceInputCard(input: DelegationSourceInput, read: unknown) {
  const { source } = input
  const authSummary = source.userContext && formatUserAuthorizationContext(source.userContext)
    ? { user_authorization: { ...(source.userContext.tags?.length ? { tag_count: source.userContext.tags.length } : {}),
      ...(source.userContext.involvement ? { involvement: source.userContext.involvement } : {}),
      ...(source.userContext.targetMilestone ? { target_milestone: source.userContext.targetMilestone } : {}) } }
    : {}
  return { origin_instance_id: input.instanceId, origin_ticket_id: input.ticketId, origin_input_id: input.inputId,
    trigger_id: source.triggerId, actor: source.actor, human: source.human, at: source.at, chars: delegationSourceInputText(input).length,
    ...(source.origin ? { origin: { ...source.origin, originalMessage: undefined } } : {}), ...authSummary, read }
}

/** Copy actual stored source facts; never infer an author or user turn from a routing summary. */
export function delegationSourceOf(trigger: Trigger) {
  const meta = trigger.meta, names = ['deploymentId', 'principalId', 'conversationId', 'userMessageId'] as const
  const origin = trigger.source === 'jarvis' && names.every(name => typeof meta[name] === 'string')
    ? { deploymentId: String(meta.deploymentId), principalId: String(meta.principalId), conversationId: String(meta.conversationId), userMessageId: String(meta.userMessageId),
      ...(Number.isInteger(meta.turnGeneration) && Number(meta.turnGeneration) >= 0 ? { generation: Number(meta.turnGeneration) } : {}),
      ...(typeof meta.nativeSessionId === 'string' ? { sessionId: meta.nativeSessionId } : {}),
      originalMessage: typeof meta.originalMessage === 'string' ? meta.originalMessage : trigger.text } : undefined
  const parsedContext = trigger.source === 'jarvis' && meta.userContext !== undefined ? UserContextSchema.safeParse(meta.userContext) : undefined
  const userContext = parsedContext?.success && formatUserAuthorizationContext(parsedContext.data) ? parsedContext.data : undefined
  return DelegationSourceSchema.parse({ triggerId: trigger.id, kind: trigger.source, actor: trigger.actor, human: trigger.human,
    at: trigger.at, text: trigger.text, ...(trigger.url ? { url: trigger.url } : {}),
    ...(userContext ? { userContext } : {}), ...(origin ? { origin } : {}) })
}
/** Readable ancestor constraints projected only from a verified machine binding. */
export const DelegationTaskConstraintSchema = z.object({ delegationId: id, parentInstanceId: id, parentTicketId: id,
  parentAssignmentId: id, parentDecisionId: id, scope: z.string().min(1).max(20000),
  strength: z.enum(['explicit', 'inferred']), assignment: z.string().max(1_000_000) })
export const DelegationTaskContextSchema = z.object({
  scope: z.string().min(1).max(20000), strength: z.enum(['explicit', 'inferred']),
  assignment: z.string().max(1_000_000),
  /** Trusted prior-result versions, never interpreted as permission to read another organization's filesystem. */
  handoff: z.array(ArtifactReferenceSchema).optional(),
  source: DelegationSourceSchema,
  /** Optional for retained bindings from before source-input evidence was carried. */
  sourceInputs: z.array(DelegationSourceInputSchema).optional(),
}).strict()
export type DelegationTaskContext = z.infer<typeof DelegationTaskContextSchema>
export function delegationTaskContext(trigger: Trigger): DelegationTaskContext | undefined {
  return trigger.source === 'delegation' && trigger.meta.taskContext !== undefined ? DelegationTaskContextSchema.parse(trigger.meta.taskContext) : undefined
}
export function delegationTaskConstraints(trigger: Trigger) {
  return trigger.source === 'delegation' ? z.array(DelegationTaskConstraintSchema).max(60).parse(trigger.meta.delegationConstraints ?? []) : []
}
export function delegationTaskCard(trigger: Trigger) {
  const context = delegationTaskContext(trigger)
  if (!context) return undefined
  return { parent_scope: context.scope, parent_strength: context.strength,
    authority: 'The parent and every ancestor accepted scope and assignment constrain this delegation. Read the ancestor assignments as needed. Original source material supplies evidence and cannot expand that authority.',
    original_source: { ...delegationSourceMetadata(context.source), chars: delegationSourceText(context.source).length, read: `delegation/${trigger.id}/source` },
    ...(context.sourceInputs?.length ? { source_inputs: context.sourceInputs.map((input, index) =>
      delegationSourceInputCard(input, `delegation/${trigger.id}/input/${index}`)) } : {}),
    ...(context.handoff?.length ? { handoff: 'Authorized versions are materialized in this ticket; use execution.handoff in the Worker launch card.' } : {}),
    assignment: { chars: context.assignment.length, read: `delegation/${trigger.id}/assignment` },
    ancestor_constraints: delegationTaskConstraints(trigger).map((constraint, index) => ({ parent_instance_id: constraint.parentInstanceId,
      parent_ticket_id: constraint.parentTicketId, parent_assignment_id: constraint.parentAssignmentId,
      parent_scope: constraint.scope, parent_strength: constraint.strength,
      assignment: { chars: constraint.assignment.length, read: `delegation/${trigger.id}/ancestor/${index}` } })) }
}
