import test from 'node:test';
import assert from 'node:assert/strict';
import { workerHelpNativeRequestId } from '../../src/core/worker-help.ts';
import { key } from '../../src/core/ids.ts';
import { available, nativeFixture } from './native-host-fixture.mjs';

test('a fileless Worker can request help, with the native assignment and no file attestation', { skip: !available, timeout: 12000 }, async t => {
  const observed = [];
  const f = await nativeFixture(t, { allowedTools: [], local: [], inherited: [],
    businessTool: async (session, name, args, _signal, assignmentId, fileAccess) => {
      observed.push({ session, name, args, assignmentId, fileAccess });
      return { reported: true };
    } });
  const name = 'orchestrator_report', args = { state: 'progress', summary: 'Blocked check', help: { missing: 'base version' } };
  const definition = { name, description: 'Report a missing dependency', parameters: {
    type: 'object', properties: { state: { type: 'string' }, summary: { type: 'string' }, help: { type: 'object',
      properties: { missing: { type: 'string' } }, required: ['missing'], additionalProperties: false } },
    required: ['state', 'summary'], additionalProperties: false,
  } };
  f.setPolicy({ tools: [definition] });
  await f.ensure();
  assert.equal((await f.execute(name, args)).isError, false);
  assert.deepEqual(observed, [{ session: f.policy().sessionId, name, args, assignmentId: 'assignment-one', fileAccess: false }]);
  f.setPolicy({ tools: [] });
  assert.equal((await f.execute(name, args)).isError, true);
  f.setPolicy({ tools: [definition], assignmentId: 'next-assignment' });
  assert.equal((await f.execute(name, args)).isError, true);
  assert.equal(observed.length, 1);
});

test('an unread answer survives removal of the old native offer across assignment replacement', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { allowedTools: [], local: [], inherited: [] });
  await f.ensure();
  const sessionId = f.policy().sessionId, entered = Promise.withResolvers();
  f.setResponder(async function* (request) {
    entered.resolve();
    if (!request.signal.aborted) await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    yield { type: 'finish', reason: { kind: 'aborted' } };
  });
  await f.transport.sessions.deliver({ sessionId, requestId: 'working', text: 'Independent work', mode: 'queue' });
  await entered.promise;
  const nativeId = () => key(workerHelpNativeRequestId(f.policy().assignmentId, ['input-one', 'input-two']));
  const answer = { sessionId, requestId: nativeId(), text: 'Worker help response', mode: 'steer' };
  await f.transport.sessions.deliver(answer);
  const history = () => f.transport.executor.events(sessionId).then(events => events
    .filter(event => event.type === 'user/message').map(event => event.data.id));
  const old = f.coreModule.messageId(answer.requestId);
  assert.equal(f.host.journal.deliveries(sessionId).at(-1).state, 'acknowledged');
  assert.equal(await f.transport.sessions.holds(sessionId, answer.requestId), true);
  assert.ok(!(await history()).includes(old));
  await f.transport.executor.cancel(sessionId, true);
  await f.transport.executor.whenIdle(sessionId);
  f.setPolicy({ assignmentId: 'assignment-two' });
  await f.transport.executor.removePending(sessionId, [old]);
  assert.equal(await f.transport.sessions.holds(sessionId, answer.requestId), false);
  f.setResponder(undefined);
  const replacement = { ...answer, requestId: nativeId() };
  assert.notEqual(replacement.requestId, answer.requestId);
  let accepted = 0;
  for (let i = 0; i < 2; i++) await f.transport.sessions.deliver(replacement, { accepted: () => { accepted++; } });
  await f.transport.executor.whenIdle(sessionId);
  assert.equal(accepted, 1);
  const messages = await history();
  assert.ok(!messages.includes(old));
  assert.equal(messages.filter(id => id === f.coreModule.messageId(replacement.requestId)).length, 1);
});
