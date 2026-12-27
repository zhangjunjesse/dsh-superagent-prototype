/** Compact, bounded model-facing projections of triggers, tickets, threads, and decisions; full texts stay behind readable resources. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { latestAssignment, latestReport, liveTicket, reasonText, threadKey, ticketStage, type Decision, type Mandate, type ResultReview,
  type Thread, type Ticket, type TicketInput, type Trigger, type TriggerDisposition } from '../core/index.ts'
import { safeEnd } from '../sources/delegation-context.ts'
import { readBudget } from '../process-runtime/delegation-history.ts'
import { pullOf } from '../sources/github-pull.ts'
import { batchLine, inputResource } from '../executor/dsh.ts'

/** Collapses whitespace and truncates text for display previews while keeping code, angle brackets, and links intact for model readers. */
export function preview(text: string): string { return text.replace(/\s+/g, ' ').slice(0, 160) }
export function triggerCard(trigger: Trigger, disposition?: TriggerDisposition) {
  return { trigger_id: trigger.id, source: trigger.source, ...(trigger.url ? { source_url: trigger.url } : {}), actor: trigger.actor.id, thread: threadKey(trigger.threads[0]!), human: trigger.human, at: trigger.at,
    preview: preview(trigger.text), chars: trigger.text.length, read: `trigger/${trigger.id}`,
    ...(trigger.dispatch ? { dispatch: { operation: trigger.dispatch.operation, target_ticket_id: trigger.dispatch.targetTicketId,
      attention_id: trigger.dispatch.attentionId, command_id: trigger.dispatch.commandId } } : {}),
    ...(disposition ? { disposition: { ...(disposition.filtered ? { filtered: reasonText(disposition.filtered) } : {}),
      ...(disposition.decisionId ? { decision_id: disposition.decisionId } : {}),
      delivered_to: disposition.fanout } } : {}) }
}
/** The states a ticket card shows: an open ticket's stage (docs/003), and an ended ticket's outcome. */
export const TICKET_STATES = ['person/delivery', 'person/answer', 'person/review', 'person/blocked', 'person/failed', 'working', 'working/queued', 'idle',
  'completed', 'merged', 'closed', 'dropped', 'stopped', 'cancelling'] as const
export type TicketCardState = typeof TICKET_STATES[number]
function cardState(ticket: Ticket): TicketCardState {
  if (ticket.ended) return ticket.ended.outcome
  if (ticket.cancellation) return 'cancelling'
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') return `person/${stage.action}`
  return stage.stage === 'idle' ? 'idle' : stage.stage === 'working' && stage.action ? 'working/queued' : 'working'
}
type ReplySources = { get(id: string): Trigger | undefined }
// Resource and notice formatters receive plain tickets. Scope their lookup to the calling
// runtime so concurrent organizations never share a trigger directory or mutate ticket channels.
const replySources = new AsyncLocalStorage<ReplySources>()
export function withReplySources<T>(sources: ReplySources, project: () => T): T {
  return replySources.run(sources, project)
}
/** Only a current question has already passed Core's mandatory human channel check. */
export function hasExternalAsker(ticket: Ticket, id: string | undefined, sources = replySources.getStore()) {
  if (!id) return false
  if (!sources) return ticket.attention?.triggerId === id
  const trigger = sources.get(id)
  return !!trigger?.human && !!trigger.channel
}
/** Reveal availability without exposing channel identifiers or treating an asker as a result destination. */
export function replyCapability(ticket: Ticket, sources = replySources.getStore()) {
  if (ticket.channels.length || sources?.get(ticket.origin.triggerId)?.channel) return { reply_channel: true }
  if (hasExternalAsker(ticket, ticket.attention?.triggerId, sources) || ticket.answers?.some(id => hasExternalAsker(ticket, id, sources)))
    return { reply_channel: true, ...(ticket.mandate.basis.via === 'delegation' && {
      result_delivery: 'Results return automatically to the parent through delegation. Reply only to the linked human question.',
    }) }
  return { reply_channel: false, ...(ticket.mandate.basis.via === 'delegation' && {
    result_delivery: 'Results return automatically to the parent through delegation. Do not call orchestrator_reply.',
  }) }
}
export function ticketCard(ticket: Ticket) {
  const ended = ticket.ended && { at: ticket.ended.at, by: ticket.ended.by, reason: ticket.ended.reason ?? ticket.ended.outcome }
  const { attention } = ticket
  return { ticket_id: ticket.id, ...replyCapability(ticket), title: ticket.title, state: cardState(ticket), strength: ticket.mandate.strength,
    ...(pullOf(ticket) ? { pr_number: pullOf(ticket) } : {}), ...(ended ? { ended } : {}),
    ...(attention ? { attention: { question: attention.question, ...attention.triggerId ? { trigger_id: attention.triggerId } : {} } } : {}),
    preview: preview(latestReport(ticket)?.summary ?? ''), read: `ticket/${ticket.id}` }
}
/** Strips `policyVersion`, an internal hash that callers never query by. */
const mandateOf = ({ policyVersion: _version, ...mandate }: Mandate) => mandate
export const INPUTS = 10, ASSIGNMENTS = 3
const INPUT_TEXT = 80
/** Summarizes a ticket input inline for short text or as a resource reference, omitting decision IDs for worker Sessions. */
export function inputLine(ticket: Ticket, input: TicketInput, worker = false) {
  const read = { read: inputResource(ticket.id, input.id) }
  const names = input.kind === 'trigger' || input.kind === 'resumed' ? { trigger_id: input.triggerId }
    : input.kind === 'reopen' && !worker ? { decision_id: input.decisionId }
    : input.kind !== 'text' ? read
    : input.text.length <= INPUT_TEXT ? { text: input.text }
    : { preview: preview(input.text).slice(0, INPUT_TEXT), chars: input.text.length, ...read }
  return { kind: input.kind, at: input.at, ...names, ...ticket.undelivered.includes(input.id) ? { undelivered: true } : {} }
}
type ReviewView = (assignment: string, review: ResultReview) => { preferred: { read: string; chars: number; limit: number } } | undefined
/** Keep observed work separate from a worker's claim and from the Executor's own escalation. */
export function workerExecutionFacts(ticket: Ticket, assignment = latestAssignment(ticket)) {
  const execution = assignment?.execution
  // A legacy report may be a child projection or a system notice. Only claim recorded worker evidence.
  const delegated = assignment?.executionTargets?.length || assignment?.executionTarget && assignment.executionTarget !== 'local'
  const report = delegated ? null : execution?.lastWorkerReport
  return {
    last_worker_report: report ? { state: report.state, at: report.at } : null,
    turn_purpose: execution?.turnPurpose ?? 'unknown',
    managed_background_work: execution?.managedBackgroundWork ?? 'unknown',
    continuation_required: liveTicket(ticket) && assignment?.state === 'running' && execution?.disposition === 'queued',
  }
}
export function assignmentLine(ticket: Ticket, item: Ticket['assignments'][number], view?: ReviewView) {
  return { id: item.id, state: item.state, at: item.createdAt, ...(item.endedReason ? { ended_reason: reasonText({ code: item.endedReason }) } : {}),
    ...(item.execution ? workerExecutionFacts(ticket, item) : {}),
    ...(item.executionTargets?.length ? { execution_targets: item.executionTargets } : item.executionTarget ? { execution_target: item.executionTarget } : {}),
    ...(item.continuation ? { continuation: { review_id: item.continuation.reviewId, read: `ticket/${ticket.id}/continuation/${item.id}` } } : {}),
    ...(item.resultReviews?.length ? { result_reviews: item.resultReviews.map(review => ({ id: review.id, at: review.at,
      ...view?.(item.id, review), evidence_ref: review.evidenceRef, ...(review.decision ? { decision: review.decision.kind } : {}), read: `ticket/${ticket.id}/review/${review.id}` })) } : {}),
    ...(item.report ? { report: { state: item.report.state, at: item.report.at, preview: preview(item.report.summary).slice(0, 100),
      chars: item.report.summary.length, read: `ticket/${ticket.id}/report/${item.id}` } } : {}) }
}
export function newestPage<T, L>(items: readonly T[], offset: number, size: number, line: (item: T) => L, next: string) {
  const newest = items.slice().reverse()
  const more = offset + size < newest.length
  return { items: newest.slice(offset, offset + size).map(line), ...more ? { next_resource: next, next_offset: offset + size } : {} }
}
export interface TicketThread { thread: string; context?: true; bound?: true }
/** Each covered range starts at zero in the caller's newest-first, permission-filtered list. */
export function coveredPages<A, I>(ticket: Ticket, assignments: A[], inputs: I[]) {
  const page = <T>(items: T[], section: 'assignments' | 'inputs') => ({ items, ...items.length < ticket[section].length
    ? { next_resource: `ticket/${ticket.id}/${section}`, next_offset: items.length } : {} })
  return {
    assignments: page(assignments, 'assignments'), assignments_covered: assignments.length,
    assignments_total: ticket.assignments.length, all_assignments_included: assignments.length === ticket.assignments.length,
    inputs: page(inputs, 'inputs'), inputs_covered: inputs.length,
    inputs_total: ticket.inputs.length, all_inputs_included: inputs.length === ticket.inputs.length,
  }
}
/** Projects a ticket with its linked triggers, threads, and first pages of assignments and inputs, omitting decision IDs for workers. */
export function ticketDetails(ticket: Ticket, threads: TicketThread[], batch: readonly Trigger[], worker = false, view?: ReviewView,
  budget = readBudget(worker)) {
  // Drop card preview because the latest report's preview is already shown on the first assignment entry.
  const { preview: _preview, ...card } = ticketCard(ticket)
  const origins = batch.map(trigger => {
    const line = batchLine(trigger)
    return line.preview === trigger.text ? line : { ...line, truncated: true }
  })
  const base = { ...card, trigger_id: ticket.origin.triggerId, ...origins.length ? { batch: origins } : {},
    ...worker ? {} : { decision_id: ticket.decisionId }, threads, directory: ticket.execution?.directory,
    scope: ticket.mandate.scope, requested_by: ticket.mandate.actor.id,
    assignment: `ticket/${ticket.id}/assignment`, result: `ticket/${ticket.id}/result`, transcript: `ticket/${ticket.id}/transcript` }
  const assignments = ticket.assignments.slice(-ASSIGNMENTS).reverse().map(item => assignmentLine(ticket, item, view))
  const inputs = ticket.inputs.slice(-INPUTS).reverse().map(input => inputLine(ticket, input, worker))
  // Remove whole oldest rows only. A single large row stays reachable through its list, even at offset zero.
  for (;;) {
    const details = { ...base, ...coveredPages(ticket, assignments, inputs) }
    if (JSON.stringify(details).length <= budget || !assignments.length && !inputs.length) return details
    if (!inputs.length || assignments.length > 1 && JSON.stringify(assignments).length > JSON.stringify(inputs).length) assignments.pop()
    else inputs.pop()
  }
}

export function threadCard(thread: Thread, label: string) {
  return { thread: thread.key, label, source: thread.ref.source, tickets: thread.subscriptions,
    ...(thread.evaluating ? { evaluating: { since: thread.evaluating.startedAt, deadline: thread.evaluating.deadline } } : {}),
    pending: thread.pending.length,
    ...(thread.meta.pollError ? { error: preview(String(thread.meta.pollError)) } : {}), ...(thread.meta.url ? { url: thread.meta.url } : {}),
    read: `thread/${thread.key}` }
}
export function decisionCard(decision: Decision) {
  return { decision_id: decision.id, kind: decision.kind, reason: reasonText(decision.reason), strength: decision.strength,
    thread: decision.threadKey,
    trigger_ids: decision.triggerIds, ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}), at: decision.at,
    read: `decision/${decision.id}` }
}
export function decisionDetails(decision: Decision) {
  return { ...decisionCard(decision), ...(decision.mandate ? { mandate: mandateOf(decision.mandate) } : {}),
    ...(decision.audit ? { audit: decision.audit } : {}) }
}
/** Shrink only the text, measuring the entire result including metadata, escapes and the updated cursor. */
export function fitTextPage<T extends { text: string; offset: number; next_offset: number | null }>(page: T, budget: number,
  nextResource?: string): (T & { next_resource?: string }) | undefined {
  const continuing = nextResource ? { ...page, next_resource: nextResource } : page
  const current = page.next_offset === null ? page : continuing
  if (JSON.stringify(current).length <= budget) return current
  let left = 0, right = Math.min(page.text.length - 1, budget), best: T | undefined
  while (left < right) {
    const middle = Math.ceil((left + right) / 2)
    const end = (page.text.codePointAt(middle - 1) ?? 0) > 0xffff ? middle - 1 : middle
    const part = { ...continuing, next_offset: page.offset + end, text: page.text.slice(0, end) }
    if (JSON.stringify(part).length > budget) right = middle - 1
    else { left = middle; if (end) best = part }
  }
  return best
}
/** Slices text by UTF-16 code units so concatenated pages reconstruct the exact string. */
export function textPage(resource: string, text: string, offset: number, limit: number,
  budget = resource.startsWith('delegation:') ? 212991 : readBudget(false), nextResource?: string) {
  const end = resource.startsWith('delegation/') || resource.startsWith('delegation:') || /^ticket\/[^/]+\/review\//.test(resource) ? safeEnd(text, offset, limit) : Math.min(text.length, offset + limit)
  const page = fitTextPage({ resource, offset, total_chars: text.length, next_offset: end < text.length ? end : null, text: text.slice(offset, end) }, budget, nextResource)
  if (!page) throw new Error('The resource name and page metadata exceed the read budget')
  return page
}
export function relatedTickets(tickets: readonly Ticket[]) {
  const order = [...tickets].sort((a, b) => Number(!a.ended) === Number(!b.ended) ? b.createdAt.localeCompare(a.createdAt) : a.ended ? 1 : -1)
  return { related_tickets: order.slice(0, 8).map(ticketCard), tickets_total: tickets.length }
}
