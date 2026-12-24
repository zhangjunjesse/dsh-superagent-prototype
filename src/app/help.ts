/** The Router chooses a disposition, never a receiving identity, path, grant or version. */
import { z } from 'zod'

export const ResolveHelpSchema = z.object({
  request_id: z.string().min(1).max(200).describe('The exact revision-bound id from a pending worker_help card.'),
  action: z.enum(['source', 'delegate', 'escalate', 'unavailable']),
  summary: z.string().trim().min(1).max(4000).describe('Scoped answer, reason, or missing deliverable only. Never include secrets or other department reports.'),
  needs_user: z.enum(['decision','authority']).optional().describe('Group owner only, for an escalation requiring an actual user decision or grant. State the question in summary.'),
  source: z.string().trim().min(1).max(1000).optional().describe('Existing source hint only. Grants no access.'),
  target_instance_id: z.string().trim().min(1).max(200).optional().describe('Direct producer for delegate only.'),
}).strict().superRefine((value, ctx) => {
  if (value.needs_user && value.action !== 'escalate')
    ctx.addIssue({ code: 'custom', message: 'A user decision belongs to an escalation only.' })
  if ((value.action === 'delegate') !== !!value.target_instance_id || (value.action === 'source') !== !!value.source)
    ctx.addIssue({ code: 'custom', message: 'Only delegate requires a producer, only source requires a source hint.' })
})
export type ResolveHelp = z.infer<typeof ResolveHelpSchema>
