import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { GatewayLedger, GatewayPump, GatewayService, commandId, key } from '../../lib/jarvis-gateway.js';
import { Store } from '../store.mjs';
import { matterRequirements } from '../projects-matters.mjs';
import { controlMatter } from './matter-control.mjs';
import { ExternalOperationLedger } from '../workspace-hub/repo-registry.mjs';
import { ProcessRuntime } from '../../lib/process-runtime.js';
import { ProcessManager } from '../process-runtime/manager.mjs';
import { OrganizationGateway } from './organization-gateway.mjs';
import { JarvisGateway } from './gateway.mjs';
import { controlledNativeFactory, reviewDelegatedResult } from '../process-runtime/controlled-native-fixture.mjs';

const origin = (id = 'daily-user-1', text = 'Read marker.txt only.', selection = {}) => ({ conversationId: 'daily-conversation',
  userMessageId: id, text, at: '2026-11-16T10:00:00.000Z', source: 'user', ...selection });
const request = (value = origin()) => ({ operation: 'new', request: { quote: value.text, summary: 'Read marker' } });

// ControlledNative forwards the invocation in assignmentId. Use the same
// owner-issued sequence and attribution as NativeHost for each Router call.
function scopedNativeFactory(run) {
  return controlledNativeFactory(turn => {
    const { policy, text } = turn;
    if (policy.role === 'orchestrator' && turn.sessionId.startsWith('router/')) {
      const input = JSON.parse(text);
      assert.ok(Number.isSafeInteger(policy.routerRequestSeq) && policy.routerRequestSeq > 0);
      assert.ok(policy.routerRequestId);
      assert.equal(input.routerRequestSeq, policy.routerRequestSeq);
      assert.deepEqual(input.attribution, policy.attribution);
      const token = 'router-request:' + policy.routerRequestSeq;
      if (policy.assignmentId !== undefined) assert.equal(policy.assignmentId, token);
      policy.assignmentId = token;
    }
    return run(turn);
  });
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'organization-gateway-'));
  const ledger = new GatewayLedger(join(directory, 'legacy.sqlite'), { deploymentId: 'legacy', principalId: 'human' });
  const legacyCalls = [], calls = [], accepted = new Map();
  const state = { running: true, questionId: 'question-1', events: [], rejectControls: false, artifacts: [], legacyAvailable: true };
  const legacy = { ledger, identity: { deploymentId: 'legacy', principalId: 'human' },
    submit(input, turn) { legacyCalls.push({ input, turn }); return { status: 'replayed', commandId: 'legacy-command', workRef: 'JW-legacy', receivedAt: turn.at }; },
    query(input) { return input.operation === 'get' ? { workRef: input.workRef, status: 'completed' } : { items: [], nextCursor: null }; },
    reviewDelivery: () => true, backend: { available: () => false } };
  const manager = {
    status: () => ({ instances: [{ instanceId: 'root', phase: state.running ? 'running' : 'stopped' }] }),
    async gateway(owner, input) {
      calls.push({ owner, input });
      if (!state.running) throw new Error('Stopped');
      if (input.operation === 'submit') {
        if (input.input.operation !== 'new' && state.rejectControls) return { status: 'conflict', reason: 'Current question changed' };
        const old = accepted.get(input.origin.userMessageId);
        if (old) return { ...old, status: 'replayed' };
        const result = { status: 'queued', commandId: `root:${input.origin.userMessageId}`, workRef: `JW-root-${input.origin.userMessageId}`, receivedAt: input.origin.at };
        accepted.set(input.origin.userMessageId, result); return result;
      }
      if (input.operation === 'query') return { workRef: input.input.workRef, title: 'Root task', status: 'working', canSubmit: true,
        targetToken: `root-token:${input.input.workRef}`, artifacts: state.artifacts, ...(state.questionId ? { question: { id: state.questionId, text: 'Which marker?' } } : {}) };
      const items = state.events.filter(event => event.cursor > input.cursor && event.conversationId === input.conversationId).slice(0, input.limit);
      return { items, nextCursor: items.at(-1)?.cursor ?? input.cursor,
        works: [...new Set(items.map(event => event.workRef))].map(workRef => ({ workRef, conversationId: input.conversationId, title: 'Root task', receivedAt: origin().at, artifacts: state.artifacts })),
        questionStates: [...new Set(items.map(event => event.workRef))].map(workRef => ({ workRef, questionId: state.questionId })) };
    },
  };
  const bridges = [], beforeCleanup = [];
  const create = () => {
    const bridge = new OrganizationGateway({ dataFile: join(directory, 'bridge.sqlite'), manager, legacy: () => state.legacyAvailable ? legacy : undefined, binding: () => origin() });
    bridges.push(bridge); return bridge;
  };
  t.after(async () => { for (const cleanup of beforeCleanup) await cleanup(); for (const bridge of bridges) if (!bridge.closed) await bridge.close(); ledger.close(); rmSync(directory, { recursive: true, force: true }); });
  return { bridge: create(), create, directory, ledger, legacy, manager, state, calls, legacyCalls, beforeCleanup };
}

test('matter badges query each durable owner once, validate the batch and never create targets or change the owner', async t => {
  const f = fixture(t);
  for (const [ref, owner] of [['JW-a', 'root'], ['JW-b', 'root'], ['JW-c', 'child']]) {
    f.bridge.rememberWork(ref, owner, 'daily-conversation');
  }
  const calls = [];
  f.manager.gateway = async (owner, input) => {
    calls.push({ owner, ...input });
    if (owner === 'child') throw new Error('unavailable');
    return input.workRefs.map(workRef => ({ workRef, canSubmit: workRef === 'JW-a' }));
  };
  const read = () => f.bridge.workAvailability(['JW-a', 'JW-b', 'JW-c', 'JW-a', 'JW-legacy']);
  const rows = await read();
  assert.deepEqual(calls, [
    { owner: 'root', operation: 'workAvailability', workRefs: ['JW-a', 'JW-b'] },
    { owner: 'child', operation: 'workAvailability', workRefs: ['JW-c'] },
  ]);
  assert.equal(rows.size, 4);
  assert.deepEqual(rows.get('JW-a'), { canSubmit: true });
  assert.equal(rows.get('JW-b').canSubmit, false);
  assert.equal(rows.get('JW-c').canSubmit, false);
  assert.equal(rows.get('JW-legacy').status, 'completed');
  let details = 0;
  f.legacy.query = () => { details++; throw new Error('must not request a target'); };
  f.legacy.workAvailability = refs => new Map(refs.map(ref => [ref, { canSubmit: true }]));
  assert.deepEqual((await read()).get('JW-legacy'), { canSubmit: true });
  f.legacy.workAvailability = () => { throw new Error('legacy unavailable'); };
  assert.deepEqual((await read()).get('JW-legacy'), { canSubmit: false });
  assert.equal(details, 0);
  f.manager.gateway = async () => [{ workRef: 'JW-b', canSubmit: true }, { workRef: 'JW-a', canSubmit: true }];
  assert.equal((await read()).get('JW-a').canSubmit, false);
  f.manager.gateway = async () => [{ workRef: 'JW-a', canSubmit: 'yes' }, { workRef: 'JW-b', canSubmit: true }];
  assert.equal((await read()).get('JW-b').canSubmit, false);
  assert.equal(f.bridge.work('JW-c').owner, 'child');
  assert.equal(f.bridge.db.prepare('SELECT count(*) n FROM targets').get().n, 0);
});

test('status-aware availability distinguishes queued work, resumable completions and offline owners without creating targets', async t => {
  const f = fixture(t);
  f.bridge.rememberWork('JW-queued', 'root', 'daily-conversation');
  f.bridge.rememberWork('JW-offline', 'child', 'daily-conversation');
  f.manager.gateway = async (owner, input) => {
    if (owner === 'child') throw new Error('offline');
    return input.workRefs.map(workRef => ({ workRef, canSubmit: false, ...(input.includeStatus && { status: 'queued' }) }));
  };
  f.legacy.workAvailability = (refs, options) => new Map(refs.map(ref =>
    [ref, { canSubmit: true, ...(options?.includeStatus && { status: 'completed' }) }]));
  const rows = await f.bridge.workAvailability(['JW-queued', 'JW-old', 'JW-offline'], { includeStatus: true });
  assert.deepEqual(rows.get('JW-queued'), { canSubmit: false, status: 'queued' });
  assert.deepEqual(rows.get('JW-old'), { canSubmit: true, status: 'completed' });
  assert.deepEqual(rows.get('JW-offline'), { canSubmit: false, status: 'unavailable' });
  assert.equal(f.bridge.db.prepare('SELECT count(*) n FROM targets').get().n, 0);
});

test('new tasks use the real organization destination and durable routing survives adapter restart', async t => {
  const f = fixture(t), turn = origin();
  const first = await f.bridge.submit(request(turn), turn);
  assert.equal(first.status, 'queued'); assert.equal(f.calls[0].owner, 'root'); assert.equal(f.legacyCalls.length, 0);
  assert.equal(f.ledger.work(first.workRef), undefined);
  await f.bridge.close(); const reopened = f.create();
  const replay = await reopened.submit(request(turn), turn);
  assert.equal(replay.status, 'replayed'); assert.equal(replay.workRef, first.workRef);
  const projection = await reopened.query({ operation: 'get', workRef: first.workRef });
  const followup = origin('append-1', 'Add this requirement.', { selectedWorkRef: first.workRef });
  assert.equal((await reopened.submit({ operation: 'append', targetToken: projection.targetToken,
    request: { quote: followup.text, summary: 'More detail' } }, followup)).status, 'queued');
  assert.equal(f.calls.at(-1).owner, 'root'); assert.equal(f.legacyCalls.length, 0);
});

test('research files follow the last reference without exposing other matter files in mixed notifications', async t => {
  const f = fixture(t);
  const source = origin('research-1', 'Read marker.txt only.', { sessionId: 'daily', generation: 0 });
  const first = await f.bridge.submit(request(source), source, 'review-item');
  const other = origin('regular-1');
  const second = await f.bridge.submit(request(other), other);
  assert.equal(first.status, 'queued');
  assert.equal(second.status, 'queued');
  assert.notEqual(first.workRef, second.workRef);
  const urls = ['/jarvis/api/system/root/artifacts/a/r.md', '/jarvis/api/system/root/artifacts/b/m.md'];
  for (const [i, row] of [first, second].entries()) {
    f.state.artifacts = [{ title: 'same', url: urls[i], downloadUrl: urls[i] + '?download=1' }];
    await f.bridge.query({ operation: 'get', workRef: row.workRef });
  }
  await f.bridge.close();
  const bridge = f.create();
  const identity = { conversationId: source.conversationId, dshSessionId: source.sessionId, generation: 0 };
  const user = { ...identity, id: source.userMessageId, gatewayReceipts: [first] };
  const notice = { ...identity, id: 'notification:mixed', source: 'gateway', workRefs: [first, second], researchArtifactUrls: [urls[1]] };
  const store = new Store(join(f.directory, 'daily.sqlite'));
  f.beforeCleanup.push(() => store.close());
  const view = turns => JarvisGateway.prototype.viewTurns.call({ runtime: { store }, service: () => bridge }, turns, new Map());
  assert.deepEqual(view([user])[0].researchArtifactUrls, [urls[0]]);
  const [original, result] = view([user, notice]);
  assert.equal(original.artifacts, undefined);
  assert.equal(original.researchArtifactUrls, undefined);
  assert.deepEqual(result.artifacts.map(file => file.url), urls);
  assert.deepEqual(result.researchArtifactUrls, [urls[0]]);
  for (const mismatch of [{ conversationId: 'foreign' }, { dshSessionId: 'other' }, { generation: 1 }, { workRefs: [second] }]) {
    assert.equal(view([{ ...notice, ...mismatch }])[0].researchArtifactUrls, undefined);
  }
  bridge.db.prepare('UPDATE research_requests SET received_at=NULL WHERE work_ref=?').run(first.workRef);
  assert.equal(view([notice])[0].researchArtifactUrls, undefined);
});

test('import and query project every same-conversation matter and producer decision atomically', async t => {
  const f = fixture(t), store = new Store(join(f.directory, 'daily.sqlite'));
  const { conversationId } = store.initializeSessionBinding();
  const workRef = 'JW-shared', at = origin().at;
  const matters = ['alpha', 'beta', 'foreign'].map(id => ({ id, title: id, status: 'active', activeWorkRef: workRef,
    createdAt: at, conversationId: id === 'foreign' ? 'other' : conversationId, workRefs: [workRef] }));
  store.save('projects-matters', 0, { matters, projects: [], trash: [] });
  const decision = { tier: 'L1', instanceId: 'studio', ticketId: 'child', assignmentId: 'department', actorRole: 'department',
    actorName: '研发部', at, title: '核对版本', situation: '存在多份材料', options: ['逐一检查', '等待'], chosen: '逐一检查',
    rationale: '确认是否一致', evidence: 'report' };
  decision.id = 'dec-' + key('worker-decision', decision.instanceId, decision.ticketId, decision.assignmentId,
    decision.title, decision.situation, JSON.stringify(decision.options), decision.chosen, decision.rationale, decision.evidence);
  const projection = { conversationId, workRef, receivedAt: at, title: 'Check reports', matterIds: ['foreign'], workerDecisions: [decision] };
  f.manager.workspaceRuntime = { store };
  f.manager.gateway = async (_id, input) => input.operation === 'events'
    ? { works: [projection], items: [], nextCursor: 1 } : projection;
  const adapter = new JarvisGateway({ store, ctx: {} });
  adapter.connectOrganization(f.manager, join(f.directory, 'adapter.sqlite'));
  const gateway = adapter.organization;
  f.beforeCleanup.push(() => gateway.close(), () => store.close());
  store.db.exec(`CREATE TRIGGER fail_projection BEFORE INSERT ON matter_decisions_projection
    WHEN NEW.matter_id='beta' BEGIN SELECT RAISE(ABORT,'failed second insert'); END;`);
  await assert.rejects(gateway.sync(), /failed second insert/);
  assert.equal(gateway.db.prepare('SELECT cursor FROM conversations').get().cursor, 0);
  assert.deepEqual(store.matterDecisions('alpha'), []);
  store.db.exec('DROP TRIGGER fail_projection');
  await gateway.sync();
  assert.deepEqual((await gateway.get(workRef)).matterIds, ['alpha', 'beta']);
  assert.deepEqual((await gateway.query({ operation: 'search' })).items[0].matterIds, ['alpha', 'beta']);
  for (const id of ['alpha', 'beta']) assert.deepEqual(store.matterDecisions(id).map(row => row.id), [decision.id]);
  assert.deepEqual(store.matterDecisions('foreign'), []);
  gateway.connectManager(undefined);
  assert.deepEqual(gateway.rememberProjection('root', { workRef }).matterIds, ['alpha', 'beta']);
  gateway.rememberWork('JW-elsewhere', 'root', 'other');
  assert.equal(gateway.rememberProjection('root', { workRef: 'JW-elsewhere', matterIds: ['foreign'] }).matterIds, undefined);
});

test('direct resume pins the predecessor project from its outbox and refuses a changed request or department', async t => {
  const f = fixture(t), store = new Store(join(f.directory, 'daily.sqlite'));
  const { conversationId } = store.initializeSessionBinding(), workRef = 'JW-before';
  const project = { id: 'site', name: 'Site', mode: 'sj', defaultOrgId: 'studio' };
  const matter = { id: 'page', projectId: project.id, title: 'Page', targetMilestone: '交互 Demo', createdAt: origin().at,
    conversationId, status: 'paused', workRefs: [workRef], activeWorkRef: workRef };
  store.save('projects-matters', 0, { projects: [project], matters: [matter], trash: [] });
  const agent = { id: 'main' }, bindings = new Map([[agent.id, { agent, role: 'orchestrator' }]]);
  const target = { instanceId: 'studio', tools: ['read'] }, child = { config: { allowedParents: ['root'] } };
  const instances = new Map([['root', { config: { delegationTargets: [target] }, native: { bindings } }], ['studio', child]]);
  let submitted, route, calls = 0;
  const manager = { instances, workspaceRuntime: { store },
    ctx: { on(name, callback) {
      assert.equal(name, 'tools/pre-execute');
      route = callback;
      return () => { route = undefined; };
    } },
    gateway(owner, request) {
      assert.equal(owner, 'root');
      if (request.operation === 'query') return { status: 'stopped', workRef, canSubmit: false };
      calls++;
      submitted = request;
      return { status: 'queued', commandId: commandId(bridge.rootIdentity, request.origin), workRef: 'JW-after',
        receivedAt: request.origin.at, predecessorWorkRef: workRef };
    } };
  const bridge = new OrganizationGateway({ dataFile: join(f.directory, 'direct.sqlite'), manager,
    legacy: () => undefined, binding: () => store.sessionBinding() });
  f.beforeCleanup.push(() => bridge.close(), () => store.close());
  bridge.rememberWork(workRef, 'root', conversationId);
  const runtime = { store, allowed: () => true, gateway: { service: () => bridge },
    externalOperationLedger: new ExternalOperationLedger(store.db) };
  const result = await controlMatter(runtime, { requestId: 'resume-click', action: 'resume', workRef, matterId: matter.id, revision: 1 });
  assert.equal(result.workRef, 'JW-after');
  assert.equal(calls, 1);
  assert.equal(submitted.origin.userMessageId, 'matter-control:resume-click');
  assert.equal(store.turn(submitted.origin.userMessageId), null);
  assert.equal(submitted.origin.userContext.tags.at(-1).kind, 'project_assignment');
  assert.equal(bridge.routeRootProjectDelegation(submitted.origin), undefined, 'completed control cannot authorize a new submission');
  const trigger_id = 'jarvis:' + commandId(bridge.rootIdentity, submitted.origin);
  const execution = { name: 'orchestrator_eval_decide', arguments: { decision: 'accept', trigger_id }, agent };
  const proceed = () => ({ kind: 'allow' });
  assert.equal(route(execution, proceed).kind, 'allow');
  assert.equal(execution.arguments.target_instance_id, 'studio');
  const other = { ...execution, agent: { id: agent.id }, arguments: { decision: 'accept', trigger_id } };
  route(other, proceed);
  assert.equal(other.arguments.target_instance_id, undefined);
  child.config.allowedParents = [];
  assert.equal(route(execution, proceed).kind, 'deny');
  assert.equal((await bridge.submit(submitted.input, { ...submitted.origin, text: submitted.origin.text + ' changed' })).status, 'conflict');
  assert.equal(calls, 1);
  await bridge.close();
  assert.equal(route, undefined);
});

test('stopped or uncertain organization submission never falls back to the old GitHub task engine', async t => {
  const f = fixture(t); f.state.running = false;
  const stopped = await f.bridge.submit(request(), origin());
  assert.equal(stopped.status, 'unavailable'); assert.match(stopped.reason, /未运行/); assert.equal(f.calls.length, 0);
  f.state.running = true; f.manager.gateway = async () => { throw new Error('Reply lost after commit'); };
  const unknown = await f.bridge.submit(request(origin('unknown')), origin('unknown'));
  assert.equal(unknown.status, 'unavailable'); assert.match(unknown.reason, /尚未确认/);
  assert.equal(f.legacyCalls.length, 0);
  assert.equal((await f.bridge.submit({ operation: 'append', targetToken: 'guessed-token', request: request().request }, origin('guess'))).status, 'conflict');
});

test('old commands and selected target tokens retain their original task owner', async t => {
  const f = fixture(t), turn = origin('old-message');
  f.ledger.enqueue({ id: commandId(f.legacy.identity, turn), hash: 'old-hash', triggerId: 'old-trigger', threadId: 'old-thread', workRef: 'JW-legacy',
    identity: f.legacy.identity, origin: turn, operation: 'new', quote: turn.text, summary: 'Original legacy task', references: [], receivedAt: turn.at });
  assert.equal((await f.bridge.submit(request(turn), turn)).workRef, 'JW-legacy');
  f.ledger.target({ token: 'legacy-token', workRef: 'JW-legacy', ticketId: 'old-ticket', revision: 1, decisionId: 'old-decision', ended: false });
  const followup = origin('old-stop', 'Stop that old task.', { selectedWorkRef: 'JW-legacy' });
  await f.bridge.submit({ operation: 'stop', targetToken: 'legacy-token', request: { quote: followup.text, summary: 'Stop' } }, followup);
  assert.equal(f.legacyCalls.length, 2); assert.equal(f.calls.length, 0);
});

test('current owner validates a changed question even when a display cache still shows the old question', async t => {
  const f = fixture(t), first = await f.bridge.submit(request(), origin());
  const view = await f.bridge.query({ operation: 'get', workRef: first.workRef });
  assert.equal(f.bridge.currentQuestion(first.workRef), 'question-1');
  f.state.rejectControls = true; f.state.questionId = 'question-2';
  const answer = origin('answer-1', 'Use marker A.', { selectedWorkRef: first.workRef, selectedQuestionId: 'question-1' });
  const result = await f.bridge.submit({ operation: 'answer', targetToken: view.targetToken, questionToken: 'question-1',
    request: { quote: answer.text, summary: 'Select marker' } }, answer);
  assert.equal(result.status, 'conflict'); assert.equal(f.calls.at(-1).input.origin.selectedQuestionId, 'question-1');
  assert.equal(f.legacyCalls.length, 0);
});

test('an emitted report is immutable across two SQLite ledgers, lost cursors and later evidence', async t => {
  const f = fixture(t);
  const { workRef } = await f.bridge.submit(request(), origin());
  const { conversationId, at } = origin();
  const producer = new GatewayLedger(join(f.directory, 'producer.sqlite'), { deploymentId: 'local', principalId: 'user' });
  t.after(() => producer.close());
  const consumer = f.bridge.feedbackLedger;
  f.manager.gateway = async (_, input) => producer.eventPage(conversationId, input.cursor);
  const pending = { id: 'early', semanticKey: 'early', conversationId, workRef, kind: 'result', materialMode: 'pull',
    text: '请核实最新进展。', reportRef: 'release', at, actionable: true };
  producer.receiveEvent('outbox', pending, pending);
  const before = producer.eventPage(conversationId);
  const original = producer.db.prepare('SELECT rowid, value FROM events WHERE id=?').get(pending.id);
  await f.bridge.sync();
  assert.equal(consumer.pendingCount(conversationId), 1);
  const summary = '团队已完成测试，请验收。';
  const accepted = { ...pending, text: summary, manualReview: [{ matterId: 'example', requirementsRevision: 'a'.repeat(64) }],
    officialReport: { workRef, reportRef: pending.reportRef, summary } };
  producer.receiveSnapshot(accepted);
  await f.bridge.sync();
  const after = producer.eventPage(conversationId, before.nextCursor);
  assert.equal(after.items.length, 1);
  assert.notEqual(after.items[0].id, pending.id);
  assert.deepEqual(producer.db.prepare('SELECT rowid, value FROM events WHERE id=?').get(pending.id), original);
  assert.equal(after.items[0].text, summary);
  f.bridge.db.prepare('UPDATE conversations SET cursor=0 WHERE id=?').run(conversationId);
  producer.receiveSnapshot(accepted);
  await f.bridge.sync();
  for (const ledger of [producer, consumer]) {
    assert.equal(ledger.pendingCount(conversationId), 1);
    const delivery = ledger.reserve(conversationId, 1, 'session');
    assert.deepEqual(delivery.events.map(row => row.text), [summary]);
    assert.deepEqual(delivery.events[0].officialReport, accepted.officialReport);
    assert.deepEqual(delivery.events[0].manualReview, accepted.manualReview);
  }
  const next = { ...pending, kind: 'message', id: 'later', semanticKey: 'later', text: '后续进展' };
  producer.receiveEvent(next.id, next, next);
  assert.equal(await f.bridge.sync(), true);
  assert.equal(consumer.eventPage(conversationId).items.at(-1).text, next.text);
  assert.equal(await f.bridge.sync(), false);
  assert.throws(() => producer.receiveEvent('outbox', accepted, accepted), /immutable payload/);
});

test('feedback import needs no old work row and recovers a lost cursor without duplicate messages', async t => {
  const f = fixture(t), first = await f.bridge.submit(request(), origin());
  const event = { cursor: 1, id: 'real-ledger-event', semanticKey: 'question:1', workRef: first.workRef, conversationId: origin().conversationId,
    kind: 'question', attentionId: 'question-1', text: 'Which marker?', at: origin().at, actionable: true };
  f.state.events.push(event);
  const receive = f.bridge.feedbackLedger.receiveEvent.bind(f.bridge.feedbackLedger); let fail = true;
  f.bridge.feedbackLedger.receiveEvent = (...args) => { receive(...args); if (fail) { fail = false; throw new Error('Crash after import before cursor update'); } };
  await assert.rejects(f.bridge.sync(), /Crash/);
  f.state.events[0] = { ...event, actionable: false }; f.state.questionId = null;
  await f.bridge.sync(); await f.bridge.sync();
  const page = f.bridge.feedbackLedger.eventPage(origin().conversationId);
  assert.equal(page.items.length, 1); assert.equal(page.items[0].id, 'organization:root:real-ledger-event');
  assert.equal(page.items[0].actionable, false); assert.equal(f.ledger.work(first.workRef), undefined);
  assert.equal(f.bridge.currentQuestion(first.workRef), undefined);
});

test('unchanged work, question, artifact and cursor snapshots are read-only across empty pages and restart', async t => {
  const f = fixture(t), conversationId = origin().conversationId, workRef = 'JW-read-only';
  const url = '/jarvis/api/system/root/artifacts/task/notes.txt';
  const work = { workRef, conversationId, title: 'Read marker', receivedAt: origin().at,
    inheritedArtifactCount: 0, artifacts: [{ title: 'Notes', url, downloadUrl: url + '?download=1' }] };
  const question = { workRef, questionId: 'q1' };
  const page = { items: [], nextCursor: 0, works: [work], questionStates: [question, { workRef: 'unknown', questionId: 'other' }] };
  f.manager.gateway = async () => structuredClone(page);
  assert.equal(await f.bridge.sync(), true);
  assert.equal(f.bridge.currentQuestion(workRef), 'q1');
  const writes = db => db.prepare('SELECT total_changes() AS n').get().n;
  const readOnly = async bridge => {
    const databases = [bridge.db, bridge.feedbackLedger.db, f.ledger.db];
    const before = databases.map(writes);
    for (const db of databases) db.exec('PRAGMA query_only=ON');
    try {
      for (let i = 0; i < 10; i++) {
        assert.equal(await bridge.sync(), false);
        assert.equal(bridge.ledger.reserve(conversationId, 1, 'session'), undefined);
      }
      assert.deepEqual(databases.map(writes), before);
    } finally { for (const db of databases) db.exec('PRAGMA query_only=OFF'); }
  };
  await readOnly(f.bridge);
  await f.bridge.close();
  const bridge = f.create();
  await readOnly(bridge);
  const before = writes(bridge.db);
  question.questionId = null;
  assert.equal(await bridge.sync(), true);
  assert.equal(bridge.currentQuestion(workRef), undefined);
  assert.equal(writes(bridge.db), before + 1);
  await readOnly(bridge);
  work.title = 'Updated';
  work.inheritedArtifactCount = 1;
  page.nextCursor = 9;
  assert.equal(await bridge.sync(), true);
  assert.equal(bridge.work(workRef).title, 'Updated');
  assert.equal(bridge.ownArtifactsFor(workRef).length, 0);
  assert.equal(writes(bridge.db), before + 4);
  await readOnly(bridge);
  work.inheritedArtifactCount = 2;
  await assert.rejects(bridge.sync(), /Invalid inherited artifact boundary/);
  work.inheritedArtifactCount = 1;
  work.artifacts[0].downloadUrl = 'invalid';
  await assert.rejects(bridge.sync(), /Invalid verified organization artifacts/);
  work.conversationId = 'wrong';
  await assert.rejects(bridge.sync(), /conversation mismatch/);
  assert.equal(writes(bridge.db), before + 4);
});

test('an unchanged question snapshot still retires late stale actionable events exactly once', async t => {
  const f = fixture(t), workRef = 'JW-late', conversationId = origin().conversationId;
  f.bridge.rememberWork(workRef, 'root', conversationId);
  f.manager.gateway = async () => ({ items: [], nextCursor: 0, works: [], questionStates: [{ workRef, questionId: 'current' }] });
  assert.equal(await f.bridge.sync(), true);
  const ledger = f.bridge.feedbackLedger;
  const late = { id: 'late', semanticKey: 'late', conversationId, workRef, kind: 'question',
    attentionId: 'old', actionable: true, at: origin().at, text: 'Obsolete?' };
  ledger.receiveEvent(late.id, late, late);
  const writes = () => ledger.db.prepare('SELECT total_changes() AS n').get().n;
  const before = writes();
  await f.bridge.sync();
  assert.equal(ledger.eventPage(conversationId).items[0].actionable, false);
  assert.equal(f.bridge.currentQuestion(workRef), 'current');
  assert.equal(await f.bridge.sync(), false);
  assert.equal(writes(), before + 1);
});

test('reserving and checking retry status do not decode projected history from either ledger', t => {
  const f = fixture(t), conversationId = origin().conversationId;
  const manifest = (id, state) => ({ batchId: id, conversationId, generation: 1, sessionId: 'session', state,
    deliveryId: id + ':0', payloadHash: 'hash-' + id, events: [], attempt: 0 });
  for (const [index, ledger] of [f.ledger, f.bridge.feedbackLedger].entries())
    ledger.saveDelivery(manifest('archived-manifest-' + index, 'projected'));
  f.ledger.saveDelivery(manifest('old-reserved', 'reserved'));
  f.ledger.saveDelivery({ ...manifest('old-error', 'parked'), lastFailure: 'retry me' });
  f.bridge.feedbackLedger.saveDelivery(manifest('local-admitted', 'admitted'));
  const parse = JSON.parse;
  let archivedParses = 0;
  t.mock.method(JSON, 'parse', (text, ...rest) => {
    if (typeof text === 'string' && text.includes('archived-manifest-')) archivedParses++;
    return parse(text, ...rest);
  });
  const ledger = f.bridge.ledger;
  const item = ledger.reserve(conversationId, 1, 'session');
  assert.equal(item.batchId, 'local-admitted');
  assert.deepEqual(ledger.parkedDeliveries(conversationId).map(item => item.batchId), ['old-error']);
  assert.throws(() => ledger.saveDelivery({ ...item, payloadHash: 'changed' }), /immutable/);
  ledger.saveDelivery({ ...item, state: 'projected' });
  assert.equal(ledger.reserve(conversationId, 1, 'session').batchId, 'old-reserved');
  assert.equal(archivedParses, 0);
  assert.equal(ledger.deliveries(conversationId).length, 5);
  assert.equal(archivedParses, 2);
});

test('a replaced process manager cannot import late feedback or wake the next owner', async t => {
  const f = fixture(t), gate = Promise.withResolvers(), signals = [];
  let wake, detached = 0;
  f.bridge.onActivity = () => signals.push('active');
  const manager = { gateway: () => gate.promise, observeDelegations(fn) { wake = fn; return () => detached++; } };
  f.bridge.connectManager(manager);
  const pending = f.bridge.sync();
  wake();
  f.bridge.connectManager(f.manager);
  assert.equal(detached, 1);
  wake();
  gate.resolve({ items: [], nextCursor: 7, works: [{ workRef: 'obsolete', conversationId: origin().conversationId }] });
  await assert.rejects(pending, /owner changed/);
  assert.equal(f.bridge.work('obsolete'), undefined);
  assert.equal(await f.bridge.sync(), false);
  assert.equal(f.calls.at(-1).input.cursor, 0);
  assert.deepEqual(signals, ['active']);
});

test('question expression checks the live owner and supersedes an obsolete reserved question', async t => {
  const f = fixture(t), first = await f.bridge.submit(request(), origin());
  f.state.events.push({ cursor: 1, id: 'question-event', semanticKey: 'question:1', workRef: first.workRef, conversationId: origin().conversationId,
    kind: 'question', attentionId: 'question-1', text: 'Which marker?', at: origin().at, actionable: true });
  await f.bridge.sync();
  const delivery = f.bridge.ledger.reserve(origin().conversationId, 1, 'daily-native-session');
  f.state.questionId = 'question-2';
  assert.equal(await f.bridge.reviewDelivery(delivery), false);
  assert.equal(f.bridge.feedbackLedger.eventPage(origin().conversationId).items[0].actionable, false);
});

test('background and forged task selection cannot create organization work', async t => {
  const f = fixture(t);
  assert.equal((await f.bridge.submit(request(), { ...origin(), source: 'background' })).status, 'denied');
  assert.equal((await f.bridge.submit({ operation: 'new', request: { quote: 'x', summary: 'x' }, instanceId: 'another-organization' }, origin())).status, 'needs_clarification');
  assert.equal(f.calls.length, 0); assert.equal(f.legacyCalls.length, 0);
});

test('a definitively unreceived wrong operation can be corrected to the selected legacy task in the same turn', async t => {
  const f = fixture(t), turn = origin('correctable', 'Append to the selected old task.', { selectedWorkRef: 'JW-old' });
  f.ledger.target({ token: 'old-selected-token', workRef: 'JW-old', ticketId: 'old-ticket', revision: 1, decisionId: 'old-decision', ended: false });
  assert.equal((await f.bridge.submit(request(turn), turn)).status, 'needs_clarification');
  assert.equal(f.calls.length, 0);
  assert.equal((await f.bridge.submit({ operation: 'append', targetToken: 'old-selected-token', request: request(turn).request }, turn)).status, 'replayed');
  assert.equal(f.legacyCalls.length, 1);
});

test('an uncertain destination stays fixed after a later rejection and parallel submissions cannot release an accepted owner', async t => {
  const f = fixture(t), turn = origin('uncertain-owner');
  f.ledger.target({ token: 'old-control', workRef: 'JW-old', ticketId: 'old-ticket', revision: 1, decisionId: 'old-decision', ended: false });
  f.manager.gateway = async () => { throw new Error('Reply lost after acceptance'); };
  assert.equal((await f.bridge.submit(request(turn), turn)).status, 'unavailable');
  f.manager.gateway = async () => ({ status: 'needs_clarification', reason: 'Different request was rejected' });
  assert.equal((await f.bridge.submit(request(turn), turn)).status, 'needs_clarification');
  assert.equal((await f.bridge.submit({ operation: 'append', targetToken: 'old-control', request: request(turn).request }, turn)).status, 'conflict');
  const other = origin('parallel-owner'), gate = Promise.withResolvers();
  f.manager.gateway = () => gate.promise;
  const pending = f.bridge.submit(request(other), other);
  assert.equal((await f.bridge.submit({ operation: 'append', targetToken: 'old-control', request: request(other).request }, other)).status, 'conflict');
  gate.resolve({ status: 'queued', commandId: 'parallel-accepted', workRef: 'JW-parallel', receivedAt: other.at });
  assert.equal((await pending).status, 'queued');
  assert.equal((await f.bridge.submit({ operation: 'append', targetToken: 'old-control', request: request(other).request }, other)).status, 'conflict');
  assert.equal(f.legacyCalls.length, 0);
});

test('legacy reference conflicts stay protected while an unconfigured GitHub backend does not block root tasks', async t => {
  const f = fixture(t), url = 'https://example.test/issues/1';
  const turn = origin('reference-1', `Read this reference only: ${url}`), input = { ...request(turn), references: [url] };
  f.legacy.backend = { available: () => true, related: () => [{ ticketId: 'old-github-task', title: 'Existing issue' }] };
  assert.equal((await f.bridge.submit(input, turn)).status, 'unsupported'); assert.equal(f.calls.length, 0);
  f.legacy.backend.related = () => { throw new Error('Source store unavailable'); };
  assert.match((await f.bridge.submit(input, turn)).reason, /资料关联暂时无法核实/);
  f.legacy.backend.available = () => false;
  assert.equal((await f.bridge.submit(input, turn)).status, 'queued'); assert.equal(f.legacyCalls.length, 0);
});

test('a fresh host needs no legacy Gateway plugin for durable task feedback', async t => {
  const f = fixture(t);
  const fresh = new OrganizationGateway({ dataFile: join(f.directory, 'fresh', 'bridge.sqlite'), manager: f.manager, legacy: () => undefined, binding: () => origin() });
  f.beforeCleanup.push(() => fresh.close());
  const result = await fresh.submit(request(), origin());
  f.state.events.push({ cursor: 1, id: 'fresh-result', semanticKey: 'result:1', workRef: result.workRef, conversationId: origin().conversationId,
    kind: 'result', text: 'Read complete', at: origin().at, actionable: true });
  await fresh.sync();
  const delivery = fresh.ledger.reserve(origin().conversationId, 1, 'native-session');
  assert.equal(delivery.events[0].text, 'Read complete');
  fresh.ledger.saveDelivery({ ...delivery, state: 'projected', assistantText: 'Read complete' });
  assert.equal(fresh.ledger.pendingCount(origin().conversationId), 0);
  assert.doesNotThrow(() => fresh.ledger.assertComplete());
});

test('temporarily missing legacy delivery blocks generation transfer across restart and resumes on its original ledger', async t => {
  const f = fixture(t);
  f.ledger.receiveEvent('legacy-unprojected', 'legacy-payload', { id: 'legacy-reserved', semanticKey: 'legacy-reserved', workRef: 'JW-old', conversationId: origin().conversationId,
    kind: 'result', text: 'Must survive clear', at: origin().at, actionable: true });
  const original = f.bridge.ledger.reserve(origin().conversationId, 1, 'old-native');
  f.state.legacyAvailable = false;
  assert.throws(() => f.bridge.ledger.assertComplete(), error => error.status === 409);
  assert.throws(() => f.bridge.ledger.transfer(origin().conversationId, 1, { generation: 2, sessionId: 'new-native' }, 'blocked-clear'), error => error.status === 409);
  await f.bridge.close(); const reopened = f.create();
  assert.throws(() => reopened.ledger.assertComplete(), error => error.status === 409);
  assert.equal(f.ledger.deliveries(origin().conversationId)[0].generation, 1);
  f.state.legacyAvailable = true;
  reopened.ledger.saveDelivery({ ...original, state: 'parked' });
  reopened.ledger.transfer(origin().conversationId, 1, { generation: 2, sessionId: 'new-native' }, 'recovered-clear');
  const delivered = reopened.ledger.reserve(origin().conversationId, 2, 'new-native');
  assert.equal(delivered.generation, 2); assert.equal(delivered.events[0].text, 'Must survive clear');
});

test('first upgrade preserves a previously Gateway-managed session while a fresh organization-only restart stays independent', async t => {
  const f = fixture(t), create = (name, managed) => new OrganizationGateway({ dataFile: join(f.directory, name, 'bridge.sqlite'), manager: f.manager,
    legacy: () => undefined, binding: () => ({ ...origin(), gatewayManaged: managed }) });
  const upgrade = create('upgrade', true); f.beforeCleanup.push(() => upgrade.close());
  assert.throws(() => upgrade.ledger.assertComplete(), error => error.status === 409);
  const fresh = create('independent', false); await fresh.close();
  const reopened = create('independent', true); f.beforeCleanup.push(() => reopened.close());
  assert.doesNotThrow(() => reopened.ledger.assertComplete());
});

test('old and organization feedback manifests keep their original databases through projection and transfer', async t => {
  const f = fixture(t), result = await f.bridge.submit(request(), origin());
  f.ledger.receiveEvent('old-source', 'old-payload', { id: 'old-result', semanticKey: 'old-result', workRef: 'JW-old', conversationId: origin().conversationId,
    kind: 'result', text: 'Legacy result', at: origin().at, actionable: true });
  f.state.events.push({ cursor: 1, id: 'new-result', semanticKey: 'new-result', workRef: result.workRef, conversationId: origin().conversationId,
    kind: 'result', text: 'Organization result', at: origin().at, actionable: true });
  await f.bridge.sync();
  const old = f.bridge.ledger.reserve(origin().conversationId, 1, 'native-session');
  assert.equal(old.events[0].workRef, 'JW-old'); f.bridge.ledger.saveDelivery({ ...old, state: 'projected' });
  assert.equal(f.ledger.deliveries(origin().conversationId)[0].state, 'projected');
  const current = f.bridge.ledger.reserve(origin().conversationId, 1, 'native-session');
  assert.equal(current.events[0].workRef, result.workRef); f.bridge.ledger.saveDelivery({ ...current, state: 'parked' });
  f.bridge.ledger.transfer(origin().conversationId, 1, { generation: 2, sessionId: 'replacement-native' }, 'clear-session');
  const retried = f.bridge.ledger.reserve(origin().conversationId, 2, 'replacement-native');
  assert.equal(retried.events[0].workRef, result.workRef); assert.equal(retried.generation, 2);
  assert.equal(f.ledger.deliveries(origin().conversationId).length, 1);
});

test('verified artifact links persist independently of model reply text and root availability', async t => {
  const f = fixture(t), result = await f.bridge.submit(request(), origin());
  const url = '/jarvis/api/system/root/artifacts/ticket-1/index.html';
  f.state.artifacts = [{ title: 'Generated page', url, downloadUrl: `${url}?download=1` }];
  await f.bridge.query({ operation: 'get', workRef: result.workRef });
  assert.deepEqual(f.bridge.artifactsFor(result.workRef), f.state.artifacts);
  await f.bridge.close(); const reopened = f.create(); f.state.running = false;
  assert.equal((await reopened.query({ operation: 'get', workRef: result.workRef })).status, 'unavailable');
  assert.deepEqual(reopened.artifactsFor(result.workRef), f.state.artifacts);
  f.state.running = true; f.state.artifacts = [{ title: 'Forged external link', url: 'https://example.test/private', downloadUrl: 'https://example.test/private?download=1' }];
  const invalid = await reopened.query({ operation: 'get', workRef: result.workRef });
  assert.equal(invalid.status, 'unavailable');
  assert.match(invalid.reason, /校验未通过/);
  assert.doesNotMatch(invalid.reason, /任务引擎未运行/);
  assert.equal(reopened.artifactsFor(result.workRef)[0].url, url);
});

test('real child Gateway executes in the configured root engine and imports its result to native feedback', { timeout: 15000 }, async t => {
  const f = fixture(t), runtimeRoot = join(f.directory, 'runtime'); mkdirSync(runtimeRoot);
  const taskTurn = origin('generated-page-task', 'Read marker.txt and create a local HTML page for this task.');
  const workspace = join(runtimeRoot, 'root', 'work'); mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'marker.txt'), 'configured-root-marker');
  const executions = [];
  const controlled = scopedNativeFactory(async ({ policy, text, tool }) => {
    if (!text.startsWith('{')) return;
    const input = JSON.parse(text);
    if (policy.role === 'orchestrator') {
      if (input.kind !== 'candidate') return;
      executions.push({ role: 'router', text, systemPrompt: policy.prompt });
      const routed = await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: input.trigger_id,
        title: 'Read root marker', worktree_name: 'root-marker', acknowledgement: '收到，读取标记并生成本地页面。' }] });
      assert.equal(routed.results[0].decision, 'accept', JSON.stringify(routed));
    } else {
      if (!input.ticket_id) return;
      executions.push({ role: 'worker', text, workspace: policy.cwd, systemPrompt: policy.prompt });
      const part = relative(realpathSync.native(workspace), realpathSync.native(policy.cwd));
      assert.equal(isAbsolute(part), false); assert.equal(part.startsWith('..'), false); assert.notEqual(part, '');
      assert.equal(input.execution.kind, 'local'); assert.equal(input.trigger.text, taskTurn.text);
      writeFileSync(join(policy.cwd, 'page.html'), '<h1>Configured root page</h1>');
      await tool('orchestrator_report', { state: 'ready', summary: readFileSync(join(workspace, 'marker.txt'), 'utf8'), artifacts: [{ path: 'page.html', title: 'Configured task page' }] });
    }
  });
  const manager = new ProcessManager({}, { rootDir: runtimeRoot, instances: [{ instanceId: 'root', organizationName: 'Configured organization', brainName: 'Daily brain',
    stateDir: join(runtimeRoot, 'root', 'state'), workspace, model: { provider: 'controlled', model: 'controlled' }, workerTools: ['read', 'write'], maxWorkers: 1 }] }, {
    nativeFactory: controlled.factory,
    taskMaterials: () => ({ requirements: [], facts: [] }),
    bridgeFactory: () => ({
      async run() { assert.fail('Native daily chat must not be replaced by a second process conversation'); },
      cancel: async () => {}, close: async () => {},
    }),
  });
  f.beforeCleanup.push(() => manager.close());
  await f.bridge.close();
  const dataFile = join(f.directory, 'fresh-real', 'bridge.sqlite');
  f.bridge = new OrganizationGateway({ dataFile, manager, legacy: () => undefined, binding: () => origin() });
  f.beforeCleanup.push(() => { if (!f.bridge.closed) return f.bridge.close(); });
  await manager.start('root');
  const first = await f.bridge.submit(request(taskTurn), taskTurn); assert.equal(first.status, 'queued');
  const deadline = Date.now() + 6000; let result;
  do {
    await f.bridge.sync(); result = await f.bridge.query({ operation: 'get', workRef: first.workRef });
    if (result.status === 'completed' && f.bridge.feedbackLedger.eventPage(origin().conversationId).items
      .some(event => event.workRef === first.workRef && event.kind === 'result')) break;
    await delay(25);
  } while (Date.now() < deadline);
  if (result.status !== 'completed') console.error('Root fixture projection:', JSON.stringify(result), 'state:', JSON.stringify(await manager.state('root')), 'errors:', controlled.errors);
  assert.equal(result.status, 'completed', JSON.stringify(result)); assert.equal(result.result.summary.startsWith('configured-root-marker'), true);
  assert.equal(result.artifacts[0].title, 'Configured task page');
  assert.equal(f.bridge.artifactsFor(first.workRef)[0].url, result.artifacts[0].url);
  const state = await manager.state('root'); assert.equal(state.tickets.length, 1);
  assert.equal(state.tickets[0].mandate.scope, 'Read root marker');
  assert.deepEqual(executions.map(input => input.role), ['router', 'worker']);
  assert.equal(f.bridge.feedbackLedger.eventPage(origin().conversationId).items.some(event => event.kind === 'result' && event.text.startsWith('configured-root-marker')), true);
  assert.equal(f.ledger.work(first.workRef), undefined); assert.equal(f.legacyCalls.length, 0);
  const delivery = f.bridge.ledger.reserve(origin().conversationId, 1, 'native-daily-session');
  assert.equal(delivery.events.some(event => event.kind === 'result'), true);
  f.bridge.ledger.saveDelivery({ ...delivery, state: 'projected', assistantText: 'Root task delivered' });
  await f.bridge.close();
  f.bridge = new OrganizationGateway({ dataFile, manager, legacy: () => undefined, binding: () => origin() });
  await f.bridge.sync(); assert.equal(f.bridge.ledger.pendingCount(origin().conversationId), 0);
  assert.equal(f.bridge.ledger.deliveries(origin().conversationId).length, 1);
  const generation = manager.status().instances[0].generation;
  await manager.restart('root');
  await assert.rejects(manager.gateway('root', { operation: 'query', input: { operation: 'get', workRef: first.workRef } }, { generation }), /generation changed/);
  assert.equal((await f.bridge.submit(request(taskTurn), taskTurn)).status, 'replayed');
  assert.equal((await manager.state('root')).tickets.length, 1);
  await manager.stop('root');
  assert.equal((await f.bridge.submit(request(origin('later')), origin('later'))).status, 'unavailable');
  assert.equal(f.legacyCalls.length, 0);
  assert.deepEqual(controlled.errors, []);
});

test('a verified project pins the DSH root route and stopping its sole root ticket stops the real department', { timeout: 30000 }, async t => {
  const f = fixture(t), rootDir = join(f.directory, 'project-owner');
  mkdirSync(rootDir);
  const load = createRequire(process.env.JARVIS_DSH_PACKAGE ? join(process.env.JARVIS_DSH_PACKAGE, 'package.json') : import.meta.url);
  const { Context } = load('@deepseek-ai/cordis'), { createScope } = load('@deepseek-ai/dsh-scope');
  const { ToolRuntime } = load('@deepseek-ai/dsh-tools'), { SystemPrompt } = load('@deepseek-ai/dsh-system-prompt');
  const ctx = new Context();
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx, { mode: 'native' });
  const store = new Store(join(f.directory, 'projects.sqlite'));
  const { conversationId, dshSessionId, generation } = store.initializeSessionBinding();
  const project = { id: 'website', name: 'Site', mode: 'sj', defaultOrgId: 'studio' };
  const matter = { id: 'page', projectId: project.id, title: 'Read marker', scope: 'Read the marker file.',
    acceptanceCriteria: 'Quote the marker.', targetMilestone: 'demo_only', createdAt: origin().at,
    conversationId, status: 'active', workRefs: [] };
  store.save('projects-matters', 0, { projects: [project], matters: [matter], trash: [] });
  const requirements = matterRequirements(matter, project);
  const turn = origin('trusted-project', 'Read the marker file.', { conversationId, generation, sessionId: dshSessionId,
    userContext: { requirements } });
  store.addTurn({ id: turn.userMessageId, conversationId, generation, dshSessionId, source: 'user', status: 'streaming',
    createdAt: turn.at, user: turn.text, contextTagIds: ['matter:page'] });
  const bindings = new Map(), workers = [], decisions = [], requests = [];
  const controlled = scopedNativeFactory(async ({ config, sessionId, policy, text, tool }) => {
    if (!text.startsWith('{')) return;
    const input = JSON.parse(text);
    requests.push([config.instanceId, sessionId, input.kind, input.dispatch?.operation]);
    if (policy.role === 'worker' && input.ticket_id) {
      workers.push(config.instanceId);
      await tool('orchestrator_report', { state: 'blocked', summary: 'Waiting for follow-up.', human_action: 'Which marker file should I read?' });
      return;
    }
    if (input.kind !== 'candidate') return;
    if (input.dispatch?.operation === 'stop') {
      const reply = await tool('orchestrator_route', { decisions: [{ kind: 'stop', trigger_id: input.trigger_id, ticket_id: input.dispatch.target_ticket_id }] });
      assert.equal(reply.results[0].decision, 'stop', JSON.stringify(reply));
      return;
    }
    const item = { kind: 'accept', trigger_id: input.trigger_id, title: 'Read marker',
      worktree_name: 'verify-marker', acknowledgement: 'Checking the requested marker.' };
    if (config.instanceId !== 'root') return tool('orchestrator_route', { decisions: [item] });
    // Run the real installed tool middleware and pass its decision back through
    // the controlled native transport to the real root Engine.
    const agent = { id: sessionId }, scope = createScope(ctx, agent);
    agent.ctx = scope.ctx;
    bindings.set(sessionId, { agent, role: policy.role, policy });
    try {
      scope.ctx.tools.register({ name: 'orchestrator_route', description: 'Route the verified request', parameters: {},
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, v) => [{ type: 'text', text: JSON.stringify(v) }] },
        execute: async args => { decisions.push(args.decisions[0]); return tool('orchestrator_route', args); } });
      const accept = decision => ctx.tools.execute({ name: 'orchestrator_route', arguments: { decisions: [decision] },
        agent, signal: new AbortController().signal, callId: 'call-' + decisions.length });
      assert.equal((await accept({ ...item, target_instance_id: 'another' })).isError, true);
      const reply = await accept(item);
      assert.equal(reply.value?.results[0].decision, 'accept', JSON.stringify(reply));
      assert.equal(item.target_instance_id, undefined);
    } finally { bindings.delete(sessionId); await scope.dispose(); }
  });
  const manager = new ProcessManager(ctx, { rootDir, instances: ['root', 'studio'].map(instanceId => ({
    instanceId, organizationName: instanceId, stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'),
    model: { provider: 'controlled', model: 'controlled' }, workerTools: ['read'], maxWorkers: 1,
    ...(instanceId === 'root' ? { children: ['studio'] } : { parents: ['root'] }),
  })) }, {
    nativeFactory: (...args) => ({ ...controlled.factory(...args), bindings }),
    taskMaterials: () => ({ requirements: [], facts: [] }),
    bridgeFactory: (_config, tool) => ({
      async run(input) {
        assert.ok(input.sessionKey.startsWith('delegation:'));
        await tool({ ...input, name: 'delegation_prepare', args: { summary: 'Read the requested marker.' } });
        return { status: 'complete', text: 'Prepared' };
      }, cancel: async () => {}, close: async () => {},
    }),
  });
  manager.workspaceRuntime = { store };
  const open = () => new OrganizationGateway({ dataFile: join(rootDir, 'bridge.sqlite'), manager,
    legacy: () => undefined, binding: () => store.sessionBinding() });
  let gateway = open();
  f.beforeCleanup.push(() => manager.close(), () => gateway.close(), () => store.close(), () => ctx.fiber.dispose());
  await manager.start('root'); await manager.start('studio');
  assert.equal(gateway.routeRootProjectDelegation({ ...turn, conversationId: 'elsewhere' }), undefined);
  assert.equal(gateway.routeRootProjectDelegation({ ...turn, userMessageId: 'not-user-selected' }), undefined);
  const submit = await gateway.submit(request(turn), turn);
  assert.equal(submit.status, 'queued', JSON.stringify(submit));
  const waitFor = async (read, done) => {
    const end = Date.now() + 8500;
    do {
      assert.deepEqual(controlled.errors, []);
      const value = await read();
      if (done(value)) return value;
      await delay(30);
    } while (Date.now() < end);
    assert.fail('The root and studio did not settle: ' + JSON.stringify(requests) + JSON.stringify(await read()).slice(0, 750));
  };
  const parent = await waitFor(() => manager.state('root'), state => state.delegations.outgoing[0]?.question);
  assert.equal(parent.tickets.length, 1);
  assert.equal(parent.delegations.outgoing.length, 1);
  const child = parent.delegations.outgoing[0];
  assert.equal(child.request.parentTicketId, parent.tickets[0].id);
  assert.equal(child.request.targetInstanceId, project.defaultOrgId);
  assert.deepEqual(child.request.taskContext.source.userContext.requirements, requirements);
  assert.equal(child.request.taskContext.source.userContext.tags.at(-1).kind, 'project_assignment');
  assert.equal(child.request.taskContext.source.origin.userMessageId, turn.userMessageId);
  assert.deepEqual(workers, ['studio']);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].target_instance_id, project.defaultOrgId);
  await gateway.close();
  gateway = open();
  const replay = await gateway.submit(request(turn), turn);
  assert.equal(replay.status, 'replayed'); assert.equal(replay.workRef, submit.workRef);
  assert.equal(gateway.work(submit.workRef).owner, 'root');
  assert.equal(gateway.db.prepare('SELECT target_id FROM root_project_delegations WHERE work_ref=?').get(submit.workRef).target_id, 'studio');
  const query = () => gateway.get(submit.workRef);
  const work = await waitFor(query, result => result.targetToken);
  const stop = origin('stop-project', 'Stop the marker task.', { selectedWorkRef: submit.workRef, conversationId, generation, sessionId: dshSessionId });
  assert.equal((await gateway.submit({ operation: 'stop', targetToken: work.targetToken, request: request(stop).request }, stop)).status, 'queued');
  await waitFor(query, result => result.status === 'stopped');
  assert.equal((await manager.state('root')).delegations.outgoing[0].snapshot.executionStopped, true);
  assert.equal((await manager.state('studio')).tickets.find(ticket => ticket.id === child.snapshot.ticketId).ended.outcome, 'stopped');
  assert.deepEqual(controlled.errors, []);
});

for (const distinctSummary of [true, false]) {
  const name = distinctSummary
    ? 'real parent and child processes return verified child deliverables without relying on a model link'
    : 'a summary identical to the user request is not repeated in child handoff or review';
  test(name, { timeout: 20000 }, async t => verifyChildDelivery(t, distinctSummary));
}

async function verifyChildDelivery(t, distinctSummary) {
  const userText = 'Create the requested HTML page in the configured child organization.';
  const note = '集团贾维斯交办说明，保留原目标及验收要求。仅为背景，不增加用户授权。';
  const expectedSource = distinctSummary ? userText + '\n\n[' + note + ']\nRead marker' : userText;
  const verifySource = source => {
    assert.equal(source.origin.userMessageId, 'child-page-request');
    assert.equal(source.gateway_summary, distinctSummary ? 'Read marker' : undefined);
    assert.equal(source.gateway_summary_note, distinctSummary ? note : undefined);
    assert.equal(source.user_authorization, undefined);
    assert.equal(source.chars, expectedSource.length);
  };
  const f = fixture(t), rootDir = join(f.directory, 'delegated-runtime'); mkdirSync(rootDir);
  const executions = [], paths = new Map();
  const controlled = scopedNativeFactory(async ({ config, policy, text, tool }) => {
    if (!text.startsWith('{')) return;
    const input = JSON.parse(text);
    if (policy.role === 'orchestrator') {
      if (input.kind === 'result_review') {
        assert.equal(config.instanceId, 'root');
        await reviewDelegatedResult(tool, input, ({ original, summary, producer, artifacts }) => {
          assert.equal(original, 'Create the requested HTML page in the configured child organization.');
          assert.equal(summary, 'Child generated a page.');
          assert.equal(producer.instanceId, 'studio');
          assert.equal(artifacts[0].ticketId, producer.ticketId);
          assert.equal(readFileSync(join(paths.get('studio'), 'child.html'), 'utf8'), '<h1>Actual child output</h1>');
        });
        return;
      }
      if (input.kind !== 'candidate') return;
      if (config.instanceId === 'studio') verifySource(input.delegation.original_source);
      executions.push({ instanceId: config.instanceId, role: 'router', text });
      const result = await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: input.trigger_id, title: 'Delegated page',
        worktree_name: 'delegated-page', acknowledgement: '收到，制作授权的本地页面。', ...(config.instanceId === 'root' ? { target_instance_id: 'studio' } : {}) }] });
      assert.equal(result.results[0].decision, 'accept', JSON.stringify(result));
      return;
    }
    if (!input.ticket_id) return;
    executions.push({ instanceId: config.instanceId, role: 'worker', text, workspace: policy.cwd });
    assert.equal(config.instanceId, 'studio');
    const source = await tool('orchestrator_read', { resource: input.trigger.delegation.original_source.read, offset: 0 });
    verifySource(input.trigger.delegation.original_source);
    assert.equal(source.text, expectedSource);
    assert.equal(input.trigger.delegation.parent_scope, 'Delegated page');
    paths.set(config.instanceId, policy.cwd);
    await assert.rejects(tool('orchestrator_report', { state: 'ready', summary: 'Forged output', artifacts: [
      { path: 'child.html', title: 'Fake remote output', url: 'https://example.test/not-a-task-file' },
    ] }));
    writeFileSync(join(policy.cwd, 'child.html'), '<h1>Actual child output</h1>');
    await tool('orchestrator_report', { state: 'ready', summary: 'Child generated a page.', artifacts: [{ path: 'child.html', title: 'Child deliverable' }] });
  });
  const manager = new ProcessManager({}, { rootDir, instances: ['root', 'studio'].map(instanceId => ({ instanceId, organizationName: instanceId, brainName: instanceId,
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'), model: { provider: 'controlled', model: 'controlled' },
    maxWorkers: 1, workerTools: ['read', 'write'], ...(instanceId === 'root' ? { children: ['studio'] } : { parents: ['root'] }) })) }, {
    nativeFactory: controlled.factory,
    taskMaterials: () => ({ requirements: [], facts: [] }),
    bridgeFactory: (config, tool) => ({
      async run(input) {
        executions.push({ instanceId: config.instanceId, ...input });
        const call = (name, args) => tool({ sessionKey: input.sessionKey, role: input.role, requestId: input.requestId, name, args });
        assert.equal(input.sessionKey.startsWith('delegation:'), true);
        const material = await call('delegation_context_read', { section: 'source', offset: 0 });
        verifySource(JSON.parse(input.text).source);
        assert.equal(material.text, expectedSource);
        await call('delegation_prepare', { summary: 'Create the authorized child page.' });
        return { status: 'complete', text: 'Handled' };
      }, cancel: async () => {}, close: async () => {},
    }),
  });
  f.beforeCleanup.push(() => manager.close());
  const dataFile = join(f.directory, 'delegated-host', 'bridge.sqlite');
  let gateway = new OrganizationGateway({ dataFile, manager, legacy: () => undefined, binding: () => origin() });
  f.beforeCleanup.push(() => { if (!gateway.closed) return gateway.close(); });
  await manager.start('root'); await manager.start('studio');
  const turn = origin('child-page-request', userText);
  const command = request(turn);
  if (!distinctSummary) command.request.summary = userText;
  const submission = await gateway.submit(command, turn);
  assert.equal(submission.status, 'queued');
  const deadline = Date.now() + 8000; let projection;
  do {
    await gateway.sync(); projection = await gateway.query({ operation: 'get', workRef: submission.workRef });
    if (projection.status === 'completed') break;
    await delay(25);
  } while (Date.now() < deadline);
  if (projection.status !== 'completed') console.error('Delegated fixture projection:', JSON.stringify(projection), 'parent:', JSON.stringify(await manager.state('root')), 'errors:', controlled.errors);
  assert.equal(projection.status, 'completed', JSON.stringify(projection));
  const child = await manager.state('studio'), parent = await manager.state('root');
  assert.equal(parent.tickets.length, 1); assert.equal(child.tickets.length, 1);
  assert.equal(projection.originalRequest, userText);
  const source = parent.delegations.outgoing[0].request.taskContext.source;
  assert.equal(source.text, userText);
  assert.equal(source.origin.originalMessage, userText);
  assert.equal(source.gatewaySummary, distinctSummary ? 'Read marker' : undefined);
  assert.equal(source.userContext, undefined);
  assert.equal(executions.some(input => input.instanceId === 'root' && input.role === 'worker'), false);
  const artifact = projection.artifacts[0];
  assert.equal(artifact.instanceId, 'studio'); assert.equal(artifact.ticketId, child.tickets[0].id);
  const bytes = Buffer.from('<h1>Actual child output</h1>');
  const version = { path: 'child.html', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
  const bundle = createHash('sha256').update(JSON.stringify([version])).digest('hex');
  assert.equal(artifact.assignmentId, child.tickets[0].assignments.at(-1).id);
  assert.deepEqual(artifact.version, { ...version, bundle });
  assert.equal(artifact.url, `/jarvis/api/system/studio/artifacts/${encodeURIComponent(child.tickets[0].id)}/@version/${encodeURIComponent(artifact.assignmentId)}/${bundle}/child.html`);
  assert.equal(artifact.downloadUrl, `${artifact.url}?download=1`);
  assert.equal(readFileSync(join(paths.get('studio'), 'child.html'), 'utf8'), '<h1>Actual child output</h1>');
  assert.deepEqual(gateway.artifactsFor(submission.workRef), projection.artifacts);
  await gateway.close(); gateway = new OrganizationGateway({ dataFile, manager, legacy: () => undefined, binding: () => origin() });
  assert.equal(gateway.artifactsFor(submission.workRef)[0].url, artifact.url);
  await manager.restart('root');
  assert.deepEqual((await gateway.query({ operation: 'get', workRef: submission.workRef })).artifacts, projection.artifacts);
  const current = await gateway.query({ operation: 'get', workRef: submission.workRef }); assert.equal(current.canSubmit, false);
  const followup = origin('child-completed-followup', 'Change the child page color.', { selectedWorkRef: submission.workRef });
  const refused = await gateway.submit({ operation: 'append', targetToken: current.targetToken, request: { quote: followup.text, summary: 'Change color' } }, followup);
  assert.equal(refused.status, 'unsupported'); assert.match(refused.reason, /下级任务.*暂不支持/);
  assert.equal((await manager.state('studio')).tickets.length, 1);
  assert.equal(executions.filter(input => input.instanceId === 'studio' && input.role === 'worker').length, 1);
  assert.deepEqual(controlled.errors, []);
}

test('native messages over 20k retain their full trusted origin while submitting a bounded quote', { timeout: 10000 }, async t => {
  const f = fixture(t), rootDir = join(f.directory, 'long-origin'); mkdirSync(rootDir);
  const controlled = scopedNativeFactory(async ({ policy, text, tool }) => {
    if (policy.role !== 'orchestrator' || !text.startsWith('{')) return;
    const input = JSON.parse(text); if (input.kind !== 'candidate') return;
    await tool('orchestrator_route', { decisions: [{ kind: 'ignore', trigger_id: input.trigger_id, reason: 'Input-boundary test' }] });
  });
  const manager = new ProcessManager({}, { rootDir, instances: [{ instanceId: 'root', organizationName: 'Long input', brainName: 'Brain',
    stateDir: join(rootDir, 'state'), workspace: join(rootDir, 'work'), model: { provider: 'controlled', model: 'controlled' }, workerTools: ['read'] }] }, {
    nativeFactory: controlled.factory,
    taskMaterials: () => ({ requirements: [], facts: [] }),
    bridgeFactory: () => ({ async run() { assert.fail('Task routing must use the original native Session'); }, cancel: async () => {}, close: async () => {} }),
  });
  f.beforeCleanup.push(() => manager.close()); await manager.start('root');
  const turn = origin('long-native-input', `Read the marker. ${'一'.repeat(21000)}`);
  const result = await manager.gateway('root', { operation: 'submit', input: { operation: 'new', request: { quote: 'Read the marker.', summary: 'Bounded marker request' } }, origin: turn });
  assert.equal(result.status, 'queued');
});

test('multilevel tasks with more than 20 verified artifacts sync, query, and deliver questions cleanly', async t => {
  const f = fixture(t), first = await f.bridge.submit(request(), origin());
  const orgs = ['unit-a', 'unit-b', 'unit-c'];
  f.state.artifacts = Array.from({ length: 55 }, (_, index) => {
    const org = orgs[index % orgs.length], ticketId = `ticket-${org}`;
    const url = `/jarvis/api/system/${org}/artifacts/${ticketId}/report-${index + 1}.md`;
    return { instanceId: org, ticketId, title: `交付文件 ${index + 1}`, url, downloadUrl: `${url}?download=1` };
  });
  const projection = await f.bridge.query({ operation: 'get', workRef: first.workRef });
  assert.equal(projection.status, 'working');
  assert.equal(projection.artifacts.length, 55);
  assert.equal(f.bridge.artifactsFor(first.workRef).length, 55);

  const searchView = await f.bridge.query({ operation: 'search', query: '', cursor: 0, limit: 10 });
  assert.equal(searchView.items.length, 1);
  assert.equal(searchView.items[0].workRef, first.workRef);
  assert.equal(searchView.items[0].artifacts, undefined, 'search projection strips bulky artifact lists while caching them for get/UI');
  assert.equal(f.bridge.artifactsFor(first.workRef).length, 55);

  f.state.events.push({ cursor: 1, id: 'many-artifacts-q1', semanticKey: 'question:many', workRef: first.workRef,
    conversationId: origin().conversationId, kind: 'question', attentionId: 'question-1', text: '请选择后续方案', at: origin().at, actionable: true });
  await f.bridge.sync();
  assert.equal(f.bridge.artifactsFor(first.workRef).length, 55);
  const delivery = f.bridge.ledger.reserve(origin().conversationId, 1, 'native-session');
  assert.ok(delivery);
  assert.equal(await f.bridge.reviewDelivery(delivery), true);

  // Ended-consumer snapshots flagged with artifactsPreserved keep cached artifact_snapshots on both get and events, and merge newly-finalized local/inherited artifacts.
  f.state.artifacts = [];
  f.state.events.push({ cursor: 2, id: 'many-artifacts-q2', semanticKey: 'question:many-2', workRef: first.workRef,
    conversationId: origin().conversationId, kind: 'question', attentionId: 'question-2', text: '复核完成', at: origin().at, actionable: true });
  const baseGateway = f.manager.gateway;
  let preservedFlag = true;
  f.manager.gateway = async (owner, op) => {
    const res = await baseGateway(owner, op);
    if (op.operation === 'query' && op.input.operation === 'get') return { ...res, artifactsPreserved: preservedFlag };
    if (op.operation === 'events' && res?.works?.length) return { ...res, works: res.works.map(w => ({ ...w, artifactsPreserved: preservedFlag })) };
    return res;
  };
  await f.bridge.sync();
  assert.equal(f.bridge.artifactsFor(first.workRef).length, 55);

  const inheritedPred = { instanceId: 'root', ticketId: 'pred-0', title: '前序汇报',
    url: '/jarvis/api/system/root/artifacts/pred-0/prev.md', downloadUrl: '/jarvis/api/system/root/artifacts/pred-0/prev.md?download=1' };
  const localSummary = { instanceId: 'root', ticketId: 'ticket-root', title: '总结报告',
    url: '/jarvis/api/system/root/artifacts/ticket-root/summary.md', downloadUrl: '/jarvis/api/system/root/artifacts/ticket-root/summary.md?download=1' };
  f.bridge.rememberProjection('root', {
    workRef: first.workRef, status: 'completed', inheritedArtifactCount: 1,
    artifacts: [inheritedPred, localSummary], artifactsPreserved: true,
  });
  const merged = await f.bridge.query({ operation: 'get', workRef: first.workRef });
  assert.equal(merged.artifacts.length, 57);
  assert.equal(merged.artifacts[0].url, inheritedPred.url);
  assert.equal(merged.artifacts.at(-1).url, localSummary.url);
  assert.equal(merged.artifactsPreserved, undefined);
  assert.equal(f.bridge.artifactsFor(first.workRef).length, 57);

  // Uncached workRef with artifactsPreserved: true saves incoming local deliverables; non-boolean truthy flag does not preserve.
  const fresh = await f.bridge.submit(request(origin('fresh-local')), origin('fresh-local'));
  const uncachedSaved = f.bridge.rememberProjection('root', {
    workRef: fresh.workRef, status: 'completed', inheritedArtifactCount: 0,
    artifacts: [localSummary], artifactsPreserved: true,
  });
  assert.deepEqual(uncachedSaved.artifacts.map(a => a.url), [localSummary.url]);
  assert.deepEqual(f.bridge.artifactsFor(fresh.workRef).map(a => a.url), [localSummary.url]);

  f.bridge.rememberProjection('root', {
    workRef: fresh.workRef, status: 'completed', inheritedArtifactCount: 0,
    artifacts: [], artifactsPreserved: 'yes',
  });
  assert.equal(f.bridge.artifactsFor(fresh.workRef).length, 0);
});

function withTicketGateway(t) {
  const f = fixture(t);
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(f.directory, 'root.sqlite'), identity);
  f.beforeCleanup.push(() => ledger.close());
  const tickets = new Map();
  const backend = { available: () => true, ticket: id => tickets.get(id), related: () => [],
    submit: async () => {}, receipt: () => ({ state: 'pending' }) };
  const service = new GatewayService(ledger, backend, identity, Date.now, { resumeCompletedCommands: true });
  const pump = new GatewayPump(ledger, backend);
  f.manager.gateway = async (owner, op) => {
    assert.equal(owner, 'root');
    if (op.operation === 'failureStates') return service.failureStates(op.conversationId, op.reports);
    if (op.operation === 'query') return { ...service.query(op.input), artifacts: [] };
    if (op.operation === 'events') return ledger.eventPage(op.conversationId, op.cursor, op.limit);
    return service.submit(op.input, op.origin);
  };
  const start = async id => {
    const result = await f.bridge.submit(request(), origin(id));
    assert.equal(result.status, 'queued');
    const command = ledger.command(result.commandId).command;
    const ticket = { id: 't-' + id, decisionId: 'd-' + id, assignments: [], inputs: [], updatedAt: origin().at };
    tickets.set(ticket.id, ticket);
    ledger.settle(command.id, { commandId: command.id, triggerId: command.triggerId, payloadHash: command.hash,
      outcome: 'applied', outcomeRevision: 1, ticketId: ticket.id, at: origin().at });
    return { workRef: result.workRef, ticket };
  };
  return { ...f, ledger, pump, service, start };
}

test('merged and closed predecessors allow new work, but resumable completions and failed attempts remain addressable', async t => {
  const { start, bridge, ledger } = withTicketGateway(t);
  for (const status of ['merged', 'closed', 'stopped', 'completed', 'failed']) {
    const { workRef, ticket } = await start(status);
    if (status === 'failed') {
      ticket.assignments.push({ id: 'failed-attempt', state: 'running', report: { state: status, summary: '构建失败', at: origin().at } });
    } else {
      ticket.ended = { by: status === 'stopped' ? 'human' : 'executor', outcome: status, at: origin().at };
    }
    const info = await bridge.get(workRef), resumable = ['completed', 'failed'].includes(status);
    assert.equal(info.canSubmit, resumable, status);
    assert.equal(Boolean(info.stoppedByUser), status === 'stopped', status);
    const followup = await bridge.submit(request(), origin('continue-' + status, undefined, { selectedWorkRef: workRef }));
    assert.equal(followup.status, resumable ? 'needs_clarification' : 'queued', status);
    if (!resumable) assert.equal(ledger.command(followup.commandId).command.predecessorWorkRef, workRef);
  }
});

test('both ledgers retain every failed attempt but only notify the current one, even with identical text', async t => {
  const { start, bridge, ledger, service, pump } = withTicketGateway(t);
  const { ticket } = await start('retries');
  const report = async (id, state) => {
    ticket.updatedAt = '2026-11-16T10:0' + id + ':00.000Z';
    ticket.assignments.push({ id: 'try-' + id, state: 'running',
      report: { state, summary: state === 'failed' ? '构建失败' : '需要确认', at: ticket.updatedAt } });
    await pump.tick();
    await pump.tick();
    await bridge.sync();
  };
  await report(1, 'failed');
  await report(2, 'blocked');
  await report(3, 'failed');
  const conversation = origin().conversationId;
  const sources = [service, bridge];
  for (const source of sources) {
    const batch = source.ledger.reserve(conversation, 1, 'session');
    assert.deepEqual(batch.events.map(event => event.text), ['构建失败', '需要确认', '构建失败']);
    assert.equal(new Set(batch.events.map(event => event.reportRef)).size, 3);
    assert.equal(await source.reviewDelivery(batch), false);
    const current = source.ledger.reserve(conversation, 1, 'session');
    assert.deepEqual(current.events, batch.events.slice(2));
    assert.equal(await source.reviewDelivery(current), true);
    source.ledger.saveDelivery({ ...current, state: 'projected' });
  }
  await report(4, 'failed');
  for (const source of sources) {
    const next = source.ledger.reserve(conversation, 1, 'session');
    assert.equal(next.events.length, 1);
    assert.equal(await source.reviewDelivery(next), true, 'an independent retry was never projected');
  }
  ticket.ended = { by: 'human', outcome: 'stopped', at: ticket.updatedAt };
  for (const source of sources) {
    const next = source.ledger.reserve(conversation, 1, 'session');
    assert.equal(await source.reviewDelivery(next), false);
    assert.equal(source.ledger.pendingCount(conversation), 0);
  }
  assert.equal(ledger.eventPage(conversation).items.length, 4);
});

test('organization failure review defers unavailable or mismatched authority and discards only superseded reports', async t => {
  const { start, bridge, manager, pump } = withTicketGateway(t);
  const first = await start('first'), second = await start('second');
  for (const work of [first, second]) work.ticket.assignments.push({ id: work.ticket.id + '-attempt', state: 'running',
    report: { state: 'failed', summary: '检查失败', at: origin().at } });
  await pump.tick(); await bridge.sync();
  const reserve = () => bridge.ledger.reserve(origin().conversationId, 1, 'session');
  let batch = reserve();
  const read = manager.gateway;
  assert.equal(batch.events.length, 2);
  for (const response of [async () => { throw new Error('offline'); }, async () => [],
    async (owner, request) => (await read(owner, request)).reverse()]) {
    manager.gateway = response;
    assert.equal(await bridge.reviewDelivery(batch), false);
    assert.equal(reserve(), undefined);
    await bridge.ledger.reviewHeld(batch.conversationId, page => bridge.reviewFailures(page));
    assert.equal(reserve(), undefined);
    manager.gateway = read;
    await bridge.ledger.reviewHeld(batch.conversationId, page => bridge.reviewFailures(page));
    const restored = reserve();
    assert.deepEqual(restored.events, batch.events);
    assert.notEqual(restored.deliveryId, batch.deliveryId);
    batch = restored;
  }
  manager.gateway = read;
  assert.equal(await bridge.reviewDelivery(batch), true);
  first.ticket.assignments[0].report.state = 'waiting';
  assert.equal(await bridge.reviewDelivery(batch), false);
  assert.deepEqual(reserve().events.map(event => event.workRef), [second.workRef]);
});

test('an unlinked failure on the first page cannot stop imports or borrow a different owner', async t => {
  const f = withTicketGateway(t);
  const { start, pump, legacy, ledger, service, manager } = f;
  let bridge = f.bridge;
  const first = await start('first'), second = await start('second');
  const { conversationId } = origin();
  const reserve = () => bridge.ledger.reserve(conversationId, 1, 'session');
  const report = (work, state) => work.ticket.assignments.push({ id: work.ticket.id + '-attempt', state: 'running',
    report: { state, summary: '检查记录', at: origin().at } });
  // Persist A first. Work ordering within one sweep is independent of submission order.
  report(first, 'failed'); await pump.tick();
  report(second, 'ready'); await pump.tick();
  bridge.db.prepare('DELETE FROM works WHERE work_ref=?').run(first.workRef);
  let available = false;
  const read = manager.gateway, pages = [];
  const runtime = Object.assign(Object.create(ProcessRuntime.prototype), {
    gateway: service, ready: Promise.resolve(), tick: () => pump.tick(), options: {},
    original: { workerDecisionsForTicket: () => [] }, artifactProjection: () => ({}),
    ledger: Object.assign(Object.create(ledger), {
      work: ref => ref === first.workRef && !available ? undefined : ledger.work(ref),
    }),
  });
  manager.gateway = (owner, op) => {
    if (op.operation !== 'events') return read(owner, op);
    assert.equal(owner, 'root');
    pages.push(op);
    return runtime.gatewayRequest(op);
  };
  let foreignReads = 0;
  legacy.reviewFailures = () => { foreignReads++; return { obsolete: [], held: [] }; };
  await bridge.sync();
  const initial = reserve();
  assert.deepEqual(initial.events.map(event => event.workRef), [first.workRef, second.workRef]);
  assert.equal(await bridge.reviewDelivery(initial), false);
  const deliver = async work => {
    const batch = reserve();
    assert.deepEqual(batch.events.map(event => event.workRef), [work.workRef]);
    assert.equal(await bridge.reviewDelivery(batch), true);
    bridge.ledger.saveDelivery({ ...batch, state: 'projected' });
  };
  await deliver(second);
  const third = await start('third');
  report(third, 'ready');
  await pump.tick(); await bridge.sync();
  await bridge.ledger.reviewHeld(conversationId, batch => bridge.reviewFailures(batch));
  await deliver(third);
  assert.equal(foreignReads, 0);
  assert.equal(reserve(), undefined);
  await bridge.close();
  bridge = f.create();
  const cursor = ledger.eventPage(conversationId).nextCursor;
  assert.equal(bridge.work(first.workRef), undefined);
  await bridge.sync();
  assert.equal(bridge.work(first.workRef), undefined);
  available = true;
  await bridge.sync();
  assert.equal(pages.at(-1).cursor, cursor);
  assert.deepEqual(pages.at(-1).workRefs, [first.workRef]);
  assert.equal(bridge.work(first.workRef)?.owner, 'root');
  assert.equal(bridge.work(first.workRef)?.conversation_id, conversationId);
  await bridge.ledger.reviewHeld(conversationId, batch => bridge.reviewFailures(batch));
  await deliver(first);
  await bridge.sync();
  assert.equal(pages.at(-1).workRefs, undefined);
  assert.equal(ledger.eventPage(conversationId).nextCursor, cursor);
  assert.equal(foreignReads, 0);
  assert.equal(reserve(), undefined);
});

test('missing question links rotate past a whole page of unavailable tasks without changing conversations', async t => {
  const { bridge, manager } = fixture(t), { conversationId } = origin();
  const events = Array.from({ length: 51 }, (_, index) => ({
    cursor: index + 1, id: 'question-' + index, semanticKey: 'ask-' + index, conversationId,
    workRef: 'work-' + String(index).padStart(2, '0'), kind: 'question', attentionId: 'choice-' + index,
    text: 'Which version?', at: origin().at, actionable: true,
  }));
  const last = events.at(-1), reads = [];
  let source = 'other-conversation';
  manager.gateway = async (owner, op) => {
    assert.equal(owner, 'root');
    const items = events.slice(op.cursor, op.cursor + op.limit);
    reads.push(op.workRefs ?? []);
    const works = reads.at(-1).includes(last.workRef) ? [{ workRef: last.workRef, conversationId: source }] : [];
    return { items, nextCursor: items.at(-1)?.cursor ?? op.cursor, works,
      questionStates: works.map(work => ({ workRef: work.workRef, questionId: last.attentionId })) };
  };
  await bridge.sync(); await bridge.sync();
  assert.equal(reads.at(-1).length, 50);
  await assert.rejects(bridge.sync(), /conversation mismatch/);
  assert.equal(bridge.work(last.workRef), undefined);
  source = conversationId;
  await bridge.sync();
  assert.equal(bridge.currentQuestion(last.workRef), last.attentionId);
  await bridge.sync();
  assert.equal(reads.at(-1).length, 50);
  assert.equal(reads.at(-1).includes(last.workRef), false);
  assert.equal(bridge.feedbackLedger.pendingCount(conversationId), events.length);
});

for (const unavailable of ['owner', 'link']) test('an unverifiable ' + unavailable + ' only defers its own failure', async t => {
  const { start, bridge, manager, pump } = withTicketGateway(t);
  const first = await start('first'), second = await start('second');
  for (const work of [first, second]) work.ticket.assignments.push({ id: work.ticket.id + '-attempt', state: 'running',
    report: { state: 'failed', summary: '检查中断', at: origin().at } });
  await pump.tick(); await bridge.sync();
  const conversationId = origin().conversationId;
  const reserve = () => bridge.ledger.reserve(conversationId, 1, 'session');
  const batch = reserve();
  const read = manager.gateway;
  if (unavailable === 'link') {
    bridge.db.prepare('DELETE FROM works WHERE work_ref=?').run(first.workRef);
  } else {
    bridge.db.prepare('UPDATE works SET owner=? WHERE work_ref=?').run('offline', first.workRef);
    manager.gateway = (owner, request) => {
      if (owner === 'offline') throw new Error('owner is offline');
      return read(owner, request);
    };
  }
  assert.equal(await bridge.reviewDelivery(batch), false);
  const current = reserve();
  assert.deepEqual(current.events.map(event => event.workRef), [second.workRef]);
  assert.equal(await bridge.reviewDelivery(current), true);
  bridge.ledger.saveDelivery({ ...current, state: 'projected' });
  await bridge.ledger.reviewHeld(conversationId, page => bridge.reviewFailures(page));
  assert.equal(reserve(), undefined);
  if (unavailable === 'owner') bridge.db.prepare('UPDATE works SET owner=? WHERE work_ref=?').run('root', first.workRef);
  else bridge.rememberWork(first.workRef, 'root', conversationId);
  await bridge.ledger.reviewHeld(conversationId, page => bridge.reviewFailures(page));
  const restored = reserve();
  assert.deepEqual(restored.events.map(event => event.workRef), [first.workRef]);
  assert.equal(await bridge.reviewDelivery(restored), true);
});

test('cached predecessor links stop at eight hops across mixed owner snapshots, sync and restart', async t => {
  const f = fixture(t);
  const get = f.manager.gateway, snapshots = new Map();
  f.manager.gateway = async (owner, op) => {
    if (op.operation === 'query') return { ...snapshots.get(op.input.workRef), status: 'stopped', canSubmit: false };
    if (op.operation === 'events') {
      const page = await get(owner, op);
      return { ...page, works: page.works.map(work => ({ ...work, ...snapshots.get(work.workRef) })) };
    }
    return get(owner, op);
  };
  const links = [];
  let previous;
  for (let i = 1; i <= 11; i++) {
    const result = await f.bridge.submit(request(), origin('hop-' + i, undefined, { selectedWorkRef: previous }));
    assert.equal(result.status, 'queued');
    const { workRef } = result;
    const ticketId = 't-' + i, url = '/jarvis/api/system/root/artifacts/' + ticketId + '/@version/a-' + i + '/' + 'b'.repeat(64) + '/file';
    links.push({ title: ticketId, instanceId: 'root', ticketId, assignmentId: 'a-' + i,
      version: { path: 'file', size: 1, sha256: 'b'.repeat(64) }, url, downloadUrl: url + '?download=1' });
    const expected = links.slice(-9);
    snapshots.set(workRef, { workRef, ...(i % 2 ? { artifacts: expected, inheritedArtifactCount: expected.length - 1 } : { artifacts: [links.at(-1)] }) });
    const projection = await f.bridge.get(workRef);
    assert.deepEqual(projection.artifacts.map(a => a.ticketId), expected.map(a => a.ticketId), 'hop ' + i);
    f.state.events.push({ cursor: i, id: 'e-' + i, semanticKey: 'event-' + i, conversationId: origin().conversationId,
      workRef, kind: 'result', text: 'result', at: origin().at, actionable: true });
    previous = workRef;
  }
  await f.bridge.sync();
  await f.bridge.close();
  const reopened = f.create();
  assert.deepEqual(reopened.artifactsFor(previous), links.slice(-9));
});

test('pre-upgrade cumulative artifact rows retain direct files without re-exporting the ninth ancestor', async t => {
  const { bridge, create } = fixture(t);
  const legacy = [], ref = i => 'JW-legacy-' + i;
  for (let i = 1; i <= 11; i++) {
    bridge.rememberWork(ref(i), 'root', origin().conversationId);
    if (i > 1) bridge.db.prepare('INSERT INTO predecessors VALUES (?,?)').run(ref(i), ref(i - 1));
    const url = '/jarvis/api/system/root/artifacts/t-' + i + '/file';
    legacy.push({ title: 't-' + i, url, downloadUrl: url + '?download=1' });
    bridge.db.prepare('INSERT INTO artifacts VALUES (?,?)').run(ref(i), JSON.stringify(legacy));
  }
  await bridge.close();
  const reopened = create();
  assert.deepEqual(reopened.artifactsFor(ref(11)), legacy.slice(-9));
  reopened.rememberArtifacts(ref(10), 'root', legacy.slice(1, 10), 8);
  assert.deepEqual(reopened.artifactsFor(ref(11)), legacy.slice(-9));
  reopened.rememberWork('JW-foreign', 'root', 'other-conversation');
  reopened.db.prepare('INSERT INTO predecessors VALUES (?,?)').run('JW-foreign', ref(10));
  assert.deepEqual(reopened.artifactsFor('JW-foreign'), []);
});

test('resolveMatterSubmission readOnly reads terminated consumption without IPC or retiring rows', async t => {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'org-gw-readonly-')));
  const stateDir = join(rootDir, 'instances', 'root', 'state');
  mkdirSync(stateDir, { recursive: true });
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(stateDir, 'jarvis-gateway.sqlite'), identity);
  let ipcCalls = 0;
  const manager = {
    instances: new Map([['root', { config: { instanceId: 'root', stateDir } }]]),
    status: () => ({ instances: [{ instanceId: 'root', phase: 'running' }] }),
    async gateway(_owner, op) {
      ipcCalls++;
      if (op.operation === 'workAvailability') throw new Error('workAvailability IPC must not run in readOnly mode');
      return null;
    },
  };
  const readyBinding = () => ({ status: 'ready', conversationId: 'conv-ro', dshSessionId: 'sess-ro', generation: 1 });
  const bridge = new OrganizationGateway({ dataFile: join(rootDir, 'bridge.sqlite'), manager,
    legacy: () => undefined, binding: readyBinding });
  t.after(async () => { await bridge.close(); ledger.close(); rmSync(rootDir, { recursive: true, force: true }); });

  bridge.rememberWork('JW-ro', 'root', 'conv-ro', 'Work');
  const cmdBinding = { conversationId: 'conv-ro', sessionId: 'sess-ro', generation: 1 };
  assert.equal(await bridge.resolveMatterSubmission(
    { sent: { userMessageId: 'matter-control:missing' }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  ), undefined);
  assert.equal(bridge.db.prepare('SELECT count(*) n FROM retired_matter_controls').get().n, 0);
  assert.equal(ipcCalls, 0);

  const at = '2026-12-30T10:00:00.000Z';
  const origTurn = { conversationId: 'conv-ro', source: 'user', userMessageId: 'init-ro', text: 'Work', at, generation: 1, sessionId: 'sess-ro' };
  const origId = commandId(identity, origTurn);
  ledger.enqueue({ id: origId, workRef: 'JW-ro', triggerId: 'jarvis:' + origId, threadId: origId, identity, hash: 'h0',
    operation: 'new', receivedAt: at, summary: 'Work', quote: 'Work', references: [], origin: origTurn });
  ledger.settle(origId, { commandId: origId, payloadHash: 'h0', triggerId: 'jarvis:' + origId, outcome: 'applied', ticketId: 'ticket-ro', at });

  const missingTurn = { conversationId: 'conv-ro', source: 'user', userMessageId: 'matter-control:row-missing',
    text: '停止这项工作。', at, selectedWorkRef: 'JW-ro', generation: 1, sessionId: 'sess-ro' };
  bridge.db.prepare('INSERT INTO operations VALUES (?,?)').run(missingTurn.userMessageId, 'root');
  assert.equal(await bridge.resolveMatterSubmission(
    { sent: { userMessageId: missingTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  ), undefined);
  assert.equal(bridge.db.prepare('SELECT count(*) n FROM retired_matter_controls').get().n, 0);
  assert.equal(ipcCalls, 0);

  const deadTurn = { conversationId: 'conv-ro', source: 'user', userMessageId: 'matter-control:dead-1',
    text: '停止这项工作。', at, selectedWorkRef: 'JW-ro', generation: 1, sessionId: 'sess-ro' };
  const deadId = commandId(identity, deadTurn);
  ledger.enqueue({ id: deadId, workRef: 'JW-ro', triggerId: 'jarvis:' + deadId, threadId: deadId, identity, hash: 'h-dead',
    operation: 'stop', receivedAt: at, summary: '停止', quote: deadTurn.text, references: [],
    target: { token: 'tok', workRef: 'JW-ro', ticketId: 'ticket-ro', revision: 1, decisionId: 'dec-1', ended: false },
    origin: deadTurn });
  ledger.settle(deadId, { commandId: deadId, payloadHash: 'h-dead', triggerId: 'jarvis:' + deadId,
    outcome: 'unavailable', reason: 'Assessment timed out', at });
  bridge.db.prepare('INSERT INTO operations VALUES (?,?)').run(deadTurn.userMessageId, 'root');

  const found = await bridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  );
  assert.equal(found?.status, 'found');
  assert.equal(found?.owner, 'root');
  assert.equal(found?.stored?.consumption?.outcome, 'unavailable');
  assert.equal(found?.stored?.consumption?.reason, 'Assessment timed out');
  assert.equal(bridge.db.prepare('SELECT count(*) n FROM retired_matter_controls').get().n, 0);
  assert.equal(ipcCalls, 0);

  // submitting in-flight / binding mismatch / metadata identity mismatch / corrupt DB return undefined in readOnly mode.
  bridge.submitting.add(deadTurn.userMessageId);
  assert.equal(await bridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  ), undefined);
  bridge.submitting.delete(deadTurn.userMessageId);

  assert.equal(await bridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: { ...cmdBinding, conversationId: 'conv-other' }, workRef: 'JW-ro' },
    { readOnly: true },
  ), undefined);

  // transport: 'rejected' without consumption is also returned by readOnly lookup.
  const rejTurn = { conversationId: 'conv-ro', source: 'user', userMessageId: 'matter-control:rej-tx',
    text: '停止这项工作。', at, selectedWorkRef: 'JW-ro', generation: 1, sessionId: 'sess-ro' };
  const rejId = commandId(identity, rejTurn);
  ledger.enqueue({ id: rejId, workRef: 'JW-ro', triggerId: 'jarvis:' + rejId, threadId: rejId, identity, hash: 'h-rej',
    operation: 'stop', receivedAt: at, summary: '停止', quote: rejTurn.text, references: [],
    target: { token: 'tok', workRef: 'JW-ro', ticketId: 'ticket-ro', revision: 1, decisionId: 'dec-1', ended: false },
    origin: rejTurn });
  ledger.reject(rejId, 'Gateway rejected', { id: 'ev-gw-rej', semanticKey: 'ev-gw-rej', workRef: 'JW-ro',
    conversationId: 'conv-ro', kind: 'failure', text: 'failed', at, actionable: true });
  bridge.db.prepare('INSERT INTO operations VALUES (?,?)').run(rejTurn.userMessageId, 'root');
  const foundRej = await bridge.resolveMatterSubmission(
    { sent: { userMessageId: rejTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  );
  assert.equal(foundRej?.status, 'found');
  assert.equal(foundRej?.stored?.transport, 'rejected');

  // Coexisting retired_matter_controls + operations returns found under readOnly: true, while readOnly: false returns not_submitted.
  bridge.db.prepare('INSERT OR IGNORE INTO retired_matter_controls VALUES (?)').run(deadTurn.userMessageId);
  assert.equal((await bridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  ))?.status, 'found');
  assert.deepEqual(await bridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
  ), { status: 'not_submitted' });

  // adoptedRoot uses directLedger directly in readOnly: true even without manager.instances.
  const adoptedBridge = new OrganizationGateway({ dataFile: join(rootDir, 'adopted-bridge.sqlite'),
    manager: { instances: new Map(), status: () => ({ instances: [] }) },
    adoptedRoot: { stateDir, identity }, binding: readyBinding });
  t.after(async () => { await adoptedBridge.close(); });
  adoptedBridge.db.prepare('INSERT OR IGNORE INTO operations VALUES (?,?)').run(deadTurn.userMessageId, 'root');
  const foundDirect = await adoptedBridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  );
  assert.equal(foundDirect?.status, 'found');
  assert.equal(foundDirect?.stored?.consumption?.outcome, 'unavailable');

  // Legacy path reads legacy ledger in readOnly: true and absorbs legacy() throws cleanly.
  const legIdentity = { deploymentId: 'legacy', principalId: 'human' };
  const legLedger = new GatewayLedger(join(rootDir, 'legacy-ro.sqlite'), legIdentity);
  t.after(() => legLedger.close());
  let legacyThrows = false;
  const legBridge = new OrganizationGateway({ dataFile: join(rootDir, 'leg-bridge.sqlite'),
    manager: { instances: new Map(), status: () => ({ instances: [] }) },
    legacy: () => { if (legacyThrows) throw new Error('legacy unavailable'); return { ledger: legLedger, identity: legIdentity }; },
    binding: readyBinding });
  t.after(async () => { await legBridge.close(); });
  const legInit = { conversationId: 'conv-ro', source: 'user', userMessageId: 'init-leg', text: 'Work', at, generation: 1, sessionId: 'sess-ro' };
  const legInitId = commandId(legIdentity, legInit);
  legLedger.enqueue({ id: legInitId, workRef: 'JW-leg', triggerId: 'jarvis:' + legInitId, threadId: legInitId, identity: legIdentity,
    hash: 'hl0', operation: 'new', receivedAt: at, summary: 'Work', quote: 'Work', references: [], origin: legInit });
  legLedger.settle(legInitId, { commandId: legInitId, payloadHash: 'hl0', triggerId: 'jarvis:' + legInitId, outcome: 'applied', ticketId: 't-leg', at });
  const legDead = { conversationId: 'conv-ro', source: 'user', userMessageId: 'matter-control:leg-dead',
    text: '停止这项工作。', at, selectedWorkRef: 'JW-leg', generation: 1, sessionId: 'sess-ro' };
  const legDeadId = commandId(legIdentity, legDead);
  legLedger.enqueue({ id: legDeadId, workRef: 'JW-leg', triggerId: 'jarvis:' + legDeadId, threadId: legDeadId, identity: legIdentity,
    hash: 'hl-dead', operation: 'stop', receivedAt: at, summary: '停止', quote: legDead.text, references: [],
    target: { token: 'tok-l', workRef: 'JW-leg', ticketId: 't-leg', revision: 1, decisionId: 'dec-l', ended: false }, origin: legDead });
  legLedger.settle(legDeadId, { commandId: legDeadId, payloadHash: 'hl-dead', triggerId: 'jarvis:' + legDeadId, outcome: 'denied', at });
  legBridge.rememberWork('JW-leg', 'legacy', 'conv-ro', 'Work');
  legBridge.db.prepare('INSERT INTO operations VALUES (?,?)').run(legDead.userMessageId, 'legacy');
  const foundLeg = await legBridge.resolveMatterSubmission(
    { sent: { userMessageId: legDead.userMessageId }, binding: cmdBinding, workRef: 'JW-leg' },
    { readOnly: true },
  );
  assert.equal(foundLeg?.status, 'found');
  assert.equal(foundLeg?.owner, 'legacy');
  assert.equal(foundLeg?.stored?.consumption?.outcome, 'denied');
  legacyThrows = true;
  assert.equal(await legBridge.resolveMatterSubmission(
    { sent: { userMessageId: legDead.userMessageId }, binding: cmdBinding, workRef: 'JW-leg' },
    { readOnly: true },
  ), undefined);

  // metadata.identity mismatch & unreadable owner DB return undefined instead of throwing in readOnly: true.
  const altBridge = new OrganizationGateway({ dataFile: join(rootDir, 'alt-bridge.sqlite'),
    manager: { instances: new Map([['root', { config: { instanceId: 'root', stateDir } }]]), status: () => ({ instances: [] }) },
    adoptedRoot: { stateDir: join(rootDir, 'missing-adopted'), identity: { deploymentId: 'other', principalId: 'local-user' } },
    binding: readyBinding });
  t.after(async () => { await altBridge.close(); });
  // Trigger fallback to file DB check by closing directLedger and verifying metadata mismatch returns undefined:
  altBridge.directLedger.close();
  altBridge.directLedger = undefined;
  altBridge.rememberWork('JW-ro', 'root', 'conv-ro', 'Work');
  altBridge.db.prepare('INSERT INTO operations VALUES (?,?)').run(deadTurn.userMessageId, 'root');
  assert.equal(await altBridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  ), undefined);

  const missingDirBridge = new OrganizationGateway({ dataFile: join(rootDir, 'miss-bridge.sqlite'),
    manager: { instances: new Map([['root', { config: { instanceId: 'root', stateDir: join(rootDir, 'no-such-dir') } }]]), status: () => ({ instances: [] }) },
    legacy: () => undefined, binding: readyBinding });
  t.after(async () => { await missingDirBridge.close(); });
  missingDirBridge.rememberWork('JW-ro', 'root', 'conv-ro', 'Work');
  missingDirBridge.db.prepare('INSERT INTO operations VALUES (?,?)').run(deadTurn.userMessageId, 'root');
  assert.equal(await missingDirBridge.resolveMatterSubmission(
    { sent: { userMessageId: deadTurn.userMessageId }, binding: cmdBinding, workRef: 'JW-ro' },
    { readOnly: true },
  ), undefined);

  assert.deepEqual(await bridge.resolveMatterSubmission(
    { sent: { userMessageId: 'matter-control:missing' }, binding: cmdBinding, workRef: 'JW-ro' },
  ), { status: 'not_submitted' });
  assert.equal(bridge.db.prepare('SELECT count(*) n FROM retired_matter_controls').get().n, 2);
});
