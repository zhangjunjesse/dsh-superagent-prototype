import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { duplexPair } from 'node:stream';
import { createJarvisHandler, apply, inject } from './index.mjs';
import { SystemControl, SystemControlError } from '../process-runtime/control.mjs';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

async function listen(t, server) {
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return { port: server.address().port, fetch: globalThis.fetch };
  } catch (error) {
    if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
    // As in the log API suite, keep both HTTP parsers and the real handler.
    t.diagnostic('Loopback listen denied. Running HTTP over paired streams.');
    const createConnection = () => {
      const [client, peer] = duplexPair();
      server.emit('connection', peer);
      return client;
    };
    const fetch = (url, { method, headers, body } = {}) => new Promise((resolve, reject) => {
      const req = httpRequest(url, { method, headers, createConnection }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null,
          { status: res.statusCode, headers: res.headers })));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
    return { port: 4200, createConnection, fetch };
  }
}

async function host(t, system) {
  const ctx = { webServer: { port: 0 }, connection: { requestRejection: req => req.headers['x-test-session'] === 'signed-session' ? undefined : 401 } };
  const runtime = { state: async () => ({ runtime: 'dsh', turns: [], active: null }) };
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'test-csrf', system }));
  const { port, createConnection } = await listen(t, server);
  ctx.webServer.port = port;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return async (path = '/api/system', { method = 'GET', input, headers = {} } = {}) => {
    const payload = input === undefined ? undefined : typeof input === 'string' ? input : JSON.stringify(input);
    return new Promise((resolve, reject) => {
      const req = httpRequest(`http://127.0.0.1:${ctx.webServer.port}/jarvis${path}`, {
      method, createConnection, headers: { 'content-type': 'application/json', 'x-jarvis-csrf': 'test-csrf', 'x-test-session': 'signed-session', ...headers },
      }, response => {
        let data = '';
        response.setEncoding('utf8'); response.on('data', chunk => { data += chunk; });
        response.on('end', () => { try { resolve({ status: response.statusCode, value: response.headers['content-type']?.startsWith('application/x-ndjson') ? data.trimEnd().split('\n').map(line => JSON.parse(line)) : JSON.parse(data) }); } catch (error) { reject(error); } });
      });
      req.on('error', reject); req.end(payload);
    });
  };
}

test('system API exposes persisted snapshot and selected instance detail, retaining chat state', async t => {
  const request = await host(t, {
    get: async () => ({ available: true, revision: 3, configured: true, nodes: [{ id: 'root' }] }),
    detail: async id => ({ instanceId: id, runtime: { phase: 'stopped' }, counts: { workersRunning: null } }),
  });
  assert.equal((await request()).value.revision, 3);
  assert.equal((await request('/api/system/research')).value.instanceId, 'research');
  assert.deepEqual((await request('/api/state')).value, { runtime: 'dsh', turns: [], active: null, csrf: 'test-csrf' });
});

test('system API saves and reloads a group-management-research organization hierarchy', async t => {
  const artifacts = resolve('.artifacts/multilevel-organization/system-api');
  mkdirSync(artifacts, { recursive: true });
  const model = { provider: 'controlled', model: 'model-a', reasoningEffort: 'high' };
  const options = { rootDir: mkdtempSync(join(artifacts, 'hierarchy-')), defaultModel: model };
  let control = new SystemControl({}, options);
  t.after(() => control.close());
  const request = await host(t, control);
  const initial = await request('/api/system?view=topology');
  assert.equal(initial.status, 200);
  const saved = await request('/api/system', { method: 'PUT', input: {
    revision: initial.value.revision,
    nodes: [
      { ...initial.value.nodes[0], name: '集团' },
      { id: 'management', parent: 'root', kind: 'instance', name: '管理', brainName: '管理大脑', model },
      { id: 'research', parent: 'management', kind: 'instance', name: '研发', brainName: '研发大脑', model },
    ],
  } });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  assert.equal(saved.value.revision, initial.value.revision + 1);
  const hierarchy = value => Object.fromEntries(value.nodes.map(({ id, parent, kind, name, brainName }) =>
    [id, { parent, kind, name, brainName }]));
  const expected = {
    root: { parent: null, kind: 'root', name: '集团', brainName: '贾维斯' },
    management: { parent: 'root', kind: 'instance', name: '管理', brainName: '管理大脑' },
    research: { parent: 'management', kind: 'instance', name: '研发', brainName: '研发大脑' },
  };
  const readback = await request('/api/system?view=topology');
  assert.equal(readback.status, 200);
  assert.equal(readback.value.revision, saved.value.revision);
  assert.deepEqual(hierarchy(readback.value), expected);

  await control.close();
  control = new SystemControl({}, options);
  const reopened = await host(t, control);
  const restored = await reopened('/api/system?view=topology');
  assert.equal(restored.status, 200);
  assert.equal(restored.value.revision, saved.value.revision);
  assert.deepEqual(hierarchy(restored.value), expected);
  assert.ok(restored.value.runtime.instances.every(item => item.phase === 'stopped' && item.pid === null));
});

test('topology snapshots use the existing authenticated system read while ordinary reads retain the complete response', async t => {
  const calls = [];
  const request = await host(t, { get: async options => {
    calls.push(options);
    return { available: true, revision: 3, ...(options?.view === 'topology' ? { view: 'topology' } : { catalogs: { root: { complete: true } } }) };
  } });
  const path = '/api/system?view=topology';
  assert.equal((await request(path, { headers: { 'x-test-session': '' } })).status, 401);
  assert.equal((await request(path, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await request(path)).value.view, 'topology');
  assert.equal((await request()).value.catalogs.root.complete, true);
  assert.deepEqual(calls, [{ view: 'topology' }, undefined]);
});

test('system mutations require same-origin and CSRF before reaching control', async t => {
  let mutations = 0;
  const request = await host(t, { save: async () => { mutations++; return {}; } });
  for (const headers of [ { 'x-jarvis-csrf': '' }, { origin: 'https://other.example' }, { 'sec-fetch-site': 'cross-site' }, { host: 'other.example' } ]) {
    assert.equal((await request('/api/system', { method: 'PUT', input: { revision: 0, nodes: [] }, headers })).status, 403, JSON.stringify(headers));
    assert.equal((await request('/api/system', { method: 'PUT', input: { revision: 3, update: { id: 'root', changes: { name: 'Scoped name' } } }, headers })).status, 403, JSON.stringify(headers));
  }
  assert.equal(mutations, 0);
});

test('a lifecycle action can request only topology after authenticated admission', async t => {
  const calls = [];
  const request = await host(t, { action: async (id, action, revision, options) => {
    calls.push([id, action, revision, options.view]);
    return { revision, view: options.view };
  } });
  const path = '/api/system/research/start', input = { revision: 3, view: 'topology' };
  for (const [headers, code] of [[{ 'x-jarvis-csrf': '' }, 403], [{ 'x-test-session': '' }, 401]]) {
    assert.equal((await request(path, { method: 'POST', input, headers })).status, code);
  }
  assert.equal((await request(path, { method: 'POST', input: { ...input, view: 'unknown' } })).status, 400);
  assert.deepEqual((await request(path, { method: 'POST', input })).value, { revision: 3, view: 'topology' });
  assert.deepEqual(calls, [['research', 'start', 3, 'topology']]);
});

test('delayed recovery requests cannot reverse a later stop or consume another failure at the same revision', { timeout: 20000 }, async t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'system-recovery-'));
  let fail = true, attempts = 0;
  const participant = { bindLifecycle() {}, async resumeInstance() {}, async suspendInstance() {
    attempts++;
    if (fail) throw new Error('Previous daily owner is unavailable');
  } };
  const control = new SystemControl({}, { rootDir, defaultModel: { provider: 'controlled', model: 'test' }, validateModel: async () => true,
    managerOptions: { lifecycleParticipants: { root: participant }, nativeFactory: () => null,
      entry: fileURLToPath(new URL('../process-runtime/manager-fixture-child.mjs', import.meta.url)),
      bridgeFactory: () => ({ close: async () => {} }) } });
  t.after(async () => { fail = false; await control.close(); rmSync(rootDir, { recursive: true, force: true }); });
  const initial = await control.get({ view: 'topology' });
  const { revision } = await control.save({ revision: initial.revision, nodes: initial.nodes });
  const request = await host(t, control);
  const post = (action, recoveryId) => request('/api/system/root/' + action, { method: 'POST', input: { revision, view: 'topology', recoveryId } });
  const current = async () => (await request('/api/system?view=topology')).value.runtime.instances[0];
  assert.equal((await post('start')).status, 503);
  const first = (await current()).recoveryId;
  assert.ok(first);
  assert.equal(control.manager.lifecycleState('root').recoveryId, first);
  assert.equal((await post('stop', first)).status, 400);
  assert.equal((await post('restart', first)).status, 400);
  assert.equal((await post('start', null)).status, 400);
  assert.equal((await post('start', first)).status, 503);
  const second = (await current()).recoveryId, afterFailure = attempts;
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal((await post('start', first)).status, 409);
  assert.equal(attempts, afterFailure);
  fail = false;
  assert.equal((await post('stop')).status, 200);
  const afterStop = attempts;
  assert.equal((await post('start', second)).status, 409);
  assert.equal((await current()).phase, 'stopped');
  assert.equal(attempts, afterStop);
  assert.equal(control.rootIntent.desiredRunning, false);

  // A user can start again. Until that succeeds the old stop still prevents
  // automatic wake, but a new failed preflight gets its own manual retry.
  fail = true;
  assert.equal((await post('start')).status, 503);
  const retry = await current();
  assert.ok(retry.recoveryId);
  assert.notEqual(retry.recoveryId, second);
  assert.equal(retry.explicitlyStopped, undefined);
  assert.equal(control.manager.instance('root').explicitlyStopped, true);
  const persisted = JSON.parse(readFileSync(join(rootDir, 'processes.json'), 'utf8')).instances[0];
  assert.equal(persisted.explicitlyStopped, true);
  assert.equal(persisted.recoveryId, undefined);
  assert.equal(control.canRecoverInstance('root'), false);
  assert.equal((await post('start', second)).status, 409);
  fail = false;
  const results = await Promise.all([post('start', retry.recoveryId), post('start', retry.recoveryId)]);
  assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
  assert.equal((await current()).generation, 1);
  assert.equal((await current()).recoveryId, undefined);
  assert.equal((await post('start', retry.recoveryId)).status, 409);
  assert.equal((await post('stop')).status, 200);
  assert.equal((await post('start')).status, 200);
  assert.equal((await current()).generation, 2);
  assert.equal((await post('start', retry.recoveryId)).status, 409);
  assert.equal((await current()).generation, 2);
});

test('organization prompt preview uses the existing login and CSRF boundary and forwards its owning instance', async t => {
  const calls = [];
  const request = await host(t, { previewPrompts: async (id, input) => { calls.push({ id, input }); return { role: input.role, effectiveText: 'Actual role prompt' }; } });
  const path = '/api/system/root/prompts/preview', input = { revision: 3, role: 'worker', engine: { prompts: { worker: 'Draft worker text' } } };
  assert.equal((await request(path, { method: 'POST', input, headers: { 'x-test-session': '' } })).status, 401);
  assert.equal((await request(path, { method: 'POST', input, headers: { 'x-jarvis-csrf': '' } })).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await request(path, { method: 'POST', input })).value.effectiveText, 'Actual role prompt');
  assert.deepEqual(calls, [{ id: 'root', input }]);
  const fullEngine = { prompts: Object.fromEntries(['router', 'worker', 'communication', 'scope', 'delivery'].map(role => [role, '文'.repeat(20000)])) };
  assert.equal((await request(path, { method: 'POST', input: { revision: 3, role: 'worker', engine: fullEngine } })).status, 200);
  assert.equal(calls.at(-1).input.engine.prompts.worker.length, 20000);
  assert.equal((await request(path)).status, 404);
});

test('DSH login is required even when an unauthenticated caller knows the page CSRF token', async t => {
  let accessed = 0;
  const request = await host(t, { get: async () => { accessed++; return {}; }, save: async () => { accessed++; return {}; } });
  assert.equal((await request('/api/system', { headers: { 'x-test-session': '' } })).status, 401);
  assert.equal((await request('/api/system', { method: 'PUT', input: { revision: 0, nodes: [] }, headers: { 'x-test-session': '' } })).status, 401);
  assert.equal((await request('/api/system', { method: 'PUT', input: { revision: 3, update: { id: 'root', changes: { name: 'Scoped name' } } }, headers: { 'x-test-session': '' } })).status, 401);
  for (const path of ['/api/system/root/conversation', '/api/system/root/conversation/events']) {
    assert.equal((await request(path, { headers: { 'x-test-session': '' } })).status, 401);
  }
  for (const path of ['/api/system/root/conversation/chat', '/api/system/root/conversation/stop']) {
    assert.equal((await request(path, { method: 'POST', input: { generation: 1, id: 'user', text: 'hello' }, headers: { 'x-test-session': '' } })).status, 401);
    assert.equal((await request(path, { method: 'POST', input: { generation: 1, id: 'user', text: 'hello' }, headers: { 'x-jarvis-csrf': '' } })).status, 403);
    assert.equal((await request(path, { method: 'POST', input: { generation: 1, id: 'user', text: 'hello' }, headers: { origin: 'https://other.example' } })).status, 403);
  }
  assert.equal(accessed, 0);
});

test('complete Superagent management preserves organization scope, query, original errors and login/CSRF checks', async t => {
  const calls = [];
  const request = await host(t, { management: async (instanceId, input) => {
    calls.push({ instanceId, input });
    return input.method === 'PUT' ? { status: 409, body: { error: 'Original revision changed', revision: 8 } }
      : { status: 200, body: { revision: 7, source: instanceId } };
  } });
  const path = '/api/system/instances/research/superagent/prompts?revision=3&offset=10';
  assert.equal((await request(path, { headers: { 'x-test-session': '' } })).status, 401);
  assert.equal((await request(path, { headers: { origin: 'https://other.example' } })).status, 403);
  for (const headers of [{ 'x-test-session': '' }, { 'x-jarvis-csrf': '' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.notEqual((await request(path, { method: 'PUT', input: { baseRevision: 7, config: {} }, headers })).status, 200);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await request(path), { status: 200, value: { revision: 7, source: 'research' } });
  assert.deepEqual(calls[0], { instanceId: 'research', input: { method: 'GET', path: 'prompts?revision=3&offset=10' } });
  const input = { baseRevision: 7, config: { communication: '原文'.repeat(100000) } };
  assert.deepEqual(await request('/api/system/instances/root/superagent/prompts', { method: 'PUT', input }),
    { status: 409, value: { error: 'Original revision changed', revision: 8 } });
  assert.deepEqual(calls[1], { instanceId: 'root', input: { method: 'PUT', path: 'prompts', body: input } });
  assert.equal((await request('/api/system/instances/root/superagent/prompts', { method: 'PUT', input: { config: 'x'.repeat(4004097) } })).status, 413);
  assert.equal(calls.length, 2);
});

test('save forwards CAS conflicts and lifecycle targets without accepting extra action parameters', async t => {
  const operations = [];
  const request = await host(t, {
    save: async input => { if (input.revision !== 2) throw new SystemControlError(409, '配置已更新'); return { revision: 3, nodes: input.nodes }; },
    action: async (id, action, revision) => { operations.push({ id, action, revision }); return { revision, runtime: { phase: 'running' } }; },
  });
  assert.equal((await request('/api/system', { method: 'PUT', input: { revision: 1, nodes: [] } })).status, 409);
  assert.equal((await request('/api/system', { method: 'PUT', input: { revision: 2, nodes: [{ id: 'root' }] } })).value.revision, 3);
  for (const action of ['start', 'stop', 'restart']) assert.equal((await request(`/api/system/research/${action}`, { method: 'POST', input: { revision: 3 } })).status, 200);
  assert.deepEqual(operations, ['start', 'stop', 'restart'].map(action => ({ id: 'research', action, revision: 3 })));
  for (const input of [{}, { revision: -1 }, { revision: '3' }, { revision: 3, force: true }]) assert.equal((await request('/api/system/research/start', { method: 'POST', input })).status, 400);
  assert.equal(operations.length, 3);
  assert.equal((await request('/api/system/research/delete', { method: 'POST', input: { revision: 3 } })).status, 404);
  assert.equal((await request('/api/system/research/start')).status, 404);
});

test('malformed JSON, content types and oversized configuration are rejected', async t => {
  let saved = false;
  const request = await host(t, { save: async () => { saved = true; return {}; } });
  for (const input of ['{', '[]', 'null']) assert.equal((await request('/api/system', { method: 'PUT', input })).status, 400);
  assert.equal((await request('/api/system', { method: 'PUT', input: {}, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await request('/api/system', { method: 'PUT', input: { name: 'x'.repeat(400001) } })).status, 413);
  assert.equal(saved, false);
});

test('unavailable service and unexpected failures are honest and do not leak internals', async t => {
  const unavailable = await host(t);
  assert.equal((await unavailable()).status, 503);
  const failing = await host(t, { get: async () => { throw new Error('private credential and local stack'); } });
  assert.deepEqual(await failing(), { status: 500, value: { error: '服务暂时无法处理请求' } });
});

test('invalid instance configuration keeps history/settings readable but rejects managed conversation admission', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-system-api-'));
  const rootDir = join(directory, 'system'); mkdirSync(rootDir);
  writeFileSync(join(rootDir, 'system-config.json'), '{broken');
  const effects = [], agents = new Map(), warnings = [];
  const noop = () => () => {};
  let registered, flushed = false;
  const server = createServer((req, res) => registered.handler(req, res));
  const { port, fetch } = await listen(t, server);
  t.after(async () => {
    for (const dispose of effects.reverse()) await dispose();
    assert.equal(flushed, true);
    assert.equal(registered, undefined);
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('jarvis-system-api-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const ctx = { on: noop, tools: { get: () => undefined }, agents, agentPresets: {},
    llm: { resolveCallConfig: async () => ({}) }, logger: { info: () => {}, warn: value => warnings.push(value) },
    effect: callback => effects.push(callback()), sessionPersistence: { flush: async () => { assert.equal(registered, undefined); flushed = true; } },
    connection: { requestRejection: () => undefined },
    webServer: { host: '127.0.0.1', port, register: route => {
      assert.equal(registered, undefined); registered = route; return () => { registered = undefined; };
    } },
    sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => agents.set(sessionId, { id: sessionId, cancel() {}, whenIdle: async () => {}, session: { snapshotEvents: () => [] },
        ctx: { on: noop, tools: { schemas: () => [], guard: noop }, systemPrompt: { section: noop } } }),
    },
  };
  assert.ok(inject.includes('agentPresets'));
  assert.ok(inject.includes('connection'));
  await apply(ctx, { stateDir: directory, workspace: directory, systemManagement: { rootDir } });
  const origin = `http://127.0.0.1:${ctx.webServer.port}/jarvis/api`;
  const state = await (await fetch(origin + '/state')).json();
  assert.equal(state.runtime, 'dsh'); assert.equal(agents.size, 1);
  assert.equal(state.instance?.canChat, false);
  const rejectedChat = await fetch(origin + '/chat', { method: 'POST', headers: { 'content-type': 'application/json', 'x-jarvis-csrf': state.csrf },
    body: JSON.stringify({ id: 'stopped-chat-request', text: 'must not reach a model' }) });
  assert.equal(rejectedChat.status, 503);
  assert.match((await rejectedChat.json()).error, /实例|运行/);
  const rejectedRetry = await fetch(origin + '/notifications/retry', { method: 'POST', headers: { 'content-type': 'application/json', 'x-jarvis-csrf': state.csrf }, body: '{}' });
  assert.equal(rejectedRetry.status, 503);
  const failed = await fetch(origin + '/system'); assert.equal(failed.status, 503);
  assert.match((await failed.json()).error, /实例管理暂不可用/);
  const saved = await fetch(origin + '/basic', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-jarvis-csrf': state.csrf },
    body: JSON.stringify({ revision: state.basic.revision, value: { assistantName: '原会话仍可用' } }) });
  assert.equal(saved.status, 200); assert.equal((await saved.json()).value.assistantName, '原会话仍可用');
  assert.equal(warnings.length, 1);
  for (const dispose of effects.splice(0).reverse()) await dispose();
  assert.equal(registered, undefined);
  await apply(ctx, { stateDir: directory, workspace: directory, systemManagement: false });
  assert.equal((await (await fetch(origin + '/state')).json()).basic.value.assistantName, '原会话仍可用');
});

test('PUT /jarvis/api/model syncs root.model into system-config.json and PUT /jarvis/api/system removes stopped sub-department cleanly', async t => {
  const artifacts = resolve('.artifacts/multilevel-organization/system-api');
  mkdirSync(artifacts, { recursive: true });
  const rootDir = mkdtempSync(join(artifacts, 'sync-delete-'));
  const modelA = { provider: 'controlled', model: 'model-a', reasoningEffort: 'high' };
  const control = new SystemControl({}, {
    rootDir,
    defaultModel: modelA,
    validateModel: async m => m.provider === 'controlled' && ['model-a', 'model-b'].includes(m.model),
  });
  t.after(async () => { await control.close(); rmSync(rootDir, { recursive: true, force: true }); });

  const initial = await control.get();
  const saved = await control.save({
    revision: initial.revision,
    nodes: [
      initial.nodes[0],
      { id: 'research', parent: 'root', kind: 'instance', name: '研发', brainName: '贾维斯', model: modelA },
    ],
  });
  const researchStateDir = join(rootDir, 'instances', 'research', 'state');
  mkdirSync(researchStateDir, { recursive: true });
  writeFileSync(join(researchStateDir, 'marker.txt'), 'keep');

  const ctx = { webServer: { port: 0 }, connection: { requestRejection: () => undefined } };
  const fakeRuntime = {
    state: async () => ({ runtime: 'dsh' }),
    saveModel: async input => ({ revision: 1, value: input.value }),
  };
  const server = createServer(createJarvisHandler(ctx, fakeRuntime, { csrf: 'test-csrf', system: control }));
  const { port, fetch } = await listen(t, server);
  ctx.webServer.port = port;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const callApi = async (path, method, input) => {
    const res = await fetch(`http://127.0.0.1:${ctx.webServer.port}/jarvis${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-jarvis-csrf': 'test-csrf' },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: res.status, value: await res.json() };
  };

  const modelSave = await callApi('/api/model', 'PUT', { revision: 0, value: { endpoint: 'controlled', model: 'model-b', reasoning: 'high' } });
  assert.equal(modelSave.status, 200);
  const afterSync = await control.get();
  assert.equal(afterSync.nodes[0].model.model, 'model-b');
  assert.equal(afterSync.revision, saved.revision + 1);
  assert.equal(JSON.parse(readFileSync(control.file, 'utf8')).nodes[0].model.model, 'model-b');

  // Remove sub-department 'research' via PUT /api/system while keeping only root.
  const del = await callApi('/api/system', 'PUT', { revision: afterSync.revision, nodes: [afterSync.nodes[0]] });
  assert.equal(del.status, 200);
  assert.deepEqual(del.value.nodes.map(n => n.id), ['root']);
  const disk = JSON.parse(readFileSync(control.file, 'utf8'));
  assert.equal(disk.retiredParents.research, 'root');
  assert.equal(existsSync(join(researchStateDir, 'marker.txt')), true, 'removal preserves disk workspace/state');
});

test('control.management maps instance lifecycle unavailability to clear 503 messages while keeping unknown errors redacted', async t => {
  const artifacts = resolve('.artifacts/multilevel-organization/system-api');
  mkdirSync(artifacts, { recursive: true });
  const rootDir = mkdtempSync(join(artifacts, 'mgmt-lifecycle-'));
  const model = { provider: 'controlled', model: 'model-a', reasoningEffort: 'high' };
  const control = new SystemControl({}, { rootDir, defaultModel: model });
  t.after(async () => { await control.close(); rmSync(rootDir, { recursive: true, force: true }); });
  const initial = await control.get();
  await control.save({ revision: initial.revision, nodes: initial.nodes });
  const request = await host(t, control);

  let phase = 'failed', cleanupPending = true, errorMessage = 'Instance must be fully stopped for offline management';
  control.manager.lifecycleState = () => ({ instanceId: 'root', configured: true, phase, generation: 2, cleanupPending });
  control.manager.management = async () => { throw new Error(errorMessage); };

  assert.deepEqual(await request('/api/system/instances/root/superagent/settings'), {
    status: 503,
    value: { error: '实例启动失败或待清理，请前往「部署与运行」查看失败原因或重启实例' },
  });

  phase = 'starting'; cleanupPending = false;
  assert.deepEqual(await request('/api/system/instances/root/superagent/settings'), {
    status: 503,
    value: { error: '实例正在启动或停止，请稍候重试' },
  });

  errorMessage = 'Instance changed while managing configuration';
  assert.deepEqual(await request('/api/system/instances/root/superagent/settings'), {
    status: 503,
    value: { error: '实例正在重启或切换状态，请稍候重试' },
  });

  errorMessage = 'Runtime configuration is changing or closing';
  assert.deepEqual(await request('/api/system/instances/root/superagent/settings'), {
    status: 503,
    value: { error: '实例正在重启或切换状态，请稍候重试' },
  });

  errorMessage = 'secret internal failure';
  assert.deepEqual(await request('/api/system/instances/root/superagent/settings'), {
    status: 500,
    value: { error: '服务暂时无法处理请求' },
  });
});


test('only authenticated same-origin system reads can opt into progressive settings and receive a complete final snapshot', async t => {
  const row = { revision: 7, instanceId: 'root', execution: { workerModel: null, maxWorkers: 4 } };
  const snapshot = { available: true, revision: 7, nodes: [{ id: 'root', execution: row.execution }], catalogs: {} };
  const calls = [];
  const request = await host(t, { get: async options => {
    calls.push(Boolean(options?.onExecution));
    options?.onExecution?.(row);
    return snapshot;
  } });
  const headers = { accept: 'application/x-ndjson' };
  assert.equal((await request('/api/system', { headers: { ...headers, 'x-test-session': '' } })).status, 401);
  assert.equal((await request('/api/system', { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual((await request('/api/system', { headers })).value, [
    { type: 'execution', value: row }, { type: 'snapshot', value: snapshot },
  ]);
  assert.deepEqual((await request()).value, snapshot);
  assert.deepEqual(calls, [true, false]);
});

async function stateRequests(t, runtime, options = {}) {
  const connection = {
    requestRejection: req => req.headers.cookie === 'session=valid' ? undefined : 401,
    admit: () => ({ peer: { id: 'reader', principal: { kind: 'owner' } } }),
  };
  const ctx = { webServer: { port: 0 }, connection };
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'page-token', ...options }));
  const { port, createConnection } = await listen(t, server);
  ctx.webServer.port = port;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const get = (tag, { query = '', headers = {} } = {}) => new Promise((resolve, reject) => {
    const request = httpRequest('http://127.0.0.1:' + port + '/jarvis/api/state' + query, {
      createConnection, headers: { cookie: 'session=valid', ...(tag ? { 'if-none-match': tag } : {}), ...headers },
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, tag: response.headers.etag ?? null,
        cache: response.headers['cache-control'], body }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
  return { get, connection };
}

test('state accepts explicit weak and strong validators before rebuilding, with an empty private 304', async t => {
  const state = t.mock.fn(async () => ({ turns: [], active: null }));
  const { get } = await stateRequests(t, { state, stateVersion: () => 'first' });
  const first = await get();
  assert.equal(first.status, 200);
  assert.match(first.tag, /^W\/"[0-9a-f]{64}"$/);
  assert.equal(first.cache, 'private, no-store');
  assert.deepEqual(JSON.parse(first.body), { turns: [], active: null, csrf: 'page-token' });
  for (const condition of [first.tag, first.tag.slice(2), '"unrelated,tag",  ' + first.tag + ', W/"other"',
    '*', '"other", , ' + first.tag, ',,\t,' + first.tag.slice(2) + ', ,']) {
    assert.deepEqual(await get(condition), { status: 304, cache: first.cache, tag: first.tag, body: '' });
  }
  assert.equal(state.mock.callCount(), 1);
  for (const condition of ['*, ' + first.tag, '"unknown"', first.tag + 'junk', '"unterminated, ' + first.tag, undefined]) {
    assert.deepEqual(await get(condition), first);
  }
  assert.equal(state.mock.callCount(), 6);
});

test('state validators stay behind login and same-origin checks and follow the caller, view and verification projects', async t => {
  const stateVersion = t.mock.fn(() => 'unchanged');
  const runtime = { credentials: {}, stateVersion, state: async () => ({ turns: [] }) };
  const projects = ['example'];
  const { get, connection } = await stateRequests(t, runtime, { tasks: {}, modelTests: { verificationProjects: () => projects } });
  const first = await get();
  assert.deepEqual(JSON.parse(first.body), { turns: [], csrf: 'page-token', tasksAvailable: true,
    globalCredentials: true, verificationProjects: ['example'] });
  const count = stateVersion.mock.callCount();
  for (const [headers, status] of [[{ cookie: 'expired' }, 401], [{ origin: 'https://other.example' }, 403],
    [{ host: 'other.example' }, 403], [{ 'sec-fetch-site': 'cross-site' }, 403]]) {
    for (const condition of [first.tag, '*']) {
      const denied = await get(condition, { headers });
      assert.equal(denied.status, status);
      assert.equal(denied.tag, null);
    }
  }
  assert.equal(stateVersion.mock.callCount(), count);
  for (const change of [{ query: '?conversationId=another' }, { headers: { authorization: 'Bearer example' } },
    { headers: { 'x-jarvis-csrf': 'another-page' } }]) {
    const next = await get(first.tag, change);
    assert.equal(next.status, 200);
    assert.notEqual(next.tag, first.tag);
    assert.equal((await get(next.tag, change)).status, 304);
  }
  connection.admit = () => ({ peer: { id: 'second-reader', principal: { kind: 'owner' } } });
  const second = await get(first.tag);
  assert.equal(second.status, 200);
  assert.notEqual(second.tag, first.tag);
  projects.push('second');
  const changed = await get(second.tag);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.tag, second.tag);
  assert.deepEqual(JSON.parse(changed.body).verificationProjects, projects);
  const renewed = await (await stateRequests(t, runtime, { csrf: 'renewed' })).get(changed.tag);
  assert.equal(renewed.status, 200);
  assert.equal(JSON.parse(renewed.body).csrf, 'renewed');
});

test('state falls back to an untagged private 200 for missing, failed or unstable versions', async t => {
  let revision = 'one';
  const runtime = { stateVersion: () => revision, state: t.mock.fn(async () => ({ revision })) };
  const { get } = await stateRequests(t, runtime);
  const first = await get();
  assert.ok(first.tag);
  for (const source of [undefined, () => null, () => { throw new Error('unreadable'); }, async () => 'one']) {
    runtime.stateVersion = source;
    assert.deepEqual(await get(first.tag), { ...first, tag: null });
    assert.deepEqual(await get('*'), { ...first, tag: null });
  }
  assert.equal(runtime.state.mock.callCount(), 9);
  runtime.stateVersion = () => revision;
  runtime.state = async () => {
    const result = { revision };
    await Promise.resolve();
    revision = 'two';
    return result;
  };
  const raced = await get('"stale"');
  assert.equal(raced.status, 200);
  assert.equal(raced.tag, null);
  const next = await get(first.tag);
  assert.equal(next.status, 200);
  assert.notEqual(next.tag, first.tag);
  assert.equal(JSON.parse(next.body).revision, 'two');
  assert.equal((await get(next.tag)).status, 304);
});

test('state rechecks wildcard and explicit validators after a catalog refresh supplies a reliable version', async t => {
  let cached = 'initial', current = cached;
  const state = t.mock.fn(async ({ onVersion }) => {
    cached = current;
    onVersion(cached);
    return { models: { version: cached } };
  });
  const { get } = await stateRequests(t, { state, stateVersion: () => cached });
  const first = await get();
  current = 'renewed';
  cached = null;
  const fresh = await get('*');
  assert.equal(fresh.status, 304);
  assert.equal(fresh.cache, 'private, no-store');
  assert.equal(fresh.body, '');
  assert.match(fresh.tag, /^W\/"[0-9a-f]{64}"$/);
  assert.notEqual(fresh.tag, first.tag);
  cached = null;
  assert.deepEqual(await get('"other", , ' + fresh.tag.slice(2)), fresh);
  assert.equal(state.mock.callCount(), 3);
  assert.deepEqual(await get(fresh.tag), fresh);
  assert.equal(state.mock.callCount(), 3);
  cached = null;
  current = 'changed';
  const changed = await get(fresh.tag);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.tag, fresh.tag);
  assert.equal(JSON.parse(changed.body).models.version, current);
});

test('state never reuses a known empty project list when that source becomes uncertain', async t => {
  const modelTests = { verificationProjects: () => [] };
  const runtime = { stateVersion: () => 'ready', state: async () => ({}), credentials: {} };
  const { get } = await stateRequests(t, runtime, { modelTests });
  const previous = await get();
  assert.ok(previous.tag);
  for (const source of [() => null, undefined, () => { throw new Error('unavailable'); }, () => ({})]) {
    modelTests.verificationProjects = source;
    const uncertain = await get(previous.tag);
    assert.equal(uncertain.status, 200);
    assert.equal(uncertain.tag, null);
    assert.deepEqual(JSON.parse(uncertain.body).verificationProjects, []);
  }
});
