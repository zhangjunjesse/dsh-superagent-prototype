/** The connection owner verifies offline Git objects before publishing one frozen source ref. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, realpath, rm, type FileHandle } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { executable } from '../deployment.ts'
import { credentialHelper, withoutDirectory, workerBin } from '../infra/environment.ts'
import { sameName } from '../infra/text.ts'
import { family } from '../kv.ts'
import { GithubDraftBranchesSchema, GithubDraftLocalProofSchema, GithubDraftSeedSchema,
  type GithubDraftLocalProof, type GithubDraftReceipt, type GithubDraftSeed } from './github-draft-contract.ts'
import { authorizeDraft, beginDraftWrite, settleDraftWrite, bindDraftBranches, checkDraftPushDestination, claimDraftCandidate, deliverRemoteDraft, DraftError, draftPushes,
  readDraftBranches, readDraftRefs, releaseUnwrittenCandidate, withDraftBranch, type DraftBranchScope, type DraftIdentity, type DraftPush, type DraftRefRead, type RemoteDraftOwner,
  type RemoteDraftRequest } from './github-draft-owner.ts'

type GitTransfer = { directory: string; url: string; args: string[] }
export interface LocalDraftOwner extends RemoteDraftOwner {
  /** Trusted host transport. Production uses the connection's HTTPS credential helper. */
  gitTransport?(transfer: GitTransfer): Promise<string>
}
type Descriptor = GithubDraftSeed['seed']
type SeedRecord = DraftIdentity & { value: GithubDraftSeed }
const seeds = family<SeedRecord>('process-runtime:github-draft-seed:')
const stages = family<string>('process-runtime:github-draft-object-staging:')
const oid = /^[a-f0-9]{40}$/
const emptyConfig = process.platform === 'win32' ? 'NUL' : '/dev/null'

/** Keep arbitrary repository data and CLI diagnostics out of errors returned to the Worker. */
class GitFailure extends Error {
  constructor(readonly code: number | null) { super('Git 未能核实指定的对象或引用。') }
}

function environment(state: string, network = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: withoutDirectory(process.env.PATH ?? '', workerBin(state)),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never', LC_ALL: 'C' }
  const system = ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'SystemDrive']
  const account = ['HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)',
    'ProgramData', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
  for (const key of network ? [...system, ...account] : system) if (process.env[key]) env[key] = process.env[key]
  if (network) env.GH_PROMPT_DISABLED = '1'
  return env
}

type GitIO = { input?: string | FileHandle; output?: FileHandle; env?: NodeJS.ProcessEnv; config?: string[] }
function git(state: string, directory: string, args: string[], io: GitIO = {}): Promise<Buffer> {
  const env = io.env ?? environment(state)
  const fixed = ['--no-replace-objects', '-c', 'core.longpaths=true', '-c', 'core.hooksPath=disabled-hooks',
    '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'credential.helper=', '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false']
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...fixed, ...(io.config ?? []), ...args], { cwd: directory, env, windowsHide: true,
      timeout: 180_000, stdio: [typeof io.input === 'string' ? 'pipe' : io.input?.fd ?? 'ignore', io.output?.fd ?? 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', () => reject(new GitFailure(null)))
    child.once('close', code => {
      const output = Buffer.concat(chunks)
      if (code === 0 || args[0] === 'push' && code === 1 && /^!\t/m.test(output.toString())) resolve(output)
      else reject(new GitFailure(code))
    })
    if (typeof io.input === 'string') {
      child.stdin?.on('error', () => { /* A rejected Git input is reported by the child exit. */ })
      child.stdin?.end(io.input)
    }
  })
}

async function remoteTransport(owner: LocalDraftOwner, state: string, directory: string, scope: DraftBranchScope) {
  const url = 'https://github.com/' + scope.repository + '.git'
  if (owner.gitTransport) {
    const transport = owner.gitTransport
    return (args: string[]) => transport({ directory, url, args })
  }
  const env = environment(state, true), account = owner.commands.github
  const cli = executable(account.cli, env.PATH ?? '', workerBin(state))
  const config = ['-c', 'protocol.https.allow=always', '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true',
    '-c', 'http.extraHeader=', '-c', 'fetch.fsckObjects=true', '-c', 'credential.https://github.com.helper=' + credentialHelper(cli)]
  // As in the fixed snapshot reader, only import the operator's URL-matched proxy, never global URL rewrites or helpers.
  const proxyEnv = { ...env }
  delete proxyEnv.GIT_CONFIG_GLOBAL
  try {
    const value = await git(state, directory, ['config', '--global', '--no-includes', '--get-urlmatch', 'http.proxy', url], { env: proxyEnv })
    env.SUPERJARVIS_DRAFT_PROXY = value.toString().replace(/\r?\n$/, '')
    config.push('--config-env=http.proxy=SUPERJARVIS_DRAFT_PROXY')
  } catch (error) {
    if (!(error instanceof GitFailure && error.code === 1)) throw new DraftError('管理部无法读取该仓库的 Git 网络代理。')
  }
  return async (args: string[]) => {
    const current = owner.commands.github
    if (!sameName(owner.commands.repository, scope.repository) || !sameName(current.login, account.login) ||
      current.cli !== account.cli || current.noreply !== account.noreply) throw new DraftError('管理部的 GitHub 连接已变化。')
    return (await git(state, directory, args, { env, config })).toString()
  }
}

async function privateDirectory(state: string, name: string): Promise<string> {
  const path = join(await realpath(state), name)
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path)) !== '')
    throw new DraftError('管理部的 Git 对象目录已被重定向。')
  return path
}

async function withBare<T>(owner: LocalDraftOwner, state: string, operationId: string, use: (directory: string) => Promise<T>): Promise<T> {
  const root = await privateDirectory(state, 'github-draft-staging'), key = stages(operationId), prior = owner.store.get(key)
  // Keep temporary paths short on Windows. The state lock and branch lock let a successor reclaim only its own scratch.
  if (prior) {
    if (!/^git-[a-zA-Z0-9]{6}$/.test(prior)) throw new DraftError('已登记的 Git 临时目录名称无效。')
    const old = join(root, prior), info = await lstat(old).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (info) {
      if (!info.isDirectory() || relative(old, await realpath(old)) !== '') throw new DraftError('上次准备的 Git 临时目录位置已变化。')
      await rm(old, { recursive: true })
    }
  }
  const directory = await mkdtemp(join(root, 'git-'))
  owner.store.set(key, basename(directory))
  try {
    await git(state, directory, ['init', '--quiet', '--bare', '--template=', '.'])
    return await use(directory)
  } finally { await rm(directory, { recursive: true, force: true }); owner.store.delete(key) }
}

async function digest(file: string): Promise<Descriptor> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat(), hash = createHash('sha256')
    if (!info.isFile() || relative(file, await realpath(file)) !== '') throw new DraftError('Git 对象包必须是受管的普通文件。')
    let bytes = 0
    for await (const part of handle.createReadStream({ autoClose: false })) { hash.update(part); bytes += part.length }
    return { sha256: hash.digest('hex'), bytes }
  } finally { await handle.close() }
}

function matches(left: Descriptor, right: Descriptor) { return left.bytes === right.bytes && left.sha256 === right.sha256 }
function scopeOf(request: DraftBranchScope): DraftBranchScope {
  return { repository: request.repository, head: request.head, base: request.base }
}
function conflict(expected: string | null, actual: string | null): DraftError {
  return new DraftError('来源分支期望 ' + (expected ?? '不存在') + '，实际 ' + (actual ?? '不存在') + '。')
}
function oidText(value: Buffer): string {
  const result = value.toString().trim()
  if (!oid.test(result)) throw new DraftError('Git 没有返回完整提交标识。')
  return result
}
function ids(value: Buffer): string[] {
  const result = value.toString().trim()
  if (!result) return []
  const values = result.split(/\r?\n/)
  if (!values.every(id => oid.test(id))) throw new DraftError('Git 对象清单无效。')
  return values
}
const fetchArgs = (request: DraftBranchScope, includeHead: boolean) => [
  'fetch', '--quiet', '--no-tags', '--no-auto-maintenance', '--no-write-fetch-head', '--recurse-submodules=no',
  'https://github.com/' + request.repository + '.git', '+refs/heads/' + request.base + ':refs/superjarvis/base',
  ...(includeHead ? ['+refs/heads/' + request.head + ':refs/superjarvis/head'] : []),
]

async function ancestor(state: string, dir: string, from: string, to: string) {
  try { await git(state, dir, ['merge-base', '--is-ancestor', from, to]); return true }
  catch (error) { if (error instanceof GitFailure && error.code === 1) return false; throw error }
}

/** The development process receives a content address and only the original branches' complete reachable objects. */
export async function prepareDraftSeed(owner: LocalDraftOwner, branches: DraftBranchScope, operationId: string): Promise<GithubDraftSeed> {
  const parsed = GithubDraftBranchesSchema.safeParse(branches)
  if (!parsed.success || !/^[0-9a-f]{64}$/.test(operationId)) throw new DraftError('工单或准备仓库的分支无效。')
  const request = { ...parsed.data, operationId }
  return withDraftBranch(request, async () => {
    try {
      await authorizeDraft(owner, request, 'push')
      const scope = scopeOf(request), key = seeds(operationId), prior = owner.store.get(key)
      const status = await readDraftBranches(owner.commands, scope, prior)
      if (!status.writable) throw new DraftError('管理部的 GitHub 连接已失去该仓库的写权限。')
      await authorizeDraft(owner, request, 'push')
      const { observation: first } = bindDraftBranches(owner.store, operationId, status.identity, status.observation)
      const push = owner.store.get(draftPushes(operationId))
      if (first.headSha !== status.observation.headSha && !(push && (push.step === 'submitted' || push.step === 'observed') && push.request.candidateSha === status.observation.headSha))
        throw conflict(first.headSha, status.observation.headSha)
      const state = owner.commands.deployment.stateDir, packs = await privateDirectory(state, 'github-draft-packs')
      if (prior) {
        const saved = await digest(join(packs, prior.value.seed.sha256 + '.pack')).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (saved && matches(saved, prior.value.seed)) return prior.value
        if (saved) throw new DraftError('管理部已登记的初始对象包摘要发生变化。')
      }
      return await withBare(owner, state, operationId, async dir => {
        const transport = await remoteTransport(owner, state, dir, scope)
        await transport(fetchArgs(scope, first.headSha !== null))
        const fetched = oidText(await git(state, dir, ['rev-parse', '--verify', 'refs/superjarvis/base^{commit}']))
        if (!await ancestor(state, dir, first.baseSha, fetched)) throw new DraftError('管理部获取的目标历史与绑定基线不符。')
        if (first.headSha) {
          const head = oidText(await git(state, dir, ['rev-parse', '--verify', 'refs/superjarvis/head^{commit}']))
          if (head !== first.headSha) throw conflict(first.headSha, head)
        }
        const temporary = join(dir, 'seed.pack'), handle = await open(temporary, 'wx', 0o600)
        try {
          await git(state, dir, ['pack-objects', '--revs', '--stdout'], { input: [first.baseSha, ...(first.headSha ? [first.headSha] : [])].join('\n') + '\n', output: handle })
          await handle.sync()
        } finally { await handle.close() }
        const seed = await digest(temporary), target = join(packs, seed.sha256 + '.pack')
        try { await link(temporary, target) } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST' && matches(await digest(target), seed))) throw error
        }
        const current = await readDraftBranches(owner.commands, scope, status.identity)
        if (!current.writable) throw new DraftError('管理部的 GitHub 连接已失去该仓库的写权限。')
        if (current.observation.headSha !== first.headSha) throw conflict(first.headSha, current.observation.headSha)
        await authorizeDraft(owner, request, 'push')
        const value = GithubDraftSeedSchema.parse({ ...scope, operationId, headSha: first.headSha, baseSha: first.baseSha, seed })
        owner.store.set(key, { ...status.identity, value })
        return value
      })
    } catch (error) { throw error instanceof DraftError ? error : new DraftError('管理部无法从已连接的仓库准备本工单的 Git 对象。') }
  })
}

/** Snapshot and hash the actual incoming bytes, then have Git verify every object and link in that immutable copy. */
async function installPack(state: string, dir: string, descriptor: Descriptor, name: string): Promise<string> {
  const source = join(await privateDirectory(state, 'github-draft-packs'), descriptor.sha256 + '.pack'), target = join(dir, name + '.pack')
  if (!(await lstat(source)).isFile() || relative(source, await realpath(source)) !== '') throw new DraftError('Git 对象包必须是受管的普通文件。')
  const incoming = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if ((await incoming.stat()).size !== descriptor.bytes) throw new DraftError('Git 对象包的长度与登记不符。')
    const snapshot = await open(target, 'wx', 0o600)
    try { await pipeline(incoming.createReadStream(), snapshot.createWriteStream()) }
    finally { await snapshot.close() }
  } finally { await incoming.close() }
  if (!matches(await digest(target), descriptor)) throw new DraftError('Git 对象包的摘要或长度与登记不符。')
  const file = await open(target, 'r')
  try {
    const result = (await git(state, dir, ['index-pack', '--strict', '--index-version=2', '--stdin'], { input: file })).toString().trim()
    const hash = /^(?:pack\s+)?([a-f0-9]{40})$/.exec(result)?.[1]
    if (!hash) throw new DraftError('管理部无法核实 Git 对象包索引。')
    const installed = join(dir, 'objects', 'pack', 'pack-' + hash)
    if (!matches(await digest(installed + '.pack'), descriptor)) throw new DraftError('Git 对象包包含未被索引的额外数据。')
    return installed + '.idx'
  } catch { throw new DraftError('Git 对象包校验失败，包内对象或引用不完整。') } finally { await file.close() }
}

/** Index v2 lists every received object in hash order, including objects unreachable from the proposed ref. */
async function indexedObjects(path: string): Promise<Set<string>> {
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(8 + 256 * 4)
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length ||
      header.readUInt32BE(0) !== 0xff744f63 || header.readUInt32BE(4) !== 2) throw new DraftError('Git 对象包索引格式无效。')
    const count = header.readUInt32BE(header.length - 4), result = new Set<string>(), chunk = Buffer.alloc(20 * 4096)
    for (let offset = 0; offset < count;) {
      const length = Math.min(4096, count - offset) * 20
      if ((await file.read(chunk, 0, length, header.length + offset * 20)).bytesRead !== length) throw new DraftError('Git 对象包索引不完整。')
      for (let start = 0; start < length; start += 20) result.add(chunk.toString('hex', start, start + 20))
      offset += length / 20
    }
    if (result.size !== count) throw new DraftError('Git 对象包包含重复对象。')
    return result
  } finally { await file.close() }
}

function listDigest(values: Iterable<string>): string {
  return createHash('sha256').update([...values].sort().join('\n') + '\n').digest('hex')
}
function sameScope(left: DraftBranchScope, right: DraftBranchScope) {
  return sameName(left.repository, right.repository) && left.base === right.base && left.head === right.head
}
async function verifyObjects(state: string, dir: string, request: RemoteDraftRequest, seed: GithubDraftSeed, proof: GithubDraftLocalProof) {
  await installPack(state, dir, seed.seed, 'seed')
  const index = await installPack(state, dir, proof.pack, 'candidate')
  const tip = request.candidateSha, excluded = '^' + seed.baseSha
  const type = await git(state, dir, ['cat-file', '-t', tip]).catch(() => undefined)
  if (type?.toString().trim() !== 'commit') throw new DraftError('收到的对象不能证实候选 ' + tip + ' 是完整的 Git 提交。')
  await git(state, dir, ['fsck', '--strict', '--connectivity-only', '--no-reflogs', '--no-dangling', tip, seed.baseSha])
  const common = await git(state, dir, ['merge-base', '--all', seed.baseSha, tip]).catch(() => undefined)
  if (!common || !ids(common).length) throw new DraftError('候选 ' + tip + ' 与目标基线 ' + seed.baseSha + ' 没有可核实的共同历史。')
  const commits = new Set(ids(await git(state, dir, ['rev-list', tip, excluded]))), attested = new Set(proof.commits)
  for (const commit of commits) if (!attested.has(commit)) throw new DraftError('新增提交 ' + commit + ' 缺少本工单的产生记录。')
  for (const commit of attested) if (!commits.has(commit)) throw new DraftError('提交 ' + commit + ' 不在本工单候选相对基线的新增历史中。')
  if (proof.commits.length !== attested.size) throw new DraftError('本工单的提交归属记录含有重复项。')
  const expected = new Set(ids(await git(state, dir, ['rev-list', '--objects', '--no-object-names', tip, excluded])))
  const actual = await indexedObjects(index)
  for (const object of actual) if (!expected.has(object)) throw new DraftError('Git 对象包夹带了候选范围外的对象 ' + object + '。')
  for (const object of expected) if (!actual.has(object)) throw new DraftError('Git 对象包缺少候选需要的对象 ' + object + '。')
  if (seed.headSha && !await ancestor(state, dir, seed.headSha, tip))
    throw new DraftError('来源分支无法从 ' + seed.headSha + ' 快进到候选 ' + tip + '。')
  return { commits, objectsDigest: listDigest(actual) }
}

async function changes(state: string, directory: string, from: string, tip: string): Promise<Set<string>> {
  const output = await git(state, directory, ['diff-tree', '--raw', '--no-abbrev', '--no-renames', '--no-commit-id',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-r', '-z', from, tip, '--'])
  // Raw mode/blob pairs and the original path bytes bind both ends of each remaining change.
  const fields = output.toString('latin1').split('\0'), result = new Set<string>()
  if (fields.pop() !== '' || fields.length % 2) throw new DraftError('Git 文件差异不完整。')
  for (let i = 0; i < fields.length; i += 2) result.add(fields[i] + '\0' + fields[i + 1])
  return result
}

type Transport = Awaited<ReturnType<typeof remoteTransport>>
async function verifyTarget(state: string, dir: string, request: RemoteDraftRequest, actual: string,
  commits: Set<string>, transport: Transport): Promise<void> {
  if (request.baseSha === actual) return
  try {
    await transport(fetchArgs(request, false))
    const received = oidText(await git(state, dir, ['rev-parse', '--verify', 'refs/superjarvis/base^{commit}']))
    if (received !== actual || !await ancestor(state, dir, request.baseSha, actual)) throw new DraftError('目标历史已再次变化或未从原基线快进。')
    const remaining = ids(await git(state, dir, ['rev-list', request.candidateSha, '^' + actual]))
    if (!remaining.length || remaining.some(id => !commits.has(id))) throw new DraftError('无法核清候选相对新基线的提交归属。')
    const common = async (base: string) => oidText(await git(state, dir, ['merge-base', '--all', base, request.candidateSha]))
    const before = await common(request.baseSha), after = await common(actual)
    if (before === after) return
    if (!await ancestor(state, dir, before, after)) throw new DraftError('无法核清新旧共同祖先。')
    const original = await changes(state, dir, before, request.candidateSha)
    for (const change of await changes(state, dir, after, request.candidateSha)) {
      if (!original.has(change)) throw new DraftError('剩余文件的原始内容、模式或范围已变化。')
    }
  } catch (error) {
    throw new DraftError('目标分支 ' + request.base + ' 绑定基线 ' + request.baseSha + '，实际 ' + actual + '。' +
      (error instanceof DraftError ? error.message : '无法核清候选相对新基线的历史与差异。'))
  }
}

function rememberRead(owner: LocalDraftOwner, push: DraftPush, current: DraftRefRead): DraftPush {
  const updated = { ...push, lastRead: { headSha: current.headSha, baseSha: current.baseSha } }
  const targetChanged = push.issuedBy && current.baseSha !== (push.pushBaseSha ?? push.request.baseSha)
  if (push.step === 'submitted' && current.headSha === push.request.candidateSha) {
    if (!targetChanged) updated.step = 'observed'
  }
  else if (push.step === 'submitted' && current.headSha !== push.expectedHead) updated.step = 'conflict'
  owner.store.atomic(() => {
    owner.store.set(draftPushes(push.request.operationId), updated)
    if (updated.step === 'observed') settleDraftWrite(owner.store, push.request, push.repositoryId, 'push', push.issuedBy)
  })
  if (updated.step === 'submitted' && targetChanged)
    throw new DraftError('目标与发送前核实的版本不一致，推送结果待核实。')
  return updated
}

function pushEvidence(push?: DraftPush) {
  if (!push || push.step === 'prepared') return '本工单尚未发出分支推送。'
  const action = push.step === 'observed' ? '推送登记后已从 GitHub 核实来源分支指向候选 ' + push.request.candidateSha + '。' :
    push.step === 'conflict' ? '此次推送已发现冲突，管理部未确认本单完成分支更新。' : '推送请求已登记，可能已发出，结果尚待核实。'
  return action + (push.lastRead ? '最近读回来源 ' + (push.lastRead.headSha ?? '不存在') + '，目标 ' + (push.lastRead.baseSha ?? '不存在') + '。' : '')
}

async function prepareSource(owner: LocalDraftOwner, request: RemoteDraftRequest, proof: GithubDraftLocalProof): Promise<void> {
  const scope = scopeOf(request), key = draftPushes(request.operationId), seed = owner.store.get(seeds(request.operationId))
  if (!seed || proof.operationId !== request.operationId || !sameScope(seed.value, request) ||
    seed.value.baseSha !== request.baseSha || seed.value.headSha !== proof.expectedHead)
    throw new DraftError('该候选缺少管理部为同一工单、来源原值和目标基线登记的起点。')
  const prior = owner.store.get(key), commitsDigest = listDigest(proof.commits)
  if (prior && (prior.request.candidateSha !== request.candidateSha || prior.commitsDigest !== commitsDigest || !matches(prior.pack, proof.pack)))
    throw new DraftError('此次本地候选、提交清单或对象包与本工单的推送登记不符。')
  const status = () => readDraftBranches(owner.commands, scope, seed)
  const readback = () => readDraftRefs(owner.commands, scope, seed)
  if (prior && prior.step !== 'prepared') {
    // Reconcile an issued write while the original connection still matches, even after assignment or grant revocation.
    let current
    try { current = await readback() } catch (failure) {
      try { await authorizeDraft(owner, request, 'inspect') } catch (denied) {
        if (denied instanceof DraftError && failure instanceof DraftError) throw new DraftError(denied.message + ' ' + failure.message)
      }
      throw failure
    }
    const reconciled = rememberRead(owner, prior, current.observation)
    await authorizeDraft(owner, request, 'inspect')
    if (reconciled.step === 'observed') {
      if (current.observation.headSha !== request.candidateSha) throw conflict(request.candidateSha, current.observation.headSha)
      return
    }
    if (current.observation.headSha !== proof.expectedHead) throw conflict(proof.expectedHead, current.observation.headSha)
    if (owner.delivery || prior.issuedBy) throw new DraftError('先前推送结果待核实，不得根据一次查无重复推送。')
  }
  await authorizeDraft(owner, request, 'push')
  const initial = await status()
  if (!initial.writable) throw new DraftError('管理部的 GitHub 连接已失去该仓库的写权限。')
  if (initial.observation.headSha !== proof.expectedHead) throw conflict(proof.expectedHead, initial.observation.headSha)
  const state = owner.commands.deployment.stateDir
  await withBare(owner, state, request.operationId, async dir => {
    const { commits, objectsDigest } = await verifyObjects(state, dir, request, seed.value, proof)
    if (prior && prior.objectsDigest !== objectsDigest) throw new DraftError('管理部重新核实的对象清单与首次推送登记不符。')
    const prepared: DraftPush = prior ?? { ...initial.identity, request, expectedHead: proof.expectedHead,
      pack: proof.pack, commitsDigest, objectsDigest, step: 'prepared' }
    if (!prior) owner.store.set(key, prepared)
    const transport = await remoteTransport(owner, state, dir, scope)
    let checked = initial.observation.baseSha
    await verifyTarget(state, dir, request, checked, commits, transport)
    await checkDraftPushDestination(owner, request, seed)
    for (;;) {
      const current = await status()
      if (!current.writable) throw new DraftError('管理部的 GitHub 连接已失去该仓库的写权限。')
      if (current.observation.headSha !== proof.expectedHead) throw conflict(proof.expectedHead, current.observation.headSha)
      if (current.observation.baseSha === checked) break
      checked = current.observation.baseSha
      await verifyTarget(state, dir, request, checked, commits, transport)
      await authorizeDraft(owner, request, 'inspect')
    }
    if (proof.expectedHead === request.candidateSha) return
    const ref = 'refs/heads/' + request.head, submitted: DraftPush = { ...prepared, step: 'submitted', pushBaseSha: checked,
      lastRead: { headSha: proof.expectedHead, baseSha: checked } }
    await authorizeDraft(owner, request, 'push', seed.repositoryId)
    const newClaim = owner.store.atomic(() => {
      beginDraftWrite(owner, request, seed.repositoryId, 'push')
      if (owner.delivery) submitted.issuedBy = owner.delivery.token
      const acquired = claimDraftCandidate(owner.store, request, seed.repositoryId)
      owner.store.set(key, submitted)
      return acquired
    })
    let report: string | undefined
    try {
      report = await transport(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--no-verify',
        '--force-with-lease=' + ref + ':' + (proof.expectedHead ?? ''), 'https://github.com/' + request.repository + '.git', request.candidateSha + ':' + ref])
    } catch { /* Reconcile even after an error: Git may have committed the ref update before the connection closed. */ }
    const refused = report !== undefined && /^(?:=\t|!\t[^\t\r\n]+\t\[(?:rejected|remote rejected)\](?: |$))/m.test(report)
    if (refused) {
      // Up-to-date skips the lease. Neither that result nor an explicit server rejection owns the external candidate.
      submitted.step = 'conflict'
      owner.store.atomic(() => {
        owner.store.set(key, submitted)
        settleDraftWrite(owner.store, request, seed.repositoryId, 'push', submitted.issuedBy)
        if (newClaim) releaseUnwrittenCandidate(owner.store, request, seed.repositoryId)
      })
    }
    const current = await readback()
    const settled = rememberRead(owner, submitted, current.observation)
    if (settled.step !== 'observed') {
      if (current.observation.headSha !== proof.expectedHead) throw conflict(proof.expectedHead, current.observation.headSha)
      throw new DraftError(refused ? 'Git 拒绝了本次来源分支更新。' : '管理部重新读取了来源分支，尚未见到已绑定的候选提交。')
    }
    await authorizeDraft(owner, request, 'inspect')
  })
}

/** Serializes both writes with the existing remote path and always reports independently observed branch evidence. */
export async function deliverLocalDraft(owner: LocalDraftOwner, input: RemoteDraftRequest, inputProof: GithubDraftLocalProof): Promise<GithubDraftReceipt> {
  const parsed = GithubDraftLocalProofSchema.safeParse(inputProof)
  if (!parsed.success || parsed.data.operationId !== input.operationId) throw new DraftError('本工单的候选对象包或提交归属凭据无效。')
  try { return await deliverRemoteDraft(owner, input, request => prepareSource(owner, request, parsed.data)) }
  catch (error) {
    const push = owner.store.get(draftPushes(parsed.data.operationId))
    throw new DraftError((error instanceof DraftError ? error.message : '管理部未能核实本地候选的交付结果。') + ' ' + pushEvidence(push))
  }
}
