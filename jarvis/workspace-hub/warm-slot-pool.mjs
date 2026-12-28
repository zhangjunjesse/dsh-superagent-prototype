import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { allocateSlotRuntimeEnv, detectPackageManager, withFileLock } from './platform-ops.mjs';
import { gitRun } from './bare-hub.mjs';
import { SharedTaskStore, containsGitRepository } from './shared-task-store.mjs';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const versions = new Map();
const envFiles = ['.env', '.env.local', '.env.development'];
const inputs = [
  'pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'uv.lock',
  'requirements*.txt', 'package.json', 'pyproject.toml', 'setup.py', 'setup.cfg', '.npmrc', '.yarnrc.yml',
  'pnpm-workspace.yaml', 'patches/**', '**/patches/**', '**/package.json', '**/pyproject.toml',
];

async function run(command, args, cwd, env) {
  const options = { cwd, env, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 600_000 };
  // Package manager launchers are .cmd files on Windows. Only fixed tool names
  // and flags from the tables below go through cmd.exe.
  if (windows && ['pnpm', 'npm', 'yarn'].includes(command)) {
    return exec('cmd.exe', ['/d', '/s', '/c', [command, ...args].join(' ')], options);
  }
  return exec(command, args, options);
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

async function install(slot, manager, env, onlineFallback, project, sourceOnly) {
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
      if (!sourceOnly) await run(windows ? 'python' : 'python3', ['-m', 'venv', '.venv'], slot, env);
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
    });
  } catch (cause) {
    if (!onlineFallback) throw cause;
    await run(command, args, slot, env);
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

async function syncEnv(slot, source) {
  const tracked = new Set((await gitRun(slot, ['ls-files', '-z', '--', ...envFiles,
    '.sj-env-key', '.sj-runtime'])).split('\0').filter(Boolean));
  if ([...tracked].some(name => name.startsWith('.sj-'))) throw new Error('项目文件与工作区运行目录重名');
  for (const name of envFiles) {
    if (tracked.has(name)) continue;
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

async function prepareWorktree(hub, slot, commitSha, subpath, source, verifySlot, previousHead) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitSha)) throw new Error('请提供完整的提交编号');
  const git = args => gitRun(slot, args);
  if (!previousHead) {
    await mkdir(dirname(slot), { recursive: true });
    await withFileLock(join(hub, 'meta.lock'), async () => {
      await gitRun(hub, ['worktree', 'prune', '--expire', 'now']);
      if (lstatSync(slot, { throwIfNoEntry: false })) throw new Error('工作目录已被占用，已保留原文件');
      await gitRun(hub, ['worktree', 'add', '--detach', '--no-checkout', slot, commitSha]);
      verifySlot({ created: true });
    });
  } else {
    verifySlot({ expectedHead: previousHead });
    if (existsSync(join(slot, '.gitmodules'))) {
      // git clean -fd deliberately leaves nested Git repositories untouched.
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
  // baseline. Recheck after sparse checkout, and again before cleaning.
  verifySlot({ expectedHead: previousHead });
  await git(['checkout', '--force', '--detach', commitSha]);
  verifySlot({ expectedHead: commitSha, checkedOut: true });
  await git(['clean', '-fd', '-e', 'node_modules/', '-e', '.venv/']);
  if (existsSync(join(slot, '.gitmodules'))) {
    // Detached slots have no upstream. Resolve relative submodule URLs from
    // the supplied project, never from the neighbouring slots. Keep Git's
    // transport permissions and serialize writes to the shared config.
    const origin = source ? ['-c', 'remote.origin.url=' + source] : [];
    await withFileLock(join(hub, 'submodules.lock'), async () => {
      await git([...origin, 'submodule', 'sync', '--recursive']);
      // Let Git refuse conflicting edits. Never force-checkout or clean a
      // nested tree before its registration and contents are verified.
      await git([...origin, 'submodule', 'update', '--init', '--recursive', '--checkout']);
      verifySlot({ expectedHead: commitSha });
    }, { timeoutMs: 240_000 });
  }
  return (await git(['rev-parse', '--absolute-git-dir'])).trim();
}

export class WarmSlotPool {
  #timers = new Map();
  #runtime = new Map();

  constructor({ store, dataRoot, maxSlots = 3, leaseMs = 120_000, onlineFallback = false, env = process.env,
    productionDataDir = store?.productionDataDir, stateDir = store?.stateDir,
    runtimeTmpRoot = store?.runtimeTmpRoot, tmutil } = {}) {
    if (!Number.isSafeInteger(maxSlots) || maxSlots < 1 || !Number.isSafeInteger(leaseMs) || leaseMs < 1) {
      throw new RangeError('工作目录数量和使用时长必须为正整数');
    }
    this.store = store ?? new SharedTaskStore({ dataRoot, tmutil, productionDataDir, stateDir, runtimeTmpRoot });
    this.ownsStore = !store;
    Object.assign(this, { maxSlots, leaseMs, onlineFallback, env, productionDataDir, stateDir, runtimeTmpRoot });
  }

  async acquireSlot(options) {
    const { projectKey, hubDir, commitSha, workRef, role = 'dev', userLocalPath, remoteUrl, copyEnvFiles = true,
      onlineFallback = this.onlineFallback, subpath } = options;
    const start = performance.now();
    const hub = join(this.store.dataRoot, 'repos', projectKey + '.git');
    if (!lstatSync(hub).isDirectory() || realpathSync.native(hubDir ?? hub) !== realpathSync.native(hub)) {
      throw new Error('请使用本项目的独立 Git 仓库');
    }
    const { previousHead, ...lease } = this.store.reserveSlot({
      projectKey, workRef, role, commitSha, maxSlots: this.maxSlots, leaseMs: this.leaseMs,
    });
    const { slotPath, leaseId, slotIndex, portBase } = lease;
    const timer = setInterval(() => {
      try {
        if (!this.store.heartbeatSlot(leaseId, this.leaseMs)) this.#stop(leaseId);
      } catch (error) {
        // The store never reclaims a live owner's lease. Retry on the next tick.
        process.emitWarning(error);
      }
    }, Math.max(50, Math.floor(this.leaseMs / 3)));
    this.#timers.set(leaseId, timer.unref());
    try {
      const source = remoteUrl || (userLocalPath && resolve(userLocalPath));
      const gitDir = await prepareWorktree(hub, slotPath, commitSha, subpath, source,
        options => this.store.verifySlot(leaseId, options), previousHead);
      await syncEnv(slotPath, copyEnvFiles && userLocalPath);
      const env = allocateSlotRuntimeEnv(slotPath, slotIndex, {
        portBase, env: this.env, privateRuntime: true, productionDataDir: this.productionDataDir,
        stateDir: this.stateDir, runtimeTmpRoot: this.runtimeTmpRoot,
      });
      const runtime = realpathSync.native(dirname(env.TMPDIR));
      this.#runtime.set(leaseId, { runtime, original: lstatSync(runtime, { bigint: true }) });
      const pkgManager = detectPackageManager(slotPath);
      const { dependencyKey, envKey, project } = await environmentKeys(slotPath, { pkgManager, env, onlineFallback, commitSha });
      const marker = join(slotPath, '.sj-env-key');
      const stateFile = join(gitDir, 'sj-install.json');
      const previous = lstatSync(marker, { throwIfNoEntry: false })?.isFile() ? await readFile(marker, 'utf8') : null;
      const state = existsSync(stateFile) ? await readFile(stateFile, 'utf8') : null;
      let depsInstalled = false, installDurationMs = 0;
      const reusable = state === installState(slotPath, dependencyKey, pkgManager);
      if (previous !== envKey || !reusable) {
        // Invalidate before trying. A failed install can leave a partly replaced environment.
        await rm(marker, { force: true });
        const installing = performance.now();
        depsInstalled = await install(slotPath, pkgManager, env, onlineFallback, project, project && previous && reusable);
        if (depsInstalled) installDurationMs = performance.now() - installing;
        await replace(stateFile, installState(slotPath, dependencyKey, pkgManager));
        await replace(marker, envKey);
      }
      return { ...lease, env, envKey, depsInstalled, installDurationMs, durationMs: performance.now() - start };
    } catch (error) {
      this.#stop(leaseId);
      this.store.releaseLease(leaseId, { failed: true });
      await this.#cleanupRuntime(leaseId);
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

  async #cleanupRuntime(leaseId) {
    const info = this.#runtime.get(leaseId);
    this.#runtime.delete(leaseId);
    if (!info) return;
    const { runtime, original } = info;
    const current = lstatSync(runtime, { bigint: true, throwIfNoEntry: false });
    if (current?.isDirectory() && current.dev === original.dev && current.ino === original.ino &&
        current.birthtimeNs === original.birthtimeNs && realpathSync.native(runtime) === runtime &&
        !containsGitRepository(runtime)) {
      await rm(runtime, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async releaseSlot(leaseId, { remove = false } = {}) {
    if (remove) {
      const slot = this.store.beginSlotRemoval(leaseId);
      if (!slot) return false;
      const hub = join(this.store.dataRoot, 'repos', slot.projectKey + '.git');
      let success = false;
      try {
        await withFileLock(join(hub, 'meta.lock'), () => {
          this.store.verifySlot(leaseId);
          return gitRun(hub, ['worktree', 'remove', '--force', '--force', slot.slotPath]);
        });
        success = true;
      } finally {
        this.store.endSlotRemoval(leaseId, success);
        if (success) this.#stop(leaseId);
      }
      await this.#cleanupRuntime(leaseId);
      return true;
    }
    const released = this.store.releaseLease(leaseId);
    this.#stop(leaseId);
    await this.#cleanupRuntime(leaseId);
    return released;
  }

  acknowledgeRecoveredSlot(slotPath) {
    return this.store.acknowledgeRecoveredSlot(slotPath);
  }

  close() {
    if (this.#timers.size) throw new Error('请先释放仍在使用的工作目录');
    if (this.ownsStore) this.store.close();
  }
}
