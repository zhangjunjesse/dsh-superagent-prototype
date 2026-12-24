import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { registerLocalShutdown, runLocalProfile } from './local-shutdown.mjs';

// Load actual modules at distinct paths so registration has a real call site.
// The emitter is isolated from the test runner and the running DSH process.
async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'jarvis-local-shutdown-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packageDir = join(root, '本地 DSH');
  async function load(dir = packageDir, file = 'profile-boot-C14i-8IN.js') {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    const path = join(dir, 'lib', file);
    writeFileSync(path, `
      export function install(host, events) {
        const onTerm = () => events.push('SIGTERM');
        const onInt = () => events.push('SIGINT');
        host.on('SIGTERM', onTerm);
        host.on('SIGINT', onInt);
        return { SIGTERM: onTerm, SIGINT: onInt };
      }
    `);
    return (await import(pathToFileURL(path).href)).install;
  }
  return { packageDir, host: new EventEmitter(), install: await load(), load };
}

for (const first of ['SIGTERM', 'SIGINT']) {
  test(`local profile drains once before forwarding the first ${first} and coalesces either signal while pending`, async t => {
    const { host, packageDir, install } = await fixture(t);
    const events = [], drain = Promise.withResolvers();
    let boots = 0;
    await runLocalProfile(async () => {
      boots++;
      install(host, events);
      registerLocalShutdown(async () => {
        events.push('closing');
        await drain.promise;
        events.push('closed');
      }, host);
    }, packageDir, host);
    assert.equal(boots, 1);
    host.emit(first);
    host.emit('SIGTERM');
    host.emit('SIGINT');
    await nextTurn();
    assert.deepEqual(events, ['closing']);
    host.emit(first);
    await nextTurn();
    assert.deepEqual(events, ['closing']);
    drain.resolve();
    await nextTurn();
    assert.deepEqual(events, ['closing', 'closed', first]);
  });
}

test('only the configured profile boot listeners registered by this invocation wait for Jarvis', async t => {
  const { host, packageDir, install, load } = await fixture(t);
  const otherPackage = await load(packageDir + '-other');
  const otherFile = await load(packageDir, 'other-plugin.js');
  const managed = [], drain = Promise.withResolvers();
  const observers = [];
  function observe(attach) {
    const events = [];
    observers.push({ events, original: attach(host, events) });
  }
  observe(install);
  await runLocalProfile(async () => {
    observe(otherPackage);
    install(host, managed);
    observe(otherFile);
    registerLocalShutdown(() => drain.promise, host);
  }, packageDir, host);
  observe(install);
  for (const signal of ['SIGTERM', 'SIGINT']) {
    for (const { original } of observers) assert.ok(host.rawListeners(signal).includes(original[signal]));
    host.emit(signal);
  }
  await nextTurn();
  assert.deepEqual(managed, []);
  for (const { events } of observers) assert.deepEqual(events, ['SIGTERM', 'SIGINT']);
  drain.resolve();
  await nextTurn();
  assert.deepEqual(managed, ['SIGTERM']);
});

test('shutdown failure never signals DSH and a later signal can retry after a throw or a rejection', async t => {
  const { host, packageDir, install } = await fixture(t);
  const events = [];
  let attempts = 0;
  await runLocalProfile(async () => {
    install(host, events);
    registerLocalShutdown(() => {
      attempts++;
      if (attempts === 1) throw new Error('cleanup failed synchronously');
      if (attempts === 2) return Promise.reject(new Error('cleanup failed asynchronously'));
      return Promise.resolve();
    }, host);
  }, packageDir, host);
  for (const expected of [1, 2]) {
    host.emit('SIGTERM');
    await nextTurn();
    assert.equal(attempts, expected);
    assert.deepEqual(events, []);
  }
  host.emit('SIGINT');
  await nextTurn();
  assert.equal(attempts, 3);
  assert.deepEqual(events, ['SIGINT']);
});

test('no launcher or no local plugin leaves normal signal delivery intact', async t => {
  const { host, packageDir, install } = await fixture(t);
  const events = [];
  const unregister = registerLocalShutdown(async () => events.push('unrelated'), host);
  await runLocalProfile(async () => { install(host, events); }, packageDir, host);
  host.emit('SIGINT');
  host.emit('SIGTERM');
  assert.deepEqual(events, ['SIGINT', 'SIGTERM']);
  unregister();
  await nextTurn();
  assert.deepEqual(events, ['SIGINT', 'SIGTERM']);
});

test('an unloaded plugin cannot close or unregister its replacement', async t => {
  const { host, packageDir, install } = await fixture(t);
  const events = [];
  let unregister;
  await runLocalProfile(async () => {
    install(host, events);
    unregister = registerLocalShutdown(async () => events.push('old'), host);
  }, packageDir, host);
  unregister();
  const off = registerLocalShutdown(async () => events.push('current'), host);
  unregister();
  host.emit('SIGTERM');
  await nextTurn();
  assert.deepEqual(events, ['current', 'SIGTERM']);
  off();
});

test('failed CLI startup removes its interception and cannot retain a stale plugin on the next launch', async t => {
  const { host, packageDir, install } = await fixture(t);
  const events = [], failure = new Error('profile boot failed');
  const observer = () => {};
  host.on('newListener', observer);
  host.on('SIGTERM', observer);
  let original;
  await assert.rejects(runLocalProfile(async () => {
    original = install(host, events);
    registerLocalShutdown(async () => events.push('stale'), host);
    throw failure;
  }, packageDir, host), error => error === failure);
  assert.deepEqual(host.rawListeners('newListener'), [observer]);
  assert.ok(host.rawListeners('SIGTERM').includes(observer));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const listeners = host.rawListeners(signal).filter(fn => fn !== observer);
    assert.ok(listeners.every(fn => fn === original[signal]), 'no wrapper should outlive a failed boot');
    host.off(signal, original[signal]);
  }
  await runLocalProfile(async () => { install(host, events); }, packageDir, host);
  host.emit('SIGTERM');
  await nextTurn();
  assert.deepEqual(events, ['SIGTERM']);
});

test('a foreign or ambiguous pair of signal handlers cannot take ownership of the local profile', async t => {
  const { host, packageDir, install, load } = await fixture(t);
  const foreign = await load(packageDir + '-other');
  const events = [];
  const external = foreign(host, events);
  await assert.rejects(runLocalProfile(async () => {
    registerLocalShutdown(async () => events.push('wrong origin'), host);
  }, packageDir, host), /Cannot identify/);
  await assert.rejects(runLocalProfile(async () => {
    install(host, events);
    install(host, events);
    registerLocalShutdown(async () => events.push('ambiguous'), host);
  }, packageDir, host), /Ambiguous/);
  for (const signal of ['SIGTERM', 'SIGINT']) assert.ok(host.rawListeners(signal).includes(external[signal]));
  host.emit('SIGTERM');
  await nextTurn();
  assert.deepEqual(events, ['SIGTERM', 'SIGTERM']);
});

test('a second profile or plugin cannot replace the live or draining shutdown owner', async t => {
  const { host, packageDir, install } = await fixture(t);
  const events = [], drain = Promise.withResolvers();
  let unregister;
  const replace = () => registerLocalShutdown(async () => events.push('replacement'), host);
  await runLocalProfile(async () => {
    install(host, events);
    unregister = registerLocalShutdown(() => drain.promise, host);
    assert.throws(replace, /owner unavailable/);
  }, packageDir, host);
  await assert.rejects(runLocalProfile(async () => events.push('second boot'), packageDir, host), /already registered/);
  host.emit('SIGINT');
  await nextTurn();
  unregister();
  assert.throws(replace, /owner unavailable/);
  assert.deepEqual(events, []);
  drain.resolve();
  await nextTurn();
  assert.deepEqual(events, ['SIGINT']);
});

test('an interrupt during plugin initialization waits for the registered owner and runs once', async t => {
  const { host, packageDir, install } = await fixture(t);
  const events = [];
  await runLocalProfile(async () => {
    install(host, events);
    await nextTurn();
    host.emit('SIGINT');
    host.emit('SIGTERM');
    assert.deepEqual(events, []);
    registerLocalShutdown(async () => { events.push('closed'); }, host);
    host.emit('SIGTERM');
    assert.deepEqual(events, []);
  }, packageDir, host);
  await nextTurn();
  assert.deepEqual(events, ['closed', 'SIGINT']);
});

test('unregistering during a failed drain cannot forward a later signal before retry succeeds', async t => {
  const { host, packageDir, install } = await fixture(t);
  const events = [], drain = Promise.withResolvers();
  const { localShutdownState } = await import('./local-shutdown.mjs');
  let off, attempts = 0;
  const startedAt = new Date().toISOString();
  await runLocalProfile(async () => {
    install(host, events);
    off = registerLocalShutdown(async () => { if (++attempts === 1) await drain.promise; }, host);
  }, packageDir, host, startedAt);
  assert.deepEqual(localShutdownState(host), { startedAt });
  host.emit('SIGTERM');
  off();
  assert.deepEqual(localShutdownState(host), { startedAt, shutdown: 'draining' });
  drain.reject(new Error('storage failure'));
  await nextTurn();
  assert.deepEqual(localShutdownState(host), { startedAt, shutdown: 'failed' });
  assert.deepEqual(events, []);
  host.emit('SIGTERM');
  await nextTurn();
  assert.equal(attempts, 2);
  assert.deepEqual(events, ['SIGTERM']);
});

test('writes whose request bodies arrive after shutdown cannot touch either store', async () => {
  const { createJarvisHandler } = await import('./index.mjs');
  const { createOriginalManagementHandler } = await import('./original-management.mjs');
  const ctx = { webServer: { port: 12123 }, connection: { requestRejection: () => undefined } };
  const writes = [];
  const runtime = { saveBasic: () => writes.push('basic') };
  const system = { management: () => { writes.push('management'); return { status: 200, body: {} }; } };
  for (const [url, handler] of [
    ['/jarvis/api/basic', createJarvisHandler(ctx, runtime, { csrf: 'test', isStopping: () => system.closing })],
    ['/orchestrator/api/settings', createOriginalManagementHandler(ctx, { system })],
  ]) {
    const reading = Promise.withResolvers(), finish = Promise.withResolvers();
    system.closing = false;
    const req = {
      method: 'PUT', url, headers: { host: '127.0.0.1:12123', 'content-type': 'application/json',
        'x-jarvis-csrf': 'test', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() {
        reading.resolve();
        await finish.promise;
        yield Buffer.from('{}');
      },
    };
    const res = { writeHead(code) { this.status = code; }, end() {} };
    const sent = handler(req, res);
    await reading.promise;
    system.closing = true;
    finish.resolve();
    await sent;
    assert.equal(res.status, 503);
    assert.deepEqual(writes, []);
  }
});
