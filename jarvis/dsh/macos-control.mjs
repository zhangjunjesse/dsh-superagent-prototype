import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createSafeLogPipe, installRedactingLogFilter, readPrivateLaunchUrl, readServerLogTail, redactServerLog,
} from './server-log-filter.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '../..');
export const DEFAULT_HOME = join(REPO_ROOT, '.artifacts/jarvis-dsh/home');
export const LAUNCH_LOCAL = join(SCRIPT_DIR, 'launch-local.mjs');
export const LAUNCH_AGENT_LABEL = 'com.superjarvis.dsh';
const START_TIMEOUT_MS = 25_000;
const STALE_LOCK_MS = 60_000;
const UNREADABLE_LOCK_GRACE_MS = 5_000;

export class ControlError extends Error {
  constructor(exitCode, code, message) {
    super(message);
    this.exitCode = exitCode;
    this.code = code;
  }
}

export function buildEnv(extra = {}, baseEnv = process.env, nodeExec = process.execPath) {
  const pathEntries = [
    dirname(nodeExec),
    join(homedir(), '.local/bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    ...(baseEnv.PATH ? baseEnv.PATH.split(':') : []),
  ].filter(Boolean);
  const deduped = [...new Set(pathEntries)];
  const env = { ...baseEnv, ...extra, PATH: deduped.join(':') };
  // A service started by a Worker must outlive that command. Strip both
  // ownership markers after applying overrides, before spawning the service.
  delete env.SUPERJARVIS_RUN_ID;
  delete env.SUPERJARVIS_RUN_TOKEN;
  return env;
}

export function redactTokens(text) {
  return redactServerLog(text);
}

export function validLaunchUrl(value, port = 4318) {
  if (typeof value !== 'string') return false;
  const escapedPort = String(port).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^http://127\\.0\\.0\\.1:${escapedPort}/\\?token=[A-Za-z0-9_-]{43}$`).test(value);
}

export async function latestLaunchUrl(homePath, port = 4318) {
  const owner = readRuntimeRecord(homePath);
  const url = await readPrivateLaunchUrl(homePath, owner?.pid);
  if (validLaunchUrl(url, port) && sameRuntimeOwner(owner, readRuntimeRecord(homePath))) return url;
  // Already-running profiles from before the upgrade only published this line.
  const logPath = join(homePath, 'server.log');
  if (!existsSync(logPath)) return undefined;
  const file = await open(logPath, 'r');
  try {
    let position = (await file.stat()).size;
    let remainder = '';
    while (position > 0) {
      const size = Math.min(position, 65_536);
      const buffer = Buffer.alloc(size);
      position -= size;
      const { bytesRead } = await file.read(buffer, 0, size, position);
      const lines = (buffer.subarray(0, bytesRead).toString('utf8') + remainder).split('\n');
      remainder = position > 0 ? lines.shift() : '';
      for (let index = lines.length - 1; index >= 0; index--) {
        const match = /^dsh web: (\S+)\r?$/.exec(lines[index]);
        if (match && validLaunchUrl(match[1], port)) return match[1];
      }
      if (remainder.length > 1024) remainder = '\0';
    }
    return undefined;
  } finally {
    await file.close();
  }
}

function readLaunchFile(launchFile, optional = false) {
  try {
    return JSON.parse(readFileSync(launchFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (optional) return undefined;
      throw new ControlError(1, 'missing-config', `未找到配置文件：${launchFile}\n请先运行 node jarvis/dsh/setup-local.mjs 初始化。`);
    }
    throw new ControlError(1, 'invalid-config', `配置文件格式无效：${launchFile}`);
  }
}

function validLaunchProfile(profile) {
  return typeof profile === 'string' && profile.length > 0 && !['.', '..'].includes(profile) && !/[/\\\0]/.test(profile);
}

export function readLaunchConfig(homePath) {
  const resolved = resolve(homePath);
  const launchFile = join(resolved, 'launch.json');
  const config = readLaunchFile(launchFile);
  const port = Number(config?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !config.dshPackage || !validLaunchProfile(config.profile)) {
    throw new ControlError(1, 'invalid-config', `启动配置无效（port/profile/dshPackage）：${launchFile}`);
  }
  return {
    homePath: resolved, port, profile: config.profile, dshPackage: config.dshPackage,
    ...(typeof config.nodePath === 'string' ? { nodePath: config.nodePath } : {}),
  };
}

export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function defaultProbePort(port, host = '127.0.0.1') {
  return new Promise(resolveProbe => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = inUse => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(inUse);
    };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function defaultReadConflictDetail(port) {
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function psField(pid, field) {
  try {
    // macOS ps escapes non-ASCII paths in the C locale. Only lstart needs English dates.
    const env = { ...process.env };
    delete env.LC_ALL;
    if (field === 'lstart') env.LC_TIME = 'C';
    else env.LC_CTYPE = process.platform === 'darwin' ? 'UTF-8' : (env.LC_CTYPE || env.LANG || 'C.UTF-8');
    return execFileSync('ps', ['-ww', '-p', String(pid), '-o', field + '='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    }).trim();
  } catch {
    return '';
  }
}

// ps lstart on macOS reports local time to the nearest whole second.
export function startSecond(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function readRuntimeRecord(homePath) {
  const runtimeFile = join(homePath, 'runtime.json');
  if (!existsSync(runtimeFile)) return undefined;
  try {
    const record = JSON.parse(readFileSync(runtimeFile, 'utf8'));
    if (!Number.isSafeInteger(record?.pid) || record.pid <= 0) return undefined;
    return record;
  } catch {
    return undefined;
  }
}

function sameRuntimeOwner(a, b) {
  return a?.pid === b?.pid && a?.startedAt === b?.startedAt && (a?.localShutdown === 1) === (b?.localShutdown === 1);
}

export async function inspectState(homePath, deps = {}) {
  const config = readLaunchConfig(homePath);
  const {
    fetchImpl = globalThis.fetch,
    isPidAlive = defaultIsPidAlive,
    probePort = defaultProbePort,
    readConflictDetail = defaultReadConflictDetail,
  } = deps;
  const origin = `http://127.0.0.1:${config.port}/`;
  const jarvisUrl = `${origin}jarvis/`;
  const runtime = readRuntimeRecord(config.homePath);
  if (runtime && isPidAlive(runtime.pid)) {
    let response;
    try {
      response = await fetchImpl(`${jarvisUrl}api/health`, {
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      const local = runtime.localShutdown === 1;
      if (response.status === 200 || (local && response.status === 503)) {
        const health = await response.json();
        const matches = !local || (typeof runtime.startedAt === 'string' && runtime.startedAt.length > 0 &&
          health?.startedAt === runtime.startedAt && sameRuntimeOwner(runtime, readRuntimeRecord(config.homePath)));
        if (matches && health?.app === 'jarvis' && health.runtime === 'dsh' && health.pid === runtime.pid) {
          const owner = {
            pid: runtime.pid,
            startedAt: runtime.startedAt,
            ...(local ? { localShutdown: 1 } : {}),
            port: config.port,
            profile: config.profile,
            homePath: config.homePath,
            url: origin,
            jarvisUrl,
          };
          if (response.status === 200 && health.ready === true) return { status: 'running', ...owner };
          if (response.status === 503 && health.ready === false && ['draining', 'failed'].includes(health.shutdown)) {
            const detail = health.shutdown === 'failed'
              ? '任务和会话清理失败，原服务仍在。请检查运行日志后重试停止。'
              : '正在保存会话并等待后台任务安全停止，请稍后重试。';
            return { status: 'stopping', ...owner, shutdown: health.shutdown, detail };
          }
        }
      }
    } catch {
      // Fall through to port occupancy probe when health is not yet ready or refused.
    } finally {
      await response?.body?.cancel?.().catch(() => {});
    }
  }
  const occupied = await probePort(config.port);
  if (occupied) {
    return {
      status: 'conflict',
      port: config.port,
      profile: config.profile,
      homePath: config.homePath,
      url: origin,
      jarvisUrl,
      runtimePid: runtime?.pid,
      detail: readConflictDetail(config.port),
    };
  }
  return {
    status: 'stopped',
    port: config.port,
    profile: config.profile,
    homePath: config.homePath,
    url: origin,
    jarvisUrl,
    stalePid: runtime?.pid,
  };
}

async function inspectForStart(homePath, deps) {
  const state = await inspectState(homePath, deps);
  if (state.status === 'stopping') throw new ControlError(3, 'stopping', state.detail);
  return state;
}

export async function verifyLaunchUrl(url, fetchImpl = globalThis.fetch) {
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2500),
    });
    const cookie = response.headers.get('set-cookie') ?? '';
    return response.status === 303 && /^dsh-auth-[A-Za-z0-9_-]+=/.test(cookie);
  } catch {
    return false;
  } finally {
    await response?.body?.cancel?.().catch(() => {});
  }
}

export function acquireLock(homePath, deps = {}, retried = false) {
  const {
    isPidAlive = defaultIsPidAlive,
    now = Date.now,
    lockId = randomUUID(),
    staleLockMs = STALE_LOCK_MS,
  } = deps;
  const lockPath = join(homePath, 'launcher.lock');
  try {
    const fd = openSync(lockPath, 'wx');
    try {
      writeFileSync(fd, JSON.stringify({
        lockId, pid: process.pid, startedAt: new Date(now()).toISOString(),
        ...(deps.update === true ? { update: true } : {}),
      }), 'utf8');
    } finally {
      closeSync(fd);
    }
    return () => {
      try {
        const current = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (current?.lockId === lockId) unlinkSync(lockPath);
      } catch {
        // An unreadable replacement may still be getting written by a new owner.
      }
    };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let stale = false;
    try {
      const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
      const age = now() - Date.parse(existing?.startedAt ?? '');
      const validPid = Number.isInteger(existing?.pid) && existing.pid > 0;
      // A large database can take longer than a normal launch to copy. Only
      // reclaim an updater's lock once its process has actually exited.
      stale = !validPid || !isPidAlive(existing.pid) ||
        (existing.update !== true && (!Number.isFinite(age) || age > staleLockMs));
    } catch {
      try {
        const stat = lstatSync(lockPath);
        if (now() - stat.mtimeMs > UNREADABLE_LOCK_GRACE_MS) stale = true;
      } catch {
        stale = true;
      }
    }
    if (stale && !retried) {
      try { unlinkSync(lockPath); } catch {}
      return acquireLock(homePath, deps, true);
    }
    return undefined;
  }
}

export function verifyNode24Executable(bin) {
  // launchd and the worker can have different PATHs and working directories.
  // Probe the same absolute path that will be used to launch the service.
  if (typeof bin !== 'string' || !isAbsolute(bin)) {
    throw new ControlError(1, 'node-version', '请填写 Node.js 24 或更高版本的完整程序路径。');
  }
  let version;
  try {
    version = execFileSync(bin, ['-p', 'process.versions.node'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
  } catch {
    throw new ControlError(1, 'start-failed', `无法运行 Node.js，请检查程序路径和执行权限。\n${bin}`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) || Number(version.split('.')[0]) < 24) {
    throw new ControlError(1, 'node-version', '启动和更新服务需要 Node.js 24 或更高版本。');
  }
  return bin;
}

function chooseNode24(configured, { env = process.env, currentExecPath = process.execPath } = {}) {
  for (const bin of new Set([configured, env.SUPERJARVIS_NODE24, currentExecPath])) {
    if (typeof bin !== 'string' || !bin.trim()) continue;
    try { return verifyNode24Executable(bin); } catch { /* Check the next configured runtime. */ }
  }
  throw new ControlError(1, 'node-version', '找不到可用的 Node.js 24 或更高版本。请安装后在 launch.json 的 nodePath 或 SUPERJARVIS_NODE24 中填写完整程序路径。');
}

export function resolveNode24Executable(homePath, options) {
  return chooseNode24(readLaunchFile(resolve(homePath, 'launch.json'), true)?.nodePath, options);
}

function isLockHeld(homePath, { isPidAlive = defaultIsPidAlive, now = Date.now, staleLockMs = STALE_LOCK_MS } = {}) {
  const lockPath = join(homePath, 'launcher.lock');
  if (!existsSync(lockPath)) return false;
  try {
    const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
    const age = now() - Date.parse(existing?.startedAt ?? '');
    const pidAlive = Number.isInteger(existing?.pid) && isPidAlive(existing.pid);
    return pidAlive && (existing.update === true || (Number.isFinite(age) && age <= staleLockMs));
  } catch {
    try {
      return now() - lstatSync(lockPath).mtimeMs <= UNREADABLE_LOCK_GRACE_MS;
    } catch {
      return false;
    }
  }
}

function currentUpdateLock(homePath, pid) {
  try {
    const lock = JSON.parse(readFileSync(join(homePath, 'launcher.lock'), 'utf8'));
    if (lock?.update === true && lock.pid === pid) return lock;
  } catch { /* Only a fully written record can prove ownership. */ }
}

// Startup must not use the normal state reader: reconciling a dead worker
// acquires coordination.sqlite. Keep this check read-only even for direct boots.
export function assertSafeStartup(homePath, {
  launcherLockId, allowRecoveryStart = false, ownerPid = process.pid, isPidAlive = defaultIsPidAlive,
} = {}) {
  const home = resolve(homePath), dir = join(home, 'self-update');
  const recoveryRequired = () => {
    const quoted = "'" + home.replaceAll("'", "'\\''") + "'";
    return new ControlError(3, 'needs-recovery', '上次更新中断，数据尚未确认恢复。为保护数据，已取消启动。请先运行\n' +
      'node scripts/self-update-control.mjs recover --home ' + quoted);
  };
  function readRecord(name) {
    const file = join(dir, name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isFile()) throw recoveryRequired();
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw recoveryRequired();
    return value;
  }
  let state, tx;
  try {
    // A controlled recovery must finish its restore before starting, too.
    if (lstatSync(join(dir, 'restore-journal.json'), { throwIfNoEntry: false })) throw recoveryRequired();
    state = readRecord('state.json');
    tx = readRecord('transaction.json');
  } catch { throw recoveryRequired(); }
  const committed = state?.lastResult?.txId && state.lastResult.txId === (tx?.id ?? tx?.txId) &&
    ['completed', 'rolled_back', 'failed', 'cancelled'].includes(state.lastResult.status);
  const updating = !committed && ['stopping', 'backing_up', 'switching', 'starting', 'verifying', 'releasing', 'rolling_back'].includes(tx?.phase);
  const controlled = launcherLockId !== undefined || allowRecoveryStart === true;
  if (updating && !isPidAlive(tx.workerPid)) throw recoveryRequired();
  if (!controlled && (state?.needsRecovery || state?.lastResult?.needsRecovery)) throw recoveryRequired();
  if (controlled) {
    // The launcher ID must still belong to the live parent that started us.
    const lock = currentUpdateLock(home, ownerPid);
    const lockId = launcherLockId === undefined ? lock?.lockId : launcherLockId;
    if (typeof lockId !== 'string' || !lockId || lock?.lockId !== lockId ||
        !defaultIsPidAlive(ownerPid) ||
        (updating && (tx.workerPid !== ownerPid || !['starting', 'verifying', 'rolling_back'].includes(tx.phase)))) {
      throw new ControlError(3, 'owner-changed', '无法确认本次更新仍负责启动服务，已取消启动。');
    }
    return lockId;
  }
  if (updating) throw new ControlError(3, 'owner-active', '服务正在更新，请等待更新完成后再启动。');
}

// A closed listener can precede the owner's final database writes during shutdown.
function assertOwnerExited(homePath, isPidAlive = defaultIsPidAlive) {
  const current = readRuntimeRecord(homePath);
  if (current && isPidAlive(current.pid)) {
    throw new ControlError(3, 'owner-active', `原服务进程（PID ${current.pid}）尚未退出，已取消重复启动，请稍后重试。`);
  }
}

function launchCommand(config, override, currentExecPath) {
  const nodePath = override == null ? chooseNode24(config.nodePath, { currentExecPath }) : verifyNode24Executable(override);
  const installed = validLaunchProfile(config.profile) &&
    join(config.homePath, 'profiles', config.profile, 'node_modules/dsh-superagent/jarvis/dsh/launch-local.mjs');
  const launchScript = installed && existsSync(installed) ? installed : LAUNCH_LOCAL;
  const env = buildEnv({}, process.env, nodePath);
  delete env.SUPERJARVIS_UPDATE_LAUNCH_ID;
  return { nodePath, launchScript, cwd: resolve(dirname(launchScript), '../..'), env };
}

export async function startService(homePath, deps = {}) {
  const resolvedHome = readLaunchConfig(homePath).homePath;
  const {
    fetchImpl = globalThis.fetch,
    isPidAlive = defaultIsPidAlive,
    probePort = defaultProbePort,
    spawnImpl = spawn,
    timeoutMs = START_TIMEOUT_MS,
  } = deps;

  // The updater holds this lock across backup, cutover and verification.
  const launcherLockId = assertSafeStartup(resolvedHome, deps);
  const inspect = () => inspectForStart(resolvedHome, { fetchImpl, isPidAlive, probePort });
  const initial = await inspect();
  if (initial.status === 'running') {
    const loginUrl = await latestLaunchUrl(resolvedHome, initial.port);
    if (loginUrl && await verifyLaunchUrl(loginUrl, fetchImpl)) {
      return {
        status: 'already-running',
        pid: initial.pid,
        port: initial.port,
        url: initial.url,
        jarvisUrl: initial.jarvisUrl,
        loginUrl,
      };
    }
    throw new ControlError(1, 'launch-unavailable', '服务正在运行，但无法验证登录地址，请检查服务状态后重试。');
  }
  if (initial.status === 'conflict' && !isLockHeld(resolvedHome, { isPidAlive })) {
    throw new ControlError(2, 'port-conflict', `${initial.port} 端口已被其他程序占用，请释放端口后重试。${initial.detail ? `\n${initial.detail}` : ''}`);
  }

  const deadline = Date.now() + timeoutMs;
  let releaseLock;
  while (!releaseLock && launcherLockId === undefined) {
    releaseLock = acquireLock(resolvedHome, { isPidAlive });
    if (releaseLock) break;
    const state = await inspect();
    if (state.status === 'running') {
      const loginUrl = await latestLaunchUrl(resolvedHome, state.port);
      if (loginUrl && await verifyLaunchUrl(loginUrl, fetchImpl)) {
        return {
          status: 'already-running',
          pid: state.pid,
          port: state.port,
          url: state.url,
          jarvisUrl: state.jarvisUrl,
          loginUrl,
        };
      }
    }
    if (state.status === 'conflict' && !isLockHeld(resolvedHome, { isPidAlive })) {
      throw new ControlError(2, 'port-conflict', `${state.port} 端口已被其他程序占用。`);
    }
    if (Date.now() >= deadline) {
      throw new ControlError(3, 'start-timeout', '等待另一启动流程超时，请稍后检查服务状态。');
    }
    await delay(150);
  }

  try {
    const again = await inspect();
    if (again.status === 'running') {
      const loginUrl = await latestLaunchUrl(resolvedHome, again.port);
      if (loginUrl && await verifyLaunchUrl(loginUrl, fetchImpl)) {
        return {
          status: 'already-running',
          pid: again.pid,
          port: again.port,
          url: again.url,
          jarvisUrl: again.jarvisUrl,
          loginUrl,
        };
      }
    }
    if (again.status === 'conflict') {
      throw new ControlError(2, 'port-conflict', `${again.port} 端口已被其他程序占用。${again.detail ? `\n${again.detail}` : ''}`);
    }

    assertSafeStartup(resolvedHome, { launcherLockId, isPidAlive });
    assertOwnerExited(resolvedHome, isPidAlive);

    const { nodePath, launchScript, cwd, env } = launchCommand(readLaunchConfig(resolvedHome), deps.nodePath);
    if (launcherLockId) env.SUPERJARVIS_UPDATE_LAUNCH_ID = launcherLockId;
    const logs = await createSafeLogPipe(resolvedHome, nodePath);
    let child;
    let spawnError;
    let exited = false;
    let exitCode = null;
    try {
      // Opening the log pipes is asynchronous. Validate ownership again
      // before starting the new service, exactly as for a direct launch.
      assertSafeStartup(resolvedHome, { launcherLockId, isPidAlive });
      assertOwnerExited(resolvedHome, isPidAlive);
      child = spawnImpl(nodePath, [launchScript, resolvedHome], {
        cwd, env,
        detached: true,
        stdio: logs.stdio,
      });
      child.once('error', error => { spawnError = error; });
      child.once('exit', code => {
        exited = true;
        exitCode = code ?? 1;
      });
      child.unref();
      deps.onSpawn?.(child);
    } finally {
      logs.close(child?.pid);
    }

    while (Date.now() < deadline) {
      if (spawnError) throw new ControlError(1, 'start-failed', `无法启动 SuperJarvis，请检查 Node.js 路径。\n${spawnError.message}`);
      if (exited) {
        const postExit = await inspect();
        if (postExit.status === 'conflict') {
          throw new ControlError(2, 'port-conflict', `${postExit.port} 端口已被其他程序占用。${postExit.detail ? `\n${postExit.detail}` : ''}`);
        }
        throw new ControlError(1, 'start-failed', `SuperJarvis 启动后意外退出（退出码 ${exitCode}），请查看 ${join(resolvedHome, 'server.err.log')}。`);
      }
      const state = await inspect();
      if (state.status === 'running' && state.pid === child.pid) {
        const loginUrl = await latestLaunchUrl(resolvedHome, state.port);
        if (loginUrl && await verifyLaunchUrl(loginUrl, fetchImpl)) {
          return {
            status: 'started',
            pid: state.pid,
            port: state.port,
            url: state.url,
            jarvisUrl: state.jarvisUrl,
            loginUrl,
          };
        }
      }
      await delay(200);
    }
    throw new ControlError(3, 'start-timeout', `SuperJarvis 仍在启动中（PID ${child.pid}），请稍后查看 ${join(resolvedHome, 'server.log')}。`);
  } finally {
    releaseLock?.();
  }
}

function verifiedLaunchScript(script, homePath) {
  if (script === LAUNCH_LOCAL) return true;
  if (resolve(script) !== script || !script.endsWith('/jarvis/dsh/launch-local.mjs')) return false;
  const inRelease = (path, home) => path.startsWith(home + '/') || path.includes('/.artifacts/');
  if (!inRelease(script, homePath)) return false;
  try {
    const actual = realpathSync(script);
    return actual.endsWith('/jarvis/dsh/launch-local.mjs') && lstatSync(actual).isFile() &&
      (actual === LAUNCH_LOCAL || inRelease(actual, realpathSync(homePath)));
  } catch {
    return false;
  }
}

function isVerifiedJarvisProcess(state, runtime, readPsCommand) {
  if (state.status === 'running' || state.status === 'stopping') return state.pid;
  // A command line cannot establish which generation supplied the health reply.
  if (runtime?.localShutdown === 1) return undefined;
  if (!runtime || !Number.isInteger(runtime.pid)) return undefined;
  return matchesLauncherCommand(state, readPsCommand(runtime.pid)) ? runtime.pid : undefined;
}

function matchesLauncherCommand(state, cmd) {
  if (typeof cmd !== 'string') return false;
  const suffix = ` ${state.homePath}`;
  if (!cmd.endsWith(suffix)) return false;
  // ps does not quote paths containing spaces. Match known executable prefixes
  // and the complete home argument rather than splitting the command into words.
  const node = /^(?:\/\S*\/)?node(?:js)?(?= )/.exec(cmd)?.[0];
  for (const bin of [process.execPath, readLaunchConfig(state.homePath).nodePath, node]) {
    if (bin && cmd.startsWith(bin + ' ') &&
        verifiedLaunchScript(cmd.slice(bin.length + 1, -suffix.length), state.homePath)) return true;
  }
  return false;
}

export async function restartService(homePath, deps = {}) {
  // Resolve before shutdown so a missing runtime cannot take a working service offline.
  assertSafeStartup(homePath, deps);
  const { nodePath } = launchCommand(readLaunchConfig(homePath), deps.nodePath);
  await stopService(homePath, { ...deps, restarting: true });
  return startService(homePath, { ...deps, nodePath });
}

export async function stopService(homePath, deps = {}) {
  const resolvedHome = readLaunchConfig(homePath).homePath;
  const {
    fetchImpl = globalThis.fetch,
    isPidAlive = defaultIsPidAlive,
    probePort = defaultProbePort,
    readPsCommand = pid => psField(pid, 'command'),
    readPsStartedAt = pid => psField(pid, 'lstart'),
    killPid = (pid, signal) => process.kill(pid, signal),
    graceMs = 30000,
    restarting = false,
  } = deps;

  const runtime = readRuntimeRecord(resolvedHome);
  const updateOwner = currentUpdateLock(resolvedHome, process.pid);
  // Capture the kernel's identity before waiting for an asynchronous health
  // reply. The same PID and launcher path can belong to a replacement host.
  const started = updateOwner && runtime ? startSecond(readPsStartedAt(runtime.pid)) : null;
  const state = await inspectState(resolvedHome, { fetchImpl, isPidAlive, probePort });
  const runtimeFile = join(resolvedHome, 'runtime.json');
  const sameOwner = record => sameRuntimeOwner(record, runtime);
  const ownerChanged = () => new ControlError(2, 'owner-changed', '无法确认原服务进程身份，操作已中止。');
  if (!sameOwner(readRuntimeRecord(resolvedHome))) throw ownerChanged();
  if ((state.status === 'running' || state.status === 'stopping') && !sameOwner(state)) throw ownerChanged();

  if (state.status === 'stopped' && (!runtime || !isPidAlive(runtime.pid))) {
    if (runtime) {
      try { unlinkSync(runtimeFile); } catch {}
    }
    return { status: 'already-stopped', port: state.port, homePath: resolvedHome };
  }

  // During drain the listener may already be closed. A repeated restart waits
  // for the recorded process without sending another termination signal.
  const draining = (state.status === 'stopping' && state.shutdown === 'draining') ||
    ((restarting || runtime?.localShutdown === 1) && state.status === 'stopped');
  const targetPid = draining ? runtime.pid : isVerifiedJarvisProcess(state, runtime, readPsCommand);
  if (!targetPid) {
    if (state.status === 'stopped') throw ownerChanged();
    throw new ControlError(2, 'port-conflict', `${state.port} 端口被非 SuperJarvis 进程占用，已拒绝停止外部进程。${state.detail ? `\n${state.detail}` : ''}`);
  }

  if (targetPid !== runtime?.pid) throw ownerChanged();
  const verifyUpdateOwner = () => {
    if (!updateOwner) return;
    const registered = startSecond(runtime.startedAt);
    const exact = runtime.processStartedAt;
    // The local launcher registers after its startup claim, so a registration
    // may follow process creation but cannot precede it.
    // A detached worker can still have the server that launched it as its parent.
    if (started == null || targetPid === process.pid ||
        (exact != null && startSecond(exact) !== started) ||
        (registered == null ? exact == null : started > registered || registered - started > 30) ||
        !matchesLauncherCommand(state, readPsCommand(targetPid))) throw ownerChanged();
    const current = readRuntimeRecord(resolvedHome);
    if (!sameOwner(current) || current?.processStartedAt !== exact ||
        !updateOwner.lockId || currentUpdateLock(resolvedHome, process.pid)?.lockId !== updateOwner.lockId ||
        startSecond(readPsStartedAt(targetPid)) !== started) throw ownerChanged();
  };
  if (!draining) verifyUpdateOwner();
  try {
    if (!draining) killPid(targetPid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }

  const stopDeadline = Date.now() + graceMs;
  while (isPidAlive(targetPid) && Date.now() < stopDeadline) {
    await delay(100);
  }
  if (isPidAlive(targetPid)) {
    if (runtime.localShutdown === 1) {
      if (!sameOwner(readRuntimeRecord(resolvedHome))) throw ownerChanged();
      throw new ControlError(3, 'stop-timeout', `原服务（PID ${targetPid}）尚未确认安全停止，已保留进程及运行记录，请查看状态后重试。`);
    }
    if (restarting) throw new ControlError(3, 'stop-timeout', `原服务（PID ${targetPid}）尚未退出，已中止重启，请稍后重试。`);
    // Health sampled before SIGTERM cannot establish ownership after the grace period.
    if (!sameOwner(readRuntimeRecord(resolvedHome)) || !isVerifiedJarvisProcess({ homePath: resolvedHome }, runtime, readPsCommand)) throw ownerChanged();
    verifyUpdateOwner();
    try {
      killPid(targetPid, 'SIGKILL');
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error;
    }
    const killDeadline = Date.now() + 1000;
    while (isPidAlive(targetPid) && Date.now() < killDeadline) {
      await delay(50);
    }
  }

  if (isPidAlive(targetPid)) throw new ControlError(3, 'stop-timeout', `服务（PID ${targetPid}）尚未确认退出，请核查运行状态。`);
  const latestRuntime = readRuntimeRecord(resolvedHome);
  if (latestRuntime && !sameOwner(latestRuntime)) throw ownerChanged();
  if (latestRuntime) {
    try { unlinkSync(runtimeFile); } catch {}
  }

  return { status: 'stopped', pid: targetPid, port: state.port, homePath: resolvedHome };
}

function escapeAppleScriptString(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

function notifyMac(title, message) {
  if (process.platform !== 'darwin') return;
  try {
    const script = `display notification "${escapeAppleScriptString(message)}" with title "${escapeAppleScriptString(title)}"`;
    const child = spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {}
}

function alertMacWithLogOption(title, message, homePath) {
  if (process.platform !== 'darwin') return;
  try {
    const safeMsg = redactTokens(message);
    const script = `display dialog "${escapeAppleScriptString(safeMsg)}" with title "${escapeAppleScriptString(title)}" buttons {"查看日志", "确定"} default button "确定" with icon caution`;
    const out = execFileSync('osascript', ['-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out.includes('button returned:查看日志')) {
      spawn('open', [homePath], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

function openBrowserUrl(loginUrl, { appMode = false } = {}) {
  const chromeBin = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const [cmd, args] = appMode && existsSync(chromeBin)
    ? [chromeBin, [`--app=${loginUrl}`]]
    : ['open', [loginUrl]];
  return new Promise((resolveOpen, rejectOpen) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.once('error', error => rejectOpen(error));
    child.once('spawn', () => {
      child.unref();
      resolveOpen();
    });
  });
}

export function buildOpenTargetUrl(loginUrl, { dshMode = false } = {}) {
  if (!loginUrl || dshMode) return loginUrl;
  return loginUrl.includes('#') ? loginUrl : `${loginUrl}#jarvis-fullscreen`;
}

export async function openService(homePath, options = {}, deps = {}) {
  const {
    gui = false,
    appMode = false,
    dshMode = false,
    noBrowser = process.env.SUPERJARVIS_NO_BROWSER === '1',
  } = options;
  const { openBrowser = openBrowserUrl, ...serviceDeps } = deps;
  const resolvedHome = readLaunchConfig(homePath).homePath;
  try {
    const preState = await inspectForStart(resolvedHome, serviceDeps);
    if (preState.status === 'stopped' && gui && !noBrowser) {
      notifyMac('SuperJarvis', '正在启动后台服务，就绪后自动打开…');
    }
    const result = await startService(resolvedHome, serviceDeps);
    if (!noBrowser) {
      await openBrowser(buildOpenTargetUrl(result.loginUrl, { dshMode }), { appMode });
    }
    return result;
  } catch (error) {
    if (gui && !noBrowser) {
      alertMacWithLogOption('SuperJarvis 启动失败', error instanceof Error ? error.message : String(error), resolvedHome);
    }
    throw error;
  }
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function launchAgentPlistPath() {
  return join(homedir(), 'Library/LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

export function renderLaunchAgentPlist(homePath, currentExecPath = process.execPath) {
  const resolvedHome = resolve(homePath);
  // Allow rendering before profile setup. setAutostart validates the
  // complete launch configuration before installing anything.
  const config = readLaunchFile(join(resolvedHome, 'launch.json'), true);
  const { nodePath, launchScript, cwd, env } = launchCommand({ ...config, homePath: resolvedHome }, undefined, currentExecPath);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(launchScript)}</string>
    <string>${escapeXml(resolvedHome)}</string>
    <string>--launch-agent</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(env.PATH)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`;
}

function guiDomain() {
  return `gui/${process.getuid()}`;
}

export function autostartStatus() {
  if (process.platform !== 'darwin') {
    throw new ControlError(1, 'unsupported-platform', '登录自启仅支持 macOS。');
  }
  const plistPath = launchAgentPlistPath();
  const installed = existsSync(plistPath);
  const loaded = spawnSync('launchctl', ['print', `${guiDomain()}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' }).status === 0;
  return { enabled: installed, loaded, plistPath, label: LAUNCH_AGENT_LABEL };
}

export function setAutostart(homePath, enabled) {
  if (process.platform !== 'darwin') {
    throw new ControlError(1, 'unsupported-platform', '登录自启仅支持 macOS。');
  }
  const resolvedHome = readLaunchConfig(homePath).homePath;
  const plistPath = launchAgentPlistPath();
  const domain = guiDomain();
  if (!enabled) {
    spawnSync('launchctl', ['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
    if (existsSync(plistPath)) unlinkSync(plistPath);
    return { enabled: false, loaded: false, plistPath, label: LAUNCH_AGENT_LABEL };
  }
  mkdirSync(dirname(plistPath), { recursive: true });
  const temp = `${plistPath}.${randomUUID()}.tmp`;
  writeFileSync(temp, renderLaunchAgentPlist(resolvedHome), 'utf8');
  renameSync(temp, plistPath);
  spawnSync('launchctl', ['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
  const res = spawnSync('launchctl', ['bootstrap', domain, plistPath], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new ControlError(1, 'launchctl-failed', `注册登录自启失败：${res.stderr || res.stdout || res.status}`);
  }
  return { enabled: true, loaded: true, plistPath, label: LAUNCH_AGENT_LABEL };
}

export async function readRedactedLogs(homePath, lines = 40) {
  const resolvedHome = readLaunchConfig(homePath).homePath;
  return {
    homePath: resolvedHome,
    serverLog: readServerLogTail(join(resolvedHome, 'server.log'), lines),
    serverErrLog: readServerLogTail(join(resolvedHome, 'server.err.log'), lines),
  };
}

async function runMenu(homePath) {
  if (process.platform !== 'darwin') {
    throw new ControlError(1, 'unsupported-platform', '交互菜单仅支持 macOS。');
  }
  const state = await inspectState(homePath);
  const auto = autostartStatus();
  const toggleAuto = auto.enabled ? '关闭登录自启' : '开启登录自启';
  const toggleRun = state.status === 'running' || state.status === 'stopping' ? '停止服务' : '启动服务';
  const items = ['打开 SuperJarvis', '重启服务', toggleRun, '查看状态', '打开日志目录', toggleAuto];
  const listLiteral = items.map(item => `"${escapeAppleScriptString(item)}"`).join(', ');
  const summary = state.status === 'stopping' ? state.detail : state.status === 'running'
    ? `运行中（PID ${state.pid}，端口 ${state.port}）`
    : state.status === 'conflict'
      ? `端口 ${state.port} 冲突`
      : `已停止（端口 ${state.port}）`;
  const script = `choose from list {${listLiteral}} with title "SuperJarvis 管理" with prompt "当前状态：${escapeAppleScriptString(summary)}" default items {"打开 SuperJarvis"}`;
  const chosen = execFileSync('osascript', ['-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (!chosen || chosen === 'false') return 0;

  if (chosen === '打开 SuperJarvis') {
    await openService(homePath, { gui: true });
    return 0;
  }
  if (chosen === '启动服务') {
    await startService(homePath);
    notifyMac('SuperJarvis', '后台服务已启动。');
    return 0;
  }
  if (chosen === '停止服务') {
    await stopService(homePath);
    notifyMac('SuperJarvis', '后台服务已停止。');
    return 0;
  }
  if (chosen === '重启服务') {
    notifyMac('SuperJarvis', '正在重启后台服务…');
    try {
      const started = await restartService(homePath);
      await openBrowserUrl(buildOpenTargetUrl(started.loginUrl));
    } catch (error) {
      alertMacWithLogOption('SuperJarvis 重启失败', error.message, homePath);
      throw error;
    }
    return 0;
  }
  if (chosen === '查看状态') {
    const info = [
      `状态：${summary}`,
      `工作区配置：${state.homePath}`,
      `登录自启：${auto.enabled ? '已开启' : '未开启'}`,
      `入口地址：${state.url}`,
    ].join('\n');
    const dialog = `display dialog "${escapeAppleScriptString(info)}" with title "SuperJarvis 状态" buttons {"确定"} default button "确定"`;
    execFileSync('osascript', ['-e', dialog], { stdio: 'ignore' });
    return 0;
  }
  if (chosen === '打开日志目录') {
    spawn('open', [state.homePath], { detached: true, stdio: 'ignore' }).unref();
    return 0;
  }
  if (chosen === toggleAuto) {
    const next = setAutostart(homePath, !auto.enabled);
    notifyMac('SuperJarvis', next.enabled ? '已开启登录自启。' : '已关闭登录自启。');
    return 0;
  }
  return 0;
}

function parseArgs(argv) {
  const flags = {
    home: process.env.SUPERJARVIS_HOME || DEFAULT_HOME,
    gui: false,
    appMode: false,
    dshMode: false,
    noBrowser: process.env.SUPERJARVIS_NO_BROWSER === '1',
    json: false,
    printUrl: false,
    lines: 40,
  };
  const positionals = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--home') {
      if (index + 1 >= argv.length) throw new ControlError(1, 'bad-args', '缺少 --home 参数值。');
      flags.home = argv[++index];
    } else if (arg === '--lines') {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1) throw new ControlError(1, 'bad-args', '--lines 必须为正整数。');
      flags.lines = value;
    } else if (arg === '--gui') {
      flags.gui = true;
    } else if (arg === '--app') {
      flags.appMode = true;
    } else if (arg === '--dsh') {
      flags.dshMode = true;
    } else if (arg === '--no-browser') {
      flags.noBrowser = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--print-url') {
      flags.printUrl = true;
    } else if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg.startsWith('-')) {
      throw new ControlError(1, 'bad-args', `未知参数：${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || 'open', subcommand: positionals[1], flags };
}

function printUsage() {
  console.log(`用法: superjarvis <command> [options]

命令:
  open                 确保后台运行并在浏览器打开全屏贾维斯入口（默认）
  start                仅在后台启动或复用当前实例
  stop                 安全停止当前 SuperJarvis 后台实例
  restart              停止后重新启动后台实例
  status               查看服务与登录自启状态
  logs                 查看脱敏后的近期运行日志
  autostart <on|off|status>  管理 macOS 登录自启（LaunchAgent）
  menu                 打开 macOS 快捷操作菜单
  run                  在前台运行服务（供调试或 start.sh --foreground 使用）

选项:
  --home <path>        指定 DSH_HOME 目录（默认 .artifacts/jarvis-dsh/home）
  --app                使用 Chrome App 独立窗口模式打开（可用时）
  --dsh                打开 DSH Web 原生主界面（默认打开全屏 /jarvis/）
  --no-browser         只完成启动校验，不打开浏览器
  --json               以 JSON 输出状态（不含认证 token）
  --lines <n>          logs 命令输出的末尾行数（默认 40）`);
}

function sanitizePublicResult(result) {
  const { loginUrl: _omitted, ...safe } = result;
  return safe;
}

export async function runCli(argv = process.argv.slice(2), printLogin = console.log) {
  const { command, subcommand, flags } = parseArgs(argv);
  if (flags.help || command === 'help') {
    printUsage();
    return 0;
  }

  if (command === 'open') {
    const result = await openService(flags.home, {
      gui: flags.gui,
      appMode: flags.appMode,
      dshMode: flags.dshMode,
      noBrowser: flags.noBrowser,
    });
    if (flags.json) console.log(JSON.stringify(sanitizePublicResult(result), null, 2));
    else if (!flags.gui) console.log(`SuperJarvis 就绪（PID ${result.pid}），入口：${flags.dshMode ? result.url : result.jarvisUrl}`);
    return 0;
  }

  if (command === 'start') {
    const result = await startService(flags.home);
    if (flags.printUrl) printLogin(result.loginUrl);
    else if (flags.json) console.log(JSON.stringify(sanitizePublicResult(result), null, 2));
    else console.log(`SuperJarvis ${result.status === 'already-running' ? '已在运行' : '已启动'}（PID ${result.pid}），端口 ${result.port}`);
    return 0;
  }

  if (command === 'stop') {
    const result = await stopService(flags.home);
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else if (result.status === 'already-stopped') console.log(`SuperJarvis 已处于停止状态（端口 ${result.port}）`);
    else console.log(`已停止 SuperJarvis（PID ${result.pid}）`);
    return 0;
  }

  if (command === 'restart') {
    const result = await restartService(flags.home);
    if (flags.json) console.log(JSON.stringify(sanitizePublicResult(result), null, 2));
    else console.log(`SuperJarvis 已重启（PID ${result.pid}），端口 ${result.port}`);
    return 0;
  }

  if (command === 'status') {
    const state = await inspectState(flags.home);
    const auto = process.platform === 'darwin' ? autostartStatus() : { enabled: false, loaded: false };
    const payload = { ...state, autostart: auto };
    if (flags.json) console.log(JSON.stringify(payload, null, 2));
    else {
      const label = state.status === 'stopping' ? `停止中（PID ${state.pid}）` :
        state.status === 'running' ? `运行中（PID ${state.pid}）` : state.status === 'conflict' ? '端口冲突' : '已停止';
      console.log(`状态：${label}`);
      console.log(`端口：${state.port}（${state.url}）`);
      console.log(`配置：${state.homePath}`);
      console.log(`登录自启：${auto.enabled ? '已开启' : '未开启'}${auto.loaded ? '（已加载）' : ''}`);
      if (state.detail) console.log(state.status === 'stopping' ? state.detail : `占用详情：\n${state.detail}`);
    }
    return state.status === 'conflict' ? 2 : state.status === 'stopping' ? 3 : 0;
  }

  if (command === 'logs') {
    const logs = await readRedactedLogs(flags.home, flags.lines);
    console.log(`=== server.log (${logs.homePath}) ===`);
    console.log(logs.serverLog || '(空)');
    console.log('=== server.err.log ===');
    console.log(logs.serverErrLog || '(空)');
    return 0;
  }

  if (command === 'autostart') {
    if (subcommand === 'on') {
      const status = setAutostart(flags.home, true);
      if (flags.json) console.log(JSON.stringify(status, null, 2));
      else console.log(`已开启登录自启：${status.plistPath}`);
      return 0;
    }
    if (subcommand === 'off') {
      const status = setAutostart(flags.home, false);
      if (flags.json) console.log(JSON.stringify(status, null, 2));
      else console.log('已关闭登录自启。');
      return 0;
    }
    if (!subcommand || subcommand === 'status') {
      const status = autostartStatus();
      if (flags.json) console.log(JSON.stringify(status, null, 2));
      else console.log(`登录自启：${status.enabled ? '已开启' : '未开启'}${status.loaded ? '（已加载）' : ''}（${status.plistPath}）`);
      return 0;
    }
    throw new ControlError(1, 'bad-args', `未知 autostart 子命令：${subcommand}`);
  }

  if (command === 'menu') {
    return runMenu(flags.home);
  }

  if (command === 'run') {
    assertSafeStartup(flags.home);
    if (isLockHeld(resolve(flags.home))) throw new ControlError(3, 'owner-active', '服务正在启动或更新，请稍后再试。');
    const state = await inspectForStart(flags.home);
    if (state.status === 'running') {
      console.log(`SuperJarvis 已在运行（PID ${state.pid}），端口 ${state.port}`);
      return 0;
    }
    if (state.status === 'conflict') {
      throw new ControlError(2, 'port-conflict', `${state.port} 端口已被其他程序占用。`);
    }
    assertOwnerExited(state.homePath);
    if (isLockHeld(state.homePath)) throw new ControlError(3, 'owner-active', '服务正在启动或更新，请稍后再试。');
    const { nodePath, launchScript, cwd, env } = launchCommand(readLaunchConfig(state.homePath));
    const child = spawnSync(nodePath, [launchScript, state.homePath], { cwd, env, stdio: 'inherit' });
    return child.status ?? 1;
  }

  throw new ControlError(1, 'bad-args', `未知命令：${command}（使用 --help 查看帮助）`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // --print-url is the explicit authenticated output of the start command.
  // Never exempt its diagnostics, and never print the link in the logs view.
  const output = process.stdout.write.bind(process.stdout);
  installRedactingLogFilter();
  try {
    process.exitCode = await runCli(process.argv.slice(2), url => output(url + '\n'));
  } catch (error) {
    if (error instanceof ControlError) {
      console.error(redactTokens(error.message));
      process.exitCode = error.exitCode;
    } else {
      console.error(redactTokens(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    }
  }
}
