/** Ticket stage classification and retry eligibility (docs/003). */
import { latestAssignment, liveTicket, reportReference, waitsForPerson, type ResultReview, type Ticket } from './model.ts'
import { matchesReviewReport } from './result-reviews.ts'

/** High-level execution stage of a ticket: waiting on a person, actively working or queued, idle between turns, or ended. */
export type TicketStage = { stage: 'person'; action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' }
  | { stage: 'working'; action?: 'queued' } | { stage: 'idle' } | { stage: 'ended' }

/** Classifies a ticket's stage; the rules follow the table in docs/003 in order, where the first matching row wins. */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) return { stage: 'ended' }
  if (ticket.delivery) return { stage: 'person', action: 'delivery' }
  if (ticket.attention && !ticket.attention.answeredBy) return { stage: 'person', action: 'answer' }
  const assignment = latestAssignment(ticket)
  const report = assignment?.report?.state
  if (report === 'ready' && assignment?.execution?.disposition !== 'active' && assignment?.execution?.disposition !== 'queued')
    return { stage: 'person', action: 'review' }
  // A human follow-up after a blocked or failed report returns the ticket to the executor.
  if ((report === 'blocked' || report === 'failed') && waitsForPerson(ticket)) return { stage: 'person', action: report }
  if (!assignment || assignment.state === 'pending') return { stage: 'working', action: 'queued' }
  if (assignment.execution?.disposition === 'queued') return { stage: 'working', action: 'queued' }
  if (assignment.execution?.disposition === 'waiting') return { stage: 'idle' }
  if (assignment.execution?.disposition === 'active') return { stage: 'working' }
  if (report === 'waiting' || assignment.state === 'ended') return { stage: 'idle' }
  return { stage: 'working' }
}

/** True when an open ticket is stalled on a blocked/failed report without a newer human follow-up, or has a failed input delivery. */
export function canRetry(ticket: Ticket): boolean {
  return !ticket.ended && !ticket.cancellation && (waitsForPerson(ticket) || !!ticket.delivery)
}

/** A report can belong to a local recovery turn long before that turn requests its retry.
 * Questions have their own identity. A newer input, assignment or report retires the old failure. */
export function failureStatus(ticket: Ticket, reportRef: string, owner?: { recovering?(ticket: Ticket): boolean },
  destination: 'notification' | 'delegation' = 'notification'): 'current' | 'held' | 'obsolete' {
  const assignment = latestAssignment(ticket), report = assignment?.report
  // A blocked request for input is already represented by the question. An executor
  // failure has its own identity even if the earlier question has not been answered.
  if (destination === 'notification' && report?.state === 'blocked' && ticket.attention && !ticket.attention.answeredBy)
    return 'obsolete'
  if (!liveTicket(ticket) || !assignment || assignment.state === 'ended' || !report
    || (report.state !== 'blocked' && report.state !== 'failed') || reportReference(assignment) !== reportRef
    || !waitsForPerson(ticket)
    || assignment.execution?.disposition === 'active' || assignment.execution?.disposition === 'queued') return 'obsolete'
  return recoveryPending(ticket, owner) ? 'held' : 'current'
}

/** Undecided evidence remains available to the original reviewer even after retries stop.
 * A replacement model can still claim it, but only a sent retry restores the hold. */
export function reviewRecovering(review: ResultReview | undefined): boolean {
  const failure = review?.modelFailure
  return !!review && !review.decision && (!failure || failure.retryAt !== undefined || failure.retrySentAt !== undefined)
}

/** Input delivery failures can refer to the same work still being reviewed or recovered. */
export function recoveryPending(ticket: Ticket, owner?: { recovering?(ticket: Ticket): boolean }): boolean {
  const assignment = latestAssignment(ticket)
  if (assignment?.report?.routerRelay?.pending) return true
  if (owner?.recovering) return owner.recovering(ticket)
  // Read-only older adapters cannot authenticate the context. Respect active reviews on matching reports.
  const review = assignment?.resultReviews?.at(-1)
  return !!assignment && !!review && matchesReviewReport(assignment, review) && reviewRecovering(review)
}
