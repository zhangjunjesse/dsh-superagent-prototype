import { UserError, parseName } from '../config.mjs';
import { Store, assertChatSubmission, replaysChatTurn } from '../store.mjs';
import { ModelDiscovery } from './model-discovery.mjs';
import { DesktopModels } from './desktop-model-client.mjs';
import { JarvisGateway, currentInputSource, gatewayToolNames } from './gateway.mjs';
import { JarvisPrompts, isOrgMutation, withoutOrgManagement } from './prompts.mjs';
import { createOrgManagementExecutor, orgControlToolName, orgInspectToolName, orgManagementToolDefinitions, orgManagementToolNames } from './org-management-tools.mjs';
import { showForegroundQuestions } from './reply-context.mjs';
import { credentialTool } from './credentials.mjs';
import { brainDirectToolNames, isBrainDirectTool, readCapabilityDefinitions, bindDailyGlob, executeReadCapability, organizationDirectoryName, recentReportsReadName } from './read-capabilities.mjs';
import { readContextTagsView, saveContextTags as persistContextTags, normalizeContextTagIds, resolveContextTagsSnapshot, formatContextTagsForTurnContent } from '../context-tags.mjs';
import { readProjectsMattersView, mutateProject, mutateMatter, mutateTrash, prepareTurnEndScope, extractAndApplyMatterUpdate, recoverMatterDispatch, restoreMatterReceipts, preserveMatterDispatches, stripMatterDirectiveBlock, projectReadToolName, projectToolNames, projectToolDefinitions, executeProjectTool } from '../projects-matters.mjs';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { commandFingerprint, commandId, UserContextSchema } from '../../lib/jarvis-gateway.js';
import { serialize } from 'node:v8';
import { symbols } from '@deepseek-ai/cordis';
import { isTokenDelta } from '@deepseek-ai/dsh-llm';

export const defaults = { endpoint: '', model: '', temperature: '', maxTokens: '', reasoning: 'default', timeout: '120', stream: true };
const maxChatSeconds = 3600;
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

// SQLite contains UI projections and Jarvis preferences; the DSH session owns model/tool history.
export class JarvisRuntime {
  constructor(ctx, config, { readOrganizationDirectory, readRecentReports, getSystem, executionHeld = false } = {}) {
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
  }
  openDailyStore(file) {
    const previous = this.store;
    this.store = new Store(file);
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
  setDrainGuard(isDraining, isPreflighting) { this.isDraining = isDraining; this.isPreflighting = isPreflighting; }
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
      readOrganizationDirectory: this.readOrganizationDirectory,
      readTurnArtifacts: () => this.projectTurnArtifacts(),
      onInvolvementChange: async (updated, revision) => {
        const refs = [...new Set([updated.activeWorkRef, ...(Array.isArray(updated.workRefs) ? updated.workRefs : [])].filter(Boolean))];
        for (const workRef of refs) {
          try { await this.gateway.propagateMatterAutonomy?.(updated, workRef, revision); } catch {}
        }
      },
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
      return restoreMatterReceipts(this.store, delivery, ref =>
        this.dispatchFromLedger(ledger, ref, delivery.conversationId, workReceipt));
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
      readOrganizationDirectory: this.readOrganizationDirectory,
      readTurnArtifacts: () => this.projectTurnArtifacts(),
      inspectWorks: service?.workAvailability && (refs => service.workAvailability(refs)),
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
    const previousInvolvement = input?.action === 'update' && typeof input?.id === 'string'
      ? this.store.setting('projects-matters')?.value?.matters?.find(item => item?.id === input.id)?.involvement
      : undefined;
    const view = await mutateMatter(this.store, input, this.projectViewOptions());
    if (input?.action === 'update' && input?.involvement === 'auto' && previousInvolvement !== 'auto') {
      const updated = view?.matters?.find(item => item?.id === input.id);
      if (updated && !['done', 'cancelled'].includes(updated.status)) {
        const refs = [...new Set([updated.activeWorkRef, ...(Array.isArray(updated.workRefs) ? updated.workRefs : [])].filter(Boolean))];
        for (const workRef of refs) {
          try { await this.gateway.propagateMatterAutonomy?.(updated, workRef, view.revision); } catch {}
        }
      }
    }
    return view;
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
    const turn = { id: input.id, user: text.trim(), source: 'user', conversationId: binding.conversationId, generation: binding.generation, promptRevision: promptSnapshot.revision,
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
      let lastSaved = 0, latestStart, nativeTurn;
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
        if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
          turn.assistant += frame.chunk.text;
          if (config.stream) emit({ type: 'delta', text: frame.chunk.text });
          if (Date.now() - lastSaved > 250) { this.store.updateTurn(turn); lastSaved = Date.now(); }
        }
        if (frame.type === 'end') {
          // Failed provider attempts must not leak into the accepted answer.
          turn.assistant = project(turn, agent.session.snapshotEvents())?.text || '';
          if (config.stream) emit({ type: 'replace', text: turn.assistant });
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
          showForegroundQuestions(turn);
          applyMatterToTurn(this.store, turn);
          this.store.updateTurn(turn);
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
        () => {
          this.closeSteps.push(...this.detachSteps(), ...this.disposers.splice(0).reverse(), () => this.store.close());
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
  return { text: own.filter(event => event.type === 'assistant/message').flatMap(event => event.data.message.content).filter(block => block.type === 'text').map(block => block.text).join('\n\n'),
    reason: own.find(event => event.type === 'turn/end')?.data.reason };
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
