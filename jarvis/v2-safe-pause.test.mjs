import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from './store.mjs';
import { mutateMatter, getMatterById } from './projects-matters.mjs';
import { ExternalOperationLedger, RepoRegistry } from './workspace-hub/repo-registry.mjs';
import { describeRemoteObservation } from './workspace-hub/host-repo-broker.mjs';
import { HostRepoBroker } from './process-runtime/host-repo-broker.mjs';
import { LaunchLock, StopFences } from './process-runtime/operation-changes.mjs';
import { OperationPermits } from './process-runtime/operation-permits.mjs';
import { registerMatterControl, controlMatter, matterControlView, recoverMatterControls } from './dsh/matter-control.mjs';
import { JarvisRuntime } from './dsh/runtime.mjs';
import { OrganizationGateway } from './dsh/organization-gateway.mjs';
import { commandId, GatewayLedger } from '../lib/jarvis-gateway.js';

const workRef = 'JW-work', ticketId = 'ticket-a', assignmentId = 'job-a';
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sj-matter-'));
  const store = new Store(join(dir, 'daily.sqlite'));
  const binding = store.initializeSessionBinding();
  await mutateMatter(store, { action: 'create', revision: 0, title: '更新页面', id: 'page' });
  const { value } = store.setting('projects-matters');
  Object.assign(value.matters[0], { workRefs: [workRef], activeWorkRef: workRef, conversationId: binding.conversationId });
  store.save('projects-matters', 1, value);
  const calls = [], submissions = [];
  const info = { status: 'running', canSubmit: true, workRef, targetToken: 'token' };
  const service = { work: () => binding, query: () => info, submit(raw, origin) {
    calls.push(raw.operation);
    submissions.push({ raw, origin });
    if (raw.operation === 'stop') info.status = 'stopped';
    return { workRef, commandId: 'cmd', status: 'queued',
      ...(raw.operation === 'new' && { workRef: 'JW-next', predecessorWorkRef: workRef }) };
  } };
  const native = { bindings: new Map([['worker', { id: 'worker', assignmentId, role: 'worker', policy: { ticketId },
    agent: { status: 'running', cancel(reason, options) {
      assert.deepEqual([reason.kind, options.keepInbox], ['user', true]);
      calls.push('cancel'); this.status = 'idle';
    }, whenIdle: async () => {} } }]]), drainBackground: async () => calls.push('drain') };
  const manager = { launchLock: new LaunchLock(dir), operationStops: new StopFences(dir),
    instances: new Map([['root', { native }]]) };
  manager.operationPermits = new OperationPermits(manager);
  const revoke = manager.operationPermits.revoke.bind(manager.operationPermits);
  t.mock.method(manager.operationPermits, 'revoke', (...args) => { calls.push('revoke'); revoke(...args); });
  const tasks = { detail: () => ({ item: { workRef, ticketId, assignment: { id: assignmentId }, owner: { instanceId: 'root' },
    conversationId: binding.conversationId } }) };
  const runtime = { store, gateway: { service: () => service }, allowed: () => true,
    config: { systemManagement: { externalObservers: {} } }, externalOperationLedger: new ExternalOperationLedger(store.db) };
  const ledger = runtime.externalOperationLedger;
  const active = ledger.getActiveSubmittedOperations.bind(ledger);
  t.mock.method(ledger, 'getActiveSubmittedOperations', input => { calls.push('read'); return active(input); });
  registerMatterControl(runtime, { system: { manager }, tasks });
  function submit(kind) {
    const op = ledger.prepareOperation({ kind, workRef, orgId: 'root', repoId: 'source', assignmentId, runId: 'local',
      ...(kind === 'prod_deploy' && { environment: 'production' }),
      targetRef: '42', executionEpoch: 1, authorityRevision: 2, idempotencyKey: 'op-' + kind,
      expectedBefore: { version: 'old' }, expectedAfter: { version: 'new' } });
    return ledger.markSubmitted(op.operationId);
  }
  let sequence = 0;
  const act = (action, fields = {}) => controlMatter(runtime, { requestId: 'request-' + (++sequence),
    action, workRef, matterId: 'page', revision: runtime.store.setting('projects-matters').revision, ...fields });
  t.after(() => { manager.launchLock.close(); runtime.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, runtime, info, manager, act, submit, calls, submissions, ledger, read: () => getMatterById(runtime.store, 'page').matter };
}

function enqueuePause(store, matter, previous = {}, progress = {}) {
  const { conversationId, generation, dshSessionId: sessionId } = store.sessionBinding();
  const input = { requestId: 'queued-pause', action: 'pause', matterId: 'page', revision: 2, workRef };
  store.enqueueMatterControl({ ...input, payload: { input, binding: { conversationId, generation, sessionId, ...previous },
    workRef, createdAt: matter.createdAt, epoch: Date.now(), at: new Date().toISOString(), ...progress } });
  return input;
}

test('a crash before the first fence retires an obsolete pause without changing the new revision', async t => {
  const { dir, runtime, act, calls, read } = await fixture(t);
  const { store } = runtime;
  const input = enqueuePause(store, read());
  await mutateMatter(store, { action: 'create', revision: 2, id: 'other', title: '另一个事项' });
  store.close();
  runtime.store = new Store(join(dir, 'daily.sqlite'));
  runtime.externalOperationLedger = new ExternalOperationLedger(runtime.store.db);
  for (let i = 0; i < 2; i++) assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 0 });
  const row = runtime.store.db.prepare('SELECT * FROM work_control_outbox WHERE request_id=?').get(input.requestId);
  assert.equal(row.state, 'failed');
  assert.equal(JSON.parse(row.result).submitted, false);
  assert.match(JSON.parse(row.result).reason, /未提交.*刷新/);
  assert.equal(runtime.store.setting('projects-matters').revision, 3);
  assert.equal(read().status, 'active');
  assert.deepEqual(calls, []);
  assert.equal((await act('pause')).state, 'paused');
});

test('a completed session switch retires an unsent pause across restart without a project revision change', async t => {
  const { dir, runtime, act, calls, read } = await fixture(t);
  const { store } = runtime;
  const input = enqueuePause(store, read());
  const row = () => runtime.store.db.prepare('SELECT state,result FROM work_control_outbox WHERE request_id=?').get(input.requestId);
  const { id } = store.beginSessionSwitch();
  store.switchPhase(id, 'new-session-ready');
  store.commitSessionBinding(id);
  assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 1 });
  assert.equal(row().state, 'pending');
  store.clearSessionProjection(id);
  store.completeSessionSwitch(id);
  store.close();
  runtime.store = new Store(join(dir, 'daily.sqlite'));
  runtime.externalOperationLedger = new ExternalOperationLedger(runtime.store.db);
  for (let i = 0; i < 2; i++) assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 0 });
  assert.equal(row().state, 'failed');
  assert.equal(JSON.parse(row().result).submitted, false);
  assert.match(JSON.parse(row().result).reason, /对话已切换.*未提交.*刷新/);
  assert.equal(runtime.store.setting('projects-matters').revision, input.revision);
  assert.equal(read().status, 'active');
  assert.deepEqual(calls, []);
  assert.equal((await act('pause')).state, 'paused');
});

for (const key of ['conversationId', 'sessionId', 'generation', 'dshSessionId']) {
  test('a queued pause cannot outlive a change to just its ' + key, async t => {
    const { runtime, act, calls, read } = await fixture(t);
    const previous = key === 'dshSessionId' ? { sessionId: undefined, dshSessionId: 'previous' }
      : { [key]: key === 'generation' ? 99 : 'previous' };
    const input = enqueuePause(runtime.store, read(), previous);
    assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 0 });
    const row = runtime.store.db.prepare('SELECT state,result FROM work_control_outbox WHERE request_id=?').get(input.requestId);
    assert.equal(row.state, 'failed');
    assert.equal(JSON.parse(row.result).submitted, false);
    assert.deepEqual(calls, []);
    assert.equal((await act('pause')).state, 'paused');
  });
}

for (const progress of [{ sent: { operation: 'stop' } }, { receipt: { commandId: 'cmd' } }, { fences: [{ ticketId }] }]) {
  test('a switch cannot retire a queued command with ' + Object.keys(progress)[0] + ' as unsent', async t => {
    const { runtime, calls, read } = await fixture(t);
    const input = enqueuePause(runtime.store, read(), { sessionId: 'previous' }, progress);
    assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 1 });
    const row = runtime.store.db.prepare('SELECT state,result FROM work_control_outbox WHERE request_id=?').get(input.requestId);
    assert.equal(row.state, 'pending');
    assert.equal(row.result, null);
    assert.deepEqual(calls, []);
  });
}

test('a local crash before registration is retired against the original gateway ledger, preserving the pause', async t => {
  const { dir, runtime, read, act, manager } = await fixture(t);
  await act('pause');
  const service = runtime.gateway.service();
  service.identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(dir, 'local.sqlite'), service.identity);
  let attempts = 0;
  try {
    service.ledger = ledger;
    service.submit = () => { attempts++; throw new Error('interrupted before enqueue'); };
    await assert.rejects(act('resume'), { status: 503 });
    for (let i = 0; i < 2; i++) assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 0 });
    const row = runtime.store.db.prepare("SELECT * FROM work_control_outbox WHERE action='resume'").get();
    assert.equal(row.state, 'failed');
    assert.equal(JSON.parse(row.result).submitted, false);
    assert.equal(read().status, 'paused');
    assert.equal(attempts, 1);
    assert.throws(() => manager.operationStops.check('root', ticketId));
  } finally { ledger.close(); }
});

for (const phase of ['before-registration', 'stop-before-registration', 'before-enqueue', 'after-enqueue']) {
  test('recovery checks the original organization gateway without a second submit, ' + phase, async t => {
    const { dir, manager, runtime, info, read, act } = await fixture(t);
    const action = phase === 'stop-before-registration' ? 'cancel' : 'resume';
    const before = phase.endsWith('before-registration');
    const committed = phase === 'after-enqueue';
    if (action === 'resume') await act('pause');
    if (committed) Object.assign(info, { status: 'stopped', canSubmit: false });
    const identity = { deploymentId: 'root', principalId: 'local-user' };
    const ledger = new GatewayLedger(join(dir, 'jarvis-gateway.sqlite'), identity);
    const open = () => new OrganizationGateway({ manager, dataFile: join(dir, 'bridge.sqlite'),
      binding: () => runtime.store.sessionBinding(), legacy: () => undefined });
    let bridge = open(), attempts = 0, request, barriers = 0;
    try {
      manager.instances.get('root').config = { stateDir: dir };
      bridge.rememberWork(workRef, 'root', runtime.store.sessionBinding().conversationId);
      runtime.gateway.service = () => bridge;
      manager.gateway = async (instanceId, frame) => {
        assert.equal(instanceId, 'root');
        if (frame.operation === 'query') return { ...info };
        if (frame.operation === 'workAvailability') {
          barriers++;
          if (barriers === 1) throw new Error('owner temporarily unavailable');
          return [{ workRef, canSubmit: true }];
        }
        assert.equal(frame.operation, 'submit');
        attempts++;
        const { input, origin } = frame;
        request = [input, origin];
        if (committed) {
          const id = commandId(identity, origin);
          assert.equal(input.operation, 'new');
          ledger.enqueue({ id, hash: id, identity, triggerId: 'jarvis:' + id, threadId: id, origin,
            operation: 'new', workRef: 'JW-successor', predecessorWorkRef: workRef, references: [],
            quote: input.request.quote, summary: input.request.summary, receivedAt: origin.at });
        }
        throw new Error('interrupted IPC');
      };
      if (before) bridge.submit = (...args) => { request = args; throw new Error('interrupted before registration'); };
      await assert.rejects(act(action), { status: before ? 503 : 409 });
      const row = () => runtime.store.db.prepare('SELECT * FROM work_control_outbox WHERE action=?').get(action);
      assert.equal(row().state, 'pending');
      assert.ok(JSON.parse(row().payload).sent);
      assert.equal(row().payload.includes('targetToken'), false);
      await bridge.close();
      runtime.store.close();
      runtime.store = new Store(join(dir, 'daily.sqlite'));
      runtime.externalOperationLedger = new ExternalOperationLedger(runtime.store.db);
      bridge = open();
      if (phase === 'before-enqueue') {
        // An offline empty ledger does not prove that an earlier IPC request
        // cannot still land. A later owner read can establish that ordering.
        assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 1 });
        assert.equal(row().state, 'pending');
        assert.equal(attempts, 1);
        const command = JSON.parse(row().payload);
        assert.deepEqual(await bridge.resolveMatterSubmission(command), { status: 'not_submitted' });
        await bridge.close();
        bridge = open();
      }
      for (let i = 0; i < 2; i++) assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 0 });
      assert.equal(row().state, committed ? 'done' : 'failed');
      assert.equal(JSON.parse(row().result).submitted, committed);
      assert.equal(read().status, committed || action === 'cancel' ? 'active' : 'paused');
      assert.equal(barriers, phase === 'before-enqueue' ? 2 : 0);
      if (committed) {
        assert.equal(read().activeWorkRef, 'JW-successor');
        assert.equal(bridge.work('JW-successor').owner, 'root');
        assert.equal(bridge.db.prepare('SELECT predecessor_work_ref FROM predecessors WHERE work_ref=?')
          .get('JW-successor').predecessor_work_ref, workRef);
        manager.operationStops.check('root', ticketId);
      } else {
        assert.match(JSON.parse(row().result).reason, /没有收到.*重新确认/);
        assert.equal((await bridge.submit(...request)).status, 'conflict');
        if (action === 'resume') assert.throws(() => manager.operationStops.check('root', ticketId));
      }
      assert.equal(attempts, before ? 0 : 1);
    } finally {
      await bridge.close();
      ledger.close();
    }
  });
}

test('safe pause fences before a second read, waits for a real submitted merge, recovers and resumes the same work', async t => {
  const { runtime, manager, act, submit, calls, ledger, read } = await fixture(t);
  const merge = submit('gh_pr_merge');
  assert.equal((await act('pause')).state, 'waiting');
  assert.deepEqual(calls, ['read', 'revoke', 'read']);
  assert.throws(() => manager.operationStops.check('root', ticketId));
  manager.operationStops.check('root', 'other');
  assert.equal(read().status, 'active');
  ledger.clearSending(merge.operationId);
  await ledger.reconcileOperation(merge.operationId, row => row.expectedAfter);
  await recoverMatterControls(runtime);
  assert.equal(read().status, 'paused');
  assert.deepEqual(calls.slice(-2), ['cancel', 'drain']);
  await act('resume');
  manager.operationStops.check('root', ticketId);
  assert.equal(read().activeWorkRef, workRef);
  assert.equal(calls.at(-1), 'append');
});

for (const applied of [true, false]) test('force requires confirmation, checks remote state before resume, applied=' + applied, async t => {
  const { runtime, manager, act, submit, ledger, read, submissions } = await fixture(t);
  const merge = submit('gh_pr_merge');
  await assert.rejects(act('pause', { mode: 'force' }), { status: 409 });
  manager.operationStops.check('root', ticketId);
  assert.equal((await act('pause', { mode: 'force', confirmedForce: true })).state, 'paused_unknown');
  assert.equal(ledger.getOperation(merge.operationId).state, 'unknown');
  assert.match(read().shortSub, /外部结果待核实/);
  await assert.rejects(act('resume'), { status: 409 });
  ledger.clearSending(merge.operationId);
  await assert.rejects(act('resume'), { status: 409 });
  assert.equal(submissions.length, 0);
  assert.throws(() => manager.operationStops.check('root', ticketId));
  runtime.config.systemManagement.externalObservers.inspectPull = row =>
    ({ status: 'unknown_external', snapshot: row.expectedAfter });
  await assert.rejects(act('resume'), { status: 409 });
  assert.equal(ledger.getOperation(merge.operationId).result.status, 'unknown_external');
  runtime.config.systemManagement.externalObservers.inspectPull = row => applied ? row.expectedAfter : row.expectedBefore;
  await act('resume');
  assert.equal(ledger.getOperation(merge.operationId).state, applied ? 'observed' : 'not_applied');
  assert.deepEqual(submissions.map(item => item.raw.operation), ['append']);
});

test('a cancelled deployment is never declared withdrawn and no request is repeated during reconciliation', async t => {
  const { act, runtime, submit, ledger, submissions, read } = await fixture(t);
  const op = submit('prod_deploy');
  assert.equal((await act('cancel')).state, 'waiting');
  assert.equal(ledger.getOperation(op.operationId).state, 'unknown');
  assert.equal(read().status, 'active');
  ledger.clearSending(op.operationId);
  runtime.config.systemManagement.externalObservers.inspectProductionDeployment = row =>
    ({ operationId: row.operationId, snapshot: row.expectedAfter });
  await recoverMatterControls(runtime);
  assert.equal(ledger.getOperation(op.operationId).state, 'observed');
  assert.equal(read().status, 'cancelled');
  assert.equal(submissions.length, 1);
});

test('local interrupt verifies the checkpoint and released mount before pause, terminal resume records lineage', async t => {
  const { runtime, manager, act, info, calls, read, submissions } = await fixture(t);
  const { db } = runtime.store;
  runtime.workspaceHub = { db };
  db.exec(`CREATE TABLE ticket_workspaces(workRef,instanceId,ticketId,ticketDir,mountId,checkpoint);
    INSERT INTO ticket_workspaces VALUES ('JW-work','root','ticket-a','/workspace','attached',NULL)`);
  manager.workspaceAllocator = { releaseTicketWorkspace(input) {
    assert.equal(input.assignmentId, assignmentId);
    assert.deepEqual(calls.slice(-2), ['cancel', 'drain']);
    const checkpoints = [{ wipRef: 'refs/sj/wip/' + workRef + '/' + input.saveWipEpoch, wipCommitSha: 'a'.repeat(40) }];
    db.prepare('UPDATE ticket_workspaces SET mountId=NULL,checkpoint=?').run(JSON.stringify(checkpoints));
    return { managed: true, checkpoints };
  } };
  const start = performance.now();
  await act('pause');
  assert.ok(performance.now() - start < 5000);
  Object.assign(info, { status: 'stopped', canSubmit: false });
  await act('resume');
  assert.equal(submissions[0].origin.selectedWorkRef, workRef);
  assert.equal(read().activeWorkRef, 'JW-next');
  assert.deepEqual(read().workRefs, [workRef, 'JW-next']);
  assert.equal(db.prepare('SELECT predecessor_work_ref FROM work_lineage WHERE work_ref=?').get('JW-next').predecessor_work_ref, workRef);
});

test('waiting safe pause can escalate once, preserving its original stop fence across restart', async t => {
  const { act, dir, runtime, manager, submit, read } = await fixture(t);
  const op = submit('git_push');
  await act('pause');
  runtime.store.close();
  runtime.store = new Store(join(dir, 'daily.sqlite'));
  manager.operationStops = new StopFences(dir);
  runtime.externalOperationLedger = new ExternalOperationLedger(runtime.store.db);
  assert.throws(() => manager.operationStops.check('root', ticketId));
  await act('pause', { mode: 'force', confirmedForce: true });
  assert.equal(read().status, 'paused');
  runtime.externalOperationLedger.clearSending(op.operationId);
  runtime.repoBrokerForRecovery = () => ({ reconcilePendingOperations: () =>
    runtime.externalOperationLedger.reconcileOperation(op.operationId, row => row.expectedAfter) });
  await act('resume');
  manager.operationStops.check('root', ticketId);
});

test('a rejected resume never clears the epoch or stop fence and a subsequent accepted resume clears both', async t => {
  const { act, manager, runtime, read } = await fixture(t);
  const service = runtime.gateway.service();
  const submit = service.submit;
  const scope = { instanceId: 'root', ticketId };
  await act('pause');
  const paused = manager.launchLock.revisions(scope);
  runtime.gateway.submissionDenied = () => ({ reason: '暂时不可提交。' });
  await assert.rejects(act('resume'), { status: 409 });
  delete runtime.gateway.submissionDenied;
  service.submit = () => ({ status: 'denied' });
  await assert.rejects(act('resume'), { status: 409 });
  assert.equal(read().status, 'paused');
  assert.throws(() => manager.operationStops.check('root', ticketId));
  assert.equal(paused.notPausedOrStopped, false);
  assert.deepEqual(manager.launchLock.revisions(scope), paused);
  service.submit = submit;
  await act('resume');
  manager.operationStops.check('root', ticketId);
  assert.ok(manager.launchLock.revisions(scope).notPausedOrStopped);
});

test('waiting chat pause survives the original turn finishing and a restart of the daily store', async t => {
  const { runtime, submit, ledger, read, dir, manager } = await fixture(t);
  const merge = submit('gh_pr_merge');
  const binding = runtime.store.sessionBinding();
  const turn = { ...binding, id: 'human', user: '等这步完成就暂停', source: 'user', status: 'streaming', selectedWorkRef: workRef };
  runtime.store.addTurn(turn);
  const checkAccess = () => ({ source: 'user', conversationId: binding.conversationId, userMessageId: turn.id, text: turn.user });
  const result = await controlMatter(runtime, { requestId: 'pause-chat', action: 'pause', matterId: 'page', revision: 2 }, { checkAccess });
  assert.equal(result.state, 'waiting');
  runtime.store.updateTurn({ ...turn, status: 'complete' });
  ledger.clearSending(merge.operationId);
  await ledger.reconcileOperation(merge.operationId, row => row.expectedAfter);
  runtime.store.close();
  runtime.store = new Store(join(dir, 'daily.sqlite'));
  runtime.externalOperationLedger = new ExternalOperationLedger(runtime.store.db);
  manager.operationStops = new StopFences(dir);
  assert.deepEqual(await recoverMatterControls(runtime), { unresolved: 0 });
  assert.equal(read().status, 'paused');
  assert.throws(() => manager.operationStops.check('root', ticketId));
});

test('missing required originals stop a resume without releasing saved work', async t => {
  const { act, runtime, manager, submissions } = await fixture(t);
  await act('pause');
  runtime.store.addTurn({ ...runtime.store.sessionBinding(), id: 'asset', source: 'user', status: 'streaming',
    contextTagIds: ['matter:page'], user: '必须复用原来的首页。', createdAt: new Date().toISOString() });
  assert.ok(runtime.store.constraintsForMatter('page').length);
  await assert.rejects(act('resume'), { status: 409 });
  assert.throws(() => manager.operationStops.check('root', ticketId));
  assert.equal(submissions.length, 0);
});

const targetSha = 'a'.repeat(40), baseSha = 'b'.repeat(40), mergedSha = 'c'.repeat(40);
const repoPath = '/repos/studio/app';
const pullPath = repoPath + '/pulls/42';
const deploymentsPath = repoPath + '/deployments?environment=production&per_page=1';
const statusesPath = repoPath + '/deployments/777/statuses?per_page=1';

// Exercise the actual host registry, credential resolver, HTTP reader and
// durable ledger. Replace only the keychain and network boundaries.
async function interruptedRemote(t, kinds, facts = {}, action = 'pause') {
  const f = await fixture(t);
  const registry = new RepoRegistry(f.runtime.store.db);
  const credentialId = 'review';
  registry.upsertCredentialProfile({ id: credentialId, label: '项目账号', kind: 'keychain-token',
    accountLogin: 'reviewer', verifiedPull: true });
  registry.upsertProjectRepository({ repoId: 'source', projectId: 'demo', alias: 'app', slug: 'studio/app', credentialId });
  const broker = new HostRepoBroker({ registry, ledger: f.ledger, orgId: 'root' });
  f.runtime.repoBrokerForRecovery = orgId => orgId === 'root' ? broker : undefined;
  const secret = 'test-keychain-value';
  const secretResolver = profile => profile.id === credentialId ? secret : undefined;
  f.runtime.config.workspaceHub = { secretResolver };
  const identity = { slug: 'studio/app', credentialId, accountId: 31, repositoryId: 42 };
  const merge = { ...identity, number: 42, headSha: targetSha, baseSha, base: 'main', headRef: 'feature' };
  const operationIds = [kinds].flat().map(kind => f.ledger.prepareOperation({ kind, workRef, orgId: 'root', repoId: 'source', assignmentId,
    runId: 'local', executionEpoch: 1, authorityRevision: 2, idempotencyKey: 'real-' + kind,
    ...kind === 'gh_pr_merge'
      ? { targetRef: '42', expectedBefore: { ...merge, applied: false }, expectedAfter: { ...merge, applied: true, ...facts } }
      : { targetRef: targetSha, environment: 'production', expectedBefore: { ...identity, version: baseSha },
        expectedAfter: { ...identity, deploymentId: 777, version: targetSha, ...facts } } }).operationId);
  const [operationId] = operationIds;
  const deployId = operationIds.find(id => f.ledger.getOperation(id).kind === 'prod_deploy');
  const repository = { id: 42, full_name: 'studio/app' };
  const replies = {
    '/user': { id: 31, login: 'reviewer' },
    [repoPath]: repository,
    [pullPath]: { number: 42, state: 'open', merged: false, merged_at: null,
      head: { ref: 'feature', sha: targetSha }, base: { ref: 'main', sha: baseSha, repo: repository } },
    [deploymentsPath]: [{ id: 777, production_environment: true, environment: 'production', sha: targetSha,
      payload: { operationId: deployId },
      statuses_url: 'https://invalid.invalid/do-not-follow' }],
    [statusesPath]: [{ id: 778, state: 'success', environment: 'production' }],
  };
  const paths = [], unsafe = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, search, origin } = new URL(url);
    const path = pathname + search;
    paths.push(path);
    if (origin !== 'https://api.github.com' || options.method !== 'GET' || options.redirect !== 'error' ||
        options.headers.Authorization !== 'Bearer ' + secret || options.body != null || !Object.hasOwn(replies, path))
      unsafe.push(path);
    const reply = replies[path];
    return typeof reply === 'function' ? reply() : Response.json(reply);
  });
  const operation = () => f.ledger.getOperation(operationId);
  for (const id of operationIds) f.ledger.markSubmitted(id);
  if (deployId) replies[deploymentsPath][0].created_at = new Date(f.ledger.getOperation(deployId).submittedAt).toISOString();
  const interrupted = await f.act(action, action === 'pause' ? { mode: 'force', confirmedForce: true } : {});
  f.ledger.clearSending(operationIds);
  t.after(() => assert.deepEqual(unsafe, []));
  return { ...f, registry, broker, secretResolver, secret, operation, operationId, operationIds, paths, replies, interrupted };
}

for (const attempted of [false, true]) {
  test('background reconciliation refreshes a forced pause without another click, prior resume=' + attempted, async t => {
    const f = await interruptedRemote(t, ['gh_pr_merge', 'prod_deploy']);
    const operations = () => f.operationIds.map(id => f.ledger.getOperation(id));
    const view = () => matterControlView(f.runtime, { matters: [f.read()] }).matters[0];
    const reconcile = () => f.ledger.reconcilePendingOperations({ workRef, broker: f.broker, secretResolver: f.secretResolver });
    assert.equal(f.interrupted.state, 'paused_unknown');
    assert.deepEqual(operations().map(op => op.result.status), ['unknown_external', 'unknown_external']);
    assert.match(view().shortSub, /外部结果待核实/);
    Object.assign(f.replies[pullPath], { state: 'closed', merged: true, merge_commit_sha: mergedSha });
    f.replies[statusesPath][0].state = 'pending';
    if (attempted) await assert.rejects(f.act('resume'), { status: 409, message: /外部结果待核实/ });
    else await reconcile();
    assert.deepEqual(operations().map(op => op.state), ['observed', 'unknown']);
    assert.doesNotMatch(view().control.reason, /可继续推进/);
    f.replies[statusesPath][0].state = 'success';
    await reconcile();
    const settled = operations(), reads = f.paths.length;
    assert.deepEqual(settled.map(op => op.state), ['observed', 'observed']);
    const paused = view();
    assert.equal(paused.status, 'paused');
    assert.equal(paused.control.state, 'paused');
    assert.equal(paused.control.status, '已暂停');
    assert.match(paused.shortSub, /已核实远端结果，可继续推进/);
    assert.equal(paused.shortSub, paused.control.reason);
    assert.doesNotMatch(paused.shortSub, /外部结果待核实|暂时不能继续/);
    for (const op of settled) assert.ok(paused.shortSub.includes(describeRemoteObservation(op)));
    assert.match(paused.shortSub, /合并请求 #42 已合并/);
    assert.match(paused.shortSub, new RegExp('线上版本为 ' + targetSha));
    assert.equal(f.paths.length, reads);
    assert.equal(f.submissions.length, 0);
    assert.throws(() => f.manager.operationStops.check('root', ticketId));
  });
}

test('a confirmed non-merge is visible but outstanding work and incomplete PR details still block continuation', async t => {
  const f = await interruptedRemote(t, 'gh_pr_merge');
  const view = () => matterControlView(f.runtime, { matters: [f.read()] }).matters[0];
  await f.ledger.reconcilePendingOperations({ workRef, broker: f.broker, secretResolver: f.secretResolver });
  assert.equal(f.operation().state, 'not_applied');
  assert.match(view().shortSub, /已核实远端结果，可继续推进。合并请求 #42 仍在等待合并/);
  const { operationId } = f.submit('gh_pr_create');
  assert.equal(view().control.state, 'paused_unknown');
  assert.doesNotMatch(view().control.reason, /可继续推进/);
  f.ledger.recordReportedPull(operationId, 43);
  f.ledger.recordPullExtrasFailure(operationId, { number: 43, status: 422, failedStep: 'labels', errorText: 'HTTP 422' });
  f.ledger.clearSending(operationId);
  assert.equal(view().control.state, 'paused_unknown');
  assert.match(view().control.reason, /合并请求已创建，但部分信息未保存/);
  assert.doesNotMatch(view().shortSub, /可继续推进/);
  await assert.rejects(f.act('resume'), { status: 409 });
  assert.equal(f.submissions.length, 0);
});

for (const status of ['merged', 'open', 'closed_unmerged']) {
  test('R-02 interrupted merge resumes from authenticated pull GETs only, remote state ' + status, async t => {
    const f = await interruptedRemote(t, 'gh_pr_merge');
    const pull = f.replies[pullPath];
    if (status !== 'open') pull.state = 'closed';
    if (status === 'merged') Object.assign(pull, { merged: true, merge_commit_sha: mergedSha });
    const result = await f.act('resume');
    assert.deepEqual(f.paths, ['/user', repoPath, pullPath]);
    assert.equal(f.operation().state, status === 'merged' ? 'observed' : 'not_applied');
    assert.equal(f.operation().result.status, status);
    assert.equal(f.operation().result.observedRevision, status === 'merged' ? mergedSha : baseSha);
    assert.match(result.reason, { merged: /已合并/, closed_unmerged: /已关闭，未合并/, open: /仍在等待合并/ }[status]);
    assert.deepEqual(f.submissions.map(item => item.raw.operation), ['append']);
    assert.equal(JSON.stringify([result, f.operation(), f.submissions]).includes(f.secret), false);
  });
}

test('R-02 auth failures, incomplete evidence and network errors keep the work fenced through generic recovery', async t => {
  const f = await interruptedRemote(t, 'gh_pr_merge');
  let probes = 0;
  const generic = () => f.broker.reconcilePendingOperations({ workRef,
    probeOperation: op => { probes++; return op.expectedAfter; } });
  await generic();
  assert.equal(probes, 0);
  assert.equal(f.operation().result.status, 'unknown_external');
  const original = f.replies[pullPath];
  for (const reply of [() => new Response(f.secret, { status: 401 }), () => { throw new Error(f.secret); },
    { ...original, merged: undefined }, { ...original, auto_merge: { merge_method: 'merge' } },
    { ...original, base: { ...original.base, repo: { id: 99 } } }]) {
    f.replies[pullPath] = reply;
    await assert.rejects(f.act('resume'), { status: 409, message: /合并结果待核实/ });
    assert.equal(f.operation().state, 'unknown');
    assert.equal(f.operation().result.status, 'unknown_external');
    assert.equal(JSON.stringify(f.operation()).includes(f.secret), false);
  }
  await generic();
  assert.equal(probes, 0);
  assert.equal(f.operation().state, 'unknown');
  assert.equal(f.read().status, 'paused');
  assert.throws(() => f.manager.operationStops.check('root', ticketId));
  assert.equal(f.submissions.length, 0);
});

test('R-02 an account change during a successful read invalidates its result', async t => {
  const f = await interruptedRemote(t, 'gh_pr_merge');
  const pull = f.replies[pullPath];
  f.replies[pullPath] = () => {
    f.registry.upsertCredentialProfile({ id: 'review', label: '更新后的项目账号', kind: 'keychain-token',
      accountLogin: 'new-login', verifiedPull: true });
    return Response.json({ ...pull, state: 'closed', merged: true, merge_commit_sha: mergedSha });
  };
  await assert.rejects(f.act('resume'), { status: 409, message: /合并结果待核实/ });
  assert.deepEqual(f.paths, ['/user', repoPath, pullPath]);
  assert.equal(f.operation().result.status, 'unknown_external');
  assert.equal(f.submissions.length, 0);
});

test('R-02 recovery rejects another login and a changed pull head, even if GitHub reports it merged', async t => {
  const f = await interruptedRemote(t, 'gh_pr_merge');
  const options = { broker: f.broker, secretResolver: f.secretResolver, orgId: 'root' };
  f.replies['/user'].id++;
  await f.ledger.reconcilePendingOperations(options);
  assert.deepEqual(f.paths, ['/user']);
  assert.equal(f.operation().result.status, 'unknown_external');
  f.replies['/user'].id--;
  Object.assign(f.replies[pullPath], { state: 'closed', merged: true, merge_commit_sha: mergedSha,
    head: { ref: 'feature', sha: baseSha } });
  await f.ledger.reconcilePendingOperations(options);
  assert.equal(f.operation().state, 'conflict');
  await assert.rejects(f.act('resume'), { status: 409 });
  assert.equal(f.submissions.length, 0);
});

test('R-02 startup isolates a failed merge probe from the same department’s other work and preserves later evidence', async t => {
  const f = await interruptedRemote(t, 'gh_pr_merge');
  const other = f.ledger.prepareOperation({ kind: 'git_push', workRef: 'JW-other', orgId: 'root', repoId: 'source',
    assignmentId: 'job-b', runId: 'other', executionEpoch: 1, authorityRevision: 2, idempotencyKey: 'other-job',
    targetRef: 'refs/heads/another', expectedBefore: { headSha: baseSha }, expectedAfter: { headSha: targetSha } });
  f.ledger.markSubmitted(other.operationId);
  f.ledger.clearSending(other.operationId);
  const selections = [], probes = [], warnings = [];
  Object.assign(f.runtime, { ctx: { logger: { warn: message => warnings.push(message) } }, writeFreezeReason: () => false,
    workspaceHub: { repositories: { registryFor(org) { selections.push(org); return f.registry; } } } });
  const broker = new HostRepoBroker({ registry: f.registry, ledger: f.ledger, orgId: 'root',
    probeOperation(op) { probes.push(op.kind); return op.expectedAfter; } });
  const startup = () => JarvisRuntime.prototype.reconcilePendingOperations.call(f.runtime, () => broker);
  const original = f.replies[pullPath];
  f.replies[pullPath] = () => new Response(f.secret, { status: 403 });
  await startup();
  assert.equal(f.operation().result.status, 'unknown_external');
  assert.equal(f.ledger.getOperation(other.operationId).state, 'observed');
  assert.deepEqual(probes, ['git_push']);
  f.replies[pullPath] = { ...original, state: 'closed', merged: true, merge_commit_sha: mergedSha };
  await startup();
  assert.equal(f.operation().state, 'observed');
  const paused = matterControlView(f.runtime, { matters: [f.read()] }).matters[0];
  assert.equal(paused.status, 'paused');
  assert.match(paused.shortSub, /已合并/);
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(selections, ['root', 'root']);
  assert.deepEqual(warnings, []);
  assert.match((await f.act('resume')).reason, /已合并/);
  assert.deepEqual(f.paths, ['/user', repoPath, pullPath, '/user', repoPath, pullPath]);
});

test('R-03 waits for successful production evidence and gives both versions on resume without deploying again', async t => {
  const f = await interruptedRemote(t, 'prod_deploy');
  f.replies[statusesPath][0].state = 'pending';
  await assert.rejects(f.act('resume'), { status: 409, message: new RegExp('线上版本待核实.+目标版本为 ' + targetSha) });
  assert.equal(f.operation().result.status, 'unknown_external');
  assert.deepEqual(f.paths, ['/user', repoPath, deploymentsPath, statusesPath]);
  assert.equal(f.operation().result.observedRevision, null);
  assert.equal(f.submissions.length, 0);
  f.paths.length = 0;
  f.replies[statusesPath][0].state = 'success';
  const deployment = f.replies[deploymentsPath][0];
  deployment.created_at = new Date(f.operation().submittedAt - 1).toISOString();
  await assert.rejects(f.act('resume'), { status: 409, message: new RegExp('线上版本为 ' + targetSha) });
  assert.equal(f.operation().state, 'unknown');
  assert.equal(f.operation().result.observedRevision, targetSha);
  assert.equal(f.submissions.length, 0);
  deployment.created_at = new Date(f.operation().submittedAt).toISOString();
  f.paths.length = 0;
  const result = await f.act('resume');
  assert.match(result.reason, new RegExp('线上版本为 ' + targetSha + '，目标版本为 ' + targetSha));
  assert.deepEqual(f.paths, ['/user', repoPath, deploymentsPath, statusesPath, deploymentsPath, statusesPath]);
  assert.equal(f.operation().state, 'observed');
  assert.equal(f.operation().result.status, 'deployed');
  assert.deepEqual(f.submissions.map(item => item.raw.operation), ['append']);
});

test('R-03 a different live revision remains visible and blocks continuation after recovery', async t => {
  const f = await interruptedRemote(t, 'prod_deploy');
  f.replies[deploymentsPath][0].sha = baseSha;
  delete f.replies[deploymentsPath][0].payload;
  f.replies[deploymentsPath][0].created_at = '2020-07-01T00:00:00Z';
  await f.ledger.reconcilePendingOperations({ broker: f.broker, secretResolver: f.secretResolver, orgId: 'root' });
  assert.equal(f.operation().state, 'conflict');
  assert.equal(f.operation().result.observedRevision, baseSha);
  const paused = matterControlView(f.runtime, { matters: [f.read()] }).matters[0];
  assert.equal(paused.control.state, 'paused_unknown');
  assert.match(paused.control.reason, new RegExp('线上版本为 ' + baseSha + '，目标版本为 ' + targetSha));
  await assert.rejects(f.act('resume'), { status: 409, message: new RegExp('线上版本为 ' + baseSha + '，目标版本为 ' + targetSha) });
  assert.equal(f.submissions.length, 0);
  assert.equal(f.read().status, 'paused');
});

test('R-03 cancellation settles only after read-only recovery of the deployed version, never a second stop', async t => {
  const f = await interruptedRemote(t, 'prod_deploy', {}, 'cancel');
  assert.equal(f.interrupted.state, 'waiting');
  assert.match(f.interrupted.reason, /线上版本待核实/);
  assert.deepEqual(f.paths, []);
  assert.equal(f.operation().result.status, 'unknown_external');
  const outcome = () => JSON.parse(f.runtime.store.db.prepare("SELECT result FROM work_control_outbox WHERE action='cancel'").get().result);
  const status = f.replies[statusesPath];
  f.replies[statusesPath] = () => new Response(f.secret, { status: 503 });
  await recoverMatterControls(f.runtime);
  assert.equal(outcome().state, 'waiting');
  assert.match(outcome().reason, /线上版本待核实/);
  assert.equal(f.read().status, 'active');
  f.replies[statusesPath] = status;
  await recoverMatterControls(f.runtime);
  assert.equal(outcome().state, 'done');
  assert.match(outcome().reason, new RegExp('线上版本为 ' + targetSha + '，目标版本为 ' + targetSha));
  assert.equal(f.read().status, 'cancelled');
  assert.deepEqual(f.submissions.map(item => item.raw.operation), ['stop']);
});

test('R-03 old and changing deployments cannot prove success of a more recent request', async t => {
  const f = await interruptedRemote(t, 'prod_deploy', { deploymentId: null });
  const deployment = f.replies[deploymentsPath][0];
  deployment.created_at = '2020-07-01T00:00:00Z';
  const reconcile = () => f.ledger.reconcileDeployOperation(f.operationId, { broker: f.broker, secretResolver: f.secretResolver });
  const old = await reconcile();
  assert.equal(old.result.status, 'unknown_external');
  assert.equal(old.result.observedRevision, targetSha);
  deployment.created_at = new Date(f.operation().submittedAt).toISOString();
  for (const other of ['op-different', undefined]) {
    deployment.payload.operationId = other;
    const unbound = await reconcile();
    assert.equal(unbound.state, 'unknown');
    assert.equal(unbound.result.status, 'unknown_external');
    assert.equal(unbound.result.observedRevision, targetSha);
    assert.equal(unbound.observedAt, null);
    assert.equal(f.submissions.length, 0);
  }
  deployment.payload.operationId = f.operationId;
  let id = deployment.id;
  f.replies[deploymentsPath] = () => Response.json([{ ...deployment, id: id++ }]);
  const changed = await reconcile();
  assert.equal(changed.result.status, 'unknown_external');
  assert.equal(changed.result.observedRevision, null);
  f.replies[deploymentsPath] = [deployment];
  assert.equal((await reconcile()).state, 'observed');
  const result = await f.act('resume');
  assert.match(result.reason, new RegExp('线上版本为 ' + targetSha + '，目标版本为 ' + targetSha));
  assert.equal(f.submissions.length, 1);
});
