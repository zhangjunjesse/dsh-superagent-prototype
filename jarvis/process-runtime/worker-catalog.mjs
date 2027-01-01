import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { symbols } from '@deepseek-ai/cordis';
import { scopeOf } from '@deepseek-ai/dsh-scope';
import { WORKER_TOOL_NAMES } from '../../lib/process-runtime.js';

const descriptions = {
  read: ['读取文件', '文件'], glob: ['查找文件', '文件'], grep: ['搜索文件内容', '文件'], read_image: ['查看图片', '文件'],
  write: ['写入文件', '文件'], edit: ['编辑文件', '文件'], bash: ['Bash 命令', '命令'], pwsh: ['PowerShell 命令', '命令'],
  web_search: ['搜索网页', '网络'], web_fetch: ['读取网页', '网络'],
  run_model_verification: ['真实模型验证（使用项目测试额度）', '项目验证'],
};

// Legacy catalog adapters only forward the directory. Keep cancellation
// scoped to the caller even across those asynchronous adapters.
const catalogSignals = new AsyncLocalStorage();
export function withCatalogSignal(signal, read) {
  return catalogSignals.run(signal, read);
}

// SkillRegistry revisions are shared by all scopes. Temporary registrations
// and their disposal must both finish before another inspection starts.
const inspections = new WeakMap();
export async function workerCatalog(ctx, cwd, setupCwd = cwd, preset = ctx.agentPresets?.defaultId,
  modelVerification = false, signal = catalogSignals.getStore()) {
  // Cordis can return a fresh proxy for each read of the same agents service.
  const agents = ctx.agents, owner = agents[symbols.original] ?? agents;
  signal?.throwIfAborted();
  let waiting = inspections.get(owner);
  if (!waiting) {
    waiting = new Set();
    inspections.set(owner, waiting);
  } else {
    const turn = Promise.withResolvers();
    waiting.add(turn);
    const cancel = () => {
      if (waiting.delete(turn)) turn.reject(signal.reason);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try { await turn.promise; }
    finally { signal?.removeEventListener('abort', cancel); }
  }
  try {
    signal?.throwIfAborted();
    return await inspect(agents, ctx.agentPresets, cwd, setupCwd, preset, modelVerification, signal);
  } finally {
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next.resolve();
    } else inspections.delete(owner);
  }
}

export function skillCatalogUnavailable(attempts = 0) {
  return Object.assign(new Error('无法确认技能目录是否完整，请稍后再试。'), {
    code: 'UNVERIFIABLE_SKILL_CATALOG', catalog: { complete: null, attempts, timedOut: false, aborted: false },
  });
}

async function readSkills(registry, cwd, scope, request) {
  const inspection = { attempts: 0, timedOut: false, aborted: false };
  if (typeof registry?.snapshot !== 'function') throw skillCatalogUnavailable();
  // A live business agent can still invalidate a read. Retry only incomplete
  // snapshots, within the original time budget and the same temporary scope.
  const timeout = AbortSignal.timeout(8000);
  const signal = request ? AbortSignal.any([request, timeout]) : timeout;
  try {
    let snapshot;
    do {
      inspection.attempts++;
      snapshot = await registry.snapshot({ cwd, scope: scopeOf(scope), signal });
      signal.throwIfAborted();
      if (typeof snapshot?.complete !== 'boolean') throw skillCatalogUnavailable(inspection.attempts);
    } while (snapshot.complete === false && inspection.attempts < 3);
    return { ...snapshot, inspection };
  } catch (cause) {
    inspection.timedOut = signal.reason?.name === 'TimeoutError' || cause?.name === 'TimeoutError';
    inspection.aborted = signal.aborted || inspection.timedOut || cause?.name === 'AbortError';
    throw Object.assign(new Error(cause?.message ?? String(cause), { cause }), {
      name: cause?.name ?? 'Error', code: cause?.code, catalog: { complete: null, ...inspection },
    });
  }
}

/** Inspect the same preset as a business Session, rolling setup back before it can publish or run. */
async function inspect(agents, agentPresets, cwd, setupCwd, preset, modelVerification, signal) {
  const inspected = new Error('Worker catalog inspection complete');
  let catalog;
  try {
    await agents.create({ sessionId: `sjp-catalog-${randomUUID()}`, meta: { cwd: setupCwd }, setup: async (scope, agent) => {
      signal?.throwIfAborted();
      if (agentPresets) await agentPresets.mount(scope, preset);
      signal?.throwIfAborted();
      const registry = typeof scope.get === 'function' ? scope.get('skills') : scope.skills;
      const snapshot = await readSkills(registry, cwd, scope, signal);
      catalog = { tools: WORKER_TOOL_NAMES.map(name => ({ name, label: descriptions[name][0], group: descriptions[name][1],
        available: name === 'run_model_verification' ? modelVerification === true : !!scope.tools.get(name, agent) })),
        skills: snapshot.skills.filter(skill => skill.invocation.modelInvocable).map(({ name, description, source }) => ({ name, description, source })),
        complete: snapshot.complete, inspection: snapshot.inspection };
      throw inspected;
    } });
  } catch (error) { if (error !== inspected) throw error; }
  if (!catalog) throw new Error('Worker capability catalog was not inspected');
  return catalog;
}
