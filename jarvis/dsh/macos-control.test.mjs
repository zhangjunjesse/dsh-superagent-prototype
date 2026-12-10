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
  openService,
  redactTokens,
  startService,
  stopService,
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
