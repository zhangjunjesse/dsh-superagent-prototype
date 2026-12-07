/** Durable task directories and verified deliverables; neither model text nor URLs grant file access. */
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type BigIntStats } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { ResearchSourceSchema, type ResearchSource } from './delegation-contract.ts'
import type { ResearchRepair } from './research-verification.ts'
import { ArtifactVersionSchema, artifactIdentity, type ArtifactChunk, type ArtifactHostChunk, type ArtifactRead, type ArtifactReference, type ArtifactVerification, type HandoffFile } from './artifact-contract.ts'

export const ArtifactSchema = z.object({ path: z.string().min(1).max(1000), title: z.string().trim().min(1).max(200).optional() }).strict()
export type ArtifactInput = z.infer<typeof ArtifactSchema>
type VersionedArtifact = ArtifactInput & { assignmentId: string; version: z.infer<typeof ArtifactVersionSchema> }
interface TaskRecord { workspace: string; artifacts: ArtifactInput[]; versions?: VersionedArtifact[] }
interface FileIndex { version: 1; tasks: Record<string, TaskRecord> }
interface TaskFilesOptions {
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
    for (const [id, task] of Object.entries(this.index.tasks)) {
      if (!task || !isAbsolute(task.workspace) || !this.authorized(id, existsSync(task.workspace) ? realpathSync.native(task.workspace) : resolve(task.workspace)) || !Array.isArray(task.artifacts)) throw new Error('Invalid task workspace binding')
      z.array(ArtifactSchema).max(20).parse(task.artifacts)
      for (const artifact of task.versions ?? []) {
        ArtifactVersionSchema.parse(artifact.version)
        if (artifact.path !== artifact.version.path || !artifact.assignmentId || this.options.assignmentExists?.(id, artifact.assignmentId) === false) throw new Error('Invalid artifact assignment binding')
      }
    }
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
    const workspace = this.directory(ticketId), artifacts = z.array(ArtifactSchema).max(20).parse(raw)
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
    const task = this.index.tasks[ticketId]!, versions = [...task.versions ?? []]
    if (assignmentId) for (const { item, bytes, version: capturedVersion } of captured) {
      const version = ArtifactVersionSchema.parse({ ...capturedVersion, bundle })
      const artifact = { ...item, assignmentId, version }
      this.publishVersion(ticketId, artifact, bytes)
      if (!versions.some(prior => prior.assignmentId === assignmentId && JSON.stringify(prior.version) === JSON.stringify(version))) versions.push(artifact)
    }
    const updated = { ...task, artifacts: verified, ...(assignmentId ? { versions } : {}) }
    this.save({ ...this.index, tasks: { ...this.index.tasks, [ticketId]: updated } })
    this.index.tasks[ticketId] = updated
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
    return [this.index, saved].some(index => index.tasks[ticketId]?.versions?.some(artifact => this.versionFile(ticketId, artifact) === file))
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
  private versionRange(ticketId: string, artifact: Pick<VersionedArtifact, 'assignmentId' | 'version'>, offset: number, limit: number, verifiedStamp?: string): Buffer {
    const file = this.versionFile(ticketId, artifact)
    let descriptor: number | undefined
    try {
      this.versionPath(file); descriptor = openSync(file, 'r')
      const stat = this.versionState(file, descriptor), stamp = fileStamp(stat), size = artifact.version.size
      if (stat.size !== BigInt(size)) throw new Error('Artifact version digest changed')
      if (offset > size) throw new Error('Artifact offset is outside the registered version')
      if (this.verifiedVersions.get(file) !== stamp && verifiedStamp !== stamp) {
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
  read(input: ArtifactRead): ArtifactChunk {
    return this.readForHost(input).chunk
  }
  /** Only the authenticated host may return a producer-issued verification across short-lived owners. */
  readForHost(input: ArtifactRead, verification?: ArtifactVerification): ArtifactHostChunk {
    const { artifact, offset, limit } = input
    const task = this.index.tasks[artifact.ticketId]
    if (!task || !this.authorized(artifact.ticketId, existsSync(task.workspace) ? realpathSync.native(task.workspace) : resolve(task.workspace))) throw new Error('Artifact has no matching original task execution binding')
    if (this.options.assignmentExists?.(artifact.ticketId, artifact.assignmentId) === false) throw new Error('Artifact assignment is unavailable')
    const found = task.versions?.find(item => item.assignmentId === artifact.assignmentId
      && JSON.stringify(item.version) === JSON.stringify(artifact.version))
    if (!found) throw new Error('Artifact is not a registered version of the fixed task and assignment')
    const file = this.versionFile(artifact.ticketId, found)
    const verifiedStamp = verification?.file === file && artifactIdentity(verification.artifact) === artifactIdentity(artifact) ? verification.stamp : undefined
    const bytes = this.versionRange(artifact.ticketId, found, offset, limit, verifiedStamp), end = offset + bytes.length
    return { chunk: { data: bytes.toString('base64'), nextOffset: end < found.version.size ? end : null },
      verification: { artifact, file, stamp: this.verifiedVersions.get(file)! } }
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
  /** The business owner imports authorized bytes into this ticket before its Worker starts, including read-only Workers. */
  async materialize(ticketId: string, artifacts: ArtifactReference[], read: (input: ArtifactRead) => Promise<ArtifactChunk>): Promise<HandoffFile[]> {
    const workspace = this.directory(ticketId), result: HandoffFile[] = []
    for (const artifact of [...new Map(artifacts.map(item => [artifactIdentity(item), item])).values()]) {
      const group = artifact.version.bundle ? JSON.stringify([artifact.instanceId, artifact.ticketId, artifact.assignmentId, artifact.version.bundle]) : artifactIdentity(artifact)
      const path = ['.handoff', createHash('sha256').update(group).digest('hex'), ...artifact.version.path.split('/')].join('/')
      const file = resolve(workspace, path)
      this.secureDirectory(workspace, resolve(file, '..'))
      if (existsSync(file)) {
        if (relative(file, realpathSync.native(file)) !== '') throw new Error('Handoff file path was replaced or linked')
        const bytes = readFileSync(file)
        if (bytes.length !== artifact.version.size || createHash('sha256').update(bytes).digest('hex') !== artifact.version.sha256) throw new Error('Materialized handoff version changed')
      } else {
        const parts: Buffer[] = []; let offset = 0
        for (;;) {
          const chunk = await read({ artifact, offset, limit: 262144 }), bytes = Buffer.from(chunk.data, 'base64')
          if (bytes.length > 262144 || offset + bytes.length > artifact.version.size || chunk.nextOffset !== null && chunk.nextOffset !== offset + bytes.length
            || chunk.nextOffset !== null && !bytes.length) throw new Error('Invalid artifact transfer chunk')
          parts.push(bytes); offset += bytes.length
          if (chunk.nextOffset === null) break
        }
        const bytes = Buffer.concat(parts)
        if (bytes.length !== artifact.version.size || createHash('sha256').update(bytes).digest('hex') !== artifact.version.sha256) throw new Error('Transferred artifact does not match the authorized version')
        this.secureDirectory(workspace, resolve(file, '..'))
        const temporary = `${file}.${randomUUID()}.tmp`
        writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o400 }); renameSync(temporary, file); chmodSync(file, 0o400)
      }
      result.push({ ...artifact, path })
    }
    return result
  }
  links(instanceId: string, ticketId?: string) {
    const task = ticketId && this.index.tasks[ticketId]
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
