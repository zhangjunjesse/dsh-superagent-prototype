/** Worker-originated material requests. Authority and identity always come from the live machine delegation. */
import { z } from 'zod'
import { key } from './ids.ts'
import { latestAssignment, liveTicket, runningAssignment, type Ticket, type TicketInput, type Trigger } from './model.ts'

const description = z.string().trim().min(1).max(1000)
// For derived outputs, distinguish a concrete preparation from a source lookup.
// These facts identify the work and carry no authority to run it.
const digest = z.string().regex(/^[a-f0-9]{64}$/)
/** A child can name one candidate file. The parent must independently establish the
 * same coordinates. No arguments, working directory, identities or grants enter here. */
export const SupplyReadSchema = z.strictObject({
  operation: z.enum(['git_read', 'workspace_read']),
  repoId: z.string().min(1).max(200).refine(value => value === value.trim() && !/[\\/:*?"<>|\x00-\x1f\x7f]|[.]$/.test(value)),
  headSha: z.string().regex(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  path: z.string().min(1).max(1000).refine(value => value.isWellFormed() && !value.startsWith('-')
    && !/[\\:*?"<>|\x00-\x1f\x7f]/.test(value)
    && value.split('/').every(part => part && !/[. ]$/.test(part)
      && !/^(?:\.git|\.sj-workspace-lease\.json|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i.test(part))),
})
export type SupplyRead = z.infer<typeof SupplyReadSchema>
const preparation = z.strictObject({
  source: description, action: description, inputDigest: digest,
  dependencyLockDigest: digest.nullable(), conditionsDigest: digest,
  outputId: description.optional().describe('Stable output identity from the source build specification, including platform or target. Omit if unknown. Never invent a default.'),
  independent: z.literal(true).optional().describe('Set when an independent production run is required.'),
})
const fields = {
  supply: SupplyReadSchema.optional().describe('Ask the parent to inspect one exact file at an authorized Git revision. This is only a proposal.'),
  preparation: preparation.optional().describe('For derived outputs include source, action and exact inputs, lock and build conditions, without credentials.'),
  missing: description, purpose: description.optional(), version: description.optional(),
  checks: z.array(description).optional(), searched: z.array(description).optional(), continuing: description.optional(),
}
export const WorkerHelpSchema = z.object({
  ...fields,
  id: z.string().min(1).optional().describe('Use the original request id for new evidence about this same missing input.'),
  wait: z.boolean().optional().describe('True only if all available independent work has finished.'),
}).strict()
export const WorkerHelpRequestSchema = z.object({
  ...fields, id: z.string().min(1), revision: z.number().int().positive(), sequence: z.number().int().positive(),
  assignmentId: z.string().min(1), status: z.enum(['open', 'answered', 'resolved']),
  // Machine-only fields. An upstream request can be withdrawn by its coordinator when the child supersedes it.
  forwarded: z.literal(true).optional(), superseded: z.literal(true).optional(),
}).strict().refine(item => !item.superseded || item.forwarded && item.status === 'resolved',
  'Only a forwarded request may be closed as superseded')
export const WorkerHelpAnswerSchema = z.object({
  id: z.string().min(1), revision: z.number().int().positive(), text: z.string().trim().min(1).max(4000),
  source: description.optional(),
}).strict()
export const WorkerHelpSnapshotSchema = z.object({
  sequence: z.number().int().nonnegative(), requests: z.array(WorkerHelpRequestSchema), transferCount: z.number().int().nonnegative().optional(),
  /** An explicit failure report made after consumption of every current answer. */
  failureAfterRead: z.number().int().positive().optional(),
}).strict()
export type WorkerHelpRequest = z.infer<typeof WorkerHelpRequestSchema>
export type WorkerHelpAnswer = z.infer<typeof WorkerHelpAnswerSchema>
export type WorkerHelpReport = { request?: z.infer<typeof WorkerHelpSchema>; wait?: boolean; resolved?: string[] }
export type WorkerHelpSnapshot = z.infer<typeof WorkerHelpSnapshotSchema>
export type WorkerHelpState = WorkerHelpSnapshot & {
  /** Bound to the input prefix of the worker report. Any later input cancels this wait intent. */
  waiting?: { assignmentId: string; inputs: number; sequence: number }
  /** Revisioned worker wake intent. This record survives process interruption and never creates another ticket. */
  retry?: { assignmentId: string; inputs: number; sequence: number; id: string; due: number; attempts: number; cooldowns: number }
  retryCount?: number
  waking?: string
  forwarded?: string[]
}

export function workerHelpEnabled(ticket: Ticket, origin: Trigger | undefined): boolean {
  const basis = ticket.mandate.basis
  const context = origin?.meta.taskContext
  return basis.via === 'delegation' && !!origin && !origin.human && origin.id === ticket.origin.triggerId
    && origin.source === 'delegation' && origin.meta.delegationId === basis.delegation.delegationId
    && !!context && typeof context === 'object' && 'materialMode' in context && context.materialMode === 'pull'
}

/**
 * A native acknowledgement remains final for its original assignment even if that assignment was interrupted
 * before consumption. Reuse request and input identities, issuing exactly one native offer per replacement.
 */
export const workerHelpNativeRequestId = (assignmentId: string, inputIds: string[]): string =>
  key('worker-help-delivery', assignmentId, ...inputIds)

/** An upstream request belongs to one branch and one revision, even across Worker replacement. */
export const forwardedHelpId = (ticketId: string, branchId: string, request: Pick<WorkerHelpRequest, 'id' | 'revision'>) =>
  key('forwarded-help', ticketId, branchId, request.id, String(request.revision))

/** Keep coordinator-only inputs private even when an older ticket has just one of the two markers. */
export function isForwardedHelp(ticket: Ticket, request: string | WorkerHelpRequest): boolean {
  const state = ticket.workerHelp
  const id = typeof request === 'string' ? request : request.id
  const item = typeof request === 'string' ? state?.requests.find(row => row.id === id) : request
  return item?.forwarded === true || state?.forwarded?.includes(id) === true
}

/** The snapshot replaces every previous state at once, so a poll may safely skip intermediate progress reports. */
export function workerHelpSnapshot(ticket: Ticket): WorkerHelpSnapshot {
  return { sequence: ticket.workerHelp?.sequence ?? 0, requests: structuredClone(ticket.workerHelp?.requests ?? []),
    ...(ticket.workerHelp?.failureAfterRead && ticket.workerHelp.failureAfterRead === ticket.workerHelp.sequence
      && { failureAfterRead: ticket.workerHelp.sequence }),
    ...(ticket.workerHelp?.transferCount ? { transferCount: ticket.workerHelp.transferCount } : {}) }
}

/** Record causality in the report transaction. Receipt and report timestamps may be equal or reversed. */
export function recordHelpDisposition(ticket: Ticket, failed: boolean): void {
  const state = ticket.workerHelp
  if (!state) return
  delete state.failureAfterRead
  if (failed && state.requests.some(request => request.status === 'answered')
    && state.requests.every(request => request.status === 'resolved' || request.status === 'answered' && answerRead(ticket, request)))
    state.failureAfterRead = state.sequence
}

export const workerHelpPending = (ticket: Ticket): boolean =>
  !!ticket.workerHelp?.requests.some(request => request.status !== 'resolved')

export function workerHelpWaiting(ticket: Ticket): boolean {
  const wait = ticket.workerHelp?.waiting
  return !!wait && wait.assignmentId === runningAssignment(ticket)?.id && wait.inputs === ticket.inputs.length
    && wait.sequence === ticket.workerHelp?.sequence && !ticket.undelivered.length && workerHelpPending(ticket)
    && !ticket.inputs.some(input => (input.kind === 'trigger' || input.kind === 'worker-help') && input.readAt === null)
}

/** Completion requires an explicit disposition. An answer is a lead, never verification that the missing work passed. */
export function recordWorkerHelp(ticket: Ticket, report: WorkerHelpReport): void {
  const assignment = runningAssignment(ticket)
  if (!assignment || !liveTicket(ticket)) throw new Error('A live Worker assignment must request help')
  const state = ticket.workerHelp ??= { sequence: 0, requests: [] } as WorkerHelpState
  for (const id of new Set(report.resolved)) {
    const request = state.requests.find(item => item.id === id && item.assignmentId === assignment.id)
    if (!request || isForwardedHelp(ticket, request)) throw new Error('Unknown Worker help request')
    if (request.status === 'resolved') continue
    if (request.status !== 'answered' || !answerRead(ticket, request)) throw new Error('Read and verify the parent answer before resolving Worker help')
    request.status = 'resolved'
    request.revision++
    request.sequence = ++state.sequence
  }
  if (report.request) {
    const { id, wait: _wait, ...data } = WorkerHelpSchema.parse(report.request)
    const match = (request: WorkerHelpRequest) => request.version === data.version && request.purpose === data.purpose
      && (request.missing === data.missing || !!data.preparation?.outputId)
      && JSON.stringify(request.supply) === JSON.stringify(data.supply)
      && JSON.stringify(request.preparation) === JSON.stringify(data.preparation)
    const previous = state.requests.find(item => item.assignmentId === assignment.id && item.status !== 'resolved'
      && !isForwardedHelp(ticket, item)
      && (id ? item.id === id : match(item)))
    if (id && !previous) throw new Error('Unknown or resolved Worker help request')
    if (!previous) {
      const sequence = ++state.sequence
      state.requests.push({ ...data, id: key('worker-help', ticket.id, assignment.id, String(sequence)), assignmentId: assignment.id,
        revision: 1, sequence, status: 'open' })
    } else {
      if (Object.hasOwn(data, 'supply') && JSON.stringify(data.supply) !== JSON.stringify(previous.supply))
        throw new Error('要核对其他文件或版本，请重新提出补件请求。')
      const changed = data.preparation && JSON.stringify(data.preparation) !== JSON.stringify(previous.preparation)
        || data.version && data.version !== previous.version || data.purpose && data.purpose !== previous.purpose
      const checks = [...new Set([...(previous.checks ?? []), ...(data.checks ?? [])])]
      const searched = [...new Set([...(previous.searched ?? []), ...(data.searched ?? [])])]
      // Rephrasing remaining work is not evidence, and a duplicate call must not wake the parent again.
      if (checks.length !== (previous.checks?.length ?? 0) || searched.length !== (previous.searched?.length ?? 0)
        || changed) {
        if (previous.status === 'answered' && !answerRead(ticket, previous)) throw new Error('Read the existing answer before requesting more evidence')
        Object.assign(previous, data, { checks, searched, status: 'open', revision: previous.revision + 1, sequence: ++state.sequence })
      }
    }
  }
  if (report.wait ?? report.request?.wait) {
    if (!state.requests.some(item => item.status === 'open')) throw new Error('There is no open Worker help request to wait for')
    if (!ticket.undelivered.length && !state.requests.some(item => item.status === 'answered'))
      state.waiting = { assignmentId: assignment.id, inputs: ticket.inputs.length, sequence: state.sequence }
  } else delete state.waiting
}

function answerRead(ticket: Ticket, request: WorkerHelpRequest): boolean {
  return ticket.inputs.some(input => input.kind === 'worker-help' && input.answer.id === request.id
    && input.answer.revision === request.revision - 1 && !!input.readAt)
}

/** Repeating a committed answer after an ACK was lost is harmless. A changed answer on the same revision is a conflict. */
export function answerWorkerHelp(ticket: Ticket, assignmentId: string, raw: WorkerHelpAnswer, at: string): TicketInput | undefined {
  const state = ticket.workerHelp, answer = WorkerHelpAnswerSchema.parse(raw)
  const request = state?.requests.find(item => item.id === answer.id)
  if (!state || !request || request.assignmentId !== assignmentId || latestAssignment(ticket)?.id !== assignmentId)
    throw new Error('The Worker help request is not bound to this assignment')
  const id = key('worker-help-answer', ticket.id, answer.id, String(answer.revision))
  const old = ticket.inputs.find(input => input.id === id)
  if (old) {
    if (old.kind === 'worker-help' && old.answer.text === answer.text && old.answer.source === answer.source) return
    throw new Error('Conflicting Worker help answer')
  }
  if (request.status !== 'open' || request.revision !== answer.revision) throw new Error('Stale Worker help answer')
  if (workerHelpWaiting(ticket)) state.waking = assignmentId
  request.status = 'answered'
  request.sequence = ++state.sequence
  request.revision++
  delete state.waiting
  return { id, kind: 'worker-help', answer, at }
}

/** Keep request ids across a verified restart. An answer addressed to the former assignment cannot start the new one. */
export function transferWorkerHelp(ticket: Ticket, assignmentId: string): void {
  const state = ticket.workerHelp
  if (!state) return
  delete state.waiting
  delete state.retry
  delete state.waking
  for (const request of state.requests) {
    if (request.status === 'resolved' || request.assignmentId === assignmentId) continue
    state.transferCount = (state.transferCount ?? 0) + 1
    request.assignmentId = assignmentId
    request.sequence = ++state.sequence
  }
}
