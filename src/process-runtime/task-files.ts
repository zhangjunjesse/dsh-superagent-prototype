/** Durable task directories and verified deliverables; neither model text nor URLs grant file access. */
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeSync, writeFileSync, type BigIntStats } from 'node:fs'
import * as fs from 'node:fs/promises'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { types } from 'node:util'
import { constants, createGunzip, createInflateRaw, createZstdDecompress, zstdDecompressSync } from 'node:zlib'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { ResearchSourceSchema, type ResearchSource } from './delegation-contract.ts'
import type { ResearchRepair } from './research-verification.ts'
import { ArtifactReferenceSchema, ArtifactVersionSchema, PullStampSchema, type PullStamp, artifactIdentity, artifactPath, repositoryHandoffError, repositoryPayloadPath, type ArtifactChunk, type ArtifactHostChunk, type ArtifactProducerRead, type ArtifactRead, type ArtifactReference, type ArtifactVerification, type HandoffFile } from './artifact-contract.ts'
import { resolveDirectMaterial, type MaterialConsumer, type MaterialGrantAccess } from './handoff.ts'

export const ArtifactSchema = z.object({ path: z.string().min(1).max(1000), title: z.string().trim().min(1).max(200).optional() }).strict()
export type ArtifactInput = z.infer<typeof ArtifactSchema>
type VersionedArtifact = ArtifactInput & { assignmentId: string; version: z.infer<typeof ArtifactVersionSchema>; externalSourceExport?: true }
interface TaskRecord { workspace: string; artifacts: ArtifactInput[]; versions?: VersionedArtifact[]
  currentBundle?: { assignmentId: string; bundle: string }
}
// Only the registered snapshot verification is common work. Build jobs and independent test results are never inferred here.
interface PreparedSnapshot {
  version: 1
  action: 'verify-registered-version'
  artifact: ArtifactReference
  scope: string
  status: 'checking' | 'ready' | 'failed'
  attempts: number
  started: number
  verified?: number
  stamp?: string
}
const prepared = family<PreparedSnapshot>('process-task-files:verified-pull:')
const readers = family<{ request: PullStamp; prepared: string; verified: number }>('process-task-files:verified-reader:')
const pendingPublication = family<TaskRecord>('process-task-files:publish:')
const checkpointSchema = z.object({
  version: z.literal(1), binding: z.string(), token: z.string().uuid(), identity: z.string().min(1),
  pull: PullStampSchema.optional(), receiverAssignment: z.string().optional(),
  offset: z.number().int().nonnegative(), digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export interface PullStorage { stamp: PullStamp; storage: string }
const checkpoints = family<z.infer<typeof checkpointSchema>>('process-task-files:handoff:')
interface HandoffGrant {
  assignmentId?: string
  check(): void
  verify(artifact: ArtifactReference): Promise<void>
  confirm?(): Promise<void>
}
interface StagedFile { publish(): void; release(committed: boolean): void }
export interface HandoffGroup {
  artifacts: ArtifactReference[]
  read(input: ArtifactRead): Promise<ArtifactChunk>
  grant?: HandoffGrant
}
interface FileIndex { version: 1; tasks: Record<string, TaskRecord> }
type Producer = Pick<ArtifactReference, 'instanceId' | 'ticketId' | 'assignmentId'>
export interface MaterialConstraintInput extends Producer {
  stage: 'dispatch' | 'registration' | 'verification'
  bundle?: string
  outputs?: ArtifactReference[]
  constraintsRequired?: boolean
}
/** An attempt is identified by the bytes of the entire delivery, never by the assignment alone. */
export interface RegistrationCandidate extends Producer {
  bundle: string
  outputs: ArtifactReference[]
}
export interface FinalizedArtifact extends ArtifactReference {
  originWorkRef: string
  producerTicketId: string
  producerAssignmentId: string
}
export interface ArtifactVersionAccess extends MaterialGrantAccess {
  /** A local provider keeps provenance in the same immutable row as the version.
   * A remote provider returns it with the authorized reference, never a database handle. */
  db?: Pick<DatabaseSync, 'prepare'>
  /** The local grant store can re-read the recipient's live permission after metadata resolution. */
  resolveConsumer?(consumer: Readonly<MaterialConsumer>): {
    canRead: boolean; projectKey: string; matterId: string; workRef: string; authorityRevision: number
    restrictedOps?: boolean; operationId?: string
  } | undefined
  resolveArtifactVersion?(input: Producer & { bundle: string; path: string }): (ArtifactReference & Partial<FinalizedArtifact>) | undefined
  verifyHostAttestedConstraints?(input: MaterialConstraintInput): boolean
  discardReuseProof?(candidate: RegistrationCandidate): void
}
export interface TaskArtifactHost {
  instanceId?: string
  materialGrants?: ArtifactVersionAccess
  constraintsRequired?: boolean | ((binding: Producer) => boolean)
  verifyHostAttestedConstraints?(input: MaterialConstraintInput): boolean
  discardReuseProof?(candidate: RegistrationCandidate): void
  /** Exact protected paths issued by the trusted owner, including directory subtrees. */
  mustNotTouch?(input: Producer): readonly string[]
}
const materialBlocked = () => Object.assign(new Error('无法核实原件、复用证明或禁止修改的文件，工作已暂停。请核对原始要求。'),
  { code: 'MUST_REUSE', status: 'blocked', needsUser: true })
function synchronousPolicy<T>(value: T): T {
  if (types.isPromise(value)) {
    void value.catch(() => {})
    throw materialBlocked()
  }
  return value
}

export function requiresMaterialProof(host: TaskArtifactHost, binding: Producer): boolean {
  try {
    const rule = typeof host.constraintsRequired === 'function'
      ? synchronousPolicy(host.constraintsRequired(binding)) : host.constraintsRequired ?? false
    if (typeof rule !== 'boolean') throw materialBlocked()
    return rule
  } catch { throw materialBlocked() }
}

/** Run synchronously at the decision boundary. A queued promise cannot authorize a commit. */
export function verifyHostAttestedConstraints(host: TaskArtifactHost, input: MaterialConstraintInput): void {
  try {
    const { instanceId, ticketId, assignmentId, stage, bundle } = input
    const owner = host.verifyHostAttestedConstraints === undefined ? host.materialGrants : host
    const verify = owner?.verifyHostAttestedConstraints
    const required = requiresMaterialProof(host, { instanceId, ticketId, assignmentId }) || input.constraintsRequired === true
    if (verify === undefined && !required && !host.mustNotTouch) return
    if (![instanceId, ticketId, assignmentId].every(id => typeof id === 'string' && id.trim())) throw materialBlocked()
    const outputs = input.outputs?.map(({ instanceId, ticketId, assignmentId, version }) =>
      ArtifactReferenceSchema.parse({ instanceId, ticketId, assignmentId, version }))
    if (outputs?.some(file => file.instanceId !== instanceId || file.ticketId !== ticketId || file.assignmentId !== assignmentId))
      throw materialBlocked()
    if (bundle !== undefined && (!outputs || outputs.some(file => file.version.bundle !== bundle) ||
        bundle !== outputBundle(outputs))) throw materialBlocked()
    if (host.mustNotTouch) {
      const protectedPaths = synchronousPolicy(host.mustNotTouch({ instanceId, ticketId, assignmentId }))
      if (!Array.isArray(protectedPaths) || protectedPaths.length && stage !== 'dispatch' && !outputs) throw materialBlocked()
      const canonical = (name: string) => artifactPath.parse(name.normalize('NFKC')).toLowerCase()
      for (const path of protectedPaths) {
        const protectedPath = canonical(path)
        if (outputs?.some(file => {
          const name = canonical(file.version.path)
          return name === protectedPath || name.startsWith(protectedPath + '/')
        })) throw materialBlocked()
      }
    }
    if (verify === undefined && !required) return
    if (typeof verify !== 'function' || types.isAsyncFunction(verify) || required && stage !== 'dispatch' && !outputs?.length)
      throw materialBlocked()
    const result = synchronousPolicy(verify.call(owner, { instanceId, ticketId, assignmentId, stage,
      ...(bundle !== undefined && { bundle }), ...(outputs && { outputs }), ...(required && { constraintsRequired: true }) }))
    if (result !== true) throw materialBlocked()
  } catch { throw materialBlocked() }
}

const unavailableVersion = () => new Error('无法核对已定版成果的来源或读取权限，请重新确认。')
function exactReference({ instanceId, ticketId, assignmentId, version }: ArtifactReference) {
  return ArtifactReferenceSchema.parse({ instanceId, ticketId, assignmentId, version })
}

/** A registry lookup identifies the producer. Only a current grant can make the result usable. */
export function resolveArtifactVersion(access: ArtifactVersionAccess, consumer: MaterialConsumer, input: ArtifactReference): FinalizedArtifact {
  return verifyFinalizedArtifact(access, consumer, input, 'requested')
}

function verifyFinalizedArtifact(access: ArtifactVersionAccess, consumer: MaterialConsumer,
  input: ArtifactReference & Partial<FinalizedArtifact>, source: 'requested' | 'listed'): FinalizedArtifact {
  const artifact = exactReference(input)
  const { instanceId, ticketId, assignmentId, version: { bundle, path } } = artifact
  if (!bundle) throw unavailableVersion()
  // Match the grant store's canonical consumer identity regardless of the caller's property order.
  const binding = Object.freeze({ receiver: consumer.receiver, ticketId: consumer.ticketId, assignmentId: consumer.assignmentId })
  const identity = artifactIdentity(artifact)
  // The child consumes the version returned with this grant once. A list-only provider must
  // also authorize a specific request before exposing the catalog, even if that request is missing.
  const { grantId } = resolveDirectMaterial(access, binding, artifact)
  const resolved: (ArtifactReference & Partial<FinalizedArtifact>) | undefined = access.resolveArtifactVersion
    ? access.resolveArtifactVersion({ instanceId, ticketId, assignmentId, bundle, path })
    : source === 'listed' ? input : access.listFinalizedArtifacts(binding).find(row => artifactIdentity(row) === identity)
  if (!resolved || artifactIdentity(exactReference(resolved)) !== identity ||
      resolved.producerTicketId !== undefined && resolved.producerTicketId !== ticketId ||
      resolved.producerAssignmentId !== undefined && resolved.producerAssignmentId !== assignmentId) throw unavailableVersion()
  let originWorkRef = resolved.originWorkRef
  if (access.db) {
    // A local resolver can race a revocation. Check the original grant in the provenance read.
    const live = access.resolveConsumer?.(binding)
    if (access.resolveConsumer && live?.canRead !== true) throw unavailableVersion()
    const now = Date.now()
    const row = access.db.prepare(`SELECT v.workRef,v.artifact,g.authority FROM artifact_versions v
      JOIN material_grants g ON g.versionId=v.id
      WHERE v.instanceId=? AND v.ticketId=? AND v.assignmentId=? AND v.bundle=? AND v.path=?
      AND g.grantId=? AND g.consumer=? AND g.revokedAt IS NULL AND g.issuedAt<=? AND g.expiresAt>?`)
      .get(instanceId, ticketId, assignmentId, bundle, path, grantId, JSON.stringify(binding), now, now)
    if (typeof row?.workRef !== 'string' || originWorkRef !== undefined && originWorkRef !== row.workRef ||
        artifactIdentity(ArtifactReferenceSchema.parse(JSON.parse(String(row.artifact)))) !== identity) throw unavailableVersion()
    if (live) {
      // Match the authority stored by MaterialGrantStore, including the operation for restricted grants.
      const scope = [live.projectKey, live.matterId, live.workRef, live.authorityRevision]
      if (row.authority !== JSON.stringify([...scope, null]) && !(live.restrictedOps === true && live.operationId &&
        row.authority === JSON.stringify([...scope, live.operationId]))) throw unavailableVersion()
    }
    originWorkRef = row.workRef
  }
  if (typeof originWorkRef !== 'string' || !originWorkRef.trim()) throw unavailableVersion()
  return { ...artifact, originWorkRef, producerTicketId: ticketId, producerAssignmentId: assignmentId }
}

export function listFinalizedArtifacts(access: ArtifactVersionAccess, consumer: MaterialConsumer): FinalizedArtifact[] {
  return access.listFinalizedArtifacts(consumer).map(artifact => verifyFinalizedArtifact(access, consumer, artifact, 'listed'))
}

interface TaskFilesOptions extends TaskArtifactHost {
  /** The same SQLite owner that accepts or rejects the report. */
  store?: Store
  /** Original Core record, read by the owner. A model argument or a file index is not an execution binding. */
  executionDirectory?: (ticketId: string) => string | undefined
  assignmentId?: (ticketId: string) => string | undefined
  assignmentExists?: (ticketId: string, assignmentId: string) => boolean
  /** A trusted owner may permit one exact download. This grant is never taken from a report or transferred to another task. */
  authorizeSourceExport?: (file: Readonly<{
    ticketId: string; runId: string; assignmentId: string; path: string; sha256: string; bytes: number
  }>) => boolean
}
const within = (root: string, path: string) => { const part = relative(root, path); return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`) }
const fileStamp = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':')
// Link removal changes ctime and nlink. The underlying file identity must survive both.
const repairIdentity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(':')

// Registration and materialization share the same checks on an already-open file.
// Visit only metadata and member prefixes. Never extract a path supplied by an archive.
type ArchiveRead = (offset: number, length: number) => Buffer
// The same parser drives direct registration and asynchronous staging. Its
// requests are either a bounded disk range or a cooperative scheduling point.
type Scan<T = void> = Generator<{ offset: number; length: number } | null, T, Buffer>
type ScanRead = (offset: number, length: number) => Scan<Buffer>
function* requestRange(offset: number, length: number): Scan<Buffer> {
  return yield { offset, length }
}
const maxEntries = 1_000_000
const maxMetadata = 1024 * 1024
const chunkSize = 256 * 1024
const prefixLength = 512
type TimeBudget = { readonly deadline: number }
type InspectionBudget = TimeBudget & { remaining: number }
function timeBudget(milliseconds: number): TimeBudget {
  return { deadline: performance.now() + milliseconds }
}
function checkDeadline(budget: TimeBudget) {
  if (performance.now() > budget.deadline) throw new Error('检查文件超时，请将文件分成几批后重试。')
}
// Only decoder output counts against the batch limit, including skipped tar
// bodies. Hashing and copying the original bytes share only the time limit.
function inspectionBudget(): InspectionBudget {
  return { ...timeBudget(15_000), remaining: 512 * 1024 * 1024 }
}
function checkExpansion(budget: InspectionBudget, expanded: number) {
  checkDeadline(budget)
  if (expanded > budget.remaining) throw new Error('这批文件解压后的内容过大，请拆分压缩包后分批提交。')
}
function chargeExpansion(budget: InspectionBudget, expanded: number) {
  checkExpansion(budget, expanded)
  budget.remaining -= expanded
}
function unsupportedArchive(): never {
  throw new Error('暂不支持读取这种压缩格式，请改用标准 ZIP（Deflate）或 .tar.gz 格式后重试。')
}
function invalidArchive(): never {
  throw new Error('无法核对压缩包里的文件，请检查压缩包后重试。')
}
function rejectRepositoryPayload(path: string) {
  if (repositoryPayloadPath(path)) throw new Error(repositoryHandoffError)
}
function rejectGitBundle(bytes: Buffer) {
  if (/^# v[23] git bundle\r?\n/.test(bytes.toString('latin1', 0, prefixLength))) throw new Error(repositoryHandoffError)
}
function exactRead(fd: number, offset: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length)
  for (let done = 0; done < length;) {
    const n = readSync(fd, bytes, done, length - done, offset + done)
    if (!n) invalidArchive()
    done += n
  }
  return bytes
}

type SnapshotSource = { file: string; stamp: string }

function sourceStamp(file: string, fd: number) {
  const stat = fstatSync(fd, { bigint: true })
  if (!stat.isFile() || !Number.isSafeInteger(Number(stat.size)) || relative(file, realpathSync.native(file)) !== '' ||
      fileStamp(stat) !== fileStamp(lstatSync(file, { bigint: true }))) throw new Error('Artifact changed during capture')
  return { size: Number(stat.size), stamp: fileStamp(stat) }
}

// Hash and optionally copy from the verified descriptor. Publication checks the
// captured digest again before making a version visible, including after a reopen.
function streamSnapshot(fd: number, size: number, budget: TimeBudget, destination?: number) {
  const hash = createHash('sha256'), block = Buffer.allocUnsafe(Math.min(chunkSize, size))
  for (let offset = 0; offset < size;) {
    checkDeadline(budget)
    const n = readSync(fd, block, 0, Math.min(block.length, size - offset), offset)
    if (!n) throw new Error('Artifact changed during capture')
    hash.update(block.subarray(0, n))
    if (destination !== undefined) for (let written = 0; written < n;) {
      const count = writeSync(destination, block, written, n - written)
      if (!count) throw new Error('Incomplete artifact snapshot')
      written += count
    }
    offset += n
  }
  return hash.digest('hex')
}

function saveSnapshot(target: string, source: SnapshotSource, version: VersionedArtifact['version'], budget: TimeBudget) {
  const fd = openSync(source.file, 'r')
  try {
    if (sourceStamp(source.file, fd).stamp !== source.stamp) throw new Error('Artifact changed during capture')
    if (version.size <= chunkSize) {
      const bytes = exactRead(fd, 0, version.size)
      if (createHash('sha256').update(bytes).digest('hex') !== version.sha256 || sourceStamp(source.file, fd).stamp !== source.stamp)
        throw new Error('Artifact changed during capture')
      writeFileSync(target, bytes, { flag: 'wx', mode: 0o400, flush: true })
      return
    }
    const out = openSync(target, 'wx', 0o600)
    try {
      if (streamSnapshot(fd, version.size, budget, out) !== version.sha256 || sourceStamp(source.file, fd).stamp !== source.stamp)
        throw new Error('Artifact changed during capture')
      fchmodSync(out, 0o400)
      fsyncSync(out)
    } finally { closeSync(out) }
  } finally { closeSync(fd) }
}

// A writer can change bytes already copied, even while the destination is
// flushing. Reopen the original immediately before linking or reusing a version.
function verifySnapshotSource(source: SnapshotSource, version: VersionedArtifact['version'], budget: TimeBudget) {
  const fd = openSync(source.file, 'r')
  try {
    const { size, stamp } = sourceStamp(source.file, fd)
    if (size !== version.size || stamp !== source.stamp || streamSnapshot(fd, size, budget) !== version.sha256 ||
        sourceStamp(source.file, fd).stamp !== stamp) throw new Error('Artifact changed during capture')
    checkDeadline(budget)
  } finally { closeSync(fd) }
}

// Node 24's _processChunk closes the codec after a sync call. Keep the native
// write state across windows. The staging driver can yield between windows.
type SyncDecoder = {
  _handle: { writeSync(flush: number, input: Buffer, offset: number, length: number,
    output: Buffer, start: number, capacity: number): void } | null
  _writeState: Uint32Array
}
const zstdOptions = { params: { [constants.ZSTD_d_windowLogMax]: 27 } }

function* withInflated(read: ScanRead, size: number, zipMethod: false | 8 | 93, budget: InspectionBudget,
  inspect: (next: ScanRead) => Scan): Scan {
  const output = Buffer.allocUnsafe(zipMethod ? prefixLength : chunkSize)
  const stream = zipMethod === 93 ? createZstdDecompress(zstdOptions) : zipMethod === 8 ? createInflateRaw() : createGunzip()
  const decoder = stream as unknown as SyncDecoder
  // A native failure sets errored synchronously and emits the error on the next tick.
  stream.on('error', () => { /* reported by refill before returning any bytes */ })
  let input: Buffer = Buffer.alloc(0), index = 0, loaded = 0
  let position = 0, available = 0, cursor = 0, ended = false
  function* refill(): Scan {
    available = cursor = 0
    while (!ended && !available) {
      checkDeadline(budget)
      if (index === input.length && loaded < size) {
        input = yield* read(loaded, Math.min(size - loaded, zipMethod ? 16 * 1024 : chunkSize))
        loaded += input.length
        index = 0
      }
      const last = loaded === size, length = input.length - index
      const flush = zipMethod === 93 ? last ? constants.ZSTD_e_end : constants.ZSTD_e_continue
        : last ? constants.Z_FINISH : constants.Z_NO_FLUSH
      const capacity = Math.min(output.length, budget.remaining + 1)
      if (!decoder._handle || !decoder._writeState) invalidArchive()
      decoder._handle.writeSync(flush, input, index, length, output, 0, capacity)
      if (stream.errored || stream.destroyed || !decoder._handle) invalidArchive()
      const free = decoder._writeState[0]!, unused = decoder._writeState[1]!
      available = capacity - free
      chargeExpansion(budget, available)
      yield null
      index += length - unused
      if (free && unused) {
        // Gunzip accepts zero padding after its final member. Never discard a
        // nonzero suffix or mistake a partial next member for padding.
        if (zipMethod || input.subarray(index).some(byte => byte !== 0)) invalidArchive()
        while (loaded < size) {
          checkDeadline(budget)
          const padding = yield* read(loaded, Math.min(size - loaded, chunkSize))
          if (padding.some(byte => byte !== 0)) invalidArchive()
          loaded += padding.length
        }
        ended = true
      } else if (last && free) ended = true
    }
  }
  // A forward seek consumes the skipped output in fixed windows. Only the
  // requested header, metadata or member prefix is copied into a new buffer.
  const next: ScanRead = function* (offset, length) {
    if (offset < position || !Number.isSafeInteger(offset + length)) invalidArchive()
    const bytes = Buffer.allocUnsafe(length)
    let copied = 0
    while (copied < length) {
      if (cursor === available) yield* refill()
      if (!available) break
      const skip = Math.min(offset - position, available - cursor)
      if (skip > 0) { cursor += skip; position += skip; continue }
      const take = Math.min(length - copied, available - cursor)
      bytes.set(output.subarray(cursor, cursor + take), copied)
      cursor += take; position += take; copied += take
    }
    if (position < offset) invalidArchive()
    return bytes.subarray(0, copied)
  }
  try {
    yield* inspect(next)
    // ZIP inspection ends at the prefix. Gunzip must also validate its trailer.
    if (!zipMethod) while (!ended) yield* refill()
  } finally { stream.close() }
}

// ZIP method 14 carries a two-byte SDK version and a property length before
// the five LZMA1 properties. The output prefix is also the complete history
// available to a match, regardless of the dictionary size in the header.
function* lzmaPrefix(read: ArchiveRead, compressed: number, limit: number, budget: InspectionBudget): Scan<Buffer> {
  checkDeadline(budget)
  if (compressed < 14) unsupportedArchive()
  const header = read(0, 14), properties = header[4]!
  if (header.readUInt16LE(2) !== 5 || properties >= 9 * 5 * 5 || header[9] !== 0) unsupportedArchive()
  const lc = properties % 9, lp = Math.floor(properties / 9) % 5, pb = Math.floor(properties / 45)
  const dictionary = Math.max(4096, header.readUInt32LE(5)), positions = 1 << pb
  const output = Buffer.allocUnsafe(limit)
  let input: Buffer = Buffer.alloc(0), cursor = 0, loaded = 14
  let range = 0xffffffff, code = header.readUInt32BE(10)
  if (code === range) unsupportedArchive()
  function normalize() {
    if (range >= 0x1000000) return
    if (cursor === input.length) {
      checkDeadline(budget)
      if (loaded >= compressed) unsupportedArchive()
      input = read(loaded, Math.min(4096, compressed - loaded))
      loaded += input.length
      cursor = 0
    }
    range *= 256
    code = code * 256 + input[cursor++]!
  }
  function bit(model: Uint16Array, index: number) {
    const p = model[index]!, bound = (range >>> 11) * p
    const value = code < bound ? 0 : 1
    if (value === 0) {
      range = bound
      model[index] = p + ((2048 - p) >>> 5)
    } else {
      code -= bound
      range -= bound
      model[index] = p - (p >>> 5)
    }
    normalize()
    return value
  }
  function tree(model: Uint16Array, base: number, bits: number, reverse = false) {
    let node = 1, reversed = 0
    for (let i = 0; i < bits; i++) {
      const digit = bit(model, base + node)
      node = node * 2 + digit
      if (reverse) reversed |= digit << i
    }
    return reverse ? reversed : node - (1 << bits)
  }
  const probabilities = (size: number) => new Uint16Array(size).fill(1024)
  const match = probabilities(12 * positions), shortRep = probabilities(12 * positions)
  const repeat = probabilities(12), g0 = probabilities(12), g1 = probabilities(12), g2 = probabilities(12)
  const lengths = probabilities(2 + 16 * positions + 256), repLengths = probabilities(lengths.length)
  const slots = probabilities(4 * 64), distances = probabilities(114), alignment = probabilities(16)
  const literals: Uint16Array[] = []
  function length(model: Uint16Array, position: number) {
    if (!bit(model, 0)) return 2 + tree(model, 2 + 8 * position, 3)
    if (!bit(model, 1)) return 10 + tree(model, 2 + 8 * (positions + position), 3)
    return 18 + tree(model, 2 + 16 * positions, 8)
  }
  function distance(count: number) {
    const slot = tree(slots, Math.min(3, count - 2) * 64, 6)
    if (slot < 4) return slot
    const bits = (slot >>> 1) - 1, base = (2 + (slot & 1)) * 2 ** bits
    if (slot < 14) return base + tree(distances, base - slot - 1, bits, true)
    // Large distances have unmodeled high bits and four modeled low bits.
    let high = 0
    for (let i = 4; i < bits; i++) {
      range >>>= 1
      const digit = code >= range ? 1 : 0
      if (digit) code -= range
      if (code >= range) unsupportedArchive()
      high = high * 2 + digit
      normalize()
    }
    return base + 16 * high + tree(alignment, 0, 4, true)
  }
  let pos = 0, state = 0, rep0 = 0, rep1 = 0, rep2 = 0, rep3 = 0, symbols = 0
  while (pos < limit) {
    if ((symbols++ & 255) === 0) { checkDeadline(budget); yield null }
    const position = pos & (positions - 1), context = state * positions + position
    if (!bit(match, context)) {
      const previous = pos ? output[pos - 1]! : 0
      const key = ((pos & ((1 << lp) - 1)) << lc) + (previous >>> (8 - lc))
      const model = literals[key] ??= probabilities(0x300)
      // After a match, predict literal bits from the last match until a bit differs.
      let predicted = state >= 7, node = 1
      const reference = predicted ? output[pos - rep0 - 1]! : 0
      for (let i = 7; i >= 0; i--) {
        const expected = (reference >>> i) & 1
        const digit = bit(model, node + (predicted ? (1 + expected) << 8 : 0))
        if (digit !== expected) predicted = false
        node = node * 2 + digit
      }
      output[pos++] = node - 256
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6
      continue
    }
    let count: number
    if (!bit(repeat, state)) {
      count = length(lengths, position)
      state = state < 7 ? 7 : 10
      rep3 = rep2; rep2 = rep1; rep1 = rep0
      rep0 = distance(count)
      if (rep0 === 0xffffffff) break // LZMA1 end marker
    } else {
      const latest = !bit(g0, state)
      if (latest && !bit(shortRep, context)) {
        count = 1
        state = state < 7 ? 9 : 11
      } else {
        if (!latest) {
          let selected = rep1
          if (bit(g1, state)) {
            selected = rep2
            if (bit(g2, state)) { selected = rep3; rep3 = rep2 }
            rep2 = rep1
          }
          rep1 = rep0; rep0 = selected
        }
        count = length(repLengths, position)
        state = state < 7 ? 8 : 11
      }
    }
    if (rep0 >= pos || rep0 >= dictionary) unsupportedArchive()
    const end = Math.min(limit, pos + count)
    while (pos < end) { output[pos] = output[pos - rep0 - 1]!; pos++ }
  }
  return output.subarray(0, pos)
}

function zipNumber(bytes: Buffer, offset: number) {
  if (offset + 8 > bytes.length) invalidArchive()
  const n = Number(bytes.readBigUInt64LE(offset))
  if (!Number.isSafeInteger(n)) invalidArchive()
  return n
}

function* zipDirectory(read: ScanRead, size: number): Scan<{ start: number; count: number; limit: number }> {
  const length = Math.min(size, 65535 + 22), tail = yield* read(size - length, length)
  let end = length - 22
  while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== length)) end--
  if (end < 0) invalidArchive()
  const disk = tail.readUInt16LE(end + 4), firstDisk = tail.readUInt16LE(end + 6)
  let localCount = tail.readUInt16LE(end + 8), count = tail.readUInt16LE(end + 10)
  let bytes = tail.readUInt32LE(end + 12), start = tail.readUInt32LE(end + 16), limit = size - length + end
  const locator = limit >= 20 ? yield* read(limit - 20, 20) : undefined
  if (locator?.readUInt32LE(0) === 0x07064b50) {
    if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) invalidArchive()
    const offset = zipNumber(locator, 8), record = yield* read(offset, 56)
    if (record.readUInt32LE(0) !== 0x06064b50 || offset + 56 > limit - 20 ||
        offset + 12 + zipNumber(record, 4) !== limit - 20 || record.readUInt32LE(16) || record.readUInt32LE(20)) invalidArchive()
    const resolve64 = (old: number, sentinel: number, at: number) => {
      const actual = zipNumber(record, at)
      if (old !== sentinel && old !== actual) invalidArchive()
      return actual
    }
    localCount = resolve64(localCount, 0xffff, 24)
    count = resolve64(count, 0xffff, 32)
    bytes = resolve64(bytes, 0xffffffff, 40)
    start = resolve64(start, 0xffffffff, 48)
    limit = offset
  } else if (disk || firstDisk) invalidArchive()
  if (![0, 0xffff].includes(disk) || ![0, 0xffff].includes(firstDisk) || count > maxEntries ||
      count !== localCount || bytes < count * 46 || start + bytes !== limit) invalidArchive()
  return { start, count, limit }
}

function zipFields(header: Buffer, fields: Buffer, central: boolean) {
  const nameLength = header.readUInt16LE(central ? 28 : 26)
  const name = fields.subarray(0, nameLength)
  if (!name.length || name.includes(0)) invalidArchive()
  const path = name.toString('utf8')
  rejectRepositoryPayload(path)
  let wide: Buffer | undefined
  for (let i = nameLength; i < fields.length;) {
    if (i + 4 > fields.length) invalidArchive()
    const kind = fields.readUInt16LE(i), next = i + 4 + fields.readUInt16LE(i + 2)
    if (next > fields.length) invalidArchive()
    if (kind === 0x7075) {
      if (next - i < 9) invalidArchive()
      const alias = fields.toString('utf8', i + 9, next)
      rejectRepositoryPayload(alias)
    }
    if (kind === 1) {
      if (wide) invalidArchive()
      wide = fields.subarray(i + 4, next)
    }
    i = next
  }
  // ZIP64 supplies only the saturated fields, in this order, regardless of their
  // order in the normal header. The disk number is four bytes, not eight.
  let cursor = 0
  function value(at: number) {
    const n = header.readUInt32LE(at)
    if (n !== 0xffffffff) return n
    if (!wide) invalidArchive()
    const result = zipNumber(wide, cursor)
    cursor += 8
    return result
  }
  const size = value(central ? 24 : 22), compressed = value(central ? 20 : 18)
  const offset = central ? value(42) : 0
  if (central) {
    const disk = header.readUInt16LE(34)
    if (disk === 0xffff ? !wide || cursor + 4 > wide.length || wide.readUInt32LE(cursor) : disk) invalidArchive()
  }
  return { name, size, compressed, offset }
}

// Read only enough of each member to identify its contents. A nested archive
// can request later headers, while ordinary files stop at the first 512 bytes.
function* checkZipPrefix(read: ScanRead, method: number, size: number, compressed: number, budget: InspectionBudget, depth: number): Scan {
  if (!size && !compressed && method === 0) return
  if (!compressed || (method === 0 && size !== compressed)) invalidArchive()
  if (method === 0) {
    yield* inspectContent('', read, size, budget, depth)
    return
  }
  const limit = Math.min(size, prefixLength)
  if (method === 93 && size <= prefixLength && compressed <= 16 * 1024) {
    const bytes = yield* read(0, compressed)
    let prefix: Buffer
    try { prefix = zstdDecompressSync(bytes, { ...zstdOptions, maxOutputLength: prefixLength }) }
    catch { unsupportedArchive() }
    chargeExpansion(budget, prefix.length)
    if (prefix.length !== size) unsupportedArchive()
    rejectGitBundle(prefix)
    if (nestedArchive(prefix)) yield* inspectContent('', memoryRead(prefix), size, budget, depth)
    return
  }
  if (method === 8 || method === 93) {
    yield* withInflated(read, compressed, method, budget, function* (next) {
      const prefix = yield* next(0, prefixLength)
      if (prefix.length !== limit) unsupportedArchive()
      rejectGitBundle(prefix)
      if (validTarHeader(prefix)) yield* checkTarArchive(next, prefix, budget)
    })
    return
  }
  if (method !== 12 && method !== 14) unsupportedArchive()
  // A BZIP2 inverse transform needs the complete first block even for a
  // one-byte prefix. Grow the input only if the decoder actually needs it.
  const moreInput = Symbol()
  let input: Buffer = Buffer.alloc(0), decoded: Buffer = Buffer.alloc(0)
  const get: ArchiveRead = (offset, length) => {
    if (offset + length > compressed) unsupportedArchive()
    if (offset + length > input.length) throw moreInput
    return input.subarray(offset, offset + length)
  }
  const unpack: ScanRead = function* (offset, length) {
    const end = offset + length
    if (end > size) invalidArchive()
    if (!input.length || end > decoded.length) {
      const wanted = Math.min(size, Math.max(end, decoded.length * 2))
      checkExpansion(budget, wanted)
      for (;;) {
        checkDeadline(budget)
        try {
          decoded = yield* (method === 12 ? bzipPrefix : lzmaPrefix)(get, compressed, wanted, budget)
          break
        } catch (error) {
          if (error !== moreInput) throw error
          const next = Math.min(compressed, Math.max(16 * 1024, input.length * 2))
          if (next > 512 * 1024 * 1024) invalidArchive()
          input = yield* read(0, next)
        }
      }
      chargeExpansion(budget, decoded.length)
      if (decoded.length !== wanted) unsupportedArchive()
      yield null
    }
    return decoded.subarray(offset, end)
  }
  const prefix = yield* unpack(0, limit)
  rejectGitBundle(prefix)
  if (nestedArchive(prefix)) yield* inspectContent('', unpack, size, budget, depth)
}

function* checkZipArchive(read: ScanRead, size: number, budget: InspectionBudget, depth: number): Scan {
  const { start, count, limit } = yield* zipDirectory(read, size)
  let cursor = start, unsupported = false
  for (let i = 0; i < count; i++) {
    checkDeadline(budget)
    const central = yield* read(cursor, 46)
    if (central.readUInt32LE(0) !== 0x02014b50) invalidArchive()
    const fields = central.readUInt16LE(28) + central.readUInt16LE(30)
    const data = zipFields(central, yield* read(cursor + 46, fields), true)
    cursor += 46 + fields + central.readUInt16LE(32)
    if (cursor > limit || data.offset + 30 > start) invalidArchive()
    const local = yield* read(data.offset, 30), flags = central.readUInt16LE(8), method = central.readUInt16LE(10)
    if (local.readUInt32LE(0) !== 0x04034b50 ||
        flags !== local.readUInt16LE(6) || method !== local.readUInt16LE(8)) invalidArchive()
    const localFields = local.readUInt16LE(26) + local.readUInt16LE(28)
    const entry = zipFields(local, yield* read(data.offset + 30, localFields), false)
    const body = data.offset + 30 + localFields
    if (!entry.name.equals(data.name) || body + data.compressed > start ||
        (!(flags & 8) && (entry.size !== data.size || entry.compressed !== data.compressed))) invalidArchive()
    if (!(flags & 1) && (method === 0 || method === 8 || method === 12 || method === 14 || method === 93)) {
      yield* checkZipPrefix(function* (offset, length) {
        if (offset < 0 || !Number.isSafeInteger(offset + length) || offset + length > data.compressed) invalidArchive()
        return yield* read(body + offset, length)
      }, method, data.size, data.compressed, budget, depth + 1)
    } else {
      // Continue checking names so a later repository path cannot be masked.
      unsupported = true
    }
  }
  if (cursor !== limit) invalidArchive()
  if (unsupported) unsupportedArchive()
}

function tarField(block: Buffer, start: number, length: number) {
  return block.toString('utf8', start, start + length).split('\0', 1)[0]!
}
function validTarHeader(header: Buffer) {
  if (header.length !== 512 || header.toString('latin1', 257, 262) !== 'ustar') return false
  const checksum = header.toString('latin1', 148, 156).replace(/[\0 ]+$/, '').trimStart()
  if (!/^[0-7]+$/.test(checksum)) return false
  let unsigned = 0, signed = 0
  for (let i = 0; i < header.length; i++) {
    const byte = i >= 148 && i < 156 ? 32 : header[i]!
    unsigned += byte
    signed += byte >= 128 ? byte - 256 : byte
  }
  const expected = parseInt(checksum, 8)
  return expected === unsigned || expected === signed
}
function tarSize(header: Buffer) {
  if (header[124] === 0x80) {
    // Positive GNU base-256 size for members above the octal limit.
    if (header.readUIntBE(125, 3)) invalidArchive()
    const size = Number(header.readBigUInt64BE(128))
    if (!Number.isSafeInteger(size)) invalidArchive()
    return size
  }
  const field = tarField(header, 124, 12).trim()
  if (!/^[0-7]+$/.test(field)) invalidArchive()
  return parseInt(field, 8)
}
function paxSize(data: Buffer, previous: number | undefined) {
  for (let i = 0; i < data.length;) {
    const space = data.indexOf(32, i)
    if (space < 0 || space - i > 10) invalidArchive()
    const length = data.toString('latin1', i, space)
    const next = i + Number(length)
    if (!/^\d+$/.test(length) || next <= space + 1 || next > data.length || data[next - 1] !== 10) invalidArchive()
    const record = data.toString('utf8', space + 1, next - 1)
    if (/^(?:path|linkpath|GNU\.sparse\.name)=/.test(record)) rejectRepositoryPayload(record.slice(record.indexOf('=') + 1))
    if (record.startsWith('size=')) {
      const value = record.slice(5)
      if (value && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) invalidArchive()
      previous = value ? Number(value) : undefined
    }
    i = next
  }
  return previous
}

function* checkTarArchive(read: ScanRead, first: Buffer, budget: InspectionBudget): Scan {
  let offset = 0, count = 0, globalSize: number | undefined, localSize: number | undefined
  for (;;) {
    checkDeadline(budget)
    const header = offset ? yield* read(offset, 512) : first
    if (!header.length) {
      if (localSize !== undefined) invalidArchive()
      return
    }
    if (header.length !== 512 || ++count > maxEntries) invalidArchive()
    offset += 512
    if (header.every(byte => byte === 0)) continue
    if (!validTarHeader(header)) invalidArchive()
    const type = header.toString('latin1', 156, 157)
    const metadata = ['L', 'K', 'x', 'g'].includes(type)
    // Extended headers use their own physical length. A local override survives
    // intervening metadata, then expires immediately after the next real member.
    const bytes = metadata ? tarSize(header) : localSize ?? globalSize ?? tarSize(header)
    const next = offset + Math.ceil(bytes / 512) * 512
    if (!Number.isSafeInteger(next)) invalidArchive()
    const prefix = header[262] === 0 ? tarField(header, 345, 155) : ''
    rejectRepositoryPayload(prefix + '/' + tarField(header, 0, 100))
    if (type === '1' || type === '2') rejectRepositoryPayload(tarField(header, 157, 100))
    if (metadata) {
      if (bytes > maxMetadata) invalidArchive()
      const data = yield* read(offset, bytes)
      if (data.length !== bytes) invalidArchive()
      if (type === 'L' || type === 'K') rejectRepositoryPayload(tarField(data, 0, bytes))
      else if (type === 'g') globalSize = paxSize(data, globalSize)
      else localSize = paxSize(data, localSize)
    } else {
      localSize = undefined
      if (bytes) rejectGitBundle(yield* read(offset, Math.min(bytes, 64)))
    }
    offset = next
  }
}

function memoryRead(buffer: Buffer): ScanRead {
  return function* (offset, length) {
    if (offset < 0 || offset + length > buffer.length) invalidArchive()
    return buffer.subarray(offset, offset + length)
  }
}

function zipMagic(head: Buffer) {
  return head.length >= 4 && [0x04034b50, 0x06054b50, 0x06064b50].includes(head.readUInt32LE(0))
}
function nestedArchive(head: Buffer) {
  return validTarHeader(head) || zipMagic(head) || (head[0] === 0x1f && head[1] === 0x8b)
}
function* inspectContent(path: string, read: ScanRead, size: number, budget: InspectionBudget, depth = 0): Scan {
  checkDeadline(budget)
  if (depth > 16) throw new Error('压缩包嵌套层数过多，请解压后分批提交。')
  rejectRepositoryPayload(path)
  const head = yield* read(0, Math.min(size, prefixLength))
  rejectGitBundle(head)
  const tar = /\.(?:tar|tgz|tar\.gz)$/i.test(path)
  if (head[0] === 0x1f && head[1] === 0x8b) {
    yield* withInflated(read, size, false, budget, function* (next) {
      const first = yield* next(0, 512)
      rejectGitBundle(first)
      if (validTarHeader(first) || tar) {
        if (!first.length) invalidArchive()
        yield* checkTarArchive(next, first, budget)
      }
    })
  } else if (validTarHeader(head) || tar) {
    if (!size || size % 512) invalidArchive()
    yield* checkTarArchive(function* (offset, length) {
      if (offset === size) return Buffer.alloc(0)
      return yield* read(offset, length)
    }, head, budget)
  } else if (/\.zip$/i.test(path) || zipMagic(head)) {
    yield* checkZipArchive(read, size, budget, depth)
  }
}

const noBytes = Buffer.alloc(0)
function validateArtifactPurpose(path: string, source: Buffer | number, size: number, budget = inspectionBudget()) {
  const scan = inspectContent(path, requestRange, size, budget)
  let bytes: Buffer = noBytes
  try {
    for (;;) {
      const step = scan.next(bytes)
      if (step.done) return
      if (!step.value) { bytes = noBytes; continue }
      const { offset, length } = step.value
      if (offset < 0 || !Number.isSafeInteger(offset + length) || offset + length > size) invalidArchive()
      bytes = typeof source === 'number' ? exactRead(source, offset, length) : source.subarray(offset, offset + length)
    }
  } finally { scan.return() }
}

async function readRange(file: fs.FileHandle, offset: number, length: number, budget: TimeBudget) {
  const buffer = Buffer.allocUnsafe(length)
  for (let pos = 0; pos < length;) {
    checkDeadline(budget)
    const { bytesRead } = await file.read(buffer, pos, Math.min(chunkSize, length - pos), offset + pos)
    if (!bytesRead) throw new Error('Artifact changed during capture')
    pos += bytesRead
  }
  return buffer
}

async function inspectStaged(path: string, file: fs.FileHandle, size: number, budget: InspectionBudget) {
  const scan = inspectContent(path, requestRange, size, budget)
  // ZIP walks the local headers and central directory in parallel. Keep two
  // windows so large directories don't require a separate disk read per field.
  const windows: { offset: number; bytes: Buffer }[] = []
  let bytes: Buffer = noBytes, lastYield = performance.now()
  try {
    for (;;) {
      const step = scan.next(bytes)
      if (step.done) return
      if (performance.now() - lastYield >= 5) {
        await yieldToLoop()
        lastYield = performance.now()
        checkDeadline(budget)
      }
      if (!step.value) { bytes = noBytes; continue }
      const { offset, length } = step.value
      if (offset < 0 || !Number.isSafeInteger(offset + length) || offset + length > size) invalidArchive()
      if (length > chunkSize) {
        bytes = await readRange(file, offset, length, budget)
        continue
      }
      let window = windows.find(w => offset >= w.offset && offset + length <= w.offset + w.bytes.length)
      if (!window) {
        window = { offset, bytes: await readRange(file, offset, Math.min(chunkSize, size - offset), budget) }
        windows.unshift(window)
        if (windows.length > 2) windows.pop()
      }
      bytes = window.bytes.subarray(offset - window.offset, offset - window.offset + length)
    }
  } finally { scan.return() }
}

type RegistrationInput = {
  ticketId: string
  artifacts: ArtifactInput[]
  research?: ResearchSource
  expectedDigest?: string
  identity?: string
}
type RegistrationArgs = [ticketId: string, artifacts: ArtifactInput[], research?: ResearchSource, expectedDigest?: string, identity?: string]
type StagedRegistration = { commit(): ReturnType<TaskFiles['register']>; discard(): void }
type CapturedOutput = Pick<ArtifactReference, 'version'>

/** Hash the same canonical manifest for preparation, publication and later verification. */
function outputBundle(entries: readonly CapturedOutput[]): string {
  const manifest = entries.map(({ version: { path, sha256, size } }) => ({ path, sha256, size }))
  return createHash('sha256').update(JSON.stringify(manifest.sort((a, b) => a.path.localeCompare(b.path)))).digest('hex')
}

function abortRegistration(error: unknown, discard: () => void): never {
  try { discard() }
  catch (cause) { throw new AggregateError([error, cause], '交付失败，部分文件或复用证明仍需检查。') }
  throw error
}

function registrationArgs(args: RegistrationArgs | [RegistrationInput]): RegistrationArgs {
  if (args.length !== 1) return args
  const { ticketId, artifacts, research, expectedDigest, identity } = args[0]
  return [ticketId, artifacts, research, expectedDigest, identity]
}

async function ensureDirectory(root: string, directory: string) {
  if (!within(root, directory)) throw new Error('Artifact storage escaped its managed root')
  let current = root
  for (const part of ['', ...relative(root, directory).split(sep).filter(Boolean)]) {
    current = join(current, part)
    await fs.mkdir(current, { recursive: true, mode: 0o700 })
    if (relative(current, await fs.realpath(current)) !== '') throw new Error('Artifact storage path was replaced or linked')
  }
}

async function hashFile(file: fs.FileHandle, size: number, budget: TimeBudget, copy?: fs.FileHandle) {
  const hash = createHash('sha256'), block = Buffer.allocUnsafe(Math.min(chunkSize, size))
  for (let offset = 0, chunks = 0; offset < size;) {
    checkDeadline(budget)
    const { bytesRead } = await file.read(block, 0, Math.min(size - offset, block.length), offset)
    if (!bytesRead) throw new Error('Artifact changed during capture')
    hash.update(block.subarray(0, bytesRead))
    if (copy) for (let pos = 0; pos < bytesRead;) {
      const { bytesWritten } = await copy.write(block, pos, bytesRead - pos, offset + pos)
      if (!bytesWritten) throw new Error('Incomplete artifact snapshot')
      pos += bytesWritten
    }
    offset += bytesRead
    if (++chunks % 8 === 0) await yieldToLoop()
  }
  checkDeadline(budget)
  return hash.digest('hex')
}

async function checkedFile(path: string, descriptor: fs.FileHandle) {
  const state = await descriptor.stat({ bigint: true })
  if (!state.isFile() || !Number.isSafeInteger(Number(state.size)) ||
      relative(path, await fs.realpath(path)) !== '' || fileStamp(await fs.lstat(path, { bigint: true })) !== fileStamp(state))
    throw new Error('Artifact changed during capture')
  return state
}

function assertCurrent({ file, stamp }: SnapshotSource) {
  const current = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!current?.isFile() || fileStamp(current) !== stamp || relative(file, realpathSync.native(file)) !== '')
    throw new Error('Artifact changed during capture')
}

type StagedSnapshot = {
  version: VersionedArtifact['version']
  item: ArtifactInput
  externalSourceExport: boolean
  temporary?: SnapshotSource
  existing?: SnapshotSource
  destination?: string
}

/** Keeps task files and deliverables bound to the authoritative Core execution directory. */
export class TaskFiles {
  private readonly file: string
  private readonly root: string
  private readonly index: FileIndex
  private readonly versionsRoot: string
  /** Bound the metadata cache; file descriptors and artifact contents are never retained. */
  private readonly verifiedVersions = new Map<string, string>()
  private readonly registration: (ticketId: string, assignmentId: string | undefined, bundle: string,
    entries: readonly CapturedOutput[]) => { verify(): void; discard(): void }
  constructor(stateDir: string, workspace: string, private readonly options: TaskFilesOptions = {}) {
    const { instanceId, materialGrants, verifyHostAttestedConstraints: verify, mustNotTouch, constraintsRequired } = options
    const grantVerifier = materialGrants?.verifyHostAttestedConstraints
    const discardProof = options.discardReuseProof?.bind(options) ?? materialGrants?.discardReuseProof?.bind(materialGrants)
    this.registration = (ticketId, assignmentId, bundle, entries) => {
      const binding = instanceId && assignmentId ? { instanceId, ticketId, assignmentId } : undefined
      const candidate = binding && { ...binding, bundle,
        outputs: entries.map(({ version }) => ({ ...binding, version: { ...version, bundle } })) }
      let attempted = false
      return {
        verify: () => {
          // Configuration changes while staging must never remove the authority that accepted the attempt.
          if (options.instanceId !== instanceId || options.materialGrants !== materialGrants ||
              options.verifyHostAttestedConstraints !== verify || materialGrants?.verifyHostAttestedConstraints !== grantVerifier ||
              options.mustNotTouch !== mustNotTouch || options.constraintsRequired !== constraintsRequired) throw materialBlocked()
          if (!verify && !grantVerifier && !mustNotTouch && !constraintsRequired) return
          if (!candidate) throw materialBlocked()
          attempted = true
          verifyHostAttestedConstraints(options, { ...candidate, stage: 'registration' })
        },
        discard: () => {
          if (!attempted || !candidate || !discardProof) return
          // Re-staging identical bytes must not revoke a previously committed delivery.
          if (this.record(ticketId)?.versions?.some(v => v.assignmentId === assignmentId && v.version.bundle === bundle)) return
          synchronousPolicy(discardProof(candidate))
          attempted = false
        },
      }
    }
    this.file = join(stateDir, 'task-files.json')
    this.root = realpathSync.native(workspace)
    this.versionsRoot = join(realpathSync.native(stateDir), 'task-artifact-versions')
    this.index = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as FileIndex : { version: 1, tasks: {} }
    if (this.index.version !== 1 || !this.index.tasks || Array.isArray(this.index.tasks)) throw new Error('Invalid task file index')
    for (const [id, task] of Object.entries(this.index.tasks)) this.validate(id, task)
    // A process can stop between committing the report and replacing the HTTP index.
    for (const name of options.store?.keys(pendingPublication) ?? []) this.flush(name.slice(pendingPublication.prefix.length))
  }
  private validate(id: string, task: TaskRecord): void {
    if (!task || !isAbsolute(task.workspace) || !this.authorized(id, existsSync(task.workspace) ? realpathSync.native(task.workspace) : resolve(task.workspace)) || !Array.isArray(task.artifacts)) throw new Error('Invalid task workspace binding')
    z.array(ArtifactSchema).parse(task.artifacts)
    for (const artifact of task.versions ?? []) {
      ArtifactVersionSchema.parse(artifact.version)
      if (artifact.path !== artifact.version.path || !artifact.assignmentId || this.options.assignmentExists?.(id, artifact.assignmentId) === false) throw new Error('Invalid artifact assignment binding')
    }
    const current = task.currentBundle
    if (current && task.artifacts.some(item => !task.versions?.some(version => version.path === item.path
      && version.assignmentId === current.assignmentId && version.version.bundle === current.bundle)))
      throw new Error('Invalid current artifact bundle')
  }
  /** Reads inside report validation must see their own provisional versions. SQLite rollback removes that view. */
  private record(ticketId: string): TaskRecord | undefined {
    return this.options.store?.get(pendingPublication(ticketId)) ?? this.index.tasks[ticketId]
  }
  /** The recipient is authenticated separately from the original producer, including for stopped producers. */
  resolveArtifactVersion(consumer: MaterialConsumer, artifact: ArtifactReference): FinalizedArtifact {
    const access = this.options.materialGrants
    if (!access || this.options.instanceId && this.options.instanceId !== consumer.receiver) throw unavailableVersion()
    return resolveArtifactVersion(access, consumer, artifact)
  }
  listFinalizedArtifacts(consumer: MaterialConsumer): FinalizedArtifact[] {
    const access = this.options.materialGrants
    if (!access || this.options.instanceId && this.options.instanceId !== consumer.receiver) throw unavailableVersion()
    return listFinalizedArtifacts(access, consumer)
  }
  /** Acceptance uses the committed report's exact bundle. Provisional versions and older assignments cannot substitute. */
  verificationOutputs({ instanceId, ticketId, assignmentId }: Producer): ArtifactReference[] {
    if (this.options.instanceId && this.options.instanceId !== instanceId || this.options.store?.get(pendingPublication(ticketId)))
      throw materialBlocked()
    const task = this.index.tasks[ticketId]
    if (!task?.currentBundle || task.currentBundle.assignmentId !== assignmentId) return []
    try {
      this.validate(ticketId, task)
      const { bundle } = task.currentBundle
      const versions = task.versions?.filter(row => row.assignmentId === assignmentId && row.version.bundle === bundle) ?? []
      const paths = new Set(versions.map(row => row.path))
      if (versions.length !== task.artifacts.length || paths.size !== versions.length ||
          new Set(task.artifacts.map(item => item.path)).size !== paths.size ||
          !task.artifacts.every(item => paths.has(item.path))) throw materialBlocked()
      if (outputBundle(versions) !== bundle) throw materialBlocked()
      return versions.map(row => {
        if (row.externalSourceExport) throw materialBlocked()
        const stamp = lstatSync(this.versionFile(ticketId, row), { bigint: true })
        if (stamp.nlink !== 1n || (stamp.mode & 0o222n)) throw materialBlocked()
        this.versionRange(ticketId, row, 0, 0)
        return exactReference({ instanceId, ticketId, assignmentId, version: row.version })
      })
    } catch { throw materialBlocked() }
  }
  private publish(ticketId: string, updated: TaskRecord): void {
    this.save({ ...this.index, tasks: { ...this.index.tasks, [ticketId]: updated } })
    this.index.tasks[ticketId] = updated
  }
  private flush(ticketId: string): void {
    const store = this.options.store, pending = store?.get(pendingPublication(ticketId))
    if (!store || !pending) return
    this.validate(ticketId, pending)
    this.publish(ticketId, pending)
    store.delete(pendingPublication(ticketId))
  }
  private authorized(ticketId: string, directory: string): boolean {
    const execution = this.options.executionDirectory?.(ticketId)
    if (this.options.executionDirectory) {
      if (!execution || !isAbsolute(execution)) return false
      const expected = existsSync(execution) ? realpathSync.native(execution) : resolve(execution)
      return relative(expected, directory) === ''
    }
    return within(this.root, directory)
  }
  /** Bind artifacts to the original executor's actual directory without reallocating or moving task files. */
  bind(ticketId: string, actualDirectory: string): string {
    if (!isAbsolute(actualDirectory)) throw new Error('Task directory must be absolute')
    const canonical = realpathSync.native(actualDirectory)
    if (!statSync(canonical).isDirectory() || !this.authorized(ticketId, canonical)) throw new Error('Task directory has no matching execution binding')
    const old = this.index.tasks[ticketId]
    if (old && relative(realpathSync.native(old.workspace), canonical) !== '') throw new Error('Existing task directory cannot be rebound')
    if (!old) { this.index.tasks[ticketId] = { workspace: canonical, artifacts: [] }; this.save() }
    return canonical
  }
  private save(index = this.index): void {
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(index), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temporary, this.file)
    } finally { rmSync(temporary, { force: true }) }
  }
  /** Existing assignments retain their original directory; they are never silently moved. */
  preserveLegacy(ids: string[]): void {
    let changed = false
    for (const id of ids) if (!Object.hasOwn(this.index.tasks, id)) {
      this.index.tasks[id] = { workspace: this.root, artifacts: [] }; changed = true
    }
    if (changed) this.save()
  }
  directory(ticketId: string): string {
    const old = this.index.tasks[ticketId]
    if (old) {
      const canonical = realpathSync.native(old.workspace)
      if (!this.authorized(ticketId, canonical)) throw new Error('Task directory escaped its execution binding')
      return canonical
    }
    if (this.options.executionDirectory) {
      const actual = this.options.executionDirectory(ticketId)
      if (!actual) throw new Error('Task has no execution directory')
      return this.bind(ticketId, actual)
    }
    const tasks = join(this.root, 'tasks')
    mkdirSync(tasks, { recursive: true })
    if (!within(this.root, realpathSync.native(tasks))) throw new Error('Task directory escaped organization workspace')
    const path = join(tasks, createHash('sha256').update(ticketId).digest('hex').slice(0, 32))
    mkdirSync(path, { recursive: true })
    const canonical = realpathSync.native(path)
    if (!within(this.root, canonical)) throw new Error('Task directory escaped organization workspace')
    this.index.tasks[ticketId] = { workspace: canonical, artifacts: [] }; this.save()
    return canonical
  }
  researchCandidate(ticketId: string, raw: ArtifactInput[], snapshot: ResearchSource, identity?: string): Buffer {
    this.verifyResearch(ticketId, snapshot, false)
    if (raw.length !== 1 || raw[0]?.path !== 'rsi-metrics.mjs')
      throw new Error('Research requires one separate root rsi-metrics.mjs candidate')
    return this.readResearchCandidate(join(this.directory(ticketId), raw[0].path), snapshot, 1n, identity)
  }
  private repairPaths(ticketId: string, assignmentId: string, snapshot: ResearchSource, operationId: string) {
    if (this.options.assignmentId?.(ticketId) !== assignmentId) throw new Error('Research assignment changed')
    this.verifyResearch(ticketId, snapshot, false)
    const file = join(this.directory(ticketId), 'rsi-metrics.mjs')
    const stage = file + '.' + z.uuid().parse(operationId) + '.tmp'
    return { file, stage, backup: stage + '.rejected' }
  }
  /** Both names must survive until the owner durably records which inode won. */
  applyResearchRepair(ticketId: string, assignmentId: string, snapshot: ResearchSource, repair: ResearchRepair, operationId: string): void {
    const path = 'rsi-metrics.mjs'
    const { file, stage, backup } = this.repairPaths(ticketId, assignmentId, snapshot, operationId)
    const base = this.researchCandidate(ticketId, [{path}], snapshot)
    const text = base.toString('utf8')
    const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
    if (digest(base) !== repair.baseDigest || !repair.from || !text.includes(repair.from)
      || text.indexOf(repair.from) !== text.lastIndexOf(repair.from)) throw new Error('Research repair base changed')
    const updated = text.replace(repair.from, () => repair.to)
    if (updated === text || digest(updated) !== repair.candidateDigest) throw new Error('Research repair digest mismatch')
    writeFileSync(stage, updated, { flag: 'wx', mode: 0o600, flush: true })
    if (this.repairPaths(ticketId, assignmentId, snapshot, operationId).file !== file ||
      lstatSync(backup, {throwIfNoEntry:false}) || !this.researchCandidate(ticketId, [{path}], snapshot).equals(base))
      throw new Error('Research repair target changed')
    renameSync(file, backup)
    if (!this.readResearchCandidate(backup, snapshot).equals(base)) throw new Error('Research repair target changed')
    linkSync(stage, file)
  }
  recoverResearchRepair(ticketId: string, assignmentId: string, snapshot: ResearchSource, repair: ResearchRepair,
    operationId: string, committedIdentity?: string): {state:'applied'; identity:string} | {state:'restored' | 'unconfirmed'} {
    const { file, stage, backup } = this.repairPaths(ticketId, assignmentId, snapshot, operationId)
    const stat = (path: string) => lstatSync(path, { bigint:true, throwIfNoEntry:false })
    const live = stat(file), next = stat(stage), old = stat(backup)
    const same = (a?: BigIntStats, b?: BigIntStats) => !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.ino !== 0n
    const conflict = () => new Error('Research repair conflict. Preserve candidate and recovery files for ' + operationId)
    const verify = (path: string, digest: string, links = 1n) => {
      const bytes = this.readResearchCandidate(path, snapshot, links)
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw conflict()
      return bytes.toString('utf8')
    }
    if (committedIdentity !== undefined || same(live, next)) {
      // Committed cleanup always removes the stage first. A missing backup while
      // the stage still exists cannot have been caused by our own recovery.
      if (!live || (next && (!old || !same(live, next)))) throw conflict()
      const identity = repairIdentity(live)
      if (committedIdentity !== undefined && committedIdentity !== identity) throw conflict()
      const content = verify(file, repair.candidateDigest, next ? 2n : 1n)
      if (!repair.to || !content.includes(repair.to) || content.indexOf(repair.to) !== content.lastIndexOf(repair.to) ||
        createHash('sha256').update(content.replace(repair.to, () => repair.from)).digest('hex') !== repair.baseDigest)
        throw conflict()
      if (next) verify(stage, repair.candidateDigest, 2n)
      if (old) verify(backup, repair.baseDigest)
      if (committedIdentity) {
        if (next) rmSync(stage)
        verify(file, repair.candidateDigest)
        if (repairIdentity(lstatSync(file,{bigint:true})) !== identity) throw conflict()
        if (old) rmSync(backup)
      }
      return {state:'applied',identity}
    }
    if (next) verify(stage, repair.candidateDigest)
    if (old) {
      if (live && !same(live, old)) throw conflict()
      verify(backup, repair.baseDigest, live ? 2n : 1n)
      if (!live) linkSync(backup, file)
      verify(file, repair.baseDigest, 2n)
      if (!same(stat(file), stat(backup))) throw conflict()
      rmSync(backup)
    } else if (!next) {
      // An attempt may have failed before creating any file. Never attribute a manual replacement.
      if (!live) throw conflict()
      const bytes = this.readResearchCandidate(file, snapshot)
      if (createHash('sha256').update(bytes).digest('hex') !== repair.baseDigest) return {state:'unconfirmed'}
    }
    verify(file, repair.baseDigest)
    if (next) rmSync(stage)
    return {state:'restored'}
  }
  /** Prepare immutable bytes before the report owner opens its write transaction. */
  async stageRegistration(...args: RegistrationArgs): Promise<StagedRegistration>
  async stageRegistration(input: Parameters<TaskFiles['register']>[0]): Promise<StagedRegistration>
  async stageRegistration(...args: RegistrationArgs | [RegistrationInput]): Promise<StagedRegistration> {
    const budget = inspectionBudget(), store = this.options.store
    if (store?.db.isTransaction) throw new Error('Prepare artifact registration before opening the write transaction')
    const [ticketId, raw, research, expectedDigest, identity] = registrationArgs(args)
    const artifacts = z.array(ArtifactSchema).parse(raw)
    const assignmentId = this.options.assignmentId?.(ticketId)
    if (this.options.assignmentId && !assignmentId) throw new Error('Artifact has no current execution assignment')
    const execution = this.options.executionDirectory?.(ticketId)
    if (this.options.executionDirectory && (!execution || !isAbsolute(execution))) throw new Error('Task has no execution directory')
    const known = this.record(ticketId)?.workspace
    const directory = known ?? execution ?? join(this.root, 'tasks', createHash('sha256').update(ticketId).digest('hex').slice(0, 32))
    if (!known && !execution) await ensureDirectory(this.root, directory)
    const workspace = await fs.realpath(directory)
    if (execution ? relative(workspace, await fs.realpath(execution)) !== '' : !within(this.root, workspace))
      throw new Error('Task directory escaped its execution binding')
    const sources: SnapshotSource[] = [], staged: StagedSnapshot[] = []
    const pending = new Set<string>(), installed = new Map<string, string>()
    let state: 'prepared' | 'committing' | 'committed' | 'discarded' = 'prepared'
    let discardProof: (() => void) | undefined
    const removeFiles = () => {
      for (const file of pending) {
        if (relative(this.versionsRoot, realpathSync.native(this.versionsRoot)) === '') rmSync(file, { force: true })
        pending.delete(file)
      }
      // A rolled-back savepoint never runs its afterCommit callbacks. Remove
      // only links created here, never a pre-existing or replaced snapshot.
      for (const [file, stamp] of installed) {
        const current = lstatSync(file, { bigint: true, throwIfNoEntry: false })
        if (current && fileStamp(current) === stamp && relative(file, realpathSync.native(file)) === '' &&
            !this.record(ticketId)?.versions?.some(v => this.versionFile(ticketId, v) === file)) {
          rmSync(file, { force: true })
          this.verifiedVersions.delete(file)
        }
        installed.delete(file)
      }
    }
    const discard = () => {
      if (state === 'committed') return
      state = 'discarded'
      try { removeFiles() } finally { discardProof?.() }
    }
    try {
      if (research) {
        if (!execution || relative(execution, workspace) !== '' || (await fs.lstat(execution)).isSymbolicLink())
          throw new Error('Research requires the original unlinked execution directory')
        if (artifacts.length !== 1 || artifacts[0]!.path !== 'rsi-metrics.mjs')
          throw new Error('Research requires one separate root rsi-metrics.mjs candidate')
        for (const input of ResearchSourceSchema.parse(research).files) {
          const file = join(workspace, 'rsi-source', input.path), handle = await fs.open(file, 'r')
          try {
            const stat = await checkedFile(file, handle)
            if (stat.nlink !== 1n || stat.size !== BigInt(Buffer.byteLength(input.content)) ||
                !(await readRange(handle, 0, Number(stat.size), budget)).equals(Buffer.from(input.content)))
              throw new Error('Research input changed or linked')
            sources.push({ file, stamp: fileStamp(stat) })
          } finally { await handle.close() }
        }
      }
      if (assignmentId) await ensureDirectory(this.versionsRoot, this.versionsRoot)
      for (const requested of artifacts) {
        checkDeadline(budget)
        if (isAbsolute(requested.path) || /[\0:\\]/.test(requested.path)) throw new Error('Deliverable path must be relative to this task directory')
        if (!this.options.authorizeSourceExport) rejectRepositoryPayload(requested.path)
        const file = await fs.realpath(resolve(workspace, requested.path))
        if (!within(workspace, file)) throw new Error('Deliverable must be a file inside this task directory')
        const item = { ...requested, path: relative(workspace, file).split(sep).join('/') }
        const source = await fs.open(file, 'r')
        let copy: fs.FileHandle | undefined
        try {
          const stat = await checkedFile(file, source), size = Number(stat.size), stamp = fileStamp(stat)
          if (research) {
            if (file !== join(workspace, requested.path) || stat.nlink !== 1n || size < 1 || size > 128 * 1024 ||
                (identity !== undefined && repairIdentity(stat) !== identity)) throw new Error('Research candidate identity conflict')
            const data = await readRange(source, 0, size, budget)
            if (data.includes(0) || !isUtf8(data) || research.files.some(input => data.equals(Buffer.from(input.content))))
              throw new Error('Research candidate must be changed UTF-8 source')
          }
          const temp = join(this.versionsRoot, randomUUID() + '.tmp')
          if (assignmentId) {
            copy = await fs.open(temp, 'wx+', 0o600)
            pending.add(temp)
          }
          const sha256 = await hashFile(source, size, budget, copy)
          if (!staged.length && expectedDigest && sha256 !== expectedDigest) throw new Error('Research candidate changed after verification')
          const version = ArtifactVersionSchema.parse({ path: item.path, size, sha256 })
          const externalSourceExport = !!assignmentId && !research && item.path === requested.path &&
            this.options.authorizeSourceExport?.(Object.freeze({
              ticketId, runId: assignmentId, assignmentId, path: item.path, sha256, bytes: size,
            })) === true
          if (!externalSourceExport) {
            rejectRepositoryPayload(requested.path)
            await inspectStaged(item.path, copy ?? source, size, budget)
          }
          const candidate: StagedSnapshot = { item, version, externalSourceExport }
          if (copy && assignmentId) {
            await copy.chmod(0o400)
            await copy.sync()
            const stagedStat = await checkedFile(temp, copy)
            if (stagedStat.size !== stat.size || await hashFile(copy, size, budget) !== sha256)
              throw new Error('Artifact version digest changed')
            candidate.temporary = { file: temp, stamp: fileStamp(stagedStat) }
            const destination = this.versionFile(ticketId, { assignmentId, version })
            candidate.destination = destination
            await ensureDirectory(this.versionsRoot, resolve(destination, '..'))
            // A previous registration may own this immutable name. Check its
            // bytes now, never on the transaction path or by overwriting it.
            const existing = await fs.open(destination, 'r').catch(error => {
              if (error.code !== 'ENOENT') throw error
              return undefined
            })
            if (existing) {
              try {
                const prior = await checkedFile(destination, existing)
                if (prior.size !== stat.size || await hashFile(existing, size, budget) !== sha256)
                  throw new Error('Artifact version digest changed')
                candidate.existing = { file: destination, stamp: fileStamp(prior) }
              } finally { await existing.close() }
            }
          }
          if (await hashFile(source, size, budget) !== sha256 || fileStamp(await checkedFile(file, source)) !== stamp)
            throw new Error('Artifact changed during capture')
          sources.push({ file, stamp })
          staged.push(candidate)
        } finally {
          try { await copy?.close() } finally { await source.close() }
        }
      }
      if (!staged.length && expectedDigest) throw new Error('Research candidate changed after verification')
      const bundle = outputBundle(staged)
      const proof = this.registration(ticketId, assignmentId, bundle, staged)
      discardProof = proof.discard
      proof.verify()
      const verified = staged.map(row => row.item)
      checkDeadline(budget)
      const commit = () => {
        if (state !== 'prepared') throw new Error('Artifact registration already closed')
        // The caller can wait for Git or SQLite after staging. Time only the
        // work done by this commit, including rechecking the live grant.
        const commitBudget = timeBudget(5_000)
        state = 'committing'
        try {
          const task = this.record(ticketId) ?? { workspace, artifacts: [] }
          if (relative(task.workspace, workspace) !== '' || !this.authorized(ticketId, workspace) ||
              this.options.assignmentId?.(ticketId) !== assignmentId) throw new Error('Artifact assignment changed')
          for (const source of sources) {
            checkDeadline(commitBudget)
            assertCurrent(source)
          }
          for (const row of staged) {
            checkDeadline(commitBudget)
            if (row.temporary) assertCurrent(row.temporary)
            if (row.existing) assertCurrent(row.existing)
            if (row.destination && relative(resolve(row.destination, '..'), realpathSync.native(resolve(row.destination, '..'))) !== '')
              throw new Error('Artifact storage path was replaced or linked')
            if (row.externalSourceExport && (!assignmentId || this.options.authorizeSourceExport?.(Object.freeze({
              ticketId, runId: assignmentId, assignmentId, path: row.item.path, sha256: row.version.sha256, bytes: row.version.size,
            })) !== true)) throw new Error(repositoryHandoffError)
          }
          proof.verify()
          if (this.options.assignmentId?.(ticketId) !== assignmentId) throw new Error('Artifact assignment changed')
          const versions = [...task.versions ?? []]
          if (assignmentId) for (const row of staged) {
            checkDeadline(commitBudget)
            const target = row.destination!, temp = row.temporary!
            if (!row.existing && !installed.has(target)) {
              // Both names are in the private version store. A hard link gives
              // atomic no-replace publication, even against another publisher.
              linkSync(temp.file, target)
              installed.set(target, fileStamp(lstatSync(target, { bigint: true })))
            }
            rmSync(temp.file, { force: true })
            pending.delete(temp.file)
            if (installed.has(target)) installed.set(target, fileStamp(lstatSync(target, { bigint: true })))
            const version = { ...row.version, bundle }
            const artifact: VersionedArtifact = { ...row.item, version, assignmentId, ...(row.externalSourceExport && { externalSourceExport: true }) }
            const prior = versions.findIndex(entry => entry.assignmentId === assignmentId && JSON.stringify(entry.version) === JSON.stringify(version))
            if (prior < 0) versions.push(artifact)
            else if (row.externalSourceExport) versions[prior] = artifact
          }
          for (const source of sources) {
            checkDeadline(commitBudget)
            assertCurrent(source)
          }
          checkDeadline(commitBudget)
          const updated = { ...task, artifacts: verified, ...(assignmentId ? { versions, currentBundle: { assignmentId, bundle } } : {}) }
          if (store) {
            store.set(pendingPublication(ticketId), updated)
            store.afterCommit(() => { state = 'committed'; this.flush(ticketId) })
          } else {
            this.publish(ticketId, updated)
            state = 'committed'
          }
          return verified
        } catch (error) { return abortRegistration(error, discard) }
      }
      return { commit, discard }
    } catch (error) { return abortRegistration(error, discard) }
  }

  register(...args: RegistrationArgs): ArtifactInput[]
  register(input: RegistrationInput): ArtifactInput[]
  register(...args: RegistrationArgs | [RegistrationInput]): ArtifactInput[] {
    const [ticketId, raw, research, expectedDigest, identity] = registrationArgs(args)
    const budget = inspectionBudget()
    const workspace = this.directory(ticketId), artifacts = z.array(ArtifactSchema).parse(raw)
    if (research) {
      this.verifyResearch(ticketId, research, false)
      if (artifacts.length !== 1 || artifacts[0]?.path !== 'rsi-metrics.mjs')
        throw new Error('Research requires one separate root rsi-metrics.mjs candidate')
    }
    const verified = artifacts.map(item => {
      checkDeadline(budget)
      if (isAbsolute(item.path) || item.path.includes('\0') || item.path.includes(':') || item.path.includes('\\')) throw new Error('Deliverable path must be relative to this task directory')
      if (!this.options.authorizeSourceExport) rejectRepositoryPayload(item.path)
      const path = realpathSync.native(resolve(workspace, item.path))
      if (!within(workspace, path) || !statSync(path).isFile()) throw new Error('Deliverable must be a file inside this task directory')
      if (research && join(workspace, item.path) !== path) throw new Error('Research candidate was redirected')
      return { path: relative(workspace, path).split(sep).join('/'), ...(item.title ? { title: item.title } : {}) }
    })
    const assignmentId = this.options.assignmentId?.(ticketId)
    if (this.options.assignmentId && !assignmentId) throw new Error('Artifact has no current execution assignment')
    const captured = verified.map((item, index) => {
      checkDeadline(budget)
      const file = resolve(workspace, item.path)
      const source = research ? this.readResearchCandidate(file, research, 1n, identity) : openSync(file, 'r')
      try {
        const { size, stamp } = typeof source === 'number' ? sourceStamp(file, source)
          : { size: source.length, stamp: fileStamp(lstatSync(file, { bigint: true })) }
        const sha256 = typeof source !== 'number' ? createHash('sha256').update(source).digest('hex')
          : assignmentId || expectedDigest ? streamSnapshot(source, size, budget) : ''
        // The execution owner identifies each run by its assignment. Never
        // reuse an approval for another path, digest, run or ticket.
        const externalSourceExport = !!assignmentId && !research && artifacts[index]!.path === item.path &&
          this.options.authorizeSourceExport?.(Object.freeze({
            ticketId, runId: assignmentId, assignmentId, path: item.path, sha256, bytes: size,
          })) === true
        if (!externalSourceExport) {
          // A symlink must not hide a forbidden segment in either path.
          rejectRepositoryPayload(artifacts[index]!.path)
          validateArtifactPurpose(item.path, source, size, budget)
        }
        if (typeof source === 'number' && sourceStamp(file, source).stamp !== stamp) throw new Error('Artifact changed during capture')
        return { item, source: { file, stamp }, externalSourceExport, version: { path: item.path, sha256, size } }
      } finally { if (typeof source === 'number') closeSync(source) }
    })
    if (expectedDigest && captured[0]?.version.sha256 !== expectedDigest)
      throw new Error('Research candidate changed after verification')
    const bundle = outputBundle(captured)
    const proof = this.registration(ticketId, assignmentId, bundle, captured)
    try {
      proof.verify()
      if (this.options.assignmentId?.(ticketId) !== assignmentId) throw new Error('Artifact assignment changed')
      const task = this.record(ticketId)!, versions = [...task.versions ?? []]
      if (assignmentId) for (const { item, source, externalSourceExport, version: capturedVersion } of captured) {
        checkDeadline(budget)
        const version = ArtifactVersionSchema.parse({ ...capturedVersion, bundle })
        const artifact: VersionedArtifact = { ...item, assignmentId, version, ...(externalSourceExport && { externalSourceExport: true }) }
        this.publishVersion(ticketId, artifact, source, budget)
        const prior = versions.findIndex(entry => entry.assignmentId === assignmentId && JSON.stringify(entry.version) === JSON.stringify(version))
        if (prior < 0) versions.push(artifact)
        else if (externalSourceExport) versions[prior] = artifact
      }
      // Earlier members must still be the same files after publishing the last member.
      if (assignmentId && this.options.assignmentId?.(ticketId) !== assignmentId) throw new Error('Artifact assignment changed')
      for (const { source } of captured) {
        if (fileStamp(lstatSync(source.file, { bigint: true })) !== source.stamp) throw new Error('Artifact changed during capture')
      }
      checkDeadline(budget)
      const updated = { ...task, artifacts: verified, ...(assignmentId ? { versions, currentBundle: { assignmentId, bundle } } : {}) }
      const store = this.options.store
      if (store) {
        // Captured bytes alone confer no read grant. Only the committed report may expose their versions.
        store.set(pendingPublication(ticketId), updated)
        store.afterCommit(() => this.flush(ticketId))
      } else this.publish(ticketId, updated)
      return verified
    } catch (error) { return abortRegistration(error, proof.discard) }
  }
  private readResearchCandidate(file: string, snapshot: ResearchSource, links = 1n, identity?: string): Buffer {
    const state = lstatSync(file, { bigint: true })
    if (identity !== undefined && repairIdentity(state) !== identity) throw new Error('Research candidate identity conflict')
    if (!state.isFile() || state.nlink !== links || state.size < 1n || state.size > 128n * 1024n)
      throw new Error('Invalid research candidate size or link')
    const descriptor = openSync(file, 'r')
    try {
      const stamp = fileStamp(state)
      if (fileStamp(fstatSync(descriptor, { bigint: true })) !== stamp) throw new Error('Research candidate was replaced')
      const bytes = Buffer.alloc(Number(state.size))
      if (readSync(descriptor, bytes, 0, bytes.length, 0) !== bytes.length
        || fileStamp(lstatSync(file, { bigint: true })) !== stamp || relative(file, realpathSync.native(file)) !== '')
        throw new Error('Research candidate changed during capture')
      if (bytes.includes(0) || !isUtf8(bytes)
        || snapshot.files.some(input => bytes.equals(Buffer.from(input.content))))
        throw new Error('Research candidate must be changed UTF-8 source')
      return bytes
    } finally { closeSync(descriptor) }
  }
  private versionFile(ticketId: string, artifact: Pick<VersionedArtifact, 'assignmentId' | 'version'>): string {
    return join(this.versionsRoot, createHash('sha256').update(ticketId).digest('hex'),
      createHash('sha256').update(artifact.assignmentId).digest('hex'), artifact.version.sha256, artifact.version.path)
  }
  private secureDirectory(root: string, directory: string): void {
    if (!within(root, directory)) throw new Error('Artifact storage escaped its managed root')
    mkdirSync(root, { recursive: true })
    if (relative(resolve(root), realpathSync.native(root)) !== '') throw new Error('Artifact storage path was replaced or linked')
    let current = root
    for (const part of relative(root, directory).split(sep).filter(Boolean)) {
      current = join(current, part)
      mkdirSync(current, { recursive: true })
      if (relative(resolve(current), realpathSync.native(current)) !== '') throw new Error('Artifact storage path was replaced or linked')
    }
  }
  private publishedVersion(ticketId: string, file: string): boolean {
    // Another registration may have committed since this owner read its index.
    const saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as FileIndex : this.index
    return [this.record(ticketId), saved.tasks[ticketId]].some(task => task?.versions?.some(artifact => this.versionFile(ticketId, artifact) === file))
  }
  private publishVersion(ticketId: string, artifact: VersionedArtifact, source: SnapshotSource, budget: TimeBudget): void {
    const file = this.versionFile(ticketId, artifact)
    this.secureDirectory(this.versionsRoot, resolve(file, '..'))
    const verifyExisting = () => {
      try { this.versionRange(ticketId, artifact, 0, 0); return true }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'Artifact version digest changed' || this.publishedVersion(ticketId, file)) throw error
        return false
      }
    }
    if (existsSync(file) && verifyExisting()) return verifySnapshotSource(source, artifact.version, budget)
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      saveSnapshot(temporary, source, artifact.version, budget)
      chmodSync(temporary, 0o400)
      this.secureDirectory(this.versionsRoot, resolve(file, '..'))
      verifySnapshotSource(source, artifact.version, budget)
      try { linkSync(temporary, file) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (verifyExisting()) return
        // Replace only an unpublished legacy partial file, with no gap at the final path.
        // Windows needs the old read-only attribute cleared; change the verified descriptor.
        this.versionPath(file)
        const descriptor = openSync(file, 'r')
        try { this.versionState(file, descriptor); fchmodSync(descriptor, 0o600) }
        finally { closeSync(descriptor) }
        try { renameSync(temporary, file) }
        catch (replaceError) {
          if (existsSync(file) && verifyExisting()) return
          throw replaceError
        }
      }
      rmSync(temporary, { force: true })
      this.versionRange(ticketId, artifact, 0, 0)
    } finally { rmSync(temporary, { force: true }) }
  }
  private versionPath(file: string): void {
    const canonical = realpathSync.native(file)
    if (relative(resolve(file), canonical) !== '' || !within(this.versionsRoot, canonical)) throw new Error('Artifact storage path was replaced or linked')
  }
  private versionState(file: string, descriptor: number): BigIntStats {
    this.versionPath(file)
    const stat = fstatSync(descriptor, { bigint: true })
    if (!stat.isFile() || fileStamp(stat) !== fileStamp(statSync(file, { bigint: true }))) throw new Error('Artifact version digest changed')
    return stat
  }
  private versionRange(ticketId: string, artifact: Pick<VersionedArtifact, 'assignmentId' | 'version'>, offset: number, limit: number, verifiedStamp?: string, scoped = false): Buffer {
    // A cold read may verify the entire raw snapshot before returning a slice.
    // Each read has its own deadline, independent of archive inspection.
    const budget = timeBudget(15_000)
    const file = this.versionFile(ticketId, artifact)
    let descriptor: number | undefined
    try {
      this.versionPath(file); descriptor = openSync(file, 'r')
      const stat = this.versionState(file, descriptor), stamp = fileStamp(stat), size = artifact.version.size
      if (stat.size !== BigInt(size)) throw new Error('Artifact version digest changed')
      if (offset > size) throw new Error('Artifact offset is outside the registered version')
      if ((scoped || this.verifiedVersions.get(file) !== stamp) && verifiedStamp !== stamp) {
        const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(262144)
        for (let position = 0; position < size;) {
          const count = readSync(descriptor, buffer, 0, Math.min(buffer.length, size - position), position)
          if (!count) throw new Error('Artifact version digest changed')
          checkDeadline(budget)
          hash.update(buffer.subarray(0, count)); position += count
        }
        if (hash.digest('hex') !== artifact.version.sha256) throw new Error('Artifact version digest changed')
      }
      checkDeadline(budget)
      const length = Math.min(size - offset, limit)
      const bytes = Buffer.allocUnsafe(length)
      for (let position = 0; position < bytes.length;) {
        const count = readSync(descriptor, bytes, position, bytes.length - position, offset + position)
        if (!count) throw new Error('Artifact version digest changed')
        checkDeadline(budget)
        position += count
      }
      if (fileStamp(this.versionState(file, descriptor)) !== stamp) throw new Error('Artifact version digest changed')
      checkDeadline(budget)
      this.verifiedVersions.delete(file); this.verifiedVersions.set(file, stamp)
      if (this.verifiedVersions.size > 128) this.verifiedVersions.delete(this.verifiedVersions.keys().next().value!)
      return bytes
    } catch (error) { this.verifiedVersions.delete(file); throw error }
    finally { if (descriptor !== undefined) closeSync(descriptor) }
  }
  /** Only an exact registered version belonging to an authoritative original assignment is readable. */
  read(input: ArtifactProducerRead): ArtifactChunk {
    return this.readForHost(input).chunk
  }
  /** Only the authenticated host may return a producer-issued verification across short-lived owners. */
  readForHost(input: ArtifactProducerRead, verification?: ArtifactVerification): ArtifactHostChunk {
    const { artifact, offset, limit } = input
    const task = this.record(artifact.ticketId)
    if (!task || !this.authorized(artifact.ticketId, existsSync(task.workspace) ? realpathSync.native(task.workspace) : resolve(task.workspace))) throw new Error('Artifact has no matching original task execution binding')
    if (this.options.assignmentExists?.(artifact.ticketId, artifact.assignmentId) === false) throw new Error('Artifact assignment is unavailable')
    const found = task.versions?.find(item => item.assignmentId === artifact.assignmentId
      && JSON.stringify(item.version) === JSON.stringify(artifact.version))
    if (!found) throw new Error('Artifact is not a registered version of the fixed task and assignment')
    if (found.externalSourceExport) throw new Error(repositoryHandoffError)
    rejectRepositoryPayload(found.version.path)
    const file = this.versionFile(artifact.ticketId, found)
    const verifiedStamp = verification?.file === file && artifactIdentity(verification.artifact) === artifactIdentity(artifact) ? verification.stamp : undefined
    const bytes = input.pull ? this.preparedRange(input, input.pull, found, file)
      : this.versionRange(artifact.ticketId, found, offset, limit, verifiedStamp)
    const end = offset + bytes.length
    return { chunk: { data: bytes.toString('base64'), nextOffset: end < found.version.size ? end : null },
      verification: { artifact, file, stamp: this.verifiedVersions.get(file)! } }
  }
  /**
   * The sole producer owner verifies a registered source synchronously. Other receivers enter after this read and
   * reuse only the stamp for this exact authority and version. A crash during a check can only require another
   * read of immutable bytes. It cannot start or repeat an external build, deployment, or any business operation.
   */
  private preparedRange(input: ArtifactProducerRead, pull: PullStamp, found: VersionedArtifact, file: string) {
    const store = this.options.store, { artifact, offset, limit } = input
    if (!store) throw new Error('The registered material owner is unavailable')
    const check = () => {
      const ticket = store.tickets.get(artifact.ticketId)
      const task = this.record(artifact.ticketId)
      if (!ticket || ticket.cancellation || ticket.ended?.outcome === 'stopped'
        || !ticket.assignments.some(assignment => assignment.id === artifact.assignmentId && assignment.report?.state === 'ready')
        || !task?.currentBundle || task.currentBundle.assignmentId !== artifact.assignmentId
        || task.currentBundle.bundle !== artifact.version.bundle
        || this.options.assignmentExists?.(artifact.ticketId, artifact.assignmentId) === false)
        throw new Error('Material producer authority is no longer available')
    }
    check()
    const action = 'verify-registered-version'
    const id = createHash('sha256').update(JSON.stringify([action, artifactIdentity(artifact), pull.scope])).digest('hex')
    const key = prepared(id), reader = readers(JSON.stringify([id, pull.id, pull.revision]))
    const prior = store.get(key)
    if (prior && (prior.version !== 1 || prior.action !== action || prior.scope !== pull.scope
      || artifactIdentity(prior.artifact) !== artifactIdentity(artifact))) throw new Error('Material preparation binding changed')
    this.versionPath(file)
    const same = prior?.status === 'ready' && prior.verified && prior.stamp === fileStamp(statSync(file, { bigint: true }))
    const work: PreparedSnapshot = { action, artifact, scope: pull.scope, version: 1, status: 'checking',
      attempts: (prior?.attempts ?? 0) + 1, started: Date.now() }
    if (!same) store.set(key, work)
    try {
      const bytes = this.versionRange(artifact.ticketId, found, offset, limit, same ? prior.stamp : undefined, true)
      const stamp = this.verifiedVersions.get(file)!
      check()
      if (!same || prior.stamp !== stamp || !store.get(reader)) store.atomic(() => {
        const current = store.get(key)
        if (current?.attempts !== (same ? prior.attempts : work.attempts)) throw new Error('Material verification was superseded')
        const verified = Date.now()
        if (!same || prior.stamp !== stamp) store.set(key, { ...work, status: 'ready', stamp, verified })
        store.set(reader, { request: pull, prepared: id, verified })
      })
      return bytes
    } catch (error) {
      if (!same && store.get(key)?.attempts === work.attempts) store.set(key, { ...work, status: 'failed' })
      throw error
    }
  }
  /** Only the verified ticket receives inputs. Replays may complete missing files but never replace existing ones. */
  materializeResearch(ticketId: string, snapshot: ResearchSource): void {
    this.verifyResearch(ticketId, snapshot, true)
  }
  assertResearchInputs(ticketId: string, snapshot: ResearchSource): void {
    this.verifyResearch(ticketId, snapshot, false)
  }
  private verifyResearch(ticketId: string, snapshot: ResearchSource, create: boolean): void {
    const { files } = ResearchSourceSchema.parse(snapshot)
    const execution = this.options.executionDirectory?.(ticketId), workspace = this.directory(ticketId)
    if (!execution || relative(execution, workspace) !== '' || lstatSync(execution).isSymbolicLink())
      throw new Error('Research requires the original unlinked execution directory')
    const scripts = join(workspace, 'rsi-source', 'scripts')
    if (create) this.secureDirectory(workspace, scripts)
    const verify = (file: string, content: string) => {
      const state = lstatSync(file, { throwIfNoEntry: false })
      if (!state) return false
      if (!state.isFile() || state.nlink !== 1 || state.size !== Buffer.byteLength(content)
        || relative(file, realpathSync.native(file)) !== '' || !readFileSync(file).equals(Buffer.from(content)))
        throw new Error('Research input changed or linked')
      return true
    }
    const pending = files.filter(item => !verify(join(workspace, 'rsi-source', item.path), item.content))
    if (!create && pending.length) throw new Error('Research input missing')
    for (const item of pending) {
      const file = join(workspace, 'rsi-source', item.path)
      this.secureDirectory(workspace, scripts)
      writeFileSync(file, item.content, { flag: 'wx', mode: 0o400, flush: true })
      if (!verify(file, item.content)) throw new Error('Research input missing')
    }
  }
  private handoffState(workspace: string, file: string, descriptor: number) {
    const stat = fstatSync(descriptor, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || !within(workspace, file) || relative(file, realpathSync.native(file)) !== ''
      || fileStamp(stat) !== fileStamp(lstatSync(file, { bigint: true }))) throw new Error('Handoff file path was replaced or linked')
    return fileStamp(stat)
  }
  private verifyHandoffFile(workspace: string, file: string, descriptor: number, artifact: ArtifactReference, check: () => void) {
    const stamp = this.handoffState(workspace, file, descriptor)
    const hash = createHash('sha256'), bytes = Buffer.allocUnsafe(262144)
    let offset = 0
    while (offset <= artifact.version.size) {
      check()
      const count = readSync(descriptor, bytes, 0, bytes.length, offset)
      if (!count) break
      hash.update(bytes.subarray(0, count)); offset += count
    }
    if (offset !== artifact.version.size || hash.digest('hex') !== artifact.version.sha256
      || stamp !== this.handoffState(workspace, file, descriptor)) throw new Error('Materialized handoff version changed')
    // A producer on an earlier release may already hold a registered archive.
    // Report a changed version before inspecting any metadata supplied by that version.
    validateArtifactPurpose(artifact.version.path, descriptor, artifact.version.size)
    if (stamp !== this.handoffState(workspace, file, descriptor)) throw new Error('Materialized handoff version changed')
    return stamp
  }
  /** A random private slot is never a task path, a download, or a grant. Only the committed receiver index names its content. */
  private handoffRoot(ticketId: string, pull?: PullStorage): string {
    const workspace = this.directory(ticketId)
    if (!pull) return workspace
    const root = resolve(this.versionsRoot, '..', 'task-material-pulls')
    if (within(workspace, root) || within(this.root, root)) throw new Error('Material staging must be outside the Worker workspace')
    const directory = join(root, createHash('sha256').update(ticketId).digest('hex'), z.string().uuid().parse(pull.storage))
    this.secureDirectory(root, directory)
    return directory
  }
  /** Only opened by the receiver after it has checked the durable index and the live permission. */
  pullPath(ticketId: string, pull: PullStorage, item: HandoffFile) {
    const root = this.handoffRoot(ticketId, pull), file = resolve(root, item.path)
    const state = lstatSync(file)
    if (item.path !== this.handoffPath(item) || !within(root, file) || !state.isFile() || state.nlink !== 1
      || relative(file, realpathSync.native(file)) !== '') throw new Error('Material file was replaced or linked')
    return file
  }
  /** A text read verifies exactly the bytes it returns, without buffering the full file in memory. */
  pullText(ticketId: string, pull: PullStorage, item: HandoffFile, offset: number, limit: number, check: () => void) {
    const workspace = this.handoffRoot(ticketId, pull), path = this.pullPath(ticketId, pull, item)
    const fd = openSync(path, 'r')
    try {
      const stamp = this.handoffState(workspace, path, fd)
      const hash = createHash('sha256'), bytes = Buffer.allocUnsafe(262144)
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      let text = '', count = 0, position = 0
      for (;;) {
        check()
        const size = readSync(fd, bytes, 0, bytes.length, position)
        position += size
        if (position > item.version.size) throw new Error('Material size changed')
        const part = bytes.subarray(0, size)
        hash.update(part)
        const block = decoder.decode(part, { stream: size !== 0 })
        if (count + block.length > offset && text.length < limit)
          text += block.slice(Math.max(0, offset - count), offset + limit - count)
        count += block.length
        if (!size) break
      }
      if (position !== item.version.size || hash.digest('hex') !== item.version.sha256 || stamp !== this.handoffState(workspace, path, fd))
        throw new Error('Material content changed')
      check()
      return { offset, total_chars: count, next_offset: offset + limit < count ? offset + limit : null, text }
    } finally { closeSync(fd) }
  }
  private handoffPath(artifact: ArtifactReference) {
    const group = artifact.version.bundle ? JSON.stringify([artifact.instanceId, artifact.ticketId, artifact.assignmentId, artifact.version.bundle]) : artifactIdentity(artifact)
    return ['.handoff', createHash('sha256').update(group).digest('hex'), ...artifact.version.path.split('/')].join('/')
  }
  /** Native admission runs after asynchronous card composition. Recheck the exact bytes shown in that card. */
  assertMaterialized(ticketId: string, files: HandoffFile[], check: () => void, pull?: PullStorage): void {
    const workspace = this.handoffRoot(ticketId, pull)
    for (const item of files) {
      check()
      const file = resolve(workspace, item.path), state = lstatSync(file)
      if (!within(workspace, file) || !state.isFile() || state.nlink !== 1 || relative(file, realpathSync.native(file)) !== '')
        throw new Error('Materialized handoff path changed before delivery')
      const fd = openSync(file, 'r')
      try { this.verifyHandoffFile(workspace, file, fd, item, check) }
      finally { closeSync(fd) }
    }
    check()
  }
  /** The business owner imports authorized bytes into this ticket before its Worker starts, including read-only Workers. */
  async materialize(ticketId: string, artifacts: ArtifactReference[], read: (input: ArtifactRead) => Promise<ArtifactChunk>,
    grant?: HandoffGrant): Promise<HandoffFile[]> {
    return this.materializeGroups(ticketId, [{ artifacts, read, grant }], () => grant?.check())
  }
  /** Close each producer independently, but publish only once the entire receiving manifest is confirmed. */
  async materializeGroups(ticketId: string, groups: AsyncIterable<HandoffGroup> | HandoffGroup[],
    beforeCommit: () => void, pull?: PullStorage): Promise<HandoffFile[]> {
    const pending: StagedFile[] = []
    let committed = false
    try {
      const files: HandoffFile[] = []
      for await (const { artifacts, read, grant } of groups) {
        for (const file of await this.stageHandoff(ticketId, artifacts, read, pending, grant, pull)) files.push(file)
        await grant?.confirm?.()
      }
      for (const item of pending) item.publish()
      beforeCommit()
      committed = true
      return files
    } finally {
      const failures: unknown[] = []
      for (const item of pending) {
        try { item.release(committed) } catch (error) { failures.push(error) }
      }
      if (failures.length) throw new AggregateError(failures, 'Handoff cleanup failed')
    }
  }
  private async stageHandoff(ticketId: string, artifacts: ArtifactReference[], read: (input: ArtifactRead) => Promise<ArtifactChunk>,
    pending: StagedFile[], grant?: HandoffGrant, pull?: PullStorage): Promise<HandoffFile[]> {
    const workspace = this.handoffRoot(ticketId, pull), result: HandoffFile[] = []
    const check = () => {
      grant?.check()
      if (relative(this.handoffRoot(ticketId, pull), workspace) !== '' || relative(workspace, realpathSync.native(workspace)) !== '')
        throw new Error('Handoff workspace changed')
    }
    for (const artifact of [...new Map(artifacts.map(item => [artifactIdentity(item), item])).values()]) {
      check()
      const path = this.handoffPath(artifact)
      const file = resolve(workspace, path)
      this.secureDirectory(workspace, resolve(file, '..'))
      // Recovery is scoped to this receiving assignment and the full fixed producer version.
      const store = grant?.assignmentId && this.options.store || undefined
      // An interrupted pull may be taken over only under a fresh, live permission for its original manifest.
      const version = pull ? JSON.stringify([pull.stamp.id, pull.storage, artifactIdentity(artifact)]) : artifactIdentity(artifact)
      const binding = JSON.stringify([ticketId, pull?.stamp.id ?? grant?.assignmentId, version])
      const key = checkpoints(createHash('sha256').update(binding).digest('hex'))
      const linked = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (store && linked?.isFile() && linked.nlink === 2n && relative(file, realpathSync.native(file)) === '') {
        // The destination survives reassignment. Only reclaim a pair proven to be our interrupted publication.
        for (const name of store.keys(checkpoints)) {
          check()
          const old = checkpointSchema.parse(store.get(name))
          if (old.identity !== repairIdentity(linked) || old.offset !== artifact.version.size || old.digest !== artifact.version.sha256) continue
          const owner = z.tuple([z.string(), z.string().min(1), z.string()]).parse(JSON.parse(old.binding))
          if (old.binding !== JSON.stringify([ticketId, owner[1], version])
            || name !== checkpoints(createHash('sha256').update(old.binding).digest('hex'))
            || this.options.assignmentExists?.(ticketId, old.receiverAssignment ?? owner[1]) === false) continue
          const stage = file + '.' + old.token + '.tmp'
          const state = lstatSync(stage, { bigint: true, throwIfNoEntry: false })
          if (!state?.isFile() || state.nlink !== 2n || repairIdentity(state) !== old.identity
            || relative(stage, realpathSync.native(stage)) !== '') continue
          if (key !== name && store.get(key)) throw new Error('Conflicting handoff checkpoints')
          // Move the recovery metadata before unlinking. A second crash can resume either side of the unlink.
          if (key !== name) store.atomic(() => { store.set(key, { ...old, binding }); store.delete(name) })
          rmSync(file)
          break
        }
      }
      const saved = store?.get(key), checkpoint = saved && checkpointSchema.parse(saved)
      if (checkpoint && (checkpoint.binding !== binding || checkpoint.pull?.id !== pull?.stamp.id
        || (pull && (!checkpoint.receiverAssignment || this.options.assignmentExists?.(ticketId, checkpoint.receiverAssignment) === false)))) throw new Error('Handoff checkpoint belongs to a different assignment')
      const token = checkpoint?.token ?? randomUUID(), temporary = file + '.' + token + '.tmp'
      const partial = checkpoint && lstatSync(temporary, { bigint: true, throwIfNoEntry: false })
      if (partial && (!partial.isFile() || repairIdentity(partial) !== checkpoint.identity
        || relative(temporary, realpathSync.native(temporary)) !== '')) throw new Error('Handoff checkpoint was replaced or linked')
      const existing = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (partial && existing) throw new Error('Ambiguous publication of a handoff checkpoint')
      const prior = lstatSync(file, { throwIfNoEntry: false })
      if (prior && (!prior.isFile() || prior.nlink !== 1)) throw new Error('Handoff file path was replaced or linked')
      const staged = prior ? file : temporary
      if (partial && !prior) {
        try {
          await grant!.verify(artifact)
          check()
        } catch (error) {
          if (pull) throw error // Keep only the private checkpoint. A retry must obtain a new permission.
          const state = lstatSync(temporary, { bigint: true, throwIfNoEntry: false })
          if (state?.isFile() && state.nlink === 1n && repairIdentity(state) === checkpoint.identity
            && relative(temporary, realpathSync.native(temporary)) === '') {
            rmSync(temporary)
            if (store?.get(key)?.token === token) store.delete(key)
          }
          throw error
        }
        if (partial.nlink !== 1n || relative(temporary, realpathSync.native(temporary)) !== '')
          throw new Error('Handoff checkpoint was replaced or linked')
      }
      const complete = partial && checkpoint.offset === artifact.version.size
      const fd = openSync(staged, prior || complete ? 'r' : partial ? 'r+' : 'wx+', 0o600)
      const identity = repairIdentity(fstatSync(fd, { bigint: true }))
      let stamp = '', published = false
      pending.push({
        publish: () => {
          check()
          this.secureDirectory(workspace, resolve(file, '..'))
          const handle = openSync(staged, 'r')
          try {
            if (stamp !== this.handoffState(workspace, staged, handle)) throw new Error('Materialized handoff version changed')
            if (!prior) { linkSync(staged, file); published = true }
          } finally { closeSync(handle) }
        },
        release: committed => {
          // Never remove a pre-existing destination, a replacement or an unrelated hard link.
          if (!committed && published) {
            const linked = lstatSync(file, { bigint: true, throwIfNoEntry: false })
            const original = lstatSync(staged, { bigint: true, throwIfNoEntry: false })
            if (linked && (!linked.isFile() || linked.nlink !== 2n || !original?.isFile()
              || repairIdentity(linked) !== identity || repairIdentity(original) !== identity
              || relative(file, realpathSync.native(file)) !== '' || relative(staged, realpathSync.native(staged)) !== ''))
              throw new Error('Handoff publication changed during rollback')
            if (linked) rmSync(file)
          }
          if (pull && !committed && !prior && store?.get(key)?.token === token) return
          if (!prior) {
            const state = lstatSync(staged, { bigint: true, throwIfNoEntry: false })
            if (state && repairIdentity(state) === identity && relative(staged, realpathSync.native(staged)) === '') rmSync(staged)
          }
          if (store && store.get(key)?.token === token) store.delete(key)
        },
      })
      try {
        if (!prior) {
          let offset = 0
          const hash = createHash('sha256')
          const save = () => store?.set(key, { version: 1, binding, token, identity, offset, ...(pull && { pull: pull.stamp, receiverAssignment: grant?.assignmentId }), digest: hash.copy().digest('hex') })
          if (partial) {
            this.handoffState(workspace, staged, fd)
            if (identity !== checkpoint.identity || checkpoint.offset > artifact.version.size
              || partial.size < BigInt(checkpoint.offset) || partial.size > BigInt(artifact.version.size)) throw new Error('Invalid handoff checkpoint')
            const buffer = Buffer.allocUnsafe(262144)
            while (offset < checkpoint.offset) {
              check()
              const count = readSync(fd, buffer, 0, Math.min(buffer.length, checkpoint.offset - offset), offset)
              if (!count) throw new Error('Incomplete handoff checkpoint')
              hash.update(buffer.subarray(0, count)); offset += count
            }
            if (hash.copy().digest('hex') !== checkpoint.digest) throw new Error('Handoff checkpoint digest changed')
          } else save()
          // Any uncommitted tail is always overwritten from the last verified offset.
          if (!complete) for (;;) {
            check()
            const chunk = await read({ artifact, offset, limit: 262144 })
            check()
            const bytes = Buffer.from(chunk.data, 'base64')
            if (bytes.toString('base64') !== chunk.data || bytes.length !== Math.min(262144, artifact.version.size - offset)
              || chunk.nextOffset !== (offset + bytes.length < artifact.version.size ? offset + bytes.length : null))
              throw new Error('Invalid artifact transfer chunk')
            this.handoffState(workspace, staged, fd)
            for (let written = 0; written < bytes.length;) {
              const count = writeSync(fd, bytes, written, bytes.length - written, offset + written)
              if (!count) throw new Error('Incomplete handoff write')
              written += count
            }
            offset += bytes.length
            hash.update(bytes)
            if (store && (chunk.nextOffset === null || offset % (4 * 1024 * 1024) === 0)) {
              fsyncSync(fd)
              save()
            }
            if (chunk.nextOffset === null) break
          }
          if (offset !== artifact.version.size || hash.digest('hex') !== artifact.version.sha256)
            throw new Error('Transferred artifact does not match the authorized version')
          if ((fstatSync(fd).mode & 0o222) !== 0) fchmodSync(fd, 0o400)
          if (!complete) fsyncSync(fd)
        }
        stamp = this.verifyHandoffFile(workspace, staged, fd, artifact, check)
        await grant?.verify(artifact)
        check()
        this.secureDirectory(workspace, resolve(file, '..'))
        if (stamp !== this.handoffState(workspace, staged, fd)) throw new Error('Materialized handoff version changed')
      } finally { closeSync(fd) }
      result.push({ ...artifact, path })
    }
    return result
  }
  isLegacyArtifact(ticketId: string, path: string): boolean {
    const task = this.record(ticketId)
    return !!task?.artifacts.some(item => item.path === path) && !task.versions?.some(item => item.path === path)
  }
  links(instanceId: string, ticketId?: string) {
    const task = ticketId && this.record(ticketId)
    const items = task ? [...task.versions ?? [], ...task.artifacts.filter(item => !task.versions?.some(version => version.path === item.path))] : []
    return items.map(item => {
      const versioned = 'version' in item ? item as VersionedArtifact : undefined
      const path = versioned ? `@version/${encodeURIComponent(versioned.assignmentId)}/${versioned.version.bundle ?? versioned.version.sha256}/${item.path.split('/').map(encodeURIComponent).join('/')}` : item.path.split('/').map(encodeURIComponent).join('/')
      const url = `/jarvis/api/system/${encodeURIComponent(instanceId)}/artifacts/${encodeURIComponent(ticketId!)}/${path}`
      return { title:item.title ?? item.path, url, downloadUrl:`${url}?download=1`, ...(versioned ? { assignmentId: versioned.assignmentId, version: versioned.version } : {}) }
    })
  }
}

export function artifactLinks(instanceId: string, ticketId: string, artifacts: ArtifactInput[]): string {
  return artifacts.map(item => {
    const base = `/jarvis/api/system/${encodeURIComponent(instanceId)}/artifacts/${encodeURIComponent(ticketId)}/${item.path.split('/').map(encodeURIComponent).join('/')}`
    const title = (item.title ?? item.path).replace(/[\[\]\\\r\n]/g, ' ')
    return `- ${title}：[打开](${base}) · [下载](${base}?download=1)`
  }).join('\n')
}

// BZIP2 uses MSB-first canonical codes. A selector chooses a table for each
// group of 50 symbols, including RUNA, RUNB and the end-of-block symbol.
function bzipTable(bits: (width: number) => number, size: number) {
  const lengths = new Uint8Array(size)
  let width = bits(5)
  for (let i = 0; i < size; i++) {
    for (;;) {
      if (width < 1 || width > 20) unsupportedArchive()
      if (!bits(1)) break
      width += bits(1) ? -1 : 1
    }
    lengths[i] = width
  }
  const symbols: number[] = [], end = new Int32Array(21), offset = new Int32Array(21)
  const minimum = Math.min(...lengths)
  for (let length = minimum; length <= 20; length++) {
    const start = end[length - 1]! * 2
    offset[length] = symbols.length - start
    for (let i = 0; i < size; i++) if (lengths[i] === length) symbols.push(i)
    end[length] = symbols.length - offset[length]!
    if (end[length]! > 1 << length) unsupportedArchive()
  }
  return () => {
    let length = minimum, code = bits(length)
    while (code >= end[length]!) {
      if (++length > 20) unsupportedArchive()
      code = (code << 1) | bits(1)
    }
    return symbols[code + offset[length]!]!
  }
}

function* bzipLastColumn(bits: (width: number) => number, maximum: number, budget: InspectionBudget): Scan<Uint8Array> {
  const groups = bits(16), alphabet: number[] = []
  for (let i = 0; i < 16; i++) {
    if (groups & (0x8000 >>> i)) for (let j = 0; j < 16; j++) if (bits(1)) alphabet.push(i * 16 + j)
  }
  const tables = bits(3), count = bits(15)
  if (!alphabet.length || tables < 2 || tables > 6 || !count || count > 18002) unsupportedArchive()
  const selectors = new Uint8Array(count), order = Array.from({ length: tables }, (_, i) => i)
  for (let i = 0; i < count; i++) {
    let index = 0
    while (bits(1)) if (++index >= tables) unsupportedArchive()
    selectors[i] = order[index]!
    order.unshift(order.splice(index, 1)[0]!)
  }
  const codes = Array.from({ length: tables }, () => bzipTable(bits, alphabet.length + 2))
  const mtf = Uint8Array.from(alphabet)
  // The inverse Burrows-Wheeler transform requires a full column, even for
  // a short prefix. Grow on demand and never exceed the advertised level.
  let column = new Uint8Array(4096), used = 0
  function append(byte: number, length: number) {
    const next = used + length
    if (next > maximum) unsupportedArchive()
    if (next > column.length) {
      const grown = new Uint8Array(Math.min(maximum, Math.max(next, column.length * 2)))
      grown.set(column)
      column = grown
    }
    if (length === 1) column[used] = byte
    else column.fill(byte, used, next)
    used = next
  }
  let run = 0, weight = 1
  for (let group = 0; group < count; group++) {
    if (!(group % 128)) { checkDeadline(budget); yield null }
    const decode = codes[selectors[group]!]!
    for (let j = 0; j < 50; j++) {
      const symbol = decode()
      if (symbol < 2) {
        // RLE2 uses binary digits 1 and 2, least significant first.
        run += (symbol + 1) * weight
        if (run > maximum - used) unsupportedArchive()
        weight *= 2
        continue
      }
      if (run) { append(mtf[0]!, run); run = 0; weight = 1 }
      if (symbol === alphabet.length + 1) return column.subarray(0, used)
      const index = symbol - 1, byte = mtf[index]!
      mtf.copyWithin(1, 0, index)
      mtf[0] = byte
      append(byte, 1)
    }
  }
  return unsupportedArchive()
}

// Fixed BZIP2 randomization intervals for legacy blocks. Their first flip
// occurs past the initial 512 bytes but matters when scanning nested tar.
const bzipIntervals = new Uint16Array([
  619, 720, 127, 481, 931, 816, 813, 233, 566, 247, 985, 724, 205, 454, 863, 491, 741, 242, 949, 214,
  733, 859, 335, 708, 621, 574, 73, 654, 730, 472, 419, 436, 278, 496, 867, 210, 399, 680, 480, 51,
  878, 465, 811, 169, 869, 675, 611, 697, 867, 561, 862, 687, 507, 283, 482, 129, 807, 591, 733, 623,
  150, 238, 59, 379, 684, 877, 625, 169, 643, 105, 170, 607, 520, 932, 727, 476, 693, 425, 174, 647,
  73, 122, 335, 530, 442, 853, 695, 249, 445, 515, 909, 545, 703, 919, 874, 474, 882, 500, 594, 612,
  641, 801, 220, 162, 819, 984, 589, 513, 495, 799, 161, 604, 958, 533, 221, 400, 386, 867, 600, 782,
  382, 596, 414, 171, 516, 375, 682, 485, 911, 276, 98, 553, 163, 354, 666, 933, 424, 341, 533, 870,
  227, 730, 475, 186, 263, 647, 537, 686, 600, 224, 469, 68, 770, 919, 190, 373, 294, 822, 808, 206,
  184, 943, 795, 384, 383, 461, 404, 758, 839, 887, 715, 67, 618, 276, 204, 918, 873, 777, 604, 560,
  951, 160, 578, 722, 79, 804, 96, 409, 713, 940, 652, 934, 970, 447, 318, 353, 859, 672, 112, 785,
  645, 863, 803, 350, 139, 93, 354, 99, 820, 908, 609, 772, 154, 274, 580, 184, 79, 626, 630, 742,
  653, 282, 762, 623, 680, 81, 927, 626, 789, 125, 411, 521, 938, 300, 821, 78, 343, 175, 128, 250,
  170, 774, 972, 275, 999, 639, 495, 78, 352, 126, 857, 956, 358, 619, 580, 124, 737, 594, 701, 612,
  669, 112, 134, 694, 363, 992, 809, 743, 168, 974, 944, 375, 748, 52, 600, 747, 642, 182, 862, 81,
  344, 805, 988, 739, 511, 655, 814, 334, 249, 515, 897, 955, 664, 981, 649, 113, 974, 459, 893, 228,
  433, 837, 553, 268, 926, 240, 102, 654, 459, 51, 686, 754, 806, 760, 493, 403, 415, 394, 687, 700,
  946, 670, 656, 610, 738, 392, 760, 799, 887, 653, 978, 321, 576, 617, 626, 502, 894, 679, 243, 440,
  680, 879, 194, 572, 640, 724, 926, 56, 204, 700, 707, 151, 457, 449, 797, 195, 791, 558, 945, 679,
  297, 59, 87, 824, 713, 663, 412, 693, 342, 606, 134, 108, 571, 364, 631, 212, 174, 643, 304, 329,
  343, 97, 430, 751, 497, 314, 983, 374, 822, 928, 140, 206, 73, 263, 980, 736, 876, 478, 430, 305,
  170, 514, 364, 692, 829, 82, 855, 953, 676, 246, 369, 970, 294, 750, 807, 827, 150, 790, 288, 923,
  804, 378, 215, 828, 592, 281, 565, 555, 710, 82, 896, 831, 547, 261, 524, 462, 293, 465, 502, 56,
  661, 821, 976, 991, 658, 869, 905, 758, 745, 193, 768, 550, 608, 933, 378, 286, 215, 979, 792, 961,
  61, 688, 793, 644, 986, 403, 106, 366, 905, 644, 372, 567, 466, 434, 645, 210, 389, 550, 919, 135,
  780, 773, 635, 389, 707, 100, 626, 958, 165, 504, 920, 176, 193, 713, 857, 265, 203, 50, 668, 108,
  645, 990, 626, 197, 510, 357, 358, 850, 858, 364, 936, 638,
])
const bzipCrc = Uint32Array.from({ length: 256 }, (_, i) => {
  let value = i << 24
  for (let j = 0; j < 8; j++) value = (value << 1) ^ (value < 0 ? 0x04c11db7 : 0)
  return value
})

function* bzipPrefix(read: ArchiveRead, compressed: number, limit: number, budget: InspectionBudget): Scan<Buffer> {
  let block: Buffer = Buffer.alloc(0), loaded = 0, cursor = 0, value = 0, available = 0
  function bits(width: number) {
    while (available < width) {
      if (cursor === block.length) {
        checkDeadline(budget)
        if (loaded >= compressed) unsupportedArchive()
        block = read(loaded, Math.min(16384, compressed - loaded))
        if (!block.length) unsupportedArchive()
        loaded += block.length
        cursor = 0
      }
      value = (value << 8) | block[cursor++]!
      available += 8
    }
    available -= width
    return (value >>> available) & ((1 << width) - 1)
  }
  const word = () => bits(16) * 65536 + bits(16)
  if (bits(24) !== 0x425a68) unsupportedArchive()
  const level = bits(8) - 48
  if (level < 1 || level > 9) unsupportedArchive()
  const output = Buffer.allocUnsafe(limit)
  let written = 0, combined = 0
  for (;;) {
    checkDeadline(budget)
    const high = bits(24), low = bits(24), expected = word()
    if (high === 0x177245 && low === 0x385090) {
      if (combined !== expected || loaded - block.length + cursor !== compressed || bits(available)) unsupportedArchive()
      return output.subarray(0, written)
    }
    if (high !== 0x314159 || low !== 0x265359) unsupportedArchive()
    const randomized = bits(1)
    let row = bits(24)
    const column = yield* bzipLastColumn(bits, level * 100_000, budget)
    if (row >= column.length) unsupportedArchive()
    const start = new Uint32Array(257), inverse = new Uint32Array(column.length)
    for (let i = 0; i < column.length; i++) {
      if (!(i % 32768)) yield null
      const byte = column[i]!
      start[byte + 1] = start[byte + 1]! + 1
    }
    for (let i = 1; i < start.length; i++) start[i] = start[i]! + start[i - 1]!
    for (let i = 0; i < column.length; i++) {
      if (!(i % 32768)) yield null
      const byte = column[i]!, index = start[byte]!
      inverse[index] = i
      start[byte] = index + 1
    }
    // Follow the stable sort permutation from the original row. Reverse
    // randomization before interpreting any RLE1 repeat count.
    let countdown = 0, interval = 0
    function next() {
      row = inverse[row]!
      const byte = column[row]!
      if (!randomized) return byte
      if (!countdown) countdown = bzipIntervals[interval++ % bzipIntervals.length]!
      return --countdown === 1 ? byte ^ 1 : byte
    }
    let previous = -1, repeats = 0, crc = 0xffffffff
    for (let i = 0; i < column.length; i++) {
      if (!(i % 4096)) { checkDeadline(budget); yield null }
      const byte = next()
      repeats = previous === byte ? repeats + 1 : 1
      previous = byte
      let copies = 1
      if (repeats === 4) {
        if (++i >= column.length) unsupportedArchive()
        copies += next()
        repeats = 0
      }
      for (let j = 0; j < copies; j++) {
        if (written === limit) return output
        output[written++] = byte
        crc = (crc << 8) ^ bzipCrc[(crc >>> 24) ^ byte]!
      }
    }
    if ((~crc >>> 0) !== expected) unsupportedArchive()
    combined = (((combined << 1) | (combined >>> 31)) ^ expected) >>> 0
    if (written === limit) return output
  }
}
