import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../lib/process-runtime.js';
import { cachedManagementSnapshot, isDormant } from './dsh/original-management.mjs';
import { ProcessManager } from './process-runtime/manager.mjs';
import { controlledNativeFactory } from './process-runtime/controlled-native-fixture.mjs';

async function fixture(t) {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'sj-dormant-')));
  const id = 'quality', stateDir = join(rootDir, 'state'), workspace = join(rootDir, 'work');
  const manager = new ProcessManager({}, { rootDir, instances: [{ instanceId: id, stateDir, workspace,
    model: { provider: 'controlled', model: 'local' }, workerTools: ['read'] }] },
  { nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model request')).factory });
  t.after(async () => {
    try { await manager.close(); } finally { rmSync(rootDir, { force: true, recursive: true }); }
  });
  const item = manager.instance(id);
  const read = (path, extra) => manager.management(id, { method: 'GET', path, ...extra });
  // Populate all original migration, settings, prompt, owner and gateway records
  // using an actual offline process, then retire it before measuring.
  const settings = await read('settings'), prompts = await read('prompts');
  assert.equal(settings.status, 200);
  assert.equal(prompts.status, 200);
  await manager.stop(id);
  const file = join(stateDir, 'orchestrator.sqlite');
  const opens = [];
  manager.observeProcesses((_instance, _child, role) => opens.push(role));
  const inspect = (path, options) => cachedManagementSnapshot(manager, item, { method: 'GET', path }, options);
  return { id, item, manager, file, stateDir, settings, prompts, read, inspect, opens };
}

test('stopped department reads match the original settings and prompt API without opening a management process', async t => {
  const { id, manager, item, stateDir, file, settings, prompts, read, opens } = await fixture(t);
  assert.equal(isDormant(manager, item), true);
  assert.ok(manager.inspectStopped(item));
  const before = readdirSync(stateDir), original = readFileSync(file);
  // The manager is separately owned. Exercise its actual queue with the same
  // single hook that the integration owner installs before managementOwner().
  const delegate = manager.manageStopped.bind(manager);
  manager.manageStopped = async (target, request, options) =>
    await cachedManagementSnapshot(manager, target, request, options) ?? delegate(target, request, options);
  assert.deepEqual(await read('settings'), settings);
  const promptReply = await read('prompts');
  assert.equal(promptReply.status, 200);
  assert.deepEqual(promptReply, prompts);
  promptReply.body.current.config.scope = 'must not leak to the next caller';
  assert.deepEqual(await read('prompts'), prompts);
  assert.deepEqual((await read('tickets')).body, { total: 0, next_offset: null, items: [] });
  assert.equal((await read('tickets/no-such-ticket')).status, 404);
  const versioned = await manager.management(id, { method: 'GET', path: 'settings', revisionScope: 'settings' },
    { inspection: false, purpose: 'settings-with-revision' });
  assert.ok(versioned.body.revision > 0);
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readdirSync(stateDir), before);
  assert.deepEqual(opens, []);
});

test('committed WAL edits retire cached replies and terminal tickets remain browsable without waking the department', async t => {
  const { inspect, opens, file, prompts } = await fixture(t);
  const store = new Store(file);
  try {
    assert.equal((await inspect('settings')).status, 200);
    const current = store.settings(), maxWorkers = current.executor.maxWorkers === 4 ? 3 : 4;
    store.saveSettings({ ...current, executor: { ...current.executor, maxWorkers } });
    assert.equal((await inspect('settings')).body.blocks.executor.value.maxWorkers, maxWorkers);
    const oldest = prompts.body.current;
    const before = await inspect('prompts');
    const next = { ...oldest, revision: oldest.revision + 1, previousRevision: oldest.revision, source: 'panel',
      config: { ...oldest.config, scope: '保留原有资料' } };
    store.atomic(() => {
      store.set('prompt-version:' + oldest.revision, oldest);
      store.set('prompt-version:' + next.revision, next);
      store.set('prompt-revision', next.revision);
    });
    assert.equal(before.body.current.revision, oldest.revision);
    assert.deepEqual((await inspect('prompts')).body.current, next);
    assert.deepEqual((await inspect('prompts?revision=' + oldest.revision)).body.current, oldest);
    const ticket = { id: 'saved', title: '核实说明', ended: { at: '2026-12-28T08:00:00Z' }, updatedAt: '2026-12-28T08:00:00Z',
      decisionId: 'choice', mandate: { actor: { source: 'jarvis', id: 'local-user' }, basis: { via: 'listed' } },
      inputs: [], undelivered: [], channels: [], assignments: [] };
    store.tickets.save(ticket);
    const page = await inspect('tickets?state=ended&limit=1');
    assert.equal(page.body.total, 1);
    assert.equal(page.body.items[0].title, ticket.title);
    assert.equal((await inspect('tickets/saved')).body.mandate.actor.id, 'local-user');
    assert.deepEqual(opens, []);
    store.tickets.save({ ...ticket, ended: undefined });
    assert.equal(await inspect('prompts'), undefined);
    assert.equal(await inspect('tickets'), undefined);
  } finally { store.close(); }
});

test('owner-only actions, stale identities and unfinished delegations cannot take the idle read path', async t => {
  const { inspect, item, manager, stateDir, opens, file } = await fixture(t);
  for (const request of [
    { method: 'POST', path: 'prompts' }, { method: 'PUT', path: 'settings/executor' },
    { method: 'GET', path: 'github/connection' }, { method: 'GET', path: 'copy-source' },
    { method: 'GET', path: 'settings', inspection: false }, { method: 'GET', path: 'tickets', body: {} },
  ]) assert.equal(await cachedManagementSnapshot(manager, item, request), undefined);
  assert.equal(await inspect('settings', { inspection: false, purpose: 'validation' }), undefined);
  await assert.rejects(inspect('prompts', { guard() { throw Error('stale configuration'); } }), /stale/);
  await assert.rejects(inspect('tickets', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal((await inspect('prompts')).status, 200);
  item.cleanupPending = true;
  assert.equal(await inspect('prompts'), undefined);
  item.cleanupPending = false;
  const db = new DatabaseSync(file);
  try {
    db.prepare('INSERT INTO kv(key,value) VALUES (?,?)').run('process-delegation:in:test', JSON.stringify({ phase: 'preparing' }));
    assert.equal(await inspect('prompts'), undefined);
    db.prepare('DELETE FROM kv WHERE key=?').run('process-delegation:in:test');
  } finally { db.close(); }
  const owner = join(stateDir, 'process-instance.json');
  const original = readFileSync(owner);
  try {
    writeFileSync(owner, JSON.stringify({ ...JSON.parse(original), instanceId: 'unrelated' }));
    assert.equal(await inspect('tickets'), undefined);
  } finally { writeFileSync(owner, original); }
  assert.deepEqual(opens, []);
});
