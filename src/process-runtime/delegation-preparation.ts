import { roleGuidance } from './role-guidance.ts'
import { z } from 'zod'
import { delegationSourceInputCard, delegationSourceInputText, delegationSourceMetadata, delegationSourceText } from '../sources/delegation-context.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { DELEGATION_CONTEXT_MAX_PAGE_CHARS, DELEGATION_CONTEXT_PAGE_CHARS, type DelegationRequest } from './delegation-contract.ts'

// The DSH bridge uses these same bounds for execution and waiting for the cancelled turn to drain.
export const PROCESS_RUN_TIMEOUT_MS = 90_000
export const PROCESS_CLOSE_TIMEOUT_MS = 10_000
// Preparation may need to page through authenticated parent context before calling
// delegation_prepare. Keep the ordinary execution gate at 90s, while giving
// this bounded admission-only turn enough time to finish its required reads.
export const PREPARATION_RUN_TIMEOUT_MS = 120_000
export const PREPARATION_WINDOW_MS = 5 * 60_000
export const MAX_PREPARATION_ATTEMPTS = 3
// Leave room within one default recovery page, including the serialized binding.
const INLINE_CARD_CHARS = DELEGATION_CONTEXT_PAGE_CHARS - 200

const identity = z.string().min(1).max(200)
const turn = z.number().int().nonnegative().safe()
const nativeTurn = z.object({ sessionId: identity, turn }).strict()
export const PreparationCallSchema = nativeTurn.extend({ callId: z.string().min(1) }).strict()
export type PreparationCall = z.infer<typeof PreparationCallSchema>
const deadlineTurn = nativeTurn.extend({ sessionKey: identity, requestId: identity })
/** Private host evidence. None of these fields is accepted in model arguments. */
export const PreparationDeadlineSchema = z.discriminatedUnion('kind', [
  deadlineTurn.extend({ kind: z.literal('empty') }).strict(),
  deadlineTurn.extend({ kind: z.literal('prepared'), callId: z.string().min(1), summary: z.string().min(1).max(2000) }).strict(),
])
export type PreparationDeadline = z.infer<typeof PreparationDeadlineSchema>

export interface PreparationInvocation { sessionKey: string; requestId: string }
/** An independent request on an existing preparation Session. The host also checks
 * the session digest before admitting the turn or attributing any deadline proof. */
export function continuedPreparation(originId: string, id: string): PreparationInvocation | undefined {
  if (!id || !originId || originId === id || id.includes('\0') || originId.includes('\0')) return
  const sessionKey = `delegation:${originId}`, requestId = `prepare-next:${fingerprint(sessionKey)}:${id}`
  if (sessionKey.length <= 200 && requestId.length <= 200) return { sessionKey, requestId }
}
export function preparationInvocation(id: string, attempt: number, nonce = 0, originId?: string): PreparationInvocation {
  if (originId !== undefined) {
    const invocation = nonce === 0 && attempt === 1 && continuedPreparation(originId, id)
    if (!invocation) throw new Error('Invalid delegation preparation continuation binding')
    return invocation
  }
  if (nonce === 0 && attempt === 1 && !id.includes('\0') && `delegation:${id}`.length <= 200) return { sessionKey: `delegation:${id}`, requestId: `prepare:${id}` }
  // Use a distinct namespace even if an incoming delegation ID happens to look like a retry key.
  const hash = fingerprint(nonce > 0 ? [id, attempt, nonce] : [id, attempt])
  return { sessionKey: `delegation-retry:${hash}`, requestId: `prepare-retry:${hash}` }
}
export function sameInvocation(a: PreparationInvocation, b: PreparationInvocation): boolean {
  return a.sessionKey === b.sessionKey && a.requestId === b.requestId
}
export function preparationText(request: DelegationRequest, view?: (position: number, limit: number) => { handle: string; chars: number } | undefined,
  previousId?: string, admitted?: PreparationInvocation): string {
  const context = request.taskContext
  // Reserve the server frame even when a legacy title is a copy of a complete card.
  if (!context) return request.text!.startsWith('{"inlineCardComplete":') ? JSON.stringify({ title: request.text }) : request.text!
  const preferred = (position: number) => {
    const limit = DELEGATION_CONTEXT_MAX_PAGE_CHARS, candidate = view?.(position, limit)
    return candidate ? { preferred: { chars: candidate.chars, tool: 'delegation_context_read', section: 'view', handle: candidate.handle, limit } } : {}
  }
  const source = delegationSourceText(context.source)
  const card = { inlineCardComplete: true, inlineContextComplete: false, title: request.text,
    ...(context.materialMode === 'pull' && { material_mode: 'pull',
      preparation: 'Prepare the authorized assignment now even if the source, build, or CI evidence is missing. The receiving Worker chooses and obtains files after starting and can ask its direct parent for help. Retain the actual required checks.' }),
    ...(previousId && { continued_from: previousId, current_delegation: request.delegationId,
      continuation: 'Recheck current source, inputs, remaining_work, decisions and failures. Do not replay prior actions.' }), parent_scope: context.scope, parent_strength: context.strength,
    authority: roleGuidance.authority,
    ...(view && { reading: roleGuidance.reading }),
    source: { ...delegationSourceMetadata(context.source), chars: source.length, read: { tool: 'delegation_context_read', section: 'source', limit: DELEGATION_CONTEXT_PAGE_CHARS } },
    ...(context.sourceInputs?.length ? { source_inputs: context.sourceInputs.map((input, inputIndex) =>
      delegationSourceInputCard(input, { tool: 'delegation_context_read', section: 'input', inputIndex, limit: DELEGATION_CONTEXT_PAGE_CHARS })) } : {}),
    ancestor_constraints: (request.lineage ?? []).map((link, ancestorIndex) => ({ parent_instance_id: link.parentInstanceId,
      parent_scope: link.scope, parent_strength: link.strength,
      assignment: { chars: link.assignment.length, ...preferred(ancestorIndex), read: { tool: 'delegation_context_read', section: 'ancestor_assignment', ancestorIndex, limit: DELEGATION_CONTEXT_PAGE_CHARS } } })),
    assignment: { chars: context.assignment.length, ...preferred(request.path.length - 1), read: { tool: 'delegation_context_read', section: 'assignment', limit: DELEGATION_CONTEXT_PAGE_CHARS } } }
  const paged = JSON.stringify(card)
  // Bound the entire serialized message in UTF-16 units, including escaping,
  // reader handles and the binding. Never substitute a history view for raw text.
  const size = paged.length + source.length + context.assignment.length
    + card.ancestor_constraints.reduce((sum, link) => sum + link.assignment.chars, 0)
    + (card.source_inputs?.reduce((sum, input) => sum + input.chars, 0) ?? 0)
  if (!admitted || size > INLINE_CARD_CHARS) return paged
  const complete = { ...card, inlineContextComplete: true, source: { ...card.source, text: source },
    assignment: { ...card.assignment, text: context.assignment },
    ancestor_constraints: card.ancestor_constraints.map((link, index) => ({ ...link,
      assignment: { ...link.assignment, text: request.lineage![index]!.assignment } })),
    ...(card.source_inputs && { source_inputs: card.source_inputs.map((input, index) => ({
      ...input, text: delegationSourceInputText(context.sourceInputs![index]!),
    })) }) }
  const inline = JSON.stringify({ ...complete, inlineBinding: fingerprint([admitted.sessionKey, admitted.requestId, complete]) })
  return inline.length <= INLINE_CARD_CHARS ? inline : paged
}

/** Keep the full card behind the same live, paged authorization when the native turn cannot hold it inline. */
export function preparationLaunch(card: string) {
  return card.length <= 100000 ? card : JSON.stringify({
    inlineCardComplete: false, inlineContextComplete: false, reading: roleGuidance.launch,
    card: { chars: card.length, read: { tool: 'delegation_context_read', section: 'card', limit: DELEGATION_CONTEXT_MAX_PAGE_CHARS } },
  })
}
