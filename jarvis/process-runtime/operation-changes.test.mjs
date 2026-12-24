import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentEpoch, fenceWorkerStop, LaunchLock, OperationChanges, StopFences } from './operation-changes.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'permit-mutation-'));
  const db = new DatabaseSync(join(root, 'owner.sqlite'));
  db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT)');
  const lost = { call: async () => { throw new Error('lost notification'); } };
  const owner = new OperationChanges({ db }, root, lost, root);
  t.after(() => { owner.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const save = (key, row, table = 'kv') => db.prepare('INSERT INTO ' + table +
    ' VALUES(?,?) ON CONFLICT DO UPDATE SET value=excluded.value').run(key, JSON.stringify(row));
  const grant = (target = 'dev') => owner.watch('plan', 'one', { upstream: 'root-edge', target });
  return { db, root, owner, save, grant, valid: id => currentEpoch(root, id) };
}

test('progress and model updates preserve authority, pause, ticket changes and rollback never restore old markers', t => {
  const { db, save, grant, valid } = fixture(t);
  const task = { assignments: [{ id: 'one', state: 'running' }], decisionId: 'original' };
  const settings = { paused: false, eval: { mode: 'auto' } };
  save('plan', task, 'ticket');
  save('settings-version:1', { settings });
  save('settings-revision', 1);
  const one = grant();
  save('plan', { ...task, progress: 'later' }, 'ticket');
  save('elsewhere', { ...task, cancellation: {} }, 'ticket');
  save('settings-version:2', { settings: { ...settings, executor: { model: 'other' } } });
  save('settings-revision', 2);
  assert.ok(valid(one));
  save('settings-version:3', { settings: { ...settings, paused: true } });
  save('settings-revision', 3);
  assert.equal(valid(one), false);
  save('settings-revision', 1);
  const next = grant();
  assert.notEqual(next, one);
  db.exec('BEGIN');
  save('plan', { ...task, cancellation: { requested: true } }, 'ticket');
  assert.equal(valid(next), false);
  db.exec('ROLLBACK');
  assert.equal(valid(next), false);
  const recovered = grant();
  assert.notEqual(recovered, next);
  save('plan', { ...task, decisionId: 'new' }, 'ticket');
  assert.equal(valid(recovered), false);
});

test('adding a source requirement invalidates a prior approval without treating progress as a new mandate', t => {
  const { save, grant, valid } = fixture(t);
  const task = { assignments: [{ id: 'one', state: 'running' }], decisionId: 'original', inputs: [] };
  save('plan', task, 'ticket');
  const old = grant();
  task.inputs.push({ kind: 'report', reportId: 'progress' });
  save('plan', task, 'ticket');
  assert.ok(valid(old));
  task.inputs.push({ kind: 'trigger', triggerId: 'new-requirements' });
  save('plan', task, 'ticket');
  assert.equal(valid(old), false);
});

test('only the affected child, contract, assignment, and upstream are fenced while IPC is lost', t => {
  const { save, owner, grant, valid } = fixture(t);
  const dev = grant(), testTeam = grant('test');
  const unrelated = owner.watch('other', 'two', { upstream: 'other-edge', target: 'dev' });
  save('process-delegation:target-grant:dev', { ticketId: 'plan', target: 'dev', tools: ['read'] });
  assert.equal(valid(dev), false);
  assert.ok(valid(testTeam));
  const contract = 'process-runtime:operation-contract:plan:one:bash';
  const shell = owner.watch('plan', 'one', { contract });
  save(contract, [{ id: 'build', required: true }]);
  assert.equal(valid(shell), false);
  assert.ok(valid(testTeam));
  save('process-delegation:in:root-edge', { request: { delegationId: 'root-edge' }, phase: 'stopped' });
  assert.equal(valid(testTeam), false);
  const resumed = grant();
  owner.withdraw('plan', 'other');
  assert.ok(valid(resumed));
  owner.withdraw('plan', 'one');
  assert.equal(valid(resumed), false);
  assert.ok(valid(unrelated));
  owner.close();
  assert.equal(valid(unrelated), false);
});

test('last live supplemental consumer controls the pending launch, including cross-department changes', t => {
  const { db, save, owner, valid, grant } = fixture(t);
  const help = 'process-delegation:help:one', out = 'process-delegation:out:test';
  const request = { parentTicketId: 'plan', delegationId: 'test-edge', targetInstanceId: 'test' };
  const write = status => save(out, { request, snapshot: { help: { requests: [{ status }] } } });
  const read = key => JSON.parse(db.prepare('SELECT value FROM kv WHERE key=?').get(key)?.value ?? 'null');
  const needed = () => read(help)?.supplier === 'build' || read(out)?.snapshot.help.requests[0].status === 'open';
  save(help, { ticketId: 'plan', supplier: 'build' });
  write('open');
  const unrelated = grant('elsewhere');
  const watch = () => owner.watch('plan', 'one', { upstream: 'root-edge', target: 'build', needed, delegation: 'supply-1' });
  const sibling = owner.watch('plan', 'one', { upstream: 'root-edge', target: 'build', needed: () => true, delegation: 'supply-2' });
  const first = watch();
  db.prepare('DELETE FROM kv WHERE key=?').run(help);
  assert.ok(valid(first));
  write('resolved');
  assert.equal(valid(first), false);
  save(help, { ticketId: 'plan', supplier: 'build' });
  const second = watch();
  save(help, { ticketId: 'plan', supplier: 'replacement' });
  assert.equal(valid(second), false);
  assert.ok(valid(sibling));
  assert.ok(valid(unrelated));
});

test('a launch holds the mutex through provider return, a failed write cannot commit under that lock', t => {
  const { root, owner, grant, valid, save, db } = fixture(t);
  const launch = new LaunchLock(root);
  t.after(() => launch.close());
  owner.lock.db.exec('PRAGMA busy_timeout=1');
  const epoch = grant();
  const withdraw = () => save('process-delegation:granted-tools:root-edge', ['read']);
  launch.run(() => {
    assert.ok(valid(epoch));
    assert.throws(withdraw);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kv').get().n, 0);
    assert.ok(valid(epoch));
  });
  withdraw();
  assert.equal(valid(epoch), false);
  assert.throws(() => launch.run(() => { throw new Error('provider failed'); }), /provider failed/);
  assert.doesNotThrow(() => owner.lock.run(() => {}));
});

test('a local invalidation failure does not prevent the supervisor from durably fencing the ticket', async t => {
  const { root } = fixture(t);
  const supervisor = new StopFences(root);
  const notice = { operationId: 'jc_' + '1'.repeat(32), ticketId: 'plan', decisionId: 'one', phase: 'pending' };
  const sender = { call: async (name, input) => {
    assert.equal(name, 'taskMaterials.stop');
    await Promise.resolve();
    return supervisor.change('manager', input, () => {});
  } };
  await assert.rejects(fenceWorkerStop(sender, { withdraw() { throw new Error('cannot unlink'); } }, notice), /cannot unlink/);
  assert.throws(() => new StopFences(root).check('manager', 'plan'), /正在撤销/);
  await fenceWorkerStop(sender, { withdraw() {} }, notice);
  await assert.rejects(fenceWorkerStop({ call: async () => ({ ...notice, ticketId: 'wrong' }) }, undefined, notice), /match/);
});
