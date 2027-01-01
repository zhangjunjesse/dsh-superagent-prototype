import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../lib/process-runtime.js';
import { HealthInspector, checkSave, inspectSaveHealth, checkStartup, inspectStartupHealth,
  checkDispatch, inspectDispatchHealth } from './process-runtime/health-inspector.mjs';
import { ensureWorkspaceBoundary, WORKSPACE_MARKER } from './process-runtime/workspace-boundary.mjs';
import { ensureBareHub, gitRun } from './workspace-hub/bare-hub.mjs';
import { SharedTaskStore } from './workspace-hub/shared-task-store.mjs';
import { WarmSlotPool } from './workspace-hub/warm-slot-pool.mjs';
import { RepoRegistry } from './workspace-hub/repo-registry.mjs';

const modelCatalog = { groups: [{ id: 'local', models: [{ id: 'brain' }, { id: 'choose' },
  { id: 'execute', reasoning: { efforts: [{ id: 'high' }] } }] }] };
const ref = model => ({ provider: 'local', model });
const node = (id = 'root', parent = null) => ({ id, parent, name: id, model: ref('brain'),
  roleModels: { router: ref('choose'), worker: { ...ref('execute'), reasoningEffort: 'high' } },
  workerTools: ['read','edit'], roleSkill: 'sj-developer' });
const failures = result => result.issues.map(issue => issue.code);
const temporary = t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sj-health-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
function registryFixture(t) {
  const db = new DatabaseSync(join(temporary(t), 'registry.sqlite'));
  t.after(() => db.close());
  const registry = new RepoRegistry(db);
  registry.upsertProjectRepository({ projectId: 'project', repoId: 'web', alias: 'web', slug: 'example/test' });
  registry.setOrgRepoPolicy({ orgId: 'root', projectId: 'project', repoAccessRole: 'branch-write', boundRepoIds: ['web'] });
  return registry;
}

test('save checks exact catalog provider, role, model and reasoning choices, including actual executor settings', async () => {
  assert.equal(checkSave, inspectSaveHealth);
  const inspector = new HealthInspector({ modelCatalog, validateModel: async () => true });
  const nodes = [node(), node('dev', 'root')];
  assert.equal((await inspector.checkSave({ nodes })).ok, true);
  nodes[0].model.model = 'gpt-6.4';
  nodes[1].roleModels.router.provider = 'other';
  nodes[1].roleModels.worker.reasoningEffort = 'gone';
  const result = await inspector.inspectSaveHealth({ nodes });
  assert.deepEqual(result.issues.map(i => [i.orgId, i.role]),
    [['root','jarvis'],['dev','router'],['dev','worker']]);
  assert.match(result.message, /gpt-6\.4/);
  const stale = await checkSave({ modelCatalog, nodes: [{ ...node(), execution: { workerModel: ref('removed') } }] });
  assert.deepEqual(failures(stale), ['model-reference']);
  const problem = await checkSave({ nodes: [node()], modelCatalog() { throw Error('private service details'); } });
  assert.deepEqual(failures(problem), ['model-catalog']);
  assert.doesNotMatch(JSON.stringify(problem), /private service details/);
});

test('metadata-only changes never load catalogs or unrelated repositories and do not revalidate a stale model', async () => {
  let calls = 0;
  const unavailable = () => { calls++; throw Error('unavailable'); };
  const inspector = new HealthInspector({ modelCatalog: unavailable, capabilityCatalog: unavailable,
    repoRegistry: { listProjectRepositories: unavailable } });
  const previousNodes = [node(), { ...node('dev', 'root'), model: ref('stale'),
    repoPolicy: { projectId: 'project', repoAccessRole: 'branch-write' } }];
  const nodes = structuredClone(previousNodes);
  nodes[1].name = '产品开发';
  assert.equal((await inspector.checkSave({ previousNodes, nodes })).ok, true);
  assert.equal(calls, 0);
  nodes[1].roleModels.router = ref('new');
  assert.deepEqual(failures(await inspector.checkSave({ previousNodes, nodes })), ['model-catalog']);
  assert.equal(calls, 1);
  await assert.rejects(inspector.checkSave({ nodes, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('rejects missing parents, cycles, inconsistent child declarations and incomplete role tools', async () => {
  for (const nodes of [[node('dev','root')], [node(), node('dev','absent')], [node(),node('dev','qa'),node('qa','dev')],
    [node(),node('dev','root'),node('dev','root')], [{ ...node(), children: [] },node('dev','root')]]) {
    assert.deepEqual(failures(await checkSave({ nodes, modelCatalog })), ['topology']);
  }
  for (const workerTools of [[], ['read'], ['read','unsupported']]) {
    const result = await checkSave({ nodes: [{ ...node(), workerTools }], modelCatalog,
      requiredWorkerTools: n => n.roleSkill === 'sj-developer' ? ['read','edit'] : ['read'] });
    assert.deepEqual(failures(result), ['worker-tools']);
  }
  const unavailable = await checkSave({ nodes: [node()], modelCatalog, capabilityCatalog: () => ({
    tools: [{ name: 'read', available: true }, { name: 'edit', available: false }],
  }) });
  assert.deepEqual(failures(unavailable), ['worker-tools']);
});

test('proposed repository scope must fit the parent, project and branch constraints without changing saved policy', async t => {
  const registry = registryFixture(t);
  const inspect = repoPolicy => checkSave({ repoRegistry: registry, nodes: [node(), { ...node('dev', 'root'), repoPolicy }], modelCatalog });
  const policy = { orgId: 'dev', projectId: 'project', repoAccessRole: 'read-verify', boundRepoIds: ['web'] };
  assert.equal((await inspect(policy)).ok, true);
  for (const overrides of [{ repoAccessRole: 'release-merge' }, { boundRepoIds: ['unknown'] },
    { orgId: 'root' }, { projectId: 'other' }, { headBranch: 'main..other' }, { allowPush: 'yes' }]) {
    assert.deepEqual(failures(await inspect({ ...policy, ...overrides })), ['repo-policy']);
  }
  assert.equal(registry.getOrgRepoPolicy('dev','project'), null);
});

function startupFixture(t) {
  const root = temporary(t), workspace = join(root, 'work'), stateDir = join(root, 'state');
  mkdirSync(workspace);
  ensureWorkspaceBoundary(workspace);
  const file = join(stateDir, 'orchestrator.sqlite');
  new Store(file).close();
  const config = { ...node(), workspace, stateDir };
  const options = { node: config, modelCatalog, probeModel: async () => true };
  return { root, workspace, stateDir, file, options };
}

test('startup validates a real WAL Store, bare repository, commit and slot pool, without creating checkouts or repairing damage', async t => {
  assert.equal(checkStartup, inspectStartupHealth);
  const { root, options, stateDir } = startupFixture(t);
  const store = new SharedTaskStore({ dataRoot: join(root,'data'), tmutil: false });
  const pool = new WarmSlotPool({ store, maxSlots: 2 });
  t.after(() => { pool.close(); store.close(); });
  const hub = await ensureBareHub(store.dataRoot, 'web');
  const tree = (await gitRun(hub, ['mktree'], { input: '' })).trim();
  const commitSha = (await gitRun(hub, ['-c','user.name=Test','-c','user.email=test@example.com','commit-tree',tree,'-m','base'])).trim();
  const inspector = new HealthInspector({ ...options, warmSlotPool: pool, workspaceHub: store });
  const repositories = [{ repoId: 'web', commitSha }];
  const before = readdirSync(stateDir);
  const result = await inspector.inspectStartupHealth({ repositories });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(readdirSync(stateDir), before);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM slot_leases').get().n, 0);
  const missing = await inspector.checkStartup({ repositories: [{ repoId: 'web', commitSha: '0'.repeat(40) }] });
  assert.deepEqual(failures(missing), ['bare-hub']);
  const path = join(store.dataRoot, 'pool', 'web', 'slot-0');
  store.db.prepare(`INSERT INTO slot_leases(slotId,projectKey,slotIndex,slotPath,status,lastUsedAt)
    VALUES ('web:0','web',0,?,'recovery-required',0)`).run(path);
  assert.deepEqual(failures(await inspector.checkStartup({ repositories })), ['warm-slot-pool']);
  writeFileSync(join(hub,'objects','info','alternates'), join(root,'elsewhere'));
  assert.deepEqual(failures(await inspector.checkStartup({ repositories })), ['bare-hub','warm-slot-pool']);
  // Content work does not need this repo.
  assert.deepEqual((await inspector.checkStartup({ repositories: [] })).issues, []);
});

test('startup rejects unsafe markers, bad schema, damaged skill references and unreachable providers', async t => {
  const { root, options, stateDir, file, workspace } = startupFixture(t);
  const roleSkillsDir = join(root, 'skills'), dir = join(roleSkillsDir, 'sj-developer');
  mkdirSync(dir, { recursive: true });
  copyFileSync('skills/sj-roles/sj-developer/SKILL.md', join(dir, 'SKILL.md'));
  const marker = join(workspace, WORKSPACE_MARKER);
  rmSync(marker);
  symlinkSync(file, marker);
  const db = new DatabaseSync(file);
  db.prepare("UPDATE kv SET value='999' WHERE key='schema'").run();
  db.close();
  const result = await checkStartup({ ...options, roleSkillsDir, probeModel(_model, { role }) { return role !== 'worker'; } });
  assert.deepEqual(failures(result), ['workspace','sqlite','role-skills','model-reachable']);
  assert.equal(result.issues.at(-1).role, 'worker');
  assert.doesNotMatch(result.message, /准入|回执|卡点|版次|护栏|收口|DSH|Session/);
  assert.equal(readdirSync(stateDir).includes('orchestrator.sqlite-wal'), false);
});

test('startup refuses unreadable WAL changes and never treats a configured model as a successful connection', async t => {
  const { options, file } = startupFixture(t);
  const live = new Store(file);
  try {
    live.set('latest-save', 2);
    assert.deepEqual(failures(await checkStartup(options)), []);
    const missing = await checkStartup({ ...options, probeModel: undefined });
    assert.deepEqual(failures(missing), Array(3).fill('model-reachable'));
  } finally { live.close(); }
  writeFileSync(file + '-wal', 'incomplete WAL');
  writeFileSync(file + '-shm', 'incomplete SHM');
  assert.deepEqual(failures(await checkStartup(options)), ['sqlite']);
});

test('dispatch checks the actual running generation, direct parent grant, task scope and live policy', async t => {
  assert.equal(checkDispatch, inspectDispatchHealth);
  const repoRegistry = registryFixture(t);
  const nodes = [node(),node('dev','root')];
  const source = { config: { instanceId: 'root', workerTools: ['read','edit'],
    delegationTargets: [{ instanceId: 'dev', tools: ['read','edit'] }] } };
  const target = { phase: 'running', peer: { closed: false }, startup: { generation: 3, state: 'ready' }, generation: 3,
    config: { instanceId: 'dev', allowedParents: ['root'], workerTools: ['read','edit'] } };
  const request = { operation: 'submit', targetInstanceId: 'dev', path: ['root'], tools: ['read','edit'] };
  const inspector = new HealthInspector({ source, target, request, repoRegistry, nodes });
  assert.equal((await inspector.inspectDispatchHealth()).ok, true);
  assert.deepEqual(failures(await inspector.checkDispatch({ target: { ...target, phase: 'stopped' } })), ['target-ready']);
  assert.deepEqual(failures(await inspector.checkDispatch({ target: { ...target, generation: 4 } })), ['target-ready']);
  assert.deepEqual(failures(await inspector.checkDispatch({ request: { ...request, tools: ['read','bash'] } })), ['capabilities']);
  assert.deepEqual(failures(await inspector.checkDispatch({ request: { ...request, path: ['unknown'] } })), ['direct-child']);
  const current = { executionEpoch: 1, capabilityRevision: 2, topologyRevision: 3, repoGrantRevision: 4 };
  const grant = { orgId: 'dev', workRef: 'work', repoId: 'web', projectId: 'project', action: 'git_push', branch: 'sj/work',
    userOriginGrant: 'branch-write', workBirthGrant: 'branch-write', current, activeOperationPermit: { ...current, notPausedOrStopped: true } };
  const dispatch = (scope = grant) => inspector.checkDispatch({ workRef: 'work', requiresRepository: true, repoRequests: [scope] });
  assert.equal((await dispatch()).ok, true);
  const readOnly = { ...request, tools: ['read'] };
  assert.deepEqual(failures(await inspector.checkDispatch({ request: readOnly, repoRequests: [grant] })), ['repo-grant']);
  assert.equal((await inspector.checkDispatch({ request: readOnly, repoRequests: [{ ...grant, action: 'read' }] })).ok, true);
  for (const overrides of [{ orgId: 'root' }, { branch: 'main' }, { workRef: 'wrong' }, { repoId: 'other' },
    { workBirthGrant: 'read-verify' }, { current: { ...current, executionEpoch: 2 } }, { required: true }, { accessMode: 'read-only' }]) {
    assert.deepEqual(failures(await dispatch({ ...grant, ...overrides })), ['repo-grant']);
  }
  repoRegistry.setOrgRepoPolicy({ projectId: 'project', orgId: 'dev', repoAccessRole: 'none' });
  assert.deepEqual(failures(await dispatch()), ['repo-grant']);
  assert.deepEqual(failures(await inspector.checkDispatch({ requiresRepository: true })), ['repo-grant']);
});

async function checkSkillStages(options, expected = []) {
  const { node: config, ...deps } = options;
  const saved = await checkSave({ ...deps, nodes: [config] });
  const started = await checkStartup(options);
  for (const result of [saved, started]) {
    assert.deepEqual(failures(result), expected, result.stage + ' ' + result.message);
    assert.equal(result.checks.filter(row => row.code === 'role-skills').length, 1);
    if (expected.length) assert.match(result.message, /岗位技能.*请检查/);
  }
}

test('save and startup resolve the requirements role, all previous names and the original paths even with a filtered list', async t => {
  const { options } = startupFixture(t);
  for (const [legacy, name] of [
    ['sj-group-intake', 'sj-coordinator'], ['sj-rd-management', 'sj-coordinator'],
    ['sj-development', 'sj-developer'], ['sj-independent-test', 'sj-qa-verifier'],
    ['sj-quality-review', 'sj-quality-reviewer'], ['sj-release', 'sj-release-ops'],
    ['sj-ops', 'sj-release-ops'], ['sj-requirements', 'sj-requirements'],
  ]) {
    const path = '.dsh/skills/' + legacy + '/SKILL.md';
    await checkSkillStages({ ...options, node: { ...options.node, roleSkill: legacy } });
    await checkSkillStages({ ...options, roleSkills: [], node: { ...options.node, roleSkill: undefined,
      workerSkills: [path, './.agents/skills/' + legacy, 'old\\' + name + '\\SKILL.md'] } });
    await checkSkillStages({ ...options, roleSkills: [legacy, name], node: { ...options.node, roleSkill: name,
      workerSkills: [legacy, name, path] } });
  }
});

test('a local role overrides the package, broken files block both stages and missing legacy files use the package again', async t => {
  const { options, workspace } = startupFixture(t);
  const name = 'sj-requirements', relative = '.dsh/skills/' + name + '/SKILL.md';
  const directory = join(workspace, '.dsh', 'skills', name), card = join(workspace, relative);
  const settings = { ...options, node: { ...options.node, roleSkill: name, workerSkills: [relative] } };
  mkdirSync(join(directory, 'references'), { recursive: true });
  writeFileSync(card, '# 本部门的需求说明');
  await checkSkillStages(settings);
  writeFileSync(card, '---\nname: sj-requirements\ndescription: 需求\n---\n\n[资料](references/local.md)');
  await checkSkillStages(settings, ['role-skills']);
  writeFileSync(join(directory, 'references', 'local.md'), '核对原始需求');
  await checkSkillStages(settings);
  writeFileSync(card, '  ');
  await checkSkillStages(settings, ['role-skills']);
  rmSync(card);
  await checkSkillStages(settings);
  symlinkSync(join(directory, 'references', 'local.md'), card);
  await checkSkillStages(settings, ['role-skills']);
});

test('valid local legacy and custom skills work without an installed counterpart and cannot hide a broken selection', async t => {
  const { options, workspace, root } = startupFixture(t);
  const roleSkillsDir = join(root, 'empty-roles');
  mkdirSync(roleSkillsDir);
  for (const name of ['sj-development', 'team-analysis']) {
    const directory = join(workspace, '.agents', 'skills', name);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'SKILL.md');
    writeFileSync(file, '# 部门自己的说明');
    const input = { ...options, roleSkillsDir, node: { ...options.node, roleSkill: name } };
    await checkSkillStages(input);
    writeFileSync(file, '---\nname: wrong\ndescription: 需求\n---\n\n内容');
    await checkSkillStages(input, ['role-skills']);
    rmSync(file);
    await checkSkillStages(input, ['role-skills']);
  }
});

test('save and startup check actual reference files for the requirements role and reject unsafe local paths', async t => {
  const { root, options, workspace } = startupFixture(t);
  const roleSkillsDir = join(root, 'roles'), name = 'sj-requirements';
  const directory = join(roleSkillsDir, name);
  mkdirSync(join(directory, 'references'), { recursive: true });
  const input = { ...options, roleSkillsDir, node: { ...options.node, roleSkill: name } };
  const reference = 'references/requirements-analysis.md';
  copyFileSync('skills/sj-roles/' + name + '/SKILL.md', join(directory, 'SKILL.md'));
  await checkSkillStages(input, ['role-skills']);
  copyFileSync('skills/sj-roles/' + name + '/' + reference, join(directory, reference));
  await checkSkillStages(input);
  writeFileSync(join(directory, reference), '\n');
  await checkSkillStages(input, ['role-skills']);
  symlinkSync(join(root, 'missing'), join(workspace, 'old'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const roleSkill of ['old/sj-development/SKILL.md', '../sj-ops', '/skills/sj-developer', 'C:\\sj-ops'])
    await checkSkillStages({ ...options, node: { ...options.node, roleSkill } }, ['role-skills']);
});

test('a missing custom skill is rejected on selection while metadata-only edits leave unrelated settings alone', async t => {
  const { options } = startupFixture(t);
  const missing = 'nonexistent-broken-skill';
  await checkSkillStages({ ...options, node: { ...options.node, roleSkill: missing } }, ['role-skills']);
  await checkSkillStages({ ...options, roleSkills: [missing] }, ['role-skills']);
  const config = { ...options.node, workerSkills: [missing] };
  await checkSkillStages({ ...options, roleSkills: [], node: config }, ['role-skills']);
  assert.deepEqual(failures(await checkSave({ nodes: [config], previousNodes: [options.node] })), ['role-skills']);
  const metadata = await checkSave({ nodes: [{ ...config, name: '内容部门' }], previousNodes: [config] });
  assert.equal(metadata.ok, true);
  assert.equal(metadata.checks.some(row => row.code === 'role-skills'), false);
  const capabilityCatalog = async () => ({ complete: true, skills: [{ name: 'custom-host-skill' }],
    tools: config.workerTools.map(name => ({ name, available: true })) });
  await checkSkillStages({ ...options, capabilityCatalog, node: { ...config, workerSkills: ['custom-host-skill'] } });
  await checkSkillStages({ ...options, capabilityCatalog, node: config }, ['role-skills']);
});

function readDispatchFixture(t) {
  const repoRegistry = registryFixture(t), workerTools = ['read'];
  const source = { config: { instanceId: 'root', workerTools, delegationTargets: [{ instanceId: 'dev', tools: workerTools }] } };
  const target = { phase: 'running', peer: { closed: false }, config: { instanceId: 'dev', allowedParents: ['root'], workerTools } };
  const request = { targetInstanceId: 'dev', path: ['root'], tools: workerTools };
  const inspector = new HealthInspector({ source, target, request, repoRegistry, nodes: [node(), node('dev', 'root')] });
  return { inspector, repoRegistry };
}

test('dispatch uses top-level revisions only for missing per-repository permit fields', async t => {
  const { inspector } = readDispatchFixture(t);
  const revisions = { executionEpoch: 1, capabilityRevision: 2, topologyRevision: 3, repoGrantRevision: 4, notPausedOrStopped: true };
  const scope = { orgId: 'dev', projectId: 'project', repoId: 'web', workRef: 'work', action: 'read',
    userOriginGrant: 'read-verify', birthRepoGrant: 'read-verify' };
  const dispatch = (options, overrides) => inspector.checkDispatch({ workRef: 'work', requiresRepository: true,
    ...options, repoRequests: [{ ...scope, ...overrides }] });
  assert.equal((await dispatch({ revisions })).ok, true);
  assert.equal((await dispatch({ revisions }, { current: revisions })).ok, true);
  assert.equal((await dispatch({ revisions }, { activeOperationPermit: revisions })).ok, true);
  assert.deepEqual(failures(await dispatch()), ['repo-grant']);
  assert.deepEqual(failures(await dispatch({ revisions: { ...revisions, notPausedOrStopped: false } })), ['repo-grant']);
  for (const overrides of [
    { activeOperationPermit: null }, { activeOperationPermit: undefined }, { current: null },
    { activeOperationPermit: { ...revisions, executionEpoch: 0 } },
    { current: { ...revisions, repoGrantRevision: 5 } },
    { activeOperationPermit: { ...revisions, notPausedOrStopped: false } },
    { current: { ...revisions, notPausedOrStopped: false } }, { notPausedOrStopped: false },
  ]) {
    assert.deepEqual(failures(await dispatch({ revisions }, overrides)), ['repo-grant'], JSON.stringify(overrides));
  }
});

test('dispatch distinguishes an unauthorized department from a missing or unverified account for each repository', async t => {
  const { inspector, repoRegistry } = readDispatchFixture(t);
  const current = { executionEpoch: 1, capabilityRevision: 2, topologyRevision: 3, repoGrantRevision: 4 };
  const scope = { orgId: 'dev', projectId: 'project', repoId: 'web', workRef: 'work', action: 'read', required: true,
    current, activeOperationPermit: { ...current, notPausedOrStopped: true } };
  const dispatch = () => inspector.checkDispatch({ requiresRepository: true, repoRequests: [scope] });
  const mixed = await inspector.checkDispatch({ repoRequests: [{ ...scope, repoId: 'other' }, scope] });
  assert.deepEqual(failures(mixed), ['repo-grant', 'repo-grant']);
  assert.equal(mixed.diagnostics.length, 2);
  assert.match(mixed.diagnostics[0], /仓库未授权给该部门/);
  assert.match(mixed.diagnostics[1], /仓库缺少已验证的访问凭据/);
  assert.doesNotMatch(mixed.message, /准入|回执|卡点|护栏|收口|DSH|Session/);
  const account = { id: 'account', kind: 'gh-cli', label: '测试账号', accountLogin: 'reader' };
  repoRegistry.upsertCredentialProfile(account);
  repoRegistry.upsertProjectRepository({ projectId: 'project', repoId: 'web', alias: 'web', slug: 'example/test', credentialId: account.id });
  assert.equal((await dispatch()).message, mixed.diagnostics[1]);
  repoRegistry.upsertCredentialProfile({ ...account, verifiedPull: true });
  assert.equal((await dispatch()).ok, true);
  repoRegistry.setOrgRepoPolicy({ projectId: 'project', orgId: 'dev', repoAccessRole: 'none' });
  assert.equal((await dispatch()).message, mixed.diagnostics[0]);
});

test('save and startup agree on conflicting local roles and do not substitute a different custom path', async t => {
  const { options, workspace } = startupFixture(t);
  for (const id of ['sj-development', 'sj-developer', 'team-analysis']) {
    const dir = join(workspace, '.dsh', 'skills', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# ' + id);
  }
  for (const workerSkills of [['sj-development', 'sj-developer'], ['sj-developer', 'sj-development'],
    ['missing/team-analysis/SKILL.md']]) {
    await checkSkillStages({ ...options, node: { ...options.node, workerSkills } }, ['role-skills']);
  }
  await checkSkillStages({ ...options, node: { ...options.node, workerSkills: ['.dsh/skills/team-analysis/SKILL.md'] } });
});
