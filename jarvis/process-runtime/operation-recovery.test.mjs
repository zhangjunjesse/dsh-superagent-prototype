import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function launch(t, directory, role, stage) {
  const child = fork(new URL('./operation-recovery-fixture.mjs', import.meta.url), [role, directory, stage],
    { execArgv: [], env: {}, windowsHide: true });
  const exit = once(child, 'exit');
  const kill = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    return exit;
  };
  t.after(kill);
  // Queue messages even while the other process is being restarted.
  const queue = [], waiting = [];
  const push = value => waiting.length ? waiting.shift()(value) : queue.push(value);
  child.on('message', push);
  exit.then(result => push({ exit: result }));
  const take = () => queue.length ? queue.shift() : new Promise(resolve => waiting.push(resolve));
  return { send: value => child.send(value), kill, take };
}

const checkpoints = ['before-pending', 'lost-pending', 'after-ack', 'after-effect',
  'during-transaction', 'after-rollback', 'before-settled', 'lost-settled'];

for (const stage of checkpoints) {
  for (const failure of ['department', 'dual', 'host']) {
    // The transaction fault is injected in the department. A surviving
    // department would not have an interrupted SQLite transaction.
    if (failure === 'host' && ['during-transaction', 'after-rollback'].includes(stage)) continue;
    test('recover a stop after forced ' + failure + ' exit at ' + stage, { timeout: 20000 }, async t => {
      const directory = mkdtempSync(join(tmpdir(), 'permit-recovery-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      let host = launch(t, directory, 'host', stage);
      assert.deepEqual(await host.take(), { blocked: false });
      const effect = join(directory, 'receipt.json');
      let id, interrupted = false;
      const attempts = [];
      async function run(checkpoint) {
        const owner = launch(t, directory, 'owner', checkpoint);
        for (;;) {
          const message = await owner.take();
          if (message.done) {
            assert.ok(interrupted);
            assert.ok(checkpoint === 'recover' || failure === 'host');
            assert.equal(message.done, id);
            assert.deepEqual(await owner.take(), { exit: [0, null] });
            return;
          }
          const { notice } = message;
          if (notice) {
            id ??= notice.operationId;
            assert.equal(notice.operationId, id);
            attempts.push(notice.phase);
            host.send(notice);
            const reply = await host.take();
            assert.deepEqual(reply, { ack: notice, blocked: notice.phase === 'pending' });
            if (interrupted || checkpoint !== 'lost-' + notice.phase) {
              owner.send(reply.ack);
              continue;
            }
          } else {
            assert.equal(message.stage, checkpoint, JSON.stringify(message));
          }
          assert.equal(interrupted, false);
          interrupted = true;
          const [ownerExit, hostExit] = await Promise.all([
            failure !== 'host' && owner.kill(), failure !== 'department' && host.kill(),
          ]);
          if (failure !== 'host') assert.deepEqual(ownerExit, [null, 'SIGKILL']);
          assert.equal(existsSync(effect), !['before-pending', 'lost-pending', 'after-ack'].includes(stage));
          if (failure !== 'department') {
            assert.deepEqual(hostExit, [null, 'SIGKILL']);
            host = launch(t, directory, 'host', 'recover');
            assert.deepEqual(await host.take(), { blocked: !['before-pending', 'lost-settled'].includes(stage) });
          }
          if (failure !== 'host') return;
          // Only replace the transport endpoint. Keep this owner and its
          // original pump alive, including the unresolved acknowledgement.
          owner.send(notice ? { lost: true } : { resume: stage });
        }
      }
      await run(stage);
      if (failure !== 'host') await run('recover');
      const receipt = JSON.parse(readFileSync(effect, 'utf8'));
      assert.equal(receipt.commandId, id);
      const resendPending = stage === 'lost-pending' || failure !== 'host' &&
        ['after-ack', 'after-effect', 'during-transaction', 'after-rollback'].includes(stage);
      const expected = ['pending', ...(resendPending ? ['pending'] : []), 'settled',
        ...(stage === 'lost-settled' ? ['settled'] : [])];
      assert.deepEqual(attempts, expected);
      await run('recover');
      assert.deepEqual(attempts, expected);
      assert.deepEqual(JSON.parse(readFileSync(effect, 'utf8')), receipt);
      await host.kill();
    });
  }
}
