/** The development organization owns local Git evidence. Only certified Git objects cross to the connection owner. */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Store } from '../app/store.ts'
import { executable } from '../deployment.ts'
import { GithubDraftBranchSchema } from '../github-draft-refs.ts'
import { workerBin } from '../infra/environment.ts'
import { family } from '../kv.ts'
import { GithubDraftSeedSchema, type GithubDraftCandidate, type GithubDraftLocalProof, type GithubDraftSeed } from './github-draft-contract.ts'

type Actor = { ticketId: string; assignmentId: string; directory: string; check?(): void }
type Candidate = GithubDraftCandidate & { ticketId: string }
type Pack = GithubDraftSeed['seed']
type Head = { ref: string; sha: string }
type CommitEvidence = { ticketId: string; operationId: string; assignmentId: string; tree: string; parent: string }
type PendingCommit = { id: string; from: Head; candidateSha: string; paths: string[]; message: string; before: string; after: string }
type Workspace = GithubDraftSeed & { ticketId: string; directory: string; path: string; identity: string; gitIdentity: string;
  pending?: PendingCommit; last?: { candidateSha: string; paths: string[]; message: string }; frozen?: { sha: string; proof: GithubDraftLocalProof } }
const workspaces = family<Workspace>('process-runtime:github-draft-local:workspace:')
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

type GitIO = { input?: string | number; output?: number; index?: string; worktree?: string; identity?: string }
/** Every Git command starts in a private, host-created repository. The editable checkout's config is never loaded. */
class LocalGit {
  private program?: string
  constructor(private readonly stateDir: string) {}

  run(cwd: string, args: string[], io: GitIO = {}): Promise<string> {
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
      child.stdout?.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 128 * 1024 * 1024) child.kill(); else chunks.push(chunk) })
      child.stdin?.on('error', none); child.stdin?.end(typeof io.input === 'string' ? io.input : undefined)
      child.once('error', () => reject(new Error('本地 Git 进程无法启动。')))
      child.once('close', code => code === 0 && bytes <= 128 * 1024 * 1024 ? resolveResult(Buffer.concat(chunks).toString('utf8').trimEnd())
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
  }

  private repo(ticket: string): string { return join(this.root, digest(ticket).slice(0, 32)) }
  private async exclusive<T>(ticket: string, run: () => Promise<T>): Promise<T> {
    const key = this.repo(ticket), work = (jobs.get(key) ?? Promise.resolve()).catch(none).then(run)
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
    return row
  }
  private checkout(row: Workspace): string {
    const cwd = join(row.directory, row.path)
    if (physical(cwd, 'directory') !== row.identity || physical(join(cwd, '.git'), 'directory') !== row.gitIdentity)
      throw new Error('已登记的 Git 检出身份发生变化。')
    return cwd
  }

  async prepare(input: Actor & GithubDraftSeed): Promise<{ baseSha: string; headSha: string | null; worktree: string }> {
    return this.exclusive(input.ticketId, async () => {
      const directory = this.actor(input)
      const { ticketId, assignmentId: _assignment, directory: _directory, check, ...raw } = input, seed = GithubDraftSeedSchema.parse(raw)
      const existing = this.store.get(workspaces(ticketId))
      if (existing) {
        if (relative(existing.directory, directory) || existing.operationId !== seed.operationId || existing.baseSha !== seed.baseSha || existing.headSha !== seed.headSha ||
          !this.hasWorkspace(ticketId, seed.repository, seed.head, seed.base)) throw new Error('本单已经绑定其他仓库、分支、版本或执行目录。')
        this.checkout(existing); check?.(); return { baseSha: existing.baseSha, headSha: existing.headSha, worktree: existing.path }
      }
      folder(this.root); folder(this.packs)
      const repo = this.repo(ticketId), stage = mkdtempSync(join(this.root, 'prepare-')), build = join(stage, 'work')
      const descriptor = verifiedPack(this.packs, seed.seed), seedStamp = stamp(descriptor)
      try {
        // Host-owned preparation is rebuilt from the verified seed if an earlier process died before registering a checkout.
        folder(repo); await this.git.run(repo, ['init', '--quiet', '--bare', '--template='])
        await this.git.run(repo, ['index-pack', '--stdin', '--strict'], { input: descriptor })
        if (stamp(descriptor) !== seedStamp) throw new Error('工单基础包在导入时已变化。')
        await this.git.run(repo, ['fsck', '--strict', '--full', '--no-reflogs', '--no-dangling', seed.baseSha, ...(seed.headSha ? [seed.headSha] : [])])
        for (const id of [seed.baseSha, ...(seed.headSha ? [seed.headSha] : [])])
          if (await this.git.run(repo, ['cat-file', '-t', id]) !== 'commit') throw new Error('本单基础包缺少已核实的 Git 提交。')
        await this.git.run(repo, ['update-ref', 'refs/heads/seed', seed.baseSha])
        folder(build); await this.git.run(build, ['init', '--quiet', '--template=', '--initial-branch=work'])
        await cp(join(repo, 'objects'), join(build, '.git', 'objects'), { recursive: true })
        await this.git.run(build, ['reset', '--hard', seed.baseSha])
        check?.()
        const path = `github-project-${randomUUID().slice(0, 12)}`, target = join(directory, path)
        // No existing file is opened for writing, including an older dirty checkout under this task directory.
        mkdirSync(target, { mode: 0o700 })
        for (const name of readdirSync(build)) await cp(join(build, name), join(target, name), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true })
        const row: Workspace = { ...seed, ticketId, directory, path, identity: physical(target, 'directory'), gitIdentity: physical(join(target, '.git'), 'directory') }
        check?.(); this.store.set(workspaces(ticketId), row)
        return { baseSha: row.baseSha, headSha: row.headSha, worktree: path }
      } finally { closeSync(descriptor); rmSync(stage, { recursive: true, force: true }) }
    })
  }

  assertCandidate(input: Candidate): void {
    const row = this.store.get(workspaces(input.ticketId)), receipt = this.store.get(receipts(input.ticketId, objectId(input.candidateSha)))
    if (!row || !this.hasWorkspace(input.ticketId, input.repository, input.head, input.base) || row.baseSha !== input.baseSha ||
      !receipt || receipt.ticketId !== input.ticketId || receipt.operationId !== row.operationId) throw new Error(`缺少本工单对候选 ${input.candidateSha} 的提交产生记录，已阻止上传。`)
    if (row.frozen && row.frozen.sha !== input.candidateSha) throw new Error(`本工单已经冻结候选 ${row.frozen.sha}。`)
  }

  private async ownedRange(row: Workspace, candidate: string): Promise<string[]> {
    const repo = this.repo(row.ticketId), commits = ids(await this.git.run(repo, ['rev-list', '--reverse', '--topo-order', candidate, '^' + row.baseSha]))
    for (const commit of commits) {
      const receipt = this.store.get(receipts(row.ticketId, commit))
      if (!receipt || receipt.operationId !== row.operationId || receipt.ticketId !== row.ticketId ||
        await this.git.run(repo, ['show', '-s', '--format=%T %P', commit]) !== `${receipt.tree} ${receipt.parent}`)
        throw new Error(`新增历史含有缺少本单产生记录的提交 ${commit}，已阻止上传。`)
    }
    return commits
  }

  private async makePack(row: Workspace, sha: string, stage: string): Promise<{ pack: Pack; name: string }> {
    const repo = this.repo(row.ticketId), list = ids(await this.git.run(repo, ['rev-list', '--objects', '--no-object-names', sha, '^' + row.baseSha]))
    const path = join(stage, 'candidate.pack'), fd = openSync(path, 'wx+', 0o600)
    let pack: Pack
    try {
      await this.git.run(repo, ['pack-objects', '--stdout', '--no-reuse-delta', '--no-reuse-object'], { input: list.join('\n') + '\n', output: fd })
      fsyncSync(fd); pack = fileProof(fd)
    } finally { closeSync(fd) }
    const name = objectId(await this.git.run(repo, ['index-pack', path]))
    return { pack, name }
  }

  async exportCandidate(input: Actor & GithubDraftCandidate): Promise<GithubDraftLocalProof> {
    return this.exclusive(input.ticketId, async () => {
      const row = this.workspace(input); this.assertCandidate(input)
      if (row.frozen) { closeSync(verifiedPack(this.packs, row.frozen.proof.pack)); input.check?.(); return row.frozen.proof }
      const commits = await this.ownedRange(row, input.candidateSha)
      if (!commits.length) throw new Error('候选相对原单基线没有已登记的新增提交。')
      if (row.headSha) await this.git.run(this.repo(row.ticketId), ['merge-base', '--is-ancestor', row.headSha, input.candidateSha])
        .catch(() => { throw new Error(`本单候选不能从来源分支已绑定的 ${row.headSha} 快进。`) })
      const stage = mkdtempSync(join(this.root, 'export-'))
      try {
        const { pack } = await this.makePack(row, input.candidateSha, stage), path = packFile(this.packs, pack)
        input.check?.(); if (!existsSync(path)) copyFileSync(join(stage, 'candidate.pack'), path, constants.COPYFILE_EXCL)
        closeSync(verifiedPack(this.packs, pack))
        const proof = { operationId: row.operationId, expectedHead: row.headSha, commits, pack }
        input.check?.(); this.store.set(workspaces(row.ticketId), { ...row, frozen: { sha: input.candidateSha, proof } }); return proof
      } finally { rmSync(stage, { recursive: true, force: true }) }
    })
  }

  async commit(input: Actor & { paths: string[]; message: string }): Promise<{ candidateSha: string }> {
    return this.exclusive(input.ticketId, async () => {
      const row = this.workspace(input), worktree = this.checkout(row), repo = this.repo(row.ticketId), metadata = join(worktree, '.git')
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
        if (!existsSync(destination)) copyFileSync(join(stage, 'candidate.' + extension), destination, constants.COPYFILE_EXCL)
        physical(destination, 'file')
      }
      folder(dirname(ref))
      // Link a transaction-specific file into each native Git lock slot. After a crash a retry can identify its own exact inode.
      for (const path of [...new Set([join(metadata, 'HEAD'), ref, index])]) {
        const source = join(metadata, `sj-${op.id}-${digest(path).slice(0, 12)}`), lock = path + '.lock'
        if (!existsSync(source)) synced(source, op.id)
        const identity = physical(source, 'file')
        try { linkSync(source, lock) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || physical(lock, 'file') !== identity) throw new Error('本单检出正由其他 Git 操作更新。')
        }
        ownedLocks.push({ path: lock, source })
      }
      const current = publicHead(metadata)
      if (current.ref !== op.from.ref || current.sha !== op.from.sha && current.sha !== op.candidateSha) throw new Error('本地分支已经移动，已保留现状。')
      check()
      if (current.sha === op.from.sha) {
        const actual = digest(ordinaryFile(index)), after = ordinaryFile(checkpoint)
        if (digest(after) !== op.after || actual !== op.before && actual !== op.after) throw new Error('本地暂存区已并发变化，已保留现状。')
        if (actual !== op.after) this.replaceLocked(index, after)
        this.replaceLocked(ref, Buffer.from(op.candidateSha + '\n'))
      }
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
  private replaceLocked(file: string, content: Buffer): void {
    const lock = file + '.lock', descriptor = openSync(lock, 'w')
    try { writeFileSync(descriptor, content); fsyncSync(descriptor) } finally { closeSync(descriptor) }
    renameSync(lock, file)
  }
}
