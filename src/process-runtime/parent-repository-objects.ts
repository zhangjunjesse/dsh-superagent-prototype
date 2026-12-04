/** Hardened local Git-object access and atomic, content-addressed blob pages for parent repositories. */
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, readFileSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

const ObjectIdSchema = z.string().regex(/^[a-f0-9]{40}$/)
const TreeEntrySchema = z.object({
  mode: z.enum(['040000', '100644', '100755', '120000', '160000']),
  type: z.enum(['tree', 'blob', 'commit']), object: ObjectIdSchema, name: z.string().min(1),
}).strict()
export type RepositoryTreeEntry = z.infer<typeof TreeEntrySchema>
const CacheSchema = z.object({ version: z.literal(1), object: ObjectIdSchema, bytes: z.number().int().nonnegative().safe() }).strict()
type CachedBlob = { directory: string; content: string; bytes: number; identity: BigIntStats }
type VerifiedRoot = { directory: string; object: string; identity: BigIntStats }
const ByteCountSchema = z.string().regex(/^(?:0|[1-9]\d*)$/).transform(Number).pipe(z.number().int().nonnegative().safe())
const exec = promisify(execFile)
const TIMEOUT_MS = 15_000, TREE_MAX_BYTES = 16 * 1024 * 1024

/** Object-only commands receive neither account credentials nor user Git configuration. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? process.env.Path, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1' }
  for (const name of ['PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[name]) env[name] = process.env[name]
  return env
}
function gitArguments(input: { directory: string; args: string[]; cwd: string }): string[] {
  // Git's setup.c can reject a long absolute GIT_DIR even when longpaths is enabled. This stays inside the trusted state cwd.
  const directory = relative(input.cwd, input.directory)
  if (!directory || directory === '..' || directory.startsWith(`..${sep}`) || isAbsolute(directory)) throw new Error('Repository object path is outside its managed state')
  return ['--no-replace-objects', `--git-dir=${directory}`, '-c', 'protocol.allow=never', '-c', 'credential.helper=',
    '-c', 'core.askPass=', '-c', 'core.fsmonitor=false', '-c', 'core.longpaths=true', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...input.args]
}
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}
function sameDirectory(a: BigIntStats, b: BigIntStats): boolean {
  return a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}
function physical(path: string, directory: boolean): void {
  if (relative(path, realpathSync.native(path)) !== '' || (directory ? !statSync(path).isDirectory() : !statSync(path).isFile()))
    throw new Error('Managed repository content was redirected outside its verified path')
}
async function readBytes(file: FileHandle, bytes: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(bytes)
  let offset = 0
  while (offset < bytes) {
    const result = await file.read(buffer, offset, bytes - offset, position + offset)
    if (!result.bytesRead) throw new Error('The verified repository blob cache changed during its read')
    offset += result.bytesRead
  }
  return buffer
}

/**
 * Reads only exact local commit/tree/blob objects. A blob is hashed against its Git object ID and atomically published once;
 * subsequent pages use file offsets, with path and file-identity checks. Restart validates existing content before reuse.
 * Cache bytes live outside Ticket/SQLite state and are never authority to choose an object or grant read access.
 */
export class ParentRepositoryObjects {
  private readonly blobs = new Map<string, Promise<CachedBlob>>()
  private readonly trees = new Map<string, Promise<RepositoryTreeEntry[]>>()
  private readonly roots = new Map<string, Promise<VerifiedRoot>>()
  private readonly stateDir: string
  constructor(stateDir: string) { this.stateDir = realpathSync.native(stateDir) }

  private async git(directory: string, args: string[], signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted()
    try {
      const result = await exec('git', gitArguments({ directory, args, cwd: this.stateDir }), { cwd: this.stateDir, env: gitEnvironment(),
        encoding: 'buffer', windowsHide: true, timeout: TIMEOUT_MS, signal, maxBuffer: TREE_MAX_BYTES })
      return result.stdout
    } catch (error) {
      signal.throwIfAborted()
      const diagnostic = error instanceof Error && 'stderr' in error && (typeof error.stderr === 'string' || Buffer.isBuffer(error.stderr))
        ? error.stderr.toString() : ''
      if (process.platform === 'win32' && directory.length >= 240
        && /\$GIT_DIR.*too big|not a git repository|Unable to read current working directory|[Ff]ile(?:name| name) too long/.test(diagnostic))
        throw new Error('The bound snapshot is unavailable at this Windows directory depth: local Git cannot open it. Its original ticket binding is preserved; no remote fetch is permitted')
      throw new Error('The bound repository object could not be read locally (missing, corrupt, timed out or oversized directory); no remote fetch is permitted')
    }
  }

  /** Require the physically owned bare cache and the exact commit, without replacement refs or remote reads. */
  async root(commit: string, signal: AbortSignal): Promise<{ directory: string; object: string }> {
    signal.throwIfAborted()
    const root = join(this.stateDir, 'parent-repositories'), directory = join(root, ObjectIdSchema.parse(commit))
    try { physical(this.stateDir, true); physical(root, true); physical(directory, true) }
    catch { throw new Error('The bound project repository snapshot is unavailable in the managed cache') }
    const identity = statSync(directory, { bigint: true }), previous = this.roots.get(commit)
    if (previous) {
      const verified = await previous
      signal.throwIfAborted()
      if (sameDirectory(verified.identity, identity)) return verified
      this.roots.delete(commit)
    }
    const operation = this.verifyRoot(directory, commit, identity, signal)
    this.roots.set(commit, operation)
    try { return await operation }
    catch (error) { if (this.roots.get(commit) === operation) this.roots.delete(commit); throw error }
  }

  private async verifyRoot(directory: string, commit: string, identity: BigIntStats, signal: AbortSignal): Promise<VerifiedRoot> {
    if ((await this.git(directory, ['rev-parse', '--is-bare-repository'], signal)).toString().trim() !== 'true'
      || (await this.git(directory, ['cat-file', '-t', commit], signal)).toString().trim() !== 'commit')
      throw new Error('The bound project repository must be a local bare repository with its exact selected commit')
    const object = ObjectIdSchema.parse((await this.git(directory, ['rev-parse', '--verify', `${commit}^{tree}`], signal)).toString().trim())
    if (!sameDirectory(identity, statSync(directory, { bigint: true }))) throw new Error('The managed repository changed while its root was being verified')
    return { directory, object, identity }
  }

  async tree(directory: string, object: string, signal: AbortSignal): Promise<RepositoryTreeEntry[]> {
    const operation = this.trees.get(object) ?? this.readTree(directory, object, signal)
    this.trees.set(object, operation)
    try { return await operation }
    catch (error) { if (this.trees.get(object) === operation) this.trees.delete(object); throw error }
  }

  private async readTree(directory: string, object: string, signal: AbortSignal): Promise<RepositoryTreeEntry[]> {
    const output = await this.git(directory, ['ls-tree', '-z', object], signal)
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(output) } catch { throw new Error('This directory contains a filename that cannot be represented as UTF-8') }
    return text.split('\0').filter(Boolean).map(line => {
      const separator = line.indexOf('\t'), metadata = line.slice(0, separator).split(' ')
      const entry = TreeEntrySchema.parse({ mode: metadata[0], type: metadata[1], object: metadata[2], name: line.slice(separator + 1) })
      if (separator < 0 || entry.name.includes('/') || entry.name === '.' || entry.name === '..'
        || (entry.mode === '040000' ? entry.type !== 'tree' : entry.mode === '160000' ? entry.type !== 'commit' : entry.type !== 'blob'))
        throw new Error('The bound repository has an invalid tree entry')
      return entry
    })
  }

  private async cacheRoot(): Promise<string> {
    physical(this.stateDir, true)
    const root = join(this.stateDir, 'parent-repository-blobs')
    await mkdir(root, { recursive: true, mode: 0o700 }); physical(root, true)
    return root
  }

  private async existing(directory: string, object: string, signal: AbortSignal): Promise<CachedBlob> {
    const operation = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    physical(directory, true)
    const content = join(directory, 'content'), proof = join(directory, 'proof.json')
    physical(content, false); physical(proof, false)
    const manifest = CacheSchema.parse(JSON.parse(readFileSync(proof, 'utf8')))
    if (manifest.object !== object) throw new Error('Repository blob cache has a different source object')
    const file = await open(content, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const identity = await file.stat({ bigint: true })
      if (identity.size !== BigInt(manifest.bytes)) throw new Error('Repository blob cache size does not match its verified source')
      const hash = createHash('sha1').update(`blob ${manifest.bytes}\0`)
      for await (const chunk of file.createReadStream({ autoClose: false, signal: operation })) { operation.throwIfAborted(); hash.update(chunk) }
      if (hash.digest('hex') !== object || !sameFile(identity, await file.stat({ bigint: true })))
        throw new Error('Repository blob cache no longer matches its verified source object')
      return { directory, content, bytes: manifest.bytes, identity }
    } finally { await file.close() }
  }

  private async materialize(directory: string, object: string, signal: AbortSignal): Promise<CachedBlob> {
    const root = await this.cacheRoot(), destination = join(root, ObjectIdSchema.parse(object))
    try { statSync(destination); return await this.existing(destination, object, signal) }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    const bytes = ByteCountSchema.parse((await this.git(directory, ['cat-file', '-s', object], signal)).toString().trim())
    const staging = join(root, `${object}.${randomUUID()}.tmp`)
    await mkdir(staging, { mode: 0o700 })
    const operation = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    try {
      const file = await open(join(staging, 'content'), 'wx', 0o600)
      const child = spawn('git', gitArguments({ directory, args: ['cat-file', 'blob', object], cwd: this.stateDir }), { cwd: this.stateDir,
        env: gitEnvironment(), windowsHide: true, signal: operation, stdio: ['ignore', 'pipe', 'ignore'] })
      const ended = new Promise<void>((resolve, reject) => {
        child.once('error', () => reject(operation.aborted ? operation.reason : new Error('The bound repository blob could not be read locally')))
        child.once('close', code => code === 0 ? resolve() : reject(new Error('The bound repository blob is missing or corrupt; no remote fetch is permitted')))
      })
      // Its event may precede the stream end; the normal awaited path below still propagates the failure.
      void ended.catch(() => {})
      try {
        const hash = createHash('sha1').update(`blob ${bytes}\0`)
        let written = 0
        for await (const chunk of child.stdout) {
          operation.throwIfAborted()
          if (!Buffer.isBuffer(chunk)) throw new Error('Repository blob output was not bytes')
          hash.update(chunk); written += chunk.length
          if (written > bytes) throw new Error('Repository blob changed its declared source size')
          await file.writeFile(chunk)
        }
        await ended; operation.throwIfAborted()
        if (written !== bytes || hash.digest('hex') !== object) throw new Error('Repository blob does not match its exact Git object ID')
        await file.sync()
      } finally { child.kill(); await ended.catch(() => {}); await file.close() }
      const proof = await open(join(staging, 'proof.json'), 'wx', 0o600)
      try { await proof.writeFile(JSON.stringify({ version: 1, object, bytes })); await proof.sync() } finally { await proof.close() }
      operation.throwIfAborted()
      await rename(staging, destination)
      physical(destination, true); physical(join(destination, 'content'), false)
      const identity = await open(join(destination, 'content'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try { return { directory: destination, content: join(destination, 'content'), bytes, identity: await identity.stat({ bigint: true }) } }
      finally { await identity.close() }
    } finally {
      // The UUID staging directory was created above under the verified cache root; failed work never becomes a usable entry.
      await rm(staging, { recursive: true, force: true })
    }
  }

  private async cached(directory: string, object: string, signal: AbortSignal): Promise<CachedBlob> {
    const operation = this.blobs.get(object) ?? this.materialize(directory, object, signal)
    this.blobs.set(object, operation)
    try { return await operation }
    catch (error) { if (this.blobs.get(object) === operation) this.blobs.delete(object); throw error }
  }

  /** Constant-size direct reads after the first verified materialization; no full-blob re-read for subsequent pages. */
  async blob(directory: string, object: string, offset: number, limit: number, signal: AbortSignal) {
    const cached = await this.cached(directory, object, signal)
    signal.throwIfAborted(); physical(await this.cacheRoot(), true); physical(cached.directory, true); physical(cached.content, false)
    const file = await open(cached.content, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const identity = await file.stat({ bigint: true })
      if (!sameFile(cached.identity, identity)) { this.blobs.delete(object); throw new Error('The verified repository blob cache changed; refusing stale content') }
      const sample = await readBytes(file, Math.min(8000, cached.bytes), 0)
      const page = await readBytes(file, Math.min(limit, Math.max(0, cached.bytes - offset)), offset)
      signal.throwIfAborted()
      if (!sameFile(identity, await file.stat({ bigint: true }))) { this.blobs.delete(object); throw new Error('The verified repository blob cache changed during its read') }
      return { sample, page, bytes: cached.bytes }
    } finally { await file.close() }
  }
}
