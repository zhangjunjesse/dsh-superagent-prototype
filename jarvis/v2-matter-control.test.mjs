import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GatewayLedger } from '../lib/jarvis-gateway.js';
import { Store as CoreStore } from '../lib/process-runtime.js';
import { SystemControl } from './process-runtime/control.mjs';
import { createJarvisDshService, createJarvisHandler } from './dsh/index.mjs';
import { JarvisRuntime } from './dsh/runtime.mjs';
import { controlMatter, materialDispatch, matterControlView, recoverMatterControls, registerMatterControl, verifyRequiredMaterials } from './dsh/matter-control.mjs';
import { bindMatterRuntime, createOrgManagementExecutor, orgControlToolName } from './dsh/org-management-tools.mjs';
import { Store } from './store.mjs';
import { extractAndApplyMatterUpdate, mutateMatter, mutateProject, mutateTrash, readProjectsMattersView, getMatterById } from './projects-matters.mjs';
import { ExternalOperationLedger } from './workspace-hub/repo-registry.mjs';

const ref = 'JW-matter-1';
async function setup(t, overrides = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const binding = store.initializeSessionBinding();
  await mutateMatter(store, { id: 'order', title: '确认成果', action: 'create', revision: 0 });
  const value = store.setting('projects-matters').value;
  Object.assign(value.matters[0], { conversationId: binding.conversationId, ...overrides });
  store.save('projects-matters', 1, value);
  const warnings = [], calls = [];
  const browserPeer = { principal: { kind: 'owner' } };
  const ctx = { webServer: { port: 4318 }, logger: { warn: msg => warnings.push(msg) },
    connection: { browserPeer, admit: req => ({ peer: req.headers.other ? {} : browserPeer }),
      requestRejection: req => req.headers.denied ? 401 : undefined } };
  const info = { status: 'running', workRef: ref, canSubmit: true, targetToken: 'bound' };
  const service = { query: () => info, work: () => binding,
    submit(raw, origin) {
      calls.push({ raw, origin });
      return { status: 'queued', commandId: 'cmd-1', workRef: ref };
    } };
  const runtime = { store, allowed: () => true, gateway: { service: () => service },
    externalOperationLedger: new ExternalOperationLedger(store.db), projectsMatters: () => readProjectsMattersView(store),
    saveModel: async input => input };
  const system = { syncRootModel: async () => { throw new Error('sensitive provider information'); } };
  const handler = createJarvisHandler(ctx, runtime, { csrf: 'valid', system });
  const request = async (action, fields = {}, headers = {}, method = 'POST') => {
    const req = Readable.from([Buffer.from(JSON.stringify({ revision: store.setting('projects-matters').revision,
      requestId: 'request-' + action, ...fields }))]);
    Object.assign(req, { method, url: '/jarvis/api/' + (['model', 'system'].includes(action) ? action : 'matters/order/' + action),
      headers: { host: 'localhost:4318', origin: 'http://localhost:4318', 'content-type': 'application/json', 'x-jarvis-csrf': 'valid', ...headers } });
    const res = { writeHead(status) { this.status = status; }, end(data) { this.value = JSON.parse(data); } };
    await handler(req, res);
    return { status: res.status, ...res.value };
  };
  return { runtime, store, system, request, info, calls, warnings, binding, ctx, read: () => getMatterById(store, 'order')?.matter };
}

test('system save rechecks browser ownership at the moment the change is committed', async t => {
  const { system, request, ctx } = await setup(t);
  let commits = 0;
  system.save = async (input, { requireOwner }) => {
    requireOwner('请用原来的浏览器确认。');
    if (input.changePeer) ctx.connection.admit = () => ({ peer: {} });
    await Promise.resolve();
    requireOwner('请用原来的浏览器确认。');
    return { commits: ++commits };
  };
  assert.equal((await request('system', {}, {}, 'PUT')).commits, 1);
  assert.equal((await request('system', { changePeer: true }, {}, 'PUT')).status, 403);
  assert.equal(commits, 1);
});

test('the project tool uses the durable control service and rejects stale agents before writing', async t => {
  const { runtime, store, binding, read } = await setup(t);
  const agent = {};
  const turn = { ...binding, id: 'turn-1', source: 'user', user: '暂停这件事', status: 'streaming', contextTagIds: ['matter:order'] };
  store.addTurn(turn);
  Object.assign(runtime, { agent, active: { kind: 'user', turn }, assertWriteAllowed() {} });
  runtime.gateway.origin = () => ({ source: 'user', userMessageId: turn.id, text: turn.user, conversationId: binding.conversationId });
  const run = caller => JarvisRuntime.prototype.executeProjectToolForAgent.call(runtime, agent, 'jarvis_projects_write',
    { op: 'pause_matter', id: 'order' }, { agent: caller });
  await assert.rejects(run({}), { status: 403 });
  assert.equal(read().status, 'active');
  const result = await run(agent);
  assert.equal(result.results[0].control.state, 'paused');
  assert.equal(read().status, 'paused');
  const saved = store.db.prepare('SELECT payload,state FROM work_control_outbox').all();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].state, 'paused');
  assert.equal(JSON.parse(saved[0].payload).turnId, turn.id);
  assert.equal(store.turns().length, 1);
});

test('direct HTTP control verifies login, origin, CSRF, browser owner, revision and request replay', async t => {
  const { request, store, read } = await setup(t);
  for (const [headers, status] of [[{ denied: true }, 401], [{ other: true }, 403], [{ origin: 'http://other' }, 403],
    [{ 'sec-fetch-site': 'cross-site' }, 403], [{ 'x-jarvis-csrf': '' }, 403]]) {
    assert.equal((await request('pause', {}, headers)).status, status);
  }
  assert.equal((await request('pause', {}, {}, 'GET')).status, 405);
  assert.equal((await request('pause', { revision: 0 })).status, 409);
  assert.equal((await request('pause', { mode: 'force' })).status, 409);
  assert.equal(store.db.prepare('SELECT count(*) n FROM work_control_outbox').get().n, 0);
  const paused = await request('pause');
  assert.equal(paused.status, 200, JSON.stringify(paused));
  assert.equal(paused.matters[0].status, 'paused');
  assert.equal((await request('pause', { revision: 2 })).revision, 3);
  assert.equal((await request('pause', { revision: 2, reason: '不同内容' })).status, 409);
  for (const [action, status] of [['resume','active'],['complete','done'],['reopen','active'],['cancel','cancelled']]) {
    const result = await request(action);
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(read().status, status);
  }
  assert.equal(store.db.prepare('SELECT count(*) n FROM work_control_outbox').get().n, 5);
  assert.deepEqual(store.turns(), []);
});

async function runRemoteWriteAdvance(t, id, { asChat = false, deliveryAuthority } = {}) {
  const { GatewayLedger, GatewayService } = await import('../lib/jarvis-gateway.js');
  const { runtime, store, info, binding } = await setup(t, { status: 'attention', actionType: 'accept',
    shortSub: '待你验收', targetMilestone: '方案设计', activeWorkRef: ref, workRefs: [ref] });
  const root = mkdtempSync(join(tmpdir(), 'sj-matter-write-attestation-'));
  const workspaceRuntime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: root, dataFile: join(root, 'daily.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } });
  const config = { instanceId: 'root', stateDir: root };
  const identity = { deploymentId: 'matter-control-test-' + id, principalId: 'local-user' };
  const ledger = new GatewayLedger(join(root, 'jarvis-gateway.sqlite'), identity);
  const gateway = new GatewayService(ledger, { available: () => true, related: () => [] }, identity);
  t.after(async () => {
    ledger.close();
    await workspaceRuntime.close();
    rmSync(root, { recursive: true, force: true });
  });
  const assets = { repositories: [{ alias: 'code', slug: 'org/code', accessMode: 'write' }], sources: [] };
  const projectId = 'example';
  const project = { id: projectId, name: 'Example', mode: 'sj', assets };
  const matterSetting = workspaceRuntime.store.setting('projects-matters');
  workspaceRuntime.store.save('projects-matters', matterSetting.revision, { ...matterSetting.value,
    projects: [project], matters: [{ id: 'order', kind: 'task', projectId, targetMilestone: '提交待审 PR',
      conversationId: binding.conversationId, workRefs: [] }] });
  const hub = workspaceRuntime.workspaceHub;
  hub.saveProjectAssets({ projectKey: projectId, ...assets });
  const registeredRepo = workspaceRuntime.repoRegistry.listProjectRepositories(projectId)
    .find(repo => repo.slug === 'org/code');
  assert.ok(registeredRepo);
  const at = new Date().toISOString();
  const first = gateway.submit({ operation: 'new', request: { quote: '最初交办', summary: '最初交办' } }, {
    source: 'user', userMessageId: 'initial-order', conversationId: binding.conversationId,
    text: '最初交办', at, userContext: { tags: [{ kind: 'project', id: 'proj:' + projectId, name: 'Example' }] },
  });
  assert.equal(first.status, 'queued', JSON.stringify(first));
  assert.ok(first.commandId && first.workRef, JSON.stringify(first));
  ledger.reject(first.commandId, '已结束', { id: 'transport:' + first.commandId, semanticKey: 'transport:' + first.commandId,
    workRef: first.workRef,
    conversationId: binding.conversationId, kind: 'failure', text: '已结束', at });
  info.workRef = first.workRef;
  const current = store.setting('projects-matters');
  const value = structuredClone(current.value);
  Object.assign(value.matters[0], { projectId, activeWorkRef: first.workRef, workRefs: [first.workRef] });
  value.projects = [project];
  store.save('projects-matters', current.revision, value);
  runtime.captureWorkspaceOrder = workspaceRuntime.captureWorkspaceOrder.bind(workspaceRuntime);
  runtime.recordWorkspaceOrigin = workspaceRuntime.recordWorkspaceOrigin.bind(workspaceRuntime);
  runtime.workspaceOrderKey = workspaceRuntime.workspaceOrderKey.bind(workspaceRuntime);
  const service = runtime.gateway.service();
  const submitted = [];
  service.submit = async (raw, origin) => {
    const captured = workspaceRuntime.captureWorkspaceOrder(config, { operation: 'submit', input: raw, origin });
    const receipt = gateway.submit(raw, captured.origin);
    assert.equal(receipt.status, 'queued', JSON.stringify(receipt));
    submitted.push({ raw, receipt, originalOrigin: structuredClone(origin), origin: captured.origin });
    await workspaceRuntime.recordWorkspaceOrigin(config, 'jarvis:' + receipt.commandId);
    return receipt;
  };
  const userText = '请按验收结果继续推进 ' + id;
  const turn = asChat ? { ...binding, id: 'user-turn-' + id, source: 'user', user: userText, status: 'streaming',
    createdAt: at, contextTagIds: ['matter:order'], ...(deliveryAuthority && { deliveryAuthority }) } : undefined;
  if (turn) {
    store.addTurn(turn);
    workspaceRuntime.captureWorkspaceOrder(config, { operation: 'submit',
      input: { operation: 'new', request: { quote: turn.user, summary: '此前的验收推进' } },
      origin: { ...binding, source: 'user', userMessageId: turn.id, text: turn.user, at } });
  }
  const checkAccess = () => turn && ({ source: 'user', userMessageId: turn.id,
    conversationId: binding.conversationId, text: turn.user, at });
  info.status = 'completed';
  info.canSubmit = false;
  const requestId = 'advance-' + id;
  const result = await controlMatter(runtime, {
    action: 'review', matterId: 'order', revision: store.setting('projects-matters').revision,
    decision: 'accept_advance', nextMilestone: '提交待审 PR', requestId,
  }, { checkAccess });
  assert.equal(result.state, 'done');
  assert.equal(submitted.length, 1);
  const attestations = hub.db.prepare('SELECT id,proof FROM workspace_order_attestations ORDER BY rowid').all();
  const grantRow = hub.db.prepare(`SELECT userOriginGrant,remoteGrant FROM work_repo_grants
    WHERE workRef=? AND repoId=?`).get(submitted[0].receipt.workRef, registeredRepo.repoId);
  return { submitted: submitted[0], attestations, grantRow, registeredRepo, hub, requestId };
}

test('direct UI and already-authorized chat accept_advance grant only new PR-stage work', async t => {
  const direct = await runRemoteWriteAdvance(t, 'direct');
  assert.equal(direct.submitted.originalOrigin.remoteWriteAuthorized, true);
  assert.equal(direct.submitted.originalOrigin.userMessageId, 'matter-control:' + direct.requestId);
  assert.equal(direct.submitted.origin.remoteWriteAuthorized, undefined);
  assert.equal(direct.attestations.length, 1);
  assert.equal(JSON.parse(direct.attestations[0].proof).remoteWriteAuthorized, true);
  assert.equal(direct.grantRow.userOriginGrant, 'branch-write');
  assert.equal(JSON.parse(direct.grantRow.remoteGrant).role, 'branch-write');

  const chat = await runRemoteWriteAdvance(t, 'authorized-chat', { asChat: true,
    deliveryAuthority: { remoteWriteAuthorized: true } });
  assert.equal(chat.submitted.originalOrigin.remoteWriteAuthorized, true);
  assert.equal(chat.submitted.originalOrigin.userMessageId, 'matter-control:' + chat.requestId);
  assert.equal(chat.submitted.origin.remoteWriteAuthorized, undefined);
  assert.equal(chat.attestations.length, 2);
  assert.deepEqual(JSON.parse(chat.attestations[0].proof), {});
  assert.equal(JSON.parse(chat.attestations[1].proof).remoteWriteAuthorized, true);
  assert.equal(chat.grantRow.userOriginGrant, 'branch-write');
  assert.equal(JSON.parse(chat.grantRow.remoteGrant).role, 'branch-write');
}
);

test('an unauthorized chat accept_advance cannot self-escalate to branch write', async t => {
  for (const [id, deliveryAuthority] of [['chat-no-authority', undefined],
    ['chat-read-authority', { remoteWriteAuthorized: false }]]) {
    const result = await runRemoteWriteAdvance(t, id, { asChat: true, deliveryAuthority });
    assert.equal(Object.hasOwn(result.submitted.originalOrigin, 'remoteWriteAuthorized'), false, id);
    assert.equal(result.submitted.originalOrigin.userMessageId, 'user-turn-' + id, id);
    assert.equal(JSON.parse(result.attestations[0].proof).remoteWriteAuthorized, undefined, id);
    assert.equal(result.grantRow.userOriginGrant, 'read-verify', id);
    assert.equal(JSON.parse(result.grantRow.remoteGrant).role, 'read-verify', id);
  }
});

test('resume, rework, pause, cancel, answer, accept_done, and non-PR advancement never grant remote branch write', async t => {
  const scenarios = [
    { id: 'resume', matter: { status: 'paused' }, info: { status: 'completed', canSubmit: false },
      input: { action: 'resume' }, submits: 1 },
    { id: 'rework', matter: { status: 'attention', actionType: 'accept', shortSub: '待你验收' },
      info: { status: 'completed', canSubmit: false }, input: { action: 'review', decision: 'rework', reason: '还需补上验证' }, submits: 1 },
    { id: 'answer', matter: { status: 'attention', actionType: 'clarify', activeQuestionId: 'question-1', needAction: '请确认范围' },
      info: { status: 'running', canSubmit: true, question: { id: 'question-1', text: '请确认范围' } },
      input: { action: 'answer', questionId: 'question-1', answer: '按现有范围继续' }, submits: 1 },
    { id: 'accept-done', matter: { status: 'attention', actionType: 'accept', shortSub: '待你验收' },
      info: { status: 'running', canSubmit: false, result: { state: 'ready' } },
      input: { action: 'review', decision: 'accept_done' }, submits: 1 },
    { id: 'demo-advance', matter: { status: 'attention', actionType: 'accept', shortSub: '待你验收', targetMilestone: '方案设计' },
      info: { status: 'completed', canSubmit: false },
      input: { action: 'review', decision: 'accept_advance', nextMilestone: '交互 Demo' }, submits: 1 },
    { id: 'pr-advance-append', matter: { status: 'attention', actionType: 'accept', shortSub: '待你验收', targetMilestone: '方案设计' },
      info: { status: 'running', canSubmit: true },
      input: { action: 'review', decision: 'accept_advance', nextMilestone: '提交待审 PR' }, submits: 1 },
    { id: 'pause', matter: { status: 'active' }, info: { status: 'completed', canSubmit: false },
      input: { action: 'pause' }, submits: 0 },
    { id: 'cancel', matter: { status: 'active' }, info: { status: 'completed', canSubmit: false },
      input: { action: 'cancel' }, submits: 0 },
    { id: 'cancel-active', matter: { status: 'active' }, info: { status: 'running', canSubmit: true },
      input: { action: 'cancel' }, submits: 1 },
  ];
  for (const scenario of scenarios) {
    const { runtime, store, info } = await setup(t, { ...scenario.matter,
      targetMilestone: scenario.matter.targetMilestone ?? '提交待审 PR',
      activeWorkRef: ref, workRefs: [ref] });
    Object.assign(info, scenario.info, { workRef: ref, targetToken: 'bound' });
    const service = runtime.gateway.service();
    const calls = [];
    service.submit = (raw, origin) => {
      calls.push({ raw, origin });
      const next = 'JW-next-' + scenario.id;
      return { status: 'queued', commandId: 'command-' + scenario.id,
        workRef: raw.operation === 'new' ? next : ref,
        ...(raw.operation === 'new' && { predecessorWorkRef: origin.selectedWorkRef ?? ref }) };
    };
    service.submissionHints = refs => refs.map(workRef => ({ ...info, workRef }));
    await controlMatter(runtime, { matterId: 'order', revision: store.setting('projects-matters').revision,
      requestId: 'control-' + scenario.id, ...scenario.input });
    assert.equal(calls.length, scenario.submits, scenario.id);
    for (const call of calls) assert.equal(Object.hasOwn(call.origin, 'remoteWriteAuthorized'), false, scenario.id);
  }
});

test('planning before dispatch records a decision without creating a release approval or starting work', async t => {
  for (const targetMilestone of ['更新生产', '合并 main']) {
    const title = '直接推进到' + targetMilestone;
    const { runtime, store, request, read, calls } = await setup(t, {
      status: 'attention', actionType: 'decide', targetMilestone, options: [{ id: 'plan', title }],
    });
    const card = matterControlView(runtime, await readProjectsMattersView(store)).matters[0];
    assert.ok(!card.requiresReleaseConfirmation);
    const result = await request('answer', { optionId: 'plan' });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(read().status, 'active');
    assert.equal(read().decisions[0].chosen, title);
    assert.deepEqual(read().workRefs, []);
    assert.equal((await request('answer', { optionId: 'plan', revision: 2 })).status, 200);
    assert.equal(read().decisions.length, 1);
    assert.deepEqual(calls, []);
    assert.equal(store.db.prepare('SELECT count(*) n FROM release_approvals').get().n, 0);
  }
});

const standaloneVersion = { repository: 'team/app', action: 'merge', prNumber: 43, baseRef: 'main',
  baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: 'd'.repeat(64) };

test('standalone release safeguards survive unrelated writes and old records without a creation date', async t => {
  const version = standaloneVersion;
  for (const extra of [{ releaseCandidate: version }, { releaseCandidates: [version, { ...version, prNumber: 44 }] },
    { releaseCandidate: version, createdAt: undefined }]) {
    const { store, request, read } = await setup(t, { ...extra, status: 'attention', actionType: 'decide',
      options: [{ id: 'use', title: '合并 main' }] });
    await mutateMatter(store, { action: 'create', id: 'other', title: '无关事项', revision: 2 });
    assert.equal((await request('answer', { optionId: 'use' })).status, 409);
    assert.equal(read().status, 'attention');
    if (!extra.createdAt && 'createdAt' in extra) {
      assert.equal((await request('answer', { optionId: 'use', confirmedRelease: true, releaseCandidate: version })).status, 409);
    }
  }
  for (const flag of ['matter', 'option']) {
    const { store, request } = await setup(t, { status: 'attention', actionType: 'decide',
      releaseCandidate: version, requiresReleaseConfirmation: flag === 'matter',
      options: [{ id: 'use', title: '采用', requiresReleaseConfirmation: flag === 'option' }] });
    await mutateMatter(store, { action: 'create', id: 'other', title: '无关事项', revision: 2 });
    const answer = releaseCandidate => request('answer', { optionId: 'use', confirmedRelease: true, releaseCandidate });
    assert.equal((await answer({ ...version, action: 'deploy' })).status, 409);
    assert.equal((await answer(version)).status, 200);
    assert.equal(store.findReleaseApproval(version).action, 'merge');
  }
});

test('a changed scope invalidates the old release version without turning it into an unprotected plan', async t => {
  const { request, store, runtime } = await setup(t, { status: 'attention', actionType: 'decide',
    releaseCandidate: standaloneVersion, options: [{ id: 'use', title: '合并 main' }] });
  await mutateMatter(store, { action: 'update', id: 'order', scope: '另一个需求', revision: 2 });
  const card = matterControlView(runtime, await readProjectsMattersView(store)).matters[0];
  assert.equal(card.releaseCandidate, undefined);
  assert.equal(card.requiresReleaseConfirmation, true);
  assert.equal((await request('answer', { optionId: 'use' })).status, 409);
  assert.equal((await request('answer', { optionId: 'use', confirmedRelease: true, releaseCandidate: standaloneVersion })).status, 409);
  assert.equal(store.db.prepare('SELECT count(*) n FROM release_approvals').get().n, 0);
});

async function pendingRelease(t) {
  const control = await setup(t, { status: 'attention', actionType: 'decide', projectId: 'p', scope: 'A',
    targetMilestone: '提交待审 PR', releaseCandidate: standaloneVersion });
  const { store, runtime } = control;
  const settings = () => store.setting('projects-matters');
  const { revision, value } = settings();
  value.projects.push({ id: 'p', name: '网站', mode: 'sj', goal: 'A' });
  store.save('projects-matters', revision, value);
  return { ...control, revision: () => settings().revision,
    change: fields => mutateMatter(store, { id: 'order', revision: settings().revision, action: 'update', ...fields }),
    card: async () => matterControlView(runtime, await readProjectsMattersView(store)).matters[0] };
}

test('a standalone version survives status changes and batch rollback without implicit approval', async t => {
  for (const path of ['active', 'blocked', 'pause', 'batch']) {
    const { request, change, read, store, card } = await pendingRelease(t);
    if (path === 'pause' || path === 'batch') assert.equal((await request('pause')).status, 200);
    if (path === 'batch') {
      await change({ action: 'batch_dispatch', ids: ['order'] });
      assert.equal(read().status, 'active');
      await change({ status: 'paused' });
    } else await change({ status: path === 'pause' ? 'active' : path });
    await change({ status: 'attention' });
    const answer = { answer: '合并 main' };
    assert.equal((await request('answer', answer)).status, 409, path);
    assert.equal(store.findReleaseApproval(standaloneVersion), undefined);
    assert.deepEqual((await card()).releaseCandidate, standaloneVersion);
    assert.equal((await request('answer', { ...answer, confirmedRelease: true, releaseCandidate: standaloneVersion })).status, 200);
    assert.equal(store.findReleaseApproval(standaloneVersion).action, 'merge');
    assert.equal((await card()).releaseCandidate, undefined);
  }
});

test('changing requirements in chat invalidates a standalone version, even after a status change', async t => {
  const { request, read, store, card, change, binding } = await pendingRelease(t);
  const directive = { op: 'upsert', matterId: 'order', scope: 'B', status: 'attention', actionType: 'decide' };
  extractAndApplyMatterUpdate(store, { kind: 'user', conversationId: binding.conversationId, userText: '把范围改为 B',
    contextTags: [{ kind: 'matter', id: 'matter:order', matterId: 'order' }],
    turn: { assistant: ['```jarvis-matter', JSON.stringify(directive), '```'].join('\n') } });
  assert.equal(read().scope, 'B');
  assert.equal((await card()).releaseCandidate, undefined);
  await change({ status: 'active' });
  await change({ status: 'attention' });
  assert.equal((await card()).requiresReleaseConfirmation, true);
  assert.equal((await request('answer', { answer: '合并 main' })).status, 409);
  assert.equal((await request('answer', { answer: '合并 main', confirmedRelease: true, releaseCandidate: standaloneVersion })).status, 409);
  assert.equal(store.findReleaseApproval(standaloneVersion), undefined);
});

test('restoring a standalone version checks the project requirements from before deletion', async t => {
  for (const goals of [[], ['B'], ['B', 'A']]) {
    const { request, store, revision, change, card } = await pendingRelease(t);
    const deleted = await change({ action: 'delete' });
    for (const goal of goals) await mutateProject(store, { action: 'update', id: 'p', goal, revision: revision() });
    await mutateTrash(store, { action: 'restore', trashId: deleted.trash[0].id, revision: revision() });
    assert.equal((await card()).requiresReleaseConfirmation, true);
    assert.equal((await request('answer', { answer: '合并 main' })).status, 409);
    const result = await request('answer', { answer: '合并 main', confirmedRelease: true, releaseCandidate: standaloneVersion });
    assert.equal(result.status, goals.length ? 409 : 200, goals.join(' -> '));
    assert.equal(Boolean(store.findReleaseApproval(standaloneVersion)), goals.length === 0);
  }
});

test('the PR number in an option title must agree with the verified version even when replyText omits it', async t => {
  for (const replyText of ['同意', '合并 PR #43']) {
    const { request, store } = await setup(t, { status: 'attention', actionType: 'decide', releaseCandidate: standaloneVersion,
      options: [{ id: 'use', title: '合并 PR #99', replyText }] });
    assert.equal((await request('answer', { optionId: 'use', confirmedRelease: true, releaseCandidate: standaloneVersion })).status, 409);
    assert.equal(store.findReleaseApproval(standaloneVersion), undefined);
  }
});

test('a neutral answer respects an explicit release requirement unless the question describes a completed release', async t => {
  for (const [prompt, expected] of [['请确认', 409], ['已在生产上线，是否结束？', 200]]) {
    const { request, info, calls } = await setup(t, { workRefs: [ref], activeWorkRef: ref, status: 'attention',
      actionType: 'clarify', activeQuestionId: 'q', needAction: prompt, requiresReleaseConfirmation: true, options: [] });
    info.question = { id: 'q', text: prompt };
    assert.equal((await request('answer', { questionId: 'q', answer: '同意' })).status, expected);
    assert.equal(calls.length, expected === 200 ? 1 : 0);
  }
});

test('a verified approval can answer a live merge question even when the card only says please confirm', async t => {
  const { card, request, store, info, calls } = await managedReleaseTicket(t);
  const { releaseCandidate } = card();
  const { value, revision } = store.setting('projects-matters');
  info.question = { id: 'q', text: '请确认合并 PR #5' };
  Object.assign(value.matters[0], { actionType: 'clarify', activeQuestionId: 'q', needAction: '请确认',
    options: [{ id: 'ok', title: '同意' }] });
  store.save('projects-matters', revision, value);
  const result = await request('answer', { questionId: 'q', optionId: 'ok', confirmedRelease: true, releaseCandidate });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(calls.length, 1);
  assert.equal(store.findReleaseApproval(releaseCandidate).action, 'merge');
});

test('question options check the live release prompt without treating historical results as requests', async t => {
  for (const [prompt, expected] of [['请确认合并 PR #43', 409], ['请确认发布到生产', 409], ['PR #43 已合并，是否结束？', 200]]) {
    const { request, info, calls, runtime, store } = await setup(t, { workRefs: [ref], activeWorkRef: ref, status: 'attention',
      actionType: 'clarify', activeQuestionId: 'q', needAction: '请确认', targetMilestone: expected === 200 ? '更新生产' : '提交待审 PR',
      options: [{ id: 'ok', title: '同意' }] });
    info.question = { id: 'q', text: prompt };
    assert.ok(!matterControlView(runtime, await readProjectsMattersView(store)).matters[0].requiresReleaseConfirmation);
    assert.equal((await request('answer', { questionId: 'q', optionId: 'ok' })).status, expected, prompt);
    assert.equal(calls.length, expected === 200 ? 1 : 0);
  }
  const { card, request, store, info, calls } = await managedReleaseTicket(t);
  const { releaseCandidate } = card();
  const { value, revision } = store.setting('projects-matters');
  info.question = { id: 'q', text: '请确认合并 PR #5' };
  Object.assign(value.matters[0], { actionType: 'clarify', activeQuestionId: 'q', needAction: info.question.text,
    options: [{ id: 'ok', title: '同意' }] });
  store.save('projects-matters', revision, value);
  const answer = { questionId: 'q', optionId: 'ok' };
  assert.equal((await request('answer', answer)).status, 409);
  assert.equal((await request('answer', { ...answer, confirmedRelease: true, releaseCandidate })).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(store.findReleaseApproval(releaseCandidate).action, 'merge');
});

test('release candidates, explicit flags, existing work and resume still require confirmation', async t => {
  const version = standaloneVersion;
  for (const overrides of [
    { workRefs: [ref], activeWorkRef: ref }, { workRefs: [ref] }, { releaseCandidate: version },
    { releaseCandidates: [version, { ...version, prNumber: 44 }] }, { requiresReleaseConfirmation: true },
    { options: [{ id: 'use', title: '采用', requiresReleaseConfirmation: true }] },
    { status: 'paused', targetMilestone: '合并 main' },
  ]) {
    const { request, read, store, calls } = await setup(t, {
      status: 'attention', actionType: 'decide', options: [{ id: 'use', title: '合并 main' }], ...overrides,
    });
    const res = overrides.status === 'paused' ? await request('resume') : await request('answer', { optionId: 'use' });
    assert.equal(res.status, 409, JSON.stringify(overrides));
    assert.equal(read().status, overrides.status || 'attention');
    assert.equal(read().decisions.length, 0);
    assert.deepEqual(calls, []);
    assert.equal(store.db.prepare('SELECT count(*) n FROM release_approvals').get().n, 0);
  }
});

test('pausing before dispatch retains the exact pending release for confirmation on resume', async t => {
  for (const targetMilestone of ['合并 main', '提交待审 PR']) {
    const { request, store, runtime, read, calls } = await setup(t, {
      status: 'attention', actionType: 'decide', targetMilestone, releaseCandidate: standaloneVersion,
      options: [{ id: 'merge', title: '合并 main' }],
    });
    assert.equal((await request('pause')).status, 200);
    const card = matterControlView(runtime, await readProjectsMattersView(store)).matters[0];
    assert.deepEqual(card.releaseCandidate, standaloneVersion);
    assert.equal((await request('resume')).status, 409);
    const confirm = releaseCandidate => request('resume', { confirmedRelease: true, releaseCandidate });
    assert.equal((await confirm({ ...standaloneVersion, prNumber: 99 })).status, 409);
    assert.equal(read().status, 'paused');
    assert.equal((await confirm(standaloneVersion)).status, 200);
    assert.equal(read().status, 'active');
    assert.equal(store.findReleaseApproval(standaloneVersion).action, 'merge');
    assert.deepEqual(calls, []);
  }
});

test('resuming without work reports that dispatch is still pending', async t => {
  const { request, read } = await setup(t, { status: 'paused' });
  assert.equal((await request('resume')).status, 200);
  assert.equal(read().shortSub, '已恢复，等待安排处理');
});

test('review advances only after explicit release approval and retains acceptance evidence until then', async t => {
  const releaseCandidate = { repository: 'team/app', action: 'merge', prNumber: 43, baseRef: 'main',
    baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: 'd'.repeat(64) };
  const { request, read, store, runtime } = await setup(t, { status: 'attention', actionType: 'accept',
    targetMilestone: '提交待审 PR', releaseCandidate });
  assert.deepEqual(matterControlView(runtime, await readProjectsMattersView(store)).matters[0].releaseCandidate, releaseCandidate);
  const input = { decision: 'accept_advance', nextMilestone: '合并 main' };
  assert.equal((await request('review', input)).status, 409);
  assert.equal(read().status, 'attention');
  assert.equal((await request('review', { ...input, confirmedRelease: true })).status, 409);
  const confirm = releaseCandidate => request('review', { ...input, confirmedRelease: true, releaseCandidate });
  const changed = { repository: 'team/other', action: 'deploy', prNumber: 44, baseRef: 'dev',
    baseSha: 'e'.repeat(40), headSha: 'f'.repeat(40), candidateTreeSha: 'a'.repeat(40), acceptanceSpecDigest: 'b'.repeat(64) };
  for (const [key, value] of Object.entries(changed)) {
    assert.equal((await confirm({ ...releaseCandidate, [key]: value })).status, 409, key);
    const incomplete = { ...releaseCandidate };
    delete incomplete[key];
    assert.equal((await confirm(incomplete)).status, 409, key);
  }
  assert.equal(store.findReleaseApproval(releaseCandidate), undefined);
  const accepted = await confirm(releaseCandidate);
  assert.equal(accepted.status, 200, JSON.stringify(accepted));
  const approval = store.findReleaseApproval(releaseCandidate);
  assert.equal(approval.manual, true);
  assert.equal(approval.binding.headSha, releaseCandidate.headSha);
  assert.equal(approval.action, 'merge');
  for (const [key, value] of Object.entries(changed))
    assert.equal(store.findReleaseApproval({ ...releaseCandidate, [key]: value }), undefined, key);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 1);
  assert.equal(read().targetMilestone, '合并 main');
});

test('an answer must match both the original question and the current owner', async t => {
  const { request, read, info, calls } = await setup(t, { activeWorkRef: ref, workRefs: [ref], status: 'attention',
    actionType: 'clarify', activeQuestionId: 'current' });
  info.question = { id: 'other' };
  const answer = { answer: '保留历史版本', questionId: 'current' };
  assert.equal((await request('answer', answer)).status, 409);
  assert.equal(calls.length, 0);
  info.question.id = 'current';
  const result = await request('answer', { ...answer, requestId: 'answer-two' });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(calls[0].raw.operation, 'answer');
  assert.equal(calls[0].origin.selectedQuestionId, 'current');
  assert.equal(read().activeQuestionId, null);
});

test('queued stop leaves the matter visible until termination is independently confirmed, including after recovery', async t => {
  const { request, runtime, read, calls, info, store } = await setup(t, { workRefs: [ref], activeWorkRef: ref });
  const res = await request('cancel', { delete: true });
  assert.equal(res.control?.state, 'waiting', JSON.stringify(res));
  assert.equal(read().status, 'active');
  assert.equal((await request('complete')).status, 409);
  await recoverMatterControls(runtime);
  assert.equal(read().status, 'active');
  info.status = 'stopped';
  await recoverMatterControls(runtime);
  assert.equal(read(), undefined);
  assert.equal(store.setting('projects-matters').value.trash[0].matter.id, 'order');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].raw.operation, 'stop');
});

test('chat control uses the same outbox and requires the real foreground turn and selection', async t => {
  const { system, runtime, store, binding, read } = await setup(t);
  bindMatterRuntime(system, runtime);
  const exec = createOrgManagementExecutor({ getSystem: () => system });
  const input = { action: 'pause', revision: 2, matterId: 'order' };
  const ctx = { conversationId: binding.conversationId, turnId: 'turn', checkAccess: () =>
    ({ source: 'user', userMessageId: 'turn', conversationId: binding.conversationId, text: '暂停这件事' }) };
  await assert.rejects(exec(orgControlToolName, input, ctx), { status: 403 });
  store.addTurn({ ...binding, id: 'turn', user: '暂停这件事', status: 'streaming', source: 'user', contextTagIds: ['matter:order'] });
  await exec(orgControlToolName, input, ctx);
  assert.equal(read().status, 'paused');
  assert.equal(store.db.prepare("SELECT count(*) n FROM work_control_outbox WHERE action='pause'").get().n, 1);
  await assert.rejects(controlMatter(runtime, { ...input, requestId: 'force-test', mode: 'force', confirmedForce: true }, ctx), { status: 403 });
});

test('saved daily model reports a failed group sync without exposing provider details', async t => {
  const { request, warnings } = await setup(t);
  const result = await request('model', { value: { model: 'first', endpoint: 'local' } }, {}, 'PUT');
  assert.equal(result.status, 503);
  assert.match(result.error, /已保存.*未能同步/);
  assert.deepEqual(warnings, [result.error]);
  assert.doesNotMatch(result.error, /sensitive/);
});

test('live review stays pending until the existing work ends, with one acceptance only', async t => {
  const { request, runtime, read, calls, info } = await setup(t, { workRefs: [ref], activeWorkRef: ref,
    status: 'attention', actionType: 'accept', targetMilestone: '提交待审 PR' });
  info.status = { stage: 'person', action: 'review' };
  const res = await request('review', { decision: 'accept_done' });
  assert.equal(res.control?.state, 'waiting', JSON.stringify(res));
  assert.equal(read().status, 'attention');
  await recoverMatterControls(runtime);
  assert.equal(read().status, 'attention');
  info.status = 'completed';
  await recoverMatterControls(runtime);
  assert.equal(read().status, 'done');
  assert.equal(calls.length, 1);
});

test('lost answer acknowledgement is recovered from the original command without a second submission', async t => {
  const { commandId } = await import('../lib/jarvis-gateway.js');
  const { runtime, request, read, info, store } = await setup(t, { activeWorkRef: ref, workRefs: [ref], status: 'attention',
    actionType: 'clarify', activeQuestionId: 'q2' });
  info.question = { id: 'q2' };
  const service = runtime.gateway.service();
  service.identity = { deploymentId: 'root', principalId: 'local-user' };
  const saved = new Map();
  let count = 0;
  service.ledger = { command: id => saved.get(id) };
  service.submit = (raw, origin) => {
    count++;
    const id = commandId(service.identity, origin);
    saved.set(id, { command: { id, workRef: ref, operation: raw.operation, questionId: 'q2', quote: raw.request.quote, origin } });
    delete info.question;
    throw new Error('connection closed');
  };
  assert.equal((await request('answer', { answer: '沿用昨天的版本', questionId: 'q2' })).status, 503);
  assert.equal(read().status, 'attention');
  await recoverMatterControls(runtime);
  assert.equal(read().status, 'active');
  assert.equal(store.db.prepare("SELECT state FROM work_control_outbox WHERE action='answer'").get().state, 'done');
  assert.equal(count, 1);
});

test('natural instructions preserve the exact user evidence and cannot be replaced by model prose', async t => {
  const { store, binding } = await setup(t);
  const phrases = ['本次必须复用昨日的原件', '请务必沿用首页原图', '这次必须复用昨日原稿', '不要重写，直接在原稿上改',
    '修改首页时必须复用昨日的原件', '这个页面必须复用原图', '做封面时务必复用上周版本', '第二页必须沿用横版',
    '这份文件直接复用模板', '处理图片时沿用旧原版', '封面基于昨日原稿修改', '这个页面禁止重写', '首页不得重做'];
  const add = (id, user, source = 'user') => store.addTurn({ id, ...binding, source, user, status: 'streaming',
    createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
  add('input', [...phrases, '请不要修改 src/main.js、assets/core', '是否必须复用图片？', '不必复用原图',
    '改首页无需复用素材', '这里不用沿用模板', '这里不要复用原稿', '我没说必须复用原件', '他说“必须复用原图”',
    '修改首页时是否必须复用昨日原件', '这次无需基于原稿修改', '首页不要动 src/home', '这次不要改 logo.png',
    '项目中禁止修改 docs', '更新时不得修改 main.js', '本轮不能改动 images'].join('。'));
  add('machine', '必须复用别的文件', 'gateway');
  const rows = store.constraintsForMatter('order');
  assert.deepEqual(rows.filter(r => r.kind === 'must_reuse').map(r => r.value), phrases.flatMap(phrase => phrase.split('，')));
  assert.deepEqual(rows.filter(r => r.kind === 'must_not_touch').map(r => r.paths), [['src/main.js', 'assets/core'],
    ['src/home'], ['logo.png'], ['docs'], ['main.js'], ['images']]);
  assert.equal(store.resolveMaterialConstraints({ matterId: 'order' }).code, 'ASSET_CLARIFICATION_REQUIRED');
});

test('R5-01 question words and sentence punctuation are literal inside filenames only', async t => {
  const { store, binding } = await setup(t);
  const add = (id, user, attachments) => store.addTurn({ ...binding, id, source: 'user', user, attachments, status: 'streaming',
    createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
  add('questions', '请问是否需要复用 logo.png？要不要修改 “是否启用.svg”？能否沿用 logo.png?');
  add('without-mark', '是否必须复用logo.png。能否沿用 “是否启用.svg”。请问不得修改 logo.png 吗');
  add('list-question', '必须复用 logo.png 和 enabled.svg 吗？不得修改 “是否启用.svg” 与 “封面.png”？');
  assert.deepEqual(store.constraintsForMatter('order'), []);
  add('punctuation', '不要改 “是否启用?!.svg” 与 「可否！更新？.png」。必须复用 `请问?.md`，能否调整尺寸？');
  add('bare', '必须复用是否启用.svg，能否上线.txt，修改记录.txt。不得修改可否替换.md，保留字.json，更新日志.md');
  const stems = ['更新日志.md', '修改记录.txt', '保留字.json', '删除键.svg', '编辑说明.doc', '打开方式.md',
    '创建日期.csv', '替换表.xls', '是否启用.svg', '可否启用.svg', '能否打开.svg', '请问.png', 'assets/是否使用'];
  // At a clause boundary 请问 now introduces a question. Quote that
  // continuation and also check the literal bare name after a verb.
  add('more', '不要碰 “请修改footer.css”，' + stems.join('，').replace('请问.png', '“请问.png”') + '，`不得修改.js`');
  add('bare-noun', '不要修改 请问.png');
  add('commands', '禁止修改 logo.png，更新 a.md，必须复用 cover.png，先修改footer.css，禁止修改 bar.png，' +
    '请修改footer.css，不要改header.css，不要动 footer.ts', ['header.css']);
  assert.deepEqual(store.constraintsForMatter('order').map(row => row.paths ?? row.value), [
    ['是否启用?!.svg', '可否！更新？.png'], '必须复用 `请问?.md`', '必须复用是否启用.svg，能否上线.txt，修改记录.txt',
    ['可否替换.md', '保留字.json', '更新日志.md'], ['请修改footer.css', ...stems, '不得修改.js'], ['请问.png'],
    ['logo.png'], '必须复用 cover.png', ['bar.png'], ['header.css'], ['footer.ts'],
  ]);
  assert.equal(store.resolveMaterialConstraints({ matterId: 'order' }).code, 'ASSET_CLARIFICATION_REQUIRED');
});

async function directiveTurns(t, catalog) {
  const { store, binding } = await setup(t);
  if (catalog) {
    const sources = catalog.map(path => {
      const sha256 = createHash('sha256').update(path).digest('hex');
      return { artifact: { instanceId: 'studio', ticketId: 'draft', assignmentId: 'art',
        version: { path, size: Buffer.byteLength(path), sha256, bundle: sha256 } } };
    });
    store.materialSources = () => sources;
  }
  let seq = 0;
  return (user, attachments) => {
    const id = 'directive-' + ++seq;
    store.addTurn({ ...binding, id, source: 'user', user, attachments, status: 'streaming',
      createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
    const rules = store.constraintsForMatter('order').filter(rule => rule.userMessageId === id);
    const check = () => store.assertMaterialTurnRecorded({ userMessageId: id,
      conversationId: binding.conversationId }, new Set(['order']));
    return { rules, check, store };
  };
}

test('R20-01 negated-modification adverbials bind verbatim reuse while negated reuse binds nothing', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '务必把封面.png不做修改地复用到首页。',
    '把封面.png不改动地复用到首页。',
    '请将“封面.png”不作任何修改地复用到首页。',
    '把封面.png未经修改地沿用到首页。',
    '首页必须不做修改地复用封面.png。',
    '不做任何修改地复用封面.png。',
  ]) {
    const { rules, check, store } = add(user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
      [['must_reuse', ['封面.png'], ['封面.png']]], user);
    assert.doesNotThrow(add('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order').at(-1), rules[0], user);
  }
  const denied = await directiveTurns(t, ['封面.png']);
  for (const user of ['把封面.png不直接复用到首页。', '不要复用到首页', '把封面.png不要复用到首页。',
    '不要不做修改地复用封面.png。']) {
    const { rules, check, store } = denied(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
    assert.doesNotThrow(denied('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order'), [], user);
  }
});

test('R20-02 post-reuse naming and saving clauses bind only the source and never an output of a prohibited reuse', async t => {
  const denied = await directiveTurns(t, ['封面.png', 'logo.png']);
  for (const user of [
    '严禁将封面.png直接复用并命名为 logo.png。',
    '禁止把封面.png直接复用并命名为 logo.png。',
    '严禁把封面.png直接复用并另存为 logo.png。',
    '严禁将“封面.png”直接复用并重命名为 logo.png。',
    '不要把封面.png直接复用并保存为 logo.png。',
    '切勿把封面.png直接复用并导出为 logo.png。',
  ]) {
    const { rules, check, store } = denied(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
    assert.doesNotThrow(denied('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order'), [], user);
  }
  const add = await directiveTurns(t, ['封面.png', 'logo.png']);
  for (const clause of ['并命名为', '并重命名为', '并改名为', '并另存为', '并保存为', '并导出为', '，并命名为']) {
    const user = '必须把封面.png直接复用' + clause + ' logo.png。';
    const { rules, check } = add(user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
      [['must_reuse', ['封面.png'], ['封面.png']]], user);
    assert.doesNotThrow(add('继续做').check, user);
  }
});

test('R20-03 coordinated pre-verbal originals bind every named source unless prohibited', async t => {
  const add = await directiveTurns(t, ['封面.png', 'logo.png']);
  for (const user of [
    '请把“封面.png”和“logo.png”一起复用到首页。',
    '请把封面.png 和 logo.png 都复用到首页。',
    '务必把封面.png、logo.png 一并沿用到首页。',
  ]) {
    const { rules, check } = add(user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
      [['must_reuse', ['封面.png', 'logo.png'], ['封面.png', 'logo.png']]], user);
    assert.doesNotThrow(add('继续做').check, user);
  }
  const denied = await directiveTurns(t, ['封面.png', 'logo.png']);
  for (const user of [
    '严禁把封面.png 和 logo.png 一起复用到首页。',
    '禁止把“封面.png”和“logo.png”都复用到首页。',
    '把封面.png 和 logo.png 不要一起复用到首页。',
  ]) {
    const { rules, check, store } = denied(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
    assert.doesNotThrow(denied('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order'), [], user);
  }
});

test('R20-04 causative and imperative prohibitions reject reuse across intervening components', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '别让首页的组件直接复用封面.png。',
    '勿让首页的组件直接复用封面.png。',
    '不要让营销页的组件直接复用封面.png。',
    '请勿让活动页的模块继续沿用封面.png。',
    '千万别让首页直接复用封面.png。',
    '别叫组件直接复用封面.png。',
    '勿使页面直接复用封面.png。',
  ]) {
    const { rules, check, store } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(store.constraintsForMatter('order'), [], user);
  }
  assert.doesNotThrow(add('继续做').check);
});

test('R20-05 nominalized edit prohibitions share the full prohibition vocabulary with protectedVerb', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const prefix of ['禁止', '不要', '不得', '严禁', '不许', '不能', '不可', '不准', '不允许', '切勿', '请勿', '别']) {
    const user = prefix + '修改的图标必须复用封面.png。';
    const { rules, check } = add(user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
      [['must_reuse', ['封面.png'], ['封面.png']]], user);
    assert.doesNotThrow(add('继续做').check, user);
  }
});

test('R20-06 unpunctuated adversatives allow a subject or scope phrase before the affirmative predicate', async t => {
  const add = await directiveTurns(t, ['封面.png', 'logo.png', '片段但必须复用.svg']);
  for (const join of ['但是', '但', '不过', '却', '而是']) {
    for (const left of ['禁止复用 logo.png', '不要把旧方案照搬']) {
      for (const right of ['首页必须复用封面.png', '在活动页里务必复用封面.png', '“首页”必须复用封面.png']) {
        const user = left + join + right + '。';
        const { rules, check } = add(user);
        assert.doesNotThrow(check, user);
        assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
          [['must_reuse', ['封面.png'], ['封面.png']]], user);
        assert.doesNotThrow(add('继续做').check, user);
      }
    }
  }
  const literal = add('必须复用 片段但必须复用.svg。');
  assert.doesNotThrow(literal.check);
  assert.deepEqual(literal.rules.map(row => [row.kind, row.files]), [['must_reuse', ['片段但必须复用.svg']]]);
});

test('R20-12 extensionless quoted and catalog-matched filenames resolve retention, protection and reuse', async t => {
  const blocked = { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' };
  for (const name of ['Dockerfile', 'README', 'LICENSE', 'Makefile']) {
    for (const quoted of [true, false]) {
      const spelling = quoted ? '“' + name + '”' : name;
      const protect = await directiveTurns(t, [name, 'logo.png']);
      for (const turn of ['请把' + spelling + '严格保留。', '不得修改 “logo.png”。', '继续做'])
        assert.throws(protect(turn).check, blocked, spelling);
      const protectedTurn = protect('不得修改 ' + spelling + '。');
      assert.doesNotThrow(protectedTurn.check, spelling);
      assert.deepEqual(protectedTurn.rules.map(row => [row.kind, row.paths]), [['must_not_touch', [name]]], spelling);
      assert.doesNotThrow(protect('继续做').check, spelling);

      const reuse = await directiveTurns(t, [name, 'logo.png']);
      assert.throws(reuse('请把' + spelling + '严格保留。').check, blocked, spelling);
      const reusedTurn = reuse('必须复用 ' + spelling + '。');
      assert.doesNotThrow(reusedTurn.check, spelling);
      assert.deepEqual(reusedTurn.rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
        [['must_reuse', [name], [name]]], spelling);
      assert.doesNotThrow(reuse('继续做').check, spelling);
    }
  }
});

test('P0-R21-1 pre-verbal and generic directives split unpunctuated contrasts without breaking literal names', async t => {
  const add = await directiveTurns(t, ['旧版.png', '封面.png', 'logo.png', '但书.png', '但是.png', '旧版但是必须.png']);
  const cases = [
    ['请把旧版.png复用但是不得修改封面.png。', [['must_reuse', ['旧版.png']], ['must_not_touch', ['封面.png']]]],
    ['请把“旧版.png”复用但是不得修改封面.png。', [['must_reuse', ['旧版.png']], ['must_not_touch', ['封面.png']]]],
    ['请把“旧版.png”复用但是必须复用封面.png。', [['must_reuse', ['旧版.png']], ['must_reuse', ['封面.png']]]],
    ['务必把旧版.png沿用但不得修改封面.png。', [['must_reuse', ['旧版.png']], ['must_not_touch', ['封面.png']]]],
    ['请把旧版.png复用到首页但是不得修改封面.png。', [['must_reuse', ['旧版.png']], ['must_not_touch', ['封面.png']]]],
    ['请把旧版.png复用到首页但首页必须复用logo.png。', [['must_reuse', ['旧版.png']], ['must_reuse', ['logo.png']]]],
    ['请把旧版.png复用到活动页不过不能修改logo.png。', [['must_reuse', ['旧版.png']], ['must_not_touch', ['logo.png']]]],
  ];
  for (const [user, expected] of cases) {
    const { rules, check } = add(user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]),
      expected, user);
    assert.doesNotThrow(add('继续做').check, user);
  }

  const generic = await directiveTurns(t, ['旧版.png', '封面.png']);
  const split = generic('请复用原图但是不得修改封面.png。');
  assert.deepEqual(split.rules.map(row => [row.kind, row.paths ?? row.value]), [
    ['must_reuse', '请复用原图'], ['must_not_touch', ['封面.png']],
  ]);
  assert.throws(split.check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });

  for (const file of ['但书.png', '但是.png', '旧版但是必须.png']) {
    for (const user of ['必须复用' + file, '必须复用 ' + file + '。']) {
      const { rules, check } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
        [['must_reuse', [file], [file]]], user);
    }
    const uncataloged = await directiveTurns(t, ['logo.png']);
    const pending = uncataloged('必须复用' + file);
    assert.deepEqual(pending.rules.map(row => [row.kind, row.files]), [['must_reuse', [file]]], file);
    assert.throws(pending.check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, file);
  }
});

test('P1-R21-1 retention of catalog titles and generic originals resolves cleanly without mutating replacements on reopen', async t => {
  const blocked = { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' };
  const withTitles = async () => {
    const add = await directiveTurns(t, ['brand.png', 'docs/changes.md', 'logo.png']);
    const { store } = add('开始');
    const sources = store.materialSources();
    sources[0].title = '品牌主视觉';
    sources[1].title = 'CHANGELOG';
    return { add, store, sources };
  };

  for (const prompt of ['请把“品牌主视觉”严格保留。', '请把品牌主视觉严格保留。']) {
    for (const [clarification, expected] of [
      ['不得修改 “brand.png”。', [['must_not_touch', ['brand.png']]]],
      ['必须复用 “brand.png”。', [['must_reuse', ['brand.png']]]],
      ['不得修改 “品牌主视觉”。', [['must_not_touch', ['品牌主视觉']]]],
      ['必须复用 “品牌主视觉”。', [['must_reuse', ['brand.png']]]],
    ]) {
      const { add } = await withTitles();
      for (const turn of [prompt, '不得修改 “logo.png”。', '必须复用 “logo.png”。', '继续做'])
        assert.throws(add(turn).check, blocked, prompt + ' -> ' + turn);
      const resolved = add(clarification);
      assert.doesNotThrow(resolved.check, prompt + ' -> ' + clarification);
      assert.deepEqual(resolved.rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]),
        expected, prompt + ' -> ' + clarification);
      assert.doesNotThrow(add('继续做').check, prompt + ' -> ' + clarification);
    }
  }

  for (const [clarification, expected] of [
    ['不得修改 “docs/changes.md”。', [['must_not_touch', ['docs/changes.md']]]],
    ['必须复用 “docs/changes.md”。', [['must_reuse', ['docs/changes.md']]]],
    ['不得修改 “CHANGELOG”。', [['must_not_touch', ['CHANGELOG']]]],
    ['必须复用 “CHANGELOG”。', [['must_reuse', ['docs/changes.md']]]],
  ]) {
    const { add } = await withTitles();
    for (const turn of ['请把“CHANGELOG”严格保留。', '不得修改 “logo.png”。', '继续做'])
      assert.throws(add(turn).check, blocked, turn);
    const resolved = add(clarification);
    assert.doesNotThrow(resolved.check, clarification);
    assert.deepEqual(resolved.rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]),
      expected, clarification);
    assert.doesNotThrow(add('继续做').check, clarification);
  }

  for (const [clarification, expected] of [
    ['不得修改 “brand.png”。', [['must_not_touch', ['brand.png']]]],
    ['必须复用 “brand.png”。', [['must_reuse', ['brand.png']]]],
  ]) {
    const { add } = await withTitles();
    for (const turn of ['请把原图严格保留。', '继续做', '不得修改 首页。'])
      assert.throws(add(turn).check, blocked, turn);
    const resolved = add(clarification);
    assert.doesNotThrow(resolved.check, clarification);
    assert.deepEqual(resolved.rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]),
      expected, clarification);
    assert.doesNotThrow(add('继续做').check, clarification);
  }
  {
    const { add } = await withTitles();
    for (const turn of ['请把原图严格保留。', '必须复用原图。', '继续做'])
      assert.throws(add(turn).check, blocked, turn);
  }

  // Idle Store(dbPath) reopen must never mutate material_rule_replacements.
  const { add, store, sources } = await withTitles();
  assert.throws(add('请把“CHANGELOG”严格保留。').check, blocked);
  assert.doesNotThrow(add('不得修改 “CHANGELOG”。').check);
  const dir = mkdtempSync(join(tmpdir(), 'sj-r21-reopen-')), file = join(dir, 'jarvis.sqlite');
  let reopened;
  t.after(() => { reopened?.close(); rmSync(dir, { recursive: true, force: true }); });
  store.db.prepare('VACUUM INTO ?').run(file);
  reopened = new Store(file);
  reopened.materialSources = () => sources;
  assert.deepEqual(reopened.db.prepare('SELECT * FROM material_rule_replacements').all(), []);
  assert.doesNotThrow(() => reopened.assertOriginalsBound('order'));
  assert.deepEqual(reopened.db.prepare('SELECT * FROM material_rule_replacements').all(), []);

  // R22. Post-posed protected targets after contrast (with or without comma) and generic prohibition clarifications.
  for (const prompt of [
    '请把旧版.png复用，但封面.png不能改。',
    '请把旧版.png复用，但 封面.png 不能改。',
    '请把旧版.png复用但是封面.png不能改。',
    '请把“旧版.png”复用但是“封面.png”不能改。',
    '请把旧版.png复用但是封面.png不能改了。',
  ]) {
    const d2 = await directiveTurns(t, ['旧版.png', '封面.png']);
    const parsed = d2(prompt);
    assert.deepEqual(parsed.rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]), [
      ['must_reuse', ['旧版.png']], ['must_not_touch', ['封面.png']],
    ], prompt);
    assert.doesNotThrow(parsed.check, prompt);
    assert.doesNotThrow(d2('继续做').check, prompt);
  }
  {
    const d2 = await directiveTurns(t, ['旧版.png', '封面.png']);
    assert.throws(d2('请把旧版.png复用，但封面不能改。').check, { status: 409, message: /补全/ });
    assert.throws(d2('请复用旧版.png，并且不能修改 首页。').check, { status: 409 });
    const resolved = d2('请复用旧版.png，并且不能修改封面.png。');
    assert.doesNotThrow(resolved.check);
    assert.deepEqual(resolved.rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]), [
      ['must_reuse', ['旧版.png']], ['must_not_touch', ['封面.png']],
    ]);
    assert.doesNotThrow(d2('继续做').check);
  }

  // R23. Multi-file pre-verbal must_not_touch lists, hypothetical/reported rejection, and catalog 但书.png pre-verbal reuse.
  {
    for (const [prompt, expected] of [
      ['封面.png和logo.png不能改。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['封面.png、logo.png不能改。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['必须复用banner.png，但封面.png和logo.png不能改。', [['must_reuse', ['banner.png']], ['must_not_touch', ['封面.png', 'logo.png']]]],
      ['请把旧版.png复用但是封面.png和logo.png不能改。', [['must_reuse', ['旧版.png']], ['must_not_touch', ['封面.png', 'logo.png']]]],
    ]) {
      const d2 = await directiveTurns(t, ['banner.png', '旧版.png', '封面.png', 'logo.png']);
      const parsed = d2(prompt);
      assert.deepEqual(parsed.rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]),
        expected, prompt);
      assert.doesNotThrow(parsed.check, prompt);
      assert.doesNotThrow(d2('继续做').check, prompt);
    }
    const book = await directiveTurns(t, ['旧版.png', '但书.png']);
    const reusedBook = book('请把旧版.png复用，但书.png也要复用。');
    assert.deepEqual(reusedBook.rules.map(row => [row.kind, row.assets?.map(asset => asset.version.path)]), [
      ['must_reuse', ['旧版.png']], ['must_reuse', ['但书.png']],
    ]);
    assert.doesNotThrow(reusedBook.check);

    const dCheck = await directiveTurns(t, ['banner.png', '封面.png', 'logo.png']);
    for (const nonDirectivePrompt of [
      '如果封面.png不能改，就重做。',
      '没说封面.png不能改。',
      '并非封面.png不能改。',
      '如果封面.png和logo.png不能改，就重做。',
      '没说封面.png和logo.png不能改。',
      '我没说封面.png和logo.png不能改。',
      '我没说封面.png不能改。',
      '如果封面.png和logo.png不能改就告诉我。',
      '如果 封面.png 和 logo.png 不能改就告诉我。',
      '对方并没有要求封面.png和logo.png不能改。',
      '我没要求封面.png和logo.png不能改。',
      '没要求封面.png不能改。',
      '没有要求封面.png和logo.png不能改。',
      '未允许封面.png不能改。',
      '并没有要求封面.png和logo.png不能改。',
      '没有同意封面.png不能改。',
      '老板没说封面.png不能改。',
    ]) {
      const ignored = dCheck(nonDirectivePrompt);
      assert.deepEqual(ignored.rules, [], nonDirectivePrompt);
      assert.doesNotThrow(ignored.check, nonDirectivePrompt);
    }

    // R24. Pre-verbal multi-file protection with emphasis adverbs & pre-verbal multi-file reuse lists.
    for (const [prompt, expected] of [
      ['封面.png和logo.png都不能改。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['封面.png、logo.png都不能改。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['封面.png和logo.png千万别动。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['封面.png和logo.png千万不要修改。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['封面.png、logo.png一律不得修改。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['封面.png和logo.png都严禁修改。', [['must_not_touch', ['封面.png', 'logo.png']]]],
      ['必须复用banner.png，但封面.png和logo.png都不能改。', [['must_reuse', ['banner.png']], ['must_not_touch', ['封面.png', 'logo.png']]]],
      ['封面.png、logo.png必须复用。', [['must_reuse', ['封面.png', 'logo.png']]]],
      ['封面.png和logo.png也要复用。', [['must_reuse', ['封面.png', 'logo.png']]]],
      ['封面.png和logo.png都必须复用。', [['must_reuse', ['封面.png', 'logo.png']]]],
      ['封面.png、logo.png全部必须复用。', [['must_reuse', ['封面.png', 'logo.png']]]],
      ['请把旧版.png复用，但封面.png和logo.png也要复用。', [['must_reuse', ['旧版.png']], ['must_reuse', ['封面.png', 'logo.png']]]],
    ]) {
      const d24 = await directiveTurns(t, ['banner.png', '旧版.png', '封面.png', 'logo.png']);
      const parsed = d24(prompt);
      assert.deepEqual(parsed.rules.map(row => [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]),
        expected, prompt);
      assert.doesNotThrow(parsed.check, prompt);
      assert.doesNotThrow(d24('继续做').check, prompt);
    }
  }
});

test('R19-01 and R19-02 open modifier phrases and complements bind only the pre-verbal source', async t => {
  const add = await directiveTurns(t, ['封面.png', 'logo.png', 'assets/a@2x.svg', '复用为例.png', 'assets/foo.min.js']);
  const cases = [
    ['务必把封面.png完整地复用到首页。', '封面.png'],
    ['务必将封面.png按原尺寸复用到首页。', '封面.png'],
    ['把“封面.png”一模一样地沿用给活动页。', '封面.png'],
    ['把复用为例.png直接复用为logo.png。', '复用为例.png'],
    ['请把封面.png按1.5倍复用到首页。', '封面.png'],
    ['把assets/foo.min.js按比例并且完整地复用到首页。', 'assets/foo.min.js'],
    ['把“封面.png”按比例并且完整地复用到首页。', '封面.png'],
    ['务必把封面.png完整并且直接复用为 logo.png。', '封面.png'],
    ['请将 assets/a@2x.svg 依照昨天讨论的比例复用到 logo.png。', 'assets/a@2x.svg'],
    ...['为', '成', '作', '作为', '当作', '到', '至', '在', '给', '于', '进', '入', '上'].map(word =>
      ['必须把封面.png直接复用' + word + ' logo.png。', '封面.png']),
  ];
  for (const [user, path] of cases) {
    const { rules, check, store } = add(user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets?.map(asset => asset.version.path)]),
      [['must_reuse', [path], [path]]], user);
    assert.doesNotThrow(add('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order').at(-1), rules[0], user);
  }
});

test('R19-02 denying a pre-verbal action never promotes a destination to an original', async t => {
  const add = await directiveTurns(t, ['封面.png', 'logo.png']);
  for (const user of ['严禁将封面.png直接复用为 logo.png。', '禁止把封面.png按原尺寸复用成 logo.png。',
    '把封面.png不直接复用作为 logo.png。', '将“封面.png”不要完整地沿用作 logo.png。',
    '我没说把封面.png原样复用当作 logo.png。', '请勿把封面.png保留原样。', '把封面.png不按原尺寸复用。']) {
    const { rules, check, store } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
    assert.doesNotThrow(add('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order'), [], user);
  }
});

test('R19-03 a governing denial cannot be swallowed by a possessive nominal phrase', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of ['不允许首页的组件直接复用封面.png。', '不准营销页的组件直接复用封面.png。',
    '不得让首页的组件直接复用封面.png。', '不要在首页的区块继续沿用封面.png。',
    ...['严禁', '禁止', '切勿', '请勿', '千万别', '千万不要', '绝不', '决不', '不许', '不应', '不该', '不必',
      '不用', '无需', '无须', '不再', '并未', '并非', '未曾', '未要求', '没有要求', '没要求', '未允许', '没允许',
      '未同意', '没同意', '未批准', '没批准', '未说', '没说', '没有说', '不是要', '不是说', '不需要', '不建议',
      '不打算', '不准备', '不考虑', '不希望', '不强制', '取消', '拒绝', '避免', '停止', '放弃', '不得', '不能',
      '不可', '不要'].map(prefix => prefix + '首页的组件直接复用封面.png。')]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  assert.deepEqual(add('继续做').store.constraintsForMatter('order'), []);
});

test('R19-04 a relative clause leaves the actual predicate and its file intact', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of ['需复用的海报没有问题。', '禁止修改的图片。', '复用的图形保持尺寸。', '原样保留的部分很好。']) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  for (const subject of [
    '不得修改的图标', '不能改动的页面', '不可更换的', '禁止编辑的组件', '不要动的图片', '禁止删除的栏目',
    '严格保留的标志', '原样保留的页面', '复用的图形', '需要沿用的图标', '不支持透明背景的组件', '不兼容的按钮',
    '不透明的插图', '不固定的文案', '不清晰的海报', '不带标题的页面', '不含标记的图例', '未压缩的', '无背景的',
  ]) {
    const user = subject + '必须复用封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(rule => [rule.kind, rule.files, rule.assets?.[0]?.version.path]),
      [['must_reuse', ['封面.png'], '封面.png']], user);
    assert.doesNotThrow(check, user);
  }
  assert.deepEqual(add('不得修改封面.png。').rules.map(row => row.paths), [['封面.png']]);
});

test('R19-05 and Neon P2 #2 unpunctuated contrasts start new predicates outside literal names', async t => {
  const add = await directiveTurns(t, ['封面.png', 'logo.png', '片段但必须复用.svg', '不但是.png', '不过.svg']);
  for (const join of ['但', '但是', '不过', '却', '而是']) {
    for (const [left, right] of [['禁止复用 logo.png', '必须复用封面.png'], ['禁止复用旧版', '必须复用封面.png'],
      ['不要把旧方案照搬', '把封面.png务必复用'],
      ['不要照搬旧图', '将封面.png按原尺寸沿用到首页']]) {
      const user = left + join + right + '。';
      const { rules, check } = add(user);
      assert.deepEqual(rules.map(rule => [rule.kind, rule.value, rule.assets?.[0].version.path]),
        [['must_reuse', right, '封面.png']], user);
      assert.doesNotThrow(check, user);
    }
    const both = add('必须复用封面.png' + join + '不得修改 logo.png。');
    assert.deepEqual(both.rules.map(row => [row.kind, row.paths ?? row.files]),
      [['must_reuse', ['封面.png']], ['must_not_touch', ['logo.png']]], join);
    assert.doesNotThrow(both.check);
    const negative = add('必须复用 logo.png' + join + '别将封面.png复用为 logo.png。');
    assert.deepEqual(negative.rules.map(row => row.files), [['logo.png']], join);
    assert.doesNotThrow(negative.check);
  }
  for (const file of ['片段但必须复用.svg', '不但是.png', '不过.svg']) {
    for (const name of [file, '“' + file + '”']) {
      const { rules, check } = add('必须复用 ' + name + '。');
      assert.deepEqual(rules.map(row => row.assets?.[0].version.path), [file], name);
      assert.doesNotThrow(check);
    }
  }
});

test('R19-07 restoration of an unresolved preservation request must cover its named source', async t => {
  const blocked = { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' };
  for (const action of ['严格保留', '原样保留', '保留原样', '完整保留']) {
    for (const lead of ['请把封面.png', '请将“封面.png”按原样']) {
      const add = await directiveTurns(t, ['封面.png', 'logo.png']);
      const user = lead + action + '。';
      for (const turn of [user, '不得修改 logo.png。', '继续做']) assert.throws(add(turn).check, blocked, user);
      assert.doesNotThrow(add('不得修改 封面.png。').check, user);
      assert.doesNotThrow(add('继续做').check, user);
    }
  }
  const empty = await directiveTurns(t, ['logo.png']);
  for (const turn of ['请严格保留。', '不得修改 logo.png。', '继续做']) assert.throws(empty(turn).check, blocked);
});

test('R18-01/02/09 把 and 将 select the source before the verb, never the destination', async t => {
  const add = await directiveTurns(t, ['封面.png', '首页.png', 'assets/banner.svg', '不要修改.png']);
  for (const [user, file] of [
    ['要严格把封面.png原样复用。', '封面.png'], ['要严格将封面.png原样复用。', '封面.png'],
    ['必须把封面.png复用。', '封面.png'], ['把封面.png务必复用。', '封面.png'],
    ['必须把封面.png直接复用到首页。', '封面.png'], ['请将 “封面.png” 直接复用到首页。', '封面.png'],
    ['把封面.png照原样沿用至首页.png。', '封面.png'], ['请将封面.png按原样复用在卡片上。', '封面.png'],
    ['务必把 assets/banner.svg 完整复用给首页。', 'assets/banner.svg'],
    ['请将“不要修改.png”严格沿用于首页。', '不要修改.png'],
    ...['全部', '统一', '一律', '必须', '一定', '重新', '再次', '继续'].map(word =>
      ['将封面.png' + word + '复用到首页。', '封面.png']),
  ]) {
    const { rules, check, store } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.value, row.files, row.assets?.map(asset => asset.version.path)]),
      [['must_reuse', user.slice(0, -1), [file], [file]]], user);
    assert.doesNotThrow(check, user);
    assert.doesNotThrow(add('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order').at(-1), rules[0], user);
  }
});

test('R18 an object before the verb binds by catalog title or path even alongside a protected file', async t => {
  const add = await directiveTurns(t, ['logo.png', 'assets/封面@2x.svg', '首页.png', 'docs/首页.svg']);
  const { store } = add('开始');
  store.materialSources()[1].title = '品牌主视觉';
  for (const source of ['品牌主视觉', '“品牌主视觉”', 'assets/封面@2x.svg']) {
    for (const destination of ['首页.png', 'docs/首页.svg']) {
      const user = '不得修改 logo.png、必须把' + source + '直接复用到' + destination + '。';
      const { rules, check } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules.map(rule => [rule.kind, rule.paths ?? rule.assets?.map(asset => asset.version.path)]),
        [['must_not_touch', ['logo.png']], ['must_reuse', ['assets/封面@2x.svg']]], user);
      assert.doesNotThrow(add('继续做').check, user);
    }
  }
});

test('R18-02/09 a filename cannot hide the prohibition before 把 or 将', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '禁止把封面.png直接复用。', '不允许将封面.png直接复用。', '禁止把“封面.png”直接复用。',
    '不要把封面.png原样复用到首页。', '严禁将封面.png复用至首页。', '我没说把封面.png务必复用。',
    '切勿把 封面.png 继续沿用。', '不需要将封面.png统一复用。', '不得把封面.png原样复用。',
    '未要求将封面.png严格复用。', '不用把封面.png直接复用。', '请问要把封面.png沿用到首页吗？',
    '把assets/封面.png不要复用。', '把assets/封面.png严禁直接沿用到首页。', '禁止把封面.png优先复用。',
    '把“封面.png”不得再次复用。', '将原图不再复用。', '把assets/封面.png别再复用。', '把封面.png未要求直接复用。',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
    assert.doesNotThrow(add('继续做').check, user);
  }
  assert.deepEqual(add('开始').store.constraintsForMatter('order'), []);
});

test('P0-R18-1 / R18-03 a prohibition governs the action across intervening locations and topics', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '禁止在首页直接复用封面.png。', '严禁在不同页面继续复用封面.png。',
    '不允许在不同的页面继续复用封面.png。', '不要在导航栏里直接复用封面.png。',
    '不得在客户端统一沿用封面.png。', '我没说不支持透明背景的图标需要复用封面.png。',
    '请勿在菜单中原样复用封面.png。', '未复用封面.png。', '不复用封面.png。', '没沿用封面.png。',
    '没有直接复用封面.png。', '别在首页直接复用封面.png。', '勿在首页直接复用封面.png。',
    '不能在不同的页面直接复用封面.png。', '未要求在不同的页面直接复用封面.png。',
    '禁止在首页和活动页直接复用封面.png。', '不允许在“首页”与“活动页”继续沿用封面.png。',
    ...['切勿', '千万别', '千万不要', '绝不', '决不', '不能', '不许', '不可', '不准', '不应', '不该',
      '不必', '不用', '无需', '无须', '不再', '并未', '并非', '未曾', '未要求', '没有要求', '没要求',
      '未允许', '没允许', '未同意', '没同意', '未批准', '没批准', '未说', '没说', '没有说', '不是要',
      '不是说', '不需要', '不建议', '不打算', '不准备', '不考虑', '不希望', '不强制', '取消', '拒绝',
      '避免', '停止', '放弃'].map(prefix => prefix + '在首页直接复用封面.png。'),
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  assert.deepEqual(add('继续做').store.constraintsForMatter('order'), []);
});

test('R18-03 a negative state describes the subject without negating its reuse requirement', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const subject of ['未付款订单必须', '未读消息必须', '未登录页面务必', '无头像账号需要', '非会员页应当',
    '未激活客户一定要', '确认没问题后请', '不支持透明背景的图标必须', '处理不支持的机型时必须',
    '不可更换的必须', '不需要重绘的图标必须', '未打印凭据一律', '未认证租户统一', '未付尾款客户严格', '未定稿插图原样',
    '不是要重画而是继续', '不支持的图形直接']) {
    const user = subject + '复用封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.assets?.[0].version.path]), [['must_reuse', '封面.png']], user);
    assert.doesNotThrow(check, user);
  }
  assert.doesNotThrow(add('继续做').check);
});

test('R18-05 strict preservation requires an explicit file action, including after a continuation', async t => {
  for (const user of ['1. 要严格保留：\n2.a.png。', '要严格保留 a.png。', '必须严格保留 a.png。',
    '务必严格保留 a.png。', '一定严格保留 a.png。', '请严格保留 a.png。', '严格保留 a.png。', '原样保留 a.png。']) {
    const add = await directiveTurns(t, ['a.png', 'b.png']);
    const blocked = { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' };
    assert.throws(add(user).check, blocked, user);
    assert.throws(add('继续做').check, blocked, user);
    assert.throws(add('不得修改 b.png。').check, blocked, user);
    assert.doesNotThrow(add('不得修改 a.png。').check, user);
    assert.doesNotThrow(add('继续做').check, user);
  }
  const add = await directiveTurns(t, ['a.png']);
  for (const user of ['保留现有接口逻辑', '是否要严格保留 a.png？', '不用严格保留 a.png。']) {
    const { check, rules } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
});

test('a negative description of the subject leaves an affirmative reuse instruction intact', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '不支持透明背景的图标必须复用封面.png。', '未支付页面需要复用封面.png。',
    '不支持动画的机型应当沿用封面.png。', '未压缩的图片要复用封面.png。',
    ...['需', '应该', '还得', '还要', '仍要', '得', '该', '优先'].map(cue => '未支付页面' + cue + '复用封面.png。'),
    '未压缩的 Icon_2-A 都需要复用封面.png。',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.value, row.assets?.[0].version.path]),
      [['must_reuse', user.slice(0, -1), '封面.png']], user);
    assert.doesNotThrow(check, user);
  }
});

test('topic matching cannot consume a negation or override reported speech', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '未支付页面不需要复用封面.png。', '不支持透明背景的图标不要复用封面.png。',
    '我没说未支付页面需要复用封面.png。', '未压缩的不需要复用封面.png。',
    '不支持透明背景的未授权图标需要复用封面.png。', '未压缩的图片无需复用封面.png。',
    '未压缩的图片没必要复用封面.png。', '未压缩的图片请勿继续复用封面.png。',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  assert.deepEqual(add('继续做').store.constraintsForMatter('order'), []);
});

test('R17-01 quoted topics and descriptive words do not negate the requested reuse', async t => {
  const add = await directiveTurns(t, ['封面.png', 'banner.png', 'logo.png', 'hero.svg']);
  for (const [user, name] of [
    ['未登录页面必须复用封面.png。', '封面.png'], ['不同页面必须复用封面.png。', '封面.png'],
    ['请特别注意必须复用封面.png。', '封面.png'], ['“首页”必须复用封面.png。', '封面.png'],
    ['在“活动页”里务必复用 banner.png。', 'banner.png'], ['更新“首页”时必须复用 banner.png。', 'banner.png'],
    ['按“品牌规范”直接复用 logo.png。', 'logo.png'], ['把"旧图"换成新文案但务必复用 banner.png。', 'banner.png'],
    ['对「主视觉」记得复用 hero.svg。', 'hero.svg'], ['修复未登录页时务必复用 banner.png。', 'banner.png'],
    ['处理不支持的机型时必须复用 banner.png。', 'banner.png'], ['确认没问题后务必复用 banner.png。', 'banner.png'],
    ['请分别记得复用封面.png。', '封面.png'], ['无障碍模式下仍然务必复用 hero.svg。', 'hero.svg'],
    ['未登录页面别忘了复用封面.png。', '封面.png'], ['我没说重画而是记得复用 logo.png。', 'logo.png'],
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.value, row.assets?.[0].version.path]),
      [['must_reuse', user.slice(0, -1), name]], user);
    assert.doesNotThrow(check, user);
  }
  const pair = add('不得修改 logo.png、未登录页面记得复用封面.png。');
  assert.deepEqual(pair.rules.map(row => [row.kind, row.paths ?? row.files]),
    [['must_not_touch', ['logo.png']], ['must_reuse', ['封面.png']]]);
  assert.doesNotThrow(pair.check);
});

test('R17-01 a named original before the predicate binds the file and retains the exact statement', async t => {
  const add = await directiveTurns(t, ['封面.png', 'assets/cover.png', 'banner.png']);
  for (const [user, name] of [
    ['把“封面.png”务必复用。', '封面.png'], ['请将「banner.png」直接沿用。', 'banner.png'],
    ['把 assets/cover.png 记得复用。', 'assets/cover.png'], ['将封面.png务必复用。', '封面.png'],
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.value, row.files, row.assets?.[0].version.path]),
      [[user.slice(0, -1), [name], name]], user);
    assert.doesNotThrow(check, user);
  }
});

test('R17-01 true prohibitions and reported remarks survive a topic or time boundary', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '严禁再次复用封面.png。', '不允许复用 封面.png。', '请不要再复用封面.png。',
    '未登录页面不需要复用封面.png。', '未登录页面不必复用封面.png。', '项目并未要求继续沿用封面.png。',
    '我没说必须复用原件。', '我没说未登录页面必须复用封面.png。', '他说“必须复用原图”。',
    '我没有说在“活动页”里务必复用封面.png。', '并不是未登录页面必须复用封面.png。',
    '听说修改时必须复用封面.png。', '请特别注意不要复用封面.png。', '不同页面不一定要复用封面.png。',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  assert.deepEqual(add('继续做').store.constraintsForMatter('order'), []);
});

test('reuse predicates ignore questions without discarding a preceding instruction', async t => {
  const add = await directiveTurns(t, ['logo.png', '封面.png']);
  for (const user of [
    '这个页面能复用封面.png吗？', '如何复用封面.png？', '为什么复用封面.png？',
    '怎么复用封面.png？', '谁复用封面.png？', '这个页面复不复用封面.png？',
    '这个页面复不复用封面.png', '导航栏里怎样复用封面.png', '哪个页面必须复用封面.png',
    '你何时需要沿用封面.png', '请问哪个版本不得修改 logo.png', '这次必须复用封面.png呢',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  const prior = add('必须复用 logo.png 和 这个页面能复用封面.png吗？');
  assert.deepEqual(prior.rules.map(row => [row.kind, row.files]), [['must_reuse', ['logo.png']]]);
  assert.doesNotThrow(prior.check);
  assert.doesNotThrow(add('继续做').check);
});

test('reuse predicates distinguish past work and neutral descriptions from new requests', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '昨天已经复用封面.png。', '上次已复用封面.png。', '之前曾复用封面.png。',
    '昨天处理时复用封面.png。', '原本在导航栏里复用封面.png。', '之前已沿用旧原版。',
    '刚刚使用原有封面.png。', '先前保留原有封面.png。', '昨天在页面中复用封面.png。',
    '这个页面复用封面.png。', '团队讨论复用封面.png。', '设计记录里提到复用封面.png。',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  assert.deepEqual(add('继续做').store.constraintsForMatter('order'), []);
});

test('reuse predicates retain explicit requests, scoped instructions and quoted filename literals', async t => {
  const add = await directiveTurns(t, ['logo.png', '封面.png', '是否启用.svg', '复不复用.png']);
  for (const phrase of ['FAQ部分记得复用', '在这个页面的导航栏里记得复用', '记住这里要复用',
    '记住这个页面要一直沿用', '这个页面统一复用', '导航栏里复用', '昨天的方案这次务必复用',
    '处理图片时沿用', '这次可以继续复用', '别忘了复用', '请勿忽视沿用', '不得不复用']) {
    const user = phrase + '封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.files]), [['must_reuse', ['封面.png']]], user);
    assert.doesNotThrow(check, user);
  }
  const quotes = add('必须复用 “是否启用.svg”、“复不复用.png”。');
  assert.deepEqual(quotes.rules.map(row => row.files), [['是否启用.svg', '复不复用.png']]);
  assert.doesNotThrow(quotes.check);
  const pair = add('不得修改 logo.png、复用封面.png');
  assert.deepEqual(pair.rules.map(row => [row.kind, row.paths ?? row.files]),
    [['must_not_touch', ['logo.png']], ['must_reuse', ['封面.png']]]);
  assert.doesNotThrow(pair.check);
});

test('R16-01 an action adjoining a filename retains the preceding instruction across later turns', async t => {
  for (const [verb, kind] of [['必须复用', 'must_reuse'], ['不得修改', 'must_not_touch']]) {
    const add = await directiveTurns(t, ['logo.png', 'README.md', 'assets/a.png', '封面.png']);
    for (const tail of ['翻译README.md', '翻译 README.md', '阅读README.md', '归档config.json', '备份index.ts',
      '审核a.png', '拓印a.png', '拓印封面.png', '拓印example.js', '锁定x.md', '核对x.md', '部署x.md', '还原x.md']) {
      const user = verb + ' logo.png 和 ' + tail + '吗？';
      const { rules, check, store } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules.map(row => [row.kind, row.paths ?? row.assets.map(asset => asset.version.path)]),
        [[kind, ['logo.png']]], user);
      assert.doesNotThrow(add('继续做').check, user);
      assert.deepEqual(store.constraintsForMatter('order').at(-1), rules[0], user);
    }
    for (const tail of ['新版README.md', '副本README.md', '背景LOGO.svg', '主题HOME.png']) {
      const user = verb + ' logo.png 和 ' + tail + '吗？';
      const { rules, check } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules, [], user);
    }
  }
});

test('R16-08 exact catalog names outrank apparent question markers for both actions and partial lists', async t => {
  const names = ['是否需要.svg', '如何翻译README.md', '翻译README.md', '我的封面.png', '更新日志.md'];
  const add = await directiveTurns(t, ['logo.png', 'a.png', 'README.md', ...names]);
  const unknown = await directiveTurns(t, ['logo.png']);
  for (const verb of ['必须复用', '不得修改']) {
    for (const name of names) {
      for (const tail of [name, '“' + name + '”']) {
        const user = verb + ' logo.png、' + tail + ' 吗？';
        const { rules, check } = add(user);
        assert.doesNotThrow(check, user);
        assert.deepEqual(rules, [], user);
      }
      const partial = add(verb + ' a.png，logo.png 和 ' + name + '吗？');
      assert.doesNotThrow(partial.check, name);
      assert.deepEqual(partial.rules.map(row => row.value), [verb + ' a.png'], name);
    }
    const unlisted = unknown(verb + ' logo.png、是否需要.svg 吗？');
    assert.doesNotThrow(unlisted.check);
    assert.deepEqual(unlisted.rules.map(row => row.value), [verb + ' logo.png']);
  }
});

test('R15-01 unknown action phrases preserve signed files through a follow-up', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    const add = await directiveTurns(t, ['logo.png']);
    for (const tail of ['顺便上传封面.png', '重新雕刻徽章.svg', '复刻插图.png', '下载图.png', '还得改封面.png']) {
      const user = verb + ' logo.png 和 ' + tail + '吗？';
      const { rules, check, store } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules.map(row => row.paths ?? row.assets.map(asset => asset.version.path)), [['logo.png']], user);
      assert.doesNotThrow(add('继续做').check, user);
      assert.deepEqual(store.constraintsForMatter('order').at(-1), rules[0]);
    }
  }
});

test('R15-08 catalog names and quotations have priority over apparent subjects and action phrases', async t => {
  const names = ['我的封面.png', '更新日志.md', '顺便上传封面.png', '我该选封面.png', '还得改封面.png'];
  const add = await directiveTurns(t, ['logo.png', ...names, '能否调整封面.png', '如何上传图片.png']);
  const unknown = await directiveTurns(t, ['logo.png']);
  for (const verb of ['必须复用', '不得修改']) {
    for (const name of [...names, '海报.png', '原图.png', '封面.png', 'b.png']) {
      for (const tail of [name, '“' + name + '”']) {
        const user = verb + ' logo.png、' + tail + ' 吗？';
        const { rules, check } = add(user);
        assert.deepEqual(rules, [], user);
        assert.doesNotThrow(check, user);
      }
    }
    for (const tail of ['能否调整封面.png', '如何上传图片.png']) {
      const user = verb + ' logo.png 与 ' + tail + '？';
      const exact = add(user);
      assert.deepEqual(exact.rules, [], user);
      assert.doesNotThrow(exact.check);
      const { rules, check } = unknown(user);
      assert.deepEqual(rules.map(row => row.paths ?? row.assets.map(asset => asset.version.path)), [['logo.png']]);
      assert.doesNotThrow(check);
    }
  }
});

test('R15-02 reminders and other short affirmative instructions reuse the named original', async t => {
  const add = await directiveTurns(t, ['logo.png', '封面.png']);
  for (const phrase of ['记得复用', '别忘了复用', '不要忘记沿用', '切勿漏掉使用原有', '千万别忽略保留原有',
    '记住这里要复用', '记住这个页面要一直沿用']) {
    const user = '不得修改 logo.png、' + phrase + '封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.paths ?? row.assets.map(asset => asset.version.path)]),
      [['must_not_touch', ['logo.png']], ['must_reuse', ['封面.png']]], user);
    assert.doesNotThrow(check, user);
  }
  for (const prefix of ['不', '未', '无须', '无需', '不必', '不用', '不要', '禁止', '不能', '不得', '不再', '不需要',
    '没', '并非', '取消', '别', '如果', '假如', '比如', '例如', '能否', '请问', '是否', '可不可以', '需不需要']) {
    const user = prefix + '复用封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
});

test('R16-04 a literal-only catalog match inherits protection and can be clarified after a second match appears', async t => {
  const full = '要复用封面.png';
  for (const literal of [true, false]) {
    const add = await directiveTurns(t, ['logo.png', full, '封面.png']);
    const { store } = add('开始');
    const sources = store.materialSources(), cover = sources.pop();
    const { revision, value } = store.setting('projects-matters');
    Object.assign(value.matters[0], { projectId: 'studio', activeWorkRef: ref, workRefs: [ref] });
    store.save('projects-matters', revision, value);
    const dispatch = () => store.prepareMaterialDispatch({
      workRef: ref, matterId: 'order', conversationId: store.sessionBinding().conversationId,
    }, { hostKey: Buffer.alloc(32, 7) }).materialConstraints;
    const names = rules => rules.flatMap(rule =>
      (rule.paths ?? rule.assets.map(asset => asset.version.path)).map(path => [rule.kind, path]));
    const protectedNames = [['must_not_touch', 'logo.png'], ['must_not_touch', full]];
    const draft = add('不得修改 logo.png、要复用封面.png。');
    assert.doesNotThrow(draft.check);
    assert.deepEqual(names(draft.rules), protectedNames);
    assert.deepEqual(names(dispatch()), protectedNames);
    assert.doesNotThrow(add('继续做').check);

    sources.push(cover);
    assert.throws(add('继续做').check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
    assert.throws(dispatch, { status: 409 });
    const fixed = add(literal ? '不得修改 “logo.png”、“要复用封面.png”。' : '必须复用 “封面.png”。');
    assert.doesNotThrow(fixed.check);
    const expected = literal ? protectedNames : [['must_not_touch', 'logo.png'], ['must_reuse', '封面.png']];
    assert.deepEqual(names(dispatch()), expected);
    assert.doesNotThrow(add('继续做').check);
    assert.deepEqual(names(dispatch()), expected);
    const old = store.db.prepare('SELECT superseded_by_message_id FROM matter_constraints WHERE digest=?')
      .get(draft.rules.at(-1).digest);
    assert.equal(old.superseded_by_message_id, fixed.rules[0].userMessageId);
  }
});

test('R16-04 a literal first item cannot silently change the kind of a multi-file directive', async t => {
  const add = await directiveTurns(t, ['logo.png', '要复用封面.png', 'a.png']);
  const draft = add('不得修改 logo.png、要复用封面.png、a.png。');
  assert.throws(draft.check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  assert.throws(add('继续做').check, { status: 409 });
});

for (const schema of ['absent', 'empty']) {
  test('R17-06 admitted list questions survive catalog changes with replacement history ' + schema, async t => {
    const add = await directiveTurns(t, ['logo.png', 'a.png', 'b.png', '我的封面.png', '更新日志.md', '和b.png']);
    const { store, rules } = add('必须复用 logo.png、我的封面.png 吗？');
    const catalog = store.materialSources(), alternate = catalog.pop();
    assert.deepEqual(rules, []);
    assert.deepEqual(add('不得修改 logo.png 和 更新日志.md 吗？').rules, []);
    const mixed = add('不得修改 a.png和b.png。必须复用 logo.png、更新日志.md 吗？');
    assert.doesNotThrow(mixed.check);
    const active = add('不得修改 logo.png 和 翻译README.md吗？');
    assert.doesNotThrow(active.check);
    const signed = [...mixed.rules, ...active.rules];
    assert.deepEqual(signed.map(row => row.paths), [['a.png', 'b.png'], ['logo.png']]);
    for (const turn of store.turns()) store.updateTurn({ ...turn, status: 'complete' });

    // Older versions registered every possible list question for later
    // review but left no replacement entry when the whole group was a question.
    store.db.exec(`INSERT OR IGNORE INTO material_turn_joins
      (conversation_id,matter_id,matter_created_at,user_message_id,turn_seq,raw_text)
      SELECT c.conversation_id,c.matter_id,c.matter_created_at,t.id,t.seq,json_extract(t.value,'$.user')
      FROM material_turn_cursors c JOIN turns t ON c.conversation_id=json_extract(t.value,'$.conversationId')
      WHERE c.matter_id='order';
      DELETE FROM material_rule_replacements`);
    if (schema === 'absent') store.db.exec('DROP TRIGGER immutable_matter_constraint; DROP TABLE material_rule_replacements');
    const dir = mkdtempSync(join(tmpdir(), 'sj-legacy-questions-')), file = join(dir, 'jarvis.sqlite');
    let reopened;
    t.after(() => { reopened?.close(); rmSync(dir, { recursive: true, force: true }); });
    store.db.prepare('VACUUM INTO ?').run(file);
    reopened = new Store(file);
    const history = () => reopened.db.prepare(`SELECT user_message_id,kind,instruction,resolved_by_message_id,replacement_kind
      FROM material_rule_replacements ORDER BY user_message_id`).all().map(row => ({ ...row }));
    assert.deepEqual(history(), []);
    assert.equal(reopened.db.prepare('SELECT count(*) n FROM material_turn_joins').get().n, 4);
    reopened.materialSources = () => catalog;
    const binding = reopened.sessionBinding();
    const check = userMessageId => reopened.assertMaterialTurnRecorded(
      { userMessageId, conversationId: binding.conversationId }, new Set(['order']));
    const send = (id, user = '继续做') => {
      reopened.addTurn({ ...binding, id, user, source: 'user', status: 'complete',
        createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
      check(id);
    };
    assert.doesNotThrow(() => reopened.assertOriginalsBound('order'));
    assert.deepEqual(history(), []);
    const removed = catalog.splice(-2);
    assert.doesNotThrow(() => reopened.assertOriginalsBound('order'));
    assert.deepEqual(history(), []);
    // Exercise both possible first checks after removal. The old message
    // can itself be selected again before the user sends a follow-up.
    if (schema === 'absent') assert.doesNotThrow(() => check('directive-1'));
    else assert.doesNotThrow(() => send('without-files'));
    const expected = ['must_reuse', 'must_not_touch', 'must_reuse'].map((kind, index) => ({
      user_message_id: 'directive-' + (index + 1), kind, instruction: (kind === 'must_reuse' ? '必须复用' : '不得修改') + ' logo.png',
      resolved_by_message_id: 'directive-' + (index + 1), replacement_kind: 'question_withdrawn',
    }));
    assert.deepEqual(history(), expected);
    assert.deepEqual(reopened.constraintsForMatter('order'), signed);
    assert.doesNotThrow(() => check('directive-2'));
    assert.doesNotThrow(() => send('continue-without-files'));
    catalog.push(...removed);
    assert.doesNotThrow(() => send('with-files'));
    reopened.close();
    reopened = new Store(file);
    reopened.materialSources = () => catalog;
    assert.deepEqual(history(), expected);
    catalog.splice(-2);
    assert.doesNotThrow(() => send('removed-again'));
    assert.deepEqual(reopened.constraintsForMatter('order'), signed);

    // A new spelling can still make the signed clause in the mixed turn
    // ambiguous. Its correction must not revive the separate question.
    catalog.push(alternate);
    assert.throws(() => send('new-ambiguity'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
    assert.throws(() => send('still-blocked'), { status: 409 });
    assert.doesNotThrow(() => send('clarified', '不得修改 “a.png”、“和b.png”。'));
    assert.doesNotThrow(() => send('after-correction'));
    assert.deepEqual(reopened.constraintsForMatter('order').map(rule => rule.paths), [['logo.png'], ['a.png', '和b.png']]);
    assert.deepEqual(history().filter(row => row.replacement_kind === 'question_withdrawn'), expected);
  });
}

test('R17-06 a previous block rules out inferring a withdrawal solely from a missing signed rule', async t => {
  const add = await directiveTurns(t, ['a.png', 'b.png', 'logo.png', '我的封面.png']);
  const { store, check } = add('必须复用原图。不得修改 a.png和b.png。必须复用 logo.png、我的封面.png 吗？');
  assert.throws(check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  const [pending] = store.reuseChoices('order');
  store.bindMatterConstraintAssets({ matterId: 'order', revision: store.setting('projects-matters').revision,
    ruleDigest: pending.ruleDigest, assetIds: [pending.choices[0].assetId] });
  assert.doesNotThrow(check);
  store.db.exec("DELETE FROM material_rule_replacements WHERE replacement_kind='question_withdrawn'");
  store.materialSources().pop();
  assert.throws(add('继续做').check, { status: 409 });
  assert.equal(store.db.prepare('SELECT reason_code FROM material_turn_blocks').get().reason_code, 'unrecorded');
  assert.equal(store.db.prepare('SELECT count(*) n FROM material_rule_replacements').get().n, 0);
});

test('R16-09 whole and partial list questions stay withdrawn when the matching catalog filename disappears', async t => {
  for (const [verb, kind] of [['必须复用', 'must_reuse'], ['不得修改', 'must_not_touch']]) {
    for (const prefix of ['', 'a.png，']) {
      const add = await directiveTurns(t, ['a.png', 'logo.png', '我的封面.png']);
      const original = verb + ' ' + prefix + 'logo.png';
      const { rules, store, check } = add(original + '、我的封面.png 吗？');
      const current = () => store.constraintsForMatter('order').map(row =>
        [row.kind, row.paths ?? row.assets.map(asset => asset.version.path)]);
      const expected = prefix ? [[kind, ['a.png']]] : [];
      assert.equal(rules.length, expected.length);
      assert.deepEqual(current(), expected);
      assert.doesNotThrow(check);
      const rows = store.db.prepare(`SELECT kind,instruction,user_message_id,resolved_by_message_id
        FROM material_rule_replacements WHERE replacement_kind='question_withdrawn'`).all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].kind, kind);
      assert.equal(rows[0].instruction, original);
      assert.equal(rows[0].user_message_id, rows[0].resolved_by_message_id);
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM material_turn_joins').get().n, 0);
      store.materialSources().pop();
      assert.doesNotThrow(check);
      assert.throws(() => store.attestHostAttestedConstraints({
        matterId: 'order', userMessageId: rows[0].user_message_id, [kind]: [original],
      }), { status: 403 });
      assert.doesNotThrow(add('继续做').check);
      assert.deepEqual(current(), expected);
    }
  }
});

test('R16-09 a withdrawn question stays settled during rechecks and restatement of a live compact join', async t => {
  for (const user of ['不得修改 a.png和b.png。必须复用 logo.png、我的封面.png 吗？',
    '不得修改 a.png和b.png，logo.png、我的封面.png 吗？']) {
    const add = await directiveTurns(t, ['a.png', 'b.png', 'logo.png', '我的封面.png', '和b.png']);
    const { store } = add('开始');
    const sources = store.materialSources(), alternate = sources.pop();
    const draft = add(user);
    assert.doesNotThrow(draft.check, user);
    assert.deepEqual(draft.rules.map(rule => rule.paths), [['a.png', 'b.png']], user);
    sources.pop();
    store.clear();
    assert.doesNotThrow(add('继续做').check, user);
    sources.push(alternate);
    assert.throws(add('继续做').check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
    assert.doesNotThrow(add('不得修改 “a.png”、“和b.png”。').check, user);
    assert.doesNotThrow(add('继续做').check, user);
    assert.deepEqual(store.constraintsForMatter('order').map(rule => rule.paths), [['a.png', '和b.png']], user);
  }
});

test('R16-04 and R16-09 reopening an older database preserves questions and upgrades only the correction rule', async t => {
  const add = await directiveTurns(t, ['logo.png', '要复用封面.png', '是否需要.svg', '封面.png']);
  const { store } = add('开始');
  const catalog = store.materialSources(), cover = catalog.pop();
  const question = add('必须复用 logo.png、是否需要.svg 吗？');
  assert.deepEqual(question.rules, []);
  const pending = add('不得修改 logo.png、要复用封面.png。');
  assert.doesNotThrow(pending.check);
  const literal = pending.rules.at(-1);
  const attest = kind => store.attestHostAttestedConstraints({
    matterId: 'order', userMessageId: literal.userMessageId, [kind]: [literal.value],
  });
  assert.throws(() => attest('must_reuse'), { status: 403 });
  assert.deepEqual(attest('must_not_touch'), pending.rules);
  for (const turn of store.turns()) store.updateTurn({ ...turn, status: 'complete' });
  const dir = mkdtempSync(join(tmpdir(), 'sj-material-history-')), file = join(dir, 'jarvis.sqlite');
  let reopened;
  t.after(() => { reopened?.close(); rmSync(dir, { recursive: true, force: true }); });
  // Earlier installations prohibited even an owner-confirmed change of action.
  store.db.exec(`DROP TRIGGER immutable_matter_constraint;
    CREATE TRIGGER immutable_matter_constraint BEFORE UPDATE ON matter_constraints
    BEGIN SELECT RAISE(ABORT,'old trigger'); END`);
  store.db.prepare('VACUUM INTO ?').run(file);
  catalog.pop();
  reopened = new Store(file);
  reopened.materialSources = () => catalog;
  const binding = reopened.sessionBinding();
  const check = userMessageId => reopened.assertMaterialTurnRecorded({ userMessageId,
    conversationId: binding.conversationId }, new Set(['order']));
  const id = reopened.db.prepare(`SELECT user_message_id FROM material_rule_replacements
    WHERE replacement_kind='question_withdrawn'`).get().user_message_id;
  assert.doesNotThrow(() => check(id));
  catalog.push(cover);
  assert.throws(() => reopened.assertOriginalsBound('order'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  reopened.addTurn({ ...binding, id: 'repair', source: 'user', user: '必须复用 “封面.png”。', status: 'complete',
    createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
  assert.doesNotThrow(() => check('repair'));
  reopened.close();
  reopened = new Store(file);
  reopened.materialSources = () => catalog;
  assert.doesNotThrow(() => check(id));
  assert.deepEqual(reopened.constraintsForMatter('order').map(rule => [rule.kind, rule.paths ?? rule.files]),
    [['must_not_touch', ['logo.png']], ['must_reuse', ['封面.png']]]);
  assert.throws(() => reopened.db.exec("UPDATE matter_constraints SET signature='x'"), /请保留用户原始要求/);
});

test('R15-09 an explicit restatement chooses either the complete literal or the separate reuse directive', async t => {
  for (const phrase of ['要复用', '记得复用', '别忘了复用']) {
    const full = phrase + '封面.png';
    for (const literal of [true, false]) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', full]);
      const draft = add('不得修改 logo.png、' + full + '。');
      assert.throws(draft.check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      const fixed = add(literal ? '不得修改 “logo.png”、“' + full + '”。' : '必须复用 “封面.png”。');
      assert.doesNotThrow(fixed.check);
      const expected = literal ? [['must_not_touch', ['logo.png', full]]]
        : [['must_not_touch', ['logo.png']], ['must_reuse', ['封面.png']]];
      const current = () => fixed.store.constraintsForMatter('order').map(row =>
        [row.kind, row.paths ?? row.assets?.map(asset => asset.version.path)]);
      assert.deepEqual(current(), expected);
      assert.doesNotThrow(add('继续做').check);
      assert.deepEqual(current(), expected);
    }
  }
});

test('R16-02 reuse polarity covers the entire predicate and allows affirmative reminders', async t => {
  const add = await directiveTurns(t, ['封面.png']);
  for (const user of [
    '严禁再次复用封面.png。', '不允许复用 封面.png。', '请不要再复用封面.png。',
    '项目并未要求继续沿用封面.png。', '请勿擅自使用原有封面.png。', '我没说必须复用封面.png。',
    '曾说要复用封面.png。', '听说必须复用封面.png。', '假设我们复用封面.png。',
    '页面若是复用封面.png。', '据说这次需要复用封面.png。', '譬如可以复用封面.png。',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  for (const phrase of ['请勿忽视', '千万别忘了', '不能不', '不得不', '不可不',
    '不是重写而是必须', '不可更换的必须']) {
    const user = phrase + '复用封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.assets?.[0].version.path]), [['must_reuse', '封面.png']], user);
    assert.doesNotThrow(check, user);
  }
  for (const phrase of ['请勿擅自改动', '不允许 随意 编辑', '切勿再去删除', '不准继续覆盖', '禁止再次修改']) {
    const user = phrase + '封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.paths]), [['must_not_touch', ['封面.png']]], user);
    assert.doesNotThrow(check, user);
  }
});

test('R16-03 long or mixed-script contextual directives resolve against the full literal filename too', async t => {
  for (const context of ['FAQ部分记得', '在这个页面的导航栏里记得']) {
    const full = context + '复用封面.png';
    const user = '不得修改 logo.png、' + full + '。';
    const add = await directiveTurns(t, ['logo.png', '封面.png']);
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(row => [row.kind, row.paths ?? row.assets.map(asset => asset.version.path)]),
      [['must_not_touch', ['logo.png']], ['must_reuse', ['封面.png']]], user);
    assert.doesNotThrow(check, user);
    const disputed = await directiveTurns(t, ['logo.png', '封面.png', full]);
    assert.throws(disputed(user).check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
    assert.throws(disputed('继续做').check, { status: 409 }, user);
  }
});

test('R20-07 a request before a known path after 、 preserves the earlier file, but a folder label does not', async t => {
  const actions = ['请翻译docs', '解读文档', '朗读文档', '展示文档', '通读文档', '分享文档', '评审文档',
    '润饰docs', '归整docs/en', '推敲新稿'];
  for (const verb of ['必须复用', '不得修改']) {
    const add = await directiveTurns(t, ['logo.png', 'README.md', 'docs/README.md', 'art/b.png']);
    const exact = await directiveTurns(t, ['logo.png', 'README.md', ...actions.map(name => name + '/README.md')]);
    for (const name of actions) {
      const user = verb + ' logo.png、' + name + '/README.md吗？';
      const { rules, check } = add(user);
      assert.deepEqual(rules.map(row => row.paths ?? row.files), [['logo.png']], user);
      assert.doesNotThrow(check, user);
      assert.doesNotThrow(add('继续做').check, user);
      const group = exact(user);
      assert.deepEqual(group.rules, [], user);
      assert.doesNotThrow(group.check, user);
    }
    for (const name of ['请', '麻烦', '顺便', '另外', '帮我', '帮忙', '能否', '改不改']) {
      const user = verb + ' logo.png、' + name + '翻译docs/unknown.md吗？';
      const { rules, check } = add(user);
      assert.deepEqual(rules.map(row => row.paths ?? row.files), [['logo.png']], user);
      assert.doesNotThrow(check, user);
    }
    for (const path of ['图片素材/b.png', '静态资源/b.png', '共享目录/README.md', '品牌资产/b.png',
      '新版docs/README.md', '旧版/README.md', '初版docs/README.md', 'docs/b.png']) {
      const user = verb + ' logo.png、' + path + ' 吗？';
      const { rules, check } = add(user);
      assert.deepEqual(rules, [], user);
      assert.doesNotThrow(check, user);
    }
  }
});

test('A directory after 、 belongs to the list while a separate question preserves the earlier file', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    const add = await directiveTurns(t, ['logo.png', '我的封面.png', '资产目录/b.png']);
    for (const tail of ['、图片素材/b.png 吗？', '、 设计稿/b.png 吗？', '、静态资源/图标/b.png 吗？',
      ' 和 旧版/banner.png吗？', ' 和 新版docs/README.md吗？', ' 和 资产目录/b.png 吗？', ' 跟 资产目录/b.png 吗？']) {
      const user = verb + ' logo.png' + tail;
      const { rules, check } = add(user);
      assert.deepEqual(rules, [], user);
      assert.doesNotThrow(check, user);
    }
    assert.deepEqual(add('继续做').store.constraintsForMatter('order'), []);
    for (const tail of [' 和 解读文档/README.md吗？', '以及展示文档/README.md吗？', ' 跟 评审文档/README.md吗？',
      ' 与 朗读文档/README.md吗？', ' & 分享文档/README.md吗？', '、图片素材/能否修改封面.png吗？']) {
      const user = verb + ' logo.png' + tail;
      const { rules, check } = add(user);
      assert.deepEqual(rules.map(row => row.paths ?? row.files), [['logo.png']], user);
      assert.doesNotThrow(check, user);
      assert.doesNotThrow(add('继续做').check, user);
    }
  }
});

test('R19-06 any unpublished Han directory can introduce a new question, independent of the verb', async t => {
  const tails = ['解读文档/README.md', '通读文档/README.md', '分享文档/README.md', '评审文档/README.md',
    '文档/README.md', '品鉴图集/首页.png', '影印/目录/a.svg', 'docs/编排/README.md'];
  for (const verb of ['必须复用', '不得修改']) {
    const add = await directiveTurns(t, ['logo.png', 'README.md']);
    const literal = await directiveTurns(t, ['logo.png', ...tails]);
    for (const join of [' 和 ', '以及']) {
      for (const name of tails) {
        const user = verb + ' logo.png' + join + name + '吗？';
        const { rules, check } = add(user);
        assert.deepEqual(rules.map(row => row.paths ?? row.files), [['logo.png']], user);
        assert.doesNotThrow(check, user);
        assert.doesNotThrow(add('继续做').check, user);
        const group = literal(user);
        assert.deepEqual(group.rules, [], user);
        assert.doesNotThrow(group.check, user);
      }
    }
    for (const version of ['新版', '旧版', '老版', '原版', '初版', '终版']) {
      const entry = add(verb + ' logo.png 和 ' + version + '/README.md吗？');
      assert.deepEqual(entry.rules, [], version);
      assert.doesNotThrow(entry.check, version);
    }
  }
});

test('R18-04 a request about a Chinese directory preserves the preceding file unless the whole path is published', async t => {
  const actions = ['朗读文档/README.md', '展示文档/README.md', '查阅资料/README.md', '预览设计稿/banner.png',
    '引用目录/README.md', '查看文档/README.md', '复制资料/说明.md', '移动设计稿/banner.png',
    '拓docs@2x/README.md', '拓do\u0301cs/README.md', '拓印c++.svg'];
  for (const verb of ['必须复用', '不得修改']) {
    const add = await directiveTurns(t, ['logo.png', 'README.md', 'banner.png']);
    for (const path of actions) {
      const user = verb + ' logo.png 和 ' + path + '吗？';
      const { rules, check } = add(user);
      assert.deepEqual(rules.map(row => row.paths ?? row.files), [['logo.png']], user);
      assert.doesNotThrow(check, user);
      assert.doesNotThrow(add('继续做').check, user);
    }
    const literal = await directiveTurns(t, ['logo.png', '文档/README.md', ...actions]);
    for (const path of [...actions, '新版docs/README.md', '旧版/banner.png', '文档/README.md']) {
      const user = verb + ' logo.png 和 ' + path + '吗？';
      const { rules, check } = literal(user);
      assert.deepEqual(rules, [], user);
      assert.doesNotThrow(check, user);
    }
  }
});

test('R18-10 decorated bare and quoted paths bind one complete asset without matching a suffix', async t => {
  const paths = ['assets/logo@2x.svg', 'assets/c++.svg', 'c++.svg', 'logo@3x.svg',
    'assets/e\u0301cole.svg', 'cafe\u0301@2x+nav.svg', 'assets@2x/menu+main.png'];
  for (const path of paths) {
    const add = await directiveTurns(t, [path, 'assets/logo', '2x.svg', 'assets/c', 'nav.svg']);
    for (const spelling of [path, '“' + path + '”']) {
      const user = '必须复用 ' + spelling + '。';
      const { rules, check } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules.map(row => [row.kind, row.files, row.assets.map(asset => asset.version.path)]),
        [['must_reuse', [path], [path]]], user);
      const protectedFile = add('不得修改 ' + spelling + '。');
      assert.doesNotThrow(protectedFile.check);
      assert.deepEqual(protectedFile.rules.map(row => row.paths), [[path]]);
    }
    assert.doesNotThrow(add('继续做').check);
  }
});

test('R19-11 / R18-10 complete decorated paths have the same list confirmation scope for every separator', async t => {
  for (const path of ['assets/logo@2x.svg', 'assets/c++.svg']) {
    for (const present of [false, true]) {
      const add = await directiveTurns(t, present ? ['logo.png', path] : ['logo.png']);
      for (const verb of ['必须复用', '不得修改']) {
        for (const ending of ['、' + path, '、“' + path + '”', ' 和 ' + path]) {
          const user = verb + ' logo.png' + ending + ' 吗？';
          const { rules, check } = add(user);
          assert.deepEqual(rules, [], user);
          assert.doesNotThrow(check, user);
          assert.doesNotThrow(add('继续做').check, user);
        }
        if (present) {
          for (const names of [[path], ['logo.png', path]]) {
            const entry = add(verb + ' ' + names.join('、') + '。');
            assert.deepEqual(entry.rules.map(row => row.paths ?? row.assets.map(asset => asset.version.path)), [names]);
            assert.doesNotThrow(entry.check);
          }
        }
      }
    }
  }
});

test('R17-02 actions on relative paths preserve the prior requirement while pure path confirmations withdraw it', async t => {
  for (const [verb, kind] of [['必须复用', 'must_reuse'], ['不得修改', 'must_not_touch']]) {
    const add = await directiveTurns(t, ['logo.png', 'README.md', 'assets/b.png']);
    for (const tail of ['翻译docs/README.md', '改docs/README.md', '翻译文档/README.md', '拓docs/README.md',
      '归档./src/a.ts', '拓印src/目录/index.ts', '拓印./docs/unknown.md', '改docs/sub/a.txt',
      'docs/翻译文档/unknown.md', 'docs/翻译/unknown.md', '能否docs/a.txt']) {
      const user = verb + ' logo.png 和 ' + tail + '吗？';
      const { rules, check, store } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules.map(row => [row.kind, row.paths ?? row.files]), [[kind, ['logo.png']]], user);
      assert.doesNotThrow(add('继续做').check, user);
      assert.deepEqual(store.constraintsForMatter('order').at(-1), rules[0], user);
    }
    const literal = await directiveTurns(t, ['a.png', '翻译docs/README.md', 'README.md']);
    for (const tail of ['docs/b.png', './docs/sub/b.png', '新版docs/README.md', '翻译docs/README.md', '“改docs/file.md”']) {
      const user = verb + ' a.png 和 ' + tail + ' 吗？';
      const { rules, check } = literal(user);
      assert.deepEqual(rules, [], user);
      assert.doesNotThrow(check, user);
    }
  }
});

test('R20-08 and R20-09 numbered items preserve spaces and punctuation until the whole filename is confirmed', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    for (const [marker, name, newline] of [['2.', 'My Pic.png', '\n'], ['2. ', '图!片.png', '\n'],
      ['2.', '图!片.png', '\r\n'], ['2.', 'My Pic! 2.png', '\r\n\r\n']]) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', name, 'Pic.png', '片.png']);
      const user = [verb + ' logo.png，以及：', '1. 封面.png！', marker + name + '。'].join(newline);
      const partial = verb + ' logo.png、封面.png';
      for (const message of [user, partial + '。', '继续做']) assert.throws(add(message).check, { status: 409 }, user);
      assert.doesNotThrow(add(partial + '、“' + name + '”。').check, user);
    }
  }
});

test('R20-08 a compact item with a space stays required even before the file is published', async t => {
  const add = await directiveTurns(t, ['logo.png', '封面.png']);
  const user = '不得修改 logo.png，以及：\n1. 封面.png！\n2.My Pic.png。';
  for (const message of [user, '不得修改 logo.png、封面.png。', '继续做'])
    assert.throws(add(message).check, { status: 409 }, message);
  assert.doesNotThrow(add('不得修改 logo.png、封面.png、“My Pic.png”。').check);
  const pair = await directiveTurns(t, ['logo.png', 'a.png', 'b.png']);
  for (const message of ['不得修改 logo.png，以及：\n1. a.png b.png。', '不得修改 logo.png、a.png。', '继续做'])
    assert.throws(pair(message).check, { status: 409 }, message);
  assert.doesNotThrow(pair('不得修改 logo.png、a.png、b.png。').check);
});

test('R19-08 compact list numbers leave the complete stem and extension for every required file', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    for (const name of ['@2x.png', '-hero.svg', '+plus.svg', '2.properties', '_tile.webmanifest',
      '~backup.tar.gz', '$main.min.js', '204.版本.a123456789abcdef', 'Ωμέγα.svg']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', name]);
      const user = verb + ' logo.png，以及：\n1. 封面.png！\n2.' + name + '。';
      const partial = verb + ' logo.png、封面.png';
      for (const message of [user, partial + '。', '继续做']) assert.throws(add(message).check, { status: 409 }, user);
      assert.doesNotThrow(add(partial + '、' + name + '。').check, user);
    }
  }
});

test('R19-09 complete filenames in a numbered continuation take priority over verbs inside their stems', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    for (const name of ['需要复用.svg', '禁止修改.png', '严格保留.webp', '不要重写.md', '直接沿用.txt',
      '并且发布.png', '设计和禁止修改.png', '第一节&禁止修改.svg', '禁止修改 logo.png']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', name, 'extra.png']);
      const user = verb + ' logo.png，以及：\n1. 封面.png！\n2. ' + name + '。';
      const partial = verb + ' logo.png、封面.png';
      const first = add(user);
      assert.throws(first.check, { status: 409 }, user);
      assert.deepEqual(first.rules.map(rule => rule.paths ?? rule.files), [['logo.png']], user);
      for (const message of [partial + '。', '继续做']) assert.throws(add(message).check, { status: 409 }, user);
      const complete = partial + '、“' + name + '”';
      assert.doesNotThrow(add(complete + '。').check, user);
      assert.throws(add(user + '\n3. extra.png。').check, { status: 409 }, user);
      assert.throws(add(complete + '。').check, { status: 409 }, user);
      assert.doesNotThrow(add(complete + '、extra.png。').check, user);
    }
  }
});

test('R18-06 compact numbered files preserve numeric and Unicode stems through partial corrections', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    for (const [first, name] of [['1. 封面.png！\n', '404.png'], ['1. 封面.png！\n', 'école.md'],
      ['1. 封面.png！\r\n\r\n', 'e\u0301cole.md'], ['', '404.png']]) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', name]);
      const user = verb + ' logo.png，以及：\n' + first + '2.' + name + '。';
      const partial = verb + ' logo.png' + (first ? '、封面.png' : '');
      for (const turn of [user, partial + '。', '继续做']) assert.throws(add(turn).check, { status: 409 }, user);
      assert.doesNotThrow(add(partial + '、' + name + '。').check, user);
    }
    const inline = await directiveTurns(t, ['404.png', '2.2026.png']);
    for (const name of ['404.png', '2.2026.png']) {
      const { rules, check } = inline(verb + ' ' + name + '。');
      assert.doesNotThrow(check, name);
      assert.deepEqual(rules.map(row => row.paths ?? row.files), [[name]]);
    }
  }
});

test('R18-07 complete question-like filenames in numbered lists are required before work can continue', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    for (const name of ['请问图片.svg', '要不要修改.svg', '是否需要.svg', '可否修改.svg', '能否只读.png']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', name, 'b.png']);
      const user = verb + ' logo.png，以及：\n1. 封面.png！\n2. ' + name + '。';
      const partial = verb + ' logo.png、封面.png';
      for (const turn of [user, partial + '。', '继续做']) assert.throws(add(turn).check, { status: 409 }, user);
      assert.doesNotThrow(add(partial + '、“' + name + '”。').check, user);
      const more = user + '\n3. b.png。';
      assert.throws(add(more).check, { status: 409 }, more);
      assert.throws(add(partial + '、“' + name + '”。').check, { status: 409 }, more);
      assert.doesNotThrow(add(partial + '、“' + name + '”、b.png。').check, more);
    }
    for (const question of ['请问图片.svg吗？', '要不要修改.svg？', '能否只读.png呢']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png']);
      const user = verb + ' logo.png，以及：\n1. 封面.png！\n2. ' + question;
      assert.throws(add(user).check, { status: 409 }, user);
      assert.doesNotThrow(add(verb + ' logo.png、封面.png。').check, user);
    }
  }
});

test('R17-03 a compact dot marker requires its own filename and does not consume numeric stems', async t => {
  for (const file of ['a.png', 'README.md', '封面.png', '“a.png”', 'docs/a.png', '_icon.svg', '1/b.txt', '「示例.png」']) {
    const name = file.replace(/[“”「」]/gu, '');
    const first = name === '封面.png' ? '首页.png' : '封面.png';
    for (const verb of ['必须复用', '不得修改']) {
      const add = await directiveTurns(t, ['logo.png', first, name]);
      const user = verb + ' logo.png，以及：\n1. ' + first + '！\n2.' + file + '。';
      const partial = verb + ' logo.png、' + first;
      assert.throws(add(user).check, { status: 409, message: /补全/ }, user);
      assert.throws(add(partial + '。').check, { status: 409 }, user);
      assert.throws(add('继续做').check, { status: 409 }, user);
      assert.doesNotThrow(add(partial + '、' + file + '。').check, user);
    }
  }
  const add = await directiveTurns(t, ['logo.png', '404.png']);
  assert.throws(add('必须复用 logo.png，以及：\n404.png。').check, { status: 409 });
  assert.throws(add('必须复用 logo.png。').check, { status: 409 });
  assert.doesNotThrow(add('必须复用 logo.png、404.png。').check);
});

test('R17-04 question-like filenames and subsequent numbered items both survive an incomplete list', async t => {
  for (const name of ['是否需要.svg', '可否修改.svg', '能否只读.png', '请问.png']) {
    for (const verb of ['必须复用', '不得修改']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', name, 'b.png']);
      const marker = verb === '必须复用' ? '2. ' : '2.';
      const user = verb + ' logo.png，以及：\n1. 封面.png！\n' + marker + name + '。\n3. b.png。';
      assert.throws(add(user).check, { status: 409, message: /补全/ }, user);
      assert.throws(add(verb + ' logo.png、封面.png、b.png。').check, { status: 409 }, user);
      assert.throws(add(verb + ' logo.png、封面.png、' + name + '。').check, { status: 409 }, user);
      assert.doesNotThrow(add(verb + ' logo.png、封面.png、' + name + '、b.png。').check, user);
    }
  }
  const single = await directiveTurns(t, ['logo.png', '请问.png']);
  assert.throws(single('不得修改 logo.png，请问.png').check, { status: 409 });
});

test('R16-05 list markers and unrecognized short labels retain the required filenames', async t => {
  for (const marker of ['一、', '壹）', '１２．', 'Ⅳ、', 'ⅷ)', '㉑', '㊿', '⓿', '⓴', '⑴', '⒛',
    '（三）', '[３]', '(Ⅶ)', 'A、', 'ｂ）', '其一、', '第一项：', '清单项 → ']) {
    const add = await directiveTurns(t, ['logo.png', '封面.png']);
    const user = '必须复用 logo.png，以及：\n' + marker + '封面.png。';
    assert.throws(add(user).check, { status: 409, message: /补全/ }, user);
    assert.throws(add('必须复用 logo.png。').check, { status: 409 }, user);
    assert.doesNotThrow(add('必须复用 logo.png、封面.png。').check, user);
  }
  const add = await directiveTurns(t, ['logo.png', '封面.png', 'a.png', 'b.png']);
  const list = '不得修改 logo.png，以及：\n一、封面.png。\n其二、a.png！\n第三项：b.png。';
  assert.throws(add(list).check, { status: 409 });
  assert.throws(add('不得修改 logo.png、封面.png、a.png。').check, { status: 409 });
  assert.doesNotThrow(add('不得修改 logo.png、封面.png、a.png、b.png。').check);
});

test('R16-06 list items remain required across line endings, punctuation and blank lines', async t => {
  for (const separator of ['！\n', '!\r\n', '；\n', ';\n', '\n', '\r\n\r\n', '！ \r\n \t\r\n', '。！\n\n']) {
    for (const verb of ['必须复用', '不得修改']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', 'a.png', 'b.png']);
      const user = verb + ' logo.png，以及：\n' + ['1. 封面.png', '2. a.png', '3. b.png。'].join(separator);
      assert.throws(add(user).check, { status: 409 }, user);
      assert.throws(add(verb + ' logo.png、封面.png。').check, { status: 409 }, user);
      assert.throws(add(verb + ' logo.png、封面.png、a.png。').check, { status: 409 }, user);
      assert.throws(add('继续做').check, { status: 409 }, user);
      assert.doesNotThrow(add(verb + ' logo.png、封面.png、a.png、b.png。').check, user);
    }
  }
});

test('R15-05 Unicode dash continuations stay blocked until all named files are specified', async t => {
  for (const dash of ['-', '–', '—', '―', '‒', '－', '−', '~', '～', '‑', '﹘']) {
    for (const verb of ['必须复用', '不得修改']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png']);
      const user = verb + ' logo.png，以及' + dash + '\n封面.png。';
      assert.throws(add(user).check, { status: 409, message: /补全/ }, user);
      assert.throws(add('继续做').check, { status: 409 }, user);
      assert.throws(add(verb + ' logo.png。').check, { status: 409 }, user);
      assert.doesNotThrow(add(verb + ' logo.png、封面.png。').check, user);
    }
  }
});

test('R15-06 Chinese and parenthesized list markers do not require a separating space', async t => {
  for (const marker of ['1、', '2．', '3)', '4）', '（5）', '(6)', '①', '⑳', ' 1 、']) {
    const add = await directiveTurns(t, ['logo.png', '封面.png']);
    const user = '必须复用 logo.png，以及：\n' + marker + '封面.png。';
    assert.throws(add(user).check, { status: 409 }, user);
    assert.throws(add('必须复用 logo.png。').check, { status: 409 }, user);
    assert.doesNotThrow(add('必须复用 logo.png、封面.png。').check, user);
  }
});

test('R15-07 list item punctuation and blank lines cannot hide a later required file', async t => {
  for (const [one, two, separator] of [['1. ', '2. ', '。\n'], ['1、', '2、', '。\r\n\r\n'],
    ['①', '②', '；\n'], ['- ', '- ', '。\n\n'], ['+ ', '* ', ';\r\n'], ['（1）', '（2）', '。 \n  ']]) {
    for (const verb of ['必须复用', '不得修改']) {
      const add = await directiveTurns(t, ['logo.png', '封面.png', 'a.png']);
      const user = verb + ' logo.png，以及：\n' + one + '封面.png' + separator + two + 'a.png。';
      assert.throws(add(user).check, { status: 409 }, user);
      assert.throws(add(verb + ' logo.png、封面.png。').check, { status: 409 }, user);
      assert.throws(add('继续做').check, { status: 409 }, user);
      assert.doesNotThrow(add(verb + ' logo.png、封面.png、a.png。').check, user);
    }
  }
});

test('R14-01 a trailing question with its own subject, auxiliary or verb preserves the named original', async t => {
  const add = await directiveTurns(t, ['logo.png']);
  for (const user of [
    '必须复用 logo.png 和 还得改封面.png吗？', '不得修改 logo.png 和 我该选封面.png吗？',
    '必须复用 logo.png、这次能换封面.png吗？', '不得修改 logo.png & 你觉得封面.png呢？',
    '必须复用 logo.png 与 还得挑封面.png和说明.md吗？', '不得修改 logo.png 和 试封面.png吗？',
  ]) {
    const { rules, check } = add(user);
    assert.doesNotThrow(check, user);
    assert.deepEqual(rules.map(rule => rule.paths ?? rule.assets?.map(asset => asset.version.path)), [['logo.png']], user);
  }
});

test('R14-11 an exact catalog match confirms the whole filename group even with an action in the name', async t => {
  const add = await directiveTurns(t, ['logo.png', '更新日志.md', '我该选封面.png', '还得改封面.png']);
  for (const user of [
    '必须复用 logo.png、更新日志.md 吗？', '必须复用 logo.png 和 “更新日志.md” 吗？',
    '不得修改 logo.png 与 更新日志.md？', '不得修改 logo.png & 更新日志.md呢？',
    '不得修改 logo.png & b.png吗？', '必须复用 a.png 和 b.png 吗？',
  ]) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  const prior = add('不得修改 logo.png，封面.png、更新日志.md 吗？');
  assert.deepEqual(prior.rules.map(row => [row.value, row.paths]), [['不得修改 logo.png', ['logo.png']]]);
  assert.doesNotThrow(prior.check);
  const unknown = await directiveTurns(t, ['logo.png']);
  for (const subject of ['我该选封面.png', '还得改封面.png']) {
    const { rules, check } = unknown('不得修改 logo.png 和 ' + subject + '吗？');
    assert.deepEqual(rules.map(row => row.paths), [['logo.png']]);
    assert.doesNotThrow(check);
  }
});

test('R14-03 an enumerated auxiliary starts a separate reuse instruction only with unambiguous catalog evidence', async t => {
  const add = await directiveTurns(t, ['logo.png', '封面.png']);
  for (const verb of ['要复用', '还要沿用']) {
    for (const separator of ['、', '和', '与', '及', '&']) {
      const user = '不得修改 logo.png' + separator + verb + '封面.png。';
      const { rules, check } = add(user);
      assert.doesNotThrow(check, user);
      assert.deepEqual(rules.map(rule => [rule.kind, rule.paths ?? rule.assets?.map(asset => asset.version.path)]), [
        ['must_not_touch', ['logo.png']], ['must_reuse', ['封面.png']],
      ], user);
    }
    for (const catalog of [[], ['logo.png'], ['logo.png', '封面.png', verb + '封面.png']]) {
      const disputed = await directiveTurns(t, catalog);
      assert.throws(disputed('不得修改 logo.png、' + verb + '封面.png。').check,
        { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      assert.throws(disputed('继续做').check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
    }
  }
});

test('R14-06 and R14-07 a dashed or bulleted continuation requires a complete replacement list', async t => {
  for (const [verb, separator, bullet] of [
    ['必须复用', '——', ''], ['不得修改', '——', ''], ['必须复用', '：', '- '], ['必须复用', '：', '1. '],
    ['不得修改', '—', '+ '], ['不得修改', '―', '1、 '], ['不得修改', '--', '(1) '],
    ['不得修改', '-', '（1） '], ['不得修改', '~', '• '], ['不得修改', '～', '* '],
  ]) {
    const add = await directiveTurns(t, ['logo.png', '封面.png']);
    const user = verb + ' logo.png，以及' + separator + (verb === '必须复用' ? '\n' : '\r\n') + bullet + '封面.png。';
    assert.throws(add(user).check, { status: 409, message: /补全/ }, user);
    assert.throws(add(verb + ' logo.png。').check, { status: 409 }, user);
    assert.throws(add('继续做').check, { status: 409 }, user);
    assert.doesNotThrow(add(verb + ' logo.png、封面.png。').check, user);
  }
  const multiple = await directiveTurns(t);
  assert.throws(multiple('不得修改 logo.png，以及：\n- 封面.png\n- 图标.svg。').check, { status: 409 });
  assert.throws(multiple('不得修改 logo.png、封面.png。').check, { status: 409 });
  assert.doesNotThrow(multiple('不得修改 logo.png、封面.png、图标.svg。').check);
});

test('R13-01 independent modal and action questions keep the preceding requirement', async t => {
  const protect = await directiveTurns(t), reuse = await directiveTurns(t);
  for (const tail of [' 和 能换封面.png吗？', ' & 还需要美化封面.png吗？', ' 与 能换封面.png、说明.md吗？',
    ' 及 也想重画海报.png么？', '、准备润色说明.md吗', ' 和 还该迁移列表.csv吗？', ' 和 允许拼接首页.png吗？',
    ' 和 方便擦除背景.png吗？', ' & 那要美化“图片.png”吗？', ' 和 能裁切封面.png吗？', ' 和 拆分首页.png吗？',
    '、渲染画面.png吗？', ' 和 重新排版说明.md吗？', '、想换封面.png和更新日志.md？']) {
    const protectedFile = protect('不得修改 logo.png' + tail);
    assert.deepEqual(protectedFile.rules.map(rule => rule.paths), [['logo.png']], tail);
    assert.doesNotThrow(protectedFile.check, tail);
    const original = reuse('必须复用 logo.png' + tail);
    assert.deepEqual(original.rules.map(rule => rule.value), ['必须复用 logo.png'], tail);
    assert.throws(original.check, { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 }, tail);
  }
});

test('R13-09 quoted action words and an enumeration comma can confirm an entire file list', async t => {
  const add = await directiveTurns(t, ['另一个.png', '能.svg', '可.svg', '要.svg', '需要.svg']);
  for (const text of [
    '必须复用 logo.png 和 “更新日志.md” 吗？', '不得修改 logo.png、封面.png吗？',
    '必须复用 logo.png 和 “封面.png” 吗？', '不得修改 logo.png、封面.png、另一个.png吗？',
    '必须复用 logo.png 与 「能否修改.svg」 吗？', '不得修改 “是否需要.svg” & “改不改.png” 么？',
    '不得修改 logo.png、‘如何编写.md’呢？', '必须复用 logo.png、能.svg吗？',
    '必须复用 logo.png、可.svg吗？', '必须复用 logo.png、要.svg吗？', '必须复用 logo.png、需要.svg吗？',
  ]) {
    const { rules, check } = add(text);
    assert.deepEqual(rules, [], text);
    assert.doesNotThrow(check, text);
  }
  const prior = add('不得修改 logo.png，原稿.md、“更新前.png” 和 “修改内容.md” 吗？');
  assert.deepEqual(prior.rules.map(row => row.paths), [['logo.png']]);
  assert.doesNotThrow(prior.check);
  const description = add('不得修改 首页的标志 和 “修改内容.md” 吗？');
  assert.deepEqual(description.rules.map(row => row.paths), [['首页的标志']]);
  const names = add('不得修改 logo.png、请问.png、需要.png、能.png。');
  assert.deepEqual(names.rules.map(row => row.paths), [['logo.png', '请问.png', '需要.png', '能.png']]);
  assert.doesNotThrow(names.check);
});

test('R13-03 affirmative auxiliaries after a clause join introduce a second directive', async t => {
  const add = await directiveTurns(t);
  for (const [join, verb] of [
    ['并且', '要复用'], ['同时', '还要沿用'], ['且', '也需复用'], ['并', '需要复用'],
    ['另外', '再继续沿用'], ['，', '都应该复用'], ['；', '还要使用原有'], ['而且', '先保留原有'],
    ['，', '还得复用'], ['以及', '也该沿用'], ['；', '直接复用'], ['，', '要 复用 '],
  ]) {
    const phrase = verb + '封面.png';
    const text = '不得修改 logo.png' + join + phrase + '。';
    const { rules, check } = add(text);
    assert.deepEqual(rules.map(rule => [rule.kind, rule.paths ?? rule.value]), [
      ['must_not_touch', ['logo.png']], ['must_reuse', phrase],
    ], text);
    assert.throws(check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, text);
  }
  const literal = await directiveTurns(t);
  for (const verb of ['要复用', '还要沿用']) {
    const name = verb + '封面.png';
    const attachments = ['logo.png', name, '封面.png'].map(path => ({ path }));
    const entry = literal('不得修改 logo.png并且“' + name + '”。', attachments);
    assert.deepEqual(entry.rules.map(rule => rule.paths), [['logo.png', name]]);
    assert.doesNotThrow(entry.check);
    const ambiguous = await directiveTurns(t);
    assert.throws(ambiguous('不得修改 logo.png并且' + name + '。', attachments).check,
      { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 });
  }
});

test('R13-08 punctuation and line breaks cannot silently terminate an unfinished list', async t => {
  for (const user of ['必须复用 logo.png，以及：\n封面.png。', '不得修改 logo.png，以及：\n封面.png。',
    '必须复用 logo.png，以及：', '不得修改 logo.png，以及……', '不得修改 logo.png，以及...',
    '不得修改 logo.png，以及:\r\n封面.png', '不得修改 logo.png，\n封面.png', '不得修改 logo.png；\n封面.png',
    '不得修改 logo.png、\r\n封面.png', '不得修改 logo.png，……\n封面.png', '不得修改 logo.png：\n封面.png']) {
    const add = await directiveTurns(t);
    assert.throws(add(user).check, { status: 409, message: /补全/ }, user);
    assert.throws(add('继续做').check, { status: 409, message: /补全/ }, user);
  }
  const literal = await directiveTurns(t);
  const { rules, check } = literal('不得修改 logo.png、“以及：……”，以及.md。\n不得修改 cover.png');
  assert.deepEqual(rules.map(rule => rule.paths), [['logo.png', '以及：……', '以及.md'], ['cover.png']]);
  assert.doesNotThrow(check);
});

test('R13-08 a correction must name the files stranded on the next line', async t => {
  const add = await directiveTurns(t);
  assert.throws(add('不得修改 logo.png，以及：\r\n封面.png、图标.svg。').check, { status: 409 });
  assert.throws(add('不得修改 logo.png。').check, { status: 409 });
  assert.throws(add('不得修改 logo.png、封面.png。').check, { status: 409 });
  const complete = add('不得修改 logo.png、封面.png、图标.svg。');
  assert.doesNotThrow(complete.check);
  assert.deepEqual(complete.rules[0].paths, ['logo.png', '封面.png', '图标.svg']);
});

test('R12-01 only a pure filename confirmation can withdraw a preceding list', async t => {
  const protect = await directiveTurns(t);
  const reuse = await directiveTurns(t);
  for (const text of ['必须复用 a.png 和 b.png 吗？', '必须复用 a.png 和 b.png？']) {
    const entry = reuse(text);
    assert.deepEqual(entry.rules, [], text);
    assert.doesNotThrow(entry.check, text);
  }
  for (const tail of [
    ' 和 如何优化封面.png？', ' & 怎么优化封面.png？', ' 和 怎样优化封面.png？',
    ' 与 为什么保留封面.png？', ' 及 为何这张图.png？', ' 和 何时发封面.png？',
    '，什么时候发封面.png？', '、哪个封面.png？', ' 和 哪些原件.png？',
    ' 和 哪一版.png？', ' 和 谁上传封面.png？', ' 和 多少张封面.png？',
    ' 和 改不改封面.png？', ' 与 用不用封面.png？', ' 及 动不动封面.png？',
    ' & 换不换封面.png？', ' 和 删不删封面.png？', ' 和 优化封面.png？',
    ' 和 是否启用.svg 吗？', ' 和 封面怎么改.png？', ' 和 什么时候调整封面.png、说明.md？',
    ' 和 优化封面.png和说明.md？', ' 与 封面怎么改.png和说明.md？',
  ]) {
    const protection = protect('不得修改 logo.png' + tail);
    assert.deepEqual(protection.rules.map(row => row.paths), [['logo.png']], tail);
    assert.doesNotThrow(protection.check, tail);
    const original = reuse('必须复用 logo.png' + tail);
    assert.deepEqual(original.rules.map(row => row.value), ['必须复用 logo.png'], tail);
    assert.throws(original.check, { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 }, tail);
  }
  const ambiguous = protect('不得修改 logo.png 和 alpha.png beta.png？');
  assert.deepEqual(ambiguous.rules.map(row => row.paths), [['logo.png']]);
  assert.throws(ambiguous.check, { status: 409 });
});

test('R12-01 a question or action word at the end cannot withdraw an earlier file in that group', async t => {
  const add = await directiveTurns(t);
  for (const [question, expected] of [
    ['封面.png以及修改记录.md？', '封面.png'],
    ['封面.png和可否修改.svg？', '封面.png'],
    ['修改记录.md及是否需要.svg呢', '修改记录.md'],
  ]) {
    const entry = add('不得修改 logo.png，' + question);
    assert.deepEqual(entry.rules.map(row => row.paths), [['logo.png', expected]], question);
    assert.doesNotThrow(entry.check, question);
  }
});

test('R12-02 an enumeration comma protects conjunctions at the start of an unquoted filename', async t => {
  const add = await directiveTurns(t);
  for (const name of ['同时发布.png', '另外一份.png', '而且清单.md', '并且可用.png', '以及附录.md',
    '和平.png', '与会名单.md', '及时记录.png', '并行.png', '且慢.md',
    '同时.png', '另外.svg', '而且.csv', '并且.doc', '以及.md']) {
    const entry = add('不得修改 logo.png、' + name + '。');
    assert.deepEqual(entry.rules.map(row => row.paths), [['logo.png', name]], name);
    assert.doesNotThrow(entry.check, name);
  }
  for (const join of ['同时', '另外', '而且', '并且', '以及']) {
    const entry = add('不得修改 logo.png、' + join + ' 封面.png。');
    assert.deepEqual(entry.rules.map(row => row.paths), [['logo.png', '封面.png']], join);
    assert.doesNotThrow(entry.check, join);
  }
});

test('R12-02 a comma and an enumeration comma give different evidence when both names are attached', async t => {
  for (const prefix of ['同时', '另外', '而且', '并且', '以及', '和', '与', '及']) {
    const add = await directiveTurns(t);
    const full = prefix + '发布.png';
    const attachments = ['logo.png', full, '发布.png'].map(name => ({ name }));
    const explicit = add('不得修改 logo.png、' + full, attachments);
    assert.deepEqual(explicit.rules.map(row => row.paths), [['logo.png', full]], prefix);
    assert.doesNotThrow(explicit.check, prefix);
    const compact = add('不得修改 logo.png，' + full, attachments);
    assert.throws(compact.check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, prefix);
  }
});

test('R12-03 bare reuse verbs after a clause join switch the directive without consuming its filename', async t => {
  const add = await directiveTurns(t);
  for (const join of ['并且', '同时', '另外', '而且', '以及', '且', '并', '，', ',', ';', '；']) {
    for (const verb of ['复用', '沿用', '使用原有', '保留原有']) {
      const user = '不得修改 logo.png' + join + verb + '封面.png。';
      const { rules, check } = add(user);
      assert.deepEqual(rules.map(row => [row.kind, row.paths ?? row.value]), [
        ['must_not_touch', ['logo.png']], ['must_reuse', verb + '封面.png'],
      ], user);
      assert.throws(check, { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 }, user);
    }
  }
});

test('R12-03 a compact bare reuse verb inside an enumerated name needs clarification when both names exist', async t => {
  for (const prefix of ['复用', '沿用', '使用原有', '保留原有']) {
    const add = await directiveTurns(t);
    const full = prefix + '说明.md';
    const attachments = ['logo.png', full, '说明.md'].map(path => ({ path }));
    const literal = add('不得修改 logo.png、“' + full + '”', attachments);
    assert.deepEqual(literal.rules.map(row => row.paths), [['logo.png', full]]);
    assert.doesNotThrow(literal.check);
    const ambiguous = add('不得修改 logo.png、' + full, attachments);
    assert.throws(ambiguous.check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, prefix);
  }
});

test('R12-06 punctuation cannot fill in a missing list item', async t => {
  const complete = await directiveTurns(t);
  const quoted = complete('不得修改 logo.png、“备注以及，.png”。');
  assert.deepEqual(quoted.rules[0].paths, ['logo.png', '备注以及，.png']);
  assert.doesNotThrow(quoted.check);
  for (const user of ['必须复用 logo.png，以及，', '必须复用 logo.png，以及；。', '不得修改 logo.png，以及；',
    '不得修改 logo.png、，； ！', '不得修改 logo.png和，。', '不得修改 logo.png并且 ; , !',
    '不得修改 logo.png &； ， ', '不得修改 logo.png 另外， ；。']) {
    const add = await directiveTurns(t);
    assert.throws(add(user).check, { status: 409 }, user);
  }
});

test('R11-01 a new question after a conjunction never withdraws the preceding instruction', async t => {
  // A missing original now blocks future dispatches on that same matter.
  const reuse = await directiveTurns(t), protect = await directiveTurns(t);
  for (const tail of [' 和 能否优化封面.png？', ' & 能否仅更改说明.md？', ' 与 能否更新封面.png？',
    ' 和 能否优化封面.png、说明.md？', ' 和 能否优化封面.png，说明.md？',
    ' 与 可否美化封面.png和说明.md?', ' 及 是否润色说明.md？', ' 和 能不能压缩封面.png？',
    ' 和 可以放大封面.png？', ' & 请问支持导出封面.png？', ' 和 能否优化 封面.png、说明.md']) {
    for (const [verb, kind] of [['必须复用', 'must_reuse'], ['不得修改', 'must_not_touch']]) {
      const instruction = verb + ' logo.png', user = instruction + tail;
      const { rules, check } = (kind === 'must_reuse' ? reuse : protect)(user);
      assert.deepEqual(rules.map(rule => [rule.kind, rule.value]), [[kind, instruction]], user);
      if (kind === 'must_reuse') assert.throws(check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
      else {
        assert.deepEqual(rules[0].paths, ['logo.png']);
        assert.doesNotThrow(check, user);
      }
    }
  }
});

test('R11-01 list questions, quoted punctuation and later questions have distinct scopes', async t => {
  const add = await directiveTurns(t);
  const followup = add('不得修改 logo.png，封面.png 和 能否优化.png？');
  assert.deepEqual(followup.rules.map(rule => rule.paths), [['logo.png', '封面.png']]);
  assert.doesNotThrow(followup.check);
  for (const user of ['必须复用 a.png 和 b.png 吗？', '不得修改 a.png 与 b.png 吗？']) {
    const { rules, check } = add(user);
    assert.deepEqual(rules, [], user);
    assert.doesNotThrow(check, user);
  }
  for (const stop of ['。', '！', '!', '\r', '\n']) {
    const user = '不得修改 logo.png、是否需要.svg、可否修改.svg、能否优化封面.png 和 “说明？.md”' + stop + '能否更新封面.png？';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(rule => rule.paths), [['logo.png', '是否需要.svg', '可否修改.svg', '能否优化封面.png', '说明？.md']], user);
    assert.doesNotThrow(check, user);
  }
});

test('R11-02 a single leading conjunction character belongs to an unspaced filename', async t => {
  const add = await directiveTurns(t);
  for (const name of ['和平.png', '与会名单.md', '及时记录.txt', '并行.svg', '且慢.webp']) {
    for (const separator of ['、', '，', '，以及']) {
      const user = '不得修改 logo.png' + separator + name + '。';
      const { rules, check } = add(user, [name]);
      assert.deepEqual(rules.map(rule => rule.paths), [['logo.png', name]], user);
      assert.doesNotThrow(check, user);
    }
  }
  const { rules, check } = add('不得修改 logo.png和封面.png。', ['封面.png']);
  assert.deepEqual(rules.map(rule => rule.paths), [['logo.png', '封面.png']]);
  assert.doesNotThrow(check);
});

test('R11-03 chained directives switch targets and an embedded directive cannot become a filename', async t => {
  const add = await directiveTurns(t);
  for (const join of ['并且', '同时', '另外', '而且', '且', '并']) {
    const user = '不得修改 logo.png' + join + '必须复用封面.png。';
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(rule => [rule.kind, rule.paths ?? rule.value]), [
      ['must_not_touch', ['logo.png']], ['must_reuse', '必须复用封面.png'],
    ], user);
    assert.throws(check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
    const reverse = add('必须复用 “logo.png”' + join + '不得修改封面.png。', ['封面.png']);
    assert.deepEqual(reverse.rules.map(rule => [rule.kind, rule.paths ?? rule.value]), [
      ['must_reuse', '必须复用 “logo.png”'], ['must_not_touch', ['封面.png']],
    ], join);
    assert.throws(reverse.check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, join);
  }
  const isolated = await directiveTurns(t);
  const { rules, check } = isolated('不得修改 logo.png直接必须复用封面.png。');
  assert.deepEqual(rules, []);
  assert.throws(check, { status: 409 });
  const context = add('修改 logo.png 时必须复用封面.png。');
  assert.deepEqual(context.rules.map(rule => rule.kind), ['must_reuse']);
  assert.throws(context.check, { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 });
  const literal = await directiveTurns(t);
  const quoted = literal('不得修改 “logo.png直接必须复用封面.png”、「logo.png同时必须复用封面.png」。');
  assert.deepEqual(quoted.rules.map(rule => rule.paths), [['logo.png直接必须复用封面.png', 'logo.png同时必须复用封面.png']]);
  assert.doesNotThrow(quoted.check);
});

test('R11-05 a dangling conjunction requires clarification before dispatch', async t => {
  for (const tail of ['，以及。', '，以及', '并且。', '同时', '另外！', '而且', '、', '和', '与', '及', ' &  ']) {
    const user = '不得修改 logo.png' + tail;
    const add = await directiveTurns(t);
    assert.throws(add(user).check, { status: 409 }, user);
  }
  const add = await directiveTurns(t);
  assert.throws(add('必须复用 logo.png，以及。').check, { status: 409 });
  const literal = await directiveTurns(t);
  const { rules, check } = literal('不得修改 “logo.png，以及”。');
  assert.deepEqual(rules.map(rule => rule.paths), [['logo.png，以及']]);
  assert.doesNotThrow(check);
});

test('R10-01 a question after a list separator keeps every preceding mandatory item', async t => {
  for (const [user, kind, instruction] of [
    ['必须复用 logo.png、能否仅改 说明.md？', 'must_reuse', '必须复用 logo.png'],
    ['不得修改 logo.png、能否仅改 说明.md？', 'must_not_touch', '不得修改 logo.png'],
    ['必须复用 logo.png，封面.png、能否仅修改说明.md和修改记录.md？', 'must_reuse', '必须复用 logo.png，封面.png'],
    ['必须复用 logo.png，封面.png、那说明.md呢？', 'must_reuse', '必须复用 logo.png，封面.png'],
    ['不得修改 logo.png、尺寸可以调整吗？', 'must_not_touch', '不得修改 logo.png'],
  ]) {
    const add = await directiveTurns(t);
    const { rules, check } = add(user);
    assert.deepEqual(rules.map(rule => [rule.kind, rule.value]), [[kind, instruction]], user);
    if (kind === 'must_reuse') assert.throws(check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
    else {
      assert.deepEqual(rules[0].paths, ['logo.png']);
      assert.doesNotThrow(check, user);
    }
  }
});

test('R10-01 isolated questions stay empty and subsequent affirmative clauses resume recording', async t => {
  const add = await directiveTurns(t);
  for (const question of ['必须复用 logo.png 吗？', '不得修改 logo.png？', '必须复用 logo.png么',
    '不得修改 “是否需要.svg” 呢', '请问能否仅修改说明.md和修改记录.md？']) {
    const { rules, check } = add(question);
    assert.deepEqual(rules, [], question);
    assert.doesNotThrow(check, question);
  }
  for (const opener of ['能否仅改', '那能否把', '那么能否将', '可否先修改', '另外是否可以改', '顺便问下是否仅修改',
    '请问能不能先改', '可不可以先改', '要不要改', '需不需要改']) {
    const user = '不得修改 logo.png、' + opener + ' 说明.md和其他.md？以及不得修改封面.png';
    const { rules, check } = add(user, ['封面.png']);
    assert.deepEqual(rules.map(rule => rule.paths), [['logo.png'], ['封面.png']], user);
    assert.doesNotThrow(check, user);
  }
  const { rules, check } = add('无论是否换色，首页不得修改 logo.png、能否仅改 说明.md；另外不得修改「封面！以及原图.png」。');
  assert.deepEqual(rules.map(rule => rule.paths), [['logo.png'], ['封面！以及原图.png']]);
  assert.doesNotThrow(check);
});

test('R10-03 a conjunction switches directives without adding the second instruction to the first file list', async t => {
  for (const [user, expected] of [
    ['必须复用 logo.png，以及不得修改封面.png。', [['must_reuse', '必须复用 logo.png'], ['must_not_touch', ['封面.png']]]],
    ['不得修改 logo.png，以及必须复用封面.png。', [['must_not_touch', ['logo.png']], ['must_reuse', '必须复用封面.png']]],
  ]) {
    const add = await directiveTurns(t);
    const { rules, check } = add(user, ['封面.png']);
    assert.deepEqual(rules.map(rule => [rule.kind, rule.paths ?? rule.value]), expected, user);
    // The attachment identifies the spelling but supplies no verified bytes.
    // Only the missing original should require clarification.
    assert.throws(check, { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
  }
  const add = await directiveTurns(t);
  for (const prefix of ['以及', '并且', '同时', '另外', '而且', '且', '并', '和', '与', '及']) {
    const user = '不得修改 logo.png，' + prefix + '不得修改封面.png。';
    const { rules, check } = add(user, ['封面.png']);
    assert.deepEqual(rules.map(rule => rule.paths), [['logo.png'], ['封面.png']], user);
    assert.doesNotThrow(check, user);
    const list = add('不得修改 logo.png，' + prefix + (prefix.length === 1 ? ' ' : '') + '封面.png。', ['封面.png']);
    assert.deepEqual(list.rules.map(rule => rule.paths), [['logo.png', '封面.png']], prefix);
    assert.doesNotThrow(list.check, prefix);
  }
});

test('R10-03 incomplete instructions and unrelated gaps in a file list block dispatch', async t => {
  for (const user of ['必须复用。', '不得修改', '不得修改 logo.png，以及不得修改。',
    '不得修改 logo.png，顺便再说一下，封面.png', '不得修改 logo.png，是否可以、封面.png',
    '不得修改 logo.png、顺便再说一下、封面.png', '不得修改 logo.png，顺便再说一下，封面.png，能否改尺寸？']) {
    const add = await directiveTurns(t);
    const { check } = add(user);
    assert.throws(check, { status: 409 }, user);
  }
});

test('R10-03 an unnamed original still creates a pending reuse requirement', async t => {
  const add = await directiveTurns(t);
  const { rules, store } = add('这个页面必须复用原图');
  assert.deepEqual(rules.map(rule => rule.kind), ['must_reuse']);
  assert.equal(store.resolveMaterialConstraints({ matterId: 'order' }).code, 'ASSET_CLARIFICATION_REQUIRED');
});

test('R9-03 the recorded list and independent turn check share separators, including adjacent conjunctions', async t => {
  const { store, binding } = await setup(t);
  const separators = ['，以及', ',以及', '、以及', '；以及', ';以及', '以及', '和', '与', '及', '&', '、', '，', ','];
  const lists = separators.flatMap(separator => [separator, ' ' + separator + ' ', separator.replace('以及', ' 以及 ')]);
  for (const [index, separator] of [...new Set(lists)].entries()) {
    const id = 'pair-' + index, user = '不得修改 logo.png' + separator + '是否需要.svg、封面.png';
    store.addTurn({ ...binding, id, source: 'user', user, status: 'streaming', attachments: ['是否需要.svg'],
      createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
    const rows = store.constraintsForMatter('order').filter(rule => rule.userMessageId === id);
    // Without a space after 、, the entire next word is a filename.
    const item = separator.endsWith('、以及') ? '以及是否需要.svg' : '是否需要.svg';
    assert.deepEqual(rows.map(rule => rule.paths), [['logo.png', item, '封面.png']], user);
    assert.doesNotThrow(() => store.assertMaterialTurnRecorded({ userMessageId: id,
      conversationId: binding.conversationId }, new Set(['order'])), user);
  }
});

test('R9-04 a multi-file question cannot add its first file to the preceding instruction', async t => {
  const reuse = await setup(t), protect = await setup(t);
  const questions = [
    '能否修改封面.png和修改记录.md？', '能否修改封面.png和修改记录.md', '封面.png以及记录.md？',
    '封面.png和图标.svg？', '修改记录.md及logo.svg呢', '能否修改.png与记录.md吗',
    '请问是否需要一起改动封面.png、修改记录.md', '可以先调整封面.png与修改记录.md吗',
    '可否替换封面.png及修改记录.md?', '能不能顺便删除封面.png & 修改记录.md',
    '要不要改“封面.png”和“修改记录.md”', '可以使用封面.png以及修改记录.md呢',
    '能否修改封面.png，以及修改记录.md？', '是否修改封面.png，修改记录.md？',
    '可以删除封面.png,修改记录.md,以及“其他记录.txt”吗',
  ];
  for (const [index, question] of questions.entries()) {
    for (const verb of ['不得修改', '必须复用']) {
      const { store, binding } = verb === '必须复用' ? reuse : protect;
      const id = verb + '-' + index, instruction = verb + ' logo.png', user = instruction + '，' + question;
      store.addTurn({ ...binding, id, source: 'user', user, status: 'streaming',
        createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
      const rows = store.constraintsForMatter('order').filter(rule => rule.userMessageId === id);
      assert.deepEqual(rows.map(rule => rule.value), [instruction], user);
      if (verb === '不得修改') {
        assert.deepEqual(rows[0].paths, ['logo.png']);
        assert.doesNotThrow(() => store.assertMaterialTurnRecorded({ userMessageId: id,
          conversationId: binding.conversationId }, new Set(['order'])), user);
      } else assert.equal(rows[0].kind, 'must_reuse');
    }
  }
});

test('R9-04 question-like filename stems and quoted punctuation remain literal in affirmative lists', async t => {
  const { store, binding } = await setup(t);
  const user = '不得修改 logo.png、是否需要.svg和可否修改.svg。不得修改 logo.png，以及是否只读.svg & 封面.png；' +
    '不得修改 和平.png、以及「能否修改封面.png和记录.md？」。不得修改 logo.png，是否需要.svg、能否修改封面.png和修改记录.md？';
  store.addTurn({ ...binding, id: 'literal', source: 'user', user, status: 'streaming', attachments: ['可否修改.svg'],
    createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
  assert.deepEqual(store.constraintsForMatter('order').map(rule => rule.paths), [
    ['logo.png', '是否需要.svg', '可否修改.svg'], ['logo.png', '是否只读.svg', '封面.png'],
    ['和平.png', '能否修改封面.png和记录.md？'], ['logo.png', '是否需要.svg'],
  ]);
  store.assertMaterialTurnRecorded({ userMessageId: 'literal', conversationId: binding.conversationId }, new Set(['order']));
});

test('R8-03 each filename is checked separately before interpreting a question about the list', async t => {
  const reuse = await setup(t), protect = await setup(t);
  const cases = [
    ['必须复用 logo.png，是否需要.svg、封面.png', '是否需要.svg'],
    ['不得修改 logo.png，是否需要.svg、封面.png', '是否需要.svg'],
    ['必须复用 logo.png，是否需要.svg & 封面.png', '是否需要.svg'],
    ['必须复用 logo.png，可否修改.svg 和 封面.png', '可否修改.svg'],
    ['必须复用 logo.png，是否只读.svg，封面.png', '是否只读.svg'],
    ...['、', ' & ', '和', ' 与 ', '及', '以及', '，', ',', ';', '；'].map(separator =>
      ['不得修改 logo.png，能否只读.png' + separator + '封面.png', '能否只读.png']),
  ];
  for (const [index, [user, middle]] of cases.entries()) {
    const { store, binding } = user.startsWith('不得') ? protect : reuse;
    const id = 'list-' + index;
    store.addTurn({ ...binding, id, user, source: 'user', status: 'streaming', attachments: ['封面.png'],
      createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
    const rows = store.constraintsForMatter('order').filter(rule => rule.userMessageId === id);
    assert.deepEqual(rows.map(rule => rule.value), [user], user);
    const check = () => store.assertMaterialTurnRecorded({ userMessageId: id, conversationId: binding.conversationId }, new Set(['order']));
    if (user.startsWith('不得')) {
      assert.deepEqual(rows[0].paths, ['logo.png', middle, '封面.png'], user);
      assert.doesNotThrow(check, user);
    } else {
      assert.equal(rows[0].kind, 'must_reuse');
      assert.throws(check, { code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
    }
  }
});

test('R8-03 leading files survive a question or a new instruction after a conjunction', async t => {
  const { store, binding } = await setup(t);
  for (const [index, user] of [
    '不得修改 logo.png，是否需要.svg、能否只改封面.png？',
    '不得修改 logo.png，是否只读.svg 与 能否只改 封面.png？',
    '不得修改 logo.png，能否修改.png以及封面.png，是否可以修改图标.png？',
    '不得修改 logo.png，是否启用.svg 和 不得修改封面.png',
    '不得修改 logo.png 与 能否先修改 封面.png？',
    '请问是否需要复用 logo.png，是否需要.svg、封面.png？',
  ].entries()) {
    const id = 'question-' + index;
    store.addTurn({ ...binding, id, user, source: 'user', status: 'streaming', attachments: ['封面.png'],
      createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
    store.assertMaterialTurnRecorded({ userMessageId: id, conversationId: binding.conversationId }, new Set(['order']));
  }
  assert.deepEqual(store.constraintsForMatter('order').map(rule => rule.paths), [
    ['logo.png', '是否需要.svg'], ['logo.png', '是否只读.svg'], ['logo.png', '能否修改.png', '封面.png'],
    ['logo.png', '是否启用.svg'], ['封面.png'], ['logo.png'],
  ]);
});

test('R7-01 bare question-like filenames retain every item in the mandatory list', async t => {
  const reuse = await setup(t), protect = await setup(t);
  for (const [index, names] of [
    ['logo.png', '是否需要.svg', '封面.png'],
    ['logo.png', '能否修改.png', '是否修改.svg'],
    ['logo.png', '可否修改.svg', '是否启用.svg', '封面.png'],
  ].entries()) {
    for (const verb of ['必须复用', '不得修改']) {
      const { store, binding } = verb === '必须复用' ? reuse : protect;
      const id = verb + index, user = verb + ' ' + names.join('，');
      store.addTurn({ ...binding, id, source: 'user', user, status: 'streaming',
        createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
      const entries = store.constraintsForMatter('order').filter(rule => rule.userMessageId === id);
      assert.deepEqual(entries.map(rule => rule.value), [user]);
      const check = () => store.assertMaterialTurnRecorded({ userMessageId: id, conversationId: binding.conversationId }, new Set(['order']));
      if (verb === '不得修改') {
        assert.deepEqual(entries[0].paths, names);
        assert.doesNotThrow(check);
      } else assert.throws(check, { code: 'ASSET_CLARIFICATION_REQUIRED' });
    }
  }
});

test('R7-01 an ambiguous middle clause cannot hide a later file from dispatch', async t => {
  for (const user of [
    ...['请问', '能不能', '是否可以', '能否仅', '可否允许', '请问修改说明.svg',
      '能不能改 图标.svg', '是否可以替换图标.svg'].map(middle => '不得修改 logo.png，' + middle + '，封面.png'),
    '不得修改 logo.png。不得修改 logo.png，是否可以，封面.png',
    '不得修改 logo.png，是否需要.svg吗，封面.png',
  ]) {
    const add = await directiveTurns(t);
    assert.throws(add(user).check, { status: 409 }, user);
  }
  const add = await directiveTurns(t);
  assert.doesNotThrow(add('不得修改 logo.png，是否需要.svg吗').check);
  assert.doesNotThrow(add('不得修改 logo.png，“是否可以修改.svg”，封面.png').check);
  assert.doesNotThrow(add('不得修改 logo.png，是否可以。请修改封面.png').check);
});

test('R6-01 a question after a comma never overrides a reuse or protection instruction on the turn', async t => {
  const ambiguous = [
    '不得修改 logo.png；是否可以修改封面.png',
    '不得修改 logo.png, 能否只改封面.png',
    '不得修改 logo.png; 可否只换封面.png',
    '不得修改 logo.png，能不能只换封面.png',
    '不得修改 logo.png，请问.png',
  ];
  const users = [
    '必须复用 logo.png，能否只改封面.png？',
    '不得修改 logo.png，是否可以修改封面.png？',
    '必须复用 logo.png，能否只改 封面.png？',
    '不得修改 logo.png，那封面.png呢？',
    '不得修改 logo.png，能否只换封面.png和主页.png？',
    '不得修改 logo.png，行不行',
    '不得修改 logo.png，好不好',
    '不得修改 logo.png，请问.png文件可以换吗',
    ...ambiguous,
  ];
  for (const [index, user] of users.entries()) {
    const { store, binding } = await setup(t);
    const id = 'after-' + index, reuse = user.startsWith('必须');
    store.addTurn({ ...binding, id, user, source: 'user', status: 'streaming',
      createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
    const entries = store.constraintsForMatter('order').filter(entry => entry.userMessageId === id);
    assert.deepEqual(entries.map(row => [row.kind, row.value, row.paths]), [
      reuse ? ['must_reuse', '必须复用 logo.png', undefined] : ['must_not_touch', '不得修改 logo.png', ['logo.png']],
    ], user);
    const origin = { userMessageId: id, conversationId: binding.conversationId };
    const check = () => store.assertMaterialTurnRecorded(origin, new Set(['order']));
    if (reuse) assert.throws(check, { code: 'ASSET_CLARIFICATION_REQUIRED' }, user);
    else if (ambiguous.includes(user)) assert.throws(check, { status: 409 }, user);
    else assert.doesNotThrow(check, user);
    assert.throws(() => store.assertMaterialTurnRecorded(origin, new Set()), { status: 409 }, user);
  }
});

test('R6-01 a question about a list is not an instruction and quoted punctuation stays literal', async t => {
  const { store, binding } = await setup(t);
  const add = (id, user) => store.addTurn({ ...binding, id, user, source: 'user', status: 'streaming',
    createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
  add('questions', '请问是否需要复用 logo.png，banner.png？要不要修改 “是否启用.svg” 和 “封面.png”？' +
    '请问必须复用 logo.png，banner.png。是否可以不修改 logo.png，封面.png？可否只复用 logo.png 与 封面.png？');
  assert.deepEqual(store.constraintsForMatter('order'), []);
  store.assertMaterialTurnRecorded({ userMessageId: 'questions', conversationId: binding.conversationId }, new Set());
  add('nouns', '必须复用 是否启用.svg，封面.png。不得修改 是否启用.svg，“能否只改封面.png？”；“请问？.png”');
  assert.deepEqual(store.constraintsForMatter('order').map(row => row.paths ?? row.value), [
    '必须复用 是否启用.svg，封面.png', ['是否启用.svg', '能否只改封面.png？', '请问？.png'],
  ]);
});

test('R3-02 questions and concessions only affect their own clauses', async t => {
  const { store, binding } = await setup(t);
  const add = (id, user) => store.addTurn({ ...binding, id, source: 'user', user, status: 'streaming',
    createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
  add('questions', '是否必须复用原图？能不能不修改 logo.png？能否不要改 logo.png？要不要复用原稿？可否禁止修改图片？');
  assert.deepEqual(store.constraintsForMatter('order'), []);
  add('first', '无论是否调整布局，首页必须复用原图');
  add('second', '无论是否换色，首页不得修改 logo.png');
  add('third', '必须复用原图，能否只调整尺寸？');
  add('fourth', '不管是否修改颜色,封面禁止重写;能否换个标题？不论是否换色都必须复用封面；请不要动 src/logo.png');
  add('mixed', '能否换色,首页不得修改 icon.png,是否能改导航？');
  add('files', '无论是否换色首页不得修改 src/a.js,b.png，src/brand，是否可以更新文案？');
  assert.deepEqual(store.constraintsForMatter('order').map(({ kind, value, paths }) => [kind, value, paths]), [
    ['must_reuse', '首页必须复用原图', undefined], ['must_not_touch', '首页不得修改 logo.png', ['logo.png']],
    ['must_reuse', '必须复用原图', undefined], ['must_reuse', '封面禁止重写', undefined],
    ['must_reuse', '都必须复用封面', undefined], ['must_not_touch', '请不要动 src/logo.png', ['src/logo.png']],
    ['must_not_touch', '首页不得修改 icon.png', ['icon.png']],
    ['must_not_touch', '不得修改 src/a.js,b.png，src/brand', ['src/a.js', 'b.png', 'src/brand']],
  ]);
});

test('only the current owner can request or confirm an original with the active CSRF token', async t => {
  const { store, request, binding } = await setup(t);
  store.addTurn({ ...binding, id: 'reuse', user: '首页必须复用原图', source: 'user', status: 'streaming',
    createdAt: new Date().toISOString(), contextTagIds: ['matter:order'] });
  for (const action of ['reuseChoices', 'confirmReuseAssets']) {
    assert.equal((await request(action, {}, { other: true })).status, 403);
    assert.equal((await request(action, {}, { 'x-jarvis-csrf': 'wrong' })).status, 403);
    assert.equal((await request(action, {}, { denied: true })).status, 401);
  }
  const reply = await request('reuseChoices');
  assert.equal(reply.status, 200);
  assert.equal(reply.rules[0].instruction, '首页必须复用原图');
  assert.deepEqual(reply.rules[0].choices, []);
  assert.equal((await request('confirmReuseAssets', { ruleDigest: reply.rules[0].ruleDigest, assetIds: [],
    confirmed: true })).code, 'ASSET_CLARIFICATION_REQUIRED');
});

test('default DSH runtime persists the host key and only resumes with a verified original and a live grant', async t => {
  const dsh = createRequire(process.env.JARVIS_DSH_PACKAGE ? join(process.env.JARVIS_DSH_PACKAGE, 'package.json') : import.meta.url);
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'matter-original-'));
  const daily = join(root, 'daily'), rootDir = join(root, 'system'), workspace = join(rootDir, 'workspace');
  const stateDir = join(rootDir, 'instances', 'root', 'state');
  const ctx = new (dsh('@deepseek-ai/cordis').Context)();
  let system, runtime, ledger, core;
  t.after(async () => {
    try {
      ledger?.close(); core?.close();
      await system?.close(); await runtime?.close(); await ctx.fiber.dispose();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  for (const dir of [workspace, daily, stateDir]) mkdirSync(dir, { recursive: true });
  new (dsh('@deepseek-ai/dsh-credentials-local').LocalCredentialProvider)(ctx, { path: join(root, 'credentials.yaml'), watch: false });
  new (dsh('@deepseek-ai/dsh-host-webserver').WebServer)(ctx, { host: '127.0.0.1', port: 4318 });
  await dsh('@deepseek-ai/dsh-client-connection').apply(ctx, {});
  await dsh('@deepseek-ai/dsh-session-persistence-jsonl').apply(ctx, { root: join(root, 'sessions') });
  const config = { stateDir: daily, dataFile: join(daily, 'daily.sqlite'), workspace,
    workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } };
  runtime = new JarvisRuntime(ctx, config, { getSystem: () => system });
  const keyFile = join(daily, 'material-host.key'), key = readFileSync(keyFile);
  assert.equal(key.length, 32);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.deepEqual(runtime.materialHostKey, key);
  writeFileSync(join(rootDir, 'system-config.json'), JSON.stringify({ version: 1, revision: 1, identities: { root: workspace },
    nodes: [{ id: 'root', kind: 'root', parent: null, name: '集团', workspace, model: { provider: 'deepseek', model: 'deepseek-chat' } }] }));
  system = new SystemControl(ctx, { rootDir, managerOptions: { lifecycleParticipants: { root: runtime } } });
  await system.initialization;
  assert.ifError(system.initializationError);
  const service = createJarvisDshService(ctx, runtime, { system });
  const { store } = runtime, hub = runtime.openWorkspaceHub();
  const { conversationId, generation } = store.sessionBinding();
  const matterId = 'original', projectKey = 'studio', ticketId = 'draft', assignmentId = 'version1', workRef = 'JW-draft';
  const scope = { matterId, projectKey, workRef };
  const consumer = { instanceId: 'root', ticketId, assignmentId };
  const at = new Date().toISOString(), title = '每日积分';
  await mutateProject(store, { revision: 0, id: projectKey, name: '项目', mode: 'sj', action: 'create' });
  await mutateMatter(store, { revision: 1, action: 'create', id: matterId, title, projectId: projectKey,
    targetMilestone: '交互 Demo', scope: '页面', acceptanceCriteria: '原稿' });
  const { value, revision } = store.setting('projects-matters');
  const matter = value.matters[0];
  Object.assign(matter, { status: 'paused', conversationId, activeWorkRef: workRef, workRefs: [workRef] });
  store.save('projects-matters', revision, value);
  const identity = { deploymentId: 'root', principalId: 'local-user' }, triggerId = 'jarvis:original';
  ledger = new GatewayLedger(join(stateDir, 'jarvis-gateway.sqlite'), identity);
  core = new CoreStore(join(stateDir, 'orchestrator.sqlite'));
  const commandId = 'original';
  ledger.enqueue({ id: commandId, workRef, triggerId, threadId: ticketId, identity, hash: ticketId,
    operation: 'new', receivedAt: at, summary: title, quote: title, references: [],
    origin: { conversationId, source: 'user', userMessageId: 'initial', text: title, at } });
  ledger.settle(commandId, { commandId, payloadHash: ticketId, triggerId, outcome: 'applied', ticketId, at });
  core.tickets.save({ id: ticketId, title, decisionId: 'design', inputs: [], undelivered: [], origin: { triggerId },
    execution: { directory: workspace }, assignments: [{ id: assignmentId, state: 'ended', startedAt: at, endedAt: at,
      report: { at, state: 'ready' } }], updatedAt: at, ended: { at, outcome: 'completed' } });
  assert.equal(service.tasks.detail(workRef, { conversationId }).item.assignment.id, assignmentId);
  const sha = data => createHash('sha256').update(data).digest('hex');
  const path = 'original.svg', bytes = '<svg/>', version = { path, sha256: sha(bytes), size: bytes.length };
  version.bundle = sha(JSON.stringify([version]));
  const file = join(stateDir, 'task-artifact-versions', sha(ticketId), sha(assignmentId), version.sha256, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes, { mode: 0o400 });
  writeFileSync(join(stateDir, 'task-files.json'), JSON.stringify({ version: 1, tasks: { [ticketId]: {
    workspace, versions: [{ assignmentId, path, version, title }], currentBundle: { assignmentId, bundle: version.bundle },
    artifacts: [{ path }] } } }));
  hub.setWorkScopes(workRef, [{ projectKey, matterId }]);
  hub.bindMaterialWork({ ...consumer, workRef });
  const [original] = hub.finalizeReportedArtifacts({ ...consumer, stateDir });
  assert.deepEqual(original.version, version);
  const user = '本次必须复用昨日的原件';
  const resolve = () => store.resolveMaterialConstraints(scope, { hostKey: key });
  assert.deepEqual(resolve(), { status: 'none' });
  store.addTurn({ id: 'reuse', user, attachments: [original], source: 'user', status: 'streaming', conversationId, generation,
    createdAt: new Date().toISOString(), contextTagIds: ['matter:' + matterId] });
  assert.equal(store.constraintsForMatter(matterId)[0].value, user);
  const verify = () => verifyRequiredMaterials(runtime, matter, workRef, 'append');
  assert.deepEqual(store.constraintsForMatter(matterId)[0].assets, [original]);
  store.addTurn({ id: 'missing', user: '修改首页时必须复用 其他原图.svg', source: 'user', status: 'streaming',
    conversationId, generation, createdAt: new Date().toISOString(), contextTagIds: ['matter:' + matterId] });
  await assert.rejects(verify(), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  const [pending] = store.reuseChoices(matterId);
  assert.equal(pending.choices[0].path, path);
  store.bindMatterConstraintAssets({ matterId, revision: store.setting('projects-matters').revision,
    ruleDigest: pending.ruleDigest, assetIds: [pending.choices[0].assetId] });
  assert.equal(resolve().status, 'ok');
  assert.equal((await verify()).constraintsRequired, true);
  const origin = materialDispatch(runtime, runtime.gateway, 'append', { conversationId, userMessageId: 'reuse', selectedWorkRef: workRef });
  assert.equal(origin.constraintsRequired, true);
  assert.deepEqual(origin.materialConstraints, resolve().constraints);
  assert.equal(store.resolveMaterialConstraints({ ...scope, matterId: 'other' }, { hostKey: key }).status, 'unreadable');
  const access = hub.materialGrants;
  const binding = access.authenticatedConsumer(undefined, original);
  const { grantId } = access.authorizeMaterialGrant({ ...binding, artifact: original });
  assert.equal(access.revokeMaterialGrant(grantId), true);
  await assert.rejects(verify(), { status: 409 });
  store.db.prepare('UPDATE matter_attestation_key SET value=randomblob(32)').run();
  assert.equal(resolve().status, 'unreadable');
  await assert.rejects(verify(), { status: 409 });
  await system.close(); system = undefined;
  await runtime.close(); runtime = new JarvisRuntime(ctx, config, { getSystem: () => system });
  assert.deepEqual(runtime.materialHostKey, key);
});

async function managedReleaseTicket(t, { multiple = false, deploy = false, follows = false } = {}) {
  const { Engine, key } = await import('../lib/index.js');
  const { RepoRegistry } = await import('./workspace-hub/repo-registry.mjs');
  const { registerMatterControl } = await import('./dsh/matter-control.mjs');
  const { TaskVisibility } = await import('./dsh/task-visibility.mjs');
  const { runtime, store, system, request, binding: { conversationId }, calls, info } = await setup(t, {
    status: 'attention', actionType: 'accept', activeWorkRef: ref, workRefs: [ref], targetMilestone: deploy ? '合并 main' : '提交待审 PR' });
  const projectId = 'shop', repoId = 'repo-shop', repository = 'team/shop', prNumber = 5;
  await mutateProject(store, { action: 'create', revision: 2, id: projectId, name: '商店', mode: 'sj' });
  const { revision, value } = store.setting('projects-matters');
  value.matters[0].projectId = projectId;
  store.save('projects-matters', revision, value);
  runtime.repoRegistry = new RepoRegistry(store.db);
  runtime.repoRegistry.upsertProjectRepository({ repoId, projectId, alias: 'source', slug: repository });
  const rootDir = mkdtempSync(join(tmpdir(), 'sj-approval-')), stateDir = join(rootDir, 'instances', 'root', 'state');
  mkdirSync(stateDir, { recursive: true });
  const identity = { deploymentId: 'root', principalId: 'local-user' }, triggerId = 'jarvis:original';
  const ledger = new GatewayLedger(join(stateDir, 'jarvis-gateway.sqlite'), identity);
  const core = new CoreStore(join(stateDir, 'orchestrator.sqlite'));
  t.after(() => { ledger.close(); core.close(); rmSync(rootDir, { recursive: true, force: true }); });
  Object.assign(system, { rootDir, nodes: [{ id: 'root', name: '集团' }],
    manager: { instances: new Map([['root', { config: { instanceId: 'root', stateDir } }]]) } });
  registerMatterControl(runtime, { tasks: new TaskVisibility({ runtime, system }), system });
  const at = new Date().toISOString(), ticketId = 'ticket', commandId = 'initial', assignmentId = 'verify';
  ledger.enqueue({ id: commandId, workRef: ref, triggerId, threadId: ticketId, identity, hash: ticketId,
    operation: 'new', receivedAt: at, summary: '确认订单', quote: '确认订单', references: [],
    origin: { conversationId, source: 'user', userMessageId: 'initial', text: '确认订单', at } });
  ledger.settle(commandId, { commandId, payloadHash: ticketId, triggerId, outcome: 'applied', ticketId, at });
  const spec = { criteria: [{ id: 'save', description: '刷新后订单仍在' }], mandatoryIds: ['save'],
    forbiddenChanges: [], targetMilestone: deploy ? 'deployed_prod' : 'merged' };
  const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  spec.acceptanceSpecDigest = hash(spec);
  const binding = { repoId, baseRef: 'main', baseSha: '1'.repeat(40), headSha: '2'.repeat(40),
    candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest: spec.acceptanceSpecDigest };
  const target = { repoId, prNumber, baseRef: 'main', authorInstanceId: 'dev', qaInstanceId: 'qa',
    reviewInstanceId: 'quality', isSelfRepo: true };
  const joinBarrier = [target];
  const web = follows ? 'team/repo-web' : 'team/web';
  if (multiple) {
    runtime.repoRegistry.upsertProjectRepository({ repoId: 'repo-web', projectId, alias: 'web', slug: web });
    const registry = runtime.repoRegistry;
    delete runtime.repoRegistry;
    runtime.workspaceHub = { repositories: { registryFor: id => id === 'root' ? registry : undefined } };
    joinBarrier.push({ ...target, repoId: 'repo-web', prNumber: follows ? 6 : prNumber });
    if (!deploy && !follows) joinBarrier.push({ ...target, prNumber: 7 });
  }
  core.tickets.save({ id: ticketId, title: '订单', decisionId: 'decision', acceptanceSpec: spec, joinBarrier,
    ...(follows && { pullRepositories: { 'github:5': { repoId, repository }, 'github:6': { repoId: 'repo-web', repository: web } } }),
    createdAt: at, updatedAt: at, origin: { triggerId, triggerIds: [triggerId] }, inputs: [], undelivered: [], channels: [],
    assignments: [{ id: assignmentId, acceptanceSpec: spec, state: 'running', createdAt: at }],
    mandate: { basis: { via: 'listed' }, strength: 'explicit', scope: '订单', policyVersion: 'v',
      actor: { source: 'jarvis', id: 'owner' } } });
  const engine = new Engine({ repo: core, now: () => at, policy: () => ({ version: 'v' }) });
  if (follows) for (const { prNumber } of joinBarrier)
    engine.bindThread(ticketId, { source: 'github', id: String(prNumber) }, true);
  engine.stageResultReview(ticketId, assignmentId, 'reports', '实测和审核记录');
  if (follows) engine.threadClosed({ source: 'github', id: '5', repository, repoId, prNumber }, 'merged', at);
  const ticket = core.tickets.get(ticketId), review = ticket.assignments[0].resultReviews[0];
  const pull = { ...binding, prNumber, changedFiles: 2, renamedFiles: 0, state: 'open', isDraft: false, requiredChecks: ['success'],
    mergeable: true, testsCommitted: true, selfTestEvidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'dev/1' }] };
  const qa = { instanceId: 'qa', binding, verdict: 'passed', suiteEvidence: 'suite', userJourneyEvidence: 'browser',
    evidence: [{ criterionId: 'save', verdict: 'passed', evidenceRef: 'qa/1' }] };
  const quality = { instanceId: 'quality', binding, verdict: 'passed', codeEvidence: 'code',
    permissionsEvidence: 'access', testIntegrityEvidence: 'regressions' };
  const queryDigest = hash([review.id, ...joinBarrier]);
  const candidates = joinBarrier.map((target, index) => {
    const version = { ...binding, repoId: target.repoId, headSha: String(index + 2).repeat(40),
      candidateTreeSha: String(index + 3).repeat(40) };
    const row = { target, pull: { ...pull, ...version, prNumber: target.prNumber }, currentRemoteState: version,
      qa: { ...qa, binding: version }, review: { ...quality, binding: version } };
    row.changedFilePaths = ['order.ts', 'tests/order.test.ts'];
    if (deploy) {
      const sha = String(8 + index).repeat(40), evidenceRef = 'merge/' + target.repoId;
      row.currentRemoteState = { ...version, currentBaseSha: sha };
      row.mergedCommit = { sha, treeSha: version.candidateTreeSha, evidenceRef };
      row.merge = { approval: { action: 'merge', userId: 'local-user', manual: true, binding: version }, evidenceRef };
    }
    return row;
  });
  const verifiedGateReceipts = candidates.map(({ target, pull, qa, review, changedFilePaths }) => ({
    ...qa.binding, verified: true, prNumber: target.prNumber, queryDigest,
    evidenceDigest: key(queryDigest, JSON.stringify([target, pull, qa, review, null, null, changedFilePaths])),
  })).reverse();
  review.verificationRevision = 1;
  review.verification = { context: key(review.stageContext, JSON.stringify(ticket.follows?.map(item => item.closed) ?? [])),
    queryDigest, revision: 1, verifiedGateReceipts,
    observation: { candidates } };
  const view = await readProjectsMattersView(store);
  const card = () => {
    core.tickets.save(ticket);
    return matterControlView(runtime, view).matters[0];
  };
  return { card, store, request, calls, review, verifiedGateReceipts, repoId, repository, prNumber, binding, ticket, info };
}

test('active release approval reads the current managed ticket and rejects stale reviews and changed evidence', async t => {
  const { card, store, request, calls, review, verifiedGateReceipts: [receipt], repoId, repository, prNumber, binding }
    = await managedReleaseTicket(t);
  const { evidenceDigest } = receipt;
  const project = () => card().releaseCandidate;
  const candidate = project();
  assert.equal(candidate?.repository, repository);
  assert.equal(candidate.prNumber, prNumber);
  const [observed] = review.verification.observation.candidates;
  const files = observed.changedFilePaths;
  delete observed.changedFilePaths;
  assert.equal(project(), undefined);
  observed.changedFilePaths = files;
  const confirm = () => request('review', { decision: 'accept_advance', nextMilestone: '合并 main',
    confirmedRelease: true, releaseCandidate: candidate });
  review.verificationRevision++;
  assert.equal(project(), undefined);
  assert.equal((await confirm()).status, 409);
  review.verificationRevision--;
  receipt.evidenceDigest = '0'.repeat(32);
  assert.equal(project(), undefined);
  assert.equal((await confirm()).status, 409);
  assert.equal(calls.length, 0);
  assert.equal(store.findReleaseApproval(candidate), undefined);
  receipt.evidenceDigest = evidenceDigest;
  assert.deepEqual(project(), candidate);
  const result = await confirm();
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(calls.length, 1);
  const query = { ...candidate, repoId, matterId: 'order', workRef: ref };
  assert.deepEqual(store.findReleaseApproval(query), { binding, manual: true, userId: 'local-user', action: 'merge' });
  assert.equal(store.findReleaseApproval({ ...query, repoId: 'unrelated' }), undefined);
  assert.equal(store.findReleaseApproval({ ...candidate, workRef: 'JW-other' }), undefined);
});

test('multi-PR confirmation binds every reviewed repository and PR and rejects partial or changed lists', async t => {
  const { card, store, request, calls, verifiedGateReceipts } = await managedReleaseTicket(t, { multiple: true });
  const { releaseCandidate, releaseCandidates } = card();
  assert.equal(releaseCandidate, undefined);
  assert.deepEqual(releaseCandidates.map(row => [row.repository, row.prNumber]), [
    ['team/shop', 5], ['team/shop', 7], ['team/web', 5],
  ]);
  const [a, b, c] = releaseCandidates;
  const confirm = fields => request('review', { decision: 'accept_advance', nextMilestone: '合并 main',
    confirmedRelease: true, ...fields });
  for (const releaseCandidates of [[a], [a, b], [a, a, c], [a, b, { ...c, headSha: a.headSha }],
    [a, b, { ...c, repoId: a.repoId }], [a, b, { ...c, action: 'deploy' }]])
    assert.equal((await confirm({ releaseCandidates })).status, 409);
  assert.equal((await confirm({ releaseCandidate: a, releaseCandidates })).status, 409);
  assert.equal((await confirm({ releaseCandidate: a })).status, 409);
  const receipt = verifiedGateReceipts.pop();
  assert.equal(card().releaseCandidates, undefined);
  assert.equal((await confirm({ releaseCandidates })).status, 409);
  verifiedGateReceipts.push(receipt);
  assert.deepEqual(card().releaseCandidates, releaseCandidates);
  assert.equal(calls.length, 0);
  const count = () => store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n;
  const origin = { ...store.sessionBinding(), userId: 'local-user', manual: true, requestId: 'rollback',
    matterId: 'order', workRef: ref };
  assert.throws(() => store.recordReleaseApprovals([{ ...origin, ...a }, { ...origin, ...b, manual: false }]), { status: 403 });
  assert.throws(() => store.recordReleaseApprovals([{ ...origin, ...a }, { ...origin, ...b, baseSha: '' }]), { status: 409 });
  assert.equal(count(), 0);
  const fields = { revision: store.setting('projects-matters').revision, releaseCandidates: [c, a, b] };
  assert.equal((await confirm(fields)).status, 200);
  assert.equal((await confirm(fields)).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(count(), 3);
  for (const candidate of releaseCandidates) {
    const query = { ...candidate, requestId: 'request-review', workRef: ref, matterId: 'order' };
    assert.equal(store.findReleaseApproval(query).binding.headSha, candidate.headSha);
    assert.equal(store.findReleaseApproval({ ...query, action: 'deploy' }), undefined);
    assert.equal(store.findReleaseApproval({ ...query, candidateTreeSha: '8'.repeat(40) }), undefined);
  }
  store.db.prepare("UPDATE work_control_outbox SET state='failed' WHERE request_id='request-review'").run();
  for (const candidate of releaseCandidates) assert.equal(store.findReleaseApproval(candidate), undefined);
});

test('multi-PR deployment checks the changed files and prior merge independently for every repository', async t => {
  const { card, store, request, calls, review } = await managedReleaseTicket(t, { multiple: true, deploy: true });
  const { releaseCandidates } = card();
  assert.deepEqual(releaseCandidates.map(row => row.action), ['deploy', 'deploy']);
  const confirm = () => request('review', { decision: 'accept_advance', nextMilestone: '更新生产',
    confirmedRelease: true, releaseCandidates });
  const latest = review.verification.observation.candidates.at(-1);
  latest.changedFilePaths[0] = 'changed.ts';
  assert.equal(card().releaseCandidates, undefined);
  assert.equal((await confirm()).status, 409);
  latest.changedFilePaths[0] = 'order.ts';
  latest.merge.approval.prNumber = 7;
  assert.equal(card().releaseCandidates, undefined);
  assert.equal((await confirm()).status, 409);
  delete latest.merge.approval.prNumber;
  assert.deepEqual(card().releaseCandidates, releaseCandidates);
  assert.equal(calls.length, 0);
  assert.equal((await confirm()).status, 200);
  assert.equal(calls.length, 1);
  for (const version of releaseCandidates) {
    assert.equal(store.findReleaseApproval(version).action, 'deploy');
    assert.equal(store.findReleaseApproval({ ...version, action: 'merge' }), undefined);
  }
});

test('a completed deployment leaves only the pending PR eligible for confirmation', async t => {
  const { card, store, request, calls, review } = await managedReleaseTicket(t, { multiple: true, deploy: true });
  const [a, b] = card().releaseCandidates;
  const [done, pending] = review.verification.observation.candidates;
  const { binding } = done.qa;
  const approval = { action: 'deploy', binding, manual: true, userId: 'local-user', prNumber: done.target.prNumber };
  const released = { action: 'deploy', binding, evidenceRef: 'deploy/shop' };
  done.explicitReleaseApproval = approval;
  done.released = released;
  const confirm = fields => request('review', { decision: 'accept_advance', nextMilestone: '更新生产',
    confirmedRelease: true, ...fields });
  const remaining = card();
  assert.equal(remaining.releaseCandidates, undefined);
  assert.equal(remaining.releaseCandidate.repository, b.repository);
  assert.deepEqual(remaining.settledReleaseCandidates, [{ repository: a.repository, prNumber: a.prNumber, action: 'deploy' }]);
  assert.equal((await confirm({ releaseCandidates: [a, b] })).status, 409);
  assert.equal((await confirm({ releaseCandidate: a })).status, 409);
  for (const invalid of [undefined, { ...approval, manual: false }, { ...approval, prNumber: 9 },
    { ...approval, binding: pending.qa.binding }, { ...approval, extra: true }]) {
    done.explicitReleaseApproval = invalid;
    assert.equal(card().releaseCandidate, undefined);
    assert.equal((await confirm({ releaseCandidate: b })).status, 409);
  }
  done.explicitReleaseApproval = approval;
  for (const invalid of [{ ...released, evidenceRef: done.merge.evidenceRef }, { ...released, binding: pending.qa.binding }]) {
    done.released = invalid;
    assert.equal(card().releaseCandidate, undefined);
  }
  done.released = released;
  const remote = pending.currentRemoteState;
  pending.currentRemoteState = { ...remote, headSha: 'e'.repeat(40) };
  assert.equal(card().releaseCandidate, undefined);
  assert.equal((await confirm({ releaseCandidate: b })).status, 409);
  pending.currentRemoteState = remote;
  assert.equal(calls.length, 0);
  assert.deepEqual(card().releaseCandidate, remaining.releaseCandidate);
  assert.equal((await confirm({ releaseCandidate: remaining.releaseCandidate })).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(store.findReleaseApproval(a), undefined);
  assert.equal(store.findReleaseApproval(b).action, 'deploy');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 1);
});

test('R4-11 one merged and one open Core Follow leave only the verified web PR to confirm', async t => {
  const { ticket, card, review, calls, request, store } = await managedReleaseTicket(t, { multiple: true, follows: true });
  assert.deepEqual(ticket.follows.map(row => [row.thread, row.closed?.outcome]), [['github:5', 'merged'], ['github:6', undefined]]);
  const [done, pending] = review.verification.observation.candidates;
  const { binding } = done.qa;
  const evidenceRef = 'merge/shop', sha = '9'.repeat(40);
  done.explicitReleaseApproval = { action: 'merge', binding, manual: true, userId: 'local-user', prNumber: 5 };
  done.released = { action: 'merge', binding, evidenceRef };
  done.mergedCommit = { sha, treeSha: binding.candidateTreeSha, evidenceRef };
  done.currentRemoteState = { ...binding, currentBaseSha: sha };
  pending.currentRemoteState = { ...pending.qa.binding };
  const initial = structuredClone(ticket);
  const projection = card();
  assert.deepEqual([projection.releaseCandidate?.repository], ['team/repo-web']);
  assert.equal(projection.releaseCandidate.prNumber, 6);
  assert.equal(projection.releaseCandidates, undefined);
  assert.deepEqual(projection.settledReleaseCandidates, [{ repository: 'team/shop', prNumber: 5, action: 'merge' }]);
  assert.deepEqual(ticket, initial);
  const confirm = () => request('review', { decision: 'accept_advance', nextMilestone: '合并 main',
    confirmedRelease: true, releaseCandidate: projection.releaseCandidate });
  const mergedReceipt = review.verification.verifiedGateReceipts.find(item => item.prNumber === 5);
  for (const [object, field, invalid] of [
    [ticket.follows[0].closed, 'outcome', 'closed'], [ticket.follows[1], 'closed', { outcome: 'merged', at: ticket.updatedAt }],
    [ticket, 'attention', { id: 'other-question' }], [ticket, 'pullRevision', 99], [mergedReceipt, 'extra', true],
    [done.explicitReleaseApproval, 'manual', false], [done.released, 'evidenceRef', 'merge/other'],
    [done.currentRemoteState, 'currentBaseSha', 'a'.repeat(40)], [pending.currentRemoteState, 'headSha', 'b'.repeat(40)],
    [pending.review, 'verdict', 'failed'],
  ]) {
    const prior = object[field];
    object[field] = invalid;
    assert.equal(card().releaseCandidate, undefined, field);
    assert.equal((await confirm()).status, 409, field);
    if (prior === undefined) delete object[field];
    else object[field] = prior;
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(card().releaseCandidate, projection.releaseCandidate);
  assert.equal((await confirm()).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(store.findReleaseApproval(projection.releaseCandidate).action, 'merge');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 1);
});

test('verified completed merges are excluded while all remaining siblings still need explicit approval', async t => {
  const { card, store, request, review } = await managedReleaseTicket(t, { multiple: true });
  const [a, b, c] = card().releaseCandidates;
  const [done] = review.verification.observation.candidates;
  const { binding } = done.qa;
  const evidenceRef = 'merge/shop';
  done.explicitReleaseApproval = { action: 'merge', binding, manual: true, userId: 'local-user', prNumber: done.target.prNumber };
  done.merge = { approval: done.explicitReleaseApproval, evidenceRef };
  done.released = { action: 'merge', binding, evidenceRef };
  const sha = '9'.repeat(40);
  done.mergedCommit = { sha, treeSha: binding.candidateTreeSha, evidenceRef };
  done.currentRemoteState = { ...binding, currentBaseSha: sha };
  assert.deepEqual(card().releaseCandidates, [b, c]);
  assert.deepEqual(card().settledReleaseCandidates, [{ repository: a.repository, prNumber: a.prNumber, action: 'merge' }]);
  delete done.merge;
  assert.deepEqual(card().releaseCandidates, [b, c]);
  const confirm = releaseCandidates => request('review', { decision: 'accept_advance', nextMilestone: '合并 main',
    confirmedRelease: true, releaseCandidates });
  assert.equal((await confirm([b])).status, 409);
  assert.equal((await confirm([a, b, c])).status, 409);
  assert.equal((await confirm([b, c])).status, 200);
  assert.equal(store.findReleaseApproval(a), undefined);
  for (const row of [b, c]) assert.equal(store.findReleaseApproval(row).action, 'merge');
});

test('upgrading single-PR approvals preserves the original binding and never extends an old request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sj-approval-upgrade-')), file = join(dir, 'jarvis.sqlite');
  let store = new Store(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { conversationId, generation } = store.initializeSessionBinding();
  await mutateMatter(store, { id: 'order', title: '更新生产', action: 'create', revision: 0 });
  const source = { conversationId, generation, matterId: 'order', manual: true, userId: 'local-user', requestId: 'original' };
  const version = { repository: 'team/shop', repoId: 'shop', prNumber: 5, action: 'deploy', baseRef: 'main',
    baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: 'd'.repeat(64) };
  const original = store.recordReleaseApproval({ ...source, ...version });
  store.db.exec(`ALTER TABLE release_approvals RENAME TO approved;
    CREATE TABLE release_approvals (
      request_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, generation INTEGER NOT NULL,
      matter_id TEXT NOT NULL, created_at TEXT NOT NULL, work_ref TEXT NOT NULL,
      repository TEXT NOT NULL, repo_id TEXT NOT NULL, pr_number INTEGER NOT NULL, action TEXT NOT NULL,
      base_ref TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, candidate_tree_sha TEXT NOT NULL,
      acceptance_spec_digest TEXT NOT NULL, user_id TEXT NOT NULL, approved_at INTEGER NOT NULL);
    INSERT INTO release_approvals SELECT * FROM approved;
    DROP TABLE approved;
    CREATE INDEX exact_release_approval ON release_approvals(conversation_id,generation,repository,pr_number,action,head_sha)`);
  store.close();
  store = new Store(file);
  assert.deepEqual(store.findReleaseApproval({ ...version, requestId: 'original' }), original);
  const batch = [version, { ...version, prNumber: 6 }].map(row => ({ ...source, ...row }));
  assert.throws(() => store.recordReleaseApprovals(batch), { status: 409 });
  assert.equal(store.findReleaseApproval(batch[1]), undefined);
  const approved = batch.map(row => ({ ...row, requestId: 'batch' }));
  assert.equal(store.recordReleaseApprovals(approved).length, 2);
  assert.throws(() => store.recordReleaseApprovals([approved[0], { ...approved[1], prNumber: 7 }]), { status: 409 });
  store.close();
  store = new Store(file);
  for (const item of approved) assert.equal(store.findReleaseApproval(item).binding.headSha, item.headSha);
  assert.equal(store.findReleaseApproval({ ...approved[1], prNumber: 7 }), undefined);
});

test('non-release clarification answers succeed without releaseCandidate while explicit release replies or pending release prompts still require exact candidates', async t => {
  // 1 & 2: Production milestone / background needAction wording without a pending releaseCandidate
  // allows plain clarification answers ('同意') while still blocking explicit merge/deploy text.
  const plain = await setup(t, {
    activeWorkRef: ref,
    workRefs: [ref],
    status: 'attention',
    actionType: 'clarify',
    targetMilestone: '更新生产',
    options: [],
    activeQuestionId: 'q-close',
    needAction: '家长端版本号与更新时间已在生产上线，是否同意按「产品已上线且事项已人工完成」结束本工单？',
  });
  plain.info.question = { id: 'q-close', text: plain.read().needAction };
  assert.equal((await plain.request('answer', { answer: '合并 PR 42', questionId: 'q-close', requestId: 'ans-merge' })).status, 409);
  assert.equal((await plain.request('answer', { answer: '发布到生产', questionId: 'q-close', requestId: 'ans-deploy' })).status, 409);
  assert.equal(plain.calls.length, 0);
  const ok = await plain.request('answer', { answer: '同意', questionId: 'q-close', requestId: 'ans-plain' });
  assert.equal(ok.status, 200, JSON.stringify(ok));
  assert.equal(plain.calls.length, 1);
  assert.equal(plain.calls[0].raw.operation, 'answer');
  assert.equal(plain.calls[0].raw.request.quote, '同意');
  assert.equal(plain.calls[0].origin.selectedQuestionId, 'q-close');
  assert.equal(plain.store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 0);

  // 3: When a verified releaseCandidate is pending AND needAction asks to confirm merge, '同意' STILL requires confirmedRelease + exact candidate.
  const withRelease = await managedReleaseTicket(t);
  const releaseCandidate = withRelease.card().releaseCandidate;
  {
    const { revision, value } = withRelease.store.setting('projects-matters');
    Object.assign(value.matters[0], {
      actionType: 'clarify',
      targetMilestone: '更新生产',
      options: [],
      activeQuestionId: 'q-rel',
      needAction: '请确认合并 PR #5',
    });
    withRelease.store.save('projects-matters', revision, value);
    withRelease.info.question = { id: 'q-rel', text: '请确认合并 PR #5' };
  }
  assert.equal((await withRelease.request('answer', { answer: '同意', questionId: 'q-rel', requestId: 'ans-missing-confirm' })).status, 409);
  assert.equal(withRelease.calls.length, 0);
  const confirmed = await withRelease.request('answer', {
    answer: '同意', questionId: 'q-rel', requestId: 'ans-confirmed', confirmedRelease: true, releaseCandidate,
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed));
  assert.equal(withRelease.calls.length, 1);
  assert.equal(withRelease.store.findReleaseApproval(releaseCandidate)?.action, 'merge');
  assert.equal(withRelease.store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 1);

  // 4: An unrelated clarification question on a pending releaseCandidate succeeds without recording release approvals.
  const unrelated = await managedReleaseTicket(t);
  {
    const { revision, value } = unrelated.store.setting('projects-matters');
    Object.assign(value.matters[0], {
      actionType: 'clarify',
      targetMilestone: '更新生产',
      options: [],
      activeQuestionId: 'q-code',
      needAction: '请问变量命名要用 camelCase 吗？',
    });
    unrelated.store.save('projects-matters', revision, value);
    unrelated.info.question = { id: 'q-code', text: '请问变量命名要用 camelCase 吗？' };
  }
  const codeReply = await unrelated.request('answer', { answer: 'camelCase', questionId: 'q-code', requestId: 'ans-code' });
  assert.equal(codeReply.status, 200, JSON.stringify(codeReply));
  assert.equal(unrelated.calls.length, 1);
  assert.equal(unrelated.calls[0].raw.request.quote, 'camelCase');
  assert.equal(unrelated.store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 0);

  // 5 (P1-1 fail-closed): active release/merge prompt in needAction STILL blocks '同意' even when no candidate is resolved.
  for (const [tag, promptText] of [['merge', '请确认合并 PR #5'], ['deploy', '请确认发布到生产']]) {
    const missing = await setup(t, {
      activeWorkRef: ref,
      workRefs: [ref],
      status: 'attention',
      actionType: 'clarify',
      targetMilestone: '更新生产',
      options: [],
      activeQuestionId: 'q-' + tag,
      needAction: promptText,
    });
    missing.info.question = { id: 'q-' + tag, text: promptText };
    assert.equal((await missing.request('answer', { answer: '同意', questionId: 'q-' + tag, requestId: 'ans-missing-' + tag })).status, 409);
    assert.equal(missing.calls.length, 0);
  }

  // 6 (P2-1 fail-closed): stale/generic matter.needAction while live info.question.text asks to merge PR #5 fails closed.
  const staleNeedAction = await managedReleaseTicket(t);
  {
    const { revision, value } = staleNeedAction.store.setting('projects-matters');
    Object.assign(value.matters[0], {
      actionType: 'clarify',
      targetMilestone: '更新生产',
      options: [],
      activeQuestionId: 'q-live-rel',
      needAction: '请补充说明',
    });
    staleNeedAction.store.save('projects-matters', revision, value);
    staleNeedAction.info.question = { id: 'q-live-rel', text: '请确认合并 PR #5' };
  }
  assert.equal((await staleNeedAction.request('answer', {
    answer: '同意', questionId: 'q-live-rel', requestId: 'ans-stale-needaction',
  })).status, 409);
  assert.equal(staleNeedAction.calls.length, 0);

  // 7 (Round 2 P1-1 & P2-2): PR number mismatch or merge/deploy mismatch between matter.needAction and live info.question.text fails closed.
  const prMismatch = await managedReleaseTicket(t);
  const candidatePr5 = prMismatch.card().releaseCandidate;
  {
    const { revision, value } = prMismatch.store.setting('projects-matters');
    Object.assign(value.matters[0], {
      actionType: 'clarify',
      targetMilestone: '更新生产',
      options: [],
      activeQuestionId: 'q-pr-mismatch',
      needAction: '请确认合并 PR #5',
    });
    prMismatch.store.save('projects-matters', revision, value);
    prMismatch.info.question = { id: 'q-pr-mismatch', text: '请确认合并 PR #99' };
  }
  assert.equal((await prMismatch.request('answer', {
    answer: '同意', questionId: 'q-pr-mismatch', requestId: 'ans-pr-mismatch',
    confirmedRelease: true, releaseCandidate: candidatePr5,
  })).status, 409);
  prMismatch.info.question = { id: 'q-pr-mismatch', text: '请确认发布到生产' };
  assert.equal((await prMismatch.request('answer', {
    answer: '同意', questionId: 'q-pr-mismatch', requestId: 'ans-action-mismatch',
    confirmedRelease: true, releaseCandidate: candidatePr5,
  })).status, 409);
  assert.equal(prMismatch.calls.length, 0);
  assert.equal(prMismatch.store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 0);
});

async function unselectedHistory(t, status = 'active') {
  const workRefs = [ref, 'JW-matter-2'];
  const page = await setup(t, { status, activeWorkRef: null, workRefs });
  const queries = [];
  const states = new Map([[ref, 'completed'], [workRefs[1], 'stopped']]);
  page.runtime.gateway.service().submissionHints = refs => refs.map(workRef => ({ workRef, status: states.get(workRef) }));
  page.runtime.gateway.service().query = ({ workRef }) => {
    queries.push(workRef);
    return { workRef, status: states.get(workRef) };
  };
  return { ...page, workRefs, queries, states };
}

function submitDeployment(runtime, workRef) {
  const ledger = runtime.externalOperationLedger;
  const op = ledger.prepareOperation({ kind: 'prod_deploy', environment: 'production', workRef, orgId: 'root',
    repoId: 'source-' + workRef, assignmentId: 'job-a', runId: 'local', targetRef: '42', executionEpoch: 1,
    authorityRevision: 2, idempotencyKey: 'deploy-' + workRef, expectedBefore: { version: 'old' }, expectedAfter: { version: 'new' } });
  return ledger.markSubmitted(op.operationId);
}

test('unselected history waits for external operations on every work before closing, deleting or pausing', async t => {
  for (const [action, expected] of [['cancel', 'cancelled'], ['complete', 'done'], ['delete', undefined], ['pause', 'paused']]) {
    const { request, runtime, read, store, workRefs, calls } = await unselectedHistory(t);
    const ledger = runtime.externalOperationLedger;
    const ops = workRefs.map(workRef => submitDeployment(runtime, workRef));
    const submit = () => action === 'delete' ? request('cancel', { delete: true, revision: 2 }) : request(action, { revision: 2 });
    const first = await submit();
    assert.equal(first.control?.state, 'waiting', JSON.stringify(first));
    assert.deepEqual((await submit()).control, first.control);
    const observers = { inspectProductionDeployment: row => ({ operationId: row.operationId, snapshot: row.expectedAfter }) };
    runtime.config = { systemManagement: { externalObservers: observers } };
    for (const op of ops) {
      assert.equal(read().status, 'active');
      assert.equal(store.setting('projects-matters').revision, 2);
      ledger.clearSending(op.operationId);
      if (action === 'pause') await ledger.reconcileDeployOperation(op.operationId, { observers });
      await recoverMatterControls(runtime);
      assert.equal(ledger.getOperation(op.operationId).state, 'observed');
    }
    assert.equal(read()?.status, expected);
    assert.equal(store.setting('projects-matters').revision, 3);
    assert.deepEqual(calls, []);
  }
});

test('an explicit stop target cannot hide a deployment on another ended work', async t => {
  for (const action of ['cancel', 'complete']) {
    const { request, runtime, read, workRefs, calls } = await unselectedHistory(t);
    submitDeployment(runtime, workRefs[1]);
    const result = await request(action, { workRef: ref });
    assert.equal(result.control?.state, 'waiting', JSON.stringify(result));
    assert.equal(read().status, 'active');
    assert.deepEqual(calls, []);
  }
});

test('unselected history requires a current ticket snapshot and leaves remote writes untouched if unavailable', async t => {
  for (const action of ['cancel', 'complete', 'pause']) {
    const { request, runtime, read, workRefs } = await unselectedHistory(t);
    const service = runtime.gateway.service();
    delete service.submissionHints;
    const op = action === 'pause' && submitDeployment(runtime, workRefs[1]);
    const result = await request(action, op ? { mode: 'force', confirmedForce: true } : {});
    assert.equal(result.status, 503, JSON.stringify(result));
    assert.equal(read().status, 'active');
    if (op) assert.equal(runtime.externalOperationLedger.getOperation(op.operationId).state, 'submitted');
  }
});

test('unselected history force pause preserves remote uncertainty when resuming a different work', async t => {
  const { request, runtime, workRefs, read, calls } = await unselectedHistory(t);
  const op = submitDeployment(runtime, workRefs[1]);
  assert.equal((await request('pause')).control.state, 'waiting');
  const forced = await request('pause', { requestId: 'force-pause', mode: 'force', confirmedForce: true });
  assert.equal(forced.control?.state, 'paused_unknown', JSON.stringify(forced));
  assert.equal(runtime.externalOperationLedger.getOperation(op.operationId).state, 'unknown');
  assert.match(read().shortSub, /外部结果待核实/);
  runtime.gateway.service().query = () => ({ workRef: ref, status: 'completed', canSubmit: false });
  const resume = await request('resume', { workRef: ref });
  assert.equal(resume.status, 409);
  assert.match(resume.error, /核实/);
  assert.deepEqual(calls, []);
  const ledger = runtime.externalOperationLedger;
  ledger.clearSending(op.operationId);
  await ledger.reconcileDeployOperation(op.operationId, {
    observers: { inspectProductionDeployment: row => ({ operationId: row.operationId, snapshot: row.expectedAfter }) },
  });
  const refreshed = matterControlView(runtime, await runtime.projectsMatters()).matters[0];
  assert.equal(refreshed.control.state, 'paused');
  assert.match(refreshed.shortSub, /已核实远端结果/);
});

test('unselected history resumes the chosen work with an accurate progress message', async t => {
  const { runtime, request, read, info } = await unselectedHistory(t, 'paused');
  runtime.gateway.service().query = () => info;
  const result = await request('resume', { workRef: ref });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(read().activeWorkRef, ref);
  assert.equal(read().shortSub, '已恢复推进，等待团队接续');
});

test('unselected history binds the chosen work when resume finds an unanswered question', async t => {
  const { runtime, request, read, info, calls } = await unselectedHistory(t, 'paused');
  info.question = { id: 'current-question', text: '请选择测试范围' };
  runtime.gateway.service().query = () => info;
  const resumed = await request('resume', { workRef: ref });
  assert.equal(resumed.status, 200, JSON.stringify(resumed));
  assert.equal(read().status, 'attention');
  assert.equal(read().activeWorkRef, ref);
  assert.equal(read().activeQuestionId, info.question.id);
  assert.equal(calls.length, 0);
  const answer = await request('answer', { questionId: info.question.id, answer: '覆盖全部页面' });
  assert.equal(answer.status, 200, JSON.stringify(answer));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].origin.selectedWorkRef, ref);
});

test('unselected history rejects closing or pausing when the engine wakes a previously inspected ticket', async t => {
  const { Engine } = await import('../lib/index.js');
  const { GatewayService } = await import('../lib/jarvis-gateway.js');
  const { TaskVisibility } = await import('./dsh/task-visibility.mjs');
  for (const action of ['cancel', 'complete', 'pause']) for (const local of [true, false]) {
    const { runtime, request, workRefs, binding, read } = await unselectedHistory(t);
    const identity = { deploymentId: 'root', principalId: 'local-user' };
    const dir = mkdtempSync(join(tmpdir(), 'sj-history-'));
    const state = join(dir, 'instances', 'root', 'state');
    mkdirSync(state, { recursive: true });
    const core = new CoreStore(join(state, 'orchestrator.sqlite')), ledger = new GatewayLedger(join(state, 'jarvis-gateway.sqlite'), identity);
    t.after(() => { ledger.close(); core.close(); rmSync(dir, { recursive: true, force: true }); });
    const at = new Date().toISOString();
    const engine = new Engine({ repo: core, now: () => at, policy: () => ({ version: 'v', revalidate: () => true }),
      executor: { start: (ticket, assignment) => engine.assignmentStarted(ticket.id, assignment.id), deliver() {} } });
    const service = new GatewayService(ledger, { available: () => true, ticket: id => core.tickets.get(id), related: () => [] }, identity);
    const gateway = local ? service : {
      work: workRef => ledger.work(workRef),
      query: async input => service.query(input),
    };
    runtime.gateway.service = () => gateway;
    if (!local) {
      const system = { rootDir: dir, nodes: [{ id: 'root', name: '集团' }],
        manager: { status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }) } };
      registerMatterControl(runtime, { tasks: new TaskVisibility({ runtime, system }), system });
    }
    for (const workRef of workRefs) {
      const ticketId = 'ticket-' + workRef, triggerId = 'jarvis:' + workRef;
      ledger.enqueue({ id: workRef, workRef, triggerId, threadId: ticketId, identity, hash: ticketId,
        operation: 'new', receivedAt: at, summary: '确认订单', quote: '确认订单', references: [],
        origin: { conversationId: binding.conversationId, source: 'user', userMessageId: workRef, text: '确认订单', at } });
      ledger.settle(workRef, { commandId: workRef, payloadHash: ticketId, triggerId, outcome: 'applied', ticketId, at });
      core.tickets.save({ id: ticketId, title: '订单', decisionId: 'decision', createdAt: at, updatedAt: at,
        origin: { triggerId, triggerIds: [triggerId] }, inputs: [{ id: 'reply', kind: 'trigger', human: true, triggerId, at }],
        undelivered: ['reply'], channels: [], assignments: [{ id: 'original', state: 'completed', createdAt: at }],
        mandate: { basis: { via: 'listed' }, strength: 'explicit', scope: '订单', policyVersion: 'v',
          actor: { source: 'jarvis', id: 'owner' } }, ended: { outcome: 'completed', at } });
    }
    const query = service.query.bind(service);
    service.query = input => {
      if (input.workRef === workRefs[1]) engine.tickets.wake('ticket-' + ref);
      return query(input);
    };
    const result = await request(action);
    assert.equal(core.tickets.get('ticket-' + ref).assignments.at(-1).state, 'running', JSON.stringify(result));
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.match(result.error, action === 'pause' ? /请先选中/ : /还有其他工作在进行/);
    assert.equal(read().status, 'active');
  }
});

test('unselected history permits matter-only changes after every work ended, including replay and delete', async t => {
  for (const [action, expected] of [['cancel', 'cancelled'], ['complete', 'done'], ['pause', 'paused'], ['delete', undefined]]) {
    const { request, queries, workRefs, read, calls, store } = await unselectedHistory(t);
    const submit = () => action === 'delete' ? request('cancel', { delete: true, revision: 2 }) : request(action, { revision: 2 });
    const result = await submit();
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.control.state, action === 'pause' ? 'paused' : 'done');
    assert.equal(result.control.workRef, undefined);
    assert.equal(read()?.status, expected);
    const saved = store.setting('projects-matters').value;
    assert.deepEqual((action === 'delete' ? saved.trash[0].matter : read()).workRefs, workRefs);
    assert.deepEqual((await submit()).control, result.control);
    assert.equal(store.setting('projects-matters').revision, 3);
    assert.deepEqual(queries.toSorted(), workRefs);
    assert.deepEqual(calls, []);
  }
});

test('unselected history blocks live work and still requires a target for resume, answer and review', async t => {
  const { request, states, workRefs, store, calls, queries } = await unselectedHistory(t);
  states.set(workRefs[1], 'running');
  for (const [action, fields] of [['cancel', {}], ['complete', {}], ['cancel', { delete: true, requestId: 'delete-live' }], ['pause', {}]]) {
    queries.length = 0;
    const response = await request(action, fields);
    assert.equal(response.status, 409);
    assert.match(response.error, action === 'pause' ? /请先选中要操作的工作/ : /还有其他工作在进行/);
    assert.deepEqual(queries.toSorted(), workRefs);
  }
  queries.length = 0;
  for (const [action, fields] of [['resume', {}], ['answer', { answer: '同意' }], ['review', { decision: 'accept_done' }]]) {
    const response = await request(action, fields);
    assert.equal(response.status, 409);
    assert.match(response.error, /请先选中要操作的工作/);
  }
  assert.deepEqual(queries, []);
  assert.deepEqual(calls, []);
  assert.equal(store.setting('projects-matters').revision, 2);
});

test('unselected history reopens only the matter without choosing or submitting to a work', async t => {
  for (const state of ['completed', 'running']) {
    const { request, states, workRefs, queries, read, calls } = await unselectedHistory(t, 'done');
    states.set(ref, state);
    const result = await request('reopen');
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(read().status, 'active');
    assert.equal(read().activeWorkRef, null);
    assert.deepEqual(read().workRefs, workRefs);
    assert.deepEqual(queries, []);
    assert.deepEqual(calls, []);
  }
});

test('unselected history must remain authorized and current through the last inspection', async t => {
  for (const [change, expected] of [['denied', 403], ['revoked', 403], ['owner', 403], ['revised', 409], ['unknown', 503]]) {
    const { request, runtime, ctx, store, workRefs, read, calls, queries, states } = await unselectedHistory(t);
    const service = runtime.gateway.service(), query = service.query;
    if (change === 'denied') runtime.allowed = () => false;
    if (change === 'unknown') states.set(workRefs[1], 'unknown');
    service.query = async input => {
      if (input.workRef === workRefs[1]) {
        if (change === 'revoked') runtime.allowed = () => false;
        if (change === 'owner') ctx.connection.admit = () => ({ peer: {} });
        if (change === 'revised') await mutateMatter(store, { action: 'update', id: 'order', revision: 2, title: '已另行编辑' });
      }
      return query(input);
    };
    assert.equal((await request('cancel')).status, expected, change);
    assert.equal(read().status, 'active');
    assert.deepEqual(queries.toSorted(), change === 'denied' ? [] : workRefs);
    if (change === 'revised') assert.equal(read().title, '已另行编辑');
    assert.deepEqual(calls, []);
  }
});

test('shared workRef keeps active conflicts on cancel/complete/pause while allowing sequential cleanup once the work has ended', async t => {
  const { runtime, store, request, info, calls, binding } = await setup(t, { activeWorkRef: ref, workRefs: [ref] });
  registerMatterControl(runtime, { tasks: { list: ({ conversationId }) => ({
    available: true, items: [{ workRef: ref, conversationId, ticketId: 't-1', status: 'running', title: '运行中' }], nextCursor: null,
  }) } });
  await mutateMatter(store, { id: 'peer', title: '同工单另一事项', action: 'create', revision: store.setting('projects-matters').revision });
  const current = store.setting('projects-matters');
  Object.assign(current.value.matters.find(m => m.id === 'peer'), {
    conversationId: binding.conversationId, activeWorkRef: ref, workRefs: [ref], status: 'active',
  });
  store.save('projects-matters', current.revision, current.value);
  const forMatter = (matterId, action, requestId) => controlMatter(
    { store, allowed: () => true, gateway: { service: () => ({ query: () => info, work: () => binding,
      submit(raw, origin) { calls.push({ raw, origin }); return { status: 'queued', commandId: 'cmd-' + requestId, workRef: ref }; } }) },
      externalOperationLedger: new ExternalOperationLedger(store.db), projectsMatters: () => readProjectsMattersView(store) },
    { action, matterId, revision: store.setting('projects-matters').revision, requestId, reason: '清理测试' },
    {});

  // Active and non-ended shared work statuses (including resume/answer/review, blocked, waiting, cancelling, unavailable/unknown/not_found, and object statuses) block with 409 before planChange.
  const activeCancel = await request('cancel', { requestId: 'active-cancel' });
  assert.equal(activeCancel.status, 409);
  assert.match(activeCancel.error, /关联其他进行中的事项/);
  const activeComplete = await request('complete', { requestId: 'active-complete' });
  assert.equal(activeComplete.status, 409);
  assert.match(activeComplete.error, /关联其他进行中的事项/);
  const activePause = await request('pause', { requestId: 'active-pause' });
  assert.equal(activePause.status, 409);
  assert.match(activePause.error, /关联其他进行中的事项/);
  assert.equal((await request('resume', { requestId: 'active-resume' })).status, 409);
  assert.equal((await request('answer', { requestId: 'active-answer', answer: '同意', questionId: 'q1' })).status, 409);
  assert.equal((await request('review', { requestId: 'active-review', decision: 'accept_done' })).status, 409);

  for (const [idx, nonEndedStatus] of ['blocked', 'waiting', 'cancelling', 'unavailable', 'unknown', 'not_found', { stage: 'person', action: 'review' }].entries()) {
    info.status = nonEndedStatus;
    for (const action of ['cancel', 'complete']) {
      const conflictRes = await request(action, { requestId: `non-ended-${action}-${idx}` });
      assert.equal(conflictRes.status, 409, JSON.stringify({ action, nonEndedStatus, conflictRes }));
      assert.match(conflictRes.error, /关联其他进行中的事项/);
    }
  }
  assert.equal((await request('cancel', { requestId: 'ghost-live-peer', workRef: ref, ghostWork: true })).status, 409);
  assert.equal(calls.length, 0);

  // Stopped shared work allows cancelling each matter one by one without calling stop or mutating the peer, while pause still protects peers.
  info.status = 'stopped';
  const stoppedPause = await request('pause', { requestId: 'stopped-pause' });
  assert.equal(stoppedPause.status, 409);
  assert.match(stoppedPause.error, /关联其他进行中的事项/);
  const firstCancel = await request('cancel', { requestId: 'stopped-cancel-order' });
  assert.equal(firstCancel.status, 200, JSON.stringify(firstCancel));
  assert.equal(calls.length, 0);
  assert.equal(getMatterById(store, 'order').matter.status, 'cancelled');
  assert.equal(getMatterById(store, 'peer').matter.status, 'active');
  assert.deepEqual(getMatterById(store, 'peer').matter.workRefs, [ref]);

  const secondCancel = await forMatter('peer', 'cancel', 'stopped-cancel-peer');
  assert.equal(secondCancel.state, 'done');
  assert.equal(getMatterById(store, 'peer').matter.status, 'cancelled');

  // Completed shared work allows sequential complete and cancel without affecting peers, unless the caller itself holds another live workRef.
  await mutateMatter(store, { id: 'alpha', title: '共享已完成工单A', action: 'create', revision: store.setting('projects-matters').revision });
  await mutateMatter(store, { id: 'beta', title: '共享已完成工单B', action: 'create', revision: store.setting('projects-matters').revision });
  const nextRev = store.setting('projects-matters');
  for (const id of ['alpha', 'beta']) {
    Object.assign(nextRev.value.matters.find(m => m.id === id), {
      conversationId: binding.conversationId, activeWorkRef: ref, workRefs: [ref], status: 'active',
    });
  }
  store.save('projects-matters', nextRev.revision, nextRev.value);
  info.status = 'completed';
  const doneAlpha = await forMatter('alpha', 'complete', 'completed-alpha');
  assert.equal(doneAlpha.state, 'done');
  assert.equal(getMatterById(store, 'alpha').matter.status, 'done');
  assert.equal(getMatterById(store, 'beta').matter.status, 'active');

  // Re-open alpha with another active workRef alongside ended ref -> blocked on secondary live work check.
  const otherRef = 'JW-other-live';
  const liveSecond = store.setting('projects-matters');
  Object.assign(liveSecond.value.matters.find(m => m.id === 'alpha'), { status: 'active', workRefs: [ref, otherRef], activeWorkRef: ref });
  store.save('projects-matters', liveSecond.revision, liveSecond.value);
  const multiService = {
    query: q => q.workRef === otherRef ? { status: 'running', workRef: otherRef, canSubmit: true, targetToken: 'live' } : info,
    work: () => binding,
    submit() { throw new Error('should not submit'); },
  };
  await assert.rejects(controlMatter(
    { store, allowed: () => true, gateway: { service: () => multiService },
      externalOperationLedger: new ExternalOperationLedger(store.db), projectsMatters: () => readProjectsMattersView(store) },
    { action: 'cancel', matterId: 'alpha', revision: store.setting('projects-matters').revision, requestId: 'multi-live-cancel' },
    {}), { status: 409, message: /还有其他工作在进行/ });

  const doneBeta = await forMatter('beta', 'cancel', 'completed-beta');
  assert.equal(doneBeta.state, 'done');
  assert.equal(getMatterById(store, 'beta').matter.status, 'cancelled');
  assert.equal(calls.length, 0);

  // An in-flight cancel with command.sent already persisted skips upfront hasLivePeers check during recoverMatterControls once stopped.
  const recRef = 'JW-recover-solo';
  await mutateMatter(store, { id: 'solo', title: '恢复已发送停止的单事项', action: 'create', revision: store.setting('projects-matters').revision });
  const soloRev = store.setting('projects-matters');
  Object.assign(soloRev.value.matters.find(m => m.id === 'solo'), {
    conversationId: binding.conversationId, activeWorkRef: recRef, workRefs: [recRef], status: 'active',
  });
  store.save('projects-matters', soloRev.revision, soloRev.value);
  const recInfo = { status: 'running', workRef: recRef, canSubmit: true, targetToken: 'bound' };
  const recCalls = [];
  const recService = { query: () => recInfo, work: () => binding,
    submit(raw, origin) { recCalls.push({ raw, origin }); return { status: 'queued', commandId: 'cmd-rec', workRef: recRef }; } };
  const recRuntime = { store, allowed: () => true, gateway: { service: () => recService },
    externalOperationLedger: new ExternalOperationLedger(store.db), projectsMatters: () => readProjectsMattersView(store) };
  const waiting = await controlMatter(recRuntime, { action: 'cancel', matterId: 'solo',
    revision: store.setting('projects-matters').revision, requestId: 'rec-stop-1' }, {});
  assert.equal(waiting.state, 'waiting');
  // Even if another active matter now mentions recRef before recovery completes, already-sent stop settles once stopped.
  await mutateMatter(store, { id: 'late-peer', title: '恢复期间新增关联', action: 'create', revision: store.setting('projects-matters').revision });
  const lateRev = store.setting('projects-matters');
  Object.assign(lateRev.value.matters.find(m => m.id === 'late-peer'), {
    conversationId: binding.conversationId, activeWorkRef: recRef, workRefs: [recRef], status: 'active',
  });
  store.save('projects-matters', lateRev.revision, lateRev.value);
  recInfo.status = 'stopped';
  await recoverMatterControls(recRuntime);
  assert.equal(getMatterById(store, 'solo').matter.status, 'cancelled');
  assert.equal(recCalls.length, 1);
});

test('settleRejectedReceipt retires wedged waiting stop and accept_done commands when receipted command terminates without effect', async t => {
  const [{ OrganizationGateway }, { scanGhostMatterWorks }, { GatewayService, commandId }] = await Promise.all([
    import('./dsh/organization-gateway.mjs'),
    import('./dsh/matter-control.mjs'),
    import('../lib/jarvis-gateway.js'),
  ]);
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'v2-dead-cmd-')));
  const stateDir = join(rootDir, 'instances', 'root', 'state');
  mkdirSync(stateDir, { recursive: true });
  const store = new Store(join(rootDir, 'jarvis-dsh.sqlite'));
  const binding = store.initializeSessionBinding();
  const rootIdentity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(stateDir, 'jarvis-gateway.sqlite'), rootIdentity);
  const tickets = new Map();
  let allowReadOnlyResolve = true;
  let workAvailabilityCalls = 0;
  let beforeQuery;
  const rootService = new GatewayService(ledger, {
    available: () => true,
    ticket: id => tickets.get(id),
    related: () => [],
  }, rootIdentity);
  const manager = {
    instances: new Map([['root', { config: { instanceId: 'root', stateDir } }]]),
    status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }),
    async gateway(_owner, op) {
      if (op.operation === 'submit') return rootService.submit(op.input, op.origin);
      if (op.operation === 'query') {
        await beforeQuery?.(op.input);
        return rootService.query(op.input);
      }
      if (op.operation === 'workAvailability') {
        workAvailabilityCalls++;
        return rootService.workAvailability(op.workRefs);
      }
      throw new Error('Unexpected gateway op: ' + op.operation);
    },
  };
  const bridge = new OrganizationGateway({
    dataFile: join(rootDir, 'organization-gateway.sqlite'),
    manager,
    legacy: () => undefined,
    binding: () => store.sessionBinding(),
  });
  t.after(async () => {
    await bridge.close();
    ledger.close();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  const at = '2026-12-30T17:30:00.000Z';
  const seedWork = (workRef, ticketId, ticket) => {
    const initTurn = { conversationId: binding.conversationId, source: 'user', userMessageId: 'init-' + workRef,
      text: '任务 ' + workRef, at, generation: binding.generation, sessionId: binding.dshSessionId };
    const origId = commandId(rootIdentity, initTurn);
    ledger.enqueue({ id: origId, workRef, triggerId: 'jarvis:' + origId, threadId: origId, identity: rootIdentity,
      hash: 'hash-' + workRef, operation: 'new', receivedAt: at, summary: '任务 ' + workRef, quote: initTurn.text,
      references: [], origin: initTurn });
    ledger.settle(origId, { commandId: origId, payloadHash: 'hash-' + workRef, triggerId: 'jarvis:' + origId,
      outcome: 'applied', ticketId, at });
    tickets.set(ticketId, ticket);
    bridge.rememberWork(workRef, 'root', binding.conversationId, '任务 ' + workRef, at);
  };

  const refs = {
    orphan: 'JW-orphan-dead',
    denied: 'JW-active-denied',
    conflict: 'JW-active-conflict',
    ignored: 'JW-active-ignored',
    transport: 'JW-active-tx',
    applied: 'JW-keep-applied',
    cancelling: 'JW-keep-cancel',
    unresolved: 'JW-keep-unres',
    mismatchCmd: 'JW-bad-cmd',
    mismatchDigest: 'JW-bad-digest',
    toctouEnded: 'JW-toctou-ended',
    toctouCancelling: 'JW-toctou-cancel',
    toctou503: 'JW-toctou-503',
    review: 'JW-review-dead',
  };
  const baseAssign = (extra = {}) => [{ id: 'a1', state: 'running', startedAt: at, ...extra }];
  seedWork(refs.orphan, 't-orphan', { id: 't-orphan', decisionId: 'dec-o', createdAt: at, updatedAt: at, inputs: [], undelivered: [],
    attention: { id: 'q-o', question: '旧问题', answeredBy: 'user' }, assignments: baseAssign() });
  seedWork(refs.denied, 't-den', { id: 't-den', decisionId: 'dec-d', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.conflict, 't-cnf', { id: 't-cnf', decisionId: 'dec-f', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.ignored, 't-ign', { id: 't-ign', decisionId: 'dec-i', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.transport, 't-tx', { id: 't-tx', decisionId: 'dec-t', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.applied, 't-app', { id: 't-app', decisionId: 'dec-a', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.cancelling, 't-can', { id: 't-can', decisionId: 'dec-c', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.unresolved, 't-unr', { id: 't-unr', decisionId: 'dec-u', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.mismatchCmd, 't-mc', { id: 't-mc', decisionId: 'dec-mc', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.mismatchDigest, 't-md', { id: 't-md', decisionId: 'dec-md', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.toctouEnded, 't-te', { id: 't-te', decisionId: 'dec-te', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.toctouCancelling, 't-tc', { id: 't-tc', decisionId: 'dec-tc', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.toctou503, 't-t5', { id: 't-t5', decisionId: 'dec-t5', createdAt: at, updatedAt: at, inputs: [], undelivered: [], assignments: baseAssign() });
  seedWork(refs.review, 't-rev', { id: 't-rev', decisionId: 'dec-v', createdAt: at, updatedAt: at, inputs: [], undelivered: [],
    assignments: [{ id: 'a1', state: 'ended', startedAt: at, endedAt: at, report: { at, state: 'ready', summary: '已完成待确认' } }] });

  const specs = [
    { id: 'm-orphan', title: '完成孤儿', status: 'done', workRef: refs.orphan },
    { id: 'm-den', title: '拒绝停单', status: 'active', workRef: refs.denied },
    { id: 'm-cnf', title: '冲突停单', status: 'active', workRef: refs.conflict },
    { id: 'm-ign', title: '忽略停单', status: 'active', workRef: refs.ignored },
    { id: 'm-tx', title: '传输拒单', status: 'active', workRef: refs.transport },
    { id: 'm-app', title: '已应用未结束', status: 'active', workRef: refs.applied },
    { id: 'm-can', title: '正在撤单', status: 'active', workRef: refs.cancelling },
    { id: 'm-unr', title: '未核对行', status: 'active', workRef: refs.unresolved },
    { id: 'm-mc', title: '回执编号不匹配', status: 'active', workRef: refs.mismatchCmd },
    { id: 'm-md', title: '摘要不匹配', status: 'active', workRef: refs.mismatchDigest },
    { id: 'm-te', title: '竞态已结束', status: 'active', workRef: refs.toctouEnded },
    { id: 'm-tc', title: '竞态撤销中', status: 'active', workRef: refs.toctouCancelling },
    { id: 'm-t5', title: '竞态短暂离线', status: 'active', workRef: refs.toctou503 },
    { id: 'm-rev', title: '验收待确认', status: 'attention', actionType: 'accept', workRef: refs.review },
  ];
  for (const s of specs) {
    await mutateMatter(store, { id: s.id, title: s.title, action: 'create', revision: store.setting('projects-matters').revision });
    const rev = store.setting('projects-matters');
    Object.assign(rev.value.matters.find(m => m.id === s.id), {
      conversationId: binding.conversationId, status: s.status, workRefs: [s.workRef],
      ...(s.actionType ? { actionType: s.actionType } : {}),
      ...(s.status !== 'done' ? { activeWorkRef: s.workRef } : {}),
    });
    store.save('projects-matters', rev.revision, rev.value);
  }

  const origResolve = bridge.resolveMatterSubmission.bind(bridge);
  bridge.resolveMatterSubmission = (cmd, opts) => allowReadOnlyResolve ? origResolve(cmd, opts) : undefined;
  const runtime = {
    store,
    allowed: () => true,
    gateway: { service: () => bridge },
    externalOperationLedger: new ExternalOperationLedger(store.db),
    projectsMatters: () => readProjectsMattersView(store),
  };
  const ghostTasks = {
    list: () => ({
      items: [{ workRef: refs.orphan, conversationId: binding.conversationId, ticketId: 't-orphan', title: '完成孤儿', status: 'blocked' }],
      nextCursor: null,
    }),
  };

  const outboxRow = reqId => {
    const row = store.db.prepare('SELECT * FROM work_control_outbox WHERE request_id=?').get(reqId);
    return { ...row, resultObj: row?.result ? JSON.parse(row.result) : null };
  };
  const revNum = () => store.setting('projects-matters').revision;

  await scanGhostMatterWorks(runtime, ghostTasks);
  const wOrphan = await controlMatter(runtime, { action: 'cancel', matterId: 'm-orphan', revision: revNum(),
    workRef: refs.orphan, ghostWork: true, requestId: 'req-orphan-1' });
  const wDen = await controlMatter(runtime, { action: 'cancel', matterId: 'm-den', revision: revNum(), requestId: 'req-den-1' });
  const wCnf = await controlMatter(runtime, { action: 'cancel', matterId: 'm-cnf', revision: revNum(), requestId: 'req-cnf-1' });
  const wIgn = await controlMatter(runtime, { action: 'cancel', matterId: 'm-ign', revision: revNum(), requestId: 'req-ign-1' });
  const wTx = await controlMatter(runtime, { action: 'cancel', matterId: 'm-tx', revision: revNum(), requestId: 'req-tx-1' });
  const wApp = await controlMatter(runtime, { action: 'cancel', matterId: 'm-app', revision: revNum(), requestId: 'req-app-1' });
  const wCan = await controlMatter(runtime, { action: 'cancel', matterId: 'm-can', revision: revNum(), requestId: 'req-can-1' });
  const wUnr = await controlMatter(runtime, { action: 'cancel', matterId: 'm-unr', revision: revNum(), requestId: 'req-unr-1' });
  const wMc = await controlMatter(runtime, { action: 'cancel', matterId: 'm-mc', revision: revNum(), requestId: 'req-mc-1' });
  const wMd = await controlMatter(runtime, { action: 'cancel', matterId: 'm-md', revision: revNum(), requestId: 'req-md-1' });
  const wTe = await controlMatter(runtime, { action: 'cancel', matterId: 'm-te', revision: revNum(), requestId: 'req-te-1' });
  const wTc = await controlMatter(runtime, { action: 'cancel', matterId: 'm-tc', revision: revNum(), requestId: 'req-tc-1' });
  const wT5 = await controlMatter(runtime, { action: 'cancel', matterId: 'm-t5', revision: revNum(), requestId: 'req-t5-1' });
  const wRev = await controlMatter(runtime, { action: 'review', matterId: 'm-rev', revision: revNum(), decision: 'accept_done', requestId: 'req-rev-1' });
  for (const w of [wOrphan, wDen, wCnf, wIgn, wTx, wApp, wCan, wUnr, wMc, wMd, wTe, wTc, wT5, wRev])
    assert.equal(w.state, 'waiting');

  await scanGhostMatterWorks(runtime, ghostTasks);
  assert.deepEqual(matterControlView(runtime, await readProjectsMattersView(store)).ghostWorks, []);

  // While consumption is still undefined, recovery preserves waiting without failing.
  await recoverMatterControls(runtime);
  assert.equal(outboxRow('req-orphan-1').state, 'waiting');

  // Settle/reject receipts on the GatewayLedger using real ConsumptionOutcome values.
  const cmdIdOf = reqId => JSON.parse(outboxRow(reqId).payload).receipt.commandId;
  const settleCmd = (reqId, outcome, extra = {}) => {
    const cmdId = cmdIdOf(reqId);
    const rec = ledger.command(cmdId);
    ledger.settle(cmdId, { commandId: cmdId, payloadHash: rec.command.hash, triggerId: rec.command.triggerId, outcome, at, ...extra });
  };
  settleCmd('req-orphan-1', 'unavailable', { reason: 'Assessment timed out' });
  settleCmd('req-den-1', 'denied', { reason: 'Denied' });
  settleCmd('req-cnf-1', 'conflict', { reason: 'Conflict' });
  settleCmd('req-ign-1', 'ignored', { reason: 'Ignored' });
  const txCmdId = cmdIdOf('req-tx-1');
  ledger.reject(txCmdId, 'Transport refused', { id: 'ev-tx', semanticKey: 'ev-tx', workRef: refs.transport,
    conversationId: binding.conversationId, kind: 'failure', text: 'failed', at, actionable: true });
  settleCmd('req-app-1', 'applied', { ticketId: 't-app' });
  settleCmd('req-can-1', 'unavailable', { reason: 'Assessment timed out' });
  tickets.get('t-can').cancellation = { at, by: 'human', reason: 'stop' };
  settleCmd('req-unr-1', 'unavailable', { reason: 'Assessment timed out' });
  bridge.db.prepare('DELETE FROM operations WHERE message_id=?').run('matter-control:req-unr-1');
  settleCmd('req-mc-1', 'unavailable', { reason: 'Assessment timed out' });
  const mcPayload = JSON.parse(outboxRow('req-mc-1').payload);
  mcPayload.receipt.commandId = 'wrong-command-id';
  store.db.prepare('UPDATE work_control_outbox SET payload=? WHERE request_id=?').run(JSON.stringify(mcPayload), 'req-mc-1');
  settleCmd('req-md-1', 'unavailable', { reason: 'Assessment timed out' });
  const mdPayload = JSON.parse(outboxRow('req-md-1').payload);
  mdPayload.sent.quoteDigest = '0'.repeat(64);
  store.db.prepare('UPDATE work_control_outbox SET payload=? WHERE request_id=?').run(JSON.stringify(mdPayload), 'req-md-1');
  settleCmd('req-te-1', 'ignored', { reason: 'targetEnded' });
  settleCmd('req-tc-1', 'unavailable', { reason: 'Assessment timed out' });
  settleCmd('req-t5-1', 'unavailable', { reason: 'Assessment timed out' });
  settleCmd('req-rev-1', 'unavailable', { reason: 'Assessment timed out' });

  // Bump projects-matters revision independently before recovery to confirm plain revision increments do not block settlement.
  await mutateMatter(store, { id: 'm-unrelated', title: '无关事项更新', action: 'create', revision: revNum() });

  // When readOnly resolve returns undefined (transient unavailability), stopWork stays waiting.
  allowReadOnlyResolve = false;
  await recoverMatterControls(runtime);
  assert.equal(outboxRow('req-den-1').state, 'waiting');
  allowReadOnlyResolve = true;

  // Simulate TOCTOU transitions occurring between initial inspect() and settleRejectedReceipt's re-inspect().
  const queryCounts = new Map();
  beforeQuery = async input => {
    if (input.operation !== 'get') return;
    const count = (queryCounts.get(input.workRef) ?? 0) + 1;
    queryCounts.set(input.workRef, count);
    if (input.workRef === refs.toctouEnded && count === 2) {
      tickets.get('t-te').ended = { at, outcome: 'stopped', by: 'human' };
    } else if (input.workRef === refs.toctouCancelling && count === 2) {
      tickets.get('t-tc').cancellation = { at, by: 'human', reason: 'stop' };
    } else if (input.workRef === refs.toctou503 && count === 2) {
      throw new Error('transient outage');
    }
  };

  workAvailabilityCalls = 0;
  assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 0 });
  beforeQuery = undefined;
  assert.equal(workAvailabilityCalls, 0);
  assert.equal(bridge.db.prepare('SELECT count(*) n FROM retired_matter_controls').get().n, 0);

  assert.deepEqual(outboxRow('req-orphan-1').resultObj, {
    state: 'failed', submitted: true, reason: '团队未能完成这次停止请求，原工作仍未结束，请刷新后重试。',
  });
  for (const id of ['req-den-1', 'req-cnf-1', 'req-ign-1', 'req-tx-1']) assert.equal(outboxRow(id).state, 'failed');
  assert.deepEqual(outboxRow('req-rev-1').resultObj, {
    state: 'failed', submitted: true, reason: '团队未能接受这次操作，原工作仍未结束，请刷新后核对。',
  });

  // TOCTOU race outcomes: ended finishes done; cancelling & 503 remain waiting (never failed or corrupted to pending).
  assert.equal(outboxRow('req-te-1').state, 'done');
  assert.equal(getMatterById(store, 'm-te').matter.status, 'cancelled');
  assert.equal(outboxRow('req-tc-1').state, 'waiting');
  assert.equal(outboxRow('req-t5-1').state, 'waiting');

  // Non-terminal/applied/cancelling/unresolved/parity-mismatch commands stay waiting.
  for (const id of ['req-app-1', 'req-can-1', 'req-unr-1', 'req-mc-1', 'req-md-1']) assert.equal(outboxRow(id).state, 'waiting');

  // Matter statuses are preserved, orphan work reappears in ghostWorks, and retries succeed without 409.
  assert.equal(getMatterById(store, 'm-orphan').matter.status, 'done');
  for (const id of ['m-den', 'm-cnf', 'm-ign', 'm-tx']) assert.equal(getMatterById(store, id).matter.status, 'active');
  assert.equal(getMatterById(store, 'm-rev').matter.status, 'attention');
  await scanGhostMatterWorks(runtime, ghostTasks);
  assert.deepEqual(matterControlView(runtime, await readProjectsMattersView(store)).ghostWorks.map(g => g.workRef), [refs.orphan]);

  const retryOrphan = await controlMatter(runtime, { action: 'cancel', matterId: 'm-orphan', revision: revNum(),
    workRef: refs.orphan, ghostWork: true, requestId: 'req-orphan-2' });
  assert.equal(retryOrphan.state, 'waiting');
  const retryActive = await controlMatter(runtime, { action: 'cancel', matterId: 'm-den', revision: revNum(), requestId: 'req-den-2' });
  assert.equal(retryActive.state, 'waiting');
  const retryReview = await controlMatter(runtime, { action: 'review', matterId: 'm-rev', revision: revNum(), decision: 'accept_done', requestId: 'req-rev-2' });
  assert.equal(retryReview.state, 'waiting');

  tickets.get('t-orphan').ended = { at, outcome: 'stopped', by: 'human' };
  tickets.get('t-den').ended = { at, outcome: 'stopped', by: 'human' };
  tickets.get('t-rev').ended = { at, outcome: 'completed', by: 'human' };
  await recoverMatterControls(runtime);
  assert.equal(outboxRow('req-orphan-2').state, 'done');
  assert.equal(outboxRow('req-den-2').state, 'done');
  assert.equal(outboxRow('req-rev-2').state, 'done');
  assert.equal(getMatterById(store, 'm-orphan').matter.status, 'done');
  assert.equal(getMatterById(store, 'm-den').matter.status, 'cancelled');
  assert.equal(getMatterById(store, 'm-rev').matter.status, 'done');
});
