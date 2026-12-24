import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JarvisRuntime } from './runtime.mjs';
import { OrganizationGateway } from './organization-gateway.mjs';
import { OperationLogs } from '../operation-logs/index.mjs';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-close-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Fail before the real SQLite close, then let the next attempt close the same handle.
function trackClose(resource, failure) {
  const original = resource.close.bind(resource);
  let count = 0;
  resource.close = () => {
    if (++count === 1 && failure) throw failure;
    return original();
  };
  return () => count;
}

async function failedClose(service, failure) {
  const first = service.close();
  assert.equal(service.close(), first);
  await assert.rejects(first, error => error === failure);
  assert.ok(!service.closed);
}

test('daily close retries a failed flush without closing the organization ledger twice', async t => {
  const root = directory(t);
  let flushes = 0, suspensions = 0, reentered;
  const failure = new Error('flush failed');
  const runtime = new JarvisRuntime({
    on: () => () => {}, tools: { get: () => undefined },
    sessionPersistence: { async flush() { if (++flushes === 1) throw failure; } },
  }, { dataFile: ':memory:', lifecycleManaged: true });
  runtime.gateway.connectOrganization(undefined, join(root, 'organization.sqlite'));
  const gateway = runtime.gateway.organization;
  assert.ok(gateway instanceof OrganizationGateway);
  const ledgerCloses = trackClose(gateway.feedbackLedger);
  const gatewayCloses = trackClose(gateway);
  const storeCloses = trackClose(runtime.store);
  runtime.suspendInstance = () => { suspensions++; reentered = runtime.close(); };
  const first = runtime.close();
  assert.equal(reentered, first);
  await assert.rejects(first, error => error === failure);
  assert.ok(!runtime.closed);
  assert.equal(runtime.instanceState().canChat, false);
  assert.equal(gateway.closed, true);
  assert.equal(storeCloses(), 0);
  await Promise.all([runtime.close(), runtime.close()]);
  await runtime.close();
  assert.equal(runtime.closed, true);
  assert.deepEqual([suspensions, gatewayCloses(), ledgerCloses(), flushes, storeCloses()], [1, 1, 1, 2, 1]);
});

test('daily close joins asynchronous disposers, preserves the failed hook and retries a late store failure', async () => {
  const calls = [];
  const hookFailure = new Error('hook failed'), storeFailure = new Error('store failed');
  const runtime = new JarvisRuntime({
    on: () => () => {}, tools: { get: () => undefined },
    sessionPersistence: { flush: () => { calls.push('flush'); } },
  }, { dataFile: ':memory:' });
  const storeCloses = trackClose(runtime.store, storeFailure);
  runtime.bindings.push(() => calls.push('binding'));
  runtime.disposers.push(() => calls.push('last'), async () => {
    calls.push('retry');
    if (calls.filter(name => name === 'retry').length === 1) throw hookFailure;
  }, () => calls.push('first'));
  await failedClose(runtime, hookFailure);
  assert.deepEqual(calls, ['flush', 'binding', 'first', 'retry']);
  assert.equal(storeCloses(), 0);
  await failedClose(runtime, storeFailure);
  await runtime.close();
  await runtime.close();
  assert.equal(storeCloses(), 2);
  assert.deepEqual(calls, ['flush', 'binding', 'first', 'retry', 'retry', 'last']);
});

test('gateway failure after one ledger closes keeps admission fenced and retries only outstanding handles', async t => {
  const root = directory(t);
  let readers = 0;
  const gateway = new OrganizationGateway({
    dataFile: join(root, 'organization.sqlite'),
    binding: () => ({ conversationId: 'close-test' }),
    manager: { registerResearchReader: () => () => readers++, gateway: () => assert.fail('no admission while closing') },
    adoptedRoot: { stateDir: root, identity: { deploymentId: 'root', principalId: 'local-user' } },
  });
  const ledgerFailure = new Error('feedback failed'), dbFailure = new Error('database failed');
  const direct = trackClose(gateway.directLedger);
  const feedback = trackClose(gateway.feedbackLedger, ledgerFailure);
  const db = trackClose(gateway.db, dbFailure);
  await failedClose(gateway, ledgerFailure);
  assert.deepEqual([readers, direct(), feedback(), db()], [1, 1, 1, 0]);
  await assert.rejects(gateway.call('root', {}), /unavailable/);
  await failedClose(gateway, dbFailure);
  await gateway.close();
  await gateway.close();
  assert.equal(gateway.closed, true);
  assert.deepEqual([readers, direct(), feedback(), db()], [1, 1, 2, 2]);
});

for (const failed of ['unsubscribe', 'store', 'both']) {
  test(`operation logs preserve successful releases after failure of ${failed}`, async t => {
    const root = directory(t);
    const subscription = new Error('unsubscribe failed'), db = new Error('database failed');
    let attempts = 0;
    const logs = new OperationLogs({
      on: () => () => { if (++attempts === 1 && failed !== 'store') throw subscription; },
    }, { dataFile: join(root, 'logs.sqlite') });
    await logs.start();
    const closes = trackClose(logs.store, failed !== 'unsubscribe' && db);
    const first = logs.close();
    assert.equal(logs.close(), first);
    await assert.rejects(first, error => {
      if (failed === 'both') assert.deepEqual(error.errors, [subscription, db]);
      else assert.equal(error, failed === 'store' ? db : subscription);
      return true;
    });
    assert.equal(logs.closed, false);
    assert.deepEqual([attempts, closes()], [1, 1]);
    logs.collect = () => assert.fail('shutdown must not reopen business stores');
    await logs.refresh();
    await logs.close();
    await logs.close();
    assert.equal(logs.closed, true);
    assert.deepEqual([attempts, closes()], [failed === 'store' ? 1 : 2, failed === 'unsubscribe' ? 1 : 2]);
  });
}
