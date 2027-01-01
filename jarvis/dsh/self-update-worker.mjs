import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { COPY_SEED_FAILED_FILE } from '../../lib/process-runtime.js';
import { hasRecoverableWork, selectRestorableChildren } from '../process-runtime/delegation-activity.mjs';
import { verifyDependencyLease } from './dependency-store.mjs';
import {
  acquireLock, defaultIsPidAlive, defaultProbePort, inspectState, readLaunchConfig, redactTokens, startService, stopService,
} from './macos-control.mjs';
import {
  acquireUpdateLock, assertHubOwnership, atomicSwitchReleaseLink, autoWakeChildrenEnabled, clearDrainProbe, collectRuntimeWriterPids,
  createPrecisionBackup, finishTransaction, mergeRuntimeWriters, mutateTransaction, pruneOldReleasesAndBackups, readJson,
  resolveNode24Executable, resolveSelfUpdatePaths, resolveRuntimePaths, restorePrecisionBackup, sameRuntimePaths,
  switchWithBackupCheck, verifyPrecisionBackup, verifySnapshotIntegrity, waitForRuntimeWriters, workspaceDirectories,
} from './self-update.mjs';

const describe = error => redactTokens(error?.message ?? String(error));
const conflict = message => Object.assign(new Error(message), { status: 409 });

function logTail(home) {
  let fd;
  try {
    fd = openSync(join(home, 'server.err.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile()) return '';
    const { size } = info;
    const bytes = Buffer.alloc(Math.min(size, 16_384));
    const length = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    const lines = bytes.subarray(0, length).toString().split(/\r?\n/);
    if (size > bytes.length) lines.shift(); // Never return a truncated credential.
    return redactTokens(lines.slice(-40).join('\n').trim());
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function requireRelease(release, releaseId, rootDir) {
  if (!release || release.releaseId !== releaseId || !release.snapshotPath) throw new Error('找不到要使用的版本，请重新检查。');
  if (!release.isLegacyBaseline) verifySnapshotIntegrity(release.snapshotPath, release.integritySha256);
  verifyDependencyLease(rootDir, release);
}

function verifyLinks(home, profile, release, allowMissing = false) {
  if (readLaunchConfig(home).profile !== profile) throw new Error('启动配置已改变，请检查当前工作区。');
  const expected = realpathSync(release.snapshotPath);
  for (const link of [resolveSelfUpdatePaths(home).currentLink, join(home, 'profiles', profile, 'node_modules/dsh-superagent')]) {
    const entry = lstatSync(link, { throwIfNoEntry: false });
    if (allowMissing && !entry) continue;
    if (!entry?.isSymbolicLink() || realpathSync(link) !== expected) {
      throw new Error('当前版本的位置已改变，请检查启动配置。');
    }
  }
}

// Return undefined only when there is no owner to sample. In that case a
// separate port check must confirm that the old listener has gone away.
function idleProbe(home, paths, tx, ops) {
  const runtime = readJson(join(home, 'runtime.json'));
  // An exited service cannot publish another sample. stopService still checks
  // port ownership and process exit before any data can be copied.
  if (tx.mode === 'drain' && runtime?.pid && !ops.isPidAlive(runtime.pid)) return true;
  const before = lstatSync(paths.drainProbeFile, { throwIfNoEntry: false });
  if (before && !before.isFile()) throw new Error('无法确认任务状态，请检查更新记录。');
  const probe = readJson(paths.drainProbeFile);
  const after = lstatSync(paths.drainProbeFile, { throwIfNoEntry: false });
  // A concurrent atomic rename must not lend an old idle record the new
  // record's timestamp. Wait for the next stable sample in that case.
  if (before?.ino !== after?.ino || before?.mtimeMs !== after?.mtimeMs) return false;
  const modified = after?.mtimeMs;
  const sampledAt = probe?.updatedAt == null ? modified : Date.parse(probe.updatedAt);
  const now = Date.now();
  const fresh = [modified, sampledAt].every(time => time >= now - ops.maxProbeAgeMs && time <= now + 1000);
  if (!fresh && tx.mode === 'drain' && !runtime && !ops.isPidAlive(probe?.pid)) return undefined;
  return fresh && probe?.blockingCount === 0 && !probe.hasBlockingWork && !probe.chatActive && !probe.queryError
    && (!probe.txId || probe.txId === tx.id)
    && (!runtime || ((!probe.pid || probe.pid === runtime.pid) && !(sampledAt < Date.parse(runtime.startedAt))
      && (!probe.startedAt || probe.startedAt === runtime.startedAt)));
}

export function wantsRoot(home, paths = resolveRuntimePaths(home)) {
  const file = safeRegularFile(paths.rootDir, ['root-runtime-intent.json']);
  if (file.kind !== 'file') return false;
  try {
    const intent = JSON.parse(readFileSync(file.path, 'utf8'));
    return intent?.desiredRunning === true && intent.confirmed === true
      && (intent.version === undefined || intent.version === 1)
      && (intent.instanceId === undefined || intent.instanceId === 'root')
      && (intent.at === undefined || (typeof intent.at === 'string' && Number.isFinite(Date.parse(intent.at))));
  } catch {
    return false;
  }
}

function validRootRuntimeIntent(paths) {
  const file = safeRegularFile(paths.rootDir, ['root-runtime-intent.json']);
  if (file.kind !== 'file') return false;
  try {
    const intent = JSON.parse(readFileSync(file.path, 'utf8'));
    return intent?.version === 1 && intent.instanceId === 'root' && intent.desiredRunning === true
      && intent.confirmed === true && typeof intent.at === 'string' && Number.isFinite(Date.parse(intent.at));
  } catch {
    return false;
  }
}

function safeRegularFile(root, segments) {
  let dir = root;
  for (let i = 0; i < segments.length; i++) {
    dir = join(dir, segments[i]);
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (i < segments.length - 1) {
      if (!entry) return { kind: 'missing' };
      if (entry.isSymbolicLink() || !entry.isDirectory()) return { kind: 'unsafe' };
    } else {
      if (!entry) return { kind: 'missing' };
      if (entry.isSymbolicLink() || !entry.isFile()) return { kind: 'unsafe' };
      return { kind: 'file', path: dir };
    }
  }
  return { kind: 'unsafe' };
}

function safeStateDir(rootDir, id) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id)) return null;
  let dir = rootDir;
  for (const seg of ['instances', id, 'state']) {
    dir = join(dir, seg);
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) return null;
  }
  return dir;
}

function hasCopySeedFailed(stateDir) {
  return lstatSync(join(stateDir, COPY_SEED_FAILED_FILE), { throwIfNoEntry: false }) !== undefined;
}

function rootRunning(paths, pid, startedAt, releasing) {
  const record = readJson(join(paths.rootDir, 'processes.json'));
  if (record?.hostPid != null && record.hostPid !== pid) return false;
  if (record?.at && startedAt && !(Date.parse(record.at) >= Date.parse(startedAt))) return false;
  const root = record?.instances?.find(item => item.instanceId === 'root');
  if (!root) return false;
  const startup = root.startup?.state;
  if (root.phase === 'failed' || root.error || root.startup?.error ||
      ['failed', 'blocked', 'cancelled', 'interrupted'].includes(startup)) {
    const detail = redactTokens(root.error || root.startup?.error || '').trim();
    throw new Error(detail ? `集团启动失败：${detail}` : '集团启动失败，请检查运行日志。');
  }
  // The manager publishes running before resuming its lifecycle participant.
  return root.phase === 'running' && !root.cleanupPending && (!releasing || !root.executionHeld)
    && (startup == null || startup === 'ready');
}

function runningChildren(paths, owner) {
  const record = readJson(join(paths.rootDir, 'processes.json'));
  const config = readJson(join(paths.rootDir, 'system-config.json'));
  const managed = owner && Array.isArray(config?.nodes) && config.nodes.length;
  const invalid = () => new Error('无法确认更新前正在运行的部门，请检查运行记录。');
  if (!record && !managed) return [];
  if (!Array.isArray(record?.instances) ||
      (owner && (managed || record.hostPid != null) && record.hostPid !== owner.pid) ||
      (owner?.startedAt && (record.at || managed) && !(Date.parse(record.at) >= Date.parse(owner.startedAt)))) throw invalid();
  const ids = new Set(), running = [];
  for (const row of record.instances) {
    const id = row?.instanceId;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || ids.has(id) ||
        (managed && !['running', 'stopped', 'starting', 'stopping', 'failed'].includes(row.phase))) throw invalid();
    ids.add(id);
    if (id !== 'root' && row.phase === 'running') running.push(id);
  }
  if (managed && (ids.size !== config.nodes.length || config.nodes.some(node => !ids.has(node.id)))) throw invalid();
  return running.sort();
}

export function restorableExpectedChildren(home, paths, candidateIds) {
  if (!Array.isArray(candidateIds) || !candidateIds.length) return [];
  const candidates = [...new Set(candidateIds.filter(id => typeof id === 'string' && id !== 'root' && /^[a-z][a-z0-9-]{0,47}$/.test(id)))].sort();
  if (!candidates.length) return [];
  const configEntry = safeRegularFile(paths.rootDir, ['system-config.json']);
  if (configEntry.kind === 'missing') return candidates;
  if (configEntry.kind === 'unsafe') throw new Error('无法确认组织配置，请检查运行记录。');
  let config;
  try {
    config = JSON.parse(readFileSync(configEntry.path, 'utf8'));
  } catch {
    throw new Error('无法确认组织配置，请检查运行记录。');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Array.isArray(config.nodes) || !config.nodes.length) {
    throw new Error('无法确认组织配置，请检查运行记录。');
  }
  const nodes = config.nodes.filter(node => node && typeof node.id === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(node.id));
  const nodeIds = new Set(nodes.map(node => node.id));
  let procRows = [], damagedSnapshot = false;
  const processesEntry = safeRegularFile(paths.rootDir, ['processes.json']);
  if (processesEntry.kind === 'unsafe') damagedSnapshot = true;
  else if (processesEntry.kind === 'file') {
    try {
      const previous = JSON.parse(readFileSync(processesEntry.path, 'utf8'));
      if (!Array.isArray(previous?.instances) || previous.instances.some(row => typeof row?.instanceId !== 'string')) {
        throw new Error('Invalid process status snapshot');
      }
      procRows = previous.instances;
    } catch {
      damagedSnapshot = true;
    }
  }
  const prevById = new Map();
  for (const row of procRows) {
    if (row && !prevById.has(row.instanceId)) prevById.set(row.instanceId, row);
  }
  const isExplicitlyStopped = id => {
    if (id === 'root') return prevById.get('root')?.explicitlyStopped === true;
    const dir = safeStateDir(paths.rootDir, id);
    if (!dir) return true;
    const entry = safeRegularFile(dir, ['child-runtime-intent.json']);
    if (entry.kind === 'missing') return prevById.get(id)?.explicitlyStopped === true || damagedSnapshot;
    if (entry.kind === 'unsafe') return true;
    try {
      const record = JSON.parse(readFileSync(entry.path, 'utf8'));
      if (record?.version !== 1 || record.instanceId !== id || typeof record.explicitlyStopped !== 'boolean') return true;
      return record.explicitlyStopped;
    } catch {
      return true;
    }
  };
  const activeCaps = (Array.isArray(config.capabilityApplications) ? config.capabilityApplications : [])
    .filter(item => item && typeof item === 'object' && !['applied', 'cancelled'].includes(item.state));
  const activeAffected = new Set(activeCaps.flatMap(item => Array.isArray(item.affected) ? item.affected : []));
  const expected = new Set();
  for (const cap of activeCaps) {
    if (cap.state === 'failed' || !['waiting', 'stopping', 'cancelling', 'committed', 'releasing'].includes(cap.stage)) continue;
    for (const id of Array.isArray(cap.desiredRunning) ? cap.desiredRunning : []) {
      if (id !== 'root' && nodeIds.has(id) && !isExplicitlyStopped(id)) expected.add(id);
    }
  }
  if (nodeIds.has('root') && validRootRuntimeIntent(paths) && !activeAffected.has('root') && autoWakeChildrenEnabled(home)) {
    const hasWork = id => {
      const dir = safeStateDir(paths.rootDir, id);
      if (!dir || hasCopySeedFailed(dir)) return false;
      const dbEntry = safeRegularFile(dir, ['orchestrator.sqlite']);
      if (dbEntry.kind !== 'file') return false;
      try {
        return hasRecoverableWork(dir, undefined, { timeoutMs: 200, throwOnError: true });
      } catch (error) {
        const baseCode = error?.errcode != null ? error.errcode & 0xff : null;
        if (baseCode === 5 || baseCode === 6 ||
            (error?.errcode == null && error?.code === 'ERR_SQLITE_ERROR' && /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(error?.message))) {
          return true;
        }
        return false;
      }
    };
    const isBlocked = id => {
      if (activeAffected.has(id)) return true;
      const dir = safeStateDir(paths.rootDir, id);
      return !dir || hasCopySeedFailed(dir);
    };
    for (const id of selectRestorableChildren({ nodes, isExplicitlyStopped, hasWork, isBlocked })) {
      expected.add(id);
    }
  }
  for (const id of candidates) {
    if (!nodeIds.has(id)) continue;
    const dir = safeStateDir(paths.rootDir, id);
    if (!dir) continue;
    const entry = safeRegularFile(dir, ['restart-intent.json']);
    if (entry.kind === 'missing') continue;
    if (entry.kind === 'unsafe') {
      expected.add(id);
      continue;
    }
    try {
      const intent = JSON.parse(readFileSync(entry.path, 'utf8'));
      const valid = intent?.version === 1 && intent.instanceId === id && intent.desiredRunning === true
        && typeof intent.configHash === 'string' && /^[a-f0-9]{64}$/.test(intent.configHash)
        && ['requested', 'restarting', 'failed', 'complete', 'cancelled'].includes(intent.phase);
      if (!valid || (['requested', 'restarting'].includes(intent.phase) && !isExplicitlyStopped(id))) {
        expected.add(id);
      }
    } catch {
      expected.add(id);
    }
  }
  return candidates.filter(id => expected.has(id));
}

function childReadiness(paths, ids, pid, startedAt, isPidAlive) {
  if (!ids.length) return null;
  const record = readJson(join(paths.rootDir, 'processes.json'));
  if (record?.hostPid !== pid || !Array.isArray(record.instances) ||
      (record.at && startedAt && !(Date.parse(record.at) >= Date.parse(startedAt)))) {
    return '还没有收到当前服务的部门启动记录';
  }
  const waiting = [];
  for (const id of ids) {
    const rows = record.instances.filter(row => row.instanceId === id);
    if (rows.length > 1) throw new Error(`部门 ${id} 有多条启动记录，无法确认启动结果。`);
    const child = rows[0];
    if (child?.error || child?.startup?.error || child?.phase === 'failed' ||
        ['blocked', 'failed', 'cancelled', 'interrupted'].includes(child?.startup?.state)) {
      const detail = redactTokens(child?.error || child?.startup?.error || '').trim();
      throw new Error(detail ? `部门 ${id} 启动失败：${detail}` : `部门 ${id} 启动失败，请检查运行日志。`);
    }
    if (child?.startup?.state !== 'ready' || child.phase !== 'running' ||
        child.executionHeld || child.cleanupPending || child.explicitlyStopped ||
        (child.pid != null && (!Number.isSafeInteger(child.pid) || child.pid <= 0 || !isPidAlive(child.pid)))) waiting.push(id);
  }
  return waiting.length ? '这些部门还没有恢复运行 ' + waiting.join('、') : null;
}

export async function verifyService(home, release, started, expectRoot, deps = {}, beginRelease) {
  const {
    paths = resolveRuntimePaths(home), isPidAlive = defaultIsPidAlive, fetchImpl = globalThis.fetch,
    expectedChildren = [], recovering = false,
    verifyTimeoutMs = 60_000, releaseTimeoutMs = deps.verifyTimeoutMs !== undefined ? Math.min(30_000, verifyTimeoutMs) : 180_000,
    probeTimeoutMs = 5_000,
    minSoakMs = 10_000, pollMs = 300, delay: sleep = delay, now = () => performance.now(),
  } = deps;
  const { pid } = started;
  const base = `http://127.0.0.1:${readLaunchConfig(home).port}/jarvis/`;
  const managedRecovery = !beginRelease && !release.isLegacyBaseline;
  const effectiveVerifyTimeoutMs = managedRecovery && deps.verifyTimeoutMs === undefined ? releaseTimeoutMs : verifyTimeoutMs;
  let deadline = now() + effectiveVerifyTimeoutMs, releasing = false;
  const get = async path => {
    let response;
    const signal = AbortSignal.timeout(Math.max(1, Math.min(probeTimeoutMs, Math.ceil(deadline - now()))));
    try {
      response = await fetchImpl(base + path, { redirect: 'error', signal });
      // Recovery errors can arrive as HTTP 503. Preserve the body for the
      // hard failure check, but only HTTP 200 can count as a healthy sample.
      if (path) return { ok: response.status === 200, health: await response.json() };
      if (response.status !== 200) return false;
      return /^text\/html(?:;|$)/i.test(response.headers.get('content-type')) && /<html(?:\s|>)/i.test(await response.text());
    } catch (error) {
      // Non-200 HTTP headers are already definitive failures even if the body stalls.
      if (response && response.status !== 200) return path ? { ok: false } : false;
      // Distinguish client-side probe timeouts from connection drops or external aborts.
      if (error?.name === 'TimeoutError' || (error?.name === 'AbortError' && signal.aborted)) {
        return path ? { transientTimeout: true } : 'timeout';
      }
    } finally {
      await response?.body?.cancel?.().catch(() => {});
    }
  };
  const checkPid = () => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !isPidAlive(pid)) throw new Error('服务启动后意外退出。');
  };
  let reason, lastBlockerReason, timedOutLast = false, firstHealthyAt, healthySamples = 0, expectsReady = false, soakTimeouts = 0;
  // Once a launch has an identity, a later sample cannot downgrade it to
  // a legacy PID-only response, even while runtime.json is being replaced.
  const runtimeFile = join(home, 'runtime.json');
  let owner = readJson(runtimeFile);
  let startedAt = started.startedAt ?? owner?.startedAt;
  let requiresTime = startedAt != null || owner?.localShutdown === 1;
  do {
    checkPid();
    const { ok, health, transientTimeout } = await get('api/health') ?? {};
    reason = '服务没有正常响应';
    let pageTimedOut = false;
    const ready = ok && health?.ready === true;
    const runtime = readJson(runtimeFile);
    if (runtime?.pid === pid) {
      owner ??= runtime;
      startedAt ??= runtime.startedAt;
      requiresTime ||= runtime.localShutdown === 1 || startedAt != null;
    }
    // A 503 may describe a failed handover. Check its owner just as strictly
    // as a healthy sample before attributing that failure to this process.
    if (ready || health?.pid !== undefined || health?.releaseId !== undefined) {
      if (health.releaseId !== release.releaseId && (!release.isLegacyBaseline || health.releaseId != null)) {
        throw new Error('服务报告的版本与所选版本不一致。');
      }
      if (health.pid !== pid || (runtime && runtime.pid !== pid) || (owner && (owner.pid !== pid || !runtime)) ||
          (requiresTime && (!startedAt || health.startedAt !== startedAt || (runtime && runtime.startedAt !== startedAt)))) {
        throw new Error('无法确认正在运行的服务身份。');
      }
      if (health.verificationState === 'failed' || health.needsRecovery === true) {
        throw new Error('服务未能恢复正常运行，请检查启动日志。');
      }
      // Older releases omit this field. Once a managed service reports a
      // pending handover, only an explicit ready can finish operator recovery.
      if (managedRecovery && health.verificationState !== undefined) expectsReady = true;
    }
    if (ready) {
      if ((expectsReady || (releasing && health.verificationState !== undefined)) && health.verificationState !== 'ready') {
        reason = '服务还没有恢复正常运行';
      } else {
        const page = await get('');
        if (page === 'timeout') {
          pageTimedOut = true;
          reason = '无法打开贾维斯页面';
        } else if (!page) {
          reason = '无法打开贾维斯页面';
        } else if ((expectRoot || wantsRoot(home, paths)) && !rootRunning(paths, pid, runtime?.startedAt, releasing || managedRecovery)) {
          reason = '集团没有恢复运行';
        // The held process may only start root. Child startup happens during
        // release. Legacy recovery without a handover still needs the same proof.
        } else if (releasing || !beginRelease || (recovering &&
            (health.verificationState === undefined || health.verificationState === 'ready'))) {
          reason = childReadiness(paths, expectedChildren, pid, runtime?.startedAt ?? started.startedAt, isPidAlive);
        } else reason = null;
      }
    }
    checkPid();
    const sampledAt = now();
    if (releasing) {
      if (!reason) {
        if (sampledAt <= deadline) return;
        lastBlockerReason = undefined;
        timedOutLast = false;
      } else if (transientTimeout || pageTimedOut) {
        timedOutLast = true;
      } else {
        lastBlockerReason = reason;
        timedOutLast = false;
      }
    } else if (!reason) {
      lastBlockerReason = undefined;
      timedOutLast = false;
      firstHealthyAt ??= sampledAt;
      healthySamples++;
      if (healthySamples >= 3 && sampledAt - firstHealthyAt >= minSoakMs && sampledAt <= deadline) {
        // Allow the service to reopen writable stores, then wait for a
        // separate acknowledgement from the very same process before commit.
        if (!beginRelease?.(health)) return;
        releasing = true;
        reason = undefined;
        lastBlockerReason = undefined;
        timedOutLast = false;
        deadline = now() + releaseTimeoutMs;
        continue;
      }
    } else if (transientTimeout || pageTimedOut) {
      timedOutLast = true;
      if (healthySamples > 0) {
        soakTimeouts++;
        if (soakTimeouts >= 2) throw new Error(`服务启动后未能持续运行，${reason}。`);
        // Measure uninterrupted soak from the next healthy sample.
        firstHealthyAt = undefined;
      }
    } else if (healthySamples) {
      throw new Error(`服务启动后未能持续运行，${reason}。`);
    } else {
      lastBlockerReason = reason;
      timedOutLast = false;
    }
    await sleep(Math.min(pollMs, Math.max(0, deadline - sampledAt)));
  } while (now() < deadline);
  const finalReason = (timedOutLast && lastBlockerReason) || reason || '未能确认服务持续运行';
  throw new Error(`验证超时，${finalReason}。`);
}

export async function terminateCandidate(child, {
  isPidAlive = defaultIsPidAlive, delay: sleep = delay, candidateGraceMs = 30_000,
} = {}) {
  // Only the exact ChildProcess handed to us by startService may receive a
  // signal. runtime.json need not exist yet, and may name a different owner.
  if (!child?.pid) return;
  const alive = () => child.exitCode == null && child.signalCode == null && isPidAlive(child.pid);
  for (const [signal, grace] of [['SIGTERM', candidateGraceMs], ['SIGKILL', 3000]]) {
    if (!alive()) return;
    try { child.kill(signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    const deadline = Date.now() + grace;
    while (alive() && Date.now() < deadline) await sleep(50);
  }
  if (alive()) throw new Error('无法确认新服务已退出，已停止恢复数据。');
}

async function checkAfterStopFailure(home, owner, ops) {
  let state;
  try { state = await ops.inspectState(home); } catch { /* The old service is unverified. */ }
  if (state?.status === 'running' && (!state.pid || !owner || state.pid === owner.pid) &&
      (!state.startedAt || !owner?.startedAt || state.startedAt === owner.startedAt)) return null;
  const reason = state?.status === 'stopping' ? '原服务仍在停止。'
    : state?.status === 'stopped' ? '原服务已退出。' : '无法确认原服务是否仍在运行。';
  return reason + '请检查服务状态，确认恢复后再试。';
}

export async function runUpdateTransaction(homePath, txId, deps = {}) {
  const home = resolve(homePath);
  const paths = resolveSelfUpdatePaths(home);
  const ops = {
    startService, stopService, inspectState, createPrecisionBackup, restorePrecisionBackup, atomicSwitchReleaseLink,
    pruneOldReleasesAndBackups, delay, fetchImpl: globalThis.fetch, isPidAlive: defaultIsPidAlive,
    probePort: defaultProbePort, pollMs: 300, maxProbeAgeMs: 4000, candidateGraceMs: 30_000,
    ...deps,
  };
  const unlock = acquireUpdateLock(home);
  let tx, profile, runtimePaths, oldOwner, nodePath, candidate, launcher, stopped = false, switching = false;
  let trackedPids = [];
  const savedWorkspaces = [];
  const read = () => {
    const value = readJson(paths.transactionFile);
    if (!value || value.id !== txId) throw conflict('找不到本次更新，请刷新页面。');
    return value;
  };
  const change = (phase, fields = {}, guard) => {
    tx = mutateTransaction(home, txId, current => {
      if (current.workerPid !== process.pid || current.phase !== tx.phase) throw conflict('更新状态已改变。');
      if (guard && !guard(current)) return current;
      return { ...current, phase, ...fields };
    });
  };
  const lockLauncher = () => {
    if (!launcher) {
      const lockId = randomUUID();
      const release = acquireLock(home, { lockId, update: true });
      if (!release) throw conflict('另一个程序正在启动服务，请稍后重试。');
      launcher = { lockId, release };
    }
    if (readJson(join(home, 'launcher.lock'))?.lockId !== launcher.lockId) throw conflict('启动服务的程序已改变。');
  };
  const unlockLauncher = () => {
    launcher?.release();
    launcher = undefined;
  };
  const requireStopped = () => {
    lockLauncher();
    const runtime = readJson(join(home, 'runtime.json'));
    if (runtime?.pid && ops.isPidAlive(runtime.pid)) throw new Error('另一个服务仍在运行，无法安全替换数据。');
  };
  const waitForWriters = async (terminateChildren, pinned = runtimePaths, pids = trackedPids) => {
    try {
      requireStopped();
      await waitForRuntimeWriters(home, { ...ops, paths: pinned, trackedPids: pids, terminateChildren, savedWorkspaces });
      requireStopped();
    } catch (error) {
      // Never restart or copy databases while a child may still be writing.
      error.needsRecovery = true;
      throw error;
    }
  };
  const backupOptions = () => ({ paths: runtimePaths, trackedPids, isPidAlive: ops.isPidAlive, savedWorkspaces });
  // Manual and automatic restores use the same two locked comparisons. A
  // writer can commit a deletion or edit between switching and the final drain.
  const switchAndRestore = async (backupId, activate, recovering = false) => {
    await switchWithBackupCheck(home, backupId, backupOptions(), activate);
    await waitForWriters(recovering && !!candidate);
    if (recovering) {
      // The restore can erase the only config naming a new workspace. Keep
      // it protected even if this worker dies while relaunching the original.
      savedWorkspaces.push(...workspaceDirectories(runtimePaths));
      change('rolling_back', { workspaceDirs: [...new Set(savedWorkspaces)] });
    }
    await ops.restorePrecisionBackup(home, backupId, backupOptions());
  };
  const requireSamePaths = (current = resolveRuntimePaths(home)) => {
    if (!sameRuntimePaths(current, runtimePaths)) {
      throw new Error('服务使用的数据目录已改变，请检查启动配置。');
    }
  };
  const launch = async (release, recovering = false) => {
    requireSamePaths();
    const expectRoot = wantsRoot(home, runtimePaths);
    const expectedChildren = restorableExpectedChildren(home, runtimePaths, tx.expectedChildren);
    verifyLinks(home, profile, release, !switching);
    lockLauncher();
    const started = await ops.startService(home, {
      nodePath, launcherLockId: launcher.lockId,
      onSpawn(child) {
        // Keep the handle even if the journal write fails, so rollback can
        // stop our own child before it has published runtime.json.
        if (!recovering) candidate = child;
        if (!Number.isSafeInteger(child.pid) || child.pid <= 0) throw new Error('未能启动服务，请检查启动日志。');
        trackedPids = mergeRuntimeWriters(trackedPids, [{ pid: child.pid, role: 'host', instanceId: null, startedAt: null }]);
        change(tx.phase, { trackedPids, ...(!recovering && { candidatePid: child.pid }) });
      },
    });
    if (started.status === 'already-running' || (!recovering && candidate && candidate.pid !== started.pid)) {
      throw new Error('另一个程序已启动服务，无法确认版本。');
    }
    if (!recovering) change('verifying', { candidatePid: started.pid });
    await verifyService(home, release, started, expectRoot, {
      ...ops, paths: runtimePaths, expectedChildren, recovering,
    }, health => {
      // During automatic rollback a managed original can be held just like
      // the candidate. Older services have no release handshake to perform.
      if (recovering && (health.verificationState === undefined || health.verificationState === 'ready')) return false;
      change('releasing');
      return true;
    });
    requireSamePaths();
    verifyLinks(home, profile, release, !switching);
    lockLauncher();
  };
  const finish = (status, fields = {}) => finishTransaction(home, txId, {
    status, targetReleaseId: tx.targetReleaseId, fromReleaseId: tx.fromReleaseId, backupId: tx.backupId, ...fields,
  });

  try {
    const queued = read();
    if (queued.phase === 'cancelled') return queued;
    tx = mutateTransaction(home, txId, current => {
      if (current.phase !== 'queued' || (current.workerPid && current.workerPid !== process.pid)) {
        throw conflict('本次更新已由其他程序处理。');
      }
      return { ...current, workerPid: process.pid };
    });
    runtimePaths = tx.runtimePaths ?? resolveRuntimePaths(home);
    profile = runtimePaths.profile;
    nodePath = ops.nodePath ?? resolveNode24Executable(home);
    requireRelease(tx.targetRelease, tx.targetReleaseId, paths.rootDir);
    requireRelease(tx.fromRelease, tx.fromReleaseId, paths.rootDir);
    if (tx.action === 'rollback' && tx.restoreBackup) {
      if (!tx.restoreBackupId) throw new Error('找不到所选版本的数据备份。');
      const backup = verifyPrecisionBackup(home, tx.restoreBackupId);
      if (backup.fromReleaseId !== tx.targetReleaseId || backup.profile !== profile) {
        throw new Error('备份与所选版本或当前工作区不一致。');
      }
      requireSamePaths(backup.runtimePaths);
      savedWorkspaces.push(...(backup.workspaceDirs ?? []));
    }
    if (tx.mode === 'drain') change('draining');
    for (;;) {
      if (tx.phase === 'draining') {
        tx = read();
        if (tx.phase === 'cancelled') return tx;
        if (tx.mode === 'drain') {
          const idle = idleProbe(home, paths, tx, ops) ?? !await ops.probePort(readLaunchConfig(home).port);
          if (!idle) {
            await ops.delay(ops.pollMs);
            continue;
          }
        }
        requireRelease(tx.targetRelease, tx.targetReleaseId, paths.rootDir);
        requireRelease(tx.fromRelease, tx.fromReleaseId, paths.rootDir);
      }
      lockLauncher();
      requireSamePaths();
      verifyLinks(home, profile, tx.fromRelease, true);
      // The historical external-state exclusion protects the entire shared
      // subtree. Do not silently upgrade without a reversible index backup.
      if (runtimePaths.externalHubDir && lstatSync(join(runtimePaths.externalHubDir, 'hub.sqlite'), { throwIfNoEntry: false })) {
        throw new Error('共享数据库位于另一个工作区的数据目录中，无法单独恢复。更新已取消。');
      }
      assertHubOwnership(runtimePaths);
      oldOwner = readJson(join(home, 'runtime.json'));
      trackedPids = collectRuntimeWriterPids(home, runtimePaths, ops);
      const listenerGone = tx.mode === 'drain' && !oldOwner && !await ops.probePort(readLaunchConfig(home).port);
      // Hashing, reading PID identities and waiting for the metadata lock can
      // all outlast an idle sample. Re-read it inside the transition itself.
      change('stopping', { trackedPids, expectedChildren: runningChildren(runtimePaths, oldOwner) }, current => {
        if (current.mode === 'drain') return idleProbe(home, paths, current, ops) ?? listenerGone;
        if (current.confirmBusy !== false) return true;
        // Immediate updates without explicit approval to interrupt work must
        // have fresh evidence of idleness, even if the previous owner exited.
        try {
          if (idleProbe(home, paths, current, ops) === true) return true;
        } catch { /* An unreadable sample cannot authorize stopping. */ }
        throw Object.assign(new Error('无法确认所有任务都已结束，已取消本次更新。请检查任务后重试。'),
          { code: 'SELF_UPDATE_BUSY_CHANGED' });
      });
      if (tx.phase === 'stopping') break;
      unlockLauncher();
      await ops.delay(ops.pollMs);
    }
    const stop = await ops.stopService(home, { graceMs: 30_000, restarting: true });
    if (stop?.status && !['stopped', 'already-stopped'].includes(stop.status)) throw new Error('尚未确认原服务安全停止。');
    stopped = true;
    await waitForWriters(false);
    requireSamePaths();
    const backupId = `backup-${tx.id}`;
    change('backing_up', { switchAttempted: false });
    requireStopped();
    await ops.createPrecisionBackup(home, backupId, { ...backupOptions(), fromReleaseId: tx.fromReleaseId });
    const backup = verifyPrecisionBackup(home, backupId);
    const hub = runtimePaths.workspaceHubDir ?? runtimePaths.sharedHubDir;
    if (hub && backup.workspaceHub?.present !== !!lstatSync(join(hub, 'hub.sqlite'), { throwIfNoEntry: false })) {
      throw new Error('备份后的工作区数据库已改变，无法安全切换版本。');
    }
    savedWorkspaces.push(...(backup.workspaceDirs ?? []));
    change('backing_up', { backupId });
    requireStopped();
    requireRelease(tx.targetRelease, tx.targetReleaseId, paths.rootDir);
    const activate = () => {
      change('switching', { switchAttempted: true });
      switching = true;
      return ops.atomicSwitchReleaseLink(home, tx.targetRelease.snapshotPath, { profile });
    };
    if (tx.action === 'rollback' && tx.restoreBackup) {
      // A conflicting restore must leave both links on the current release.
      await switchAndRestore(tx.restoreBackupId, activate);
    } else await activate();
    change('starting', { candidateStartAttempted: true });
    await launch(tx.targetRelease);
    const completed = finish('completed', { activeReleaseId: tx.targetReleaseId });
    // Cleanup cannot turn an already committed activation into a rollback.
    try { await ops.pruneOldReleasesAndBackups(home); }
    catch (error) { console.error('旧版本清理失败。', describe(error)); }
    return completed;
  } catch (error) {
    if (!stopped) {
      const current = read();
      if (current.phase === 'cancelled') return current;
      if (!tx) throw error;
    } else {
      // The state rename is the commit point. A failed subsequent transaction
      // rename must not reverse that commit. State readers repair it on exit.
      let committed;
      try { committed = readJson(paths.stateFile)?.lastResult; } catch {}
      if (committed?.txId === txId && committed.status === 'completed') {
        console.error('更新已完成，未能写入最后一步的记录。', describe(error));
        return { ...tx, phase: 'completed', result: committed };
      }
    }
    const failure = { error: describe(error), failedPhase: tx.phase, logTail: logTail(home) };
    if (error?.code === 'SELF_UPDATE_NEWER_RECORDS') failure.code = error.code;
    if (['queued', 'draining'].includes(tx.phase) && error?.code === 'SELF_UPDATE_BUSY_CHANGED') {
      return finish('cancelled', { ...failure, code: error.code, activeReleaseId: tx.fromReleaseId, needsRecovery: false });
    }
    if (!stopped && tx.phase === 'stopping') {
      const problem = await checkAfterStopFailure(home, oldOwner, ops);
      if (problem) failure.error += ' ' + problem;
      return finish('failed', { ...failure, activeReleaseId: problem ? null : tx.fromReleaseId, needsRecovery: !!problem });
    }
    if (error?.needsRecovery && !candidate) return finish('failed', { ...failure, activeReleaseId: null, needsRecovery: true });
    if (!stopped) return finish('failed', { ...failure, activeReleaseId: tx.fromReleaseId });
    try {
      // Snapshot writer identities before shutdown rewrites processes.json.
      // A failed release's configuration must never authorize signals to a
      // different workspace. Observe any additional writers without killing.
      let changedPaths, additionalPids;
      try {
        let current;
        try { current = resolveRuntimePaths(home); } catch { /* Restore from the pinned configuration. */ }
        trackedPids = mergeRuntimeWriters(trackedPids, collectRuntimeWriterPids(home, runtimePaths, ops));
        if (current && !sameRuntimePaths(current, runtimePaths)) {
          changedPaths = current;
          additionalPids = collectRuntimeWriterPids(home, changedPaths, ops);
        }
        try { change('rolling_back', { ...failure, trackedPids }); }
        catch (recordError) { failure.error += ` 无法记录恢复进度。 ${describe(recordError)}`; }
      } finally {
        await terminateCandidate(candidate, ops);
      }
      if (changedPaths) await waitForWriters(false, changedPaths, additionalPids);
      await waitForWriters(!!candidate);
      requireRelease(tx.fromRelease, tx.fromReleaseId, paths.rootDir);
      if (switching) {
        // The failed release may have damaged launch.json. Use the profile
        // known before startup until the backup has restored that file.
        await switchAndRestore(tx.backupId,
          () => ops.atomicSwitchReleaseLink(home, tx.fromRelease.snapshotPath, { profile }), true);
        change('rolling_back', { restoredBackupId: tx.backupId });
      }
      await launch(tx.fromRelease, true);
    } catch (recoveryError) {
      if (recoveryError?.code === 'SELF_UPDATE_NEWER_RECORDS') failure.code = recoveryError.code;
      return finish('failed', {
        ...failure, error: `${failure.error} 恢复未完成。 ${describe(recoveryError)}`,
        activeReleaseId: null, needsRecovery: true,
      });
    }
    return finish(switching ? 'rolled_back' : 'failed', {
      ...failure, restoredReleaseId: tx.fromReleaseId, activeReleaseId: tx.fromReleaseId,
    });
  } finally {
    unlockLauncher();
    if (tx) {
      try { clearDrainProbe(home); } catch (error) { console.error('无法清理更新等待记录。', describe(error)); }
    }
    unlock();
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { home: { type: 'string' }, tx: { type: 'string' } } });
    if (!values.home || !values.tx) throw new Error('请指定 --home 和 --tx。');
    const tx = await runUpdateTransaction(values.home, values.tx);
    console.log(JSON.stringify({ txId: tx.id, phase: tx.phase }));
    if (!['completed', 'cancelled'].includes(tx.phase)) process.exitCode = 1;
  } catch (error) {
    console.error(describe(error));
    process.exitCode = 1;
  }
}
