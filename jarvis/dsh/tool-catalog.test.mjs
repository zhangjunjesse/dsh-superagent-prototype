import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context, Service } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolRuntime, assertObjectJsonSchema, defineTool } from '@deepseek-ai/dsh-tools';
import { JarvisRuntime } from './runtime.mjs';
import { SystemControl } from '../process-runtime/control.mjs';

function removeFixture(directory) {
  const absolute = resolve(directory), prefix = resolve(tmpdir()) + sep + 'jarvis-tool-catalog-';
  assert.ok(absolute.startsWith(prefix), 'recursive cleanup stays inside its verified temporary fixture');
  rmSync(absolute, { recursive: true, force: true });
}

// Reproduction can select a saved baseline without ever replacing the shared runtime file.
let Runtime = JarvisRuntime;
if (process.env.JARVIS_TOOL_CATALOG_RUNTIME) {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-tool-catalog-module-'));
  after(() => removeFixture(directory));
  symlinkSync(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(directory, 'node_modules'), 'junction');
  symlinkSync(fileURLToPath(new URL('../../lib/', import.meta.url)), join(directory, 'lib'), 'junction');
  for (const name of ['dsh/runtime.mjs', 'dsh/self-update-service.mjs', 'dsh/credentials.mjs', 'dsh/credential-guard.mjs', 'dsh/read-capabilities.mjs', 'dsh/prompts.mjs', 'dsh/prompts/jarvis.md', 'dsh/org-management-tools.mjs', 'dsh/gateway.mjs', 'dsh/reply-context.mjs', 'dsh/rsi-intake.mjs', 'dsh/rsi-evidence.mjs', 'dsh/organization-gateway.mjs', 'dsh/gateway-delivery.mjs', 'dsh/model-discovery.mjs',
    'dsh/desktop-model-client.mjs', 'dsh/desktop-entry/model-protocol.mjs', 'context-tags.mjs', 'projects-matters.mjs', 'store.mjs', 'config.mjs']) {
    const target = join(directory, 'jarvis', name); mkdirSync(dirname(target), { recursive: true });
    copyFileSync(name === 'dsh/runtime.mjs' ? resolve(process.env.JARVIS_TOOL_CATALOG_RUNTIME) : new URL('../' + name, import.meta.url), target);
  }
  symlinkSync(fileURLToPath(new URL('../process-runtime/', import.meta.url)), join(directory, 'jarvis', 'process-runtime'), 'junction');
  Runtime = (await import(pathToFileURL(join(directory, 'jarvis/dsh/runtime.mjs')))).JarvisRuntime;
}

const closedNames = ['read_image', 'glob', 'grep'];
const enabledNames = ['read', 'web_search'];
const forbiddenNames = ['write', 'edit', 'working_directory', 'pwsh', 'bash', 'job_list', 'job_output', 'job_kill', 'skill', 'subagent', 'todo_write', 'external_blocked'];
const policy = Object.fromEntries([...closedNames.map(name => [name, false]), ...forbiddenNames.map(name => [name, true]), ['web_fetch', true]]);
const syntheticTool = (name, calls) => defineTool({ name, description: 'Catalog fixture ' + name, parameters: {},
  output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
  execute: async args => { calls.push(name); return { fixture: true, name, ...(name === 'glob' && { root: args.path }) }; } });

async function fixture(t, { readOrganizationDirectory, getSystem, systemManagement, searchProvider = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-tool-catalog-state-'));
  const root = new Context(); new SystemPrompt(root, {}); const tools = new ToolRuntime(root, { mode: 'native' });
  const agents = new Map(), scopes = [], calls = [], callbacks = new Map(); let service, worker;
  if (searchProvider) {
    // Daily glob requires a registered search owner and a verified directory.
    // Keep the call counter here. read-capabilities.test.mjs checks the installed search implementation.
    class Directory extends Service {
      constructor() { super(root, 'workingDirectory'); }
      async ensure() { return directory; }
    }
    new Directory();
    await root.plugin({ name: 'tool-fs-search', inject: ['tools', 'workingDirectory'], apply(ctx) {
      ctx.tools.register(syntheticTool('glob', calls));
      ctx.on('tools/post-execute', (_execution, _result, next) => next());
    } }, {});
  }
  const subscribe = (name, listener) => {
    const listeners = callbacks.get(name) ?? new Set(); listeners.add(listener); callbacks.set(name, listeners);
    return () => listeners.delete(listener);
  };
  const ctx = { on: subscribe, tools: root.tools, get: name => name === 'jarvisGateway' ? service : undefined,
    llm: { resolveCallConfig: async () => ({}) }, sessionPersistence: { flush: async () => {} }, sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async sessionId => agents.has(sessionId) ? { agent: agents.get(sessionId) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => {
        const events = [], presetKey = {}, externalKey = {};
        const agent = { id: sessionId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { snapshotEvents: () => events }, cancel() {}, whenIdle: async () => {} };
        const preset = createScope(root, presetKey);
        for (const name of [...closedNames, ...enabledNames, ...forbiddenNames, 'web_fetch']) {
          if (!searchProvider || name !== 'glob') preset.ctx.tools.register(syntheticTool(name, calls));
        }
        const external = createScope(root, externalKey, { parent: presetKey });
        external.ctx.tools.restrict({ deny: ['external_blocked', 'web_fetch'] });
        const own = createScope(root, agent, { parent: externalKey }); agent.ctx = own.ctx;
        worker = { id: sessionId + '-worker' };
        const workerScope = createScope(root, worker, { parent: presetKey }); worker.ctx = workerScope.ctx;
        scopes.push(preset, external, own, workerScope); agents.set(sessionId, agent);
      },
      prompt: async () => { throw new Error('Tool catalog checks must not invoke a model'); },
    } };
  const runtime = new Runtime(ctx, { dataFile: join(directory, 'state.sqlite'), workspace: directory, systemManagement }, { readOrganizationDirectory, getSystem });
  t.after(async () => { await runtime.close(); for (const scope of scopes.reverse()) await scope.dispose(); await root.fiber.dispose(); removeFixture(directory); });
  runtime.policy = runtime.store.save('dsh-tools', runtime.policy.revision, policy);
  await runtime.ready();
  const rows = () => runtime.tools().tools;
  const modelNames = () => new Set(runtime.agent.ctx.tools.schemas(runtime.agent).map(tool => tool.name));
  const wireNames = async () => new Set((await root.systemPrompt.assemble({ scope: runtime.agent })).tools.map(tool => tool.name));
  const execute = (name, args = {}, agent = runtime.agent) => tools.execute({ name, arguments: args, agent, callId: 'fixture-call-' + name, signal: new AbortController().signal });
  const connect = () => { service = { submit: () => ({ status: 'queued' }), query: () => ({ status: 'ok' }) }; runtime.refreshGatewayTools(); };
  const disconnect = () => { service = undefined; runtime.removeGatewayTools(); };
  return { runtime, tools, root, rows, modelNames, wireNames, execute, connect, disconnect, calls, worker: () => worker };
}

function assertCatalog(f) {
  const rows = f.rows();
  assert.equal(new Set(rows.map(tool => tool.name)).size, rows.length, 'catalog has no duplicate names');
  for (const name of closedNames) {
    const tool = rows.find(tool => tool.name === name);
    assert.ok(tool, 'closed tool remains visible in settings: ' + name);
    assert.equal(tool.allowed, false, 'the saved closed state remains: ' + name);
    assert.equal(f.modelNames().has(name), false, 'closed tool stays outside the model schemas: ' + name);
  }
  for (const name of enabledNames) {
    assert.equal(rows.find(tool => tool.name === name)?.allowed, true, 'enabled tool remains visible: ' + name);
    assert.equal(f.modelNames().has(name), true, 'enabled tool remains callable: ' + name);
  }
  for (const name of forbiddenNames) {
    assert.equal(rows.some(tool => tool.name === name), false, 'forbidden tool is not offered to the brain: ' + name);
    assert.equal(f.runtime.allowed(name), false, 'saved true cannot grant forbidden tools: ' + name);
    assert.equal(f.modelNames().has(name), false, 'forbidden inherited tool stays outside schemas: ' + name);
  }
  for (const name of ['current_time', 'calculate']) assert.equal(rows.find(tool => tool.name === name)?.allowed, true, 'real built-in is offered and enabled: ' + name);
  assert.equal(rows.some(tool => tool.name === 'external_blocked'), false, 'host-denied capability is not invented in settings');
  assert.equal(f.modelNames().has('external_blocked'), false, 'external restriction remains active');
  assert.equal(rows.some(tool => tool.name === 'web_fetch'), false, 'eligible but host-denied capability is not invented in settings');
  assert.equal(f.modelNames().has('web_fetch'), false, 'external read restriction remains active');
}

test('persisted closed read tools survive decoration, forbidden saved true is denied and real built-ins are offered', async t => {
  const f = await fixture(t), saved = f.runtime.store.setting('dsh-tools');
  assertCatalog(f);
  assert.deepEqual(saved.value, policy); assert.equal(f.runtime.tools().revision, saved.revision);
  assert.deepEqual(f.calls, [], 'catalog discovery never executes tools');
});

test('Gateway registration, repeated refresh and removal retain closed tools without changing their saved policy', async t => {
  const f = await fixture(t), saved = f.runtime.store.setting('dsh-tools');
  for (let round = 0; round < 3; round++) {
    f.connect(); assertCatalog(f);
    assert.equal(f.rows().some(tool => tool.name === 'jarvis_work_query'), true);
    f.runtime.refreshGatewayTools(); assertCatalog(f);
    f.disconnect(); assertCatalog(f);
    assert.equal(f.rows().some(tool => tool.name === 'jarvis_work_query'), false);
  }
  assert.deepEqual(f.runtime.store.setting('dsh-tools'), saved);
});

test('ensureAgent and cleared replacement sessions keep the persisted closed catalog and model restrictions', async t => {
  const f = await fixture(t), saved = f.runtime.store.setting('dsh-tools');
  assert.equal(await f.runtime.ensureAgent(), f.runtime.agent); assertCatalog(f);
  for (let round = 0; round < 2; round++) {
    const previous = f.runtime.agent;
    await f.runtime.clear(); assert.notEqual(f.runtime.agent, previous); assert.notEqual(f.runtime.agent.id, previous.id);
    assert.equal(await f.runtime.ensureAgent(), f.runtime.agent); assertCatalog(f);
  }
  assert.deepEqual(f.runtime.store.setting('dsh-tools'), saved);
});

test('a closed tool can be explicitly reopened, executed and closed again without disappearing after refresh', async t => {
  const f = await fixture(t, { searchProvider: true }), revision = f.runtime.tools().revision;
  const opened = f.runtime.saveTool({ name: 'glob', allowed: true, revision });
  assert.equal(opened.revision, revision + 1); assert.equal(opened.tools.find(tool => tool.name === 'glob')?.allowed, true);
  f.runtime.refreshGatewayTools(); assert.equal(f.modelNames().has('glob'), true);
  assert.equal((await f.execute('glob')).isError, true, 'the reopened tool still requires a search pattern');
  const result = await f.execute('glob', { pattern: '*.sqlite' }); assert.equal(result.isError, false, result.error?.message); assert.deepEqual(f.calls, ['glob']);
  assert.match(result.content[0].text, /搜索目录.*已排除.*\.git/);
  const closed = f.runtime.saveTool({ name: 'glob', allowed: false, revision: opened.revision });
  assert.equal(closed.revision, revision + 2); f.runtime.refreshGatewayTools(); assertCatalog(f);
  assert.equal(f.runtime.store.setting('dsh-tools').value.glob, false);
});

test('hidden inherited tools cannot execute, and a scope-local shadow still cannot bypass the user-off guard', async t => {
  const f = await fixture(t); assertCatalog(f);
  for (const name of closedNames) assert.equal((await f.execute(name)).isError, true);
  const removeShadow = f.runtime.agent.ctx.tools.register(syntheticTool('write', f.calls));
  try {
    const denied = await f.execute('write');
    assert.equal(denied.isError, true); assert.match(denied.content.map(block => block.text ?? '').join('\n'), /Worker/);
    assert.equal((await f.wireNames()).has('write'), false, 'the model schema filter also hides local shadows');
  } finally { removeShadow(); }
  assert.deepEqual(f.calls, []); assert.equal(f.modelNames().has('write'), false);
});

test('external ancestor restrictions remain enforced throughout catalog refresh, policy save and session replacement', async t => {
  const f = await fixture(t);
  for (const refresh of [() => f.runtime.refreshGatewayTools(), () => f.runtime.removeGatewayTools()]) {
    refresh(); assert.equal(f.runtime.allowed('external_blocked'), false); assert.equal(f.runtime.allowed('web_fetch'), true);
    assert.equal((await f.execute('external_blocked')).isError, true);
    assert.equal(f.rows().some(tool => tool.name === 'external_blocked'), false);
  }
  const revision = f.runtime.tools().revision;
  f.runtime.saveTool({ name: 'glob', allowed: true, revision });
  assert.equal(f.modelNames().has('external_blocked'), false); assert.equal((await f.execute('external_blocked')).isError, true);
  await f.runtime.clear(); assert.equal(f.modelNames().has('external_blocked'), false);
  assert.equal((await f.execute('external_blocked')).isError, true); assert.deepEqual(f.calls, []);
});

test('failed catalog discovery restores the existing user-off mask and retains the last confirmed settings catalog', async t => {
  const f = await fixture(t), previous = f.runtime.tools(); assertCatalog(f);
  const original = ToolRuntime.prototype.schemas;
  ToolRuntime.prototype.schemas = function (scope) { if (scope === f.runtime.agent) throw new Error('fixture catalog discovery failed'); return original.call(this, scope); };
  try { assert.throws(() => f.runtime.refreshGatewayTools(), /fixture catalog discovery failed/); }
  finally { ToolRuntime.prototype.schemas = original; }
  assertCatalog(f); assert.deepEqual(f.runtime.tools(), previous);
  assert.equal((await f.execute('write')).isError, true); assert.deepEqual(f.calls, []);
});

test('forbidden saved capabilities cannot be reopened and remain untouched in persistence', async t => {
  const f = await fixture(t), saved = f.runtime.store.setting('dsh-tools');
  for (const name of [...forbiddenNames, 'new_unknown_tool']) {
    assert.throws(() => f.runtime.saveTool({ name, allowed: true, revision: saved.revision }), /工具设置/);
    assert.equal((await f.execute(name)).isError, true);
  }
  assert.deepEqual(f.runtime.store.setting('dsh-tools'), saved); assert.deepEqual(f.calls, []);
});

test('built-in real time and bounded calculation execute and saved-off capabilities stay visible and reopen', async t => {
  const f = await fixture(t);
  const before = Date.now(), clock = await f.execute('current_time', { timeZone: 'UTC' });
  assert.equal(clock.isError, false); assert.ok(clock.value.unixMilliseconds >= before && clock.value.unixMilliseconds <= Date.now());
  const arithmetic = await f.execute('calculate', { operation: 'arithmetic', expression: '(2+3)*4' });
  assert.equal(arithmetic.isError, false); assert.equal(arithmetic.value.result, 20);
  assert.equal((await f.execute('calculate', { operation: 'arithmetic', expression: 'process.exit()' })).isError, true);
  for (const name of ['current_time', 'calculate']) {
    const closed = f.runtime.saveTool({ name, allowed: false, revision: f.runtime.tools().revision });
    assert.equal(closed.tools.find(tool => tool.name === name)?.allowed, false);
    assert.equal((await f.wireNames()).has(name), false, 'disabled own capability is absent at actual model-schema boundary');
    assert.equal((await f.execute(name, name === 'calculate' ? { operation: 'arithmetic', expression: '1+1' } : {})).isError, true);
    f.runtime.refreshGatewayTools(); assert.ok(f.rows().some(tool => tool.name === name));
    f.runtime.saveTool({ name, allowed: true, revision: f.runtime.tools().revision });
    assert.equal((await f.wireNames()).has(name), true);
  }
  assert.deepEqual(f.calls, [], 'calculations never use an inherited command tool');
});

test('actual model assembly omits own shadows and later unknown tools while Worker permissions stay independent', async t => {
  const f = await fixture(t);
  const removeUnknown = f.root.tools.register(syntheticTool('late_unknown', f.calls));
  const removeLocal = f.runtime.agent.ctx.tools.register(syntheticTool('local_unknown', f.calls));
  try {
    assert.equal(f.modelNames().has('late_unknown'), false, 'allow mask excludes future inherited tools');
    const wire = await f.wireNames();
    for (const name of [...forbiddenNames, 'late_unknown', 'local_unknown']) {
      assert.equal(wire.has(name), false); assert.equal((await f.execute(name)).isError, true);
    }
    assert.equal((await f.execute('write', {}, f.worker())).isError, false, 'Worker still executes its independently provided write tool');
    assert.deepEqual(f.calls, ['write']);
  } finally { removeLocal(); removeUnknown(); }
});

test('task controls stay separate and saved-off own Gateway schemas and execution are denied', async t => {
  const f = await fixture(t); f.connect();
  assert.equal(f.rows().find(tool => tool.name === 'read')?.kind, 'direct_read');
  for (const name of ['jarvis_work_query', 'jarvis_work_submit']) {
    assert.equal(f.rows().find(tool => tool.name === name)?.kind, 'task_control');
    f.runtime.saveTool({ name, allowed: false, revision: f.runtime.tools().revision });
    assert.equal((await f.wireNames()).has(name), false);
    assert.equal((await f.execute(name)).isError, true);
    f.runtime.refreshGatewayTools(); assert.ok(f.rows().some(tool => tool.name === name));
    f.runtime.saveTool({ name, allowed: true, revision: f.runtime.tools().revision });
    assert.equal((await f.wireNames()).has(name), true);
  }
});

test('organization directory uses the native read-tool switch, user schema and current daily Session', async t => {
  const name = 'jarvis_organization_directory';
  const f = await fixture(t, { readOrganizationDirectory: () => assert.fail('denied calls cannot read the directory') });
  assert.equal(f.rows().find(tool => tool.name === name)?.kind, 'direct_read');
  assert.ok((await f.wireNames()).has(name));
  assert.equal((await f.execute(name)).isError, true, 'an unbound native call has no user turn');
  assert.equal((await f.execute(name, {}, f.worker())).isError, true);
  f.runtime.active = { kind: 'background' };
  try {
    assert.equal((await f.wireNames()).has(name), false);
    assert.equal((await f.execute(name)).isError, true);
  } finally { f.runtime.active = null; }
  f.runtime.saveTool({ name, allowed: false, revision: f.runtime.tools().revision });
  await f.runtime.clear();
  assert.equal(f.rows().find(tool => tool.name === name)?.allowed, false);
  assert.equal((await f.wireNames()).has(name), false);
  assert.doesNotMatch(f.runtime.promptSettings.snapshot().effectiveText, /先用 jarvis_organization_directory/);
  f.runtime.saveTool({ name, allowed: true, revision: f.runtime.tools().revision });
  assert.ok((await f.wireNames()).has(name));
});

test('a host without organization management cannot supply a substitute directory tool', async t => {
  const name = 'jarvis_organization_directory', f = await fixture(t);
  const dispose = f.root.tools.register(syntheticTool(name, f.calls));
  try {
    f.runtime.refreshToolCatalog();
    assert.equal(f.rows().some(tool => tool.name === name), false);
    assert.equal((await f.wireNames()).has(name), false);
    assert.equal((await f.execute(name)).isError, true);
    assert.deepEqual(f.calls, []);
  } finally { dispose(); }
});

test('project management tools expose project_management kind, enforce user-turn & toggle guards cleanly', async t => {
  const f = await fixture(t);
  for (const name of ['jarvis_projects_read', 'jarvis_projects_write']) {
    const row = f.rows().find(tool => tool.name === name);
    assert.ok(row, 'tool should be offered in settings: ' + name);
    assert.equal(row.kind, 'project_management');
    assert.equal(row.allowed, true);
    assert.ok((await f.wireNames()).has(name), 'enabled tool present in user wire schema: ' + name);
    assert.equal((await f.execute(name, {})).isError, true, 'unbound native call without user turn is denied');
    assert.equal((await f.execute(name, {}, f.worker())).isError, true, 'worker cannot invoke root project tool');
  }
  f.runtime.active = { kind: 'background' };
  try {
    for (const name of ['jarvis_projects_read', 'jarvis_projects_write']) {
      assert.equal((await f.wireNames()).has(name), false, 'project tools hidden on background turn');
      assert.equal((await f.execute(name, {})).isError, true, 'project tools denied on background turn');
    }
  } finally { f.runtime.active = null; }

  for (const name of ['jarvis_projects_read', 'jarvis_projects_write']) {
    f.runtime.saveTool({ name, allowed: false, revision: f.runtime.tools().revision });
    await f.runtime.clear();
    assert.equal(f.rows().find(tool => tool.name === name)?.allowed, false);
    assert.equal((await f.wireNames()).has(name), false);
    assert.equal((await f.execute(name, {})).isError, true);
    f.runtime.refreshGatewayTools();
    assert.equal(f.rows().find(tool => tool.name === name)?.allowed, false);
    f.runtime.saveTool({ name, allowed: true, revision: f.runtime.tools().revision });
    assert.ok((await f.wireNames()).has(name));
  }
});

const organizationCalls = [
  ['jarvis_org_inspect', { action: 'overview' }],
  ['jarvis_org_manage', { action: 'update_info', instanceId: 'child', revision: 1, changes: { name: '核对组' } }],
  ['jarvis_org_control', { action: 'start', instanceId: 'child' }],
];

test('organization tools are absent without system management, including inherited names', async t => {
  const disabled = await fixture(t, { systemManagement: false, getSystem: () => assert.fail('management is disabled') });
  const standalone = await fixture(t);
  for (const f of [standalone, disabled]) {
    for (const [name, args] of organizationCalls) {
      const dispose = f.root.tools.register(syntheticTool(name, f.calls));
      try {
        f.runtime.refreshToolCatalog();
        assert.equal(f.runtime.providesBrainTool(name), false);
        assert.equal(f.rows().some(tool => tool.name === name), false);
        assert.equal((await f.wireNames()).has(name), false);
        assert.equal((await f.execute(name, args)).isError, true);
        assert.throws(() => f.runtime.saveTool({ name, allowed: true, revision: f.runtime.tools().revision }), /工具设置/);
      } finally { dispose(); }
    }
    assert.deepEqual(f.calls, []);
  }
});

test('organization tools are scoped to the daily user, including during autonomous background feedback', async t => {
  let reads = 0;
  const f = await fixture(t, { getSystem: () => { reads++; } });
  const { runtime, root } = f;
  const child = { id: 'child' }, childScope = createScope(root, child, { parent: runtime.agent });
  child.ctx = childScope.ctx;
  try {
    const assembly = await root.systemPrompt.assemble({ scope: child });
    assert.doesNotMatch(assembly.sections.map(section => section.text).join('\n'), /jarvis_org_(inspect|manage|control)/);
    for (const [name, args] of organizationCalls) {
      const row = f.rows().find(tool => tool.name === name);
      assert.equal(row?.kind, 'organization_management');
      assert.equal(row.allowed, true);
      assertObjectJsonSchema(row.parameters);
      assert.ok((await f.wireNames()).has(name));
      assert.equal(assembly.tools.some(tool => tool.name === name), false);
      assert.equal((await f.execute(name, args, child)).isError, true);
      assert.equal((await f.execute(name, args, f.worker())).isError, true);
      assert.equal((await f.execute(name, args)).isError, true, 'native calls need a persisted user turn');
    }
  } finally { await childScope.dispose(); }
  runtime.active = { kind: 'background', promptSnapshot: runtime.promptSettings.snapshot('background', undefined, { autoAutonomy: true }) };
  t.mock.method(runtime.gateway, 'canBackgroundAutonomy', () => true);
  try {
    for (const [name, args] of organizationCalls) {
      assert.equal((await f.wireNames()).has(name), false);
      const denied = await f.execute(name, args);
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /后台通知/);
    }
  } finally { runtime.active = null; }
  assert.equal(reads, 0, 'discovery and rejected operations never reach the organization service');
});

test('organization switches persist independently across session replacement and unregister old tools', async t => {
  const f = await fixture(t, { getSystem: () => assert.fail('disabled calls must not read the system') });
  for (const [name, args] of organizationCalls) {
    const previous = f.runtime.agent;
    f.runtime.saveTool({ name, allowed: false, revision: f.runtime.tools().revision });
    await f.runtime.clear();
    assert.equal(previous.ctx.tools.get(name, previous), undefined);
    f.runtime.refreshGatewayTools();
    const wire = await f.wireNames();
    for (const [other] of organizationCalls) {
      assert.equal(f.rows().find(tool => tool.name === other)?.allowed, other !== name);
      assert.equal(wire.has(other), other !== name);
    }
    const denied = await f.execute(name, args);
    assert.equal(denied.isError, true);
    assert.ok(denied.content[0].text.includes('工具 ' + name + ' 已被用户关闭'));
    f.runtime.saveTool({ name, allowed: true, revision: f.runtime.tools().revision });
    assert.equal((await f.wireNames()).has(name), true);
  }
});

test('retry after a real creation keeps inspection and blocks repeated changes and controls at every entry', async t => {
  let system;
  // The controller writes its final process state before the fixture removes the workspace.
  t.after(() => system?.close());
  const f = await fixture(t, { getSystem: () => system });
  const { runtime } = f;
  const { agent, ctx } = runtime;
  system = new SystemControl(ctx, { rootDir: join(runtime.config.workspace, 'organizations'), defaultModel: { provider: 'sample', model: 'sample-model' } });
  const setControl = allowed => runtime.saveTool({ name: 'jarvis_org_control', allowed, revision: runtime.tools().revision });
  const retryError = '重新生成回复时仅可只读核对组织状态，不能重复执行组织修改或启停操作。';
  const events = agent.session.snapshotEvents(), calls = [], denied = [], wires = [];
  ctx.sessionController.prompt = async ({ requestId }, signal) => {
    const turn = wires.length + 1;
    events.push({ seq: events.length, type: 'turn/start', data: { turn } },
      { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: requestId } } });
    wires.push(await f.wireNames());
    if (turn === 1) {
      calls.push(await f.execute('jarvis_org_manage', { action: 'create', id: 'child', name: '测试组' }));
    } else {
      calls.push(await f.execute('jarvis_org_inspect', { action: 'overview' }));
      for (const [name, args] of organizationCalls.slice(1)) {
        const guarded = await f.execute(name, args);
        const direct = await runtime.executeOrgToolForAgent(agent, name, args, { agent, signal }).catch(error => error);
        denied.push({ guarded, direct });
      }
    }
    events.push({ seq: events.length, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: '已核对' }] } } },
      { seq: events.length + 1, type: 'turn/end', data: { turn, reason: { kind: turn === 1 ? 'error' : 'completed' } } });
  };
  const id = 'sample-retry-create', chat = input => runtime.chat(input, () => {}, new AbortController().signal);
  setControl(false);
  await chat({ id, text: '新建测试组。' });
  assert.equal(runtime.store.turn(id).status, 'failed');
  assert.equal(calls[0].value.status, 'created');
  assert.doesNotMatch(calls[0].value.note, /jarvis_org_control/);
  assert.ok(wires[0].has('jarvis_org_manage'));
  assert.ok(!wires[0].has('jarvis_org_control'));
  const before = await system.get({ view: 'topology' });
  setControl(true);
  await chat({ id, retry: true });
  assert.equal(runtime.store.turn(id).status, 'complete');
  assert.ok(wires[1].has('jarvis_org_inspect'));
  assert.ok(!wires[1].has('jarvis_org_manage'));
  assert.ok(!wires[1].has('jarvis_org_control'));
  assert.equal(calls[1].isError, false);
  assert.equal(calls[1].value.revision, before.revision);
  assert.equal(calls[1].value.nodes.find(node => node.id === 'child').name, '测试组');
  assert.equal(denied.length, 2);
  for (const { guarded, direct } of denied) {
    assert.equal(guarded.isError, true);
    assert.ok(guarded.content[0].text.includes(retryError));
    assert.equal(direct.status, 403);
    assert.equal(direct.message, retryError);
  }
  const after = await system.get({ view: 'topology' });
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.nodes, before.nodes);
  assert.equal(after.runtime.instances.find(row => row.instanceId === 'child').phase, 'stopped');
  for (const [name] of organizationCalls) assert.ok((await f.wireNames()).has(name));
});

test('native organization tools use the current model catalog and real daily prompts only in authenticated chat', async t => {
  let system, catalogCalls = 0;
  t.after(() => system?.close());
  const f = await fixture(t, { getSystem: () => system });
  const { runtime } = f;
  const { agent, ctx } = runtime;
  system = new SystemControl(ctx, { rootDir: join(runtime.config.workspace, 'organizations'), defaultModel: { provider: 'sample', model: 'sample-model' } });
  runtime.invalidateModelCatalog();
  ctx.sessionController.modelCatalog = async () => {
    catalogCalls++;
    return { groups: [{ id: 'sample', models: [{ id: 'sample-model' }] }], default: { provider: 'sample', model: 'sample-model' } };
  };
  const results = [];
  const original = runtime.promptSettings.snapshot();
  const text = '给出可核对的事实和具体建议。';
  ctx.sessionController.prompt = async ({ requestId }) => {
    const events = agent.session.snapshotEvents();
    events.push({ seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: requestId } } });
    const daily = { scope: 'root_jarvis', instanceId: 'root', text };
    results.push(await f.execute('jarvis_org_inspect', { action: 'models' }),
      await f.execute('jarvis_org_inspect', { action: 'prompts_preview', ...daily }),
      await f.execute('jarvis_org_manage', { action: 'update_prompts', baseRevision: original.revision, ...daily }),
      await f.execute('jarvis_org_control', { action: 'restart', instanceId: 'root' }));
    results.push(runtime.active.promptSnapshot.text);
    events.push({ seq: 2, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'jarvis-gateway' } } });
    results.push(await f.execute('jarvis_org_manage', { action: 'update_prompts', baseRevision: results[2].value.revision, ...daily, text: '后台无权修改' }));
    results.push(await f.wireNames());
    events.push({ seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '已保存' }] } } },
      { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  };
  await runtime.chat({ id: 'sample-org-user', text: '查一下模型，预览并更新集团日常提示词，再重启集团。' }, () => {}, new AbortController().signal);
  assert.equal(results.length, 7);
  for (const result of results.slice(0, 4)) assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.equal(catalogCalls, 1);
  assert.match(JSON.stringify(results[0].value), /sample-model/);
  assert.ok(JSON.stringify(results[1].value).includes(text));
  assert.equal(results[2].value.revision, original.revision + 1);
  assert.equal(results[3].value.status, 'denied');
  assert.equal(results[4], original.text);
  assert.equal(results[5].isError, true);
  assert.match(results[5].content[0].text, /后台通知/);
  for (const [name] of organizationCalls) assert.equal(results[6].has(name), false, 'mixed input must not expose organization tools');
  assert.deepEqual(runtime.store.setting('dsh-prompts'), { revision: original.revision + 1, value: { text } });
});
