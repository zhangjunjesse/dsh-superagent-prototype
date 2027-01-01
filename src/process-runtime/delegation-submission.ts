import { isDeepStrictEqual } from 'node:util'
import type { Store } from '../app/store.ts'
import { dispatchAcceptance } from '../core/dispatch.ts'
import { isPolicyReassess, key, threadKey, type ConsumptionReceipt, type Decision, type DelegationAuthority,
  type Engine, type Ticket, type TicketInput, type Trigger, type TriggerDisposition } from '../core/index.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { family } from '../kv.ts'
import { delegationTaskContext, mergeDelegationSourceInputs } from '../sources/delegation-context.ts'
import type { DelegationRequest } from './delegation-contract.ts'
import type { Incoming } from './delegation-ingress.ts'

export const incoming = family<Incoming, [string]>('process-delegation:in:')
export const commandIndex = family<string, [string]>('process-delegation:trigger:')

export function delegationAuthority(source: string, r: DelegationRequest): DelegationAuthority {
  return { delegationId: r.delegationId, parentInstanceId: source, parentTicketId: r.parentTicketId,
    parentAssignmentId: r.parentAssignmentId, parentDecisionId: r.parentDecisionId, tools: r.tools,
    ...(r.delegatedWork && { delegatedWork: r.delegatedWork, requestHash: fingerprint(r), targetInstanceId: r.targetInstanceId }) }
}
export const delegationTriggerId = (source: string, request: DelegationRequest) =>
  key('delegation', source, request.delegationId, request.commandId)

// Only the submit carries host-owned bytes. The original source text still binds their digest on every control.
export function taskMaterial(request: DelegationRequest) {
  if (!request.taskContext) return
  const { researchSource: _snapshot, ...material } = request.taskContext
  return material
}

/** The same projection creates the trigger and verifies it after persistence. Only append/answer carry a later input. */
export function triggerTaskContext(request: DelegationRequest, input?: DelegationRequest['inputContext']) {
  const context = taskMaterial(request)
  if (!context) return
  if (context.materialMode === 'pull') {
    delete context.handoff
    delete context.materialFacts
  }
  const inputs = mergeDelegationSourceInputs(context.sourceInputs ?? [], input ? [input] : [])
  if (inputs.length) context.sourceInputs = inputs
  return context
}

export function matchesSubmitTaskContext(stored: Trigger, request: DelegationRequest, input?: DelegationRequest['inputContext']): boolean {
  try {
    const expected = triggerTaskContext(request, input)
    if (!expected) return stored.meta.taskContext === undefined
    const actual = delegationTaskContext(stored)
    return !!actual && isDeepStrictEqual({ ...actual, sourceInputs: actual.sourceInputs ?? [] },
      { ...expected, sourceInputs: expected.sourceInputs ?? [] })
  } catch { return false }
}

/** Reconstruct the command from the hashed request, not the two copies of its trigger. */
export function matchesDelegationCommand(row: Incoming, command: Incoming['commands'][string], trigger: Trigger): boolean {
  const request = command.request, dispatch = trigger.dispatch
  if (trigger.source !== 'delegation' || trigger.human !== false ||
    trigger.actor?.source !== 'delegation' || trigger.actor.id !== row.source ||
    !request || !dispatch || dispatch.operation !== (request.operation === 'submit' ? 'new' : request.operation) ||
    request.delegationId !== row.request.delegationId || dispatch.commandId !== request.commandId ||
    trigger.id !== delegationTriggerId(row.source, request) || trigger.meta.delegationId !== request.delegationId ||
    trigger.text !== request.text || command.hash !== dispatch.payloadHash || command.hash !== fingerprint(request)) return false
  if (request.operation === 'answer') {
    if (typeof request.questionId !== 'string' || !request.questionId.trim() || dispatch.attentionId !== request.questionId) return false
  } else if (dispatch.attentionId !== undefined) return false
  return matchesSubmitTaskContext(trigger, row.request, request.inputContext)
}

type SubmissionReader = Engine | { ticket: Ticket; decision: Decision }
const mismatch = () => new Error('无法核对这次委派的原始请求和接单记录。')

function delegatedInput(input: TicketInput, id: string, receipt: ConsumptionReceipt) {
  if (input.kind !== 'trigger') return false
  // Tickets.attach persists the human flag only for a person's message.
  const { human = false } = input
  return input.triggerId === id && typeof receipt.inputId === 'string' && input.id === receipt.inputId &&
    input.delegated === true && human === false && !input.context
}

function appliedStop(store: Store, ticket: Ticket, id: string, receipt: ConsumptionReceipt) {
  if (receipt.inputId !== undefined || receipt.attentionId !== undefined || typeof receipt.decisionId !== 'string' ||
    store.triggers.disposition(id)?.decisionId !== receipt.decisionId) return false
  const decision = store.decisions.get(receipt.decisionId)
  return decision?.id === receipt.decisionId && decision.kind === 'stop' && decision.ticketId === ticket.id &&
    Array.isArray(decision.triggerIds) && decision.triggerIds.includes(id) && !!(ticket.cancellation || ticket.ended?.outcome === 'stopped')
}

// The index also contains follow-up commands. Only a proven control of the
// admitted ticket can have an applied receipt without being another admission.
function sameTicketControl(store: Store, delegationId: string, ticketId: string, id: string, receipt: ConsumptionReceipt) {
  const trigger = store.triggers.get(id), dispatch = trigger?.dispatch
  if (!dispatch || !['append', 'answer', 'stop'].includes(dispatch.operation) ||
    dispatch.targetTicketId !== ticketId || receipt.ticketId !== ticketId || receipt.triggerId !== id ||
    receipt.commandId !== dispatch.commandId || receipt.payloadHash !== dispatch.payloadHash ||
    receipt.attentionId !== (dispatch.operation === 'answer' ? dispatch.attentionId : undefined)) return false
  const row = store.get(incoming(delegationId)), command = row?.commands?.[dispatch.commandId]
  if (!row || row.request?.delegationId !== delegationId || !command || trigger.id !== id ||
    !matchesDelegationCommand(row, command, trigger) || !isDeepStrictEqual(command.trigger, trigger)) return false
  const ticket = store.tickets.get(ticketId)
  if (!ticket || !dispatch.controlPrecondition?.mandateDecisionId ||
    dispatch.controlPrecondition.mandateDecisionId !== ticket.decisionId) return false
  if (dispatch.operation === 'stop') return appliedStop(store, ticket, id, receipt)
  if (!ticket.inputs.some(input => delegatedInput(input, id, receipt))) return false
  if (dispatch.operation === 'answer' && ticket.attention && ticket.attention.id === dispatch.attentionId) {
    const answer = ticket.attention.answeredBy
    return answer?.triggerId === id && answer.commandId === dispatch.commandId
  }
  return true
}

/** Evals.record can write a terminal result itself, or close an assessment
 * after Engine.attach / Engine.consume already committed the command result. */
function matchesAssessmentResult(decision: Decision, receipt: ConsumptionReceipt, ticketId?: string) {
  // While a policy change is queued there is no active assessment for
  // routed() or consumed() to close. The command still owns its result.
  if (receipt.outcome === 'applied') {
    return !!ticketId && receipt.decisionId === undefined && typeof receipt.inputId === 'string' &&
      (isPolicyReassess(decision) || decision.kind === 'ignore' &&
        isDeepStrictEqual(decision.reason, [{ code: 'routed', values: { ticket: ticketId } }]))
  }
  if (receipt.inputId !== undefined) return false
  if (receipt.decisionId === decision.id) {
    return decision.kind === 'unavailable' ? receipt.outcome === 'unavailable'
      : receipt.outcome === 'ignored' || receipt.outcome === 'denied'
  }
  return !!ticketId && receipt.decisionId === undefined && (decision.kind === 'ignore' || isPolicyReassess(decision)) &&
    (receipt.outcome === 'conflict' || receipt.outcome === 'denied' || receipt.outcome === 'ignored')
}

/** The thread retains earlier assessments even after the disposition moves
 * to a new evaluation. Only a policy change may precede another decision. */
function assertCommandHistory(store: Store, id: string, disposition: TriggerDisposition | undefined,
  receipt: ConsumptionReceipt | undefined, ticketId: string | undefined, candidateTriggerId: string | undefined) {
  const thread = threadKey({ source: 'delegation', id })
  const linked = store.decisions.byThread(thread)
    .filter(decision => Array.isArray(decision.triggerIds) && decision.triggerIds.includes(id))
  if (!linked.length && disposition?.decisionId === undefined) return
  const direct = disposition?.decisionId ? store.decisions.get(disposition.decisionId) : undefined
  if (!direct || !disposition || disposition.decisionId !== direct.id || direct.id !== linked.at(-1)?.id ||
    !linked.slice(0, -1).every(isPolicyReassess)) throw mismatch()

  if (direct.kind === 'stop') {
    if (!ticketId || direct.ticketId !== ticketId || disposition.evalId !== direct.evalId ||
      receipt?.outcome !== 'applied' || receipt.decisionId !== direct.id) throw mismatch()
    return
  }
  if (direct.kind !== 'ignore' && direct.kind !== 'unavailable' || direct.ticketId !== undefined) throw mismatch()
  if (!ticketId && (id !== candidateTriggerId || store.triggers.get(id)?.dispatch?.operation !== 'new')) throw mismatch()
  const sameEval = disposition.evalId === direct.evalId
  const threadState = sameEval ? undefined : store.threads.get(thread)
  // Older writers left the expired attempt's ID between the two evaluation
  // transactions. A direct command withdraws its trigger from that queue.
  const legacyExpired = isPolicyReassess(direct) && !!disposition.evalId && !threadState?.evaluating &&
    Number.isSafeInteger(threadState?.expired) && (threadState?.expired ?? 0) > 0 && Array.isArray(threadState?.pending)
  if (!receipt) {
    if (!isPolicyReassess(direct) || !disposition.evalId ||
      !sameEval && threadState?.evaluating?.id !== disposition.evalId && !(legacyExpired && threadState.pending.includes(id)))
      throw mismatch()
    return
  }
  const matchingEval = sameEval || legacyExpired && receipt.decisionId === undefined && !threadState.pending.includes(id)
  if (!matchingEval || !matchesAssessmentResult(direct, receipt, ticketId)) throw mismatch()
}

/** Losing the incoming row does not erase a committed command or the ticket it created. */
export function assertNoAdmittedDelegation(store: Store, reader: SubmissionReader, delegationId: string,
  excludeTriggerId?: string, allowedTicketId?: string, candidateTriggerId = excludeTriggerId) {
  const indexed = new Set<string>()
  if (candidateTriggerId) indexed.add(candidateTriggerId)
  for (const name of store.keys(commandIndex)) {
    if (store.get(name) === delegationId) indexed.add(name.slice(commandIndex.prefix.length))
  }
  const controls = new Map<string, ConsumptionReceipt | undefined>()
  for (const id of indexed) {
    if (id === excludeTriggerId) continue
    const disposition = store.triggers.disposition(id), stored = disposition?.consumption
    const receipt = 'commandReceipt' in reader ? reader.commandReceipt(id)?.consumption ?? stored : stored
    if (stored && !isDeepStrictEqual(receipt, stored)) throw mismatch()
    assertCommandHistory(store, id, disposition, receipt, allowedTicketId, candidateTriggerId)
    if (receipt?.outcome === 'applied' &&
      (!allowedTicketId || !sameTicketControl(store, delegationId, allowedTicketId, id, receipt))) throw mismatch()
    controls.set(id, receipt)
  }
  if (store.tickets.list().some(ticket => ticket.id !== allowedTicketId &&
    (indexed.has(ticket.origin.triggerId) || store.triggers.get(ticket.origin.triggerId)?.meta?.delegationId === delegationId ||
      ticket.mandate.basis.via === 'delegation' && ticket.mandate.basis.delegation.delegationId === delegationId))) throw mismatch()
  return controls
}

/**
 * Resolve a submission from the original command, including during a stopped read.
 * A release check supplies its own ticket and reads the same durable disposition
 * without opening an Engine. Neither path infers non-admission from missing data.
 */
export function verifiedDelegationSubmission(store: Store, reader: SubmissionReader,
  row: Incoming, instanceId: string) {
  const expected = 'commandReceipt' in reader ? undefined : reader
  const { source, request } = row
  if (!request || !row.commands) throw mismatch()
  const command = row.commands[request.commandId], trigger = command?.trigger
  const id = delegationTriggerId(source, request)
  const assertUnadmitted = () => {
    if (expected !== undefined) throw mismatch()
    assertNoAdmittedDelegation(store, reader, request.delegationId, undefined, undefined, id)
  }
  if (row.admissionFence !== undefined && (trigger || row.phase !== 'stopped')) throw mismatch()
  if (!trigger) {
    assertUnadmitted()
    return { receipt: undefined, ticket: undefined }
  }
  let expectedSpec: DelegationRequest['acceptanceSpec']
  try { expectedSpec = dispatchAcceptance(undefined, request.acceptanceSpec).acceptanceSpec }
  catch { throw mismatch() }
  const stored = store.triggers.get(id)
  if (request.operation !== 'submit' || request.targetInstanceId !== instanceId ||
    command.hash !== fingerprint(request) ||
    trigger.id !== id || !stored || !isDeepStrictEqual(stored, trigger) ||
    stored.dispatch?.operation !== 'new' || stored.dispatch.commandId !== request.commandId ||
    !matchesDelegationCommand(row, command, stored) || !isDeepStrictEqual(stored.dispatch.acceptanceSpec, expectedSpec)) throw mismatch()

  const receipt = 'commandReceipt' in reader ? reader.commandReceipt(id)?.consumption : store.triggers.disposition(id)?.consumption
  if (receipt && (receipt.triggerId !== id || receipt.commandId !== request.commandId ||
    receipt.payloadHash !== command.hash)) throw mismatch()
  if (receipt?.outcome !== 'applied') {
    assertUnadmitted()
    return { receipt, ticket: undefined }
  }
  if (row.phase !== 'routed' || row.admissionFence !== undefined || store.get(commandIndex(id)) !== request.delegationId) throw mismatch()
  const submitDisposition = store.triggers.disposition(id)
  const ticket = expected?.ticket ?? (receipt.ticketId && store.tickets.get(receipt.ticketId))
  const decision = expected?.decision ?? (receipt.decisionId && store.decisions.get(receipt.decisionId))
  const authority = delegationAuthority(source, request)
  if (!ticket || ticket.id !== receipt.ticketId || ticket.origin.triggerId !== id ||
    expectedSpec !== undefined && (!isDeepStrictEqual(ticket.acceptanceSpec, expectedSpec) ||
      !isDeepStrictEqual(ticket.assignments[0]?.acceptanceSpec, expectedSpec)) ||
    !decision || decision.id !== receipt.decisionId || decision.id !== ticket.decisionId ||
    submitDisposition?.decisionId !== decision.id || submitDisposition.evalId !== decision.evalId ||
    decision.kind !== 'accept' || decision.ticketId !== ticket.id || !decision.triggerIds.includes(id) ||
    decision.mandate?.basis.via !== 'delegation' || !isDeepStrictEqual(decision.mandate.basis.delegation, authority) ||
    ticket.mandate.basis.via !== 'delegation' || !isDeepStrictEqual(ticket.mandate.basis.delegation, authority)) throw mismatch()
  if (decision.audit?.admission === 'deterministic') {
    const sourceTriggerId = request.taskContext?.source?.triggerId
    let originalTriggerId: string | undefined
    try { originalTriggerId = delegationTaskContext(stored)?.source?.triggerId }
    catch { throw mismatch() }
    if (decision.audit.requirementRef !== command.hash || stored.meta.requirementRef !== command.hash ||
      typeof sourceTriggerId !== 'string' || !sourceTriggerId.trim() || sourceTriggerId !== decision.audit.originalTriggerId ||
      sourceTriggerId !== originalTriggerId) throw mismatch()
  }
  // Cross-check in both directions. The index alone cannot reveal a deleted
  // control binding. Notes, help and pre-admission stops have no trigger.
  const controls = assertNoAdmittedDelegation(store, reader, request.delegationId, id, ticket.id)
  for (const [commandId, control] of Object.entries(row.commands)) {
    if (commandId === request.commandId || !control?.trigger) continue
    const tid = control.trigger.id
    if (!control.request || commandId !== control.request.commandId || tid !== delegationTriggerId(source, control.request) ||
      !controls.has(tid) || store.get(commandIndex(tid)) !== request.delegationId) throw mismatch()
    const result = controls.get(tid)
    if (result && (result.triggerId !== tid || result.commandId !== commandId || result.payloadHash !== control.hash ||
      result.ticketId !== undefined && result.ticketId !== ticket.id)) throw mismatch()
  }
  // A ticket can retain an input after both the command and its index have
  // disappeared. Every applied entry in controls has already passed sameTicketControl.
  const isDelegationControlTrigger = (tid: string) => {
    if (controls.has(tid) || store.get(commandIndex(tid)) === request.delegationId) return true
    const trigger = store.triggers.get(tid)
    return !trigger || trigger.source === 'delegation' || trigger.meta?.delegationId === request.delegationId
  }
  const appliedControl = (tid: string) => {
    const result = controls.get(tid)
    if (tid === id || result?.outcome !== 'applied' || store.get(commandIndex(tid)) !== request.delegationId ||
      row.commands[result.commandId]?.trigger?.id !== tid) throw mismatch()
    return result
  }
  for (const input of ticket.inputs) {
    if (input.kind === 'trigger' && input.triggerId !== id && isDelegationControlTrigger(input.triggerId) &&
      !delegatedInput(input, input.triggerId, appliedControl(input.triggerId))) throw mismatch()
  }
  const attention = ticket.attention, answer = attention?.answeredBy
  if (answer && isDelegationControlTrigger(answer.triggerId)) {
    const result = appliedControl(answer.triggerId)
    if (result.commandId !== answer.commandId || result.attentionId !== attention.id) throw mismatch()
  } else if (answer) {
    // A plain attachment can add context but only Dispatch.answer can settle a question.
    const trigger = store.triggers.get(answer.triggerId), dispatch = trigger?.dispatch
    const result = store.triggers.disposition(answer.triggerId)?.consumption
    if (trigger?.human !== true || trigger.id !== answer.triggerId || dispatch?.operation !== 'answer' || dispatch.targetTicketId !== ticket.id ||
      dispatch.controlPrecondition?.mandateDecisionId !== ticket.decisionId ||
      dispatch.attentionId !== attention.id || dispatch.commandId !== answer.commandId ||
      result?.outcome !== 'applied' || result.triggerId !== answer.triggerId || result.ticketId !== ticket.id ||
      result.commandId !== answer.commandId || result.payloadHash !== dispatch.payloadHash ||
      result.attentionId !== attention.id || typeof result.inputId !== 'string' ||
      !ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === answer.triggerId &&
        input.id === result.inputId && input.human === trigger.human && !input.context && !input.delegated)) throw mismatch()
  }
  return { receipt, ticket }
}
