import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readlinkSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { lockSync } from 'proper-lockfile';
import { pruneDependencyStore, verifyDependencyLease } from './dependency-store.mjs';
import {
  acquireLock, defaultIsPidAlive, inspectState, psField, readLaunchConfig, redactTokens, resolveNode24Executable,
  startSecond, startService, stopService, verifyNode24Executable,
} from './macos-control.mjs';

export { resolveNode24Executable, verifyNode24Executable };

export const SELF_UPDATE_DIR_NAME = 'self-update';
export const UPDATER_PROTECTED_FILES = Object.freeze([
  'jarvis/dsh/dependency-store.mjs', 'jarvis/dsh/server-log-filter.mjs',
  'jarvis/dsh/model-discovery.mjs', 'jarvis/operation-logs/redact.mjs', 'jarvis/vault.mjs',
  'jarvis/process-runtime/delegation-activity.mjs', 'jarvis/process-runtime/release-sync.mjs',
  'jarvis/dsh/self-update.mjs', 'jarvis/dsh/self-update-stage.mjs', 'jarvis/dsh/self-update-worker.mjs',
  'jarvis/dsh/self-update-service.mjs', 'jarvis/dsh/macos-control.mjs', 'jarvis/dsh/launch-local.mjs',
  'jarvis/dsh/setup-local.mjs', 'jarvis/dsh/local-shutdown.mjs', 'scripts/self-update-stage.mjs', 'scripts/self-update-control.mjs',
]);

const idPattern = /^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,80}$/;
const terminal = new Set(['completed', 'cancelled', 'failed', 'rolled_back']);
const now = () => new Date().toISOString();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const problem = (status, message) => Object.assign(new Error(message), { status });
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const active = tx => tx && !terminal.has(tx.phase);

export function resolveSelfUpdatePaths(homePath) {
  const rootDir = resolve(homePath, SELF_UPDATE_DIR_NAME);
  return {
    rootDir, releasesDir: join(rootDir, 'releases'), backupsDir: join(rootDir, 'backups'),
    restoreJournalFile: join(rootDir, 'restore-journal.json'),
    stateFile: join(rootDir, 'state.json'), transactionFile: join(rootDir, 'transaction.json'),
    lockFile: join(rootDir, 'update.lock'), drainProbeFile: join(rootDir, 'live-drain-probe.json'),
    workerLogFile: join(rootDir, 'worker.log'), currentLink: resolve(homePath, 'current-release'),
  };
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

function requireId(id) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw problem(400, '版本或备份编号无效。');
  return id;
}

function inside(root, file) {
  const rel = relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

// Check every existing component, including parents of files we are about to create.
function localPath(root, path) {
  const file = resolve(root, path);
  if (!inside(root, file)) throw problem(400, '文件路径超出了允许的目录。');
  for (let part = file; part !== resolve(root); part = dirname(part)) {
    if (stat(part)?.isSymbolicLink()) throw problem(400, '文件路径包含未经确认的链接。');
  }
  return file;
}

function validateProfile(name) {
  if (typeof name !== 'string' || !name || /[/\\\0]/.test(name) || name === '.' || name === '..') {
    throw problem(400, '启动配置里的工作区名称无效。');
  }
  return name;
}

function profileName(homePath) {
  return validateProfile(readJson(join(homePath, 'launch.json'))?.profile ?? 'jarvis');
}

function packageLink(homePath, profile = profileName(homePath)) {
  return resolve(homePath, 'profiles', validateProfile(profile), 'node_modules/dsh-superagent');
}

function fileHash(file) {
  const fd = openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let size;
    while ((size = readSync(fd, buffer)) !== 0) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export function computeSnapshotIntegrity(snapshotDir) {
  const root = realpathSync(snapshotDir);
  const entries = [];
  function visit(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && ['node_modules', '.git'].includes(item.name)) continue;
      const file = join(dir, item.name);
      const path = relative(root, file).split(sep).join('/');
      if (item.isDirectory()) visit(file);
      else if (item.isFile()) entries.push([path, fileHash(file)]);
      else if (item.isSymbolicLink()) {
        const target = realpathSync(file);
        if (!inside(root, target)) throw new Error('版本文件的链接指向了快照目录之外：' + path);
        // Include the link itself without following directory cycles or hashing a file twice.
        entries.push([path, 'link', readlinkSync(file)]);
      } else throw new Error('快照里有无法校验的文件：' + path);
    }
  }
  visit(root);
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256(JSON.stringify(entries));
}

export function verifySnapshotIntegrity(snapshotDir, expectedSha256) {
  if (computeSnapshotIntegrity(snapshotDir) !== expectedSha256) {
    throw new Error('版本快照的完整性校验失败，文件已更改。请重新准备这个版本。');
  }
  return true;
}

export function computeDependencyHash(sourceDir) {
  const { dependencies = {} } = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8'));
  const lock = join(sourceDir, 'pnpm-lock.yaml');
  return sha256(JSON.stringify([Object.keys(dependencies).sort().map(key => [key, dependencies[key]]),
    existsSync(lock) ? fileHash(lock) : null]));
}

export function detectRunningRelease(homePath, packageRoot) {
  const paths = resolveSelfUpdatePaths(homePath);
  let installed = packageRoot;
  if (!installed) {
    const plugin = packageLink(homePath);
    installed = existsSync(plugin) ? plugin : paths.currentLink;
  }
  if (!existsSync(installed)) return null;
  const snapshotPath = realpathSync(installed);
  const manifest = readJson(join(dirname(snapshotPath), 'release-manifest.json'));
  if (manifest) {
    requireId(manifest.releaseId);
    return { ...manifest, snapshotPath, isLegacyBaseline: false, appliedAt: manifest.appliedAt ?? null };
  }
  if (inside(paths.releasesDir, snapshotPath)) throw new Error('找不到当前版本的清单，请先检查版本文件。');
  return {
    releaseId: 'baseline-' + sha256(snapshotPath).slice(0, 12),
    commit: null, branch: null, title: '更新前的版本', summary: '', appliedAt: null,
    snapshotPath, isLegacyBaseline: true,
  };
}

export function readScreenshotAsset(homePath, releaseId, filename) {
  requireId(releaseId);
  if (releaseId.length < 3) throw problem(400, '版本编号无效。');
  if (typeof filename !== 'string' || !/^[a-zA-Z0-9._-]{1,80}\.png$/.test(filename)) throw problem(400, '截图文件名无效。');
  try {
    const dir = localPath(homePath, join(SELF_UPDATE_DIR_NAME, 'releases', releaseId + '-meta/screenshots'));
    const file = realpathSync(join(dir, filename));
    if (!inside(realpathSync(dir), file)) throw problem(400, '截图路径无效。');
    if (!stat(file)?.isFile()) throw problem(404, '找不到这张截图。');
    return { bytes: readFileSync(file), contentType: 'image/png' };
  } catch (error) {
    if (error.status) throw error;
    throw problem(404, '找不到这张截图。');
  }
}

// The short SQLite writer lock serializes JSON read/modify/rename across processes,
// including cancellation while the worker owns update.lock. A crash releases it.
// Never hold this lock across a service call, a drain wait or an asynchronous yield.
function withMetadata(homePath, fn) {
  const paths = resolveSelfUpdatePaths(homePath);
  mkdirSync(localPath(homePath, SELF_UPDATE_DIR_NAME), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(paths.rootDir, 'coordination.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    return fn(paths);
  } catch (error) {
    if (error.errcode === 5) throw problem(409, '另一项更新正在写入进度，请稍后再试。');
    throw error;
  } finally { db.close(); }
}

function lockHeld(file) {
  const info = stat(file);
  if (!info) return false;
  try {
    const owner = readJson(file);
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) return defaultIsPidAlive(owner.pid);
  } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  return Date.now() - info.mtimeMs < 5000;
}

function takeLock({ lockFile }) {
  if (lockHeld(lockFile)) throw problem(409, '已有更新正在进行，请等待完成。');
  rmSync(lockFile, { force: true });
  const owner = { pid: process.pid, lockId: randomUUID(), startedAt: now() };
  try {
    writeFileSync(lockFile, JSON.stringify(owner), { flag: 'wx', mode: 0o600, flush: true });
  } catch (error) {
    if (error.code === 'EEXIST') throw problem(409, '已有更新正在进行，请等待完成。');
    throw error;
  }
  return () => {
    if (readJson(lockFile)?.lockId === owner.lockId) unlinkSync(lockFile);
  };
}

export function acquireUpdateLock(homePath) {
  const release = withMetadata(homePath, takeLock);
  return () => withMetadata(homePath, release);
}

function loadState(paths) {
  const state = readJson(paths.stateFile, {});
  return { history: [], lastResult: null, ...state, staged: Array.isArray(state.staged) ? state.staged : [] };
}

function applyTarget(tx) {
  return active(tx) && tx.action === 'apply' ? tx.targetReleaseId : undefined;
}

function inspectReleaseLinks(homePath, paths, state) {
  // Recovery probes the service before publishing its recovery record. Check
  // both names before trusting a temporary (possibly incomplete) manifest.
  const targets = new Set();
  let split = false;
  for (const link of [paths.currentLink, packageLink(homePath)]) {
    const info = stat(link);
    if (!info) continue; // Older installations may have just one link.
    if (info.isSymbolicLink() && !existsSync(link)) {
      split = true;
      targets.add(resolve(dirname(link), readlinkSync(link)));
    } else targets.add(realpathSync(link));
  }
  if (split || targets.size > 1) return { targets, split: true, detected: null };
  const detected = detectRunningRelease(homePath);
  split = Boolean(state.currentReleaseId && detected?.releaseId && state.currentReleaseId !== detected.releaseId);
  return { targets, split, detected };
}

function hasStagedBaseline(entry) {
  return typeof entry.stagedFromReleaseId === 'string' && entry.stagedFromReleaseId.trim() !== '';
}

function parseTime(value) {
  if (typeof value === 'string' ? !value.trim() : !Number.isFinite(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function parseReleaseTime(entry) {
  return parseTime(entry.createdAt) ?? parseTime(entry.stagedAt);
}

function expiredRelease() {
  return problem(409, '这个待更新版本已过期，不再适用于当前运行版本。请重新准备新版本。');
}

function isStagedReleaseActive(entry, current, { activeTx } = {}) {
  if (!entry?.releaseId) return false;
  // The links may already point at the candidate while the worker is verifying it.
  if (entry.releaseId === applyTarget(activeTx)) return true;
  if (current?.releaseId) {
    if (entry.releaseId === current.releaseId) return false;
    if (hasStagedBaseline(entry)) return entry.stagedFromReleaseId === current.releaseId;
  }
  // Older manifests have no baseline. Only retire them on positive evidence.
  const appliedTime = parseTime(current?.appliedAt);
  const stagedTime = parseReleaseTime(entry);
  return appliedTime === null || stagedTime === null || stagedTime > appliedTime;
}

function activeStagedReleases(staged, current, { activeTx } = {}) {
  return (Array.isArray(staged) ? staged : []).filter(entry => isStagedReleaseActive(entry, current, { activeTx }));
}

function saveTx(paths, tx) {
  const next = { ...tx, updatedAt: now() };
  writeJsonAtomic(paths.transactionFile, next);
  return next;
}

function complete(paths, tx, result) {
  const state = loadState(paths);
  const finishedAt = now();
  const lastResult = {
    id: tx.id, resultId: tx.id, txId: tx.id, action: tx.action, targetReleaseId: tx.targetReleaseId,
    fromReleaseId: tx.fromReleaseId, activeReleaseId: tx.fromReleaseId, ...result, finishedAt, dismissed: false,
  };
  if (result.status === 'failed' || result.status === 'rolled_back') {
    lastResult.failedPhase ??= tx.failedPhase ?? tx.interruptedPhase ?? tx.phase;
  }
  if (result.status === 'completed') {
    const previous = { ...tx.fromRelease, backupId: tx.backupId };
    const current = { ...tx.targetRelease, appliedAt: finishedAt };
    lastResult.activeReleaseId = current.releaseId;
    Object.assign(state, { previousReleaseId: previous.releaseId, previous, currentReleaseId: current.releaseId, current });
    state.staged = [];
    state.history.push({ ...current, ...lastResult, backupId: tx.backupId });
  } else {
    state.staged = activeStagedReleases(state.staged, tx.fromRelease ?? state.current);
  }
  if (result.needsRecovery) state.needsRecovery = true;
  // state.json is the commit point. If the worker dies between renames the next
  // reader reconstructs the terminal transaction from the matching result.
  writeJsonAtomic(paths.stateFile, { ...state, lastResult });
  return saveTx(paths, { ...tx, ...(result.needsRecovery && { interruptedPhase: tx.interruptedPhase ?? tx.phase }),
    phase: result.status, finishedAt, result: lastResult, error: result.error });
}

function abandoned(tx) {
  if (tx.workerPid != null) return !defaultIsPidAlive(tx.workerPid);
  if (tx.phase !== 'queued') return true;
  if (tx.creatorPid && !defaultIsPidAlive(tx.creatorPid)) return true;
  return !(Date.now() - Date.parse(tx.createdAt) < 60_000);
}

// A managed restart needs the same release acknowledgement as an update.
// Keep the interrupted transaction intact, including its original backup ID.
function endRecoveryCheck(paths, check) {
  const state = loadState(paths);
  if (state.recovery && !state.needsRecovery) writeJsonAtomic(paths.stateFile, { ...state, needsRecovery: true });
  if (check.previousTransaction) writeJsonAtomic(paths.transactionFile, check.previousTransaction);
  else rmSync(paths.transactionFile, { force: true });
  return check.previousTransaction;
}

function reconcile(paths) {
  const tx = readJson(paths.transactionFile);
  if (!active(tx)) return tx;
  if (tx.action === 'recover' && tx.phase === 'releasing') {
    return abandoned(tx) && !lockHeld(paths.lockFile) ? endRecoveryCheck(paths, tx) : tx;
  }
  tx.id ??= tx.txId ?? randomUUID();
  const result = loadState(paths).lastResult;
  if (result && result.txId === tx.id && terminal.has(result.status)) {
    return saveTx(paths, { ...tx, ...(result.needsRecovery && { interruptedPhase: tx.interruptedPhase ?? tx.phase }),
      phase: result.status, finishedAt: result.finishedAt, result, error: result.error });
  }
  if (!abandoned(tx) || lockHeld(paths.lockFile)) return tx;
  const needsRecovery = !['queued', 'draining'].includes(tx.phase);
  return complete(paths, { ...tx, interruptedPhase: tx.phase }, {
    status: 'failed', needsRecovery, ...(needsRecovery && { activeReleaseId: null }),
    error: needsRecovery ? '更新程序意外退出，尚未确认当前版本和数据。请先检查服务、日志和备份，再恢复更新。'
      : '更新程序意外退出，尚未切换版本。请检查更新日志后重试。',
  });
}

function readRecords(homePath, packageRoot) {
  const paths = resolveSelfUpdatePaths(homePath);
  let transaction = readJson(paths.transactionFile);
  let state = loadState(paths);
  if (active(transaction) && (abandoned(transaction) || state.lastResult?.txId === transaction.id)) {
    transaction = withMetadata(homePath, reconcile);
    state = loadState(paths);
  }
  if (state.recovery) state.needsRecovery = true;
  const current = resolveCurrentRelease(paths, state, detectRunningRelease(homePath, packageRoot));
  const staged = activeStagedReleases(state.staged, current, { activeTx: transaction });
  return { paths, state, transaction, current, staged };
}

function knownRelease(paths, state, id) {
  if (!id) return null;
  requireId(id);
  const known = [state.current, state.previous, ...state.staged, ...state.history.slice().reverse()]
    .find(entry => entry?.releaseId === id);
  if (known?.isLegacyBaseline) return known;
  const snapshotPath = join(paths.releasesDir, id, 'snapshot');
  const manifest = readJson(join(paths.releasesDir, id, 'release-manifest.json'))
    ?? readJson(join(paths.releasesDir, id + '-meta', 'release-manifest.json'));
  if (!manifest && !known) return null;
  if ((manifest && manifest.releaseId !== id) ||
      (known?.integritySha256 && manifest && manifest.integritySha256 !== known.integritySha256)) {
    throw new Error('版本清单和已登记的版本信息不一致。');
  }
  return { ...manifest, ...known, snapshotPath, isLegacyBaseline: false };
}

function resolveCurrentRelease(paths, state, detected) {
  if (!detected) {
    const id = state.currentReleaseId ?? state.current?.releaseId;
    return knownRelease(paths, state, id) ?? (id ? { releaseId: id } : null);
  }
  const saved = state.current?.releaseId === detected.releaseId ? state.current : null;
  // Reapplying a snapshot does not rewrite its immutable manifest.
  return { ...saved, ...detected, appliedAt: saved?.appliedAt ?? detected.appliedAt ?? null };
}

export function readSelfUpdateState(homePath, { packageRoot } = {}) {
  const { paths, state, transaction, current, staged } = readRecords(homePath, packageRoot);
  return {
    available: true, current, previous: knownRelease(paths, state, state.previousReleaseId),
    needsRecovery: !!(state.needsRecovery || state.lastResult?.needsRecovery || stat(paths.restoreJournalFile)),
    // Registration prepends new choices. Wall clocks can move backwards.
    staged, stagedOrder: 'registration', history: state.history, transaction, lastResult: state.lastResult,
  };
}

export function readSelfUpdateSummary(homePath, { packageRoot } = {}) {
  const { state, transaction, current, staged } = readRecords(homePath, packageRoot);
  return {
    available: true, currentReleaseId: current?.releaseId ?? null, pendingCount: staged.length, needsRecovery: Boolean(state.needsRecovery),
    activePhase: active(transaction) ? transaction.phase : null,
    activeTxId: active(transaction) ? transaction.id ?? transaction.txId : null,
    lastResult: state.lastResult?.dismissed ? null : state.lastResult,
  };
}

export function registerStagedRelease(homePath, manifest) {
  requireId(manifest.releaseId);
  return withMetadata(homePath, paths => {
    const tx = reconcile(paths);
    const state = loadState(paths);
    const { detected, split } = inspectReleaseLinks(homePath, paths, state);
    if (split) {
      throw problem(409, '正在确认切换后的版本，请等本次更新结束后再准备新版本。');
    }
    const current = resolveCurrentRelease(paths, state, detected);
    if (manifest.releaseId === current?.releaseId) throw problem(409, '这个版本已经在使用。');
    if (current?.releaseId && hasStagedBaseline(manifest) && manifest.stagedFromReleaseId !== current.releaseId) {
      throw problem(409, '当前运行的版本已改变，请基于当前版本重新准备更新。');
    }
    if (!isStagedReleaseActive(manifest, current)) throw expiredRelease();
    if (manifest.snapshotPath !== join(paths.releasesDir, manifest.releaseId, 'snapshot') || manifest.isLegacyBaseline) {
      throw problem(400, '只能登记已检查的版本目录。');
    }
    checkRelease(homePath, manifest);
    const target = applyTarget(tx);
    const duplicate = state.staged.find(item => item?.releaseId && item.commit === manifest.commit &&
      item.integritySha256 === manifest.integritySha256);
    let reusable = false;
    if (duplicate) {
      reusable = isStagedReleaseActive(duplicate, current) && duplicate.stagedFromReleaseId === manifest.stagedFromReleaseId &&
        duplicate.dependencyKey === manifest.dependencyKey &&
        // A copy staged against another updater must not hide that this one cannot switch to it.
        Boolean(duplicate.requiresUpdaterBootstrap) === Boolean(manifest.requiresUpdaterBootstrap) &&
        duplicate.checks?.runningUpdater === manifest.checks?.runningUpdater &&
        Object.entries(manifest.checks ?? {}).every(([key, value]) =>
          ![true, 'passed'].includes(value) || duplicate.checks?.[key] === value);
      if (reusable) {
        try { checkRelease(homePath, knownRelease(paths, state, duplicate.releaseId)); }
        catch { reusable = false; }
      }
      if (!reusable && duplicate.releaseId === target) {
        throw problem(409, '正在切换到这个版本，请等待本次更新结束后再重新准备。');
      }
    }
    if (reusable) manifest = duplicate;
    else if (state.staged.some(item => item?.releaseId === manifest.releaseId)) throw problem(409, '这个版本编号已经使用。');
    const preserved = target && target !== manifest.releaseId ? state.staged.filter(item => item?.releaseId === target) : [];
    state.staged = [manifest, ...preserved];
    writeJsonAtomic(paths.stateFile, state);
    return manifest;
  });
}

function checkRelease(homePath, release) {
  if (!release?.snapshotPath || !stat(release.snapshotPath)?.isDirectory()) throw problem(404, '找不到这个版本的文件。');
  if (release.staging) throw problem(409, '这个版本还在检查中。');
  if (release.isLegacyBaseline) {
    if (release.releaseId !== 'baseline-' + sha256(realpathSync(release.snapshotPath)).slice(0, 12)) {
      throw problem(409, '原版本的目录已改变，请先核对安装位置。');
    }
  } else {
    localPath(homePath, release.snapshotPath);
    verifySnapshotIntegrity(release.snapshotPath, release.integritySha256);
    return verifyDependencyLease(resolveSelfUpdatePaths(homePath).rootDir, release);
  }
}

export function createTransaction(homePath, {
  action = 'apply', targetReleaseId, fromReleaseId, mode = 'drain', confirmBusy = true, restoreBackup = false, packageRoot,
}) {
  if (!['apply', 'rollback'].includes(action) || !['drain', 'immediate'].includes(mode) ||
      typeof confirmBusy !== 'boolean' || typeof restoreBackup !== 'boolean' || (action !== 'rollback' && restoreBackup)) {
    throw problem(400, '更新方式无效，请重新选择。');
  }
  return withMetadata(homePath, paths => {
    if (active(reconcile(paths))) throw problem(409, '已有更新正在进行，请等待完成。');
    const release = takeLock(paths);
    try {
      const state = loadState(paths);
      if (state.needsRecovery || state.lastResult?.needsRecovery || stat(paths.restoreJournalFile)) {
        throw problem(409, '上次更新中断，尚未确认恢复。请先核对运行版本和数据。');
      }
      const installed = detectRunningRelease(homePath, packageRoot);
      const id = installed?.releaseId ?? state.currentReleaseId;
      if (!id || (fromReleaseId && id !== fromReleaseId) || (state.currentReleaseId && state.currentReleaseId !== id)) {
        throw problem(409, '当前版本已改变或无法确认，请刷新后重试。');
      }
      if (installed && state.current?.integritySha256 && installed.integritySha256 !== state.current.integritySha256) {
        throw problem(409, '当前版本的清单已经改变，请先检查原版本是否完整。');
      }
      const fromRelease = resolveCurrentRelease(paths, state, installed);
      targetReleaseId ??= action === 'rollback' ? state.previousReleaseId : undefined;
      requireId(targetReleaseId);
      if (action === 'apply') {
        const stagedEntry = state.staged.find(item => item?.releaseId === targetReleaseId);
        if (!stagedEntry) throw problem(404, '找不到已通过检查的待更新版本。');
        if (!isStagedReleaseActive(stagedEntry, fromRelease)) throw expiredRelease();
      } else {
        if (id === targetReleaseId) throw problem(409, '这个版本已经在使用。');
        if (state.previousReleaseId !== targetReleaseId) throw problem(409, '只能回到上一个版本。');
      }
      const targetRelease = knownRelease(paths, state, targetReleaseId);
      if (action === 'apply' && targetRelease?.isLegacyBaseline) throw problem(400, '请使用回退操作恢复原版本。');
      checkRelease(homePath, targetRelease);
      checkRelease(homePath, fromRelease);
      if (action === 'apply' && targetRelease.stagedFromReleaseId !== id) {
        for (const file of UPDATER_PROTECTED_FILES) {
          const current = join(fromRelease.snapshotPath, file), target = join(targetRelease.snapshotPath, file);
          if (existsSync(current) !== existsSync(target) || (existsSync(current) && fileHash(current) !== fileHash(target))) {
            throw Object.assign(problem(409, '检查时的版本已经改变，请重新检查更新程序的改动。'), { code: 'UPDATER_SELF_EDIT_BLOCKED' });
          }
        }
      }
      const restoreBackupId = restoreBackup ? targetRelease.backupId : null;
      const restore = restoreBackupId && verifyPrecisionBackup(homePath, restoreBackupId);
      if (restoreBackup && restore?.fromReleaseId !== targetReleaseId) {
        throw problem(409, '找不到与这个版本匹配的备份，无法恢复数据。');
      }
      const runtimePaths = resolveRuntimePaths(homePath);
      // The verified older profile itself can predate the hub setting. The
      // worker checks these pins again after reinstalling that profile.
      if (restore && Object.hasOwn(restore.runtimePaths, 'restoreHubDir')) {
        runtimePaths.restoreHubDir = restore.runtimePaths.restoreHubDir;
      }
      const txId = randomUUID();
      const tx = {
        id: txId, txId, action, fromReleaseId: id, targetReleaseId, fromRelease, targetRelease,
        runtimePaths,
        mode, confirmBusy, restoreBackup, restoreBackupId, phase: 'queued', creatorPid: process.pid, workerPid: null, createdAt: now(),
      };
      writeJsonAtomic(paths.stateFile, { ...state, currentReleaseId: id, current: fromRelease });
      return saveTx(paths, tx);
    } finally { release(); }
  });
}

function currentTx(paths, id) {
  const tx = reconcile(paths);
  if (!tx || tx.id !== id) throw problem(409, '这次更新已结束或已被替换，请刷新查看进度。');
  return tx;
}

export function mutateTransaction(homePath, txId, change) {
  return withMetadata(homePath, paths => {
    const tx = currentTx(paths, txId);
    const next = change(tx);
    if (next.id !== txId || (terminal.has(tx.phase) && next.phase !== tx.phase)) throw problem(409, '这次更新已经结束。');
    return saveTx(paths, next);
  });
}

export function finishTransaction(homePath, txId, result) {
  return withMetadata(homePath, paths => {
    const tx = currentTx(paths, txId);
    if (!active(tx)) return tx;
    if (!terminal.has(result.status)) throw new Error('更新结果无效。');
    return complete(paths, tx, result);
  });
}

function assertWaiting(tx) {
  if (!['queued', 'draining'].includes(tx.phase)) throw problem(409, '更新已不在等待中，不能再取消或更改方式。');
}

export function updateTransactionMode(homePath, txId, mode) {
  if (mode !== 'immediate') throw problem(409, '只能改为立即更新。');
  return mutateTransaction(homePath, txId, tx => {
    assertWaiting(tx);
    return { ...tx, mode, confirmBusy: tx.mode === 'drain' || tx.confirmBusy !== false };
  });
}

export function cancelTransaction(homePath, txId) {
  return withMetadata(homePath, paths => {
    const tx = currentTx(paths, txId);
    assertWaiting(tx);
    return complete(paths, tx, { status: 'cancelled' });
  });
}

export function dismissLastResult(homePath, resultId) {
  return withMetadata(homePath, paths => {
    const state = loadState(paths);
    if (!resultId || (state.lastResult?.id ?? state.lastResult?.resultId) !== resultId) throw problem(409, '更新结果已改变，请刷新后再试。');
    state.lastResult.dismissed = true;
    writeJsonAtomic(paths.stateFile, state);
    return state.lastResult;
  });
}

export function writeDrainProbe(homePath, payload) {
  writeJsonAtomic(resolveSelfUpdatePaths(homePath).drainProbeFile, payload);
}

export function clearDrainProbe(homePath) {
  rmSync(resolveSelfUpdatePaths(homePath).drainProbeFile, { force: true });
}

export function spawnUpdateWorker(homePath, txId, {
  nodePath, workerScript = fileURLToPath(new URL('./self-update-worker.mjs', import.meta.url)),
} = {}) {
  return withMetadata(homePath, paths => {
    const tx = currentTx(paths, txId);
    if (tx.phase !== 'queued' || tx.workerPid) throw problem(409, '更新程序已经启动或已取消。');
    let log;
    try {
      const executable = nodePath ? verifyNode24Executable(nodePath) : resolveNode24Executable(homePath);
      if (!stat(workerScript)?.isFile()) throw new Error('找不到更新程序，请检查安装文件。');
      log = openSync(paths.workerLogFile, 'a', 0o600);
      const child = spawn(executable, [resolve(workerScript), '--home', resolve(homePath), '--tx', txId], {
        detached: true, cwd: paths.rootDir, stdio: ['ignore', log, log],
      });
      child.once('error', error => {
        if (!child.pid) return;
        try { finishTransaction(homePath, txId, { status: 'failed', error: redactTokens(error.message) }); }
        catch (failure) { console.error(redactTokens(failure.message)); }
      });
      if (!child.pid) throw new Error('更新程序未能启动，请检查 Node.js 和更新日志。');
      child.unref();
      saveTx(paths, { ...tx, workerPid: child.pid });
      return { pid: child.pid };
    } catch (error) {
      complete(paths, tx, { status: 'failed', error: redactTokens(error.message) });
      throw error;
    } finally { if (log !== undefined) closeSync(log); }
  });
}

const excluded = name => /^node_modules$|(?:\.git|\.lock)$/i.test(name);
const database = name => /\.sqlite(?:-[\w.-]+)?$/i.test(name);
const managedConfigs = ['system-config.json', 'root-runtime-intent.json', 'processes.json'];

function profileConfig(home, profile, launch) {
  const patch = localPath(home, join('profiles', profile, 'cordis.patch.yml'));
  if (!existsSync(patch)) return {};
  const text = readFileSync(patch, 'utf8');
  let entries;
  try { entries = JSON.parse(text); }
  catch {
    // Same YAML loader and unevaluated !!js schema as profile.mjs. Backup APIs
    // are synchronous, so load the installed Cordis module via Node 24 require.
    const dsh = launch.dshPackage ?? process.env.JARVIS_DSH_PACKAGE;
    if (!dsh) throw new Error('无法读取工作区配置，请先检查 launch.json 中的程序路径。');
    const host = createRequire(join(dsh, 'package.json'));
    const include = host.resolve('@deepseek-ai/cordis-plugin-include');
    entries = createRequire(include)('js-yaml').load(text, { schema: host(include).entryListSchema });
  }
  const validEntry = entry => entry && typeof entry === 'object' && !Array.isArray(entry);
  if (!Array.isArray(entries) || entries.some(row => !validEntry(row) ||
      (row.insert != null && (!Array.isArray(row.insert) || !row.insert.every(validEntry))))) {
    throw new Error('工作区配置格式无效，无法确认数据目录。');
  }
  const plugins = new Map([
    ['jarvis', 'jarvis'], ['dsh-superagent-jarvis', 'jarvis'],
    ['jarvis-gateway', 'gateway'], ['dsh-superagent-jarvis-gateway', 'gateway'],
  ]);
  // Cordis indexes inserted entries before applying subsequent ID patches.
  // Overrides replace whole fields (including config) and retain omitted ones.
  const byId = new Map(), roots = [];
  function index(entry) {
    if (!validEntry(entry)) throw new Error('工作区配置格式无效，无法确认数据目录。');
    if (entry.id) byId.set(entry.id, entry);
    if (entry.group && Array.isArray(entry.config)) entry.config.forEach(index);
  }
  for (const row of entries) {
    const target = byId.get(row.id);
    if (target && !row.insert) {
      if (target.name && row.name && target.name !== row.name) continue;
      Object.assign(target, row);
      continue;
    }
    const inserted = row.insert ?? [row];
    if (target) {
      if (!target.group) continue;
      if (!Array.isArray(target.config)) target.config = [];
      target.config.push(...inserted);
    } else roots.push(...inserted);
    inserted.forEach(index);
  }
  function* activeEntries(rows) {
    for (const entry of rows) {
      if (entry.disabled === true || entry.enabled === false) continue;
      if (entry.group && Array.isArray(entry.config)) yield* activeEntries(entry.config);
      else yield entry;
    }
  }
  const configs = {};
  for (const { id, name, config } of activeEntries(roots)) {
    const kind = /\/jarvis-gateway$/.test(name) ? 'gateway'
      : /\/jarvis$/.test(name) ? 'jarvis' : plugins.get(id);
    if (!kind) continue;
    if (configs[kind]) throw new Error('同时启用了多个同类插件，无法确认数据目录。请检查工作区配置。');
    if (config != null && !validEntry(config)) throw new Error('无法确认工作区的数据目录。');
    configs[kind] = config ?? {};
  }
  return configs;
}

function checkedDir(home, name) {
  if (typeof name !== 'string' || name.includes('\0') || !isAbsolute(name)) throw new Error('数据目录必须使用完整路径。');
  const path = resolve(name), updater = resolveSelfUpdatePaths(home).rootDir;
  if (path === home || inside(path, home) || path === updater || inside(updater, path) ||
      path.split(sep).some(excluded)) throw new Error('数据目录与工作文件或更新目录冲突。');
  // Configured state directories can live outside DSH_HOME. Never follow
  // redirected state or backup directories when restoring to those locations.
  localPath(inside(home, path) ? home : resolve(path, sep), path);
  return path;
}

// External shared storage is never a backup root. Only a shared directory
// within a managed tree needs an explicit exclusion from the profile scan.
function externalHubInProfile(home, { stateDir, rootDir }, hub) {
  return !inside(home, hub) && [stateDir, rootDir].some(dir => hub === dir || inside(dir, hub));
}

export function resolveRuntimePaths(homePath, configHome = homePath) {
  const home = resolve(homePath);
  const launch = readJson(localPath(configHome, 'launch.json'), {});
  const profile = validateProfile(launch.profile ?? 'jarvis');
  const { jarvis: config = { stateDir: join(home, 'jarvis-state') }, gateway } = profileConfig(configHome, profile, launch);
  const stateDir = checkedDir(home, config.stateDir);
  const rootDir = checkedDir(home, config.systemManagement?.rootDir ?? join(stateDir, 'superjarvis'));
  const explicit = config.workspaceHub?.dataRoot || config.dataRoot;
  const configured = explicit || process.env.SUPERJARVIS_DATA_DIR;
  const hub = resolve(configured || join(homedir(), '.superjarvis'));
  // Old installations without the workspace component do not own the
  // machine-wide default. Never infer that authority just from HOME.
  const installed = existsSync(join(packageLink(home, profile), 'jarvis/workspace-hub/index.mjs'));
  const separate = !inside(home, hub) && !externalHubInProfile(home, { stateDir, rootDir }, hub);
  const shared = separate && (installed || explicit || (configured && stat(join(hub, 'hub.sqlite'))));
  return { profile, stateDir, rootDir,
    ...(inside(home, hub) && { workspaceHubDir: checkedDir(home, hub) }),
    ...(shared && { sharedHubDir: checkedDir(home, hub) }),
    ...(externalHubInProfile(home, { stateDir, rootDir }, hub) && { externalHubDir: checkedDir(home, hub) }),
    ...(gateway && { gatewayStateDir: checkedDir(home, gateway.stateDir) }),
    ...(config.workspace && { workspace: config.workspace }) };
}

export function autoWakeChildrenEnabled(homePath) {
  const home = resolve(homePath);
  const launch = readJson(localPath(home, 'launch.json'), {});
  const profile = validateProfile(launch.profile ?? 'jarvis');
  const { jarvis: config = {} } = profileConfig(home, profile, launch);
  return config.systemManagement !== false && config.systemManagement?.autoWakeChildren !== false;
}

export function sameRuntimePaths(a, b, { legacyBackup = false } = {}) {
  // Only a pre-hub manifest may omit the pin. Live configuration changes
  // (including moving the hub out of the profile) still stop an update.
  return a.profile === b.profile && a.stateDir === b.stateDir && a.rootDir === b.rootDir &&
    a.gatewayStateDir === b.gatewayStateDir && a.workspace === b.workspace &&
    (a.sharedHubDir === b.sharedHubDir || (legacyBackup && !Object.hasOwn(b, 'sharedHubDir'))) &&
    (a.workspaceHubDir === b.workspaceHubDir || (legacyBackup && !Object.hasOwn(b, 'workspaceHubDir')) ||
      (Object.hasOwn(b, 'restoreHubDir') && b.restoreHubDir === (a.workspaceHubDir ?? null)));
}

export function workspaceDirectories({ rootDir, workspace }) {
  const file = localPath(rootDir, 'system-config.json');
  const config = readJson(file, {});
  const directories = new Set();
  // Identities also retain the workspace of a removed organization.
  for (const value of [join(rootDir, 'workspaces'), workspace,
    ...(config.nodes ?? []).map(node => node.workspace), ...Object.values(config.identities ?? {})]) {
    if (value == null || value === '') continue;
    if (typeof value !== 'string') throw new Error('组织的工作目录无效，无法安全备份或恢复。');
    const path = resolve(rootDir, value);
    directories.add(path);
    let ancestor = path;
    while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
    directories.add(resolve(realpathSync(ancestor), relative(ancestor, path)));
  }
  return [...directories].sort();
}

function workspaceExclusions(paths, saved = []) {
  // A failed candidate can replace the organization list. Protect both sets
  // throughout the restore, including cleanup of newly created databases.
  const dirs = new Set([...workspaceDirectories(paths), ...saved].map(path => resolve(path)));
  // Skip rebuildable storage during writer discovery as well as backup and
  // restore. Neither a lock nor a SQLite file in a checkout belongs to us.
  if (paths.workspaceHubDir) for (const name of ['pool', 'repos', 'deps', '.trash']) {
    dirs.add(join(paths.workspaceHubDir, name));
  }
  const contains = path => {
    for (let dir = resolve(path); ; dir = dirname(dir)) {
      if (dirs.has(dir)) return true;
      if (dir === dirname(dir)) return false;
    }
  };
  return path => contains(path) || (stat(path)?.isSymbolicLink() && existsSync(path) && contains(realpathSync(path)));
}

const writerError = message => Object.assign(problem(409, message), { needsRecovery: true });

export function mergeRuntimeWriters(...groups) {
  const seen = new Map();
  for (const group of groups) for (const item of group) {
    // Older transactions stored bare numbers. Wait for them as well, but
    // never infer that an unidentified PID can be killed as a child.
    const { pid, role, instanceId = null, startedAt = null } =
      typeof item === 'number' ? { pid: item, role: 'host' } : item ?? {};
    if (!Number.isSafeInteger(pid) || pid <= 0 || !['host', 'child', 'management'].includes(role)) {
      throw writerError('进程记录无效，无法确认数据是否仍在写入。');
    }
    const prior = seen.get(pid);
    if (!prior) seen.set(pid, { pid, role, instanceId, startedAt });
    else {
      // A legacy PID and a child row can refer to the same stopped process.
      // Preserve the wait-only rule for either ordering, including retries.
      if (prior.role !== role && [prior.role, role].includes('host')) {
        seen.set(pid, { pid, role: 'host', instanceId: null, startedAt: null });
        continue;
      }
      if (prior.role !== role || (prior.instanceId && instanceId && prior.instanceId !== instanceId) ||
          (prior.startedAt != null && startedAt != null && startSecond(prior.startedAt) !== startSecond(startedAt))) {
        throw writerError('无法确认进程 ' + pid + ' 的身份，进程记录出现冲突。');
      }
      prior.startedAt ??= startedAt;
      prior.instanceId ??= instanceId;
    }
  }
  return [...seen.values()];
}

export function collectRuntimeWriterPids(homePath, paths = resolveRuntimePaths(homePath), {
  isPidAlive = defaultIsPidAlive, readPsStartedAt = pid => psField(pid, 'lstart'), known = [],
} = {}) {
  const entries = [];
  function add(pid, role, instanceId, startedAt) {
    if (pid != null) entries.push({ pid, role, instanceId, startedAt });
  }
  function scan(value, instanceId) {
    if (!value || typeof value !== 'object') return;
    instanceId = value.instanceId ?? instanceId;
    for (const [key, item] of Object.entries(value)) {
      const role = key === 'hostPid' ? 'host' : /^management/i.test(key) ? 'management' : 'child';
      if (key === 'pid' || key.endsWith('Pid')) {
        const start = key === 'pid' ? value.processStartedAt ?? value.startedAt ?? value.childStartedAt
          : value[key.slice(0, -3) + 'StartedAt'];
        add(item, role, instanceId, start);
      } else if ((key === 'pids' || key.endsWith('Pids')) && Array.isArray(item)) {
        for (const pid of item) add(pid, role, instanceId);
      } else scan(item, instanceId);
    }
  }
  try {
    const runtime = readJson(localPath(homePath, 'runtime.json'));
    const file = localPath(paths.rootDir, 'processes.json');
    const record = readJson(file);
    add(runtime?.pid, 'host', null, runtime?.processStartedAt ?? runtime?.startedAt);
    if (record && !Array.isArray(record.instances)) throw new Error('组织进程记录不完整。');
    scan(record);
    const writers = mergeRuntimeWriters(entries);
    // Older ProcessManager records don't include per-child start times.
    // Capture the OS identity while the row still exists, and refuse to
    // adopt a PID born after the manager last observed that row.
    const published = record ? startSecond(record.at ?? stat(file)?.mtimeMs) : null;
    for (const writer of writers) {
      if (writer.startedAt != null || writer.role === 'host') continue;
      const previous = known.find(item => item.pid === writer.pid);
      if (previous) writer.startedAt = previous.startedAt;
      else if (isPidAlive(writer.pid)) {
        const started = startSecond(readPsStartedAt(writer.pid));
        if (started != null && published != null && started <= published) {
          writer.startedAt = new Date(started * 1000).toISOString();
        }
      }
    }
    return writers;
  } catch (error) {
    throw writerError('无法核实写入数据的进程，请检查运行记录。' + error.message);
  }
}

const storageStaleMs = 30_000;

function hasWriterLock(paths, savedWorkspaces, held) {
  const { rootDir, stateDir, gatewayStateDir } = paths;
  // Both ProcessManager and original-adoption use proper-lockfile on
  // directories. The lock is a sibling of the store, not a file in it.
  function locked(dir) {
    if (held?.has(dir)) return false;
    const file = dir + '.lock', info = stat(file);
    if (!info) return false;
    if (!info.isDirectory() || info.mtimeMs >= Date.now() - storageStaleMs) return true;
    // Never unlink a lock ourselves. Acquire with the same stale policy as
    // the actual owner, which checks the timestamp again in case it woke up.
    try {
      const release = lockSync(dir, { stale: storageStaleMs, realpath: false });
      release();
    } catch { return true; }
    return !!stat(file);
  }
  if ([rootDir, stateDir, gatewayStateDir, paths.workspaceHubDir, paths.sharedHubDir, join(rootDir, 'superjarvis'), join(stateDir, 'superjarvis')]
    .some(dir => dir && locked(dir))) return true;
  const skip = workspaceExclusions(paths, savedWorkspaces);
  function migrating(dir) {
    if (skip(dir) || !stat(dir)?.isDirectory()) return false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.name.endsWith('.lock')) {
        const store = file.slice(0, -5);
        // The adoption target is instances/<id>/state. Core and gateway
        // source directories can have arbitrary names under adoption/.
        if (!skip(store) && (entry.name === 'state.lock' || entry.name === 'superjarvis.lock' ||
            stat(store)?.isDirectory()) && locked(store)) return true;
      } else if (entry.isDirectory() && !excluded(entry.name) && migrating(file)) return true;
    }
    return false;
  }
  return migrating(join(rootDir, 'adoption')) || migrating(join(rootDir, 'instances'));
}

function assertWritersStopped(home, paths, isPidAlive = defaultIsPidAlive, trackedPids = [], savedWorkspaces = [], held) {
  held?.assertHeld();
  const writers = mergeRuntimeWriters(trackedPids, collectRuntimeWriterPids(home, paths, { isPidAlive }));
  if (writers.some(({ pid }) => isPidAlive(pid)) || hasWriterLock(paths, savedWorkspaces, held)) {
    throw writerError('仍有进程在使用数据库或尚未释放文件锁，已停止操作。请确认服务和各组织均已退出后再恢复。');
  }
}

// Copying and checking large databases blocks the calling thread. Give
// proper-lockfile its own event loop so its 30-second leases stay fresh.
function maintainStorageLocks({ stores, signal }) {
  const releases = [];
  // A lease replaced by another process no longer belongs to us. Even if
  // its heartbeat hasn't run yet, never remove that process's directory.
  const owned = new Map();
  const lockFs = {
    ...fs,
    rmdirSync(file) {
      if (owned.has(file) && owned.get(file) !== stat(file)?.ino) throw new Error('数据锁的持有者已改变。');
      fs.rmdirSync(file);
    },
  };
  function notify(status) {
    Atomics.store(signal, 0, status);
    Atomics.notify(signal, 0);
  }
  function close(status) {
    for (const release of releases.reverse()) {
      try { release(); } catch { status = -1; }
    }
    notify(status);
    parentPort.close();
  }
  try {
    for (const store of stores) {
      releases.push(lockSync(store, {
        stale: storageStaleMs, realpath: false, fs: lockFs, onCompromised: () => notify(-2),
      }));
      const lock = store + '.lock';
      owned.set(lock, lstatSync(lock).ino);
    }
    parentPort.on('message', async message => {
      if (message === 'release') return close(2);
      const { source, destination, done } = message;
      let db, result = -1;
      try {
        db = new DatabaseSync(source);
        // SQLite BACKUP keeps implicit row IDs and all committed WAL pages.
        await backup(db, destination);
        result = 1;
      } catch { /* Report a failed copy to the synchronous caller. */ }
      finally {
        try { db?.close(); } catch { result = -1; }
        Atomics.store(done, 0, result);
        Atomics.notify(done, 0);
      }
    });
    notify(1);
  } catch { close(-1); }
}

if (workerData?.storageLockModule === import.meta.url) maintainStorageLocks(workerData);

function storageDirectories(paths, savedWorkspaces, targets, savedConfig) {
  const { rootDir, stateDir, gatewayStateDir } = paths;
  const skip = workspaceExclusions(paths, savedWorkspaces);
  const stores = new Set([stateDir, rootDir, join(rootDir, 'superjarvis'), join(stateDir, 'superjarvis')]);
  if (gatewayStateDir) stores.add(gatewayStateDir);
  if (paths.workspaceHubDir) stores.add(paths.workspaceHubDir);
  if (paths.sharedHubDir) stores.add(paths.sharedHubDir);
  const instances = join(rootDir, 'instances'), adoption = join(rootDir, 'adoption');
  const add = dir => { if (!skip(dir)) stores.add(dir); };
  for (const config of [readJson(localPath(rootDir, 'system-config.json'), {}), savedConfig]) {
    if (!config) continue;
    for (const id of [...(config.nodes ?? []).map(node => node.id), ...Object.keys(config.identities ?? {})]) {
      if (typeof id === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(id)) add(localPath(rootDir, join(instances, id, 'state')));
    }
  }
  function visit(dir) {
    if (skip(dir) || !stat(dir)?.isDirectory()) return;
    if (dir === adoption || inside(adoption, dir)) add(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (excluded(entry.name)) continue;
      const file = join(dir, entry.name);
      if (entry.isFile() && database(entry.name)) add(dir);
      if (!entry.isDirectory() || skip(file)) continue;
      if (dir === instances) add(localPath(rootDir, join(file, 'state')));
      visit(file);
    }
  }
  visit(instances);
  visit(adoption);
  // A failed candidate can have removed an entire store. Reserve its lock
  // before re-creating the store, even when it is absent from the live tree.
  for (const file of targets) {
    if (inside(instances, file)) {
      const parts = relative(instances, file).split(sep);
      if (parts.length > 1) add(join(instances, parts[0], 'state'));
      if (database(file)) add(dirname(file));
    }
    if (inside(adoption, file)) {
      for (let dir = dirname(file); dir !== rootDir; dir = dirname(dir)) add(dir);
    }
  }
  return [...stores].sort();
}

export function acquireStorageLocks(homePath, paths = resolveRuntimePaths(homePath), {
  isPidAlive, trackedPids, savedWorkspaces = [], targets = [], savedConfig,
} = {}) {
  const check = held => assertWritersStopped(homePath, paths, isPidAlive, trackedPids, savedWorkspaces, held);
  check();
  const discover = () => storageDirectories(paths, savedWorkspaces, targets, savedConfig);
  const stores = discover();
  for (const dir of stores) {
    checkedDir(resolve(homePath), dir);
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  }
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const owner = new Worker(new URL(import.meta.url), {
    workerData: { storageLockModule: import.meta.url, stores, signal },
    // Each lock worker loads SQLite independently and shares the CLI's stderr.
    execArgv: process.versions.node.startsWith('22.') && process.argv.includes('--json')
      ? ['--disable-warning=ExperimentalWarning'] : [],
  });
  owner.unref();
  owner.on('error', () => Atomics.store(signal, 0, -1));
  const failure = () => writerError('无法独占数据目录，请确认各组织已停止，且没有正在迁移的数据。');
  // 0 acquiring, 1 held, 2 released, -1 failed, -2 compromised.
  if (Atomics.wait(signal, 0, 0, 30_000) === 'timed-out') {
    owner.postMessage('release');
    throw failure();
  }
  if (Atomics.load(signal, 0) !== 1) {
    owner.postMessage('release');
    throw failure();
  }
  let released = false;
  function release() {
    if (released) return;
    released = true;
    process.off('exit', release);
    owner.postMessage('release');
    const status = Atomics.load(signal, 0);
    if (status === 1 || status === -2) Atomics.wait(signal, 0, status, 30_000);
    if (Atomics.load(signal, 0) !== 2) throw failure();
  }
  process.once('exit', release);
  try {
    const locks = new Map(stores.map(dir => [dir, lstatSync(dir + '.lock').ino]));
    release.has = dir => locks.has(dir);
    release.assertHeld = () => {
      if (Atomics.load(signal, 0) !== 1) throw failure();
      for (const [dir, ino] of locks) if (stat(dir + '.lock')?.ino !== ino) throw failure();
    };
    release.check = () => {
      check(release);
      if (discover().some(dir => !locks.has(dir))) throw failure();
    };
    release.backupDatabase = (source, destination) => {
      const done = new Int32Array(new SharedArrayBuffer(4));
      owner.postMessage({ source, destination, done });
      const deadline = Date.now() + 300_000;
      while (Atomics.wait(done, 0, 0, 1000) === 'timed-out') {
        release.assertHeld();
        if (Date.now() > deadline) throw writerError('备份工作区数据库超时，已停止更新。');
      }
      if (Atomics.load(done, 0) !== 1) throw new Error('无法备份工作区数据库，请先检查 hub.sqlite。');
    };
    release.check();
    return release;
  } catch (error) { release(); throw error; }
}

function verifiedChild(command, home, paths) {
  if (typeof command !== 'string') return false;
  const script = '/jarvis/process-runtime/child.mjs';
  const end = command.indexOf(script);
  if (end < 0) return false;
  const before = command.slice(0, end), after = command.slice(end + script.length);
  const node = /^(?:\/\S+\/)?node(?:js)? /.exec(before)?.[0];
  const prefix = before.startsWith(process.execPath + ' ') ? process.execPath + ' ' : node;
  if (!prefix) return false;
  const file = before.slice(prefix.length) + script;
  if (!isAbsolute(file) || resolve(file) !== file || /\.(?:c|m)?js\s/.test(file)) return false;
  const dirs = [home, paths.stateDir, paths.rootDir];
  return after ? dirs.some(dir => after === ' ' + dir) : dirs.some(dir => inside(dir, file));
}

export async function waitForRuntimeWriters(homePath, {
  paths = resolveRuntimePaths(homePath), trackedPids = [], terminateChildren = false, savedWorkspaces = [],
  isPidAlive = defaultIsPidAlive, readPsCommand = pid => psField(pid, 'command'),
  readPsStartedAt = pid => psField(pid, 'lstart'), killPid = (pid, signal) => process.kill(pid, signal),
  writerGraceMs = 10_000, childGraceMs = 5000, lockStaleMs = 32_000, writerPollMs = 100, delay: pause = delay,
} = {}) {
  const home = resolve(homePath);
  // Keep the union across shutdown. A later manager snapshot may already have
  // dropped a PID whose final SQLite close is still in progress.
  let seen = mergeRuntimeWriters(trackedPids);
  function alive() {
    const current = collectRuntimeWriterPids(home, paths, { isPidAlive, readPsStartedAt, known: seen });
    seen = mergeRuntimeWriters(seen, current);
    return seen.filter(({ pid }) => isPidAlive(pid));
  }
  async function wait(ms) {
    const deadline = Date.now() + ms;
    let lockDeadline;
    for (;;) {
      const waitingForLock = !alive().length;
      if (waitingForLock) {
        if (!hasWriterLock(paths, savedWorkspaces)) return true;
        lockDeadline ??= Date.now() + lockStaleMs;
      }
      const remaining = (waitingForLock ? lockDeadline : deadline) - Date.now();
      if (remaining <= 0) return false;
      await pause(Math.min(remaining, writerPollMs));
    }
  }
  if (await wait(writerGraceMs)) return;
  if (terminateChildren) {
    const signalled = new Map();
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      const writers = alive();
      if (!writers.length) break;
      for (const { pid, role, startedAt } of writers) {
        if (!isPidAlive(pid)) continue;
        // Only the launcher's ChildProcess handle or stopService's verified
        // owner can terminate a host. Never promote a PID record to that role.
        const command = readPsCommand(pid);
        const started = startSecond(startedAt);
        if (pid === process.pid || pid === process.ppid || role === 'host' || !verifiedChild(command, home, paths) ||
            started == null || startSecond(readPsStartedAt(pid)) !== started ||
            (signal === 'SIGKILL' && signalled.get(pid) !== command)) {
          throw writerError('无法确认进程 ' + pid + ' 属于当前工作区，已停止恢复，未替换数据库。');
        }
        try { killPid(pid, signal); signalled.set(pid, command); }
        catch (error) {
          if (error.code !== 'ESRCH') throw writerError('无法停止组织进程 ' + pid + '，已停止恢复。');
        }
      }
      if (await wait(childGraceMs)) return;
    }
  }
  throw writerError('仍有进程在使用数据库或文件锁未释放，已停止操作。请确认所有组织进程退出后再恢复。');
}

function backupLayout(homePath, paths, savedWorkspaces = [], { legacyBackup = false, legacyHubDirs = [] } = {}) {
  const home = resolve(homePath);
  const inWorkspace = workspaceExclusions(paths, savedWorkspaces);
  const directories = new Set([paths.rootDir, paths.stateDir]);
  const hub = paths.workspaceHubDir;
  // A separate data root grants access to this database only. Never scan
  // other profiles, Git mirrors, dependency caches or unrelated task files.
  const separateHub = !legacyBackup && paths.sharedHubDir && checkedDir(home, paths.sharedHubDir);
  const hubPath = !legacyBackup && (hub ? relative(home, join(hub, 'hub.sqlite')).split(sep).join('/')
    : separateHub ? '@external/hub/hub.sqlite' : null);
  if (separateHub && inWorkspace(separateHub)) throw new Error('共享数据库与工作目录重叠，无法确认备份范围。');
  const sharedState = directories.has(hub);
  if (hub) directories.add(hub);
  if (legacyBackup) for (const dir of legacyHubDirs) if (inside(home, dir)) directories.add(dir);
  const gateway = paths.gatewayStateDir && checkedDir(home, paths.gatewayStateDir);
  // The gateway keeps its own logical paths even when its parent becomes a
  // workspace. Only these files are allowed through the workspace exclusion.
  const gatewayFiles = new Map();
  if (gateway) for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const name = 'jarvis-gateway.sqlite' + suffix;
    gatewayFiles.set(join(gateway, name), '@external/gateway/' + name);
  }
  const roots = [...directories].map(dir => {
    checkedDir(home, dir);
    if (inWorkspace(dir)) throw new Error('数据目录与组织的工作目录重叠，无法安全备份或恢复。');
    // Preserve the original home-relative layout. External locations use
    // fixed logical names, never arbitrary absolute paths from manifest rows.
    const prefix = inside(home, dir) ? relative(home, dir).split(sep).join('/') :
      dir === paths.rootDir ? '@external/system' : '@external/state';
    return { dir, prefix };
  }).sort((a, b) => b.prefix.length - a.prefix.length);
  const config = ['launch.json', 'profiles/' + validateProfile(paths.profile) + '/cordis.patch.yml'];
  const system = roots.find(root => root.dir === paths.rootDir);
  const configPath = name => system.prefix + '/' + name;
  // A pre-hub backup has no authority over this directory, even if the old
  // state scan happened to include files there. When the two roots coincide,
  // protect the hub's own files while still restoring ordinary profile data.
  const knownHubs = new Set([...legacyHubDirs, hub, paths.externalHubDir].filter(Boolean));
  const externalHubs = [...knownHubs].filter(dir => !inside(home, dir) && dir !== paths.rootDir && dir !== paths.stateDir);
  const checked = new Set();
  function isHub(dir) {
    if (knownHubs.has(dir)) return true;
    // A previous successful restore may already have replaced the profile
    // and removed its journal. Recognize the remaining shared index as well.
    if (!checked.has(dir)) {
      checked.add(dir);
      if (stat(join(dir, 'hub.sqlite'))?.isFile()) knownHubs.add(dir);
    }
    return knownHubs.has(dir);
  }
  function outsideBackup(root, name, directory = false) {
    // External directories can contain a machine-wide hub even on a normal
    // backup. Never give it an @external/state or @external/system prefix.
    if (!legacyBackup && inside(home, root.dir)) return false;
    // A replacement path may not exist yet, even its parent directories.
    // Check explicit exclusions before inspecting the on-disk markers.
    if (externalHubs.length) {
      const file = join(root.dir, name);
      if (externalHubs.some(dir => dir === file || inside(dir, file))) return true;
    }
    if (isHub(root.dir) && ((root.dir !== paths.rootDir && root.dir !== paths.stateDir) ||
        /^(?:hub\.sqlite(?:-[^/]*)?$|(?:tasks|pool|repos|deps|\.trash)(?:\/|$))/.test(name))) return true;
    // Apply the same exclusion to replacement targets and stray databases.
    // Inspect parents from the root down, without walking through links.
    const parts = name.split('/');
    if (!directory) parts.pop();
    let dir = root.dir;
    for (const part of parts) {
      dir = join(dir, part);
      if (!checked.has(dir) && !stat(dir)?.isDirectory()) break;
      if (isHub(dir)) return true;
    }
    return false;
  }
  // A nested system directory has its own logical prefix. Honor a hub
  // between the two roots even when entering through that second prefix.
  for (const root of roots) {
    if (inside(home, root.dir)) continue;
    const parent = roots.find(other => inside(other.dir, root.dir));
    if (parent && outsideBackup(parent, relative(parent.dir, root.dir).split(sep).join('/')))
      externalHubs.push(root.dir);
  }
  // Task files may have any extension. Only docs and media are durable here.
  // Apply the same boundary to directory traversal and manifest targets.
  function included(root, name, directory) {
    if (outsideBackup(root, name, directory)) return false;
    if (root.dir !== hub) return true;
    const [folder, , type, file] = name.split('/');
    if (folder === 'tasks') {
      if (!type) return directory;
      return (type === 'docs' || type === 'media') && (directory || !!file);
    }
    return sharedState || /^hub\.sqlite(?:-(wal|shm|journal))?$/.test(name);
  }
  function selected(root, name) {
    if (name.split('/').some(excluded) || !included(root, name, false)) return false;
    if (root.dir === hub && name.startsWith('tasks/')) return true;
    return database(name) || name.endsWith('.json') || (root.dir === paths.rootDir &&
      (/^adoption\/.+/.test(name) || /^instances\/[^/]+\/.+/.test(name)));
  }
  function target(path) {
    if (typeof path !== 'string' || /[\\\0]/.test(path) ||
        path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('备份清单包含无效的路径。');
    if (config.includes(path)) return localPath(home, path);
    if (separateHub && /^@external\/hub\/hub\.sqlite(?:-(?:wal|shm|journal))?$/.test(path)) {
      return localPath(separateHub, basename(path));
    }
    for (const [file, canonical] of gatewayFiles) {
      // Older backups may use the path relative to the profile home.
      if (path === canonical || (inside(home, file) && path === relative(home, file).split(sep).join('/'))) {
        if (roots.some(root => !inside(home, root.dir) && inside(root.dir, file) &&
            outsideBackup(root, relative(root.dir, file).split(sep).join('/')))) return null;
        return localPath(gateway, file);
      }
    }
    const root = roots.find(item => path.startsWith(item.prefix + '/'));
    const name = root && path.slice(root.prefix.length + 1);
    if (root && outsideBackup(root, name)) return null;
    if (!root || !selected(root, name)) throw new Error('备份清单包含不属于当前工作区的文件。');
    const file = localPath(root.dir, name);
    if (!gatewayFiles.has(file) && inWorkspace(file)) throw new Error('备份中的文件现在位于组织工作目录内，已停止恢复。');
    return file;
  }
  function list() {
    const files = [...gatewayFiles.values(), ...config].filter(path => {
      const file = target(path);
      return file && stat(file)?.isFile();
    });
    if (separateHub) for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = hubPath + suffix;
      const info = stat(target(file));
      if (!info) continue;
      if (!info.isFile() || info.nlink !== 1) throw writerError('共享数据库的位置已改变，请检查数据目录。');
      files.push(file);
    }
    function visit(root, subdir = '') {
      const dir = subdir ? localPath(root.dir, subdir) : root.dir;
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        const name = subdir ? subdir + '/' + entry.name : entry.name;
        if (excluded(entry.name) || !included(root, name, !entry.isFile()) || gatewayFiles.has(file) || inWorkspace(file)) continue;
        if (entry.isDirectory()) {
          if (!directories.has(file)) visit(root, name);
        } else if (entry.isSymbolicLink()) {
          throw new Error('数据目录包含未经确认的链接：' + name);
        } else if (entry.isFile() && selected(root, name)) files.push(root.prefix + '/' + name);
      }
    }
    for (const root of roots) if (!outsideBackup(root, '')) visit(root);
    return files.sort();
  }
  return { target, list, configPath, hubPath };
}

function cloneFile(file, destination) {
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  if (process.platform === 'darwin') {
    try {
      execFileSync('/bin/cp', ['-c', file, destination], { stdio: 'ignore' });
      return;
    } catch { rmSync(destination, { force: true }); }
  }
  copyFileSync(file, destination);
}

function orphanSidecar(path, files) {
  return /\.sqlite-(wal|shm|journal)$/i.test(path) && !files.has(path.slice(0, path.lastIndexOf('-')));
}

function assertHubClosed(file) {
  // SQLite WAL permits another reader during a write. File replacement must
  // also rule out open readers that could later write to the previous inode.
  const busy = () => writerError('无法确认共享数据库已经关闭，请先退出其他正在使用它的服务。');
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const probe = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; [IO.File]::Open($env:SJ_HUB_FILE,'Open','Read','None').Dispose()"], {
      timeout: 15_000, windowsHide: true, stdio: 'ignore', env: { ...process.env, SJ_HUB_FILE: file },
    });
    if (probe.error || probe.status !== 0) throw busy();
  } else {
    const probe = spawnSync('lsof', ['-nP', '-Fp', '--', file], {
      timeout: 15_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (probe.error || probe.status !== 1 || probe.stdout?.trim() || probe.stderr?.trim()) throw busy();
  }
}

export function assertHubOwnership(paths, { cold = false } = {}) {
  if (!paths.sharedHubDir) return;
  const file = localPath(paths.sharedHubDir, 'hub.sqlite');
  const info = stat(file);
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) throw writerError('共享数据库的位置已改变，请检查数据目录。');
  if (cold) assertHubClosed(file);
  // A cold shared store can still contain data owned by a different profile.
  // Match JarvisRuntime's profile ID, including its canonical database path.
  const daily = localPath(paths.stateDir, 'jarvis-dsh.sqlite');
  const profile = 'profile-' + sha256(JSON.stringify(existsSync(daily) ? realpathSync(daily) : resolve(daily))).slice(0, 32) + '.';
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const table of ['workspace_owners', 'workspace_slot_owners']) {
      if (db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table) &&
          db.prepare(`SELECT 1 FROM ${table} WHERE profile IS NOT ? LIMIT 1`).get(profile)) {
        throw writerError('其他工作区也在使用这份数据库，无法单独恢复当前工作区。');
      }
    }
  } finally { db.close(); }
}

function copyHubDatabase(layout, temp, files, release) {
  const path = layout.hubPath;
  if (!path) return;
  if (!files.has(path)) return { path, present: false };
  const source = join(temp, path), destination = source + '.' + randomUUID() + '.backup';
  // Run SQLite on the hash-checked private group, including a possible WAL,
  // rather than checkpointing or creating sidecars in the live database.
  release.backupDatabase(source, destination);
  chmodSync(destination, 0o600);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    files.delete(path + suffix);
    rmSync(source + suffix, { force: true });
  }
  renameSync(destination, source);
  return { path, present: true, method: 'sqlite-backup' };
}

export function createPrecisionBackup(homePath, backupId, {
  fromReleaseId, paths = resolveRuntimePaths(homePath), isPidAlive, trackedPids, savedWorkspaces = [],
} = {}) {
  const current = resolveRuntimePaths(homePath);
  if (current.externalHubDir && !paths.externalHubDir) paths = { ...paths, externalHubDir: current.externalHubDir };
  if (!sameRuntimePaths(paths, current) || paths.externalHubDir !== current.externalHubDir)
    throw writerError('备份前数据目录已改变，请重新核对启动配置。');
  const { profile } = paths;
  const configured = workspaceDirectories(paths);
  const workspaceDirs = [...new Set([...configured, ...savedWorkspaces])];
  const layout = backupLayout(homePath, paths, workspaceDirs);
  const destination = localPath(homePath, join(SELF_UPDATE_DIR_NAME, 'backups', requireId(backupId)));
  if (stat(destination)) throw problem(409, '这个备份已经存在，请使用新的编号。');
  const temp = destination + '.' + randomUUID() + '.tmp';
  const release = acquireStorageLocks(homePath, paths, { isPidAlive, trackedPids, savedWorkspaces: workspaceDirs });
  try {
    mkdirSync(temp, { recursive: true, mode: 0o700 });
    assertHubOwnership(paths, { cold: true });
    const selected = new Set(layout.list());
    if (layout.hubPath && !!stat(layout.target(layout.hubPath)) !== selected.has(layout.hubPath)) {
      throw new Error('工作区数据库不在备份范围内，已停止更新。');
    }
    for (const path of selected) {
      if (orphanSidecar(path, selected)) throw new Error('缺少与附属文件对应的数据库，已停止备份：' + path);
    }
    const files = [...selected].map(path => {
      const source = layout.target(path), copy = join(temp, path);
      cloneFile(source, copy);
      const size = stat(copy).size, hash = fileHash(copy);
      if (size !== stat(source).size || hash !== fileHash(source)) throw new Error('备份时文件发生变化：' + path);
      return { path, size, sha256: hash };
    });
    const workspaceHub = copyHubDatabase(layout, temp, selected, release);
    const hub = workspaceHub?.present && files.find(row => row.path === workspaceHub.path);
    if (hub) {
      const file = join(temp, hub.path);
      hub.size = stat(file).size;
      hub.sha256 = fileHash(file);
    }
    release.check();
    const copied = resolveRuntimePaths(homePath, temp);
    if (!sameRuntimePaths(paths, copied) || paths.externalHubDir !== copied.externalHubDir) throw new Error('备份时启动配置已改变。');
    if (JSON.stringify(configured) !== JSON.stringify(workspaceDirectories(paths))) {
      throw writerError('备份时组织的工作目录已改变，请检查后重新备份。');
    }
    const saved = new Set(files.map(entry => entry.path));
    const configPresence = Object.fromEntries(managedConfigs.map(name => [name, saved.has(layout.configPath(name))]));
    const runtimePaths = { ...paths };
    delete runtimePaths.restoreHubDir; // applies only to the selected rollback, never to this new backup
    const manifest = { backupId, fromReleaseId, profile, runtimePaths, workspaceDirs, configPresence, backupVersion: 2,
      workspaceHub, createdAt: now(), files: files.filter(row => selected.has(row.path)) };
    const file = join(temp, 'backup-manifest.json');
    writeJsonAtomic(file, manifest);
    writeFileSync(join(temp, 'backup-manifest.sha256'), fileHash(file), { flag: 'wx', flush: true, mode: 0o600 });
    release.assertHeld();
    renameSync(temp, destination);
    return manifest;
  } finally {
    try { rmSync(temp, { recursive: true, force: true }); } finally { release(); }
  }
}

function checkBackupFile(file, entry) {
  const info = stat(file);
  if (!info?.isFile() || info.size !== entry.size || fileHash(file) !== entry.sha256) {
    throw new Error('备份文件校验失败：' + entry.path);
  }
}

function readBackupManifest(homePath, backupId, externalHubDir) {
  const dir = localPath(homePath, join(SELF_UPDATE_DIR_NAME, 'backups', requireId(backupId)));
  const file = localPath(dir, 'backup-manifest.json');
  if (fileHash(file) !== readFileSync(localPath(dir, 'backup-manifest.sha256'), 'utf8').trim()) throw new Error('备份清单校验失败。');
  const manifest = readJson(file);
  if (manifest?.backupId !== backupId || !Array.isArray(manifest.files) || manifest.profile !== profileName(dir)) {
    throw new Error('备份清单与选定的备份不一致。');
  }
  const records = new Set();
  for (const entry of manifest.files) {
    if (typeof entry.path !== 'string' || records.has(entry.path)) throw new Error('备份清单包含无效或重复的路径。');
    records.add(entry.path);
    checkBackupFile(localPath(dir, entry.path), entry);
  }
  for (const path of records) {
    if (orphanSidecar(path, records)) throw new Error('备份中缺少与附属文件对应的数据库：' + path);
  }
  const paths = resolveRuntimePaths(homePath, dir);
  // Early manifests pinned the two store directories, but the profile's
  // workspace was only recorded in the verified copy of cordis.patch.yml.
  if (!manifest.workspaceDirs && manifest.runtimePaths && paths.workspace) {
    manifest.runtimePaths.workspace ??= paths.workspace;
  }
  const legacyBackup = !Object.hasOwn(manifest.runtimePaths ?? {}, 'workspaceHubDir') &&
    !Object.hasOwn(manifest.runtimePaths ?? {}, 'sharedHubDir');
  if (legacyBackup) delete paths.sharedHubDir;
  if (manifest.runtimePaths && !sameRuntimePaths(paths, manifest.runtimePaths, { legacyBackup })) {
    throw new Error('备份数据目录与原配置不一致。');
  }
  manifest.legacyBackup = legacyBackup;
  const home = resolve(homePath);
  const journal = readJson(resolveSelfUpdatePaths(homePath).restoreJournalFile);
  const previous = journal?.backupId === backupId ? journal : {};
  let current;
  try { current = resolveRuntimePaths(homePath); }
  catch { /* The current profile itself may need to be restored. */ }
  // Exclusions can come from the old profile, the one being replaced or an
  // earlier attempt. None may grant access outside a verified profile root.
  const protectedDirs = [externalHubDir, paths.externalHubDir, current?.externalHubDir, manifest.runtimePaths?.externalHubDir,
    previous.workspaceHubDir, ...(previous.workspaceHubDirs ?? [])];
  if (legacyBackup) {
    // Replacing the profile can switch a configured hub back to the environment
    // default. Neither directory belongs to the legacy backup. Keep both on
    // retry, even if the crash occurred after replacing the profile.
    const pinned = previous.workspaceHubDir;
    const hub = pinned && inside(home, pinned) ? pinned : current ? current.workspaceHubDir : paths.workspaceHubDir;
    protectedDirs.push(hub, current?.workspaceHubDir, paths.workspaceHubDir);
    if (hub !== paths.workspaceHubDir) {
      paths.restoreHubDir = paths.workspaceHubDir ?? null;
      if (hub) paths.workspaceHubDir = hub;
      else delete paths.workspaceHubDir;
    }
  }
  manifest.legacyHubDirs = [...new Set(protectedDirs.filter(Boolean))].map(value => {
    const dir = checkedDir(home, value);
    if (!inside(home, dir) && !externalHubInProfile(home, paths, dir)) throw new Error('共享数据目录超出了当前工作区。');
    return dir;
  });
  const layout = backupLayout(homePath, paths, manifest.workspaceDirs, manifest);
  if (manifest.workspaceHub || paths.sharedHubDir || manifest.backupVersion >= 2 && layout.hubPath) {
    const hub = manifest.workspaceHub;
    if (!hub || !layout.hubPath || hub.path !== layout.hubPath || hub.present !== records.has(hub.path) ||
        (hub.present && hub.method !== 'sqlite-backup') ||
        ['-wal', '-shm', '-journal'].some(suffix => records.has(layout.hubPath + suffix))) {
      throw new Error('工作区数据库与备份清单不一致，请重新检查 hub.sqlite。');
    }
  }
  if (manifest.configPresence && managedConfigs.some(name =>
    manifest.configPresence[name] !== records.has(layout.configPath(name)))) {
    throw new Error('备份中的组织配置记录与文件清单不一致。');
  }
  const targets = manifest.files.map(entry => layout.target(entry.path)).filter(Boolean);
  if (new Set(targets).size !== targets.length) throw new Error('备份清单中有多个文件指向同一恢复位置。');
  manifest.runtimePaths = paths;
  return manifest;
}

// SQLite can write read marks into a WAL index even on a read-only connection.
// Check one private database group at a time and leave the backup byte-for-byte intact.
function checkBackupDatabases(dir, manifest) {
  const records = new Map(manifest.files.map(entry => [entry.path, entry]));
  for (const path of records.keys()) {
    if (!/\.sqlite$/i.test(path)) continue;
    const temp = mkdtempSync(join(tmpdir(), 'superjarvis-backup-check-'));
    try {
      const target = name => join(temp, basename(name));
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const entry = records.get(path + suffix);
        if (!entry) continue;
        const copy = target(entry.path);
        cloneFile(localPath(dir, entry.path), copy);
        chmodSync(copy, 0o600);
        checkBackupFile(copy, entry);
      }
      checkDatabases({ target }, [path], { preflight: true });
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
}

export function verifyPrecisionBackup(homePath, backupId) {
  const manifest = readBackupManifest(homePath, backupId);
  checkBackupDatabases(join(resolveSelfUpdatePaths(homePath).backupsDir, backupId), manifest);
  return manifest;
}

function checkDatabases(layout, files, { preflight = false } = {}) {
  for (const path of files) {
    if (!/\.sqlite$/i.test(path)) continue;
    let db;
    try {
      db = new DatabaseSync(layout.target(path), { readOnly: true });
      const rows = db.prepare('PRAGMA quick_check;').all();
      if (!rows.length || rows.some(row => row.quick_check !== 'ok')) throw new Error('数据库结构损坏');
    } catch (error) {
      const message = '数据库检查失败，已停止恢复。请检查 ' + path + '。' + error.message;
      throw preflight ? problem(409, message) : writerError(message);
    } finally { db?.close(); }
  }
}

// Identify records by schema, not by the filename of a particular installation.
// Confirmations, revocations and recovery evidence can change without a new turn.
const protectedHistory = new Map([
  // Daily conversations, matters and the evidence behind the user's choices.
  ['external_operations', '外部操作'], ['turns', '对话'], ['conversations', '对话'],
  ['session_binding', '对话'], ['session_switches', '对话'],
  ['release_approvals', '发布确认'], ['work_control_outbox', '事项操作及发布确认'], ['matter_authorizations', '授权'],
  ['autonomy_grants', '授权'], ['autonomy_charges', '授权'], ['autonomy_pending', '授权'],
  ['settings', '项目和事项等设置'], ['work_lineage', '项目和事项'], ['work_matter_links', '项目和事项'],
  ['matter_decisions_projection', '事项决定'], ['worker_decision_events', '事项决定'], ['matter_decision_issues', '事项决定'],
  ['matter_constraints', '原件和修改要求'], ['material_dispatches', '原件和修改要求'],
  ['material_rule_replacements', '原件和修改要求'],
  ['material_turn_blocks', '原件和修改要求'], ['material_turn_joins', '原件和修改要求'],
  ['material_turn_cursors', '原件和修改要求'], ['matter_attestation_key', '原件和修改要求'],
  ['material_reuse_proofs', '原件授权'], ['global_credentials', '账号授权'],

  // The shared workspace holds the other half of material and repository access.
  ['artifact_versions', '原件和成果'], ['material_grants', '原件授权'], ['material_constraint_bindings', '原件授权'],
  ['material_work_bindings', '原件授权'], ['material_bound_projects', '原件授权'], ['material_copy_checkpoints', '原件复制'],
  ['project_assets', '项目资料'], ['work_scopes', '项目和事项'], ['revisions', '项目成果'],
  ['work_repo_grants', '仓库授权'], ['ticket_birth_grants', '仓库授权'], ['org_repo_policies', '仓库授权'],
  ['credential_profiles', '账号授权'], ['project_repositories', '项目仓库'], ['workspace_registry_defaults', '项目仓库'],
  ['workspace_owners', '工作区归属'], ['workspace_slot_owners', '工作区归属'], ['workspace_sources', '工作区来源'],
  ['workspace_changes', '工作区修改'], ['workspace_operations', '工作区操作'], ['workspace_recovery', '工作区恢复'],
  ['workspace_order_attestations', '工作区授权'], ['hub_operations', '工作区操作'], ['interrupted_operations', '工作区操作'],
  ['workspace_code_handoffs', '代码交接'], ['workspace_finalizations', '项目成果'], ['candidate_publication', '项目成果'],
  ['ticket_workspaces', '工作目录'], ['ticket_slot_links', '工作目录'], ['ticket_suspend_journal', '任务暂停'],
  ['slot_leases', '工作目录恢复'], ['slot_checkpoints', '工作目录恢复'],
  ['slot_checkpoint_intents', '工作目录恢复'], ['slot_file_baselines', '工作目录恢复'],
  ['workspace_reclaims', '工作目录清理'], ['trash_queue', '工作目录清理'],
  ['trash_frozen_modes', '工作目录清理'], ['trash_sink_entries', '工作目录清理'],
  ['github_notification_subscribers', '仓库通知'], ['github_subscription_cursors', '仓库通知'],
  ['github_notification_events', '仓库通知'], ['github_org_notifications', '仓库通知'],

  // Organization and department journals prevent duplicate commands, replies
  // and deliveries, including when the corresponding user turn is unchanged.
  ['operations', '交办'], ['retired_matter_controls', '事项操作'], ['root_project_delegations', '项目交办'],
  ['research_requests', '调研请求'], ['research_sources', '调研资料'], ['works', '交办'],
  ['offline_source_exports', '交接资料'], ['pending_work_refs', '交办'], ['questions', '待确认问题'],
  ['artifacts', '任务成果'], ['artifact_snapshots', '任务成果'], ['predecessors', '任务衔接'],
  ['bridge_state', '对话衔接'], ['metadata', '对话衔接'], ['sessions', '对话'],
  ['cancelled_autonomy', '授权'], ['commands', '交办'], ['worker_stop_intents', '任务停止'],
  ['work_links', '交办'], ['targets', '交办'], ['events', '对话和任务进展'],
  ['event_delivery_state', '消息发送'], ['held_failures', '消息发送'], ['source_messages', '消息来源'],
  ['deliveries', '消息发送'], ['github_draft_reads', '仓库操作'],
  ['trigger', '任务来源'], ['trigger_thread', '任务来源'], ['disposition', '任务处理'],
  ['thread', '对话'], ['ticket', '任务'], ['decision', '事项决定'], ['outbox', '消息发送'],
  ['effect', '任务操作'], ['kv', '任务和授权'], ['team_provisions', '部门创建'],
  ['launch_revisions', '任务执行权限'], ['supply_attempts', '补交资料'], ['stops', '任务停止'],
  ['attempts_v1', '仓库操作'], ['shell_attempts_v1', '命令执行'],

  // The model test service keeps revocations in the daily store and the
  // authorization, charge and cleanup records in a separate project ledger.
  ['model_test_revocations', '模型测试授权'], ['grant_history', '模型测试授权'], ['audit', '模型测试授权'],
  ['projects', '模型测试授权'], ['connections', '模型测试授权'], ['cleanup', '模型测试授权'],
  ['jobs', '模型测试'], ['calls', '模型测试用量'],
]);

// A startup heartbeat, a rebuilt search index or a diagnostic log entry is
// not a new user decision. In mixed tables compare only the relevant rows.
const historyFilters = new Map([
  ['settings', ['id', "id IN ('projects-matters','context-tags','dsh-session','dsh-tools','dsh-prompts','dsh-model','model')"]],
  ['kv', ['key', "key <> 'schema' AND key NOT GLOB 'source-labels:*' AND key NOT GLOB 'process-department:readiness:*'"]],
  ['metadata', ['key', "key = 'identity' OR key GLOB 'switch:*' OR key GLOB 'closed-question:*'"]],
  ['bridge_state', ['key', "key = 'legacy_seen'"]],
  ['slot_leases', ['status', "status = 'recovery-required'"]],
  ['hub_operations', ['kind', "kind IN ('land','writeback','undo')"]],
  ['events', ['seq', 'NOT native_startup_event(seq, value)']],
]);

function historyConflict(name) {
  return Object.assign(problem(409, `备份后的${protectedHistory.get(name)}记录已变化，已停止恢复并保留当前数据。请先核对记录。`),
    { code: 'SELF_UPDATE_NEWER_RECORDS' });
}

function historyColumns(db, schema, name) {
  return new Map(db.prepare(`PRAGMA ${schema}.table_info("${name}")`).all().map(column => [column.name, column]));
}

function historyDefault(name, column, bindings) {
  if (column.dflt_value == null) return 'NULL';
  // PRAGMA returns SQL, not a value. Let SQLite apply the original column
  // affinity to a pre-existing row, isolated from both history databases.
  const probe = new DatabaseSync(':memory:');
  try {
    probe.exec('CREATE TABLE sample(id); INSERT INTO sample VALUES (1)');
    probe.prepare(`ALTER TABLE sample ADD COLUMN v "${column.type.replaceAll('"', '""')}" DEFAULT ${column.dflt_value}`).run();
    const read = probe.prepare('SELECT v FROM sample');
    read.setReadBigInts(true);
    const parameter = '$default' + Object.keys(bindings).length;
    bindings[parameter] = read.get().v;
    return parameter;
  } catch {
    // A default that cannot be added to existing rows is not evidence of
    // a deterministic startup migration.
    throw historyConflict(name);
  } finally { probe.close(); }
}

function materialHistoryJoin(db, fields, values) {
  // Reconstruct startup solely from the backup. The live values must remain
  // exactly as found, including a sequence or text reset after startup.
  if (!values.has('turn_seq') || !values.has('raw_text') ||
      !fields.has('user_message_id') || !fields.has('conversation_id')) return '';
  const turns = historyColumns(db, 'saved', 'turns');
  let join = '';
  if (['id', 'seq', 'value'].every(field => turns.has(field))) {
    const seq = values.get('turn_seq'), text = values.get('raw_text');
    // Store updates both fields together when either is empty. Preserve
    // complete rows and the original defaults when no user turn matches.
    const fill = (original, source) =>
      `CASE WHEN ${seq}=0 OR ${text}='' THEN coalesce(${source}, ${original}) ELSE ${original} END`;
    values.set('turn_seq', fill(seq, 't.seq'));
    values.set('raw_text', fill(text, "json_extract(t.value,'$.user')"));
    join = ` LEFT JOIN saved.turns AS t ON t.id=j.user_message_id
      AND json_extract(t.value,'$.conversationId')=j.conversation_id
      AND json_extract(t.value,'$.source')='user' AND json_type(t.value,'$.user')='text'`;
  }
  // After chat cleanup Store.recoverMaterialWording uses the first occurrence
  // of each still-active requirement, in its original order.
  const rules = historyColumns(db, 'saved', 'matter_constraints');
  if (fields.has('matter_id') && fields.has('matter_created_at') &&
      ['matter_id', 'created_at', 'value'].every(field => rules.has(field))) {
    const text = values.get('raw_text');
    const active = rules.has('superseded_by_message_id') ? 'AND c.superseded_by_message_id IS NULL' : '';
    values.set('raw_text', `CASE WHEN ${text}='' THEN coalesce((
      SELECT group_concat(wording, '。' ORDER BY first_row) FROM (
        SELECT json_extract(c.value,'$.value') AS wording, min(c.rowid) AS first_row
        FROM saved.matter_constraints AS c
        WHERE c.matter_id=j.matter_id AND c.created_at=j.matter_created_at ${active}
          AND json_extract(c.value,'$.userMessageId')=j.user_message_id
        GROUP BY wording HAVING wording NOT IN ('', 0)
      )), '') ELSE ${text} END`);
  }
  return join;
}

const replayTables = new Set(['material_rule_replacements', 'work_matter_links', 'matter_decisions_projection', 'worker_decision_events']);
const attestationDependents = [
  'matter_constraints', 'material_dispatches', 'material_rule_replacements',
  'material_turn_blocks', 'material_turn_joins', 'material_turn_cursors',
  'material_reuse_proofs', 'matter_authorizations', 'autonomy_grants',
  'autonomy_charges', 'autonomy_pending', 'work_control_outbox', 'release_approvals',
];

function skipJsonWs(raw, index) {
  let i = index;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break;
    i += 1;
  }
  return i;
}

function readJsonStringToken(raw, start) {
  if (raw.charCodeAt(start) !== 34) return null;
  let i = start + 1;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 92) {
      i += 2;
      continue;
    }
    if (code === 34) {
      return { value: JSON.parse(raw.slice(start, i + 1)), end: i + 1 };
    }
    i += 1;
  }
  return null;
}

function skipJsonValue(raw, start) {
  const i = skipJsonWs(raw, start);
  if (i >= raw.length) return -1;
  const code = raw.charCodeAt(i);
  if (code === 34) {
    let j = i + 1;
    while (j < raw.length) {
      const ch = raw.charCodeAt(j);
      if (ch === 92) {
        j += 2;
        continue;
      }
      if (ch === 34) return j + 1;
      j += 1;
    }
    return -1;
  }
  if (code === 123 || code === 91) {
    let j = i;
    let depth = 0;
    while (j < raw.length) {
      const ch = raw.charCodeAt(j);
      if (ch === 34) {
        j += 1;
        while (j < raw.length) {
          const inner = raw.charCodeAt(j);
          if (inner === 92) {
            j += 2;
            continue;
          }
          if (inner === 34) break;
          j += 1;
        }
        if (j >= raw.length) return -1;
        j += 1;
        continue;
      }
      if (ch === 123 || ch === 91) depth += 1;
      else if (ch === 125 || ch === 93) {
        depth -= 1;
        if (depth === 0) return j + 1;
        if (depth < 0) return -1;
      }
      j += 1;
    }
    return -1;
  }
  let j = i;
  while (j < raw.length) {
    const ch = raw.charCodeAt(j);
    if (ch === 44 || ch === 125 || ch === 93 || ch === 32 || ch === 9 || ch === 10 || ch === 13) break;
    j += 1;
  }
  return j > i ? j : -1;
}

function hasUniqueTopLevelKeys(raw, start = 0) {
  let i = skipJsonWs(raw, start);
  if (raw.charCodeAt(i) !== 123) return null;
  i = skipJsonWs(raw, i + 1);
  const seen = new Set();
  const ranges = new Map();
  if (raw.charCodeAt(i) === 125) return { ranges, end: i + 1 };
  while (i < raw.length) {
    const keyToken = readJsonStringToken(raw, i);
    if (!keyToken || seen.has(keyToken.value)) return null;
    seen.add(keyToken.value);
    i = skipJsonWs(raw, keyToken.end);
    if (raw.charCodeAt(i) !== 58) return null;
    const valStart = skipJsonWs(raw, i + 1);
    ranges.set(keyToken.value, valStart);
    const valEnd = skipJsonValue(raw, valStart);
    if (valEnd < 0) return null;
    i = skipJsonWs(raw, valEnd);
    const sep = raw.charCodeAt(i);
    if (sep === 44) {
      i = skipJsonWs(raw, i + 1);
      continue;
    }
    if (sep === 125) return { ranges, end: i + 1 };
    return null;
  }
  return null;
}

function nativeStartupEvent(seq, raw) {
  if (!(typeof seq === 'number' ? Number.isInteger(seq) : typeof seq === 'bigint') || typeof raw !== 'string') return 0;
  try {
    // Reject duplicate JSON object keys (including \uXXXX escapes) on the root envelope
    // and direct event object without scanning inside restored.events[] payloads or strings.
    const root = hasUniqueTopLevelKeys(raw);
    if (!root) return 0;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
    if (typeof parsed.sessionId !== 'string' || !parsed.sessionId) return 0;
    if (parsed.kind === 'restored') return Array.isArray(parsed.events) ? 1 : 0;
    if (parsed.kind !== 'event') return 0;
    const eventPos = root.ranges.get('event');
    if (eventPos === undefined || !hasUniqueTopLevelKeys(raw, eventPos)) return 0;
    return parsed.event?.type === 'session/title' ? 1 : 0;
  } catch {
    return 0;
  }
}

const isNativeEvents = fields => fields.has('seq') && fields.has('value') && !fields.has('id') && !fields.has('semantic_key');

function verifyNativeTransportCursor(db, live, saved, context) {
  try {
    if (!context?.file) return false;
    const validKvFields = fields => fields.size === 2 && fields.has('key') && fields.has('value');
    if (!validKvFields(live.fields) || (saved.fields.size > 0 && !validKvFields(saved.fields))) return false;
    const [, kvPredicate] = historyFilters.get('kv') ?? [];
    if (!kvPredicate) return false;
    const nonCursorPred = `${kvPredicate} AND (typeof("key") != 'text' OR "key" NOT GLOB 'native-transport:events:*')`;
    if (saved.fields.size === 0) {
      if (db.prepare(`SELECT 1 FROM main."kv" WHERE ${nonCursorPred} LIMIT 1`).get()) return false;
    } else {
      const otherChanged = db.prepare(`
        WITH current_other AS (
          SELECT typeof("key") AS kt, "key" COLLATE BINARY AS k, typeof("value") AS vt, "value" COLLATE BINARY AS v, count(*) AS c
          FROM main."kv" WHERE ${nonCursorPred} GROUP BY kt, k, vt, v
        ), saved_other AS (
          SELECT typeof("key") AS kt, "key" COLLATE BINARY AS k, typeof("value") AS vt, "value" COLLATE BINARY AS v, count(*) AS c
          FROM saved."kv" WHERE ${nonCursorPred} GROUP BY kt, k, vt, v
        )
        SELECT EXISTS(SELECT * FROM current_other EXCEPT SELECT * FROM saved_other)
            OR EXISTS(SELECT * FROM saved_other EXCEPT SELECT * FROM current_other) AS changed`).get().changed;
      if (otherChanged) return false;
    }
    const cursorSql = `SELECT "key" AS key, typeof("value") AS vt, "value" AS value
      FROM %SCHEMA%."kv" WHERE typeof("key") = 'text' AND "key" GLOB 'native-transport:events:*'`;
    const liveRows = db.prepare(cursorSql.replace('%SCHEMA%', 'main')).all();
    const savedRows = saved.fields.size > 0 ? db.prepare(cursorSql.replace('%SCHEMA%', 'saved')).all() : [];
    if (liveRows.length !== 1 || savedRows.length > 1) return false;
    const cursorKey = liveRows[0].key;
    if (!/^native-transport:events:[^\s/\\]+$/.test(cursorKey)) return false;
    if (savedRows.length === 1 && savedRows[0].key !== cursorKey) return false;

    const parseCursor = row => {
      if (!row) return 0;
      if (row.vt !== 'text' && row.vt !== 'integer') return null;
      const raw = String(row.value);
      if (!/^(?:0|[1-9]\d*)$/.test(raw)) return null;
      const parsed = Number(raw);
      return Number.isSafeInteger(parsed) ? parsed : null;
    };
    const liveCursor = parseCursor(liveRows[0]);
    const savedCursor = parseCursor(savedRows[0]);
    if (liveCursor === null || savedCursor === null || liveCursor <= savedCursor) return false;

    const sibling = join(dirname(context.file), 'native-host.sqlite');
    if (sibling === context.file) return false;
    const sibInfo = stat(sibling);
    if (!sibInfo?.isFile() || sibInfo.size < 512 || !context.live.has(sibling)) return false;
    if (!context.saved.has(sibling)) {
      if (savedCursor !== 0 || ['-wal', '-journal'].some(suffix => context.saved.has(sibling + suffix))) return false;
    }

    const temp = mkdtempSync(join(tmpdir(), 'superjarvis-cursor-check-'));
    let sibDb;
    try {
      const sibCurrent = join(temp, 'live.sqlite'), sibSnapshot = join(temp, 'saved.sqlite');
      const suffixes = ['', '-wal', '-journal'];
      for (const suffix of suffixes) {
        if (context.live.has(sibling + suffix)) cloneFile(sibling + suffix, sibCurrent + suffix);
      }
      sibDb = new DatabaseSync(sibCurrent);
      for (const suffix of suffixes) {
        const sibSavedFile = context.saved.get(sibling + suffix);
        if (!sibSavedFile) continue;
        cloneFile(localPath(context.dir, sibSavedFile.path), sibSnapshot + suffix);
        checkBackupFile(sibSnapshot + suffix, sibSavedFile);
      }
      sibDb.prepare('ATTACH DATABASE ? AS saved').run(context.saved.has(sibling) ? sibSnapshot : ':memory:');
      sibDb.exec('PRAGMA query_only = ON');
      sibDb.function('native_startup_event', { deterministic: true }, nativeStartupEvent);

      const sibLiveFields = historyColumns(sibDb, 'main', 'events');
      const sibSavedFields = historyColumns(sibDb, 'saved', 'events');
      if (!isNativeEvents(sibLiveFields) || (sibSavedFields.size > 0 && !isNativeEvents(sibSavedFields))) return false;
      if (context.saved.has(sibling) && !sibSavedFields.size && savedCursor > 0) return false;
      if (sibSavedFields.size > 0 && sibDb.prepare("SELECT 1 FROM saved.\"events\" WHERE typeof(seq) != 'integer' OR seq > ? LIMIT 1").get(savedCursor)) {
        return false;
      }
      if (sibDb.prepare("SELECT 1 FROM main.\"events\" WHERE typeof(seq) != 'integer' LIMIT 1").get()) return false;
      const stats = sibDb.prepare(`
        SELECT count(*) AS total, sum(CASE WHEN native_startup_event(seq, value) = 1 THEN 1 ELSE 0 END) AS startup_count
        FROM main."events" WHERE typeof(seq) = 'integer' AND seq > ? AND seq <= ?`).get(savedCursor, liveCursor);
      return stats?.total === liveCursor - savedCursor && stats?.startup_count === stats.total;
    } finally {
      try { sibDb?.close(); } finally { rmSync(temp, { recursive: true, force: true }); }
    }
  } catch {
    return false;
  }
}

function attachStoreReplay(db, snapshot, triggerTable) {
  // Reuse Store's exact normalization, link/decision backfill, and replacement
  // matching on a private scratch copy isolated from both backup and live DBs.
  try {
    const hasSettings = ['id', 'revision', 'value'].every(column => historyColumns(db, 'saved', 'settings').has(column));
    const hasReplacements = historyColumns(db, 'saved', 'material_turn_blocks').has('resolved_by_message_id') &&
      historyColumns(db, 'saved', 'matter_constraints').size > 0 &&
      !!db.prepare('SELECT 1 FROM saved.material_turn_blocks WHERE resolved_by_message_id IS NOT NULL LIMIT 1').get();
    if (!hasSettings && !hasReplacements) return false;

    const replay = join(dirname(snapshot), 'store-replay.sqlite');
    const seed = new DatabaseSync(replay);
    try {
      seed.prepare('ATTACH DATABASE ? AS source').run(snapshot);
      if (hasSettings) {
        seed.exec(`CREATE TABLE settings (id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, value TEXT NOT NULL);
          INSERT INTO settings(id, revision, value) SELECT id, revision, value FROM source.settings;`);
      }
      if (hasReplacements) {
        seed.exec(`CREATE TABLE matter_constraints AS SELECT * FROM source.matter_constraints;
          CREATE TABLE material_turn_blocks AS SELECT * FROM source.material_turn_blocks;`);
      }
    } finally { seed.close(); }
    const { Store } = createRequire(import.meta.url)('../store.mjs');
    new Store(replay).close();
    db.prepare('ATTACH DATABASE ? AS replay').run(replay);
    return true;
  } catch {
    throw historyConflict(triggerTable);
  }
}

function checkHistoryRows(db, snapshot, context) {
  db.function('native_startup_event', { deterministic: true }, nativeStartupEvent);
  const tables = db.prepare(`SELECT lower(name) AS name FROM main.sqlite_schema WHERE type='table'
    UNION SELECT lower(name) FROM saved.sqlite_schema WHERE type='table'`).all();
  let replayed;
  for (const { name } of tables) {
    if (!protectedHistory.has(name)) continue;
    const [key, predicate] = historyFilters.get(name) ?? [];
    const filterApplies = (schemaFields, otherFields, projected = true) => {
      if (!key || (!schemaFields.has(key) && (!projected || otherFields?.get(key)?.dflt_value == null))) return false;
      if (name !== 'events') return true;
      return isNativeEvents(schemaFields) && (!otherFields?.size || isNativeEvents(otherFields));
    };
    const inspect = (schema, fields, otherFields) => {
      const filter = filterApplies(fields, otherFields, false) ? ' WHERE ' + predicate : '';
      const from = `FROM ${schema}."${name}" AS j`;
      const populated = fields.size > 0 && !!db.prepare('SELECT 1 ' + from + filter + ' LIMIT 1').get();
      return { fields, from, populated };
    };
    const liveFields = historyColumns(db, 'main', name);
    const savedFields = historyColumns(db, 'saved', name);
    const live = inspect('main', liveFields, savedFields);
    let saved = inspect('saved', savedFields, liveFields);
    if (name === 'matter_attestation_key' && !saved.fields.size) {
      let stats, hasDeps;
      try {
        stats = live.fields.has('id') && live.fields.has('value')
          ? db.prepare("SELECT count(*) AS count, sum(CASE WHEN typeof(id) = 'integer' AND id = 1 AND typeof(value) = 'blob' AND length(value) = 32 THEN 1 ELSE 0 END) AS valid FROM main.matter_attestation_key").get()
          : null;
        hasDeps = attestationDependents.some(dep =>
          historyColumns(db, 'main', dep).size > 0 && !!db.prepare(`SELECT 1 FROM main."${dep}" LIMIT 1`).get());
      } catch { throw historyConflict(name); }
      if (stats && (!stats.count || (stats.count === 1 && stats.valid === 1)) && !hasDeps) continue;
      throw historyConflict(name);
    }
    // Store only backfills on first creation. Compare even an empty live
    // table against that result so deleting every backfilled row is detected.
    if (replayTables.has(name) && !saved.fields.size && (replayed ??= attachStoreReplay(db, snapshot, name))) {
      saved = inspect('replay', historyColumns(db, 'replay', name), liveFields);
    }
    if (!live.populated && !saved.populated) continue;
    if (!live.fields.size || !saved.fields.size) {
      if (name === 'kv' && live.fields.size > 0 && !saved.fields.size && verifyNativeTransportCursor(db, live, saved, context)) continue;
      throw historyConflict(name);
    }
    const fields = [...new Set([...live.fields.keys(), ...saved.fields.keys()])];
    const quote = field => '"' + field.replaceAll('"', '""') + '"';
    const projection = fields.map(quote).map(value => `typeof(${value}), ${value} COLLATE BINARY`).join(', ');
    const rows = ({ from, fields: available }, other, bindings, backfill = false) => {
      const values = new Map(fields.map(field => [field, available.has(field)
        ? 'j.' + quote(field) : historyDefault(name, other.fields.get(field), bindings)]));
      if (backfill) from += materialHistoryJoin(db, available, values);
      const columns = fields.map(field => `${values.get(field)} AS ${quote(field)}`).join(', ');
      // Apply a newly introduced filter column (e.g. slot_leases.status)
      // after projecting its default. Keep all rows if the key is unknown.
      const filter = filterApplies(available, other.fields) ? ' WHERE ' + predicate : '';
      return `SELECT ${projection}, count(*) FROM (SELECT ${columns} ${from})${filter} GROUP BY ${projection}`;
    };
    // Compare canonical multisets in SQLite. Both additions and deletions
    // matter, even when the only other rows in the database are unchanged.
    const changed = backfill => {
      const bindings = {};
      return db.prepare(`
        WITH current_rows AS (${rows(live, saved, bindings)}), saved_rows AS (${rows(saved, live, bindings, backfill)})
        SELECT EXISTS(SELECT * FROM current_rows EXCEPT SELECT * FROM saved_rows)
            OR EXISTS(SELECT * FROM saved_rows EXCEPT SELECT * FROM current_rows) AS changed`).get(bindings).changed;
    };
    // A startup transaction either ran for the whole table or never ran.
    // Adding either column proves it ran, so defaults alone cannot suffice.
    const material = name === 'material_turn_joins' && live.fields.has('turn_seq') && live.fields.has('raw_text');
    const added = material && (!saved.fields.has('turn_seq') || !saved.fields.has('raw_text'));
    if (!added && !changed(false)) continue;
    if (name === 'kv' && verifyNativeTransportCursor(db, live, saved, context)) continue;
    if (!material || changed(true)) throw historyConflict(name);
  }
}

function checkLiveHistory(layout, manifest, dir, journal) {
  const saved = new Map(manifest.files.map(entry => [layout.target(entry.path), entry]));
  const live = new Set(layout.list().filter(database).map(layout.target));
  const retry = journal?.status === 'restoring' && journal.backupId === manifest.backupId;
  const checkedMains = {};
  for (const file of new Set([...live, ...saved.keys()].map(path => path.replace(/-(?:wal|journal)$/i, '')))) {
    // Identify stores by their tables, including custom names and newly
    // created databases that would otherwise be unlinked as stray files.
    if (!/\.sqlite$/i.test(file)) continue;
    const info = stat(file);
    // A non-database placeholder smaller than one SQLite page has no rows.
    // A torn SQLite header or a detached WAL needs a separate recovery.
    if (!info || info.size < 512) {
      const header = Buffer.from('SQLite format 3\0');
      const truncated = info && (info.size === 0 ? saved.get(file)?.size > 0 :
        readFileSync(file).subarray(0, header.length).equals(header.subarray(0, info.size)));
      if (truncated || ['-wal', '-journal'].some(suffix => stat(file + suffix)?.size >= 32)) {
        throw problem(409, '数据库文件不完整，无法核对新记录。已停止恢复，请先检查数据。');
      }
      if (!saved.has(file)) continue;
    }
    const entry = saved.get(file);
    const wal = file + '-wal';
    if (entry && info && (live.has(wal) || saved.has(wal) || retry && journal.checkedMains?.[entry.path])) {
      // A crash between removing a WAL and replacing its main file can
      // expose a stale version of an already checked row. Only resume on
      // the exact checked main or the verified backup main, without any
      // new WAL. A journal alone must never authorize losing a later write.
      const hash = checkedMains[entry.path] = fileHash(file);
      if (retry && !live.has(wal) && !live.has(file + '-journal') &&
          (journal.checkedMains?.[entry.path] === hash || saved.has(wal) && entry.sha256 === hash)) continue;
    }
    const temp = mkdtempSync(join(tmpdir(), 'superjarvis-restore-check-'));
    let db;
    try {
      // Do not checkpoint a live WAL or even update read marks in the
      // verified backup. Rebuild the indexes on private copies instead.
      const current = join(temp, 'live.sqlite'), snapshot = join(temp, 'saved.sqlite');
      const suffixes = ['', '-wal', '-journal'];
      for (const suffix of suffixes) {
        if (info?.size >= 512 && live.has(file + suffix)) cloneFile(file + suffix, current + suffix);
      }
      db = new DatabaseSync(current);
      for (const suffix of suffixes) {
        const savedFile = saved.get(file + suffix);
        if (!savedFile) continue;
        cloneFile(localPath(dir, savedFile.path), snapshot + suffix);
        checkBackupFile(snapshot + suffix, savedFile);
      }
      db.prepare('ATTACH DATABASE ? AS saved').run(saved.has(file) ? snapshot : ':memory:');
      db.exec('PRAGMA query_only = ON');
      checkHistoryRows(db, snapshot, { file, live, saved, dir });
    } finally {
      try { db?.close(); } finally { rmSync(temp, { recursive: true, force: true }); }
    }
  }
  return checkedMains;
}

// Hold the same directory writer locks for the decision and the switch.
// Recheck under a fresh lock after the final writer drain before restoring.
export function switchWithBackupCheck(homePath, backupId, options, switchRelease) {
  return withCheckedRestore(homePath, backupId, options, () => switchRelease());
}

export function restorePrecisionBackup(homePath, backupId, options = {}) {
  return withCheckedRestore(homePath, backupId, options, restoreFiles);
}

function withCheckedRestore(homePath, backupId, { paths, isPidAlive, trackedPids, savedWorkspaces = [] }, proceed) {
  const manifest = readBackupManifest(homePath, backupId, paths?.externalHubDir);
  const { backupsDir, restoreJournalFile } = resolveSelfUpdatePaths(homePath);
  const dir = join(backupsDir, backupId);
  paths ??= manifest.runtimePaths;
  if (manifest.legacyBackup && !paths.workspaceHubDir && manifest.runtimePaths.workspaceHubDir) {
    paths = { ...paths, workspaceHubDir: manifest.runtimePaths.workspaceHubDir };
  }
  if (!sameRuntimePaths(paths, manifest.runtimePaths, manifest)) throw writerError('备份与当前工作区的数据目录不一致，已停止恢复。');
  // The candidate's organization config can already have been removed on
  // retry. Keep its exclusions until every database has passed verification.
  const workspaceDirs = [...new Set([...workspaceDirectories(paths), ...savedWorkspaces,
    ...(manifest.workspaceDirs ?? []), ...(readJson(restoreJournalFile)?.workspaceDirs ?? [])])];
  const layout = backupLayout(homePath, paths, workspaceDirs, manifest);
  manifest.files = manifest.files.filter(entry => layout.target(entry.path) !== null);
  const config = manifest.files.find(entry => entry.path === layout.configPath('system-config.json'));
  const release = acquireStorageLocks(homePath, paths, {
    savedConfig: config && readJson(localPath(dir, config.path)),
    isPidAlive, trackedPids, savedWorkspaces: workspaceDirs, targets: manifest.files.map(entry => layout.target(entry.path)),
  });
  let pending = false;
  try {
    checkBackupDatabases(dir, manifest);
    if (layout.hubPath) assertHubOwnership(paths, { cold: true });
    const checkedMains = checkLiveHistory(layout, manifest, dir, readJson(restoreJournalFile));
    release.check();
    const result = proceed({ manifest, layout, dir, workspaceDirs, restoreJournalFile, release, checkedMains,
      checkHub: () => { if (layout.hubPath) assertHubOwnership(paths, { cold: true }); },
      workspaceHubDir: manifest.legacyBackup ? paths.workspaceHubDir : undefined });
    if (!result?.then) return result;
    // An asynchronous switch must keep the same lock through its last write.
    pending = true;
    return Promise.resolve(result).finally(release);
  } finally { if (!pending) release(); }
}

function restoreFiles({ manifest, layout, dir, workspaceDirs, workspaceHubDir, restoreJournalFile, release, checkHub, checkedMains }) {
  const { backupId } = manifest;
  const saved = new Set(manifest.files.map(entry => entry.path));
  const savedTargets = new Set(manifest.files.map(entry => layout.target(entry.path)));
  const stray = layout.list().filter(database).map(layout.target).filter(file => !savedTargets.has(file));
  // Older manifests do not establish that a missing config was absent.
  for (const name of managedConfigs) {
    if (manifest.configPresence?.[name] !== false) continue;
    const file = layout.target(layout.configPath(name));
    if (!file) continue;
    if (stat(file) && !stat(file).isFile()) throw new Error('无法安全清理新版本创建的配置文件：' + name);
    if (stat(file)) stray.push(file);
  }
  const pending = [];
  try {
    writeJsonAtomic(restoreJournalFile, { backupId, startedAt: now(), status: 'restoring', workspaceDirs,
      workspaceHubDir, workspaceHubDirs: manifest.legacyHubDirs, checkedMains });
    // Prepare and validate every replacement before removing even one WAL.
    for (const entry of manifest.files) {
      const target = layout.target(entry.path);
      if (stat(target) && !stat(target).isFile()) throw new Error('恢复位置不是普通文件：' + entry.path);
      const temp = target + '.' + randomUUID() + '.tmp';
      pending.push({ entry, target, temp });
      cloneFile(join(dir, entry.path), temp);
      checkBackupFile(temp, entry);
    }
    const sidecars = pending.filter(item => /\.sqlite$/i.test(item.target))
      .flatMap(({ entry }) => ['-wal', '-shm'].map(suffix => entry.path + suffix));
    for (const path of sidecars) {
      const file = layout.target(path);
      const existing = stat(file);
      if (existing && !existing.isFile()) throw new Error('无法安全清理旧数据库文件：' + file);
    }
    checkHub();
    release.check();
    for (const file of new Set([...sidecars.map(layout.target), ...stray])) rmSync(file, { force: true });
    for (const { temp, target, entry } of pending) {
      renameSync(temp, target);
      checkBackupFile(target, entry);
    }
    checkDatabases(layout, saved);
    // Even a read-only SQLite connection may create a WAL index or update its
    // read marks. Close every reader, then put the saved sidecars back exactly.
    release.check();
    for (const path of sidecars) {
      if (!saved.has(path)) rmSync(layout.target(path), { force: true });
    }
    for (const { entry, target, temp } of pending) {
      if (!entry.path.endsWith('.sqlite-shm') || (stat(target) && fileHash(target) === entry.sha256)) continue;
      cloneFile(join(dir, entry.path), temp);
      checkBackupFile(temp, entry);
      renameSync(temp, target);
    }
    if (stray.some(file => stat(file))) throw new Error('仍有新版本创建的数据库或配置文件，请检查后再恢复。');
    release.assertHeld();
    unlinkSync(restoreJournalFile);
    return manifest;
  } finally {
    for (const { temp } of pending) rmSync(temp, { force: true });
  }
}

function replaceLink(link, target) {
  const temp = link + '.' + randomUUID() + '.tmp';
  try {
    symlinkSync(target, temp, process.platform === 'win32' ? 'junction' : 'dir');
    renameSync(temp, link);
  } finally { rmSync(temp, { force: true }); }
}

export function atomicSwitchReleaseLink(homePath, targetSnapshotPath, { profile } = {}) {
  const target = realpathSync(targetSnapshotPath);
  if (!stat(target).isDirectory()) throw new Error('选定的版本目录无效。');
  const { currentLink } = resolveSelfUpdatePaths(homePath);
  const plugin = packageLink(homePath, profile);
  mkdirSync(localPath(homePath, dirname(plugin)), { recursive: true });
  for (const link of [currentLink, plugin]) {
    if (stat(link) && !stat(link).isSymbolicLink()) throw new Error('安装位置已有普通文件或目录，无法安全切换版本。');
  }
  // POSIX rename is atomic for one name. Keep the profile (the actual boot
  // pointer) last and compensate the first rename if the second one fails.
  const original = stat(currentLink) && readlinkSync(currentLink);
  replaceLink(currentLink, target);
  try { replaceLink(plugin, target); }
  catch (error) {
    try {
      if (original === undefined) unlinkSync(currentLink);
      else replaceLink(currentLink, original);
    } catch (recovery) {
      throw new AggregateError([error, recovery], '切换失败，原版本链接也未能恢复。' + error.message + ' / ' + recovery.message);
    }
    throw error;
  }
  return target;
}

function directories(dir, manifestName, dateField) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(item => item.isDirectory() && idPattern.test(item.name) && !item.name.endsWith('.tmp')
      && (manifestName !== 'release-manifest.json' || !item.name.endsWith('-meta')))
    .map(item => {
      const path = join(dir, item.name);
      // A failed stage can remove its directory after the scan.
      const info = stat(path);
      if (!info?.isDirectory()) return null;
      const manifest = readJson(join(path, manifestName));
      return { id: item.name, path, time: Date.parse(manifest?.[dateField]) || info.mtimeMs };
    }).filter(Boolean).sort((a, b) => b.time - a.time || b.id.localeCompare(a.id));
}

// A failed state rename can leave a verified backup under a pending ID.
// Protect every unpublished copy until a verified replacement is recorded.
function pendingRepairBackups(recovery) {
  const retained = recovery?.retainedRepairBackupIds ?? [];
  if (!Array.isArray(retained)) throw writerError('恢复记录中的备份编号不正确。');
  const ids = new Set(retained.map(requireId));
  if (recovery?.pendingRepairBackupId) ids.add(requireId(recovery.pendingRepairBackupId));
  return [...ids];
}

export function pruneOldReleasesAndBackups(homePath, { keepReleases = 5, keepBackups = 5 } = {}) {
  if (![keepReleases, keepBackups].every(n => Number.isSafeInteger(n) && n >= 0)) throw problem(400, '保留数量必须是非负整数。');
  return withMetadata(homePath, paths => {
    const state = loadState(paths);
    const tx = readJson(paths.transactionFile);
    // Between switching the links and committing state.json the worker may still
    // restore the last confirmed release. Never retire its retryable choices.
    const { detected, split, targets } = inspectReleaseLinks(homePath, paths, state);
    const unsettled = split || active(tx) || state.needsRecovery || state.lastResult?.needsRecovery || state.recovery ||
      stat(paths.restoreJournalFile);
    const current = resolveCurrentRelease(paths, state, unsettled && state.currentReleaseId ? null : detected);
    const validStaged = activeStagedReleases(state.staged, current, { activeTx: tx });
    if (validStaged.length !== state.staged.length) {
      state.staged = validStaged;
      writeJsonAtomic(paths.stateFile, state);
    }
    const releases = directories(localPath(homePath, paths.releasesDir), 'release-manifest.json', 'stagedAt');
    // A new backup can already be visible before the worker publishes its ID.
    const backups = tx?.phase === 'backing_up' || (state.recovery?.repairReleaseId && lockHeld(paths.lockFile)) ? [] :
      directories(localPath(homePath, paths.backupsDir), 'backup-manifest.json', 'createdAt');
    const protectedIds = new Set([
      state.currentReleaseId, state.previousReleaseId, state.current?.releaseId, state.previous?.releaseId,
      state.recovery?.repairReleaseId,
      ...validStaged.map(item => item.releaseId),
    ]);
    if (unsettled && tx) protectedIds.add(tx.targetReleaseId).add(tx.fromReleaseId);
    const protectedBackups = new Set([readJson(paths.restoreJournalFile)?.backupId, state.recovery?.backupId,
      state.recovery?.repairBackupId, ...pendingRepairBackups(state.recovery),
      state.previous?.backupId, state.current?.backupId, tx?.backupId, tx?.restoreBackupId]);
    for (const target of targets) protectedIds.add(basename(dirname(target)));
    for (const release of releases.slice(0, keepReleases)) protectedIds.add(release.id);
    for (const { id, path } of releases) {
      if (defaultIsPidAlive(readJson(join(path, '.staging.json'))?.pid)) protectedIds.add(id);
    }
    // A retained snapshot can borrow a previous snapshot's installed packages.
    // Protect the actual owner, even if it predates every retained release.
    for (const { id, path } of releases) {
      if (!protectedIds.has(id)) continue;
      const deps = join(path, 'snapshot/node_modules');
      if (!existsSync(deps)) continue;
      const owner = realpathSync(deps);
      if (inside(paths.releasesDir, owner)) protectedIds.add(relative(paths.releasesDir, owner).split(sep)[0]);
    }
    for (const { id, path } of releases) {
      if (protectedIds.has(id)) continue;
      rmSync(path, { recursive: true, force: true });
      rmSync(path + '-meta', { recursive: true, force: true });
    }
    for (const { id, path } of backups.slice(keepBackups)) {
      if (!protectedBackups.has(id)) rmSync(path, { recursive: true });
    }
    pruneDependencyStore(paths.rootDir, protectedIds);
  });
}

function checkedRepairRelease(home, paths, state, from, id) {
  const repair = state.staged.find(item => item?.releaseId === id);
  if (!repair) throw problem(404, '找不到已检查的修复版本。');
  if (!isStagedReleaseActive(repair, from) || repair.stagedFromReleaseId !== from.releaseId ||
      repair.isLegacyBaseline || repair.snapshotPath !== join(paths.releasesDir, id, 'snapshot')) throw expiredRelease();
  const { checks } = repair;
  // Staging may skip the live check before the first organization is saved.
  // Recheck that condition against the configured root before switching.
  const compatible = checks?.liveCompatibility === true ||
    (checks?.liveCompatibility === 'skipped' && !stat(join(resolveRuntimePaths(home).rootDir, 'system-config.json')));
  // Only a legacy installation can lack an updater to exercise in staging.
  const required = ['typecheck', 'build', 'plainLanguage', 'packageHealth', 'smoke'];
  if (!compatible || !required.every(key => checks[key] === true) ||
      (checks.runningUpdater !== true && !(from.isLegacyBaseline === true && checks.runningUpdater === 'skipped')) ||
      repair.requiresUpdaterBootstrap ||
      ![true, 'passed', 'skipped', 'unavailable'].includes(checks.chrome)) {
    throw problem(409, '修复版本尚未通过全部检查，请重新准备。');
  }
  // Only the original release can predate the dependency store. The launcher
  // reads the adjacent manifest, so verify it against the staged identity too.
  if (!repair.dependencyKey) throw problem(409, '修复版本缺少依赖记录，请重新准备。');
  const manifest = readJson(localPath(home, join(dirname(repair.snapshotPath), 'release-manifest.json')));
  const inconsistent = () => problem(409, '修复版本的清单和已登记的信息不一致，请重新准备。');
  if (!manifest || manifest.staging || manifest.isLegacyBaseline ||
      ['releaseId', 'stagedFromReleaseId', 'snapshotPath', 'integritySha256', 'dependencyKey', 'dependencyDigest',
        'requiresUpdaterBootstrap'].some(key => manifest[key] !== repair[key]) ||
      !isDeepStrictEqual(manifest.dependencyIdentity, repair.dependencyIdentity) ||
      !isDeepStrictEqual(manifest.checks, checks)) throw inconsistent();
  // The lease reader can infer missing fields for older releases. A repair
  // must explicitly record the full identity verified against the lease.
  const identity = checkRelease(home, repair);
  if (!isDeepStrictEqual(identity, repair.dependencyIdentity)) throw inconsistent();
  return repair;
}

// Reconcile the two filesystem names and the data before attempting a boot.
// The old transaction remains as evidence. A committed state rename wins over
// an interrupted terminal transaction rename, even if the worker has gone.
export async function recoverInterruptedUpdate(homePath, deps = {}) {
  const home = resolve(homePath);
  const paths = resolveSelfUpdatePaths(home);
  const { restorableExpectedChildren, terminateCandidate, verifyService, wantsRoot } = await import('./self-update-worker.mjs');
  const { inspectState: inspect = inspectState, startService: start = startService,
    stopService: stop = stopService, isPidAlive = defaultIsPidAlive, keepCurrentData = false, repairReleaseId,
    atomicSwitchReleaseLink: switchLinks = atomicSwitchReleaseLink } = deps;
  if (typeof keepCurrentData !== 'boolean') throw problem(400, '恢复参数不正确。');
  if (repairReleaseId !== undefined) {
    requireId(repairReleaseId);
    if (!keepCurrentData) throw problem(400, '使用修复版本时请同时指定 --keep-current-data。');
  }
  const { tx, state, unlock } = withMetadata(home, files => {
    const tx = reconcile(files);
    if (active(tx)) throw problem(409, '更新程序仍在运行，请等待它退出后再恢复。');
    return { tx, state: loadState(files), unlock: takeLock(files) };
  });
  let releaseLauncher, recoveryCheck, cleanup, recovering = false;
  const cleanupFailures = [];
  const noteCleanupFailure = (step, error) => {
    cleanupFailures.push(new Error(step + redactTokens(error?.message ?? error)));
  };
  const lockId = randomUUID();
  const assertOwner = () => {
    if (readJson(join(home, 'launcher.lock'))?.lockId !== lockId) throw writerError('启动服务的程序已改变，请重新核对状态。');
  };
  const record = changes => withMetadata(home, files => {
    const current = loadState(files);
    if (changes.current) current.staged = activeStagedReleases(current.staged, changes.current);
    writeJsonAtomic(files.stateFile, { ...current, ...changes });
  });
  try {
    releaseLauncher = acquireLock(home, { lockId, update: true });
    if (!releaseLauncher) throw problem(409, '服务正在启动，请稍后检查状态。');
    if (!tx && !state.currentReleaseId && !stat(paths.restoreJournalFile) && !state.needsRecovery) {
      throw problem(409, '没有需要恢复的更新记录。');
    }
    // A rejected keep-data request (including a repeat after success) must
    // not turn a confirmed service back into one that requires recovery.
    recovering = !keepCurrentData;
    const journal = readJson(paths.restoreJournalFile);
    if (stat(paths.restoreJournalFile) && (!journal?.backupId || journal.status !== 'restoring')) {
      throw writerError('恢复记录不完整，请先检查备份。');
    }
    const committed = tx && (tx.phase === 'completed' ||
      (state.lastResult?.txId === tx.id && state.lastResult.status === 'completed'));
    const interrupted = tx && !committed && state.recoveredTxId !== tx.id &&
      (tx.interruptedPhase || tx.result?.needsRecovery || (tx.phase === 'failed' && state.needsRecovery));
    if (interrupted && state.currentReleaseId && state.currentReleaseId !== tx.fromReleaseId) {
      throw writerError('中断前的版本与上次确认的版本不一致，已停止恢复。');
    }
    const releaseId = interrupted ? tx.fromReleaseId : state.currentReleaseId;
    const release = knownRelease(paths, state, releaseId) ??
      (tx?.fromRelease?.releaseId === releaseId ? tx?.fromRelease : null);
    if (!releaseId || !release) throw writerError('找不到上次确认运行的版本，请先检查版本记录。');
    const phase = tx?.interruptedPhase ?? tx?.phase;
    const undo = interrupted && ['switching', 'starting', 'verifying', 'releasing', 'rolling_back'].includes(phase);
    // If a manual rollback was interrupted while loading older data, undo
    // that rollback using the outgoing backup, not the older partial data.
    const prior = state.recovery?.releaseId === releaseId && state.recovery.txId === tx?.id ? state.recovery : null;
    const expected = (undo && tx.backupId) || prior?.backupId;
    if (expected && journal && journal.backupId !== expected &&
        !(undo && tx.action === 'rollback' && tx.restoreBackup && journal.backupId === tx.restoreBackupId)) {
      throw writerError('恢复记录中的备份与中断前的备份不一致。');
    }
    let backupId = expected || journal?.backupId;
    // Older workers published a planned backup ID before copying any data.
    // A failed backup and failed restart can leave the original data intact.
    // Never infer this if a candidate could have run or loaded older data.
    const stillOriginal = () => [paths.currentLink, packageLink(home, tx.runtimePaths?.profile)].every(link =>
      existsSync(link) && stat(link)?.isSymbolicLink() && realpathSync(link) === realpathSync(release.snapshotPath));
    if (undo && !journal && !tx.candidatePid && !tx.candidateStartAttempted &&
        (!['starting', 'verifying', 'releasing'].includes(phase) || tx.switchAttempted === false) &&
        (!tx.restoreBackup || tx.switchAttempted === false ||
          (tx.switchAttempted == null && stillOriginal()))) {
      if (tx.switchAttempted === false || (backupId &&
          !stat(localPath(paths.backupsDir, join(requireId(backupId), 'backup-manifest.json'))))) backupId = undefined;
    } else if (undo && !backupId) throw writerError('找不到中断前的数据备份，无法确认恢复。');
    const dataRestored = !!backupId && !journal &&
      (tx?.restoredBackupId === backupId || (prior?.backupId === backupId && prior.dataRestored === true));
    const txResultCode = tx?.result && (!tx.result.txId || tx.result.txId === tx.id) ? tx.result.code : undefined;
    const stateCode = tx?.id && state.lastResult?.txId === tx.id ? state.lastResult.code : undefined;
    // A failed recovery replaces lastResult. Retain the original evidence
    // only for the same transaction, confirmed release and backup.
    const failureCode = txResultCode ?? tx?.code ?? stateCode ??
      (tx?.id && backupId && prior?.backupId === backupId ? prior.failureCode : undefined);
    if (keepCurrentData) {
      if (!interrupted || !undo || tx?.action !== 'apply' || failureCode !== 'SELF_UPDATE_NEWER_RECORDS' ||
          stat(paths.restoreJournalFile) || dataRestored) {
        throw problem(409, '仅当更新因备份后存在新记录而暂停且未开始覆盖恢复时，才允许保留当前数据恢复。');
      }
    }
    const repair = repairReleaseId && checkedRepairRelease(home, paths, state, release, repairReleaseId);
    const target = repair ?? release;
    recovering = true;
    let needsRestart = !!repair || !release.isLegacyBaseline &&
      (state.needsRecovery === true || state.lastResult?.needsRecovery === true ||
        (interrupted && tx.result?.needsRecovery === true));
    let preHealth = null;
    if (!release.isLegacyBaseline && !needsRestart) {
      // Probe before setting state.needsRecovery = true so a healthy running host
      // is not mistaken for an in-memory releaseFailed instance.
      const probeFetch = deps.fetchImpl ?? globalThis.fetch;
      let res;
      try {
        const port = readLaunchConfig(home).port;
        res = await probeFetch(`http://127.0.0.1:${port}/jarvis/api/health`, {
          redirect: 'error', signal: AbortSignal.timeout(3_000),
        });
        preHealth = await res.json().catch(() => null);
      } catch { /* Fall through to inspectState / verifyService. */ }
      finally { await res?.body?.cancel?.().catch(() => {}); }
    }
    const retainedRepairBackupIds = pendingRepairBackups(prior).filter(id => stat(localPath(home, join(paths.backupsDir, id))));
    const recovery = { releaseId, txId: tx?.id, backupId, dataRestored, startedAt: now(), trackedPids: prior?.trackedPids ?? [],
      ...(failureCode === 'SELF_UPDATE_NEWER_RECORDS' && { failureCode }),
      ...(prior?.repairBackupId && { repairBackupId: prior.repairBackupId }),
      ...(retainedRepairBackupIds.length && { retainedRepairBackupIds }),
      ...(repair && { repairReleaseId }),
      workspaceDirs: [...new Set([...(journal?.workspaceDirs ?? []), ...(prior?.workspaceDirs ?? []),
        ...(interrupted && tx.workspaceDirs || [])])] };
    record({ needsRecovery: true, recovery });
    checkRelease(home, release);
    const backup = backupId && verifyPrecisionBackup(home, backupId);
    if (backup?.fromReleaseId && backup.fromReleaseId !== releaseId) throw writerError('恢复记录中的备份与原版本不匹配。');
    const pinned = interrupted && tx.runtimePaths;
    const runtimePaths = backup?.runtimePaths ?? resolveRuntimePaths(home);
    if (pinned && !sameRuntimePaths(runtimePaths, { workspace: runtimePaths.workspace, ...pinned }, backup || {})) {
      throw writerError('原工作区的数据目录与备份不一致。');
    }
    recovery.workspaceDirs = [...new Set([...recovery.workspaceDirs, ...(backup?.workspaceDirs ?? []),
      ...workspaceDirectories(runtimePaths)])];
    record({ recovery });
    const links = [paths.currentLink, packageLink(home, runtimePaths.profile)];
    const matches = selected => links.every(link => stat(link)?.isSymbolicLink() && existsSync(link) &&
      realpathSync(link) === realpathSync(selected.snapshotPath));
    const split = !matches(release);
    let owner;
    try { owner = await inspect(home); }
    catch (error) {
      // A failed candidate may have corrupted launch.json. Re-check the
      // original port from the validated copy, and all PIDs from the real home.
      if (!backup || !existsSync(join(paths.backupsDir, backupId, 'launch.json'))) throw error;
      owner = await inspect(join(paths.backupsDir, backupId));
    }
    if (!['running', 'stopped'].includes(owner?.status)) throw writerError('服务仍在停止或端口被占用，请检查后重试。');
    let current;
    try { current = resolveRuntimePaths(home); }
    catch (error) { if (!backup) throw error; }
    const changed = current && !sameRuntimePaths(current, runtimePaths);
    if (changed && !backup) throw writerError('启动配置与原数据目录不一致。');
    let trackedPids = mergeRuntimeWriters(recovery.trackedPids, interrupted ? tx.trackedPids ?? [] : [],
      interrupted && tx.candidatePid ? [{ pid: tx.candidatePid, role: 'host' }] : []);
    const additionalPids = changed ? collectRuntimeWriterPids(home, current, deps) : [];
    if (owner.status === 'running' && !release.isLegacyBaseline && !split && !(backupId && !dataRestored) && !needsRestart
        && Number.isSafeInteger(owner.pid) && owner.pid > 0 && preHealth?.pid === owner.pid
        && preHealth.releaseId === releaseId && (!owner.startedAt || preHealth.startedAt === owner.startedAt)
        && (preHealth?.verificationState === 'failed' || preHealth?.needsRecovery === true)) {
      needsRestart = true;
    }
    if (owner.status === 'running' && (split || (backupId && !dataRestored) || needsRestart)) {
      const runtime = readJson(join(home, 'runtime.json'));
      if (!owner.pid || runtime?.pid !== owner.pid || (owner.startedAt && owner.startedAt !== runtime.startedAt)) {
        throw writerError('无法确认正在运行的服务身份。');
      }
      trackedPids = mergeRuntimeWriters(trackedPids, collectRuntimeWriterPids(home, runtimePaths, deps));
      recovery.trackedPids = mergeRuntimeWriters(trackedPids, additionalPids);
      record({ recovery });
      const stopped = await stop(home, { graceMs: 30_000, restarting: true });
      if (!['stopped', 'already-stopped'].includes(stopped?.status)) throw writerError('没有确认服务已退出。');
      owner = { status: 'stopped' };
    }
    let spawnedChild, spawnedAt, repairSwitch = false;
    const activate = selected => switchLinks(home, selected.snapshotPath, { profile: runtimePaths.profile });
    cleanup = async () => {
      if (!spawnedChild && !repairSwitch) return;
      if (spawnedChild) {
        // Pre-shutdown evidence is useful even if the manager rewrites its
        // records. A read failure must not skip shutdown or the final check.
        try {
          recovery.trackedPids = mergeRuntimeWriters(recovery.trackedPids, collectRuntimeWriterPids(home, runtimePaths, deps));
        } catch (error) { noteCleanupFailure('停止服务前，', error); }
        try { record({ needsRecovery: true, recovery }); }
        catch (error) { noteCleanupFailure('无法记录恢复进度。', error); }
        let runtime;
        try { runtime = readJson(join(home, 'runtime.json')); }
        catch (error) { noteCleanupFailure('无法读取服务记录。', error); }
        const registered = runtime?.pid === spawnedChild.pid;
        if (registered && spawnedAt && spawnedAt !== runtime.startedAt) {
          throw writerError('服务进程已改变，无法确认原服务是否已退出。');
        }
        if (registered && spawnedChild.exitCode == null && spawnedChild.signalCode == null) {
          try {
            const stopped = await stop(home, { graceMs: 30_000, restarting: true });
            if (!['stopped', 'already-stopped'].includes(stopped?.status)) throw writerError('没有确认服务已退出。');
          } catch (error) { noteCleanupFailure('未能正常停止服务。', error); }
        }
        // A failed launch may not have published runtime.json. Signal only
        // the child we started, then require independent proof of shutdown.
        try { await terminateCandidate(spawnedChild, deps); }
        catch (error) { noteCleanupFailure('未能停止新服务。', error); }
      }
      // A different owner may have appeared even if start() never spawned.
      await waitForRuntimeWriters(home, { ...deps, paths: runtimePaths, trackedPids: recovery.trackedPids,
        savedWorkspaces: recovery.workspaceDirs, terminateChildren: !!spawnedChild && !!undo });
      if (repairSwitch && !matches(release)) {
        assertOwner();
        checkRelease(home, release);
        await activate(release);
        if (!matches(release)) throw writerError('未能切回原版本，请检查安装目录。');
      }
    };
    let checkedRestore = false;
    if (owner.status === 'stopped') {
      if (changed) {
        await waitForRuntimeWriters(home, { ...deps, paths: current, trackedPids: additionalPids, terminateChildren: false });
      }
      await waitForRuntimeWriters(home, { ...deps, paths: runtimePaths, trackedPids,
        savedWorkspaces: recovery.workspaceDirs, terminateChildren: !!undo });
      assertOwner();
      const options = { paths: runtimePaths, isPidAlive, trackedPids, savedWorkspaces: recovery.workspaceDirs };
      if (repair) {
        // A prune after a crash must retain both copies until the verified
        // replacement is published in one state rename.
        const repairBackupId = 'backup-' + randomUUID();
        record({ recovery: { ...recovery, pendingRepairBackupId: repairBackupId } });
        await (deps.createPrecisionBackup ?? createPrecisionBackup)(home, repairBackupId, { ...options, fromReleaseId: releaseId });
        const saved = verifyPrecisionBackup(home, repairBackupId);
        const hub = runtimePaths.workspaceHubDir ?? runtimePaths.sharedHubDir;
        if (saved.fromReleaseId !== releaseId || !sameRuntimePaths(saved.runtimePaths, runtimePaths) ||
            (hub && saved.workspaceHub?.present !== !!stat(join(hub, 'hub.sqlite'))) ||
            stat(paths.restoreJournalFile)) throw writerError('修复前的备份与当前数据目录不一致。');
        record({ recovery: { ...recovery, repairBackupId, retainedRepairBackupIds: undefined } });
        recovery.repairBackupId = repairBackupId;
        delete recovery.retainedRepairBackupIds;
        const staged = checkedRepairRelease(home, paths, loadState(paths), release, repairReleaseId);
        if (staged.integritySha256 !== repair.integritySha256) throw expiredRelease();
        assertOwner();
        assertWritersStopped(home, runtimePaths, isPidAlive, trackedPids, recovery.workspaceDirs);
        repairSwitch = true;
        await activate(repair);
      } else if (split) {
        if (backupId && !dataRestored && !keepCurrentData) await switchWithBackupCheck(home, backupId, options, () => activate(release));
        else await activate(release);
      }
      if (backupId && !dataRestored && !keepCurrentData) {
        restorePrecisionBackup(home, backupId, options);
        checkedRestore = true;
        recovery.dataRestored = true;
        record({ recovery });
      }
    }
    if (!matches(target) || !sameRuntimePaths(resolveRuntimePaths(home), runtimePaths)) throw writerError('恢复后的版本或数据目录不一致。');
    if (!checkedRestore) {
      const layout = backupLayout(home, runtimePaths, recovery.workspaceDirs, backup || {});
      checkDatabases(layout, layout.list());
    }
    const expectRoot = wantsRoot(home, runtimePaths);
    const expectedChildren = interrupted ? restorableExpectedChildren(home, runtimePaths, tx.expectedChildren) : [];
    assertOwner();
    if (owner.status === 'stopped') {
      owner = await start(home, {
        nodePath: deps.nodePath ?? resolveNode24Executable(home), launcherLockId: lockId,
        onSpawn(child) {
          if (!Number.isSafeInteger(child.pid) || child.pid <= 0) throw writerError('无法确认恢复服务的进程编号。');
          spawnedChild = child;
          recovery.trackedPids = [{ pid: child.pid, role: 'host', instanceId: null, startedAt: null }];
          record({ recovery });
        },
      });
      if (owner?.status === 'already-running' || spawnedChild && owner?.pid !== spawnedChild.pid) {
        throw writerError('服务被其他程序启动，请重新检查运行状态。');
      }
      if (spawnedChild) spawnedAt = owner.startedAt ?? readJson(join(home, 'runtime.json'))?.startedAt;
      if (!target.isLegacyBaseline) {
        // The service reads the raw failure flags and cannot resume its held
        // writers while either is set. Freeze external writes with the phase
        // first. The recovery record remains visible until verification wins.
        withMetadata(home, files => {
          recoveryCheck = saveTx(files, { id: randomUUID(), action: 'recover', phase: 'releasing',
            workerPid: process.pid, targetReleaseId: target.releaseId, previousTransaction: tx });
          const current = loadState(files);
          delete current.needsRecovery;
          if (current.lastResult?.needsRecovery) delete current.lastResult.needsRecovery;
          writeJsonAtomic(files.stateFile, current);
        });
      }
    } else if (!release.isLegacyBaseline && !state.needsRecovery && !state.lastResult?.needsRecovery) {
      // A running owner has no startup callback to release. Do not feed it
      // the temporary failure flag set by this inspection.
      record({ needsRecovery: undefined });
    }
    await verifyService(home, target, owner, expectRoot, { ...deps, paths: runtimePaths, expectedChildren });
    assertOwner();
    if (!matches(target) || stat(paths.restoreJournalFile) || !sameRuntimePaths(resolveRuntimePaths(home), runtimePaths)) {
      throw writerError('恢复期间版本或数据记录发生变化，请重新核对。');
    }
    const id = randomUUID();
    const result = { id, resultId: id, status: 'recovered', action: 'recover', activeReleaseId: target.releaseId,
      restoredReleaseId: releaseId, ...(repair && { repairedReleaseId: repairReleaseId }),
      backupId: repair ? recovery.repairBackupId : backupId, ...(keepCurrentData && { keptCurrentData: true }),
      needsRecovery: false, finishedAt: now(), dismissed: false };
    clearDrainProbe(home);
    const confirmed = repair ? { ...repair, appliedAt: result.finishedAt } : release;
    record({ currentReleaseId: target.releaseId, current: confirmed, recoveredTxId: tx?.id, needsRecovery: false,
      ...(repair && { previousReleaseId: releaseId, previous: { ...release, backupId: result.backupId }, staged: [],
        history: [...state.history, { ...confirmed, ...result }] }),
      recovery: null, lastResult: result });
    return result;
  } catch (error) {
    try { await cleanup?.(); }
    catch (failure) { noteCleanupFailure('恢复清理未完成。', failure); }
    // Scrub each diagnostic in isolation. Re-parsing the joined message as
    // one header could remove a subsequent stop or rollback failure.
    let message = redactTokens(error?.message ?? error);
    if (cleanupFailures.length) {
      const cause = new Error(message);
      if (error?.stack) cause.stack = redactTokens(error.stack);
      const failures = [cause, ...cleanupFailures];
      message = failures.map(failure => failure.message).join(' ');
      error = new AggregateError(failures, message, { cause });
    }
    if (recovering) {
      const id = randomUUID();
      record({ needsRecovery: true, lastResult: { id, resultId: id, status: 'failed', action: 'recover', failedPhase: 'recovering',
        activeReleaseId: null, needsRecovery: true, error: message, finishedAt: now(), dismissed: false } });
    }
    throw error;
  } finally {
    try {
      if (recoveryCheck) withMetadata(home, files => endRecoveryCheck(files, recoveryCheck));
    } finally {
      try { releaseLauncher?.(); } finally { withMetadata(home, unlock); }
    }
  }
}
