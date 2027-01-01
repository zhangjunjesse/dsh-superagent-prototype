import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { listen } from '../http.test-helpers.mjs';
import { SystemControl } from '../process-runtime/control.mjs';
import { ModelTests } from '../model-test/service.mjs';
import { OperationLogs } from '../operation-logs/index.mjs';
import { ProcessManager } from '../process-runtime/manager.mjs';
import { NativeTransport } from '../process-runtime/native-transport.mjs';
import { controlledNativeFactory } from '../process-runtime/controlled-native-fixture.mjs';
import { SharedTaskStore } from '../workspace-hub/shared-task-store.mjs';
import { createProcessRuntime } from '../../lib/process-runtime.js';
import { apply as applyGateway, GatewayPump } from '../../lib/jarvis-gateway.js';
import { apply, createJarvisHandler } from './index.mjs';
import { JarvisRuntime } from './runtime.mjs';
import { SelfUpdateService } from './self-update-service.mjs';
import * as updateStore from './self-update.mjs';
import { verifyService } from './self-update-worker.mjs';

const csrf = 'update-test';
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const conflict = () => Object.assign(new Error('升级状态已改变。'), { status: 409 });

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'superjarvis-update-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function storeFixture() {
  const data = {
    available: true, current: { releaseId: 'release-2' }, previous: { releaseId: 'release-1' },
    staged: [{ releaseId: 'release-3' }], history: [], transaction: null, lastResult: null,
  };
  const probes = [], spawned = [], assets = [];
  const active = () => ['queued', 'draining'].includes(data.transaction?.phase);
  const pending = () => data.transaction && !['completed', 'rolled_back', 'failed', 'cancelled'].includes(data.transaction.phase);
  const check = id => { if (!active() || data.transaction.id !== id) throw conflict(); };
  let sequence = 0;
  return {
    data, probes, spawned, assets, reads: 0,
    detectRunningRelease: () => ({ ...data.current }),
    readSelfUpdateState() { this.reads++; return structuredClone(data); },
    readSelfUpdateSummary: () => ({ available: true, currentReleaseId: data.current.releaseId,
      pendingCount: data.staged.length, lastResult: data.lastResult,
      needsRecovery: !!(data.needsRecovery || data.lastResult?.needsRecovery),
      activePhase: pending() ? data.transaction.phase : null, activeTxId: pending() ? data.transaction.id : null }),
    createTransaction(_home, input) {
      if (active()) throw conflict();
      data.transaction = { ...input, id: 'tx-' + ++sequence, phase: 'queued' };
      return data.transaction;
    },
    writeDrainProbe(_home, probe) { probes.push(probe); this.probe = probe; },
    clearDrainProbe() { this.probe = undefined; },
    spawnUpdateWorker(_home, id) {
      check(id);
      if (data.transaction.mode === 'drain' || data.transaction.confirmBusy === false) assert.equal(this.probe.txId, id);
      spawned.push(id);
    },
    cancelTransaction(_home, id) {
      check(id);
      data.transaction = { ...data.transaction, phase: 'cancelled' };
      return data.transaction;
    },
    updateTransactionMode(_home, id, mode) {
      check(id);
      data.transaction = { ...data.transaction, mode, confirmBusy: data.transaction.mode === 'drain' || data.transaction.confirmBusy !== false };
      return data.transaction;
    },
    dismissLastResult(_home, id) {
      if (data.lastResult?.id !== id) throw conflict();
      data.lastResult.dismissed = true;
    },
    readScreenshotAsset(_home, releaseId, filename) {
      assets.push([releaseId, filename]);
      return { bytes: png, contentType: 'image/png' };
    },
  };
}

function service(t, options = {}) {
  const storeApi = options.storeApi ?? storeFixture();
  const update = new SelfUpdateService({ homePath: '/test-home', packageRoot: '/package', storeApi, ...options });
  t.after(() => update.close());
  return { update, storeApi };
}

// Exercise the actual HTTP handler, SQLite turn store, chat and gateway. Only
// the model, owner connection and external update worker are controlled here.
async function fixture(t, { withGateway = false, system, beforeReady, storeApi: injected } = {}) {
  const browserPeer = { principal: { kind: 'owner' } };
  const submitted = [], started = Promise.withResolvers(), finish = Promise.withResolvers();
  const gateway = { submit: input => { submitted.push(input.operation); return { status: 'accepted' }; } };
  const on = () => () => {};
  let agent, calls = 0;
  const ctx = {
    on, get: name => withGateway && name === 'jarvisGateway' ? gateway : undefined, webServer: {},
    connection: {
      browserPeer,
      requestRejection: req => req.headers.cookie === 'session=test' ? undefined : 401,
      admit: req => ({ peer: req.headers['x-api-peer'] ? { ...browserPeer } : browserPeer }),
    },
    tools: { get: () => undefined }, llm: { resolveCallConfig: async () => ({}) }, sessionPersistence: { flush: async () => {} },
    sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'test', model: 'test' } }),
      resolveAgent: async () => agent ? { agent } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => {
        const events = [];
        agent = { id: sessionId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { snapshotEvents: () => events },
          cancel: () => finish.resolve(), whenIdle: async () => {},
          ctx: { on, tools: { schemas: () => [], guard: () => () => {} }, systemPrompt: { section: () => () => {} } } };
      },
      prompt: async ({ requestId, content }) => {
        const events = agent.session.snapshotEvents(), turn = ++calls;
        const add = (type, data) => events.push({ seq: events.length, type, data: { turn, ...data },
          ...(type === 'user/message' && { surfaceOp: 'append' }) });
        add('turn/start');
        add('user/message', { source: { kind: 'user', rpcId: requestId } });
        if (content[0].text === 'hold') { started.resolve(); await finish.promise; }
        add('assistant/message', { message: { content: [{ type: 'text', text: '已完成' }] } });
        add('turn/end', { reason: { kind: 'completed' } });
      },
    },
  };
  const runtime = new JarvisRuntime(ctx, { dataFile: ':memory:' });
  const { update, storeApi } = service(t, { runtime, system, storeApi: injected ?? storeFixture() });
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf, selfUpdate: update, system }));
  t.after(async () => {
    finish.resolve();
    server.closeAllConnections();
    server.close();
    await runtime.close();
  });
  beforeReady?.({ runtime, storeApi, gateway });
  await runtime.ready();
  const { port, fetch } = await listen(t, server);
  ctx.webServer.port = port;
  const request = (path, input, headers = {}, method = input ? 'POST' : 'GET') => fetch('http://127.0.0.1:' + port + '/jarvis/api/' + path, {
    method, body: input && JSON.stringify(input),
    headers: { cookie: 'session=test', 'content-type': 'application/json', ...headers },
  });
  const post = (path, input, method = 'POST') => request(path, input, { 'x-jarvis-csrf': csrf }, method);
  return { update, storeApi, ctx, runtime, request, post, started, finish, submitted, get calls() { return calls; } };
}

test('every update route requires the authenticated owner browser, same origin and CSRF for writes', async t => {
  const { request, ctx, storeApi } = await fixture(t);
  const reads = storeApi.reads;
  for (const route of ['', '/assets/release-3/screen.png', '/apply', '/switch-mode', '/rollback', '/cancel', '/dismiss-result']) {
    const path = 'self-update' + route;
    const input = route && !route.startsWith('/assets') ? { releaseId: 'release-3' } : undefined;
    const valid = { 'x-jarvis-csrf': csrf };
    assert.equal((await request(path, input, { ...valid, cookie: '' })).status, 401);
    assert.equal((await request(path, input, { ...valid, origin: 'https://example.invalid' })).status, 403);
    assert.equal((await request(path, input, { ...valid, 'x-api-peer': 'yes' })).status, 403);
    ctx.connection.browserPeer.principal.kind = 'guest';
    assert.equal((await request(path, input, valid)).status, 403);
    ctx.connection.browserPeer.principal.kind = 'owner';
    if (input) assert.equal((await request(path, input)).status, 403);
  }
  let checks = 0;
  ctx.connection.admit = () => ({ peer: ++checks === 1 ? ctx.connection.browserPeer : undefined });
  assert.equal((await request('self-update/apply', { releaseId: 'release-3' }, { 'x-jarvis-csrf': csrf })).status, 403);
  assert.equal(checks, 2);
  assert.equal(storeApi.reads, reads);
  assert.deepEqual(storeApi.assets, []);
  assert.equal(storeApi.data.transaction, null);
});

test('health stays pinned to the running package and the state validator includes the light summary', async t => {
  const { request, storeApi } = await fixture(t);
  const reads = storeApi.reads;
  const first = await request('state');
  assert.deepEqual((await first.json()).selfUpdate, storeApi.readSelfUpdateSummary());
  const tag = first.headers.get('etag');
  assert.ok(tag);
  assert.equal((await request('state', undefined, { 'if-none-match': tag })).status, 304);
  storeApi.data.staged = [];
  storeApi.data.current.releaseId = 'other-release';
  assert.equal((await (await request('health')).json()).releaseId, 'release-2');
  const changed = await request('state', undefined, { 'if-none-match': tag });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).selfUpdate.pendingCount, 0);
  assert.equal(storeApi.reads, reads);
  storeApi.readSelfUpdateSummary = () => { throw new Error('unreadable'); };
  assert.deepEqual((await (await request('state')).json()).selfUpdate, { available: false });
  assert.equal(new SelfUpdateService({}).available, false);
});

test('owner can retrieve PNG bytes, while invalid names and encoded path traversal never reach storage', async t => {
  const { request, storeApi } = await fixture(t);
  const asset = suffix => request('self-update/assets/' + suffix);
  const response = await asset('release-3/screen.png');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  for (const name of ['../screen.png', 'release-3/..%2Fscreen.png', 'release-3/..%5cscreen.png',
    '%2e%2e%2frelease-3/screen.png', 'release-3/%00.png', 'release-3/bad.jpg', 'release-3/%xx.png'])
    assert.ok([400, 404].includes((await asset(name)).status), name);
  assert.deepEqual(storeApi.assets, [['release-3', 'screen.png']]);
});

test('live inspection includes the original executor and native shell activity without waking stopped organizations', async t => {
  const inspected = [];
  const phases = { worker: 'running', eval: 'running', shell: 'running', idle: 'running', waiting: 'running',
    starting: 'starting', stopping: 'stopping', sleeping: 'stopped', stopped: 'stopped', unknown: 'running' };
  const instances = Object.entries(phases).map(([instanceId, phase]) => ({ instanceId, phase }));
  const system = { nodes: [{ id: 'worker', name: '研发部' }], manager: {
    status: () => ({ instances }),
    state: async (id, options) => {
      assert.deepEqual(options, { readOnly: true, summaryOnly: true, timeoutMs: 2500 });
      inspected.push(id);
      if (id === 'unknown') throw new Error('unavailable');
      const activity = { work: ({
        worker: [{ kind: 'ticket', reasons: ['worker_turn'] }],
        shell: [{ kind: 'native-tool', id: 'native-invocation:1', title: 'bash', sessionId: 'w' },
          { kind: 'native-tool', id: 'native-tool:w:1', title: 'bash', sessionId: 'w' },
          { kind: 'job', title: 'private-command' }],
        idle: [{ kind: 'ticket', reasons: ['open_ticket'] }],
      })[id] ?? [], runtime: { waitingTasks: [{ ticketId: 'failed' }] } };
      if (id === 'worker') return { active: [], tickets: [], activity };
      if (id === 'eval') return { active: [{ role: 'router' }, { role: 'jarvis' }], tickets: [] };
      if (id === 'waiting') return { active: [], activity, tickets: [
        { attention: { id: 'human' } }, { id: 'failed' }, { attention: { id: 'old' }, ended: true },
        { assignments: [{ report: { state: 'blocked', at: 1 } }], inputs: [] },
      ] };
      return { active: [], activity, tickets: [{ attention: { answeredBy: 'user' } }] };
    },
    capabilityActivity: () => assert.fail('Polling must not generate a cancellation manifest'),
  } };
  const { update } = service(t, { system });
  const busy = await update.inspectBusyWork(), rows = Object.fromEntries(busy.organizations.map(row => [row.id, row]));
  assert.deepEqual(inspected, ['worker', 'eval', 'shell', 'idle', 'waiting', 'unknown']);
  assert.equal(busy.blockingCount, 6);
  assert.equal(busy.activeShellCount, 2);
  assert.equal(busy.waitingHumanCount, 3);
  assert.equal(rows.worker.name, '研发部');
  assert.equal(rows.worker.activeWorkers, 1);
  assert.equal(rows.eval.activeEvals, 2);
  assert.equal(rows.unknown.summary, '正在检查运行状态');
  assert.equal(rows.waiting.openTickets, rows.waiting.waitingHuman);
  for (const id of ['idle', 'stopped', 'sleeping', 'waiting']) assert.equal(rows[id].blocking, false, id);
  for (const id of ['worker', 'eval', 'shell', 'starting', 'stopping', 'unknown']) assert.equal(rows[id].blocking, true, id);
  assert.ok(!JSON.stringify(busy).includes('private-command'));
});

test('apply blocks new chat and work, preserving current replies, answers, stops and completed replays until cancellation', { timeout: 15000 }, async t => {
  const f = await fixture(t, { withGateway: true });
  const input = { id: 'existing-turn', text: 'hold' };
  const inFlight = f.post('chat', input);
  await f.started.promise;
  const apply = await f.post('self-update/apply', { releaseId: 'release-3' });
  assert.equal(apply.status, 200);
  const { transaction } = await apply.json();
  assert.equal(transaction.fromReleaseId, 'release-2');
  assert.equal(transaction.mode, 'drain');
  assert.equal(f.storeApi.probe.chatActive, true);
  assert.equal(f.storeApi.probe.hasBlockingWork, true);
  assert.equal(f.storeApi.probe.pid, process.pid);
  assert.equal(f.storeApi.probe.txId, transaction.id);
  const next = { id: 'next-turn', text: 'next' };
  const denied = await f.post('chat', next);
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, 'SELF_UPDATE_DRAINING');
  const submit = operation => f.runtime.gateway.submit(f.runtime.agent, { operation, request: { quote: 'hold' } });
  const refused = await submit('new');
  assert.equal(refused.status, 'denied');
  assert.match(refused.reason, /升级/);
  for (const operation of ['answer', 'stop', 'append']) assert.equal((await submit(operation)).status, 'accepted');
  assert.deepEqual(f.submitted, ['answer', 'stop', 'append']);
  f.finish.resolve();
  assert.match(await (await inFlight).text(), /"status":"complete"/);
  assert.match(await (await f.post('chat', input)).text(), /"type":"done"/);
  assert.equal(f.calls, 1);
  assert.equal((await (await f.request('self-update')).json()).busy.hasBlockingWork, false);
  assert.equal((await f.post('self-update/cancel', { transactionId: 'wrong-id' })).status, 409);
  assert.ok(f.update.isDraining());
  assert.equal((await f.post('self-update/cancel', { transactionId: transaction.id })).status, 200);
  assert.equal(f.update.isDraining(), false);
  assert.equal(f.storeApi.probe, undefined);
  assert.match(await (await f.post('chat', next)).text(), /"status":"complete"/);
  assert.equal(f.calls, 2);
});

test('a timed out query, restart or newly starting organization cannot be mistaken for idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const instances = [{ instanceId: 'root', phase: 'running', generation: 1 }, { instanceId: 'other', phase: 'stopped' }];
  const manager = { status: () => ({ instances: structuredClone(instances) }), state: () => new Promise(() => {}) };
  const { update } = service(t, { system: { manager } });
  const pending = update.inspectBusyWork();
  t.mock.timers.tick(2500);
  const busy = await pending;
  assert.equal(busy.hasBlockingWork, true);
  assert.equal(busy.organizations[0].summary, '正在检查运行状态');
  manager.state = async () => {
    instances[0].generation++;
    instances[1].phase = 'starting';
    return { active: [], tickets: [] };
  };
  const changed = await update.inspectBusyWork();
  assert.equal(changed.blockingCount, 2);
  assert.equal(changed.organizations[0].queryError, true);
  assert.equal(changed.organizations[1].phase, 'starting');
  manager.status = () => { throw new Error('offline'); };
  assert.equal((await update.inspectBusyWork()).hasBlockingWork, true);
});

test('rollback uses previous release, validates modes, switches to immediate and dismisses only the matching result', async t => {
  const { post, update, storeApi } = await fixture(t);
  for (const invalid of [{}, { releaseId: 1 }, { releaseId: '../other' }, { releaseId: 'release-3', mode: 'force' }])
    assert.equal((await post('self-update/apply', invalid)).status, 400);
  assert.equal((await post('self-update/rollback', { restoreBackup: 'false' })).status, 400);
  assert.deepEqual(storeApi.spawned, []);
  const response = await post('self-update/rollback', { restoreBackup: true });
  assert.equal(response.status, 200);
  const { transaction } = await response.json();
  assert.equal(transaction.action, 'rollback');
  assert.equal(transaction.targetReleaseId, 'release-1');
  assert.equal(transaction.restoreBackup, true);
  assert.equal(update.isDraining(), true);
  assert.deepEqual(storeApi.spawned, [transaction.id]);
  const transactionId = transaction.id;
  assert.equal((await post('self-update/switch-mode', { transactionId, mode: 'drain' })).status, 400);
  assert.equal((await post('self-update/switch-mode', { transactionId, mode: 'immediate' })).status, 200);
  assert.equal(storeApi.data.transaction.mode, 'immediate');
  assert.equal(update.isDraining(), false);
  assert.equal(storeApi.probe, undefined);
  storeApi.data.transaction.phase = 'completed';
  storeApi.data.lastResult = { id: transactionId };
  assert.equal((await post('self-update/dismiss-result', { resultId: 'older' })).status, 409);
  assert.equal((await post('self-update/dismiss-result', { resultId: transactionId })).status, 200);
  assert.equal(storeApi.data.lastResult.dismissed, true);
  assert.equal((await post('self-update/apply', { releaseId: 'release-3', mode: 'immediate', confirmBusy: true })).status, 200);
  assert.equal(storeApi.data.transaction.confirmBusy, true);
  assert.equal(update.isDraining(), false);
  assert.equal(storeApi.probes.length, 1);
});

test('web apply refuses a release this updater could not start during staging, before any transaction or worker', async t => {
  const storeApi = storeFixture();
  storeApi.data.staged = [{ releaseId: 'release-3', requiresUpdaterBootstrap: true }, { releaseId: 'release-4' }];
  const { post } = await fixture(t, { storeApi });
  const refused = await post('self-update/apply', { releaseId: 'release-3', mode: 'immediate', confirmBusy: true });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'SELF_UPDATE_NEEDS_BOOTSTRAP');
  assert.equal(storeApi.data.transaction, null);
  assert.deepEqual(storeApi.spawned, []);
  assert.equal((await post('self-update/apply', { releaseId: 'release-4', mode: 'immediate', confirmBusy: true })).status, 200);
  assert.equal(storeApi.spawned.length, 1);
});

test('one-second probes resume at boot and stop on all terminal phases and close', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const storeApi = storeFixture();
  storeApi.data.transaction = { id: 'recovered', phase: 'draining', mode: 'drain' };
  const state = { active: [{ role: 'worker' }], tickets: [] };
  const system = { manager: {
    status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }),
    state: async () => state,
  } };
  const { update } = service(t, { system, storeApi, startedAt: '2026-12-25T07:00:00.000Z' });
  assert.ok(update.isDraining());
  await nextTurn();
  assert.equal(storeApi.probe.startedAt, '2026-12-25T07:00:00.000Z');
  assert.equal(storeApi.probe.organizations[0].activeWorkers, 1);
  assert.equal(storeApi.probe.blockingCount, 1);
  state.active = [];
  state.tickets = [{ attention: { id: 'waiting' } }];
  t.mock.timers.tick(1000);
  await nextTurn();
  assert.equal(storeApi.probe.blockingCount, 0);
  assert.equal(storeApi.probe.organizations[0].waitingHuman, 1);
  for (const phase of ['cancelled', 'failed', 'completed', 'rolled_back']) {
    storeApi.data.transaction.phase = phase;
    t.mock.timers.tick(1000);
    await nextTurn();
    assert.equal(update.isDraining(), false, phase);
    assert.equal(storeApi.probe, undefined);
    await update.apply({ releaseId: 'release-3' });
  }
  update.close();
  const count = storeApi.probes.length;
  t.mock.timers.tick(3000);
  await nextTurn();
  assert.equal(storeApi.probes.length, count);
  assert.equal(update.isDraining(), false);
  assert.equal(storeApi.probe, undefined);
});

test('worker launch or initial probe failure clears the guard and preserves a recorded failure', async t => {
  const { update, storeApi } = service(t);
  const error = new Error('launch failed');
  storeApi.spawnUpdateWorker = () => { throw error; };
  await assert.rejects(update.apply({ releaseId: 'release-3' }), failure => failure === error);
  assert.equal(storeApi.data.transaction.phase, 'cancelled');
  assert.equal(update.isDraining(), false);
  assert.equal(storeApi.probe, undefined);
  storeApi.spawnUpdateWorker = () => { storeApi.data.transaction.phase = 'failed'; throw error; };
  await assert.rejects(update.rollback({}), failure => failure === error);
  assert.equal(storeApi.data.transaction.phase, 'failed');
  assert.equal(update.isDraining(), false);
  storeApi.writeDrainProbe = () => { throw new Error('probe failed'); };
  await assert.rejects(update.apply({ releaseId: 'release-3' }), /probe failed/);
  assert.equal(storeApi.data.transaction.phase, 'cancelled');
  assert.equal(update.isDraining(), false);
});

test('late inspection cannot publish an old probe or spawn a cancelled worker', async t => {
  const pending = Promise.withResolvers();
  const { update, storeApi } = service(t, { system: { manager: {
    status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }),
    state: () => pending.promise,
  } } });
  const task = update.apply({ releaseId: 'release-3' });
  assert.equal(update.isDraining(), true);
  update.cancel({ transactionId: storeApi.data.transaction.id });
  pending.resolve({ active: [], tickets: [] });
  await assert.rejects(task, { status: 409 });
  assert.deepEqual(storeApi.probes, []);
  assert.deepEqual(storeApi.spawned, []);
});

test('guard rechecks asynchronous work admission, never cancelling a background reply for a refused chat', { timeout: 15000 }, async t => {
  const { runtime, update, post, started, finish, submitted } = await fixture(t, { withGateway: true });
  const reply = post('chat', { id: 'pending-new', text: 'hold' });
  await started.promise;
  const pending = Promise.withResolvers();
  t.mock.method(runtime.gateway, 'replyOrigin', () => pending.promise);
  const task = runtime.gateway.submit(runtime.agent, { operation: 'new', request: { quote: 'hold' } });
  await update.apply({ releaseId: 'release-3' });
  pending.resolve({ origin: {} });
  assert.match((await task).reason, /升级/);
  assert.deepEqual(submitted, []);
  finish.resolve();
  assert.match(await (await reply).text(), /"status":"complete"/);
  let cancelled = false;
  runtime.active = { kind: 'background', cancel: () => { cancelled = true; } };
  try {
    await assert.rejects(runtime.chat({ id: 'new-turn', text: 'next' }, () => {}, new AbortController().signal),
      { code: 'SELF_UPDATE_DRAINING', status: 409 });
    assert.equal(cancelled, false);
  } finally { runtime.active = null; }
});

test('a finished drain never holds up a new immediate update, even if its probe cannot be removed', async t => {
  const warnings = [];
  const { update, storeApi } = service(t, { runtime: { ctx: { logger: { warn: text => warnings.push(text) } } } });
  await update.apply({ releaseId: 'release-3' });
  await assert.rejects(update.apply({ releaseId: 'release-3', mode: 'immediate' }), { status: 409 });
  assert.equal(update.isDraining(), true);
  storeApi.data.transaction.phase = 'failed';
  storeApi.clearDrainProbe = () => { throw new Error('read-only folder'); };
  await update.apply({ releaseId: 'release-3', mode: 'immediate', confirmBusy: true });
  assert.equal(update.isDraining(), false);
  assert.equal(warnings.length, 1);
  assert.equal(storeApi.spawned.length, 2);
});

test('the owner can switch to immediate while the first live query is pending', async t => {
  const pending = Promise.withResolvers();
  const { update, storeApi } = service(t, { system: { manager: {
    status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }),
    state: () => pending.promise,
  } } });
  const task = update.rollback({});
  const transactionId = storeApi.data.transaction.id;
  update.switchMode({ transactionId, mode: 'immediate' });
  pending.resolve({ active: [], tickets: [] });
  assert.equal((await task).transaction.mode, 'immediate');
  assert.equal(update.isDraining(), false);
  assert.deepEqual(storeApi.probes, []);
  assert.deepEqual(storeApi.spawned, [transactionId]);
});

test('candidate verification and recovery block all mutations after authentication, while reads and safe update controls remain available', async t => {
  const { request, post, storeApi, runtime, update } = await fixture(t, { withGateway: true });
  const valid = { 'x-jarvis-csrf': csrf };
  const basic = { revision: 0, value: { assistantName: '新名字' } };
  const chat = { id: 'candidate-turn', text: 'hello' };
  const { data } = storeApi;
  for (const phase of ['stopping', 'backing_up', 'switching', 'starting', 'verifying', 'releasing', 'rolling_back', 'failed']) {
    const recovery = phase === 'failed';
    data.transaction = { id: 'candidate', phase };
    data.lastResult = recovery ? { id: 'candidate', needsRecovery: true } : null;
    const code = recovery ? 'SELF_UPDATE_NEEDS_RECOVERY' : 'SELF_UPDATE_VERIFYING';
    const error = recovery ? '上次更新尚未核对完成，请先完成恢复检查后再修改数据。' : '新版本正在做启动后的安全检查，请稍等几秒再操作。';
    assert.equal(update.isVerifying(), true);
    for (const [method, route] of [['PUT', 'basic'], ['POST', 'chat'], ['PUT', 'system'], ['PUT', 'credentials'],
      ['PUT', 'projects-matters/projects'], ['PUT', 'model'], ['POST', 'models/refresh'], ['PUT', 'identity'],
      ['DELETE', 'conversation'], ['POST', 'notifications/retry'], ['POST', 'self-update/apply'],
      ['POST', 'self-update/rollback'], ['POST', 'self-update/switch-mode']]) {
      const response = await post(route, method === 'DELETE' ? undefined : route === 'basic' ? basic : chat, method);
      assert.equal(response.status, 503, phase + ' ' + route);
      assert.deepEqual(await response.json(), { code, error });
    }
    for (const route of ['health', 'state', 'self-update', 'self-update/assets/release-3/screen.png', '../identity.js'])
      assert.equal((await request(route)).status, 200, phase + ' ' + route);
    await assert.rejects(runtime.chat(chat, () => {}, new AbortController().signal), { status: 503, code });
    const denied = await runtime.gateway.submit(runtime.agent, { operation: 'new' });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.code, code);
    assert.equal((await request('basic', basic, { ...valid, cookie: '' }, 'PUT')).status, 401);
    assert.equal((await request('basic', basic, { ...valid, origin: 'https://example.invalid' }, 'PUT')).status, 403);
    assert.equal((await request('chat', chat, { ...valid, 'x-api-peer': 'yes' })).status, 403);
    assert.equal((await request('credentials', {}, {}, 'PUT')).status, 403);
    assert.equal((await request('credentials', {}, { ...valid, 'x-api-peer': 'yes' }, 'PUT')).status, 403);
    assert.equal(runtime.store.setting('basic').revision, 0);
  }
  assert.equal((await post('self-update/dismiss-result', { resultId: 'candidate' })).status, 200);
  assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_NEEDS_RECOVERY');
  assert.equal((await post('self-update/cancel', { transactionId: 'candidate' })).status, 409);
  assert.deepEqual(storeApi.spawned, []);
  data.transaction.phase = 'rolled_back';
  data.lastResult = { status: 'rolled_back' };
  assert.equal(update.writeFreezeReason(), null);
  assert.equal((await post('basic', basic, 'PUT')).status, 200);
  assert.match(await (await post('chat', chat)).text(), /"status":"complete"/);
});

for (const mode of ['drain', 'immediate']) test('organization writes and management owners stay paused during ' +
  (mode === 'drain' ? 'draining' : 'unconfirmed queued launch'), async t => {
  const write = t.mock.fn(() => ({ ok: true }));
  const management = t.mock.fn(() => ({ status: 200, body: { ok: true } }));
  const system = {
    manager: { status: () => ({ instances: [] }) },
    get: options => ({ view: options.view }), detail: id => ({ id }),
    save: write, copyPlan: write, action: write, management,
  };
  const { post, request, update, storeApi } = await fixture(t, { system });
  const { transaction } = await update.apply({ mode, releaseId: 'release-3', confirmBusy: false });
  if (mode === 'drain') storeApi.data.transaction.phase = 'draining';
  assert.equal(update.isDraining(), true);
  const panel = 'system/instances/root/superagent/prompts?revision=3';
  const routes = [['PUT', 'system'], ['POST', 'system/copy-plan'], ['POST', 'system/root/start'],
    ['POST', 'system/research/stop'], ['POST', 'system/research/restart'], ['GET', panel], ['PUT', panel], ['POST', panel]];
  const send = (method, path) => method === 'GET' ? request(path) : post(path, { revision: 3 }, method);
  assert.equal((await request(panel, undefined, { cookie: '' })).status, 401);
  assert.equal((await request(panel, undefined, { origin: 'https://other.example' })).status, 403);
  assert.equal((await request('system', {}, {}, 'PUT')).status, 403);
  assert.equal((await request('system/root/start', {}, { 'x-jarvis-csrf': csrf, 'x-api-peer': 'other' })).status, 403);
  for (const [method, path] of routes) {
    const response = await send(method, path);
    assert.equal(response.status, 409, method + ' ' + path);
    assert.deepEqual(await response.json(), { code: 'SELF_UPDATE_DRAINING',
      error: '系统正在准备升级，暂不启停或修改部门，请等待升级完成或先取消升级。' });
  }
  assert.deepEqual(await (await request('system?view=topology')).json(), { view: 'topology' });
  assert.deepEqual(await (await request('system/root')).json(), { id: 'root' });
  // The watchdog can advance before the next drain heartbeat clears the local lock.
  const phase = storeApi.data.transaction.phase;
  storeApi.data.transaction.phase = 'stopping';
  for (const [method, path] of routes) {
    const response = await send(method, path);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'SELF_UPDATE_VERIFYING');
  }
  assert.deepEqual([write.mock.callCount(), management.mock.callCount()], [0, 0]);
  storeApi.data.transaction.phase = phase;
  assert.equal((await post('self-update/cancel', { transactionId: transaction.id })).status, 200);
  for (const [method, path] of routes) assert.equal((await send(method, path)).status, 200);
  assert.deepEqual([write.mock.callCount(), management.mock.callCount()], [5, 3]);
});

test('health acknowledges writable startup before commit while management GETs and writes stay frozen', { timeout: 10000 }, async t => {
  const home = temporaryHome(t), storeApi = storeFixture();
  const transactionFile = join(home, 'transaction.json');
  storeApi.resolveSelfUpdatePaths = () => ({ transactionFile, stateFile: join(home, 'state.json') });
  const phase = phase => {
    storeApi.data.transaction = { id: 'candidate', phase };
    writeFileSync(transactionFile + '.new', JSON.stringify(storeApi.data.transaction));
    renameSync(transactionFile + '.new', transactionFile);
  };
  phase('verifying');
  const management = t.mock.fn(() => ({ status: 200, body: { ok: true } }));
  const { update, request, post } = await fixture(t, { storeApi, system: { management } });
  const path = 'system/instances/root/superagent/prompts';
  const health = async state => {
    const response = await request('health');
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.verificationState, state);
    assert.equal(payload.needsRecovery, false);
  };
  const assertHeld = async () => {
    const response = await request(path);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'SELF_UPDATE_VERIFYING');
    assert.equal((await post('basic', {}, 'PUT')).status, 503);
    assert.equal(management.mock.callCount(), 0);
  };
  const resume = Promise.withResolvers();
  const initialize = t.mock.fn(() => resume.promise);
  const ready = t.mock.fn();
  update.onVerificationReleased(initialize, ready);
  await health('verifying');
  assert.equal((await request(path, undefined, { cookie: '' })).status, 401);
  assert.equal((await request(path, {}, {}, 'PUT')).status, 403);
  await assertHeld();
  assert.equal(initialize.mock.callCount(), 0);
  phase('releasing');
  // The release poll is unref'ed and an in-memory HTTP fixture has no socket
  // to keep the event loop alive while we wait for initialization.
  await t.waitFor(() => assert.equal(initialize.mock.callCount(), 1), { timeout: 3000 });
  await health('releasing');
  await assertHeld();
  assert.equal(ready.mock.callCount(), 0);
  resume.resolve();
  await update.releasing;
  await health('ready');
  await assertHeld();
  phase('completed');
  await health('ready');
  assert.equal(update.isWriteFrozen(), false);
  assert.equal((await request(path)).status, 200);
  assert.equal(management.mock.callCount(), 1);
  update.onVerificationReleased(initialize, ready);
  await nextTurn();
  assert.deepEqual([initialize.mock.callCount(), ready.mock.callCount()], [1, 1]);
});

test('startup failure stays visible to the watchdog and blocks writable management even after commit', async t => {
  const management = t.mock.fn();
  const { update, storeApi, request } = await fixture(t, { system: { management } });
  storeApi.data.transaction = { id: 'candidate', phase: 'releasing' };
  update.onVerificationReleased(async () => { throw new Error('could not resume'); });
  await update.releasing;
  for (const phase of ['releasing', 'completed']) {
    storeApi.data.transaction.phase = phase;
    const health = await (await request('health')).json();
    assert.equal(health.verificationState, 'failed');
    assert.equal(health.needsRecovery, true);
    assert.equal((await (await request('state')).json()).selfUpdate.needsRecovery, true);
    assert.equal((await (await request('self-update')).json()).needsRecovery, true);
    const response = await request('system/instances/root/superagent/prompts');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'SELF_UPDATE_NEEDS_RECOVERY');
  }
  assert.equal(management.mock.callCount(), 0);
});

test('on-disk watchdog changes freeze startup before notifications and release the running service without a restart', async t => {
  const root = temporaryHome(t);
  const transactionFile = join(root, 'transaction.json'), stateFile = join(root, 'state.json');
  const restoreJournalFile = join(root, 'restore-journal.json');
  const replace = (path, value) => {
    writeFileSync(path + '.new', JSON.stringify(value));
    renameSync(path + '.new', path);
  };
  const phase = phase => replace(transactionFile, { phase });
  phase('verifying');
  const storeApi = storeFixture();
  storeApi.resolveSelfUpdatePaths = () => ({ transactionFile, stateFile, restoreJournalFile });
  let syncs = 0, reservations = 0, reconciliations = 0;
  const { update, runtime, request, post } = await fixture(t, { withGateway: true, storeApi, beforeReady({ gateway, runtime }) {
    gateway.query = () => ({ items: [] });
    gateway.sync = () => { syncs++; return false; };
    gateway.ledger = { reserve: () => { reservations++; } };
    const reconcile = runtime.reconcile.bind(runtime);
    t.mock.method(runtime, 'reconcile', () => { reconciliations++; return reconcile(); });
  } });
  const chat = { id: 'disk-turn', text: 'hello' };
  assert.equal((await request('state')).status, 200);
  assert.equal(runtime.model().revision, 0);
  assert.equal((await post('chat', chat)).status, 503);
  assert.equal(await runtime.gateway.poll(), false);
  assert.equal(await runtime.gateway.kick(), false);
  await delay(150);
  assert.deepEqual([syncs, reservations, reconciliations], [0, 0, 0]);
  phase('completed');
  assert.equal(update.writeFreezeReason(), null);
  assert.match(await (await post('chat', chat)).text(), /"status":"complete"/);
  assert.equal(runtime.model().revision, 1);
  await t.waitFor(() => assert.ok(syncs && reservations && reconciliations), { timeout: 3000 });
  phase('starting');
  assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_VERIFYING');
  rmSync(transactionFile);
  assert.equal(update.writeFreezeReason(), null);
  replace(stateFile, { lastResult: { dismissed: true, needsRecovery: true } });
  assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_NEEDS_RECOVERY');
  phase('rolled_back');
  replace(stateFile, { needsRecovery: true });
  assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_NEEDS_RECOVERY');
  const before = [syncs, reservations];
  await runtime.gateway.poll();
  await runtime.gateway.kick();
  assert.deepEqual([syncs, reservations], before);
  writeFileSync(stateFile, '{');
  assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_NEEDS_RECOVERY');
  replace(stateFile, { lastResult: { status: 'rolled_back' } });
  assert.equal(update.writeFreezeReason(), null);
  replace(restoreJournalFile, { phase: 'restoring' });
  assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_NEEDS_RECOVERY');
  assert.equal(update.summary().needsRecovery, true);
  assert.equal((await (await request('health')).json()).verificationState, 'failed');
  rmSync(restoreJournalFile);
  assert.equal(update.writeFreezeReason(), null);
  assert.equal(update.summary().needsRecovery, false);
  assert.equal(storeApi.reads, 0);
});

test('inspection handles cleanup, pending work and inactive human waits independently', async t => {
  const waiting = { attention: { id: 'q' }, assignments: [{ state: 'running' }] };
  const failed = { assignments: [{ state: 'pending', report: { state: 'failed', undeliveredAtFailure: ['old'] } }],
    undelivered: ['old'] };
  const busy = {
    command: { queuedCommands: true }, cancellation: { tickets: [{ cancellation: { at: 'now' } }] },
    resuming: { tickets: [{ assignments: [{ state: 'running', execution: { disposition: 'queued' }, report: { state: 'blocked' } }] }] },
    relaying: { tickets: [{ assignments: [{ report: { state: 'failed', routerRelay: { pending: true } } }] }] },
    triggers: { pendingTriggers: 2 }, assessing: { evaluating: 2 }, delegated: { activeDelegations: 1 },
    receiving: { delegations: { incoming: [{ status: 'pending' }] } },
    sending: { delegations: { outgoing: [{ request: {}, finished: false }] } },
    executing: { delegations: { outgoing: [{ snapshot: { status: 'running' } }] } },
    stopping: { delegations: { outgoing: [{ finished: false, stopped: true }] } },
    unacknowledged: { delegations: { incoming: [{ status: 'blocked', receipts: { command: 'pending' } }] } },
    delivery: { delegations: { incoming: [{ status: 'blocked', awaitingWorker: ['command'] }] } },
    assigned: { tickets: [{ assignments: [{ state: 'pending' }] }] },
    running: { tickets: [{ assignments: [{ state: 'running' }] }, waiting] },
    queued: { tickets: [{ status: 'pending' }] },
    waitingWithWork: { tickets: [waiting], pendingTriggers: ['new'] },
    retry: { tickets: [{ ...failed, undelivered: ['old', 'new'] }] },
    activeShell: { tickets: [waiting], runningCommands: ['command'] },
  };
  const idle = {
    between: { tickets: [{ assignments: [{ state: 'running', execution: { disposition: 'waiting' } }] },
      { assignments: [{ state: 'running', report: { state: 'waiting' } }] }] },
    reviewing: { tickets: [{ assignments: [{ state: 'running', report: { state: 'ready' } }] },
      { delivery: { error: 'waiting' }, undelivered: ['old'] }] },
    empty: {}, human: { tickets: [waiting, { waitsForPerson: true }, failed] },
    ended: { tickets: [{ ended: true, assignments: [{ state: 'running' }] }] },
    paused: { delegations: { incoming: [{ status: 'blocked', question: { id: 'q' } },
      { status: 'failed', launchFailure: { inputIds: ['old'] }, awaitingWorker: ['command'] }],
      outgoing: [{ finished: true, snapshot: { status: 'running' } }, { snapshot: { status: 'completed' } }] } },
  };
  const states = { ...busy, ...idle };
  const instances = Object.keys(states).map(instanceId => ({ phase: 'running', instanceId }));
  instances.push({ instanceId: 'failed', phase: 'failed', cleanupPending: true, pid: 42 },
    { instanceId: 'cleanup', phase: 'stopping', cleanupPending: true, pid: 43 },
    { instanceId: 'offline', phase: 'stopped' });
  const inspected = [];
  const { update } = service(t, { system: { manager: {
    status: () => ({ instances }),
    state: async id => { inspected.push(id); return { active: [], tickets: [], ...states[id] }; },
  } } });
  const view = await update.inspectBusyWork();
  assert.deepEqual(inspected, Object.keys(states));
  const rows = Object.fromEntries(view.organizations.map(row => [row.id, row]));
  for (const id of ['failed', 'cleanup']) assert.equal(rows[id].summary, '正在清理旧任务进程');
  for (const id of [...Object.keys(busy), 'failed', 'cleanup']) assert.equal(rows[id].blocking, true, id);
  for (const id of [...Object.keys(idle), 'offline']) assert.equal(rows[id].blocking, false, id);
  assert.equal(rows.assessing.activeEvals, 2);
  assert.equal(rows.human.waitingHuman, 3);
  assert.equal(view.blockingCount, Object.keys(busy).length + 2);
});

for (const action of ['apply', 'rollback']) test('immediate ' + action + ' requires fresh confirmation if work started after the last status check', async t => {
  let active = [], reads = 0;
  const system = { manager: {
    status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }),
    state: async () => { reads++; return { active, tickets: [] }; },
  } };
  const { post, request, storeApi } = await fixture(t, { system });
  const path = 'self-update/' + action;
  const input = { mode: 'immediate', ...(action === 'apply' && { releaseId: 'release-3' }) };
  assert.equal((await (await request('self-update')).json()).busy.hasBlockingWork, false);
  active = [{ role: 'worker' }];
  for (const confirmBusy of [null, 1, 'true']) assert.equal((await post(path, { ...input, confirmBusy })).status, 400);
  for (const data of [input, { ...input, confirmBusy: false }]) {
    const response = await post(path, data);
    assert.equal(response.status, 409);
    const { code, error, busy } = await response.json();
    assert.equal(code, 'SELF_UPDATE_BUSY_CHANGED');
    assert.equal(error, '刚刚有部门开始处理任务，请确认是等任务完成还是立即暂停升级。');
    assert.equal(busy.hasBlockingWork, true);
    assert.equal(busy.organizations[0].activeWorkers, 1);
    assert.equal(busy.blockingCount, 1);
  }
  assert.equal(reads, 3);
  assert.equal(storeApi.data.transaction, null);
  assert.deepEqual(storeApi.spawned, []);
  assert.equal((await post(path, { ...input, confirmBusy: true })).status, 200);
  assert.equal(storeApi.data.transaction.action, action);
  assert.equal(storeApi.spawned.length, 1);
  storeApi.data.transaction.phase = 'completed';
  active = [];
  assert.equal((await post(path, input)).status, 200);
  assert.equal(storeApi.spawned.length, 2);
});

function processConfig(rootDir) {
  const workspace = join(rootDir, 'workspace');
  mkdirSync(workspace);
  return { instanceId: 'root', organizationName: '集团', brainName: '助理', workspace, stateDir: join(rootDir, 'state'),
    model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read'], maxWorkers: 1 };
}

test('real ProcessRuntime read-only state never ticks, authorizes work, or persists a frozen cancellation manifest', async t => {
  const config = processConfig(temporaryHome(t));
  const peer = { handlers: {}, async call(name, input) { return this.handlers[name](input); } };
  const host = controlledNativeFactory(() => assert.fail('Unexpected model request')).factory(config, peer);
  const native = new NativeTransport(peer, config);
  const owner = createProcessRuntime(config, {}, { native });
  try {
    await owner.ready;
    clearInterval(owner.timer);
    const tick = t.mock.method(owner.pump, 'tick');
    const query = t.mock.method(owner.gateway, 'query');
    const revisions = () => [owner.store.committedVersions(), owner.ledger.committedRevision()];
    const initial = revisions();
    await assert.rejects(owner.state({ readOnly: true, unexpected: true }), /unrecognized/i);
    await assert.rejects(owner.state({ readOnly: 1 }), /boolean/i);
    const idle = await owner.state({ readOnly: true });
    assert.equal(idle.queuedCommands, false);
    assert.equal(tick.mock.callCount(), 0);
    assert.equal(query.mock.callCount(), 0);
    assert.deepEqual(revisions(), initial);
    await owner.state();
    assert.equal(tick.mock.callCount(), 1);
    assert.equal(query.mock.callCount(), 1);
    const text = 'Read the authorized file';
    const submission = await owner.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'update-test', userMessageId: 'test-message', text, source: 'user', at: new Date().toISOString() } });
    assert.equal(submission.status, 'queued');
    const before = revisions();
    const queued = await owner.state({ readOnly: true });
    assert.equal(queued.queuedCommands, true);
    assert.equal(queued.pendingTriggers, 0);
    assert.deepEqual(revisions(), before);
    await owner.capabilitiesHold({ operationId: 'inspect', held: true, frozen: true });
    owner.store.threads.save({ key: 'test', pending: ['a', 'b'], evaluating: { id: 'eval', triggerIds: ['trigger'] } });
    const frozen = revisions();
    const snapshot = await owner.state({ readOnly: true });
    assert.equal(snapshot.pendingTriggers, 2);
    assert.equal(snapshot.evaluating, 1);
    assert.deepEqual(snapshot.delegations, { incoming: [], outgoing: [] });
    await assert.rejects(owner.state({ summaryOnly: true }), /read.only/i);
    const summary = await owner.state({ readOnly: true, summaryOnly: true });
    assert.equal(summary.queuedTriggers, 2);
    assert.equal(summary.evaluating, 1);
    assert.equal(summary.queuedCommands, true);
    for (const field of ['tickets', 'turns', 'events', 'works', 'delegations']) assert.ok(!(field in summary));
    assert.ok(!JSON.stringify(summary).includes(text));
    assert.deepEqual(revisions(), frozen);
    assert.equal(tick.mock.callCount(), 1);
    assert.equal(query.mock.callCount(), 1);
    owner.store.threads.save({ key: 'test', pending: [] });
  } finally {
    try { await owner.close(); } finally { native.close(); await host.close(); }
  }
});

const idle = () => ({ busy: false, work: [] });

function idleManager(rootDir) {
  const host = controlledNativeFactory(() => assert.fail('Unexpected model request'));
  return new ProcessManager({}, { rootDir, instances: [processConfig(rootDir)] }, {
    nativeFactory: (...args) => ({ ...host.factory(...args), capabilityActivity: idle }),
    bridgeFactory: () => ({ run: async () => assert.fail('Unexpected session'), cancel: async () => {}, close: async () => {}, capabilityActivity: idle }),
  });
}

test('processes.json binds real management and business PIDs to their original spawn times', { timeout: 20000 }, async t => {
  const rootDir = temporaryHome(t), manager = idleManager(rootDir);
  const record = () => JSON.parse(readFileSync(join(rootDir, 'processes.json'), 'utf8')).instances[0];
  const check = (key, start, pid, before) => {
    const row = record(), time = row[start];
    assert.ok(pid > 0);
    assert.equal(row[key], pid);
    assert.equal(new Date(time).toISOString(), time);
    assert.ok(Date.parse(time) >= before && Date.parse(time) <= Date.now());
    manager.record();
    assert.equal(record()[start], time);
  };
  try {
    const beforeManagement = Date.now();
    await manager.management('root', { method: 'GET', path: 'prompts' });
    check('managementPid', 'managementStartedAt', manager.instance('root').management.child.pid, beforeManagement);
    const beforeChild = Date.now();
    await manager.start('root');
    check('pid', 'pidStartedAt', manager.instance('root').child.pid, beforeChild);
    assert.equal(record().processStartedAt, record().pidStartedAt);
    assert.equal(record().managementStartedAt, undefined);
    await manager.stop('root');
    assert.equal(record().pid, null);
    assert.equal(record().pidStartedAt, undefined);
  } finally { await manager.close(); }
});

test('ProcessManager forwards read-only state to a real child and releases pending calls on IPC timeout', { timeout: 30000 }, async t => {
  const manager = idleManager(temporaryHome(t));
  try {
    await manager.start('root');
    const { peer, native } = manager.instance('root');
    const inspect = (timeoutMs = 2500) => manager.state('root', { readOnly: true, timeoutMs });
    const compact = (timeoutMs = 2500) => manager.state('root', { readOnly: true, summaryOnly: true, timeoutMs });
    const calls = t.mock.method(native.wire, 'call');
    const [first, second, small, duplicate] = await Promise.all([inspect(), inspect(), compact(), compact()]);
    assert.equal(small, duplicate);
    assert.equal(first, second);
    assert.deepEqual(calls.mock.calls.filter(call => call.arguments[0] === 'state').map(call => call.arguments[1]),
      [{ readOnly: true }, { readOnly: true, summaryOnly: true }]);
    assert.equal(small.openTickets, 0);
    assert.equal(small.waitingHuman, 0);
    assert.equal('tickets' in small, false);
    assert.notEqual(await compact(), small);
    const entered = Promise.withResolvers(), stale = Promise.withResolvers(), fresh = Promise.withResolvers();
    const observed = t.mock.method(native, 'capabilityActivity', () => fresh.promise);
    observed.mock.mockImplementationOnce(() => { entered.resolve(); return stale.promise; });
    const before = compact();
    let after;
    try {
      // Host observation awaits the bridge before reaching the native owner.
      // Invalidate only once the old read actually has its own pending reply.
      await Promise.race([entered.promise, before]);
      assert.equal(observed.mock.callCount(), 1);
      manager.invalidateStateReads();
      after = compact();
      assert.notEqual(before, after);
      stale.resolve(idle());
      await before;
      assert.equal(compact(), after);
      fresh.resolve({ busy: true, work: [{ kind: 'job', id: 'late' }] });
      assert.ok((await after).activity.work.some(item => item.id === 'late'));
      assert.equal(observed.mock.callCount(), 2);
    } finally {
      stale.resolve(idle());
      fresh.resolve(idle());
      await Promise.allSettled([before, after]);
      observed.mock.restore();
    }
    const hung = Promise.withResolvers();
    const observer = t.mock.method(native, 'capabilityActivity', () => hung.promise);
    try {
      const blocked = compact(100);
      assert.equal(blocked, compact(100));
      await assert.rejects(blocked, /timed out/);
      observer.mock.mockImplementation(idle);
      assert.equal((await compact(100)).openTickets, 0);
      assert.equal(observer.mock.callCount(), 2);
    } finally { hung.resolve(idle()); observer.mock.restore(); }
    assert.equal(first.evaluating, 0);
    assert.equal(second.pendingTriggers, 0);
    assert.deepEqual(second.activity.work, []);
    assert.equal((await peer.call('state', { readOnly: true })).pendingTriggers, 0);
    assert.equal(Object.hasOwn(await manager.state('root'), 'pendingTriggers'), false);
    await assert.rejects(native.wire.call('state', { unexpected: true }), /unrecognized/i);
    await assert.rejects(peer.call('state', { unexpected: true }), /unrecognized/i);
    await assert.rejects(inspect(-1), /Invalid state options/);
    const send = peer.send.bind(peer);
    const dropped = t.mock.method(peer, 'send', message => {
      if (message.method !== 'native.owner.invoke') send(message);
    });
    try { await assert.rejects(inspect(35), /timed out/); }
    finally { dropped.mock.restore(); }
    await t.waitFor(() => assert.equal(peer.pending.size, 0), { timeout: 1500 });
    assert.equal((await inspect()).evaluating, 0);
  } finally { await manager.close(); }
});

test('a write freeze during model validation prevents the pending save from committing', async t => {
  const { runtime, ctx, post, storeApi } = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  ctx.llm.resolveCallConfig = () => { entered.resolve(); return release.promise; };
  const original = runtime.model();
  const save = post('model', { revision: original.revision, value: { ...original.value, reasoning: 'max' } }, 'PUT');
  await entered.promise;
  storeApi.data.transaction = { phase: 'stopping' };
  release.resolve();
  const response = await save;
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'SELF_UPDATE_VERIFYING');
  assert.deepEqual(runtime.model(), original);
});

test('verification holds an already reserved notification and resumes it exactly once after recovery', async t => {
  const { runtime, storeApi } = await fixture(t, { withGateway: true });
  const { store, gateway } = runtime, binding = store.sessionBinding();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const item = { deliveryId: 'deferred:1', attempt: 1, batchId: 'deferred',
    events: [{ workRef: 'JW-upgrade', kind: 'result', text: '已完成' }], state: 'reserved',
    conversationId: binding.conversationId, generation: binding.generation, sessionId: binding.dshSessionId };
  const writes = [], sends = [];
  gateway.service().ledger = { reserve: () => item, saveDelivery: delivery => writes.push(delivery) };
  gateway.delivery.inspect = async () => {
    entered.resolve();
    await release.promise;
    return { state: 'missing', admitted: false, pending: false };
  };
  gateway.delivery.send = async (_agent, input, { authorize }) => {
    authorize();
    sends.push(input.deliveryId);
    return { assistantCommitted: true, assistantText: '任务已完成' };
  };
  const pending = gateway.kick();
  await entered.promise;
  storeApi.data.transaction = { phase: 'verifying' };
  release.resolve();
  await pending;
  storeApi.data.lastResult = { needsRecovery: true };
  storeApi.data.transaction.phase = 'failed';
  await gateway.kick();
  assert.deepEqual([sends, writes], [[], []]);
  storeApi.data.lastResult = { status: 'recovered', needsRecovery: false };
  await gateway.kick();
  assert.deepEqual(sends, ['deferred:1']);
  assert.equal(store.turn('notification:deferred').assistant, '任务已完成');
  assert.equal(writes.at(-1).state, 'projected');
});

for (const action of ['apply', 'rollback']) test('immediate ' + action + ' closes admission before the first organization snapshot', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers(), sampled = Promise.withResolvers(), seen = [];
  const manager = {
    status: () => ({ instances: ['root', 'child'].map(instanceId => ({ instanceId, phase: 'running' })) }),
    invalidateStateReads() { seen.push(['invalidate', f.update.isDraining()]); },
    state(id) {
      seen.push([id, f.update.isDraining()]);
      if (id === 'root') return { active: [], tickets: [] };
      entered.resolve();
      return sampled.promise;
    },
  };
  const f = await fixture(t, { system: { manager }, withGateway: true });
  const path = 'self-update/' + action;
  const input = { mode: 'immediate', confirmBusy: false, ...(action === 'apply' && { releaseId: 'release-3' }) };
  const pending = f.post(path, input);
  await entered.promise;
  try {
    assert.deepEqual(seen, [['invalidate', true], ['root', true], ['child', true]]);
    const chat = await f.post('chat', { id: 'race-chat-123', text: 'hello' });
    assert.equal(chat.status, 409);
    assert.equal((await chat.json()).code, 'SELF_UPDATE_DRAINING');
    assert.equal((await f.runtime.gateway.submit(f.runtime.agent, { operation: 'new' })).status, 'denied');
    assert.deepEqual(f.submitted, []);
    assert.equal((await f.post(path, { ...input, confirmBusy: true })).status, 409);
    assert.equal(f.update.isDraining(), true);
  } finally {
    sampled.resolve({ active: [], openTickets: 1, waitingHuman: 0, queuedTriggers: 1 });
  }
  const response = await pending;
  assert.equal(response.status, 409);
  const { code, busy } = await response.json();
  assert.equal(code, 'SELF_UPDATE_BUSY_CHANGED');
  assert.equal(busy.organizations[1].blocking, true);
  assert.equal(busy.blockingCount, 1);
  assert.equal(f.update.isDraining(), false);
  assert.equal(f.storeApi.data.transaction, null);
  assert.equal((await f.post('chat', { id: 'race-chat-123', text: 'hello' })).status, 200);
});

for (const action of ['apply', 'rollback']) test('unconfirmed immediate ' + action + ' keeps the live probe and intake lock while queued', async t => {
  let active = [];
  const manager = { status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }),
    state: () => ({ active, tickets: [] }) };
  const f = await fixture(t, { withGateway: true, system: { manager } });
  const input = { mode: 'immediate', confirmBusy: false, ...(action === 'apply' && { releaseId: 'release-3' }) };
  const response = await f.post('self-update/' + action, input);
  assert.equal(response.status, 200);
  const { transaction } = await response.json();
  assert.equal(transaction.phase, 'queued');
  assert.equal(transaction.confirmBusy, false);
  assert.deepEqual(f.storeApi.spawned, [transaction.id]);
  const first = f.storeApi.probe;
  assert.equal(first.txId, transaction.id);
  assert.equal(first.hasBlockingWork, false);
  assert.equal((await f.request('self-update')).status, 200);
  const transactionId = transaction.id;
  assert.equal((await f.post('self-update/switch-mode', { transactionId, mode: 'immediate' })).status, 200);
  assert.equal(f.update.isPreflighting(), true);
  assert.equal(f.update.isDraining(), true);
  assert.equal((await f.post('chat', { id: 'queued-chat', text: 'hello' })).status, 409);
  assert.equal((await f.runtime.gateway.submit(f.runtime.agent, { operation: 'new' })).status, 'denied');
  assert.deepEqual(f.submitted, []);
  active = [{ role: 'worker' }];
  await t.waitFor(() => assert.equal(f.storeApi.probe.blockingCount, 1), { timeout: 3500 });
  assert.equal(f.storeApi.probe.txId, transactionId);
  assert.ok(Date.parse(f.storeApi.probe.updatedAt) > Date.parse(first.updatedAt));
  if (action === 'apply') {
    assert.equal((await f.post('self-update/cancel', { transactionId })).status, 200);
  } else {
    await f.update.close();
    const { update } = service(t, { storeApi: f.storeApi, system: { manager } });
    assert.equal(update.isDraining(), true);
    await nextTurn();
    assert.equal(f.storeApi.probe.txId, transactionId);
    f.storeApi.data.transaction.phase = 'failed';
    await t.waitFor(() => assert.equal(update.isDraining(), false), { timeout: 3500 });
  }
  assert.equal(f.update.isDraining(), false);
  assert.equal(f.storeApi.probe, undefined);
});

test('preflight rechecks the daily turn and keeps admission closed after the worker has spawned', async t => {
  const runtime = { active: null };
  const { update, storeApi } = service(t, { runtime });
  const inspect = update.inspectBusyWork.bind(update);
  const input = { mode: 'immediate', releaseId: 'release-3' };
  update.inspectBusyWork = async () => {
    const idle = await inspect();
    runtime.active = { kind: 'user' };
    return idle;
  };
  await assert.rejects(update.apply(input), error => error.code === 'SELF_UPDATE_BUSY_CHANGED' && error.busy.chatActive);
  assert.equal(update.isDraining(), false);
  runtime.active = null;
  update.inspectBusyWork = inspect;
  const create = storeApi.createTransaction.bind(storeApi);
  storeApi.createTransaction = (...args) => {
    assert.equal(update.isDraining(), true);
    return create(...args);
  };
  const entered = Promise.withResolvers(), spawned = Promise.withResolvers();
  storeApi.spawnUpdateWorker = () => { entered.resolve(); return spawned.promise; };
  const starting = update.apply(input);
  await entered.promise;
  await update.status();
  assert.equal(update.isDraining(), true);
  spawned.resolve();
  await starting;
  assert.equal(storeApi.data.transaction.confirmBusy, false);
  assert.equal(storeApi.probe.txId, storeApi.data.transaction.id);
  assert.equal(update.isDraining(), true);
  await assert.rejects(update.apply(input), { status: 409 });
  assert.equal(update.isDraining(), true);
  storeApi.data.transaction.phase = 'completed';
  storeApi.spawnUpdateWorker = () => { throw new Error('spawn failure'); };
  await assert.rejects(update.rollback({ mode: 'immediate' }), /spawn failure/);
  assert.equal(update.isDraining(), false);
  assert.equal(storeApi.data.transaction.phase, 'cancelled');
});

test('organization detail, root conversation and events are pure reads while verifying or draining', async t => {
  const config = processConfig(temporaryHome(t));
  const peer = { handlers: {}, async call(name, input) { return this.handlers[name](input); } };
  const host = controlledNativeFactory(() => assert.fail('Unexpected model request')).factory(config, peer);
  const native = new NativeTransport(peer, config);
  const owner = createProcessRuntime(config, {}, { native });
  try {
    await owner.ready;
    clearInterval(owner.timer);
    const tick = t.mock.method(owner.pump, 'tick');
    const system = { revision: 1, nodes: [{ id: 'root', name: '集团' }], stateDirectory: () => config.stateDir,
      executionView: async () => ({}), detail: SystemControl.prototype.detail,
      manager: {
        status: () => ({ instances: [{ instanceId: 'root', phase: 'running', generation: 1 }] }),
        state: (id, input) => owner.state(input), feedback: (id, input) => owner.feedback(input),
        conversation: (id, { generation, ...input }) => owner.conversation(input),
      } };
    const { update, storeApi, request, post } = await fixture(t, { system });
    const base = 'system/root/conversation';
    const get = async path => {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      return response.json();
    };
    const read = async () => {
      const detail = await get('system/root');
      assert.equal(detail.stateAvailable, true);
      assert.equal(detail.counts.openTickets, 0);
      const conversation = await get(base);
      assert.deepEqual(conversation.turns, []);
      assert.deepEqual((await get(base + '/events')).items, []);
      assert.equal(tick.mock.callCount(), 0);
      return conversation;
    };
    storeApi.data.transaction = { phase: 'verifying' };
    await read();
    storeApi.data.transaction.phase = 'completed';
    const { transaction } = await update.apply({ releaseId: 'release-3' });
    const { generation, runtimeId } = await read();
    const denied = await post(base + '/chat', { id: 'root-chat', text: 'hello', generation, runtimeId });
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).code, 'SELF_UPDATE_DRAINING');
    update.cancel({ transactionId: transaction.id });
    await get(base + '/events');
    assert.equal(tick.mock.callCount(), 1);
  } finally {
    try { await owner.close(); } finally { native.close(); await host.close(); }
  }
});

test('a held root constructs no execution services and starts the original loops exactly once on release', async t => {
  const normal = processConfig(temporaryHome(t)), held = processConfig(temporaryHome(t));
  const create = (config, executionHeld) => {
    const peer = { handlers: {}, async call(name, input) { return this.handlers[name](input); } };
    const host = controlledNativeFactory(() => assert.fail('Unexpected model request')).factory(config, peer);
    const native = new NativeTransport(peer, config);
    const owner = createProcessRuntime(config, {}, { native, executionHeld });
    return { owner, close: async () => {
      try { await owner.close(); } finally { native.close(); await host.close(); }
    } };
  };
  // Observe the exact production classes behind the compiled process entry.
  const reference = create(normal, false);
  let spies;
  try {
    await reference.owner.ready;
    const { executor, passes, effects, outbox } = reference.owner.original.runtime;
    spies = [[executor, 'resume'], [passes, 'start'], [effects, 'start'], [outbox, 'send']]
      .map(([instance, name]) => t.mock.method(Object.getPrototypeOf(instance), name));
  } finally { await reference.close(); }
  const candidate = create(held, true), { owner } = candidate;
  try {
    await owner.ready;
    assert.equal(owner.executionHeld, true);
    assert.equal((await owner.state({ readOnly: true, summaryOnly: true })).openTickets, 0);
    assert.deepEqual((await owner.feedback({})).items, []);
    await assert.rejects(owner.gatewayRequest({ operation: 'submit' }), /verification/);
    await delay(300);
    assert.equal(owner.original, undefined);
    assert.equal(owner.timer, undefined);
    assert.equal(existsSync(join(held.stateDir, 'orchestrator.sqlite')), false);
    assert.deepEqual(spies.map(spy => spy.mock.callCount()), [0, 0, 0, 0]);
    await Promise.all([owner.releaseExecutionHold(), owner.releaseExecutionHold()]);
    assert.equal(owner.executionHeld, false);
    assert.ok(owner.timer && owner.original.runtime.assessor);
    assert.deepEqual(spies.slice(0, 3).map(spy => spy.mock.callCount()), [1, 1, 1]);
    assert.equal(existsSync(join(held.stateDir, 'orchestrator.sqlite')), true);
  } finally { await candidate.close(); }
});

test('verification preserves the root database and PID and defers real child recovery until the watchdog completes', { timeout: 45000 }, async t => {
  const rootDir = temporaryHome(t), model = { provider: 'controlled', model: 'fixture' };
  const idle = () => ({ busy: false, work: [], fingerprint: 'idle' });
  const ports = [], turns = [];
  const native = controlledNativeFactory(async ({ config, policy, text, tool }) => {
    turns.push(config.instanceId);
    if (!text.startsWith('{')) return;
    const input = JSON.parse(text);
    if (policy.role === 'orchestrator' && input.kind === 'candidate')
      await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: input.trigger_id,
        title: input.text, worktree_name: 'check-file', acknowledgement: 'Accepted.' }] });
    if (policy.role === 'worker' && input.ticket_id)
      await tool('orchestrator_report', { state: 'blocked', summary: 'Waiting for input.', human_action: 'Which file?' });
  });
  const open = executionHeld => new SystemControl({}, { rootDir, executionHeld, autoWakeChildren: true, defaultModel: model,
    validateModel: async () => true, managerOptions: {
      nativeFactory: (...args) => {
        ports.push({ id: args[0].instanceId, management: !!args[2]?.managementOnly });
        return { ...native.factory(...args), capabilityActivity: idle };
      },
      bridgeFactory: () => ({ run: async () => assert.fail('Unexpected session'), cancel: async () => {}, close: async () => {},
        setCapabilityHold() {}, capabilityActivity: idle }),
    } });
  let system = open(false);
  const { update, storeApi } = service(t);
  try {
    const initial = await system.get({ view: 'topology' });
    const { revision } = await system.save({ revision: initial.revision, nodes: [
      { ...initial.nodes[0], concurrency: 1, workerTools: ['read'] },
      { id: 'child', parent: 'root', kind: 'instance', name: 'Child', brainName: 'Reader', description: 'Read files',
        capabilities: 'Read', concurrency: 1, workerTools: ['read'], workspace: '', model },
    ] });
    for (const id of ['root', 'child']) await system.action(id, 'start', revision, { view: 'topology' });
    const text = 'Check the original bounded file.';
    await system.manager.gateway('child', { operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'controlled:child', userMessageId: 'child-work', text, at: new Date().toISOString(), source: 'user' } });
    await t.waitFor(async () => {
      const { tickets } = await system.manager.state('child', { readOnly: true });
      assert.ok(tickets.some(ticket => ticket.assignments.at(-1)?.report?.state === 'blocked'));
    }, { timeout: 15000, interval: 100 });
    await system.close();
    ports.length = turns.length = 0;
    const files = () => ['root', 'child'].flatMap(id => {
      const dir = system.stateDirectory(id);
      return readdirSync(dir).filter(name => /\.sqlite(?:-wal)?$/.test(name)).sort()
        .map(name => [id, name, readFileSync(join(dir, name))]);
    });
    const before = files();
    assert.ok(before.length >= 4);
    storeApi.data.transaction = { id: 'candidate', phase: 'starting' };
    system = open(true);
    update.onVerificationReleased(() => system.releaseExecutionHold());
    await system.initialization;
    assert.ifError(system.initializationError);
    const { manager } = system, root = manager.instance('root'), child = manager.instance('child');
    const pid = root.child.pid;
    const pidStartedAt = () => JSON.parse(readFileSync(join(rootDir, 'processes.json'), 'utf8')).instances
      .find(row => row.instanceId === 'root').pidStartedAt;
    const started = pidStartedAt();
    assert.ok(Number.isFinite(Date.parse(started)));
    assert.equal(root.phase, 'running');
    assert.equal(root.executionHeld, true);
    assert.equal(child.phase, 'stopped');
    storeApi.data.transaction.phase = 'verifying';
    await assert.rejects(system.action('child', 'start', revision), { status: 503 });
    await assert.rejects(system.save({ revision, nodes: [] }), { status: 503 });
    assert.equal((await system.detail('root')).stateAvailable, true);
    assert.deepEqual((await manager.feedback('root', { readOnly: true })).items, []);
    await delay(350);
    assert.deepEqual(ports, []);
    assert.deepEqual(turns, []);
    assert.deepEqual(files(), before);
    assert.equal(child.phase, 'stopped');
    storeApi.data.transaction.phase = 'releasing';
    await t.waitFor(() => assert.equal(update.verificationState(), 'ready'), { timeout: 15000 });
    assert.equal(update.isWriteFrozen(), true);
    assert.equal(root.child.pid, pid);
    assert.equal(pidStartedAt(), started);
    assert.equal(root.phase, 'running');
    assert.equal(root.executionHeld, false);
    assert.equal(child.phase, 'running');
    assert.deepEqual(ports.filter(port => !port.management).map(port => port.id).sort(), ['child', 'root']);
    assert.equal((await manager.state('child', { readOnly: true, summaryOnly: true })).openTickets, 1);
    storeApi.data.transaction.phase = 'completed';
    assert.equal(update.isWriteFrozen(), false);
    assert.deepEqual(native.errors, []);
  } finally { await update.close(); await system.close(); }
});

for (const [failure, name, idleError] of [
  [null, 'plugin completes local startup under the write freeze before releasing organization execution'],
  [null, 'plugin ignores unrelated idle organization errors when required organizations all recovered', true],
  ['child', 'plugin reports failed when an organization restore records an error without rejecting'],
  ['gateway', 'gateway storage failure prevents organization execution during release'],
  ['logs', 'log storage failure prevents organization execution during release'],
  ['daily', 'daily runtime release failure prevents organization execution'],
]) test(name, { timeout: 15000 }, async t => {
  const home = temporaryHome(t), file = join(home, 'jarvis-dsh.sqlite');
  const stderr = failure === 'child' && t.mock.method(console, 'error', () => {});
  const noop = () => () => {}, effects = [], agents = new Map(), warnings = [];
  agents.list = () => agents.values();
  let registered;
  const ctx = { on: noop, tools: { get: () => undefined }, agents, agentPresets: {},
    llm: { resolveCallConfig: async () => ({}) }, logger: { info() {}, warn: value => warnings.push(value) },
    effect: callback => effects.push(callback()), sessionPersistence: { flush: async () => {} },
    connection: { requestRejection: () => undefined },
    webServer: { host: '127.0.0.1', port: 4200, register: route => { registered = route; return () => { registered = undefined; }; } },
    sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => agents.set(sessionId, { id: sessionId, cancel() {}, whenIdle: async () => {},
        session: { snapshotEvents: () => [] }, ctx: { on: noop, tools: { schemas: () => [], guard: noop }, systemPrompt: { section: noop } } }),
    },
  };
  const prior = new JarvisRuntime(ctx, { dataFile: file });
  prior.store.addTurn({ id: 'unfinished', user: 'hello', assistant: '', status: 'streaming' });
  await prior.close();
  const before = readFileSync(file);
  const start = t.mock.method(ModelTests.prototype, 'start'), reconcile = t.mock.method(ModelTests.prototype, 'reconcile');
  const order = [];
  const startLogs = OperationLogs.prototype.start;
  t.mock.method(OperationLogs.prototype, 'start', async function () {
    await startLogs.call(this);
    order.push('logs ready');
  });
  const releaseDaily = JarvisRuntime.prototype.releaseExecutionHold;
  const resumed = t.mock.method(JarvisRuntime.prototype, 'releaseExecutionHold', async function () {
    await nextTurn();
    if (failure === 'daily') throw new Error('Daily startup failed');
    releaseDaily.call(this);
    order.push('daily ready');
  });
  const release = SystemControl.prototype.releaseExecutionHold;
  const organizations = t.mock.method(SystemControl.prototype, 'releaseExecutionHold', async function () {
    order.push('organizations');
    assert.equal(start.mock.callCount(), 1);
    assert.equal(resumed.mock.calls[0].this.gateway.intakeHeld(), true);
    await release.call(this);
    if (failure !== 'child' && !idleError) return;
    const status = this.manager.status.bind(this.manager);
    t.mock.method(this.manager, 'status', options => {
      const view = status(options);
      view.instances.push({ instanceId: 'child', phase: 'stopped', error: 'Restore failed ?token=hiddenToken' });
      return view;
    });
    if (idleError) return [];
  });
  const { update, storeApi } = service(t);
  storeApi.data.transaction = { phase: 'verifying' };
  const gatewayFile = join(home, 'organization-gateway.sqlite');
  const server = createServer((req, res) => registered.handler(req, res));
  const { port, fetch } = await listen(t, server);
  ctx.webServer.port = port;
  const get = path => fetch('http://127.0.0.1:' + port + '/jarvis/api/' + path);
  try {
    await apply(ctx, { stateDir: home, workspace: home, systemManagement: { rootDir: join(home, 'system') }, selfUpdate: update });
    assert.ok(registered);
    assert.equal((await get('health')).status, 200);
    const state = await get('state');
    assert.equal(state.status, 200);
    assert.equal((await state.json()).turns[0].status, 'streaming');
    const prompts = await get('prompts');
    assert.equal(prompts.status, 503);
    assert.equal((await prompts.json()).code, 'SELF_UPDATE_VERIFYING');
    assert.equal((await get('credentials')).status, 403);
    await delay(300);
    assert.equal(update.isWriteFrozen(), true);
    storeApi.data.lastResult = { needsRecovery: true };
    storeApi.data.transaction.phase = 'failed';
    await delay(300);
    assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_NEEDS_RECOVERY');
    assert.deepEqual([start.mock.callCount(), reconcile.mock.callCount(), resumed.mock.callCount(), agents.size], [0, 0, 0, 0]);
    assert.equal(existsSync(gatewayFile), false);
    assert.deepEqual(readFileSync(file), before);
    // Force actual SQLite open failures, including the gateway's normal fallback.
    if (failure === 'gateway') mkdirSync(gatewayFile);
    if (failure === 'logs') mkdirSync(join(home, 'operation-logs.sqlite'));
    storeApi.data.transaction.phase = 'releasing';
    storeApi.data.lastResult = null;
    if (failure) {
      await t.waitFor(() => assert.equal(update.verificationState(), 'failed'), { timeout: 5000 });
      const health = await (await get('health')).json();
      assert.equal(health.verificationState, 'failed');
      assert.equal(health.needsRecovery, true);
      if (failure === 'child') {
        const output = stderr.mock.calls.map(call => call.arguments.join(' ')).join('\n');
        assert.match(output, /Organization recovery failed: .*child.*Restore failed/);
        assert.doesNotMatch(output, /hiddenToken/);
      }
      assert.equal(organizations.mock.callCount(), failure === 'child' ? 1 : 0);
      assert.equal(resumed.mock.callCount(), ['daily', 'child'].includes(failure) ? 1 : 0);
      assert.deepEqual(order, failure === 'child' ? ['logs ready', 'daily ready', 'organizations']
        : failure === 'daily' ? ['logs ready'] : []);
      assert.equal(update.writeFreezeReason().code, 'SELF_UPDATE_NEEDS_RECOVERY');
      return;
    }
    await t.waitFor(() => assert.equal(update.verificationState(), 'ready', warnings.join(', ')), { timeout: 5000 });
    assert.deepEqual(order, ['logs ready', 'daily ready', 'organizations']);
    assert.equal((await (await get('health')).json()).verificationState, 'ready');
    assert.equal(update.isWriteFrozen(), true);
    storeApi.data.transaction.phase = 'completed';
    assert.equal(update.isWriteFrozen(), false);
    assert.deepEqual([start.mock.callCount(), reconcile.mock.callCount(), resumed.mock.callCount(), agents.size], [1, 1, 1, 1]);
    assert.equal(existsSync(gatewayFile), true);
    const runtime = resumed.mock.calls[0].this;
    assert.equal(runtime.store.turn('unfinished').status, 'interrupted');
    assert.equal(runtime.executionHeld, false);
  } finally {
    server.closeAllConnections();
    server.close();
    for (const dispose of effects.reverse()) await dispose();
  }
});

test('standalone Cordis gateway pauses from queued through drain and verification, including in-flight submissions', async t => {
  const ctx = new Context(), home = temporaryHome(t), dir = join(home, 'self-update');
  mkdirSync(dir);
  const previous = process.env.DSH_HOME;
  const file = join(dir, 'transaction.json'), journal = join(dir, 'restore-journal.json'), state = join(dir, 'state.json');
  const phase = (phase, fields) => {
    writeFileSync(file + '.new', JSON.stringify({ phase, ...fields }));
    renameSync(file + '.new', file);
  };
  const identity = { deploymentId: 'test', principalId: 'owner' };
  const submissions = [], receipts = new Set();
  let kind, onSubmit;
  ctx.provide('orchestrator', {
    sources: { register(value) { kind = value; return () => { kind = undefined; }; } },
    context: () => ({
      config: () => identity, configured: () => true, report() {},
      commandReceipt: id => receipts.has(id) ? {} : undefined,
      async submitConstrained(trigger) {
        submissions.push(trigger.id);
        receipts.add(trigger.id);
        onSubmit?.();
      },
    }),
  });
  const tick = t.mock.method(GatewayPump.prototype, 'tick');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const advance = async ms => { t.mock.timers.tick(ms); await nextTurn(); };
  try {
    process.env.DSH_HOME = home;
    phase('queued', { mode: 'immediate', confirmBusy: false });
    applyGateway(ctx, { stateDir: home, ...identity });
    await advance(1000);
    phase('draining', { mode: 'drain' });
    await advance(1000);
    phase('verifying');
    await advance(1000);
    phase('releasing');
    await advance(1000);
    assert.equal(tick.mock.callCount(), 0);
    assert.equal(existsSync(join(home, 'jarvis-gateway.sqlite')), false);
    phase('completed');
    await advance(250);
    assert.equal(tick.mock.callCount(), 1);
    const gateway = ctx.jarvisGateway;
    const submit = id => gateway.submit({ operation: 'new', request: { quote: 'check', summary: 'check' } },
      { conversationId: 'c', userMessageId: id, text: 'check', at: new Date().toISOString(), source: 'user' });
    const first = submit('first');
    assert.equal(first.status, 'queued');
    const { ledger } = gateway, revision = ledger.committedRevision();
    const paused = async () => {
      await advance(1000);
      assert.equal(submit('paused').status, 'unavailable');
      await assert.rejects(gateway.backend.submit(ledger.command(first.commandId).command), /unavailable/);
      await assert.rejects(kind.channel.send({}, {}), /paused/);
      assert.equal(tick.mock.callCount(), 1);
      assert.equal(ledger.committedRevision(), revision);
      assert.deepEqual(submissions, []);
    };
    for (const confirmBusy of [false, true]) {
      phase('queued', { mode: 'immediate', confirmBusy });
      await paused();
    }
    for (const value of ['draining', 'stopping', 'backing_up', 'switching', 'starting', 'verifying', 'releasing', 'rolling_back']) {
      phase(value);
      await paused();
    }
    writeFileSync(journal, '{}');
    phase('rolled_back');
    await paused();
    writeFileSync(state, JSON.stringify({ lastResult: { needsRecovery: true } }));
    rmSync(journal);
    await paused();
    rmSync(state);
    await advance(250);
    assert.equal(submissions.length, 1);
    assert.equal(ledger.command(first.commandId).transport, 'recorded');

    // If the watchdog freezes while IPC is in flight, the durable lease and
    // source receipt must survive without a settlement write or a second send.
    const second = submit('second');
    let during;
    onSubmit = () => { phase('verifying'); during = ledger.committedRevision(); };
    await advance(1000);
    assert.equal(submissions.length, 2);
    assert.equal(ledger.committedRevision(), during);
    assert.equal(ledger.command(second.commandId).transport, 'delivering');
    await advance(31000);
    assert.equal(ledger.committedRevision(), during);
    rmSync(file);
    await advance(250);
    assert.equal(ledger.command(second.commandId).transport, 'recorded');
    assert.equal(submissions.length, 2);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await ctx.fiber.dispose();
  }
});

test('the verification poll reconciles the committed result without an open tab and is stopped on close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const homePath = temporaryHome(t), storeApi = storeFixture();
  const transactionFile = join(homePath, 'transaction.json'), stateFile = join(homePath, 'state.json');
  storeApi.resolveSelfUpdatePaths = () => ({ transactionFile, stateFile });
  const phase = phase => writeFileSync(transactionFile, JSON.stringify({ id: 'tx-1', phase }));
  phase('verifying');
  const { update } = service(t, { storeApi, homePath });
  let released = 0;
  update.onVerificationReleased(() => { released++; });
  rmSync(transactionFile);
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(released, 0);
  phase('verifying');
  writeFileSync(stateFile, JSON.stringify({ lastResult: { status: 'completed', txId: 'tx-1' } }));
  storeApi.readSelfUpdateSummary = () => { phase('completed'); return { available: true }; };
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(released, 1);
  assert.equal(update.isWriteFrozen(), false);
  const rollback = service(t);
  rollback.storeApi.data.transaction = { phase: 'rolling_back' };
  rollback.update.onVerificationReleased(() => { released++; });
  rollback.storeApi.data.transaction.phase = 'rolled_back';
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(released, 2);
  assert.equal(rollback.update.verificationState(), 'ready');
  assert.equal(rollback.update.isWriteFrozen(), false);
  const second = service(t);
  second.storeApi.data.transaction = { phase: 'rolling_back' };
  second.update.onVerificationReleased(() => { released++; });
  await second.update.close();
  second.storeApi.data.transaction.phase = 'rolled_back';
  t.mock.timers.tick(500);
  await nextTurn();
  assert.equal(released, 2);
});

test('verification checks the responding version and owner before attributing a failed release, including HTTP 503', async t => {
  const home = temporaryHome(t), file = join(home, 'runtime.json');
  writeFileSync(join(home, 'launch.json'), JSON.stringify({ profile: 'jarvis', port: 41257, dshPackage: home }));
  const owner = { pid: 4567, startedAt: '2026-12-31T18:26:24.755Z', localShutdown: 1 };
  const release = { releaseId: 'repair' };
  for (const status of [200, 503]) {
    for (const [reported, runtime, reason] of [
      [{ pid: owner.pid + 1 }, {}, /服务身份/],
      [{ releaseId: 'other' }, {}, /版本与所选版本不一致/],
      [{ startedAt: 'other' }, {}, /服务身份/],
      [{}, { pid: owner.pid + 1 }, /服务身份/],
      [{}, { startedAt: 'other' }, /服务身份/],
      [{}, {}, /未能恢复正常运行/],
    ]) {
      writeFileSync(file, JSON.stringify(owner));
      let probes = 0;
      await assert.rejects(verifyService(home, release, owner, false, {
        paths: {}, isPidAlive: () => true, delay: () => assert.fail('should fail immediately'),
        fetchImpl: async () => {
          probes++;
          writeFileSync(file, JSON.stringify({ ...owner, ...runtime }));
          return Response.json({ ...owner, ...release, ready: status === 200, ...reported,
            verificationState: 'failed', needsRecovery: true }, { status });
        },
      }), reason);
      assert.equal(probes, 1);
    }
  }
});

test('release failures preserve the first exception in stderr and the runtime log without exposing credentials', async t => {
  const stderr = t.mock.method(console, 'error', () => {});
  for (const step of ['resume', 'ready']) {
    const warn = t.mock.fn();
    const { update, storeApi } = service(t, { runtime: { ctx: { logger: { warn } } } });
    storeApi.data.transaction = { id: 'tx', phase: 'releasing' };
    const fail = () => {
      throw new Error(step + ' failed for org-1 {"set-cookie":["id=hiddenFirst","sid=hiddenSecond"]}\n' +
        '?token=hiddenToken Authorization: Bearer hiddenKey\n' +
        'request Cookie: sid=hiddenId; other=hiddenSession\npassword=hiddenPassword');
    };
    update.onVerificationReleased(step === 'resume' ? fail : () => {}, fail);
    await update.releasing;
    assert.equal(update.verificationState(), 'failed');
    assert.equal(stderr.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 1);
    const output = stderr.mock.calls[0].arguments.join(' ');
    assert.match(output, /\[self-update\] release verification failed:/);
    assert.match(output, /at fail /);
    for (const message of [output, warn.mock.calls[0].arguments.join(' ')]) {
      assert.ok(message.includes(step + ' failed for org-1'));
      assert.doesNotMatch(message, /hidden/);
    }
    stderr.mock.resetCalls();
  }
});

test('successful recovery syncs once after the original failed transaction is restored and the freeze clears', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const home = temporaryHome(t), storeApi = storeFixture();
  const transactionFile = join(home, 'transaction.json'), stateFile = join(home, 'state.json');
  storeApi.resolveSelfUpdatePaths = () => ({ transactionFile, stateFile });
  writeFileSync(transactionFile, JSON.stringify({ id: 'check', phase: 'releasing', action: 'recover',
    previousTransaction: { id: 'original', phase: 'failed' } }));
  writeFileSync(stateFile, JSON.stringify({ lastResult: { status: 'failed' } }));
  const { update } = service(t, { homePath: home, storeApi });
  const sync = t.mock.fn();
  update.onVerificationReleased(() => {}, undefined, sync);
  await update.releasing;
  writeFileSync(stateFile, JSON.stringify({ recoveredTxId: 'original', lastResult: { status: 'recovered', needsRecovery: false } }));
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(sync.mock.callCount(), 0);
  writeFileSync(transactionFile, JSON.stringify({ id: 'original', phase: 'failed' }));
  t.mock.timers.tick(500);
  await nextTurn();
  assert.equal(sync.mock.callCount(), 1);
  for (const [status, needsRecovery] of [['recovered', true], ['failed', false]]) {
    const blocked = service(t);
    blocked.storeApi.data.transaction = { phase: 'releasing' };
    blocked.update.onVerificationReleased(() => {}, undefined, sync);
    await blocked.update.releasing;
    blocked.storeApi.data.transaction.phase = 'failed';
    blocked.storeApi.data.lastResult = { status, needsRecovery };
    t.mock.timers.tick(500);
    await nextTurn();
    assert.equal(sync.mock.callCount(), 1);
  }
});

for (const mode of ['crash', 'read error', 'new apply', 'new rollback']) {
  test('recovery polling confirms only its own committed result after ' + mode, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const homePath = temporaryHome(t);
    const { transactionFile, stateFile } = updateStore.resolveSelfUpdatePaths(homePath);
    const original = { id: 'original', phase: 'failed', action: 'apply' };
    updateStore.writeJsonAtomic(transactionFile, { id: 'check', action: 'recover', phase: 'releasing',
      workerPid: 2147483647, previousTransaction: original });
    updateStore.writeJsonAtomic(stateFile, { recovery: { txId: original.id }, lastResult: { status: 'failed' } });
    const { update } = service(t, { homePath, deferInspection: true,
      storeApi: { ...updateStore, detectRunningRelease: () => ({ releaseId: 'repair' }) } });
    const sync = t.mock.fn(), errors = t.mock.method(console, 'error', () => {});
    update.onVerificationReleased(() => {}, undefined, sync);
    await update.releasing;
    assert.equal(update.isWriteFrozen(), true);
    updateStore.writeJsonAtomic(stateFile, { recoveredTxId: original.id, recovery: null,
      lastResult: { status: 'recovered', needsRecovery: false } });
    if (mode.startsWith('new ')) {
      updateStore.writeJsonAtomic(transactionFile, { id: 'new', action: mode.slice(4), phase: 'failed' });
    }
    if (mode === 'read error') {
      updateStore.writeJsonAtomic(transactionFile, original);
      const reader = t.mock.method(update, 'resultRecord', () => { throw new Error('EIO Cookie: sid=hidden'); });
      t.mock.timers.tick(250);
      assert.equal(update.isWriteFrozen(), true);
      assert.equal(sync.mock.callCount(), 0);
      reader.mock.restore();
      const logged = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
      assert.match(logged, /EIO/);
      assert.doesNotMatch(logged, /hidden/);
    }
    for (let i = 0; i < 4; i++) { t.mock.timers.tick(250); await nextTurn(); }
    if (mode === 'crash') assert.deepEqual(updateStore.readJson(transactionFile), original);
    assert.equal(update.isWriteFrozen(), false);
    assert.equal(sync.mock.callCount(), mode.startsWith('new ') ? 0 : 1);
  });
}

for (const outcome of ['retry', 'new transaction', 'close', 'queued at write', 'failed at write', 'brief change at write']) {
  test('recovery polling handles a read error inside the repository write guard on ' + outcome, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { update } = service(t, { deferInspection: true });
    const original = { id: 'original', phase: 'failed' };
    let tx = { id: 'check', phase: 'releasing', action: 'recover', previousTransaction: original };
    update.transactionRecord = () => tx;
    const switchAtWrite = outcome.endsWith(' at write');
    let checkingWrite = false, faults = switchAtWrite ? 1 : 2;
    update.resultRecord = () => {
      if (checkingWrite && faults > 0) {
        faults--;
        throw new Error('EIO token=hidden');
      }
      return tx === original ? { status: 'recovered', recoveredTxId: original.id } : { status: 'failed' };
    };
    const errors = t.mock.method(console, 'error', () => {});
    const syncOwners = t.mock.fn(), refreshRepositoryOwners = t.mock.fn(refresh => refresh());
    const workspaceRuntime = Object.assign(Object.create(JarvisRuntime.prototype), {
      workspaceHub: { repositories: { syncOwners }, refreshRepositoryOwners },
    });
    workspaceRuntime.setWriteFreezeGuard(() => {
      if (switchAtWrite && faults === 0) tx = { id: 'later', action: 'apply', phase: outcome.startsWith('failed') ? 'failed' : 'queued' };
      checkingWrite = true;
      try { return update.writeFreezeReason(); }
      finally {
        checkingWrite = false;
        if (outcome === 'brief change at write') tx = original;
      }
    });
    const config = { instanceId: 'root', allowedParents: [], workerTools: [] };
    const manager = { instances: new Map([['root', { config }]]), workspaceRuntime };
    const afterRelease = t.mock.fn(() => ProcessManager.prototype.syncRepoRegistry.call(manager));
    update.onVerificationReleased(() => {}, undefined, afterRelease);
    await update.releasing;
    tx = original;
    t.mock.timers.tick(250);
    await nextTurn();
    assert.equal(afterRelease.mock.callCount(), 1);
    assert.equal(syncOwners.mock.callCount(), 0);
    assert.match(errors.mock.calls[0].arguments.join(' '), /EIO/);
    assert.doesNotMatch(errors.mock.calls[0].arguments.join(' '), /hidden/);
    if (outcome === 'close') await update.close();
    if (outcome === 'new transaction') tx = { id: 'later', action: 'apply', phase: 'completed' };
    config.workerTools = ['read'];
    for (let i = 0; i < 5; i++) { t.mock.timers.tick(250); await nextTurn(); }
    assert.equal(afterRelease.mock.callCount(), 1);
    assert.equal(syncOwners.mock.callCount(), outcome === 'retry' ? 1 : 0);
    assert.equal(refreshRepositoryOwners.mock.callCount(), outcome === 'retry' ? 3 : switchAtWrite ? 2 : 1);
    if (outcome === 'retry') assert.deepEqual(syncOwners.mock.calls[0].arguments[0][0].workerTools, ['read']);
    assert.equal(update.verificationTimer, undefined);
    assert.equal(update.isWriteFrozen(), false);
  });
}

function releaseSync(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { update, storeApi } = service(t, { deferInspection: true });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE org_repo_policies(projectId, orgId, updatedAt, repoAccessRole, boundRepoIdsJson,
    protectedBranchesJson, constraintsJson);
    CREATE TABLE project_repositories(defaultBranchSource, updatedAt);`);
  const syncOwners = t.mock.fn(() => db.exec("INSERT INTO project_repositories VALUES('guessed', 1)"));
  const warn = t.mock.fn(), errors = t.mock.method(console, 'error', () => {});
  const workspaceRuntime = update.runtime = Object.assign(Object.create(JarvisRuntime.prototype), {
    ctx: { logger: { warn } },
    workspaceHub: { db, repoRegistry: true, repositories: { syncOwners },
      refreshRepositoryOwners: SharedTaskStore.prototype.refreshRepositoryOwners },
  });
  workspaceRuntime.setWriteFreezeGuard(() => update.writeFreezeReason());
  const config = { instanceId: 'root', allowedParents: [], workerTools: ['read'] };
  const manager = { workspaceRuntime, instances: new Map([['root', { config }]]) };
  // A callback may wrap the manager without forwarding any arguments.
  const sync = () => ProcessManager.prototype.syncRepoRegistry.call(manager);
  const afterRelease = t.mock.fn(sync);
  const settle = async (expectedNotifications = 1) => {
    for (let i = 0; i < 8; i++) { t.mock.timers.tick(1000); await nextTurn(); }
    assert.equal(update.verificationTimer, undefined);
    assert.equal(update.isWriteFrozen(), false);
    assert.equal(afterRelease.mock.callCount(), expectedNotifications);
  };
  const logged = () => [...warn.mock.calls, ...errors.mock.calls].map(call => call.arguments.join(' ')).join('\n');
  return { update, data: storeApi.data, db, manager, syncOwners, sync, afterRelease, settle, logged };
}

test('repository sync follows a recovery check published after the original service freeze', async t => {
  const { update, data, syncOwners, afterRelease, settle } = releaseSync(t);
  const original = { id: 'original', phase: 'failed', action: 'apply' };
  data.transaction = original;
  update.transactionRecord = () => data.transaction;
  let result = { recovery: true };
  update.resultRecord = () => result;
  assert.equal(update.isWriteFrozen(), true);
  update.onVerificationReleased(() => {}, undefined, afterRelease);
  data.transaction = { id: 'check', action: 'recover', phase: 'releasing', previousTransaction: original };
  update.startInspection();
  result = {};
  t.mock.timers.tick(250);
  await update.releasing;
  data.transaction = original;
  result = { status: 'recovered', recoveredTxId: original.id };
  await settle();
  assert.equal(syncOwners.mock.callCount(), 1);
});

for (const [phase, fault, linked = true] of [
  ['failed'], ['completed'], ['rolled_back'], ['cancelled'],
  ['failed', 'initial result'], ['failed', 'summary'],
  ['failed', undefined, false], ['failed', 'summary', false],
]) {
  const scenario = (linked ? 'linked' : 'unrelated') + ' recovery after ' + phase + (fault ? ' with EIO reading ' + fault : '');
  test('repository sync checks the original transaction for ' + scenario, async t => {
    const { update, data, db, syncOwners, afterRelease, settle } = releaseSync(t);
    const original = { id: 'original', phase, action: 'apply' };
    data.transaction = original;
    let result = { recovery: true };
    update.transactionRecord = () => data.transaction;
    update.resultRecord = () => result;
    const failOnce = method => t.mock.method(update, method, () => { throw new Error('EIO'); }, { times: 1 });
    const start = () => {
      update.startInspection();
      update.onVerificationReleased(() => {}, undefined, afterRelease);
    };
    // The recovery check may appear between the initial freeze and registration.
    if (fault === 'initial result') failOnce('resultRecord');
    assert.equal(update.isWriteFrozen(), true);
    if (fault !== 'initial result') start();
    data.transaction = { id: 'check', action: 'recover', phase: 'releasing',
      previousTransaction: linked ? original : { id: 'other' } };
    result = {};
    if (fault === 'summary') {
      failOnce('transactionRecord');
      update.summary();
    }
    if (fault === 'initial result') start();
    t.mock.timers.tick(250);
    await update.releasing;
    assert.equal(syncOwners.mock.callCount(), 0);

    // Even a matching final result cannot authorize an unrelated check.
    data.transaction = original;
    result = { status: 'recovered', recoveredTxId: original.id };
    const expected = linked ? 1 : 0;
    await settle(expected);
    assert.equal(syncOwners.mock.callCount(), expected);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_repositories').get().n, expected);
  });
}

test('repository sync resumes once on plain boot after the initial state read fails', async t => {
  const { update, db, sync, syncOwners, afterRelease, settle, logged } = releaseSync(t);
  update.transactionRecord = () => null;
  update.resultRecord = () => {
    update.resultRecord = () => null;
    throw new Error('EIO token=hidden');
  };
  assert.equal(update.isWriteFrozen(), true);
  const prepare = db.prepare.bind(db);
  db.prepare = () => {
    db.prepare = prepare;
    throw Object.assign(new Error('SQLITE_BUSY token=hidden'), { errcode: 5 });
  };
  update.onVerificationReleased(async () => {
    await sync();
    assert.equal(syncOwners.mock.callCount(), 0);
  }, undefined, afterRelease);
  await update.releasing;
  await settle();
  assert.equal(syncOwners.mock.callCount(), 1);
  assert.match(logged(), /EIO/);
  assert.match(logged(), /SQLITE_BUSY/);
  assert.doesNotMatch(logged(), /hidden/);
});

for (const [status, recoveredTxId, expected] of [
  ['recovered', 'original', 1],
  ['recovered', 'older', 0],
  ['recovered', undefined, 0],
  ['failed', 'original', 0],
]) {
  test(`repository sync after boot EIO checks the ${status} result for ${recoveredTxId ?? 'no transaction'}`, async t => {
    const { update, sync, syncOwners, afterRelease, settle } = releaseSync(t);
    update.transactionRecord = () => ({ id: 'original', phase: 'failed', action: 'apply' });
    update.resultRecord = () => {
      update.resultRecord = () => ({ status, recoveredTxId, resultKey: 'history' });
      throw new Error('EIO');
    };
    assert.equal(update.isWriteFrozen(), true);
    update.onVerificationReleased(sync, undefined, afterRelease);
    await update.releasing;
    await settle(expected);
    assert.equal(syncOwners.mock.callCount(), expected);
  });
}

for (const source of ['unchanged', 'queued', 'status', 'summary', 'summary with EIO']) {
  test('repository sync after boot EIO remembers a brief transaction change via ' + source, async t => {
    const { update, data, db, afterRelease, syncOwners, settle } = releaseSync(t);
    const original = data.transaction = { id: 'original', phase: 'failed', action: 'apply' };
    update.transactionRecord = () => data.transaction;
    update.resultRecord = () => ({ status: 'recovered', recoveredTxId: original.id, resultKey: 'history' });
    t.mock.method(update, 'resultRecord', () => { throw new Error('EIO'); }, { times: 1 });
    assert.equal(update.isWriteFrozen(), true);
    update.startInspection();
    let seen;
    update.onVerificationReleased(async () => {
      if (source === 'unchanged') return;
      data.transaction = { id: 'later', action: 'apply', phase: source === 'queued' ? 'queued' : 'releasing' };
      if (source === 'status') {
        seen = (await update.status()).transaction.id;
        data.transaction = original;
        return;
      }
      // The summary is the only read that can see the intervening transaction.
      const read = update.store.readSelfUpdateSummary;
      t.mock.method(update.store, 'readSelfUpdateSummary', () => {
        const view = read();
        seen = view.activeTxId;
        data.transaction = original;
        return view;
      }, { times: 1 });
      if (source === 'summary with EIO')
        t.mock.method(update, 'transactionRecord', () => { throw new Error('EIO'); }, { times: 1 });
      update.summary();
    }, undefined, afterRelease);
    await update.releasing;
    const expected = source === 'unchanged' ? 1 : 0;
    assert.equal(seen, expected ? undefined : 'later');
    await settle(expected);
    assert.equal(syncOwners.mock.callCount(), expected);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_repositories').get().n, expected);
  });
}

for (const nextRead of ['full record', 'another summary']) {
  test('repository sync rejects a different recovery check after a summary read error via ' + nextRead, async t => {
    const { update, data, db, afterRelease, syncOwners, settle } = releaseSync(t);
    const original = data.transaction = { id: 'original', phase: 'failed', action: 'apply' };
    let result = { recovery: true };
    update.transactionRecord = () => data.transaction;
    update.resultRecord = () => result;
    assert.equal(update.isWriteFrozen(), true);
    update.onVerificationReleased(() => {}, undefined, afterRelease);
    data.transaction = { id: 'first', action: 'recover', phase: 'releasing', previousTransaction: original };
    t.mock.method(update, 'transactionRecord', () => { throw new Error('EIO'); }, { times: 1 });
    update.summary();
    // Matching the predecessor is insufficient if the recovery check itself changed.
    data.transaction = { ...data.transaction, id: 'replacement' };
    result = {};
    if (nextRead === 'another summary') update.summary();
    t.mock.timers.tick(250);
    await update.releasing;
    data.transaction = original;
    result = { status: 'recovered', recoveredTxId: original.id };
    await settle(0);
    assert.equal(syncOwners.mock.callCount(), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_repositories').get().n, 0);
  });
}

test('repository sync cannot adopt a transaction that completed during plain boot', async t => {
  const { update, data, afterRelease, syncOwners } = releaseSync(t);
  update.onVerificationReleased(() => {
    data.transaction = { id: 'later', phase: 'completed', action: 'apply' };
  }, undefined, afterRelease);
  await update.releasing;
  t.mock.timers.tick(1000);
  await nextTurn();
  assert.equal(afterRelease.mock.callCount(), 0);
  assert.equal(syncOwners.mock.callCount(), 0);
  assert.equal(update.verificationTimer, undefined);
});

for (const when of ['during startup', 'between polls', 'before registration', 'by poll', 'by health', 'by summary', 'by status']) {
  test('repository sync remembers a superseding transaction seen ' + when, async t => {
    const { update, data, db, syncOwners, afterRelease, settle } = releaseSync(t);
    const original = { id: 'original', phase: 'releasing', action: 'apply' };
    const later = { id: 'later', phase: 'queued', action: 'apply' };
    let seen;
    data.transaction = original;
    update.transactionRecord = () => {
      if (data.transaction === later) {
        // Only the public view can see the new ID if its follow-up read fails.
        if (when === 'by summary' || when === 'by status') throw new Error('EIO');
        seen = later.id;
      }
      return data.transaction;
    };
    update.resultRecord = () => {
      if (data.transaction === later) throw new Error('EIO');
      return {};
    };
    assert.equal(update.isWriteFrozen(), true);
    if (when === 'before registration') data.transaction = later;
    update.onVerificationReleased(() => {
      if (when === 'during startup') {
        data.transaction = later;
        assert.equal(update.isWriteFrozen(), true);
        data.transaction = original;
      }
    }, undefined, afterRelease);
    if (when === 'before registration') {
      data.transaction = original;
      t.mock.timers.tick(250);
    }
    await update.releasing;
    data.transaction = later;
    if (when === 'between polls') assert.equal(update.isWriteFrozen(), true);
    if (when === 'by poll') t.mock.timers.tick(250);
    if (when === 'by health') update.verificationState();
    if (when === 'by summary') seen = update.summary().activeTxId;
    if (when === 'by status') seen = (await update.status()).transaction.id;
    assert.equal(seen, later.id);
    data.transaction = original;
    original.phase = 'completed';
    await settle(0);
    assert.equal(syncOwners.mock.callCount(), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_repositories').get().n, 0);
  });
}

for (const [fault, busyReads = 0, failAfterWrite = false] of [
  ['new transaction at poll'],
  ['new transaction at write'],
  ['busy policy read', 1],
  ['busy snapshot twice', 2],
  ['busy snapshot until retries run out', 3],
  ['busy snapshot before and after writing', 1, true],
]) {
  test('repository sync handles a result read EIO with a ' + fault, async t => {
    const { update, manager, db, afterRelease, syncOwners, settle, logged } = releaseSync(t);
    const original = { id: 'original', phase: 'releasing', action: 'apply' };
    const later = { id: 'later', phase: 'queued', action: 'apply' };
    const busy = busyReads > 0;
    let readErrors = 0;
    manager.launchLock = true;
    let inject = false, failed = false;
    update.transactionRecord = () => inject && !busy ? later : original;
    update.resultRecord = () => {
      if (!inject) return {};
      // Only this read can observe the newer transaction.
      inject = false;
      failed = true;
      throw new Error('EIO token=hidden');
    };
    manager.workspaceRuntime.setWriteFreezeGuard(() => {
      inject = !failed;
      return update.writeFreezeReason();
    });
    if (busy) {
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        const statement = prepare(sql);
        if (failed && /FROM org_repo_policies/.test(sql) &&
            (readErrors < busyReads || failAfterWrite && syncOwners.mock.callCount())) {
          statement.all = () => {
            readErrors++;
            const errcode = fault === 'busy policy read' ? 5 : 517;
            throw Object.assign(new Error('SQLITE_BUSY token=hidden'), { errcode });
          };
        }
        return statement;
      };
    }
    update.onVerificationReleased(() => {}, undefined, afterRelease);
    await update.releasing;
    original.phase = 'completed';
    inject = fault === 'new transaction at poll';
    await settle(inject ? 0 : 1);
    assert.match(logged(), /EIO/);
    if (busy) assert.match(logged(), /SQLITE_BUSY/);
    assert.doesNotMatch(logged(), /hidden/);
    assert.equal(readErrors, busyReads + Number(failAfterWrite));
    const expected = busy && busyReads < 3 ? 1 : 0;
    assert.equal(syncOwners.mock.callCount(), expected);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_repositories').get().n, expected);
  });
}

for (const [action, fault, name, errcode] of [
  ['apply', 'read', 'SQLITE_IOERR_READ', 266],
  ['recover', 'read', 'SQLITE_BUSY', 5],
  ['apply', 'read', 'SQLITE_CORRUPT', 11],
  ['recover', 'write', 'SQLITE_BUSY', 5],
  ['apply', 'revision check after write', 'SQLITE_IOERR_READ', 266],
  ['recover', 'persistent read failure', 'SQLITE_BUSY', 5],
]) {
  test(`repository sync on ${action} handles ${name} during ${fault} without replaying writes`, async t => {
    const { update, data, db, manager, syncOwners, afterRelease, settle, logged } = releaseSync(t);
    const original = { id: 'original', phase: 'failed' };
    data.transaction = action === 'apply' ? { id: 'apply', action, phase: 'releasing' }
      : { id: 'check', action, phase: 'releasing', previousTransaction: original };
    const error = Object.assign(new Error(name + ' token=hidden'), { code: 'ERR_SQLITE_ERROR', errcode });
    const persistent = fault === 'persistent read failure';
    let failures = 0;
    if (fault === 'write') {
      syncOwners.mock.mockImplementationOnce(() => {
        db.exec("INSERT INTO project_repositories VALUES('guessed', 1)");
        throw error;
      });
    } else {
      manager.launchLock = fault === 'revision check after write';
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        const statement = prepare(sql);
        if (/FROM org_repo_policies/.test(sql) && (!manager.launchLock || syncOwners.mock.callCount())) {
          if (!persistent) db.prepare = prepare;
          statement.all = () => { failures++; throw error; };
        }
        return statement;
      };
    }
    update.onVerificationReleased(() => {}, undefined, afterRelease);
    await update.releasing;
    if (action === 'apply') data.transaction.phase = 'completed';
    else Object.assign(data, { transaction: original, recoveredTxId: original.id, lastResult: { status: 'recovered' } });
    await settle();
    const expected = persistent || name === 'SQLITE_CORRUPT' ? 0 : 1;
    if (persistent) assert.equal(failures, 3);
    assert.equal(syncOwners.mock.callCount(), expected);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_repositories').get().n, expected);
    assert.match(logged(), new RegExp(name));
    assert.doesNotMatch(logged(), /hidden/);
  });
}

test('onVerificationReleased runs afterRelease only after write freeze clears, and skips on failure or early close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { update, storeApi } = service(t);
  storeApi.data.transaction = { id: 'tx-1', phase: 'releasing' };
  let resumed = 0, afterCount = 0;
  update.onVerificationReleased(async () => { resumed++; }, undefined, () => { afterCount++; });
  await nextTurn();
  assert.equal(resumed, 1);
  assert.equal(update.verificationState(), 'ready');
  assert.equal(update.isWriteFrozen(), true);
  assert.equal(afterCount, 0);
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(afterCount, 0);
  storeApi.data.transaction.phase = 'completed';
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(afterCount, 1);

  const failing = service(t);
  failing.storeApi.data.transaction = { id: 'tx-2', phase: 'releasing' };
  let failAfter = 0;
  failing.update.onVerificationReleased(async () => { throw new Error('boom'); }, undefined, () => { failAfter++; });
  await nextTurn();
  failing.storeApi.data.transaction.phase = 'completed';
  t.mock.timers.tick(500);
  await nextTurn();
  assert.equal(failing.update.verificationState(), 'failed');
  assert.equal(failAfter, 0);

  const closing = service(t);
  closing.storeApi.data.transaction = { id: 'tx-3', phase: 'releasing' };
  let closeAfter = 0;
  closing.update.onVerificationReleased(async () => {}, undefined, () => { closeAfter++; });
  await nextTurn();
  await closing.update.close();
  closing.storeApi.data.transaction.phase = 'completed';
  t.mock.timers.tick(500);
  await nextTurn();
  assert.equal(closeAfter, 0);
});

test('onVerificationReleased reconciles state.json crash window via resolveSelfUpdatePaths, stops when needsRecovery flips, and logs afterRelease errors', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const home = temporaryHome(t), storeApi = storeFixture();
  const transactionFile = join(home, 'transaction.json'), stateFile = join(home, 'state.json');
  storeApi.resolveSelfUpdatePaths = () => ({ transactionFile, stateFile });
  const replace = (file, value) => {
    writeFileSync(file + '.new', JSON.stringify(value));
    renameSync(file + '.new', file);
  };
  replace(transactionFile, { id: 'tx-crash', phase: 'releasing' });
  replace(stateFile, {});
  storeApi.data.transaction = { id: 'tx-crash', phase: 'releasing' };
  const { update } = service(t, { storeApi, homePath: home });

  let afterCount = 0;
  update.onVerificationReleased(async () => {}, undefined, () => { afterCount++; });
  await nextTurn();
  assert.equal(update.isWriteFrozen(), true);
  assert.equal(afterCount, 0);
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(afterCount, 0);

  // Worker crashes after writing state.json lastResult while transaction.json remains at 'releasing'.
  let summaryCalls = 0;
  storeApi.data.lastResult = { id: 'res-crash', resultId: 'res-crash', txId: 'tx-crash', status: 'completed', action: 'apply', needsRecovery: false };
  storeApi.readSelfUpdateSummary = () => {
    summaryCalls++;
    replace(transactionFile, { id: 'tx-crash', phase: 'completed' });
    storeApi.data.transaction = { id: 'tx-crash', phase: 'completed' };
    return { available: true, lastResult: storeApi.data.lastResult, needsRecovery: false };
  };
  replace(stateFile, { lastResult: storeApi.data.lastResult });
  t.mock.timers.tick(250);
  await nextTurn();
  assert.ok(summaryCalls >= 1);
  assert.equal(update.isWriteFrozen(), false);
  assert.equal(afterCount, 1);

  // needsRecovery flipping to true while waiting aborts polling without firing afterRelease even if phase later completes.
  const aborted = service(t);
  aborted.storeApi.data.transaction = { id: 'tx-rec', phase: 'releasing' };
  let abortedAfter = 0;
  aborted.update.onVerificationReleased(async () => {}, undefined, () => { abortedAfter++; });
  await nextTurn();
  aborted.storeApi.data.lastResult = { id: 'res-rec', resultId: 'res-rec', needsRecovery: true };
  t.mock.timers.tick(250);
  await nextTurn();
  aborted.storeApi.data.transaction.phase = 'completed';
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(abortedAfter, 0);

  // Rejected Promise returned from afterRelease is caught and logged via logger.warn without breaking verification state.
  const logged = service(t), warns = [];
  logged.update.runtime = { ctx: { logger: { warn: (...args) => warns.push(args) } } };
  logged.storeApi.data.transaction = { id: 'tx-reject', phase: 'releasing' };
  logged.update.onVerificationReleased(async () => {}, undefined, () => Promise.reject(new Error('repo sync failed')));
  await nextTurn();
  logged.storeApi.data.transaction.phase = 'completed';
  t.mock.timers.tick(250);
  await nextTurn();
  assert.equal(warns.length, 1);
  assert.match(String(warns[0][0]), /repo sync failed/);
  assert.equal(logged.update.verificationState(), 'ready');
  assert.equal(logged.update.needsRecovery(), false);
});

test('index.mjs apply defers SystemControl manager.syncRepoRegistry until selfUpdate releasing write freeze clears', { timeout: 15000 }, async t => {
  const { mkdirSync } = await import('node:fs');
  const home = temporaryHome(t), rootDir = join(home, 'system');
  mkdirSync(rootDir, { recursive: true });
  const storeApi = storeFixture();
  storeApi.data.transaction = { id: 'tx-wire', phase: 'verifying' };
  const { update } = service(t, { storeApi, homePath: home });
  const effects = [], agents = new Map(), noop = () => () => {}, warnings = [];
  agents.list = () => agents.values();
  const syncStates = [];
  t.mock.method(ProcessManager.prototype, 'syncRepoRegistry', function () {
    syncStates.push({ frozen: update.isWriteFrozen(), held: this.executionHeld });
    return Promise.resolve();
  });
  const ctx = {
    on: noop, get: () => undefined, tools: { get: () => undefined }, agents, agentPresets: {},
    llm: { resolveCallConfig: async () => ({}) }, logger: { info: () => {}, warn: value => warnings.push(value) },
    effect: callback => effects.push(callback()), sessionPersistence: { flush: async () => {} },
    connection: { requestRejection: () => undefined },
    webServer: { host: '127.0.0.1', port: 4318, register: () => () => {} },
    sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => {
        const agent = { id: sessionId, cancel() {}, whenIdle: async () => {}, session: { snapshotEvents: () => [] },
          ctx: { on: noop, tools: { schemas: () => [], guard: noop }, systemPrompt: { section: noop } } };
        agents.set(sessionId, agent);
        return agent;
      },
    },
  };
  t.after(async () => {
    for (const dispose of effects.reverse()) await dispose();
  });

  await apply(ctx, { stateDir: home, workspace: home, systemManagement: { rootDir }, selfUpdate: update });
  assert.equal(syncStates.length, 0);

  storeApi.data.transaction.phase = 'releasing';
  await t.waitFor(() => assert.equal(update.verificationState(), 'ready', warnings.join(', ')), { timeout: 10000 });
  await update.releasing;
  assert.equal(syncStates.filter(call => !call.frozen).length, 0);
  const beforeUnfreeze = syncStates.length;

  storeApi.data.transaction.phase = 'completed';
  await t.waitFor(() => assert.ok(syncStates.length > beforeUnfreeze), { timeout: 5000 });
  assert.ok(syncStates.slice(beforeUnfreeze).some(call => call.frozen === false && call.held === false));
});
