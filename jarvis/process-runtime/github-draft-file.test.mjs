import assert from 'node:assert/strict';
import test from 'node:test';
import { DelegatedGithubDrafts } from './github-draft.mjs';

function team() {
  const branches = { repository: 'example/project', head: 'source', base: 'target' };
  const candidateSha = 'c'.repeat(40), baseSha = 'b'.repeat(40), operationId = 'a'.repeat(64);
  const registration = { ...branches, candidateSha, baseSha, operationId, ownerInstanceId: 'manager', ticketId: 'group-ticket', workRef: 'JW-12345' };
  const instances = new Map(), calls = [];
  const state = { revoked: false, afterRead() {} };
  for (const [id, parent, child] of [['group', null, 'manager'], ['manager', 'group', 'developer'], ['developer','manager',null]]) {
    const config = { instanceId: id, allowedParents: parent ? [parent] : [], delegationTargets: child ? [{ instanceId: child }] : [] };
    const item = { config, generation: 1, phase: 'running', peer: { async call(method, input) {
      calls.push({ id, method });
      if (method === 'githubDraft.fileBinding') {
        assert.equal(input.ticketId, id + '-ticket'); assert.equal(input.assignmentId, id + '-assignment');
        if (state.revoked) throw new Error('This read assignment is no longer active');
        if (!parent) return { registration, operationId };
        return { parent: { delegationId: parent + '-' + id, parentInstanceId: parent, parentTicketId: parent + '-ticket',
          parentAssignmentId: parent + '-assignment', childInstanceId: id, childTicketId: id + '-ticket', childAssignmentId: id + '-assignment' } };
      }
      assert.equal(method, 'githubDraft.readIssuedFile'); assert.equal(id, 'manager'); assert.equal(input.groupInstanceId, 'group');
      assert.equal(input.registration, registration); assert.ok(!('token' in input));
      state.afterRead();
      return { receipt: { ...branches, candidateSha, baseSha, operationId }, path: input.path };
    } } };
    instances.set(id, item);
  }
  const broker = new DelegatedGithubDrafts(id => instances.get(id), () => false);
  return { calls, state, registration, instances, read: (id, version = candidateSha) => broker.readDeliveredFile(instances.get(id), 1, {
    ...branches, ticketId: id + '-ticket', assignmentId: id + '-assignment', path: 'docs/result.md', candidateSha: version }) };
}

for (const id of ['developer', 'manager']) {
  test('the active ' + id + ' file reviewer uses the originally registered owner without opening a write lease', async () => {
    const t = team(), file = await t.read(id);
    assert.equal(file.receipt.operationId, t.registration.operationId);
    assert.equal(t.calls.filter(call => call.method === 'githubDraft.readIssuedFile').length, 1);
    assert.ok(t.calls.every(call => ['githubDraft.fileBinding','githubDraft.readIssuedFile'].includes(call.method)));
  });
}
test('refuses a different candidate, a changed owner, and a broken parent relationship', async () => {
  const t = team();
  await assert.rejects(t.read('developer', 'd'.repeat(40)), /原单/);
  t.registration.ownerInstanceId = 'group';
  await assert.rejects(t.read('developer'), /原单/);
  t.registration.ownerInstanceId = 'manager';
  t.instances.get('manager').config.delegationTargets = [];
  await assert.rejects(t.read('developer'), /relationship/);
  assert.ok(t.calls.every(call => call.method === 'githubDraft.fileBinding'));
});
test('withholds file contents if the read assignment closes during the owner request', async () => {
  const t = team();
  t.state.afterRead = () => { t.state.revoked = true; };
  await assert.rejects(t.read('developer'), /no longer active/);
});
