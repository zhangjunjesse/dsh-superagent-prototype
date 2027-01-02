import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { normalizeDefaultBranch } from '../projects-matters.mjs'
import { withFileLock } from './platform-ops.mjs'

const exec = promisify(execFile)
const upstream = '+refs/heads/*:refs/sj-upstream/*'
const identity = ['-c', 'user.name=SuperJarvis', '-c', 'user.email=superjarvis@localhost']
const localFiles = ['.env', '.env.local', '.env.development', '.sj-env-key']
const fetchFlags = ['fetch', '--no-tags', '--no-auto-maintenance', '--no-recurse-submodules', '--atomic']
const nulList = data => data.split('\0').filter(Boolean)

// Hooks and credential helpers inherit Git's environment. Pass only system
// settings and the caller's explicit per-command credentials or index.
const gitSystemKeys = [
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TMPDIR', 'TMP', 'TEMP',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'SSH_AUTH_SOCK',
]
// The integration harness replaces process.env with a private object to run
// real Git hooks and fault-injection wrappers. Accept only its explicit changes,
// never controls inherited from the machine or the rest of that environment.
const hostEnvironment = process.env
const gitFixtureKeys = [
  'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'TEST_GIT_PATH', 'TEST_GIT_FAIL',
  'TEST_GIT_WARNING', 'TEST_AFTER_APPLY', 'TEST_STATUS_DIAGNOSTIC',
  'SJ_OTHER_CHECKOUT', 'SJ_TEST_BRANCH', 'SJ_TEST_WORKTREE',
]
function isolatedGitOverrides() {
  const env = process.env
  if (!hostEnvironment.NODE_TEST_CONTEXT || env === hostEnvironment) return
  const overrides = {}
  for (const key of gitFixtureKeys) {
    if (Object.hasOwn(env, key) && env[key] !== hostEnvironment[key]) overrides[key] = env[key]
  }
  if (env.GIT_ALLOW_PROTOCOL === 'file' && hostEnvironment.GIT_ALLOW_PROTOCOL !== 'file')
    overrides.GIT_ALLOW_PROTOCOL = 'file'
  return overrides
}
function gitEnv(extraEnv) {
  const inherited = {}
  for (const name of gitSystemKeys) if (process.env[name] !== undefined) inherited[name] = process.env[name]
  return { ...inherited, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...isolatedGitOverrides(), ...extraEnv }
}

export async function gitRun(cwd, args, { input, timeoutMs = 120_000, env, ...options } = {}) {
  const result = exec('git', args, {
    cwd, timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
    ...options, env: gitEnv(env),
  })
  result.child.stdin.on('error', () => {}) // Git can reject a command before accepting input.
  result.child.stdin.end(input)
  return (await result).stdout
}

// --no-index uses status 1 for differences. Apple's Git may add a warning
// about confstr() to otherwise valid output. Do not hide any error lines.
export async function gitDiffNoIndex(cwd, args) {
  try { return await gitRun(cwd, args) }
  catch (error) {
    const lines = (error.stderr ?? '').split(/\r?\n/).filter(line => line.trim())
    if (error.code === 1 && error.stdout?.length && lines.every(line => /^git: warning:/.test(line))) {
      return error.stdout
    }
    throw error
  }
}

async function resolveCommit(dir, ref) {
  try {
    return (await gitRun(dir, ['rev-parse', '-q', '--verify', '--end-of-options', ref + '^{commit}'])).trim()
  } catch (error) {
    if (error.code === 1) return null
    throw error
  }
}

function taskRef(workRef, revName) {
  if (![workRef, revName].every(key => typeof key === 'string' && key && !/[\\/\0]/.test(key))) {
    throw new Error('请提供完整的工单号和版本名。')
  }
  return `refs/sj/tasks/${workRef}/${revName}`
}

function checkSha(sha) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error('需要完整的 Git 提交编号。')
}

export async function ensureBareHub(dataRoot, projectKey) {
  if (typeof projectKey !== 'string' || !projectKey || /[\\/\0:]/.test(projectKey) || /^\.{1,2}$/.test(projectKey)) {
    throw new Error('项目标识无效。')
  }
  const hub = resolve(dataRoot, 'repos', projectKey + '.git')
  await mkdir(hub, { recursive: true })
  if ((await lstat(hub)).isSymbolicLink()) throw new Error('项目仓库必须使用独立目录。')
  if (basename(await realpath(hub)).normalize('NFC') !== basename(hub).normalize('NFC')) {
    throw new Error('已有同名仓库，请核对项目编号的大小写。')
  }
  return withFileLock(join(hub, 'meta.lock'), async () => {
    if (!await exists(join(hub, 'HEAD'))) await gitRun(hub, ['init', '--bare', '.'])
    // Sparse checkout moves core.bare to config.worktree. Ask Git for the
    // effective value while checking the shared settings in the local file.
    const [bare, config] = await Promise.all([
      gitRun(hub, ['--git-dir=.', 'rev-parse', '--is-bare-repository']),
      gitRun(hub, ['--git-dir=.', 'config', '--local', '--list', '-z']),
    ])
    const entries = nulList(config)
    if (bare.trim() !== 'true' || await exists(join(hub, 'objects/info/alternates'))) {
      throw new Error('此目录不是独立的 Git 裸仓库。')
    }
    const settings = [
      ['gc', 'auto', '0'], ['core', 'quotepath', 'false'], ['core', 'precomposeunicode', 'true'],
      ['remote "origin"', 'fetch', upstream],
    ]
    let additions = ''
    for (const [section, key, value] of settings) {
      const name = (section === 'remote "origin"' ? 'remote.origin' : section) + '.' + key
      const values = entries.filter(row => row.startsWith(name + '\n'))
      if (!values.length) additions += `\n[${section}]\n\t${key} = ${value}\n`
      else if (values.length !== 1 || values[0] !== name + '\n' + value) {
        await gitRun(hub, ['config', '--local', '--replace-all', name, value])
      }
    }
    if (additions) await appendFile(join(hub, 'config'), additions)
    const exclude = join(hub, 'info/exclude')
    await mkdir(join(hub, 'info'), { recursive: true })
    const existing = await exists(exclude) ? (await readFile(exclude, 'utf8')).split('\n') : []
    const missing = [...localFiles, '.sj-runtime/'].map(name => '/' + name).filter(name => !existing.includes(name))
    if (missing.length) await appendFile(exclude, '\n' + missing.join('\n') + '\n')
    return hub
  })
}

async function exists(path) {
  try { await lstat(path); return true } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

// A named pack-objects output still creates temporary pack files in the
// source repository. Streaming keeps even the IDE's directory mtimes intact.
async function importStagedBlobs(local, hub, ids) {
  const options = { windowsHide: true, timeout: 120_000, env: gitEnv() }
  const pack = spawn('git', ['pack-objects', '--stdout', '--quiet'], { ...options, cwd: local })
  const index = spawn('git', ['index-pack', '--stdin'], { ...options, cwd: hub })
  let reason = ''
  for (const child of [pack, index]) child.stderr.on('data', bytes => { reason += bytes })
  index.stdout.resume()
  try {
    const [[packed], [indexed]] = await Promise.all([
      once(pack, 'close'), once(index, 'close'),
      pipeline([[...ids].join('\n') + '\n'], pack.stdin),
      pipeline(pack.stdout, index.stdin),
    ])
    if (packed !== 0 || indexed !== 0) throw new Error('无法读取已暂存文件。' + reason)
  } catch (error) {
    pack.kill()
    index.kill()
    throw error
  }
}

// stash create normally writes objects and may refresh the caller's index. Give
// it the *real* IDE files but a private Git directory and copy of the index.
// Only blobs unique to the staged index need importing after fetching HEAD.
async function captureDirty(hub, local, baseSha) {
  const tmp = await mkdtemp(join(hub, 'capture-'))
  try {
    const [index, common, shared] = (await gitRun(local,
      ['rev-parse', '--path-format=absolute', '--git-path', 'index', '--git-common-dir', '--shared-index-path']
    )).trimEnd().split('\n')
    await mkdir(join(tmp, 'refs'))
    await writeFile(join(tmp, 'HEAD'), baseSha + '\n')
    if (await exists(index)) await copyFile(index, join(tmp, 'index'))
    if (shared) await copyFile(shared, join(tmp, basename(shared)))
    if (await exists(join(common, 'info/exclude'))) {
      await mkdir(join(tmp, 'info'))
      await copyFile(join(common, 'info/exclude'), join(tmp, 'info/exclude'))
    }
    const env = { GIT_DIR: tmp, GIT_WORK_TREE: local, GIT_OBJECT_DIRECTORY: join(hub, 'objects') }
    const args = ['-c', 'include.path=' + join(common, 'config'), '-c', 'core.bare=false', ...identity]
    const staged = await gitRun(local, ['diff-index', '--cached', '--raw', '--no-renames', '--no-abbrev', baseSha, '--'],
      { env: { GIT_INDEX_FILE: join(tmp, 'index') } })
    const ids = new Set()
    for (const row of staged.split('\n')) {
      const [, mode, , oid] = row.split(' ')
      if (oid && mode !== '160000' && !/^0+$/.test(oid)) ids.add(oid)
    }
    if (ids.size) await importStagedBlobs(local, hub, ids)
    const dirtySha = (await gitRun(local, [...args, 'stash', 'create'], { env })).trim()
    if (await resolveCommit(local, 'HEAD') !== baseSha) throw new Error('读取期间项目切换了提交，请重新同步。')
    if (!dirtySha) return null
    await gitRun(hub, ['update-ref', 'refs/sj-dirty/HEAD', dirtySha])
    return dirtySha
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

export async function syncLocalRepo(hubDir, userLocalPath, { branch, includeDirtyStash = false } = {}) {
  const hub = resolve(hubDir)
  const local = await realpath(userLocalPath)
  const selected = normalizeDefaultBranch(branch)
  const checkoutRef = 'refs/sj-local-meta/HEAD'
  return withFileLock(join(hub, 'fetch.lock'), async () => {
    // Only the source's real branches belong in the pruned namespace.
    await gitRun(hub, [...fetchFlags, '--prune', local, '+refs/heads/*:refs/sj-local/*', '+HEAD:' + checkoutRef])
    // The freshly fetched HEAD is generally a loose ref. Fall back to Git
    // when refs are packed or the repository uses a different ref backend.
    const file = join(hub, checkoutRef)
    const checkoutSha = await exists(file) ? (await readFile(file, 'utf8')).trim() : await resolveCommit(hub, checkoutRef)
    let baseSha = checkoutSha
    if (selected) {
      try {
        baseSha = (await gitRun(hub, ['show-ref', '--verify', '--hash', 'refs/sj-local/' + selected])).trim()
      } catch (cause) {
        throw new Error('无法读取本机仓库的指定分支，请确认分支仍然存在。', { cause })
      }
      if (includeDirtyStash && baseSha !== checkoutSha)
        throw new Error('请先切换到指定分支，再同步本机未提交的改动。')
    }
    checkSha(baseSha)
    const dirtySha = includeDirtyStash ? await captureDirty(hub, local, baseSha) : null
    return { synced: true, headSha: dirtySha ?? baseSha, baseSha, dirtySha }
  })
}

export function remoteRefKey(hubDir, remoteUrl) {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(remoteUrl) ? new URL(remoteUrl).href
    : /^[^/\\]+:/.test(remoteUrl) ? remoteUrl : resolve(hubDir, remoteUrl)
  return createHash('sha256').update(url).digest('hex')
}

export async function syncRemoteRepo(hubDir, remoteUrl, { branch, timeoutMs = 30_000 } = {}) {
  if (!remoteUrl || remoteUrl.startsWith('-')) throw new Error('请提供 Git 仓库地址。')
  // Keep origin's branches and default HEAD together, but never reuse
  // legacy unscoped refs or a different local checkout on network failure.
  const key = remoteRefKey(hubDir, remoteUrl)
  const heads = 'refs/sj-upstream/' + key + '/'
  const defaultHead = 'refs/sj-default/' + key + '/HEAD'
  // Standalone preflight can still pass a full ref from an older work scope.
  const selected = normalizeDefaultBranch(branch)
  const ref = selected ? heads + selected : defaultHead
  if (selected) await gitRun(hubDir, ['check-ref-format', ref])
  return withFileLock(join(hubDir, 'fetch.lock'), async () => {
    try {
      const spec = ['+refs/heads/*:' + heads + '*', '+HEAD:' + defaultHead]
      await gitRun(hubDir, [...fetchFlags, '--prune', remoteUrl, ...spec], { timeoutMs })
    } catch (error) {
      if (!error.killed && typeof error.code !== 'number') throw error
      const headSha = await resolveCommit(hubDir, ref)
      const warning = headSha ? '远程同步失败，先使用上次同步的提交。' : '远程同步失败，本机还没有这个版本。'
      return { synced: false, offlineFallback: true, headSha, warning }
    }
    const headSha = await resolveCommit(hubDir, ref)
    if (!headSha) throw new Error('远程仓库没有指定的分支。')
    return { synced: true, offlineFallback: false, headSha }
  }, { timeoutMs: timeoutMs + 5_000 })
}

export async function pinRevisionRef(hubDir, workRef, revName, commitSha) {
  const ref = taskRef(workRef, revName)
  checkSha(commitSha)
  await gitRun(hubDir, ['check-ref-format', ref])
  return withFileLock(join(hubDir, 'meta.lock'), async () => {
    const [commit, current] = await Promise.all([resolveCommit(hubDir, commitSha), resolveCommit(hubDir, ref)])
    if (commit !== commitSha) throw new Error('找不到要保存的 Git 提交。')
    if (current && current !== commitSha) throw new Error('这个版本已发布，不能覆盖。')
    if (!current) await gitRun(hubDir, ['update-ref', ref, commitSha, '0'.repeat(commitSha.length)])
    return ref
  })
}

function parseStatus(raw) {
  const rows = nulList(raw)
  const files = []
  for (let i = 0; i < rows.length; i++) {
    const code = rows[i].slice(0, 2)
    const path = rows[i].slice(3)
    files.push({ path, code, from: /[RC]/.test(code) ? rows[++i] : null })
  }
  return files
}

async function status(dir) {
  return parseStatus(await gitRun(dir, ['status', '--porcelain=v1', '-z', '-uall']))
}

function forbidden(path) {
  return /(^|\/)(node_modules|playwright-report|test-results|\.sj-runtime)(\/|$)|\.sqlite[^/]*$/i.test(path) ||
    localFiles.includes(path)
}

export async function inspectDirtyAndCommit(worktreeDir, {
  message, commit = false, includeUntracked = false, maxFileSizeBytes = 20 * 1024 * 1024,
} = {}) {
  if (!Number.isSafeInteger(maxFileSizeBytes) || maxFileSizeBytes < 0) throw new Error('请指定有效的文件大小上限。')
  const git = args => gitRun(worktreeDir, args)
  const baseSha = await resolveCommit(worktreeDir, 'HEAD')
  const files = await status(worktreeDir)
  const untracked = files.filter(row => row.code === '??').map(row => row.path)
  const blocked = []
  for (const { path, code, from } of files) {
    if (forbidden(path) || (from && forbidden(from))) blocked.push({ path, reason: '不能发布本机配置、依赖或测试数据。' })
    else if (/U|AA|DD/.test(code)) blocked.push({ path, reason: '请先解决文件冲突。' })
    else if (await exists(join(worktreeDir, path))) {
      const { size } = await lstat(join(worktreeDir, path))
      if (size > maxFileSizeBytes) blocked.push({ path, size, reason: '文件超过大小上限。' })
    }
  }
  const ok = !blocked.length && (!untracked.length || includeUntracked)
  let headSha = baseSha
  if (commit && ok && files.length) {
    if (!message?.trim()) throw new Error('请填写提交说明。')
    // A staged deletion or the source of a staged rename no longer exists
    // in the index. Only stage paths that have worktree-side changes.
    const paths = files.filter(row => row.code[1] !== ' ').map(row => row.path)
    if (paths.length) {
      await gitRun(worktreeDir, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { input: paths.join('\0') + '\0' })
    }
    const staged = await status(worktreeDir)
    if (staged.some(row => row.code[1] !== ' ' || forbidden(row.path)) ||
      await resolveCommit(worktreeDir, 'HEAD') !== baseSha) {
      throw new Error('检查期间工作区有变化，请重新检查后再提交。')
    }
    if (staged.length) {
      await git([...identity, 'commit', '-m', message])
      headSha = await resolveCommit(worktreeDir, 'HEAD')
    }
  }
  const committed = headSha !== baseSha
  const changedFiles = committed ? nulList(await git(['diff', '--name-only', '-z', baseSha, headSha])) : files.map(row => row.path)
  const treeSha = (await git(['rev-parse', headSha + '^{tree}'])).trim()
  const diffStat = await git(['diff', '--stat', baseSha, ...(committed ? [headSha] : [])])
  return { ok, committed, baseSha, headSha, treeSha, changedFiles, diffStat, blocked, untracked }
}

const beforeWrite = { preWrite: true, recoveryRequired: false }

function conflict(receipt, files, warning = '这些文件有冲突，已保留本机改动。', writeAttempted = false) {
  // A retry describes this attempt only. Keep the caller's original receipt
  // intact for a later undo, without inheriting its failure or interruption.
  const { preWrite, recoveryRequired, interrupted, warning: oldWarning, reason, ...record } = receipt
  return { ...record, ok: false, status: 409, conflicts: [...new Set(files)], warning,
    ...(writeAttempted ? { recoveryRequired: true } : beforeWrite),
    ...(receipt.refUpdated && { reason: warning }) }
}

async function changeList(hub, from, to) {
  return nulList(await gitRun(hub, ['diff', '--no-renames', '--name-only', '-z', from, to]))
}

async function fingerprint(path) {
  if (!await exists(path)) return null
  const stat = await lstat(path)
  if (stat.isSymbolicLink()) return 'link:' + await readlink(path)
  if (!stat.isFile()) throw new Error('补丁只能修改普通文件和符号链接。')
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return stat.mode + ':' + hash.digest('hex')
}

// git apply leaves the index alone. A subsequent "git add" can change it
// without changing a single worktree byte. Only compare paths in this patch.
async function patchIndex(local, files) {
  const entries = new Map(files.map(path => [path, []]))
  const rows = nulList(await gitRun(local, ['ls-files', '--stage', '-z']))
  for (const row of rows) {
    const tab = row.indexOf('\t')
    entries.get(row.slice(tab + 1))?.push(row.slice(0, tab))
  }
  return files.map(path => entries.get(path).join('\n'))
}

async function applyPatch(hub, local, receipt, markWrite, reverse = false) {
  const { baseSha, headSha, changedFiles: files } = receipt
  const fingerprints = () => Promise.all(files.map(path => fingerprint(join(local, path))))
  let writeAttempted = false
  try {
    if (reverse) {
      if (await fingerprint(receipt.patchPath) !== receipt.patchDigest) {
        return conflict(receipt, files, '补丁已变化，不能安全撤回。')
      }
      const current = await fingerprints()
      const changed = files.filter((_, i) => current[i] !== receipt.afterFiles[i])
      if (changed.length) return conflict(receipt, changed, '应用补丁后文件又有变化，已保留本机版本。')
    } else {
      await mkdir(join(hub, 'patches'), { recursive: true })
      receipt.patchPath = join(hub, 'patches', randomUUID() + '.patch')
      await gitRun(hub, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv',
        '--no-renames', '--output=' + receipt.patchPath, baseSha, headSha])
      receipt.patchDigest = await fingerprint(receipt.patchPath)
    }
    const args = ['apply', '--whitespace=nowarn', ...(reverse ? ['--reverse'] : [])]
    if (files.length) {
      await gitRun(local, [...args, '--check', receipt.patchPath])
      const index = await patchIndex(local, files)
      if (!await sameCheckout(local, receipt.ideBranch, receipt.ideHead)) {
        return conflict(receipt, files, '当前分支或提交已变化，已保留本机改动。')
      }
      if (reverse) {
        const changed = files.filter((_, i) => index[i] !== receipt.patchIndex?.[i])
        if (changed.length) return conflict(receipt, changed, '已选入提交的文件有变化，不能安全撤回。')
      } else receipt.patchIndex = index
      markWrite()
      writeAttempted = true
      await gitRun(local, [...args, receipt.patchPath])
      if (!await sameCheckout(local, receipt.ideBranch, receipt.ideHead)) {
        return conflict(receipt, files, '应用补丁时分支或提交有变化，请检查工作目录。', true)
      }
    }
    return reverse ? { ...receipt, undone: true } : { ...receipt, afterFiles: await fingerprints() }
  } catch (error) {
    const paths = files.filter(path => error.stderr?.includes(path + ':'))
    return conflict(receipt, paths.length ? paths : files,
      writeAttempted ? '无法确认补丁是否已应用，请检查工作目录。' : '补丁未通过检查，已保留本机改动。', writeAttempted)
  }
}

async function isAncestor(dir, ancestor, head) {
  try {
    await gitRun(dir, ['merge-base', '--is-ancestor', ancestor, head])
    return true
  } catch (error) {
    if (error.code === 1) return false
    throw error
  }
}

// Resolve conflicts in a disposable detached worktree. Git 2.37 has no
// merge-tree --write-tree. The IDE only ever sees a completed fast-forward.
async function prepareMerge(hub, beforeHead, headSha) {
  if (await isAncestor(hub, beforeHead, headSha)) return { afterHead: headSha }
  if (await isAncestor(hub, headSha, beforeHead)) return { afterHead: beforeHead }
  const tmp = join(hub, 'merge-' + randomUUID())
  const meta = fn => withFileLock(join(hub, 'meta.lock'), fn)
  await meta(() => gitRun(hub, ['worktree', 'add', '--detach', tmp, beforeHead]))
  try {
    try {
      await gitRun(tmp, [...identity, 'merge', '--no-edit', '--no-ff', headSha])
    } catch (error) {
      const files = nulList(await gitRun(tmp, ['diff', '--name-only', '--diff-filter=U', '-z']))
      if (!files.length) throw error
      return { conflicts: files }
    }
    return { afterHead: await resolveCommit(tmp, 'HEAD') }
  } finally {
    await meta(() => gitRun(hub, ['worktree', 'remove', '--force', '--force', tmp]))
  }
}

async function activeBranch(local) {
  try {
    return (await gitRun(local, ['symbolic-ref', '--quiet', 'HEAD'])).trim().replace(/^refs\/heads\//, '')
  } catch (error) {
    if (error.code === 1) return null // detached HEAD
    throw error
  }
}

// Resolve the registered name from the indexed manifest. The module name can
// differ from its checkout path, and either one can contain spaces or slashes.
function indexedSubmodules(read) {
  const index = nulList(read(['ls-files', '--stage', '-z']))
  if (!index.some(row => /^100(?:644|755) [a-f0-9]+ 0\t\.gitmodules$/.test(row))) return []
  const names = new Map()
  const config = read(['config', '-z', '--blob', ':.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], true)
  for (const entry of nulList(config ?? '')) {
    const [, name, path] = /^submodule\.(.*)\.path\n([\s\S]+)$/.exec(entry) ?? []
    if (path) names.set(path, names.has(path) ? null : name)
  }
  const modules = []
  for (const row of index) {
    const link = /^160000 ([a-f0-9]+) 0\t([\s\S]+)$/.exec(row)
    if (link) modules.push({ head: link[1], path: link[2], name: names.get(link[2]) })
  }
  return modules
}

function physicalPath(path) {
  return realpathSync.native(path).normalize('NFC')
}

function ownsSubmodule(dir, parentAdmin, name) {
  if (!name || name.split(/[\\/]/).some(p => !p || p === '.' || p === '..')) return false
  const pointer = join(dir, '.git')
  if (!lstatSync(pointer, { throwIfNoEntry: false })?.isFile()) return false
  const link = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(pointer, 'utf8'))
  if (!link) return false
  const admin = join(physicalPath(parentAdmin), 'modules', name).normalize('NFC')
  // Reject links redirected to another worktree, even if its HEAD matches.
  return physicalPath(resolve(dir, link[1])) === admin && physicalPath(admin) === admin
}

// Recovery runs synchronously at startup. A stopped read-tree can leave
// both the branch and HEAD untouched, but change files under a private index.
export function inspectGitWorktreeState(localPath) {
  return inspectCheckout(localPath, false)
}

function inspectCheckout(localPath, submodule) {
  const options = {
    cwd: localPath, env: gitEnv(), encoding: 'utf8', timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 128 * 1024 * 1024,
  }
  const read = (args, optional = false) => {
    const result = spawnSync('git', args, options)
    // Git can exit 0 after skipping unreadable untracked directories. Only
    // tolerate the known macOS toolchain diagnostic, not a partial scan.
    const incomplete = result.stderr?.split(/\r?\n/).some(line =>
      line.trim() && !/^git: warning: confstr\(\)/.test(line))
    if (result.error || incomplete || (result.status !== 0 && !(optional && result.status === 1))) {
      throw Object.assign(new Error('无法完整核对 Git 工作目录，请检查文件和读取权限。', { cause: result.error }), { status: 409 })
    }
    if (result.status === 1) return null
    return args.includes('-z') ? result.stdout : result.stdout.trim()
  }
  // --git-path resolves the separate index of linked worktrees as well.
  const location = read(['rev-parse', '--path-format=absolute', '--git-path', 'index',
    ...(submodule ? ['--git-common-dir', '--show-toplevel'] : [])])
  const [index, common, root] = submodule ? location.split(/\r?\n/) : [location]
  const admin = dirname(index)
  // A valid-looking gitfile can still have core.worktree or commondir
  // redirected outside the module. Only trust status for the expected tree.
  if (submodule && (physicalPath(root) !== physicalPath(localPath) || physicalPath(common) !== physicalPath(admin))) {
    throw Object.assign(new Error('子模块的 Git 目录与工作目录不匹配，已保留原文件。'), { status: 409 })
  }
  const lock = index + '.lock'
  const locked = () => !!lstatSync(lock, { throwIfNoEntry: false })
  const branchName = () => read(['symbolic-ref', '--quiet', 'HEAD'], true)?.replace(/^refs\/heads\//, '') ?? null
  const revision = () => read(['rev-parse', '--verify', '--quiet', 'HEAD'], true)
  const wasLocked = locked()
  const branch = branchName(), head = revision()
  // A matching ignored directory is reported once, without expanding a
  // dependency tree. Rename sources are separate NUL fields, not new rows.
  const files = parseStatus(read(['status', '--porcelain=v1', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']))
  let dirty = files.some(file => file.code !== '!!')
  const ignoredPaths = files.filter(file => file.code === '!!')
    .map(file => file.path.replace(/\/$/, '').normalize('NFC'))
  const registeredSubmodules = []
  if (lstatSync(join(localPath, '.gitmodules'), { throwIfNoEntry: false })?.isFile()) {
    for (const { path, name, head: expected } of indexedSubmodules(read)) {
      const dir = join(localPath, path)
      const node = lstatSync(dir, { throwIfNoEntry: false })
      // A gitlink can be absent in sparse checkout or empty before init.
      if (!node || (node.isDirectory() && !readdirSync(dir).length)) continue
      if (!node.isDirectory() || physicalPath(dir) !== join(physicalPath(localPath), path).normalize('NFC') ||
          !ownsSubmodule(dir, admin, name)) {
        dirty = true
        continue
      }
      const child = inspectCheckout(dir, true)
      const prefix = path.normalize('NFC')
      for (const item of child.ignoredPaths) ignoredPaths.push(prefix + '/' + item)
      if (child.head !== expected || child.dirty || child.hasIndexLock || !ownsSubmodule(dir, admin, name)) {
        dirty = true
        continue
      }
      // The slot never installs its own caches inside a submodule. Ignore
      // rules there can conceal private files, or even entire repositories.
      if (child.ignoredPaths.length || containsGitRepository(dir, {
        skipRoot: true, allowedSubmodules: new Set(child.registeredSubmodules),
      })) continue
      registeredSubmodules.push(prefix)
      for (const item of child.registeredSubmodules) registeredSubmodules.push(prefix + '/' + item)
    }
  }
  if (branch !== branchName() || head !== revision()) {
    throw Object.assign(new Error('检查期间分支或提交有变化，请重新检查。'), { status: 409 })
  }
  return { branch, head, dirty, hasIndexLock: wasLocked || locked(), ignoredPaths, registeredSubmodules }
}

async function sameCheckout(local, branch, sha) {
  const [current, head, ref] = await Promise.all([
    activeBranch(local), resolveCommit(local, 'HEAD'),
    branch ? resolveCommit(local, 'refs/heads/' + branch) : sha,
  ])
  return current === branch && head === sha && ref === sha
}

async function checkedOut(local, ref) {
  const worktrees = await gitRun(local, ['worktree', 'list', '--porcelain'])
  return worktrees.split('\n').includes('branch ' + ref)
}

async function checkWorktree(local, receipt, expectedHead, nextHead) {
  if (!await sameCheckout(local, receipt.targetBranch, expectedHead)) {
    return conflict(receipt, [], '当前分支或提交已变化，请重新检查。')
  }
  const files = await status(local)
  if (files.length) return conflict(receipt, files.map(f => f.path), '工作区还有未提交改动，请先处理。')
  // Ignored files are absent from status, and reset --keep can overwrite them.
  const additions = nulList(await gitRun(local, [
    'diff', '--diff-filter=A', '--no-renames', '--name-only', '-z', expectedHead, nextHead,
  ]))
  const collisions = []
  for (const path of additions) {
    if (await exists(join(local, path))) collisions.push(path)
  }
  if (collisions.length) return conflict(receipt, collisions, '这些路径上有本机文件，已保留原文件。')
  const gitDir = (await gitRun(local, ['rev-parse', '--absolute-git-dir'])).trim()
  for (const marker of ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']) {
    if (await exists(join(gitDir, marker))) return conflict(receipt, [], '本机还有 Git 操作正在进行。')
  }
}

async function transferCommit(to, from, sha) {
  if (!await resolveCommit(to, sha)) await gitRun(to, [...fetchFlags, '--no-write-fetch-head', from, sha])
}

// The worktree lock must cover target selection, including unselected refs.
// Only take Git's index.lock during the actual worktree update.
async function withLandingLocks(hub, local, fn) {
  // A failed read before the command and a failed lock release afterwards
  // can both throw instead of returning a conflict. Keep their phases apart.
  let writeAttempted = false
  const markWrite = () => { writeAttempted = true }
  try {
    const gitDir = (await gitRun(local, ['rev-parse', '--absolute-git-dir'])).trim()
    return await withFileLock(join(hub, 'land.lock'), () =>
      withFileLock(join(gitDir, 'sj-land.lock'), () => fn(markWrite)))
  } catch (error) {
    if (writeAttempted) delete error.preWrite
    throw Object.assign(error, writeAttempted ? { recoveryRequired: true } : beforeWrite)
  }
}

async function withCheckout(local, receipt, fn) {
  const gitDir = (await gitRun(local, ['rev-parse', '--absolute-git-dir'])).trim()
  const index = join(gitDir, 'index')
  const lock = index + '.lock'
  try { await copyFile(index, lock, constants.COPYFILE_EXCL) }
  catch (error) {
    if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error
    return conflict(receipt, [], '本机还有 Git 操作正在进行，请稍后重试。')
  }
  let installed = false, headLocked = false
  const headLock = join(gitDir, 'HEAD.lock')
  try {
    // A patch has no update-ref transaction of its own. Hold the HEAD
    // lock as well so even a symbolic-ref change cannot redirect it.
    if (receipt.mode === 'patch') {
      try { await writeFile(headLock, '', { flag: 'wx' }) }
      catch (error) {
        if (error.code !== 'EEXIST') throw error
        return conflict(receipt, [], '当前分支正在变更，请稍后重试。')
      }
      headLocked = true
    }
    return await fn({ env: { GIT_INDEX_FILE: lock }, install: async () => {
      await rename(lock, index)
      installed = true
    } })
  } finally {
    if (headLocked) await rm(headLock, { force: true })
    if (!installed) await rm(lock, { force: true })
  }
}

// Git 2.37 supports prepared reference transactions. Lock the named branch
// with its expected old value before changing files. Never merge/reset a
// mutable HEAD, which may now refer to a completely different user branch.
async function updateCheckedOut(local, receipt, before, after, markWrite, reverse = false) {
  const { targetBranch, changedFiles } = receipt
  const ref = 'refs/heads/' + targetBranch
  return withCheckout(local, receipt, async ({ env, install }) => {
    const failure = await checkWorktree(local, receipt, before, after)
    if (failure) return failure
    const success = reverse ? { ...receipt, undone: true } : { ...receipt, afterHead: after }
    if (before === after) return success
    markWrite()
    const child = spawn('git', ['update-ref', '--no-deref', '--stdin'], {
      cwd: local, env: gitEnv(), windowsHide: true, timeout: 120_000,
    })
    const closed = new Promise(done => {
      child.once('close', done)
      child.once('error', () => done(-1))
    })
    child.stdin.on('error', () => {})
    child.stderr.resume()
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const send = async (commands, op) => {
      child.stdin.write(commands + '\n')
      if ((await replies.next()).value !== op + ': ok') throw new Error('Git 未能更新目标分支。')
    }
    const readTree = (from, to) => gitRun(local, ['read-tree', '-m', '-u', from, to], { env })
    let filesChanged = false, committed = false
    try {
      await send('start', 'start')
      await send('update ' + ref + ' ' + after + ' ' + before + '\nprepare', 'prepare')
      if (!await sameCheckout(local, targetBranch, before)) throw new Error('分支已变化。')
      // Work on a private index. A failed update leaves the original index
      // intact. Two-tree mode checks local data instead of forcing a reset.
      await gitRun(local, ['update-index', '--refresh'], { env })
      await readTree(before, after)
      filesChanged = true
      if (!await sameCheckout(local, targetBranch, before)) throw new Error('分支已变化。')
      await send('commit', 'commit')
      committed = true
      if (!await sameCheckout(local, targetBranch, after)) throw new Error('分支已变化。')
      await install()
      return success
    } catch {
      child.stdin.end() // EOF aborts any prepared but uncommitted update.
      await closed
      try {
        if (committed || filesChanged) {
          if (!await sameCheckout(local, targetBranch, committed ? after : before)) throw new Error('分支已变化。')
        }
        if (committed) await gitRun(local, ['update-ref', '--no-deref', ref, before, after])
        if (filesChanged) await readTree(after, before)
        if (!await sameCheckout(local, targetBranch, before) || (await status(local)).length) {
          throw new Error('分支或文件已变化。')
        }
      } catch {
        return conflict(receipt, changedFiles, '分支或文件有变化，无法确认恢复结果，请检查工作目录。', true)
      }
      return conflict(receipt, changedFiles, 'Git 未能更新分支，原来的提交和文件已保留。', true)
    } finally {
      child.stdin.end()
      await closed
    }
  })
}

async function updateUnselected(local, receipt, before, after, markWrite) {
  const ref = 'refs/heads/' + receipt.targetBranch
  if (await checkedOut(local, ref)) return conflict(receipt, [], '目标分支正在工作区使用。')
  try {
    markWrite()
    await gitRun(local, ['update-ref', '--no-deref',
      ...(after ? [ref, after, before ?? '0'.repeat(after.length)] : ['-d', ref, before])])
  } catch { return conflict(receipt, [], '无法确认目标分支是否已更新，请检查该分支。', true) }
  // The update succeeded. A concurrent checkout may already depend on it.
  // Never rewind (or delete) that ref, including during an interrupted undo.
  const review = reason => ({
    ...conflict(receipt, [], reason, true), reason, refUpdated: true,
    beforeHead: before, afterHead: after, updatedHead: after,
    ...(receipt.mode === 'branch' && { createdBranch: before === null }),
  })
  try {
    if (await resolveCommit(local, ref) !== after) return review('更新后目标分支又有变化，请检查该分支。')
    if (await checkedOut(local, ref)) return review('更新后目标分支已被检出，保留了当前提交，请检查工作目录。')
  } catch {
    return review('已更新目标分支，但无法确认工作目录状态，请检查后再继续。')
  }
}

export async function landRevision(hubDir, userLocalPath, {
  workRef, revName, headSha, baseSha, taskBaseSha, parentRevSha, mode, targetBranch,
  expectedBranch, expectedHead, expectedCheckedOut,
}) {
  const hub = resolve(hubDir)
  const local = await realpath(userLocalPath)
  if (!['branch', 'merge', 'patch'].includes(mode)) throw new Error('请指定合并、应用补丁或创建分支。')
  const ref = taskRef(workRef, revName)
  checkSha(headSha)
  checkSha(baseSha)
  const [current, ideHead] = await Promise.all([activeBranch(local), resolveCommit(local, 'HEAD')])
  const branch = mode === 'branch' ? 'sj/' + workRef : targetBranch ?? current
  if (!branch && mode === 'merge') return conflict({ mode, changedFiles: [] }, [], '请先切换到目标分支。')
  const branchRef = 'refs/heads/' + branch
  if (branch) await gitRun(local, ['check-ref-format', branchRef])
  const beforeHead = mode === 'merge' ? await resolveCommit(local, branchRef) : ideHead
  await gitRun(hub, ['check-ref-format', ref])
  const pinned = await resolveCommit(hub, ref)
  if (pinned && pinned !== headSha) throw new Error('提交与这个版本的记录不一致。')
  taskBaseSha ??= baseSha
  parentRevSha ??= baseSha
  for (const sha of new Set([baseSha, parentRevSha, taskBaseSha])) {
    checkSha(sha)
    if (!await isAncestor(hub, sha, headSha)) throw new Error('提交与指定的起点不一致。')
  }
  return withLandingLocks(hub, local, async markWrite => {
    // The caller may have recorded a destination before waiting for either
    // lock. expectedHead is that *target ref*, including null for a new branch.
    const [unchanged, targetHead] = await Promise.all([
      sameCheckout(local, current, ideHead), branch ? resolveCommit(local, branchRef) : ideHead,
    ])
    if (!unchanged || (mode !== 'branch' && targetHead !== beforeHead) ||
        (expectedBranch !== undefined && expectedBranch !== branch) ||
        (expectedHead !== undefined && expectedHead !== targetHead) ||
        (expectedCheckedOut !== undefined && expectedCheckedOut !== (branch === current))) {
      return conflict({ mode, targetBranch: branch, changedFiles: [] }, [], '目标分支、提交或检出状态已变化，请重新检查。')
    }
    // An incremental patch only makes sense once the preceding delivery is
    // an ancestor of the destination. Otherwise include all changes since r0.
    const incremental = beforeHead && parentRevSha !== taskBaseSha &&
      await resolveCommit(local, parentRevSha) && await isAncestor(local, parentRevSha, beforeHead)
    const effectiveBase = incremental ? parentRevSha : taskBaseSha
    const receipt = {
      ok: true, conflicts: [], workRef, revName, headSha, baseSha: effectiveBase, mode,
      taskBaseSha, parentRevSha, changedFiles: await changeList(hub, effectiveBase, headSha),
      userLocalPath: local, hubDir: hub, targetBranch: branch, ideHead, beforeHead, afterHead: beforeHead,
    }
    if (!await sameCheckout(local, current, ideHead)) return conflict(receipt, [], '当前分支或提交已变化，请重新检查。')
    if (mode === 'patch') {
      if (branch !== current) return conflict(receipt, [], '请先切换到要应用补丁的分支。')
      return withCheckout(local, receipt, () => applyPatch(hub, local, { ...receipt, ideBranch: current }, markWrite))
    }
    if (mode === 'branch') {
      if (targetHead || await checkedOut(local, branchRef)) {
        return conflict(receipt, [], '这个分支已存在，没有覆盖。')
      }
      await transferCommit(local, hub, headSha)
      const failure = await updateUnselected(local, receipt, null, headSha, markWrite)
      if (failure) return failure
      return { ...receipt, afterHead: headSha, createdBranch: true }
    }
    if (!beforeHead) return conflict(receipt, [], '请指定本机已有的目标分支。')
    receipt.checkedOut = branch === current
    if (receipt.checkedOut && ideHead !== beforeHead) return conflict(receipt, [], '目标分支已变化，请重试。')
    if (!receipt.checkedOut && await checkedOut(local, branchRef)) {
      return conflict(receipt, [], '目标分支正在另一个工作区使用。')
    }
    await withFileLock(join(hub, 'fetch.lock'), () => transferCommit(hub, local, beforeHead))
    const prepared = await prepareMerge(hub, beforeHead, headSha)
    if (prepared.conflicts) return conflict(receipt, prepared.conflicts)
    const { afterHead } = prepared
    await transferCommit(local, hub, afterHead)
    receipt.changedFiles = await changeList(hub, beforeHead, afterHead)
    if (receipt.checkedOut) return updateCheckedOut(local, receipt, beforeHead, afterHead, markWrite)
    const failure = await updateUnselected(local, receipt, beforeHead, afterHead, markWrite)
    if (failure) return failure
    return { ...receipt, afterHead }
  })
}

export async function undoLanding(hubDir, userLocalPath, receipt) {
  let hub, local
  try {
    hub = resolve(hubDir)
    local = await realpath(userLocalPath)
  } catch (error) { throw Object.assign(error, beforeWrite) }
  // An update that lost the subsequent checkout race is reversible only
  // with both ends of the actual ref change, never with a pre-write conflict.
  const recovering = receipt?.refUpdated === true && receipt.recoveryRequired === true
  if ((!recovering && receipt?.ok !== true) || receipt.undone || hub !== receipt.hubDir || local !== receipt.userLocalPath) {
    throw Object.assign(new Error('请提供这个项目成功应用版本时的记录。'), beforeWrite)
  }
  return withLandingLocks(hub, local, async markWrite => {
    const { mode, targetBranch, afterHead, beforeHead } = receipt
    const ref = 'refs/heads/' + targetBranch
    if (recovering) {
      const merge = mode === 'merge' && receipt.checkedOut === false && beforeHead !== null && afterHead !== null
      const branch = mode === 'branch' && receipt.headSha && targetBranch === 'sj/' + receipt.workRef &&
        ((beforeHead === null && afterHead === receipt.headSha) || (afterHead === null && beforeHead === receipt.headSha))
      if ((!merge && !branch) || typeof targetBranch !== 'string' || !targetBranch || receipt.updatedHead !== afterHead) {
        throw new Error('分支更新记录不完整。')
      }
      if (beforeHead !== null) checkSha(beforeHead)
      if (afterHead !== null) checkSha(afterHead)
      await gitRun(local, ['check-ref-format', ref])
    }
    if (mode === 'patch') return withCheckout(local, receipt, () => applyPatch(hub, local, receipt, markWrite, true))
    if (await resolveCommit(local, ref) !== afterHead) return conflict(receipt, [], '分支已变化，不能直接撤回。')
    if (mode === 'merge' && receipt.checkedOut) return updateCheckedOut(local, receipt, afterHead, beforeHead, markWrite, true)
    if (!recovering && mode !== 'merge' && !(mode === 'branch' && receipt.createdBranch)) throw new Error('应用记录不完整。')
    const previous = mode === 'branch' && !recovering ? null : beforeHead
    const failure = await updateUnselected(local, receipt, afterHead, previous, markWrite)
    if (failure) return failure
    if (recovering) {
      const { status, warning, reason, preWrite, interrupted, ...record } = receipt
      return { ...record, ok: true, undone: true, recoveryRequired: false, conflicts: [] }
    }
    return { ...receipt, undone: true }
  })
}

// A bare repository can be missing its config during recovery.
export function gitRoot(entries) {
  if (entries.some(entry => entry.name.toLowerCase() === '.git')) return true
  const marker = (name, directory) => entries.some(entry => entry.name === name &&
    (entry.isSymbolicLink() || (directory ? entry.isDirectory() : entry.isFile())))
  return marker('HEAD', false) && marker('objects', true) && marker('refs', true)
}

export function containsGitRepository(dir, { skipRoot = false, skipRootPointer = skipRoot, allowedSubmodules = new Set() } = {}) {
  const pending = [dir]
  const allowed = new Set(allowedSubmodules)
  try {
    while (pending.length) {
      const current = pending.pop()
      if (!lstatSync(current).isDirectory()) return true
      let entries = readdirSync(current, { withFileTypes: true })
      // Exempt exactly one verified pointer per path. Descend into every
      // module, including caches and any further nested working trees.
      const exempt = current === dir ? skipRootPointer :
        allowed.size && allowed.delete(relative(dir, current).split(sep).join('/').normalize('NFC'))
      if (exempt) {
        const pointer = entries.find(entry => entry.name === '.git')
        if (!pointer?.isFile() || !/^gitdir: .+/.test(readFileSync(join(current, '.git'), 'utf8'))) return true
        entries = entries.filter(entry => entry !== pointer)
      }
      if (gitRoot(entries)) return true
      for (const entry of entries) {
        if (entry.isDirectory()) pending.push(join(current, entry.name))
        else if (entry.isSymbolicLink()) statSync(join(current, entry.name))
      }
    }
    return allowed.size !== 0
  } catch { return true }
}
