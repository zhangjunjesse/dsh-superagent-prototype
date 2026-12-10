import test from 'node:test';
import assert from 'node:assert/strict';
import { available, nativeFixture } from './native-host-fixture.mjs';

const name = 'research_propose_candidate';
const definition = { name, description: 'Draft a candidate from authorized inputs', parameters: {
  type: 'object', properties: {}, additionalProperties: false,
} };

test('native Worker proposal RPC survives six 15-second trial budgets plus cleanup', { skip: !available, timeout: 12000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await nativeFixture(t, { allowedTools: ['read', 'write'], local: [], businessTool: async (_id, tool, _args, signal, assignment, nativeFiles) => {
    assert.equal(tool, name); assert.equal(assignment, 'assignment-one'); assert.equal(nativeFiles, true);
    entered.resolve();
    await release.promise;
    signal.throwIfAborted();
    return { status: 'unavailable', reason: 'Original tests already pass' };
  } });
  f.setPolicy({ tools: [definition] }); await f.ensure();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const running = f.execute(name);
    await entered.promise;
    t.mock.timers.tick(6 * 15000 + 5000);
    release.resolve();
    const result = await running;
    assert.equal(result.isError, false);
    assert.equal(result.value.reason, 'Original tests already pass');
  } finally { release.resolve(); t.mock.timers.reset(); }
});

test('native Worker without an installed write tool cannot see or execute research proposals', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { allowedTools: ['read', 'write'], inherited: ['read'], local: [],
    businessTool: async () => assert.fail('No draft may execute') });
  f.setPolicy({ tools: [definition] }); await f.ensure();
  for (const signal of [undefined, new AbortController().signal]) {
    const prompt = await f.assemble(undefined, signal);
    assert.equal(prompt.tools.some(tool => tool.name === name), false);
  }
  assert.equal((await f.execute(name)).isError, true);
});

test('an active Worker loses its draft trial permission immediately when the real inherited write provider is removed', { skip: !available, timeout: 12000 }, async t => {
  let revoke;
  const observations = [];
  const f = await nativeFixture(t, { allowedTools: ['read', 'write'], inherited: ['read'], local: [],
    nativeTools: (_scope, preset, { toolsModule }) => {
      revoke = preset.tools.register(toolsModule.defineTool({ name: 'write', description: 'Worker write', parameters: {},
        output: { schema: { type: 'object', additionalProperties: true }, render: () => [] }, execute: async () => ({}) }));
    },
    businessTool: async (session, _name, _args, signal, assignment) => {
      await f.transport.sessions.assertResearchDraftAccess(session, assignment, signal);
      observations.push('first trial');
      revoke();
      await assert.rejects(f.transport.sessions.assertResearchDraftAccess(session, assignment, signal), /file access/);
      observations.push('next trial refused');
      return {};
    } });
  f.setPolicy({ tools: [definition] }); await f.ensure();
  const result = await f.execute(name);
  assert.equal(result.isError, true);
  assert.deepEqual(observations, ['first trial', 'next trial refused']);
});
