import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { installDeepSeekStream } from './deepseek-sse.mjs';
import { vault } from '../vault.mjs';
import { parseProfilePatch } from './profile.mjs';
import { localShutdownState, runLocalProfile } from './local-shutdown.mjs';
import { assertSafeStartup, startService } from './macos-control.mjs';
import { installRedactingLogFilter, sanitizeExistingServerLog } from './server-log-filter.mjs';

// Direct and Windows launches can bypass the macOS launch environment.
delete process.env.SUPERJARVIS_RUN_ID;
delete process.env.SUPERJARVIS_RUN_TOKEN;
const home = resolve(process.argv[2]);
const logFilter = installRedactingLogFilter({ homePath: home });
const supervised = process.argv[3] === '--launch-agent';
try {
  if (supervised) await runLaunchAgent();
  else await launch();
} catch (error) {
  // Node's top-level exception printer writes directly to fd 2.
  console.error(error);
  logFilter.flush();
  process.exitCode = 1;
  // A failed plugin may already have bound a listener. Allow diagnostics
  // to drain, but never leave a failed direct boot running indefinitely.
  if (!supervised) setTimeout(() => process.exit(1), 1000).unref();
}

// Let the regular controller open both filtered pipes before starting DSH.
// launchd supervises this process, so keep the actual service handle alive
// and forward shutdown requests while the service is still running.
async function runLaunchAgent() {
  await startService(home, {
    onSpawn(child) {
      child.ref();
      const stop = () => child.kill('SIGTERM');
      process.on('SIGTERM', stop);
      child.once('exit', code => {
        process.off('SIGTERM', stop);
        process.exitCode = code ?? 1;
      });
    },
  });
}

async function launch() {
  const config = JSON.parse(readFileSync(join(home, 'launch.json'), 'utf8'));
  const launcherLockId = process.env.SUPERJARVIS_UPDATE_LAUNCH_ID;
  delete process.env.SUPERJARVIS_UPDATE_LAUNCH_ID;
  const checkStartup = () => assertSafeStartup(home, { launcherLockId, ownerPid: process.ppid });
  checkStartup();
  async function claimStartup() {
    if (process.platform !== 'win32') return;
    const inheritedNonce = process.argv[3] === '--launcher-nonce' ? process.argv[4] : undefined;
    const nonce = inheritedNonce ?? randomUUID().replaceAll('-', '');
    let helper, result, helperError;
    const startHelper = () => {
      const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      helper = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./start.ps1', import.meta.url)),
        '-HomePath', home, '-NodePath', process.execPath, '-Desktop', '-BootProcessId', String(process.pid), '-BootNonce', nonce],
      { windowsHide: true, cwd: dirname(shell), stdio: 'ignore' });
      helper.once('exit', code => { result = code ?? 1; });
      helper.once('error', error => { helperError = error; });
      helper.unref();
    };
    if (!inheritedNonce) startHelper();
    for (let attempt = 0; attempt < 700; attempt++) {
      try {
        const record = JSON.parse(readFileSync(join(home, 'launcher-state.json'), 'utf8'));
        if (record.pid === process.pid && record.bootNonce === nonce) return;
      } catch {}
      if (helperError) throw new Error('The local Jarvis startup coordinator could not run.');
      if (result !== undefined) process.exit(result);
      // A managed boot can recover if its PowerShell caller died before recording it.
      if (inheritedNonce && !helper && attempt >= 10) startHelper();
      await delay(50);
    }
    throw new Error('The local Jarvis startup claim timed out.');
  }
  await claimStartup();
  // The Windows launcher can spend several seconds waiting for its claim.
  if (process.platform === 'win32') checkStartup();
  // The macOS controller cleans before opening its pipes. Other callers may
  // already have redirected the standard file descriptors into these logs.
  for (const [name, fd] of [['server.log', 1], ['server.err.log', 2]]) {
    sanitizeExistingServerLog(join(home, name), { redirectedFd: fd });
  }
  process.env.DSH_HOME = home;
  // Complete the migration after claiming this startup, before DSH reads its presets.
  if (config.profile === 'jarvis' && existsSync(join(home, 'profiles/jarvis/cordis.patch.yml'))) {
    const { migrateLocalTimeouts } = await import('./setup-local.mjs');
    await migrateLocalTimeouts(home, config.dshPackage);
  }
  if (existsSync(join(home, 'credential-source.json'))) {
    const source = JSON.parse(readFileSync(join(home, 'credential-source.json'), 'utf8'));
    const db = new DatabaseSync(source.dataFile, { readOnly: true });
    const model = JSON.parse(db.prepare("SELECT value FROM settings WHERE id='model'").get().value); db.close();
    const patch = await parseProfilePatch(readFileSync(join(home, 'profiles', config.profile, 'cordis.patch.yml'), 'utf8'), config.dshPackage);
    const route = patch.find(item => item.id === 'llm-pi-ai')?.config?.providers?.['jarvis-provider'];
    if (!source.endpoint || source.endpoint !== model.endpoint || route?.baseURL !== source.endpoint) throw new Error('Model endpoint changed; review the credential binding before restarting Jarvis');
    process.env.JARVIS_DSH_MODEL_KEY = model.encryptedKey ? vault.open(model.encryptedKey) : '';
  }
  const registration = {
    pid: process.pid, startedAt: new Date().toISOString(),
    url: `http://127.0.0.1:${config.port}/`, jarvisUrl: `http://127.0.0.1:${config.port}/jarvis/`,
  };
  const runFile = promisify(execFile);
  async function ownsListener() {
    if (process.platform !== 'win32') return true;
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await runFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      fileURLToPath(new URL('./listener-identity.ps1', import.meta.url)), '-QueryPort', String(config.port)],
    // PowerShell's compiler inspects its working directory. A selected package
    // can live in a directory that the helper may read but cannot enumerate.
    { windowsHide: true, cwd: dirname(shell), timeout: 5000, maxBuffer: 1024 * 1024 });
    const owners = JSON.parse(stdout.replace(/^\uFEFF/, ''));
    return Array.isArray(owners) && owners.length > 0 && owners.every(pid => pid === process.pid);
  }

  async function publishRuntime() {
    const response = await fetch(registration.jarvisUrl + 'api/health', { redirect: 'error', signal: AbortSignal.timeout(1000) });
    try {
      if (response.status !== 200) return;
      const health = await response.json();
      if (health.ready !== true || health.app !== 'jarvis' || health.runtime !== 'dsh' || health.pid !== process.pid || !await ownsListener()) return;
      const local = localShutdownState();
      if (local) {
        if (local.shutdown || health.startedAt !== registration.startedAt) return;
        registration.localShutdown = 1;
      }
    } finally { await response.body?.cancel().catch(() => {}); }
    const file = join(home, 'runtime.json'), temporary = file + '.' + randomUUID() + '.tmp';
    try {
      // This process alone publishes ready identity, including for direct boot callers.
      try {
        const pending = JSON.parse(readFileSync(join(home, 'launcher-state.json'), 'utf8'));
        if (pending.pid === process.pid && typeof pending.processStartedAt === 'string') registration.processStartedAt = pending.processStartedAt;
      } catch {}
      writeFileSync(temporary, JSON.stringify(registration), { flag: 'wx' });
      renameSync(temporary, file);
      clearInterval(registrationTimer);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  // An unreferenced watcher never keeps a failed/finished CLI alive, and survives the
  // PowerShell caller's timeout while the actual host continues booting.
  let checking = false;
  const registrationTimer = setInterval(() => {
    if (checking) return;
    checking = true;
    void publishRuntime().catch(() => {}).finally(() => { checking = false; });
  }, 200);
  registrationTimer.unref();
  process.argv = [process.execPath, join(config.dshPackage, 'lib/bin.js'), '--profile', config.profile, '--host', '127.0.0.1', '--port', String(config.port), '--no-open'];
  installDeepSeekStream(config.dshPackage);
  const { runCli } = await import(pathToFileURL(join(config.dshPackage, 'lib/bin.js')));
  await runLocalProfile(runCli, config.dshPackage, process, registration.startedAt);
}
