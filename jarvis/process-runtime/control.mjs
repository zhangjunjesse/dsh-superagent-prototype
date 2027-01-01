import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { hasRecoverableWork, selectRestorableChildren } from './delegation-activity.mjs';
import { isDeepStrictEqual } from 'node:util';
import { WORKSPACE_MARKER, ensureWorkspaceBoundary } from './workspace-boundary.mjs';
import { ProcessManager } from './manager.mjs';
import { organizationSkillProvider, registerPromptWorkspace } from './native-host.mjs';
import { skillCatalogUnavailable, withCatalogSignal, workerCatalog } from './worker-catalog.mjs';
import { redactServerLog } from '../dsh/server-log-filter.mjs';
import { CapabilityApplications, assertWorkspaceDrained } from './capability-applications.mjs';
import { HealthInspector } from './health-inspector.mjs';
import { WorkspaceReclaimer, undoWorkspaceReclaim } from '../workspace-hub/workspace-reclaimer.mjs';
import { ParentRepositories, ParentRepositoryError, readParentRepository } from './parent-repository.mjs';
import {
  COPY_SEED_FILE, COPY_SEED_FAILED_FILE, CopySeedSchema, Store, WORKER_TOOL_NAMES, WorkerSkillsSchema,
  buildRoleContext, defaultEngineConfig, effectiveWorkerTools, normalizeEngineConfig, readExecutionSummary,
} from '../../lib/process-runtime.js';
import { buildCopyPlan, collectSubtreeNodes, provisionOrganizationCopy, readTeamProvisions, scanSkillsDirectory, scanWorkspaceSkills } from './organization-copy.mjs';

const tools = ['read', 'glob', 'grep'];
// Read-only execution projections may round-trip with an organization form, but are never persisted or applied.
const nodeKeys = new Set(['id', 'parent', 'kind', 'name', 'brainName', 'description', 'capabilities', 'concurrency', 'workerTools', 'workerSkills', 'roleModels', 'workspace', 'redelegate', 'model', 'engine', 'origin', 'execution', 'executionError']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const within = (root, path) => { const part = relative(root, path); return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)); };
const samePath = (first, second) => relative(first, second) === '';
const idPattern = /^[a-z][a-z0-9-]{0,47}$/;
const reservedId = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const clone = value => structuredClone(value);
const metadataKeys = ['name', 'brainName', 'description', 'capabilities'];
const updateKeys = new Set([...metadataKeys, 'model', 'parent']);
const scopedKeys = new Set([...metadataKeys, 'model', 'roleModels']);

export const normalizeOrganizationName = value => String(value ?? '').trim().normalize('NFKC').toLowerCase();

export function organizationPathLabel(nodes, id) {
  const byId = new Map((nodes ?? []).map(node => [node.id, node]));
  const names = [], seen = new Set();
  let current = byId.get(id);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name || current.id);
    current = current.parent ? byId.get(current.parent) : null;
  }
  return names.join(' / ');
}

export function assertUniqueNames(previousNodes, nextNodes) {
  const previousById = new Map((previousNodes ?? []).filter(node => node.kind !== 'worker').map(node => [node.id, node]));
  const nonWorkers = (nextNodes ?? []).filter(node => node.kind !== 'worker');
  const byNormalized = new Map();
  for (const node of nonWorkers) {
    const key = normalizeOrganizationName(node.name);
    if (!byNormalized.has(key)) byNormalized.set(key, []);
    byNormalized.get(key).push(node);
  }
  for (const node of nonWorkers) {
    const previous = previousById.get(node.id);
    const key = normalizeOrganizationName(node.name);
    if (previous && normalizeOrganizationName(previous.name) === key) continue;
    const conflict = (byNormalized.get(key) ?? []).find(other => other.id !== node.id);
    if (conflict) {
      throw new SystemControlError(409, `组织名称「${node.name}」已被「${organizationPathLabel(nonWorkers, conflict.id)}」使用`);
    }
  }
}

/** Expected management error whose status may be returned by the host's authenticated HTTP route. */
export class SystemControlError extends Error {
  constructor(status, message, options) {
    super(message, options);
    this.name = 'SystemControlError';
    this.status = status;
    if (Array.isArray(options?.blockers)) this.blockers = options.blockers;
  }
}

function text(value, name, limit, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) throw new SystemControlError(400, `${name}格式无效或超过长度限制`);
  return value.trim();
}

function modelReference(value) {
  if (value == null) throw new SystemControlError(400, '尚未配置可用模型，请先在模型设置中保存宿主模型');
  if (!object(value) || Object.keys(value).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))) {
    throw new SystemControlError(400, '只能选择宿主已有的 DSH 模型；模型凭据由宿主管理');
  }
  const provider = text(value.provider, '模型服务标识', 200), model = text(value.model, '模型标识', 200);
  if (!provider || !model) throw new SystemControlError(400, '请选择宿主已有的模型服务和模型');
  const reasoningEffort = value.reasoningEffort === undefined ? undefined : text(value.reasoningEffort, '推理强度', 80);
  if (reasoningEffort === '') throw new SystemControlError(400, '推理强度不能为空');
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}

function assertOrganizationTree(nodes) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (!byId.has('root')) throw new SystemControlError(400, '系统必须保留根实例');
  const visited = new Set(['root']);
  for (const node of nodes) {
    const path = new Set();
    let current = node;
    while (!visited.has(current.id)) {
      if (path.has(current.id)) throw new SystemControlError(400, '组织层级不能包含循环');
      path.add(current.id);
      current = byId.get(current.parent);
      if (!current) throw new SystemControlError(400, '上级实例不存在');
    }
    for (const id of path) visited.add(id);
  }
}

// Resolve existing ancestors before mkdir so a symlink cannot create directories outside the managed root.
function managedPath(root, value) {
  if (typeof value !== 'string' || value.includes('\0') || !isAbsolute(value)) throw new SystemControlError(400, '实例工作目录必须是绝对路径');
  const absolute = resolve(value);
  if (!within(root, absolute)) throw new SystemControlError(400, '实例目录必须位于当前运行服务的数据根目录内');
  const parts = relative(root, absolute).split(sep).filter(Boolean);
  if (parts.some(part => /[<>:"|?*]/.test(part) || /[. ]$/.test(part))) throw new SystemControlError(400, '实例目录包含无效路径字符');
  const missing = [];
  let ancestor = absolute;
  while (!existsSync(ancestor)) { missing.unshift(basename(ancestor)); ancestor = dirname(ancestor); }
  if (!statSync(ancestor).isDirectory()) throw new SystemControlError(400, '实例目录指向了文件，请选择目录');
  const canonical = resolve(realpathSync(ancestor), ...missing);
  if (!within(root, canonical)) throw new SystemControlError(400, '实例目录不能通过链接指向运行数据根目录之外');
  return canonical;
}

function isMatchingCopySeedFile(filePath, instanceId, requestId) {
  try {
    const parsed = CopySeedSchema.safeParse(JSON.parse(readFileSync(filePath, 'utf8')));
    return parsed.success && parsed.data.instanceId === instanceId && parsed.data.requestId === requestId;
  } catch {
    return false;
  }
}

function copySkillsTree(sourceWorkspace, targetWorkspace, expectedDigest) {
  const changed = () => new SystemControlError(409, '源组织技能文件在复制期间已变化，请重新预演后再复制');
  const scan = scanWorkspaceSkills(sourceWorkspace);
  if (scan.digest !== expectedDigest) throw changed();
  if (!scan.exists) return;
  const targetDsh = join(targetWorkspace, '.dsh');
  const targetSkills = join(targetDsh, 'skills');
  const tempSkills = join(targetDsh, `.skills-${randomUUID()}.tmp`);
  mkdirSync(tempSkills, { recursive: true });
  try {
    for (const file of scan.files) {
      const srcFile = join(sourceWorkspace, '.dsh', 'skills', ...file.relPath.split('/'));
      const dstFile = join(tempSkills, ...file.relPath.split('/'));
      mkdirSync(dirname(dstFile), { recursive: true });
      try { copyFileSync(srcFile, dstFile); }
      catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw changed();
        throw error;
      }
    }
    // A source file can change after its scan. Check the bytes that will
    // actually be installed while the tree is still private to this copy.
    if (scanSkillsDirectory(tempSkills).digest !== expectedDigest) throw changed();
    renameSync(tempSkills, targetSkills);
  } finally {
    if (existsSync(tempSkills)) rmSync(tempSkills, { recursive: true, force: true });
  }
}

function ensureWorkspaceProjectBoundary(workspaceDir, legacyCatalog, source) {
  ensureWorkspaceBoundary(workspaceDir);
  // Older non-DSH catalog adapters recognize only .git when copying an
  // explicitly marked skill root. Preserve their discovery boundary without
  // creating a repository, copying Git settings, or invoking Git.
  if (!legacyCatalog || !source.workerSkills?.length || !existsSync(join(source.workspace, '.git'))) return;
  for (let dir = dirname(workspaceDir); dirname(dir) !== dir; dir = dirname(dir)) {
    if (!existsSync(join(dir, '.git'))) continue;
    mkdirSync(join(workspaceDir, '.git'));
    writeFileSync(join(workspaceDir, '.git', 'HEAD'), WORKSPACE_MARKER + '\n', { mode: 0o600, flag: 'wx' });
    return;
  }
}

// Inspect the same sealed preset used by the real Worker. The daily chat
// preset has its own skill search policy and must never inspect an org cwd.
async function managedCatalog(ctx, workspace, skillDirectory, modelVerification, signal) {
  const agentPresets = { async mount(scope, id) {
    await ctx.agentPresets.mount(scope, id);
    signal?.throwIfAborted();
    // The temporary Agent owns the provider. Use DSH's normal registry for
    // precedence, invocation policy, discovery errors and scope disposal.
    const registry = scope.get?.('skills');
    if (typeof registry?.registerProvider !== 'function') throw skillCatalogUnavailable();
    registry.registerProvider(control => organizationSkillProvider(scope, control, { workspace, skillDirectory, includeRoleSkills: true }, false));
  } };
  return workerCatalog({ agents: ctx.agents, agentPresets }, skillDirectory, workspace, 'dsh-superagent-worker', !!modelVerification, signal);
}

function retryablePreflight(error) {
  if (error?.catalog?.aborted || error?.catalog?.timedOut) return false;
  const cause = error?.cause ?? error;
  if (['TimeoutError', 'AbortError'].includes(cause?.name) || ['ABORT_ERR', 'ETIMEDOUT'].includes(cause?.code)) return false;
  return error?.code === 'INCOMPLETE_SKILL_CATALOG' || /技能目录尚未完整读取|正在启动或停止|正在重启或切换状态/.test(cause?.message)
    || ['Instance must be fully stopped for offline management', 'Instance changed while managing configuration',
      'Runtime configuration is changing or closing'].includes(cause?.message);
}

async function retryPreflight(operation, run) {
  for (operation.attempt = 1; ; operation.attempt++) {
    try { return await run(); }
    catch (error) {
      if (operation.attempt >= 3 || operation.step !== 'checkExecution' ||
          error === operation.callerCheckError || !retryablePreflight(error)) throw error;
      await delay(100);
    }
  }
}

function recordRecoveryFailure(manager, item, operation, error) {
  const cause = error?.cause ?? error, catalog = error?.catalog;
  const code = cause?.code ?? error?.status;
  const detail = {
    trigger: operation.trigger, step: operation.step, attempt: operation.attempt,
    message: redactServerLog(cause?.message ?? String(cause)),
    code: typeof code === 'number' ? code : code == null ? null : redactServerLog(code),
    ...(catalog && { catalog: {
      complete: typeof catalog.complete === 'boolean' ? catalog.complete : null,
      attempts: Number.isSafeInteger(catalog.attempts) ? catalog.attempts : null,
      timedOut: catalog.timedOut === true, aborted: catalog.aborted === true,
    } }),
  };
  console.error('[system] organization recovery failed:', { instanceId: operation.instanceId, ...detail });
  if (!item) return; // A read-only verification owner cannot append lifecycle records.
  // A later successful start clears item.error. Preserve the original failure
  // with the existing per-organization lifecycle, even for a transient retry.
  try { manager.event(item, 'recovery-failed', detail); }
  catch (writeError) { console.error('[system] recovery log unavailable:', redactServerLog(writeError.message)); }
}

// A parent can wake a previously idle organization and finish after the wake
// has already left the action table. Retain each result until final verification.
class RecoveryRound {
  wakes = [];
  observe(id, operation) {
    const { promise } = operation;
    let wake = this.wakes.find(entry => entry.id === id && entry.operation.promise === promise);
    if (!wake) {
      wake = { id, operation, result: promise.then(() => undefined, error => error) };
      this.wakes.push(wake);
    }
    return wake;
  }
  latest(id) {
    return this.wakes.findLast(wake => wake.id === id);
  }
  collect(control) {
    for (const [id, item] of control.manager.instances) {
      if (item.explicitlyStopped) continue;
      const action = control.pendingAction(id);
      if (action?.autoWake && action.promise) this.observe(id, action);
      if (item.autoWakePromise) this.observe(id, { promise: item.autoWakePromise });
    }
  }
}

function atomicConfig(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(temporary, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function rootRuntimeIntent(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value?.version === 1 && value.instanceId === 'root' && typeof value.desiredRunning === 'boolean'
      && typeof value.confirmed === 'boolean' && typeof value.at === 'string' && Number.isFinite(Date.parse(value.at))) return value;
  } catch (error) { if (error.code === 'ENOENT') return undefined; }
  // A damaged new record cannot be treated as a legacy profile with no record.
  return null;
}

function lifecycle(file, instanceId) {
  if (!existsSync(file)) return [];
  const size = statSync(file).size, length = Math.min(size, 65536), buffer = Buffer.alloc(length), fd = openSync(file, 'r');
  try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
  const lines = buffer.toString('utf8').split('\n');
  if (size > length) lines.shift();
  return lines.flatMap(line => {
    let row;
    try { row = JSON.parse(line); } catch { return []; }
    if (!object(row) || row.instanceId !== instanceId || !['start', 'ready', 'stop', 'exit', 'initialization-failed', 'startup-progress',
      'startup-ready', 'startup-blocked', 'startup-failed', 'startup-cancelling', 'startup-cancelled', 'startup-interrupted'].includes(row.event)) return [];
    return [{ at: typeof row.at === 'string' ? row.at.slice(0, 80) : null, event: row.event,
      generation: Number.isSafeInteger(row.generation) ? row.generation : null,
      pid: Number.isSafeInteger(row.pid) ? row.pid : null,
      ...(row.event.startsWith('startup-') ? {
        stage: ['process','github','sources','environment','sessions','finalizing'].includes(row.stage) ? row.stage : null,
        status: ['running','complete','skipped','blocked','failed','cancelling','cancelled','interrupted'].includes(row.status) ? row.status : null,
        elapsedMs: Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0 ? row.elapsedMs : null,
        durationMs: Number.isSafeInteger(row.durationMs) && row.durationMs >= 0 ? row.durationMs : null,
      } : {}),
      ...(row.event === 'exit' ? { code: Number.isSafeInteger(row.code) ? row.code : null,
        signal: typeof row.signal === 'string' && /^[A-Z0-9-]{1,30}$/i.test(row.signal) ? row.signal : null } : {}) }];
  }).slice(-50);
}

/** Explicitly saved local organization configuration; this owns one manager for the lifetime of its host. */
export class SystemControl {
  constructor(ctx, { rootDir, defaultModel, validateModel, capabilityCatalog, managerOptions, parentRepositoryOptions,
    modelCatalog, requiredWorkerTools, probeModel, repoRegistry, autoWakeChildren, executionHeld = false } = {}) {
    if (typeof rootDir !== 'string' || !isAbsolute(rootDir)) throw new SystemControlError(400, '运行服务的数据根目录必须是绝对路径');
    mkdirSync(rootDir, { recursive: true });
    this.rootDir = realpathSync(rootDir); this.file = join(this.rootDir, 'system-config.json');
    this.rootIntentFile = join(this.rootDir, 'root-runtime-intent.json');
    this.defaultModel = defaultModel; this.validateModel = validateModel;
    this.executionHeld = executionHeld;
    this.autoWakeChildren = Boolean(autoWakeChildren ?? managerOptions?.autoWakeChildren);
    this.legacyCatalog = !!capabilityCatalog && !ctx.agents;
    this.capabilityCatalog = capabilityCatalog && managerOptions?.preset && ctx.agents && ctx.agentPresets
      ? (directory, workspace, signal) => managedCatalog(ctx, workspace, directory, managerOptions.modelVerification, signal)
      : capabilityCatalog;
    this.catalogCache = new Map(); this.catalogRequests = new Map();
    this.repoRegistry = repoRegistry;
    this.healthInspector = new HealthInspector({
      modelCatalog: modelCatalog ?? managerOptions?.modelCatalog ?? ctx.sessionController?.modelCatalog?.bind(ctx.sessionController),
      validateModel: (model, signal) => this.checkModel(model, signal),
      capabilityCatalog: this.capabilityCatalog && ((directory, workspace) => this.catalog(directory, true, workspace)),
      requiredWorkerTools: requiredWorkerTools ?? managerOptions?.requiredWorkerTools,
      probeModel: probeModel ?? managerOptions?.probeModel ?? ctx.llm?.probeModel?.bind(ctx.llm)
        ?? (ctx.llm?.resolveModelInfo && (async ({ provider, model }, { signal }) => {
          const info = await ctx.llm.resolveModelInfo(provider, model, signal);
          return info?.provider === provider && info.id === model && info.available !== false && info.disabled !== true;
        })),
    });
    this.executionViewRequests = new Map();
    this.revision = 0; this.nodes = null; this.identities = {}; this.retiredParents = {}; this.saving = false; this.actions = new Map(); this.closing = false;
    let capabilityApplications = [];
    if (existsSync(this.file)) {
      try {
        const saved = JSON.parse(readFileSync(this.file, 'utf8'));
        if (!object(saved) || saved.version !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 1 || !object(saved.identities)) throw new Error('Invalid format');
        this.nodes = this.normalizeNodes(saved.nodes, false); this.revision = saved.revision;
        capabilityApplications = saved.capabilityApplications ?? [];
        this.identities = Object.fromEntries(Object.entries(saved.identities).map(([id, workspace]) => {
          if (!idPattern.test(id) || reservedId.test(id)) throw new Error('Invalid identity');
          return [id, this.workspace(workspace)];
        }));
        for (const node of this.nodes) if (!Object.hasOwn(this.identities, node.id) || !samePath(this.identities[node.id], node.workspace)) throw new Error('Instance identity mismatch');
        const retired = saved.retiredParents ?? {};
        if (!object(retired)) throw new Error('Invalid retired organization relationships');
        for (const [id, parent] of Object.entries(retired)) {
          if (!Object.hasOwn(this.identities, id) || this.nodes.some(node => node.id === id) || id === 'root'
            || typeof parent !== 'string' || !idPattern.test(parent)) throw new Error('Invalid retired organization relationship');
          this.retiredParents[id] = parent;
        }
      } catch (cause) { throw new SystemControlError(500, '已保存的系统配置无效，原文件已保留，请检查服务日志', { cause }); }
    }
    try { this.capabilities = new CapabilityApplications(this, capabilityApplications); }
    catch (cause) { throw new SystemControlError(500, '已保存的 Worker 设置应用记录无效，原文件已保留，请检查服务日志', { cause }); }
    this.manager = new ProcessManager(ctx, { rootDir: this.rootDir, instances: this.nodes ? this.runtimeConfig(this.nodes) : [] },
      { ...managerOptions, healthInspector: this.healthInspector, autoWakeChildren: this.autoWakeChildren, executionHeld,
        canAutoWakeTarget: id => !this.executionHeld && !this.closing && !this.saving
          && (!this.actions.has(id) || (this.actions.get(id)?.autoWake === true && !!this.actions.get(id)?.promise))
          && !this.capabilities.affected(id) && Boolean(this.nodes?.some(n => n.id === id))
          && (typeof managerOptions?.canAutoWakeTarget === 'function' ? managerOptions.canAutoWakeTarget(id) !== false : true),
        wakeTarget: (id, checkSource) => this.autoWakeInstance(id, checkSource),
        initialCapabilityHolds: this.capabilities.initialHolds(), canRecoverInstance: (id, options) => this.canRecoverInstance(id, options),
        onInstanceStarted: id => this.confirmRecoveredRoot(id) });
    this.detachPromptWorkspace = registerPromptWorkspace(this.manager);
    this.parentRepositories = new ParentRepositories(this, { subprocess: ctx.subprocess, ...parentRepositoryOptions });
    if (!executionHeld) this.cleanupOrphanCopyArtifacts();
    // Read under the manager's ownership lock, before its asynchronous recovery begins.
    this.rootIntent = rootRuntimeIntent(this.rootIntentFile);
    this.initialization = this.restoreRuntime().catch(error => {
      this.initializationError = error;
      if (this.closing || this.manager.closing || this.rootIntent?.desiredRunning === false) return;
      const root = this.manager.instances.get('root');
      if (root) { root.error = `集团自动恢复失败：${redactServerLog(error.message)}`; this.manager.record(); }
    });
  }
  canRecoverInstance(id, { manual = false } = {}) {
    if (id !== 'root') return !this.manager.instances.get(id)?.explicitlyStopped;
    // Existing restart/Worker records are already validated recovery promises.
    // Profiles predating this file must retain those promises, never infer one from a PID snapshot.
    if (this.rootIntent === undefined) return true;
    return this.rootIntent?.desiredRunning === true && (manual || this.rootIntent.confirmed === true);
  }
  saveRootIntent(desiredRunning, confirmed) {
    const intent = { version: 1, instanceId: 'root', desiredRunning, confirmed, at: new Date().toISOString() };
    atomicConfig(this.rootIntentFile, intent);
    this.rootIntent = intent;
    return intent;
  }
  confirmRecoveredRoot(id) {
    const root = this.manager.instances.get('root');
    // Only approved legacy recovery can start root without a new intent. Never
    // replace a newer stop decision or evidence of a damaged/unknown record.
    if (id === 'root' && this.rootIntent === undefined && !this.closing && !this.manager.closing
      && root?.phase === 'running' && !root.cleanupPending) this.saveRootIntent(true, true);
  }
  hasInFlightWork(id) {
    return hasRecoverableWork(this.stateDirectory(id));
  }
  assertExecutionAllowed() {
    if (this.executionHeld) throw new SystemControlError(503, '新版本正在做启动后的安全检查，请稍等几秒再操作。');
  }
  releaseExecutionHold() {
    if (this.releasing) return this.releasing;
    if (!this.executionHeld) return Promise.resolve();
    return this.releasing = (async () => {
      await this.initialization;
      if (this.closing) return;
      if (this.initializationError) throw this.initializationError;
      this.cleanupOrphanCopyArtifacts();
      await this.manager.releaseExecutionHold();
      if (this.closing) return;
      this.executionHeld = false;
      this.invalidateExecutionView();
      return this.restoreRuntime();
    })().finally(() => { this.releasing = undefined; });
  }
  restoreRuntime() {
    if (this.recoveryRound) return this.recoveryRound.promise;
    const round = this.recoveryRound = new RecoveryRound();
    return round.promise = this.recoverOrganizations(round);
  }
  async verifyHeldRoot() {
    // Retry the checks on the same read-only child. Reopening the owner or
    // reading settings through management would break the verification hold.
    const intent = this.rootIntent;
    if (this.closing || !intent?.desiredRunning || !intent.confirmed) return;
    const root = this.nodes?.find(node => node.id === 'root');
    const operation = { instanceId: 'root', trigger: 'restoreRuntime', step: 'checkExecution' };
    await this.manager.start('root', { executionHeld: true,
      verifyExecution: execution => retryPreflight(operation, async () => {
        if (this.closing || this.manager.closing || this.rootIntent !== intent || !this.executionHeld)
          throw new SystemControlError(409, '集团启动检查已中止，请重新检查运行状态。');
        try { return await this.validateExecution(root, execution); }
        catch (error) {
          recordRecoveryFailure(this.manager, undefined, operation, error);
          throw error;
        }
      }) });
  }
  async recoverOrganizations(round) {
    try {
      if (this.executionHeld) return await this.verifyHeldRoot();
      round.collect(this);
      await this.capabilities.recover();
      if (this.closing || this.manager.closing) return [];
      // Parent settings reads can queue behind lifecycle work. Never hold startup or a child wake on Git.
      this.parentRepositoryRecovery = this.parentRepositories.repairMissingCaches();
      const intent = this.rootIntent, required = await this.startRequiredOrganizations(round, intent);
      // Drain callbacks queued by the last startup or wake, even when no
      // child was originally needed. Verify and close in the final scan's turn.
      const causes = new Map();
      let settled = 0;
      do {
        round.collect(this);
        while (settled < round.wakes.length) {
          const wake = round.wakes[settled++];
          const error = await wake.result;
          // A rejected delegation alone neither requires the target nor
          // replaces an earlier failure of the organization itself.
          if (error && error === wake.operation.callerCheckError && !wake.operation.independent &&
              !this.manager.instances.get(wake.id)?.cleanupPending) continue;
          causes.set(wake.id, error);
        }
        await nextTurn();
        round.collect(this);
      } while (settled < round.wakes.length);
      if (this.closing || this.manager.closing || this.rootIntent !== intent) return [];
      return this.verifyRecoveredOrganizations(required, causes);
    } finally { this.recoveryRound = undefined; }
  }
  async startRequiredOrganizations(round, intent) {
    const byId = new Map(this.nodes?.map(item => [item.id, item]));
    const restoreRoot = byId.has('root') && intent?.desiredRunning && intent.confirmed && !this.capabilities.affected('root');
    let orderedChildren = [];
    if (restoreRoot && this.autoWakeChildren) {
      const toRestore = selectRestorableChildren({
        nodes: this.nodes,
        isExplicitlyStopped: id => this.manager.instances.get(id)?.explicitlyStopped === true,
        hasWork: id => this.hasInFlightWork(id),
        isBlocked: id => this.capabilities.affected(id) || existsSync(join(this.stateDirectory(id), COPY_SEED_FAILED_FILE)),
      });
      const depthOf = id => {
        let depth = 0, current = byId.get(id);
        const seen = new Set();
        while (current?.parent && !seen.has(current.id)) {
          seen.add(current.id);
          depth++;
          current = byId.get(current.parent);
        }
        return depth;
      };
      orderedChildren = toRestore.sort((a, b) => depthOf(b) - depthOf(a) || a.localeCompare(b));
    }
    const required = restoreRoot ? [...orderedChildren, 'root'] : [];
    for (const id of required) {
      if (this.closing || this.manager.closing || this.rootIntent !== intent || this.saving) break;
      const item = this.manager.instances.get(id);
      if (!item || item.explicitlyStopped || this.capabilities.affected(id)) continue;
      const active = this.pendingAction(id);
      let wake = round.latest(id);
      if (active?.autoWake && active.promise) {
        active.independent = true;
        wake = round.observe(id, active);
      } else if (item.autoWakePromise) {
        round.observe(id, { promise: item.autoWakePromise });
        continue;
      }
      // The action table forgets completed wakes. A required start shares the
      // latest wake's entire retry budget, even if another child awaited it.
      if (wake) {
        const error = await wake.result;
        // A caller that went away before we joined cannot cancel a required start.
        if (!error || error !== wake.operation.callerCheckError) continue;
      }
      if (item.autoWakePromise || this.pendingAction(id) || (item.phase === 'running' && !item.cleanupPending)) continue;
      const operation = this.startAutomatic(byId.get(id), item, intent);
      await round.observe(id, operation).result;
    }
    return required;
  }
  verifyRecoveredOrganizations(required, causes) {
    // A settings save may prevent a start, but cannot waive verification.
    const failed = [];
    for (const instanceId of new Set([...required, ...causes.keys()])) {
      const item = this.manager.instances.get(instanceId);
      if (item?.explicitlyStopped) continue;
      if (!this.pendingAction(instanceId)?.autoWake && item?.phase === 'running' && item.startup?.state === 'ready' && !item.cleanupPending && !item.executionHeld &&
          !item.error && !item.managementError) continue;
      const cause = item?.phase !== 'running' && causes.get(instanceId);
      const error = redactServerLog(cause?.message ? `实例自动恢复失败：${cause.message}` :
        item?.error || item?.managementError || '组织未能恢复正常运行，请检查启动日志。');
      if (item && !this.saving && item.phase !== 'running') item.error = error;
      failed.push({ instanceId, error });
    }
    if (failed.length && !this.saving) this.manager.record();
    if (causes.get('root') && this.manager.instances.get('root')?.phase !== 'running') throw causes.get('root');
    return failed;
  }
  pendingAction(id) {
    return this.actions.get(id) ?? this.automaticStarts?.get(id);
  }
  retryParentRepository(node) {
    if (this.executionHeld || this.closing || node.id === 'root' || node.kind === 'worker') return;
    // ensureCache checks the local pin and cache before contacting the parent.
    // A failed startup download must not prevent a later wake or hold a lifecycle lock.
    void this.parentRepositories.ensureCache(node.id).catch(() => {});
  }
  async autoWakeInstance(id, checkSource) {
    this.assertExecutionAllowed();
    checkSource?.();
    const existing = this.pendingAction(id);
    if (this.closing || this.saving || (existing && (!existing.autoWake || !existing.promise)) || this.capabilities.affected(id)) {
      throw new SystemControlError(409, '目标组织正在变更或启停，暂不能自动唤醒');
    }
    const node = this.nodes?.find(item => item.id === id);
    const inst = this.manager.instances.get(id);
    if (!node || !inst || inst.explicitlyStopped) {
      throw new SystemControlError(409, '目标组织不可自动唤醒');
    }
    if (existsSync(join(this.stateDirectory(id), COPY_SEED_FAILED_FILE))) {
      throw new SystemControlError(409, '复制配置未生效，暂不能自动唤醒');
    }
    const operation = existing ?? this.startAutomatic(node, inst);
    if (checkSource) operation.sourceChecks.add(checkSource);
    try {
      await operation.promise;
    } finally {
      if (checkSource) operation.sourceChecks.delete(checkSource);
    }
    checkSource?.();
  }
  startAutomatic(node, inst, intent) {
    const id = node.id;
    const operation = {
      instanceId: id,
      action: 'start',
      autoWake: true,
      independent: !!intent,
      trigger: intent ? 'restoreRuntime' : 'autoWakeInstance',
      step: 'checkExecution',
      sourceChecks: new Set(),
      callerCheckError: undefined,
      promise: null,
    };
    // Joiners share the final result across retries, but the lifecycle lock
    // belongs only to an active attempt so a save or stop can supersede it.
    this.automaticStarts ??= new Map();
    this.automaticStarts.set(id, operation);
    operation.promise = retryPreflight(operation, () => this.runAutomatic(node, inst, intent, operation))
      .finally(() => this.automaticStarts.delete(id));
    this.recoveryRound?.observe(id, operation);
    return operation;
  }
  async runAutomatic(node, inst, intent, operation) {
    const id = node.id;
    const guard = () => {
      if (this.closing || this.saving || this.manager.closing || (intent && this.rootIntent !== intent)
        || this.actions.get(id) !== operation || this.manager.instances.get(id) !== inst || !this.nodes.includes(node)
        || this.capabilities.affected(id) || inst.explicitlyStopped || existsSync(join(this.stateDirectory(id), COPY_SEED_FAILED_FILE))) {
        throw new SystemControlError(409, '自动唤醒已被保存或停止请求取代');
      }
      if (!operation.independent && operation.sourceChecks.size > 0) {
        let passed = 0, lastError;
        for (const check of operation.sourceChecks) {
          try { check(); passed++; }
          catch (error) { lastError = error; }
        }
        if (!passed) {
          operation.callerCheckError = lastError;
          throw lastError;
        }
      }
    };
    if (this.actions.has(id)) throw new SystemControlError(409, '目标组织正在变更或启停，暂不能自动唤醒');
    this.actions.set(id, operation);
    try {
      guard();
      if (inst.phase === 'running' && !inst.cleanupPending) return;
      await this.checkExecution(node, 'recovery');
      operation.step = 'start';
      guard();
      if (!intent) this.retryParentRepository(node);
      await this.manager.start(id, { guard });
    } catch (error) {
      if (!this.closing && !this.saving && !this.manager.closing && (!intent || this.rootIntent === intent)
        && !inst.explicitlyStopped && !this.capabilities.affected(id) && error !== operation.callerCheckError)
        recordRecoveryFailure(this.manager, inst, operation, error);
      throw error;
    } finally {
      this.invalidateExecutionView(id);
      if (this.actions.get(id) === operation) this.actions.delete(id);
    }
  }
  commitConfiguration({ revision, nodes, identities, capabilityApplications = this.capabilities.records }) {
    this.assertExecutionAllowed();
    const retiredParents = { ...this.retiredParents }, present = new Set(nodes.map(node => node.id));
    for (const node of this.nodes ?? []) if (!present.has(node.id)) retiredParents[node.id] = node.parent;
    for (const id of present) delete retiredParents[id];
    atomicConfig(this.file, { version: 1, revision, nodes, identities, capabilityApplications,
      ...(Object.keys(retiredParents).length ? { retiredParents } : {}) });
    this.nodes = nodes; this.identities = identities; this.revision = revision; this.retiredParents = retiredParents;
  }
  async syncSavedRepoRegistry() {
    // The organization file and its directories already belong to the saved
    // configuration. A registry failure cannot roll that durable save back.
    try { await this.manager.syncRepoRegistry(); }
    catch (cause) {
      throw new SystemControlError(503, '组织设置已保存，仓库权限暂时无法同步。请检查仓库连接后重试。', { cause });
    }
  }
  async capabilityOperation(work) {
    try { return await work(); }
    catch (error) {
      if (Number.isInteger(error.status) && error.status >= 400 && error.status < 600) throw new SystemControlError(error.status, error.message, { cause: error });
      throw error;
    }
  }
  currentDefaultModel() {
    try {
      const value = typeof this.defaultModel === 'function' ? this.defaultModel() : this.defaultModel;
      return value == null ? null : modelReference(value);
    } catch { return null; }
  }
  workspace(value, id) {
    const workspace = managedPath(this.rootDir, value === undefined || value === '' ? join(this.rootDir, 'workspaces', id) : value);
    const reserved = ['instances', 'team-provision', 'system-config.json', 'processes.json', 'root-runtime-intent.json'].map(name => join(this.rootDir, name));
    if (samePath(workspace, this.rootDir) || reserved.some(path => within(path, workspace) || within(workspace, path))) throw new SystemControlError(400, '工作目录必须与服务托管的配置和实例状态分开');
    return workspace;
  }
  stateDirectory(id) {
    const expected = join(this.rootDir, 'instances', id, 'state'), directory = managedPath(this.rootDir, expected);
    if (!samePath(directory, expected)) throw new SystemControlError(400, '服务托管的状态目录不能通过链接改指其他位置');
    return directory;
  }
  initialNodes() {
    const model = this.currentDefaultModel();
    return [{ id: 'root', parent: null, kind: 'root', name: '集团中枢', brainName: '贾维斯', description: '统一接收目标，协调交付。',
      capabilities: '', concurrency: 3, workerTools: [...tools], workspace: this.workspace('', 'root'),
      model, roleModels: { router: clone(model), worker: clone(model) }, engine: defaultEngineConfig() }];
  }
  normalizeNodes(value, useDefault = true) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 60) throw new SystemControlError(400, '系统需要一个根实例，最多支持 59 个下级实例');
    const defaultModel = useDefault ? this.currentDefaultModel() : null, ids = new Set();
    const nodes = value.map(raw => {
      if (!object(raw) || Object.keys(raw).some(key => !nodeKeys.has(key))) throw new SystemControlError(400, '实例配置包含当前运行服务不支持的字段');
      if (typeof raw.id !== 'string' || !idPattern.test(raw.id) || reservedId.test(raw.id) || ids.has(raw.id)) throw new SystemControlError(400, '实例标识无效或重复');
      ids.add(raw.id);
      const root = raw.id === 'root';
      if (raw.kind !== (root ? 'root' : 'instance') || (root ? raw.parent !== null : typeof raw.parent !== 'string' || !idPattern.test(raw.parent))) {
        throw new SystemControlError(400, '根实例必须无上级，其他实例必须指定有效的上级实例');
      }
      // Accept the retired field from saved configurations and older clients without treating it as policy.
      if (raw.redelegate !== undefined && typeof raw.redelegate !== 'boolean') throw new SystemControlError(400, '旧版委派配置格式无效');
      const name = text(raw.name, '组织名称', 200), brainName = text(raw.brainName, '大脑名称', 200, '贾维斯');
      if (!name || !brainName) throw new SystemControlError(400, '组织名称和大脑名称不能为空');
      if (!name.isWellFormed() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw new SystemControlError(400, '请使用单行组织名称，去掉换行符或无效字符。');
      const concurrency = raw.concurrency === undefined ? 3 : raw.concurrency;
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new SystemControlError(400, '实例任务并发上限必须是 1–16 的整数');
      const workerTools = raw.workerTools === undefined ? tools : raw.workerTools;
      if (!Array.isArray(workerTools) || workerTools.some(tool => !WORKER_TOOL_NAMES.includes(tool))) throw new SystemControlError(400, '包含未接入的 Worker 工具');
      const roleModels = raw.roleModels ?? {};
      if (!object(roleModels) || Object.keys(roleModels).some(role => !['worker', 'router'].includes(role))) throw new SystemControlError(400, '模型角色无效');
      const skillResult = WorkerSkillsSchema.safeParse(raw.workerSkills ?? []);
      if (!skillResult.success) throw new SystemControlError(400, 'Worker 技能选择无效');
      const model = modelReference(raw.model ?? defaultModel), previous = this.nodes?.find(node => node.id === raw.id);
      let engine;
      try { engine = normalizeEngineConfig(raw.engine ?? previous?.engine); }
      catch { throw new SystemControlError(400, '任务引擎提示词格式无效，每段最多 20000 字符'); }
      // Resolve legacy inheritance once; later brain edits and older clients cannot change other roles implicitly.
      const independentModels = Object.fromEntries(['router', 'worker'].map(role => [role,
        modelReference(Object.hasOwn(roleModels, role) ? roleModels[role] : previous?.roleModels?.[role] ?? previous?.model ?? model)]));
      let origin;
      if (raw.origin !== undefined) {
        if (!object(raw.origin) || Object.keys(raw.origin).some(k => !['kind', 'requestId', 'sourceId'].includes(k))
          || raw.origin.kind !== 'copy' || typeof raw.origin.requestId !== 'string' || !raw.origin.requestId.trim()
          || raw.origin.requestId.length > 120 || typeof raw.origin.sourceId !== 'string' || !idPattern.test(raw.origin.sourceId)) {
          throw new SystemControlError(400, '组织复制来源元数据格式无效');
        }
        origin = { kind: 'copy', requestId: raw.origin.requestId.trim(), sourceId: raw.origin.sourceId };
      }
      return { id: raw.id, parent: raw.parent, kind: root ? 'root' : 'instance', name, brainName,
        description: text(raw.description, '职责说明', 1600), capabilities: text(raw.capabilities, '能力标签', 300), concurrency,
        workerTools: [...new Set(workerTools)], workspace: this.workspace(raw.workspace, raw.id),
        model, roleModels: independentModels, engine,
        ...(raw.workerSkills ? { workerSkills: [...new Set(skillResult.data)] } : {}),
        ...(origin ? { origin } : {}) };
    });
    assertOrganizationTree(nodes);
    for (const node of nodes) this.stateDirectory(node.id);
    for (let first = 0; first < nodes.length; first++) for (let second = first + 1; second < nodes.length; second++) {
      if (within(nodes[first].workspace, nodes[second].workspace) || within(nodes[second].workspace, nodes[first].workspace)) throw new SystemControlError(400, '不同实例的工作目录不能相同或互相包含');
    }
    return nodes.sort((a, b) => a.id === 'root' ? -1 : b.id === 'root' ? 1 : a.id.localeCompare(b.id));
  }
  organizationRoleContext(node, nodes, topologyRevision) {
    const parentInstance = nodes.find(parent => parent.id === node.parent);
    // The organization graph supplies names, never a repository grant. Each
    // task resolves its own channel and repository permissions independently.
    return buildRoleContext({ instanceId: node.id, organizationName: node.name, topologyRevision,
      parentInstanceId: node.parent, parentName: parentInstance?.name ?? null,
      childNodes: nodes.filter(child => child.parent === node.id).map(({ id, name, parent }) => ({ id, name, parent, topologyRevision })),
      repoRole: 'none', channelProfile: node.parent ? 'internal_delegation' : 'standalone' });
  }
  runtimeConfig(nodes, topologyRevision = this.revision) {
    return nodes.map(node => {
      const roleContext = this.organizationRoleContext(node, nodes, topologyRevision);
      return { instanceId: roleContext.instanceId, organizationName: roleContext.organizationName, brainName: node.brainName,
        roleContext, topologyRevision,
        description: [node.description || node.name, node.capabilities && `能力标签：${node.capabilities}`].filter(Boolean).join('\n'),
        stateDir: this.stateDirectory(node.id), workspace: node.workspace, engine: clone(node.engine), model: { ...node.model }, roleModels: clone(node.roleModels ?? {}), workerSkills: [...node.workerSkills ?? []], workerTools: [...node.workerTools], maxWorkers: node.concurrency,
        children: roleContext.childNodes.map(child => child.id), parents: roleContext.parentInstanceId ? [roleContext.parentInstanceId] : [] };
    });
  }
  assertRevision(revision) {
    this.assertExecutionAllowed();
    if (!Number.isSafeInteger(revision) || revision !== this.revision) throw new SystemControlError(409, '系统配置已更新，请重新读取后再保存或操作实例');
    if (this.closing) throw new SystemControlError(503, '系统管理服务正在关闭');
  }
  async checkModel(model, signal) {
    signal?.throwIfAborted();
    if (this.validateModel) {
      try {
        const available = await this.validateModel(clone(model), signal);
        signal?.throwIfAborted();
        if (available === false || available?.ok === false) throw new SystemControlError(400, '所选模型暂时不可用，请换一个模型。');
      } catch (cause) {
        signal?.throwIfAborted();
        if (cause instanceof SystemControlError) throw cause;
        throw new SystemControlError(400, '当前无法使用所选模型或思考级别，请检查模型设置。', { cause });
      }
    } else if (JSON.stringify(model) !== JSON.stringify(this.currentDefaultModel())) {
      throw new SystemControlError(400, '当前仅能选择助手已保存的宿主模型');
    }
  }
  /** Saved ownership and observed Router availability, without opening settings or changing an owner's catalog. */
  async organizationDirectory() {
    const nodes = this.nodes, revision = this.revision, rootId = 'root', manager = this.manager;
    if (!nodes) return { configured: false, revision, rootId, organizations: [] };
    const source = manager.instances.get(rootId), generation = source?.generation;
    const owners = new Map([...manager.instances].map(([id, item]) => [id, { item, generation: item.generation, peer: item.peer }]));
    let catalog;
    if (!this.executionHeld && source && Number.isSafeInteger(generation) && generation > 0 && ['starting', 'running'].includes(source.phase) && !manager.closing) {
      try { catalog = await manager.delegationCatalog(source, generation, { recordMetadata: false }); }
      catch { /* Keep saved organizations visible when current admission cannot be confirmed. */ }
    }
    if (nodes !== this.nodes || revision !== this.revision) throw new SystemControlError(409, '组织配置已更新，请重新查询组织目录');
    const currentSource = manager.instances.get(rootId);
    const sourceActive = currentSource && ['starting', 'running'].includes(currentSource.phase) && !manager.closing;
    const verified = catalog && sourceActive && currentSource === source && currentSource.generation === generation;
    const targets = new Set((verified ? catalog.targets : currentSource?.config.delegationTargets ?? []).map(target => target.instanceId));
    const ready = new Set(verified ? catalog.readyInstanceIds : []);
    return { configured: true, revision, rootId, organizations: nodes.map(node => {
      const item = manager.instances.get(node.id), owner = owners.get(node.id), candidate = targets.has(node.id);
      // A peer may have confirmed early while another readiness call was still pending.
      const sameOwner = item && item === owner?.item && item.generation === owner.generation && item.peer === owner.peer;
      const activatable = ready.has(node.id) && sameOwner && item.phase === 'stopped' && manager.isActivatableTarget(currentSource, item);
      const available = ready.has(node.id) && sameOwner && ((item.phase === 'running' && !item.cleanupPending && !manager.capabilityHolds.has(node.id)) || activatable);
      let status;
      if (node.id === rootId) status = 'self';
      else if (!currentSource) status = 'unknown';
      else if (!candidate) status = 'not-target';
      else if (!sourceActive) status = 'source-unavailable';
      else if (!verified || !item) status = 'unknown';
      else if (available) status = activatable ? 'auto-wake' : 'ready';
      else if (item.phase === 'running' && !sameOwner) status = 'unknown';
      else status = 'unavailable';
      return { id: node.id, parentId: node.parent, name: node.name, brainName: node.brainName,
        description: node.description, capabilities: node.capabilities, phase: item?.phase ?? 'unknown',
        ...(node.origin ? { origin: clone(node.origin) } : {}),
        routing: { candidate, available: Boolean(available), status } };
    }) };
  }
  // Only trust an initialized Store paired with this organization and its workspace.
  // Any uncertainty is resolved by the original management owner, never by a seed.
  savedExecution(node) {
    const dir = this.stateDirectory(node.id);
    try {
      const item = this.manager.instances.get(node.id);
      if (!item || !samePath(item.config.stateDir, dir) || !samePath(item.config.workspace, node.workspace)) return;
      if (item.phase === 'stopped') return this.manager.inspectStopped(item);
      if (item.phase !== 'running' || item.cleanupPending || this.manager.closing || this.manager.reconfiguring) return;
      // Adopted stores require the owner's original Gateway and Session checks.
      const identity = { deploymentId: node.id, principalId: 'local-user' };
      return readExecutionSummary(dir, identity, { workspace: item.config.workspace, engine: item.config.engine });
    } catch { return undefined; }
  }
  async get({ view, onExecution } = {}) {
    const nodes = this.nodes ?? this.initialNodes();
    const runtime = this.manager.workspaceRuntime;
    // A topology read may inspect an open hub. It must never initialize a
    // project database or run reconciliation just to show an organization.
    let hub = runtime?.workspaceHub;
    if (!hub && view !== 'topology' && !this.executionHeld && typeof runtime?.openWorkspaceHub === 'function' &&
      (!runtime.workspaceDataRoot || existsSync(join(runtime.workspaceDataRoot, 'hub.sqlite')))) hub = runtime.openWorkspaceHub();
    const snapshot = { available: true, revision: this.revision, configured: this.nodes !== null, rootId: 'root',
      nodes: clone(nodes), defaults: { model: this.currentDefaultModel(), workerTools: [...tools], engine: defaultEngineConfig() },
      teamProvisions: readTeamProvisions(this.rootDir),
      workspaceTrash: hub?.db?.isOpen
        ? new WorkspaceReclaimer({ db: hub.db, dataRoot: hub.dataRoot, stateDir: this.rootDir }).list() : [],
      catalogs: {}, runtime: this.manager.status() };
    // The graph needs saved organization identities and live process state, not management-owner startup or skill discovery.
    if (view === 'topology') return { ...snapshot, view: 'topology' };
    // Publish confirmed settings independently of slow management owners and tool
    // discovery. Keep the original management path for migrations and missing data.
    const confirmed = new Map();
    if (onExecution && snapshot.configured) {
      for (const node of snapshot.nodes) {
        const execution = this.savedExecution(node);
        if (execution) {
          confirmed.set(node.id, execution);
          onExecution({ revision: snapshot.revision, instanceId: node.id, execution });
        }
      }
    }
    // Keep owner starts bounded, but let each free slot take the next organization.
    // Catalog enumeration cannot delay a model, even on the legacy owner path.
    const mapNodes = async project => {
      const results = new Array(snapshot.nodes.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, results.length) }, async () => {
        while (next < results.length) {
          const index = next++;
          results[index] = await project(snapshot.nodes[index], index);
        }
      }));
      return results;
    };
    const settings = await mapNodes(async node => {
      const execution = confirmed.get(node.id);
      if (execution) return { execution };
      const view = await this.executionView(node, { revision: snapshot.revision });
      onExecution?.({ revision: snapshot.revision, instanceId: node.id, ...view });
      return view;
    });
    const projected = await mapNodes(async (node, index) => {
      const view = settings[index];
      let catalog;
      if (this.capabilityCatalog && !this.executionHeld) {
        try {
          if (view.executionError) throw new Error(view.executionError);
          catalog = await this.catalog(view.execution?.directory ?? node.workspace, false, node.workspace);
        } catch { catalog = { tools: [], skills: [], complete: false, error: '暂时无法读取当前执行目录的工具与技能，请重新连接后再试。' }; }
      }
      return { node: { ...node, ...view }, catalog };
    });
    return { ...snapshot, nodes: projected.map(item => item.node),
      catalogs: Object.fromEntries(projected.filter(item => item.catalog).map(item => [item.node.id, item.catalog])), runtime: this.manager.status() };
  }
  /** The original versioned settings remain the only authority after first initialization. */
  invalidateExecutionView(id) {
    if (id === undefined) {
      this.executionViewRequests.clear();
      return;
    }
    for (const key of this.executionViewRequests.keys()) if (key.startsWith(id + ':')) this.executionViewRequests.delete(key);
  }
  async executionView(node, { inspection = true, revision = this.revision, purpose = inspection ? 'inspection' : 'validation' } = {}) {
    if (!this.nodes || !existsSync(join(this.stateDirectory(node.id), 'orchestrator.sqlite'))) {
      return { execution: null };
    }
    if (this.executionHeld) {
      const item = this.manager.instances.get(node.id);
      const execution = item?.verification?.execution ? clone(item.verification.execution) : this.savedExecution(node);
      return execution ? { execution } : { execution: null, executionError: '任务引擎设置暂未同步，请重新读取。' };
    }
    // A sleeping owner's committed Store is sufficient for display. Keep writes,
    // validation, adoption, pending migrations and uncertain snapshots on the owner path.
    // A concurrent inspection may already have read the store before the daily
    // session discovered an unfinished job. Do not join that earlier request.
    const item = this.manager.instances.get(node.id);
    if (inspection && item?.phase === 'stopped' && !this.manager.participantAllowsInspection(item)) inspection = false;
    const key = [node.id, revision, inspection, purpose].join(':');
    let pending = this.executionViewRequests.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          if (inspection && revision === this.revision && this.manager.instances.get(node.id)?.phase === 'stopped') {
            const execution = this.savedExecution(node);
            if (execution) return { execution };
          }
          const response = await this.manager.management(node.id, { method: 'GET', path: 'settings' },
            { inspection: false, revision, purpose });
          const value = response.body, executor = value?.blocks?.executor, evaluation = value?.blocks?.eval;
          if (response.status !== 200 && purpose === 'recovery') {
            throw Object.assign(new Error(value?.error ?? 'Incomplete original settings'), { code: value?.code ?? response.status });
          }
          if (response.status !== 200 || !Number.isSafeInteger(executor?.value?.maxWorkers) || executor.value.maxWorkers < 1 || !evaluation || typeof value.environment?.root !== 'string') throw new Error('Incomplete original settings');
          return { execution: { evalModel: clone(evaluation.value.model), workerModel: clone(executor.value.model), maxWorkers: executor.value.maxWorkers,
            directory: value.environment.root, revisions: { eval: evaluation.revision, executor: executor.revision } } };
        } catch (cause) {
          if (purpose === 'recovery') throw new SystemControlError(503, '任务引擎设置暂未同步，请重新读取。', { cause });
          return { execution: null, executionError: '任务引擎设置暂未同步，请重新读取。' };
        }
      })();
      this.executionViewRequests.set(key, pending);
      try { return clone(await pending); }
      finally { if (this.executionViewRequests.get(key) === pending) this.executionViewRequests.delete(key); }
    }
    return clone(await pending);
  }
  async workerCapabilities(id) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.revision;
      const value = await this.workerCapabilitiesSnapshot(id);
      if (revision === this.revision) return value;
    }
    throw new SystemControlError(503, 'Worker 设置正在应用，请稍后重新读取');
  }
  async workerCapabilitiesSnapshot(id) {
    const node = this.nodes?.find(item => item.id === id);
    if (!node) throw new SystemControlError(404, '请先保存当前组织');
    const view = await this.executionView(node, { inspection: false, purpose: 'capabilities' });
    if (view.executionError && !this.capabilities.affected(id)) throw new SystemControlError(503, view.executionError);
    const catalog = view.executionError ? { tools: [], skills: [], complete: false, error: view.executionError }
      : this.capabilityCatalog ? await this.catalog(view.execution?.directory ?? node.workspace, false, node.workspace)
      : { tools: [], skills: [], complete: false, error: '暂时无法读取当前组织的工具与技能，请重试。' };
    const application = await this.capabilities.view(id);
    const current = this.nodes.find(item => item.id === id), pending = this.capabilities.pending(id);
    return { revision: this.revision, tools: [...pending?.tools ?? current.workerTools], skills: [...pending?.skills ?? current.workerSkills ?? []],
      applied: { tools: [...current.workerTools], skills: [...current.workerSkills ?? []] },
      effective: effectiveWorkerTools(current.workerTools), catalog: clone(catalog), ...(application ? { application } : {}) };
  }
  /** Scoped management delegates original Superagent operations to the process that owns this organization. */
  async management(id, request, options = {}) {
    this.assertExecutionAllowed();
    await this.initialization;
    options.signal?.throwIfAborted();
    if (this.closing) throw new SystemControlError(503, '组织管理服务正在关闭');
    const node = this.nodes?.find(item => item.id === id);
    if (!node) throw new SystemControlError(404, '请先保存当前组织');
    if (request.path === 'parent-repository') {
      try {
        if (request.method === 'GET') return { status: 200, body: await this.parentRepositories.get(id) };
        if (request.method === 'PUT') {
          this.invalidateExecutionView(id);
          return { status: 200, body: await this.parentRepositories.put(id, request.body) };
        }
        throw new ParentRepositoryError(405, '上级仓库选择仅支持读取和保存');
      } catch (error) {
        if (error instanceof ParentRepositoryError) throw new SystemControlError(error.status, error.message);
        throw error;
      }
    }
    if (request.path === 'worker-capabilities') {
      if (request.method === 'GET') return { status: 200, body: await this.workerCapabilities(id) };
      if (request.method === 'PUT') {
        const input = request.body;
        if (!object(input) || Object.keys(input).some(key => !['revision', 'tools', 'skills'].includes(key))
          || !Array.isArray(input.tools) || !Array.isArray(input.skills)) throw new SystemControlError(400, 'Worker 工具与技能设置格式无效');
        this.assertRevision(input.revision);
        this.invalidateExecutionView(id);
        await this.capabilityOperation(() => this.capabilities.save(id, input, options));
        options.signal?.throwIfAborted();
        const body = await this.workerCapabilities(id);
        options.signal?.throwIfAborted();
        return { status: 200, body };
      }
    }
    if (request.path === 'worker-capabilities/application' && request.method === 'POST') {
      const input = request.body;
      if (!object(input) || Object.keys(input).some(key => !['revision', 'applicationId', 'action', 'confirmation'].includes(key))
        || typeof input.applicationId !== 'string' || !['cancel', 'retry', 'apply-now'].includes(input.action)
        || input.confirmation !== undefined && typeof input.confirmation !== 'string') throw new SystemControlError(400, 'Worker 设置应用请求格式无效');
      this.invalidateExecutionView(id);
      await this.capabilityOperation(() => this.capabilities.action(id, input));
      return { status: 200, body: await this.workerCapabilities(id) };
    }
    if (String(request.path ?? '').split('?')[0].replace(/\/+$/, '') === 'copy-source') {
      throw new SystemControlError(404, '未找到此管理操作');
    }
    return this.forwardManagement(id, request, options);
  }
  async forwardManagement(id, request, { signal, expectedOrgRevision = request?.systemRevision } = {}) {
    const mutating = Boolean(request?.method && !['GET', 'HEAD'].includes(String(request.method).toUpperCase()));
    const guard = expectedOrgRevision === undefined ? undefined : () => {
      if (this.revision !== expectedOrgRevision) throw new SystemControlError(409, '组织配置版本已变化，请刷新后再试');
    };
    signal?.throwIfAborted();
    guard?.();
    if (mutating) this.invalidateExecutionView(id);
    try {
      return await this.manager.management(id, request, { revision: this.revision, signal, guard,
        ...(request?.revisionScope === 'settings' && { inspection: false, purpose: 'settings-with-revision' }) });
    } catch (error) {
      // IPC errors carry text only. Propagate the original cancellation to the caller.
      signal?.throwIfAborted();
      if (error instanceof SystemControlError) throw error;
      if (error?.message === 'Instance must be fully stopped for offline management') {
        const current = this.manager.lifecycleState?.(id) ?? this.manager.status?.().instances?.find(item => item.instanceId === id);
        if (current?.phase === 'failed' || current?.cleanupPending) {
          throw new SystemControlError(503, '实例启动失败或待清理，请前往「部署与运行」查看失败原因或重启实例');
        }
        throw new SystemControlError(503, '实例正在启动或停止，请稍候重试');
      }
      if (error?.message === 'Instance changed while managing configuration'
        || error?.message === 'Runtime configuration is changing or closing') {
        throw new SystemControlError(503, '实例正在重启或切换状态，请稍候重试');
      }
      throw error;
    } finally {
      if (mutating) this.invalidateExecutionView(id);
    }
  }
  async readCopySourceSnapshot(id, signal) {
    if (!existsSync(join(this.stateDirectory(id), 'orchestrator.sqlite'))) return null;
    const response = await this.forwardManagement(id, { method: 'GET', path: 'copy-source' }, { signal });
    signal?.throwIfAborted();
    if (response.status !== 200) {
      throw new SystemControlError(response.status || 503, response.body?.error || '暂时无法读取源组织配置');
    }
    return response.body;
  }
  async collectCopySourceState(sourceId, includeDescendants = true, parentId, signal) {
    await this.initialization;
    signal?.throwIfAborted();
    if (this.closing) throw new SystemControlError(503, '组织管理服务正在关闭');
    if (!this.nodes) throw new SystemControlError(404, '尚未配置系统组织');
    const sourceNode = this.nodes.find(node => node.id === sourceId);
    if (!sourceNode || sourceNode.kind === 'worker') throw new SystemControlError(404, '未找到需要复制的源组织');
    if (sourceNode.kind === 'root' || sourceNode.id === 'root') throw new SystemControlError(400, '不能复制集团中枢');
    const targetParentId = parentId === undefined ? sourceNode.parent : parentId;
    const targetParentNode = typeof targetParentId === 'string' ? this.nodes.find(node => node.id === targetParentId) : undefined;
    if (!targetParentNode || targetParentNode.kind === 'worker') throw new SystemControlError(400, '指定的目标上级组织无效');
    const subtree = collectSubtreeNodes(this.nodes, sourceId, includeDescendants);
    const cache = new Map();
    const loadCopySource = async id => {
      if (!cache.has(id)) cache.set(id, await this.readCopySourceSnapshot(id, signal));
      signal?.throwIfAborted();
      return cache.get(id);
    };
    const unitEntries = [];
    for (let offset = 0; offset < subtree.length; offset += 4) {
      const batch = await Promise.all(subtree.slice(offset, offset + 4).map(async node => {
        const copySource = await loadCopySource(node.id);
        signal?.throwIfAborted();
        const parentRepository = readParentRepository(this.stateDirectory(node.id));
        const skills = scanWorkspaceSkills(node.workspace);
        return [node.id, { copySource, parentRepository, skills }];
      }));
      signal?.throwIfAborted();
      unitEntries.push(...batch);
    }
    const parentCopySource = await loadCopySource(targetParentId);
    signal?.throwIfAborted();
    const parentGithub = parentCopySource?.settings?.sources?.github;
    const externalParentGithub = parentGithub ? {
      enabled: parentGithub.enabled === true,
      repository: typeof parentGithub.config?.repository === 'string' && parentGithub.config.repository.trim() ? parentGithub.config.repository.trim() : null,
      hasCli: typeof parentGithub.config?.cli === 'string' && Boolean(parentGithub.config.cli.trim()),
    } : null;
    const defaultWorkspaces = Object.fromEntries(subtree.map(node => [node.id, this.workspace('', node.id)]));
    return {
      nodes: clone(this.nodes),
      defaultWorkspaces,
      units: Object.fromEntries(unitEntries),
      externalParentGithub,
    };
  }
  async copyContext(sourceId, includeDescendants = true) {
    const sourceState = await this.collectCopySourceState(sourceId, includeDescendants !== false);
    const subtree = collectSubtreeNodes(sourceState.nodes, sourceId, includeDescendants !== false);
    const repositories = [];
    const seenRepos = new Set();
    const units = subtree.map(node => {
      const unitState = sourceState.units[node.id];
      const repo = unitState?.copySource?.settings?.sources?.github?.config?.repository?.trim() || '';
      if (repo && !seenRepos.has(repo)) { seenRepos.add(repo); repositories.push(repo); }
      return {
        sourceId: node.id,
        parentId: node.parent,
        name: node.name,
        hasGithub: Boolean(repo),
        repository: repo || null,
        hasParentRepository: Boolean(unitState?.parentRepository?.selected),
      };
    });
    return {
      available: true,
      revision: this.revision,
      source: sourceId,
      defaultParent: subtree[0]?.parent ?? 'root',
      repositories,
      units,
    };
  }
  cleanupOrphanCopyArtifacts() {
    const instancesRoot = join(this.rootDir, 'instances');
    if (!existsSync(instancesRoot)) return;
    const activeIds = new Set((this.nodes ?? []).map(node => node.id));
    let entries;
    try { entries = readdirSync(instancesRoot, { withFileTypes: true }); }
    catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      if (!idPattern.test(id) || activeIds.has(id) || Object.hasOwn(this.identities, id) || Object.hasOwn(this.retiredParents, id)) continue;
      const instanceDir = join(instancesRoot, id);
      let topEntries;
      try { topEntries = readdirSync(instanceDir); }
      catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
      if (topEntries.some(name => name !== 'state')) continue;
      const stateDir = join(instanceDir, 'state');
      let stateEntries;
      try { stateEntries = readdirSync(stateDir); }
      catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
      if (!stateEntries.length) continue;
      const onlyCopySeed = stateEntries.every(name =>
        name === COPY_SEED_FILE || (name.startsWith(`${COPY_SEED_FILE}.`) && name.endsWith('.tmp')));
      if (!onlyCopySeed) continue;
      rmSync(instanceDir, { recursive: true, force: true });
      const workspaceDir = join(this.rootDir, 'workspaces', id);
      if (existsSync(workspaceDir) && readdirSync(workspaceDir).every(name => name === '.dsh' || name === '.git' || name === WORKSPACE_MARKER)) {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    }
  }
  generateInstanceId(usedIds) {
    for (let attempt = 0; attempt < 32; attempt++) {
      const candidate = `unit-${Date.now().toString(36)}-${randomBytes(3).toString('hex').slice(0, 5)}`;
      if (idPattern.test(candidate) && !reservedId.test(candidate) && !usedIds.has(candidate)) {
        usedIds.add(candidate);
        return candidate;
      }
    }
    throw new SystemControlError(500, '无法生成唯一的组织实例标识');
  }
  async copyPlan(request, { signal } = {}) {
    signal?.throwIfAborted();
    if (!object(request)) throw new SystemControlError(400, '复制请求格式无效');
    if (request.includeDescendants !== undefined && typeof request.includeDescendants !== 'boolean') {
      throw new SystemControlError(400, 'includeDescendants 必须是布尔值');
    }
    const includeDescendants = request.includeDescendants !== false;
    const sourceState = await this.collectCopySourceState(request.source, includeDescendants, request.parent, signal);
    signal?.throwIfAborted();
    return buildCopyPlan(request, sourceState);
  }
  previewPrompts(id, input) {
    throw new SystemControlError(410, '旧五段提示词预览已停用，请进入当前组织的任务引擎 → 提示词查看原 Superagent 完整提示词。');
  }
  async catalog(directory, fresh = false, workspace = directory, signal) {
    signal?.throwIfAborted();
    const key = JSON.stringify([directory, workspace]);
    const old = this.catalogCache.get(key);
    if (!fresh && old && Date.now() - old.at < 120000) return clone(old.value);
    // Save/start validation always performs a fresh inspection; concurrent page reads may share their own in-flight scan.
    if (fresh || signal) {
      const value = await withCatalogSignal(signal, () => this.capabilityCatalog(directory, workspace, signal));
      signal?.throwIfAborted();
      this.catalogCache.set(key, { at: Date.now(), value: clone(value) });
      return value;
    }
    let request = this.catalogRequests.get(key);
    if (!request) {
      request = Promise.resolve().then(() => this.capabilityCatalog(directory, workspace));
      this.catalogRequests.set(key, request);
    }
    try {
      const value = await request;
      this.catalogCache.set(key, { at: Date.now(), value: clone(value) });
      return clone(value);
    } finally {
      if (this.catalogRequests.get(key) === request) this.catalogRequests.delete(key);
    }
  }
  async checkExecution(node, purpose = 'validation', signal) {
    signal?.throwIfAborted();
    const view = await this.executionView(node, { inspection: false, purpose });
    signal?.throwIfAborted();
    if (view.executionError) throw new SystemControlError(503, view.executionError);
    return this.validateExecution(node, view.execution, signal);
  }
  async validateExecution(node, execution, signal) {
    const roleModels = execution ? [execution.evalModel, execution.workerModel] : Object.values(node.roleModels ?? {});
    for (const model of [node.model, ...roleModels].filter(Boolean)) {
      await this.checkModel(model, signal);
      signal?.throwIfAborted();
    }
    if (!this.capabilityCatalog) {
      if (node.workerTools.some(name => !tools.includes(name)) || node.workerSkills?.length) throw new SystemControlError(400, '宿主未提供 Worker 能力目录');
      return;
    }
    const catalog = await this.catalog(execution?.directory ?? node.workspace, true, node.workspace, signal);
    signal?.throwIfAborted();
    if (typeof catalog?.complete !== 'boolean') throw skillCatalogUnavailable(catalog?.inspection?.attempts);
    if (!catalog.complete) {
      throw Object.assign(new SystemControlError(400, '技能目录尚未完整读取，请稍后再试'), {
        code: 'INCOMPLETE_SKILL_CATALOG', catalog: { ...catalog.inspection, complete: false },
      });
    }
    for (const name of node.workerTools) if (!catalog.tools.some(tool => tool.name === name && tool.available)) throw new SystemControlError(400, `Worker 工具 ${name} 在当前宿主不可用`);
    for (const name of node.workerSkills ?? []) if (!catalog.skills.some(skill => skill.name === name)) throw new SystemControlError(400, `Worker 技能 ${name} 在当前工作目录不可用`);
    return catalog;
  }
  saveNodes(input) {
    if (!object(input) || Object.keys(input).some(key => !['revision', 'nodes', 'update'].includes(key))
      || Object.hasOwn(input, 'nodes') === Object.hasOwn(input, 'update')) throw new SystemControlError(400, '系统配置请求格式无效');
    if (!Object.hasOwn(input, 'update')) return input.nodes;
    const update = input.update;
    if (!object(update) || Object.keys(update).some(key => !['id', 'changes'].includes(key))
      || typeof update.id !== 'string' || !object(update.changes)
      || Object.keys(update.changes).some(key => !updateKeys.has(key))) throw new SystemControlError(400, '组织信息更新包含不支持的字段');
    this.assertRevision(input.revision);
    const current = this.nodes?.find(node => node.id === update.id);
    if (!current) throw new SystemControlError(404, '请先保存当前组织');
    if (Object.hasOwn(update.changes, 'model')) modelReference(update.changes.model);
    // Merge on the server. A scoped edit cannot submit stale mirrors of original settings or another organization.
    return this.nodes.map(node => node.id === update.id ? { ...clone(current), ...clone(update.changes) } : clone(node));
  }
  nodeChanges(nodes) {
    return nodes.map(node => {
      const previous = this.nodes?.find(item => item.id === node.id);
      return { node, previous, keys: [...new Set([...Object.keys(previous ?? {}), ...Object.keys(node)])]
        .filter(key => !previous || !isDeepStrictEqual(previous[key], node[key])) };
    });
  }
  // Older embedded hosts can only resolve an individual selection. Restrict
  // that adapter to references the host has positively resolved, including
  // the exact effort. Never substitute it for a failing live catalog.
  async resolveSelectedModels(changes, signal, checked) {
    const groups = [];
    for (const { node, previous, keys } of changes) {
      const models = [];
      if (keys.includes('model')) models.push(node.model);
      for (const role of ['router', 'worker']) if (!isDeepStrictEqual(node.roleModels[role], previous?.roleModels[role])) models.push(node.roleModels[role]);
      for (const model of models) {
        const key = JSON.stringify(model);
        if (!checked.has(key)) {
          await this.checkModel(model, signal);
          signal?.throwIfAborted();
          checked.add(key);
          let group = groups.find(item => item.id === model.provider);
          if (!group) groups.push(group = { id: model.provider, models: [] });
          let descriptor = group.models.find(item => item.id === model.model);
          if (!descriptor) group.models.push(descriptor = { id: model.model, reasoning: { efforts: [] } });
          if (model.reasoningEffort) descriptor.reasoning.efforts.push({ id: model.reasoningEffort });
        }
      }
    }
    return { groups };
  }
  async inspectSaveHealth(nodes, signal, catalogs) {
    const changes = this.nodeChanges(nodes), checked = new Set();
    const policiesChanged = changes.some(({ previous, keys }) => !previous || keys.includes('parent') || keys.includes('workerTools'));
    const runtime = this.manager.workspaceRuntime;
    const repoRegistry = policiesChanged ? this.repoRegistry ?? runtime?.repoRegistry ?? runtime?.workspaceHub?.repoRegistry
      ?? this.manager.workspaceAllocator?.broker?.registry : undefined;
    const health = await this.healthInspector.checkSave({ nodes, previousNodes: this.nodes, signal, repoRegistry,
      // Reuse the fresh scan of the actual execution directory, which may
      // differ from the organization's working directory.
      ...(this.capabilityCatalog && { capabilityCatalog: (directory, workspace) =>
        catalogs.get(workspace) ?? this.catalog(directory, true, workspace, signal) }),
      ...(this.healthInspector.options?.modelCatalog == null && {
        modelCatalog: () => this.resolveSelectedModels(changes, signal, checked),
        validateModel: model => checked.has(JSON.stringify(model)),
      }),
    });
    signal?.throwIfAborted();
    if (!health.ok) throw new SystemControlError(400, health.message);
  }
  async saveCopy(input, { signal } = {}) {
    signal?.throwIfAborted();
    await this.initialization;
    signal?.throwIfAborted();
    this.assertRevision(input.revision);
    if (this.saving || this.actions.size) throw new SystemControlError(409, '系统配置保存或实例启停正在进行，请稍后重试');
    if (!object(input.copy) || typeof input.copy.planDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.copy.planDigest)) {
      throw new SystemControlError(400, '组织复制请求缺少有效的计划摘要');
    }
    const { planDigest, ...copyRequest } = input.copy;
    if (typeof copyRequest.requestId === 'string' && this.nodes?.some(node => node.origin?.requestId === copyRequest.requestId.trim())) {
      throw new SystemControlError(409, '该复制请求已提交，请勿重复提交');
    }
    this.saving = true;
    const stagedPaths = [];
    let committed = false;
    try {
      this.cleanupOrphanCopyArtifacts();
      const plan = await this.copyPlan(copyRequest, { signal });
      signal?.throwIfAborted();
      if (plan.digest !== planDigest) throw new SystemControlError(409, '源组织在预览后已修改，请重新预览');
      this.assertRevision(input.revision);

      const checkedModels = new Set();
      for (const unit of plan.units) {
        if (!unit.seed) continue;
        for (const model of [unit.seed.settings.eval.model, unit.seed.settings.executor.model].filter(Boolean)) {
          const key = JSON.stringify(model);
          if (!checkedModels.has(key)) {
            await this.checkModel(model, signal);
            signal?.throwIfAborted();
            checkedModels.add(key);
          }
        }
      }

      const usedIds = new Set([
        ...(this.nodes ?? []).map(node => node.id),
        ...Object.keys(this.identities),
        ...Object.keys(this.retiredParents),
      ]);
      for (const dirName of ['instances', 'workspaces']) {
        const baseDir = join(this.rootDir, dirName);
        if (!existsSync(baseDir)) continue;
        for (const entry of readdirSync(baseDir)) usedIds.add(entry);
      }

      const sourceToNew = new Map();
      for (const unit of plan.units) sourceToNew.set(unit.sourceId, this.generateInstanceId(usedIds));

      const normalizedRequestId = copyRequest.requestId.trim();
      for (const unit of plan.units) {
        const newId = sourceToNew.get(unit.sourceId);
        const stateDir = this.stateDirectory(newId);
        const workspaceDir = this.workspace('', newId);
        if (existsSync(stateDir) && readdirSync(stateDir).length > 0) {
          throw new SystemControlError(409, '新建组织的状态目录非空，无法安全写入复制配置');
        }
        signal?.throwIfAborted();
        stagedPaths.push(join(this.rootDir, 'instances', newId), workspaceDir);
        Store.ensureDirectory(stateDir);
        mkdirSync(workspaceDir, { recursive: true });
        const sourceNode = this.nodes.find(node => node.id === unit.sourceId);
        signal?.throwIfAborted();
        copySkillsTree(sourceNode.workspace, workspaceDir, unit.skillsDigest);
        ensureWorkspaceProjectBoundary(workspaceDir, this.legacyCatalog, sourceNode);
        signal?.throwIfAborted();
        if (unit.seed) {
          atomicConfig(join(stateDir, COPY_SEED_FILE), {
            version: 1,
            requestId: normalizedRequestId,
            instanceId: newId,
            digest: unit.seedDigest,
            origin: unit.seedOriginMeta,
            ...unit.seed,
          });
        }
      }

      const newNodes = plan.units.map(unit => {
        const newId = sourceToNew.get(unit.sourceId);
        const parent = unit.parentRef.kind === 'external'
          ? unit.parentRef.id
          : sourceToNew.get(unit.parentRef.sourceId);
        const { sourceId, parentRef, ...rest } = unit.node;
        return {
          ...clone(rest),
          id: newId,
          parent,
          workspace: '',
          origin: { kind: 'copy', requestId: normalizedRequestId, sourceId },
        };
      });

      const proposed = [...clone(this.nodes ?? []), ...newNodes];
      const nodes = this.normalizeNodes(proposed);
      assertUniqueNames(this.nodes ?? [], nodes);
      const identities = { ...this.identities };
      const newIdSet = new Set(sourceToNew.values());

      for (const node of nodes) {
        if (Object.hasOwn(identities, node.id) && !this.nodes?.some(current => current.id === node.id)
          && this.retiredParents[node.id] !== node.parent) {
          throw new SystemControlError(409, '已移除的组织必须先恢复到原上级，再等待旧工单结束后移动；不能借删除重加更换归属');
        }
        const stateDir = this.stateDirectory(node.id);
        const entries = existsSync(stateDir) ? readdirSync(stateDir) : [];
        const hasState = entries.length > 0;
        if (!Object.hasOwn(identities, node.id) && hasState) {
          const validStagedSeed = newIdSet.has(node.id)
            && entries.length === 1 && entries[0] === COPY_SEED_FILE
            && isMatchingCopySeedFile(join(stateDir, COPY_SEED_FILE), node.id, normalizedRequestId);
          if (!validStagedSeed) throw new SystemControlError(409, '该实例的状态目录已有未登记数据，请检查原配置，不能自动接管');
        }
        if (Object.hasOwn(identities, node.id) && !samePath(identities[node.id], node.workspace) && hasState) {
          throw new SystemControlError(409, '该实例已有持久状态，不能改指其他工作目录');
        }
        identities[node.id] = node.workspace;
      }

      const catalogs = new Map();
      for (const newId of newIdSet) {
        const node = nodes.find(node => node.id === newId);
        catalogs.set(node.workspace, await this.checkExecution(node, 'validation', signal));
        signal?.throwIfAborted();
      }
      await this.inspectSaveHealth(nodes, signal, catalogs);
      this.assertRevision(input.revision);
      const revision = this.revision + 1;
      const runtime = this.runtimeConfig(nodes, revision);
      this.capabilities.assertUnrelated(this.manager.affectedInstances(runtime), []);
      const persist = () => {
        signal?.throwIfAborted();
        this.assertRevision(input.revision);
        this.commitConfiguration({ revision, nodes, identities });
        // Once the configuration owns these directories, a late cancellation
        // must never remove them, even before reconfigureManaged resolves.
        committed = true;
      };
      signal?.throwIfAborted();
      await this.manager.reconfigureManaged(runtime, { persist, signal });
      this.invalidateExecutionView();
      await this.syncSavedRepoRegistry();
      signal?.throwIfAborted();

      const followUps = plan.followUps.map(item => {
        const instanceId = sourceToNew.get(item.sourceId);
        if (item.kind === 'select-parent-repository') {
          const parentId = item.parentRef.kind === 'external'
            ? item.parentRef.id
            : sourceToNew.get(item.parentRef.sourceId);
          return { kind: item.kind, instanceId, name: item.name, parentId, repository: item.repository };
        }
        return { kind: item.kind, instanceId, name: item.name, repository: item.repository };
      });

      const snapshot = await this.get({ view: 'topology' });
      signal?.throwIfAborted();
      return {
        ...snapshot,
        view: 'configuration',
        saved: {
          effect: 'added-stopped',
          requestId: normalizedRequestId,
          units: plan.units.map(unit => ({ sourceId: unit.sourceId, newId: sourceToNew.get(unit.sourceId), name: unit.node.name })),
          followUps,
        },
      };
    } catch (error) {
      if (!committed) {
        for (const path of stagedPaths) rmSync(path, { recursive: true, force: true });
      }
      signal?.throwIfAborted();
      if (error instanceof SystemControlError) throw error;
      if (error.status) throw new SystemControlError(error.status, error.message, { cause: error, ...(Array.isArray(error.blockers) ? { blockers: error.blockers } : {}) });
      if (/must be stopped|already in progress/.test(error.message)) throw new SystemControlError(409, '请先停止所有受本次配置变更影响的实例，并等待会话清理完成', { cause: error });
      throw new SystemControlError(500, '系统配置未能保存，已恢复原配置，请检查服务日志', { cause: error });
    } finally { this.saving = false; }
  }
  // The manager freezes the affected owners and installs the proposed links
  // before calling persist(). Recheck both revisions and all host-side work in
  // that same synchronous turn, while a throw can still restore the old graph.
  reparentFreeze(move, affected, subtree) {
    const manager = this.manager, topologyRevision = this.revision, parentRevision = manager.configurationRevision;
    const inspectIds = [...new Set([...subtree, move.previous.parent, move.node.parent])];
    const owners = new Map([...new Set([...affected, ...inspectIds])].map(id => {
      const item = manager.instance(id);
      return [id, { item, generation: item.generation, peer: item.peer, stopEpoch: item.stopEpoch }];
    }));
    const assertCurrent = () => {
      this.assertRevision(topologyRevision);
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      if (saved.revision !== topologyRevision || manager.configurationRevision !== parentRevision ||
          saved.nodes.find(node => node.id === move.node.id)?.parent !== move.previous.parent ||
          !isDeepStrictEqual(manager.instance(move.node.id).config.allowedParents, [move.node.parent]) ||
          manager.instance(move.previous.parent).config.delegationTargets.some(target => target.instanceId === move.node.id) ||
          !manager.instance(move.node.parent).config.delegationTargets.some(target => target.instanceId === move.node.id)) {
        throw new SystemControlError(409, '组织的上下级关系已经变化，请刷新后再移动。');
      }
      for (const [id, { item, generation, peer, stopEpoch }] of owners) {
        if (!manager.topologyTransitions.has(id) || manager.instances.get(id) !== item || item.generation !== generation ||
            item.peer !== peer || peer?.closed || item.stopEpoch !== stopEpoch || item.operation || item.cleanupPending) {
          throw new SystemControlError(409, '相关部门的运行状态发生变化，请稍后再移动。');
        }
        if (this.hasInFlightWork(id) || [...manager.foregroundRequests.values()].some(task => task.instanceId === id)) {
          throw new SystemControlError(409, `「${item.config.organizationName}」还有工作未完成，请等处理完再移动。`);
        }
      }
      assertWorkspaceDrained(manager, owners.keys());
    };
    return { inspectIds, assertCurrent };
  }
  async save(input, { signal, requireOwner, awaitWarmup = false } = {}) {
    this.assertExecutionAllowed();
    signal?.throwIfAborted();
    if (input?.purgeExpiredWorkspaceTrash) {
      const runtime = this.manager.workspaceRuntime;
      const guard = async () => {
        if (typeof requireOwner !== 'function' ||
            await requireOwner?.('请从当前工作区的浏览器页面清理旧目录。') === false) {
          throw new SystemControlError(403, '你没有权限清理这些旧目录。');
        }
        this.assertExecutionAllowed();
        signal?.throwIfAborted();
        if (this.closing || !runtime || runtime.closing || this.manager.workspaceRuntime !== runtime) {
          throw new SystemControlError(503, '工作目录还没准备好，请稍后再试。');
        }
        runtime.assertWriteAllowed?.();
        if (runtime.isDraining?.() || runtime.workspaceUpdatePending?.()) {
          throw new SystemControlError(409, '系统正在准备升级，请稍后再清理旧目录。');
        }
      };
      await guard();
      if (input.purgeExpiredWorkspaceTrash !== true || input.confirmedPurge !== true ||
          Object.keys(input).some(key => !['purgeExpiredWorkspaceTrash', 'confirmedPurge'].includes(key))) {
        throw new SystemControlError(400, '请在回收站确认清理已过保护期的旧目录。');
      }
      const hub = runtime.openWorkspaceHub();
      // Recheck authority after waiting for any other cleanup to release the lock.
      const reclaimer = new WorkspaceReclaimer({ db: hub.db, dataRoot: hub.dataRoot, stateDir: this.rootDir, guard });
      return reclaimer.purgeExpiredTrashQueue(Date.now());
    }
    if (input?.copy || input?.rollbackTeam) {
      // A plain copy has a single atomic publication. saveCopy removes its
      // unpublished directories on error. Leave the journal resumable for
      // retries of the same preview. A project + team requires compensation
      // across both stores and keeps the provisioner's default rollback.
      return this.capabilityOperation(() => provisionOrganizationCopy(this, input, { signal, requireOwner, awaitWarmup,
        ...(input.copy && input.teamProject === undefined && { rollbackOnFailure: false }) }));
    }
    if (input?.restoreWorkspace) return undoWorkspaceReclaim(this, input, { signal, requireOwner });
    await this.initialization;
    signal?.throwIfAborted();
    const proposed = this.saveNodes(input);
    this.assertRevision(input.revision);
    if (this.saving || this.actions.size) throw new SystemControlError(409, '系统配置保存或实例启停正在进行，请稍后重试');
    this.saving = true;
    try {
      const nodes = this.normalizeNodes(proposed), identities = { ...this.identities }, changes = this.nodeChanges(nodes);
      assertUniqueNames(this.nodes ?? [], nodes);
      const moving = changes.filter(({ node, previous }) => previous && node.parent !== previous.parent);
      // Only the explicit current-organization update can enter the move admission boundary.
      if (moving.length && (!input.update || moving.length !== 1 || moving[0].node.id !== input.update.id)) {
        throw new SystemControlError(409, '更换已有组织的上级请在该组织的信息中保存，等待旧工单结束后再移动');
      }
      if (moving.length && changes.some(change => change.keys.some(key => ![...metadataKeys, 'parent'].includes(key)))) {
        throw new SystemControlError(400, '移动组织时请单独保存上级与组织信息，模型及执行配置另行保存');
      }
      const scoped = this.nodes?.length === nodes.length && changes.every(change => change.previous && change.keys.every(key => scopedKeys.has(key)));
      for (const node of nodes) {
        if (Object.hasOwn(identities, node.id) && !this.nodes?.some(current => current.id === node.id)
          && this.retiredParents[node.id] !== node.parent) throw new SystemControlError(409, '已移除的组织必须先恢复到原上级，再等待旧工单结束后移动；不能借删除重加更换归属');
        const stateDir = this.stateDirectory(node.id), hasState = existsSync(stateDir) && readdirSync(stateDir).length > 0;
        if (!Object.hasOwn(identities, node.id) && hasState) throw new SystemControlError(409, '该实例的状态目录已有未登记数据，请检查原配置，不能自动接管');
        if (Object.hasOwn(identities, node.id) && !samePath(identities[node.id], node.workspace) && hasState) {
          throw new SystemControlError(409, '该实例已有持久状态，不能改指其他工作目录');
        }
        identities[node.id] = node.workspace;
      }
      // Select validation from the normalized difference, never a caller's claimed scope or read-only execution projection.
      const catalogs = new Map();
      if (!scoped && !moving.length) for (const change of changes) if (change.keys.length) {
        catalogs.set(change.node.workspace, await this.checkExecution(change.node, 'save', signal));
        signal?.throwIfAborted();
      }
      await this.inspectSaveHealth(nodes, signal, catalogs);
      this.assertRevision(input.revision);
      const revision = this.revision + 1;
      const runtime = this.runtimeConfig(nodes, revision);
      const affected = this.manager.affectedInstances(runtime);
      const subtree = moving.length ? collectSubtreeNodes(this.nodes, moving[0].node.id).map(node => node.id) : [];
      this.capabilities.assertUnrelated(affected, subtree);
      const freeze = moving.length ? this.reparentFreeze(moving[0], affected, subtree) : undefined;
      const persist = () => {
        signal?.throwIfAborted();
        this.assertRevision(input.revision);
        freeze?.assertCurrent();
        this.commitConfiguration({ revision, nodes, identities });
      };
      signal?.throwIfAborted();
      if (freeze) await this.manager.reconfigureTopology(runtime, { persist, inspectIds: freeze.inspectIds, signal });
      else if (scoped) this.manager.reconfigureScoped(runtime, { persist });
      else await this.manager.reconfigureManaged(runtime, { persist, signal });
      this.invalidateExecutionView();
      if (!scoped || moving.length) await this.syncSavedRepoRegistry();
      signal?.throwIfAborted();
      if (Object.hasOwn(input, 'update')) {
        // This response acknowledges the atomic commit; it must not wait for unrelated management or capability reads.
        const snapshot = await this.get({ view: 'topology' });
        signal?.throwIfAborted();
        return { ...snapshot, view: 'configuration',
          saved: { instanceId: input.update.id, fields: changes.find(change => change.node.id === input.update.id).keys,
            effect: moving.length ? 'immediate' : 'next-start' } };
      }
      // Keep the original lock boundary: loading catalogs for the response
      // does not block the next save or roll back an acknowledged write.
      return this.get().then(snapshot => { signal?.throwIfAborted(); return snapshot; });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SystemControlError) throw error;
      if (error.status) throw new SystemControlError(error.status, error.message, { cause: error, ...(Array.isArray(error.blockers) ? { blockers: error.blockers } : {}) });
      if (/must be stopped|already in progress/.test(error.message)) throw new SystemControlError(409, '请先停止所有受本次配置变更影响的实例，并等待会话清理完成', { cause: error });
      if (/Cannot reassign/.test(error.message)) throw new SystemControlError(409, '已有持久状态的目录不能改指其他实例或工作目录', { cause: error });
      throw new SystemControlError(500, '系统配置未能保存，已恢复原配置，请检查服务日志', { cause: error });
    } finally { this.saving = false; }
  }
  async syncRootModel(model) {
    this.assertExecutionAllowed();
    await this.initialization;
    if (this.closing || !this.nodes || this.saving || this.actions.size) return { synced: false };
    const nextModel = modelReference(model);
    const root = this.nodes.find(node => node.id === 'root');
    if (!root || isDeepStrictEqual(root.model, nextModel)) return { synced: true, changed: false };
    const nextNodes = this.nodes.map(node => node.id === 'root' ? { ...clone(node), model: clone(nextModel) } : clone(node));
    this.commitConfiguration({ revision: this.revision + 1, nodes: nextNodes, identities: { ...this.identities } });
    const inst = this.manager.instances.get('root');
    if (inst?.config) inst.config.model = clone(nextModel);
    return { synced: true, changed: true, revision: this.revision };
  }
  async action(id, action, revision, { view, recoveryId, requireAncestorsRunning, signal } = {}) {
    this.assertExecutionAllowed();
    signal?.throwIfAborted();
    const rootStop = id === 'root' && action === 'stop';
    if (!rootStop) await this.initialization;
    signal?.throwIfAborted();
    if (this.closing) throw new SystemControlError(503, '组织管理服务正在关闭');
    this.assertRevision(revision);
    const node = this.nodes?.find(item => item.id === id);
    if (!node) throw new SystemControlError(404, '未找到已保存的 SuperJarvis 实例');
    if (!['start', 'stop', 'restart'].includes(action)) throw new SystemControlError(400, '不支持此实例运行操作');
    if (recoveryId !== undefined && (action !== 'start' || typeof recoveryId !== 'string' || !recoveryId || recoveryId.length > 128))
      throw new SystemControlError(400, '实例恢复参数不正确');
    await this.capabilityOperation(() => this.capabilities.assertUnrelated([id]));
    signal?.throwIfAborted();
    this.assertRevision(revision);
    const previous = this.actions.get(id);
    if (this.saving || previous && (!rootStop || previous.action === 'stop')) throw new SystemControlError(409, '实例启停或系统配置保存正在进行，请稍后重试');
    const operation = { action };
    this.actions.set(id, operation);
    try {
      const ancestors = action === 'start' && Array.isArray(requireAncestorsRunning) ? [...requireAncestorsRunning] : [];
      const guard = () => {
        signal?.throwIfAborted();
        if (!ancestors.length) return;
        const rows = this.manager.status().instances;
        for (const ancestor of ancestors) {
          const row = rows.find(item => item.instanceId === ancestor);
          if (row?.phase !== 'running' || row.startup?.state === 'blocked' || row.cleanupPending) {
            throw new SystemControlError(409, '上级部门当前未正常运行，已取消启动下级部门');
          }
        }
      };
      let intent;
      // Acknowledged stop intent must survive power loss while native cleanup is still running.
      if (rootStop) intent = this.saveRootIntent(false, true);
      if (action !== 'stop') {
        if (existsSync(join(this.stateDirectory(id), COPY_SEED_FAILED_FILE))) {
          throw new SystemControlError(409, '复制配置未生效，请在组织设置中重新应用或放弃复制配置后再启动');
        }
        // Offline settings require all prior owners to have drained. Retrying
        // their original cleanup must not convert a suspension into a user stop.
        if (recoveryId !== undefined || this.manager.instance(id).cleanupPending) {
          let recovered;
          try { recovered = await this.manager.retryPendingCleanup(id, recoveryId); }
          catch (cause) {
            signal?.throwIfAborted();
            if (this.closing || this.actions.get(id) !== operation) throw new SystemControlError(409, '实例启动已被停止请求取代', { cause });
            throw new SystemControlError(503, '原实例清理尚未完成，请查看运行状态和会话清理结果', { cause });
          }
          signal?.throwIfAborted();
          if (!recovered) throw new SystemControlError(409, '实例恢复状态已变化，请刷新后重试');
          this.invalidateExecutionView(id);
          if (this.closing || this.actions.get(id) !== operation) throw new SystemControlError(409, '实例启动已被停止请求取代');
        }
        await this.checkExecution(node, action, signal);
        signal?.throwIfAborted();
        if (this.closing || this.actions.get(id) !== operation) throw new SystemControlError(409, '实例启动已被停止请求取代');
        if (id === 'root') intent = this.saveRootIntent(true, this.rootIntent?.desiredRunning === true && this.rootIntent.confirmed === true);
      }
      // Model checks and draining an earlier owner can each outlive an
      // ancestor. Check here before dispatch and again before child startup.
      guard();
      if (action !== 'stop') this.retryParentRepository(node);
      await this.manager[action](id, action === 'stop' ? undefined : { manual: true, ...(signal || ancestors.length ? { guard } : {}) });
      signal?.throwIfAborted();
      const runtime = this.manager.status().instances.find(instance => instance.instanceId === id);
      if (runtime.phase !== (action === 'stop' ? 'stopped' : 'running') || runtime.cleanupPending || action === 'stop' && runtime.pid !== null) {
        throw new SystemControlError(503, '实例运行操作尚未完成，请查看运行状态和会话清理结果');
      }
      if (id === 'root' && action !== 'stop') {
        if (this.closing || this.rootIntent !== intent) throw new SystemControlError(409, '实例启动已被停止请求取代');
        signal?.throwIfAborted();
        this.saveRootIntent(true, true);
      }
      return this.get({ view }).then(snapshot => { signal?.throwIfAborted(); return snapshot; });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SystemControlError) throw error;
      throw new SystemControlError(503, '实例运行操作失败，请查看运行状态和服务日志', { cause: error });
    } finally { this.invalidateExecutionView(id); if (this.actions.get(id) === operation) this.actions.delete(id); }
  }
  async detail(id) {
    // Keep the CAS version paired with these fields even if another client
    // saves the organization while the live worker counts are being queried.
    const revision = this.revision, node = this.nodes?.find(node => node.id === id);
    if (!node) throw new SystemControlError(404, '未找到已保存的 SuperJarvis 实例');
    let runtime = this.manager.status().instances.find(instance => instance.instanceId === id), stateAvailable = false, queryError;
    let execution;
    let counts = { workersRunning: null, tickets: null, openTickets: null };
    if (runtime.phase === 'running') {
      try {
        const state = await this.manager.state(id, { readOnly: true }), current = this.manager.status().instances.find(instance => instance.instanceId === id);
        if (current.phase !== 'running' || current.generation !== runtime.generation) throw new Error('Instance generation changed');
        // Absent fields remain unknown; transport fixtures and old runtimes must not imply zero live work.
        counts = { workersRunning: Array.isArray(state.active) ? state.active.filter(request => request?.role === 'worker').length : null,
          tickets: Array.isArray(state.tickets) ? state.tickets.length : null,
          openTickets: Array.isArray(state.tickets) ? state.tickets.filter(ticket => !ticket.ended).length : null };
        stateAvailable = true; runtime = current;
        if (current.executionHeld && state.execution) execution = { execution: state.execution };
      } catch { queryError = '暂时无法读取实例的实时运行数据'; runtime = this.manager.status().instances.find(instance => instance.instanceId === id); }
    }
    return { available: true, revision, instanceId: id, node: { ...clone(node), ...(execution ?? await this.executionView(node, { revision })) }, runtime, stateAvailable, counts,
      lifecycle: lifecycle(join(this.stateDirectory(id), 'lifecycle.jsonl'), id), ...(queryError ? { queryError } : {}) };
  }
  async close() {
    this.closing = true;
    this.detachPromptWorkspace?.();
    await this.parentRepositories.close();
    await this.capabilities.close();
    return this.manager.close();
  }
}
