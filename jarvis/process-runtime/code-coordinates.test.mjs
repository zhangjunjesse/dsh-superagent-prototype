import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { DelegationRequestSchema } from '../../lib/process-runtime.js';
import { CODE_COORDINATES_MAX_BYTES, CodeCoordinatesSchema, repositoryHandoffError } from '../../src/process-runtime/artifact-contract.ts';
import { taskMaterialBundleForTarget } from '../../src/process-runtime/task-materials.ts';
import { ensureBareHub, ExternalOperationLedger, gitRun, RepoRegistry, SharedTaskStore, syncLocalRepo, syncRemoteRepo,
  WarmSlotPool } from '../workspace-hub/index.mjs';
import { HostRepoBroker } from './host-repo-broker.mjs';
import { WorkspaceAllocator, resolveTicketWorkspace } from './slot-workspace-mount.mjs';
import { executeWorkerTool, leaseFile, workerShellAccess } from './worker-execution.mjs';

const git = async (cwd, ...args) => (await gitRun(cwd, args)).trim();
const put = (path, bytes) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); };
const text = path => readFileSync(path, 'utf8');
const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];

function directory(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sj-coordinates-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

async function source(root, store, alias) {
  const repoId = 'test-' + alias, local = join(root, alias);
  mkdirSync(local);
  await git(local, 'init', '--quiet', '-b', 'main');
  put(join(local, 'version.txt'), 'initial');
  await git(local, 'add', '.');
  await git(local, ...author, 'commit', '-qm', 'base');
  const hubDir = await ensureBareHub(store.dataRoot, repoId);
  const { headSha: commitSha } = await syncLocalRepo(hubDir, local);
  return { alias, repoId, slug: 'test/' + alias, projectKey: repoId, userLocalPath: local,
    hubDir, commitSha, repoAccessRole: 'branch-write', isDefault: alias === 'system' };
}

function delegatedVersions(codeCoordinates) {
  const bundle = taskMaterialBundleForTarget({ requirements: [], facts: [], codeCoordinates }, 'qa', 1);
  const request = DelegationRequestSchema.parse({ targetInstanceId: 'qa', delegationId: 'D', parentTicketId: 'T',
    parentAssignmentId: 'A', parentDecisionId: 'decision', operation: 'submit', commandId: 'C', tools: ['read'], path: ['root'],
    taskContext: { scope: 'Verify both repositories', strength: 'explicit', assignment: 'Read both versions',
      materialMode: 'pull', materialRequirements: bundle.requirements, source: { kind: 'jarvis', triggerId: 'jarvis:1',
        actor: { source: 'jarvis', id: 'user' }, human: true, at: new Date().toISOString(), text: 'Review' } } });
  const received = JSON.parse(JSON.stringify(request)).taskContext.materialRequirements;
  return taskMaterialBundleForTarget({ requirements: received, facts: [] }, 'verification', 1).requirements[0].codeCoordinates;
}

test('the codeCoordinates limit counts UTF-8 bytes including the envelope, up to the 4096-byte boundary', () => {
  assert.equal(CODE_COORDINATES_MAX_BYTES, 4096);
  const codeCoordinates = Array.from({ length: 8 }, (_, index) => ({
    repoId: 'repo-' + index, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), branch: '',
  }));
  const bytes = () => Buffer.byteLength(JSON.stringify({ codeCoordinates }));
  for (let i = 0; i < codeCoordinates.length; ++i) {
    const count = Math.floor((CODE_COORDINATES_MAX_BYTES - 1 - bytes()) / (codeCoordinates.length - i));
    codeCoordinates[i].branch = '字'.repeat(Math.floor(count / 3)) + 'x'.repeat(count % 3);
  }
  assert.equal(bytes(), 4095);
  assert.deepEqual(CodeCoordinatesSchema.parse(codeCoordinates), codeCoordinates);
  codeCoordinates[0].branch += 'x';
  assert.equal(bytes(), 4096);
  assert.throws(() => CodeCoordinatesSchema.parse(codeCoordinates), /仓库版本信息过长/);
});

test('codeCoordinates pass through the delegation contract and check out both exact producer commits', async t => {
  const root = directory(t);
  const store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const pool = new WarmSlotPool({ store, maxSlots: 1 });
  const allocator = new WorkspaceAllocator({ pool });
  const ticket = instanceId => ({ instanceId, ticketId: 'T-' + instanceId, assignmentId: 'A-' + instanceId,
    workRef: 'JW-56', ticketDir: join(root, 'tickets', instanceId) });
  try {
    const repositories = await Promise.all(['skills', 'system'].map(alias => source(root, store, alias)));
    const dev = ticket('dev'), qa = ticket('qa');
    await allocator.mountTicketSlots({ ...dev, repositories });
    const commits = new Map();
    for (const { alias } of repositories) {
      const slot = join(dev.ticketDir, 'repos', alias);
      put(join(slot, 'version.txt'), alias + ':candidate');
      await git(slot, ...author, 'commit', '-qam', 'candidate');
      commits.set(alias, await git(slot, 'rev-parse', 'HEAD'));
    }
    const complete = await allocator.releaseTicketWorkspace({ ...dev, outcome: 'completed' });
    const { codeCoordinates } = JSON.parse(store.db.prepare('SELECT coordinates FROM workspace_code_handoffs WHERE workRef=?').get(dev.workRef).coordinates);
    assert.deepEqual(complete.codeCoordinates, codeCoordinates);
    assert.equal(codeCoordinates.length, 2);
    assert.ok(Buffer.byteLength(JSON.stringify({ codeCoordinates })) < CODE_COORDINATES_MAX_BYTES);
    for (const item of codeCoordinates) assert.equal(item.headSha, commits.get(item.alias));
    const received = delegatedVersions(codeCoordinates.toReversed());
    assert.deepEqual(received, codeCoordinates.toReversed());
    assert.throws(() => CodeCoordinatesSchema.parse([received[0], received[0]]));
    const extended = received.map(c => ({ ...c, branch: '字'.repeat(200) }));
    assert.deepEqual(delegatedVersions(extended), extended);
    const review = { ...qa, repositories: repositories.map(r => ({ ...r, repoAccessRole: 'read-verify', skipInstall: true })) };
    for (const change of [{ repoId: 'another-project' }, { alias: 'other' }, { treeSha: '0'.repeat(40) }]) {
      await assert.rejects(allocator.mountTicketSlots({ ...review, codeCoordinates: [{ ...received[0], ...change }] }));
      assert.equal(existsSync(join(qa.ticketDir, 'repo')), false);
    }
    const result = await allocator.mountTicketSlots({ ...review, codeCoordinates: received });
    for (const { alias, commitSha, userLocalPath } of repositories) {
      const slot = join(qa.ticketDir, 'repos', alias);
      assert.equal(await git(slot, 'rev-parse', 'HEAD'), commits.get(alias));
      assert.equal(text(join(slot, 'version.txt')), alias + ':candidate');
      assert.equal(await git(userLocalPath, 'rev-parse', 'HEAD'), commitSha);
    }
    assert.equal(text(join(result.repo, 'version.txt')), 'system:candidate');
    await allocator.unmountTicketSlots(qa.ticketDir);
    assert.deepEqual(store.listRecoverySlots(), []);
  } finally {
    try { for (const id of ['dev', 'qa']) await allocator.releaseInstance(id); pool.close(); }
    finally { store.close(); }
  }
});

test('the private Gateway captures repository authority at order creation and binds exports to the original message', async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const { PROJECTS_MATTERS_SETTING_ID } = await import('../projects-matters.mjs');
  const { GatewayLedger, GatewayService } = await import('../../lib/jarvis-gateway.js');
  const root = directory(t), config = { stateDir: root, instanceId: 'root' };
  const runtime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: root, dataFile: join(root, 'host.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } });
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(root, 'jarvis-gateway.sqlite'), identity);
  const gateway = new GatewayService(ledger, { available: () => true, related: () => [] }, identity);
  try {
    const assets = { repositories: [{ alias: 'code', slug: 'org/code', accessMode: 'write' },
      { alias: 'docs', slug: 'org/docs', defaultRole: 'read-verify' }], sources: [] };
    const settings = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID);
    runtime.store.save(PROJECTS_MATTERS_SETTING_ID, settings.revision,
      { ...settings.value, projects: [{ id: 'example', name: 'Example', assets }] });
    const hub = runtime.workspaceHub;
    hub.saveProjectAssets({ projectKey: 'example', ...assets });
    const files = [{ path: 'release.tar', sha256: 'a'.repeat(64) }];
    const delivery = 'Edit code and open a PR';
    const scope = { role: 'branch-write', headBranch: 'feature/approved', baseBranch: 'develop',
      draftOnly: true, allowPush: false, allowedActions: ['gh_pr_create'] };
    for (const [userMessageId, workType, quote, authorization, expected] of [
      ['review', 'review', delivery, { remoteWriteAuthorized: true }, 'read-verify'],
      ['local', 'code-delivery', delivery, {}, 'read-verify'],
      ['remote', 'code-delivery', delivery, { remoteWriteAuthorized: true }, 'branch-write'],
      ['scoped', 'code-delivery', delivery, { remoteGrants: [{ slug: 'org/code', ...scope }] }, 'branch-write'],
      ['draft', 'code-delivery', '请在 org/code 从 feature/approved 到 develop 开一个草稿 PR，不要推送', {}, 'branch-write'],
    ]) {
      const input = { operation: 'new', request: { quote, summary: quote } };
      const origin = { source: 'user', userMessageId, conversationId: 'c', text: quote, at: new Date().toISOString(),
        userContext: { tags: [{ id: 'proj:example', name: 'Example', kind: 'project', contextText: 'Selected' }] },
        offlineSourceExports: files, workType, ...authorization };
      const trusted = runtime.captureWorkspaceOrder(config, { operation: 'submit', input, origin });
      assert.equal(trusted.origin.offlineSourceExports, undefined);
      assert.equal(trusted.origin.remoteWriteAuthorized, undefined);
      assert.equal(trusted.origin.remoteGrants, undefined);
      const result = gateway.submit(input, trusted.origin);
      assert.equal(result.status, 'queued');
      const trigger = 'jarvis:' + result.commandId;
      assert.deepEqual(await runtime.recordWorkspaceOrigin(config, trigger), { offlineSourceExports: files });
      assert.throws(() => runtime.captureWorkspaceOrder(config, { input, origin: { ...origin, userOriginGrant: 'release-merge' } }));
      await runtime.recordWorkspaceOrigin(config, trigger);
      const rows = hub.db.prepare(`SELECT alias,repoId,userOriginGrant FROM work_repo_grants JOIN project_repositories USING(repoId)
        WHERE workRef=? ORDER BY alias`).all(result.workRef);
      assert.deepEqual(rows.map(r => [r.alias, r.userOriginGrant]),
        [['code', expected], ['docs', 'read-verify']], userMessageId);
      const saved = hub.workRepoGrant(result.workRef, rows[0].repoId, result.commandId);
      if (userMessageId === 'scoped' || userMessageId === 'draft') assert.deepEqual(saved, scope);
      else assert.equal(saved.allowPush, userMessageId === 'remote');
      assert.equal(hub.db.prepare('SELECT count(*) n FROM ticket_birth_grants').get().n, 0);
    }
  } finally { ledger.close(); await runtime.close(); }
});

test('only a single-conversation PR-or-later task tag captures a branch-write work grant', async t => {
  const { JarvisRuntime, resolveChatDeliveryAuthority } = await import('../dsh/runtime.mjs');
  const { PROJECTS_MATTERS_SETTING_ID } = await import('../projects-matters.mjs');
  const { GatewayLedger, GatewayService } = await import('../../lib/jarvis-gateway.js');
  const root = directory(t), config = { stateDir: root, instanceId: 'root' };
  const runtime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: root, dataFile: join(root, 'milestone-host.sqlite'), workspaceHub: { dataRoot: join(root, 'milestone-hub'), tmutil: false } });
  const identity = { deploymentId: 'milestone-root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(root, 'jarvis-gateway.sqlite'), identity);
  const gateway = new GatewayService(ledger, { available: () => true, related: () => [] }, identity);
  try {
    const assets = { repositories: [{ alias: 'code', slug: 'org/code', accessMode: 'write' }], sources: [] };
    const setting = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID);
    runtime.store.save(PROJECTS_MATTERS_SETTING_ID, setting.revision,
      { ...setting.value, projects: [{ id: 'example', name: 'Example', assets }] });
    const hub = runtime.workspaceHub;
    hub.saveProjectAssets({ projectKey: 'example', ...assets });
    const binding = runtime.store.initializeSessionBinding();
    const matterSetting = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID);
    const milestones = ['提交待审 PR', '合并 main', '更新生产'];
    runtime.store.save(PROJECTS_MATTERS_SETTING_ID, matterSetting.revision, { ...matterSetting.value,
      matters: [
        ...milestones.map((targetMilestone, index) => ({ id: 'milestone-' + index, kind: 'task',
          title: '交付 ' + targetMilestone, targetMilestone, projectId: 'example', conversationId: binding.conversationId })),
        { id: 'design', kind: 'task', targetMilestone: '方案设计', projectId: 'example', conversationId: binding.conversationId },
        { id: 'demo', kind: 'task', targetMilestone: '交互 Demo', projectId: 'example', conversationId: binding.conversationId },
        { id: 'inquiry', kind: 'inquiry', targetMilestone: '提交待审 PR', projectId: 'example', conversationId: binding.conversationId },
        { id: 'cross-conversation', kind: 'task', targetMilestone: '更新生产', projectId: 'example', conversationId: 'other-conversation' },
      ] });
    const cases = [
      ...milestones.map((targetMilestone, index) => ({ id: 'positive-' + index, tagIds: ['matter:milestone-' + index, 'proj:example'], expected: 'branch-write' })),
      { id: 'design', tagIds: ['matter:design', 'proj:example'], expected: 'read-verify' },
      { id: 'demo', tagIds: ['matter:demo', 'proj:example'], expected: 'read-verify' },
      { id: 'inquiry', tagIds: ['matter:inquiry', 'proj:example'], expected: 'read-verify' },
      { id: 'mixed', tagIds: ['matter:design', 'matter:milestone-0', 'proj:example'], expected: 'read-verify' },
      { id: 'cross', tagIds: ['matter:cross-conversation', 'proj:example'], expected: 'read-verify' },
      { id: 'project-only', tagIds: ['proj:example'], expected: 'read-verify' },
      { id: 'missing', tagIds: ['matter:missing', 'proj:example'], expected: 'read-verify' },
      { id: 'explicit-denial', tagIds: ['matter:milestone-0', 'proj:example'], input: { remoteWriteAuthorized: false }, expected: 'read-verify' },
      { id: 'research', tagIds: ['matter:milestone-0', 'proj:example'],
        text: '[RSI-RESEARCH/' + 'a'.repeat(64) + ']\n请检查结果', expected: 'read-verify' },
      { id: 'explicit-read-grant', tagIds: ['matter:milestone-0', 'proj:example'],
        input: { remoteGrants: [{ role: 'read-verify', slug: 'org/code' }] }, expected: 'read-verify' },
    ];
    for (const item of cases) {
      const text = item.text ?? '请安排工作 ' + item.id;
      const authority = resolveChatDeliveryAuthority(item.input ?? {}, { store: runtime.store, binding,
        requestedTagIds: item.tagIds, text });
      assert.equal(authority.remoteWriteAuthorized, item.expected === 'branch-write' ? true : item.input?.remoteWriteAuthorized,
        item.id);
      const origin = { source: 'user', userMessageId: 'milestone-order-' + item.id, conversationId: binding.conversationId,
        text, at: new Date().toISOString(), userContext: { tags: [{ id: 'proj:example', kind: 'project', name: 'Example' }] },
        ...authority };
      const request = runtime.captureWorkspaceOrder(config, { operation: 'submit',
        input: { operation: 'new', request: { quote: text, summary: text } }, origin });
      const result = gateway.submit(request.input, request.origin);
      assert.equal(result.status, 'queued');
      await runtime.recordWorkspaceOrigin(config, 'jarvis:' + result.commandId);
      const row = hub.db.prepare('SELECT userOriginGrant,remoteGrant FROM work_repo_grants WHERE workRef=? AND originId=?')
        .get(result.workRef, result.commandId);
      assert.equal(row.userOriginGrant, item.expected, item.id);
      const grant = JSON.parse(row.remoteGrant);
      assert.equal(grant.role, item.expected, item.id);
      assert.equal(grant.allowPush, item.expected === 'branch-write', item.id);
      if (item.expected === 'branch-write') {
        for (const action of ['git_push', 'gh_pr_create', 'gh_pr_edit'])
          assert.ok(grant.allowedActions.includes(action), `${item.id}: missing ${action}`);
        assert.equal(grant.allowedActions.includes('gh_pr_merge'), false, item.id);
        assert.equal(grant.allowedActions.includes('prod_deploy'), false, item.id);
      } else assert.deepEqual(grant.allowedActions, [], item.id);
    }
  } finally { ledger.close(); await runtime.close(); }
});

async function registeredProject(t, aliases = ['system']) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sj-registered-')));
  const store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const registry = new RepoRegistry(store.db);
  const broker = new HostRepoBroker({ registry, orgTreeNodes: [{ id: 'dev' }] });
  broker.url = 'http://127.0.0.1:43081';
  const pool = new WarmSlotPool({ store, maxSlots: 1, leaseMs: 600_000 });
  const allocator = new WorkspaceAllocator({ pool, broker });
  t.after(async () => {
    try { await allocator.close(); }
    finally {
      await broker.close();
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const repositories = await Promise.all(aliases.map(alias => source(root, store, alias)));
  for (const repo of repositories) registry.upsertProjectRepository({ projectId: 'demo', ...repo });
  const policy = repoAccessRole => registry.setOrgRepoPolicy({ orgId: 'dev', projectId: 'demo', repoAccessRole });
  policy('branch-write');
  const ticket = id => ({ instanceId: 'dev', ticketId: id, assignmentId: 'A-' + id, workRef: 'JW-' + id,
    originId: 'order-' + id, ticketDir: join(root, id), repositories });
  const issue = t.mock.method(broker, 'issueLease');
  return { store, broker, allocator, pool, repositories, ticket, policy, issue };
}

test('R-05 keeps the original work grant and first ticket grant separate across policy upgrades and new assignments', async t => {
  const { store, allocator, repositories: [repo], ticket, policy, issue } = await registeredProject(t);
  const request = { ...ticket('old'), userOriginGrant: { repoId: repo.repoId, workRef: 'JW-old', role: 'branch-write' } };
  policy('read-verify');
  const first = await allocator.mountTicketSlots(request);
  assert.equal(first.leases[0].repoAccessRole, 'read-verify');
  const firstScope = issue.mock.calls[0].arguments[0].repoRoles[repo.repoId];
  assert.equal(firstScope.userOriginGrant, 'branch-write');
  assert.equal(firstScope.birthRepoGrant, 'read-verify');
  await allocator.releaseTicketWorkspace(request);
  policy('release-merge');
  const next = { ...request, assignmentId: 'A-retry', userOriginGrant: 'release-merge', birthRepoGrant: 'release-merge',
    repositories: [{ ...repo, repoAccessRole: 'release-merge' }] };
  await assert.rejects(allocator.mountTicketSlots({ ...next, originId: 'unrelated-order' }), /最初交办/);
  const resumed = await allocator.remountTicketSlots(next);
  assert.equal(resumed.leases[0].repoAccessRole, 'read-verify');
  const grant = issue.mock.calls.at(-1).arguments[0];
  assert.deepEqual(grant.repoRoles[repo.repoId], firstScope);
  assert.equal(grant.checkPermit({ repoId: repo.repoId, projectId: 'demo', kind: 'git_push', targetRef: 'refs/heads/sj/JW-old/fix' }), false);
  assert.equal(store.db.prepare('SELECT birthRepoGrant FROM ticket_birth_grants WHERE instanceId=? AND ticketId=? AND repoId=?')
    .get(request.instanceId, request.ticketId, repo.repoId).birthRepoGrant, 'read-verify');
  await allocator.releaseTicketWorkspace(next);
  const noGrant = { ...ticket('unconfirmed'), tools: ['read', 'write'] };
  const local = await allocator.mountTicketSlots(noGrant);
  assert.equal(local.leases[0].repoAccessRole, 'branch-write');
  await executeWorkerTool({ ...noGrant, workspace: noGrant.ticketDir, name: 'write', args: { file_path: 'repo/local.txt' },
    skills: [], check() {}, execution: {}, definition: { execute: async args => put(args.file_path, 'private edit') } });
  assert.equal(text(join(local.repo, 'local.txt')), 'private edit');
  const read = issue.mock.calls.at(-1).arguments[0].repoRoles[repo.repoId];
  assert.equal(read.userOriginGrant, 'read-verify');
  assert.equal(read.birthRepoGrant, 'read-verify');
  assert.equal(read.repoAccessRole, 'read-verify');
  assert.equal(read.allowPush, false);
  assert.deepEqual(read.allowedActions, []);
  const push = grant => grant.checkPermit({ orgId: noGrant.instanceId, projectId: 'demo', repoId: repo.repoId,
    kind: 'git_push', targetRef: 'refs/heads/sj/' + grant.workRef + '/' + repo.alias });
  assert.equal(push(issue.mock.calls.at(-1).arguments[0]), false);
  await allocator.releaseTicketWorkspace(noGrant);
  const onlyOrigin = { ...ticket('origin-only'), userOriginGrant: 'branch-write' };
  await allocator.mountTicketSlots(onlyOrigin);
  const noBirth = issue.mock.calls.at(-1).arguments[0];
  assert.equal(noBirth.repoRoles[repo.repoId].birthRepoGrant, 'read-verify');
  assert.equal(push(noBirth), false);
  await allocator.releaseTicketWorkspace(onlyOrigin);
  const onlyBirth = { ...ticket('birth-only'), birthRepoGrant: 'branch-write' };
  await allocator.mountTicketSlots(onlyBirth);
  const noOrigin = issue.mock.calls.at(-1).arguments[0];
  assert.equal(noOrigin.repoRoles[repo.repoId].userOriginGrant, 'read-verify');
  assert.equal(push(noOrigin), false);
  await allocator.releaseTicketWorkspace(onlyBirth);
  const explicit = { ...ticket('explicit'), birthRepoGrant: 'branch-write' };
  store.recordWorkRepoGrant({ ...explicit, repoId: repo.repoId, userOriginGrant: 'branch-write' });
  await allocator.mountTicketSlots(explicit);
  const authorized = issue.mock.calls.at(-1).arguments[0];
  assert.equal(authorized.repoRoles[repo.repoId].repoAccessRole, 'branch-write');
  assert.equal(push(authorized).notPausedOrStopped, true);
  await allocator.releaseTicketWorkspace(explicit);
});

test('DraftScope is bound to one repository and keeps its branch, draft and push restrictions across resume', async t => {
  const { allocator, store, ticket, repositories: [system, skills], issue } = await registeredProject(t, ['system', 'skills']);
  const request = { ...ticket('draft'), birthRepoGrant: 'branch-write', tools: ['read', 'edit'] };
  const scope = { role: 'branch-write', headBranch: 'feature/approved', baseBranch: 'develop',
    draftOnly: true, allowPush: false, allowedActions: ['gh_pr_create'] };
  store.recordWorkRepoGrant({ ...request, repoId: system.repoId, remoteGrant: scope });
  const { leases } = await allocator.mountTicketSlots(request);
  assert.deepEqual(leases.map(lease => lease.repoAccessRole), ['branch-write', 'branch-write']);
  const verify = grant => {
    const role = grant.repoRoles[system.repoId];
    assert.equal(role.boundPrBranch, scope.headBranch);
    assert.equal(role.baseBranch, scope.baseBranch);
    assert.equal(role.allowPush, false);
    assert.equal(role.draftOnly, true);
    assert.deepEqual(role.allowedActions, scope.allowedActions);
    assert.equal(grant.repoRoles[skills.repoId].repoAccessRole, 'read-verify');
    const check = change => grant.checkPermit({ orgId: 'dev', projectId: 'demo', workRef: request.workRef,
      repoId: system.repoId, kind: 'gh_pr_create', draft: true,
      headBranch: scope.headBranch, baseBranch: scope.baseBranch, ...change });
    assert.equal(check({}).notPausedOrStopped, true);
    for (const change of [{ baseBranch: 'main' }, { headBranch: 'other' }, { draft: false },
      { kind: 'git_push', targetRef: 'refs/heads/' + scope.headBranch }, { kind: 'gh_pr_ready' },
      { kind: 'gh_pr_edit' }, { repoId: skills.repoId }]) assert.equal(check(change), false);
  };
  verify(issue.mock.calls.at(-1).arguments[0]);
  await allocator.releaseTicketWorkspace(request);
  const resumed = { ...request, assignmentId: 'A-retry', userOriginGrant: 'branch-write' };
  await allocator.remountTicketSlots(resumed);
  verify(issue.mock.calls.at(-1).arguments[0]);
  await allocator.releaseTicketWorkspace(resumed);
});

test('a release-merge policy carries the verified gate and human grant only to the confirmed repository', async t => {
  const { allocator, repositories, ticket, policy, issue } = await registeredProject(t, ['system', 'skills']);
  policy('release-merge');
  const [system, skills] = repositories;
  const request = ticket('release');
  const proof = { workRef: request.workRef, orgId: request.instanceId, assignmentId: request.assignmentId,
    repoId: system.repoId, headSha: system.commitSha, targetRef: 'refs/heads/main', expiresAt: Date.now() + 120_000 };
  const authorization = { verifiedGateReceipt: { ...proof, verified: true }, humanReleaseGrant: { ...proof, authorized: true },
    repoRoles: { [system.repoId]: { userOriginGrant: 'release-merge', birthRepoGrant: 'release-merge' } } };
  const mounted = await allocator.mountTicketSlots({ ...request, authorization,
    repositories: repositories.map(repo => ({ ...repo, repoAccessRole: 'release-merge' })) });
  assert.deepEqual(mounted.leases.map(lease => lease.repoAccessRole), ['release-merge', 'read-verify']);
  const grant = issue.mock.calls[0].arguments[0];
  const primary = grant.repoRoles[system.repoId], secondary = grant.repoRoles[skills.repoId];
  assert.equal(primary.repoAccessRole, 'release-merge');
  assert.equal(primary.userOriginGrant, 'release-merge');
  assert.equal(primary.birthRepoGrant, 'release-merge');
  assert.deepEqual(primary.verifiedGateReceipt, authorization.verifiedGateReceipt);
  assert.deepEqual(primary.humanReleaseGrant, authorization.humanReleaseGrant);
  assert.equal(secondary.verifiedGateReceipt, undefined);
  assert.equal(secondary.humanReleaseGrant, undefined);
  const merge = repoId => grant.checkPermit({ orgId: 'dev', projectId: 'demo', workRef: request.workRef, repoId,
    kind: 'gh_pr_merge', targetRef: proof.targetRef });
  assert.equal(merge(system.repoId).notPausedOrStopped, true);
  assert.equal(merge(skills.repoId), false);
  await allocator.releaseTicketWorkspace(request);
});

test('one broker permit serves both remotes from the ticket root, renews at 60 seconds and is revoked on close', async t => {
  const { allocator, broker, ticket, repositories, issue } = await registeredProject(t, ['system', 'skills']);
  const revoke = t.mock.method(broker, 'revokeLease');
  const request = { ...ticket('multi'), userOriginGrant: 'branch-write', birthRepoGrant: 'branch-write',
    repositories: repositories.map(repo => ({ ...repo, boundPrBranch: 'pull-' + repo.alias })) };
  await allocator.mountTicketSlots(request);
  const shell = (workdir = '.') => {
    const access = workerShellAccess({ ...request, workspace: request.ticketDir, args: { workdir } });
    try { access.check(); return access.env; }
    finally { access.finish(); }
  };
  const env = shell();
  assert.equal(env.SJ_REPO_ID, undefined);
  assert.equal(issue.mock.callCount(), 1);
  const lease = issue.mock.calls[0].arguments[0];
  assert.deepEqual(lease.allowedRepoIds, repositories.map(repo => repo.repoId));
  assert.deepEqual(Object.keys(lease.repoRoles), lease.allowedRepoIds);
  for (const repo of repositories) {
    const dir = 'repos/' + repo.alias, selected = shell(dir);
    assert.equal(lease.repoRoles[repo.repoId].taskBranch, 'sj/' + request.workRef + '/' + repo.alias);
    assert.equal(lease.repoRoles[repo.repoId].boundPrBranch, 'pull-' + repo.alias);
    assert.equal(selected.SJ_REPO_ID, repo.repoId);
    assert.equal(selected.SJ_REPO_LEASE, env.SJ_REPO_LEASE);
    assert.equal((await gitRun(request.ticketDir, ['-C', dir, 'remote', 'get-url', 'origin'], { env })).trim(), broker.gitUrl(repo.repoId));
    assert.equal(lease.checkPermit({ kind: 'gh_read', repoId: repo.repoId, projectId: 'demo' }).notPausedOrStopped, true);
  }
  const clock = t.mock.method(Date, 'now', () => lease.expiresAt - 60_001);
  let renewed;
  try {
    assert.equal(shell().SJ_REPO_LEASE, env.SJ_REPO_LEASE);
    clock.mock.mockImplementation(() => lease.expiresAt - 60_000);
    renewed = shell().SJ_REPO_LEASE;
    assert.notEqual(renewed, env.SJ_REPO_LEASE);
    assert.equal(shell('repos/skills').SJ_REPO_LEASE, renewed);
    assert.equal(issue.mock.callCount(), 2);
    assert.deepEqual(issue.mock.calls[1].arguments[0].repoRoles, lease.repoRoles);
  } finally { clock.mock.restore(); }
  assert.equal(revoke.mock.callCount(), 0, 'an in-flight command must retain its original token until expiry or unmount');
  assert.equal(lease.checkPermit({}).notPausedOrStopped, true);
  await allocator.close();
  assert.deepEqual(new Set(revoke.mock.calls.map(call => call.arguments[0])), new Set([env.SJ_REPO_LEASE, renewed]));
  assert.ok(revoke.mock.calls.every(call => call.result === true));
  assert.equal(broker.revokeLease(env.SJ_REPO_LEASE), false);
  assert.equal(broker.revokeLease(renewed), false);
  assert.equal(existsSync(join(request.ticketDir, 'repo')), false);
  assert.throws(() => shell());
});

test('R5-P1-07/10 a spaced alias has a distinct stable Git branch and each binding carries the authorized account', async t => {
  const { allocator, broker, issue, repositories, ticket } = await registeredProject(t, ['system', 'ui']);
  const request = { ...ticket('aliases'), userOriginGrant: 'branch-write', birthRepoGrant: 'branch-write' };
  for (const [i, repo] of repositories.entries()) {
    const login = i ? 'secondary' : 'primary';
    const profile = broker.registry.upsertCredentialProfile({ label: login, kind: 'gh-cli',
      accountLogin: login, verifiedPull: true, verifiedPush: true });
    repo.alias = i ? 'my-app' : 'my app';
    broker.registry.upsertProjectRepository({ repoId: repo.repoId, alias: repo.alias, credentialId: profile.id });
  }
  const prefix = 'sj/' + request.workRef + '/my-app';
  const suffix = createHash('sha256').update(repositories[0].repoId).digest('hex').slice(0, 6);
  const branches = [prefix + '-' + suffix, prefix];
  const check = async mount => {
    const grant = issue.mock.calls.at(-1).arguments[0];
    assert.equal(grant.taskBranch, branches[0]);
    assert.deepEqual(mount.taskBranches, branches);
    for (const [i, repo] of repositories.entries()) {
      const { repoId, alias, slug } = repo;
      const branch = branches[i];
      assert.equal(grant.repoRoles[repoId].taskBranch, branch);
      assert.deepEqual(mount.taskBranchBindings.find(item => item.repoId === repoId),
        { repoId, repository: slug, branch, login: i ? 'secondary' : 'primary' });
      assert.equal(await git(join(request.ticketDir, 'repos', alias), 'check-ref-format', '--branch', branch), branch);
      const push = target => grant.checkPermit({ orgId: 'dev', projectId: 'demo', repoId, kind: 'git_push',
        targetRef: 'refs/heads/' + target });
      assert.equal(push(branch).notPausedOrStopped, true);
      assert.equal(push(branches[1 - i]), false);
    }
  };
  await check(await allocator.mountTicketSlots(request));
  await allocator.releaseTicketWorkspace(request);
  await check(await allocator.remountTicketSlots({ ...request, repositories: repositories.toReversed() }));
  assert.equal(issue.mock.callCount(), 2);
});

test('a registered slot uses a lease-scoped Git remote and gh shim that are revoked before return', async t => {
  const { allocator, broker, repositories: [repo], ticket, issue } = await registeredProject(t);
  const identity = ticket('single');
  const { leases } = await allocator.mountTicketSlots(identity);
  const access = workerShellAccess({ ...identity, workspace: identity.ticketDir, args: { workdir: 'repo' } });
  const { env, workdir } = access;
  const grant = issue.mock.calls[0].arguments[0];
  try {
    assert.deepEqual(grant.allowedRepoIds, [repo.repoId]);
    assert.equal(grant.fence, leases[0].fence);
    assert.equal(grant.assignmentId, identity.assignmentId);
    assert.equal(grant.checkPermit({}).notPausedOrStopped, true);
    assert.equal(env.SJ_REPO_ID, repo.repoId);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.ok(existsSync(join(env.PATH.split(delimiter)[0], 'gh')));
    assert.equal((await gitRun(workdir, ['remote', 'get-url', 'origin'], { env })).trim(), broker.gitUrl(repo.repoId));
    assert.equal(text(join(identity.ticketDir, leaseFile)).includes(env.SJ_REPO_LEASE), false);
    assert.equal((await git(repo.hubDir, 'config', '--local', '--list')).includes(broker.url), false);
  } finally { access.finish(); }
  const release = allocator.unmountTicketSlots(identity.ticketDir);
  assert.equal(grant.checkPermit({}), false);
  assert.equal(broker.revokeLease(env.SJ_REPO_LEASE), false);
  await release;
  assert.equal(existsSync(env.GH_CONFIG_DIR), false);
});

// Internal runtime source uses TypeScript constructor parameters. Scope the
// Node 24 transform to each import, including that module's dependencies.
async function runtimeSource(path) {
  const hooks = registerHooks({ load(url, context, next) {
    if (!url.endsWith('.ts')) return next(url, context);
    return { format: 'module', shortCircuit: true,
      source: stripTypeScriptTypes(text(new URL(url)), { mode: 'transform', sourceUrl: url }) };
  } });
  try { return await import(path); }
  finally { hooks.deregister(); }
}

// Exercise the actual Gateway, Core, Worker and SQLite stores. The native model
// is controlled. Its process wire forwards workspace RPCs to a real allocator.
async function workspaceOwner(t, worker, route, { offlineSourceExports, configureExecutor, host, secondary, peer } = {}) {
  const { OriginalProcess } = await runtimeSource('../../src/process-runtime/original-runtime.ts');
  const { controlledNative, routeOriginal, acceptOriginalReview } = await runtimeSource('../../tests/fixtures/native-ports.ts');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sj-owner-')));
  const stateDir = join(root, 'state'), workspace = join(root, 'workspace');
  mkdirSync(stateDir);
  mkdirSync(workspace);
  const store = host?.workspaceHub ?? new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  let allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  const calls = [], instanceId = host ? 'root' : 'dev';
  const controlled = controlledNative(async turn => {
    if (turn.policy.role === 'worker') return worker(turn, fixture);
    if (!turn.text.startsWith('{')) return;
    if (route && JSON.parse(turn.text).kind === 'result_review') return route(turn, fixture);
    await routeOriginal(turn, 'Verify the project version');
  });
  const ticket = () => owner.runtime.store.tickets.list()[0];
  const fixture = { store, ticket, calls, controlled, acceptOriginalReview, stateDir, bindings: [] };
  configureExecutor?.(controlled.native.executor);
  const config = { instanceId, organizationName: 'Development', brainName: 'Development', stateDir, workspace,
    model: { provider: 'controlled', model: 'original' }, workerTools: ['read', 'write'], maxWorkers: 1,
    allowedParents: [], delegationTargets: [] };
  const instances = new Map([[instanceId, { config }]]);
  const repository = await source(root, store, 'system');
  const repositories = secondary ? [repository, await source(root, store, 'ui')] : [repository];
  const project = { id: 'demo', assets: { sources: repositories.map(repo =>
    ({ alias: repo.alias, kind: 'git', localPath: repo.userLocalPath })) } };
  store.saveProjectAssets({ projectKey: project.id, ...project.assets });
  const runtime = host ?? { workspaceHub: store, store: { setting: () => ({ value: { projects: [project] } }) } };
  controlled.native.wire = { peer, async call(method, request, signal) {
    calls.push({ method, ...request });
    const input = { ...request, instanceId };
    if (method === 'prepareTicketWorkspace') {
      assert.deepEqual(request.projectIds, ['demo']);
      if (fixture.rejectPreparation) throw new Error('Project checkout failed');
      const binding = await resolveTicketWorkspace({ runtime, instances, config, input, signal });
      assert.equal(binding.managed, true);
      if (secondary) {
        // Resolve commits locally, then mount with real per-repository credentials.
        // Only GitHub transport is replaced by the PR fixture below.
        const registry = new RepoRegistry(store.db);
        for (const { repoId, alias } of binding.repositories) {
          const accountLogin = alias === 'ui' ? 'secondary' : 'primary';
          const profile = registry.upsertCredentialProfile({ label: accountLogin, kind: 'gh-cli', accountLogin, verifiedPull: true });
          registry.upsertProjectRepository({ repoId, alias, projectId: project.id, slug: 'example/' + alias,
            credentialId: profile.id });
        }
        registry.setOrgRepoPolicy({ orgId: instanceId, projectId: project.id, repoAccessRole: 'read-verify' });
        const broker = binding.broker = new HostRepoBroker({ registry, orgTreeNodes: [{ id: instanceId }] });
        broker.url = 'http://127.0.0.1:43081';
        t.after(() => broker.close());
      }
      fixture.bindings.push(binding);
      return allocator.prepareTicketWorkspace({ ...input, ...binding }, signal);
    }
    assert.equal(method, 'releaseTicketWorkspace');
    return allocator.releaseTicketWorkspace(input);
  } };
  const previous = process.env.SUPERJARVIS_WORKSPACE_PROTOCOL;
  const previousOrigin = process.env.SUPERJARVIS_WORKSPACE_ORIGIN;
  let owner;
  t.after(async () => {
    if (previous === undefined) delete process.env.SUPERJARVIS_WORKSPACE_PROTOCOL;
    else process.env.SUPERJARVIS_WORKSPACE_PROTOCOL = previous;
    if (previousOrigin === undefined) delete process.env.SUPERJARVIS_WORKSPACE_ORIGIN;
    else process.env.SUPERJARVIS_WORKSPACE_ORIGIN = previousOrigin;
    try { await owner?.close(); } finally {
      try { await allocator.close(); } finally {
        if (host) await host.close();
        else store.close();
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
  if (host) {
    const { PROJECTS_MATTERS_SETTING_ID } = await import('../projects-matters.mjs');
    const { ProcessManager } = await import('./manager.mjs');
    const { OrganizationGateway } = await import('../dsh/organization-gateway.mjs');
    const settings = host.store.setting(PROJECTS_MATTERS_SETTING_ID);
    host.store.save(PROJECTS_MATTERS_SETTING_ID, settings.revision,
      { ...settings.value, projects: [{ ...project, name: 'Demo' }] });
    // Keep the real command, work link and ticket databases. Only the
    // process transport and the binding to the current browser are local.
    const manager = { instances, workspaceExportOwner: ProcessManager.prototype.workspaceExportOwner,
      gateway(id, input) {
        assert.equal(id, instanceId);
        const request = host.captureWorkspaceOrder(config, input);
        return owner.gateway.submit(request.input, request.origin);
      } };
    host.gateway.organization = new OrganizationGateway({ manager, dataFile: join(root, 'organization.sqlite'),
      legacy: () => undefined, binding: () => ({ status: 'ready', conversationId: 'local' }) });
    process.env.SUPERJARVIS_WORKSPACE_ORIGIN = '1';
    controlled.native.wire.peer = { call(method, { triggerId, ticketId, assignmentId }) {
      assert.equal(method, 'workspace.recordOrigin');
      return host.recordWorkspaceOrigin(config, triggerId, ticketId && assignmentId ? { ticketId, assignmentId } : undefined);
    } };
  }
  process.env.SUPERJARVIS_WORKSPACE_PROTOCOL = '1';
  fixture.start = async () => {
    if (owner) {
      await allocator.close();
      allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
    }
    owner = fixture.owner = new OriginalProcess(config, { run: assert.fail, cancel: async () => ({ cancelled: true }) },
      { native: controlled.native }, { prepare: assert.fail, cancel: async () => {} });
    await owner.ready;
  };
  await fixture.start();
  const goal = 'Check the version in the project repository.';
  const gateway = host?.gateway.organization ?? owner.gateway;
  const command = await gateway.submit({ operation: 'new', request: { quote: goal, summary: goal } }, {
    conversationId: 'local', userMessageId: 'first', source: 'user', text: goal, at: new Date().toISOString(),
    ...(offlineSourceExports && { offlineSourceExports }),
    userContext: { tags: [{ id: 'proj:demo', kind: 'project', name: 'Demo', contextText: 'Project repository' }] },
  });
  assert.equal(command.status, 'queued', JSON.stringify(command));
  await owner.pump.tick();
  fixture.until = async condition => {
    const limit = Date.now() + 30_000;
    while (!condition()) {
      if (controlled.errors.length) throw controlled.errors[0];
      assert.ok(Date.now() < limit, 'Timed out: ' + condition);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.deepEqual(controlled.errors, []);
  };
  return fixture;
}

test('R4-P0-02 / R5-P1-02 child loss keeps staged A publishable without retiring the newer pause B', async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store });
  try {
    const repo = await source(root, store, 'system');
    const input = { ticketDir: join(root, 'ticket'), instanceId: 'dev', ticketId: 'T', assignmentId: 'A', workRef: 'JW-57' };
    await allocator.mountTicketSlots({ ...input, repositories: [repo] });
    const file = join(input.ticketDir, 'repo', 'version.txt');
    put(file, 'submitted');
    const proof = await allocator.stageTicketWorkspacePublication(input);
    const checkpoint = () => JSON.parse(store.db.prepare('SELECT checkpoint FROM ticket_workspaces WHERE ticketDir=?')
      .get(input.ticketDir).checkpoint);
    const saved = () => store.db.prepare('SELECT repoId,wipRef,wipCommitSha FROM slot_checkpoints WHERE workRef=?')
      .all(input.workRef).map(row => ({ ...row }));
    const [candidate] = saved();
    put(file, 'later unreported edits');
    await allocator.releaseInstance(input.instanceId);
    const [pause] = checkpoint();
    assert.equal(pause.repoId, candidate.repoId);
    assert.notEqual(pause.wipRef, candidate.wipRef);
    assert.notEqual(pause.wipCommitSha, candidate.wipCommitSha);
    assert.equal(saved().length, 2);
    assert.equal(existsSync(file), false);
    assert.equal(store.db.prepare('SELECT state FROM candidate_publication').get().state, 'staged');
    assert.equal(store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
    assert.equal(store.listRevisions(input.workRef).length, 0);
    for (let attempt = 0; attempt < 2; ++attempt) {
      const result = await allocator.commitTicketWorkspacePublication(proof);
      assert.equal(result.managed, true);
      assert.deepEqual(result.codeCoordinates, proof.codeCoordinates);
      assert.equal(await git(repo.hubDir, 'show', result.codeCoordinates[0].headSha + ':version.txt'), 'submitted');
      assert.deepEqual(checkpoint(), [pause]);
      assert.deepEqual(saved(), [{ repoId: repo.repoId, wipRef: pause.wipRef, wipCommitSha: pause.wipCommitSha }]);
      assert.equal(await git(repo.hubDir, 'show', pause.wipRef + ':version.txt'), 'later unreported edits');
    }
    assert.equal(store.listRevisions(input.workRef).length, 1);
    assert.equal(store.db.prepare('SELECT state FROM candidate_publication').get().state, 'committed');
    await allocator.remountTicketSlots({ ...input, repositories: [repo], codeCoordinates: proof.codeCoordinates });
    assert.equal(text(file), 'later unreported edits');
  } finally { await allocator.close(); store.close(); }
});

test('R5-P1-11 preview writes never change the submitted version and only the newer private changes resume', async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store });
  try {
    const repositories = await Promise.all(['system', 'ui'].map(alias => source(root, store, alias)));
    const input = { ticketDir: join(root, 'preview'), instanceId: 'dev', ticketId: 'T', assignmentId: 'A',
      workRef: 'JW-58', repositories };
    const file = alias => join(input.ticketDir, 'repos', alias, 'version.txt');
    const mounted = await allocator.mountTicketSlots(input);
    const ui = repositories[1];
    const version = async proof => {
      const coordinate = proof.codeCoordinates.find(item => item.repoId === ui.repoId);
      return git(ui.hubDir, 'show', coordinate.headSha + ':version.txt');
    };
    put(file('system'), 'backend');
    put(file('ui'), 'first submission');
    const first = await allocator.stageTicketWorkspacePublication(input);
    put(file('ui'), 'preview after first submission');
    const kept = await allocator.commitTicketWorkspacePublication({ ...first, keepMounted: true });
    assert.deepEqual(kept.codeCoordinates, first.codeCoordinates);
    assert.equal(await version(kept), 'first submission');
    assert.equal(text(file('ui')), 'preview after first submission');
    for (const lease of mounted.leases) {
      const repo = repositories.find(item => item.repoId === lease.repoId);
      assert.ok(store.isSlotActive({ ...lease, workRef: input.workRef, projectKey: repo.projectKey }));
    }
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM ticket_slot_links').get().n, 3);

    put(file('ui'), 'second submission');
    const next = await allocator.stageTicketWorkspacePublication(input);
    put(file('ui'), 'private draft after second submission');
    const cleanup = t.mock.method(allocator.pool, 'saveSlotWip');
    const released = await allocator.commitTicketWorkspacePublication({ ...next, keepMounted: false });
    assert.deepEqual(released.codeCoordinates, next.codeCoordinates);
    assert.equal(await version(released), 'second submission');
    assert.equal(cleanup.mock.calls.some(call => call.arguments[0] === mounted.leases.find(l => l.repoId === ui.repoId).leaseId), true);
    assert.equal(existsSync(file('ui')), false);
    assert.equal(store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
    const pending = JSON.parse(store.db.prepare('SELECT checkpoint FROM ticket_workspaces').get().checkpoint);
    assert.deepEqual(pending.map(row => row.repoId), [ui.repoId]);
    assert.equal(await git(ui.hubDir, 'show', pending[0].wipRef + ':version.txt'), 'private draft after second submission');
    // Neither a late acknowledgement for the first report nor a replay of
    // the second may overwrite the newer handoff or consume its private WIP.
    await allocator.commitTicketWorkspacePublication(first);
    await allocator.commitTicketWorkspacePublication(next);
    const latest = JSON.parse(store.db.prepare('SELECT coordinates FROM workspace_code_handoffs').get().coordinates);
    assert.deepEqual(latest.codeCoordinates, next.codeCoordinates);
    await allocator.remountTicketSlots({ ...input, ...latest });
    assert.equal(text(file('system')), 'backend');
    assert.equal(text(file('ui')), 'private draft after second submission');
  } finally { await allocator.close(); store.close(); }
});

test('R6-P1-08 a read-only report cannot retire either sibling when only one changed after staging', async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  try {
    const repositories = await Promise.all(['a', 'b'].map(async alias => ({
      ...await source(root, store, alias), repoAccessRole: 'read-verify', skipInstall: true,
    })));
    const input = { ticketDir: join(root, 'review'), instanceId: 'qa', ticketId: 'T', assignmentId: 'A',
      workRef: 'JW-608', repositories };
    const file = alias => join(input.ticketDir, 'repos', alias, 'review.log');
    const mounted = await allocator.mountTicketSlots(input);
    assert.ok(mounted.leases.every(lease => lease.repoAccessRole === 'read-verify'));
    // A local verifier can write its output even when no code is delivered.
    put(file('b'), 'before staging');
    const proof = await allocator.stageTicketWorkspacePublication(input);
    assert.deepEqual(proof.codeCoordinates, []);
    put(file('a'), 'after staging');
    const result = await allocator.commitTicketWorkspacePublication(proof);
    assert.deepEqual(result.codeCoordinates, []);
    assert.equal(store.db.prepare('SELECT 1 FROM workspace_code_handoffs').get(), undefined);
    assert.equal(existsSync(file('a')), false);
    const saved = JSON.parse(store.db.prepare('SELECT checkpoint FROM ticket_workspaces').get().checkpoint);
    assert.deepEqual(saved.map(row => row.alias).sort(), ['a', 'b']);
    for (const { repoId, wipRef, wipCommitSha } of saved) {
      assert.ok(store.db.prepare('SELECT 1 FROM slot_checkpoints WHERE repoId=? AND wipRef=? AND wipCommitSha=?')
        .get(repoId, wipRef, wipCommitSha));
    }
    await allocator.remountTicketSlots(input);
    assert.equal(text(file('a')), 'after staging');
    assert.equal(text(file('b')), 'before staging');
  } finally { await allocator.close(); store.close(); }
});

test('R6-P1-09/10 releasing a committed preview saves a return to base A and the next report replaces version B', async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  try {
    const repo = await source(root, store, 'system');
    const input = { ticketDir: join(root, 'preview'), instanceId: 'dev', ticketId: 'T', assignmentId: 'A',
      workRef: 'JW-610', repositories: [repo] };
    const { repo: checkout } = await allocator.mountTicketSlots(input);
    const file = join(checkout, 'version.txt'), baseTree = await git(checkout, 'rev-parse', 'HEAD^{tree}');
    put(file, 'submitted B');
    const first = await allocator.stageTicketWorkspacePublication(input);
    const [delivered] = first.codeCoordinates;
    assert.notEqual(delivered.headSha, repo.commitSha);
    assert.notEqual(delivered.treeSha, baseTree);
    await allocator.commitTicketWorkspacePublication({ ...first, keepMounted: true });
    assert.equal(text(file), 'submitted B');
    // The preview restores the original bytes after B has been delivered.
    put(file, 'initial');
    const replay = await allocator.commitTicketWorkspacePublication({ ...first, keepMounted: false });
    assert.equal(replay.released, true);
    assert.deepEqual(replay.codeCoordinates, first.codeCoordinates);
    assert.equal(store.listRevisions(input.workRef).length, 1);
    assert.equal(existsSync(checkout), false);
    assert.equal(store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
    assert.equal(store.db.prepare("SELECT 1 FROM slot_leases WHERE status='leased'").get(), undefined);
    const [saved] = JSON.parse(store.db.prepare('SELECT checkpoint FROM ticket_workspaces').get().checkpoint);
    assert.equal(await git(repo.hubDir, 'show', saved.wipRef + ':version.txt'), 'initial');
    assert.equal(await git(repo.hubDir, 'show', delivered.headSha + ':version.txt'), 'submitted B');

    await allocator.remountTicketSlots({ ...input, codeCoordinates: first.codeCoordinates });
    assert.equal(text(file), 'initial');
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), repo.commitSha);
    const next = await allocator.stageTicketWorkspacePublication(input);
    assert.equal(next.codeCoordinates[0].headSha, repo.commitSha);
    assert.equal(next.codeCoordinates[0].treeSha, baseTree);
    await allocator.commitTicketWorkspacePublication(next);
    const handoff = JSON.parse(store.db.prepare('SELECT coordinates FROM workspace_code_handoffs').get().coordinates);
    assert.deepEqual(handoff.codeCoordinates, next.codeCoordinates);
  } finally { await allocator.close(); store.close(); }
});

async function rebaseWorkspace(t, settings = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sj-rebase-')));
  const store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  t.after(async () => {
    try { await allocator.close(); }
    finally { store.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const repo = { ...await source(root, store, 'system'), defaultBranch: 'main', ...settings };
  const { repoId, alias, commitSha } = repo;
  const request = { instanceId: 'dev', ticketId: 'T', assignmentId: 'A', workRef: 'JW-94',
    ticketDir: join(root, 'dev'), repositories: [repo],
    codeCoordinates: [{ repoId, alias, baseSha: commitSha, headSha: commitSha }] };
  const observe = async (kind, expectedAfter, { reportedPull, ...overrides } = {}) => {
    const ledger = new ExternalOperationLedger(store.db);
    const { operationId } = ledger.prepareOperation({ kind, orgId: request.instanceId, workRef: request.workRef,
      assignmentId: request.assignmentId, repoId, runId: 'run', executionEpoch: 1, authorityRevision: 1,
      idempotencyKey: kind, targetRef: 'refs/heads/feature', expectedBefore: { headSha: null }, expectedAfter, ...overrides });
    ledger.markSubmitted(operationId);
    if (reportedPull) ledger.recordReportedPull(operationId, reportedPull);
    ledger.clearSending(operationId);
    const remote = reportedPull ? { snapshot: expectedAfter, evidence: { number: reportedPull } } : expectedAfter;
    assert.equal((await ledger.reconcileOperation(operationId, () => remote)).state, 'observed');
    return operationId;
  };
  return { repo, store, allocator, request, observe };
}

async function addFileCommit(dir, file) {
  put(join(dir, file), file);
  await git(dir, 'add', file);
  await git(dir, ...author, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
}

function assertRebasedPublication(store, request, baseSha, headSha) {
  const { workRef, assignmentId } = request;
  const row = store.db.prepare('SELECT coordinates FROM workspace_code_handoffs WHERE workRef=? AND assignmentId=?')
    .get(workRef, assignmentId);
  const [handoff] = delegatedVersions(JSON.parse(row.coordinates).codeCoordinates);
  assert.equal(handoff.baseSha, baseSha);
  assert.equal(handoff.headSha, headSha);
  const revision = store.listRevisions(workRef).at(-1);
  assert.equal(revision.baseSha, baseSha);
  assert.equal(revision.taskBaseSha, baseSha);
  assert.equal(revision.parentRevSha, baseSha);
  assert.equal(revision.headSha, headSha);
  assert.deepEqual(revision.changedFiles, ['feature.txt']);
}

test('PR #94 publishes the observed rebased PR base and excludes files added on main', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  await addFileCommit(checkout, 'feature.txt');
  const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
  // The worker fetch does not refresh the host's cached main.
  await git(checkout, 'fetch', repo.userLocalPath, 'main');
  await git(checkout, ...author, 'rebase', 'FETCH_HEAD');
  const headSha = await git(checkout, 'rev-parse', 'HEAD');
  await observe('git_push', { base: 'refs/heads/main', baseSha, headSha });
  await observe('gh_pr_create', { base: 'main', baseSha, headSha });
  const staged = await allocator.stageTicketWorkspacePublication(request);
  assert.equal(staged.codeCoordinates[0].baseSha, baseSha);
  await allocator.commitTicketWorkspacePublication(staged);
  await allocator.commitTicketWorkspacePublication(staged);
  assert.equal(store.listRevisions(request.workRef).length, 1);
  assertRebasedPublication(store, request, baseSha, headSha);
});

for (const registered of [false, true]) {
  test('rebase uses the host-fetched main of a ' + (registered ? 'registered' : 'URL-scoped') + ' remote without operations', async t => {
    const { repo, store, allocator, request } = await rebaseWorkspace(t, { registered, writable: true });
    repo.remoteUrl = pathToFileURL(repo.userLocalPath).href;
    const { repo: checkout } = await allocator.mountTicketSlots(request);
    await addFileCommit(checkout, 'feature.txt');
    const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
    if (registered) {
      const key = createHash('sha256').update(JSON.stringify(repo.repoId)).digest('hex');
      await git(repo.hubDir, 'fetch', repo.remoteUrl, '+refs/heads/*:refs/sj-upstream/' + key + '/*');
    } else {
      assert.equal((await syncRemoteRepo(repo.hubDir, repo.remoteUrl, { branch: 'main' })).headSha, baseSha);
    }
    await git(checkout, ...author, 'rebase', baseSha);
    const headSha = await git(checkout, 'rev-parse', 'HEAD');
    await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
    assertRebasedPublication(store, request, baseSha, headSha);
  });
}

test('a similarly named local branch cannot replace a missing registered upstream ref', async t => {
  const { repo, store, allocator, request } = await rebaseWorkspace(t, { registered: true, writable: true });
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const key = createHash('sha256').update(JSON.stringify(repo.repoId)).digest('hex');
  const ref = 'refs/sj-upstream/' + key + '/main';
  await addFileCommit(checkout, 'local-change.txt');
  await git(checkout, 'branch', ref);
  await addFileCommit(checkout, 'feature.txt');
  const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assert.equal(result.codeCoordinates[0].baseSha, repo.commitSha);
  assert.deepEqual(store.listRevisions(request.workRef)[0].changedFiles, ['feature.txt', 'local-change.txt']);
});

for (const reset of [false, true]) {
  test('resuming a rebased preview ' + (reset ? 'at the original checkout' : 'with private edits'), async t => {
    const { repo, store, allocator, request } = await rebaseWorkspace(t);
    const { repo: checkout } = await allocator.mountTicketSlots(request);
    await addFileCommit(checkout, 'feature.txt');
    const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
    await syncLocalRepo(repo.hubDir, repo.userLocalPath);
    await git(checkout, ...author, 'rebase', baseSha);
    const first = await allocator.stageTicketWorkspacePublication(request);
    await allocator.commitTicketWorkspacePublication({ ...first, keepMounted: true });
    if (reset) await git(checkout, 'reset', '--hard', repo.commitSha);
    else put(join(checkout, 'feature.txt'), 'private edit');
    await allocator.commitTicketWorkspacePublication({ ...first, keepMounted: false });
    assertRebasedPublication(store, request, baseSha, first.codeCoordinates[0].headSha);

    await allocator.remountTicketSlots({ ...request, codeCoordinates: first.codeCoordinates });
    const next = await allocator.stageTicketWorkspacePublication(request);
    await allocator.commitTicketWorkspacePublication(next);
    const [coordinate] = next.codeCoordinates;
    if (reset) {
      assert.equal(coordinate.headSha, repo.commitSha);
      assert.equal(coordinate.baseSha, repo.commitSha);
      assert.equal(store.listRevisions(request.workRef).length, 1);
    } else {
      assert.equal(await git(repo.hubDir, 'show', coordinate.headSha + ':feature.txt'), 'private edit');
      assertRebasedPublication(store, request, baseSha, coordinate.headSha);
    }
  });
}

test('rework rebase replaces the previous commit without changing the first published revision', async t => {
  const { repo, store, allocator, request } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const firstHead = await addFileCommit(checkout, 'feature.txt');
  const first = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assertRebasedPublication(store, request, repo.commitSha, firstHead);
  const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
  await syncLocalRepo(repo.hubDir, repo.userLocalPath);
  const rework = { ...request, assignmentId: 'A2', codeCoordinates: first.codeCoordinates };
  await allocator.mountTicketSlots(rework);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), firstHead);
  await git(checkout, ...author, 'rebase', baseSha);
  const headSha = await git(checkout, 'rev-parse', 'HEAD');
  await assert.rejects(git(checkout, 'merge-base', '--is-ancestor', firstHead, headSha), { code: 1 });
  await allocator.commitTicketWorkspacePublication(await allocator.stageTicketWorkspacePublication(rework));
  assertRebasedPublication(store, rework, baseSha, headSha);
  assert.deepEqual(store.listRevisions(request.workRef).map(r => [r.taskBaseSha, r.headSha]),
    [[repo.commitSha, firstHead], [baseSha, headSha]]);
});

test('merging main into a task excludes upstream files even when main advances again', async t => {
  const { repo, store, allocator, request } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  await addFileCommit(checkout, 'feature.txt');
  const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
  await addFileCommit(repo.userLocalPath, 'later.txt');
  await syncLocalRepo(repo.hubDir, repo.userLocalPath);
  await git(checkout, ...author, 'merge', '--no-edit', baseSha);
  const headSha = await git(checkout, 'rev-parse', 'HEAD');
  await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assertRebasedPublication(store, request, baseSha, headSha);
});

test('an incremental revision and a corrected task base for the same diff survive staged publication and retry', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
  await git(repo.hubDir, 'fetch', repo.userLocalPath, 'main');
  request.codeCoordinates[0].headSha = baseSha;
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const headSha = await addFileCommit(checkout, 'feature.txt');
  const stage = async () => allocator.commitTicketWorkspacePublication({
    ...await allocator.stageTicketWorkspacePublication(request), keepMounted: true,
  });
  const first = await stage();
  assert.equal(first.codeCoordinates[0].baseSha, repo.commitSha);
  const [incremental] = store.listRevisions(request.workRef);
  assert.equal(incremental.baseSha, baseSha);
  assert.equal(incremental.parentRevSha, baseSha);
  assert.equal(incremental.taskBaseSha, repo.commitSha);
  assert.deepEqual(incremental.changedFiles, ['feature.txt']);
  await observe('gh_pr_edit', { base: 'main', baseSha, headSha });
  await stage();
  await stage();
  assert.deepEqual(store.listRevisions(request.workRef).map(r => r.taskBaseSha), [repo.commitSha, baseSha]);
  assertRebasedPublication(store, request, baseSha, headSha);
});

test('an exact push on the granted branch outranks newer operations for other heads and the local tip', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t, {
    remoteGrant: { role: 'branch-write', baseBranch: 'refs/heads/stable' }, birthRepoGrant: 'branch-write',
  });
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  await git(repo.userLocalPath, 'switch', '-c', 'stable');
  const older = await addFileCommit(repo.userLocalPath, 'older.txt');
  await syncLocalRepo(repo.hubDir, repo.userLocalPath);
  const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
  await git(checkout, 'fetch', repo.userLocalPath, 'stable');
  await git(checkout, ...author, 'rebase', baseSha);
  const headSha = await addFileCommit(checkout, 'feature.txt');
  await observe('git_push', { base: 'refs/heads/stable', baseSha, headSha });
  await observe('gh_pr_edit', { base: 'stable', baseSha: older, headSha: baseSha });
  await observe('gh_pr_create', { base: 'main', baseSha: older, headSha });
  await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assertRebasedPublication(store, request, baseSha, headSha);
});

test('the most recent valid observed base still applies after a follow-up local commit', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const older = await addFileCommit(repo.userLocalPath, 'older.txt');
  const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
  await git(checkout, 'fetch', repo.userLocalPath, 'main');
  await git(checkout, ...author, 'rebase', baseSha);
  const pushed = await addFileCommit(checkout, 'feature.txt');
  await observe('git_push', { base: 'main', baseSha: older, headSha: pushed });
  await observe('gh_pr_edit', { base: 'main', baseSha, headSha: pushed });
  put(join(checkout, 'feature.txt'), 'follow-up');
  await git(checkout, ...author, 'commit', '-qam', 'follow-up');
  const headSha = await git(checkout, 'rev-parse', 'HEAD');
  await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assertRebasedPublication(store, request, baseSha, headSha);
});

test('the last exact PR edit can restore the original base despite an earlier create and a newer cached main', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const newer = await addFileCommit(repo.userLocalPath, 'other.txt');
  await syncLocalRepo(repo.hubDir, repo.userLocalPath);
  await git(checkout, ...author, 'rebase', newer);
  const headSha = await addFileCommit(checkout, 'feature.txt');
  await observe('gh_pr_create', { base: 'main', baseSha: newer, headSha });
  await observe('gh_pr_edit', { base: 'refs/heads/main', baseSha: repo.commitSha, headSha });
  const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assert.equal(result.codeCoordinates[0].baseSha, repo.commitSha);
  assert.deepEqual(store.listRevisions(request.workRef)[0].changedFiles, ['feature.txt', 'other.txt']);
});

for (const scope of ['same head', 'same PR with a new head']) {
  test('a follow-up commit respects a PR edit resetting the base for the ' + scope, async t => {
    const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
    const { repo: checkout } = await allocator.mountTicketSlots(request);
    const baseSha = await addFileCommit(checkout, 'first.txt');
    const headSha = await addFileCommit(checkout, 'feature.txt');
    const sameHead = scope === 'same head';
    if (sameHead) await observe('git_push', { base: 'main', baseSha, headSha });
    else await observe('gh_pr_create', { base: 'main', baseSha, headSha, number: 94 });
    const edited = sameHead ? headSha : await addFileCommit(checkout, 'second.txt');
    await observe('gh_pr_edit', { base: 'main', baseSha: repo.commitSha, headSha: edited, prNumber: 94 });
    const final = await addFileCommit(checkout, 'last.txt');
    const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
    assert.equal(result.codeCoordinates[0].baseSha, repo.commitSha);
    const [revision] = store.listRevisions(request.workRef);
    assert.equal(revision.headSha, final);
    assert.equal(revision.taskBaseSha, repo.commitSha);
    assert.deepEqual(revision.changedFiles, ['feature.txt', 'first.txt', 'last.txt', ...(sameHead ? [] : ['second.txt'])]);
  });
}

for (const scenario of ['normal', 'numbered+push', 'evidence+push', 'push after edit']) {
  test('PR #94 links a base reset across prior pushes and edits (' + scenario + ')', async t => {
    const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
    const { repo: checkout } = await allocator.mountTicketSlots(request);
    const baseSha = await addFileCommit(checkout, 'first.txt');
    const headSha = await addFileCommit(checkout, 'feature.txt');
    const ref = 'refs/heads/feature';
    if (scenario.endsWith('+push')) await observe('git_push', { base: 'main', baseSha, headSha, ref });
    const numbered = scenario === 'numbered+push';
    const created = await observe('gh_pr_create', { base: 'main', baseSha, headSha, head: 'feature', applied: true,
      ...(numbered && { number: 94 }) }, { targetRef: 'feature', reportedPull: 94 });
    const row = store.db.prepare('SELECT expectedAfterJson, resultJson FROM external_operations WHERE operationId=?').get(created);
    assert.equal(JSON.parse(row.expectedAfterJson).number, numbered ? 94 : undefined);
    assert.equal(JSON.parse(row.resultJson).evidence.number, 94);

    const edited = await addFileCommit(checkout, 'second.txt');
    const resetByPush = scenario === 'push after edit';
    await observe('gh_pr_edit', { base: 'main', baseSha: resetByPush ? baseSha : repo.commitSha,
      headSha: edited, headRef: 'feature', number: scenario === 'evidence+push' ? '94' : 94, applied: true }, { targetRef: '94' });
    if (resetByPush) await observe('git_push', { base: 'main', baseSha: repo.commitSha, headSha: edited, ref });
    const final = await addFileCommit(checkout, 'last.txt');
    const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
    assert.equal(result.codeCoordinates[0].baseSha, repo.commitSha);
    const [revision] = store.listRevisions(request.workRef);
    assert.equal(revision.headSha, final);
    assert.equal(revision.taskBaseSha, repo.commitSha);
    assert.deepEqual(revision.changedFiles, ['feature.txt', 'first.txt', 'last.txt', 'second.txt']);
  });
}

for (const merged of [false, true]) {
  test('a PR #94 base reset ' + (merged ? 'preserves a PR-less push on a merged sibling' : 'supersedes a PR-less push on an earlier ancestor'), async t => {
    const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
    const { repo: checkout } = await allocator.mountTicketSlots(request);
    const baseSha = await addFileCommit(checkout, 'first.txt');
    const pushed = await addFileCommit(checkout, 'prior.txt');
    await observe('git_push', { base: 'main', baseSha, headSha: pushed });
    if (merged) await git(checkout, 'reset', '--hard', baseSha);
    const headSha = await addFileCommit(checkout, 'feature.txt');
    await observe('gh_pr_create', { base: 'main', baseSha, headSha, head: 'feature', applied: true },
      { targetRef: 'feature', reportedPull: 94 });
    const edited = await addFileCommit(checkout, 'second.txt');
    await observe('gh_pr_edit', { base: 'main', baseSha: repo.commitSha, headSha: edited, number: 94 });
    if (merged) await git(checkout, ...author, 'merge', '--no-edit', pushed);
    const final = await addFileCommit(checkout, 'last.txt');
    const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
    const expectedBase = merged ? baseSha : repo.commitSha;
    const [revision] = store.listRevisions(request.workRef);
    assert.deepEqual(revision.changedFiles,
      ['feature.txt', ...(merged ? [] : ['first.txt']), 'last.txt', 'prior.txt', 'second.txt']);
    assert.equal(result.codeCoordinates[0].baseSha, expectedBase);
    assert.equal(revision.headSha, final);
    assert.equal(revision.baseSha, expectedBase);
    assert.equal(revision.taskBaseSha, expectedBase);
  });
}

test('a follow-up commit ignores a push on a diverged head even if its base is shared', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const baseSha = await addFileCommit(checkout, 'first.txt');
  const headSha = await addFileCommit(checkout, 'discarded.txt');
  await observe('git_push', { base: 'main', baseSha, headSha });
  await git(checkout, 'reset', '--hard', baseSha);
  await addFileCommit(checkout, 'feature.txt');
  const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assert.equal(result.codeCoordinates[0].baseSha, repo.commitSha);
  assert.deepEqual(store.listRevisions(request.workRef)[0].changedFiles, ['feature.txt', 'first.txt']);
});

for (const fresher of ['upstream', 'push']) {
  test('the newer ' + fresher + ' base wins when the push was for another head', async t => {
    const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
    const { repo: checkout } = await allocator.mountTicketSlots(request);
    const older = await addFileCommit(repo.userLocalPath, 'older.txt');
    if (fresher === 'push') await syncLocalRepo(repo.hubDir, repo.userLocalPath);
    const newer = await addFileCommit(repo.userLocalPath, 'other.txt');
    if (fresher === 'upstream') await syncLocalRepo(repo.hubDir, repo.userLocalPath);
    else await git(checkout, 'fetch', repo.userLocalPath, 'main');
    await git(checkout, ...author, 'rebase', newer);
    const pushed = await addFileCommit(checkout, 'feature.txt');
    await observe('git_push', { base: 'main', baseSha: fresher === 'push' ? newer : older, headSha: pushed });
    put(join(checkout, 'feature.txt'), 'second edit');
    await git(checkout, ...author, 'commit', '-qam', 'follow up');
    const headSha = await git(checkout, 'rev-parse', 'HEAD');
    await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
    assertRebasedPublication(store, request, newer, headSha);
  });
}

test('a missing operation base branch cannot authorize a newer base', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const baseSha = await addFileCommit(checkout, 'first.txt');
  const headSha = await addFileCommit(checkout, 'feature.txt');
  await observe('gh_pr_create', { baseSha, headSha });
  const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assert.equal(result.codeCoordinates[0].baseSha, repo.commitSha);
  assert.deepEqual(store.listRevisions(request.workRef)[0].changedFiles, ['feature.txt', 'first.txt']);
});

test('republishing an unchanged head corrects its task base and preserves the mounted identity across retries', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const baseSha = await addFileCommit(repo.userLocalPath, 'other.txt');
  const headSha = await addFileCommit(repo.userLocalPath, 'feature.txt');
  await git(repo.hubDir, 'fetch', repo.userLocalPath, 'main');
  const treeSha = await git(repo.hubDir, 'rev-parse', headSha + '^{tree}');
  request.codeCoordinates[0] = { ...request.codeCoordinates[0], headSha, treeSha, prNumber: 94, branch: 'feature' };
  const prepared = await allocator.prepareTicketWorkspace(request);
  assert.deepEqual(Object.keys(prepared).sort(), ['managed', 'repositories', 'taskBranchBindings', 'taskBranches', 'workRef']);
  await observe('gh_pr_create', { base: 'main', baseSha, headSha });
  const first = await allocator.stageTicketWorkspacePublication(request);
  assert.equal(first.codeCoordinates[0].baseSha, baseSha);
  assert.equal(first.codeCoordinates[0].prNumber, undefined);
  await allocator.commitTicketWorkspacePublication({ ...first, keepMounted: true });
  assertRebasedPublication(store, request, baseSha, headSha);
  const expected = [{ repoId: repo.repoId, baseSha: repo.commitSha, headSha }];
  assert.deepEqual(allocator.mountedCoordinates(request), expected);
  for (const key of ['ticketDir', 'ticketId', 'assignmentId', 'instanceId'])
    assert.equal(allocator.mountedCoordinates({ ...request, [key]: 'other' }), undefined);
  allocator.mountedCoordinates(request)[0].baseSha = baseSha;
  assert.deepEqual(allocator.mountedCoordinates(request), expected);
  await allocator.commitTicketWorkspacePublication(await allocator.stageTicketWorkspacePublication(request));
  assert.equal(allocator.mountedCoordinates(request), undefined);
  assert.equal(store.listRevisions(request.workRef).length, 1);
});

async function resetRebasedPreview({ repo, store, allocator, request }, headSha, existing) {
  await git(repo.hubDir, 'fetch', repo.userLocalPath, 'main');
  if (existing) await store.publishRevision({ workRef: request.workRef, repoKey: repo.projectKey,
    kind: 'git-tree', baseSha: repo.commitSha, headSha });
  request.codeCoordinates[0].headSha = headSha;
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  await git(repo.userLocalPath, 'reset', '--hard', repo.commitSha);
  const newer = await addFileCommit(repo.userLocalPath, 'other.txt');
  await syncLocalRepo(repo.hubDir, repo.userLocalPath);
  await git(checkout, ...author, 'rebase', newer);
  const staged = await allocator.stageTicketWorkspacePublication(request);
  assert.equal(staged.codeCoordinates[0].baseSha, newer);
  await allocator.commitTicketWorkspacePublication({ ...staged, keepMounted: true });
  await git(checkout, 'reset', '--hard', headSha);
  await allocator.commitTicketWorkspacePublication({ ...staged, keepMounted: false });
  return { ...request, codeCoordinates: staged.codeCoordinates };
}

for (const existing of [true, false]) {
  test('restoring a feature head after a rebased preview recovers the diff from ' + (existing ? 'history' : 'upstream'), async t => {
    const workspace = await rebaseWorkspace(t);
    const { repo, store, allocator, request } = workspace;
    const headSha = await addFileCommit(repo.userLocalPath, 'feature.txt');
    const resume = await resetRebasedPreview(workspace, headSha, existing);
    if (existing) await git(repo.hubDir, 'update-ref', '-d', 'refs/sj-local/main');
    await allocator.remountTicketSlots(resume);
    const restored = await allocator.stageTicketWorkspacePublication(request);
    assert.equal(restored.codeCoordinates[0].headSha, headSha);
    assert.equal(restored.codeCoordinates[0].baseSha, repo.commitSha);
    await allocator.commitTicketWorkspacePublication(restored);
    const rows = store.listRevisions(request.workRef);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.filter(r => r.headSha === headSha).map(r => [r.taskBaseSha, r.changedFiles]),
      [[repo.commitSha, ['feature.txt']]]);
  });
}

test('restoring a feature head honors an exact PR edit over history and upstream, including on retry', async t => {
  const workspace = await rebaseWorkspace(t);
  const { repo, store, allocator, request, observe } = workspace;
  const baseSha = await addFileCommit(repo.userLocalPath, 'previous.txt');
  const headSha = await addFileCommit(repo.userLocalPath, 'feature.txt');
  const resume = await resetRebasedPreview(workspace, headSha, true);
  await allocator.remountTicketSlots(resume);
  await observe('gh_pr_edit', { base: 'main', baseSha, headSha });
  const restored = await allocator.stageTicketWorkspacePublication(request);
  assert.equal(restored.codeCoordinates[0].baseSha, baseSha);
  await allocator.commitTicketWorkspacePublication({ ...restored, keepMounted: true });
  assertRebasedPublication(store, request, baseSha, headSha);
  await allocator.commitTicketWorkspacePublication(await allocator.stageTicketWorkspacePublication(request));
  assertRebasedPublication(store, request, baseSha, headSha);
  const rows = store.listRevisions(request.workRef);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter(r => r.headSha === headSha).map(r => r.taskBaseSha), [repo.commitSha, baseSha]);
});

test('a follow-up on the restored checkout keeps its recovered task base after a mounted publication', async t => {
  const workspace = await rebaseWorkspace(t);
  const { repo, store, allocator, request, observe } = workspace;
  const headSha = await addFileCommit(repo.userLocalPath, 'feature.txt');
  const resume = await resetRebasedPreview(workspace, headSha, true);
  const { repo: checkout } = await allocator.remountTicketSlots(resume);
  await observe('gh_pr_edit', { base: 'main', baseSha: repo.commitSha, headSha, number: 94 });
  const first = await allocator.stageTicketWorkspacePublication(resume);
  assert.equal(first.codeCoordinates[0].baseSha, repo.commitSha);
  await allocator.commitTicketWorkspacePublication({ ...first, keepMounted: true });

  const next = await addFileCommit(checkout, 'followup.txt');
  await observe('git_push', { base: 'main', baseSha: repo.commitSha, headSha: next });
  const second = await allocator.stageTicketWorkspacePublication(resume);
  assert.equal(second.codeCoordinates[0].baseSha, repo.commitSha);
  assert.equal(second.codeCoordinates[0].headSha, next);
  await allocator.commitTicketWorkspacePublication(second);
  const revision = store.listRevisions(request.workRef).at(-1);
  assert.equal(revision.taskBaseSha, repo.commitSha);
  assert.equal(revision.parentRevSha, headSha);
  assert.deepEqual(revision.changedFiles, ['followup.txt']);
});

test('rebasing a restored checkout without history follows the new main instead of the old preview', async t => {
  const workspace = await rebaseWorkspace(t);
  const { repo, store, allocator, observe } = workspace;
  const restored = await addFileCommit(repo.userLocalPath, 'restored.txt');
  const resume = await resetRebasedPreview(workspace, restored, false);
  await git(repo.hubDir, 'update-ref', '-d', 'refs/sj-local/main');
  const { repo: checkout } = await allocator.remountTicketSlots(resume);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), restored);
  assert.equal(await allocator.resolveMountedBaseSha({ ...resume, repoId: repo.repoId, headSha: restored }), null);

  const original = await addFileCommit(checkout, 'feature.txt');
  await git(repo.userLocalPath, 'reset', '--hard', restored);
  const baseSha = await addFileCommit(repo.userLocalPath, 'new-main.txt');
  await git(checkout, 'fetch', repo.userLocalPath, 'main');
  await git(checkout, ...author, 'rebase', 'FETCH_HEAD');
  const headSha = await git(checkout, 'rev-parse', 'HEAD');
  assert.notEqual(headSha, original);
  await observe('git_push', { base: 'main', baseSha, headSha });
  const staged = await allocator.stageTicketWorkspacePublication(resume);
  assert.equal(staged.codeCoordinates[0].baseSha, baseSha);
  await allocator.commitTicketWorkspacePublication(staged);
  assertRebasedPublication(store, resume, baseSha, headSha);
});

test('wrong branch, different assignment, divergent base and head itself cannot advance the handoff base', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const intermediate = await addFileCommit(checkout, 'first.txt');
  const headSha = await addFileCommit(checkout, 'feature.txt');
  const divergent = await addFileCommit(repo.userLocalPath, 'other.txt');
  await git(repo.hubDir, 'fetch', repo.userLocalPath, 'main');
  await observe('git_push', { base: 'release', baseSha: intermediate, headSha });
  await observe('gh_pr_edit', { base: 'main', baseSha: intermediate, headSha }, { assignmentId: 'other' });
  await observe('gh_pr_create', { base: 'main', baseSha: divergent, headSha });
  await observe('gh_pr_edit', { base: 'main', baseSha: headSha, headSha }, { idempotencyKey: 'same-head' });
  const result = await allocator.releaseTicketWorkspace({ ...request, outcome: 'completed' });
  assert.equal(result.codeCoordinates[0].baseSha, repo.commitSha);
  const [revision] = store.listRevisions(request.workRef);
  assert.equal(revision.taskBaseSha, repo.commitSha);
  assert.deepEqual(revision.changedFiles, ['feature.txt', 'first.txt']);
});

test('a reset outside the original history fails publication even with an observed ancestor of the new head', async t => {
  const { repo, store, allocator, request, observe } = await rebaseWorkspace(t);
  const { repo: checkout } = await allocator.mountTicketSlots(request);
  const unrelated = await git(checkout, ...author, 'commit-tree', 'HEAD^{tree}', '-m', 'independent root');
  await git(checkout, 'reset', '--hard', unrelated);
  const headSha = await addFileCommit(checkout, 'feature.txt');
  await observe('git_push', { base: 'main', baseSha: unrelated, headSha });
  await assert.rejects(allocator.stageTicketWorkspacePublication(request), /merge-base --is-ancestor/);
  assert.deepEqual(store.listRevisions(request.workRef), []);
  assert.equal(store.db.prepare('SELECT 1 FROM workspace_code_handoffs').get(), undefined);
  assert.equal(store.db.prepare('SELECT 1 FROM candidate_publication').get(), undefined);
});

test('R6-P1-09 only a matching head and explicit matching tree can carry prior PR metadata forward', async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store });
  try {
    const repositories = await Promise.all(['missing', 'head', 'tree', 'exact'].map(alias => source(root, store, alias)));
    const expected = [];
    for (const repo of repositories) {
      const { alias, repoId, slug, commitSha } = repo;
      const treeSha = await git(repo.hubDir, 'rev-parse', commitSha + '^{tree}');
      const current = { repoId, alias, slug, baseSha: commitSha, headSha: commitSha, treeSha };
      repo.coordinate = { ...current, branch: 'old-branch', prNumber: 42 };
      if (alias === 'missing') delete repo.coordinate.treeSha;
      if (alias === 'head') repo.coordinate.headSha = 'a'.repeat(40);
      if (alias === 'tree') repo.coordinate.treeSha = 'b'.repeat(40);
      expected.push(alias === 'exact' ? repo.coordinate : current);
    }
    // Inbound legacy coordinates can omit the tree. Stale local metadata can
    // also survive when a resumed checkout returns to its original revision.
    const input = { ticketDir: join(root, 'versions'), instanceId: 'dev', ticketId: 'T', assignmentId: 'A',
      workRef: 'JW-709', repositories, codeCoordinates: [repositories[0].coordinate] };
    await allocator.mountTicketSlots(input);
    const proof = await allocator.stageTicketWorkspacePublication(input);
    for (const item of expected) assert.deepEqual(proof.codeCoordinates.find(c => c.repoId === item.repoId), item);
    await allocator.commitTicketWorkspacePublication(proof);
  } finally { await allocator.close(); store.close(); }
});

test('R7-P1-06 delivery retires only the writable snapshot and restores the reviewer’s private log', async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  try {
    const a = await source(root, store, 'a'), b = await source(root, store, 'b');
    const input = { ticketDir: join(root, 'mixed'), instanceId: 'dev', ticketId: 'T', assignmentId: 'A',
      workRef: 'JW-706', repositories: [a, { ...b, repoAccessRole: 'read-verify' }] };
    const version = join(input.ticketDir, 'repos', 'a', 'version.txt');
    const log = join(input.ticketDir, 'repos', 'b', 'review.log');
    const { leases } = await allocator.mountTicketSlots(input);
    assert.equal(leases.find(item => item.alias === 'b').repoAccessRole, 'read-verify');
    put(version, 'delivered');
    put(log, 'local review notes');
    const proof = await allocator.stageTicketWorkspacePublication(input);
    await allocator.commitTicketWorkspacePublication(proof);
    const { codeCoordinates } = JSON.parse(store.db.prepare('SELECT coordinates FROM workspace_code_handoffs').get().coordinates);
    const delivery = codeCoordinates.find(c => c.repoId === a.repoId);
    const review = codeCoordinates.find(c => c.repoId === b.repoId);
    assert.notEqual(delivery.headSha, a.commitSha);
    assert.equal(review.headSha, b.commitSha);
    assert.equal(review.treeSha, await git(b.hubDir, 'rev-parse', b.commitSha + '^{tree}'));
    const saved = JSON.parse(store.db.prepare('SELECT checkpoint FROM ticket_workspaces').get().checkpoint);
    assert.deepEqual(saved.map(row => row.repoId), [b.repoId]);
    assert.deepEqual(store.db.prepare('SELECT wipRef FROM slot_checkpoints').all().map(row => row.wipRef), [saved[0].wipRef]);
    assert.equal(await git(b.hubDir, 'show', saved[0].wipRef + ':review.log'), 'local review notes');
    await allocator.remountTicketSlots({ ...input, codeCoordinates });
    assert.equal(text(version), 'delivered');
    assert.equal(text(log), 'local review notes');
    assert.deepEqual(store.listRecoverySlots(), []);
  } finally { await allocator.close(); store.close(); }
});

test('R7-P1-07 a late release cannot stop a newer staged or committed preview on the same mount', async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  try {
    const repo = await source(root, store, 'system');
    const input = { ticketDir: join(root, 'preview'), instanceId: 'dev', ticketId: 'T', assignmentId: 'A',
      workRef: 'JW-707', repositories: [repo] };
    const { leases: [lease], repo: dir } = await allocator.mountTicketSlots(input);
    const file = join(dir, 'version.txt');
    put(file, 'old');
    const old = await allocator.stageTicketWorkspacePublication(input);
    await allocator.commitTicketWorkspacePublication({ ...old, keepMounted: true });
    put(file, 'new');
    const next = await allocator.stageTicketWorkspacePublication(input);
    assert.notEqual(old.codeCoordinates[0].headSha, next.codeCoordinates[0].headSha);
    const retry = async (current, contents) => {
      const result = await allocator.commitTicketWorkspacePublication({ ...old, keepMounted: false });
      assert.equal(result.released, false);
      assert.deepEqual(result.codeCoordinates, old.codeCoordinates);
      assert.deepEqual(JSON.parse(store.db.prepare('SELECT coordinates FROM workspace_code_handoffs').get().coordinates)
        .codeCoordinates, current.codeCoordinates);
      assert.equal(store.db.prepare('SELECT leaseId FROM ticket_slot_links').get().leaseId, lease.leaseId);
      assert.ok(store.isSlotActive({ ...lease, workRef: input.workRef, projectKey: repo.projectKey }));
      assert.equal(store.db.prepare('SELECT 1 FROM ticket_suspend_journal').get(), undefined);
      assert.equal(text(file), contents);
    };
    await retry(old, 'new');
    await allocator.commitTicketWorkspacePublication({ ...next, keepMounted: true });
    put(file, 'preview is still running');
    await retry(next, 'preview is still running');
    const released = await allocator.commitTicketWorkspacePublication({ ...next, keepMounted: false });
    assert.equal(released.released, true);
    assert.equal(existsSync(dir), false);
  } finally { await allocator.close(); store.close(); }
});

for (const legacy of [false, true]) test('R7-P1-08 restart releases the last checkout from its newer safety snapshot ' +
  (legacy ? 'after an older host removed the journal' : 'and keeps the journal through release'), async t => {
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  try {
    const a = await source(root, store, 'a'), b = await source(root, store, 'b');
    const input = { ticketDir: join(root, 'restart'), instanceId: 'dev', ticketId: 'T', assignmentId: 'A',
      workRef: 'JW-708', repositories: [a, b] };
    // Stop an actual host after the first release. The second checkout still
    // contains the private edit, and the committed report must stay unchanged.
    const { proof, leases } = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { SharedTaskStore } from './jarvis/workspace-hub/index.mjs';
      import { WorkspaceAllocator } from './jarvis/process-runtime/slot-workspace-mount.mjs';
      const [dataRoot, input] = JSON.parse(process.argv[1]);
      const host = new WorkspaceAllocator({ store: new SharedTaskStore({ dataRoot, tmutil: false }) });
      const { leases } = await host.mountTicketSlots(input);
      const version = join(input.ticketDir, 'repos', 'b', 'version.txt');
      writeFileSync(version, 'submitted');
      const proof = await host.stageTicketWorkspacePublication(input);
      writeFileSync(version, 'after staging');
      const release = host.pool.releaseSlot.bind(host.pool);
      host.pool.releaseSlot = async (id, options) => {
        if (id === leases.find(lease => lease.alias === 'b').leaseId) return new Promise(() => {});
        await release(id, options);
        process.stdout.write(JSON.stringify({ proof, leases }), () => process.exit(0));
      };
      await host.commitTicketWorkspacePublication(proof);
    `, JSON.stringify([store.dataRoot, input])], { encoding: 'utf8', timeout: 60_000 }));
    const pending = leases.find(lease => lease.alias === 'b');
    const journal = () => store.db.prepare('SELECT releasing,checkpoints FROM ticket_suspend_journal WHERE ticketDir=?')
      .get(input.ticketDir);
    const snapshot = () => JSON.parse(store.db.prepare('SELECT checkpoint FROM ticket_workspaces').get().checkpoint);
    const [after] = snapshot();
    assert.equal(after.wipRef, 'refs/sj/wip/' + input.workRef + '/after-' + proof.candidateId);
    assert.equal(journal().releasing, 1);
    assert.equal(JSON.parse(journal().checkpoints).find(row => row.leaseId === pending.leaseId).wipCommitSha, after.wipCommitSha);
    assert.equal(store.db.prepare('SELECT state FROM candidate_publication').get().state, 'committed');
    assert.equal(store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
    assert.equal(text(join(pending.slotPath, 'version.txt')), 'after staging');
    assert.equal(await git(b.hubDir, 'show', after.wipRef + ':version.txt'), 'after staging');
    if (legacy) store.db.prepare('DELETE FROM ticket_suspend_journal WHERE ticketDir=?').run(input.ticketDir);

    const release = allocator.pool.releaseSlot.bind(allocator.pool);
    const calls = t.mock.method(allocator.pool, 'releaseSlot', async (id, options) => {
      assert.equal(id, pending.leaseId);
      assert.equal(options.saved.wipRef, after.wipRef);
      assert.equal(options.saved.wipCommitSha, after.wipCommitSha);
      const result = await release(id, options);
      if (!legacy) assert.equal(journal().releasing, 1);
      return result;
    });
    const result = await allocator.commitTicketWorkspacePublication(proof);
    assert.equal(calls.mock.callCount(), 1);
    calls.mock.restore();
    assert.deepEqual(result.codeCoordinates, proof.codeCoordinates);
    const submitted = result.codeCoordinates.find(item => item.repoId === b.repoId);
    assert.equal(await git(b.hubDir, 'show', submitted.headSha + ':version.txt'), 'submitted');
    assert.equal(journal(), undefined);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM slot_leases WHERE status='available'").get().n, 2);
    assert.deepEqual(store.listRecoverySlots(), []);
    assert.equal(snapshot()[0].wipCommitSha, after.wipCommitSha);
    await allocator.remountTicketSlots({ ...input, codeCoordinates: proof.codeCoordinates });
    assert.equal(text(join(input.ticketDir, 'repos', 'b', 'version.txt')), 'after staging');
  } finally { await allocator.close(); store.close(); }
});

test('R4-P0-02 startup isolates a corrupt ticket and promotes a durable candidate after its host exits', async t => {
  const h = await workspaceOwner(t, turn => turn.tool('orchestrator_report', { state: 'ready', summary: 'Completed' }));
  await h.until(() => h.ticket()?.ended?.outcome === 'completed');
  await h.controlled.idle();
  const root = directory(t), repo = await source(root, h.store, 'restart');
  const ticket = h.ticket(), assignment = ticket.assignments.at(-1);
  const input = { ticketDir: ticket.execution.directory, instanceId: 'dev', ticketId: ticket.id, assignmentId: assignment.id,
    workRef: h.calls[0].workRef, repositories: [repo] };
  // A separate host owns this lease. Exit after writing the candidate without
  // closing its allocator, leaving the old mount and lease in SQLite.
  const proof = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { SharedTaskStore } from './jarvis/workspace-hub/index.mjs';
    import { WorkspaceAllocator } from './jarvis/process-runtime/slot-workspace-mount.mjs';
    const [dataRoot, input] = JSON.parse(process.argv[1]);
    const host = new WorkspaceAllocator({ store: new SharedTaskStore({ dataRoot, tmutil: false }) });
    await host.mountTicketSlots(input);
    writeFileSync(join(input.ticketDir, 'repo', 'version.txt'), 'before host exit');
    const proof = await host.stageTicketWorkspacePublication(input);
    process.stdout.write(JSON.stringify(proof), () => process.exit(0));
  `, JSON.stringify([h.store.dataRoot, input])], { encoding: 'utf8' }));
  const db = h.owner.runtime.store, key = id => 'process-runtime:workspace-publication:' + id;
  const pending = { ticketId: ticket.id, decisionId: ticket.decisionId, state: 'staged',
    workRef: input.workRef, candidateId: proof.candidateId };
  db.set(key(assignment.id), pending);
  const corrupt = structuredClone(ticket);
  corrupt.id = 'unrecoverable';
  corrupt.assignments.at(-1).id = 'missing';
  db.tickets.save(corrupt);
  db.set(key('missing'), { ...pending, ticketId: corrupt.id, candidateId: 'missing' });
  await h.owner.close();
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM ticket_slot_links').get().n, 1);
  await h.start();
  const recovered = h.owner.runtime.store;
  assert.equal(recovered.get(key('missing')).state, 'staged');
  const error = recovered.get('process-runtime:workspace-recovery-error:missing');
  assert.equal(error.ticketId, corrupt.id);
  assert.match(error.detail, /仓库/);
  assert.equal(recovered.get(key(assignment.id)).state, 'published');
  assert.equal(h.store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
  assert.equal(h.store.db.prepare('SELECT state FROM candidate_publication WHERE candidateId=?').get(proof.candidateId).state, 'committed');
  const version = h.store.listRevisions(input.workRef).find(item => item.headSha === proof.codeCoordinates[0].headSha);
  assert.equal(await git(repo.hubDir, 'show', version.headSha + ':version.txt'), 'before host exit');
});

test('invalid ready reports and rolled back registrations discard both candidates and keep the same writable checkout', async t => {
  const h = await workspaceOwner(t, async (turn, { calls, store, ticket, owner }) => {
    const repo = join(turn.policy.cwd, 'repo');
    const lease = () => store.db.prepare("SELECT leaseId,fence FROM slot_leases WHERE status='leased'").get();
    const original = lease();
    assert.ok(original?.leaseId);
    const ready = { state: 'ready', summary: 'Checked project version.', artifacts: [{ path: 'report.md' }] };
    put(join(turn.policy.cwd, 'project.git.tar'), 'no user export grant');
    for (const report of [{ state: 'ready' }, { ...ready, pr_number: 42 }, ready,
      { ...ready, artifacts: [{ path: 'project.git.tar' }] }]) {
      await assert.rejects(turn.tool('orchestrator_report', report));
      assert.equal(calls.some(row => row.method === 'releaseTicketWorkspace'), false);
      assert.deepEqual(lease(), original);
      assert.equal(ticket().ended, undefined);
      assert.deepEqual(store.listRevisions(calls[0].workRef), []);
      assert.equal(text(join(repo, 'version.txt')), 'initial');
    }
    put(join(repo, 'version.txt'), 'corrected');
    put(join(turn.policy.cwd, 'report.md'), 'Verified corrected version');
    const { runtime, taskFiles } = owner;
    const staged = taskFiles.stageRegistration.bind(taskFiles);
    const steps = [];
    t.mock.method(taskFiles, 'stageRegistration', async input => {
      assert.equal(runtime.store.db.isTransaction, false);
      const files = await staged(input);
      steps.push('stage');
      return {
        commit() {
          assert.equal(runtime.store.db.isTransaction, true);
          assert.equal(store.db.prepare('SELECT state FROM candidate_publication').get().state, 'staged');
          assert.equal(store.listRevisions(calls[0].workRef).length, 0);
          assert.deepEqual(lease(), original);
          steps.push('commit');
          return files.commit();
        },
        discard() {
          assert.equal(runtime.store.db.isTransaction, false);
          steps.push('discard');
          files.discard();
        },
      };
    });
    // Fail after both the real artifact registration and the ticket write,
    // but before the outer transaction commits or publishes any handoff.
    const report = runtime.engine.report.bind(runtime.engine);
    const fault = t.mock.method(runtime.engine, 'report', (...args) => {
      report(...args);
      assert.equal(ticket().ended.outcome, 'completed');
      assert.equal(taskFiles.links('dev', ticket().id).length, 1);
      throw new Error('injected report rollback');
    });
    await assert.rejects(turn.tool('orchestrator_report', ready), /injected report rollback/);
    fault.mock.restore();
    assert.deepEqual(steps, ['stage', 'commit', 'discard']);
    assert.deepEqual(taskFiles.links('dev', ticket().id), []);
    assert.equal(ticket().ended, undefined);
    assert.equal(store.db.prepare('SELECT 1 FROM candidate_publication').get(), undefined);
    assert.equal(store.db.prepare('SELECT 1 FROM workspace_code_handoffs').get(), undefined);
    assert.equal(store.db.prepare('SELECT 1 FROM ticket_slot_links').all().length, 1);
    assert.deepEqual(lease(), original);
    assert.equal(text(join(repo, 'version.txt')), 'corrected');
    put(join(turn.policy.cwd, 'report.md'), 'Final evidence after rollback');
    await turn.tool('orchestrator_report', ready);
    assert.deepEqual(steps, ['stage', 'commit', 'discard', 'stage', 'commit']);
  });
  await h.until(() => h.ticket()?.ended?.outcome === 'completed');
  await h.controlled.idle();
  assert.deepEqual(h.controlled.errors, []);
  assert.deepEqual(h.calls.filter(row => row.publication).map(row => row.publication), ['stage', 'discard', 'stage', 'commit']);
  assert.equal(h.store.db.prepare('SELECT state FROM candidate_publication').get().state, 'committed');
  assert.equal(h.store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
  assert.equal(h.store.listRevisions(h.calls[0].workRef).length, 1);
});

// These local workspace scenarios have no independent QA or quality review.
// A ready worker report publishes its revision but cannot approve its own ticket.
function pendingPullReview(ticket) {
  const assignment = ticket.assignments.at(-1);
  assert.equal(assignment.execution.lastWorkerReport.state, 'ready');
  assert.equal(assignment.report.state, 'waiting');
  assert.equal(assignment.resultReviews.length, 1);
  const [review] = assignment.resultReviews;
  assert.equal(review.summary, assignment.report.summary);
  assert.equal(review.decision, undefined);
  assert.equal(ticket.ended, undefined);
  return review;
}

function reviewOpenPull(turn, { ticket }) {
  const card = JSON.parse(turn.text), current = ticket();
  assert.equal(card.ticket_id, current.id);
  assert.equal(card.assignment_id, current.assignments.at(-1).id);
  assert.equal(card.review_id, pendingPullReview(current).id);
}

test('ready publishes the mounted branch and a later merge closes its PR once while the ticket awaits review', async t => {
  const { ticketBranch, observePull } = await runtimeSource('../../src/sources/github-pull.ts');
  let github, pull;
  const h = await workspaceOwner(t, async (turn, { calls, owner, store, ticket }) => {
    const branch = 'sj/' + calls[0].workRef + '/system';
    assert.deepEqual(ticket().execution.taskBranches, [branch]);
    assert.equal(ticketBranch(ticket(), branch), true);
    assert.equal(ticketBranch(ticket(), 'refs/heads/' + branch), true);
    assert.equal(ticketBranch(ticket(), 'sj/other/system'), false);
    assert.equal(ticketBranch(ticket(), 'agent/' + ticket().execution.name), true);
    const { toolHost } = owner.runtime;
    const repository = 'example/system';
    const user = { login: 'test-worker', id: 2 };
    pull = { number: 42, state: 'open', html_url: 'https://github.com/example/system/pull/42', user,
      head: { repo: { full_name: repository }, sha: 'a'.repeat(40), ref: 'sj/other/system' } };
    // Only the GitHub transport is controlled. Use the real source context,
    // PR ownership checks, thread binding, ticket store and merge observer.
    github = { ...toolHost.github, configured: () => true, deployment: { repository, github: user },
      commands: { withSignal: () => ({ async api(schema, path) {
        assert.equal(path, 'pulls/42');
        return schema.parse(pull);
      } }) } };
    Object.defineProperty(toolHost, 'github', { value: github, configurable: true });
    const ready = { state: 'ready', summary: 'Waiting for the pull request to merge.', pr_number: 42 };
    await assert.rejects(turn.tool('orchestrator_report', ready), /does not belong/);
    assert.equal(calls.some(row => row.publication), false);
    pull.head.ref = branch;
    put(join(turn.policy.cwd, 'repo', 'version.txt'), 'published with open PR');
    const promote = store.promoteWorkspaceRevisions.bind(store);
    t.mock.method(store, 'promoteWorkspaceRevisions', (...args) => {
      assert.equal(owner.runtime.store.db.isTransaction, false);
      pendingPullReview(ticket());
      assert.equal(ticket().follows.some(row => row.thread === 'github:42' && row.own && !row.closed), true);
      assert.equal(ticket().ended, undefined);
      assert.equal(store.db.prepare('SELECT state FROM candidate_publication').get().state, 'staged');
      return promote(...args);
    });
    await turn.tool('orchestrator_report', ready);
  }, reviewOpenPull);
  await h.until(() => h.calls.some(row => row.publication === 'commit'));
  await h.controlled.idle();
  assert.deepEqual(h.controlled.errors, []);
  assert.equal(h.ticket().ended, undefined);
  assert.equal(h.store.db.prepare('SELECT state FROM candidate_publication').get().state, 'committed');
  assert.equal(h.store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
  assert.equal(existsSync(join(h.ticket().execution.directory, 'repo')), false);
  const [revision] = h.store.listRevisions(h.calls[0].workRef);
  assert.equal(await git(join(h.store.dataRoot, 'repos', revision.repoKey + '.git'), 'show', revision.headSha + ':version.txt'), 'published with open PR');
  const review = pendingPullReview(h.ticket());
  const mergedAt = Date.now();
  for (let i = 0; i < 2; i++) {
    await observePull(github, { ...pull, state: 'closed', merged: true, merged_at: new Date(mergedAt + i).toISOString() });
    const followed = h.ticket().follows.filter(row => row.thread === 'github:42');
    assert.equal(followed.length, 1);
    assert.deepEqual(followed[0].closed, { at: new Date(mergedAt).toISOString(), outcome: 'merged' });
    assert.equal(pendingPullReview(h.ticket()).id, review.id);
  }
  assert.equal(h.store.listRevisions(h.calls[0].workRef).length, 1);
  assert.deepEqual(h.calls.filter(row => row.publication).map(row => row.publication), ['stage', 'commit']);
});

test('R4-P1-14/15 R5-P1-10/11 only the bound secondary account owns its PR and preview writes stay private', async t => {
  const { ticketBranch, readTicketPull, observePull, pollSecondaryPulls } = await runtimeSource('../../src/sources/github-pull.ts');
  const job = Promise.withResolvers(), collecting = Promise.withResolvers(), paths = [];
  let github, running = true, merged = false, primary, secondary;
  const h = await workspaceOwner(t, async (turn, { calls, owner, ticket }) => {
    const current = ticket(), branch = 'sj/' + calls[0].workRef + '/ui';
    const repository = 'example/system', user = { login: 'primary', id: 2 };
    assert.equal(current.execution.taskBranchBindings.length, 2);
    assert.deepEqual(Object.fromEntries(current.execution.taskBranchBindings.map(row => [row.repository, row.login])),
      { 'example/system': 'primary', 'example/ui': 'secondary' });
    assert.equal(ticketBranch(current, branch, repository), false);
    assert.equal(ticketBranch(current, 'refs/heads/' + branch, 'Example/UI'), true);
    const pull = slug => ({ number: 42, state: 'open', html_url: 'https://github.com/' + slug + '/pull/42', user,
      base: { repo: { full_name: slug } }, head: { repo: { full_name: slug }, sha: 'a'.repeat(40), ref: branch } });
    primary = pull(repository);
    secondary = pull('example/ui');
    const { toolHost } = owner.runtime;
    github = { ...toolHost.github, configured: () => true, deployment: { repository, github: user },
      config: source => source === 'github' ? { observePulls: true } : undefined,
      commands: { withSignal: () => ({
        api: async (schema, path) => { assert.equal(path, 'pulls/42'); return schema.parse(primary); },
        gh: async args => {
          assert.deepEqual(args, ['api', 'repos/example/ui/pulls/42']);
          paths.push(args[1]);
          return merged ? { ...secondary, state: 'closed', merged } : secondary;
        },
      }) } };
    Object.defineProperty(toolHost, 'github', { value: github, configurable: true });
    const ready = { state: 'ready', summary: 'Preview is running.', pr_number: 42 };
    await assert.rejects(turn.tool('orchestrator_report', { ...ready, repository }), /does not belong/);
    await assert.rejects(turn.tool('orchestrator_report', { ...ready, repository: 'example/ui' }), /does not belong.*secondary/);
    assert.equal(calls.some(row => row.publication), false);
    secondary.user = { login: 'secondary', id: 3 };
    const matched = await readTicketPull(github, current, 42, new AbortController().signal);
    assert.equal(matched.repository, 'example/ui');
    const preview = join(turn.policy.cwd, 'repos', 'ui', 'version.txt');
    put(preview, 'submitted');
    const inspect = owner.runtime.executor.hasActiveHandoffJobs.bind(owner.runtime.executor);
    t.mock.method(owner.runtime.executor, 'hasActiveHandoffJobs', async id => {
      assert.equal(calls.at(-1).publication, 'stage');
      put(preview, 'preview');
      return inspect(id);
    });
    await turn.tool('orchestrator_report', { ...ready, repository: 'example/ui' });
  }, reviewOpenPull, { secondary: true, configureExecutor(executor) {
    executor.runningJobs = async (_, exclude) => running && !exclude?.has('preview') ? [{ id: 'preview', name: 'preview' }] : [];
    executor.collectJob = async (_, task) => {
      collecting.resolve(task.id);
      return job.promise;
    };
    // The native port must not declare a quiet turn while the preview is
    // still running. Its completion reaches the collector before idle.
    executor.untilQuiet = async (_, signal) => {
      if (running) await job.promise;
      await new Promise(resolve => setImmediate(resolve));
      return !signal.aborted && !running;
    };
  } });
  await h.until(() => h.calls.some(call => call.publication === 'commit'));
  await h.controlled.idle();
  assert.deepEqual(h.controlled.errors, []);
  assert.equal(h.calls.find(call => call.publication === 'commit').keepMounted, true);
  assert.equal(h.store.db.prepare('SELECT state FROM candidate_publication').get().state, 'committed');
  assert.equal(h.store.db.prepare('SELECT count(DISTINCT leaseId) AS n FROM ticket_slot_links').get().n, 2);
  const file = join(h.ticket().execution.directory, 'repos', 'ui', 'version.txt');
  assert.equal(text(file), 'preview');
  const revision = h.store.listRevisions(h.calls[0].workRef).find(row => row.sourceBinding.alias === 'ui');
  assert.equal(await git(join(h.store.dataRoot, 'repos', revision.repoKey + '.git'), 'show', revision.headSha + ':version.txt'), 'submitted');
  const follow = () => h.ticket().follows.find(item => item.own && item.thread === 'github-pr:example/ui#42');
  assert.equal(follow().verifiedAuthor, 'secondary');
  await observePull(github, { ...primary, state: 'closed', merged: true });
  assert.equal(follow().closed, undefined);
  assert.equal(h.ticket().ended, undefined);
  await observePull(github, { ...secondary, user: primary.user, state: 'closed', merged: true });
  assert.equal(follow().closed, undefined);
  assert.equal(h.ticket().ended, undefined);
  assert.equal(await collecting.promise, 'preview');
  running = false;
  job.resolve({ name: 'preview', status: 'completed' });
  await h.until(() => !h.store.db.prepare('SELECT 1 FROM ticket_slot_links').get() &&
    !h.store.db.prepare("SELECT 1 FROM slot_leases WHERE status='leased'").get());
  assert.equal(existsSync(file), false);
  assert.equal(h.ticket().ended, undefined);
  merged = true;
  await pollSecondaryPulls(github);
  assert.equal(follow().closed.outcome, 'merged');
  pendingPullReview(h.ticket());
  assert.equal(paths.length, 4);
  assert.deepEqual(h.calls.filter(call => call.publication).map(call => call.publication), ['stage', 'commit']);
});

test('R6-P1-06/07 secondary PR reports and polls use the private reader and survive a deleted author or account rotation', async t => {
  const { claimPull, pollSecondaryPulls, readTicketPull } = await runtimeSource('../../src/sources/github-pull.ts');
  const { UserSchema } = await runtimeSource('../../src/sources/github-trigger.ts');
  const repository = 'example/ui', requests = [], pulls = new Map();
  const peer = { handlers: {}, async call(method, input) {
    assert.equal(method, 'readRepositoryPull');
    requests.push(input);
    return structuredClone(pulls.get(input.number));
  } };
  let github, repoId;
  const h = await workspaceOwner(t, async (turn, { owner, ticket }) => {
    const current = ticket();
    const binding = current.execution.taskBranchBindings.find(row => row.repository === repository);
    assert.equal(binding.login, 'secondary');
    repoId = binding.repoId;
    const { toolHost } = owner.runtime;
    github = { ...toolHost.github, configured: () => true, commands: { withSignal: assert.fail },
      deployment: { repository: 'example/system', github: { login: 'primary' } } };
    Object.defineProperty(toolHost, 'github', { value: github, configurable: true });
    for (const number of [42, 43]) pulls.set(number, {
      number, state: 'open', html_url: 'https://github.com/' + repository + '/pull/' + number,
      user: { login: 'secondary' }, base: { repo: { full_name: repository } },
      head: { ref: binding.branch, sha: 'b'.repeat(40), repo: { full_name: repository } },
    });
    await turn.tool('orchestrator_report', { state: 'ready', summary: 'Ready for review.', repository, pr_number: 42 });
  }, reviewOpenPull, { secondary: true, peer });
  await h.until(() => h.calls.some(row => row.publication === 'commit'));
  await h.controlled.idle();
  assert.equal(h.store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
  const ticketId = h.ticket().id;
  assert.deepEqual(h.controlled.errors, []);
  const request = number => ({ repoId, ticketId, repository, number });
  assert.deepEqual(requests, [request(42)]);
  const second = await readTicketPull(github, h.ticket(), 43, new AbortController().signal, repository);
  assert.equal(claimPull(github, ticketId, second), undefined);
  const follow = number => h.ticket().follows.find(item => item.thread === 'github-pr:example/ui#' + number);
  for (const number of [42, 43]) {
    const saved = follow(number);
    assert.equal(saved.own, true);
    assert.equal(saved.repoId, repoId);
    assert.equal(saved.repository, repository);
    assert.equal(saved.verifiedAuthor, 'secondary');
    assert.equal(saved.role, 'author');
  }

  // A new turn need not retain the old checkout or the account used for the original report.
  const ticket = h.ticket();
  delete ticket.execution.taskBranchBindings;
  h.owner.runtime.store.tickets.save(ticket);
  github.deployment.github.login = 'rotated';
  const closedAt = Date.now();
  Object.assign(pulls.get(42), { state: 'closed', closed_at: new Date(closedAt).toISOString(), user: null });
  assert.equal(UserSchema.parse(pulls.get(42).user).login, 'ghost');
  await pollSecondaryPulls(github);
  assert.equal(follow(42).closed.outcome, 'closed');
  assert.equal(follow(43).closed, undefined);
  assert.equal(h.ticket().ended, undefined);
  Object.assign(pulls.get(43), { state: 'closed', merged: true, merged_at: new Date(closedAt + 1000).toISOString() });
  await pollSecondaryPulls(github);
  assert.equal(follow(43).closed.outcome, 'merged');
  assert.equal(follow(42).closed.outcome, 'closed');
  assert.deepEqual(h.ticket().completionPolicy.requiredPulls, [42, 43].map(prNumber => ({ repoId, prNumber })));
  pendingPullReview(h.ticket());
  assert.deepEqual(requests, [42, 43, 42, 43, 43].map(request));
});

test('R7-P1-04/05 legacy PRs use the host and equal numbers close independently after a primary repository switch', async t => {
  const { claimPull, pollSecondaryPulls, readPull } = await runtimeSource('../../src/sources/github-pull.ts');
  const system = 'example/system', ui = 'example/ui', requests = [], pulls = new Map();
  const peer = { handlers: {}, async call(method, input) {
    assert.equal(method, 'readRepositoryPull');
    requests.push(input);
    return structuredClone(pulls.get(input.repository ?? system));
  } };
  let github;
  const h = await workspaceOwner(t, async (turn, { owner, ticket }) => {
    const { toolHost } = owner.runtime;
    github = { ...toolHost.github, configured: () => true, commands: { withSignal: assert.fail },
      deployment: { repository: system, github: { login: 'primary' } } };
    Object.defineProperty(toolHost, 'github', { value: github, configurable: true });
    for (const { repository, login, branch } of ticket().execution.taskBranchBindings) {
      pulls.set(repository, { number: 42, state: 'open', html_url: 'https://github.com/' + repository + '/pull/42',
        user: { login }, base: { repo: { full_name: repository } },
        head: { ref: branch, sha: 'b'.repeat(40), repo: { full_name: repository } } });
    }
    await turn.tool('orchestrator_report', { state: 'ready', summary: 'Review the changes.', repository: system, pr_number: 42 });
  }, reviewOpenPull, { secondary: true, peer });
  await h.until(() => h.calls.some(row => row.publication === 'commit'));
  await h.controlled.idle();
  const original = h.ticket(), ticketId = original.id, bindings = original.execution.taskBranchBindings;
  assert.deepEqual(h.controlled.errors, []);
  const follow = thread => h.ticket().follows.find(item => item.thread === thread);
  assert.equal(follow('github-pr:example/system#42').repository, system);
  assert.equal(h.store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);

  // An unqualified legacy number cannot borrow today's default repository.
  const systemFollow = follow('github-pr:example/system#42');
  original.follows = [{ thread: 'github:42', own: true }];
  delete original.execution.taskBranchBindings;
  h.owner.runtime.store.tickets.save(original);
  requests.length = 0;
  await assert.rejects(readPull(github, 42), /唯一仓库/);
  assert.deepEqual(requests, []);

  // Restore the original host-verified identity on the numeric thread and
  // its matching grant. No checkout is needed to use the private reader.
  original.follows = [{ ...systemFollow, thread: 'github:42' }];
  const grant = original.pullGrants.find(item => item.thread === systemFollow.thread);
  assert.equal(grant.repoId, systemFollow.repoId);
  assert.equal(grant.repository, system);
  grant.thread = 'github:42';
  h.owner.runtime.store.tickets.save(original);
  assert.equal((await readPull(github, 42)).repository, system);
  const request = repository => ({ ticketId, repository, repoId: bindings.find(row => row.repository === repository).repoId, number: 42 });
  assert.deepEqual(requests, [request(system)]);
  assert.equal(follow('github:42').repository, system);

  // The next run uses UI as the primary repository. The old numeric follow
  // still belongs to system and cannot absorb UI's new binding.
  github.deployment = { repository: ui, github: { login: 'secondary' } };
  const next = h.ticket();
  next.execution.taskBranchBindings = bindings;
  h.owner.runtime.store.tickets.save(next);
  assert.equal(claimPull(github, ticketId, pulls.get(ui)), undefined);
  const uiThread = 'github-pr:example/ui#42';
  assert.equal(follow(uiThread).repoId, bindings.find(item => item.repository === ui).repoId);
  assert.equal(follow('github:42').repository, system);

  const legacy = h.ticket();
  delete legacy.execution.taskBranchBindings;
  h.owner.runtime.store.tickets.save(legacy);
  const now = Date.now();
  Object.assign(pulls.get(ui), { state: 'closed', closed_at: new Date(now).toISOString() });
  await pollSecondaryPulls(github);
  assert.deepEqual(requests.slice(1), [system, ui].map(request));
  assert.equal(follow(uiThread).closed.outcome, 'closed');
  assert.equal(follow('github:42').closed, undefined);
  assert.equal(h.ticket().ended, undefined);
  Object.assign(pulls.get(system), { state: 'closed', merged: true, merged_at: new Date(now + 1000).toISOString() });
  await pollSecondaryPulls(github);
  assert.equal(follow('github:42').closed.outcome, 'merged');
  assert.equal(follow(uiThread).closed.outcome, 'closed');
  assert.deepEqual(requests, [system, system, ui, system].map(request));
  pendingPullReview(h.ticket());
});

test('the persisted user source export grant admits only the approved path and digest of this ticket', async t => {
  const path = 'project.git.tar', checkout = directory(t);
  await git(checkout, 'init', '--quiet', '-b', 'main');
  const bytes = execFileSync('tar', ['-cf', '-', '.git/HEAD'], { cwd: checkout, env: { ...process.env, LC_ALL: 'C', COPYFILE_DISABLE: '1' } });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const offlineSourceExports = [{ path, sha256 }];
  const h = await workspaceOwner(t, async (turn, { ticket, owner, calls }) => {
    const trigger = owner.runtime.store.triggers.get(ticket().origin.triggerId);
    assert.deepEqual(trigger.meta.offlineSourceExports, offlineSourceExports);
    const submit = file => turn.tool('orchestrator_report', { state: 'ready', summary: 'Prepared requested export.', artifacts: [{ path: file }] });
    put(join(turn.policy.cwd, 'other.git.tar'), bytes);
    await assert.rejects(submit('other.git.tar'), { message: repositoryHandoffError });
    put(join(turn.policy.cwd, path), Buffer.concat([bytes, Buffer.from(' changed')]));
    await assert.rejects(submit(path), { message: repositoryHandoffError });
    assert.equal(calls.some(row => row.finalize || row.publication), false);
    put(join(turn.policy.cwd, path), bytes);
    await submit(path);
  }, undefined, { offlineSourceExports });
  await h.until(() => h.ticket()?.ended?.outcome === 'completed');
  await h.controlled.idle();
  assert.deepEqual(h.controlled.errors, []);
  const published = JSON.parse(text(join(h.stateDir, 'task-files.json'))).tasks[h.ticket().id].versions;
  assert.equal(published.length, 1);
  assert.equal(published[0].externalSourceExport, true);
  assert.equal(published[0].assignmentId, h.ticket().assignments[0].id);
  assert.equal(published[0].version.sha256, sha256);
});

test('the authenticated offline-source-exports route grants exactly one existing assignment, path and digest', async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const root = directory(t), routes = new Map();
  const peer = { principal: { kind: 'owner' } };
  const host = new JarvisRuntime({
    on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} },
    connection: { requestRejection: req => req.headers.cookie === 'session' ? undefined : 401,
      browserPeer: peer, admit: () => ({ peer }) },
    webServer: { port: 43080, register(route) { routes.set(route.path, route.handler); } },
  }, { workspace: root, dataFile: join(root, 'host.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } });
  const request = async (url, body, headers) => {
    const result = {};
    await routes.get(body ? '/jarvis/api/works' : '/jarvis/api/repo-registry')({
      method: body ? 'POST' : 'GET', url,
      headers: { host: 'localhost:43080', origin: 'http://localhost:43080', cookie: 'session',
        'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { yield JSON.stringify(body); },
    }, { writeHead(status) { result.status = status; }, end(data) { result.body = JSON.parse(data); } });
    return result;
  };
  const { body: { csrf } } = await request('/jarvis/api/repo-registry');
  assert.ok(csrf);
  const h = await workspaceOwner(t, async (turn, { owner, ticket, calls, stateDir }) => {
    const { workRef } = calls[0], path = 'requested.git.tar';
    // The first pump tick submits the command. A subsequent tick can bind
    // the ticket only after the router has consumed that command.
    const deadline = Date.now() + 8000;
    while (!owner.ledger.work(workRef)?.ticketId && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      await owner.pump.tick();
    }
    assert.equal(owner.ledger.work(workRef)?.ticketId, ticket().id);
    const url = '/jarvis/api/works/' + workRef + '/offline-source-exports';
    const archive = join(turn.policy.cwd, path);
    const bytes = execFileSync('tar', ['-cf', '-', '.git', 'version.txt'], {
      cwd: join(turn.policy.cwd, 'repo'), env: { ...process.env, LC_ALL: 'C', COPYFILE_DISABLE: '1' } });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const body = { offlineSourceExports: [{ path, sha256 }] }, headers = { 'x-jarvis-csrf': csrf };
    const report = file => turn.tool('orchestrator_report', { state: 'ready', summary: 'Requested export', artifacts: [{ path: file }] });
    put(archive, bytes);
    assert.equal((await request(url, body, { ...headers, cookie: '' })).status, 401);
    assert.equal((await request(url, body, { ...headers, origin: 'https://example.com' })).status, 403);
    assert.equal((await request(url, body)).status, 403);
    for (const invalid of ['', '/absolute', 'bad\\path', 'a:b', 'x\0x', 'x//y', 'a/./b', '..', 'a/../b', 'a./b',
      'a /b', 'a.', 'x ', 'x'.repeat(1001)]) {
      const response = await request(url, { offlineSourceExports: [{ path: invalid, sha256 }] }, headers);
      assert.equal(response.status, 400, JSON.stringify(invalid));
    }
    assert.equal((await request(url, { offlineSourceExports: [{ path: 'x'.repeat(1000), sha256 }] }, headers)).status, 200);
    await assert.rejects(report(path), { message: repositoryHandoffError });
    const approved = await request(url, body, headers);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.deepEqual(approved.body, { ok: true, workRef, ...body });
    const trigger = owner.runtime.store.triggers.get(ticket().origin.triggerId);
    assert.equal(trigger.meta.offlineSourceExports, undefined);
    const lookup = execution => host.recordWorkspaceOrigin({ instanceId: 'root', stateDir }, trigger.id, execution);
    const ids = { ticketId: ticket().id, assignmentId: ticket().assignments.at(-1).id };
    assert.deepEqual(await lookup({ ...ids, assignmentId: 'other' }), {});
    assert.deepEqual(await lookup({ ...ids, ticketId: 'other' }), {});
    assert.deepEqual(await lookup(ids), { ...body, exportBinding: { ...ids, triggerId: trigger.id } });
    put(join(turn.policy.cwd, 'other.git.tar'), bytes);
    await assert.rejects(report('other.git.tar'), { message: repositoryHandoffError });
    put(archive, Buffer.concat([bytes, Buffer.from('extra')]));
    await assert.rejects(report(path), { message: repositoryHandoffError });
    put(archive, bytes);
    const scan = owner.taskFiles.stageRegistration.bind(owner.taskFiles);
    const revoke = t.mock.method(owner.taskFiles, 'stageRegistration', async input => {
      const staged = await scan(input);
      assert.equal((await request(url, { offlineSourceExports: [] }, headers)).status, 200);
      return staged;
    });
    await assert.rejects(report(path), { message: repositoryHandoffError });
    revoke.mock.restore();
    assert.equal(ticket().ended, undefined);
    assert.deepEqual(owner.taskFiles.links('root', ticket().id), []);
    assert.equal(calls.at(-1).publication, 'discard');
    assert.equal(existsSync(join(turn.policy.cwd, 'repo')), true);
    const approve = t.mock.method(owner.taskFiles, 'stageRegistration', async input => {
      if (!approve.mock.callCount()) assert.equal((await request(url, body, headers)).status, 200);
      return scan(input);
    });
    await report(path);
    assert.equal(approve.mock.callCount(), 2);
    approve.mock.restore();
    const [item] = JSON.parse(text(join(stateDir, 'task-files.json'))).tasks[ids.ticketId].versions;
    assert.equal(item.assignmentId, ids.assignmentId);
    assert.equal(item.externalSourceExport, true);
    assert.equal(item.version.sha256, sha256);
    assert.equal((await request(url, body, headers)).status, 409);
  }, undefined, { host });
  await h.until(() => h.ticket()?.ended?.outcome === 'completed');
  await h.controlled.idle();
  assert.deepEqual(h.controlled.errors, []);
});

test('workspace publication failure blocks ticket completion until the real Worker retries successfully', async t => {
  const h = await workspaceOwner(t, async (turn, { store, ticket, owner, calls }) => {
    const report = { state: 'ready', summary: 'Project source verified' };
    put(join(turn.policy.cwd, 'repo', 'version.txt'), 'publish-before-completed');
    const publish = store.publishRevision.bind(store);
    const stub = t.mock.method(store, 'publishRevision', async input => {
      assert.equal(ticket().ended, undefined);
      if (stub.mock.callCount() === 0) throw new Error('publication interrupted');
      return publish(input);
    });
    assert.throws(() => owner.runtime.engine.report(ticket().id, report), /仓库版本/);
    await assert.rejects(turn.tool('orchestrator_report', report), /仓库版本/);
    assert.equal(ticket().ended, undefined);
    assert.equal(store.listRevisions(calls[0].workRef).length, 0);
    await turn.tool('orchestrator_report', report);
    assert.equal(stub.mock.callCount(), 2);
  });
  await h.until(() => h.ticket()?.ended?.outcome === 'completed');
  await h.controlled.idle();
  assert.deepEqual(h.controlled.errors, []);
  assert.deepEqual(h.calls.filter(row => row.publication).map(row => row.publication), ['stage', 'stage', 'commit']);
  const { workRef } = h.calls[0];
  const [revision] = h.store.listRevisions(workRef);
  assert.equal(await git(join(h.store.dataRoot, 'repos', revision.repoKey + '.git'), 'show', revision.headSha + ':version.txt'), 'publish-before-completed');
});

test('R5-P1-06 a handoff stays visible through transient subagent stop and workspace release failures', async t => {
  const stop = Promise.withResolvers(), release = Promise.withResolvers();
  let stops = 0, releases = 0;
  const h = await workspaceOwner(t, async (turn, { controlled }) => {
    const wire = controlled.native.wire, call = wire.call.bind(wire);
    t.mock.method(wire, 'call', async (method, request, signal) => {
      if (method === 'releaseTicketWorkspace' && request.saveWipEpoch) {
        if (++releases === 1) throw new Error('Temporary workspace release failure');
        await release.promise;
      }
      return call(method, request, signal);
    });
    put(join(turn.policy.cwd, 'repo', 'draft.txt'), 'preserved');
    await turn.tool('orchestrator_report', { state: 'progress', summary: 'Waiting for review', human_action: 'Review draft?' });
  }, undefined, { configureExecutor(executor) {
    executor.stopSubagents = async () => {
      if (++stops === 1) throw new Error('Temporary subagent stop failure');
      await stop.promise;
    };
  } });
  const tracked = () => h.owner.runtime.executor.left.get(h.ticket().id);
  const active = () => h.store.db.prepare("SELECT leaseId FROM slot_leases WHERE status='leased'").get();
  try {
    await h.until(() => stops >= 2);
    const initial = tracked(), lease = active();
    assert.ok(initial?.scanning && lease);
    assert.equal(releases, 0);
    stop.resolve();
    await h.until(() => releases >= 2);
    assert.equal(tracked(), initial);
    assert.ok(initial.scanning);
    assert.deepEqual(active(), lease);
    release.resolve();
    await h.until(() => !tracked() && !active());
    assert.equal(stops, 2);
    assert.equal(releases, 2);
    assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM slot_checkpoints').get().n, 1);
  } finally {
    stop.resolve();
    release.resolve();
  }
});

test('workspace idle releases WIP, a failed delivery stops retrying and a direct request restores it', async t => {
  const jobs = new Map(['server', 'watcher'].map(name => [name, Promise.withResolvers()]));
  let scans = 0;
  const h = await workspaceOwner(t, async turn => {
    put(join(turn.policy.cwd, 'repo', 'uncommitted.txt'), 'draft');
    await turn.tool('orchestrator_report', { state: 'progress', summary: 'Draft prepared', human_action: 'Confirm this draft?' });
  }, undefined, { configureExecutor(executor) {
    executor.runningJobs = async (_, excluded) => {
      if (excluded && ++scans === 1) throw new Error('Initial handoff inspection interrupted');
      return [...jobs.keys()].filter(id => !excluded?.has(id)).map(id => ({ id, name: id }));
    };
    executor.collectJob = async (_, job) => jobs.get(job.id).promise;
  } });
  const active = () => h.store.db.prepare("SELECT leaseId FROM slot_leases WHERE status='leased'").all();
  const background = () => h.owner.runtime.executor.activity().some(row => row.reasons.includes('background_jobs_left_for_person'));
  const finish = name => {
    jobs.get(name).resolve({ name, status: 'completed' });
    jobs.delete(name);
  };
  await h.until(() => h.ticket()?.attention && background());
  assert.ok(scans >= 2);
  assert.equal(active().length, 1);
  finish('server');
  await h.until(() => h.owner.runtime.executor.left.get(h.ticket().id)?.jobs.size === 1);
  assert.equal(background(), true);
  assert.equal(active().length, 1);
  finish('watcher');
  await h.until(() => h.ticket()?.attention && h.calls.some(row => row.saveWipEpoch) && !active().length);
  assert.equal(background(), false);
  assert.equal(h.owner.runtime.executor.left.has(h.ticket().id), false);
  const worker = h.controlled.deliveries.find(turn => turn.policy.role === 'worker');
  assert.equal(existsSync(join(worker.policy.cwd, 'repo')), false);
  h.rejectPreparation = true;
  h.owner.runtime.engine.note(h.ticket().id, 'Check the draft before the next step.');
  await h.until(() => h.ticket().delivery?.error);
  await h.owner.runtime.effects.idle('delivery');
  assert.match(h.ticket().delivery.error, /Project checkout failed/);
  assert.ok(h.ticket().undelivered.length);
  assert.equal(h.owner.runtime.store.db.prepare("SELECT 1 FROM effect WHERE kind='delivery'").get(), undefined);
  assert.equal(h.calls.filter(row => row.method === 'prepareTicketWorkspace').length, 2);
  assert.equal(active().length, 0);
  h.rejectPreparation = false;
  await h.controlled.api().authorize(worker.sessionId, 'request');
  assert.equal(active().length, 1);
  assert.equal(text(join(worker.policy.cwd, 'repo', 'uncommitted.txt')), 'draft');
  assert.equal(h.calls.filter(row => row.method === 'prepareTicketWorkspace').length, 3);
});

test('workspace reviewed handoff publishes the predecessor before starting the replacement assignment', async t => {
  let starts = 0;
  const h = await workspaceOwner(t, async (turn, { store, calls, bindings }) => {
    const file = join(turn.policy.cwd, 'repo', 'version.txt');
    if (++starts === 1) {
      put(file, 'reviewed');
      await turn.tool('orchestrator_report', { state: 'failed', summary: 'Review the retained version.' });
      return;
    }
    const revisions = store.listRevisions(calls[0].workRef);
    assert.equal(revisions.length, 1);
    assert.equal(bindings.at(-1).codeCoordinates[0].headSha, revisions[0].headSha);
    assert.equal(await git(dirname(file), 'rev-parse', 'HEAD'), revisions[0].headSha);
    assert.equal(text(file), 'reviewed');
    await turn.tool('orchestrator_report', { state: 'ready', summary: 'The reviewed version is now verified.' });
  }, async (turn, { ticket, acceptOriginalReview }) => {
    const card = JSON.parse(turn.text);
    if (card.assignment_id !== ticket().assignments[0].id) return acceptOriginalReview(turn);
    await turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
      decision: { kind: 'continue', summary: 'Check the retained version.', instructions: 'Verify the same project revision.' } });
  });
  await h.until(() => h.ticket()?.assignments[0]?.report?.state === 'failed');
  const ticket = h.ticket();
  h.owner.runtime.engine.stageResultReview(ticket.id, ticket.assignments[0].id, 'version-check', 'Review the retained version.');
  await h.until(() => h.ticket()?.ended?.outcome === 'completed');
  await h.controlled.idle();
  assert.deepEqual(h.controlled.errors, []);
  assert.equal(starts, 2);
  assert.deepEqual(h.calls.filter(row => row.finalize || row.publication === 'commit').map(row => row.assignmentId),
    h.ticket().assignments.map(row => row.id));
});

test('TaskFiles.register rejects repository archives and dependency dumps while keeping normal reports and web demos', async t => {
  const root = directory(t), { TaskFiles } = await runtimeSource('../../src/process-runtime/task-files.ts');
  const files = new TaskFiles(root, root, { assignmentId: () => 'A' });
  const dir = files.directory('T');
  const archive = (name, paths) => {
    const zip = name.endsWith('.zip'), windows = process.platform === 'win32';
    const args = zip && !windows ? ['-q', name, ...paths] : [zip ? '-acf' : '-cf', name, ...paths];
    execFileSync(zip && !windows ? 'zip' : 'tar', args, { cwd: dir, env: { ...process.env, LC_ALL: 'C', COPYFILE_DISABLE: '1' } });
  };
  const hidden = ['TTJF-56.git.tar', 'another.git.tar.gz', 'node_modules.tar', 'src/.git/HEAD',
    'src/.git/objects/ab/123', 'node_modules/pkg/index.js'];
  for (const path of hidden) put(join(dir, path), 'content');
  // .bundle is also a macOS resource extension. Generate real Git data so
  // the test exercises content detection even if the archive is renamed.
  const sourceDir = join(root, 'bundle-source'), bundle = join(dir, 'repo.bundle');
  mkdirSync(sourceDir);
  await git(sourceDir, 'init', '-q', '-b', 'main');
  const exportBundle = async revision => {
    put(join(sourceDir, 'version.txt'), revision);
    await git(sourceDir, 'add', 'version.txt');
    await git(sourceDir, ...author, 'commit', '-qm', revision);
    await git(sourceDir, 'bundle', 'create', bundle, 'HEAD');
  };
  await exportBundle('first');
  put(join(dir, 'renamed.dat'), readFileSync(bundle));
  archive('ordinary.zip', ['src/.git/HEAD']);
  archive('ordinary.tar', ['src/.git/objects/ab/123']);
  archive('packages.zip', ['node_modules/pkg/index.js']);
  assert.match(repositoryHandoffError, /Git 分支.*提交编号.*SHA/);
  for (const path of [...hidden, 'repo.bundle', 'renamed.dat', 'ordinary.zip', 'ordinary.tar', 'packages.zip', 'src/.git', 'node_modules']) {
    assert.throws(() => files.register('T', [{ path }]), { message: repositoryHandoffError }, path);
  }
  const web = ['index.html', 'app.css', 'main.js'];
  for (const path of web) put(join(dir, path), 'demo');
  archive('daily-points-demo.zip', web);
  put(join(dir, 'verification-report.md'), '# Verified');
  put(join(dir, 'screenshot.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const valid = ['daily-points-demo.zip', 'verification-report.md', 'screenshot.png'].map(path => ({ path }));
  assert.deepEqual(files.register('T', valid), valid);
  const digest = createHash('sha256').update(readFileSync(bundle)).digest('hex');
  const authorized = new TaskFiles(root, root, { assignmentId: () => 'A',
    authorizeSourceExport: item => item.path === 'repo.bundle' && item.sha256 === digest && item.ticketId === 'T' && item.assignmentId === 'A' });
  assert.deepEqual(authorized.register('T', [{ path: 'repo.bundle' }]), [{ path: 'repo.bundle' }]);
  await exportBundle('second');
  assert.throws(() => authorized.register('T', [{ path: 'repo.bundle' }]), { message: repositoryHandoffError });
});

// Each organization runs in a separate Node process with its own Gateway,
// Store, native session fixture, DelegationExecutor and private IPC endpoint.
// The model is scripted, but the QA checkout can only obtain a commit through
// its own persisted delegation and the host's original work binding.
async function coordinateOrganization() {
  const { createProcessRuntime } = await import('../../lib/process-runtime.js');
  const { controlledNative, originalText, routeOriginal } = await import('../../tests/fixtures/native-ports.ts');
  const { ProcessPeer } = await import('./ipc.mjs');
  const { gitRun } = await import('../workspace-hub/index.mjs');
  const { join } = await import('node:path');
  const { readFileSync, writeFileSync } = await import('node:fs');
  let owner, controlled, forwarded = false;
  const peer = new ProcessPeer(process, {
    async start(config) {
      const { instanceId, delegationTargets } = config;
      controlled = controlledNative(async turn => {
        if (!turn.text.startsWith('{')) return;
        let card = JSON.parse(turn.text);
        if (turn.policy.role === 'orchestrator') {
          if (instanceId === 'coordinator' && card.kind === 'result_review' && !forwarded) {
            await originalText(turn, card.read);
            await turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id,
              review_id: card.review_id, decision: { kind: 'continue', target_instance_id: 'qa',
                summary: 'Development finished. Independent validation remains.', instructions: 'Read the exact committed version.' } });
            forwarded = true;
          } else await routeOriginal(turn, 'Implement and verify the assigned change', delegationTargets[0]?.instanceId);
          return;
        }
        if (!card.ticket_id && card.read && card.chars) card = JSON.parse(await originalText(turn, card.read));
        if (!card.ticket_id) return;
        const cwd = join(turn.policy.cwd, 'repo');
        if (instanceId === 'dev') {
          await turn.authorize('write');
          writeFileSync(join(cwd, 'version.txt'), 'committed by dev');
          await gitRun(cwd, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.org', 'commit', '-qam', 'candidate']);
        } else await turn.authorize('read');
        const head = (await gitRun(cwd, ['rev-parse', 'HEAD'])).trim();
        await peer.call('observation', { head, content: readFileSync(join(cwd, 'version.txt'), 'utf8'), handoff: card.execution?.handoff ?? [] });
        await turn.tool('orchestrator_report', { state: 'ready', summary: instanceId + ' finished at ' + head });
      });
      controlled.native.wire = { call: (method, value, signal, timeout) => peer.call(method, value, timeout, signal) };
      owner = createProcessRuntime(config, {
        async run(request) {
          await owner.tool({ ...request, name: 'delegation_prepare', args: { summary: 'Implement or verify the original request.' } });
          return { status: 'complete', text: 'Accepted' };
        },
        async cancel() {},
        delegationCatalog: () => peer.call('catalog'),
        taskMaterials: input => peer.call('taskMaterials', input),
        delegate: request => peer.call('delegation.send', request),
      }, { native: controlled.native });
      await owner.ready;
    },
    readiness: () => owner.delegationReadiness(),
    gateway: request => owner.gatewayRequest(request),
    delegation: input => owner.delegation(input),
    'lifecycle.delegation': input => owner.lifecycleDelegation(input),
    async status() {
      if (controlled.errors.length) throw controlled.errors[0];
      const { tickets: [ticket], pid } = await owner.state();
      return { pid, outcome: ticket?.ended?.outcome, reports: ticket?.assignments.map(a => a.report?.summary ?? a.state) };
    },
    close: () => owner?.close({ suspendInFlight: true }),
  });
}

test('R5-P1-05 / R6-P1-04 ProcessManager reconciles Dev’s push and the broker uses the configured secret resolver for Lead’s PR', async t => {
  const { ProcessManager } = await import('./manager.mjs');
  const { ExternalOperationLedger } = await import('../workspace-hub/repo-registry.mjs');
  const { nodeCli } = await import('../../tests/fixtures/node-cli.ts');
  const { duplexPair } = await import('node:stream');
  const { buffer } = await import('node:stream/consumers');
  const { request } = await import('node:http');
  const { once } = await import('node:events');
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const registry = new RepoRegistry(store.db), ledger = new ExternalOperationLedger(store.db);
  const { commitSha: head, userLocalPath } = await source(root, store, 'system');
  const branch = 'sj/JW-1/app', slug = 'example/code', port = 43211, selected = [], resolved = [];
  // Dev lost the reply to its attempted update. The remote still has Lead's original branch tip.
  await git(userLocalPath, 'branch', branch);
  await git(userLocalPath, 'switch', '-qc', 'local-dev');
  await git(userLocalPath, ...author, 'commit', '--allow-empty', '-qm', 'Dev candidate');
  const candidate = await git(userLocalPath, 'rev-parse', 'HEAD');
  const instances = ['dev', 'lead'].map(instanceId => {
    registry.upsertCredentialProfile({ id: instanceId, label: instanceId, accountLogin: instanceId,
      ...(instanceId === 'lead' ? { kind: 'keychain-token', credentialRef: 'test-lead' }
        : { kind: 'gh-cli', cliPath: nodeCli(join(root, 'gh-dev'), 'console.log("fixture-dev")') }),
      verifiedPull: true, verifiedPush: true, checkedAt: Date.now() });
    return { instanceId, stateDir: join(root, 'state', instanceId), workspace: join(root, 'workspace', instanceId),
      model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read', 'write'] };
  });
  registry.upsertProjectRepository({ repoId: 'code', alias: 'code', slug, projectId: 'media', credentialId: 'lead' });
  registry.setOrgRepoPolicy({ orgId: 'lead', projectId: 'media', repoAccessRole: 'branch-write' });
  store.repositories = { registryFor: orgId => Object.assign(Object.create(registry), {
    getProjectRepository: id => ({ ...registry.getProjectRepository(id), credentialId: orgId }),
  }) };
  let broker, pull;
  const runtime = { bindLifecycle() {}, resumeInstance() {}, suspendInstance() {}, workspaceHub: store,
    externalOperationLedger: ledger, async reconcilePendingOperations(open) { broker = await open('lead'); },
    config: { workspaceHub: {
      resolveRepoToken(repo, profile, { orgId }) {
        selected.push([orgId, repo.credentialId, profile.accountLogin]);
        return 'fixture-' + profile.accountLogin;
      },
      secretResolver(profile, { host }) {
        resolved.push([profile.id, profile.credentialRef, host]);
        return 'fixture-' + profile.accountLogin;
      },
    } } };
  // Keep HTTP on a pair of in-memory sockets while exercising the manager's actual broker and RPC.
  t.mock.method(HostRepoBroker.prototype, 'start', async function () { this.url = 'http://127.0.0.1:' + port; });
  const manager = new ProcessManager({}, { rootDir: root, instances }, { lifecycleParticipants: { root: runtime } });
  try {
    await manager.initialization;
    const facts = { slug, credentialId: 'dev', baseSha: head };
    const prior = ledger.prepareOperation({ orgId: 'dev', workRef: 'JW-1', assignmentId: 'a', runId: 'a',
      kind: 'git_push', repoId: 'code', targetRef: 'refs/heads/' + branch, idempotencyKey: 'prior',
      authorityRevision: 12, executionEpoch: 8, expectedBefore: { ...facts, headSha: head }, expectedAfter: { ...facts, headSha: candidate } });
    ledger.markSubmitted(prior.operationId);
    ledger.clearSending(prior.operationId);
    ledger.markUnknown(prior.operationId);
    const revisions = { executionEpoch: 8, topologyRevision: 4, capabilityRevision: 12, repoGrantRevision: 9 };
    const token = broker.issueLease({ ...revisions, orgId: 'lead', assignmentId: 'b', runId: 'b', workRef: 'JW-1',
      fence: 7, taskBranch: branch, userOriginGrant: 'branch-write', birthRepoGrant: 'branch-write',
      allowedRepoIds: ['code'], expiresAt: Date.now() + 180000, checkPermit: () => ({ ...revisions, notPausedOrStopped: true }) });
    const user = { id: 21, login: 'lead' }, repo = { id: 34, full_name: slug, default_branch: 'main', permissions: { push: true } };
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, { headers, method, body }) => {
      const { hostname, pathname } = new URL(url);
      calls.push(pathname);
      if (hostname === 'github.com') {
        return new Response(Buffer.concat([Buffer.from('001e# service=git-upload-pack\n0000'),
          execFileSync('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', userLocalPath])]),
        { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } });
      }
      assert.equal(new Headers(headers).get('authorization'), 'Bearer fixture-lead');
      if (pathname === '/user') return Response.json(user);
      if (pathname === '/repos/' + slug) return Response.json(repo);
      if (pathname.includes('/branches/')) return Response.json({ name: decodeURIComponent(pathname.split('/branches/')[1]), commit: { sha: head } });
      if (pathname.endsWith('/pulls/17')) return Response.json(pull);
      if (pathname.endsWith('/pulls') && method === 'POST') {
        pull = { ...JSON.parse(body), number: 17, html_url: 'https://github.com/' + slug + '/pull/17', state: 'open', user,
          base: { repo, ref: 'main', sha: head }, head: { repo, ref: branch, sha: head } };
        return Response.json(pull);
      }
      if (pathname.endsWith('/pulls')) return Response.json(pull ? [pull] : []);
      assert.fail(pathname);
    });
    const [client, socket] = duplexPair();
    Object.assign(socket, { localAddress: '127.0.0.1', localPort: port });
    broker.createHttpServer().emit('connection', socket);
    const req = request({ hostname: '127.0.0.1', port, path: '/rpc/gh', method: 'POST', createConnection: () => client,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Connection: 'close' } });
    const reply = once(req, 'response');
    req.end(JSON.stringify({ args: ['pr', 'create', '-t', 'Candidate'], repoId: 'code' }));
    const [res] = await reply;
    const result = JSON.parse((await buffer(res)).toString());
    assert.equal(result.code, 0, JSON.stringify({ result, calls, selected }));
    assert.deepEqual(selected, [['dev', 'dev', 'dev']]);
    assert.ok(resolved.length > 0);
    for (const resolution of resolved) assert.deepEqual(resolution, ['lead', 'test-lead', 'github.com']);
    assert.equal(ledger.getOperation(prior.operationId).state, 'not_applied');
    assert.equal(pull.title, 'Candidate');
  } finally { await manager.close(); store.close(); }
});

test('R6-P1-06 / R7-P1-04 the manager resolves legacy and bound PRs with the authorized account after unmount', async t => {
  const { ProcessManager } = await import('./manager.mjs');
  const { fileURLToPath } = await import('node:url');
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const registry = new RepoRegistry(store.db), allocator = new WorkspaceAllocator({ store });
  const owner = { instanceId: 'dev', stateDir: join(root, 'dev', 'state'), workspace: join(root, 'dev', 'work'),
    model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read'] };
  const selected = [], requests = [];
  const runtime = { workspaceHub: store, repoRegistry: registry, bindLifecycle() {}, suspendInstance() {}, resumeInstance() {},
    config: { workspaceHub: { secretResolver(profile) {
      selected.push(profile.id);
      return 'fixture-' + profile.accountLogin;
    } } } };
  const manager = new ProcessManager({}, { rootDir: root, instances: [owner] }, {
    workspaceAllocator: allocator, lifecycleParticipants: { root: runtime },
    entry: fileURLToPath(new URL('./manager-fixture-child.mjs', import.meta.url)),
    nativeFactory: () => null, bridgeFactory: () => ({ close() {}, setCapabilityHold() {} }),
  });
  try {
    await manager.start(owner.instanceId);
    const repos = await Promise.all(['system', 'ui'].map(alias => source(root, store, alias)));
    for (const { repoId, alias, slug } of repos) {
      const login = alias === 'ui' ? 'secondary' : 'primary';
      registry.upsertCredentialProfile({ id: login, label: login, accountLogin: login, kind: 'keychain-token',
        credentialRef: 'test-' + login, verifiedPull: true, checkedAt: Date.now() });
      registry.upsertProjectRepository({ repoId, alias, slug, projectId: 'media', credentialId: login });
    }
    const policy = { orgId: owner.instanceId, projectId: 'media', repoAccessRole: 'read-verify' };
    registry.setOrgRepoPolicy(policy);
    const ticketId = 'T-06', ticketDir = join(owner.workspace, ticketId);
    await allocator.mountTicketSlots({ instanceId: owner.instanceId, ticketId, ticketDir, workRef: 'JW-06',
      assignmentId: 'a', repositories: repos.map(repo => ({ ...repo, repoAccessRole: 'read-verify' })) });
    await allocator.unmountTicketSlots(ticketDir, { saveWipEpoch: 'preview' });
    assert.equal(existsSync(join(ticketDir, 'repo')), false);
    const input = { ticketId, repoId: repos[1].repoId, repository: repos[1].slug, number: 17 };
    const pull = { number: 17, base: { repo: { full_name: input.repository } }, user: null, state: 'closed', merged: true };
    const primary = { ...pull, base: { repo: { full_name: repos[0].slug } } };
    t.mock.method(globalThis, 'fetch', async (url, { headers, method }) => {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, 'https://api.github.com');
      assert.equal(method, 'GET');
      const login = selected.at(-1);
      assert.equal(new Headers(headers).get('authorization'), 'Bearer fixture-' + login);
      requests.push(pathname);
      if (pathname === '/user') return Response.json({ login });
      if (pathname === '/repos/test/ui/pulls/17') return Response.json(pull);
      if (pathname === '/repos/test/system/pulls/17') return Response.json(primary);
      return new Response(null, { status: 404 });
    });
    const read = manager.instances.get(owner.instanceId).peer.handlers.readRepositoryPull;
    assert.deepEqual(await read(input), pull);
    assert.deepEqual(await read({ ...input, number: 18 }), { notFound: true });
    const qualified = { ticketId, repository: 'Test/UI', number: 17 };
    const numeric = { ticketId, number: 17 };
    assert.deepEqual(await read(qualified), pull);
    assert.deepEqual(await read(numeric), primary);
    await assert.rejects(read({ ...qualified, repository: 'test/unbound' }), /权限/);
    await assert.rejects(read({ ...input, ticketId: 'another-ticket' }), /权限/);
    await assert.rejects(read({ ...input, repository: repos[0].slug }), /权限/);
    registry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'none' });
    await assert.rejects(read(input), /权限/);
    await assert.rejects(read(qualified), /权限/);
    await assert.rejects(read(numeric), /权限/);
    assert.deepEqual(selected, ['secondary', 'secondary', 'secondary', 'primary']);
    assert.deepEqual(requests, ['/user', '/repos/test/ui/pulls/17', '/user', '/repos/test/ui/pulls/18',
      '/user', '/repos/test/ui/pulls/17', '/user', '/repos/test/system/pulls/17']);
  } finally { await manager.close(); store.close(); }
});

test('three-tier delegation forwards the exact Dev commit through the coordinator to QA without source archives', async t => {
  const { spawn } = await import('node:child_process');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { ProcessPeer } = await import('./ipc.mjs');
  const { handoffForTicket, resolveTicketWorkspace } = await import('./slot-workspace-mount.mjs');
  const root = directory(t), store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  const local = await source(root, store, 'system');
  const project = { id: local.repoId, assets: { sources: [{ alias: local.alias, kind: 'git', localPath: local.userLocalPath }] } };
  store.saveProjectAssets({ projectKey: project.id, ...project.assets });
  const runtime = { workspaceHub: store, store: { setting: () => ({ value: { projects: [project] } }) } };
  const nodes = new Map(), observed = new Map(), submits = [], lookups = [];
  const parents = { root: null, coordinator: 'root', dev: 'coordinator', qa: 'coordinator' };
  const tree = Object.entries(parents).map(([id, parent]) => ({ id, parent }));
  const tools = id => id === 'qa' ? ['read'] : ['read', 'write'];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|PATH|PATHEXT|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_ALL|TZ)$/i.test(key)));
  try {
    for (const { id, parent } of tree) {
      const config = { instanceId: id, organizationName: id, brainName: id, workspace: join(root, id, 'workspace'),
        stateDir: join(root, id, 'state'), model: { provider: 'controlled', model: 'fixture' }, workerTools: tools(id),
        maxWorkers: 1, allowedParents: parent ? [parent] : [], delegationTargets: tree.filter(item => item.parent === id)
          .map(child => ({ instanceId: child.id, organizationName: child.id, description: 'Assigned work in ' + child.id, tools: tools(child.id) })) };
      mkdirSync(config.workspace, { recursive: true });
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e',
        'await (' + coordinateOrganization.toString() + ')()'], { cwd: import.meta.dirname,
        env: { ...env, SUPERJARVIS_WORKSPACE_PROTOCOL: '1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' });
      const peer = new ProcessPeer(child, {
        async catalog() {
          const targets = config.delegationTargets, readyInstanceIds = [];
          for (const target of targets) if ((await nodes.get(target.instanceId).peer.call('readiness')).ready)
            readyInstanceIds.push(target.instanceId);
          return { targets, readyInstanceIds };
        },
        'delegation.send': request => {
          if (request.operation === 'submit') submits.push(request);
          const method = ['query', 'stop'].includes(request.operation) ? 'lifecycle.delegation' : 'delegation';
          return nodes.get(request.targetInstanceId).peer.call(method, { sourceInstanceId: id, request });
        },
        taskMaterials(input) {
          lookups.push({ id, input });
          const codeCoordinates = handoffForTicket(runtime, config, input, tree, nodes);
          return { requirements: input.declaredRequirements ?? [], facts: [], ...(codeCoordinates && { codeCoordinates }) };
        },
        async prepareTicketWorkspace(input) {
          const signal = AbortSignal.timeout(20_000);
          const binding = await resolveTicketWorkspace({ runtime, instances: nodes, config, input, signal });
          return allocator.prepareTicketWorkspace({ ...input, ...binding, instanceId: id }, signal);
        },
        async releaseTicketWorkspace(input) {
          const result = await allocator.releaseTicketWorkspace({ ...input, instanceId: id });
          if (id === 'dev' && input.publication === 'commit') {
            // A parallel ticket finished later on the same workRef. Choosing
            // the newest row across the entire work would mount the old SHA.
            const decoy = { repoId: local.repoId, alias: local.alias, baseSha: local.commitSha, headSha: local.commitSha };
            store.db.prepare(`INSERT INTO workspace_code_handoffs (workRef,instanceId,ticketId,assignmentId,coordinates)
              SELECT workRef,instanceId,'unrelated-ticket','unrelated-assignment',? FROM workspace_code_handoffs
              WHERE instanceId=? AND ticketId=? AND assignmentId=?`)
              .run(JSON.stringify({ codeCoordinates: [decoy] }), id, input.ticketId, input.assignmentId);
          }
          return { managed: result.managed, candidateId: result.candidateId };
        },
        observation: input => { observed.set(id, input); },
      }, { timeoutMs: 30_000 });
      const exited = new Promise(resolve => child.once('close', resolve));
      nodes.set(id, { config, child, peer, exited });
    }
    await Promise.all([...nodes.values()].map(({ config, peer }) => peer.call('start', config)));
    const quote = 'Change version.txt, commit it, then independently verify that exact version.';
    const order = await nodes.get('root').peer.call('gateway', { operation: 'submit',
      origin: { conversationId: 'conversation', userMessageId: 'message', text: quote, at: new Date().toISOString(),
        source: 'user', userContext: { tags: [{ kind: 'project', id: 'proj:' + project.id, name: 'Demo', contextText: 'Selected project' }] } },
      input: { operation: 'new', request: { quote, summary: quote } } });
    assert.equal(order.status, 'queued');
    let status;
    const deadline = Date.now() + 45_000;
    do {
      await delay(150);
      status = await Promise.all([...nodes.values()].map(node => node.peer.call('status')));
    } while (!status[0].outcome && Date.now() < deadline);
    assert.equal(status[0].outcome, 'completed', JSON.stringify({ status, targets: submits.map(s => s.targetInstanceId), lookups }));
    assert.equal(new Set(status.map(row => row.pid)).size, 4);
    assert.deepEqual(status.map(row => row.outcome), ['completed', 'completed', 'completed', 'completed']);
    assert.ok(store.db.prepare("SELECT 1 FROM workspace_code_handoffs WHERE workRef=? AND ticketId='unrelated-ticket'").get(order.workRef));
    assert.deepEqual(submits.map(s => s.targetInstanceId), ['coordinator', 'dev', 'qa']);
    assert.ok(submits.every(s => !s.taskContext.handoff?.length));
    const qaRequest = submits.at(-1), dev = observed.get('dev'), qa = observed.get('qa');
    const lookup = lookups.find(({ id, input }) => id === 'coordinator' && input.targetInstanceIds?.includes('qa')).input;
    assert.equal(lookup.codeCoordinatesOnly, true);
    assert.deepEqual(lookup.workspaceOrigin, { originInstanceId: 'root', originTriggerId: submits[0].taskContext.source.triggerId });
    assert.deepEqual(qaRequest.path, ['root', 'coordinator']);
    assert.notEqual(dev.head, local.commitSha);
    assert.equal(qaRequest.taskContext.materialRequirements.find(item => item.codeCoordinates).codeCoordinates[0].headSha, dev.head);
    assert.deepEqual(qa, { head: dev.head, content: 'committed by dev', handoff: [] });
    assert.equal(await git(local.userLocalPath, 'rev-parse', 'HEAD'), local.commitSha);
  } finally {
    const results = await Promise.allSettled([...nodes.values()].map(async ({ peer, child, exited }) => {
      try { await peer.call('close', {}, 5000); }
      finally { peer.close(); if (child.exitCode === null) child.kill(); await exited; }
    }));
    try { await allocator.close(); } finally { store.close(); }
    const failed = results.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
  }
});

test('org context tags resolve owned non-external projects with permission scoping, pinning, and cycle safety', async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const { PROJECTS_MATTERS_SETTING_ID } = await import('../projects-matters.mjs');
  const { GatewayLedger, GatewayService } = await import('../../lib/jarvis-gateway.js');
  const { DelegationExecutor, Store } = await import('../../lib/process-runtime.js');
  const { dispatchRepositories } = await import('./slot-workspace-mount.mjs');
  const root = directory(t);
  const liveNodes = [
    { id: 'root', parent: null, instanceId: 'root', workerTools: ['read'] },
    { id: 'dept', parent: 'root', instanceId: 'dept', workerTools: ['read'] },
    { id: 'child', parent: 'dept', instanceId: 'child', workerTools: ['read'] },
    { id: 'ambig-dept', parent: 'root', instanceId: 'ambig-dept', workerTools: ['read'] },
    { id: 'ambig-child', parent: 'ambig-dept', instanceId: 'ambig-child', workerTools: ['read'] },
    { id: 'ext-org', parent: 'root', instanceId: 'ext-org', workerTools: ['read'] },
    { id: 'cycle-a', parent: 'cycle-b', instanceId: 'cycle-a', workerTools: ['read'] },
    { id: 'cycle-b', parent: 'cycle-a', instanceId: 'cycle-b', workerTools: ['read'] },
    { id: 'cycle-local-a', parent: 'cycle-local-b', instanceId: 'cycle-local-a', workerTools: ['read'] },
    { id: 'cycle-local-b', parent: 'cycle-local-a', instanceId: 'cycle-local-b', workerTools: ['read'] },
  ];
  let currentNodes = liveNodes;
  const runtime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: root, dataFile: join(root, 'host.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } },
    { getSystem: () => ({ read: () => ({ nodes: currentNodes }) }) });
  const store = runtime.workspaceHub, registry = runtime.repoRegistry;
  const ownedSrc = await source(root, store, 'owned');
  const deniedSrc = await source(root, store, 'denied');
  const sharedSrc = await source(root, store, 'shared');
  const rootSrc = await source(root, store, 'rootproj');
  const extSrc = await source(root, store, 'external');
  const instances = new Map();
  for (const node of liveNodes) {
    const stateDir = join(root, 'instances', node.id, 'state');
    const workspace = join(root, 'instances', node.id, 'workspace');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    instances.set(node.id, { config: { instanceId: node.id, stateDir, workspace,
      allowedParents: node.parent ? [node.parent] : [], workerTools: node.workerTools } });
  }
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const originConfig = instances.get('root').config;
  const ledger = new GatewayLedger(join(originConfig.stateDir, 'jarvis-gateway.sqlite'), identity);
  const gateway = new GatewayService(ledger, { available: () => true, related: () => [] }, identity);
  try {
    const settings = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID);
    const projects = [
      { id: 'owned-proj', name: 'Owned', defaultOrgId: 'dept',
        assets: { sources: [{ alias: ownedSrc.alias, kind: 'git', localPath: ownedSrc.userLocalPath }] } },
      { id: 'denied-proj', name: 'DeniedSibling', defaultOrgId: 'dept',
        assets: { sources: [{ alias: deniedSrc.alias, kind: 'git', localPath: deniedSrc.userLocalPath }] } },
      { id: 'ambig-1', name: 'Ambig1', defaultOrgId: 'ambig-dept',
        assets: { sources: [{ alias: sharedSrc.alias, kind: 'git', localPath: sharedSrc.userLocalPath }] } },
      { id: 'ambig-2', name: 'Ambig2', defaultOrgId: 'ambig-dept',
        assets: { sources: [{ alias: sharedSrc.alias, kind: 'git', localPath: sharedSrc.userLocalPath }] } },
      { id: 'root-proj', name: 'Root', defaultOrgId: 'root',
        assets: { sources: [{ alias: rootSrc.alias, kind: 'git', localPath: rootSrc.userLocalPath }] } },
      { id: 'ext-proj', name: 'External', mode: 'external', defaultOrgId: 'ext-org',
        assets: { sources: [{ alias: extSrc.alias, kind: 'git', localPath: extSrc.userLocalPath }] } },
      { id: 'cycle-proj', name: 'Cycle', defaultOrgId: 'cycle-b',
        assets: { sources: [{ alias: rootSrc.alias, kind: 'git', localPath: rootSrc.userLocalPath }] } },
      // Cyclic org owning a local-git-only project with no RepoRegistry rows must still fail closed.
      { id: 'cycle-local-proj', name: 'CycleLocal', defaultOrgId: 'cycle-local-b',
        assets: { sources: [{ alias: rootSrc.alias, kind: 'git', localPath: rootSrc.userLocalPath }] } },
    ];
    runtime.store.save(PROJECTS_MATTERS_SETTING_ID, settings.revision, { ...settings.value, projects });
    for (const p of projects) store.saveProjectAssets({ projectKey: p.id, ...p.assets });
    registry.upsertProjectRepository({ repoId: 'repo-owned', projectId: 'owned-proj', alias: ownedSrc.alias,
      slug: ownedSrc.slug, localCheckoutPath: ownedSrc.userLocalPath });
    registry.upsertProjectRepository({ repoId: 'repo-denied', projectId: 'denied-proj', alias: deniedSrc.alias,
      slug: deniedSrc.slug, localCheckoutPath: deniedSrc.userLocalPath });
    registry.upsertProjectRepository({ repoId: 'repo-ambig-1', projectId: 'ambig-1', alias: sharedSrc.alias,
      slug: sharedSrc.slug, localCheckoutPath: sharedSrc.userLocalPath });
    registry.upsertProjectRepository({ repoId: 'repo-ambig-2', projectId: 'ambig-2', alias: sharedSrc.alias,
      slug: 'test/ambig-2', localCheckoutPath: sharedSrc.userLocalPath });
    registry.upsertProjectRepository({ repoId: 'repo-root', projectId: 'root-proj', alias: rootSrc.alias,
      slug: rootSrc.slug, localCheckoutPath: rootSrc.userLocalPath });
    registry.upsertProjectRepository({ repoId: 'repo-ext', projectId: 'ext-proj', alias: extSrc.alias,
      slug: extSrc.slug, localCheckoutPath: extSrc.userLocalPath });
    registry.upsertProjectRepository({ repoId: 'repo-cycle', projectId: 'cycle-proj', alias: rootSrc.alias,
      slug: 'test/cycle', localCheckoutPath: rootSrc.userLocalPath });
    for (const orgId of ['root', 'dept', 'child']) registry.setOrgRepoPolicy({ orgId, projectId: 'owned-proj', repoAccessRole: 'read-verify' });
    for (const orgId of ['root', 'dept']) registry.setOrgRepoPolicy({ orgId, projectId: 'denied-proj', repoAccessRole: 'read-verify' });
    registry.setOrgRepoPolicy({ orgId: 'child', projectId: 'denied-proj', repoAccessRole: 'none' });
    for (const orgId of ['root', 'ambig-dept', 'ambig-child']) {
      registry.setOrgRepoPolicy({ orgId, projectId: 'ambig-1', repoAccessRole: 'read-verify' });
      registry.setOrgRepoPolicy({ orgId, projectId: 'ambig-2', repoAccessRole: 'read-verify' });
    }
    registry.setOrgRepoPolicy({ orgId: 'root', projectId: 'root-proj', repoAccessRole: 'read-verify' });
    for (const orgId of ['root', 'ext-org']) registry.setOrgRepoPolicy({ orgId, projectId: 'ext-proj', repoAccessRole: 'read-verify' });
    registry.setOrgRepoPolicy({ orgId: 'cycle-b', projectId: 'cycle-proj', repoAccessRole: 'read-verify' });
    // Intentionally omit child -> dept from cached repoOwners so recordWorkspaceOrigin must prefer live getSystem().read().nodes.
    runtime.repoOwners = [];
    const localByRepo = new Map([
      ['repo-owned', ownedSrc.userLocalPath], ['repo-denied', deniedSrc.userLocalPath],
      ['repo-ambig-1', sharedSrc.userLocalPath], ['repo-ambig-2', sharedSrc.userLocalPath],
      ['repo-root', rootSrc.userLocalPath], ['repo-ext', extSrc.userLocalPath], ['repo-cycle', rootSrc.userLocalPath],
    ]);
    const broker = {
      url: 'http://127.0.0.1:0',
      gitUrl: repoId => pathToFileURL(localByRepo.get(repoId)).href,
      issueLease: () => 'test-lease-token',
      revokeLease: () => true,
    };

    const submitAndCheck = async (msgId, orgId, tags, { afterRecord } = {}) => {
      const text = 'Read repo for ' + msgId;
      const input = { operation: 'new', request: { quote: text, summary: text } };
      const trusted = runtime.captureWorkspaceOrder(originConfig, { operation: 'submit', input, origin: {
        source: 'user', userMessageId: msgId, conversationId: 'conv', text, at: new Date().toISOString(),
        userContext: { tags },
      } });
      const res = gateway.submit(input, trusted.origin);
      assert.equal(res.status, 'queued');
      const triggerId = 'jarvis:' + res.commandId;
      await runtime.recordWorkspaceOrigin(originConfig, triggerId);
      await afterRecord?.(res.workRef);
      const dispatch = dispatchRepositories(runtime, originConfig, triggerId, orgId, currentNodes, registry);
      const childConfig = instances.get(orgId).config;
      const ticketDir = join(root, 'tickets', msgId);
      mkdirSync(ticketDir, { recursive: true });
      const ownerStore = new Store(join(childConfig.stateDir, 'orchestrator.sqlite'));
      try {
        const now = new Date().toISOString();
        ownerStore.tickets.save({ id: 't-' + msgId, decisionId: 'd-' + msgId, title: text, createdAt: now, updatedAt: now,
          origin: { triggerId, triggerIds: [triggerId] }, inputs: [], undelivered: [], channels: [],
          execution: { directory: ticketDir }, assignments: [{ id: 'a-' + msgId, createdAt: now, state: 'running' }],
          mandate: { basis: { via: 'listed' }, strength: 'explicit', scope: text, policyVersion: 'v',
            actor: { source: 'jarvis', id: 'user' } } });
      } finally { ownerStore.close(); }
      const resolved = await resolveTicketWorkspace({
        runtime, instances, config: childConfig,
        input: { originInstanceId: 'root', originTriggerId: triggerId, triggerId, workRef: res.workRef,
          ticketId: 't-' + msgId, decisionId: 'd-' + msgId, assignmentId: 'a-' + msgId, ticketDir, tools: ['read'] },
        signal: AbortSignal.timeout(10_000), getBroker: () => broker,
      });
      return { workRef: res.workRef, dispatch, resolved };
    };

    // child inherits only owned-proj (denied-proj has repoAccessRole: none) and prefers live getSystem().read().nodes over empty repoOwners.
    const childResult = await submitAndCheck('child-org', 'child',
      [{ kind: 'org', id: 'org:child', name: 'child', contextText: 'Department context' }]);
    assert.deepEqual(store.db.prepare('SELECT repoId FROM work_repo_grants WHERE workRef=?').all(childResult.workRef).map(r => r.repoId), ['repo-owned']);
    assert.equal(childResult.dispatch.requiresRepository, true);
    assert.deepEqual(childResult.dispatch.repoRequests.map(r => r.projectId), ['owned-proj']);
    assert.equal(childResult.resolved.managed, true);
    assert.deepEqual(childResult.resolved.allowedProjectIds, ['owned-proj']);
    assert.deepEqual(childResult.resolved.repositories.map(r => r.projectId), ['owned-proj']);

    // Combined org:child + proj:root-proj keeps explicit proj:root-proj instead of expanding via org:.
    const combinedResult = await submitAndCheck('combined-tags', 'root', [
      { kind: 'org', id: 'org:child', name: 'child', contextText: 'Dept' },
      { kind: 'project', id: 'proj:root-proj', name: 'RootProj', contextText: 'Root' },
    ]);
    assert.deepEqual(combinedResult.resolved.allowedProjectIds, ['root-proj']);
    assert.deepEqual(combinedResult.resolved.repositories.map(r => r.projectId), ['root-proj']);

    // Mid-flight pinning: adding a new project on dept or reparenting child after admission must not break in-flight resolveTicketWorkspace.
    const pinnedResult = await submitAndCheck('midflight-pinned', 'child',
      [{ kind: 'org', id: 'org:child', name: 'child', contextText: 'Dept' }], {
        afterRecord: async () => {
          const cur = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID);
          runtime.store.save(PROJECTS_MATTERS_SETTING_ID, cur.revision, { ...cur.value, projects: [
            ...cur.value.projects,
            { id: 'late-proj', name: 'Late', defaultOrgId: 'dept',
              assets: { sources: [{ alias: sharedSrc.alias, kind: 'git', localPath: sharedSrc.userLocalPath }] } },
          ] });
          currentNodes = liveNodes.map(n => n.id === 'child' ? { ...n, parent: 'root' } : n);
          instances.get('child').config.allowedParents = ['root'];
        },
      });
    assert.equal(pinnedResult.resolved.managed, true);
    assert.deepEqual(pinnedResult.resolved.repositories.map(r => r.projectId), ['owned-proj']);
    currentNodes = liveNodes;
    instances.get('child').config.allowedParents = ['dept'];

    // Ambiguous (dept owns 2 accessible projects), two accessible siblings, cyclic orgs (with or without registered repos), root, untagged, and external stay unmanaged.
    for (const [msgId, orgId, tags] of [
      ['dept-two-accessible', 'dept', [{ kind: 'org', id: 'org:dept', name: 'dept', contextText: 'Dept' }]],
      ['ambig-child', 'ambig-child', [{ kind: 'org', id: 'org:ambig-child', name: 'ambig-child', contextText: 'Ambig' }]],
      ['cycle-org', 'cycle-a', [{ kind: 'org', id: 'org:cycle-a', name: 'cycle-a', contextText: 'Cycle' }]],
      ['cycle-local-org', 'cycle-local-a', [{ kind: 'org', id: 'org:cycle-local-a', name: 'cycle-local-a', contextText: 'CycleLocal' }]],
      ['root-org', 'root', [{ kind: 'org', id: 'org:root', name: 'Root', contextText: 'Root' }]],
      ['untagged', 'dept', []],
      ['external-org', 'ext-org', [{ kind: 'org', id: 'org:ext-org', name: 'External', contextText: 'External' }]],
    ]) {
      const { workRef, dispatch, resolved } = await submitAndCheck(msgId, orgId, tags);
      assert.deepEqual(store.db.prepare('SELECT repoId FROM work_repo_grants WHERE workRef=?').all(workRef), [], msgId);
      assert.equal(dispatch.requiresRepository, false, msgId);
      assert.deepEqual(dispatch.repoRequests, [], msgId);
      assert.equal(resolved.managed, false, msgId);
    }

    // Corrupted work_origin_projects pin rows must fail closed instead of falling back to live lookup.
    const corruptRow = store.db.prepare('SELECT workRef, projectIds FROM work_origin_projects LIMIT 1').get();
    assert.ok(corruptRow);
    const corruptOrder = { operation: 'new', request: { quote: 'Corrupt check', summary: 'Corrupt check' } };
    const corruptSub = gateway.submit(
      corruptOrder,
      runtime.captureWorkspaceOrder(originConfig, { operation: 'submit', input: corruptOrder,
        origin: { source: 'user', userMessageId: 'corrupt-pin-msg', conversationId: 'conv', text: 'Corrupt check', at: new Date().toISOString(),
          userContext: { tags: [{ kind: 'org', id: 'org:child', name: 'child', contextText: 'Dept' }] } } }).origin,
    );
    const corruptTrigger = 'jarvis:' + corruptSub.commandId;
    await runtime.recordWorkspaceOrigin(originConfig, corruptTrigger);
    const corruptWorkRef = corruptSub.workRef;
    const corruptKey = store.db.prepare('SELECT workRef FROM work_origin_projects ORDER BY rowid DESC LIMIT 1').get()?.workRef;
    assert.ok(corruptWorkRef && corruptKey);
    for (const badJson of ['{corrupt', '["", 123]']) {
      store.db.prepare('UPDATE work_origin_projects SET projectIds=? WHERE workRef=?').run(badJson, corruptKey);
      assert.throws(() => dispatchRepositories(runtime, originConfig, corruptTrigger, 'child', currentNodes, registry));
    }

    // org:root in pull mode must NOT set codeCoordinatesOnly=true in DelegationExecutor (while org:child does).
    const prevProto = process.env.SUPERJARVIS_WORKSPACE_PROTOCOL;
    process.env.SUPERJARVIS_WORKSPACE_PROTOCOL = '1';
    try {
      const { DelegationExecutor } = await runtimeSource('../../src/process-runtime/delegation-executor.ts');
      const { pinPull } = await runtimeSource('../../src/process-runtime/pull-policy.ts');
      const { Store: AppStore } = await runtimeSource('../../src/app/store.ts');
      const delStore = new AppStore(join(root, 'del-check.sqlite'));
      try {
        const now = new Date().toISOString();
        const delConfig = {
          instanceId: 'dept', organizationName: 'Dept', brainName: 'Dept',
          delegationTargets: [{ instanceId: 'child', organizationName: 'Child', tools: ['read'], description: 'child' }],
          workerTools: ['read'], childTools: () => ['read'], maxDepth: 4, path: () => ['root', 'dept'],
        };
        const sent = [];
        const fakeEngine = { router: { decide: () => {}, help: undefined } };
        const exec = new DelegationExecutor(delConfig, delStore, fakeEngine, async req => {
          sent.push(req);
          return { delegationId: req.delegationId, parentInstanceId: 'dept', childInstanceId: 'child', status: 'queued', updatedAt: now };
        }, () => false, () => true, () => ['read']);
        for (const [id, tagId, shouldThrow] of [
          ['root-only', 'org:root', false],
          ['empty-only', 'org:', false],
          ['child-only', 'org:child', true],
        ]) {
          const triggerId = 'jarvis:' + id;
          delStore.triggers.save({ id: triggerId, source: 'jarvis', at: now, human: true, text: 'tag pull check ' + id,
            threads: [{ source: 'jarvis', id }], actor: { source: 'jarvis', id: 'u1' },
            meta: { userContext: { tags: [{ kind: 'org', id: tagId, name: tagId, contextText: 'Dept' }] } } });
          const delTicket = { id: 't-' + id, decisionId: 'd-' + id, title: 'Pull check ' + id, createdAt: now, updatedAt: now,
            origin: { triggerId, triggerIds: [triggerId] }, inputs: [], undelivered: [], channels: [],
            assignments: [{ id: 'a-' + id, createdAt: now, state: 'pending', executionTarget: 'child' }],
            mandate: { basis: { via: 'listed' }, strength: 'explicit', scope: 'Pull check ' + id, policyVersion: 'v',
              actor: { source: 'jarvis', id: 'u1' } } };
          delStore.tickets.save(delTicket);
          pinPull(delStore, delTicket, true);
          if (shouldThrow) {
            await assert.rejects(exec.admit(delTicket, delTicket.assignments[0]), /无法核对交接的代码版本/);
            assert.equal(exec.list().length, 2);
          } else {
            await exec.admit(delTicket, delTicket.assignments[0]);
            const rows = exec.list().filter(r => r.request.parentTicketId === 't-' + id);
            assert.equal(rows.length, 1);
          }
        }
      } finally { delStore.close(); }
    } finally {
      if (prevProto === undefined) delete process.env.SUPERJARVIS_WORKSPACE_PROTOCOL;
      else process.env.SUPERJARVIS_WORKSPACE_PROTOCOL = prevProto;
    }
  } finally {
    ledger.close();
    await runtime.close();
  }
});

test('OriginalProcess mounts repo/ read-verify for org:<id> tags, checks allowedProjectIds/proj mismatch, and injects executor env into worker policy', async t => {
  const { OriginalProcess } = await runtimeSource('../../src/process-runtime/original-runtime.ts');
  const { controlledNative, routeOriginal } = await runtimeSource('../../tests/fixtures/native-ports.ts');
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const { PROJECTS_MATTERS_SETTING_ID } = await import('../projects-matters.mjs');
  const { ProcessManager } = await import('./manager.mjs');
  const { OrganizationGateway } = await import('../dsh/organization-gateway.mjs');
  const root = directory(t);
  const host = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: root, dataFile: join(root, 'host.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } });
  const store = host.workspaceHub;
  const allocator = new WorkspaceAllocator({ store, maxSlots: 1 });
  const repo = await source(root, store, 'ttjf');
  const project = { id: 'owned-demo', name: 'Owned Demo', defaultOrgId: 'dept',
    assets: { sources: [{ alias: repo.alias, kind: 'git', localPath: repo.userLocalPath }] } };
  const rootDir = join(root, 'root'), stateDir = join(rootDir, 'state'), workspace = join(rootDir, 'workspace');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const config = { instanceId: 'root', organizationName: 'Root', brainName: 'Root', stateDir, workspace,
    model: { provider: 'controlled', model: 'original' }, workerTools: ['read'], workerSkills: ['sj-qa-verifier'],
    maxWorkers: 1, allowedParents: [], delegationTargets: [] };
  const instances = new Map([
    ['root', { config }],
    ['dept', { config: { instanceId: 'dept', allowedParents: ['root'], workerTools: ['read'] } }],
    ['child', { config: { instanceId: 'child', allowedParents: ['dept'], workerTools: ['read'] } }],
  ]);

  let workerTurn, owner, mountedRepoVisible = false, badScopeMode;
  const badScopeCalls = [];
  const controlled = controlledNative(async turn => {
    if (turn.policy.role === 'worker') {
      workerTurn = turn;
      mountedRepoVisible = existsSync(join(turn.policy.cwd, 'repo', 'version.txt'));
      await turn.authorize('read');
      await turn.tool('orchestrator_report', { state: 'ready', summary: 'Verified mounted repo via org tag.' });
      return;
    }
    if (!turn.text.startsWith('{')) return;
    await routeOriginal(turn, 'Inspect repo read-only');
  });
  controlled.native.wire = {
    peer: {
      call(method, { triggerId, ticketId, assignmentId }) {
        assert.equal(method, 'workspace.recordOrigin');
        return host.recordWorkspaceOrigin(config, triggerId, ticketId && assignmentId ? { ticketId, assignmentId } : undefined, instances);
      },
    },
    async call(method, request, signal) {
      const input = { ...request, instanceId: 'root' };
      if (method === 'prepareTicketWorkspace') {
        if (badScopeMode === 'allowed') {
          badScopeCalls.push('allowed');
          return {
            managed: true, workRef: request.workRef, allowedProjectIds: ['owned-demo'],
            repoScopes: [{ projectId: 'forged-proj', repoId: repo.repoId, repoRole: 'read-verify' }],
          };
        }
        if (badScopeMode === 'proj') {
          badScopeCalls.push('proj');
          return {
            managed: true, workRef: request.workRef,
            repoScopes: [{ projectId: 'forged-proj', repoId: repo.repoId, repoRole: 'read-verify' }],
          };
        }
        if (badScopeMode === 'omitted') {
          badScopeCalls.push('omitted');
          return {
            managed: true, workRef: request.workRef,
            repoScopes: [{ projectId: 'forged-proj', repoId: repo.repoId, repoRole: 'read-verify' }],
          };
        }
        assert.deepEqual(request.projectIds, []);
        assert.deepEqual(request.orgIds, ['child']);
        const binding = await resolveTicketWorkspace({ runtime: host, instances, config, input, signal });
        assert.equal(binding.managed, true);
        const prepared = await allocator.prepareTicketWorkspace({ ...input, ...binding }, signal);
        return {
          ...prepared,
          allowedProjectIds: binding.allowedProjectIds,
          repoScopes: binding.repositories.map(item => ({
            projectId: item.projectId, repoId: item.repoId, repoRole: item.repoAccessRole,
          })),
        };
      }
      assert.equal(method, 'releaseTicketWorkspace');
      return allocator.releaseTicketWorkspace(input);
    },
  };

  const previous = process.env.SUPERJARVIS_WORKSPACE_PROTOCOL;
  const previousOrigin = process.env.SUPERJARVIS_WORKSPACE_ORIGIN;
  try {
    const settings = host.store.setting(PROJECTS_MATTERS_SETTING_ID);
    host.store.save(PROJECTS_MATTERS_SETTING_ID, settings.revision, { ...settings.value, projects: [project] });
    store.saveProjectAssets({ projectKey: project.id, ...project.assets });
    const manager = { instances, workspaceExportOwner: ProcessManager.prototype.workspaceExportOwner,
      gateway(id, input) {
        assert.equal(id, 'root');
        const request = host.captureWorkspaceOrder(config, input);
        return owner.gateway.submit(request.input, request.origin);
      } };
    host.gateway.organization = new OrganizationGateway({ manager, dataFile: join(root, 'organization.sqlite'),
      legacy: () => undefined, binding: () => ({ status: 'ready', conversationId: 'local' }) });
    process.env.SUPERJARVIS_WORKSPACE_PROTOCOL = '1';
    process.env.SUPERJARVIS_WORKSPACE_ORIGIN = '1';

    owner = new OriginalProcess(config, { run: assert.fail, cancel: async () => ({ cancelled: true }) },
      { native: controlled.native }, { prepare: assert.fail, cancel: async () => {} });
    await owner.ready;

    const quote = 'Inspect repo via child org context tag.';
    const cmd = await host.gateway.organization.submit({ operation: 'new', request: { quote, summary: quote } }, {
      conversationId: 'local', userMessageId: 'org-tag-order', source: 'user', text: quote, at: new Date().toISOString(),
      userContext: { tags: [{ id: 'org:child', kind: 'org', name: 'Child Dept', contextText: 'Department selector' }] },
    });
    assert.equal(cmd.status, 'queued');
    await owner.pump.tick();
    const deadline = Date.now() + 30_000;
    while (!owner.runtime.store.tickets.list()[0]?.ended?.outcome) {
      if (controlled.errors.length) throw controlled.errors[0];
      assert.ok(Date.now() < deadline, 'Timed out waiting for ticket completion');
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    await owner.runtime.idle();
    assert.deepEqual(controlled.errors, []);
    const ticket = owner.runtime.store.tickets.list()[0];
    assert.equal(ticket.ended.outcome, 'completed');
    assert.ok(workerTurn);
    assert.equal(mountedRepoVisible, true);
    assert.equal(workerTurn.policy.skillContext?.repoRole, 'read-verify');
    assert.equal(workerTurn.policy.skillContext?.projectId, 'owned-demo');
    assert.equal(workerTurn.policy.environment.DSH_SUPERAGENT_DIR, workerTurn.policy.cwd);
    assert.equal(workerTurn.policy.environment.DSH_SUPERAGENT_TICKET, ticket.id);
    assert.equal(workerTurn.policy.environment.DSH_SUPERAGENT_NAME, ticket.execution.name);
    assert.equal(typeof workerTurn.policy.environment.DSH_SUPERAGENT_BLOCKED_COMMANDS, 'string');
    assert.ok(workerTurn.policy.environment.DSH_SUPERAGENT_DIR.length > 0);

    // Verify OriginalProcess rejects forged repoScopes against allowedProjectIds, explicit proj:+org:, and omitted allowedProjectIds on org:-only tags.
    const seenTickets = new Set([ticket.id]);
    for (const [idx, mode, tags] of [
      [1, 'allowed', [{ id: 'org:child', kind: 'org', name: 'Child', contextText: 'Dept' }]],
      [2, 'proj', [
        { id: 'org:child', kind: 'org', name: 'Child', contextText: 'Dept' },
        { id: 'proj:owned-demo', kind: 'project', name: 'Owned', contextText: 'Proj' },
      ]],
      [3, 'omitted', [{ id: 'org:child', kind: 'org', name: 'Child', contextText: 'Dept' }]],
    ]) {
      badScopeMode = mode;
      const sub = await host.gateway.organization.submit({ operation: 'new', request: { quote: quote + ' ' + idx, summary: quote } }, {
        conversationId: 'local', userMessageId: 'bad-scope-' + idx, source: 'user', text: quote + ' ' + idx,
        at: new Date().toISOString(), userContext: { tags },
      });
      assert.equal(sub.status, 'queued', mode);
      await owner.pump.tick();
      const waitErr = Date.now() + 15_000;
      let failedSummary;
      while (Date.now() < waitErr) {
        const candidate = owner.runtime.store.tickets.list().find(t => !seenTickets.has(t.id) &&
          (t.delivery?.error || t.assignments.some(a => a.report?.state === 'failed')));
        if (candidate) {
          failedSummary = candidate.delivery?.error ?? candidate.assignments.find(a => a.report?.state === 'failed')?.report?.summary;
          if (failedSummary) {
            seenTickets.add(candidate.id);
            break;
          }
        }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.ok(failedSummary, mode);
      assert.match(failedSummary, /仓库信息与当前项目或任务不一致/, mode);
      for (const live of owner.runtime.store.tickets.list().filter(t => t.id !== ticket.id && !t.ended)) {
        seenTickets.add(live.id);
        owner.runtime.store.tickets.save({ ...live, ended: { outcome: 'cancelled', at: new Date().toISOString() } });
      }
      await owner.runtime.idle();
    }
    assert.deepEqual(badScopeCalls, ['allowed', 'proj', 'omitted']);
  } finally {
    if (previous === undefined) delete process.env.SUPERJARVIS_WORKSPACE_PROTOCOL;
    else process.env.SUPERJARVIS_WORKSPACE_PROTOCOL = previous;
    if (previousOrigin === undefined) delete process.env.SUPERJARVIS_WORKSPACE_ORIGIN;
    else process.env.SUPERJARVIS_WORKSPACE_ORIGIN = previousOrigin;
    try { await owner?.close(); } finally {
      try { await allocator.close(); } finally { await host.close(); }
    }
  }
});
