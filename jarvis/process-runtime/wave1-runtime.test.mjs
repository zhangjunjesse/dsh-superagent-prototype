/** Wave 1B: real SQLite and DSH execution, with controlled model responses. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { key, reportReference } from '../../lib/index.js';
import { Store } from '../../lib/process-runtime.js';
import { ProcessManager } from './manager.mjs';
import { controlledNativeFactory, reviewDelegatedResult } from './controlled-native-fixture.mjs';
import { linuxProcesses, macProcesses, nativeShellJournal, shellRecovery, sweepShellProcesses, workerProcesses, workerShellEnvironment } from './shell-recovery.mjs';
import { migrateLocalTimeouts } from '../dsh/setup-local.mjs';
import { buildEnv } from '../dsh/macos-control.mjs';
import { parseProfilePatch } from '../dsh/profile.mjs';

// The pinned local Node runtime and installed DSH share one artifact root.
// CI can explicitly select its installation. A missing dependency fails the suite.
const supplied = process.env.JARVIS_DSH_PACKAGE;
const dsh = supplied ?? [
  resolve(dirname(process.execPath), '../../../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh'),
  join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh'),
].find(dir => existsSync(join(dir, 'lib/bin.js')));
assert.ok(dsh, 'Set JARVIS_DSH_PACKAGE to the installed DSH package');
if (supplied === undefined) process.env.JARVIS_DSH_PACKAGE = dsh;
const { available, nativeFixture } = await import('./native-host-fixture.mjs').finally(() => {
  if (supplied === undefined) delete process.env.JARVIS_DSH_PACKAGE;
});

function temporary(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'wave1-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const model = { provider: 'controlled', model: 'wave1' };
const query = { targetInstanceId: 'child', delegationId: 'd1', parentTicketId: 'ticket', parentAssignmentId: 'assignment',
  parentDecisionId: 'decision', operation: 'query', commandId: 'poll', tools: ['read'], path: ['root'] };

function departments(rootDir) {
  return ['root', 'child'].map(instanceId => ({ instanceId, model, workerTools: ['read'],
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'workspace'),
    ...(instanceId === 'root' ? { children: ['child'] } : { parents: ['root'] }) }));
}

// Compare against the real management protocol on the same committed Store,
// including uncheckpointed WAL frames. The source's private cleanup channel
// is controlled so no business child or background polling can affect the rows.
test('stopped SQLite queries match lifecycle.delegation across admission, delivery, review and parallel artifacts', async t => {
  const { createProcessRuntime } = await import('../../lib/process-runtime.js');
  const { NativeTransport } = await import('./native-transport.mjs');
  const rootDir = temporary(t);
  const manager = new ProcessManager({}, { rootDir, instances: departments(rootDir) }, { autoWakeChildren: true });
  const source = manager.instance('root'), child = manager.instance('child');
  manager.saveChildIntent(child, true); // manual stop permits all read-only snapshots
  const managementOwner = source.management = { active: true };
  const peer = { handlers: {}, async call(name, value) { return this.handlers[name](value); } };
  const host = controlledNativeFactory(() => assert.fail('Unexpected model request')).factory(child.config, peer, { managementOnly: true });
  const native = new NativeTransport(peer, child.config, { managementOnly: true });
  let owner;
  try {
    owner = createProcessRuntime(child.config, {}, { native, managementOnly: true,
      delegationLimits: [{ sourceInstanceId: 'root', tools: ['read'] }] });
    await owner.ready;
    manager.openManagement = () => assert.fail('A read-only query must not start another management owner');
    const { store } = owner;
    const taskContext = { scope: 'read only', strength: 'explicit', assignment: 'Check the report', materialMode: 'pull',
      source: { triggerId: 't0', kind: 'jarvis', actor: { source: 'jarvis', id: 'local-user' }, human: true, at: '2026-12-28T11:12:00Z', text: 'review' } };
    const request = { ...query, taskContext };
    const compare = async status => {
      const reference = await owner.lifecycleDelegation({ sourceInstanceId: 'root', request });
      assert.equal(reference.status, status);
      const projected = await manager.delegate(source, source.generation, request, { managementOwner });
      assert.deepEqual(projected, reference);
      return projected;
    };
    await compare('missing');
    const submit = { ...request, operation: 'submit', commandId: 'submit', text: 'Check the report' };
    const row = { source: 'root', request: submit, commands: { submit: { request: submit } } };
    const saveIncoming = phase => store.set('process-delegation:in:' + submit.delegationId, { ...row, phase });
    for (const phase of ['queued', 'preparing', 'routed', 'failed', 'stopped']) {
      saveIncoming(phase);
      await compare(['failed', 'stopped'].includes(phase) ? phase : 'pending');
    }
    const trigger = { id: 't1', dispatch: { commandId: 'submit', payloadHash: 'h' }, meta: {} };
    row.commands.submit.trigger = trigger;
    saveIncoming('routed');
    store.db.prepare('INSERT INTO trigger(id,value,at) VALUES(?,?,?)').run('t1', JSON.stringify(trigger), 'now');
    await compare('pending');
    const consumption = { ...trigger.dispatch, outcome: 'applied', ticketId: 'done' };
    store.db.prepare('INSERT INTO disposition(id,value) VALUES(?,?)').run('t1', JSON.stringify({ consumption }));
    const assignment = { id: 'work', state: 'running', report: { state: 'ready', summary: 'all done' } };
    const ticket = { id: 'done', decisionId: 'choice', origin: { triggerId: trigger.id },
      execution: { directory: child.config.workspace }, inputs: [], undelivered: [], assignments: [assignment] };
    const save = status => {
      store.db.prepare('INSERT OR REPLACE INTO ticket(id,value) VALUES(?,?)').run(ticket.id, JSON.stringify(ticket));
      return compare(status);
    };
    await save('running');
    ticket.attention = { id: 'q', question: 'Which report?' };
    await save('blocked');
    delete ticket.attention;
    assignment.report = { state: 'failed', summary: 'No report', at: '2026-12-28T12:03:00Z' };
    await save('failed');
    assignment.report.state = 'blocked';
    await save('blocked');
    ticket.undelivered = ['a'];
    ticket.inputs = [{ kind: 'trigger', id: 'a', triggerId: trigger.id, delegated: true }];
    assert.deepEqual((await save('running')).awaitingWorker, ['submit']);
    assignment.state = 'pending';
    assignment.report = { state: 'failed', summary: 'Could not start', undeliveredAtFailure: ['a'] };
    assert.deepEqual((await save('failed')).launchFailure.inputIds, ['a']);
    ticket.undelivered = [];
    assignment.state = 'ended';
    assignment.report = { state: 'ready', summary: 'Reports verified' };
    ticket.ended = { outcome: 'completed' };
    await save('completed');
    store.set('process-task-files:publish:done', { workspace: child.config.workspace, artifacts: [{ path: 'legacy.md' }],
      versions: [{ path: 'report.txt', assignmentId: assignment.id, version: { sha256: 'a'.repeat(64), size: 42, path: 'report.txt' } }] });
    assert.equal((await compare('completed')).artifacts.length, 2);
    // Insert in reverse target order to distinguish registration order from
    // lineage order and the primary branch from its parallel siblings.
    assignment.executionTargets = ['grand', 'grand2'];
    for (const id of [...assignment.executionTargets].reverse()) {
      const link = { delegationId: 'id-' + id, parentInstanceId: 'child', parentTicketId: ticket.id,
        parentAssignmentId: assignment.id, parentDecisionId: ticket.decisionId, childInstanceId: id, childTicketId: 'gt-' + id,
        childAssignmentId: 'gw-' + id, childDecisionId: 'gchoice-' + id, tools: ['read'], scope: taskContext.scope,
        strength: taskContext.strength, assignment: taskContext.assignment };
      const outgoing = { ...submit, targetInstanceId: id, delegationId: link.delegationId, parentTicketId: ticket.id,
        parentAssignmentId: assignment.id, parentDecisionId: ticket.decisionId };
      const url = '/jarvis/api/system/' + id + '/artifacts/' + link.childTicketId + '/report.txt';
      const artifact = { title: 'report.txt', url, downloadUrl: url + '?download=1', instanceId: id, ticketId: link.childTicketId };
      const snapshot = { delegationId: link.delegationId, parentTicketId: ticket.id, parentAssignmentId: assignment.id,
        childInstanceId: id, ticketId: link.childTicketId, assignmentId: link.childAssignmentId, status: 'completed',
        receipts: { submit: 'applied' }, lineage: [link], help: { sequence: 0, requests: [] }, artifacts: [artifact] };
      store.set('process-delegation:out:' + key(ticket.id, assignment.id, id), { request: outgoing, commands: {}, parallelTarget: id, snapshot });
    }
    const result = await save('completed');
    assert.equal(result.artifacts.length, 4);
    assert.equal(result.parallelLinks[0].childInstanceId, 'grand2');
    assert.equal(result.artifactLineages.length, 2);
    const target = 'process-delegation:out:' + key(ticket.id, assignment.id, 'grand2');
    const binding = store.get(target), original = binding.snapshot;
    const decision = { title: 'Format', situation: 'Two matching files', chosen: 'Text', rationale: 'Readable without software',
      id: '', at: '2026-12-28T12:03:00Z', tier: 'L1', actorRole: 'department', actorName: 'Reports',
      instanceId: 'grand2', ticketId: original.ticketId, assignmentId: original.assignmentId };
    decision.id = 'dec-' + key('worker-decision', decision.instanceId, decision.ticketId, decision.assignmentId,
      decision.title, decision.situation, '[]', decision.chosen, decision.rationale, '');
    const replace = changes => store.set(target, { ...binding, snapshot: { ...original, ...changes } });
    replace({ workerDecisions: [decision] });
    assert.deepEqual((await compare('completed')).workerDecisions, [decision]);
    for (const [changes, error] of [
      [{ workerDecisions: [decision, decision] }, /no matching delegated producer/],
      [{ workerDecisions: [{ ...decision, title: ' Format' }] }, /withdrew a committed Worker decision/],
      [{ awaitingWorker: ['missing'] }, /undelivered command binding/],
      [{ launchFailure: { inputRevision: 'invalid' } }, /Worker launch failure/],
      [{ help: { sequence: 1, requests: [] } }, /gap or a stale assignment/],
    ]) {
      replace(changes);
      await assert.rejects(owner.lifecycleDelegation({ sourceInstanceId: 'root', request }), error);
      await assert.rejects(manager.delegate(source, source.generation, request, { managementOwner }), error);
    }

    // Stopped child with multi-round continuedAfterReview (local + remote) and stalledReview
    // must match live runtime.lifecycleDelegation() without throwing on missing delegated methods.
    const submit2 = { ...request, delegationId: 'd2', operation: 'submit', commandId: 'submit2', text: 'Check multi-round' };
    const query2 = { ...request, delegationId: 'd2', commandId: 'poll2' };
    const trigger2 = { id: 't2', dispatch: { commandId: 'submit2', payloadHash: 'h2' }, meta: {} };
    store.set('process-delegation:in:d2', { source: 'root', phase: 'routed', request: submit2,
      commands: { submit2: { request: submit2, trigger: trigger2 } } });
    store.db.prepare('INSERT INTO trigger(id,value,at) VALUES(?,?,?)').run('t2', JSON.stringify(trigger2), 'now');
    store.db.prepare('INSERT INTO disposition(id,value) VALUES(?,?)').run('t2',
      JSON.stringify({ consumption: { ...trigger2.dispatch, outcome: 'applied', ticketId: 'done2' } }));
    const compare2 = async expectedStatus => {
      const reference = await owner.lifecycleDelegation({ sourceInstanceId: 'root', request: query2 });
      assert.equal(reference.status, expectedStatus);
      const projected = await manager.delegate(source, source.generation, query2, { managementOwner });
      assert.deepEqual(projected, reference);
      return projected;
    };
    const priorLocal = { id: 'work-0', state: 'ended', endedReason: 'continuedAfterReview',
      report: { state: 'ready', summary: 'local step', at: '2026-12-28T12:00:00Z' },
      resultReviews: [{ id: 'rev-0', evidenceRef: key('local-result', 'work-0', 'ready', 'local step', ''),
        contextRef: 'ctx-0', summary: 'local step', at: '2026-12-28T12:00:01Z' }] };
    const priorGrandLink = { delegationId: 'id-grand-prior', parentInstanceId: 'child', parentTicketId: 'done2',
      parentAssignmentId: 'work-1', parentDecisionId: 'choice2', childInstanceId: 'grand-prior',
      childTicketId: 'gt-prior', childAssignmentId: 'gw-prior', childDecisionId: 'gchoice-prior', tools: ['read'],
      scope: taskContext.scope, strength: taskContext.strength, assignment: taskContext.assignment };
    const priorRemote = { id: 'work-1', state: 'ended', endedReason: 'continuedAfterReview', executionTarget: 'grand-prior' };
    store.set('process-delegation:out:' + key('done2', 'work-1'), {
      request: { ...submit2, targetInstanceId: 'grand-prior', delegationId: priorGrandLink.delegationId,
        parentTicketId: 'done2', parentAssignmentId: 'work-1', parentDecisionId: 'choice2' },
      commands: {}, handoff: { stopped: { executionStopped: true } },
      snapshot: { delegationId: priorGrandLink.delegationId, parentTicketId: 'done2', parentAssignmentId: 'work-1',
        childInstanceId: 'grand-prior', ticketId: priorGrandLink.childTicketId, assignmentId: priorGrandLink.childAssignmentId,
        status: 'completed', receipts: { submit2: 'applied' }, lineage: [priorGrandLink], help: { sequence: 0, requests: [] }, artifacts: [] },
    });
    const settings = store.settings();
    const mandate = {
      strength: 'explicit', scope: taskContext.scope, actor: { source: 'delegation', id: 'root' },
      policyVersion: key('mandate-v3', JSON.stringify({
        rules: settings.policy.rules, mode: settings.eval.mode, sources: settings.policy.sources,
      })),
      basis: {
        via: 'delegation',
        delegation: {
          delegationId: submit2.delegationId, parentInstanceId: 'root', parentTicketId: submit2.parentTicketId,
          parentAssignmentId: submit2.parentAssignmentId, parentDecisionId: submit2.parentDecisionId, tools: submit2.tools,
        },
      },
    };
    const finalAssign = { id: 'work-2', state: 'ended', report: { state: 'ready', summary: 'All done', at: '2026-12-28T12:02:00Z' } };
    const ticket2 = { id: 'done2', decisionId: 'choice2', origin: { triggerId: 't2' }, mandate,
      execution: { directory: child.config.workspace }, inputs: [], undelivered: [],
      assignments: [priorLocal, priorRemote, finalAssign], ended: { outcome: 'completed' } };
    store.db.prepare('INSERT OR REPLACE INTO ticket(id,value) VALUES(?,?)').run(ticket2.id, JSON.stringify(ticket2));
    const multiRound = await compare2('completed');
    assert.equal(multiRound.producerLineages.length, 2);

    const waitAssign = { id: 'work-wait', state: 'running', report: { state: 'waiting', summary: 'QA passed', at: '2026-12-28T12:05:00Z' } };
    const stalledTicket = { id: 'done2', decisionId: 'choice2', origin: { triggerId: 't2' }, mandate,
      execution: { directory: child.config.workspace }, inputs: [], undelivered: [], assignments: [waitAssign] };
    const contextRef = owner['engine'].departmentMatchContext(stalledTicket, waitAssign, 'execution');
    waitAssign.resultReviews = [{
      id: 'rev-wait', evidenceRef: 'ev-wait', contextRef, summary: 'QA passed', at: '2026-12-28T12:05:00Z',
      modelFailure: { code: 'PROVIDER', cause: 'TIMEOUT', model: 'wave1', turn: 1,
        reportRef: reportReference(waitAssign), attempt: 2, at: '2026-12-28T12:05:05Z' },
    }];
    store.db.prepare('INSERT OR REPLACE INTO ticket(id,value) VALUES(?,?)').run(stalledTicket.id, JSON.stringify(stalledTicket));
    const stalledSnap = await compare2('failed');
    assert.match(stalledSnap.summary, /子部门任务路由复核失败（TIMEOUT）/);
  } finally {
    source.management = undefined;
    try { await owner?.close(); } finally {
      native.close();
      await host.close();
      await manager.close();
    }
  }
});

test('218 simultaneous stopped reads share a single SQLite lookup, verify the grant and invalidate on write, stop and expiry', async t => {
  const rootDir = temporary(t);
  const manager = new ProcessManager({}, { rootDir, instances: departments(rootDir) }, { autoWakeChildren: true });
  await manager.initialization;
  const root = manager.instance('root'), child = manager.instance('child'), { stateDir, workspace } = child.config;
  const file = join(stateDir, 'orchestrator.sqlite');
  const read = changes => manager.delegate(root, root.generation, { ...query, ...changes });
  const observed = [], opened = t.mock.method(manager, 'openManagement');
  manager.observeProcesses((item, proc, kind) => observed.push([item.config.instanceId, proc.pid, kind]));
  const original = manager.exclusive.bind(manager);
  let lookups = 0;
  manager.exclusive = (item, work, options) => {
    if (item === child && options?.delegationRead) lookups++;
    return original(item, work, options);
  };
  // Isolate the authenticated sender. No process is required on the receiver.
  root.phase = 'running'; root.peer = {};
  try {
    manager.saveChildIntent(child, true);
    assert.equal((await read()).status, 'missing');
    assert.equal(existsSync(file), false);
    manager.saveChildIntent(child, false); // terminal receipts also permit reads without a manual stop
    writeFileSync(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId: 'child', workspace }));
    const save = error => {
      const store = new Store(file);
      try {
        store.set('process-delegation:in:d1', { source: 'root', phase: 'failed', commands: {}, error,
          request: { ...query, operation: 'submit', text: 'Read one file.' } });
      } finally { store.close(); }
    };
    save('original');
    lookups = 0;
    const before = readFileSync(file);
    const batch = Array.from({ length: 218 }, (_, i) => read({ commandId: 'query-' + i }));
    const results = await Promise.all(batch);
    assert.equal(lookups, 1);
    assert.ok(results.every(row => row.status === 'failed' && row.summary === 'original'));
    results[0].receipts.tampered = 'applied';
    assert.deepEqual(results[1].receipts, {});
    assert.deepEqual((await read()).receipts, {});
    assert.equal(lookups, 1);
    assert.deepEqual(readFileSync(file), before);
    for (const suffix of ['-shm', '-wal', '-journal']) assert.equal(existsSync(file + suffix), false);
    await delay(540);
    await read();
    assert.equal(lookups, 2);
    await assert.rejects(read({ parentAssignmentId: 'unrelated' }), /identity or permission conflict/);
    await assert.rejects(read({ tools: ['write'] }), /identity or permission conflict/);
    await assert.rejects(read({ path: ['other'] }), /authenticated source/);
    await read();
    save('replacement');
    assert.equal((await read()).summary, 'replacement');
    manager.saveChildIntent(child, true);
    const count = lookups;
    await read();
    assert.equal(lookups, count + 1);
    assert.equal(opened.mock.callCount(), 0);
    assert.deepEqual(observed, []);
    assert.equal(child.management, undefined);
    assert.equal(child.generation, 0);
    child.cleanupPending = true;
    const cleanup = t.mock.method(manager, 'stopInstance', async () => { throw new Error('cleanup pending'); });
    await assert.rejects(read(), /cleanup pending/);
    assert.equal(cleanup.mock.callCount(), 1);
    cleanup.mock.restore(); child.cleanupPending = false;
    assert.equal((await read()).summary, 'replacement');
    writeFileSync(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId: 'other', workspace }));
    await assert.rejects(read(), /another instance/);
  } finally {
    root.phase = 'stopped'; root.peer = null;
    await manager.close();
  }
});

test('a pending Router decision and a failed report on an open ticket both require recovery', async t => {
  const rootDir = temporary(t);
  const manager = new ProcessManager({}, { rootDir, instances: departments(rootDir) }, {
    autoWakeChildren: true,
    wakeTarget: async (id, guard) => { guard(); assert.equal(id, 'child'); throw new Error('wake requested'); },
  });
  await manager.initialization;
  const source = manager.instance('root'), child = manager.instance('child'), { workspace, stateDir } = child.config;
  writeFileSync(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId: 'child', workspace }));
  const store = new Store(join(stateDir, 'orchestrator.sqlite'));
  const submit = { ...query, operation: 'submit', commandId: 'submit', text: 'Read the file.' };
  const trigger = { id: 'trigger', dispatch: { commandId: 'submit', payloadHash: 'hash' }, meta: {} };
  const read = () => manager.delegate(source, source.generation, query);
  source.phase = 'running'; source.peer = {};
  try {
    store.set('process-delegation:in:d1', { source: 'root', request: submit, phase: 'routed',
      commands: { submit: { request: submit, hash: 'hash', trigger } } });
    store.db.prepare('INSERT INTO trigger(id,value,at) VALUES(?,?,?)').run(trigger.id, JSON.stringify(trigger), 'now');
    assert.equal(manager.hasPendingIncomingDelegation(child, query), true);
    await assert.rejects(read(), /wake requested/);
    const ticket = { id: 'open', decisionId: 'choice', origin: { triggerId: trigger.id }, inputs: [], undelivered: [],
      assignments: [{ id: 'work', state: 'running', report: { state: 'failed', summary: 'Failed', at: '2026-12-28T12:03:00Z' } }] };
    store.db.prepare('INSERT INTO disposition(id,value) VALUES(?,?)').run(trigger.id,
      JSON.stringify({ consumption: { ...trigger.dispatch, outcome: 'applied', ticketId: ticket.id } }));
    store.db.prepare('INSERT INTO ticket(id,value) VALUES(?,?)').run(ticket.id, JSON.stringify(ticket));
    manager.saveChildIntent(child, true);
    assert.equal((await read()).status, 'failed');
    manager.saveChildIntent(child, false);
    assert.equal(manager.hasPendingIncomingDelegation(child, query), true);
    await assert.rejects(read(), /wake requested/);
    manager.autoWakeChildren = false;
    t.mock.method(manager, 'openManagement', async () => { throw new Error('lifecycle query required'); });
    await assert.rejects(read(), /lifecycle query required/);
  } finally {
    source.phase = 'stopped'; source.peer = null;
    store.close(); await manager.close();
  }
});

test('a recoverable WAL without shared memory goes through cold wake instead of a failed direct read', async t => {
  const rootDir = temporary(t);
  const manager = new ProcessManager({}, { rootDir, instances: departments(rootDir) }, {
    autoWakeChildren: true, wakeTarget: async (id, guard) => {
      guard();
      assert.equal(id, 'child');
      throw new Error('recover WAL');
    },
  });
  await manager.initialization;
  const source = manager.instance('root'), target = manager.instance('child'), { workspace, stateDir } = target.config;
  source.phase = 'running'; source.peer = {};
  try {
    writeFileSync(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId: 'child', workspace }));
    const file = join(stateDir, 'orchestrator.sqlite'), original = join(rootDir, 'source.sqlite');
    const store = new Store(original);
    try {
      store.set('process-delegation:in:d1', { source: 'root', phase: 'queued', commands: {},
        request: { ...query, operation: 'submit', text: 'Read the original file.' } });
      // Simulate a snapshot taken before checkpoint, with only the durable files.
      for (const suffix of ['', '-wal']) writeFileSync(file + suffix, readFileSync(original + suffix));
    } finally { store.close(); }
    assert.equal(existsSync(file + '-shm'), false);
    await assert.rejects(manager.delegate(source, source.generation, query), /recover WAL/);
  } finally {
    source.phase = 'stopped'; source.peer = null;
    await manager.close();
  }
});

test('a parent query wakes exactly the suspended unfinished delegation, but never a manually stopped child',
  { timeout: 45000 }, async t => {
    const rootDir = temporary(t), instances = departments(rootDir);
    const request = { ...query, operation: 'submit', commandId: 'submit', text: 'Inspect the original file.',
      taskContext: { scope: 'Read only', strength: 'explicit', assignment: 'Check the approved file. '.repeat(32),
        source: { triggerId: 'source', kind: 'jarvis', actor: { source: 'jarvis', id: 'user' },
          human: true, at: new Date().toISOString(), text: 'Inspect the original file.' } } };
    const poll = { ...request, operation: 'query', commandId: 'poll', text: undefined };
    const entered = Promise.withResolvers(), interrupted = Promise.withResolvers(), candidates = [];
    const native = controlledNativeFactory(async ({ policy, text }) => {
      if (policy.role === 'orchestrator' && text.startsWith('{')) {
        const card = JSON.parse(text);
        if (card.kind === 'candidate') candidates.push(card.trigger_id);
      }
    });
    const create = () => new ProcessManager({}, { rootDir, instances }, {
      autoWakeChildren: true, nativeFactory: native.factory, bridgeFactory: (_config, invoke) => ({
        async run(input) {
          await invoke({ ...input, name: 'delegation_prepare', args: { summary: request.text } });
          return { status: 'complete', text: 'Prepared.' };
        },
        async cancel() {}, async close() {}, setCapabilityHold() {}, capabilityActivity: () => ({ busy: false, work: [] }),
      }),
    });
    let manager = create();
    try {
      await manager.start('root'); await manager.start('child');
      // Interrupt a real receiver after durable submission, before preparation.
      manager.delegationHistoryIndex = () => { entered.resolve(); return interrupted.promise; };
      const parent = manager.instance('root');
      assert.equal((await manager.delegate(parent, parent.generation, request)).status, 'pending');
      await entered.promise;
      await manager.close();
      interrupted.resolve(null);
      manager = create(); await manager.start('root');
      const source = manager.instance('root'), target = manager.instance('child');
      const call = changes => manager.delegate(source, source.generation, { ...poll, ...changes });
      assert.equal(target.phase, 'stopped');
      assert.equal(target.explicitlyStopped, false);
      assert.equal(manager.hasPendingIncomingDelegation(target, poll), true);
      const wakes = t.mock.method(manager, 'ensureRunningForDelegation'), opened = [];
      manager.observeProcesses((item, _child, kind) => { if (item === target) opened.push(kind); });
      await assert.rejects(call({ parentAssignmentId: 'another' }), /identity or permission conflict/);
      manager.saveChildIntent(target, true);
      assert.equal((await call()).status, 'pending');
      assert.equal(wakes.mock.callCount(), 0);
      assert.deepEqual(opened, []);
      manager.saveChildIntent(target, false);
      const result = await call();
      assert.equal(result.delegationId, request.delegationId);
      assert.equal(wakes.mock.callCount(), 1);
      assert.equal(target.phase, 'running');
      assert.deepEqual(opened, ['business']);
      for (let i = 0; i < 200 && !candidates.length && !native.errors.length; i++) await delay(25);
      assert.deepEqual(native.errors, []);
      const incoming = (await manager.state('child')).delegations.incoming;
      assert.equal(incoming.length, 1);
      assert.equal(incoming[0].delegationId, request.delegationId);
      const db = new DatabaseSync(join(target.config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
      try {
        const record = db.prepare('SELECT value FROM kv WHERE key=?').get('process-delegation:in:' + request.delegationId);
        const binding = JSON.parse(record.value);
        assert.equal(binding.phase, 'routed');
        assert.deepEqual(candidates, [binding.commands[request.commandId].trigger.id]);
      } finally { db.close(); }
    } finally { interrupted.resolve(null); await manager.close(); }
  });

test('real completed child matches lifecycle.delegation after stop and reopen, only mutations open management', { timeout: 45000 }, async t => {
  const rootDir = temporary(t), instances = departments(rootDir);
  const native = controlledNativeFactory(async ({ config, policy, text, tool }) => {
    if (!text.startsWith('{')) return;
    const input = JSON.parse(text);
    if (policy.role === 'orchestrator' && input.kind === 'candidate') {
      return tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: input.trigger_id, title: input.text,
        worktree_name: 'wave-one', acknowledgement: 'Accepted.', ...(config.instanceId === 'root' && { target_instance_id: 'child' }) }] });
    }
    if (input.kind === 'result_review') return reviewDelegatedResult(tool, input, ({ summary }) => assert.equal(summary, 'Verified.'));
    if (policy.role === 'worker' && input.ticket_id) await tool('orchestrator_report', { state: 'ready', summary: 'Verified.' });
  });
  const create = () => new ProcessManager({}, { rootDir, instances }, { nativeFactory: native.factory, autoWakeChildren: true,
    bridgeFactory: (_config, onTool) => ({
      async run(input) {
        await onTool({ ...input, name: 'delegation_prepare', args: { summary: 'Check the file.' } });
        return { status: 'complete', text: 'Prepared.' };
      },
      async cancel() {}, async close() {}, setCapabilityHold() {}, capabilityActivity: () => ({ busy: false, work: [] }),
    }) });
  let manager = create();
  try {
    await manager.start('root'); await manager.start('child');
    const text = 'Check the file.';
    await manager.gateway('root', { operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'wave', userMessageId: 'one', text, at: new Date().toISOString(), source: 'user' } });
    let state;
    for (let attempt = 0; attempt < 300; attempt++) {
      state = await manager.state('root');
      if (state.tickets[0]?.ended || native.errors.length) break;
      await delay(30);
    }
    assert.deepEqual(native.errors, []);
    assert.equal(state.tickets[0].ended?.outcome, 'completed');
    const request = { ...state.delegations.outgoing[0].request, operation: 'query', text: undefined };
    const expected = await manager.instance('child').peer.call('lifecycle.delegation', { sourceInstanceId: 'root', request });
    assert.equal(expected.status, 'completed');
    await manager.close();
    manager = create(); await manager.start('root');
    const parent = manager.instance('root'), child = manager.instance('child');
    const call = changes => manager.delegate(parent, parent.generation, { ...request, ...changes });
    const opens = t.mock.method(manager, 'openManagement'), made = [];
    manager.observeProcesses((item, _child, kind) => { if (item === child) made.push(kind); });
    assert.deepEqual(await call(), expected);
    await assert.rejects(call({ parentAssignmentId: 'other' }), /identity or permission conflict/);
    assert.deepEqual(await call(), expected);
    assert.deepEqual(made, []);
    await manager.stop('child');
    assert.equal(child.explicitlyStopped, true);
    const count = opens.mock.callCount();
    assert.deepEqual(await call(), expected);
    assert.equal(opens.mock.callCount(), count);
    const stopped = await call({ operation: 'stop', commandId: 'stop-original', text: 'Stop the original assignment.' });
    assert.equal(stopped.executionStopped, true);
    assert.ok(opens.mock.callCount() > count);
    const afterStop = await call();
    assert.equal(afterStop.receipts['stop-original'], 'ignored');
    assert.deepEqual(afterStop.receipts, stopped.receipts);
    const next = 'new-attempt';
    const fence = await call({ ...query, taskContext: undefined, lineage: undefined, delegationId: next,
      commandId: key(next, 'submit'), operation: 'submit', text: 'New request while stopped.' });
    assert.ok(fence.admissionFence);
    const opened = opens.mock.callCount();
    const fencedRead = await call({ ...query, taskContext: undefined, lineage: undefined, delegationId: next });
    assert.deepEqual(fencedRead.admissionFence, fence.admissionFence);
    assert.equal(fencedRead.executionStopped, true);
    assert.equal(opens.mock.callCount(), opened);
    assert.equal(child.generation, 0);
    await manager.start('child', { manual: true });
    assert.equal(child.phase, 'running');
    assert.deepEqual(await call(), afterStop);
    await manager.stop('child');
    const afterRestart = opens.mock.callCount();
    assert.deepEqual(await call(), afterStop);
    assert.equal(opens.mock.callCount(), afterRestart);
  } finally { await manager.close(); }
});

function shellFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const registry = [], journal = nativeShellJournal(db);
  const restore = () => shellRecovery(journal, () => [{ list: () => registry }]);
  const input = { sessionId: 'worker', ticketId: 'ticket', cwd: process.cwd(), execution: { callId: 'call' },
    name: 'bash', args: { command: 'do not repeat' } };
  return { db, journal, registry, restore, input };
}

test('a changed job is annotated once after commit, including final settlement, independent of CAS and restart', t => {
  const { journal, registry, restore, input } = shellFixture(t);
  const shell = restore(), attempt = shell.start(input), owner = input.sessionId;
  const job = { id: 'job-one', kind: 'bash', owner, startedAt: Date.now(), status: 'running' };
  registry.push(job);
  attempt.result({ kind: 'background', jobId: job.id });
  const read = () => journal.get(attempt.id);
  const [message] = shell.annotations(owner), before = read();
  assert.match(message.content[0].text, /job-one.*running/);
  assert.doesNotMatch(JSON.stringify(message), /do not repeat/);
  assert.deepEqual(restore().annotations(owner), [message], 'a rejected proposal cannot consume a notice');
  const ack = data => ({ type: 'user/message', data });
  shell.observe('another', [ack(message)]);
  assert.deepEqual(shell.annotations(owner), [message]);
  shell.observe(owner, [ack(message), ack(message)]);
  assert.equal(read().stateVersion, before.stateVersion);
  assert.deepEqual(restore().annotations(owner), []);
  job.status = 'stopping';
  const [stopping] = shell.annotations(owner);
  assert.notEqual(stopping.id, message.id);
  assert.ok(read().stateVersion > before.stateVersion);
  shell.observe(owner, [ack(message)]);
  assert.deepEqual(shell.annotations(owner), [stopping]);
  const settled = { type: 'job/settled', seq: 11, data: { ...job, jobId: job.id, status: 'completed', cause: 'producer',
    toolCall: { callId: 'call', rootCallId: 'call' }, finishedAt: Date.now(), producerReported: true, detail: 'exit code: 0' } };
  shell.observe(owner, [settled, settled]);
  assert.equal(shell.pending('ticket'), false);
  const [done] = restore().annotations(owner);
  assert.match(done.content[0].text, /completed/);
  shell.observe(owner, [ack(done), settled]);
  assert.deepEqual(restore().annotations(owner), []);
  shell.restore(owner, []);
  assert.deepEqual(shell.annotations(owner), [], 'a confirmed completion is no longer an unresolved command');
  shell.start(input).result({ kind: 'foreground', exitCode: 0 });
  assert.deepEqual(shell.annotations(owner), []);
});

test('restoring an unresolved job requires its current notice ID in the same Session history', t => {
  const { journal, registry, restore, input } = shellFixture(t);
  const shell = restore(), owner = input.sessionId;
  const attempt = shell.start(input), job = { id: 'job-restore', kind: 'bash', owner, startedAt: Date.now(), status: 'running' };
  registry.push(job);
  attempt.result({ kind: 'background', jobId: job.id });
  const ack = data => ({ type: 'user/message', data });
  const [old] = shell.annotations(owner);
  shell.observe(owner, [ack(old)]);
  job.status = 'stopping';
  const [current] = shell.annotations(owner);
  shell.observe(owner, [ack(current)]);
  const before = journal.get(attempt.id);
  assert.equal(before.notify, false);
  const reopened = restore();
  reopened.restore('another', []);
  assert.deepEqual(reopened.annotations(owner), []);
  const incomplete = [ack(old), ack({ ...current, source: { kind: 'user' } })];
  reopened.restore(owner, incomplete);
  reopened.restore(owner, incomplete);
  assert.deepEqual(reopened.annotations(owner), [current]);
  assert.equal(journal.get(attempt.id).stateVersion, before.stateVersion);
  assert.equal(journal.get(attempt.id).revision, before.revision + 1);
  reopened.restore(owner, [...incomplete, ack(current)]);
  assert.deepEqual(reopened.annotations(owner), []);
  assert.equal(reopened.pending(input.ticketId), true);
});

test('SQLite acknowledgement before the JSONL flush is repaired on native reopen and delivered exactly once',
  { timeout: 25000 }, async t => {
    assert.ok(available, 'Installed DSH required for the Session persistence test');
    const { globSync } = await import('node:fs');
    const f = await nativeFixture(t, { allowedTools: [], local: [], inherited: [] });
    await f.ensure();
    const { sessionId, cwd, ticketId } = f.policy();
    const step = async requestId => {
      await f.transport.sessions.deliver({ sessionId, requestId, text: 'Review the command state', mode: 'queue' });
      await f.ctx.agents.get(sessionId).whenIdle();
      await f.host.pump();
      await f.ctx.sessionPersistence.flush();
      assert.deepEqual(f.errors, []);
    };
    const sessions = join(f.directory, 'sessions');
    const files = globSync('**/*.jsonl', { cwd: sessions });
    assert.equal(files.length, 1);
    const file = join(sessions, files[0]), checkpoint = readFileSync(file);
    const attempt = f.host.shell.start({ sessionId, cwd, ticketId, execution: { callId: 'unknown-invocation' },
      name: 'bash', args: { command: 'do not repeat' } });
    attempt.result(undefined, true);
    const [notice] = f.host.shell.annotations(sessionId);
    const row = () => nativeShellJournal(f.host.journal.db).get(attempt.id);
    await step('before-crash');
    assert.equal(row().notify, false);
    assert.ok(readFileSync(file, 'utf8').includes(notice.id));
    const reopen = async lostBatch => {
      await f.host.close();
      await f.closeControllerSession(sessionId);
      // Reproduce a lost final JSONL batch without changing the actual SQLite acknowledgement.
      if (lostBatch) writeFileSync(file, checkpoint);
      await f.restartNative();
      await f.ensure();
    };
    await reopen(true);
    assert.equal(row().notify, true);
    assert.deepEqual(f.host.shell.annotations(sessionId), [notice]);
    await step('after-crash');
    assert.equal(row().notify, false);
    await reopen(false);
    assert.deepEqual(f.host.shell.annotations(sessionId), []);
    await step('after-clean-restart');
    const persisted = await f.ctx.sessionController.inspect(sessionId);
    assert.equal(persisted.events.filter(event => event.type === 'user/message' && event.data.id === notice.id).length, 1);
    assert.equal(f.host.shell.pending(ticketId), true);
  });

test('native prompts stay byte-identical across background changes and previews, only short context enters the next step',
  { timeout: 25000 }, async t => {
    assert.ok(available, 'Installed DSH required for the prompt test');
    const f = await nativeFixture(t, { allowedTools: [], local: [], inherited: [] });
    const prompt = 'custom policy\n' + 'x'.repeat(51526);
    f.setPolicy({ prompt, promptRevision: 3 });
    await f.ensure();
    const { sessionId, cwd, ticketId } = f.policy(), agent = f.ctx.agents.get(sessionId);
    const render = async () => f.promptModule.renderPrompt(await f.assemble());
    const baseline = await render();
    assert.ok(baseline.includes(prompt));
    const prepare = f.ctx.llm.prepareCall.bind(f.ctx.llm);
    f.ctx.llm.prepareCall = async (...args) => {
      const call = await prepare(...args);
      return { ...call, systemPromptUpdate: 'in-history', stream: call.stream.bind(call) };
    };
    const step = async n => {
      await f.transport.sessions.deliver({ sessionId, requestId: 'step-' + n, text: 'Inspect ' + n, mode: 'queue' });
      await agent.whenIdle(); await f.host.pump();
      assert.deepEqual(f.errors, []);
    };
    await step(0);
    for (let i = 1; i <= 10; i++) {
      const callId = 'attempt-' + i;
      f.host.shell.start({ sessionId, cwd, ticketId, execution: { callId }, name: 'bash',
        args: { command: 'private-' + i } }).result({ kind: 'background', jobId: 'job-' + i });
      assert.ok(await render() === baseline);
      await step(i);
    }
    await step(11);
    const events = agent.session.snapshotEvents();
    const notes = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'superjarvis-shell');
    assert.equal(notes.length, 10);
    assert.ok(notes.every(event => event.data.content[0].text.length < 160));
    assert.equal(new Set(notes.map(event => event.data.id)).size, 10);
    assert.equal(events.filter(event => event.type === 'system/message' && JSON.stringify(event).includes('x'.repeat(51526))).length, 1);
    assert.equal(f.modelCalls.length, 12);
    assert.equal(f.modelCalls.at(-1).messages.filter(message => message.source?.kind === 'superjarvis-shell').length, 10);
    f.setPolicy({ prompt: 'new revision', promptRevision: 4 });
    assert.match(await render(), /new revision/);
    assert.equal(f.host.binding(sessionId).policy.promptRevision, 3);
  });

const profileFile = home => join(home, 'profiles/jarvis/cordis.patch.yml');
const cli = name => fileURLToPath(new URL('../dsh/' + name + '.mjs', import.meta.url));
const budgets = { timeoutMs: 60000, maxTimeoutMs: 600000 };
const waits = { waitTimeoutMs: 60000, maxWaitTimeoutMs: 600000 };
const routerBudgets = { timeoutMs: 5000, maxTimeoutMs: 5000 };
const routerWaits = { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 };

test('migrate only legacy numeric defaults and preserve private settings, custom caps and a second setup', async t => {
  const home = temporary(t), path = profileFile(home);
  assert.equal(await migrateLocalTimeouts(home), false);
  mkdirSync(join(home, 'profiles/jarvis'), { recursive: true });
  const plugins = [
    { id: 'shell', config: [
      { id: 'bash-sandbox', config: { timeoutMs: 5000, maxTimeoutMs: 71234, extra: 5000 } },
      { id: 'pwsh-sandbox', config: { timeoutMs: 7234, maxTimeoutMs: 5000 } },
      { id: 'bash-sandbox', config: { timeoutMs: '5000' } },
    ] },
    { id: 'tool-jobs', config: { waitTimeoutMs: 5000, maxWaitTimeoutMs: 32000 } },
    { id: 'other', config: { timeoutMs: 5000 } },
    { id: 'plugin-data', name: 'example/plugin', config: [{ id: 'bash-sandbox', config: routerBudgets }] },
  ];
  const patch = [{ insert: [{ id: 'preset', config: { id: 'dsh-superagent-worker', plugins } },
    { id: 'bash-sandbox', config: routerBudgets },
    { id: 'custom', name: 'cordis:group', group: true, config: structuredClone(plugins) },
    { id: 'dsh-superagent-router-preset', config: { id: 'dsh-superagent-router', plugins: structuredClone(plugins) } },
    { id: 'preset-jarvis', config: { id: 'jarvis', plugins: structuredClone(plugins) } },
    { id: 'preset-standard', config: { id: 'standard', plugins: structuredClone(plugins) } },
    { id: 'unrelated', config: { id: 'private', plugins: structuredClone(plugins) } },
    { id: 'dsh-superagent-worker-preset', config: { id: 'private-renamed', plugins: structuredClone(plugins) } }] }];
  writeFileSync(path, JSON.stringify(patch), { mode: 0o600 });
  assert.equal(await migrateLocalTimeouts(home), true);
  plugins[0].config[0].config.timeoutMs = 60000;
  plugins[0].config[1].config.maxTimeoutMs = 600000;
  plugins[1].config.waitTimeoutMs = 32000;
  assert.deepEqual(JSON.parse(readFileSync(path)), patch);
  const before = statSync(path, { bigint: true });
  assert.equal(await migrateLocalTimeouts(home), false);
  execFileSync(process.execPath, [cli('setup-local'), home, dsh]);
  assert.equal(statSync(path, { bigint: true }).mtimeNs, before.mtimeNs);
  assert.equal(existsSync(join(home, 'launch.json')), false);
  writeFileSync(path, '[null]');
  await assert.rejects(migrateLocalTimeouts(home));
  assert.equal(readFileSync(path, 'utf8'), '[null]');
});

test('DSH YAML preserves comments, expressions and unrelated aliases during an idempotent upgrade', async t => {
  const home = temporary(t), path = profileFile(home);
  mkdirSync(join(home, 'profiles/jarvis'), { recursive: true });
  const text = [
    '- id: dsh-superagent-worker-preset', '  disabled: !!js process.platform === "win32"', '  config:',
    '    plugins:', '      - id: bash-sandbox', '        config: {timeoutMs: 5000, maxTimeoutMs: 5000} # keep',
    '      - id: tool-jobs', '        config: {waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000}', '',
  ].join('\n');
  writeFileSync(path, text);
  assert.equal(await migrateLocalTimeouts(home, dsh), true);
  const updated = readFileSync(path, 'utf8');
  assert.ok(updated.includes('# keep'));
  const [row] = await parseProfilePatch(updated, dsh);
  assert.equal(row.disabled.__jsExpr, 'process.platform === "win32"');
  assert.deepEqual(row.config.plugins.map(plugin => plugin.config), [budgets, waits]);
  assert.equal(await migrateLocalTimeouts(home, dsh), false);
  writeFileSync(path, text.replace('config: {timeoutMs:', 'config: &shared {timeoutMs:') + '- id: other\n  config: *shared\n');
  await migrateLocalTimeouts(home, dsh);
  const [changed, other] = await parseProfilePatch(readFileSync(path, 'utf8'), dsh);
  assert.deepEqual(changed.config.plugins[0].config, budgets);
  assert.deepEqual(other.config, { timeoutMs: 5000, maxTimeoutMs: 5000 });
});

test('only the Worker preset passes its timeout policy to nested Cordis groups', async t => {
  const home = temporary(t), path = profileFile(home);
  mkdirSync(join(home, 'profiles/jarvis'), { recursive: true });
  const nested = [
    '- id: custom', '  name: cordis:group', '  config:',
    '    - id: shell', '      name: cordis:group', '      config:',
    '        - id: pwsh-sandbox', '          config: {timeoutMs: 5000, maxTimeoutMs: 5000}',
    '        - id: tool-jobs', '          config: {waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000}',
  ];
  const preset = role => [
    '- id: dsh-superagent-' + role + '-preset', '  name: "@deepseek-ai/dsh-agent-preset"',
    '  config:', '    id: dsh-superagent-' + role, '    plugins:', ...nested.map(line => '      ' + line),
  ];
  const untouched = [...nested, ...preset('router')].join('\n') + '\n';
  writeFileSync(path, untouched);
  assert.equal(await migrateLocalTimeouts(home, dsh), false);
  assert.equal(readFileSync(path, 'utf8'), untouched);
  writeFileSync(path, untouched + preset('worker').join('\n') + '\n');
  assert.equal(await migrateLocalTimeouts(home, dsh), true);
  const output = readFileSync(path, 'utf8');
  assert.ok(output.startsWith(untouched));
  const [custom, router, worker] = await parseProfilePatch(output, dsh);
  const extract = group => group.config[0].config.map(plugin => plugin.config);
  assert.deepEqual(extract(custom), [routerBudgets, routerWaits]);
  assert.deepEqual(extract(router.config.plugins[0]), [routerBudgets, routerWaits]);
  assert.deepEqual(extract(worker.config.plugins[0]), [budgets, waits]);
  assert.equal(await migrateLocalTimeouts(home, dsh), false);
});

test('fresh local profiles and shipped shell groups agree, launch upgrades before loading DSH', async t => {
  const home = temporary(t), path = profileFile(home);
  execFileSync(process.execPath, [cli('setup-local'), home, dsh], { env: { ...process.env, LOCALAPPDATA: '' } });
  const local = JSON.parse(readFileSync(path));
  const patch = await parseProfilePatch(readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8'), dsh);
  const presets = rows => rows.flatMap(row => row.insert ?? []).filter(row => ['dsh-superagent-worker', 'dsh-superagent-router'].includes(row.config?.id));
  const shells = row => row.config.plugins.find(plugin => plugin.id === 'shell').config.filter(plugin => plugin.id.endsWith('-sandbox'));
  for (const rows of [local, patch]) {
    assert.deepEqual(presets(rows).map(row => row.config.id), ['dsh-superagent-worker', 'dsh-superagent-router']);
    for (const row of presets(rows)) {
      const worker = row.config.id === 'dsh-superagent-worker';
      assert.equal(shells(row).length, rows === local ? 1 : 2);
      for (const plugin of shells(row)) assert.deepEqual(plugin.config, worker ? budgets : routerBudgets);
      assert.deepEqual(row.config.plugins.find(plugin => plugin.id === 'tool-jobs').config, worker ? waits : routerWaits);
    }
  }
  const { noWait } = await import('../../lib/process-runtime.js');
  const guard = timeout_ms => noWait({ name: 'job_output', arguments: { wait: true, timeout_ms } }, () => true);
  assert.equal(guard(), undefined);
  assert.equal(guard(routerWaits.waitTimeoutMs), undefined);
  assert.ok(guard(routerWaits.maxWaitTimeoutMs + 1));
  shells(presets(local)[0])[0].config = routerBudgets;
  writeFileSync(path, JSON.stringify(local));
  if (process.platform === 'win32') {
    // Windows requires the startup coordinator. Exercise the setup upgrade on the native PowerShell preset.
    assert.equal(shells(presets(local)[0])[0].id, 'pwsh-sandbox');
    execFileSync(process.execPath, [cli('setup-local'), home, dsh]);
  } else {
    // Stop the real launcher at its credential-source check, before any network listener.
    const missing = join(home, 'nonexistent.sqlite');
    writeFileSync(join(home, 'credential-source.json'), JSON.stringify({ dataFile: missing }));
    const launch = spawnSync(process.execPath, [cli('launch-local'), home], { encoding: 'utf8', timeout: 6000 });
    assert.notEqual(launch.status, 0);
    assert.match(launch.stderr, /unable to open database file/);
  }
  const [worker, router] = presets(JSON.parse(readFileSync(path)));
  assert.deepEqual(shells(worker)[0].config, budgets);
  assert.deepEqual(router, presets(local)[1]);
});

test('a launched service cannot inherit Worker sweep markers through the base environment or overrides', () => {
  const markers = { SUPERJARVIS_RUN_ID: randomUUID(), SUPERJARVIS_RUN_TOKEN: 'org:worker' };
  const base = Object.freeze({ PATH: '/custom/bin', LANG: 'en_US.UTF-8', ...markers });
  for (const overrides of [{}, { SUPERJARVIS_RUN_ID: randomUUID(), SUPERJARVIS_RUN_TOKEN: 'nested:other' }]) {
    const env = buildEnv({ ...overrides, SUPERJARVIS_UPDATE_LAUNCH_ID: 'update' }, base);
    assert.equal(Object.hasOwn(env, 'SUPERJARVIS_RUN_ID'), false);
    assert.equal(Object.hasOwn(env, 'SUPERJARVIS_RUN_TOKEN'), false);
    assert.ok(env.PATH.includes('/custom/bin'));
    assert.equal(env.LANG, base.LANG);
    assert.equal(env.SUPERJARVIS_UPDATE_LAUNCH_ID, 'update');
  }
  assert.equal(base.SUPERJARVIS_RUN_ID, markers.SUPERJARVIS_RUN_ID);
});

test('only the explicit host environment switch can override the three Worker defaults', () => {
  const policy = Object.freeze({ PATH: '/tools', GH_TOKEN: undefined, GIT_CONFIG_GLOBAL: '/isolated', ORG: 'first' });
  const host = { PATH: '/host', GH_TOKEN: 'test-only', GIT_CONFIG_GLOBAL: '/global', OTHER_KEY: 'private' };
  for (const flag of [undefined, '', '0', 'false', 'anything']) {
    const env = workerShellEnvironment(policy, 'org', 'w', { ...host, SUPERJARVIS_INHERIT_HOST_ENV: flag });
    assert.deepEqual(env, { ...policy, SUPERJARVIS_RUN_TOKEN: 'org:w' });
  }
  for (const flag of ['1', 'true']) {
    const env = workerShellEnvironment(policy, 'second', 'two', { ...host, SUPERJARVIS_INHERIT_HOST_ENV: flag });
    assert.deepEqual(env, { PATH: '/host', GH_TOKEN: 'test-only', GIT_CONFIG_GLOBAL: '/global', ORG: 'first',
      SUPERJARVIS_RUN_TOKEN: 'second:two' });
  }
  assert.equal(policy.GH_TOKEN, undefined);
});

function inspectionDenied() {
  if (process.platform !== 'darwin') return;
  const probe = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart=']);
  if (['EPERM', 'EACCES'].includes(probe.error?.code)) return probe.error.code;
  assert.equal(probe.status, 0);
}

function hasError(error, match) {
  return match(error) || error instanceof AggregateError && error.errors.some(child => hasError(child, match));
}

test('real platform shell keeps a command past 5s in the foreground, tags descendants and records the actual spawn', {
  timeout: 30000,
}, async t => {
  assert.ok(available, 'Installed DSH required for the foreground test');
  const windows = process.platform === 'win32', tool = windows ? 'pwsh' : 'bash';
  const patch = await parseProfilePatch(readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8'), dsh);
  const preset = patch.flatMap(row => row.insert ?? []).find(row => row.config?.id === 'dsh-superagent-worker');
  const shell = preset.config.plugins.find(plugin => plugin.id === 'shell').config.find(plugin => plugin.id === tool + '-sandbox');
  const f = await nativeFixture(t, { realCapabilities: true, bashCapabilities: !windows, pwshTimeoutMs: shell.config.timeoutMs,
    inherited: [], local: [], allowedTools: [tool, 'job_list'] });
  await f.ensure();
  const file = join(f.config.workspace, 'run-info');
  const child = 'require("node:fs").writeFileSync("run-info", JSON.stringify([process.env.SUPERJARVIS_RUN_TOKEN,process.env.SUPERJARVIS_RUN_ID]))';
  const journal = nativeShellJournal(f.host.journal.db);
  const wait = windows ? 'Start-Sleep -Milliseconds 5200; ' : 'sleep 5.2 && ';
  const running = f.execute(tool, { description: 'Measure foreground wait', command: wait + 'node -e \'' + child + '\'' });
  const fallback = f.ctx.subprocess.selectContainmentMode('ordinary') === 'fallback';
  let started;
  if (fallback && !windows) {
    // The foreground command has not returned, so only durable spawn evidence is available.
    for (let i = 0; i < 80 && !started; i++) {
      await delay(50);
      started = journal.bySession(f.policy().sessionId).find(item => item.child?.pid && item.outcome === 'dispatching');
    }
  }
  const result = await running;
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(result.value.kind, 'foreground');
  assert.equal(result.value.exitCode, 0);
  const [token, id] = JSON.parse(readFileSync(file));
  assert.equal(token, f.config.instanceId + ':' + f.policy().sessionId);
  const row = journal.get(id);
  assert.equal(row.outcome, 'exited');
  const denied = inspectionDenied();
  if (fallback && !windows) {
    assert.equal(started?.id, id);
    assert.deepEqual(started.child, row.child);
    assert.ok(row.child?.pid > 1);
    assert.equal(row.child.pgid, row.child.pid);
    if (!denied) assert.ok(row.child.startTime);
  }
  assert.equal(f.host.binding(f.policy().sessionId).policy.environment.SUPERJARVIS_RUN_TOKEN, undefined);
  assert.equal(f.ctx.jobs.list(f.policy().sessionId).some(job => job.status === 'running'), false);
  const drain = t.mock.method(f.host.processes, 'drain');
  const stop = () => f.host.dispatch('stopBackground', { sessionId: f.policy().sessionId, keepInbox: false, reason: 'done' });
  if (denied) {
    const unconfirmed = error => hasError(error, item => item.code === denied && item.unavailable === true);
    f.expectCloseFailure(unconfirmed);
    await assert.rejects(stop(), unconfirmed);
    await assert.rejects(f.host.close(), unconfirmed);
    assert.equal(f.host.closed, false);
    assert.equal(journal.get(id).sweep, true);
    t.diagnostic('/bin/ps ' + denied + ' reached stopBackground and close, preserving the sweep marker');
  } else {
    await stop();
    assert.equal(journal.get(id).sweep, false);
  }
  assert.ok(drain.mock.calls[0].arguments[0].has(f.policy().sessionId));
  assert.equal(journal.get(id).stateVersion, row.stateVersion);
  if (!denied) await f.host.close();
  assert.ok(drain.mock.calls.some(call => call.arguments[0] === undefined));
});

test('macOS process inspection rejects markers in argv, other homes and changed start times without exposing environment values',
  async () => {
    const id = randomUUID(), token = 'org:job', runs = new Map([[id, { token }]]);
    const stamp = 'Mon Dec  7 08:11:20 2026';
    const command = '/path with spaces/node fixture-server.mjs';
    const env = 'SUPERJARVIS_RUN_TOKEN=' + token + ' SUPERJARVIS_RUN_ID=' + id;
    const snapshots = [
      [command, env], [command + ' ' + env, ''], [command, env + '-other'], [command, env, true],
      [command, env.replace(token, 'another:job')], [command, env.replace('RUN_TOKEN', 'RUN_TOKEN_BACKUP')],
    ];
    const list = async (file, args) => {
      assert.equal(file, '/bin/ps');
      const includeEnv = args[0] === '-Eww';
      return { stdout: snapshots.map(([argv, vars, reused], i) => {
        const start = reused && !includeEnv ? stamp.replace('11:20', '11:21') : stamp;
        return [1000001 + i, 500, start, argv, includeEnv ? 'HOME=/tmp ' + vars + ' OTHER=private' : ''].join(' ');
      }).join('\n') };
    };
    const selection = process.platform === 'win32' ? 1000001 : undefined;
    assert.deepEqual(await macProcesses(runs, selection, list), [{ id, pid: 1000001, pgid: 500, startTime: stamp }]);
    for (let pid = 1000002; pid <= 1000006; pid++) assert.deepEqual(await macProcesses(runs, pid, list), []);
    for (const code of ['EPERM', 'EACCES']) for (const pid of [selection, 1000001]) {
      await assert.rejects(macProcesses(runs, pid, async () => {
        throw Object.assign(new Error('private'), { code, stdout: 'private' });
      }), error => error.unavailable && error.code === code && !String(error).includes('private') && !error.stdout);
    }
    await assert.rejects(macProcesses(runs, 1000001, async () => {
      throw Object.assign(new Error('ps'), { code: 1, stderr: 'permission denied' });
    }), /未确认/);
  });

test('Linux rejects unreadable local process evidence but ignores verified foreign users and exited processes', async () => {
  const id = randomUUID(), token = 'org:worker', pid = 1000001;
  const runs = new Map([[id, { token }]]), list = () => [String(pid)];
  const stat = pid + ' (shell (test)) S 42 222 ' + '0 '.repeat(16) + '1010 0';
  const environ = 'SUPERJARVIS_RUN_ID=' + id + '\0SUPERJARVIS_RUN_TOKEN=' + token + '\0';
  const files = (uid, error) => path => {
    if (path.endsWith('/status')) return 'Uid:\t' + uid + '\t' + uid + '\t' + uid + '\t' + uid + '\n';
    if (path.endsWith('/stat')) return stat;
    if (error) throw Object.assign(new Error('inspection failed'), { code: error });
    return environ;
  };
  const inspect = (owner, code, only) => linuxProcesses(runs, only, files(owner, code), list, 123);
  assert.deepEqual(inspect(123), [{ pid, pgid: 222, startTime: '1010', id }]);
  assert.deepEqual(inspect(987, 'EPERM'), []);
  for (const gone of ['ENOENT', 'ESRCH']) assert.deepEqual(inspect(123, gone), []);
  for (const code of ['EPERM', 'EACCES']) {
    assert.throws(() => inspect(123, code), { code });
    assert.throws(() => inspect(987, code, pid), { code });
    await assert.rejects(sweepShellProcesses(runs, () => inspect(123, code)), { code });
  }
});

test('orphan sweep rechecks ownership, process start time and PGID at each signal and detects new descendants', async () => {
  const pid = 1000001, pgid = 222, id = randomUUID(), startTime = '1010';
  const child = { pid, pgid, id, startTime };
  const runs = new Map([[id, { token: 'org:session', child }]]);
  const calls = [], signal = (...args) => calls.push(args), pause = async () => {};
  for (const foreign of [{ startTime: '1011' }, { pgid: 333 }, { id: 'other' }, { pid: process.pid }]) {
    let scanned = false;
    await sweepShellProcesses(runs, (_runs, only) => {
      if (only) return [{ ...child, ...foreign }];
      if (scanned) return [];
      scanned = true;
      return [child];
    }, signal, pause);
    assert.deepEqual(calls, []);
  }
  let round = 0;
  const late = { ...child, pid: pid + 1, pgid: pid + 1 };
  await sweepShellProcesses(runs, (_runs, only) => {
    if (only) return [only === pid ? child : late];
    return [[child], [{ ...child, startTime: '1011' }, late], []][round++];
  }, signal, pause);
  assert.deepEqual(calls, [[pid, 'SIGTERM'], [late.pid, 'SIGKILL']]);
  for (const code of ['EPERM', 'EACCES']) {
    await assert.rejects(sweepShellProcesses(runs, () => [child], () => {
      throw Object.assign(new Error('not permitted'), { code });
    }, pause), { code });
  }
  await assert.rejects(sweepShellProcesses(runs, () => [child], signal, pause), /未确认退出/);
});

test('a failed job drain retains evidence and fences late background launches without affecting another session', async t => {
  const { db, journal, restore, input } = shellFixture(t), shell = restore();
  const first = shell.start({ ...input, sweep: true });
  first.result({ kind: 'background', jobId: 'one' });
  const second = shell.start({ ...input, ticketId: 'other', sessionId: 'another', sweep: true });
  const processes = workerProcesses(db, 'org');
  const stopped = [];
  const handle = {
    done: Promise.withResolvers().promise,
    terminate() { stopped.push('terminate'); },
    async waitForExit() { stopped.push('wait'); return true; },
  };
  processes.launch(first, () => handle);
  const denied = inspectionDenied();
  await assert.rejects(processes.drain(new Set(['worker']), false),
    denied ? { code: denied, unavailable: true } : /尚未确认结束/);
  assert.deepEqual(stopped, ['terminate', 'wait']);
  assert.equal(journal.get(first.id).sweep, true);
  assert.equal(shell.pending('ticket'), true);
  assert.throws(() => processes.launch(first, () => assert.fail('late launch')), /取消或已结束/);
  assert.equal(processes.launch(second, () => 'live'), 'live');
  assert.equal(journal.get(second.id).sweep, true);
});

test('a provider error cannot suppress other termination attempts, confirmations or recovery evidence', async t => {
  const { db, journal, restore, input } = shellFixture(t);
  const processes = workerProcesses(db, 'org'), shell = restore(), received = [];
  const attempts = ['first', 'second'].map((command, index) => {
    const attempt = shell.start({ ...input, args: { command }, sweep: true });
    processes.launch(attempt, () => ({
      done: Promise.withResolvers().promise,
      terminate() {
        received.push('stop ' + command);
        if (!index) throw new Error('provider refused termination');
      },
      async waitForExit() { received.push('wait ' + command); return !index; },
    }));
    return attempt;
  });
  const denied = inspectionDenied();
  await assert.rejects(processes.drain(new Set([input.sessionId])), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, denied ? 3 : 2);
    assert.ok(error.errors.some(item => item.message === 'provider refused termination'));
    assert.ok(error.errors.some(item => item.message.includes('还没有退出')));
    if (denied) assert.ok(error.errors.some(item => item.code === denied && item.unavailable));
    return true;
  });
  assert.deepEqual(received.sort(), ['stop first', 'stop second', 'wait first', 'wait second']);
  for (const attempt of attempts) {
    const row = journal.get(attempt.id);
    assert.equal(row.sweep, true);
    assert.equal(row.stateVersion, 1);
    assert.throws(() => journal.save({ ...row, revision: row.revision + 1, stateVersion: -1 }), /Invalid Shell/);
    assert.throws(() => processes.launch(attempt, () => assert.fail()), /取消或已结束/);
  }
});

test('Windows provider bookkeeping retains lost handles until the process tree has a durable exit confirmation', async t => {
  const { db, journal, restore, input } = shellFixture(t);
  // Only select the provider-only branch. The platform shell test below
  // separately exercises the installed provider on a real Windows host.
  const owner = () => {
    t.mock.property(process, 'platform', 'win32');
    try { return workerProcesses(db, 'org'); } finally { t.mock.restoreAll(); }
  };
  const attempt = restore().start({ ...input, sweep: true });
  const finished = Promise.withResolvers(), exited = Promise.withResolvers();
  const running = owner();
  running.launch(attempt, () => ({
    done: finished.promise, terminate() {}, waitForExit: () => exited.promise,
  }));
  attempt.result({ exitCode: 0 });
  const before = journal.get(attempt.id);
  finished.resolve();
  await assert.rejects(owner().drain(), /缺少进程退出记录/);
  assert.deepEqual(journal.get(attempt.id), before);
  exited.resolve(true);
  await delay(0);
  assert.equal(journal.get(attempt.id).providerExited, true);
  assert.equal(journal.get(attempt.id).sweep, true);
  await assert.rejects(owner().drain(undefined, false), /尚未确认结束/);
  assert.equal(journal.get(attempt.id).sweep, true);
  await owner().drain();
  assert.equal(journal.get(attempt.id).sweep, false);
  assert.equal(journal.get(attempt.id).stateVersion, before.stateVersion);
});

test('cleanup verifies the owned service exit or reports denied inspection, without touching a different home', {
  timeout: 20000,
}, async t => {
  const { db, restore, input, journal } = shellFixture(t);
  const attempt = restore().start({ ...input, sweep: true });
  const token = 'org:' + input.sessionId;
  const processes = workerProcesses(db, 'org');
  const start = id => {
    const service = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      env: { SUPERJARVIS_RUN_TOKEN: token, SUPERJARVIS_RUN_ID: id }, detached: true, stdio: 'ignore',
    });
    t.after(() => { if (service.exitCode === null && !service.signalCode) service.kill('SIGKILL'); });
    return service;
  };
  const foreign = start(randomUUID());
  const sessions = new Set([input.sessionId]);
  if (process.platform === 'win32') {
    // Use the actual Windows provider so its Job Object or taskkill tree owns exit confirmation.
    const f = await nativeFixture(t, { realCapabilities: true, local: [], inherited: [], allowedTools: [] });
    const handle = processes.launch(attempt, () => f.ctx.subprocess.spawn({
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], cwd: f.config.workspace,
      env: { SUPERJARVIS_RUN_TOKEN: token, SUPERJARVIS_RUN_ID: attempt.id },
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: 'inherit' }, graceMs: 1000,
    }));
    attempt.result({ kind: 'background', jobId: 'owned-job' });
    await processes.drain(sessions);
    assert.equal(await handle.waitForExit(AbortSignal.timeout(1000)), true);
    assert.equal(journal.get(attempt.id).sweep, false);
  } else {
    const own = start(attempt.id), exited = new Promise(resolve => own.once('exit', resolve));
    attempt.result({ exitCode: 0 });
    const before = journal.get(attempt.id), denied = inspectionDenied();
    if (denied) {
      const unconfirmed = { code: denied, unavailable: true };
      await assert.rejects(processes.drain(sessions), unconfirmed);
      assert.deepEqual(journal.get(attempt.id), before);
      // A new owner must retry the exact marker after a failed sweep.
      await assert.rejects(workerProcesses(db, 'org').drain(), unconfirmed);
      assert.equal(journal.get(attempt.id).sweep, true);
      assert.equal(own.exitCode, null);
      assert.equal(own.signalCode, null);
      t.diagnostic('/bin/ps ' + denied + ' blocked inspection. Both owners reported unconfirmed cleanup.');
    } else {
      await processes.drain(sessions);
      await Promise.race([exited, delay(1000, 'timeout', { ref: false }).then(value => assert.fail(value))]);
      assert.equal(journal.get(attempt.id).sweep, false);
    }
    assert.equal(journal.get(attempt.id).stateVersion, before.stateVersion);
  }
  assert.equal(foreign.exitCode, null);
  assert.equal(foreign.signalCode, null);
});
