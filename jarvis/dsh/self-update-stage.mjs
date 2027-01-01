import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, matchesGlob, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { buildEnv, latestLaunchUrl, readLaunchConfig, redactTokens, startService, stopService } from './macos-control.mjs';
import * as dependencyStore from './dependency-store.mjs';
import {
  SELF_UPDATE_DIR_NAME, UPDATER_PROTECTED_FILES, computeDependencyHash, computeSnapshotIntegrity, detectRunningRelease,
  pruneOldReleasesAndBackups, registerStagedRelease, resolveNode24Executable, resolveRuntimePaths, resolveSelfUpdatePaths,
  verifyNode24Executable, verifySnapshotIntegrity, writeJsonAtomic,
} from './self-update.mjs';

const packageHealth = fileURLToPath(new URL('../../scripts/rsi-package-health.mjs', import.meta.url));
const updaterScripts = ['scripts/self-update-stage.mjs', 'scripts/self-update-control.mjs'];
const migrationScript = 'scripts/migrate-v2-architecture.mjs';
const recoveryScript = 'scripts/recover-planning-handoff.mjs';
const packagedScripts = new Set([migrationScript, recoveryScript]);
const migrationSources = 'src/**/*.ts';
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

function run(cwd, command, args, env = process.env, timeout = 30_000) {
  try {
    return execFileSync(command, args, {
      cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = [error.stdout, error.stderr].filter(Boolean).join('\n').trim() || error.message;
    throw Object.assign(new Error(redactTokens(`${command} ${args.join(' ')} 执行失败。\n${detail.slice(-4096)}`)), {
      code: error.code ?? 'STAGE_COMMAND_FAILED', exitCode: error.status,
    });
  }
}

function protectedChanges(sourceDir, current, allowUpdaterSelfEdit) {
  if (!current?.snapshotPath) return [];
  const changed = UPDATER_PROTECTED_FILES.filter(name => {
    const before = join(current.snapshotPath, name), after = join(sourceDir, name);
    if (!existsSync(before) || !existsSync(after)) return existsSync(before) !== existsSync(after);
    return !readFileSync(before).equals(readFileSync(after));
  });
  if (changed.length && !allowUpdaterSelfEdit) {
    throw Object.assign(new Error(`更新程序本身有改动，请先独立检查这些文件。\n${changed.join('\n')}`), {
      code: 'UPDATER_SELF_EDIT_BLOCKED', files: changed,
    });
  }
  return changed;
}

export function collectReleaseMetadata(sourceDir, current = null, { allowDirty = false, allowUpdaterSelfEdit = false } = {}) {
  const git = (...args) => run(sourceDir, 'git', args);
  if (realpathSync(git('rev-parse', '--show-toplevel').trim()) !== realpathSync(sourceDir)) {
    throw new Error('请指定 Git 仓库的根目录。');
  }
  const commit = git('rev-parse', 'HEAD').trim();
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
  const dirtyPaths = git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all')
    .split('\0').filter(Boolean).map(row => row.slice(3));
  if (dirtyPaths.length && !allowDirty) {
    throw Object.assign(new Error('工作目录还有未提交的改动，请提交后再准备更新。'), { code: 'DIRTY_WORKTREE' });
  }
  const revision = ref => {
    try { return git('rev-parse', '--verify', '--quiet', ref + '^{commit}').trim(); }
    catch (error) { if (error.exitCode !== 1) throw error; }
  };
  const baseCommit = (/^[a-f0-9]{7,64}$/i.test(current?.commit) && revision(current.commit)) || revision('HEAD~1') || null;
  const files = baseCommit ? git('diff', '--name-only', '-z', '--no-renames', baseCommit, 'HEAD', '--') : git('ls-files', '-z');
  const changedFiles = [...new Set([...files.split('\0').filter(Boolean), ...dirtyPaths])].sort();
  const protectedFiles = protectedChanges(sourceDir, current, allowUpdaterSelfEdit);
  const dependencyHash = computeDependencyHash(sourceDir);
  const owner = dependencyOwner(current);
  return {
    commit, branch, baseCommit, dirty: dirtyPaths.length > 0, changedFiles, protectedChanges: protectedFiles,
    hasUiChanges: changedFiles.some(name => name.startsWith('jarvis/public/')),
    dependencyHash, hasDependencyChanges: !owner || computeDependencyHash(owner) !== dependencyHash,
  };
}

// Always point to the actual owner. A chain of release-to-release links breaks as soon as an intermediate version is pruned.
function dependencyOwner(current) {
  if (!current?.snapshotPath) return null;
  const modules = join(current.snapshotPath, 'node_modules');
  const owner = existsSync(modules) ? dirname(realpathSync(modules)) : current.snapshotPath;
  return existsSync(join(owner, 'package.json')) ? owner : null;
}

function usableDependencies(owner, pkg) {
  const modules = join(owner, 'node_modules');
  if (!statSync(modules, { throwIfNoEntry: false })?.isDirectory()) return false;
  return Object.entries(pkg.dependencies ?? {}).every(([name, version]) => {
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || name.includes('..')) return false;
    try {
      const installed = readJson(join(modules, name, 'package.json'));
      return installed.name === name && installed.version &&
        (!/^\d+\.\d+\.\d+(?:-.+)?$/.test(version) || installed.version === version);
    } catch { return false; }
  });
}

export function assembleSnapshot(sourceDir, snapshotPath, current, nodePath, managed) {
  sourceDir = realpathSync(sourceDir);
  const pkg = readJson(join(sourceDir, 'package.json'));
  if (pkg.name !== 'dsh-superagent' || !Array.isArray(pkg.files) || pkg.files.some(name => typeof name !== 'string')) {
    throw new Error('无法识别 SuperJarvis 的发布文件清单。');
  }
  const exclusions = pkg.files.filter(name => name.startsWith('!')).map(name => name.slice(1));
  const copied = new Set();
  const copy = (name, pattern) => {
    if (exclusions.some(excluded => matchesGlob(name, excluded)) || /(?:\.test|fixture[^/]*)\.mjs$/i.test(name)) return;
    if (name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('发布文件路径无效，请检查 ' + name + '。');
    }
    const source = join(sourceDir, name), target = join(snapshotPath, name);
    const stat = lstatSync(source);
    if (stat.isSymbolicLink() || realpathSync(source) !== source) throw new Error(`发布文件不能通过链接读取。请检查 ${name}。`);
    if (packagedScripts.has(name) && !stat.isFile()) {
      throw new Error(name === migrationScript ? '迁移脚本必须是普通文件。' : '恢复脚本必须是普通文件。');
    }
    if (stat.isDirectory()) {
      if (['node_modules', '.git', '.artifacts'].includes(name.split('/').at(-1))) return;
      if (!pattern) mkdirSync(target, { recursive: true });
      for (const child of readdirSync(source)) copy(name + '/' + child, pattern);
      return;
    }
    if (pattern && !matchesGlob(name, pattern)) return;
    if (!stat.isFile()) throw new Error(`无法复制发布文件 ${name}。`);
    if (copied.has(name)) return;
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, stat.mode & 0o555);
    copied.add(name);
  };
  mkdirSync(snapshotPath);
  for (const name of pkg.files) {
    if (name.startsWith('!') || updaterScripts.includes(name)) continue;
    if (name === 'locale/*.json') {
      for (const file of readdirSync(join(sourceDir, 'locale'))) if (file.endsWith('.json')) copy('locale/' + file);
    } else if (name === migrationSources) {
      // Start only at the fixed source root. Check each directory before
      // descending, including those that don't themselves match the glob.
      copy('src', migrationSources);
      if (![...copied].some(file => file.startsWith('src/'))) throw new Error('发布包缺少迁移需要的 TypeScript 文件。');
    } else if (packagedScripts.has(name)) {
      copy(name);
      if (!copied.has(name)) {
        throw new Error((name === migrationScript ? '发布包缺少迁移脚本，请检查 ' : '发布包缺少恢复脚本，请检查 ') + name + '。');
      }
    } else {
      if (!/^(?:lib|cordis\.patch\.yml|prompts|skills|README\.md|jarvis\/(?:dsh|model-test|process-runtime|operation-logs|workspace-hub|public|DSH-INTEGRATION\.md|[\w.-]+\.mjs)|scripts\/rsi-[\w.-]+\.mjs)$/.test(name)) {
        throw new Error(`发布清单中有未核对的路径，请检查 ${name}。`);
      }
      copy(name);
    }
  }
  copy('package.json');
  if (existsSync(join(sourceDir, 'pnpm-lock.yaml'))) copy('pnpm-lock.yaml');
  for (const script of updaterScripts) {
    copy(script);
    if (!existsSync(join(snapshotPath, script))) throw new Error(`发布包缺少更新命令，请检查 ${script}。`);
  }
  // The launcher needs these modules even with an older package file list.
  for (const file of UPDATER_PROTECTED_FILES) {
    if (existsSync(join(snapshotPath, file)) || !existsSync(join(sourceDir, file))) continue;
    copy(file);
    if (!existsSync(join(snapshotPath, file))) throw new Error(`发布包缺少更新程序所需的文件，请检查 ${file}。`);
  }
  for (const file of readdirSync(join(sourceDir, 'scripts'))) {
    const path = 'scripts/' + file;
    if (/^rsi-[\w.-]+\.mjs$/.test(file) && !/\.(?:test|e2e|native|fixture)\.mjs$/.test(file) && !pkg.files.includes(path)) copy(path);
  }
  // These are the actual relative paths covered by snapshot integrity.
  // packageHealth.files remains the list of HTTP resources checked at boot.
  const contents = {
    files: [...copied].sort(), integritySha256: computeSnapshotIntegrity(snapshotPath),
    dependencyHash: computeDependencyHash(snapshotPath),
  };
  const env = buildEnv({}, process.env, nodePath);
  const install = dir => run(dir, 'pnpm', ['install', '--frozen-lockfile'], env, 600_000);
  const parent = dirname(dirname(snapshotPath));
  if (!managed && basename(snapshotPath) === 'snapshot' && basename(parent) === 'releases' &&
      basename(dirname(parent)) === SELF_UPDATE_DIR_NAME) {
    managed = { rootDir: dirname(parent), releaseId: basename(dirname(snapshotPath)) };
  }
  if (managed) {
    const runtime = realpathSync(nodePath) === realpathSync(process.execPath)
      ? { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules }
      : JSON.parse(run(snapshotPath, nodePath, ['-p',
        'JSON.stringify({platform:process.platform,arch:process.arch,nodeAbi:process.versions.modules})'], env));
    runtime.packageManager = pkg.packageManager ?? 'pnpm@' + run(snapshotPath, 'pnpm', ['--version'], env).trim();
    const lease = dependencyStore.acquireDependencyLease({ ...managed, runtime, install });
    return { ...contents, ...lease };
  }
  // The standalone assembler also supports exports outside a managed home.
  // Those have no release ID, retention policy or dependency lease.
  const owner = dependencyOwner(current);
  if (owner && computeDependencyHash(owner) === contents.dependencyHash && usableDependencies(owner, pkg)) {
    symlinkSync(join(owner, 'node_modules'), join(snapshotPath, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    return { ...contents, dependencyMode: 'shared' };
  }
  install(snapshotPath);
  if (!usableDependencies(snapshotPath, pkg)) throw new Error('安装后仍缺少运行所需的依赖，请检查依赖版本。');
  return { ...contents, dependencyMode: 'installed' };
}

async function loopbackPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolveClose => server.close(resolveClose));
  return port;
}

async function terminateChild(child) {
  const running = () => child?.pid && child.exitCode === null && child.signalCode === null;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!running()) return;
    child.kill(signal);
    const deadline = Date.now() + 3_000;
    while (running() && Date.now() < deadline) await delay(50);
  }
  if (running()) throw new Error('未能确认检查用的进程已退出。');
}

function installedChrome() {
  return [process.env.CHROME_BIN, process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(bin => bin && existsSync(bin));
}

// CDP's private pipe keeps the authenticated browser and its cookies off the command line and local debug ports.
function chromeProtocol(child, onEvent) {
  let nextId = 0, buffered = '', failure;
  const pending = new Map();
  function fail(error) {
    failure ??= error;
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
  }
  child.once('error', fail);
  child.once('exit', () => fail(new Error('Chrome 在检查完成前退出了。')));
  const input = child.stdio[3], output = child.stdio[4];
  input.on('error', fail);
  output.on('error', fail);
  output.setEncoding('utf8');
  output.on('data', chunk => {
    const frames = (buffered + chunk).split('\0');
    buffered = frames.pop();
    for (const frame of frames) {
      try {
        const message = JSON.parse(frame);
        if (!message.id) { onEvent(message); continue; }
        const request = pending.get(message.id);
        if (message.error) request?.reject(new Error(redactTokens(message.error.message)));
        else request?.resolve(message.result);
      } catch (error) { fail(error); }
    }
  });
  return async (method, params = {}, sessionId) => {
    if (failure) throw failure;
    const id = ++nextId;
    let timer;
    try {
      return await new Promise((resolveRequest, reject) => {
        timer = setTimeout(() => reject(new Error(`Chrome 没有及时回应 ${method}。`)), 15_000);
        pending.set(id, { resolve: resolveRequest, reject });
        input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
}

export function createChromeDiagnostics() {
  const counts = { consoleErrors: 0, pageErrors: 0, cspViolations: 0 };
  const details = [];
  const add = (type, text) => {
    counts[type]++;
    if (details.length >= 5 || !text) return;
    const safe = redactTokens(String(text)
      .replace(/(\bBearer\s+)[^\s,;"']+/gi, '$1<REDACTED>')
      .replace(/(\b(?:dsh-auth-[\w-]+|token|csrf|api[_-]?key|password)["']?\s*[:=]\s*["']?)[^\s&;,"']+/gi, '$1<REDACTED>'));
    details.push(safe.replace(/\s+/g, ' ').trim().slice(0, 400));
  };
  function record({ method, params = {} }) {
    if (method === 'Log.entryAdded' && params.entry?.level === 'error') {
      const { source, url, text } = params.entry;
      if (source === 'network') {
        try { if (new URL(url).pathname === '/favicon.ico') return; }
        catch { /* A missing or malformed resource URL is still an error. */ }
      }
      add('consoleErrors', [text, url].filter(Boolean).join(' '));
    } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) {
      add('consoleErrors', params.args?.map(arg => arg.description ?? arg.value ?? arg.type).join(' '));
    } else if (method === 'Runtime.exceptionThrown') {
      const { exception, text, url } = params.exceptionDetails ?? {};
      add('pageErrors', [text, exception?.description ?? exception?.value, url].filter(Boolean).join(' '));
    } else if (method === 'Runtime.bindingCalled' && params.name === 'reportJarvisCsp') {
      add('cspViolations', params.payload);
    }
  }
  function assertClean() {
    if (Object.values(counts).some(Boolean)) {
      const summary = `浏览器发现 ${counts.consoleErrors} 个控制台错误、${counts.pageErrors} 个页面错误和 ${counts.cspViolations} 次内容安全策略违规。`;
      throw new Error([summary, ...details].join('\n'));
    }
  }
  return { counts, details, record, assertClean };
}

export function chromeLaunchArgs(home) {
  return ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--use-mock-keychain', '--password-store=basic',
    '--disable-background-networking', '--disable-sync', '--disable-extensions', '--window-size=1440,960',
    '--user-data-dir=' + join(home, 'chrome'), 'about:blank'];
}

async function checkChrome(bin, home, env, url, cookie, screenshot) {
  const child = spawn(bin, chromeLaunchArgs(home), {
    cwd: home, env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  });
  const diagnostics = createChromeDiagnostics();
  let session;
  const send = chromeProtocol(child, event => {
    if (session && session === event.sessionId) diagnostics.record(event);
  });
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    session = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    const page = (method, params) => send(method, params, session);
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await page(domain + '.enable');
    await page('Runtime.addBinding', { name: 'reportJarvisCsp' });
    await page('Page.addScriptToEvaluateOnNewDocument', {
      source: "document.addEventListener('securitypolicyviolation', e => reportJarvisCsp(e.effectiveDirective + ' ' + e.blockedURI));",
    });
    const split = cookie.indexOf('=');
    const auth = await page('Network.setCookie', {
      name: cookie.slice(0, split), value: cookie.slice(split + 1), url, path: '/', httpOnly: true, sameSite: 'Strict',
    });
    if (!auth.success) throw new Error('检查用的浏览器登录失败。');
    const navigation = await page('Page.navigate', { url });
    if (navigation.errorText) throw new Error(`浏览器无法打开工作台，${navigation.errorText}。`);
    const deadline = Date.now() + 15_000;
    while (true) {
      const { result } = await page('Runtime.evaluate', {
        expression: `document.readyState === 'complete' && typeof jarvis !== 'undefined' && Boolean(jarvis.state?.csrf && document.getElementById('conversation-page')?.getClientRects().length)`,
        returnByValue: true,
      });
      if (result?.value === true) break;
      if (Date.now() > deadline) throw new Error('浏览器没有及时加载已登录的工作台。');
      await delay(100);
    }
    await delay(500);
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    diagnostics.assertClean();
    mkdirSync(dirname(screenshot), { recursive: true });
    writeFileSync(screenshot, Buffer.from(data, 'base64'), { flag: 'wx' });
    return { status: 'passed', ...diagnostics.counts };
  } catch (error) {
    // A script error can prevent the page from reaching the ready state.
    diagnostics.assertClean();
    throw error;
  } finally {
    await send('Browser.close').catch(() => {});
    await terminateChild(child);
  }
}

async function checkWorkbench(home, port, pid, releaseId) {
  const url = `http://127.0.0.1:${port}/jarvis/`;
  const get = (address, cookie) => fetch(address, {
    headers: cookie ? { cookie } : {}, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  const health = await get(url + 'api/health');
  const status = await health.json();
  if (health.status !== 200 || status.ready !== true || status.pid !== pid) throw new Error('检查用的服务还没有准备好。');
  if (status.releaseId && status.releaseId !== releaseId) throw new Error('检查用的服务启动了其他版本。');
  const page = await get(url);
  const content = await page.text();
  if (page.status !== 200 || !page.headers.get('content-type')?.startsWith('text/html') ||
      !content.includes('id="conversation-page"') || !page.headers.get('content-security-policy')?.trim()) {
    throw new Error('工作台页面或内容安全策略缺失，请检查发布文件。');
  }
  const anonymous = await get(url + 'api/state');
  await anonymous.body?.cancel();
  if (anonymous.status !== 401) throw new Error('未登录时的工作台访问检查失败。');
  const launchUrl = await latestLaunchUrl(home, port);
  if (!launchUrl) throw new Error('未找到检查用的登录地址。');
  const login = await get(launchUrl);
  await login.body?.cancel();
  const cookie = login.headers.getSetCookie().find(item => /^dsh-auth-[\w-]+=.+/.test(item))?.split(';')[0];
  if (login.status !== 303 || !cookie) throw new Error('无法登录检查用的工作台。');
  const state = await get(url + 'api/state', cookie);
  if (state.status !== 200 || !(await state.json())?.csrf) throw new Error('登录后无法读取工作台。');
  return { url, cookie };
}

// The switch is performed by the running release's updater, not by the candidate.
// Start the staging copy with that updater's own startService, the exact call a
// real switch makes, so every readiness condition it has is exercised. A running
// release without updater code (a legacy install) records the check as skipped.
// Only verified code inside the running snapshot is loaded.
export async function startWithRunningUpdater(current, home, deps) {
  const root = current?.snapshotPath;
  const control = root && !current.isLegacyBaseline && join(root, 'jarvis/dsh/macos-control.mjs');
  if (!control || !lstatSync(control, { throwIfNoEntry: false })) return { compatible: 'skipped' };
  const real = realpathSync(control);
  if (!real.startsWith(realpathSync(root) + sep)) throw new Error('当前版本的启动程序不在版本目录里，请先核对安装。');
  verifySnapshotIntegrity(root, current.integritySha256);
  let running;
  try { running = await import(pathToFileURL(real).href); }
  catch (error) { return { compatible: false, error }; }
  if (typeof running.startService !== 'function') return { compatible: false };
  try {
    const started = await running.startService(home, deps);
    return { compatible: true, started };
  } catch (error) { return { compatible: false, error }; }
}

export const RUNNING_UPDATER_INCOMPATIBLE_MESSAGE = '当前运行版本的升级程序启动不了新版本，从网页点升级会在启动这一步失败并自动退回。' +
  '请加 --allow-updater-bootstrap 重新准备，再在本仓库执行 node scripts/self-update-control.mjs apply --home <工作区目录> --release <版本编号> 完成这次切换。';

// Read-only candidate compatibility check against the live profile's saved
// organizations, workspace skills, SQLite stores and startup prompt revisions.
// Skipped only when this home has no saved organizations yet (for example an
// isolated test workspace).
export function checkLiveHomeCompatibility(homePath, snapshotPath, { nodePath = process.execPath, env = process.env } = {}) {
  const { rootDir } = resolveRuntimePaths(homePath);
  const configFile = join(rootDir, 'system-config.json');
  if (!existsSync(configFile)) return { status: 'skipped', warnings: [] };
  const probeScript = `
    import { existsSync, readFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const [snap, rootDir] = process.argv.slice(1);
    const { HealthInspector } = await import(pathToFileURL(join(snap, 'jarvis/process-runtime/health-inspector.mjs')).href);
    const { canonicalRoleSkill, checkStoredStartupPrompts } = await import(pathToFileURL(join(snap, 'lib/process-runtime.js')).href);
    const { readOriginalAdoption } = await import(pathToFileURL(join(snap, 'jarvis/process-runtime/original-adoption.mjs')).href);
    const cfg = JSON.parse(readFileSync(join(rootDir, 'system-config.json'), 'utf8'));
    if (!Array.isArray(cfg?.nodes) || !cfg.nodes.length) {
      console.log(JSON.stringify({ status: 'skipped', errors: [], warnings: [] }));
      process.exit(0);
    }
    const inspector = new HealthInspector({});
    const errors = [], warnings = [];
    const rootState = join(rootDir, 'instances', 'root', 'state');
    if (existsSync(join(rootState, 'original-adoption.json'))) {
      try { readOriginalAdoption(rootState); }
      catch (err) { errors.push({ orgId: 'root', name: '集团中枢', code: 'original-adoption', message: err.message }); }
    }
    let processes;
    try { processes = JSON.parse(readFileSync(join(rootDir, 'processes.json'), 'utf8')); } catch {}
    const activeChildren = new Set(Array.isArray(processes?.instances)
      ? processes.instances.filter(r => r?.instanceId && r.instanceId !== 'root' && !r.explicitlyStopped && ['running', 'starting'].includes(r.phase)).map(r => r.instanceId)
      : []);
    for (const node of cfg.nodes) {
      if (typeof node?.id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(node.id)) {
        errors.push({ orgId: String(node?.id ?? ''), name: String(node?.name ?? node?.id ?? '未知部门'), code: 'node-id', message: '部门编号无效，请检查组织配置。' });
        continue;
      }
      const stateDir = join(rootDir, 'instances', node.id, 'state');
      const workerSkills = Array.isArray(node.workerSkills) ? node.workerSkills : [];
      const roleSkills = workerSkills.map(s => canonicalRoleSkill?.(s) ?? s).filter(s => s.startsWith('sj-'));
      const health = await inspector.checkStartup({ node: { ...node, instanceId: node.id, stateDir }, roleSkills });
      for (const issue of health.issues.filter(i => !i.code.startsWith('model-'))) {
        errors.push({ orgId: node.id, name: node.name || node.id, code: issue.code, message: issue.message });
      }
      if (health.issues.some(i => i.code === 'sqlite')) continue;
      try {
        checkStoredStartupPrompts(stateDir, workerSkills, { includeWorker: node.id !== 'root' });
      } catch (err) {
        const entry = { orgId: node.id, name: node.name || node.id, code: 'startup-prompt', message: err.message };
        if (node.id === 'root' || activeChildren.has(node.id)) errors.push(entry);
        else warnings.push(entry);
      }
    }
    console.log(JSON.stringify({ status: errors.length ? 'failed' : 'passed', errors, warnings }));
  `;
  const probeEnv = buildEnv({}, { PATH: env.PATH, LANG: env.LANG, SystemRoot: env.SystemRoot }, nodePath);
  let parsed;
  try {
    const out = execFileSync(nodePath, ['--input-type=module', '-e', probeScript, snapshotPath, rootDir], {
      cwd: snapshotPath, env: probeEnv, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lastLine = out.trim().split('\n').filter(Boolean).at(-1) ?? '';
    parsed = JSON.parse(lastLine);
  } catch (error) {
    const detail = [error.stdout, error.stderr].filter(Boolean).join('\n').trim() || error.message;
    throw Object.assign(new Error(redactTokens(`无法核对新版本与现有组织数据的兼容性。\n${detail.slice(-2048)}`)), {
      code: 'LIVE_COMPATIBILITY_FAILED', issues: [],
    });
  }
  const warnings = (parsed.warnings ?? []).map(w => ({ ...w, message: redactTokens(String(w?.message ?? '')) }));
  if (parsed.errors?.length) {
    const summary = parsed.errors.map(issue => `${issue.name}（${issue.orgId}）[${issue.code}]: ${issue.message}`).join('\n');
    throw Object.assign(new Error(redactTokens(`新版本与现有组织数据不兼容，已在打包阶段拦下：\n${summary}`)), {
      code: 'LIVE_COMPATIBILITY_FAILED', issues: parsed.errors, warnings,
    });
  }
  return { status: parsed.status ?? 'passed', warnings };
}

async function stagingBoot({ nodePath, dshPackage, releaseId, snapshotPath, metaDir, skipChrome, current, allowUpdaterBootstrap }) {
  const home = mkdtempSync(join(tmpdir(), 'superjarvis-stage-'));
  // Do not inherit model keys, live profile paths, a browser profile or a user's local credential source.
  const env = buildEnv({
    HOME: home, USERPROFILE: home, DSH_HOME: home, SUPERJARVIS_HOME: home, TMPDIR: home,
    LOCALAPPDATA: join(home, 'local'), APPDATA: join(home, 'appdata'),
  }, { PATH: process.env.PATH, LANG: process.env.LANG, SystemRoot: process.env.SystemRoot }, nodePath);
  let child, started;
  try {
    // Reuse the shipped profile presets and permission configuration. setup-local only writes configuration.
    run(home, nodePath, [join(snapshotPath, 'jarvis/dsh/setup-local.mjs'), home, dshPackage], env);
    const port = await loopbackPort();
    const launchFile = join(home, 'launch.json');
    const config = readJson(launchFile);
    const installed = join(home, 'profiles/jarvis/node_modules/dsh-superagent');
    if (config.profile !== 'jarvis' || realpathSync(installed) !== realpathSync(snapshotPath)) {
      throw new Error('检查用的配置没有指向新版本。');
    }
    writeJsonAtomic(launchFile, { home, profile: 'jarvis', dshPackage, nodePath, port });
    const deps = () => ({
      nodePath, onSpawn: spawned => { child = spawned; },
      spawnImpl: (bin, args, options) => spawn(bin, args, { ...options, detached: false, env }),
    });
    const attempt = await startWithRunningUpdater(current, home, deps());
    let runningUpdater = attempt.compatible;
    if (runningUpdater === true) {
      started = attempt.started;
      if (!child?.pid || started?.pid !== child.pid) runningUpdater = false;
    }
    if (runningUpdater === false) {
      // Never leave the copy started by the running updater behind before deciding or retrying.
      try { if (child?.pid) await stopService(home, { graceMs: 30_000, restarting: true }); }
      catch { /* terminateChild below still ends the exact child */ }
      await terminateChild(child);
      child = started = undefined;
      if (!allowUpdaterBootstrap) {
        throw Object.assign(new Error(RUNNING_UPDATER_INCOMPATIBLE_MESSAGE +
          (attempt.error?.message ? '\n启动时的错误：' + redactTokens(attempt.error.message) : '')), {
          code: 'RUNNING_UPDATER_INCOMPATIBLE', detail: redactTokens(attempt.error?.message ?? ''),
        });
      }
    }
    started ??= await startService(home, deps());
    if (!child?.pid || started.pid !== child.pid) throw new Error('无法确认检查用的服务身份。');
    const { url, cookie } = await checkWorkbench(home, port, child.pid, releaseId);
    const chrome = !skipChrome && installedChrome();
    const browser = chrome
      ? await checkChrome(chrome, home, env, url, cookie, join(metaDir, 'screenshots/workbench.png'))
      : { status: skipChrome ? 'skipped' : 'unavailable' };
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('检查用的服务提前退出了。');
    return { browser, runningUpdater };
  } finally {
    try {
      if (started && child?.pid === started.pid) await stopService(home, { graceMs: 30_000, restarting: true });
    } finally {
      await terminateChild(child);
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function stageRelease({
  sourceDir = process.cwd(), homePath, title, summary, allowDirty = false, allowUpdaterSelfEdit = false,
  skipChecks = false, skipStagingBoot = false, skipChrome = false, nodePath, dshPackage, allowUpdaterBootstrap = false,
} = {}) {
  if (!homePath) throw new Error('请指定要更新的工作区目录。');
  homePath = realpathSync(homePath);
  sourceDir = realpathSync(sourceDir);
  const current = detectRunningRelease(homePath);
  const metadata = collectReleaseMetadata(sourceDir, current, { allowDirty, allowUpdaterSelfEdit });
  nodePath = nodePath ? verifyNode24Executable(nodePath) : resolveNode24Executable(homePath);
  const env = buildEnv({}, process.env, nodePath);
  if (!skipChecks) {
    run(sourceDir, 'pnpm', ['typecheck'], env, 600_000);
    run(sourceDir, 'pnpm', ['build'], env, 600_000);
    run(sourceDir, nodePath, ['--test', 'jarvis/plain-language-copy.test.mjs'], env, 120_000);
  }
  const { rootDir, releasesDir } = resolveSelfUpdatePaths(homePath);
  for (const dir of [rootDir, releasesDir]) {
    if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    if (realpathSync(dir) !== dir) throw new Error('发布目录不能指向其他位置。');
  }
  const releaseId = `rel-${Date.now()}-${metadata.commit.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
  const releaseDir = join(releasesDir, releaseId), metaDir = releaseDir + '-meta';
  const snapshotPath = join(releaseDir, 'snapshot');
  const stagingInitDir = releaseDir + '.tmp';
  let published = false, keep = false;
  // Pruning ignores .tmp directories. Publish only once the live PID is visible.
  mkdirSync(stagingInitDir);
  try {
    writeJsonAtomic(join(stagingInitDir, '.staging.json'), { pid: process.pid });
    renameSync(stagingInitDir, releaseDir);
    published = true;
    const { files, integritySha256, ...dependencies } = assembleSnapshot(sourceDir, snapshotPath, current, nodePath, { rootDir, releaseId });
    const protectedFiles = protectedChanges(snapshotPath, current, allowUpdaterSelfEdit);
    if (!isDeepStrictEqual(metadata.protectedChanges, protectedFiles) || dependencies.dependencyHash !== metadata.dependencyHash ||
        !isDeepStrictEqual(metadata, collectReleaseMetadata(sourceDir, current, { allowDirty, allowUpdaterSelfEdit }))) {
      throw new Error('检查期间源文件有改动，请重新准备更新。');
    }
    verifySnapshotIntegrity(snapshotPath, integritySha256);
    // Run the verifier shipped with the updater, never a replacement supplied by the candidate.
    const health = JSON.parse(run(snapshotPath, nodePath, [packageHealth, snapshotPath], env));
    if (!health.files?.includes('/jarvis/') || !health.digest) throw new Error('未能确认发布包里的工作台文件完整。');
    const liveCompatibility = checkLiveHomeCompatibility(homePath, snapshotPath, { nodePath, env });
    // The isolated process reads this identity during boot. No digest or registration is available until checks pass.
    if (!skipStagingBoot) {
      dshPackage ??= existsSync(join(homePath, 'launch.json')) ? readLaunchConfig(homePath).dshPackage : process.env.JARVIS_DSH_PACKAGE;
      if (!dshPackage) throw new Error('没有找到启动服务所需的程序目录，请检查 launch.json。');
      writeJsonAtomic(join(releaseDir, 'release-manifest.json'), { releaseId, staging: true });
    }
    const { browser, runningUpdater } = skipStagingBoot ? { browser: { status: 'skipped' }, runningUpdater: 'skipped' } : await stagingBoot({
      nodePath, releaseId, snapshotPath, metaDir, skipChrome, dshPackage: resolve(dshPackage), current, allowUpdaterBootstrap,
    });
    verifySnapshotIntegrity(snapshotPath, integritySha256);
    if (current?.releaseId !== detectRunningRelease(homePath)?.releaseId) throw new Error('检查期间运行的版本已切换，请重新准备更新。');
    const stagedAt = new Date().toISOString();
    const manifest = {
      ...metadata, ...dependencies, releaseId, snapshotPath, files, integritySha256, stagedAt, createdAt: stagedAt,
      stagedFromReleaseId: current?.releaseId ?? null,
      title: title || run(sourceDir, 'git', ['log', '-1', '--format=%s', metadata.commit]).trim(),
      summary: summary ?? '', isLegacyBaseline: false,
      checks: {
        typecheck: skipChecks ? 'skipped' : true, build: skipChecks ? 'skipped' : true,
        plainLanguage: skipChecks ? 'skipped' : true, packageHealth: true,
        liveCompatibility: liveCompatibility.status === 'skipped' ? 'skipped' : true,
        smoke: skipStagingBoot ? 'skipped' : true, chrome: browser.status, runningUpdater,
      },
      ...(liveCompatibility.warnings?.length ? { liveCompatibilityWarnings: liveCompatibility.warnings } : {}),
      requiresUpdaterBootstrap: runningUpdater === false,
      packageHealth: health, browser,
      screenshots: browser.status === 'passed' ? [{ file: 'workbench.png', caption: '工作台' }] : [],
    };
    writeJsonAtomic(join(releaseDir, 'release-manifest.json'), manifest);
    writeJsonAtomic(join(metaDir, 'release-manifest.json'), manifest);
    const staged = registerStagedRelease(homePath, manifest);
    keep = staged.releaseId === releaseId;
    return staged;
  } finally {
    if (!published) {
      rmSync(stagingInitDir, { recursive: true, force: true });
    } else if (keep) {
      rmSync(join(releaseDir, '.staging.json'), { force: true });
      try { pruneOldReleasesAndBackups(homePath); }
      catch (error) { console.warn('新版本已准备好，清理旧版本时出错。', redactTokens(error.message)); }
    } else {
      rmSync(releaseDir, { recursive: true, force: true });
      rmSync(metaDir, { recursive: true, force: true });
      dependencyStore.pruneDependencyStore(rootDir, new Set(), releaseId);
    }
  }
}
