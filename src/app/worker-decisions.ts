/** The Worker supplies the decision content. Only the report owner supplies identity, role and time. */
import { z } from 'zod'
import { key, latestAssignment, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import type { Store } from './store.ts'

export const DecisionRecordSchema = z.object({
  title: z.string().trim().min(1).max(120).describe('One-line title of the autonomous decision.'),
  situation: z.string().trim().min(1).max(400).describe('What ambiguity, trade-off, or blocker was encountered.'),
  options: z.array(z.string().trim().min(1).max(160)).max(5).optional().describe('Candidate options considered before deciding.'),
  chosen: z.string().trim().min(1).max(240).describe('The concrete option or approach chosen.'),
  rationale: z.string().trim().min(1).max(400).describe('Why this option was chosen (code evidence, user goal, or guardrail alignment).'),
  evidence: z.string().trim().min(1).max(200).optional().describe('Optional commit SHA, file path, or test proof.'),
}).strict()

export type DecisionInput = z.infer<typeof DecisionRecordSchema>
const identity = z.string().min(1).max(200)
const decisionId = (row: DecisionInput & { instanceId: string; ticketId: string; assignmentId: string }) =>
  'dec-' + key('worker-decision', row.instanceId, row.ticketId, row.assignmentId,
    row.title, row.situation, JSON.stringify(row.options ?? []), row.chosen, row.rationale, row.evidence ?? '')
export const WorkerDecisionSchema = DecisionRecordSchema.extend({
  id: identity, at: z.iso.datetime(), tier: z.literal('L1'), actorRole: z.literal('department'), actorName: identity,
  instanceId: identity, ticketId: identity, assignmentId: identity,
}).strict().refine(row => decisionId(row) === row.id, 'Decision identity does not match the registered assignment and content')
export type WorkerDecision = z.infer<typeof WorkerDecisionSchema>
const decisions = family<WorkerDecision[]>('worker-decisions:')

export function workerDecisionHistory(store: Store, ticket: Ticket, instanceId: string): WorkerDecision[] {
  const history = z.array(WorkerDecisionSchema).parse(store.get(decisions(ticket.id)) ?? [])
  if (history.some(row => row.instanceId !== instanceId || row.ticketId !== ticket.id
    || !ticket.assignments.some(assignment => assignment.id === row.assignmentId)))
    throw new Error('Worker decision has no matching original assignment')
  return history
}

/** Called inside the same savepoint as the report, artifact grants, department waits and notifications. */
export function recordWorkerDecisions(store: Store, ticket: Ticket, owner: { instanceId: string; organizationName: string }, inputs: DecisionInput[]): void {
  const assignment = latestAssignment(ticket)
  if (!assignment || assignment.state === 'ended') throw new Error('Worker decisions require a current assignment')
  const rows = workerDecisionHistory(store, ticket, owner.instanceId)
  const at = new Date().toISOString()
  for (const input of inputs) {
    const bound = { ...DecisionRecordSchema.parse(input), instanceId: owner.instanceId, ticketId: ticket.id, assignmentId: assignment.id }
    const id = decisionId(bound)
    if (!rows.some(row => row.id === id)) rows.push(WorkerDecisionSchema.parse({
      ...bound, id, at, tier: 'L1', actorRole: 'department', actorName: owner.organizationName,
    }))
  }
  store.set(decisions(ticket.id), rows)
}
