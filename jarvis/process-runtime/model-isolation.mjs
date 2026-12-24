/**
 * Paid application tests require a dedicated DSH host. A workspace path, an
 * environment mask, a stopped department or a separate child PID cannot isolate
 * a same-user shell. This check never removes tools or changes other work.
 */
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { scopeParentOf } from '@deepseek-ai/dsh-scope';

const verification = 'run_model_verification';
const bridgeTools = new Set(['delegation_prepare', 'delegation_context_read', 'jarvis_work_query', 'jarvis_work_submit']);
const dailyTools = new Set(['current_time', 'calculate', 'jarvis_organization_directory', 'jarvis_work_query',
  'jarvis_work_submit', 'jarvis_projects_read', 'jarvis_projects_write']);
const settled = rows => Array.isArray(rows) && rows.every(row =>
  ['applied', 'cancelled'].includes(row.state) && row.stage === 'complete');

// No direct filesystem tools (including unguarded reads), MCP, shell, code
// execution, network or subagent tools. Original, owner-bound business tools
// retain their normal authorization and the Worker can use the dedicated test.
function checkAgents(ctx, manager) {
  if (ctx.tools.schemas().length !== 0) return false;
  const allowed = new Map(), jobs = ctx.get('jobs');
  const bind = (agent, names) => {
    if (!agent || allowed.has(agent) || ctx.agents.get(agent.id) !== agent) throw new Error('Uncertain DSH owner');
    allowed.set(agent, names);
  };
  for (const [id, runtime] of manager.lifecycleParticipants) {
    if (id !== 'root' || runtime.changing || runtime.closing || runtime.suspending || runtime.suspendFailed ||
        runtime.nativeUnknownJobs.size || runtime.nativeWork.size) return false;
    bind(runtime.agent, dailyTools);
  }
  for (const item of manager.instances.values()) {
    if (item.phase !== 'running') continue;
    const { native, bridge } = item;
    if (native.managementOnly || native.lifecycleStopping || native.closed || native.closing || native.isCurrent() !== true ||
        native.capabilityHold || native.ensuring.size || native.pendingShellLaunches.size || native.uncertainBackground().length ||
        bridge.closed || bridge.capabilityHold) return false;
    for (const { agent, role } of bridge.sessions.values()) {
      if (role !== 'jarvis') return false;
      bind(agent, bridgeTools);
    }
    for (const invocation of native.nativeInvocations.values()) if (invocation.name !== verification) return false;
    for (const binding of native.bindings.values()) {
      if (binding.parent || !['orchestrator', 'worker'].includes(binding.role)) return false;
      const business = new Set(binding.policy.tools.map(tool => tool.name));
      if (business.has(verification) && (binding.role !== 'worker' || !item.config.workerTools.includes(verification))) return false;
      for (const name of binding.effective) {
        if (!binding.ownedToolNames.has(name) || !business.has(name)) return false;
      }
      bind(binding.agent, binding.effective);
    }
  }
  for (const agent of ctx.agents.list()) {
    const tools = allowed.get(agent), parent = scopeParentOf(agent);
    if (!tools || (parent && ctx.tools.schemas(parent).length !== 0)) return false;
    if (jobs?.list(agent.id).some(job => ['running', 'stopping'].includes(job.status))) return false;
    const actual = agent.ctx.tools.schemas(agent);
    if (!Array.isArray(actual) || !actual.every(tool => tools.has(tool.name))) return false;
    allowed.delete(agent);
  }
  return allowed.size === 0;
}

/** Re-sample synchronously at setup and inside the final send fence. No saved 'isolated' flag is accepted. */
export function workersIsolated(system, ctx) {
  try {
    const { manager, capabilities, nodes, revision } = system;
    if (manager.ctx !== ctx || system.initializationError || system.saving || system.closing || system.actions.size ||
        capabilities.closed || capabilities.busy || !settled(capabilities.records) || manager.closing || manager.reconfiguring ||
        manager.topologyTransitions.size || manager.capabilityTransitions.size || manager.capabilityHolds.size ||
        !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(nodes) || !nodes.length ||
        manager.instances.size !== nodes.length || !manager.instances.has('root')) return false;
    const saved = JSON.parse(readFileSync(system.file, 'utf8'));
    if (saved.version !== 1 || saved.revision !== revision || !Array.isArray(saved.nodes) || saved.nodes.length !== nodes.length ||
        !settled(saved.capabilityApplications ?? [])) return false;
    const pending = new Set(manager.instances.keys());
    for (const node of nodes) {
      const item = manager.instances.get(node.id), disk = saved.nodes.find(row => row.id === node.id);
      if (!pending.delete(node.id) || !disk || item.config.instanceId !== node.id || item.cleanupPending || item.operation ||
          !['running', 'stopped'].includes(item.phase) || !Array.isArray(node.workerTools) ||
          !node.workerTools.every(name => name === verification) || !isDeepStrictEqual(node.workerTools, disk.workerTools) ||
          !isDeepStrictEqual(node.workerTools, item.config.workerTools)) return false;
      if (item.phase === 'stopped') {
        if (item.child || item.native || item.bridge || item.peer) return false;
      } else if (!item.child?.connected || item.peer?.closed !== false || item.operationProtocol !== 2 ||
          !isDeepStrictEqual(node.workerTools, item.native.config.workerTools)) return false;
    }
    return checkAgents(ctx, manager);
  } catch { return false; }
}
