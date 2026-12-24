/** Only the real host can retain producer replies between stopped-owner reads. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openArtifactLease } from './artifact-batch.mjs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { ProcessManager } from './manager.mjs';

const artifact = { instanceId: 'producer', ticketId: 'original-ticket', assignmentId: 'original-assignment',
  version: { path: 'result.txt', sha256: createHash('sha256').update('a').digest('hex'), size: 1, bundle: 'b'.repeat(64) } };
const input = { ticketId: 'receiving-ticket', assignmentId: 'receiving-assignment', artifact, offset: 0, limit: 1 };
async function host(config) {
  const manager = new ProcessManager({}, config, { nativeFactory: () => null });
  await manager.initialization;
  let allowed = true, revokeDuringRead = false, wrongReply = false, opens = 0, closes = 0;
  const requests = [], receiver = manager.instance('receiver');
  receiver.phase = 'running'; receiver.peer = { call: async method => { assert.equal(method, 'artifact.authorize'); return { authorized: allowed }; } };
  manager.openManagement = async producer => {
    opens++;
    const owner = { peer: { call: async (method, request) => {
      assert.equal(method, 'artifact.readForHost'); requests.push(structuredClone(request));
      if (revokeDuringRead) allowed = false;
      return { chunk: { data: 'YQ==', nextOffset: null }, verification: {
        artifact: wrongReply ? { ...request.artifact, ticketId: 'different-task' } : request.artifact,
        file: join(producer.config.stateDir, 'task-artifact-versions', 'fixed-file'), stamp: '1:2:1:4:5:6' } };
    } } };
    producer.management = owner; return owner;
  };
  manager.closeManagement = async producer => { closes++; producer.management = undefined; };
  return { manager, receiver, requests, read: raw => manager.readArtifact(receiver, receiver.generation, raw ?? input),
    authority: value => { allowed = value; }, revokeDuringRead: value => { revokeDuringRead = value; }, wrongReply: value => { wrongReply = value; },
    counts: () => ({ opens, closes }), close: async () => { receiver.phase = 'stopped'; receiver.peer = null; await manager.close(); } };
}
function configuration() {
  const base = resolve('.artifacts/artifact-verification'); mkdirSync(base, { recursive: true });
  const rootDir = mkdtempSync(join(base, 'host-'));
  return { rootDir, instances: ['receiver', 'producer'].map(instanceId => ({ instanceId,
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'workspace'), model: { provider: 'fixture', model: 'fixture' } })) };
}
test('a private producer verification crosses fresh owners while the receiver API remains unchanged', async () => {
  const config = configuration(), first = await host(config);
  try {
    assert.deepEqual(await first.read(), { data: 'YQ==', nextOffset: null });
    assert.deepEqual(await first.read(), { data: 'YQ==', nextOffset: null });
    assert.equal(first.requests[0].verification, undefined);
    assert.deepEqual(first.requests[1].verification.artifact, artifact);
    assert.deepEqual(first.counts(), { opens: 2, closes: 2 });
    await assert.rejects(first.read({ ...input, verification: first.requests[1].verification }), /unrecognized|Unrecognized/);
    const other = { ...input, artifact: { ...artifact, assignmentId: 'another-original-assignment' } };
    await first.read(other);
    assert.equal(first.requests.at(-1).verification, undefined);
    await first.close();
    const restarted = await host(config);
    try { await restarted.read(); assert.equal(restarted.requests[0].verification, undefined); }
    finally { await restarted.close(); }
  } finally { await first.close(); rmSync(config.rootDir, { recursive: true, force: true }); }
});
test('revocation and mismatched producer replies cannot turn a cached verification into a task grant', async () => {
  const config = configuration(), f = await host(config);
  try {
    await f.read(); f.authority(false);
    await assert.rejects(f.read(), /current task grant/);
    assert.deepEqual(f.counts(), { opens: 1, closes: 1 });
    f.authority(true); f.revokeDuringRead(true);
    await assert.rejects(f.read(), /current task grant/);
    f.revokeDuringRead(false); f.authority(true); f.wrongReply(true);
    await assert.rejects(f.read(), /different fixed version/);
    f.wrongReply(false); await f.read();
    assert.equal(f.requests.at(-1).verification, undefined);
    assert.deepEqual(f.counts(), { opens: 4, closes: 4 });
  } finally { await f.close(); rmSync(config.rootDir, { recursive: true, force: true }); }
});

/** Real lifecycle and management processes, with deterministic receiver and producer RPC responses. */
async function batched(t) {
  const config = configuration(), manager = new ProcessManager({}, config, {
    nativeFactory: () => null, bridgeFactory: () => ({ async close() {} }), managementIdleMs: 50,
    entry: fileURLToPath(new URL('./manager-fixture-child.mjs', import.meta.url)),
  });
  t.after(async () => { await manager.close(); rmSync(config.rootDir, { force: true, recursive: true }); });
  await manager.start('receiver');
  const receiver = manager.instance('receiver'), producer = manager.instance('producer');
  const state = { manager, config, receiver, producer, grants: 0, opens: 0, reads: 0, allowed: true, supported: true };
  const control = receiver.peer.handlers, original = receiver.peer.call.bind(receiver.peer);
  receiver.artifactBatch = 1;
  receiver.peer.call = async (method, request, timeout) => {
    if (method === 'artifact.authorizeBatch' || method === 'artifact.authorize') {
      assert.ok(timeout > 0 && timeout <= 15000);
      state.grants++; return { authorized: state.allowed };
    }
    return original(method, request, timeout);
  };
  const open = manager.openManagement.bind(manager);
  manager.openManagement = async (target, signal) => {
    state.opens++;
    await state.opening?.(signal);
    const owner = await open(target, signal), forward = owner.peer.call.bind(owner.peer);
    if (state.supported) owner.artifactBatch = 1;
    owner.peer.call = async (method, request, timeout) => {
      if (method === 'lifecycle.delegation') return { pid: owner.child.pid };
      if (method !== 'artifact.readForHost') return forward(method, request, timeout);
      assert.ok(timeout > 0 && timeout <= 30000); state.reads++;
      await state.reading?.();
      return { chunk: { data: request.offset === artifact.version.size ? '' : 'YQ==', nextOffset: null }, verification: {
        artifact: request.artifact, file: join(target.config.stateDir, 'version'), stamp: '1:2:1:4:5:6' } };
    };
    return owner;
  };
  state.invoke = async (method, request, timeout) => {
    if (method === 'artifact.transfer') {
      assert.ok(timeout <= 30000); state.last = request;
    }
    return control[method](request);
  };
  state.acquire = (signal = new AbortController().signal, remaining = 590000) =>
    openArtifactLease({ call: state.invoke }, { first: input, manifest: 'd'.repeat(64) }, { signal, remaining: () => remaining });
  return state;
}
test('two batches, legacy reads, historical query and offline management share one generation until idle', async t => {
  const f = await batched(t);
  const [a, b] = await Promise.all([f.acquire(), f.acquire()]);
  const { manager, receiver, producer } = f, pid = producer.management.child.pid;
  assert.equal(f.opens, 1);
  const query = await manager.delegate(receiver, receiver.generation, { targetInstanceId: 'producer', delegationId: 'delegation-1',
    parentTicketId: 'ticket-1', parentAssignmentId: 'assignment-1', parentDecisionId: 'decision-1', operation: 'query',
    commandId: 'command-1', text: 'Bound historical query', tools: ['read'], path: ['receiver'] });
  assert.equal(query.pid, pid);
  assert.equal((await manager.management('producer', { method: 'GET', path: 'prompts' })).managementPid, pid);
  const legacy = await manager.readArtifact(receiver, receiver.generation, input);
  assert.equal(legacy.data, 'YQ==');
  assert.deepEqual(await a.read(input), legacy);
  await a.close(true); await a.close(true);
  await delay(110);
  assert.equal(producer.management.child.pid, pid);
  assert.deepEqual(await b.read(input), legacy);
  assert.equal(f.grants, 8); // two opens plus two grants on each of three reads
  await b.close(true);
  await assert.rejects(manager.readArtifact(receiver, receiver.generation, f.last), /does not belong/);
  for (let i = 0; i < 100 && producer.management; i++) await delay(20);
  assert.equal(producer.management, undefined);
  assert.equal(producer.phase, 'stopped');
});
test('cancelling a pending capability update releases the stopped hold without closing an active batch', async t => {
  const f = await batched(t), lease = await f.acquire(), owner = f.producer.management;
  // The fixture persists its hold separately; this marker selects the manager's initialized-store path.
  writeFileSync(join(f.producer.config.stateDir, 'orchestrator.sqlite'), '', { flag: 'wx' });
  const operationId = 'cancel-while-transferring';
  try {
    const activity = await f.manager.holdCapabilities(['producer'], operationId);
    assert.equal(activity.busy, true);
    await owner.peer.call('capabilities.hold', { operationId, held: true });
    await f.manager.releaseCapabilities(['producer'], operationId);
    assert.equal(f.manager.capabilityHolds.has('producer'), false);
    assert.equal(f.producer.management, owner);
    assert.equal((await owner.peer.call('capabilities.activity', {})).held, false);
    assert.equal((await lease.read(input)).data, 'YQ==');
    await lease.close(true);
  } finally { await lease.close(false); }
  for (let i = 0; i < 100 && f.producer.management; i++) await delay(20);
  assert.equal(f.producer.management, undefined);
  assert.equal(f.producer.phase, 'stopped');
});
for (const action of ['release', 'configure', 'move']) test('stopped ' + action + ' preserves a connection job after its last artifact read', async t => {
  const f = await batched(t), lease = await f.acquire(), owner = f.producer.management;
  writeFileSync(join(f.producer.config.stateDir, 'orchestrator.sqlite'), '', { flag: 'wx' });
  const forward = owner.peer.call.bind(owner.peer);
  let status = 'saving';
  owner.peer.call = async (method, request, timeout) => {
    if (method === 'management' && request?.path === 'github/connection') return { status: 200, body: { job: { status } } };
    if (method === 'capabilities.configure') return { configured: true, instanceId: 'producer' };
    if (method === 'topology.activity' || method === 'topology.prepare')
      return { instanceId: 'producer', prepared: true, busy: false, tasks: [] };
    if (method === 'topology.configure') return { instanceId: 'producer', configured: true };
    if (method === 'topology.release') return { released: true };
    return forward(method, request, timeout);
  };
  await f.manager.management('producer', { path: 'github/connection', method: 'POST' });
  await lease.close(true);
  const options = f.config.instances;
  if (action === 'move') {
    await assert.rejects(f.manager.reconfigureTopology(options, { inspectIds: ['producer'] }), error => error.status === 409);
  } else {
    await f.manager.holdCapabilities(['producer'], 'pending-connection');
    if (action === 'configure') {
      await f.manager.freezeCapabilityWork(['producer'], 'pending-connection');
      await f.manager.configureCapabilities(['producer'], 'pending-connection', options, () => {});
      assert.equal(f.producer.management?.child.pid, owner.child.pid);
    }
    await f.manager.releaseCapabilities(['producer'], 'pending-connection');
  }
  assert.equal(f.producer.management?.child.pid, owner.child.pid);
  status = 'connected';
  for (let i = 0; i < 100 && f.producer.management; i++) await delay(20);
  assert.equal(f.producer.management, undefined);
});
test('a configuration save waits for in-flight grants, denies new opens and persists only after confirmed cleanup', async t => {
  const f = await batched(t), lease = await f.acquire(), started = Promise.withResolvers(), resume = Promise.withResolvers();
  f.reading = async () => { started.resolve(); await resume.promise; };
  const reading = lease.read(input); await started.promise;
  const updated = structuredClone(f.config.instances); updated[1].brainName = 'Updated';
  let persisted = false;
  const changing = f.manager.reconfigureManaged(updated, { persist() {
    assert.equal(f.producer.management, undefined);
    persisted = true;
  } });
  await assert.rejects(f.acquire(), /frozen/);
  assert.equal(persisted, false);
  resume.resolve(); await reading;
  assert.equal(persisted, false);
  await lease.close(true); await changing;
  assert.equal(persisted, true);
});
test('revoked pre-read and post-read grants, stale peers, cancellation and late data never return bytes', async t => {
  const f = await batched(t);
  const first = await f.acquire();
  f.allowed = false;
  await assert.rejects(first.read(input), /current task grant/);
  await first.close(false); assert.equal(f.reads, 0);
  f.allowed = true;
  const next = await f.acquire(); f.reading = () => { f.allowed = false; };
  await assert.rejects(next.read(input), /current task grant/);
  await next.close(false); assert.equal(f.reads, 1);
  f.allowed = true;
  const started = Promise.withResolvers(), resume = Promise.withResolvers(), abort = new AbortController();
  const last = await f.acquire(abort.signal);
  f.reading = async () => { started.resolve(); await resume.promise; };
  const pending = last.read(input); await started.promise;
  await assert.rejects(f.manager.readArtifact(f.receiver, f.receiver.generation + 1, f.last), /does not belong/);
  abort.abort();
  await assert.rejects(pending, /aborted/);
  const closing = last.close(false);
  assert.equal(f.producer.management.readers.size, 1);
  resume.resolve(); await closing;
  assert.equal(f.producer.management.readers.size, 0);
});
test('one cancelled opening does not close another holder, and incompatible producers do not get new transfer envelopes', async t => {
  const f = await batched(t), started = Promise.withResolvers(), resume = Promise.withResolvers(), abort = new AbortController();
  f.opening = async () => { started.resolve(); await resume.promise; };
  const first = f.acquire(abort.signal), second = f.acquire();
  await started.promise;
  abort.abort();
  resume.resolve();
  await assert.rejects(first, /aborted/);
  const lease = await second;
  assert.equal(f.opens, 1);
  assert.equal((await lease.read(input)).data, 'YQ==');
  await lease.close(true);
  await f.manager.releaseManagement('producer');
  f.supported = false;
  assert.equal(await f.acquire(), undefined);
  assert.equal(f.reads, 1);
});
test('31 seconds of simulated cold open still permits a bounded read, but 240 seconds or a single block over 30 seconds does not', async t => {
  const f = await batched(t);
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  f.opening = () => { now += 31000; };
  const lease = await f.acquire();
  assert.deepEqual(await lease.read(input), { data: 'YQ==', nextOffset: null });
  f.reading = () => { now += 30001; };
  await assert.rejects(lease.read(input), /deadline/);
  await lease.close(false);
  await f.manager.releaseManagement('producer');
  f.opening = () => { now += 240001; };
  await assert.rejects(f.acquire(), /deadline/);
  assert.equal(f.producer.management, undefined);
  await assert.rejects(f.acquire(undefined, 29999), /deadline|insufficient/);
  assert.equal(f.opens, 2);
});

test('a new business generation revokes open leases and waits for an outstanding producer block', async t => {
  const f = await batched(t), lease = await f.acquire(), started = Promise.withResolvers(), resume = Promise.withResolvers();
  f.reading = async () => { started.resolve(); await resume.promise; };
  const read = lease.read(input);
  await started.promise;
  let running = false;
  const start = f.manager.start('producer').then(() => { running = true; });
  await assert.rejects(f.acquire(), /transition|frozen|generation/);
  assert.equal(running, false);
  resume.resolve();
  await assert.rejects(read, /generation|frozen/);
  await lease.close(false); await start;
  assert.equal(f.producer.phase, 'running');
  assert.equal(f.producer.management, undefined);
  await assert.rejects(f.manager.readArtifact(f.receiver, f.receiver.generation, f.last), /does not belong/);
});
test('reconfiguration keeps an offline job when its state is active or unknown and retries after verified completion', async t => {
  const f = await batched(t), lease = await f.acquire(), owner = f.producer.management;
  const forward = owner.peer.call.bind(owner.peer);
  let state = 'checking', commits = 0;
  owner.peer.call = async (method, request, timeout) => {
    if (method !== 'management' || request?.path !== 'github/connection') return forward(method, request, timeout);
    if (state === 'unknown') throw new Error('unavailable');
    return { status: 200, body: { job: { status: state } } };
  };
  await f.manager.management('producer', { path: 'github/connection', method: 'POST' });
  await lease.close(true);
  await f.manager.readArtifact(f.receiver, f.receiver.generation, input);
  const next = structuredClone(f.config.instances); next[1].brainName = 'After job';
  const apply = () => f.manager.reconfigureManaged(next, { persist() { commits++; } });
  await assert.rejects(apply(), error => error.status === 409);
  state = 'unknown';
  await assert.rejects(apply(), error => error.status === 409);
  assert.equal(f.producer.management, owner); assert.equal(commits, 0);
  state = 'connected'; await apply();
  assert.equal(f.producer.management, undefined); assert.equal(commits, 1);
});

test('revocation after the final EOF acknowledges cleanup only and cannot confirm a handoff', async t => {
  const f = await batched(t), lease = await f.acquire();
  assert.deepEqual(await lease.read({ ...input, offset: 1 }), { data: '', nextOffset: null });
  await f.manager.start('producer');
  await assert.rejects(lease.close(true), /revoked|unconfirmed/);
  await lease.close(false);
  await assert.rejects(lease.close(true), /revoked|unconfirmed/);
});

test('adding unrelated children to both endpoints preserves a lease while a permission change invalidates it', async t => {
  const f = await batched(t), lease = await f.acquire();
  const next = structuredClone(f.config.instances);
  for (const parent of next.slice()) {
    const instanceId = parent.instanceId + '-new';
    parent.children = [instanceId];
    next.push({ instanceId, parents: [parent.instanceId], model: parent.model,
      stateDir: join(f.config.rootDir, instanceId, 'state'), workspace: join(f.config.rootDir, instanceId, 'workspace') });
  }
  await f.manager.reconfigureManaged(next);
  assert.equal(f.producer.config.delegationTargets.length, 1);
  assert.equal(f.receiver.config.delegationTargets.length, 1);
  assert.equal((await lease.read(input)).data, 'YQ==');
  await lease.close(true);
  const second = await f.acquire();
  f.producer.config.workerTools = ['new-tool'];
  await assert.rejects(second.close(true), /permission changed/);
});
