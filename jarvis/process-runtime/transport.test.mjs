import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ProcessPeer, CONVERSATION_RPC_TIMEOUT_MS } from './ipc.mjs';

function pair() {
  const left = new EventEmitter(), right = new EventEmitter();
  left.connected = right.connected = true;
  left.send = (value, callback) => { queueMicrotask(() => { right.emit('message', structuredClone(value)); callback?.(); }); };
  right.send = (value, callback) => { queueMicrotask(() => { left.emit('message', structuredClone(value)); callback?.(); }); };
  return [left, right];
}

test('private IPC supports tool callbacks while a model request is still waiting', { timeout: 3000 }, async () => {
  const [host, child] = pair();
  const a = new ProcessPeer(host, { model: async value => ({ result: await a.call('tool', { quote: value.text }) }) });
  const b = new ProcessPeer(child, { tool: value => `registered:${value.quote}` });
  try { assert.deepEqual(await b.call('model', { text: 'explicit task' }), { result: 'registered:explicit task' }); }
  finally { a.close(); b.close(); }
});

test('unknown and inherited operations are rejected without executing a handler', { timeout: 3000 }, async () => {
  const [host, child] = pair(), a = new ProcessPeer(host, {}), b = new ProcessPeer(child);
  try {
    await assert.rejects(b.call('constructor'), /Unsupported IPC operation/);
    await assert.rejects(b.call('session.other-instance'), /Unsupported IPC operation/);
  } finally { a.close(); b.close(); }
});

test('disconnect rejects outstanding work; late replies cannot satisfy a new request', { timeout: 3000 }, async () => {
  const [host, child] = pair(), a = new ProcessPeer(host, { hold: () => new Promise(() => {}) }), b = new ProcessPeer(child);
  const held = b.call('hold'); child.connected = false; child.emit('disconnect');
  await assert.rejects(held, /disconnected/);
  await assert.rejects(b.call('hold'), /not connected/);
  assert.equal(b.pending.size, 0); a.close();
});

test('request and response sizes are bounded; timeouts remain an unknown outcome', { timeout: 3000 }, async () => {
  const [host, child] = pair();
  const a = new ProcessPeer(host, { hold: () => new Promise(() => {}), large: () => 'x'.repeat(2200000) });
  const b = new ProcessPeer(child);
  try {
    await assert.rejects(b.call('hold', { text: 'x'.repeat(2200000) }), /exceeds limit/);
    await assert.rejects(b.call('large'), /exceeds limit/);
    await assert.rejects(b.call('hold', {}, 20), /outcome must be checked/);
    assert.equal(b.pending.size, 0);
  } finally { a.close(); b.close(); }
});

test('an unframed RPC serializes each envelope once and dispatches the exact checked JSON bytes', async t => {
  const [host, child] = pair(), frames = [];
  for (const channel of [host, child]) channel.on('message', frame => frames.push(frame));
  const receiver = new ProcessPeer(host, { echo: input => input }), sender = new ProcessPeer(child);
  t.after(() => { sender.close(); receiver.close(); });
  const stringify = JSON.stringify, parse = JSON.parse;
  let envelopes = 0, reads = 0;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.v === 1 && ['request', 'response'].includes(value.type)) envelopes++;
    return stringify(value, ...args);
  });
  const reply = await sender.call('echo', { get text() { return ++reads === 1 ? '中文 🚀\n"\\' : 'unexpected second read'; },
    unused: undefined, normalized: [NaN, undefined] });
  assert.equal(reads, 1);
  assert.equal(envelopes, 2);
  assert.deepEqual(reply, { text: '中文 🚀\n"\\', normalized: [null, null] });
  assert.equal(frames.length, 2);
  for (const frame of frames) {
    assert.equal(typeof frame, 'string');
    assert.deepEqual(parse(frame).value, reply);
  }
});

test('the inclusive 2 MiB UTF-8 limit covers escaping and headers on send, receive and object dispatch', async t => {
  const limit = 2 * 1024 * 1024, envelope = { v: 1, type: 'request', id: 'x', method: 'read', value: '问🚀\n"\\' };
  envelope.value += '中'.repeat(Math.floor((limit - Buffer.byteLength(JSON.stringify(envelope))) / 3));
  envelope.value += 'a'.repeat(limit - Buffer.byteLength(JSON.stringify(envelope)));
  assert.equal(Buffer.byteLength(JSON.stringify(envelope)), limit);
  const [host, child] = pair(), frames = [];
  const sender = new ProcessPeer(host);
  child.on('message', frame => frames.push(frame));
  t.after(() => sender.close());
  sender.send(envelope);
  const tooLarge = { ...envelope, value: envelope.value + 'a' };
  assert.throws(() => sender.send(tooLarge), /exceeds limit/);
  await Promise.resolve();
  assert.deepEqual(frames, [JSON.stringify(envelope)]);
  for (const encode of [JSON.stringify, value => value]) {
    const [channel] = pair(), seen = [];
    const peer = new ProcessPeer(channel, { read: value => seen.push(value.length) });
    channel.emit('message', encode(envelope));
    await Promise.resolve();
    assert.deepEqual(seen, [envelope.value.length]);
    assert.equal(peer.closed, false);
    const pending = peer.call('pending');
    channel.emit('message', encode(tooLarge));
    await assert.rejects(pending, /exceeds limit/);
    assert.equal(peer.closed, true);
    assert.deepEqual(seen, [envelope.value.length]);
  }
});

test('malformed, cyclic and oversized noncanonical frames close before dispatch and reject pending work', async () => {
  const cyclic = { v: 1, type: 'request', id: 'x', method: 'read' };
  cyclic.value = cyclic;
  const padded = ' '.repeat(2 * 1024 * 1024) + JSON.stringify({ ...cyclic, value: null });
  for (const frame of ['{', cyclic, padded]) {
    const [host] = pair();
    let calls = 0;
    const peer = new ProcessPeer(host, { read: () => calls++ });
    const pending = peer.call('pending');
    host.emit('message', frame);
    await assert.rejects(pending, frame === padded ? /exceeds limit/ : /Invalid IPC JSON/);
    assert.equal(calls, 0);
    assert.equal(peer.pending.size, 0);
    assert.equal(peer.closed, true);
  }
});

test('large delegated requests and responses retain all bytes and release both transfer maps', async t => {
  const [host, child] = pair(), sizes = [];
  for (const channel of [host, child]) channel.on('message', frame => sizes.push(Buffer.byteLength(frame)));
  const text = ('委派🚀\n"\\').repeat(200000);
  assert.ok(Buffer.byteLength(text) > 2 * 1024 * 1024);
  const a = new ProcessPeer(host, { delegation: value => ({ original: value.text }) }), b = new ProcessPeer(child);
  t.after(() => { a.close(); b.close(); });
  assert.deepEqual(await b.call('delegation', { text }), { original: text });
  // Bounded calls let the release acknowledgement finish after the reply.
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sizes.length > 4 && sizes.every(bytes => bytes <= 2 * 1024 * 1024));
  for (const peer of [a, b]) {
    assert.equal(peer.delegations.transfers.size, 0);
    assert.equal(peer.pending.size, 0);
  }
});

test('conversation transport can outlast two minutes while retaining a finite recovery deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [host, child] = pair(), a = new ProcessPeer(host, { hold: () => new Promise(() => {}) }), b = new ProcessPeer(child);
  let settled = false;
  const call = b.call('hold', {}, CONVERSATION_RPC_TIMEOUT_MS);
  const failure = assert.rejects(call, /outcome must be checked/).then(() => { settled = true; });
  try {
    await Promise.resolve();t.mock.timers.tick(120001);await Promise.resolve();assert.equal(settled,false);
    t.mock.timers.tick(CONVERSATION_RPC_TIMEOUT_MS-120001);await failure;assert.equal(settled,true);
  } finally { a.close();b.close(); }
});
