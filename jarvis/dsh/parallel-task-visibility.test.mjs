import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { GatewayLedger, key } from '../../lib/jarvis-gateway.js';
import { Store } from '../../lib/process-runtime.js';
import { TaskVisibility } from './task-visibility.mjs';

const at = '2026-11-18T01:00:00.000Z', later = '2026-11-18T02:00:00.000Z';
function fixture(t, ids = ['root', 'studio']) {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-task-visibility-')), rootDir = join(directory, 'system'), stores = {}, ledgers = {};
  const nodes = ids.map(id => ({ id, parent: id === 'root' ? null : 'root', name: id === 'root' ? '集团中枢' : `组织${id}` }));
  const phases = new Map(ids.map(id => [id, 'running']));
  for (const id of ids) {
    const state = join(rootDir, 'instances', id, 'state'); mkdirSync(state, { recursive: true });
    stores[id] = new Store(join(state, 'orchestrator.sqlite'));
    ledgers[id] = new GatewayLedger(join(state, 'jarvis-gateway.sqlite'), { deploymentId: `test-${id}`, principalId: 'user' });
  }
  let binding = { conversationId: 'conversation-a', dshSessionId: 'daily-a', generation: 3, status: 'ready' };
  const runtime = { store: { sessionBinding: () => binding }, state: async () => ({ binding, runtime: 'dsh', turns: [] }),
    gateway: { service: () => undefined, legacyService: () => undefined } };
  const system = { rootDir, nodes, manager: { status: () => ({ instances: [...phases].map(([instanceId, phase]) => ({ instanceId, phase })) }),
    state: () => { throw new Error('Task reads must never invoke state/tick'); }, gateway: () => { throw new Error('Task reads must never invoke Gateway'); },
    management: () => { throw new Error('Task reads must never start a management owner'); } } };
  const tasks = new TaskVisibility({ runtime, system });
  t.after(() => {
    for (const ledger of Object.values(ledgers)) ledger.close(); for (const store of Object.values(stores)) store.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith('jarvis-task-visibility-'));
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, rootDir, stores, ledgers, runtime, system, phases, tasks, bind: value => { binding = value; } };
}
function work(f, n, { ticketId, summary = `原始任务${n}`, quote = `用户原始目标${n}`, conversationId = 'conversation-a' } = {}) {
  const workRef = `JW-work-${n}`, command = { id: `command-${n}`, workRef, triggerId: `trigger-${n}`, threadId: `thread-${n}`, operation: 'new',
    hash: `hash-${n}`, identity: { deploymentId: 'test-root', principalId: 'user' }, receivedAt: at, summary, quote, references: [],
    origin: { conversationId, userMessageId: `user-${n}`, text: quote, source: 'user', at } };
  f.ledgers.root.enqueue(command);
  if (ticketId) f.ledgers.root.settle(command.id, { commandId: command.id, payloadHash: command.hash, triggerId: command.triggerId,
    outcome: 'applied', ticketId, at: later });
  return { command, workRef };
}
function ticket(id, extra = {}) {
  return { id, title: `执行侧任务${id}`, decisionId: `decision-${id}`, mandate: { strength: 'explicit', policyVersion: 'test',
    actor: { source: 'jarvis', id: 'user' }, scope: '既有范围', basis: { via: 'direct' } }, channels: [], inputs: [], undelivered: [],
    origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] }, execution: { name: 'Worker', directory: 'C:\\isolated-task', assignment: '既有派工' },
    assignments: [{ id: `assignment-${id}`, state: 'running', createdAt: at, startedAt: at }], createdAt: at, updatedAt: later, ...extra };
}
function delegated(f, { snapshot = true, phase = 'routed', childReport = 'progress' } = {}) {
  const parent = ticket('parent'), child = ticket('child');
  const task = work(f, 'parent', { ticketId: parent.id });
  parent.origin = { triggerId: task.command.triggerId, triggerIds: [task.command.triggerId] };
  const request = { targetInstanceId: 'studio', delegationId: 'delegation-1', parentTicketId: parent.id, parentAssignmentId: parent.assignments[0].id,
    parentDecisionId: parent.decisionId, operation: 'submit', commandId: 'delegation-submit', path: ['root'], tools: ['read'], text: parent.title };
  child.mandate.basis = { via: 'delegation', delegation: { delegationId: request.delegationId, parentInstanceId: 'root', parentTicketId: parent.id,
    parentAssignmentId: request.parentAssignmentId, parentDecisionId: parent.decisionId, tools: ['read'], path: ['root'] } };
  child.assignments[0].report = { state: childReport, summary: '下级真实进展', at: later };
  const binding = { request, commands: {}, ...(snapshot ? { snapshot: { delegationId: request.delegationId, parentTicketId: parent.id,
    parentAssignmentId: request.parentAssignmentId, childInstanceId: 'studio', status: 'running', ticketId: child.id, assignmentId: child.assignments[0].id, receipts: {} } } : {}) };
  f.stores.root.tickets.save(parent);
  f.stores.root.set(`process-delegation:route:${parent.origin.triggerId}`, 'studio');
  f.stores.root.set(`process-delegation:out:${key(parent.id, request.parentAssignmentId)}`, binding);
  f.stores.studio.set(`process-delegation:in:${request.delegationId}`, { source: 'root', request, phase,
    commands: { [request.commandId]: { request, hash: 'hash', at } } });
  if (phase === 'routed') f.stores.studio.tickets.save(child);
  return { ...task, parent, child, request, binding };
}


for (const targets of [['studio', 'qa'], ['qa', 'studio']]) {
  test('parallel origin and a human question survive an active sibling in order ' + targets.join(','), t => {
    const f = fixture(t, ['root', 'studio', 'qa']);
    const { request, binding, parent, child, workRef } = delegated(f);
    const assignment = parent.assignments[0];
    assignment.executionTargets = targets;
    assignment.executionTarget = targets[0];
    assignment.report = { state: 'blocked', at: later, summary: 'studio needs decision' };
    parent.attention = { id: 'parent-q', question: 'test question?' };
    child.attention = { id: 'studio-q', question: 'test question?' };
    child.assignments[0].report = { state: 'blocked', at: later, summary: 'Need decision' };
    f.stores.root.tickets.save(parent);
    f.stores.studio.tickets.save(child);
    f.stores.root.delete('process-delegation:out:' + key(parent.id, assignment.id));
    const outbound = target => 'process-delegation:out:' + key(parent.id, assignment.id, target);
    f.stores.root.set(outbound('studio'), { ...binding, parallelTarget: 'studio',
      question: { parentId: parent.attention.id, childId: child.attention.id },
      snapshot: { ...binding.snapshot, status: 'blocked', question: { id: 'studio-q', text: child.attention.question } } });
    const nextRequest = { ...request, delegationId: 'second', targetInstanceId: 'qa' };
    const qa = ticket('qa-child');
    qa.assignments[0].report = { state: 'progress', summary: 'qa in progress', at: later };
    qa.mandate.basis = { via: 'delegation', delegation: { ...nextRequest, parentInstanceId: 'root' } };
    const snapshot = { ...binding.snapshot, delegationId: 'second', childInstanceId: 'qa', ticketId: qa.id, assignmentId: qa.assignments[0].id };
    f.stores.qa.tickets.save(qa);
    f.stores.root.set(outbound('qa'), { request: nextRequest, commands: {}, parallelTarget: 'qa', snapshot });
    const read = () => f.tasks.detail(workRef, { conversationId: 'conversation-a' }).item;
    const projection = read();
    for (const organizationId of targets) {
      const reversed = f.tasks.list({ organizationId }).items[0];
      assert.equal(reversed.workRef, workRef);
      assert.equal(reversed.logs.traceId, projection.logs.traceId);
      assert.equal(reversed.owner.instanceId, 'root');
    }
    assert.equal(projection.stage.action, 'answer');
    assert.equal(projection.execution.instanceId, 'studio');
    assert.equal(projection.progress.organizationId, 'studio');
    assert.deepEqual(projection.delegations.map(d => d.to.instanceId), targets);
    qa.attention = { id: 'qa-q', question: 'Which browser?' };
    f.stores.qa.tickets.save(qa);
    assert.equal(read().execution.instanceId, 'studio');
    parent.cancellation = { requestedAt: later, reason: 'stop' };
    f.stores.root.tickets.save(parent);
    assert.equal(read().statusLabel, '正在取消，等待确认');
    f.stores.root.set(outbound('qa'), { ...binding, parallelTarget: 'studio' });
    assert.equal(f.tasks.list({ organizationId: 'qa' }).items[0].workRef, null);
  });
}
