/** Real business and management processes, temporary Core stores, controlled native sessions. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SystemControl } from './control.mjs';
import { ProcessManager } from './manager.mjs';
import { controlledNativeFactory, reviewDelegatedResult } from './controlled-native-fixture.mjs';

async function until(check) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await delay(30); }
  assert.fail('Expected business lifecycle transition did not occur');
}

const idle = () => ({ busy: false, work: [], fingerprint: 'idle' });
const model = { provider: 'controlled', model: 'lifecycle' };
function ports(onTurn, onCancel = () => {}) {
  const native = controlledNativeFactory(onTurn);
  const nativeFactory = (config, peer, options) => {
    const host = native.factory(config, peer, options), handler = host.wire.handler;
    host.wire.handler = (method, input, signal) => {
      if (method === 'cancel') onCancel(config.instanceId);
      return handler(method, input, signal);
    };
    host.capabilityActivity = idle;
    return host;
  };
  const bridgeFactory = (config, onTool) => ({
    async run(input) {
      if (input.sessionKey === 'jarvis') return { text: 'x'.repeat(90000), status: 'complete' };
      assert.match(input.sessionKey, /^delegation(?:-retry)?:/);
      await onTool({ ...input, name: 'delegation_prepare', args: { summary: 'Check the original bounded file.' } });
      return { status: 'complete', text: 'Prepared.' };
    },
    async cancel() {}, async close() {}, setCapabilityHold() {}, capabilityActivity: idle,
  });
  return { native, managerOptions: { nativeFactory, bridgeFactory } };
}

async function submit(manager, id = 'root') {
  const text = 'Check the original bounded file.';
  return manager.gateway(id, { operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
    origin: { conversationId: `controlled:${id}`, userMessageId: 'message', text, at: new Date().toISOString(), source: 'user' } });
}

async function route(input, tool, target) {
  const result = await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: input.trigger_id, title: input.text,
    worktree_name: 'check-file', acknowledgement: 'Accepted bounded task.', ...(target && { target_instance_id: target }) }] });
  assert.equal(result.results[0].decision, 'accept');
}

async function organization(t, { pauseRouter = false, pauseWorker = false, startChild = false } = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), 'delegation-recovery-'));
  const router = Promise.withResolvers(), worker = Promise.withResolvers(), cancelled = Promise.withResolvers();
  const { native, managerOptions } = ports(async ({ config, text, policy, tool }) => {
    if (pauseWorker && policy.role === 'worker' && text.startsWith('The host restarted during this ticket.')) {
      return tool('orchestrator_report', { state: 'ready', summary: 'Verified after restart.' });
    }
    if (!text.startsWith('{')) return;
    const input = JSON.parse(text);
    if (policy.role === 'orchestrator' && input.kind === 'candidate') {
      if (config.instanceId === 'child' && pauseRouter) {
        pauseRouter = false;
        router.resolve();
        await cancelled.promise;
        return;
      }
      return route(input, tool, config.instanceId === 'root' ? 'child' : undefined);
    }
    if (policy.role === 'orchestrator' && input.kind === 'result_review') {
      return reviewDelegatedResult(tool, input, ({ summary }) => assert.equal(summary, 'Verified after restart.'));
    }
    if (policy.role === 'worker' && input.ticket_id) {
      if (pauseWorker) {
        worker.resolve(input.ticket_id);
        await cancelled.promise;
      } else await tool('orchestrator_report', { state: 'ready', summary: 'Verified after restart.' });
    }
  }, id => { if (id === 'child') cancelled.resolve(); });
  const open = () => new SystemControl({}, { rootDir, autoWakeChildren: true, defaultModel: model,
    validateModel: async value => value.provider === model.provider && value.model === model.model, managerOptions });
  let control = open();
  t.after(async () => {
    cancelled.resolve();
    await control.close();
    rmSync(rootDir, { recursive: true, force: true });
    assert.deepEqual(native.errors, []);
  });
  const initial = await control.get({ view: 'topology' });
  const rootNode = { ...initial.nodes[0], concurrency: 1, workerTools: ['read'] };
  const childNode = { id: 'child', parent: 'root', kind: 'instance', name: 'Child', brainName: 'Reader', description: 'Read files',
    capabilities: 'Read', concurrency: 1, workerTools: ['read'], workspace: '', model };
  const saved = await control.save({ revision: initial.revision, nodes: [rootNode, childNode] });
  const act = (id, action) => control.action(id, action, saved.revision, { view: 'topology' });
  await act('root', 'start');
  if (startChild) await act('child', 'start');
  const reopen = async () => {
    control = open();
    await control.initialization;
    return control;
  };
  return { rootDir, control, reopen, act, router, worker, native, manager: control.manager, child: control.manager.instance('child') };
}

test('a lifecycle cancellation before close leaves active work untouched and restart delivers exactly one recovery note', { timeout: 45000 }, async t => {
  const { manager, control, worker, native, child, reopen } = await organization(t, { pauseWorker: true });
  await submit(manager);
  const ticketId = await worker.promise;
  const sessionId = `worker-${ticketId}`, owner = native.instances.get('child');
  const [original] = (await manager.state('child')).tickets.find(ticket => ticket.id === ticketId).assignments;
  assert.equal(original.state, 'running');
  const order = [], call = child.peer.call.bind(child.peer), handler = child.native.wire.handler;
  child.peer.call = async (method, input, ...args) => {
    if (method === 'close' && input.suspendInFlight) order.push('close');
    const value = await call(method, input, ...args);
    if (method === 'lifecycle.stopping') order.push('fenced');
    return value;
  };
  child.native.wire.handler = (method, input, signal) => {
    if (method === 'cancel' && input.sessionId === sessionId && owner.sessions.get(sessionId).status === 'running') order.push('cancel');
    return handler(method, input, signal);
  };
  await control.close();
  assert.deepEqual(order, ['fenced', 'cancel', 'close']);
  const idle = owner.journal.map(row => row.event).filter(event => event.kind === 'status' && event.sessionId === sessionId && event.status === 'idle');
  assert.deepEqual(idle, [{ kind: 'status', sessionId, status: 'idle', cancelled: true, lifecycleStopping: true }]);
  assert.equal([...owner.deliveries.values()].some(row => row.input.text.includes('"kind":"worker_report"')), false);
  const db = new DatabaseSync(join(child.config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
  try {
    const suspended = JSON.parse(db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId).value);
    assert.deepEqual(suspended.assignments, [original]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM effect WHERE kind='relay' AND value LIKE '%worker_report%'").get().n, 0);
  } finally { db.close(); }
  const restored = await reopen();
  await until(async () => (await restored.manager.state('root')).tickets[0]?.ended?.outcome === 'completed');
  const recovered = (await restored.manager.state('child')).tickets.find(ticket => ticket.id === ticketId);
  assert.equal(recovered.assignments.length, 2);
  assert.equal(recovered.assignments[0].endedReason, 'hostRestarted');
  assert.equal(recovered.assignments[1].report.state, 'ready');
  const notes = recovered.inputs.filter(input => input.kind === 'text' && input.text.startsWith('The host restarted during this ticket.'));
  assert.equal(notes.length, 1);
  assert.equal(recovered.undelivered.includes(notes[0].id), false);
  assert.equal([...owner.deliveries.values()].filter(row => row.input.text.includes(notes[0].text) && row.state === 'acknowledged').length, 1);
});

test('a routed submit without a ticket restores its owner and the original Router decision after suspension', { timeout: 45000 }, async t => {
  const { control, manager, child, router, reopen } = await organization(t, { pauseRouter: true });
  await submit(manager);
  await router.promise;
  const before = await manager.state('child'), parent = await manager.state('root');
  assert.equal(before.tickets.length, 0);
  assert.equal(before.delegations.incoming[0].status, 'pending');
  const request = { ...parent.delegations.outgoing[0].request, operation: 'query' };
  await control.close();
  assert.equal(control.hasInFlightWork('child'), true);
  assert.equal(manager.hasPendingIncomingDelegation(child, request), true);
  assert.equal(manager.hasPendingIncomingDelegation(child, { ...request, parentAssignmentId: 'other-assignment' }), false);
  // Model an assessment with its full active window already consumed at shutdown.
  // Only age the fixture's inactive evaluation. Recovery must run Core's own retry.
  const db = new DatabaseSync(join(child.config.stateDir, 'orchestrator.sqlite'));
  try {
    const row = db.prepare('SELECT key,value FROM thread WHERE active=1').get();
    const thread = JSON.parse(row.value);
    assert.ok(thread.evaluating.delivered && thread.evaluating.pausedAt);
    thread.evaluating.deadline = thread.evaluating.pausedAt;
    db.prepare('UPDATE thread SET value=? WHERE key=?').run(JSON.stringify(thread), row.key);
  } finally { db.close(); }
  writeFileSync(join(manager.rootDir, 'processes.json'), '{');
  const restored = await reopen();
  assert.equal(restored.manager.instance('child').phase, 'running');
  await until(async () => (await restored.manager.state('root')).tickets[0]?.ended?.outcome === 'completed');
  const result = await restored.manager.state('child');
  assert.equal(result.tickets.length, 1);
  assert.equal(result.delegations.incoming[0].delegationId, request.delegationId);
  const receiver = restored.manager.instance('child'), sender = restored.manager.instance('root');
  assert.equal(restored.manager.hasPendingIncomingDelegation(receiver, request), false);
  const timer = receiver.businessIdleTimer;
  assert.equal((await restored.manager.delegate(sender, sender.generation, request)).status, 'completed');
  assert.equal(receiver.businessIdleTimer, timer, 'passive polling must not keep a finished sibling awake');
});

test('terminal queries after a host restart recheck the binding without opening management, but stop opens it', { timeout: 45000 }, async t => {
  const { control, manager, reopen, act } = await organization(t, { startChild: true });
  await submit(manager);
  await until(async () => (await manager.state('root')).tickets[0]?.ended?.outcome === 'completed');
  const [binding] = (await manager.state('root')).delegations.outgoing;
  const request = { ...binding.request, operation: 'query', text: undefined };
  const expected = await manager.instance('child').peer.call('lifecycle.delegation', { sourceInstanceId: 'root', request });
  assert.equal(expected.status, 'completed');
  await control.close();

  const restored = await reopen(), current = restored.manager;
  const parent = current.instance('root'), child = current.instance('child');
  assert.equal(child.phase, 'stopped');
  assert.equal(child.generation, 0);
  assert.equal(child.sleepReason, undefined);
  assert.equal(child.explicitlyStopped, false);
  assert.equal(child.management, undefined);
  const opens = [];
  current.observeProcesses((item, _process, kind) => { if (item === child) opens.push(kind); });
  const query = (changes = {}) => current.delegate(parent, parent.generation, { ...request, ...changes });
  for (let i = 0; i < 5; i++) assert.deepEqual(await query(), expected);
  assert.equal(child.management, undefined);
  assert.deepEqual(opens, []);
  assert.equal(child.generation, 0);
  assert.equal(child.sleepReason, undefined);

  // Editing a stopped child's records must invalidate the cached response. Check each link independently.
  const db = new DatabaseSync(join(child.config.stateDir, 'orchestrator.sqlite'));
  try {
    const name = 'process-delegation:in:' + request.delegationId;
    const incoming = JSON.parse(db.prepare('SELECT value FROM kv WHERE key=?').get(name).value);
    const triggerId = incoming.commands[request.commandId].trigger.id;
    const rejectsMismatch = async (table, id, change) => {
      const where = table === 'kv' ? 'key=?' : 'id=?';
      const original = db.prepare('SELECT value FROM ' + table + ' WHERE ' + where).get(id).value;
      const altered = JSON.parse(original);
      change(altered);
      const update = db.prepare('UPDATE ' + table + ' SET value=? WHERE ' + where);
      update.run(JSON.stringify(altered), id);
      try { await assert.rejects(query(), /原始请求/); }
      finally { update.run(original, id); }
      assert.deepEqual(await query(), expected);
    };
    await rejectsMismatch('kv', name, row => { delete row.commands[request.commandId]; });
    await rejectsMismatch('kv', name, row => { delete row.commands[request.commandId].trigger; });
    await rejectsMismatch('disposition', triggerId, row => { delete row.consumption; });
    await rejectsMismatch('disposition', triggerId, row => { row.consumption.outcome = 'denied'; });
    await rejectsMismatch('kv', name, row => { row.commands[request.commandId].trigger.id = 'other'; });
    await rejectsMismatch('trigger', triggerId, trigger => { trigger.meta.delegationId = 'other'; });
    await rejectsMismatch('trigger', triggerId, trigger => { trigger.dispatch.commandId = 'other'; });
    await rejectsMismatch('disposition', triggerId, row => { row.consumption.decisionId = 'other'; });
    await rejectsMismatch('disposition', triggerId, row => { row.consumption.ticketId = 'other'; });
    await rejectsMismatch('ticket', expected.ticketId, ticket => { ticket.origin.triggerId = 'other'; });
    for (const field of ['delegationId', 'parentInstanceId', 'parentTicketId', 'parentAssignmentId', 'parentDecisionId'])
      await rejectsMismatch('ticket', expected.ticketId, ticket => { ticket.mandate.basis.delegation[field] = 'other'; });
  } finally { db.close(); }
  assert.deepEqual(opens, []);
  await assert.rejects(query({ parentAssignmentId: 'other-assignment' }), /identity or permission conflict/);
  assert.equal(child.management, undefined);
  assert.deepEqual(await query(), expected);
  assert.deepEqual(opens, []);
  await act('child', 'stop');
  assert.equal(child.explicitlyStopped, true);
  assert.equal(child.management, undefined);
  assert.deepEqual(opens, ['management']);
  assert.deepEqual(await query(), expected);
  assert.deepEqual(opens, ['management']);
  assert.equal(child.management, undefined);

  const stopped = await query({ operation: 'stop', commandId: 'stop-original', text: 'Stop the original assignment.' });
  assert.equal(stopped.executionStopped, true);
  assert.equal(stopped.receipts['stop-original'], 'ignored');
  assert.deepEqual(opens, ['management', 'management']);
  assert.equal(child.management, undefined);
  assert.deepEqual((await query()).receipts, stopped.receipts);
  assert.deepEqual(opens, ['management', 'management']);
  assert.equal(child.generation, 0);
});

test('an accepted parent stop fences a cold wake waiting on model checks', { timeout: 45000 }, async t => {
  const { control, act, manager, child } = await organization(t);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const check = control.checkExecution.bind(control);
  control.checkExecution = async node => {
    if (node.id === 'child') { entered.resolve(); await gate.promise; }
    return check(node);
  };
  try {
    await submit(manager);
    await entered.promise;
    const stopping = act('root', 'stop');
    await until(() => manager.instance('root').phase !== 'running');
    gate.resolve();
    await stopping.catch(error => { throw error.cause ?? error; });
    assert.equal(child.phase, 'stopped');
    assert.equal(child.generation, 0, 'a lifecycle-only stop may open management but must not start business execution');
  } finally { gate.resolve(); }
});

test('a manual stop during a suspended restart drains the original child before acknowledging stop', { timeout: 45000 }, async t => {
  const { manager, act, worker } = await organization(t, { pauseWorker: true });
  await submit(manager);
  const ticketId = await worker.promise;
  const root = manager.instance('root'), peer = root.peer, call = peer.call.bind(peer);
  const closing = Promise.withResolvers(), release = Promise.withResolvers();
  peer.call = async (method, input, ...rest) => {
    if (method === 'close' && input?.suspendInFlight) { closing.resolve(); await release.promise; }
    return call(method, input, ...rest);
  };
  try {
    const restarting = assert.rejects(act('root', 'restart'));
    await closing.promise;
    const stopping = act('root', 'stop');
    await until(() => manager.cleanupIntent(root)?.pending && !manager.cleanupIntent(root).suspendInFlight);
    release.resolve();
    await Promise.all([restarting, stopping]);
    assert.equal(root.phase, 'stopped');
    assert.equal(manager.cleanupIntent(root).pending, false);
    const state = await manager.state('child');
    assert.equal(state.tickets.find(ticket => ticket.id === ticketId)?.ended?.outcome, 'stopped');
  } finally { release.resolve(); }
});

test('idle rechecks the maintenance owner and timer after the asynchronous activity check', { timeout: 45000 }, async t => {
  const { manager, child, control, reopen, act } = await organization(t, { startChild: true });
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const observe = manager.instanceCapabilityActivity.bind(manager);
  manager.instanceCapabilityActivity = async item => {
    const result = await observe(item);
    if (item === child) { entered.resolve(); await gate.promise; }
    return result;
  };
  try {
    manager.businessIdleMs = 50;
    manager.scheduleBusinessIdle(child);
    const timer = child.businessIdleTimer, pid = child.child.pid;
    await entered.promise;
    const held = manager.holdCapabilities(['child'], 'idle-hold');
    gate.resolve();
    await held;
    await until(() => child.businessIdleTimer !== timer);
    assert.equal(child.phase, 'running');
    assert.equal(child.child.pid, pid);
    assert.equal(manager.capabilityHolds.get('child').operationId, 'idle-hold');
    await manager.releaseCapabilities(['child'], 'idle-hold');
    await until(() => child.phase === 'stopped');
    const asleep = manager.status().instances.find(item => item.instanceId === 'child');
    assert.equal(asleep.sleepReason, 'idle');
    assert.ok(Number.isFinite(Date.parse(asleep.sleepAt)));
    await control.close();
    const restored = await reopen();
    const status = () => restored.manager.status().instances.find(item => item.instanceId === 'child');
    assert.equal(status().sleepReason, 'idle');
    assert.equal(status().sleepAt, asleep.sleepAt);
    await act('child', 'start');
    assert.equal(status().sleepReason, undefined);
    await act('child', 'stop');
    assert.equal(status().explicitlyStopped, true);
    assert.equal(status().sleepReason, undefined);
    assert.equal(status().sleepAt, undefined);
  } finally { gate.resolve(); }
});

test('a new request supersedes a prepared idle stop and releases the transient admission fence', { timeout: 45000 }, async t => {
  const { manager, child } = await organization(t, { startChild: true });
  const gate = Promise.withResolvers(), entered = Promise.withResolvers(), call = child.peer.call.bind(child.peer);
  child.peer.call = async (method, ...args) => {
    const result = await call(method, ...args);
    if (method === 'idle.prepare') { entered.resolve(result); await gate.promise; }
    return result;
  };
  try {
    manager.businessIdleMs = 50;
    manager.scheduleBusinessIdle(child);
    assert.equal((await entered.promise).prepared, true);
    manager.businessIdleMs = 15 * 60_000;
    const chat = manager.chat('child', { id: 'during-idle', text: 'Still using this instance.' });
    gate.resolve();
    assert.equal((await chat).status, 'complete');
    assert.equal(child.phase, 'running');
  } finally { gate.resolve(); }
});

test('idle suspension does not send a multi-megabyte conversation history over the bounded RPC', { timeout: 45000 }, async t => {
  const { manager, child } = await organization(t, { startChild: true });
  for (let i = 0; i < 25; i++) await manager.chat('child', { id: `history-${i}`, text: 'History' });
  const state = await manager.state('child');
  assert.ok(Buffer.byteLength(JSON.stringify(state)) > 2 * 1024 * 1024);
  assert.equal(state.tickets.length, 0);
  manager.businessIdleMs = 80;
  manager.scheduleBusinessIdle(child);
  await until(() => child.phase === 'stopped');
  assert.equal(child.cleanupPending, false);
  assert.equal(manager.isActivatableTarget(manager.instance('root'), child), true);
});

test('a manual stop survives a corrupt status snapshot, even if the intent itself then becomes unreadable', { timeout: 45000 }, async t => {
  const { rootDir, control, act, reopen, child } = await organization(t, { startChild: true });
  await act('child', 'stop');
  await control.close();
  const file = join(child.config.stateDir, 'child-runtime-intent.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).explicitlyStopped, true);
  writeFileSync(join(rootDir, 'processes.json'), '{');
  const first = await reopen();
  assert.equal(first.manager.isActivatableTarget(first.manager.instance('root'), first.manager.instance('child')), false);
  await first.close();
  writeFileSync(file, '{');
  const second = await reopen();
  assert.equal(second.manager.isActivatableTarget(second.manager.instance('root'), second.manager.instance('child')), false);
  assert.equal(readFileSync(file, 'utf8'), '{');
  await act('child', 'start');
  assert.equal(second.manager.instance('child').phase, 'running');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).explicitlyStopped, false);
});

test('restart revokes lost V2 leases through one offline owner before admitting business, retaining unresolved writes', { timeout: 45000 }, async t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'draft-recovery-'));
  const instances = ['alpha', 'beta', 'gamma'].map(instanceId => ({ instanceId, model, workerTools: ['read'],
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'),
    ...(instanceId === 'alpha' ? { children: ['beta'] } : instanceId === 'beta' ? { parents: ['alpha'], children: ['gamma'] } : { parents: ['beta'] }) }));
  const { managerOptions, native } = ports(() => assert.fail('No Worker turn is needed for revocation'));
  const open = () => new ProcessManager({}, { rootDir, instances }, managerOptions);
  let manager = open();
  const journal = join(rootDir, 'github-draft-attempts.sqlite');
  function withDb(file, fn) {
    const db = new DatabaseSync(file);
    try { return fn(db); } finally { db.close(); }
  }
  t.after(async () => {
    if (existsSync(journal)) withDb(journal, db => db.exec('DELETE FROM attempts_v1'));
    await manager.close(); rmSync(rootDir, { recursive: true, force: true }); assert.deepEqual(native.errors, []);
  });
  await manager.start('beta');
  const { stateDir } = manager.instance('beta').config, database = join(stateDir, 'orchestrator.sqlite');
  await manager.stop('beta');
  await manager.close();
  const rows = ['a', 'b'].map(head => ({ token: randomUUID(), operationId: head.repeat(64), head, repositoryId: 79, owner: 'beta', stateDir,
    hops: instances.map(({ instanceId }) => ({ instanceId, ticketId: head + instanceId })) }));
  const [sent] = rows;
  withDb(journal, db => {
    db.exec('CREATE TABLE attempts_v1(token TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const row of rows) db.prepare('INSERT INTO attempts_v1 VALUES(?,?)').run(row.token, JSON.stringify(row));
  });
  withDb(database, db => {
    const insert = db.prepare('INSERT INTO kv(key,value) VALUES(?,?)');
    insert.run('process-runtime:github-draft-owner:' + sent.operationId, JSON.stringify({ repositoryId: 79, request: { head: sent.head } }));
    insert.run('process-runtime:github-draft-pending:v2:' + JSON.stringify([79, sent.head]), JSON.stringify({ operationId: sent.operationId, token: sent.token }));
  });
  manager = open();
  const activity = [];
  manager.observeProcesses((item, _child, kind) => activity.push([item.config.instanceId, kind]));
  await Promise.all([manager.start('alpha'), manager.start('gamma')]);
  assert.equal(manager.instance('beta').phase, 'stopped');
  assert.equal(manager.instance('beta').explicitlyStopped, true);
  assert.equal(manager.instance('beta').generation, 0);
  assert.equal(manager.instance('beta').management, undefined);
  assert.deepEqual(activity.filter(([id]) => id === 'beta'), [['beta', 'management']]);
  withDb(database, db => {
    for (const row of rows) {
      const saved = JSON.parse(db.prepare('SELECT value FROM kv WHERE key=?').get('process-runtime:github-draft-attempt:v2:' + row.token).value);
      assert.ok(saved.revokedAt && saved.operationId === row.operationId);
      assert.equal(saved.create, undefined); assert.equal(saved.push, undefined);
    }
  });
  const pending = () => withDb(journal, db => db.prepare('SELECT value FROM attempts_v1').all().map(row => JSON.parse(row.value)));
  assert.deepEqual(pending(), [{ ...sent, revoked: true }]);
  const retry = { ...rows[1], token: randomUUID() };
  withDb(journal, db => db.prepare('INSERT INTO attempts_v1 VALUES(?,?)').run(retry.token, JSON.stringify(retry)));
  const openManagement = manager.openManagement.bind(manager);
  manager.openManagement = async () => { throw new Error('offline owner unavailable'); };
  await assert.rejects(manager.start('beta'), /offline owner unavailable/);
  assert.equal(pending().length, 2);
  assert.equal(manager.instance('beta').child, null);
  manager.openManagement = async item => {
    const opened = await openManagement(item), call = opened.peer.call.bind(opened.peer);
    opened.peer.call = async (method, ...args) => {
      const result = await call(method, ...args);
      if (method === 'githubDraft.revokeV2') item.generation++;
      return result;
    };
    return opened;
  };
  await assert.rejects(manager.start('beta'), /原连接所属部门已变化/);
  assert.equal(pending().length, 2);
  assert.equal(manager.instance('beta').child, null);
  assert.equal(manager.instance('beta').management, undefined);
  manager.openManagement = openManagement;
  await manager.start('beta');
  assert.equal(manager.instance('beta').phase, 'running');
  assert.deepEqual(pending(), [{ ...sent, revoked: true }]);
});

test('parent query after a middle owner crash recovers the exact live descendant without a destructive drain', { timeout: 45000 }, async t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'delegation-crash-'));
  const instances = ['alpha', 'beta', 'gamma'].map(instanceId => ({ instanceId, organizationName: instanceId,
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'), model, workerTools: ['read'], maxWorkers: 1,
    ...(instanceId === 'alpha' ? { children: ['beta'] } : instanceId === 'beta' ? { parents: ['alpha'], children: ['gamma'] } : { parents: ['beta'] }) }));
  const reviewed = Promise.withResolvers(), parentReviewed = Promise.withResolvers();
  const { managerOptions, native } = ports(async ({ config, policy, text, tool }) => {
    if (!text.startsWith('{')) return;
    const input = JSON.parse(text);
    if (policy.role === 'orchestrator' && input.kind === 'candidate') return route(input, tool, { alpha: 'beta', beta: 'gamma' }[config.instanceId]);
    if (config.instanceId === 'beta' && input.kind === 'result_review') reviewed.resolve();
    if (config.instanceId === 'alpha' && input.kind === 'result_review') parentReviewed.resolve(input.ticket_id);
    if (policy.role === 'worker' && input.ticket_id) await tool('orchestrator_report', { state: 'blocked', summary: 'Awaiting an authorized follow-up.' });
  });
  const manager = new ProcessManager({}, { rootDir, instances }, { ...managerOptions, autoWakeChildren: true });
  t.after(async () => { await manager.close(); rmSync(rootDir, { recursive: true, force: true }); assert.deepEqual(native.errors, []); });
  for (const id of ['gamma', 'beta', 'alpha']) await manager.start(id);
  await submit(manager, 'alpha');
  await until(async () => (await manager.state('beta')).delegations.outgoing[0]?.snapshot?.status === 'blocked');
  const middle = manager.instance('beta'), old = (await manager.state('beta')).delegations.outgoing[0], generation = middle.generation;
  const quiet = async id => {
    const state = native.instances.get(id), owner = manager.instance(id);
    await Promise.all([...state.sessions.values()].map(session => session.turnChain));
    await until(() => state.cursor === state.journal.length && [...state.sessions.values()].every(session => session.status === 'idle')
      && owner.peer.pending.size === 0 && owner.peer.incoming.size === 0);
  };
  await reviewed.promise;
  await quiet('beta');
  assert.deepEqual(native.errors, []);
  assert.equal(manager.cleanupIntent(middle).suspendInFlight, true);
  middle.child.kill('SIGKILL');
  await middle.exited;
  // The isolated owner is verified dead. Expire only its test lock, as in manager-delegation-lifecycle.test.mjs.
  const lock = `${middle.config.stateDir}.lock`, expired = new Date(Date.now() - 60000);
  if (existsSync(lock)) utimesSync(lock, expired, expired);
  await until(() => middle.generation > generation && middle.phase === 'running');
  const resumed = (await manager.state('beta')).delegations.outgoing[0];
  assert.equal(resumed.request.delegationId, old.request.delegationId);
  assert.equal(resumed.snapshot.ticketId, old.snapshot.ticketId);
  const leaf = (await manager.state('gamma')).tickets.find(ticket => ticket.id === old.snapshot.ticketId);
  assert.ok(leaf);
  assert.equal(leaf.ended, undefined);
  // An empty IPC queue during recovery does not prove that the parent's review was delivered.
  // Closing in that gap can put the shutdown fence between commitDelivery and the native policy check.
  const parent = (await manager.state('alpha')).delegations.outgoing[0];
  assert.equal(await parentReviewed.promise, parent.request.parentTicketId);
  await Promise.all(['alpha', 'beta', 'gamma'].map(quiet));
  assert.deepEqual(native.errors, []);
});

test('a rejected session recovery flushes before failed startup returns and preserves the active child binding',
  { timeout: 45000 }, async t => {
  const { manager, worker } = await organization(t, { pauseWorker: true });
  await submit(manager);
  const ticketId = await worker.promise, parent = manager.instance('root');
  const outgoing = async () => (await manager.state('root')).delegations.outgoing[0];
  await until(async () => (await outgoing())?.snapshot?.ticketId === ticketId);
  const before = await outgoing();
  assert.equal(before.accepted, true);
  const nativeFactory = manager.nativeFactory, delegate = manager.delegate.bind(manager);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), stops = [];
  let flushes = 0;
  manager.delegate = (source, generation, request, options) => {
    if (request.operation === 'stop') stops.push(request.delegationId);
    return delegate(source, generation, request, options);
  };
  manager.nativeFactory = (config, peer, options) => {
    const host = nativeFactory(config, peer, options), handler = host.wire.handler;
    if (config.instanceId === 'root' && !options.managementOnly) {
      let rejected = false;
      host.wire.handler = async (method, input, signal) => {
        if (method === 'ensure') { rejected = true; throw new Error('Session recovery unavailable'); }
        if (rejected && method === 'flush') {
          flushes++;
          entered.resolve(host);
          await release.promise;
        }
        return handler(method, input, signal);
      };
    }
    return host;
  };
  const restarting = manager.restart('root').then(value => ({ value }), error => ({ error }));
  try {
    const host = await Promise.race([entered.promise, restarting]);
    assert.ok(host.wire, 'initialization returned before the final flush');
    assert.equal(existsSync(parent.config.stateDir + '.lock'), true);
    assert.equal(await host.wire.call('receipt', { id: 'fixture' }, undefined, 5000), null);
  } finally {
    release.resolve();
    manager.nativeFactory = nativeFactory;
  }
  const result = await restarting;
  assert.match(result.error?.message, /Session recovery unavailable/);
  assert.doesNotMatch(result.error.message, /cleanup failed|Native transport is closed/i);
  assert.equal(flushes, 1);
  assert.equal(existsSync(parent.config.stateDir + '.lock'), false);
  assert.deepEqual(stops, []);
  await manager.start('root');
  const after = await outgoing();
  assert.deepEqual(after.request, before.request);
  assert.equal(after.finished, undefined);
  assert.equal(after.snapshot.ticketId, ticketId);
  const ticket = (await manager.state('child')).tickets.find(item => item.id === ticketId);
  assert.ok(ticket);
  assert.equal(ticket.ended, undefined);
});
