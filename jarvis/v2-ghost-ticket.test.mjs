import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from './store.mjs';
import { mutateMatter, readProjectsMattersView } from './projects-matters.mjs';
import { ExternalOperationLedger } from './workspace-hub/repo-registry.mjs';
import { controlMatter, recoverMatterControls, matterControlView, registerMatterControl, scanGhostMatterWorks, startMatterMonitor } from './dsh/matter-control.mjs';

async function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const binding = store.initializeSessionBinding(), linked = 'JW-original';
  await mutateMatter(store, { action: 'create', revision: 0, id: 'original', title: '结算页面' });
  const { value } = store.setting('projects-matters');
  Object.assign(value.matters[0], { status: 'cancelled', workRefs: [linked], conversationId: binding.conversationId });
  store.save('projects-matters', 1, value);
  const work = (workRef, status, extra) => ({ workRef, conversationId: binding.conversationId, status, title: workRef, ...extra });
  const items = [work(linked, 'waiting', { stage: { stage: 'person', action: 'answer' } }), work('JW-lost', 'running'),
    work('JW-stopped', 'stopped', { waitingHuman: true }), work('JW-stale', 'waiting', { question: { answeredBy: 'me' } }),
    work('JW-external', 'running', { conversationId: 'different' })];
  const calls = [];
  let reads = 0;
  const tasks = { list({ conversationId, cursor }) {
    reads++;
    assert.equal(conversationId, binding.conversationId);
    return { available: true, items: cursor === '0' ? items.slice(0, 1) : items.slice(1), nextCursor: cursor === '0' ? 1 : null };
  } };
  const service = {
    work: ref => items.find(item => item.workRef === ref),
    query({ workRef }) {
      const entry = this.work(workRef);
      return { ...entry, canSubmit: true, targetToken: workRef,
        ...(workRef === linked && { question: { id: 'q1', text: '确认哪个版本？' } }) };
    },
    submit(raw, origin) {
      calls.push({ raw, origin });
      this.work(origin.selectedWorkRef).status = 'stopped';
      return { commandId: 'cmd-stop', workRef: origin.selectedWorkRef, status: 'queued' };
    },
  };
  const runtime = { store, gateway: { service: () => service }, allowed: () => true,
    externalOperationLedger: new ExternalOperationLedger(store.db) };
  registerMatterControl(runtime, { tasks });
  return { items, calls, runtime, linked, reads: () => reads, view: async () => matterControlView(runtime, await readProjectsMattersView(store)) };
}

test('startup and periodic scans discover unanswered questions without new events, never issue commands and stop cleanly', async t => {
  const { runtime, items, linked, view, reads, calls } = await fixture(t);
  const initial = await scanGhostMatterWorks(runtime);
  assert.deepEqual(initial.map(row => row.workRef), [linked, 'JW-lost']);
  assert.equal(initial[0].matterId, 'original');
  assert.equal(initial[1].matterId, 'unlinked');
  assert.equal(reads(), 2);
  const stop = startMatterMonitor(runtime, assert.fail, 10);
  items[1].status = 'stopped';
  items[3].pendingQuestion = { id: 'q3', text: '是否继续？' };
  await delay(35);
  await stop();
  const count = reads();
  assert.ok(count > 2);
  await delay(25);
  assert.equal(reads(), count);
  assert.deepEqual((await view()).ghostWorks.map(row => row.workRef), [linked, 'JW-stale']);
  assert.equal(calls.length, 0);
});

test('reopening binds the original question, stopping an unlinked work verifies its owner and result', async t => {
  const { runtime, calls, linked, view } = await fixture(t);
  await scanGhostMatterWorks(runtime);
  await controlMatter(runtime, { action: 'reopen', ghostWork: true, matterId: 'original', workRef: linked,
    revision: 2, requestId: 'restore-original' });
  const changed = (await view()).matters[0];
  assert.equal(changed.status, 'attention');
  assert.equal(changed.activeWorkRef, linked);
  assert.equal(changed.activeQuestionId, 'q1');
  assert.equal(calls.length, 0);
  const stop = { action: 'cancel', ghostWork: true, matterId: 'unlinked', workRef: 'JW-lost', revision: 3, requestId: 'stop-lost' };
  await controlMatter(runtime, stop);
  assert.equal(calls[0].raw.operation, 'stop');
  assert.equal(calls[0].origin.selectedWorkRef, 'JW-lost');
  assert.deepEqual(await scanGhostMatterWorks(runtime), []);
  await assert.rejects(controlMatter(runtime, { ...stop, requestId: 'stop-stale' }), { status: 409 });
  assert.equal(calls.length, 1);
});

test('an orphan can be reattached without creating a second ticket or touching an unrelated matter', async t => {
  const { runtime, view, calls } = await fixture(t);
  const result = await controlMatter(runtime, { action: 'reopen', ghostWork: true, matterId: 'unlinked',
    workRef: 'JW-lost', revision: 2, requestId: 'recover-lost' });
  assert.notEqual(result.matterId, 'original');
  assert.equal((await view()).matters.find(row => row.id === result.matterId).activeWorkRef, 'JW-lost');
  assert.equal(calls.length, 0);
  assert.equal((await scanGhostMatterWorks(runtime)).length, 1);
});

async function pausedFixture(t) {
  const f = await fixture(t);
  const { store } = f.runtime;
  const { value, revision } = store.setting('projects-matters');
  Object.assign(value.matters[0], { status: 'paused', activeWorkRef: f.linked });
  store.save('projects-matters', revision, value);
  f.items.splice(1);
  const work = { ...f.items[0], status: 'running', stage: { stage: 'working' } };
  const scan = extra => {
    f.items[0] = { ...work, ...extra };
    return scanGhostMatterWorks(f.runtime);
  };
  return { ...f, work, scan, revision: revision + 1 };
}

test('settled pauses flag running work and unanswered questions, ignoring parked holds and answered questions', async t => {
  const { scan, calls, linked, runtime, revision, view } = await pausedFixture(t);
  for (const status of ['running', 'executing', 'working']) {
    const [ghost] = await scan({ status });
    assert.equal(ghost.matterId, 'original');
    assert.equal(ghost.workRef, linked);
    assert.match(ghost.reason, /已暂停.*仍在处理/);
  }
  for (const hold of [{ status: 'queued' }, { status: 'parked' }, { status: 'suspended' }, { parked: true },
    { suspended: true }, { assignment: { state: 'parked' } }, { execution: { assignment: { state: 'suspended' } } },
    { status: 'waiting', stage: { stage: 'person', action: 'answer' }, pendingQuestion: { answeredBy: 'user' } },
    { status: 'suspended', pendingQuestion: { active: false } },
    { status: 'waiting', pendingQuestion: { status: 'resolved' } }]) assert.deepEqual(await scan(hold), []);
  const [question] = await scan({ status: 'waiting', pendingQuestion: { id: 'q1', text: '确认哪个版本？' } });
  assert.equal(question.questionId, 'q1');
  assert.match(question.reason, /已暂停.*等你回答/);
  await controlMatter(runtime, { action: 'reopen', ghostWork: true, requestId: 'restore-paused',
    matterId: 'original', workRef: linked, revision });
  const [matter] = (await view()).matters;
  assert.equal(matter.status, 'attention');
  assert.equal(matter.activeQuestionId, 'q1');
  assert.deepEqual(calls, []);
});

test('an active sibling keeps its shared work even when another matter has been paused', async t => {
  const { runtime, scan, linked, revision, calls } = await pausedFixture(t);
  const { store } = runtime;
  await mutateMatter(store, { action: 'create', revision, id: 'peer', title: '更新结算' });
  const next = store.setting('projects-matters');
  Object.assign(next.value.matters.find(matter => matter.id === 'peer'), { workRefs: [linked], activeWorkRef: linked,
    conversationId: store.sessionBinding().conversationId });
  store.save('projects-matters', next.revision, next.value);
  assert.deepEqual(await scan(), []);
  await assert.rejects(controlMatter(runtime, { action: 'cancel', ghostWork: true, requestId: 'stop-shared',
    matterId: 'original', workRef: linked, revision: next.revision + 1 }), { status: 409 });
  assert.deepEqual(calls, []);
});

test('a running ticket snapshot only becomes a ghost when its fenced worker is really active', async t => {
  const { runtime, scan, linked, revision, work } = await pausedFixture(t);
  const agent = { status: 'idle' };
  const runner = { role: 'worker', policy: { ticketId: 'ticket' }, assignmentId: 'job', agent };
  const manager = { launchLock: { revisions: () => ({ notPausedOrStopped: false }) },
    instances: new Map([['root', { native: { bindings: new Map([['worker', runner]]) } }]]) };
  const tasks = { list: () => ({ items: [{ ...work, owner: { instanceId: 'root' },
    assignment: { id: 'job', state: 'running' }, ticketId: 'ticket' }] }) };
  registerMatterControl(runtime, { system: { manager }, tasks });
  assert.deepEqual(await scan(), []);
  agent.status = 'running';
  assert.equal((await scan())[0].workRef, linked);
  runtime.store.enqueueMatterControl({ requestId: 'active-resume', action: 'resume', matterId: 'original',
    payload: { workRef: linked, revision } });
  assert.deepEqual(await scan(), []);
});

test('an actively executing work on a paused matter can be stopped without reopening it', async t => {
  const { runtime, scan, linked, revision, calls, view } = await pausedFixture(t);
  assert.equal((await scan({ status: 'executing' }))[0].workRef, linked);
  const stop = { action: 'cancel', ghostWork: true, requestId: 'stop-paused', matterId: 'original',
    workRef: linked, revision };
  assert.equal((await controlMatter(runtime, stop)).state, 'done');
  assert.equal((await view()).matters[0].status, 'paused');
  assert.deepEqual(await scanGhostMatterWorks(runtime), []);
  assert.deepEqual(calls.map(item => item.raw.operation), ['stop']);
});

test('a waiting work outside the recent history still reopens its original matter', async t => {
  const { runtime, linked, view, calls } = await fixture(t);
  const { value, revision } = runtime.store.setting('projects-matters');
  value.matters[0].workRefs = ['JW-later'];
  runtime.store.save('projects-matters', revision, value);
  const [item] = await scanGhostMatterWorks(runtime);
  assert.equal(item.workRef, linked);
  assert.equal(item.matterId, 'original');
  await controlMatter(runtime, { action: 'reopen', ghostWork: true, matterId: item.matterId, workRef: linked,
    revision: revision + 1, requestId: 'restore-history' });
  const { matters } = await view();
  assert.equal(matters.length, 1);
  assert.equal(matters[0].activeQuestionId, 'q1');
  assert.equal(matters[0].activeWorkRef, linked);
  assert.deepEqual(calls, []);
});

test('a stop can finish after the unlinked work disappears from the live scan', async t => {
  const { runtime, items } = await fixture(t);
  let count = 0;
  runtime.gateway.service().submit = (input, origin) => {
    count++;
    items[1].status = 'cancelling';
    return { status: 'queued', workRef: origin.selectedWorkRef, commandId: 'ghost-stop' };
  };
  const stop = { action: 'cancel', ghostWork: true, matterId: 'unlinked', workRef: 'JW-lost', revision: 2, requestId: 'stop-unlinked' };
  assert.equal((await controlMatter(runtime, stop)).state, 'waiting');
  items[1].status = 'stopped';
  await recoverMatterControls(runtime);
  assert.equal((await controlMatter(runtime, stop)).state, 'done');
  assert.equal(count, 1);
});
