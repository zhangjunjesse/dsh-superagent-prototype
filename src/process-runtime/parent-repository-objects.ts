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
const SEARCH_LINE_BYTES = 4096, SEARCH_RESULT_BYTES = 128_000
const utf8Options = { fatal: true, ignoreBOM: true }
const gitFailure = /\b(?:fatal|error|bug|panic):|\b(?:corrupt(?:ed)?|bad object|missing (?:blob|object|tree))\b/i

type ObjectLoad<T> = { value: T } | { controller: AbortController; promise: Promise<T>; waiters: number }

/** A cancelled caller releases only its own wait. Detach the last abandoned load before aborting so a retry can start immediately. */
function sharedLoad<T>(cache: Map<string, ObjectLoad<T>>, key: string, signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const existing = cache.get(key)
  if (existing && 'value' in existing) return Promise.resolve().then(() => {
    signal.throwIfAborted()
    return existing.value
  })
  const start = () => {
    const controller = new AbortController()
    const entry = { controller, promise: load(controller.signal), waiters: 0 }
    cache.set(key, entry)
    void entry.promise.then(value => {
      if (cache.get(key) === entry) cache.set(key, { value })
    }, () => {
      if (cache.get(key) === entry) cache.delete(key)
    })
    return entry
  }
  const entry = existing ?? start()
  entry.waiters++
  return new Promise<T>((resolve, reject) => {
    const cancel = () => {
      reject(signal.reason)
      if (--entry.waiters === 0 && cache.get(key) === entry) {
        cache.delete(key)
        entry.controller.abort()
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    void entry.promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', cancel)
      if (!signal.aborted) entry.waiters--
    })
  })
}

function treeEntry(line: string, recursive: boolean): RepositoryTreeEntry {
  const separator = line.indexOf('\t'), metadata = line.slice(0, separator).split(' ')
  const entry = TreeEntrySchema.parse({ mode: metadata[0], type: metadata[1], object: metadata[2], name: line.slice(separator + 1) })
  if (separator < 0 || (!recursive && entry.name.includes('/')) || entry.name.split('/').some(part => !part || part === '.' || part === '..')
    || (entry.mode === '040000' ? entry.type !== 'tree' : entry.mode === '160000' ? entry.type !== 'commit' : entry.type !== 'blob'))
    throw new Error('The bound repository has an invalid tree entry')
  return entry
}

/** Object-only commands receive neither account credentials nor user Git configuration. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? process.env.Path, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1' }
  for (const name of ['PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[name]) env[name] = process.env[name]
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

/** Find a one-based line without loading the prefix of a large verified file into memory. */
async function lineOffset(file: FileHandle, size: number, line: number, signal: AbortSignal) {
  let offset = 0
  while (line > 1 && offset < size) {
    signal.throwIfAborted()
    const chunk = await readBytes(file, Math.min(size - offset, 65536), offset)
    for (let index = chunk.indexOf(10); index >= 0; index = chunk.indexOf(10, index + 1))
      if (--line === 1) return offset + index + 1
    offset += chunk.length
  }
  return offset
}

/**
 * Reads only exact local commit/tree/blob objects. A blob is hashed against its Git object ID and atomically published once;
 * subsequent pages use file offsets, with path and file-identity checks. Restart validates existing content before reuse.
 * Cache bytes live outside Ticket/SQLite state and are never authority to choose an object or grant read access.
 */
export class ParentRepositoryObjects {
  private readonly blobs = new Map<string, ObjectLoad<CachedBlob>>()
  private readonly trees = new Map<string, ObjectLoad<RepositoryTreeEntry[]>>()
  private readonly roots = new Map<string, ObjectLoad<VerifiedRoot>>()
  private readonly stateDir: string
  constructor(stateDir: string) { this.stateDir = realpathSync.native(stateDir) }

  private async git(directory: string, args: string[], signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted()
    try {
      const result = await exec('git', gitArguments({ directory, args, cwd: this.stateDir }), { cwd: this.stateDir, env: gitEnvironment(),
        encoding: 'buffer', windowsHide: true, timeout: TIMEOUT_MS, signal, maxBuffer: TREE_MAX_BYTES })
      if (gitFailure.test(result.stderr.toString())) throw new Error('Git reported a local object error')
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
    if (previous && 'value' in previous && !sameDirectory(previous.value.identity, identity)) this.roots.delete(commit)
    return sharedLoad(this.roots, commit, signal, token => this.verifyRoot(directory, commit, identity, token))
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
    return sharedLoad(this.trees, object, signal, token => this.readTree(directory, object, token))
  }

  private async readTree(directory: string, object: string, signal: AbortSignal): Promise<RepositoryTreeEntry[]> {
    const output = await this.git(directory, ['ls-tree', '-z', object], signal)
    let text: string
    try { text = new TextDecoder('utf-8', utf8Options).decode(output) } catch { throw new Error('This directory contains a filename that cannot be represented as UTF-8') }
    return text.split('\0').filter(Boolean).map(line => treeEntry(line, false))
  }

  /** Stop Git at the requested page, even for a very large repository. Paths may contain newlines.
   * ls-tree -z emits one NUL field. grep -n --column -z emits path NUL line NUL column NUL content LF. */
  private async *records(directory: string, args: string[], signal: AbortSignal) {
    signal.throwIfAborted()
    const grep = args[0] === 'grep', delimiters = grep ? [0, 0, 0, 10] : [0]
    const operation = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    const child = spawn('git', gitArguments({ directory, args, cwd: this.stateDir }), {
      cwd: this.stateDir, env: gitEnvironment(), windowsHide: true, signal: operation, stdio: ['ignore', 'pipe', 'pipe'],
    })
    // Git can report a missing blob even with exit 0 or 1. Ignore environment warnings and
    // retain only enough of stderr to catch error markers split between chunks.
    let failed = false, tail = '', emitted = false, complete = false
    const failure = () => new Error(grep ? 'Cannot search the bound repository. Check the search expression and local snapshot.'
      : 'Failed to list the bound repository tree locally. No remote fetch is permitted.')
    child.on('error', () => { failed = true })
    child.stderr.on('error', () => { failed = true })
    child.stderr.on('data', (chunk: Buffer) => {
      const diagnostic = tail + chunk.toString()
      if (gitFailure.test(diagnostic)) failed = true
      tail = diagnostic.slice(-32)
    })
    const ended = new Promise<number | null>(resolve => child.once('close', resolve))
    let fields: Buffer[] = [], pending = Buffer.alloc(0), clipped = false, skip = 0
    try {
      for await (const chunk of child.stdout) {
        operation.throwIfAborted()
        if (!Buffer.isBuffer(chunk)) throw new Error('Expected Git output in bytes')
        for (let start = 0; start < chunk.length;) {
          const delimiter = delimiters[fields.length]!, index = chunk.indexOf(delimiter, start)
          const end = index < 0 ? chunk.length : index
          // Retain the match even when it occurs late in a long line, without buffering that entire line.
          const omitted = Math.min(skip, end - start)
          start += omitted; skip -= omitted
          const remaining = (delimiter === 10 ? SEARCH_LINE_BYTES : 65536) - pending.length
          if (end - start > remaining) {
            if (delimiter !== 10) throw new Error('The bound repository has an oversized tree entry')
            clipped = true
          }
          pending = Buffer.concat([pending, chunk.subarray(start, Math.min(end, start + remaining))])
          if (index < 0) break
          fields.push(pending); pending = Buffer.alloc(0)
          if (grep && fields.length === 3) {
            const column = Number(fields[2]!.toString())
            if (!Number.isSafeInteger(column) || column < 1) throw new Error('Invalid Git search column')
            if (column > SEARCH_LINE_BYTES) { skip = column - 1025; clipped = true }
          }
          if (fields.length === delimiters.length) {
            emitted = true
            yield { fields, clipped }
            fields = []; clipped = false; skip = 0
          }
          start = index + 1
        }
      }
      if (fields.length || pending.length) throw failure()
      complete = true
    } finally {
      // The consumer may stop after the first record beyond its page, before Git has finished.
      if (!complete && child.exitCode === null && !child.killed) child.kill()
      const code = await ended
      operation.throwIfAborted()
      const stopped = !complete && (child.signalCode === 'SIGTERM' || child.signalCode === 'SIGPIPE')
      if (failed || !(code === 0 || (grep && code === 1 && !emitted) || stopped)) throw failure()
    }
  }

  async listTree(directory: string, object: string, offset: number, limit: number, signal: AbortSignal) {
    const entries: RepositoryTreeEntry[] = [], decoder = new TextDecoder('utf-8', utf8Options)
    let skipped = 0
    for await (const { fields } of this.records(directory, ['ls-tree', '-r', '-z', ObjectIdSchema.parse(object)], signal)) {
      if (skipped++ < offset) continue
      if (entries.length === limit) return { entries, truncated: true }
      entries.push(treeEntry(decoder.decode(fields[0]!), true))
    }
    return { entries, truncated: false }
  }

  async search(directory: string, object: string,
    input: { pattern: string; regex: boolean; glob?: string; maxMatches: number }, signal: AbortSignal) {
    const args = ['grep', '--no-color', '--no-textconv', '--no-recurse-submodules', '-I', '-n', '--column', '-z',
      input.regex ? '-E' : '-F', '-e', input.pattern, ObjectIdSchema.parse(object), '--']
    if (input.glob) args.push(':(glob)' + (input.glob.includes('/') ? input.glob : '**/' + input.glob))
    const matches: { path: string; line: number; text: string; lineTruncated?: boolean }[] = []
    const decoder = new TextDecoder('utf-8', utf8Options), prefix = object + ':'
    let bytes = 0
    for await (const { fields, clipped } of this.records(directory, args, signal)) {
      const name = decoder.decode(fields[0]!), line = Number(fields[1]!.toString()), content = fields[3]!
      if (!name.startsWith(prefix) || !Number.isSafeInteger(line) || line < 1) throw new Error('Invalid Git search result')
      if (content.includes(0)) continue
      let text, start = 0
      if (Number(fields[2]!.toString()) > SEARCH_LINE_BYTES)
        while (start < 3 && (content[start]! & 0xc0) === 0x80) start++
      try { text = new TextDecoder('utf-8', utf8Options).decode(content.subarray(start), { stream: clipped }) }
      catch { continue } // Non-UTF-8 bytes are not text. The byte reader is still available.
      bytes += fields[0]!.length + content.length
      if (matches.length === input.maxMatches || bytes > SEARCH_RESULT_BYTES) return { matches, truncated: true }
      matches.push({ path: name.slice(prefix.length), line, text: text.replace(/\r$/, ''), ...(clipped && { lineTruncated: true }) })
    }
    return { matches, truncated: false }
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
    return sharedLoad(this.blobs, object, signal, token => this.materialize(directory, object, token))
  }

  private discardBlob(object: string, cached: CachedBlob): void {
    const current = this.blobs.get(object)
    if (current && 'value' in current && current.value === cached) this.blobs.delete(object)
  }

  /** Byte pages use direct offsets. Optional line ranges scan only as far as the requested start. */
  async blob(directory: string, object: string, offset: number, limit: number, signal: AbortSignal,
    lines?: { startLine: number; endLine?: number }) {
    const cached = await this.cached(directory, object, signal)
    signal.throwIfAborted(); physical(await this.cacheRoot(), true); physical(cached.directory, true); physical(cached.content, false)
    const file = await open(cached.content, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const identity = await file.stat({ bigint: true })
      if (!sameFile(cached.identity, identity)) { this.discardBlob(object, cached); throw new Error('The verified repository blob cache changed; refusing stale content') }
      const sample = await readBytes(file, Math.min(8000, cached.bytes), 0)
      if (lines) offset = await lineOffset(file, cached.bytes, lines.startLine, signal)
      let page = await readBytes(file, Math.min(limit, Math.max(0, cached.bytes - offset)), offset), end = cached.bytes
      if (lines?.endLine !== undefined) {
        let line = lines.startLine
        for (let index = page.indexOf(10); index >= 0; index = page.indexOf(10, index + 1)) {
          if (line++ === lines.endLine) { page = page.subarray(0, index + 1); end = offset + page.length; break }
        }
      }
      signal.throwIfAborted()
      if (!sameFile(identity, await file.stat({ bigint: true }))) { this.discardBlob(object, cached); throw new Error('The verified repository blob cache changed during its read') }
      return { sample, page, bytes: cached.bytes, offset, end }
    } finally { await file.close() }
  }
}
