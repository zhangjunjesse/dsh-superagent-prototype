import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemControl, SystemControlError } from '../process-runtime/control.mjs';
import { controlledNativeFactory } from '../process-runtime/controlled-native-fixture.mjs';
import { Store } from '../store.mjs';
import { JarvisPrompts } from './prompts.mjs';
import { JarvisRuntime, isImmediateNextDeliveredTurn } from './runtime.mjs';
import {
  createOrgManagementExecutor, orgInspectToolName as inspect, orgManageToolName as manage, orgControlToolName as control,
  orgManagementToolDefinitions, orgManagementToolNames, fixedOrgManagementInstructions,
} from './org-management-tools.mjs';

const model = { provider: 'sample', model: 'basic' };
const other = { provider: 'sample', model: 'advanced', reasoningEffort: 'high' };
const catalog = { default: model, groups: [{ id: model.provider, models: [{ id: model.model },
  { id: other.model, reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } }] }] };
const first = { conversationId: 'chat-a', turnId: 'one' };
const second = { ...first, turnId: 'two' };
const create = { action: 'create', id: 'unit', name: '核对组' };
const update = { action: 'update_prompts', instanceId: 'unit' };
const engine = { action: 'update_engine', instanceId: 'unit' };
const remove = { action: 'delete', instanceId: 'unit' };
const confirm = issued => ({ ...remove, confirmationToken: issued.confirmationToken, confirmName: create.name });
const preview = { action: 'prompts_preview', instanceId: 'unit' };
const detail = { action: 'detail', instanceId: 'unit' };
const cloneFrom = (copy, { requestId, revision, planDigest }) => ({ ...copy, action: 'clone', requestId, revision, planDigest });
async function inspectedEngine(f) {
  const { settingsRevision, capabilitiesRevision } = await f.execute(inspect, detail);
  return { ...engine, settingsRevision, capabilitiesRevision };
}
const config = { communication: '请先逐项说明结论', scope: '仅核对资料', delivery: '附上清单',
  skills: { review: '逐项核实来源并记录差异。', report: '提交核对记录。' },
  overrides: { 'runtime/worker': { text: '先阅读核对要求。' }, 'runtime/shared': { text: '保持准确。', base: 'previous' } } };

// The real managers, child processes, Store, Prompts and Settings run in disposable directories.
// Only the native model/dialogue boundary and the list of installed capabilities are controlled.
async function fixture(t, { autoWakeChildren = false, isImmediateNextDeliveredTurn = () => true, canControl = () => true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'org-management-'));
  const native = controlledNativeFactory(async () => assert.fail('management must not schedule business work'));
  const options = {
    rootDir: join(directory, 'system'), defaultModel: model, autoWakeChildren,
    validateModel: selected => selected.provider === model.provider && [model.model, other.model].includes(selected.model),
    capabilityCatalog: async () => ({ tools: ['read', 'glob', 'grep', 'write'].map(name => ({
      name, label: name, group: 'files', available: name !== 'write' })), skills: [{ name: 'review', description: '检查资料' }], complete: true }),
    managerOptions: { nativeFactory: native.factory, bridgeFactory: () => ({
      async close() {}, async cancel() {}, async run() { assert.fail('no daily model work'); },
    }) },
  };
  let system = new SystemControl({}, options);
  const store = new Store(join(directory, 'daily.sqlite'));
  store.initializeSessionBinding();
  const agent = { ctx: { systemPrompt: {} } };
  const prompts = new JarvisPrompts({ store, agent, gateway: { connected: () => true }, ensureAgent: async () => agent });
  const execute = createOrgManagementExecutor({ getSystem: () => system, getModelCatalog: async () => catalog,
    isImmediateNextDeliveredTurn, canControl, getAssistantName: () => store.setting('basic'),
    saveAssistantName: ({ revision, assistantName }) => store.save('basic', revision, { assistantName }),
    getRootPrompts: () => prompts.view(), saveRootPrompts: (args, opts) => prompts.save(args, opts), previewRootPrompts: args => prompts.preview(args) });
  t.after(async () => {
    await system.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(native.errors, []);
  });
  return {
    execute, get system() { return system; }, prompts, store,
    async reopen() { await system.close(); system = new SystemControl({}, options); },
    async read(id = 'unit', path = 'prompts') {
      const response = await system.management(id, { method: 'GET', path });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    },
  };
}

test('tool contracts separate inspection from writes and explain scope, handoffs, least privilege and confirmation', async () => {
  assert.deepEqual([...orgManagementToolNames], [inspect, manage, control]);
  assert.deepEqual(orgManagementToolDefinitions.map(tool => tool.name), [...orgManagementToolNames]);
  const guidance = fixedOrgManagementInstructions();
  for (const term of ['overview', 'detail', 'models', '职责', '交接', 'SOP', 'communication', 'scope', 'delivery', 'skills',
    'overrides', 'prompts_preview', 'Router', 'Worker', '等待设置', '后台反馈', '下一轮', 'confirmationToken', 'confirmName']) assert.ok(guidance.includes(term), term);
  const execute = createOrgManagementExecutor({ getSystem: () => undefined });
  await assert.rejects(execute(inspect, { action: 'overview' }), error => error.status === 503);
  for (const [tool, args] of [[inspect, create], [inspect, remove], [control, remove], [manage, { action: 'stop_subtree' }],
    [manage, { ...create, workspace: 'work' }], [manage, { ...create, nodes: [] }], [manage, { ...remove, turnId: 'forged' }],
    [manage, { ...engine, settingsRevision: 0, executor: { prepare: 'command' } }], [manage, { ...engine, settingsRevision: 0, eval: { sources: {} } }],
    [manage, { action: 'update_info', instanceId: 'unit', revision: 0, changes: { workerTools: ['read'] } }],
    [manage, { ...update, baseRevision: 0, scope: 'root_jarvis', text: '越权' }], [control, { action: 'start' }]]) {
    await assert.rejects(execute(tool, args, first), error => error.status === 400);
  }
});

test('overview, model selection, detail and creation use real configured data without starting a department', async t => {
  const f = await fixture(t);
  const models = await f.execute(inspect, { action: 'models' });
  assert.deepEqual(models.default, model);
  assert.equal(models.providers[0].provider, model.provider);
  assert.deepEqual(models.providers[0].models[1].reasoningEfforts, ['high']);
  const result = await f.execute(manage, { action: 'create', name: '检查组', description: '核对', capabilities: '检查,记录',
    roleModels: { router: other }, workerTools: ['read'], concurrency: 4 });
  assert.match(result.instanceId, /^unit-/);
  assert.equal(result.status, 'created');
  assert.equal(result.parentId, 'root');
  assert.equal(result.promptsApplied, false);
  const graph = await f.execute(inspect, { action: 'overview' });
  assert.equal(graph.revision, result.revision);
  const unit = graph.nodes.find(n => n.id === result.instanceId);
  assert.equal(unit.path, graph.nodes[0].name + ' / 检查组');
  assert.deepEqual([unit.phase, unit.pid, unit.concurrency, unit.workerTools, unit.capabilities], ['stopped', null, 4, ['read'], '检查,记录']);
  assert.deepEqual(unit.models, { brain: model, router: other, worker: model });
  assert.equal(f.system.manager.instance(unit.id).management, undefined);
  const info = await f.execute(inspect, { ...detail, instanceId: unit.id });
  assert.equal(info.node.description, '核对');
  assert.equal(info.settings.executor.value.maxWorkers, 4);
  assert.deepEqual(info.settings.eval.value.model, other);
  assert.ok(info.settings.policy.rules.length);
  assert.equal(info.workerCapabilities.complete, true);
  assert.deepEqual(info.workerCapabilities.availableTools, ['read', 'glob', 'grep']);
  assert.deepEqual(info.workerCapabilities.availableSkills, ['review']);
  assert.equal(info.prompts.history[0].revision, info.prompts.revision);
  assert.ok(info.prompts.parts.find(part => part.key === 'runtime/worker').base);
  assert.equal(info.rootPrompt, undefined);
  assert.equal(f.system.manager.instance(unit.id).phase, 'stopped');
  assert.equal((await f.execute(manage, { ...create, name: unit.name })).status, 'blocked');
  await assert.rejects(f.execute(manage, { ...create, model: { ...model, model: 'missing' } }), /模型/);
  assert.equal(f.system.revision, graph.revision);
});

test('the first save fills a blank draft from the actual catalog default and rejects an unavailable catalog', async t => {
  const f = await fixture(t);
  f.system.defaultModel = null;
  const unavailable = createOrgManagementExecutor({ getSystem: () => f.system,
    getModelCatalog: async () => ({ ...catalog, available: false }) });
  await assert.rejects(unavailable(manage, create), /集团设置模型/);
  assert.equal((await f.system.get()).configured, false);
  const created = await f.execute(manage, create);
  assert.equal(created.status, 'created');
  const { nodes } = await f.system.get({ view: 'topology' });
  assert.deepEqual(nodes.map(n => n.model), [model, model]);
  assert.deepEqual(nodes[0].roleModels, { router: model, worker: model });
});

test('real Prompts saves SOPs and selective overrides, previews without writing and retains every version on reopen', async t => {
  const f = await fixture(t);
  const created = await f.execute(manage, { ...create, prompts: config });
  assert.equal(created.promptsApplied, true, JSON.stringify(created));
  const original = await f.read();
  assert.equal(original.current.revision, created.promptRevision);
  const part = original.parts.find(p => p.key === 'runtime/worker');
  assert.equal(original.current.config.overrides[part.key].base, part.base);
  assert.equal(original.current.config.overrides['runtime/shared'].base, 'previous');
  const info = await f.execute(inspect, detail);
  assert.deepEqual(info.prompts.skills, config.skills);
  assert.deepEqual(info.prompts.overrides.sort(), Object.keys(config.overrides).sort());
  assert.deepEqual(info.prompts.history.map(item => item.revision), original.revisions.map(item => item.revision));
  const draft = await f.execute(inspect, { ...preview, config: { scope: '新的核对范围' } });
  assert.match(draft.orchestrator, /新的核对范围/);
  assert.match(draft.worker, /先阅读核对要求/);
  assert.match(draft.worker, /新的核对范围/);
  assert.equal(draft.skills.review, config.skills.review);
  assert.match(draft.scope, /不会改变工具权限/);
  assert.deepEqual((await f.read()).current, original.current);
  assert.match((await f.execute(inspect, preview)).worker, /仅核对资料/);
  const resetDraft = await f.execute(inspect, { ...preview, resetOverrides: ['runtime/worker'], removeSkills: ['report'] });
  assert.doesNotMatch(resetDraft.worker, /先阅读核对要求/);
  assert.match(resetDraft.worker, /仅核对资料/);
  assert.equal(resetDraft.skills.report, undefined);
  assert.doesNotMatch((await f.execute(inspect, { ...preview, resetAll: true })).worker, /仅核对资料/);
  const result = await f.execute(manage, { ...update, baseRevision: created.promptRevision, config: {
    delivery: '补充差异说明', skills: { verify: '双人复核。' }, overrides: { 'runtime/orchestrator': { text: '先确认任务范围。' } },
  }, removeSkills: ['review'], resetOverrides: ['runtime/worker'] });
  assert.equal(result.status, 'saved');
  assert.equal(result.revision, created.promptRevision + 1);
  const saved = await f.read();
  assert.deepEqual(result.changed, saved.revisions[0].changed);
  assert.equal(result.historyCount, saved.revisions.length);
  assert.deepEqual(saved.current.config.skills, { report: config.skills.report, verify: '双人复核。' });
  assert.equal(saved.current.config.communication, config.communication);
  assert.equal(saved.current.config.scope, config.scope);
  assert.equal(saved.current.config.overrides['runtime/worker'], undefined);
  assert.deepEqual(saved.current.config.overrides['runtime/shared'], config.overrides['runtime/shared']);
  assert.equal((await f.execute(manage, { ...update, config, baseRevision: created.promptRevision })).status, 'blocked');
  for (const patch of [{ skills: { github: '不允许' } }, { skills: { 'Bad Name': '检查' } },
    { overrides: { 'runtime/environment': { text: '没有模板变量' } } }, { overrides: { unknown: { text: '无效' } } }]) {
    await assert.rejects(f.execute(manage, { ...update, baseRevision: result.revision, config: patch }), error => error.status === 400);
  }
  assert.deepEqual((await f.read()).current, saved.current);
  const reset = await f.execute(manage, { ...update, baseRevision: result.revision, resetAll: true });
  await f.reopen();
  const restored = await f.read();
  assert.deepEqual(restored.current.config, restored.defaults);
  assert.equal(reset.historyCount, restored.revisions.length);
  assert.deepEqual((await f.read('unit', 'prompts?revision=' + result.revision)).current, saved.current);
  assert.deepEqual((await f.read('unit', 'prompts?revision=' + created.promptRevision)).current, original.current);
});

test('P2-04 the selected prompt version and history offset are independent and preserve the complete version count', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  let saved;
  for (let i = 1; i <= 21; i++) {
    saved = await f.execute(manage, { ...update, baseRevision: i - 1, config: { delivery: '核对记录 ' + i } });
    assert.equal(saved.revision, i);
  }
  const { prompts } = await f.execute(inspect, detail);
  assert.equal(prompts.history.length, 20);
  const older = await f.read('unit', 'prompts?offset=' + prompts.nextOffset);
  assert.deepEqual(older.revisions.map(item => item.revision), [1, 0]);
  assert.equal(saved.historyCount, prompts.history.length + older.revisions.length);
  assert.equal(prompts.historyCount, saved.historyCount);
  const reads = t.mock.method(f.system, 'management');
  const old = await f.execute(inspect, { ...detail, promptHistoryOffset: prompts.nextOffset, promptRevision: 1 });
  assert.ok(reads.mock.calls.some(({ arguments: [, request] }) => request.path === 'prompts?offset=20&revision=1'));
  assert.equal(old.promptRevision, 1);
  assert.equal(old.prompts.delivery, '核对记录 1');
  assert.equal(old.prompts.latestRevision, 21);
  assert.equal(old.prompts.historyCount, 22);
  assert.deepEqual(old.prompts.history.map(item => item.revision), [1, 0]);
  assert.equal(old.prompts.nextOffset, null);
  const zero = await f.execute(inspect, { ...detail, promptRevision: 0, promptHistoryOffset: 80 });
  assert.equal(zero.prompts.revision, 0);
  assert.equal(zero.prompts.historyCount, 22);
  assert.deepEqual(zero.prompts.history, []);
  assert.equal((await f.execute(inspect, { ...detail, promptHistoryOffset: 20 })).promptRevision, 21);
  await assert.rejects(f.execute(inspect, { ...detail, promptHistoryOffset: -1 }), error => error.status === 400);
  await assert.rejects(f.execute(inspect, { ...detail, promptRevision: 999 }), error => [400, 404].includes(error.status));
  const conflict = await f.execute(manage, { ...update, baseRevision: old.promptRevision, config: { delivery: '旧内容' } });
  assert.equal(conflict.code, 409);
  assert.equal((await f.read()).current.revision, saved.revision);
});

test('P1-08 editing an override keeps its older built-in base until explicitly rebased', async t => {
  const f = await fixture(t);
  await f.execute(manage, { ...create, prompts: config });
  const key = 'runtime/shared';
  const edit = (baseRevision, override) => f.execute(manage, { ...update, baseRevision, config: { overrides: { [key]: override } } });
  const original = (await f.execute(inspect, detail)).prompts;
  const currentBase = original.parts.find(part => part.key === key).base;
  assert.notEqual(currentBase, 'previous');
  assert.deepEqual(original.overrideDetails[key], { ...config.overrides[key], defaultChanged: true });
  assert.ok(original.defaultChanged.some(item => item.part === key && item.base === 'previous'));
  const changed = await edit(original.revision, { text: '资料必须可核实。' });
  assert.equal(changed.status, 'saved');
  await f.reopen();
  const persisted = (await f.read()).current.config.overrides;
  assert.equal(persisted[key].base, 'previous');
  assert.equal(persisted['runtime/worker'].base, original.overrideDetails['runtime/worker'].base);
  assert.equal((await f.execute(inspect, detail)).prompts.overrideDetails[key].defaultChanged, true);
  await edit(changed.revision, { text: persisted[key].text, base: currentBase });
  const latest = (await f.execute(inspect, detail)).prompts;
  assert.deepEqual(latest.overrideDetails[key], { text: persisted[key].text, base: currentBase, defaultChanged: false });
  assert.equal(latest.revision, changed.revision + 1);
});

test('P2-05 built-in skill removals are refused and ineffective edits do not create versions', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const before = await f.read();
  const requests = t.mock.method(f.system, 'management');
  for (const name of ['github', 'feishu']) {
    await assert.rejects(f.execute(manage, { ...update, baseRevision: before.current.revision, removeSkills: [name], config: { scope: '禁止同时改动' } }), /内置技能/);
  }
  const worker = before.parts.find(item => item.key === 'runtime/worker');
  for (const patch of [{ resetAll: true }, { resetOverrides: ['runtime/worker'] }, { removeSkills: ['absent'] },
    { config: { communication: before.current.config.communication } },
    { config: { overrides: { [worker.key]: { text: worker.text } } } }]) {
    const response = await f.execute(manage, { ...update, baseRevision: before.current.revision, ...patch });
    assert.equal(response.status, 'unchanged');
    assert.equal(response.revision, before.current.revision);
  }
  const stale = await f.execute(manage, { ...update, resetAll: true, baseRevision: 1 });
  assert.equal(stale.code, 409);
  assert.ok(requests.mock.calls.every(call => call.arguments[1].method !== 'PUT'));
  assert.deepEqual((await f.read()).revisions, before.revisions);
  const daily = f.prompts.snapshot();
  const same = await f.execute(manage, { ...update, instanceId: 'root', scope: 'root_jarvis', baseRevision: daily.revision, text: daily.text });
  assert.equal(same.status, 'unchanged');
  assert.equal(f.prompts.snapshot().revision, daily.revision);
});

test('P1-06A a panel edit before the initial prompt read wins against creation at version zero', async t => {
  const f = await fixture(t);
  const save = f.system.save.bind(f.system);
  const panel = f.system.management.bind(f.system);
  t.mock.method(f.system, 'save', async input => {
    const result = await save(input);
    const { body: { current } } = await panel(create.id, { method: 'GET', path: 'prompts' });
    assert.equal(current.revision, 0);
    const changed = await panel(create.id, { method: 'PUT', path: 'prompts',
      body: { config: { ...current.config, scope: '管理页已经保存' }, baseRevision: 0 } });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.revision, 1);
    return result;
  });
  const requests = t.mock.method(f.system, 'management');
  const created = await f.execute(manage, { ...create, prompts: { scope: '创建时填写' } });
  assert.equal(created.status, 'created');
  assert.equal(created.instanceId, create.id);
  const writes = requests.mock.calls.map(call => call.arguments[1]).filter(request => request.method === 'PUT');
  assert.deepEqual(writes.map(request => [request.path, request.body.baseRevision]), [['prompts', 0]]);
  assert.equal(created.promptsApplied, false);
  assert.match(created.promptsError, /已创建.*变化/);
  const after = await f.read();
  assert.equal(after.current.revision, 1);
  assert.equal(after.current.config.scope, '管理页已经保存');
  assert.equal(after.revisions.length, 2);
});

test('invalid initial SOP reports the retained department and leaves original defaults intact', async t => {
  const f = await fixture(t);
  const result = await f.execute(manage, { ...create, prompts: { skills: { '1invalid': '核对' } } });
  assert.equal(result.status, 'created');
  assert.equal(result.promptsApplied, false);
  assert.match(result.promptsError, /已创建.*提示词/);
  const view = await f.read(result.instanceId);
  assert.deepEqual(view.current.config, view.defaults);
  assert.equal(f.system.revision, result.revision);
});

test('daily role preview and CAS change only the original daily prompt, never department engine history', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const root = { instanceId: 'root', scope: 'root_jarvis' }, text = '先明确分工，再核对结果。';
  const daily = await f.execute(inspect, { ...detail, instanceId: 'root' });
  assert.equal(daily.rootPromptRevision, daily.rootPrompt.revision);
  assert.equal(daily.rootPrompt.text, f.prompts.snapshot().text);
  assert.equal(daily.rootPrompt.textLength, daily.rootPrompt.text.length);
  const hidden = await f.execute(inspect, { ...detail, instanceId: 'root', includeRootPrompt: false });
  assert.equal(Object.hasOwn(hidden.rootPrompt, 'text'), false);
  const draft = await f.execute(inspect, { ...preview, ...root, text });
  assert.match(draft.effectiveText, /先明确分工/);
  assert.equal(f.prompts.snapshot().text, daily.rootPrompt.text);
  const saved = await f.execute(manage, { ...update, ...root, baseRevision: daily.rootPromptRevision, text });
  assert.equal(saved.effect, 'next-turn');
  assert.equal(f.prompts.snapshot().text, text);
  assert.equal((await f.execute(manage, { ...update, ...root, text: '旧稿', baseRevision: daily.rootPrompt.revision })).status, 'blocked');
  await assert.rejects(f.execute(manage, { ...update, ...root, baseRevision: saved.revision, text: ' ' }), /提示词/);
  assert.equal((await f.execute(inspect, { ...preview, ...root, resetAll: true })).text, daily.rootPrompt.text);
  assert.equal(f.prompts.snapshot().text, text);
  await f.execute(manage, { ...update, ...root, baseRevision: saved.revision, resetAll: true });
  assert.equal(f.prompts.snapshot().text, daily.rootPrompt.text);
  assert.equal((await f.read('root')).current.revision, daily.prompts.revision);
});

test('scoped edits preserve sibling settings and observe actual movement and concurrency gates', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'parent', name: '协作组' });
  const action = { action: 'update_info', instanceId: 'unit' };
  const before = (await f.system.get()).nodes.find(node => node.id === 'parent');
  const edited = await f.execute(manage, { ...action, revision: (await f.execute(inspect, detail)).systemRevision, changes: { name: '检查组', brainName: '检查助手',
    description: '只复核交付物', capabilities: '检查', model: other } });
  assert.equal(edited.saved.effect, 'next-start');
  assert.deepEqual(edited.saved.fields.sort(), ['brainName', 'capabilities', 'description', 'model', 'name']);
  const move = { ...action, revision: edited.revision, changes: { parent: 'parent' } };
  const requests = f.system.manager.foregroundRequests;
  requests.set('active', { instanceId: 'unit', title: '核对中', status: 'running', kind: 'session' });
  const blocked = await f.execute(manage, move);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error, /会话/);
  assert.equal(blocked.blockers[0].title, '核对中');
  assert.equal(f.system.revision, edited.revision);
  requests.delete('active');
  const moved = await f.execute(manage, move);
  assert.equal(moved.saved.effect, 'immediate');
  const { settingsRevision } = await f.execute(inspect, detail);
  const combined = await f.execute(manage, { ...action, revision: moved.revision, settingsRevision, changes: { description: '独立核对', concurrency: 6 } });
  assert.deepEqual(combined.saved.fields, ['description']);
  assert.equal(combined.executor.effect, 'next-start');
  assert.equal((await f.read('unit', 'settings')).blocks.executor.value.maxWorkers, 6);
  const result = await f.execute(inspect, detail);
  assert.equal(result.node.concurrency, 6);
  assert.equal(result.node.parent, 'parent');
  assert.deepEqual(result.node.models.brain, other);
  assert.deepEqual(result.node.models.worker, model);
  assert.deepEqual((await f.system.get()).nodes.find(node => node.id === 'parent'), before);
  const workers = await f.execute(manage, { ...action, revision: result.systemRevision, settingsRevision: result.settingsRevision, changes: { concurrency: 5 } });
  assert.deepEqual(workers.saved, { fields: ['concurrency'], effect: 'next-start' });
  assert.equal(workers.executor.restarting, false);
  assert.equal((await f.execute(inspect, detail)).node.concurrency, 5);
  await assert.rejects(f.execute(manage, { ...action, revision: workers.revision, changes: { parent: 'unit' } }), /循环/);
  await assert.rejects(f.execute(manage, { ...action, revision: workers.revision, settingsRevision: workers.executor.revision, changes: { concurrency: 17 } }), /并发/);
});

test('engine changes preserve untouched settings, apply tools and skills via the original service and report partial failure', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const before = (await f.read('unit', 'settings')).blocks;
  const rules = [{ id: 'check', name: '核对', instruction: '核对清单', enabled: true }];
  const change = await f.execute(manage, { ...await inspectedEngine(f), eval: { mode: 'off', model: other, rules },
    executor: { maxWorkers: 4, model: other }, workerCapabilities: { tools: ['read'], skills: ['review'] } });
  assert.equal(change.status, 'saved', JSON.stringify(change));
  const current = (await f.read('unit', 'settings')).blocks;
  assert.deepEqual(current.eval.value, { ...before.eval.value, model: other, mode: 'off' });
  assert.deepEqual(current.executor.value, { ...before.executor.value, maxWorkers: 4, model: other });
  assert.deepEqual(current.policy.value, { ...before.policy.value, rules });
  for (const block of ['eval', 'executor', 'policy']) {
    assert.ok(current[block].revision > before[block].revision);
    assert.equal(change.results[block].blockRevision, current[block].revision);
  }
  assert.equal(change.results.workerCapabilities.status, 'applied');
  assert.deepEqual(change.results.workerCapabilities.applied, { tools: ['read'], skills: ['review'] });
  const partial = await f.execute(manage, { ...await inspectedEngine(f), eval: { mode: 'observe' }, executor: { maxWorkers: 20 },
    workerCapabilities: { tools: ['write'] } });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.results.eval.status, 'saved');
  assert.equal(partial.results.executor.status, 'failed');
  assert.equal(partial.results.workerCapabilities.status, 'failed');
  assert.deepEqual((await f.read('unit', 'settings')).blocks.executor, current.executor);
  const selected = await f.execute(manage, { ...await inspectedEngine(f), workerCapabilities: { tools: ['read', 'glob'] } });
  assert.deepEqual(selected.results.workerCapabilities.applied, { tools: ['read', 'glob'], skills: ['review'] });
  const badRules = await f.execute(manage, { ...await inspectedEngine(f), eval: { mode: 'auto', rules: [...rules, ...rules] } });
  assert.equal(badRules.results.policy.status, 'failed');
  assert.equal(badRules.results.eval.status, 'blocked');
  assert.equal((await f.read('unit', 'settings')).blocks.eval.value.mode, 'observe');
  assert.equal(f.system.manager.instance('unit').phase, 'stopped');
});

test('a settings read failure reports all affected sections and preserves the independent capability result', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const observed = await inspectedEngine(f);
  const original = f.system.management.bind(f.system);
  t.mock.method(f.system, 'management', (id, request) => request.path === 'settings'
    ? { status: 503, body: {} } : original(id, request));
  const result = await f.execute(manage, { ...observed, eval: { mode: 'observe', rules: [] },
    executor: { maxWorkers: 4 }, workerCapabilities: { tools: ['read'] } });
  assert.equal(result.status, 'partial');
  for (const section of ['eval', 'policy', 'executor']) assert.equal(result.results[section].status, 'failed');
  assert.deepEqual(result.results.workerCapabilities.applied.tools, ['read']);
});

test('a busy department keeps its old permissions and the original waiting application until idle', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const manager = f.system.manager;
  manager.foregroundRequests.set('active', { instanceId: 'unit', id: 'active', kind: 'conversation', title: '核对中' });
  const changed = await f.execute(manage, { ...await inspectedEngine(f), workerCapabilities: { tools: ['read'] } });
  const pending = changed.results.workerCapabilities;
  assert.equal(pending.status, 'waiting', JSON.stringify(changed));
  assert.match(pending.note, /等待生效/);
  assert.deepEqual(pending.tools, ['read']);
  assert.deepEqual(pending.applied.tools, ['read', 'glob', 'grep']);
  assert.equal(pending.application.state, 'waiting');
  assert.equal(pending.application.confirmation, undefined);
  manager.foregroundRequests.delete('active');
  await f.system.capabilities.recover();
  assert.deepEqual((await f.read('unit', 'worker-capabilities')).applied.tools, ['read']);
});

test('the real copy plan and saveCopy keep hierarchy and full SOPs while omitting private source settings', async t => {
  const f = await fixture(t);
  await f.execute(manage, { ...create, prompts: config });
  await f.execute(manage, { ...create, id: 'child', name: '记录组', parentId: 'unit' });
  const copy = { sourceId: 'unit', targetParentId: 'root', includeDescendants: true, name: '复核组', namePrefix: '第二' };
  const before = f.system.revision;
  const plan = await f.execute(inspect, { ...copy, action: 'copy_plan' });
  assert.equal(f.system.revision, before);
  assert.deepEqual(plan.units.map(unit => unit.name), ['复核组', '第二记录组']);
  assert.ok(plan.units.every(unit => !Object.hasOwn(unit, 'seed')));
  assert.equal((await f.execute(inspect, { ...copy, action: 'copy_plan', includeDescendants: false })).units.length, 1);
  const result = await f.execute(manage, cloneFrom(copy, plan));
  assert.equal(result.status, 'cloned', JSON.stringify(result));
  assert.equal(result.createdIds.length, 2);
  assert.equal(result.saved.effect, 'added-stopped');
  assert.equal(result.revision, before + 1);
  const [parent, child] = result.createdIds;
  const graph = await f.execute(inspect, { action: 'overview' });
  assert.equal(graph.nodes.find(row => row.id === child).parent, parent);
  assert.equal(graph.nodes.find(row => row.id === parent).phase, 'stopped');
  const copied = await f.read(parent);
  assert.equal(copied.current.config.communication, config.communication);
  assert.deepEqual(copied.current.config.skills, config.skills);
  assert.equal(copied.current.source, 'copy');
  assert.equal((await f.execute(manage, cloneFrom(copy, plan))).status, 'blocked');
  await assert.rejects(f.execute(manage, { ...cloneFrom(copy, plan), replacements: [{ from: 'a', to: 'b' }] }));
});

test('a prompt change between planning and copying stops the real copy without leaving a new department', async t => {
  const f = await fixture(t);
  const initial = await f.execute(manage, create);
  const copy = { sourceId: 'unit', targetParentId: 'root' };
  const plan = await f.execute(inspect, { action: 'copy_plan', ...copy });
  const { promptRevision } = await f.execute(inspect, detail);
  const saveCopy = f.system.saveCopy.bind(f.system);
  t.mock.method(f.system, 'saveCopy', async request => {
    await f.execute(manage, { ...update, baseRevision: promptRevision, config: { delivery: '新的交付要求' } });
    return saveCopy(request);
  });
  const result = await f.execute(manage, cloneFrom(copy, plan));
  assert.equal(result.status, 'blocked');
  assert.match(result.error, /重新预览/);
  assert.equal(f.system.revision, initial.revision);
  assert.deepEqual(f.system.nodes.map(node => node.id), ['root', 'unit']);
});

test('copy cannot change prepare commands and does not expose source excerpts', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const { executor } = (await f.read('unit', 'settings')).blocks;
  const write = await f.system.management('unit', { method: 'PUT', path: 'settings/executor',
    body: { revision: executor.revision, value: { ...executor.value, prepare: 'echo private-marker sample/source' } } });
  assert.equal(write.status, 200);
  const copy = { sourceId: 'unit', targetParentId: 'root', repositories: { 'sample/source': 'sample/target' } };
  const plan = await f.execute(inspect, { ...copy, action: 'copy_plan' });
  assert.ok(!JSON.stringify(plan).includes('private-marker'));
  assert.ok(plan.hits.some(item => item.field === 'settings.executor.prepare'));
  const blocked = await f.execute(manage, cloneFrom(copy, plan));
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error, /准备命令/);
  assert.equal(f.system.nodes.length, 2);
});

test('a real competing prompt write wins CAS and an empty edit cannot create a version', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const initial = await f.read();
  await assert.rejects(f.execute(manage, { ...update, baseRevision: initial.current.revision }), /请指定/);
  const original = f.system.management.bind(f.system);
  let inserted = false;
  t.mock.method(f.system, 'management', async (id, request) => {
    if (!inserted && request.path === 'prompts' && request.method === 'PUT') {
      inserted = true;
      const competing = await original(id, { ...request, body: { ...request.body, config: { ...initial.current.config, delivery: '另一个窗口' } } });
      assert.equal(competing.status, 200);
    }
    return original(id, request);
  });
  const blocked = await f.execute(manage, { ...update, baseRevision: initial.current.revision, config });
  assert.equal(blocked.status, 'blocked');
  const latest = (await f.read()).current;
  assert.equal(latest.revision, initial.current.revision + 1);
  assert.equal(latest.config.delivery, '另一个窗口');
});

async function issueDeletion(f, context = first) {
  const issued = await f.execute(manage, remove, context);
  assert.equal(issued.status, 'confirmation_required');
  assert.match(issued.confirmationToken, /^[a-f0-9]{48}$/);
  return issued;
}

function expectFreshConfirmation(result, issued) {
  assert.equal(result.status, 'confirmation_required');
  assert.match(result.confirmationToken, /^[a-f0-9]{48}$/);
  assert.notEqual(result.confirmationToken, issued.confirmationToken);
}

test('delete denies root and missing turns, and explains the location and impact before confirmation', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  assert.equal((await f.execute(manage, { ...remove, instanceId: 'root' }, first)).status, 'denied');
  assert.equal((await f.execute(manage, remove, { ...first, turnId: null })).status, 'denied');
  const initial = await issueDeletion(f);
  assert.ok(initial.path.endsWith(' / ' + create.name));
  assert.match(initial.impact, /保留.*不会删除业务文件/);
  assert.match(initial.nextStep, /下一轮/);
});

for (const [guard, change, context, reason] of [
  ['same turn', {}, first, /同一轮/],
  ['wrong department name', { confirmName: '错误' }, second, /名称/],
  ['missing department name', { confirmName: undefined }, second, /名称/],
  ['unknown token', { confirmationToken: 'unknown' }, second, /无效/],
  ['different conversation', {}, { ...second, conversationId: 'chat-b' }, /无效|对话/],
  ['different department', { instanceId: 'other', confirmName: '记录组' }, second, /无效|部门/],
]) {
  test('P2-14 delete rejects a fresh token for ' + guard, async t => {
    const f = await fixture(t);
    await f.execute(manage, create);
    if (change.instanceId) await f.execute(manage, { ...create, id: 'other', name: '记录组' });
    const revision = f.system.revision;
    const issued = await issueDeletion(f);
    const args = { ...confirm(issued), ...change };
    if (!args.confirmName) delete args.confirmName;
    const result = await f.execute(manage, args, context);
    expectFreshConfirmation(result, issued);
    assert.match(result.reason, reason);
    assert.equal(f.system.revision, revision);
    // Revocation is per conversation and department. Another scope cannot consume the original.
    const replay = await f.execute(manage, confirm(issued), second);
    if (context.conversationId !== first.conversationId || change.instanceId) assert.equal(replay.status, 'deleted');
    else expectFreshConfirmation(replay, result);
  });
}

test('P2-14 delete rejects and revokes a fresh token after ten minutes', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const revision = f.system.revision;
  const issued = await issueDeletion(f);
  const initialTime = Date.now();
  const clock = t.mock.method(Date, 'now', () => initialTime + 600_001);
  try {
    const expired = await f.execute(manage, confirm(issued), second);
    expectFreshConfirmation(expired, issued);
    assert.match(expired.reason, /过期/);
  } finally { clock.mock.restore(); }
  expectFreshConfirmation(await f.execute(manage, confirm(issued), second), issued);
  assert.equal(f.system.revision, revision);
});

const visibleImpact = '删除核对组后会保留历史和业务文件。请确认是否删除。';
const actionsOnly = '```jarvis-actions\n[{"label":"确认删除"}]\n```';
const matterOnly = '```jarvis-matter\n{"title":"核对"}\n```';
for (const [guard, assistant, intervening] of [
  ['intervening user turn', visibleImpact, true],
  ['invisible actions only', actionsOnly],
  ['invisible matter only', matterOnly],
  ['both internal blocks and whitespace only', ' \n' + matterOnly + '\n' + actionsOnly + '\n '],
]) {
  test('P1-01/P2-14 delete revokes a fresh token after ' + guard, async t => {
    const checked = [];
    const f = await fixture(t, { isImmediateNextDeliveredTurn: (...args) => {
      checked.push(args);
      return isImmediateNextDeliveredTurn(f.store, ...args);
    } });
    await f.execute(manage, create);
    const revision = f.system.revision;
    const { conversationId, generation, dshSessionId } = f.store.sessionBinding();
    const user = { source: 'user', attempt: 1, conversationId, generation, dshSessionId };
    const issuing = { ...user, id: 'turn-one', user: '删除核对组', status: 'streaming', assistant: '' };
    f.store.addTurn(issuing);
    const issued = await issueDeletion(f, { conversationId, turnId: issuing.id });
    f.store.updateTurn({ ...issuing, status: 'complete', assistant });
    if (intervening) f.store.addTurn({ ...user, id: 'turn-two', user: '别删了', status: 'complete', assistant: '已取消。' });
    const turnId = intervening ? 'turn-three' : 'turn-two';
    f.store.addTurn({ ...user, id: turnId, user: '确认删除核对组', status: 'streaming', assistant: '' });
    const rejected = await f.execute(manage, confirm(issued), { conversationId, turnId });
    expectFreshConfirmation(rejected, issued);
    assert.deepEqual(checked, [[conversationId, issuing.id, turnId]]);
    // The invalidated token cannot even reach the delivery check on a second attempt.
    const replacement = await f.execute(manage, confirm(issued), { conversationId, turnId });
    expectFreshConfirmation(replacement, rejected);
    assert.equal(checked.length, 1);
    assert.equal(f.system.revision, revision);
    // A visible reply and the immediate next user message can use the new token.
    f.store.updateTurn({ ...f.store.turn(turnId), status: 'complete', assistant: visibleImpact + '\n' + actionsOnly });
    f.store.notification({ id: 'notice', source: 'gateway', role: 'assistant', conversationId, assistant: '已完成核对。' });
    f.store.addTurn({ ...user, id: 'next-turn', user: '确认删除核对组', status: 'streaming', assistant: '' });
    const accepted = await f.execute(manage, confirm(replacement), { conversationId, turnId: 'next-turn' });
    assert.equal(accepted.status, 'deleted');
    assert.deepEqual(checked.at(-1), [conversationId, turnId, 'next-turn']);
  });
}

test('delete requires a fresh confirmation after an unrelated revision change and after a rename', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'other', name: '记录组' });
  const current = await issueDeletion(f);
  const seen = await f.execute(inspect, { ...detail, instanceId: 'other' });
  const changed = await f.execute(manage, { action: 'update_info', instanceId: 'other', revision: seen.systemRevision,
    changes: { description: '新记录' } });
  assert.equal(changed.status, 'saved');
  const stale = await f.execute(manage, confirm(current), second);
  expectFreshConfirmation(stale, current);
  const unit = await f.execute(inspect, detail);
  const saved = await f.execute(manage, { action: 'update_info', instanceId: 'unit', revision: unit.systemRevision,
    changes: { name: '新核对组' } });
  assert.equal(saved.status, 'saved');
  const renamed = await f.execute(manage, { ...confirm(stale), confirmName: '新核对组' }, { ...first, turnId: 'three' });
  expectFreshConfirmation(renamed, stale);
  assert.equal(renamed.name, '新核对组');
  assert.equal(f.system.nodes.length, 3);
});

test('valid deletion retains files, prompt history and original parent, and a consumed token never retries a failed save', async t => {
  const f = await fixture(t);
  await f.execute(manage, { ...create, prompts: config });
  const before = await f.read();
  const database = join(f.system.stateDirectory('unit'), 'orchestrator.sqlite');
  const file = join(f.system.nodes.find(node => node.id === 'unit').workspace, 'note.txt');
  writeFileSync(file, '保留记录');
  const issued = await f.execute(manage, remove, first);
  const failed = t.mock.method(f.system, 'save', () => { throw new SystemControlError(409, '保存冲突'); }, { times: 1 });
  assert.equal((await f.execute(manage, confirm(issued), second)).status, 'blocked');
  const replay = await f.execute(manage, confirm(issued), second);
  assert.equal(replay.status, 'confirmation_required');
  assert.equal(failed.mock.callCount(), 1);
  const revision = f.system.revision;
  const deleted = await f.execute(manage, { ...confirm(replay), confirmName: '  核对组 ' }, { ...first, turnId: 'three' });
  assert.deepEqual(deleted, { status: 'deleted', name: create.name, instanceId: 'unit', revision: revision + 1 });
  assert.equal(readFileSync(file, 'utf8'), '保留记录');
  assert.equal(JSON.parse(readFileSync(f.system.file, 'utf8')).retiredParents.unit, 'root');
  assert.equal(f.system.nodes.length, 1);
  // Removed identities have no management owner. Verify retained rows read-only,
  // without trying to adopt the old workspace as a new department.
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const value = db.prepare('SELECT value FROM kv WHERE key=?');
    assert.equal(JSON.parse(value.get('prompt-revision').value), before.current.revision);
    for (const { revision } of before.revisions) {
      const version = JSON.parse(value.get('prompt-version:' + revision).value);
      assert.equal(version.revision, revision);
      if (revision === before.current.revision) assert.deepEqual(version, before.current);
    }
  } finally { db.close(); }
});

test('delete checks children and both stopped states including cleanup, live PID, and changes during final checks', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const read = f.system.get.bind(f.system);
  const snapshot = await read();
  for (const instanceId of ['root', 'unit']) {
    for (const state of [{ cleanupPending: true }, { pid: 101 }, { phase: 'running' }, { phase: 'failed' }]) {
      const changed = structuredClone(snapshot);
      Object.assign(changed.runtime.instances.find(row => row.instanceId === instanceId), state);
      const mock = t.mock.method(f.system, 'get', async () => changed);
      const blocked = await f.execute(manage, remove, first);
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.blockers[0].instanceId, instanceId);
      assert.equal(blocked.confirmationToken, undefined);
      mock.mock.restore();
    }
  }
  for (const changed of [{ state: true }, { version: true }]) {
    const issued = await f.execute(manage, remove, first);
    const mock = t.mock.method(f.system, 'get', async opts => {
      const snap = await read(opts);
      if (opts?.view === 'topology') {
        if (changed.version) snap.revision++;
        else snap.runtime.instances[0].cleanupPending = true;
      }
      return snap;
    });
    assert.equal((await f.execute(manage, confirm(issued), second)).status, 'blocked');
    mock.mock.restore();
    assert.equal(f.system.revision, snapshot.revision);
  }
  await f.execute(manage, { ...create, parentId: 'unit', id: 'child', name: '检查组' });
  const blocked = await f.execute(manage, remove, first);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.blockers[0].kind, 'child');
  assert.equal(blocked.confirmationToken, undefined);
});

test('delete bounds pending confirmations and consumes a valid one before concurrent final reads', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const old = await f.execute(manage, remove, first);
  for (let i = 0; i < 128; i++) await f.execute(manage, remove, { ...first, conversationId: 'test-' + i });
  assert.equal((await f.execute(manage, confirm(old), second)).status, 'confirmation_required');
  const args = confirm(await f.execute(manage, remove, first));
  const attempts = await Promise.all([f.execute(manage, args, second), f.execute(manage, args, second)]);
  assert.deepEqual(attempts.map(row => row.status).sort(), ['confirmation_required', 'deleted']);
});

test('P1-01 every failed attempt revokes the previous code, including blocked and aborted attempts', async t => {
  const delivered = new Set();
  const f = await fixture(t, { isImmediateNextDeliveredTurn: (chat, turn) => chat === first.conversationId && delivered.has(turn) });
  await f.execute(manage, create);
  const code = await f.execute(manage, remove, first);
  const undelivered = await f.execute(manage, confirm(code), second);
  assert.equal(undelivered.status, 'confirmation_required');
  assert.match(undelivered.reason, /送达/);
  delivered.add(first.turnId);
  delivered.add(second.turnId);
  const third = { ...first, turnId: 'three' };
  const failed = await f.execute(manage, { ...confirm(undelivered), confirmName: '不匹配' }, third);
  assert.equal(failed.status, 'confirmation_required');
  assert.equal((await f.execute(manage, confirm(undelivered), third)).status, 'confirmation_required');
  const previous = await f.execute(manage, remove, first);
  await f.execute(manage, remove, second);
  assert.equal((await f.execute(manage, confirm(previous), third)).status, 'confirmation_required');
  const aborted = await f.execute(manage, remove, first);
  await assert.rejects(f.execute(manage, confirm(aborted), { ...second, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal((await f.execute(manage, confirm(aborted), third)).status, 'confirmation_required');
  const blocked = await f.execute(manage, remove, first);
  const snap = await f.system.get();
  snap.runtime.instances.find(row => row.instanceId === 'unit').cleanupPending = true;
  const transient = t.mock.method(f.system, 'get', async () => snap, { times: 1 });
  assert.equal((await f.execute(manage, confirm(blocked), second)).status, 'blocked');
  transient.mock.restore();
  assert.equal((await f.execute(manage, confirm(blocked), third)).status, 'confirmation_required');
  assert.equal(f.system.nodes.length, 2);
});

test('P1-01 a new confirmation supersedes a pending final check, independently of other conversations', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const code = await f.execute(manage, remove, first);
  const get = f.system.get.bind(f.system);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(f.system, 'get', async options => {
    if (options?.view === 'topology') { entered.resolve(); await release.promise; }
    return get(options);
  });
  const old = f.execute(manage, confirm(code), second);
  await entered.promise;
  let replacement;
  try { replacement = await f.execute(manage, remove, second); }
  finally { release.resolve(); }
  assert.equal((await old).code, 409);
  assert.equal(f.system.nodes.length, 2);
  await f.execute(manage, remove, { conversationId: 'other-chat', turnId: 'two' });
  assert.equal((await f.execute(manage, confirm(replacement), { ...first, turnId: 'three' })).status, 'deleted');
});

test('single and subtree lifecycle operations use real child processes and never stop or restart root', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'child', name: '记录组', parentId: 'unit' });
  const action = t.mock.method(f.system, 'action');
  for (const verb of ['stop', 'restart']) {
    const denied = await f.execute(control, { action: verb, instanceId: 'root' });
    assert.equal(denied.status, 'denied');
    assert.match(denied.reason, /不能在对话中/);
  }
  assert.equal(action.mock.callCount(), 0);
  const starting = await f.execute(control, { action: 'start_subtree', instanceId: 'unit' });
  assert.deepEqual(starting.results.map(row => [row.instanceId, row.phase]), [['unit', 'running'], ['child', 'running']], JSON.stringify(starting));
  assert.ok(starting.results.every(row => row.pid > 0 && row.startup.state === 'ready'));
  const repeat = await f.execute(control, { action: 'start_subtree', instanceId: 'unit' });
  assert.ok(repeat.results.every(row => row.status === 'skipped'));
  assert.equal(action.mock.callCount(), 2);
  const restart = await f.execute(control, { action: 'restart', instanceId: 'child' });
  assert.equal(restart.phase, 'running');
  assert.notEqual(restart.pid, starting.results[1].pid);
  const stop = await f.execute(control, { action: 'stop', instanceId: 'child' });
  assert.equal(stop.phase, 'stopped');
  assert.equal(stop.pid, null);
  assert.equal((await f.execute(inspect, { action: 'overview' })).nodes.find(node => node.id === 'child').explicitlyStopped, true);
  const start = await f.execute(control, { action: 'start', instanceId: 'child' });
  assert.equal(start.phase, 'running');
  const stopped = await f.execute(control, { action: 'stop_subtree' });
  assert.equal(stopped.rootSkipped, true);
  assert.deepEqual(stopped.results.map(row => [row.instanceId, row.phase]), [['child', 'stopped'], ['unit', 'stopped']]);
  assert.ok((await f.execute(control, { action: 'stop_subtree' })).results.every(row => row.status === 'skipped'));
  assert.ok(action.mock.calls.every(({ arguments: [id] }) => id !== 'root'));
});

test('subtree uses successive revisions, reports failures, supports recovery and warns about incomplete setup', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'other', name: '检查组' });
  const { settingsRevision, systemRevision } = await f.execute(inspect, { ...detail, instanceId: 'root' });
  const snapshot = await f.system.get({ view: 'topology' });
  const calls = [];
  t.mock.method(f.system, 'get', async () => structuredClone(snapshot));
  t.mock.method(f.system, 'action', async (id, verb, revision, options) => {
    calls.push([id, verb, revision, options]);
    if (id === 'other') throw new SystemControlError(503, '无法启动，请稍后重试。');
    snapshot.revision++;
    const row = snapshot.runtime.instances.find(row => row.instanceId === id);
    Object.assign(row, { phase: 'running', pid: 102, startup: { state: id === 'root' ? 'ready' : 'blocked' } });
    return structuredClone(snapshot);
  });
  const result = await f.execute(control, { action: 'start_subtree' });
  assert.deepEqual(calls.map(([id, , revision]) => [id, revision]), [['root', 2], ['other', 3], ['unit', 3]]);
  assert.equal(result.status, 'partial');
  assert.equal(result.results[1].status, 'failed');
  assert.match(result.results[1].error, /无法启动/);
  assert.equal(result.results[2].status, 'blocked');
  assert.match(result.results[2].guidance, /等待设置/);
  const failure = await f.execute(control, { action: 'start', instanceId: 'other' });
  assert.equal(failure.status, 'failed');
  assert.equal(failure.phase, 'stopped');
  assert.equal(failure.pid, null);
  assert.match(failure.error, /无法启动/);
  const retry = await f.execute(control, { action: 'start', instanceId: 'unit', recoveryId: 'retry' });
  assert.equal(retry.status, 'blocked');
  assert.deepEqual(calls.at(-1)[3], { view: 'topology', recoveryId: 'retry' });
  snapshot.runtime.instances.find(row => row.instanceId === 'root').startup.state = 'blocked';
  snapshot.revision = systemRevision;
  const requests = t.mock.method(f.system, 'management');
  const blocked = await f.execute(manage, { ...engine, instanceId: 'root', settingsRevision, eval: { mode: 'off' }, executor: { maxWorkers: 4 } });
  assert.match(blocked.results.eval.error, /重启集团/);
  assert.equal(blocked.results.executor.status, 'blocked');
  const concurrency = await f.execute(manage, { action: 'update_info', instanceId: 'root', revision: systemRevision,
    settingsRevision, changes: { concurrency: 4 } });
  assert.equal(concurrency.status, 'blocked');
  assert.ok(requests.mock.calls.every(call => call.arguments[1].method === 'GET'));
});

test('cancellation and revoked authorization between reads and writes prevent new mutations', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const signal = AbortSignal.abort();
  await assert.rejects(f.execute(manage, remove, { ...first, signal }), { name: 'AbortError' });
  const abort = new AbortController(), original = f.system.management.bind(f.system);
  const requests = t.mock.method(f.system, 'management', async (id, request) => {
    const response = await original(id, request);
    abort.abort();
    return response;
  });
  await assert.rejects(f.execute(manage, { ...update, baseRevision: 0, config }, { signal: abort.signal }), { name: 'AbortError' });
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(requests.mock.calls[0].arguments[1].method, 'GET');
  const revision = f.system.revision;
  let checks = 0;
  await assert.rejects(f.execute(manage, { ...create, id: 'other', name: '记录组' }, {
    checkAccess() { if (++checks > 1) throw new Error('access revoked'); },
  }), /access revoked/);
  assert.equal(f.system.revision, revision);
});

test('background feedback, disabled tools and foreign agents cannot enter the organization executor', async t => {
  const runtime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { async flush() {} } }, { dataFile: ':memory:' }, {
    getSystem: () => assert.fail('denied calls must not resolve an owner'),
  });
  t.after(() => runtime.close());
  const agent = runtime.agent = { id: 'sample', ctx: { tools: {} } };
  runtime.catalog = orgManagementToolDefinitions;
  for (const name of orgManagementToolNames) {
    runtime.active = { kind: 'background' };
    await assert.rejects(runtime.executeOrgToolForAgent(agent, name, {}, { agent }), error => error.status === 403);
    runtime.active = null;
    runtime.saveTool({ revision: runtime.tools().revision, name, allowed: false });
    assert.equal(runtime.allowed(name), false);
    runtime.active = { kind: 'user', turn: { id: 'turn' } };
    await assert.rejects(runtime.executeOrgToolForAgent(agent, name, {}, { agent }), error => error.status === 403);
    await assert.rejects(runtime.executeOrgToolForAgent(agent, name, {}, { agent: {} }), error => error.status === 403);
    runtime.active = null;
  }
  runtime.agent = null;
});

test('P1-04 stopping an idle subtree persists manual stop and prevents auto-wake after reopen', async t => {
  const f = await fixture(t, { autoWakeChildren: true });
  await f.execute(manage, create);
  const target = { instanceId: create.id };
  const started = await f.execute(control, { action: 'start', ...target });
  assert.equal(started.phase, 'running');
  const manager = f.system.manager, child = manager.instance(create.id);
  assert.equal(manager.autoWakeChildren, true);
  // The two controlled adapters have no work. The real child still checks its own work before sleeping.
  child.bridge.capabilityActivity = child.native.capabilityActivity = () => ({ busy: false, work: [] });
  manager.businessIdleMs = 50;
  manager.scheduleBusinessIdle(child);
  for (let i = 0; i < 300 && child.sleepReason !== 'idle'; i++) await new Promise(resolve => setTimeout(resolve, 30));
  const unit = async () => (await f.execute(inspect, { action: 'overview' })).nodes.find(n => n.id === create.id);
  const asleep = await unit();
  assert.deepEqual([asleep.phase, asleep.sleepReason, asleep.explicitlyStopped, asleep.pid], ['stopped', 'idle', false, null]);
  assert.ok(manager.isActivatableTarget(manager.instance('root'), child));
  const calls = t.mock.method(f.system, 'action');
  const stopped = await f.execute(control, { action: 'stop_subtree', ...target });
  assert.equal(stopped.results[0].status, 'completed');
  assert.deepEqual(calls.mock.calls.map(call => call.arguments.slice(0, 2)), [[create.id, 'stop']]);
  await f.reopen();
  const restored = await unit();
  assert.deepEqual([restored.phase, restored.sleepReason, restored.explicitlyStopped, restored.pid], ['stopped', null, true, null]);
  await assert.rejects(f.system.autoWakeInstance(create.id), error => error.status === 409);
  assert.equal((await f.execute(control, { action: 'stop_subtree', ...target })).results[0].status, 'skipped');
});

test('P1-05 clone cannot plan or write without valid revision and digest', async () => {
  const execute = createOrgManagementExecutor({ getSystem() { assert.fail('invalid clone reached the owner'); } });
  const clone = { action: 'clone', sourceId: create.id, targetParentId: 'root', requestId: 'copy-test' };
  const planDigest = 'a'.repeat(64);
  for (const input of [{}, { revision: 0 }, { planDigest }, { revision: 1, planDigest: '  ' },
    { revision: 1, planDigest: 2 }, ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'].map(revision => ({ revision, planDigest }))]) {
    await assert.rejects(execute(manage, { ...clone, ...input }), error => error.status === 400 && /copy_plan.*revision.*planDigest/.test(error.message));
  }
});

test('P2-09 clone requires the request ID from copy_plan even with a current revision and digest', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const source = { sourceId: create.id, targetParentId: 'root' };
  const { revision, planDigest } = await f.execute(inspect, { action: 'copy_plan', ...source });
  const plan = t.mock.method(f.system, 'copyPlan');
  for (const input of [{}, { requestId: '' }, { requestId: '  ' }]) {
    await assert.rejects(f.execute(manage, { ...source, action: 'clone', revision, planDigest, ...input }),
      error => error.status === 400 && /copy_plan.*requestId/.test(error.message));
  }
  assert.equal(plan.mock.callCount(), 0);
  assert.equal(f.system.revision, revision);
});

test('P1-05 clone rejects a larger subtree or stale revision and reuses the preview request exactly once', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const source = { sourceId: create.id, targetParentId: 'root', includeDescendants: true, namePrefix: '第二' };
  const plan = await f.execute(inspect, { action: 'copy_plan', ...source });
  assert.match(plan.planDigest, /^[a-f0-9]{64}$/);
  assert.ok(plan.requestId);
  const saved = await f.execute(manage, { ...create, parentId: create.id, id: 'child', name: '记录组' });
  const clone = { ...source, action: 'clone', requestId: plan.requestId };
  const current = await f.execute(inspect, { action: 'copy_plan', ...source });
  assert.notEqual(plan.planDigest, current.planDigest);
  for (const version of [{ revision: current.revision, planDigest: plan.planDigest }, { revision: plan.revision, planDigest: current.planDigest }]) {
    const conflict = await f.execute(manage, { ...clone, ...version });
    assert.equal(conflict.status, 'blocked');
    assert.equal(conflict.code, 409);
    assert.equal(f.system.revision, saved.revision);
    assert.equal(f.system.nodes.length, 3);
  }
  const accepted = await f.execute(manage, { ...clone, requestId: current.requestId, revision: current.revision, planDigest: current.planDigest });
  assert.equal(accepted.status, 'cloned');
  assert.equal(accepted.saved.requestId, current.requestId);
  assert.equal(accepted.createdIds.length, 2);
  const next = { ...source, namePrefix: '第三' };
  const nextPlan = await f.execute(inspect, { action: 'copy_plan', ...next });
  const duplicate = await f.execute(manage, { ...cloneFrom(next, nextPlan), requestId: current.requestId });
  assert.equal(duplicate.status, 'blocked');
  assert.equal(duplicate.code, 409);
  assert.equal(f.system.revision, accepted.revision);
});

test('P1-05 a source prompt edit invalidates a copy preview even at an unchanged organization revision', async t => {
  const f = await fixture(t);
  await f.execute(manage, { ...create, prompts: config });
  const source = { sourceId: create.id, targetParentId: 'root', includeDescendants: false };
  const { planDigest, requestId, revision } = await f.execute(inspect, { action: 'copy_plan', ...source });
  await f.execute(manage, { ...update, baseRevision: (await f.execute(inspect, detail)).promptRevision, config: { delivery: '按新要求核对' } });
  assert.equal(f.system.revision, revision);
  const result = await f.execute(manage, { action: 'clone', ...source, planDigest, requestId, revision });
  assert.equal(result.status, 'blocked');
  assert.equal(result.code, 409);
  assert.equal(f.system.nodes.length, 2);
});

test('P1-06 every requested part requires the version seen by the caller before any read or partial write', async () => {
  const execute = createOrgManagementExecutor({ getSystem() { assert.fail('missing revision reached the owner'); } });
  const info = { action: 'update_info', instanceId: 'root' };
  const daily = { ...update, instanceId: 'root', scope: 'root_jarvis', text: '核对后再答复。' };
  const tools = { workerCapabilities: { tools: ['read'] } };
  for (const [input, key] of [
    [{ ...info, changes: { description: '核对' } }, 'revision'],
    [{ ...info, baseRevision: 0, changes: { name: '核对' } }, 'revision'],
    [{ ...info, revision: 0, changes: { brainName: '核对助手' } }, 'assistantRevision'],
    [{ ...info, revision: 0, changes: { name: '核对', concurrency: 2 } }, 'settingsRevision'],
    [{ ...update, config }, 'baseRevision'], [{ ...update, revision: 0, resetAll: true }, 'baseRevision'],
    [daily, 'baseRevision'], [{ ...daily, revision: 0 }, 'baseRevision'],
    [{ ...engine, eval: { mode: 'observe' } }, 'settingsRevision'],
    [{ ...engine, eval: { rules: [] } }, 'settingsRevision'],
    [{ ...engine, policy: { rules: [] } }, 'settingsRevision'],
    [{ ...engine, executor: { maxWorkers: 5 } }, 'settingsRevision'],
    [{ ...engine, ...tools }, 'capabilitiesRevision'],
    [{ ...engine, settingsRevision: 0, eval: { mode: 'off' }, ...tools }, 'capabilitiesRevision'],
    [{ ...engine, capabilitiesRevision: 0, eval: { mode: 'off' }, ...tools }, 'settingsRevision'],
  ]) await assert.rejects(execute(manage, input), error => error.status === 400 && /detail/.test(error.message) && error.message.includes(key));
});

test('P1-06 detail exposes owner revisions and stale department and prompt edits cannot overwrite panel changes', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await f.execute(inspect, detail);
  assert.equal(seen.systemRevision, f.system.revision);
  const prompts = await f.read();
  assert.equal(seen.promptRevision, prompts.current.revision);
  const blocks = (await f.read(create.id, 'settings')).blocks;
  assert.ok(Number.isSafeInteger(seen.settingsRevision));
  for (const key of ['eval', 'executor', 'policy']) assert.equal(seen.settings[key].revision, blocks[key].revision);
  assert.equal(seen.capabilitiesRevision, (await f.read(create.id, 'worker-capabilities')).revision);
  const panel = await f.system.save({ revision: seen.systemRevision, update: { id: create.id, changes: { description: '保留这份职责' } } });
  const info = await f.execute(manage, { action: 'update_info', instanceId: create.id, revision: seen.systemRevision, changes: { description: '旧草稿' } });
  assert.equal(info.status, 'blocked');
  assert.equal(info.code, 409);
  for (const field of ['revision', 'baseRevision']) {
    await assert.rejects(f.execute(manage, { ...engine, [field]: seen.systemRevision, executor: { maxWorkers: 6 } }), error => error.status === 400);
  }
  assert.equal(f.system.revision, panel.revision);
  assert.equal(f.system.nodes.find(node => node.id === create.id).description, '保留这份职责');
  assert.deepEqual((await f.read(create.id, 'settings')).blocks.executor, blocks.executor);
  await assert.rejects(f.execute(manage, { ...engine, settingsRevision: { eval: seen.settings.eval.revision },
    eval: { mode: 'off', rules: [] } }), error => error.status === 400);
  assert.deepEqual((await f.read(create.id, 'settings')).blocks.eval, blocks.eval);
  const response = await f.system.management(create.id, { method: 'PUT', path: 'prompts',
    body: { baseRevision: seen.promptRevision, config: { ...prompts.current.config, communication: '保留这份沟通要求' } } });
  assert.equal(response.status, 200);
  const conflict = await f.execute(manage, { ...update, baseRevision: seen.promptRevision, config: { communication: '旧草稿' } });
  assert.equal(conflict.status, 'blocked');
  assert.equal(conflict.code, 409);
  const after = await f.read();
  assert.equal(after.current.revision, response.body.revision);
  assert.equal(after.current.config.communication, '保留这份沟通要求');
});

test('P1-06 a panel save during a running detail query cannot pair stale metadata with a newer revision', async t => {
  const f = await fixture(t);
  const initial = await f.execute(manage, { ...create, description: '原职责' });
  const started = await f.execute(control, { action: 'start', instanceId: create.id });
  assert.equal(started.phase, 'running');
  const state = f.system.manager.state.bind(f.system.manager);
  t.mock.method(f.system.manager, 'state', async id => {
    const current = await state(id);
    await f.system.save({ revision: initial.revision, update: { id, changes: { description: '面板更新' } } });
    return current;
  }, { times: 1 });
  const seen = await f.execute(inspect, detail);
  assert.equal(f.system.revision, initial.revision + 1);
  assert.equal(seen.node.description, '原职责');
  assert.equal(seen.systemRevision, initial.revision);
  const stale = await f.execute(manage, { action: 'update_info', instanceId: create.id,
    revision: seen.systemRevision, changes: { description: '依据旧职责的更改' } });
  assert.equal(stale.code, 409);
  assert.equal((await f.execute(inspect, detail)).node.description, '面板更新');
});

const reviewRule = { id: 'check', name: '核对', enabled: true, instruction: '核对交付清单。' };

test('P1-06 panel writes win each settings and worker permission conflict independently', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const { settingsRevision, capabilitiesRevision } = await f.execute(inspect, detail);
  const before = (await f.read(create.id, 'settings')).blocks;
  const edits = { eval: { mode: 'off' }, executor: { maxWorkers: 5 }, policy: { rules: [reviewRule] } };
  for (const [key, patch] of Object.entries(edits)) {
    const response = await f.system.management(create.id, { method: 'PUT', path: 'settings/' + key,
      body: { revision: before[key].revision, value: { ...before[key].value, ...patch } } });
    assert.equal(response.status, 200);
  }
  const permissions = await f.system.management(create.id, { method: 'PUT', path: 'worker-capabilities',
    body: { revision: capabilitiesRevision, tools: ['read'], skills: ['review'] } });
  assert.equal(permissions.status, 200);
  const panel = (await f.read(create.id, 'settings')).blocks;
  for (const [section, patch] of [
    ['eval', { eval: { mode: 'auto' } }], ['executor', { executor: { maxWorkers: 6 } }],
    ['policy', { eval: { rules: [] } }], ['workerCapabilities', { workerCapabilities: { tools: ['glob'] } }],
  ]) {
    const result = await f.execute(manage, { ...engine, ...patch, ...(section === 'workerCapabilities' ? { capabilitiesRevision } : { settingsRevision }) });
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.results?.[section]?.code ?? result.code, 409);
  }
  const staleConcurrency = await f.execute(manage, { action: 'update_info', instanceId: create.id,
    revision: f.system.revision, settingsRevision, changes: { concurrency: 6 } });
  assert.equal(staleConcurrency.status, 'blocked');
  assert.equal(staleConcurrency.code, 409);
  const after = (await f.read(create.id, 'settings')).blocks;
  for (const key of Object.keys(edits)) assert.deepEqual(after[key], panel[key]);
  const latest = await f.read(create.id, 'worker-capabilities');
  assert.equal(latest.revision, permissions.body.revision);
  assert.deepEqual(latest.tools, ['read']);
  assert.deepEqual(latest.skills, ['review']);
});

test('P1-06 malformed versions or fields from another action cannot reach any owner', async () => {
  let reads = 0;
  const execute = createOrgManagementExecutor({ getSystem() { reads++; } });
  for (const args of [
    { ...engine, settingsRevision: { executor: -1 }, executor: { maxWorkers: 5 } },
    { ...engine, settingsRevision: { source: 0 }, eval: { mode: 'auto' } },
    { ...engine, capabilitiesRevision: 0.5, workerCapabilities: { tools: [] } },
    { ...update, baseRevision: 0, revision: 1, config },
    { ...update, baseRevision: Number.MAX_SAFE_INTEGER + 1, config },
    { ...create, revision: 0 }, { ...remove, requestId: 'copy-id' },
  ]) await assert.rejects(execute(manage, args, first), error => error.status === 400);
  assert.equal(reads, 0);
});

test('P1-06 concurrent organization change during a concurrency-only edit blocks the actual executor save', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await f.execute(inspect, detail);
  const original = f.system.management.bind(f.system);
  t.mock.method(f.system, 'management', async (id, request, options) => {
    if (request.path === 'settings/executor') {
      await f.system.save({ revision: seen.systemRevision, update: { id, changes: { name: '记录组' } } });
    }
    return original(id, request, options);
  });
  const result = await f.execute(manage, { action: 'update_info', instanceId: create.id, revision: seen.systemRevision,
    settingsRevision: seen.settingsRevision, changes: { concurrency: 6 } });
  assert.equal(result.code, 409);
  assert.equal(result.status, 'blocked');
  const after = await f.execute(inspect, detail);
  assert.equal(after.node.name, '记录组');
  assert.equal(after.settingsRevision, seen.settingsRevision);
  assert.deepEqual(after.settings.executor, seen.settings.executor);
});

// Queue the real management write behind an unfinished operation, after all
// foreground checks. Scoped metadata saves can still advance the topology.
for (const cancel of [false, true]) test(cancel
  ? 'P1-11 cancelling a queued write prevents dispatch even after the queue resumes'
  : 'P1-06B changing the organization while a concurrency write is queued prevents dispatch', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await f.execute(inspect, detail);
  const manager = f.system.manager, item = manager.instance(create.id);
  const queued = Promise.withResolvers(), release = Promise.withResolvers(), abort = new AbortController();
  const original = manager.management.bind(manager);
  const wire = t.mock.method(item.management.native.wire, 'call');
  t.mock.method(manager, 'management', (id, request, options) => {
    if (request.path !== 'settings/executor') return original(id, request, options);
    const previous = manager.exclusive(item, () => release.promise, { kind: 'management', queue: true });
    const pending = original(id, request, options);
    queued.resolve();
    return previous.then(() => pending);
  });
  const pending = f.execute(manage, { action: 'update_info', instanceId: create.id,
    revision: seen.systemRevision, settingsRevision: seen.settingsRevision, changes: { concurrency: 6 } }, { signal: abort.signal });
  try {
    await Promise.race([queued.promise, pending.then(() => assert.fail('the executor write never queued'))]);
    if (cancel) abort.abort();
    else await f.system.save({ revision: seen.systemRevision, update: { id: create.id, changes: { description: '管理页已更新' } } });
  } finally { release.resolve(); }
  if (cancel) await assert.rejects(pending, { name: 'AbortError' });
  else {
    const result = await pending;
    assert.equal(result.code, 409);
    assert.match(result.error, /组织配置版本已变化/);
  }
  assert.equal(wire.mock.calls.some(call => call.arguments[1]?.path === 'settings/executor'), false);
  const after = await f.execute(inspect, detail);
  assert.equal(after.settingsRevision, seen.settingsRevision);
  assert.deepEqual(after.settings.executor, seen.settings.executor);
});

test('P1-06 a settings response without the shared version cannot authorize a write', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await inspectedEngine(f);
  const original = f.system.management.bind(f.system);
  const requests = t.mock.method(f.system, 'management', async (id, request) => {
    const response = await original(id, request);
    if (request.path === 'settings') delete response.body.revision;
    return response;
  });
  const result = await f.execute(manage, { ...seen, executor: { maxWorkers: 6 } });
  assert.equal(result.status, 'failed');
  assert.match(result.results.executor.error, /版本/);
  assert.ok(requests.mock.calls.every(call => call.arguments[1].method === 'GET'));
});

test('P1-07 a rejected switch out of auto mode must never activate new rules', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const setAuto = await f.execute(manage, { ...await inspectedEngine(f), eval: { mode: 'auto' } });
  assert.equal(setAuto.status, 'saved');
  const original = f.system.management.bind(f.system);
  const before = (await f.read(create.id, 'settings')).blocks;
  assert.equal(before.eval.value.mode, 'auto');
  const writes = [];
  t.mock.method(f.system, 'management', async (id, request) => {
    if (request.method === 'PUT') {
      writes.push(request.path);
      if (request.path === 'settings/eval') return { status: 503, body: {} };
    }
    return original(id, request);
  });
  const failed = await f.execute(manage, { ...await inspectedEngine(f), eval: { mode: 'observe', rules: [reviewRule] } });
  assert.equal(failed.results.eval.status, 'failed');
  assert.equal(failed.results.policy.status, 'blocked');
  assert.deepEqual(writes, ['settings/eval']);
  const after = (await f.read(create.id, 'settings')).blocks;
  assert.deepEqual(after.eval, before.eval);
  assert.deepEqual(after.policy, before.policy);
});

async function observeFixture(t) {
  const f = await fixture(t);
  await f.execute(manage, create);
  const result = await f.execute(manage, { ...await inspectedEngine(f), eval: { mode: 'observe' } });
  assert.equal(result.status, 'saved');
  const before = await f.execute(inspect, detail);
  assert.equal(before.settings.eval.value.mode, 'observe');
  return { f, before };
}

test('P1-07 A cancellation after saving policy leaves dispatch in observe mode', async t => {
  const { f, before } = await observeFixture(t);
  const abort = new AbortController();
  const original = f.system.management.bind(f.system);
  const requests = t.mock.method(f.system, 'management', async (id, request) => {
    const result = await original(id, request);
    if (request.path === 'settings/policy' && result.status === 200) abort.abort();
    return result;
  });
  await assert.rejects(f.execute(manage, { ...engine, settingsRevision: before.settingsRevision,
    eval: { mode: 'auto' }, policy: { rules: [reviewRule] }, executor: { maxWorkers: 5 } },
  { signal: abort.signal }), { name: 'AbortError' });
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[1].path), ['settings', 'settings/policy']);
  const after = await f.execute(inspect, detail);
  assert.deepEqual(after.settings.eval, before.settings.eval);
  assert.deepEqual(after.settings.executor, before.settings.executor);
  assert.deepEqual(after.settings.policy.rules, [reviewRule]);
  assert.equal(after.settingsRevision, before.settingsRevision + 1);
});

test('P1-07 B rejected policy on observe to auto prevents any attempt to enable automatic dispatch', async t => {
  const { f, before } = await observeFixture(t);
  const original = f.system.management.bind(f.system);
  const writes = [];
  t.mock.method(f.system, 'management', async (id, request) => {
    if (request.method === 'PUT') {
      writes.push(request.path);
      if (request.path === 'settings/policy') return { status: 503, body: {} };
    }
    return original(id, request);
  });
  const result = await f.execute(manage, { ...engine, settingsRevision: before.settingsRevision,
    eval: { mode: 'auto', rules: [reviewRule] } });
  assert.deepEqual(writes, ['settings/policy']);
  assert.equal(result.results.policy.status, 'failed');
  assert.equal(result.results.eval.status, 'blocked');
  const after = await f.execute(inspect, detail);
  assert.equal(after.settingsRevision, before.settingsRevision);
  assert.deepEqual(after.settings, before.settings);
});

test('P1-07 already in auto, an invalid new model cannot activate the proposed rules', async t => {
  const { f, before } = await observeFixture(t);
  const active = await f.execute(manage, { ...engine, settingsRevision: before.settingsRevision, eval: { mode: 'auto' } });
  assert.equal(active.status, 'saved');
  const seen = await f.execute(inspect, detail);
  assert.equal(seen.settings.eval.value.mode, 'auto');
  const wire = f.system.manager.instance(create.id).management.native.wire, handler = wire.handler.bind(wire);
  t.mock.method(wire, 'handler', (method, input, signal) => {
    if (method === 'resolveModel') throw new Error('模型不可用');
    return handler(method, input, signal);
  });
  const requests = t.mock.method(f.system, 'management');
  const result = await f.execute(manage, { ...engine, settingsRevision: seen.settingsRevision,
    eval: { mode: 'auto', model: other }, policy: { rules: [reviewRule] } });
  assert.equal(result.results.eval.status, 'failed');
  assert.equal(result.results.policy.status, 'blocked');
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[1].path), ['settings', 'settings/eval']);
  const after = await f.execute(inspect, detail);
  assert.equal(after.settingsRevision, seen.settingsRevision);
  assert.deepEqual(after.settings, seen.settings);
});

for (const live of [false, true]) test('P1-11 cancellation during model verification prevents a real settings commit ' +
  (live ? 'while running' : 'while stopped'), async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  if (live) assert.equal((await f.execute(control, { action: 'start', instanceId: create.id })).phase, 'running');
  const seen = await f.execute(inspect, detail);
  const abort = new AbortController(), item = f.system.manager.instance(create.id);
  const wire = (live ? item : item.management).native.wire, handler = wire.handler.bind(wire);
  t.mock.method(wire, 'handler', (method, input, signal) => {
    if (method === 'resolveModel') abort.abort();
    return handler(method, input, signal);
  });
  await assert.rejects(f.execute(manage, { ...engine, settingsRevision: seen.settingsRevision, eval: { model: other } },
    { signal: abort.signal }), { name: 'AbortError' });
  assert.equal(abort.signal.aborted, true);
  const after = await f.execute(inspect, detail);
  assert.equal(after.settingsRevision, seen.settingsRevision);
  assert.deepEqual(after.settings, seen.settings);
});

test('P1-07 a competing policy edit inside model verification conflicts before the eval write', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await f.execute(inspect, detail);
  const policy = (await f.read(create.id, 'settings')).blocks.policy;
  const wire = f.system.manager.instance(create.id).management.native.wire, handler = wire.handler.bind(wire);
  let competing;
  t.mock.method(wire, 'handler', async (method, input, signal) => {
    if (method === 'resolveModel') {
      // The owner may independently save a different block while resolving a
      // model. Exercise its real management route without the outer UI queue.
      competing = await wire.call('management', { method: 'PUT', path: 'settings/policy',
        body: { revision: policy.revision, value: { ...policy.value, rules: [reviewRule] } } });
    }
    return handler(method, input, signal);
  });
  const result = await f.execute(manage, { ...engine, settingsRevision: seen.settingsRevision, eval: { model: other } });
  assert.equal(competing?.status, 200);
  assert.equal(result.code, 409);
  const after = await f.execute(inspect, detail);
  assert.deepEqual(after.settings.policy.rules, [reviewRule]);
  assert.deepEqual(after.settings.eval, seen.settings.eval);
  assert.equal(after.settingsRevision, seen.settingsRevision + 1);
});

test('P1-07 only entering auto mode saves policy first and all steps chain global versions including no-ops', async t => {
  const { f, before } = await observeFixture(t);
  const calls = t.mock.method(f.system, 'management');
  const request = { ...engine, eval: { mode: 'auto', rules: [reviewRule] }, executor: { maxWorkers: 5 } };
  let version = before.settingsRevision;
  for (const increment of [1, 0]) {
    calls.mock.resetCalls();
    const result = await f.execute(manage, { ...request, settingsRevision: version });
    assert.equal(result.status, 'saved', JSON.stringify(result));
    const requests = calls.mock.calls.map(call => call.arguments[1]);
    assert.deepEqual(requests.map(entry => entry.path), increment
      ? ['settings', 'settings/policy', 'settings/eval', 'settings/executor']
      : ['settings', 'settings/eval', 'settings/policy', 'settings/executor']);
    for (const write of requests.slice(1)) {
      assert.equal(write.body.revision, version);
      const key = write.path.split('/')[1];
      version += increment;
      assert.equal(result.results[key].revision, version);
    }
    const after = await f.execute(inspect, detail);
    assert.equal(after.settingsRevision, version);
    assert.equal(after.settings.eval.value.mode, 'auto');
    assert.deepEqual(after.settings.policy.rules, [reviewRule]);
    assert.equal(after.settings.executor.value.maxWorkers, 5);
  }
});

for (const live of [false, true]) test('P1-07 C an intervening panel switch back to auto mode stops the pending rules ' +
  (live ? 'while running' : 'while stopped'), async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  if (live) assert.equal((await f.execute(control, { action: 'start', instanceId: create.id })).phase, 'running');
  const auto = await f.execute(manage, { ...await inspectedEngine(f), eval: { mode: 'auto' } });
  const before = (await f.read(create.id, 'settings')).blocks;
  assert.equal(before.eval.value.mode, 'auto');
  const original = f.system.management.bind(f.system);
  let competing;
  const requests = t.mock.method(f.system, 'management', async (id, request) => {
    const result = await original(id, request);
    if (request.method === 'PUT' && request.path === 'settings/eval' && result.status === 200) {
      competing = await original(id, { method: 'PUT', path: 'settings/eval',
        body: { revision: result.body.blockRevision, value: { ...request.body.value, mode: 'auto' } } });
    }
    return result;
  });
  const result = await f.execute(manage, { ...engine, settingsRevision: auto.results.eval.revision, eval: { mode: 'observe', rules: [reviewRule] } });
  assert.equal(competing.status, 200);
  assert.equal(result.status, 'partial');
  assert.equal(result.results.eval.status, 'saved');
  assert.equal(result.results.policy.code, 409);
  assert.equal(result.results.policy.status, 'blocked');
  const calls = requests.mock.calls.map(call => call.arguments[1]);
  assert.deepEqual(calls.map(request => request.path), ['settings', 'settings/eval', 'settings/policy']);
  assert.equal(calls.at(-1).body.revision, result.results.eval.revision);
  assert.equal(result.code, 409);
  const after = (await f.read(create.id, 'settings')).blocks;
  assert.equal(after.eval.revision, competing.body.revision);
  assert.equal(after.eval.value.mode, 'auto');
  assert.deepEqual(after.policy, before.policy);
});

test('P1-07 engine writes follow the safety order and cancellation stops each remaining write', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const original = f.system.management.bind(f.system);
  const order = ['settings/eval', 'settings/policy', 'settings/executor', 'worker-capabilities'];
  for (const cut of [1, 2, 3, 4]) {
    const before = (await f.read(create.id, 'settings')).blocks;
    const mode = before.eval.value.mode === 'off' ? 'observe' : 'off';
    const tools = ['read'];
    const observed = await inspectedEngine(f);
    const initialTools = (await f.read(create.id, 'worker-capabilities')).tools;
    const rules = [{ ...reviewRule, name: '核对' + cut }];
    const writes = [], abort = new AbortController();
    const mock = t.mock.method(f.system, 'management', async (id, request) => {
      const response = await original(id, request);
      if (request.method === 'PUT') {
        writes.push(request.path);
        if (writes.length === cut && cut < order.length) abort.abort();
      }
      return response;
    });
    const pending = f.execute(manage, { ...observed, eval: { mode, rules },
      executor: { maxWorkers: 3 + cut }, workerCapabilities: { tools } }, { signal: abort.signal });
    if (cut < order.length) await assert.rejects(pending, { name: 'AbortError' });
    else assert.equal((await pending).status, 'saved');
    mock.mock.restore();
    assert.deepEqual(writes, order.slice(0, cut));
    const after = (await f.read(create.id, 'settings')).blocks;
    assert.equal(after.eval.value.mode, mode);
    assert.equal(after.executor.value.maxWorkers, cut > 2 ? 3 + cut : before.executor.value.maxWorkers);
    assert.deepEqual((await f.read(create.id, 'worker-capabilities')).tools, cut === order.length ? tools : initialTools);
    if (cut > 1) assert.deepEqual(after.policy.value.rules, rules);
    else assert.deepEqual(after.policy, before.policy);
  }
});

test('P2-01 skipped targets do not turn a fully failed batch into partial success', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'child', parentId: create.id, name: '记录组' });
  assert.equal((await f.execute(control, { action: 'start', instanceId: create.id })).phase, 'running');
  f.system.validateModel = () => false;
  const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
  assert.deepEqual(result.results.map(row => [row.instanceId, row.status]), [[create.id, 'skipped'], ['child', 'failed']]);
  assert.match(result.results[1].error, /模型/);
  assert.equal(result.status, 'failed');
});

for (const code of [409, 503]) {
  test(`P2-01 a ${code} refreshes the revision before starting the next sibling`, async t => {
    const f = await fixture(t);
    await f.execute(manage, create);
    await f.execute(manage, { ...create, id: 'branch', parentId: create.id, name: '整理组' });
    await f.execute(manage, { ...create, id: 'leaf', parentId: 'branch', name: '复核组' });
    await f.execute(manage, { ...create, id: 'child', parentId: create.id, name: '记录组' });
    assert.equal((await f.execute(control, { action: 'start', instanceId: create.id })).phase, 'running');
    const firstRevision = f.system.revision, action = f.system.action.bind(f.system);
    const requests = t.mock.method(f.system, 'action', async (id, verb, revision, options) => {
      if (id === 'branch') {
        await f.system.save({ revision, update: { id, changes: { description: '另一个窗口保存' } } });
        if (code === 503) throw new SystemControlError(503, '暂时无法启动。');
      }
      return action(id, verb, revision, options);
    });
    const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
    assert.deepEqual(requests.mock.calls.map(call => call.arguments.slice(0, 3)),
      [['branch', 'start', firstRevision], ['child', 'start', firstRevision + 1]]);
    assert.equal(result.revision, firstRevision + 1);
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.results.map(row => [row.instanceId, row.status]), [
      [create.id, 'skipped'], ['branch', code === 409 ? 'blocked' : 'failed'], ['leaf', 'blocked'], ['child', 'completed'],
    ]);
    if (code === 409) assert.equal(result.results[1].code, 409);
    else assert.match(result.results[1].error, /暂时无法启动/);
    assert.equal(result.results[2].error, '上级部门未能启动，已跳过');
    assert.equal(f.system.manager.instance('child').phase, 'running');
    assert.equal(f.system.manager.instance('leaf').phase, 'stopped');
  });
}

test('P1-10 moving a branch within the requested tree blocks both the branch and its unchanged direct child', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'branch', parentId: create.id, name: '整理组' });
  await f.execute(manage, { ...create, id: 'leaf', parentId: 'branch', name: '复核组' });
  await f.execute(manage, { ...create, id: 'other', parentId: create.id, name: '检查组' });
  const action = f.system.action.bind(f.system);
  const requests = t.mock.method(f.system, 'action', async (id, verb, revision, options) => {
    const next = await action(id, verb, revision, options);
    if (id !== create.id) return next;
    await f.system.save({ revision: next.revision, update: { id: 'branch', changes: { parent: 'other' } } });
    return f.system.get(options);
  });
  const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
  assert.equal(f.system.nodes.find(node => node.id === 'leaf').parent, 'branch');
  assert.equal(f.system.nodes.find(node => node.id === 'branch').parent, 'other');
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[0]), [create.id, 'other']);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.results.slice(1, 3).map(row => [row.instanceId, row.status, row.error]),
    ['branch', 'leaf'].map(id => [id, 'blocked', '所属组织层级已变动，已跳过']));
  for (const id of ['branch', 'leaf']) assert.equal(f.system.manager.instance(id).phase, 'stopped');
  assert.equal(f.system.manager.instance('other').phase, 'running');
});

test('P1-10 a skipped ancestor can stop while another department is starting', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'branch', parentId: create.id, name: '整理组' });
  await f.execute(manage, { ...create, id: 'leaf', parentId: 'branch', name: '复核组' });
  assert.equal((await f.execute(control, { action: 'start', instanceId: create.id })).phase, 'running');
  const action = f.system.action.bind(f.system);
  const requests = t.mock.method(f.system, 'action', async (id, verb, revision, options) => {
    const next = await action(id, verb, revision, options);
    return id === 'branch' ? action(create.id, 'stop', next.revision, options) : next;
  });
  const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[0]), ['branch']);
  assert.deepEqual(result.results.map(row => [row.instanceId, row.status]), [
    [create.id, 'skipped'], ['branch', 'completed'], ['leaf', 'blocked'],
  ]);
  assert.equal(result.results[2].error, '上级部门当前未正常运行，已跳过启动');
  assert.equal(result.status, 'partial');
  assert.equal(f.system.manager.instance(create.id).phase, 'stopped');
  assert.equal(f.system.manager.instance('branch').phase, 'running');
  assert.equal(f.system.manager.instance('leaf').phase, 'stopped');
});

for (const [condition, change] of [
  ['waiting for setup', { startup: { state: 'blocked' } }],
  ['awaiting cleanup', { cleanupPending: true }],
  ['missing from the runtime snapshot', null],
]) test('P1-10 a skipped ancestor now ' + condition + ' blocks starting descendants', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'branch', parentId: create.id, name: '整理组' });
  await f.execute(manage, { ...create, id: 'leaf', parentId: 'branch', name: '复核组' });
  const snapshot = await f.system.get({ view: 'topology' });
  const rows = snapshot.runtime.instances;
  const ancestor = rows.find(row => row.instanceId === create.id);
  const running = { phase: 'running', startup: { state: 'ready' }, cleanupPending: false };
  Object.assign(ancestor, running);
  t.mock.method(f.system, 'get', async () => structuredClone(snapshot));
  const requests = t.mock.method(f.system, 'action', async id => {
    Object.assign(rows.find(row => row.instanceId === id), running);
    if (change) Object.assign(ancestor, change);
    else rows.splice(rows.indexOf(ancestor), 1);
    return structuredClone(snapshot);
  });
  const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[0]), ['branch']);
  assert.deepEqual(result.results.map(row => row.status), ['skipped', 'completed', 'blocked']);
  assert.equal(result.results[2].error, '上级部门当前未正常运行，已跳过启动');
});

test('P1-10 stopping detects movement above the requested subtree, including its head', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'other', name: '检查组' });
  await f.execute(manage, { ...create, id: 'branch', parentId: create.id, name: '整理组' });
  await f.execute(manage, { ...create, id: 'leaf', parentId: 'branch', name: '复核组' });
  await f.execute(manage, { ...create, id: 'sibling', parentId: 'branch', name: '归档组' });
  const blocked = await f.execute(control, { action: 'start_subtree', instanceId: 'branch' });
  assert.equal(blocked.results[0].error, '上级部门当前未正常运行，已跳过启动');
  assert.ok(blocked.results.every(row => row.status === 'blocked'));
  assert.equal((await f.execute(control, { action: 'start', instanceId: create.id })).phase, 'running');
  assert.equal((await f.execute(control, { action: 'start_subtree', instanceId: 'branch' })).status, 'completed');
  const action = f.system.action.bind(f.system);
  const requests = t.mock.method(f.system, 'action', async (id, verb, revision, options) => {
    const next = await action(id, verb, revision, options);
    if (id !== 'sibling') return next;
    await f.system.save({ revision: next.revision, update: { id: create.id, changes: { parent: 'other' } } });
    return f.system.get(options);
  });
  const result = await f.execute(control, { action: 'stop_subtree', instanceId: 'branch' });
  assert.equal(f.system.nodes.find(node => node.id === create.id).parent, 'other');
  assert.deepEqual(requests.mock.calls.map(call => call.arguments.slice(0, 2)), [['sibling', 'stop']]);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.results.slice(1).map(row => [row.instanceId, row.status, row.error]),
    ['leaf', 'branch'].map(id => [id, 'blocked', '所属组织层级已变动，已跳过']));
  for (const id of ['leaf', 'branch']) assert.equal(f.system.manager.instance(id).phase, 'running');
});

test('P1-10 a parent waiting for setup prevents starting descendants on the first run and on repeat', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'child', parentId: create.id, name: '记录组' });
  const snapshot = await f.system.get({ view: 'topology' });
  t.mock.method(f.system, 'get', async () => structuredClone(snapshot));
  const requests = t.mock.method(f.system, 'action', async id => {
    Object.assign(snapshot.runtime.instances.find(row => row.instanceId === id),
      { phase: 'running', pid: 102, startup: { state: 'blocked' } });
    return structuredClone(snapshot);
  });
  for (let i = 0; i < 2; i++) {
    const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
    assert.equal(result.status, 'failed');
    assert.equal(result.results[0].status, 'blocked');
    assert.match(result.results[0].guidance, /等待设置/);
    assert.equal(result.results[1].status, 'blocked');
    assert.equal(result.results[1].error, '上级部门未能启动，已跳过');
    assert.deepEqual(requests.mock.calls.map(call => call.arguments[0]), [create.id]);
  }
});

test('P2-01 a failed refresh after a 503 prevents further actions with an unknown topology', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'child', parentId: create.id, name: '记录组' });
  await f.execute(manage, { ...create, id: 'other', parentId: create.id, name: '检查组' });
  assert.equal((await f.execute(control, { action: 'start', instanceId: create.id })).phase, 'running');
  const snapshot = await f.system.get({ view: 'topology' });
  const reads = t.mock.method(f.system, 'get', async () => {
    if (reads.mock.callCount() === 0) return snapshot;
    throw new SystemControlError(503, '暂时无法读取组织架构。');
  });
  const requests = t.mock.method(f.system, 'action', async () => { throw new SystemControlError(503, '暂时无法启动。'); });
  const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [{ view: 'topology' }, { view: 'topology' }]);
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[0]), ['child']);
  assert.equal(result.revision, null);
  assert.equal(result.status, 'failed');
  assert.equal(result.results[1].error, '暂时无法启动。');
  assert.equal(result.results[2].status, 'blocked');
  assert.match(result.results[2].error, /无法核对/);
});

test('P2-01 refreshing a 409 cannot start a moved department or expand the original request', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'child', parentId: create.id, name: '记录组' });
  const action = f.system.action.bind(f.system);
  const requests = t.mock.method(f.system, 'action', async (id, verb, revision, options) => {
    if (id === create.id) {
      const moved = await f.system.save({ revision, update: { id: 'child', changes: { parent: 'root' } } });
      await f.system.save({ revision: moved.revision, nodes: [...moved.nodes,
        { id: 'new-unit', name: '汇总组', kind: 'instance', parent: create.id }] });
    }
    return action(id, verb, revision, options);
  });
  const result = await f.execute(control, { action: 'start_subtree', instanceId: create.id });
  assert.equal(f.system.nodes.find(node => node.id === 'child').parent, 'root');
  assert.equal(f.system.nodes.find(node => node.id === 'new-unit').parent, create.id);
  assert.deepEqual(requests.mock.calls.map(call => call.arguments[0]), [create.id]);
  assert.equal(result.status, 'failed');
  assert.equal(result.revision, f.system.revision);
  assert.equal(result.results[0].code, 409);
  for (const id of [create.id, 'child', 'new-unit']) assert.equal(f.system.manager.instance(id).phase, 'stopped');
});

test('P2-01 a rejected stop is still a failure when the running department is waiting for settings', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const snapshot = await f.system.get({ view: 'topology' });
  Object.assign(snapshot.runtime.instances.find(row => row.instanceId === create.id),
    { phase: 'running', pid: 102, startup: { state: 'blocked' } });
  t.mock.method(f.system, 'get', async () => structuredClone(snapshot));
  t.mock.method(f.system, 'action', async () => { throw new SystemControlError(409, '正在调整部门设置。'); });
  const result = await f.execute(control, { action: 'stop_subtree', instanceId: create.id });
  assert.equal(result.results[0].phase, 'running');
  assert.equal(result.results[0].startup.state, 'blocked');
  assert.equal(result.results[0].code, 409);
  assert.equal(result.status, 'failed');
});

test('P1-06B only concurrency needs the settings version and reports both live versions', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await f.execute(inspect, detail);
  const request = { action: 'update_info', instanceId: create.id, changes: { concurrency: 6 } };
  await assert.rejects(f.execute(manage, request), error => error.status === 400 && /settingsRevision/.test(error.message));
  await assert.rejects(f.execute(manage, { ...request, settingsRevision: seen.settingsRevision,
    changes: { ...request.changes, name: '检查组' } }), error => error.status === 400 && /revision/.test(error.message));
  const real = f.system.management.bind(f.system);
  const metadata = t.mock.method(f.system, 'save');
  t.mock.method(f.system, 'management', async (id, input, options) => {
    const response = await real(id, input, options);
    if (input.path === 'settings/executor') {
      assert.equal(options.expectedOrgRevision, undefined);
      await f.system.save({ revision: seen.systemRevision, update: { id, changes: { description: '由管理页修改' } } });
    }
    return response;
  });
  const result = await f.execute(manage, { ...request, settingsRevision: seen.settingsRevision });
  const after = await f.execute(inspect, detail);
  assert.equal(metadata.mock.calls.length, 1);
  assert.equal(result.status, 'saved');
  assert.equal(result.systemRevision, seen.systemRevision + 1);
  assert.equal(result.systemRevision, after.systemRevision);
  assert.equal(result.settingsRevision, result.executor.revision);
  assert.equal(result.settingsRevision, after.settingsRevision);
  assert.equal(result.revision, after.systemRevision);
  assert.equal(after.settings.executor.value.maxWorkers, 6);
  assert.equal(after.node.description, '由管理页修改');
  for (const versions of [{ settingsRevision: seen.settingsRevision },
    { settingsRevision: after.settingsRevision, revision: seen.systemRevision }]) {
    const stale = await f.execute(manage, { ...request, ...versions, changes: { concurrency: 8 } });
    assert.equal(stale.code, 409);
    assert.equal(stale.systemRevision, after.systemRevision);
    assert.equal(stale.settingsRevision, after.settingsRevision);
  }
  assert.equal((await f.execute(inspect, detail)).node.concurrency, 6);
  assert.match(fixedOrgManagementInstructions(), /只改并发数.*settingsRevision/);
});

test('P1-06B mixed edits return the organization version and the independently saved executor version', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await f.execute(inspect, detail);
  const result = await f.execute(manage, { action: 'update_info', instanceId: create.id,
    revision: seen.systemRevision, settingsRevision: seen.settingsRevision, changes: { description: '检查', concurrency: 6 } });
  assert.equal(result.systemRevision, f.system.revision);
  assert.equal(result.systemRevision, seen.systemRevision + 1);
  assert.equal(result.settingsRevision, seen.settingsRevision + 1);
  assert.equal(result.settingsRevision, result.executor.revision);
});

test('P1-07/P2-12 a real sessions.delivery failure after committing auto mode is reported as saved', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  // Use the original management owner in this process to inject only the delivery fault.
  const { createProcessRuntime } = await import('../../lib/process-runtime.js');
  const { NativeTransport } = await import('../process-runtime/native-transport.mjs');
  const manager = f.system.manager, config = manager.instance(create.id).config;
  const peer = { handlers: {}, async call(name, value) { return this.handlers[name](value); } };
  const host = controlledNativeFactory(() => assert.fail('no model work')).factory(config, peer, { managementOnly: true });
  const native = new NativeTransport(peer, config, { managementOnly: true });
  const owner = createProcessRuntime(config, {}, { native, managementOnly: true });
  try {
    await owner.ready;
    const runtime = owner.original.runtime;
    const initial = runtime.settings.view();
    if (initial.eval.value.mode !== 'observe') {
      await runtime.settings.save('eval', { ...initial.eval.value, mode: 'observe' }, initial.eval.revision, 'panel');
    }
    const seen = runtime.settings.view();
    let deliveries = 0;
    t.mock.method(runtime.sessions, 'delivery', async name => {
      assert.equal(name, 'settings:eval');
      assert.equal(runtime.settings.current().eval.mode, 'auto');
      deliveries++;
      throw new Error('session delivery interrupted');
    });
    const statuses = [];
    t.mock.method(manager, 'management', async (id, request, { signal }) => {
      assert.equal(id, create.id);
      const { value, revision: expectedRevision, blockRevision: revision } = request.body ?? {};
      const response = await owner.management({ ...request, signal, body: { value, expectedRevision, revision } });
      statuses.push(response.status);
      return response;
    });
    const result = await f.execute(manage, { ...engine, settingsRevision: seen.revision, eval: { mode: 'auto' } });
    assert.equal(deliveries, 1);
    assert.equal(runtime.settings.view().revision, seen.revision + 1);
    assert.deepEqual(statuses, [200, 500, 200]);
    assert.equal(result.status, 'saved_with_warning');
    assert.equal(result.committed, true);
    assert.equal(result.revision, seen.revision + 1);
    assert.equal(result.results.eval.status, 'saved_with_warning');
    assert.equal(result.results.eval.committed, true);
    assert.equal(result.results.eval.revision, seen.revision + 1);
    assert.match(result.results.eval.warning, /已.*保存|已写入/);
  } finally { await owner.close(); native.close(); await host.close(); }
});

test('P1-07/P2-12 a lost executor response cannot mark already saved concurrency as unapplied', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  const seen = await f.execute(inspect, detail);
  const real = f.system.management.bind(f.system);
  const calls = t.mock.method(f.system, 'management', async (id, input, options) => {
    const result = await real(id, input, options);
    if (input.path === 'settings/executor') {
      assert.equal(result.status, 200);
      throw new Error('connection closed');
    }
    return result;
  });
  const result = await f.execute(manage, { action: 'update_info', instanceId: create.id, revision: seen.systemRevision,
    settingsRevision: seen.settingsRevision, changes: { description: '检查组', concurrency: 6 } });
  assert.deepEqual(calls.mock.calls.map(call => call.arguments[1].path), ['settings', 'settings/executor', 'settings']);
  assert.equal(result.unapplied, undefined);
  assert.equal(result.status, 'saved_with_warning');
  assert.equal(result.executor.status, 'saved_with_warning');
  assert.equal(result.executor.committed, true);
  assert.equal(result.settingsRevision, seen.settingsRevision + 1);
  assert.equal(result.systemRevision, f.system.revision);
  assert.equal((await f.execute(inspect, detail)).node.concurrency, 6);
});

test('P1-07/P2-12 verify a normalized policy after a transport error with status zero, including no-op saves', async t => {
  const { f, before } = await observeFixture(t);
  const real = f.system.management.bind(f.system);
  const calls = t.mock.method(f.system, 'management', async (id, input, options) => {
    const response = await real(id, input, options);
    if (input.path === 'settings/policy') {
      assert.equal(response.status, 200);
      throw Object.assign(new Error('reply lost'), { status: 0 });
    }
    return response;
  });
  const rule = { ...reviewRule, name: '  ' + reviewRule.name + '  ' };
  const request = { ...engine, policy: { rules: [rule] } };
  const changed = await f.execute(manage, { ...request, settingsRevision: before.settingsRevision });
  assert.equal(changed.status, 'saved_with_warning');
  assert.equal(changed.committed, true);
  const same = await f.execute(manage, { ...request, settingsRevision: changed.revision });
  assert.equal(same.status, 'unchanged');
  assert.equal(same.revision, changed.revision);
  assert.equal(same.committed, undefined);
  assert.deepEqual(calls.mock.calls.map(call => call.arguments[1].path),
    ['settings', 'settings/policy', 'settings', 'settings', 'settings/policy', 'settings']);
  assert.deepEqual((await f.execute(inspect, detail)).settings.policy.rules, [reviewRule]);
});

test('P1-07/P2-12 confirming a policy after a lost reply cannot adopt an intervening panel version', async t => {
  const { f, before } = await observeFixture(t);
  const real = f.system.management.bind(f.system);
  const writes = [];
  t.mock.method(f.system, 'management', async (id, request, options) => {
    const result = await real(id, request, options);
    if (request.method === 'PUT') writes.push(request.path);
    if (request.path === 'settings/policy') {
      assert.equal(result.status, 200);
      const { revision, value } = (await f.read(id, 'settings')).blocks.executor;
      const other = await real(id, { method: 'PUT', path: 'settings/executor', body: { revision, value: { ...value, maxWorkers: 8 } } });
      assert.equal(other.status, 200);
      return { status: 500, body: {} };
    }
    return result;
  });
  const result = await f.execute(manage, { ...engine, settingsRevision: before.settingsRevision,
    eval: { mode: 'auto' }, policy: { rules: [reviewRule] } });
  assert.equal(result.status, 'partial');
  assert.equal(result.results.policy.committed, true);
  assert.equal(result.results.policy.revision, before.settingsRevision + 2);
  assert.equal(result.results.eval.status, 'blocked');
  assert.deepEqual(writes, ['settings/policy']);
  const after = await f.execute(inspect, detail);
  assert.equal(after.settings.executor.value.maxWorkers, 8);
  assert.equal(after.settings.eval.value.mode, 'observe');
});

for (const unavailable of [true, false]) test('P1-07/P2-12 a lost reply stays unconfirmed when ' +
  (unavailable ? 'the verification read fails' : 'a later edit replaces the submitted value'), async t => {
  const { f, before } = await observeFixture(t);
  const real = f.system.management.bind(f.system);
  let writes = 0, reads = 0;
  t.mock.method(f.system, 'management', async (id, input, options) => {
    if (input.method === 'GET') {
      if (++reads === 2 && unavailable) throw new Error('connection unavailable');
      return real(id, input, options);
    }
    writes++;
    const saved = await real(id, input, options);
    assert.equal(saved.status, 200);
    if (!unavailable) {
      const response = await real(id, { method: 'PUT', path: 'settings/eval', body: {
        revision: saved.body.blockRevision, value: { ...input.body.value, mode: 'off' },
      } });
      assert.equal(response.status, 200);
    }
    throw new Error('reply lost');
  });
  const result = await f.execute(manage, { ...engine, settingsRevision: before.settingsRevision,
    eval: { mode: 'auto' }, executor: { maxWorkers: 6 } });
  assert.equal(writes, 1);
  assert.equal(reads, 2);
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.results.eval.status, 'unconfirmed');
  assert.equal(result.results.eval.committed, undefined);
  assert.equal(result.results.executor.status, 'blocked');
  const after = await f.execute(inspect, detail);
  assert.equal(after.settings.eval.value.mode, unavailable ? 'auto' : 'off');
  assert.deepEqual(after.settings.executor, before.settings.executor);
});

test('P1-10 the last ancestor check covers validation while starting a subtree', async t => {
  const f = await fixture(t);
  await f.execute(manage, create);
  await f.execute(manage, { ...create, id: 'branch', name: '整理组', parentId: create.id });
  await f.execute(control, { action: 'start', instanceId: create.id });
  const start = t.mock.method(f.system.manager, 'start');
  const stop = t.mock.method(f.system.manager, 'stop');
  const validate = f.system.validateModel;
  let validating = false;
  f.system.validateModel = async model => {
    if (!validating) {
      validating = true;
      await f.system.action(create.id, 'stop', f.system.revision, { view: 'topology' });
    }
    return validate(model);
  };
  const result = await f.execute(control, { action: 'start_subtree', instanceId: 'branch' });
  assert.equal(stop.mock.calls.length, 1);
  assert.equal(start.mock.calls.length, 0);
  assert.equal(result.results[0].status, 'blocked');
  assert.match(result.results[0].error, /上级部门当前未正常运行/);
  assert.equal(f.system.manager.instance('branch').phase, 'stopped');
});

test('P1-11 every organization mutation forwards the active cancellation signal', async t => {
  const f = await fixture(t);
  const { signal } = new AbortController();
  const saves = t.mock.method(f.system, 'save'), copies = t.mock.method(f.system, 'saveCopy');
  const actions = t.mock.method(f.system, 'action'), management = t.mock.method(f.system, 'management');
  const created = await f.execute(manage, create, { signal });
  await f.execute(manage, { action: 'update_info', instanceId: create.id, revision: created.revision,
    changes: { description: '核对' } }, { signal });
  await f.execute(manage, { ...await inspectedEngine(f), workerCapabilities: { tools: ['read'] } }, { signal });
  const source = { sourceId: create.id, targetParentId: 'root', name: '整理组' };
  const plan = await f.execute(inspect, { action: 'copy_plan', ...source }, { signal });
  await f.execute(manage, cloneFrom(source, plan), { signal });
  for (const action of ['start_subtree', 'stop_subtree']) await f.execute(control, { action, instanceId: create.id }, { signal });
  const issued = await f.execute(manage, remove, { ...first, signal });
  assert.equal((await f.execute(manage, confirm(issued), { ...second, signal })).status, 'deleted');
  assert.equal(saves.mock.calls.length, 3);
  assert.equal(copies.mock.calls.length, 1);
  assert.equal(actions.mock.calls.length, 2);
  const capabilities = management.mock.calls.find(({ arguments: [, request] }) =>
    request.method === 'PUT' && request.path === 'worker-capabilities');
  assert.equal(capabilities.arguments[2].signal, signal);
  for (const call of [...saves.mock.calls, ...copies.mock.calls, ...actions.mock.calls]) assert.equal(call.arguments.at(-1).signal, signal);
});
