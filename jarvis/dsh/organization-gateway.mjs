import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandId, fingerprint, isTerminalWork, repeatsFeedback, reviewFailureStates, ticketFailureRef, QuerySchema, SubmitSchema, GatewayLedger } from '../../lib/jarvis-gateway.js';
import { UserError } from '../config.mjs';
import { sqliteStateVersion } from '../store.mjs';
import { matterRequirements, requirementReceiptFor, reworkRequest } from '../projects-matters.mjs';

const unavailable = () => ({ status: 'unavailable', reason: '当前组织的任务引擎未运行，请先在组织架构管理中配置并启动。' });
const invalidProjection = () => ({ status: 'unavailable', reason: '任务状态数据校验未通过，暂无法安全读取当前工单。' });
const conflict = () => ({ status: 'conflict', reason: '任务引用已失效，请重新查询原任务。' });
const uncertain = () => ({ status: 'unavailable', reason: '任务引擎暂不可联系，本次登记结果尚未确认；请先查询原任务，重试仍会使用同一条消息关联。' });

// Held events have no active batch. Preserve their actual source during the
// private recheck without adding a routing claim to the event or model input.
const heldSource = Symbol('held source');

// The manager builds this catalog from reciprocal edges and the tool intersection.
// The original Engine still checks live readiness, authority and material access.
function directDepartment(manager, id) {
  const root = manager?.instances?.get('root'), child = manager?.instances?.get(id);
  return id !== 'root' && child?.config.allowedParents.includes('root') &&
    root?.config.delegationTargets.some(target => target.instanceId === id && target.tools.length);
}

// A direct resume/review can authorize a new scope before the proposed matter
// revision is committed. Verify the exact saved command, including its plan.
function boundControl(store, origin, scope, matter, turn) {
  if (!origin.selectedWorkRef || !matter?.createdAt) return false;
  const row = store.db.prepare(`SELECT * FROM work_control_outbox WHERE matter_id=? AND state='pending'
    AND action IN ('resume','review','answer') AND json_extract(payload,'$.sent.userMessageId')=?`)
    .get(matter.id, origin.userMessageId);
  if (!row) return false;
  const command = JSON.parse(row.payload), { input, sent, binding } = command;
  return input.requestId === row.request_id && input.action === row.action && input.matterId === matter.id &&
    command.workRef === origin.selectedWorkRef && command.createdAt === matter.createdAt &&
    binding.sessionId === origin.sessionId && binding.conversationId === origin.conversationId &&
    binding.generation === origin.generation && sent.operation === 'new' && !command.receipt &&
    sent.quoteDigest === fingerprint(origin.text) && isDeepStrictEqual(sent.scope, requirementReceiptFor(scope)) &&
    (turn ? command.turnId === turn.id && command.turnDigest === sent.quoteDigest :
      !command.turnId && command.at === origin.at && origin.userMessageId === 'matter-control:' + row.request_id);
}

const dispatchScopes = origin => origin.userContext?.requirementsBatch ??
  (origin.userContext?.requirements ? [origin.userContext.requirements] : []);
const projectProof = (input, origin) => fingerprint([origin.source, origin.generation, origin.sessionId, origin.selectedWorkRef,
  origin.text, origin.autonomy, input.request.quote, input.references, dispatchScopes(origin)]);

/** Existing native delivery manifests retain their actual database; a fresh install needs no legacy plugin. */
class DeliveryLedgers {
  constructor(local, legacy, { expected, observed, direct }) {
    this.local = local; this.legacy = legacy; this.expected = expected; this.observed = observed; this.batches = new Map();
    this.direct = direct;
    if (legacy()?.ledger) observed();
  }
  sources() { const old = this.legacy()?.ledger; if (old) this.observed(); return [...new Set([old, this.direct, this.local].filter(Boolean))]; }
  assertComplete() {
    this.sources();
    if (this.expected() && !this.legacy()?.ledger && !this.direct) throw new UserError('旧任务反馈服务暂不可联系，无法安全清空对话；请恢复服务后重试。', 409);
  }
  deliveries(conversationId, selection, batchId) {
    return this.sources().flatMap(ledger => {
      // Only our own ledger has a known, transactional state column. External
      // services may use a different store and must keep their original API.
      let rows;
      if (selection && ledger instanceof GatewayLedger && ledger.deliveries === GatewayLedger.prototype.deliveries) {
        const filter = selection === 'batch' ? 'batch_id=?'
          : selection === 'parked' ? "state='parked'" : "state NOT IN ('projected','parked')";
        rows = ledger.db.prepare(`SELECT value FROM deliveries WHERE conversation_id=? AND ${filter} ORDER BY rowid`)
          .all(conversationId, ...(selection === 'batch' ? [batchId] : [])).map(row => JSON.parse(row.value));
      } else rows = ledger.deliveries(conversationId);
      for (const delivery of rows) this.batches.set(delivery.batchId, ledger);
      return rows;
    });
  }
  parkedDeliveries(conversationId) { return this.deliveries(conversationId, 'parked').filter(item => item.state === 'parked'); }
  pendingCount(conversationId) { return this.sources().reduce((count, ledger) => count + ledger.pendingCount(conversationId), 0); }
  reserve(conversationId, generation, sessionId) {
    const active = this.deliveries(conversationId, 'active').filter(delivery => !['projected', 'parked'].includes(delivery.state));
    const admitted = active.find(delivery => ['admitted', 'committed'].includes(delivery.state));
    if (admitted || active.length) return admitted ?? active[0];
    for (const ledger of this.sources()) {
      const delivery = ledger.reserve(conversationId, generation, sessionId);
      if (delivery) { this.batches.set(delivery.batchId, ledger); return delivery; }
    }
  }
  owner(batchId) {
    const ledger = this.batches.get(batchId);
    if (!ledger || !this.sources().includes(ledger)) throw new Error('Original notification ledger is unavailable');
    return ledger;
  }
  saveDelivery(delivery) {
    this.deliveries(delivery.conversationId, 'batch', delivery.batchId);
    this.owner(delivery.batchId).saveDelivery(delivery);
  }
  supersede(batchId, ids, held) { this.owner(batchId).supersede(batchId, ids, held); }
  async reviewHeld(conversationId, check) {
    for (const ledger of this.sources()) {
      await ledger.reviewHeld?.(conversationId, page => check({ ...page, [heldSource]: ledger }));
    }
  }
  belongsToLegacy(delivery) {
    const source = delivery[heldSource] ?? this.batches.get(delivery.batchId);
    return !!source && source !== this.direct && source !== this.local && source === this.legacy()?.ledger;
  }
  retireReconciled(attempt, review) { this.owner(attempt.batchId).retireReconciled(attempt, review); }
  hasProjectedEvent(...args) { return this.sources().some(ledger => ledger.hasProjectedEvent?.(...args)); }
  transfer(...args) { this.assertComplete(); for (const ledger of this.sources()) ledger.transfer(...args); }
}

/** Preserves native daily history/delivery while new task authority stays inside its owning process. */
export class OrganizationGateway {
  constructor({ dataFile, manager, legacy, binding, adoptedRoot, store, resolveMaterialConstraints, onWorkerDecisions, onActivity }) {
    this.resolveMaterialConstraints = resolveMaterialConstraints;
    this.store = store;
    this.onWorkerDecisions = onWorkerDecisions;
    this.onActivity = onActivity;
    mkdirSync(dirname(dataFile), { recursive: true });
    this.manager = manager; this.legacy = adoptedRoot ? () => undefined : legacy; this.binding = binding;
    this.rootIdentity = adoptedRoot?.identity ?? { deploymentId: 'root', principalId: 'local-user' };
    this.db = new DatabaseSync(dataFile);
    try { this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS operations (message_id TEXT PRIMARY KEY, owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS retired_matter_controls (message_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS root_project_delegations (
        message_id TEXT PRIMARY KEY REFERENCES operations(message_id) ON DELETE CASCADE,
        trigger_id TEXT UNIQUE NOT NULL, conversation_id TEXT NOT NULL, project_id TEXT NOT NULL,
        target_id TEXT NOT NULL, matters TEXT NOT NULL, proof TEXT NOT NULL, work_ref TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS research_requests (issue TEXT PRIMARY KEY, message_id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL, session_id TEXT NOT NULL, generation INTEGER NOT NULL,
        command_id TEXT, work_ref TEXT, received_at TEXT);
      CREATE TABLE IF NOT EXISTS research_sources (issue TEXT PRIMARY KEY REFERENCES research_requests(issue) ON DELETE CASCADE,
        authorization TEXT NOT NULL, snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS works (work_ref TEXT PRIMARY KEY, owner TEXT NOT NULL, conversation_id TEXT NOT NULL,
        title TEXT NOT NULL, received_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS targets (token TEXT PRIMARY KEY, work_ref TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS offline_source_exports (
        work_ref TEXT NOT NULL, command_id TEXT NOT NULL, ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
        files TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(work_ref,ticket_id,assignment_id));
      CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pending_work_refs (conversation_id TEXT NOT NULL, work_ref TEXT NOT NULL,
        PRIMARY KEY(conversation_id,work_ref));
      CREATE TABLE IF NOT EXISTS questions (work_ref TEXT PRIMARY KEY, question_id TEXT);
      CREATE TABLE IF NOT EXISTS artifacts (work_ref TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifact_snapshots (work_ref TEXT PRIMARY KEY, value TEXT NOT NULL, inherited_count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS predecessors (work_ref TEXT PRIMARY KEY, predecessor_work_ref TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bridge_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
      this.legacySeen = this.db.prepare("SELECT value FROM bridge_state WHERE key='legacy_seen'").get()?.value === '1';
      if (!this.db.prepare("SELECT value FROM bridge_state WHERE key='initialized'").get()) {
        if (binding().gatewayManaged) {
          this.db.prepare("INSERT OR REPLACE INTO bridge_state VALUES ('legacy_seen','1')").run(); this.legacySeen = true;
        }
        this.db.prepare("INSERT INTO bridge_state VALUES ('initialized','1')").run();
      }
      this.feedbackLedger = new GatewayLedger(join(dirname(dataFile), 'organization-feedback.sqlite'), { deploymentId: 'daily-organization-feedback', principalId: 'local-user' });
      if (adoptedRoot) this.directLedger = new GatewayLedger(join(adoptedRoot.stateDir, 'jarvis-gateway.sqlite'), adoptedRoot.identity);
      this.deliveryLedgers = new DeliveryLedgers(this.feedbackLedger, this.legacy, { direct: this.directLedger, expected: () => this.legacySeen, observed: () => {
        if (!this.legacySeen) { this.db.prepare("INSERT OR REPLACE INTO bridge_state VALUES ('legacy_seen','1')").run(); this.legacySeen = true; }
      } });
      this.rememberConversation(binding().conversationId);
      if (this.directLedger) this.indexAdoptedWorks();
      this.connectManager(manager);
    } catch (error) { this.directLedger?.close(); this.feedbackLedger?.close(); this.db.close(); throw error; }
    this.closed = false;
    this.lastPendingRef = new Map();
    this.submitting = new Set();
  }
  get ledger() { return this.deliveryLedgers; }
  stateVersion() {
    // The projection database owns work, questions and files. Each delivery
    // ledger independently owns pending events, parked attempts and retries.
    // A legacy query can also read a live ticket outside all these databases.
    if (this.closing || this.closed || this.legacy(true) || (this.legacySeen && !this.directLedger)) return null;
    const versions = [sqliteStateVersion(this.db), sqliteStateVersion(this.feedbackLedger?.db)];
    if (this.directLedger) versions.push(sqliteStateVersion(this.directLedger.db));
    return versions.includes(null) ? null : versions;
  }
  connectManager(manager) {
    this.removeProjectRouter?.();
    this.removeResearchReader?.();
    this.removeResearchReader = undefined;
    this.removeActivityObserver?.();
    this.manager = manager;
    this.removeActivityObserver = undefined;
    // A new owner can recover a queued trigger before another daily turn arrives.
    this.removeProjectRouter = manager?.ctx?.on?.('tools/pre-execute', (execution, next) => {
      if (manager === this.manager && !this.closing) {
        const reason = this.applyProjectRoute(execution);
        if (reason) return { kind: 'deny', reason };
      }
      return next();
    }, { prepend: true });
    this.removeResearchReader = manager?.registerResearchReader?.(source => {
      if (manager !== this.manager) throw new Error('Research source owner changed');
      return this.researchSource(source);
    });
    this.removeActivityObserver = this.onActivity && manager?.observeDelegations?.(() => {
      if (this.manager === manager && !this.closing) this.onActivity();
    });
  }
  // Resolve only a selection authenticated by the daily owner. Names, target
  // suggestions in tags, and quoted commands never choose a department.
  routeRootProjectDelegation(origin) {
    const store = this.store ?? this.manager?.workspaceRuntime?.store;
    const binding = this.binding();
    if (!store || binding?.status !== 'ready' || binding.conversationId !== origin.conversationId ||
        binding.dshSessionId !== origin.sessionId || binding.generation !== origin.generation) return;
    const scopes = dispatchScopes(origin);
    const ids = scopes.map(row => row.matterId);
    if (!ids.length) return;
    const state = store.setting('projects-matters').value;
    const matters = ids.map(id => state.matters.find(m => m.id === id));
    const project = state.projects.find(p => p.id === matters[0]?.projectId);
    if (project?.mode !== 'sj' || !project.defaultOrgId || project.defaultOrgId === 'root') return;
    if (matters.some(m => !m || m.projectId !== project.id ||
        m.conversationId && m.conversationId !== origin.conversationId ||
        origin.selectedWorkRef && !m.workRefs?.includes(origin.selectedWorkRef))) return;
    let control = false, rework;
    if (origin.source === 'user') {
      const turn = store.turn(origin.userMessageId);
      if (turn && (turn.id !== origin.userMessageId || turn.source !== 'user' || turn.human === false || turn.autonomy ||
          turn.user !== origin.text || turn.createdAt !== origin.at || turn.conversationId !== origin.conversationId ||
          turn.generation !== origin.generation || turn.dshSessionId !== origin.sessionId)) return;
      control = ids.length === 1 && boundControl(store, origin, scopes[0], matters[0], turn);
      if (!control) {
        if (!turn || turn.selectedWorkRef !== origin.selectedWorkRef) return;
        const tags = turn.contextTagIds?.filter(id => id.startsWith('matter:')) ?? [];
        if (tags.length ? tags.length !== ids.length || ids.some(id => !tags.includes('matter:' + id)) : !turn.selectedWorkRef) return;
        if (tags.length === 1) rework = reworkRequest(matters[0], turn.user, project);
      }
    } else if (ids.length !== 1 || ids[0] !== origin.autonomy?.matterId || !origin.selectedWorkRef) return;
    if (!control && matters.some((matter, i) => {
      const original = rework ? { ...matter, requirementsEpoch: rework.revision, rework } : matter;
      const { plan: _dispatchPlan, ...scope } = scopes[i];
      return !isDeepStrictEqual(matterRequirements(original, project), scope);
    })) return;
    if (!directDepartment(this.manager, project.defaultOrgId) || !this.removeProjectRouter)
      throw new UserError('项目负责部门暂时无法接收任务，请检查部门设置后重试。', 409);
    return { projectId: project.id, targetId: project.defaultOrgId,
      matters: scopes.map(({ matterId, requirementsRevision }) => ({ matterId, requirementsRevision })) };
  }
  // Pin only the initial acceptance, before native guards and the Engine's own
  // prepareTarget/selectTarget. Never create a second child command: the root
  // ticket and its ordinary delegation own review, pause and cancellation.
  applyProjectRoute(execution) {
    const { name, agent, arguments: args } = execution;
    if (!agent || !['orchestrator_route', 'orchestrator_eval_decide'].includes(name)) return;
    const binding = this.manager.instances?.get('root')?.native?.bindings?.get(agent.id);
    if (binding?.agent !== agent || binding.role !== 'orchestrator' || binding.parent) return;
    const batch = name === 'orchestrator_route';
    const decisions = batch ? args?.decisions : [args];
    if (!Array.isArray(decisions)) return;
    let resolved;
    for (const [index, item] of decisions.entries()) {
      if ((batch ? item?.kind : item?.decision) !== 'accept' || typeof item.trigger_id !== 'string') continue;
      const route = this.db.prepare('SELECT target_id,work_ref FROM root_project_delegations WHERE trigger_id=?').get(item.trigger_id);
      if (!route) continue;
      const scope = binding.policy?.attribution;
      if (scope && (scope.instanceId !== 'root' || scope.role !== 'router' ||
          route.work_ref && scope.workRef !== route.work_ref)) return '分派请求已经变化，请重新核对。';
      if (!directDepartment(this.manager, route.target_id)) return '项目负责部门或权限已变化，请重新核对。';
      if (item.target_instance_ids || item.missing_department || item.target_instance_id != null && item.target_instance_id !== route.target_id)
        return '这个项目已指定负责部门，请选择 ' + route.target_id + '。';
      resolved ??= decisions.slice();
      resolved[index] = Object.freeze({ ...item, target_instance_id: route.target_id });
    }
    if (resolved) execution.arguments = batch ? Object.freeze({ ...args, decisions: Object.freeze(resolved) }) : resolved[0];
  }
  matchesResearchWork(issue, workRef, origin, authorization, releaseSnapshot) {
    if (this.closing || this.closed) return false;
    // Historical queries may originate in a later turn. Release evidence must identify the original grant and all its source bytes.
    const row = this.db.prepare(`SELECT r.message_id, s.snapshot FROM research_requests r
      JOIN research_sources s ON s.issue=r.issue
      JOIN operations o ON o.message_id=r.message_id AND o.owner='root'
      JOIN works w ON w.work_ref=r.work_ref AND w.owner='root' AND w.conversation_id=r.conversation_id
      WHERE r.issue=? AND r.work_ref=? AND s.authorization=? AND r.conversation_id=? AND r.session_id=? AND r.generation=?
        AND r.command_id IS NOT NULL AND r.received_at IS NOT NULL`)
      .get(issue, workRef, authorization, origin.conversationId, origin.sessionId, origin.generation);
    return !!row && (releaseSnapshot === undefined ||
      row.message_id === origin.userMessageId && row.snapshot === JSON.stringify(releaseSnapshot));
  }
  // A reservation without a durable receipt is not a work link. Historical
  // investigations have no source row, unlike the three source-bearing scopes.
  acceptedResearch(issue, binding, snapshot) {
    if (this.closing || this.closed || binding?.status !== 'ready') return;
    const row = this.db.prepare(`SELECT r.message_id, r.work_ref, r.command_id, r.received_at, s.authorization, s.snapshot
      FROM research_requests r
      JOIN operations o ON o.message_id=r.message_id AND o.owner='root'
      JOIN works w ON w.work_ref=r.work_ref AND w.owner='root' AND w.conversation_id=r.conversation_id
      LEFT JOIN research_sources s ON s.issue=r.issue
      WHERE r.issue=? AND r.conversation_id=? AND r.session_id=? AND r.generation=?`)
      .get(issue, binding.conversationId, binding.dshSessionId, binding.generation);
    if (!row?.command_id || !row.received_at || row.snapshot !== (snapshot ? JSON.stringify(snapshot) : null)) return;
    return { userMessageId: row.message_id, workRef: row.work_ref, commandId: row.command_id,
      receivedAt: row.received_at, authorization: row.authorization };
  }
  // A notification can include several works. Keep the research download
  // surface only for registered work in the originating conversation.
  isResearchWork(workRef, turn) {
    if (this.closing || this.closed || !workRef || !turn?.conversationId || !turn.dshSessionId || !Number.isSafeInteger(turn.generation)) return false;
    const row = this.db.prepare(`SELECT r.command_id, r.received_at FROM research_requests r
      JOIN operations o ON o.message_id=r.message_id AND o.owner='root'
      JOIN works w ON w.work_ref=r.work_ref AND w.owner='root' AND w.conversation_id=r.conversation_id
      WHERE r.work_ref=? AND r.conversation_id=? AND r.session_id=? AND r.generation=?`)
      .get(workRef, turn.conversationId, turn.dshSessionId, turn.generation);
    return Boolean(row?.command_id && row.received_at);
  }
  pendingResearchDispatch(issue, origin) {
    const row = this.db.prepare('SELECT * FROM research_requests WHERE issue=?').get(issue);
    return !!row && !row.work_ref && row.message_id === origin.userMessageId &&
      row.conversation_id === origin.conversationId && row.session_id === origin.sessionId &&
      row.generation === origin.generation && this.operationOwner(row.message_id) === 'root';
  }
  researchSource(source) {
    const origin = source?.origin;
    const row = !this.closing && !this.closed && origin && this.db.prepare(`SELECT r.*, s.authorization, s.snapshot FROM research_requests r
      JOIN research_sources s ON s.issue=r.issue WHERE r.message_id=?`).get(origin.userMessageId);
    if (!row || source.kind !== 'jarvis' || source.human !== true || row.authorization !== source.text ||
      origin.originalMessage !== source.text || row.conversation_id !== origin.conversationId ||
      row.generation !== origin.generation || row.session_id !== origin.sessionId ||
      this.operationOwner(row.message_id) !== 'root' ||
      origin.deploymentId !== this.rootIdentity.deploymentId || origin.principalId !== this.rootIdentity.principalId ||
      source.triggerId !== 'jarvis:' + commandId(this.rootIdentity, origin) ||
      (row.command_id && source.triggerId !== 'jarvis:' + row.command_id)) {
      throw new Error('No matching authorized research snapshot');
    }
    return JSON.parse(row.snapshot);
  }
  indexAdoptedWorks() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
    for (let offset = 0; ; offset += 100) {
      const works = this.directLedger.works('', offset, 100);
      for (const work of works) {
        const command = this.directLedger.command(work.commandId)?.command;
        this.rememberWork(work.workRef, 'root', work.conversationId, work.title, command?.receivedAt ?? '');
        this.rememberConversation(work.conversationId);
        if (command) {
          const old = this.db.prepare('SELECT owner FROM operations WHERE message_id=?').get(command.origin.userMessageId)?.owner;
          if (old && old !== 'root') throw new Error('Migrated command conflicts with an existing owner');
          this.db.prepare('INSERT OR IGNORE INTO operations VALUES (?,?)').run(command.origin.userMessageId, 'root');
        }
      }
      if (works.length < 100) break;
    }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  rememberConversation(id) { this.db.prepare('INSERT OR IGNORE INTO conversations(id) VALUES (?)').run(id); }
  work(workRef) { return this.db.prepare('SELECT * FROM works WHERE work_ref=?').get(workRef); }
  authorizeOfflineSourceExports(workRef, files) {
    const work = this.work(workRef), session = this.binding();
    if (this.closing || this.closed || !work || work.owner === 'legacy' || session?.status !== 'ready' ||
        session.conversationId !== work.conversation_id) throw new UserError('请在最初交办任务的对话中确认导出。', 409);
    const target = this.manager?.workspaceExportOwner?.(work.owner, workRef, work.conversation_id);
    if (!target || this.operationOwner(target.userMessageId) !== work.owner)
      throw new UserError('尚未找到正在处理这项任务的工单，请检查任务进度。', 409);
    const saved = this.db.prepare(`INSERT INTO offline_source_exports(work_ref,command_id,ticket_id,assignment_id,files,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(work_ref,ticket_id,assignment_id) DO UPDATE SET files=excluded.files,
      updated_at=excluded.updated_at WHERE command_id=excluded.command_id`)
      .run(workRef, target.commandId, target.ticketId, target.assignmentId, JSON.stringify(files), Date.now());
    if (!saved.changes) throw new UserError('工单已变化，请刷新后重新确认导出文件。', 409);
    return { ok: true, workRef, offlineSourceExports: files };
  }
  offlineSourceExports(instanceId, command, execution) {
    if (!execution || this.closed || command.operation !== 'new' || command.origin.source !== 'user') return;
    const work = this.work(command.workRef);
    if (work?.owner !== instanceId || work.conversation_id !== command.origin.conversationId ||
        this.operationOwner(command.origin.userMessageId) !== instanceId) return;
    const row = this.db.prepare(`SELECT files FROM offline_source_exports WHERE work_ref=? AND command_id=?
      AND ticket_id=? AND assignment_id=?`).get(command.workRef, command.id, execution.ticketId, execution.assignmentId);
    return row && JSON.parse(row.files);
  }
  rememberWork(workRef, owner, conversationId, title = '', receivedAt = '', artifacts, inheritedArtifactCount, preserveCached = false) {
    const old = this.work(workRef);
    if (old && (old.owner !== owner || old.conversation_id !== conversationId)) throw new Error('Task ownership cannot change');
    const changed = !old || title !== '' && old.title !== title || receivedAt !== '' && old.received_at !== receivedAt;
    if (changed) this.db.prepare(`INSERT INTO works VALUES (?,?,?,?,?) ON CONFLICT(work_ref) DO UPDATE SET
      title=CASE WHEN excluded.title='' THEN works.title ELSE excluded.title END,
      received_at=CASE WHEN excluded.received_at='' THEN works.received_at ELSE excluded.received_at END`)
      .run(workRef, owner, conversationId, title, receivedAt);
    const artifactsChanged = artifacts !== undefined && this.rememberArtifacts(workRef, owner, artifacts, inheritedArtifactCount, preserveCached);
    return changed || artifactsChanged;
  }
  rememberArtifacts(workRef, owner, artifacts, inheritedArtifactCount, preserveCached = false) {
    if (!Array.isArray(artifacts) || artifacts.some(item => {
      if (!item || typeof item.title !== 'string' || typeof item.url !== 'string' || item.downloadUrl !== `${item.url}?download=1` || /[?#]/.test(item.url)) return true;
      const instanceId = item.instanceId ?? owner;
      if (!/^[a-z][a-z0-9-]{0,47}$/.test(instanceId)) return true;
      // Remote links arrive only from the owner's validated delegation snapshot, with exact child task provenance.
      if (instanceId !== owner && typeof item.ticketId !== 'string') return true;
      const prefix = `/jarvis/api/system/${encodeURIComponent(instanceId)}/artifacts/${item.ticketId ? `${encodeURIComponent(item.ticketId)}/` : ''}`;
      return !item.url.startsWith(prefix) || item.url.length <= prefix.length;
    })) {
      throw new Error('Invalid verified organization artifacts');
    }
    if (inheritedArtifactCount === undefined) {
      // Older owners may return just the current ticket or a bounded mixed list.
      const inherited = this.inheritedArtifactsFor(workRef);
      inheritedArtifactCount = inherited.length;
      artifacts = [...new Map([...inherited, ...artifacts].map(item => [item.url, item])).values()];
    }
    if (!Number.isSafeInteger(inheritedArtifactCount) || inheritedArtifactCount < 0 || inheritedArtifactCount > artifacts.length) {
      throw new Error('Invalid inherited artifact boundary');
    }
    if (preserveCached === true) {
      const snapshot = this.db.prepare('SELECT * FROM artifact_snapshots WHERE work_ref=?').get(workRef);
      const cached = snapshot ? JSON.parse(snapshot.value) : null;
      const cachedInherited = cached ? cached.slice(0, snapshot.inherited_count) : this.inheritedArtifactsFor(workRef);
      const cachedOwn = cached ? cached.slice(snapshot.inherited_count) : this.ownArtifactsFor(workRef);
      const inherited = [...new Map([...cachedInherited, ...artifacts.slice(0, inheritedArtifactCount)].map(item => [item.url, item])).values()];
      const inheritedUrls = new Set(inherited.map(item => item.url));
      const own = [...new Map([...cachedOwn, ...artifacts.slice(inheritedArtifactCount)].map(item => [item.url, item])).values()]
        .filter(item => !inheritedUrls.has(item.url));
      artifacts = [...inherited, ...own];
      inheritedArtifactCount = inherited.length;
    }
    const value = JSON.stringify(artifacts);
    if (this.db.prepare('SELECT 1 FROM artifact_snapshots WHERE work_ref=? AND inherited_count=? AND value=?')
      .get(workRef, inheritedArtifactCount, value)) return false;
    this.db.prepare('INSERT OR REPLACE INTO artifact_snapshots VALUES (?,?,?)').run(workRef, value, inheritedArtifactCount);
    return true;
  }
  ownArtifactsFor(workRef) {
    const snapshot = this.db.prepare('SELECT * FROM artifact_snapshots WHERE work_ref=?').get(workRef);
    if (snapshot) return JSON.parse(snapshot.value).slice(snapshot.inherited_count);
    // The previous cache merged all ancestors. Keep those rows intact so
    // refreshing a parent cannot change how its older children are decoded.
    const legacy = ref => this.db.prepare('SELECT value FROM artifacts WHERE work_ref=?').get(ref)?.value;
    const stored = legacy(workRef);
    if (!stored) return [];
    const previous = this.db.prepare('SELECT predecessor_work_ref FROM predecessors WHERE work_ref=?').get(workRef);
    if (!previous) return JSON.parse(stored);
    const parent = legacy(previous.predecessor_work_ref);
    if (!parent) return [];
    const inherited = new Set(JSON.parse(parent).map(item => item.url));
    return JSON.parse(stored).filter(item => !inherited.has(item.url));
  }
  inheritedArtifactsFor(workRef) {
    const start = this.work(workRef);
    const collected = [];
    const visited = new Set([workRef]);
    let currentRef = this.db.prepare('SELECT predecessor_work_ref FROM predecessors WHERE work_ref=?').get(workRef)?.predecessor_work_ref;
    for (let depth = 0; currentRef && depth < 8 && !visited.has(currentRef); depth++) {
      visited.add(currentRef);
      const predWork = this.work(currentRef);
      if (!start || !predWork || predWork.owner !== start.owner || predWork.conversation_id !== start.conversation_id) break;
      collected.unshift(...this.ownArtifactsFor(currentRef));
      currentRef = this.db.prepare('SELECT predecessor_work_ref FROM predecessors WHERE work_ref=?').get(currentRef)?.predecessor_work_ref;
    }
    return [...new Map(collected.map(item => [item.url, item])).values()];
  }
  artifactsFor(workRef) {
    const snapshot = this.db.prepare('SELECT value FROM artifact_snapshots WHERE work_ref=?').get(workRef);
    if (snapshot) return JSON.parse(snapshot.value);
    return [...this.inheritedArtifactsFor(workRef), ...this.ownArtifactsFor(workRef)];
  }
  projectedMatterIds(workRef, work) {
    const store = this.store ?? this.manager?.workspaceRuntime?.store;
    const binding = this.binding();
    if (!store?.mattersForWork || binding?.conversationId !== work.conversation_id || binding.status !== 'ready') return {};
    const matterIds = store.mattersForWork(workRef, work.conversation_id);
    return matterIds.length ? { matterIds } : {};
  }
  rememberProjection(owner, projection) {
    if (!projection?.workRef) return projection;
    const old = this.work(projection.workRef);
    if (!old || old.owner !== owner) throw new Error('Task projection has no durable owner');
    this.rememberWork(projection.workRef, owner, old.conversation_id, projection.title ?? '', projection.receivedAt ?? '');
    const { inheritedArtifactCount, artifactsPreserved, matterIds: _untrusted, ...visible } = projection;
    if (projection.workerDecisions?.length) this.onWorkerDecisions?.(projection.workRef, old.conversation_id, projection.workerDecisions);
    Object.assign(visible, this.projectedMatterIds(projection.workRef, old));
    if (projection.artifacts !== undefined) this.rememberArtifacts(projection.workRef, owner, projection.artifacts, inheritedArtifactCount, artifactsPreserved === true);
    const effectiveArtifacts = this.artifactsFor(projection.workRef);
    if (projection.targetToken) this.db.prepare('INSERT OR IGNORE INTO targets VALUES (?,?)').run(projection.targetToken, projection.workRef);
    this.rememberQuestion(projection.workRef, projection.question?.id ?? null);
    return projection.artifacts !== undefined ? { ...visible, artifacts: effectiveArtifacts } : visible;
  }
  call(owner, input) {
    if (this.closing || this.closed || !this.manager?.gateway) return Promise.reject(new Error('Organization task engine is unavailable'));
    return this.manager.gateway(owner, input);
  }
  operationOwner(messageId) {
    return this.db.prepare('SELECT owner FROM operations WHERE message_id=?').get(messageId)?.owner;
  }
  // A lost acknowledgement must rebuild exactly the same owner, predecessor
  // and project route as a successful submission, even across another restart.
  rememberSubmission(owner, origin, { workRef, receivedAt, summary, predecessorWorkRef }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.operationOwner(origin.userMessageId) !== owner) throw new Error('Task ownership changed');
      this.rememberWork(workRef, owner, origin.conversationId, this.work(workRef) ? '' : summary, receivedAt);
      if (predecessorWorkRef && predecessorWorkRef !== workRef) {
        this.db.prepare('INSERT OR IGNORE INTO predecessors VALUES (?,?)').run(workRef, predecessorWorkRef);
        const row = this.db.prepare('SELECT predecessor_work_ref FROM predecessors WHERE work_ref=?').get(workRef);
        if (row?.predecessor_work_ref !== predecessorWorkRef) throw new Error('Task predecessor changed');
      }
      this.db.prepare('UPDATE root_project_delegations SET work_ref=? WHERE message_id=? AND work_ref IS NULL')
        .run(workRef, origin.userMessageId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  // The daily outbox records its intent before we register an owner. Never
  // repeat a submission to discover which side of that boundary was reached.
  async resolveMatterSubmission({ sent, binding, workRef }, { readOnly = false } = {}) {
    const messageId = sent.userMessageId, manager = this.manager;
    const current = () => {
      if (this.closed || this.closing || this.submitting.has(messageId) || this.manager !== manager) return false;
      const actual = this.binding();
      return actual?.status === 'ready' && actual.conversationId === binding.conversationId &&
        actual.dshSessionId === binding.sessionId && actual.generation === binding.generation;
    };
    if (!current()) return;
    const legacy = () => {
      if (!readOnly) return this.legacy();
      try { return this.legacy(true); }
      catch { return undefined; }
    };
    const selected = this.work(workRef) ?? legacy()?.ledger?.work(workRef);
    if (!selected || (selected.conversation_id ?? selected.conversationId) !== binding.conversationId) return;
    if (!readOnly && this.db.prepare('SELECT 1 FROM retired_matter_controls WHERE message_id=?').get(messageId))
      return { status: 'not_submitted' };
    const owner = this.operationOwner(messageId);
    if (readOnly && !owner) return;
    if (owner && owner !== 'legacy' && owner !== 'root') return;
    const identity = owner === 'legacy' ? legacy()?.identity : this.rootIdentity;
    if (!identity) return;
    const id = commandId(identity, sent);
    const read = () => {
      const ledger = owner === 'legacy' ? (readOnly ? legacy()?.ledger : this.legacy(true)?.ledger) : this.directLedger;
      if (ledger) return ledger.command(id) ?? null;
      if (owner !== 'root') return;
      const dir = manager?.instances?.get(owner)?.config?.stateDir;
      if (!dir) return;
      let db;
      try {
        db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'), { readOnly: true });
        db.exec('PRAGMA busy_timeout=5000');
        const principal = db.prepare("SELECT value FROM metadata WHERE key='identity'").get();
        if (!principal || !isDeepStrictEqual(JSON.parse(principal.value), identity)) return;
        const row = db.prepare('SELECT value,transport,consumption FROM commands WHERE id=?').get(id);
        return row ? { command: JSON.parse(row.value), transport: row.transport,
          ...(row.consumption && { consumption: JSON.parse(row.consumption) }) } : null;
      } catch (error) {
        if (readOnly) return;
        throw error;
      } finally { db?.close(); }
    };
    if (owner) {
      let stored = read();
      if (readOnly) return stored ? { status: 'found', owner, identity, stored } : undefined;
      if (stored === null && owner === 'root') {
        // This read is sequenced behind an earlier IPC submit. It neither
        // mints a target token nor wakes a worker. An offline read alone is
        // insufficient proof that an IPC command was never accepted.
        const rows = await this.call(owner, { operation: 'workAvailability', workRefs: [workRef] });
        if (!current() || !Array.isArray(rows) || rows.length !== 1 || rows[0]?.workRef !== workRef ||
            typeof rows[0].canSubmit !== 'boolean' || this.operationOwner(messageId) !== owner) return;
        stored = read();
      }
      if (stored === undefined) return;
      if (stored) return { status: 'found', owner, identity, stored };
    }
    // A missing registration proves that the command never crossed this
    // gateway. Fence a late registration before the user can retry. This is
    // idempotent if the host exits before the daily outbox is retired.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!current() || this.operationOwner(messageId) !== owner) {
        this.db.exec('ROLLBACK');
        return;
      }
      this.db.prepare('INSERT OR IGNORE INTO retired_matter_controls VALUES (?)').run(messageId);
      this.db.exec('COMMIT');
      return { status: 'not_submitted' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  async resolveAutonomy(origin) {
    const result = await this.call('root', { operation: 'resolveAutonomy', origin });
    if (result?.status === 'replayed') {
      this.rememberWork(result.workRef, 'root', origin.conversationId, '', result.receivedAt);
      if (origin.autonomy.operation === 'new') {
        this.db.prepare('INSERT OR IGNORE INTO predecessors VALUES (?,?)').run(result.workRef, origin.selectedWorkRef);
      }
    }
    return result;
  }
  submitAutonomous(raw, origin, verify) {
    return this.submit(raw, origin, undefined, undefined, verify);
  }
  async submit(raw, origin, issue, snapshot, verify) {
    const id = origin?.userMessageId;
    if (this.submitting.has(id)) return { status: 'conflict', reason: '这次交办还在确认，请稍后再试。' };
    this.submitting.add(id);
    try { return await this.submitOnce(raw, origin, issue, snapshot, verify); }
    finally { this.submitting.delete(id); }
  }
  async submitOnce(raw, origin, issue, snapshot, verify) {
    const parsed = SubmitSchema.safeParse(raw);
    if (!parsed.success) return { status: 'needs_clarification', reason: '交办参数不完整或超出支持范围。' };
    const input = parsed.data, legacy = this.legacy();
    const managed = origin?.source === 'background' && origin.autonomy && verify?.() === true;
    if (managed) {
      const work = this.work(origin.selectedWorkRef);
      if (issue || snapshot || work?.owner !== 'root' || work.conversation_id !== origin.conversationId
        || this.db.prepare('SELECT 1 FROM research_requests WHERE work_ref=?').get(origin.selectedWorkRef)) {
        return { status: 'denied', reason: '此任务不在托管范围。' };
      }
    }
    if (!origin || (!managed && (origin.source !== 'user' || origin.autonomy)) || !origin.userMessageId) return { status: 'denied', reason: '后台反馈没有用户交办权限。' };
    if (origin.selectedQuestionId && input.operation !== 'answer') return { status: 'needs_clarification', reason: '当前消息正在回答一个具体问题；请使用该问题的准确关联。' };
    let predecessorWorkRef;
    if (origin.selectedWorkRef && input.operation === 'new') {
      const known = this.work(origin.selectedWorkRef);
      if (known && known.conversation_id !== origin.conversationId) {
        return { status: 'needs_clarification', reason: '当前消息已关联一个任务；如要新建任务，请先取消任务关联。' };
      }
      const proj = known ? await this.get(origin.selectedWorkRef) : await this.legacy()?.query?.({ operation: 'get', workRef: origin.selectedWorkRef });
      if (!known && proj?.conversationId && proj.conversationId !== origin.conversationId) {
        return { status: 'needs_clarification', reason: '当前消息已关联一个任务；如要新建任务，请先取消任务关联。' };
      }
      if (!isTerminalWork(proj)) return { status: 'needs_clarification', reason: '当前消息已关联一个任务；如要新建任务，请先取消任务关联。' };
      predecessorWorkRef = origin.selectedWorkRef;
    }
    if (!origin.conversationId || typeof origin.text !== 'string' || !origin.text.includes(input.request.quote)) return { status: 'denied', reason: '要求必须引用当前真实用户消息中的原文。' };
    const prior = this.operationOwner(origin.userMessageId);
    const previousLegacy = legacy?.identity && legacy.ledger?.command(commandId(legacy.identity, origin));
    if (issue && (previousLegacy || (prior && prior !== 'root'))) return conflict();
    if (snapshot && (!issue || !this.removeResearchReader)) return unavailable();
    let owner, targetWork;
    if (previousLegacy) owner = 'legacy';
    else if (input.operation === 'new') owner = 'root';
    else {
      const target = this.db.prepare('SELECT work_ref FROM targets WHERE token=?').get(input.targetToken);
      const direct = !target && this.directLedger?.getTarget(input.targetToken);
      const historical = !target && !direct && legacy?.ledger?.getTarget(input.targetToken);
      owner = target ? this.work(target.work_ref)?.owner : direct ? 'root' : historical ? 'legacy' : undefined;
      if (!owner) return conflict();
      targetWork = target?.work_ref ?? direct?.workRef ?? historical?.workRef;
    }
    // Resolve independently even if the sender omitted both fields. The
    // signed envelopes are host-only and do not belong in worker IPC.
    const attached = origin.constraintsRequired !== undefined || origin.materialConstraints !== undefined;
    if (input.operation !== 'stop' && (attached || this.resolveMaterialConstraints)) {
      const { constraintsRequired, materialConstraints, ...wire } = origin;
      const workRef = input.operation === 'new' ? 'JW-' + commandId(this.rootIdentity, wire).slice(3, 15) : targetWork;
      const resolved = this.resolveMaterialConstraints?.({ workRef, conversationId: wire.conversationId, constraintsRequired });
      if (resolved?.status !== 'none' || attached) {
        if (owner === 'legacy' || constraintsRequired !== true || resolved?.status !== 'ok' ||
            !isDeepStrictEqual(resolved.constraints, materialConstraints))
          return { status: 'denied', reason: '工作或原件要求已变化，请重新核对。' };
        origin = wire;
      }
    }
    if (managed && (owner !== 'root' || !verify())) return { status: 'denied', reason: '托管授权已变化。' };
    if (prior && prior !== owner) return { status: 'conflict', reason: '这条用户消息已登记另一项操作，不能在重试中改任务归属。' };
    if (owner !== 'legacy' && input.operation === 'new' && input.references.length && legacy?.backend?.available()) {
      try {
        if (legacy.backend.related(input.references).length) return { status: 'unsupported', reason: '该资料已关联到底座现有任务；不自动接管或另建重复任务。' };
      } catch { return { status: 'unavailable', reason: '既有任务的资料关联暂时无法核实，未提交新任务，请稍后重试。' }; }
    }
    // Reserve before IPC. On a lost acknowledgement only the original command can reconcile it.
    let reserved = false;
    if (issue) {
      const { userMessageId, conversationId, sessionId, generation } = origin;
      reserved = this.db.prepare(`INSERT OR IGNORE INTO research_requests
        (issue,message_id,conversation_id,session_id,generation) VALUES (?,?,?,?,?)`)
        .run(issue, userMessageId, conversationId, sessionId, generation).changes === 1;
      if (!reserved) {
        const row = this.db.prepare('SELECT * FROM research_requests WHERE issue=?').get(issue);
        if (!row || row.conversation_id !== conversationId || row.session_id !== sessionId || row.generation !== generation) return conflict();
        if (row.work_ref) {
          const work = this.work(row.work_ref);
          if (work?.owner !== 'root' || work.conversation_id !== conversationId ||
            this.operationOwner(row.message_id) !== 'root' || !row.command_id || !row.received_at) return conflict();
          return { status: row.message_id === userMessageId ? 'replayed' : 'resumed',
            commandId: row.command_id, workRef: row.work_ref, receivedAt: row.received_at };
        }
        if (row.message_id !== userMessageId) return conflict();
      }
    }
    if (snapshot) {
      const encoded = JSON.stringify(snapshot);
      this.db.prepare('INSERT OR IGNORE INTO research_sources VALUES (?,?,?)').run(issue, origin.text, encoded);
      const stored = this.db.prepare('SELECT * FROM research_sources WHERE issue=?').get(issue);
      if (stored.authorization !== origin.text || stored.snapshot !== encoded) return conflict();
    }
    // Commit the destination before IPC; an uncertain result can never be retried against another engine.
    let fresh;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM retired_matter_controls WHERE message_id=?').get(origin.userMessageId)) {
        this.db.exec('ROLLBACK');
        return conflict();
      }
      fresh = this.db.prepare('INSERT OR IGNORE INTO operations VALUES (?,?)').run(origin.userMessageId, owner).changes;
      if (!fresh && this.operationOwner(origin.userMessageId) !== owner) {
        this.db.exec('ROLLBACK');
        return conflict();
      }
      if (fresh && owner === 'root' && input.operation === 'new' && !issue) {
        const route = this.routeRootProjectDelegation(origin);
        if (route) this.db.prepare(`INSERT INTO root_project_delegations
          (message_id,trigger_id,conversation_id,project_id,target_id,matters,proof) VALUES (?,?,?,?,?,?,?)`)
          .run(origin.userMessageId, 'jarvis:' + commandId(this.rootIdentity, origin), origin.conversationId,
            route.projectId, route.targetId, JSON.stringify(route.matters), projectProof(input, origin));
      }
      this.rememberConversation(origin.conversationId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (error instanceof UserError) return { status: 'unavailable', reason: error.message };
      throw error;
    }
    const release = () => {
      if (fresh && !previousLegacy) this.db.prepare('DELETE FROM operations WHERE message_id=? AND owner=?').run(origin.userMessageId, owner);
      if (reserved) this.db.prepare('DELETE FROM research_requests WHERE issue=? AND message_id=? AND work_ref IS NULL').run(issue, origin.userMessageId);
    };
    if (owner !== 'legacy' && this.manager?.status && this.manager.status().instances.find(instance => instance.instanceId === owner)?.phase !== 'running') { release(); return unavailable(); }
    let result;
    const route = this.db.prepare('SELECT * FROM root_project_delegations WHERE message_id=?').get(origin.userMessageId);
    if (route) {
      if (route.conversation_id !== origin.conversationId || input.operation !== 'new' || owner !== 'root' ||
          route.proof !== projectProof(input, origin)) return conflict();
      const tags = origin.userContext?.tags ?? [];
      // Attribution only. Never displace a user tag or mint an asset selection.
      if (tags.length < 10) origin = { ...origin, userContext: { ...origin.userContext, tags: [...tags, {
        kind: 'project_assignment', name: '项目负责部门', contextText: `项目 ${route.project_id} 的负责部门是 ${route.target_id}。`,
      }] } };
    }
    try { result = owner === 'legacy' ? await legacy.submit(input, origin) : await this.call(owner, { operation: 'submit', input, origin }); }
    catch { this.onActivity?.(); return uncertain(); }
    if (owner !== 'legacy' && ['queued', 'replayed'].includes(result?.status)) {
      this.rememberSubmission(owner, origin, { workRef: result.workRef, receivedAt: result.receivedAt,
        summary: input.request.summary, predecessorWorkRef });
      if (issue) this.db.prepare('UPDATE research_requests SET command_id=?,work_ref=?,received_at=? WHERE issue=? AND message_id=?')
        .run(result.commandId, result.workRef, result.receivedAt, issue, origin.userMessageId);
    } else if (['needs_clarification', 'denied', 'unsupported', 'unavailable'].includes(result?.status)) release();
    if (['queued', 'replayed'].includes(result?.status)) this.onActivity?.();
    return result;
  }
  async get(workRef) {
    const work = this.work(workRef);
    if (!work) return this.legacy()?.query?.({ operation: 'get', workRef }) ?? { status: 'not_found' };
    let projection;
    try {
      projection = await this.call(work.owner, { operation: 'query', input: { operation: 'get', workRef } });
    } catch {
      return { workRef, title: work.title, receivedAt: work.received_at, ...this.projectedMatterIds(workRef, work),
        ...unavailable(), canSubmit: false };
    }
    try {
      if (projection?.workRef && projection.workRef !== workRef ||
          projection?.conversationId && projection.conversationId !== work.conversation_id) throw new Error('Mismatched projection');
      return this.rememberProjection(work.owner, projection);
    } catch {
      return { workRef, title: work.title, receivedAt: work.received_at, ...invalidProjection(), canSubmit: false };
    }
  }
  // Private projection for the matter list. Only the durable owner may answer
  // and the reply carries no token, artifact or permission to submit work.
  async workAvailability(workRefs, { includeStatus = false } = {}) {
    const groups = new Map(), result = new Map(), legacyRefs = [];
    const options = includeStatus ? { includeStatus: true } : {};
    const hint = row => ({
      canSubmit: row?.canSubmit === true,
      ...(includeStatus && { status: typeof row?.status === 'string' ? row.status : 'unavailable' }),
    });
    for (const ref of new Set(workRefs)) {
      const work = this.work(ref);
      if (!work) { legacyRefs.push(ref); continue; }
      if (!groups.has(work.owner)) groups.set(work.owner, []);
      groups.get(work.owner).push(ref);
    }
    await Promise.all([...groups].map(async ([owner, refs]) => {
      let rows;
      try { rows = await this.call(owner, { operation: 'workAvailability', workRefs: refs, ...options }); }
      catch { /* Stopped or replaced owner. Never route these references to the legacy gateway. */ }
      const valid = Array.isArray(rows) && rows.length === refs.length
        && refs.every((ref, i) => rows[i]?.workRef === ref && typeof rows[i].canSubmit === 'boolean');
      refs.forEach((ref, i) => result.set(ref, hint(valid && rows[i])));
    }));
    if (!legacyRefs.length) return result;
    const legacy = this.legacy();
    if (legacy?.workAvailability) {
      let hints;
      try { hints = await legacy.workAvailability(legacyRefs, options); }
      catch { /* An unavailable legacy service cannot authorize resuming a ticket. */ }
      for (const ref of legacyRefs) result.set(ref, hint(hints instanceof Map && hints.get(ref)));
      return result;
    }
    // Compatibility for earlier hosts that expose only the original query interface.
    await Promise.all(legacyRefs.map(async ref => {
      try {
        const info = await legacy?.query?.({ operation: 'get', workRef: ref });
        if (!info) return result.set(ref, { canSubmit: false });
        result.set(ref, { status: info?.status, canSubmit: info?.canSubmit });
      } catch { result.set(ref, { canSubmit: false }); }
    }));
    return result;
  }
  async query(raw) {
    const input = QuerySchema.parse(raw);
    if (input.operation === 'get') return this.get(input.workRef);
    const escaped = input.query.replace(/[!%_]/g, value => `!${value}`);
    const match = `%${escaped}%`;
    const count = Number(this.db.prepare("SELECT COUNT(*) AS count FROM works WHERE title LIKE ? ESCAPE '!' OR work_ref LIKE ? ESCAPE '!'").get(match, match).count);
    const selected = this.db.prepare("SELECT work_ref FROM works WHERE title LIKE ? ESCAPE '!' OR work_ref LIKE ? ESCAPE '!' ORDER BY rowid DESC LIMIT ? OFFSET ?")
      .all(match, match, input.limit, input.cursor);
    const compact = item => {
      if (!item || typeof item !== 'object') return item;
      const { artifacts: _artifacts, originalRequest: _originalRequest, references: _references, githubDraftHistory: _history, ...summaryRow } = item;
      if (summaryRow.result && typeof summaryRow.result.summary === 'string' && summaryRow.result.summary.length > 240) {
        summaryRow.result = { ...summaryRow.result, summary: `${summaryRow.result.summary.slice(0, 240)}…` };
      }
      return summaryRow;
    };
    const items = (await Promise.all(selected.map(work => this.get(work.work_ref)))).map(compact);
    if (items.length === input.limit && input.cursor + items.length < count) return { items, nextCursor: input.cursor + items.length };
    const legacyCursor = Math.max(0, input.cursor - count), remaining = input.limit - items.length;
    if (!remaining) {
      const page = await this.legacy()?.query?.({ ...input, cursor: 0, limit: 1 });
      return { items, nextCursor: page?.items?.length ? input.cursor + items.length : null };
    }
    const old = await this.legacy()?.query?.({ ...input, cursor: legacyCursor, limit: remaining });
    items.push(...(old?.items ?? []));
    return { items, nextCursor: old?.nextCursor != null ? count + old.nextCursor : null };
  }
  /** This cache affects reply buttons only; every task mutation is validated inside the actual owner. */
  currentQuestion(workRef) {
    if (this.work(workRef)) return this.db.prepare('SELECT question_id FROM questions WHERE work_ref=?').get(workRef)?.question_id ?? undefined;
    return this.legacy()?.query?.({ operation: 'get', workRef })?.question?.id;
  }
  rememberQuestion(workRef, questionId) {
    const known = this.db.prepare(`SELECT q.question_id FROM works w LEFT JOIN questions q ON q.work_ref=w.work_ref
      WHERE w.work_ref=?`).get(workRef);
    if (!known) return undefined;
    if (known.question_id === questionId) return false;
    this.db.prepare('INSERT INTO questions VALUES (?,?) ON CONFLICT(work_ref) DO UPDATE SET question_id=excluded.question_id')
      .run(workRef, questionId);
    return true;
  }
  async sync() {
    if (this.closing || this.closed || !this.ledger) return;
    if (this.syncing) return this.syncing;
    this.syncing = this.importEvents().finally(() => { this.syncing = undefined; });
    return this.syncing;
  }
  async importEvents() {
    const manager = this.manager;
    let changed = false;
    for (const conversation of this.db.prepare('SELECT * FROM conversations').all()) {
      // Retry the original owner's missing links independently of the event cursor.
      // Rotate bounded reads so a permanently missing link cannot starve later ones.
      const workRefs = this.db.prepare(`SELECT work_ref FROM pending_work_refs WHERE conversation_id=?
        ORDER BY work_ref<=?,work_ref LIMIT 50`).all(conversation.id, this.lastPendingRef.get(conversation.id) ?? '').map(row => row.work_ref);
      const page = await this.call('root', { operation: 'events', conversationId: conversation.id, cursor: Number(conversation.cursor),
        limit: 50, ...(workRefs.length && { workRefs }) });
      if (this.manager !== manager) throw new Error('Organization feedback owner changed');
      if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.nextCursor) || page.nextCursor < Number(conversation.cursor)) throw new Error('Invalid organization feedback page');
      for (const work of page.works ?? []) {
        if (work.conversationId !== conversation.id) throw new Error('Organization feedback conversation mismatch');
        if (this.rememberWork(work.workRef, 'root', work.conversationId, work.title, work.receivedAt,
          work.artifacts, work.inheritedArtifactCount, work.artifactsPreserved === true)) changed = true;
        if (work.workerDecisions?.length) this.onWorkerDecisions?.(work.workRef, work.conversationId, work.workerDecisions);
      }
      for (const item of page.items) {
        changed = true;
        const { cursor, ...event } = item;
        const work = this.work(event.workRef), ref = event.kind === 'question' ? event.attentionId : ticketFailureRef(event);
        // Keep the source's exact evidence even if the work index is temporarily
        // incomplete. It cannot be admitted until the same conversation owns it.
        const unlinked = !work && typeof ref === 'string' && ref.length > 0 && ref.length <= 200
          && typeof event.workRef === 'string' && event.workRef.length > 0 && event.workRef.length <= 200;
        if (event.conversationId !== conversation.id || !event.id || !event.semanticKey ||
            (!unlinked && work?.conversation_id !== conversation.id)) throw new Error('Organization feedback has no verified task binding');
        if (unlinked) this.db.prepare('INSERT OR IGNORE INTO pending_work_refs VALUES (?,?)').run(conversation.id, event.workRef);
        // A real source event is immutable evidence; import before advancing the cursor so retries are safe.
        const identity = `organization:root:${event.id}`;
        const { actionable, ...evidence } = event;
        if (!this.directLedger) this.feedbackLedger.receiveEvent(identity, evidence, { ...event, id: identity, semanticKey: `organization:root:${event.semanticKey}` });
      }
      for (const item of page.questionStates ?? []) {
        const updated = this.rememberQuestion(item.workRef, item.questionId ?? null);
        if (updated === undefined) continue;
        if (updated) changed = true;
        // A late event or an interrupted import may still need deactivation
        // even when the reply button already shows the correct question.
        (this.directLedger ?? this.feedbackLedger).currentQuestion(item.workRef, item.questionId ?? undefined);
      }
      if (workRefs.length) {
        this.lastPendingRef.set(conversation.id, workRefs.at(-1));
        for (const work of page.works ?? []) this.db.prepare('DELETE FROM pending_work_refs WHERE conversation_id=? AND work_ref=?')
          .run(conversation.id, work.workRef);
      }
      if (page.nextCursor !== Number(conversation.cursor)) {
        changed = true;
        this.db.prepare('UPDATE conversations SET cursor=? WHERE id=?').run(page.nextCursor, conversation.id);
      }
    }
    return changed;
  }
  // Ask each durable owner in one read. A normal work query can run the
  // scheduler, mint a token and import decisions into the user's matters.
  async reviewFailures(delivery) {
    const manager = this.manager, groups = new Map(), original = [], review = { obsolete: [], held: [] };
    for (const event of delivery.events) {
      if (ticketFailureRef(event) === undefined) continue;
      const work = this.work(event.workRef);
      if (!work) {
        if (this.ledger.belongsToLegacy(delivery)) original.push(event);
        else review.held.push(event.id);
        continue;
      }
      if (work.conversation_id !== delivery.conversationId) { review.held.push(event.id); continue; }
      if (!groups.has(work.owner)) groups.set(work.owner, []);
      groups.get(work.owner).push(event);
    }
    const legacy = original.length ? this.legacy() : undefined;
    // A missing work link, a stopped owner or a malformed reply cannot vouch
    // for any other owner's failures. Keep only those events for a later read.
    const checks = [...groups].map(async ([owner, events]) => {
      const reports = events.map(event => ({ workRef: event.workRef, failureRef: ticketFailureRef(event) }));
      let rows;
      try { rows = await this.call(owner, { operation: 'failureStates', conversationId: delivery.conversationId, reports }); }
      catch { /* This owner's authority is temporarily unavailable. */ }
      return reviewFailureStates(events, rows);
    });
    if (original.length) checks.push((async () => {
      try {
        const result = await legacy?.reviewFailures?.({ ...delivery, events: original });
        if (Array.isArray(result?.obsolete) && Array.isArray(result.held)) return result;
      } catch { /* The original service can return after a restart. */ }
      return reviewFailureStates(original);
    })());
    const batches = await Promise.all(checks);
    if (this.closed || this.closing || manager !== this.manager || original.length && this.legacy() !== legacy) return null;
    for (const batch of batches) {
      review.obsolete.push(...batch.obsolete);
      review.held.push(...batch.held);
    }
    return review;
  }
  async reviewPending(delivery) {
    const manager = this.manager;
    const stale = await this.reviewFailures(delivery);
    if (!stale) return null;
    for (const event of delivery.events) {
      if (event.kind !== 'question') continue;
      const work = this.work(event.workRef);
      let projection;
      try {
        if (work ? work.conversation_id === delivery.conversationId : this.ledger.belongsToLegacy(delivery))
          projection = await this.get(event.workRef);
      } catch { /* An unavailable owner cannot close the question. */ }
      if (!projection || projection.workRef !== event.workRef || ['unavailable', 'not_found'].includes(projection.status))
        stale.held.push(event.id);
      else if (projection.question?.id !== event.attentionId) stale.obsolete.push(event.id);
    }
    return manager === this.manager && !this.closed && !this.closing ? stale : null;
  }
  async reviewDelivery(delivery) {
    // A missing work link is not proof that this batch belongs to a legacy service.
    const stale = await this.reviewPending(delivery);
    if (!stale) return false;
    if (stale.obsolete.length || stale.held.length) {
      this.ledger.supersede(delivery.batchId, stale.obsolete, stale.held);
      return false;
    }
    const original = delivery.events.filter(event => !this.work(event.workRef));
    const old = this.legacy();
    if (original.length && !old) return false;
    if (original.length && old?.reviewDelivery && !await old.reviewDelivery({ ...delivery, events: original })) return false;
    const obsolete = [];
    const previous = new Map();
    for (const event of delivery.events) {
      if (!this.work(event.workRef)) continue;
      if (repeatsFeedback(previous, event)) { obsolete.push(event.id); continue; }
      if (event.kind === 'failure' || event.kind === 'result') {
        if (event.kind === 'failure' && this.ledger.hasProjectedEvent(delivery.conversationId, event.workRef, 'failure', event.text, event)) {
          if (ticketFailureRef(event) !== undefined || isTerminalWork(await this.get(event.workRef))) {
            obsolete.push(event.id);
          }
        }
        continue;
      }
    }
    if (obsolete.length) {
      this.ledger.supersede(delivery.batchId, obsolete);
      return false;
    }
    return true;
  }
  close() {
    this.closing = true;
    this.closeSteps ??= [
      () => this.removeProjectRouter?.(),
      () => this.removeActivityObserver?.(),
      () => this.removeResearchReader?.(),
      // A failed poll leaves its durable cursor for the next launch.
      () => this.syncing?.catch(() => {}),
      () => this.directLedger?.close(),
      () => this.feedbackLedger.close(),
      () => this.db.close(),
    ];
    this.closePromise ??= Promise.resolve().then(async () => {
      while (this.closeSteps.length) {
        await this.closeSteps[0]();
        this.closeSteps.shift();
      }
      this.closed = true;
    }).catch(error => { this.closePromise = undefined; throw error; });
    return this.closePromise;
  }
}
