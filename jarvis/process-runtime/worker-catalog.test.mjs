import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { SkillRegistry } from '@deepseek-ai/dsh-skill';
import { SystemControl } from './control.mjs';
import { workerCatalog } from './worker-catalog.mjs';

test('catalog inspects the execution preset and scoped skills without publishing a Session', async () => {
  let published = false, mounted, requested;
  const ctx = {
    agentPresets: { defaultId: 'default', async mount(_scope, preset) { mounted = preset; } },
    agents: { async create(options) {
      assert.equal(options.meta.cwd, '/existing-host-workspace');
      const scope = { tools: { get: name => ['read', 'write', 'run_model_verification'].includes(name) ? {} : undefined },
        skills: { async snapshot(input) { requested = input; return { complete: true, skills: [
          { name:'visible', description:'usable', source:'local', invocation:{modelInvocable:true}, content:'never expose body in catalog' },
          { name:'manual', description:'manual only', source:'local', invocation:{modelInvocable:false} },
        ] }; } } };
      await options.setup(scope, {});
      published = true;
    } },
  };
  const result = await workerCatalog(ctx, '/worker-workspace', '/existing-host-workspace', 'jarvis');
  assert.equal(published, false); assert.equal(mounted, 'jarvis'); assert.equal(requested.cwd, '/worker-workspace');
  assert.deepEqual(result.tools.filter(tool => tool.available).map(tool => tool.name), ['read', 'write']);
  assert.deepEqual(result.skills, [{name:'visible',description:'usable',source:'local'}]);
  assert.equal(result.complete, true);
  const enabled = await workerCatalog(ctx, '/worker-workspace', '/existing-host-workspace', 'jarvis', true);
  assert.deepEqual(enabled.tools.filter(tool => tool.available).map(tool => tool.name), ['read', 'write', 'run_model_verification']);
});

test('catalog preserves discovery failures instead of reporting an empty successful catalog', async () => {
  const ctx = { agents: { async create() { throw new Error('preset unavailable'); } } };
  await assert.rejects(workerCatalog(ctx, '/workspace'), /preset unavailable/);
});

function controlFor(t, capabilityCatalog, ctx = {}, managerOptions) {
  const rootDir = mkdtempSync(join(tmpdir(), 'catalog-'));
  const control = new SystemControl(ctx, { rootDir, capabilityCatalog, managerOptions });
  t.after(async () => {
    try { await control.close(); }
    finally { rmSync(rootDir, { recursive: true, force: true }); }
  });
  return control;
}

test('aborting a queued save skips its agent immediately and leaves later inspections behind the current owner', async t => {
  const host = new Context(), gate = Promise.withResolvers(), opened = [];
  new SkillRegistry(host);
  t.after(() => host.fiber.dispose());
  const agents = { async create({ meta, setup }) {
    opened.push(meta.cwd);
    if (meta.cwd === 'first') await gate.promise;
    await setup({ skills: host.skills, tools: { get: () => true } }, {});
  } };
  // Existing host adapters accept just the directory.
  const control = controlFor(t, directory => workerCatalog({ agents }, directory));
  const first = control.catalog('first', true);
  const abort = new AbortController();
  const waiting = control.checkExecution({ workspace: 'cancelled', workerTools: [] }, 'save', abort.signal)
    .then(() => 'accepted', error => error.name);
  await new Promise(setImmediate);
  const last = control.catalog('last', true);
  abort.abort();
  const result = await Promise.race([waiting, new Promise(resolve => setImmediate(() => resolve('still waiting')))]);
  const beforeRelease = [...opened];
  gate.resolve();
  assert.equal((await first).complete, true);
  assert.equal((await last).complete, true);
  assert.equal(result, 'AbortError');
  assert.deepEqual(beforeRelease, ['first']);
  assert.deepEqual(opened, ['first', 'last']);
});

test('the caller can cancel before agent creation or during a snapshot without a retry', async () => {
  const abort = new AbortController(), started = Promise.withResolvers();
  let opened = 0, reads = 0;
  const agents = { async create({ setup }) {
    opened++;
    await setup({ skills: { async snapshot({ signal }) {
      reads++;
      started.resolve(signal);
      await new Promise(setImmediate);
      signal.throwIfAborted();
      return { skills: [], complete: true };
    } }, tools: { get: () => true } }, {});
  } };
  const inspect = signal => workerCatalog({ agents }, 'dir', 'dir', undefined, false, signal);
  await assert.rejects(inspect(AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(opened, 0);
  const current = inspect(abort.signal);
  const snapshotSignal = await started.promise;
  abort.abort();
  await assert.rejects(current, error => error.name === 'AbortError' && error.catalog?.aborted && !error.catalog.timedOut);
  assert.equal(snapshotSignal.aborted, true);
  assert.equal(reads, 1);
  assert.equal((await inspect()).complete, true);
});

test('startup needs a verifiably complete skill catalog even when no skills are selected', async t => {
  const node = { workspace: 'dir', workerTools: [], workerSkills: [] };
  let skills, custom;
  const agents = { create: ({ setup }) => setup({ skills, tools: { get: () => true } }, {}) };
  const control = controlFor(t, directory => custom ?? workerCatalog({ agents }, directory));
  const validate = () => control.validateExecution(node);
  await assert.rejects(validate(), /无法确认技能目录是否完整/);
  for (const complete of [undefined, null, 'true', 1]) {
    skills = { snapshot: () => ({ skills: [], complete }) };
    await assert.rejects(validate(), /无法确认技能目录是否完整/);
    custom = { tools: [], skills: [], complete };
    await assert.rejects(validate(), /无法确认技能目录是否完整/);
    custom = undefined;
  }
  skills = { snapshot: () => ({ skills: [], complete: false }) };
  await assert.rejects(validate(), { code: 'INCOMPLETE_SKILL_CATALOG' });
  skills = { snapshot: () => ({ skills: [], complete: true }) };
  assert.equal((await validate()).complete, true);
});

test('managed startup rejects a missing registry before registering organization skills', async t => {
  const ctx = {
    agents: { create: ({ setup }) => setup({ get: () => undefined }, {}) },
    agentPresets: { async mount() {} },
  };
  const control = controlFor(t, () => assert.fail('unexpected fallback'), ctx, { preset: 'fixture' });
  await assert.rejects(control.checkExecution({ workspace: 'dir', workerTools: [] }, 'recovery'),
    error => error.code === 'UNVERIFIABLE_SKILL_CATALOG' && error.catalog.attempts === 0);
});
