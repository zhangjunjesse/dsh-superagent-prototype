import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JarvisRuntime } from './runtime.mjs';

// Use the real daily runtime and SQLite store with controlled DSH directory and persistence delays.
async function fixture(t) {
  const on = () => () => {};
  const state = { instanceId: 'root', phase: 'running', generation: 1 };
  const hooks = { listDescendants: async () => [], flush: async () => {}, cancellations: [] };
  const ctx = { on, tools: { get: () => undefined },
    sessionPersistence: { flush: () => hooks.flush() },
    sessionController: {
      modelCatalog: async () => ({ groups: [] }),
      resolveAgent: async id => ({ agent: { id, status: 'idle', session: { header: {}, snapshotEvents: () => [] },
        cancel() { hooks.cancellations.push(state.generation); }, whenIdle: async () => {},
        ctx: { on, systemPrompt: { section: on }, tools: { guard: on, schemas: () => [], register: on } } } }),
    } };
  const runtime = new JarvisRuntime(ctx, { dataFile: ':memory:', lifecycleManaged: true, lifecycleDrainTimeoutMs: 40 });
  const release = Promise.withResolvers();
  t.after(async () => {
    release.resolve([]);
    hooks.listDescendants = async () => [];
    hooks.flush = async () => {};
    runtime.config.lifecycleDrainTimeoutMs = 2000;
    await runtime.close();
  });
  runtime.bindLifecycle({ runtimeId: 'owner', state: () => state });
  runtime.nativeServices.set('subagents', { listDescendants: () => hooks.listDescendants() });
  await runtime.ready();
  const resume = () => {
    const generation = state.generation;
    runtime.resumeInstance({ runtimeId: 'owner', generation, isCurrent: () => state.generation === generation });
  };
  resume();
  return { runtime, state, hooks, release, resume };
}

test('a timed-out directory read keeps the old cleanup fenced through retries and cannot cancel a new generation', async t => {
  const { runtime, hooks, state, release, resume } = await fixture(t);
  let scans = 0;
  hooks.listDescendants = async () => ++scans === 1 ? release.promise : [];
  const stopping = runtime.suspendInstance();
  assert.equal(runtime.instanceState().canChat, false);
  await assert.rejects(stopping, /停止等待超时.*子会话目录/);
  const retry = runtime.suspendInstance();
  assert.equal(runtime.suspendInstance(), retry);
  await assert.rejects(retry, /停止等待超时.*子会话目录/);
  assert.equal(scans, 1, 'timed-out retries must not race a previous cleanup');
  assert.throws(resume, /尚未安全停止/);
  await assert.rejects(runtime.clear(), /停止尚未完成/);
  runtime.config.lifecycleDrainTimeoutMs = 2000;
  const recovery = runtime.suspendInstance();
  release.resolve([]);
  await recovery;
  assert.equal(scans, 4, 'only the original cleanup and the live retry inspect the directory and verify the result');
  state.generation++;
  resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.instanceState().canChat, true);
  assert.ok(hooks.cancellations.length > 0 && hooks.cancellations.every(generation => generation === 1));
});

test('a pending write is rechecked on retry and the daily status exposes only manager-authorized recovery', async t => {
  const { runtime, hooks, state, release, resume } = await fixture(t);
  hooks.flush = () => release.promise;
  await assert.rejects(runtime.suspendInstance(), /停止等待超时.*写入会话记录/);
  Object.assign(state, { phase: 'failed', cleanupPending: true });
  assert.equal(runtime.instanceState().canRetryRecovery, undefined);
  assert.match(runtime.instanceState().reason, /重试停止/);
  state.canRetryRecovery = true; state.recoveryId = 'failed-attempt';
  assert.equal(runtime.instanceState().canRetryRecovery, true);
  assert.equal(runtime.instanceState().recoveryId, 'failed-attempt');
  assert.equal(runtime.instanceState().reason, '旧会话清理未完成，请重试恢复');
  runtime.config.lifecycleDrainTimeoutMs = 2000;
  hooks.flush = async () => { throw new Error('storage unavailable'); };
  const retry = runtime.suspendInstance();
  release.resolve();
  await assert.rejects(retry, /尚未安全停止/);
  assert.throws(resume, /尚未安全停止/);
  hooks.flush = async () => {};
  await runtime.suspendInstance();
  Object.assign(state, { generation: 2, phase: 'running', cleanupPending: false, canRetryRecovery: false });
  resume();
  assert.equal(runtime.instanceState().canRetryRecovery, undefined);
  assert.equal(runtime.instanceState().canChat, true);
});
