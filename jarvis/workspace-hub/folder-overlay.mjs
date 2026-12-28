import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, chmodSync, closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync,
  renameSync, rmdirSync, rmSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isLockReleaseDirectoryName, linkDirectory, normalizeNfcPath, withFileLock } from './platform-ops.mjs'

const COPY = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
const lockName = '.sj-writeback.lock'
const media = /\.(?:mkv|mp4|mov|avi|webm|wav|m4v|flac|psd|tiff?|raw)$/i
const ignored = name => name === '.DS_Store' || name === 'node_modules'
  || name.startsWith('._') || name.startsWith('~$') || name === lockName || name.startsWith(lockName + '.')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })

function segment(value) {
  if (!value || typeof value !== 'string' || /[/\\\0]/.test(value) || value === '.' || value === '..'
    || (process.platform === 'win32' && /:|[. ]$/.test(value))) throw Error(`文件名无效，无法安全操作 ${value}`)
  return value
}

// A path written on one host must still be valid when undo checks its record.
function relativeParts(path) {
  if (typeof path !== 'string' || /^[A-Za-z]:/.test(path)) throw Error('文件名无效，请使用不带盘符的相对路径。')
  return path.split('/').map(segment)
}

// Keep both the NFC key and the source spelling. On ext4 those may name different files.
function child(root, path) {
  const names = relativeParts(path)
  let dir = root
  for (const name of names.slice(0, -1)) {
    dir = join(dir, name)
    const info = stat(dir)
    if (info && !info.isDirectory()) throw Error(`上级目录已改成链接或文件，无法继续写入 ${path}`)
  }
  return join(dir, names.at(-1))
}

function physical(path) {
  path = resolve(path)
  return stat(path) || dirname(path) === path ? realpathSync(path) : join(physical(dirname(path)), basename(path))
}

function disjoint(a, b) {
  for (const [base, other] of [[a, b], [b, a]]) {
    const path = relative(base, other)
    if (!isAbsolute(path) && path.split(sep)[0] !== '..') throw Error('原目录、任务目录和备份目录不能相互包含。')
  }
}

function hashFile(path) {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(128 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (let n; (n = readSync(fd, buf)) > 0;) hash.update(buf.subarray(0, n))
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function describe(path, hash = false) {
  const info = stat(path)
  if (!info) return null
  if (!info.isFile()) return { kind: info.isDirectory() ? 'directory' : 'link-or-special' }
  const data = {
    kind: 'file', size: Number(info.size), mode: Number(info.mode & 0o777n),
    mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs), ino: String(info.ino),
  }
  if (hash) {
    data.sha256 = hashFile(path)
    const after = stat(path)
    if (info.ino !== after?.ino || info.ctimeNs !== after?.ctimeNs) throw Error(`读取时文件有改动，请重试。我保留了原文件 ${path}`)
  }
  return data
}

function matches(base, current) {
  if (!base || !current) return base === current
  return base.kind === 'file' && current.kind === 'file'
    && base.size === current.size && base.mode === current.mode
    // A copy can retain mtime and size. Compare inode and change time only
    // for sparse baselines. Restored backups are compared by content.
    && (base.sha256 ? base.sha256 === current.sha256 :
      base.mtimeNs === current.mtimeNs && base.ctimeNs === current.ctimeNs && base.ino === current.ino)
}

function scan(root, { overlay = false, hash = false } = {}) {
  if (!stat(root)?.isDirectory()) throw Error(`找不到文件夹 ${root}`)
  const entries = new Map()
  const skipped = []
  function visit(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const { name } = entry
      if (ignored(name) || (entry.isDirectory() && isLockReleaseDirectoryName(name))) continue
      const raw = prefix + name
      relativeParts(raw)
      const relPath = normalizeNfcPath(raw)
      const path = join(dir, name)
      const item = describe(path, hash)
      if (!item) throw Error(`清点时文件已移走，请重试 ${relPath}`)
      if (item.kind === 'directory') {
        visit(path, raw + '/')
      } else if (item.kind !== 'file') {
        if (overlay) throw Error(`改动目录中有链接或特殊文件，无法安全写回 ${relPath}`)
        skipped.push(relPath)
      } else {
        if (entries.has(relPath)) throw Error(`有多个文件使用相同的名称，请先改名 ${relPath}`)
        entries.set(relPath, { relPath, ...(raw !== relPath && { raw }), ...item })
      }
    }
  }
  visit(root, '')
  return { entries, skipped }
}

function copy(source, destination) {
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination, COPY)
}

// An interrupted copy must never look like a finished overlay to the diff:
// missing files in a full snapshot are intentional deletions.
function populate(destination, fill) {
  mkdirSync(dirname(destination), { recursive: true })
  const temp = mkdtempSync(destination + '-')
  try {
    fill(temp)
    renameSync(temp, destination)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function save(path, value) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function verify(manifest) {
  if (manifest.mode === 'readonly-link') throw Error('这个目录仅供查看。请将新文件放在任务输出目录。')
  if (!['small-snapshot', 'sparse-overlay'].includes(manifest.mode)
      || manifest.manifestDigest !== sha256(JSON.stringify(manifest.entries))) throw Error('基准清单不完整，已停止操作。')
}

// A missing file in a full working copy means deletion. A different or
// accidentally recreated directory must never be interpreted as "delete all".
// Store this outside the editable copy, separately for each prepared revision.
function bindSnapshotCopy(manifest, overlayDir, create = false) {
  if (manifest.mode !== 'small-snapshot') return
  const info = stat(overlayDir)
  if (!info?.isDirectory()) throw Error('找不到已准备好的改动目录。')
  const path = realpathSync(overlayDir)
  const record = {
    path, dev: String(info.dev), ino: String(info.ino), birthtimeNs: String(info.birthtimeNs),
    manifestDigest: manifest.manifestDigest, originalDir: manifest.originalDir,
  }
  const bindings = join(dirname(manifest.snapshotDir), 'bindings')
  const file = join(bindings, sha256(path) + '.json')
  if (create) {
    mkdirSync(bindings, { recursive: true })
    save(file, record)
  } else if (!stat(file)?.isFile() || readFileSync(file, 'utf8') !== JSON.stringify(record)) {
    throw Error('改动目录与基准快照不匹配，已停止操作并保留原文件。')
  }
}

/**
 * A readonly-link is an input for readers only. Symlinks and junctions do not
 * enforce permissions. Never chmod the user's source or use it as an overlay.
 * For a small folder r0 is separate from the full editable copy, so missing
 * files in the latter mean deletion. A sparse overlay requires tombstones.
 */
export async function prepareFolderOverlay({
  originalDir, taskDir, alias = 'main', revName = 'r1', mode = 'auto', readOnly = false, privateAsset = false,
}) {
  originalDir = realpathSync(originalDir)
  if (!stat(originalDir).isDirectory()) throw Error('请选择文件夹。')
  taskDir = physical(taskDir)
  disjoint(originalDir, taskDir)
  segment(alias)
  segment(revName)
  if (!['auto', 'readonly-link', 'small-snapshot', 'sparse-overlay'].includes(mode)) throw Error('无法识别文件夹的使用方式。')
  if (mode === 'auto') {
    try { accessSync(originalDir, constants.W_OK) } catch { readOnly = true }
  }
  if (readOnly || privateAsset || mode === 'readonly-link') {
    const linkPath = child(taskDir, `sources/${alias}`)
    const overlayDir = child(taskDir, `outputs/${revName}/${alias}`)
    mkdirSync(dirname(linkPath), { recursive: true })
    mkdirSync(overlayDir, { recursive: true })
    try { await linkDirectory(originalDir, linkPath) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (realpathSync(linkPath) !== originalDir) throw Error('这个名字已被其他文件夹使用。')
    const baseManifest = { mode: 'readonly-link', originalDir }
    return { mode: baseManifest.mode, linkPath, baseManifest, overlayDir, tombstones: [] }
  }

  // Published revisions also use taskDir/snapshots/rN. Keep folder aliases
  // (which can themselves be named r1) in their own namespace.
  const root = child(taskDir, `snapshots/folders/${alias}`)
  const manifestPath = join(root, 'r0.json')
  const overlayDir = child(taskDir, `overlay/${alias}/${revName}`)
  return withFileLock(root + '.prepare.lock', () => {
    let baseManifest
    if (stat(manifestPath)) {
      if (!stat(root)?.isDirectory()) throw Error('基准目录已变成链接，请检查后再操作。')
      baseManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      verify(baseManifest)
      if (originalDir !== baseManifest.originalDir || (mode !== 'auto' && mode !== baseManifest.mode)) {
        throw Error('当前任务已为这个名字保存了另一份基准，请换一个名字。')
      }
    } else {
      const { entries: map, skipped } = scan(originalDir)
      const entries = [...map.values()].sort((a, b) => a.relPath < b.relPath ? -1 : 1)
      const size = entries.reduce((sum, entry) => sum + entry.size, 0)
      const largeMedia = entries.some(e => e.size > 20 * 1024 ** 2 && media.test(e.relPath))
      if (mode === 'auto') mode = size < 500_000_000 && entries.length < 10_000 && !largeMedia ? 'small-snapshot' : 'sparse-overlay'
      const snapshotDir = mode === 'small-snapshot' ? join(root, 'r0') : null
      populate(root, temp => {
        if (snapshotDir) {
          mkdirSync(join(temp, 'r0'))
          for (const item of entries) {
            const src = child(originalDir, item.raw ?? item.relPath)
            const dst = child(join(temp, 'r0'), item.relPath)
            copy(src, dst)
            item.sha256 = hashFile(dst)
            if (!matches(item, describe(src, true))) throw Error(`保存基准时文件有改动，请重试 ${item.relPath}`)
          }
        }
        const manifestDigest = sha256(JSON.stringify(entries))
        baseManifest = { mode, originalDir, snapshotDir, manifestDigest, entries, skipped }
        save(join(temp, 'r0.json'), baseManifest)
      })
    }
    const { snapshotDir, manifestDigest } = baseManifest
    if (!snapshotDir) baseManifest.manifestPath = manifestPath
    const creating = !stat(overlayDir)
    if (creating) {
      populate(overlayDir, temp => {
        if (snapshotDir) {
          for (const item of baseManifest.entries) {
            const dst = child(temp, item.relPath)
            copy(child(snapshotDir, item.relPath), dst)
            if (!matches(item, describe(dst, true))) throw Error(`基准文件已变化，请检查 ${item.relPath}`)
          }
        }
      })
    }
    if (!stat(overlayDir)?.isDirectory()) throw Error('改动目录已变成链接，请检查后再操作。')
    bindSnapshotCopy(baseManifest, overlayDir, creating)
    return { mode: baseManifest.mode, manifestPath, baseManifest, overlayDir, snapshotDir, manifestDigest, tombstones: [] }
  })
}

// r0 and its digest are pinned by existing published versions. Store a digest
// per touched file alongside r0, so concurrent revisions do not rewrite the
// shared manifest or lose each other's entries. Never trust a changed original
// as the baseline just because it is the first time we see it.
function sparseBaseline(manifest, overlayDir) {
  const aliasDir = dirname(resolve(overlayDir))
  const manifestPath = manifest.manifestPath ??
    join(dirname(dirname(aliasDir)), 'snapshots', 'folders', basename(aliasDir), 'r0.json')
  const root = dirname(manifestPath)
  if (!stat(root)?.isDirectory() || !stat(manifestPath)?.isFile()) throw Error('找不到原始文件清单，请先检查任务目录。')
  disjoint(manifest.originalDir, physical(root))
  disjoint(physical(overlayDir), physical(root))
  const saved = JSON.parse(readFileSync(manifestPath, 'utf8'))
  verify(saved)
  if (saved.manifestDigest !== manifest.manifestDigest || saved.originalDir !== manifest.originalDir ||
      saved.mode !== 'sparse-overlay') throw Error('原始文件清单与当前目录不匹配，已停止操作。')
  const hashes = 'hashes-' + manifest.manifestDigest
  return entry => {
    if (!entry || entry.sha256) return entry
    const path = entry.relPath
    const record = child(root, `${hashes}/${sha256(path)}.json`)
    const file = stat(record)
    if (file) {
      if (!file.isFile()) throw Error(`原文件的校验记录异常，已保留原文件 ${path}`)
      const stored = JSON.parse(readFileSync(record, 'utf8'))
      if (stored.path !== path || !/^[a-f0-9]{64}$/.test(stored.sha256) ||
          stored.check !== sha256(JSON.stringify([manifest.manifestDigest, path, stored.sha256]))) {
        throw Error(`原文件的校验记录不完整，已保留原文件 ${path}`)
      }
      return { ...entry, sha256: stored.sha256 }
    }
    const source = child(manifest.originalDir, entry.raw ?? path)
    if (!matches(entry, describe(source))) return entry
    const before = describe(source, true)
    if (!matches(entry, before)) throw Error(`检查时文件有改动，请重试 ${path}`)
    mkdirSync(join(root, hashes), { recursive: true })
    const check = sha256(JSON.stringify([manifest.manifestDigest, path, before.sha256]))
    save(record, { path, sha256: before.sha256, check })
    return { ...entry, sha256: before.sha256 }
  }
}

function changes(manifest, overlayDir, tombstones) {
  verify(manifest)
  bindSnapshotCopy(manifest, overlayDir)
  disjoint(manifest.originalDir, physical(overlayDir))
  const { entries: files } = scan(overlayDir, { overlay: true, hash: true })
  const base = new Map(manifest.entries.map(item => [item.relPath, item]))
  const baseline = manifest.mode === 'sparse-overlay' ? sparseBaseline(manifest, overlayDir) : entry => entry
  const removed = new Set(tombstones.map(name => normalizeNfcPath(relativeParts(name).join('/'))))
  const changes = []
  for (const [path, file] of files) {
    if (removed.has(path)) continue
    const before = baseline(base.get(path))
    if (before?.sha256 && matches(before, file)) continue
    const source = child(overlayDir, file.raw ?? path)
    changes.push({ path, type: before ? 'modified' : 'added', before, file, source })
  }
  for (const [path, before] of base) {
    if (removed.has(path) || (manifest.snapshotDir && !files.has(path))) {
      changes.push({ path, type: 'deleted', before: baseline(before) })
    }
  }
  return changes
}

// Publishing needs only the paths. Avoid starting Git once per changed file.
export function changedFolderFiles(baseManifest, overlayDir, tombstones = []) {
  return changes(baseManifest, overlayDir, tombstones).map(change => change.path).sort()
}

// Let Git handle line endings, multiple hunks and missing final newlines.
// Keep only the hunks and replace Git's machine-specific absolute labels.
function unified(path, before, after) {
  const result = spawnSync('git', [
    'diff', '--no-index', '--no-ext-diff', '--no-color', '--no-textconv', '--', before ?? '/dev/null', after ?? '/dev/null',
  ], { encoding: 'utf8', maxBuffer: 1024 ** 3, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } })
  if (result.error) throw result.error
  if (result.status === 0) return ''
  if (result.status !== 1) throw Error(result.stderr)
  const hunk = result.stdout.indexOf('\n@@ ')
  if (hunk < 0 && /\nBinary files /.test(result.stdout)) return null
  const format = name => /[\r\n\t"]/.test(name) ? JSON.stringify(name) : name
  const oldLabel = before ? format('a/' + path) : '/dev/null'
  const newLabel = after ? format('b/' + path) : '/dev/null'
  const meta = result.stdout.split('\n', 5).filter(line => /^(index |new |deleted |old )/.test(line))
  const header = [`diff --git ${format('a/' + path)} ${format('b/' + path)}`, ...meta].join('\n')
  if (hunk < 0) return header + '\n'
  return `${header}\n--- ${oldLabel}\n+++ ${newLabel}${result.stdout.slice(hunk)}`
}

export function diffFolderRevision(baseManifest, overlayDir, tombstones = []) {
  const result = { added: [], modified: [], deleted: [], textDiffs: [], binary: [], unavailable: [] }
  for (const { path, before, source, type } of changes(baseManifest, overlayDir, tombstones)) {
    let oldPath
    if (before) {
      oldPath = baseManifest.snapshotDir
        ? child(baseManifest.snapshotDir, path)
        : child(baseManifest.originalDir, before.raw ?? path)
      if (!matches(before, describe(oldPath, !!before.sha256))) {
        // Sparse baselines never retain old bytes. Never substitute newer user edits for r0.
        result.unavailable.push(path)
        result[type].push(path)
        continue
      }
    }
    const diff = unified(path, oldPath, source)
    if (diff === '' && type === 'modified') continue
    result[type].push(path)
    if (diff === null) result.binary.push(path)
    else result.textDiffs.push({ path, diff })
  }
  return { ...result, unifiedDiff: result.textDiffs.map(({ diff }) => diff).join('') }
}

async function originalLock(root, fn) {
  let entered = false
  try {
    if (!stat(root)?.isDirectory() || realpathSync(root) !== root) throw Error('原目录已移走，请检查后再操作。')
    const lock = join(root, lockName), existing = stat(lock)
    if (existing && !existing.isDirectory()) throw Error(`请先移开同名文件 ${lockName}`)
    return await withFileLock(lock, () => {
      entered = true
      return fn()
    }, { directoryOnly: true })
  } catch (error) {
    // A lock release failure may follow real writes. Only acquisition failures
    // prove the callback never touched a file.
    if (!entered) Object.assign(error, { preWrite: true, recoveryRequired: false })
    throw error
  }
}

function conflictName(root, path, revName, reserved) {
  const ext = extname(path)
  const stem = path.slice(0, path.length - ext.length)
  for (let i = 1;; i++) {
    const next = `${stem}.sj-${revName}${i === 1 ? '' : '-' + i}${ext}`
    if (!reserved.has(next) && !stat(child(root, next))) {
      reserved.add(next)
      return next
    }
  }
}

// Copy to the same filesystem before replacement. For an addition use
// link/exclusive copy, never rename over a file created after our last check.
function install(source, target, before, after, restoreTimes = false) {
  const temp = join(dirname(target), '.sj-' + randomUUID())
  try {
    if (source) {
      copyFileSync(source, temp, COPY)
      chmodSync(temp, after.mode)
      if (restoreTimes) {
        const seconds = Number(after.mtimeNs) / 1e9
        utimesSync(temp, seconds, seconds)
      }
      if (!matches(after, describe(temp, true))) throw Error(`文件内容已经变化，请重新检查 ${source}`)
    }
    if (!matches(before, describe(target, true))) throw Error(`写入前文件又有改动，已停止操作 ${target}`)
    if (!source) unlinkSync(target)
    else if (before) renameSync(temp, target)
    else {
      try {
        linkSync(temp, target)
      } catch (error) {
        if (!['ENOSYS', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
        copyFileSync(temp, target, COPY)
      }
    }
  } finally {
    rmSync(temp, { force: true })
  }
}

function planWriteback(originalDir, baseManifest, overlayDir, tombstones, revName) {
  const plans = []
  const conflicts = []
  const pending = changes(baseManifest, overlayDir, tombstones)
  const reserved = new Set(pending.map(({ path }) => path))
  for (const { path, type, before, file, source } of pending) {
    const raw = before?.raw ?? path
    const target = child(originalDir, raw)
    // If undo replaced the inode, compare the content with the saved digest.
    // An original that changed before the first digest remains a conflict.
    let current = describe(target, !!before?.sha256)
    if (matches(before ?? null, current)) {
      if (current && !current.sha256) {
        current = describe(target, true)
        if (!matches(before, current)) throw Error(`检查时文件有改动，请重试 ${path}`)
      }
      if (file && matches(file, current)) continue
      plans.push({ action: type, path, raw, before: current, after: file ?? null, source })
    } else if (!file && !current) {
      plans.push({ action: 'skipped', path, reason: '原文件已删除。' })
    } else {
      const savedAs = file ? conflictName(originalDir, path, revName, reserved) : null
      const reason = file ? '原文件有改动，已将新版本另存。' : '原文件有改动，已保留。'
      conflicts.push({ path, savedAs, reason })
      if (savedAs) plans.push({ action: 'conflict-copy', path, raw: savedAs, savedAs, before: null, after: file, source })
      else plans.push({ action: 'skipped', path, reason })
    }
  }
  return { plans, conflicts }
}

function reserveBackup(dir, revName) {
  mkdirSync(dir, { recursive: true })
  if (readdirSync(dir).length) return mkdtempSync(join(dir, revName + '-'))
  try {
    mkdirSync(join(dir, 'originals'))
    return dir
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return mkdtempSync(join(dir, revName + '-'))
  }
}

// Recheck all targets and every backup before doing anything. If someone
// edited even a conflict copy after writeback, do not partially undo the rest.
function undo(receipt, markWrite = () => {}) {
  const { originalDir, backupDir, operations, createdDirs } = receipt
  const restored = []
  const conflicts = []
  const pending = []
  for (const path of createdDirs) relativeParts(path)
  for (const op of operations.toReversed()) {
    if (op.action === 'skipped') continue
    const target = child(originalDir, op.raw)
    const current = describe(target, true)
    if (matches(op.before, current)) continue
    const backup = op.backupPath ? child(backupDir, op.backupPath) : null
    if (!matches(op.after, current) || !stat(dirname(target))?.isDirectory()) {
      conflicts.push({ path: op.raw, reason: '写回后文件又有改动，已保留。' })
    } else if (op.before && (!backup || !matches(op.before, describe(backup, true)))) {
      conflicts.push({ path: op.raw, reason: '备份已丢失或内容有改动，无法恢复。' })
    } else {
      pending.push({ op, target, backup })
    }
  }
  if (conflicts.length) return { ok: false, preWrite: true, recoveryRequired: false, restored, conflicts }
  for (const { op, target, backup } of pending) {
    markWrite()
    install(backup, target, op.after, op.before, true)
    restored.push(op.raw)
  }
  for (const path of createdDirs.toReversed()) {
    const dir = child(originalDir, path)
    markWrite()
    try { rmdirSync(dir) } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
    }
  }
  return { ok: true, restored, conflicts }
}

/** Only this explicit call changes original files. Inspection and preparation never call it. */
export async function writebackThreeWay({
  originalDir, baseManifest, overlayDir, tombstones = [], backupDir, revName = 'r1',
}) {
  segment(revName)
  verify(baseManifest)
  originalDir = realpathSync(originalDir)
  backupDir = physical(backupDir)
  if (originalDir !== baseManifest.originalDir) throw Error('原目录与基准清单不一致。')
  disjoint(originalDir, backupDir)
  disjoint(physical(overlayDir), backupDir)
  return originalLock(originalDir, () => {
    const { plans, conflicts } = planWriteback(originalDir, baseManifest, overlayDir, tombstones, revName)
    const operations = []
    const directories = new Set()
    backupDir = reserveBackup(backupDir, revName)
    for (const { source, ...op } of plans) {
      operations.push(op)
      if (op.action === 'skipped') continue
      if (op.before) {
        op.backupPath = (op.action === 'deleted' ? 'trash/' : 'originals/') + op.path
        const dest = child(backupDir, op.backupPath)
        copy(child(originalDir, op.raw), dest)
        if (!matches(op.before, describe(dest, true))) throw Error(`备份未通过检查，未改动原文件 ${op.path}`)
      }
      let parent = ''
      for (const name of relativeParts(op.raw).slice(0, -1)) {
        parent = parent ? parent + '/' + name : name
        if (!stat(child(originalDir, parent))) directories.add(parent)
      }
    }
    const receipt = { originalDir, backupDir, revName, operations, conflicts, createdDirs: [...directories] }
    // A saved plan alone does not prove all files were installed. Replace
    // it atomically only after the last write, retaining the same undo data.
    const receiptPath = join(backupDir, 'receipt.json')
    save(receiptPath, { ...receipt, phase: 'writing' })
    const attempted = []
    const made = []
    try {
      for (const path of directories) {
        mkdirSync(child(originalDir, path))
        made.push(path)
      }
      for (const op of plans) {
        if (op.action === 'skipped') continue
        install(op.source, child(originalDir, op.raw), op.before, op.after)
        attempted.push(op)
      }
      const completed = { ...receipt, phase: 'completed' }
      save(receiptPath, completed)
      return completed
    } catch (error) {
      error.writebackReceipt = receipt
      try { error.undo = undo({ ...receipt, operations: attempted, createdDirs: made }) }
      catch (undoError) { error.undoError = undoError }
      throw error
    }
  })
}

// An invalid marker leaves the outcome of a prior undo unknown. A caller
// must not report success or assume it is safe to repeat the writes.
export function verifyUndoneMarker(donePath, writebackReceipt) {
  const info = stat(donePath)
  if (!info) return null
  const invalid = Object.assign(Error('撤销完成记录已损坏，请核对原目录和备份。'), { recoveryRequired: true })
  if (!info.isFile()) throw invalid
  let parsed
  try {
    if (realpathSync(donePath) !== donePath) throw invalid
    const fd = openSync(donePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const same = entry => entry?.dev === info.dev && entry.ino === info.ino && entry.ctimeNs === info.ctimeNs
      if (!same(fstatSync(fd, { bigint: true }))) throw invalid
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)))
      if (!same(stat(donePath))) throw invalid
    } finally { closeSync(fd) }
  } catch (error) {
    if (error !== invalid) invalid.cause = error
    throw invalid
  }
  if (!parsed || typeof parsed !== 'object' || parsed.ok !== true || parsed.interrupted || parsed.recoveryRequired
    || !Array.isArray(parsed.restored) || !Array.isArray(parsed.conflicts) || parsed.conflicts.length !== 0
    || !['backupDir', 'originalDir', 'revName'].every(key =>
      typeof parsed[key] === 'string' && parsed[key] === writebackReceipt[key])) throw invalid
  const operations = writebackReceipt.operations ?? []
  if (!Array.isArray(operations)) throw invalid
  const allowed = new Set(operations.filter(op => op && op.action !== 'skipped' && typeof op.raw === 'string')
    .map(op => op.raw))
  // Each actual writeback path may appear at most once, including conflict copies.
  for (const path of parsed.restored) {
    // The receipt can contain the same invalid path.
    try { relativeParts(path) } catch { throw invalid }
    if (!allowed.delete(path)) throw invalid
  }
  return parsed
}

export async function undoWriteback(writebackReceipt) {
  let writeStarted = false
  const markWrite = () => { writeStarted = true }
  try {
    return await originalLock(writebackReceipt.originalDir, () => {
      const { backupDir, originalDir, revName } = writebackReceipt
      const done = join(backupDir, 'undone.json')
      if (verifyUndoneMarker(done, writebackReceipt)) return { ok: true, restored: [], conflicts: [] }
      const result = undo(writebackReceipt, markWrite)
      if (result.ok) {
        markWrite()
        save(done, { ...result, backupDir, originalDir, revName })
      }
      return result
    })
  } catch (error) {
    if (writeStarted || error.recoveryRequired) {
      delete error.preWrite
      error.recoveryRequired = true
    } else Object.assign(error, { preWrite: true, recoveryRequired: false })
    throw error
  }
}
