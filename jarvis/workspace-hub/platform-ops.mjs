import {
  accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, statfsSync, statSync, symlinkSync,
  unlinkSync, writeFileSync, createReadStream,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { randomInt, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const windows = process.platform === 'win32'
const runFile = promisify(execFile)

export function normalizeNfcPath(p) {
  return p.normalize('NFC')
}

function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'ESRCH' ? false : true
  }
}

const lockStat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const sameLockNode = (a, b) => a && b && a.ino === b.ino && a.dev === b.dev && a.birthtimeNs === b.birthtimeNs
const sameLockEntry = (a, b) => sameLockNode(a, b) && a.ctimeNs === b.ctimeNs
// A rename may advance ctime. All other stamp attributes must survive the move.
const sameRenamedStamp = (a, b) => sameLockNode(a, b) && b.isFile() && a.mode === b.mode &&
  a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs
const abandonedLocks = new Map()
const transientReleaseErrors = new Set(['EBUSY', 'EPERM', 'EACCES'])
const ownerStampName = /^owner-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.json$/

export function isLockReleaseDirectoryName(name) {
  return /^\.sj-lock-release-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name)
}

function lockDirectory(path) {
  const info = lockStat(path)
  if (info && !info.isDirectory()) {
    throw Object.assign(Error(`原目录里已有同名文件 ${basename(path)}，请先移开后再重试。`),
      { preWrite: true, recoveryRequired: false })
  }
  return info
}

// Retire the whole directory before deleting the stamp. Once rename succeeds,
// even a crash between unlink and rmdir cannot strand an empty public lock.
function retireDirectoryLock(path, expected, name, stamp) {
  const dir = lockStat(path)
  if (!dir?.isDirectory() || !sameLockNode(expected, dir) || !stamp?.isFile()) return false
  const entries = readdirSync(path)
  if (entries.length !== 1 || entries[0] !== name || !sameLockEntry(stamp, lockStat(join(path, name))) ||
      !sameLockEntry(dir, lockStat(path))) return false
  const released = join(dirname(path), '.sj-lock-release-' + randomUUID())
  renameSync(path, released)
  try {
    // Rename can change the directory ctime. Never follow a replacement
    // directory or delete an unfamiliar stamp, even in the private location.
    const file = join(released, name)
    if (sameLockNode(dir, lockStat(released)) && sameLockEntry(stamp, lockStat(file))) {
      unlinkSync(file)
      if (sameLockNode(dir, lockStat(released))) rmdirSync(released)
    }
  } catch { /* Cleanup is optional once the fixed name is free. */ }
  return true
}

// Every attempt rechecks the directory and its sole stamp. Async callers
// yield between attempts, including while an expired lock is being claimed.
function retireWithRetry(retire, sync, failed) {
  const attempt = (retries = 0) => {
    try {
      if (retire()) return true
    } catch (error) {
      if (retries < 5 && transientReleaseErrors.has(error.code)) {
        const pause = 2 * (retries + 1)
        if (!sync) return delay(pause).then(() => attempt(retries + 1))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause)
        return attempt(retries + 1)
      }
      failed(error)
      return false
    }
    failed()
    return false
  }
  return attempt()
}

// A completed callback may have left a live PID in its stamp. Only this
// process knows which exact directory and stamp it has finished using.
function retryAbandonedLock(path) {
  const abandoned = abandonedLocks.get(path)
  if (!abandoned) return
  const { dirId, ownerFile, ownerId, unverifiedRename } = abandoned
  try {
    const current = lockStat(path)
    if (!current?.isDirectory() || !sameLockNode(dirId, current)) {
      abandonedLocks.delete(path)
      return
    }
    const stamp = lockStat(join(path, ownerFile))
    const matches = unverifiedRename ? sameRenamedStamp(ownerId, stamp) : sameLockEntry(ownerId, stamp)
    if (!matches || retireDirectoryLock(path, dirId, ownerFile, stamp)) {
      abandonedLocks.delete(path)
    }
  } catch (error) {
    if (error.code === 'ENOENT') abandonedLocks.delete(path)
    else if (!transientReleaseErrors.has(error.code)) throw error
  }
}

function canReapStamp(name, directoryOnly) {
  const claim = /^reaping-([1-9]\d*)-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.json$/.exec(name)
  if (claim) return ownerAlive(Number(claim[1])) === false
  return directoryOnly ? ownerStampName.test(name)
    : /^owner-[\da-f-]+\.json$/.test(name)
}

// Two waiters may have verified the same dead owner. Only one can rename
// its unique stamp. The loser must never rename a successor's lock directory.
function retireExpiredLock(path, dir, name, stamp, sync) {
  const file = join(path, name)
  if (!sameLockEntry(dir, lockStat(path)) || !sameLockEntry(stamp, lockStat(file))) return false
  const claim = 'reaping-' + process.pid + '-' + randomUUID() + '.json'
  const claimed = join(path, claim)
  let moved
  renameSync(file, claimed)
  return retireWithRetry(() => {
    if (!moved) {
      const current = lockStat(claimed)
      if (!sameRenamedStamp(stamp, current)) return false
      moved = current
    }
    return retireDirectoryLock(path, dir, claim, moved)
  }, sync, error => {
    let rolledBack = false
    try {
      // Never move an unreadable or replaced claim. Use a fresh owner name
      // so a waiter that saw the old name cannot claim it a second time.
      if (moved && sameLockNode(dir, lockStat(path)) && sameLockEntry(moved, lockStat(claimed))) {
        renameSync(claimed, join(path, 'owner-' + randomUUID() + '.json'))
        rolledBack = true
      }
    } finally {
      // Even when the first stat failed, the pre-rename inode is known.
      // Never adopt the identity of an unexpected replacement.
      if (!rolledBack) {
        abandonedLocks.set(path, { dirId: dir, ownerFile: claim, ownerId: moved ?? stamp, unverifiedRename: !moved })
      }
    }
    if (error) throw error
  })
}

// In a user directory neither age nor a familiar filename establishes
// ownership. Require the unique stamp of a dead process and recheck both
// inodes and the directory contents before removing just that stamp.
function reapDirectoryLock(path, { released = false, sync = false } = {}) {
  const dir = released ? lockStat(path) : lockDirectory(path)
  if (!dir?.isDirectory()) return
  const entries = readdirSync(path), name = entries[0]
  if (released && !entries.length) {
    if (sameLockEntry(dir, lockStat(path))) rmdirSync(path)
    return
  }
  // A leftover reaping stamp must pass both checks: its reaper PID here
  // and the original owner PID in the verified JSON below.
  if (entries.length !== 1 || !canReapStamp(name, true)) return
  const file = join(path, name), stamp = lockStat(file)
  if (!stamp?.isFile() || stamp.nlink !== 1n || stamp.size > 1024n) return
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!sameLockEntry(stamp, fstatSync(fd, { bigint: true }))) return
    const owner = JSON.parse(readFileSync(fd, 'utf8'))
    if (!Number.isSafeInteger(owner?.createdAt) || Object.keys(owner).length !== 2 || owner.createdAt <= 0 ||
        owner.createdAt > Date.now() || ownerAlive(owner.pid) !== false) return
  } catch (error) {
    if (error instanceof SyntaxError) return
    throw error
  } finally { closeSync(fd) }
  if (!sameLockEntry(dir, lockDirectory(path))) return
  if (released) return retireDirectoryLock(path, dir, name, stamp)
  return retireExpiredLock(path, dir, name, stamp, sync)
}

// A previous release may have stopped between rename, unlink and rmdir.
// Only inspect siblings, once per acquisition. An inaccessible or unverified
// leftover must neither block the new lock nor be removed recursively.
function cleanReleasedLocks(lockPath) {
  const parent = dirname(lockPath)
  let siblings
  try { siblings = readdirSync(parent) } catch { return }
  for (const name of siblings) {
    if (!isLockReleaseDirectoryName(name) || name === basename(lockPath)) continue
    try { reapDirectoryLock(join(parent, name), { released: true }) } catch { /* Leave it for a later check. */ }
  }
}

// Only locks in managed storage may use the old single-file format.
function reapLock(path, staleMs, { directoryOnly = false, sync = false } = {}) {
  try {
    if (directoryOnly) return reapDirectoryLock(path, { sync })
    const stat = lockStat(path)
    if (!stat) return
    let file = path, stamp
    if (stat.isDirectory()) {
      const entries = readdirSync(path)
      if (!entries.length) {
        if (Date.now() - Number(stat.mtimeMs) >= staleMs) rmdirSync(path)
        return
      }
      if (entries.length !== 1 || !canReapStamp(entries[0], false)) return
      file = join(path, entries[0])
      stamp = lockStat(file)
      if (!stamp?.isFile()) return
    } else if (!stat.isFile()) return

    let owner
    try {
      owner = JSON.parse(readFileSync(file, 'utf8'))
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
    }
    const alive = ownerAlive(owner?.pid ?? owner)
    // A long fetch or a suspended process can outlive staleMs. Never take a
    // lock away from a live writer just because its event loop was paused.
    if (alive || (alive == null && Date.now() - Number(stat.mtimeMs) < staleMs)) return
    if (stat.isDirectory()) return retireExpiredLock(path, stat, basename(file), stamp, sync)
    unlinkSync(file)
    return true
  } catch (err) {
    if (!['ENOENT', 'ENOTDIR', 'EISDIR', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
}

export function withFileLock(lockPath, fn, {
  timeoutMs = 30_000, staleMs = 120_000, sync = false, directoryOnly = false,
} = {}) {
  if (![timeoutMs, staleMs].every(value => Number.isFinite(value) && value >= 0)) {
    throw new RangeError('锁的等待时间和过期时间必须是非负数。')
  }
  const path = resolve(lockPath)
  const start = performance.now()
  const token = randomUUID()
  const name = `owner-${token}.json`
  const candidate = `${path}.${token}`
  mkdirSync(dirname(path), { recursive: true })
  cleanReleasedLocks(path)
  mkdirSync(candidate, { mode: 0o700 })
  let acquired = false, ownerStamp, directoryStamp
  const claim = () => {
    retryAbandonedLock(path)
    // POSIX rename could otherwise replace an existing empty user directory.
    if (directoryOnly && lockDirectory(path)) return false
    try {
      renameSync(candidate, path)
      acquired = true
      return true
    } catch (err) {
      if (directoryOnly) lockDirectory(path)
      if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM', 'EACCES'].includes(err.code)) throw err
      if ((err.code === 'EPERM' || err.code === 'EACCES') && !existsSync(path)) throw err
      return false
    }
  }
  const release = () => retireWithRetry(
    () => retireDirectoryLock(acquired ? path : candidate, directoryStamp, name, ownerStamp), sync,
    err => {
      if (!err) return
      if (acquired && transientReleaseErrors.has(err.code)) {
        abandonedLocks.set(path, { dirId: directoryStamp, ownerFile: name, ownerId: ownerStamp })
      }
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
    })
  const busy = () => Object.assign(new Error('其他操作还没结束，请稍后再试。'), { code: 'ETIMEDOUT', status: 409 })
  const stamp = () => {
    const file = join(candidate, name)
    writeFileSync(file, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { flag: 'wx' })
    ownerStamp = lockStat(file)
    directoryStamp = lockStat(candidate)
  }
  // The legacy cleanup host consumes a synchronous result. Never block the
  // event loop waiting for an async collector owned by this same process.
  if (sync) {
    try {
      stamp()
      if (!claim()) {
        reapLock(path, staleMs, { directoryOnly, sync })
        if (!claim()) throw busy()
      }
      return fn()
    } finally { release() }
  }
  return (async () => {
    try {
      stamp()
      while (!claim()) {
        const reaped = reapLock(path, staleMs, { directoryOnly })
        if ((reaped instanceof Promise ? await reaped : reaped) && claim()) break
        const left = timeoutMs - (performance.now() - start)
        if (left <= 0) throw busy()
        await delay(Math.min(left, randomInt(6, 20)))
      }
      return await fn()
    } finally { await release() }
  })()
}

export function excludeFromIndexing(dir, { tmutil = true } = {}) {
  mkdirSync(dir, { recursive: true })
  const marker = join(dir, '.metadata_never_index')
  try {
    writeFileSync(marker, '', { flag: 'wx' })
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    return marker
  }
  if (tmutil && process.platform === 'darwin') {
    const child = spawn('/usr/bin/tmutil', ['addexclusion', resolve(dir)], { stdio: 'ignore', timeout: 5_000 })
    child.on('error', () => {})
    child.unref()
  }
  return marker
}

export function linkDirectory(target, linkPath) {
  if (!statSync(target).isDirectory()) throw new TypeError('请选择一个目录来创建链接。')
  mkdirSync(dirname(linkPath), { recursive: true })
  symlinkSync(resolve(target), linkPath, windows ? 'junction' : 'dir')
  return linkPath
}

export function getDiskFreeBytes(dir) {
  const { bavail, bsize } = statfsSync(dir, { bigint: true })
  return Number(bavail * bsize)
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function bundledRipgrep(root, binary) {
  const resolver = createRequire(join(resolve(root), 'package.json'))
  const search = [resolver]
  for (const name of ['@deepseek-ai/dsh-tool-fs-search', 'dsh-tool-fs-search', '@vscode/ripgrep']) {
    for (const req of [...search]) {
      try {
        const entry = req.resolve(name)
        search.push(createRequire(entry))
        const oldBinary = resolve(dirname(entry), '../bin', binary)
        if (executable(oldBinary)) return oldBinary
      } catch { /* optional dependency */ }
    }
  }
  const name = `@vscode/ripgrep-${process.platform}-${process.arch}/bin/${binary}`
  for (const req of search) {
    try {
      const file = req.resolve(name)
      if (executable(file)) return file
    } catch { /* this package layout may not include a platform binary */ }
  }
}

// Return null when rg is absent. searchProjectFiles handles that case directly.
export function resolveRipgrepBinary({ dshPackage = process.env.DSH_PACKAGE, path = process.env.PATH, bundled = true } = {}) {
  const binary = windows ? 'rg.exe' : 'rg'
  const paths = (path ?? '').split(delimiter).filter(Boolean)
  if (bundled) {
    const roots = new Set([dshPackage, dirname(fileURLToPath(import.meta.url)), process.cwd()])
    for (const dir of paths) {
      const cli = join(dir, windows ? 'dsh.cmd' : 'dsh')
      if (executable(cli)) roots.add(dirname(realpathSync(cli)))
    }
    // Also support the repository's local DSH installation from a linked worktree.
    let dir = process.cwd()
    while (dirname(dir) !== dir) {
      const parent = basename(dir) === '.artifacts' ? dir : join(dir, '.artifacts')
      const pkg = join(parent, 'dsh-runtime/lib/node_modules/@deepseek-ai/dsh')
      if (existsSync(pkg)) roots.add(pkg)
      dir = dirname(dir)
    }
    for (const root of roots) {
      if (!root) continue
      const found = bundledRipgrep(root, binary)
      if (found) return found
    }
  }
  for (const dir of paths) {
    const file = resolve(dir, binary)
    if (executable(file)) return file
  }
  return null
}

const ignoredDirs = ['.git', 'node_modules', '.venv', 'target', '.trash']

async function* sourceFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name)
    if (entry.isFile()) yield file
    else if (entry.isDirectory() && !ignoredDirs.includes(entry.name)) yield* sourceFiles(file)
  }
}

async function nodeSearch(root, query, ignoreCase, maxResults) {
  const results = []
  const fold = s => ignoreCase ? s.toLowerCase() : s
  const needle = fold(query)
  for await (const file of sourceFiles(root)) {
    const input = createReadStream(file)
    input.once('data', chunk => {
      if (chunk.includes(0)) lines.close()
    })
    const lines = createInterface({ input, crlfDelay: Infinity })
    let line = 0
    try {
      for await (const text of lines) {
        line++
        if (text.includes('\0')) break
        if (!fold(text).includes(needle)) continue
        results.push({ path: normalizeNfcPath(relative(root, file)), line, text })
        if (results.length >= maxResults) return results
      }
    } finally {
      lines.close()
      input.destroy()
    }
  }
  return results
}

export async function searchProjectFiles(dir, query, { binary = resolveRipgrepBinary(), maxResults = 100, ignoreCase = false } = {}) {
  if (!Number.isSafeInteger(maxResults) || maxResults < 1) throw new RangeError('搜索结果上限必须是正整数。')
  if (typeof query !== 'string' || /[\r\n\0]/.test(query)) throw new TypeError('请输入单行搜索文字。')
  const root = realpathSync(dir)
  if (binary) {
    const args = ['--no-config', '--json', '--fixed-strings', '--no-ignore', '--hidden',
      ...ignoredDirs.flatMap(name => ['--glob', `!${name}`]), ...(ignoreCase ? ['-i'] : []), '--', query, '.']
    const child = spawn(binary, args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
    const completed = new Promise(resolve => {
      child.once('error', () => resolve(false))
      child.once('close', code => resolve(code === 0 || code === 1))
    })
    const results = []
    try {
      for await (const row of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        const { type, data } = JSON.parse(row)
        if (type !== 'match' || !data.path.text || data.lines.text == null) continue
        results.push({ path: normalizeNfcPath(relative(root, resolve(root, data.path.text))),
          line: data.line_number, text: data.lines.text.replace(/\r?\n$/, '') })
        if (results.length >= maxResults) return results
      }
      if (await completed) return results
    } finally {
      if (child.exitCode == null) child.kill()
    }
  }
  return nodeSearch(root, query, ignoreCase, maxResults)
}

function physicalPath(p) {
  const path = resolve(p)
  if (dirname(path) === path || lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path)
  return join(physicalPath(dirname(path)), basename(path))
}

function inside(dir, parent) {
  const normalized = path => process.platform === 'linux' ? path : normalizeNfcPath(path).toLowerCase()
  const root = normalized(parent)
  const file = normalized(dir)
  return file === root || file.startsWith(root.endsWith(sep) ? root : root + sep)
}

let nextPortBlock = randomInt(530)

// The lease transaction supplies a unique 100-port block. Servers that can
// report their actual listening port bind to :0, never probe and release a port.
export function allocateSlotRuntimeEnv(slotDir, slotIndex, {
  portBase = (120 + nextPortBlock++ % 530) * 100,
  env = process.env, runtimeDir, productionDataDir, stateDir, runtimeTmpRoot, privateRuntime = false,
} = {}) {
  if (!Number.isSafeInteger(slotIndex) || slotIndex < 0) throw new RangeError('工作区编号无效。')
  if (!Number.isSafeInteger(portBase) || portBase < 1024 || portBase + 99 > 65535 ||
      (portBase <= 4318 && portBase + 99 >= 4318)) {
    throw new RangeError('端口范围无效或与在线服务的 4318 端口重叠。')
  }
  const slot = resolve(slotDir)
  const live = [productionDataDir, stateDir, env.DSH_HOME, env.SUPERJARVIS_HOME, env.JARVIS_STATE_DIR]
    .filter(Boolean).map(physicalPath)
  const production = path => live.some(dir => inside(path, dir)) ||
    /(?:^|[\\/])\.artifacts[\\/]jarvis-dsh[\\/]home(?:[\\/]|$)/i.test(path)
  // The managed repositories and SQLite may intentionally live in the
  // production backup tree. Never create a test profile in that tree.
  const local = privateRuntime ? join(slot, '.sj-runtime') : join(dirname(slot), '.runtime', basename(slot))
  const external = runtimeTmpRoot || (production(physicalPath(local)) ? tmpdir() : null)
  const root = resolve(runtimeDir ?? (external || privateRuntime
    ? join(external || local, 'sj-runtime-' + randomUUID()) : local))
  const runtime = physicalPath(root)
  if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() ||
      (!runtimeDir && !external && !inside(runtime, physicalPath(privateRuntime ? slot : dirname(slot))))) {
    throw new Error('运行目录指向了其他位置，请使用独立的目录。')
  }
  const dataRoot = env.SUPERJARVIS_DATA_DIR && physicalPath(env.SUPERJARVIS_DATA_DIR)
  const folders = {
    TMPDIR: 'tmp', TEST_DATA_DIR: 'test-data', PLAYWRIGHT_USER_DATA_DIR: 'browser-profile',
    SUPERJARVIS_DATA_DIR: 'data', DSH_HOME: 'home', JARVIS_STATE_DIR: 'home/jarvis-state',
    VITE_CACHE_DIR: 'vite', VITEST_CACHE_DIR: 'vitest',
  }
  const paths = Object.fromEntries(Object.entries(folders).map(([key, dir]) => [key, join(root, dir)]))
  for (const path of [root, ...Object.values(paths)]) {
    const actual = physicalPath(path)
    if (production(actual) ||
        (dataRoot && inside(dataRoot, actual)) || !inside(actual, runtime) ||
        lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('工作区与在线服务或其他目录重叠，请另选运行目录。')
    }
  }
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true })
  const scoped = {
    ...paths, TMP: paths.TMPDIR, TEMP: paths.TMPDIR,
    SUPERJARVIS_HOME: paths.DSH_HOME, JARVIS_HOME: paths.DSH_HOME, JARVIS_DATA_DIR: paths.SUPERJARVIS_DATA_DIR,
    SJ_SLOT_INDEX: String(slotIndex), SJ_PORT_BASE: String(portBase),
    PORT: '0', DSH_PORT: '0', JARVIS_PORT: '0', SUPERJARVIS_PORT: '0',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', PLAYWRIGHT_SKIP_BROWSER_GC: '1',
  }
  // Preserve PATH, proxies and the shared PLAYWRIGHT_BROWSERS_PATH. Remove
  // inherited service addresses, including alternate casings on Windows.
  const result = {}
  for (const [key, value] of Object.entries(env)) {
    if (/^SUPERJARVIS_RUN_(ID|TOKEN)$/i.test(key)) continue
    if (Object.hasOwn(scoped, key.toUpperCase()) || /(^|:)4318(?:\D|$)/.test(value)) continue
    if (/^(?:DSH|SUPERJARVIS|JARVIS|SJ|PLAYWRIGHT)_.*(?:URL|ORIGIN|ENDPOINT)$/i.test(key)) continue
    if (typeof value === 'string' && isAbsolute(value) && live.some(dir => inside(value, dir))) continue
    result[key] = value
  }
  return Object.assign(result, scoped)
}

const managers = [
  ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'], ['uv.lock', 'uv'], ['requirements.txt', 'pip'],
  ['pnpm-workspace.yaml', 'pnpm'], ['package.json', 'npm'], ['pyproject.toml', 'pip'],
  ['setup.py', 'pip'], ['Pipfile', 'pip'],
]

function selectManager(files, manifest) {
  const declared = /^(pnpm|npm|yarn)(?:@|$)/.exec(manifest?.packageManager ?? '')
  if (declared) return declared[1]
  return managers.find(([name]) => files.has(name))?.[1] ?? null
}

export function detectPackageManager(dir) {
  const files = new Set(readdirSync(dir))
  let manifest
  if (files.has('package.json')) {
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
    }
  }
  return selectManager(files, manifest)
}

function roughSize(root, until) {
  let bytes = 0, fileCount = 0
  const stack = [root]
  while (stack.length) {
    const dir = opendirSync(stack.pop())
    try {
      for (let entry; (entry = dir.readSync());) {
        if (performance.now() > until || fileCount >= 10_000 || bytes >= 500 * 1024 ** 2) {
          return { bytes, fileCount, sizeTier: 'large', estimated: true }
        }
        const child = join(dir.path, entry.name)
        if (entry.isDirectory() && !ignoredDirs.includes(entry.name)) stack.push(child)
        if (entry.isFile()) {
          bytes += statSync(child, { throwIfNoEntry: false })?.size ?? 0
          fileCount++
        }
      }
    } finally {
      dir.closeSync()
    }
  }
  return { bytes, fileCount, sizeTier: bytes >= 500 * 1024 ** 2 || fileCount >= 10_000 ? 'large' : 'small', estimated: false }
}

async function inspectGit(cwd, args, until, traceCapabilities = false) {
  const timeout = Math.floor(until - performance.now())
  if (timeout <= 0) throw new Error('探测已超时。')
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' }
  if (traceCapabilities) env.GIT_TRACE_PACKET = '1'
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[key]
  const pending = runFile('git', args, { cwd, env, timeout, killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024, windowsHide: true })
  pending.child.stdin.end()
  const { stdout, stderr } = await pending
  if (traceCapabilities) return { refs: stdout.trimEnd(), filter: /ls-remote< .*\bfilter\b/.test(stderr) }
  return stdout.trimEnd()
}

async function gitTreeInfo(dir, until, partial) {
  const git = args => inspectGit(dir, args, until)
  const [tree, defaultBranch, manifest] = await Promise.all([
    git(['ls-tree', '-rz', ...(partial ? ['--name-only'] : ['-l']), 'HEAD']),
    git(['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => null),
    git(['show', 'HEAD:package.json']).then(JSON.parse).catch(() => null),
  ])
  let bytes = 0, fileCount = 0
  const files = new Set()
  for (const entry of tree.split('\0')) {
    if (!entry) continue
    const name = partial ? entry : entry.slice(entry.indexOf('\t') + 1)
    if (!partial) bytes += Number(entry.slice(0, entry.indexOf('\t')).split(/\s+/).at(-1)) || 0
    if (!name.includes('/')) files.add(name)
    fileCount++
  }
  const envFiles = [...files].filter(name => name.startsWith('.env')).sort()
  const sizeTier = fileCount >= 10_000 || bytes >= 500 * 1024 ** 2 ? 'large' : 'small'
  return { defaultBranch, pkgManager: selectManager(files, manifest), envFiles, hasGitmodules: files.has('.gitmodules'),
    bytes: partial ? null : bytes, fileCount, sizeTier, estimated: partial }
}

// Probe remote HEAD first so that an unavailable tree does not discard the
// branch. Blobless clones keep private content and large media out of the scan.
async function remoteSource(remoteUrl, until, tempDir) {
  const info = { kind: 'git', remoteUrl, defaultBranch: null, pkgManager: null, envFiles: [],
    hasGitmodules: null, bytes: null, fileCount: null, sizeTier: 'unknown', estimated: true }
  let scratch
  try {
    const { refs, filter } = await inspectGit(undefined, ['ls-remote', '--symref', '--', remoteUrl, 'HEAD'], until, true)
    info.defaultBranch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs)?.[1] ?? null
    if (!refs) return info
    // Git silently downloads the entire repository when filtering is not
    // supported. Leave details unknown until the real, managed fetch instead.
    if (!filter) return { ...info, warning: '远端不支持只读取目录，首次同步后可查看项目文件。' }
    scratch = await mkdtemp(join(tempDir, 'sj-probe-'))
    await inspectGit(scratch, ['clone', '--bare', '--single-branch', '--depth=1', '--no-tags', '--filter=blob:none',
      '--', remoteUrl, 'source.git'], until)
    return { ...info, ...await gitTreeInfo(join(scratch, 'source.git'), until, true) }
  } catch {
    return { ...info, warning: '未能在限定时间内读完远端项目信息，连接恢复后可重试。' }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 2 })
  }
}

export async function detectProjectSource(inputPathOrUrl, { timeoutMs = 3000, tempDir = tmpdir() } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('探测时间必须是正数。')
  const until = performance.now() + Math.min(2950, timeoutMs)
  const input = String(inputPathOrUrl)
  const fileUrl = /^file:\/\//i.test(input)
  if (!fileUrl && (/^(?:git|https?|ssh|git\+ssh):\/\//i.test(input) ||
      /^(?:[^@/:\s]+@)?[^/:\s]{2,}:[^/].*/.test(input))) return remoteSource(input, until, tempDir)
  const localPath = realpathSync(fileUrl ? fileURLToPath(input) : input)
  if (!statSync(localPath).isDirectory()) throw new TypeError('请选择本地目录或输入 Git 仓库地址。')
  const names = new Set(readdirSync(localPath))
  const bare = names.has('HEAD') && names.has('objects') && names.has('refs')
  const git = args => inspectGit(localPath, args, until)
  const kind = bare || names.has('.git') ? 'git' : 'folder'
  const info = { kind, localPath, remoteUrl: fileUrl ? input : null, defaultBranch: null }
  if (bare) {
    const url = await git(['remote', 'get-url', 'origin']).catch(() => null)
    info.remoteUrl ??= url
    if (!await git(['rev-parse', '--verify', 'HEAD']).catch(() => null)) {
      return { ...info, defaultBranch: await git(['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => null),
        pkgManager: null, envFiles: [], hasGitmodules: false, fileCount: 0, bytes: 0, sizeTier: 'small', estimated: false }
    }
    return { ...info, ...await gitTreeInfo(localPath, until, false) }
  }
  if (kind === 'git') {
    const [url, remoteHead, current] = await Promise.all([
      git(['remote', 'get-url', 'origin']).catch(() => null),
      git(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']).catch(() => null),
      git(['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => null),
    ])
    info.remoteUrl ??= url
    info.defaultBranch = remoteHead?.replace(/^origin\//, '') ?? current
  }
  return { ...info, pkgManager: detectPackageManager(localPath),
    envFiles: [...names].filter(name => name.startsWith('.env') && statSync(join(localPath, name), { throwIfNoEntry: false })?.isFile()).sort(),
    hasGitmodules: names.has('.gitmodules'), ...roughSize(localPath, until) }
}
