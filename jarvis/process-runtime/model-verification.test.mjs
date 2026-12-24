import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OperationPermits } from './operation-permits.mjs';
import { LaunchLock } from './operation-changes.mjs';

const name = 'run_model_verification';
const selection = {
  instanceId: 'dev', ticketId: 'dev-ticket', assignmentId: 'dev-assignment', decisionId: 'dev-decision',
  acceptanceId: 'browser-check', binding: 'b'.repeat(64),
};
const edge = { instanceId: 'root', delegationId: 'd', ticketId: 'root-ticket', assignmentId: 'root-job', decisionId: 'root-decision' };
function fixture(t, grant = [name]) {
  const dir = mkdtempSync(join(tmpdir(), 'model-verify-')), launchLock = new LaunchLock(dir);
  t.after(() => { launchLock.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = instanceId => {
    const stateDir = join(dir, instanceId);
    mkdirSync(join(stateDir, 'operation-epochs'), { recursive: true });
    const marker = () => {
      const id = randomUUID();
      writeFileSync(join(stateDir, 'operation-epochs', id), '');
      return id;
    };
    return { phase: 'running', generation: 1, stopEpoch: 0, pullProtocol: 1, operationProtocol: 2, marker, epoch: marker(), peer: {},
      config: { stateDir, instanceId, workerTools: [name], allowedParents: [], delegationTargets: [] } };
  };
  const root = owner('root'), dev = owner('dev');
  root.config.delegationTargets.push({ instanceId: 'dev', tools: [name] });
  dev.config.allowedParents.push('root');
  const proof = { workRef: 'JW-123', matterId: 'm-1', version: 'a'.repeat(40), requirementsRevision: '1'.repeat(64),
    step: { instanceId: 'dev', channel: 'browser', id: selection.acceptanceId } };
  const attested = [];
  root.peer.call = async (method, input) => {
    if (method === 'taskMaterials.permitScope') return { round: input.round, binding: edge, epoch: root.epoch, authorized: true, tools: grant };
    assert.equal(method, 'modelVerification.scope');
    attested.push(input);
    return proof;
  };
  const requests = [];
  const manager = { instances: new Map([['root', root], ['dev', dev]]), topologyTransitions: new Set(),
    capabilityTransitions: new Set(), capabilityHolds: new Map(), launchLock, modelVerification: async (input, guard) => {
      requests.push({ input, guard });
      return { status: 'pending' };
    } };
  const permits = new OperationPermits(manager), api = permits.gate(dev, 1);
  const worker = new AbortController(), control = new AbortController();
  const { ticketId, assignmentId, decisionId, acceptanceId } = selection;
  const sessionId = 'worker-' + ticketId;
  const call = api.open({ sessionId, ticketId, assignmentId, tool: name, acceptanceId,
    signal: worker.signal, assertCurrent: () => { if (dev.changed) throw new Error('assignment changed'); } });
  const contract = dev.marker();
  const admit = async () => {
    const input = { ticket: { id: ticketId, decisionId }, assignment: { id: assignmentId },
      invocation: { parent: edge, tool: name, operations: ['verify'] } };
    const verify = await permits.check(dev, input, call.id, dev.epoch);
    verify();
    permits.complete(call.id, { requirements: [], facts: [] }, input);
  };
  const invoke = (patch = {}) => api.verifyModel({ id: call.id, selection, sessionId, contract, ...patch }, control.signal);
  return { requests, attested, root, dev, proof, contract, permits, call, worker, control, invoke, admit, manager };
}

test('a private operation id cannot be reused or substituted for another assignment, step, ticket, department or session', async t => {
  const f = fixture(t);
  await assert.rejects(f.invoke());
  await f.admit();
  for (const key of ['instanceId', 'ticketId', 'assignmentId', 'decisionId', 'acceptanceId']) {
    await assert.rejects(f.invoke({ selection: { ...selection, [key]: 'other' } }));
  }
  await assert.rejects(f.invoke({ sessionId: 'another-session' }));
  await assert.rejects(f.invoke({ id: randomUUID() }));
  assert.deepEqual(f.attested, []);
  await f.invoke();
  assert.deepEqual(f.attested, [{ ticketId: edge.ticketId, assignmentId: edge.assignmentId, decisionId: edge.decisionId, selection }]);
  await assert.rejects(f.invoke());
  assert.equal(f.requests.length, 1);
  f.call.finish();
  assert.throws(() => f.requests[0].guard.send(() => {}));
});

test('read access, general shell access, a changed grant or a changed plan cannot authorize a billable operation', async t => {
  const denied = fixture(t, ['read', 'bash']);
  await assert.rejects(denied.admit(), /未授权/);
  await assert.rejects(denied.invoke());
  assert.deepEqual(denied.requests, []);
  for (const change of [f => { f.root.config.workerTools = ['read']; },
    f => { f.root.config.delegationTargets[0].tools = ['read']; }, f => { f.proof.step.id = 'changed'; },
    f => { delete f.proof.version; }]) {
    const f = fixture(t);
    await f.admit();
    change(f);
    const result = await f.invoke().catch(() => undefined);
    if (result) assert.equal(result.code, 'plan_missing');
    assert.deepEqual(f.requests, []);
  }
});

test('every send rechecks the live chain even with a delayed or lost invalidation notice', async t => {
  for (const change of [f => { f.root.stopEpoch++; }, f => { f.dev.changed = true; },
    f => f.worker.abort(), f => f.control.abort(), f => f.permits.revoke(f.root, edge.ticketId),
    f => f.permits.revokeEpoch(f.root, f.root.epoch), f => f.permits.revokeEpoch(f.dev, f.contract),
    f => unlinkSync(join(f.dev.config.stateDir, 'operation-epochs', f.contract)),
    f => unlinkSync(join(f.root.config.stateDir, 'operation-epochs', f.root.epoch))]) {
    const f = fixture(t);
    await f.admit();
    let sent = 0;
    f.manager.modelVerification = async (_input, guard) => {
      guard.send(() => sent++);
      change(f);
      assert.throws(guard.check);
      assert.throws(() => guard.send(() => sent++));
      return { status: 'blocked' };
    };
    assert.deepEqual(await f.invoke(), { status: 'blocked' });
    assert.equal(sent, 1);
  }
});

test('a provider error cannot expose private diagnostics or permit a second job', async t => {
  const f = fixture(t);
  await f.admit();
  f.manager.modelVerification = async () => { throw new Error('private diagnostics'); };
  await assert.rejects(f.invoke(), { message: 'Model verification receipt unavailable' });
  await assert.rejects(f.invoke());
  assert.equal(f.attested.length, 1);
});
