/** The native file adapter must not turn one authenticated pull into a directory grant. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeWorkerTool } from './worker-execution.mjs';
import { ArtifactBatches } from './artifact-batch.mjs';

for (const name of ['read', 'read_image']) test('material ' + name + ' checks the exact path on both sides and rejects neighboring files and writes', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'registered-reader-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const materialRoot = join(root, 'state', 'task-material-pulls'), workspace = join(root, 'workspace');
  const file = join(materialRoot, 'registered.bin'), other = join(materialRoot, 'neighbor.bin');
  mkdirSync(materialRoot, { recursive: true }); mkdirSync(workspace);
  writeFileSync(file, 'ready'); writeFileSync(other, 'unrelated');
  let checks = 0, executed = 0, revoked = false;
  const authorizeMaterial = async path => {
    if (path !== file || revoked) throw new Error('No exact material permission');
    checks++;
  };
  const invoke = (path, overrides) => executeWorkerTool({ materialRoot, workspace, skills: [], scope: {}, execution: {}, check() {},
    authorizeMaterial, name, args: { file_path: path }, definition: {
      parameters: { file_path: { type: 'string' } },
      execute: async args => { executed++; return readFileSync(args.file_path, 'utf8'); },
    }, ...overrides });
  assert.equal(await invoke(file), 'ready');
  assert.equal(checks, 2);
  await assert.rejects(invoke(other), /permission/);
  await assert.rejects(invoke(file, { authorizeMaterial: undefined }), /registered/);
  await assert.rejects(invoke(file, { name: 'write' }), /registered/);
  await assert.rejects(invoke(file, { name: 'edit' }), /registered/);
  await assert.rejects(invoke(file, { name: 'grep', args: { path: materialRoot } }), /registered/);
  symlinkSync(materialRoot, join(workspace, 'alias'), 'junction');
  await assert.rejects(invoke(join(workspace, 'alias', 'registered.bin')), /registered/);
  assert.equal(executed, 1);
  await assert.rejects(invoke(file, { authorizeMaterial: async path => { await authorizeMaterial(path); revoked = true; } }), /permission/);
  assert.equal(executed, 2);
});

test('the host authenticates both endpoints and rechecks the parent generation before returning a pull permission', async () => {
  const make = instanceId => ({ phase: 'running', generation: 1, pullProtocol: 1, peer: {}, stopEpoch: 0,
    config: { instanceId, stateDir: instanceId, workerTools: ['read'], allowedParents: [], delegationTargets: [] } });
  const source = make('worker'), target = make('manager');
  source.config.allowedParents.push('manager');
  target.config.delegationTargets.push({ instanceId: 'worker', tools: ['read'] });
  const instances = new Map([[source.config.instanceId, source], [target.config.instanceId, target]]);
  const manager = { instance: id => instances.get(id), instances, capabilityHolds: new Map(), topologyTransitions: new Set(), capabilityTransitions: new Set() };
  const batches = new ArtifactBatches(manager);
  const handlers = batches.handlers(source, 1);
  let replace = false;
  target.peer.call = async (method, request) => {
    assert.equal(method, 'artifact.checkPull');
    assert.equal(request.receiver, 'worker');
    if (replace) target.generation++;
    return { authorized: true };
  };
  const request = { parent: { instanceId: 'manager', delegationId: 'source' }, operation: 'catalog', ticketId: 'ticket', assignmentId: 'work',
    artifacts: [{ instanceId: 'source', ticketId: 'build', assignmentId: 'release', version: { path: 'patch', size: 2, sha256: '1'.repeat(64) } }] };
  const call = raw => handlers['artifact.permit'](raw ?? request);
  assert.deepEqual(await call(), { authorized: true });
  await assert.rejects(call({ ...request, receiver: 'forge' }));
  target.pullProtocol = undefined;
  await assert.rejects(call(), /current parent/);
  target.pullProtocol = 1;
  source.config.workerTools.length = 0;
  await assert.rejects(call(), /current parent/);
  source.config.workerTools.push('read');
  replace = true;
  await assert.rejects(call(), /generation changed/);
});

import { available, nativeFixture } from './native-host-fixture.mjs';

test('installed native read traverses the exact material boundary without granting neighboring files', { skip: !available }, async t => {
  const f = await nativeFixture(t, { allowedTools: ['read'], inherited: [], local: [], realCapabilities: true });
  const directory = join(f.config.stateDir, 'task-material-pulls'), path = join(directory, 'registered.txt');
  mkdirSync(directory);
  writeFileSync(path, 'accepted controlled input');
  writeFileSync(join(directory, 'neighbor'), 'not registered');
  f.setPolicy({ tools: [{ name: 'orchestrator_fetch', description: 'registered Worker tool', parameters: { type: 'object', properties: {} } }] });
  await f.ensure();
  const invoke = f.transport.callbacks.authorize;
  let calls = 0;
  f.transport.callbacks.authorize = (id, op, name, file) => {
    invoke(id, op, name, file);
    if (file?.materialPath === undefined) return;
    assert.equal(id, f.policy().sessionId);
    assert.equal(name, 'read');
    assert.equal(file.assignmentId, 'assignment-one');
    if (file.materialPath !== path) throw new Error('No original registration');
    calls++;
    return { materialRead: true };
  };
  const result = await f.execute('read', { file_path: path });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.match(JSON.stringify(result), /accepted controlled input/);
  assert.equal(calls, 2);
  assert.equal((await f.execute('read', { file_path: join(directory, 'neighbor') })).isError, true);
  f.setPolicy({ assignmentId: 'reassigned' });
  assert.equal((await f.execute('read', { file_path: path })).isError, true);
});
