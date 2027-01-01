import { delegatedWorkOf, documentWork, documentPath } from '../../core/delegated-work.ts'
/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { latestAssignment, liveTicket, type Assignment, type EngineForExecutor, type Repositories, type Ticket, type WorkerReport } from '../../core/index.ts'
import { validateWorkerReport } from '../../core/assignments.ts'
import { PullRegistry, ticketPullIdentity } from '../../core/pull-registry.ts'
import { validateStageHandoffArtifacts } from '../../core/stage.ts'
import { WorkerHelpSchema, workerHelpSnapshot, workerHelpPending } from '../../core/worker-help.ts'
import { DecisionRecordSchema, type DecisionInput } from '../worker-decisions.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, hasOpenPull, readTicketPull, type PullContext } from '../../sources/github-pull.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { withReplySources } from '../cards.ts'
import { queueReport, reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'
import type { ResearchReceipt } from '../../process-runtime/research-receipt.ts'
import { ArtifactSchema, type ArtifactInput, type TaskFiles } from '../../process-runtime/task-files.ts'
import { DepartmentRequirementSchema, type DepartmentRequirement } from '../department-requirement.ts'

/** A synchronous completion without its assignment's publication proof is invalid. */
export class WorkspacePublicationRequired extends Error {
  constructor(readonly ticketId: string, readonly assignmentId: string) {
    super('尚未保存本次仓库版本，请重试后再完成或转交工单。')
  }
}

export interface StagedReport {
  beforeCommit?(): Promise<void>
  files?: Awaited<ReturnType<TaskFiles['stageRegistration']>>
  publication?: { authorize(): void; commit(): Promise<void>; discard(): Promise<void> }
}

/** The original owner's stage function runs outside the report transaction.
 * Its synchronous registration callback commits the prepared files within it. */
export interface ReportArtifacts {
  (ticketId: string, artifacts: ArtifactInput[], receipt?: ResearchReceipt,
    presentation?: { prefix: string; status: string }, files?: StagedReport['files']): string
  stage?(ticket: Ticket, artifacts: ArtifactInput[], receipt: ResearchReceipt | undefined, ready: boolean, openPull?: boolean): Promise<StagedReport>
}

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'pendingReview' | 'statusSuperseded' | 'workerHelpAvailable' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: PullContext
  /** Optional immutable parent-project content, guarded by the actual task's current read intersection. */
  readonly parentRepository?: { tools(ticket: Ticket): Tool[] }
  readonly githubDraft?: { tools(ticket: Ticket): Tool[] }
  confirmHelp?(ticket: Ticket, ids: string[], signal: AbortSignal): Promise<() => void>
  materialTools?(ticket: Ticket): Tool[]
  modelVerificationTools?(ticket: Ticket): Tool[]
  researchTools?(ticket: Ticket): Tool[]
  prepareResearch?(ticket: Ticket, artifacts: ArtifactInput[], ready: boolean, nativeFileAssignment?: string, summary?: string):
    { blocked: string } | ResearchReceipt | undefined
  reportDecisions?(ticket: Ticket, decisions: DecisionInput[]): void
  reportArtifacts?: ReportArtifacts
  reportMissingDepartment?(ticketId: string, requirement: DepartmentRequirement, summary: string): unknown
  sendReplies(): Promise<void>
}

/** Persist verified PR identity in the same transaction as the core's thread binding. */
export function pullBindingWriter(tickets: Repositories['tickets']): NonNullable<PullContext['recordPullBinding']> {
  const write: NonNullable<PullContext['recordPullBinding']> = (ticketId, thread, binding) => {
    const ticket = tickets.get(ticketId)
    const follow = ticket?.follows?.find(item => item.thread === thread && item.own && !item.closed)
    const current = ticket && follow && ticketPullIdentity(ticket, follow)
    const sameRepository = current?.repository ? current.repository === binding.repository.toLowerCase()
      : !!follow?.repoId && follow.repoId === binding.repoId
    if (!ticket || !liveTicket(ticket) || !follow || !current || !sameRepository
      || (follow.repoId || current.repoId !== current.repository) && current.repoId !== binding.repoId
      || follow.verifiedAuthor && follow.verifiedAuthor.toLowerCase() !== binding.verifiedAuthor.toLowerCase())
      throw new Error('工单跟踪的拉取请求已变更，请重新确认。')
    Object.assign(follow, binding)
    tickets.save(ticket)
  }
  write.pullRegistry = PullRegistry.owner(tickets)
  return write
}

/** Delivery can finish while files are being staged. Its acknowledgement never revises the report itself. */
function reportContent(report: Assignment['report']) {
  if (!report) return
  const { routerRelay: _receipt, ...content } = report
  return content
}

function formatDecisionAudit(decisions: z.infer<typeof DecisionRecordSchema>[] | undefined): string {
  if (!decisions?.length) return ''
  const lines = decisions.map(item => {
    const parts = [
      `- **[${item.title.replace(/[\r\n|]+/g, ' ').trim()}]**`,
      `背景：${item.situation.replace(/[\r\n|]+/g, ' ').trim()}`,
      ...(item.options?.length ? [`备选：${item.options.map(opt => opt.replace(/[\r\n|]+/g, ' ').trim()).join(' / ')}`] : []),
      `采用：${item.chosen.replace(/[\r\n|]+/g, ' ').trim()}`,
      `依据：${item.rationale.replace(/[\r\n|]+/g, ' ').trim()}`,
      ...(item.evidence ? [`证据：${item.evidence.replace(/[\r\n|]+/g, ' ').trim()}`] : []),
    ]
    return parts.join('｜')
  })
  return `### 自主决策留痕\n${lines.join('\n')}`
}

// Zod's clone() alone retains the original shape and child validators. Rebuild the imported
// report fields too, preserving their checks, transforms and descriptions.
function freshField<S extends z.ZodType>(schema: S): S {
  function copy(value: unknown): unknown {
    if (value instanceof z.ZodType) return freshField(value)
    if (value instanceof z.core.$ZodCheck) return Reflect.construct(value.constructor, [copy(value._zod.def)])
    if (value instanceof RegExp) return new RegExp(value)
    if (Array.isArray(value)) return value.map(copy)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]))
    return value
  }
  const field = schema.clone(copy(schema.def) as S['def'])
  const meta = schema.meta()
  return meta ? field.meta(meta) : field
}

function reportSchema(host: ExecutorToolsHost, supportsHelp: boolean) {
  const login = host.github.configured() ? host.github.deployment.github?.login : undefined
  const supportsArtifacts = !!host.reportArtifacts
  const schema = z.object({
    state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
    summary: z.string().min(1),
    help: (supportsHelp ? freshField(WorkerHelpSchema) : WorkerHelpSchema).optional().describe('With progress, ask the direct parent for a missing input. Only missing is required.'),
    help_wait: z.boolean().optional().describe('Wait on existing requests when independent work runs out.'),
    help_resolved: z.array(z.string().min(1)).min(1).optional().describe('After reading and verifying answers, close those request ids with a progress report.'),
    human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
    question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
    pr_number: z.number().int().positive().nullish().describe(login !== undefined
      ? `The ticket's source PR or a PR by the account bound to its repository (default: ${login}) from a task branch or a branch named after this ticket (DSH_SUPERAGENT_NAME).`
      : 'A pull request in a repository authorized for this ticket. Specify the project repository when needed. Omit for local deliverables.'),
    repository: z.string().trim().max(300).regex(/^[\w.-]+\/[\w.-]+$/).optional()
      .describe('With pr_number, the GitHub owner/repo of the PR. Specify it when multiple mounted repositories have the same PR number.'),
    reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
    artifacts: z.array(supportsArtifacts ? freshField(ArtifactSchema) : ArtifactSchema).optional().describe('With ready or blocked: actual files relative to this ticket\'s execution directory. The owner verifies them and generates open/download links.'),
    decisions: z.array(freshField(DecisionRecordSchema)).max(8).optional().describe('Record major technical, interaction, or scope decisions resolved autonomously (especially under auto/managed mode) for audit. Example: {"title":"验证版本","situation":"有两份构建","chosen":"核对交付版","rationale":"与验收范围一致","evidence":"版本清单"}. situation is required. Put business impact in summary, never an impact key.'),
    missing_department: freshField(DepartmentRequirementSchema).optional().describe('ONLY when THIS organization itself requires a direct child sub-department subordinate to THIS organization that does not exist or is offline. NEVER use missing_department to hand off to a parent or sibling department (report state="ready" with artifacts to return completed stage work to your parent organization), and NEVER use it merely to attach draft artifacts to a blocked question (state="blocked" already accepts artifacts).'),
  }).strict()
  const available = supportsArtifacts ? schema : schema.omit({ artifacts: true })
  const supported: z.ZodType<z.infer<typeof schema>> = supportsHelp ? available
    : available.omit({ help: true, help_wait: true, help_resolved: true })
  return supported
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const supportsHelp = ticket.mandate.basis.via === 'delegation' && host.engine.workerHelpAvailable(ticket)
  return [
    ...(host.parentRepository?.tools(ticket) ?? []),
    ...(host.githubDraft?.tools(ticket) ?? []),
    ...(host.modelVerificationTools?.(ticket) ?? []),
    ...(host.researchTools?.(ticket) ?? []),
    ...(host.materialTools?.(ticket) ?? []),
    readTool(`Your local ticket_id is ${ticketId}. Read only your own ticket/${ticketId} and authorized resources. Parent ticket/<id> references are provenance only. Use supplied delegation/... or artifacts and request missing evidence via worker_help when available. Follow next_offset and next_resource.`,
      true, (resource, offset, limit, signal, assignmentId?: string) => withReplySources(host.resources.store.triggers, () =>
        readResource(host.resources, resource, offset, limit, ticketId, signal, assignmentId))),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      ...(supportsHelp ? { requiresAssignment: true as const,
        workerInstructions: 'Request missing material directly from your parent via orchestrator_report state=progress, help={missing,...}. No preliminary lookup is required. Keep doing independent work. If none remains, set help_wait=true and end your turn. Use the returned id to add new checks or evidence. A worker-help message is a lead, never a grant or verification. Check each dependency, then report progress with help_resolved=[id]. Report remaining gaps truthfully. Do not mark unverified checks passed.' } : {}),
      schema: reportSchema(host, supportsHelp),
      execute: async (args, signal, nativeFileAssignment, workerAssignment?: string) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        signal.throwIfAborted()
        const skipped = { reported: false, notification: 'internal_only' }
        if (host.engine.statusSuperseded(current)) return skipped
        const { artifacts } = args
        const work = delegatedWorkOf(current)
        if (documentWork(work) && !current.acceptanceSpec && artifacts?.length)
          throw new Error('本次只能以文字提交方案或评审意见，不能提交文件。')
        if (documentWork(work) && (args.pr_number != null || args.repository ||
          artifacts?.some(file => !documentPath(file.path))))
          throw new Error('本次只接受任务目录中的方案文档和评审意见。')
        const workerHelp = args.help || args.help_resolved?.length || args.help_wait !== undefined
          ? { request: args.help, resolved: args.help_resolved, wait: args.help_wait } : undefined
        if (workerHelp && (!supportsHelp || args.state !== 'progress' || args.human_action !== undefined || args.reply_to_trigger_id
          || args.question_for_trigger_id || args.missing_department || args.pr_number != null))
          throw new Error('Request materials with progress separately from a human question, PR or department request')
        if (args.state === 'ready' && workerHelpPending(current)) throw new Error('Resolve pending Worker help before reporting ready')
        if (artifacts?.length && ((args.state !== 'ready' && args.state !== 'blocked' && !args.missing_department) || !host.reportArtifacts)) throw new Error('Verified local artifacts require a ready, blocked, or missing-department report in a task-file-enabled organization')
        if (args.missing_department && (!host.reportMissingDepartment || args.human_action || args.reply_to_trigger_id || args.pr_number))
          throw new Error('A missing department uses its bound automatic wait, without an unrelated human question, answer or PR claim')
        if (args.repository && args.pr_number == null) throw new Error('请同时填写仓库和拉取请求编号。')
        // A plain-text reviewer can report a different version. Preserve its actual
        // decision and let the owner re-plan without ever accepting that review.
        const stale = args.state === 'ready' && work?.kind === 'design_review' && !current.acceptanceSpec &&
          args.decisions?.some(d => d.title === 'design_review' && d.evidence !== work.planEvidenceId)
        const ready = args.state === 'ready' && !args.missing_department && !stale
        const proposed: WorkerReport = { state: stale ? 'blocked' : args.state, summary: args.summary, ...(workerHelp ? { workerHelp } : {}),
          ...(args.human_action !== undefined ? { question: args.human_action } : {}),
          ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
          ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
        const owner = () => {
          signal.throwIfAborted()
          const active = host.store.tickets.get(ticketId)
          if (!active || !liveTicket(active)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
          const assignment = args.missing_department ? latestAssignment(active)
            : validateWorkerReport(active, proposed, host.resources.store)
          const expected = latestAssignment(current)
          if (!assignment || assignment.state === 'ended' || active.decisionId !== current.decisionId
            || !expected || assignment.id !== expected.id
            || (supportsHelp || args.decisions?.length || host.reportArtifacts?.stage) && assignment.id !== latestAssignment(ticket)?.id
            || workerAssignment !== undefined && workerAssignment !== assignment.id
            || nativeFileAssignment !== undefined && nativeFileAssignment !== assignment.id)
            throw new Error('Worker report assignment changed')
          if (args.pr_number != null && (!isDeepStrictEqual(active.execution?.taskBranchBindings, current.execution?.taskBranchBindings)
            || !isDeepStrictEqual(active.mandate, current.mandate) || !isDeepStrictEqual(active.pullGrants, current.pullGrants)
            || !isDeepStrictEqual(active.pullRepositories, current.pullRepositories)))
            throw new Error('工单使用的仓库、分支或 GitHub 账号已变化，请重新确认拉取请求。')
          if ((ready || artifacts?.length) && (assignment.execution?.revision !== expected.execution?.revision
            || !isDeepStrictEqual(reportContent(assignment.report), reportContent(expected.report))
            || !isDeepStrictEqual(active.inputs, current.inputs) || !isDeepStrictEqual(active.workerHelp, current.workerHelp)
            || !isDeepStrictEqual(active.follows, current.follows) || !isDeepStrictEqual(active.attention, current.attention)))
            throw new Error('工单有新的消息或进展，请先查看，再重新提交。')
          return active
        }
        const confirm = args.help_resolved?.length ? await host.confirmHelp?.(current, args.help_resolved, signal) : undefined
        const source = host.github
        const github: PullContext = Object.create(source, { pullRegistry: {
          value: source.pullRegistry ?? PullRegistry.owner(host.store.tickets) } })
        const pull = args.pr_number != null ? await readTicketPull(github, current, args.pr_number, signal, args.repository) : undefined
        // Do not bind the PR or publish any grant during preflight.
        const latest = owner()
        if (host.engine.statusSuperseded(latest)) return skipped
        const refusal = pull && claimPull(github, ticketId, pull, true)
        if (refusal) throw new Error(refusal)
        if (ready && !args.human_action && host.reportArtifacts && latest.execution?.directory) {
          const rawExecDir = latest.execution.directory
          let execDir: string | undefined
          const pullBase = pull?.base as { ref?: string; sha?: string } | undefined
          const pendingPull = pull ? {
            ...(pull.repoId && { repoId: pull.repoId }),
            prNumber: pull.number,
            headSha: pull.head.sha,
            ...(typeof pullBase?.ref === 'string' && { baseRef: pullBase.ref }),
            ...(typeof pullBase?.sha === 'string' && { baseSha: pullBase.sha }),
          } : undefined
          validateStageHandoffArtifacts(latest, artifacts, filePath => {
            execDir ??= realpathSync(rawExecDir)
            const target = realpathSync(resolve(execDir, filePath))
            const rel = relative(execDir, target)
            if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('文件路径超出工单目录范围。')
            const stat = statSync(target)
            if (!stat.isFile()) throw new Error('目标不是普通文件。')
            if (stat.size > 1024 * 1024) throw new Error('验证文件超过 1 MiB 上限。')
            return JSON.parse(readFileSync(target, 'utf8'))
          }, pendingPull)
        }
        // Running original tests must never hold the SQLite write transaction.
        const research = args.state === 'ready' || artifacts?.length
          ? host.prepareResearch?.(current, artifacts ?? [], args.state === 'ready' && !args.missing_department
            && !args.human_action && !args.question_for_trigger_id && !args.reply_to_trigger_id && !pull, nativeFileAssignment, args.summary) : undefined
        if (research && 'blocked' in research) {
          host.store.atomic(() => {
            const report = { state: 'blocked' as const, summary: research.blocked }
            const updated = host.engine.report(ticketId, report, 'executor'), relay = reportRelay(updated, report, host.engine)
            if (relay) queueReport(host, updated, relay)
          })
          throw new Error(research.blocked)
        }
        // Heavy artifact inspection and Git operations must finish outside
        // the owner's savepoint, including for a PR that remains open.
        const staged = (ready || artifacts?.length) && host.reportArtifacts?.stage
          ? await host.reportArtifacts.stage(latest, artifacts ?? [], research, ready, pull?.state === 'open' || hasOpenPull(latest)) : undefined
        const superseded = Symbol('superseded report')
        const commit = () => host.store.atomic(() => {
          const active = owner()
          if (host.engine.statusSuperseded(active)) throw superseded
          confirm?.()
          const refused = pull && claimPull(github, ticketId, pull, false, pullBindingWriter(host.store.tickets))
          if (refused) throw new Error(refused)
          const researchVerification = research
          if (args.decisions?.length) host.reportDecisions?.(active, args.decisions)
          const decisionText = formatDecisionAudit(args.decisions)
          const artifactText = artifacts?.length ? host.reportArtifacts!(ticketId, artifacts, researchVerification,
            { prefix: [args.summary, decisionText].filter(Boolean).join('\n\n'), status: args.state }, staged?.files) : ''
          const fullSummary = [stale && '评审意见对应的是另一份方案，请核对后重新安排。', args.summary, decisionText, artifactText].filter(Boolean).join('\n\n')
          if (args.missing_department) {
            const wait = host.reportMissingDepartment!(ticketId, args.missing_department, fullSummary)
            return { reported: true, notification: 'orchestrator', department_wait: wait }
          }
          const report = { ...proposed, summary: fullSummary }
          staged?.publication?.authorize()
          const updated = host.engine.report(ticketId, report, 'worker')
          const relay = withReplySources(host.resources.store.triggers, () => reportRelay(updated, report, host.engine))
          if (relay) queueReport(host, updated, relay)
          const assignment = latestAssignment(updated)
          const review = host.engine.pendingReview(updated)
          // Only the authoritative post-report state can end a native turn.
          const reviewRequired = !!review
          const completed = args.state === 'ready' && updated.id === ticketId && updated.ended?.outcome === 'completed'
            && assignment?.state === 'ended' && assignment.report?.state === 'ready'
            && assignment.id === latestAssignment(current)?.id && assignment.id === latestAssignment(ticket)?.id
            && (workerAssignment === undefined || workerAssignment === assignment.id)
            && !updated.cancellation && !updated.attention && !updated.delivery && !active.undelivered.length
            && !updated.undelivered.length && !updated.follows?.some(item => !item.closed) && !workerHelpPending(updated)
            && !reviewRequired
            ? { ticket_id: ticketId, assignment_id: assignment.id, outcome: updated.ended.outcome } : undefined
          const notification = relay || review ? 'orchestrator' : 'internal_only'
          // A relay alone does not imply review. Only this owner can distinguish these states.
          const reason = updated.cancellation || updated.ended?.outcome === 'stopped' ? 'cancelled'
            : reviewRequired ? 'review_required'
            : active.undelivered.length || updated.undelivered.length ? 'pending_messages'
            : updated.delivery ? 'pending_delivery'
            : updated.follows?.some(item => !item.closed) ? 'pending_followup'
            : workerHelpPending(updated) ? 'pending_help' : undefined
          return { reported: true, notification, ...(completed ? { terminal_completion: completed } : reason && { concludeSkippedReason: reason }),
            ...(workerHelp ? { worker_help: workerHelpSnapshot(updated) } : {}), ...(researchVerification ? { researchVerification } : {}), ...(updated.attention ? { attention: updated.attention } : {}) }
        })
        let result: ReturnType<typeof commit>
        try {
          await staged?.beforeCommit?.()
          result = commit()
        }
        catch (error) {
          const failures: unknown[] = []
          try { staged?.files?.discard() } catch (cause) { failures.push(cause) }
          try { await staged?.publication?.discard() } catch (cause) { failures.push(cause) }
          if (failures.length) throw new AggregateError([error, ...failures], '提交失败，部分文件仍需检查。')
          if (error === superseded) return skipped
          throw error
        }
        // The durable report now owns this candidate. Never discard it on
        // a lost promotion response, an abort, or a late cancellation.
        if (staged?.publication) await staged.publication.commit()
        return result
      },
    }),
  ]
}
