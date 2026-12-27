import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ProcessPeer } from './ipc.mjs';
import { NativeWire } from './native-wire.mjs';
import { NativeJournal } from './native-journal.mjs';
import { decodeEnvironment, encodeEnvironment, scopedSubprocessEnvironment } from './native-environment.mjs';

function peers(t) {
  const a = new EventEmitter(), b = new EventEmitter();
  a.connected = b.connected = true;
  a.send = (value, callback) => { queueMicrotask(() => b.emit('message', structuredClone(value))); callback?.(); };
  b.send = (value, callback) => { queueMicrotask(() => a.emit('message', structuredClone(value))); callback?.(); };
  const first = new ProcessPeer(a), second = new ProcessPeer(b);
  t.after(() => { first.close(); second.close(); });
  return [first, second];
}
function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'native-transport-'));
  t.after(() => {
    const part = relative(resolve(tmpdir()), resolve(directory));
    assert.ok(part.startsWith('native-transport-') && !isAbsolute(part) && !part.includes('..'));
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

test('native IPC frames large requests and event histories without truncating Unicode or structured data', async t => {
  const [a, b] = peers(t), text = '完整正文😀\r\n'.repeat(180000);
  const owner = new NativeWire(b, 'owner', 'host', async (method, input) => ({ method, input, detail: text }));
  const host = new NativeWire(a, 'host', 'owner', async () => null);
  t.after(() => { host.close(); owner.close(); });
  const result = await host.call('read', { original: text, nested: [{ exact: true }] });
  assert.deepEqual(result, { method: 'read', input: { original: text, nested: [{ exact: true }] }, detail: text });
  assert.equal(host.transfers.size, 0); assert.equal(owner.transfers.size, 0);
});

test('native operation cancellation reaches the original operation and waits for it to stop', async t => {
  const [a, b] = peers(t), lifetime = new AbortController(); let entered;
  const started = new Promise(resolveStarted => { entered = resolveStarted; });
  let stopped = false;
  const owner = new NativeWire(b, 'owner', 'host', async (_method, _input, signal) => {
    entered();
    await new Promise(resolveStop => signal.addEventListener('abort', resolveStop, { once: true }));
    stopped = true; throw new Error('Original operation stopped');
  });
  const host = new NativeWire(a, 'host', 'owner', async () => null);
  t.after(() => { host.close(); owner.close(); });
  const running = host.call('wait-for-job', {}, lifetime.signal);
  await started; lifetime.abort();
  await assert.rejects(running, /Original operation stopped/);
  assert.equal(stopped, true);
  assert.equal(owner.cancelled.size, 0);
});

test('P1-11 the management fallback carries cancellation without serializing the signal in the request', async t => {
  const [caller, owner] = peers(t), abort = new AbortController();
  const started = Promise.withResolvers();
  const request = { method: 'PUT', path: 'settings/eval', body: { revision: 0 } };
  let received, committed = false;
  owner.handlers.management = async (input, signal) => {
    started.resolve({ input, signal });
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    received = signal.reason;
    signal.throwIfAborted();
    committed = true;
  };
  const pending = caller.call('management', request, 5000, abort.signal);
  const { input, signal } = await started.promise;
  assert.deepEqual(input, request);
  assert.ok(signal instanceof AbortSignal);
  abort.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(received.name, 'AbortError');
  assert.equal(committed, false);
  assert.equal(owner.delegations.operations.size, 0);
  assert.equal(owner.delegations.cancelled.size, 0);
});

test('P2-16 cancelling during the last upload releases it without invoking management', async t => {
  const [caller, owner] = peers(t), abort = new AbortController();
  const upload = owner.handlers['delegation.frames.upload'];
  owner.handlers['delegation.frames.upload'] = input => {
    upload(input);
    if (input.index === input.parts - 1) abort.abort();
  };
  let calls = 0;
  owner.handlers.management = () => { calls++; };
  await assert.rejects(caller.call('management', { text: 'x'.repeat(100000) }, 5000, abort.signal), { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  assert.equal(caller.pending.size, 0);
  assert.equal(caller.delegations.transfers.size, 0);
  assert.equal(owner.delegations.transfers.size, 0);
  assert.equal(owner.delegations.cancelled.size, 0);
});

test('P2-16 IPC management drops late cancellations between completion and response delivery', async t => {
  const [caller, owner] = peers(t), abort = new AbortController();
  const invoke = owner.handlers['delegation.frames.invoke'];
  owner.handlers['delegation.frames.invoke'] = async input => {
    const response = await invoke(input);
    abort.abort();
    return response;
  };
  owner.handlers.management = () => ({ status: 200 });
  assert.deepEqual(await caller.call('management', {}, 5000, abort.signal), { status: 200 });
  assert.equal(caller.pending.size, 0);
  assert.equal(owner.delegations.operations.size, 0);
  assert.equal(owner.delegations.cancelled.size, 0);
});

test('P2-16 a late cancellation during a native response transfer leaves no cancelled operation', async t => {
  const [a, b] = peers(t), abort = new AbortController();
  const text = 'x'.repeat(100000);
  const owner = new NativeWire(b, 'owner', 'host', () => text);
  const host = new NativeWire(a, 'host', 'owner', async () => null);
  t.after(() => { host.close(); owner.close(); });
  const part = b.handlers['owner.part'];
  b.handlers['owner.part'] = input => {
    abort.abort();
    return part(input);
  };
  assert.equal(await host.call('read', {}, abort.signal), text);
  assert.equal(owner.transfers.size, 0);
  assert.equal(owner.operations.size, 0);
  assert.equal(owner.cancelled.size, 0);
});

test('native IPC rejects an altered response frame instead of serving a partial history', async t => {
  const [a, b] = peers(t);
  const owner = new NativeWire(b, 'owner', 'host', async () => ({ text: 'x'.repeat(100000) }));
  const host = new NativeWire(a, 'host', 'owner', async () => null);
  const original = b.handlers['owner.part'];
  b.handlers['owner.part'] = input => original(input) + 'changed';
  t.after(() => { host.close(); owner.close(); });
  await assert.rejects(host.call('history'), /checksum/);
});

test('organization environment tombstones survive JSON and never mutate the host environment', async () => {
  const environmentHash = () => createHash('sha256').update(JSON.stringify({ ...process.env })).digest('hex');
  const before = environmentHash(), input = { GH_TOKEN: undefined, GIT_DIR: undefined, PATH: 'organization-bin', KEEP: '' };
  const decoded = decodeEnvironment(JSON.parse(JSON.stringify(encodeEnvironment(input))));
  assert.deepEqual(decoded, input); assert.equal(Object.hasOwn(decoded, 'GH_TOKEN'), true);
  const calls = [], provider = {
    spawn: spec => { calls.push(structuredClone(spec)); return spec; },
    spawnTerminal: async spec => { calls.push(structuredClone(spec)); return spec; },
    resolveExecutable: async (name, environment) => { calls.push({ name, environment: structuredClone(environment) }); return name; },
  };
  const environment = scopedSubprocessEnvironment(provider);
  await environment.run(decoded, async () => {
    provider.spawn({ argv: ['fixture'], env: { GH_TOKEN: 'synthetic', OTHER: 'same' } });
    await provider.spawnTerminal({ argv: ['fixture'], env: { GIT_DIR: 'wrong' } });
    await provider.resolveExecutable('git', { PATH: 'wrong' });
  });
  assert.equal(calls[0].env.GH_TOKEN, undefined); assert.equal(Object.hasOwn(calls[0].env, 'GH_TOKEN'), true);
  assert.equal(calls[0].env.OTHER, 'same'); assert.equal(calls[1].env.GIT_DIR, undefined);
  assert.equal(calls[2].environment.PATH, 'organization-bin');
  const outside = provider.spawn({ argv: ['outside'], env: { PATH: 'outside' } });
  assert.equal(outside.env.PATH, 'outside'); assert.equal(environmentHash(), before, 'Host environment changed');
});

test('concurrent tools from two organizations keep distinct subprocess environments through awaits and jobs', async () => {
  const values = [], provider = { spawn: spec => { values.push(spec.env); return spec; } }, context = scopedSubprocessEnvironment(provider);
  let first, second;
  const a = new Promise(resolveFirst => { first = resolveFirst; }), b = new Promise(resolveSecond => { second = resolveSecond; });
  await Promise.all([
    context.run({ ORG: 'a', GH_TOKEN: undefined }, async () => { first(); await b; provider.spawn({ argv: ['job-a'] }); }),
    context.run({ ORG: 'b', GIT_DIR: undefined }, async () => { await a; second(); await Promise.resolve(); provider.spawn({ argv: ['job-b'] }); }),
  ]);
  assert.deepEqual(values.map(value => value.ORG).sort(), ['a', 'b']);
  assert.equal(values.find(value => value.ORG === 'a').GH_TOKEN, undefined);
  assert.equal(Object.hasOwn(values.find(value => value.ORG === 'b'), 'GIT_DIR'), true);
});

test('native journal preserves immutable delivery admissions, Session ownership and ordered events across restart', t => {
  const file = join(temporary(t), 'native.sqlite'), identity = { instanceId: 'a', stateDir: 'fixed-state', workspace: 'fixed-work' };
  let journal = new NativeJournal(file, identity);
  journal.bind({ id: 'worker-one', role: 'worker', cwd: 'fixed-cwd' });
  const input = { sessionId: 'worker-one', requestId: 'one', text: 'Exact input\r\n', mode: 'queue' }, row = journal.stage('one', input);
  journal.saveDelivery({ ...row, state: 'awaiting-owner' });
  assert.equal(journal.append({ kind: 'claimed', sessionId: 'worker-one', human: false }), 1);
  journal.close(); journal = new NativeJournal(file, identity);
  assert.equal(journal.delivery('one').state, 'awaiting-owner');
  assert.deepEqual(journal.delivery('one').input, input);
  assert.equal(journal.sequence(), 1);
  assert.deepEqual(journal.events(0), [{ seq: 1, event: { kind: 'claimed', sessionId: 'worker-one', human: false } }]);
  assert.deepEqual(journal.stage('one', input).input, input);
  assert.throws(() => journal.stage('one', { ...input, text: 'changed' }), /different content/);
  assert.throws(() => journal.bind({ id: 'worker-one', role: 'worker', cwd: 'different' }), /binding changed/);
  journal.close();
  assert.throws(() => new NativeJournal(file, { ...identity, instanceId: 'other' }), /another instance/);
  const readonly = new NativeJournal(file, identity, { readOnly: true });
  assert.equal(readonly.session('worker-one').cwd, 'fixed-cwd'); readonly.close();
});

test('delegation and offline query/stop carry a full eight-department continuation within the original IPC deadline', async t => {
  const [parent, child] = peers(t);
  const history = Array.from({ length: 8 }, (_, i) => ({ id: i, summary: '验'.repeat(45000) }));
  const assignment = JSON.stringify({ previous_results: history, previous_executions: history });
  assert.ok(assignment.length < 1000000 && Buffer.byteLength(assignment) > 2 * 1024 * 1024);
  const received = [];
  for (const method of ['delegation.send', 'lifecycle.delegation', 'delegation']) {
    child.handlers[method] = ({ request }) => {
      assert.equal(request.taskContext.assignment, assignment);
      received.push(request.operation);
      return { executionStopped: request.operation === 'stop', assignment };
    };
    for (const operation of ['query', 'stop']) {
      const response = await parent.call(method, { request: { operation, taskContext: { assignment } } }, 30000);
      assert.equal(response.executionStopped, operation === 'stop');
      assert.equal(response.assignment, assignment);
    }
  }
  assert.deepEqual(received, ['query', 'stop', 'query', 'stop', 'query', 'stop']);
  child.handlers['lifecycle.fenceMissing'] = ({ request }) => {
    assert.equal(request.taskContext.assignment, assignment);
    return { fenced: request.commandId };
  };
  assert.deepEqual(await parent.call('lifecycle.fenceMissing', { request: {
    operation: 'submit', commandId: 'original', taskContext: { assignment } } }, 30000), { fenced: 'original' });
  await assert.rejects(parent.call('unrelated', { assignment }), /exceeds limit/);
});

test('a report artifact deadline bounds the complete framed call and cancels the original operation', async t => {
  const [a, b] = peers(t);
  let cancelled = false;
  const owner = new NativeWire(b, 'owner', 'host', async (_method, _value, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    cancelled = true;
  });
  const host = new NativeWire(a, 'host', 'owner', async () => null);
  t.after(() => { host.close(); owner.close(); });
  await assert.rejects(host.call('tool', { name: 'orchestrator_report', args: { artifacts: ['a'] } }, undefined, 100), /timed out/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);
});

test('only orchestrator_report registering artifacts gets the artifact deadline on the actual owner RPC', async () => {
  const { NativeHost } = await import('./native-host.mjs');
  const host = { active() {}, wire: { call: (...args) => args[3] } };
  const call = (name, args) => NativeHost.prototype.owner.call(host, 'tool', { name, args });
  assert.equal(await call('orchestrator_report', { state: 'blocked', artifacts: ['draft.md'] }), 180000);
  assert.equal(await call('orchestrator_report', { artifacts: [] }), undefined);
  assert.equal(await call('read', { artifacts: ['draft.md'] }), undefined);
});

test('late replies release every frame even when the handler finishes after its deadline', async t => {
  const [a, b] = peers(t);
  const finish = Promise.withResolvers();
  b.handlers['lifecycle.delegation'] = async () => { await finish.promise; return '大'.repeat(80000); };
  await assert.rejects(a.call('lifecycle.delegation', {}, 50), /timed out/);
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.delegations.transfers.size, 0);
  const cleanup = Promise.withResolvers(), release = b.handlers['delegation.frames.release'];
  b.handlers['delegation.frames.release'] = async input => { await cleanup.promise; return release(input); };
  const page = Array.from({ length: 8 }, () => ({ summary: '文'.repeat(90000) }));
  b.handlers.gateway = () => page;
  const timer = setTimeout(() => cleanup.resolve(), 3000);
  try {
    assert.deepEqual(await a.call('gateway', { operation: 'events' }, 2000), page);
    assert.equal(b.delegations.transfers.size, 1);
  } finally {
    clearTimeout(timer);
    cleanup.resolve();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.delegations.transfers.size, 0);
});

test('native per-step checks isolate sessions, preserve order and index pre-existing delivery manifests', t => {
  const file = join(temporary(t), 'legacy.sqlite'), identity = { instanceId: 'root', stateDir: 'fixed-state', workspace: 'fixed-work' };
  let journal = new NativeJournal(file, identity);
  journal.db.exec('DROP INDEX deliveries_session_state');
  for (const [requestId, sessionId, state] of [['one', 'a', 'revoked'], ['two', 'b', 'revoked'], ['three', 'a', 'acknowledged'], ['four', 'b', 'awaiting-owner']]) {
    const row = journal.stage(requestId, { sessionId, requestId, text: 'long'.repeat(8000) });
    journal.saveDelivery({ ...row, state });
  }
  const before = journal.deliveries();
  journal.close();
  journal = new NativeJournal(file, identity);
  t.after(() => journal.close());
  assert.deepEqual(journal.deliveries(), before);
  assert.deepEqual(journal.deliveries('a').map(row => row.id), ['one', 'three']);
  assert.deepEqual(journal.revokedRequests('a'), ['one']);
  assert.equal(journal.hasPending('a'), false);
  assert.equal(journal.hasPending('b'), true);
  journal.saveDelivery({ ...journal.delivery('four'), state: 'revoked' });
  assert.equal(journal.hasPending('b'), false);
  assert.deepEqual(journal.revokedRequests('b'), ['two', 'four']);
  const plan = journal.db.prepare(`EXPLAIN QUERY PLAN SELECT value FROM deliveries WHERE
    json_extract(value, '$.input.sessionId')=? AND json_extract(value, '$.state')='revoked'`).all('b');
  assert.match(plan[0].detail, /SEARCH .*deliveries_session_state/);
});

test('Router recovery verifies native acceptance, lost acknowledgements, revocation and capability cancellation', async t => {
  const { NativeTransport } = await import('./native-transport.mjs');
  const [a, b] = peers(t), owner = new NativeTransport(a, { instanceId: 'management' });
  const journal = new NativeJournal(join(temporary(t), 'router.sqlite'), { instanceId: 'management' });
  const store = Object.assign(new Map(), { atomic: run => run() });
  owner.bindStore(store);
  owner.sessions.install({ policy: sessionId => ({ sessionId, role: 'orchestrator' }), capabilityFrozen: () => false,
    authorizeCapabilityStop: id => assert.equal(id, 'stop') });
  let stages = 0, commits = 0;
  const host = new NativeWire(b, 'native.host', 'native.owner', async (method, value) => {
    if (method === 'attach') return { sessions: [] };
    if (method === 'deliver') {
      stages++;
      const row = journal.stage(value.id, value.input);
      if (value.input.requestId === 'cancel') await host.call('stopDelivery', { id: row.id, hash: row.hash, operationId: 'stop' });
      return row;
    }
    const row = journal.delivery(value.id);
    if (!row) return { revoked: false };
    assert.equal(row.hash, value.hash);
    if (method === 'commitDelivery') {
      const receipt = await host.call('receipt', { id: row.id });
      assert.equal(receipt.state, 'accepted');
      journal.saveDelivery({ ...row, state: 'acknowledged' });
      if (++commits === 1) throw new Error('lost acknowledgement');
      return { accepted: true };
    }
    assert.equal(method, 'revokeDelivery');
    const result = await host.call('revokeDelivery', { id: row.id, hash: row.hash, sessionId: row.input.sessionId });
    if (result.revoked) journal.saveDelivery({ ...row, state: 'revoked' });
    return result;
  });
  t.after(() => { host.close(); owner.close(); journal.close(); });
  const recover = owner.sessions.recoverRouterDelivery;
  const input = { sessionId: 'master', requestId: 'ready', text: 'original ready offer', mode: 'steer' };
  const denied = () => assert.fail('previously admitted or withdrawn delivery must not be staged again');
  assert.equal(await recover(input, true, denied), 'absent');
  await assert.rejects(recover(input, false, () => {}), /lost acknowledgement/);
  await assert.rejects(recover({ ...input, text: 'different' }, false, denied), /identity conflict/);
  assert.equal(await recover(input, true, denied), 'accepted');
  assert.equal(stages, 1); assert.equal(commits, 2);
  let checks = 0;
  const revoke = { ...input, requestId: 'revoke' };
  await assert.rejects(recover(revoke, false, () => { if (++checks === 2) throw new Error('authority changed'); }), /authority changed/);
  assert.equal(await recover(revoke, false, denied), 'revoked');
  const cancel = { ...input, requestId: 'cancel' };
  assert.equal(await recover(cancel, false, () => {}), 'cancelled');
  assert.equal(await recover(cancel, false, denied), 'cancelled');
  assert.equal(stages, 3); assert.equal(commits, 2);
});
