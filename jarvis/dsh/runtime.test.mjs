import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Context, Service, symbols } from '@deepseek-ai/cordis';
import { SessionController } from '@deepseek-ai/dsh-api-session-controller';
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm';
import { GlobalCredentials } from './credentials.mjs';
import { createJarvisHandler, operationLogContext } from './index.mjs';
import { JarvisRuntime, defaults, parseDshModel } from './runtime.mjs';
import { SystemControl } from '../process-runtime/control.mjs';
import { controlledNativeFactory } from '../process-runtime/controlled-native-fixture.mjs';
import { DesktopModels } from './desktop-model-client.mjs';
import { PROJECTS_MATTERS_SETTING_ID, getMatterById, mutateMatter, projectWriteToolName } from '../projects-matters.mjs';

function harness(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-runtime-'));
  const eventListeners = new Map(), agents = new Map();
  const subscribe = (name, listener) => { const set = eventListeners.get(name) || new Set(); set.add(listener); eventListeners.set(name, set); return () => set.delete(listener); };
  let resolveModel = async () => ({});
  const ctx = { on: subscribe, tools: { get: () => undefined }, llm: { resolveCallConfig: value => resolveModel(value) }, sessionPersistence: { flush: async () => {} }, sessionController: {
    modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
    resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
    create: async ({ sessionId }) => {
      const events = [];
      const agent = { id: sessionId, session: { snapshotEvents: () => events }, cancel: () => {}, whenIdle: async () => {}, ctx: { on: subscribe, tools: { schemas: () => [], guard: () => () => {} }, systemPrompt: { section: () => () => {} } } };
      agents.set(sessionId, agent);
    },
    prompt: async () => { throw new Error('unexpected model request'); },
  } };
  const runtime = new JarvisRuntime(ctx, { dataFile: join(dir, 'state.sqlite'), workspace: dir }, options);
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  return { runtime, ctx, model: value => { resolveModel = value; },
    emit: (name, ...args) => { for (const listener of eventListeners.get(name) || []) listener(...args); } };
}

test('only the scoped JSONL history reader has a stable read-only identity and bypasses recursive Cordis wrappers', async t => {
  const instances = [];
  class JsonlSessionPersistence extends Service {
    constructor(ctx) { super(ctx, 'sessionPersistence'); this.name = 'session-persistence-jsonl'; }
    stat(id, options) { return this.readStamp(id, options); }
    readStamp(id, options) { instances.push(this); return { id, options }; }
    open(id, access, options) { instances.push(this); return { id, access, options }; }
  }
  const first = new Context(), second = new Context();
  t.after(async () => { await first.fiber.dispose(); await second.fiber.dispose(); });
  const original = new JsonlSessionPersistence(first), replacement = new JsonlSessionPersistence(second);
  let active = first;
  const ctx = { get sessionPersistence() { return active.sessionPersistence; }, get reflect() { return active.reflect; },
    get: name => active.get(name), on: (...args) => active.on(...args) };
  const scope = operationLogContext(ctx), reader = scope.sessionPersistence;
  const options = { signal: new AbortController().signal };
  assert.notEqual(first.sessionPersistence, first.sessionPersistence);
  assert.equal(reader, scope.sessionPersistence);
  assert.equal(scope.get('sessionPersistence')[symbols.original], original);
  assert.deepEqual(reader.stat('id', options), { id: 'id', options });
  assert.deepEqual(reader.open('id', 'read', options), { id: 'id', access: 'read', options });
  assert.throws(() => reader.open('id', 'write', options), /read-only/);
  assert.equal(instances.length, 2);
  assert.ok(instances.every(value => value === original));
  active = second;
  assert.notEqual(scope.sessionPersistence, reader);
  scope.sessionPersistence.stat('id', options);
  assert.equal(instances.at(-1), replacement);
  second.reflect.props['sessionPersistence.custom'] = { type: 'accessor' };
  assert.equal(scope.sessionPersistence[symbols.original], replacement);
  delete second.reflect.props['sessionPersistence.custom'];
  replacement.name = 'different-reader';
  assert.equal(scope.sessionPersistence[symbols.original], replacement);
  const unknown = { open() {} };
  assert.equal(operationLogContext({ sessionPersistence: unknown }).sessionPersistence, unknown);
});

test('daily state, discovery and native consumers share one catalog per provider without sharing mutable overlays', async t => {
  const { runtime, ctx, emit } = harness(t);
  let now = 0, calls = 0;
  t.mock.method(performance, 'now', () => now);
  const controller = ctx.sessionController;
  controller.modelCatalog = async () => ({ groups: [{ id: 'fixture', models: [{ id: 'one', reasoning: {
    efforts: [{ id: 'high' }], defaultEffort: 'low' } }] }], version: ++calls });
  // Cordis supplies a different proxy on every property lookup.
  Object.defineProperty(ctx, 'sessionController', { get: () => new Proxy(controller, {
    get: (target, prop) => prop === symbols.original ? target : target[prop],
  }) });
  await runtime.ready();
  runtime.modelDiscovery.route = { provider: 'fixture' };
  runtime.modelDiscovery.defaults.one = 'high';
  const [state, native] = await Promise.all([runtime.state(), runtime.modelCatalog()]);
  assert.equal(calls, 1);
  assert.equal(state.models.groups[0].models[0].reasoning.defaultEffort, 'high');
  assert.equal(native.groups[0].models[0].reasoning.defaultEffort, 'low');
  native.groups[0].models.length = 0;
  now = 14999;
  assert.equal((await runtime.modelCatalog()).groups[0].models.length, 1);
  assert.equal(calls, 1);
  now++;
  await Promise.all(Array.from({ length: 12 }, () => runtime.state()));
  assert.equal(calls, 2);
  emit('credentials/record-updated');
  assert.equal((await runtime.modelCatalog()).version, 3);
  emit('settings/document-updated');
  assert.equal((await runtime.state()).models.version, 4);
});

test('failed and partial catalogs retry immediately and a stale provider cannot replace a refreshed catalog', async t => {
  const { runtime, ctx } = harness(t);
  let calls = 0;
  const old = Promise.withResolvers(), refresh = Promise.withResolvers();
  ctx.sessionController.modelCatalog = async () => {
    calls++;
    if (calls === 1) throw new Error('offline');
    if (calls === 2) return { groups: [], failures: ['unavailable'] };
    return old.promise;
  };
  const failed = await Promise.allSettled([runtime.modelCatalog(), runtime.modelDiscovery.catalog()]);
  assert.ok(failed.every(item => item.status === 'rejected' && item.reason.message === 'offline'));
  assert.equal(calls, 1);
  assert.deepEqual((await runtime.modelCatalog()).failures, ['unavailable']);
  assert.equal(calls, 2);
  const stale = runtime.modelCatalog();
  await Promise.resolve();
  assert.equal(calls, 3);
  ctx.sessionController = { ...ctx.sessionController, modelCatalog: async () => ++calls === 4
    ? refresh.promise : { groups: [], version: 'current' } };
  const earlier = runtime.modelCatalog();
  await Promise.resolve();
  assert.equal(calls, 4);
  assert.equal((await runtime.refreshModels(true)).version, 'current');
  refresh.resolve({ groups: [], version: 'before-refresh' });
  old.resolve({ groups: [], version: 'obsolete-provider' });
  for (const value of await Promise.all([earlier, stale, runtime.modelCatalog()])) assert.equal(value.version, 'current');
  assert.equal(calls, 5);
});

for (const outcome of ['success', 'partial failure', 'rejection']) {
  test(`daily state stops joining a stalled catalog after 10s and survives its late ${outcome}`, async t => {
    const { runtime, ctx } = harness(t);
    let now = 0, calls = 0;
    t.mock.method(performance, 'now', () => now);
    const old = Promise.withResolvers(), replacement = Promise.withResolvers();
    ctx.sessionController.modelCatalog = () => ++calls === 1 ? old.promise : replacement.promise;
    const first = runtime.state();
    now = 9_999;
    const waiting = Promise.allSettled([first, runtime.modelCatalog()]);
    await Promise.resolve();
    assert.equal(calls, 1);
    now = 10_000;
    const next = runtime.state();
    await Promise.resolve();
    assert.equal(calls, 2, 'the new request starts while A is still pending');
    now = 12_000;
    replacement.resolve({ groups: [], version: 'B' });
    assert.equal((await next).models.version, 'B');
    now = 13_000;
    if (outcome === 'rejection') old.reject(new Error('late failure'));
    else old.resolve({ groups: [], version: 'A', failures: outcome === 'success' ? [] : ['unavailable'] });
    for (const result of await waiting) {
      assert.equal(result.status, outcome === 'rejection' ? 'rejected' : 'fulfilled');
    }
    now = 26_999;
    assert.equal((await runtime.modelCatalog()).version, 'B');
    assert.equal(calls, 2, 'A must neither replace nor evict B');
    now++;
    await runtime.modelCatalog();
    assert.equal(calls, 3, 'the 15s TTL starts when B settles');
  });
}

test('a controller replacement during discovery is detected even without an event or another reader', async t => {
  const { runtime, ctx } = harness(t);
  const old = Promise.withResolvers();
  ctx.sessionController.modelCatalog = () => old.promise;
  const pending = runtime.modelCatalog();
  await Promise.resolve();
  const replacement = t.mock.fn(() => ({ groups: [], version: 'B' }));
  ctx.sessionController = { ...ctx.sessionController, modelCatalog: replacement };
  old.resolve({ groups: [], version: 'A' });
  assert.equal((await pending).version, 'B');
  assert.equal((await runtime.modelCatalog()).version, 'B');
  assert.equal(replacement.mock.callCount(), 1);
});

test('registerAdapter().replace() invalidates a late catalog on the same session controller', async t => {
  const bus = new Context();
  new LlmRuntime(bus);
  const started = Promise.withResolvers(), release = Promise.withResolvers(), requests = [];
  class Adapter extends LlmAdapter {
    async listModels(provider) {
      requests.push(provider);
      return [{ provider, id: 'fixture', name: 'Fixture' }];
    }
    async resolveModel(provider, model, signal) {
      if (provider === 'A') { started.resolve(); await release.promise; }
      return super.resolveModel(provider, model, signal);
    }
  }
  const ctx = { on: (...args) => bus.on(...args), llm: bus.llm, agentDefaultModel: { currentSelection: () => ({}) },
    tools: { get: () => undefined }, sessionPersistence: { flush: async () => {} } };
  ctx.sessionController = { ctx, modelCatalog: SessionController.prototype.modelCatalog };
  const registration = ctx.llm.registerAdapter(['A'], new Adapter());
  const runtime = new JarvisRuntime(ctx, { dataFile: ':memory:' });
  t.after(async () => { await runtime.close(); await bus.fiber.dispose(); });
  const pending = runtime.state();
  await started.promise;
  registration.replace(['B']);
  release.resolve();
  assert.deepEqual((await pending).models.routableProviders, ['B']);
  assert.deepEqual((await runtime.modelCatalog()).routableProviders, ['B']);
  assert.deepEqual(requests, ['A', 'B']);
});

for (const change of ['settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated',
  'llm/models-updated', 'saveModel', 'close']) {
  test(`${change} prevents late catalog A from replacing B on the same controller`, async t => {
    const { runtime, ctx, emit } = harness(t);
    const old = Promise.withResolvers();
    let calls = 0;
    ctx.sessionController.modelCatalog = () => ++calls === 1 ? old.promise : { groups: [], version: 'B' };
    const stale = runtime.modelCatalog();
    await Promise.resolve();
    if (change === 'saveModel') await runtime.saveModel({ revision: runtime.model().revision, value: { ...defaults, endpoint: 'B', model: 'fixture' } });
    else if (change === 'close') await runtime.close();
    else emit(change);
    const current = runtime.modelCatalog();
    await Promise.resolve();
    assert.equal(calls, 2);
    assert.equal((await current).version, 'B');
    old.resolve({ groups: [], version: 'A' });
    assert.equal((await stale).version, 'B');
    assert.equal((await runtime.modelCatalog()).version, 'B');
    assert.equal(calls, 2);
  });
}

test('a catalog read retries at most once across repeated invalidations and never caches the stale retry', async t => {
  const { runtime, ctx, emit } = harness(t);
  let calls = 0;
  ctx.sessionController.modelCatalog = () => {
    if (++calls <= 2) emit('settings/document-updated');
    return { groups: [], version: calls };
  };
  await runtime.modelCatalog();
  assert.equal(calls, 2);
  assert.equal((await runtime.modelCatalog()).version, 3);
  assert.equal((await runtime.modelCatalog()).version, 3);
});

test('unavailable, partial and malformed catalogs are never reused', async t => {
  const { runtime, ctx } = harness(t);
  const responses = [{ groups: [], failures: ['offline'] }, { groups: [], available: false },
    { groups: 42 }, {}, null, { groups: [], failures: [], available: true }];
  let calls = 0;
  ctx.sessionController.modelCatalog = () => responses[calls++];
  for (const response of responses) assert.deepEqual(await runtime.modelCatalog(), response);
  assert.deepEqual(await runtime.modelCatalog(), responses.at(-1));
  assert.equal(calls, responses.length);
});

test('/api/credentials invalidates the model catalog only after successful create, update and remove', async t => {
  const { runtime, ctx } = harness(t);
  let record, calls = 0;
  const provider = {
    readRecord: async () => record,
    modifyRecord: async (_, modify) => { record = await modify(record) ?? record; return record; },
  };
  runtime.credentials = new GlobalCredentials(runtime.store, () => provider);
  ctx.sessionController.modelCatalog = () => ({ groups: [], version: ++calls });
  const peer = { principal: { kind: 'owner' } };
  const connection = { browserPeer: peer, admit: () => ({ peer }), requestRejection: () => undefined };
  const handler = createJarvisHandler({ webServer: { port: 4200 }, connection }, runtime, { csrf: 'fixture' });
  const request = async input => {
    const req = { method: input ? 'PUT' : 'GET', url: '/jarvis/api/credentials',
      headers: { host: '127.0.0.1:4200', 'content-type': 'application/json', 'x-jarvis-csrf': 'fixture' },
      async *[Symbol.asyncIterator]() { if (input) yield Buffer.from(JSON.stringify(input)); } };
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await handler(req, res);
    return res;
  };
  const name = 'FIXTURE_KEY';
  const create = { action: 'create', revision: 0, name, description: 'fixture', value: 'test-value-one' };
  assert.equal((await runtime.modelCatalog()).version, 1);
  for (const input of [create, { ...create, action: 'update', revision: 1, previousName: name, value: 'test-value-two' },
    { action: 'remove', revision: 2, name }]) {
    const saved = await request(input);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, input.revision + 1);
    assert.equal((await runtime.state()).models.version, input.revision + 2);
    assert.equal((await request()).status, 200);
    assert.equal((await request(input)).status, 409);
    assert.equal((await runtime.modelCatalog()).version, input.revision + 2);
  }
});

test('recover UI projection from committed DSH events; ignore failed stream attempts', async t => {
  const { runtime } = harness(t); await runtime.ready();
  const turn = { id: 'recovery-id', user: 'hello', assistant: 'stale partial', status: 'interrupted', error: '服务已重启，此次回复未完成', dshSessionId: runtime.agent.id, dshStartSeq: 0, requestId: 'request-1' };
  runtime.store.addTurn(turn);
  runtime.agent.session.snapshotEvents().push(
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { source: { rpcId: 'request-1' } } },
    { seq: 2, type: 'assistant/attempt', data: { turn: 1, stream: ['failed attempt'] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: 'accepted answer' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  runtime.reconcile();
  assert.equal((await runtime.state()).turns[0].assistant, 'accepted answer');
  assert.equal((await runtime.state()).turns[0].status, 'complete');
});

test('stop before request admission cancels without calling the model', async t => {
  const { runtime, model } = harness(t); await runtime.ready();
  const original = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID);
  const gate = Promise.withResolvers(); model(() => gate.promise);
  const pending = runtime.chat({ id: 'early-stop', text: 'hello' }, () => {}, new AbortController().signal);
  await Promise.resolve();
  assert.equal(runtime.stop('early-stop'), true); gate.resolve({});
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal((await runtime.state()).active, null);
  assert.equal((await runtime.state()).turns.length, 0);
  assert.deepEqual(runtime.store.setting(PROJECTS_MATTERS_SETTING_ID), original);
});

async function pendingChat(t, { timeout = '120', stream = true, earlierTurn = false, awaitingInput = false } = {}) {
  const { runtime, ctx, emit } = harness(t);
  await runtime.ready();
  const model = runtime.model();
  await runtime.saveModel({ revision: model.revision, value: { ...model.value, timeout, stream } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { agent } = runtime, events = agent.session.snapshotEvents(), output = [];
  const id = 'active-reply', entered = Promise.withResolvers(), idle = Promise.withResolvers();
  const record = (type, data = {}) => {
    const event = { seq: events.length, type, data: type === 'user/message' ? data : { turn: 1, ...data } };
    if (['user/message', 'assistant/message', 'tool/result'].includes(type)) event.surfaceOp = 'append';
    events.push(event);
    emit('session/event', agent.session, event);
  };
  const chunk = (chunk, source = agent) => emit('agent/assistant-stream', { agent: source, frame: { type: 'chunk', chunk } });
  ctx.sessionController.prompt = async ({ requestId }) => {
    if (awaitingInput) return;
    if (earlierTurn) {
      record('turn/start', { turn: 0 });
      record('user/message', { source: { kind: 'user', rpcId: 'previous-request' } });
      record('turn/end', { turn: 0, reason: { kind: 'completed' } });
    }
    record('turn/start');
    record('step/start', { step: 1 });
    record('user/message', { source: { kind: 'user', rpcId: requestId } });
  };
  agent.whenIdle = () => { entered.resolve(); return idle.promise; };
  const cancel = agent.cancel = t.mock.fn(() => idle.resolve());
  const controller = new AbortController();
  const done = runtime.chat({ id, text: '检查结果' }, event => output.push(structuredClone(event)), controller.signal);
  await Promise.race([entered.promise, done]);
  assert.equal(runtime.active?.turn.id, id);
  const finish = async () => {
    idle.resolve();
    await done;
    const saved = runtime.store.turn(id);
    assert.equal(runtime.active, null);
    assert.deepEqual(output.at(-1), { type: 'done', turn: saved });
    return saved;
  };
  return { runtime, id, record, chunk, cancel, finish, emit, output, idle, done, controller };
}

test('daily chat watchdog ignores progress before the matching user input arrives', async t => {
  const { record, cancel, finish } = await pendingChat(t, { awaitingInput: true });
  t.mock.timers.tick(90_000);
  record('turn/start');
  record('user/message', { source: { kind: 'user', rpcId: 'previous-request' } });
  record('tool/result');
  record('step/end');
  t.mock.timers.tick(30_000);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal((await finish()).error, '回复超时，已停止');
});

test('daily chat watchdog binds progress to the matching request after an unrelated turn starts first', async t => {
  const { record, cancel, finish } = await pendingChat(t, { earlierTurn: true });
  t.mock.timers.tick(90_000);
  record('tool/call');
  t.mock.timers.tick(90_000);
  assert.equal(cancel.mock.callCount(), 0);
  record('tool/result', { turn: 0 });
  t.mock.timers.tick(30_000);
  assert.equal(cancel.mock.callCount(), 1, 'late progress from the prior turn cannot extend the deadline');
  assert.equal((await finish()).status, 'interrupted');
});

test('daily chat watchdog disarms both deadlines before a slow flush at the outer limit', async t => {
  const { runtime, record, cancel, finish } = await pendingChat(t, { timeout: '1' });
  const flushing = Promise.withResolvers(), saved = Promise.withResolvers();
  runtime.ctx.sessionPersistence.flush = () => { flushing.resolve(); return saved.promise; };
  for (let step = 0; step < 9; step++) {
    t.mock.timers.tick(500);
    record('step/start', { step });
  }
  t.mock.timers.tick(499);
  record('assistant/message', { message: { content: [{ type: 'text', text: '已完成' }] } });
  record('turn/end', { reason: { kind: 'completed' } });
  const done = finish();
  await flushing.promise;
  t.mock.timers.tick(1);
  record('delivery-accepted');
  t.mock.timers.tick(1_000);
  saved.resolve();
  const turn = await done;
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(turn.status, 'complete');
  assert.equal(turn.assistant, '已完成');
});

test('a tool ignoring cancellation cannot hold the HTTP reply open or allow concurrent session reuse', async t => {
  const { runtime, ctx, emit } = harness(t);
  await runtime.ready();
  runtime.config.lifecycleDrainTimeoutMs = 35;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { agent } = runtime, entered = Promise.withResolvers(), idle = Promise.withResolvers();
  const events = agent.session.snapshotEvents();
  ctx.sessionController.prompt = t.mock.fn(async ({ requestId }) => {
    events.push({ seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: requestId } } },
      { seq: 2, type: 'tool/call', data: { turn: 1 } });
  });
  agent.whenIdle = () => { entered.resolve(); return idle.promise; };
  agent.cancel = t.mock.fn();
  const handler = createJarvisHandler({ webServer: { port: 4200 }, connection: { requestRejection: () => undefined } },
    runtime, { csrf: 'fixture' });
  const input = { id: 'blocked-tool', text: '查询进度' };
  const req = { method: 'POST', url: '/jarvis/api/chat',
    headers: { host: '127.0.0.1:4200', 'content-type': 'application/json', 'x-jarvis-csrf': 'fixture' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(input)); } };
  const frames = [];
  const res = Object.assign(new EventEmitter(), {
    writeHead(status) { this.status = status; this.headersSent = true; },
    write(line) { frames.push(JSON.parse(line)); },
    end() { this.ended = true; },
  });
  const http = handler(req, res);
  await Promise.race([entered.promise, http]);
  const active = runtime.active;
  const delta = text => emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text } } });
  try {
    delta('已查询');
    t.mock.timers.tick(120_000);
    assert.equal(agent.cancel.mock.callCount(), 1);
    t.mock.timers.tick(34);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(!res.ended);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(res.ended, true);
    assert.equal(res.status, 200);
    await http;
    const turn = runtime.store.turn(input.id);
    assert.equal(turn.status, 'interrupted');
    assert.equal(turn.error, '回复超时，已停止');
    assert.equal(turn.assistant, '已查询');
    assert.deepEqual(frames.at(-1), { type: 'done', turn });
    const state = await runtime.state();
    assert.equal(state.active, null);
    assert.equal(state.activeSource, null);
    assert.equal(state.instance.canChat, false);
    assert.equal(runtime.gateway.origin(agent), undefined);
    assert.ok((await runtime.capabilityActivity()).busy);
    const send = payload => runtime.chat(payload, () => {}, new AbortController().signal);
    await send(input); // An exact replay reads the terminal result without executing.
    await assert.rejects(send({ ...input, id: 'next-request' }), { status: 409 });
    await assert.rejects(send({ ...input, retry: true }), { status: 409 });
    await assert.rejects(runtime.clear(), { status: 409 });
    assert.equal(ctx.sessionController.prompt.mock.callCount(), 1);
    delta('迟到的内容');
    assert.deepEqual(runtime.store.turn(input.id), turn);
  } finally {
    idle.resolve();
    await http;
    await active?.done;
  }
  assert.deepEqual(frames.map(frame => frame.type), ['start', 'delta', 'done']);
  assert.equal(runtime.active, null);
  assert.ok((await runtime.state()).instance.canChat);
  assert.equal(runtime.store.turn(input.id).status, 'interrupted');
  events.push({ seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '已确认结果' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  runtime.reconcile();
  assert.equal(runtime.store.turn(input.id).assistant, '已确认结果');
  assert.equal(runtime.store.turn(input.id).status, 'interrupted');
  assert.equal(runtime.store.turn(input.id).error, '回复超时，已停止');
  await runtime.chat({ ...input, id: 'next-request' }, () => {}, new AbortController().signal);
  assert.equal(ctx.sessionController.prompt.mock.callCount(), 2);
});

for (const cause of ['stop', 'disconnect']) {
  test(`${cause} bounds the wait for an unresponsive tool without releasing the native session`, async t => {
    const { runtime, id, record, controller, idle, done, output } = await pendingChat(t);
    runtime.config.lifecycleDrainTimeoutMs = 35;
    const active = runtime.active, cancel = runtime.agent.cancel = t.mock.fn();
    try {
      record('tool/call');
      t.mock.timers.tick(60_000);
      if (cause === 'stop') assert.equal(runtime.stop(id), true);
      else controller.abort();
      assert.equal(cancel.mock.callCount(), 1);
      t.mock.timers.tick(34);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(output.at(-1).type, 'start');
      if (cause === 'stop') runtime.stop(id); // Repeating stop must not extend the wait.
      t.mock.timers.tick(1);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(output.at(-1).type, 'done');
      await done;
      const saved = runtime.store.turn(id);
      assert.equal(saved.status, 'stopped');
      assert.equal(saved.error, '已停止生成');
      assert.deepEqual(output.at(-1).turn, saved);
      assert.equal(runtime.active, active);
      assert.equal((await runtime.state()).instance.canChat, false);
      await assert.rejects(runtime.chat({ id: 'next-request', text: '下一条' }, () => {}, new AbortController().signal), { status: 409 });
    } finally {
      idle.resolve();
      await done;
      await active.done;
    }
    assert.equal(runtime.active, null);
    assert.ok((await runtime.state()).instance.canChat);
    assert.deepEqual(output.map(event => event.type), ['start', 'done']);
  });
}

test('failed idle confirmation after a timeout keeps the session fenced until a stop retry and flush succeed', async t => {
  const { runtime, id, idle, done, output } = await pendingChat(t, { timeout: '1' });
  const active = runtime.active, agent = runtime.agent;
  agent.cancel = () => {};
  const flushed = Promise.withResolvers();
  let retried = false;
  runtime.ctx.sessionPersistence.flush = () => flushed.promise;
  try {
    t.mock.timers.tick(1_000);
    t.mock.timers.tick(15_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(output.at(-1).type, 'done');
    await done;
    idle.reject(new Error('idle check failed'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.active, active);
    assert.throws(() => runtime.idle(), { status: 409 });
    agent.whenIdle = async () => {};
    retried = runtime.stop(id);
    assert.equal(retried, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.active, active, 'saving must finish before another request can start');
  } finally {
    agent.whenIdle = async () => {};
    idle.resolve();
    flushed.resolve();
    if (!retried) runtime.stop(id);
  }
  await active.done;
  assert.equal(runtime.active, null);
  assert.deepEqual(output.map(event => event.type), ['start', 'done']);
  assert.equal(runtime.store.turn(id).error, '回复超时，已停止');
});

test('daily chat watchdog times out on inactivity despite unrelated session events and empty stream chunks', async t => {
  const { record, emit, chunk, cancel, finish } = await pendingChat(t);
  t.mock.timers.tick(60_000);
  record('session/title');
  record('step/start', { turn: 2 });
  emit('session/event', {}, { type: 'tool/result', data: { turn: 1 } });
  chunk({ type: 'text-delta', text: '其他回复' }, {});
  chunk({ type: 'reasoning-delta', text: '' });
  t.mock.timers.tick(59_999);
  assert.equal(cancel.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(cancel.mock.callCount(), 1);
  const saved = await finish();
  assert.equal(saved.status, 'interrupted');
  assert.equal(saved.error, '回复超时，已停止');
});

test('daily chat watchdog extends a multi-step reply at every step, tool, delivery, message and streamed delta', async t => {
  const { record, chunk, output, cancel, finish } = await pendingChat(t);
  const message = text => record('assistant/message', { message: { content: [{ type: 'text', text }] } });
  for (const advance of [
    () => message('已检查'),
    () => record('tool/call'),
    () => record('tool/result'),
    () => record('step/end', { step: 1 }),
    () => record('step/start', { step: 2 }),
    () => record('session-log-deepseek/delivery-accepted'),
    () => chunk({ type: 'text-delta', text: '全部完成' }),
    () => message('全部完成'),
  ]) {
    t.mock.timers.tick(67_000);
    assert.equal(cancel.mock.callCount(), 0);
    advance();
  }
  record('turn/end', { reason: { kind: 'completed' } });
  const saved = await finish();
  assert.equal(saved.status, 'complete');
  assert.equal(saved.assistant, '已检查\n\n全部完成');
  assert.deepEqual(output.map(event => event.type), ['start', 'delta', 'done']);
  t.mock.timers.tick(600_000);
  assert.equal(cancel.mock.callCount(), 0);
});

test('daily chat watchdog tracks reasoning and tool argument progress even with streaming display disabled', async t => {
  const { runtime, record, chunk, output, cancel, finish } = await pendingChat(t, { stream: false });
  for (const advance of [
    () => record('delivery-accepted'),
    () => chunk({ type: 'reasoning-delta', text: '思考中' }),
    () => chunk({ type: 'tool-call-delta', argumentsDelta: '{}' }),
    () => record('assistant/delta', { text: '回复' }),
    () => chunk({ type: 'text-delta', text: '回复' }),
  ]) {
    t.mock.timers.tick(67_000);
    advance();
  }
  t.mock.timers.tick(119_999);
  assert.equal(cancel.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(cancel.mock.callCount(), 1);
  record('assistant/message', { interrupted: true, message: { content: [{ type: 'text', text: '回复' }] } });
  record('turn/end', { reason: { kind: 'aborted' } });
  const saved = await finish();
  assert.equal(saved.assistant, '回复');
  assert.equal(saved.error, '回复超时，已停止');
  runtime.reconcile();
  assert.deepEqual(runtime.store.turn(saved.id), saved);
  assert.deepEqual(output.map(event => event.type), ['start', 'done']);
});

for (const [timeout, limit] of [['1', 5_000], ['1200', 3_600_000]]) {
  test(`daily chat watchdog stops continuously active tools at the ${limit} ms outer limit`, async t => {
    const { record, cancel, finish } = await pendingChat(t, { timeout });
    const interval = Number(timeout) * 500;
    for (let elapsed = interval; elapsed < limit; elapsed += interval) {
      t.mock.timers.tick(interval);
      record('tool/call');
      record('tool/result');
    }
    t.mock.timers.tick(interval - 1);
    assert.equal(cancel.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal((await finish()).error, '回复超时，已停止');
  });
}

test('daily chat watchdog preserves manual stop during a slow cancellation', async t => {
  const { runtime, id, cancel, finish } = await pendingChat(t);
  assert.equal(runtime.stop(id), true);
  t.mock.timers.tick(600_000);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal((await finish()).status, 'stopped');
});

for (const [cause, outcome] of [['timeout', 'rejects'], ['timeout', 'starts'], ['stop', 'starts'], ['disconnect', 'starts']]) {
  test(`daily chat watchdog handles ${cause} when a pending prompt ${outcome} after cancellation`, async t => {
    const { runtime, ctx } = harness(t);
    await runtime.ready();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { agent } = runtime, entered = Promise.withResolvers();
    agent.status = 'idle';
    agent.cancel = () => { agent.status = 'idle'; };
    ctx.sessionController.prompt = async (_, signal) => {
      entered.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      if (outcome === 'rejects') signal.throwIfAborted();
      agent.status = 'running';
    };
    const id = 'admission-timeout', controller = new AbortController();
    const done = runtime.chat({ id, text: '检查结果' }, () => {}, controller.signal);
    await entered.promise;
    if (cause === 'stop') runtime.stop(id);
    else if (cause === 'disconnect') controller.abort();
    else t.mock.timers.tick(120_000);
    await done;
    assert.equal(agent.status, 'idle');
    assert.equal(runtime.store.turn(id).status, cause === 'timeout' ? 'interrupted' : 'stopped');
    assert.equal(runtime.store.turn(id).error, cause === 'timeout' ? '回复超时，已停止' : '已停止生成');
  });
}

test('failed model validation on retry preserves the previous partial reply', async t => {
  const { runtime, model } = harness(t); await runtime.ready();
  const old = { id: 'retry-original', user: 'hello', assistant: 'retained text', status: 'failed', attempt: 1 };
  runtime.store.addTurn(old); model(async () => { throw new Error('unavailable'); });
  await assert.rejects(runtime.chat({ id: old.id, retry: true }, () => {}, new AbortController().signal), /配置可用模型/);
  assert.deepEqual((await runtime.state()).turns[0], old);
});

test('chat pins the original acceptance candidates before yielding, including on a failed turn retry', async t => {
  const { runtime, ctx } = harness(t);
  await runtime.ready();
  const { store, agent } = runtime;
  const { conversationId } = store.sessionBinding();
  const setting = () => store.setting(PROJECTS_MATTERS_SETTING_ID);
  const matters = ['m-first', 'm-second'].map(id => ({
    id, title: id, conversationId, status: 'attention', actionType: 'accept',
  }));
  store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, { projects: [], matters, trash: [] });
  const outcomes = [];
  ctx.sessionController.prompt = async ({ requestId }) => {
    const events = agent.session.snapshotEvents(), turn = outcomes.length + 1;
    events.push({ seq: events.length, type: 'turn/start', data: { turn } },
      { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: requestId } } });
    const result = await runtime.executeProjectToolForAgent(agent, projectWriteToolName,
      { op: 'mark_done', id: 'm-first' }, { agent }).then(() => 'done', error => error.status);
    outcomes.push(result);
    events.push({ seq: events.length, type: 'turn/end', data: { turn, reason: { kind: result === 'done' ? 'completed' : 'error' } } });
  };
  const chat = input => runtime.chat(input, () => {}, new AbortController().signal);
  const id = 'sample-acceptance';
  const pending = chat({ id, text: '验收通过' });
  // Change the second matter before even the first await in chat resumes.
  await mutateMatter(store, { revision: setting().revision, action: 'update', id: 'm-second', status: 'active' });
  await pending;
  assert.deepEqual(outcomes, [403]);
  assert.equal(store.turn(id).status, 'failed');
  const initial = setting().value.turnEndScopes;
  assert.deepEqual(initial.map(scope => scope.turnId), [id]);
  await chat({ id, retry: true });
  assert.deepEqual(outcomes, [403, 403]);
  assert.deepEqual(setting().value.turnEndScopes, initial);
  assert.equal(getMatterById(store, 'm-first').matter.status, 'attention');
  assert.equal(getMatterById(store, 'm-second').matter.status, 'active');
  await chat({ id: 'sample-fresh-acceptance', text: '验收通过' });
  assert.deepEqual(outcomes, [403, 403, 'done']);
  assert.equal(getMatterById(store, 'm-first').matter.status, 'done');
});

async function organizationChat(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'jarvis-org-chat-'));
  const native = controlledNativeFactory(() => assert.fail('inspecting settings must not schedule work'));
  const system = new SystemControl({}, { rootDir, defaultModel: { provider: 'sample', model: 'sample-model' },
    managerOptions: { nativeFactory: native.factory } });
  t.after(async () => { await system.close(); rmSync(rootDir, { recursive: true, force: true }); assert.deepEqual(native.errors, []); });
  const initial = await system.get({ view: 'topology' });
  const target = { id: 'sample', kind: 'instance', parent: 'root', name: '测试组' };
  const saved = await system.save({ revision: initial.revision, nodes: [...initial.nodes, target] });
  const { runtime, ctx } = harness(t, { getSystem: () => system });
  await runtime.ready();
  const chat = async (input, args, { reason = 'completed', text, tool = 'jarvis_org_manage' } = {}) => {
    let result, error;
    ctx.sessionController.prompt = async ({ requestId }, signal) => {
      const { agent } = runtime, events = agent.session.snapshotEvents(), turn = events.length + 1;
      events.push({ seq: events.length, type: 'turn/start', data: { turn } },
        { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: requestId } } });
      try { result = await runtime.executeOrgToolForAgent(agent, tool, args, { agent, signal }); }
      catch (caught) { error = caught; }
      const reply = text ?? result?.impact ?? '已核对';
      events.push({ seq: events.length, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: reply }] } } },
        { seq: events.length + 1, type: 'turn/end', data: { turn, reason: { kind: reason } } });
    };
    await runtime.chat(input, () => {}, new AbortController().signal);
    if (error) throw error;
    return result;
  };
  const remove = { action: 'delete', instanceId: target.id };
  const confirm = issued => ({ ...remove, confirmationToken: issued.confirmationToken, confirmName: target.name });
  const inspectRoot = () => chat({ id: 'inspect-root-detail', text: '核对集团设置' },
    { action: 'detail', instanceId: 'root' }, { tool: 'jarvis_org_inspect' });
  return { runtime, system, saved, chat, remove, confirm, inspectRoot };
}

test('organization delete binds to the original attempt and expires on clear even when the conversation ID is reused', async t => {
  const { runtime, system, saved, chat, remove, confirm } = await organizationChat(t);
  const id = 'sample-delete';
  const issued = await chat({ id, text: '删除测试组' }, remove, { reason: 'error', text: '' });
  assert.equal(issued.status, 'confirmation_required');
  assert.equal(runtime.store.turn(id).status, 'failed');
  await assert.rejects(chat({ id, retry: true }, confirm(issued)), { status: 403, message: /重新生成回复/ });
  assert.equal(runtime.store.turn(id).status, 'complete');
  assert.equal(runtime.store.turn(id).attempt, 2);
  const next = await chat({ id: 'sample-delete-again', text: '确认删除测试组' }, confirm(issued));
  assert.equal(next.status, 'confirmation_required', 'a successful retry cannot revive a failed attempt’s token');
  assert.notEqual(issued.confirmationToken, next.confirmationToken);
  assert.equal(system.revision, saved.revision);
  const original = runtime.store.sessionBinding();
  await runtime.clear();
  const current = runtime.store.sessionBinding();
  assert.equal(current.conversationId, original.conversationId);
  assert.notEqual(current.dshSessionId, original.dshSessionId);
  assert.equal(current.generation, original.generation + 1);
  const fresh = await chat({ id: 'sample-delete-other', text: '删除测试组' }, confirm(next));
  assert.equal(fresh.status, 'confirmation_required', 'a new conversation cannot reuse the prior confirmation');
  assert.notEqual(fresh.confirmationToken, next.confirmationToken);
  assert.equal(system.revision, saved.revision);
  const deleted = await chat({ id: 'sample-delete-confirm', text: '确认删除测试组' }, confirm(fresh));
  assert.equal(deleted.status, 'deleted');
  assert.equal(system.revision, saved.revision + 1);
  assert.deepEqual((await system.get({ view: 'topology' })).nodes.map(node => node.id), ['root']);
});

test('organization delete requires a completed issuing turn with visible output in the original store', async t => {
  const { runtime, system, saved, chat, remove, confirm } = await organizationChat(t);
  for (const [reason, status, text] of [['error', 'failed', '正在说明删除影响'], ['aborted', 'stopped', '已停止'], ['completed', 'complete', '  \n ']]) {
    const id = 'delete-' + reason;
    const issued = await chat({ id, text: '删除测试组' }, remove, { reason, text });
    assert.equal(issued.status, 'confirmation_required');
    const turn = runtime.store.turn(id);
    assert.equal(turn.status, status);
    assert.equal(Boolean(turn.assistant.trim()), status !== 'complete');
    const next = await chat({ id: id + '-confirm', text: '确认删除测试组' }, confirm(issued));
    assert.equal(next.status, 'confirmation_required');
    assert.notEqual(next.confirmationToken, issued.confirmationToken);
    assert.equal(system.revision, saved.revision);
  }
});

for (const [kind, text] of [
  ['actions', '```jarvis-actions\n{"actions":[]}\n```'],
  ['matter', '```jarvis-matter\n{}\n```'],
  ['mixed', '  \n```jarvis-matter\n{}\n```\n> ~~~ jarvis-actions\n> {}\n> ~~~\n'],
  ['unfinished actions', '- ```jarvis-actions\n{}'],
  ['incomplete action prefix', '```jarvis-act'],
  ['incomplete quoted matter prefix', '> - ~~~ Jarvis-MAT'],
  ['zero-width format marks', '\u200B\u200C\u200D\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2060\u206F\uFEFF'],
  ['actions with format marks', '\u2060\n```jarvis-actions\n{}\n```\n\u200B'],
  ['nested delimiters', '```jarvis-actions\n- ```\n> ```\n{}\n```'],
  ['malformed closer with a zero-width suffix', '```jarvis-actions\n{"actions":[]}\n```\u200B\n请确认本次操作'],
  ['malformed closer with a quoted format mark', '> - ~~~~ jarvis-actions\r\n> {}\r\n> ~~~~\u2060\r\n请确认本次操作'],
  ['malformed closer with a zero-width prefix', '```jarvis-actions\n{}\n\u200B```\n请确认本次操作'],
  ['horizontal rules and format marks', '---\n\u2060\n* * *\n___\n==='],
  ['horizontal rule before an unfinished action', '---\n```jarvis-act'],
  ['quoted horizontal rules around an action', '> ---\n> ```jarvis-actions\n> {}\n> ```\n> ***'],
]) test('organization delete rejects a completed reply containing only private ' + kind, async t => {
  const { runtime, system, saved, chat, remove, confirm } = await organizationChat(t);
  const id = 'delete-hidden';
  const issued = await chat({ id, text: '删除测试组' }, remove, { text });
  assert.equal(issued.status, 'confirmation_required');
  assert.equal(runtime.store.turn(id).status, 'complete');
  if (kind === 'actions') assert.equal(runtime.store.turn(id).assistant, text);
  const next = await chat({ id: 'delete-hidden-confirm', text: '确认删除测试组' }, confirm(issued));
  assert.equal(next.status, 'confirmation_required');
  assert.notEqual(next.confirmationToken, issued.confirmationToken);
  assert.equal(system.revision, saved.revision);
});

test('organization delete counts a visible explanation only after the actual matching closer', async t => {
  const { system, saved, chat, remove, confirm } = await organizationChat(t);
  const text = '> - ~~~~ jarvis-actions\n> {}\n> ~~~~\u200B\n隐藏内容\n> ~~~~~\n---\n\u200B删除后会保留业务文件。';
  const issued = await chat({ id: 'delete-visible', text: '删除测试组' }, remove, { text });
  assert.equal(issued.status, 'confirmation_required');
  assert.equal((await chat({ id: 'delete-visible-confirm', text: '确认删除测试组' }, confirm(issued))).status, 'deleted');
  assert.equal(system.revision, saved.revision + 1);
});

test('organization delete rejects an old token after an intervening user message and accepts only a fresh cycle', async t => {
  const { runtime, system, saved, chat, remove, confirm } = await organizationChat(t);
  const issued = await chat({ id: 'delete-request', text: '删除测试组' }, remove);
  assert.equal(runtime.store.turn('delete-request').assistant, issued.impact);
  await chat({ id: 'delete-decline', text: '别删了，看看当前组织。' }, { action: 'overview' }, { tool: 'jarvis_org_inspect' });
  const renewed = await chat({ id: 'delete-later', text: '改为删除测试组' }, confirm(issued));
  assert.equal(renewed.status, 'confirmation_required');
  assert.notEqual(renewed.confirmationToken, issued.confirmationToken);
  assert.equal(system.revision, saved.revision);
  assert.equal((await chat({ id: 'delete-now', text: '确认删除测试组' }, confirm(renewed))).status, 'deleted');
});

test('a gateway notification does not interrupt two adjacent user turns with a visible deletion warning', async t => {
  const { runtime, system, saved, chat, remove, confirm } = await organizationChat(t);
  const text = '删除后会保留业务文件。\n```jarvis-actions\n{"actions":[]}\n```';
  const issued = await chat({ id: 'delete-request', text: '删除测试组' }, remove, { text });
  assert.equal(issued.status, 'confirmation_required');
  runtime.store.notification({ id: 'notification:sample', conversationId: runtime.store.sessionBinding().conversationId,
    source: 'gateway', role: 'assistant', status: 'complete', assistant: '事项有进展。' });
  const result = await chat({ id: 'delete-confirm', text: '确认删除测试组' }, confirm(issued));
  assert.equal(result.status, 'deleted');
  assert.equal(system.revision, saved.revision + 1);
});

test('organization rename persists the validated root name in daily settings, the header, prompts and the real topology', async t => {
  const { runtime, system, chat, inspectRoot } = await organizationChat(t);
  const seen = await inspectRoot();
  const rename = (brainName, revision, assistantRevision) => ({ action: 'update_info', instanceId: 'root', revision, assistantRevision, changes: { brainName } });
  const original = runtime.store.setting('basic');
  assert.equal(seen.assistantRevision, original.revision);
  const result = await chat({ id: 'rename-root', text: '将集团助手改名为核对助手' }, rename(' 核对助手 ', seen.systemRevision, seen.assistantRevision));
  assert.equal(result.status, 'saved');
  const basic = { revision: original.revision + 1, value: { assistantName: '核对助手' } };
  assert.deepEqual(runtime.store.setting('basic'), basic);
  assert.deepEqual((await runtime.state()).basic, basic);
  assert.match(runtime.promptSettings.snapshot().effectiveText, /助手显示名称："核对助手"/);
  const graph = await chat({ id: 'inspect-root', text: '查看组织架构' }, { action: 'overview' }, { tool: 'jarvis_org_inspect' });
  assert.equal(graph.nodes.find(node => node.id === 'root').brainName, '核对助手');
  assert.equal((await system.get({ view: 'topology' })).nodes.find(node => node.id === 'root').brainName, '核对助手');
  await assert.rejects(chat({ id: 'invalid-root', text: '修改集团助手名称' }, rename('核对\n助手', graph.revision, basic.revision)), /助手名称/);
  assert.equal(system.revision, graph.revision);
  assert.deepEqual(runtime.store.setting('basic'), basic);
});

for (const withConcurrency of [false, true]) test('a newer panel name wins a concurrent daily rename and the saved topology stays in sync' +
  (withConcurrency ? ' with unapplied concurrency explicitly reported' : ''), async t => {
  const { runtime, system, chat, inspectRoot } = await organizationChat(t);
  const seen = await inspectRoot();
  const basic = runtime.store.setting('basic');
  let winner;
  if (withConcurrency) {
    // Make the real daily compare-and-save fail after its final pre-check.
    const saveBasic = runtime.saveBasic.bind(runtime);
    t.mock.method(runtime, 'saveBasic', input => {
      winner = saveBasic({ revision: basic.revision, value: { assistantName: '新名称' } });
      return saveBasic(input);
    });
  } else {
    const save = system.save.bind(system);
    t.mock.method(system, 'save', async input => {
      const result = await save(input);
      if (!winner) winner = runtime.saveBasic({ revision: basic.revision, value: { assistantName: '新名称' } });
      return result;
    });
  }
  const result = await chat({ id: 'rename-race', text: '更改集团助手名称' },
    { action: 'update_info', instanceId: 'root', revision: seen.systemRevision, assistantRevision: seen.assistantRevision,
      ...(withConcurrency && { settingsRevision: seen.settingsRevision }),
      changes: { brainName: '旧名称', ...(withConcurrency && { concurrency: seen.settings.executor.value.maxWorkers === 1 ? 2 : 1 }) } });
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 409);
  if (withConcurrency) {
    assert.deepEqual(result.unapplied, ['concurrency']);
    const { body } = await system.management('root', { path: 'settings', method: 'GET' });
    assert.equal(body.blocks.executor.revision, seen.settings.executor.revision);
    assert.equal(body.blocks.executor.value.maxWorkers, seen.settings.executor.value.maxWorkers);
  }
  assert.deepEqual(runtime.store.setting('basic'), winner);
  const root = (await system.get({ view: 'topology' })).nodes.find(node => node.id === 'root');
  assert.equal(root.brainName, '新名称');
  assert.equal(root.brainName, winner.value.assistantName);
  assert.match(runtime.promptSettings.snapshot().effectiveText, /助手显示名称："新名称"/);
});

test('stopping a chat during daily prompt preparation cancels the real organization save before it writes', async t => {
  const { runtime, chat, inspectRoot } = await organizationChat(t);
  const original = runtime.store.setting('dsh-prompts');
  const seen = await inspectRoot();
  assert.equal(seen.rootPromptRevision, original.revision);
  const id = 'cancel-prompt', text = '新的日常工作要求';
  const prepare = runtime.promptSettings.prepare.bind(runtime.promptSettings);
  let stopped = false;
  t.mock.method(runtime.promptSettings, 'prepare', async (snapshot, ...args) => {
    const prepared = await prepare(snapshot, ...args);
    if (snapshot.text === text) stopped = runtime.stop(id);
    return prepared;
  });
  await assert.rejects(chat({ id, text: '修改集团日常提示词' },
    { action: 'update_prompts', scope: 'root_jarvis', instanceId: 'root', baseRevision: seen.rootPromptRevision, text }), { name: 'AbortError' });
  assert.equal(stopped, true);
  assert.equal(runtime.store.turn(id).status, 'stopped');
  assert.deepEqual(runtime.store.setting('dsh-prompts'), original);
});

test('daily chat pins its conversation and replays persisted sends or regeneration attempts without reentering DSH', async t => {
  const { runtime, ctx } = harness(t); await runtime.ready();
  const savedBinding = runtime.store.sessionBinding();
  const binding = { conversationId: savedBinding.conversationId, generation: savedBinding.generation };
  const entered = Promise.withResolvers(), released = Promise.withResolvers();
  let prompts = 0;
  ctx.sessionController.prompt = async () => { prompts++; entered.resolve(); await released.promise; };
  const original = { id: 'dedupe-daily-0001', text: '交给后台的原始要求', submissionId: 'dedupe-send-0001', binding };
  const events = [], pending = runtime.chat(original, event => events.push(structuredClone(event)), new AbortController().signal);
  await entered.promise;
  assert.equal(events[0].type, 'start');
  assert.deepEqual(runtime.store.turn(original.id), events[0].turn, 'start follows a durable row');
  const duplicate = [];
  await runtime.chat(original, event => duplicate.push(event), new AbortController().signal);
  assert.equal(duplicate[0].type, 'done'); assert.equal(duplicate[0].turn.status, 'streaming');
  assert.equal(prompts, 1);
  await assert.rejects(runtime.chat({ ...original, text: '同 ID 下的另一条要求' }, () => {}, new AbortController().signal), { status: 409 });
  await assert.rejects(runtime.chat({ ...original, selectedWorkRef: 'different-work' }, () => {}, new AbortController().signal), { status: 409 });
  released.resolve(); await pending;
  for (const submissionId of ['dedupe-retry-0001', 'dedupe-retry-0002']) {
    const input = { id: original.id, retry: true, submissionId, binding };
    await runtime.chat(input, () => {}, new AbortController().signal);
    const attempt = runtime.store.turn(original.id).attempt;
    await runtime.chat(input, () => {}, new AbortController().signal);
    assert.equal(runtime.store.turn(original.id).attempt, attempt);
  }
  assert.equal(prompts, 3);
  await runtime.chat({ id: original.id, retry: true, submissionId: 'dedupe-retry-0001', binding }, () => {}, new AbortController().signal);
  assert.equal(prompts, 3, 'an older accepted attempt remains deduplicated after newer attempts');
  await runtime.clear();
  await assert.rejects(runtime.chat(original, () => {}, new AbortController().signal), { status: 409 });
  assert.equal(runtime.store.turns().length, 0);
  assert.equal(prompts, 3);
});

test('clear guards concurrent operations until its replacement DSH session exists', async t => {
  const { runtime, ctx } = harness(t); await runtime.ready();
  const resolveAgent = ctx.sessionController.resolveAgent;
  const gate = Promise.withResolvers();
  ctx.sessionController.resolveAgent = async id => { await gate.promise; return resolveAgent(id); };
  const clearing = runtime.clear();
  await assert.rejects(runtime.chat({ id: 'concurrent', text: 'hello' }, () => {}, new AbortController().signal), /等待当前操作/);
  await assert.rejects(runtime.clear(), /等待当前操作/);
  gate.resolve(); await clearing;
  assert.equal((await runtime.state()).turns.length, 0);
});

test('DSH config rejects unsupported parameters and invalid limits', () => {
  const valid = { ...defaults, endpoint: 'fixture', model: 'fixture' };
  assert.deepEqual(parseDshModel(valid), valid);
  for (const value of [{ ...valid, topP: '.8' }, { ...valid, timeout: '0' }, { ...valid, temperature: 'NaN' }, { ...valid, maxTokens: '1.5' }]) assert.throws(() => parseDshModel(value));
});

test('model switching preserves parameters, rejects stale saves and refuses changes during a reply or discovery', async t => {
  const { runtime, model } = harness(t); await runtime.ready();
  const requested = [];
  model(async value => { requested.push(value); if (value.reasoningEffort === 'medium') throw new Error('unsupported'); });
  const original = runtime.model();
  const value = { ...original.value, reasoning: 'max', maxTokens: '2000' };
  const saved = await runtime.saveModel({ revision: original.revision, value });
  assert.equal(requested.at(-1).reasoningEffort, 'max'); assert.equal(requested.at(-1).maxTokens, 2000);
  await assert.rejects(runtime.saveModel({ revision: original.revision, value }), { status: 409 });
  await assert.rejects(runtime.saveModel({ revision: saved.revision, value: { ...value, reasoning: 'medium' } }), /推理强度不可用/);
  assert.equal(runtime.model().value.reasoning, 'max');
  runtime.active = { turn: { id: 'active' } };
  await assert.rejects(runtime.saveModel({ revision: saved.revision, value }), /等待当前操作/);
  await assert.rejects(runtime.refreshModels(), /等待当前操作/);
  runtime.active = null;
  const gate = Promise.withResolvers(); runtime.modelDiscovery.refresh = () => gate.promise;
  const refreshing = runtime.refreshModels();
  await assert.rejects(runtime.saveModel({ revision: saved.revision, value }), /等待当前操作/);
  await assert.rejects(runtime.chat({ id: 'discovery-lock', text: 'hello' }, () => {}, new AbortController().signal), /等待当前操作/);
  gate.reject(new Error('unreachable')); await assert.rejects(refreshing, /unreachable/);
  assert.equal(runtime.changing, false);
  assert.deepEqual(runtime.model(), saved);
});

test('show a specific, safe foreground provider failure during send and reconciliation', async t => {
  const { runtime, ctx } = harness(t);
  await runtime.ready();
  let n = 0;
  for (const [code, message, expected] of [
    ['MALFORMED_RESPONSE', 'DeepSeek Messages SSE event type mismatch', /DeepSeek.*类型不匹配/],
    ['MALFORMED_RESPONSE', 'private body', /数据格式异常/],
    ['QUOTA', 'private body', /额度不足/],
    ['AUTH', 'private body', /身份验证/],
    ['RATE_LIMIT', 'private body', /已限流/],
    ['OTHER', 'private body', /模型或工具执行失败/],
  ]) {
    const turn = ++n;
    ctx.sessionController.prompt = async ({ requestId }) => {
      const events = runtime.agent.session.snapshotEvents();
      const seq = events.length + 1;
      events.push({ seq, type: 'turn/start', data: { turn } },
        { seq: seq + 1, type: 'user/message', data: { source: { rpcId: requestId } } },
        { seq: seq + 2, type: 'turn/end', data: { turn, reason: { kind: 'error', error: { code, message } } } });
    };
    const id = 'failure-' + n;
    const stream = [];
    await runtime.chat({ id, text: 'test' }, e => stream.push(structuredClone(e)), new AbortController().signal);
    const saved = runtime.store.turn(id);
    assert.equal(saved.status, 'failed');
    assert.match(saved.error, expected);
    assert.doesNotMatch(saved.error, /private body/);
    assert.equal(stream.at(-1).turn.error, saved.error);
    runtime.store.updateTurn({ ...saved, status: 'interrupted', error: '服务已重启，此次回复未完成' });
    runtime.reconcile();
    assert.equal(runtime.store.turn(id).error, saved.error);
  }
});

function statePoll(runtime) {
  const handler = createJarvisHandler({ webServer: { port: 4200 }, connection: { requestRejection: () => undefined } },
    runtime, { csrf: 'fixture' });
  return async previous => {
    const req = { method: 'GET', url: '/jarvis/api/state', headers: { host: '127.0.0.1:4200', 'if-none-match': previous } };
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } };
    await handler(req, res);
    assert.equal(res.headers['Cache-Control'], 'private, no-store');
    if (res.status === 304) {
      assert.equal(res.body, undefined);
      if (previous === '*') assert.match(res.headers.ETag, /^W\/"[0-9a-f]{64}"$/);
      else assert.equal(res.headers.ETag, previous);
    } else assert.equal(res.status, 200);
    return { status: res.status, tag: res.headers.ETag, state: res.body && JSON.parse(res.body) };
  };
}

async function changedState(poll, previous) {
  const next = await poll(previous);
  assert.equal(next.status, 200);
  assert.match(next.tag, /^W\/"[0-9a-f]{64}"$/);
  assert.notEqual(next.tag, previous);
  assert.equal((await poll(next.tag)).status, 304);
  return next;
}

test('conditional state skips the complete turn, model, question and delivery reads and detects same-cursor edits', async t => {
  const { runtime } = harness(t);
  await runtime.ready();
  const { store, gateway } = runtime, poll = statePoll(runtime);
  const turn = { id: 'edited-turn', assistant: 'first', status: 'streaming' };
  store.addTurn(turn);
  const reads = [[runtime, 'state'], [store, 'turnSnapshot'], [runtime.modelDiscovery, 'catalog'], [gateway, 'viewTurns'],
    [gateway, 'currentQuestions'], [gateway, 'pending'], [gateway, 'notificationStatus']].map(([target, name]) => t.mock.method(target, name));
  const first = await changedState(poll);
  for (let i = 0; i < 5; i++) assert.equal((await poll(first.tag)).status, 304);
  assert.deepEqual(reads.map(read => read.mock.callCount()), reads.map(() => 1));
  store.updateTurn({ ...turn, assistant: 'other' });
  const second = await changedState(poll, first.tag);
  assert.equal(second.state.notificationCursor, first.state.notificationCursor);
  assert.equal(second.state.turns[0].assistant, 'other');
  const writer = new DatabaseSync(runtime.config.dataFile);
  try {
    writer.prepare('UPDATE turns SET value=? WHERE id=?').run(JSON.stringify({ ...turn, assistant: 'external' }), turn.id);
  } finally { writer.close(); }
  const third = await changedState(poll, second.tag);
  assert.equal(third.state.notificationCursor, first.state.notificationCursor);
  assert.equal(third.state.turns[0].assistant, 'external');
  store.db.exec('BEGIN');
  try {
    const pending = await poll(third.tag);
    assert.equal(pending.status, 200);
    assert.equal(pending.tag, undefined);
    store.updateTurn({ ...turn, assistant: 'uncommitted' });
    assert.equal((await poll(third.tag)).tag, undefined);
  } finally { store.db.exec('ROLLBACK'); }
  const committed = await changedState(poll, third.tag);
  assert.equal(committed.state.turns[0].assistant, 'external');
  await runtime.clear();
  const cleared = await changedState(poll, committed.tag);
  assert.equal(cleared.state.binding.generation, first.state.binding.generation + 1);
  assert.deepEqual(cleared.state.turns, []);
});

test('conditional state never lends a later database revision to a previous turn snapshot', async t => {
  const { runtime } = harness(t);
  await runtime.ready();
  const poll = statePoll(runtime), { store } = runtime;
  const turn = { id: 'racing-edit', assistant: 'before' };
  store.addTurn(turn);
  const snapshot = store.turnSnapshot.bind(store);
  t.mock.method(store, 'turnSnapshot', () => {
    const value = snapshot();
    store.updateTurn({ ...turn, assistant: 'after' });
    return value;
  }, { times: 1 });
  const stale = await poll();
  assert.equal(stale.state.turns[0].assistant, 'before');
  assert.equal(stale.tag, undefined);
  const fresh = await changedState(poll);
  assert.equal(fresh.state.turns[0].assistant, 'after');
  t.mock.method(store, 'stateVersion', () => null);
  const uncertain = await poll(fresh.tag);
  assert.equal(uncertain.status, 200);
  assert.equal(uncertain.tag, undefined);
});

test('conditional state tracks active replies, unflushed stream chunks and same-length replacements', async t => {
  const { runtime, ctx } = harness(t);
  await runtime.ready();
  const poll = statePoll(runtime), first = await changedState(poll);
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const agent = runtime.agent, subscribe = agent.ctx.on;
  let stream;
  t.mock.method(agent.ctx, 'on', (name, listener) => {
    if (name === 'agent/assistant-stream') stream = frame => listener({ agent, frame });
    return subscribe(name, listener);
  });
  ctx.sessionController.prompt = async ({ requestId }) => {
    agent.session.snapshotEvents().push({ seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: requestId } } });
    entered.resolve();
    await finish.promise;
  };
  const chat = runtime.chat({ id: 'active-stream', text: 'hello' }, () => {}, new AbortController().signal);
  let replaced;
  try {
    await Promise.race([entered.promise, chat]);
    const running = await changedState(poll, first.tag);
    assert.equal(running.state.activeSource, 'user');
    assert.equal(running.state.active, 'active-stream');
    t.mock.method(Date, 'now', () => 10_000);
    const chunk = text => stream({ type: 'chunk', chunk: { type: 'text-delta', text } });
    chunk('a');
    const saved = await changedState(poll, running.tag);
    assert.equal(saved.state.turns[0].assistant, 'a');
    const version = runtime.store.stateVersion();
    chunk('b');
    const unsaved = await changedState(poll, saved.tag);
    agent.session.snapshotEvents().push({ seq: 2, type: 'assistant/message', data: { turn: 1,
      message: { content: [{ type: 'text', text: 'cd' }] } } });
    stream({ type: 'end' });
    replaced = await changedState(poll, unsaved.tag);
    assert.equal(runtime.store.stateVersion(), version);
    assert.equal(runtime.active.turn.assistant, 'cd');
    agent.session.snapshotEvents().push({ seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  } finally { finish.resolve(); await chat; }
  const completed = await changedState(poll, replaced.tag);
  assert.equal(completed.state.active, null);
  assert.equal(completed.state.turns[0].assistant, 'cd');
});

test('conditional state follows model invalidation, expiry, overlays, provider identity and tool refresh', async t => {
  const { runtime, ctx, emit } = harness(t);
  let now = 0, calls = 0;
  t.mock.method(performance, 'now', () => now);
  ctx.sessionController.modelCatalog = () => ({ groups: [{ id: 'fixture', models: [{ id: 'one',
    reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'low' } }] }], version: ++calls });
  await runtime.ready();
  const poll = statePoll(runtime);
  const first = await changedState(poll);
  assert.equal(first.state.models.version, 1);
  runtime.modelDiscovery.route = { provider: 'fixture' };
  runtime.modelDiscovery.defaults.one = 'high';
  const overlay = await changedState(poll, first.tag);
  assert.equal(overlay.state.models.groups[0].models[0].reasoning.defaultEffort, 'high');
  runtime.refreshToolCatalog();
  const tools = await changedState(poll, overlay.tag);
  assert.equal(calls, 1);
  emit('llm/models-updated');
  const updated = await changedState(poll, tools.tag);
  assert.equal(updated.state.models.version, 2);
  now = 15_000;
  const expired = await changedState(poll, updated.tag);
  assert.equal(expired.state.models.version, 3);
  ctx.sessionController = { ...ctx.sessionController };
  const replaced = await changedState(poll, expired.tag);
  assert.equal(replaced.state.models.version, 4);
  ctx.sessionController = { ...ctx.sessionController, modelCatalog: () => ({ groups: [], failures: ['unavailable'] }) };
  for (let i = 0; i < 2; i++) {
    const partial = await poll(replaced.tag);
    assert.equal(partial.status, 200);
    assert.equal(partial.tag, undefined);
    assert.deepEqual(partial.state.models.failures, ['unavailable']);
  }
});

test('conditional state cannot tag a late model response with a newer catalog', async t => {
  const { runtime, ctx, emit } = harness(t);
  await runtime.ready();
  const poll = statePoll(runtime), first = await changedState(poll);
  const delayed = Promise.withResolvers(), started = Promise.withResolvers();
  ctx.sessionController.modelCatalog = () => { started.resolve(); return delayed.promise; };
  emit('llm/models-updated');
  const pending = poll(first.tag);
  await started.promise;
  ctx.sessionController.modelCatalog = () => ({ groups: [], version: 'new' });
  emit('llm/models-updated');
  const current = await changedState(poll, first.tag);
  delayed.resolve({ groups: [], version: 'old' });
  const late = await pending;
  assert.equal(late.status, 200);
  assert.equal(late.tag, undefined);
  assert.equal(late.state.models.version, 'new');
  assert.equal((await poll(current.tag)).status, 304);
});

test('a wildcard validates the freshly published catalog after expiry and still skips a warm rebuild', async t => {
  const { runtime, ctx } = harness(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const provider = t.mock.method(ctx.sessionController, 'modelCatalog');
  await runtime.ready();
  const poll = statePoll(runtime), first = await changedState(poll);
  const build = t.mock.method(runtime, 'state');
  now = 15_000;
  const renewed = await poll('*');
  assert.equal(renewed.status, 304);
  assert.notEqual(renewed.tag, first.tag);
  assert.equal((await poll(renewed.tag)).status, 304);
  assert.equal(build.mock.callCount(), 1);
  assert.equal(provider.mock.callCount(), 2);
  t.mock.method(runtime.store, 'stateVersion', () => null, { times: 1 });
  const uncertain = await poll('*');
  assert.equal(uncertain.status, 200);
  assert.equal(uncertain.tag, undefined);
});

test('desktop state versions include default-only changes and never suppress a due refresh', async t => {
  const { runtime, ctx } = harness(t);
  let now = 0, selection = 'first';
  const desktop = new DesktopModels(ctx, { now: () => now, locate: async () => ({ origin: 'http://127.0.0.1', generation: 'test' }) });
  runtime.modelDiscovery = runtime.desktopModels = desktop;
  const fetchCatalog = t.mock.method(globalThis, 'fetch', async () => Response.json({
    catalog: { groups: [], default: { provider: 'test', model: selection } },
  }));
  await runtime.ready();
  const poll = statePoll(runtime), first = await changedState(poll);
  assert.equal(first.state.models.default.model, 'first');
  assert.equal(fetchCatalog.mock.callCount(), 1);
  selection = 'second';
  await desktop.refresh(true);
  const next = await changedState(poll, first.tag);
  assert.equal(next.state.models.default.model, 'second');
  const gate = Promise.withResolvers();
  desktop.locate = () => gate.promise;
  now += 5000;
  const waiting = await poll(next.tag);
  assert.equal(waiting.status, 200);
  assert.equal(waiting.tag, undefined);
  assert.ok(desktop.refreshing);
  gate.reject(new Error('unavailable'));
  await desktop.refreshing;
  const offline = await poll(next.tag);
  assert.equal(offline.status, 200);
  assert.equal(offline.state.models.available, false);
  assert.equal(offline.tag, undefined);
});

test('conditional state follows the managed lifecycle, capability holds, recovery and uncertain owner reads', async t => {
  const { runtime } = harness(t);
  await runtime.ready();
  let instance = { phase: 'stopped', generation: 0 };
  runtime.bindLifecycle({ runtimeId: 'fixture', state: () => {
    if (!instance) throw new Error('unavailable');
    return instance;
  } });
  const poll = statePoll(runtime), stopped = await changedState(poll);
  instance = { phase: 'starting', generation: 1 };
  const starting = await changedState(poll, stopped.tag);
  assert.equal(starting.state.instance.generation, 1);
  instance.phase = 'running';
  runtime.resumeInstance({ runtimeId: 'fixture', generation: 1, isCurrent: () => true });
  const running = await changedState(poll, starting.tag);
  assert.equal(running.state.instance.canChat, true);
  runtime.setCapabilityHold({ frozen: true });
  const held = await changedState(poll, running.tag);
  assert.equal(held.state.instance.canChat, false);
  instance = { phase: 'failed', generation: 1, cleanupPending: true, canRetryRecovery: true, recoveryId: 'retry' };
  const failed = await changedState(poll, held.tag);
  assert.equal(failed.state.instance.recoveryId, 'retry');
  instance = null;
  const unknown = await poll(failed.tag);
  assert.equal(unknown.status, 200);
  assert.equal(unknown.state.instance.canChat, false);
  assert.equal(unknown.tag, undefined);
});

test('conditional state detects in-place provider updates without a model event or a new SQLite row', async t => {
  const { runtime, ctx } = harness(t);
  const catalog = { groups: [{ id: 'sample', models: [{ id: 'one', name: 'First' }] }] };
  ctx.sessionController.modelCatalog = () => catalog;
  await runtime.ready();
  const poll = statePoll(runtime), first = await changedState(poll);
  catalog.groups[0].models[0].name = 'Other';
  const second = await changedState(poll, first.tag);
  assert.equal(second.state.models.groups[0].models[0].name, 'Other');
});

test('conditional state isolates shared reasoning defaults and validates the transformed catalog', async t => {
  const { runtime, ctx } = harness(t);
  const reasoning = { efforts: [{ id: 'high' }, { id: 'low' }], defaultEffort: 'low' };
  const models = [{ id: 'one', reasoning }, { id: 'two', reasoning: structuredClone(reasoning) }];
  const catalog = { groups: [{ id: 'sample', models }] };
  const provider = t.mock.method(ctx.sessionController, 'modelCatalog', () => catalog);
  runtime.modelDiscovery.route = { provider: 'sample' };
  runtime.modelDiscovery.defaults.one = 'high';
  await runtime.ready();
  const poll = statePoll(runtime);
  const efforts = view => view.groups[0].models.map(model => model.reasoning.defaultEffort);
  const published = runtime.stateModelVersion();
  assert.match(published, /^[0-9a-f]{64}$/);
  assert.ok(runtime.stateVersion());
  assert.deepEqual(efforts((await runtime.state()).models), ['high', 'low']);
  assert.equal(runtime.stateModelVersion(), published);
  const distinct = await changedState(poll);
  assert.deepEqual(efforts(distinct.state.models), ['high', 'low']);

  // Same serialized input, different references. Applying one model's default
  // to the shared object used to silently change the other model to high.
  const before = JSON.stringify(catalog);
  models[1].reasoning = reasoning;
  assert.equal(JSON.stringify(catalog), before);
  assert.equal(runtime.stateModelVersion(), null);
  const shared = await changedState(poll, distinct.tag);
  assert.notEqual(runtime.stateModelVersion(), published);
  assert.deepEqual(efforts(shared.state.models), ['high', 'low']);
  assert.deepEqual(efforts((await runtime.state()).models), ['high', 'low']);
  assert.deepEqual(efforts(await runtime.modelCatalog()), ['low', 'low']);
  runtime.modelDiscovery.defaults.two = 'high';
  const changed = await changedState(poll, shared.tag);
  assert.deepEqual(efforts(changed.state.models), ['high', 'high']);
  assert.deepEqual(changed.state.models, (await runtime.state()).models);
  assert.equal(reasoning.defaultEffort, 'low');
  assert.equal(provider.mock.callCount(), 1);
});

test('a default change between discovery and publication cannot sign the previous normalized catalog', async t => {
  const { runtime, ctx } = harness(t);
  ctx.sessionController.modelCatalog = () => ({ groups: [{ id: 'sample', models: [
    { id: 'one', reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'low' } },
  ] }] });
  await runtime.ready();
  const discovery = runtime.modelDiscovery, poll = statePoll(runtime);
  discovery.route = { provider: 'sample' };
  const first = await changedState(poll);
  const catalog = discovery.catalog.bind(discovery);
  t.mock.method(discovery, 'catalog', async () => {
    const view = await catalog();
    discovery.defaults.one = 'high';
    return view;
  }, { times: 1 });
  const previous = await poll();
  assert.equal(previous.state.models.groups[0].models[0].reasoning.defaultEffort, 'low');
  assert.equal(previous.tag, undefined);
  const current = await changedState(poll, first.tag);
  assert.equal(current.state.models.groups[0].models[0].reasoning.defaultEffort, 'high');
});

for (const warm of [true, false]) {
  test(`an A -> B -> A change cannot publish B as the current ${warm ? 'known' : 'new'} catalog`, async t => {
    const { runtime, ctx } = harness(t);
    const model = { id: 'one', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } };
    const provider = t.mock.method(ctx.sessionController, 'modelCatalog', () => ({ groups: [{ id: 'sample', models: [model] }] }));
    const discovery = runtime.modelDiscovery;
    discovery.route = { provider: 'sample' };
    discovery.defaults.one = 'low';
    await runtime.ready();
    const poll = statePoll(runtime), first = await changedState(poll);
    if (!warm) model.name = 'Updated';
    // Change only the default while discovery transforms its private copy.
    // Both source probes see low, but the completed snapshot contains high.
    const source = discovery.ctx.sessionController, load = source.modelCatalog.bind(source);
    t.mock.method(source, 'modelCatalog', async () => {
      const raw = await load();
      discovery.defaults.one = 'high';
      return raw;
    }, { times: 1 });
    const catalog = discovery.catalog.bind(discovery);
    t.mock.method(discovery, 'catalog', async () => {
      const view = await catalog();
      discovery.defaults.one = 'low';
      return view;
    }, { times: 1 });
    const transient = await poll();
    assert.equal(transient.state.models.groups[0].models[0].reasoning.defaultEffort, 'high');
    const restored = await changedState(poll, transient.tag);
    assert.equal(restored.state.models.groups[0].models[0].reasoning.defaultEffort, 'low');
    assert.equal(transient.tag, undefined);
    assert.equal(restored.tag === first.tag, warm);
    assert.equal(provider.mock.callCount(), 1);
  });
}

test('conditional state cannot tag a transient lifecycle fallback as a running instance', async t => {
  const { runtime } = harness(t);
  await runtime.ready();
  let unreadable = false;
  runtime.bindLifecycle({ runtimeId: 'fixture', state: () => {
    if (unreadable) { unreadable = false; throw new Error('temporary'); }
    return { phase: 'running', generation: 1 };
  } });
  runtime.resumeInstance({ runtimeId: 'fixture', generation: 1, isCurrent: () => true });
  const poll = statePoll(runtime), first = await changedState(poll);
  unreadable = true;
  assert.equal((await poll(first.tag)).status, 200);
  const catalog = runtime.modelDiscovery.catalog.bind(runtime.modelDiscovery);
  t.mock.method(runtime.modelDiscovery, 'catalog', async () => {
    const models = await catalog();
    unreadable = true;
    return models;
  }, { times: 1 });
  const snapshot = await poll();
  assert.equal(snapshot.state.instance.canChat, false);
  assert.equal(snapshot.tag, undefined);
  assert.equal((await poll(first.tag)).status, 304);
});

test('conditional state serves a full response when a revision probe fails during the snapshot', async t => {
  const { runtime } = harness(t);
  await runtime.ready();
  const poll = statePoll(runtime), first = await changedState(poll);
  const probe = t.mock.method(runtime, 'stateVersion', () => { throw new Error('unavailable'); });
  const uncertain = await poll(first.tag);
  assert.equal(uncertain.status, 200);
  assert.deepEqual(uncertain.state, first.state);
  assert.equal(uncertain.tag, undefined);
  probe.mock.restore();
  assert.equal((await poll(first.tag)).status, 304);
  for (const [owner, key] of [[runtime.store, 'stateVersion'], [runtime.gateway, 'stateVersion']]) {
    const invalid = t.mock.method(owner, key, () => Promise.resolve('unknown'));
    assert.equal((await poll(first.tag)).tag, undefined);
    invalid.mock.restore();
  }
});
