/** A private, reproducible layout for the original assignment encoder. Never part of a delegation request. */
import { createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { family } from '../kv.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { DelegationTaskConstraintSchema, DelegationTaskContextSchema, safeEnd } from '../sources/delegation-context.ts'
import type { Store } from '../app/store.ts'
import type { ResultReview, Ticket } from '../core/index.ts'
import { VerifiedArtifactSchema, type DelegationRequest, type VerifiedArtifact as Artifact } from './delegation-contract.ts'
import { artifactIdentity, type ArtifactReference } from './artifact-contract.ts'

export interface AssignmentHistory {
  remaining_work?: unknown
  previous_results: { summary: string }[]
  previous_executions: { summary?: string }[]
  retry_guidance: string
  inputs: object[]
}
type Field = { path: string; length: number; digest: string; copy?: { item: number; start: number; end: number } }
type Layout = { prefix: number; length: number; digest: string; fields: Field[] }
type CatalogLocator = { field: number; prefix: number; digest: string }
type Entry = { owner: string; layout: Layout; catalogs?: CatalogLocator[] }
export type HistoryIndex = { version: 2; binding: string; entries: (Entry | null)[] }
type Segment = { literal: string; item?: number; delegatedInput?: Record<string, unknown>; projection?: string }
type Catalog = { text: string; digest: string; count: number }
type Decoded = { layout: Layout; segments: Segment[]; values: string[]; catalogs?: Catalog[] }
export const outboundHistory = family<HistoryIndex>('process-delegation:history-out-v2:')
export const inboundHistory = family<HistoryIndex | null>('process-delegation:history-in-v2:')

const id = z.string().min(1).max(200), digest = z.string().regex(/^[a-f0-9]{64}$/)
const chunkSize = 32000
export const HistoryQuerySchema = z.strictObject({ version: z.literal(2), parent: id, delegationId: id, ticketId: id,
  assignmentId: id, binding: digest, offset: z.number().int().safe().nonnegative(), revision: digest.optional() })
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>
export const HistoryPageSchema = z.strictObject({ version: z.literal(2), binding: digest, revision: digest,
  offset: z.number().int().safe().nonnegative(), total: z.number().int().safe().positive(), text: z.string().min(1).max(chunkSize) })
type HistoryPage = z.infer<typeof HistoryPageSchema>
export type HistoryReader = (query: HistoryQuery, remainingMs: number) => Promise<HistoryPage | null>

/** Record boundaries while the typed fields still exist. Never search the serialized text for keys, quotes or URLs. */
export function encodeHistory(prefix: string, history: AssignmentHistory) {
  const assignment = prefix + '\n\n' + JSON.stringify(history)
  // The original schema owns this limit. Oversize submissions follow its existing rejection path without building an index.
  if (assignment.length > 1_000_000) return { assignment }
  const segments: Segment[] = [], fields: Field[] = [], values: string[] = []
  const literal = (text: string) => { segments.push({ literal: text }) }
  const field = (path: string, value: string) => {
    const item = fields.length, digest = fingerprint(value)
    const descriptor: Field = { path, length: value.length, digest }
    if (value.length >= 128 && value.isWellFormed()) {
      for (const [index, prior] of fields.entries()) {
        if (prior.copy || prior.length < value.length || prior.length === value.length && prior.digest !== digest) continue
        const original = values[index]!
        if (!original.isWellFormed()) continue
        const start = original.indexOf(value), end = start + value.length
        if (start < 0 || original.slice(start, end) !== value) continue
        descriptor.copy = { item: index, start, end }
        break
      }
    }
    fields.push(descriptor); values.push(value)
    segments.push({ item, literal: JSON.stringify(value) })
  }
  literal(prefix + '\n\n{')
  let first = true
  for (const [name, value] of Object.entries(history)) {
    if (value === undefined) continue
    literal((first ? '' : ',') + JSON.stringify(name) + ':'); first = false
    if (!['previous_results', 'previous_executions', 'inputs'].includes(name)) { literal(JSON.stringify(value)); continue }
    literal('[')
    for (const [index, record] of (value as object[]).entries()) {
      literal(index ? ',{' : '{')
      let head = true
      for (const [key, content] of Object.entries(record)) {
        if (content === undefined) continue
        literal((head ? '' : ',') + JSON.stringify(key) + ':'); head = false
        if (typeof content === 'string' && (name === 'inputs' ? key === 'text' || key === 'originalMessage' : key === 'summary'))
          field(name + '[' + index + '].' + key, content)
        else if (name === 'inputs' && key === 'source' && content?.source === 'delegation')
          segments.push({ literal: JSON.stringify(content), delegatedInput: content })
        else literal(JSON.stringify(content))
      }
      literal('}')
    }
    literal(']')
  }
  literal('}')
  const layout: Layout = { prefix: prefix.length, length: assignment.length, digest: fingerprint(assignment), fields }
  const decoded = { layout, segments, values }
  return { assignment, decoded: restoreHistory(decoded) === assignment ? decoded : undefined }
}

/** Re-encode from unescaped UTF-16 values, retaining every occurrence's own envelope and decision. */
export function restoreHistory({ layout, segments, values }: Decoded): string {
  return segments.map(({ literal, item }) => {
    const copy = item === undefined ? undefined : layout.fields[item]?.copy
    return copy ? JSON.stringify(values[copy.item]!.slice(copy.start, copy.end)) : literal
  }).join('')
}
const owner = (link: { delegationId: string; parentTicketId: string; parentAssignmentId: string; parentDecisionId: string },
  parent: string, target: string) => fingerprint([parent, link.parentTicketId, link.parentAssignmentId, link.parentDecisionId, target, link.delegationId])

export function buildHistoryIndex(request: DelegationRequest, local?: Decoded, inherited?: HistoryIndex, catalogs?: CatalogLocator[]): HistoryIndex | undefined {
  if (!request.taskContext || request.taskContext.researchSource || request.operation !== 'submit') return
  const entries = (request.lineage ?? []).map((link, index) => {
    const entry = inherited?.entries[index]
    return entry && entry.owner === owner(link, link.parentInstanceId, link.childInstanceId) && entry.layout.digest === fingerprint(link.assignment) ? entry : null
  })
  entries.push(local && (catalogs?.length || local.layout.fields.some(field => field.copy) ||
    entries.length && local.segments.some(segment => segment.delegatedInput))
    ? { owner: owner(request, request.path.at(-1)!, request.targetInstanceId), layout: local.layout,
        ...(catalogs?.length && { catalogs }) } : null)
  if (entries.some(Boolean)) return { version: 2, binding: fingerprint(request), entries }
}

/** Only a parent-attested encoder boundary may be deserialized. An old free-text assignment never enters here. */
export function decodeHistory(request: DelegationRequest, index: HistoryIndex, position: number) {
  if (request.taskContext?.researchSource || index.version !== 2 || index.binding !== fingerprint(request) ||
      index.entries.length !== request.path.length) throw new Error('Delegation history binding mismatch')
  const entry = index.entries[position]
  if (!entry) return
  const link = request.lineage?.[position]
  const original = link?.assignment ?? request.taskContext!.assignment
  if (entry.owner !== owner(link ?? request, request.path[position]!, link?.childInstanceId ?? request.targetInstanceId))
    throw new Error('Delegation history owner mismatch')
  const { prefix, digest, length } = entry.layout
  if (!Number.isSafeInteger(prefix) || prefix < 0 || original.slice(prefix, prefix + 2) !== '\n\n' ||
      length !== original.length || fingerprint(original) !== digest) return
  try {
    const history = JSON.parse(original.slice(prefix + 2))
    if (!Array.isArray(history.previous_results) || !Array.isArray(history.previous_executions) ||
        !Array.isArray(history.inputs) || typeof history.retry_guidance !== 'string') return
    const { assignment, decoded } = encodeHistory(original.slice(0, prefix), history)
    if (!decoded || assignment !== original || fingerprint(decoded.layout) !== fingerprint(entry.layout) ||
        !Buffer.from(JSON.stringify(assignment)).equals(Buffer.from(JSON.stringify(original)))) return
    const restored = structuredClone(request)
    if (link) restored.lineage![position]!.assignment = assignment
    else restored.taskContext!.assignment = assignment
    if (fingerprint(restored) !== index.binding || !Buffer.from(JSON.stringify(restored)).equals(Buffer.from(JSON.stringify(request)))) return
    for (const segment of decoded.segments) {
      if (segment.delegatedInput) segment.projection = inputProjection(segment.delegatedInput, request, position)
    }
    if (entry.catalogs) {
      if (!Array.isArray(entry.catalogs) || entry.catalogs.length > decoded.layout.fields.length) return
      const seen = new Map<string, Catalog>()
      for (const { field, prefix, digest } of entry.catalogs) {
        if (!Number.isSafeInteger(field) || !decoded.layout.fields[field]?.path.startsWith('previous_results[')) return
        const catalog = verifiedCatalog(decoded.values[field]!, prefix)
        if (!catalog || catalog.digest !== digest) return
        seen.set(digest, catalog)
      }
      return { ...decoded, catalogs: [...seen.values()] }
    }
    return decoded
  } catch { return }
}

/** A forwarded append can carry copies of every ancestor assignment. Reference only
 * exact copies already on this card, keeping the actual input, grant and source intact. */
function inputProjection(input: Record<string, unknown>, request: DelegationRequest, position: number) {
  const lineage = request.lineage
  if (!position || !lineage || input.human !== false || !input.meta || typeof input.meta !== 'object') return
  const meta = input.meta as Record<string, unknown>, parent = lineage[position - 1]!
  if (meta.delegationId !== parent.delegationId) return
  const context = DelegationTaskContextSchema.safeParse(meta.taskContext)
  if (!context.success || context.data.assignment !== parent.assignment || context.data.scope !== parent.scope ||
      context.data.strength !== parent.strength) return
  const reference = (ancestor_index: number) => ({ ancestor_index, chars: lineage[ancestor_index]!.assignment.length,
    read: 'ancestor_constraints[ancestor_index].assignment on the current card' })
  const projected = { ...meta, taskContext: { ...meta.taskContext as object, assignment: reference(position - 1) } }
  if (Array.isArray(meta.delegationConstraints)) {
    const constraints = lineage.slice(0, position - 1).map(link => DelegationTaskConstraintSchema.parse(link))
    if (JSON.stringify(constraints) === JSON.stringify(meta.delegationConstraints))
      Object.assign(projected, { delegationConstraints: constraints.map((constraint, index) => ({ ...constraint, assignment: reference(index) })) })
  }
  return JSON.stringify({ ...input, meta: projected })
}

export function historyPage(index: HistoryIndex, query: HistoryQuery): HistoryPage {
  const text = JSON.stringify(index), revision = fingerprint(index)
  if (index.binding !== query.binding || query.offset && !query.revision || query.revision && query.revision !== revision)
    throw new Error('Delegation history binding or revision changed')
  return { version: 2, binding: index.binding, revision, offset: query.offset, total: text.length,
    text: text.slice(query.offset, safeEnd(text, query.offset, chunkSize)) }
}

/** Fetch only locators and digests from the immediate authenticated parent. Never send research snapshot material. */
export async function receiveHistory(request: DelegationRequest, read: HistoryReader, deadline: number, current: () => boolean) {
  if (!request.taskContext || request.taskContext.researchSource || request.operation !== 'submit' ||
      [request.taskContext, ...request.lineage ?? []].every(context => context.assignment.length < 256)) return
  const binding = fingerprint(request), parent = request.path.at(-1)!
  let text = '', revision: string | undefined, total: number | undefined
  do {
    const remaining = deadline - Date.now()
    if (remaining <= 0 || !current()) return
    const page = await read({ version: 2, parent, delegationId: request.delegationId, ticketId: request.parentTicketId,
      assignmentId: request.parentAssignmentId, binding, offset: text.length, ...(revision && { revision }) }, remaining)
    if (!page || !current() || Date.now() >= deadline) return
    const next = HistoryPageSchema.parse(page)
    if (next.offset !== text.length || next.binding !== binding || revision && revision !== next.revision ||
      total && total !== next.total || next.offset + next.text.length > next.total) throw new Error('Delegation history page identity changed')
    text += next.text; revision = next.revision; total = next.total
  } while (text.length < total)
  const index = JSON.parse(text) as HistoryIndex
  if (fingerprint(index) !== revision || index.binding !== binding) throw new Error('Delegation history revision mismatch')
  if (index.version !== 2 || !Array.isArray(index.entries) || index.entries.length !== request.path.length) return
  for (const [position, entry] of index.entries.entries()) {
    if (entry && !decodeHistory(request, index, position)) index.entries[position] = null
  }
  return index.entries.some(Boolean) ? index : undefined
}

const signingKey = randomBytes(32)
type Role = 'preparation' | 'router' | 'worker'
// These ceilings include JSON escaping and the complete tool-result envelope. The native pruner
// cuts Router text at 4096 characters without regard to JSON structure.
export const readBudget = (worker: boolean) => worker ? 8191 : 3900
const budgets = { preparation: 212992, router: readBudget(false) + 1, worker: readBudget(true) + 1 }
type HistoryScope = { role: Role; session: string; authority: string; position: number; original: string }
export type ViewInput = { section: 'view' | 'item'; handle: string; offset: number; limit: number }
const sign = (scope: HistoryScope, value: string) =>
  createHmac('sha256', signingKey).update(JSON.stringify([scope, value])).digest('hex').slice(0, 32)
const escaped = (text: string) => JSON.stringify(text).length - 2

/** Stay below both the role's serialized tool-result ceiling and its raw UTF-16 page limit. */
function fit(text: string, limit: number, budget: number) {
  let right = Math.min(text.length, limit)
  if (escaped(text.slice(0, right)) > budget) {
    let left = 0
    while (right > left) {
      const middle = Math.ceil((right + left) / 2)
      if (escaped(text.slice(0, middle)) <= budget) left = middle
      else right = middle - 1
    }
  }
  if (!right) return 0
  return safeEnd(text, 0, right)
}

/** Exact, lossless dictionary substitution inside typed result fields only. An opaque
 * summary may quote a generated catalog. Only identical bytes can use the same read.
 * Keep delimiters, prose, distinct record identities and original UTF-16 positions. */
function catalogParts(value: string, catalogs: Catalog[], handle: (index: number) => string) {
  const parts: { literal: string; originalLength: number }[] = []
  let start = 0
  while (start < value.length) {
    let found = -1, at = value.length
    for (const [index, catalog] of catalogs.entries()) {
      const offset = value.indexOf(catalog.text, start)
      if (offset >= 0 && offset < at) { found = index; at = offset }
    }
    if (found < 0) break
    const catalog = catalogs[found]!, literal = JSON.stringify(value.slice(start, at))
    const ref = JSON.stringify({ file_count: catalog.count, catalog_digest: catalog.digest, item: handle(found) })
    parts.push({ literal: (start ? ',' : '{"parts":[') + literal + ',' + ref,
      originalLength: literal.length - (start ? 2 : 1) + escaped(catalog.text) })
    start = at + catalog.text.length
  }
  if (!start) return
  const tail = JSON.stringify(value.slice(start))
  parts.push({ literal: ',' + tail + ']}', originalLength: tail.length - 1 })
  return parts
}

/** A copy of prose is valid only within this exact result. File catalogs have their own authenticated item reads. */
export function historyView(decoded: Decoded, scope: HistoryScope, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 128 || limit > (scope.role === 'preparation' ? 32000 : 8000)) return
  const { layout, segments, values, catalogs = [] } = decoded
  const version = sign(scope, JSON.stringify([layout.digest, limit, catalogs.map(c => c.digest)])), view = 'v.' + scope.position + '.' + version
  const item = (index: number) => 'i.' + scope.position + '.' + index + '.' + sign(scope, version + ':' + index)
  const resource = (token: string) => scope.role === 'preparation' ? token : scope.original.split('/').slice(0, 2).join('/') + '/history/' + token
  const max = budgets[scope.role], reserve = 512 + escaped(scope.original) + escaped(resource(view))
  if (reserve >= max) return
  const pages: { offset: number; text: string; start: number; end: number }[] = []
  let start = 0, end = 0, offset = 0, body = '', size = 0, savings = 0
  const visible = new Map<number, number>()
  const flush = () => {
    if (body) pages.push({ offset, text: body, start, end })
    start = end; offset += body.length; body = ''; size = 0; visible.clear()
  }
  for (const { literal, item: index, projection } of segments) {
    const copy = index === undefined ? undefined : layout.fields[index]!.copy
    if (copy && visible.has(copy.item)) {
      const ref = JSON.stringify({ copy: layout.fields[copy.item]!.path, at_in_page: visible.get(copy.item),
        range_utf16: [copy.start, copy.end], item: resource(item(index!)) })
      const saved = escaped(literal) - escaped(ref)
      if (saved > 0 && ref.length < literal.length && body.length + ref.length <= limit && size + escaped(ref) + reserve < max) {
        savings += saved; body += ref; size += escaped(ref); end += literal.length
        continue
      }
    }
    const parts = catalogs.length && index !== undefined && layout.fields[index]!.path.endsWith('].summary')
      ? catalogParts(values[index]!, catalogs, n => resource(item(values.length + n))) : undefined
    const projected = projection ?? parts?.map(part => part.literal).join('')
    const saved = projected ? escaped(literal) - escaped(projected) : 0
    const reduced = !!projected && saved > 0 && projected.length < literal.length
      && (projection !== undefined || parts!.reduce((total, part) => total + part.originalLength, 0) === literal.length)
    if (reduced) savings += saved
    let rest = reduced ? projected! : literal
    while (rest.length) {
      if (body.length === limit || size + reserve + 6 >= max || limit - body.length === 1 && rest.codePointAt(0)! > 0xffff) flush()
      const take = fit(rest, limit - body.length, max - reserve - size - 1)
      if (!take) return
      if (!reduced && index !== undefined && take === literal.length) visible.set(index, body.length)
      const part = rest.slice(0, take)
      body += part; size += escaped(part); rest = rest.slice(take)
      // A projected field covers the source only once its entire set of parts has been delivered.
      end += reduced ? rest ? 0 : literal.length : take
      if (rest) flush()
    }
  }
  flush()
  if (!savings) return
  const page = (entry: typeof pages[number]) => ({
    resource: resource(view), version, offset: entry.offset, end: entry.offset + entry.text.length, total_chars: offset,
    next_offset: entry.offset + entry.text.length === offset ? null : entry.offset + entry.text.length,
    original: scope.original, original_range_utf16: [entry.start, entry.end], text: entry.text,
  })
  const sent = pages.map(entry => JSON.stringify(page(entry)))
  const original = JSON.stringify(segments.map(segment => segment.literal).join(''))
  if (sent.reduce((sum, value) => sum + value.length, 0) >= original.length ||
      sent.reduce((sum, value) => sum + Buffer.byteLength(value), 0) >= Buffer.byteLength(original)) return
  return { handle: view, chars: offset, resource: resource(view),
    read(input: ViewInput) {
      if (input.limit !== limit) throw new Error('Delegation view limit changed. Restart at offset 0')
      if (input.section === 'item') {
        const index = Number(input.handle.split('.')[2]), catalog = catalogs[index - values.length]
        const value = catalog?.text ?? values[index]
        if (!value || !catalog && !layout.fields[index]?.copy || item(index) !== input.handle) throw new Error('Invalid or expired delegation item handle')
        const text = value.slice(input.offset)
        safeEnd(value, input.offset, limit)
        const end = input.offset + fit(text, limit, max - reserve - 1)
        return { resource: resource(input.handle), version, original: scope.original, field: catalog ? 'artifacts:' + catalog.digest : layout.fields[index]!.path,
          offset: input.offset, end, total_chars: value.length, next_offset: end === value.length ? null : end, text: value.slice(input.offset, end) }
      }
      const entry = pages.find(entry => entry.offset === input.offset)
      if (!entry || input.handle !== view) throw new Error('Invalid or expired delegation view cursor. Read the original resource')
      const output = page(entry)
      if (JSON.stringify(output).length >= max) throw new Error('Delegation view exceeds role budget. Read the original resource')
      return output
    } }
}

/** Only the two original emitters may attest to generated links. User and Worker prose is always opaque. */
type Manifest = { artifacts: Artifact[]; [key: string]: unknown }
type ReviewLayout = { kind: 'local'; prefix: number; status: string; artifacts: Artifact[] }
  | { kind: 'delegated'; prefix: number; status: string }
const layouts = family<ReviewLayout>('process-delegation:review-layout-v2:')
const layoutKey = (ticket: string, assignment: string, summary: string) => layouts(fingerprint([ticket, assignment, summary]))

/** Only decode the suffix explicitly delimited by delegatedSummary. No parsing of model prose. */
function verifiedCatalog(summary: string, prefix: number, authorized?: Set<string>): Catalog | undefined {
  if (!Number.isSafeInteger(prefix) || prefix < 0 || summary.slice(prefix, prefix + 2) !== '\n\n') return
  try {
    const suffix = summary.slice(prefix + 2), manifest = JSON.parse(suffix)
    if (!Array.isArray(manifest?.artifacts) || !manifest.artifacts.length || JSON.stringify(manifest) !== suffix) return
    for (const entry of manifest.artifacts) {
      const { instanceId, ticketId, assignmentId, version } = VerifiedArtifactSchema.parse(entry)
      if (!assignmentId || !version || authorized && !authorized.has(artifactIdentity({ instanceId, ticketId, assignmentId, version }))) return
    }
    const text = JSON.stringify(manifest.artifacts)
    return { text, digest: fingerprint(text), count: manifest.artifacts.length }
  } catch { return }
}

/** Send only parent-attested locators over the private index channel. The original submit stays byte-identical. */
export function catalogLocators(store: Pick<Store, 'get'>, ticket: Pick<Ticket, 'id' | 'assignments'>,
  decoded: Decoded | undefined, handoff: readonly ArtifactReference[]) {
  if (!decoded || !handoff.length) return
  const allowed = new Set(handoff.map(artifactIdentity)), locators = new Map<string, CatalogLocator>()
  let field = 0
  for (const assignment of ticket.assignments) for (const review of assignment.resultReviews ?? []) {
    if (decoded.layout.fields[field]?.path !== 'previous_results[' + field + '].summary' || decoded.values[field] !== review.summary) return
    const layout = store.get(layoutKey(ticket.id, assignment.id, review.summary))
    if (layout?.kind === 'delegated') {
      const manifest = verifiedCatalog(review.summary, layout.prefix, allowed)
      // Prefer the existing same-page copy for short reports. Replacing its source with
      // an item would force every later copy to materialize again.
      if (manifest && decoded.layout.length > 8000 && !locators.has(manifest.digest))
        locators.set(manifest.digest, { field, prefix: layout.prefix, digest: manifest.digest })
    }
    field++
  }
  return [...locators.values()]
}

export function localLinkText(artifacts: Artifact[]) {
  return artifacts.map(item => `- ${item.title.replace(/[\[\]\\\r\n]/g, ' ')}：[打开](${item.url}) · [下载](${item.downloadUrl})${item.version ? ` · SHA-256 ${item.version.sha256}` : ''}`).join('\n')
}
export function localLinks(store: Store, ticket: string, assignment: string, prefix: string, status: string, artifacts: Artifact[]) {
  const links = localLinkText(artifacts)
  if (links && artifacts.every(a => !!a.version && !!a.assignmentId)) {
    const summary = [prefix, links].filter(Boolean).join('\n\n')
    store.set(layoutKey(ticket, assignment, summary), { kind: 'local', prefix: prefix.length, status, artifacts })
  }
  return links
}
export function delegatedSummary(store: Store, ticket: string, assignment: string, prefix: string, status: string, manifest: Manifest) {
  const summary = prefix + '\n\n' + JSON.stringify(manifest)
  if (manifest.artifacts.length && manifest.artifacts.every(a => !!a.version && !!a.assignmentId))
    store.set(layoutKey(ticket, assignment, summary), { kind: 'delegated', prefix: prefix.length, status })
  return summary
}

/** Extract only the exact generated suffix recorded for this owner. Never infer a manifest from ordinary report text. */
export function reviewEvidence(store: Pick<Store, 'get'>, ticket: string, assignment: string, review: ResultReview, localOnly = false) {
  const layout = store.get(layoutKey(ticket, assignment, review.summary))
  if (!layout || localOnly && layout.kind !== 'local' || !Number.isSafeInteger(layout.prefix) || layout.prefix < 0 || layout.prefix >= review.summary.length) return
  const original = 'ticket/' + ticket + '/review/' + review.id, prefix = review.summary.slice(0, layout.prefix)
  let manifest: Manifest
  if (layout.kind === 'local') {
    if ([prefix, localLinkText(layout.artifacts)].filter(Boolean).join('\n\n') !== review.summary) return
    manifest = { artifacts: layout.artifacts }
  } else {
    try { manifest = JSON.parse(review.summary.slice(layout.prefix + 2)) } catch { return }
    if (!manifest || !Array.isArray(manifest.artifacts) || prefix + '\n\n' + JSON.stringify(manifest) !== review.summary) return
  }
  const artifacts = []
  for (const [index, artifact] of manifest.artifacts.entries()) {
    if (!VerifiedArtifactSchema.safeParse(artifact).success) return
    const { version, assignmentId, instanceId, ticketId, url, downloadUrl, ...rest } = artifact
    if (!version || !assignmentId || !instanceId || !ticketId) return
    const root = '/jarvis/api/system/' + encodeURIComponent(instanceId) + '/artifacts/' + encodeURIComponent(ticketId) +
      '/@version/' + encodeURIComponent(assignmentId) + '/' + (version.bundle ?? version.sha256) + '/'
    if (url !== root + version.path.split('/').map(encodeURIComponent).join('/') || downloadUrl !== url + '?download=1') return
    artifacts.push({ ...rest, instanceId, ticketId, assignmentId, version, ref: 'A' + (index + 1) })
  }
  return { kind: layout.kind, summary: prefix, generated: { ...manifest, artifacts, status: layout.status, original } }
}

/** Local Markdown links omit version fields such as size. Keep the entire original review and append
 * the verified catalog to the same text stream. Delegated summaries already contain the full manifest. */
function reviewText(ticket: string, assignment: string, review: ResultReview, evidence: ReturnType<typeof reviewEvidence>) {
  return JSON.stringify({ ticket_id: ticket, assignment_id: assignment, ...review,
    ...(evidence?.kind === 'local' && { generated: evidence.generated }) })
}

export function originalReviewText(store: Pick<Store, 'get'>, ticket: string, assignment: string, review: ResultReview) {
  return reviewText(ticket, assignment, review, reviewEvidence(store, ticket, assignment, review, true))
}

/** Bind the exact serialized review, including its decision and verified versions, to the authorized reader. */
export function reviewContinuation(original: string, body: string, session: string, worker: boolean, assignment?: string) {
  return original + '/v/' + fingerprint([session, worker, assignment ?? '', original, body]).slice(0, 32)
}

/** Compare stored reviews in append order. Equal timestamps, repeated text and same-named files are not identities. */
export function reviewHistory(store: Pick<Store, 'get'>, ticket: Ticket, assignment: Ticket['assignments'][number], review: ResultReview) {
  const entries = ticket.assignments.flatMap(owner => (owner.resultReviews ?? []).map(item => ({ owner, item })))
  const index = entries.findIndex(entry => entry.owner === assignment && entry.item === review)
  if (index < 0) throw new Error('Unknown result review')
  const evidence = reviewEvidence(store, ticket.id, assignment.id, review)
  const previous = entries[index - 1]
  const prior = previous && reviewEvidence(store, ticket.id, previous.owner.id, previous.item)
  const versions = (value: NonNullable<typeof evidence>) => new Set(value.generated.artifacts.map(artifactIdentity))
  const before = prior && versions(prior), after = evidence && versions(evidence)
  const delta = previous ? {
    previous_review_id: previous.item.id, previous_assignment_id: previous.owner.id,
    read: `ticket/${ticket.id}/review/${previous.item.id}`,
    previous_decision: previous.item.decision?.kind,
    evidence_changed: previous.item.evidenceRef !== review.evidenceRef,
    context_changed: previous.item.contextRef !== review.contextRef,
    summary_changed: previous.item.summary !== review.summary,
    ...(before && after && { versions_added: [...after].filter(id => !before.has(id)).length,
      versions_removed: [...before].filter(id => !after.has(id)).length }),
  } : null
  return { evidence, delta, latest_review_id: entries.at(-1)!.item.id, body: reviewText(ticket.id, assignment.id, review, evidence) }
}

/** The signed review resource is just a presentation of an already authorized ticket/review read. */
export function reviewView(store: Pick<Store, 'get'>, ticket: string, assignment: string, review: ResultReview, session: string, worker: boolean) {
  const evidence = reviewEvidence(store, ticket, assignment, review)
  if (!evidence) return
  const { original } = evidence.generated
  const raw = { ticket_id: ticket, assignment_id: assignment, ...review }
  const view = JSON.stringify({ ...raw, summary: evidence.summary, generated: evidence.generated })
  const version = sign({ session, role: worker ? 'worker' : 'router', position: 0, authority: fingerprint(raw), original }, view)
  const resource = original + '.' + version
  const budget = worker ? budgets.worker : budgets.router
  const page = { resource, version, offset: 0, end: view.length, total_chars: view.length, text: view, next_offset: null, original }
  const size = JSON.stringify(page).length
  if (size >= budget || size >= escaped(JSON.stringify(raw)) || view.length > 4000) return
  return { preferred: { read: resource, chars: view.length, limit: 4000 }, page }
}
