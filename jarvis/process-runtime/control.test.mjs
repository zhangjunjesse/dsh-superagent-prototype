import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import { SkillRegistry } from '@deepseek-ai/dsh-skill';
import { SystemControl, SystemControlError } from './control.mjs';
import { workerCatalog } from './worker-catalog.mjs';

const artifacts = mkdtempSync(join(realpathSync.native(tmpdir()), 'system-control-'));
after(() => rmSync(artifacts, { recursive: true, force: true, maxRetries: 3 }));
const entry = join(artifacts, 'control-fixture-child.mjs');
writeFileSync(entry, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProcessPeer } from ${JSON.stringify(new URL('./ipc.mjs', import.meta.url).href)};
let config, active = false;
const peer = new ProcessPeer(process, {
  initialize(input) {
    config = input;
    if (config.brainName === 'fail-initialize') throw new Error('Controlled initialization failure');
    return { pid: process.pid, instanceId: config.instanceId };
  },
  async chat(input) {
    if (input.text === 'delegation-catalog') return peer.call('delegation.catalog', {});
    if (input.text === 'hold') {
      active = true;
      try { return await peer.call('session.run', { role: 'worker', sessionKey: 'worker-1', requestId: input.id, text: input.text }); }
      finally { active = false; }
    }
    writeFileSync(join(config.stateDir, 'fixture-value.json'), JSON.stringify(input));
    return { text: input.text };
  },
  'delegation.readiness'() { return { ready: true }; },
  'capabilities.activity'() { return { busy: active, tasks: [] }; },
  'idle.prepare'() { return { prepared: !active }; },
  initializeManagement(input) { config = input; return { pid: process.pid, instanceId: config.instanceId }; },
  management() { return { status: 200, body: {}, pid: process.pid }; },
  'lifecycle.drain'() { return { stopped: true }; },
  'lifecycle.delegation'({ request, sourceInstanceId }) {
    if (sourceInstanceId !== 'root' || request.targetInstanceId !== config.instanceId) throw new Error('Incorrect owner');
    const status = request.delegationId === 'failed-result' ? 'failed' : 'completed';
    return { status, commandId: request.commandId, pid: process.pid, executionStopped: request.operation === 'stop' };
  },
  state() {
    const file = join(config.stateDir, 'fixture-value.json');
    return { instanceId: config.instanceId, value: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null,
      active: active ? [{ role: 'worker', sessionKey: 'private-session', requestId: 'private-request' }] : [],
      tickets: [{ id: 'private-ticket', title: 'private task text' }, { ended: { outcome: 'completed' } }],
      turns: ['private user history'], credentials: 'must-not-leak' };
  },
  close() { return { stopped: true }; },
});
process.on('disconnect', () => process.exit(0));
`);
const defaultModel = { provider: 'controlled', model: 'model-a', reasoningEffort: 'high' };
const idleBridge = () => ({ run: async () => ({ text: 'OK', status: 'complete' }), cancel: async () => {}, close: async () => {} });

test('legacy organization prompt text remains available for migration but its retired preview cannot imply effective behavior', async t => {
  const setupOptions = options(), control = new SystemControl({}, setupOptions);
  t.after(() => control.close());
  const initial = await setup(control), nodes = structuredClone(initial.nodes);
  nodes[0].engine.prompts.worker = 'Root local worker guidance';
  nodes[1].engine.prompts.worker = 'Research worker guidance';
  const saved = await control.save({ revision:initial.revision, nodes });
  assert.equal(saved.nodes[0].engine.prompts.worker, 'Root local worker guidance');
  assert.equal(saved.nodes[1].engine.prompts.worker, 'Research worker guidance');
  assert.throws(() => control.previewPrompts('research', { revision:saved.revision, role:'worker', engine:nodes[1].engine }), error => error.status === 410);
  await assert.rejects(control.save({ revision:initial.revision, nodes }), error => error.status === 409);
  await control.close();
  const reopened = new SystemControl({}, setupOptions); t.after(() => reopened.close());
  const actual = await reopened.get();
  assert.equal(actual.revision, saved.revision);
  assert.equal(actual.nodes.find(node => node.id === 'research').engine.prompts.worker, 'Research worker guidance');
  assert.equal(reopened.manager.instance('research').config.engine.prompts.worker, 'Research worker guidance');
});
function options(changes = {}) {
  return { rootDir: mkdtempSync(join(artifacts, 'control-')), defaultModel,
    validateModel: async model => ['model-a', 'model-b'].includes(model.model) && model.provider === 'controlled' && ['high', 'low'].includes(model.reasoningEffort),
    managerOptions: { entry, bridgeFactory: idleBridge, nativeFactory: () => null }, ...changes };
}
function child(overrides = {}) {
  return { id: 'research', parent: 'root', kind: 'instance', name: '研究', brainName: '托尼', description: '只读研究项目文件',
    capabilities: '代码分析', concurrency: 2, ...overrides };
}
async function setup(control, extras = [child()]) {
  const initial = await control.get();
  return control.save({ revision: initial.revision, nodes: [...initial.nodes, ...extras] });
}
// The lifecycle fixture does not own the original settings. Initialize the
// migration history and paired gateway with the real management runtime.
async function initializeSavedSettings(config) {
  const { createProcessRuntime } = await import('../../lib/process-runtime.js');
  const { NativeTransport } = await import('./native-transport.mjs');
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const peer = { handlers: {}, async call(name, value) { return this.handlers[name](value); } };
  const host = controlledNativeFactory(() => assert.fail('Unexpected model request')).factory(config, peer, { managementOnly: true });
  const native = new NativeTransport(peer, config, { managementOnly: true });
  try {
    const owner = createProcessRuntime(config, {}, { native, managementOnly: true });
    try { await owner.ready; } finally { await owner.close(); }
  } finally { native.close(); await host.close(); }
}
const status = (snapshot, id) => snapshot.runtime.instances.find(instance => instance.instanceId === id);
const rejectsStatus = (work, expected) => assert.rejects(work, error => error instanceof SystemControlError && error.status === expected);

test('ordinary saves cannot move a saved organization to a different parent', async t => {
  const config = options();
  let control = new SystemControl({}, config);
  t.after(() => control.close());
  await setup(control, [child({ id: 'management', name: '管理' }), child({ parent: 'management' })]);
  await control.close();
  control = new SystemControl({}, config);
  const saved = await control.get({ view: 'topology' });
  const changed = structuredClone(saved.nodes);
  changed.find(node => node.id === 'research').parent = 'root';
  await rejectsStatus(control.save({ revision: saved.revision, nodes: changed }), 409);
  const current = await control.get({ view: 'topology' });
  assert.equal(current.revision, saved.revision);
  assert.deepEqual(current.nodes, saved.nodes);
  await control.close();
  control = new SystemControl({}, config);
  const restored = await control.get({ view: 'topology' });
  assert.equal(restored.revision, saved.revision);
  assert.deepEqual(restored.nodes, saved.nodes);
});

test('a saved organization tree exposes only each parent\'s direct ready children after reopening', { timeout: 10000 }, async t => {
  const config = options();
  let control = new SystemControl({}, config);
  t.after(() => control.close());
  const saved = await setup(control, [child({ parent: 'management' }), child({ id: 'management', name: '管理' })]);
  await control.close();
  control = new SystemControl({}, config);
  for (const id of ['root', 'management', 'research']) await control.action(id, 'start', saved.revision);
  for (const [id, expected] of [['root', ['management']], ['management', ['research']], ['research', []]]) {
    const catalog = await control.manager.chat(id, { id: `catalog-${id}`, text: 'delegation-catalog' });
    assert.deepEqual(catalog.targets.map(target => target.instanceId), expected);
    assert.deepEqual(catalog.readyInstanceIds, expected);
  }
});

test('a topology action validates the target and avoids opening other organizations to acknowledge startup', async t => {
  const control = new SystemControl({}, options());
  t.after(() => control.close());
  const { revision } = await setup(control);
  const validated = [], checkModel = control.checkModel.bind(control);
  control.checkModel = async model => { validated.push(model); return checkModel(model); };
  const result = await control.action('research', 'start', revision, { view: 'topology' });
  assert.ok(validated.length > 0);
  assert.equal(result.view, 'topology');
  assert.ok(result.nodes.every(node => !Object.hasOwn(node, 'execution')));
  assert.equal(status(result, 'research').phase, 'running');
  assert.equal(status(result, 'root').pid, null);
  const full = await control.action('research', 'stop', revision);
  assert.ok(full.nodes.every(node => Object.hasOwn(node, 'execution')));
});

test('direct organization children provide delegation without a toggle and preserve role models and tool limits', async () => {
  const control = new SystemControl({}, options());
  try {
    const initial = await control.get(), root = initial.nodes[0];
    assert.equal(Object.hasOwn(root, 'redelegate'), false);
    const selected = { ...defaultModel, model: 'model-b', reasoningEffort: 'low' };
    root.workerTools = ['read', 'glob']; root.roleModels = { router: selected, worker: defaultModel };
    const research = child({ model: selected, workerTools: ['read', 'grep'], roleModels: { router: defaultModel, worker: selected } });
    const saved = await control.save({ revision: initial.revision, nodes: [root, research] });
    assert.ok(saved.nodes.every(node => !Object.hasOwn(node, 'redelegate')));
    assert.deepEqual(saved.nodes.map(node => ({ model: node.model, roleModels: node.roleModels, workerTools: node.workerTools })), [
      { model: defaultModel, roleModels: root.roleModels, workerTools: ['read', 'glob'] },
      { model: selected, roleModels: research.roleModels, workerTools: ['read', 'grep'] },
    ]);
    const parentConfig = control.manager.instance('root').config, childConfig = control.manager.instance('research').config;
    assert.deepEqual(parentConfig.delegationTargets, [{ instanceId: 'research', organizationName: research.name,
      description: `${research.description}\n能力标签：${research.capabilities}`, tools: ['read'] }]);
    assert.deepEqual(parentConfig.allowedParents, []);
    assert.deepEqual(childConfig.allowedParents, ['root']); assert.deepEqual(childConfig.delegationTargets, []);
    assert.deepEqual(parentConfig.roleModels, root.roleModels); assert.deepEqual(childConfig.roleModels, research.roleModels);
  } finally { await control.close(); }
});

test('legacy delegation booleans are ignored for every instance and omitted from saved configuration', async () => {
  const control = new SystemControl({}, options());
  try {
    let saved = await setup(control);
    const expected = structuredClone(saved.nodes);
    for (const [rootFlag, childFlag] of [[false, true], [true, false]]) {
      const legacy = structuredClone(saved.nodes); legacy[0].redelegate = rootFlag; legacy[1].redelegate = childFlag;
      saved = await control.save({ revision: saved.revision, nodes: legacy });
      assert.deepEqual(saved.nodes, expected);
      assert.equal(control.manager.instance('root').config.delegationTargets[0].instanceId, 'research');
      assert.deepEqual(control.manager.instance('research').config.allowedParents, ['root']);
      const disk = JSON.parse(readFileSync(control.file, 'utf8'));
      assert.ok(disk.nodes.every(node => !Object.hasOwn(node, 'redelegate')));
    }
  } finally { await control.close(); }
});

test('reading legacy delegation flags preserves disk bytes and the next save removes only the retired field', async () => {
  const config = options(); let control = new SystemControl({}, config);
  try {
    const saved = await setup(control); await control.close();
    const legacy = JSON.parse(readFileSync(control.file, 'utf8'));
    legacy.nodes[0].redelegate = false; legacy.nodes[1].redelegate = true;
    const original = JSON.stringify(legacy); writeFileSync(control.file, original);
    control = new SystemControl({}, config);
    const loaded = await control.get();
    assert.equal(readFileSync(control.file, 'utf8'), original, 'loading and reading never rewrite legacy data');
    assert.deepEqual(loaded.nodes, saved.nodes);
    assert.equal(Object.hasOwn((await control.detail('research')).node, 'redelegate'), false);
    assert.equal(control.manager.instance('root').config.delegationTargets[0].instanceId, 'research');
    assert.deepEqual(control.manager.instance('research').config.allowedParents, ['root']);
    const changed = await control.save({ revision: loaded.revision, nodes: loaded.nodes });
    const disk = JSON.parse(readFileSync(control.file, 'utf8'));
    assert.deepEqual(disk, { ...legacy, revision: changed.revision, nodes: saved.nodes.map(({ execution, executionError, ...node }) => node) });
  } finally { await control.close(); }
});

test('Worker model, selected tools and skills persist independently with host availability validation', async () => {
  const available = { tools: ['read', 'write'].map(name => ({ name, available: true })), skills: [{ name: 'review-code' }], complete: true };
  const config = options({ capabilityCatalog: async () => available });
  let control = new SystemControl({}, config);
  try {
    const initial = await control.get(), root = initial.nodes[0];
    root.workerTools = ['read', 'write']; root.workerSkills = ['review-code'];
    root.roleModels = { worker: { ...defaultModel, model: 'model-b', reasoningEffort: 'low' } };
    const saved = await control.save({ revision: 0, nodes: [root] });
    assert.equal(saved.nodes[0].model.model, 'model-a');
    assert.equal(saved.nodes[0].roleModels.worker.model, 'model-b');
    assert.deepEqual(control.manager.instance('root').config.workerSkills, ['review-code']);
    const invalid = structuredClone(saved.nodes); invalid[0].workerSkills = ['missing-skill'];
    await rejectsStatus(control.save({ revision: 1, nodes: invalid }), 400);
    invalid[0].workerSkills = []; invalid[0].workerTools = ['pwsh'];
    await rejectsStatus(control.save({ revision: 1, nodes: invalid }), 400);
    await control.close(); control = new SystemControl({}, config);
    assert.deepEqual((await control.get()).nodes, saved.nodes);
    available.tools = [{ name: 'read', available: true }];
    await rejectsStatus(control.action('root', 'start', 1), 400);
    assert.equal((await control.get()).runtime.instances[0].pid, null);
  } finally { await control.close(); }
});

test('legacy effective role models become independent without rewriting on read or coupling later brain edits', async () => {
  let selected = defaultModel;
  const config = options({defaultModel:()=>selected});
  let control = new SystemControl({},config);
  try {
    await setup(control); await control.close();
    const legacy=JSON.parse(readFileSync(control.file,'utf8'));
    legacy.nodes[0].roleModels={worker:{...defaultModel,model:'model-b',reasoningEffort:'low'}};
    delete legacy.nodes[1].roleModels;
    const original=JSON.stringify(legacy);writeFileSync(control.file,original);
    control=new SystemControl({},config);
    selected={...defaultModel,model:'model-b',reasoningEffort:'low'};
    const loaded=await control.get();
    assert.equal(readFileSync(control.file,'utf8'),original,'reading old configuration does not rewrite it');
    assert.deepEqual(loaded.nodes[0].roleModels,{router:defaultModel,worker:selected});
    assert.deepEqual(loaded.nodes[1].roleModels,{router:defaultModel,worker:defaultModel});
    loaded.nodes[1].model={...selected};
    const changed=await control.save({revision:loaded.revision,nodes:loaded.nodes});
    assert.deepEqual(changed.nodes[1].roleModels,{router:defaultModel,worker:defaultModel});
    assert.deepEqual(control.manager.instance('research').config.roleModels,changed.nodes[1].roleModels);
    const olderClient=structuredClone(changed.nodes);delete olderClient[1].roleModels;
    olderClient[1].model={...defaultModel};
    const kept=await control.save({revision:changed.revision,nodes:olderClient});
    assert.deepEqual(kept.nodes[1].roleModels,changed.nodes[1].roleModels,'omitted roles preserve effective values');
    await control.close();control=new SystemControl({},config);
    assert.deepEqual((await control.get()).nodes,kept.nodes);
  } finally {await control.close();}
});

test('first read is an editable server default without applying or starting browser drafts', async () => {
  let selected = null;
  const control = new SystemControl({}, options({ defaultModel: () => selected }));
  try {
    let snapshot = await control.get();
    assert.equal(snapshot.available, true); assert.equal(snapshot.configured, false); assert.equal(snapshot.revision, 0);
    assert.equal(snapshot.nodes.length, 1); assert.equal(snapshot.nodes[0].id, 'root'); assert.equal(snapshot.nodes[0].model, null);
    assert.deepEqual(snapshot.runtime.instances, []); assert.equal(existsSync(control.file), false);
    await rejectsStatus(control.save({ revision: 0, nodes: snapshot.nodes }), 400);
    selected = defaultModel;
    snapshot = await setup(control, []);
    assert.equal(snapshot.configured, true); assert.equal(snapshot.revision, 1); assert.equal(status(snapshot, 'root').phase, 'stopped');
    selected = { ...defaultModel, model: 'model-b', reasoningEffort: 'low' };
    snapshot = await control.get();
    assert.equal(snapshot.defaults.model.model, 'model-b'); assert.equal(snapshot.nodes[0].model.model, 'model-a');
    assert.deepEqual(snapshot.defaults.workerTools, ['read', 'glob', 'grep']);
  } finally { await control.close(); }
});

test('saved configuration and state survive reopening with only the confirmed root resumed', { timeout: 10000 }, async () => {
  const config = options(); let control = new SystemControl({}, config);
  try {
    const saved = await setup(control);
    assert.ok(saved.nodes.every(node => node.workspace.startsWith(config.rootDir)));
    await control.action('root', 'start', saved.revision);
    await control.manager.chat('root', { id: 'durable', text: 'saved state' });
    await control.close(); control = new SystemControl({}, config);
    await control.initialization;
    const reopened = await control.get();
    assert.deepEqual(reopened.nodes, saved.nodes); assert.equal(reopened.revision, saved.revision);
    assert.equal(status(reopened, 'root').phase, 'running');
    assert.ok(reopened.runtime.instances.filter(instance => instance.instanceId !== 'root').every(instance => instance.phase === 'stopped' && instance.pid === null));
    await control.action('root', 'start', reopened.revision);
    assert.equal((await control.manager.state('root')).value.text, 'saved state');
    const disk = JSON.parse(readFileSync(control.file, 'utf8'));
    assert.equal(disk.version, 1); assert.equal(disk.nodes[0].model.provider, 'controlled');
    assert.equal(JSON.stringify(disk).includes('must-not-leak'), false);
  } finally { await control.close(); }
});

test('stale revisions reject config and lifecycle actions without changing durable state', async () => {
  const control = new SystemControl({}, options());
  try {
    const initial = await control.get(), saved = await setup(control);
    await rejectsStatus(control.save({ revision: initial.revision, nodes: initial.nodes }), 409);
    await rejectsStatus(control.action('root', 'start', initial.revision), 409);
    await rejectsStatus(control.action('missing', 'start', saved.revision), 404);
    await rejectsStatus(control.action('root', 'recover', saved.revision), 400);
    const current = await control.get();
    assert.equal(current.revision, saved.revision); assert.deepEqual(current.nodes, saved.nodes);
    assert.ok(current.runtime.instances.every(instance => instance.pid === null));
  } finally { await control.close(); }
});

test('concurrent save and lifecycle requests cannot bypass the configuration revision boundary', async () => {
  let release, validating, blocked = false;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { validating = resolve; });
  const control = new SystemControl({}, options({ validateModel: async () => { if (blocked) { validating(); await held; } } }));
  try {
    const initial = await setup(control, []); blocked = true;
    const changed=structuredClone(initial.nodes); changed[0].model={...defaultModel,model:'model-b'};
    const saving = control.save({ revision: initial.revision, nodes: changed });
    await entered;
    await rejectsStatus(control.save({ revision: initial.revision, nodes: initial.nodes }), 409);
    await rejectsStatus(control.action('root', 'start', initial.revision), 409);
    release(); await saving;
    assert.equal((await control.get()).revision, 2);
  } finally { release(); await control.close(); }
});

test('invalid graph, tool, model, concurrency and path configurations are never activated', async () => {
  const control = new SystemControl({}, options());
  try {
    const { nodes } = await control.get();
    const cases = [
      [child({ parent: 'research' })], [child({ parent: 'missing' })], [child({ kind: 'root' })],
      [child({ parent: 'nested' }), child({ id: 'nested', parent: 'research', redelegate: true })],
      ...[null, 'false', 0, {}, []].map(redelegate => [child({ redelegate })]),
      [child(), child()], [child({ id: 'CON' })], [child({ id: '../escape' })], [child({ concurrency: 17 })], [child({ concurrency: null })],
      [child({ workerTools: ['read', 'write'] })], [child({ workerTools: 'read' })], [child({ workerTools: null })],
      [child({ model: { ...defaultModel, apiKey: 'placeholder' } })], [child({ model: { ...defaultModel, model: 'missing' } })],
      [child({ model: { ...defaultModel, reasoningEffort: 'max' } })], [child({ mode: 'remote' })],
      [child({ workspace: '../relative' })], [child({ workspace: false })], [child({ workspace: null })], [child({ workspace: resolve(control.rootDir, '..', 'outside-control') })],
      [child({ workspace: join(control.rootDir, 'instances', 'root', 'state') })],
      [child({ workspace: join(control.rootDir, 'system-config.json') })], [child({ workspace: join(control.rootDir, 'system-config.json', 'nested') })],
      [child({ workspace: nodes[0].workspace })], [child({ workspace: join(nodes[0].workspace, 'nested') })],
    ];
    for (const extras of cases) await rejectsStatus(control.save({ revision: 0, nodes: [...nodes, ...extras] }), 400);
    await rejectsStatus(control.save({ revision: 0, nodes: [child()] }), 400);
    await rejectsStatus(control.save({ revision: 0, nodes: [{ ...nodes[0], parent: 'research' }, child()] }), 400);
    await rejectsStatus(control.save({ revision: 0, nodes: [{ ...nodes[0], redelegate: 'true' }, child()] }), 400);
    await rejectsStatus(control.save({ revision: 0, nodes: [...nodes, ...Array.from({ length: 60 }, (_, index) => child({ id: `child-${index}` }))] }), 400);
    const current = await control.get();
    assert.equal(current.configured, false); assert.equal(current.revision, 0); assert.deepEqual(current.runtime.instances, []);
    assert.equal(existsSync(control.file), false);
  } finally { await control.close(); }
});

test('first save refuses nonempty unregistered state directories instead of taking them over', async () => {
  const control = new SystemControl({}, options());
  try {
    const stateDir = join(control.rootDir, 'instances', 'root', 'state'); mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'existing-data.txt'), 'existing unregistered state');
    const { nodes } = await control.get();
    await rejectsStatus(control.save({ revision: 0, nodes }), 409);
    assert.equal((await control.get()).configured, false);
    assert.equal(readFileSync(join(stateDir, 'existing-data.txt'), 'utf8'), 'existing unregistered state');
  } finally { await control.close(); }
});

test('workspace and server state symlinks cannot escape or reassign instance identity', async () => {
  const control = new SystemControl({}, options());
  try {
    const outside = mkdtempSync(join(artifacts, 'outside-')), workspace = join(control.rootDir, 'outside-link');
    symlinkSync(outside, workspace, process.platform === 'win32' ? 'junction' : 'dir');
    const { nodes } = await control.get();
    await rejectsStatus(control.save({ revision: 0, nodes: [...nodes, child({ workspace: join(workspace, 'new-child') })] }), 400);
    assert.equal(existsSync(join(outside, 'new-child')), false);
    const instances = join(control.rootDir, 'instances'); mkdirSync(instances);
    symlinkSync(outside, join(instances, 'research'), process.platform === 'win32' ? 'junction' : 'dir');
    await rejectsStatus(control.save({ revision: 0, nodes: [...nodes, child()] }), 400);
    assert.equal((await control.get()).revision, 0);
  } finally { await control.close(); }
});

test('a stopped-only save preserves unchanged live instances and derived delegation permissions', { timeout: 12000 }, async () => {
  const control = new SystemControl({}, options());
  try {
    let saved = await setup(control);
    await control.action('root', 'start', saved.revision); await control.action('research', 'start', saved.revision);
    const before = await control.get();
    const changed = structuredClone(saved.nodes); changed[1].concurrency = 6;
    await rejectsStatus(control.save({ revision: saved.revision, nodes: changed }), 409);
    saved = await control.save({ revision: saved.revision, nodes: saved.nodes });
    assert.equal(status(saved, 'root').pid, status(before, 'root').pid); assert.equal(status(saved, 'research').pid, status(before, 'research').pid);
    const legacy = structuredClone(saved.nodes); legacy[0].redelegate = false; legacy[1].redelegate = true;
    saved = await control.save({ revision: saved.revision, nodes: legacy });
    assert.equal(status(saved, 'root').pid, status(before, 'root').pid); assert.equal(status(saved, 'research').pid, status(before, 'research').pid);
    assert.equal(control.manager.instance('root').config.delegationTargets[0].instanceId, 'research');
    await control.action('root', 'stop', saved.revision);
    const rootOnlyChange = structuredClone(saved.nodes); rootOnlyChange[0].concurrency = 5;
    saved = await control.save({ revision: saved.revision, nodes: rootOnlyChange });
    assert.equal(status(saved, 'research').pid, status(before, 'research').pid);
    assert.equal(status(saved, 'root').generation, status(before, 'root').generation);
    assert.equal(control.manager.instance('root').config.maxWorkers, 5);
    await control.action('research', 'stop', saved.revision);
    const previousChild = saved.nodes[1];
    saved = await control.save({ revision: saved.revision, nodes: saved.nodes.slice(0, 1) });
    assert.deepEqual(control.manager.instance('root').config.delegationTargets, []);
    saved = await control.save({ revision: saved.revision, nodes: [...saved.nodes, previousChild] });
    assert.equal(control.manager.instance('root').config.delegationTargets[0].instanceId, 'research');
    assert.deepEqual(control.manager.instance('research').config.allowedParents, ['root']);
  } finally { await control.close(); }
});

test('removing and readding an instance cannot reassign nonempty durable state after reopening', { timeout: 10000 }, async () => {
  const config = options(); let control = new SystemControl({}, config);
  try {
    let saved = await setup(control);
    await control.action('research', 'start', saved.revision);
    await control.manager.chat('research', { id: 'identity', text: 'state stays bound' });
    await control.action('research', 'stop', saved.revision);
    const changed = structuredClone(saved.nodes); changed[1].workspace = join(control.rootDir, 'other-workspace');
    await rejectsStatus(control.save({ revision: saved.revision, nodes: changed }), 409);
    const previousChild = saved.nodes[1];
    saved = await control.save({ revision: saved.revision, nodes: saved.nodes.slice(0, 1) });
    await control.close(); control = new SystemControl({}, config);
    await rejectsStatus(control.save({ revision: saved.revision, nodes: [...saved.nodes, { ...previousChild, workspace: changed[1].workspace }] }), 409);
    saved = await control.save({ revision: saved.revision, nodes: [...saved.nodes, previousChild] });
    await control.action('research', 'start', saved.revision);
    assert.equal((await control.manager.state('research')).value.text, 'state stays bound');
  } finally { await control.close(); }
});

test('failed atomic persistence rolls back runtime configuration without resetting lifecycle generation', { timeout: 10000 }, async () => {
  const control = new SystemControl({}, options()); let backup;
  try {
    const saved = await setup(control, []);
    await control.action('root', 'start', saved.revision); await control.action('root', 'stop', saved.revision);
    const before = await control.get(), changed = structuredClone(saved.nodes); changed[0].name = 'Must roll back';
    backup = `${control.file}.backup`; renameSync(control.file, backup); mkdirSync(control.file);
    await rejectsStatus(control.save({ revision: saved.revision, nodes: changed }), 500);
    const after = await control.get();
    assert.deepEqual(after.nodes, before.nodes); assert.equal(after.revision, before.revision);
    assert.equal(status(after, 'root').generation, status(before, 'root').generation);
    rmdirSync(control.file); renameSync(backup, control.file); backup = null;
    await control.action('root', 'start', saved.revision);
    assert.equal(control.manager.instance('root').config.organizationName, before.nodes[0].name);
  } finally {
    if (backup) { rmdirSync(control.file); renameSync(backup, control.file); }
    await control.close();
  }
});

test('one instance restart leaves another live request and process intact; details expose counts only', { timeout: 12000 }, async () => {
  let entered, finish;
  const active = new Promise(resolve => { entered = resolve; });
  const control = new SystemControl({}, options({ managerOptions: { entry, nativeFactory: () => null, bridgeFactory: instance => instance.instanceId === 'research' ? {
    run: () => new Promise(resolve => { finish = resolve; entered(); }), cancel: async () => {}, close: async () => { finish?.({ status: 'cancelled', text: '' }); },
  } : idleBridge() } }));
  try {
    const saved = await setup(control); const revision = saved.revision;
    await control.action('root', 'start', revision); await control.action('research', 'start', revision);
    const held = control.manager.chat('research', { id: 'held', text: 'hold' }); await active;
    const before = await control.get();
    await control.action('root', 'restart', revision);
    const after = await control.get();
    assert.notEqual(status(after, 'root').pid, status(before, 'root').pid);
    assert.equal(status(after, 'research').pid, status(before, 'research').pid);
    const detail = await control.detail('research');
    assert.equal(detail.stateAvailable, true); assert.deepEqual(detail.counts, { workersRunning: 1, tickets: 2, openTickets: 1 });
    assert.equal(detail.runtime.pid, status(before, 'research').pid);
    assert.equal(JSON.stringify(detail).includes('private-'), false); assert.equal(JSON.stringify(detail).includes('must-not-leak'), false);
    assert.ok(detail.lifecycle.some(row => row.event === 'ready'));
    finish({ text: 'completed separately', status: 'complete' });
    assert.equal((await held).text, 'completed separately');
    await control.action('research', 'stop', revision);
    const stopped = await control.detail('research');
    assert.equal(stopped.stateAvailable, false); assert.deepEqual(stopped.counts, { workersRunning: null, tickets: null, openTickets: null });
    assert.ok(stopped.lifecycle.some(row => row.event === 'exit'));
  } finally { finish?.({ status: 'cancelled', text: '' }); await control.close(); }
});

test('failed startup and incomplete DSH cleanup never report lifecycle success', { timeout: 12000 }, async () => {
  let blocked = true;
  const control = new SystemControl({}, options({ managerOptions: { entry, nativeFactory: () => null, bridgeFactory: () => ({ ...idleBridge(), close: async () => {
    if (blocked) throw new Error('Controlled Session still draining');
  } }) } }));
  try {
    const saved = await setup(control, []);
    await control.action('root', 'start', saved.revision);
    await rejectsStatus(control.action('root', 'stop', saved.revision), 503);
    let current = await control.get();
    assert.equal(status(current, 'root').phase, 'failed'); assert.equal(status(current, 'root').cleanupPending, true);
    assert.equal(status(current, 'root').canRetryRecovery, undefined);
    assert.equal(control.manager.lifecycleState('root').canRetryRecovery, undefined);
    await rejectsStatus(control.action('root', 'start', saved.revision), 503);
    await rejectsStatus(control.action('root', 'restart', saved.revision), 503);
    assert.equal(control.rootIntent.desiredRunning, false);
    const changed = structuredClone(saved.nodes); changed[0].name = 'Cannot save over cleanup';
    await rejectsStatus(control.save({ revision: saved.revision, nodes: changed }), 409);
    blocked = false; await control.action('root', 'stop', saved.revision);
    changed[0].brainName = 'fail-initialize';
    current = await control.save({ revision: saved.revision, nodes: changed });
    await rejectsStatus(control.action('root', 'start', current.revision), 503);
    const failed = await control.detail('root');
    assert.equal(failed.runtime.phase, 'failed'); assert.equal(failed.runtime.pid, null); assert.equal(failed.stateAvailable, false);
  } finally { blocked = false; await control.close(); }
});

test('original settings drive execution summaries, model validation and skill discovery; projections never become saved configuration', async t => {
  const requestedDirectories = [], validatedModels = [];
  const control = new SystemControl({}, options({
    capabilityCatalog: async directory => { requestedDirectories.push(directory); return { tools: [{ name:'read', available:true }], skills:[{ name:'actual-skill' }], complete:true }; },
    validateModel: async model => { validatedModels.push(model.model); return model.model !== 'retired-model'; },
  }));
  t.after(() => control.close());
  let first = await control.get(); first.nodes[0].workerTools = ['read'];
  let saved = await control.save({ revision:first.revision, nodes:first.nodes });
  const stateDir = control.stateDirectory('root'); mkdirSync(stateDir,{recursive:true});
  writeFileSync(join(stateDir,'orchestrator.sqlite'),'fixture management authority');
  const actualRoot = join(control.rootDir,'actual-original-work'); mkdirSync(actualRoot,{recursive:true});
  let maxWorkers=7, revision=4;
  control.manager.management = async (id,input) => {
    assert.equal(id,'root'); assert.deepEqual(input,{method:'GET',path:'settings'});
    return { status:200, body:{ blocks:{ eval:{revision,value:{model:{...defaultModel,model:'actual-eval'}}},
      executor:{revision,value:{model:null,maxWorkers}} }, environment:{root:actualRoot} } };
  };
  saved = await control.get();
  assert.equal(saved.nodes[0].execution.maxWorkers,7);
  assert.equal(saved.nodes[0].execution.directory,actualRoot);
  assert.equal((await control.detail('root')).node.execution.revisions.executor,4);
  assert.equal((await control.workerCapabilities('root')).catalog.skills[0].name,'actual-skill');
  assert.ok(requestedDirectories.includes(actualRoot));
  validatedModels.length=0;
  const previousModels=structuredClone(saved.nodes[0].roleModels);
  saved.nodes[0].roleModels={router:{...defaultModel,model:'retired-model'},worker:{...defaultModel,model:'retired-model'}};
  saved.nodes[0].execution={maxWorkers:999,directory:'untrusted projection'};
  saved.nodes[0].executionError='untrusted error';
  await rejectsStatus(control.save({revision:saved.revision,nodes:saved.nodes}),400);
  assert.deepEqual(validatedModels,['retired-model'],'a forged projection cannot bypass validation of an explicitly changed model');
  saved.nodes[0].roleModels=previousModels; saved.nodes[0].name='Metadata only'; validatedModels.length=0;
  saved=await control.save({revision:saved.revision,nodes:saved.nodes});
  assert.deepEqual(validatedModels,[],'metadata does not revalidate unchanged initialization mirrors or unavailable execution models');
  await control.checkExecution(control.nodes[0]);
  assert.deepEqual(validatedModels,['model-a','actual-eval'],'start and capability validation still use the authoritative original models');
  assert.equal(saved.nodes[0].execution.maxWorkers,7);
  const disk=JSON.parse(readFileSync(control.file,'utf8'));
  assert.equal(Object.hasOwn(disk.nodes[0],'execution'),false);
  assert.equal(Object.hasOwn(disk.nodes[0],'executionError'),false);
  maxWorkers=9;revision=5;
  const changed=await control.get();
  assert.equal(changed.revision,saved.revision);
  assert.equal(changed.nodes[0].execution.maxWorkers,9);
  assert.equal(changed.nodes[0].execution.revisions.executor,5);
  control.manager.management=async()=>{throw new Error('owner unavailable');};
  const unavailable=await control.get();
  assert.equal(unavailable.nodes[0].execution,null);
  assert.equal(unavailable.catalogs.root.complete,false);
  unavailable.nodes[0].concurrency=5;
  await rejectsStatus(control.save({revision:unavailable.revision,nodes:unavailable.nodes}),503);
});

test('a no-catalog control validates only the currently saved host model and preserves malformed saved data', async () => {
  const config = options({ validateModel: undefined }), control = new SystemControl({}, config);
  try {
    const initial = await control.get();
    await rejectsStatus(control.save({ revision: 0, nodes: [...initial.nodes, child({ model: { ...defaultModel, model: 'model-b' } })] }), 400);
    await control.save({ revision: 0, nodes: initial.nodes });
  } finally { await control.close(); }
  const saved = readFileSync(control.file, 'utf8');
  writeFileSync(control.file, '{broken-json');
  assert.throws(() => new SystemControl({}, config), error => error instanceof SystemControlError && error.status === 500);
  assert.equal(readFileSync(control.file, 'utf8'), '{broken-json');
  writeFileSync(control.file, saved);
  const reopened = new SystemControl({}, config); await reopened.close();
});

test('topology snapshots read saved organizations and live process state without waking settings or capability inspection', async t => {
  let catalogReads = 0, settingsReads = 0;
  const control = new SystemControl({}, options({ capabilityCatalog: async () => {
    catalogReads++; return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills: [], complete: true };
  } }));
  t.after(() => control.close());
  const saved = await setup(control), before = readFileSync(control.file, 'utf8');
  for (const node of saved.nodes) {
    const directory = control.stateDirectory(node.id); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'orchestrator.sqlite'), 'fixture management authority');
  }
  control.manager.management = async () => { settingsReads++; throw new Error('Slow original settings are unavailable'); };
  catalogReads = 0; control.catalogCache.clear();
  const snapshot = await control.get({ view: 'topology' });
  assert.equal(snapshot.view, 'topology');
  assert.deepEqual(snapshot.nodes, saved.nodes.map(({ execution, executionError, ...node }) => node));
  assert.deepEqual(snapshot.runtime, control.manager.status());
  assert.equal(snapshot.revision, saved.revision);
  assert.equal(snapshot.configured, true);
  assert.equal(settingsReads, 0, 'opening topology must not start original management owners');
  assert.equal(catalogReads, 0, 'opening topology must not scan tools and skills');
  assert.deepEqual(snapshot.catalogs, {});
  assert.equal(readFileSync(control.file, 'utf8'), before);
});

test('full organization reads overlap independent settings and share only concurrent read-only capability inspection', async t => {
  let inspected = [], settings = [], slow = false, release;
  const held = new Promise(resolve => { release = resolve; });
  const control = new SystemControl({}, options({ capabilityCatalog: async directory => {
    if (slow) { inspected.push(directory); await held; }
    return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills: [{ name: directory }], complete: true };
  } }));
  t.after(async () => { release(); await control.close(); });
  const saved = await setup(control, [child(), child({ id: 'writing', name: '写作' })]);
  for (const node of saved.nodes) {
    const directory = control.stateDirectory(node.id); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'orchestrator.sqlite'), 'fixture management authority');
  }
  control.manager.management = async id => {
    settings.push(id);
    await new Promise(resolve => setImmediate(resolve));
    return { status: 200, body: { blocks: { eval: { revision: 2, value: { model: defaultModel } },
      executor: { revision: 3, value: { model: defaultModel, maxWorkers: 5 } } },
      environment: { root: saved.nodes.find(node => node.id === id).workspace } } };
  };
  slow = true; control.catalogCache.clear();
  const first = control.get(), second = control.get();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const expectedIds = saved.nodes.map(node => node.id);
  assert.deepEqual([...new Set(settings)].sort(), [...expectedIds].sort(), 'slow first organization must not prevent reading the others');
  assert.deepEqual(inspected.sort(), saved.nodes.map(node => node.workspace).sort(), 'two page readers share one in-flight scan per directory');
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.deepEqual(left, right);
  assert.deepEqual(left.nodes.map(node => node.id), expectedIds, 'parallel completion preserves the configured organization order');
  assert.ok(left.nodes.every(node => node.execution.maxWorkers === 5));
  assert.equal(Object.keys(left.catalogs).length, expectedIds.length);
  left.catalogs.root.skills.length = 0;
  assert.equal(right.catalogs.root.skills.length, 1, 'shared scans never share mutable response objects');
});

test('save and start validate fresh capabilities even when a page read is pending or cached', async t => {
  let mode = 'available', release;
  const held = new Promise(resolve => { release = resolve; });
  const control = new SystemControl({}, options({ capabilityCatalog: async () => {
    const observed = mode;
    if (observed === 'holding') await held;
    return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: observed !== 'unavailable' })), skills: [], complete: true };
  } }));
  t.after(async () => { release(); await control.close(); });
  const saved = await setup(control, []);
  mode = 'holding'; control.catalogCache.clear();
  const reading = control.get();
  await new Promise(resolve => setImmediate(resolve));
  mode = 'unavailable';
  // Release even on a broken implementation so the test reports the authorization error instead of hanging.
  const timer = setTimeout(release, 500);
  const changed=structuredClone(saved.nodes); changed[0].workerTools=['read'];
  try { await rejectsStatus(control.save({ revision: saved.revision, nodes: changed }), 400); }
  finally { clearTimeout(timer); release(); }
  await reading;
  await rejectsStatus(control.action('root', 'start', saved.revision), 400);
  assert.equal(control.revision, saved.revision);
  assert.equal(control.manager.status().instances[0].pid, null);
});

const dsh = process.env.JARVIS_DSH_PACKAGE ?? resolve('.artifacts/dsh-runtime/lib/node_modules/@deepseek-ai/dsh');
test('managed catalogs share one inspection through scoped skill provider disposal across organizations', {
  skip: !existsSync(join(dsh, 'package.json')) && 'requires an isolated DSH package',
}, async t => {
  const host = new Context(), opened = [], disposing = Promise.withResolvers(), finish = Promise.withResolvers();
  new SkillRegistry(host);
  class Profile extends Service {
    constructor() { super(host, 'profileContext'); this.installAnchor = join(dsh, 'package.json'); }
  }
  class Agents extends Service {
    constructor() { super(host, 'agents'); }
    async create({ meta, setup }) {
      opened.push(meta.cwd);
      const scope = createScope(host, {});
      try { await setup(scope.ctx.extend({ tools: { get: () => true } }), {}); }
      finally {
        if (meta.cwd === first) { disposing.resolve(); await finish.promise; }
        await scope.dispose();
      }
    }
  }
  new Profile();
  new Agents();
  const ctx = { get agents() { return host.agents; }, agentPresets: { async mount() {} } };
  const config = options({ capabilityCatalog: () => assert.fail('unexpected fallback') });
  config.managerOptions.preset = 'fixture';
  const control = new SystemControl(ctx, config);
  t.after(async () => { finish.resolve(); await control.close(); await host.fiber.dispose(); });
  const [first, second] = ['first', 'second'].map(name => {
    const workspace = join(config.rootDir, name), directory = join(workspace, '.dsh', 'skills', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: local\n---\nOnly in ${name}.\n`);
    return workspace;
  });
  const a = control.catalog(first, true), b = control.catalog(second, true);
  await Promise.race([disposing.promise, a]);
  const beforeDisposal = [...opened];
  finish.resolve();
  const catalogs = await Promise.all([a, b]);
  assert.deepEqual(beforeDisposal, [first]);
  assert.deepEqual(opened, [first, second]);
  assert.ok(catalogs.every(catalog => catalog.complete));
  assert.deepEqual(catalogs.map(({ skills }) => skills.map(skill => skill.name).filter(name => ['first', 'second'].includes(name))),
    [['first'], ['second']]);
});

test('worker catalog retries only incomplete snapshots within one timeout and never accepts persistent incompleteness', async t => {
  const host = new Context(), signals = new Set();
  new SkillRegistry(host);
  t.after(() => host.fiber.dispose());
  let changes = 4;
  host.skills.registerProvider(control => ({ name: 'changing', async list({ signal }) {
    signals.add(signal);
    if (changes-- > 0) control.invalidate();
    return [];
  } }));
  const ctx = { agents: { async create({ setup }) {
    const scope = createScope(host, {});
    try { await setup(scope.ctx.extend({ tools: { get: () => true } }), {}); }
    finally { await scope.dispose(); }
  } } };
  const result = await workerCatalog(ctx, artifacts);
  assert.equal(result.complete, true);
  assert.equal(result.inspection.attempts, 3);
  assert.equal(signals.size, 1);
  changes = Infinity;
  const incomplete = await workerCatalog(ctx, artifacts);
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.inspection.attempts, 3);
  assert.equal(incomplete.inspection.timedOut, false);
  assert.equal(incomplete.inspection.aborted, false);
});

test('worker catalog aborts and timeouts are never retried and leave later inspections usable', async () => {
  let calls = 0;
  const ctx = { agents: { create: ({ setup }) => setup({ tools: { get: () => true }, skills: {
    async snapshot() {
      if (++calls <= 2) throw new DOMException('interrupted', calls === 1 ? 'TimeoutError' : 'AbortError');
      return { complete: true, skills: [] };
    },
  } }, {}) } };
  for (const timedOut of [true, false]) {
    await assert.rejects(workerCatalog(ctx, artifacts), error => error.catalog?.attempts === 1
      && error.catalog.timedOut === timedOut && error.catalog.aborted);
  }
  assert.equal((await workerCatalog(ctx, artifacts)).complete, true);
  assert.equal(calls, 3);
});

test('a failed shared capability read remains retryable and never substitutes a fabricated catalog', async t => {
  let failing = false;
  const control = new SystemControl({}, options({ capabilityCatalog: async () => {
    if (failing) throw new Error('private catalog failure');
    return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills: [{ name: 'actual-skill' }], complete: true };
  } }));
  t.after(() => control.close());
  await setup(control, []); control.catalogCache.clear(); failing = true;
  const unavailable = await control.get();
  assert.equal(unavailable.catalogs.root.complete, false);
  assert.deepEqual(unavailable.catalogs.root.tools, []);
  assert.doesNotMatch(JSON.stringify(unavailable), /private catalog failure/);
  failing = false;
  const recovered = await control.get();
  assert.equal(recovered.catalogs.root.complete, true);
  assert.equal(recovered.catalogs.root.skills[0].name, 'actual-skill');
});

test('large graphs bound concurrent capability work while retaining every complete organization result', async t => {
  let slow = false, active = 0, peak = 0, entered = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  const control = new SystemControl({}, options({ capabilityCatalog: async () => {
    if (slow) { active++; entered++; peak = Math.max(peak, active); try { await held; } finally { active--; } }
    return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills: [], complete: true };
  } }));
  t.after(async () => { release(); await control.close(); });
  const saved = await setup(control, ['first', 'second', 'third', 'fourth', 'fifth'].map(id => child({ id, name: id })));
  slow = true; control.catalogCache.clear();
  const pending = control.get();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(entered, 4);
  release();
  const snapshot = await pending;
  assert.equal(peak, 4);
  assert.deepEqual(snapshot.nodes.map(node => node.id), saved.nodes.map(node => node.id));
  assert.equal(Object.keys(snapshot.catalogs).length, saved.nodes.length);
  assert.ok(Object.values(snapshot.catalogs).every(catalog => catalog.complete));
});

test('syncRootModel updates persisted root.model and manager config while keeping sibling organizations and retiredParents intact', async t => {
  let allowedModels = new Set(['model-a', 'model-b']);
  const modelB = { provider: 'controlled', model: 'model-b', reasoningEffort: 'high' };
  const control = new SystemControl({}, options({
    validateModel: async model => model.provider === 'controlled' && allowedModels.has(model.model),
  }));
  t.after(() => control.close());
  const initial = await setup(control, [child()]);
  const updatedRoles = structuredClone(initial.nodes);
  updatedRoles[0].roleModels = { router: modelB, worker: modelB };
  const withRoleB = await control.save({ revision: initial.revision, nodes: updatedRoles });
  const leafRemoved = await control.save({ revision: withRoleB.revision, nodes: [withRoleB.nodes[0]] });
  assert.deepEqual(leafRemoved.nodes.map(n => n.id), ['root']);

  // Simulate root's persisted model becoming obsolete while default/chat model advances to model-b.
  allowedModels = new Set(['model-b']);
  await assert.rejects(() => control.checkExecution(control.nodes[0]), /不可用/);

  const synced = await control.syncRootModel(modelB);
  assert.equal(synced.synced, true);
  assert.equal(synced.changed, true);
  assert.equal(synced.revision, leafRemoved.revision + 1);
  assert.equal(control.nodes[0].model.model, 'model-b');
  assert.equal(control.manager.instance('root').config.model.model, 'model-b');

  const disk = JSON.parse(readFileSync(control.file, 'utf8'));
  assert.equal(disk.revision, synced.revision);
  assert.equal(disk.nodes[0].model.model, 'model-b');
  assert.equal(disk.retiredParents.research, 'root', 'syncRootModel preserves retiredParents');
  await control.checkExecution(control.nodes[0]);
});

test('assertUniqueNames enforces global organization name uniqueness while loading legacy duplicates and allowing unrelated saves or moves', async t => {
  const setupOptions = options(), control = new SystemControl({}, setupOptions);
  t.after(() => control.close());
  const saved = await setup(control, [
    child({ id: 'dept-a', name: 'A部门' }),
    child({ id: 'dept-b', name: 'B部门' }),
    child({ id: 'leaf-a', parent: 'dept-a', name: 'SAMPLE-研发部' }),
  ]);
  for (const candidate of ['SAMPLE-研发部', '  sample-研发部  ', 'ＳＡＭＰＬＥ-研发部', '集团中枢']) {
    await assert.rejects(
      control.save({
        revision: control.revision,
        nodes: [...saved.nodes, child({ id: 'leaf-b', parent: 'dept-b', name: candidate })],
      }),
      error => error instanceof SystemControlError && error.status === 409 && error.message.includes('已被「'),
      candidate,
    );
  }
  const uniqueAdded = await control.save({
    revision: control.revision,
    nodes: [...saved.nodes, child({ id: 'leaf-b', parent: 'dept-b', name: 'SuperJarvis-研发部' })],
  });
  assert.ok(uniqueAdded.nodes.some(node => node.id === 'leaf-b'));
  await control.close();

  const disk = JSON.parse(readFileSync(join(setupOptions.rootDir, 'system-config.json'), 'utf8'));
  disk.nodes.find(node => node.id === 'leaf-b').name = 'SAMPLE-研发部';
  writeFileSync(join(setupOptions.rootDir, 'system-config.json'), JSON.stringify(disk, null, 2));
  const reopened = new SystemControl({}, setupOptions);
  t.after(() => reopened.close());
  const loaded = await reopened.get({ view: 'topology' });
  assert.equal(loaded.nodes.filter(node => node.name === 'SAMPLE-研发部').length, 2);

  const modelB = { ...defaultModel, model: 'model-b' };
  const modelSaved = await reopened.save({ revision: reopened.revision, update: { id: 'dept-a', changes: { model: modelB } } });
  assert.equal(modelSaved.nodes.find(node => node.id === 'dept-a').model.model, 'model-b');

  const moved = await reopened.save({ revision: reopened.revision, update: { id: 'leaf-a', changes: { parent: 'root' } } });
  assert.equal(moved.nodes.find(node => node.id === 'leaf-a').parent, 'root');

  await assert.rejects(
    reopened.save({ revision: reopened.revision, update: { id: 'leaf-b', changes: { name: 'a部门' } } }),
    error => error instanceof SystemControlError && error.status === 409 && error.message.includes('集团中枢 / A部门'),
  );
  const renamed = await reopened.save({ revision: reopened.revision, update: { id: 'leaf-b', changes: { name: '唯一新研发部' } } });
  assert.equal(renamed.nodes.find(node => node.id === 'leaf-b').name, '唯一新研发部');
});


test('idle sleep keeps inspection offline, shares terminal query owners and still drains a real stop', { timeout: 15000 }, async t => {
  const { Store } = await import('../../lib/process-runtime.js');
  const config = options({ autoWakeChildren: true });
  Object.assign(config.managerOptions, { businessIdleMs: 50, managementIdleMs: 500,
    bridgeFactory: () => ({ ...idleBridge(), capabilityActivity: () => ({ busy: false, work: [] }) }) });
  const control = new SystemControl({}, config), manager = control.manager;
  t.after(() => control.close());
  const saved = await setup(control), node = saved.nodes.find(node => node.id === 'research');
  await manager.start('root');
  await manager.start(node.id);
  const item = manager.instance(node.id), dir = control.stateDirectory(node.id);
  const events = () => readFileSync(join(dir, 'lifecycle.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).event);
  for (let i = 0; i < 200 && item.sleepReason !== 'idle'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(events().includes('idle-sleep'));
  writeFileSync(join(dir, 'process-instance.json'), JSON.stringify({ instanceId: node.id, workspace: node.workspace }));
  await initializeSavedSettings(item.config);
  const save = maxWorkers => {
    const store = new Store(join(dir, 'orchestrator.sqlite'));
    try {
      store.saveSettings({ executor: { directory: node.workspace, model: defaultModel, maxWorkers }, eval: { model: null },
        sources: { jarvis: { enabled: true, config: { deploymentId: node.id, principalId: 'local-user' } } } });
    } finally { store.close(); }
  };
  save(5);
  for (let i = 0; i < 12; i++) {
    if (i === 6) save(7);
    assert.equal((await control.executionView(node)).execution.maxWorkers, i < 6 ? 5 : 7);
    assert.equal(status(await control.get({ view: 'topology' }), node.id).sleepReason, 'idle');
  }
  assert.equal(events().includes('management-open'), false);
  const root = manager.instance('root');
  const call = (operation, commandId) => manager.delegate(root, root.generation, {
    targetInstanceId: node.id, delegationId: 'delegation-1', parentTicketId: 'ticket-1', parentAssignmentId: 'assignment-1',
    parentDecisionId: 'decision-1', operation, commandId, tools: ['read'], path: ['root'],
    ...(operation === 'stop' ? { text: 'Stop the original assignment.' } : {}) });
  const reads = await Promise.all(Array.from({ length: 5 }, (_, i) => call('query', 'query-' + i)));
  assert.deepEqual(reads.map(row => row.commandId), ['query-0', 'query-1', 'query-2', 'query-3', 'query-4']);
  assert.equal(new Set(reads.map(row => row.pid)).size, 1);
  assert.equal(events().filter(event => event === 'management-open').length, 1);
  assert.equal((await call('stop', 'stop-1')).executionStopped, true);
  assert.equal(item.management, undefined);
  assert.equal(item.phase, 'stopped');
  assert.equal(events().filter(event => event === 'management-close').length, 1);
  await call('query', 'later');
  const timer = item.management.idleTimer;
  assert.equal((await control.executionView(node)).execution.maxWorkers, 7);
  assert.equal(item.management.idleTimer, timer, 'inspection must not renew a borrowed management process');
  for (let i = 0; i < 200 && item.management; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(item.management, undefined, 'the last passive reader must release the idle owner');
  assert.equal(events().filter(event => event === 'management-close').length, 2);
  for (const operation of ['query', 'stop']) {
    await call('query', 'open-before-' + operation);
    const previous = item.management;
    previous.child.kill();
    await previous.exited;
    assert.equal(previous.ended, true);
    assert.equal(item.management, undefined, 'an exited reader must release its host without waiting for another request');
    assert.equal(previous.active, false);
    const next = await call(operation, 'recover-' + operation);
    assert.notEqual(next.pid, previous.child.pid);
    if (operation === 'stop') assert.equal(next.executionStopped, true);
    else assert.equal(next.commandId, 'recover-query');
  }
  const opens = events().filter(event => event === 'management-open').length;
  writeFileSync(join(dir, 'process-instance.json'), JSON.stringify({ instanceId: 'different', workspace: node.workspace }));
  assert.ok((await control.executionView(node)).executionError);
  assert.equal(events().filter(event => event === 'management-open').length, opens + 1, 'unverified settings require the owner');
});

test('reconfiguration and shutdown drain a reused management owner even without an idle-sleep marker', { timeout: 15000 }, async t => {
  const control = new SystemControl({}, options({ autoWakeChildren: true })), manager = control.manager;
  t.after(() => control.close());
  await setup(control);
  await manager.start('root');
  const root = manager.instance('root'), target = manager.instance('research');
  const query = commandId => manager.delegate(root, root.generation, {
    targetInstanceId: 'research', delegationId: 'failed-result', parentTicketId: 'ticket', parentAssignmentId: 'assignment',
    parentDecisionId: 'decision', operation: 'query', commandId, tools: ['read'], path: ['root'] });
  const reads = await Promise.all([query('first'), query('second')]);
  const first = target.management;
  assert.ok(first?.idleTimer);
  assert.equal(target.generation, 0);
  assert.equal(target.sleepReason, undefined);
  assert.deepEqual(reads.map(row => [row.status, row.commandId, row.pid]),
    [['failed', 'first', first.child.pid], ['failed', 'second', first.child.pid]]);
  await manager.reconfigureManaged(control.runtimeConfig(control.nodes));
  assert.equal(first.ended, true);
  assert.equal(target.management, undefined);

  await query('after-reconfigure');
  const second = target.management;
  assert.ok(second?.idleTimer);
  await control.close();
  assert.equal(second.ended, true);
  assert.equal(target.management, undefined);
  assert.equal(target.child, null);
});

for (const transition of ['reconfiguration', 'shutdown']) {
  test(`a terminal query in flight when ${transition} begins releases its owner before the lifecycle sweep`, { timeout: 15000 }, async t => {
    const control = new SystemControl({}, options({ autoWakeChildren: true })), manager = control.manager;
    const received = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(async () => { release.resolve(); await control.close(); });
    await setup(control);
    await manager.start('root');
    const root = manager.instance('root'), target = manager.instance('research');
    const query = commandId => manager.delegate(root, root.generation, {
      targetInstanceId: 'research', delegationId: 'delegation', parentTicketId: 'ticket', parentAssignmentId: 'assignment',
      parentDecisionId: 'decision', operation: 'query', commandId, tools: ['read'], path: ['root'] });
    await query('warm');
    const owner = target.management;
    assert.ok(owner?.idleTimer);
    const call = owner.peer.call.bind(owner.peer);
    t.mock.method(owner.peer, 'call', async (method, ...args) => {
      const result = await call(method, ...args);
      if (method === 'lifecycle.delegation') { received.resolve(); await release.promise; }
      return result;
    });

    // Both sweeps wait for the parent first, so only the query can retire the child here.
    const polling = manager.exclusive(root, async () => {
      const result = await query('in-flight');
      assert.equal(result.status, 'completed');
      assert.equal(result.pid, owner.child.pid);
      assert.equal(owner.ended, true);
      assert.equal(target.management, undefined);
    });
    await Promise.race([received.promise, polling]);
    const changing = transition === 'shutdown' ? manager.close() : manager.reconfigureManaged(control.runtimeConfig(control.nodes));
    release.resolve();
    await Promise.all([polling, changing]);
    assert.equal(target.management, undefined);
    assert.equal(target.generation, 0);
    assert.equal(target.child, null);
  });
}

test('progressive settings read committed models before slow catalogs without starting owners or trusting a different workspace', async t => {
  const { Store } = await import('../../lib/process-runtime.js');
  const control = new SystemControl({}, options());
  t.after(() => control.close());
  const saved = await setup(control);
  for (const { id, workspace } of saved.nodes) {
    const dir = control.stateDirectory(id);
    mkdirSync(dir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(dir, 'process-instance.json'), JSON.stringify({ instanceId: id, workspace }));
    await initializeSavedSettings(control.manager.instance(id).config);
    const store = new Store(join(dir, 'orchestrator.sqlite'));
    try {
      store.saveSettings({ executor: { directory: workspace, model: { ...defaultModel, model: 'model-b' }, maxWorkers: 5 },
        eval: { model: null }, sources: { jarvis: { enabled: true, config: { deploymentId: id, principalId: 'local-user' } } } });
    } finally { store.close(); }
  }
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  control.capabilityCatalog = async () => { await gate; return { tools: [], skills: [], complete: true }; };
  const rows = [], owners = [];
  control.manager.management = async id => { owners.push(id); throw new Error('owner unavailable'); };
  const full = control.get({ onExecution: row => rows.push(row) });
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual(owners, []);
  assert.deepEqual(rows.map(r => r.instanceId), saved.nodes.map(n => n.id));
  const result = await full;
  for (const [index, { revision, execution }] of rows.entries()) {
    assert.equal(revision, saved.revision);
    assert.equal(execution.workerModel.model, 'model-b');
    assert.equal(execution.evalModel, null);
    assert.equal(execution.maxWorkers, 5);
    assert.deepEqual(result.nodes[index].execution, execution);
  }
  const marker = join(control.stateDirectory('research'), 'process-instance.json');
  writeFileSync(marker, JSON.stringify({ instanceId: 'research', workspace: saved.nodes[0].workspace }));
  const next = await control.get({ onExecution() {} });
  assert.deepEqual(owners, ['research']);
  assert.equal(next.nodes[1].execution, null);
  assert.ok(next.nodes[1].executionError);
});

test('explicitly stopped organizations inspect saved settings offline and still validate saves and starts on real owners', { timeout: 30000 }, async t => {
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const config = options({ managerOptions: { bridgeFactory: idleBridge,
    nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model request')).factory } });
  const control = new SystemControl({}, config), manager = control.manager;
  t.after(() => control.close());
  const saved = await setup(control), node = saved.nodes[1], id = node.id;
  const settings = () => control.management(id, { method: 'GET', path: 'settings' });
  const initialized = await settings();
  assert.equal(initialized.status, 200);
  await manager.stop(id);
  assert.equal(manager.instance(id).explicitlyStopped, true);
  const opens = [];
  manager.observeProcesses((item, child, role) => opens.push([item.config.instanceId, role]));
  const [normal, detail, full] = await Promise.all([control.get(), control.detail(id), settings()]);
  const expected = initialized.body.blocks.executor;
  assert.deepEqual(full, initialized);
  assert.equal(normal.nodes[1].execution.maxWorkers, expected.value.maxWorkers);
  assert.deepEqual(detail.node.execution, normal.nodes[1].execution);
  assert.equal(detail.stateAvailable, false);
  const progress = [];
  const progressive = await control.get({ onExecution: row => progress.push(row) });
  assert.deepEqual(progressive.nodes[1].execution, normal.nodes[1].execution);
  assert.deepEqual(progress.find(row => row.instanceId === id).execution, normal.nodes[1].execution);
  assert.deepEqual(opens, []);
  assert.equal(manager.instance(id).management, undefined);
  assert.equal(manager.instance(id).explicitlyStopped, true);

  await control.executionView(node, { inspection: false });
  assert.deepEqual(opens, [[id, 'management']]);
  await manager.releaseManagement(id);
  opens.length = 0;
  const nodes = structuredClone(saved.nodes);
  nodes[1].concurrency++;
  const updated = await control.save({ revision: saved.revision, nodes });
  assert.ok(opens.some(([org, role]) => org === id && role === 'management'));
  await manager.releaseManagement(id);
  opens.length = 0;
  const started = await control.action(id, 'start', updated.revision, { view: 'topology' });
  assert.equal(status(started, id).phase, 'running');
  assert.deepEqual(opens, [[id, 'management'], [id, 'business']]);
});

test('in-flight execution requests share only one organization, configuration revision and purpose', async t => {
  const control = new SystemControl({}, options());
  const gate = Promise.withResolvers();
  t.after(async () => { gate.resolve(); await control.close(); });
  const saved = await setup(control), node = saved.nodes[1];
  writeFileSync(join(control.stateDirectory(node.id), 'orchestrator.sqlite'), 'unknown format');
  let calls = 0;
  control.manager.management = async () => {
    const revision = ++calls;
    await gate.promise;
    return { status: 200, body: { blocks: { eval: { revision, value: { model: null } },
      executor: { revision, value: { model: null, maxWorkers: revision } } }, environment: { root: node.workspace } } };
  };
  const first = control.executionView(node), second = control.executionView(node);
  const validation = control.executionView(node, { inspection: false });
  control.commitConfiguration({ revision: control.revision + 1, nodes: control.nodes, identities: control.identities });
  const current = control.executionView(node);
  gate.resolve();
  const results = await Promise.all([first, second, validation, current]);
  assert.deepEqual(results.map(row => row.execution.maxWorkers), [1, 1, 2, 3]);
  assert.notEqual(results[0].execution, results[1].execution);
  assert.equal(control.executionViewRequests.size, 0);
});

test('a daily cleanup failure or rediscovered job bypasses both stopped execution reads and cached settings', { timeout: 30000 }, async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  let failFlush = false;
  const ctx = { on: () => () => {}, sessionPersistence: { async flush() { if (failFlush) throw new Error('flush failed'); } },
    sessionController: { async inspect(id) { return { events: [{ type: 'job/settled', data: {
      owner: id, jobId: 'example', startedAt: 10, producerReported: false, cause: 'teardown' } }] }; } } };
  const config = options();
  const daily = new JarvisRuntime(ctx, { dataFile: join(config.rootDir, 'daily.sqlite'), workspace: config.rootDir });
  config.managerOptions = { lifecycleParticipants: { root: daily }, bridgeFactory: idleBridge,
    nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model request')).factory };
  const control = new SystemControl(ctx, config), manager = control.manager;
  t.after(async () => {
    failFlush = false;
    daily.nativeUnknownJobs.clear();
    try { await control.close(); } finally { await daily.close(); }
  });
  const saved = await setup(control), node = saved.nodes[0], id = node.id;
  const item = manager.instance(id), settings = () => control.management(id, { method: 'GET', path: 'settings' });
  const initialized = await settings();
  assert.equal(initialized.status, 200);
  await manager.releaseManagement(id);
  const opened = [];
  manager.observeProcesses((instance, child, role) => opened.push([instance.config.instanceId, role]));
  const warm = async () => {
    opened.length = 0;
    assert.ok(control.savedExecution(node));
    assert.deepEqual(await settings(), initialized);
    assert.equal(manager.stoppedSettingsCache.has(id), true);
    assert.deepEqual(opened, []);
  };
  const requireOwner = async () => {
    assert.equal(manager.lifecycleState(id).cleanupPending, false);
    assert.equal(daily.instanceState().cleanupPending, true);
    assert.deepEqual(await settings(), initialized);
    assert.deepEqual(opened, [[id, 'management']]);
    assert.equal(manager.stoppedSettingsCache.has(id), false);
    await manager.releaseManagement(id);
    assert.equal(control.savedExecution(node), undefined);
    assert.ok((await control.executionView(node)).execution);
    assert.deepEqual(opened, [[id, 'management'], [id, 'management']]);
    assert.equal(item.phase, 'stopped');
    await manager.releaseManagement(id);
  };
  await warm();
  const prior = control.executionView(node);
  const stopping = daily.suspendInstance();
  const during = control.executionView(node);
  const [previous, next] = await Promise.all([prior, during, stopping]);
  assert.deepEqual(previous.execution, next.execution);
  assert.deepEqual(opened, [[id, 'management']]);
  await manager.releaseManagement(id);
  await warm();
  failFlush = true;
  await assert.rejects(daily.suspendInstance());
  assert.equal(daily.suspendFailed, true);
  await requireOwner();
  failFlush = false;
  await daily.suspendInstance();
  await warm();
  await daily.nativeJobUncertainty({ ids: [daily.sessionId()] });
  assert.equal(daily.nativeUnknownJobs.size, 1);
  await requireOwner();
});

async function managementPersistence(t) {
  const { NativeHost } = await import('./native-host.mjs');
  const { NativeJournal } = await import('./native-journal.mjs');
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const business = controlledNativeFactory(() => assert.fail('Unexpected model request')).factory;
  const state = { failing: false, flushes: 0 };
  const ctx = { subprocess: {}, sessionPersistence: { async flush() {
    state.flushes++;
    await state.onFlush?.();
    if (state.failing) throw new Error('Session persistence unavailable');
  } } };
  const control = new SystemControl(ctx, options({ managerOptions: {
    bridgeFactory: idleBridge,
    nativeFactory: (config, peer, options) => options.managementOnly ? new NativeHost(ctx, config, peer, options) : business(config, peer, options),
  } }));
  t.after(async () => { state.failing = false; await control.close(); });
  const saved = await setup(control), manager = control.manager, item = manager.instance('research');
  const { instanceId, stateDir, workspace } = item.config;
  new NativeJournal(join(stateDir, 'native-host.sqlite'), { instanceId, stateDir, workspace }).close();
  const owner = await manager.openManagement(item);
  assert.equal(owner.native.journal.db.isOpen, true);
  const retired = () => {
    assert.equal(owner.ended, true);
    assert.equal(owner.active, false);
    assert.equal(owner.peer.closed, true);
    assert.equal(owner.native.wire.closed, true);
    assert.equal(owner.native.journal.db.isOpen, false);
    assert.equal(item.management, undefined);
  };
  return { control, manager, item, owner, state, retired, instanceId, revision: saved.revision };
}

test('failed idle persistence retires the reader and allows a fresh owner and business startup', { timeout: 30000 }, async t => {
  const { manager, item, owner, state, retired, instanceId } = await managementPersistence(t);
  manager.managementIdleMs = 20;
  state.failing = true;
  const before = state.flushes;
  manager.idleManagement(item, owner);
  await owner.exited;
  if (item.operation) await assert.rejects(item.operation, /Session persistence unavailable/);
  retired();
  assert.ok(state.flushes >= before + 2, 'nested shutdown and host cleanup both attempted persistence');
  assert.equal(owner.phase, 'failed');
  assert.match(manager.status().instances.find(instance => instance.instanceId === instanceId).error, /Session persistence unavailable/);
  state.failing = false;
  await manager.management(instanceId, { method: 'GET', path: 'settings' }, { inspection: false });
  const next = item.management;
  assert.notEqual(next, owner);
  assert.equal(next.phase, 'ready');
  await manager.start(instanceId);
  assert.equal(next.ended, true);
  assert.equal(item.phase, 'running');
  await manager.stop(instanceId);
  assert.equal(item.phase, 'stopped');
});

for (const operation of ['shutdown', 'start']) test(`${operation} joins a failed idle close already in flight and reports its rejected flush`, { timeout: 20000 }, async t => {
  const { manager, item, owner, state, retired } = await managementPersistence(t);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  t.after(() => resume.resolve());
  state.failing = true;
  state.onFlush = () => { started.resolve(); return resume.promise; };
  manager.managementIdleMs = 20;
  manager.idleManagement(item, owner);
  await started.promise;
  assert.equal(owner.phase, 'closing');
  const run = () => operation === 'shutdown' ? manager.close() : manager.start(item.config.instanceId);
  const pending = run();
  resume.resolve();
  await assert.rejects(pending, /Session persistence unavailable/);
  retired();
  assert.equal(item.cleanupPending, true);
  state.failing = false;
  await run();
  assert.equal(item.cleanupPending, false);
  assert.equal(item.phase, operation === 'shutdown' ? 'stopped' : 'running');
});

test('a killed management child immediately releases the host journal even without another reader', { timeout: 15000 }, async t => {
  const { owner, retired } = await managementPersistence(t);
  owner.child.kill('SIGKILL');
  await owner.exited;
  retired();
  assert.equal(owner.phase, 'failed');
});

test('repeated shutdown keeps retrying management persistence after the child and reader retire', { timeout: 20000 }, async t => {
  const { control, item, owner, state, retired } = await managementPersistence(t);
  state.failing = true;
  const attempts = [];
  state.onFlush = () => attempts.push({ closed: Boolean(owner.native.closed), open: owner.native.journal.db.isOpen });
  await assert.rejects(control.close(), /Session persistence unavailable/);
  retired();
  assert.equal(item.cleanupPending, true);
  assert.equal(Boolean(owner.native.closed), false);
  assert.ok(attempts.length >= 2);
  assert.ok(attempts.every(attempt => !attempt.closed && attempt.open), 'flush must precede journal disposal');
  const first = attempts.length;
  await assert.rejects(control.close(), /Session persistence unavailable/);
  assert.equal(attempts.length, first + 1);
  assert.equal(item.cleanupPending, true);
  assert.equal(Boolean(owner.native.closed), false);
  state.failing = false;
  await control.close();
  assert.equal(attempts.length, first + 2);
  assert.equal(owner.native.closed, true);
  assert.equal(item.cleanupPending, false);
});

test('deletion queued behind a failed idle flush stays fenced until stop retries persistence', { timeout: 20000 }, async t => {
  const { control, manager, item, owner, state, retired, instanceId } = await managementPersistence(t);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  t.after(() => resume.resolve());
  state.failing = true;
  state.onFlush = () => { started.resolve(); return resume.promise; };
  manager.managementIdleMs = 20;
  manager.idleManagement(item, owner);
  await started.promise;
  let commits = 0;
  const next = control.runtimeConfig(control.nodes.filter(node => node.id !== instanceId));
  const remove = () => manager.reconfigureManaged(next, { persist: () => { commits++; } });
  const deleting = remove();
  resume.resolve();
  await assert.rejects(deleting, /Session persistence unavailable/);
  retired();
  assert.equal(item.cleanupPending, true);
  const before = state.flushes;
  await assert.rejects(manager.stopInstance(item), /Session persistence unavailable/);
  assert.equal(state.flushes, before + 1);
  await assert.rejects(remove(), /Session persistence unavailable/);
  assert.equal(manager.instance(instanceId), item);
  assert.equal(commits, 0);
  assert.equal(item.cleanupPending, true);
  state.failing = false;
  await manager.stopInstance(item);
  assert.equal(owner.native.closed, true);
  assert.equal(item.cleanupPending, false);
  await remove();
  assert.equal(commits, 1);
  assert.equal(manager.instances.has(instanceId), false);
});

for (const operation of ['start', 'stop', 'shutdown']) {
  test(`management persistence rejection reaches ${operation} and a later retry can finish`, { timeout: 30000 }, async t => {
    const { manager, control, item, owner, state, retired, instanceId, revision } = await managementPersistence(t);
    state.failing = true;
    const run = () => operation === 'shutdown' ? control.close() : operation === 'stop'
      ? control.action(instanceId, 'stop', revision, { view: 'topology' }) : manager.start(instanceId);
    await assert.rejects(run(), error => {
      if (operation === 'stop') assert.equal(error.status, 503);
      assert.match((error.cause ?? error).message, /Session persistence unavailable/);
      return true;
    });
    retired();
    assert.equal(owner.phase, 'failed');
    assert.equal(item.cleanupPending, true);
    assert.equal(item.child, null);
    state.failing = false;
    await run();
    assert.equal(item.cleanupPending, false);
    assert.equal(item.phase, operation === 'start' ? 'running' : 'stopped');
  });
}

for (const pending of [false, true]) {
  test(`an unavailable connection endpoint cannot renew a management reader forever (pending: ${pending})`, { timeout: 10000 }, async t => {
    const config = options();
    config.managerOptions.managementIdleMs = 30;
    const control = new SystemControl({}, config), manager = control.manager;
    t.after(() => control.close());
    await setup(control);
    const item = manager.instance('research'), owner = await manager.openManagement(item);
    const call = owner.peer.call.bind(owner.peer);
    let probes = 0;
    t.mock.method(owner.peer, 'call', async (method, input, ...rest) => {
      if (method !== 'management' || input.path !== 'github/connection') return call(method, input, ...rest);
      if (input.method === 'POST') return { status: 200, body: { job: { status: 'checking' } } };
      probes++;
      return { status: 503 };
    });
    if (pending) await manager.management('research', { method: 'POST', path: 'github/connection' });
    else manager.idleManagement(item, owner);
    await owner.exited;
    if (item.operation) await item.operation;
    assert.equal(item.management, undefined);
    assert.equal(probes, pending ? 4 : 0);
  });
}

test('connection URLs with a query string track starts, status changes and cancellation', async t => {
  const control = new SystemControl({}, options()), manager = control.manager;
  t.after(() => control.close());
  await setup(control);
  const item = manager.instance('research'), owner = await manager.openManagement(item);
  const call = owner.peer.call.bind(owner.peer);
  let status = 'checking';
  t.mock.method(owner.peer, 'call', async (method, input, ...rest) => {
    if (method !== 'management') return call(method, input, ...rest);
    return { status: 200, body: { job: { status } } };
  });
  const connection = (method, path = 'github/connection') =>
    manager.management(item.config.instanceId, { method, path: path + '?refresh=1' });
  await connection('POST');
  assert.equal(owner.connectionPending, true);
  status = 'idle';
  await connection('GET');
  assert.equal(owner.connectionPending, false);
  status = 'saving';
  await connection('GET');
  assert.equal(owner.connectionPending, true);
  status = 'cancelled';
  await connection('POST', 'github/connection/cancel');
  assert.equal(owner.connectionPending, false);
});

test('idle management teardown survives failed event and status writes', { timeout: 10000 }, async t => {
  const control = new SystemControl({}, options()), manager = control.manager;
  t.after(() => control.close());
  await setup(control);
  const item = manager.instance('research'), owner = await manager.openManagement(item);
  const call = owner.peer.call.bind(owner.peer);
  t.mock.method(owner.peer, 'call', (method, ...args) => method === 'management' ? { status: 503 } : call(method, ...args));
  const events = [];
  const full = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  const event = t.mock.method(manager, 'event', (_, name) => { events.push(name); full(); });
  const record = t.mock.method(manager, 'record', full);
  try {
    owner.connectionPending = true;
    manager.managementIdleMs = 20;
    manager.idleManagement(item, owner);
    await owner.exited;
    if (item.operation) await assert.rejects(item.operation, /ENOSPC/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['management-connection-unavailable', 'management-close']);
    assert.equal(item.management, undefined);
    assert.match(item.managementError, /ENOSPC/);
    assert.ok(record.mock.callCount() >= 2);
  } finally {
    event.mock.restore();
    record.mock.restore();
  }
});

async function recoveryFixture(t, extras = [child()], changes = {}) {
  const control = new SystemControl({}, options({ autoWakeChildren: true, ...changes }));
  t.after(() => control.close());
  const saved = await setup(control, extras);
  await control.action('root', 'start', saved.revision);
  t.mock.method(control, 'hasInFlightWork', id => id === 'research');
  const stderr = t.mock.method(console, 'error', () => {});
  const events = () => readFileSync(join(control.stateDirectory('research'), 'lifecycle.jsonl'), 'utf8')
    .trim().split('\n').map(row => JSON.parse(row)).filter(row => row.event === 'recovery-failed');
  return { control, item: control.manager.instance('research'), stderr, events };
}

function incompleteCatalog() {
  return Object.assign(new Error('技能目录尚未完整读取'), { code: 'INCOMPLETE_SKILL_CATALOG' });
}

test('restoreRuntime reports a required organization interrupted by an exclusive save during retry', async t => {
  const { control, item } = await recoveryFixture(t);
  const gate = Promise.withResolvers(), saving = Promise.withResolvers();
  const check = t.mock.method(control, 'checkExecution', async () => {
    setImmediate(() => saving.resolve(control.capabilities.exclusive(() => gate.promise)));
    throw incompleteCatalog();
  });
  try {
    const failed = await control.restoreRuntime();
    assert.equal(control.saving, true);
    assert.equal(item.phase, 'stopped');
    assert.equal(failed[0].instanceId, 'research');
    assert.ok(failed[0].error);
  } finally {
    gate.resolve();
    await saving.promise;
    check.mock.restore();
  }
  assert.deepEqual(await control.restoreRuntime(), []);
  assert.equal(item.phase, 'running');
});

test('restoreRuntime waits for newly woken idle organizations and checks failures even after their actions finish', async t => {
  const { control } = await recoveryFixture(t, [child(), child({ id: 'other', name: '测试' }), child({ id: 'later', name: '复核' })]);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers(), later = Promise.withResolvers();
  t.after(() => { gate.resolve(); later.resolve(); });
  const check = control.checkExecution.bind(control);
  let wake;
  t.mock.method(control, 'checkExecution', async (node, ...args) => {
    if (node.id === 'research') wake = assert.rejects(control.autoWakeInstance('other'), /other failed/);
    if (node.id === 'other') {
      entered.resolve();
      await gate.promise;
      control.manager.instance('later').autoWakePromise = later.promise;
      throw new Error('other failed');
    }
    return check(node, ...args);
  });
  let returned = false;
  const restoring = control.restoreRuntime().finally(() => { returned = true; });
  await entered.promise;
  await t.waitFor(() => assert.equal(control.manager.instance('research').startup?.state, 'ready'), { timeout: 5000 });
  await new Promise(setImmediate);
  const early = returned;
  gate.resolve();
  await wake;
  await new Promise(setImmediate);
  const missedLater = returned;
  later.resolve();
  const failures = await restoring;
  assert.equal(early, false);
  assert.equal(missedLater, false);
  assert.deepEqual(failures.map(row => row.instanceId).sort(), ['later', 'other']);
  assert.match(failures.find(row => row.instanceId === 'other').error, /other failed/);
});

test('restoreRuntime includes a queued wake even when no child was initially required', async t => {
  const { control } = await recoveryFixture(t);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let wake, finished = false;
  t.mock.method(control, 'hasInFlightWork', () => false);
  t.mock.method(control.parentRepositories, 'repairMissingCaches', () => {
    queueMicrotask(() => { wake = assert.rejects(control.autoWakeInstance('research'), /queued wake failed/); });
  });
  t.mock.method(control, 'checkExecution', async () => {
    entered.resolve();
    await gate.promise;
    throw new Error('queued wake failed');
  });
  const restoring = control.restoreRuntime().finally(() => { finished = true; });
  await entered.promise;
  await new Promise(setImmediate);
  const early = finished;
  gate.resolve();
  const [failed] = await Promise.all([restoring, wake]);
  assert.equal(early, false);
  assert.equal(failed[0].instanceId, 'research');
  assert.match(failed[0].error, /queued wake failed/);
});

function expireDelegationWake(control) {
  const stale = new Error('stale caller');
  let current = true;
  const wake = control.autoWakeInstance('research', () => { if (!current) throw stale; });
  current = false;
  return assert.rejects(wake, error => error === stale);
}

test('restoreRuntime excludes a stale delegation wake of an idle organization', async t => {
  const { control, item } = await recoveryFixture(t);
  t.mock.method(control, 'hasInFlightWork', () => false);
  const start = t.mock.method(control.manager, 'start');
  const record = t.mock.method(control.manager, 'record');
  let wake;
  t.mock.method(control.parentRepositories, 'repairMissingCaches', () => { wake = expireDelegationWake(control); });
  const failures = await control.restoreRuntime();
  await wake;
  assert.deepEqual(failures, []);
  assert.equal(item.phase, 'stopped');
  assert.equal(item.error, undefined);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(record.mock.callCount(), 0);
});

test('restoreRuntime reports a failed child close when the delegation expires after initialization', async t => {
  const { control, item } = await recoveryFixture(t);
  const { manager } = control;
  t.mock.method(control, 'hasInFlightWork', () => false);
  const expired = Object.assign(new Error('stale caller'), { code: 'STALE_CALLER' });
  let current = true, delegation;
  t.mock.method(control.healthInspector, 'checkStartup', async () => {
    current = false;
    const call = item.peer.call.bind(item.peer);
    const rpc = t.mock.method(item.peer, 'call', async (method, ...args) => {
      if (method !== 'close') return call(method, ...args);
      rpc.mock.restore();
      throw new Error('close failed');
    });
    return { ok: true };
  });
  t.mock.method(control.parentRepositories, 'repairMissingCaches', () => {
    delegation = manager.ensureRunningForDelegation(manager.instance('root'), item, () => {
      if (!current) throw expired;
    }).catch(error => error);
  });
  control.executionHeld = true;
  const { verifyOrganizationRecovery } = await import('../dsh/index.mjs');
  const release = t.mock.method(control, 'releaseExecutionHold');
  await assert.rejects(verifyOrganizationRecovery(control), /Organization recovery failed: research .*close failed/);
  const failures = await release.mock.calls[0].result;
  const failure = await delegation;
  assert.equal(item.cleanupPending, true);
  assert.equal(item.child.connected, true);
  assert.deepEqual(failures.map(row => row.instanceId), ['research']);
  assert.match(failures[0].error, /close failed/);
  assert.notEqual(failure, expired);
  assert.equal(expired.message, 'stale caller');
  assert.equal(failure.code, expired.code);
  assert.match(failure.cause.message, /close failed/);
});

test('restoreRuntime checks pending cleanup even when a stale caller is the only wake error', async t => {
  const { control, item } = await recoveryFixture(t);
  t.mock.method(control, 'hasInFlightWork', () => false);
  t.mock.method(control, 'checkExecution', async () => { item.cleanupPending = true; });
  let wake;
  t.mock.method(control.parentRepositories, 'repairMissingCaches', () => { wake = expireDelegationWake(control); });
  const failures = await control.restoreRuntime();
  await wake;
  assert.deepEqual(failures.map(row => row.instanceId), ['research']);
});

test('restoreRuntime retries a required organization independently after a stale delegation wake', async t => {
  const { control, item } = await recoveryFixture(t, [child({ id: 'alpha', name: '测试' }), child()]);
  t.mock.method(control, 'hasInFlightWork', () => true);
  const start = control.manager.start.bind(control.manager);
  const starts = t.mock.method(control.manager, 'start', async (id, ...args) => {
    if (id === 'alpha') await expireDelegationWake(control);
    return start(id, ...args);
  });
  assert.deepEqual(await control.restoreRuntime(), []);
  assert.deepEqual(starts.mock.calls.map(call => call.arguments[0]), ['alpha', 'research']);
  assert.equal(item.phase, 'running');
  assert.equal(item.error, undefined);
});

test('restoreRuntime keeps a genuine wake failure when a later delegation expires', async t => {
  const { control } = await recoveryFixture(t);
  t.mock.method(control, 'hasInFlightWork', () => false);
  const check = t.mock.method(control, 'checkExecution', async () => {});
  check.mock.mockImplementationOnce(async () => { throw new Error('catalog unavailable'); });
  t.mock.method(control.parentRepositories, 'repairMissingCaches', async () => {
    await assert.rejects(control.autoWakeInstance('research'), /catalog unavailable/);
    await expireDelegationWake(control);
  });
  const failures = await control.restoreRuntime();
  await control.parentRepositoryRecovery;
  assert.deepEqual(failures.map(row => row.instanceId), ['research']);
  assert.match(failures[0].error, /catalog unavailable/);
});

test('restoreRuntime retries held root checks on the same read-only owner without opening management', async t => {
  const { control } = await recoveryFixture(t);
  await control.manager.stop('root');
  control.executionHeld = true;
  const validate = t.mock.method(control, 'validateExecution', async (node, execution) => {
    assert.equal(node.id, 'root');
    assert.equal(execution.directory, node.workspace);
    if (validate.mock.callCount() === 0) throw incompleteCatalog();
  });
  const management = t.mock.method(control.manager, 'management', () => assert.fail('unexpected owner'));
  const start = t.mock.method(control.manager, 'start', async (id, options) => {
    assert.equal(id, 'root');
    assert.equal(options.executionHeld, true);
    await options.verifyExecution({ directory: control.nodes.find(node => node.id === 'root').workspace });
  });
  await control.restoreRuntime();
  assert.equal(start.mock.callCount(), 1);
  assert.equal(validate.mock.callCount(), 2);
  assert.equal(management.mock.callCount(), 0);
});

test('restoreRuntime and standalone wake share the final retry result with every caller', async t => {
  const { control, item } = await recoveryFixture(t);
  const check = control.checkExecution.bind(control);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let attempts = 0;
  t.mock.method(control, 'checkExecution', async (node, purpose) => {
    assert.equal(purpose, 'recovery');
    if (++attempts === 1) {
      entered.resolve();
      await release.promise;
      throw incompleteCatalog();
    }
    return check(node, purpose);
  });
  const restoring = control.restoreRuntime();
  await entered.promise;
  const first = control.autoWakeInstance('research');
  release.resolve();
  const retry = new Promise(setImmediate).then(() => control.autoWakeInstance('research'));
  const [failures] = await Promise.all([restoring, first, retry]);
  assert.equal(attempts, 2);
  assert.deepEqual(failures, []);
  assert.equal(item.phase, 'running');
  await control.manager.stop('research');
  control.manager.saveChildIntent(item, false);
  attempts = 0;
  await control.autoWakeInstance('research');
  assert.equal(attempts, 2);
  assert.equal(item.phase, 'running');
});

test('restoreRuntime retries root preflight and records failed children even when root fails', async t => {
  const control = new SystemControl({}, options({ autoWakeChildren: true }));
  t.after(() => control.close());
  await setup(control);
  control.saveRootIntent(true, true);
  t.mock.method(console, 'error', () => {});
  t.mock.method(control, 'hasInFlightWork', id => id === 'research');
  let attempts = 0;
  t.mock.method(control, 'checkExecution', async (node, purpose) => {
    assert.equal(purpose, 'recovery');
    if (node.id !== 'root') throw new Error('child could not start');
    if (++attempts < 3) throw incompleteCatalog();
    if (attempts === 3) throw new Error('root could not start');
  });
  await assert.rejects(control.restoreRuntime(), /root could not start/);
  assert.equal(attempts, 3);
  assert.match(control.manager.instance('research').error, /child could not start/);
  await control.restoreRuntime();
  assert.equal(control.manager.instance('root').phase, 'running');
});

test('restoreRuntime reports a running organization’s blocked reason instead of an earlier incomplete catalog', async t => {
  const { control, item } = await recoveryFixture(t);
  t.mock.method(control, 'checkExecution', async () => {
    await control.manager.start('research');
    item.startup.state = 'blocked';
    item.error = 'runtime blocked';
    throw incompleteCatalog();
  });
  assert.deepEqual(await control.restoreRuntime(), [{ instanceId: 'research', error: 'runtime blocked' }]);
});

test('restoreRuntime retries transient preflight failures and preserves the first incomplete inspection after success', async t => {
  let incomplete = 0;
  const { control, item, events } = await recoveryFixture(t, [child({ workerSkills: ['review'] })], {
    capabilityCatalog: async () => ({
      tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills: [{ name: 'review' }],
      complete: incomplete-- <= 0, inspection: { attempts: 3, timedOut: false, aborted: false },
    }),
  });
  incomplete = 2;
  const failures = await control.restoreRuntime();
  assert.equal(item.phase, 'running');
  assert.equal(item.error, undefined);
  assert.deepEqual(failures, []);
  assert.equal(incomplete, -1);
  const [first] = events();
  assert.equal(first.instanceId, 'research');
  assert.equal(first.trigger, 'restoreRuntime');
  assert.equal(first.step, 'checkExecution');
  assert.equal(first.attempt, 1);
  assert.equal(first.code, 'INCOMPLETE_SKILL_CATALOG');
  assert.deepEqual(first.catalog, { attempts: 3, complete: false, timedOut: false, aborted: false });
});

test('restoreRuntime retries an actual management transition but bounds persistent preflight failures', async t => {
  const { control, item, events } = await recoveryFixture(t);
  writeFileSync(join(item.config.stateDir, 'orchestrator.sqlite'), 'managed by test');
  const read = t.mock.method(control.manager, 'management', async () => { throw new Error('Instance changed while managing configuration'); });
  const failures = await control.restoreRuntime();
  assert.equal(read.mock.callCount(), 3);
  assert.equal(failures[0].instanceId, 'research');
  assert.match(failures[0].error, /任务引擎设置/);
  assert.equal(item.phase, 'stopped');
  assert.equal(events()[0].message, 'Instance changed while managing configuration');
});

test('restoreRuntime never retries or exposes a timed-out inspection', async t => {
  const { control, item, events, stderr } = await recoveryFixture(t);
  const check = t.mock.method(control, 'checkExecution', async () => {
    throw Object.assign(new Error('Timeout token=private-value Cookie: a=private-cookie; b=hidden'), {
      code: 'ETIMEDOUT', catalog: { complete: null, attempts: 1, timedOut: true, aborted: true, secret: 'private-field' },
    });
  });
  const failures = await control.restoreRuntime();
  assert.equal(check.mock.callCount(), 1);
  assert.equal(failures[0].instanceId, 'research');
  assert.equal(events()[0].code, 'ETIMEDOUT');
  assert.equal(events()[0].catalog.timedOut, true);
  assert.match(JSON.stringify(stderr.mock.calls[0].arguments), /Timeout/);
  assert.doesNotMatch(JSON.stringify([stderr.mock.calls[0].arguments, events(), item.error, failures]), /private-|hidden/);
});

test('restoreRuntime reuses a completed wake timeout until a new recovery round', async t => {
  const { control, item, events } = await recoveryFixture(t, [child({ id: 'alpha', name: '测试' }), child()]);
  t.mock.method(control, 'hasInFlightWork', () => true);
  const workspace = control.nodes.find(node => node.id === 'research').workspace;
  let inspections = 0;
  control.capabilityCatalog = async (_, target) => {
    if (target === workspace && ++inspections === 1) throw Object.assign(new Error('inspection timed out'), { code: 'ETIMEDOUT' });
    return { complete: true, tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills: [] };
  };
  const start = control.manager.start.bind(control.manager);
  const starts = t.mock.method(control.manager, 'start', async (id, ...args) => {
    if (id === 'alpha') await assert.rejects(control.autoWakeInstance('research'), { code: 'ETIMEDOUT' });
    return start(id, ...args);
  });
  const failures = await control.restoreRuntime();
  assert.equal(inspections, 1);
  assert.deepEqual(starts.mock.calls.map(call => call.arguments[0]), ['alpha']);
  assert.deepEqual(failures.map(row => row.instanceId), ['research']);
  assert.match(failures[0].error, /inspection timed out/);
  assert.equal(item.phase, 'stopped');
  assert.equal(events()[0].code, 'ETIMEDOUT');

  assert.deepEqual(await control.restoreRuntime(), []);
  assert.equal(inspections, 2);
  assert.equal(item.phase, 'running');
});

test('restoreRuntime accepts a new independent wake after exhausting a same-round retry', async t => {
  const { control, item } = await recoveryFixture(t, [child({ id: 'alpha', name: '测试' }), child()]);
  t.mock.method(control, 'hasInFlightWork', () => true);
  let attempts = 0;
  const check = control.checkExecution.bind(control);
  t.mock.method(control, 'checkExecution', async (node, ...args) => {
    if (node.id === 'research' && ++attempts <= 3) throw incompleteCatalog();
    if (node.id === 'alpha') {
      await assert.rejects(control.autoWakeInstance('research'), { code: 'INCOMPLETE_SKILL_CATALOG' });
      await control.autoWakeInstance('research');
    }
    return check(node, ...args);
  });
  assert.deepEqual(await control.restoreRuntime(), []);
  assert.equal(attempts, 4);
  assert.equal(item.phase, 'running');
});

test('an unavailable lifecycle log does not replace the first automatic wake failure', async t => {
  const { control, stderr } = await recoveryFixture(t);
  const cause = new Error('Credentials unavailable token=private-value');
  t.mock.method(control, 'checkExecution', async () => { throw cause; });
  const write = t.mock.method(control.manager, 'event', () => { throw new Error('ENOSPC token=private-log'); });
  try {
    await assert.rejects(control.autoWakeInstance('research'), error => error === cause);
    const messages = JSON.stringify(stderr.mock.calls.map(call => call.arguments));
    assert.match(messages, /autoWakeInstance/);
    assert.match(messages, /Credentials unavailable/);
    assert.match(messages, /ENOSPC/);
    assert.doesNotMatch(messages, /private-/);
  } finally { write.mock.restore(); }
});

test('restoreRuntime waits for a later wake of an earlier required child before reporting its final state', async t => {
  const { control, item, events } = await recoveryFixture(t, [child({ parent: 'parent' }), child({ name: '管理', id: 'parent' })]);
  const gate = Promise.withResolvers(), parentReady = Promise.withResolvers();
  t.after(() => gate.resolve());
  const check = control.checkExecution.bind(control);
  let wake, attempts = 0;
  t.mock.method(control, 'checkExecution', async (node, ...args) => {
    if (node.id === 'research') {
      if (++attempts === 1) throw new Error('first failure');
      await gate.promise;
    }
    if (node.id === 'parent') wake = control.autoWakeInstance('research');
    return check(node, ...args);
  });
  const start = control.manager.start.bind(control.manager);
  t.mock.method(control.manager, 'start', async (id, ...args) => {
    const status = await start(id, ...args);
    if (id === 'parent') parentReady.resolve();
    return status;
  });
  let returned = false;
  const restoring = control.restoreRuntime().finally(() => { returned = true; });
  await parentReady.promise;
  await new Promise(resolve => setImmediate(resolve));
  const early = returned;
  gate.resolve();
  const [failures] = await Promise.all([restoring, wake]);
  assert.equal(early, false);
  assert.deepEqual(failures, []);
  assert.equal(item.phase, 'running');
  assert.equal(item.error, undefined);
  assert.equal(events()[0].message, 'first failure');
});

test('restoreRuntime rejects a required child left stopped without an error but respects a later explicit stop', async t => {
  const { control, item } = await recoveryFixture(t);
  t.mock.method(control.manager, 'start', async () => {});
  const failures = await control.restoreRuntime();
  assert.equal(failures[0].instanceId, 'research');
  assert.ok(failures[0].error);
  item.explicitlyStopped = true;
  assert.deepEqual(await control.restoreRuntime(), []);
});

test('restoreRuntime reports a required running child that still has an error, even if unchanged', async t => {
  const { control, item } = await recoveryFixture(t);
  await control.manager.start('research');
  item.error = 'worker not ready';
  assert.deepEqual(await control.restoreRuntime(), [{ instanceId: 'research', error: 'worker not ready' }]);
});

test('restoreRuntime serializes with concurrent autoWakeInstance on the same child organization', async t => {
  const control = new SystemControl({}, options()), manager = control.manager;
  t.after(() => control.close());
  const saved = await setup(control);
  await control.action('root', 'start', saved.revision);
  control.rootIntent = { ...control.rootIntent, desiredRunning: true, confirmed: true };
  control.autoWakeChildren = true;
  t.mock.method(control, 'hasInFlightWork', id => id === 'research');
  const origCheck = control.checkExecution.bind(control);
  let checkEntered = Promise.withResolvers(), checkGate = Promise.withResolvers(), checkCount = 0;
  t.mock.method(control, 'checkExecution', async (node, ...rest) => {
    if (node?.id === 'research') {
      checkCount++;
      checkEntered.resolve();
      await checkGate.promise;
    }
    return origCheck(node, ...rest);
  });
  let childStarts = 0;
  const origStart = manager.start.bind(manager);
  t.mock.method(manager, 'start', (id, ...rest) => {
    if (id === 'research') childStarts++;
    return origStart(id, ...rest);
  });

  // Case 1: restoreRuntime enters checkExecution first; concurrent autoWakeInstance joins the same operation.
  const restoring = control.restoreRuntime();
  await checkEntered.promise;
  const waking = control.autoWakeInstance('research');
  checkGate.resolve();
  await Promise.all([restoring, waking]);
  const child = manager.instance('research');
  assert.equal(childStarts, 1);
  assert.equal(checkCount, 1);
  assert.equal(child.phase, 'running');
  assert.equal(child.error, undefined);

  // Case 2: autoWakeInstance enters checkExecution first; concurrent restoreRuntime joins without racing.
  await manager.stop('research');
  child.explicitlyStopped = false;
  checkEntered = Promise.withResolvers();
  checkGate = Promise.withResolvers();
  checkCount = 0;
  childStarts = 0;
  const wakeFirst = control.autoWakeInstance('research');
  await checkEntered.promise;
  const restoreSecond = control.restoreRuntime();
  checkGate.resolve();
  await Promise.all([wakeFirst, restoreSecond]);
  assert.equal(childStarts, 1);
  assert.equal(checkCount, 1);
  assert.equal(child.phase, 'running');
  assert.equal(child.error, undefined);
});

test('restoreRuntime handles caller-check aborts, action cleanup, explicitlyStopped/saving flips, and delegation wake', async t => {
  // 1. Caller check rejects while restoreRuntime joins an in-flight autoWakeInstance: caller rejects, child still starts cleanly.
  {
    const control = new SystemControl({}, options()), manager = control.manager;
    t.after(() => control.close());
    const saved = await setup(control);
    await control.action('root', 'start', saved.revision);
    control.rootIntent = { ...control.rootIntent, desiredRunning: true, confirmed: true };
    control.autoWakeChildren = true;
    t.mock.method(control, 'hasInFlightWork', id => id === 'research');
    const child = manager.instance('research');
    const origCheck = control.checkExecution.bind(control);
    let checkEntered = Promise.withResolvers(), checkGate = Promise.withResolvers();
    t.mock.method(control, 'checkExecution', async (node, ...rest) => {
      if (node?.id === 'research') {
        checkEntered.resolve();
        await checkGate.promise;
      }
      return origCheck(node, ...rest);
    });
    const callerErr = new Error('caller generation changed');
    let callerInvalid = false;
    const wake = control.autoWakeInstance('research', () => {
      if (callerInvalid) throw callerErr;
    });
    await checkEntered.promise;
    const restoring = control.restoreRuntime();
    callerInvalid = true;
    checkGate.resolve();
    await assert.rejects(wake, err => err === callerErr);
    await restoring;
    assert.equal(child.phase, 'running');
    assert.equal(child.error, undefined);
    assert.equal(control.actions.has('research'), false);
  }

  // 2. If an in-flight autoWake rejects strictly with callerCheckError before restoreRuntime marks independent, restoreRuntime retries cleanly without recording an error.
  {
    const control = new SystemControl({}, options()), manager = control.manager;
    t.after(() => control.close());
    const saved = await setup(control);
    await control.action('root', 'start', saved.revision);
    control.rootIntent = { ...control.rootIntent, desiredRunning: true, confirmed: true };
    control.autoWakeChildren = true;
    t.mock.method(control, 'hasInFlightWork', id => id === 'research');
    const child = manager.instance('research');
    const callerErr = new Error('stale parent ticket');
    const op = { action: 'start', autoWake: true, callerCheckError: callerErr, promise: null };
    op.promise = (async () => {
      await Promise.resolve();
      if (control.actions.get('research') === op) control.actions.delete('research');
      throw callerErr;
    })();
    op.promise.catch(() => {});
    control.actions.set('research', op);
    await control.restoreRuntime();
    assert.equal(child.phase, 'running');
    assert.equal(child.error, undefined);
    assert.equal(control.actions.has('research'), false);
  }

  // 3. Failed checkExecution/start clears control.actions on error and records error when still recoverable.
  {
    const control = new SystemControl({}, options()), manager = control.manager;
    t.after(() => control.close());
    const saved = await setup(control);
    await control.action('root', 'start', saved.revision);
    control.rootIntent = { ...control.rootIntent, desiredRunning: true, confirmed: true };
    control.autoWakeChildren = true;
    t.mock.method(control, 'hasInFlightWork', id => id === 'research');
    const origCheck = control.checkExecution.bind(control);
    t.mock.method(control, 'checkExecution', async (node, ...rest) => {
      if (node?.id === 'research') throw new Error('bad child model');
      return origCheck(node, ...rest);
    });
    await control.restoreRuntime();
    const child = manager.instance('research');
    assert.equal(child.phase, 'stopped');
    assert.match(child.error, /bad child model/);
    assert.equal(control.actions.has('research'), false);
  }

  // 4. explicitlyStopped flipping mid-checkExecution aborts cleanly without error, and saving = true prevents restoreRuntime start.
  {
    const control = new SystemControl({}, options()), manager = control.manager;
    t.after(() => control.close());
    const saved = await setup(control);
    await control.action('root', 'start', saved.revision);
    control.rootIntent = { ...control.rootIntent, desiredRunning: true, confirmed: true };
    control.autoWakeChildren = true;
    t.mock.method(control, 'hasInFlightWork', id => id === 'research');
    const child = manager.instance('research');
    const origCheck = control.checkExecution.bind(control);
    t.mock.method(control, 'checkExecution', async (node, ...rest) => {
      if (node?.id === 'research') child.explicitlyStopped = true;
      return origCheck(node, ...rest);
    });
    await control.restoreRuntime();
    assert.equal(child.phase, 'stopped');
    assert.equal(child.error, undefined);
    assert.equal(control.actions.has('research'), false);

    child.explicitlyStopped = false;
    control.saving = true;
    await control.restoreRuntime();
    assert.equal(child.phase, 'stopped');
    assert.equal(child.error, undefined);
    control.saving = false;
  }

  // 5. Concurrent manager.ensureRunningForDelegation() during restoreRuntime checkExecution joins via canAutoWakeTarget + wakeTarget.
  {
    const control = new SystemControl({}, options()), manager = control.manager;
    t.after(() => control.close());
    const saved = await setup(control);
    await control.action('root', 'start', saved.revision);
    control.rootIntent = { ...control.rootIntent, desiredRunning: true, confirmed: true };
    control.autoWakeChildren = true;
    t.mock.method(control, 'hasInFlightWork', id => id === 'research');
    const root = manager.instance('root'), child = manager.instance('research');
    let checkEntered = Promise.withResolvers(), checkGate = Promise.withResolvers();
    const origCheck = control.checkExecution.bind(control);
    let checkCalls = 0, childStarts = 0;
    t.mock.method(control, 'checkExecution', async (node, ...rest) => {
      if (node?.id === 'research') {
        checkCalls++;
        checkEntered.resolve();
        await checkGate.promise;
      }
      return origCheck(node, ...rest);
    });
    const origStart = manager.start.bind(manager);
    t.mock.method(manager, 'start', (id, ...rest) => {
      if (id === 'research') childStarts++;
      return origStart(id, ...rest);
    });
    const restoring = control.restoreRuntime();
    await checkEntered.promise;
    assert.equal(manager.canAutoWakeTarget('research'), true);
    const delegating = manager.ensureRunningForDelegation(root, child, () => {});
    checkGate.resolve();
    await Promise.all([restoring, delegating]);
    assert.equal(childStarts, 1);
    assert.equal(checkCalls, 1);
    assert.equal(child.phase, 'running');
    assert.equal(control.actions.has('research'), false);
  }
});
