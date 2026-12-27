import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ProcessManager } from './manager.mjs';

const artifacts = resolve('.artifacts/process-runtime/unit');
mkdirSync(artifacts, { recursive: true });
function config() {
  const rootDir = mkdtempSync(join(artifacts, 'manager-'));
  return { rootDir, instances: ['alpha', 'beta'].map(instanceId => ({ instanceId,
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'),
    model: { provider: 'controlled', model: 'controlled' }, workerTools: ['read'] })) };
}
const entry = fileURLToPath(new URL('./manager-fixture-child.mjs', import.meta.url));
const idleBridge = () => ({ run: async () => ({ text: 'OK', status: 'complete' }), cancel: async () => {}, close: async () => {},
  setCapabilityHold() {}, capabilityActivity: () => ({ busy: false, work: [], fingerprint: 'idle' }), cancelCapabilityWork: async () => {} });
async function until(check) {
  for (let i = 0; i < 150; i++) { if (check()) return; await delay(10); }
  assert.fail('Lifecycle did not settle');
}

test('two processes share the host, retain isolated state and restart independently', { timeout: 10000 }, async () => {
  const options = config(); process.env.SUPERJARVIS_TEST_SECRET = 'controlled-placeholder';
  const manager = new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try {
    await manager.start('alpha'); await manager.start('beta');
    const first = manager.status();
    assert.equal(first.hostPid, process.pid);
    assert.notEqual(first.instances[0].pid, first.instances[1].pid);
    assert.notEqual(first.instances[0].pid, process.pid);
    await Promise.all([manager.chat('alpha', { id: 'a', text: 'ALPHA' }), manager.chat('beta', { id: 'b', text: 'BETA' })]);
    const state = await manager.state('alpha');
    assert.equal(state.secretInherited, false);
    assert.deepEqual(state.home, Object.fromEntries(['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']
      .map(name => [name, process.env[name]]).filter(([, value]) => value !== undefined)));
    await manager.restart('alpha');
    const second = manager.status();
    assert.notEqual(second.instances[0].pid, first.instances[0].pid);
    assert.equal(second.instances[1].pid, first.instances[1].pid);
    assert.equal((await manager.state('alpha')).value.text, 'ALPHA');
    assert.equal((await manager.state('beta')).value.text, 'BETA');
    const recorded = JSON.parse(readFileSync(join(options.rootDir, 'processes.json'), 'utf8'));
    assert.deepEqual(recorded.instances, second.instances);
  } finally { delete process.env.SUPERJARVIS_TEST_SECRET; await manager.close(); }
});

test('absent external material adapter issues an explicit empty contract only when no prerequisite was declared', { timeout: 10000 }, async () => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try {
    await manager.start('alpha');
    const peer = manager.instance('alpha').peer;
    const empty = await peer.call('taskMaterials', { targetInstanceIds: ['beta'] });
    assert.deepEqual(empty, { requirements: [], facts: [] });
    const requirement = { id: 'repo-head', kind: 'repository', resource: 'github/repository', operation: 'verify',
      repository: 'demo/app', headSha: '2222222222222222222222222222222222222222', description: 'Exact source revision', required: true };
    const unresolved = await peer.call('taskMaterials', { targetInstanceIds: ['beta'], declaredRequirements: [requirement] });
    assert.deepEqual(unresolved, { requirements: [requirement], facts: [] });
  } finally { await manager.close(); }
});

test('crash fails the pending request, closes its bridge, and leaves the other instance usable', { timeout: 10000 }, async () => {
  const closed = [];
  const manager = new ProcessManager({}, config(), { entry, nativeFactory: () => null, bridgeFactory: item => ({ ...idleBridge(), close: async () => { closed.push(item.instanceId); } }) });
  try {
    await manager.start('alpha'); await manager.start('beta');
    await assert.rejects(manager.chat('alpha', { text: 'crash' }), /disconnected|exited|not connected/);
    await until(() => manager.status().instances[0].phase === 'failed' && manager.status().instances[0].pid === null);
    assert.ok(closed.includes('alpha'));
    assert.equal((await manager.chat('beta', { text: 'still running' })).text, 'still running');
    await manager.restart('alpha');
    assert.equal(manager.status().instances[0].phase, 'running');
  } finally { await manager.close(); }
});

test('restart cancels only the old generation and does not reuse its pending request', { timeout: 10000 }, async () => {
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const manager = new ProcessManager({}, config(), { entry, nativeFactory: () => null, bridgeFactory: () => {
    let finish;
    return { run: () => new Promise(resolve => { finish = resolve; started(); }), cancel: async () => {},
      close: async () => { finish?.({ text: '', status: 'cancelled' }); } };
  } });
  try {
    await manager.start('alpha');
    const held = manager.chat('alpha', { id: 'held-request', text: 'hold' }).catch(error => ({ error: error.message }));
    await startedPromise;
    await manager.restart('alpha');
    const result = await held;
    assert.ok(result.status === 'cancelled' || result.error);
    assert.equal((await manager.state('alpha')).value, null);
  } finally { await manager.close(); }
});

test('configuration rejects overlapping directories, credentials, unsupported tools, and a second manager', { timeout: 5000 }, async () => {
  let options = config(); options.instances[1].workspace = options.instances[0].workspace;
  assert.throws(() => new ProcessManager({}, options), /share or nest/);
  options = config(); options.instances[0].model.apiKey = 'test';
  assert.throws(() => new ProcessManager({}, options), /credentials belong to DSH/);
  options = config(); options.instances[0].workerTools = ['unregistered_tool'];
  assert.throws(() => new ProcessManager({}, options), /Unsupported Worker/);
  options = config(); options.instances[0].workspace = resolve(options.rootDir, '..', 'outside');
  assert.throws(() => new ProcessManager({}, options), /within runtime root/);
  options = config(); const manager = new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try { assert.throws(() => new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry }), /already being held/); }
  finally { await manager.close(); }
  const reopened = new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry }); await reopened.close();
});

test('failed DSH cleanup retains ownership and prevents starting another process generation', { timeout: 8000 }, async () => {
  let cleanupBlocked = true;
  const manager = new ProcessManager({}, config(), { entry, nativeFactory: () => null, bridgeFactory: () => ({ ...idleBridge(), close: async () => {
    if (cleanupBlocked) throw new Error('DSH still draining');
  } }) });
  try {
    await manager.start('alpha'); await assert.rejects(manager.stop('alpha'), /DSH still draining/);
    const stopped = manager.status().instances[0];
    assert.equal(stopped.pid, null); assert.equal(stopped.cleanupPending, true); assert.equal(stopped.phase, 'failed');
    await assert.rejects(manager.start('alpha'), /still draining/);
    assert.equal(manager.status().instances[0].generation, stopped.generation);
    cleanupBlocked = false; await manager.start('alpha');
    assert.equal(manager.status().instances[0].phase, 'running');
  } finally { cleanupBlocked = false; await manager.close(); }
});

test('failed executable spawn settles without waiting for an exit that cannot happen', { timeout: 8000 }, async () => {
  const options = config();
  const manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  // Missing workspaces are now caught before fork. Use a missing executable for a real spawn ENOENT.
  const executable = process.execPath;
  try {
    process.execPath = join(options.rootDir, 'missing-node');
    await assert.rejects(manager.start('alpha'), /connected|delivery|IPC|exited/);
    assert.equal(manager.status().instances[0].phase, 'failed');
    assert.equal(manager.status().instances[0].pid, null);
  } finally { process.execPath = executable; await manager.close(); }
});

test('a removed workspace fails before spawn without recreating or replacing the assigned directory', { timeout: 8000 }, async () => {
  const options = config();
  const manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  const { rmdirSync, unlinkSync } = await import('node:fs');
  const { workspace } = options.instances[0];
  try {
    unlinkSync(join(workspace, '.jarvis-workspace-root'));
    rmdirSync(workspace);
    await assert.rejects(manager.start('alpha'), { code: 'ENOENT' });
    assert.equal(manager.status().instances[0].phase, 'failed');
    assert.equal(manager.status().instances[0].pid, null);
    assert.equal(existsSync(workspace), false);
  } finally { await manager.close(); }
});

test('management uses the active owner or a locked temporary stopped owner without starting business work', { timeout: 10000 }, async () => {
  const options = config(), calls = [];
  const manager = new ProcessManager({}, options, { entry, nativeFactory: () => null,
    bridgeFactory: () => ({ ...idleBridge(), run: async value => { calls.push(value); throw new Error('Unexpected model request'); } }) });
  try {
    const offline = await manager.management('alpha', { method: 'PUT', path: 'prompts', body: { text: 'Exact offline draft', revision: 1 } });
    assert.equal(offline.managementOnly, true); assert.notEqual(offline.managementPid, process.pid);
    assert.equal(manager.status().instances[0].phase, 'stopped'); assert.equal(manager.status().instances[0].pid, null);
    assert.equal(manager.status().instances[0].generation, 0);
    assert.equal(manager.status().instances[0].managementPid, offline.managementPid);
    const parallel = await Promise.all(Array.from({ length: 5 }, () => manager.management('alpha', { method: 'GET', path: 'prompts' })));
    assert.ok(parallel.every(value => value.managementPid === offline.managementPid));
    await assert.rejects(manager.management('alpha', { method: 'GET', path: 'forbidden-run' }), /Management-only/);
    await manager.start('alpha'); const activePid = manager.status().instances[0].pid;
    const active = await manager.management('alpha', { method: 'GET', path: 'prompts' });
    assert.equal(active.managementPid, activePid); assert.equal(active.managementOnly, false); assert.equal(active.value.text, 'Exact offline draft');
    await manager.stop('alpha');
    const stopped = await manager.management('alpha', { method: 'GET', path: 'prompts' });
    assert.equal(stopped.managementOnly, true); assert.equal(stopped.value.revision, 1);
    assert.equal(manager.status().instances[0].phase, 'stopped'); assert.deepEqual(calls, []);
  } finally { await manager.close(); }
});

test('start drains already accepted management requests and closes the cached writer before the business child', { timeout: 10000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    const initial = await manager.management('alpha', { method: 'GET', path: 'prompts' });
    const pending = manager.management('alpha', { method: 'GET', path: 'wait' });
    const starting = manager.start('alpha');
    const next = manager.management('alpha', { method: 'GET', path: 'prompts' });
    assert.equal((await pending).managementPid, initial.managementPid);
    await starting;
    const after = await next;
    assert.equal(after.managementOnly, false); assert.notEqual(after.managementPid, initial.managementPid);
    assert.equal(manager.status().instances[0].managementPid, undefined);
    const events = readFileSync(join(options.instances[0].stateDir, 'lifecycle.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.findIndex(event => event.event === 'management-close') < events.findIndex(event => event.event === 'start'));
  } finally { await manager.close(); }
});

test('configuration barrier drains accepted requests, closes cached Store owners and rejects new management until commit', { timeout: 10000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.management('alpha', { method: 'GET', path: 'prompts' });
    const pending = manager.management('alpha', { method: 'GET', path: 'wait' });
    const next = structuredClone(options.instances); next[0].brainName = 'Updated brain';
    let committed = false;
    const changing = manager.reconfigureManaged(next, { persist: () => {
      assert.equal(manager.status().instances[0].managementPid, undefined); committed = true;
    } });
    await assert.rejects(manager.management('alpha', { method: 'GET', path: 'prompts' }), /configuration is changing/);
    assert.throws(() => manager.start('alpha'), /configuration is changing/);
    await pending; await changing; assert.equal(committed, true);
    assert.equal(manager.status().instances[0].phase, 'stopped');
    const renewed = await manager.management('alpha', { method: 'GET', path: 'prompts' }); assert.equal(renewed.managementOnly, true);
  } finally { await manager.close(); }
});

test('online child additions roll back on commit failure and cannot alter existing grants or running configuration', { timeout: 10000 }, async () => {
  const options = config(), [alpha, beta] = options.instances;
  alpha.children = ['beta']; beta.parents = ['alpha'];
  const manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  const child = { ...beta, instanceId: 'aardvark', stateDir: join(options.rootDir, 'new-state'), workspace: join(options.rootDir, 'new-work') };
  const next = [{ ...alpha, children: ['aardvark', 'beta'] }, beta, child];
  try {
    await manager.start('alpha');
    const before = manager.status(), recorded = () => JSON.parse(readFileSync(join(options.rootDir, 'processes.json'), 'utf8')).instances;
    const catalog = () => manager.delegationCatalog(manager.instance('alpha'), before.instances[0].generation);
    await assert.rejects(manager.reconfigureManaged(next, { persist() { throw new Error('disk full'); } }), /disk full/);
    assert.deepEqual(manager.status(), before); assert.deepEqual(recorded(), before.instances);
    assert.deepEqual((await catalog()).targets.map(target => target.instanceId), ['beta']);
    for (const mixed of [
      [{ ...next[0], brainName: 'changed' }, beta, child],
      [next[0], { ...beta, workerTools: [] }, child],
      [{ ...alpha, children: ['aardvark'] }, beta, child],
    ]) await assert.rejects(manager.reconfigureManaged(mixed), /must be stopped/);
    assert.deepEqual(manager.status(), before);
    const management = await manager.management('beta', { method: 'GET', path: 'prompts' });
    await manager.reconfigureManaged(next);
    assert.deepEqual((await catalog()).targets.map(target => target.instanceId), ['aardvark', 'beta']);
    assert.equal(manager.status().instances[1].managementPid, management.managementPid);
    assert.deepEqual(manager.status().instances[0], before.instances[0]);
  } finally { await manager.close(); }
});

test('original account restart requests create a durable intent and replace only the active organization owner', { timeout: 10000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.start('alpha'); await manager.start('beta');
    const before = manager.status().instances;
    assert.equal((await manager.management('alpha', { method: 'POST', path: 'restart' })).requested, true);
    await until(() => manager.status().instances[0].phase === 'running' && manager.status().instances[0].pid !== before[0].pid);
    assert.equal(manager.status().instances[1].pid, before[1].pid);
    const intent = JSON.parse(readFileSync(join(options.instances[0].stateDir, 'restart-intent.json'), 'utf8'));
    assert.equal(intent.phase, 'complete'); assert.equal(intent.instanceId, 'alpha'); assert.equal(intent.desiredRunning, true);
    await manager.stop('alpha');
    assert.deepEqual(await manager.management('alpha', { method: 'POST', path: 'restart' }), { running: false, effect: 'next-start' });
    assert.equal(manager.status().instances[0].phase, 'stopped');
  } finally { await manager.close(); }
});

test('capability impact compares the full derived delegation catalog without restarting unrelated organizations', { timeout: 5000 }, async () => {
  const options = config(); options.instances[0].children = ['beta']; options.instances[1].parents = ['alpha'];
  options.instances[0].workerTools = ['read', 'write'];
  const manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    assert.deepEqual(manager.affectedInstances(options.instances), []);
    const selectedSkill = structuredClone(options.instances); selectedSkill[1].workerSkills = ['fixture-skill'];
    assert.deepEqual(manager.affectedInstances(selectedSkill), ['beta']);
    const sharedTool = structuredClone(options.instances); sharedTool[1].workerTools.push('write');
    // A never-started child can initialize its catalog without restarting the parent.
    assert.deepEqual(manager.affectedInstances(sharedTool), ['beta']);
    await manager.start('beta');
    assert.deepEqual(manager.affectedInstances(sharedTool), ['alpha', 'beta']);
    const unrelatedTool = structuredClone(options.instances); unrelatedTool[1].workerTools.push('glob');
    assert.deepEqual(manager.affectedInstances(unrelatedTool), ['beta']);
    const revokedParentTool = structuredClone(options.instances); revokedParentTool[0].workerTools = ['write'];
    assert.deepEqual(manager.affectedInstances(revokedParentTool), ['alpha', 'beta']);
  } finally { await manager.close(); }
});

test('waiting permits foreground chat and fences manual restart; freezing gates new chat and unrelated organizations stay available', { timeout: 10000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.start('alpha'); await manager.start('beta'); const before = manager.status().instances;
    const activity = await manager.holdCapabilities(['alpha'], 'capability-one'); assert.equal(activity.busy, false);
    assert.equal(manager.status().instances[0].phase, 'running');
    assert.equal((await manager.chat('alpha', { id: 'new', text: 'Available while waiting' })).text, 'Available while waiting');
    assert.equal(await manager.freezeIdleCapabilities(['alpha'], 'capability-one'), true);
    await assert.rejects(manager.chat('alpha', { id: 'frozen', text: 'Wait during commit' }), error => error.status === 409);
    await manager.unfreezeCapabilityWork(['alpha'], 'capability-one');
    assert.throws(() => manager.restart('alpha'), /held/);
    assert.throws(() => manager.start('alpha'), /held/);
    assert.throws(() => manager.stop('alpha'), /held/);
    assert.equal((await manager.chat('beta', { text: 'Unrelated still works' })).text, 'Unrelated still works');
    await manager.restart('alpha', { capabilityOperationId: 'capability-one' });
    assert.notEqual(manager.status().instances[0].pid, before[0].pid);
    assert.equal(manager.status().instances[1].pid, before[1].pid);
    assert.equal((await manager.state('alpha')).capabilityHold.operationId, 'capability-one');
    const target = structuredClone(options.instances); target[0].workerTools = ['read', 'write'];
    assert.throws(() => manager.reconfigure(target), /must be stopped/);
    await manager.stop('alpha', { capabilityOperationId: 'capability-one' }); manager.reconfigure(target);
    await manager.start('alpha', { capabilityOperationId: 'capability-one' });
    assert.equal((await manager.state('alpha')).capabilityHold.operationId, 'capability-one');
    await manager.releaseCapabilities(['alpha'], 'capability-one');
    assert.equal(manager.status().instances[0].capabilityHold, undefined);
    assert.equal((await manager.chat('alpha', { text: 'Now current' })).text, 'Now current');
  } finally { await manager.close(); }
});

test('initial durable holds are present before process initialization and do not claim activity while idle', { timeout: 8000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge,
    initialCapabilityHolds: [{ instanceId: 'alpha', operationId: 'recovered-capability' }] });
  try {
    await manager.initialization;
    assert.equal(manager.status().instances[0].capabilityHold.operationId, 'recovered-capability');
    await manager.start('alpha', { capabilityOperationId: 'recovered-capability' });
    assert.equal((await manager.state('alpha')).capabilityHold.operationId, 'recovered-capability');
    assert.equal((await manager.capabilityActivity(['alpha'])).busy, false);
  } finally { await manager.close(); }
});

test('a failed freeze and lost thaw acknowledgement cannot strand a different organization or block new foreground turns', { timeout: 8000 }, async () => {
  const manager = new ProcessManager({}, config(), { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.start('alpha'); await manager.start('beta');
    const ids = ['alpha', 'beta'], operation = 'partial-freeze';
    await manager.holdCapabilities(ids, operation);
    const peer = manager.instance('alpha').peer, call = peer.call.bind(peer);
    let rejected = false;
    peer.call = async (method, input, ...rest) => {
      if (method === 'capabilities.freeze') { rejected = true; throw new Error('Lost freeze acknowledgement'); }
      if (rejected && method === 'capabilities.hold' && input.frozen === false) throw new Error('Lost thaw acknowledgement');
      return call(method, input, ...rest);
    };
    await assert.rejects(manager.freezeIdleCapabilities(ids, operation), /重试同步/);
    assert.ok(ids.every(id => manager.capabilityHolds.get(id).frozen === false));
    assert.equal((await manager.state('beta')).capabilityHold.frozen, false);
    assert.equal((await manager.chat('beta', { text: 'still available' })).text, 'still available');
    peer.call = call;
    await manager.holdCapabilities(ids, operation);
    assert.equal((await manager.state('alpha')).capabilityHold.frozen, false);
  } finally { await manager.close(); }
});

test('unknown native activity fails closed and stale force confirmation thaws the ordinary hold without cancelling work', { timeout: 8000 }, async () => {
  let work = [], stopped = false;
  const manager = new ProcessManager({}, config(), { entry, nativeFactory: () => null, bridgeFactory: () => ({ ...idleBridge(),
    capabilityActivity: () => ({ busy: work.length > 0, work: structuredClone(work), fingerprint: JSON.stringify(work.map(item => item.id)) }),
    cancelCapabilityWork: async () => { stopped = true; } }) });
  try {
    await manager.start('alpha'); await manager.holdCapabilities(['alpha'], 'held');
    const confirmed = await manager.capabilityActivity(['alpha']);
    work = [{ id: 'arrived-later', title: 'A task absent from the confirmation', kind: 'bridge-request' }];
    await assert.rejects(manager.cancelCapabilityWork(['alpha'], 'held', confirmed), error => error.status === 409 && /work changed/.test(error.message));
    assert.equal(stopped, false); assert.equal(manager.status().instances[0].capabilityHold.frozen, false);
    assert.equal((await manager.state('alpha')).capabilityHold.frozen, false);
    manager.instance('alpha').bridge.capabilityActivity = () => { throw new Error('Activity unavailable'); };
    const unknown = await manager.capabilityActivity(['alpha']); assert.equal(unknown.busy, true);
    assert.match(unknown.instances[0].error, /Activity unavailable/); assert.ok(unknown.instances[0].work.some(item => item.kind === 'unknown'));
  } finally { await manager.close(); }
});

test('force acknowledgement cannot cross a host owner restart even when numeric generations repeat', { timeout: 8000 }, async () => {
  const options = config();
  const first = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  let confirmed;
  try { await first.start('alpha'); await first.holdCapabilities(['alpha'], 'persisted'); confirmed = await first.capabilityActivity(['alpha']); }
  finally { await first.close(); }
  const recovered = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge,
    initialCapabilityHolds: { alpha: 'persisted' } });
  try {
    await recovered.start('alpha', { capabilityOperationId: 'persisted' });
    const current = await recovered.capabilityActivity(['alpha']);
    assert.equal(current.instances[0].generation, confirmed.instances[0].generation);
    assert.notEqual(current.instances[0].ownerId, confirmed.instances[0].ownerId);
    await assert.rejects(recovered.cancelCapabilityWork(['alpha'], 'persisted', confirmed), error => error.status === 409);
    assert.equal(recovered.status().instances[0].phase, 'running');
    assert.equal(recovered.status().instances[0].capabilityHold.frozen, false);
  } finally { await recovered.close(); }
});

test('capability reload preserves historical completed restart evidence without treating it as a current configuration intent', { timeout: 10000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.start('alpha'); const previous = manager.status().instances[0].pid;
    await manager.management('alpha', { method: 'POST', path: 'restart' });
    await until(() => manager.status().instances[0].phase === 'running' && manager.status().instances[0].pid !== previous);
    const completed = JSON.parse(readFileSync(join(options.instances[0].stateDir, 'restart-intent.json'), 'utf8')); assert.equal(completed.phase, 'complete');
    await manager.holdCapabilities(['alpha'], 'reload'); await manager.stop('alpha', { capabilityOperationId: 'reload' });
    const target = structuredClone(options.instances); target[0].workerTools.push('write'); manager.reconfigure(target);
    await manager.start('alpha', { capabilityOperationId: 'reload' });
    assert.equal(manager.status().instances[0].phase, 'running');
    assert.deepEqual(JSON.parse(readFileSync(join(options.instances[0].stateDir, 'restart-intent.json'), 'utf8')), completed);
  } finally { await manager.close(); }
});

test('releasing a stopped owner clears its durable hold through management without starting business work', { timeout: 10000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  const coreFile = join(options.instances[0].stateDir, 'orchestrator.sqlite'), db = new DatabaseSync(coreFile);
  db.exec("CREATE TABLE evidence(value TEXT); INSERT INTO evidence VALUES ('Preserved historical task and settings evidence')"); db.close();
  try {
    await manager.start('alpha'); await manager.start('beta'); const betaPid = manager.status().instances[1].pid;
    await manager.holdCapabilities(['alpha'], 'offline-release'); await manager.stop('alpha', { capabilityOperationId: 'offline-release' });
    assert.equal(JSON.parse(readFileSync(join(options.instances[0].stateDir, 'fixture-capability-hold.json'), 'utf8')).operationId, 'offline-release');
    const generation = manager.status().instances[0].generation;
    await manager.releaseCapabilities(['alpha'], 'offline-release');
    const released = manager.status().instances[0];
    assert.equal(released.phase, 'stopped'); assert.equal(released.pid, null); assert.equal(released.generation, generation);
    assert.equal(released.managementPid, undefined); assert.equal(released.capabilityHold, undefined);
    assert.equal(JSON.parse(readFileSync(join(options.instances[0].stateDir, 'fixture-capability-hold.json'), 'utf8')), null);
    assert.equal(manager.status().instances[1].pid, betaPid);
    const reopened = new DatabaseSync(coreFile, { readOnly: true });
    try { assert.equal(reopened.prepare('SELECT value FROM evidence').get().value, 'Preserved historical task and settings evidence'); } finally { reopened.close(); }
    await manager.start('alpha'); assert.equal((await manager.state('alpha')).capabilityHold, undefined);
    assert.equal((await manager.chat('alpha', { id: 'after-release', text: 'Admission has resumed' })).text, 'Admission has resumed');
  } finally { await manager.close(); }
});

test('releasing a never-initialized stopped organization does not create a Store or management owner', { timeout: 5000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.holdCapabilities(['alpha'], 'never-initialized'); await manager.releaseCapabilities(['alpha'], 'never-initialized');
    assert.equal(existsSync(join(options.instances[0].stateDir, 'orchestrator.sqlite')), false);
    assert.equal(existsSync(join(options.instances[0].stateDir, 'lifecycle.jsonl')), false);
    const status = manager.status().instances[0]; assert.equal(status.phase, 'stopped'); assert.equal(status.generation, 0); assert.equal(status.managementPid, undefined);
  } finally { await manager.close(); }
});

test('force waits for delegated stop acknowledgement and retries the same task identity under the old permissions', { timeout: 10000 }, async () => {
  const options = config(), manager = new ProcessManager({}, options, { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.start('alpha'); await manager.start('beta');
    const previous = manager.status().instances;
    await manager.instance('alpha').peer.call('test.capabilityTask', { id: 'ticket:existing:assignment-one', kind: 'ticket', title: 'Existing delegated work',
      ticketId: 'existing', assignmentId: 'assignment-one', status: 'working', reasons: ['open_ticket'] });
    await manager.instance('alpha').peer.call('test.stopBlocked', { blocked: true });
    await manager.holdCapabilities(['alpha'], 'force-delegated');
    const confirmed = await manager.capabilityActivity(['alpha']);
    await assert.rejects(manager.cancelCapabilityWork(['alpha'], 'force-delegated', confirmed), error => error.status === 503 && error.capabilityStopStarted === true && error.capabilityActivity.busy);
    const pending = await manager.capabilityActivity(['alpha']);
    assert.equal(pending.busy, true); assert.equal(pending.instances[0].work[0].id, confirmed.instances[0].work[0].id);
    assert.deepEqual(pending.instances[0].work[0].reasons, ['delegation_stop_pending']);
    assert.equal(pending.instances[0].work[0].status, 'stopping');
    assert.equal(manager.status().instances[0].capabilityHold.frozen, true);
    assert.equal(manager.status().instances[0].pid, previous[0].pid); assert.equal(manager.status().instances[1].pid, previous[1].pid);
    assert.deepEqual(manager.instance('alpha').config.workerTools, ['read']);
    const calls = await manager.instance('alpha').peer.call('test.stopBlocked', { blocked: false }); assert.equal(calls.stopCalls, 1);
    assert.equal((await manager.cancelCapabilityWork(['alpha'], 'force-delegated', confirmed)).busy, false);
    assert.equal((await manager.instance('alpha').peer.call('test.stopBlocked', { blocked: false })).stopCalls, 2);
    assert.equal(manager.status().instances[0].capabilityHold.frozen, true);
    assert.equal(manager.status().instances[1].pid, previous[1].pid);
    assert.deepEqual(manager.instance('alpha').config.workerTools, ['read']);
  } finally { await manager.close(); }
});

test('a new identity after a partially completed force stays frozen and cannot be silently added to a retry', { timeout: 10000 }, async () => {
  const manager = new ProcessManager({}, config(), { entry, nativeFactory: () => null, bridgeFactory: idleBridge });
  try {
    await manager.start('alpha'); const item = manager.instance('alpha');
    await item.peer.call('test.capabilityTask', { id: 'original', kind: 'ticket', title: 'Original task' });
    await item.peer.call('test.stopBlocked', { blocked: true });
    await manager.holdCapabilities(['alpha'], 'partial-stop'); const confirmed = await manager.capabilityActivity(['alpha']);
    await assert.rejects(manager.cancelCapabilityWork(['alpha'], 'partial-stop', confirmed), error => error.status === 503);
    await item.peer.call('test.capabilityTask', { id: 'unconfirmed', kind: 'ticket', title: 'Work absent from confirmation' });
    await assert.rejects(manager.cancelCapabilityWork(['alpha'], 'partial-stop', confirmed), error => error.status === 503 && error.capabilityStopStarted === true);
    assert.equal((await item.peer.call('test.stopBlocked', { blocked: true })).stopCalls, 1);
    assert.equal(manager.status().instances[0].capabilityHold.frozen, true);
  } finally { await manager.close(); }
});

test('force retains the original native admission manifest when its visible work finishes before cancellation', { timeout: 10000 }, async () => {
  const admission = { id: 'native-delivery:accepted-identity', deliveryId: 'accepted-identity', deliveryHash: 'immutable-input-hash', kind: 'native-admission', title: 'Original delivery awaiting receipt' };
  let work = [admission], settled = false;
  const manager = new ProcessManager({}, config(), { entry, bridgeFactory: idleBridge, nativeFactory: () => ({
    setCapabilityHold() {}, close: async () => {}, capabilityActivity: async () => ({ busy: work.length > 0, work: structuredClone(work), fingerprint: JSON.stringify(work.map(item => item.id)) }),
    cancelCapabilityWork: async (_operationId, confirmed) => {
      assert.ok(confirmed.work.some(item => item.id === admission.id && item.deliveryHash === admission.deliveryHash), 'the original exact admission is required to settle its cancelled producer');
      settled = true;
    },
  }) });
  try {
    await manager.start('alpha'); await manager.holdCapabilities(['alpha'], 'original-native-confirmation');
    const confirmed = await manager.capabilityActivity(['alpha']); work = [];
    assert.equal((await manager.cancelCapabilityWork(['alpha'], 'original-native-confirmation', confirmed)).busy, false); assert.equal(settled, true);
  } finally { await manager.close(); }
});

// Keep the original management path necessary for a live source, while using
// real migration, prompt and gateway records for the cache integrity checks.
async function initializeOwnerSettings(options) {
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const { Store } = await import('../../lib/process-runtime.js');
  const { stateDir, instanceId } = options.instances[0];
  const owner = new ProcessManager({}, options, { bridgeFactory: idleBridge,
    nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model request')).factory });
  try {
    const response = await owner.management(instanceId, { method: 'GET', path: 'settings' }, { inspection: false });
    assert.equal(response.status, 200);
  } finally { await owner.close(); }
  const store = new Store(join(stateDir, 'orchestrator.sqlite'));
  try {
    const settings = store.settings();
    store.saveSettings({ ...settings, sources: { ...settings.sources, github: { enabled: true, config: {} } } });
  } finally { store.close(); }
}

test('manageStopped caches GET settings across management close and invalidates on writes, disk mutations, start, and reconfigure', { timeout: 10000 }, async () => {
  const options = config();
  await initializeOwnerSettings(options);
  let version = 1, openCount = 0, editor;
  const manager = new ProcessManager({}, options, {
    entry,
    bridgeFactory: idleBridge,
    nativeFactory: () => ({
      setCapabilityHold() {},
      close: async () => {},
      capabilityActivity: async () => ({ busy: false, work: [], fingerprint: 'idle' }),
      wire: {
        call: async (method, req) => {
          assert.equal(method, 'management');
          if (req.method === 'PUT') { version++; return { status: 200, body: { saved: true, version } }; }
          return { status: 200, body: { blocks: { eval: { revision: version, value: { model: null } }, executor: { revision: version, value: { model: null, maxWorkers: version + 2 } } }, environment: { root: options.instances[0].workspace } } };
        },
      },
    }),
  });
  const origOpen = manager.openManagement.bind(manager);
  manager.openManagement = async item => { openCount++; return origOpen(item); };
  try {
    const dbFile = join(options.instances[0].stateDir, 'orchestrator.sqlite');

    const first = await manager.management('alpha', { method: 'GET', path: 'settings' });
    assert.equal(first.body.blocks.executor.value.maxWorkers, 3);
    assert.equal(openCount, 1);

    await manager.closeManagement(manager.instance('alpha'));
    const second = await manager.management('alpha', { method: 'GET', path: 'settings' });
    assert.equal(second.body.blocks.executor.value.maxWorkers, 3);
    assert.equal(openCount, 1, 'unchanged stopped GET settings hits stat-validated cache without respawning management child');

    // Mutating write invalidates cache (PUT opens management once, then after closing, GET re-opens cleanly).
    await manager.management('alpha', { method: 'PUT', path: 'settings/executor', body: { maxWorkers: 5 } });
    assert.equal(openCount, 2);
    await manager.closeManagement(manager.instance('alpha'));
    const third = await manager.management('alpha', { method: 'GET', path: 'settings' });
    assert.equal(third.body.blocks.executor.value.maxWorkers, 4);
    assert.equal(openCount, 3);

    // Direct WAL / SQLite file change on disk invalidates cache even without closing via manager.
    await manager.closeManagement(manager.instance('alpha'));
    editor = new DatabaseSync(dbFile);
    editor.exec("INSERT INTO kv VALUES ('cache-test', '1')");
    assert.ok(existsSync(dbFile + '-wal'));
    version = 9;
    const fourth = await manager.management('alpha', { method: 'GET', path: 'settings' });
    assert.equal(fourth.body.blocks.executor.value.maxWorkers, 11);
    assert.equal(openCount, 4);

    // Reconfigure clears stopped settings cache.
    await manager.closeManagement(manager.instance('alpha'));
    const updated = structuredClone(options.instances);
    updated[0].organizationName = 'Alpha Renamed';
    await manager.reconfigureManaged(updated);
    version = 10;
    const fifth = await manager.management('alpha', { method: 'GET', path: 'settings' });
    assert.equal(fifth.body.blocks.executor.value.maxWorkers, 12);
    assert.equal(openCount, 5);

    // Start + stop clears stopped settings cache (stop itself opens management once to drain delegations).
    await manager.closeManagement(manager.instance('alpha'));
    await manager.start('alpha');
    await manager.stop('alpha');
    const beforeSixth = openCount;
    version = 11;
    const sixth = await manager.management('alpha', { method: 'GET', path: 'settings' });
    assert.equal(sixth.body.blocks.executor.value.maxWorkers, 13);
    assert.equal(openCount, beforeSixth + 1);
  } finally { editor?.close(); await manager.close(); }
});

test('configureCapabilities replaces a dead offline owner before holding and configuring it', { timeout: 20000 }, async t => {
  const options = config(), operationId = 'offline-configure';
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const manager = new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected execution')).factory,
    initialCapabilityHolds: [{ instanceId: 'alpha', operationId, frozen: true }] });
  t.after(() => manager.close());
  await manager.initialization;
  const item = manager.instance('alpha'), previous = await manager.openManagement(item);
  previous.child.kill();
  await previous.exited;
  assert.equal(previous.ended, true);
  assert.equal(item.management, undefined, 'an exited reader must release its host without waiting for another request');
  assert.equal(previous.active, false);
  const updated = structuredClone(options);
  updated.instances[0].workerTools = ['read', 'grep'];
  let commits = 0;
  await manager.configureCapabilities(['alpha'], operationId, updated.instances, () => { commits++; });
  assert.equal(commits, 1);
  assert.equal(item.phase, 'stopped');
  assert.equal(item.management, undefined);
  assert.deepEqual(item.config.workerTools, ['read', 'grep']);
  const events = readFileSync(join(item.config.stateDir, 'lifecycle.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const opens = events.filter(event => event.event === 'management-open');
  assert.equal(opens.length, 2);
  assert.notEqual(opens[1].managementPid, previous.child.pid);
  assert.equal(events.filter(event => event.event === 'management-close').length, 2);
});

test('offline settings reuse the full original view only for a verified stop and still open owners for maintenance', { timeout: 30000 }, async t => {
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const options = config(), id = options.instances[0].instanceId;
  const manager = new ProcessManager({}, options, { bridgeFactory: idleBridge,
    nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model request')).factory });
  t.after(() => manager.close());
  await manager.initialization;
  const item = manager.instance(id);
  const get = options => manager.management(id, { method: 'GET', path: 'settings' }, options);
  const original = await get();
  assert.equal(original.status, 200);
  assert.ok(original.body.sources.length && original.body.policyVersion);
  await manager.stop(id);
  const opened = [];
  manager.observeProcesses((item, child, role) => opened.push(role));
  const [first, second] = await Promise.all([get(), get()]);
  assert.deepEqual(first, original);
  first.body.sources.length = 0;
  assert.deepEqual(second, original);
  assert.deepEqual(await get(), original);
  assert.deepEqual(opened, []);
  assert.equal(item.explicitlyStopped, true);
  assert.equal(item.management, undefined);

  const ownerRead = async request => {
    opened.length = 0;
    const result = await request();
    assert.equal(result.status, 200);
    assert.deepEqual(opened, ['management']);
    await manager.releaseManagement(id);
    assert.equal(item.explicitlyStopped, true);
  };
  await ownerRead(() => get({ inspection: false }));
  for (const path of ['configuration-migrations', 'copy-source']) {
    await ownerRead(() => manager.management(id, { method: 'GET', path }));
  }
  manager.saveCleanupIntent(item, true);
  await ownerRead(() => get());
  assert.equal(manager.cleanupIntent(item).pending, true);
  await manager.stop(id);
  opened.length = 0;
  await manager.start(id, { manual: true });
  assert.deepEqual(opened, ['business']);
});

test('same-signature settings cache cannot attach an old response to a concurrent file edit', async t => {
  const options = config(), id = options.instances[0].instanceId;
  await initializeOwnerSettings(options);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let calls = 0;
  const manager = new ProcessManager({}, options, { entry, bridgeFactory: idleBridge, nativeFactory: () => ({
    close: async () => {},
    wire: { async call(method, request) {
      assert.equal(method, 'management');
      assert.equal(request.path, 'settings');
      const revision = ++calls;
      if (revision === 1) { started.resolve(); await finish.promise; }
      return { status: 200, body: { revision } };
    } },
  }) });
  t.after(async () => { finish.resolve(); await manager.close(); });
  const item = manager.instance(id), file = join(item.config.stateDir, 'orchestrator.sqlite');
  const { Store } = await import('../../lib/process-runtime.js');
  const save = maxWorkers => {
    const store = new Store(file);
    try {
      const settings = store.settings();
      store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers } });
    } finally { store.close(); }
  };
  save(2);
  const read = () => manager.management(id, { method: 'GET', path: 'settings' });
  const previous = read();
  await started.promise;
  save(3);
  finish.resolve();
  assert.equal((await previous).body.revision, 1);
  assert.equal(manager.stoppedSettingsCache.has(id), false);
  assert.equal((await read()).body.revision, 2);
  assert.equal((await read()).body.revision, 2);
  const review = () => manager.management(id, { method: 'GET', path: 'settings' }, { purpose: 'review' });
  assert.equal((await review()).body.revision, 3);
  assert.equal((await review()).body.revision, 3);
  assert.equal((await read()).body.revision, 2);
});

test('management reads cannot cross a purpose, revision or intervening write', async t => {
  const options = config(), id = options.instances[0].instanceId;
  const calls = [];
  const manager = new ProcessManager({}, options, { entry, bridgeFactory: idleBridge, nativeFactory: () => ({
    close: async () => {},
    wire: { async call(method, request) {
      calls.push(request.method);
      return { status: 200, body: { n: calls.length } };
    } },
  }) });
  t.after(() => manager.close());
  const get = (revision, purpose) => manager.management(id, { method: 'GET', path: 'settings' }, { revision, purpose });
  const responses = await Promise.all([get(1, 'display'), get(1, 'display'), get(2, 'display'), get(2, 'validation'),
    manager.management(id, { method: 'PUT', path: 'settings/executor', body: {} }), get(2, 'validation')]);
  assert.deepEqual(responses.map(row => row.body.n), [1, 1, 2, 3, 4, 5]);
  assert.notEqual(responses[0].body, responses[1].body);
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'PUT', 'GET']);
});

test('unclean native work invalidates a cold inspection and a warmed full settings cache', { timeout: 30000 }, async t => {
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const { NativeJournal } = await import('./native-journal.mjs');
  const { nativeShellJournal } = await import('./shell-recovery.mjs');
  const options = config(), id = options.instances[0].instanceId;
  const ctx = {}, manager = new ProcessManager(ctx, options, { bridgeFactory: idleBridge,
    nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model request')).factory });
  t.after(() => manager.close());
  const read = () => manager.management(id, { method: 'GET', path: 'settings' });
  const original = await read();
  await manager.stop(id);
  const item = manager.instance(id), { instanceId, workspace, stateDir } = item.config;
  const sessionId = 'worker-example', jobId = 'sample-job';
  const edit = work => {
    const journal = new NativeJournal(join(stateDir, 'native-host.sqlite'), { instanceId, stateDir, workspace });
    try { work(journal); } finally { journal.close(); }
  };
  edit(journal => {
    nativeShellJournal(journal.db);
    journal.bind({ id: sessionId, role: 'worker', cwd: workspace });
  });
  const opened = [];
  manager.observeProcesses((instance, child, role) => opened.push(role));
  const clean = async () => {
    opened.length = 0;
    assert.ok(manager.inspectStopped(item));
    assert.deepEqual(await read(), original);
    assert.deepEqual(opened, []);
  };
  const dirty = async () => {
    opened.length = 0;
    assert.equal(manager.inspectStopped(item), undefined);
    assert.deepEqual(await read(), original);
    assert.deepEqual(opened, ['management']);
    assert.equal(manager.stoppedSettingsCache.has(id), false);
    await manager.releaseManagement(id);
  };
  await clean();
  let active = true;
  ctx.get = name => name === 'jobs' ? { list: () => active ? [{ id: jobId, owner: sessionId, status: 'running' }] : [] } : undefined;
  await dirty();
  active = false;
  await clean();
  edit(journal => journal.stage('example', { sessionId, requestId: 'request' }));
  await dirty();
  edit(journal => journal.saveDelivery({ ...journal.delivery('example'), state: 'acknowledged' }));
  await clean();
  const settle = producerReported => edit(journal => journal.append({ sessionId, kind: 'event', event: {
    type: 'job/settled', data: { jobId, producerReported, cause: producerReported ? 'producer' : 'teardown' } } }));
  settle(false);
  await dirty();
  settle(true);
  await clean();
  edit(journal => nativeShellJournal(journal.db).save({ schemaVersion: 1, id: 'shell', sessionId, scope: 'test',
    revision: 1, name: 'bash', directory: { path: '1'.repeat(64) }, command: '2'.repeat(64),
    startedAt: 1, updatedAt: 2, outcome: 'unknown' }));
  await dirty();
});

async function stoppedFixture(t, ctx = {}) {
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const options = config(), id = options.instances[0].instanceId;
  const manager = new ProcessManager(ctx, options, { bridgeFactory: idleBridge,
    nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model request')).factory });
  t.after(() => manager.close());
  const read = (purpose = 'settings', revision = 1) => manager.management(id, { method: 'GET', path: 'settings' }, { purpose, revision });
  const original = await read();
  assert.equal(original.status, 200);
  await manager.stop(id);
  const item = manager.instance(id), opened = [];
  manager.observeProcesses((instance, child, role) => opened.push(role));
  const warm = async () => {
    opened.length = 0;
    assert.ok(manager.inspectStopped(item));
    assert.deepEqual(await read(), original);
    assert.equal(manager.stoppedSettingsCache.has(id), true);
    assert.deepEqual(opened, []);
  };
  const requireOwner = async () => {
    assert.equal(manager.inspectStopped(item), undefined);
    assert.deepEqual(await read(), original);
    assert.deepEqual(opened, ['management']);
    assert.equal(manager.stoppedSettingsCache.has(id), false);
    await manager.releaseManagement(id);
  };
  return { manager, item, read, original, opened, warm, requireOwner };
}

test('orphaned native journal sidecars always require management even after caching a clean stop', { timeout: 30000 }, async t => {
  const { item, warm, requireOwner } = await stoppedFixture(t);
  const file = join(item.config.stateDir, 'native-host.sqlite');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    await warm();
    assert.equal(existsSync(file), false);
    writeFileSync(file + suffix, 'unfinished');
    await requireOwner();
    assert.equal(readFileSync(file + suffix, 'utf8'), 'unfinished');
    rmSync(file + suffix);
  }
});

test('native session primary keys and payload identities must agree even without active jobs', { timeout: 30000 }, async t => {
  const { NativeJournal } = await import('./native-journal.mjs');
  const { nativeShellJournal } = await import('./shell-recovery.mjs');
  const seen = new Set();
  let active;
  const { item, warm, requireOwner, manager } = await stoppedFixture(t, { get: name => name === 'jobs' ? {
    list(id) { seen.add(id); return id === active ? [{ id: 'example', status: 'running' }] : []; },
  } : undefined });
  const { instanceId, workspace, stateDir } = item.config;
  const file = join(stateDir, 'native-host.sqlite'), key = 'worker-key', other = 'worker-payload';
  const journal = new NativeJournal(file, { instanceId, stateDir, workspace });
  try {
    nativeShellJournal(journal.db);
    journal.bind({ id: key, role: 'worker', cwd: workspace });
  } finally { journal.close(); }
  await warm();
  const db = new DatabaseSync(file);
  try { db.prepare("UPDATE sessions SET value = json_set(value, '$.id', ?) WHERE id=?").run(other, key); }
  finally { db.close(); }
  for (active of [key, other, undefined]) {
    seen.clear();
    assert.equal(manager.inspectStopped(item), undefined);
    assert.deepEqual(seen, new Set([key, other]));
  }
  await requireOwner();
});

test('a stopped settings cache entry is scoped to the read purpose and configuration revision', { timeout: 15000 }, async t => {
  const { manager, read, original, opened } = await stoppedFixture(t);
  const inspect = t.mock.method(manager, 'inspectStopped');
  for (const [purpose, revision, count] of [['display', 1, 1], ['display', 1, 1], ['review', 1, 2],
    ['review', 1, 2], ['display', 1, 2], ['display', 2, 3]]) {
    const value = await read(purpose, revision);
    assert.deepEqual(value, original);
    value.body.sources.length = 0;
    assert.equal(inspect.mock.callCount(), count);
  }
  assert.deepEqual(opened, []);
});

test('a successful management read cannot certify a missing migration pointer for subsequent inspections', { timeout: 15000 }, async t => {
  const { manager, item, read, original, opened, warm } = await stoppedFixture(t);
  await warm();
  const db = new DatabaseSync(join(item.config.stateDir, 'orchestrator.sqlite'));
  try {
    assert.equal(db.prepare("DELETE FROM kv WHERE key LIKE 'process-original-config:current:%'").run().changes, 1);
  } finally { db.close(); }
  assert.equal(manager.inspectStopped(item), undefined);
  assert.deepEqual(await read(), original);
  assert.deepEqual(opened, ['management']);
  const rpc = t.mock.method(item.management.native.wire, 'call');
  for (let n = 0; n < 2; ++n) {
    assert.equal(manager.inspectStopped(item), undefined);
    assert.deepEqual(await read(), original);
    assert.equal(manager.stoppedSettingsCache.has(item.config.instanceId), false);
  }
  assert.equal(rpc.mock.callCount(), 2);
});
