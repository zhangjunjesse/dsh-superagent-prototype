/** The connection owner reads remote state. The group alone links that proof to a successor's actual assignment. */
import { z } from 'zod'
import { latestAssignment, type Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { priorIntentLink } from '../jarvis-gateway/draft-grant.ts'
import type { GatewayService } from '../jarvis-gateway/service.ts'
import { verifiedCurrentLineages, type DelegationSnapshot } from './delegation-contract.ts'
import { GithubDraftHopSchema, GithubDraftLinkSchema, GithubDraftReceiptSchema, type GithubDraftReceipt } from './github-draft-contract.ts'

const id = z.string().min(1).max(200)
export const PriorCheckRequest = z.object({ ticketId: id, assignmentId: id, reviewId: id }).strict()
export type PriorCheck = z.infer<typeof PriorCheckRequest>
const proofSchema = z.object({ hop: GithubDraftHopSchema, receipt: GithubDraftReceiptSchema,
  path: z.array(GithubDraftLinkSchema).min(1).max(60), revision: z.string().regex(/^[0-9a-f]{64}$/) }).strict()
type Link = NonNullable<ReturnType<typeof priorIntentLink>>
type Proof = { schemaVersion: 1; checkedAt: string; link: Link; verification: z.infer<typeof proofSchema> }
const proofs = family<Proof>('process-runtime:github-draft-prior:v1:')
const approvals = family<{ reviewId: string; checkedAt: string; proof: string }>('process-runtime:github-draft-readback:v1:')
const error = () => new Error('前序草稿的原始登记、当前核验委派、授权或本轮远端回执不一致。')

/** Store only read evidence. Neither the new operation history nor the producing Worker receives an issued-write receipt. */
export class PriorDraftChecks {
  constructor(private readonly store: Store, private readonly gateway: GatewayService, private readonly instanceId: string,
    private readonly results: (id: string) => DelegationSnapshot[]) {}
  link(ticket: Ticket) { return priorIntentLink(this.gateway.ledger, this.gateway.backend, this.instanceId, ticket) }
  record(input: unknown, validate: (hop: unknown) => void) {
    const proof = proofSchema.parse(input)
    return this.store.atomic(() => {
      validate(proof.hop)
      const ticket = this.store.tickets.get(proof.hop.ticketId), link = ticket && this.link(ticket)
      const record = link?.registration, r = proof.receipt
      if (!link || !record || link.revision !== proof.revision || r.operationId !== record.operationId ||
          r.repository.toLowerCase() !== record.repository.toLowerCase() || r.head !== record.head || r.base !== record.base ||
          r.baseSha !== record.baseSha || r.observedBaseSha !== record.baseSha || r.candidateSha !== record.candidateSha ||
          record.ownerInstanceId !== proof.path.at(-1)?.parentInstanceId || fingerprint(proof.path[0]) !== fingerprint(proof.hop.child))
        throw error()
      const key = proofs(proof.hop.assignmentId), previous = this.store.get(key)
      if (previous && fingerprint(previous.verification) !== fingerprint(proof)) throw error()
      if (!previous) this.store.set(key, { schemaVersion: 1, link, verification: proof, checkedAt: new Date().toISOString() })
      return { recorded: true, revision: link.revision }
    })
  }
  check(input: PriorCheck) {
    const ticket = this.store.tickets.get(input.ticketId), current = ticket && latestAssignment(ticket)
    if (!ticket || current?.id !== input.assignmentId || current.resultReviews?.at(-1)?.id !== input.reviewId) throw error()
    const link = this.link(ticket)
    if (!link) return
    const proof = this.store.get(proofs(input.assignmentId)), results = this.results(ticket.id)
    if (!proof || fingerprint(proof.link) !== fingerprint(link) || proof.verification.hop.ticketId !== input.ticketId ||
        proof.verification.hop.assignmentId !== input.assignmentId || !results.length || results.some(row => row.status !== 'completed') ||
        !results.some(row => verifiedCurrentLineages(row).some(path => path.length === proof.verification.path.length &&
          path.every((item, i) => item.tools.includes('read') && item.strength === 'explicit' &&
            Object.entries(proof.verification.path[i]!).every(([key, value]) => item[key as keyof typeof item] === value)))))
      throw error()
    return proof
  }
  async refresh(input: PriorCheck, read?: (input: PriorCheck) => Promise<GithubDraftReceipt>) {
    const ticket = this.store.tickets.get(input.ticketId)
    if (!ticket || ticket.mandate.basis.via === 'delegation' || !this.link(ticket)) return
    const proof = this.check(input)
    if (!proof || !read) throw error()
    const receipt = GithubDraftReceiptSchema.parse(await read(input))
    this.store.atomic(() => {
      if (fingerprint(this.check(input) ?? null) !== fingerprint(proof) ||
          fingerprint(receipt) !== fingerprint(proof.verification.receipt)) throw error()
      this.store.set(approvals(input.assignmentId), { reviewId: input.reviewId, checkedAt: new Date().toISOString(), proof: fingerprint(proof) })
    })
  }
  verified(ticket: Ticket, assignmentId: string) {
    if (!this.link(ticket)) return
    const reviewId = latestAssignment(ticket)?.resultReviews?.at(-1)?.id
    if (!reviewId) throw error()
    const proof = this.check({ ticketId: ticket.id, assignmentId, reviewId }), approval = this.store.get(approvals(assignmentId))
    if (!proof || approval?.reviewId !== reviewId || approval.proof !== fingerprint(proof)) throw error()
    return proof
  }
}
