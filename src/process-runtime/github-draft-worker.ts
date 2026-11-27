/** The original Worker delivers its own assignment through the authenticated connection owner. */
import { z } from 'zod'
import { key, latestAssignment, type Ticket } from '../core/index.ts'
import { reportRelay } from '../app/notices.ts'
import type { Runtime } from '../app/runtime.ts'
import { tool, type Tool } from '../app/tools/tool.ts'
import { family } from '../kv.ts'
import { DelegatedGithubDraftReceiptSchema, type DelegatedGithubDraftReceipt } from './delegation-contract.ts'
import { GithubDraftBranchesSchema, GithubDraftCandidateSchema, GithubDraftObservationSchema, GithubDraftReceiptSchema,
  type GithubDraftReceipt, type GithubDraftRequest } from './github-draft-contract.ts'
import type { ProcessHost } from './runtime.ts'

const { repository, head, base, candidateSha, baseSha } = GithubDraftCandidateSchema.shape
const InputSchema = z.object({ repository, head, base, candidate_sha: candidateSha, base_sha: baseSha }).strict()
const receipts = family<DelegatedGithubDraftReceipt>('process-runtime:github-draft:receipt:')
const candidates = family<{ candidateSha: string; baseSha: string }>('process-runtime:github-draft:candidate:')

export function githubDraftSummary(receipt: GithubDraftReceipt): string {
  return `草稿 PR #${receipt.number} · ${receipt.url}\n来源 ${receipt.repository} / ${receipt.head} · ${receipt.candidateSha}\n目标 ${receipt.base} · 交付基线 ${receipt.baseSha} · 远端读回 ${receipt.observedBaseSha}`
}

/** Receipts are issued by the host and indexed by the real local assignment, including after restart. */
export class GithubDraftWorker {
  private readonly pending = new Map<string, Promise<GithubDraftReceipt>>()
  constructor(private instanceId: string, private runtime: () => Pick<Runtime, 'store' | 'engine' | 'sessions'>,
    private available: (ticket: Ticket) => boolean,
    private host: Pick<ProcessHost, 'deliverGithubDraft' | 'inspectGithubDraft'>) {}

  receipt(ticketId: string, assignmentId: string): DelegatedGithubDraftReceipt | undefined {
    const stored = this.runtime().store.get(receipts(key(ticketId, assignmentId)))
    if (!stored) return
    const result = DelegatedGithubDraftReceiptSchema.parse(stored)
    if (result.instanceId !== this.instanceId || result.ticketId !== ticketId || result.assignmentId !== assignmentId)
      throw new Error('Stored draft receipt does not belong to this Worker assignment')
    return result
  }

  private current(request: Pick<GithubDraftRequest, 'ticketId' | 'assignmentId'>): boolean {
    const ticket = this.runtime().store.tickets.get(request.ticketId)
    return !!ticket && latestAssignment(ticket)?.id === request.assignmentId && this.available(ticket)
  }

  private report(ticketId: string, state: 'blocked' | 'ready', summary: string): void {
    const { engine, sessions } = this.runtime(), report = { state, summary }
    const updated = engine.report(ticketId, report), relay = reportRelay(updated, report)
    if (relay) sessions.relay(relay.id, relay.text)
  }

  private async deliverBound(request: GithubDraftRequest): Promise<GithubDraftReceipt> {
    const { store } = this.runtime(), { ticketId, assignmentId, repository, head, base, candidateSha, baseSha } = request
    const requireOwner = () => {
      if (!this.current(request)) throw new Error('The draft request no longer belongs to the current development assignment')
    }
    let receipt: GithubDraftReceipt
    try {
      store.atomic(() => {
        requireOwner()
        // Each authorized branch pair has one fixed candidate even if the owner's acknowledgement is lost.
        const binding = candidates(key(ticketId, assignmentId, repository.toLowerCase(), head, base)), prior = store.get(binding)
        if (prior && (prior.candidateSha !== candidateSha || prior.baseSha !== baseSha))
          throw new Error('This assignment already bound a different draft candidate or target baseline')
        if (!prior) store.set(binding, { candidateSha, baseSha })
      })
      const readback = GithubDraftReceiptSchema.safeParse(await this.host.deliverGithubDraft!(request))
      if (!readback.success || readback.data.repository.toLowerCase() !== repository.toLowerCase() || readback.data.head !== head || readback.data.base !== base
        || readback.data.candidateSha !== candidateSha || readback.data.baseSha !== baseSha)
        throw new Error('Read-back draft receipt does not match the requested candidate or baseline')
      receipt = readback.data
    } catch (error) {
      // The authenticated owner returns user-facing reasons and the actual remote actions it could verify.
      const reason = error instanceof Error ? error.message : 'The connection owner could not confirm the draft result.'
      store.atomic(() => { if (this.current(request)) this.report(ticketId, 'blocked', `草稿 PR 交付受阻。\n${reason}`) })
      throw error
    }
    const reported = store.atomic(() => {
      // A confirmed remote action remains historical evidence even if the old assignment was stopped while waiting.
      store.set(receipts(key(ticketId, assignmentId)), { instanceId: this.instanceId, ticketId, assignmentId, receipt })
      if (!this.current(request)) return false
      this.report(ticketId, 'ready', githubDraftSummary(receipt))
      return true
    })
    if (!reported) throw new Error('The verified draft was recorded on its original assignment. It no longer belongs to the current development assignment.')
    return receipt
  }

  tools(ticket: Ticket): Tool[] {
    if (!this.host.inspectGithubDraft && !this.host.deliverGithubDraft) return []
    const assignment = latestAssignment(ticket)
    if (!assignment || !this.available(ticket)) return []
    const binding = { ticketId: ticket.id, assignmentId: assignment.id }, tools: Tool[] = []
    if (this.host.inspectGithubDraft) tools.push(tool({
      name: 'orchestrator_inspect_github_draft', requiresAssignment: true,
      description: 'Read and bind the first remote source and target commit IDs for this order through the management connection. A null headSha means the remote source branch was absent. baseSha is the original target baseline. currentBaseSha reports a later target version. A changed source requires resolving the conflict. For a local candidate use this ticket’s own committed version.',
      schema: GithubDraftBranchesSchema,
      execute: async (branches, signal) => {
        signal.throwIfAborted()
        if (!this.current(binding)) throw new Error('The branch inspection no longer belongs to the current development assignment')
        const result = GithubDraftObservationSchema.safeParse(await this.host.inspectGithubDraft!({ ...branches, ...binding }))
        signal.throwIfAborted()
        if (!this.current(binding)) throw new Error('The branch inspection no longer belongs to the current development assignment')
        if (!result.success || result.data.repository.toLowerCase() !== branches.repository.toLowerCase()
          || result.data.head !== branches.head || result.data.base !== branches.base)
          throw new Error('Remote branch observation does not match the authorized repository and branches')
        const { headSha, baseSha } = result.data
        if (headSha) {
          const { store } = this.runtime()
          const fixed = candidates(key(ticket.id, assignment.id, branches.repository.toLowerCase(), branches.head, branches.base))
          store.atomic(() => {
            const prior = store.get(fixed)
            if (prior && (prior.candidateSha !== headSha || prior.baseSha !== baseSha))
              throw new Error('The remote branch observation conflicts with this assignment’s bound candidate or target baseline')
            if (!prior) store.set(fixed, { candidateSha: headSha, baseSha })
          })
        }
        return result.data
      },
    }))
    if (this.host.deliverGithubDraft) tools.push(tool({ name: 'orchestrator_deliver_github_draft', requiresAssignment: true,
      workerInstructions: 'When the original group order requests a draft PR through the management connection, use the offered branch inspection and draft delivery tools. Use this ticket’s committed version for a local candidate. The successful delivery records its verified ready report and fulfills a draft endpoint. Use the same bound candidate when retrying an uncertain result.',
      description: 'Finish this delegated ticket when its requested endpoint is a draft PR. Supply the authorized repository, source and target branch names, and the full commit IDs of this ticket’s candidate and target baseline. The owner verifies the remote PR, and the tool reports its receipt on this assignment. A draft endpoint requires no merge or further PR report.',
      schema: InputSchema,
      execute: async (input, signal) => {
        const candidate = GithubDraftCandidateSchema.parse({ repository: input.repository, head: input.head, base: input.base,
          candidateSha: input.candidate_sha, baseSha: input.base_sha })
        signal.throwIfAborted()
        const operation = key(ticket.id, assignment.id, candidate.repository.toLowerCase(), candidate.head, candidate.base, candidate.candidateSha, candidate.baseSha)
        const active = this.pending.get(operation)
        if (active) return active
        const pending = this.deliverBound({ ...candidate, ...binding }).finally(() => this.pending.delete(operation))
        this.pending.set(operation, pending)
        return pending
      },
    }))
    return tools
  }
}
