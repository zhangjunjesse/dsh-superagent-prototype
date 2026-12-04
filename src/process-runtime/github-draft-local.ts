/** The development organization owns local Git evidence. Only certified Git objects cross to the connection owner. */
import { spawn } from 'node:child_process'
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { Store } from '../app/store.ts'
import { executable } from '../deployment.ts'
import { GithubDraftBranchSchema } from '../github-draft-refs.ts'
import { workerBin } from '../infra/environment.ts'
import { family } from '../kv.ts'
import { draftEvidenceLimits, GithubDraftFileEvidenceSchema, isDraftFileText, type GithubDraftFileEvidence } from './delegation-contract.ts'
import { GithubDraftSeedSchema, type GithubDraftCandidate, type GithubDraftLocalProof, type GithubDraftObservation, type GithubDraftSeed } from './github-draft-contract.ts'

type Actor = { ticketId: string; assignmentId: string; directory: string; check?(): void }
type Candidate = GithubDraftCandidate & { ticketId: string }
type Pack = GithubDraftSeed['seed']
type ChangedPath = GithubDraftFileEvidence['changes'][number]
type Head = { ref: string; sha: string }
type CommitEvidence = { ticketId: string; operationId: string; assignmentId: string; tree: string; parent: string }
type PendingCommit = { id: string; from: Head; candidateSha: string; paths: string[]; message: string; before: string; after: string }
type Workspace = GithubDraftSeed & { ticketId: string; directory: string; storage?: string; windowsLongPaths?: boolean; path: string; identity: string; gitIdentity: string;
  pending?: PendingCommit; last?: { candidateSha: string; paths: string[]; message: string }; frozen?: { sha: string; proof: GithubDraftLocalProof; evidence?: GithubDraftFileEvidence } }
const workspaces = family<Workspace>('process-runtime:github-draft-local:workspace:')
const prepared = family<Workspace>('process-runtime:github-draft-local:prepared:')
const receipts = family<CommitEvidence, [string, string]>('process-runtime:github-draft-local:commit:', (ticket, sha) => JSON.stringify([ticket, sha]))
const jobs = new Map<string, Promise<unknown>>()
const shaPattern = /^[a-f0-9]{40}$/
const digest = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')
const none = () => {}
function objectId(value: string): string {
  if (!shaPattern.test(value)) throw new Error('本单 Git 对象的完整 SHA 无效。')
  return value
}
function ids(raw: string): string[] { return raw.trim() ? raw.trim().split(/\r?\n/).map(objectId) : [] }
/** Render repository-controlled paths and text as single-line JSON data, including Markdown and directional delimiters. */
export function quoteDraftFileData(value: string): string {
  return JSON.stringify(value).replace(/[<>`[\]\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
}
function atOrInside(root: string, item: string): boolean {
  const path = relative(root, item)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}
function physical(path: string, kind: 'file' | 'directory'): string {
  const stat = lstatSync(path, { bigint: true })
  if (stat.isSymbolicLink() || !(kind === 'directory' ? stat.isDirectory() : stat.isFile()) || relative(path, realpathSync.native(path)) !== '')
    throw new Error('工单 Git 路径已重新指向其他位置。')
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}
function ordinaryFile(path: string): Buffer { physical(path, 'file'); return readFileSync(path) }
function folder(path: string): void { mkdirSync(path, { recursive: true, mode: 0o700 }); physical(path, 'directory') }
function synced(path: string, data: Buffer | string): void {
  const descriptor = openSync(path, 'wx', 0o600)
  try { writeFileSync(descriptor, data); fsyncSync(descriptor) } finally { closeSync(descriptor) }
}
function stamp(descriptor: number): string {
  const stat = fstatSync(descriptor, { bigint: true })
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}
function fileProof(descriptor: number): Pack {
  const before = stamp(descriptor), buffer = Buffer.alloc(256 * 1024), hash = createHash('sha256')
  let bytes = 0, count = 0
  while ((count = readSync(descriptor, buffer, 0, buffer.length, bytes)) > 0) { hash.update(buffer.subarray(0, count)); bytes += count }
  if (before !== stamp(descriptor)) throw new Error('Git 对象包在读取时已变化。')
  return { sha256: hash.digest('hex'), bytes }
}
function packFile(root: string, pack: Pack): string { return join(root, `${pack.sha256}.pack`) }
function verifiedPack(root: string, pack: Pack): number {
  if (!/^[a-f0-9]{64}$/.test(pack.sha256) || !Number.isSafeInteger(pack.bytes) || pack.bytes <= 0) throw new Error('Git 对象包登记无效。')
  physical(root, 'directory')
  const path = packFile(root, pack); physical(path, 'file')
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!fstatSync(descriptor).isFile() || fstatSync(descriptor).size !== pack.bytes || fileProof(descriptor).sha256 !== pack.sha256)
      throw new Error('Git 对象包的长度或 SHA-256 与登记不符。')
    return descriptor
  } catch (error) { closeSync(descriptor); throw error }
}

/** Publish a complete immutable file with one same-volume link; a power loss cannot expose a partial pack or index. */
function installFile(source: string, target: string): void {
  const temp = join(dirname(target), `.sj-${randomUUID()}.tmp`)
  try {
    copyFileSync(source, temp, constants.COPYFILE_EXCL)
    // Git marks .idx files read-only on Windows. Only our private new copy is opened for a durable flush.
    chmodSync(temp, 0o600)
    const descriptor = openSync(temp, 'r+')
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
    try { linkSync(temp, target) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      physical(target, 'file')
      const current = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)), expected = openSync(source, 'r')
      try {
        if (fstatSync(current).size !== fstatSync(expected).size || fileProof(current).sha256 !== fileProof(expected).sha256)
          throw new Error('已存在的 Git 包或索引与本单已核实的对象不一致。')
      } finally { closeSync(current); closeSync(expected) }
    }
  } finally { rmSync(temp, { force: true }) }
}

type GitIO = { input?: string | number; output?: number; index?: string; worktree?: string; identity?: string }
/** Every Git command starts in a private, host-created repository. The editable checkout's config is never loaded. */
class LocalGit {
  private program?: string
  constructor(private readonly stateDir: string) {}

  run(cwd: string, args: string[], io: GitIO = {}): Promise<string> {
    return this.read(cwd, args, io).then(bytes => bytes.toString('utf8').trimEnd())
  }

  read(cwd: string, args: string[], io: GitIO = {}, prefixBytes?: number): Promise<Buffer> {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? process.env.Path, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_LITERAL_PATHSPECS: '1', GIT_AUTHOR_NAME: 'SuperJarvis Worker', GIT_COMMITTER_NAME: 'SuperJarvis Worker',
      GIT_AUTHOR_EMAIL: `worker.${io.identity ?? 'local'}@superjarvis.invalid`, GIT_COMMITTER_EMAIL: `worker.${io.identity ?? 'local'}@superjarvis.invalid`,
      ...(io.index && { GIT_INDEX_FILE: io.index }) }
    for (const key of ['PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]
    const options = ['--no-replace-objects', '-c', 'core.longpaths=true', '-c', `core.hooksPath=${join(this.stateDir, 'github-draft-local', 'disabled-hooks')}`, '-c', 'credential.helper=',
      '-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'gc.auto=0', '-c', 'core.fsync=all',
      '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false']
    if (io.worktree) options.push('--git-dir=.', `--work-tree=${io.worktree}`)
    const program = this.program ??= executable('git', process.env.PATH ?? process.env.Path ?? '', workerBin(this.stateDir))
    return new Promise((resolveResult, reject) => {
      const input = typeof io.input === 'number' ? io.input : 'pipe'
      const child = spawn(program, [...options, ...args], { cwd, env, windowsHide: true, timeout: 180_000, stdio: [input, io.output ?? 'pipe', 'ignore'] })
      const chunks: Buffer[] = []; let bytes = 0
      child.stdout?.on('data', (chunk: Buffer) => {
        if (prefixBytes !== undefined) {
          if (bytes < prefixBytes) chunks.push(chunk.subarray(0, prefixBytes - bytes))
        } else if (bytes + chunk.length > 128 * 1024 * 1024) child.kill()
        else chunks.push(chunk)
        bytes += chunk.length
      })
      child.stdin?.on('error', none); child.stdin?.end(typeof io.input === 'string' ? io.input : undefined)
      child.once('error', () => reject(new Error('本地 Git 进程无法启动。')))
      child.once('close', code => code === 0 && (prefixBytes !== undefined || bytes <= 128 * 1024 * 1024) ? resolveResult(Buffer.concat(chunks))
        : reject(new Error(`本单 Git ${args[0]} 未完成，已保留现有内容。`)))
    })
  }
}

function selectedPaths(paths: string[], worktree: string): string[] {
  if (!Array.isArray(paths) || !paths.length) throw new Error('请明确选择本单要提交的文件。')
  for (const path of paths) {
    if (typeof path !== 'string' || !path || /[\0\\:]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..' || /^\.git(?:[ .]*|~\d+)$/i.test(p)))
      throw new Error('提交路径必须是检出内明确指定的文件。')
    for (let parent = dirname(join(worktree, path)); parent !== worktree; parent = dirname(parent)) if (existsSync(parent)) physical(parent, 'directory')
    try { if (lstatSync(join(worktree, path)).isDirectory()) throw new Error('请选择文件，不能将整个目录加入本单提交。') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return [...new Set(paths)].sort()
}
function publicHead(metadata: string): Head {
  const line = ordinaryFile(join(metadata, 'HEAD')).toString().trim()
  if (shaPattern.test(line)) return { ref: 'HEAD', sha: line }
  const prefix = 'ref: refs/heads/'
  if (!line.startsWith(prefix) || !GithubDraftBranchSchema.safeParse(line.slice(prefix.length)).success) throw new Error('工单检出的 HEAD 已指向未知引用。')
  const ref = line.slice(5), file = join(metadata, ref)
  if (existsSync(file)) return { ref, sha: objectId(ordinaryFile(file).toString().trim()) }
  const packed = join(metadata, 'packed-refs'), item = existsSync(packed) && ordinaryFile(packed).toString().split(/\r?\n/).find(row => row.slice(41) === ref)
  if (item) return { ref, sha: objectId(item.slice(0, 40)) }
  throw new Error('工单检出处于尚无提交的分支。')
}

/** Uses real Git commits, an independent writable checkout and immutable SQLite ownership receipts for each ticket. */
export class GithubDraftLocal {
  private readonly root: string
  private readonly packs: string
  private readonly git: LocalGit
  constructor(private readonly store: Store, stateDir: string) {
    const state = realpathSync.native(stateDir)
    this.root = join(state, 'github-draft-local'); this.packs = join(state, 'github-draft-packs'); this.git = new LocalGit(state)
    if (process.platform === 'win32') for (const key of store.keys(workspaces)) {
      const row = store.get<Workspace>(key)
      if (row && key === workspaces(row.ticketId) && !row.windowsLongPaths) {
        try { this.upgradeWindowsCheckout(row) } catch { /* A busy or moved historical checkout is rechecked on its own next preparation. */ }
      }
    }
  }

  private repo(row: Workspace): string {
    const name = row.storage ?? digest(row.ticketId).slice(0, 32)
    if (name !== basename(name) || name === '.' || name === '..') throw new Error('本单受管 Git 仓库位置无效。')
    const path = join(this.root, name); physical(path, 'directory'); return path
  }
  private async exclusive<T>(ticket: string, run: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([this.root, ticket]), work = (jobs.get(key) ?? Promise.resolve()).catch(none).then(run)
    jobs.set(key, work)
    try { return await work } catch (error) {
      if (error instanceof Error && 'code' in error) {
        const code = typeof error.code === 'string' && /^[A-Z_]{2,35}$/.test(error.code) ? `（${error.code}）` : ''
        throw new Error(`工单 Git 存储无法安全读写${code}，已保留原有工作。`)
      }
      throw error
    } finally { if (jobs.get(key) === work) jobs.delete(key) }
  }
  hasWorkspace(ticketId: string, repository: string, head: string, base: string): boolean {
    const row = this.store.get(workspaces(ticketId))
    return !!row && row.repository.toLowerCase() === repository.toLowerCase() && row.head === head && row.base === base
  }
  assertObservation(ticketId: string, observation: GithubDraftObservation): void {
    const row = this.store.get(workspaces(ticketId))
    if (!row || !this.hasWorkspace(ticketId, observation.repository, observation.head, observation.base) || observation.baseSha !== row.baseSha ||
      observation.headSha !== row.headSha && !(observation.headSha !== null && observation.headSha === row.frozen?.sha))
      throw new Error('来源分支或比较基线与本单登记和已冻结的候选不符。')
  }
  private actor(input: Actor): string {
    input.check?.()
    if (!input.ticketId || !input.assignmentId || !isAbsolute(input.directory)) throw new Error('本地 Git 缺少真实工单、当前派工或执行目录。')
    if (!lstatSync(input.directory).isDirectory()) throw new Error('本单执行目录已被重新指向其他位置。')
    const site = realpathSync.native(input.directory); physical(site, 'directory')
    if ([this.root, this.packs].some(path => atOrInside(path, site) || atOrInside(site, path))) throw new Error('研发工单工作目录与受管 Git 存储重叠。')
    return site
  }
  private workspace(input: Actor): Workspace {
    const dir = this.actor(input), row = this.store.get(workspaces(input.ticketId))
    if (!row || relative(row.directory, dir) !== '') throw new Error('当前工单缺少在此目录登记的 Git 检出。')
    physical(this.root, 'directory'); physical(this.packs, 'directory')
    return row
  }
  private checkout(row: Workspace): string {
    const cwd = join(row.directory, row.path)
    if (physical(cwd, 'directory') !== row.identity || physical(join(cwd, '.git'), 'directory') !== row.gitIdentity)
      throw new Error('已登记的 Git 检出身份发生变化。')
    return cwd
  }

  /** An old checkout's editable config is copied as data; includes, hooks and other user settings are never executed here. */
  private upgradeWindowsCheckout(row: Workspace): void {
    if (process.platform !== 'win32' || row.windowsLongPaths) return
    const metadata = join(this.checkout(row), '.git'), config = join(metadata, 'config'), before = ordinaryFile(config)
    const setting = Buffer.from('\n\n[core]\n\tlongpaths = true\n'), source = join(metadata, `sj-longpaths-${digest(row.ticketId).slice(0, 16)}`), lock = config + '.lock'
    if (!before.subarray(-setting.length).equals(setting)) {
      const next = Buffer.concat([before, setting])
      if (!existsSync(source)) synced(source, next)
      const identity = physical(source, 'file')
      if (!ordinaryFile(source).equals(next)) throw new Error('检出配置已变化，已保留现有 Windows Git 设置。')
      try {
        try { linkSync(source, lock) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || physical(lock, 'file') !== identity) throw new Error('检出的 Git 配置正由其他命令更新。')
        }
        if (!ordinaryFile(config).equals(before)) throw new Error('检出配置已并发变化，已保留现有设置。')
        renameSync(lock, config)
      } finally {
        if (existsSync(lock) && physical(lock, 'file') === identity) unlinkSync(lock)
        if (existsSync(source) && physical(source, 'file') === identity) unlinkSync(source)
      }
    }
    row.windowsLongPaths = true; this.store.set(workspaces(row.ticketId), row)
  }

  private samePreparation(row: Workspace, seed: GithubDraftSeed, directory: string): void {
    if (relative(row.directory, directory) || row.operationId !== seed.operationId || row.baseSha !== seed.baseSha || row.headSha !== seed.headSha ||
      row.repository.toLowerCase() !== seed.repository.toLowerCase() || row.head !== seed.head || row.base !== seed.base)
      throw new Error('本单已经绑定其他仓库、分支、版本或执行目录。')
  }
  private publishPrepared(row: Workspace, check: () => void) {
    const target = join(row.directory, row.path), staging = join(row.directory, '.' + row.path + '.preparing')
    check()
    if (!existsSync(target)) {
      if (physical(staging, 'directory') !== row.identity || physical(join(staging, '.git'), 'directory') !== row.gitIdentity)
        throw new Error('待发布的本单 Git 检出发生变化。')
      renameSync(staging, target)
    }
    this.checkout(row); this.store.atomic(() => { this.store.set(workspaces(row.ticketId), row); this.store.delete(prepared(row.ticketId)) })
    this.upgradeWindowsCheckout(row)
    return { baseSha: row.baseSha, headSha: row.headSha, worktree: row.path }
  }

  async prepare(input: Actor & GithubDraftSeed): Promise<{ baseSha: string; headSha: string | null; worktree: string }> {
    return this.exclusive(input.ticketId, async () => {
      const directory = this.actor(input)
      const { ticketId, assignmentId: _assignment, directory: _directory, check, ...raw } = input, seed = GithubDraftSeedSchema.parse(raw)
      const existing = this.store.get(workspaces(ticketId))
      if (existing) {
        this.samePreparation(existing, seed, directory)
        this.checkout(existing); check?.(); this.upgradeWindowsCheckout(existing); return { baseSha: existing.baseSha, headSha: existing.headSha, worktree: existing.path }
      }
      const pending = this.store.get(prepared(ticketId))
      if (pending) { this.samePreparation(pending, seed, directory); return this.publishPrepared(pending, check ?? none) }
      folder(this.root); folder(this.packs)
      const descriptor = verifiedPack(this.packs, seed.seed), seedStamp = stamp(descriptor)
      const repo = mkdtempSync(join(this.root, 'objects-')), stage = mkdtempSync(join(this.root, 'prepare-')), build = join(stage, 'work')
      const path = `github-project-${randomUUID().slice(0, 12)}`, staging = join(directory, '.' + path + '.preparing')
      let registered = false, stagingIdentity: string | undefined
      try {
        await this.git.run(repo, ['init', '--quiet', '--bare', '--template='])
        await this.git.run(repo, ['index-pack', '--stdin', '--strict'], { input: descriptor })
        if (stamp(descriptor) !== seedStamp) throw new Error('工单基础包在导入时已变化。')
        const revisions = [...new Set([seed.baseSha, ...(seed.headSha ? [seed.headSha] : [])])]
        await this.git.run(repo, ['fsck', '--strict', '--full', '--no-reflogs', '--no-dangling', ...revisions])
        for (const id of revisions)
          if (await this.git.run(repo, ['cat-file', '-t', id]) !== 'commit') throw new Error('本单基础包缺少已核实的 Git 提交。')
        const expected = new Set(ids(await this.git.run(repo, ['rev-list', '--objects', '--no-object-names', ...revisions])))
        const supplied = ids(await this.git.run(repo, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']))
        if (supplied.length !== expected.size || supplied.some(id => !expected.has(id))) throw new Error('Git 基础包含有授权分支历史之外的对象。')
        await this.git.run(repo, ['update-ref', 'refs/heads/seed', seed.baseSha])
        folder(build); await this.git.run(build, ['init', '--quiet', '--template=', '--initial-branch=work'])
        if (process.platform === 'win32') await this.git.run(build, ['config', '--local', 'core.longpaths', 'true'])
        await cp(join(repo, 'objects'), join(build, '.git', 'objects'), { recursive: true })
        await this.git.run(build, ['reset', '--hard', seed.baseSha])
        check?.()
        // No existing file is opened for writing, including an older dirty checkout under this task directory.
        mkdirSync(staging, { mode: 0o700 }); stagingIdentity = physical(staging, 'directory')
        for (const name of readdirSync(build)) await cp(join(build, name), join(staging, name), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true })
        const row: Workspace = { ...seed, ticketId, directory, storage: basename(repo), path, identity: stagingIdentity,
          gitIdentity: physical(join(staging, '.git'), 'directory'), ...(process.platform === 'win32' && { windowsLongPaths: true }) }
        check?.(); this.store.set(prepared(ticketId), row); registered = true
        return this.publishPrepared(row, check ?? none)
      } finally {
        closeSync(descriptor); rmSync(stage, { recursive: true, force: true })
        if (!registered) {
          rmSync(repo, { recursive: true, force: true })
          if (stagingIdentity && existsSync(staging) && physical(staging, 'directory') === stagingIdentity) rmSync(staging, { recursive: true, force: true })
        }
      }
    })
  }

  assertCandidate(input: Candidate): void {
    const row = this.store.get(workspaces(input.ticketId)), receipt = this.store.get(receipts(input.ticketId, objectId(input.candidateSha)))
    if (!row || !this.hasWorkspace(input.ticketId, input.repository, input.head, input.base) || row.baseSha !== input.baseSha ||
      !receipt || receipt.ticketId !== input.ticketId || receipt.operationId !== row.operationId) throw new Error(`缺少本工单对候选 ${input.candidateSha} 的提交产生记录，已阻止上传。`)
    if (row.pending?.candidateSha === input.candidateSha) throw new Error('本单提交仍待完成本地检出登记，请先恢复原提交。')
    if (row.frozen && row.frozen.sha !== input.candidateSha) throw new Error(`本工单已经冻结候选 ${row.frozen.sha}。`)
  }

  private async ownedRange(row: Workspace, candidate: string): Promise<string[]> {
    const lines = await this.git.run(this.repo(row), ['log', '--reverse', '--topo-order', '--format=%H %T %P', candidate, '^' + row.baseSha])
    const commits: string[] = []
    for (const line of lines ? lines.split(/\r?\n/) : []) {
      const fields = line.split(' '), commit = objectId(fields[0]!)
      const receipt = this.store.get(receipts(row.ticketId, commit))
      if (!receipt || receipt.operationId !== row.operationId || receipt.ticketId !== row.ticketId ||
        fields.length !== 3 || fields[1] !== receipt.tree || fields[2] !== receipt.parent)
        throw new Error(`新增历史含有缺少本单产生记录的提交 ${commit}，已阻止上传。`)
      commits.push(commit)
    }
    return commits
  }

  private async makePack(row: Workspace, sha: string, stage: string): Promise<{ pack: Pack; name: string }> {
    const repo = this.repo(row), list = ids(await this.git.run(repo, ['rev-list', '--objects', '--no-object-names', sha, '^' + row.baseSha]))
    const path = join(stage, 'candidate.pack'), fd = openSync(path, 'wx+', 0o600)
    let pack: Pack
    try {
      await this.git.run(repo, ['pack-objects', '--stdout', '--threads=1', '--no-reuse-delta', '--no-reuse-object'], { input: list.join('\n') + '\n', output: fd })
      fsyncSync(fd); pack = fileProof(fd)
    } finally { closeSync(fd) }
    const name = objectId(await this.git.run(repo, ['index-pack', path]))
    return { pack, name }
  }

  frozenEvidence(input: Candidate, operationId: string): GithubDraftFileEvidence | undefined {
    const row = this.store.get(workspaces(input.ticketId))
    if (row?.operationId !== operationId || row.frozen?.sha !== input.candidateSha || row.baseSha !== input.baseSha ||
      row.repository.toLowerCase() !== input.repository.toLowerCase() || row.head !== input.head || row.base !== input.base) return
    return row.frozen.evidence
  }

  private async fileEvidence(row: Workspace, candidateSha: string): Promise<GithubDraftFileEvidence> {
    const repo = this.repo(row), limit = 64 * 1024
    const raw = await this.git.read(repo, ['diff-tree', '--raw', '-r', '-z', '--no-abbrev', '--no-commit-id', '--no-renames', '--no-ext-diff',
      '--no-textconv', '--ignore-submodules=none', row.baseSha, candidateSha, '--'], {}, limit + 1)
    const changes: ChangedPath[] = []
    let truncated = raw.length > limit, remaining: number = draftEvidenceLimits.totalTextBytes
    // With rename detection disabled each record is one ASCII header and one byte path, both NUL terminated.
    for (let start = 0; start < raw.length;) {
      const headerEnd = raw.indexOf(0, start), end = headerEnd < 0 ? -1 : raw.indexOf(0, headerEnd + 1)
      if (end < 0 || changes.length >= draftEvidenceLimits.files) { truncated = true; break }
      const fields = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([ADMT])$/.exec(raw.toString('ascii', start, headerEnd))
      if (!fields) throw new Error('无法核实本单 Git 提交的变更记录。')
      const name = raw.subarray(headerEnd + 1, end); start = end + 1
      const path = name.toString('utf8')
      if (!isUtf8(name) || Buffer.byteLength(quoteDraftFileData(path)) > draftEvidenceLimits.pathBytes) { truncated = true; continue }
      const entry = (mode: string, sha: string) => mode === '000000' ? null : { mode: mode as NonNullable<ChangedPath['after']>['mode'], sha }
      const change: ChangedPath = { path, status: fields[5] as ChangedPath['status'], before: entry(fields[1]!, fields[3]!), after: entry(fields[2]!, fields[4]!) }
      changes.push(change)
      if (change.after?.mode !== '100644' && change.after?.mode !== '100755') continue
      const size = Number(await this.git.run(repo, ['cat-file', '-s', change.after.sha])); change.bytes = size
      if (size > draftEvidenceLimits.textBytes || size > remaining) continue
      const blob = await this.git.read(repo, ['cat-file', 'blob', change.after.sha], {}, draftEvidenceLimits.textBytes + 1)
      if (blob.length !== size) throw new Error('本单冻结 Git 文件的字节数无法核实。')
      const text = blob.toString('utf8'), quotedBytes = Buffer.byteLength(quoteDraftFileData(text))
      if (isUtf8(blob) && isDraftFileText(text) && quotedBytes <= remaining) {
        change.untrustedText = text; remaining -= quotedBytes
      }
    }
    return GithubDraftFileEvidenceSchema.parse({ baseSha: row.baseSha, candidateSha, changes, truncated })
  }

  async exportCandidate(input: Actor & GithubDraftCandidate): Promise<GithubDraftLocalProof> {
    return this.exclusive(input.ticketId, async () => {
      const row = this.workspace(input); this.assertCandidate(input)
      if (row.frozen && existsSync(packFile(this.packs, row.frozen.proof.pack))) {
        closeSync(verifiedPack(this.packs, row.frozen.proof.pack))
        if (!row.frozen.evidence) {
          row.frozen.evidence = await this.fileEvidence(row, input.candidateSha)
          input.check?.(); this.store.set(workspaces(row.ticketId), row)
        }
        input.check?.(); return row.frozen.proof
      }
      const commits = await this.ownedRange(row, input.candidateSha)
      if (!commits.length) throw new Error('候选相对原单基线没有已登记的新增提交。')
      if (row.headSha) await this.git.run(this.repo(row), ['merge-base', '--is-ancestor', row.headSha, input.candidateSha])
        .catch(() => { throw new Error(`本单候选不能从来源分支已绑定的 ${row.headSha} 快进。`) })
      const stage = mkdtempSync(join(this.root, 'export-'))
      try {
        const { pack } = await this.makePack(row, input.candidateSha, stage), path = packFile(this.packs, pack)
        if (row.frozen && (row.frozen.proof.pack.sha256 !== pack.sha256 || row.frozen.proof.pack.bytes !== pack.bytes ||
          JSON.stringify(row.frozen.proof.commits) !== JSON.stringify(commits))) throw new Error('本单重新生成的 Git 对象与已冻结的交付证明不符。')
        input.check?.(); installFile(join(stage, 'candidate.pack'), path)
        closeSync(verifiedPack(this.packs, pack))
        const proof = { operationId: row.operationId, expectedHead: row.headSha, commits, pack }
        const evidence = row.frozen?.evidence ?? await this.fileEvidence(row, input.candidateSha)
        input.check?.(); this.store.set(workspaces(row.ticketId), { ...row, frozen: { sha: input.candidateSha, proof, evidence } }); return proof
      } finally { rmSync(stage, { recursive: true, force: true }) }
    })
  }

  async commit(input: Actor & { paths: string[]; message: string }): Promise<{ candidateSha: string }> {
    return this.exclusive(input.ticketId, async () => {
      const row = this.workspace(input), worktree = this.checkout(row), repo = this.repo(row), metadata = join(worktree, '.git')
      this.upgradeWindowsCheckout(row)
      const paths = selectedPaths(input.paths, worktree), message = input.message
      if (!message?.trim() || message.includes('\0')) throw new Error('本单提交需要有效的提交说明。')
      if (row.pending) {
        const prior = row.pending; await this.publishCommit(row, input.check ?? none)
        if (prior.message === message && JSON.stringify(prior.paths) === JSON.stringify(paths)) return { candidateSha: prior.candidateSha }
      }
      const from = publicHead(metadata)
      // Path-limited commits cannot finish a merge/replay. Such history must never acquire a new ticket receipt by moving HEAD.
      const inProgress = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer'].find(name => existsSync(join(metadata, name)))
      if (inProgress) throw new Error(`当前检出仍有 ${inProgress} 操作，无法核实并提交明确选择的文件。`)
      if (from.sha !== row.baseSha) {
        const prior = this.store.get(receipts(row.ticketId, from.sha))
        if (!prior || prior.operationId !== row.operationId) throw new Error(`本单无法核实当前父提交 ${from.sha} 的归属。`)
        await this.ownedRange(row, from.sha)
      }
      const id = randomUUID(), stage = mkdtempSync(join(this.root, 'commit-')), index = join(stage, 'index'), publicIndex = join(metadata, 'index')
      try {
        const io = { worktree, index, identity: row.operationId.slice(0, 24) }
        await this.git.run(repo, ['read-tree', from.sha], io)
        await this.git.run(repo, ['add', '--all', '--', ...paths], io)
        const tree = objectId(await this.git.run(repo, ['write-tree'], io))
        if (tree === await this.git.run(repo, ['rev-parse', from.sha + '^{tree}'])) {
          if (row.last?.candidateSha === from.sha && row.last.message === message && JSON.stringify(row.last.paths) === JSON.stringify(paths)) return { candidateSha: from.sha }
          throw new Error('所选文件相对本单当前版本没有变更。')
        }
        input.check?.()
        const candidateSha = objectId(await this.git.run(repo, ['commit-tree', tree, '-p', from.sha, '-F', '-'], { input: message, identity: io.identity }))
        const before = ordinaryFile(publicIndex), checkpoint = join(this.root, id + '.index')
        writeFileSync(index, before); await this.git.run(repo, ['reset', '-q', candidateSha, '--', ...paths], io)
        const after = ordinaryFile(index); synced(checkpoint, after)
        await this.git.run(repo, ['update-ref', 'refs/ticket-commits/' + candidateSha, candidateSha])
        const pending: PendingCommit = { id, from, candidateSha, paths, message, before: digest(before), after: digest(after) }
        input.check?.(); this.store.atomic(() => {
          this.store.set(receipts(row.ticketId, candidateSha), { ticketId: row.ticketId, operationId: row.operationId, assignmentId: input.assignmentId, tree, parent: from.sha })
          row.pending = pending; this.store.set(workspaces(row.ticketId), row)
        })
        await this.publishCommit(row, input.check ?? none); return { candidateSha }
      } finally { rmSync(stage, { recursive: true, force: true }) }
    })
  }

  private async publishCommit(row: Workspace, check: () => void): Promise<void> {
    const op = row.pending!, metadata = join(this.checkout(row), '.git'), stage = mkdtempSync(join(this.root, 'install-'))
    const checkpoint = join(this.root, op.id + '.index'), index = join(metadata, 'index'), ref = join(metadata, op.from.ref)
    const ownedLocks: { path: string; source: string }[] = []
    try {
      const { name } = await this.makePack(row, op.candidateSha, stage), objectPacks = join(metadata, 'objects', 'pack')
      physical(objectPacks, 'directory'); check()
      for (const extension of ['pack', 'idx']) {
        const destination = join(objectPacks, `pack-${name}.${extension}`)
        installFile(join(stage, 'candidate.' + extension), destination)
      }
      let parent = metadata
      for (const component of op.from.ref.split('/').slice(0, -1)) {
        parent = join(parent, component)
        if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 })
        physical(parent, 'directory')
      }
      const after = ordinaryFile(checkpoint), newRef = Buffer.from(op.candidateSha + '\n')
      if (digest(after) !== op.after) throw new Error('本单恢复用的暂存区校验不符。')
      // Link a transaction-specific file into each native Git lock slot. After a crash a retry can identify its own exact inode.
      for (const path of [...new Set([join(metadata, 'HEAD'), ref, index])]) {
        const source = join(metadata, `sj-${op.id}-${digest(path).slice(0, 12)}`), lock = path + '.lock'
        const bytes = path === index ? after : path === ref ? newRef : Buffer.from(op.id)
        if (!existsSync(source)) synced(source, bytes)
        const identity = physical(source, 'file')
        if (!ordinaryFile(source).equals(bytes)) throw new Error('本单 Git 事务的锁文件已变化。')
        try { linkSync(source, lock) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || physical(lock, 'file') !== identity) throw new Error('本单检出正由其他 Git 操作更新。')
        }
        ownedLocks.push({ path: lock, source })
      }
      const current = publicHead(metadata)
      if (current.ref !== op.from.ref || current.sha !== op.from.sha && current.sha !== op.candidateSha) throw new Error('本地分支已经移动，已保留现状。')
      check()
      if (current.sha === op.from.sha) {
        const actual = digest(ordinaryFile(index))
        if (actual !== op.before && actual !== op.after) throw new Error('本地暂存区已并发变化，已保留现状。')
        if (actual !== op.after) renameSync(index + '.lock', index)
        renameSync(ref + '.lock', ref)
      }
      if (publicHead(metadata).sha !== op.candidateSha) throw new Error('本单提交未能从检出读回，已保留原提交记录。')
      row.last = { candidateSha: op.candidateSha, paths: op.paths, message: op.message }; delete row.pending
      this.store.set(workspaces(row.ticketId), row)
      rmSync(checkpoint, { force: true })
    } finally {
      for (const lock of ownedLocks.reverse()) {
        if (existsSync(lock.path) && physical(lock.path, 'file') === physical(lock.source, 'file')) unlinkSync(lock.path)
        if (existsSync(lock.source)) unlinkSync(lock.source)
      }
      rmSync(stage, { recursive: true, force: true })
    }
  }
}
