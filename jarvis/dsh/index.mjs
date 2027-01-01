import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { symbols } from '@deepseek-ai/cordis';
import { preparationSession } from '../process-runtime/preparation-deadline.mjs';
import { GlobalCredentials } from './credentials.mjs';
import { JarvisRuntime, legacyWorkspaces } from './runtime.mjs';
import { OrganizationGateway } from './organization-gateway.mjs';
import { developmentPreview, developmentSuggestions, prepareResearch } from './rsi-intake.mjs';
import { fixedDailyInstructions } from './prompts.mjs';
import { canVerifyResearchSource, fixedRoleInstructions } from '../../lib/process-runtime.js';
import { compareMetricLedgers } from './rsi-compare.mjs';
import { captureConversationModel } from './conversation-model.mjs';
import { UserError } from '../config.mjs';
import { ensureWorkspaceBoundary } from '../process-runtime/workspace-boundary.mjs';
import { SystemControl, SystemControlError } from '../process-runtime/control.mjs';
import { workerCatalog } from '../process-runtime/worker-catalog.mjs';
import { handleConversationRequest } from '../process-runtime/conversation-http.mjs';
import { handleArtifactRequest } from '../process-runtime/artifact-http.mjs';
import { OperationLogs, attachTimelineArtifacts } from '../operation-logs/index.mjs';
import { readOriginalAdoption } from '../process-runtime/original-adoption.mjs';
import { registerOriginalManagement } from './original-management.mjs';
import { localShutdownState, registerLocalShutdown } from './local-shutdown.mjs';
import { redactServerLog } from './server-log-filter.mjs';
import { readRecentReports } from './recent-reports.mjs';
import { TaskVisibility } from './task-visibility.mjs';
import { workersIsolated } from '../process-runtime/model-isolation.mjs';
import { verificationRuntime } from '../model-test/runner.mjs';
import { ModelTests } from '../model-test/service.mjs';
import { getMatterById, isWorkRef } from '../projects-matters.mjs';
import { bindMatterRuntime } from './org-management-tools.mjs';
import { previewArtifactVersion, usesSessionMaterialGrants } from './read-capabilities.mjs';
import {
  registerMatterControl, matterControlView, scanGhostMatterWorks, startMatterMonitor,
  restoreMatterHistory,
} from './matter-control.mjs';

// Cordis registers this entry under the installed bundle's package name.
export const name = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).name + '-jarvis';
export const inject = ['agents', 'agentPresets', 'sessionController', 'sessionPersistence', 'tools', 'systemPrompt', 'llm', 'webServer', 'connection',
  'subprocess', 'permissionPresets', 'workspaceRegistry'];
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const organizationBundle = fileURLToPath(new URL('../../lib/organization.js', import.meta.url));
// Both state and the notification cursor can return stored user and assistant turns.
const dailyConversationPaths = new Set(['/api/chat', '/api/state', '/api/context-tags', '/api/notifications', '/api/notifications/retry', '/api/stop', '/api/conversation', '/api/rsi/suggestions', '/api/rsi/preview', '/api/rsi/release-binding']);
const files = new Set(['index.html', 'identity.js', 'model-catalog.js', 'model-picker.js', 'layout.js', 'projects-matters.js', 'projects-matters.css', 'workspace-hub-ui.js', 'project-hub.js', 'project-hub.css', 'credentials.js', 'credentials.css', 'self-update.js', 'self-update.css', 'settings.js', 'context-tags.js', 'context-tags.css', 'chat.js', 'capabilities.js', 'capabilities.css', 'ui.css', 'dsh-tools.js', 'composition.html', 'composition.css', 'composition.js', 'organization-copy.js', 'operation-logs.js', 'operation-logs.css', 'prompts.js', 'prompts.css']);
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };

// A wildcard is valid only on its own. Ignore empty list members, keeping
// commas inside quoted entity tags and rejecting malformed nonempty members.
function matchesStateTag(header, tag) {
  if (!tag || typeof header !== 'string') return false;
  if (/^[ \t]*\*[ \t]*$/.test(header)) return true;
  const entity = /[ \t]*(?:(?:W\/)?("[!\x23-\x7e\x80-\xff]*")[ \t]*)?(?:,|$)/y;
  let found = false;
  while (entity.lastIndex < header.length) {
    const match = entity.exec(header);
    if (!match) return false;
    if (match[1] === tag.slice(2)) found = true;
  }
  return found;
}

function readStateVersion(runtime, onUnavailable) {
  try { return runtime.stateVersion?.({ onUnavailable }) ?? null; }
  catch { onUnavailable?.(); return null; }
}

async function readJsonBody(req, limit = 100000) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new UserError('请求格式不正确', 415);
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new UserError('请求内容过长', 413); chunks.push(chunk); }
  try { const value = JSON.parse(Buffer.concat(chunks)); if (!value || typeof value !== 'object' || Array.isArray(value)) throw 0; return value; }
  catch { throw new UserError('请求内容不是有效 JSON'); }
}

/** Keep the backend's identity across Cordis lookups without keeping a
 * disposed provider alive. Only the JSONL reader's internal file traversal
 * is independent of the caller's scope. Leave all other services traced. */
export function operationLogContext(ctx) {
  let provider, reader;
  return {
    on: (...args) => ctx.on?.(...args),
    get: name => ctx.get?.(name) ?? ctx[name],
    get sessionPersistence() {
      const service = ctx.sessionPersistence;
      const current = service?.[symbols.original];
      // A scoped Cordis mixin may override even an internal reader method.
      // Preserve tracing for those overrides and for any other provider.
      if (current?.name !== 'session-persistence-jsonl' || current.constructor?.name !== 'JsonlSessionPersistence'
          || current[symbols.tracker]?.associate !== 'sessionPersistence' || current[symbols.tracker]?.property !== 'ctx'
          || !ctx.reflect?.props || Object.keys(ctx.reflect.props).some(key => key.startsWith('sessionPersistence.'))) {
        provider = reader = undefined;
        return service;
      }
      if (current !== provider) {
        provider = current;
        reader = {
          stat: (id, options) => current.stat(id, options),
          open: (id, access, options) => {
            if (access !== 'read') throw new Error('Operation logs require a read-only session');
            return current.open(id, access, options);
          },
        };
      }
      return reader;
    },
  };
}

function freezeReason(selfUpdate) {
  if (selfUpdate?.writeFreezeReason) return selfUpdate.writeFreezeReason();
  return selfUpdate?.isWriteFrozen?.()
    ? { code: 'SELF_UPDATE_VERIFYING', message: '新版本正在做启动后的安全检查，请稍等几秒再操作。' } : null;
}

function organizationHold(selfUpdate) {
  const reason = freezeReason(selfUpdate);
  if (reason) return { ...reason, status: 503 };
  if (selfUpdate?.isDraining?.()) return { status: 409, code: 'SELF_UPDATE_DRAINING',
    message: '系统正在准备升级，暂不启停或修改部门，请等待升级完成或先取消升级。' };
}

function bindUpdateGuards(runtime, selfUpdate) {
  if (!selfUpdate) return;
  runtime.setDrainGuard?.(() => selfUpdate.isDraining?.(), () => selfUpdate.isPreflighting?.(),
    () => selfUpdate.isWorkspaceUpdatePending?.() || selfUpdate.isDraining?.());
  runtime.setWriteFreezeGuard?.(() => freezeReason(selfUpdate));
}

function dailyReportReader(runtime, tasks, args, origin) {
  if (args?.preview === true) return previewArtifactVersion(runtime, args, { tasks, checkAccess: () => origin });
  return readRecentReports({
    tasks, store: runtime.store, conversationId: origin.conversationId, organizationId: 'root',
    includesSecret: values => runtime.credentials.includesSecret(values),
  }, args);
}

export async function apply(ctx, config) {
  if (!config || !isAbsolute(config.stateDir || '') || !isAbsolute(config.workspace || '')) throw new Error('Jarvis requires absolute stateDir and workspace');
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Jarvis requires a loopback DSH web server');
  mkdirSync(config.workspace, { recursive: true });
  ensureWorkspaceBoundary(config.workspace);
  const rootStateDir = join(config.systemManagement?.rootDir ?? join(config.stateDir, 'superjarvis'), 'instances', 'root', 'state');
  const adoption = config.systemManagement !== false ? readOriginalAdoption(rootStateDir) : undefined;
  const gatewayOptions = adoption ? { adoptedRoot: { stateDir: rootStateDir, identity: adoption.identity } } : {};
  let system, systemError, modelTests, selfUpdate = config.selfUpdate;
  const homePath = [process.env.DSH_HOME, dirname(config.stateDir)]
    .find(path => path && isAbsolute(path) && existsSync(join(path, 'launch.json')));
  if (homePath && !selfUpdate) {
    const { SelfUpdateService } = await import('./self-update-service.mjs');
    selfUpdate = new SelfUpdateService({ homePath, packageRoot, deferInspection: true });
  }
  const executionHeld = selfUpdate?.isWriteFrozen?.() ?? !!freezeReason(selfUpdate);
  const readOrganizationDirectory = config.systemManagement === false ? undefined : () => {
    if (!system) throw new UserError('组织目录暂不可用，请检查实例管理状态', 503);
    return system.organizationDirectory();
  };
  const runtime = new JarvisRuntime(ctx, { ...config, lifecycleManaged: config.systemManagement !== false,
    dataFile: join(config.stateDir, 'jarvis-dsh.sqlite') }, {
    executionHeld, getSystem: config.systemManagement === false ? undefined : () => system,
    readOrganizationDirectory,
    readRecentReports: (args, origin) => dailyReportReader(runtime, tasks, args, origin),
  });
  const csrf = randomBytes(32).toString('hex');
  // ready() starts notification recovery. Block model-test dispatch even
  // during that window and replace this guard only after successful startup.
  const modelConfig = config.systemManagement?.modelTest;
  function initializeDailyServices() {
    runtime.openWorkspaceHub({ releasing: runtime.executionHeld });
    // Keep the private store in the DSH owner. Only references cross into Agent sessions.
    runtime.credentials = new GlobalCredentials(runtime.store, () => ctx.get('credentials'));
    runtime.credentials.install(ctx, { ...fixedRoleInstructions(), preparationSession }, fixedDailyInstructions());
    if (modelConfig) runtime.config.systemManagement = { ...config.systemManagement,
      businessPlan: ModelTests.unavailablePlan(runtime.store, modelConfig, config.systemManagement.businessPlan) };
  }
  // Opening the adopted Gateway can migrate the root ledger. Do it only
  // when the candidate owns execution and before recovering any sessions.
  const connectGateway = manager => {
    if (config.systemManagement !== false) runtime.gateway.connectOrganization(manager, join(config.stateDir, 'organization-gateway.sqlite'), gatewayOptions);
  };
  try {
    // Install before ready() can start recovering notifications or delivering work.
    bindUpdateGuards(runtime, selfUpdate);
    // Register Desktop routes for model validation without starting its refresh timer.
    if (executionHeld) await runtime.desktopModels?.catalog();
    else {
      initializeDailyServices();
      connectGateway();
      await runtime.ready();
    }
  } catch (error) { selfUpdate?.close?.(); await runtime.close(); throw error; }
  function startModelTests() {
    if (config.systemManagement === false || modelTests) return;
    try {
      modelTests = new ModelTests({ stateDir: config.stateDir, store: runtime.store,
        config: modelConfig, departments: () => system?.nodes ?? [],
        plan: config.systemManagement?.businessPlan, observer: config.systemManagement?.businessEvidence }, {
        isolated: () => !!verificationRuntime() && workersIsolated(system, ctx),
      });
      modelTests.start();
      if (modelConfig) runtime.config.systemManagement = { ...config.systemManagement, businessPlan: modelTests.plan };
    } catch (error) {
      modelTests?.close();
      modelTests = undefined;
      if (executionHeld) throw error;
      ctx.logger.warn('模型验证服务启动失败。请检查服务，恢复后再提交需要模型验证的项目任务。');
    }
  }
  if (!executionHeld) startModelTests();
  const modelVerification = modelConfig && (modelTests || executionHeld) ? (...args) => {
    if (!modelTests) throw new UserError('项目模型验证尚未就绪', 503);
    return modelTests.execute(...args);
  } : undefined;
  try {
    if (config.systemManagement !== false) system = new SystemControl(ctx, {
      executionHeld,
      rootDir: config.systemManagement?.rootDir ?? join(config.stateDir, 'superjarvis'),
      autoWakeChildren: config.systemManagement?.autoWakeChildren !== false,
      capabilityCatalog: (workspace, _organizationWorkspace, signal) => workerCatalog(ctx, workspace, config.workspace, config.preset || 'jarvis', !!modelVerification, signal),
      // Daily conversation settings are captured per user turn, independently of instance execution models.
      managerOptions: { getCredentials: () => runtime.credentials, preset: config.preset || 'jarvis', conversationModel: () => captureConversationModel(runtime.store),
        modelCatalog: () => runtime.modelCatalog(),
        // Private, in-process host adapters only. Serialized model, organization
        // or browser settings cannot install a verifier or attest a job.
        taskMaterials: config.systemManagement?.taskMaterials,
        modelVerification,
        businessEvidence: modelVerification ? query => modelTests?.evidence(query) : config.systemManagement?.businessEvidence &&
          (query => query.requirements?.plan?.modelChecks ? undefined : config.systemManagement.businessEvidence(query)),
        // Stopped reads also consult the bound daily session for late cleanup evidence.
        lifecycleParticipants: { root: runtime } },
      defaultModel: () => {
        const value = runtime.model().value;
        return value.endpoint && value.model ? { provider: value.endpoint, model: value.model,
          ...(value.reasoning !== 'default' ? { reasoningEffort: value.reasoning } : {}) } : null;
      },
      validateModel: async model => {
        try { await ctx.llm.resolveCallConfig(model); }
        catch { throw new SystemControlError(400, '该模型或思考级别不可用，请检查 DSH 模型配置'); }
      },
    });
  } catch (error) {
    // History/settings remain available; execution stays closed without an instance owner.
    systemError = '实例管理暂不可用，请检查已保存的系统配置与服务日志';
    ctx.logger.warn(error instanceof SystemControlError ? error.message : 'SuperJarvis 实例管理初始化失败');
  }
  if (!executionHeld) connectGateway(system?.manager);
  if (adoption) {
    // The adopted panel writes to the same store through a separate HTTP prefix.
    const managed = system && {
      get closing() { return system.closing; },
      management(id, input) {
        const reason = organizationHold(selfUpdate);
        if (reason) return { status: reason.status, body: { error: reason.message, code: reason.code } };
        return system.management(id, input);
      },
    };
    ctx.effect(() => registerOriginalManagement(ctx, { adoption, system: managed, systemError }));
  }
  let logs;
  async function startLogs() {
    try {
      logs = new OperationLogs(operationLogContext(ctx), { dataFile: join(config.stateDir, 'operation-logs.sqlite'), runtime, system });
      await logs.start();
      if (executionHeld && logs.storageFailure) throw new Error('Operation log storage failed');
    } catch (error) {
      try { await logs?.close(); } catch { /* Optional log cleanup must not affect the conversation service. */ }
      logs = undefined;
      if (executionHeld) throw error;
      ctx.logger.warn('运行日志暂不可用，原对话和任务服务继续运行');
    }
  }
  if (!executionHeld) await startLogs();
  // A local shutdown runs while the session and job services are still live.
  // Cordis subsequently disposes all plugins in parallel. Join the same close
  // operation so that no disposer reopens a store or repeats cancellation.
  let closing, stopping = false, stopMatterMonitor;
  async function startMatterChecks() {
    if (stopping || stopMatterMonitor) return;
    try {
      await scanGhostMatterWorks(runtime, tasks);
      const report = await restoreMatterHistory(runtime);
      if (report?.unresolved?.length) ctx.logger.warn(`有 ${report.unresolved.length} 条历史决定仍需核对归属。`);
    } catch { ctx.logger.warn('部分历史任务暂时无法核对，请检查任务记录。'); }
    if (!stopping) stopMatterMonitor = startMatterMonitor(runtime, message => ctx.logger.warn(message));
  }
  const pending = [
    ['事项检查', () => stopMatterMonitor?.()],
    ['系统升级', () => selfUpdate?.close?.()],
    ['组织和任务', () => system?.close()],
    ['项目测试凭据', () => modelTests?.close()],
    ['日常会话', () => runtime.close()],
    ['运行日志', () => logs?.close()],
  ];
  function close() {
    stopping = true;
    closing ??= Promise.resolve().then(async () => {
      while (pending.length) {
        await pending[0][1]();
        pending.shift();
      }
    }).catch(error => {
      closing = undefined;
      const kind = error instanceof AggregateError ? '多项清理未确认' : '清理失败';
      ctx.logger.warn(`SuperJarvis 停止服务，${pending[0][0]}${kind}，未确认退出。`);
      throw error;
    });
    return closing;
  }
  ctx.effect(() => async () => {
    try { await close(); }
    finally {
      // A non-local Cordis unload must still release the remaining resources
      // on failure, as it did before the local shutdown hook was installed.
      if (pending.length > 1) {
        try { if (pending.length === 3) await runtime.close(); }
        finally { await logs?.close(); }
      }
    }
  });
  ctx.effect(() => registerLocalShutdown(close));
  selfUpdate?.startInspection?.(system, localShutdownState()?.startedAt, runtime);
  if (executionHeld) {
    selfUpdate.onVerificationReleased(async () => {
      if (stopping) return;
      await system?.initialization;
      if (stopping) return;
      if (systemError || system?.initializationError) throw new Error('Organization verification failed');
      // Keep HTTP writes closed during handover. Startup itself must see the
      // watchdog's current decision, independent of the local handover flag.
      const startupHold = () => selfUpdate.recordedFreezeReason?.({ initializing: true }) ?? null;
      runtime.setWriteFreezeGuard(() => runtime.executionHeld ? startupHold() : freezeReason(selfUpdate));
      try {
        runtime.assertWriteAllowed();
        runtime.openDailyStore(runtime.config.dataFile);
        initializeDailyServices();
        connectGateway(system?.manager);
        // Ordinary boots tolerate an unavailable gateway. A candidate must
        // have opened its actual ledger before any organization can deliver.
        if (system && !(runtime.gateway.organization instanceof OrganizationGateway))
          throw new Error('Organization gateway initialization failed');
        await runtime.ready();
        if (stopping) return;
        runtime.assertWriteAllowed();
        startModelTests();
        await startLogs();
        if (stopping) return;
        runtime.assertWriteAllowed();
        // Releasing the daily runtime starts polling under the HTTP freeze.
        // Only then may the root executor, outbox and child recovery run.
        await runtime.releaseExecutionHold();
        if (stopping) return;
        if (startupHold()) throw new Error('Verification release interrupted');
        if (system) await verifyOrganizationRecovery(system);
        if (!stopping && startupHold()) throw new Error('Verification release interrupted');
        if (!stopping) await startMatterChecks();
      } catch (error) {
        try { modelTests?.close(); }
        finally {
          modelTests = undefined;
          await runtime.closeWorkspaceHub();
        }
        throw error;
      } finally { bindUpdateGuards(runtime, selfUpdate); }
    }, undefined, isAuthorized => {
      if (stopping) return;
      if (system?.manager) return system.manager.syncRepoRegistry(isAuthorized);
      if (runtime.repoOwners) return runtime.syncRepoRegistry(runtime.repoOwners, isAuthorized);
    });
  }
  const { tasks, handler } = createJarvisDshService(ctx, runtime, { csrf, system, systemError, get modelTests() { return modelTests; },
    get logs() { return logs; }, selfUpdate, isStopping: () => stopping });
  if (!executionHeld) await startMatterChecks();
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/jarvis', handler }));
  ctx.logger.info('Jarvis available at /jarvis/');
}

export async function verifyOrganizationRecovery(system) {
  // Ordinary startup records individual child failures and continues.
  // A candidate must report a failed restore before the watchdog commits it.
  const previous = new Map(system.manager.status().instances.map(row => [row.instanceId, row.error]));
  const failures = await system.releaseExecutionHold();
  const failed = Array.isArray(failures) ? failures[0] : system.manager.status().instances.find(row => !row.explicitlyStopped &&
    row.phase !== 'running' && row.error && row.error !== previous.get(row.instanceId));
  if (failed) throw new Error(`Organization recovery failed: ${failed.instanceId} ${redactServerLog(failed.error)}`);
}

/** Bind the HTTP and tool readers to the same authenticated task and material owners. */
export function createJarvisDshService(ctx, runtime, services) {
  const { system, csrf = randomBytes(32).toString('hex') } = services;
  if (!runtime.executionHeld) runtime.credentials ??= new GlobalCredentials(runtime.store, () => ctx.get('credentials'));
  const tasks = new TaskVisibility({ runtime, system });
  runtime.readRecentReports ??= (args, origin) => dailyReportReader(runtime, tasks, args, origin);
  if (system) bindMatterRuntime(system, runtime, tasks);
  const handler = createJarvisHandler(ctx, runtime, { csrf, tasks, system, systemError: services.systemError,
    get modelTests() { return services.modelTests; }, get logs() { return services.logs; },
    selfUpdate: services.selfUpdate, isStopping: services.isStopping });
  return { handler, tasks, csrf };
}

/** Authenticate protected APIs before reading data or starting a streamed response. */
export function createJarvisHandler(ctx, runtime, services) {
  const { csrf, system, systemError, tasks, selfUpdate, isStopping } = services;
  const matterControl = registerMatterControl(runtime, services);
  bindUpdateGuards(runtime, selfUpdate);
  const stateKey = randomBytes(32);
  const browserOwner = peer => !!peer && peer === ctx.connection.browserPeer && peer.principal?.kind === 'owner';
  const stateFields = req => {
    // Use the same authenticated peer for the capability and its validator.
    let peer;
    try { peer = ctx.connection.admit?.(req)?.peer; }
    catch { /* An unverified caller gets no owner capability or validator. */ }
    const fields = { csrf, ...(tasks ? { tasksAvailable: true } : {}) };
    if (selfUpdate?.available) fields.selfUpdate = selfUpdate.summary();
    if (browserOwner(peer) && runtime.workspaceHub?.db?.isOpen && !runtime.executionHeld && !runtime.closing &&
        (selfUpdate?.canShowWorkspace?.(fields.selfUpdate) ?? !freezeReason(selfUpdate))) fields.workspaceHub = true;
    if (!runtime.credentials) return { fields, peer, reliable: true };
    const { modelTests } = services;
    let projects;
    try { projects = modelTests ? modelTests.verificationProjects?.() : []; }
    catch { /* An unreadable list must not validate a previously empty list. */ }
    const reliable = Array.isArray(projects) && projects.every(id => typeof id === 'string');
    return { fields: { ...fields, globalCredentials: true, verificationProjects: Array.isArray(projects) ? projects : [] }, peer, reliable };
  };
  const stateTag = (req, version, { fields, peer, reliable }) => {
    if (!reliable || !csrf || !version || typeof version !== 'string') return null;
    try {
      if (ctx.connection.admit && !peer) return null;
      // Scope the opaque validator to this handler, authenticated caller and
      // requested view. Neither credentials nor internal revisions go on the wire.
      const headers = Object.keys(req.headers).filter(key => ['host', 'cookie', 'authorization'].includes(key) || key.startsWith('x-'))
        .sort().map(key => [key, req.headers[key]]);
      const data = [version, fields, req.url, headers, peer?.id, peer?.principal];
      const digest = createHmac('sha256', stateKey).update(JSON.stringify(data)).digest('hex');
      return 'W/"' + digest + '"';
    } catch { return null; }
  };
  const ensureServing = () => {
    if (isStopping?.()) throw new UserError('服务正在停止，请稍后重试', 503);
  };
  return async (req, res) => {
    try {
      const host = req.headers.host;
      if (![ `127.0.0.1:${ctx.webServer.port}`, `localhost:${ctx.webServer.port}` ].includes(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site') throw new UserError('不允许跨站访问', 403);
      // URL parsing removes dot segments, which could otherwise turn a bad
      // screenshot path into a different endpoint.
      const rawPath = req.url.split(/[?#]/, 1)[0];
      if (/^\/jarvis\/api\/(?:self-update|workspace-hub)\//.test(rawPath) && /\\|\/(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath))
        throw new UserError('文件路径不正确。');
      const path = new URL(req.url, `http://${host}`).pathname.slice('/jarvis'.length);
      if (req.method === 'GET' && path === '/api/health') {
        const local = localShutdownState();
        const ready = !isStopping?.() && !local?.shutdown;
        const releaseId = selfUpdate?.releaseId?.();
        return json(res, ready ? 200 : 503, { ready, app: 'jarvis', runtime: 'dsh', pid: process.pid, ...local,
          ...(releaseId && { releaseId }), ...(selfUpdate?.available && {
            verificationState: selfUpdate.verificationState?.(), needsRecovery: !!selfUpdate.needsRecovery?.(),
          }) });
      }
      ensureServing();
      const credentialsPath = path === '/api/credentials';
      const mutating = !['GET', 'HEAD'].includes(req.method);
      const updatePath = path === '/api/self-update' || path.startsWith('/api/self-update/');
      const systemPath = path === '/api/system' || path.startsWith('/api/system/');
      const logsPath = path === '/api/logs' || path.startsWith('/api/logs/');
      const promptsPath = path === '/api/prompts' || path.startsWith('/api/prompts/');
      const tasksPath = path === '/api/tasks' || path.startsWith('/api/tasks/');
      const projectsMattersPath = path === '/api/projects-matters' || path.startsWith('/api/projects-matters/');
      const controls = path.startsWith('/api/matters/') || path === '/api/artifacts/preview';
      const workspacePath = path === '/api/workspace-hub' || path.startsWith('/api/workspace-hub/');
      const comparePath = path === '/api/rsi/compare';
      if (mutating && selfUpdate || controls || credentialsPath || updatePath || systemPath || logsPath || promptsPath || tasksPath || projectsMattersPath || workspacePath || comparePath || dailyConversationPaths.has(path)) {
        if (typeof ctx.connection?.requestRejection !== 'function') throw new UserError('暂时无法验证登录状态，请稍后再试。', 503);
        const rejection = ctx.connection.requestRejection(req);
        if (rejection !== undefined && usesSessionMaterialGrants(system) &&
            (path === '/api/artifacts/preview' || /^\/api\/system\/[^/]+\/artifacts\//.test(path)))
          throw new UserError('请先登录，再查看这份成果。', 403);
        if (rejection !== undefined) throw new UserError(rejection === 401
          ? '登录已失效，请重新登录后再试。' : '当前账号无权访问。', rejection);
      }
      if (mutating && (req.headers['x-jarvis-csrf'] !== csrf || (controls || updatePath || workspacePath || projectsMattersPath || selfUpdate) && !csrf))
        throw new UserError('页面会话已失效，请刷新页面', 403);
      const isOwner = () => browserOwner(ctx.connection.admit?.(req)?.peer);
      const requireOwner = message => {
        ensureServing();
        if (!isOwner()) throw new UserError(message, 403);
      };
      // Even a management GET can start a process that opens writable stores.
      const managed = systemPath && /^\/api\/system\/instances\/([a-z][a-z0-9-]{0,47})\/superagent\/(.+)$/.exec(path);
      const instance = systemPath && /^\/api\/system\/([a-z][a-z0-9-]{0,47})(?:\/(start|stop|restart))?$/.exec(path);
      const changesOrganization = managed || (req.method === 'PUT' && path === '/api/system') ||
        (req.method === 'POST' && (path === '/api/system/copy-plan' || instance?.[2]));
      const ensureWritable = () => {
        ensureServing();
        const reason = changesOrganization ? organizationHold(selfUpdate) : mutating && freezeReason(selfUpdate);
        if (!reason) return;
        if (mutating) requireOwner('请从当前工作区的浏览器页面操作。');
        throw Object.assign(new UserError(reason.message, reason.status ?? 503), { code: reason.code });
      };
      if (updatePath) {
        const current = () => requireOwner('请从当前工作区的浏览器页面管理系统升级。');
        current();
        if (!selfUpdate?.available) {
          if (req.method === 'GET' && path === '/api/self-update') return json(res, 200, { available: false });
          throw new UserError('当前无法升级系统，请检查本机启动配置。', 503);
        }
        try {
          if (req.method === 'GET' && path === '/api/self-update') return json(res, 200, await selfUpdate.status());
          const asset = /^\/api\/self-update\/assets\/([^/]+)\/([^/]+)$/.exec(path);
          if (req.method === 'GET' && asset) {
            let releaseId, filename;
            try { releaseId = decodeURIComponent(asset[1]); filename = decodeURIComponent(asset[2]); }
            catch { throw new UserError('截图路径不正确。'); }
            const { bytes } = await selfUpdate.screenshot(releaseId, filename);
            res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
            res.end(bytes);
            return;
          }
          const operation = {
            '/api/self-update/apply': 'apply', '/api/self-update/switch-mode': 'switchMode',
            '/api/self-update/cancel': 'cancel', '/api/self-update/rollback': 'rollback',
            '/api/self-update/dismiss-result': 'dismissResult',
          }[path];
          if (!operation) throw new UserError('未找到此升级操作。', 404);
          if (req.method !== 'POST') throw new UserError('该升级操作需要提交请求。', 405);
          const input = await readJsonBody(req);
          current();
          // Only these two actions can safely operate on an existing update
          // during verification. A rollback starts a new transaction.
          if (operation !== 'cancel' && operation !== 'dismissResult') ensureWritable();
          return json(res, 200, await selfUpdate[operation](input));
        } catch (error) {
          // The store marks user-facing errors with an HTTP status. Keep
          // unexpected filesystem and worker errors private.
          if (!(error instanceof UserError) && [400, 404, 409].includes(error?.status)) {
            const failure = new UserError(error.message, error.status);
            if (typeof error.code === 'string') failure.code = error.code;
            throw failure;
          }
          throw error;
        }
      }
      ensureWritable();
      // A watchdog can switch phases while we are receiving a request.
      const body = async (request, limit) => {
        const value = await readJsonBody(request, limit);
        ensureWritable();
        return value;
      };
      const checkMatterOwner = () => {
        ensureWritable();
        requireOwner('请从当前工作区的浏览器页面操作事项。');
      };
      if (controls) {
        if (req.method !== 'POST') throw new UserError('请提交要执行的操作。', 405);
        checkMatterOwner();
        const input = await body(req);
        checkMatterOwner();
        if (path === '/api/artifacts/preview') {
          const preview = await previewArtifactVersion(runtime, input, { tasks, req });
          checkMatterOwner();
          return json(res, 200, preview);
        }
        return json(res, 200, await matterControl(path, input, checkMatterOwner));
      }
      if (workspacePath) {
        const check = () => {
          requireOwner('请从当前工作区的浏览器页面管理工作目录。');
          const frozen = freezeReason(selfUpdate);
          if (frozen) throw Object.assign(new UserError(frozen.message, 503), { code: frozen.code });
          if (mutating && (selfUpdate?.isWorkspaceUpdatePending?.() || selfUpdate?.isDraining?.()))
            throw Object.assign(new UserError('系统正在准备升级，请稍后再操作工作目录。', 409), { code: 'SELF_UPDATE_DRAINING' });
        };
        check();
        const input = req.method === 'POST' ? await body(req, 1_048_576) : undefined;
        check();
        const result = await workspaceRequest(runtime, services, req.method, path.slice('/api/workspace-hub/'.length), input);
        return json(res, 200, result);
      }
      if (credentialsPath) {
        const current = () => {
          requireOwner('请从当前工作区的浏览器页面管理凭据。');
          ensureWritable();
        };
        current();
        if (!runtime.credentials) throw new UserError('当前工作区尚未就绪。', 503);
        if (req.method === 'GET') return json(res, 200, runtime.credentials.list());
        if (req.method !== 'PUT') throw new UserError('凭据仅支持读取和保存。', 405);
        const input = await body(req, 410_000);
        current();
        const saved = await runtime.credentials.save(input, current);
        runtime.invalidateModelCatalog?.();
        return json(res, 200, saved);
      }
      if (tasksPath) {
        if (!tasks) throw new UserError('任务状态暂不可读取，请稍后重试', 503);
        if (req.method !== 'GET') throw new UserError('任务状态只支持读取', 405);
        const parameters = new URL(req.url, `http://${host}`).searchParams;
        if (path === '/api/tasks') return json(res, 200, tasks.list(parameters));
        const match = /^\/api\/tasks\/(JW-[A-Za-z0-9-]{1,196})$/.exec(path);
        if (match) return json(res, 200, tasks.detail(match[1], parameters));
        throw new UserError('未找到此任务', 404);
      }
      if (promptsPath) {
        if (path === '/api/prompts' && req.method === 'GET') return json(res, 200, await runtime.prompts());
        if (path === '/api/prompts' && req.method === 'PUT') return json(res, 200, await runtime.savePrompts(await body(req)));
        if (path === '/api/prompts/preview' && req.method === 'POST') return json(res, 200, await runtime.previewPrompts(await body(req)));
        throw new UserError('未找到此提示词操作', 404);
      }
      if (logsPath) {
        const { logs } = services;
        if (!logs) throw new UserError('运行日志暂不可用，请稍后重试', 503);
        if (req.method !== 'GET') throw new UserError('运行日志只支持读取', 405);
        if (path === '/api/logs') return json(res, 200, await logs.list(new URL(req.url, `http://${host}`).searchParams));
        if (path === '/api/logs/usage') return json(res, 200, await logs.usage(new URL(req.url, `http://${host}`).searchParams));
        if (path === '/api/logs/timeline') {
          const timeline = await logs.timeline(new URL(req.url, `http://${host}`).searchParams);
          try { attachTimelineArtifacts(timeline, await tasks?.timelineArtifacts?.(timeline.traceId)); }
          catch { attachTimelineArtifacts(timeline, null); }
          return json(res, 200, timeline);
        }
        const match = /^\/api\/logs\/([1-9][0-9]*)$/.exec(path);
        if (match && Number.isSafeInteger(Number(match[1]))) return json(res, 200, await logs.detail(Number(match[1])));
        throw new UserError('未找到此日志记录', 404);
      }
      if (systemPath) {
        if (!system) throw new UserError(systemError || '当前宿主尚未启用实例管理', 503);
        if (managed) {
          if (req.method === 'PUT' && managed[2] === 'parent-repository') {
            req.setTimeout?.(660_000);
            res.setTimeout?.(660_000);
          }
          const query = new URL(req.url, `http://${host}`).search;
          const response = await system.management(managed[1], { method: req.method, path: managed[2] + query,
            ...['GET', 'HEAD'].includes(req.method) ? {} : { body: await body(req, 4_004_096) } });
          return json(res, response.status, response.body);
        }
        if (await handleArtifactRequest({ path, req, res, system })) return;
        if (await handleConversationRequest({ path, req, res, system, readBody: body,
          isReadOnly: () => !!freezeReason(selfUpdate) || !!selfUpdate?.isDraining?.() })) return;
        if (path === '/api/system' && req.method === 'GET') {
          const view = new URL(req.url, `http://${host}`).searchParams.get('view');
          if (!view && req.headers.accept === 'application/x-ndjson') {
            const write = frame => {
              if (res.destroyed || res.writableEnded) return;
              if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
              res.write(JSON.stringify(frame) + '\n');
            };
            const snapshot = await system.get({ onExecution: value => write({ type: 'execution', value }) });
            write({ type: 'snapshot', value: snapshot });
            res.end();
            return;
          }
          return json(res, 200, await system.get(view === 'topology' ? { view } : undefined));
        }
        if (path === '/api/system' && req.method === 'PUT') return json(res, 200, await system.save(await body(req, 400000), { requireOwner }));
        if (path === '/api/system/copy-plan' && req.method === 'POST') return json(res, 200, await system.copyPlan(await body(req, 400000)));
        const copyContextMatch = /^\/api\/system\/([a-z][a-z0-9-]{0,47})\/copy-context$/.exec(path);
        if (copyContextMatch && req.method === 'GET') {
          const params = new URL(req.url, `http://${host}`).searchParams;
          return json(res, 200, await system.copyContext(copyContextMatch[1], params.get('includeDescendants') !== 'false'));
        }
        const promptPreview = /^\/api\/system\/([a-z][a-z0-9-]{0,47})\/prompts\/preview$/.exec(path);
        if (promptPreview && req.method === 'POST') return json(res, 200, await system.previewPrompts(promptPreview[1], await body(req, 400000)));
        if (instance && !instance[2] && req.method === 'GET') return json(res, 200, await system.detail(instance[1]));
        if (instance?.[2] && req.method === 'POST') {
          const input = await body(req);
          if (Object.keys(input).some(key => !['revision', 'view', 'recoveryId'].includes(key)) || !Number.isSafeInteger(input.revision)
            || input.recoveryId !== undefined && (instance[2] !== 'start' || typeof input.recoveryId !== 'string' || !input.recoveryId || input.recoveryId.length > 128)
            || input.revision < 0 || input.view !== undefined && input.view !== 'topology') throw new UserError('实例操作参数不正确');
          return json(res, 200, await system.action(instance[1], instance[2], input.revision, { view: input.view, recoveryId: input.recoveryId }));
        }
        throw new UserError('未找到此实例操作', 404);
      }
      if (req.method === 'GET' && path === '/api/state') {
        const headers = { 'Cache-Control': 'private, no-store' };
        const condition = req.headers['if-none-match'];
        const notModified = tag => {
          res.writeHead(304, { ...headers, ETag: tag });
          res.end();
        };
        let reliable = true;
        const unavailable = () => { reliable = false; };
        let version = readStateVersion(runtime, unavailable);
        if (condition && version) {
          const tag = stateTag(req, version, stateFields(req));
          if (!tag) unavailable();
          if (matchesStateTag(condition, tag) && version === readStateVersion(runtime, unavailable) && reliable) return notModified(tag);
        }
        // The model read can suspend. Recheck the version covering the actual
        // snapshot so a concurrent commit cannot lend its tag to an older body.
        const state = await runtime.state({ onVersion: value => { version = value; } });
        const view = stateFields(req);
        const tag = reliable && version && version === readStateVersion(runtime) ? stateTag(req, version, view) : null;
        // A due catalog refresh may have supplied the first usable validator.
        if (matchesStateTag(condition, tag)) return notModified(tag);
        res.writeHead(200, { ...headers, ...(tag ? { ETag: tag } : {}), 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ...state, ...view.fields }));
        return;
      }
      if (path === '/api/context-tags') {
        if (req.method === 'GET') return json(res, 200, await runtime.contextTags());
        if (req.method === 'PUT') return json(res, 200, await runtime.saveContextTags(await body(req, 2_097_152)));
        throw new UserError('不支持此上下文标签操作', 405);
      }
      if (projectsMattersPath) {
        const { modelTests } = services;
        // All four endpoints return the whole view, including deleted projects.
        // Only the browser owner may see local paths or environment overrides.
        const projectResponse = view => {
          if (!isOwner()) {
            for (const project of view.projects ?? []) delete project.assets;
            for (const row of view.trash ?? []) if (row.project) delete row.project.assets;
          }
          return json(res, 200, matterControlView(runtime, view));
        };
        const modelTest = /^\/api\/projects-matters\/projects\/([a-z0-9][a-z0-9_-]{0,47})\/model-test$/.exec(path);
        if (modelTest) {
          if (!modelTests) throw new UserError('项目模型验证尚未就绪', 503);
          if (!['GET', 'PUT'].includes(req.method)) throw new UserError('不支持此配置操作', 405);
          // A live API peer can pass requestRejection too. Only DSH's
          // authenticated browser owner controls this local profile's projects.
          const owner = () => {
            ensureWritable();
            const peer = ctx.connection.admit?.(req)?.peer;
            return !!peer && peer === ctx.connection.browserPeer && peer.principal?.kind === 'owner';
          };
          if (!owner()) throw new UserError('仅此本机工作区的负责人可管理测试连接', 403);
          const change = req.method === 'PUT' ? await body(req, 16384) : undefined;
          return json(res, 200, await modelTests.api(modelTest[1], change, owner));
        }
        if (path === '/api/projects-matters' && req.method === 'GET') {
          const view = await runtime.projectsMatters();
          return projectResponse(modelTests ? modelTests.mark(view) : view);
        }
        if (path === '/api/projects-matters/projects' && req.method === 'PUT') {
          const input = await body(req, 1_048_576);
          if ('assets' in input || input.action === 'delete' && runtime.store.setting('projects-matters').value.projects
              .some(p => p.id === input.id && p.assets)) requireOwner('请从当前工作区的浏览器页面修改项目来源。');
          return projectResponse(await runtime.saveProject(input));
        }
        if (path === '/api/projects-matters/matters' && req.method === 'PUT') {
          const { action, id, ...fields } = await body(req, 1_048_576);
          const actions = new Map([['pause','pause'], ['resume','resume'], ['cancel','cancel'], ['delete','cancel'],
            ['close_early','complete'], ['mark_done','complete'], ['reopen','reopen'], ['record_decision','answer'],
            ['accept_done','review'], ['accept_advance','review']]);
          if (actions.has(action)) {
            checkMatterOwner();
            const operation = actions.get(action);
            const input = { requestId: randomUUID(), ...fields, ...(action === 'delete' && { delete: true }),
              ...(action === 'mark_done' && { markDone: true }), ...(operation === 'review' && { decision: action }) };
            return json(res, 200, await matterControl('/api/matters/' + id + '/' + operation, input, checkMatterOwner));
          }
          if (fields.involvement === 'auto' && !runtime.store.autonomyGrant(id)?.valid)
            throw new UserError('请选中这件事，在对话中确认允许自动推进。', 403);
          if (action === 'batch_dispatch' && Array.isArray(fields.ids)) {
            const pending = runtime.store.db.prepare("SELECT 1 FROM work_control_outbox WHERE matter_id=? AND state IN ('pending','waiting')");
            for (const selected of fields.ids) {
              if (typeof selected !== 'string') throw new UserError('请核对所选事项。');
              const prior = getMatterById(runtime.store, selected)?.matter;
              if (pending.get(selected) || prior?.status === 'paused' && prior.workRefs.length)
                throw new UserError('请先核对所选事项的暂停状态，再分别确认继续。', 409);
            }
          }
          if (action === 'update' || action === 'assign' || action === 'restore_plan') {
            const prior = getMatterById(runtime.store, id)?.matter;
            const status = fields.status ?? fields.targetStatus;
            if (prior?.workRefs.length && (status && status !== prior.status || action === 'restore_plan'))
              throw new UserError('这件事已关联团队工作，请先在事项中确认操作。', 409);
          }
          return projectResponse(await runtime.saveMatter({ action, ...(id !== undefined && { id }), ...fields }));
        }
        if (path === '/api/projects-matters/trash' && req.method === 'PUT') {
          const input = await body(req, 1_048_576);
          if (runtime.store.setting('projects-matters').value.trash?.some(row =>
            (input.action === 'empty' || row.id === input.trashId) && row.project?.assets))
            requireOwner('请从当前工作区的浏览器页面管理项目来源。');
          return projectResponse(await runtime.saveProjectsTrash(input));
        }
        const auditMatch = /^\/api\/projects-matters\/matters\/([a-z0-9][a-z0-9_-]{0,63})\/audit$/.exec(path);
        if (auditMatch && req.method === 'GET') return json(res, 200, matterAudit(runtime, tasks, auditMatch[1]));
        throw new UserError('未找到此项目与事项操作', 404);
      }
      if (comparePath) {
        if (req.method !== 'POST') throw new UserError('指标比较只支持 POST', 405);
        return json(res, 200, await compareMetricLedgers(await body(req)));
      }
      if (path === '/api/rsi/release-binding') {
        if (req.method !== 'GET') throw new UserError('研发工单授权只支持读取', 405);
        const params = new URL(req.url, `http://${host}`).searchParams;
        const id = params.get('observation'), workRef = params.get('workRef');
        const conversationId = params.get('conversationId'), userMessageId = params.get('userMessageId');
        if (params.size !== 4 || !/^[a-f0-9]{64}$/.test(id) || !/^JW-[A-Za-z0-9-]{1,196}$/.test(workRef) ||
          !conversationId || conversationId.length > 196 || /[\u0000-\u001f]/.test(conversationId) ||
          !/^[a-zA-Z0-9-]{8,80}$/.test(userMessageId)) throw new UserError('研发工单授权参数不正确', 400);
        return json(res, 200, releaseBinding(runtime, system, { id, workRef, conversationId, userMessageId }));
      }
      if (path === '/api/rsi/suggestions' || path === '/api/rsi/preview') {
        if (req.method !== 'GET') throw new UserError('研发建议只支持读取', 405);
        const workspace = runtime.config?.workspace;
        const available = typeof workspace === 'string' && isAbsolute(workspace) &&
          runtime.config.systemManagement !== false && runtime.allowed('jarvis_work_submit');
        if (path === '/api/rsi/suggestions') {
          const suggestions = available ? await developmentSuggestions(workspace) : [];
          if (!suggestions.length || workspace !== runtime.config?.workspace || runtime.config.systemManagement === false ||
            !runtime.allowed('jarvis_work_submit')) return json(res, 200, { suggestions: [] });
          return json(res, 200, researchSuggestions(runtime, system, tasks, suggestions));
        }
        if (!available) throw new UserError('当前不能预览研发交办', 403);
        const params = new URL(req.url, `http://${host}`).searchParams;
        const id = params.get('id'), mode = params.get('mode');
        if (params.size !== 2 || !/^[a-f0-9]{64}$/.test(id) || !['verify', 'repair', 'draft'].includes(mode)) {
          throw new UserError('研发预览参数不正确', 400);
        }
        const preview = await developmentPreview(workspace, id, mode).catch(() => {
          throw new UserError('研发建议已失效或超出可预览范围，请刷新', 409);
        });
        return json(res, 200, preview);
      }
      if (req.method === 'GET' && path === '/api/notifications') {
        const parameters = new URL(req.url, `http://${host}`).searchParams;
        return json(res, 200, runtime.notifications(Number(parameters.get('cursor') || 0), Number(parameters.get('limit') || 20)));
      }
      if (req.method === 'POST' && path === '/api/notifications/retry') return json(res, 200, await runtime.retryNotifications(await body(req)));
      if (req.method === 'GET' && path === '/api/tools') return json(res, 200, runtime.tools());
      if (req.method === 'PUT' && path === '/api/tools') return json(res, 200, runtime.saveTool(await body(req)));
      if (req.method === 'PUT' && path === '/api/basic') return json(res, 200, runtime.saveBasic(await body(req)));
      if (req.method === 'PUT' && path === '/api/model') {
        const saved = await runtime.saveModel(await body(req));
        if (typeof system?.syncRootModel === 'function' && saved?.value?.endpoint && saved?.value?.model) {
          try {
            await system.syncRootModel({
              provider: saved.value.endpoint,
              model: saved.value.model,
              ...(saved.value.reasoning && saved.value.reasoning !== 'default' ? { reasoningEffort: saved.value.reasoning } : {}),
            });
          } catch {
            const message = '对话模型已保存，但集团模型未能同步。请刷新后核对设置再试。';
            ctx.logger?.warn(message);
            throw new UserError(message, 503);
          }
        }
        return json(res, 200, saved);
      }
      if (req.method === 'POST' && path === '/api/models/refresh') {
        return json(res, 200, await runtime.refreshModels((await body(req)).force === true));
      }
      if (req.method === 'POST' && path === '/api/stop') return json(res, 200, { stopped: runtime.stop((await body(req)).id) });
      if (req.method === 'DELETE' && path === '/api/conversation') { await runtime.clear(); return json(res, 200, { cleared: true }); }
      if (req.method === 'POST' && path === '/api/chat') {
        const input = await body(req);
        const controller = new AbortController();
        const disconnect = () => controller.abort();
        res.on('close', disconnect);
        try {
          await runtime.chat(input, event => {
            if (res.destroyed) return;
            if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
            res.write(JSON.stringify(event) + '\n');
          }, controller.signal);
        } finally { res.off('close', disconnect); if (res.headersSent) res.end(); }
        return;
      }
      if (req.method === 'GET') {
        if (path === '') { res.writeHead(302, { Location: '/jarvis/' }); res.end(); return; }
        const file = path === '/' ? 'index.html' : path.slice(1);
        if (file === 'organization.js') {
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.end(readFileSync(organizationBundle, 'utf8')); return;
        }
        if (files.has(file)) {
          let content = readFileSync(join(publicDir, file), 'utf8');
          if (file === 'index.html') content = content.replaceAll('href="/', 'href="/jarvis/').replaceAll('src="/', 'src="/jarvis/').replace('<script src="/jarvis/settings.js">', '<script src="/jarvis/dsh-tools.js"></script>\n<script src="/jarvis/settings.js">');
          res.writeHead(200, { 'Content-Type': (file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'text/javascript') + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'" });
          res.end(content); return;
        }
      }
      throw new UserError('未找到此页面', 404);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const known = error instanceof UserError || error instanceof SystemControlError;
      json(res, known ? error.status : 500, {
        error: known ? error.message : '服务暂时无法处理请求',
        ...(error instanceof UserError && error.status === 409 && Number.isSafeInteger(error.statsVersion)
          ? { statsVersion: error.statsVersion } : {}),
        ...(known && typeof error.code === 'string' ? { code: error.code } : {}),
        ...(error instanceof UserError && error.code === 'SELF_UPDATE_BUSY_CHANGED' ? { busy: error.busy } : {}),
        ...(known && Array.isArray(error.blockers) ? { blockers: error.blockers } : {}),
        ...(known && Array.isArray(error.conflicts) ? { conflicts: error.conflicts } : {}),
        ...(known && typeof error.recoveryRequired === 'boolean' ? { recoveryRequired: error.recoveryRequired } : {}),
        ...(known && typeof error.interrupted === 'boolean' ? { interrupted: error.interrupted } : {}),
        ...(known && typeof error.warning === 'string' && error.warning ? { warning: error.warning } : {}),
      });
    }
  };
}

function researchSuggestions(runtime, system, tasks, suggestions) {
  const page = { suggestions };
  const organization = runtime.gateway?.organization;
  if (!tasks || !system?.manager || organization?.manager !== system.manager || !runtime.allowed('jarvis_work_query')) return page;
  const binding = runtime.store.sessionBinding(), workspace = runtime.config.workspace;
  if (binding?.status !== 'ready') return page;
  for (const item of suggestions) {
    const modes = item.sourceAvailable ? ['investigate', 'verify', 'draft', 'repair'] : ['investigate'];
    for (const mode of modes) {
      try {
        const withSource = mode !== 'investigate', scope = withSource ? mode : 'verify';
        const { request, snapshot } = prepareResearch(workspace, item.id, withSource, scope);
        const receipt = organization.acceptedResearch(request.issue, binding, snapshot);
        if (!receipt) continue;
        const turn = runtime.store.turn(receipt.userMessageId);
        if (turn?.id !== receipt.userMessageId || turn.source !== 'user' || turn.role === 'assistant' ||
          turn.conversationId !== binding.conversationId || turn.generation !== binding.generation ||
          turn.dshSessionId !== binding.dshSessionId || turn.selectedWorkRef || turn.selectedQuestionId ||
          turn.replyContext || turn.contextTagIds?.length || turn.contextTags?.length ||
          !turn.gatewayReceipts?.some(row => row.operation === 'new' && ['queued', 'replayed'].includes(row.status) &&
            row.commandId === receipt.commandId && row.workRef === receipt.workRef && row.receivedAt === receipt.receivedAt)) continue;
        // A new observation may reproduce the same failure. Rebuild the
        // original authorization; never substitute the new observation ID.
        const id = /^\[RSI-RESEARCH\/([a-f0-9]{64})\]/.exec(turn.user)?.[1];
        if (!id) continue;
        const original = id === item.id ? request : prepareResearch(workspace, id, withSource, scope).request;
        if (original.issue !== request.issue || original.text !== turn.user || withSource && receipt.authorization !== turn.user ||
          !tasks.matchesResearchReceipt(binding, receipt, turn.user)) continue;
        (item.works ??= {})[mode] = receipt.workRef;
        page.binding = binding;
      } catch { /* Missing or stale records cannot authorize a historical link. */ }
    }
  }
  return page;
}

function releaseBinding(runtime, system, { id, workRef, conversationId, userMessageId }) {
  const { workspace } = runtime.config;
  const organization = runtime.gateway.organization;
  if (!runtime.allowed('jarvis_work_query') || runtime.config.systemManagement === false || !system?.manager ||
    organization?.manager !== system.manager || !isAbsolute(workspace || '')) throw new UserError('当前不能查询研发工单授权', 403);
  const denied = new UserError('无法核对原研发工单授权', 409);
  const binding = runtime.store.sessionBinding(), turn = runtime.store.turn(userMessageId);
  if (binding?.status !== 'ready' || binding.conversationId !== conversationId || turn?.id !== userMessageId ||
    turn.source !== 'user' || turn.role === 'assistant' || typeof turn.user !== 'string' ||
    turn.conversationId !== conversationId || turn.generation !== binding.generation || turn.dshSessionId !== binding.dshSessionId ||
    turn.selectedWorkRef || turn.selectedQuestionId || turn.replyContext || turn.contextTagIds?.length || turn.contextTags?.length) throw denied;
  const mode = turn.user.includes('[RSI-DRAFT/') ? 'draft' : turn.user.includes('[RSI-AUTO-REPAIR/') ? 'repair' : 'verify';
  const origin = { userMessageId, conversationId, sessionId: binding.dshSessionId, generation: binding.generation };
  try {
    const { request, snapshot } = prepareResearch(workspace, id, true, mode);
    if (turn.user !== request.text || !canVerifyResearchSource(snapshot) ||
      !organization.matchesResearchWork(request.issue, workRef, origin, request.text, snapshot)) throw denied;
    return { id, workRef, conversationId, userMessageId, sourceDigest: snapshot.digest, issue: request.issue, mode };
  } catch { throw denied; }
}

const VALID_ARTIFACT_URL = /^\/jarvis\/api\/system\/[a-z][a-z0-9-]{0,47}\/artifacts\/[^?#]+\/[^?#]+$/;

function validArtifactItem(art) {
  if (!art || typeof art.url !== 'string' || !VALID_ARTIFACT_URL.test(art.url)) return null;
  const downloadUrl = typeof art.downloadUrl === 'string' && art.downloadUrl === `${art.url}?download=1`
    ? art.downloadUrl
    : `${art.url}?download=1`;
  return {
    title: typeof art.title === 'string' && art.title.trim() ? art.title.trim() : (typeof art.name === 'string' && art.name.trim() ? art.name.trim() : '交付文件'),
    url: art.url,
    downloadUrl,
  };
}

function matterAudit(runtime, tasks, matterId) {
  const found = getMatterById(runtime.store, matterId);
  if (!found) throw new UserError('未找到目标事项', 404);
  const { matter } = found;
  const conversationId = matter.conversationId || runtime.store.sessionBinding()?.conversationId;
  const params = conversationId ? new URLSearchParams({ conversationId }) : null;
  const refSet = new Set(matter.workRefs);
  const tickets = [];
  const fileMap = new Map();

  for (const workRef of matter.workRefs) {
    let item = null;
    if (tasks) {
      if (params) {
        try { item = tasks.detail(workRef, params)?.item || null; } catch { item = null; }
      }
      if (!item && typeof tasks.detailByRef === 'function') {
        try { item = tasks.detailByRef(workRef) || null; } catch { item = null; }
      }
    }
    const departments = new Set([item?.execution?.name, ...(item?.admissions ?? []).map(entry => entry.name)].filter(Boolean));
    tickets.push({
      workRef,
      traceId: item?.logs?.traceId || null,
      organizationName: [...departments].join('、') || item?.organization?.name || '',
      status: item?.statusLabel || item?.status || (item ? '' : '暂无实时快照'),
      summary: item?.acceptance?.summary || item?.progress?.summary || item?.title || '',
    });
    if (Array.isArray(item?.delegations)) {
      for (const del of item.delegations) {
        if (!Array.isArray(del?.artifacts)) continue;
        for (const art of del.artifacts) {
          const clean = validArtifactItem(art);
          if (clean && !fileMap.has(clean.url)) fileMap.set(clean.url, clean);
        }
      }
    }
  }

  try {
    const turns = runtime.gateway?.viewTurns ? runtime.gateway.viewTurns(runtime.store.turns()) : runtime.store.turns();
    for (const turn of turns) {
      if (!Array.isArray(turn?.artifacts)) continue;
      const turnRefs = [
        ...(turn.workRefs || []).map(r => (typeof r === 'string' ? r : r?.workRef)),
        ...(turn.gatewayReceipts || []).map(r => r?.workRef),
      ];
      if (!turnRefs.some(ref => refSet.has(ref))) continue;
      for (const art of turn.artifacts) {
        const clean = validArtifactItem(art);
        if (clean && !fileMap.has(clean.url)) fileMap.set(clean.url, clean);
      }
    }
  } catch { /* Graceful audit degradation: partial turns cannot block viewing available ticket metadata. */ }

  return { matterId, tickets, files: [...fileMap.values()] };
}

const workspaceActions = new Map([
  ['detect', ['input']],
  ['preflight', ['projectIds', 'matterIds', 'scopes', 'adHocMounts']],
  ['land', ['workRef', 'revName', 'alias', 'mode', 'targetBranch']],
  ['writeback', ['workRef', 'revName', 'alias']],
  ['undo', ['workRef', 'kind', 'receiptId']],
  ['cleanup-legacy', ['dryRun', 'organizationIds']],
  ['slots/acknowledge', ['slotId']],
]);

// A profile prefix and project key can be separated by dots. Each part
// must be nonempty, followed by one colon and a canonical slot index.
const recoverySlotId = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*:(?:0|[1-9]\d*)$/u;

function workspaceRequest(runtime, services, method, action, input) {
  const revision = /^revisions\/([^/]+)$/.exec(action);
  const read = !!revision || action === 'status' || action === 'legacy-workspaces';
  const keys = workspaceActions.get(action);
  if (!read && !keys) throw new UserError('未找到这个工作目录操作。', 404);
  if (method !== (read ? 'GET' : 'POST')) throw new UserError('请求方式不正确。', 405);
  if (!read && Object.keys(input).some(key => !keys.includes(key))) throw new UserError('请求中有不支持的选项。');
  const workRef = revision?.[1] ?? input?.workRef;
  if ((revision || keys?.includes('workRef')) && !isWorkRef(workRef)) throw new UserError('请提供有效的任务编号。');
  if (action === 'land' || action === 'writeback') {
    if (typeof input.revName !== 'string' || !/^r[1-9]\d*$/.test(input.revName)) throw new UserError('请指定有效的版本。');
    if ((action === 'writeback' || input.alias !== undefined) && (typeof input.alias !== 'string' ||
        !input.alias.trim() || /[/\\:\0]|\.$/.test(input.alias))) throw new UserError('请指定有效的来源别名。');
    if (action === 'land' && (!['merge', 'branch', 'patch'].includes(input.mode) ||
        input.targetBranch !== undefined && (typeof input.targetBranch !== 'string' ||
        !input.targetBranch || /(^-|\.\.|@\{|[\x00-\x20~^:?*\[\\]|[./]$)/.test(input.targetBranch))))
      throw new UserError('请检查应用方式和目标分支。');
  }
  if (action === 'undo' && (!['git', 'folder'].includes(input.kind) || typeof input.receiptId !== 'string' || !input.receiptId))
    throw new UserError('请指定要撤销的操作和记录编号。');
  if (action === 'slots/acknowledge' && (typeof input.slotId !== 'string' || input.slotId.length > 128 ||
      !recoverySlotId.test(input.slotId)))
    throw new UserError('请提供有效的工作目录编号。');
  if (action === 'cleanup-legacy' && (input.dryRun !== undefined && typeof input.dryRun !== 'boolean' ||
      input.organizationIds !== undefined && (!Array.isArray(input.organizationIds) ||
      input.organizationIds.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id)))))
    throw new UserError('请检查清理方式和部门编号。');
  const store = runtime.openWorkspaceHub();
  const ops = runtime.workspaces;
  if (revision) return ops.read(() => ops.history(workRef));
  if (action === 'legacy-workspaces') return legacyWorkspaces(runtime, services);
  if (action === 'status') return {
    available: true, dataRoot: store.dataRoot, diskFreeBytes: ops.api.getDiskFreeBytes(store.dataRoot),
    activeBlocking: store.getActiveBlockingWork().map(({ kind, workRef, ownerAlive }) => ({ kind, workRef, ownerAlive })),
    recoverySlots: typeof store.listRecoverySlots === 'function' ? store.listRecoverySlots() : [],
    legacySummary: legacyWorkspaces(runtime, services),
  };
  // This guarded POST only confirms an already recovered directory in a
  // synchronous store transaction. An empty workRef in hub_operations would
  // make an unassigned slot appear busy during its own check.
  if (action === 'slots/acknowledge') return ops.read(() => {
    if (typeof store.acknowledgeRecoveredSlotById !== 'function')
      throw new UserError('暂时无法确认工作目录的状态，请稍后再试。', 503);
    return store.acknowledgeRecoveredSlotById(input.slotId);
  });
  if (action === 'detect') return ops.read(() => ops.detect(input.input));
  if (action === 'preflight') return ops.read(() => ops.preflight(input));
  if (action === 'cleanup-legacy' && input.dryRun !== false)
    return ops.read(() => legacyWorkspaces(runtime, services, input));
  return ops.run(action, workRef, id => {
    if (action === 'cleanup-legacy') return legacyWorkspaces(runtime, services, input, id);
    if (action === 'undo') return ops.undo(id, input);
    return ops.applyRevision(id, action === 'land' ? 'git' : 'folder', input);
  }, input);
}
