import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { prepareResearch } from './rsi-intake.mjs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JarvisRuntime } from './runtime.mjs';
import { createJarvisHandler } from './index.mjs';
import { ProcessManager } from '../process-runtime/manager.mjs';
import { TaskVisibility } from './task-visibility.mjs';
import { GatewayLedger } from '../../lib/jarvis-gateway.js';

// Real HTTP, daily Store and process lifecycle; model/controller responses are controlled.
// Actual installed DSH request/tool boundaries have separate native fixture coverage.
async function fixture(t, { readOrganizationDirectory, onUserMessage } = {}) {
  const temporaryRoot = realpathSync(tmpdir());
  const directory = mkdtempSync(join(temporaryRoot, 'jarvis-lifecycle-api-'));
  const agents = new Map(), events = new Map(), started = Promise.withResolvers();
  let calls = 0, held, agent, manager;
  const on = (name, fn) => { const set = events.get(name) ?? new Set(); events.set(name, set); set.add(fn); return () => set.delete(fn); };
  const ctx = {
    on, tools: { get: () => undefined }, llm: { resolveCallConfig: async () => ({}) },
    sessionPersistence: { flush: async () => {} },
    webServer: { port: 0 }, connection: { requestRejection: req => req.headers.cookie === 'session=fixture' ? undefined : 401 },
    sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => {
        const history = [], tools = new Map();
        agent = { id: sessionId, status: 'idle', session: { snapshotEvents: () => history },
          cancel: () => held?.resolve(), whenIdle: async () => { await held?.promise; },
          ctx: { on, tools: { schemas: () => [...tools.values()], guard: () => () => {}, get: name => tools.get(name),
            register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } }, systemPrompt: { section: () => () => {} } } };
        agents.set(sessionId, agent);
      },
      prompt: async ({ requestId, content }, signal) => {
        signal.throwIfAborted(); calls++;
        const history = agent.session.snapshotEvents(), turn = calls;
        const add = (type, data) => history.push({ seq: history.length, type, data, ...(type === 'user/message' ? { surfaceOp: 'append' } : {}) });
        const slow = content[0].text === 'hold';
        if (slow) held = Promise.withResolvers();
        agent.status = 'working';
        add('turn/start', { turn }); add('user/message', { turn, source: { kind: 'user', rpcId: requestId } });
        await onUserMessage?.(agent, signal);
        let text = slow ? 'retained partial' : 'completed reply';
        if (readOrganizationDirectory) {
          const directory = await agent.ctx.tools.get('jarvis_organization_directory').execute({}, { agent, signal });
          text = directory.organizations[0].brainName;
        }
        add('assistant/message', { turn, message: { content: [{ type: 'text', text }] } });
        if (slow) { started.resolve(); await held.promise; }
        add('turn/end', { turn, reason: { kind: signal.aborted ? 'aborted' : 'completed' } });
        agent.status = 'idle'; held = undefined;
      },
    },
  };
  const runtime = new JarvisRuntime(ctx, { lifecycleManaged: true, dataFile: join(directory, 'daily.sqlite'), workspace: directory }, { readOrganizationDirectory });
  await runtime.ready();
  const config = { rootDir: join(directory, 'system'), instances: [{ instanceId: 'root', stateDir: join(directory, 'system/root/state'),
    workspace: join(directory, 'system/root/work'), model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read'] }] };
  const createManager = () => new ProcessManager(ctx, config, {
    entry: fileURLToPath(new URL('../process-runtime/manager-fixture-child.mjs', import.meta.url)), nativeFactory: () => null,
    bridgeFactory: () => ({ close: async () => {}, run: async () => ({ status: 'complete', text: '' }),
      capabilityActivity: async () => ({ busy: false, work: [] }) }),
    lifecycleParticipants: { root: runtime },
  });
  manager = createManager();
  const system = { get manager() { return manager; }, get: async () => ({ revision: 0, runtime: manager.status() }), action: async (id, action) => { await manager[action](id); return system.get(); } };
  system.rootDir = config.rootDir;
  system.nodes = [{ id: 'root', name: 'root' }];
  const tasks = new TaskVisibility({ runtime, system });
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'lifecycle-test', system, tasks }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); ctx.webServer.port = server.address().port;
  const origin = `http://127.0.0.1:${ctx.webServer.port}`;
  t.after(async () => {
    held?.resolve(); await manager.close(); await runtime.close();
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    const target = resolve(directory);
    if (dirname(target) !== temporaryRoot || !basename(target).startsWith('jarvis-lifecycle-api-')) throw new Error('Refusing cleanup outside the isolated daily HTTP fixture');
    rmSync(target, { recursive: true, force: true });
  });
  const request = (path, method = 'GET', body, headers = {}) => fetch(`${origin}/jarvis/api${path}`, { method,
    headers: { 'content-type': 'application/json', 'x-jarvis-csrf': 'lifecycle-test', origin, cookie: 'session=fixture', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  return { request, ctx, started: started.promise, runtime, get manager() { return manager; }, get calls() { return calls; },
    replaceManager: async () => { await manager.close(); manager = createManager(); } };
}

test('RSI comparison authenticates before accepting ledger text and preserves exact decimal inputs', async t => {
  const { request, runtime } = await fixture(t);
  const ledger = (version, elapsedMs) => JSON.stringify({
    version,
    conditions: { permissions: 'read', environment: 'fixture', timing: 'full', success: 'verified',
      guardrails: 'no regressions', retryPolicy: 'once', costBasis: 'all', timeLimitMs: 10, budgetUsd: 1, repeats: 1 },
    tasks: [{ id: 'example', source: 'fixture', difficulty: 'known', kind: 'known',
      attempts: [{ evidence: version, outcome: 'success', elapsedMs, costUsd: 1, human: [], script: [], regressions: 0 }] }],
  });
  const pair = { before: ledger('before', 10), after: ledger('after', 9) };
  const ledgerFile = join(runtime.config.workspace, 'valid-after.json');
  writeFileSync(ledgerFile, pair.after);
  const post = (body, headers) => request('/rsi/compare', 'POST', body, headers);
  assert.equal((await post(pair, { cookie: '' })).status, 401);
  assert.equal((await post(pair, { 'x-jarvis-csrf': '' })).status, 403);
  assert.equal((await post(pair, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request('/rsi/compare')).status, 405);
  assert.equal((await post(pair, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post({ before: 'x'.repeat(100000), after: pair.after })).status, 413);

  const response = await post(pair);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { comparable: true, reasons: [], delta: {
    successRate: 0, solvedRate: 0, firstTryRate: 0, autonomousRate: 0, human: 0, script: 0,
    regressions: 0, retries: 0, meanTaskMs: -1, totalCostUsd: 0,
  } });
  const over = await post({ ...pair, after: ledger('after', 11) });
  assert.equal(over.status, 200);
  assert.deepEqual(await over.json(), { comparable: false, reasons: ['exceeded timeLimitMs'], delta: null });
  for (const body of [
    { ...pair, after: pair.after.replace('"costUsd":1', '"costUsd":1.00000000000000000001') },
    { ...pair, before: pair.before.replace('"elapsedMs":10', '"elapsedMs":1e-5000') },
    { ...pair, after: ledgerFile },
    { ...pair, before: null }, { ...pair, before: JSON.parse(pair.before) }, { ...pair, command: 'unused' },
  ]) assert.equal((await post(body)).status, 400);
});

test('RSI release binding authenticates before reading a user turn or research snapshot', async t => {
  const f = await fixture(t);
  const path = '/rsi/release-binding';
  assert.equal((await f.request(path, 'GET', undefined, { cookie: '' })).status, 401);
  assert.equal((await f.request(path, 'GET', undefined, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await f.request(path, 'POST')).status, 405);
  assert.equal((await f.request(path)).status, 400);
});

function developmentFailure(workspace, { reviewed = false } = {}) {
  for (const file of ['scripts/rsi-observation.mjs', 'jarvis/dsh/rsi-evidence.mjs']) {
    mkdirSync(join(workspace, dirname(file)), { recursive: true });
    copyFileSync(new URL('../../' + file, import.meta.url), join(workspace, file));
  }
  if (reviewed) {
    const source = 'scripts/rsi-metrics.mjs', suite = 'scripts/rsi-metrics.test.mjs';
    writeFileSync(join(workspace, source), readFileSync(new URL('../../' + source, import.meta.url), 'utf8')
      .replaceAll('\r\n', '\n').replace('spent > units(maximum)', 'spent >= units(maximum)'));
    copyFileSync(new URL('../../' + suite, import.meta.url), join(workspace, suite));
  } else writeFileSync(join(workspace, 'scripts/rsi-metrics.test.mjs'), `
    import assert from 'node:assert/strict';
    import { appendFileSync } from 'node:fs';
    import test from 'node:test';
    appendFileSync('runs', 'x');
    test('private test name', () => assert.equal(2, 1, 'private assertion'));
  `);
  writeFileSync(join(workspace, 'observe.mjs'), `
    import { run } from 'node:test';
    import { watchDevelopment } from './scripts/rsi-observation.mjs';
    const files = ['scripts/rsi-metrics.test.mjs'];
    const stream = run({ files });
    const finish = watchDevelopment(stream, files);
    for await (const event of stream) {}
    console.log(JSON.stringify(await finish()));
  `);
  const result = spawnSync(process.execPath, ['observe.mjs'], {
    cwd: workspace, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [{ id, status }] = JSON.parse(result.stdout);
  assert.equal(status, 'reproduced');
  return id;
}

test('RSI release binding proves only the original registered user grant in the current session', async t => {
  let request, receipt, submit = true;
  const f = await fixture(t, { async onUserMessage(agent, signal) {
    if (submit) receipt = await agent.ctx.tools.get('jarvis_work_submit').execute({
      operation: 'new', request: { quote: request.text, summary: request.summary },
    }, { agent, signal });
  } });
  const { workspace } = f.runtime.config, { store, gateway } = f.runtime;
  gateway.connectOrganization(f.manager, join(workspace, 'organization-gateway.sqlite'));
  await f.manager.start('root');
  const forward = f.manager.gateway.bind(f.manager);
  f.manager.gateway = (owner, input, options) => input.operation === 'submit'
    ? { status: 'queued', commandId: 'command-' + input.origin.userMessageId,
      workRef: 'JW-' + input.origin.userMessageId, receivedAt: input.origin.at }
    : forward(owner, input, options);
  const id = developmentFailure(workspace, { reviewed: true });
  const { conversationId } = store.sessionBinding();
  const get = (args, extra = '') => f.request('/rsi/release-binding?' + new URLSearchParams(args) + extra);
  const send = async (userMessageId, text) => {
    const reply = await f.request('/chat', 'POST', { id: userMessageId, text });
    assert.equal(reply.status, 200);
    assert.equal(JSON.parse((await reply.text()).trim().split('\n').at(-1)).turn.status, 'complete');
  };
  for (const mode of ['verify', 'repair', 'draft']) {
    const prepared = prepareResearch(workspace, id, true, mode);
    request = prepared.request;
    const userMessageId = 'original-' + mode;
    await send(userMessageId, request.text);
    assert.equal(receipt.status, 'queued');
    const { workRef } = receipt;
    const params = { observation: id, workRef, conversationId, userMessageId };
    const proof = await get(params);
    assert.equal(proof.status, 200);
    assert.equal(proof.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await proof.json(), { id, workRef, conversationId, userMessageId,
      issue: request.issue, sourceDigest: prepared.snapshot.digest, mode });
    if (mode !== 'draft') continue;

    submit = false;
    await send('copy-of-grant', request.text);
    for (const changed of [{ userMessageId: 'copy-of-grant' }, { conversationId: 'other-conversation' },
      { workRef: 'JW-unrelated' }, { observation: '0'.repeat(64) }]) {
      assert.equal((await get({ ...params, ...changed })).status, 409);
    }
    for (const extra of ['&mode=draft', '&workRef=' + workRef, '&workspace=' + encodeURIComponent(workspace)]) {
      assert.equal((await get(params, extra)).status, 400);
    }
    const db = gateway.organization.db;
    const denyCorrupt = async (sql, ...values) => {
      db.exec('SAVEPOINT corrupt');
      try {
        db.prepare(sql).run(...values);
        assert.equal((await get(params)).status, 409);
      } finally { db.exec('ROLLBACK TO corrupt; RELEASE corrupt'); }
    };
    await denyCorrupt('DELETE FROM research_sources WHERE issue=?', request.issue);
    const altered = structuredClone(prepared.snapshot);
    altered.files[0].content += ' tampered';
    await denyCorrupt('UPDATE research_sources SET snapshot=? WHERE issue=?', JSON.stringify(altered), request.issue);
    await denyCorrupt('UPDATE research_sources SET authorization=? WHERE issue=?', 'changed', request.issue);
    await denyCorrupt('UPDATE research_requests SET generation=generation+1 WHERE issue=?', request.issue);
    await denyCorrupt('UPDATE research_requests SET session_id=? WHERE issue=?', 'same-generation-other-session', request.issue);
    await denyCorrupt('UPDATE research_requests SET message_id=? WHERE issue=?', 'copy-of-grant', request.issue);
    await denyCorrupt('UPDATE works SET owner=? WHERE work_ref=?', 'development', workRef);
    await denyCorrupt('UPDATE works SET conversation_id=? WHERE work_ref=?', 'other-conversation', workRef);
    await denyCorrupt('UPDATE operations SET owner=? WHERE message_id=?', 'development', userMessageId);
    const turn = store.turn(userMessageId);
    for (const changed of [{ user: 'changed' }, { source: 'gateway' }, { selectedWorkRef: workRef }]) {
      store.updateTurn({ ...turn, ...changed });
      assert.equal((await get(params)).status, 409);
    }
    store.updateTurn(turn);
    const binding = store.sessionBinding();
    for (const changed of [{ status: 'replacing' }, { generation: binding.generation + 1 }, { dshSessionId: 'replacement-session' }]) {
      store.writeBinding({ ...binding, ...changed }, binding.revision);
      assert.equal((await get(params)).status, 409);
    }
    store.writeBinding(binding, binding.revision);
    gateway.organization.connectManager(undefined);
    assert.equal((await get(params)).status, 403);
    gateway.organization.connectManager(f.manager);
    f.runtime.config.workspace = join(workspace, 'system');
    assert.equal((await get(params)).status, 409);
    f.runtime.config.workspace = workspace;
    const file = join(workspace, 'scripts/rsi-metrics.mjs'), source = readFileSync(file);
    writeFileSync(file, 'private changed content');
    const stale = await get(params);
    assert.equal(stale.status, 409);
    assert.doesNotMatch(await stale.text(), /private changed content|jarvis-lifecycle-api|AssertionError|[a-f0-9]{64}/);
    writeFileSync(file, source);
    assert.equal((await get(params)).status, 200);
    const { revision } = await (await f.request('/tools')).json();
    assert.equal((await f.request('/tools', 'PUT', { revision, name: 'jarvis_work_query', allowed: false })).status, 200);
    assert.equal((await get(params)).status, 403);
  }
});

test('RSI suggestions expose only an authenticated, read-only investigation preview', async t => {
  const f = await fixture(t);
  const { config } = f.runtime;
  const { workspace } = config;
  f.runtime.gateway.connectOrganization(f.manager, join(workspace, 'organization-gateway.sqlite'));
  await f.manager.start('root');
  const path = '/rsi/suggestions';
  const get = async url => {
    const response = await f.request(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  const empty = { suggestions: [] };
  assert.deepEqual(await get(path), empty);
  const id = developmentFailure(workspace);
  const { text } = prepareResearch(workspace, id, false, false).request;
  assert.doesNotMatch(text, /private test name|private assertion|RSI-SOURCE|RSI-AUTO-REPAIR/);
  const state = await get('/state');
  for (let i = 0; i < 2; i++) assert.deepEqual(await get(path), { suggestions: [{ id, text }] });
  assert.equal(readFileSync(join(workspace, 'runs'), 'utf8'), 'xx');
  const after = await get('/state');
  assert.deepEqual(after.binding, state.binding);
  assert.deepEqual(after.turns, state.turns);
  assert.deepEqual((await f.runtime.gateway.organization.query({ operation: 'search' })).items, []);
  assert.equal(f.calls, 0);
  assert.equal((await f.request(path, 'POST')).status, 405);
  assert.equal((await f.request(path, 'GET', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  config.systemManagement = false;
  assert.deepEqual(await get(path), empty);
  delete config.systemManagement;
  delete config.workspace;
  assert.deepEqual(await get(path + '?workspace=' + encodeURIComponent(workspace)), empty);
  config.workspace = workspace;
  const { revision } = await get('/tools');
  const disabled = await f.request('/tools', 'PUT', { revision, name: 'jarvis_work_submit', allowed: false });
  assert.equal(disabled.status, 200);
  assert.deepEqual(await get(path), empty);
});

test('RSI suggestions recover only readable receipts from each accepted scope in the current daily session', async t => {
  let request;
  let submissions = 0;
  const f = await fixture(t, { async onUserMessage(agent, signal) {
    const receipt = await agent.ctx.tools.get('jarvis_work_submit').execute({
      operation: 'new', request: { quote: request.text, summary: request.summary },
    }, { agent, signal });
    assert.equal(receipt.status, 'queued');
  } });
  const { store, gateway, config } = f.runtime, { workspace } = config;
  const dbPath = join(workspace, 'organization-gateway.sqlite');
  gateway.connectOrganization(f.manager, dbPath);
  await f.manager.start('root');
  const forward = f.manager.gateway.bind(f.manager);
  f.manager.gateway = (owner, input, options) => {
    if (input.operation !== 'submit') return forward(owner, input, options);
    submissions++;
    const origin = input.origin, id = origin.userMessageId, workRef = 'JW-' + id;
    const identity = { deploymentId: 'root', principalId: 'local-user' };
    const ledger = new GatewayLedger(join(workspace, 'system/instances/root/state/jarvis-gateway.sqlite'), identity);
    try {
      ledger.enqueue({ id: 'command-' + id, workRef, origin, identity, receivedAt: origin.at, triggerId: 'trigger-' + id,
        threadId: 'thread-' + id, operation: 'new', hash: 'hash-' + id, references: [], ...input.input.request });
    } finally { ledger.close(); }
    return { status: 'queued', commandId: 'command-' + id, workRef, receivedAt: origin.at };
  };
  let id = developmentFailure(workspace, { reviewed: true });
  const expected = {};
  const check = async (works = expected) => {
    const page = await (await f.request('/rsi/suggestions')).json();
    const entry = { id, text: prepareResearch(workspace, id).request.text, sourceAvailable: true };
    if (Object.keys(works).length) {
      assert.deepEqual(page.binding, store.sessionBinding());
      entry.works = works;
    } else assert.equal(page.binding, undefined);
    assert.deepEqual(page.suggestions, [entry]);
  };
  await check();
  for (const mode of ['verify', 'investigate', 'draft', 'repair']) {
    request = prepareResearch(workspace, id, mode !== 'investigate', mode === 'investigate' ? 'verify' : mode).request;
    const turnId = 'received-' + mode;
    const response = await f.request('/chat', 'POST', { id: turnId, text: request.text });
    assert.equal(JSON.parse((await response.text()).trim().split('\n').at(-1)).turn.status, 'complete');
    expected[mode] = 'JW-' + turnId;
    await check();
  }
  const turns = store.turns();
  await gateway.organization.close();
  gateway.organization = undefined;
  gateway.connectOrganization(f.manager, dbPath);
  await check();
  const previous = id;
  id = developmentFailure(workspace, { reviewed: true });
  assert.notEqual(id, previous);
  await check();
  const turn = store.turn('received-draft');
  const { draft, ...other } = expected;
  store.updateTurn({ ...turn, gatewayReceipts: [] });
  await check(other);
  store.updateTurn({ ...turn, user: 'same issue claimed without original authorization' });
  await check(other);
  store.updateTurn(turn);
  const db = gateway.organization.db;
  for (const change of ['UPDATE works SET owner=\'legacy\' WHERE work_ref=?',
    'UPDATE research_requests SET generation=generation+1 WHERE work_ref=?',
    "UPDATE research_requests SET command_id='other-command' WHERE work_ref=?",
    "UPDATE research_requests SET received_at='other-receipt' WHERE work_ref=?",
    "UPDATE research_sources SET snapshot='{}' WHERE issue IN (SELECT issue FROM research_requests WHERE work_ref=?)",
    "UPDATE research_sources SET authorization='wrong scope' WHERE issue IN (SELECT issue FROM research_requests WHERE work_ref=?)"]) {
    db.exec('SAVEPOINT changed');
    try { db.prepare(change).run(draft); await check(other); }
    finally { db.exec('ROLLBACK TO changed; RELEASE changed'); }
  }
  const binding = store.sessionBinding();
  for (const changed of [{ conversationId: 'other-conversation' }, { generation: binding.generation + 1 },
    { dshSessionId: 'other-session' }, { status: 'replacing' }]) {
    store.writeBinding({ ...binding, ...changed }, binding.revision);
    await check({});
  }
  store.writeBinding(binding, binding.revision);
  const { revision } = await (await f.request('/tools')).json();
  assert.equal((await f.request('/tools', 'PUT', { revision, name: 'jarvis_work_query', allowed: false })).status, 200);
  await check({});
  assert.deepEqual(store.turns(), turns);
  assert.equal(submissions, 4);
  assert.equal(f.calls, 4);
});

test('RSI preview reads only the explicitly selected scope without submitting work', async t => {
  const f = await fixture(t);
  const { config } = f.runtime;
  const { workspace } = config;
  f.runtime.gateway.connectOrganization(f.manager, join(workspace, 'organization-gateway.sqlite'));
  await f.manager.start('root');
  const id = developmentFailure(workspace, { reviewed: true });
  const path = '/rsi/preview?id=' + id;
  const state = await (await f.request('/state')).json();
  const basic = prepareResearch(workspace, id).request.text;
  assert.doesNotMatch(basic, /RSI-SOURCE|RSI-VERIFY|RSI-AUTO-REPAIR/);
  assert.deepEqual(await (await f.request('/rsi/suggestions')).json(), { suggestions: [{ id, text: basic, sourceAvailable: true }] });
  for (const mode of ['verify', 'repair', 'draft']) {
    const response = await f.request(path + '&mode=' + mode);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const preview = await response.json();
    assert.deepEqual(preview, { id, mode, text: prepareResearch(workspace, id, true, mode).request.text });
    assert.equal(preview.text.includes('[RSI-DRAFT/metrics-v1]'), mode === 'draft');
    assert.equal(preview.text.includes('[RSI-AUTO-REPAIR/'), mode === 'repair');
    assert.doesNotMatch(preview.text, /spent >= units/);
  }
  const after = await (await f.request('/state')).json();
  assert.deepEqual(after.binding, state.binding);
  assert.deepEqual(after.turns, state.turns);
  assert.deepEqual((await f.runtime.gateway.organization.query({ operation: 'search' })).items, []);
  assert.equal(f.calls, 0);
});

test('RSI preview rejects ambiguous requests, lost access and stale evidence', async t => {
  const f = await fixture(t);
  const { config } = f.runtime;
  const { workspace } = config;
  f.runtime.gateway.connectOrganization(f.manager, join(workspace, 'organization-gateway.sqlite'));
  await f.manager.start('root');
  const id = developmentFailure(workspace, { reviewed: true });
  const preview = '/rsi/preview?';
  const query = 'id=' + id + '&mode=verify';
  const path = preview + query;
  assert.equal((await f.request(path, 'GET', undefined, { cookie: '' })).status, 401);
  assert.equal((await f.request(path, 'GET', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await f.request(path, 'POST')).status, 405);
  for (const invalid of [query + '&mode=repair', query + '&id=' + id, query + '&autoRepair=true',
    'id=' + id, 'mode=repair', 'id=' + id + '&mode=auto', 'id=' + id.toUpperCase() + '&mode=repair',
    'id=' + id.slice(1) + '&mode=verify']) {
    assert.equal((await f.request(preview + invalid)).status, 400, invalid);
  }
  config.systemManagement = false;
  assert.equal((await f.request(path)).status, 403);
  delete config.systemManagement;
  const file = join(workspace, 'scripts/rsi-metrics.mjs');
  const source = readFileSync(file);
  writeFileSync(file, 'private changed content');
  const stale = await f.request(path);
  assert.equal(stale.status, 409);
  assert.doesNotMatch(await stale.text(), /private changed content|jarvis-lifecycle-api|AssertionError|[a-f0-9]{64}/);
  writeFileSync(file, source);
  assert.equal((await f.request(path)).status, 200);
  const { revision } = await (await f.request('/tools')).json();
  assert.equal((await f.request('/tools', 'PUT', { revision, name: 'jarvis_work_submit', allowed: false })).status, 200);
  assert.equal((await f.request(path)).status, 403);
  assert.deepEqual((await f.runtime.gateway.organization.query({ operation: 'search' })).items, []);
  assert.equal(f.calls, 0);
});

test('daily HTTP admission follows the real instance lifecycle and preserves the original session across restart', { timeout: 15000 }, async t => {
  const f = await fixture(t), state = () => f.request('/state').then(response => response.json());
  const initial = await state();
  assert.equal(initial.instance.canChat, false);
  assert.equal((await f.request('/chat', 'POST', { id: 'stopped-first', text: 'do not run' })).status, 503);
  assert.equal(f.calls, 0);
  assert.equal((await f.request('/system/root/start', 'POST', { revision: 0 })).status, 200);
  const running = await state(); assert.equal(running.instance.canChat, true);
  const reply = await f.request('/chat', 'POST', { id: 'first-complete', text: 'hello' });
  assert.equal(reply.status, 200);
  assert.equal(JSON.parse((await reply.text()).trim().split('\n').at(-1)).turn.status, 'complete');
  const slow = f.request('/chat', 'POST', { id: 'stopped-partial', text: 'hold' }).then(response => response.text());
  await f.started;
  assert.equal((await f.request('/system/root/stop', 'POST', { revision: 0 })).status, 200);
  const partial = JSON.parse((await slow).trim().split('\n').at(-1)).turn;
  assert.equal(partial.status, 'stopped'); assert.equal(partial.assistant, 'retained partial');
  const stopped = await state();
  assert.equal(stopped.instance.phase, 'stopped'); assert.equal(stopped.instance.canChat, false);
  assert.equal(stopped.active, null); assert.equal(stopped.turns.length, 2);
  assert.equal((await f.request('/chat', 'POST', { id: 'stopped-partial', retry: true })).status, 503);
  assert.equal((await f.request('/notifications/retry', 'POST', {})).status, 503);
  assert.equal(f.calls, 2);
  assert.equal((await f.request('/system/root/start', 'POST', { revision: 0 })).status, 200);
  const resumed = await state();
  assert.equal(resumed.instance.canChat, true);
  assert.equal(resumed.binding.dshSessionId, initial.binding.dshSessionId);
  assert.deepEqual(resumed.turns, stopped.turns); assert.deepEqual(resumed.model, stopped.model);
  assert.ok(resumed.instance.generation > running.instance.generation);
  assert.equal(f.calls, 2, 'start must not replay old user turns');
  await f.request('/system/root/stop', 'POST', { revision: 0 });
  const previousOwner = (await state()).instance.runtimeId;
  await f.replaceManager();
  const reconnected = await state();
  assert.equal(reconnected.instance.canChat, false);
  assert.notEqual(reconnected.instance.runtimeId, previousOwner);
  assert.deepEqual(reconnected.turns, stopped.turns);
  assert.equal(f.calls, 2, 'host reconnection keeps a manually stopped instance closed');
});

test('DSH login protects directory queries and both views of the persisted reply', async t => {
  const brainName = '测试研发部负责人';
  let directoryReads = 0;
  const f = await fixture(t, { readOrganizationDirectory() {
    directoryReads++;
    return { organizations: [{ id: 'rd', brainName }] };
  } });
  await f.manager.start('root');
  const question = { id: 'authenticated-directory', text: '研发交给谁？' };
  const response = await f.request('/chat', 'POST', question);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
  const reply = JSON.parse((await response.text()).trim().split('\n').at(-1)).turn;
  assert.equal(reply.assistant, brainName);
  assert.equal((await (await f.request('/state')).json()).turns[0].assistant, brainName);
  assert.equal((await (await f.request('/notifications?cursor=0')).json()).items[0].turn.assistant, brainName);
  assert.equal((await f.request('/chat', 'POST', { ...question, id: 'missing-csrf' }, { 'x-jarvis-csrf': '' })).status, 403);

  const protectedRoutes = [
    ['/rsi/suggestions'],
    ['/chat', 'POST', { ...question, id: 'unauthenticated-directory' }], ['/state'], ['/notifications?cursor=0'],
    ['/notifications/retry', 'POST', {}], ['/stop', 'POST', { id: question.id }], ['/conversation', 'DELETE'],
  ];
  for (const rejection of [401, 403, 503]) {
    if (rejection === 403) f.ctx.connection.requestRejection = () => 403;
    if (rejection === 503) delete f.ctx.connection.requestRejection;
    for (const [path, method, body] of protectedRoutes) {
      const rejected = await f.request(path, method, body, { cookie: '' });
      assert.equal(rejected.status, rejection, path);
      assert.match(rejected.headers.get('content-type'), /application\/json/);
      const payload = await rejected.json();
      assert.deepEqual(Object.keys(payload), ['error']);
      assert.ok(!payload.error.includes(brainName));
    }
  }
  assert.equal(f.calls, 1);
  assert.equal(directoryReads, 1);
  assert.deepEqual(f.runtime.store.turns().map(turn => turn.id), [question.id]);
  assert.equal((await f.request('/health', 'GET', undefined, { cookie: '' })).status, 200);
});

test('daily HTTP stays available while Worker settings wait, freezes only during switching, and still refuses stopped input', { timeout: 15000 }, async t => {
  const f = await fixture(t), state = () => f.request('/state').then(response => response.json());
  await f.manager.start('root');
  const original = await state();
  await f.manager.holdCapabilities(['root'], 'http-worker-settings');
  const waiting = await state();
  assert.equal(waiting.instance.canChat, true);
  assert.equal(waiting.instance.capabilityHold.frozen, false);
  const response = await f.request('/chat', 'POST', { id: 'http-while-waiting', text: 'a normal conversation' });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse((await response.text()).trim().split('\n').at(-1)).turn.status, 'complete');
  await f.manager.freezeCapabilityWork(['root'], 'http-worker-settings');
  assert.equal((await state()).instance.canChat, false);
  assert.equal((await f.request('/chat', 'POST', { id: 'http-while-frozen', text: 'must wait' })).status, 409);
  assert.equal(f.calls, 1);
  await f.manager.unfreezeCapabilityWork(['root'], 'http-worker-settings');
  assert.equal((await state()).instance.canChat, true);
  const resumed = await f.request('/chat', 'POST', { id: 'http-after-unfreeze', text: 'another normal conversation' });
  assert.equal(resumed.status, 200); await resumed.text();
  assert.equal(f.calls, 2);
  assert.equal((await state()).binding.dshSessionId, original.binding.dshSessionId);
  await f.manager.releaseCapabilities(['root'], 'http-worker-settings');
  await f.manager.stop('root');
  assert.equal((await f.request('/chat', 'POST', { id: 'http-truly-stopped', text: 'must not run' })).status, 503);
  assert.equal(f.calls, 2);
});
