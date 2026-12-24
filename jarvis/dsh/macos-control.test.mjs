import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installMacosEntry } from './install-macos-app.mjs';
import {
  acquireLock,
  buildOpenTargetUrl,
  ControlError,
  inspectState,
  latestLaunchUrl,
  LAUNCH_LOCAL,
  openService,
  redactTokens,
  startService,
  stopService,
  restartService,
  runCli,
  validLaunchUrl,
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

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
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

test('inspectState detects stopped, running, and conflict against real loopback servers', async () => {
  const unused = await freePort();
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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const home = makeHome(port);
  try {
    writeFileSync(join(home, 'runtime.json'), JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      url: `http://127.0.0.1:${port}/`,
      jarvisUrl: `http://127.0.0.1:${port}/jarvis/`,
    }));
    const running = await inspectState(home);
    assert.equal(running.status, 'running');
    assert.equal(running.pid, process.pid);

    healthPayload = { ready: true, app: 'other', runtime: 'other', pid: process.pid + 1 };
    const conflict = await inspectState(home);
    assert.equal(conflict.status, 'conflict');
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});

test('stopService is idempotent and never kills an unverified external process', async () => {
  const unused = await freePort();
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
  await new Promise(resolve => foreignServer.listen(0, '127.0.0.1', resolve));
  const { port } = foreignServer.address();
  const conflictHome = makeHome(port);
  let killed = false;
  try {
    writeFileSync(join(conflictHome, 'runtime.json'), JSON.stringify({ pid: 424242 }));
    await assert.rejects(
      () => stopService(conflictHome, {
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
  await new Promise(resolve => jarvisServer.listen(0, '127.0.0.1', resolve));
  const jarvisPort = jarvisServer.address().port;
  const runHome = makeHome(jarvisPort);
  let alive = true;
  const signals = [];
  try {
    writeFileSync(join(runHome, 'runtime.json'), JSON.stringify({
      pid: 51515,
      startedAt: new Date().toISOString(),
    }));
    const stopped = await stopService(runHome, {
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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const home = makeHome(server.address().port);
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
  const home = makeHome(await freePort());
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

test('startService waits while spawned child binds port before runtime.json and health are ready', async () => {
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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  const home = makeHome(port);
  try {
    const started = await startService(home, {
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

test('openService targets fullscreen /jarvis/ by default and supports dshMode', async () => {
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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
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

    await openService(home, { noBrowser: false }, { openBrowser });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, `http://127.0.0.1:${port}/?token=${VALID_TOKEN}#jarvis-fullscreen`);

    await openService(home, { noBrowser: false, dshMode: true }, { openBrowser });
    assert.equal(opened.length, 2);
    assert.equal(opened[1].url, `http://127.0.0.1:${port}/?token=${VALID_TOKEN}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
});
