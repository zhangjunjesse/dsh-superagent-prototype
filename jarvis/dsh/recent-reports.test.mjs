import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayLedger, key } from '../../lib/jarvis-gateway.js';
import { Store as CoreStore } from '../../lib/process-runtime.js';
import { Store } from '../store.mjs';
import { TaskVisibility } from './task-visibility.mjs';
import { readRecentReports } from './recent-reports.mjs';
import { recentReportsReadName as name, brainDirectToolNames, readCapabilityDefinitions } from './read-capabilities.mjs';
import { JarvisRuntime } from './runtime.mjs';
import { GlobalCredentials } from './credentials.mjs';
import { fixedDailyInstructions } from './prompts.mjs';

const at = '2026-12-23T12:00:00.000Z', later = '2026-12-24T12:00:00.000Z';
const matter = { id: 'm-1', title: '产品发布', projectId: 'p-1', status: 'active', shortSub: '等待复核',
  updatedAt: at, workRefs: ['JW-release'], timeline: [{ at, text: '已准备打包' }], decisions: [{ at: later, title: '版本', chosen: '采用新版' }] };
const data = matters => ({ projects: [{ id: 'p-1', name: 'Atlas' }], matters });
const memory = matters => ({ store: { setting: () => ({ value: data(matters) }) } });

function fixture(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'recent-reports-'));
  const store = new Store(':memory:'), { conversationId } = store.initializeSessionBinding();
  const state = id => join(rootDir, 'instances', id, 'state');
  for (const id of ['root', 'studio']) mkdirSync(state(id), { recursive: true });
  const ledger = new GatewayLedger(join(state('root'), 'jarvis-gateway.sqlite'), { deploymentId: 'test', principalId: 'user' });
  const root = new CoreStore(join(state('root'), 'orchestrator.sqlite'));
  const studio = new CoreStore(join(state('studio'), 'orchestrator.sqlite'));
  t.after(() => { ledger.close(); root.close(); studio.close(); store.close(); rmSync(rootDir, { force: true, recursive: true }); });
  const calls = [];
  const instances = [{ instanceId: 'root', phase: 'running' }, { instanceId: 'studio', phase: 'stopped' }];
  const manager = new Proxy({ status: () => ({ instances }) }, {
    get(target, property) {
      if (property !== 'status') calls.push(property);
      return target[property];
    },
  });
  const system = { rootDir, manager, autoWakeChildren: true, nodes: [
    { id: 'root', name: '集团' }, { id: 'studio', name: '设计部', parent: 'root' },
  ] };
  const tasks = new TaskVisibility({ runtime: { store }, system });
  const deps = { store, tasks, conversationId, organizationId: 'root' };

  function ticket(id, summary) {
    return { id, title: id, decisionId: 'decision-' + id, inputs: [], undelivered: [], channels: [],
      origin: { triggerId: 'trigger-' + id }, execution: { name: 'Worker' }, createdAt: at, updatedAt: later,
      assignments: [{ id: 'a-' + id, state: 'running', startedAt: at, createdAt: at,
        ...(summary && { report: { summary, at: later, state: 'progress' } }) }] };
  }
  function work(id, summary, conversation = conversationId) {
    const workRef = 'JW-' + id, task = ticket(id, summary);
    const command = { id: 'cmd-' + id, workRef, triggerId: task.origin.triggerId, threadId: id, hash: id,
      identity: { deploymentId: 'test', principalId: 'user' }, operation: 'new', receivedAt: at,
      summary: id, quote: '不应返回的用户原文', references: [], origin: { conversationId: conversation, source: 'user',
        userMessageId: 'user-' + id, text: id, at } };
    ledger.enqueue(command);
    ledger.settle(command.id, { commandId: command.id, payloadHash: id, triggerId: command.triggerId, outcome: 'applied', ticketId: id, at });
    root.tickets.save(task);
    return task;
  }
  function delegate() {
    const parent = work('release'), child = ticket('draft', 'Preview 已导出 token=private-value');
    const request = { targetInstanceId: 'studio', parentTicketId: parent.id, parentAssignmentId: parent.assignments[0].id,
      parentDecisionId: parent.decisionId, delegationId: 'design', path: ['root'], operation: 'submit', commandId: 'submit' };
    child.mandate = { basis: { via: 'delegation', delegation: { ...request, parentInstanceId: 'root' } } };
    studio.tickets.save(child);
    const artifacts = Array.from({ length: 10 }, (_, i) => {
      const title = 'draft-' + i + '.png', url = '/jarvis/api/system/studio/artifacts/draft/' + title;
      return { instanceId: 'studio', ticketId: child.id, title, url, downloadUrl: url + '?download=1' };
    });
    const snapshot = { ...request, childInstanceId: 'studio', ticketId: child.id, assignmentId: child.assignments[0].id,
      status: 'running', artifacts, receipts: {} };
    root.set('process-delegation:route:' + parent.origin.triggerId, 'studio');
    root.set('process-delegation:out:' + key(parent.id, request.parentAssignmentId), { request, snapshot });
    store.save('projects-matters', 0, data([{ ...matter, conversationId }]));
  }
  return { deps, calls, instances, work, delegate, store, changes: () =>
    [store, root, studio, ledger].map(s => s.db.prepare('SELECT total_changes() AS n').get().n) };
}

test('real TaskVisibility reads stopped and live departments without wakeups, mutations or unverified files', t => {
  const f = fixture(t);
  f.delegate();
  const before = f.changes();
  const times = [];
  for (const phase of ['stopped', 'running']) {
    f.instances[1].phase = phase;
    const start = performance.now();
    const { items } = readRecentReports(f.deps);
    times.push(performance.now() - start);
    assert.equal(items.length, 1);
    const [item] = items;
    assert.equal(item.availability, phase === 'running' ? 'live' : 'stored');
    assert.equal(item.department, '设计部');
    assert.equal(item.matterTitle, matter.title);
    assert.equal(item.projectName, 'Atlas');
    assert.equal(item.workRef, 'JW-release');
    assert.equal(item.updatedAt, later);
    assert.equal(item.reportSummary, 'Preview 已导出 token=[REDACTED]');
    assert.deepEqual(item.recentNotes, ['版本，采用新版', '已准备打包']);
    assert.equal(item.artifactCount, 10);
    assert.deepEqual(item.artifacts, Array.from({ length: 8 }, (_, i) => 'draft-' + i + '.png'));
    assert.doesNotMatch(JSON.stringify(item), /private-value|用户原文|\/jarvis\/api|downloadUrl/);
  }
  t.diagnostic('lookup latency (ms), stopped and running: ' + times.map(n => n.toFixed(2)).join(', '));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.changes(), before);
});

test('a slow list still gets the first verified detail and marks remaining coverage partial', t => {
  const f = fixture(t);
  f.delegate();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const list = f.deps.tasks.list.bind(f.deps.tasks);
  t.mock.method(f.deps.tasks, 'list', query => {
    const page = list(query);
    now += 40;
    return page;
  });
  f.store.notification({ id: 'notification:older', role: 'assistant', source: 'gateway',
    conversationId: f.deps.conversationId, workRefs: ['JW-older'], assistant: '较早的汇报', createdAt: at });
  const result = readRecentReports(f.deps);
  assert.equal(result.items[0].artifactCount, 10);
  assert.equal(result.items[1].reportSummary, '较早的汇报');
  assert.equal(result.partial, true);
});

test('all filters intersect, matching is case-insensitive and a department cannot override its scope', t => {
  const f = fixture(t);
  f.delegate();
  f.work('extra', '其他汇报');
  for (const query of ['产品', 'ATLas', '设计部', 'jw-RELEASE', 'preview', '复核', '打包', '采用新版']) {
    assert.deepEqual(readRecentReports(f.deps, { query }).items.map(r => r.workRef), ['JW-release']);
  }
  const all = { projectId: 'p-1', matterId: 'm-1', workRef: 'JW-release', organizationId: 'studio' };
  assert.equal(readRecentReports(f.deps, all).items.length, 1);
  for (const key of Object.keys(all)) assert.deepEqual(readRecentReports(f.deps, { ...all, [key]: 'other' }).items, []);
  const narrow = { ...f.deps, organizationId: 'studio' };
  assert.deepEqual(readRecentReports(narrow).items.map(i => i.department), ['设计部']);
  assert.deepEqual(readRecentReports(narrow, { organizationId: 'root' }).items, []);
});

test('only current or explicitly linked tasks qualify, never an arbitrary reference or inconsistent or ambiguous link', t => {
  const { deps, work, store } = fixture(t);
  work('mine', '当前对话');
  work('trusted', '项目记录', 'old');
  work('foreign', 'private foreign report', 'foreign');
  work('mismatch', 'private mismatch', 'different');
  work('ambiguous', 'private duplicate', 'old');
  store.save('projects-matters', 0, data([
    { ...matter, conversationId: 'old', workRefs: ['JW-trusted', 'JW-mismatch', 'JW-ambiguous'] },
    { ...matter, id: 'm-2', workRefs: ['JW-ambiguous'] },
  ]));
  const all = readRecentReports(deps);
  assert.doesNotMatch(JSON.stringify(all), /private|JW-foreign/);
  assert.ok(all.items.some(i => i.reportSummary === '当前对话' && i.matterId === null));
  assert.ok(all.items.some(i => i.reportSummary === '项目记录' && i.matterId === matter.id));
  assert.deepEqual(readRecentReports(deps, { workRef: 'JW-foreign' }).items, []);
  assert.deepEqual(readRecentReports(deps, { query: 'private' }).items, []);
  const historical = readRecentReports({ ...deps, conversationId: undefined });
  assert.doesNotMatch(JSON.stringify(historical), /private|JW-mine|JW-foreign/);
  assert.ok(historical.items.some(i => i.reportSummary === '项目记录'));
});

test('gateway fallback accepts only a single current work reference, never ordinary chat or quoted files', t => {
  const { deps, store } = fixture(t);
  const turn = { source: 'gateway', role: 'assistant', conversationId: deps.conversationId, createdAt: later,
    workRefs: [{ workRef: 'JW-missing' }], artifacts: [{ title: 'forged' }], assistant: '已提交 Bearer abc12345' };
  store.notification({ ...turn, id: 'notification:1' });
  store.notification({ ...turn, id: 'notification:2', conversationId: 'other', assistant: 'private' });
  store.notification({ ...turn, id: 'notification:3', workRefs: ['JW-missing', 'JW-other'], assistant: 'unrelated' });
  store.addTurn({ ...turn, id: 'user', source: 'user', assistant: 'chat' });
  const { items } = readRecentReports(deps);
  assert.equal(items.length, 1);
  assert.equal(items[0].availability, 'stored');
  assert.equal(items[0].reportSummary, '已提交 [REDACTED AUTHORIZATION]');
  assert.deepEqual(items[0].artifacts, []);
  assert.doesNotMatch(JSON.stringify(items), /abc12345|forged|private|unrelated|chat/);
});

test('missing settings, missing SQLite and empty stores degrade to available matter notes', t => {
  assert.deepEqual(readRecentReports({}), { items: [] });
  const { store, deps } = fixture(t);
  assert.deepEqual(readRecentReports(deps), { items: [] });
  const tasks = new TaskVisibility({ runtime: { store }, system: { nodes: [{ id: 'root' }] } });
  store.save('projects-matters', 0, data([matter]));
  const [item] = readRecentReports({ ...deps, tasks }).items;
  assert.equal(item.availability, 'matter-only');
  assert.equal(item.reportSummary, matter.shortSub);
  assert.equal(item.statusLabel, '进行中');
  assert.deepEqual(readRecentReports({ tasks, store: { setting() { throw Error('missing'); } } }).items, []);
});

test('schema and runtime reject invalid arguments and keep a bounded newest-first result', () => {
  assert.equal(name, 'jarvis_recent_reports_read');
  assert.ok(brainDirectToolNames.includes(name));
  const { parameters } = readCapabilityDefinitions.find(tool => tool.name === name);
  assert.equal(parameters.additionalProperties, false);
  assert.equal(parameters.properties.limit.default, 5);
  const deps = memory(Array.from({ length: 15 }, (_, i) => ({ ...matter, id: 'm-' + i, workRefs: [],
    updatedAt: new Date(Date.parse(at) + i * 1000).toISOString() })));
  assert.equal(readRecentReports(deps).items.length, 5);
  assert.equal(readRecentReports(deps, { limit: 100 }).items.length, 10);
  for (const limit of [-3, 0, 1]) assert.deepEqual(readRecentReports(deps, { limit }).items.map(i => i.matterId), ['m-14']);
  for (const key of ['query', 'workRef', 'projectId', 'matterId', 'organizationId']) {
    const max = key === 'query' ? 120 : 80;
    assert.equal(parameters.properties[key].maxLength, max);
    for (const value of [123, 'x'.repeat(max + 1)]) assert.throws(() => readRecentReports(deps, { [key]: value }), /查询条件/);
  }
  for (const args of [null, [], { limit: 2.3 }, { limit: '1' }, { conversationId: 'other' }, { __proto__: { limit: 1 } }])
    assert.throws(() => readRecentReports(deps, args));
});

test('redact every source before matching and clipping, including department, artifact and decision text', () => {
  const token = 'ghp_veryprivatevalue', ref = 'JW-release';
  const task = { workRef: ref, conversationId: 'current', title: token, status: token, statusLabel: token,
    execution: { instanceId: 'design', name: token }, progress: { summary: token + ' ' + '文'.repeat(1500) },
    delegations: [{ artifacts: [{ title: token + '.txt', url: 'internal' }] }] };
  const store = { setting: () => ({ value: { projects: [{ id: 'p-1', name: token }], matters: [{
    ...matter, title: token, shortSub: token, needAction: token,
    timeline: [{ at, text: token + '文'.repeat(250) }], decisions: [{ at: later, title: token, chosen: token }],
  }] } }) };
  const deps = { store, conversationId: 'current', tasks: { list: () => ({ items: [task] }) } };
  const result = readRecentReports(deps);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.deepEqual(readRecentReports(deps, { query: token }).items, []);
  const [item] = result.items;
  for (const field of ['matterTitle', 'projectName', 'status', 'statusLabel', 'department']) assert.equal(item[field], '[REDACTED]');
  assert.equal(item.reportSummary.length, 1200);
  assert.equal(item.truncated, true);
  assert.deepEqual(item.artifacts, ['[REDACTED].txt']);
  assert.equal(item.recentNotes[0], '[REDACTED]，[REDACTED]');
  assert.equal(item.recentNotes[1].length, 200);
});

test('JSON size includes escape sequences and the three newest notes come from both sources', () => {
  const deps = memory(Array.from({ length: 10 }, (_, i) => ({ ...matter, id: 'm-' + i, workRefs: [],
    shortSub: '"'.repeat(1500), timeline: [{ at, text: '一'.repeat(300) }, { at, text: '二' }, { at, text: '三' }] })));
  const result = readRecentReports(deps, { limit: 10 });
  assert.ok(JSON.stringify(result).length <= 16000);
  assert.equal(result.partial, true);
  assert.ok(result.items.length > 0);
  for (const item of result.items) {
    assert.equal(item.reportSummary.length, 1200);
    assert.equal(item.truncated, true);
    assert.deepEqual(item.recentNotes, ['版本，采用新版', '一'.repeat(200), '二']);
  }
});

test('global post-execute hook blocks opaque saved values in structured and rendered reports', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let record;
  const credentials = new GlobalCredentials(store, () => ({ readRecord: () => record,
    modifyRecord: async (_, modify) => (record = await modify(record)) }));
  const secret = 'unrecognizable-test-value';
  await credentials.save({ action: 'create', name: 'TEST_KEY', description: '测试', value: secret, revision: 0 });
  const hooks = new Map();
  credentials.install({ on: (key, handler) => hooks.set(key, handler) }, undefined, fixedDailyInstructions());
  const execute = hooks.get('tools/post-execute');
  const value = readRecentReports(memory([{ ...matter, shortSub: secret }]));
  assert.equal(value.items[0].reportSummary, secret);
  for (const result of [{ value }, { content: [{ type: 'text', text: JSON.stringify(value) }] }]) {
    const blocked = await execute({ name }, result, () => assert.fail('private result passed to next handler'));
    assert.equal(blocked.kind, 'block');
    assert.ok(!JSON.stringify(blocked).includes(secret));
  }
  assert.equal((await execute({ name }, { value: { items: [] } }, () => ({ kind: 'allow' }))).kind, 'allow');
});

test('registered tool requires the current persisted foreground input and rechecks access after the read', async t => {
  const hooks = new Map(), tools = new Map(), calls = [];
  const on = (key, fn) => { hooks.set(key, fn); return () => hooks.delete(key); };
  const ctx = { get: () => undefined, on, tools: { get: () => undefined }, sessionPersistence: { flush() {} } };
  let pending;
  const runtime = new JarvisRuntime(ctx, { dataFile: ':memory:' }, { readRecentReports: (args, origin) => {
    calls.push({ args, origin });
    return pending?.promise ?? readRecentReports({ store: runtime.store, conversationId: origin.conversationId }, args);
  } });
  t.after(() => { runtime.active = null; return runtime.close(); });
  const binding = runtime.store.sessionBinding();
  const turn = { id: 'request', user: '上次汇报说了什么？', requestId: 'rpc', source: 'user', ...binding };
  runtime.store.addTurn(turn);
  runtime.store.save('projects-matters', 0, data([matter]));
  const events = [{ type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', surfaceOp: 'append',
    data: { source: { kind: 'user', rpcId: turn.requestId } } }];
  const agent = { id: binding.dshSessionId, whenIdle() {}, session: { snapshotEvents: () => events },
    ctx: { on, systemPrompt: { section: () => () => {} }, tools: { schemas: () => [...tools.values()],
      register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); }, guard: () => () => {} } } };
  runtime.decorate(agent);
  const definition = tools.get(name);
  assert.ok(definition);
  assert.equal(runtime.tools().tools.find(tool => tool.name === name).kind, 'direct_read');
  const execute = (owner = agent, signal) => definition.execute({ query: '发布' }, { agent: owner, signal });
  const visible = async () => (await hooks.get('system-prompt/assemble')({}, { scope: agent, signal: new AbortController().signal },
    () => ({ tools: [definition] }))).tools.length;
  await assert.rejects(execute(), { status: 403 });
  runtime.active = { kind: 'background', turn };
  assert.equal(await visible(), 0);
  assert.doesNotMatch(runtime.promptSettings.snapshot('background').effectiveText, /jarvis_recent_reports_read/);
  await assert.rejects(execute(), { status: 403 });
  runtime.active = { kind: 'user', turn };
  assert.equal(await visible(), 1);
  await assert.rejects(execute({ ...agent }), { status: 403 });
  events.push({ type: 'user/message', data: { source: { kind: 'jarvis-gateway' } } });
  await assert.rejects(execute(), { status: 403 });
  events.pop();
  assert.equal(calls.length, 0);
  assert.equal((await execute()).items[0].matterId, matter.id);
  assert.equal(calls[0].origin.conversationId, binding.conversationId);
  assert.deepEqual(calls[0].args, { query: '发布' });
  pending = Promise.withResolvers();
  const stale = execute();
  runtime.active = { kind: 'user', turn };
  pending.resolve({ items: [] });
  await assert.rejects(stale, { status: 403 });
  pending = Promise.withResolvers();
  const controller = new AbortController(), cancelled = execute(agent, controller.signal);
  controller.abort();
  pending.resolve({ items: [] });
  await assert.rejects(cancelled, { name: 'AbortError' });
  runtime.active = null;
  runtime.saveTool({ name, allowed: false, revision: 0 });
  runtime.active = { kind: 'user', turn };
  assert.equal(await visible(), 0);
  await assert.rejects(execute(), { status: 403 });
  assert.doesNotMatch(runtime.promptSettings.snapshot().effectiveText, /jarvis_recent_reports_read/);
});

for (const retired of [false, true]) test(`check ${retired ? 'retired' : 'active'} credentials before each output boundary`, async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let record;
  const provider = { readRecord: () => record, modifyRecord: async (_, modify) => (record = await modify(record)) };
  const credentials = new GlobalCredentials(store, () => provider);
  const secret = 'abcdefghijklmnopqrstuv';
  assert.equal(secret.length, 22);
  await credentials.save({ action: 'create', name: 'REPORT_KEY', description: '测试', value: secret, revision: 0 });
  if (retired) await credentials.save({ action: 'remove', name: 'REPORT_KEY', revision: 1 });
  const reopened = new GlobalCredentials(store, () => provider);
  const includesSecret = values => reopened.includesSecret(values);
  const crossing = max => '甲'.repeat(max - 11) + secret;
  const conversationId = 'current';
  const task = { workRef: 'JW-release', conversationId, execution: { instanceId: 'studio', name: '设计部' } };
  const read = (item, linked = matter, projectName = 'Atlas') => readRecentReports({
    store: { setting: () => ({ value: { projects: [{ id: 'p-1', name: projectName }], matters: [linked] } }) },
    tasks: { list: () => ({ items: [{ ...task, ...item }] }) }, conversationId, includesSecret,
  });
  const blocked = { code: 'JARVIS_CREDENTIAL_PROTECTED', status: 403 };
  for (const length of [1200, 1201, 1211]) {
    const summary = '文'.repeat(length - secret.length) + secret;
    await assert.rejects(read({ progress: { summary } }), blocked);
  }
  await assert.rejects(read({ acceptance: { summary: crossing(1200) } }), blocked);
  await assert.rejects(read({}, { ...matter, title: crossing(200) }), blocked);
  await assert.rejects(read({}, { ...matter, timeline: [{ at, text: crossing(200) }] }), blocked);
  await assert.rejects(read({}, { ...matter, decisions: [{ at, chosen: crossing(200) }] }), blocked);
  await assert.rejects(read({}, matter, crossing(100)), blocked);
  await assert.rejects(read({ execution: { instanceId: 'studio', name: crossing(120) } }), blocked);
  await assert.rejects(read({ delegations: [{ artifacts: [{ title: crossing(120) + '.txt', url: 'file' }] }] }), blocked);
  const safe = await read({ progress: { summary: '文'.repeat(1201) } });
  assert.equal(safe.items[0].reportSummary.length, 1200);
  assert.equal(safe.items[0].truncated, true);
});

test('credential checks fail closed on synchronous matches and unavailable providers', async () => {
  for (const includesSecret of [() => true, async () => { throw Error('private provider details'); }]) {
    await assert.rejects(readRecentReports({ ...memory([matter]), includesSecret }), error =>
      error.code === 'JARVIS_CREDENTIAL_PROTECTED' && !error.message.includes('private'));
  }
  const reports = await readRecentReports({ ...memory([matter]), includesSecret: () => false });
  assert.equal(reports.items.length, 1);
});

test('invalid and ambiguous matter links cannot trigger a historical read or return matter-only data', () => {
  let calls = 0;
  const tasks = { detailByRef() { calls++; } };
  for (const invalid of [{ id: 1 }, { title: {} }, { id: '  ' }, { title: '\t' }]) {
    const deps = { ...memory([{ ...matter, ...invalid }]), tasks };
    assert.deepEqual(readRecentReports(deps).items, []);
  }
  const deps = { ...memory([matter, { ...matter, id: 'm-2', projectId: 'p-2' }]), tasks };
  for (const args of [{}, { matterId: 'm-1' }, { projectId: 'p-2' }, { workRef: 'JW-release' }])
    assert.deepEqual(readRecentReports(deps, args).items, []);
  assert.equal(calls, 0);
});

test('a mismatched conversation or missing or different task matter cannot fall back to a matter record', () => {
  const linked = { ...matter, conversationId: 'original' };
  const task = { workRef: 'JW-release', conversationId: 'original', matter: { id: linked.id }, progress: { summary: '项目结果' } };
  const read = detail => readRecentReports({ ...memory([linked]), conversationId: 'current',
    tasks: { detailByRef: () => detail } }, { matterId: linked.id });
  for (const detail of [null, { ...task, conversationId: 'other' }, { ...task, matter: undefined }, { ...task, matter: { id: 'm-2' } }])
    assert.deepEqual(read(detail).items, []);
  assert.equal(read(task).items[0].reportSummary, '项目结果');
  const same = { ...memory([linked]), conversationId: 'original' };
  for (const mismatch of [{ conversationId: 'other' }, { matter: { id: 'm-2' } }, { matter: null }]) {
    const tasks = { detailByRef: () => ({ ...task, ...mismatch }) };
    assert.deepEqual(readRecentReports({ ...same, tasks }, { workRef: task.workRef }).items, []);
  }
});

test('corrupt notification JSON is isolated while valid current reports stay searchable', t => {
  const { deps, store } = fixture(t);
  const add = id => store.notification({ source: 'gateway', role: 'assistant', id: 'notification:' + id,
    conversationId: deps.conversationId, workRefs: ['JW-' + id], assistant: '正常汇报' + id, createdAt: at });
  add('one');
  store.db.prepare('INSERT INTO turns(id,value) VALUES (?,?)').run('notification:broken', '{"bad":');
  add('two');
  const result = readRecentReports(deps, { query: '正常汇报' });
  assert.equal(result.partial, true);
  assert.deepEqual(result.items.map(i => i.reportSummary).sort(), ['正常汇报one', '正常汇报two']);
});

test('hidden action and matter directives are excluded from notification summaries and search', t => {
  const { deps, store } = fixture(t);
  store.notification({ source: 'gateway', role: 'assistant', id: 'notification:actions', conversationId: deps.conversationId,
    workRefs: ['JW-release'], createdAt: at, assistant: ['已完成核查', '```jarvis-matter', '{"title":"hidden-matter"}', '```',
      '```jarvis-actions', '{"actions":[{"label":"hidden-action"}]}', '```'].join('\r\n') });
  assert.equal(readRecentReports(deps).items[0].reportSummary, '已完成核查');
  for (const query of ['hidden-action', 'hidden-matter', 'jarvis-actions', 'jarvis-matter'])
    assert.deepEqual(readRecentReports(deps, { query }).items, []);
});

test('organization filters prefer the matching department report over the root review and other departments', () => {
  const task = { conversationId: 'current', workRef: 'JW-release', organization: { instanceId: 'root' },
    execution: { instanceId: 'studio', name: '设计部' }, acceptance: { summary: '集团验收意见' },
    progress: { organizationId: 'studio', summary: '设计部原始答复' },
    delegations: [{ to: { instanceId: 'qa', name: '测试部' }, report: { organizationId: 'qa', summary: '测试部原始答复' } }] };
  const deps = { conversationId: task.conversationId, tasks: { list: () => ({ items: [task] }) } };
  assert.equal(readRecentReports(deps).items[0].reportSummary, '集团验收意见');
  assert.equal(readRecentReports(deps, { organizationId: 'studio' }).items[0].reportSummary, '设计部原始答复');
  assert.equal(readRecentReports(deps, { organizationId: 'qa' }).items[0].reportSummary, '测试部原始答复');
  assert.deepEqual(readRecentReports(deps, { organizationId: 'studio', query: '集团验收意见' }).items, []);
  task.delegations.push({ to: task.execution, report: task.progress });
  task.progress = { organizationId: 'root', summary: '集团进展' };
  assert.equal(readRecentReports(deps, { organizationId: 'studio' }).items[0].reportSummary, '设计部原始答复');
});

test('notification credentials ending in a space are checked before trimming, including after removal', async t => {
  const { deps, store } = fixture(t);
  let record;
  const credentials = new GlobalCredentials(store, () => ({ readRecord: () => record,
    modifyRecord: async (_, modify) => (record = await modify(record)) }));
  const secret = 'A'.repeat(21) + ' ';
  await credentials.save({ action: 'create', name: 'REPORT_KEY', description: '测试', value: secret, revision: 0 });
  store.notification({ source: 'gateway', role: 'assistant', id: 'notification:space', conversationId: deps.conversationId,
    workRefs: ['JW-space'], assistant: '进展 ' + secret, createdAt: at });
  const read = () => readRecentReports({ ...deps, includesSecret: values => credentials.includesSecret(values) });
  await assert.rejects(read(), { code: 'JARVIS_CREDENTIAL_PROTECTED' });
  await credentials.save({ action: 'remove', name: 'REPORT_KEY', revision: 1 });
  await assert.rejects(read(), { code: 'JARVIS_CREDENTIAL_PROTECTED' });
});

test('a second owner with an empty title still makes a work reference ambiguous', () => {
  const workRef = 'JW-x', conversationId = 'here';
  const linked = { ...matter, id: 'm-x', workRefs: [workRef] };
  const deps = memory([linked, { ...linked, id: 'm-empty', title: '' }]);
  assert.deepEqual(readRecentReports(deps).items, []);
  const tasks = { list: () => ({ items: [{ conversationId, workRef, title: '对话中的任务' }] }) };
  const current = { ...deps, tasks, conversationId };
  const { items } = readRecentReports(current);
  assert.equal(items.length, 1);
  assert.equal(items[0].matterId, null);
  assert.deepEqual(readRecentReports(current, { matterId: linked.id }).items, []);
});

test('a scoped 404 cannot link a current notification to a task from another conversation', t => {
  const { deps, store, work } = fixture(t);
  work('conflict', 'private report', 'elsewhere');
  const workRef = 'JW-conflict', matterId = 'm-conflict';
  store.save('projects-matters', 0, data([{ ...matter, id: matterId, workRefs: [workRef] }]));
  store.notification({ source: 'gateway', role: 'assistant', id: 'notification:conflict', conversationId: deps.conversationId,
    workRefs: [workRef], assistant: '当前通知', createdAt: at });
  assert.throws(() => deps.tasks.detail(workRef, { conversationId: deps.conversationId }), { status: 404 });
  assert.equal(deps.tasks.detailByRef(workRef).conversationId, 'elsewhere');
  const { items } = readRecentReports(deps);
  assert.equal(items.length, 1);
  assert.equal(items[0].matterId, null);
  assert.equal(items[0].reportSummary, '当前通知');
  assert.deepEqual(readRecentReports(deps, { matterId }).items, []);
  assert.doesNotMatch(JSON.stringify(items), /private report|m-conflict|matter-only/);
});

test('both progress and notifications hide list-prefixed backtick and tilde directives from output and search', () => {
  const conversationId = 'here';
  const summary = ['可见进展', '- ``` jarvis-actions', '{"label":"hidden-action"}', '  ```',
    '1. ~~~  jarvis-matter', '{"title":"hidden-matter"}', '   ~~~', '结束说明',
    '* ~~~ jarvis-actions', 'hidden-unfinished'].join('\r\n');
  const tasks = { list: () => ({ items: [{ workRef: 'JW-progress', conversationId, progress: { summary } }] }) };
  const store = { turns: () => [{ source: 'gateway', conversationId, workRefs: ['JW-turn'], assistant: summary }] };
  const deps = { tasks, store, conversationId };
  const { items } = readRecentReports(deps, { query: '结束说明' });
  assert.equal(items.length, 2);
  for (const item of items) assert.equal(item.reportSummary.replace(/\s+/g, ' '), '可见进展 结束说明');
  for (const query of ['hidden-action', 'hidden-matter', 'hidden-unfinished', 'jarvis-actions', 'jarvis-matter'])
    assert.deepEqual(readRecentReports(deps, { query }).items, []);
});
