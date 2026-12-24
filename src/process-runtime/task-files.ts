/** Durable task directories and verified deliverables; neither model text nor URLs grant file access. */
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeSync, writeFileSync, type BigIntStats } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { ResearchSourceSchema, type ResearchSource } from './delegation-contract.ts'
import type { ResearchRepair } from './research-verification.ts'
import { ArtifactVersionSchema, PullStampSchema, type PullStamp, artifactIdentity, type ArtifactChunk, type ArtifactHostChunk, type ArtifactProducerRead, type ArtifactRead, type ArtifactReference, type ArtifactVerification, type HandoffFile } from './artifact-contract.ts'

export const ArtifactSchema = z.object({ path: z.string().min(1).max(1000), title: z.string().trim().min(1).max(200).optional() }).strict()
export type ArtifactInput = z.infer<typeof ArtifactSchema>
type VersionedArtifact = ArtifactInput & { assignmentId: string; version: z.infer<typeof ArtifactVersionSchema> }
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
interface TaskFilesOptions {
  /** The same SQLite owner that accepts or rejects the report. */
  store?: Store
  /** Original Core record, read by the owner. A model argument or a file index is not an execution binding. */
  executionDirectory?: (ticketId: string) => string | undefined
  assignmentId?: (ticketId: string) => string | undefined
  assignmentExists?: (ticketId: string, assignmentId: string) => boolean
}
const within = (root: string, path: string) => { const part = relative(root, path); return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`) }
const fileStamp = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':')
// Link removal changes ctime and nlink. The underlying file identity must survive both.
const repairIdentity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(':')

/** Keeps task files and deliverables bound to the authoritative Core execution directory. */
export class TaskFiles {
  private readonly file: string
  private readonly root: string
  private readonly index: FileIndex
  private readonly versionsRoot: string
  /** Bound the metadata cache; file descriptors and artifact contents are never retained. */
  private readonly verifiedVersions = new Map<string, string>()
  constructor(stateDir: string, workspace: string, private readonly options: TaskFilesOptions = {}) {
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
  register(ticketId: string, raw: ArtifactInput[], research?: ResearchSource, expectedDigest?: string, identity?: string): ArtifactInput[] {
    const workspace = this.directory(ticketId), artifacts = z.array(ArtifactSchema).parse(raw)
    if (research) {
      this.verifyResearch(ticketId, research, false)
      if (artifacts.length !== 1 || artifacts[0]?.path !== 'rsi-metrics.mjs')
        throw new Error('Research requires one separate root rsi-metrics.mjs candidate')
    }
    const verified = artifacts.map(item => {
      if (isAbsolute(item.path) || item.path.includes('\0') || item.path.includes(':') || item.path.includes('\\')) throw new Error('Deliverable path must be relative to this task directory')
      const path = realpathSync.native(resolve(workspace, item.path))
      if (!within(workspace, path) || !statSync(path).isFile()) throw new Error('Deliverable must be a file inside this task directory')
      if (research && join(workspace, item.path) !== path) throw new Error('Research candidate was redirected')
      return { path: relative(workspace, path).split(sep).join('/'), ...(item.title ? { title: item.title } : {}) }
    })
    const assignmentId = this.options.assignmentId?.(ticketId)
    if (this.options.assignmentId && !assignmentId) throw new Error('Artifact has no current execution assignment')
    const captured = verified.map(item => {
      const file = resolve(workspace, item.path)
      const bytes = research ? this.readResearchCandidate(file, research, 1n, identity) : readFileSync(file)
      return { item, bytes, version: { path: item.path, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length } }
    })
    if (expectedDigest && captured[0]?.version.sha256 !== expectedDigest)
      throw new Error('Research candidate changed after verification')
    const bundle = createHash('sha256').update(JSON.stringify(captured.map(item => item.version).sort((a, b) => a.path.localeCompare(b.path)))).digest('hex')
    const task = this.record(ticketId)!, versions = [...task.versions ?? []]
    if (assignmentId) for (const { item, bytes, version: capturedVersion } of captured) {
      const version = ArtifactVersionSchema.parse({ ...capturedVersion, bundle })
      const artifact = { ...item, assignmentId, version }
      this.publishVersion(ticketId, artifact, bytes)
      if (!versions.some(prior => prior.assignmentId === assignmentId && JSON.stringify(prior.version) === JSON.stringify(version))) versions.push(artifact)
    }
    const updated = { ...task, artifacts: verified, ...(assignmentId ? { versions, currentBundle: { assignmentId, bundle } } : {}) }
    const store = this.options.store
    if (store) {
      // Captured bytes alone confer no read grant. Only the committed report may expose their versions.
      store.set(pendingPublication(ticketId), updated)
      store.afterCommit(() => this.flush(ticketId))
    } else this.publish(ticketId, updated)
    return verified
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
  private publishVersion(ticketId: string, artifact: VersionedArtifact, bytes: Buffer): void {
    const file = this.versionFile(ticketId, artifact)
    this.secureDirectory(this.versionsRoot, resolve(file, '..'))
    const verifyExisting = () => {
      try { this.versionRange(ticketId, artifact, 0, 0); return true }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'Artifact version digest changed' || this.publishedVersion(ticketId, file)) throw error
        return false
      }
    }
    if (existsSync(file) && verifyExisting()) return
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o400, flush: true }); chmodSync(temporary, 0o400)
      this.secureDirectory(this.versionsRoot, resolve(file, '..'))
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
          hash.update(buffer.subarray(0, count)); position += count
        }
        if (hash.digest('hex') !== artifact.version.sha256) throw new Error('Artifact version digest changed')
      }
      const bytes = Buffer.allocUnsafe(Math.min(size - offset, limit))
      for (let position = 0; position < bytes.length;) {
        const count = readSync(descriptor, bytes, position, bytes.length - position, offset + position)
        if (!count) throw new Error('Artifact version digest changed')
        position += count
      }
      if (fileStamp(this.versionState(file, descriptor)) !== stamp) throw new Error('Artifact version digest changed')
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
