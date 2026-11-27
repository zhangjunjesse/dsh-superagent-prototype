import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DelegatedGithubDrafts } from './github-draft.mjs';

const candidate = { repository: 'acme/widgets', head: 'feature/filters', base: 'main', candidateSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) };
const request = { ...candidate, ticketId: 'dev-ticket', assignmentId: 'dev-assignment' };
const link = (parent, child) => ({
  delegationId: parent + '-' + child, parentInstanceId: parent, parentTicketId: parent + '-ticket',
  parentAssignmentId: parent + '-assignment', parentDecisionId: parent + '-decision', childInstanceId: child,
  childTicketId: child + '-ticket', childAssignmentId: child + '-assignment', childDecisionId: child + '-decision',
});

function organizations(beforeCreate = () => {}) {
  let broker, cancelled = false;
  const writes = [], parents = { dev: 'management', management: 'group' }, instances = new Map();
  for (const [id, child] of [['group', 'management'], ['management', 'dev'], ['dev', null]]) {
    const item = { phase: 'running', generation: 1, config: { instanceId: id, allowedParents: parents[id] ? [parents[id]] : [],
      delegationTargets: child ? [{ instanceId: child }] : [] } };
    item.peer = { async call(method, input) {
      if (method === 'githubDraft.binding') {
        assert.equal(input.ticketId, id + '-ticket');
        assert.equal(input.assignmentId, id + '-assignment');
        assert.deepEqual(input.child, child ? link(id, child) : undefined);
        if (id === 'group' && cancelled) throw Error('Original grant revoked');
        return parents[id] ? { parent: link(parents[id], id) } : { operationId: '1'.repeat(64), allowPush: false };
      }
      assert.equal(method, 'githubDraft.perform');
      assert.equal(id, 'management');
      beforeCreate(() => { cancelled = true; }, instances);
      await broker.authorize(item, 1, { token: input.token, phase: 'create' });
      writes.push(input.operationId);
      return { ...candidate, number: 31, url: 'https://github.com/acme/widgets/pull/31',
        draft: true, observedBaseSha: candidate.baseSha, operationId: input.operationId };
    } };
    instances.set(id, item);
  }
  broker = new DelegatedGithubDrafts(id => instances.get(id), () => false);
  return { deliver: () => broker.deliver(instances.get('dev'), 1, request), writes };
}

test('a department delivers through its actual parent and a replay retains the original operation identity', async () => {
  const team = organizations();
  const receipt = await team.deliver();
  assert.equal(receipt.url, 'https://github.com/acme/widgets/pull/31');
  assert.equal((await team.deliver()).operationId, receipt.operationId);
});

test('the original group cancelling after inspection prevents the management connection from creating a draft', async () => {
  const team = organizations(revoke => revoke());
  await assert.rejects(team.deliver(), /revoked/);
  assert.deepEqual(team.writes, []);
});

test('restarting the worker organization fences the old request before a remote write', async () => {
  const team = organizations((_revoke, instances) => { instances.get('dev').generation++; });
  await assert.rejects(team.deliver(), /no longer owns/);
  assert.deepEqual(team.writes, []);
});

test('removing a direct department relationship prevents a previously dispatched draft from being created', async () => {
  const team = organizations((_revoke, instances) => { instances.get('management').config.delegationTargets = []; });
  await assert.rejects(team.deliver(), /relationship changed/);
  assert.deepEqual(team.writes, []);
});
