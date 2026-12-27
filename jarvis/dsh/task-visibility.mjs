import { DatabaseSync } from 'node:sqlite';
import { existsSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { workMatterLookup } from '../projects-matters.mjs';
import { key, latestAssignment, reportReference, ticketStage } from '../../lib/jarvis-gateway.js';
import { verifiedDelegationArtifacts } from '../../lib/process-runtime.js';
import { UserError } from '../config.mjs';
import { redactText } from '../operation-logs/redact.mjs';
import { artifactTitle } from '../operation-logs/timeline-artifacts.mjs';
import { readArtifactIndex, registeredArtifacts } from './timeline-artifact-files.mjs';

const json = value => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const text = (value, limit = 4000) => {
  if (typeof value !== 'string') return null;
  const clean = redactText(value); return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
};
const orgId = /^[a-z][a-z0-9-]{0,47}$/;
const workId = /^JW-[A-Za-z0-9-]{1,196}$/;
const parallelTargetsOf = assignment => Array.isArray(assignment.executionTargets) && assignment.executionTargets.length > 1
  ? assignment.executionTargets : null;
const singleTargetOf = assignment => assignment.executionTarget ??
  (Array.isArray(assignment.executionTargets) ? assignment.executionTargets[0] : null);
const delegationKey = (ticket, assignment, parallelTarget) => 'process-delegation:out:' +
  (parallelTarget ? key(ticket.id, assignment.id, parallelTarget) : key(ticket.id, assignment.id));
const routeKey = ticket => `process-delegation:route:${ticket.origin.triggerId}`;
const routeTarget = route => typeof route === 'string' ? route : route?.target;
const ticketRecord = (id, value) => value?.id === id && Array.isArray(value.assignments)
  && Array.isArray(value.undelivered) && value.origin ? value : null;

// The parent's binding and snapshot are checked before loading a candidate.
// The child's own mandate must independently name this same delegation.
function verifiedChild({ source, request, snapshot, valid }, candidate) {
  const authority = candidate?.mandate?.basis?.via === 'delegation' && candidate.mandate.basis.delegation;
  return valid && authority && candidate.id === snapshot.ticketId && authority.delegationId === request.delegationId
    && authority.parentInstanceId === source.id && authority.parentTicketId === request.parentTicketId
    && authority.parentAssignmentId === request.parentAssignmentId && authority.parentDecisionId === request.parentDecisionId;
}
const labels = { queued: '等待执行', routing: '正在分派', running: '执行中', waiting: '等待后续事件', blocked: '执行受阻',
  failed: '执行失败', completed: '已完成', stopped: '已停止', rejected: '未接纳', unknown: '当前执行状态未确认', unavailable: '任务状态暂不可读取' };
const active = new Set(['queued', 'routing', 'running']);
function preparationLabel(row) {
  if (row.phase === 'failed') return '接单准备失败';
  if (row.phase === 'stopped') return '接单已停止';
  if (row.phase === 'routed') return '等待接单确认';
  if (row.prepared) return '准备完成，等待接单确认';
  if (row.preparation?.pausedAt != null) return '接单准备已挂起';
  if (row.preparation?.retryAt != null) return '等待重试接单准备';
  return row.phase === 'queued' ? '排队等待接单' : '正在准备接单';
}

function routerIssue(source, failure, step) {
  const cause = { AUTH: '认证失败', RATE_LIMIT: '请求受限', QUOTA: '配额不足', INTERRUPTED: '重试中断' }[failure.code] ?? '请求失败';
  const retryAt = time(failure.retryAt), sent = time(failure.retrySentAt);
  const next = sent ? '已重投，等待决定' : retryAt ? '等待重试' : '请检查该部门的 Router 模型配置';
  const statusLabel = step + (sent ? '已重投，等待决定' : '受阻 · Router ' + cause);
  const summary = [source.name, 'Router', text(failure.model, 200), cause, next].filter(Boolean).join(' · ');
  const status = sent ? 'waiting' : 'blocked';
  return { status, statusLabel, progress: { summary, state: status, source: 'router', at: sent ?? time(failure.at), organizationId: source.id } };
}

/** Every list is explicitly scoped; exact references never authorize access to another conversation. */
export function parseTaskQuery(parameters, detail = false) {
  const input = parameters instanceof URLSearchParams ? parameters : new URLSearchParams(parameters ?? {});
  for (const name of input.keys()) if (!['conversationId', 'organizationId', 'workRef', 'limit', 'cursor'].includes(name)
    || !['organizationId', 'workRef'].includes(name) && input.getAll(name).length !== 1) throw new UserError('任务筛选参数无效');
  const conversationId = input.get('conversationId'), organizations = input.getAll('organizationId'), refs = input.getAll('workRef');
  if (conversationId !== null && (!conversationId || conversationId.length > 200 || /[\u0000-\u001f]/.test(conversationId))) throw new UserError('对话标识无效');
  if (organizations.length > 60 || organizations.some(id => !orgId.test(id)) || new Set(organizations).size !== organizations.length) throw new UserError('组织筛选参数无效');
  if (refs.length > 20 || refs.some(ref => !workId.test(ref)) || new Set(refs).size !== refs.length) throw new UserError('任务引用无效');
  if (detail ? !conversationId || organizations.length || refs.length : Boolean(conversationId) === Boolean(organizations.length)
    || organizations.length && refs.length) throw new UserError('请指定当前对话或需要查看的组织');
  const number = (name, fallback, max) => {
    const value = input.get(name); if (value === null) return fallback;
    if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) throw new UserError('任务分页参数无效');
    return Number(value);
  };
  const limit = number('limit', 20, 20), cursor = number('cursor', 0, 1_000_000);
  if (!limit || refs.length && cursor || detail && (input.has('limit') || input.has('cursor'))) throw new UserError('任务分页参数无效');
  return { conversationId, organizations, refs, limit, cursor };
}

const assignmentView = assignment => assignment ? { id: assignment.id, state: assignment.state,
  startedAt: time(assignment.startedAt), endedAt: time(assignment.endedAt) } : null;
function recordedState(ticket) {
  const stage = ticketStage(ticket);
  if (ticket.cancellation) return { status: ticket.ended ? 'stopped' : 'waiting', statusLabel: ticket.ended ? '已取消' : '正在取消，等待确认', stage };
  if (ticket.ended) {
    const outcome = ticket.ended.outcome;
    return { status: ['completed', 'merged'].includes(outcome) ? 'completed' : 'stopped',
      statusLabel: outcome === 'merged' ? '已合并' : outcome === 'closed' ? '已关闭' : outcome === 'dropped' ? '已结束' : labels[outcome] ?? '已结束', stage };
  }
  if (stage.stage === 'person') return { status: ['blocked', 'delivery'].includes(stage.action) ? 'blocked' : stage.action === 'failed' ? 'failed' : 'waiting',
    statusLabel: { answer: '等待答复', review: '等待验收', blocked: '执行受阻', failed: '执行失败', delivery: '任务输入投递受阻' }[stage.action], stage };
  const wait = ticket.workerHelp?.waiting;
  if (wait && wait.assignmentId === latestAssignment(ticket)?.id && wait.sequence === ticket.workerHelp.sequence
    && wait.inputs === ticket.inputs.length && !ticket.undelivered.length && ticket.workerHelp.requests.some(item => item.status === 'open'))
    return { status: 'waiting', statusLabel: '等待上级补充资料', stage };
  const status = stage.stage === 'working' ? stage.action === 'queued' ? 'queued' : 'running' : 'waiting';
  return { status, statusLabel: labels[status], stage };
}

/** A request owns short-lived read-only handles. It never opens an offline runtime or runs a reconciliation tick. */
class TaskRead {
  constructor(service, { includeStatus = true } = {}) {
    this.service = service; this.runtime = service.runtime; this.system = service.system; this.handles = [];
    this.sources = new Map(); this.failures = new Set(); this.matterIndex = undefined;
    this.instances = new Map(includeStatus ? (this.system?.manager?.status?.().instances ?? []).map(item => [item.instanceId, item]) : []);
  }
  close() { for (const db of this.handles.reverse()) { try { db.close(); } catch { /* Request handles have no writes to commit. */ } } }
  database(id, name) {
    const root = this.system?.rootDir;
    if (!root || !orgId.test(id)) return null;
    const file = join(root, 'instances', id, 'state', name);
    if (!existsSync(file)) return null;
    try {
      const canonicalRoot = realpathSync(root), canonical = realpathSync(file);
      if (relative(join(canonicalRoot, 'instances', id, 'state', name), canonical) !== '') throw new Error('Invalid managed source');
      const db = new DatabaseSync(canonical, { readOnly: true }); this.handles.push(db);
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250; BEGIN'); return db;
    } catch { this.failures.add(id); return null; }
  }
  source(id) {
    if (this.sources.has(id)) return this.sources.get(id);
    const node = this.system?.nodes?.find(node => node.id === id);
    const source = node ? { id, name: node.name, parent: node.parent, phase: this.instances.get(id)?.phase ?? 'unknown',
      core: this.database(id, 'orchestrator.sqlite'), gateway: this.database(id, 'jarvis-gateway.sqlite') } : null;
    this.sources.set(id, source); return source;
  }
  legacy() {
    if (this.legacySource !== undefined) return this.legacySource;
    let legacy, core;
    try {
      const current = this.runtime?.gateway?.service?.();
      // A completed adoption intentionally disconnects the old owner; do not resurrect its archived stores.
      legacy = typeof current?.legacy === 'function' ? current.legacy() : current?.ledger?.db ? current : this.runtime?.gateway?.legacyService?.();
      core = this.runtime?.ctx?.get?.('orchestrator') ?? this.runtime?.ctx?.orchestrator;
    } catch { /* Optional legacy sources. */ }
    this.legacySource = legacy?.ledger?.db ? { id: 'root', name: this.system?.nodes?.find(node => node.id === 'root')?.name ?? '集团中枢',
      parent: null, phase: 'unknown', core: core?.store?.db ?? null, gateway: legacy.ledger.db } : null;
    return this.legacySource;
  }
  org(source) { return { instanceId: source.id, name: source.name }; }
  links(info) {
    if (info?.source?.id !== 'root' || !info.work?.workRef) return {};
    const { workRef, conversationId } = info.work;
    this.matterIndex ??= workMatterLookup(this.runtime?.store);
    const matter = this.matterIndex(workRef, conversationId);
    const previous = info.command?.predecessorWorkRef;
    const predecessor = workId.test(previous ?? '') && previous !== workRef && this.work(info.source, previous);
    return {
      ...(matter && { matter: { id: text(matter.id, 200), title: text(matter.title, 500), status: text(matter.status, 60) } }),
      ...(predecessor && predecessor.work.conversationId === conversationId && { predecessorWorkRef: previous }),
    };
  }
  candidateIssue(source, triggerId) {
    if (!source?.core || !triggerId) return null;
    try {
      const row = source.core.prepare(`SELECT t.value AS thread, d.value AS disposition FROM trigger_thread x
        JOIN thread t ON x.thread=t.key JOIN disposition d ON x.id=d.id WHERE x.id=? AND t.active=1`).all(triggerId);
      for (const item of row) {
        const evaluation = json(item.thread)?.evaluating, disposition = json(item.disposition);
        if (evaluation?.modelFailure && disposition?.evalId === evaluation.id && !disposition.consumption &&
          evaluation.triggerIds.includes(triggerId)) return routerIssue(source, evaluation.modelFailure, '派工');
      }
    } catch { this.failures.add(source.id); }
    return null;
  }
  ticket(source, id) {
    if (!source?.core || typeof id !== 'string') return null;
    try {
      const value = json(source.core.prepare('SELECT value FROM ticket WHERE id=?').get(id)?.value);
      return ticketRecord(id, value);
    } catch { this.failures.add(source.id); return null; }
  }
  tickets(source, ids) {
    if (!source?.core || !ids.size) return new Map();
    try {
      const rows = source.core.prepare('SELECT id, value FROM ticket WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify([...ids]));
      return new Map(rows.map(({ id, value }) => [id, ticketRecord(id, json(value))]));
    } catch { this.failures.add(source.id); return new Map(); }
  }
  kv(source, name) {
    if (!source?.core) return null;
    try { return json(source.core.prepare('SELECT value FROM kv WHERE key=?').get(name)?.value); }
    catch { this.failures.add(source.id); return null; }
  }
  work(source, reference) {
    if (!source?.gateway) return null;
    try {
      const row = source.gateway.prepare('SELECT w.value AS work,c.value AS command,c.transport,c.consumption,c.error FROM work_links w LEFT JOIN commands c ON c.id=w.command_id WHERE w.work_ref=?').get(reference);
      return this.workRow(source, row);
    } catch { this.failures.add(source.id); return null; }
  }
  workRow(source, row) {
    if (!row) return null;
    const work = json(row.work), command = json(row.command);
    if (!workId.test(work?.workRef ?? '') || typeof work.conversationId !== 'string') { this.failures.add(source.id); return null; }
    if (command && (command.id !== work.commandId || command.workRef !== work.workRef || command.origin?.conversationId !== work.conversationId)) { this.failures.add(source.id); return null; }
    return { source, work, command, transport: row.transport, consumption: json(row.consumption), error: row.error };
  }
  draftHistory(work) {
    if (!this.detail || !work?.ticketId || !Array.isArray(work.githubDraftHistory)) return {};
    const rows = [];
    for (const record of work.githubDraftHistory) {
      const binding = record?.registration, summary = text(record?.summary, 20000);
      if (!summary || binding?.ticketId !== work.ticketId || binding.workRef !== work.workRef) continue;
      const pr = record.latest?.pull ?? record.lastVerified?.observation?.pull;
      const url = Number.isSafeInteger(pr?.number) && pr.number > 0 && typeof pr.url === 'string' &&
        pr.url.toLowerCase() === `https://github.com/${binding.repository}/pull/${pr.number}`.toLowerCase() ? pr.url : null;
      rows.push({ summary, checkedAt: time(record.checkedAt), ...(url && { url }) });
    }
    return rows.length ? { githubDraftHistory: rows } : {};
  }
  workForTicket(source, ticket) {
    if (!source?.gateway || !ticket) return null;
    try {
      const trigger = source.core && json(source.core.prepare('SELECT value FROM trigger WHERE id=?').get(ticket.origin.triggerId)?.value);
      const commandId = trigger?.dispatch?.commandId;
      const row = commandId ? source.gateway.prepare('SELECT work_ref FROM work_links WHERE command_id=?').get(commandId)
        : source.gateway.prepare("SELECT work_ref FROM work_links WHERE json_extract(value,'$.ticketId')=? LIMIT 1").get(ticket.id);
      const found = row && this.work(source, row.work_ref);
      return found?.work.ticketId === ticket.id ? found : null;
    } catch { this.failures.add(source.id); return null; }
  }
  incomingParent(source, authority, childTicketId) {
    if (!authority || !orgId.test(authority.parentInstanceId ?? '')) return null;
    const parent = this.source(authority.parentInstanceId), ticket = this.ticket(parent, authority.parentTicketId);
    const assignment = ticket?.assignments.find(item => item.id === authority.parentAssignmentId);
    if (!assignment) return null;
    const targets = assignment.executionTargets, parallel = Array.isArray(targets) && targets.length > 1;
    if (parallel && !targets.includes(source.id)) return null;
    const outKey = parallel ? key(ticket.id, assignment.id, source.id) : key(ticket.id, assignment.id);
    const binding = this.kv(parent, `process-delegation:out:${outKey}`), request = binding?.request;
    if (parallel && binding?.parallelTarget !== source.id
      || ticket.decisionId !== authority.parentDecisionId || !request || request.delegationId !== authority.delegationId
      || request.parentTicketId !== ticket.id || request.parentAssignmentId !== authority.parentAssignmentId
      || request.parentDecisionId !== ticket.decisionId || request.targetInstanceId !== source.id
      || binding.snapshot?.ticketId && childTicketId && binding.snapshot.ticketId !== childTicketId) return null;
    return { source: parent, ticket, binding };
  }
  origin(source, ticket) {
    const seen = new Set();
    while (source && !seen.has(source.id)) {
      seen.add(source.id);
      const direct = this.workForTicket(source, ticket);
      if (direct) return direct;
      const basis = ticket.mandate?.basis;
      const parent = basis?.via === 'delegation' && this.incomingParent(source, basis.delegation, ticket.id);
      if (!parent) break;
      ({ source, ticket } = parent);
    }
    return null;
  }
  logs(source, ticketId, info) {
    const traceId = info ? `work:${info.source.id}:${info.work.workRef}` : `ticket:${source.id}:${ticketId}`;
    return { traceId, url: `#logs?trace=${encodeURIComponent(traceId)}` };
  }
  fresh(source, state, terminal = false) {
    const availability = source?.core && !this.failures.has(source.id) ? source.phase === 'running' ? 'live' : 'stored' : 'unavailable';
    const recordedStatus = state.status;
    if (!terminal && active.has(state.status) && availability !== 'live') return { ...state, recordedStatus, status: 'unknown', statusLabel: labels.unknown, availability };
    return { ...state, recordedStatus, availability };
  }
  report(ticket, source) {
    const report = ticket.assignments.findLast(assignment => assignment.report)?.report;
    if (report) return { summary: text(report.summary), state: report.state, at: time(report.at), source: 'worker-report', organizationId: source.id };
    if (ticket.attention && !ticket.attention.answeredBy) return { summary: text(ticket.attention.question), at: null, source: 'question', organizationId: source.id };
    return null;
  }
  // Only the live parent can attest to an outstanding request. Until its snapshot names
  // a ticket, the child can refine the admission phase but cannot supply Worker data.
  admission(source, child, binding) {
    const { request } = binding, instance = this.instances.get(child?.id);
    if (!child || child.parent !== source.id || source.phase !== 'running' || this.failures.has(source.id)
      || !instance || this.failures.has(child.id) || instance.cleanupPending || instance.explicitlyStopped
      || binding.error || binding.accepted || binding.stopped || binding.finished || binding.handoff || binding.replacement
      || request.operation !== 'submit' || typeof request.delegationId !== 'string' || !request.delegationId
      || typeof request.commandId !== 'string' || !request.commandId
      || !Array.isArray(request.path) || request.path.at(-1) !== source.id || request.path.includes(child.id)
      || new Set(request.path).size !== request.path.length) return null;
    if (child.phase === 'stopped' && this.system.autoWakeChildren && !instance.capabilityHold) return { status: 'routing', statusLabel: '等待唤醒' };
    if (child.phase === 'starting') return { status: 'routing', statusLabel: '部门启动中' };
    if (child.phase !== 'running' || !child.core) return null;
    const row = this.kv(child, `process-delegation:in:${request.delegationId}`);
    if (this.failures.has(child.id)) return null;
    if (!row) return { status: 'routing', statusLabel: '等待接单' };
    if (row.source !== source.id || !['queued', 'preparing', 'routed', 'failed', 'stopped'].includes(row.phase)
      || ['operation', 'commandId', 'delegationId', 'targetInstanceId', 'parentTicketId', 'parentAssignmentId', 'parentDecisionId']
        .some(field => row.request?.[field] !== request[field])) return null;
    if (row.phase === 'routed') {
      const issue = this.candidateIssue(child, row.commands?.[request.commandId]?.trigger?.id);
      if (issue) return issue;
    }
    return { status: ['failed', 'stopped'].includes(row.phase) ? row.phase : 'routing', statusLabel: preparationLabel(row) };
  }
  // A help decision belongs to a single authenticated edge, even when several departments ask for the same version.
  helpView(source, binding, ticket) {
    const { request, snapshot, commands } = binding;
    if (request.taskContext?.materialMode !== 'pull' || !Array.isArray(snapshot.help?.requests)) return [];
    return snapshot.help.requests.flatMap(item => {
      if (item.assignmentId !== snapshot.assignmentId || !item.id || !Number.isSafeInteger(item.revision)) return [];
      const revision = item.revision - ({ open: 0, answered: 1, resolved: 2 }[item.status] ?? Infinity);
      if (revision < 1) return [];
      const matched = item.status === 'open' ? [] : Object.values(commands ?? {}).filter(command => {
        const answer = command.request?.help;
        return !command.rejected && command.request?.delegationId === request.delegationId && answer?.id === item.id
          && answer.revision === revision && snapshot.receipts?.[command.request.commandId] === 'applied';
      });
      if (matched.length > 1) return [];
      const original = matched[0]?.request.help.assignmentId ?? item.assignmentId;
      const id = key('parent-help', request.delegationId, item.id, String(revision), original);
      const record = this.kv(source, 'process-delegation:help:' + id);
      if (!record || record.id !== id || record.delegationId !== request.delegationId || record.ticketId !== ticket.id
        || record.assignmentId !== request.parentAssignmentId || record.request?.assignmentId !== original
        || record.superseded || (original !== item.assignmentId && record.receivingAssignmentId !== item.assignmentId)
        || (matched.length && matched[0].request.commandId !== record.reply)
        || record.request.id !== item.id || record.request.revision !== revision) return [];
      const decision = record.decision;
      const supplier = record.supplier && this.kv(source, 'process-delegation:out:' + key('help-supply', record.supplier));
      const arranged = supplier?.request?.parentTicketId === ticket.id && supplier.request.parentAssignmentId === record.assignmentId
        && supplier.request.delegationId === record.supplier && supplier.request.targetInstanceId === decision?.target_instance_id
        && supplier.supply?.subscribers?.includes(id);
      const failed = record.failure || commands?.[record.reply]?.rejected;
      const incident = !decision && !record.superseded && record.modelFailure;
      const label = failed ? '协调失败，仍需核实' : item.status === 'resolved' ? '接收方已确认补齐'
        : item.status === 'answered' && (!matched[0]?.settled || snapshot.awaitingWorker?.includes(record.reply))
          ? '答复已到部门，等待 Worker 读取'
        : item.status === 'answered' ? 'Worker 已读取答复，待核实补件'
        : ticket.ended || binding.stopped ? '已停止' : incident ? routerIssue(source, incident, '协调').statusLabel
        : record.reply ? '上级已答复，等待送达' : record.attentionId ? '等待用户决定'
        : record.forwarded ? '已转上级协调' : arranged ? (supplier.accepted ? '补件部门已接单' : '已安排补件，待接单')
        : '上级已收到，待处理';
      const owner = arranged ? this.source(supplier.request.targetInstanceId)?.name ?? supplier.request.targetInstanceId : source.name;
      return [{ id, status: item.status, label, owner: text(owner, 200), missing: text(item.missing, 500),
        checks: Array.isArray(item.checks) ? item.checks.map(value => text(value, 200)) : [],
        continuing: text(item.continuing, 500), receivedAt: time(record.receivedAt), decidedAt: time(record.decidedAt),
        ...(record.failure && { error: text(record.failure, 300) }),
        ...(incident && { error: routerIssue(source, incident, '协调').progress.summary, retryAt: time(incident.retryAt) }) }];
    });
  }
  assignmentEdge(source, ticket, assignment, ancestors, fallbackTarget, parallelTarget, binding) {
    const request = binding?.request, snapshot = binding?.snapshot;
    const target = request?.targetInstanceId ?? fallbackTarget;
    if (!target || target === 'local' || !orgId.test(target)) return null;
    const bound = request && (!parallelTarget || parallelTarget === target && binding.parallelTarget === target)
      && request.parentTicketId === ticket.id && request.parentAssignmentId === assignment.id
      && request.parentDecisionId === ticket.decisionId && request.targetInstanceId === target;
    const valid = bound && snapshot && snapshot.delegationId === request.delegationId && snapshot.parentTicketId === ticket.id
      && snapshot.parentAssignmentId === assignment.id && snapshot.childInstanceId === target;
    const child = !ancestors.has(target) && (!binding || bound) ? this.source(target) : null;
    return { source, request, snapshot, target, bound, valid, child };
  }
  projectAssignmentEdge(source, ticket, assignment, ancestors, fallbackTarget, parallelTarget, current) {
    const binding = this.kv(source, delegationKey(ticket, assignment, parallelTarget));
    const edge = this.assignmentEdge(source, ticket, assignment, ancestors, fallbackTarget, parallelTarget, binding);
    if (!edge) return null;
    const { request, snapshot, target, bound, valid, child } = edge;
    const candidate = valid && snapshot.status !== 'pending' ? this.ticket(child, snapshot.ticketId) : null;
    const verified = verifiedChild(edge, candidate);
    const pending = binding && (!snapshot || snapshot.status === 'pending');
    const admission = current && pending && bound && (!snapshot || valid) && snapshot?.ticketId == null && snapshot?.assignmentId == null
      && (snapshot?.receipts?.[request.commandId] ?? 'pending') === 'pending'
      && (!fallbackTarget || fallbackTarget === target) && binding.parallelTarget === parallelTarget
      ? this.admission(source, child, binding) : null;
    const status = pending ? admission?.status ?? 'unknown'
      : !snapshot ? 'routing' : !valid || candidate && !verified ? 'unknown' : snapshot.status;
    const state = verified ? this.fresh(child, recordedState(candidate), Boolean(candidate.ended)) : null;
    const report = valid && !candidate && !pending && snapshot.summary
      ? { summary: text(snapshot.summary), source: 'delegation-snapshot', organizationId: target, at: null } : null;
    let artifacts = [];
    if (this.detail && verified) {
      try { artifacts = verifiedDelegationArtifacts(snapshot); }
      catch { this.failures.add(target); }
    }
    const hop = { from: this.org(source), to: child ? this.org(child) : { instanceId: target, name: target },
      ticketId: ticket.id, assignmentId: assignment.id, delegationId: bound ? request.delegationId : null,
      childTicketId: verified ? candidate.id : null, childAssignmentId: verified ? latestAssignment(candidate)?.id ?? null : null,
      status: state?.status ?? status, statusLabel: admission?.statusLabel ?? state?.statusLabel ?? labels[status] ?? labels.unknown, report, artifacts };
    if (valid && verified) {
      const help = this.helpView(source, binding, ticket);
      if (help.length) hop.help = help;
    }
    const projectedQuestion = verified && ticket.attention && !ticket.attention.answeredBy
      && binding.question?.parentId === ticket.attention.id && binding.question.childId === candidate.attention?.id;
    return { child, candidate: verified ? candidate : null, hop, status, projectedQuestion, admission, pending };
  }
  executionView(source, ticket, ancestors = new Set(), activePath = true) {
    const path = new Set(ancestors).add(source.id), current = latestAssignment(ticket);
    const route = current && !current.executionTarget && !(current.executionTargets?.length > 1)
      ? routeTarget(this.kv(source, routeKey(ticket))) : null;
    let state = this.fresh(source, recordedState(ticket), Boolean(ticket.ended));
    const ownReport = this.report(ticket, source);
    let progress = ownReport;
    const live = activePath && !ticket.ended && !ticket.cancellation && current?.state !== 'ended'
      && state.availability === 'live';
    const needsPerson = state.stage.stage === 'person';
    const admissions = [];
    let updatedAt = time(ticket.updatedAt);
    let execution = { kind: ticket.execution ? 'local' : 'unassigned', instanceId: ticket.execution ? source.id : null,
      name: ticket.execution ? source.name : null, ticketId: ticket.id, workerId: current?.startedAt ? `worker-${ticket.id}` : null,
      assignmentId: current?.id ?? null, assignment: assignmentView(current) };
    const delegations = [];
    for (const assignment of this.detail ? ticket.assignments : current ? [current] : []) {
      const latest = assignment.id === current?.id;
      const parallelTargets = parallelTargetsOf(assignment);
      const targetSpecs = parallelTargets
        ? parallelTargets.map(t => ({ fallback: t, parallel: t }))
        : [{ fallback: assignment.executionTarget ?? (latest ? route : null), parallel: undefined }];
      // Prefer the routed question, then other human actions, then running Workers. Ties use assignment order.
      const priority = stage => stage?.stage === 'person'
        ? ({ answer: 6, delivery: 5, failed: 4, blocked: 3, review: 2 }[stage.action] ?? 2) : 1;
      let selectedPriority = -1;
      for (const spec of targetSpecs) {
        const edge = this.projectAssignmentEdge(source, ticket, assignment, path, spec.fallback, spec.parallel, latest && live && !needsPerson);
        if (!edge) continue;
        const { child, candidate, hop, status } = edge;
        if (latest && hop.delegationId && ownReport?.source === 'worker-report') ownReport.source = 'delegation-snapshot';
        const next = candidate && this.executionView(child, candidate, path, latest && live);
        if (next) hop.report = next.ownReport;
        if (edge.admission) {
          admissions.push({ ...hop.to, ...edge.admission });
          hop.report = edge.admission.progress ?? { summary: hop.to.name + ' ' + hop.statusLabel, source: 'delegation-snapshot', organizationId: child.id, at: null };
        }
        if (next) admissions.push(...next.admissions);
        if (live && latest && !candidate?.ended && status !== 'stopped') {
          for (const gap of hop.help ?? []) {
            if (gap.status === 'resolved') continue;
            const summary = [gap.missing, gap.label, gap.owner, gap.error].filter(Boolean).join(' · ');
            admissions.push({ ...hop.to, status: gap.error ? 'blocked' : 'waiting', statusLabel: summary,
              progress: { summary, source: 'router', at: gap.decidedAt ?? gap.receivedAt, organizationId: source.id } });
          }
        }
        if (this.detail) delegations.push(hop, ...(next?.delegations ?? []));
        if (!latest) continue;
        const childEnded = Boolean(candidate?.ended || (!candidate && ['stopped', 'completed'].includes(status)));
        if (next?.updatedAt && (!updatedAt || next.updatedAt > updatedAt)) updatedAt = next.updatedAt;
        const rank = childEnded ? 0 : edge.projectedQuestion ? 7 : (next?.progress ?? hop.report)?.source === 'router' ? 2
          : next?.execution.workerId && next.state.status === 'running' ? 1.5 : priority(next?.state.stage);
        if (parallelTargets && (rank < priority(state.stage) && state.stage?.stage === 'person' || rank <= selectedPriority)) continue;
        selectedPriority = rank;
        execution = next ? { ...next.execution, kind: 'delegated' } : { kind: 'delegated', instanceId: hop.to.instanceId, name: hop.to.name,
          ticketId: null, workerId: null, assignmentId: null, assignment: null };
        // A lost upstream receipt can block the group while an already admitted
        // department is independently preparing a further handoff.
        if (needsPerson && next?.admissions.length && !edge.projectedQuestion) continue;
        progress = next?.progress ?? hop.report ?? ownReport;
        if (ticket.ended || ticket.cancellation || edge.pending && state.stage.stage === 'person') continue;
        if (edge.admission && !childEnded) {
          state = this.fresh(source, { ...edge.admission, stage: state.stage });
        } else if (childEnded) {
          if (!parallelTargets) state = this.fresh(source, { status: 'waiting', statusLabel: '执行方已结束，等待任务汇总', stage: state.stage });
        } else if (next) {
          state = next.state;
        } else {
          const fallback = labels[status] ? status : 'unknown';
          state = this.fresh(status === 'routing' ? source : { ...child, core: null }, { status: fallback, statusLabel: labels[fallback], stage: state.stage });
        }
      }
    }
    // A completed child must not hide a failure in its parent's review. Keep the producer evidence in the delegation history.
    const review = current?.resultReviews?.at(-1);
    if (!ticket.ended && !ticket.cancellation && !needsPerson && current?.state === 'running'
      && current.report?.state === 'waiting' && review?.modelFailure && !review.decision
      && review.modelFailure.reportRef === reportReference(current)) {
      const issue = routerIssue(source, review.modelFailure, '复核');
      state = this.fresh(source, { status: issue.status, statusLabel: issue.statusLabel, stage: recordedState(ticket).stage });
      progress = issue.progress;
      execution = { kind: 'router', instanceId: source.id, name: source.name, ticketId: ticket.id, workerId: null,
        assignmentId: current.id, assignment: assignmentView(current) };
    }
    if (!ticket.ended && !ticket.cancellation && !needsPerson && current?.state === 'running'
      && current.report?.state === 'waiting' && review?.id && !review.decision && !review.modelFailure) {
      const record = this.kv(source, 'process-delegation:business-results:' + review.id);
      const outcome = record?.assessment?.outcome;
      if (record?.ticketId === ticket.id && record.assignmentId === current.id && ['failed', 'incomplete'].includes(outcome)) {
        const summary = outcome === 'failed' ? '实测结果未达到原验收标准，待处理失败项' : '尚缺同版本的实测记录，不能送验';
        state = this.fresh(source, { status: 'blocked', statusLabel: summary, stage: recordedState(ticket).stage });
        progress = { summary, at: time(record.assessedAt), source: 'router', organizationId: source.id };
        execution = { kind: 'router', instanceId: source.id, name: source.name, ticketId: ticket.id, workerId: null,
          assignmentId: current.id, assignment: assignmentView(current) };
      }
    }
    if (progress?.source === 'router' && progress.at && (!updatedAt || updatedAt < progress.at)) updatedAt = progress.at;
    return { state, progress, updatedAt, execution, delegations, admissions,
      ownReport: admissions.length && ownReport?.summary === 'Waiting for child admission.' ? progress : ownReport };
  }
  projectTicket(source, ticket, info = this.origin(source, ticket)) {
    const assignment = latestAssignment(ticket);
    const decision = assignment?.resultReviews?.at(-1)?.decision;
    const { state, progress, updatedAt, execution, delegations, admissions } = this.executionView(source, ticket);
    const others = admissions.filter(item => item.instanceId !== execution.instanceId || item.statusLabel !== state.statusLabel);
    if (others.length) state.statusLabel += ' · ' + others.map(item => item.name + ' ' + item.statusLabel).join(' · ');
    const workRef = info?.work.workRef ?? null;
    return { id: `${source.id}:${ticket.id}`, workRef, ...this.links(info), title: text(info?.command?.summary ?? info?.work.title ?? ticket.title, 500),
      ticketTitle: text(ticket.title, 500), originalRequest: this.detail ? text(info?.command?.quote, 20000) : null, ticketId: ticket.id,
      conversationId: info?.work.conversationId ?? null, userMessageId: info?.command?.origin?.userMessageId ?? null,
      owner: this.org(info?.source ?? source), organization: this.org(source), ...state, execution, assignment: assignmentView(assignment),
      progress, ...(admissions.length ? { admissions } : {}), ...(ticket.ended?.outcome === 'completed' && decision?.kind === 'accept'
        ? { acceptance: { summary: text(decision.summary), at: time(decision.at) } } : {}),
      receivedAt: time(info?.command?.receivedAt ?? ticket.createdAt),
      updatedAt, ...(this.detail ? { delegations } : {}), ...(source.id === info?.source.id && info.work.ticketId === ticket.id ? this.draftHistory(info.work) : {}),
      logs: this.logs(source, ticket.id, info) };
  }
  projectWork(info) {
    const { source, work, command, consumption, transport } = info, ticket = work.ticketId && this.ticket(source, work.ticketId);
    if (ticket) return this.projectTicket(source, ticket, info);
    const status = work.ticketId ? 'unavailable' : consumption && consumption.outcome !== 'applied' || transport === 'rejected' ? 'rejected'
      : consumption?.outcome === 'applied' ? 'unavailable' : transport === 'recorded' ? 'routing' : 'queued';
    const reason = consumption?.reason ?? info.error;
    const issue = !work.ticketId && !consumption && transport !== 'rejected' && this.candidateIssue(source, command?.triggerId);
    const state = this.fresh(source, { status, statusLabel: labels[status], ...(issue || {}), stage: null });
    return { id: `${source.id}:${work.workRef}`, workRef: work.workRef, ...this.links(info), title: text(command?.summary ?? work.title, 500), ticketTitle: null,
      originalRequest: this.detail ? text(command?.quote, 20000) : null, ticketId: work.ticketId ?? null, conversationId: work.conversationId,
      userMessageId: command?.origin?.userMessageId ?? null, owner: this.org(source), organization: this.org(source), ...state,
      execution: { kind: 'unassigned', instanceId: null, name: null, ticketId: null, workerId: null, assignmentId: null }, assignment: null,
      progress: issue ? issue.progress : reason ? { summary: text(reason), at: time(consumption?.at), source: 'command', organizationId: source.id } : null,
      receivedAt: time(command?.receivedAt), updatedAt: issue ? issue.progress.at : time(consumption?.at), ...this.draftHistory(work), logs: this.logs(source, work.ticketId ?? work.workRef, info) };
  }
  workPage(source, conversationId, refs, limit, cursor, unassigned) {
    if (!source?.gateway) return { items: [], total: 0 };
    const where = [], values = [];
    if (conversationId) { where.push("json_extract(w.value,'$.conversationId')=?"); values.push(conversationId); }
    if (refs.length) { where.push(`w.work_ref IN (${refs.map(() => '?').join(',')})`); values.push(...refs); }
    if (unassigned) {
      where.push("json_extract(w.value,'$.ticketId') IS NULL");
      where.push(unassigned === 'active' ? "c.consumption IS NULL AND c.transport!='rejected'" : "(c.consumption IS NOT NULL OR c.transport='rejected')");
    }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    try {
      const total = Number(source.gateway.prepare(`SELECT COUNT(*) AS n FROM work_links w LEFT JOIN commands c ON c.id=w.command_id${clause}`).get(...values).n);
      const rows = source.gateway.prepare(`SELECT w.value AS work,c.value AS command,c.transport,c.consumption,c.error FROM work_links w LEFT JOIN commands c ON c.id=w.command_id${clause} ORDER BY w.rowid DESC LIMIT ? OFFSET ?`).all(...values, limit, cursor);
      return { items: rows.map(row => this.workRow(source, row)).filter(Boolean).map(info => this.projectWork(info)), total };
    } catch { this.failures.add(source.id); return { items: [], total: 0 }; }
  }
  fallbackPage(conversationId, refs, limit, cursor) {
    const db = this.runtime?.gateway?.service?.()?.db;
    if (!db) return { items: [], total: 0 };
    const where = ['conversation_id=?'], values = [conversationId];
    if (refs.length) { where.push(`work_ref IN (${refs.map(() => '?').join(',')})`); values.push(...refs); }
    try {
      const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM works WHERE ${where.join(' AND ')}`).get(...values).n);
      const rows = db.prepare(`SELECT * FROM works WHERE ${where.join(' AND ')} ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(...values, limit, cursor);
      return { total, items: rows.map(row => this.projectWork({ source: { id: row.owner === 'legacy' ? 'root' : row.owner, name: this.system?.nodes?.find(node => node.id === row.owner)?.name ?? (row.owner === 'legacy' ? '集团中枢' : row.owner),
        phase: 'unknown', core: null }, work: { workRef: row.work_ref, title: row.title, conversationId: row.conversation_id, ticketId: null },
        command: { summary: row.title, receivedAt: row.received_at }, consumption: { outcome: 'applied' } })) };
    } catch { this.failures.add('root'); return { items: [], total: 0 }; }
  }
  conversation(input) {
    const root = this.source('root'), legacy = this.legacy();
    const sources = [root, legacy].filter((source, index, list) => source?.gateway && list.findIndex(item => item?.gateway === source.gateway) === index);
    let offset = input.cursor, remaining = input.limit + 1, items = [];
    for (const source of sources) {
      const page = this.workPage(source, input.conversationId, input.refs, remaining, offset);
      items.push(...page.items); remaining -= page.items.length; offset = Math.max(0, offset - page.total);
      if (!remaining) break;
    }
    if (!sources.length || !items.length && this.failures.size) items = this.fallbackPage(input.conversationId, input.refs, remaining, offset).items;
    const unique = [...new Map(items.map(item => [item.workRef, item])).values()];
    return { available: sources.length > 0 && !this.failures.size, items: unique.slice(0, input.limit),
      nextCursor: unique.length > input.limit ? input.cursor + input.limit : null };
  }
  preparation(source, row) {
    const request = row.request, parent = this.incomingParent(source, { ...request, parentInstanceId: row.source }, null);
    const info = parent && this.origin(parent.source, parent.ticket);
    const status = row.phase === 'queued' ? 'queued' : row.phase === 'stopped' ? 'stopped' : row.phase === 'failed' ? 'failed' : 'routing';
    const command = row.commands?.[request.commandId], sourceAt = command?.at;
    const issue = row.phase === 'routed' && this.candidateIssue(source, command?.trigger?.id);
    const workRef = info?.work.workRef ?? null;
    return { id: `${source.id}:delegation:${request.delegationId}`, workRef, ...this.links(info),
      title: text(info?.command?.summary ?? info?.work.title ?? request.text, 500), ticketTitle: null,
      originalRequest: this.detail ? text(info?.command?.quote ?? request.taskContext?.source?.text, 20000) : null, ticketId: null,
      conversationId: info?.work.conversationId ?? null, userMessageId: info?.command?.origin?.userMessageId ?? null,
      owner: this.org(info?.source ?? parent?.source ?? source), organization: this.org(source), ...this.fresh(source, { status, statusLabel: preparationLabel(row), ...(issue || {}), stage: null }),
      execution: { kind: 'local', instanceId: source.id, name: source.name, ticketId: null, workerId: null, assignmentId: null }, assignment: null,
      progress: issue ? issue.progress : row.error || row.summary ? { summary: text(row.error ?? row.summary), at: null, source: 'delegation-snapshot', organizationId: source.id } : null,
      receivedAt: time(info?.command?.receivedAt ?? sourceAt), updatedAt: issue ? issue.progress.at : null, logs: this.logs(source, `delegation:${request.delegationId}`, info) };
  }
  preparationPage(source, limit, offset, terminal) {
    try {
      // Pending/preparing delegations have no Core ticket yet. Exclude admitted identities so one child task appears once.
      // Build the admitted set once per query. Local tickets have no delegation ID and must not poison NOT IN with NULL.
      const pending = `FROM kv k WHERE k.key LIKE 'process-delegation:in:%'
        AND json_extract(k.value,'$.phase') ${terminal ? 'IN' : 'NOT IN'} ('stopped','failed')
        AND (json_extract(k.value,'$.request.delegationId') IS NULL OR json_extract(k.value,'$.request.delegationId') NOT IN (
          SELECT json_extract(t.value,'$.mandate.basis.delegation.delegationId') FROM ticket t
          WHERE json_extract(t.value,'$.mandate.basis.delegation.delegationId') IS NOT NULL))`;
      const total = Number(source.core.prepare(`SELECT COUNT(*) AS n ${pending}`).get().n);
      if (offset >= total) return { total, items: [] };
      const rows = source.core.prepare(`SELECT k.value ${pending} ORDER BY k.rowid DESC LIMIT ? OFFSET ?`).all(limit, offset);
      return { total, items: rows.flatMap(row => {
        const incoming = json(row.value);
        return incoming?.request?.targetInstanceId === source.id ? [this.preparation(source, incoming)] : [];
      }) };
    } catch { this.failures.add(source.id); return { total: 0, items: [] }; }
  }
  ticketPage(source, limit, offset, terminal) {
    try {
      const clause = `WHERE json_extract(value,'$.ended') IS ${terminal ? 'NOT ' : ''}NULL`;
      const total = Number(source.core.prepare(`SELECT COUNT(*) AS n FROM ticket ${clause}`).get().n);
      const rows = source.core.prepare(`SELECT id FROM ticket ${clause} ORDER BY json_extract(value,'$.updatedAt') DESC,id DESC LIMIT ? OFFSET ?`).all(limit, offset);
      return { total, items: rows.flatMap(row => { const ticket = this.ticket(source, row.id); return ticket ? [this.projectTicket(source, ticket)] : []; }) };
    } catch { this.failures.add(source.id); return { total: 0, items: [] }; }
  }
  organization(id, limit, cursor) {
    const source = this.source(id);
    if (!source) throw new UserError('未找到已保存的组织', 404);
    const result = { instanceId: id, name: source.name, phase: source.phase, availability: source.core ? source.phase === 'running' ? 'live' : 'stored' : 'unavailable', items: [], nextCursor: null };
    if (!source.core) return result;
    let offset = cursor, remaining = limit + 1;
    const take = query => {
      if (!remaining) return;
      const page = query(remaining, offset);
      result.items.push(...page.items); remaining -= page.items.length; offset = Math.max(0, offset - page.total);
    };
    take((size, skip) => this.workPage(source, null, [], size, skip, 'active'));
    take((size, skip) => this.preparationPage(source, size, skip, false));
    take((size, skip) => this.ticketPage(source, size, skip, false));
    take((size, skip) => this.ticketPage(source, size, skip, true));
    take((size, skip) => this.preparationPage(source, size, skip, true));
    take((size, skip) => this.workPage(source, null, [], size, skip, 'terminal'));
    if (this.failures.has(id)) result.availability = 'unavailable';
    result.nextCursor = result.items.length > limit ? cursor + limit : null;
    result.items = result.items.slice(0, limit); return result;
  }
}

const producedAt = (ticket, assignment) => time(assignment.report?.at) || time(assignment.endedAt)
  || time(assignment.startedAt) || time(ticket.updatedAt);

function timelineRecords(source, keys) {
  const names = [...keys];
  if (!names.length) return new Map();
  try {
    const rows = source.core.prepare('SELECT key, value FROM kv WHERE key IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(names));
    return new Map(rows.map(row => [row.key, json(row.value)]));
  } catch { return null; }
}

// A single initial selection lives on the trigger. Resolve all such routes
// together before computing outgoing keys, so even a queued local task has none.
function* timelineEdges(reader, source, parents) {
  const routes = new Set(), lookups = new Map();
  for (const { ticket } of parents) {
    if (ticket.origin.triggerId && ticket.assignments.some(item => item && singleTargetOf(item) == null)) routes.add(routeKey(ticket));
  }
  const selections = timelineRecords(source, routes);
  if (!selections) return;
  for (const { ticket, ancestors } of parents) {
    const route = routeKey(ticket);
    const fallback = routeTarget(selections.get(route));
    for (const assignment of ticket.assignments) {
      if (typeof assignment?.id !== 'string' || !assignment.id) continue;
      const parallel = parallelTargetsOf(assignment);
      for (const target of parallel ?? [singleTargetOf(assignment) ?? fallback]) {
        // An old delegation can lack a route but retain its verified binding.
        // Never infer a target from a stray binding for a local execution.
        if (target == null) {
          if (ticket.execution || selections.has(route)) continue;
        } else if (typeof target !== 'string' || target === 'local' || !orgId.test(target) || ancestors.has(target)) continue;
        const parallelTarget = parallel ? target : undefined;
        lookups.set(delegationKey(ticket, assignment, parallelTarget), { ticket, ancestors, assignment, target, parallelTarget });
      }
    }
  }
  const rows = timelineRecords(source, lookups.keys());
  if (!rows) return;
  for (const [name, { ticket, ancestors, assignment, target, parallelTarget }] of lookups) {
    const binding = rows.get(name), actual = binding?.request?.targetInstanceId;
    if (typeof actual !== 'string' || target != null && actual !== target) continue;
    const edge = reader.assignmentEdge(source, ticket, assignment, ancestors, target, parallelTarget, binding);
    if (!edge?.valid || !edge.child?.core || edge.snapshot.status === 'pending' || typeof edge.snapshot.ticketId !== 'string') continue;
    if (![edge.request.delegationId, edge.request.parentDecisionId].every(id => typeof id === 'string' && id.trim())) continue;
    yield { edge, ancestors };
  }
}

function collectTimelineArtifacts(reader, source, ticket, cache) {
  const visited = new Set([source.id + ':' + ticket.id]), indexes = new Map(), groups = new Map(), rollups = [];
  let level = [{ source, ticket, ancestors: new Set([source.id]) }];
  while (level.length) {
    const links = [];
    for (const [owner, parents] of Map.groupBy(level, entry => entry.source)) {
      if (!indexes.has(owner)) indexes.set(owner, readArtifactIndex(cache, reader.system, owner));
      const group = groups.get(owner.id) ?? new Map();
      for (const { ticket } of parents) {
        if (group.size >= 100) break;
        for (const { artifact, assignment } of registeredArtifacts(indexes.get(owner), owner, ticket)) {
          artifact.at = assignment ? producedAt(ticket, assignment) : null;
          group.set(artifact.url, artifact);
          if (group.size === 100) break;
        }
      }
      if (group.size) groups.set(owner.id, group);
      for (const link of timelineEdges(reader, owner, parents)) links.push(link);
    }
    // Parents can converge on the same department. Fetch its tickets together,
    // then verify each mandate against its own parent before visiting it.
    level = [];
    for (const [child, entries] of Map.groupBy(links, link => link.edge.child)) {
      const tickets = reader.tickets(child, new Set(entries.map(({ edge }) => edge.snapshot.ticketId)));
      for (const { edge, ancestors } of entries) {
        const candidate = tickets.get(edge.snapshot.ticketId);
        if (!verifiedChild(edge, candidate)) continue;
        const id = child.id + ':' + candidate.id;
        if (visited.has(id)) continue;
        visited.add(id);
        level.push({ source: child, ticket: candidate, ancestors: new Set(ancestors).add(child.id) });
        if (edge.snapshot.artifacts?.length) rollups.push(edge.snapshot);
      }
    }
  }
  // Only enrich registered URLs. Prefer the nearest producer's title to a
  // more distant ancestor's rollup after all descendants have been checked.
  for (const snapshot of rollups.reverse()) {
    let items;
    try { items = verifiedDelegationArtifacts(snapshot); }
    catch { continue; }
    for (const item of items) {
      const registered = groups.get(item.instanceId)?.get(item.url);
      if (!registered || registered.ticketId !== item.ticketId || registered.title !== registered.name ||
        item.assignmentId != null && registered.assignmentId !== item.assignmentId) continue;
      registered.title = artifactTitle(item.title, registered.name);
    }
  }
  return new Map([...groups].map(([id, group]) => [id, [...group.values()]]));
}

/** Bounded projections over existing authority and immutable associations. No task state is stored here. */
export class TaskVisibility {
  #artifactIndexes = new Map();
  constructor({ runtime, system } = {}) { this.runtime = runtime; this.system = system; }
  timelineArtifacts(traceId) {
    const match = typeof traceId === 'string' && /^(work|ticket):([^:]+):(.+)$/.exec(traceId);
    if (!match || !orgId.test(match[2]) || match[1] === 'work' && !workId.test(match[3])) return new Map();
    const [, type, owner, reference] = match, reader = new TaskRead(this, { includeStatus: false });
    try {
      let source = reader.source(owner), ticketId = reference;
      if (type === 'work') {
        const info = reader.work(source, reference) ?? (owner === 'root' ? reader.work(reader.legacy(), reference) : null);
        if (info?.work.workRef !== reference) return new Map();
        source = info.source;
        ticketId = info.work.ticketId;
      }
      const ticket = reader.ticket(source, ticketId);
      return ticket ? collectTimelineArtifacts(reader, source, ticket, this.#artifactIndexes) : new Map();
    } finally { reader.close(); }
  }
  binding(conversationId) {
    const binding = this.runtime?.store?.sessionBinding?.();
    if (!binding || binding.conversationId !== conversationId) throw new UserError('未找到当前对话的任务', 404);
    return structuredClone(binding);
  }
  list(parameters) {
    const input = parseTaskQuery(parameters), binding = input.conversationId ? this.binding(input.conversationId) : null;
    const reader = new TaskRead(this), observedAt = new Date().toISOString();
    try {
      if (binding) return { ...reader.conversation(input), observedAt, conversationId: input.conversationId, binding };
      const organizations = input.organizations.map(id => reader.organization(id, input.limit, input.cursor));
      return { available: organizations.every(item => item.availability !== 'unavailable'), observedAt, organizations,
        ...(organizations.length === 1 ? { organization: organizations[0], items: organizations[0].items, nextCursor: organizations[0].nextCursor } : {}) };
    } finally { reader.close(); }
  }
  // Unlike the general history view, an authorization link cannot use a
  // fallback projection when the original root command is unreadable.
  matchesResearchReceipt(binding, receipt, text) {
    if (!workId.test(receipt.workRef)) return false;
    const reader = new TaskRead(this);
    try {
      const info = reader.work(reader.source('root'), receipt.workRef);
      const command = info?.command, origin = command?.origin, identity = this.runtime.gateway.organization.rootIdentity;
      return command?.operation === 'new' && command.workRef === receipt.workRef && command.id === receipt.commandId &&
        command.receivedAt === receipt.receivedAt && command.quote === text &&
        command.identity?.deploymentId === identity.deploymentId && command.identity?.principalId === identity.principalId &&
        origin?.source === 'user' && origin.userMessageId === receipt.userMessageId && origin.text === text &&
        origin.conversationId === binding.conversationId && origin.generation === binding.generation && origin.sessionId === binding.dshSessionId;
    } finally { reader.close(); }
  }
  detail(reference, parameters) {
    if (!workId.test(reference)) throw new UserError('任务引用无效');
    const input = parseTaskQuery(parameters, true), binding = this.binding(input.conversationId), reader = new TaskRead(this);
    try {
      reader.detail = true;
      const result = reader.conversation({ ...input, refs: [reference], limit: 1, cursor: 0 });
      if (!result.items.length) throw new UserError('未找到当前对话的任务', 404);
      return { available: result.available, observedAt: new Date().toISOString(), conversationId: input.conversationId, binding, item: result.items[0] };
    } finally { reader.close(); }
  }
  detailByRef(reference) {
    if (!workId.test(reference)) return null;
    const reader = new TaskRead(this);
    try {
      reader.detail = true;
      for (const src of [reader.source('root'), reader.legacy()]) {
        if (!src) continue;
        const info = reader.work(src, reference);
        if (info) return reader.projectWork(info);
      }
      return null;
    } finally { reader.close(); }
  }
}
