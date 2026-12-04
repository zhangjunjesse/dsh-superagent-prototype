import test from 'node:test';
import assert from 'node:assert/strict';
import { available, nativeFixture } from './native-host-fixture.mjs';

test('the installed native Worker sends its bound assignment separately from the draft tool arguments', { skip: !available, timeout: 12000 }, async t => {
  const calls = [];
  const f = await nativeFixture(t, { businessTool: async (sessionId, name, args, _signal, assignmentId) => {
    calls.push({ sessionId, name, args, assignmentId });
    return { accepted: true };
  } });
  const name = 'orchestrator_inspect_github_draft', args = { repository: 'example/project' };
  f.setPolicy({ tools: [{ name, description: 'Observe the delegated draft branches', parameters: {
    type: 'object', properties: { repository: { type: 'string' } }, required: ['repository'], additionalProperties: false,
  } }] });
  await f.ensure();
  assert.equal((await f.execute(name, args)).isError, false);
  assert.deepEqual(calls, [{ sessionId: f.policy().sessionId, name, args, assignmentId: 'assignment-one' }]);
});
