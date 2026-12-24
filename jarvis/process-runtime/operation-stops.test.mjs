import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { StopFences } from './operation-changes.mjs';

const pending = { operationId: 'jc_' + 'a'.repeat(32), ticketId: 'ticket', decisionId: 'decision', phase: 'pending' };
const settled = { ...pending, phase: 'settled' };
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'worker-stops-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  let owner = new StopFences(directory);
  const file = join(directory, 'operation-stops.sqlite'), revocations = [];
  const sql = text => {
    const db = new DatabaseSync(file);
    try { db.exec(text); } finally { db.close(); }
  };
  const blocked = (instance = 'root', ticket = 'ticket') => assert.throws(() => owner.check(instance, ticket), /正在撤销/);
  const change = (input, instance = 'root', revoke = ticket => {
    blocked(instance, ticket);
    revocations.push({ instance, ticket });
  }) => owner.change(instance, input, revoke);
  return { revocations, file, sql, blocked, change, restart: () => { owner = new StopFences(directory); },
    clear: (instance = 'root', ticket = 'ticket') => owner.check(instance, ticket) };
}

test('one confirmed stop is idempotent across lost replies, late duplicates and host recovery', t => {
  const f = fixture(t);
  assert.deepEqual(f.change(pending), pending);
  assert.deepEqual(f.change(pending), pending);
  f.blocked();
  f.clear('root', 'unrelated');
  f.clear('other');
  f.restart();
  f.blocked();
  assert.deepEqual(f.change(pending), pending);
  assert.deepEqual(f.change(settled), settled);
  f.clear();
  for (const notice of [settled, pending, settled]) {
    f.restart();
    assert.deepEqual(f.change(notice), notice);
    f.clear();
  }
  assert.deepEqual(f.revocations, [{ instance:'root', ticket:'ticket' }]);
});

test('overlapping stops are independent per operation and per organization', t => {
  const f = fixture(t), second = { ...pending, operationId: 'jc_' + 'b'.repeat(32) };
  f.change(pending);
  f.change(second);
  f.change(pending, 'other');
  f.change(settled);
  f.blocked();
  f.blocked('other');
  f.restart();
  f.change(settled, 'other');
  f.clear('other');
  f.blocked();
  f.change(pending);
  f.blocked();
  f.change({ ...second, phase:'settled' });
  f.clear();
  assert.equal(f.revocations.length, 3);
});

test('wrong ticket or mandate cannot acquire, clear or revive a stop before or after a restart', t => {
  const f = fixture(t);
  assert.throws(() => f.change(settled), /Unmatched/);
  f.clear();
  f.change(pending);
  for (const terminal of [false, true]) {
    if (terminal) f.change(settled);
    for (const restart of [false, true]) {
      if (restart) f.restart();
      for (const phase of ['pending', 'settled']) {
        for (const edit of [{ ticketId:'unrelated' }, { decisionId:'different' }]) {
          assert.throws(() => f.change({ ...pending, phase, ...edit }), /identity conflict/);
          f.clear('root', 'unrelated');
          if (terminal) f.clear(); else f.blocked();
        }
      }
    }
  }
  assert.equal(f.revocations.length, 1);
});

test('invalid stop notices cannot touch a running ticket', t => {
  const f = fixture(t);
  for (const edit of [{ operationId:'ticket' }, { operationId:'jc_' + '0'.repeat(31) }, { ticketId:'' },
    { decisionId:' ' }, { decisionId:'decision\0other' }, { phase:'done' }, { instance:'other' }]) {
    assert.throws(() => f.change({ ...pending, ...edit }), /Invalid/);
  }
  assert.throws(() => f.change(pending, ''), /Invalid/);
  assert.throws(() => f.change(undefined), /Invalid/);
  f.clear();
  assert.deepEqual(f.revocations, []);
});

test('an unavailable journal blocks the target immediately, withholds ACK, and resumes after storage recovers', t => {
  const f = fixture(t);
  f.change(pending);
  f.change(settled);
  f.restart();
  renameSync(f.file, f.file + '.saved');
  mkdirSync(f.file);
  const second = { ...pending, operationId: 'jc_' + 'b'.repeat(32) };
  assert.deepEqual(f.change(pending), pending);
  f.clear();
  assert.throws(() => f.change(second));
  f.blocked();
  f.clear('root','unrelated');
  assert.throws(() => f.change({ ...second, ticketId:'unrelated' }), /identity conflict/);
  rmSync(f.file, { recursive: true });
  renameSync(f.file + '.saved', f.file);
  assert.throws(() => f.change({ ...second, phase:'settled' }), /Unmatched/);
  f.blocked();
  assert.deepEqual(f.change(second), second);
  f.restart();
  f.blocked();
  f.change({ ...second, phase:'settled' });
  f.clear();
  assert.equal(f.revocations.length, 2);
});

test('real SQLite write errors keep the fence until both writes are retried and confirmed', t => {
  const f = fixture(t);
  const seed = { ...pending, operationId: 'jc_' + 'c'.repeat(32), ticketId:'seed' };
  f.change(seed);
  f.sql("CREATE TRIGGER deny_pending BEFORE INSERT ON stops BEGIN SELECT RAISE(ABORT,'pending failed'); END");
  assert.throws(() => f.change(pending), /pending failed/);
  f.blocked();
  assert.throws(() => f.change(settled), /Unmatched/);
  f.sql('DROP TRIGGER deny_pending');
  assert.deepEqual(f.change(pending), pending);
  f.sql("CREATE TRIGGER deny_settled BEFORE UPDATE ON stops BEGIN SELECT RAISE(ABORT,'settled failed'); END");
  assert.throws(() => f.change(settled), /settled failed/);
  f.blocked();
  f.restart();
  f.blocked();
  f.sql('DROP TRIGGER deny_settled');
  f.sql('CREATE TRIGGER skip_write BEFORE UPDATE ON stops BEGIN SELECT RAISE(IGNORE); END');
  assert.throws(() => f.change(settled), /durably settled/);
  f.blocked();
  f.sql('DROP TRIGGER skip_write');
  assert.deepEqual(f.change(settled), settled);
  f.clear();
  f.restart();
  f.clear();
  f.blocked('root', 'seed');
  assert.equal(f.revocations.length, 2);
});

test('an interrupted revocation is retried before a pending ACK is returned', t => {
  const f = fixture(t);
  assert.throws(() => f.change(pending, 'root', () => { throw new Error('revoke failed'); }), /revoke failed/);
  f.blocked();
  assert.throws(() => f.change(settled), /Unmatched/);
  assert.deepEqual(f.change(pending), pending);
  assert.equal(f.revocations.length, 1);
  f.restart();
  f.blocked();
  f.change(settled);
  f.clear();
});
