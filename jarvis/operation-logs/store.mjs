import * as zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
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
// TEXT is the original JSON. New BLOBs bind the exact frame and decoded
// lengths plus a SHA-256 prefix to the sanitized UTF-8 payload.
const envelopeMagic = Buffer.from('OLZ1');
const envelopeSize = 20;
const detailChecksum = bytes => createHash('sha256').update(bytes).digest().subarray(0,8);
function encodeDetail(text, bytes) {
  if (bytes <= 1024 || !zlib.zstdCompressSync || !zlib.zstdDecompressSync) return text;
  const frame = zlib.zstdCompressSync(text,{params:{[zlib.constants.ZSTD_c_checksumFlag]:1}});
  const header = Buffer.alloc(envelopeSize);
  envelopeMagic.copy(header);
  header.writeUInt32LE(frame.length,4);
  header.writeUInt32LE(bytes,8);
  detailChecksum(text).copy(header,12);
  return Buffer.concat([header,frame]);
}
// Legacy rows contain a single checksummed Zstd frame. Follow block sizes
// to require all four trailer bytes even on decoders that accept partial EOF.
function completeLegacyFrame(frame) {
  const flags = frame[4], single = flags & 32;
  const dictionaryBytes = [0,1,2,4][flags & 3];
  const contentBytes = [single ? 1 : 0,2,4,8][flags >> 6];
  let offset = 5 + (single ? 0 : 1) + dictionaryBytes + contentBytes;
  while (offset + 3 <= frame.length) {
    const block = frame.readUIntLE(offset,3), type = (block >> 1) & 3;
    if (type === 3) return false;
    offset += 3 + (type === 1 ? 1 : block >>> 3);
    if (block & 1) return offset + 4 === frame.length;
  }
  return false;
}
const corruptDetail = Object.freeze({ corrupt:true, omitted:true, reason:'这条日志的明细已损坏，无法读取。' });
const utf8 = new TextDecoder('utf-8',{fatal:true});
// Every frame written by encodeDetail carries a checksum. Require that flag
// and a complete frame, even if a partial decode would yield valid JSON.
function decodeDetail(value) {
  try {
    let text = value;
    if (value instanceof Uint8Array) {
      if (!zlib.zstdDecompressSync) return { parsed:{ omitted:true, unsupported:true, reason:'读取压缩日志需要支持 Zstd 的 Node.js 版本。' } };
      const blob = Buffer.from(value.buffer,value.byteOffset,value.byteLength);
      const wrapped = blob.subarray(0,4).equals(envelopeMagic);
      const frame = wrapped ? blob.subarray(envelopeSize) : blob;
      if (frame.length < 10 || frame.readUInt32LE() !== 0xfd2fb528 || !(frame[4] & 4) ||
          (wrapped ? blob.readUInt32LE(4) !== frame.length : !completeLegacyFrame(frame))) return { parsed:corruptDetail };
      const {buffer,engine} = zlib.zstdDecompressSync(frame,{maxOutputLength:MAX_DETAIL_BYTES,info:true});
      if (engine.bytesWritten !== frame.length || wrapped &&
          (blob.readUInt32LE(8) !== buffer.length || !detailChecksum(buffer).equals(blob.subarray(12,envelopeSize))))
        return { parsed:corruptDetail };
      text = utf8.decode(buffer);
    }
    const parsed = JSON.parse(text);
    return parsed == null ? { parsed:corruptDetail } : {text,parsed};
  } catch { return { parsed:corruptDetail }; }
}
function detailText(value) {
  const {text,parsed} = decodeDetail(value);
  return text ?? JSON.stringify(parsed);
}
const parseDetail = value => decodeDetail(value).parsed;
function registerDetails(db) {
  db.function('log_detail',{deterministic:true},detailText);
  db.function('log_detail_corrupt',{deterministic:true},value=>Number(parseDetail(value) === corruptDetail));
}
const detailHealth = "CASE WHEN typeof(detail)='blob' THEN log_detail_corrupt(detail) ELSE NOT json_valid(detail) END AS corrupt";
// Keep the persistent expression index usable by stock SQLite, without a
// connection-specific function in the schema. Only compressed tools need
// copies of the two indexed fields. Verification still reads the full event.
const indexedStep = `IFNULL(CASE WHEN typeof(detail)='blob' THEN json_extract(refs,'$.toolStep')
  ELSE json_extract(detail,'$.sessionEvent.data.step') END,-1)`;
const indexedSources = `CASE WHEN typeof(detail)='blob' THEN json_extract(refs,'$.toolSources')
  ELSE json_extract(detail,'$.sessionEvent.sourceEventSeqs') END`;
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
    try { parsed = JSON.parse(trimmed); } catch { return cleanLine(redactText(trimmed), 220); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return cleanLine(redactText(String(redact(parsed))), 220);
  }
  const safe = redact(parsed);
  const tool = String(name || '').toLowerCase();
  let text = '';
  if (['bash', 'pwsh', 'shell'].includes(tool)) {
    const cmd = typeof safe.command === 'string' ? safe.command
      : typeof safe.cmd === 'string' ? safe.cmd
      : typeof safe.script === 'string' ? safe.script : '';
    const desc = typeof safe.description === 'string' ? safe.description : '';
    text = desc && cmd ? `${desc} · ${cmd}` : (cmd || desc);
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
  refs: JSON.parse(row.refs), historical: Boolean(row.historical), ...(row.corrupt ? {detailCorrupt:true} : {}) });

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
const outcomeEvents="'turn/end','assistant/message','assistant/attempt','tool/result','step/end'";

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
      const data = parseDetail(input.detail).sessionEvent?.data;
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
    AND event='core/ticket/snapshot' AND trace_id=? AND json_extract(log_detail(detail),'$.record.decisionId')=?
    AND json_extract(refs,'$.assignmentId')=? LIMIT 1`);
  const record = row => row && parseDetail(row.detail).record;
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
    const refs = JSON.parse(row.refs), event = parseDetail(row.detail).sessionEvent;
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
    AND trace_id LIKE 'work:%' AND json_extract(log_detail(detail),'$.record.operation')='new' ORDER BY id`);
  for (const row of rows.iterate()) {
    const command = parseDetail(row.detail).record;
    if (!command) continue;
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
const targetEnded = `(event='core/disposition/snapshot' AND json_extract(log_detail(detail),'$.record.consumption.outcome')='ignored'
  AND json_extract(log_detail(detail),'$.record.consumption.reason')='targetEnded')`;
const alreadyEnded = '目标工单已结束，已忽略请求';
const endedGuard = 'Ticket ended; new work needs a new authorized ticket';
const guardedTitle = '工单已结束，已拦截后续请求';
const businessError = `(level='error' AND id NOT IN (SELECT value FROM json_each(?)))`;
const displayedWarning = `(level='warn' OR id IN (SELECT value FROM json_each(?)))`;

// Native errors remain intact. A ready receipt alone also covers requests for
// a missing department, and is not evidence that the ticket actually closed.
const nonempty = value => typeof value === 'string' && value.trim().length > 0 && value !== '[REDACTED]';
const waitsForDepartment = value => ['department_wait', 'missing_department', 'departmentWait', 'missingDepartment']
  .some(field => Object.hasOwn(value, field));
const nativeFailure = data => data?.error || data?.isError || data?.failure || data?.message?.isError ||
  data?.result?.isError || data?.result?.error || data?.reason?.failure;

function failedStatus(value) {
  return value?.status === 'failed' || value?.state === 'failed' || value?.outcome === 'failed';
}
function completedTicket(row, refs, args, start, resultTime, finish, receipt, data) {
  if (!row || row.level !== 'info') return false;
  const ticket = parseDetail(row.detail)?.record, proof = JSON.parse(row.refs);
  const assignment = Array.isArray(ticket?.assignments) && ticket.assignments.at(-1);
  if (ticket?.id !== refs.ticketId || ticket.ended?.outcome !== 'completed' ||
      (ticket.ended.by != null && ticket.ended.by !== 'executor') || ticket.cancellation || ticket.attention ||
      assignment?.state !== 'ended' || assignment.report?.state !== 'ready' || waitsForDepartment(assignment.report) ||
      assignment.report.failure || assignment.report.error ||
      (assignment.resultReviews != null && (!Array.isArray(assignment.resultReviews) ||
        assignment.resultReviews.some(review => !review?.decision))) ||
      (proof.assignmentId != null && proof.assignmentId !== assignment.id) ||
      (refs.assignmentId != null && refs.assignmentId !== assignment.id) ||
      (refs.requestId != null && proof.requestId != null && refs.requestId !== proof.requestId)) return false;
  // The tool receipt and its enclosing native result must agree with the
  // independent final assignment, even when the Session has no assignment ID.
  for (const value of [receipt,data,data.message,data.result,receipt.result]) {
    if (!value) continue;
    if (failedStatus(value) || nativeFailure(value) || value.state === 'blocked' || value.reported === false ||
        value.result?.reported === false || value.result?.state === 'blocked' ||
        ['ticketId','ticket_id'].some(key => Object.hasOwn(value,key) && value[key] !== ticket.id) ||
        ['assignmentId','assignment_id'].some(key => Object.hasOwn(value,key) && value[key] !== assignment.id)) return false;
  }
  // Core appends decision and artifact audit text to the original summary.
  const summary = assignment.report.summary;
  if (!nonempty(args.summary) || !nonempty(summary)) return false;
  if (summary !== args.summary &&
      !((args.decisions?.length || args.artifacts?.length) && summary.startsWith(args.summary + '\n\n'))) return false;
  const reported = Date.parse(assignment.report.at), ended = Date.parse(ticket.ended.at);
  return start <= reported && reported <= resultTime && reported <= ended && ended <= finish;
}

// Older archives compacted a tool's JSON argument string while sanitizing it.
// Recover only the actual native chunks from the same step's assistant message.
// Both the archived arguments and the original receipt must independently match.
function originalCallMatches(message, call, expected) {
  if (message?.type !== 'assistant/message' || message.seq >= call.seq ||
      message.data?.turn !== call.data.turn || message.data.step !== call.data.step ||
      !Array.isArray(message.data.message?.content) || !Array.isArray(message.data.stream)) return false;
  const { callId, name, arguments: archived } = call.data;
  const blocks = message.data.message.content;
  const index = blocks.findIndex(b => b?.type === 'tool-call' && b.id === callId && b.name === name && b.arguments === archived);
  if (index < 0) return false;
  const chunks = message.data.stream.filter(c => c?.type === 'tool-call-chunks' && c.index === index);
  if (chunks[0]?.name !== name || chunks.some(c => c.id !== callId || (c.name != null && c.name !== name) ||
      !Array.isArray(c.args) || c.args.some(arg => typeof arg !== 'string'))) return false;
  const raw = chunks.flatMap(chunk => chunk.args).join('');
  try {
    return JSON.stringify(redact(JSON.parse(raw))) === archived &&
      eventFingerprint({ ...call, data: { ...call.data, arguments: raw } }) === expected;
  } catch { return false; }
}

// A later status report cannot settle an earlier write, edit, or shell action.
function writesSettled(rows, report, reportResult, source, matches, store) {
  const pending = new Map();
  for (const row of rows) {
    if (row.seq === report.seq || row.seq >= reportResult.seq || row.level !== 'info' || !nonempty(row.callId) || !nonempty(row.name)) return false;
    // The covering index only identifies candidates. Verify the canonical
    // archive row and its native receipt before accepting either half.
    const entry = source(row.seq);
    if (!entry || entry.id !== row.id) return false;
    const native = parseDetail(entry.detail)?.sessionEvent, refs = JSON.parse(entry.refs);
    const latest = row.seq < report.seq ? report.time : reportResult.time;
    if (!matches(entry,native,refs) || native.time > latest || native.data.step !== row.step ||
        native.data.failure != null || native.data.error != null) return false;
    if (row.event === 'tool/call') {
      if (pending.has(row.callId) || native.data.callId !== row.callId || native.data.name !== row.name) return false;
      if (row.name === 'orchestrator_report') {
        try {
          const args = JSON.parse(native.data.arguments);
          if (!args || failedStatus(args) || args.error || args.failure || args.isError) return false;
        } catch { return false; }
      }
      pending.set(row.callId,{...row,time:native.time});
    } else {
      const call = pending.get(row.callId);
      if (!call || call.name !== row.name || call.step !== row.step || native.time < call.time ||
          !native.data.message || native.sourceEventSeqs === undefined || store.pairedCall(refs,native)?.id !== call.id) return false;
      if (row.name === 'orchestrator_report') {
        const content = native.data.message.content;
        if (content?.length !== 1 || content[0]?.type !== 'text') return false;
        let receipt;
        try { receipt = JSON.parse(content[0].text); } catch { return false; }
        if (receipt?.reported !== true || failedStatus(receipt) || receipt.error || receipt.failure != null || receipt.isError || waitsForDepartment(receipt)) return false;
      }
      pending.delete(row.callId);
    }
  }
  return pending.size === 0;
}

function confirmedClosures(store) {
  const ids = new Set();
  const rows = store.db.prepare(`SELECT id,at,organization_id,event,refs,detail FROM entries
    WHERE level='error' AND ((event='turn/end' AND role='worker') OR ${targetEnded})`);
  const ticket = store.db.prepare(`SELECT level,refs,detail FROM entries WHERE organization_id=?
    AND json_extract(refs,'$.ticketId')=? AND event='core/ticket/snapshot' ORDER BY id DESC LIMIT 1`);
  const preceding = store.db.prepare(`SELECT id,event,at,level,organization_id,role,refs,detail FROM entries
    WHERE event IN (${outcomeEvents}) AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
      AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.sessionSeq') BETWEEN ? AND ?
    ORDER BY json_extract(refs,'$.sessionSeq') DESC`);
  const tools = store.db.prepare(`SELECT id,event,at,level,organization_id,role,refs,detail FROM entries INDEXED BY entries_tool_steps
    WHERE json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
      AND json_extract(refs,'$.historyId')=? AND event IN ('tool/call','tool/result')
      AND ${indexedStep} IN (?,-1)
    ORDER BY json_extract(refs,'$.sessionSeq')`);
  const gap = store.db.prepare('SELECT 1 FROM gaps WHERE key=?');
  const bySource = store.db.prepare('SELECT id,event,at,level,organization_id,role,refs,detail FROM entries WHERE source_key=?');
  const assistant = store.db.prepare(`SELECT json_extract(refs,'$.sessionSeq') AS seq FROM entries
    WHERE event IN (${outcomeEvents}) AND event='assistant/message'
      AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
      AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.sessionSeq')<?
    ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1`);
  const jobs = store.db.prepare(`SELECT level,refs,detail FROM entries WHERE event='job/settled'
    AND organization_id=? AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId')=?
    AND json_extract(refs,'$.sessionSeq') BETWEEN ? AND ?
    AND (json_extract(refs,'$.nativeTurn') IS NULL OR json_extract(refs,'$.nativeTurn')=?)`);
  const toolProof = store.db.prepare('SELECT binding FROM tool_receipts WHERE history=? AND seq=?');
  const firstReceipt = store.db.prepare('SELECT MIN(seq) AS seq FROM session_receipts WHERE history=?');
  const earlier = store.db.prepare(`SELECT id,event,level,json_extract(refs,'$.sessionSeq') AS seq,
      ${indexedStep} AS step,
      json_extract(refs,'$.toolName') AS name,json_extract(refs,'$.callId') AS callId FROM entries INDEXED BY entries_tool_steps
    WHERE json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=? AND json_extract(refs,'$.historyId')=?
      AND event IN ('tool/call','tool/result') AND id NOT IN (?,?)
    ORDER BY json_extract(refs,'$.sessionSeq')`);
  for (const row of rows.iterate()) {
    const { record, sessionEvent: end } = parseDetail(row.detail);
    if (row.event === 'core/disposition/snapshot') {
      if (record && !record.error && !record.failure && !record.consumption?.error && record.status !== 'failed') ids.add(row.id);
      continue;
    }
    const data = end?.data, reason = data?.reason, error = reason?.error;
    if (end?.type !== 'turn/end' || reason?.kind !== 'error' || error?.message !== endedGuard ||
        (error.code != null && !['UNKNOWN', 'targetEnded'].includes(error.code)) ||
        Object.keys(error).some(field => !['message','code'].includes(field) && error[field] != null) ||
        nativeFailure(data) || !Number.isSafeInteger(end.time) || end.time < 0 || Date.parse(row.at) !== end.time) continue;
    const refs = JSON.parse(row.refs);
    const { sessionId, historyId, ticketId, nativeTurn, sessionSeq } = refs;
    if (![row.organization_id,sessionId,historyId,ticketId].every(nonempty) ||
        [refs.assignmentId,refs.requestId].some(value => value !== undefined && !nonempty(value)) ||
        !Number.isSafeInteger(nativeTurn) || nativeTurn < 0 || nativeTurn !== data.turn ||
        !Number.isSafeInteger(sessionSeq) || sessionSeq !== end.seq || sessionSeq < 2) continue;
    const source = seq => bySource.get(digest(`dsh:history:${historyId}:${seq}`));
    const conflict = seq => gap.get(digest(`collision:${historyId}:${seq}`));
    const received = native => {
      const expected = store.eventReceipt(historyId,native.seq);
      if (!expected || conflict(native.seq)) return false;
      const archived = eventFingerprint(native);
      if (archived === expected) return true;
      if (native.type === 'tool/call' || native.type === 'tool/result') {
        const proof = toolProof.get(historyId,native.seq);
        if (proof?.binding === digest(expected + archived)) return true;
      }
      if (native.type !== 'tool/call' || native.seq < 1) return false;
      // Several writes can share a single assistant message. Keep the final
      // report's adjacency requirement and authenticate every call separately.
      const seq = native.data.name === 'orchestrator_report' ? native.seq-1
        : assistant.get(sessionId,nativeTurn,historyId,native.seq)?.seq;
      if (!Number.isSafeInteger(seq) || seq < 0 || conflict(seq)) return false;
      const prior = source(seq);
      if (prior?.event !== 'assistant/message' || prior.organization_id !== row.organization_id || prior.role !== 'worker' ||
          prior.level !== 'info' || !sameBinding(JSON.parse(prior.refs))) return false;
      const message = parseDetail(prior.detail).sessionEvent;
      return message?.seq === seq && originalCallMatches(message,native,expected);
    };
    const sameBinding = other => ['sessionId','historyId','ticketId','nativeTurn','assignmentId','requestId']
      .every(key => refs[key] === other[key]);
    if (!received(end) || gap.get(digest('rewind:history-v2:' + historyId))) continue;
    const matches = (entry, event, other) =>
      entry.level === 'info' && entry.role === 'worker' && entry.organization_id === row.organization_id &&
      sameBinding(other) &&
      event?.type === entry.event && event.data?.turn === nativeTurn && !nativeFailure(event.data) &&
      Number.isSafeInteger(event.seq) && event.seq >= 0 && event.seq < sessionSeq && event.seq === other.sessionSeq &&
      Number.isSafeInteger(event.time) && event.time >= 0 && event.time <= end.time && Date.parse(entry.at) === event.time &&
      received(event);
    const [last, previous] = preceding.all(sessionId, nativeTurn, historyId, sessionSeq - 2, sessionSeq - 1);
    const step = last?.event === 'step/end' && parseDetail(last.detail).sessionEvent;
    if (last?.event === 'step/end' && (!matches(last,step,JSON.parse(last.refs)) || step.seq !== sessionSeq - 1)) continue;
    const result = step ? previous : last;
    if (result?.event !== 'tool/result') continue;
    const event = parseDetail(result.detail).sessionEvent, message = event?.data?.message;
    if (!matches(result,event,JSON.parse(result.refs)) || event.sourceEventSeqs === undefined ||
        event.seq !== sessionSeq - (step ? 2 : 1) ||
        !Number.isSafeInteger(event.data.step) || event.data.step < 0 ||
        (step && (step.data.step !== event.data.step || step.time < event.time)) ||
        (data.step != null && data.step !== event.data.step) ||
        message?.content?.length !== 1 || message.content[0]?.type !== 'text') continue;
    // The preview's legacy call-ID fallback is never authoritative for closure.
    const pending = new Map();
    let report, invalid = false;
    for (const tool of tools.iterate(sessionId,nativeTurn,historyId,event.data.step)) {
      const native = parseDetail(tool.detail).sessionEvent, other = JSON.parse(tool.refs);
      if (!matches(tool,native,other) || native.data.step !== event.data.step || native.seq > event.seq || !nonempty(other.callId)) {
        invalid = true; break;
      }
      if (tool.event === 'tool/call') {
        if (native.data.callId !== other.callId || pending.has(other.callId)) { invalid = true; break; }
        pending.set(other.callId, { id: tool.id, native });
      } else {
        const opened = pending.get(other.callId), paired = store.pairedCall(other,native);
        if (native.sourceEventSeqs === undefined || !opened || paired?.id !== opened.id || opened.native.time > native.time) { invalid = true; break; }
        pending.delete(other.callId);
        if (tool.id === result.id && paired.toolName === 'orchestrator_report' && opened.native.data.name === paired.toolName)
          report = { ...opened.native, entryId: opened.id };
      }
    }
    if (invalid || pending.size || !report) continue;
    let args, receipt;
    try {
      args = JSON.parse(report.data.arguments);
      receipt = JSON.parse(message.content[0].text);
    } catch { continue; }
    if (args?.state !== 'ready' || receipt?.reported !== true || receipt.error || receipt.failure != null || receipt.isError ||
        waitsForDepartment(args) || waitsForDepartment(receipt)) continue;
    // Check each intervening sequence against its own archived event and native
    // receipt. The result, optional step/end and turn/end were verified above.
    for (let seq = report.seq + 1; seq < event.seq; seq++) {
      const middle = source(seq), native = middle && parseDetail(middle.detail).sessionEvent;
      if (native?.seq !== seq || !matches(middle,native,JSON.parse(middle.refs)) ||
          native.time < report.time || native.time > event.time) { invalid = true; break; }
    }
    if (invalid) continue;
    // Neither half of a deleted write pair will appear in the tool index.
    const turn = store.turnStart(sessionId,report.seq,historyId);
    const start = turn?.turn === nativeTurn ? turn.seq : firstReceipt.get(historyId).seq;
    if (!Number.isSafeInteger(start) ||
        !store.historyCovered(historyId,start,report.seq,{organizationId:row.organization_id,sessionId,historyId}) ||
        !writesSettled(earlier.iterate(sessionId,nativeTurn,historyId,report.entryId,result.id),report,event,source,matches,store)) continue;
    for (const job of jobs.iterate(row.organization_id,sessionId,historyId,start,sessionSeq,nativeTurn)) {
      const settled = parseDetail(job.detail).sessionEvent;
      if (!settled?.data || job.level === 'error' || failedStatus(settled.data) || nativeFailure(settled.data) ||
          conflict(JSON.parse(job.refs).sessionSeq)) { invalid = true; break; }
    }
    if (!invalid && completedTicket(ticket.get(row.organization_id,ticketId),refs,args,report.time,event.time,end.time,receipt,event.data))
      ids.add(row.id);
  }
  return { ids, json: JSON.stringify([...ids]) };
}

function displayedEntry(row, closures) {
  if (closures.ids.has(row?.id)) return { ...row, level: 'warn', title: row.ignored ? alreadyEnded : guardedTitle };
  return row?.ignored ? { ...row, title: alreadyEnded } : row;
}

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
    registerDetails(db);
    db.exec('BEGIN');
    const reviewReader=routerReviewReader(db);
    const usageRows=`SELECT id,source_key,at,organization_id,role,event,refs,trace_id,historical,${detailHealth} FROM entries
      WHERE event IN (${modelEvents})`;
    const rows=db.prepare(usageRows+' AND id>? ORDER BY id LIMIT ?').all(after,limit+1);
    const byId=db.prepare(usageRows+' AND id=?');
    const prior=db.prepare(`SELECT id FROM entries WHERE json_extract(refs,'$.modelUsage.responseIdHash')=?
      AND json_extract(refs,'$.modelUsage.provider') IS ? AND id<? AND id>? ORDER BY id LIMIT 1`);
    // A live event can precede discovery of a new segment. Compare native
    // fingerprints, never redacted content, including across usage pages.
    const roots=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('history_roots','history_segments') ORDER BY name LIMIT 1").get();
    // Resolve the active owner by sequence, including branches that have
    // since disappeared from history_segments but still have a durable root.
    const activeSegment=roots && db.prepare(`WITH lineage(base) AS (
      SELECT IFNULL((SELECT base FROM ${roots.name} WHERE history=?),?))
      SELECT IFNULL((SELECT history FROM history_segments WHERE base=lineage.base AND first<=?
        ORDER BY first DESC LIMIT 1),lineage.base) AS history FROM lineage`);
    const matchingEvent=roots && db.prepare(`SELECT e.id FROM entries e
      JOIN session_receipts old ON old.history=json_extract(e.refs,'$.historyId') AND old.seq=json_extract(e.refs,'$.sessionSeq')
      JOIN session_receipts current ON current.history=? AND current.seq=old.seq AND current.fingerprint=old.fingerprint
      LEFT JOIN ${roots.name} a ON a.history=old.history
      LEFT JOIN ${roots.name} b ON b.history=current.history
      WHERE e.organization_id=? AND json_extract(e.refs,'$.sessionId')=? AND json_extract(e.refs,'$.sessionSeq')=?
        AND e.event IN (${modelEvents}) AND (e.id<? OR old.history=?) AND e.id>? AND old.history<>current.history
        AND IFNULL(a.base,old.history)=IFNULL(b.base,current.history)
      ORDER BY e.id LIMIT 1`);
    const compaction=db.prepare(`SELECT event,json_extract(refs,'$.sessionSeq') AS seq,
      json_extract(refs,'$.modelUsage.turn') AS turn FROM entries WHERE event IN (${compactionEvents})
      AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.modelUsage.compactionIdHash')=?
      ORDER BY json_extract(refs,'$.sessionSeq') LIMIT 4`);
    // Only a previously counted request can suppress a later observation.
    // Apply the same rules on both sides of a page boundary, including
    // corruption, incomplete compactions and prior duplicate decisions.
    const measured=new Map();
    function firstCounted(query,...args) {
      if (!query) return;
      let cursor=0;
      for (;;) {
        const candidate=query.get(...args,cursor);
        if (!candidate) return;
        cursor=candidate.id;
        const result=measured.get(cursor) ?? measure(byId.get(cursor));
        if (result?.countable) return candidate;
      }
    }
    function measure(row) {
      if (!row) return;
      const refs=JSON.parse(row.refs),receipt=refs.modelUsage;
      const gaps=receipt?[...(receipt.gaps??[])]:['unindexed-receipt'];
      if(row.corrupt)gaps.push('corrupt-detail');
      if(!refs.historyId)gaps.push('unverified-history');
      const indexed=refs.historyId && refs.sessionId && Number.isSafeInteger(refs.sessionSeq);
      const active=indexed && activeSegment?.get(refs.historyId,refs.historyId,refs.sessionSeq)?.history;
      const supersededBy=active && active!==refs.historyId ? active : null;
      if (supersededBy) gaps.push('superseded-live-event');
      const reused=!supersededBy && receipt?.responseIdHash && firstCounted(prior,receipt.responseIdHash,receipt.provider,row.id);
      const duplicate=reused || (!supersededBy && receipt?.kind==='request' && indexed
        && firstCounted(matchingEvent,refs.historyId,row.organization_id,refs.sessionId,refs.sessionSeq,row.id,null));
      if(duplicate)gaps.push(reused?'response-reused':'event-reused');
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
      const result={refs,receipt,gaps,duplicate,supersededBy,countable:receipt?.kind==='request'&&gaps.length===0};
      measured.set(row.id,result);
      return result;
    }
    const items=rows.slice(0,limit).map(row=>{
      const {refs,receipt,gaps,duplicate,supersededBy,countable}=measure(row);
      // Resolve a forward link only after excluding the superseded row from
      // both response and fingerprint deduplication. Different payloads never link.
      const replacement=supersededBy && receipt?.kind==='request' &&
        firstCounted(matchingEvent,refs.historyId,row.organization_id,refs.sessionId,refs.sessionSeq,0,supersededBy);
      if (replacement) gaps.push('event-reused');
      const attributed=receipt?.turn!=null;
      // A verified delegation chain can be established after the event. Relinking
      // updates trace_id without rewriting the original department's refs.
      const linked=attributed&&/^work:([^:]+):(.+)$/.exec(row.trace_id);
      const reviews=attributed&&row.role==='router'?reviewReader(row.organization_id,refs,receipt.turn):{links:[],gaps:[]};
      const workRefs=attributed?[...new Set([refs.workRef,...(refs.relatedWorkRefs??[]),linked?.[2],...reviews.links.map(match=>match[2])].filter(Boolean))]:[];
      const owners=new Set([linked?.[1],...reviews.links.map(match=>match[1])].filter(Boolean));
      const triggerIds=attributed?[...new Set([refs.triggerId,...(refs.relatedTriggerIds??[])].filter(Boolean))]:[];
      const shared=workRefs.length>1||owners.size>1||triggerIds.length>1;
      // One billable request may serve several tickets. Never allocate its full usage
      // to a single work item without a unique, complete ownership chain.
      const countableForWork=countable&&!shared&&owners.size===1&&workRefs.length===1&&reviews.gaps.length===0;
      return {id:row.id,sourceKey:row.source_key,at:row.at,organizationId:row.organization_id,role:row.role,event:row.event,
        historyId:refs.historyId??null,sessionSeq:refs.sessionSeq,workRefs,triggerIds,shared,
        workOrganizationId:owners.size===1?[...owners][0]:null,attributionGaps:reviews.gaps,
        workAttribution:reviews.gaps.length?'incomplete':!workRefs.length?'unassigned':shared?'shared':'linked',
        ...receipt,...(row.corrupt?{detailCorrupt:true}:{}),gaps,duplicateOf:replacement?.id??duplicate?.id??null,
        countable,countableForWork};
    });
    return {items,nextAfter:rows.length>limit?items.at(-1).id:null,
      sourceGaps:db.prepare('SELECT COUNT(*) AS n FROM gaps').get().n};
  } finally {db.close();}
}

// The normal snapshot envelope ends with the already sanitized JSON value.
// Hash those UTF-8 bytes directly during migration. Other archive formats
// still use the exact record/proof projection used by snapshot().
function archivedSnapshotHash(detail, proof) {
  if (detail instanceof Uint8Array) {
    const bytes = Buffer.from(detail.buffer,detail.byteOffset,detail.byteLength);
    const prefix = /^\{"provenance":"snapshot","observedAt":"[0-9T:.Z+-]+","sourceAt":(?:null|"[0-9T:.Z+-]+"),"record":/
      .exec(bytes.toString('latin1',0,192));
    if (prefix && bytes.at(-1) === 125) {
      const hash = createHash('sha256');
      if (proof) hash.update('[');
      hash.update(bytes.subarray(prefix[0].length,-1));
      if (proof) hash.update(',').update(JSON.stringify(proof)).update(']');
      return hash.digest('hex');
    }
    detail = bytes.toString('utf8');
  }
  const parsed = JSON.parse(detail);
  if (parsed?.omitted) return;
  const value = parsed && Object.hasOwn(parsed,'record') ? parsed.record : parsed;
  return digest(JSON.stringify(proof ? [value,proof] : value));
}

// A digest identifies the observed value, not the business entity. In
// particular two keys may have identical state after redaction.
function legacySnapshotKey(row, keys) {
  const [source,...parts] = row.event.slice(0,-'/snapshot'.length).split('/');
  const kind = parts.join('/'), prefix = `snapshot:${source}:${row.organization_id}:${kind}:`;
  const scope = keys.filter(k => k.startsWith(prefix) || !k.startsWith('snapshot:'));
  const trace = row.trace_id;
  if (trace.startsWith('snapshot:')) {
    return scope.find(k => k.startsWith(prefix) &&
      trace === `snapshot:${row.organization_id}:${source}:${kind}:${k.slice(prefix.length)}`);
  }
  // Work traces may span several tickets. Compare IDs only when the trace
  // explicitly names the same kind of entity as the source key.
  const entity = kind === 'work_links' ? 'work' : kind;
  if (trace.startsWith(entity+':')) {
    const owner = `${entity}:${row.organization_id}:`;
    if (!trace.startsWith(owner)) return;
    const id = trace.slice(owner.length);
    const matches = scope.filter(key => {
      const suffix = key.startsWith(prefix) ? key.slice(prefix.length) : key;
      return id && (suffix === id || suffix.endsWith(':'+id));
    });
    return matches.length === 1 ? matches[0] : undefined;
  }
  return scope.length === 1 ? scope[0] : undefined;
}

export class LogStore {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.wal = file === ':memory:' ? null : file + '-wal';
    try {
      registerDetails(this.db);
      this.initialize();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  initialize() {
    // Reconstruct the exact source / organization / kind prefix from the
    // deleted snapshot event. A slash inside a kind is part of its identity.
    const legacyScope = `'snapshot:' || substr(OLD.event,1,instr(OLD.event,'/')-1) || ':' || OLD.organization_id || ':' ||
      substr(OLD.event,instr(OLD.event,'/')+1,length(OLD.event)-instr(OLD.event,'/')-9) || ':'`;
    const uncertain = `key NOT GLOB 'snapshot:*' OR instr(key,${legacyScope})=1`;
    this.db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      PRAGMA journal_size_limit=16777216; PRAGMA wal_autocheckpoint=1000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT UNIQUE NOT NULL,
        at TEXT NOT NULL, organization_id TEXT NOT NULL, organization_name TEXT NOT NULL, role TEXT NOT NULL,
        level TEXT NOT NULL, event TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, trace_id TEXT NOT NULL,
        refs TEXT NOT NULL, historical INTEGER NOT NULL, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS entries_trace ON entries(trace_id,id);
      CREATE INDEX IF NOT EXISTS entries_errors ON entries(id) WHERE level='error';
      CREATE INDEX IF NOT EXISTS entries_turn_outcomes ON entries(json_extract(refs,'$.sessionId'),json_extract(refs,'$.nativeTurn'),
        json_extract(refs,'$.historyId'),json_extract(refs,'$.sessionSeq')) WHERE event IN (${outcomeEvents});
      CREATE INDEX IF NOT EXISTS entries_model_events ON entries(id) WHERE event IN (${modelEvents});
      CREATE INDEX IF NOT EXISTS entries_model_sequence ON entries(organization_id,json_extract(refs,'$.sessionId'),
        json_extract(refs,'$.sessionSeq'),id) WHERE event IN (${modelEvents});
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
      CREATE INDEX IF NOT EXISTS entries_history_coverage ON entries(organization_id,json_extract(refs,'$.sessionId'),
        json_extract(refs,'$.historyId'),json_extract(refs,'$.sessionSeq')) WHERE json_extract(refs,'$.sessionSeq') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_ticket ON entries(organization_id, json_extract(refs,'$.ticketId')) WHERE json_extract(refs,'$.ticketId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_trigger ON entries(organization_id, json_extract(refs,'$.triggerId')) WHERE json_extract(refs,'$.triggerId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_command ON entries(organization_id, json_extract(refs,'$.commandId')) WHERE json_extract(refs,'$.commandId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_delegation ON entries(organization_id, json_extract(refs,'$.delegationId')) WHERE json_extract(refs,'$.delegationId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_user_message ON entries(organization_id, json_extract(refs,'$.userMessageId')) WHERE json_extract(refs,'$.userMessageId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_org_request ON entries(organization_id, json_extract(refs,'$.requestId')) WHERE json_extract(refs,'$.requestId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_tool_call ON entries(json_extract(refs,'$.sessionId'), json_extract(refs,'$.callId')) WHERE event='tool/call';
      CREATE INDEX IF NOT EXISTS entries_work_summary ON entries(trace_id, id, level, event, organization_id, at) WHERE trace_id LIKE 'work:%';
      CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS history_segments (base TEXT NOT NULL, first INTEGER NOT NULL, history TEXT NOT NULL,
        PRIMARY KEY(base,first)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS history_roots (history TEXT PRIMARY KEY, base TEXT NOT NULL) WITHOUT ROWID;
      INSERT OR IGNORE INTO history_roots SELECT history,base FROM history_segments;
      CREATE TABLE IF NOT EXISTS session_receipts (history TEXT NOT NULL, seq INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(history,seq)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS tool_receipts (history TEXT NOT NULL, seq INTEGER NOT NULL, binding TEXT NOT NULL, PRIMARY KEY(history,seq)) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS log_tool_removed AFTER DELETE ON tool_receipts BEGIN
        UPDATE metadata SET value=value+1 WHERE key='receipt-revision';
      END;
      CREATE TRIGGER IF NOT EXISTS log_tool_changed AFTER UPDATE ON tool_receipts BEGIN
        UPDATE metadata SET value=value+1 WHERE key='receipt-revision';
      END;
      CREATE TABLE IF NOT EXISTS snapshots (key TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gaps (key TEXT PRIMARY KEY, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS snapshot_entries (entry_id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS legacy_snapshot_hashes (key TEXT PRIMARY KEY, hash TEXT NOT NULL);
      INSERT OR IGNORE INTO metadata VALUES ('archive-revision','0');
      INSERT OR IGNORE INTO metadata VALUES ('receipt-revision','0');
      CREATE TRIGGER IF NOT EXISTS log_receipt_removed AFTER DELETE ON session_receipts BEGIN
        UPDATE metadata SET value=value+1 WHERE key='archive-revision';
      END;
      CREATE TRIGGER IF NOT EXISTS log_receipt_changed AFTER UPDATE ON session_receipts BEGIN
        UPDATE metadata SET value=value+1 WHERE key='archive-revision';
      END;
      CREATE TRIGGER IF NOT EXISTS log_receipt_added AFTER INSERT ON session_receipts BEGIN
        UPDATE metadata SET value=value+1 WHERE key='receipt-revision';
      END;
      CREATE TRIGGER IF NOT EXISTS log_gap_added AFTER INSERT ON gaps BEGIN
        UPDATE metadata SET value=value+1 WHERE key='receipt-revision';
      END;
      CREATE TRIGGER IF NOT EXISTS log_entry_changed AFTER UPDATE ON entries BEGIN
        UPDATE metadata SET value=value+1 WHERE key='receipt-revision';
        UPDATE metadata SET value=value+1 WHERE key='archive-revision' AND (
          OLD.organization_id IS NOT NEW.organization_id OR OLD.source_key IS NOT NEW.source_key OR
          OLD.event IS NOT NEW.event OR (OLD.refs IS NOT NEW.refs AND
          json_extract(OLD.refs,'$.historyId','$.sessionId','$.sessionSeq') IS NOT
          json_extract(NEW.refs,'$.historyId','$.sessionId','$.sessionSeq')));
      END;
      CREATE TRIGGER IF NOT EXISTS log_entry_removed AFTER DELETE ON entries BEGIN
        DELETE FROM snapshots WHERE key=(SELECT key FROM snapshot_entries WHERE entry_id=OLD.id);
        DELETE FROM snapshot_entries WHERE entry_id=OLD.id;
        UPDATE metadata SET value=value+1 WHERE key='archive-revision';
      END;
      CREATE TRIGGER IF NOT EXISTS log_archive_empty AFTER DELETE ON entries WHEN NOT EXISTS (SELECT 1 FROM entries) BEGIN
        DELETE FROM snapshots;
        DELETE FROM cursors;
        DELETE FROM history_segments;
      END;
      CREATE TRIGGER IF NOT EXISTS log_legacy_empty AFTER DELETE ON entries WHEN NOT EXISTS (SELECT 1 FROM entries) BEGIN
        DELETE FROM legacy_snapshot_hashes;
      END;
      CREATE TRIGGER IF NOT EXISTS log_legacy_scope_removed AFTER DELETE ON entries
        WHEN OLD.event GLOB '*/snapshot' AND EXISTS(SELECT 1 FROM legacy_snapshot_hashes) BEGIN
        DELETE FROM snapshots WHERE key IN (SELECT key FROM legacy_snapshot_hashes WHERE ${uncertain});
        DELETE FROM legacy_snapshot_hashes WHERE ${uncertain};
      END;
      CREATE TRIGGER IF NOT EXISTS log_snapshot_removed AFTER DELETE ON snapshots BEGIN
        UPDATE metadata SET value=value+1 WHERE key='archive-revision';
      END;
      CREATE TRIGGER IF NOT EXISTS log_snapshot_changed AFTER UPDATE ON snapshots
        WHEN OLD.key<>NEW.key OR NOT EXISTS (SELECT 1 FROM snapshot_entries WHERE key=NEW.key AND hash=NEW.hash) BEGIN
        UPDATE metadata SET value=value+1 WHERE key='archive-revision';
      END;`);
    // Both tool queries fix the first three expressions. A multi-step IN
    // predicate before the sequence used to require merging sorted runs.
    const toolIndex = `CREATE INDEX entries_tool_steps ON entries(json_extract(refs,'$.sessionId'),json_extract(refs,'$.nativeTurn'),
      json_extract(refs,'$.historyId'),json_extract(refs,'$.sessionSeq'),
      ${indexedStep},event,level,json_extract(refs,'$.toolName'),
      json_extract(refs,'$.callId'),${indexedSources}) WHERE event IN ('tool/call','tool/result')`;
    if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='entries_tool_steps'").get()?.sql !== toolIndex) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec('DROP INDEX IF EXISTS entries_tool_steps');
        this.db.exec(toolIndex);
        this.db.exec('COMMIT');
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
    }
    this.relinkStmts = new Map();
    this.linkLegacySnapshots();
    this.indexFailedAttempts();
    // Only histories already present at startup can predate tool receipts.
    this.legacyTurns = new Map();
    for (const row of this.db.prepare(`SELECT refs FROM entries WHERE level='error'
        AND role='worker' AND event='turn/end' AND summary=?`).iterate(endedGuard)) {
      const {historyId,nativeTurn} = JSON.parse(row.refs);
      if (!historyId || !Number.isSafeInteger(nativeTurn)) continue;
      if (!this.legacyTurns.has(historyId)) this.legacyTurns.set(historyId,{turns:new Set()});
      this.legacyTurns.get(historyId).turns.add(nativeTurn);
    }
    this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('since', new Date().toISOString());
    this.since = String(this.db.prepare("SELECT value FROM metadata WHERE key='since'").get().value);
  }
  // Legacy snapshot source keys contain a random UUID. Match the latest
  // sanitized observation by its original digest and scope, never by row order
  // alone. A pruned, size-limited or ambiguous record keeps its old receipt
  // separately until the next real transition, without inventing an entry ID.
  linkLegacySnapshots() {
    const missing = `SELECT s.key,s.hash FROM snapshots s
      WHERE NOT EXISTS(SELECT 1 FROM snapshot_entries e WHERE e.key=s.key)
        AND NOT EXISTS(SELECT 1 FROM legacy_snapshot_hashes h WHERE h.key=s.key)`;
    if (!this.db.prepare(missing + ' LIMIT 1').get()) return;
    this.db.exec('SAVEPOINT log_legacy_snapshots');
    try {
      const receipts = new Map();
      for (const {key,hash} of this.db.prepare(missing).iterate()) {
        if (!receipts.has(hash)) receipts.set(hash,[]);
        receipts.get(hash).push(key);
      }
      const linked = new Set();
      const attach = this.db.prepare('INSERT INTO snapshot_entries(entry_id,key,hash) VALUES (?,?,?)');
      const column = this.db.prepare('PRAGMA encoding').get().encoding === 'UTF-8' ? 'CAST(log_detail(detail) AS BLOB)' : 'log_detail(detail)';
      const entries = this.db.prepare(`SELECT id,organization_id,event,trace_id,refs,${column} AS detail FROM entries
        WHERE event GLOB '*/snapshot' AND NOT EXISTS(SELECT 1 FROM snapshot_entries s WHERE s.entry_id=entries.id)
        ORDER BY id DESC`);
      for (const row of entries.iterate()) {
        const refs = JSON.parse(row.refs), proof = refs.reviewAdmission ?? refs.reviewKeys;
        const hash = archivedSnapshotHash(row.detail,proof);
        const keys = receipts.get(hash);
        if (!keys) continue;
        const key = legacySnapshotKey(row,keys);
        if (!key || linked.has(key)) continue;
        attach.run(row.id,key,hash);
        linked.add(key);
      }
      this.db.exec('INSERT INTO legacy_snapshot_hashes(key,hash) ' + missing);
      this.db.exec('RELEASE log_legacy_snapshots');
    } catch (error) {
      this.db.exec('ROLLBACK TO log_legacy_snapshots; RELEASE log_legacy_snapshots');
      throw error;
    }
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
        const issue = modelFailure(JSON.parse(row.refs).modelUsage, parseDetail(row.detail).sessionEvent?.data);
        if (issue) update.run(issue.level, issue.title, issue.summary, row.id);
      }
      this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run(key, '1');
      this.db.exec('RELEASE log_errors');
    } catch (error) {
      this.db.exec('ROLLBACK TO log_errors; RELEASE log_errors');
      throw error;
    }
  }
  changes() {
    this.readChanges ??= this.db.prepare('SELECT total_changes() AS n');
    return this.readChanges.get().n;
  }
  checkpoint() {
    // Auto-checkpoint handles ordinary commits. Retry a large backlog after
    // readers leave, even when there has been no further write. PASSIVE never
    // waits for their locks. Size retention applies on the next WAL reset.
    if (!this.wal || this.db.isTransaction) return;
    const stat = statSync(this.wal,{throwIfNoEntry:false});
    if (!stat || stat.size <= 16777216) { this.checkedWal = undefined; return; }
    const version = [stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
    if (version === this.checkedWal) return;
    const result = this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    if (!result.busy && result.log === result.checkpointed) this.checkedWal = version;
    return result;
  }
  cursor(key) {
    this.readCursor ??= this.db.prepare('SELECT value FROM cursors WHERE key=?');
    return Number(this.readCursor.get(key)?.value ?? 0);
  }
  // Keep the revision-specific evidence separate from the high-water mark:
  // only a different source snapshot can confirm a real truncation.
  observedHistoryEnd(key,stamp) {
    const row=this.db.prepare(`SELECT json_extract(value,'$.end') AS observed FROM metadata
      WHERE key=? AND json_extract(value,'$.stamp')=?`).get(key,eventFingerprint(stamp));
    return row?.observed ?? 0;
  }
  saveHistoryEnd(key,end,stamp,observed) {
    this.setCursor(key,end);
    if (!end) this.db.prepare('DELETE FROM metadata WHERE key=?').run(key);
    else if (stamp) this.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)')
      .run(key,JSON.stringify({stamp:eventFingerprint(stamp),end:observed}));
  }
  snapshotHashes(receipts) {
    // Run inside log_page, including when an external connection repaired
    // or deleted receipts. Bound both parameter size and SQL compilation.
    this.readHashes ??= this.db.prepare('SELECT key,hash FROM snapshots WHERE key IN (SELECT value FROM json_each(?))');
    const live = new Map(), keys = [];
    const flush = () => {
      for (const {key,hash} of this.readHashes.iterate(JSON.stringify(keys))) live.set(key,hash);
      keys.length = 0;
    };
    for (const receipt of receipts) {
      keys.push(receipt.key);
      if (keys.length === 512) flush();
    }
    if (keys.length) flush();
    return live;
  }
  legacyEvent(sessionId,event) {
    const row=this.db.prepare('SELECT detail FROM entries WHERE source_key=?').get(digest(`dsh:${sessionId}:${event.seq}`));
    if(!row)return;
    const prior=parseDetail(row.detail).sessionEvent;
    if(!prior)return 'unknown';
    // Matching redacted content can rule out an additive charge, never establish ownership.
    return eventFingerprint(prior)===eventFingerprint(redact(event))?'overlap':'different';
  }
  // Old cursors can already be at EOF. Only reopen the individual tool
  // events whose archived text cannot be verified from their native hash.
  legacyToolSequences({historyId,sessionId,organizationId}, next) {
    const history = this.legacyTurns.get(historyId);
    if (!history) return [];
    if (history.pending && history.bound===next) return history.pending;
    const sequences = new Set();
    const tools = this.db.prepare(`SELECT e.detail,r.seq,r.fingerprint FROM entries e
      JOIN session_receipts r ON r.history=? AND r.seq=json_extract(e.refs,'$.sessionSeq')
      WHERE json_extract(e.refs,'$.sessionId')=? AND json_extract(e.refs,'$.nativeTurn')=?
        AND json_extract(e.refs,'$.historyId')=? AND e.organization_id=? AND e.role='worker'
        AND e.event IN ('tool/call','tool/result') AND e.level='info' AND r.seq<?
        AND NOT EXISTS (SELECT 1 FROM tool_receipts p WHERE p.history=r.history AND p.seq=r.seq)`);
    for (const turn of history.turns) for (const row of tools.iterate(historyId,sessionId,turn,historyId,organizationId,next)) {
      const native = parseDetail(row.detail)?.sessionEvent;
      if (native?.seq === row.seq && !nativeFailure(native.data) &&
          !(native.type === 'tool/call' && native.data.name === 'orchestrator_report') &&
          eventFingerprint(native) !== row.fingerprint) sequences.add(row.seq);
    }
    history.bound=next;
    return history.pending = [...sequences];
  }
  eventMatches(history, event, remember=false) {
    const fingerprint=eventFingerprint(event);
    if(remember)this.db.prepare('INSERT OR IGNORE INTO session_receipts VALUES (?,?,?)').run(history,event.seq,fingerprint);
    if (this.eventReceipt(history,event.seq)!==fingerprint) return false;
    // Only the original ingestion path sees both sides of redaction. Bind
    // them before discarding secrets, never infer success from redacted text.
    // Final reports retain the stricter independent chunk/receipt check.
    if (remember && (event.type==='tool/result' || event.type==='tool/call' && event.data?.name!=='orchestrator_report')
        && !nativeFailure(event.data)) {
      const archived = eventFingerprint(redact(event));
      if (archived !== fingerprint) {
        const saved = this.db.prepare('INSERT OR IGNORE INTO tool_receipts VALUES (?,?,?)')
          .run(history,event.seq,digest(fingerprint + archived));
        if (saved.changes) this.traceCache = null;
      }
    }
    return true;
  }
  // A truncated log can reuse sequence numbers. Keep both archives intact
  // and split only at the first new event that differs from the old suffix.
  historySegments(owner) {
    const first = { first:owner.inherited ?? 0, history:owner.historyId ?? 'legacy:'+owner.sessionId };
    if (!owner.historyId) return [first];
    this.readSegments ??= this.db.prepare('SELECT first,history FROM history_segments WHERE base=? ORDER BY first');
    return [first,...this.readSegments.all(owner.historyId)];
  }
  branchHistory(base,first) {
    const history = digest(randomUUID());
    this.db.prepare('DELETE FROM history_segments WHERE base=? AND first>=?').run(base,first);
    this.db.prepare('INSERT INTO history_segments VALUES (?,?,?)').run(base,first,history);
    // Preserve lineage even when a later rewrite replaces the active suffix.
    this.db.prepare('INSERT INTO history_roots VALUES (?,?)').run(history,base);
    return history;
  }
  eventReceipt(history,seq) {
    this.readReceipt ??= this.db.prepare('SELECT fingerprint FROM session_receipts WHERE history=? AND seq=?');
    return this.readReceipt.get(history,seq)?.fingerprint;
  }
  historyCovered(history,start,next,owner) {
    // Receipt keys are unique. Count each only if the owning Session still
    // has an archived entry, including credential masks and omitted details.
    // Unary + removes INTEGER affinity from the right operand so SQLite can
    // use all four expression-index columns, including the exact JSON sequence.
    this.coveredReceipts ??= this.db.prepare(`SELECT COUNT(*) AS n FROM session_receipts r
      WHERE r.history=? AND r.seq>=? AND r.seq<? AND EXISTS (
        SELECT 1 FROM entries e WHERE e.organization_id=? AND json_extract(e.refs,'$.sessionId')=?
          AND json_extract(e.refs,'$.historyId') IS ? AND json_extract(e.refs,'$.sessionSeq') = +r.seq
          AND json_extract(e.refs,'$.sessionSeq') IS NOT NULL)`);
    return next >= start && this.coveredReceipts.get(history,start,next,
      owner.organizationId,owner.sessionId,owner.historyId??null).n === next-start;
  }
  setCursor(key, value) { this.db.prepare('INSERT INTO cursors VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value').run(key,value); }
  gap(key,detail) {
    const result = this.db.prepare('INSERT OR IGNORE INTO gaps VALUES (?,?)').run(digest(key),JSON.stringify(redact(detail)));
    if (result.changes) this.traceCache = null;
  }
  gaps() {
    const count=Number(this.db.prepare('SELECT COUNT(*) AS n FROM gaps').get().n);
    return {count,recent:this.db.prepare('SELECT detail FROM gaps ORDER BY rowid DESC LIMIT 3').all().map(row=>JSON.parse(row.detail))};
  }
  requestRoute(binding,seq) {
    this.readRoute ??= this.db.prepare(`SELECT
      CASE event WHEN 'request/header' THEN json_extract(log_detail(detail),'$.sessionEvent.data.header.config.provider')
        ELSE json_extract(log_detail(detail),'$.sessionEvent.data.provider') END AS provider,
      CASE event WHEN 'request/header' THEN json_extract(log_detail(detail),'$.sessionEvent.data.header.config.model')
        ELSE json_extract(log_detail(detail),'$.sessionEvent.data.model') END AS model
      FROM entries WHERE event IN (${routeEvents}) AND json_extract(refs,'$.sessionId')=?
        AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.sessionSeq')>=?
        AND json_extract(refs,'$.sessionSeq')<?
      ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1`);
    const local=this.readRoute.get(binding.sessionId,binding.historyId??null,binding.inherited??0,seq);
    if (local || !binding.historyId) return local;
    // Search only the retained ranges of the active history, newest first.
    // A later header in a discarded suffix must never supply this route.
    this.routeBase ??= this.db.prepare('SELECT base FROM history_roots WHERE history=?');
    const base=this.routeBase.get(binding.historyId)?.base;
    if (!base) return;
    const segments=this.historySegments({...binding,historyId:base});
    for (let i=segments.findIndex(segment=>segment.history===binding.historyId);i>0;i--) {
      const prior=segments[i-1];
      const route=this.readRoute.get(binding.sessionId,prior.history,prior.first,Math.min(seq,segments[i].first));
      if (route) return route;
    }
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
    const rows=this.db.prepare(`SELECT id,at,organization_id,role,json_extract(refs,'$.ticketId') AS ticketId,json_extract(refs,'$.toolName') AS toolName,
        json_extract(log_detail(detail),'$.sessionEvent.data.arguments') AS args FROM entries
      WHERE event='tool/call' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId') IS ?
        AND json_extract(refs,'$.callId')=? AND json_extract(refs,'$.nativeTurn') IS ?
        AND json_extract(log_detail(detail),'$.sessionEvent.data.step') IS ? AND ${prior}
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
    const storedDetail = limited ? JSON.stringify({ omitted: true, reason: '明细超过日志单条 4 MiB 上限，未保存正文。', originalBytes: bytes, sha256: digest(detail) }) : encodeDetail(detail,bytes);
    const indexed = storedDetail instanceof Uint8Array && ['tool/call','tool/result'].includes(clean.event)
      ? { toolStep: clean.detail.sessionEvent?.data?.step, toolSources: clean.detail.sessionEvent?.sourceEventSeqs } : {};
    const result = this.db.prepare(`INSERT OR IGNORE INTO entries(source_key,at,organization_id,organization_name,role,level,event,title,summary,trace_id,refs,historical,detail)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(digest(sourceKey), clean.at, clean.organizationId, clean.organizationName,
      clean.role, clean.level, clean.event, clean.title, clip(String(clean.summary ?? '')) + (limited ? '（明细超过上限，未保存正文）' : ''),
      clean.traceId, JSON.stringify({ ...clean.refs, ...indexed, ...(limited ? { detailOmitted: true } : {}) }), clean.historical ? 1 : 0, storedDetail);
    if(!Number(result.changes)&&clean.refs?.nativeTurn!==undefined){
      const prior=this.db.prepare('SELECT id,trace_id,refs FROM entries WHERE source_key=?').get(digest(sourceKey));
      const oldRefs=JSON.parse(prior.refs),refs={...oldRefs,...clean.refs,relatedWorkRefs:[...new Set([...(oldRefs.relatedWorkRefs??[]),...(clean.refs.relatedWorkRefs??[])])]};
      this.db.prepare('UPDATE entries SET refs=?,trace_id=?,title=? WHERE id=?').run(JSON.stringify(refs),prior.trace_id.startsWith('work:')&&!clean.traceId.startsWith('work:')?prior.trace_id:clean.traceId,clean.title,prior.id);
      this.traceCache = null;
    }
    return { inserted: Number(result.changes) > 0, limited };
  }
  snapshotHash(key) {
    this.readSnapshotHash ??= this.db.prepare('SELECT hash FROM snapshots WHERE key=?');
    return this.readSnapshotHash.get(key)?.hash;
  }
  archiveRevision() {
    this.readArchiveRevision ??= this.db.prepare("SELECT value FROM metadata WHERE key='archive-revision'");
    return this.readArchiveRevision.get()?.value;
  }
  snapshot(key, record) {
    const value=redact(record.detail && Object.hasOwn(record.detail,'record') ? record.detail.record : record.detail);
    const proof=record.refs.reviewAdmission??record.refs.reviewKeys;
    const hash=digest(JSON.stringify(proof?[value,proof]:value));
    if (this.snapshotHash(key) === hash) return { inserted: false, hash };
    this.db.exec('SAVEPOINT log_snapshot');
    try {
      // Link the sanitized digest to its actual entry. If just the deduplication
      // table was cleared, repair it without duplicating a surviving observation.
      const present = this.db.prepare(`SELECT 1 FROM snapshot_entries AS s JOIN entries AS e ON e.id=s.entry_id
        WHERE s.key=? AND s.hash=? UNION ALL SELECT 1 FROM legacy_snapshot_hashes WHERE key=? AND hash=? LIMIT 1`).get(key,hash,key,hash);
      const result = present ? { inserted:false } : this.append(record, `snapshot:${key}:${randomUUID()}`);
      if (!present) {
        if (!result.inserted) throw new Error('Snapshot was not archived');
        this.db.prepare('INSERT OR REPLACE INTO snapshot_entries VALUES (last_insert_rowid(),?,?)').run(key,hash);
        this.db.prepare('DELETE FROM legacy_snapshot_hashes WHERE key=?').run(key);
      }
      this.db.prepare('INSERT INTO snapshots VALUES (?,?) ON CONFLICT(key) DO UPDATE SET hash=excluded.hash').run(key,hash);
      this.db.exec('RELEASE log_snapshot'); return { ...result, hash };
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
    if (rows.length) this.traceCache = null;
    for(const row of rows){const refs=JSON.parse(row.refs);update.run(JSON.stringify(redact({...refs,relatedWorkRefs:[...new Set([...(refs.relatedWorkRefs??[]),workRef])]})),row.id);}
  }
  attachRequest(org,requestId,extra) {
    const rows=this.db.prepare("SELECT id,refs FROM entries WHERE organization_id=? AND json_extract(refs,'$.requestId')=?").all(org,requestId);
    const update=this.db.prepare('UPDATE entries SET refs=? WHERE id=?');
    for(const row of rows){
      const refs=JSON.parse(row.refs);
      if(extra.preparationBinding && extra.preparationBinding!==refs.preparationBinding)continue;
      this.traceCache = null;
      update.run(JSON.stringify(redact({...refs,...extra,relatedWorkRefs:[...new Set([...(refs.relatedWorkRefs??[]),...(extra.relatedWorkRefs??[])])]})),row.id);
    }
  }
  // Resolve at read time. Receipts and verified cross-department links can
  // arrive after the model call. Keep shared turns intact in the archive.
  traceEvidence() {
    const { maxId, version, receipts } = this.db.prepare(`SELECT COALESCE((SELECT MAX(id) FROM entries),0) AS maxId,
      (SELECT value FROM metadata WHERE key='receipt-revision') AS receipts,
      data_version AS version FROM pragma_data_version`).get();
    const prior = this.traceCache, revision = this.archiveRevision();
    if (prior?.version === version && prior.revision === revision && prior.receipts === receipts) {
      if (prior.maxId === maxId) return prior;
      // Lifecycle rows have their own trace, no work links and no Session evidence.
      // Inspect only the committed tail. A mixed batch must invalidate the whole view.
      if (prior.maxId < maxId && !this.db.prepare(`SELECT 1 FROM entries WHERE id>? AND NOT (
          trace_id GLOB 'lifecycle:*' AND role='runtime' AND event GLOB 'instance/*' AND event NOT GLOB '*/snapshot'
          AND json_type(refs,'$.relatedWorkRefs') IS NULL) LIMIT 1`).get(prior.maxId)) {
        prior.maxId = maxId;
        return prior;
      }
    }
    const failures = new Map(), byEvent = new Map(), review = routerReviewReader(this.db), commands = commandLinks(this.db);
    const candidates = candidateInputs(this.db), delegated = delegatedCandidateReader(this.db);
    const attempts = this.db.prepare(`SELECT id,organization_id,trace_id,refs FROM entries INDEXED BY entries_model_events
      WHERE event IN (${modelEvents}) AND role='router' AND level='error' AND event='assistant/attempt' ORDER BY id`);
    const next = this.db.prepare(`SELECT id,event,level,trace_id,refs,json_extract(log_detail(detail),'$.sessionEvent.data.reason.kind') AS reason
      FROM entries WHERE event IN (${outcomeEvents}) AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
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
    return this.traceCache = { maxId, version, revision, receipts, failures, byEvent, scoped: JSON.stringify([...scoped]), commands,
      closures: confirmedClosures(this), projections: new Map() };
  }
  traceParameters(trace) {
    return [trace, JSON.stringify([...(this.traceEvidence().failures.get(trace)?.keys() ?? [])])];
  }
  traceProjection(row, includeRail = false) {
    const { commands, failures, projections, closures } = this.traceEvidence();
    const trace = row.trace_id, command = commands.get(trace);
    const key = includeRail ? 'rail:' + trace : trace;
    if (projections.has(key)) return projections.get(key);
    const params = this.traceParameters(trace);
    const latest = displayedEntry(this.db.prepare(`SELECT id,organization_name,organization_id,level,title,summary,
      ${targetEnded} AS ignored FROM entries WHERE id=?`).get(failures.get(trace)?.get(row.latest_id)?.attempt ?? row.latest_id), closures);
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
      const ticket = parseDetail(snapshot.detail).record, refs = JSON.parse(snapshot.refs), org = snapshot.organization_id;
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
        const request = parseDetail(row.detail).record?.request;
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
      latestTitle: latest?.title || '',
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
          SUM(CASE WHEN ${businessError} THEN 1 ELSE 0 END) AS error_count,
          SUM(CASE WHEN ${displayedWarning} THEN 1 ELSE 0 END) AS warn_count,
          MAX(id) AS latest_id,MAX(at) AS latest_at
        FROM entries WHERE trace_id LIKE 'work:%' GROUP BY trace_id`).all(cache.closures.json, cache.closures.json);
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
    const { closures, failures: allFailures } = this.traceEvidence();
    const params = this.traceParameters(traceId);
    const rows = this.db.prepare(`
      SELECT organization_id AS id,
        MAX(organization_name) AS name,
        MIN(id) AS first_id,
        MAX(CASE WHEN ${KEY_MODE_SQL} THEN entries.id END) AS latest_key,
        MAX(at) AS last_at,
        COUNT(*) AS raw_count,
        SUM(CASE WHEN ${KEY_MODE_SQL} THEN 1 ELSE 0 END) AS key_count,
        SUM(CASE WHEN ${businessError} THEN 1 ELSE 0 END) AS error_count
      FROM entries
      WHERE ${traceWithFailures}
      GROUP BY organization_id
      ORDER BY first_id ASC
    `).all(closures.json, ...params);
    if (!rows.length) return [];
    const summary = traceId.startsWith('work:') && this.traceSummaryRows().find(row => row.trace_id === traceId);
    const projection = summary && this.traceProjection(summary, true);
    const failures = allFailures.get(traceId);
    const lastKeyStmt = this.db.prepare(`SELECT id, title, event, level, ${targetEnded} AS ignored FROM entries WHERE id=?`);
    return rows.map(row => {
      const lastKey = displayedEntry(lastKeyStmt.get(failures?.get(row.latest_key)?.attempt ?? row.latest_key), closures);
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
        lastTitle: cleanLine(lastKey?.title || '', 36),
        ...(department?.historical ? { historical: true } : {}),
        ...(department?.railLabel ? { statusLabel: department.railLabel } : {}),
        state,
      };
    });
  }
  organizationNames({ maxId, version }) {
    const prior = this.orgCache;
    if (prior?.version === version && prior.maxId === maxId) return prior.rows;
    // MAX over the prior groups and the new rows uses the same SQLite collation
    // as the original aggregate, including when a department is renamed.
    const rows = prior?.version === version && prior.maxId < maxId
      ? this.db.prepare(`SELECT id, MAX(name) AS name FROM (
          SELECT organization_id AS id, organization_name AS name FROM entries WHERE entries.id>?
          UNION ALL SELECT json_extract(value,'$.id'),json_extract(value,'$.name') FROM json_each(?)
        ) GROUP BY id ORDER BY id`).all(prior.maxId, JSON.stringify(prior.rows))
      : this.db.prepare('SELECT organization_id AS id,MAX(organization_name) AS name FROM entries GROUP BY organization_id ORDER BY organization_id').all();
    this.orgCache = { maxId, version, rows };
    return rows;
  }
  list(query, { resolveTraceInfo } = {}) {
    const cache = this.traceEvidence(), key = JSON.stringify(query);
    // Keep just one page. Matter titles, ownership and source coverage are
    // request-local and can change independently of the operation log.
    const previous = cache.page?.key === key ? cache.page : null;
    if (!previous || (previous.maxId !== cache.maxId && !query.trace?.startsWith('work:'))) {
      cache.page = { key, maxId: cache.maxId, result: this.readPage(query, cache, previous) };
    }
    return {
      ...structuredClone(cache.page.result),
      organizations: this.organizationNames(cache).map(row => ({ ...row })),
      ...(query.before === null ? { traces: this.recentTraces(query.trace, resolveTraceInfo) } : {}),
    };
  }
  readPage(query, cache, previous) {
    const where = [], values = [];
    for (const [key,column] of [['organization','organization_id'],['role','role']]) if (query[key]) { where.push(`${column}=?`); values.push(query[key]); }
    if (query.level === 'error' || query.level === 'warn') {
      where.push(query.level === 'error' ? businessError : displayedWarning);
      values.push(cache.closures.json);
    } else if (query.level) { where.push('level=?'); values.push(query.level); }
    if(query.trace){
      const workMatch=/^work:([^:]+):(.+)$/.exec(query.trace);
      const ticketMatch=/^ticket:([^:]+):(.+)$/.exec(query.trace);
      if (workMatch) {
        // Shared turns belong in the list but are not exclusive work evidence.
        // Resolve once instead of expanding the owner's JSON refs for every
        // count, page, level change and poll. Keep the admission exclusions.
        if (cache.related?.trace !== query.trace) {
          const ids = new Set(cache.failures.get(query.trace)?.keys());
          const related = this.db.prepare(`SELECT id FROM entries WHERE organization_id=?
            AND id NOT IN (SELECT value FROM json_each(?))
            AND EXISTS (SELECT 1 FROM json_each(entries.refs,'$.relatedWorkRefs') WHERE value=?)`);
          for (const row of related.iterate(workMatch[1], cache.scoped, workMatch[2])) ids.add(row.id);
          cache.related = { trace: query.trace, json: JSON.stringify([...ids]) };
        }
        where.push(traceWithFailures);
        values.push(query.trace, cache.related.json);
      }
      else if(ticketMatch){where.push("(trace_id=? OR (organization_id=? AND json_extract(entries.refs,'$.ticketId')=?))");values.push(query.trace,ticketMatch[1],ticketMatch[2]);}
      else{where.push('trace_id=?');values.push(query.trace);}
    }
    if (query.q) { where.push("(title LIKE ? ESCAPE '!' OR summary LIKE ? ESCAPE '!' OR trace_id LIKE ? ESCAPE '!' OR log_detail(detail) LIKE ? ESCAPE '!')"); const pattern='%'+query.q.replace(/[!%_]/g,'!$&')+'%'; values.push(pattern,pattern,pattern,pattern); }
    const mode = query.mode || 'all';
    const modeFilter = mode === 'key' ? KEY_MODE_SQL : mode === 'milestones' ? MILESTONE_MODE_SQL : '';
    // A surviving page at a newer maxId means only independent lifecycle
    // records arrived. Count that suffix only, preserving totals across pages.
    const countWhere = previous ? [...where, 'id>?'] : where;
    const countValues = previous ? [...values, previous.maxId] : values;
    const counts = this.db.prepare('SELECT COUNT(*) AS raw' +
      (modeFilter ? `,COUNT(*) FILTER (WHERE ${modeFilter}) AS visible` : '') +
      ' FROM entries' + (countWhere.length ? ' WHERE ' + countWhere.join(' AND ') : '')).get(...countValues);
    const rawTotal = (previous?.result.rawTotal ?? 0) + counts.raw;
    const total = (previous?.result.total ?? 0) + (counts.visible ?? counts.raw);
    const foldedCount = Math.max(0, rawTotal - total);
    const pagedWhere = [...where], pagedValues = [...values];
    if (modeFilter) pagedWhere.push(modeFilter);
    if (query.before !== null) { pagedWhere.push('id<?'); pagedValues.push(query.before); }
    const rows = this.db.prepare(`SELECT id,at,organization_id,organization_name,role,level,event,title,summary,trace_id,refs,historical,${detailHealth},
      CASE WHEN ${targetEnded} THEN 1 END AS ignored,CASE WHEN event='tool/call' THEN json_extract(log_detail(detail),'$.sessionEvent.data.arguments') ELSE NULL END AS call_args FROM entries`
      + (pagedWhere.length ? ' WHERE ' + pagedWhere.join(' AND ') : '')
      + ' ORDER BY id DESC LIMIT ?').all(...pagedValues, query.limit + 1);
    const resultEvent = this.db.prepare(`SELECT json_remove(json_extract(log_detail(detail),'$.sessionEvent'),
      '$.data.message.content','$.data.error','$.data.meta') AS event FROM entries WHERE id=?`);
    const items = rows.slice(0, query.limit).map(row => {
      const entry = item(displayedEntry(row, cache.closures));
      if (row.corrupt) return entry;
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
    return {
      items,
      nextCursor: rows.length > query.limit ? Number(rows[query.limit - 1].id) : null,
      total,
      rawTotal,
      foldedCount,
      mode,
      supportsModes: true,
      pipeline: query.trace ? this.tracePipeline(query.trace) : [],
    };
  }
  detail(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new UserError('日志标识无效');
    const row = this.db.prepare('SELECT * FROM entries WHERE id=?').get(id);
    if (!row) throw new UserError('未找到此日志记录',404);
    const detail = parseDetail(row.detail), receipt = detail.record?.consumption;
    const { byEvent, closures } = this.traceEvidence(), related = byEvent.get(row.id);
    row.corrupt = detail === corruptDetail;
    row.ignored = row.event === 'core/disposition/snapshot' && receipt?.outcome === 'ignored' && receipt.reason === 'targetEnded';
    return { ...item(displayedEntry(row, closures)), detail,
      ...(related ? { relatedTraces: [...related] } : {}) };
  }
  close() { this.db.close(); }
}
