import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayLedger, key } from '../lib/jarvis-gateway.js';
import { Store as TicketStore } from '../lib/process-runtime.js';
import { Store } from './store.mjs';
import { recordWorkerDecisions, workMatterLookup, readProjectsMattersView } from './projects-matters.mjs';
import { JarvisGateway } from './dsh/gateway.mjs';
import { JarvisRuntime } from './dsh/runtime.mjs';
import { ensureWorkMatterLinks, projectWorkMatterIds } from './dsh/work-matter-ledger.mjs';

const at = '2026-12-24T04:00:00.000Z', workRef = 'JW-original';
function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sj-matter-decisions-'));
  const configs = ['root', 'studio'].map(instanceId => ({ instanceId, stateDir: join(dir, instanceId) }));
  const [root, studio] = configs.map(({ stateDir }) => {
    mkdirSync(stateDir);
    return new TicketStore(join(stateDir, 'orchestrator.sqlite'));
  });
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const gateway = new GatewayLedger(join(configs[0].stateDir, 'jarvis-gateway.sqlite'), identity);
  const file = join(dir, 'jarvis.sqlite');
  const state = { store: new Store(file), file, root, studio, configs, gateway };
  t.after(() => {
    state.store.close();
    gateway.close();
    studio.close();
    root.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const command = { id: 'command', hash: 'hash', operation: 'new', workRef, triggerId: 'trigger', threadId: 'thread',
    identity, receivedAt: at, summary: '核实报告', quote: '核实报告', references: [],
    origin: { conversationId: 'conv', userMessageId: 'message', source: 'user', text: '核实报告', at } };
  gateway.enqueue(command);
  gateway.settle(command.id, { commandId: command.id, triggerId: command.triggerId, payloadHash: command.hash,
    outcome: 'applied', ticketId: 'original', at });
  const ticket = { id: 'original', decisionId: 'review', title: '核实报告', channels: [], inputs: [], undelivered: [],
    origin: { triggerId: 'trigger', triggerIds: ['trigger'] }, createdAt: at, updatedAt: at,
    assignments: [{ id: 'previous', state: 'ended', createdAt: at, endedAt: at }, { id: 'later', state: 'running', createdAt: at }] };
  root.tickets.save(ticket);
  const edge = { parentTicketId: 'original', parentDecisionId: 'review', parentAssignmentId: 'previous', delegationId: 'delegated' };
  root.set('process-delegation:out:' + key('original', 'previous'),
    { request: { ...edge, targetInstanceId: 'studio' }, snapshot: { ticketId: 'child' } });
  studio.tickets.save({ ...ticket, id: 'child', mandate: { basis: { via: 'delegation', delegation: { ...edge, parentInstanceId: 'root' } } } });
  const matters = ['alpha', 'beta', 'foreign'].map(id => ({ id, title: '报告', status: 'done',
    createdAt: at, conversationId: id === 'foreign' ? 'other' : 'conv', workRefs: [workRef, 'JW-later'], activeWorkRef: 'JW-later' }));
  state.store.save('projects-matters', 0, { matters, projects: [], trash: [] });
  return state;
}
function decision(n, instanceId = 'studio', ticketId = 'child', assignmentId = 'previous') {
  const row = { instanceId, ticketId, assignmentId, tier: 'L1', actorRole: 'department', actorName: '研发部', at,
    title: '第' + n + '项', situation: '存在两种方案', options: ['独立核实', '等待复查'], chosen: '独立核实',
    rationale: '保留来源和证据', evidence: 'evidence-' + n };
  return { ...row, id: 'dec-' + key('worker-decision', instanceId, ticketId, assignmentId,
    row.title, row.situation, JSON.stringify(row.options), row.chosen, row.rationale, row.evidence) };
}

test('live L1 events reach every linked matter exactly once after a successor takes over', t => {
  const { store } = fixture(t);
  assert.deepEqual(store.mattersForWork(workRef, 'conv'), ['alpha', 'beta']);
  const entry = decision(1);
  recordWorkerDecisions(store, workRef, 'conv', [entry]);
  assert.equal(store.projectMatterDecisions(workRef, 'conv', [entry]), 0);
  assert.equal(store.matterDecisions('foreign').length, 0);
  for (const id of ['alpha', 'beta']) {
    const [saved] = store.matterDecisions(id);
    assert.equal(saved.id, entry.id);
    assert.equal(saved.workRef, workRef);
    assert.deepEqual(saved.producer, { instanceId: 'studio', ticketId: 'child', assignmentId: 'previous' });
  }
  assert.throws(() => store.atomic(() => {
    store.projectMatterDecisions(workRef, 'conv', [decision(2)]);
    throw new Error('abort');
  }), /abort/);
  assert.equal(store.matterDecisions('beta').length, 1);
});

test('a late decision repairs all prior links in the same transaction or rolls back the entire callback', t => {
  const { store, file } = fixture(t);
  store.initializeSessionBinding();
  const gateway = new JarvisGateway({ store, ctx: {} });
  gateway.connectOrganization(undefined, file + '.bridge');
  t.after(() => gateway.organization.close());
  const removeLinks = () => store.db.prepare('DELETE FROM work_matter_links WHERE work_ref=? AND conversation_id=?')
    .run(workRef, 'conv');
  removeLinks();
  assert.throws(() => ensureWorkMatterLinks(store, workRef, 'conv'), /transaction/);
  const entry = decision(50);
  const notify = () => gateway.organization.onWorkerDecisions(workRef, 'conv', [entry]);
  const previous = store.setting('projects-matters');
  const method = t.mock.method(store, 'projectMatterDecisions', () => { throw new Error('projection failed'); });
  assert.throws(notify, /projection failed/);
  assert.deepEqual(store.mattersForWork(workRef, 'conv'), []);
  assert.deepEqual(store.setting('projects-matters'), previous);
  assert.equal(store.matterDecisions('alpha').length, 0);
  method.mock.restore();
  notify();
  notify();
  assert.deepEqual(store.mattersForWork(workRef, 'conv'), ['alpha', 'beta']);
  for (const id of ['alpha', 'beta']) assert.deepEqual(store.matterDecisions(id).map(row => row.id), [entry.id]);
  assert.equal(store.matterDecisions('foreign').length, 0);
  const { revision, value } = store.setting('projects-matters');
  for (const matter of value.matters) matter.workRefs = ['JW-later'];
  store.save('projects-matters', revision, value);
  gateway.organization.onWorkerDecisions(workRef, 'conv', [decision(51)]);
  assert.equal(store.matterDecisions('alpha').length, 2);
  assert.equal(store.matterDecisions('beta').length, 2);
  const lookup = workMatterLookup(store);
  assert.deepEqual(lookup.all(workRef, 'conv').map(m => m.id), ['alpha', 'beta']);
  assert.equal(lookup(workRef, 'conv'), null);
  assert.equal(lookup(workRef, 'other').id, 'foreign');
});

test('receipt restoration and chat projections preserve all same-conversation owners without changing the selection', async t => {
  const { store } = fixture(t);
  const { conversationId } = store.initializeSessionBinding();
  const { revision, value } = store.setting('projects-matters');
  for (const matter of value.matters) if (matter.id !== 'foreign') matter.conversationId = conversationId;
  store.save('projects-matters', revision, value);
  store.db.prepare('DELETE FROM work_matter_links WHERE conversation_id=?').run(conversationId);
  const runtime = { store, dispatchFromLedger: () => assert.fail('linked work already has owners') };
  const restore = () => JarvisRuntime.prototype.restoreMatterReceipts.call(runtime, {}, {
    events: [{ workRef }, { workRef: 'JW-later' }, { workRef: 'JW-later', conversationId: 'other' }], conversationId });
  restore();
  restore();
  const original = { conversationId, selectedWorkRef: 'JW-later', workRefs: [workRef], gatewayReceipts: [{ workRef }] };
  const [turn] = projectWorkMatterIds(store, [original]);
  assert.deepEqual(turn.matterIds, ['alpha', 'beta']);
  assert.deepEqual(turn.gatewayReceipts[0].matterIds, turn.matterIds);
  assert.equal(turn.selectedWorkRef, 'JW-later');
  assert.equal(original.matterIds, undefined);
  const view = await readProjectsMattersView(store);
  assert.deepEqual(view.matters.find(m => m.id === 'beta').matterIds, turn.matterIds);
  assert.deepEqual(view.matters.find(m => m.id === 'foreign').matterIds, ['foreign']);
});

test('a report arriving before a link is retained for the original conversation only', t => {
  const { store } = fixture(t);
  const entry = decision(3);
  assert.equal(store.projectMatterDecisions('JW-early', 'conv', [entry]), 0);
  const { value, revision } = store.setting('projects-matters');
  for (const item of value.matters) item.workRefs.unshift('JW-early');
  store.save('projects-matters', revision, value);
  assert.equal(store.projectMatterDecisions('JW-early', 'conv', [entry]), 0);
  assert.equal(store.matterDecisions('alpha')[0].id, entry.id);
  assert.equal(store.matterDecisions('beta')[0].id, entry.id);
  assert.equal(store.matterDecisions('foreign').length, 0);
});

test('rebuild locates 47 fixture decisions in read-only ticket stores across generations and survives restart', t => {
  const f = fixture(t);
  const entries = Array.from({ length: 46 }, (_, i) => decision(i));
  f.studio.set('worker-decisions:child', entries);
  f.root.set('worker-decisions:original', [decision(47, 'root', 'original')]);
  const { revision, value } = f.store.setting('projects-matters');
  for (const matter of value.matters) matter.workRefs = ['JW-later'];
  f.store.save('projects-matters', revision, value);
  const before = f.studio.db.prepare('SELECT * FROM kv').all();
  f.store.close();
  f.store = new Store(f.file);
  const manager = { instances: new Map(f.configs.map(config => [config.instanceId, { config }])) };
  assert.deepEqual(f.store.rebuildMatterDecisions(manager), { scanned: 47, projected: 94, unresolved: [] });
  assert.deepEqual(f.store.rebuildMatterDecisions(manager), { scanned: 47, projected: 0, unresolved: [] });
  assert.deepEqual(f.studio.db.prepare('SELECT * FROM kv').all(), before);
  assert.equal(f.store.matterDecisions('foreign').length, 0);
  for (const id of ['alpha', 'beta']) {
    const saved = f.store.matterDecisions(id);
    assert.equal(saved.length, 47);
    for (const item of entries) assert.ok(saved.some(row => row.id === item.id && row.evidence === item.evidence));
  }
});

test('rebuild retains unmatched evidence and never assigns a child to a different parent or conversation', t => {
  const f = fixture(t);
  const forged = { ...decision(1), chosen: '篡改方案' };
  const rows = [forged, decision(2, 'studio', 'child', 'missing'), decision(3)];
  f.studio.set('worker-decisions:child', rows);
  f.root.set('process-delegation:out:' + key('original', 'previous'), { request: { delegationId: 'wrong' } });
  const report = f.store.rebuildMatterDecisions(f.configs);
  assert.equal(report.unresolved.length, 3);
  assert.equal(report.projected, 0);
  const evidence = f.store.db.prepare('SELECT evidence,reason FROM matter_decision_issues').all();
  assert.equal(evidence.length, 3);
  for (const item of rows) assert.ok(evidence.some(row => row.reason && JSON.parse(row.evidence).row.id === item.id));
  assert.equal(f.store.matterDecisions('alpha').length, 0);
});
