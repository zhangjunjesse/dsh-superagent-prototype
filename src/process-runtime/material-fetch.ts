/** Worker-initiated reads of registered, ordinary deliverables. Source files remain owned by the producer. */
import { roleGuidance } from './role-guidance.ts'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { tool, type Tool } from '../app/tools/tool.ts'
import { liveTicket, runningAssignment, type Assignment, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { artifactIdentity, ArtifactReferenceSchema, PullGrantEnvelopeSchema, type ArtifactDeadline, type ArtifactReference, type ArtifactTransfer,
  type HandoffFile, type PullGrantRequest, type PullStamp } from './artifact-contract.ts'
import { manifestDigest, receiveHandoff } from './handoff.ts'
import type { ProcessHost } from './runtime.ts'
import type { PullStorage, TaskFiles } from './task-files.ts'

interface Owner {
  receiver: string
  store(): Store
  files(): TaskFiles
  host: ProcessHost
  permits(ticket: Ticket, assignment: Assignment): boolean
  authorized(ticket: Ticket, assignment: Assignment): readonly ArtifactReference[]
  isPull(ticket: Ticket): boolean
  pullParent(ticket: Ticket): PullGrantRequest['parent'] | undefined
  requiresParent?(ticket: Ticket, artifact: ArtifactReference): boolean
  upstreamPull?(receiver: string, delegationId: string, artifact: ArtifactReference):
    { ticketId: string; assignmentId: string } | undefined
  parentAllowsPull(receiver: string, delegationId: string, artifact: ArtifactReference, receivingTicketId: string, receivingAssignmentId: string): boolean
}
interface Request extends PullStorage {
  ticketId: string
  assignmentId: string
  parent?: PullGrantRequest['parent']
  manifest: string
  purpose: string
  artifacts: ArtifactReference[]
  status: 'activating' | 'active' | 'interrupted' | 'ready' | 'invalid'
  files?: HandoffFile[]
  started: number
  attempts: number
  transferred: number
  verified?: number
}
const pulls = family<Request>('process-runtime:material-pull:')
const materialPaths = family<{ id: string; revision: string }>('process-runtime:material-path:')
const activations = family<PullGrantRequest>('process-runtime:material-activation:')
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const schema = z.object({ refs: z.array(digest).min(1), purpose: z.string().trim().min(1).max(2000) }).strict()
const publicId = (receiver: string, ticketId: string, manifest: string) => hash([receiver, ticketId, manifest])
const obsolete = () => new Error('This material permission is no longer valid for the current Worker')
const unavailable = () => new Error('Material not found or not authorized for this Worker')
const reference = (item: ArtifactReference) => ArtifactReferenceSchema.parse({
  instanceId: item.instanceId, ticketId: item.ticketId, assignmentId: item.assignmentId, version: item.version,
})

/** The receiver owns request state. The direct parent independently activates and revalidates the fixed grant. */
export class MaterialFetch {
  private readonly inflight = new Map<string, { revision: string; signal: AbortSignal }>()
  private readonly proofs = new Map<string, Set<AbortSignal>>()
  private readonly generation = randomUUID()
  constructor(private readonly owner: Owner) {}
  isPull(ticket: Ticket) { return this.owner.isPull(ticket) }

  /** Runs exclusively in the authenticated parent. A catalog lookup never creates a permission. */
  async authorizePull(raw: unknown): Promise<{ authorized: true }> {
    const { receiver, request } = PullGrantEnvelopeSchema.parse(raw)
    const { parent, pull, operation, artifacts } = request
    if (parent.instanceId !== this.owner.receiver || receiver === parent.instanceId || (operation === 'catalog') !== !pull)
      throw obsolete()
    const store = this.owner.store()
    const key = pull && activations(hash([receiver, pull.id]))
    const verify = () => {
      const prior = key && store.get(key)
      if (prior && (prior.ticketId !== request.ticketId || prior.parent.delegationId !== parent.delegationId
        || (operation !== 'confirm' && manifestDigest(prior.artifacts) !== manifestDigest(artifacts)))) throw obsolete()
      if (operation === 'confirm') {
        // Resolve from the parent's durable activation. A confirmation cannot replace the authorized manifest.
        if (artifacts.length || !pull || prior?.pull?.revision !== pull.revision || prior.pull.scope !== pull.scope
          || prior.assignmentId !== request.assignmentId) throw obsolete()
      } else if (pull && prior?.pull?.revision === pull.revision && prior.assignmentId !== request.assignmentId) throw obsolete()
      const selected = operation === 'confirm' ? prior!.artifacts : artifacts
      if (!selected.length) throw obsolete()
      const upstream: ArtifactReference[] = []
      let ancestor: { ticketId: string; assignmentId: string; parent: PullGrantRequest['parent'] } | undefined
      for (const item of selected) {
        if (!this.owner.parentAllowsPull(receiver, parent.delegationId, item, request.ticketId, request.assignmentId)) throw obsolete()
        const inherited = this.owner.upstreamPull?.(receiver, parent.delegationId, item)
        if (!inherited) continue
        const ticket = store.tickets.get(inherited.ticketId)
        const edge = ticket && this.owner.pullParent(ticket), basis = ticket?.mandate.basis
        if (!ticket || !liveTicket(ticket) || basis?.via !== 'delegation' || !basis.delegation.tools.includes('read')
          || !edge || edge.delegationId !== basis.delegation.delegationId || edge.instanceId !== basis.delegation.parentInstanceId
          || edge.instanceId === receiver || edge.instanceId === this.owner.receiver
          || !ticket.assignments.some(a => a.id === inherited.assignmentId && a.state !== 'ended')) throw obsolete()
        const source = { ticketId: ticket.id, assignmentId: inherited.assignmentId, parent: edge }
        if (ancestor && hash(source) !== hash(ancestor)) throw obsolete()
        ancestor = source
        upstream.push(item)
      }
      return ancestor && { ...ancestor, artifacts: upstream }
    }
    // Never keep a transaction open while awaiting a different owner. Re-read the same edge on return.
    const ancestor = verify()
    if (ancestor) await this.parentPermission('catalog', ancestor)
    else if (operation !== 'activate') return { authorized: true }
    return store.atomic(() => {
      if (hash(verify() ?? null) !== hash(ancestor ?? null)) throw obsolete()
      if (operation === 'activate' && key) store.set(key, request)
      return { authorized: true as const }
    })
  }
  private current(ticketId: string, assignmentId: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const ticket = this.owner.store().tickets.get(ticketId)
    const assignment = ticket && runningAssignment(ticket)
    if (!ticket || !assignment || assignment.id !== assignmentId || !liveTicket(ticket)
      || !this.isPull(ticket) || !this.owner.permits(ticket, assignment)) throw obsolete()
    const parent = this.owner.pullParent(ticket)
    const basis = ticket.mandate.basis
    if (basis.via === 'delegation' && (!parent || !basis.delegation.tools.includes('read')
      || parent.instanceId !== basis.delegation.parentInstanceId || parent.delegationId !== basis.delegation.delegationId)) throw obsolete()
    return { ticket, assignment, parent }
  }
  /** Separate receiver grants may reuse a registered snapshot only within the same inherited parent mandate. */
  private scope(ticket: Ticket) {
    const basis = ticket.mandate.basis
    if (basis.via !== 'delegation') return hash([this.owner.receiver, ticket.id])
    const grant = basis.delegation
    return hash([grant.parentInstanceId, grant.parentTicketId, grant.parentAssignmentId, grant.parentDecisionId, [...grant.tools].sort()])
  }
  private catalog(ticketId: string, assignmentId: string, signal?: AbortSignal) {
    const { ticket, assignment, parent } = this.current(ticketId, assignmentId, signal)
    const refs = new Map<string, ArtifactReference>()
    for (const raw of this.owner.authorized(ticket, assignment)) {
      const artifact = reference(raw)
      refs.set(hash([this.owner.receiver, ticketId, assignmentId, artifactIdentity(artifact)]), artifact)
    }
    return { refs, parent, scope: this.scope(ticket) }
  }
  private verify(request: Request, signal?: AbortSignal) {
    const { ticketId, assignmentId, stamp, manifest, artifacts } = request
    const { refs, parent, scope } = this.catalog(ticketId, assignmentId, signal)
    const allowed = new Set([...refs.values()].map(artifactIdentity))
    const latest = this.owner.store().get(pulls(stamp.id))
    if (stamp.scope !== scope || hash(parent ?? null) !== hash(request.parent ?? null) || !artifacts.every(item => allowed.has(artifactIdentity(item)))
      || manifestDigest(artifacts) !== manifest || stamp.id !== publicId(this.owner.receiver, ticketId, manifest)
      || latest?.stamp.revision !== stamp.revision || latest.storage !== request.storage || latest.manifest !== manifest
      || (request.status === 'ready' && latest.status !== 'ready')) throw obsolete()
    return refs
  }
  /** Source grants are live only during this receiver invocation. Persisted interrupted rows grant no access. */
  grants(input: ArtifactTransfer) {
    const stamp = input.pull
    if (!stamp) throw obsolete()
    const active = this.inflight.get(stamp.id), request = this.owner.store().get(pulls(stamp.id))
    const transfer = request?.status === 'active' && active?.revision === stamp.revision && !active.signal.aborted
    const proof = request?.files && (request.status === 'ready' || request.status === 'activating')
      && input.offset === input.artifact.version.size && input.limit === 1
      && [...this.proofs.get(stamp.revision) ?? []].some(signal => !signal.aborted)
    if (!request || (!transfer && !proof) || request.stamp.scope !== stamp.scope || request.stamp.revision !== stamp.revision
      || request.assignmentId !== input.assignmentId || request.ticketId !== input.ticketId
      || !request.artifacts.some(item => artifactIdentity(item) === artifactIdentity(input.artifact))) throw obsolete()
    this.verify(request)
    return request.artifacts
  }
  private async parentPermission(operation: PullGrantRequest['operation'], request: Pick<Request, 'ticketId' | 'assignmentId' | 'artifacts' | 'parent'>, pull?: PullStamp) {
    const { ticketId, assignmentId, parent } = request
    if (!parent) return
    // A result registered by this department or one of its own authorized suppliers did not come from its parent.
    const ticket = this.owner.store().tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) throw obsolete()
    const artifacts = request.artifacts.filter(item => this.owner.requiresParent?.(ticket, item)
      ?? !(item.instanceId === this.owner.receiver && item.ticketId === ticketId))
    if (!artifacts.length) return
    const result = await this.owner.host.authorizePull?.({ operation, parent, ticketId, assignmentId, artifacts: operation === 'confirm' ? [] : artifacts, ...(pull && { pull }) })
    if (result?.authorized !== true) throw obsolete()
  }
  private async check(request: Request, operation: 'activate' | 'confirm', signal?: AbortSignal) {
    this.verify(request, signal)
    await this.parentPermission(operation, request, request.stamp)
    this.verify(request, signal)
  }
  /** A ready handle needs this generation, the original assignment and the exact active permission. */
  private revision(ticketId: string, assignmentId: string, id: string) {
    return hash([this.generation, ticketId, assignmentId, id])
  }
  private receipt(request: Request, refs: Map<string, ArtifactReference>) {
    const { ticketId, stamp } = request
    const status = request.status === 'active' || request.status === 'activating'
      ? this.inflight.get(stamp.id)?.revision === stamp.revision ? 'active' : 'interrupted' : request.status
    const result = { request_id: stamp.id, status, read: 'ticket/' + ticketId + '/fetch/' + stamp.id }
    if (status !== 'ready') return result
    const names = new Map([...refs.entries()].map(([name, artifact]) => [artifactIdentity(artifact), name]))
    return { ...result, verified: true, files: request.files!.map(item => {
      const ref = names.get(artifactIdentity(item))!
      return { ref, version: item.version, path: this.owner.files().pullPath(ticketId, request, item),
        read: 'ticket/' + ticketId + '/material/' + stamp.revision + '.' + stamp.id + '.' + ref }
    }) }
  }
  /**
   * Check a previously delivered copy against its original producer. This route permits EOF proofs only.
   * It cannot fetch bytes, create a second handoff window, or authorize another manifest.
   */
  private async verifySource(request: Request, signal?: AbortSignal) {
    const { ticketId, assignmentId, stamp } = request
    const end = performance.now() + 590000, deadline = AbortSignal.timeout(590000)
    const token = signal ? AbortSignal.any([signal, deadline]) : deadline
    const budget: ArtifactDeadline = {
      signal: token,
      remaining: cleanup => {
        if (!cleanup) { token.throwIfAborted(); this.verify(request, signal) }
        const ms = Math.floor(end - performance.now()) + (cleanup ? 10000 : 0)
        if (ms < 1) throw obsolete()
        return ms
      },
    }
    const pending = this.proofs.get(stamp.revision) ?? new Set<AbortSignal>()
    this.proofs.set(stamp.revision, pending)
    pending.add(token)
    try {
      const host = this.owner.host
      const proof = (artifact: ArtifactReference) => ({ ticketId, assignmentId, artifact, pull: stamp,
        offset: artifact.version.size, limit: 1 })
      for (const group of Object.values(Object.groupBy(request.artifacts, item => item.instanceId))) {
        if (!group?.length) continue
        const local = group.every(item => item.instanceId === this.owner.receiver && item.ticketId === ticketId)
        const lease = local ? undefined : await host.beginArtifactBatch?.({ first: proof(group[0]!), manifest: manifestDigest(group) }, budget)
        let success = false
        try {
          for (const item of group) {
            await this.check(request, 'confirm', token)
            const input = proof(item)
            const result = local ? this.owner.files().read(input) : await (lease ? lease.read(input) : host.readArtifact?.(input))
            if (result?.data !== '' || result.nextOffset !== null) throw new Error('Producer did not verify the original material version')
            await this.check(request, 'confirm', token)
          }
          success = true
        } finally { await lease?.close(success) }
      }
      await this.check(request, 'confirm', token)
    } finally {
      pending.delete(token)
      if (!pending.size) this.proofs.delete(stamp.revision)
    }
  }
  private ensureFiles(request: Request, signal?: AbortSignal) {
    const { files, ticketId } = request
    const check = () => { this.current(ticketId, request.assignmentId, signal) }
    if (!files || manifestDigest(files) !== request.manifest) throw unavailable()
    try {
      for (const file of files) this.owner.files().pullPath(ticketId, request, file)
      this.owner.files().assertMaterialized(ticketId, files, check, request)
    } catch (error) {
      check()
      const store = this.owner.store()
      if (store.get(pulls(request.stamp.id))?.stamp.revision === request.stamp.revision)
        store.set(pulls(request.stamp.id), { ...request, status: 'invalid' })
      throw new Error('An existing material file is missing, replaced or corrupted', { cause: error })
    }
  }
  async read(ticket: Ticket, assignmentId: string, section: 'materials' | 'fetch' | 'material', part: string | undefined,
    offset: number, limit?: number, signal?: AbortSignal) {
    const ticketId = ticket.id
    const { refs, parent } = this.catalog(ticketId, assignmentId, signal)
    if (section === 'materials') {
      const size = Math.min(limit ?? 20, 50)
      const page = [...refs].slice(offset, offset + size)
      await this.parentPermission('catalog', { ticketId, assignmentId, parent, artifacts: page.map(([, item]) => item) })
      const current = this.catalog(ticketId, assignmentId, signal)
      if (hash(current.parent ?? null) !== hash(parent ?? null) || page.some(([ref]) => !current.refs.has(ref))) throw obsolete()
      return { items: page.map(([ref, item]) => ({ ref, producer: item.instanceId, version: item.version })),
        next_offset: offset + size < refs.size ? offset + size : null }
    }
    const key = section === 'material' ? part?.split('.') : [undefined, part]
    const id = digest.parse(key?.[1])
    const request = this.owner.store().get(pulls(id))
    if (!request || request.ticketId !== ticketId || request.assignmentId !== assignmentId
      || request.stamp.revision !== this.revision(ticketId, assignmentId, id)) throw unavailable()
    if (request.status !== 'ready') {
      if (section === 'material') throw unavailable()
      this.verify(request, signal)
      await this.parentPermission('catalog', request)
      return this.receipt(request, this.verify(request, signal))
    }
    await this.check(request, 'confirm', signal)
    await this.verifySource(request, signal)
    this.ensureFiles(request, signal)
    if (section === 'fetch') return this.receipt(request, this.verify(request, signal))
    if (key?.length !== 3 || key[0] !== request.stamp.revision) throw unavailable()
    const item = refs.get(key[2]!)
    const file = item && request.files!.find(entry => artifactIdentity(entry) === artifactIdentity(item))
    if (!file) throw unavailable()
    const page = this.owner.files().pullText(ticketId, request, file, offset, limit ?? 4000, () => this.current(ticketId, assignmentId, signal))
    await this.check(request, 'confirm', signal)
    return { resource: 'ticket/' + ticketId + '/material/' + part, ...page }
  }
  /** The host supplies a canonical exact path, never a directory grant. The native reader checks before and after use. */
  async authorizePath(ticket: Ticket, assignmentId: string, path: string) {
    this.current(ticket.id, assignmentId)
    const entry = this.owner.store().get(materialPaths(hash([ticket.id, assignmentId, path])))
    if (!entry || entry.revision !== this.revision(ticket.id, assignmentId, entry.id)) throw unavailable()
    const receipt = await this.read(ticket, assignmentId, 'fetch', entry.id, 0)
    if (!('files' in receipt) || !Array.isArray(receipt.files) || !receipt.files.some(file => file.path === path)) throw unavailable()
    return { materialRead: true as const }
  }
  private async fetch(ticketId: string, assignmentId: string, input: z.infer<typeof schema>, signal: AbortSignal) {
    const { refs, parent, scope } = this.catalog(ticketId, assignmentId, signal)
    const artifacts = [...new Set(input.refs)].map(ref => {
      const artifact = refs.get(ref)
      if (!artifact) throw unavailable()
      return artifact
    }).sort((a, b) => artifactIdentity(a) < artifactIdentity(b) ? -1 : 1)
    const manifest = manifestDigest(artifacts), store = this.owner.store()
    const id = publicId(this.owner.receiver, ticketId, manifest), key = pulls(id)
    const stamp = { id, scope, revision: this.revision(ticketId, assignmentId, id) }
    const old = store.get(key)
    if (old && (old.ticketId !== ticketId || old.manifest !== manifest || manifestDigest(old.artifacts) !== manifest
      || old.stamp.id !== id || old.status === 'invalid' || hash(parent ?? null) !== hash(old.parent ?? null))) throw unavailable()
    if (old && this.inflight.has(id)) {
      if (old.stamp.revision !== stamp.revision) throw obsolete()
      await this.parentPermission('catalog', old)
      return this.receipt(old, this.verify(old, signal))
    }
    const request: Request = { ticketId, assignmentId, stamp, parent, manifest, artifacts, purpose: old?.purpose ?? input.purpose,
      started: old?.started ?? Date.now(), attempts: (old?.attempts ?? 0) + 1, transferred: old?.transferred ?? 0,
      storage: old?.storage ?? randomUUID(), status: 'activating', files: old?.files }
    store.set(key, request)
    this.inflight.set(id, { revision: stamp.revision, signal })
    try {
      if (request.files) {
        await this.check(request, old?.stamp.revision === stamp.revision ? 'confirm' : 'activate', signal)
        await this.verifySource(request, signal)
        this.ensureFiles(request, signal)
      } else {
        let complete: (() => void) | undefined
        const check = () => { this.current(ticketId, assignmentId, signal) }
        request.files = await receiveHandoff(store, this.owner.files(), this.owner.host, this.owner.receiver,
          ticketId, assignmentId, artifacts, check, () => { this.verify(request, signal); return artifacts }, verify => { complete = verify },
          { ...request, activate: async () => {
            await this.check(request, 'activate', signal)
            request.status = 'active'
            store.set(key, request)
          }, confirm: () => this.check(request, 'confirm', signal), transferred: bytes => {
            request.transferred += bytes
            store.set(key, request)
          } })
        complete!()
      }
      // No model, download, historical link or native file tool sees a partial manifest. One durable index publishes all names.
      return store.atomic(() => {
        const current = this.verify(request, signal)
        request.status = 'ready'
        request.verified = Date.now()
        const result = this.receipt(request, current)
        if (!('files' in result)) throw obsolete()
        for (const { path } of result.files)
          store.set(materialPaths(hash([ticketId, assignmentId, path])), { id, revision: stamp.revision })
        store.set(key, request)
        return result
      })
    } catch (error) {
      const saved = store.get(key)
      if (saved?.stamp.revision === stamp.revision && saved.status !== 'invalid')
        store.set(key, { ...saved, status: 'interrupted' })
      throw error
    } finally { this.inflight.delete(id) }
  }
  /** A supplied bundle offers choices. Require a verified receipt for the version actually selected for each gap. */
  async confirmReply(ticket: Ticket, assignmentId: string, offered: ArtifactReference[], signal: AbortSignal) {
    const candidates = new Set(offered.map(artifactIdentity))
    const store = this.owner.store()
    for (const key of store.keys(pulls)) {
      const request = store.get(key)
      if (!request || request.status !== 'ready' || request.ticketId !== ticket.id || request.assignmentId !== assignmentId
        || request.stamp.revision !== this.revision(ticket.id, assignmentId, request.stamp.id)
        || !request.artifacts.some(item => candidates.has(artifactIdentity(item)))) continue
      await this.check(request, 'confirm', signal)
      await this.verifySource(request, signal)
      this.ensureFiles(request, signal)
      return () => {
        const saved = store.get(key)
        if (saved?.status !== 'ready' || saved.verified !== request.verified || saved.manifest !== request.manifest
            || saved.storage !== request.storage) throw obsolete()
        this.verify(request, signal)
      }
    }
    throw new Error('请先领取并核实本次答复登记的补件，再确认缺口已解决。')
  }
  tools(ticket: Ticket): Tool[] {
    if (!this.isPull(ticket)) return []
    return [tool({
      name: 'orchestrator_fetch', requiresAssignment: true, schema,
      description: '领取本单已授权的同版资料。refs 只能来自本单材料目录，purpose 说明要做哪项工作。返回独立只读位置与核验结果。',
      workerInstructions: roleGuidance.materials + ticket.id
        + roleGuidance.catalog,
      execute: async (args, signal, _native, assignmentId) => {
        if (!assignmentId) throw obsolete()
        return this.fetch(ticket.id, assignmentId, args, signal)
      },
    })]
  }
}
