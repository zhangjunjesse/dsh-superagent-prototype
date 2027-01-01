import { UserError, parseName } from '../config.mjs';
import { releaseAuthorization } from '../process-runtime/release-sync.mjs';
import { Store, assertChatSubmission, replaysChatTurn } from '../store.mjs';
import { ModelDiscovery } from './model-discovery.mjs';
import { DesktopModels } from './desktop-model-client.mjs';
import { JarvisGateway, currentInputSource, gatewayToolNames } from './gateway.mjs';
import { JarvisPrompts, isOrgMutation, withoutOrgManagement } from './prompts.mjs';
import { createOrgManagementExecutor, orgControlToolName, orgInspectToolName, orgManagementToolDefinitions, orgManagementToolNames, projectMatterControl } from './org-management-tools.mjs';
import { ensureWorkMatterLinks } from './work-matter-ledger.mjs';
import { reconcileRemoteOperation } from './matter-control.mjs';
import { showForegroundQuestions } from './reply-context.mjs';
import { credentialTool } from './credentials.mjs';
import { brainDirectToolNames, isBrainDirectTool, readCapabilityDefinitions, bindDailyGlob, executeReadCapability, organizationDirectoryName, recentReportsReadName } from './read-capabilities.mjs';
import { readContextTagsView, saveContextTags as persistContextTags, normalizeContextTagIds, resolveContextTagsSnapshot, formatContextTagsForTurnContent } from '../context-tags.mjs';
import { readProjectsMattersView, mutateProject, mutateMatter, mutateTrash, prepareTurnEndScope, extractAndApplyMatterUpdate, recoverMatterDispatch, restoreMatterReceipts, preserveMatterDispatches, stripMatterDirectiveBlock, projectReadToolName, projectToolNames, projectToolDefinitions, executeProjectTool, detectExplicitInvolvementIntent, requiresRemoteBranchWrite } from '../projects-matters.mjs';
import { assertCoordinateFields, checkProjectCoordinateBytes, collectWorkAssetScopes, normalizeAssetBranches,
  normalizeAssetSource, normalizeDefaultBranch, normalizeProjectAssets, PROJECTS_MATTERS_SETTING_ID } from '../projects-matters.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { chmodSync, closeSync, constants, copyFileSync, createReadStream, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { commandFingerprint, commandId, UserContextSchema } from '../../lib/jarvis-gateway.js';
import { serialize } from 'node:v8';
import { symbols } from '@deepseek-ai/cordis';
import { isTokenDelta } from '@deepseek-ai/dsh-llm';

export const defaults = { endpoint: '', model: '', temperature: '', maxTokens: '', reasoning: 'default', timeout: '120', stream: true };
const maxChatSeconds = 3600;
const maxReasoningChars = 200000;
const normalizeReasoning = value => typeof value === 'string' && value.trim() ? value.slice(0, maxReasoningChars) : '';
const stoppingReply = '上一条回复还在停止，请稍后再试。';
const chatProgressEvents = new Set([
  'turn/start', 'turn/end', 'step/start', 'step/end', 'tool/call', 'tool/result',
  'assistant/delta', 'assistant/message', 'delivery-accepted', 'session-log-deepseek/delivery-accepted',
]);
const initiallyAllowed = new Set([credentialTool.name, ...brainDirectToolNames, 'jarvis_work_query', 'jarvis_work_submit', ...projectToolNames, ...orgManagementToolNames]);
const retryOrgDenied = '重新生成回复时仅可只读核对组织状态，不能重复执行组织修改或启停操作。';
const activityHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fingerprint = work => activityHash(work.map(item => [item.kind, item.id]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));

// Check a new discovery result against the current inputs synchronously.
// Only descriptors that receive a default need a copy. A change in discovery's
// output format will disable validation until this check agrees with it.
function currentCatalogDigest(raw, { route, defaults, status }) {
  const groups = raw.groups.map(group => {
    if (group.id !== route?.provider) return group;
    const models = group.models.map(model => {
      const level = defaults[model.id];
      if (!level || !model.reasoning?.efforts.some(item => item.id === level)) return model;
      return { ...model, reasoning: { ...model.reasoning, defaultEffort: level } };
    });
    return { ...group, models };
  });
  return activityHash({ ...raw, groups, refreshable: Boolean(route), status });
}

export function callConfig(value) {
  return { provider: value.endpoint, model: value.model,
    ...(value.reasoning !== 'default' ? { reasoningEffort: value.reasoning } : {}),
    ...(value.temperature !== '' ? { temperature: Number(value.temperature) } : {}),
    ...(value.maxTokens !== '' ? { maxTokens: Number(value.maxTokens) } : {}) };
}

export function parseDshModel(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('模型配置格式不正确');
  if (Object.keys(value).some(key => !Object.hasOwn(defaults, key))) throw new UserError('包含当前会话不支持的模型参数');
  const result = {};
  for (const [key, initial] of Object.entries(defaults)) {
    if (typeof value[key] !== typeof initial) throw new UserError('模型配置字段不完整');
    result[key] = typeof initial === 'string' ? value[key].trim() : value[key];
  }
  if (!result.endpoint || !result.model || !result.reasoning) throw new UserError('请选择模型服务和模型');
  for (const [key, min, max, integer] of [['temperature', 0, 2, false], ['maxTokens', 1, 1000000, true], ['timeout', 1, maxChatSeconds, true]]) {
    if (result[key] === '' && key !== 'timeout') continue;
    const number = Number(result[key]);
    if (!result[key] || !Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) throw new UserError(`${key} 的数值范围不正确`);
  }
  return result;
}

function offlineExports(files) {
  if (!Array.isArray(files) || files.length > 256 || files.some(file =>
    !file || typeof file.path !== 'string' || !file.path.length || file.path.length > 1000 || /[\\:\0]/.test(file.path) ||
    file.path.split('/').some(part => !part || /[. ]$/.test(part)) ||
    typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) ||
    new Set(files.map(file => file.path)).size !== files.length)
    throw new UserError('请确认每个导出文件的相对路径和 SHA-256 校验值。', 400);
  return files.map(({ path, sha256 }) => ({ path, sha256 }));
}

// Accept structured authority only from the original user turn or private
// process submission. No model-generated summary or project label is a grant.
function deliveryAuthority(input) {
  const { remoteWriteAuthorized, remoteGrants, offlineSourceExports } = input;
  const bad = () => { throw new UserError('请核对允许操作的仓库、分支和操作范围。', 400); };
  if (remoteWriteAuthorized !== undefined && typeof remoteWriteAuthorized !== 'boolean') bad();
  if (remoteGrants !== undefined) {
    if (!remoteGrants || typeof remoteGrants !== 'object') bad();
    const list = Array.isArray(remoteGrants) ? remoteGrants : remoteGrants.role ? [remoteGrants] : Object.values(remoteGrants);
    if (!list.length || list.length > 8) bad();
    for (const grant of list) {
      if (!grant || !['read-verify','branch-write','release-merge'].includes(grant.role) ||
          ((Array.isArray(remoteGrants) || grant === remoteGrants) && !grant.repoId && !grant.repository && !grant.slug) ||
          ['workRef','repoId','projectId','repository','slug','headBranch','baseBranch'].some(key =>
            grant[key] !== undefined && (typeof grant[key] !== 'string' || !grant[key].trim())) ||
          ['allowPush','draftOnly'].some(key => grant[key] !== undefined && typeof grant[key] !== 'boolean') ||
          grant.draftOnly && (!grant.headBranch || !grant.baseBranch) ||
          grant.allowedActions !== undefined && (!Array.isArray(grant.allowedActions) ||
            grant.allowedActions.some(action => typeof action !== 'string' || !action))) bad();
    }
  }
  return { ...(remoteWriteAuthorized !== undefined && { remoteWriteAuthorized }),
    ...(remoteGrants !== undefined && { remoteGrants: structuredClone(remoteGrants) }),
    ...(offlineSourceExports !== undefined && { offlineSourceExports: offlineExports(offlineSourceExports) }) };
}

export function resolveChatDeliveryAuthority(input, { store, binding, requestedTagIds, text }) {
  const authority = deliveryAuthority(input);
  if (authority.remoteWriteAuthorized !== undefined || authority.remoteGrants !== undefined ||
      typeof text === 'string' && /^\[RSI-RESEARCH\/[a-f0-9]{64}\](?:\n|$)/.test(text.trim())) return authority;
  const matterIds = Array.isArray(requestedTagIds)
    ? requestedTagIds.filter(id => typeof id === 'string' && id.startsWith('matter:'))
      .map(id => id.slice('matter:'.length))
    : [];
  if (!matterIds.length) return authority;
  const matters = store.setting(PROJECTS_MATTERS_SETTING_ID)?.value?.matters;
  if (!Array.isArray(matters)) return authority;
  const byId = new Map(matters.map(matter => [matter.id, matter]));
  if (matterIds.every(id => {
    const matter = byId.get(id);
    return requiresRemoteBranchWrite(matter) && (!matter.conversationId || matter.conversationId === binding.conversationId);
  })) return { ...authority, remoteWriteAuthorized: true };
  return authority;
}

// The organization notification database only mirrors events. For work imported
// after a lost reply, read the owning process's immutable link and command together.
function importedCommand(rootDir, organization, workRef, conversationId) {
  const work = organization.work(workRef);
  if (!rootDir || work?.owner !== 'root' || work.conversation_id !== conversationId) return;
  const file = join(realpathSync(rootDir), 'instances', 'root', 'state', 'jarvis-gateway.sqlite');
  if (realpathSync(file) !== file) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250');
    const row = db.prepare(`SELECT c.value FROM work_links w JOIN commands c ON c.id=w.command_id
      WHERE w.work_ref=? AND json_extract(w.value,'$.workRef')=w.work_ref
        AND json_extract(w.value,'$.conversationId')=? AND json_extract(w.value,'$.commandId')=c.id
        AND json_extract(c.value,'$.id')=c.id AND c.transport!='rejected'
        AND (SELECT value FROM metadata WHERE key='identity')=?`)
      .get(workRef, conversationId, JSON.stringify(organization.rootIdentity));
    if (!row) return;
    const command = JSON.parse(row.value);
    if (command.origin && organization.operationOwner(command.origin.userMessageId) === work.owner) return command;
  } finally { db.close(); }
}

// Clearing the transcript replaces the native session, not the conversation.
// A command from an older session must match the durable switch journal.
function matchesDispatchSession(store, origin) {
  const binding = store.sessionBinding();
  if (binding?.conversationId !== origin.conversationId || !origin.sessionId ||
      !Number.isSafeInteger(origin.generation) || origin.generation < 0) return false;
  if (origin.generation === binding.generation) return origin.sessionId === binding.dshSessionId;
  return origin.generation < binding.generation && !!store.db.prepare(`SELECT 1 FROM session_switches
    WHERE phase IN ('binding-committed','projection-cleared','done')
      AND json_extract(value,'$.from.conversationId')=? AND json_extract(value,'$.from.generation')=?
      AND json_extract(value,'$.from.dshSessionId')=? LIMIT 1`)
    .get(origin.conversationId, origin.generation, origin.sessionId);
}

function applyMatterToTurn(store, turn, { onlyIfUnlinked = false } = {}) {
  const isResearchTurn = /^\[RSI-RESEARCH\/[a-f0-9]{64}\](?:\n|$)/.test((turn.user || '').trim());
  if (!isResearchTurn && (!onlyIfUnlinked || !turn.matterId)) {
    try {
      if (turn.status !== 'complete') {
        recoverMatterDispatch(store, turn);
        turn.assistant = stripMatterDirectiveBlock(turn.assistant, { streaming: true });
        return;
      }
      const applied = extractAndApplyMatterUpdate(store, {
        turn,
        kind: 'user',
        userText: turn.user,
        contextTags: turn.contextTags,
        gatewayReceipts: turn.gatewayReceipts,
        workRefs: turn.workRefs,
        conversationId: turn.conversationId,
      });
      turn.assistant = applied.assistantText;
      if (applied.matterId) {
        turn.matterId = applied.matterId;
        turn.matterSummary = applied.matterSummary;
      }
      return;
    } catch {
      // Fall through to stripping the directive block so turn completion never stalls.
    }
  }
  if (turn.assistant) {
    turn.assistant = stripMatterDirectiveBlock(turn.assistant, { streaming: turn.status !== 'complete' });
  }
}

// Hidden action buttons and matter records are not a delivered explanation.
// The chat renderer also hides quoted, list-prefixed and unclosed private fences.
const privateFences = ['jarvis-matter', 'jarvis-actions'];
// Match chat.js fenceMarker and fenceEnd on the original line. A list marker
// can precede an opener, but only a quote prefix may precede a closer.
function replyFence(line, opening) {
  const prefix = opening
    ? /[\p{Zs}\t\uFEFF]*(?:(>)|(?:[-*+]|\d+[.)])[\p{Zs}\t\uFEFF]+)/uy
    : /[\p{Zs}\t\uFEFF]*(>)[\p{Zs}\t\uFEFF]?/uy;
  let depth = 0, offset = 0, part;
  while ((part = prefix.exec(line))) {
    if (part[1]) depth++;
    offset = prefix.lastIndex;
  }
  const match = /^[\p{Zs}\t\uFEFF]*(`{3,}|~{3,})(.*)$/u.exec(line.slice(offset));
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null;
  return { depth, run: match[1], info: match[2].trim().toLowerCase() };
}

function hasVisibleReply(text) {
  if (typeof text !== 'string' || !text) return false;
  const lines = text.split(/\r\n?|[\n\u2028\u2029]/), visible = [];
  let fence;
  for (const [index, line] of lines.entries()) {
    const marker = replyFence(line, !fence);
    if (fence) {
      if (marker && marker.depth <= fence.depth && marker.run.startsWith(fence.run) && !marker.info) fence = undefined;
      continue;
    }
    // Match chat.js isMatterFence: the last line may contain only the
    // unfinished start of the marker, before the full name has arrived.
    if (marker?.info && privateFences.some(name => marker.info === name ||
        (index === lines.length - 1 && name.startsWith(marker.info)))) {
      fence = marker;
      continue;
    }
    // Quote markers frame a line in the UI but convey no visible wording.
    visible.push(line.replace(/^(?:[\p{Zs}\t\uFEFF]*>)+/u, ''));
  }
  // Removing format marks earlier could turn a malformed closer into a real
  // one and count the rest of a hidden block as an explanation.
  const content = visible.join('\n').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').trim();
  return content.length > 0 && !/^[-*_=\s]+$/.test(content);
}

export function isImmediateNextDeliveredTurn(store, conversationId, issuedTurnId, currentTurnId) {
  const binding = store.sessionBinding();
  if (binding?.status !== 'ready' || binding.conversationId !== conversationId) return false;
  // The store orders turns by insertion, including notifications. Only user
  // messages can confirm or interrupt a pending deletion.
  const turns = store.turns().filter(turn => turn.conversationId === conversationId &&
    turn.source !== 'gateway' && turn.role !== 'assistant');
  const issued = turns.at(-2), current = turns.at(-1);
  // Regeneration overwrites the same row. Its reply cannot retroactively
  // deliver a confirmation issued by the failed original attempt.
  const original = turn => turn?.source === 'user' && turn.attempt === 1 &&
    turn.dshSessionId === binding.dshSessionId && turn.generation === binding.generation;
  return original(issued) && original(current) && issued.id === issuedTurnId && current.id === currentTurnId &&
    issued.status === 'complete' && hasVisibleReply(issued.assistant);
}

// Publish a complete key without replacing another host's concurrent first
// write. A corrupt key is never silently regenerated over existing signatures.
function openMaterialHostKey(config) {
  const supplied = config.systemManagement?.materialHostKey;
  const invalid = () => new UserError('无法读取原件核对密钥，请检查工作区文件和访问权限。', 503);
  if (supplied !== undefined) {
    if (!(supplied instanceof Uint8Array) || supplied.byteLength !== 32) throw invalid();
    return Buffer.from(supplied);
  }
  if (!config.stateDir && config.dataFile === ':memory:') return randomBytes(32);
  const directory = config.stateDir || dirname(config.dataFile);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'material-host.key');
  if (!existsSync(path)) {
    const temporary = path + '.' + randomUUID();
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, randomBytes(32));
      fsyncSync(fd);
      try { linkSync(temporary, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally {
      closeSync(fd);
      rmSync(temporary, { force: true });
    }
  }
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size !== 32) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (current.dev !== entry.dev || current.ino !== entry.ino || !current.isFile() ||
        process.getuid && current.uid !== process.getuid()) throw invalid();
    if (process.platform !== 'win32' && (current.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    const key = readFileSync(fd);
    if (key.length !== 32) throw invalid();
    return key;
  } finally { closeSync(fd); }
}

// SQLite contains UI projections and Jarvis preferences; the DSH session owns model/tool history.
export class JarvisRuntime {
  constructor(ctx, config, { readOrganizationDirectory, readRecentReports, getSystem, executionHeld = false, dataRoot } = {}) {
    this.readRecentReports = readRecentReports;
    this.readOrganizationDirectory = readOrganizationDirectory;
    this.ctx = ctx; this.config = config; this.active = null; this.agent = null; this.disposers = []; this.bindings = []; this.gatewayToolDisposers = []; this.readToolDisposers = []; this.projectToolDisposers = [];
    this.lifecycleManaged = config.lifecycleManaged === true; this.nativeWork = new Map(); this.nativeTurns = new WeakMap(); this.sessionGuardAgents = new WeakSet(); this.retiredSessionIds = new Set(); this.capabilitySnapshots = new Map(); this.nativeSequence = 0;
    this.nativeServices = new Map(); this.nativeServiceHistory = new Map(); this.nativeServiceIds = new WeakMap(); this.nativeServiceSequence = 0;
    this.nativeSessionIds = new Set(); this.nativeSessionAgents = new Set(); this.nativeRoots = new Set(); this.nativeSessionRoots = new Map(); this.missingNativeServices = new Set();
    this.nativeUnknownJobs = new Map();
    if (this.lifecycleManaged) this.installNativeServices();
    this.catalogEpoch = 0;
    this.catalogSequence = 0;
    this.catalogViews = new WeakMap();
    this.toolCatalogRevision = 0;
    this.desktopModels = config.desktopModels === true ? new DesktopModels(ctx) : undefined;
    this.modelDiscovery = this.desktopModels ?? new ModelDiscovery({
      get: name => ctx.get(name),
      sessionController: { modelCatalog: () => this.modelCatalog(false, true) },
    }, config.modelDiscovery);
    this.executionHeld = executionHeld;
    this.workspaceDataRoot = dataRoot ?? config.workspaceHub?.dataRoot ?? config.dataRoot ??
      (process.env.SUPERJARVIS_DATA_DIR || join(homedir(), '.superjarvis'));
    if (executionHeld && existsSync(config.dataFile)) {
      // Store construction migrates settings and interrupts streaming turns.
      // Keep the committed projection available without running those writes.
      const wal = existsSync(config.dataFile + '-wal');
      if (wal !== existsSync(config.dataFile + '-shm') || existsSync(config.dataFile + '-journal'))
        throw new Error('Daily conversation database needs recovery');
      const uri = pathToFileURL(config.dataFile).href + (wal ? '?mode=ro' : '?mode=ro&immutable=1');
      const db = new DatabaseSync(uri, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      this.store = Object.create(Store.prototype, { db: { value: db } });
    } else this.openDailyStore(executionHeld ? ':memory:' : config.dataFile);
    this.orgToolDisposers = [];
    this.getSystem = config.systemManagement === false ? undefined : getSystem;
    this.gateway = new JarvisGateway(this);
    this.policy = this.store.setting('dsh-tools');
    this.installDescendantLifecycle();
    this.disposers.push(ctx.on('agent/created', ({ agent }) => {
      if (this.nativeSessionIds.has(agent.session.header?.parentSession)) this.rememberNativeAgent(agent);
      if (this.lifecycleManaged && (this.retiredSessionIds.has(agent.id) || agent.id === this.store.pendingSessionSwitch()?.target.dshSessionId)) this.guardSessionAgent(agent);
      if (!this.executionHeld && agent.id === this.sessionId() && !this.retiredSessionIds.has(agent.id)) this.decorate(agent);
    }));
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (this.lifecycleManaged && this.nativeSessionIds.has(session.id)) this.recordNativeJobUncertainty(session.id, [event]);
    }));
    const invalidateCatalog = () => this.invalidateModelCatalog();
    for (const event of ['settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated',
      'llm/adapters-updated', 'llm/models-updated'])
      this.disposers.push(ctx.on(event, invalidateCatalog));
    if (this.lifecycleManaged) {
      this.refreshRetiredSessions();
      const existing = this.ctx.agents?.get(this.sessionId());
      if (!executionHeld && existing && !this.retiredSessionIds.has(existing.id)) this.decorate(existing);
    }
    if (ctx.webServer?.register && config.systemManagement !== false) {
      const csrf = randomUUID();
      for (const [kind, path, action] of [
        ['exact', '/jarvis/api/repo-registry', 'registry'],
        ['exact', '/jarvis/api/repo-registry/operations/resolve', 'resolve'],
        ['prefix', '/jarvis/api/works', 'export'],
      ]) {
        const dispose = ctx.webServer.register({ kind, path, handler: repositoryHandler(this, csrf, action) });
        if (typeof dispose === 'function') this.disposers.push(dispose);
      }
    }
    if (!executionHeld && (dataRoot || config.workspaceHub || config.dataRoot ||
        process.env.SUPERJARVIS_DATA_DIR && existsSync(new URL('../workspace-hub/index.mjs', import.meta.url))))
      this.openWorkspaceHub();
  }
  openWorkspaceHub({ releasing = false } = {}) {
    if (this.workspaceHub) {
      if (this.workspaceSyncPending) {
        this.checkProjectAssetsWrite();
        this.workspaces.reconcileProjects();
      }
      return this.workspaceHub;
    }
    if (this.closing || this.executionHeld && !releasing)
      throw new UserError('工作目录还没准备好，请稍后再试。', 503);
    this.assertWriteAllowed();
    // Daily-only clients do not need to open the shared database. The host
    // opens it before starting any new work, including after verification.
    if (!existsSync(new URL('../workspace-hub/index.mjs', import.meta.url)))
      throw new UserError('安装包缺少工作目录组件，请安装完整版本。', 503);
    const api = createRequire(import.meta.url)('../workspace-hub/index.mjs');
    const file = this.config.dataFile;
    const profile = existsSync(file) ? realpathSync(file) : resolve(file);
    const store = openTaskStore(api, { dataRoot: this.workspaceDataRoot, tmutil: this.config.workspaceHub?.tmutil,
      hostKey: this.materialHostKey, browserStore: this.store,
      resolveConstraints: query => this.store.resolveMaterialConstraints(query, { hostKey: this.materialHostKey }) },
      'profile-' + activityHash(profile).slice(0, 32) + '.');
    try {
      const state = this.config.stateDir;
      const productionDataDir = state && (existsSync(state) ? realpathSync(state) : resolve(state));
      if (productionDataDir && (store.dataRoot === productionDataDir || store.dataRoot.startsWith(productionDataDir + sep)))
        this.runtimeTmpRoot = mkdtempSync(join(realpathSync(tmpdir()), 'sj-workspace-'));
      const pool = new api.WarmSlotPool({ store, productionDataDir, runtimeTmpRoot: this.runtimeTmpRoot,
        maxSlots: 6, queueTimeoutMs: 120_000, waitForSlot: true });
      const registry = new api.RepoRegistry(store.db);
      const inFlightOperations = new Set();
      const ledger = new api.ExternalOperationLedger(store.db, { inFlightOpIds: inFlightOperations });
      const subscriptions = new GithubSubscriptions(this, store, registry, api);
      store.repoRegistry = registry;
      store.repositories = new ProjectRepositories(this, store, registry, api);
      this.workspaces = new WorkspaceOperations(this, store, api);
      this.repoRegistry = registry;
      this.externalOperationLedger = ledger;
      this.inFlightOperations = inFlightOperations;
      this.githubSubscriptions = subscriptions;
      this.githubCollector = subscriptions.collector;
      this.workspaceHub = store;
      this.warmSlotPool = pool;
      if (this.repoOwners) store.repositories.syncOwners(this.repoOwners);
      if (this.repoBrokerForRecovery) void this.reconcilePendingOperations(this.repoBrokerForRecovery);
      return store;
    } catch (error) {
      store.close();
      this.removeRuntimeTmpRoot();
      throw error;
    }
  }
  removeRuntimeTmpRoot() {
    if (this.runtimeTmpRoot) rmSync(this.runtimeTmpRoot, { recursive: true, force: true });
    this.runtimeTmpRoot = undefined;
  }
  subscribeGithubRepositories(owner) {
    return this.githubSubscriptions?.subscribe(owner);
  }
  // The private host submission can carry per-file download permission and
  // a structured delivery purpose. Neither belongs in model tool arguments.
  captureWorkspaceOrder(config, request) {
    const { offlineSourceExports, remoteWriteAuthorized, remoteGrants, workType, userOriginGrant, ...origin } = request.origin;
    const authority = deliveryAuthority({ offlineSourceExports, remoteWriteAuthorized, remoteGrants });
    const store = this.openWorkspaceHub();
    const key = this.workspaceOrderKey(config, origin);
    const proof = JSON.stringify({ workType, userOriginGrant, ...authority });
    const binding = activityHash([origin.text, origin.at, request.input.request?.quote?.trim()]);
    store.db.prepare('INSERT OR IGNORE INTO workspace_order_attestations(id,binding,proof) VALUES (?,?,?)')
      .run(key, binding, proof);
    const prior = store.db.prepare('SELECT binding,proof FROM workspace_order_attestations WHERE id=?').get(key);
    if ((prior.binding !== binding || prior.proof !== proof) && (prior.proof !== '{}' || proof !== '{}'))
      throw new UserError('这条消息的授权与原记录不一致，请重新确认。', 409);
    return { ...request, origin };
  }
  workspaceOrderKey(config, origin) {
    return this.workspaceHub.projectKey(activityHash([config.instanceId, origin.conversationId, origin.userMessageId]));
  }
  authorizeOfflineSourceExports(workRef, body) {
    this.assertWriteAllowed();
    const files = offlineExports(body?.offlineSourceExports ?? body?.files ?? body);
    return this.gateway.authorizeOfflineSourceExports(workRef, files);
  }
  async recordWorkspaceOrigin(config, triggerId, execution, orgNodes) {
    const { recordWorkspaceOrigin } = await import('../process-runtime/slot-workspace-mount.mjs');
    const store = this.openWorkspaceHub();
    let exportBinding;
    const receipt = recordWorkspaceOrigin(this, config, triggerId, command => {
      if (command.id !== commandId(command.identity, command.origin) || command.hash !== commandFingerprint(command))
        throw new UserError('无法核实原始任务，请检查任务记录。', 409);
      const key = this.workspaceOrderKey(config, command.origin);
      const binding = activityHash([command.origin.text, command.origin.at, command.quote]);
      // An order created by the child's own Gateway has no extra grants.
      // Pin that absence too, so a replay cannot attach a new permission.
      store.db.prepare("INSERT OR IGNORE INTO workspace_order_attestations(id,binding,proof) VALUES (?,?,'{}')")
        .run(key, binding);
      const row = store.db.prepare('SELECT proof FROM workspace_order_attestations WHERE id=? AND binding=?').get(key, binding);
      const proof = row ? JSON.parse(row.proof) : {};
      const grant = this.gateway.offlineSourceExports(config.instanceId, command, execution);
      if (grant !== undefined) {
        proof.offlineSourceExports = grant;
        exportBinding = { ticketId: execution.ticketId, assignmentId: execution.assignmentId, triggerId };
      }
      return proof;
    }, orgNodes);
    return exportBinding ? { ...receipt, exportBinding } : receipt;
  }
  async syncRepoRegistry(owners, isAuthorized = releaseAuthorization(),
    retryAfterRelease = () => this.syncRepoRegistry(this.repoOwners, isAuthorized)) {
    this.repoOwners = owners;
    if (!this.workspaceHub || this.closing) return;
    // A failed guard read also freezes writes. Only a skipped sync is safe to retry.
    if (this.writeFreezeReason() || (isAuthorized && !isAuthorized())) return { retryAfterRelease };
    await this.workspaceHub.repositories.syncOwners(owners);
    this.githubSubscriptions?.rememberOwners(owners);
  }
  async reconcilePendingOperations(openBroker) {
    this.repoBrokerForRecovery = openBroker;
    if (!this.externalOperationLedger || this.closing || this.writeFreezeReason()) return;
    try {
      const ledger = this.externalOperationLedger;
      if (!ledger.getUnresolvedOperations({ includePrepared: true }).some(op => op.state !== 'conflict')) return;
      // A cold start has no surviving broker permits, regardless of slot TTL.
      await ledger.reconcilePendingOperations({ activeLeaseIds: new Set() });
      const orgs = new Set();
      for (const op of ledger.getUnresolvedOperations()) {
        if (this.closing || this.externalOperationLedger !== ledger || this.writeFreezeReason()) return;
        if (op.state === 'conflict') continue;
        if (op.kind === 'prod_deploy') {
          // The daily runtime can recover before the process manager has
          // installed its provider. Use the same operation-bound observer,
          // never a different deployment service or a generic Git probe.
          const management = this.config?.systemManagement;
          let observers = management?.externalObservers;
          if (!observers?.inspectProductionDeployment && (management?.deployProduction !== undefined ||
              management?.inspectDeployedRelease !== undefined)) {
            if (typeof management.inspectDeployedRelease !== 'function') continue;
            const { productionDeploymentObserver } = await import('../process-runtime/host-repo-broker.mjs');
            if (this.closing || this.externalOperationLedger !== ledger || this.writeFreezeReason()) return;
            observers = {
              inspectProductionDeployment: productionDeploymentObserver(management.inspectDeployedRelease.bind(management)),
            };
          }
          if (observers?.inspectProductionDeployment) await ledger.reconcileDeployOperation(op.operationId, { observers });
          else await reconcileRemoteOperation(this, op);
        } else if (op.kind === 'gh_pr_merge') await reconcileRemoteOperation(this, op);
        else orgs.add(op.orgId);
      }
      for (const orgId of orgs) {
        const broker = await openBroker(orgId);
        if (this.closing || this.externalOperationLedger !== ledger || this.writeFreezeReason()) return;
        await broker.reconcilePendingOperations({ activeLeaseIds: new Set(), orgId });
      }
    } catch {
      this.ctx.logger?.warn?.('部分仓库操作的结果还没查清，请检查网络和 GitHub 账号后重试。');
    }
  }
  async closeWorkspaceHub() {
    this.workspaceHub?.repositories?.close();
    await this.githubSubscriptions?.close();
    this.githubSubscriptions = this.githubCollector = undefined;
    this.repoRegistry = this.externalOperationLedger = this.inFlightOperations = undefined;
    await this.workspaces?.settle();
    this.workspaces = undefined;
    this.warmSlotPool?.close();
    this.warmSlotPool = undefined;
    this.workspaceHub?.close();
    this.workspaceHub = undefined;
    this.removeRuntimeTmpRoot();
  }
  checkProjectAssetsWrite(changes) {
    this.assertWriteAllowed();
    if (this.workspaceUpdatePending?.() || this.isDraining?.()) throw new UserError('系统正在准备升级，请稍后再修改项目来源。', 409);
    if (changes && this.workspaceHub) for (const [id, assets] of changes)
      if (assets) this.workspaceHub.repositories.validateAssets(id, assets);
  }
  syncProjectAssets(projectKey, assets) {
    try {
      const hub = this.openWorkspaceHub();
      if (assets) hub.saveProjectAssets({ projectKey, ...assets });
      else hub.deleteProjectAssets(projectKey);
    } catch {
      this.workspaceSyncPending = true;
      throw new UserError('项目已保存，工作目录还未同步。请检查存储空间和写入权限后重试。', 503);
    }
  }
  openDailyStore(file) {
    const previous = this.store;
    if (!this.executionHeld || file !== ':memory:') this.materialHostKey ??= openMaterialHostKey(this.config);
    this.store = new Store(file);
    this.store.materialBinding = query => {
      const hub = this.workspaceHub;
      const workRef = hub?.materialWorkRef(query);
      return workRef && hub.materialScope(workRef);
    };
    previous?.close();
    const insert = this.store.db.prepare('INSERT OR IGNORE INTO settings VALUES (?, 0, ?)');
    insert.run('dsh-model', JSON.stringify(defaults));
    insert.run('dsh-tools', JSON.stringify({}));
    this.promptSettings = new JarvisPrompts(this);
    this.store.initializeSessionBinding();
    this.policy = this.store.setting('dsh-tools');
  }
  installNativeServices() {
    if (this.nativeServiceScopes) return;
    this.nativeServiceScopes = true;
    if (typeof this.ctx.inject === 'function') for (const name of ['jobs', 'subagents']) {
      const scope = this.ctx.inject([name], child => {
        const service = child.get(name); this.nativeServices.set(name, service); this.nativeServiceVersions(name); this.missingNativeServices.delete(name);
        child.effect(() => () => {
          if (this.nativeServices.get(name) !== service) return;
          this.nativeServices.delete(name); if (!this.closing) this.missingNativeServices.add(name);
        });
      });
      this.disposers.push(() => scope?.dispose());
    }
  }
  sessionId() { return this.store.sessionBinding().dshSessionId; }
  model() { return this.store.setting('dsh-model'); }
  bindLifecycle({ state, runtimeId }) {
    if (typeof state !== 'function' || typeof runtimeId !== 'string' || !runtimeId) throw new Error('Daily lifecycle requires an instance state source and runtime identity');
    if (this.lifecycle && this.lifecycle.runtimeId !== runtimeId) {
      const previous = this.lifecycle.state();
      if (this.lease || this.active || this.suspending || this.suspendFailed || this.nativeWork.size || this.nativeUnknownJobs.size || previous?.cleanupPending || !['stopped', 'failed'].includes(previous?.phase)) throw new Error('Daily lifecycle still belongs to another active manager');
    }
    this.lifecycleManaged = true; this.lifecycle = { state, runtimeId };
    this.installNativeServices();
    this.refreshRetiredSessions();
  }
  instanceState(onUnavailable) {
    if (!this.lifecycleManaged) return { canChat: !this.closing, reason: this.closing ? '服务正在关闭' : undefined, phase: this.closing ? 'stopping' : 'running' };
    let state;
    try { state = this.lifecycle?.state(); } catch { /* An unreadable owner must keep admission closed. */ }
    if (!state?.phase || !Number.isSafeInteger(state.generation)) onUnavailable?.();
    const lease = this.lease, hold = this.capabilityHold ?? state?.capabilityHold;
    // The daily session can rediscover unfinished work after the business
    // process has stopped, without changing the manager's files or generation.
    const cleanupPending = Boolean(state?.cleanupPending || this.suspendFailed || this.nativeUnknownJobs.size ||
      state?.phase === 'stopped' && (this.suspending || this.suspensionDrain || this.nativeCleanup || this.nativeWork.size));
    let current = false;
    try { current = lease?.isCurrent() === true; } catch { /* A failed generation witness grants no admission. */ onUnavailable?.(); }
    // Waiting Worker settings fence task dispatch; only their switching window closes daily input.
    const canChat = !this.closing && !this.changing && !this.preempting && !this.suspending && !cleanupPending && state?.configured !== false && state?.phase === 'running' &&
      lease?.runtimeId === this.lifecycle?.runtimeId && state.generation === lease?.generation && current && !hold?.frozen && state.capabilityTransitioning !== true;
    const canRetryRecovery = state?.canRetryRecovery === true && typeof state.recoveryId === 'string' && !!state.recoveryId;
    const reason = canChat ? undefined : this.closing ? '服务正在关闭' :
      this.nativeUnknownJobs.size ? '原生后台任务缺少真实结束确认，实例清理尚未完成' : canRetryRecovery ? '旧会话清理未完成，请重试恢复' :
      cleanupPending ? '实例停止尚未完成，请重试停止' : state?.phase === 'starting' ? '实例正在启动' :
      state?.phase === 'stopping' || this.suspending ? '实例正在停止' : this.changing || this.preempting ? '日常会话正在切换，请稍后重试' :
      state?.phase === 'failed' ? '实例运行失败，请先恢复运行' : state?.phase === 'running' && (hold?.frozen || state.capabilityTransitioning === true)
        ? 'Worker 设置正在切换，暂不接收新消息' : '实例已停止，请先启动实例';
    return { instanceId: state?.instanceId, phase: state?.phase ?? 'stopped', generation: state?.generation ?? 0,
      runtimeId: this.lifecycle?.runtimeId, cleanupPending,
      ...(canRetryRecovery ? { canRetryRecovery, recoveryId: state.recoveryId } : {}), ...(hold ? { capabilityHold: hold } : {}), ...(state?.capabilityTransitioning === true ? { capabilityTransitioning: true } : {}), canChat, reason };
  }
  captureLease() {
    if (!this.lifecycleManaged) { if (this.closing) throw new UserError('服务正在关闭', 409); return undefined; }
    const state = this.instanceState();
    const switching = state.phase === 'running' && (state.capabilityHold?.frozen || state.capabilityTransitioning);
    if (!state.canChat) throw new UserError(state.reason, switching || this.changing || this.preempting || ['starting', 'stopping'].includes(state.phase) ? 409 : 503);
    return this.lease;
  }
  assertLease(lease) {
    if (!this.lifecycleManaged) { if (this.closing) throw new UserError('服务正在关闭', 409); return; }
    let state, current = false;
    try { state = this.lifecycle?.state(); current = lease?.isCurrent() === true; } catch { /* Fail closed. */ }
    if (!lease || this.lease !== lease || lease.controller.signal.aborted || this.closing || this.suspending || this.suspendFailed || this.nativeUnknownJobs.size ||
      state?.configured === false || state?.phase !== 'running' || state.cleanupPending || state.generation !== lease.generation ||
      this.lifecycle?.runtimeId !== lease.runtimeId || !current || (this.capabilityHold ?? state.capabilityHold)?.frozen) {
      throw new UserError(this.instanceState().reason || '实例运行代次已改变，请重新发送', 409);
    }
  }
  resumeInstance({ runtimeId, generation, isCurrent }) {
    if (!this.lifecycleManaged || !this.lifecycle || runtimeId !== this.lifecycle.runtimeId || !Number.isSafeInteger(generation) || generation < 1 || typeof isCurrent !== 'function') throw new Error('Invalid daily instance lease');
    if (this.closing || this.suspending || this.suspendFailed || this.active || this.clearing || this.switching || this.nativeWork.size || this.nativeUnknownJobs.size) throw new UserError('原会话尚未安全停止，不能恢复实例', 409);
    this.lease?.controller.abort();
    this.lease = { runtimeId, generation, isCurrent, controller: new AbortController() };
    try { this.assertLease(this.lease); } catch (error) { this.lease.controller.abort(); this.lease = undefined; throw error; }
    this.gateway.start();
    return this.instanceState();
  }
  setDrainGuard(isDraining, isPreflighting, workspaceUpdatePending) {
    this.isDraining = isDraining;
    this.isPreflighting = isPreflighting;
    this.workspaceUpdatePending = workspaceUpdatePending;
  }
  releaseExecutionHold() {
    if (this.closing || !this.executionHeld) return;
    this.executionHeld = false;
    // start() immediately polls the existing ledger on the current lease.
    this.gateway.start();
  }
  setWriteFreezeGuard(guard) { this.writeFreezeGuard = guard; }
  writeFreezeReason() { return this.writeFreezeGuard?.() ?? null; }
  assertWriteAllowed() {
    const reason = this.writeFreezeReason();
    if (reason) throw Object.assign(new UserError(reason.message, 503), { code: reason.code });
  }
  setCapabilityHold(hold) {
    this.capabilityHold = hold ? { ...hold } : undefined;
    if (!hold && this.lease && !this.suspending && !this.suspendFailed) this.gateway.start();
  }
  nativeLease(agent, turn) {
    this.assertWriteAllowed();
    if (this.active?.kind === 'draining') throw new UserError(stoppingReply, 409);
    if (!this.lifecycleManaged) return this.captureLease();
    const key = turn ?? (agent.status && agent.status !== 'idle' ? agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')?.data.turn : undefined);
    let turns = this.nativeTurns.get(agent);
    const existing = key === undefined ? undefined : turns?.get(key);
    const lease = existing ?? this.active?.lease ?? this.captureLease();
    this.assertLease(lease);
    if (key !== undefined && !existing) {
      if (!turns) this.nativeTurns.set(agent, turns = new Map());
      turns.set(key, lease);
      if (turns.size > 32) turns.delete(turns.keys().next().value);
    }
    return lease;
  }
  nativeServiceVersions(name) {
    let versions = this.nativeServiceHistory.get(name);
    if (!versions) this.nativeServiceHistory.set(name, versions = new Set());
    const current = this.nativeServices.get(name); if (current) versions.add(current);
    for (const service of versions) if (!this.nativeServiceIds.has(service)) this.nativeServiceIds.set(service, ++this.nativeServiceSequence);
    return [...versions];
  }
  rememberNativeAgent(agent, root = false, rootId = this.nativeSessionRoots.get(agent.session.header?.parentSession)) {
    this.nativeSessionIds.add(agent.id); this.nativeSessionAgents.add(agent);
    if (root) { this.nativeRoots.add(agent.id); rootId = agent.id; }
    if (rootId) this.nativeSessionRoots.set(agent.id, rootId);
  }
  async nativeRootOf(agent) {
    if (!agent?.session.header?.parentSession) return undefined;
    let id = agent.id, header = agent.session.header; const seen = new Set();
    while (id) {
      const root = this.nativeSessionRoots.get(id);
      if (root) { this.rememberNativeAgent(agent, false, root); return root; }
      if (seen.has(id)) throw new Error('日常子会话的来源链存在循环，暂不能执行');
      seen.add(id); id = header.parentSession; if (!id) return undefined;
      const known = this.nativeSessionRoots.get(id);
      if (known) { this.rememberNativeAgent(agent, false, known); return known; }
      header = this.ctx.agents?.get(id)?.session.header ?? (await this.ctx.sessionPersistence.stat(id))?.header;
      if (!header) throw new Error('无法核对原生子会话的完整来源链，暂不能执行');
    }
  }
  authorizeNativeRoot(root, agent, lease) {
    if (root !== this.sessionId() || this.retiredSessionIds.has(root) || this.ctx.agents?.get(agent.id) !== agent || this.store.sessionBinding().status !== 'ready') throw new UserError('此日常子会话的来源已停止或切换，请在当前会话发起消息', 409);
    this.assertLease(lease);
  }
  installDescendantLifecycle() {
    // Native child presets do not inherit an Agent's local hooks. Resolve their
    // durable parent chain at the real shared dispatch boundaries, including a
    // child reopened without its parent Agent after a host restart.
    for (const name of ['agent/request', 'agent/pre-step']) this.disposers.push(this.ctx.on(name, async (payload, next) => {
      if (!this.lifecycleManaged || !payload.agent?.session.header?.parentSession || payload.agent.id === this.sessionId() || this.retiredSessionIds.has(payload.agent.id)) return next();
      const observed = this.lease, root = await this.nativeRootOf(payload.agent);
      if (!root) return next();
      this.authorizeNativeRoot(root, payload.agent, observed);
      const lease = this.nativeLease(payload.agent, payload.turn), result = await next();
      this.authorizeNativeRoot(root, payload.agent, lease); payload.signal?.throwIfAborted(); return result;
    }, { prepend: true }));
    this.disposers.push(this.ctx.on('tools/pre-execute', async (execution, next) => {
      if (!this.lifecycleManaged || !execution.agent?.session.header?.parentSession || execution.agent.id === this.sessionId() || this.retiredSessionIds.has(execution.agent.id)) return next();
      const observed = this.lease, root = await this.nativeRootOf(execution.agent);
      if (!root) return next();
      this.authorizeNativeRoot(root, execution.agent, observed);
      const lease = this.nativeLease(execution.agent), controller = new AbortController(), finished = Promise.withResolvers();
      const work = { root, lease, controller, done: finished.promise, finish: finished.resolve, id: ++this.nativeSequence, name: execution.name, sessionId: execution.agent.id };
      this.nativeWork.set(execution, work);
      execution.signal = AbortSignal.any([...(execution.signal ? [execution.signal] : []), lease.controller.signal, controller.signal]);
      try { const result = await next(); this.authorizeNativeRoot(root, execution.agent, lease); execution.signal.throwIfAborted(); return result; }
      catch (error) { this.nativeWork.delete(execution); finished.resolve(); throw error; }
    }, { prepend: true }));
    this.disposers.push(this.ctx.on('tools/execute', async (execution, next) => {
      const work = this.nativeWork.get(execution); if (!work?.root) return next();
      this.assertWriteAllowed();
      this.authorizeNativeRoot(work.root, execution.agent, work.lease); execution.signal.throwIfAborted();
      const result = await next(); this.authorizeNativeRoot(work.root, execution.agent, work.lease); execution.signal.throwIfAborted(); return result;
    }, { prepend: true }));
    this.disposers.push(this.ctx.on('tools/result', execution => {
      const work = this.nativeWork.get(execution);
      if (work?.root) { this.nativeWork.delete(execution); work.finish(); }
    }));
  }
  async nativeExecutor(services) {
    if (!services && this.missingNativeServices.size) throw new Error('日常会话的后台执行服务正在切换，暂不能确认停止完成');
    // Optional services are acquired through real Cordis injection scopes, so a
    // profile without jobs/subagents keeps working without undeclared service reads.
    this.nativeModule ??= import('../../lib/process-runtime.js');
    return (await this.nativeModule).localExecutorNative({ agents: this.ctx.agents, get: name => (services ?? this.nativeServices).get(name) });
  }
  suspendInstance(reason = 'instance-stop') {
    // Revocation is deliberately synchronous: the caller need not await to close every entrance.
    this.lease?.controller.abort(); this.lease = undefined;
    this.gateway.pause(reason);
    const failures = [];
    if (this.active) { this.active.lifecycleStopped = true; try { this.active.cancel?.(reason); } catch (error) { failures.push(error); } }
    for (const work of this.nativeWork.values()) work.controller.abort();
    try { this.agent?.cancel({ kind: 'user' }); } catch (error) { failures.push(error); }
    if (this.suspending) return this.suspending;
    const active = this.active;
    // The deadline releases the caller, but the underlying drain can still cancel
    // agents. Join it before rechecking, and never queue work for an expired retry.
    const finish = async () => {
      if (this.suspensionDrain) {
        await this.suspensionDrain.promise.catch(() => {});
        if (this.suspending !== operation) return;
      }
      const drain = this.suspensionDrain = {};
      drain.promise = this.finishSuspension(active, failures, reason, drain);
      try { await drain.promise; }
      finally { this.suspensionDrain = undefined; }
    };
    const operation = this.boundedDrain(Promise.resolve().then(finish), () => this.suspensionDrain?.stage).then(result => {
      this.suspendFailed = false; if (this.suspending === operation) this.suspending = undefined; return result;
    }, error => {
      this.suspendFailed = true; if (this.suspending === operation) this.suspending = undefined; throw error;
    });
    this.suspending = operation;
    return operation;
  }
  boundedDrain(operation, currentStage) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const stage = currentStage?.();
        reject(new Error('日常会话停止等待超时' + (stage ? '（' + stage + '）' : '') + '，仍需重试确认清理完成'));
      }, this.config.lifecycleDrainTimeoutMs ?? 15000);
    });
    return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
  }
  async stopNativeBackground(agent, reason, keepInbox, inventory) {
    if (this.nativeCleanup) return this.nativeCleanup;
    const operation = (async () => {
      const captured = inventory ?? await this.captureNativeSessions(), failures = [];
      // Kill every captured owner before releasing parents. If cancellation fails,
      // native child disposal may force-fail/drop its registry row without ending
      // the actual producer, losing the evidence needed for a later stop retry.
      const kills = this.nativeServiceVersions('jobs').flatMap(service => captured.ids.map(async id =>
        (await this.nativeExecutor(new Map([['jobs', service]]))).killJobs(id, String(reason), new Set())));
      for (const result of await Promise.allSettled(kills)) if (result.status === 'rejected') failures.push(result.reason);
      if (failures.length) throw new AggregateError(failures, '日常原生后台任务取消失败，保留子会话以供重试');
      await this.verifyNativeJobsStopped();
      // Cancelling a child can make the original SubagentManager naturally dispose
      // it at idle. Its jobs must be truly terminal before that cancellation too.
      for (const original of captured.agents) if (!this.nativeRoots.has(original.id)) try { original.cancel({ kind: 'user' }, { keepInbox }); } catch (error) { failures.push(error); }
      // A cancelled native invocation can still be returning from an asynchronous
      // tool body. Join it before the final inventory so its last job registration
      // cannot arrive after the check but before owner disposal.
      const endings = [...captured.agents.map(original => original.whenIdle()), ...[...this.nativeWork.values()].map(work => work.done)];
      for (const result of await Promise.allSettled(endings)) if (result.status === 'rejected') failures.push(result.reason);
      if (failures.length) throw new AggregateError(failures, '日常原生后台工作尚未停止');
      await this.verifyNativeJobsStopped();
      const drains = this.nativeServiceVersions('subagents').flatMap(service => [...this.nativeRoots].map(async id =>
        (await this.nativeExecutor(new Map([['subagents', service]]))).stopSubagents(id, keepInbox)));
      for (const result of await Promise.allSettled(drains)) if (result.status === 'rejected') failures.push(result.reason);
      if (failures.length) throw new AggregateError(failures, '日常原生后台工作尚未停止');
    })();
    this.nativeCleanup = operation;
    try { await operation; }
    finally { if (this.nativeCleanup === operation) this.nativeCleanup = undefined; }
  }
  async verifyNativeJobsStopped() {
    const inventory = await this.captureNativeSessions();
    const checks = this.nativeServiceVersions('jobs').flatMap(service => inventory.ids.map(async id => {
      const jobs = await (await this.nativeExecutor(new Map([['jobs', service]]))).runningJobs(id, new Set());
      if (jobs.length) throw new Error(`日常原生后台任务仍未停止，保留子会话以供重试：${id}`);
    }));
    const results = await Promise.allSettled(checks), failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if ((await this.nativeJobUncertainty(inventory)).length) failures.push(new Error('日常原生后台任务缺少生产者真实结束确认'));
    if (failures.length) throw new AggregateError(failures, '日常原生后台工作尚未停止');
  }
  async nativeJobUncertainty(inventory) {
    for (const id of inventory.ids) {
      const retained = [...this.nativeSessionAgents].filter(agent => agent.id === id);
      // Inspect the original archive only when this Runtime has no retained native
      // Session object. This also reconstructs uncertainty after a host restart.
      const events = retained.length ? retained.flatMap(agent => agent.session.snapshotEvents()) : (await this.ctx.sessionController.inspect(id)).events;
      this.recordNativeJobUncertainty(id, events);
    }
    // Upstream first-wins forced settlement emits no later producer acknowledgement.
    // An empty registry or another stop attempt cannot erase this durable evidence.
    return [...this.nativeUnknownJobs.values()];
  }
  recordNativeJobUncertainty(id, events) {
    for (const event of events) if (event.type === 'job/settled' && event.data.owner === id && event.data.cause === 'teardown' && event.data.producerReported === false) {
      const { jobId, startedAt, label } = event.data;
      const key = `daily-uncertain-job:${id}:${jobId}:${startedAt}`;
      this.nativeUnknownJobs.set(key, { id: key, kind: 'job', sessionId: id, jobId, title: label || '等待真实结束确认的原生后台任务', status: 'unknown', uncertain: true });
    }
  }
  async finishSuspension(active, failures, reason, drain) {
    drain.stage = '等待会话切换';
    for (const operation of [this.clearing, this.switching].filter(Boolean)) await operation.catch(error => failures.push(error));
    drain.stage = '等待会话建立';
    if (this.ensuring) await this.ensuring.catch(error => failures.push(error));
    const agent = this.agent;
    let inventory = { ids: [...this.nativeSessionIds], agents: agent ? [agent] : [] };
    drain.stage = '核对子会话目录';
    try { inventory = await this.captureNativeSessions(); } catch (error) { failures.push(error); }
    for (const original of inventory.agents) if (this.nativeRoots.has(original.id)) try { original.cancel({ kind: 'user' }); } catch (error) { failures.push(error); }
    let nativeStopped = true;
    if (agent && typeof this.ctx.get === 'function' && this.ctx.agents) {
      drain.stage = '停止原生后台任务和子会话';
      try { await this.stopNativeBackground(agent, reason, false, inventory); } catch (error) { failures.push(error); nativeStopped = false; }
    }
    // Failed job cancellation deliberately leaves children running. Waiting for
    // their idle here would hide that actionable failure behind the drain limit.
    const joinedAgents = inventory.agents.filter(original => nativeStopped || this.nativeRoots.has(original.id));
    const joinedWork = [...this.nativeWork.values()].filter(work => nativeStopped || this.nativeRoots.has(work.sessionId));
    drain.stage = '等待对话、通知和工具结束';
    const waits = [active?.done, this.gateway.draining, ...joinedAgents.map(original => original.whenIdle()), ...joinedWork.map(work => work.done)].filter(Boolean);
    for (const result of await Promise.allSettled(waits)) if (result.status === 'rejected') failures.push(result.reason);
    drain.stage = '写入会话记录';
    try { await this.ctx.sessionPersistence.flush(); } catch (error) { failures.push(error); }
    drain.stage = '复核剩余任务和待处理输入';
    try { if ((await this.capabilityActivity()).busy) failures.push(new Error('日常会话仍有未停止的执行工作或待处理输入')); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, '日常会话尚未安全停止');
  }
  async captureNativeSessions() {
    if (this.agent) this.rememberNativeAgent(this.agent, true);
    if (this.missingNativeServices.size) throw new Error('日常会话的后台执行服务正在切换');
    for (const subagents of this.nativeServiceVersions('subagents')) for (const root of this.nativeRoots) {
      if (typeof subagents.listDescendants === 'function') {
        for (const row of await subagents.listDescendants(root)) {
          if (typeof row.id !== 'string' || !row.id || row.kind !== 'child') throw new Error('日常子会话目录尚未完整核对');
          this.nativeSessionIds.add(row.id); this.nativeSessionRoots.set(row.id, root);
        }
      } else {
        const pending = [root], visited = new Set(pending);
        for (let index = 0; index < pending.length; index++) for (const row of await subagents.listChildren(pending[index])) {
          if (typeof row.id !== 'string' || !row.id) throw new Error('Invalid daily native child identity');
          this.nativeSessionIds.add(row.id); this.nativeSessionRoots.set(row.id, root);
          if (!visited.has(row.id)) { visited.add(row.id); pending.push(row.id); }
        }
      }
    }
    for (const id of this.nativeSessionIds) { const live = this.ctx.agents?.get(id); if (live) this.nativeSessionAgents.add(live); }
    return { ids: [...this.nativeSessionIds], agents: [...this.nativeSessionAgents].filter(agent => agent === this.agent || this.ctx.agents?.get(agent.id) === agent || agent.status && agent.status !== 'idle') };
  }
  async capabilityAgents() { return (await this.captureNativeSessions()).agents; }
  capabilityInboxWork(agents) {
    const work = [];
    for (const agent of agents) for (const [target, messages] of [['nextTurn', agent.inbox?.nextTurn ?? []], ['nextStep', agent.inbox?.nextStep ?? []]]) for (const message of messages) {
      if (typeof message.id !== 'string' || !message.id) throw new Error('Daily native input has no verifiable identity');
      const inputHash = activityHash({ target, message });
      work.push({ id: `daily-input:${agent.id}:${message.id}:${inputHash}`, kind: 'native-input', sessionId: agent.id,
        messageId: message.id, inboxTarget: target, inputHash, title: message.source?.summary ?? '等待执行的日常会话输入', status: 'queued' });
    }
    return work;
  }
  async capabilityActivity() {
    const work = [], active = this.active;
    if (active) work.push({ id: `daily-turn:${active.turn.id}:${active.turn.attempt ?? 0}`, kind: active.kind === 'background' ? 'daily-notification' : 'daily-chat',
      title: active.kind === 'background' ? '日常后台反馈表达' : '日常对话回复', sessionId: this.agent?.id, status: 'running' });
    if (this.ensuring) work.push({ id: `daily-ensure:${this.sessionId()}`, title: '正在建立日常会话', kind: 'native-admission' });
    const { agents, ids } = await this.captureNativeSessions();
    work.push(...await this.nativeJobUncertainty({ agents, ids }));
    for (const agent of agents) {
      if (agent.status && agent.status !== 'idle') work.push({ id: `daily-session:${agent.id}`, kind: agent === this.agent ? 'native-session' : 'subagent',
        title: agent.session.header?.title ?? (agent === this.agent ? '日常贾维斯会话' : '日常会话的执行子会话'), status: agent.status, sessionId: agent.id });
    }
    for (const service of this.nativeServiceVersions('jobs')) for (const sessionId of ids) {
      const jobs = await (await this.nativeExecutor(new Map([['jobs', service]]))).runningJobs(sessionId, new Set());
      work.push(...jobs.map(job => ({ id: `daily-job:${this.nativeServiceIds.get(service)}:${job.id}`, title: job.name, kind: 'job', sessionId, jobId: job.id, status: 'running' })));
    }
    work.push(...this.capabilityInboxWork(agents));
    for (const item of this.nativeWork.values()) work.push({ id: `daily-tool:${item.sessionId}:${item.id}`, title: item.name, kind: 'native-tool', sessionId: item.sessionId, status: 'running' });
    const activity = { busy: work.length > 0, work, fingerprint: fingerprint(work) };
    this.capabilitySnapshots.set(activity.fingerprint, activity);
    if (this.capabilitySnapshots.size > 32) this.capabilitySnapshots.delete(this.capabilitySnapshots.keys().next().value);
    return activity;
  }
  async cancelCapabilityWork(operationId, expected) {
    const held = () => {
      if (this.capabilityHold?.operationId !== operationId || !this.capabilityHold.frozen) throw new UserError('日常会话停止需要当前能力设置的冻结授权', 409);
    };
    held();
    const confirmed = typeof expected === 'string' ? this.capabilitySnapshots.get(expected) : expected;
    const verify = work => {
      held();
      if (!confirmed || work.some(item => !confirmed.work?.some(previous => previous.id === item.id && previous.kind === item.kind))) throw new UserError('日常会话工作已变化，请重新核对后停止', 409);
    };
    verify((await this.capabilityActivity()).work);
    const agents = await this.capabilityAgents();
    verify(this.capabilityInboxWork(agents));
    // This witness is checked immediately before removing each exact confirmed input.
    for (const agent of agents) {
      const pending = this.capabilityInboxWork([agent]); verify(pending);
      for (const item of pending) {
        if (typeof agent.inbox.remove !== 'function') throw new Error('Daily native inbox cannot remove confirmed input safely');
        agent.inbox.remove(item.messageId);
      }
    }
    const active = this.active;
    active?.cancel?.('capability-apply', { keepInbox: true });
    for (const item of this.nativeWork.values()) item.controller.abort();
    for (const agent of agents) if (this.nativeRoots.has(agent.id)) agent.cancel({ kind: 'user' }, { keepInbox: true });
    const failures = [];
    if (this.agent && typeof this.ctx.get === 'function' && this.ctx.agents) {
      try { await this.boundedDrain(this.stopNativeBackground(this.agent, 'Worker capabilities are being applied', true)); } catch (error) { failures.push(error); }
    }
    try {
      for (const result of await this.boundedDrain(Promise.allSettled([active?.done, ...agents.map(agent => agent.whenIdle()), ...[...this.nativeWork.values()].map(item => item.done)].filter(Boolean)))) if (result.status === 'rejected') failures.push(result.reason);
    } catch (error) { failures.push(error); }
    try { await this.ctx.sessionPersistence.flush(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, '日常会话的能力设置停止尚未完成');
    held(); return this.capabilityActivity();
  }
  async ready() {
    // Publish the same normalized view used by state() on the initial provider
    // read, so version probes are valid even before the first state request.
    const catalog = this.desktopModels ? await this.desktopModels.start() : await this.modelDiscovery.catalog();
    this.stateModelVersion(catalog);
    const setting = this.model();
    if (!setting.value.endpoint && this.config.initialModel) {
      this.initialSettings = { model: parseDshModel(this.config.initialModel), name: this.config.initialName };
    } else if (!setting.value.endpoint && catalog.default?.provider) {
      const selected = catalog.default;
      this.initialSettings = { model: { ...defaults, endpoint: selected.provider, model: selected.model, reasoning: selected.reasoningEffort || 'default' } };
    }
    this.sessionRecoveryPending = true;
    await this.recoverSessionAtStartup();
    if (this.lifecycleManaged) await this.nativeJobUncertainty(await this.captureNativeSessions());
    this.gateway.start();
  }
  // A first message can arrive after verification but before the retry timer.
  // Only fill settings still missing at the time of the actual write.
  applyInitialSettings() {
    if (!this.initialSettings) return;
    this.assertWriteAllowed();
    const { model, name } = this.initialSettings;
    this.store.atomic(() => {
      const setting = this.model();
      if (setting.value.endpoint) return;
      this.store.save('dsh-model', setting.revision, model);
      if (name && this.store.setting('basic').revision === 0) this.saveBasic({ revision: 0, value: { assistantName: name } });
    });
    this.initialSettings = undefined;
  }
  async recoverSessionAtStartup() {
    if (!this.writeFreezeReason()) {
      this.applyInitialSettings();
      if (this.store.pendingSessionSwitch()) {
        this.changing = true;
        try { await this.resumeSessionSwitch(); } finally { this.changing = false; }
      }
    }
    await this.ensureAgent();
    // Health and history must be readable before the watchdog can approve
    // this process. Defer changes to the previous session until then.
    if (this.writeFreezeReason() || this.store.pendingSessionSwitch()) return this.deferSessionRecovery();
    this.finishSessionRecovery();
  }
  finishSessionRecovery() {
    if (!this.sessionRecoveryPending) return;
    this.assertWriteAllowed();
    this.applyInitialSettings();
    this.gateway.finishRegistration();
    this.reconcile();
    this.sessionRecoveryPending = false;
    clearTimeout(this.recoveryTimer);
  }
  deferSessionRecovery(delay = 100) {
    if (this.closing) return;
    this.recoveryTimer = setTimeout(async () => {
      if (this.closing) return;
      if (this.writeFreezeReason() || this.changing || this.active || this.suspending) return this.deferSessionRecovery();
      try {
        await this.recoverSessionAtStartup();
        this.gateway.wake();
      } catch {
        if (delay === 100) this.ctx.logger?.warn?.('暂时无法恢复上次的会话记录，稍后会再试。');
        this.deferSessionRecovery(1500);
      }
    }, delay);
    this.recoveryTimer.unref?.();
  }
  async ensureAgent() {
    if (this.agent) return this.agent;
    if (this.ensuring) return this.ensuring;
    const operation = (async () => { const agent = await this.resolveSession(this.sessionId()); this.decorate(agent); return this.agent; })();
    this.ensuring = operation;
    try { return await operation; }
    finally { if (this.ensuring === operation) this.ensuring = undefined; }
  }
  async resolveSession(id) {
    let found = await this.ctx.sessionController.resolveAgent(id);
    if ('error' in found) {
      if (found.error.code !== 'session/not-found') throw new Error('无法加载贾维斯会话');
      await this.ctx.sessionController.create({ sessionId: id, cwd: this.config.workspace, agentPreset: this.config.preset || 'jarvis' });
      found = await this.ctx.sessionController.resolveAgent(id);
    }
    if ('error' in found) throw new Error('无法创建贾维斯会话');
    return found.agent;
  }
  decorate(agent) {
    if (this.agent === agent) return;
    this.detach();
    this.agent = agent;
    this.rememberNativeAgent(agent, true);
    const definitions = [...readCapabilityDefinitions, credentialTool].filter(tool => this.providesBrainTool(tool.name));
    if (typeof agent.ctx.tools.register === 'function') this.readToolDisposers.push(...definitions.map(definition => agent.ctx.tools.register({ ...definition,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => true,
      execute: async (args, execution) => {
        execution?.signal?.throwIfAborted(); const lease = this.nativeWork.get(execution)?.lease ?? this.nativeLease(agent);
        this.assertLease(lease);
        const result = definition.name === credentialTool.name ? this.credentials.lookup(args) : await executeReadCapability(definition.name, args, { timeZone: this.config.timeZone,
          readRecentReports: query => this.queryRecentReports(agent, execution, query),
          readOrganizationDirectory: () => this.queryOrganizationDirectory(agent, execution) });
        this.assertLease(lease); return result;
      },
    })));
    const projectDefinitions = projectToolDefinitions.filter(tool => this.providesBrainTool(tool.name));
    if (typeof agent.ctx.tools.register === 'function') this.projectToolDisposers.push(...projectDefinitions.map(definition => agent.ctx.tools.register({ ...definition,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => definition.name === projectReadToolName,
      execute: async (args, execution) => {
        execution?.signal?.throwIfAborted(); const lease = this.nativeWork.get(execution)?.lease ?? this.nativeLease(agent);
        this.assertLease(lease);
        const result = await this.executeProjectToolForAgent(agent, definition.name, args, execution);
        this.assertLease(lease); return result;
      },
    })));
    // A clear keeps the conversation ID but replaces the daily agent. Never carry
    // a deletion confirmation into a fresh chat with no record of its impact.
    if (typeof this.getSystem === 'function') this.executeOrgTool = createOrgManagementExecutor({
      getSystem: this.getSystem,
      getModelCatalog: () => this.modelCatalog(),
      canControl: () => this.allowed(orgControlToolName),
      isImmediateNextDeliveredTurn: isImmediateNextDeliveredTurn.bind(null, this.store),
      getAssistantName: () => this.store.setting('basic'),
      saveAssistantName: ({ revision, assistantName }) => this.saveBasic({ revision, value: { assistantName } }),
      getRootPrompts: () => this.promptSettings.view(),
      saveRootPrompts: (input, options) => this.savePrompts(input, options),
      previewRootPrompts: input => this.promptSettings.preview(input),
    });
    const orgDefinitions = orgManagementToolDefinitions.filter(tool => this.providesBrainTool(tool.name));
    if (typeof agent.ctx.tools.register === 'function') this.orgToolDisposers.push(...orgDefinitions.map(definition => agent.ctx.tools.register({ ...definition,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => definition.name === orgInspectToolName,
      execute: (args, execution) => this.executeOrgToolForAgent(agent, definition.name, args, execution),
    })));
    this.refreshGatewayTools();
    this.bindings.push(agent.ctx.tools.guard(call => {
      try { this.assertLease(this.nativeWork.get(call)?.lease ?? this.nativeLease(agent)); } catch (error) { return error.message; }
      const isBg = this.active?.kind === 'background' || currentInputSource(agent).background;
      const allowBgSubmit = isBg && call.name === 'jarvis_work_submit' && Boolean(this.gateway.canBackgroundAutonomy?.());
      if (isBg && call.name !== 'jarvis_work_query' && !allowBgSubmit) return '后台通知仅允许查询与表达，不能调用有副作用工具或产生用户授权。';
      if (this.active?.isRetry && isOrgMutation(call.name)) return retryOrgDenied;
      if (this.allowed(call.name)) return;
      return call.name === credentialTool.name || isBrainDirectTool(call.name) || gatewayToolNames.has(call.name) || projectToolNames.has(call.name) || orgManagementToolNames.has(call.name)
        ? `工具 ${call.name} 已被用户关闭` : `贾维斯不能直接使用工具 ${call.name}，如需执行请交给有权限的执行助手（Worker）。`;
    }));
    this.bindExecutionLifecycle(agent);
    this.bindings.push(...bindDailyGlob(agent, this.config.workspace));
    const showUserOnly = context => context.scope === agent &&
      (this.active ? this.active.kind === 'user' && !currentInputSource(agent).background : !context.signal);
    // Native restrictions apply to inherited tools; this also filters own/local tools
    // and later registrations at the actual model-schema assembly boundary.
    this.bindings.push(agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      // Settings previews remain readable while stopped; only executable assemblies require a lease.
      const lease = context.signal ? this.nativeLease(agent) : undefined;
      const assembly = await next();
      if (context.signal) { this.assertLease(lease); context.signal.throwIfAborted(); }
      const user = showUserOnly(context);
      return { ...assembly, tools: assembly.tools.filter(({ name }) => this.allowed(name) && !(this.active?.isRetry && isOrgMutation(name)) && (user ||
        name !== organizationDirectoryName && name !== recentReportsReadName && name !== credentialTool.name &&
        !projectToolNames.has(name) && !orgManagementToolNames.has(name))) };
    }, { prepend: true }));
    this.bindings.push(agent.ctx.systemPrompt.section({ name: 'jarvis-role', order: 9999, complete: true, interpolate: false,
      text: context => {
        const snapshot = this.active?.promptSnapshot ?? this.promptSettings.snapshot(this.active?.isRetry ? 'retry' : this.active?.kind);
        return context && !showUserOnly(context) ? withoutOrgManagement(snapshot) : snapshot.effectiveText;
      } }));
  }
  bindExecutionLifecycle(agent) {
    this.bindings.push(agent.ctx.on('tools/pre-execute', async (execution, next) => {
      if (!this.lifecycleManaged) return next();
      const lease = this.nativeLease(agent), controller = new AbortController(), finished = Promise.withResolvers();
      const work = { lease, controller, done: finished.promise, finish: finished.resolve, id: ++this.nativeSequence, name: execution.name, sessionId: execution.agent?.id ?? agent.id };
      this.nativeWork.set(execution, work);
      execution.signal = AbortSignal.any([...(execution.signal ? [execution.signal] : []), lease.controller.signal, controller.signal]);
      try { const result = await next(); this.assertLease(lease); execution.signal.throwIfAborted(); return result; }
      catch (error) { this.nativeWork.delete(execution); finished.resolve(); throw error; }
    }, { prepend: true }));
    this.bindings.push(agent.ctx.on('tools/execute', async (execution, next) => {
      const lease = this.nativeWork.get(execution)?.lease ?? this.nativeLease(agent);
      this.assertWriteAllowed();
      this.assertLease(lease); execution.signal?.throwIfAborted();
      const result = await next();
      this.assertLease(lease);
      if (execution.name === 'glob' && execution.signal?.aborted && result?.isError === true &&
          result.error?.info?.code === 'ABORTED') return result;
      execution.signal?.throwIfAborted();
      return result;
    }, { prepend: true }));
    this.bindings.push(agent.ctx.on('tools/result', execution => {
      const work = this.nativeWork.get(execution);
      if (work) { this.nativeWork.delete(execution); work.finish(); }
    }));
    this.bindings.push(agent.ctx.on('agent/pre-step', async (payload, next) => {
      const lease = this.nativeLease(agent, payload.turn); const result = await next();
      this.assertLease(lease); payload.signal?.throwIfAborted(); return result;
    }, { prepend: true }));
    this.bindings.push(agent.ctx.on('agent/request', async (payload, next) => {
      const lease = this.nativeLease(agent, payload.turn); await next(); this.assertLease(lease); payload.signal?.throwIfAborted();
      return callConfig(this.model().value);
    }, { prepend: true }));
  }
  detach() {
    for (const dispose of this.detachSteps()) dispose();
  }
  *detachSteps() {
    if (this.lifecycleManaged && this.agent) this.guardSessionAgent(this.agent);
    yield* this.gatewayToolDisposers.splice(0).reverse();
    yield* this.orgToolDisposers.splice(0).reverse();
    this.executeOrgTool = undefined;
    yield* this.projectToolDisposers.splice(0).reverse();
    yield* this.readToolDisposers.splice(0).reverse();
    const lift = this.liftRestriction;
    yield () => lift?.call(this);
    this.liftRestriction = null;
    yield* this.bindings.splice(0).reverse();
  }
  refreshRetiredSessions() {
    if (!this.lifecycleManaged) return;
    // Reuse the original durable switch journal; Agent object identity does not
    // survive native Session reopen or a host restart.
    for (const row of this.store.db.prepare("SELECT value FROM session_switches WHERE phase IN ('binding-committed','projection-cleared','done')").all()) {
      const record = JSON.parse(row.value), id = record.from?.dshSessionId;
      if (typeof id !== 'string' || !id || id === record.target?.dshSessionId) throw new Error('Invalid retired daily Session identity');
      this.retiredSessionIds.add(id);
      this.nativeSessionRoots.set(id, id);
      this.nativeRoots.add(id); this.nativeSessionIds.add(id);
    }
    this.nativeSessionRoots.set(this.sessionId(), this.sessionId());
    const pending = this.store.pendingSessionSwitch();
    for (const id of [...this.retiredSessionIds, ...(pending ? [pending.target.dshSessionId] : [])]) {
      const agent = this.ctx.agents?.get(id); if (agent) { this.guardSessionAgent(agent); if (this.retiredSessionIds.has(id)) this.rememberNativeAgent(agent, true); }
    }
  }
  guardSessionAgent(agent) {
    if (this.sessionGuardAgents.has(agent)) return;
    this.sessionGuardAgents.add(agent);
    const authorize = () => {
      const binding = this.store.sessionBinding();
      if (this.closing || this.retiredSessionIds.has(agent.id) || this.agent !== agent || binding.dshSessionId !== agent.id || binding.status !== 'ready') throw new UserError('此日常会话已切换或正在恢复，请在当前会话发起消息', 409);
    };
    this.disposers.push(agent.ctx.tools.guard(() => { try { authorize(); } catch (error) { return error.message; } }));
    for (const name of ['agent/request', 'agent/pre-step']) this.disposers.push(agent.ctx.on(name, async (_payload, next) => { authorize(); const result = await next(); authorize(); return result; }, { prepend: true }));
    this.disposers.push(agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      if (context.signal) authorize(); const result = await next(); if (context.signal) authorize(); return result;
    }, { prepend: true }));
  }
  refreshGatewayTools() {
    if (!this.agent || this.closing) return;
    this.gatewayToolDisposers.splice(0).reverse().forEach(dispose => dispose());
    this.gatewayToolDisposers.push(...this.gateway.register(this.agent));
    this.refreshToolCatalog();
  }
  removeGatewayTools() {
    this.gatewayToolDisposers.splice(0).reverse().forEach(dispose => dispose());
    if (!this.agent || this.closing) return;
    this.refreshToolCatalog();
  }
  refreshToolCatalog() {
    // Sample the provided tools without our own deny mask; preserve all host restrictions.
    this.liftRestriction?.(); this.liftRestriction = null;
    try {
      this.catalog = this.agent.ctx.tools.schemas(this.agent).filter(tool => this.providesBrainTool(tool.name));
      this.toolCatalogRevision++;
    } finally {
      // Restore policy synchronously, including when catalog discovery fails.
      this.restrict();
    }
  }
  idle(allowSwitch = false) {
    if (this.active || this.changing || this.preempting || this.closing || this.lifecycleManaged && (this.nativeWork.size || this.agent?.status && this.agent.status !== 'idle')) throw new UserError('请等待当前操作结束', 409);
    if (!allowSwitch && this.store.sessionBinding().status !== 'ready') throw new UserError('会话正在恢复切换，请重试清空或重新连接', 409);
  }
  providesBrainTool(name) {
    if (orgManagementToolNames.has(name)) return typeof this.getSystem === 'function';
    if (name === credentialTool.name) return !!this.credentials;
    if (name === recentReportsReadName) return typeof this.readRecentReports === 'function';
    if (name === organizationDirectoryName) return typeof this.readOrganizationDirectory === 'function';
    return isBrainDirectTool(name) || gatewayToolNames.has(name) || projectToolNames.has(name);
  }
  async executeOrgToolForAgent(agent, name, args, execution) {
    const active = this.active, signal = execution?.signal;
    const lease = this.nativeWork.get(execution)?.lease ?? this.nativeLease(agent);
    const checkAccess = () => {
      signal?.throwIfAborted();
      if (isOrgMutation(name)) this.assertWriteAllowed();
      this.assertLease(lease);
      const origin = active?.kind === 'user' && this.active === active && execution?.agent === agent &&
        this.agent === agent && this.allowed(name) && this.gateway.origin(agent);
      if (!origin?.conversationId || origin.userMessageId !== active.turn.id) {
        throw new UserError('只有集团贾维斯能在当前用户对话中管理组织', 403);
      }
      if (active.isRetry && isOrgMutation(name)) throw new UserError(retryOrgDenied, 403);
      return origin;
    };
    // Pin the persisted user message, not the attempt ID. Retrying a reply is still the same turn.
    const { conversationId, userMessageId } = checkAccess();
    const result = await this.executeOrgTool(name, args, { conversationId, turnId: userMessageId, signal, checkAccess });
    checkAccess();
    return result;
  }
  async executeProjectToolForAgent(agent, name, args, execution) {
    const turn = this.active;
    const checkAccess = () => {
      execution?.signal?.throwIfAborted();
      if (name !== projectReadToolName) this.assertWriteAllowed();
      if (execution?.agent !== agent || this.agent !== agent || this.active !== turn || !this.allowed(name) || !this.gateway.origin(agent)) {
        throw new UserError('项目管理工具仅供当前集团贾维斯在用户对话中调用', 403);
      }
    };
    checkAccess();
    const result = await executeProjectTool(this.store, name, args, {
      userTurn: this.store.turn(this.gateway.origin(agent).userMessageId),
      controlMatter: (op, revision) => projectMatterControl(this, op, revision, () => {
        checkAccess();
        return this.gateway.origin(agent);
      }),
      beforeProjectAssetsChange: changes => this.checkProjectAssetsWrite(changes),
      onProjectAssetsChange: (id, assets) => this.syncProjectAssets(id, assets),
      readOrganizationDirectory: this.readOrganizationDirectory,
      readTurnArtifacts: () => this.projectTurnArtifacts(),
    });
    checkAccess();
    return result;
  }
  async queryRecentReports(agent, execution, query) {
    const turn = this.active;
    const checkAccess = () => {
      execution?.signal?.throwIfAborted();
      const origin = turn?.kind === 'user' && execution?.agent === agent && this.agent === agent
        && this.active === turn && this.allowed(recentReportsReadName) && this.gateway.origin(agent);
      if (!origin?.conversationId) throw new UserError('只能在当前用户对话中查看近期汇报', 403);
      return origin;
    };
    const origin = checkAccess();
    const result = await this.readRecentReports(query, origin);
    const current = checkAccess();
    if (current.conversationId !== origin.conversationId || current.userMessageId !== origin.userMessageId)
      throw new UserError('对话已切换，请重新查询近期汇报', 403);
    return result;
  }
  async queryOrganizationDirectory(agent, execution) {
    const turn = this.active;
    const checkAccess = () => {
      execution?.signal?.throwIfAborted();
      if (execution?.agent !== agent || this.agent !== agent || this.active !== turn || !this.allowed(organizationDirectoryName) || !this.gateway.origin(agent)) {
        throw new UserError('组织目录仅供当前集团贾维斯在用户对话中查询', 403);
      }
    };
    checkAccess();
    const result = await this.readOrganizationDirectory();
    checkAccess();
    return result;
  }
  allowed(name) {
    if (!this.providesBrainTool(name)) return false;
    return Object.hasOwn(this.policy.value, name) ? this.policy.value[name] === true : initiallyAllowed.has(name);
  }
  restrict() {
    this.liftRestriction?.();
    this.liftRestriction = null;
    // An allow mask also excludes unknown inherited tools registered after discovery.
    // Our own capabilities are filtered at schema assembly and by the monotonic guard.
    const owned = new Set([credentialTool.name, ...gatewayToolNames, ...projectToolNames, ...orgManagementToolNames, ...readCapabilityDefinitions.map(tool => tool.name)]);
    const inherited = (this.catalog || []).filter(tool => this.allowed(tool.name) && !owned.has(tool.name) && this.ctx.tools.get(tool.name, this.agent)).map(tool => tool.name);
    if (typeof this.agent.ctx.tools.restrict === 'function') this.liftRestriction = this.agent.ctx.tools.restrict({ allow: inherited });
  }
  tools() {
    return { revision: this.policy.revision, tools: (this.catalog || []).map(tool => ({ ...tool, allowed: this.allowed(tool.name),
      kind: orgManagementToolNames.has(tool.name) ? 'organization_management' :
        gatewayToolNames.has(tool.name) ? 'task_control' : projectToolNames.has(tool.name) ? 'project_management' : 'direct_read' })) };
  }
  saveTool(input) {
    this.assertWriteAllowed();
    this.idle();
    if (!this.catalog.some(tool => tool.name === input.name) || typeof input.allowed !== 'boolean') throw new UserError('工具设置不正确');
    this.policy = this.store.save('dsh-tools', input.revision, { ...this.policy.value, [input.name]: input.allowed });
    this.restrict();
    return this.tools();
  }
  async saveModel(input) {
    this.assertWriteAllowed();
    this.idle();
    const value = parseDshModel(input.value);
    try { await this.ctx.llm.resolveCallConfig(callConfig(value)); }
    catch { throw new UserError('该模型或推理强度不可用，请检查模型服务配置'); }
    this.assertWriteAllowed();
    this.idle();
    const saved = this.store.save('dsh-model', input.revision, value);
    this.invalidateModelCatalog();
    return saved;
  }
  invalidateModelCatalog() {
    this.catalogEpoch++;
    this.catalogEntry = undefined;
  }
  // One raw catalog per live provider for both the daily UI and native
  // instances. ModelDiscovery overlays reasoning defaults on its own copy.
  // Selection and execution still resolve the current call config every time.
  async modelCatalog(retried = false, forDiscovery = false) {
    if (this.desktopModels) return this.desktopModels.catalog();
    const controller = this.ctx.sessionController;
    const owner = controller[symbols.original] ?? controller;
    const epoch = this.catalogEpoch;
    const now = performance.now();
    let entry = this.catalogEntry;
    // Limit how long new callers join a pending read, independently of the successful result's TTL.
    if (!entry || entry.owner !== owner || now >= (entry.settled ? entry.expires : entry.pendingExpires)) {
      entry = this.catalogEntry = { owner, revision: ++this.catalogSequence, pendingExpires: now + 10_000,
        promise: Promise.resolve().then(() => controller.modelCatalog()) };
    }
    let value;
    try { value = await entry.promise; }
    catch (error) {
      if (this.catalogEntry === entry) this.catalogEntry = undefined;
      throw error;
    }
    const current = this.ctx.sessionController;
    const stale = this.catalogEpoch !== epoch || (current?.[symbols.original] ?? current) !== owner;
    if (this.catalogEntry === entry && !entry.settled) {
      if (!stale && value && typeof value === 'object' && Array.isArray(value.groups) &&
          value.available !== false && !value.failures?.length) {
        entry.settled = true;
        entry.value = value;
        entry.expires = performance.now() + 15_000;
      } else this.catalogEntry = undefined;
    }
    if (stale && !retried) return this.modelCatalog(true, forDiscovery);
    const source = forDiscovery && !retried && entry === this.catalogEntry ? this.modelDiscoverySource() : null;
    const view = structuredClone(value);
    if (forDiscovery && Array.isArray(view?.groups)) {
      // structuredClone preserves aliases. Discovery writes defaultEffort, so
      // each model needs its own descriptor even when providers share one.
      view.groups = view.groups.map(group => !Array.isArray(group?.models) ? group : {
        ...group, models: group.models.map(model => model?.reasoning && typeof model.reasoning === 'object'
          ? { ...model, reasoning: { ...model.reasoning } } : model),
      });
      // Discovery retains this groups array while applying reasoning defaults.
      // Pin the exact raw copy before that overlay, even across concurrent reads.
      if (source) this.catalogViews.set(view.groups, source);
    }
    return view;
  }
  async refreshModels(force = false) {
    if (!this.desktopModels) this.idle();
    this.invalidateModelCatalog();
    if (this.desktopModels) {
      await this.desktopModels.refresh(force);
      return this.desktopModels.catalog();
    }
    this.changing = true;
    try {
      await this.modelDiscovery.refresh(force);
      // A read started before the settings commit must not refill this slot.
      this.invalidateModelCatalog();
      return await this.modelDiscovery.catalog();
    }
    finally { this.changing = false; }
  }
  saveBasic(input) {
    this.assertWriteAllowed();
    return this.store.save('basic', input.revision, { assistantName: parseName(input.value?.assistantName) });
  }
  async prompts() {
    // A complete preview assembles the native prompt and can create a session.
    if (this.executionHeld || !this.agent) this.assertWriteAllowed();
    if (this.executionHeld) throw new UserError('正在恢复会话，请稍后再查看提示词。', 503);
    return this.promptSettings.view();
  }
  async previewPrompts(input) { return this.promptSettings.preview(input); }
  async savePrompts(input, { signal } = {}) {
    // Prompt preparation is asynchronous. Recheck at each cancellation point,
    // including the last one immediately before the settings commit.
    const check = () => { signal?.throwIfAborted(); this.assertWriteAllowed(); };
    return this.promptSettings.save(input, { signal: { throwIfAborted: check } });
  }
  // A crash can leave a committed command in the owning ledger before the chat
  // turn receives its receipt. Only the original new command can fill that gap.
  dispatchFromLedger(ledger, workRef, conversationId, workReceipt) {
    const imported = this.gateway.organization?.ledger === ledger && !this.gateway.organization.directLedger &&
      this.gateway.organization.work?.(workRef)?.owner === 'root';
    let command, identity;
    if (imported) {
      command = importedCommand(this.getSystem?.()?.rootDir, this.gateway.organization, workRef, conversationId);
      identity = this.gateway.organization.rootIdentity;
    } else {
      for (const source of ledger.sources?.() ?? [ledger]) {
        const work = source.work?.(workRef);
        if (!work?.commandId || work.workRef !== workRef || work.conversationId !== conversationId) continue;
        const record = source.command?.(work.commandId);
        if (command || record?.command?.id !== work.commandId || record.transport === 'rejected') return;
        command = record.command;
        identity = source.identity;
      }
    }
    if (!command || !identity || command.workRef !== workRef || command.operation !== 'new' ||
        command.identity?.deploymentId !== identity.deploymentId || command.identity?.principalId !== identity.principalId) return;
    const { origin } = command;
    if (origin?.source !== 'user' || origin.conversationId !== conversationId || origin.autonomy ||
        !origin.userMessageId || command.id !== commandId(identity, origin) || command.hash !== commandFingerprint(command)) return;
    const turn = this.store.turn(origin.userMessageId);
    if (turn && (turn.source !== 'user' || turn.conversationId !== conversationId || turn.user !== origin.text || turn.createdAt !== origin.at ||
        turn.generation !== origin.generation || turn.dshSessionId !== origin.sessionId || turn.gatewayReceipts?.length)) return;
    if (!turn && (!matchesDispatchSession(this.store, origin) ||
        !UserContextSchema.safeParse(origin.userContext).success ||
        !(origin.userContext.requirements || origin.userContext.requirementsBatch))) return;
    const receipt = workReceipt({ ...command, commandId: command.id, status: 'queued' }, origin, 'new');
    const gatewayReceipts = [{ ...receipt, summary: command.summary }];
    if (turn) return { ...turn, gatewayReceipts };
    // Reconstruct only the original selection for the matter transaction. Never
    // repopulate cleared messages or infer membership from the new notification.
    const contextTags = (origin.userContext.tags ?? []).flatMap(({ kind, id }) => {
      if (kind === 'project' && id?.startsWith('proj:')) return [{ kind, projectId: id.slice(5) }];
      if (kind === 'matter' && id?.startsWith('matter:')) return [{ kind, matterId: id.slice(7) }];
      return [];
    });
    return { fromCommand: true, id: origin.userMessageId, source: origin.source, conversationId, user: origin.text,
      generation: origin.generation, dshSessionId: origin.sessionId, createdAt: origin.at,
      selectedWorkRef: origin.selectedWorkRef, contextTags, gatewayReceipts };
  }
  restoreMatterReceipts(ledger, delivery, workReceipt) {
    try {
      return this.store.atomic(() => {
        const { conversationId, events } = delivery;
        for (const ref of new Set(events.filter(event => event?.workRef && (!event.conversationId || event.conversationId === conversationId))
          .map(event => event.workRef))) ensureWorkMatterLinks(this.store, ref, conversationId);
        return restoreMatterReceipts(this.store, delivery, ref =>
          this.dispatchFromLedger(ledger, ref, conversationId, workReceipt));
      });
    } catch (cause) {
      // The existing delivery stays pending until its original dispatch can be read.
      throw new Error('暂时无法核对原交办记录，稍后会重试。', { cause });
    }
  }

  async contextTags() { return readContextTagsView(this.store, { readOrganizationDirectory: this.readOrganizationDirectory }); }
  async saveContextTags(input) {
    this.assertWriteAllowed();
    if (this.closing) throw new UserError('服务正在关闭，请稍后保存', 409);
    return persistContextTags(this.store, input, { readOrganizationDirectory: this.readOrganizationDirectory });
  }
  projectTurnArtifacts() {
    // Counts use verified files only. Resolving chat question state here can
    // trigger legacy task queries and mint reply tokens for a read-only list.
    return this.gateway.viewTurns(this.store.turns(), new Map());
  }
  projectViewOptions() {
    const service = this.gateway.service();
    return {
      beforeProjectAssetsChange: changes => this.checkProjectAssetsWrite(changes),
      onProjectAssetsChange: (id, assets) => this.syncProjectAssets(id, assets),
      readOrganizationDirectory: this.readOrganizationDirectory,
      readTurnArtifacts: () => this.projectTurnArtifacts(),
      inspectWorks: service?.workAvailability && (refs => service.workAvailability(refs, { includeStatus: true })),
      inspectWork: workRef => service?.query?.({ operation: 'get', workRef }),
    };
  }
  async projectsMatters() {
    return readProjectsMattersView(this.store, this.projectViewOptions());
  }
  async saveProject(input) {
    this.assertWriteAllowed();
    if (this.closing) throw new UserError('服务正在关闭，请稍后保存', 409);
    return mutateProject(this.store, input, this.projectViewOptions());
  }
  async saveMatter(input) {
    this.assertWriteAllowed();
    if (this.isPreflighting?.() && input?.action === 'update' && input.involvement === 'auto')
      throw Object.assign(new UserError('系统正在准备升级，暂不接收新任务。', 409), { code: 'SELF_UPDATE_DRAINING' });
    if (this.closing) throw new UserError('服务正在关闭，请稍后保存', 409);
    return mutateMatter(this.store, input, this.projectViewOptions());
  }
  async propagateTurnAutonomy(turn) {
    if (turn.source !== 'user' || turn.status !== 'complete' || turn.autonomyError || turn.gatewayReceipts?.length ||
        detectExplicitInvolvementIntent(turn.user) !== 'auto') return;
    try {
      const { revision, value } = this.store.setting(PROJECTS_MATTERS_SETTING_ID);
      const matter = value.matters.find(m => turn.contextTagIds?.includes('matter:' + m.id) && m.autonomyGrant?.revision === revision);
      if (matter?.activeWorkRef) await this.gateway.propagateMatterAutonomy(matter, matter.activeWorkRef, revision, turn.id);
    } catch {
      this.ctx.logger?.warn?.('已保存你的回复，但没能确认团队是否收到自动推进的授权。');
    }
  }
  async saveProjectsTrash(input) {
    this.assertWriteAllowed();
    if (this.closing) throw new UserError('服务正在关闭，请稍后保存', 409);
    return mutateTrash(this.store, input, this.projectViewOptions());
  }
  modelDiscoverySource() {
    try {
      const entry = this.catalogEntry, controller = this.ctx.sessionController, discovery = this.modelDiscovery;
      const raw = entry?.value;
      if (!(discovery instanceof ModelDiscovery) || !entry?.settled || !Number.isSafeInteger(entry.revision) ||
        entry.owner !== (controller[symbols.original] ?? controller) ||
        !(performance.now() < entry.expires) || !Array.isArray(raw?.groups) || raw.available === false || raw.failures?.length) return null;
      // Providers can edit a descriptor in place without publishing an event.
      // Preserve shared references and undefined values that JSON cannot distinguish.
      return createHash('sha256').update(serialize([this.catalogEpoch, entry.revision, raw, Boolean(discovery.route),
        discovery.route?.provider, discovery.defaults, discovery.status])).digest('hex');
    } catch { return null; }
  }
  stateModelVersion(view) {
    try {
      if (!Number.isSafeInteger(this.catalogEpoch)) return null;
      if (this.desktopModels) {
        const revision = this.desktopModels.stateVersion();
        return this.modelDiscovery === this.desktopModels && Number.isSafeInteger(revision)
          ? activityHash(['desktop', this.catalogEpoch, revision, view ?? this.desktopModels.snapshot]) : null;
      }
      const entry = this.catalogEntry, source = this.modelDiscoverySource();
      if (!source || entry !== this.catalogEntry) return null;
      const published = entry.published?.source === source ? entry.published : null;
      if (view === undefined) return published?.version ?? null;
      // Only the actual result of catalog() can certify the transformed view.
      if (this.catalogViews.get(view.groups) !== source) return null;
      // Discovery can observe B between two identical probes of A. Never
      // associate B's digest with A, even on the first read of a new source.
      const digest = activityHash(view);
      if (published) return published.digest === digest ? published.version : null;
      if (digest !== currentCatalogDigest(entry.value, this.modelDiscovery)) return null;
      entry.published = { source, digest, version: activityHash([source, digest]) };
      return entry.published.version;
    } catch { return null; }
  }
  stateVersion({ models, instance, onUnavailable } = {}) {
    const unavailable = () => { onUnavailable?.(); return null; };
    try {
      const store = this.store.stateVersion(), gateway = this.gateway.stateVersion(), binding = this.store.sessionBinding();
      let reliable = true;
      if (models === undefined) models = this.stateModelVersion();
      if (instance === undefined) instance = this.instanceState(() => { reliable = false; });
      if (!reliable || !instance || ![store, gateway].every(version => typeof version === 'string' && version) ||
        !binding?.conversationId || !binding.dshSessionId || !Number.isSafeInteger(binding.generation) ||
        !Array.isArray(this.catalog) || !Number.isSafeInteger(this.toolCatalogRevision) || !Number.isSafeInteger(this.policy.revision)) return unavailable();
      // An expired catalog can be refreshed by state() in this same request.
      if (typeof models !== 'string' || !models) return null;
      const active = this.active;
      // The active reply can advance or be replaced between SQLite writes.
      return activityHash({ store, binding, instance, models, gateway, tools: [this.toolCatalogRevision, this.policy.revision],
        active: active && { kind: active.kind, turn: active.turn, cancelReason: active.cancelReason, stopped: active.lifecycleStopped } });
    } catch { return unavailable(); }
  }
  async state({ onVersion } = {}) {
    const models = await this.modelDiscovery.catalog();
    let reliable = true;
    const unavailable = () => { reliable = false; };
    const instance = this.instanceState(unavailable);
    let version = null;
    try {
      const modelVersion = this.stateModelVersion(models);
      if (onVersion && reliable) version = this.stateVersion({ instance, models: modelVersion });
    } catch { /* A failed validator must not prevent a complete state read. */ }
    const { turns, notificationCursor } = this.store.turnSnapshot();
    const questions = this.gateway.currentQuestions(turns, unavailable);
    // The HTTP reply has ended, but the native session is still occupied.
    const draining = this.active?.kind === 'draining';
    const visible = draining ? null : this.active;
    const state = { runtime: 'dsh', promptManagement: true, contextTags: true, projectsMatters: true, basic: this.store.setting('basic'), model: { ...this.model(), hasKey: false },
      models, turns: this.gateway.viewTurns(turns, questions), notificationCursor, active: visible?.turn?.id || null,
      activeSource: visible?.kind || null, replyContext: this.gateway.replyContextView(turns),
      instance: draining && instance.canChat ? { ...instance, canChat: false, reason: stoppingReply } : instance,
      binding: this.store.sessionBinding(), gateway: this.gateway.connected(), pendingNotifications: this.gateway.pending(), ...this.gateway.notificationStatus() };
    onVersion?.(reliable ? version : null);
    return state;
  }
  notifications(cursor = 0, limit = 20) { return this.gateway.notifications(cursor, limit); }
  async retryNotifications(input = {}) {
    this.assertWriteAllowed();
    const lease = this.captureLease();
    this.idle(); this.changing = true;
    try { const result = await this.gateway.retry(input, lease); this.assertLease(lease); return result; }
    finally { this.changing = false; this.gateway.kick().catch(() => {}); }
  }
  reconcile() {
    const events = this.agent.session.snapshotEvents();
    for (const turn of this.store.turns()) {
      if (turn.dshSessionId !== this.agent.id || turn.status === 'complete') continue;
      const projection = project(turn, events);
      if (!projection) {
        if (turn.source === 'user' && turn.gatewayReceipts?.length && !turn.matterId) {
          const previous = turn.assistant;
          applyMatterToTurn(this.store, turn, { onlyIfUnlinked: true });
          if (turn.assistant !== previous) this.store.updateTurn(turn);
        }
        continue;
      }
      // Preserve an explicit stop/timeout label while recovering canonical text.
      const explicitTimeout = turn.status === 'interrupted' && turn.error === '回复超时，已停止';
      Object.assign(turn, { assistant: projection.text }, turn.status === 'interrupted' && !explicitTimeout ? resultOf(projection.reason) : {});
      if (projection.reasoning) turn.reasoning = projection.reasoning;
      else if (turn.status === 'complete' || !normalizeReasoning(turn.reasoning)) delete turn.reasoning;
      applyMatterToTurn(this.store, turn, { onlyIfUnlinked: true });
      this.store.updateTurn(turn);
    }
  }
  async protectCredentialHistory(agent, active, binding, signal, verifyGatewayQueue) {
    if (!this.credentials) return;
    const session = agent.session;
    const authorize = () => {
      this.assertLease(active.lease);
      this.assertWriteAllowed();
      signal.throwIfAborted();
      // Only the gateway can prove ownership of a non-empty recovery queue.
      if (active.kind === 'background') verifyGatewayQueue();
      const current = this.store.sessionBinding();
      if (this.active !== active || this.agent !== agent || agent.session !== session || agent.status !== 'idle' ||
          (active.kind !== 'background' && (agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length)) ||
          current.status !== 'ready' ||
          current.generation !== binding.generation || current.conversationId !== binding.conversationId ||
          current.dshSessionId !== binding.dshSessionId || current.dshSessionId !== agent.id) {
        throw new UserError('会话已切换或正在处理其他输入，请确认当前对话后再试。', 409);
      }
    };
    authorize();
    if (await this.credentials.protectHistory(session, authorize)) await this.ctx.sessionPersistence.flush();
    authorize();
  }
  async chat(input, emit, signal) {
    this.assertWriteAllowed();
    const lease = this.captureLease();
    if (this.sessionRecoveryPending) { this.idle(); this.finishSessionRecovery(); }
    assertChatSubmission(input, this.store.sessionBinding());
    // Even yielding an idle gateway can let a concurrent edit change the candidates.
    const captureScope = prepareTurnEndScope(this.store);
    // A refused message must not interrupt a notification already being delivered.
    if (!this.isDraining?.()) await this.yieldBackground();
    this.assertWriteAllowed();
    this.assertLease(lease);
    assertChatSubmission(input, this.store.sessionBinding());
    if (typeof input.id !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(input.id)) throw new UserError('请求标识不正确');
    const old = this.store.turn(input.id);
    if (old && (old.source === 'gateway' || old.role === 'assistant')) throw new UserError('后台通知不能作为用户交办重试', 409);
    if (replaysChatTurn(old, input)) { emit({ type: 'done', turn: old }); return; }
    if (this.isDraining?.()) {
      const error = new UserError('系统正在准备升级，当前任务完成后会自动重启，暂不接收新消息。可以在「系统升级」中取消或改为立即升级。', 409);
      error.code = 'SELF_UPDATE_DRAINING';
      throw error;
    }
    this.idle();
    if (input.retry && (!old || this.store.turns().filter(turn => turn.source !== 'gateway' && turn.role !== 'assistant').at(-1)?.id !== input.id || old.status === 'complete')) throw new UserError('只能重试最近一条未完成的回复', 409);
    const text = old?.user ?? input.text;
    if (typeof text !== 'string' || !text.trim() || text.length > 32000) throw new UserError('请输入 1–32000 个字符的消息');
    const requestedTagIds = old ? undefined : normalizeContextTagIds(input.contextTagIds);
    if (requestedTagIds?.length && /^\[RSI-RESEARCH\/[a-f0-9]{64}\](?:\n|$)/.test(text.trim())) {
      throw new UserError('研发调查授权消息不能附带上下文标签，请清空标签后再发送', 400);
    }
    for (const field of ['selectedWorkRef', 'selectedQuestionId']) if (!old && input[field] !== undefined &&
      (typeof input[field] !== 'string' || !input[field].trim() || input[field].length > 200)) throw new UserError('任务回复关联不正确');
    if (!old && input.cancelReplyContext !== undefined && typeof input.cancelReplyContext !== 'boolean') throw new UserError('问题回复取消标记不正确');
    this.assertLease(lease);
    assertChatSubmission(input, this.store.sessionBinding());
    this.idle();
    // Claim before any await so two browser requests cannot enter the same DSH session.
    this.gateway.finishRegistration();
    const binding = this.store.sessionBinding();
    const promptSnapshot = this.promptSettings.snapshot(old ? 'retry' : 'user');
    const authority = old ? old.deliveryAuthority ?? {} : resolveChatDeliveryAuthority(input, {
      store: this.store, binding, requestedTagIds, text,
    });
    const turn = { id: input.id, user: text.trim(), source: 'user', conversationId: binding.conversationId, generation: binding.generation, promptRevision: promptSnapshot.revision,
      ...(Object.keys(authority).length && { deliveryAuthority: authority }),
      assistant: '', status: 'streaming', error: '', createdAt: old?.createdAt || new Date().toISOString(), attempt: (old?.attempt || 0) + 1,
      ...(input.submissionId ? { submissionId: input.submissionId } : {}),
      ...(input.submissionId || old?.submissionId || old?.submissionIds?.length ? {
        submissionIds: [...new Set([...(old?.submissionIds || []), ...(old?.submissionId ? [old.submissionId] : []), ...(input.submissionId ? [input.submissionId] : [])])] } : {}),
      ...(old?.contextTagIds?.length ? { contextTagIds: old.contextTagIds, ...(old.contextTags?.length ? { contextTags: old.contextTags } : {}) } : {}),
      ...Object.fromEntries(['selectedWorkRef', 'selectedQuestionId', 'cancelReplyContext', 'gatewayReceipts', 'presentedQuestions', 'replyContext', 'gatewayReplyIntent'].flatMap(field => {
        const value = old ? old[field] : input[field];
        return value === undefined || ['gatewayReceipts', 'presentedQuestions', 'replyContext', 'gatewayReplyIntent'].includes(field) && !old ? [] : [[field, value]];
      })) };
    const unsub = [];
    let idleTimer, limitTimer, drainTimer, pendingDrain, agentForTurn, cancelOptions;
    let watching = true, stored = false, stopped = false, timedOut = false;
    const operation = new AbortController();
    const operationSignal = AbortSignal.any([signal, operation.signal, ...(lease ? [lease.controller.signal] : [])]);
    const finished = Promise.withResolvers();
    const drainExpired = Promise.withResolvers();
    const clearWatchdog = () => { watching = false; clearTimeout(idleTimer); clearTimeout(limitTimer); };
    const cancel = (_reason, options) => {
      clearWatchdog();
      // Repeated stops must not extend the first cancellation's deadline.
      drainTimer ??= setTimeout(() => drainExpired.resolve(false), this.config.lifecycleDrainTimeoutMs ?? 15000);
      stopped = true;
      cancelOptions = options;
      operation.abort();
      agentForTurn?.cancel({ kind: 'user' }, options);
    };
    const active = this.active = { kind: 'user', isRetry: Boolean(old), turn, cancel, done: finished.promise, promptSnapshot, lease };
    const release = () => {
      // Submission can finish after the timeout response, while native tools are stopping.
      if (active.kind === 'draining' && turn.gatewayReceipts?.length) {
        applyMatterToTurn(this.store, turn, { onlyIfUnlinked: true });
      }
      if (this.active === active) this.active = null;
      finished.resolve();
      this.gateway.kick().catch(() => {});
    };
    const persistIdle = async () => {
      await agentForTurn.whenIdle();
      clearWatchdog();
      await this.ctx.sessionPersistence.flush();
    };
    // A rejected idle check or flush is not proof of cleanup. Let a subsequent
    // stop retry confirmation without ever submitting the prompt again.
    const requireDrainRetry = () => {
      active.cancel = (...args) => {
        active.cancel = cancel;
        try { cancel(...args); }
        finally { persistIdle().then(release, requireDrainRetry); }
      };
    };
    try {
      this.gateway.wake();
      const agent = agentForTurn = await this.ensureAgent(); this.assertLease(lease); operationSignal.throwIfAborted();
      await this.gateway.prepareUser(agent, lease); this.assertLease(lease); operationSignal.throwIfAborted();
      await this.protectCredentialHistory(agent, active, binding, operationSignal);
      if (!old && !turn.selectedWorkRef) {
        const context = await this.gateway.captureReplyContext(turn.cancelReplyContext, lease);
        if (context) turn.replyContext = context;
      }
      this.assertLease(lease); operationSignal.throwIfAborted();
      if (!old && requestedTagIds?.length) {
        const resolvedTags = await resolveContextTagsSnapshot(this.store, requestedTagIds, { readOrganizationDirectory: this.readOrganizationDirectory });
        this.assertLease(lease); operationSignal.throwIfAborted();
        if (resolvedTags.contextTagIds?.length) Object.assign(turn, resolvedTags);
      }
      active.promptSnapshot = await this.promptSettings.prepare(promptSnapshot, agent, { turn });
      this.assertLease(lease); operationSignal.throwIfAborted();
      const config = this.model().value;
      try { await this.ctx.llm.resolveCallConfig(callConfig(config)); } catch { throw new UserError('请先配置可用模型'); }
      operationSignal.throwIfAborted();
      this.assertLease(lease);
      this.assertWriteAllowed();
      assertChatSubmission(input, this.store.sessionBinding());
      Object.assign(turn, { dshSessionId: agent.id, dshStartSeq: (agent.session.snapshotEvents().at(-1)?.seq ?? -1) + 1, requestId: `${turn.id}-${turn.attempt}` });
      this.store.atomic(() => {
        captureScope(turn);
        old ? this.store.updateTurn(turn) : this.store.addTurn(turn);
      });
      stored = true;
      emit({ type: 'start', turn });
      const timeoutMs = Number(config.timeout) * 1000;
      const expire = () => {
        if (!watching || operationSignal.aborted) return;
        timedOut = true;
        try { cancel(); } catch { /* Only actual idle can release the session. */ }
      };
      let lastSaved = 0, latestStart, nativeTurn, hadReasoning = false, separateReasoning = false, pendingReasoning = '';
      const progress = () => {
        if (nativeTurn === undefined || !watching || operationSignal.aborted || this.active !== active || lease && this.lease !== lease) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(expire, timeoutMs);
      };
      unsub.push(agent.ctx.on('agent/assistant-stream', ({ agent: sourceAgent, frame }) => {
        if (sourceAgent && sourceAgent !== agent) return;
        if (this.active !== active || lease && this.lease !== lease) return;
        if (!currentInputSource(agent, turn.requestId).user) return;
        if (frame.type === 'start' || frame.type === 'end' || frame.type === 'chunk' && isTokenDelta(frame.chunk)) progress();
        if (frame.type === 'start') pendingReasoning = '';
        if (frame.type === 'chunk' && frame.chunk.type === 'block-start' && frame.chunk.blockType === 'reasoning') {
          if (turn.reasoning) separateReasoning = true;
          pendingReasoning = '';
        }
        if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta' && typeof frame.chunk.text === 'string' && frame.chunk.text) {
          const current = turn.reasoning || '';
          if (!current || separateReasoning) {
            pendingReasoning += frame.chunk.text;
            if (!pendingReasoning.trim()) return;
            const prefix = separateReasoning && current && !current.endsWith('\n\n') ? '\n\n' : '';
            separateReasoning = false;
            const remaining = maxReasoningChars - current.length;
            if (remaining > 0) {
              const addition = (prefix + pendingReasoning).slice(0, remaining);
              pendingReasoning = '';
              if (addition) {
                turn.reasoning = current + addition;
                hadReasoning = true;
                if (config.stream) emit({ type: 'reasoning-delta', text: addition });
                if (Date.now() - lastSaved > 250) { this.store.updateTurn(turn); lastSaved = Date.now(); }
              }
            } else {
              pendingReasoning = '';
            }
          } else {
            const remaining = maxReasoningChars - current.length;
            if (remaining > 0) {
              const addition = frame.chunk.text.slice(0, remaining);
              if (addition) {
                turn.reasoning = current + addition;
                hadReasoning = true;
                if (config.stream) emit({ type: 'reasoning-delta', text: addition });
                if (Date.now() - lastSaved > 250) { this.store.updateTurn(turn); lastSaved = Date.now(); }
              }
            }
          }
        }
        if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
          turn.assistant += frame.chunk.text;
          if (config.stream) emit({ type: 'delta', text: frame.chunk.text });
          if (Date.now() - lastSaved > 250) { this.store.updateTurn(turn); lastSaved = Date.now(); }
        }
        if (frame.type === 'end') {
          // Failed provider attempts must not leak into the accepted answer or reasoning.
          pendingReasoning = '';
          const projected = project(turn, agent.session.snapshotEvents());
          turn.assistant = projected?.text || '';
          if (projected?.reasoning) {
            turn.reasoning = projected.reasoning;
            hadReasoning = true;
          } else {
            delete turn.reasoning;
          }
          separateReasoning = Boolean(turn.reasoning);
          if (Date.now() - lastSaved > 250 || hadReasoning) { this.store.updateTurn(turn); lastSaved = Date.now(); }
          if (config.stream) emit({ type: 'replace', text: turn.assistant, ...(hadReasoning ? { reasoning: turn.reasoning || '' } : {}) });
        }
      }));
      unsub.push(this.ctx.on('session/event', (session, event) => {
        if (session !== agent.session || event.seq < turn.dshStartSeq || event.surfaceOp?.op === 'replace') return;
        // A start is provisional until the matching input identifies its turn.
        if (event.type === 'turn/start') latestStart = event.data?.turn;
        const ownInput = event.type === 'user/message' && event.data?.source?.rpcId === turn.requestId;
        if (ownInput) nativeTurn = event.data.turn ?? latestStart;
        else if ((event.data?.turn ?? latestStart) !== nativeTurn) return;
        if (ownInput || chatProgressEvents.has(event.type)) progress();
      }));
      signal.addEventListener('abort', cancel, { once: true });
      operationSignal.throwIfAborted();
      this.assertLease(lease);
      this.assertWriteAllowed();
      // Progress extends only the idle deadline. Even a busy tool loop must stop.
      limitTimer = setTimeout(expire, Math.min(maxChatSeconds * 1000, timeoutMs * 5));
      idleTimer = setTimeout(expire, timeoutMs);
      const promptContent = turn.contextTags?.length
        ? [{ type: 'text', text }, { type: 'text', text: formatContextTagsForTurnContent(turn.contextTags, { inSystemPrompt: true }) }]
        : [{ type: 'text', text }];
      const run = async () => {
        let accepted = false;
        try {
          await this.ctx.sessionController.prompt({ sessionId: agent.id, requestId: turn.requestId, content: promptContent, mode: 'followup', clientTimeZone: this.config.timeZone || 'Asia/Shanghai' }, operationSignal);
          accepted = true;
          // Admission may finish after cancellation already reached an idle agent.
          if (operationSignal.aborted && agent.status === 'running') agent.cancel({ kind: 'user' }, cancelOptions);
          progress();
          await persistIdle();
        } catch (error) {
          if (!stopped && !accepted) throw error;
          if (!stopped) cancel();
          // A prompt rejected on abort can still have queued native work.
          await persistIdle();
        }
        return true;
      };
      const native = run();
      const settled = await Promise.race([native, drainExpired.promise]).catch(error => {
        if (!stopped) throw error;
        return false;
      });
      if (!settled) {
        // Retain identity for late receipts and lifecycle joins, revoke user
        // authority, and finish the response without permitting another turn.
        active.kind = 'draining';
        pendingDrain = native;
        return;
      }
      const projection = project(turn, agent.session.snapshotEvents());
      turn.assistant = projection?.text || '';
      if (projection?.reasoning) {
        turn.reasoning = projection.reasoning;
      } else if ((stopped || timedOut) && normalizeReasoning(turn.reasoning)) {
        turn.reasoning = normalizeReasoning(turn.reasoning);
      } else {
        delete turn.reasoning;
      }
      Object.assign(turn, resultOf(projection?.reason));
    } catch (error) {
      if (!stored) throw error;
      Object.assign(turn, { status: operationSignal.aborted ? 'stopped' : 'failed', error: error instanceof UserError ? error.message : operationSignal.aborted ? '已停止生成' : '回复失败，请检查模型服务后重试' });
    } finally {
      clearWatchdog(); clearTimeout(drainTimer); signal.removeEventListener('abort', cancel); unsub.forEach(dispose => dispose());
      try {
        if (stored) {
          if (timedOut) Object.assign(turn, { status: 'interrupted', error: '回复超时，已停止' });
          else if (stopped) Object.assign(turn, { status: 'stopped', error: '已停止生成' });
          const finalReasoning = normalizeReasoning(turn.reasoning);
          if (finalReasoning) turn.reasoning = finalReasoning;
          else delete turn.reasoning;
          showForegroundQuestions(turn);
          applyMatterToTurn(this.store, turn);
          this.store.updateTurn(turn);
          await this.propagateTurnAutonomy(turn);
          emit({ type: 'done', turn });
        }
      }
      finally {
        if (pendingDrain) pendingDrain.then(release, requireDrainRetry);
        else release();
      }
    }
  }
  stop(id) { if (this.active?.turn?.id !== id) return false; this.active.cancel?.(); return true; }
  async yieldBackground() {
    if (this.preempting) throw new UserError('正在切换到用户对话，请稍后重试', 409);
    const active = this.active;
    if (active?.kind !== 'background') return;
    this.preempting = true;
    try { active.cancel?.('preempt'); await active.done; }
    finally { this.preempting = false; }
  }
  async clear() {
    this.assertWriteAllowed();
    // History maintenance is available while stopped, but cannot overlap an unfinished stop.
    if (this.suspending || this.suspendFailed) throw new UserError('实例停止尚未完成，请稍后再清空对话', 409);
    if (this.clearing) throw new UserError('请等待当前操作结束', 409);
    const operation = this.performClear(); this.clearing = operation;
    try { return await operation; } finally { if (this.clearing === operation) this.clearing = undefined; }
  }
  async performClear() {
    await this.yieldBackground();
    this.idle(true); this.changing = true;
    try {
      if (this.lifecycleManaged && (await this.capabilityActivity()).busy) throw new UserError('日常会话仍有执行工作，请先停止后再清空', 409);
      if (this.store.sessionBinding().gatewayManaged && !this.gateway.connected()) throw new UserError('任务交办模块暂不可用，当前无法安全清空任务会话', 409);
      this.assertWriteAllowed();
      this.store.beginSessionSwitch();
      await this.resumeSessionSwitch();
    }
    finally { this.changing = false; }
  }
  async resumeSessionSwitch() {
    if (this.switching) return this.switching;
    const operation = this.performSessionSwitch(); this.switching = operation;
    try { return await operation; } finally { if (this.switching === operation) this.switching = undefined; }
  }
  async performSessionSwitch() {
    let record = this.store.pendingSessionSwitch();
    if (!record) return;
    if (record.from.gatewayManaged && !this.gateway.connected()) throw new Error('Gateway is required to recover this Session switch');
    if (record.phase === 'preparing') {
      await this.resolveSession(record.target.dshSessionId);
      this.assertWriteAllowed();
      record = this.store.switchPhase(record.id, 'new-session-ready');
    }
    if (record.phase === 'new-session-ready') {
      await this.gateway.sealGeneration(record);
      this.assertWriteAllowed();
      record = this.store.commitSessionBinding(record.id);
      this.refreshRetiredSessions();
    }
    if (record.phase === 'binding-committed') {
      this.gateway.transfer(record);
      record = this.store.atomic(() => {
        preserveMatterDispatches(this.store, record.from.conversationId);
        return this.store.clearSessionProjection(record.id);
      });
    }
    if (record.phase === 'projection-cleared') this.store.completeSessionSwitch(record.id);
    this.detach(); this.agent = null;
    await this.ensureAgent();
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    clearTimeout(this.recoveryTimer);
    this.invalidateModelCatalog();
    // Install the shared promise before suspension synchronously revokes leases.
    // An acknowledged step, especially a closed SQLite ledger, must not run again.
    const { promise, resolve, reject } = Promise.withResolvers();
    this.closePromise = promise;
    if (!this.closeSteps) {
      let active;
      this.closeSteps = [
        ...this.lifecycleManaged ? [() => this.suspendInstance('shutdown')] : [() => this.switching],
        () => this.gateway.close(),
        () => { active = this.active; return active?.cancel(); },
        () => active?.done,
        () => this.agent?.whenIdle(),
        () => this.ctx.sessionPersistence.flush(),
        () => this.desktopModels?.close(),
        () => this.closeWorkspaceHub(),
        () => {
          this.closeSteps.push(...this.detachSteps(), ...this.disposers.splice(0).reverse(),
            () => this.store.close(), () => this.materialHostKey?.fill(0));
        },
      ];
    }
    const drain = async () => {
      while (this.closeSteps.length) {
        const step = this.closeSteps[0];
        await step();
        this.closeSteps.shift();
      }
      this.closed = true;
    };
    void drain().then(resolve, error => { this.closePromise = undefined; reject(error); });
    return promise;
  }
}

function project(turn, events) {
  const matching = events.filter(event => event.seq >= turn.dshStartSeq);
  const accepted = matching.find(event => event.type === 'user/message' && event.surfaceOp?.op !== 'replace' && event.data.source?.rpcId === turn.requestId);
  if (!accepted) return null;
  const start = [...matching].reverse().find(event => event.type === 'turn/start' && event.seq < accepted.seq);
  if (!start) return null;
  const own = matching.filter(event => event.data.turn === start.data.turn);
  const blocks = own.filter(event => event.type === 'assistant/message')
    .flatMap(event => Array.isArray(event.data?.message?.content) ? event.data.message.content : []);
  return {
    text: blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n\n'),
    reasoning: normalizeReasoning(blocks.filter(block => block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()).map(block => block.text).join('\n\n')),
    reason: own.find(event => event.type === 'turn/end')?.data.reason,
  };
}

function resultOf(reason) {
  if (reason?.kind === 'completed') return { status: 'complete', error: '' };
  if (reason?.kind === 'max-tokens') return { status: 'limited', error: '回复达到模型输出上限' };
  if (reason?.kind === 'aborted') return { status: 'stopped', error: '已停止生成' };
  if (reason?.kind === 'error') {
    // Never forward arbitrary provider bodies or request data to the conversation.
    const error = reason.error;
    if (error?.code === 'JARVIS_CREDENTIAL_PROTECTED') return { status: 'failed', error: '凭据保护已阻止发送。请只写变量名，勿粘贴密钥或密码，并检查本机凭据是否可用。' };
    if (error?.code === 'MALFORMED_RESPONSE') return { status: 'failed', error:
      error.message === 'DeepSeek Messages SSE event type mismatch'
        ? 'DeepSeek 返回的流式消息类型不匹配，无法读取回复。请检查模型接口或切换模型后重试。'
        : '模型返回的数据格式异常，无法读取回复。请检查模型接口或切换模型后重试。' };
    if (error?.code === 'QUOTA') return { status: 'failed', error: '模型服务额度不足，请核对额度或切换模型。' };
    if (error?.code === 'AUTH') return { status: 'failed', error: '模型服务未通过身份验证，请检查当前模型的账号设置。' };
    if (error?.code === 'RATE_LIMIT') return { status: 'failed', error: '模型服务已限流，请稍后重试。' };
  }
  return { status: reason?.kind === 'error' ? 'failed' : 'interrupted', error: reason?.kind === 'error' ? '模型或工具执行失败，请检查设置后重试' : '回复未完成，可继续对话' };
}

const approvedMoves = Symbol('approved legacy directories');
function directoryIdentity(path) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (info?.isDirectory()) return [info.dev, info.ino, info.birthtimeNs].join(':');
}

// The registry lives in the same SQLite database as the workspaces. Record
// which defaults we created, so an explicit policy always survives a restart.
function githubSlug(input) {
  const match = /^(?:(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:))?([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100})\/?$/i.exec(input);
  return match?.[1].replace(/\.git$/i, '');
}

function checkoutDefaultBranch(localPath) {
  if (!localPath || !isAbsolute(localPath) || !existsSync(join(localPath, '.git'))) return;
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  try {
    // This is only a cached hint. The worker's checked-out branch may
    // contain unpublished work and must never become the project default.
    const target = execFileSync('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: localPath,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500, windowsHide: true, encoding: 'utf8' }).trim();
    if (target.startsWith('refs/remotes/origin/')) return target.slice('refs/remotes/origin/'.length);
  } catch { /* Remote HEAD may be absent in a local-only checkout. */ }
}

function registeredSources(project, assets) {
  const gitSources = (assets?.sources ?? []).filter(s => s.kind === 'git');
  const candidates = [...gitSources, ...(assets?.repositories ?? project?.repositories ?? []),
    assets?.repositoryUrl ?? project?.repositoryUrl];
  const sources = new Map();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const entry = typeof candidate === 'string' ? { repositoryUrl: candidate } : candidate;
    const slug = githubSlug(entry.remoteUrl ?? entry.repositoryUrl ?? entry.url ?? entry.slug);
    if (!slug) {
      if (entry.required && !entry.localPath && !entry.remoteUrl && !entry.localCheckoutPath)
        throw new UserError('缺少项目所需的仓库，请填写本机路径或仓库地址。', 400);
      continue;
    }
    const existing = [...sources.values()].find(s => s.slug.toLowerCase() === slug.toLowerCase());
    const alias = existing?.alias ?? entry.alias ?? (sources.size ? slug.split('/')[1] : 'main');
    assertCoordinateFields({ alias });
    if (sources.has(alias) && !existing) throw new UserError('仓库别名重复，请核对仓库地址和别名。', 400);
    // A local git source may declare the branch while the matching repository
    // supplies its GitHub address. Keep that choice across account refreshes.
    const local = gitSources.find(s => !s.remoteUrl && s.alias?.toLowerCase() === alias.toLowerCase());
    const localCheckoutPath = entry.localCheckoutPath ?? entry.localPath ?? existing?.localCheckoutPath ?? local?.localPath ?? null;
    const defaultBranch = normalizeDefaultBranch(entry.defaultBranch ?? existing?.defaultBranch ?? local?.defaultBranch ?? undefined);
    sources.set(alias, { slug, alias, localCheckoutPath, required: existing?.required === true || entry.required === true || local?.required === true,
      remoteUrl: 'https://github.com/' + slug + '.git', defaultBranch,
      defaultBranchSource: defaultBranch === undefined ? 'guessed' : 'explicit',
      dependencyCachePolicy: assets?.dependencyCache ?? null, isDefault: entry.isDefault ?? existing?.isDefault });
  }
  return sources;
}

class ProjectRepositories {
  owners = [];
  accounts = new Map();
  branches = new Map();
  connections = new Map();
  unbound = new Set();
  controller = new AbortController();
  checks = new Map();
  ownersSynced = false;

  constructor(runtime, store, registry, api) {
    Object.assign(this, { runtime, store, registry, api, db: store.db });
    this.db.exec('CREATE TABLE IF NOT EXISTS workspace_registry_defaults (key TEXT PRIMARY KEY, stamp INTEGER NOT NULL)');
  }
  close() { this.controller.abort(); }
  key(...ids) { return this.store.projectKey(activityHash(ids)); }
  accountKey(orgId, slug) { return JSON.stringify([orgId, slug.toLowerCase()]); }
  accountFor(orgId, slug, repoId) {
    return this.#accountSelection(orgId, slug, repoId)?.credentialId;
  }
  #accountSelection(orgId, slug, repoId) {
    const key = this.accountKey(orgId, slug);
    if (this.accounts.has(key) || orgId == null) return { credentialId: this.accounts.get(key) };
    if (this.connections.has(key) && !this.unbound.has(key)) return;
    const owners = new Map(this.owners.map(owner => [owner.instanceId, owner]));
    if (owners.get(orgId)?.parent) {
      const tree = this.owners.map(({ instanceId: id, parent }) => ({ id, parent }));
      const accessible = this.registry.resolveEffectiveOrgRepos(orgId, tree)
        .filter(repo => repo.slug.toLowerCase() === slug.toLowerCase() && (!repoId || repo.repoId === repoId));
      // A writable checkout may borrow read access to this exact repository.
      // Never persist that choice as a shared writer or bypass a failed login.
      if (accessible.length === 1 && (accessible[0].repoAccessRole === 'read-verify' ||
          repoId && accessible[0].repoAccessRole === 'branch-write')) {
        const target = accessible[0].repoId;
        for (let parent = owners.get(orgId).parent; parent; parent = owners.get(parent)?.parent) {
          if (!this.registry.resolveEffectiveOrgRepos(parent, tree).some(repo => repo.repoId === target)) return;
          const ancestor = this.accountKey(parent, slug);
          if (this.accounts.has(ancestor) || this.connections.has(ancestor) && !this.unbound.has(ancestor))
            return { credentialId: this.accounts.get(ancestor), inherited: true };
        }
      }
    }
    if (!this.connections.has(key)) return { credentialId: this.accounts.get(this.accountKey(null, slug)) };
  }
  registryFor(orgId) {
    const registry = this.registry;
    const select = repo => {
      if (!repo || !this.stamp(this.key('repository', repo.repoId))) return repo;
      const account = this.#accountSelection(orgId, repo.slug, repo.repoId);
      return { ...repo, credentialId: account?.credentialId ?? null,
        ...(account?.inherited && { repoAccessRole: 'read-verify' }) };
    };
    return Object.assign(Object.create(registry), {
      getProjectRepository: id => select(registry.getProjectRepository(id)),
      resolveEffectiveOrgRepos: (id, nodes) => {
        if (id !== orgId) throw new Error('无法确认仓库所属部门。');
        return registry.resolveEffectiveOrgRepos(id, nodes).map(select);
      },
    });
  }
  stamp(key) { return this.db.prepare('SELECT stamp FROM workspace_registry_defaults WHERE key=?').get(key)?.stamp; }
  remember(key, stamp) {
    this.db.prepare('INSERT OR REPLACE INTO workspace_registry_defaults VALUES (?,?)').run(key, stamp);
  }
  projects() { return this.runtime.store.setting(PROJECTS_MATTERS_SETTING_ID).value.projects; }
  ownerDefaultSources(project, assets) {
    if (!project?.defaultOrgId || project.defaultOrgId === 'root' || project.mode === 'external') return new Map();
    const ownerRepoSlug = owner => {
      try {
        const current = githubSubscriptionSource(owner);
        if (current?.enabled !== true) return;
        return githubSlug(current.config?.repository);
      } catch { return; }
    };
    const defaultOwner = this.owners.find(o => o.instanceId === project.defaultOrgId);
    let slug = defaultOwner && ownerRepoSlug(defaultOwner);
    if (!slug) {
      const slugs = new Map();
      for (const child of this.owners) {
        if (child.parent !== project.defaultOrgId) continue;
        const candidate = ownerRepoSlug(child);
        if (candidate && !slugs.has(candidate.toLowerCase())) slugs.set(candidate.toLowerCase(), candidate);
      }
      if (slugs.size === 1) [slug] = slugs.values();
    }
    if (!slug) return new Map();
    return new Map([['main', {
      slug, alias: 'main', localCheckoutPath: null, required: false,
      remoteUrl: 'https://github.com/' + slug + '.git',
      defaultBranch: undefined, defaultBranchSource: 'guessed',
      dependencyCachePolicy: assets?.dependencyCache ?? null,
    }]]);
  }
  policies(projectId) {
    const { registry } = this;
    for (const { instanceId: orgId, workerTools = [] } of this.owners) {
      const key = this.key('policy', orgId, projectId);
      const previous = registry.getOrgRepoPolicy(orgId, projectId);
      if (this.stamp(key) !== previous?.updatedAt) continue;
      const repoAccessRole = !workerTools.includes('read') ? 'none' :
        workerTools.some(tool => ['write', 'edit'].includes(tool)) ? 'branch-write' : 'read-verify';
      if (previous?.repoAccessRole === repoAccessRole) continue;
      this.remember(key, registry.setOrgRepoPolicy({ orgId, projectId, repoAccessRole }).updatedAt);
    }
  }
  validateSelection(projectId, assets, registered) {
    const local = (assets?.sources ?? []).filter(s => s.kind === 'git' && !registered.some(repo =>
      repo.alias.toLowerCase() === s.alias.toLowerCase() ||
      githubSlug(s.remoteUrl)?.toLowerCase() === repo.slug.toLowerCase() ||
      s.localPath && s.localPath === repo.localCheckoutPath));
    checkProjectCoordinateBytes([...registered, ...local]);
    if (local.some(s => s.required && !s.remoteUrl && !s.localPath))
      throw new UserError('缺少项目所需的仓库，请填写本机路径或仓库地址。', 400);
  }
  validateAssets(projectId, assets, project) {
    const desired = registeredSources(project, assets);
    const manual = this.registry.listProjectRepositories(projectId).filter(repo => !this.stamp(this.key('repository', repo.repoId)));
    const combined = [...manual, ...[...desired.values()].filter(repo => !manual.some(m =>
      m.alias.toLowerCase() === repo.alias.toLowerCase() || m.slug.toLowerCase() === repo.slug.toLowerCase()))];
    this.validateSelection(projectId, assets, combined);
    return desired;
  }
  syncProject(projectId, assets, project = this.projects().find(item => item.id === projectId), { preserveBeforeSync = true } = {}) {
    const { registry, store } = this;
    const explicit = this.validateAssets(projectId, assets, project);
    const hasLocalGit = (assets?.sources ?? []).some(s => s.kind === 'git');
    if (preserveBeforeSync && !explicit.size && !hasLocalGit && !this.ownersSynced && project?.defaultOrgId && project.defaultOrgId !== 'root') return;
    const existing = registry.listProjectRepositories(projectId);
    const manual = existing.filter(repo => !this.stamp(this.key('repository', repo.repoId)));
    const stamped = existing.filter(repo => Boolean(this.stamp(this.key('repository', repo.repoId))));
    const desired = explicit.size || hasLocalGit ? explicit
      : (!manual.length || stamped.length > 0) ? this.ownerDefaultSources(project, assets) : new Map();
    if (!explicit.size && desired.size) {
      const combined = [...manual, ...[...desired.values()].filter(repo => !manual.some(m =>
        m.alias.toLowerCase() === repo.alias.toLowerCase() || m.slug.toLowerCase() === repo.slug.toLowerCase()))];
      try {
        this.validateSelection(projectId, assets, combined);
      } catch {
        return;
      }
    }
    if (!existing.length && !desired.size) return;
    for (const source of desired.values()) {
      const { slug, alias } = source;
      const prior = existing.find(r => r.alias.toLowerCase() === alias.toLowerCase());
      const repoId = prior?.repoId ?? 'repo-' + this.key(projectId, alias, slug.toLowerCase()).slice(-32);
      if (this.stamp(this.key('repository', repoId)) === 0) continue;
      if (this.owners.length && !this.owners.some(o => this.connections.has(this.accountKey(o.instanceId, slug))) &&
          !this.accountFor(null, slug)) void this.discover(null, slug);
    }
    store.transaction(() => {
      for (const repo of existing) {
        const key = this.key('repository', repo.repoId);
        if (!this.stamp(key)) continue;
        if (desired.get(repo.alias)?.slug.toLowerCase() !== repo.slug.toLowerCase()) this.removeRepo(repo, false);
      }
      const ordered = [...desired.values()].sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
      for (const { required, ...source } of ordered) {
        const current = registry.listProjectRepositories(projectId);
        if (current.some(repo => repo.slug.toLowerCase() === source.slug.toLowerCase() &&
            repo.alias !== source.alias && !this.stamp(this.key('repository', repo.repoId)))) continue;
        const prior = current.find(r => r.alias.toLowerCase() === source.alias.toLowerCase());
        const repoId = prior?.repoId ?? 'repo-' + this.key(projectId, source.alias, source.slug.toLowerCase()).slice(-32);
        const key = this.key('repository', repoId);
        if (this.stamp(key) === 0 || prior && !this.stamp(key)) continue;
        const profiles = new Set(this.owners.map(o => this.accountFor(o.instanceId, source.slug)).filter(Boolean));
        const credentialId = profiles.size === 1 ? [...profiles][0] : null;
        const explicit = source.defaultBranchSource === 'explicit';
        const remote = prior?.defaultBranchSource === 'remote' && prior.slug.toLowerCase() === source.slug.toLowerCase()
          ? prior.defaultBranch : this.branches.get(source.slug.toLowerCase());
        // Only a missing discovery result uses the registry's HEAD marker.
        // User-provided names and real branch names always go through validation.
        const defaultBranch = explicit ? source.defaultBranch :
          normalizeDefaultBranch(remote || checkoutDefaultBranch(source.localCheckoutPath)) ?? 'HEAD';
        const defaultBranchSource = explicit ? 'explicit' : remote ? 'remote' : 'guessed';
        const input = { ...source, projectId, repoId, credentialId,
          defaultBranch, defaultBranchSource, isDefault: current.length ? source.isDefault ?? prior?.isDefault : true };
        if (input.isDefault === undefined) delete input.isDefault;
        if (prior && Object.keys(input).every(k => isDeepStrictEqual(prior[k], input[k]) ||
            k === 'defaultBranch' && input.defaultBranchSource === 'guessed' && prior.defaultBranchSource === 'guessed' &&
            input.defaultBranch?.toUpperCase() === 'HEAD' && prior.defaultBranch === 'main')) continue;
        this.remember(key, registry.upsertProjectRepository(input).updatedAt);
      }
      if (registry.listProjectRepositories(projectId).length) this.policies(projectId);
    });
  }
  removeRepo(repo, manual) {
    if (this.db.prepare("SELECT 1 FROM external_operations WHERE repoId=? AND state IN ('prepared','submitted','unknown','conflict')").get(repo.repoId))
      throw new UserError('这个仓库还有操作未确认，请核对结果后再移除。', 409);
    this.db.prepare('DELETE FROM project_repositories WHERE repoId=?').run(repo.repoId);
    const next = repo.isDefault && this.registry.listProjectRepositories(repo.projectId)[0];
    if (next) this.registry.upsertProjectRepository({ repoId: next.repoId, isDefault: true });
    const key = this.key('repository', repo.repoId);
    if (manual) this.remember(key, 0);
    else this.db.prepare('DELETE FROM workspace_registry_defaults WHERE key=?').run(key);
  }
  saveAccount(orgId, slug, account) {
    const id = 'github-' + this.key(orgId, slug.toLowerCase(), account.accountLogin, account.cliPath).slice(-32);
    const prior = this.registry.getCredentialProfile(id);
    if (!prior || !Object.keys(account).every(k => isDeepStrictEqual(account[k], prior[k])))
      this.registry.upsertCredentialProfile({ ...account, id, label: account.accountLogin, checkedAt: Date.now() });
    this.accounts.set(this.accountKey(orgId, slug), id);
  }
  syncOwners(owners) {
    this.owners = owners;
    this.ownersSynced = true;
    this.accounts.clear();
    this.connections.clear();
    this.unbound.clear();
    for (const owner of owners) {
      try {
        const current = githubSubscriptionSource(owner), config = current?.config;
        const slug = githubSlug(config?.repository);
        if (!slug) continue;
        const key = this.accountKey(owner.instanceId, slug);
        this.connections.set(key, activityHash([key, config.cli || 'gh', config.accessMode]));
        const selected = selectedGithubConnection(owner, current);
        if (selected?.login && selected.repository === config.repository && selected.cli === config.cli) {
          const cli = config.cli || 'gh', managed = dirname(dirname(cli)) === join(owner.stateDir, 'github-connections');
          this.saveAccount(owner.instanceId, slug, { accountLogin: selected.login, cliPath: cli,
            kind: managed ? 'dpapi-token' : 'gh-cli', ...(managed && { credentialRef: config.cli }),
            verifiedPull: true, verifiedPush: config.accessMode !== 'read-only' && selected.accessMode !== 'read-only' });
        } else {
          if (!selected?.login && (!config.cli || config.cli === 'gh')) this.unbound.add(key);
          void this.discover(owner.instanceId, slug, config.cli || 'gh', config.accessMode);
        }
      } catch { /* An unavailable owner cannot establish a new login. */ }
    }
    this.refreshProjects();
  }
  refreshProjects() {
    const projects = new Map(this.projects().map(project => [project.id, project]));
    for (const id of this.store.registeredProjects()) if (!projects.has(id)) projects.set(id, { id });
    for (const project of projects.values()) this.syncProject(project.id, this.store.getProjectAssets(project.id), project);
  }
  async discover(orgId, slug, cliPath = 'gh', accessMode) {
    const accountKey = this.accountKey(orgId, slug);
    const key = activityHash([accountKey, cliPath, accessMode]);
    const cached = this.checks.get(key);
    if (cached && cached.expires > Date.now()) {
      if (cached.id && this.registry.getCredentialProfile(cached.id)) this.accounts.set(accountKey, cached.id);
      return;
    }
    const check = { expires: Date.now() + 60_000 };
    this.checks.set(key, check);
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(10_000)]);
      const profile = { kind: 'gh-cli', cliPath };
      const { accountLogin: login } = await this.api.resolveCredentialToken(profile, { signal });
      const { defaultBranch, ...rights } = await this.verify({ ...profile, accountLogin: login }, slug, signal);
      if (signal.aborted || this.runtime.writeFreezeReason() || this.runtime.closing || this.accounts.has(accountKey)) return;
      if (orgId !== null && this.connections.get(accountKey) !== key) return;
      this.recordDefaultBranch(slug, defaultBranch);
      this.saveAccount(orgId, slug, { ...profile, accountLogin: login, ...rights,
        verifiedPush: rights.verifiedPush && accessMode !== 'read-only' });
      check.id = this.accounts.get(accountKey);
      this.refreshProjects();
      this.runtime.githubSubscriptions?.rememberOwners(this.owners);
    } catch { /* A local checkout remains usable without a connected GitHub account. */ }
  }
  async verify(profile, slug, signal = this.controller.signal) {
    const account = await githubRead(this.api, profile, 'user', signal);
    if (account.login?.toLowerCase() !== profile.accountLogin.toLowerCase()) throw new UserError('请重新连接这个 GitHub 账号。', 409);
    const repo = await githubRead(this.api, profile, 'repos/' + slug, signal);
    if (repo.full_name?.toLowerCase() !== slug.toLowerCase() || !repo.permissions?.pull)
      throw new UserError('这个 GitHub 账号不能读取所选仓库，请检查权限。', 403);
    return { defaultBranch: repo.default_branch, verifiedPull: true,
      verifiedPush: repo.permissions.push === true, verifiedAdmin: repo.permissions.admin === true };
  }
  recordDefaultBranch(slug, branch) {
    if (!branch) return;
    branch = normalizeDefaultBranch(branch);
    // Refresh metadata without changing the policy timestamp checked by
    // paused work. A branch entered by the owner always wins.
    this.db.prepare(`UPDATE project_repositories SET defaultBranch=?,defaultBranchSource='remote'
      WHERE lower(slug)=? AND defaultBranchSource<>'explicit'`).run(branch, slug.toLowerCase());
    this.branches.set(slug.toLowerCase(), branch);
  }
}

// These routes take precedence over the broad /jarvis handler. The registry
// GET supplies one owner-only CSRF token for all three repository operations.
function repositoryHandler(runtime, csrf, action) {
  const { ctx } = runtime;
  return async (req, res) => {
    const send = (status, result) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
      res.end(JSON.stringify(result));
    };
    const { method, headers } = req;
    const check = () => {
      const { host, origin } = headers;
      if (!['127.0.0.1', 'localhost'].some(name => host === name + ':' + ctx.webServer.port) ||
          origin && origin !== 'http://' + host || headers['sec-fetch-site'] === 'cross-site')
        throw new UserError('不允许跨站访问。', 403);
      if (typeof ctx.connection?.requestRejection !== 'function') throw new UserError('暂时无法验证登录状态。', 503);
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) throw new UserError('请重新登录。', rejection);
      const peer = ctx.connection.admit?.(req)?.peer;
      if (!peer || peer !== ctx.connection.browserPeer || peer.principal?.kind !== 'owner')
        throw new UserError('请从当前工作区的浏览器页面管理仓库。', 403);
      if (runtime.closing || runtime.executionHeld || runtime.writeFreezeReason()) throw new UserError('服务还没准备好，请稍后重试。', 503);
      if (method !== 'GET') {
        if (headers['x-jarvis-csrf'] !== csrf) throw new UserError('页面会话已失效，请刷新页面。', 403);
        runtime.checkProjectAssetsWrite();
      }
      return peer.principal;
    };
    try {
      check();
      if (action === 'registry' ? !['GET', 'PUT', 'POST', 'DELETE'].includes(method) : method !== 'POST')
        throw new UserError('不支持这种操作。', 405);
      const workRef = action === 'export' && /^\/jarvis\/api\/works\/([\w-]+)\/offline-source-exports$/.exec(req.url?.split(/[?#]/, 1)[0])?.[1];
      if (action === 'export' && !workRef) throw new UserError('找不到这项任务。', 404);
      const store = runtime.openWorkspaceHub(), service = store.repositories;
      if (method !== 'GET') {
        if (!/^application\/json(?:;|$)/i.test(headers['content-type'])) throw new UserError('请求格式不正确。', 415);
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += Buffer.byteLength(chunk);
          if (size > 100_000) throw new UserError('请求内容过长。', 413);
          chunks.push(Buffer.from(chunk));
        }
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const principal = check();
        if (action === 'export') {
          const result = await runtime.workspaces.read(() => runtime.authorizeOfflineSourceExports(workRef, input));
          check();
          return send(200, result);
        }
        if (action === 'resolve') {
          const { operationId = input.opId, status, note, evidence } = input;
          if (typeof operationId !== 'string' || !operationId.trim() || typeof note !== 'string' || !note.trim())
            throw new UserError('请选择要核对的仓库操作，并说明核对结果。');
          const ledger = runtime.externalOperationLedger;
          const operation = ledger.getOperation(operationId);
          if (!operation) throw new UserError('找不到这次仓库操作。', 404);
          store.checkWorkProfile(operation.workRef);
          if (ledger.isOperationInFlight(operation)) throw new UserError('这次操作仍在进行，请稍后再试。', 409);
          const resolvedBy = principal.id ?? principal.principalId ?? principal.kind;
          const resolved = await runtime.workspaces.read(() =>
            ledger.resolveConflict(operationId, { status, note, resolvedBy, evidence }));
          check();
          return send(200, { ok: true, operationId, state: resolved.state });
        }
        await runtime.workspaces.read(() => changeRegistry(service, method, input, check));
      }
      check();
      const { registry, db } = service;
      const projectRepositories = db.prepare('SELECT repoId FROM project_repositories ORDER BY projectId,alias').all()
        .map(row => registry.getProjectRepository(row.repoId));
      const orgRepoPolicies = db.prepare('SELECT orgId,projectId FROM org_repo_policies ORDER BY orgId,projectId').all()
        .map(row => registry.getOrgRepoPolicy(row.orgId, row.projectId));
      const externalOperations = db.prepare('SELECT operationId,kind,orgId,workRef,repoId,targetRef,state,issuedAt,submittedAt,observedAt ' +
        'FROM external_operations ORDER BY issuedAt DESC').all();
      send(200, { csrf, credentialProfiles: registry.listCredentialProfiles().map(({ credentialRef, ...profile }) => profile),
        projectRepositories, orgRepoPolicies, externalOperations });
    } catch (error) {
      const message = error instanceof UserError ? error.message : '无法保存或读取仓库设置，请核对账号、权限和仓库信息。';
      send(error instanceof UserError ? error.status : 400, { error: runtime.workspaces?.api.redactCredentialSecrets?.(message) ?? message });
    }
  };
}

async function changeRegistry(service, method, input, check) {
  const { registry, store, db } = service;
  const { action, credentialProfile, projectRepository, orgRepoPolicy } = input;
  if (action === 'verify' || action === 'verifyAccess') {
    const repo = registry.getProjectRepository(input.repoId);
    const profile = repo?.credentialId && registry.getCredentialProfile(repo.credentialId);
    if (!profile) throw new UserError('请先为这个仓库选择 GitHub 账号。');
    const { defaultBranch, ...rights } = await service.verify(profile, repo.slug);
    check();
    if (registry.getProjectRepository(repo.repoId)?.updatedAt !== repo.updatedAt ||
        registry.getCredentialProfile(profile.id)?.updatedAt !== profile.updatedAt)
      throw new UserError('仓库或账号已更改，请重新验证。', 409);
    service.recordDefaultBranch(repo.slug, defaultBranch);
    registry.upsertCredentialProfile({ ...profile, ...rights, checkedAt: Date.now() });
    return;
  }
  if ([credentialProfile, projectRepository, orgRepoPolicy].filter(Boolean).length !== 1)
    throw new UserError('请每次只修改一个账号、仓库或部门权限。');
  store.transaction(() => {
    if (credentialProfile) {
      const { id, cliPath, host } = credentialProfile;
      if (method === 'DELETE') {
        if (!db.prepare('DELETE FROM credential_profiles WHERE id=?').run(id).changes) throw new UserError('找不到这个账号。', 404);
        return;
      }
      if (host && host !== 'github.com' || cliPath && cliPath !== 'gh' && !service.owners.some(owner =>
        githubSubscriptionSource(owner)?.config?.cli === cliPath)) throw new UserError('请先在组织设置中连接 GitHub。');
      registry.upsertCredentialProfile({ ...credentialProfile, verifiedPull: false, verifiedPush: false,
        verifiedAdmin: false, checkedAt: null });
    } else if (projectRepository) {
      const { repoId, localCheckoutPath, bareHubPath, ...settings } = projectRepository;
      if (method === 'DELETE') {
        const repo = registry.getProjectRepository(repoId);
        if (!repo) throw new UserError('找不到这个仓库。', 404);
        service.removeRepo(repo, true);
        return;
      }
      if (bareHubPath || localCheckoutPath && !isAbsolute(localCheckoutPath))
        throw new UserError('请填写本机仓库的完整路径。');
      if (settings.defaultBranch != null) settings.defaultBranch = normalizeDefaultBranch(settings.defaultBranch);
      const saved = registry.upsertProjectRepository({ ...settings, repoId, ...(localCheckoutPath !== undefined && { localCheckoutPath }) });
      service.validateSelection(saved.projectId, store.getProjectAssets(saved.projectId), registry.listProjectRepositories(saved.projectId));
      service.remember(service.key('repository', saved.repoId), 0);
      service.policies(saved.projectId);
    } else {
      const { orgId, projectId } = orgRepoPolicy;
      if (method === 'DELETE') db.prepare('DELETE FROM org_repo_policies WHERE orgId=? AND projectId=?').run(orgId, projectId);
      else registry.setOrgRepoPolicy(orgRepoPolicy);
      service.remember(service.key('policy', orgId, projectId), 0);
    }
  });
}

// Observe the committed source of a running owner. A project permission alone
// never enables notifications, and the Worker cannot nominate an executable.
function selectedGithubConnection({ stateDir }, { config, revision }) {
  const path = join(stateDir, 'github-connection.json');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  const record = JSON.parse(readFileSync(path, 'utf8'));
  const committed = record?.status === 'saving' && revision > record.revision &&
    record.repository === config.repository && record.cli === config.cli &&
    (config.accessMode ?? 'write') === (record.accessMode ?? 'write');
  return record?.status === 'connected' || committed ? record : record?.selected;
}

function githubSubscriptionSource({ instanceId, stateDir }) {
  const file = join(stateDir, 'orchestrator.sqlite');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || relative(file, realpathSync.native(file))) return;
  const marker = JSON.parse(readFileSync(join(stateDir, 'process-instance.json'), 'utf8'));
  if (marker.instanceId !== instanceId) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const row = db.prepare(`SELECT s.value -> '$.settings.sources.github' AS source,
      s.value ->> '$.savedAt' AS savedAt, CAST(r.value AS INTEGER) AS revision FROM kv r JOIN kv s ON s.key='settings-version:' || r.value
      WHERE r.key='settings-revision' AND s.value ->> '$.revision'=CAST(r.value AS INTEGER)`).get();
    if (row?.source) return { ...JSON.parse(row.source), savedAt: row.savedAt, revision: row.revision };
  } finally { db.close(); }
}

async function githubRead(api, profile, path, signal, ...args) {
  const output = await api.runHostGhCommand(profile, ['api', path, '--hostname', 'github.com', '--method', 'GET', ...args],
    { signal, timeoutMs: 60000, maxBuffer: 16 * 1024 * 1024 });
  if (output.code) throw new UserError('GitHub 读取失败，请核对这个账号的仓库权限。', 403);
  return JSON.parse(output.stdout ?? output);
}

async function readGithubNotifications({ accountLogin, repoSlug, profile, since, signal, api }) {
  const get = (path, ...args) => githubRead(api, profile, path, signal, ...args);
  const checkAccount = async () => {
    if ((await get('user')).login?.toLowerCase() !== accountLogin) throw new Error('GitHub 登录账号已更改，请重新连接。');
  };
  await checkAccount();
  const pages = await get('repos/' + repoSlug + '/notifications?all=true&per_page=100&since=' +
    encodeURIComponent(new Date(since).toISOString()), '--paginate', '--slurp');
  await checkAccount();
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error('GitHub 通知不完整，请稍后重试。');
  return pages.flat();
}

// One host timer and one authenticated read per account/repository. GitHub
// updates notification rows in place. Keep an ordered, append-only local feed
// so an offline recipient can resume even when a remote row has changed.
class GithubSubscriptions {
  groups = new Map();
  constructor(runtime, store, registry, api) {
    this.runtime = runtime;
    this.api = api;
    this.store = store;
    this.registry = registry;
    this.collector = new api.GithubCollector({ store: new api.GithubCollectorStore(store.db),
      pollUpstream: input => this.read(input) });
  }
  current(owner, repoId) {
    const { instanceId, orgTree, isCurrent } = owner;
    if (this.runtime.closing || this.runtime.executionHeld || this.runtime.writeFreezeReason() ||
        this.runtime.isDraining?.() || !isCurrent()) return;
    if (!this.store.db.prepare('SELECT 1 FROM org_repo_policies LIMIT 1').get()) return;
    let source, selected;
    try {
      source = githubSubscriptionSource(owner);
      if (source?.enabled !== true || !source.config?.repository || !source.config.cli) return;
      selected = selectedGithubConnection(owner, source);
    } catch { return; }
    const slug = source.config.repository.toLowerCase();
    // Credentials inherited for fetching a checkout cannot subscribe this
    // organization to another account's notifications. Recheck the saved
    // selection on delivery as well as when joining a shared poll.
    if (typeof selected?.login !== 'string' || !selected.login || selected.repository !== source.config.repository ||
        selected.cli !== source.config.cli) return;
    const login = selected.login.toLowerCase(), live = owner.notificationIdentity?.();
    if (live && (live.accountLogin !== login || live.repoSlug !== slug)) return;
    const service = this.store.repositories;
    const own = service.accounts.get(service.accountKey(instanceId, slug));
    const profile = own && this.registry.getCredentialProfile(own);
    if (!profile?.verifiedPull || profile.accountLogin.toLowerCase() !== login || profile.cliPath !== selected.cli) return;
    const tree = typeof orgTree === 'function' ? orgTree() : orgTree;
    const repo = this.registry.resolveEffectiveOrgRepos(instanceId, tree)
      .find(item => item.slug.toLowerCase() === slug && (!repoId || item.repoId === repoId));
    if (repo) return { repo, profile, source };
  }
  // A stopped organization has no IPC endpoint. Save only its subscription
  // so the feed can queue its events when another organization polls.
  rememberOwners(owners) {
    const orgTree = owners.map(({ instanceId: id, parent }) => ({ id, parent }));
    for (const owner of owners) {
      try {
        const match = this.current({ ...owner, orgTree, isCurrent: () => true });
        if (!match) continue;
        const { repo, profile, source } = match;
        this.store.db.prepare(`INSERT OR IGNORE INTO github_notification_subscribers
          (subscriberOrgId,streamKind,accountLogin,repoSlug,since) VALUES (?,?,?,?,?)`)
          .run(this.store.projectKey(owner.instanceId), 'notifications', profile.accountLogin.toLowerCase(),
            repo.slug.toLowerCase(), Date.parse(source.savedAt) || Date.now());
      } catch {
        this.runtime.ctx.logger?.warn?.('暂时无法核对部门的 GitHub 通知设置，将在下次启动时重试。');
      }
    }
  }
  subscribe(owner) {
    if (this.closed || typeof owner.deliverGithubNotification !== 'function') return;
    this.collector.resetTransientRetries(this.store.projectKey(owner.instanceId));
    let membership, stopped = false;
    const stop = async () => {
      stopped = true;
      await membership?.leave();
    };
    // Re-check on the child's normal polling cadence. A late account probe
    // or a changed registry entry can switch ownership without a restart.
    stop.isManaged = () => {
      if (stopped || this.closed || !owner.isCurrent()) return false;
      if (membership?.permitted()) return true;
      if (membership) {
        void membership.leave().catch(() => {});
        membership = undefined;
      }
      const match = this.current(owner);
      if (!match) return false;
      membership = this.join(owner, match);
      return true;
    };
    stop.isManaged();
    return stop;
  }
  join(owner, match) {
    const { repo, profile, source } = match;
    const scope = { accountLogin: profile.accountLogin.toLowerCase(), repoSlug: repo.slug.toLowerCase() };
    const key = JSON.stringify(scope);
    const group = this.groups.get(key) ?? { scope, members: new Set(), controller: new AbortController() };
    const permitted = () => {
      const live = this.current(owner, repo.repoId);
      return live?.repo.updatedAt === repo.updatedAt && live.profile.updatedAt === profile.updatedAt &&
        live.profile.id === profile.id && live.profile.accountLogin.toLowerCase() === scope.accountLogin &&
        live.repo.slug.toLowerCase() === scope.repoSlug;
    };
    const subscriberOrgId = this.store.projectKey(owner.instanceId), streamKind = 'notifications';
    const subscription = { ...scope, subscriberOrgId, streamKind };
    const { db } = this.store;
    // Membership survives a process stop. A later settings save must not
    // move the subscription start past still-undelivered events.
    const prior = this.collector.store.getCursor(subscription);
    const previous = prior && db.prepare(`SELECT min(e.updatedAt) AS oldest FROM github_org_notifications n
      JOIN github_notification_events e USING(seq) WHERE n.subscriberOrgId=? AND n.streamKind=?
      AND e.accountLogin=? AND e.repoSlug=? AND n.deliveredAt IS NULL`)
      .get(subscriberOrgId, streamKind, scope.accountLogin, scope.repoSlug).oldest;
    const since = Math.min(Date.parse(source.savedAt) || Date.now(), previous ?? Infinity);
    db.prepare(`INSERT INTO github_notification_subscribers(subscriberOrgId,streamKind,accountLogin,repoSlug,since)
      VALUES (?,?,?,?,?) ON CONFLICT(subscriberOrgId,streamKind,accountLogin,repoSlug)
      DO UPDATE SET since=min(since,excluded.since)`)
      .run(subscriberOrgId, streamKind, scope.accountLogin, scope.repoSlug, since);
    const member = { permitted, profile, subscriberOrgId, since: db.prepare(`SELECT since FROM github_notification_subscribers
      WHERE subscriberOrgId=? AND streamKind=? AND accountLogin=? AND repoSlug=?`)
      .get(subscriberOrgId, streamKind, scope.accountLogin, scope.repoSlug).since,
      interval: 1000 * Math.max(60, Number(source.config.pollSeconds) || 60) };
    const deliver = async ({ cursor, event, signal }) => {
      if (!group.members.has(member) || !permitted()) return false;
      if (event.updatedAt < member.since) return true;
      const interrupted = Promise.withResolvers();
      member.interrupt = () => interrupted.resolve(false);
      let delivered;
      try {
        delivered = await Promise.race([interrupted.promise,
          owner.deliverGithubNotification({ ...scope, ...event, since: member.since })]);
      } finally { member.interrupt = undefined; }
      if (signal?.aborted || !group.members.has(member) || !permitted()) return false;
      // The collector owns delivery state and cursor advancement in the
      // same fenced transaction. Never acknowledge an IPC failure here.
      if (delivered === true || delivered?.ok === true) return true;
      return delivered?.permanent === true ? { statusCode: 410 } : false;
    };
    const unsubscribe = this.collector.subscribe({ ...subscription, deliver });
    member.unsubscribe = () => {
      member.interrupt?.();
      unsubscribe();
    };
    group.members.add(member);
    this.groups.set(key, group);
    group.replay = true;
    if (!group.pending) this.schedule(group, 0);
    const leave = async () => {
      member.unsubscribe();
      group.members.delete(member);
      if (group.members.size || this.groups.get(key) !== group) return;
      clearTimeout(group.timer);
      group.controller.abort();
      this.groups.delete(key);
      await group.pending?.catch(() => {});
    };
    return { leave, permitted };
  }
  schedule(group, delay) {
    clearTimeout(group.timer);
    group.timer = setTimeout(async () => {
      group.timer = undefined;
      let retryAfter = 0;
      try {
        group.pending = this.collector.poll(group.scope);
        const result = await group.pending;
        if (result.busy) retryAfter = 5000;
        if (result.unacknowledged) this.runtime.ctx.logger?.warn?.('部分部门尚未收到 GitHub 通知，将在下次读取时重试。');
      } catch {
        retryAfter = 5000;
        if (!this.closed && group.members.size) this.runtime.ctx.logger?.warn?.('暂时无法读取 GitHub 通知，将在下次读取时重试。');
      } finally {
        group.pending = undefined;
        if (!this.closed && group.members.size) {
          const interval = Math.min(...[...group.members].map(item => item.interval));
          const wait = group.replay ? 0 : group.localOnly ? Math.max(0, (group.lastPoll ?? 0) + interval - Date.now()) : interval;
          this.schedule(group, Math.max(wait, retryAfter));
        }
      }
    }, delay).unref();
  }
  async read({ accountLogin, repoSlug, signal: leaseSignal }) {
    const group = this.groups.get(JSON.stringify({ accountLogin, repoSlug }));
    const active = [...group?.members ?? []].filter(member => member.permitted());
    if (!active.length) return [];
    const signal = AbortSignal.any([leaseSignal, group.controller.signal]);
    const { db } = this.store;
    const inbox = [{ streamKind: 'notifications', native: true }];
    const batch = () => {
      // Enqueue for offline subscribers too. The collector pages each
      // recipient's durable inbox with listDueNotifications under its lease.
      // A recipient's retry cursor never determines another's scan range.
      db.prepare(`INSERT OR IGNORE INTO github_org_notifications(subscriberOrgId,streamKind,seq,receivedAt)
        SELECT s.subscriberOrgId,s.streamKind,e.seq,? FROM github_notification_subscribers s
        JOIN github_notification_events e USING(accountLogin,repoSlug)
        WHERE s.accountLogin=? AND s.repoSlug=? AND e.updatedAt>=s.since AND e.seq>coalesce((
          SELECT n.seq FROM github_org_notifications n JOIN github_notification_events prior USING(seq)
          WHERE n.subscriberOrgId=s.subscriberOrgId AND n.streamKind=s.streamKind
            AND prior.accountLogin=s.accountLogin AND prior.repoSlug=s.repoSlug ORDER BY n.seq DESC LIMIT 1),0)`)
        .run(Date.now(), accountLogin, repoSlug);
      return inbox;
    };
    const replay = group.replay;
    group.replay = false;
    group.localOnly = false;
    signal.throwIfAborted();
    if (replay) {
      // Do not make a recovering child's pending deliveries depend on the
      // availability of the upstream notification feed.
      this.store.transaction(batch);
      const pending = db.prepare(`SELECT 1 FROM github_org_notifications n JOIN github_notification_events e USING(seq)
        WHERE n.subscriberOrgId=? AND n.streamKind='notifications' AND e.accountLogin=? AND e.repoSlug=?
          AND n.status='pending' AND (n.nextRetryAt IS NULL OR n.nextRetryAt<=?) LIMIT 1`);
      if (active.some(member => pending.get(member.subscriberOrgId, accountLogin, repoSlug, Date.now())) ||
          Date.now() - (group.lastPoll ?? 0) < 60_000) {
        group.localOnly = true;
        return inbox;
      }
    }
    const last = db.prepare('SELECT max(updatedAt) AS stamp FROM github_notification_events WHERE accountLogin=? AND repoSlug=?')
      .get(accountLogin, repoSlug).stamp;
    const since = last === null ? Math.min(...active.map(item => item.since)) : last - 5000;
    const read = this.runtime.config.workspaceHub?.pollGithubNotifications ?? readGithubNotifications;
    group.lastPoll = Date.now();
    let rows;
    try { rows = await read({ accountLogin, repoSlug, profile: active[0].profile, since, signal, api: this.api }); }
    catch {
      signal.throwIfAborted();
      this.runtime.ctx.logger?.warn?.('暂时无法读取 GitHub 新通知，先重试本机已保存的通知。');
      return inbox;
    }
    signal.throwIfAborted();
    if (!group.members.has(active[0]) || !active[0].permitted()) return [];
    return this.store.transaction(() => {
      const save = db.prepare(`INSERT INTO github_notification_events
        (accountLogin,repoSlug,notificationId,updatedAt,subjectType,subjectNumber) VALUES (?,?,?,?,?,?)
        ON CONFLICT(accountLogin,repoSlug,notificationId,updatedAt) DO NOTHING`);
      for (const row of rows.toReversed()) {
        const stamp = Date.parse(row.updated_at), type = row.subject?.type;
        if (row.repository?.full_name?.toLowerCase() !== repoSlug || !Number.isFinite(stamp) ||
            !/^[0-9]+$/.test(row.id) || !/^[a-z]+$/i.test(type ?? '')) throw new Error('GitHub 通知与仓库不符，请重新读取。');
        const number = /\/(?:issues|pulls)\/(\d+)$/.exec(row.subject.url ?? '')?.[1];
        save.run(accountLogin, repoSlug, String(row.id), stamp, type, number ? Number(number) : null);
      }
      return batch();
    });
  }
  async close() {
    this.closed = true;
    const pending = [];
    for (const group of this.groups.values()) {
      clearTimeout(group.timer);
      group.controller.abort();
      for (const member of group.members) member.unsubscribe();
      pending.push(group.pending);
    }
    this.groups.clear();
    this.collector.close();
    await Promise.allSettled(pending);
  }
}

// The shared store owns revisions, leases and cleanup. Keep the host's extra
// records in the same database so a restart never needs client-supplied paths,
// Git commits, backup plans or a second copy of the project settings.
function openTaskStore(api, options, profilePrefix) {
  const { SharedTaskStore, prepareFolderOverlay } = api;
  const qualifiedProject = /^profile-[0-9a-f]{32}\./;
  let reservingWorkRef;
  class HostTaskStore extends SharedTaskStore {
    // Keep the API's project IDs stable. Only the shared database and the
    // repository/slot paths use the profile-qualified, filesystem-safe key.
    projectKey(id) {
      if (typeof id !== 'string' || !id) throw new UserError('请指定有效的项目编号。');
      return id.startsWith(profilePrefix) ? id : profilePrefix + id;
    }
    projectId(key) { return key?.startsWith(profilePrefix) ? key.slice(profilePrefix.length) : key; }
    saveProjectAssets(assets) {
      assets = normalizeAssetBranches(assets);
      const fromRepository = assets.repositoryUrl || Array.isArray(assets.repositories);
      this.repositories?.validateAssets(this.projectId(assets.projectKey), assets);
      const result = super.saveProjectAssets({ ...(fromRepository && { sources: [] }), ...assets,
        projectKey: this.projectKey(assets.projectKey) });
      this.repositories?.syncProject(this.projectId(result.projectKey), result);
      return result;
    }
    getProjectAssets(key) {
      const assets = super.getProjectAssets(this.projectKey(key));
      // Older settings may contain a full ref. A short-name comparison on
      // reopen avoids updating the timestamp of an unchanged project.
      return assets && { ...normalizeAssetBranches(assets), projectKey: this.projectId(assets.projectKey) };
    }
    deleteProjectAssets(key) {
      this.db.prepare('DELETE FROM project_assets WHERE projectKey=?').run(this.projectKey(key));
      this.repositories?.syncProject(this.projectId(key), null, undefined, { preserveBeforeSync: false });
    }
    registeredProjects() {
      return this.db.prepare('SELECT projectKey FROM project_assets WHERE projectKey GLOB ?')
        .all(profilePrefix + '*').map(row => this.projectId(row.projectKey));
    }
    checkWorkProfile(workRef, claim = false) {
      workRef = workRef.normalize('NFC').toUpperCase();
      if (claim) this.db.prepare('INSERT OR IGNORE INTO workspace_owners VALUES (?,?)').run(workRef, profilePrefix);
      const row = this.db.prepare('SELECT profile FROM workspace_owners WHERE workRef=?').get(workRef);
      if ((claim || row) && row?.profile !== profilePrefix) throw new UserError('当前工作区没有这个任务。', 404);
    }
    getRevision(workRef, revName) {
      this.checkWorkProfile(workRef);
      return super.getRevision(workRef, revName);
    }
    listRevisions(workRef) {
      this.checkWorkProfile(workRef);
      return super.listRevisions(workRef);
    }
    qualifyScope(scope) {
      const id = scope.projectKey ?? scope.projectId;
      return id ? { ...scope, projectKey: this.projectKey(id) } : scope;
    }
    setWorkScopes(workRef, scopes) {
      this.checkWorkProfile(workRef, true);
      return super.setWorkScopes(workRef, scopes.map(scope => this.qualifyScope(scope)));
    }
    addWorkScope(workRef, scope) {
      this.checkWorkProfile(workRef, true);
      return super.addWorkScope(workRef, this.qualifyScope(scope));
    }
    getWorkAssets(workRef) {
      this.checkWorkProfile(workRef);
      const work = super.getWorkAssets(workRef);
      for (const scope of work.scopes) if (scope.projectKey) scope.projectKey = this.projectId(scope.projectKey);
      return work;
    }
    async preflight(scopes, options) {
      const result = await super.preflight(scopes.map(scope => this.qualifyScope(scope)), options);
      for (const item of result.sources) if (item.projectKey) item.projectKey = this.projectId(item.projectKey);
      return result;
    }
    getActiveBlockingWork() {
      if (this.db.isTransaction) return super.getActiveBlockingWork();
      let work;
      try { work = super.getActiveBlockingWork(); }
      catch (error) {
        // A rejected archive rolls back the engine's cleanup. Read the
        // retained rows without running that cleanup again on this request.
        if (error.code !== 'ERR_SQLITE_ERROR') throw error;
        work = this.transaction(() => super.getActiveBlockingWork());
        const expired = this.db.prepare(`SELECT 1 FROM hub_operations h JOIN process_owners p USING(pid)
          WHERE h.kind IN ('land','writeback','undo') AND p.ownerStartedAt > h.startedAt LIMIT 1`).get();
        if (!expired && !work.some(row => !row.ownerAlive && ['land', 'writeback', 'undo'].includes(row.kind))) throw error;
      }
      work = flushPendingArchives(this, work);
      recoverWorkspaceOperations(this, api);
      return work;
    }
    reserveSlot(input) {
      if (qualifiedProject.test(input.projectKey) && !input.projectKey.startsWith(profilePrefix))
        throw new UserError('当前工作区没有这个项目。', 404);
      this.checkWorkProfile(input.workRef);
      reservingWorkRef = input.workRef;
      try { return super.reserveSlot(input); }
      finally { reservingWorkRef = undefined; }
    }
    transaction(action) {
      // reserveSlot is synchronous. Of its short transactions, only the one
      // granting a lease returns both IDs. Commit both owners there, never
      // during discovery or while the engine is checking files with Git.
      if (!reservingWorkRef) return super.transaction(action);
      return super.transaction(db => {
        const lease = action(db);
        if (lease?.leaseId && lease.slotId) {
          this.checkWorkProfile(reservingWorkRef, true);
          requireWorkspaceChange(db.prepare('INSERT INTO workspace_slot_owners (slotId,profile) VALUES (?,?) ' +
            'ON CONFLICT(slotId) DO UPDATE SET profile=excluded.profile').run(lease.slotId, profilePrefix));
        }
        return lease;
      });
    }
    listRecoverySlots() {
      const bySlot = this.db.prepare('SELECT profile FROM workspace_slot_owners WHERE slotId=?');
      const byWork = this.db.prepare('SELECT profile FROM workspace_owners WHERE workRef=?');
      return (super.listRecoverySlots?.() ?? []).filter(({ slotId, projectKey, workRef }) => {
        const slotOwner = bySlot.get(slotId);
        const workOwner = workRef && byWork.get(workRef.normalize('NFC').toUpperCase());
        if (slotOwner && slotOwner.profile !== profilePrefix || workOwner && workOwner.profile !== profilePrefix) return false;
        // A qualified key identifies a profile even for a discovered directory.
        // Shared source keys alone never prove ownership.
        return qualifiedProject.test(projectKey) ? projectKey.startsWith(profilePrefix) : Boolean(slotOwner || workOwner);
      });
    }
    acknowledgeRecoveredSlotById(slotId) {
      if (!super.acknowledgeRecoveredSlotById || !super.listRecoverySlots)
        throw new UserError('暂时无法确认工作目录的状态，请稍后再试。', 503);
      if (!this.listRecoverySlots().some(row => row.slotId === slotId))
        throw new UserError('找不到需要恢复的工作目录，请刷新列表。', 404);
      return super.acknowledgeRecoveredSlotById(slotId);
    }
    inspectLegacyWorkspaces(dir, options) {
      const report = super.inspectLegacyWorkspaces(dir, options);
      const approved = options?.bindings?.[approvedMoves];
      if (!approved) return report;
      // The store rechecks ancestors and containsGitRepository() before a
      // move. Only accept a confirmed clear scan of the approved directory.
      const entries = report.entries.filter(entry => {
        const before = approved.get(entry.path);
        return before && before.workRef === entry.workRef && before.bytes === entry.bytes &&
          before.identity === directoryIdentity(entry.path) && entry.gitProtected === false;
      });
      return { ...report, entries, totalBytes: entries.reduce((sum, item) => sum + item.bytes, 0) };
    }

    async publishRevision(input) {
      const { workRef, kind } = input;
      this.checkWorkProfile(workRef, true);
      if (input.projectKey) input = { ...input, projectKey: this.projectId(input.projectKey) };
      if (kind === 'git-tree' && input.projectKey && (!input.repoKey || input.repoKey === input.projectKey))
        input = { ...input, repoKey: this.projectKey(input.projectKey) };
      const sources = workSources(this, workRef, input.repoKey ?? input.projectKey);
      let binding;
      if (kind === 'directory') {
        const task = join(this.dataRoot, 'tasks', workRef);
        const path = resolve(input.snapshotDir ?? input.sourcePath);
        const [alias, version, ...rest] = relative(join(task, 'overlay'), path).split(sep);
        if (alias && alias !== '..' && version && !rest.length && !isAbsolute(alias)) {
          const manifest = folderManifest(task, alias);
          const source = selectSource(sources.filter(item => (!input.projectKey || item.projectKey === input.projectKey) &&
            item.localPath && existsSync(item.localPath) && realpathSync(item.localPath) === manifest.originalDir), 'folder', alias);
          if (realpathSync(path) !== path)
            throw new UserError('改动目录与任务来源不一致，已停止发布。', 409);
          // Check the original overlay identity before granting permission
          // to treat missing files in a small snapshot as deletions.
          await prepareFolderOverlay({ originalDir: source.localPath, taskDir: task, alias, revName: version, mode: manifest.mode });
          binding = { source, digest: manifest.manifestDigest, tombstones: structuredClone(input.tombstones ?? []) };
        }
      } else if (kind === 'git-tree') {
        const git = sources.filter(s => s.kind === 'git' && s.repoKey === (input.repoKey ?? input.projectKey));
        if (git.length === 1) {
          const { mountId, repoId } = input.sourceBinding ?? {};
          binding = { source: git[0], sourceKey: git[0].repoKey, ...(mountId && { mountId, repoId }) };
        }
      }
      if (binding?.source.localPath) {
        const path = realpathSync(binding.source.localPath);
        binding.destination = { path, identity: directoryIdentity(path) };
        binding.registered = !!(binding.source.projectKey && this.getProjectAssets(binding.source.projectKey));
      }
      const alias = binding?.source.alias ?? input.alias;
      const projectId = binding?.source.projectKey ?? input.projectKey;
      return super.publishRevision({ ...input, sourceBinding: binding ??
        (alias || projectId ? { source: { alias, projectKey: projectId, kind } } : null) });
    }
  }
  const store = new HostTaskStore(options);
  try {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_owners (
        workRef TEXT PRIMARY KEY, profile TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_slot_owners (
        slotId TEXT PRIMARY KEY REFERENCES slot_leases(slotId) ON DELETE CASCADE, profile TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_sources (
        workRef TEXT NOT NULL, revName TEXT NOT NULL, binding TEXT NOT NULL,
        PRIMARY KEY(workRef,revName), FOREIGN KEY(workRef,revName) REFERENCES revisions(workRef,revName)
      );
      CREATE TABLE IF NOT EXISTS workspace_changes (
        id TEXT PRIMARY KEY, workRef TEXT NOT NULL, kind TEXT NOT NULL, receipt TEXT NOT NULL, undoneAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS workspace_history ON workspace_changes(workRef);
      CREATE TABLE IF NOT EXISTS workspace_operations (id TEXT PRIMARY KEY, expected TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS github_notification_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, accountLogin TEXT NOT NULL, repoSlug TEXT NOT NULL,
        notificationId TEXT NOT NULL, updatedAt INTEGER NOT NULL, subjectType TEXT NOT NULL, subjectNumber INTEGER,
        UNIQUE(accountLogin,repoSlug,notificationId,updatedAt)
      );
      CREATE TABLE IF NOT EXISTS github_org_notifications (
        subscriberOrgId TEXT NOT NULL, streamKind TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES github_notification_events(seq),
        receivedAt INTEGER NOT NULL, deliveredAt INTEGER, PRIMARY KEY(subscriberOrgId,streamKind,seq)
      );
      CREATE TABLE IF NOT EXISTS github_notification_subscribers (
        subscriberOrgId TEXT NOT NULL, streamKind TEXT NOT NULL, accountLogin TEXT NOT NULL, repoSlug TEXT NOT NULL,
        since INTEGER NOT NULL, PRIMARY KEY(subscriberOrgId,streamKind,accountLogin,repoSlug)
      );
      CREATE TABLE IF NOT EXISTS workspace_order_attestations (
        id TEXT PRIMARY KEY, binding TEXT NOT NULL, proof TEXT NOT NULL
      );
      -- The engine uses INSERT OR IGNORE before deleting an expired writer.
      -- Never discard another process's plan if that insert was skipped.
      CREATE TEMP TRIGGER keep_unarchived_write BEFORE DELETE ON main.hub_operations
        WHEN OLD.kind IN ('land','writeback','undo')
          AND (OLD.pid <> ${process.pid} OR OLD.startedAt < (SELECT ownerStartedAt FROM process_owners WHERE pid=OLD.pid))
          AND NOT EXISTS(SELECT 1 FROM interrupted_operations WHERE id=OLD.id)
        BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER IF NOT EXISTS workspace_operation_finished AFTER DELETE ON hub_operations
        WHEN NOT EXISTS(SELECT 1 FROM interrupted_operations WHERE id=OLD.id)
        BEGIN DELETE FROM workspace_operations WHERE id=OLD.id; END;
      CREATE TABLE IF NOT EXISTS workspace_recovery (
        id TEXT PRIMARY KEY, workRef TEXT NOT NULL, kind TEXT NOT NULL, inspectedAt INTEGER NOT NULL,
        outcome TEXT NOT NULL, expected TEXT
      );
    `);
    if (!store.db.prepare('PRAGMA table_info(github_org_notifications)').all().some(row => row.name === 'deliveredAt'))
      store.db.exec('ALTER TABLE github_org_notifications ADD COLUMN deliveredAt INTEGER');
    store.getActiveBlockingWork();
    return store;
  } catch (error) { store.close(); throw error; }
}

// Resolve the same repository keys as SharedTaskStore.preflight. A pinned
// source wins over subsequent edits to a project's addresses or aliases.
function workSources(store, workRef, repoKey) {
  const { scopes } = store.getWorkAssets(workRef);
  if (!scopes.length && repoKey) scopes.push({ projectKey: store.projectId(repoKey) });
  const found = new Map();
  for (const scope of scopes) {
    const projectKey = scope.projectKey ?? scope.projectId;
    let sources = scope.sources ?? (scope.source ? [scope.source] : scope.kind ? [scope] :
      projectKey && store.getProjectAssets(projectKey)?.sources || []);
    const registered = projectKey && store.repoRegistry?.listProjectRepositories(projectKey);
    if (registered?.length) {
      const matched = new Set();
      const entries = registered.map(repo => {
        const prior = sources.find(s => s.kind === 'git' && (s.alias === repo.alias ||
          githubSlug(s.remoteUrl)?.toLowerCase() === repo.slug.toLowerCase() ||
          s.localPath && s.localPath === repo.localCheckoutPath));
        if (prior) matched.add(prior);
        return { ...prior, kind: 'git', alias: repo.alias, repoKey: repo.repoId,
          localPath: repo.localCheckoutPath ?? prior?.localPath, remoteUrl: repo.remoteUrl };
      });
      sources = [...sources.filter(s => !matched.has(s)), ...entries];
    }
    const multiRepo = sources.filter(source => source.kind === 'git').length > 1;
    for (const source of sources) {
      if (scope.alias && scope.alias !== source.alias) continue;
      const { alias, kind, localPath, remoteUrl, writePolicy } = source;
      const qualified = projectKey && store.projectKey(projectKey);
      const key = kind === 'git' ? source.repoKey ?? scope.repoKey ?? (projectKey && !multiRepo ? qualified :
        'source-' + activityHash([qualified, alias, remoteUrl ?? localPath]).slice(0, 24)) : undefined;
      const item = { projectKey, alias, kind, localPath, writePolicy, repoKey: key };
      found.set(JSON.stringify(item), item);
    }
  }
  return [...found.values()];
}

function selectSource(sources, kind, alias, repoKey) {
  const matches = sources.filter(s => s.kind === kind && (!alias || s.alias === alias) && (!repoKey || s.repoKey === repoKey));
  if (matches.length !== 1 || !matches[0].localPath || !isAbsolute(matches[0].localPath))
    throw new UserError('无法确定这个版本对应的本机目录，请核对任务来源和别名。', 409);
  return matches[0];
}

function folderManifest(task, alias) {
  const file = join(task, 'snapshots', 'folders', alias, 'r0.json');
  if (!existsSync(file) || realpathSync(file) !== file)
    throw new UserError('找不到这个目录的原始文件清单，无法安全写回。', 409);
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  if (manifest.snapshotDir && manifest.snapshotDir !== join(dirname(file), 'r0'))
    throw new UserError('原始快照的位置已改变，请核对后重试。', 409);
  return manifest;
}

// The store's published directory is immutable and read-only. Recreate the
// selected revision in a separately bound working copy, never from the current
// editable overlay (which may already contain the next revision).
async function restorePublishedFiles(revision, prepared) {
  const manifest = [], modes = new Map(prepared.baseManifest.entries.map(item => [item.relPath, item.mode]));
  const { overlayDir } = prepared;
  for (const entry of readdirSync(overlayDir)) rmSync(join(overlayDir, entry), { recursive: true });
  async function visit(rel) {
    const path = join(revision.snapshotDir, rel);
    const destination = join(overlayDir, rel);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      if (rel) {
        mkdirSync(destination);
        manifest.push([rel, 'directory']);
      }
      for (const name of readdirSync(path).sort()) await visit(rel ? rel + '/' + name : name);
    } else if (stat.isFile()) {
      copyFileSync(path, destination);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(destination)) hash.update(chunk);
      manifest.push([rel, 'file', hash.digest('hex'), stat.mode & 0o111]);
      chmodSync(destination, ((modes.get(rel.normalize('NFC')) ?? 0o644) & 0o666) | (stat.mode & 0o111));
    } else throw new UserError('已保存的版本中有链接或特殊文件，无法写回。', 409);
  }
  await visit('');
  if (activityHash(manifest) !== revision.manifestDigest)
    throw new UserError('已保存的版本内容有变化，未修改原目录。', 409);
}

// Older releases kept the binding in a separate table. New publications
// include it in the immutable revisions row, in the store's own transaction.
function revisionBinding(store, workRef, revName) {
  const row = store.db.prepare(`SELECT coalesce(r.sourceBinding,s.binding) AS binding FROM revisions r
    LEFT JOIN workspace_sources s USING(workRef,revName) WHERE r.workRef=? AND r.revName=?`).get(workRef, revName);
  return row?.binding && JSON.parse(row.binding);
}

function inspectGitTarget(path, branch) {
  const args = branch ? ['rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/' + branch] :
    ['symbolic-ref', '--quiet', 'HEAD'];
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['DIR', 'COMMON_DIR', 'INDEX_FILE', 'WORK_TREE', 'OBJECT_DIRECTORY',
    'ALTERNATE_OBJECT_DIRECTORIES', 'PREFIX', 'NAMESPACE']) delete env['GIT_' + key];
  try {
    const value = execFileSync('git', args, { cwd: path, encoding: 'utf8', timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env }).trim();
    return branch ? value : value.replace(/^refs\/heads\//, '');
  } catch (error) {
    if (error.status === 1) return null;
    throw new UserError('无法核对本机 Git 分支，请检查仓库后再试。', 409);
  }
}

// Never replay an interrupted write. Inspect the saved destination and record
// what can be proved. A folder plan allows an explicit, checked undo even if
// only some files were installed. An uncertain result remains visible.
function inspectInterruptedWrite(store, op, expected, { inspectGitWorktreeState, verifyUndoneMarker }) {
  const { id, workRef, kind } = op;
  const { db } = store;
  if (db.prepare('SELECT 1 FROM workspace_changes WHERE id=?').get(id)) return { outcome: 'recorded' };
  const prior = kind === 'undo' && db.prepare('SELECT * FROM workspace_changes WHERE id=? AND workRef=?')
    .get(expected.receiptId, workRef);
  if (prior?.undoneAt) return { outcome: 'recorded' };
  // A successful reversal can still be waiting for its database confirmation.
  // Never clear a warning from the engine on the strength of that flag.
  const confirmationPending = expected.confirmationPending === true && expected.stage === 'reversed' &&
    expected.receipt?.ok === true;
  const undoWarning = expected.receipt?.recoveryRequired || expected.receipt?.interrupted ||
    (!confirmationPending && (expected.recoveryRequired || expected.interrupted));
  const receipt = prior && JSON.parse(prior.receipt);
  const revName = receipt?.revName ?? expected.revName;
  const binding = revName && revisionBinding(store, workRef, revName);
  const target = binding?.destination;
  if (!target?.identity || directoryIdentity(target.path) !== target.identity || realpathSync(target.path) !== target.path)
    return { outcome: 'review' };
  const { path } = target;
  if (kind === 'writeback' || receipt?.kind === 'folder') {
    if (prior && undoWarning) return { outcome: 'review' };
    const backupDir = join(store.dataRoot, 'tasks', workRef, 'backups', prior?.id ?? id);
    if (prior) {
      if (receipt.backupDir !== backupDir || receipt.originalDir !== path) return { outcome: 'review' };
      // Use the same file identity, contents and destination checks as an
      // interactive undo. Missing or invalid evidence cannot confirm it.
      const marker = verifyUndoneMarker(join(backupDir, 'undone.json'), receipt);
      return marker && !marker.interrupted && !marker.recoveryRequired
        ? { outcome: 'undone', undone: prior.id } : { outcome: 'review' };
    }
    const file = join(backupDir, 'receipt.json');
    if (!existsSync(file) || realpathSync(file) !== file) return { outcome: 'review' };
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    if (plan.originalDir !== path || plan.revName !== revName || plan.backupDir !== backupDir ||
        !Array.isArray(plan.operations) || !Array.isArray(plan.createdDirs)) return { outcome: 'review' };
    return { outcome: 'recoverable', receipt: { ...plan, kind: 'folder', alias: binding.source.alias,
      interrupted: true, recoveryRequired: true, warning: '写回时服务中断，请核对文件。需要时可以撤销这次写回。' } };
  }
  const state = receipt || expected;
  const branch = state.targetBranch;
  if (!branch) return { outcome: 'review' };
  // read-tree may already have installed files while the branch still has
  // its old value. The shared check resolves each linked worktree's index.
  const checkout = inspectGitWorktreeState(path);
  const checkedOut = state.expectedCheckedOut ?? state.checkedOut;
  const current = inspectGitTarget(path, branch);
  // If the write returned but recording or reversing it failed, keep its
  // exact undo data (including patch fingerprints and non-fast-forward merges).
  const saved = expected.receipt;
  if (!prior && saved?.kind === 'git' && canUndoReceipt(saved, null) && saved.id === id && saved.workRef === workRef &&
      saved.revName === revName && saved.userLocalPath === path && saved.targetBranch === branch &&
      saved.afterHead === current) {
    return { outcome: 'recoverable', current, receipt: { ...saved, interrupted: true, recoveryRequired: true,
      warning: '上次应用版本时未能确认结果，请检查文件。需要时可以撤销这次操作。' } };
  }
  if (state.mode === 'patch' || checkout.dirty || checkout.hasIndexLock ||
      (checkedOut != null && checkedOut !== (branch === checkout.branch)) ||
      (branch === checkout.branch && current !== checkout.head))
    return { outcome: 'review', current };
  if (prior) {
    // A ref can already be back at its original commit when a concurrent
    // checkout interrupts the undo. Require the engine's committed success.
    if (expected.stage !== 'reversed' || expected.receipt?.ok !== true || undoWarning) return { outcome: 'review', current };
    const original = state.createdBranch ? null : state.beforeHead;
    return current === original ? { outcome: 'undone', undone: prior.id } : { outcome: 'review', current };
  }
  if (current === state.beforeHead) return { outcome: expected.recoveryRequired ? 'review' : 'unchanged', current };
  const revision = db.prepare('SELECT headSha,baseSha,repoKey,changedFiles FROM revisions WHERE workRef=? AND revName=?').get(workRef, revName);
  if (!current || current !== revision.headSha || (state.mode === 'branch' ? state.beforeHead !== null : !state.beforeHead))
    return { outcome: 'review', current };
  return { outcome: 'recoverable', current, receipt: { ok: true, kind: 'git', alias: binding.source.alias,
    revName, mode: state.mode, targetBranch: branch, userLocalPath: path, beforeHead: state.beforeHead,
    afterHead: current, headSha: revision.headSha, baseSha: revision.baseSha, checkedOut,
    createdBranch: state.mode === 'branch', changedFiles: JSON.parse(revision.changedFiles),
    hubDir: join(store.dataRoot, 'repos', revision.repoKey + '.git'),
    interrupted: true, recoveryRequired: true, conflicts: [], warning: '服务中断后已核对分支，请检查当前文件。' } };
}

function requireWorkspaceChange(result) {
  if (result.changes !== 1) throw new UserError('未能保存这次操作的结果，请检查任务记录和本机文件。', 409);
}

// The process can reopen a profile without changing its PID. Keep failed
// archive attempts independent of the connection. If this process exits,
// the next host inspects the durable plan left in workspace_operations.
const pendingWorkspaceArchives = new Map();

function clearPendingArchive(store, id) {
  const pending = pendingWorkspaceArchives.get(id);
  if (pending?.dataRoot !== store.dataRoot) return;
  pending.notices.delete(id);
  pendingWorkspaceArchives.delete(id);
}

function flushPendingArchives(store, work) {
  if (!pendingWorkspaceArchives.size) return work;
  return work.filter(({ id, pid }) => {
    const pending = pendingWorkspaceArchives.get(id);
    if (pid !== process.pid || pending?.dataRoot !== store.dataRoot) return true;
    // Retry only the database transition, never the file operation.
    try { archiveWorkspaceOperation(store, pending.operation); }
    catch { return true; }
    clearPendingArchive(store, id);
    return false;
  });
}

function saveWorkspacePlan(store, operation, state) {
  const result = store.db.prepare('UPDATE workspace_operations SET expected=? WHERE id=?').run(JSON.stringify(state), operation.id);
  if (!result.changes) throw new UserError('操作记录已改变，未继续修改文件。请刷新后重试。', 409);
  operation.plan = state;
}

function interruptedPlan({ kind, plan, receipt }) {
  const confirmationPending = kind === 'undo' && plan.stage === 'reversed' &&
    receipt?.ok === true && !receipt.interrupted && !receipt.recoveryRequired;
  return { ...plan, receipt, interrupted: true, recoveryRequired: true,
    ...(confirmationPending && { confirmationPending: true }) };
}

function archiveWorkspaceOperation(store, operation) {
  const { id, plan } = operation;
  // Commit the notice separately, including on retries. Other processes
  // must see it even if the archive transaction rolls back.
  if (plan.interrupted !== true || plan.recoveryRequired !== true)
    saveWorkspacePlan(store, operation, interruptedPlan(operation));
  store.transaction(db => {
    requireWorkspaceChange(db.prepare('INSERT INTO interrupted_operations SELECT * FROM hub_operations WHERE id=?').run(id));
    requireWorkspaceChange(db.prepare('DELETE FROM hub_operations WHERE id=?').run(id));
  });
}

function recoverWorkspaceOperations(store, api) {
  const { db } = store;
  // Only reconcile committed archives. A writer still in hub_operations
  // must retain its plan, even if its process has already exited.
  const rows = db.prepare(`SELECT h.*,o.expected FROM interrupted_operations h
    LEFT JOIN workspace_operations o USING(id) WHERE h.kind IN ('land','writeback','undo')`).all();
  for (const op of rows) {
    const { id, workRef, kind } = op;
    // The low-level folder writer also registers its own operation while the
    // enclosing write or undo is in progress. Inspect their shared plan once.
    const child = kind === 'writeback' && !op.expected && rows.some(other => other.expected &&
      other.pid === op.pid && other.workRef === workRef && other.startedAt <= op.startedAt);
    let result, plan;
    try {
      plan = JSON.parse(op.expected ?? '{}');
      result = child ? { outcome: 'released' } : inspectInterruptedWrite(store, op, plan, api);
    }
    catch { result = { outcome: 'review' }; }
    // No filesystem reads under the write lock. Another host may have
    // already recovered this same ID while we were checking the files.
    try {
      store.transaction(() => {
        if (!db.prepare('DELETE FROM interrupted_operations WHERE id=? AND pid=? AND startedAt=?')
          .run(id, op.pid, op.startedAt).changes) return;
        db.prepare('DELETE FROM workspace_operations WHERE id=?').run(id);
        if (result.outcome === 'released') return;
        if (result.receipt) requireWorkspaceChange(db.prepare('INSERT INTO workspace_changes VALUES (?,?,?,?,NULL)')
          .run(id, workRef, result.receipt.kind, JSON.stringify({ ...result.receipt, workRef, id, receiptId: id, createdAt: op.startedAt })));
        if (result.undone) requireWorkspaceChange(db.prepare('UPDATE workspace_changes SET undoneAt=? WHERE id=? AND undoneAt IS NULL')
          .run(Date.now(), result.undone));
        const review = result.outcome === 'review';
        requireWorkspaceChange(db.prepare('INSERT INTO workspace_recovery VALUES (?,?,?,?,?,?)')
          .run(id, workRef, kind, Date.now(), result.outcome, JSON.stringify({ expected: op.expected, observedHead: result.current,
            ...(review && { interrupted: true, recoveryRequired: true, receiptId: plan?.receiptId }) })));
      });
      clearPendingArchive(store, id);
    } catch (error) {
      // A persistent failure saving the result must not prevent opening the
      // hub. The transaction rolled back, so inspection can be retried.
      if (!db.prepare('SELECT 1 FROM interrupted_operations WHERE id=?').get(id)) throw error;
    }
  }
}

function canUndoReceipt(receipt, undoneAt) {
  return !undoneAt && (receipt.ok !== false ||
    (receipt.recoveryRequired === true && receipt.refUpdated === true && receipt.afterHead !== receipt.beforeHead));
}

function workspaceWriterExited(pid) {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function parseWorkspacePlan(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' ? value : {};
}

// Archived writes have the original plan. Inspected writes wrap the plan
// in a second JSON record. Keep private plan fields out of the response.
function recoveryIdentifiers(record) {
  const plan = parseWorkspacePlan(record.expected ?? record);
  const saved = plan.receipt;
  const receiptId = record.receiptId ?? plan.receiptId ?? saved?.receiptId ?? saved?.id ?? null;
  const revName = record.revName ?? plan.revName ?? saved?.revName ?? null;
  const warning = saved?.warning;
  return { revName, receiptId, ...(typeof warning === 'string' && /^[\p{Script=Han}]/u.test(warning) &&
    !/[\r\n]/.test(warning) && { warning }) };
}

function workspaceConflict(result) {
  const interrupted = Boolean(result.interrupted || result.recoveryRequired);
  const warning = typeof result.warning === 'string' && result.warning ? result.warning :
    interrupted ? '操作结果还没确认，请先核对本机文件。' : '文件或备份已有变化，这次操作未完成。请核对后重试。';
  throw Object.assign(new UserError(warning, 409), {
    conflicts: result.conflicts ?? [],
    recoveryRequired: Boolean(result.recoveryRequired),
    interrupted,
    warning,
  });
}

function workspaceError(error) {
  if (error instanceof UserError) return error;
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : undefined;
  if (error.code === 'ETIMEDOUT') return new UserError('其他操作还没结束，请稍后再试。', status ?? 409);
  if (['ENOENT', 'ENOTDIR', 'EEXIST', 'ELOOP', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code))
    return new UserError('文件位置或权限已变化，请检查原目录后重试。', status ?? 409);
  if (Number.isInteger(error.code) && error.cmd?.startsWith('git '))
    return new UserError('Git 无法完成这次操作，请核对分支、提交和本机改动。', status ?? 409);
  // Only pass through the plain Chinese diagnostics of the workspace modules.
  // Never return stderr, environment variables or a raw database exception.
  if (/^[\p{Script=Han}]/u.test(error.message) && !/[\r\n]/.test(error.message))
    return new UserError(error.message, status ?? (error instanceof TypeError || error instanceof RangeError ? 400 : 409));
  if (status === 404) return new UserError('找不到这条记录，请刷新后重试。', 404);
  if (status === 409) return new UserError('工作目录的状态已变化，请检查后重试。', 409);
  if (status) return new UserError('这次操作未完成，请检查请求内容和工作目录。', status);
  return error;
}

class WorkspaceOperations {
  pending = new Set();

  constructor(runtime, store, api) {
    this.runtime = runtime;
    this.store = store;
    this.api = api;
    // Reopening in this process keeps the same PID. A failed archive may
    // still have a clean 'reversed' plan while the final DB update is pending.
    this.unarchivedInterrupted = [...pendingWorkspaceArchives.values()]
      .find(pending => pending.dataRoot === store.dataRoot)?.notices ?? new Map();
    this.reconcileProjects();
    this.scheduleLegacyCleanup();
  }

  reconcileProjects() {
    const { runtime, store } = this;
    const value = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID).value;
    const stale = new Set(store.registeredProjects());
    for (const project of value.projects) {
      const { id, assets } = project;
      if (!assets) {
        store.repositories.syncProject(id, null, project);
        continue;
      }
      const normalized = { projectKey: id, ...normalizeProjectAssets(assets) };
      if (!isDeepStrictEqual(normalized, store.getProjectAssets(id))) store.saveProjectAssets(normalized);
      else store.repositories.syncProject(id, normalized, project);
      stale.delete(id);
    }
    for (const id of stale) store.deleteProjectAssets(id);
    runtime.workspaceSyncPending = false;
  }

  // Resume the store's 24-hour retention period across restarts. Only run
  // expiry here, without selecting any additional idle slots for eviction.
  scheduleLegacyCleanup(retry = false) {
    clearTimeout(this.cleanupTimer);
    const { runtime, store } = this;
    if (runtime.closing) return;
    let delay = 60_000;
    try {
      const { due } = store.db.prepare("SELECT min(deleteAfter) AS due FROM trash_queue WHERE kind='legacy'").get();
      if (due === null) return;
      delay = Math.max(retry ? delay : 0, due - Date.now());
    } catch {
      runtime.ctx.logger?.warn?.('暂时无法检查旧目录的保留时间，稍后会再试。');
    }
    this.cleanupTimer = setTimeout(async () => {
      try {
        if (runtime.closing || runtime.executionHeld || runtime.writeFreezeReason() ||
            runtime.workspaceUpdatePending?.() || runtime.isDraining?.()) return;
        await this.run('cleanup-legacy', undefined, () =>
          store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER }));
      } catch {
        runtime.ctx.logger?.warn?.('暂时无法清理已过保留期的目录，稍后会再试。');
      } finally { this.scheduleLegacyCleanup(true); }
    }, Math.min(delay, 2_147_483_647));
    this.cleanupTimer.unref();
  }

  settle() {
    clearTimeout(this.cleanupTimer);
    return Promise.allSettled([...this.pending]);
  }

  read(action) {
    const request = (async () => {
      const view = await action();
      // Recovery can write. Only retry outstanding operations from an
      // authorized history response, after its read transaction has ended.
      const { db } = this.store;
      if (!view?.workRef || !Array.isArray(view.interrupted) || db.isTransaction) return view;
      const retained = db.prepare(`SELECT 1 FROM interrupted_operations WHERE id=?
        UNION ALL SELECT 1 FROM hub_operations WHERE id=?`);
      const pending = view.interrupted.filter(({ id }) => retained.get(id, id));
      if (!pending.length) return view;
      this.store.getActiveBlockingWork();
      // If recovery succeeded, replace the entire snapshot, never part of it.
      return pending.some(({ id }) => !retained.get(id, id)) ? this.history(view.workRef) : view;
    })().catch(error => { throw workspaceError(error); })
      .finally(() => this.pending.delete(request));
    this.pending.add(request);
    return request;
  }

  expect(operation, state) {
    saveWorkspacePlan(this.store, operation, state);
  }

  recordInterruption(operation, receipt) {
    operation.receipt = receipt;
    this.expect(operation, interruptedPlan(operation));
  }

  finish(operation) {
    if (operation.finished) return false;
    operation.finished = true;
    const { id, plan, complete, kind } = operation;
    // Validation and preparation precede expect(). Legacy moves have a
    // separate durable trash_queue entry for each directory.
    if (!plan || complete || kind === 'cleanup-legacy') {
      this.store.db.prepare('DELETE FROM hub_operations WHERE id=?').run(id);
      return false;
    }
    archiveWorkspaceOperation(this.store, operation);
    return true;
  }

  run(kind, workRef, action, input = { expiry: true }) {
    const { db } = this.store;
    if (workRef) this.store.checkWorkProfile(workRef);
    this.store.getActiveBlockingWork();
    const id = randomUUID(), startedAt = Date.now();
    const operation = { id, kind };
    this.store.transaction(() => {
      if (workRef && db.prepare("SELECT 1 FROM hub_operations WHERE upper(workRef)=? AND kind IN ('land','writeback','undo')").get(workRef.toUpperCase())) {
        const unresolved = this.unresolvedInterruptions(workRef);
        if (!unresolved.busy) this.checkWriteInterruption(operation, workRef, input, unresolved);
        throw Object.assign(new UserError('这个任务正在修改文件，请等操作结束后再试。', 409),
          { interrupted: false, recoveryRequired: false });
      }
      db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)').run(id, kind, workRef ?? '', process.pid, startedAt);
      db.prepare('INSERT INTO workspace_operations VALUES (?,?)').run(id, JSON.stringify(input));
    });
    return this.read(async () => {
      try { return await action(operation); }
      catch (error) {
        let archived;
        try { archived = this.finish(operation); }
        catch (finishError) {
          if (!operation.plan || operation.complete || kind === 'cleanup-legacy') throw finishError;
          const identifiers = recoveryIdentifiers({ ...operation.plan, receipt: operation.receipt });
          this.unarchivedInterrupted.set(id, { id, workRef, kind, inspectedAt: startedAt, ...identifiers });
          pendingWorkspaceArchives.set(id, { dataRoot: this.store.dataRoot, operation, notices: this.unarchivedInterrupted });
          archived = true;
        }
        if (!archived) throw error;
        // Only UserError fields reach the HTTP response. Keep unexpected
        // database diagnostics private even when the files already changed.
        let mapped = workspaceError(error);
        if (!(mapped instanceof UserError)) mapped = new UserError('操作中断，无法确认结果，请核对本机文件。', 409);
        mapped.interrupted = true;
        mapped.recoveryRequired = true;
        mapped.warning ??= mapped.message;
        throw mapped;
      } finally {
        if (!operation.finished) this.finish(operation);
      }
    });
  }

  async detect(input) {
    if (typeof input !== 'string' || !input.trim() || /[\0\r\n]|^[^/:]+::/.test(input))
      throw new UserError('请填写本机目录或 Git 仓库地址。');
    let info;
    try { info = await this.api.detectProjectSource(input.trim()); }
    catch { throw new UserError('无法识别这个来源，请检查目录或仓库地址和访问权限。'); }
    const { kind, localPath = null, defaultBranch, pkgManager, envFiles, hasGitmodules, bytes, sizeTier } = info;
    // Origin URLs can contain login details. Never send these to the browser.
    let remoteUrl = info.remoteUrl ?? null;
    if (remoteUrl) {
      try { normalizeAssetSource({ kind, alias: 'main', remoteUrl }); }
      catch (error) {
        if (!localPath) throw error;
        remoteUrl = null;
      }
    }
    if (remoteUrl && /^[a-z][\w+.-]*:\/\//i.test(remoteUrl)) {
      try {
        const url = new URL(remoteUrl);
        if (url.password || /https?:/.test(url.protocol) && url.username || url.search || url.hash) {
          url.password = ''; if (url.protocol !== 'ssh:') url.username = '';
          url.search = url.hash = '';
          remoteUrl = url.href;
        }
      } catch { remoteUrl = null; }
    }
    const alias = basename(localPath || remoteUrl || '').replace(/\.git$/i, '').replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/\.+$/, '') || 'main';
    return { detected: { kind, alias, localPath, remoteUrl, defaultBranch, packageManager: pkgManager ?? null,
      envFiles, hasSubmodules: hasGitmodules, estimatedBytes: bytes,
      recommendedWritePolicy: kind === 'git' ? 'worktree' : sizeTier === 'large' ? 'sparse-overlay' : 'small-snapshot',
      ...(info.warning && { warning: info.warning }) } };
  }

  async preflight({ projectIds, matterIds, adHocMounts, scopes = [] }) {
    const value = this.runtime.store.setting(PROJECTS_MATTERS_SETTING_ID).value;
    const all = collectWorkAssetScopes(value, { projectIds, matterIds, adHocMounts });
    if (!Array.isArray(scopes)) throw new UserError('请用列表指定要检查的来源。');
    for (const scope of scopes) {
      if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new UserError('请检查任务来源的格式。');
      const projectKey = scope.projectKey ?? scope.projectId;
      if (projectKey != null && (typeof projectKey !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(projectKey)))
        throw new UserError('请检查来源所属的项目编号。');
      const { projectId, projectKey: key, matterId, scopeId, adHoc, ...flat } = scope;
      const sources = scope.sources ?? (scope.source ? [scope.source] : scope.kind ? [flat] : undefined);
      if (sources) all.push({ projectKey, ...normalizeProjectAssets({ sources }) });
      else if (projectKey) all.push(...collectWorkAssetScopes(value, { projectIds: [projectKey] }));
      else throw new UserError('请指定项目或要检查的来源。');
    }
    const result = await this.store.preflight(all);
    const reasons = new Set();
    const checks = result.sources.map(({ alias, projectKey, kind, repoKey, error, offlineFallback, headSha, localPath }) => {
      if (error) reasons.add(error);
      const ok = !error && !(offlineFallback && !headSha && !localPath);
      return { alias, projectId: projectKey, kind, repoKey, ok,
        message: ok ? '来源可用。' : '无法使用这个来源，请检查地址、访问权限和所需工具。' };
    });
    for (const error of result.errors) if (!reasons.has(error))
      checks.push({ ok: false, message: error });
    return { ok: result.ok, checks, warnings: result.warnings, diskFreeBytes: result.freeBytes };
  }

  async legacyFiles(revision, binding) {
    if (revision.kind === 'git-tree') {
      const hub = join(this.store.dataRoot, 'repos', revision.repoKey + '.git');
      const files = await this.api.gitRun(hub, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z',
        revision.baseSha, revision.headSha, '--']);
      return files.split('\0').filter(Boolean).map(name => name.normalize('NFC'));
    }
    // Read the published snapshot, never the mutable working directory.
    const task = join(this.store.dataRoot, 'tasks', revision.workRef);
    if (revision.snapshotDir !== join(task, 'snapshots', revision.revName) ||
        realpathSync(revision.snapshotDir) !== revision.snapshotDir)
      throw new UserError('无法核对这个版本的目录，请检查后重试。', 409);
    const manifest = binding?.digest && folderManifest(task, binding.source.alias);
    const before = new Map(manifest?.entries.map(item => [item.relPath, item]));
    const changed = new Set(binding?.tombstones ?? []);
    async function walk(dir, prefix) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name), name = prefix + entry.name.normalize('NFC');
        if (entry.isDirectory()) { await walk(path, name + '/'); continue; }
        if (!entry.isFile()) throw new UserError('保存的文件已变化，请检查后重试。', 409);
        const prior = before.get(name);
        before.delete(name);
        if (prior?.sha256) {
          const hash = createHash('sha256');
          for await (const bytes of createReadStream(path)) hash.update(bytes);
          if (prior.sha256 === hash.digest('hex') && !((prior.mode ^ lstatSync(path).mode) & 0o111)) continue;
        }
        changed.add(name);
      }
    }
    await walk(revision.snapshotDir, '');
    if (manifest?.mode === 'small-snapshot') for (const name of before.keys()) changed.add(name);
    return [...changed].sort();
  }

  async history(workRef) {
    const { db } = this.store;
    const own = !db.isTransaction;
    if (own) db.exec('BEGIN DEFERRED');
    const legacy = new Map();
    let view;
    try {
      view = this.historySnapshot(workRef, legacy);
      if (own) db.exec('COMMIT');
    } finally {
      if (own && db.isTransaction) db.exec('ROLLBACK');
    }
    // Never hold our shared connection's transaction across Git or file I/O.
    for (const revision of view.revisions) {
      if (legacy.has(revision)) {
        revision.changedFiles = await this.legacyFiles(revision, legacy.get(revision));
        revision.changedFileCount = revision.changedFiles.length;
      }
      revision.changedFileCount = Math.max(revision.changedFileCount ?? 0, revision.changedFiles.length);
      if (!revision.summary?.trim()) revision.summary = revision.changedFileCount ?
        '修改了 ' + revision.changedFileCount + ' 个文件' : '文件没有变化';
    }
    return view;
  }

  historySnapshot(workRef, legacy) {
    const revisions = this.store.listRevisions(workRef);
    for (const revision of revisions) {
      const binding = revision.sourceBinding ?? revisionBinding(this.store, workRef, revision.revName);
      const sources = !binding && workSources(this.store, workRef, revision.repoKey)
        .filter(item => !revision.repoKey || item.repoKey === revision.repoKey || item.projectKey === revision.repoKey);
      const source = binding?.source ?? (sources?.length === 1 ? sources[0] : binding);
      revision.alias = source?.alias ?? revision.alias ?? null;
      revision.projectId = this.store.projectId(source?.projectKey ?? source?.projectId ?? revision.projectId ?? null);
      if (!Array.isArray(revision.changedFiles) || (!revision.changedFiles.length &&
          (!revision.sourceBinding || revision.changedFileCount > 0))) legacy.set(revision, binding);
      delete revision.sourceBinding;
    }
    const latestLandings = [], latestWritebacks = [], receipts = new Map();
    for (const row of this.store.db.prepare('SELECT * FROM workspace_changes WHERE workRef=? ORDER BY rowid DESC').all(workRef)) {
      const receipt = JSON.parse(row.receipt);
      receipt.canUndo = canUndoReceipt(receipt, row.undoneAt);
      if (row.undoneAt) Object.assign(receipt, { undone: true, undoneAt: row.undoneAt });
      receipts.set(row.id, receipt);
      (row.kind === 'git' ? latestLandings : latestWritebacks).push(receipt);
    }
    const { interrupted, blocks } = this.unresolvedInterruptions(workRef, { receipts });
    for (const [id, receipt] of receipts) {
      if (blocks(id, receipt.revName)) receipt.canUndo = false;
    }
    return { workRef, revisions, currentRev: revisions.at(-1)?.revName ?? null, latestLandings, latestWritebacks,
      ...(interrupted.length && { interrupted }) };
  }

  unresolvedInterruptions(workRef, { receipts, excludeId } = {}) {
    const ref = workRef.toUpperCase();
    const unresolved = new Map();
    for (const notice of this.unarchivedInterrupted.values()) {
      if (notice.workRef.toUpperCase() === ref) unresolved.set(notice.id, notice);
    }
    // Match the store's owner check. If a PID was reused and archiving
    // failed, the previous write has no live owner. Ignore child writes
    // covered by the parent folder operation's plan.
    const rows = this.store.db.prepare(`SELECT id,kind,inspectedAt,expected,NULL AS pid FROM workspace_recovery
      WHERE upper(workRef)=? AND outcome='review'
      UNION ALL SELECT i.id,i.kind,i.startedAt,o.expected,NULL FROM interrupted_operations i
      LEFT JOIN workspace_operations o USING(id) WHERE upper(i.workRef)=? AND i.kind IN ('land','writeback','undo')
      UNION ALL SELECT h.id,h.kind,h.startedAt,o.expected,
        CASE WHEN owner.ownerStartedAt > h.startedAt THEN NULL ELSE h.pid END
      FROM hub_operations h LEFT JOIN process_owners owner USING(pid)
      LEFT JOIN workspace_operations o USING(id) WHERE upper(h.workRef)=? AND h.kind IN ('land','writeback','undo')
        AND NOT (h.kind='writeback' AND o.id IS NULL AND EXISTS (
          SELECT 1 FROM hub_operations p JOIN workspace_operations plan USING(id)
          WHERE p.pid=h.pid AND p.workRef=h.workRef AND p.startedAt<=h.startedAt AND p.kind IN ('writeback','undo')
        ))`).all(ref, ref, ref);
    if (!receipts) {
      receipts = new Map();
      if (unresolved.size || rows.some(row => row.id !== excludeId)) {
        for (const row of this.store.db.prepare(`SELECT id,undoneAt,json_extract(receipt,'$.revName') AS revName
          FROM workspace_changes WHERE workRef=?`).all(workRef)) receipts.set(row.id, row);
      }
    }
    let busy = false;
    for (const { expected, pid, ...row } of rows) {
      if (row.id === excludeId) continue;
      const pending = pendingWorkspaceArchives.get(row.id);
      const cached = unresolved.get(row.id) ?? (pending?.dataRoot === this.store.dataRoot && pending.notices.get(row.id));
      const plan = parseWorkspacePlan(expected);
      if (pid !== null && !cached && plan.stage !== 'reversed' && plan.interrupted !== true &&
          plan.recoveryRequired !== true && !workspaceWriterExited(pid)) {
        busy = true;
        // A live writer still blocks competing requests. History must also
        // cover an undo that changed files but failed to save its outcome.
        if (plan.stage !== 'reversing') continue;
      }
      const { revName, receiptId, warning } = recoveryIdentifiers(plan);
      unresolved.set(row.id, { ...row, revName: revName ?? cached?.revName ?? null,
        receiptId: receiptId ?? cached?.receiptId ?? null, warning: warning ?? cached?.warning });
    }
    const interrupted = [], blockedReceipts = new Set(), blockedRevisions = new Set();
    let blockAll = false;
    for (const { id, kind, inspectedAt, revName: version, receiptId, warning } of unresolved.values()) {
      // A confirmed undo resolves the matching notice without deleting its audit record.
      const receipt = receipts.get(receiptId);
      if (kind === 'undo' && receipt?.undoneAt) continue;
      const revName = version ?? receipt?.revName ?? null;
      interrupted.push({ id, kind, inspectedAt, revName, receiptId, interrupted: true, recoveryRequired: true,
        warning: warning || '操作结果还没确认，请先核对本机文件。' });
      if (receiptId) blockedReceipts.add(receiptId);
      if (revName) blockedRevisions.add(revName);
      if (!receiptId && !revName) blockAll = true;
    }
    return { interrupted, busy, blocks: (id, revName) => blockAll || blockedReceipts.has(id) ||
      blockedRevisions.has(revName ?? receipts.get(id)?.revName) };
  }

  checkWriteInterruption(operation, workRef, { receiptId, revName }, unresolved) {
    // After reservation, exclude this request's own live row.
    unresolved ??= this.unresolvedInterruptions(workRef, { excludeId: operation.id });
    if (!unresolved.blocks(receiptId, revName)) return;
    operation.complete = true;
    workspaceConflict({ interrupted: true, recoveryRequired: true,
      warning: '这个版本还有未确认的中断操作，请先核对目录中的文件，再刷新页面。' });
  }

  async applyRevision(operation, kind, { workRef, revName, alias, mode, targetBranch }) {
    this.checkWriteInterruption(operation, workRef, { revName });
    const { id } = operation;
    const { store, api } = this;
    const revision = store.getRevision(workRef, revName);
    if (!revision) throw new UserError('找不到这个任务的版本，请刷新后再试。', 404);
    if (revision.kind !== (kind === 'git' ? 'git-tree' : 'directory'))
      throw new UserError('所选版本与来源类型不一致，请重新选择。', 409);
    const binding = revision.sourceBinding ?? revisionBinding(store, workRef, revName);
    if (!binding?.destination) throw new UserError('这个版本没有可核对的本机来源，请重新发布后再试。', 409);
    const source = selectSource([binding.source], kind, alias, revision.repoKey);
    const current = workSources(store, workRef, revision.repoKey);
    // Pre-profile revisions use unqualified repository IDs. Their immutable
    // repository is checked above. Match current permission by project, alias
    // and local path even when the shared repository key has since changed.
    const allowed = selectSource(current.filter(item => item.projectKey === source.projectKey &&
      item.localPath === source.localPath), kind, source.alias);
    const project = source.projectKey && store.getProjectAssets(source.projectKey);
    const configured = project?.sources.find(s => s.alias === source.alias && s.kind === kind);
    const registeredRepo = kind === 'git' && store.repoRegistry?.getProjectRepository(revision.repoKey);
    const matchingRepo = registeredRepo && registeredRepo.projectId === source.projectKey &&
      registeredRepo.alias === source.alias && registeredRepo.localCheckoutPath === source.localPath;
    if ([source, allowed, configured].some(s => s?.writePolicy === 'readonly-link'))
      throw new UserError('这个来源只允许查看，不能修改原文件。', 403);
    const { path, identity } = binding.destination;
    if (!identity || directoryIdentity(path) !== identity ||
        !existsSync(source.localPath) || realpathSync(source.localPath) !== path ||
        (project || binding.registered) && !matchingRepo && configured?.localPath !== source.localPath)
      throw new UserError('本机来源已改变，请核对目录后重新发布。', 409);
    let result;
    if (kind === 'git') {
      const hub = join(store.dataRoot, 'repos', revision.repoKey + '.git');
      if (!existsSync(hub) || realpathSync(hub) !== hub) throw new UserError('找不到这个版本的 Git 仓库，请检查目录。', 409);
      const currentBranch = inspectGitTarget(path);
      const branch = mode === 'branch' ? 'sj/' + workRef : targetBranch ?? currentBranch;
      if (!branch) throw new UserError('请先切换到要修改的分支。', 409);
      // The hub rechecks the exact plan under both landing locks. A missing
      // ref is an explicit null expectation when creating a branch.
      const pinned = { targetBranch: branch, expectedBranch: branch,
        expectedHead: inspectGitTarget(path, branch), expectedCheckedOut: branch === currentBranch };
      this.expect(operation, { revName, alias: source.alias, mode, ...pinned, checkedOut: pinned.expectedCheckedOut,
        beforeHead: pinned.expectedHead, headSha: revision.headSha, destination: binding.destination });
      result = await api.landRevision(hub, path, { ...revision, mode, ...pinned });
    } else {
      const task = join(store.dataRoot, 'tasks', workRef);
      const manifest = folderManifest(task, alias);
      if (path !== manifest.originalDir || binding.digest !== manifest.manifestDigest ||
          revision.snapshotDir !== join(task, 'snapshots', revName) || realpathSync(revision.snapshotDir) !== revision.snapshotDir)
        throw new UserError('这个版本与原目录不匹配，未写回文件。', 409);
      const prepared = await api.prepareFolderOverlay({ originalDir: path, taskDir: task,
        alias, revName: 'writeback-' + id, mode: manifest.mode });
      try {
        await restorePublishedFiles(revision, prepared);
        const backupDir = join(task, 'backups', id);
        this.expect(operation, { revName, alias, destination: binding.destination, digest: binding.digest, backupDir });
        try {
          result = await store.writebackThreeWay({ workRef, originalDir: path, ...prepared,
            tombstones: binding.tombstones, backupDir, revName });
        } catch (error) {
          // The writer must reserve this directory and persist its reversal
          // plan before touching the first user file.
          if (!error.writebackReceipt && !error.undoError && !error.undo && !error.recoveryRequired &&
              !lstatSync(backupDir, { throwIfNoEntry: false })) operation.complete = true;
          throw error;
        }
      } finally {
        try { rmSync(prepared.overlayDir, { recursive: true, force: true }); }
        catch { this.runtime.ctx.logger?.warn?.('临时目录未能清理，请稍后检查磁盘空间和目录权限。'); }
      }
    }
    const needsReview = result.recoveryRequired || result.interrupted;
    const receipt = { ...result, id, workRef, revName, receiptId: id, alias: source.alias, kind, createdAt: Date.now(),
      ...(needsReview && { interrupted: true, recoveryRequired: true }) };
    if (needsReview) this.recordInterruption(operation, receipt);
    else operation.receipt = receipt;
    try {
      requireWorkspaceChange(store.db.prepare('INSERT INTO workspace_changes VALUES (?,?,?,?,NULL)')
        .run(id, workRef, kind, JSON.stringify(receipt)));
      operation.complete = true;
    } catch (error) {
      if (result.ok !== false && !needsReview) {
        const restored = await this.reverse(kind, receipt);
        if (restored.ok !== true || restored.recoveryRequired || restored.interrupted) workspaceConflict(restored);
        operation.complete = true;
      }
      throw error;
    }
    if (result.ok === false || needsReview) workspaceConflict(receipt);
    return { ...(kind === 'git' ? { landed: true } : { written: true }),
      receipt: { ...receipt, canUndo: canUndoReceipt(receipt, null) } };
  }

  reverse(kind, { interrupted, recoveryRequired, warning, ...receipt }) {
    // Only the guarded Git recovery path needs the earlier operation's flag.
    if (kind === 'git' && receipt.refUpdated && recoveryRequired) receipt.recoveryRequired = true;
    return kind === 'git' ? this.api.undoLanding(receipt.hubDir, receipt.userLocalPath, receipt) : this.store.undoWriteback(receipt);
  }

  async undo(operation, { kind, workRef, receiptId }) {
    const row = this.store.db.prepare('SELECT * FROM workspace_changes WHERE id=? AND kind=? AND workRef=?')
      .get(receiptId, kind, workRef);
    if (!row) throw new UserError('找不到这个任务的操作记录，请刷新后再试。', 404);
    const receipt = JSON.parse(row.receipt);
    this.checkWriteInterruption(operation, workRef, { receiptId, revName: receipt.revName });
    if (!canUndoReceipt(receipt, row.undoneAt)) throw new UserError('这次操作已撤销或没有可撤销的改动。', 409);
    const destination = revisionBinding(this.store, workRef, receipt.revName)?.destination;
    if (!destination?.identity || directoryIdentity(destination.path) !== destination.identity || realpathSync(destination.path) !== destination.path)
      throw new UserError('原目录已变化，无法安全撤销。', 409);
    if (kind === 'git' && receipt.refUpdated && receipt.recoveryRequired) {
      // Check the common refusal cases early. Git rechecks under its locks.
      if (inspectGitTarget(destination.path, receipt.targetBranch) !== receipt.afterHead)
        workspaceConflict({ preWrite: true, warning: '分支已变化，不能直接撤销。' });
      const trees = await this.api.gitRun(destination.path, ['worktree', 'list', '--porcelain', '-z']);
      if (trees.split('\0').includes('branch refs/heads/' + receipt.targetBranch))
        workspaceConflict({ preWrite: true, warning: '其他工作目录正在使用目标分支，请切换分支后再试。' });
    }
    const plan = { receiptId, kind, revName: receipt.revName, destination, afterHead: receipt.afterHead, backupDir: receipt.backupDir };
    this.expect(operation, { ...plan, stage: 'reversing' });
    let result;
    try { result = await this.reverse(kind, receipt); }
    catch (error) {
      const mapped = workspaceError(error);
      if (error.preWrite === true && !error.recoveryRequired && !error.interrupted) {
        operation.complete = true;
        const refusal = mapped instanceof UserError ? mapped : new UserError('暂时无法撤销，请检查目录后重试。', 409);
        throw Object.assign(refusal, { status: 409, warning: refusal.message, conflicts: error.conflicts ?? [],
          interrupted: false, recoveryRequired: false });
      }
      result = { ok: false, interrupted: error.interrupted,
        recoveryRequired: error.recoveryRequired, conflicts: error.conflicts,
        warning: mapped instanceof UserError ? mapped.message : undefined };
    }
    const needsReview = result.interrupted || result.recoveryRequired;
    if (result.ok !== true || needsReview) {
      // Only an explicit pre-write refusal can retire the plan without an undo.
      if (result.ok === false && result.preWrite === true && !needsReview) {
        operation.complete = true;
        workspaceConflict(result);
      }
      this.recordInterruption(operation, result);
      workspaceConflict({ ...result, interrupted: true, recoveryRequired: true });
    }
    operation.receipt = result;
    this.expect(operation, { ...plan, stage: 'reversed', receipt: result });
    requireWorkspaceChange(this.store.db.prepare('UPDATE workspace_changes SET undoneAt=? WHERE id=? AND undoneAt IS NULL')
      .run(Date.now(), receiptId));
    operation.complete = true;
    return { undone: true, result };
  }
}

// Default organization workspaces may contain credentials, skills and task
// folders whose names have no work reference. Only the owner's saved ticket
// can identify such a folder. Never take a filesystem path from an HTTP body.
function legacyTickets(system, root, active, protectedOrgs) {
  const bindings = Object.create(null);
  const downloads = new Set();
  for (const row of system?.manager?.status().instances ?? []) {
    if (row.cleanupPending || !['running', 'stopped'].includes(row.phase)) protectedOrgs.add(row.instanceId);
  }
  for (const node of system?.nodes ?? []) {
    const id = node.id;
    bindings[id] = null; // A department named jw-team is not a ticket.
    const dir = join(system.rootDir, 'instances', id, 'state');
    const file = join(dir, 'orchestrator.sqlite');
    if (!existsSync(file)) { protectedOrgs.add(id); continue; }
    let db, gateway;
    try {
      if (realpathSync(file) !== join(realpathSync(system.rootDir), 'instances', id, 'state', 'orchestrator.sqlite'))
        throw new Error('无法核对任务记录的位置。');
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250; PRAGMA trusted_schema=OFF');
      const index = join(dir, 'task-files.json');
      const records = existsSync(index) ? JSON.parse(readFileSync(index, 'utf8')).tasks : {};
      const links = new Map();
      const ledger = join(dir, 'jarvis-gateway.sqlite');
      if (existsSync(ledger)) {
        if (realpathSync(ledger) !== join(dirname(realpathSync(file)), 'jarvis-gateway.sqlite')) throw new Error();
        gateway = new DatabaseSync(ledger, { readOnly: true });
        for (const row of gateway.prepare("SELECT work_ref, json_extract(value,'$.ticketId') AS ticket FROM work_links").all()) {
          if (row.ticket) links.set(row.ticket, row.work_ref);
        }
      }
      const rows = db.prepare(`SELECT t.id, json_extract(t.value,'$.execution.directory') AS directory,
        json_extract(t.value,'$.ended.outcome') AS outcome, k.key AS pending
        FROM ticket t LEFT JOIN kv k ON k.key='process-task-files:publish:' || t.id`).all();
      for (const ticket of rows) {
        const record = records[ticket.id];
        const hash = createHash('sha256').update(ticket.id).digest('hex').slice(0, 32);
        const folder = ticket.directory ?? record?.workspace;
        const org = join(root, id);
        if (!folder || !isAbsolute(folder)) continue;
        const path = resolve(folder);
        if (!(dirname(path) === org && basename(path).endsWith('-' + ticket.id.slice(0, 12))) &&
            path !== join(org, 'tasks', hash)) continue;
        const key = links.get(ticket.id) ?? 'ticket-' + hash;
        bindings[relative(root, path)] = key;
        if (!ticket.outcome || ticket.pending) active.add(key.toUpperCase());
        // Historical downloads are protected even after the work has ended.
        if (record?.artifacts?.length || record?.versions?.length) downloads.add(key.toUpperCase());
      }
    } catch { protectedOrgs.add(id); }
    finally { gateway?.close(); db?.close(); }
  }
  return { bindings, downloads };
}

export function legacyWorkspaces(runtime, { system, tasks, systemError }, cleanup, operationId) {
  const store = runtime.workspaceHub;
  const rootDir = system?.rootDir ?? runtime.config.systemManagement?.rootDir ??
    (runtime.config.stateDir && join(runtime.config.stateDir, 'superjarvis'));
  const dir = runtime.config.workspaceHub?.legacyDir ?? join(rootDir || store.dataRoot, 'workspaces');
  const dryRun = cleanup?.dryRun !== false;
  const active = new Set(store.getActiveBlockingWork().map(item => item.workRef?.toUpperCase()).filter(Boolean));
  const protectedOrgs = new Set();
  const selected = cleanup?.organizationIds && new Set(cleanup.organizationIds);
  const available = !systemError && !system?.closing && !system?.saving && !(runtime.lifecycleManaged && !system);
  const organizations = new Map();
  const removedDirs = [], skippedDirs = [];
  let reclaimedBytes = 0, reclaimableBytes = 0, totalBytes = 0;
  if (existsSync(dir)) {
    if (!lstatSync(dir).isDirectory()) throw new UserError('旧工作目录的位置已改变，无法安全清理。', 409);
    const root = realpathSync(dir);
    const { bindings, downloads } = legacyTickets(system, root, active, protectedOrgs);
    const workspaceRoots = [...Object.values(system?.identities ?? {}), ...(system?.nodes ?? []).map(node => node.workspace),
      runtime.config.workspace, runtime.config.stateDir, store.dataRoot].filter(Boolean).map(path =>
        existsSync(path) ? realpathSync(path) : resolve(path));
    for (const path of workspaceRoots) {
      if (dirname(path) === root) bindings[basename(path)] = null;
    }
    const report = store.inspectLegacyWorkspaces(root, { bindings });
    const value = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID).value;
    const sources = [...value.projects, ...(value.trash ?? []).map(row => row.project)].flatMap(p => p?.assets?.sources ?? [])
      .filter(source => source.localPath).map(source => existsSync(source.localPath) ? realpathSync(source.localPath) : resolve(source.localPath));
    for (const matter of value.matters) {
      if (matter.activeWorkRef && !['done', 'cancelled'].includes(matter.status)) active.add(matter.activeWorkRef.toUpperCase());
    }
    const batchSize = 10;
    const approved = new Map();
    for (const entry of report.entries) {
      const path = relative(root, entry.path);
      const organizationId = path.includes(sep) ? path.split(sep)[0] : 'root';
      const workRef = entry.workRef.toUpperCase();
      let org = organizations.get(organizationId);
      if (!org) {
        const name = system?.nodes?.find(node => node.id === organizationId)?.name;
        org = { organizationId, name: organizationId === 'root' && (!name || name === 'root') ? '集团中枢' : name || organizationId,
          totalBytes: 0, reclaimableBytes: 0, directories: [] };
        organizations.set(organizationId, org);
      }
      const identity = directoryIdentity(entry.path);
      let protectedDir = !available || !identity || protectedOrgs.has(organizationId) || downloads.has(workRef) ||
        workspaceRoots.some(dir => dir === entry.path || dir.startsWith(entry.path + sep)) ||
        sources.some(dir => dir === entry.path || dir.startsWith(entry.path + sep) || entry.path.startsWith(dir + sep)) ||
        entry.gitProtected !== false;
      let busy = active.has(workRef);
      if (!protectedDir && !busy && workRef.startsWith('JW-') && tasks?.detailByRef) {
        try {
          // The ledger is case-sensitive. Older IDs use a lowercase hash,
          // while the legacy directory may have been renamed on another OS.
          const refs = new Set([workRef, entry.workRef, 'JW-' + workRef.slice(3).toLowerCase()]);
          const items = [...refs].map(ref => tasks.detailByRef(ref)).filter(Boolean);
          protectedDir = !items.length;
          busy = items.some(item => !['completed', 'stopped', 'rejected'].includes(item.status));
        } catch { protectedDir = true; }
      }
      totalBytes += entry.bytes;
      org.totalBytes += entry.bytes;
      org.directories.push({ path, bytes: entry.bytes, workRef: entry.workRef, active: busy || protectedDir });
      if (!busy && !protectedDir) {
        org.reclaimableBytes += entry.bytes;
        reclaimableBytes += entry.bytes;
      }
      if (protectedDir || selected && !selected.has(organizationId)) continue;
      if (busy || cleanup && approved.size >= batchSize) skippedDirs.push(path);
      else if (cleanup) approved.set(entry.path, { workRef: entry.workRef, bytes: entry.bytes, identity });
    }
    if (cleanup) {
      if (!available) throw new UserError('暂时无法核对运行中的任务，未清理任何目录。', 409);
      bindings[approvedMoves] = approved;
      const directories = [...approved].map(([file, { workRef, identity }]) => ({ path: relative(root, file), workRef, identity }));
      if (!dryRun && operationId) runtime.workspaces.expect(operationId, { directories });
      let result;
      try { result = store.cleanupLegacyWorkspaces(root, { dryRun, batchSize, bindings, activeWorkRefs: [...active] }); }
      catch (error) {
        // The store checks the destination before attempting the rename.
        const targetUnavailable = error.syscall === 'lstat' && error.code === 'ENOTDIR' &&
          typeof error.path === 'string' && dirname(error.path) === join(store.dataRoot, '.trash');
        const moveFailed = error.syscall === 'rename' && approved.has(error.path);
        if (dryRun || !(targetUnavailable || moveFailed)) throw error;
        // A failed move can interrupt a partially moved batch. Only count
        // moves whose original directory identity is still in the queue.
        const moved = store.db.prepare(`SELECT originalPath, trashPath, bytes, directoryId FROM trash_queue
          WHERE kind='legacy' AND pendingPid IS NULL AND originalPath=? AND directoryId=?`);
        const queued = [...approved].flatMap(([file, { identity }]) => moved.all(file, identity))
          .filter(row => row.directoryId === directoryIdentity(row.trashPath));
        result = { queued, candidates: queued.map(row => ({ path: row.originalPath, bytes: row.bytes })) };
      }
      finally { if (!dryRun) runtime.workspaces.scheduleLegacyCleanup(); }
      // A real cleanup moves files to the store's 24-hour recovery queue.
      // Only report moves that succeeded. A preview never reports a removal.
      for (const item of result.queued) {
        removedDirs.push(relative(root, item.originalPath));
        reclaimedBytes += item.bytes;
      }
      const planned = result.candidates.map(item => relative(root, item.path));
      for (const { path } of directories) if (!(dryRun ? planned : removedDirs).includes(path)) skippedDirs.push(path);
      return { cleaned: true, dryRun, reclaimedBytes, removedDirs, skippedDirs, candidates: planned,
        reclaimableBytes: result.candidates.reduce((sum, item) => sum + item.bytes, 0) };
    }
  }
  if (cleanup) return { cleaned: true, dryRun, reclaimedBytes, removedDirs, skippedDirs, candidates: [], reclaimableBytes };
  return { totalBytes, reclaimableBytes,
    organizations: [...organizations.values()].map(org => ({ ...org, id: org.organizationId,
      count: org.directories.filter(item => !item.active).length, bytes: org.reclaimableBytes })), skippedDirs };
}
