/** Worker-initiated reads of registered, ordinary deliverables. Source files remain owned by the producer. */
import { roleGuidance } from './role-guidance.ts'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { tool, type Tool } from '../app/tools/tool.ts'
import { liveTicket, runningAssignment, type Assignment, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { artifactIdentity, ArtifactReferenceSchema, PullGrantEnvelopeSchema, type ArtifactDeadline, type ArtifactReference, type ArtifactTransfer,
  type HandoffFile, type PullGrantRequest, type PullStamp } from './artifact-contract.ts'
import { manifestDigest, receiveHandoff, resolveDirectMaterial, type MaterialGrantAccess, type MaterialHost } from './handoff.ts'
import type { PullStorage, TaskFiles } from './task-files.ts'
export type { MaterialGrantAccess } from './handoff.ts'

interface Owner {
  receiver: string
  store(): Store
  files(): TaskFiles
  host: MaterialHost
  permits(ticket: Ticket, assignment: Assignment): boolean
  authorized(ticket: Ticket, assignment: Assignment): readonly ArtifactReference[]
  isPull(ticket: Ticket): boolean
  pullParent(ticket: Ticket): PullGrantRequest['parent'] | undefined
  requiresParent?(ticket: Ticket, artifact: ArtifactReference): boolean
  upstreamPull?(receiver: string, delegationId: string, artifact: ArtifactReference):
    { ticketId: string; assignmentId: string } | undefined
  parentAllowsPull(receiver: string, delegationId: string, artifacts: readonly ArtifactReference[], receivingTicketId: string, receivingAssignmentId: string): boolean
}
interface Request extends PullStorage {
  ticketId: string
  assignmentId: string
  parent?: PullGrantRequest['parent']
  manifest: string
  purpose: string
  artifacts: ArtifactReference[]
  direct?: { grantId: string; inherited: boolean }[]
  status: 'activating' | 'active' | 'interrupted' | 'ready' | 'invalid'
  files?: HandoffFile[]
  pathsByRef?: Record<string, string>
  started: number
  attempts: number
  transferred: number
  verified?: number
}
const pulls = family<Request>('process-runtime:material-pull:')
interface MaterialPath {
  id: string; revision: string; index: number; path: string; grantKey: string
  snapshot: ReturnType<typeof snapshot>
}
function snapshot(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) throw unavailable()
  return { physicalPath: realpathSync.native(path), dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size),
    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) }
}
const materialPaths = family<MaterialPath>('process-runtime:material-path:')
const activations = family<PullGrantRequest & { positions?: Record<string, number> }>('process-runtime:material-activation:')
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// A shared snapshot can appear in several overlapping requests. Keep each receipt independently readable.
const pathKey = (ticket: string, assignment: string, path: string, receipt?: string) =>
  materialPaths(hash(receipt ? [ticket, assignment, path, receipt] : [ticket, assignment, path]))
const directKey = (request: Request, ref: string) => request.direct && request.stamp.id + '.' + ref
function fileGrant(request: Request, file: HandoffFile, path: string, state: MaterialPath['snapshot']) {
  return hash([request.ticketId, request.assignmentId, request.stamp, request.storage, request.manifest,
    request.parent, artifactIdentity(file), file.path, path, state])
}
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const schema = z.object({ refs: z.array(digest).min(1), purpose: z.string().trim().min(1).max(2000) }).strict()
const publicId = (receiver: string, ticketId: string, manifest: string, direct?: Request['direct']) =>
  hash(direct ? [receiver, ticketId, manifest, direct.map(row => [row.grantId, row.inherited])] : [receiver, ticketId, manifest])
const obsolete = () => new Error('This material permission is no longer valid for the current Worker')
const unavailable = () => new Error('Material not found or not authorized for this Worker')
const reference = (item: ArtifactReference) => ArtifactReferenceSchema.parse({
  instanceId: item.instanceId, ticketId: item.ticketId, assignmentId: item.assignmentId, version: item.version,
})

/** A text resource reads directly from the verified snapshot. Never buffer a whole large file for a single page. */
function directText(file: HandoffFile, entry: MaterialPath, offset: number, limit: number, check: () => void) {
  check()
  const fd = openSync(entry.path, 'r')
  try {
    const sameFile = () => {
      const stat = fstatSync(fd, { bigint: true })
      return stat.isFile() && stat.nlink === 1n && String(stat.dev) === entry.snapshot.dev && String(stat.ino) === entry.snapshot.ino
        && hash(snapshot(entry.path)) === hash(entry.snapshot)
    }
    if (!sameFile()) throw unavailable()
    const sha = createHash('sha256'), buffer = Buffer.allocUnsafe(262144)
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let position = 0, count = 0, text = ''
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, position)
      position += size
      if (position > file.version.size) throw unavailable()
      const bytes = buffer.subarray(0, size)
      sha.update(bytes)
      const block = decoder.decode(bytes, { stream: size !== 0 })
      if (count + block.length > offset && text.length < limit)
        text += block.slice(Math.max(0, offset - count), offset + limit - count)
      count += block.length
      if (!size) break
    }
    if (position !== file.version.size || sha.digest('hex') !== file.version.sha256 || !sameFile()) throw unavailable()
    check()
    return { offset, total_chars: count, next_offset: offset + limit < count ? offset + limit : null, text }
  } finally { closeSync(fd) }
}

/** The receiver owns request state. The direct parent independently activates and revalidates the fixed grant. */
export class MaterialFetch {
  private readonly inflight = new Map<string, { revision: string; signal: AbortSignal }>()
  private readonly proofs = new Map<string, Set<AbortSignal>>()
  private readonly fileProofs = new Map<string, { signals: Set<AbortSignal>; check(input: ArtifactTransfer): ArtifactReference }>()
  private readonly generation = randomUUID()
  private readonly access?: MaterialGrantAccess
  constructor(private readonly owner: Owner) {
    this.access = owner.host.materialGrants
    if (this.access !== undefined && (typeof this.access?.authorizeMaterialGrant !== 'function'
      || typeof this.access?.listFinalizedArtifacts !== 'function')) throw obsolete()
  }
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
      let selected = artifacts
      if (operation === 'confirm') {
        // Resolve from the parent's durable activation. A confirmation cannot replace the authorized manifest.
        if (artifacts.length > 1 || !pull || prior?.pull?.revision !== pull.revision || prior.pull.scope !== pull.scope
          || prior.assignmentId !== request.assignmentId) throw obsolete()
        selected = prior.artifacts
        if (artifacts.length) {
          // A single-file confirmation can only narrow this exact active batch.
          const identity = artifactIdentity(artifacts[0]!), index = prior.positions?.[hash(identity)]
          const item = index === undefined ? undefined : prior.artifacts[index]
          if (!item || artifactIdentity(item) !== identity) throw obsolete()
          selected = [item]
        }
      } else if (pull && prior?.pull?.revision === pull.revision && prior.assignmentId !== request.assignmentId) throw obsolete()
      if (!selected.length || !this.owner.parentAllowsPull(receiver, parent.delegationId, selected,
        request.ticketId, request.assignmentId)) throw obsolete()
      const upstream: ArtifactReference[] = []
      let ancestor: { ticketId: string; assignmentId: string; parent: PullGrantRequest['parent'] } | undefined
      for (const item of selected) {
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
    const activate = () => {
      if (operation === 'activate' && key) store.set(key, { ...request,
        positions: Object.fromEntries(artifacts.map((item, index) => [hash(artifactIdentity(item)), index])) })
    }
    // A direct activation can verify and commit together. Never hold a transaction across an upstream call.
    const ancestor = operation === 'activate' ? store.atomic(() => {
      const upstream = verify()
      if (!upstream) activate()
      return upstream
    }) : verify()
    if (ancestor) {
      await this.parentPermission('catalog', ancestor)
      store.atomic(() => {
        if (hash(verify() ?? null) !== hash(ancestor)) throw obsolete()
        activate()
      })
    }
    return { authorized: true }
  }
  private current(ticketId: string, assignmentId: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.access !== this.owner.host.materialGrants) throw obsolete()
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
    const offered = this.access
      ? this.access.listFinalizedArtifacts({ receiver: this.owner.receiver, ticketId, assignmentId })
      : this.owner.authorized(ticket, assignment)
    for (const raw of offered) {
      const artifact = reference(raw)
      refs.set(hash([this.owner.receiver, ticketId, assignmentId, artifactIdentity(artifact)]), artifact)
    }
    return { refs, parent, scope: this.scope(ticket) }
  }
  private authorizeMaterialGrant(ticketId: string, assignmentId: string, artifact: ArtifactReference, grantId?: string) {
    if (!this.access) throw obsolete()
    return resolveDirectMaterial(this.access, { receiver: this.owner.receiver, ticketId, assignmentId }, artifact, { grantId })
  }
  private inheritance(ticket: Ticket, assignment: Assignment) {
    if (!this.owner.pullParent(ticket)) return () => false
    let authorized: Set<string> | undefined
    return (item: ArtifactReference) => {
      if (this.owner.requiresParent) return this.owner.requiresParent(ticket, item)
      if (item.instanceId === this.owner.receiver && item.ticketId === ticket.id) return false
      authorized ??= new Set(this.owner.authorized(ticket, assignment).map(artifactIdentity))
      return authorized.has(artifactIdentity(item))
    }
  }
  private resolveGrants(ticketId: string, assignmentId: string, artifacts: ArtifactReference[], signal?: AbortSignal) {
    if (!this.access) return
    const { ticket, assignment } = this.current(ticketId, assignmentId, signal)
    const inherited = this.inheritance(ticket, assignment)
    return artifacts.map(artifact => {
      const { grantId, readOnlyPath } = this.authorizeMaterialGrant(ticketId, assignmentId, artifact)
      return { binding: { grantId, inherited: inherited(artifact) }, file: { ...artifact, path: readOnlyPath } }
    })
  }
  private resolvePath(request: Request, file: HandoffFile, index: number, inherited: (item: ArtifactReference) => boolean) {
    const { ticketId, assignmentId, direct } = request
    if (!direct && !this.access) return this.owner.files().pullPath(ticketId, request, file)
    const binding = direct?.[index]
    if (!binding) throw obsolete()
    const grant = this.authorizeMaterialGrant(ticketId, assignmentId, file, binding.grantId)
    if (binding.inherited !== inherited(file) || file.path !== grant.readOnlyPath) throw obsolete()
    return grant.readOnlyPath
  }
  private verify(request: Request, signal?: AbortSignal) {
    const { ticketId, assignmentId, stamp, manifest, artifacts } = request
    const { refs, parent, scope } = this.catalog(ticketId, assignmentId, signal)
    const allowed = new Set([...refs.values()].map(artifactIdentity))
    const latest = this.owner.store().get(pulls(stamp.id))
    if (stamp.scope !== scope || hash(parent ?? null) !== hash(request.parent ?? null) || !artifacts.every(item => allowed.has(artifactIdentity(item)))
      || !!this.access !== !!request.direct || manifestDigest(artifacts) !== manifest
      || stamp.id !== publicId(this.owner.receiver, ticketId, manifest, request.direct)
      || latest?.stamp.revision !== stamp.revision || latest.storage !== request.storage || latest.manifest !== manifest
      || (request.status === 'ready' && latest.status !== 'ready')) throw obsolete()
    return refs
  }
  /** Source grants are live only during this receiver invocation. Persisted interrupted rows grant no access. */
  grants(input: ArtifactTransfer) {
    const stamp = input.pull
    if (!stamp || this.access) throw obsolete()
    const single = this.fileProofs.get(stamp.revision)
    if (single) {
      if (![...single.signals].some(signal => !signal.aborted)) throw obsolete()
      return [single.check(input)]
    }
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
  private async parentPermission(operation: PullGrantRequest['operation'], request: Pick<Request, 'ticketId' | 'assignmentId' | 'artifacts' | 'parent' | 'direct'>,
    pull?: PullStamp, single?: ArtifactReference) {
    const { ticketId, assignmentId, parent } = request
    if (!parent) return
    // A result registered by this department or one of its own authorized suppliers did not come from its parent.
    const ticket = this.owner.store().tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) throw obsolete()
    const artifacts = request.direct
      ? request.artifacts.filter((item, i) => request.direct![i]?.inherited && (!single || artifactIdentity(item) === artifactIdentity(single)))
      : (single ? [single] : request.artifacts).filter(item => this.owner.requiresParent?.(ticket, item)
        ?? !(item.instanceId === this.owner.receiver && item.ticketId === ticketId))
    if (!artifacts.length) return
    const result = await this.owner.host.authorizePull?.({ operation, parent, ticketId, assignmentId, artifacts: operation === 'confirm' && !single ? [] : artifacts, ...(pull && { pull }) })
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
      const location = request.direct ? { path: item.path, readOnlyPath: item.path, copyMs: 0 as const }
        : { path: this.owner.files().pullPath(ticketId, request, item) }
      return { ref, version: item.version, ...location,
        read: 'ticket/' + ticketId + '/material/' + stamp.revision + '.' + stamp.id + '.' + ref }
    }) }
  }
  private proofBudget(check: () => void, signal?: AbortSignal): ArtifactDeadline {
    const end = performance.now() + 590000, deadline = AbortSignal.timeout(590000)
    const token = signal ? AbortSignal.any([signal, deadline]) : deadline
    return {
      signal: token,
      remaining: cleanup => {
        if (!cleanup) { token.throwIfAborted(); check() }
        const ms = Math.floor(end - performance.now()) + (cleanup ? 10000 : 0)
        if (ms < 1) throw obsolete()
        return ms
      },
    }
  }
  /** Only receipt and recovery checks require a proof of the full batch. */
  private async verifySource(request: Request, signal?: AbortSignal) {
    // A finalized version has its own authority. ensureFiles checks that authority even after the producer stops.
    if (this.access !== this.owner.host.materialGrants || !!this.access !== !!request.direct) throw obsolete()
    if (request.direct) return
    const { ticketId, assignmentId, stamp } = request
    const budget = this.proofBudget(() => this.verify(request, signal), signal), token = budget.signal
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
    const { files, ticketId, assignmentId, stamp } = request
    const check = () => { this.current(ticketId, assignmentId, signal) }
    if (!files || manifestDigest(files) !== request.manifest) throw unavailable()
    try {
      const { ticket, assignment } = this.current(ticketId, assignmentId, signal)
      const inherited = this.inheritance(ticket, assignment)
      for (const [index, file] of files.entries()) {
        const path = this.resolvePath(request, file, index, inherited)
        if (request.status !== 'ready') continue
        const ref = hash([this.owner.receiver, ticketId, assignmentId, artifactIdentity(file)])
        const entry = this.owner.store().get(pathKey(ticketId, assignmentId, path, directKey(request, ref)))
        if (!entry || entry.id !== stamp.id || entry.revision !== stamp.revision || entry.index !== index || entry.path !== path
          || entry.grantKey !== fileGrant(request, file, path, entry.snapshot) || hash(snapshot(path)) !== hash(entry.snapshot))
          throw unavailable()
      }
      if (!request.direct) this.owner.files().assertMaterialized(ticketId, files, check, request)
    } catch (error) {
      check()
      const store = this.owner.store()
      if (store.get(pulls(request.stamp.id))?.stamp.revision === request.stamp.revision)
        store.set(pulls(request.stamp.id), { ...request, status: 'invalid' })
      throw new Error('An existing material file is missing, replaced or corrupted', { cause: error })
    }
  }
  /** Each repeat has its own cancellable proof. The published grant stays readable throughout revalidation. */
  private async readyReceipt(request: Request, signal?: AbortSignal) {
    await this.check(request, 'confirm', signal)
    await this.verifySource(request, signal)
    this.ensureFiles(request, signal)
    return this.receipt(request, this.verify(request, signal))
  }
  async read(ticket: Ticket, assignmentId: string, section: 'materials' | 'fetch' | 'material', part: string | undefined,
    offset: number, limit?: number, signal?: AbortSignal) {
    const ticketId = ticket.id
    if (section === 'materials') {
      const { refs, parent } = this.catalog(ticketId, assignmentId, signal)
      const size = Math.min(limit ?? 20, 50)
      const page = [...refs].slice(offset, offset + size)
      const artifacts = page.map(([, item]) => item)
      const direct = this.resolveGrants(ticketId, assignmentId, artifacts, signal)?.map(row => row.binding)
      await this.parentPermission('catalog', { ticketId, assignmentId, parent, artifacts, direct })
      const current = this.catalog(ticketId, assignmentId, signal)
      if (direct && hash(direct) !== hash(this.resolveGrants(ticketId, assignmentId, artifacts, signal)?.map(row => row.binding))) throw obsolete()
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
    if (section === 'fetch') return this.readyReceipt(request, signal)
    if (key?.length !== 3 || key[0] !== request.stamp.revision) throw unavailable()
    const ref = digest.parse(key[2]), path = request.pathsByRef?.[ref]
    if (!path) throw unavailable()
    const { file, entry, validate } = await this.authorizeFile(ticketId, assignmentId, path, signal, directKey(request, ref))
    if (entry.id !== id || hash([this.owner.receiver, ticketId, assignmentId, artifactIdentity(file)]) !== ref) throw unavailable()
    const page = request.direct ? directText(file, entry, offset, limit ?? 4000, validate)
      : this.owner.files().pullText(ticketId, request, file, offset, limit ?? 4000, () => this.current(ticketId, assignmentId, signal))
    return { resource: 'ticket/' + ticketId + '/material/' + part, ...page }
  }
  /** A path grant binds one physical file to one ready, generation-specific pull. */
  private async authorizeFile(ticketId: string, assignmentId: string, path: string, signal?: AbortSignal, receipt?: string) {
    const store = this.owner.store(), key = pathKey(ticketId, assignmentId, path, receipt), entry = store.get(key)
    if (!entry || entry.path !== path || entry.revision !== this.revision(ticketId, assignmentId, entry.id)) throw unavailable()
    const { id, revision, grantKey, index } = entry
    const check = () => {
      const { ticket, assignment, parent } = this.current(ticketId, assignmentId)
      const request = store.get(pulls(id)), file = request?.files?.[index], artifact = request?.artifacts[index]
      if (!request || request.status !== 'ready' || request.ticketId !== ticketId || request.assignmentId !== assignmentId
        || request.stamp.id !== id || request.stamp.revision !== revision || request.stamp.scope !== this.scope(ticket)
        || hash(parent ?? null) !== hash(request.parent ?? null) || id !== publicId(this.owner.receiver, ticketId, request.manifest, request.direct)
        || !file || !artifact || artifactIdentity(file) !== artifactIdentity(artifact)
        || store.get(key)?.grantKey !== grantKey || grantKey !== fileGrant(request, file, path, entry.snapshot)) throw obsolete()
      return { request, file, artifact, ticket, assignment }
    }
    const validate = () => {
      signal?.throwIfAborted()
      const { request, file, artifact, ticket, assignment } = check()
      const identity = artifactIdentity(artifact)
      if (!request.direct && !this.owner.authorized(ticket, assignment).some(item => artifactIdentity(item) === identity)) throw obsolete()
      if (this.resolvePath(request, file, index, this.inheritance(ticket, assignment)) !== path ||
        hash(snapshot(path)) !== hash(entry.snapshot))
        throw new Error('An existing material file is missing, replaced or corrupted')
      return { request, file, artifact }
    }
    const { request, file, artifact } = validate()
    await this.parentPermission('confirm', request, request.stamp, artifact)
    if (!request.direct) await this.proveFile(request, artifact, grantKey, () => check().artifact, signal)
    validate()
    return { file, entry, validate }
  }
  /** A separate revision isolates a one-file EOF lease from concurrent reads and full receipt checks. */
  private async proveFile(request: Request, artifact: ArtifactReference, grantKey: string,
    check: () => ArtifactReference, signal?: AbortSignal) {
    const { ticketId, assignmentId } = request, budget = this.proofBudget(check, signal), host = this.owner.host
    const pull = { ...request.stamp, revision: grantKey }
    const first = { ticketId, assignmentId, pull, artifact, offset: artifact.version.size, limit: 1 }
    const proof = this.fileProofs.get(grantKey) ?? {
      signals: new Set<AbortSignal>(),
      check: (input: ArtifactTransfer) => {
        if (input.ticketId !== ticketId || input.assignmentId !== assignmentId || input.pull?.id !== pull.id
          || input.pull.scope !== pull.scope || input.limit !== 1 || input.offset !== first.offset
          || artifactIdentity(input.artifact) !== artifactIdentity(artifact)) throw obsolete()
        return check()
      },
    }
    this.fileProofs.set(grantKey, proof)
    proof.signals.add(budget.signal)
    try {
      budget.remaining()
      const local = artifact.instanceId === this.owner.receiver && artifact.ticketId === ticketId
      const lease = local ? undefined : await host.beginArtifactBatch?.({ first, manifest: manifestDigest([artifact]) }, budget)
      let success = false
      try {
        const result = local ? this.owner.files().read(first) : await (lease ? lease.read(first) : host.readArtifact?.(first))
        if (result?.data !== '' || result.nextOffset !== null) throw new Error('Producer did not verify the original material version')
        success = true
      } finally { await lease?.close(success) }
      budget.signal.throwIfAborted()
    } finally {
      proof.signals.delete(budget.signal)
      if (!proof.signals.size) this.fileProofs.delete(grantKey)
    }
  }
  /** Only an exact, published path in this owner generation can pass native admission. */
  async authorizePath(ticket: Ticket, assignmentId: string, path: string) {
    await this.authorizeFile(ticket.id, assignmentId, path)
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
    const grants = this.resolveGrants(ticketId, assignmentId, artifacts, signal)
    const direct = grants?.map(row => row.binding)
    const id = publicId(this.owner.receiver, ticketId, manifest, direct), key = pulls(id)
    const stamp = { id, scope, revision: this.revision(ticketId, assignmentId, id) }
    const old = store.get(key)
    if (old && (old.ticketId !== ticketId || old.manifest !== manifest || manifestDigest(old.artifacts) !== manifest
      || old.stamp.id !== id || old.status === 'invalid' || hash(parent ?? null) !== hash(old.parent ?? null))) throw unavailable()
    if (old?.status === 'ready' && old.stamp.revision === stamp.revision) return this.readyReceipt(old, signal)
    if (old && this.inflight.has(id)) {
      if (old.stamp.revision !== stamp.revision) throw obsolete()
      await this.parentPermission('catalog', old)
      return this.receipt(old, this.verify(old, signal))
    }
    const request: Request = { ticketId, assignmentId, stamp, parent, manifest, artifacts, purpose: old?.purpose ?? input.purpose,
      started: old?.started ?? Date.now(), attempts: (old?.attempts ?? 0) + 1, transferred: old?.transferred ?? 0,
      storage: old?.storage ?? randomUUID(), status: 'activating', files: grants?.map(row => row.file) ?? old?.files, direct }
    store.set(key, request)
    this.inflight.set(id, { revision: stamp.revision, signal })
    try {
      let complete: (() => void) | undefined
      if (request.files) {
        // A first activation may have been interrupted before the parent persisted it.
        await this.check(request, !direct && old?.stamp.revision === stamp.revision ? 'confirm' : 'activate', signal)
        if (!direct) await this.verifySource(request, signal)
        complete = () => this.ensureFiles(request, signal)
      } else {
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
      }
      // Bracket the existing full checksum pass so a replacement cannot inherit verified metadata.
      const states = request.files.map(file => snapshot(direct ? file.path : this.owner.files().pullPath(ticketId, request, file)))
      complete!()
      // No model, download, historical link or native file tool sees a partial manifest. One durable index publishes all names.
      return store.atomic(() => {
        const current = this.verify(request, signal)
        request.status = 'ready'
        request.verified = Date.now()
        const result = this.receipt(request, current)
        if (!('files' in result)) throw obsolete()
        request.pathsByRef = {}
        for (const [index, { path, ref }] of result.files.entries()) {
          const state = states[index]!, file = request.files![index]!
          if (state.size !== String(file.version.size) || hash(snapshot(path)) !== hash(state))
            throw new Error('Material changed while publishing the verified files')
          request.pathsByRef[ref] = path
          const entry = { id, revision: stamp.revision, index, path, grantKey: fileGrant(request, file, path, state), snapshot: state }
          store.set(pathKey(ticketId, assignmentId, path), entry)
          if (direct) store.set(pathKey(ticketId, assignmentId, path, directKey(request, ref)), entry)
        }
        store.set(key, request)
        return result
      })
    } catch (error) {
      const saved = store.get(key)
      if (saved?.stamp.revision === stamp.revision && saved.status !== 'invalid' && saved.status !== 'ready')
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
      if (!request.direct) await this.verifySource(request, signal)
      this.ensureFiles(request, signal)
      return () => {
        const saved = store.get(key)
        if (saved?.status !== 'ready' || saved.verified !== request.verified || saved.manifest !== request.manifest
            || saved.storage !== request.storage) throw obsolete()
        this.verify(request, signal)
        if (request.direct) this.ensureFiles(request, signal)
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
