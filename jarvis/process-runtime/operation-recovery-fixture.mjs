/** Two disposable owners. Only the business effect and clock are controlled in these tests. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GatewayLedger, GatewayPump, GatewayService, commandId } from '../../lib/jarvis-gateway.js';
import { StopFences, fenceWorkerStop } from './operation-changes.mjs';

const [role, directory, checkpoint] = process.argv.slice(2);
if (!process.send || !directory || !['host', 'owner'].includes(role)) throw new Error('Only run as an isolated recovery fixture');
const identity = { deploymentId: 'test-deployment', principalId: 'test-owner' };
const instance = 'management', ticketId = 'ticket-1', decisionId = 'decision-1';
const now = Date.parse('2026-01-01T00:00:00Z'), at = new Date(now).toISOString();
const origin = text => ({ userMessageId: text, conversationId: 'test', text, at, source: 'user' });

if (role === 'host') {
  const host = new StopFences(directory);
  function blocked() {
    host.check(instance, 'unrelated');
    try { host.check(instance, ticketId); return false; }
    catch (error) { assert.match(error.message, /正在撤销/); return true; }
  }
  process.on('message', notice => {
    const ack = host.change(instance, notice, () => assert.equal(blocked(), true));
    process.send({ ack, blocked: blocked() });
  });
  process.send({ blocked: blocked() });
} else {
  const recovering = checkpoint === 'recover';
  let transportFailure, elapsed = recovering ? 60000 : 0;
  const ledger = new GatewayLedger(join(directory, 'gateway.sqlite'), identity);
  const receipt = command => ({ commandId: command.id, payloadHash: command.hash, triggerId: command.triggerId,
    outcome: 'applied', outcomeRevision: 1, at, decisionId, ticketId });
  const effect = join(directory, 'receipt.json');
  const backend = {
    available: () => true,
    ticket: id => id === ticketId ? { id, decisionId, assignments: [], updatedAt: at } : undefined,
    receipt: id => {
      if (!existsSync(effect)) return { state: 'missing' };
      const consumption = JSON.parse(readFileSync(effect, 'utf8'));
      assert.equal(id, consumption.triggerId);
      return { state: 'terminal', consumption };
    },
    submit: async command => {
      assert.equal(command.operation, 'stop');
      assert.equal(pump.workerStopPending(ticketId, decisionId), true);
      writeFileSync(effect, JSON.stringify(receipt(command)), { flag: 'wx' });
      await pause('after-effect');
      if (checkpoint === 'during-transaction' || checkpoint === 'after-rollback') {
        // Exercise the actual nested ledger savepoint after the backend has
        // committed. A retry must reconcile that receipt, never call submit again.
        assert.throws(() => ledger.atomic(() => {
          ledger.settle(command.id, receipt(command));
          assert.equal(ledger.workerStop(command.id).phase, 'settled');
          if (checkpoint === 'during-transaction') {
            process.send({ stage: checkpoint });
            // Stay inside the synchronous SQLite transaction until the parent
            // kills this process. A normal return would release the savepoint.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
            throw new Error('Expected forced termination during transaction');
          }
          throw new Error('Injected outer transaction rollback');
        }), /Injected outer transaction rollback/);
        assert.equal(ledger.workerStop(command.id).phase, 'pending');
        assert.equal(ledger.command(command.id).consumption, undefined);
        await pause('after-rollback');
      }
    },
  };
  async function pause(stage) {
    if (checkpoint !== stage) return;
    const resume = new Promise(resolve => process.once('message', resolve));
    process.send({ stage });
    assert.deepEqual(await resume, { resume: stage });
  }
  const clock = () => now + elapsed;
  const peer = {
    async call(method, notice) {
      assert.equal(method, 'taskMaterials.stop');
      await pause('before-' + notice.phase);
      const ack = new Promise(resolve => process.once('message', resolve));
      process.send({ notice });
      const result = await ack;
      if (result.lost) {
        assert.equal(checkpoint, 'lost-' + notice.phase);
        assert.equal(transportFailure, undefined);
        transportFailure = notice.phase;
        throw new Error('Injected lost host acknowledgement');
      }
      return result;
    },
  };
  const pump = new GatewayPump(ledger, backend, clock, undefined, notice => fenceWorkerStop(peer, undefined, notice));
  const service = new GatewayService(ledger, backend, identity, clock);
  const request = quote => ({ quote, summary: quote });
  const stopId = commandId(identity, origin('stop'));
  if (!recovering) {
    const { commandId: id, workRef } = service.submit({ operation: 'new', request: request('create') }, origin('create'));
    ledger.settle(id, receipt(ledger.command(id).command));
    const { targetToken } = service.query({ operation: 'get', workRef });
    const result = service.submit({ operation: 'stop', targetToken, request: request('stop') },
      { ...origin('stop'), selectedWorkRef: workRef });
    assert.equal(result.commandId, stopId);
    assert.equal(ledger.workerStop(stopId).phase, 'pending');
    try { await pump.fenceStop(stopId); }
    catch (error) {
      assert.equal(transportFailure, 'pending');
      assert.match(error.message, /Injected lost host acknowledgement/);
      assert.equal(existsSync(effect), false);
      assert.equal(ledger.workerStop(stopId).phase, 'pending');
      assert.equal(pump.workerStopPending(ticketId, decisionId), true);
    }
    await pause('after-ack');
  } else {
    const stage = ledger.workerStop(stopId)?.phase;
    assert.equal(pump.workerStopPending(ticketId, decisionId), !!stage);
    assert.equal(pump.workerStopPending('unrelated', decisionId), false);
    await pump.recoverWorkerStops();
  }
  await pump.tick();
  if (transportFailure === 'settled') {
    assert.equal(ledger.workerStop(stopId).phase, 'settled');
    assert.equal(pump.workerStopPending(ticketId, decisionId), true);
    elapsed += 3000;
    await pump.tick();
  }
  assert.equal(ledger.command(stopId).consumption?.outcome, 'applied');
  assert.equal(ledger.workerStop(stopId), undefined);
  assert.equal(pump.workerStopPending(ticketId, decisionId), false);
  ledger.close();
  process.send({ done: stopId });
  process.disconnect();
}
