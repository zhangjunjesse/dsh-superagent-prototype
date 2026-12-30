import { execFile, spawn } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { allocateSlotRuntimeEnv, detectPackageManager, withFileLock } from './platform-ops.mjs';
import { gitRun, inspectGitWorktreeState } from './bare-hub.mjs';
import { SharedTaskStore, containsGitRepository, rebuildable } from './shared-task-store.mjs';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const versions = new Map();
const envFiles = ['.env', '.env.local', '.env.development'];
const dependencyDirs = ['node_modules/', '.venv/', 'venv/', '.pnpm-store/'];
const identity = ['-c', 'user.name=SuperJarvis', '-c', 'user.email=superjarvis@localhost'];
const inputs = [
  'pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'uv.lock',
  'requirements*.txt', 'package.json', 'pyproject.toml', 'setup.py', 'setup.cfg', '.npmrc', '.yarnrc.yml',
  'pnpm-workspace.yaml', 'patches/**', '**/patches/**', '**/package.json', '**/pyproject.toml',
];

// Also observe the native Worker's own spawns. A process group may outlive
// its shell, including on systems which disallow process-list enumeration.
const spawned = tracingChannel('child_process.spawn').start;
const children = new Map();
const leasePrefix = 'SUPERJARVIS_SLOT_LEASE_ID=';
function observeSpawn({ process: child, options }) {
  const tag = options?.envPairs?.find(value => value.startsWith(leasePrefix));
  const set = tag && children.get(tag.slice(leasePrefix.length));
  if (!set) return;
  const entry = { child, group: !windows && options.detached, startedAt: Date.now() };
  set.add(entry);
  child.once('exit', () => {
    // Windows retains ParentProcessId even after the launcher has exited.
    if (windows) entry.exitedAt = Date.now();
    else if (!entry.group || !running(-child.pid)) set.delete(entry);
  });
}

function running(id) {
  try { process.kill(id, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function procIds() {
  return readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number);
}

async function taggedPids(leaseId) {
  const tag = leasePrefix + leaseId;
  if (windows) {
    // CIM does not expose the environment. Walk from the tagged spawns,
    // including children of exited launchers, without exporting command lines.
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine |
        Where-Object { $_.CreationDate } | ForEach-Object {
          $time = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()
          $marked = [int](($_.CommandLine -split '\\s+') -contains $env:SJ_PROCESS_TAG)
          "$($_.ProcessId) $($_.ParentProcessId) $time $marked"
        }`], { env: { ...process.env, SJ_PROCESS_TAG: tag }, windowsHide: true, timeout: 10_000 });
    const processes = stdout.trim().split(/\r?\n/).map(line => line.split(' ').map(Number));
    if (!processes.every(row => row.length === 4 && row.every(Number.isSafeInteger))) {
      throw new Error('无法确认工作目录中的程序是否已停止，请稍后再试');
    }
    const parents = new Map(), ids = new Set();
    for (const { child, startedAt, exitedAt } of children.get(leaseId) ?? []) {
      if (child.pid > 1) parents.set(child.pid, { startedAt, exitedAt });
    }
    // Creation times bound ownership if Windows has reused a PID.
    for (const [pid, parent, startedAt, marked] of processes.sort((a, b) => a[2] - b[2])) {
      const owner = parents.get(parent);
      if (marked || (owner && startedAt >= owner.startedAt && startedAt <= (owner.exitedAt ?? Infinity))) {
        ids.add(pid);
        parents.set(pid, { startedAt });
      }
    }
    return [...ids];
  }
  if (process.platform === 'linux') return procIds().filter(pid => {
    try { return readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0').includes(tag); }
    catch { return false; } // Process exited, or belongs to another user.
  });
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await exec('/bin/ps', ['-Eww', '-U', String(process.getuid()), '-o', 'pid=,command='],
        { timeout: 1500, maxBuffer: 32 * 1024 * 1024 });
      return stdout.split('\n').filter(row => row.split(' ').includes(tag)).map(row => parseInt(row, 10));
    } catch { /* Sandbox denies ps. Retain in-process tracking and group ownership. */ }
  }
  return [];
}

async function stopSubprocesses(leaseId) {
  const ids = new Set(await taggedPids(leaseId));
  for (const { child, group } of children.get(leaseId) ?? []) {
    // A detached group can still exist after its leader exits. Do not act
    // on a newly started process which reused that leader's PID.
    if ((child.exitCode != null || child.signalCode != null) && (windows || running(child.pid))) continue;
    if (child.pid > 1) ids.add(group ? -child.pid : child.pid);
  }
  for (const id of ids) if (!Number.isSafeInteger(id) || Math.abs(id) <= 1 || Math.abs(id) === process.pid) ids.delete(id);
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const id of ids) {
      try {
        if (windows) await exec('taskkill.exe', ['/PID', String(id), '/T', '/F'], { windowsHide: true, timeout: 3000 });
        else process.kill(id, signal);
      } catch (error) { if (running(id)) throw error; }
    }
    for (let i = 0; i < 20; i++) {
      for (const id of ids) if (!running(id)) ids.delete(id);
      if (!ids.size) return;
      await sleep(25);
    }
  }
  throw new Error('工作目录还有程序在运行，暂时不能交给下一个任务');
}

async function run(command, args, cwd, env, signal) {
  // Package manager launchers are .cmd files on Windows. Only fixed tool names
  // and flags from the tables below go through cmd.exe.
  if (windows && ['pnpm', 'npm', 'yarn'].includes(command)) {
    args = ['/d', '/s', '/c', [command, ...args].join(' ')];
    command = 'cmd.exe';
  }
  const timeout = AbortSignal.timeout(600_000);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, detached: !windows,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout = (stdout + data).slice(-65536); });
    child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-65536); });
    child.once('error', reject);
    child.once('exit', code => {
      child.stdout.destroy();
      child.stderr.destroy();
      if (code === 0) resolve({ stdout });
      else reject(new Error(stderr.trim() || stdout.trim() || '工作目录准备命令执行失败'));
    });
  });
}

async function managerVersion(manager, cwd, env, onlineFallback = false) {
  if (!manager) return '';
  const packageFile = join(cwd, 'package.json');
  const declared = existsSync(packageFile) ? JSON.parse(readFileSync(packageFile, 'utf8')).packageManager : null;
  const binary = manager === 'pip' ? (windows ? 'python' : 'python3') : manager;
  const path = env.PATH ?? env.Path ?? '';
  const executable = path.split(delimiter).flatMap(dir =>
    (windows ? ['.exe', '.cmd'] : ['']).map(ext => join(dir, binary + ext))).find(existsSync);
  const stamp = executable && statSync(executable, { bigint: true }).mtimeNs.toString();
  const id = JSON.stringify([declared, executable, stamp, env.COREPACK_HOME, env.HOME, manager]);
  if (versions.has(id)) return versions.get(id);
  // Corepack can fetch a distribution even for --version.
  const probeEnv = onlineFallback ? env : { ...env, COREPACK_ENABLE_NETWORK: '0', YARN_ENABLE_NETWORK: '0' };
  const version = (await run(binary, ['--version'], cwd, probeEnv)).stdout.trim();
  versions.set(id, version);
  return version;
}

async function environmentKeys(slotDir, {
  pkgManager = detectPackageManager(slotDir), env = process.env, onlineFallback = false, commitSha,
} = {}) {
  const hash = createHash('sha256');
  const version = await managerVersion(pkgManager, slotDir, env, onlineFallback);
  hash.update(JSON.stringify([process.versions.modules, process.platform, process.arch, pkgManager, version]));
  const names = (await gitRun(slotDir, ['ls-files', '-z', '--', ...inputs])).split('\0').filter(Boolean);
  // Include local package manager settings even if the repository ignores them.
  for (const name of inputs) if (!name.includes('*') && existsSync(join(slotDir, name))) names.push(name);
  for (const name of [...new Set(names)].sort()) {
    const path = join(slotDir, name);
    if (!existsSync(path)) continue; // file outside a sparse checkout
    const data = await readFile(path);
    hash.update(JSON.stringify([name, data.length]));
    hash.update(data);
  }
  const dependencyKey = hash.digest('hex');
  const project = pkgManager === 'pip' &&
    ['setup.py', 'pyproject.toml'].some(name => existsSync(join(slotDir, name)));
  if (!project) return { dependencyKey, envKey: dependencyKey };
  // pip install . copies Python sources into the environment. The dependency
  // metadata can stay identical even though that copy is now out of date.
  const revision = commitSha ?? (await gitRun(slotDir, ['rev-parse', 'HEAD'])).trim();
  const envKey = createHash('sha256').update(JSON.stringify([dependencyKey, revision])).digest('hex');
  return { dependencyKey, envKey, project };
}

export async function computeEnvKey(slotDir, options) {
  return (await environmentKeys(slotDir, options)).envKey;
}

// A valid input hash alone cannot prove that an install survived. Record
// output identities in the worktree's own Git metadata, outside git clean.
// A cache hit does not walk the dependency tree or invoke an installer.
function installState(slot, envKey, manager) {
  const outputs = {
    pnpm: ['node_modules', 'node_modules/.modules.yaml', 'node_modules/.pnpm'],
    npm: ['node_modules', 'node_modules/.package-lock.json'],
    yarn: ['node_modules', '.pnp.cjs', '.yarn/install-state.gz'],
    uv: ['.venv', '.venv/pyvenv.cfg'],
    pip: ['.venv', '.venv/pyvenv.cfg'],
  }[manager] ?? [];
  return JSON.stringify([envKey, ...outputs.map(name => {
    const stat = lstatSync(join(slot, name), { bigint: true, throwIfNoEntry: false });
    return stat ? [String(stat.dev), String(stat.ino)] : null;
  })]);
}

async function install(slot, manager, env, onlineFallback, project, sourceOnly, signal) {
  const has = name => existsSync(join(slot, name));
  let command = manager, args, offline;
  switch (manager) {
    case 'pnpm':
      args = ['install', '--frozen-lockfile'];
      offline = ['--offline', '--prefer-offline'];
      break;
    case 'uv':
      args = ['sync', '--frozen'];
      offline = ['--offline'];
      break;
    case 'npm': {
      if (!has('package-lock.json') && !has('npm-shrinkwrap.json')) {
        const manifest = JSON.parse(await readFile(join(slot, 'package.json'), 'utf8'));
        if (!['dependencies', 'devDependencies', 'optionalDependencies', 'workspaces', 'scripts']
          .some(key => Object.keys(manifest[key] ?? {}).length)) return false;
        throw new Error('请先生成 package-lock.json，以便按锁文件安装依赖');
      }
      args = ['ci', '--no-audit', '--no-fund'];
      offline = ['--offline'];
      break;
    }
    case 'yarn': {
      const classic = (await managerVersion(manager, slot, env)).startsWith('1.');
      args = ['install', classic ? '--frozen-lockfile' : '--immutable'];
      offline = classic ? ['--offline'] : [];
      break;
    }
    case 'pip':
      if (!sourceOnly) await run(windows ? 'python' : 'python3', ['-m', 'venv', '.venv'], slot, env, signal);
      command = join(slot, '.venv', windows ? 'Scripts/python.exe' : 'bin/python');
      args = ['-m', 'pip', 'install', '--disable-pip-version-check'];
      if (sourceOnly) args.push('--force-reinstall', '--no-deps');
      else if (has('requirements.txt')) args.push('-r', 'requirements.txt');
      if (project || !has('requirements.txt')) args.push('.');
      offline = ['--no-index'];
      break;
    default: return false;
  }
  try {
    await run(command, [...args, ...offline], slot, {
      ...env, COREPACK_ENABLE_NETWORK: '0', YARN_ENABLE_NETWORK: '0',
    }, signal);
  } catch (cause) {
    if (!onlineFallback || signal?.aborted) throw cause;
    await run(command, args, slot, env, signal);
  }
  return true;
}

async function replace(path, data) {
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

async function syncEnv(slot, source, restored) {
  const tracked = new Set((await gitRun(slot, ['ls-files', '-z', '--', ...envFiles,
    '.sj-env-key', '.sj-runtime'])).split('\0').filter(Boolean));
  if ([...tracked].some(name => name.startsWith('.sj-'))) throw new Error('项目文件与工作区运行目录重名');
  for (const name of envFiles) {
    if (tracked.has(name) || restored?.has(name)) continue;
    const from = source && join(source, name), to = join(slot, name);
    const existing = lstatSync(to, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error(name + ' 不是普通文件');
    if (from && lstatSync(from, { throwIfNoEntry: false })?.isFile()) {
      const data = await readFile(from);
      if (existing && data.equals(await readFile(to))) continue;
      await replace(to, data);
    } else if (existing) await rm(to); // never leak a previous lease's local settings
  }
}

async function prepareWorktree(hub, slot, commitSha, subpath, source, verifySlot, previousHead, publication) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitSha)) throw new Error('请提供完整的提交编号');
  const git = args => gitRun(slot, args);
  if (!previousHead) {
    await mkdir(dirname(slot), { recursive: true });
    await withFileLock(join(hub, 'meta.lock'), async () => {
      const exclude = join(hub, 'info/exclude');
      const patterns = (await readFile(exclude, 'utf8')).split('\n');
      const missing = dependencyDirs.filter(pattern => !patterns.includes(pattern));
      if (missing.length) await appendFile(exclude, '\n' + missing.join('\n') + '\n');
      await gitRun(hub, ['worktree', 'prune', '--expire', 'now']);
      if (lstatSync(slot, { throwIfNoEntry: false })) throw new Error('工作目录已被占用，已保留原文件');
      await gitRun(hub, ['worktree', 'add', '--detach', '--no-checkout', slot, commitSha]);
      verifySlot({ created: true });
    });
  } else {
    verifySlot({ expectedHead: previousHead });
    if (existsSync(join(slot, '.gitmodules'))) {
      // A changed gitlink would look dirty between checkout and submodule
      // update. Let Git refuse deinit if the submodule has local edits.
      const raw = await git(['diff', '--raw', '--no-renames', '--diff-filter=DTM', '-z', 'HEAD', commitSha, '--']);
      const rows = raw.split('\0'), removed = [];
      for (let i = 0; i < rows.length - 1; i += 2) {
        if (rows[i].startsWith(':160000 ')) removed.push(rows[i + 1]);
      }
      if (removed.length) await withFileLock(join(hub, 'submodules.lock'), () =>
        git(['--literal-pathspecs', 'submodule', 'deinit', '--', ...removed]));
    }
  }
  if (subpath) {
    await withFileLock(join(hub, 'meta.lock'), () => git(['sparse-checkout', 'set', '--cone', '--', subpath]));
  } else {
    const sparse = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'info/sparse-checkout'])).trim();
    if (existsSync(sparse)) await git(['sparse-checkout', 'disable']);
  }
  // Never use the newly requested SHA as proof of the previous lease's
  // baseline. Recheck after sparse checkout and again after checkout.
  verifySlot({ expectedHead: previousHead });
  await git(['checkout', '--force', '--detach', commitSha]);
  verifySlot({ expectedHead: commitSha, checkedOut: true });
  await syncSubmodules(hub, slot, source, () => verifySlot({ expectedHead: commitSha }), false, publication);
  return (await git(['rev-parse', '--absolute-git-dir'])).trim();
}

async function syncSubmodules(hub, slot, source, verifySlot, scrub = false, publication) {
  if (existsSync(join(slot, '.gitmodules'))) {
    // Detached slots have no upstream. Resolve relative submodule URLs from
    // the supplied project, never from the neighbouring slots. Keep Git's
    // transport permissions and serialize writes to the shared config.
    const origin = source ? ['-c', 'remote.origin.url=' + source] : [];
    await withFileLock(join(hub, 'submodules.lock'), async () => {
      if (publication) await fetchPublishedModules(publication, slot, origin);
      await gitRun(slot, [...origin, 'submodule', 'sync', '--recursive']);
      // Only a scrub of fully inspected, clean nested worktrees can force a
      // gitlink back to the parent's pinned revision.
      await gitRun(slot, [...origin, 'submodule', 'update', '--init', '--recursive', '--checkout',
        ...(scrub ? ['--force'] : [])]);
      verifySlot();
    }, { timeoutMs: 240_000 });
  }
}

// In-process releases wake the oldest waiter synchronously. Other processes
// use the same SQLite order, with a short poll to notice a remote release.
const pending = new Map();
function wake(key) {
  pending.get(key)?.values().next().value?.();
}

async function reserve(store, request, { waitForSlot, queueTimeoutMs, onQueueWait, signal, maxWaiters }) {
  signal?.throwIfAborted();
  try { return store.reserveSlot(request); }
  catch (error) {
    if (error.code !== 'SLOT_POOL_BUSY' || !waitForSlot || !queueTimeoutMs) throw error;
  }
  const key = join(store.dataRoot, request.projectKey);
  const start = Date.now(), until = start + queueTimeoutMs;
  const { id, position } = store.queueSlot(request.projectKey, until, maxWaiters);
  const queue = pending.get(key) ?? new Map();
  pending.set(key, queue);
  try {
    onQueueWait?.({ position, waitedMs: 0 });
    let reported = start;
    for (;;) {
      signal?.throwIfAborted();
      const remaining = until - Date.now();
      if (remaining <= 0) throw Object.assign(new Error('等待工作目录超时，请稍后再试'), { code: 'SLOT_QUEUE_TIMEOUT' });
      if (onQueueWait && Date.now() - reported >= 5000) {
        reported = Date.now();
        onQueueWait({ position: store.slotWaitPosition(request.projectKey, id), waitedMs: reported - start });
        signal?.throwIfAborted();
      }
      try { return store.reserveSlot({ ...request, waiterId: id }); }
      catch (error) { if (error.code !== 'SLOT_POOL_BUSY') throw error; }
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(remaining, 150));
        queue.set(id, done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  } finally {
    store.cancelSlotWait(id);
    queue.delete(id);
    if (!queue.size) pending.delete(key);
    wake(key);
  }
}

async function prepareDependencies(slotPath, gitDir, env, options) {
  let depsInstalled = false, installDurationMs = 0;
  if (options.skipInstall || options.lightweightReadOnly) return { envKey: null, depsInstalled, installDurationMs };
  const { onlineFallback, commitSha, signal } = options;
  const pkgManager = detectPackageManager(slotPath);
  const { dependencyKey, envKey, project } = await environmentKeys(slotPath, { pkgManager, env, onlineFallback, commitSha });
  const marker = join(slotPath, '.sj-env-key');
  const stateFile = join(gitDir, 'sj-install.json');
  const previous = lstatSync(marker, { throwIfNoEntry: false })?.isFile() ? await readFile(marker, 'utf8') : null;
  const state = existsSync(stateFile) ? await readFile(stateFile, 'utf8') : null;
  const reusable = state === installState(slotPath, dependencyKey, pkgManager);
  if (previous !== envKey || !reusable) {
    // Invalidate before trying. A failed install can leave a partly replaced environment.
    await rm(marker, { force: true });
    const installing = performance.now();
    depsInstalled = await install(slotPath, pkgManager, env, onlineFallback, project, project && previous && reusable, signal);
    if (depsInstalled) installDurationMs = performance.now() - installing;
    await replace(stateFile, installState(slotPath, dependencyKey, pkgManager));
    await replace(marker, envKey);
  }
  return { envKey, depsInstalled, installDurationMs };
}

async function prepareProject(db, { leaseId, slotPath, commitSha, env }, command, signal) {
  if (!command?.trim()) return;
  const digest = createHash('sha256').update(command).digest('hex');
  const key = [leaseId, commitSha, digest];
  db.prepare("INSERT INTO slot_preparations VALUES (?,?,?,'running',?,NULL)").run(...key, Date.now());
  let status = 'failed';
  try {
    if (windows) await run('cmd.exe', ['/d', '/s', '/c', command], slotPath, env, signal);
    else await run('/bin/sh', ['-c', command], slotPath, env, signal);
    status = 'completed';
  } finally {
    db.prepare('UPDATE slot_preparations SET status=?,completedAt=? WHERE leaseId=? AND commitSha=? AND prepareDigest=?')
      .run(status, Date.now(), ...key);
  }
}

async function clearStaleLock(slotPath) {
  const index = (await gitRun(slotPath, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
  const path = index + '.lock';
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) return;
  let busy = !before.isFile();
  if (process.platform === 'linux') {
    busy ||= procIds().some(pid => {
      const root = '/proc/' + pid + '/fd';
      try {
        return readdirSync(root).some(fd => {
          try { return readlinkSync(join(root, fd)) === path; }
          catch { return false; }
        });
      } catch { return false; }
    });
  } else if (windows) {
    // Open exclusively. Do not remove the lock when the probe cannot run.
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference="Stop"; [IO.File]::Open($env:SJ_LOCK_PATH,"Open","ReadWrite","None").Dispose()'],
    { env: { ...process.env, SJ_LOCK_PATH: path }, windowsHide: true, timeout: 3000 });
  } else {
    try { await exec('lsof', ['-nP', '-Fp', '--', path], { timeout: 3000 }); busy = true; }
    catch (error) { if (error.code !== 1 || error.stderr?.trim()) throw error; }
  }
  const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!now) return;
  if (busy || now.dev !== before.dev || now.ino !== before.ino || now.ctimeNs !== before.ctimeNs) {
    throw new Error('Git 仍在使用工作目录，请稍后再试');
  }
  await unlink(path);
}

// Git status collapses a whole ignored directory into a single entry. Never
// give a directory's previous contents permission to remove a new file in it.
// This list only opts a path into taking a safety snapshot on explicit release.
// Neither snapshot coverage nor deletion permission can be inferred from a name.
const buildOutput = /^(?:(?:packages|apps)\/[^/]+\/)?(?:dist|build|coverage|test-results|playwright-report|\.eslintcache|\.next|\.nyc_output|\.vitest)(?:\/|$)/;
const managed = ['.sj-env-key', '.pnp.cjs', '.yarn/install-state.gz', ...envFiles];
const omitCaches = [...dependencyDirs, '.git/'].map(dir => ':(exclude,glob)**/' + dir + '**');

function stamp(slot, name) {
  const stat = lstatSync(join(slot, name), { bigint: true });
  if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('有无法保存的文件，请检查工作目录');
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function otherNames(slot, ignored = false) {
  const output = await gitRun(slot, ['ls-files', '--others', ...(ignored ? ['-i', '--exclude-standard'] : []),
    '-z', '--', ...omitCaches]);
  if (output.includes('\uFFFD')) throw new Error('文件名无法完整读取，已保留原文件');
  return output.split('\0').filter(Boolean);
}

async function fileManifest(slot) {
  const manifest = new Map();
  const ignored = new Set(await otherNames(slot, true));
  for (const name of await otherNames(slot)) {
    const path = join(slot, name), before = stamp(slot, name);
    const stat = lstatSync(path);
    const digest = createHash('sha256');
    if (stat.isSymbolicLink()) digest.update(readlinkSync(path, 'buffer'));
    else for await (const data of createReadStream(path)) digest.update(data);
    if (stamp(slot, name) !== before) throw new Error('核对期间工作目录又有改动，已保留原文件');
    manifest.set(name, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: digest.digest('hex'), stamp: before,
      ignored: ignored.has(name) });
  }
  return manifest;
}

function baselineFor(db, leaseId) {
  const row = db.prepare('SELECT manifest FROM slot_file_baselines WHERE leaseId=?').get(leaseId);
  return new Map(row && JSON.parse(row.manifest));
}

function changedFiles(manifest, baseline) {
  return [...manifest].filter(([name, current]) => {
    const prior = baseline.get(name);
    return !prior || prior.restored || prior.sha256 !== current.sha256 || prior.stamp !== current.stamp ||
      prior.ignored !== current.ignored;
  });
}

function checkManifest(slot, names, manifest, exact = false) {
  if (exact && names.length !== manifest.size) throw new Error('保存后工作目录又有改动，已保留原文件');
  for (const name of names) {
    const prior = manifest.get(name);
    if (!prior || prior.stamp !== stamp(slot, name)) throw new Error('保存后工作目录又有改动，已保留原文件');
  }
}

function ignoredRef(ref) {
  return 'refs/sj/wip-ignored/' + createHash('sha256').update(ref).digest('hex');
}

// The first parent preserves the checkout, the second preserves the index.
// Ignored files are private to the checkpoint, never reachable through a
// published revision. A separate index keeps their names out of git status.
async function checkpointTrees(db, { slotPath, leaseId }) {
  const git = async (args, env) => (await gitRun(slotPath, args, { env })).trim();
  const index = await git(['write-tree']);
  const manifest = await fileManifest(slotPath);
  const changed = changedFiles(manifest, db ? baselineFor(db, leaseId) : new Map());
  const ignored = [], untracked = [];
  for (const [name, file] of changed) (file.ignored ? ignored : untracked).push(name);
  const file = join(await git(['rev-parse', '--absolute-git-dir']), 'sj-save-' + randomUUID());
  const env = { GIT_INDEX_FILE: file };
  const add = paths => gitRun(slotPath, ['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
    { env, input: paths.join('\0') + '\0' });
  try {
    await git(['read-tree', index], env);
    await git(['add', '-u', '--', '.'], env);
    // A submodule with ignore=all can advance without appearing in add -u.
    // Bind its actual checkout to the saved work tree, leaving the user's
    // index untouched. This also handles a local commit made only in the SDK.
    for (const { path, indexSha, admin } of await moduleLinks(slotPath)) {
      const head = await ownedModule(join(slotPath, path), admin);
      if (head && head !== indexSha) await git(['update-index', '--cacheinfo', '160000', head, path], env);
    }
    if (untracked.length) await add(untracked);
    const tree = await git(['write-tree'], env);
    let ignoredTree = null;
    if (ignored.length) {
      await git(['read-tree', '--empty'], env);
      await add(ignored);
      ignoredTree = await git(['write-tree'], env);
    }
    checkManifest(slotPath, await otherNames(slotPath), manifest, true);
    return { index, tree, ignoredTree, manifest };
  } finally { await rm(file, { force: true }); }
}

// Recovery inspection only accepts clean modules. A checkpoint may also
// contain edits, but still needs to prove ownership of every nested Git
// directory, including modules whose registered name differs from the path.
const moduleError = () => new Error('无法确认子模块的目录或保存内容，已保留原文件');
const safePart = value => value && !/[\\:\0\r\n]/.test(value) &&
  value.split('/').every(name => name && name !== '.' && name !== '..' && name !== '.git');
const hashName = value => createHash('sha256').update(value).digest('hex');

async function moduleLinks(dir) {
  if (!existsSync(join(dir, '.gitmodules'))) return [];
  const index = await gitRun(dir, ['ls-files', '--stage', '-z']);
  const links = [...index.matchAll(/(?:^|\0)160000 ([0-9a-f]+) 0\t([^\0]+)/g)];
  if (!links.length) return [];
  const names = await moduleNames(dir, ':.gitmodules');
  const admin = (await gitRun(dir, ['rev-parse', '--absolute-git-dir'])).trim();
  return links.map(([, indexSha, path]) => {
    const name = names.get(path);
    if (!name || path.includes('\uFFFD')) throw moduleError();
    return { path, indexSha, admin: join(admin, 'modules', name) };
  });
}

async function moduleNames(dir, blob) {
  const settings = await gitRun(dir, ['config', '-z', '--blob', blob, '--get-regexp', '^submodule\\..*\\.path$']);
  const names = new Map();
  for (const entry of settings.split('\0').filter(Boolean)) {
    const [, name, path] = /^submodule\.(.+)\.path\n(.+)$/.exec(entry) ?? [];
    if (!safePart(name) || !safePart(path) || names.has(path)) throw moduleError();
    names.set(path, name);
  }
  return names;
}

async function ownedModule(dir, admin) {
  const node = lstatSync(dir, { throwIfNoEntry: false });
  if (!node || (node.isDirectory() && !readdirSync(dir).length)) return;
  const physical = file => realpathSync.native(file).normalize('NFC');
  if (!node.isDirectory() || physical(dir) !== dir.normalize('NFC') ||
      !lstatSync(join(dir, '.git')).isFile() || physical(admin) !== admin.normalize('NFC') ||
      existsSync(join(admin, 'index.lock'))) throw moduleError();
  const [git, common, root, head] = (await gitRun(dir, ['rev-parse', '--path-format=absolute',
    '--absolute-git-dir', '--git-common-dir', '--show-toplevel', 'HEAD'])).trim().split(/\r?\n/);
  if (physical(git) !== physical(admin) || physical(common) !== physical(admin) || physical(root) !== physical(dir) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw moduleError();
  return head;
}

async function initializedModules(dir, prefix = '', modules = []) {
  for (const { path, indexSha, admin } of await moduleLinks(dir)) {
    const child = join(dir, path);
    const headSha = await ownedModule(child, admin);
    if (!headSha) continue;
    modules.push({ path: prefix + path, headSha, indexSha });
    await initializedModules(child, prefix + path + '/', modules);
  }
  return modules;
}

function moduleArchive(store, projectKey, path) {
  if (!safePart(projectKey) || projectKey.includes('/') || !safePart(path)) throw moduleError();
  return join(store.dataRoot, 'submodules', projectKey, hashName(path) + '.git');
}

function publishedModuleRef(projectKey, headSha, path) {
  return 'refs/sj/published-submodules/' + projectKey + '/' + headSha + '/' + hashName(path);
}

async function withModuleArchive(archive, sha, action) {
  for (const path of [dirname(dirname(archive)), dirname(archive), archive]) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw moduleError();
  }
  return withFileLock(join(archive, 'archive.lock'), async () => {
    if (!existsSync(join(archive, 'HEAD'))) await gitRun(archive, ['init', '--bare', '--quiet',
      '--object-format=' + (sha.length === 64 ? 'sha256' : 'sha1'), '.']);
    if ((await gitRun(archive, ['--git-dir=.', 'rev-parse', '--is-bare-repository'])).trim() !== 'true' ||
        existsSync(join(archive, 'objects/info/alternates'))) throw moduleError();
    return action();
  });
}

// A deinitialized checkout retains its object database in the worktree's
// gitdir. Publication can also run after the checkout was already returned.
function moduleRoots(hub, slotPath) {
  const roots = [hub];
  if (slotPath) {
    const link = join(slotPath, '.git');
    if (lstatSync(link, { throwIfNoEntry: false })?.isFile() && realpathSync.native(link) === link) {
      const target = /^gitdir: (.+)$/m.exec(readFileSync(link, 'utf8'))?.[1];
      const admin = target && resolve(slotPath, target);
      if (admin && dirname(admin) === join(hub, 'worktrees')) roots.unshift(admin);
    }
  }
  return roots;
}

function moduleSource(parent, url) {
  if (!url || !/^\.\.?\//.test(url)) return url;
  if (!parent) return;
  if (/^[a-z]+:\/\//i.test(parent)) return new URL(url, parent + '/').href;
  if (/^(?:[^/]+@)?[^/:]+:/.test(parent) && !/^[a-z]:[\\/]/i.test(parent)) {
    const colon = parent.indexOf(':');
    const path = new URL(url, 'ssh://git/' + parent.slice(colon + 1) + '/').pathname;
    return parent.slice(0, colon + 1) + path.slice(1);
  }
  return resolve(parent, url);
}

async function obtainModuleCommit(archive, sha, admins, source) {
  const hasCommit = async () => {
    try { return (await gitRun(archive, ['cat-file', '-t', sha])).trim() === 'commit'; }
    catch (error) { if (error.code === 128) return false; throw error; }
  };
  if (await hasCommit()) return;
  const fetch = ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--'];
  for (const admin of admins) {
    if (!existsSync(join(admin, 'HEAD')) || realpathSync.native(admin) !== admin) continue;
    try {
      await gitRun(archive, [...fetch, admin, sha]);
      if (await hasCommit()) return;
    } catch { /* Try the common module gitdir or the declared upstream. */ }
  }
  if (source && !source.startsWith('-')) {
    // Apply Git's submodule transport restrictions to the untrusted URL.
    await gitRun(archive, [...fetch, source, sha], { env: { GIT_PROTOCOL_FROM_USER: '0' } });
    if (await hasCommit()) return;
  }
  throw moduleError();
}

async function treeGitlinks(parent, sha) {
  const tree = await gitRun(parent, ['ls-tree', '-r', '-z', sha]);
  return [...tree.matchAll(/(?:^|\0)160000 commit ([0-9a-f]+)\t([^\0]+)/g)];
}

// Both publication and suspension must account for every gitlink. For a
// private snapshot the nested tree may contain further uncommitted links.
async function collectModuleLinks(context, parent, sha, roots, source, prefix = '') {
  const links = await treeGitlinks(parent, sha);
  if (!links.length) return;
  const blob = sha + ':.gitmodules';
  const names = await moduleNames(parent, blob).catch(() => { throw moduleError(); });
  for (const [, link, path] of links) {
    const name = names.get(path);
    if (!name || path.includes('\uFFFD')) throw moduleError();
    const relative = prefix + path;
    const archive = moduleArchive(context.store, context.projectKey, relative);
    const active = context.snapshots?.get(relative);
    if (active && active.headSha !== link) throw moduleError();
    const admins = roots.map(root => join(root, 'modules', name));
    const remote = await gitRun(parent, ['config', '--blob', blob, '--get', 'submodule.' + name + '.url'])
      .then(url => {
        if (!url.trim() || url.trim().startsWith('-')) throw moduleError();
        return moduleSource(source, url.trim());
      }).catch(() => { throw new Error('子模块 ' + relative + ' 的仓库地址无效，请检查后再交付。'); });
    if (!active) await withModuleArchive(archive, link, async () => {
      await obtainModuleCommit(archive, link, admins, remote).catch(() => {
        throw Object.assign(new Error('找不到子模块 ' + relative + ' 的提交，请先恢复或推送该提交后再试。'),
          { code: 'MODULE_COMMIT_MISSING' });
      });
    });
    context.links.set(relative, { archive, sha: link });
    const dir = active ? join(context.slotPath, relative) : archive;
    await collectModuleLinks(context, dir, active?.tree ?? link, admins, remote, relative + '/');
  }
}

// Fetch only the exact published gitlink. Cloning the whole archive would
// copy private checkpoint objects (including ignored files) to another ticket.
async function fetchPublishedModules(publication, parent, origin, prefix = '') {
  const { store, projectKey, commitSha } = publication;
  for (const { path, indexSha, admin } of await moduleLinks(parent)) {
    const relative = prefix + path;
    const archive = moduleArchive(store, projectKey, relative);
    if (!existsSync(archive)) continue;
    if (realpathSync.native(archive) !== archive || existsSync(join(archive, 'objects/info/alternates'))) throw moduleError();
    let ref = publishedModuleRef(projectKey, commitSha, relative);
    const published = (await gitRun(archive, ['for-each-ref', '--format=%(objectname)', ref])).trim();
    if (published && published !== indexSha) throw moduleError();
    if (!published) {
      // Another parent commit can retain the same gitlink. Accept only a
      // publication for this repository, module path and exact object.
      const refs = await gitRun(archive, ['for-each-ref', '--format=%(objectname) %(refname)',
        'refs/sj/published-submodules/' + projectKey + '/']);
      const suffix = '/' + hashName(relative);
      const match = refs.split('\n').find(row => row.startsWith(indexSha + ' ') && row.endsWith(suffix));
      if (!match) continue; // Git must still resolve the gitlink from upstream below.
      ref = match.slice(indexSha.length + 1);
    }
    const dir = await fetchArchivedModule(parent, { path, indexSha, admin }, archive, ref, origin);
    await fetchPublishedModules(publication, dir, [], relative + '/');
  }
}

async function fetchArchivedModule(parent, { path, indexSha, admin }, archive, ref, origin = []) {
  const dir = join(parent, path);
  const current = await ownedModule(dir, admin);
  const fresh = !current && !existsSync(admin);
  if (!current) {
    await gitRun(parent, [...origin, '--literal-pathspecs', 'submodule', 'init', '--', path]);
    if (fresh) {
      await mkdir(dirname(admin), { recursive: true });
      if (realpathSync.native(dirname(admin)) !== dirname(admin)) throw moduleError();
      await gitRun(parent, ['init', '--quiet', '--separate-git-dir', admin,
        '--object-format=' + (indexSha.length === 64 ? 'sha256' : 'sha1'), dir]);
    }
  }
  if (realpathSync.native(admin) !== admin || existsSync(join(admin, 'index.lock'))) throw moduleError();
  await gitRun(parent, ['--git-dir=' + admin, 'fetch', '--no-tags', '--no-recurse-submodules',
    '--no-write-fetch-head', archive, ref]);
  // Reconnect a deinitialized checkout, or complete the freshly created
  // module. The exact object is present before any upstream update runs.
  if (fresh) await gitRun(dir, ['checkout', '--detach', indexSha]);
  else await gitRun(parent, [...origin, '--literal-pathspecs', 'submodule', 'update', '--init', '--no-fetch', '--checkout', '--', path]);
  if (await ownedModule(dir, admin) !== indexSha) throw moduleError();
  return dir;
}

async function moduleTrees(slot) {
  const modules = await initializedModules(slot.slotPath);
  for (const item of modules) {
    const slotPath = join(slot.slotPath, item.path);
    const { index, tree, ignoredTree, manifest } = await checkpointTrees(null, { slotPath });
    Object.assign(item, { index, tree, ignoredTree, manifest });
  }
  return modules;
}

async function moduleBase(parent, path, dir) {
  const original = await gitRun(parent.dir, ['--literal-pathspecs', 'ls-tree', '-z', parent.base, '--', path]);
  return /^160000 commit ([0-9a-f]+)\t/.exec(original)?.[1] ??
    (await gitRun(dir, ['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' })).trim();
}

// A gitlink is only a hash. Store a private commit in the module's own
// object database and copy its full ancestry to an independent bare archive.
// Parent 1 pins HEAD, parent 2 pins the index (including a different staged
// gitlink), and an optional parent 3 pins ignored drafts.
async function archiveModules(store, slot, wipRef, workTree, source) {
  const result = [];
  const { slotPath, projectKey } = slot;
  const hub = join(store.dataRoot, 'repos', projectKey + '.git');
  const snapshots = new Map((await moduleTrees(slot)).map(({ manifest, ...item }) => [item.path, item]));
  const links = new Map();
  await collectModuleLinks({ store, projectKey, slotPath, links, snapshots }, slotPath, workTree,
    moduleRoots(hub, slotPath), source);
  if ([...snapshots.keys()].some(path => !links.has(path))) throw moduleError();
  const bases = new Map([['', { dir: slotPath, base: slot.initialSha }]]);
  for (const [path, { archive, sha: link }] of links) {
    let item = snapshots.get(path);
    if (!item) {
      // A deinitialized module has no files or index of its own to snapshot.
      // Pin the exact commit with the same two-parent format as a clean checkout.
      const tree = (await gitRun(archive, ['rev-parse', link + '^{tree}'])).trim();
      item = { path, headSha: link, indexSha: link, tree, index: tree, ignoredTree: null, deinitialized: true };
    }
    const { headSha, indexSha, index, tree, ignoredTree } = item;
    const dir = item.deinitialized ? archive : join(slotPath, path);
    // The staged link may already point at B. Compare restored contents
    // against the original parent link A, including nested modules.
    const prefix = [...bases.keys()].reverse().find(prefix => path.startsWith(prefix));
    item.baseCommitSha = await moduleBase(bases.get(prefix), path.slice(prefix.length), dir);
    bases.set(path + '/', { dir, base: item.baseCommitSha });
    const leaseRef = 'refs/sj/wip-submodules/' + slot.workRef + '/' + slot.leaseId;
    const checkpoint = hashName(wipRef);
    const commit = async (tree, message, ...parents) => (await gitRun(dir, [...identity, 'commit-tree', tree,
      ...parents.flatMap(sha => ['-p', sha]), '-m', message])).trim();
    const staged = await commit(index, 'Index', indexSha);
    const ignored = ignoredTree ? [await commit(ignoredTree, 'Ignored files')] : [];
    const sha = await commit(tree, checkpoint, headSha, staged, ...ignored);
    await withModuleArchive(archive, headSha, async () => {
      // A crash after the archive write can leave this ref in place.
      // Reuse only a commit with the identical trees and parent links.
      // A live lease may stage several separate reports. Keep the first ref
      // immutable and reserve a separate name for each later checkpoint.
      const first = (await gitRun(archive, ['for-each-ref', '--format=%(subject)', leaseRef])).trim();
      const ref = !first || first === checkpoint ? leaseRef : leaseRef + '-' + checkpoint;
      const prior = (await gitRun(archive, ['for-each-ref', '--format=%(objectname)', ref])).trim();
      if (!prior) {
        if (!item.deinitialized)
          await gitRun(archive, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', dir, sha]);
        await gitRun(archive, ['update-ref', '--no-deref', ref, sha, '0'.repeat(sha.length)]);
      }
      item.ref = ref;
      item.commit = prior || sha;
      await verifyModuleArchive(archive, item);
    });
    result.push(item);
  }
  return result;
}

async function verifyModuleArchive(archive, item) {
  const { ref, commit, headSha, indexSha, tree, index, ignoredTree } = item;
  if (realpathSync.native(archive) !== archive || !ref.startsWith('refs/sj/wip-submodules/')) throw moduleError();
  const parents = (await gitRun(archive, ['show', '--no-patch', '--format=%P', ref])).trim().split(' ');
  if (parents.length !== (ignoredTree ? 3 : 2)) throw moduleError();
  const values = (await gitRun(archive, ['rev-parse', ref + '^{commit}', ref + '^1',
    ref + '^2^1', ref + '^{tree}', ref + '^2^{tree}', ...(ignoredTree ? [ref + '^3^{tree}'] : [])])).trim();
  if (values.split(/\r?\n/).join(' ') !== [commit, headSha, indexSha, tree, index, ...(ignoredTree ? [ignoredTree] : [])].join(' '))
    throw moduleError();
}

async function saveCheckpoint(store, slot, head, wipRef, source) {
  const { db } = store;
  const { slotPath, workRef, projectKey, initialSha, leaseId } = slot;
  if (typeof wipRef !== 'string' || (!wipRef.startsWith('refs/sj/wip/' + workRef + '/') &&
      wipRef !== 'refs/sj/wip-recovery/' + leaseId)) {
    throw new Error('保存位置与当前工单不匹配');
  }
  const git = async args => (await gitRun(slotPath, args)).trim();
  await git(['check-ref-format', wipRef]);
  const prior = db.prepare('SELECT wipRef,wipCommitSha FROM slot_checkpoints WHERE projectKey=? AND workRef=? AND wipRef=?')
    .get(projectKey, workRef, wipRef);
  if (prior) {
    await verifyCheckpoint(store, slot, head, prior);
    return { ...prior };
  }
  const { tree, index, ignoredTree } = await checkpointTrees(db, slot);
  const conflict = () => new Error('暂停记录与当前任务或文件不符，已保留原文件');
  const pending = db.prepare('SELECT * FROM slot_checkpoint_intents WHERE projectKey=? AND wipRef=?').get(projectKey, wipRef);
  const submodules = await archiveModules(store, slot, wipRef, tree, source).catch(cause => {
    // A report can be retried while the ticket still owns its checkout.
    // Actual suspension/release quarantines a missing object before scrub.
    if (cause.code === 'MODULE_COMMIT_MISSING') throw cause;
    throw Object.assign(new Error('无法保存子模块，已保留原文件', { cause }), { code: 'SUBMODULE_ARCHIVE_FAILED' });
  });
  const submodulesJson = submodules.length ? JSON.stringify(submodules) : undefined;
  const expected = { wipRef, headSha: head, indexTree: index, workTree: tree, ignoredTree, initialSha, submodulesJson };
  let wipCommitSha;
  if (pending) {
    const intent = JSON.parse(pending.intent);
    if (pending.leaseId !== leaseId || pending.workRef !== workRef ||
        Object.keys(expected).some(key => expected[key] !== intent[key])) throw conflict();
    wipCommitSha = intent.wipCommitSha;
  } else {
    const staged = await git([...identity, 'commit-tree', index, '-p', head, '-m', 'Index ' + workRef]);
    wipCommitSha = await git([...identity, 'commit-tree', tree, '-p', head, '-p', staged, '-m', 'WIP ' + workRef]);
    // The Git transaction and hub.sqlite cannot commit together. Journal the
    // exact objects first so a restart never invents a new timestamp or SHA.
    db.prepare('INSERT INTO slot_checkpoint_intents(projectKey,wipRef,leaseId,workRef,intent) VALUES (?,?,?,?,?)')
      .run(projectKey, wipRef, leaseId, workRef, JSON.stringify({ ...expected, wipCommitSha }));
  }
  const privateRef = ignoredRef(wipRef);
  const refs = new Map((await git(['for-each-ref', '--format=%(refname) %(objectname)', wipRef, privateRef]))
    .split('\n').map(line => line.split(' ')));
  const existing = refs.get(wipRef);
  if (existing && existing !== wipCommitSha) {
    // Older interrupted saves may have the same trees and different commit
    // timestamps. Never update a different checkpoint under the same name.
    const trees = await git(['rev-parse', existing + '^1', existing + '^2^{tree}', existing + '^{tree}']);
    if (trees.split(/\r?\n/).join(' ') !== [head, index, tree].join(' ')) throw conflict();
    wipCommitSha = existing;
  }
  if (refs.has(privateRef) && refs.get(privateRef) !== ignoredTree) throw conflict();
  const command = (ref, sha) => (refs.has(ref) ? 'verify ' : 'create ') + ref + ' ' + sha + '\n';
  await gitRun(slotPath, ['update-ref', '--no-deref', '--stdin'], { input: command(wipRef, wipCommitSha) +
    (ignoredTree ? command(privateRef, ignoredTree) : 'verify ' + privateRef + '\n') });
  const inserted = db.prepare('INSERT INTO slot_checkpoints (projectKey,workRef,wipRef,initialSha,wipCommitSha,ignoredTree,submodulesJson) VALUES (?,?,?,?,?,?,?)')
    .run(projectKey, workRef, wipRef, initialSha, wipCommitSha, ignoredTree, submodulesJson ?? null);
  if (!inserted.changes) throw conflict();
  db.prepare('DELETE FROM slot_checkpoint_intents WHERE projectKey=? AND wipRef=? AND leaseId=?')
    .run(projectKey, wipRef, leaseId);
  return { wipCommitSha, wipRef };
}

async function checkpointRecord(store, slot, ref) {
  const { db } = store;
  const { slotPath, workRef, projectKey, initialSha, commitSha } = slot;
  const record = db.prepare('SELECT wipCommitSha,ignoredTree,submodulesJson FROM slot_checkpoints WHERE projectKey=? AND workRef=? AND wipRef=? AND initialSha=?')
    .get(projectKey, workRef, ref, initialSha ?? commitSha);
  const resolveRef = async name => (await gitRun(slotPath, ['rev-parse', '--verify', '--end-of-options', name])).trim();
  if (!record || await resolveRef(ref) !== record.wipCommitSha ||
      (record.ignoredTree && await resolveRef(ignoredRef(ref)) !== record.ignoredTree)) {
    throw new Error('找不到与当前任务和提交对应的暂停记录，已停止恢复');
  }
  const modules = JSON.parse(record.submodulesJson ?? '[]');
  for (const item of modules) await verifyModuleArchive(moduleArchive(store, projectKey, item.path), item);
  return { ...record, modules };
}

async function verifyCheckpoint(store, slot, head, { wipRef, wipCommitSha }) {
  const { db } = store;
  const record = await checkpointRecord(store, slot, wipRef);
  if (record.wipCommitSha !== wipCommitSha) throw new Error('暂停记录不匹配，已保留原文件');
  const { tree, index, ignoredTree, manifest } = await checkpointTrees(db, slot);
  const current = await gitRun(slot.slotPath, ['rev-parse', wipCommitSha + '^1', wipCommitSha + '^2^{tree}', wipCommitSha + '^{tree}']);
  if (ignoredTree !== record.ignoredTree || current.trim().split(/\r?\n/).join(' ') !== [head, index, tree].join(' ')) {
    throw new Error('保存后工作目录又有改动，已保留原文件');
  }
  const modules = await moduleTrees(slot);
  const active = new Map(record.modules.filter(item => !item.deinitialized).map(item => [item.path, item]));
  if (modules.length !== active.size || modules.some(({ manifest, ...item }) =>
    Object.entries(item).some(([key, value]) => active.get(item.path)?.[key] !== value))) throw moduleError();
  return { manifest, modules };
}

async function restoreTrees(dir, sha, ignoredTree, overlays, initialSha) {
  await gitRun(dir, ['checkout', '--force', '--detach', sha + '^1']);
  await gitRun(dir, ['read-tree', '--reset', '-u', sha]);
  await gitRun(dir, ['read-tree', sha + '^2']);
  const ignored = ignoredTree ? (await gitRun(dir, ['ls-tree', '--name-only', '-r', '-z', ignoredTree])).split('\0').filter(Boolean) : [];
  // Include committed changes, index-only changes, unstaged files and new
  // files in the saved work tree. None are reproducible preparation output.
  const paths = new Set();
  for (const base of [initialSha, sha + '^1', sha + '^2'].filter(Boolean)) {
    const diff = await gitRun(dir, ['diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', base, sha, '--']);
    for (const name of diff.split('\0')) if (name) paths.add(name);
  }
  const deleted = new Set(paths), files = [];
  if (paths.size) {
    const entries = await gitRun(dir, ['ls-tree', '-r', '-z', sha]);
    for (const entry of entries.split('\0')) {
      const name = entry.slice(entry.indexOf('\t') + 1);
      if (deleted.delete(name) && !entry.startsWith('160000 ')) files.push(name);
    }
  }
  for (const name of ignored) deleted.delete(name);
  overlays.push({ dir, sha, ignoredTree, ignored, files, deleted, paths });
}

// Prepare scripts can regenerate a file with the same name. The user's
// archived bytes take precedence and never become preparation output.
async function restoreOverlay({ dir, sha, ignoredTree, ignored, files, deleted }, envOnly = false) {
  const privateFiles = envOnly ? ignored.filter(name => /(?:^|\/)\.env[^/]*$/.test(name)) : ignored;
  if (envOnly && !privateFiles.length) return;
  if (realpathSync.native(dir).normalize('NFC') !== dir.normalize('NFC')) throw moduleError();
  const file = join((await gitRun(dir, ['rev-parse', '--absolute-git-dir'])).trim(), 'sj-restore-' + randomUUID());
  const env = { GIT_INDEX_FILE: file };
  try {
    const replacements = new Set([...files, ...privateFiles]);
    paths: for (const name of envOnly ? privateFiles : [...files, ...deleted, ...privateFiles]) {
      const path = join(dir, name);
      // Inspect ancestors from the top down. A replacement file or symlink
      // already removes its old children, and must never be traversed.
      let prefix = '';
      for (const part of name.split('/').slice(0, -1)) {
        prefix = prefix ? prefix + '/' + part : part;
        if (deleted.has(name) && replacements.has(prefix)) continue paths;
        const node = lstatSync(join(dir, prefix), { throwIfNoEntry: false });
        if (deleted.has(name) && !node?.isDirectory()) continue paths;
        if (node && !node.isDirectory()) throw new Error('恢复文件时遇到同名文件或链接，请检查目录');
      }
      const node = lstatSync(path, { throwIfNoEntry: false });
      if (node?.isDirectory() && !deleted.has(name))
        throw new Error('恢复文件时遇到同名目录，已保留原文件');
      if (node && !node.isDirectory() && deleted.has(name)) await unlink(path);
    }
    const overlay = async (tree, names) => {
      if (!names.length) return;
      await gitRun(dir, ['read-tree', tree], { env });
      await gitRun(dir, ['checkout-index', '--force', '-z', '--stdin'], { env, input: names.join('\0') + '\0' });
    };
    if (!envOnly) {
      await overlay(sha, files);
      await gitRun(dir, ['read-tree', sha + '^2']);
    }
    await overlay(ignoredTree, privateFiles);
  } finally { await rm(file, { force: true }); }
}

async function restoreCheckpoint(store, slot, ref, restored, overlays) {
  const { slotPath } = slot;
  const { wipCommitSha: sha, ignoredTree, modules } = await checkpointRecord(store, slot, ref);
  await restoreTrees(slotPath, sha, ignoredTree, overlays, slot.commitSha);
  for (const name of overlays[0].paths) restored.add(name);
  for (const name of overlays[0].ignored) restored.add(name);
  // Restore modules in parent-first order. A fresh slot only has the base
  // gitlinks. Never ask the upstream server for an unpublished object.
  const pending = new Map(modules.map(item => [item.path, item]));
  async function restoreModules(parent, tree, prefix) {
    const links = await treeGitlinks(parent.dir, tree);
    if (!links.length) return;
    const indexed = new Map((await moduleLinks(parent.dir)).map(link => [link.path, link]));
    for (const [, head, path] of links) {
      const link = indexed.get(path);
      if (!link) throw moduleError();
      const item = pending.get(prefix + path);
      const dir = join(parent.dir, path);
      if (!item) {
        // Older records could omit a deinitialized sibling. Update just
        // that path, never the other modules whose WIP we already restored.
        if (link.indexSha !== head) throw moduleError();
        await gitRun(parent.dir, ['--literal-pathspecs', 'submodule', 'update', '--init', '--recursive', '--checkout', '--', path]);
        if (await ownedModule(dir, link.admin) !== head) throw moduleError();
        continue;
      }
      if (link.indexSha !== item.indexSha || head !== item.headSha) throw moduleError();
      const archive = moduleArchive(store, slot.projectKey, item.path);
      if (!await ownedModule(dir, link.admin)) {
        await fetchArchivedModule(parent.dir, link, archive, item.ref);
      } else {
        await gitRun(dir, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', archive, item.ref]);
      }
      const base = item.baseCommitSha ?? await moduleBase(parent, path, dir);
      await restoreTrees(dir, item.commit, item.ignoredTree, overlays, base);
      if (await ownedModule(dir, link.admin) !== item.headSha) throw moduleError();
      pending.delete(item.path);
      await restoreModules({ dir, base }, item.commit, item.path + '/');
    }
  }
  if (modules.length) {
    const hub = join(store.dataRoot, 'repos', slot.projectKey + '.git');
    await withFileLock(join(hub, 'submodules.lock'),
      () => restoreModules({ dir: slotPath, base: slot.commitSha }, sha, ''), { timeoutMs: 240_000 });
    if (pending.size) throw moduleError();
  }
  return { sha, modules };
}

async function removeCoveredFiles(dir, manifest, keep) {
  const files = await otherNames(dir);
  const directories = new Set();
  checkManifest(dir, files, manifest);
  for (const name of files) {
    if (keep?.(name)) continue;
    checkManifest(dir, [name], manifest);
    const path = join(dir, name);
    await unlink(path);
    for (let parent = dirname(path); parent !== dir; parent = dirname(parent)) directories.add(parent);
  }
  for (const path of [...directories].sort((a, b) => b.length - a.length)) {
    try { await rmdir(path); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  }
}

async function cleanBranches(store, slot, state, branches) {
  // All linked worktrees share refs. Only the branch we actually detached
  // from can be attributed to this checkout. Do not sweep sibling refs.
  if (!branches || !state.branch?.startsWith('sj/' + slot.workRef + '/')) return;
  const ref = 'refs/heads/' + state.branch;
  const shared = () => store.db.prepare("SELECT 1 FROM slot_leases WHERE projectKey=? AND workRef=? AND leaseId<>? AND status='leased'")
    .get(slot.projectKey, slot.workRef, slot.leaseId);
  if (branches.has(ref) || shared()) return;
  const checkout = await gitRun(slot.slotPath, ['for-each-ref', '--format=%(worktreepath)', ref]);
  if (!checkout.trim() && !shared()) await gitRun(slot.slotPath, ['update-ref', '-d', ref, state.head]);
}

async function scrubSlot(store, slot, state, { saved, branches, source, explicit, runtime }) {
  const { slotPath, initialSha, workRef, projectKey, leaseId } = slot;
  const unpublished = state.head !== initialSha && !store.db.prepare('SELECT 1 FROM revisions WHERE workRef=? AND repoKey=? AND headSha=?')
    .get(workRef, projectKey, state.head);
  const unknown = state.ignoredPaths.filter(name => !rebuildable(slotPath, name));
  for (const name of unknown) {
    if (managed.includes(name) || dependencyDirs.includes(name + '/'))
      return 'Git 忽略了「' + name + '」，已保留原文件，请先检查';
  }
  const baseline = baselineFor(store.db, leaseId);
  let manifest, modules = [];
  if (!saved) {
    if (!explicit && unpublished) return '有尚未发布的提交，请先检查工作目录';
    manifest = await fileManifest(slotPath);
    const changed = changedFiles(manifest, baseline);
    const privateFile = name => runtime && join(slotPath, name).startsWith(runtime + sep);
    // An ordinary release leaves reusable files intact. A request to scrub
    // never treats an unknown draft as reusable just because of its name.
    if (!explicit && !state.dirty && !state.branch && state.head === initialSha && !unknown.length &&
        ![...manifest.keys()].some(name => privateFile(name) || !rebuildable(slotPath, name))) return;
    for (const [name, file] of changed) {
      if (privateFile(name)) continue;
      if (!explicit || (file.ignored && !buildOutput.test(name))) {
        return file.ignored ? 'Git 忽略了「' + name + '」，已保留原文件，请先检查' :
          '发现尚未保存的文件「' + name + '」，请先检查';
      }
    }
    const tracked = state.dirty && (await gitRun(slotPath, ['status', '--porcelain', '-z', '-uno', '--ignore-submodules=none']));
    if (!explicit && tracked) return '有未提交的改动，请先保存';
    if (state.unverifiedModules && !explicit) return '子模块中的文件尚未保存，请先检查';
    if (tracked || unpublished || changed.length || state.unverifiedModules) {
      saved = await saveCheckpoint(store, slot, state.head, 'refs/sj/wip-recovery/' + leaseId, source);
    }
  }
  if (saved) ({ manifest, modules } = await verifyCheckpoint(store, slot, state.head, saved));
  // Check the complete set before the first destructive operation. In
  // particular, a new file in an already ignored directory is not covered.
  checkManifest(slotPath, await otherNames(slotPath), manifest, true);
  const current = inspectGitWorktreeState(slotPath);
  if (current.head !== state.head || current.branch !== state.branch || current.hasIndexLock ||
      current.registeredSubmodules.join('\0') !== state.registeredSubmodules.join('\0') ||
      (!saved && current.dirty && await gitRun(slotPath, ['status', '--porcelain', '-z', '-uno', '--ignore-submodules=none'])))
    throw new Error('保存后工作目录又有改动，已保留原文件');
  store.verifySlot(leaseId);
  for (const { path, manifest } of modules) {
    const dir = join(slotPath, path);
    checkManifest(dir, await otherNames(dir), manifest, true);
  }
  for (const { path, manifest } of modules.reverse()) {
    store.verifySlot(leaseId);
    await removeCoveredFiles(join(slotPath, path), manifest);
  }
  await gitRun(slotPath, ['checkout', '--force', '--detach', initialSha]);
  if (existsSync(join(slotPath, '.gitmodules'))) {
    // Each local gitlink and dirty module tree is now durably archived.
    const hub = join(store.dataRoot, 'repos', projectKey + '.git');
    await syncSubmodules(hub, slotPath, source, () => store.verifySlot(leaseId), true);
  }
  await cleanBranches(store, slot, state, branches);
  store.verifySlot(leaseId);
  await removeCoveredFiles(slotPath, manifest, name =>
    managed.includes(name) && !baseline.get(name)?.restored && baseline.get(name)?.stamp === manifest.get(name).stamp);
}

export class WarmSlotPool {
  #timers = new Map();
  #runtime = new Map();
  #reserving = 0;

  constructor({ store, dataRoot, waitForSlot = false, maxSlots = waitForSlot ? 6 : 3, queueTimeoutMs = 120_000, maxWaiters = 256,
    leaseMs = 120_000, onlineFallback = false, env = process.env,
    productionDataDir = store?.productionDataDir, stateDir = store?.stateDir,
    runtimeTmpRoot = store?.runtimeTmpRoot, tmutil } = {}) {
    if (![maxSlots, leaseMs, maxWaiters].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError('工作目录数量和使用时长必须为正整数');
    }
    this.store = store ?? new SharedTaskStore({ dataRoot, tmutil, productionDataDir, stateDir, runtimeTmpRoot });
    this.ownsStore = !store;
    Object.assign(this, { maxSlots, waitForSlot, queueTimeoutMs, maxWaiters, leaseMs, onlineFallback, env,
      productionDataDir, stateDir, runtimeTmpRoot });
  }

  #heartbeat(leaseId) {
    const timer = setInterval(() => {
      try {
        if (!this.store.heartbeatSlot(leaseId, this.leaseMs)) this.#stop(leaseId);
      } catch (error) {
        // The store never reclaims a live owner's lease. Retry on the next tick.
        process.emitWarning(error);
      }
    }, Math.max(50, Math.floor(this.leaseMs / 3)));
    this.#timers.set(leaseId, timer.unref());
  }

  async acquireSlot(options) {
    const { projectKey, hubDir, commitSha, workRef, role = 'dev', userLocalPath, remoteUrl, copyEnvFiles = true,
      onlineFallback = this.onlineFallback, subpath, signal, waitForSlot = this.waitForSlot,
      queueTimeoutMs = this.queueTimeoutMs, onQueueWait, prepareCommand, restoreWipRef } = options;
    if (!Number.isSafeInteger(queueTimeoutMs) || queueTimeoutMs < 0) throw new RangeError('等待时间无效');
    const start = performance.now();
    const hub = join(this.store.dataRoot, 'repos', projectKey + '.git');
    if (!lstatSync(hub).isDirectory() || realpathSync.native(hubDir ?? hub) !== realpathSync.native(hub)) {
      throw new Error('请使用本项目的独立 Git 仓库');
    }
    let reserved;
    this.#reserving++;
    try {
      reserved = await reserve(this.store, {
        projectKey, workRef, role, commitSha, maxSlots: this.maxSlots, leaseMs: this.leaseMs,
      }, { waitForSlot, queueTimeoutMs, signal, onQueueWait, maxWaiters: this.maxWaiters });
    } finally { this.#reserving--; }
    const { previousHead, ...lease } = reserved;
    const { slotPath, leaseId, slotIndex, portBase } = lease;
    this.#heartbeat(leaseId);
    try {
      signal?.throwIfAborted();
      const source = remoteUrl || (userLocalPath && resolve(userLocalPath));
      const gitDir = await prepareWorktree(hub, slotPath, commitSha, subpath, source,
        options => this.store.verifySlot(leaseId, options), previousHead, { store: this.store, projectKey, commitSha });
      signal?.throwIfAborted();
      const envSource = copyEnvFiles && !options.lightweightReadOnly && userLocalPath;
      // Never pre-populate a path that a saved .env may need to restore.
      await syncEnv(slotPath, !restoreWipRef && envSource);
      const env = allocateSlotRuntimeEnv(slotPath, slotIndex, {
        portBase, env: { ...this.env, ...options.env }, privateRuntime: true, productionDataDir: this.productionDataDir,
        stateDir: this.stateDir, runtimeTmpRoot: this.runtimeTmpRoot,
      });
      env.SUPERJARVIS_SLOT_LEASE_ID = leaseId;
      if (!children.size) spawned.subscribe(observeSpawn);
      children.set(leaseId, new Set());
      const runtime = realpathSync.native(dirname(env.TMPDIR));
      this.#runtime.set(leaseId, { runtime, source, original: lstatSync(runtime, { bigint: true }) });
      const branches = await gitRun(slotPath, ['for-each-ref', '--format=%(refname)', 'refs/heads/sj/' + workRef + '/']);
      this.#runtime.get(leaseId).branches = new Set(branches.split('\n'));
      Object.assign(lease, { env, workRef, projectKey, commitSha });
      const restored = new Set(), overlays = [];
      let sourceSha = commitSha;
      if (restoreWipRef) {
        const checkpoint = await restoreCheckpoint(this.store, lease, restoreWipRef, restored, overlays);
        sourceSha = checkpoint.sha;
        if (!checkpoint.modules.length && existsSync(join(slotPath, '.gitmodules'))) {
          // Older checkpoints predate the local submodule archive.
          await gitRun(slotPath, ['submodule', 'foreach', '--recursive',
            'changes=$(git status --porcelain --ignored --untracked-files=all --ignore-submodules=all) && test -z "$changes"']);
          await syncSubmodules(hub, slotPath, source, () => this.store.verifySlot(leaseId));
        }
        await syncEnv(slotPath, envSource, restored);
        for (const overlay of overlays) await restoreOverlay(overlay, true);
      }
      signal?.throwIfAborted();
      const dependencies = await prepareDependencies(slotPath, gitDir, env, { ...options, commitSha: sourceSha, onlineFallback });
      signal?.throwIfAborted();
      await prepareProject(this.store.db, lease, prepareCommand, signal);
      const baseline = await fileManifest(slotPath);
      // Restored WIP does not become output of the new preparation.
      for (const name of restored) baseline.delete(name);
      const recorded = this.store.db.prepare('INSERT INTO slot_file_baselines(leaseId,manifest) VALUES (?,?)')
        .run(leaseId, JSON.stringify([...baseline]));
      if (!recorded.changes) throw new Error('无法记录准备后的文件，已停止分配工作目录');
      for (const overlay of overlays) {
        this.store.verifySlot(leaseId);
        await restoreOverlay(overlay);
      }
      signal?.throwIfAborted();
      this.store.verifySlot(leaseId);
      return { ...lease, ...dependencies, durationMs: performance.now() - start };
    } catch (error) {
      try {
        if (this.#runtime.has(leaseId)) await this.releaseSlot(leaseId, { scrub: true });
        else this.store.releaseLease(leaseId, { failed: true });
      } catch (cleanupError) {
        // Acquisition never handed the caller a lease to retry. A process or
        // directory we cannot account for must not be lent to another ticket.
        this.store.releaseLease(leaseId, { failed: true, recoveryReason: '准备工作目录失败，无法确认清理结果，请检查原文件和运行中的程序' });
        throw new AggregateError([error, cleanupError], '准备和清理工作目录均失败，已保留原文件');
      } finally {
        this.#stop(leaseId);
        this.#forgetRuntime(leaseId);
        wake(join(this.store.dataRoot, projectKey));
      }
      // A writer may have appeared between the reservation and checkout.
      // The suspect lease is already isolated. Do not retry a failed new slot.
      if (previousHead && error.code === 'SLOT_RECOVERY_REQUIRED') {
        const next = await this.acquireSlot(options);
        return { ...next, durationMs: performance.now() - start };
      }
      throw error;
    }
  }

  #stop(leaseId) {
    clearInterval(this.#timers.get(leaseId));
    this.#timers.delete(leaseId);
  }

  #forgetRuntime(leaseId) {
    if (children.delete(leaseId) && !children.size) spawned.unsubscribe(observeSpawn);
    const info = this.#runtime.get(leaseId);
    this.#runtime.delete(leaseId);
    return info;
  }

  async #cleanupRuntime(leaseId, slotPath) {
    const info = this.#forgetRuntime(leaseId);
    if (!info) return;
    const { runtime, original } = info;
    const current = lstatSync(runtime, { bigint: true, throwIfNoEntry: false });
    if (current?.isDirectory() && current.dev === original.dev && current.ino === original.ino &&
        current.birthtimeNs === original.birthtimeNs && realpathSync.native(runtime) === runtime &&
        !containsGitRepository(runtime)) {
      if (!runtime.startsWith(slotPath + sep)) {
        await rm(runtime, { recursive: true, force: true, maxRetries: 3 });
      } else {
        // The manifest owns file removal inside a checkout. Never recursively
        // erase a new file that arrived while the lease was being released.
        const names = readdirSync(runtime, { recursive: true, withFileTypes: true });
        if (names.some(entry => !entry.isDirectory())) throw new Error('运行目录还有文件，已保留原文件');
        for (const dir of names.map(entry => join(entry.parentPath, entry.name)).sort((a, b) => b.length - a.length))
          await rmdir(dir);
        await rmdir(runtime);
      }
    }
  }

  async #beginRemoval(leaseId, killSubprocesses, checkpoint = false) {
    // A registered foreground run must stop before beginning an exclusive
    // release. Unrelated processes and unconfirmed runs remain blockers.
    const runs = this.store.db.prepare(`SELECT r.runToken,r.pid,r.startedAt FROM runtime_runs r JOIN slot_leases l USING(slotId)
      WHERE l.leaseId=? AND l.removing=0`).all(leaseId);
    if (killSubprocesses && runs.length) {
      await stopSubprocesses(leaseId);
      for (const { runToken, pid, startedAt } of runs) {
        if (!running(pid)) this.store.db.prepare('DELETE FROM runtime_runs WHERE runToken=? AND pid=? AND startedAt=?')
          .run(runToken, pid, startedAt);
      }
    }
    const slot = this.store.beginSlotRemoval(leaseId, { checkpoint });
    if (slot && killSubprocesses && !runs.length) {
      try { await stopSubprocesses(leaseId); }
      catch (error) {
        this.store.endSlotRemoval(leaseId, false);
        throw error;
      }
    }
    return slot;
  }

  async #inspect(slot, live = false) {
    this.store.verifySlot(slot.leaseId);
    if (!live) await clearStaleLock(slot.slotPath);
    const state = inspectGitWorktreeState(slot.slotPath);
    if (state.hasIndexLock || !state.head) throw new Error('无法确认此工作目录可以安全清理，已保留原文件');
    const allowedSubmodules = new Set(state.registeredSubmodules);
    if (existsSync(join(slot.slotPath, '.gitmodules'))) {
      for (const { path } of await initializedModules(slot.slotPath)) allowedSubmodules.add(path.normalize('NFC'));
      state.unverifiedModules = allowedSubmodules.size !== state.registeredSubmodules.length;
    }
    if (containsGitRepository(slot.slotPath, {
      skipRoot: true, allowedSubmodules,
    })) throw new Error('工作目录中有嵌套的 Git 仓库，或部分目录无法读取，已保留原文件');
    return state;
  }

  quarantineSlot(leaseId, reason = '无法确认工作目录已保存，已保留原文件，请先检查', options) {
    const slot = this.store.db.prepare('SELECT projectKey FROM slot_leases WHERE leaseId=?').get(leaseId);
    const quarantined = this.store.quarantineSlot(leaseId, reason, options);
    // A rejected request must leave the owner's heartbeat and process tracking intact.
    if (!quarantined && slot) return false;
    this.#stop(leaseId);
    this.#forgetRuntime(leaseId);
    if (slot) wake(join(this.store.dataRoot, slot.projectKey));
    return quarantined;
  }

  #activeSlot(leaseId, fence) {
    const row = this.store.db.prepare('SELECT * FROM slot_leases WHERE leaseId=? AND pid=?').get(leaseId, process.pid);
    if (!row || (fence !== undefined && row.fence !== fence) || !this.store.isSlotActive(row))
      throw new Error('工作目录已改变，请重新检查任务');
    return row;
  }

  // Staging runs while the Worker still owns the checkout. Failed report
  // validation must leave the process, links and heartbeat untouched.
  async stageSlotWip(leaseId, wipRef, fence) {
    const slot = this.#activeSlot(leaseId, fence);
    const { head } = await this.#inspect(slot, true);
    const saved = await saveCheckpoint(this.store, slot, head, wipRef, this.#runtime.get(leaseId)?.source).catch(error => {
      if (error.code === 'SUBMODULE_ARCHIVE_FAILED') this.quarantineSlot(leaseId);
      throw error;
    });
    await this.verifySlotWip(leaseId, saved, slot.fence);
    return saved;
  }

  async verifySlotWip(leaseId, saved, fence) {
    const slot = this.#activeSlot(leaseId, fence);
    const { head } = await this.#inspect(slot, true);
    await verifyCheckpoint(this.store, slot, head, saved);
    this.#activeSlot(leaseId, slot.fence);
    return true;
  }

  // The host may have restarted after a durable report. Authenticate the
  // archived parent and all nested checkpoints without trusting a live path.
  async verifyArchivedSlotWip({ projectKey, workRef, wipRef, wipCommitSha, commitSha }) {
    if (!safePart(projectKey) || projectKey.includes('/')) throw new Error('无法核对项目仓库');
    const slotPath = join(this.store.dataRoot, 'repos', projectKey + '.git');
    if (realpathSync.native(slotPath) !== slotPath) throw new Error('工作目录的仓库已改变');
    const record = await checkpointRecord(this.store, { slotPath, projectKey, workRef, commitSha }, wipRef);
    if (record.wipCommitSha !== wipCommitSha) throw new Error('暂停记录与提交不匹配');
    await gitRun(slotPath, ['rev-parse', wipCommitSha + '^1^{commit}', wipCommitSha + '^2^{tree}',
      wipCommitSha + '^{tree}', ...(record.ignoredTree ? [record.ignoredTree + '^{tree}'] : [])]);
    return true;
  }

  // Pin the exact gitlinks, never the private index or ignored-file commits.
  async publishSlotSubmodules({ projectKey, workRef, wipRef, wipCommitSha, commitSha, headSha, slotPath, source, readOnly }) {
    if (!safePart(projectKey) || projectKey.includes('/')) throw moduleError();
    const hub = join(this.store.dataRoot, 'repos', projectKey + '.git');
    const record = await checkpointRecord(this.store, { slotPath: hub, projectKey, workRef, commitSha }, wipRef);
    if (record.wipCommitSha !== wipCommitSha) throw moduleError();
    const links = new Map();
    await collectModuleLinks({ store: this.store, projectKey, links }, hub, headSha, moduleRoots(hub, slotPath), source);
    for (const item of readOnly ? [] : record.modules) {
      const { archive, sha } = links.get(item.path) ?? {};
      if (sha !== item.headSha) throw moduleError();
      const tree = (await gitRun(archive, ['rev-parse', item.headSha + '^{tree}'])).trim();
      if (item.tree !== tree || item.index !== tree)
        throw new Error('子模块有尚未提交的改动，请在子模块中提交后再交付。');
    }
    for (const [path, { archive, sha }] of links) {
      const ref = publishedModuleRef(projectKey, headSha, path);
      await withFileLock(join(archive, 'archive.lock'), async () => {
        const previous = (await gitRun(archive, ['for-each-ref', '--format=%(objectname)', ref])).trim();
        if (previous && previous !== sha) throw moduleError();
        if (!previous) await gitRun(archive, ['update-ref', '--no-deref', ref, sha, '0'.repeat(sha.length)]);
      });
    }
    return headSha;
  }

  // Multi-repo callers save every checkpoint before releasing any lease.
  async saveSlotWip(leaseId, wipRef, { reuseIfUnchanged } = {}) {
    let slot;
    try {
      this.store.retryQuarantinedSlot(leaseId);
      slot = await this.#beginRemoval(leaseId, true, true);
      if (!slot) throw new Error('工作目录已归还，无法保存改动');
      const state = await this.#inspect(slot);
      let saved;
      if (reuseIfUnchanged) {
        try {
          await verifyCheckpoint(this.store, slot, state.head, reuseIfUnchanged);
          saved = { wipRef: reuseIfUnchanged.wipRef, wipCommitSha: reuseIfUnchanged.wipCommitSha };
        } catch {
          // A preview can write after staging. Preserve its current bytes
          // under a fresh private ref without changing the submitted one.
        }
      }
      saved ??= await saveCheckpoint(this.store, slot, state.head, wipRef, this.#runtime.get(leaseId)?.source);
      if (!this.store.endSlotRemoval(leaseId, false)) throw new Error('工作目录已归还，无法确认保存结果');
      return saved;
    } catch (error) {
      if (slot) this.quarantineSlot(leaseId, undefined, { allowRemoving: true });
      throw error;
    }
  }

  async releaseSlot(leaseId, options = {}) {
    const { remove = false, saveWipToRef, killSubprocesses = true, scrub = true } = options;
    if (remove && (saveWipToRef || options.saved)) throw new Error('请先保存改动，再移除工作目录');
    if (saveWipToRef) this.store.retryQuarantinedSlot(leaseId);
    // A mounted slot or registered foreground process still belongs to the
    // running ticket. A premature release request cannot revoke its lease.
    if (this.store.db.prepare('SELECT 1 FROM ticket_slot_links WHERE leaseId=?').get(leaseId))
      throw Object.assign(new Error('任务还在运行，请先移除工作目录链接'), { code: 'SLOT_BUSY' });
    let slot, saved = options.saved, recoveryReason;
    try {
      slot = await this.#beginRemoval(leaseId, killSubprocesses);
      if (!slot) {
        this.#stop(leaseId);
        this.#forgetRuntime(leaseId);
        return !saveWipToRef && !saved && !remove && !!this.store.db.prepare(
          "SELECT 1 FROM slot_leases WHERE recoveryLeaseId=? AND status='recovery-required'").get(leaseId);
      }
      this.#stop(leaseId);
      const info = this.#runtime.get(leaseId);
      const hub = join(this.store.dataRoot, 'repos', slot.projectKey + '.git');
      if (remove) {
        await withFileLock(join(hub, 'meta.lock'), async () => {
          const state = await this.#inspect(slot);
          const reason = await scrubSlot(this.store, slot, state, { ...info, explicit: true });
          if (reason) throw new Error(reason);
          await this.#cleanupRuntime(leaseId, slot.slotPath);
          this.store.verifySlot(leaseId);
          return gitRun(hub, ['worktree', 'remove', '--force', '--force', slot.slotPath]);
        });
        this.store.endSlotRemoval(leaseId, true);
      } else {
        if (scrub || saveWipToRef || saved) {
          const explicit = options.scrub === true;
          try {
            const state = await this.#inspect(slot);
            if (saveWipToRef) saved = await saveCheckpoint(this.store, slot, state.head, saveWipToRef, info?.source);
            if (scrub) recoveryReason = await scrubSlot(this.store, slot, state, { ...info, saved, explicit });
            else if (saved) await verifyCheckpoint(this.store, slot, state.head, saved);
          } catch (error) {
            if (explicit || saveWipToRef || saved) throw error;
            recoveryReason = error.message;
          }
        }
        if (recoveryReason) this.#forgetRuntime(leaseId);
        else await this.#cleanupRuntime(leaseId, slot.slotPath);
        this.store.releaseLease(leaseId, { releasing: true, failed: !!recoveryReason, recoveryReason });
      }
      if (!recoveryReason) this.store.db.prepare('DELETE FROM slot_file_baselines WHERE leaseId=?').run(leaseId);
    } catch (error) {
      if (slot) this.quarantineSlot(leaseId, undefined, { allowRemoving: true });
      throw error;
    }
    wake(join(this.store.dataRoot, slot.projectKey));
    return saved ?? true;
  }

  acknowledgeRecoveredSlot(slotPath) {
    return this.store.acknowledgeRecoveredSlot(slotPath);
  }

  close() {
    if (this.#timers.size || this.#reserving || this.#runtime.size) throw new Error('请先释放仍在使用的工作目录');
    if (this.ownsStore) this.store.close();
  }
}
