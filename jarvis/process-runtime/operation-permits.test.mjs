import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { OperationPermits } from './operation-permits.mjs';
import { LaunchLock } from './operation-changes.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'worker-permit-'));
  const manager = { instances: new Map(), topologyTransitions: new Set(), capabilityTransitions: new Set(),
    capabilityHolds: new Map(), launchLock: new LaunchLock(root) };
  t.after(() => { manager.launchLock.close(); rmSync(root, { recursive: true, force: true }); });
  function epoch(owner) {
    const id = randomUUID();
    writeFileSync(join(owner.config.stateDir, 'operation-epochs', id), '');
    return id;
  }
  const permits = new OperationPermits(manager), queries = [];
  const create = (id, parent) => {
    const stateDir = mkdtempSync(join(root, id));
    const owner = { phase: 'running', operationProtocol: 2, pullProtocol: 1, generation: 1, stopEpoch: 0,
      config: { instanceId: id, stateDir, allowedParents: parent ? [parent.config.instanceId] : [], delegationTargets: [] } };
    mkdirSync(join(stateDir, 'operation-epochs'));
    owner.edge = { instanceId: id, assignmentId: id + '-assignment', decisionId: id + '-decision',
      ticketId: id + '-ticket', delegationId: id + '-delegation' };
    owner.tools = ['bash', 'pwsh'];
    if (parent) parent.config.delegationTargets.push({ instanceId: id, tools: owner.tools });
    owner.epoch = epoch(owner);
    owner.peer = { call: async (method, request) => {
      assert.equal(method, 'taskMaterials.permitScope');
      queries.push(id);
      await owner.wait;
      return { round: request.round, authorized: true, binding: request.parent, tools: owner.tools,
        epoch: owner.epoch, parent: parent?.edge };
    } };
    manager.instances.set(id, owner);
    return owner;
  };
  const group = create('group'), supervisor = create('supervisor', group), worker = create('worker', supervisor);
  const open = (tool = 'bash', ticketId = 'ticket') => {
    const assignmentId = 'assignment';
    const gate = permits.gate(worker, worker.generation).open({ sessionId: 'worker-' + ticketId, ticketId, assignmentId, tool });
    const input = { ticket: { id: ticketId, decisionId: 'decision' }, assignment: { id: assignmentId },
      invocation: { parent: supervisor.edge, tool, operations: ['execute'] } };
    const request = async () => {
      const verify = await permits.check(worker, input, gate.id, worker.epoch);
      verify();
      permits.complete(gate.id, { requirements: [], facts: [] }, input);
      gate.accept({ id: gate.id, contract: epoch(worker) });
    };
    return { request, launch: () => gate.lock(() => gate.check(true)), finish: gate.finish };
  };
  return { permits, group, supervisor, worker, open, epoch, queries };
}

test('concurrent shell tools intersect each upstream grant and never borrow a sibling decision', async t => {
  const { group, open, queries, permits } = fixture(t);
  group.tools = ['bash'];
  const denied = open('pwsh'), allowed = open();
  await Promise.all([assert.rejects(denied.request(), /未授权/), allowed.request()]);
  assert.throws(denied.launch);
  allowed.launch();
  denied.finish(); allowed.finish();
  assert.deepEqual(queries, ['supervisor', 'group']);
  const independent = open('bash', 'another-ticket');
  await independent.request(); independent.launch(); independent.finish();
  assert.deepEqual(queries, ['supervisor', 'group', 'supervisor', 'group']);
  assert.equal(permits.stats().pending, 0);
});

test('a dropped withdrawal notice and a restored grant cannot authorize a previously queued command', async t => {
  const { group, open, epoch, queries } = fixture(t);
  const old = open();
  await old.request();
  unlinkSync(join(group.config.stateDir, 'operation-epochs', group.epoch));
  group.epoch = epoch(group);
  assert.throws(old.launch);
  const fresh = open();
  await fresh.request(); fresh.launch();
  assert.throws(old.launch);
  assert.equal(queries.length, 4);
  old.finish(); fresh.finish();
});

test('a new generation and a changed reply identity both invalidate the entire in-flight query', async t => {
  const { group, open, permits } = fixture(t);
  const wait = Promise.withResolvers();
  group.wait = wait.promise;
  const original = group.peer.call;
  const entered = Promise.withResolvers();
  group.peer.call = (...args) => { entered.resolve(); return original(...args); };
  const a = open();
  const answer = a.request();
  await entered.promise;
  group.generation++;
  wait.resolve();
  await assert.rejects(answer);
  assert.throws(a.launch);
  a.finish();
  group.peer.call = async (...args) => ({ ...await original(...args), round: 'other' });
  const b = open();
  await assert.rejects(b.request());
  assert.throws(b.launch);
  b.finish();
  assert.equal(permits.stats().scopes, 0);
});
