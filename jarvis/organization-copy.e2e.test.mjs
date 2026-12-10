import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SystemControl } from './process-runtime/control.mjs';
import { controlledNativeFactory } from './process-runtime/controlled-native-fixture.mjs';
import { scanWorkspaceSkills } from './process-runtime/organization-copy.mjs';
import { createJarvisHandler } from './dsh/index.mjs';
import { COPY_SEED_APPLIED_FILE, COPY_SEED_FAILED_FILE, COPY_SEED_FILE } from '../lib/process-runtime.js';

const artifacts = resolve('.artifacts/organization-copy/e2e');
mkdirSync(artifacts, { recursive: true });
const model = { provider: 'controlled', model: 'copy-e2e' };

function createHttpCaller(port) {
  return (path, { method = 'GET', input } = {}) => new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(`http://127.0.0.1:${port}/jarvis${path}`, {
      method,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'x-jarvis-csrf': 'e2e-csrf',
        'x-test-session': 'signed-session',
        connection: 'close',
      },
    }, response => {
      let data = '';
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => resolveReq({ status: response.statusCode, value: JSON.parse(data) }));
    });
    req.on('error', rejectReq);
    req.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

test('full HTTP copy commits 6-org subtree, applies seeds on startup, preserves skills, records copy history, and handles failed-seed recovery', { timeout: 45000 }, async t => {
  const native = controlledNativeFactory(async () => {});
  const rootDir = mkdtempSync(join(artifacts, 'runtime-'));
  const controlOptions = {
    rootDir,
    defaultModel: model,
    validateModel: async () => true,
    capabilityCatalog: async workspace => {
      const scan = scanWorkspaceSkills(workspace);
      const skills = [...new Set(scan.files.map(file => file.relPath.split('/')[0]))].map(name => ({ name, description: name }));
      return { tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills, complete: true };
    },
    managerOptions: {
      nativeFactory: native.factory,
      bridgeFactory: () => ({ run: async () => ({ text: 'OK', status: 'complete' }), cancel: async () => {}, close: async () => {}, setCapabilityHold() {}, capabilityActivity: async () => ({ busy: false, work: [] }) }),
    },
  };
  const control = new SystemControl({}, controlOptions);
  t.after(async () => { await control.close(); assert.deepEqual(native.errors, []); });

  const ctx = { webServer: { port: 0 }, connection: { requestRejection: req => req.headers['x-test-session'] === 'signed-session' ? undefined : 401 } };
  const server = createServer(createJarvisHandler(ctx, { state: async () => ({ runtime: 'dsh' }) }, { csrf: 'e2e-csrf', system: control }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  ctx.webServer.port = server.address().port;
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const api = createHttpCaller(ctx.webServer.port);

  // Seed source skills before saving node with workerSkills.
  const srcMgmtWs = join(rootDir, 'workspaces', 'src-mgmt');
  mkdirSync(join(srcMgmtWs, '.dsh', 'skills', 'sj-rd-management'), { recursive: true });
  writeFileSync(join(srcMgmtWs, '.dsh', 'skills', 'sj-rd-management', 'SKILL.md'), '# SuperJarvis Management Skill\n');
  const srcSkillDigest = scanWorkspaceSkills(srcMgmtWs).digest;

  // Create source 6-org subtree (1 management + 5 child departments) and configure real Settings/Prompts/Skills.
  const initial = await api('/api/system?view=topology');
  const saved = await api('/api/system', {
    method: 'PUT',
    input: {
      revision: initial.value.revision,
      nodes: [
        ...initial.value.nodes,
        { id: 'src-mgmt', parent: 'root', kind: 'instance', name: 'superjarvis-研发管理部', brainName: '管理大脑', description: 'SuperJarvis 研发管理', capabilities: 'SuperJarvis 协调', concurrency: 6, workerSkills: ['sj-rd-management'], model },
        { id: 'src-req', parent: 'src-mgmt', kind: 'instance', name: '需求分析部', brainName: '需求大脑', concurrency: 2, model },
        { id: 'src-dev', parent: 'src-mgmt', kind: 'instance', name: '研发部', brainName: '研发大脑', concurrency: 4, model },
        { id: 'src-qa', parent: 'src-mgmt', kind: 'instance', name: '质量审核部', brainName: '质量大脑', concurrency: 2, model },
        { id: 'src-test', parent: 'src-mgmt', kind: 'instance', name: '测试验收部', brainName: '测试大脑', concurrency: 2, model },
        { id: 'src-rel', parent: 'src-mgmt', kind: 'instance', name: '发布运维部', brainName: '发布大脑', concurrency: 2, model },
      ],
    },
  });
  assert.equal(saved.status, 200);

  const srcMgmtNode = saved.value.nodes.find(n => n.id === 'src-mgmt');

  // Customize source management org through real management APIs (offline management).
  const execRes = await api('/api/system/instances/src-mgmt/superagent/settings/executor', {
    method: 'PUT',
    input: {
      revision: 0,
      value: { model: { provider: 'controlled', model: 'copy-e2e' }, maxWorkers: 12, directory: srcMgmtNode.workspace, prepare: 'echo SuperJarvis-prep', blockedCommands: [] },
    },
  });
  assert.equal(execRes.status, 200);
  const promptsRes = await api('/api/system/instances/src-mgmt/superagent/prompts', {
    method: 'PUT',
    input: {
      baseRevision: 0,
      config: { communication: '## SuperJarvis 研发管理部负责人\n<!-- superjarvis-team-rollout:20261127:management:brain -->', scope: 'SuperJarvis scope', delivery: '', skills: {} },
    },
  });
  assert.equal(promptsRes.status, 200);

  const srcSettingsBefore = await api('/api/system/instances/src-mgmt/superagent/settings');
  const srcPromptsBefore = await api('/api/system/instances/src-mgmt/superagent/prompts');
  const srcSqliteBefore = readFileSync(join(control.stateDirectory('src-mgmt'), 'orchestrator.sqlite'));

  const copyRequest = {
    requestId: 'req-e2e-1',
    source: 'src-mgmt',
    parent: 'root',
    includeDescendants: true,
    names: {
      'src-mgmt': 'TTJF-研发管理部',
      'src-req': 'TTJF-需求分析部',
      'src-dev': 'TTJF-研发部',
      'src-qa': 'TTJF-质量审核部',
      'src-test': 'TTJF-测试验收部',
      'src-rel': 'TTJF-发布运维部',
    },
    repositories: {},
    replacements: [{ from: 'SuperJarvis', to: 'TTJF' }],
  };

  const planRes = await api('/api/system/copy-plan', { method: 'POST', input: copyRequest });
  assert.equal(planRes.status, 200);
  assert.equal(planRes.value.units.length, 6);

  const commitRes = await api('/api/system', {
    method: 'PUT',
    input: { revision: saved.value.revision, copy: { ...copyRequest, planDigest: planRes.value.digest } },
  });
  assert.equal(commitRes.status, 200);
  assert.equal(commitRes.value.saved.effect, 'added-stopped');
  assert.equal(commitRes.value.saved.units.length, 6);

  const newMgmtId = commitRes.value.saved.units.find(u => u.sourceId === 'src-mgmt').newId;
  const newChildIds = commitRes.value.saved.units.filter(u => u.sourceId !== 'src-mgmt').map(u => u.newId);

  // Confirm source orchestrator.sqlite, settings, prompts, and skills were unchanged by copy-plan and saveCopy.
  assert.deepEqual(readFileSync(join(control.stateDirectory('src-mgmt'), 'orchestrator.sqlite')), srcSqliteBefore);
  assert.deepEqual((await api('/api/system/instances/src-mgmt/superagent/settings')).value, srcSettingsBefore.value);
  assert.deepEqual((await api('/api/system/instances/src-mgmt/superagent/prompts')).value, srcPromptsBefore.value);
  await control.manager.releaseManagement();

  // Start all 6 new copied organizations!
  for (const id of [newMgmtId, ...newChildIds]) {
    const startRes = await api(`/api/system/${id}/start`, { method: 'POST', input: { revision: commitRes.value.revision } });
    assert.equal(startRes.status, 200, JSON.stringify(startRes.value));
  }

  // Verify seed was consumed and renamed to copy-seed.applied.json.
  assert.equal(existsSync(join(control.stateDirectory(newMgmtId), COPY_SEED_FILE)), false);
  assert.equal(existsSync(join(control.stateDirectory(newMgmtId), COPY_SEED_APPLIED_FILE)), true);

  // Verify Settings, Prompts, History ('copy' + copyOrigin), Skills, and Router catalog on the copied management org!
  const newSettings = await api(`/api/system/instances/${newMgmtId}/superagent/settings`);
  assert.equal(newSettings.status, 200);
  assert.equal(newSettings.value.blocks.executor.value.maxWorkers, 12);
  assert.equal(newSettings.value.blocks.executor.value.prepare, 'echo TTJF-prep');

  const newPrompts = await api(`/api/system/instances/${newMgmtId}/superagent/prompts`);
  assert.equal(newPrompts.status, 200);
  assert.match(newPrompts.value.current.config.communication, /^## TTJF 研发管理部负责人/);
  assert.match(newPrompts.value.current.config.communication, /superjarvis-team-rollout/);
  assert.equal(newPrompts.value.current.config.scope, 'TTJF scope');
  assert.equal(newPrompts.value.revisions[0].source, 'copy');
  assert.equal(newPrompts.value.revisions[0].copyOrigin.sourceName, 'superjarvis-研发管理部');

  const newPolicyHistory = await api(`/api/system/instances/${newMgmtId}/superagent/policy/history`);
  assert.equal(newPolicyHistory.status, 200);
  assert.equal(newPolicyHistory.value.items[0].source, 'copy');
  assert.equal(newPolicyHistory.value.items[0].copyOrigin.sourceName, 'superjarvis-研发管理部');

  const newMgmtNode = commitRes.value.nodes.find(n => n.id === newMgmtId);
  assert.equal(scanWorkspaceSkills(newMgmtNode.workspace).digest, srcSkillDigest);

  // Copied management org Router catalog exposes all 5 copied child departments!
  const mgmtOwner = control.manager.instance(newMgmtId);
  const catalog = await control.manager.delegationCatalog(mgmtOwner, mgmtOwner.generation);
  assert.deepEqual(catalog.targets.map(target => target.instanceId).sort(), [...newChildIds].sort());
  assert.deepEqual(catalog.readyInstanceIds.sort(), [...newChildIds].sort());

  // Verify failed-seed recovery flows (reapply & discard) on stopped copied org newMgmtId:
  // stop children and newMgmtId, inject copy-seed.failed.json, verify start returns 409,
  // while offline management still opens, copy-seed/status reports failed, and reapply / discard recover.
  for (const id of [...newChildIds, newMgmtId]) {
    const stopRes = await api(`/api/system/${id}/stop`, { method: 'POST', input: { revision: commitRes.value.revision } });
    assert.equal(stopRes.status, 200, JSON.stringify(stopRes.value));
  }
  const mgmtApplied = JSON.parse(readFileSync(join(control.stateDirectory(newMgmtId), COPY_SEED_APPLIED_FILE), 'utf8'));
  writeFileSync(join(control.stateDirectory(newMgmtId), COPY_SEED_FAILED_FILE), JSON.stringify({
    version: 1,
    failedAt: new Date().toISOString(),
    reason: 'Simulated schema drift failure',
    origin: mgmtApplied.origin,
    seed: mgmtApplied,
  }));

  const blockedStart = await api(`/api/system/${newMgmtId}/start`, { method: 'POST', input: { revision: commitRes.value.revision } });
  assert.equal(blockedStart.status, 409);

  const seedStatus = await api(`/api/system/instances/${newMgmtId}/superagent/copy-seed/status`);
  assert.equal(seedStatus.status, 200);
  assert.equal(seedStatus.value.state, 'failed');

  const reapplyRes = await api(`/api/system/instances/${newMgmtId}/superagent/copy-seed/reapply`, { method: 'POST', input: {} });
  assert.equal(reapplyRes.status, 200);
  assert.equal(reapplyRes.value.applied, true);
  assert.equal(existsSync(join(control.stateDirectory(newMgmtId), COPY_SEED_FAILED_FILE)), false);

  const recoveredStart = await api(`/api/system/${newMgmtId}/start`, { method: 'POST', input: { revision: commitRes.value.revision } });
  assert.equal(recoveredStart.status, 200, JSON.stringify(recoveredStart.value));

  // Verify discard flow on failed seed unblocks startup while removing copy-seed.failed.json.
  const stopForDiscard = await api(`/api/system/${newMgmtId}/stop`, { method: 'POST', input: { revision: commitRes.value.revision } });
  assert.equal(stopForDiscard.status, 200);
  rmSync(join(control.stateDirectory(newMgmtId), COPY_SEED_APPLIED_FILE), { force: true });
  writeFileSync(join(control.stateDirectory(newMgmtId), COPY_SEED_FAILED_FILE), JSON.stringify({
    version: 1,
    failedAt: new Date().toISOString(),
    reason: 'Simulated unrecoverable seed failure',
    origin: mgmtApplied.origin,
    seed: mgmtApplied,
  }));
  const discardRes = await api(`/api/system/instances/${newMgmtId}/superagent/copy-seed/discard`, { method: 'POST', input: {} });
  assert.equal(discardRes.status, 200);
  assert.equal(discardRes.value.discarded, true);
  assert.equal(existsSync(join(control.stateDirectory(newMgmtId), COPY_SEED_FAILED_FILE)), false);
  const statusAfterDiscard = await api(`/api/system/instances/${newMgmtId}/superagent/copy-seed/status`);
  assert.equal(statusAfterDiscard.status, 200);
  assert.equal(statusAfterDiscard.value.state, 'none');

  const startAfterDiscard = await api(`/api/system/${newMgmtId}/start`, { method: 'POST', input: { revision: commitRes.value.revision } });
  assert.equal(startAfterDiscard.status, 200, JSON.stringify(startAfterDiscard.value));
});
