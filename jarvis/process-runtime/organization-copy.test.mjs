import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { listen } from '../http.test-helpers.mjs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { buildCopyPlan, scanWorkspaceSkills } from './organization-copy.mjs';
import { SystemControl, SystemControlError } from './control.mjs';
import { controlledNativeFactory } from './controlled-native-fixture.mjs';
import { createJarvisHandler } from '../dsh/index.mjs';
import { COPY_SEED_FILE, COPY_SEED_FAILED_FILE } from '../../lib/process-runtime.js';

const artifacts = resolve('.artifacts/organization-copy/unit');
mkdirSync(artifacts, { recursive: true });
const defaultModel = { provider: 'controlled', model: 'model-a', reasoningEffort: 'high' };

function makeSixOrgFixture(rootDir) {
  const nodes = [
    { id: 'root', parent: null, kind: 'root', name: '集团中枢', brainName: '贾维斯', description: '统筹协调', capabilities: '', concurrency: 3, workerTools: ['read'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: join(rootDir, 'workspaces', 'root') },
    { id: 'unit-mgmt', parent: 'root', kind: 'instance', name: 'superjarvis-研发管理部', brainName: '贾维斯', description: '承接集团的 SuperJarvis 产品需求。按 SuperJarvis 研发流程协调交付。', capabilities: 'SuperJarvis 研发管理、SuperJarvis 验收', concurrency: 8, workerTools: ['read', 'glob', 'grep'], workerSkills: ['sj-rd-management'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: join(rootDir, 'workspaces', 'unit-mgmt') },
    { id: 'unit-req', parent: 'unit-mgmt', kind: 'instance', name: '需求分析部', brainName: '贾维斯', description: '分析需求', capabilities: '需求分析', concurrency: 4, workerTools: ['read', 'glob', 'grep'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: join(rootDir, 'workspaces', 'unit-req') },
    { id: 'unit-dev', parent: 'unit-mgmt', kind: 'instance', name: '研发部', brainName: '贾维斯', description: '承担研发任务', capabilities: '代码开发', concurrency: 4, workerTools: ['read', 'glob', 'grep', 'edit', 'write', 'bash'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: join(rootDir, 'workspaces', 'unit-dev') },
    { id: 'unit-qa', parent: 'unit-mgmt', kind: 'instance', name: '质量审核部', brainName: '贾维斯', description: '代码审查', capabilities: '质量审核', concurrency: 2, workerTools: ['read', 'glob', 'grep'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: join(rootDir, 'workspaces', 'unit-qa') },
    { id: 'unit-test', parent: 'unit-mgmt', kind: 'instance', name: '测试验收部', brainName: '贾维斯', description: '独立测试', capabilities: '测试验收', concurrency: 2, workerTools: ['read', 'glob', 'grep'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: join(rootDir, 'workspaces', 'unit-test') },
    { id: 'unit-rel', parent: 'unit-mgmt', kind: 'instance', name: '发布运维部', brainName: '贾维斯', description: '发布运维', capabilities: '发布部署', concurrency: 2, workerTools: ['read', 'glob', 'grep'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: join(rootDir, 'workspaces', 'unit-rel') },
  ];
  const baseSettings = (id, { paused = false, githubRepo = '', feishuEnabled = false } = {}) => ({
    paused,
    sources: {
      jarvis: { enabled: true, config: { deploymentId: id, principalId: 'local-user' } },
      ...(githubRepo ? { github: { enabled: true, config: { repository: githubRepo, cli: '/secret/host/gh-wrapper', pollSeconds: 60, failuresBeforeError: 3, observeIssues: true, observePulls: true, observeComments: true, observeCi: true } } } : {}),
      ...(feishuEnabled ? { feishu: { enabled: true, config: { cli: '/secret/host/lark-wrapper', chats: [], directMessages: true, otherChats: 'none' } } } : {}),
    },
    policy: {
      rules: [{ id: 'copy', name: 'SuperJarvis rule', enabled: true, instruction: 'Follow SuperJarvis rules.' }],
      sources: { jarvis: { allowed: [{ id: 'local-user' }], admission: {} } },
    },
    eval: { mode: 'observe', timeoutSeconds: 120, model: defaultModel },
    executor: { model: defaultModel, maxWorkers: 4, directory: join(rootDir, 'workspaces', id), prepare: 'echo SuperJarvis', blockedCommands: [] },
  });
  const rolloutMarker = id => `<!-- superjarvis-team-rollout:20261127:${id}:brain -->`;
  const units = {
    'unit-mgmt': {
      copySource: {
        settingsRevision: 8,
        settings: baseSettings('unit-mgmt', { githubRepo: 'zhangjunjesse/dsh-superagent-prototype', feishuEnabled: true }),
        promptsRevision: 2,
        prompts: {
          communication: `## SuperJarvis 研发管理部负责人\n${rolloutMarker('mgmt-1')}\n${rolloutMarker('mgmt-2')}`,
          scope: `${rolloutMarker('mgmt-3')}`,
          delivery: `## SuperJarvis 研发管理部普通 Worker`,
          skills: { 'sj-rd-management': 'Follow management guide' },
        },
        promptBaselines: {},
        machineRevision: 0,
        machine: {},
      },
      parentRepository: null,
      skills: {
        exists: true,
        files: [{ relPath: 'sj-rd-management/references/confirmed-engine-contract.md', sha256: createHash('sha256').update('contract').digest('hex'), text: 'SuperJarvis platform contract' }],
        digest: createHash('sha256').update('mgmt-skills').digest('hex'),
      },
    },
    'unit-req': { copySource: { settingsRevision: 1, settings: baseSettings('unit-req'), promptsRevision: 1, prompts: { communication: rolloutMarker('req-1') + rolloutMarker('req-2') + rolloutMarker('req-3'), scope: '', delivery: '', skills: {} }, promptBaselines: {}, machineRevision: 0, machine: {} }, parentRepository: null, skills: { exists: false, files: [], digest: createHash('sha256').update('').digest('hex') } },
    'unit-dev': { copySource: { settingsRevision: 1, settings: baseSettings('unit-dev'), promptsRevision: 1, prompts: { communication: rolloutMarker('dev-1') + rolloutMarker('dev-2') + rolloutMarker('dev-3'), scope: '', delivery: '', skills: {} }, promptBaselines: {}, machineRevision: 0, machine: {} }, parentRepository: { revision: 1, selected: { parentId: 'unit-mgmt', repository: 'zhangjunjesse/dsh-superagent-prototype', commit: '9e8b519489c4dd46773a7f16a2b9780502424d3a' } }, skills: { exists: false, files: [], digest: createHash('sha256').update('').digest('hex') } },
    'unit-qa': { copySource: { settingsRevision: 1, settings: baseSettings('unit-qa'), promptsRevision: 1, prompts: { communication: rolloutMarker('qa-1') + rolloutMarker('qa-2') + rolloutMarker('qa-3'), scope: '', delivery: '', skills: {} }, promptBaselines: {}, machineRevision: 0, machine: {} }, parentRepository: null, skills: { exists: false, files: [], digest: createHash('sha256').update('').digest('hex') } },
    'unit-test': { copySource: { settingsRevision: 1, settings: baseSettings('unit-test'), promptsRevision: 1, prompts: { communication: rolloutMarker('test-1') + rolloutMarker('test-2') + rolloutMarker('test-3'), scope: '', delivery: '', skills: {} }, promptBaselines: {}, machineRevision: 0, machine: {} }, parentRepository: null, skills: { exists: false, files: [], digest: createHash('sha256').update('').digest('hex') } },
    'unit-rel': { copySource: { settingsRevision: 1, settings: baseSettings('unit-rel'), promptsRevision: 1, prompts: { communication: rolloutMarker('rel-1'), scope: '', delivery: '', skills: {} }, promptBaselines: {}, machineRevision: 0, machine: {} }, parentRepository: null, skills: { exists: false, files: [], digest: createHash('sha256').update('').digest('hex') } },
  };
  return {
    nodes,
    defaultWorkspaces: Object.fromEntries(nodes.map(n => [n.id, join(rootDir, 'workspaces', n.id)])),
    units,
    externalParentGithub: null,
  };
}

const fullNames = {
  'unit-mgmt': 'TTJF-研发管理部',
  'unit-req': 'TTJF-需求分析部',
  'unit-dev': 'TTJF-研发部',
  'unit-qa': 'TTJF-质量审核部',
  'unit-test': 'TTJF-测试验收部',
  'unit-rel': 'TTJF-发布运维部',
};

test('buildCopyPlan produces exact hits, untouched skill warnings, follow-ups, sanitized seeds, and zero credentials', () => {
  const sourceState = makeSixOrgFixture('/tmp/sj-fixture');
  const request = {
    requestId: 'req-copy-6-orgs',
    source: 'unit-mgmt',
    parent: 'root',
    includeDescendants: true,
    names: fullNames,
    repositories: { 'zhangjunjesse/dsh-superagent-prototype': 'zhangjunjesse/TTJF' },
    replacements: [{ from: 'SuperJarvis', to: 'TTJF' }],
  };
  const plan = buildCopyPlan(request, sourceState);
  assert.equal(plan.units.length, 6);
  assert.equal(plan.units[0].sourceId, 'unit-mgmt');
  assert.deepEqual(plan.units[0].parentRef, { kind: 'external', id: 'root' });
  assert.ok(plan.units.slice(1).every(u => u.parentRef.kind === 'copied' && u.parentRef.sourceId === 'unit-mgmt'));

  const nodeHits = plan.hits.filter(h => h.field.startsWith('node.'));
  const promptHits = plan.hits.filter(h => h.field.startsWith('prompts.'));
  assert.equal(nodeHits.length, 4);
  assert.equal(promptHits.length, 2);
  assert.ok(plan.hits.every(h => h.from === 'SuperJarvis' && h.included === true));
  for (const unit of plan.units) {
    assert.ok(!unit.seed.prompts.communication.includes('TTJF-team-rollout'));
  }
  assert.ok(plan.untouched.some(u => u.locationKind === 'skill-file' && u.location.includes('confirmed-engine-contract.md')));
  assert.ok(plan.untouched.some(u => u.locationKind === 'policy-rule'));

  assert.deepEqual(plan.followUps.map(f => f.kind), ['connect-github', 'enable-github', 'select-parent-repository']);
  assert.equal(plan.followUps[0].repository, 'zhangjunjesse/TTJF');
  assert.equal(plan.followUps[2].sourceId, 'unit-dev');

  const serialized = JSON.stringify(plan);
  assert.doesNotMatch(serialized, /gh-wrapper|lark-wrapper/);
  assert.equal(plan.units[0].seed.settings.sources.github.enabled, false);
  assert.equal(plan.units[0].seed.settings.sources.feishu.enabled, false);
  assert.ok(plan.warnings.some(w => w.kind === 'feishu-disabled'));

  const excludedPlan = buildCopyPlan({ ...request, excludedHits: [promptHits[0].id] }, sourceState);
  assert.notEqual(excludedPlan.digest, plan.digest);
  assert.equal(excludedPlan.hits.find(h => h.id === promptHits[0].id).included, false);
  assert.match(excludedPlan.units[0].seed.prompts.communication, /## SuperJarvis 研发管理部负责人/);
  assert.match(excludedPlan.units[0].seed.prompts.delivery, /## TTJF 研发管理部普通 Worker/);
});

test('buildCopyPlan validates missing names, duplicate names, missing repositories, warnings, placeholders, and raised promptMaxChars', () => {
  const sourceState = makeSixOrgFixture('/tmp/sj-fixture');
  const baseRequest = {
    requestId: 'req-val-1',
    source: 'unit-mgmt',
    parent: 'root',
    includeDescendants: true,
    names: fullNames,
    repositories: { 'zhangjunjesse/dsh-superagent-prototype': 'zhangjunjesse/TTJF' },
    replacements: [{ from: 'SuperJarvis', to: 'TTJF' }],
  };

  const incompleteNames = { ...fullNames };
  delete incompleteNames['unit-dev'];
  assert.throws(() => buildCopyPlan({ ...baseRequest, names: incompleteNames }, sourceState), err => err.status === 400);

  assert.throws(
    () => buildCopyPlan({ ...baseRequest, names: { ...fullNames, 'unit-dev': ' 研发部 ' } }, sourceState),
    err => err.status === 409 && err.message.includes('已被「'),
  );
  assert.throws(
    () => buildCopyPlan({ ...baseRequest, names: { ...fullNames, 'unit-req': 'TTJF-同部门', 'unit-dev': 'ｔｔｊｆ-同部门' } }, sourceState),
    err => err.status === 409 && err.message.includes('重复'),
  );

  assert.throws(() => buildCopyPlan({ ...baseRequest, repositories: {} }, sourceState), err => err.status === 400);

  const customState = structuredClone(sourceState);
  customState.nodes.find(n => n.id === 'unit-req').workspace = '/tmp/sj-fixture/custom-req';
  customState.units['unit-mgmt'].copySource.settings.paused = true;
  customState.units['unit-rel'].copySource = null;
  for (let i = 0; i < 50; i++) {
    customState.nodes.push({ id: `extra-${i}`, parent: 'root', kind: 'instance', name: `额外-${i}`, brainName: '贾维斯', concurrency: 2, workerTools: ['read'], model: defaultModel, roleModels: { router: defaultModel, worker: defaultModel }, workspace: `/tmp/sj-fixture/workspaces/extra-${i}` });
  }
  const warned = buildCopyPlan(baseRequest, customState);
  assert.equal(warned.units.find(u => u.sourceId === 'unit-rel').seed, null);
  assert.ok(warned.warnings.some(w => w.kind === 'custom-workspace'));
  assert.ok(warned.warnings.some(w => w.kind === 'source-paused'));
  assert.ok(warned.warnings.some(w => w.kind === 'capacity-exceeded'));

  const placeholderState = makeSixOrgFixture('/tmp/sj-fixture');
  placeholderState.units['unit-req'].copySource.prompts.overrides = {
    'runtime/environment': { text: 'CUSTOM_ENV_TAG {variables}' },
  };
  assert.throws(
    () => buildCopyPlan({ ...baseRequest, replacements: [{ from: '{variables}', to: 'VARS' }] }, placeholderState),
    err => err.status === 400 && err.message.includes('占位符'),
  );

  const raisedState = makeSixOrgFixture('/tmp/sj-fixture');
  raisedState.units['unit-req'].copySource.prompts.communication = '甲'.repeat(120_000);
  assert.throws(() => buildCopyPlan(baseRequest, raisedState), err => err.status === 400 && err.message.includes('长度上限'));
  raisedState.units['unit-req'].copySource.machine = { promptMaxChars: 200_000 };
  const raisedPlan = buildCopyPlan(baseRequest, raisedState);
  assert.equal(raisedPlan.units.find(u => u.sourceId === 'unit-req').seed.machine.promptMaxChars, 200_000);
});

test('POST /api/system/copy-plan enforces auth/CSRF, scans workspace skills cleanly, and blocks external copy-source', async t => {
  const rootDir = mkdtempSync(join(artifacts, 'http-'));
  const control = new SystemControl({}, {
    rootDir,
    defaultModel,
    validateModel: async () => true,
    capabilityCatalog: async () => ({ tools: ['read', 'glob', 'grep'].map(n => ({ name: n, available: true })), skills: [], complete: true }),
  });
  t.after(() => control.close());

  const initial = await control.get({ view: 'topology' });
  const saved = await control.save({
    revision: initial.revision,
    nodes: [
      ...initial.nodes,
      { id: 'mgmt', parent: 'root', kind: 'instance', name: 'superjarvis-研发管理部', brainName: '贾维斯', description: 'SuperJarvis 管理', capabilities: 'SuperJarvis 协同', concurrency: 2, model: defaultModel },
    ],
  });
  const mgmtNode = saved.nodes.find(n => n.id === 'mgmt');
  const skillFile = join(mgmtNode.workspace, '.dsh', 'skills', 'sj-rd', 'SKILL.md');
  mkdirSync(join(mgmtNode.workspace, '.dsh', 'skills', 'sj-rd'), { recursive: true });
  writeFileSync(skillFile, '# SuperJarvis Skill\n');
  const beforeSkillDigest = scanWorkspaceSkills(mgmtNode.workspace).digest;
  writeFileSync(join(control.stateDirectory('mgmt'), 'orchestrator.sqlite'), 'fixture');
  control.manager.management = async (id, req) => {
    if (id === 'mgmt' && req.method === 'GET' && req.path === 'copy-source') {
      return {
        status: 200,
        body: {
          settingsRevision: 3,
          settings: {
            paused: false,
            sources: {
              jarvis: { enabled: true, config: { deploymentId: 'mgmt', principalId: 'local-user' } },
              github: { enabled: true, config: { repository: 'org/src', cli: '/private/gh-secret', pollSeconds: 60, failuresBeforeError: 3, observeIssues: true, observePulls: false, observeComments: false, observeCi: false } },
            },
            policy: { rules: [], sources: { jarvis: { allowed: [{ id: 'local-user' }], admission: {} } } },
            eval: { mode: 'observe', timeoutSeconds: 120, model: defaultModel },
            executor: { model: defaultModel, maxWorkers: 4, directory: mgmtNode.workspace, prepare: '', blockedCommands: [] },
          },
          promptsRevision: 1,
          prompts: { communication: 'SuperJarvis comm', scope: '', delivery: '', skills: {} },
          promptBaselines: {},
          machineRevision: 0,
          machine: {},
        },
      };
    }
    return { status: 404, body: { error: 'Not found' } };
  };

  const ctx = { webServer: { port: 0 }, connection: { requestRejection: req => req.headers['x-test-session'] === 'ok' ? undefined : 401 } };
  const server = createServer(createJarvisHandler(ctx, { state: async () => ({}) }, { csrf: 'csrf-1', system: control }));
  const { port, createConnection } = await listen(t, server);
  ctx.webServer.port = port;
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));

  const call = (path, { method = 'GET', input, headers = {} } = {}) => new Promise((res, rej) => {
    const req = httpRequest(`http://127.0.0.1:${ctx.webServer.port}/jarvis${path}`, {
      method, createConnection,
      headers: { 'content-type': 'application/json', 'x-jarvis-csrf': 'csrf-1', 'x-test-session': 'ok', ...headers },
    }, response => {
      let data = '';
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => res({ status: response.statusCode, value: JSON.parse(data) }));
    });
    req.on('error', rej);
    req.end(input ? JSON.stringify(input) : undefined);
  });

  const leaked = await call('/api/system/instances/mgmt/superagent/copy-source');
  assert.equal(leaked.status, 404);

  const planBody = {
    requestId: 'req-http-1',
    source: 'mgmt',
    parent: 'root',
    includeDescendants: true,
    names: { mgmt: 'TTJF-研发管理部' },
    repositories: { 'org/src': 'org/dst' },
    replacements: [{ from: 'SuperJarvis', to: 'TTJF' }],
  };
  assert.equal((await call('/api/system/copy-plan', { method: 'POST', input: planBody, headers: { 'x-test-session': '' } })).status, 401);
  assert.equal((await call('/api/system/copy-plan', { method: 'POST', input: planBody, headers: { 'x-jarvis-csrf': '' } })).status, 403);

  const ctxRes = await call('/api/system/mgmt/copy-context');
  assert.equal(ctxRes.status, 200);
  assert.deepEqual(ctxRes.value.repositories, ['org/src']);

  const res = await call('/api/system/copy-plan', { method: 'POST', input: planBody });
  assert.equal(res.status, 200);
  assert.equal(res.value.units.length, 1);
  assert.equal(res.value.hits.length, 3);
  assert.equal(res.value.untouched[0].location, 'sj-rd/SKILL.md');
  assert.doesNotMatch(JSON.stringify(res.value), /gh-secret/);
  assert.equal(scanWorkspaceSkills(mgmtNode.workspace).digest, beforeSkillDigest);

  symlinkSync('/etc/hosts', join(mgmtNode.workspace, '.dsh', 'skills', 'sj-rd', 'escape'));
  const symRes = await call('/api/system/copy-plan', { method: 'POST', input: planBody });
  assert.equal(symRes.status, 400);
});

test('P1-05 saveCopy rejects a changed SKILL.md in the staged copy even when the source was restored', async t => {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'org-copy-race-')));
  const control = new SystemControl({}, createGitBoundaryControlOptions()(rootDir));
  t.after(async () => {
    try { await control.close(); } finally { rmSync(rootDir, { recursive: true, force: true }); }
  });
  const initial = await control.get({ view: 'topology' });
  const saved = await control.save({ revision: initial.revision, nodes: [...initial.nodes,
    { id: 'source', parent: 'root', kind: 'instance', name: '资料组', model: defaultModel },
    { id: 'child', parent: 'source', kind: 'instance', name: '核对组', model: defaultModel },
  ] });
  const workspace = saved.nodes.find(node => node.id === 'child').workspace;
  const file = join(workspace, '.dsh', 'skills', 'review', 'SKILL.md');
  mkdirSync(dirname(file), { recursive: true });
  const original = '核对资料后记录差异。';
  writeFileSync(file, original);
  const request = { requestId: 'copy-review', source: 'source', parent: 'root', includeDescendants: true,
    names: { source: '第二资料组', child: '第二核对组' } };
  const plan = await control.copyPlan(request);
  const input = { revision: saved.revision, copy: { ...request, planDigest: plan.digest } };
  const snapshot = () => ['instances', 'workspaces'].map(name => readdirSync(join(rootDir, name)).sort());
  const before = snapshot();
  const copy = fs.copyFileSync;
  let changed = false;
  const hook = t.mock.method(fs, 'copyFileSync', (source, target, ...options) => {
    if (source !== file) return copy(source, target, ...options);
    // Change the bytes after the last source scan, then restore them before
    // returning. Only verification of the actual copied tree can catch this.
    writeFileSync(file, '核对范围已变更。');
    try { copy(source, target, ...options); changed = true; }
    finally { writeFileSync(file, original); }
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(control.saveCopy(input), error => error instanceof SystemControlError && error.status === 409 &&
      error.message === '源组织技能文件在复制期间已变化，请重新预演后再复制');
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(changed, true);
  assert.equal(control.revision, saved.revision);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual((await control.get({ view: 'topology' })).nodes.map(node => node.id), saved.nodes.map(node => node.id));
  const retried = await control.saveCopy(input);
  assert.equal(retried.revision, saved.revision + 1);
  const childId = retried.saved.units.find(unit => unit.sourceId === 'child').newId;
  const copied = retried.nodes.find(node => node.id === childId);
  assert.equal(scanWorkspaceSkills(copied.workspace).digest, plan.units.find(unit => unit.sourceId === 'child').skillsDigest);
});

test('saveCopy commits subtree atomically while keeping running root alive, handles CAS/failures, and cleans orphan seeds safely', async t => {
  const rootDir = mkdtempSync(join(artifacts, 'save-copy-'));
  const entry = fileURLToPath(new URL('./manager-fixture-child.mjs', import.meta.url));
  let allowModel = true;
  const controlOptions = {
    rootDir,
    defaultModel,
    validateModel: async () => allowModel,
    capabilityCatalog: async workspace => {
      const scan = scanWorkspaceSkills(workspace);
      const skills = [...new Set(scan.files.map(file => file.relPath.split('/')[0]))].map(name => ({ name, description: name }));
      return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills, complete: true };
    },
    managerOptions: {
      entry,
      nativeFactory: () => null,
      bridgeFactory: () => ({ run: async () => ({ text: 'OK', status: 'complete' }), cancel: async () => {}, close: async () => {} }),
    },
  };
  const control = new SystemControl({}, controlOptions);
  t.after(() => control.close());

  // Seed source skills in their workspace paths before saving nodes with workerSkills.
  const mgmtWs = join(rootDir, 'workspaces', 'src-mgmt');
  const devWs = join(rootDir, 'workspaces', 'src-dev');
  mkdirSync(join(mgmtWs, '.dsh', 'skills', 'sj-rd-management'), { recursive: true });
  writeFileSync(join(mgmtWs, '.dsh', 'skills', 'sj-rd-management', 'SKILL.md'), '# Management Skill\nSuperJarvis\n');
  mkdirSync(join(devWs, '.dsh', 'skills', 'sj-dev'), { recursive: true });
  writeFileSync(join(devWs, '.dsh', 'skills', 'sj-dev', 'SKILL.md'), '# Dev Skill\n');
  const beforeSkillDigests = {
    mgmt: scanWorkspaceSkills(mgmtWs).digest,
    dev: scanWorkspaceSkills(devWs).digest,
  };

  const initial = await control.get({ view: 'topology' });
  const saved = await control.save({
    revision: initial.revision,
    nodes: [
      ...initial.nodes,
      { id: 'src-mgmt', parent: 'root', kind: 'instance', name: 'superjarvis-研发管理部', brainName: '贾维斯', description: 'SuperJarvis 研发管理', capabilities: 'SuperJarvis 协调', concurrency: 4, workerSkills: ['sj-rd-management'], model: defaultModel },
      { id: 'src-dev', parent: 'src-mgmt', kind: 'instance', name: '研发部', brainName: '贾维斯', description: '研发', capabilities: '开发', concurrency: 2, workerSkills: ['sj-dev'], model: defaultModel },
    ],
  });

  await control.action('root', 'start', saved.revision, { view: 'topology' });
  const rootBefore = { pid: control.manager.instance('root').child.pid, generation: control.manager.instance('root').generation };

  for (const id of ['src-mgmt', 'src-dev']) {
    writeFileSync(join(control.stateDirectory(id), 'orchestrator.sqlite'), `sqlite-${id}`);
  }
  writeFileSync(join(control.stateDirectory('src-dev'), 'parent-repository.json'), JSON.stringify({
    revision: 1,
    selected: { parentId: 'src-mgmt', repository: 'org/src-repo', commit: 'a'.repeat(40) },
  }));

  let sourceVersion = 1;
  control.manager.management = async (id, req) => {
    if (req.method !== 'GET' || req.path !== 'copy-source') return { status: 404, body: { error: 'Not found' } };
    const ws = saved.nodes.find(n => n.id === id).workspace;
    return {
      status: 200,
      body: {
        settingsRevision: sourceVersion,
        settings: {
          paused: false,
          sources: {
            jarvis: { enabled: true, config: { deploymentId: id, principalId: 'local-user' } },
            ...(id === 'src-mgmt' ? {
              github: { enabled: true, config: { repository: 'org/src-repo', cli: '/private/gh', pollSeconds: 60, failuresBeforeError: 3, observeIssues: true, observePulls: false, observeComments: false, observeCi: false } },
            } : {}),
          },
          policy: { rules: [], sources: { jarvis: { allowed: [{ id: 'local-user' }], admission: {} } } },
          eval: { mode: 'observe', timeoutSeconds: 120, model: defaultModel },
          executor: { model: defaultModel, maxWorkers: id === 'src-mgmt' ? 8 : 4, directory: ws, prepare: 'echo SuperJarvis', blockedCommands: [] },
        },
        promptsRevision: 1,
        prompts: { communication: `${id} SuperJarvis comm`, scope: '', delivery: '', skills: {} },
        promptBaselines: {},
        machineRevision: 0,
        machine: {},
      },
    };
  };

  const copyReq = {
    requestId: 'req-save-copy-1',
    source: 'src-mgmt',
    parent: 'root',
    includeDescendants: true,
    names: { 'src-mgmt': 'TTJF-研发管理部', 'src-dev': 'TTJF-研发部' },
    repositories: { 'org/src-repo': 'org/ttjf-repo' },
    replacements: [{ from: 'SuperJarvis', to: 'TTJF' }],
  };
  const plan = await control.copyPlan(copyReq);

  sourceVersion = 2;
  await assert.rejects(
    control.save({ revision: control.revision, copy: { ...copyReq, planDigest: plan.digest } }),
    err => err instanceof SystemControlError && err.status === 409 && err.message.includes('重新预览'),
  );
  sourceVersion = 1;

  const realFile = control.file;
  const blocked = join(control.rootDir, 'blocked-config-dir');
  mkdirSync(blocked);
  control.file = blocked;
  const existingDirsBeforeFail = new Set(readdirSync(join(control.rootDir, 'instances')));
  await assert.rejects(
    control.save({ revision: control.revision, copy: { ...copyReq, planDigest: plan.digest } }),
    err => err.status === 500,
  );
  control.file = realFile;
  assert.deepEqual(new Set(readdirSync(join(control.rootDir, 'instances'))), existingDirsBeforeFail);

  await assert.rejects(
    control.save({ revision: control.revision - 1, copy: { ...copyReq, planDigest: plan.digest } }),
    err => err instanceof SystemControlError && err.status === 409,
  );

  const copied = await control.save({ revision: control.revision, copy: { ...copyReq, planDigest: plan.digest } });
  assert.equal(copied.saved.effect, 'added-stopped');
  assert.equal(copied.saved.units.length, 2);
  const newMgmtId = copied.saved.units.find(u => u.sourceId === 'src-mgmt').newId;
  const newDevId = copied.saved.units.find(u => u.sourceId === 'src-dev').newId;
  assert.equal(copied.nodes.find(n => n.id === newMgmtId).parent, 'root');
  assert.equal(copied.nodes.find(n => n.id === newDevId).parent, newMgmtId);
  assert.deepEqual(copied.nodes.find(n => n.id === newMgmtId).origin, { kind: 'copy', requestId: 'req-save-copy-1', sourceId: 'src-mgmt' });
  assert.equal(copied.runtime.instances.find(i => i.instanceId === newMgmtId).phase, 'stopped');
  assert.equal(copied.runtime.instances.find(i => i.instanceId === newDevId).phase, 'stopped');
  assert.equal(control.manager.instance('root').child.pid, rootBefore.pid);
  assert.equal(control.manager.instance('root').generation, rootBefore.generation);

  assert.deepEqual(copied.saved.followUps, [
    { kind: 'connect-github', instanceId: newMgmtId, name: 'TTJF-研发管理部', repository: 'org/ttjf-repo' },
    { kind: 'enable-github', instanceId: newMgmtId, name: 'TTJF-研发管理部', repository: 'org/ttjf-repo' },
    { kind: 'select-parent-repository', instanceId: newDevId, name: 'TTJF-研发部', parentId: newMgmtId, repository: 'org/ttjf-repo' },
  ]);

  const seedPath = join(control.stateDirectory(newMgmtId), COPY_SEED_FILE);
  assert.equal(existsSync(seedPath), true);
  assert.equal(statSync(seedPath).mode & 0o777, 0o600);
  const newMgmtWs = copied.nodes.find(n => n.id === newMgmtId).workspace;
  assert.equal(scanWorkspaceSkills(newMgmtWs).digest, beforeSkillDigests.mgmt);
  assert.equal(readFileSync(join(newMgmtWs, '.dsh', 'skills', 'sj-rd-management', 'SKILL.md'), 'utf8'), '# Management Skill\nSuperJarvis\n');
  assert.equal(scanWorkspaceSkills(mgmtWs).digest, beforeSkillDigests.mgmt);
  assert.equal(scanWorkspaceSkills(devWs).digest, beforeSkillDigests.dev);
  assert.equal(readFileSync(join(control.stateDirectory('src-mgmt'), 'orchestrator.sqlite'), 'utf8'), 'sqlite-src-mgmt');

  await assert.rejects(
    control.save({ revision: control.revision, copy: { ...copyReq, names: { 'src-mgmt': 'TTJF-研发管理部-2', 'src-dev': 'TTJF-研发部-2' }, planDigest: plan.digest } }),
    err => err instanceof SystemControlError && err.status === 409,
  );

  writeFileSync(join(control.stateDirectory(newDevId), COPY_SEED_FAILED_FILE), JSON.stringify({ version: 1, reason: 'forced test failure' }));
  await assert.rejects(
    control.action(newDevId, 'start', control.revision),
    err => err instanceof SystemControlError && err.status === 409 && err.message.includes('复制配置未生效'),
  );
  rmSync(join(control.stateDirectory(newDevId), COPY_SEED_FAILED_FILE));

  const orphanState = join(control.rootDir, 'instances', 'unit-orphan-123', 'state');
  const orphanWs = join(control.rootDir, 'workspaces', 'unit-orphan-123', '.dsh', 'skills');
  mkdirSync(orphanState, { recursive: true });
  mkdirSync(orphanWs, { recursive: true });
  writeFileSync(join(orphanState, COPY_SEED_FILE), '{}');

  const withoutNewDev = copied.nodes.filter(n => n.id !== newDevId);
  await control.save({ revision: control.revision, nodes: withoutNewDev });
  assert.equal(existsSync(join(control.stateDirectory(newDevId), COPY_SEED_FILE)), true);

  await control.close();
  const reopened = new SystemControl({}, controlOptions);
  t.after(() => reopened.close());
  await reopened.get({ view: 'topology' });

  assert.equal(existsSync(join(control.rootDir, 'instances', 'unit-orphan-123')), false);
  assert.equal(existsSync(join(control.rootDir, 'workspaces', 'unit-orphan-123')), false);
  assert.equal(existsSync(join(reopened.stateDirectory(newDevId), COPY_SEED_FILE)), true);
});

test('idleManagement keeps stopped org offline management open while github/connection is active', { timeout: 20000 }, async t => {
  const rootDir = mkdtempSync(join(artifacts, 'idle-guard-'));
  let jobStatus = 'checking';
  let idlePollReads = 0;
  const native = controlledNativeFactory();
  const factory = (instance, peer, options) => {
    const host = native.factory(instance, peer, options);
    const origCall = host.wire.call.bind(host.wire);
    return {
      ...host,
      wire: {
        ...host.wire,
        call: async (method, request) => {
          if (method === 'management' && request?.method === 'GET' && request?.path === 'github/connection') {
            idlePollReads++;
            return { status: 200, body: { available: true, tokenSupported: false, browserSupported: false, cli: 'gh', connection: { repository: '', login: null, managed: false, configured: false }, job: { id: 'job-1', status: jobStatus, message: 'Checking...' } } };
          }
          return origCall(method, request);
        },
      },
    };
  };
  const control = new SystemControl({}, {
    rootDir,
    defaultModel,
    validateModel: async () => true,
    managerOptions: { nativeFactory: factory, managementIdleMs: 80 },
  });
  t.after(() => control.close());

  const initial = await control.get({ view: 'topology' });
  await control.save({
    revision: initial.revision,
    nodes: [...initial.nodes, { id: 'unit-dept', parent: 'root', kind: 'instance', name: '独立部门', model: defaultModel, workerTools: ['read'] }],
  });

  const first = await control.management('unit-dept', { method: 'GET', path: 'github/connection' });
  assert.equal(first.body.job.status, 'checking');
  const item = control.manager.instance('unit-dept');
  assert.ok(item.management && item.management.phase === 'ready');

  await delay(260);
  assert.ok(idlePollReads >= 2, `expected repeated github/connection idle checks, got ${idlePollReads}`);
  assert.ok(item.management && !item.management.ended && item.management.phase === 'ready', 'management owner stayed open during active github/connection job');

  jobStatus = 'connected';
  const deadline = Date.now() + 2000;
  while (item.management && Date.now() < deadline) await delay(25);
  assert.equal(item.management, undefined, 'management owner closed promptly after github/connection completed');
});

function findProjectRootLikeDsh(cwd) {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(cwd);
    current = parent;
  }
}

function createGitBoundaryControlOptions(resolvedProjectRoots) {
  return rootDir => ({
    rootDir,
    defaultModel,
    validateModel: async () => true,
    capabilityCatalog: async workspace => {
      const projectRoot = findProjectRootLikeDsh(workspace);
      resolvedProjectRoots?.set(resolve(workspace), projectRoot);
      const scan = scanWorkspaceSkills(projectRoot);
      const skills = [...new Set(scan.files.map(file => file.relPath.split('/')[0]))].map(name => ({ name, description: name }));
      return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills, complete: true };
    },
    managerOptions: {
      entry: fileURLToPath(new URL('./manager-fixture-child.mjs', import.meta.url)),
      nativeFactory: () => null,
      bridgeFactory: () => ({ run: async () => ({ text: 'OK', status: 'complete' }), cancel: async () => {}, close: async () => {} }),
    },
  });
}

async function setupBoundaryCopyScenario(t, outer, rootDir, { seedSourceGit = false, resolvedProjectRoots, requestId }) {
  let control;
  t.after(async () => {
    try { await control?.close(); } finally { rmSync(outer, { recursive: true, force: true }); }
  });
  control = new SystemControl({}, createGitBoundaryControlOptions(resolvedProjectRoots)(rootDir));

  const srcMgmtWs = join(rootDir, 'workspaces', 'src-mgmt');
  if (seedSourceGit) mkdirSync(join(srcMgmtWs, '.git'), { recursive: true });
  mkdirSync(join(srcMgmtWs, '.dsh', 'skills', 'sj-rd-management'), { recursive: true });
  writeFileSync(join(srcMgmtWs, '.dsh', 'skills', 'sj-rd-management', 'SKILL.md'), '---\nname: sj-rd-management\ndescription: mgmt\n---\n');

  const initial = await control.get({ view: 'topology' });
  const saved = await control.save({
    revision: initial.revision,
    nodes: [
      ...initial.nodes,
      { id: 'src-mgmt', parent: 'root', kind: 'instance', name: 'superjarvis-研发管理部', brainName: '贾维斯', concurrency: 4, workerSkills: ['sj-rd-management'], model: defaultModel },
    ],
  });

  const copyReq = {
    requestId,
    source: 'src-mgmt',
    parent: 'root',
    includeDescendants: false,
    names: { 'src-mgmt': 'TTJF-研发管理部' },
    repositories: {},
    replacements: [],
  };
  const plan = await control.copyPlan(copyReq);
  const copied = await control.save({ revision: saved.revision, copy: { ...copyReq, planDigest: plan.digest } });
  const newMgmtId = copied.saved.units[0].newId;
  const newMgmtWs = copied.nodes.find(node => node.id === newMgmtId).workspace;
  return { control, copied, newMgmtWs };
}

test('saveCopy initializes .git project boundary when an ancestor has .git so project-dsh skill lookup finds copied skills and cleans orphan workspaces', async t => {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'org-copy-git-boundary-')));
  mkdirSync(join(outer, '.git'));
  const resolvedProjectRoots = new Map();
  const { control, copied, newMgmtWs } = await setupBoundaryCopyScenario(t, outer, join(outer, 'home', 'superjarvis'), {
    seedSourceGit: true,
    resolvedProjectRoots,
    requestId: 'req-git-boundary-1',
  });
  assert.equal(copied.saved.effect, 'added-stopped');
  assert.equal(existsSync(join(newMgmtWs, '.git', 'HEAD')), true);
  assert.equal(resolvedProjectRoots.get(resolve(newMgmtWs)), resolve(newMgmtWs));
  assert.equal(scanWorkspaceSkills(newMgmtWs).files.some(file => file.relPath === 'sj-rd-management/SKILL.md'), true);

  const orphanState = join(control.rootDir, 'instances', 'unit-orphan-git', 'state');
  const orphanWs = join(control.rootDir, 'workspaces', 'unit-orphan-git');
  mkdirSync(orphanState, { recursive: true });
  mkdirSync(join(orphanWs, '.dsh', 'skills', 'sj-rd-management'), { recursive: true });
  mkdirSync(join(orphanWs, '.git'), { recursive: true });
  writeFileSync(join(orphanState, COPY_SEED_FILE), '{}');
  writeFileSync(join(orphanWs, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  control.cleanupOrphanCopyArtifacts();
  assert.equal(existsSync(join(control.rootDir, 'instances', 'unit-orphan-git')), false);
  assert.equal(existsSync(orphanWs), false);
});

test('saveCopy skips .git initialization when no ancestor directory has .git', async t => {
  let check = resolve(tmpdir());
  while (true) {
    if (existsSync(join(check, '.git'))) {
      t.skip('tmpdir resides inside a git repository');
      return;
    }
    const parent = dirname(check);
    if (parent === check) break;
    check = parent;
  }

  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'org-copy-no-git-')));
  const { newMgmtWs } = await setupBoundaryCopyScenario(t, outer, join(outer, 'superjarvis'), {
    requestId: 'req-no-git-1',
  });
  assert.equal(existsSync(join(newMgmtWs, '.git')), false);
});

for (const stage of ['parent lookup', 'staged validation']) {
  test('P1-11 abort during copy ' + stage + ' never commits or leaves a staged department', async t => {
    const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'org-copy-abort-')));
    const control = new SystemControl({}, createGitBoundaryControlOptions()(rootDir));
    t.after(async () => {
      try { await control.close(); } finally { rmSync(rootDir, { recursive: true, force: true }); }
    });
    const initial = await control.get({ view: 'topology' });
    const { revision } = await control.save({ revision: initial.revision, nodes: [...initial.nodes,
      { id: 'source', parent: 'root', kind: 'instance', name: '资料组', model: defaultModel },
    ] });
    const request = { requestId: 'copy-checked', source: 'source', parent: 'root', names: { source: '核对组' } };
    const plan = await control.copyPlan(request);
    const input = { revision, copy: { ...request, planDigest: plan.digest } };
    const snapshot = () => [readFileSync(control.file, 'utf8'),
      ...['instances', 'workspaces'].map(name => readdirSync(join(rootDir, name)).sort())];
    const before = snapshot(), abort = new AbortController();
    const commits = t.mock.method(control, 'commitConfiguration');
    const allocated = t.mock.method(control, 'generateInstanceId');
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    if (stage === 'parent lookup') {
      const read = control.readCopySourceSnapshot.bind(control);
      t.mock.method(control, 'readCopySourceSnapshot', async id => {
        if (id === 'root') { entered.resolve(); await resume.promise; }
        return read(id);
      });
    } else {
      control.validateModel = async () => { entered.resolve(); await resume.promise; return true; };
    }
    const options = { signal: abort.signal };
    const pending = stage === 'parent lookup' ? control.saveCopy(input, options) : control.save(input, options);
    await entered.promise;
    abort.abort();
    resume.resolve();
    await assert.rejects(pending, error => error === abort.signal.reason && error.name === 'AbortError');
    assert.equal(allocated.mock.callCount(), stage === 'parent lookup' ? 0 : 1);
    assert.equal(commits.mock.callCount(), 0);
    assert.equal(control.revision, revision);
    assert.deepEqual(snapshot(), before);
    assert.equal(control.saving, false);
  });
}
