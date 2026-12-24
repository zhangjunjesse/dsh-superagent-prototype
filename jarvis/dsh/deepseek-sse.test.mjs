import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { installDeepSeekStream, normalizeDeepSeekFrame } from './deepseek-sse.mjs';

test('only normalize generic envelopes, a heartbeat and typed provider errors', () => {
  for (const frame of [
    { event: 'message_start', data: '{"type":"message_stop"}' },
    { event: 'message', data: '{"type":"other"}' },
    { event: 'ping', data: '{"type":"message_stop"}' },
    { event: 'error', data: '{"type":"content_block_start"}' },
    { event: 'message', data: 'invalid' },
    { event: 'error', data: '{"error":{}}' },
    { data: '[]' }, { data: 'null' }, { data: '{}' },
  ]) assert.equal(normalizeDeepSeekFrame(frame), frame);
  const typed = { event: 'message', data: '{"type":"message_start"}', id: 'unchanged' };
  assert.deepEqual(normalizeDeepSeekFrame(typed), { ...typed, event: 'message_start' });
  assert.equal(normalizeDeepSeekFrame({ event: 'ping', data: '{}' }).data, '{"type":"ping"}');
  for (const event of [undefined, 'message', 'error']) {
    const error = { type: 'authentication_error', message: 'unavailable' };
    const frame = normalizeDeepSeekFrame({ event, data: JSON.stringify({ error }) });
    assert.equal(frame.event, 'error');
    assert.deepEqual(JSON.parse(frame.data), { error, type: 'error' });
  }
});

const dsh = process.env.JARVIS_DSH_PACKAGE;
test('installed DeepSeek Messages parser keeps native limits and rejects incomplete, conflicting or failed streams',
  { skip: !dsh }, async t => {
    const host = createRequire(join(dsh, 'package.json'));
    const registration = installDeepSeekStream(dsh);
    if (!registration) return t.skip('This compatibility test targets the affected rc.5 build');
    t.after(() => registration.deregister());
    const { DeepSeekAdapter, resolveAdapterOptions } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-llm-deepseek')));
    const connection = resolveAdapterOptions({});
    const adapter = new DeepSeekAdapter({ options: () => connection, resolveAuth: async () => ({ headers: {} }),
      resolveUserId: () => 'local-test', prepareExtensions: async () => ({ fields: {} }) });
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 8 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收到' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    const wire = (event, data) => 'event: ' + event + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n';
    let payload;
    const request = t.mock.method(globalThis, 'fetch', async () => {
      const bytes = new TextEncoder().encode(payload);
      return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      } }));
    });
    async function receive(text) {
      payload = text;
      const chunks = [];
      for await (const chunk of adapter.generate({ provider: 'deepseek-official', model: 'deepseek-flash',
        maxTokens: 16, reasoningEffort: 'off', messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] }, connection)) {
        chunks.push(chunk);
      }
      return chunks;
    }
    const canonical = events.map(e => wire(e.type, e)).join('');
    const generic = events.map(e => wire('message', e)).join('');
    const expected = await receive(canonical);
    const actual = await receive(wire('ping', {}) + generic);
    assert.deepEqual(actual, expected);
    assert.equal(actual.at(-1).reason.kind, 'stop');
    assert.equal(actual.find(c => c.type === 'usage').usage.totalTokens, 10);
    await assert.rejects(receive(wire('error', { error: { type: 'authentication_error', message: 'login' } })), { code: 'AUTH' });
    await assert.rejects(receive(wire('message', { error: { code: 'quota', message: 'Insufficient Balance' } })), { code: 'QUOTA' });
    await assert.rejects(receive(wire('message_stop', events[0])), { code: 'MALFORMED_RESPONSE' });
    await assert.rejects(receive(wire('message', events[5])), { code: 'MALFORMED_RESPONSE' });
    await assert.rejects(receive(wire('message', events[0])), { code: 'STREAM_CLOSED' });
    const prefix = events.slice(0, -1).map(e => wire('message', e)).join('');
    for (const type of ['ping', 'message', 'message_stop', undefined]) {
      const data = { type: type ?? 'message_stop', error: { type: 'authentication_error', message: 'bad' } };
      const failure = type ? wire(type, data) : 'data: ' + JSON.stringify(data) + '\n\n';
      await assert.rejects(receive(prefix + failure + wire('message', events[5])), { code: 'MALFORMED_RESPONSE' });
    }
    assert.equal(request.mock.callCount(), 11);
  });
