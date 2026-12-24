import assert from 'node:assert/strict';
import test from 'node:test';
import { available, nativeFixture } from './native-host-fixture.mjs';

test('native execution passes the bound Worker assignment and cannot bypass an action-time refusal', { skip: !available }, async t => {
  const f = await nativeFixture(t, { allowedTools: ['web_fetch'], inherited: ['web_fetch'], local: [] });
  await f.ensure();
  const approvals = [];
  f.transport.callbacks.authorize = async (id, operation, name, file, assignmentId) => {
    assert.equal(id, f.policy().sessionId);
    assert.equal(name, 'web_fetch');
    assert.equal(operation, 'tool');
    assert.equal(file, undefined);
    approvals.push(assignmentId);
    if (approvals.length !== 2) throw new Error('No current permission');
  };
  for (const expected of [true, false, true]) assert.equal((await f.execute('web_fetch')).isError, expected);
  assert.deepEqual(approvals, ['assignment-one', 'assignment-one', 'assignment-one']);
  assert.equal(f.toolCalls.length, 1);
});

import { verifyOperationParents } from './manager.mjs';

test('external operations revalidate every original parent without waking stopped departments or borrowing a later generation', async () => {
  const calls = [];
  const manager = { instances: new Map(), capabilityHolds: new Map(), topologyTransitions: new Set(), capabilityTransitions: new Set() };
  const instance = (instanceId, parent) => {
    const item = { config: { instanceId, allowedParents: parent ? [parent] : [] }, pullProtocol: 1, phase: 'running', stopEpoch: 0, generation: 1,
      peer: { async call(name, request) {
        assert.equal(name, 'taskMaterials.permit');
        assert.equal(request.parent.instanceId, instanceId);
        assert.equal(request.tool, 'web_fetch');
        calls.push([request.receiver, instanceId]);
        return { authorized: true, ...(parent && { parent: { instanceId: parent } }) };
      } } };
    manager.instances.set(instanceId, item);
    return item;
  };
  const root = instance('root'), parent = instance('manager', 'root'), child = instance('test', 'manager');
  const check = () => verifyOperationParents(manager, child, { tool: 'web_fetch', parent: { instanceId: 'manager' } });
  const verify = await check();
  assert.deepEqual(calls, [['test', 'manager'], ['manager', 'root']]);
  await verify();
  assert.equal(calls.length, 4);
  root.generation++;
  await assert.rejects(verify(), /owner changed/);
  root.phase = 'stopped';
  await assert.rejects(check(), /owner changed/);
  root.phase = 'running';
  const second = await check();
  parent.peer.call = async () => ({ authorized: true });
  await assert.rejects(second(), /chain changed/);
  parent.peer.call = async () => ({ authorized: false });
  await assert.rejects(check(), /not authorized/);
});
