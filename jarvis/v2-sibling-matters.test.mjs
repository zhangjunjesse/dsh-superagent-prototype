import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from './store.mjs';
import { mutateProject, mutateMatter, readProjectsMattersView } from './projects-matters.mjs';
import { splitSiblingMatters, matterControlView, controlMatter } from './dsh/matter-control.mjs';

async function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const binding = store.initializeSessionBinding();
  await mutateProject(store, { revision: 0, action: 'create', id: 'site', name: '网站', mode: 'sj' });
  const milestones = [{ title: '先看活动页', targetMilestone: '交互 Demo', acceptanceCriteria: '按钮可点击' },
    { title: '正式发布活动页', targetMilestone: '更新生产', acceptanceCriteria: '核对线上版本' }];
  const input = { revision: 1, projectId: 'site', requestId: 'split-12345', milestones };
  return { runtime: { store }, store, binding, input, view: () => readProjectsMattersView(store) };
}

test('distinct milestones share one project but have independent work, pauses and acceptance', async t => {
  const f = await fixture(t);
  const split = await splitSiblingMatters(f.runtime, f.input);
  const [demo, release] = split.matterIds;
  assert.notEqual(demo, release);
  assert.deepEqual(await splitSiblingMatters(f.runtime, f.input), split);
  const before = matterControlView(f.runtime, await f.view());
  assert.equal(before.matters.length, 2);
  for (const matter of before.matters) {
    assert.deepEqual(matter.siblingMatterIds, [matter.id === demo ? release : demo]);
    assert.equal(matter.projectId, 'site');
    assert.equal(matter.activeWorkRef, null);
    assert.deepEqual(matter.workRefs, []);
    assert.equal(matter.involvement, 'deep');
  }
  await controlMatter(f.runtime, { revision: split.revision, matterId: demo, requestId: 'demo-pause', action: 'pause' });
  const after = await f.view();
  assert.equal(after.matters.find(m => m.id === demo).status, 'paused');
  assert.equal(after.matters.find(m => m.id === release).status, 'active');
  assert.equal(after.matters.find(m => m.id === release).acceptanceCriteria, '核对线上版本');
  assert.equal(f.store.turns().length, 0);
});

test('invalid or duplicate milestones, stale selections and changed request ids cannot leave a partial split', async t => {
  const { runtime, input, view } = await fixture(t);
  const [a,b] = input.milestones;
  for (const fields of [{ milestones: [a, a] }, { milestones: [a, { ...b, title: '' }] },
    { revision: 0 }, { matterId: 'missing' }, { projectId: 'missing' }, { milestones: [a, { ...b, workRef: 'JW-other' }] }]) {
    await assert.rejects(splitSiblingMatters(runtime, { ...input, ...fields }));
    assert.equal((await view()).matters.length, 0);
    assert.equal((await view()).revision, 1);
  }
  await splitSiblingMatters(runtime, input);
  await assert.rejects(splitSiblingMatters(runtime, { ...input, milestones: [b, a] }), { status: 409 });
  assert.equal((await view()).matters.length, 2);
});

test('splitting preserves the signed must_reuse requirement and cannot recreate automatic authority', async t => {
  const { runtime, input, store, binding } = await fixture(t);
  await mutateMatter(store, { revision: 1, action: 'create', projectId: 'site', id: 'parent', title: '活动页' });
  const user = '必须复用活动页模板';
  store.addTurn({ ...binding, id: 'authorization', source: 'user', user, status: 'complete',
    contextTagIds: ['matter:parent'], createdAt: new Date().toISOString() });
  store.attestHostAttestedConstraints({ matterId: 'parent', userMessageId: 'authorization', must_reuse: [user] });
  const result = await splitSiblingMatters(runtime, { ...input, revision: 2, matterId: 'parent' });
  for (const id of result.matterIds) {
    assert.deepEqual(store.constraintsForMatter(id), store.constraintsForMatter('parent'));
    assert.equal(store.autonomyGrant(id), undefined);
  }
});
