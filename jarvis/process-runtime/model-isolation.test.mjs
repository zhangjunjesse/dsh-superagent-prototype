import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workersIsolated } from './model-isolation.mjs';

const verification = 'run_model_verification';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'model-isolation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nodes = [{ id: 'root', workerTools: [verification] }, { id: 'other', workerTools: [] }];
  const saved = { version: 1, revision: 3, nodes: structuredClone(nodes), capabilityApplications: [] };
  const file = join(root, 'system-config.json');
  const persist = () => writeFileSync(file, JSON.stringify(saved));
  persist();
  const globals = [], sessions = [], running = [];
  const ctx = { tools: { schemas: () => globals }, get: key => key === 'jobs' ? { list: () => running } : undefined,
    agents: { list: () => sessions, get: id => sessions.find(a => a.id === id) } };
  const tools = [{ name: verification }];
  const agent = { id: 'active', ctx: { tools: { schemas: () => tools } } };
  sessions.push(agent);
  const binding = { role: 'worker', policy: { tools: structuredClone(tools) }, ownedToolNames: new Set([verification]),
    effective: new Set([verification]), agent };
  const owner = { phase: 'running', operationProtocol: 2, child: { connected: true }, peer: { closed: false },
    config: { instanceId: 'root', workerTools: [verification] },
    native: { isCurrent: () => true, config: { workerTools: [verification] }, ensuring: new Map(),
      pendingShellLaunches: new Map(), uncertainBackground: () => [], nativeInvocations: new Map(),
      bindings: new Map([[agent.id, binding]]) }, bridge: { sessions: new Map() } };
  const other = { phase: 'stopped', config: { instanceId: 'other', workerTools: [] } };
  const manager = { ctx, instances: new Map([['root', owner], ['other', other]]), lifecycleParticipants: new Map(),
    topologyTransitions: new Set(), capabilityTransitions: new Set(), capabilityHolds: new Map() };
  const system = { revision: 3, nodes, file, manager, capabilities: { records: [] }, actions: new Map() };
  return { saved, persist, ctx, system, owner, other, sessions, globals, running, tools, binding,
    check: () => workersIsolated(system, ctx) };
}

test('the dedicated host must have matching persisted, active and applied capabilities across every organization', t => {
  const f = fixture(t);
  assert.ok(f.check());
  f.system.isolated = true;
  for (const tool of ['bash', 'pwsh', 'write', 'edit', 'read', 'glob', 'grep', 'read_image', 'web_fetch', 'external-tool']) {
    f.saved.nodes[1].workerTools.push(tool);
    f.persist();
    assert.equal(f.check(), false);
    f.other.config.workerTools.push(tool);
    f.system.nodes[1].workerTools.push(tool);
    assert.equal(f.check(), false, 'a stopped department is still eligible for cold wake');
    assert.deepEqual(f.other.config.workerTools, [tool], 'checking cannot remove the existing capability');
    f.saved.nodes[1].workerTools.pop();
    f.system.nodes[1].workerTools.pop();
    f.persist();
    assert.equal(f.check(), false, 'a desired setting cannot replace the live grant');
    f.other.config.workerTools.pop();
  }
  assert.ok(f.check());
  f.owner.native.config.workerTools.push('write');
  assert.equal(f.check(), false);
});

test('DSH registration, background work, changed tool scopes and pending reloads invalidate the next send', t => {
  for (const change of [
    f => f.globals.push({ name: 'bash' }),
    f => f.tools.push({ name: 'third_party_tool' }),
    f => f.sessions.push({ id: 'unbound' }),
    f => f.running.push({ status: 'stopping' }),
    f => f.binding.effective.add('write'),
    f => f.binding.ownedToolNames.clear(),
    f => f.owner.native.nativeInvocations.set(1, { name: 'bash' }),
    f => { f.owner.native.uncertainBackground = () => [{ jobId: 'unconfirmed' }]; },
    f => { f.system.saving = true; },
    f => f.system.capabilities.records.push({ state: 'waiting', tools: ['write'] }),
    f => f.system.manager.capabilityHolds.set('other', { frozen: false }),
    f => f.system.manager.topologyTransitions.add('other'),
    f => { f.saved.revision++; f.persist(); },
    f => { f.saved.capabilityApplications.push({ state: 'failed', tools: ['bash'] }); f.persist(); },
    f => { f.ctx.tools.schemas = () => { throw new Error('registry unavailable'); }; },
    f => { f.owner.peer.closed = true; },
    f => { f.owner.native.isCurrent = () => false; },
  ]) {
    const f = fixture(t);
    assert.ok(f.check());
    change(f);
    assert.equal(f.check(), false, String(change));
  }
});
