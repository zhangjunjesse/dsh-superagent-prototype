import { EventEmitter, once } from 'node:events';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { listen } from '../http.test-helpers.mjs';
import { installMacosEntry } from './install-macos-app.mjs';
import {
  acquireLock,
  buildOpenTargetUrl,
  ControlError,
  defaultProbePort,
  inspectState,
  latestLaunchUrl,
  LAUNCH_LOCAL,
  openService,
  psField,
  readLaunchConfig,
  redactTokens,
  renderLaunchAgentPlist,
  resolveNode24Executable,
  startSecond,
  startService,
  stopService,
  restartService,
  runCli,
  validLaunchUrl,
  verifyNode24Executable,
} from './macos-control.mjs';

const VALID_TOKEN = 'AbCdEf0123456789_-AbCdEf0123456789_-AbCdEf0';

function makeHome(port = 4318) {
  const dir = mkdtempSync(join(tmpdir(), 'superjarvis-macos-test-'));
  writeFileSync(join(dir, 'launch.json'), JSON.stringify({
    home: dir,
    dshPackage: '/tmp/fake-dsh',
    profile: 'jarvis',
    port,
  }));
  return dir;
}

// Keep the ordinary loopback transport wherever it is available. The shared
// helper uses paired streams only for listen EPERM, retaining both HTTP parsers.
async function controlListener(t, server) {
  const { port, fetch, createConnection } = await listen(t, server);
  if (!createConnection) return { port, deps: {} };
  const fetchImpl = (url, options) => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:' + port);
    return fetch(url, options);
  };
  const probePort = async requested => {
    const response = await fetchImpl('http://127.0.0.1:' + requested + '/jarvis/api/health');
    await response.body?.cancel();
    return true; // Even a foreign or unhealthy HTTP reply confirms an occupied endpoint.
  };
  return { port, deps: { fetchImpl, probePort } };
}

async function freePort(t) {
  const server = createServer();
  const { port } = await listen(t, server);
  if (!server.listening) {
    // A paired listener's URL has a synthetic port. The stopped-service cases
    // still use real connection probes, so find an unoccupied ephemeral port.
    for (let i = 0; i < 10; i++) {
      const candidate = randomInt(49152, 65536);
      if (!await defaultProbePort(candidate)) return candidate;
    }
    assert.fail('No unused loopback port available for the stopped-service check');
  }
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('validLaunchUrl and redactTokens validate and scrub launch URLs', () => {
  const ok = `http://127.0.0.1:4318/?token=${VALID_TOKEN}`;
  assert.equal(validLaunchUrl(ok, 4318), true);
  assert.equal(validLaunchUrl(`http://127.0.0.1:4399/?token=${VALID_TOKEN}`, 4399), true);
  assert.equal(validLaunchUrl(`http://localhost:4318/?token=${VALID_TOKEN}`, 4318), false);
  assert.equal(validLaunchUrl(`http://127.0.0.1:4318/jarvis/?token=${VALID_TOKEN}`, 4318), false);
  assert.equal(validLaunchUrl('http://127.0.0.1:4318/?token=short', 4318), false);

  const raw = `dsh web: ${ok}\nGET /?token=${VALID_TOKEN}&x=1`;
  const scrubbed = redactTokens(raw);
  assert.ok(!scrubbed.includes(VALID_TOKEN));
  assert.match(scrubbed, /\?token=<REDACTED>/);

  assert.equal(buildOpenTargetUrl(ok), `${ok}#jarvis-fullscreen`);
  assert.equal(buildOpenTargetUrl(ok, { dshMode: true }), ok);
  assert.equal(buildOpenTargetUrl(`${ok}#custom`), `${ok}#custom`);
});

test('latestLaunchUrl scans backwards past 64KB chunks and ignores invalid lines', async () => {
  const dir = makeHome(4325);
  try {
    const oldToken = '0123456789_-0123456789_-0123456789_-0123456';
    const padding = 'info: noise line\n'.repeat(5000);
    const log = [
      `dsh web: http://127.0.0.1:4325/?token=${oldToken}`,
      padding,
      `dsh web: http://127.0.0.1:4325/?token=${VALID_TOKEN}`,
      'dsh web: http://localhost:4325/?token=invalid',
      padding,
    ].join('\n');
    writeFileSync(join(dir, 'server.log'), log);
    assert.equal(await latestLaunchUrl(dir, 4325), `http://127.0.0.1:4325/?token=${VALID_TOKEN}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectState detects stopped, running, and conflict against HTTP servers', async t => {
  const unused = await freePort(t);
  const stoppedHome = makeHome(unused);
  try {
    const stopped = await inspectState(stoppedHome);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.port, unused);
  } finally {
    rmSync(stoppedHome, { recursive: true, force: true });
  }

  let healthPayload = { ready: true, app: 'jarvis', runtime: 'dsh', pid: process.pid };
  const server = createServer((req, res) => {
    if (req.url === '/jarvis/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(healthPayload));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { port, deps } = await controlListener(t, server);
  const home = makeHome(port);
  try {
    writeFileSync(join(home, 'runtime.json'), JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      url: `http://127.0.0.1:${port}/`,
      jarvisUrl: `http://127.0.0.1:${port}/jarvis/`,
    }));
    const running = await inspectState(home, deps);
    assert.equal(running.status, 'running');
    assert.equal(running.pid, process.pid);

    healthPayload = { ready: true, app: 'other', runtime: 'other', pid: process.pid + 1 };
    const conflict = await inspectState(home, deps);
    assert.equal(conflict.status, 'conflict');
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});

test('stopService is idempotent and never kills an unverified external process', async t => {
  const unused = await freePort(t);
  const stoppedHome = makeHome(unused);
  try {
    writeFileSync(join(stoppedHome, 'runtime.json'), JSON.stringify({ pid: 99999999 }));
    const first = await stopService(stoppedHome, { isPidAlive: () => false });
    assert.equal(first.status, 'already-stopped');
    assert.equal(existsSync(join(stoppedHome, 'runtime.json')), false);
    const second = await stopService(stoppedHome, { isPidAlive: () => false });
    assert.equal(second.status, 'already-stopped');
  } finally {
    rmSync(stoppedHome, { recursive: true, force: true });
  }

  const foreignServer = createServer((_req, res) => { res.writeHead(200); res.end('foreign'); });
  const { port, deps: foreign } = await controlListener(t, foreignServer);
  const conflictHome = makeHome(port);
  let killed = false;
  try {
    writeFileSync(join(conflictHome, 'runtime.json'), JSON.stringify({ pid: 424242 }));
    await assert.rejects(
      () => stopService(conflictHome, {
        ...foreign,
        isPidAlive: () => true,
        readPsCommand: () => 'python3 -m http.server',
        killPid: () => { killed = true; },
      }),
      error => error instanceof ControlError && error.exitCode === 2 && error.code === 'port-conflict',
    );
    assert.equal(killed, false);
  } finally {
    await new Promise(resolve => foreignServer.close(resolve));
    rmSync(conflictHome, { recursive: true, force: true });
  }

  const jarvisServer = createServer((req, res) => {
    if (req.url === '/jarvis/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true, app: 'jarvis', runtime: 'dsh', pid: 51515 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { port: jarvisPort, deps: jarvis } = await controlListener(t, jarvisServer);
  const runHome = makeHome(jarvisPort);
  let alive = true;
  const signals = [];
  try {
    writeFileSync(join(runHome, 'runtime.json'), JSON.stringify({
      pid: 51515,
      startedAt: new Date().toISOString(),
    }));
    const stopped = await stopService(runHome, {
      ...jarvis,
      isPidAlive: pid => pid === 51515 && alive,
      killPid: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === 'SIGTERM') alive = false;
      },
    });
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.pid, 51515);
    assert.deepEqual(signals, [[51515, 'SIGTERM']]);
    assert.equal(existsSync(join(runHome, 'runtime.json')), false);
  } finally {
    await new Promise(resolve => jarvisServer.close(resolve));
    rmSync(runHome, { recursive: true, force: true });
  }
});

function shutdownFixture(t) {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'runtime.json');
  const owner = { pid: 51515, startedAt: '2026-12-18T00:00:00.000Z' };
  writeFileSync(file, JSON.stringify(owner));
  const signals = [];
  let alive = true;
  const deps = {
    graceMs: 0,
    isPidAlive: pid => pid === owner.pid && alive,
    fetchImpl: async () => Response.json({ ready: true, app: 'jarvis', runtime: 'dsh', pid: owner.pid }),
    readPsCommand: () => `${process.execPath} ${LAUNCH_LOCAL} ${home}`,
    killPid: (pid, signal) => {
      assert.equal(pid, owner.pid);
      signals.push(signal);
    },
    spawnImpl: () => assert.fail('Must not start a replacement before exit'),
  };
  return { home, file, owner, signals, deps, exit: () => { alive = false; } };
}

function localShutdownFixture(t) {
  const fixture = shutdownFixture(t);
  const { file, owner, deps } = fixture;
  owner.localShutdown = 1;
  writeFileSync(file, JSON.stringify(owner));
  const health = { app: 'jarvis', runtime: 'dsh', pid: owner.pid, startedAt: owner.startedAt, ready: true };
  deps.fetchImpl = async () => Response.json(health, { status: health.ready ? 200 : 503 });
  deps.probePort = async () => true;
  return { ...fixture, health };
}

test('a local profile reports draining or failed shutdown and refuses startup, browser open and foreground run', async t => {
  const health = { ready: false, app: 'jarvis', runtime: 'dsh', pid: process.pid, startedAt: new Date().toISOString() };
  const server = createServer((req, res) => {
    assert.equal(req.url, '/jarvis/api/health');
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(health));
  });
  const { port, deps } = await controlListener(t, server);
  // The foreground CLI reads global fetch directly.
  if (deps.fetchImpl) t.mock.method(globalThis, 'fetch', deps.fetchImpl);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const home = makeHome(port);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'runtime.json');
  const owner = { pid: process.pid, startedAt: health.startedAt, localShutdown: 1 };
  writeFileSync(file, JSON.stringify(owner));
  for (const shutdown of ['draining', 'failed']) {
    health.shutdown = shutdown;
    const state = await inspectState(home);
    assert.equal(state.status, 'stopping');
    assert.equal(state.shutdown, shutdown);
    assert.equal(state.pid, owner.pid);
    assert.equal(state.startedAt, owner.startedAt);
    assert.match(state.detail, shutdown === 'failed' ? /清理失败/ : /正在保存/);
    const refused = error => error instanceof ControlError && error.exitCode === 3 && error.code === 'stopping' && error.message === state.detail;
    await assert.rejects(startService(home), refused);
    await assert.rejects(openService(home, { noBrowser: false }, { openBrowser: () => assert.fail('cannot open during shutdown') }), refused);
    await assert.rejects(runCli(['run', '--home', home]), refused);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
    assert.equal(existsSync(join(home, 'launcher.lock')), false);
  }
});

test('local stop and restart preserve the owner on timeout, wait through a drain and retry only on a confirmed failure', async t => {
  for (const operation of [stopService, restartService]) {
    const { home, file, owner, signals, deps, health } = localShutdownFixture(t);
    const timeout = error => error instanceof ControlError && error.code === 'stop-timeout';
    assert.equal((await inspectState(home, deps)).status, 'running');
    await assert.rejects(operation(home, deps), timeout);
    assert.deepEqual(signals, ['SIGTERM']);
    Object.assign(health, { ready: false, shutdown: 'draining' });
    await assert.rejects(operation(home, deps), timeout);
    assert.deepEqual(signals, ['SIGTERM']);
    health.shutdown = 'failed';
    await assert.rejects(operation(home, deps), timeout);
    assert.deepEqual(signals, ['SIGTERM', 'SIGTERM']);
    deps.fetchImpl = async () => { throw new Error('listener closed'); };
    deps.probePort = async () => false;
    await assert.rejects(operation(home, deps), timeout);
    assert.deepEqual(signals, ['SIGTERM', 'SIGTERM']);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
  }
});

test('local stop only clears runtime after observing process exit', async t => {
  for (const shutdown of ['draining', 'failed']) {
    const { home, file, exit, owner, signals, deps, health } = localShutdownFixture(t);
    Object.assign(health, { ready: false, shutdown });
    const kill = deps.killPid;
    deps.killPid = (pid, signal) => { kill(pid, signal); exit(); };
    if (shutdown === 'draining') {
      deps.graceMs = 2000;
      setImmediate(exit);
    }
    const result = await stopService(home, deps);
    assert.equal(result.status, 'stopped');
    assert.equal(result.pid, owner.pid);
    assert.deepEqual(signals, shutdown === 'draining' ? [] : ['SIGTERM']);
    assert.equal(existsSync(file), false);
  }
});

test('neither a stale health reply nor an unknown shutdown state can authorize a signal using the old command line fallback', async t => {
  const { home, file, owner, signals, deps, health } = localShutdownFixture(t);
  const original = { ...health };
  for (const fields of [
    { ready: true, startedAt: 'a prior generation' }, { ready: true, startedAt: undefined },
    { shutdown: 'failed', startedAt: 'a prior generation' }, { shutdown: 'failed', startedAt: undefined },
    { shutdown: 'failed', app: 'other' }, { shutdown: 'failed', runtime: 'other' },
    { shutdown: 'failed', pid: owner.pid + 1 }, { shutdown: 'unrecognized' },
  ]) {
    Object.assign(health, original, { ready: false, shutdown: undefined }, fields);
    assert.equal((await inspectState(home, deps)).status, 'conflict');
    await assert.rejects(stopService(home, deps), error => error instanceof ControlError && error.exitCode === 2);
    assert.deepEqual(signals, []);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
  }
});

test('a replaced local owner invalidates an in-flight cleanup probe even when its PID is reused', async t => {
  const { home, file, owner, signals, deps, health } = localShutdownFixture(t);
  const next = { ...owner, startedAt: '2026-12-19T00:00:00.000Z' };
  Object.assign(health, { ready: false, shutdown: 'failed' });
  const readHealth = deps.fetchImpl;
  deps.fetchImpl = async () => {
    writeFileSync(file, JSON.stringify(next));
    return readHealth();
  };
  await assert.rejects(stopService(home, deps), error => error instanceof ControlError && error.code === 'owner-changed');
  assert.deepEqual(signals, []);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), next);
});

test('restart stops at the grace deadline without escalating or losing the draining owner', async t => {
  const { home, file, owner, signals, deps } = shutdownFixture(t);
  await assert.rejects(restartService(home, deps), error => error instanceof ControlError && error.code === 'stop-timeout');
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);

  // Losing the HTTP listener during shutdown does not prove process exit on the next attempt.
  deps.fetchImpl = async () => { throw new Error('listener closed'); };
  deps.probePort = async () => false;
  await assert.rejects(restartService(home, deps), error => error instanceof ControlError && error.code === 'stop-timeout');
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
});

test('start and open recheck the recorded owner while holding the launcher lock', async t => {
  for (const start of [startService, (home, deps) => openService(home, { noBrowser: true }, deps)]) {
    const { home, file, owner, deps } = shutdownFixture(t);
    deps.fetchImpl = async () => { throw new Error('listener closed'); };
    deps.probePort = async () => false;
    await assert.rejects(start(home, deps), error => error instanceof ControlError && error.code === 'owner-active');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
    assert.equal(existsSync(join(home, 'launcher.lock')), false);
  }
});

test('foreground run refuses a live owner after its listener closes', async t => {
  const home = makeHome(await freePort(t));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = { pid: process.pid, startedAt: new Date().toISOString() };
  writeFileSync(join(home, 'runtime.json'), JSON.stringify(owner));
  await assert.rejects(runCli(['run', '--home', home]), error => error instanceof ControlError && error.code === 'owner-active');
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8')), owner);
});

test('explicit stop may escalate but only clears the runtime after observed exit', async t => {
  const { home, file, owner, signals, deps, exit } = shutdownFixture(t);
  await assert.rejects(stopService(home, deps), error => error instanceof ControlError && error.code === 'stop-timeout');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
  const record = deps.killPid;
  deps.killPid = (pid, signal) => { record(pid, signal); if (signal === 'SIGKILL') exit(); };
  assert.equal((await stopService(home, deps)).status, 'stopped');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL', 'SIGTERM', 'SIGKILL']);
  assert.equal(existsSync(file), false);
});

test('explicit stop refuses escalation when the recorded owner or process identity changed', async t => {
  for (const changed of ['runtime', 'home', 'script', 'executable']) {
    const { home, file, owner, signals, deps } = shutdownFixture(t);
    const replacement = { ...owner, startedAt: '2026-12-18T00:00:30.000Z' };
    const record = deps.killPid, originalCommand = deps.readPsCommand;
    deps.readPsCommand = () => {
      if (!signals.length || changed === 'runtime') return originalCommand();
      if (changed === 'script') return `node /other/launch-local.mjs ${home}`;
      if (changed === 'executable') return `python3 ${LAUNCH_LOCAL} ${home}`;
      return `node ${LAUNCH_LOCAL} /another/home`;
    };
    deps.killPid = (pid, signal) => {
      record(pid, signal);
      if (changed === 'runtime') writeFileSync(file, JSON.stringify(replacement));
    };
    await assert.rejects(stopService(home, deps), error => error instanceof ControlError && error.code === 'owner-changed');
    assert.deepEqual(signals, ['SIGTERM']);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), changed === 'runtime' ? replacement : owner);
  }
});

function installLauncher(root) {
  const script = join(root, 'jarvis/dsh/launch-local.mjs');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, '');
  return script;
}

test('psField preserves UTF-8 arguments and a parseable start time under LC_ALL=C', { skip: process.platform === 'win32' }, async () => {
  const path = '/tmp/测试路径/项目';
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', path], { stdio: 'ignore' });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  const previous = process.env.LC_ALL;
  try {
    process.env.LC_ALL = 'C';
    assert.ok(psField(child.pid, 'command').includes(path));
    assert.ok(Number.isFinite(startSecond(psField(child.pid, 'lstart'))));
  } finally {
    if (previous === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = previous;
    child.kill();
    await closed;
  }
});

test('legacy stop recognizes release launchers, but rejects unrelated paths, flags and escaped links', async t => {
  const outside = makeHome();
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const artifact = installLauncher(join(outside, '.artifacts/new release/clean'));
  const unrelated = installLauncher(join(outside, 'unrelated'));
  for (const kind of ['home', 'artifact', 'node']) {
    const { home, owner, signals, deps, exit } = shutdownFixture(t);
    const nodePath = '/some folder/node24';
    writeFileSync(join(home, 'launch.json'), JSON.stringify({ ...readLaunchConfig(home), nodePath }));
    const snapshot = installLauncher(join(home, 'self-update/releases/v1/snapshot'));
    const escaped = join(home, 'escape');
    symlinkSync(join(outside, 'unrelated'), escaped, 'dir');
    deps.probePort = async () => false;
    deps.fetchImpl = async () => { throw new Error('listener closed'); };
    for (const command of [
      `node ${unrelated} ${home}`,
      `node ${escaped}/jarvis/dsh/launch-local.mjs ${home}`,
      `node --inspect ${snapshot} ${home}`,
      `python3 ${snapshot} ${home}`,
      `node ${artifact} ${outside}`,
      `node ${artifact} ${home} extra`,
    ]) {
      deps.readPsCommand = () => command;
      await assert.rejects(stopService(home, deps), error => error.code === 'owner-changed');
      assert.deepEqual(signals, []);
    }
    const commands = {
      home: `${nodePath} ${snapshot} ${home}`,
      artifact: `${process.execPath} ${artifact} ${home}`,
      node: `/usr/local/bin/node ${snapshot} ${home}`,
    };
    deps.readPsCommand = () => commands[kind];
    const kill = deps.killPid;
    deps.killPid = (pid, signal) => { kill(pid, signal); exit(); };
    assert.equal((await stopService(home, deps)).pid, owner.pid);
    assert.deepEqual(signals, ['SIGTERM']);
  }
});

test('a release command cannot authorize a stop for an unverified local shutdown owner', async t => {
  const { home, deps, health, signals } = localShutdownFixture(t);
  const snapshot = installLauncher(join(home, 'self-update/releases/v1/snapshot'));
  deps.readPsCommand = () => `node ${snapshot} ${home}`;
  health.startedAt = 'different start';
  await assert.rejects(stopService(home, deps), error => error.code === 'port-conflict');
  assert.deepEqual(signals, []);
});

test('an updater verifies the host launcher and process birth even after a matching local health reply', async t => {
  const { home, file, owner, signals, deps, exit } = localShutdownFixture(t);
  t.after(acquireLock(home, { update: true }));
  const outside = makeHome(48616);
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const release = join(outside, '.artifacts/old release/clean');
  installLauncher(release);
  const plugin = join(home, 'profiles/jarvis/node_modules/dsh-superagent');
  mkdirSync(dirname(plugin), { recursive: true });
  symlinkSync(release, plugin, 'dir');
  const command = [process.execPath, join(plugin, 'jarvis/dsh/launch-local.mjs'), home].join(' ');
  const registered = Date.parse(owner.startedAt), born = registered - 1000;
  deps.restarting = true;
  for (const [cmd, first, final] of [
    [command, null, null],
    [command, registered + 1000, registered + 1000],
    [command, registered - 60_000, registered - 60_000],
    // Both times precede registration, but the PID was reused during health.
    [command, born - 1000, born],
    [command.replace('launch-local.mjs', 'child.mjs'), born, born],
    [command + '-other', born, born],
  ]) {
    let reads = 0;
    deps.readPsCommand = () => cmd;
    deps.readPsStartedAt = () => reads++ ? final : first;
    await assert.rejects(stopService(home, deps), { code: 'owner-changed' });
    assert.deepEqual(signals, []);
  }
  deps.readPsCommand = () => command;
  deps.readPsStartedAt = () => new Date(born).toISOString();
  writeFileSync(file, JSON.stringify({ ...owner, processStartedAt: owner.startedAt }));
  await assert.rejects(stopService(home, deps), { code: 'owner-changed' });
  assert.deepEqual(signals, []);
  writeFileSync(file, JSON.stringify({ ...owner, processStartedAt: new Date(born + 25).toISOString() }));
  const kill = deps.killPid;
  deps.killPid = (...args) => { kill(...args); exit(); };
  assert.equal((await stopService(home, deps)).status, 'stopped');
  assert.deepEqual(signals, ['SIGTERM']);
});

test('an updater cannot escalate a legacy stop after the PID changes identity', async t => {
  const { home, owner, signals, deps } = shutdownFixture(t);
  t.after(acquireLock(home, { update: true }));
  deps.readPsStartedAt = () => Date.parse(owner.startedAt) - (signals.length ? 1000 : 2000);
  await assert.rejects(stopService(home, deps), { code: 'owner-changed' });
  assert.deepEqual(signals, ['SIGTERM']);
});

test('acquireLock reclaims stale locks without unlinking newer owners', () => {
  const dir = mkdtempSync(join(tmpdir(), 'superjarvis-lock-test-'));
  try {
    let clock = 100_000;
    const releaseA = acquireLock(dir, { now: () => clock, lockId: 'lock-a', isPidAlive: () => true });
    assert.ok(releaseA);

    assert.equal(acquireLock(dir, { now: () => clock + 1000, lockId: 'lock-b', isPidAlive: () => true }), undefined);

    const releaseReclaimed = acquireLock(dir, {
      now: () => clock + 70_000,
      lockId: 'lock-c',
      isPidAlive: () => true,
    });
    assert.ok(releaseReclaimed);

    // Calling stale owner's release must NOT delete lock-c.
    releaseA();
    assert.equal(JSON.parse(readFileSync(join(dir, 'launcher.lock'), 'utf8')).lockId, 'lock-c');

    releaseReclaimed();
    assert.equal(existsSync(join(dir, 'launcher.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live backup owner keeps the launcher lock after the normal startup timeout', t => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const release = acquireLock(home, { update: true, now: () => 0 });
  assert.ok(release);
  assert.equal(acquireLock(home, { isPidAlive: () => true }), undefined);
  const next = acquireLock(home, { isPidAlive: () => false });
  assert.ok(next);
  release();
  assert.ok(existsSync(join(home, 'launcher.lock')));
  next();
});

test('foreground startup respects an update in progress and rejects profiles outside the home', async t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const release = acquireLock(home, { update: true });
  await assert.rejects(runCli(['run', '--home', home]), { code: 'owner-active' });
  release();
  writeFileSync(join(home, 'launch.json'), JSON.stringify({ ...readLaunchConfig(home), profile: '../../other' }));
  assert.throws(() => readLaunchConfig(home), { code: 'invalid-config' });
});

test('startService can only reuse the caller’s own update lock, and rechecks after inspection', async t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'launcher.lock');
  const record = { lockId: 'test-update', pid: process.pid, update: true };
  const save = overrides => writeFileSync(file, JSON.stringify({ ...record, ...overrides }));
  const deps = {
    launcherLockId: record.lockId,
    probePort: async () => false,
    spawnImpl() { assert.fail('Cannot start without owning the update lock'); },
  };
  for (const changed of [{ lockId: 'other' }, { pid: process.pid + 1 }, { update: false }]) {
    save(changed);
    await assert.rejects(startService(home, deps), error => error.code === 'owner-changed');
  }
  save({});
  deps.probePort = async () => { save({ lockId: 'replacement' }); return false; };
  await assert.rejects(startService(home, deps), error => error.code === 'owner-changed');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).lockId, 'replacement');
});

test('normal startup and direct boot refuse interrupted updates before any SQLite access', async t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'self-update');
  mkdirSync(dir);
  // Reaching credential loading would throw a different error before importing DSH.
  writeFileSync(join(home, 'credential-source.json'), JSON.stringify({ dataFile: join(home, 'missing.sqlite') }));
  const command = 'node scripts/self-update-control.mjs recover --home';
  const fail = () => assert.fail('Must refuse the launch before contacting the service');
  const deps = { probePort: fail, spawnImpl: fail, killPid: fail };
  const blocked = error => error.code === 'needs-recovery' && error.message.includes(command) && error.message.includes(home);
  for (const [file, value] of [
    ['restore-journal.json', { backupId: 'backup', status: 'restoring' }],
    ['state.json', { needsRecovery: true }],
    ['state.json', { lastResult: { needsRecovery: true, dismissed: true } }],
    ['transaction.json', { phase: 'switching', workerPid: 99_999_999 }],
    ['transaction.json', { phase: 'rolling_back', workerPid: 99_999_999 }],
    ['transaction.json', { phase: 'verifying', workerPid: null }],
    ['transaction.json', { phase: 'releasing', workerPid: 99_999_999 }],
    ['state.json', '{'],
  ]) {
    const path = join(dir, file);
    const bytes = typeof value === 'string' ? value : JSON.stringify(value);
    writeFileSync(path, bytes);
    await assert.rejects(startService(home, deps), blocked);
    await assert.rejects(restartService(home, deps), blocked);
    await assert.rejects(runCli(['run', '--home', home]), blocked);
    const result = spawnSync(process.execPath, [LAUNCH_LOCAL, home], { encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(command) && result.stderr.includes(home), result.stderr);
    assert.doesNotMatch(result.stderr, /SQLITE_|unable to open database/);
    assert.equal(readFileSync(path, 'utf8'), bytes);
    assert.equal(existsSync(join(dir, 'coordination.sqlite')), false);
    assert.equal(existsSync(join(home, 'launcher.lock')), false);
    rmSync(path);
  }
});

test('ordinary starts cannot race a live updater releasing the verified service', async t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'self-update');
  mkdirSync(dir);
  writeFileSync(join(dir, 'transaction.json'), JSON.stringify({ phase: 'releasing', workerPid: process.pid }));
  const fail = () => assert.fail('Must refuse startup before contacting the service');
  await assert.rejects(startService(home, { probePort: fail, spawnImpl: fail }), { code: 'owner-active' });
  await assert.rejects(runCli(['run', '--home', home]), { code: 'owner-active' });
});

test('a journal appearing during startup inspection blocks the final spawn and releases the launcher lock', async t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'self-update');
  mkdirSync(dir);
  await assert.rejects(startService(home, {
    probePort: async () => {
      if (existsSync(join(home, 'launcher.lock'))) writeFileSync(join(dir, 'restore-journal.json'), '{}');
      return false;
    },
    spawnImpl() { assert.fail('Restore began before spawn'); },
  }), { code: 'needs-recovery' });
  assert.equal(existsSync(join(home, 'launcher.lock')), false);
});

test('only the live updater or recovery parent can authorize launch-local and its ID is removed before DSH starts', async t => {
  const home = makeHome(48615), dir = join(home, 'self-update'), dshPackage = join(home, 'dsh');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(dir);
  mkdirSync(join(dshPackage, 'lib'), { recursive: true });
  writeFileSync(join(home, 'launch.json'), JSON.stringify({ ...readLaunchConfig(home), dshPackage, nodePath: process.execPath }));
  writeFileSync(join(dshPackage, 'package.json'), JSON.stringify({ type: 'module' }));
  const report = join(home, 'boot.json');
  // Record entry into DSH, then exit immediately. No port is opened.
  writeFileSync(join(dshPackage, 'lib/bin.js'), [
    "import { writeFileSync } from 'node:fs';",
    'export function runCli() {',
    '  writeFileSync(' + JSON.stringify(report) + ', JSON.stringify({',
    '    home: process.env.DSH_HOME, lock: process.env.SUPERJARVIS_UPDATE_LAUNCH_ID,',
    '  }));',
    '}',
  ].join('\n'));
  const lockId = 'controlled-boot';
  const release = acquireLock(home, { update: true, lockId });
  t.after(release);
  const transaction = join(dir, 'transaction.json');
  const state = join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({ needsRecovery: true }));
  const launch = id => spawnSync(process.execPath, [LAUNCH_LOCAL, home], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, SUPERJARVIS_UPDATE_LAUNCH_ID: id },
  });
  for (const id of [undefined, 'different']) {
    const result = launch(id);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(existsSync(report), false);
  }
  // The same lock ID cannot be used by a different process.
  writeFileSync(join(home, 'launcher.lock'), JSON.stringify({ lockId, update: true, pid: process.ppid }));
  assert.match(launch(lockId).stderr, /无法确认本次更新/);
  writeFileSync(join(home, 'launcher.lock'), JSON.stringify({ lockId, update: true, pid: process.pid }));
  for (const phase of ['starting', 'verifying', 'rolling_back', 'failed']) {
    const recovering = phase === 'failed';
    writeFileSync(transaction, JSON.stringify({ phase, workerPid: recovering ? 99_999_999 : process.pid }));
    writeFileSync(state, JSON.stringify({ needsRecovery: recovering }));
    await assert.rejects(startService(home, {
      ...(recovering ? { allowRecoveryStart: true } : { launcherLockId: lockId }),
      probePort: async () => false,
      timeoutMs: 5000,
    }), { code: 'start-failed' });
    assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), { home });
    rmSync(report);
  }
  release();
  assert.match(launch(lockId).stderr, /无法确认本次更新/);
  assert.equal(existsSync(report), false);
});

test('setup-local records the exact Node 24 used for setup even when PATH points to Node 22', {
  skip: !process.env.JARVIS_DSH_PACKAGE && 'Set JARVIS_DSH_PACKAGE to the installed DSH package',
}, t => {
  const home = mkdtempSync(join(tmpdir(), 'superjarvis-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho 22.23.5\n', { mode: 0o700 });
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, LOCALAPPDATA: '' };
  execFileSync(process.execPath, [join(dirname(LAUNCH_LOCAL), 'setup-local.mjs'), home, env.JARVIS_DSH_PACKAGE], { env });
  assert.equal(readLaunchConfig(home).nodePath, process.execPath);
  assert.equal(resolveNode24Executable(home, { env, currentExecPath: join(bin, 'node') }), process.execPath);
});

test('setup-local does not pin the executable when setup reports Node 22', {
  skip: !process.env.JARVIS_DSH_PACKAGE && 'Set JARVIS_DSH_PACKAGE to the installed DSH package',
}, t => {
  const home = mkdtempSync(join(tmpdir(), 'superjarvis-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Override only the isolated setup process's version, keeping the actual test runtime on Node 24.
  const mockVersion = "Object.defineProperty(process.versions, 'node', { value: '22.23.5' })";
  execFileSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(mockVersion),
    join(dirname(LAUNCH_LOCAL), 'setup-local.mjs'), home, process.env.JARVIS_DSH_PACKAGE,
  ], { env: { ...process.env, LOCALAPPDATA: '' } });
  const launch = JSON.parse(readFileSync(join(home, 'launch.json'), 'utf8'));
  assert.equal(launch.profile, 'jarvis');
  assert.equal(Object.hasOwn(launch, 'nodePath'), false);
});

function nodeAlias(home, folder) {
  const bin = join(home, folder, 'bin/node');
  mkdirSync(dirname(bin), { recursive: true });
  symlinkSync(process.execPath, bin, 'file');
  return bin;
}

test('Node 24 selection checks executability and version before falling through to another absolute path', t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fallback = nodeAlias(home, 'alternate');
  const old = join(home, 'node22');
  const unexecutable = join(home, 'not executable');
  writeFileSync(old, '#!/bin/sh\necho 22.23.5\n', { mode: 0o700 });
  writeFileSync(unexecutable, '#!/bin/sh\necho 24.0.0\n', { mode: 0o600 });
  assert.throws(() => verifyNode24Executable('node'), { code: 'node-version' });
  assert.throws(() => verifyNode24Executable(old), { code: 'node-version' });
  for (const invalid of [old, unexecutable, join(home, 'missing')]) {
    writeFileSync(join(home, 'launch.json'), JSON.stringify({ ...readLaunchConfig(home), nodePath: invalid }));
    assert.equal(resolveNode24Executable(home, { env: { SUPERJARVIS_NODE24: fallback } }), fallback);
    assert.equal(resolveNode24Executable(home, { env: {} }), process.execPath);
    assert.throws(() => resolveNode24Executable(home, { env: {}, currentExecPath: old }), /Node.js 24/);
  }
});

test('LaunchAgent uses verified launch.json Node, PATH and installed launcher even if the controlling Node is unusable', t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const nodePath = nodeAlias(home, 'Node 24 & newer');
  const root = join(home, 'profiles/jarvis/node_modules/dsh-superagent');
  const script = installLauncher(root);
  writeFileSync(join(home, 'launch.json'), JSON.stringify({ ...readLaunchConfig(home), nodePath }));
  const plist = renderLaunchAgentPlist(home, join(home, 'unavailable-node'));
  const escaped = nodePath.replaceAll('&', '&amp;');
  assert.ok(plist.includes(`<string>${escaped}</string>\n    <string>${script}</string>\n    <string>${home}</string>`));
  assert.ok(plist.includes(`<key>PATH</key>\n    <string>${dirname(escaped)}:`));
  assert.ok(plist.includes(`<key>WorkingDirectory</key>\n  <string>${root}</string>`));
  if (process.platform === 'darwin') {
    const file = join(home, 'launch.plist');
    writeFileSync(file, plist);
    execFileSync('plutil', ['-lint', file], { stdio: 'pipe' });
  }
  writeFileSync(join(home, 'launch.json'), JSON.stringify({ nodePath }));
  const preview = renderLaunchAgentPlist(home);
  assert.ok(preview.includes(`<string>${escaped}</string>`));
  assert.ok(preview.includes(`<string>${LAUNCH_LOCAL}</string>`));
  assert.throws(() => readLaunchConfig(home), { code: 'invalid-config' });
});

test('restart checks the replacement Node before sending any signal to the running service', async t => {
  const { home, file, owner, deps, signals } = localShutdownFixture(t);
  const old = join(home, 'node22');
  writeFileSync(old, '#!/bin/sh\necho 22.23.5\n', { mode: 0o700 });
  await assert.rejects(restartService(home, { ...deps, nodePath: old }), { code: 'node-version' });
  assert.deepEqual(signals, []);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), owner);
});

test('CLI start, restart and run pin the executable from --home in a real subprocess despite a conflicting PATH', async t => {
  const home = makeHome(await freePort(t));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const nodePath = nodeAlias(home, 'Node 24');
  const alternate = nodeAlias(home, 'other Node');
  const wrongBin = join(home, 'old bin');
  mkdirSync(wrongBin);
  writeFileSync(join(wrongBin, 'node'), '#!/bin/sh\necho 22.23.5\n', { mode: 0o700 });
  writeFileSync(join(home, 'launch.json'), JSON.stringify({ ...readLaunchConfig(home), nodePath }));
  const script = installLauncher(join(home, 'profiles/jarvis/node_modules/dsh-superagent'));
  // Record the actual executable in the child and exit before serving. The
  // background commands must report a failed start, never claim readiness.
  writeFileSync(script, `
    import { writeFileSync } from 'node:fs';
    writeFileSync(process.env.TEST_NODE_REPORT, JSON.stringify({
      binary: process.argv0, home: process.argv[2], version: process.versions.node, path: process.env.PATH.split(':')[0],
    }));
  `);
  for (const command of ['start', 'restart', 'run']) {
    const report = join(home, command + '.json');
    const result = spawnSync(process.execPath, [join(dirname(LAUNCH_LOCAL), 'macos-control.mjs'), command, '--home', home], {
      env: {
        ...process.env, SUPERJARVIS_HOME: join(home, 'other home'), SUPERJARVIS_NODE24: alternate,
        TEST_NODE_REPORT: report, PATH: wrongBin + ':' + process.env.PATH,
      },
      timeout: 10_000, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, command === 'run' ? 0 : 1, result.stderr);
    if (command !== 'run') assert.match(result.stderr, /启动后意外退出/);
    assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), {
      binary: nodePath, home, version: process.versions.node, path: dirname(nodePath),
    });
  }
});

test('startService uses the configured Node and the installed release launcher with explicit override and fallback', async t => {
  const binHome = makeHome(48615);
  t.after(() => rmSync(binHome, { recursive: true, force: true }));
  const nodePath = nodeAlias(binHome, 'custom path');
  const alternate = nodeAlias(binHome, 'override');
  for (const [configured, override, expected, installed] of [
    [null, undefined, process.execPath, false],
    [nodePath, undefined, nodePath, true],
    [nodePath, alternate, alternate, true],
  ]) {
    const home = makeHome(48615);
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const profile = 'custom';
    writeFileSync(join(home, 'launch.json'), JSON.stringify({ ...readLaunchConfig(home), profile, nodePath: configured }));
    assert.equal(readLaunchConfig(home).nodePath, configured ?? undefined);
    const root = join(home, 'profiles', profile, 'node_modules/dsh-superagent');
    if (installed) {
      const snapshot = join(home, 'self-update/releases/v1/snapshot');
      installLauncher(snapshot);
      mkdirSync(dirname(root), { recursive: true });
      symlinkSync(snapshot, root, 'dir');
    }
    const child = Object.assign(new EventEmitter(), { pid: 65656, unref() {} });
    const launcherLockId = override ? 'updater' : undefined;
    const release = launcherLockId && acquireLock(home, { lockId: launcherLockId, update: true });
    let spawned;
    const started = await startService(home, {
      nodePath: override,
      launcherLockId,
      isPidAlive: pid => pid === child.pid,
      probePort: async () => false,
      onSpawn: actual => { spawned = actual; },
      fetchImpl: async url => url.endsWith('/api/health')
        ? Response.json({ ready: true, app: 'jarvis', runtime: 'dsh', pid: child.pid })
        : new Response(null, { status: 303, headers: { 'Set-Cookie': 'dsh-auth-test=ok' } }),
      spawnImpl(bin, args, options) {
        assert.equal(bin, expected);
        assert.deepEqual(args, [installed ? join(root, 'jarvis/dsh/launch-local.mjs') : LAUNCH_LOCAL, home]);
        assert.equal(options.env.PATH.split(':')[0], dirname(bin));
        if (installed) assert.equal(options.cwd, root);
        writeFileSync(join(home, 'server.log'), `dsh web: http://127.0.0.1:48615/?token=${VALID_TOKEN}\n`);
        writeFileSync(join(home, 'runtime.json'), JSON.stringify({ pid: child.pid }));
        return child;
      },
    });
    assert.equal(started.status, 'started');
    assert.equal(spawned, child);
    assert.equal(existsSync(join(home, 'launcher.lock')), Boolean(launcherLockId));
    release?.();
  }
});

test('a missing Node executable reports startup failure and releases the launcher lock', async t => {
  const home = makeHome(48615);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const missing = join(home, 'missing-node');
  for (const nodePath of [missing, nodeAlias(home, 'removed after verification')]) {
    let attempted = false;
    await assert.rejects(startService(home, {
      nodePath,
      probePort: async () => false,
      timeoutMs: 3000,
      spawnImpl(bin, args, options) {
        attempted = true;
        // Simulate the executable disappearing after the version check. The
        // asynchronous ChildProcess error must also be handled and cleaned up.
        assert.equal(bin, nodePath);
        rmSync(nodePath);
        return spawn(bin, args, options);
      },
    }), error => error.code === 'start-failed' && error.message.includes('Node.js'));
    assert.equal(attempted, nodePath !== missing);
    assert.equal(existsSync(join(home, 'launcher.lock')), false);
  }
});

test('startService waits while spawned child binds port before runtime.json and health are ready', async t => {
  let stage = 'initial';
  let port;
  const server = createServer((req, res) => {
    if (stage === 'booting') {
      res.writeHead(503);
      res.end();
      return;
    }
    if (req.url === '/jarvis/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true, app: 'jarvis', runtime: 'dsh', pid: 62626 }));
      return;
    }
    if (req.url === `/?token=${VALID_TOKEN}`) {
      res.writeHead(303, { Location: './', 'Set-Cookie': 'dsh-auth-test=ok; HttpOnly; SameSite=Strict' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const listener = await controlListener(t, server);
  port = listener.port;
  const home = makeHome(port);
  try {
    const started = await startService(home, {
      ...listener.deps,
      isPidAlive: pid => pid === 62626,
      probePort: async () => stage !== 'initial',
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 62626;
        child.unref = () => {};
        stage = 'booting';
        setTimeout(() => {
          writeFileSync(join(home, 'server.log'), `dsh web: http://127.0.0.1:${port}/?token=${VALID_TOKEN}\n`);
          writeFileSync(join(home, 'runtime.json'), JSON.stringify({
            pid: 62626,
            startedAt: new Date().toISOString(),
            url: `http://127.0.0.1:${port}/`,
            jarvisUrl: `http://127.0.0.1:${port}/jarvis/`,
          }));
          stage = 'ready';
        }, 250);
        return child;
      },
      timeoutMs: 5000,
    });
    assert.equal(started.status, 'started');
    assert.equal(started.pid, 62626);
    assert.equal(started.port, port);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});

test('installMacosEntry creates valid app bundle, icns icon, and CLI idempotently', { skip: process.platform !== 'darwin' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'superjarvis-app-test-'));
  try {
    const appDir = join(dir, 'Applications');
    const binDir = join(dir, 'bin');
    const homeDir = join(dir, 'home');
    mkdirSync(homeDir, { recursive: true });

    const first = installMacosEntry({ appDir, binDir, homePath: homeDir });
    const second = installMacosEntry({ appDir, binDir, homePath: homeDir });
    assert.deepEqual(first, second);

    execFileSync('plutil', ['-lint', first.plistPath], { stdio: 'pipe' });
    assert.ok(statSync(first.icnsPath).size > 1024);
    assert.ok((statSync(first.appExecutable).mode & 0o111) !== 0);
    assert.ok((statSync(first.cliPath).mode & 0o111) !== 0);
    assert.match(readFileSync(first.appExecutable, 'utf8'), /open --gui --home/);
    assert.match(readFileSync(first.cliPath, 'utf8'), /macos-control\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openService targets fullscreen /jarvis/ by default and supports dshMode', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/jarvis/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true, app: 'jarvis', runtime: 'dsh', pid: process.pid }));
      return;
    }
    if (req.url === `/?token=${VALID_TOKEN}`) {
      res.writeHead(303, { Location: './', 'Set-Cookie': 'dsh-auth-test=ok; HttpOnly; SameSite=Strict' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { port, deps } = await controlListener(t, server);
  const home = makeHome(port);
  try {
    writeFileSync(join(home, 'server.log'), `dsh web: http://127.0.0.1:${port}/?token=${VALID_TOKEN}\n`);
    writeFileSync(join(home, 'runtime.json'), JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      url: `http://127.0.0.1:${port}/`,
      jarvisUrl: `http://127.0.0.1:${port}/jarvis/`,
    }));
    const opened = [];
    const openBrowser = async (url, opts) => { opened.push({ url, opts }); };

    await openService(home, { noBrowser: false }, { ...deps, openBrowser });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, `http://127.0.0.1:${port}/?token=${VALID_TOKEN}#jarvis-fullscreen`);

    await openService(home, { noBrowser: false, dshMode: true }, { ...deps, openBrowser });
    assert.equal(opened.length, 2);
    assert.equal(opened[1].url, `http://127.0.0.1:${port}/?token=${VALID_TOKEN}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});
