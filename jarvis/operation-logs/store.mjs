import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { UserError } from '../config.mjs';
import { redact, redactText } from './redact.mjs';
import { reviewFailure } from './correlation.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
// Native live events and their persisted JSON may have different object key order.
// Preserve array order and the entire envelope, including sourceEventSeqs and surfaceOp.
const eventFingerprint = event => digest(JSON.stringify(event, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value));
const MAX_DETAIL_BYTES = 4 * 1024 * 1024;
const clip = (text, length = 400) => text.length > length ? text.slice(0, length) + '…' : text;
const cleanLine = (value, max = 220) => clip(String(value ?? '').replace(/\s+/g, ' ').trim(), max);
const VALID_MODES = new Set(['', 'all', 'key', 'milestones']);

const NOISE_EVENTS_SQL = [
  'step/start', 'step/end', 'job/registered', 'job/settled', 'request/context',
  'request/header', 'turn/start', 'turn/end', 'system/message', 'developer/message',
  'assistant/attempt', 'agent/inbox/spliced', 'approval/policy', 'permission/preset', 'sandbox/mode',
].map(event => `'${event}'`).join(',');

const KEY_MODE_SQL = `(level IN ('warn','error') OR (event NOT IN (${NOISE_EVENTS_SQL}) AND event NOT LIKE 'session-log-%' AND NOT (event='assistant/message' AND summary='assistant/message')))`;

const MILESTONE_MODE_SQL = `(level IN ('warn','error') OR event LIKE 'gateway/%' OR event IN ('core/ticket/snapshot','core/decision/snapshot','instance/process-delegation/out/snapshot','instance/process-delegation/in/snapshot','instance/start','instance/ready','instance/stop','instance/exit','instance/initialization-failed','instance/lifecycle-gap','user/message') OR (event='tool/call' AND json_extract(refs,'$.toolName') IN ('orchestrator_report','orchestrator_decide','orchestrator_ack','jarvis_work_submit','delegation_prepare','delegation_submit')) OR (event='assistant/message' AND summary!='assistant/message'))`;

/** Extract a concise, redacted single-line preview from tool/call arguments without altering raw storage. */
export function toolCallPreview(name, rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') return '';
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return '';
    try { parsed = JSON.parse(trimmed); } catch {
      const masked = trimmed.replace(/\b(add-(?:generic|internet)-password\b[^\n]*?\s-w\s+)(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\S+)/gi, '$1[REDACTED]');
      return cleanLine(redactText(masked), 220);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return cleanLine(redactText(String(parsed)), 220);
  }
  const safe = redact(parsed);
  const tool = String(name || '').toLowerCase();
  let text = '';
  if (['bash', 'pwsh', 'shell'].includes(tool)) {
    const cmd = typeof safe.command === 'string' ? safe.command
      : typeof safe.cmd === 'string' ? safe.cmd
      : typeof safe.script === 'string' ? safe.script : '';
    const maskedCmd = cmd.replace(/\b(add-(?:generic|internet)-password\b[^\n]*?\s-w\s+)(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\S+)/gi, '$1[REDACTED]');
    const desc = typeof safe.description === 'string' ? safe.description : '';
    text = desc && maskedCmd ? `${desc} · ${maskedCmd}` : (maskedCmd || desc);
  } else if (['read', 'write', 'edit', 'read_image', 'view_file', 'write_to_file', 'replace_file_content'].includes(tool)) {
    text = safe.file_path || safe.filePath || safe.path || safe.TargetFile || safe.AbsolutePath || '';
  } else if (['grep', 'glob', 'grep_search', 'find_by_name'].includes(tool)) {
    text = [safe.pattern || safe.Query || safe.Pattern, safe.path || safe.SearchPath || safe.SearchDirectory].filter(Boolean).join(' @ ');
  } else if (tool === 'orchestrator_report') {
    text = [safe.state, safe.summary].filter(Boolean).join(' · ');
  } else if (tool === 'orchestrator_decide') {
    text = [safe.action, safe.targetInstanceId || safe.target_instance_id, safe.reason].filter(Boolean).join(' · ');
  } else if (tool === 'orchestrator_ack') {
    text = safe.text || safe.summary || '';
  } else if (tool === 'jarvis_work_submit') {
    text = [safe.operation, safe.workRef, safe.request?.summary || safe.text].filter(Boolean).join(' · ');
  } else if (tool === 'jarvis_work_query') {
    text = [safe.operation, safe.workRef || safe.query].filter(Boolean).join(' · ');
  } else if (tool.startsWith('delegation_')) {
    text = [safe.targetInstanceId || safe.target_instance_id, safe.summary || safe.text].filter(Boolean).join(' · ');
  }
  if (!text) {
    text = Object.entries(safe)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .slice(0, 3)
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join(' ');
  }
  return cleanLine(redactText(text), 220);
}

const item = row => ({ id: Number(row.id), at: row.at, organizationId: row.organization_id, organizationName: row.organization_name,
  role: row.role, level: row.level, event: row.event, title: row.title, summary: row.summary, traceId: row.trace_id,
  refs: JSON.parse(row.refs), historical: Boolean(row.historical) });

export function parseQuery(parameters) {
  const input = parameters instanceof URLSearchParams ? parameters : new URLSearchParams(parameters ?? {});
  const allowed = new Set(['before','limit','organization','role','level','q','trace','mode']);
  for (const key of input.keys()) if (!allowed.has(key) || input.getAll(key).length !== 1) throw new UserError('日志筛选参数无效');
  const number = (key, fallback, maximum) => {
    const raw = input.get(key); if (raw === null) return fallback;
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > maximum) throw new UserError('日志分页参数无效');
    return Number(raw);
  };
  const result = { before: number('before', null, Number.MAX_SAFE_INTEGER), limit: number('limit', 50, 100) };
  for (const key of ['organization','role','level','q','trace','mode']) {
    const value = input.get(key) ?? ''; if (value.length > (key === 'q' ? 1000 : 500) || /[\u0000-\u001f]/.test(value)) throw new UserError('日志筛选参数无效');
    result[key] = value;
  }
  if (result.level && !['debug','info','warn','error'].includes(result.level)) throw new UserError('日志级别无效');
  if (!VALID_MODES.has(result.mode)) throw new UserError('日志视图模式无效');
  result.mode = result.mode || 'all';
  return result;
}

const RELINK_SQL = {
  ticketId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.ticketId')=? AND trace_id!=?",
  triggerId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.triggerId')=? AND trace_id!=?",
  commandId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.commandId')=? AND trace_id!=?",
  userMessageId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.userMessageId')=? AND trace_id!=?",
  delegationId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.delegationId')=? AND trace_id!=?",
};

const modelEvents="'assistant/message','assistant/attempt','compaction/start','compaction/summary','compaction/end','llm/retry','llm/retry-started'";
const compactionEvents="'compaction/start','compaction/summary','compaction/end'";
const routeEvents="'request/header','request/context'";

// Keep the provider's error object in the redacted raw event. The list only
// needs a bounded diagnosis and the actual model selected for this call.
function modelFailure(usage, data) {
  const reason = Array.isArray(data?.stream) ? data.stream.findLast(part => part?.type === 'chunk' && part.chunk?.type === 'finish')?.chunk.reason : null;
  if (reason?.kind !== 'error' && usage?.outcome !== 'error') return;
  const failure = reason?.failure;
  const code = String(failure?.code || '').toUpperCase();
  // Match RouterTurn. Provider prose is not a reliable signal of a budget
  // failure, especially for authentication errors mentioning quota.
  const [kind, title] = /AUTH|FORBIDDEN|PERMISSION|CREDENTIAL/.test(code) || [401,403].includes(Number(failure?.status))
    ? ['AUTH', '模型认证或权限异常']
    : /QUOTA|BUDGET/.test(code) ? ['QUOTA', '模型配额已用尽']
    : /RATE_LIMIT/.test(code) || failure?.status === 429 ? ['RATE_LIMIT', '模型请求受限'] : ['PROVIDER', '模型请求失败'];
  return { level: 'error', title, summary: [usage?.model, kind].filter(Boolean).join(' · ') };
}

// Resolve late host acknowledgements and ticket links at read time. A new
// review in an existing turn must not retroactively claim its earlier steps.
function routerReviewReader(db) {
  const relays=db.prepare(`SELECT id,json_extract(refs,'$.reviewRelay') AS digest FROM entries
    WHERE event='user/message' AND role='router' AND organization_id=? AND json_extract(refs,'$.sessionId')=?
      AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.nativeTurn')=?
      AND json_extract(refs,'$.sessionSeq')<? AND json_extract(refs,'$.reviewRelay') IS NOT NULL
    ORDER BY json_extract(refs,'$.sessionSeq')`);
  const reused=db.prepare(`SELECT 1 FROM entries WHERE event='user/message' AND organization_id=?
    AND json_extract(refs,'$.reviewRelay')=? AND id<>? LIMIT 1`);
  const admission=db.prepare(`SELECT json_extract(refs,'$.reviewTicket') AS ticket,
    json_extract(refs,'$.reviewKey') AS proof FROM entries WHERE event='instance/native-delivery/snapshot'
      AND organization_id=? AND json_extract(refs,'$.reviewAdmission')=? LIMIT 1`);
  const ticket=db.prepare(`SELECT trace_id,json_extract(refs,'$.reviewKeys') AS proofs FROM entries
    WHERE event='core/ticket/snapshot' AND organization_id=? AND json_extract(refs,'$.ticketId')=? ORDER BY id DESC LIMIT 1`);
  const cache=new Map();
  return (org,refs,turn)=>{
    const links=[],verified=[],gaps=new Set();
    for(const {id,digest} of relays.all(org,refs.sessionId,refs.historyId??null,turn,refs.sessionSeq)){
      if(!cache.has(id)){
        const receipt=digest!=='unverified'&&!reused.get(org,digest,id)&&admission.get(org,digest);
        const current=receipt&&ticket.get(org,receipt.ticket);
        const link=current?.proofs&&JSON.parse(current.proofs).includes(receipt.proof)&&/^work:([^:]+):(.+)$/.exec(current.trace_id);
        cache.set(id,link&&{link,...receipt});
      }
      const link=cache.get(id);
      if(link){links.push(link.link);verified.push(link);}else gaps.add('unverified-review');
    }
    return {links,verified,gaps:[...gaps]};
  };
}

// These are observations from the owner's task snapshots. A late log row, or
// an active matter shared with a successor, cannot reopen the owner's ticket.
function ticketState(ticket) {
  if (ticket.ended) {
    const label = { completed: '已完成', merged: '已合并', closed: '已关闭', stopped: '已停止' }[ticket.ended.outcome];
    return { status: 'done', statusLabel: label || '已结束', endedAt: ticket.ended.at };
  }
  const assignment = ticket.assignments?.at?.(-1), report = assignment?.report;
  if (ticket.cancellation) return { status: 'waiting', statusLabel: '正在取消', priority: true };
  if (ticket.attention && !ticket.attention.answeredBy) return { status: 'waiting', statusLabel: '等待答复', priority: true };
  const failure = assignment && reviewFailure(assignment);
  if (failure) {
    const retry = failure.retrySentAt ? '已重试，等待复核' : failure.retryAt ? '复核模型异常，等待重试' : '复核模型异常，需处理';
    return { status: 'error', statusLabel: (report.state === 'failed' ? '执行失败 · ' : '') + retry, modelFailure: true };
  }
  if (report?.state === 'blocked' || report?.state === 'failed')
    return { status: 'error', statusLabel: report.state === 'blocked' ? '执行受阻' : '执行失败' };
  const wait = ticket.workerHelp?.waiting;
  if (wait && wait.assignmentId === assignment?.id && wait.sequence === ticket.workerHelp.sequence
    && wait.inputs === ticket.inputs?.length && !ticket.undelivered?.length && ticket.workerHelp.requests?.some(item => item.status === 'open'))
    return { status: 'waiting', statusLabel: '等待上级补充资料' };
  if (assignment?.state === 'pending') return { status: 'waiting', statusLabel: '等待派工' };
  if (assignment?.state !== 'running') return;
  const review = assignment.resultReviews?.at(-1);
  if (review && !review.decision && report?.state === 'waiting' && review.summary === report.summary) {
    return { status: 'waiting', statusLabel: '等待复核', awaitingReview: !review.modelFailure && report.at <= review.at };
  }
  if (report?.state === 'waiting') return { status: 'waiting', statusLabel: '等待后续处理' };
  return { status: 'running', statusLabel: '执行中' };
}

// A delegated ticket remains in this work's history after its assignment is
// replaced. Only a complete, still-current ancestry can affect the work badge.
function currentDepartment(tickets, org, owner) {
  const visited = new Set();
  while (org !== owner) {
    if (visited.has(org)) return false;
    visited.add(org);
    const basis = tickets.get(org)?.mandate?.basis;
    const edge = basis?.via === 'delegation' && basis.delegation;
    if (!edge?.parentInstanceId || !edge.parentDecisionId || !edge.parentAssignmentId) return false;
    org = edge.parentInstanceId;
    const parent = tickets.get(org), assignment = parent?.assignments?.at(-1);
    if (!parent || parent.ended || parent.cancellation || parent.id !== edge.parentTicketId ||
        parent.decisionId !== edge.parentDecisionId || assignment?.id !== edge.parentAssignmentId ||
        assignment.state !== 'running') return false;
  }
  return true;
}

// A Router turn can get more candidates after a failed call. Whole-turn
// correlations are useful for browsing, but do not date those admissions.
function candidateInputs(db) {
  const inputs = db.prepare(`SELECT refs,detail FROM entries WHERE event='user/message' AND role='router'
    AND organization_id=? AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId')=?
    AND json_extract(refs,'$.nativeTurn')=? AND json_extract(refs,'$.sessionSeq')<?`);
  return (org, refs) => {
    const admitted = new Set();
    for (const input of inputs.iterate(org, refs.sessionId, refs.historyId, refs.nativeTurn, refs.sessionSeq)) {
      const id = JSON.parse(input.refs).triggerId;
      if (!id) continue;
      const data = JSON.parse(input.detail).sessionEvent?.data;
      let card;
      try { card = JSON.parse(data.content.filter(item => item.type === 'text').map(item => item.text).join('\n')); }
      catch { continue; }
      if (card?.kind !== 'candidate' && card?.kind !== 'resume_candidate') continue;
      if ((card.trigger_id ?? card.triggerId) !== id) continue;
      admitted.add(id);
      if (card.kind === 'candidate' && Array.isArray(card.batch))
        for (const peer of card.batch) if (typeof peer?.trigger_id === 'string') admitted.add(peer.trigger_id);
    }
    return admitted;
  };
}

// A child evaluating an incoming delegation has no ticket or Gateway work of
// its own. Require the original Core trigger, both parties' submit records and
// the matching parent assignment before attributing a model call to its work.
function delegatedCandidateReader(db) {
  const trigger = db.prepare(`SELECT detail FROM entries WHERE organization_id=? AND json_extract(refs,'$.triggerId')=?
    AND event='core/trigger/snapshot' ORDER BY id DESC LIMIT 1`);
  const edge = db.prepare(`SELECT detail,trace_id FROM entries WHERE organization_id=? AND json_extract(refs,'$.delegationId')=?
    AND event=? ORDER BY id DESC LIMIT 1`);
  const parent = db.prepare(`SELECT 1 FROM entries WHERE organization_id=? AND json_extract(refs,'$.ticketId')=?
    AND event='core/ticket/snapshot' AND trace_id=? AND json_extract(detail,'$.record.decisionId')=?
    AND json_extract(refs,'$.assignmentId')=? LIMIT 1`);
  const record = row => row && JSON.parse(row.detail).record;
  const fields = ['operation','commandId','delegationId','targetInstanceId','parentTicketId','parentAssignmentId','parentDecisionId'];
  return (child, id) => {
    const t = record(trigger.get(child, id)), source = t?.actor?.id, delegation = t?.meta?.delegationId, command = t?.dispatch?.commandId;
    if (![source,delegation,command].every(value => typeof value === 'string' && value) ||
        t.source !== 'delegation' || t.actor.source !== 'delegation' || t.human !== false ||
        t.dispatch.operation !== 'new' || t.id !== id || id !== digest(JSON.stringify(['delegation', source, delegation, command])).slice(0,32)) return;
    const incoming = record(edge.get(child, delegation, 'instance/process-delegation/in/snapshot'));
    const outbound = edge.get(source, delegation, 'instance/process-delegation/out/snapshot');
    const binding = record(outbound), request = binding?.request, snapshot = binding?.snapshot, path = request?.path;
    const submit = incoming?.commands?.[command];
    if (!outbound?.trace_id?.startsWith('work:') || incoming?.source !== source || request?.operation !== 'submit' ||
        request.targetInstanceId !== child || request.delegationId !== delegation || request.commandId !== command ||
        !Array.isArray(path) || path.at(-1) !== source || path.includes(child) || new Set(path).size !== path.length ||
        submit?.trigger?.id !== id || !submit.hash || submit.hash !== t.dispatch.payloadHash ||
        [incoming.request, submit.request].some(r => fields.some(k => typeof request[k] !== 'string' || !request[k] || request[k] !== r?.[k]) ||
          JSON.stringify(path) !== JSON.stringify(r?.path)) ||
        snapshot && (snapshot.childInstanceId !== child || snapshot.delegationId !== delegation ||
          snapshot.parentTicketId !== request.parentTicketId || snapshot.parentAssignmentId !== request.parentAssignmentId) ||
        !parent.get(source, request.parentTicketId, outbound.trace_id, request.parentDecisionId, request.parentAssignmentId)) return;
    const pending = incoming.phase === 'routed' && !binding.accepted && !binding.stopped && !binding.finished &&
      !binding.handoff && !binding.replacement && !binding.error && (!snapshot || snapshot.status === 'pending') &&
      !snapshot?.ticketId && !snapshot?.assignmentId && (snapshot?.receipts?.[command] ?? 'pending') === 'pending';
    // A failed lookup alone says nothing about admission. Only the receipt
    // for this submit, with no accepted child identity, can prove rejection.
    const rejected = !binding.accepted && !binding.stopped && !binding.handoff && !binding.replacement &&
      snapshot?.status === 'failed' && !snapshot.ticketId && !snapshot.assignmentId &&
      ['denied','conflict','unavailable','ignored'].includes(snapshot.receipts?.[command]);
    const inactive = !!(binding.stopped || binding.finished || binding.handoff || binding.replacement ||
      snapshot?.status === 'stopped' || incoming.phase === 'stopped');
    return { trace: outbound.trace_id, source, request, triggerId: id, pending, rejected, inactive };
  };
}

function candidateFailure(attempt) {
  if (attempt && !attempt.recovered)
    return { status: 'error', statusLabel: attempt.terminal ? '路由模型异常 · 待派工' : '路由请求失败 · 待确认' };
}

// A routed submit can be waiting after a tool returned a per-item refusal.
// Only inspect the latest candidate delivery and its paired call. Never copy
// model-supplied text or a sibling item's error into the department label.
function pendingRouteLabel(store, org, trigger) {
  const input = store.db.prepare(`SELECT refs FROM entries WHERE organization_id=? AND event='user/message'
    AND role='router' AND json_extract(refs,'$.triggerId')=? ORDER BY id DESC LIMIT 1`).get(org,trigger);
  if (!input) return;
  const {sessionId,historyId,nativeTurn,sessionSeq} = JSON.parse(input.refs);
  if (!sessionId || !historyId || !Number.isSafeInteger(nativeTurn) || !Number.isSafeInteger(sessionSeq)) return;
  const rows = store.db.prepare(`SELECT id,refs,detail FROM entries WHERE organization_id=? AND event='tool/result'
    AND role='router' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId')=?
    AND json_extract(refs,'$.nativeTurn')=? AND json_extract(refs,'$.sessionSeq')>?
    AND json_extract(refs,'$.toolName')='orchestrator_route' ORDER BY json_extract(refs,'$.sessionSeq') DESC`);
  for (const row of rows.iterate(org,sessionId,historyId,nativeTurn,sessionSeq)) {
    const refs = JSON.parse(row.refs), event = JSON.parse(row.detail).sessionEvent;
    const call = store.pairedCall(refs,event,row.id);
    if (call?.toolName !== 'orchestrator_route') continue;
    let decisions, results;
    try {
      decisions = JSON.parse(call.args).decisions;
      results = JSON.parse(event.data.message.content.filter(part=>part.type==='text').map(part=>part.text).join('')).results;
    } catch { continue; }
    if (!Array.isArray(decisions) || !Array.isArray(results) || decisions.length !== results.length) continue;
    const index = decisions.findLastIndex(item=>item?.trigger_id === trigger);
    if (index < 0) continue;
    const result = results[index];
    if (decisions[index].kind !== 'accept' || result?.kind !== 'accept' || result.trigger_id !== trigger ||
        result.decision || typeof result.refused !== 'string') return;
    return /^(worktree_name:|accept needs worktree_name$)/.test(result.refused)
      ? '工作目录名不合规，等待派工' : '派工被拒，等待处理';
  }
}

function commandLinks(db) {
  const commands = new Map();
  const rows = db.prepare(`SELECT trace_id,organization_id,detail FROM entries INDEXED BY entries_work_summary WHERE event='gateway/command/snapshot'
    AND trace_id LIKE 'work:%' AND json_extract(detail,'$.record.operation')='new' ORDER BY id`);
  for (const row of rows.iterate()) {
    const command = JSON.parse(row.detail).record;
    const receipt = command.consumption;
    if (!command.origin?.conversationId || !command.id || !command.workRef ||
        (receipt?.commandId && receipt.commandId !== command.id) || (receipt?.triggerId && receipt.triggerId !== command.triggerId) ||
        row.trace_id !== `work:${row.organization_id}:${command.workRef}`) continue;
    commands.set(row.trace_id, { org: row.organization_id, conversationId: command.origin.conversationId,
      workRef: command.workRef, predecessor: command.predecessorWorkRef, triggerId: command.triggerId,
      ticketId: receipt?.outcome === 'applied' ? receipt.ticketId : undefined,
      rejected: command.transport === 'rejected' || !!receipt && receipt.outcome !== 'applied' });
  }
  for (const command of commands.values()) {
    if (!command.ticketId || !command.predecessor || command.predecessor === command.workRef) continue;
    const previous = commands.get(`work:${command.org}:${command.predecessor}`);
    if (!previous?.ticketId || previous.conversationId !== command.conversationId || previous.ticketId === command.ticketId) continue;
    command.predecessorWorkRef = previous.workRef;
    (previous.successorWorkRefs ??= []).push(command.workRef);
  }
  return commands;
}

const traceWithFailures = '(trace_id=? OR id IN (SELECT value FROM json_each(?)))';
const targetEnded = `(event='core/disposition/snapshot' AND json_extract(detail,'$.record.consumption.outcome')='ignored'
  AND json_extract(detail,'$.record.consumption.reason')='targetEnded')`;
const alreadyEnded = '目标工单已结束，已忽略请求';

/**
 * Offline review of a single profile's operation log. Pass its existing SQLite path,
 * then page by nextAfter. Read a fixed snapshot for comparative runs; never merge
 * profiles on session ID or sum the same receipt across work filters.
 */
export function readModelUsage(dataFile,{after=0,limit=200}={}) {
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>1000)
    throw new UserError('用量复核分页参数无效');
  const db=new DatabaseSync(dataFile,{readOnly:true});
  try {
    db.exec('BEGIN');
    const reviewReader=routerReviewReader(db);
    const rows=db.prepare(`SELECT id,source_key,at,organization_id,role,event,refs,trace_id FROM entries
      WHERE event IN (${modelEvents}) AND id>? ORDER BY id LIMIT ?`).all(after,limit+1);
    const prior=db.prepare(`SELECT id FROM entries WHERE json_extract(refs,'$.modelUsage.responseIdHash')=?
      AND json_extract(refs,'$.modelUsage.provider') IS ? AND id<? ORDER BY id LIMIT 1`);
    const compaction=db.prepare(`SELECT event,json_extract(refs,'$.sessionSeq') AS seq,
      json_extract(refs,'$.modelUsage.turn') AS turn FROM entries WHERE event IN (${compactionEvents})
      AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.modelUsage.compactionIdHash')=?
      ORDER BY json_extract(refs,'$.sessionSeq') LIMIT 4`);
    const items=rows.slice(0,limit).map(row=>{
      const refs=JSON.parse(row.refs),receipt=refs.modelUsage;
      const gaps=receipt?[...(receipt.gaps??[])]:['unindexed-receipt'];
      if(!refs.historyId)gaps.push('unverified-history');
      const duplicate=receipt?.responseIdHash&&prior.get(receipt.responseIdHash,receipt.provider,row.id);
      if(duplicate)gaps.push('response-reused');
      // A manual compaction runs outside any turn. Never assign it to the previous turn.
      if(receipt&&row.event.startsWith('compaction/')){
        const chain=compaction.all(refs.historyId??null,receipt.compactionIdHash);
        const start=chain[0],end=chain.at(-1);
        if(start?.event!=='compaction/start'||end?.event!=='compaction/end'||chain.length>3||
           chain.length===3&&chain[1].event!=='compaction/summary'||start.turn!==end.turn){
          gaps.push('compaction-incomplete');
          receipt.turn=null;
        }else{
          receipt.turn=start.turn;
          if(chain.length===2&&row.event==='compaction/end')gaps.push('compaction-unmeasured');
        }
      }
      const attributed=receipt?.turn!=null;
      // A verified delegation chain can be established after the event. Relinking
      // updates trace_id without rewriting the original department's refs.
      const linked=attributed&&/^work:([^:]+):(.+)$/.exec(row.trace_id);
      const reviews=attributed&&row.role==='router'?reviewReader(row.organization_id,refs,receipt.turn):{links:[],gaps:[]};
      const workRefs=attributed?[...new Set([refs.workRef,...(refs.relatedWorkRefs??[]),linked?.[2],...reviews.links.map(match=>match[2])].filter(Boolean))]:[];
      const owners=new Set([linked?.[1],...reviews.links.map(match=>match[1])].filter(Boolean));
      const triggerIds=attributed?[...new Set([refs.triggerId,...(refs.relatedTriggerIds??[])].filter(Boolean))]:[];
      const shared=workRefs.length>1||owners.size>1||triggerIds.length>1;
      const countable=receipt?.kind==='request'&&gaps.length===0;
      // One billable request may serve several tickets. Never allocate its full usage
      // to a single work item without a unique, complete ownership chain.
      const countableForWork=countable&&!shared&&owners.size===1&&workRefs.length===1&&reviews.gaps.length===0;
      return {id:row.id,sourceKey:row.source_key,at:row.at,organizationId:row.organization_id,role:row.role,event:row.event,
        historyId:refs.historyId??null,sessionSeq:refs.sessionSeq,workRefs,triggerIds,shared,
        workOrganizationId:owners.size===1?[...owners][0]:null,attributionGaps:reviews.gaps,
        workAttribution:reviews.gaps.length?'incomplete':!workRefs.length?'unassigned':shared?'shared':'linked',
        ...receipt,gaps,duplicateOf:duplicate?.id??null,
        countable,countableForWork};
    });
    return {items,nextAfter:rows.length>limit?items.at(-1).id:null,
      sourceGaps:db.prepare('SELECT COUNT(*) AS n FROM gaps').get().n};
  } finally {db.close();}
}

export class LogStore {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT UNIQUE NOT NULL,
        at TEXT NOT NULL, organization_id TEXT NOT NULL, organization_name TEXT NOT NULL, role TEXT NOT NULL,
        level TEXT NOT NULL, event TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, trace_id TEXT NOT NULL,
        refs TEXT NOT NULL, historical INTEGER NOT NULL, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_trace ON entries(trace_id,id);
      CREATE INDEX IF NOT EXISTS entries_model_events ON entries(id) WHERE event IN (${modelEvents});
      CREATE INDEX IF NOT EXISTS entries_model_routes ON entries(json_extract(refs,'$.sessionId'), json_extract(refs,'$.historyId'),
        json_extract(refs,'$.sessionSeq')) WHERE event IN (${routeEvents});
      CREATE INDEX IF NOT EXISTS entries_model_compaction ON entries(json_extract(refs,'$.historyId'),
        json_extract(refs,'$.modelUsage.compactionIdHash'),json_extract(refs,'$.sessionSeq')) WHERE event IN (${compactionEvents});
      CREATE INDEX IF NOT EXISTS entries_model_response ON entries(json_extract(refs,'$.modelUsage.responseIdHash'),id)
        WHERE json_extract(refs,'$.modelUsage.responseIdHash') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_review_relays ON entries(organization_id,json_extract(refs,'$.reviewRelay'))
        WHERE event='user/message' AND json_extract(refs,'$.reviewRelay') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_review_admissions ON entries(organization_id,json_extract(refs,'$.reviewAdmission'))
        WHERE event='instance/native-delivery/snapshot' AND json_extract(refs,'$.reviewAdmission') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org ON entries(organization_id,id);
      CREATE INDEX IF NOT EXISTS entries_turn_starts ON entries(json_extract(refs,'$.sessionId'),json_extract(refs,'$.sessionSeq')) WHERE event='turn/start';
      CREATE INDEX IF NOT EXISTS entries_turn_inputs ON entries(json_extract(refs,'$.sessionId'),json_extract(refs,'$.nativeTurn'),json_extract(refs,'$.sessionSeq')) WHERE event='user/message';
      CREATE INDEX IF NOT EXISTS entries_session_turn ON entries(json_extract(refs,'$.sessionId'),json_extract(refs,'$.nativeTurn'))
        WHERE json_extract(refs,'$.sessionId') IS NOT NULL AND json_extract(refs,'$.nativeTurn') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_ticket ON entries(organization_id, json_extract(refs,'$.ticketId')) WHERE json_extract(refs,'$.ticketId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_trigger ON entries(organization_id, json_extract(refs,'$.triggerId')) WHERE json_extract(refs,'$.triggerId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_command ON entries(organization_id, json_extract(refs,'$.commandId')) WHERE json_extract(refs,'$.commandId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_delegation ON entries(organization_id, json_extract(refs,'$.delegationId')) WHERE json_extract(refs,'$.delegationId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_user_message ON entries(organization_id, json_extract(refs,'$.userMessageId')) WHERE json_extract(refs,'$.userMessageId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_request ON entries(organization_id, json_extract(refs,'$.requestId')) WHERE json_extract(refs,'$.requestId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_tool_call ON entries(json_extract(refs,'$.sessionId'), json_extract(refs,'$.callId')) WHERE event='tool/call';
      CREATE INDEX IF NOT EXISTS entries_work_summary ON entries(trace_id, id, level, event, organization_id, at) WHERE trace_id LIKE 'work:%';
      CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_receipts (history TEXT NOT NULL, seq INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(history,seq)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS snapshots (key TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gaps (key TEXT PRIMARY KEY, detail TEXT NOT NULL);`);
    this.relinkStmts = new Map();
    this.indexFailedAttempts();
    this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('since', new Date().toISOString());
    this.since = String(this.db.prepare("SELECT value FROM metadata WHERE key='since'").get().value);
  }
  // Older archives classified a failed finish chunk as ordinary protocol
  // noise. Correct only the searchable projection, never the event or receipt.
  indexFailedAttempts() {
    const key = 'attempt-errors-v2';
    if (this.db.prepare('SELECT 1 FROM metadata WHERE key=?').get(key)) return;
    const update = this.db.prepare('UPDATE entries SET level=?,title=?,summary=? WHERE id=?');
    const attempts = this.db.prepare(`SELECT id,refs,detail FROM entries INDEXED BY entries_model_events WHERE event IN (${modelEvents})
      AND event='assistant/attempt' AND json_extract(refs,'$.modelUsage.outcome')='error'`);
    this.db.exec('SAVEPOINT log_errors');
    try {
      for (const row of attempts.all()) {
        const issue = modelFailure(JSON.parse(row.refs).modelUsage, JSON.parse(row.detail).sessionEvent?.data);
        if (issue) update.run(issue.level, issue.title, issue.summary, row.id);
      }
      this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run(key, '1');
      this.db.exec('RELEASE log_errors');
    } catch (error) {
      this.db.exec('ROLLBACK TO log_errors; RELEASE log_errors');
      throw error;
    }
  }
  cursor(key) { return Number(this.db.prepare('SELECT value FROM cursors WHERE key=?').get(key)?.value ?? 0); }
  legacyEvent(sessionId,event) {
    const row=this.db.prepare('SELECT detail FROM entries WHERE source_key=?').get(digest(`dsh:${sessionId}:${event.seq}`));
    if(!row)return;
    const prior=JSON.parse(row.detail).sessionEvent;
    if(!prior)return 'unknown';
    // Matching redacted content can rule out an additive charge, never establish ownership.
    return eventFingerprint(prior)===eventFingerprint(redact(event))?'overlap':'different';
  }
  eventMatches(history, event, remember=false) {
    const fingerprint=eventFingerprint(event);
    if(remember)this.db.prepare('INSERT OR IGNORE INTO session_receipts VALUES (?,?,?)').run(history,event.seq,fingerprint);
    return this.db.prepare('SELECT fingerprint FROM session_receipts WHERE history=? AND seq=?').get(history,event.seq)?.fingerprint===fingerprint;
  }
  setCursor(key, value) { this.db.prepare('INSERT INTO cursors VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value); }
  gap(key,detail) { this.db.prepare('INSERT OR IGNORE INTO gaps VALUES (?,?)').run(digest(key),JSON.stringify(redact(detail))); }
  gaps() {
    const count=Number(this.db.prepare('SELECT COUNT(*) AS n FROM gaps').get().n);
    return {count,recent:this.db.prepare('SELECT detail FROM gaps ORDER BY rowid DESC LIMIT 3').all().map(row=>JSON.parse(row.detail))};
  }
  requestRoute(binding,seq) {
    return this.db.prepare(`SELECT
      CASE event WHEN 'request/header' THEN json_extract(detail,'$.sessionEvent.data.header.config.provider')
        ELSE json_extract(detail,'$.sessionEvent.data.provider') END AS provider,
      CASE event WHEN 'request/header' THEN json_extract(detail,'$.sessionEvent.data.header.config.model')
        ELSE json_extract(detail,'$.sessionEvent.data.model') END AS model
      FROM entries WHERE event IN (${routeEvents}) AND json_extract(refs,'$.sessionId')=?
        AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.sessionSeq')<?
      ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1`).get(binding.sessionId,binding.historyId??null,seq);
  }
  pairedCall(refs,event,resultId) {
    const {sessionId,historyId=null,callId,nativeTurn=null,sessionSeq}=refs;
    const seq=event?.seq??sessionSeq, sources=event?.sourceEventSeqs;
    const data=event?.data??{}, message=data.message;
    if(typeof callId!=='string'||!callId||refs.detailOmitted)return;
    if(data.step!==undefined&&(!Number.isSafeInteger(data.step)||data.step<0))return;
    if(data.turn!==undefined&&data.turn!==nativeTurn)return;
    if([data.callId,message?.callId,message?.toolCallId].some(id=>id!==undefined&&id!==callId)||
       (message?.role!==undefined&&message.role!=='tool')||
       (message?.source!==undefined&&(message.source?.kind!=='tool'||message.source.callId!==callId)))return;
    // An explicit native link is authoritative. Never guess a replacement if it is malformed.
    if(sources!==undefined&&(!Array.isArray(sources)||sources.length!==1||
       !Number.isSafeInteger(sources[0])||sources[0]<0||!(sources[0]<seq)))return;
    if(seq!==undefined&&(!Number.isSafeInteger(seq)||seq<0))return;
    const native=seq!==undefined;
    if(!native&&!resultId)return;
    const prior=native?"json_extract(refs,'$.sessionSeq')<?":"json_extract(refs,'$.sessionSeq') IS NULL AND id<?";
    const rows=this.db.prepare(`SELECT id,at,json_extract(refs,'$.toolName') AS toolName,
        json_extract(detail,'$.sessionEvent.data.arguments') AS args FROM entries
      WHERE event='tool/call' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId') IS ?
        AND json_extract(refs,'$.callId')=? AND json_extract(refs,'$.nativeTurn') IS ?
        AND json_extract(detail,'$.sessionEvent.data.step') IS ? AND ${prior}
        AND (? IS NULL OR json_extract(refs,'$.sessionSeq')=?) LIMIT 2`)
      .all(sessionId,historyId,callId,nativeTurn,data.step??null,seq??resultId,sources?.[0]??null,sources?.[0]??null);
    if(rows.length===1)return rows[0];
  }
  turnStart(sessionId,seq, historyId=null) {
    return this.db.prepare("SELECT json_extract(refs,'$.nativeTurn') AS turn,json_extract(refs,'$.sessionSeq') AS seq FROM entries WHERE event='turn/start' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.sessionSeq')<=? ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1").get(sessionId,historyId,seq);
  }
  turnContext(sessionId,turn,seq, historyId=null) {
    const row=this.db.prepare("SELECT refs FROM entries WHERE event='user/message' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.nativeTurn')=? AND json_extract(refs,'$.sessionSeq')<=? ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1").get(sessionId,historyId,turn,seq);
    return row?JSON.parse(row.refs):undefined;
  }
  append(record, sourceKey) {
    if (record.event === 'assistant/attempt') {
      const issue = modelFailure(record.refs?.modelUsage, record.detail?.sessionEvent?.data);
      if (issue) record = { ...record, ...issue };
    }
    const clean = redact(record), detail = JSON.stringify(clean.detail ?? {}), bytes = Buffer.byteLength(detail);
    const limited = bytes > MAX_DETAIL_BYTES;
    const storedDetail = limited ? JSON.stringify({ omitted: true, reason: '明细超过日志单条 4 MiB 上限，未保存正文。', originalBytes: bytes, sha256: digest(detail) }) : detail;
    const result = this.db.prepare(`INSERT OR IGNORE INTO entries(source_key,at,organization_id,organization_name,role,level,event,title,summary,trace_id,refs,historical,detail)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(digest(sourceKey), clean.at, clean.organizationId, clean.organizationName,
      clean.role, clean.level, clean.event, clean.title, clip(String(clean.summary ?? '')) + (limited ? '（明细超过上限，未保存正文）' : ''),
      clean.traceId, JSON.stringify({ ...clean.refs, ...(limited ? { detailOmitted: true } : {}) }), clean.historical ? 1 : 0, storedDetail);
    if(!Number(result.changes)&&clean.refs?.nativeTurn!==undefined){
      const prior=this.db.prepare('SELECT id,trace_id,refs FROM entries WHERE source_key=?').get(digest(sourceKey));
      const oldRefs=JSON.parse(prior.refs),refs={...oldRefs,...clean.refs,relatedWorkRefs:[...new Set([...(oldRefs.relatedWorkRefs??[]),...(clean.refs.relatedWorkRefs??[])])]};
      this.db.prepare('UPDATE entries SET refs=?,trace_id=?,title=? WHERE id=?').run(JSON.stringify(refs),prior.trace_id.startsWith('work:')&&!clean.traceId.startsWith('work:')?prior.trace_id:clean.traceId,clean.title,prior.id);
      this.traceCache = null;
    }
    return { inserted: Number(result.changes) > 0, limited };
  }
  snapshot(key, record) {
    const value=redact(record.detail && Object.hasOwn(record.detail,'record') ? record.detail.record : record.detail);
    const proof=record.refs.reviewAdmission??record.refs.reviewKeys;
    const hash=digest(JSON.stringify(proof?[value,proof]:value));
    if (this.db.prepare('SELECT hash FROM snapshots WHERE key=?').get(key)?.hash === hash) return { inserted: false };
    this.db.exec('SAVEPOINT log_snapshot');
    try {
      const result = this.append(record, `snapshot:${key}:${randomUUID()}`);
      this.db.prepare('INSERT INTO snapshots VALUES (?,?) ON CONFLICT(key) DO UPDATE SET hash=excluded.hash').run(key,hash);
      this.db.exec('RELEASE log_snapshot'); return result;
    } catch (error) { this.db.exec('ROLLBACK TO log_snapshot; RELEASE log_snapshot'); throw error; }
  }
  relink(field, value, traceId, organizationId) {
    const sql = RELINK_SQL[field];
    if (!sql) return;
    let stmt = this.relinkStmts.get(field);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.relinkStmts.set(field, stmt);
    }
    const cleanTrace = redactText(traceId);
    const result = stmt.run(cleanTrace, organizationId, value, cleanTrace);
    if (Number(result.changes) > 0) this.traceCache = null;
  }
  linkTurn(sessionId, turn, refs, traceId, historyId=null) {
    const rows = this.db.prepare("SELECT id,refs FROM entries WHERE json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.nativeTurn')=?").all(sessionId,historyId,turn);
    const update = this.db.prepare('UPDATE entries SET refs=?,trace_id=? WHERE id=?');
    for (const row of rows) update.run(JSON.stringify(redact({ ...JSON.parse(row.refs), ...refs })),redactText(traceId),row.id);
    if (rows.length > 0) this.traceCache = null;
  }
  relateTurn(sessionId,turn,extra, historyId=null) {
    const rows=this.db.prepare("SELECT id,refs FROM entries WHERE json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.nativeTurn')=?").all(sessionId,historyId,turn),update=this.db.prepare('UPDATE entries SET refs=? WHERE id=?');
    for(const row of rows){const refs=JSON.parse(row.refs);update.run(JSON.stringify(redact({...refs,relatedTriggerIds:[...new Set([...(refs.relatedTriggerIds??[]),...(extra.relatedTriggerIds??[])])],relatedWorkRefs:[...new Set([...(refs.relatedWorkRefs??[]),...(extra.relatedWorkRefs??[])])]})),row.id);}
    if (rows.length) this.traceCache = null;
  }
  relatedWork(org,userMessageId,workRef) {
    if(!userMessageId||!workRef)return;
    const rows=this.db.prepare("SELECT id,refs FROM entries WHERE organization_id=? AND json_extract(refs,'$.userMessageId')=?").all(org,userMessageId);
    const update=this.db.prepare('UPDATE entries SET refs=? WHERE id=?');
    for(const row of rows){const refs=JSON.parse(row.refs);update.run(JSON.stringify(redact({...refs,relatedWorkRefs:[...new Set([...(refs.relatedWorkRefs??[]),workRef])]})),row.id);}
  }
  attachRequest(org,requestId,extra) {
    const rows=this.db.prepare("SELECT id,refs FROM entries WHERE organization_id=? AND json_extract(refs,'$.requestId')=?").all(org,requestId);
    const update=this.db.prepare('UPDATE entries SET refs=? WHERE id=?');
    for(const row of rows){
      const refs=JSON.parse(row.refs);
      if(extra.preparationBinding && extra.preparationBinding!==refs.preparationBinding)continue;
      update.run(JSON.stringify(redact({...refs,...extra,relatedWorkRefs:[...new Set([...(refs.relatedWorkRefs??[]),...(extra.relatedWorkRefs??[])])]})),row.id);
    }
  }
  // Resolve at read time. Receipts and verified cross-department links can
  // arrive after the model call. Keep shared turns intact in the archive.
  traceEvidence() {
    const { maxId } = this.db.prepare('SELECT COALESCE(MAX(id),0) AS maxId FROM entries').get();
    if (this.traceCache?.maxId === maxId) return this.traceCache;
    const failures = new Map(), byEvent = new Map(), review = routerReviewReader(this.db), commands = commandLinks(this.db);
    const candidates = candidateInputs(this.db), delegated = delegatedCandidateReader(this.db);
    const attempts = this.db.prepare(`SELECT id,organization_id,trace_id,refs FROM entries INDEXED BY entries_model_events
      WHERE event IN (${modelEvents}) AND role='router' AND level='error' AND event='assistant/attempt' ORDER BY id`);
    const next = this.db.prepare(`SELECT id,event,level,trace_id,refs,json_extract(detail,'$.sessionEvent.data.reason.kind') AS reason
      FROM entries WHERE json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
      AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.sessionSeq')>? AND organization_id=?
      AND event IN ('turn/end','assistant/message','assistant/attempt') ORDER BY json_extract(refs,'$.sessionSeq') LIMIT 1`);
    const scoped = new Set();
    for (const row of attempts.iterate()) {
      const refs = JSON.parse(row.refs);
      if (!refs.historyId || !refs.sessionId || !Number.isSafeInteger(refs.nativeTurn) || !Number.isSafeInteger(refs.sessionSeq)) continue;
      const { verified } = review(row.organization_id, refs, refs.nativeTurn);
      const end = next.get(refs.sessionId, refs.nativeTurn, refs.historyId, refs.sessionSeq, row.organization_id);
      const terminal = end?.event === 'turn/end' && end.reason === 'error';
      // Some hosts also store a failed turn/end against every local candidate.
      // Keep both error rows, but scope that summary to the same actual call.
      const localEnd = terminal && end.level === 'error' && JSON.parse(end.refs).relatedWorkRefs;
      if (refs.relatedTriggerIds?.length) scoped.add(row.id);
      if (localEnd?.length) scoped.add(end.id);
      const attach = (trace, evidence, event = row) => {
        if (trace === event.trace_id) return;
        if (!failures.has(trace)) failures.set(trace, new Map());
        failures.get(trace).set(event.id, { org: row.organization_id, ...evidence, terminal });
        if (!byEvent.has(event.id)) byEvent.set(event.id, new Set());
        byEvent.get(event.id).add(trace);
      };
      const admitted = candidates(row.organization_id, refs), recovered = end?.event === 'assistant/message';
      for (const ref of refs.relatedWorkRefs ?? []) {
        const trace = `work:${row.organization_id}:${ref}`, command = commands.get(trace);
        if (!command || refs.relatedTriggerIds?.length &&
            (!refs.relatedTriggerIds.includes(command.triggerId) || !admitted.has(command.triggerId))) continue;
        attach(trace, { candidate: true, recovered });
        if (localEnd && localEnd.includes(ref)) attach(trace, { attempt: row.id }, end);
      }
      for (const id of admitted) {
        if (!refs.relatedTriggerIds?.includes(id)) continue;
        const edge = delegated(row.organization_id, id);
        if (edge) attach(edge.trace, { edge, recovered });
      }
      for (const { link, ticket, proof } of verified) attach(link[0], { ticket, proof });
    }
    return this.traceCache = { maxId, failures, byEvent, scoped: JSON.stringify([...scoped]), commands, projections: new Map() };
  }
  traceParameters(trace) {
    return [trace, JSON.stringify([...(this.traceEvidence().failures.get(trace)?.keys() ?? [])])];
  }
  traceProjection(row, includeRail = false) {
    const { commands, failures, projections } = this.traceEvidence();
    const trace = row.trace_id, command = commands.get(trace);
    const key = includeRail ? 'rail:' + trace : trace;
    if (projections.has(key)) return projections.get(key);
    const params = this.traceParameters(trace);
    const latest = this.db.prepare(`SELECT organization_name,organization_id,level,title,summary,
      ${targetEnded} AS ignored FROM entries WHERE id=?`).get(failures.get(trace)?.get(row.latest_id)?.attempt ?? row.latest_id);
    const match = /^work:([^:]+):(.+)$/.exec(trace);
    const owner = match?.[1], workRef = match?.[2] ?? trace;
    const orgRows = this.db.prepare(`SELECT organization_id, MAX(organization_name) AS name
      FROM entries WHERE ${traceWithFailures} GROUP BY organization_id ORDER BY MIN(id)`).all(...params);
    const snapshots = this.db.prepare(`SELECT organization_id,refs,detail FROM entries WHERE id IN (
      SELECT MAX(id) FROM entries INDEXED BY entries_work_summary WHERE trace_id LIKE 'work:%' AND trace_id=?
        AND event='core/ticket/snapshot' GROUP BY organization_id)`).all(trace);
    const departments = new Map(), tickets = new Map(), proofs = new Map();
    const historical = { status: 'done', historical: true, railLabel: '已结束' };
    for (const snapshot of snapshots) {
      const ticket = JSON.parse(snapshot.detail).record, refs = JSON.parse(snapshot.refs), org = snapshot.organization_id;
      if (!ticket?.id || refs.ticketId !== ticket.id || (org === owner && command?.ticketId && command.ticketId !== ticket.id)) continue;
      tickets.set(org, ticket);
      proofs.set(org, refs.reviewKeys?.at(-1));
    }
    const ticketTitle = tickets.get(owner)?.title;
    let pending, working;
    for (const [org, ticket] of tickets) {
      const state = ticketState(ticket);
      if (!state) continue;
      if (!currentDepartment(tickets, org, owner)) {
        departments.set(org, historical);
        continue;
      }
      if (state.status === 'running') working = state;
      if (state.awaitingReview && [...(failures.get(trace)?.values() ?? [])].some(failure =>
        failure.terminal && failure.org === org && failure.ticket === ticket.id && failure.proof === proofs.get(org))) {
        pending = { status: 'error', statusLabel: '模型请求失败 · 待复核' };
        departments.set(org, pending);
      } else {
        if (state.modelFailure) pending = state;
        departments.set(org, state);
      }
    }
    const admissions = new Map();
    const attempts = new Map();
    for (const attempt of failures.get(trace)?.values() ?? [])
      if (attempt.edge) attempts.set(attempt.edge.request.delegationId, attempt);
    // Only the selected rail needs submissions with no model errors. A fresh
    // submission to the same department supersedes its older failed attempt.
    const edges = new Map([...attempts].map(([id,attempt])=>[id,attempt.edge]));
    if (includeRail && !tickets.get(owner)?.ended) {
      const outgoing = this.db.prepare(`SELECT organization_id,detail FROM entries WHERE id IN (
        SELECT MAX(id) FROM entries INDEXED BY entries_work_summary WHERE trace_id LIKE 'work:%' AND trace_id=?
        AND event='instance/process-delegation/out/snapshot'
        GROUP BY organization_id,json_extract(refs,'$.delegationId')) ORDER BY id`);
      const delegated = delegatedCandidateReader(this.db);
      for (const row of outgoing.iterate(trace)) {
        const request = JSON.parse(row.detail).record?.request;
        if (request?.operation !== 'submit' || !request.targetInstanceId || !request.delegationId || !request.commandId ||
            edges.has(request.delegationId) || tickets.get(row.organization_id)?.assignments?.at(-1)?.id !== request.parentAssignmentId) continue;
        const id = digest(JSON.stringify(['delegation', row.organization_id, request.delegationId, request.commandId])).slice(0,32);
        const edge = delegated(request.targetInstanceId, id);
        if (edge?.trace === trace && edge.source === row.organization_id) edges.set(request.delegationId,edge);
      }
    }
    for (const [id, edge] of edges) {
      const org = edge.request.targetInstanceId, attempt = attempts.get(id);
      // A superseded admission can leave an error as its last observed row.
      // It remains in history without claiming that the child is still stuck.
      if (!departments.has(org)) departments.set(org, historical);
      if (!currentDepartment(tickets, edge.source, owner)) continue;
      const parent = tickets.get(edge.source), assignment = parent?.assignments?.at(-1);
      if (!parent || parent.ended || parent.cancellation || parent.id !== edge.request.parentTicketId ||
          parent.decisionId !== edge.request.parentDecisionId || assignment?.id !== edge.request.parentAssignmentId ||
          assignment.state !== 'running') continue;
      // An accepted or uncertain submit can arrive before the child ticket
      // snapshot. Do not mark the still-current assignment as historical.
      if (!edge.rejected && !edge.pending) {
        if (!edge.inactive && departments.get(org)?.historical)
          departments.set(org, { status: 'waiting', railLabel: '等待同步' });
        continue;
      }
      admissions.set(org, { edge, attempt });
    }
    for (const [org, {edge,attempt}] of admissions) {
      if (edge.rejected) {
        // The parent owns the outcome of a completed admission attempt.
        // This marker only describes the receiving department.
        departments.set(org, { status: 'error', railLabel: '未接单' });
        continue;
      }
      const issue = candidateFailure(attempt);
      if (issue) pending ??= issue;
      departments.set(org, issue ?? { status: 'waiting', railLabel: includeRail ? pendingRouteLabel(this,org,edge.triggerId) ?? '等待派工' : undefined });
    }
    if (!departments.has(owner) && command && !command.ticketId) {
      const attempt = [...(failures.get(trace)?.values() ?? [])].findLast(failure => failure.candidate);
      departments.set(owner, command.rejected ? { status: 'error', statusLabel: '未接纳' }
        : candidateFailure(attempt) ?? { status: 'waiting', statusLabel: '等待派工' });
    }
    const own = departments.get(owner);
    const state = own?.priority || own?.status === 'done' || own?.status === 'error' ? own : pending ?? working ?? own;
    const firstInfo = !ticketTitle && this.db.prepare(`SELECT summary FROM entries WHERE trace_id=?
      AND event IN ('gateway/command/snapshot','core/ticket/snapshot','user/message') AND summary!='' ORDER BY id LIMIT 1`).get(trace);
    const projection = { departments, trace: {
      traceId: trace, workRef,
      title: cleanLine(ticketTitle || firstInfo?.summary || workRef, 100),
      ...(command?.predecessorWorkRef ? { predecessorWorkRef: command.predecessorWorkRef } : {}),
      ...(command?.successorWorkRefs ? { successorWorkRefs: command.successorWorkRefs } : {}),
      rawCount: row.raw_count, keyCount: row.key_count, errorCount: row.error_count, warnCount: row.warn_count,
      orgCount: orgRows.length, organizations: orgRows.map(o => ({ id: o.organization_id, name: o.name || o.organization_id })),
      latestId: row.latest_id, latestAt: row.latest_at,
      latestOrgName: latest?.organization_name || latest?.organization_id || '',
      latestTitle: latest?.ignored ? alreadyEnded : latest?.title || '',
      latestSummary: cleanLine(latest?.summary || '', 80),
      status: state?.status ?? (latest?.level === 'error' ? 'error' : 'done'),
      statusLabel: state?.statusLabel ?? '暂无工单状态',
      ...(state?.endedAt ? { endedAt: state.endedAt } : {}),
    } };
    projections.set(key, projection);
    return projection;
  }
  traceSummaryRows() {
    const cache = this.traceEvidence();
    if (!cache.summaryRows) {
      const rows = this.db.prepare(`
        SELECT trace_id,COUNT(*) AS raw_count,
          SUM(CASE WHEN ${KEY_MODE_SQL} THEN 1 ELSE 0 END) AS key_count,
          SUM(CASE WHEN level='error' THEN 1 ELSE 0 END) AS error_count,
          SUM(CASE WHEN level='warn' THEN 1 ELSE 0 END) AS warn_count,
          MAX(id) AS latest_id,MAX(at) AS latest_at
        FROM entries WHERE trace_id LIKE 'work:%' GROUP BY trace_id`).all();
      const events = this.db.prepare('SELECT id,at FROM entries WHERE id IN (SELECT value FROM json_each(?))');
      for (const row of rows) {
        if (!cache.failures.has(row.trace_id)) continue;
        for (const failure of events.all(this.traceParameters(row.trace_id)[1])) {
          row.raw_count++; row.key_count++; row.error_count++;
          row.latest_id = Math.max(row.latest_id, failure.id);
          if (failure.at > row.latest_at) row.latest_at = failure.at;
        }
      }
      cache.summaryRows = rows.sort((a,b) => b.latest_id - a.latest_id);
    }
    return cache.summaryRows;
  }
  recentTraces(activeTrace = '', resolveTraceInfo) {
    const summaryRows = this.traceSummaryRows(), rows = summaryRows.slice(0, 25);
    const commands = this.traceEvidence().commands;
    const selected = activeTrace && summaryRows.find(row => row.trace_id === activeTrace);
    if (selected && !rows.includes(selected)) rows.push(selected);
    return rows.map(row => {
      const { trace } = this.traceProjection(row);
      const info = resolveTraceInfo?.(trace.workRef, trace.traceId, commands.get(trace.traceId)?.conversationId);
      return { ...trace, ...(info?.matter ? { matter: info.matter } : {}), title: info?.title || trace.title };
    });
  }
  tracePipeline(traceId) {
    if (!traceId) return [];
    const params = this.traceParameters(traceId);
    const rows = this.db.prepare(`
      SELECT organization_id AS id,
        MAX(organization_name) AS name,
        MIN(id) AS first_id,
        MAX(CASE WHEN ${KEY_MODE_SQL} THEN entries.id END) AS latest_key,
        MAX(at) AS last_at,
        COUNT(*) AS raw_count,
        SUM(CASE WHEN ${KEY_MODE_SQL} THEN 1 ELSE 0 END) AS key_count,
        SUM(CASE WHEN level='error' THEN 1 ELSE 0 END) AS error_count
      FROM entries
      WHERE ${traceWithFailures}
      GROUP BY organization_id
      ORDER BY first_id ASC
    `).all(...params);
    if (!rows.length) return [];
    const summary = traceId.startsWith('work:') && this.traceSummaryRows().find(row => row.trace_id === traceId);
    const projection = summary && this.traceProjection(summary, true);
    const failures = this.traceEvidence().failures.get(traceId);
    const lastKeyStmt = this.db.prepare(`SELECT title, event, level, ${targetEnded} AS ignored FROM entries WHERE id=?`);
    return rows.map(row => {
      const lastKey = lastKeyStmt.get(failures?.get(row.latest_key)?.attempt ?? row.latest_key);
      const errCount = Number(row.error_count || 0);
      const department = projection?.departments?.get(row.id);
      const state = department?.status ?? (lastKey?.level === 'error' ? 'error' : 'done');
      return {
        id: row.id,
        name: row.name || row.id,
        rawCount: Number(row.raw_count || 0),
        keyCount: Number(row.key_count || 0),
        errorCount: errCount,
        lastAt: row.last_at,
        lastTitle: lastKey?.ignored ? alreadyEnded : cleanLine(lastKey?.title || '', 36),
        ...(department?.historical ? { historical: true } : {}),
        ...(department?.railLabel ? { statusLabel: department.railLabel } : {}),
        state,
      };
    });
  }
  list(query, { resolveTraceInfo } = {}) {
    const where = [], values = [];
    for (const [key,column] of [['organization','organization_id'],['role','role'],['level','level']]) if (query[key]) { where.push(`${column}=?`); values.push(query[key]); }
    if(query.trace){
      const workMatch=/^work:([^:]+):(.+)$/.exec(query.trace);
      const ticketMatch=/^ticket:([^:]+):(.+)$/.exec(query.trace);
      if(workMatch){where.push(`(${traceWithFailures} OR (organization_id=?
        AND id NOT IN (SELECT value FROM json_each(?))
        AND EXISTS (SELECT 1 FROM json_each(entries.refs,'$.relatedWorkRefs') WHERE value=?)))`);values.push(...this.traceParameters(query.trace),workMatch[1],this.traceEvidence().scoped,workMatch[2]);}
      else if(ticketMatch){where.push("(trace_id=? OR (organization_id=? AND json_extract(entries.refs,'$.ticketId')=?))");values.push(query.trace,ticketMatch[1],ticketMatch[2]);}
      else{where.push('trace_id=?');values.push(query.trace);}
    }
    if (query.q) { where.push("(title LIKE ? ESCAPE '!' OR summary LIKE ? ESCAPE '!' OR trace_id LIKE ? ESCAPE '!' OR detail LIKE ? ESCAPE '!')"); const pattern='%'+query.q.replace(/[!%_]/g,'!$&')+'%'; values.push(pattern,pattern,pattern,pattern); }
    const baseClause = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const rawTotal = Number(this.db.prepare('SELECT COUNT(*) AS n FROM entries' + baseClause).get(...values).n);
    const mode = query.mode || 'all';
    const modeWhere = [...where];
    if (mode === 'key') modeWhere.push(KEY_MODE_SQL);
    else if (mode === 'milestones') modeWhere.push(MILESTONE_MODE_SQL);
    const clause = modeWhere.length ? ' WHERE ' + modeWhere.join(' AND ') : '';
    const total = mode === 'all'
      ? rawTotal
      : Number(this.db.prepare('SELECT COUNT(*) AS n FROM entries' + clause).get(...values).n);
    const foldedCount = Math.max(0, rawTotal - total);
    const pagedWhere = [...modeWhere], pagedValues = [...values];
    if (query.before !== null) { pagedWhere.push('id<?'); pagedValues.push(query.before); }
    const rows = this.db.prepare(`SELECT id,at,organization_id,organization_name,role,level,event,title,summary,trace_id,refs,historical,
      CASE WHEN ${targetEnded} THEN 1 END AS ignored,CASE WHEN event='tool/call' THEN json_extract(detail,'$.sessionEvent.data.arguments') ELSE NULL END AS call_args FROM entries`
      + (pagedWhere.length ? ' WHERE ' + pagedWhere.join(' AND ') : '')
      + ' ORDER BY id DESC LIMIT ?').all(...pagedValues, query.limit + 1);
    const resultEvent = this.db.prepare(`SELECT json_remove(json_extract(detail,'$.sessionEvent'),
      '$.data.message.content','$.data.error','$.data.meta') AS event FROM entries WHERE id=?`);
    const items = rows.slice(0, query.limit).map(row => {
      const entry = item(row);
      if (row.ignored) entry.title = alreadyEnded;
      if (row.event === 'tool/call') {
        const preview = toolCallPreview(entry.refs?.toolName || row.title?.replace(/^调用工具 · /, ''), row.call_args);
        if (preview) entry.commandPreview = preview;
      } else if (row.event === 'tool/result' && entry.refs?.sessionId && entry.refs?.callId) {
        const event = JSON.parse(resultEvent.get(row.id).event);
        const call = this.pairedCall(entry.refs,event,row.id);
        if(event){
          entry.refs.toolName=call?.toolName??null;
          entry.title='工具返回'+(call?.toolName?' · '+call.toolName:'');
        }
        if (call) {
          const toolName = call.toolName || entry.refs.toolName || '';
          const preview = toolCallPreview(toolName, call.args);
          const startMs = Date.parse(call.at), endMs = Date.parse(row.at);
          const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
          entry.pairedCall = {
            id: Number(call.id),
            at: call.at,
            toolName,
            ...(preview ? { preview } : {}),
            ...(durationMs !== null ? { durationMs } : {}),
          };
        }
      }
      return entry;
    });
    const cache = this.traceEvidence();
    cache.organizations ??= this.db.prepare('SELECT organization_id AS id,MAX(organization_name) AS name FROM entries GROUP BY organization_id ORDER BY organization_id').all();
    return {
      items,
      nextCursor: rows.length > query.limit ? Number(rows[query.limit - 1].id) : null,
      total,
      rawTotal,
      foldedCount,
      mode,
      supportsModes: true,
      organizations: cache.organizations,
      ...(query.before === null ? { traces: this.recentTraces(query.trace, resolveTraceInfo) } : {}),
      pipeline: query.trace ? this.tracePipeline(query.trace) : [],
    };
  }
  detail(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new UserError('日志标识无效');
    const row = this.db.prepare('SELECT * FROM entries WHERE id=?').get(id);
    if (!row) throw new UserError('未找到此日志记录',404);
    const detail = JSON.parse(row.detail), receipt = detail.record?.consumption;
    const related = this.traceEvidence().byEvent.get(row.id);
    return { ...item(row), detail,
      ...(row.event === 'core/disposition/snapshot' && receipt?.outcome === 'ignored' && receipt.reason === 'targetEnded' ? { title: alreadyEnded } : {}),
      ...(related ? { relatedTraces: [...related] } : {}) };
  }
  close() { this.db.close(); }
}
