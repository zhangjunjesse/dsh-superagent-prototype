import * as zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { UserError } from '../config.mjs';
import { redact, redactText } from './redact.mjs';
import { attributedRefs, eventAttribution, operationAttribution, reviewAdmission, reviewFailure, reviewProofs, scopedReviewProof, verifiedDelivery } from './correlation.mjs';
import { notificationText } from '../dsh/gateway.mjs';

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

const usageGroups = ['request','session','work','ticket','stage','step'];
const stageNames = { jarvis:'日常对话', router:'任务分派', worker:'任务执行', compaction:'上下文压缩' };
const allocationKinds=['exclusive','shared','unattributed','unverified'];
const usageFilters = ['organization','role','level','q','trace','sessionId','historyId','workRef','workOrganizationId','ticketId','allocation'];
const usageParameters = new Set([...usageFilters,'groupBy','sort','stage','minTokens','turn','step','limit','cursor']);

function validCursorKey(value,kind) {
  if (typeof value!=='string') return false;
  const parts=JSON.parse(value);
  if (!Array.isArray(parts) || JSON.stringify(parts)!==value) return false;
  const [a,b,c]=parts;
  const key=v=>nonempty(v) && !/[\u0000-\u001f\u007f]/.test(v);
  const shapes = {
    request:parts.length===2 && (a===null || key(a)) && count(b)!==null,
    session:parts.length===3 && key(a) && key(b) && (c===null || key(c)),
    ticket:parts.length===2 && key(a) && key(b),
    work:parts.length===2 && key(a) && key(b),
    step:parts.length===3 && key(a) && count(b)!==null && count(c)!==null,
    stage:parts.length===1 && typeof a==='string' && Object.hasOwn(stageNames,a),
  };
  // A well-formed cursor for another view is a conflict, not a parse error.
  return kind ? shapes[kind] : Object.values(shapes).some(Boolean);
}

export function parseUsageQuery(parameters) {
  const input = parameters instanceof URLSearchParams ? parameters : new URLSearchParams(parameters ?? {});
  const seen = new Set();
  for (const [name,value] of input) {
    if (!usageParameters.has(name) || seen.has(name) || !value.trim() ||
        value.length > (name === 'cursor' ? 16384 : name === 'q' ? 1000 : 500) ||
        /[\u0000-\u001f\u007f]/.test(value)) throw new UserError('用量筛选条件有误，请检查后重试');
    seen.add(name);
  }
  const integer = (name, fallback = null) => {
    const raw = input.get(name);
    if (raw === null) return fallback;
    if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new UserError('请输入有效的非负整数');
    return Number(raw);
  };
  const query = { groupBy: input.get('groupBy') ?? 'work', sort: input.get('sort') ?? 'tokens_desc',
    stage: input.get('stage'), minTokens: integer('minTokens'), turn: integer('turn'), step: integer('step'),
    limit: integer('limit',50) };
  for (const name of usageFilters) query[name] = input.get(name);
  if (!usageGroups.includes(query.groupBy) || !['tokens_desc','recent'].includes(query.sort) ||
      query.workOrganizationId && (!query.workRef || query.workOrganizationId.includes(':')) ||
      query.allocation && !allocationKinds.includes(query.allocation) ||
      query.stage && !Object.hasOwn(stageNames,query.stage) ||
      query.level && !['debug','info','warn','error'].includes(query.level))
    throw new UserError('用量筛选条件有误，请检查后重试');
  if (query.limit < 1 || query.limit > 200) throw new UserError('每页可查看 1 到 200 条记录');
  // Normalize defaults and field order. No search text goes into the cursor.
  query.fingerprint = digest(JSON.stringify(query));
  if (input.has('cursor')) {
    const cursor = input.get('cursor');
    try {
      const parsed = JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
      const [version, fingerprint, tokens, id, key] = parsed;
      if (!Array.isArray(parsed) || parsed.length!==5 || count(version)===null || !isDigest(fingerprint) ||
          tokens!==null && count(tokens)===null || !count(id) ||
          !validCursorKey(key,fingerprint===query.fingerprint?query.groupBy:null) ||
          Buffer.from(JSON.stringify(parsed)).toString('base64url') !== cursor) throw new Error();
      query.cursor = { version, fingerprint, tokens, id, key };
    } catch { throw new UserError('分页信息有误，请刷新后重试'); }
  }
  return query;
}

const RELINK_SQL = {
  ticketId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.ticketId')=? AND trace_id!=?",
  triggerId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.triggerId')=? AND trace_id!=?",
  commandId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.commandId')=? AND trace_id!=?",
  userMessageId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.userMessageId')=? AND trace_id!=?",
  delegationId: "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.delegationId')=? AND trace_id!=?",
};

const modelEvents="'assistant/message','assistant/attempt','compaction/start','compaction/summary','compaction/end','llm/retry','llm/retry-started'";
const requestEvents="'assistant/message','assistant/attempt','compaction/summary'";
const timingEvents="'step/start','step/end','session/end-seed','turn/end'";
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

// The ticket snapshot authenticates the full review. Its compact parallel
// representation can only be checked once the actual delivery is available.
function reviewRecordReader(db) {
  const row=db.prepare('SELECT detail FROM entries WHERE id=?');
  return id=>parseDetail(row.get(id)?.detail).record;
}

// Resolve late host acknowledgements and ticket links at read time. A new
// review in an existing turn must not retroactively claim its earlier steps.
function routerReviewReader(db, indexed=false, replay=attributionReader(db)) {
  const readRecord=reviewRecordReader(db);
  // The standalone usage reader also supports archives without store indexes.
  const relays=db.prepare(`SELECT id,json_extract(refs,'$.sessionSeq') AS seq,
      CASE WHEN json_type(refs,'$.reviewRelay')='text' THEN json_extract(refs,'$.reviewRelay') END AS digest FROM entries ${indexed ? 'INDEXED BY entries_turn_inputs' : ''}
    WHERE event='user/message' AND role='router' AND organization_id=? AND json_extract(refs,'$.sessionId')=?
      AND json_extract(refs,'$.historyId') IS ? AND json_extract(refs,'$.nativeTurn')=?
      AND json_extract(refs,'$.sessionSeq')<? AND json_extract(refs,'$.reviewRelay') IS NOT NULL
    ORDER BY json_extract(refs,'$.sessionSeq')`);
  const reused=db.prepare(`SELECT id FROM entries WHERE event='user/message' AND organization_id=?
    AND json_extract(refs,'$.reviewRelay')=? AND id<>? LIMIT 1`);
  const admission=db.prepare(`SELECT id,
    CASE WHEN json_type(refs,'$.reviewTicket')='text' THEN json_extract(refs,'$.reviewTicket') END AS ticket,
    CASE WHEN json_type(refs,'$.reviewKey')='text' THEN json_extract(refs,'$.reviewKey') END AS proof
    FROM entries WHERE event='instance/native-delivery/snapshot'
      AND organization_id=? AND json_extract(refs,'$.reviewAdmission')=? LIMIT 1`);
  const ticket=db.prepare(`SELECT id,trace_id,
    CASE WHEN json_type(refs,'$.reviewKeys')='array' THEN json_extract(refs,'$.reviewKeys') END AS proofs FROM entries
    WHERE event='core/ticket/snapshot' AND organization_id=? AND json_extract(refs,'$.ticketId')=? ORDER BY id DESC LIMIT 1`);
  const cache=new Map();
  return (org,refs,turn)=>{
    const links=[],verified=[],gaps=new Set(),dependencies=new Set();
    for(const {id,digest,seq} of relays.all(org,refs.sessionId,refs.historyId??null,turn,refs.sessionSeq)){
      if(!cache.has(id)){
        const legacy=nonempty(digest)&&digest!=='unverified';
        const other=legacy&&reused.get(org,digest,id);
        // Older snapshots did not recognize sequence-addressed reviews. Use
        // only the proof for this exact, uniquely consumed message.
        const scoped=replay?.(org,'router',{...refs,nativeTurn:turn,sessionSeq:seq})?.scopedReview;
        const receipt=!other && (scoped?.relayId===id ? scoped : legacy && admission.get(org,digest));
        const current=nonempty(receipt?.ticket)&&nonempty(receipt?.proof)&&ticket.get(org,receipt.ticket);
        const keys=current?.proofs && JSON.parse(current.proofs);
        let proof=receipt?.proof;
        if (keys && receipt?.id && !keys.includes(proof)) {
          // Legacy native deliveries can lack a scoped request row.
          const record=readRecord(receipt.id);
          const checked=record && reviewAdmission(record,record);
          if (checked?.reviewAdmission===digest && checked.reviewKey===proof && checked.reviewTicket===receipt.ticket) {
            const card=JSON.parse(record.input.text);
            const core=readRecord(current.id);
            if (core && card.parallel_producers) proof=reviewProofs(core,card).get(proof);
          }
        }
        const link=keys && keys.includes(proof) && /^work:([^:]+):(.+)$/.exec(current.trace_id);
        // Retain the identities of both positive and negative evidence. A
        // replaced duplicate relay can restore a previously rejected link.
        cache.set(id,{match:link&&{link,ticket:receipt.ticket,proof},
          ids:[id,other?.id,receipt?.id,current?.id].filter(Boolean)});
      }
      const {match,ids}=cache.get(id);
      for (const proof of ids) dependencies.add(proof);
      if(match){links.push(match.link);verified.push({...match,relayId:id});}else gaps.add('unverified-review');
    }
    return {links,verified,gaps:[...gaps],dependencies};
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

function candidateCard(input) {
  const data = parseDetail(input.detail).sessionEvent?.data;
  try { return JSON.parse(data.content.filter(item => item.type === 'text').map(item => item.text).join('\n')); }
  catch { return; }
}

// A Router turn can get more candidates after a failed call. Whole-turn
// correlations are useful for browsing, but do not date those admissions.
function candidateInputs(db) {
  const inputs = db.prepare(`SELECT refs,detail FROM entries INDEXED BY entries_turn_inputs WHERE event='user/message' AND role='router'
    AND organization_id=? AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId')=?
    AND json_extract(refs,'$.nativeTurn')=? AND json_extract(refs,'$.sessionSeq')<?`);
  return (org, refs) => {
    const admitted = new Set();
    for (const input of inputs.iterate(org, refs.sessionId, refs.historyId, refs.nativeTurn, refs.sessionSeq)) {
      const id = JSON.parse(input.refs).triggerId;
      if (!id) continue;
      const card = candidateCard(input);
      if (card?.kind !== 'candidate' && card?.kind !== 'resume_candidate') continue;
      if ((card.trigger_id ?? card.triggerId) !== id) continue;
      admitted.add(id);
      if (card.kind === 'candidate' && Array.isArray(card.batch))
        for (const peer of card.batch) if (typeof peer?.trigger_id === 'string') admitted.add(peer.trigger_id);
    }
    return admitted;
  };
}

// Successful retries need not produce another assistant/attempt. Look up
// only this trigger's relays, then verify a reply and clean end in the same
// native history. Collection order and wall clocks can both be misleading.
function candidateRetryReader(db) {
  const inputs = db.prepare(`SELECT refs,detail FROM entries INDEXED BY entries_org_trigger
    WHERE organization_id=? AND json_extract(refs,'$.triggerId')=? AND event='user/message' AND role='router'
      AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId')=?
      AND json_extract(refs,'$.nativeTurn')>? AND json_extract(refs,'$.sessionSeq')>?`);
  const outcomes = db.prepare(`SELECT event,level,json_extract(refs,'$.sessionSeq') AS seq,
      CASE WHEN event='turn/end' THEN json_extract(log_detail(detail),'$.sessionEvent.data.reason.kind') END AS reason
    FROM entries INDEXED BY entries_turn_outcomes WHERE event IN (${outcomeEvents})
      AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
      AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.sessionSeq')>?
      AND organization_id=? AND role='router' AND event IN ('assistant/message','turn/end')
    ORDER BY json_extract(refs,'$.sessionSeq')`);
  return (org,refs,endSeq,trigger) => {
    if (!trigger || !Number.isSafeInteger(endSeq)) return false;
    for (const input of inputs.iterate(org,trigger,refs.sessionId,refs.historyId,refs.nativeTurn,endSeq)) {
      const {nativeTurn,sessionSeq} = JSON.parse(input.refs), card = candidateCard(input);
      if (!Number.isSafeInteger(nativeTurn) || !Number.isSafeInteger(sessionSeq) ||
          card?.kind!=='resume_candidate' || card.trigger_id!==trigger || card.retry_of_turn!==refs.nativeTurn) continue;
      let reply;
      for (const row of outcomes.iterate(refs.sessionId,nativeTurn,refs.historyId,sessionSeq,org)) {
        if (!Number.isSafeInteger(row.seq)) break;
        if (row.event==='turn/end') {
          if (reply!==undefined && reply<row.seq && row.level==='info' && row.reason==='stop') return true;
          break;
        }
        if (row.level==='info') reply=row.seq;
      }
    }
    return false;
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

// SQLite cannot index each member of a JSON array. Keep the reverse
// references in the same transaction as the source row, including relinks.
function indexRoutingRefs(db) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('routing_refs') WHERE name='source_key'").get()) return;
  const failure=alias=>`${alias}.event='assistant/attempt' AND ${alias}.role='router' AND ${alias}.level='error'`;
  const insert=alias=>[['work','relatedWorkRefs'],['trigger','relatedTriggerIds']].map(([kind,field])=>
    `INSERT OR IGNORE INTO routing_refs
      SELECT ${alias}.organization_id,'${kind}',j.value,${alias}.id,${alias}.source_key
      FROM ${alias==='e'?'entries e CROSS JOIN ':''}json_each(${alias}.refs,'$.${field}') j
      WHERE ${failure(alias)} AND j.type='text';`).join('\n');
  db.exec('SAVEPOINT log_routing');
  try {
    // Rebuild older indexes from the surviving entries. REPLACE can evict
    // either unique identity without firing a DELETE trigger. Clean up only
    // after an actual insert so INSERT OR IGNORE cannot erase a valid link.
    db.exec(`DROP TRIGGER IF EXISTS routing_insert;
      DROP TRIGGER IF EXISTS routing_update;
      DROP TRIGGER IF EXISTS routing_delete;
      DROP TABLE IF EXISTS routing_refs;
      CREATE TABLE routing_refs(
        organization_id TEXT,kind TEXT,ref TEXT,entry_id INTEGER,source_key TEXT NOT NULL,
        PRIMARY KEY(organization_id,kind,ref,entry_id)) WITHOUT ROWID;
      CREATE INDEX routing_entries ON routing_refs(entry_id);
      CREATE INDEX routing_sources ON routing_refs(source_key);
      CREATE TRIGGER routing_insert AFTER INSERT ON entries BEGIN
        DELETE FROM routing_refs WHERE entry_id=NEW.id OR source_key=NEW.source_key;
        ${insert('NEW')}
      END;
      CREATE TRIGGER routing_update AFTER UPDATE OF id,source_key,organization_id,event,role,level,refs ON entries
        WHEN (${failure('OLD')}) OR (${failure('NEW')}) BEGIN
        DELETE FROM routing_refs WHERE entry_id=OLD.id;
        ${insert('NEW')}
      END;
      CREATE TRIGGER routing_delete AFTER DELETE ON entries WHEN ${failure('OLD')} BEGIN
        DELETE FROM routing_refs WHERE entry_id=OLD.id;
      END;
      ${insert('e')}
      RELEASE log_routing`);
  } catch (error) {
    db.exec('ROLLBACK TO log_routing; RELEASE log_routing');
    throw error;
  }
}

function routingEvidence(db,attempts,commands) {
  const failures = new Map(), byEvent = new Map(), review = routerReviewReader(db,true);
  const candidates = candidateInputs(db), delegated = delegatedCandidateReader(db), retried = candidateRetryReader(db);
  const next = db.prepare(`SELECT id,event,level,trace_id,refs,json_extract(log_detail(detail),'$.sessionEvent.data.reason.kind') AS reason
    FROM entries WHERE event IN (${outcomeEvents}) AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
    AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.sessionSeq')>? AND organization_id=?
    AND event IN ('turn/end','assistant/message','assistant/attempt') ORDER BY json_extract(refs,'$.sessionSeq') LIMIT 1`);
  const scoped = new Set();
  for (const row of attempts) {
    const refs = JSON.parse(row.refs);
    if (!refs.historyId || !refs.sessionId || !Number.isSafeInteger(refs.nativeTurn) || !Number.isSafeInteger(refs.sessionSeq)) continue;
    const { verified } = review(row.organization_id, refs, refs.nativeTurn);
    const end = next.get(refs.sessionId, refs.nativeTurn, refs.historyId, refs.sessionSeq, row.organization_id);
    const terminal = end?.event === 'turn/end' && end.reason === 'error';
    // Some hosts also store a failed turn/end against every local candidate.
    // Keep both error rows, but scope that summary to the same actual call.
    const endRefs = terminal && JSON.parse(end.refs);
    const localEnd = terminal && end.level === 'error' && endRefs.relatedWorkRefs;
    if (refs.relatedTriggerIds?.length) scoped.add(row.id);
    if (localEnd?.length) scoped.add(end.id);
    const attach = (trace, evidence, event = row) => {
      if (trace === event.trace_id) return;
      if (!failures.has(trace)) failures.set(trace, new Map());
      failures.get(trace).set(event.id, { org: row.organization_id, ...evidence, terminal });
      if (!byEvent.has(event.id)) byEvent.set(event.id, new Set());
      byEvent.get(event.id).add(trace);
    };
    const admitted = candidates(row.organization_id, refs);
    const resumed = trigger => end?.event === 'assistant/message' ||
      terminal && retried(row.organization_id,refs,endRefs.sessionSeq,trigger);
    for (const ref of refs.relatedWorkRefs ?? []) {
      const trace = `work:${row.organization_id}:${ref}`, command = commands.get(trace);
      if (!command || refs.relatedTriggerIds?.length &&
          (!refs.relatedTriggerIds.includes(command.triggerId) || !admitted.has(command.triggerId))) continue;
      // The command retains its original receivedAt even when admission
      // succeeds later. The validated consumption is stronger than that date.
      const recovered = command.applied || resumed(command.triggerId);
      attach(trace, { candidate: true, recovered });
      if (localEnd && localEnd.includes(ref)) attach(trace, { attempt: row.id, recovered }, end);
    }
    for (const id of admitted) {
      if (!refs.relatedTriggerIds?.includes(id)) continue;
      const edge = delegated(row.organization_id, id);
      if (edge) attach(edge.trace, { edge, recovered: resumed(id) });
    }
    for (const { link, ticket, proof } of verified) attach(link[0], { ticket, proof });
  }
  return {failures,byEvent,scoped:JSON.stringify([...scoped])};
}

function commandLinks(db,trace) {
  const commands = new Map();
  const rows = db.prepare(`SELECT trace_id,organization_id,detail FROM entries INDEXED BY entries_work_summary WHERE event='gateway/command/snapshot'
    AND trace_id LIKE 'work:%' ${trace ? 'AND trace_id=?' : ''}
    AND json_extract(log_detail(detail),'$.record.operation')='new' ORDER BY id`);
  for (const row of rows.iterate(...(trace ? [trace] : []))) {
    const command = parseDetail(row.detail).record;
    if (!command) continue;
    const receipt = command.consumption;
    if (!command.origin?.conversationId || !command.id || !command.workRef ||
        (receipt?.commandId && receipt.commandId !== command.id) || (receipt?.triggerId && receipt.triggerId !== command.triggerId) ||
        row.trace_id !== `work:${row.organization_id}:${command.workRef}`) continue;
    commands.set(row.trace_id, { org: row.organization_id, conversationId: command.origin.conversationId,
      workRef: command.workRef, predecessor: command.predecessorWorkRef, triggerId: command.triggerId,
      applied: receipt?.outcome === 'applied', ticketId: receipt?.outcome === 'applied' ? receipt.ticketId : undefined,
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

function confirmedClosures(store, traceId) {
  const ids = new Set();
  const rows = store.db.prepare(`SELECT id,at,organization_id,event,refs,detail FROM entries
    WHERE ${traceId ? 'trace_id=? AND' : ''} level='error' AND ((event='turn/end' AND role='worker') OR ${targetEnded})`);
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
  for (const row of rows.iterate(...(traceId ? [traceId] : []))) {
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
  if (closures?.ids.has(row?.id)) return { ...row, level: 'warn', title: row.ignored ? alreadyEnded : guardedTitle };
  return row?.ignored ? { ...row, title: alreadyEnded } : row;
}

// Classify only the failing operation. An unrelated successful call (even
// on the same trace) cannot erase a failure or make it an execution span.
export function classifyOperationError(error, subsequent=[]) {
  const refs=error.refs??{},at=Date.parse(error.at);
  const org=error.organizationId??error.org;
  const ticket=refs.ticketId,session=refs.sessionId;
  const attention=row=>row.refs?.waitingHuman===true || row.refs?.status==='waiting_human' ||
    row.record?.attention && !row.record.attention.answeredBy && !row.record.ended;
  let waiting=attention(error),superseded=false;
  if (error.unverified || error.detailCorrupt || refs.detailOmitted || refs.timeBasis==='observed-fallback')
    return 'unresolved';
  for (const row of subsequent) {
    const r=row.refs??{},record=row.record,data=row.data??{};
    if (!org || (row.organizationId??row.org)!==org || row.detailCorrupt || r.detailOmitted ||
        r.timeBasis?.startsWith?.('observed') || row.level==='error' || row.unverified)continue;
    const sameTicket=nonempty(ticket) && r.ticketId===ticket;
    const sameSession=nonempty(session) && session===r.sessionId && refs.historyId===r.historyId &&
      error.role===row.role && (refs.ticketId??null)===(r.ticketId??null) &&
      (refs.assignmentId??null)===(r.assignmentId??null) && (refs.delegationId??null)===(r.delegationId??null);
    const sameTurn=sameSession && count(refs.nativeTurn)!==null && refs.nativeTurn===r.nativeTurn;
    const later=sameSession && count(refs.sessionSeq)!==null && count(r.sessionSeq)!==null
      ? r.sessionSeq>refs.sessionSeq : Date.parse(record?.ended?.at??row.at)>at;
    if(!later || !sameTurn && !sameTicket)continue;
    if(row.event==='core/ticket/snapshot' && sameTicket && (!record?.id || record.id===ticket)){
      waiting=attention(row);
      if(record?.cancellation || record?.error || waiting)continue;
      const completed=timelineOutcome(record?.ended?.outcome??record?.status??r.status)==='completed';
      const last=Array.isArray(record?.assignments) && record.assignments.at(-1);
      if(completed && !last?.report?.error && !['failed','blocked'].includes(last?.report?.state)) {
        if(refs.assignmentId && (last?.id??r.assignmentId)===refs.assignmentId && !refs.fatal &&
            ['tool/result','step/end','step/start'].includes(error.event))return 'recovered';
        superseded=true;
      }
      if(refs.assignmentId && last?.id && last.id!==refs.assignmentId &&
          ['running','completed'].includes(last.state))superseded=true;
      continue;
    }
    if (!sameTurn || row.level!=='info' || nativeFailure(data) || failedStatus(data) ||
        data.interrupted || timelineFatal(data) || refs.fatal)continue;
    if(row.event==='tool/result' && error.event==='tool/result' && row.pairedCall &&
        Date.parse(row.pairedCall.at)>at && row.pairedCall.organization_id===org && row.pairedCall.role===error.role &&
        (nonempty(refs.toolName) && row.pairedCall.toolName===refs.toolName || refs.callId && r.retryOf===refs.callId))
      return 'recovered';
    if(row.event==='assistant/message' && error.event==='assistant/attempt' &&
        row.data?.message?.source?.kind==='model' && !['error','interrupted','aborted'].includes(r.modelUsage?.outcome) &&
        (refs.modelUsage?.step==null || refs.modelUsage.step===r.modelUsage?.step))return 'recovered';
    if(row.event==='turn/end' && data.reason?.kind==='stop' && !['tool/result','step/end','step/start'].includes(error.event))
      superseded=true;
  }
  return waiting?'awaiting_human':superseded?'superseded':'unresolved';
}

function errorReader(store) {
  const db=store.db;
  const fields='SELECT id,organization_id,role,at,event,level,refs,detail FROM entries';
  const byId=db.prepare(fields+' WHERE id=?');
  const ticket=db.prepare(fields+` WHERE organization_id=? AND json_extract(refs,'$.ticketId')=?
    AND event='core/ticket/snapshot' ORDER BY at,id`);
  const turn=db.prepare(fields+` WHERE event IN (${outcomeEvents}) AND organization_id=?
    AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?
    AND json_extract(refs,'$.historyId') IS ? AND event IN ('turn/end','assistant/message','tool/result')`);
  const read=row=>{
    const detail=parseDetail(row.detail),data=detail.sessionEvent?.data;
    const refs=JSON.parse(row.refs);
    const proof=store.attribution(row.organization_id,row.role,refs);
    return {id:row.id,event:row.event,at:row.at,organizationId:row.organization_id,role:row.role,level:row.level,
      refs:attributedRefs(refs,proof?.attribution),data,record:detail.record,detailCorrupt:!!(detail.corrupt||detail.omitted),
      native:detail.sessionEvent};
  };
  return id=>{
    const error=read(byId.get(id)),refs=error.refs;
    const rows=[];
    if(nonempty(refs.ticketId))
      for(const row of ticket.iterate(error.organizationId,refs.ticketId))rows.push(read(row));
    if(nonempty(refs.sessionId) && count(refs.nativeTurn)!==null)
      for(const row of turn.iterate(error.organizationId,refs.sessionId,refs.nativeTurn,refs.historyId??null)){
        if(row.level!=='info' || row.event==='tool/result' && error.event!=='tool/result')continue;
        const next=read(row);
        if(row.event==='tool/result'){
          const evidence={event:row.event,refs:next.refs,tool:next.refs.toolName,level:row.level};
          timelineEvidence(evidence,null,{sessionEvent:next.native});
          if(evidence.unverified || evidence.error || evidence.blocked || evidence.badResult)continue;
          next.pairedCall=store.pairedCall(next.refs,next.native,next.id);
        }
        rows.push(next);
      }
    return classifyOperationError(error,rows);
  };
}

const tokenFields=['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','totalTokens','reasoningTokens'];
const optionalCounters = ['cacheReadTokens','cacheWriteTokens','reasoningTokens'];
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
// The archive's sanitizer serializes explicit undefined as null. Only
// optional counters can use either representation for an unreported value.
const rawCounter=(usage,key)=>usage?.[key]===null && optionalCounters.includes(key)?undefined:usage?.[key];

// DSH TokenUsage is already disjoint: input excludes cache reads and writes. Reasoning
// is diagnostic and is never added a second time to the model's output.
function usageCounters(usage,gaps) {
  if(usage===undefined){gaps.push('usage-missing');return null;}
  const fields=Object.fromEntries(tokenFields.map(key=>[key,count(usage?.[key])]));
  if(tokenFields.some(key=>rawCounter(usage,key)!==undefined&&fields[key]===null))gaps.push('invalid-counter');
  const {inputTokens:input,outputTokens:output,cacheReadTokens:read,cacheWriteTokens:write,totalTokens:total}=fields;
  if(input===null||output===null)gaps.push('incomplete-usage');
  else {
    const known=input+output+(read??0)+(write??0);
    if(!Number.isSafeInteger(known)||total!==null&&(known>total||read!==null&&write!==null&&known!==total))
      gaps.push('inconsistent-total');
    if((read===null||write===null)&&total!==known)gaps.push('cache-unreported');
    if((total??known)===1)gaps.push('single-token');
  }
  return fields;
}

const identifierHash=value=>typeof value==='string'&&value.trim()?digest(value):null;
const routeName=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9._:+-]*(?:\/[a-z0-9][a-z0-9._:+-]*)?$/i.test(value)&&
  value.length<=160&&redactText(value)===value?value:null;

// Project just the final native accounting record. The stream is never copied to refs.
export function projectModelUsage(event,lookupRoute) {
  const {type}=event,data=event.data??{};
  const base={version:1,turn:count(data.turn),step:count(data.step)};
  if(type==='llm/retry'||type==='llm/retry-started')return {...base,kind:'retry-marker',
    retry:count(data.retry),retryIdHash:identifierHash(data.retryId),provider:routeName(data.provider)};
  const summary=type==='compaction/summary';
  if(type==='compaction/start'||type==='compaction/end')return {...base,kind:'compaction-marker',
    compactionIdHash:identifierHash(data.compactionId),gaps:data.error===undefined?[]:['compaction-failed']};
  if(!summary&&type!=='assistant/message'&&type!=='assistant/attempt')return;
  const gaps=[];
  const stream=!summary&&Array.isArray(data.stream)?data.stream:[];
  const terminal=stream.at(-1);
  const finish=terminal?.type==='chunk'&&terminal.chunk?.type==='finish'?terminal.chunk:undefined;
  const finalChunk=stream.findLast(record=>record?.type==='chunk'&&record.chunk?.type==='usage')?.chunk.usage;
  const source=type==='assistant/message'?data.message?.source:undefined;
  const route=summary?data:source?.kind==='model'?source:lookupRoute();
  const provider=routeName(route?.provider),model=routeName(route?.model);
  if(!provider||!model)gaps.push('route-unreported');
  if(summary&&data.llmStreamCall!==true)gaps.push('unverified-compaction-call');
  if(data.interrupted===true||!summary&&!finish&&(type==='assistant/attempt'||data.usage===undefined&&finalChunk!==undefined))
    gaps.push('unsettled-stream');
  if(!summary&&data.usage!==undefined&&finalChunk!==undefined&&
     tokenFields.some(key=>rawCounter(data.usage,key)!==rawCounter(finalChunk,key)))gaps.push('conflicting-usage');
  const usage=usageCounters(type==='assistant/attempt'||data.usage===undefined?finalChunk:data.usage,gaps);
  const first=stream[0],firstChunkTime=count(first?.type==='chunk'?first.time:first?.time0);
  const finishTime=finish?count(terminal.time):null;
  if(firstChunkTime!==null&&firstChunkTime>(finishTime??event.time)||finishTime!==null&&finishTime>event.time)
    gaps.push('clock-inconsistent');
  // A response model in the message must not hide the finish chunk's ID.
  const messageResponse=source?.replayState?.response, finishResponse=finish?.replayState?.response;
  const messageId=identifierHash(messageResponse?.responseId), finishId=identifierHash(finishResponse?.responseId);
  const conflict=messageId && finishId && messageId!==finishId;
  if (conflict) gaps.push('conflicting-response-id');
  const reason=finish?.reason?.kind;
  const outcome=data.interrupted===true?'interrupted':
    ['stop','max-tokens','tool-calls','error','aborted'].includes(reason)?reason:null;
  return {...base,kind:'request',provider,model,usage,gaps,firstChunkTime,finishTime,outcome,
    ...(summary?{compactionIdHash:identifierHash(data.compactionId)}:{}),
    responseIdHash:conflict?null:messageId??finishId,
    responseModel:routeName(messageResponse?.responseModel)??routeName(finishResponse?.responseModel)};
}

const recordObject = value=>!!value && typeof value==='object' && !Array.isArray(value);
const isDigest = value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const safePosition = value=>value===null || count(value)!==null;

// Bind the omission envelope to the native settlement while the raw event
// is still available. Fixed field order makes this independent of JSON key
// order and late work attribution. No message or stream goes into the proof.
function usageDigest(sha256,type,receipt) {
  return digest(JSON.stringify(['usage-v1',sha256,type,receipt.version,receipt.kind,receipt.turn,receipt.step,
    receipt.provider,receipt.model,receipt.responseModel,receipt.responseIdHash,receipt.compactionIdHash,
    receipt.firstChunkTime,receipt.finishTime,receipt.outcome,receipt.gaps,
    receipt.usage===null?null:tokenFields.map(field=>receipt.usage?.[field]??null)]));
}

function omittedDetail(record,detail,originalBytes) {
  const sha256=digest(detail);
  const envelope={omitted:true,reason:'明细超过日志单条 4 MiB 上限，未保存正文。',originalBytes,sha256};
  if (requests.has(record.event)) {
    const event=record.detail?.sessionEvent;
    const receipt=event?.type===record.event && event.seq===record.refs?.sessionSeq &&
      projectModelUsage(event,()=>record.refs?.modelUsage);
    envelope.usageDigest=receipt?usageDigest(sha256,record.event,receipt):null;
  }
  return JSON.stringify(envelope);
}

// Never spread a stored object into a measured identity or bind arbitrary
// values from it to SQLite. A damaged projection affects just its own row.
function checkedReceipt(row,refs,nativeFingerprint) {
  const stored = refs.modelUsage, detail = parseDetail(row.detail);
  row.corrupt = detail===corruptDetail;
  if (stored===undefined) return;
  const kind = requests.has(row.event) ? 'request' : row.event.startsWith('compaction/') ? 'compaction-marker' : 'retry-marker';
  const receipt = {version:1,kind,turn:count(stored?.turn),step:count(stored?.step)};
  const invalid = () => ({...receipt,usage:null,gaps:['invalid-receipt']});
  if (!recordObject(stored) || stored.kind!==kind || stored.version!==1 ||
      !safePosition(stored.turn) || !safePosition(stored.step)) return invalid();
  if (kind==='retry-marker') return {...receipt,retry:count(stored.retry),
    retryIdHash:isDigest(stored.retryIdHash)?stored.retryIdHash:null,provider:routeName(stored.provider)};
  if (!Array.isArray(stored.gaps) || !stored.gaps.every(gap=>typeof gap==='string' && /^[a-z-]{1,64}$/.test(gap))) return invalid();
  const gaps = receipt.gaps = [...stored.gaps];
  if (row.event.startsWith('compaction/')) {
    if (stored.compactionIdHash!==null && !isDigest(stored.compactionIdHash)) return invalid();
    receipt.compactionIdHash=stored.compactionIdHash;
  } else if (stored.compactionIdHash!==undefined) return invalid();
  if (kind==='request') {
    for (const name of ['provider','model','responseModel']) {
      if (stored[name]!=null && !routeName(stored[name])) return invalid();
      receipt[name]=stored[name]??null;
    }
    if (!receipt.provider || !receipt.model) {
      if (!gaps.includes('route-unreported')) gaps.push('route-unreported');
    }
    if (stored.responseIdHash!=null && !isDigest(stored.responseIdHash) ||
        !safePosition(stored.firstChunkTime??null) || !safePosition(stored.finishTime??null) ||
        stored.outcome!=null && !['stop','max-tokens','tool-calls','error','aborted','interrupted'].includes(stored.outcome))
      return invalid();
    receipt.responseIdHash=stored.responseIdHash??null;
    receipt.firstChunkTime=stored.firstChunkTime??null;
    receipt.finishTime=stored.finishTime??null;
    receipt.outcome=stored.outcome??null;
    if (stored.usage!==null && (!recordObject(stored.usage) ||
        tokenFields.some(field=>stored.usage[field]!==undefined && !safePosition(stored.usage[field])))) return invalid();
    const reported = stored.usage && Object.fromEntries(tokenFields.filter(field=>stored.usage[field]!=null)
      .map(field=>[field,stored.usage[field]]));
    const counterGaps=[];
    receipt.usage=usageCounters(reported??undefined,counterGaps);
    for (const gap of counterGaps) if (!gaps.includes(gap)) gaps.push(gap);
    if (receipt.usage?.totalTokens==null && !gaps.length) gaps.push('usage-missing');
  }
  if (row.corrupt) return receipt;
  // Only the archive's explicit size-limit envelope can stand in for a
  // readable settlement. An unreadable frame or an arbitrary {} cannot.
  if (detail.omitted===true && refs.detailOmitted===true && count(detail.originalBytes)>MAX_DETAIL_BYTES &&
      isDigest(detail.sha256) && !detail.sessionEvent && kind==='request') {
    // The legacy body hash alone cannot verify counters in mutable refs.
    if (!isDigest(detail.usageDigest) ||
        detail.usageDigest!==usageDigest(detail.sha256,row.event,stored)) return invalid();
    return receipt;
  }
  const event=detail.sessionEvent;
  if (event?.type!==row.event || event.seq!==refs.sessionSeq || !recordObject(event.data)) return invalid();
  if (kind==='compaction-marker' && (restored(event) ||
      nativeFingerprint!==undefined && eventFingerprint(event)!==nativeFingerprint)) return invalid();
  // Redaction serializes explicit undefined as null. If the top-level
  // usage was absent, recheck the actual final stream counters.
  if (event.data.usage===null && (stored.usage!==null || gaps.includes('usage-missing'))) delete event.data.usage;
  const original=projectModelUsage(event,()=>receipt);
  if (original.turn!==receipt.turn || original.step!==receipt.step ||
      original.compactionIdHash!==receipt.compactionIdHash) return invalid();
  if (kind==='request') {
    // Version-one archives can lack the finish ID when a message supplied
    // just responseModel. Recover the ID only from the original settlement.
    if (original.gaps.includes('conflicting-response-id')) {
      receipt.responseIdHash=null;
    } else if (original.responseIdHash && !receipt.responseIdHash) {
      receipt.responseIdHash=original.responseIdHash;
    } else if (original.responseIdHash!==receipt.responseIdHash) {
      return invalid();
    }
    if (original.provider!==receipt.provider || original.model!==receipt.model ||
        tokenFields.some(field=>(original.usage?.[field]??null)!==(receipt.usage?.[field]??null))) return invalid();
  }
  for (const gap of original.gaps) if (!gaps.includes(gap)) gaps.push(gap);
  return receipt;
}

function historyReader(db) {
  const roots=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('history_roots','history_segments') ORDER BY name LIMIT 1").get();
  const active=roots && db.prepare(`WITH lineage(base) AS (
    SELECT IFNULL((SELECT base FROM ${roots.name} WHERE history=?),?))
    SELECT IFNULL((SELECT history FROM history_segments WHERE base=lineage.base AND first<=?
      ORDER BY first DESC LIMIT 1),lineage.base) AS history FROM lineage`);
  return {roots,owner:(history,seq)=>active?.get(history,history,seq)?.history??history};
}

// The archive remains immutable. Recompute only the derived input ranges,
// then invalidate their affected request identities in the same transaction.
const replaySources="'user/message','turn/start','instance/router/request/snapshot','instance/native-delivery/snapshot','gateway/command/snapshot',"+
  "'gateway/deliveries/snapshot','core/ticket/snapshot','core/trigger/snapshot','instance/process-delegation/out/snapshot','instance/process-delegation/in/snapshot'";
function initializeAttribution(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS attribution_ranges(
    org TEXT,role TEXT,session TEXT,history TEXT,turn INTEGER,first_seq INTEGER,last_seq INTEGER,
    trace TEXT,envelope TEXT NOT NULL,PRIMARY KEY(org,role,session,history,turn,first_seq)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS attribution_trace ON attribution_ranges(trace);
    CREATE INDEX IF NOT EXISTS attribution_ticket ON attribution_ranges(org,json_extract(envelope,'$.attribution.ticketId'));
    CREATE INDEX IF NOT EXISTS entries_attribution_evidence ON entries(event,id) WHERE event IN (${replaySources});
    CREATE INDEX IF NOT EXISTS entries_attributed_starts ON entries(json_extract(refs,'$.sessionId'),
      json_extract(refs,'$.historyId'),json_extract(refs,'$.nativeTurn'),json_extract(refs,'$.sessionSeq'))
      WHERE event='turn/start' AND json_type(refs,'$.attribution')='object';
    INSERT OR IGNORE INTO metadata VALUES ('attribution-dirty','1');
    -- Revisit previously clean archives once, even if no new events arrive.
    UPDATE metadata SET value='1' WHERE key='attribution-dirty'
      AND NOT EXISTS (SELECT 1 FROM metadata WHERE key='delegation-attribution-v3');
    INSERT OR IGNORE INTO metadata VALUES ('delegation-attribution-v3','1');
    ${['history_roots','history_segments'].flatMap(table=>['INSERT','DELETE','UPDATE'].map(action=>
      `CREATE TRIGGER IF NOT EXISTS attribution_${table}_${action} AFTER ${action} ON ${table}
        BEGIN UPDATE metadata SET value='1' WHERE key='attribution-dirty' AND value='0'; END;`)).join('\n')}
    ${['INSERT','DELETE','UPDATE'].map(action=>{
      const refs=action==='UPDATE'?['OLD','NEW']:[action==='DELETE'?'OLD':'NEW'];
      return `CREATE TRIGGER IF NOT EXISTS attribution_${action} AFTER ${action} ON entries
        WHEN ${refs.map(r=>`(${r}.event IN (${replaySources}) AND
          (${r}.role IN ('router','jarvis') OR ${r}.event LIKE '%/snapshot'))`).join(' OR ')}
        BEGIN UPDATE metadata SET value='1' WHERE key='attribution-dirty' AND value='0'; END;`;
    }).join('\n')}`);
}

function attributionReader(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='attribution_ranges'").get()) return ()=>null;
  const read=db.prepare(`SELECT trace,envelope FROM attribution_ranges WHERE org=? AND role=? AND session=? AND history=?
    AND turn=? AND first_seq<=? AND last_seq>=? ORDER BY first_seq DESC LIMIT 1`);
  return (org,role,refs)=>{
    if (!['router','jarvis'].includes(role) || !nonempty(refs.sessionId) || !nonempty(refs.historyId) ||
        count(refs.nativeTurn)===null || count(refs.sessionSeq)===null) return;
    const row=read.get(org,role,refs.sessionId,refs.historyId,refs.nativeTurn,refs.sessionSeq,refs.sessionSeq);
    return row && {...JSON.parse(row.envelope),trace:row.trace};
  };
}

function replayRows(db,trace,ticket) {
  const scope=ticket ? "a.org=? AND json_extract(a.envelope,'$.attribution.ticketId')=?" : 'a.trace=?';
  return db.prepare(`SELECT e.id,a.envelope FROM attribution_ranges a
    CROSS JOIN entries e INDEXED BY entries_history_coverage
    WHERE ${scope} AND e.organization_id=a.org AND json_extract(e.refs,'$.sessionId')=a.session
      AND json_extract(e.refs,'$.historyId')=a.history AND json_extract(e.refs,'$.sessionSeq') BETWEEN a.first_seq AND a.last_seq
      AND json_extract(e.refs,'$.nativeTurn')=a.turn AND e.role=a.role AND e.trace_id<>?
      ${ticket?"AND json_extract(e.refs,'$.ticketId') IS NOT ?":''}`)
    .iterate(...(ticket?[ticket[1],ticket[2],trace,ticket[2]]:[trace,trace]));
}

// A raw trace is still part of the historical record. Exclude stale
// memberships from scoped queries without deleting or rewriting it.
function eligibleAttribution(alias, ticket, includeShared=false) {
  const field=name=>`json_extract(${alias}.refs,'$.${name}')`;
  const target=ticket ? "json_extract(a.envelope,'$.attribution.ticketId')" : 'a.trace';
  return `(${alias}.role NOT IN ('router','jarvis') OR NOT EXISTS (
    SELECT 1 FROM attribution_ranges a WHERE a.org=${alias}.organization_id AND a.role=${alias}.role
      AND a.session=${field('sessionId')} AND a.history=${field('historyId')} AND a.turn=${field('nativeTurn')}
      AND ${field('sessionSeq')} BETWEEN a.first_seq AND a.last_seq
      AND ${target} IS NOT ? ${includeShared?"AND NOT EXISTS(SELECT 1 FROM json_each(a.envelope,'$.traces') WHERE value=?)":''}))`;
}

// Scope can disprove a link, never establish one. This also covers older
// candidates that identify their work only through an authenticated trigger.
function matchesRouterScope(session,org,trace,delegationId) {
  if (!session.startsWith('router/')) return true;
  const scope=/^router\/([^/]+)\/([^/]+)\/e[1-9]\d*$/.exec(session);
  if (!scope) return false;
  try {
    const work=decodeURIComponent(scope[2]);
    return decodeURIComponent(scope[1])===org && (work===trace.split(':').slice(2).join(':') || work===delegationId);
  } catch { return false; }
}

// snapshot_entries points to the latest observation only. Keep each epoch's
// own request identity, accepting missing fields from older formats but never
// allowing a newer snapshot to reverse a conflict.
function scopedRequest(org,refs,record,indexed,prior) {
  const owner=operationAttribution(record.attribution,org,'router',refs);
  const prefix='snapshot:instance:'+org+':router/request:';
  const requestKey=record.requestKey??indexed?.slice(prefix.length),{attempt,routerRequestSeq}=record;
  if (!owner || prior===null || !Number.isSafeInteger(routerRequestSeq) || routerRequestSeq<1 ||
      indexed!==undefined && indexed!==prefix+requestKey ||
      requestKey!==undefined && (typeof requestKey!=='string' || !/^router:request:[a-f0-9]{32}$/.test(requestKey)) ||
      attempt!==undefined && attempt!==1 && attempt!==2) return null;
  if (prior && (['workRef','ticketId','assignmentId'].some(k=>owner[k]!==prior[k]) ||
      prior.routerRequestSeq!==routerRequestSeq || prior.requestKey && requestKey && prior.requestKey!==requestKey ||
      prior.attempt && attempt && prior.attempt!==attempt)) return null;
  return {...owner,routerRequestSeq,requestKey:requestKey??prior?.requestKey,attempt:attempt??prior?.attempt};
}

function cardTicket(card,form) {
  let id;
  if (card?.ticket_ended!==undefined) {
    if (form!=='notice' || card.kind!==undefined) return null;
    id=typeof card.ticket_ended==='string' ? card.ticket_ended : card.ticket_ended?.ticket_id;
  } else if (['worker_report','worker_attention','worker_help','department_ready'].includes(card?.kind)) {
    if (form!=='relay') return null;
    id=card.ticket?.ticket_id??card.ticket_id;
  } else return;
  return nonempty(id) && (card.ticket_id===undefined || card.ticket_id===id) ? id : null;
}

// Validate immutable producer identities before extracting structured cards.
// Timestamps alone, prose, tool arguments and "most recent ticket" are never
// sufficient evidence. A second consumption in another history is ambiguous.
function historicalInputs(db) {
  const readRecord=reviewRecordReader(db);
  const tickets=new Map(),delegations=new Map(),triggers=new Map();
  const deliveries=new Map(),native=new Map(),daily=new Map(),scoped=new Map();
  const put=(map,k,v)=>{
    if (!map.has(k)) map.set(k,v);
    else if (JSON.stringify(map.get(k))!==JSON.stringify(v)) map.set(k,null);
  };
  const traceKey=(org,id)=>keyOf(org,id);
  const lookup=(map,org,id)=>nonempty(id) && map.get(traceKey(org,id));
  const snapshotKey=db.prepare('SELECT key FROM snapshot_entries WHERE entry_id=?');
  const snapshots=db.prepare(`SELECT id,organization_id AS org,trace_id AS trace,event,refs,detail FROM entries
    WHERE event IN (${replaySources}) AND event IN ('core/ticket/snapshot','gateway/command/snapshot','gateway/deliveries/snapshot',
      'instance/native-delivery/snapshot','instance/router/request/snapshot')
    ORDER BY id`);
  for (const {id,org,trace,event,refs,detail} of snapshots.iterate()) {
    const r=JSON.parse(refs), record=parseDetail(detail).record;
    if (!record) continue;
    if (event==='instance/router/request/snapshot') {
      if(record.sessionId===r.sessionId && record.nativeRequestId===r.nativeRequestId && nonempty(r.nativeRequestId)) {
        const request=keyOf(org,record.sessionId,record.nativeRequestId);
        scoped.set(request,scopedRequest(org,r,record,snapshotKey.get(id)?.key,scoped.get(request)));
      }
    } else if (event==='instance/native-delivery/snapshot') {
      if (!verifiedDelivery(record) || record.id!==r.deliveryId || record.input.sessionId!==r.sessionId) continue;
      const {sessionId,requestId,text,mode,attribution}=record.input;
      if (typeof text==='string') put(native,keyOf(org,sessionId,requestId),{body:digest(text),mode,attribution});
    } else if (event==='gateway/deliveries/snapshot') {
      if (!['admitted','projected'].includes(record.state) || !Array.isArray(record.events) || !record.events.length ||
          !record.deliveryId || record.deliveryId!==r.deliveryId || !record.sessionId ||
          record.events.some(e=>!e?.workRef || e.conversationId!==record.conversationId)) continue;
      let text;
      try { text=notificationText(record); } catch { continue; }
      put(deliveries,keyOf(org,record.sessionId,record.deliveryId),{
        body:digest(text),conversationId:record.conversationId,generation:record.generation,
        works:[...new Set(record.events.map(e=>e.workRef))]});
    } else if (event==='core/ticket/snapshot' && nonempty(record.id) && record.id===r.ticketId && /^work:[^:]+:.+/.test(trace)) {
      const k=traceKey(org,record.id),old=tickets.get(k);
      const basis=record.mandate?.basis;
      const delegationId=basis?.via==='delegation' && nonempty(basis.delegation?.delegationId)
        ? basis.delegation.delegationId : undefined;
      if (delegationId) put(delegations,traceKey(org,delegationId),{trace,ticketId:record.id});
      if (old===null || old && (old.trace!==trace || old.delegationId!==delegationId)) {tickets.set(k,null);continue;}
      const assignments=old?.assignments??new Set();
      if (Array.isArray(record.assignments)) for (const a of record.assignments) if (a?.id) assignments.add(a.id);
      tickets.set(k,{trace,ticketId:record.id,assignments,delegationId,entryId:id,reviewKeys:r.reviewKeys});
      if (record.origin?.triggerId) put(triggers,traceKey(org,record.origin.triggerId),{trace,ticketId:record.id});
    } else if (event==='gateway/command/snapshot' && record.id===r.commandId && record.workRef &&
        trace==='work:'+org+':'+record.workRef && record.consumption?.outcome==='applied' &&
        (!record.consumption.commandId || record.consumption.commandId===record.id) &&
        (!record.consumption.triggerId || record.consumption.triggerId===record.triggerId)) {
      const value={trace,ticketId:record.consumption.ticketId};
      if(record.triggerId)put(triggers,traceKey(org,record.triggerId),value);
      const {conversationId,userMessageId}=record.origin??{};
      if (conversationId && userMessageId) {
        const k=keyOf(org,conversationId,userMessageId);
        if(!daily.has(k))daily.set(k,[]);
        daily.get(k).push({...value,at:Date.parse(record.receivedAt)});
      }
    }
  }
  // The first native retry address omits the prior sequence. For an old
  // unindexed row, corroborate its complete request key with the successor.
  const scopeKey=(a,key)=>keyOf(a.instanceId,a.workRef,a.ticketId,a.assignmentId,key);
  const latest=new Map();
  for (const row of scoped.values()) if (row?.requestKey) {
    const scope=scopeKey(row,row.requestKey);
    latest.set(scope,Math.max(latest.get(scope)??0,row.routerRequestSeq));
  }
  const hasSuccessor=(request,key)=>latest.get(scopeKey(request,key))>request.routerRequestSeq;
  // The child routes by delegation ID, while the verified ticket points at
  // its ancestor's work. Resolve both forms through the same ticket checks.
  const fromEnvelopes=(org,claims,trigger)=>{
    if (trigger===null) return;
    const works=new Set();
    let ticketId=trigger?.ticketId,assignmentId;
    for (const claim of claims) {
      if (!claim) return;
      const alias=lookup(delegations,org,claim.workRef);
      if (alias===null) return;
      for (const id of [claim.ticketId,alias?.ticketId]) {
        if (id && ticketId && ticketId!==id) return;
        ticketId??=id;
      }
      if (claim.assignmentId && assignmentId && assignmentId!==claim.assignmentId) return;
      assignmentId??=claim.assignmentId;
      if (claim.workRef) works.add(claim.workRef);
    }
    const ticket=lookup(tickets,org,ticketId);
    if (ticket===null || ticket && trigger && (ticket.trace!==trigger.trace ||
        trigger.request && ticket.delegationId!==trigger.request.delegationId)) return;
    if (!ticket && trigger) {
      const work=trigger.trace.split(':').slice(2).join(':');
      for (const ref of works) if (ref!==work && ref!==trigger.request?.delegationId) return;
      return {...trigger,ticketId,assignmentId};
    }
    if (!ticket) return works.size===1 ? {trace:'work:'+org+':'+[...works][0],ticketId,assignmentId} : undefined;
    const workRef=ticket.trace.split(':').slice(2).join(':');
    for (const work of works) if (work!==ticket.delegationId && work!==workRef) return;
    if (assignmentId && !ticket.assignments.has(assignmentId)) return;
    return {...ticket,assignmentId};
  };
  // A rebuild must not rely on a previous replay's derived evidence.
  const delegated=delegatedCandidateReader(db),review=routerReviewReader(db,true,null);
  const triggerLink=(org,id)=>{
    if (!nonempty(id)) return null;
    const hit=lookup(triggers,org,id);
    return hit===undefined ? delegated(org,id) : hit;
  };
  const receipts=new Map(),turns=new Map(),parallelLayouts=new Map(),owner=historyReader(db).owner;
  const inputs=db.prepare(`SELECT id,organization_id AS org,role,event,at,refs,detail FROM entries
    WHERE event IN (${replaySources}) AND role IN ('router','jarvis') AND event IN ('turn/start','user/message') ORDER BY id`);
  for(const row of inputs.iterate()){
    const {org,role,at}=row,r=JSON.parse(row.refs);
    const {sessionId:session,historyId:history,nativeTurn:turn,sessionSeq:seq}=r;
    if(!nonempty(session)||!nonempty(history)||count(turn)===null||count(seq)===null||owner(history,seq)!==history)continue;
    const key=keyOf(org,role,session,history,turn);
    if(!turns.has(key))turns.set(key,[]);
    const event=parseDetail(row.detail).sessionEvent, data=event?.data;
    if (!data || event.type!==row.event || event.seq!==seq || event.time!==Date.parse(at) ||
        data.turn!=null && data.turn!==turn || r.timeBasis==='observed-fallback') continue;
    const source=data.source??{},entry={seq,at:event.time,links:[],start:row.event==='turn/start'};
    // Daily requests can arrive before their persisted user-turn row. Only
    // the matched request record can supply identity for a human message.
    const dailyRequest=source.kind==='user' && role==='jarvis' && r.userMessageId && source.rpcId && source.rpcId===r.requestId;
    const explicit=eventAttribution(event,org,role,r) ??
      (dailyRequest || entry.start ? operationAttribution(r.attribution,org,role,r) : undefined);
    if(entry.start && !explicit){turns.get(key).push(entry);continue;}
    const add=(value,assignmentId=value?.assignmentId)=>{
      // Older trigger records can predate a later conflict on the same ticket.
      const ticket=lookup(tickets,org,value?.ticketId);
      const delegationId=ticket?.delegationId??value?.request?.delegationId;
      if (!value?.trace || !/^work:[^:]+:.+/.test(value.trace) || ticket===null ||
          ticket && ticket.trace!==value.trace ||
          role==='router' && !matchesRouterScope(session,org,value.trace,delegationId)) {entry.unknown=true;return;}
      entry.links.push({trace:value.trace,ticketId:value.ticketId,assignmentId,delegationId});
    };
    // The relay and notice paths always check the native receipt, even with an explicit owner.
    const routerDelivery=role==='router' && source.kind==='dsh-superagent' && !entry.start;
    if(explicit && !routerDelivery)add(fromEnvelopes(org,[explicit]));
    else if (dailyRequest) {
      const matches=daily.get(keyOf(org,r.conversationId,r.userMessageId))??[];
      for (const match of matches) if (match.at>=event.time) add(match);
      if (!entry.links.length) entry.unknown=true;
    } else if (['dsh-superagent','jarvis-gateway'].includes(source.kind)) {
      const content=data.content;
      if (data.role!=='user' || !Array.isArray(content) || !content.length ||
          content.some(b=>b?.type!=='text'||typeof b.text!=='string')) {entry.unknown=true;}
      else {
        const text=content.map(b=>b.text).join('');
        entry.receipt=keyOf(org,session,data.id);
        receipts.set(entry.receipt,(receipts.get(entry.receipt)??0)+1);
        if (source.kind==='jarvis-gateway' && role==='jarvis') {
          const proof=deliveries.get(keyOf(org,session,source.deliveryId));
          if(source.form!=='relay' || data.id!=='jarvis-gateway:'+source.deliveryId || proof?.body!==digest(text) ||
              proof.conversationId!==r.conversationId || proof.generation!==r.generation)entry.unknown=true;
          else for(const work of proof.works)add({trace:'work:'+org+':'+work});
        } else if (role==='router' && source.kind==='dsh-superagent') {
          const match=/^dsh-superagent:(.+)$/.exec(data.id??'');
          const request=match && keyOf(org,session,match[1]);
          const ack=match && native.get(request);
          const saved=scoped.get(request);
          const claims=[ack?.attribution,event.attribution,data.attribution,source.attribution]
            .filter(value=>value!=null).map(value=>operationAttribution(value,org,role));
          if(saved)claims.push(saved);
          let card;
          try{card=JSON.parse(text);}catch{/* Plain notices do not identify work. */}
          if (!ack || ack.body!==digest(text) || source.form==='relay' && ack.mode!=='steer' ||
              source.form==='notice' && (!ack.mode || typeof ack.mode!=='object') || !['notice','relay'].includes(source.form) ||
              saved===null) entry.unknown=true;
          else if(card?.kind==='result_review') {
            const ticket=lookup(tickets,org,card.ticket_id);
            if (!ticket || !ticket.assignments.has(card.assignment_id) || source.form!=='relay') {
              entry.unknown=true;
              turns.get(key).push(entry);
              continue;
            }
            claims.push({ticketId:card.ticket_id,assignmentId:card.assignment_id});
            const link=fromEnvelopes(org,claims);
            add(link);
            if (saved) {
              const cardKey=link && scopedReviewProof(r,data,card,saved,hasSuccessor);
              const proof=cardKey && reviewProofs(readRecord(ticket.entryId),card).get(cardKey);
              if (!proof || !Array.isArray(ticket.reviewKeys) || !ticket.reviewKeys.includes(proof)) entry.unknown=true;
              else entry.scopedReview={relayId:row.id,ticket:link.ticketId,proof};
            } else {
              const proof=review(org,{...r,sessionSeq:seq+1},turn);
              if (!proof.verified.some(v=>v.ticket===card.ticket_id && v.relayId===row.id)) entry.unknown=true;
            }
            // A quoted heading can permit two internally consistent splits.
            // All admitted copies of one immutable review must agree.
            if (!entry.unknown && Array.isArray(card.parallel_producers)) {
              entry.parallelReview=keyOf(org,card.ticket_id,card.assignment_id,card.review_id);
              put(parallelLayouts,entry.parallelReview,card.parallel_producers.map(p=>p?.summary_range_utf16));
            }
          } else if(['candidate','resume_candidate'].includes(card?.kind)) {
            if (source.form!=='relay' || card.ticket_ended!==undefined ||
                card.batch!==undefined && !Array.isArray(card.batch)) entry.unknown=true;
            for(const c of [card,...(Array.isArray(card.batch)?card.batch:[])]) {
              const hit=triggerLink(org,c?.trigger_id);
              add(claims.length ? fromEnvelopes(org,claims,hit) : hit);
            }
          } else {
            const ticketId=cardTicket(card,source.form);
            if (ticketId===undefined && !claims.length && source.form==='notice') continue;
            if (ticketId===null) entry.unknown=true;
            if (ticketId) claims.push({ticketId,assignmentId:card.assignment_id});
            const trigger=ticketId && card.trigger_id!==undefined
              ? triggerLink(org,card.trigger_id) : undefined;
            add(fromEnvelopes(org,claims,trigger));
          }
        } else entry.unknown=true;
      }
    } else if (source.kind==='user') entry.unknown=true;
    else continue;
    turns.get(key).push(entry);
  }
  const ranges=new Map();
  for (const [key,entries] of turns) {
    const [org,role,session,history,turn]=JSON.parse(key);
    const ordered=entries.sort((a,b)=>a.seq-b.seq),works=new Map();
    // A turn start belongs to the first input only when no earlier request
    // had begun. Never relabel work already done when a steer arrives late.
    let unknown=false,previous;
    for (const input of ordered) {
      if(input.start && !input.links.length && !input.unknown)continue;
      unknown ||= !!input.unknown || !!input.receipt && receipts.get(input.receipt)!==1 ||
        parallelLayouts.get(input.parallelReview)===null;
      for (const link of input.links) {
        const old=works.get(link.trace);
        if (old?.ticketId && link.ticketId && old.ticketId!==link.ticketId)unknown=true;
        works.set(link.trace,link);
      }
      const first=!previous && ordered[0].start && ordered[0].at<=input.at && input.seq===ordered[0].seq+1
        ? ordered[0].seq:input.seq;
      if(previous)previous[6]=first-1;
      const value=works.size===1 && !unknown ? [...works.values()][0] : undefined;
      const workRef=value?.trace.split(':').slice(2).join(':');
      const attribution=value && operationAttribution({instanceId:org,role,workRef,ticketId:value.ticketId,
        assignmentId:value.assignmentId},org,role);
      const envelope=attribution ? {attribution,delegationId:value.delegationId,scopedReview:input.scopedReview} :
        unknown ? {bucket:'unattributed'} : {bucket:'shared',traces:[...works.keys()]};
      previous=[org,role,session,history,turn,first,Number.MAX_SAFE_INTEGER,attribution?value.trace:null,JSON.stringify(envelope)];
      ranges.set(keyOf(...previous.slice(0,6)),previous);
    }
  }
  return ranges;
}

export function rebuildOperationLogsAttribution(target,{ifDirty=false,drain=true}={}) {
  const store=target.store??target,db=store.db;
  if(ifDirty && db.prepare("SELECT value FROM metadata WHERE key='attribution-dirty'").get().value==='0')return;
  db.exec('SAVEPOINT attribution_replay');
  try {
    const ranges=historicalInputs(db),changed=new Set(),prior=new Map();
    for(const row of db.prepare('SELECT * FROM attribution_ranges').iterate()){
      const values=Object.values(row);
      prior.set(keyOf(...values.slice(0,6)),values);
    }
    const drop=db.prepare('DELETE FROM attribution_ranges WHERE org=? AND role=? AND session=? AND history=? AND turn=? AND first_seq=?');
    const add=db.prepare('INSERT INTO attribution_ranges VALUES(?,?,?,?,?,?,?,?,?)');
    for(const key of new Set([...ranges.keys(),...prior.keys()])){
      const before=prior.get(key),after=ranges.get(key);
      if(JSON.stringify(before)===JSON.stringify(after))continue;
      if(before)drop.run(...before.slice(0,6));
      if(after)add.run(...after);
      changed.add(keyOf(...(after??before).slice(0,5)));
    }
    const enqueue=db.prepare(`INSERT OR IGNORE INTO usage_dirty SELECT entry_id FROM usage_facts
      WHERE organization_id=? AND role=? AND session_id=? AND history_id=? AND turn=?`);
    for(const key of changed)enqueue.run(...JSON.parse(key));
    db.exec("UPDATE metadata SET value='0' WHERE key='attribution-dirty' AND value<>'0'");
    if(changed.size) {
      db.exec(usageRevision);
      store.traceCache=store.timelineCache=null;
    }
    if(drain)while(store.usageIndex.batch()) { /* finish a requested offline rebuild */ }
    const result={changedTurns:changed.size,ranges:ranges.size};
    if(drain)result.allocations=store.usageIndex.allocationSummary(parseUsageQuery({}),false,[]).allocations;
    db.exec('RELEASE attribution_replay');
    return result;
  } catch(error) {
    db.exec('ROLLBACK TO attribution_replay; RELEASE attribution_replay');
    throw error;
  }
}

// Evaluate the same snapshot in offline audits and in the materialized
// index, including forward replacements and late review proofs.
function modelUsageReader(db) {
  const replay=attributionReader(db);
  const reviewReader=routerReviewReader(db);
  const usageRows=`SELECT id,source_key,at,organization_id,role,level,event,refs,trace_id,historical,detail FROM entries
    WHERE event IN (${modelEvents})`;

  const byId=db.prepare(usageRows+' AND id=?');
  const hasFacts=!!db.prepare("SELECT 1 FROM pragma_table_info('usage_facts') WHERE name='response_hash'").get();
  const prior=db.prepare(`SELECT id FROM entries WHERE json_extract(refs,'$.modelUsage.responseIdHash')=?
    AND json_extract(refs,'$.modelUsage.provider') IS ? AND id<? AND id>? ORDER BY id LIMIT 1`);
  const recovered=hasFacts && db.prepare(`SELECT entry_id AS id FROM usage_facts
    WHERE response_hash=? AND provider IS ? AND entry_id<? AND entry_id>? ORDER BY entry_id LIMIT 1`);
  const sameRequest=db.prepare(`SELECT id FROM entries WHERE event IN (${modelEvents}) AND organization_id=?
    AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.sessionSeq')=?
    AND json_extract(refs,'$.historyId')=? AND id<? AND id>? ORDER BY id LIMIT 1`);
  // A live event can precede discovery of a new segment. Compare native
  // fingerprints, never redacted content, including across usage pages.
  const {roots,owner}=historyReader(db);
  const matchingEvent=roots && db.prepare(`SELECT e.id FROM entries e
    JOIN session_receipts old ON old.history=json_extract(e.refs,'$.historyId') AND old.seq=json_extract(e.refs,'$.sessionSeq')
    JOIN session_receipts current ON current.history=? AND current.seq=old.seq AND current.fingerprint=old.fingerprint
    LEFT JOIN ${roots.name} a ON a.history=old.history
    LEFT JOIN ${roots.name} b ON b.history=current.history
    WHERE e.organization_id=? AND json_extract(e.refs,'$.sessionId')=? AND json_extract(e.refs,'$.sessionSeq')=?
      AND e.event IN (${modelEvents}) AND (e.id<? OR old.history=?) AND e.id>? AND old.history<>current.history
      AND IFNULL(a.base,old.history)=IFNULL(b.base,current.history)
    ORDER BY e.id LIMIT 1`);
  const native = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_receipts'").get() &&
    db.prepare('SELECT fingerprint FROM session_receipts WHERE history=? AND seq=?');
  const compaction=db.prepare(`SELECT id,event,refs,detail,organization_id,role FROM entries WHERE event IN (${compactionEvents})
    AND json_extract(refs,'$.historyId')=? AND json_extract(refs,'$.modelUsage.compactionIdHash')=?
    ORDER BY json_extract(refs,'$.sessionSeq') LIMIT 4`);
  // Only a previously counted request can suppress a later observation.
  // Apply the same rules on both sides of a page boundary, including
  // corruption, incomplete compactions and prior duplicate decisions.
  const measured=new Map();
  // A read-only audit may precede migration or run while a legacy row is
  // still queued. Examine only earlier unindexed messages whose stored ID
  // was absent. Keep only the recovered hashes and IDs for this audit page.
  const legacyIDs=new Map();
  let legacyRows,checkedThrough=0;
  function earlierResponse(hash,provider,id) {
    if (legacyRows && checkedThrough<id-1) {
      for (const candidate of legacyRows.iterate(checkedThrough,id)) {
        const row=byId.get(candidate.id);
        const receipt=checkedReceipt(row,JSON.parse(row.refs));
        if (!receipt?.responseIdHash) continue;
        const key=receipt.responseIdHash;
        if (!legacyIDs.has(key)) legacyIDs.set(key,[]);
        legacyIDs.get(key).push(row.id);
      }
      checkedThrough=id-1;
    }
    for (const candidate of legacyIDs.get(hash)??[]) {
      if (candidate>=id) break;
      const result=measured.get(candidate)??measure(byId.get(candidate));
      if (result.countable && result.receipt.provider===provider) return {id:candidate};
    }
    return firstCounted(prior,hash,provider,id) || firstCounted(recovered,hash,provider,id);
  }
  function firstCounted(query,...args) {
    if (!query) return;
    let cursor=0;
    for (;;) {
      const candidate=query.get(...args,cursor);
      if (!candidate) return;
      cursor=candidate.id;
      const result=measured.get(cursor) ?? measure(byId.get(cursor));
      if (result?.countable && (query!==recovered && query!==prior ||
          result.receipt.responseIdHash===args[0] && result.receipt.provider===args[1])) return candidate;
    }
  }
  function measure(row) {
    if (!row) return;
    const refs=JSON.parse(row.refs),receipt=checkedReceipt(row,refs);
    const gaps=receipt?[...(receipt.gaps??[])]:['unindexed-receipt'];
    if(row.corrupt)gaps.push('corrupt-detail');
    if(!refs.historyId)gaps.push('unverified-history');
    const indexed=nonempty(refs.historyId) && nonempty(refs.sessionId) && count(refs.sessionSeq)!==null;
    if (receipt?.kind==='request' && !indexed && refs.historyId) gaps.push('invalid-sequence');
    const active=indexed && owner(refs.historyId,refs.sessionSeq);
    const supersededBy=active && active!==refs.historyId ? active : null;
    if (supersededBy) gaps.push('superseded-live-event');
    const comparable=!supersededBy && !gaps.includes('invalid-receipt') && !gaps.includes('conflicting-response-id');
    const reused=comparable && receipt?.responseIdHash && earlierResponse(receipt.responseIdHash,receipt.provider,row.id);
    const duplicate=reused || (comparable && receipt?.kind==='request' && indexed &&
      (firstCounted(sameRequest,row.organization_id,refs.sessionId,refs.sessionSeq,refs.historyId,row.id) ||
       firstCounted(matchingEvent,refs.historyId,row.organization_id,refs.sessionId,refs.sessionSeq,row.id,null)));
    if(duplicate)gaps.push(reused?'response-reused':'event-reused');
    // A manual compaction runs outside any turn. Never assign it to the previous turn.
    if(receipt&&row.event.startsWith('compaction/')){
      const chain=indexed && receipt.compactionIdHash ? compaction.all(refs.historyId,receipt.compactionIdHash) : [];
      const start=chain[0],end=chain.at(-1);
      const boundaries=[start,end].map(boundary=>{
        if (!boundary) return;
        const metadata=JSON.parse(boundary.refs),seq=metadata.sessionSeq;
        if (count(seq)===null || metadata.sessionId!==refs.sessionId || owner(refs.historyId,seq)!==refs.historyId ||
            boundary.organization_id!==row.organization_id || boundary.role!==row.role) return;
        const fingerprint=native ? native.get(refs.historyId,seq)?.fingerprint??null : undefined;
        const projection=checkedReceipt(boundary,metadata,fingerprint);
        if (projection?.compactionIdHash!==receipt.compactionIdHash ||
            boundary.corrupt || projection?.kind!=='compaction-marker' || projection.gaps.length) return;
        return projection;
      });
      if(start?.event!=='compaction/start'||end?.event!=='compaction/end'||chain.length>3||
         chain.length===3&&chain[1].event!=='compaction/summary'||!boundaries[0]||!boundaries[1]||
         boundaries[0].turn!==boundaries[1].turn){
        gaps.push('compaction-incomplete');
        receipt.turn=null;
      }else{
        receipt.turn=boundaries[0].turn;
      }
      if(chain.length===2&&row.event==='compaction/end')gaps.push('compaction-unmeasured');
    }
    const result={refs,receipt,gaps,duplicate,supersededBy,countable:receipt?.kind==='request'&&gaps.length===0};
    measured.set(row.id,result);
    return result;
  }
  function inspect(row) {
    const {refs,receipt,gaps,duplicate,supersededBy,countable}=measure(row);
    // Resolve a forward link only after excluding the superseded row from
    // both response and fingerprint deduplication. Different payloads never link.
    const replacement=supersededBy && receipt?.kind==='request' &&
      firstCounted(matchingEvent,refs.historyId,row.organization_id,refs.sessionId,refs.sessionSeq,0,supersededBy);
    if (replacement) gaps.push('event-reused');
    const attributed=receipt?.turn!=null;
    // A verified delegation chain can be established after the event. Relinking
    // updates trace_id without rewriting the original department's refs.
    const resolved=attributed && replay(row.organization_id,row.role,refs);
    const binding=resolved?.attribution;
    const unresolved=resolved?.bucket==='unattributed';
    const trace=resolved?.bucket ? `turn:${refs.historyId}:${refs.nativeTurn}` : resolved?.trace??row.trace_id;
    const linked=attributed&&/^work:([^:]+):(.+)$/.exec(trace);
    const reviews=attributed&&row.role==='router'?reviewReader(row.organization_id,refs,receipt.turn):{links:[],gaps:[]};
    if (resolved?.bucket==='shared') for (const trace of resolved.traces) {
      const match=/^work:([^:]+):(.+)$/.exec(trace);
      if (match) reviews.links.push(match);
    }
    if (binding?.ticketId) {
      if (refs.ticketId && refs.ticketId!==binding.ticketId)reviews.gaps.push('conflicting-ticket');
      else refs.ticketId=binding.ticketId;
    }
    if (binding && refs.workRef && refs.workRef!==binding.workRef) {
      if (refs.workRef===resolved.delegationId) refs.workRef=binding.workRef;
      else reviews.gaps.push('conflicting-work');
    }
    const related=Array.isArray(refs.relatedWorkRefs) && !resolved ? refs.relatedWorkRefs : [];
    const workRefs=attributed&&!unresolved?[...new Set([refs.workRef,...related,linked?.[2],...reviews.links.map(match=>match[2])].filter(validKey))]:[];
    const owners=new Set([linked?.[1],...reviews.links.map(match=>match[1])].filter(Boolean));
    const triggerIds=attributed?[...new Set([refs.triggerId,...(Array.isArray(refs.relatedTriggerIds)?refs.relatedTriggerIds:[])].filter(validKey))]:[];
    const shared=!unresolved && (workRefs.length>1||owners.size>1||!resolved&&triggerIds.length>1);
    // One billable request may serve several tickets. Never allocate its full usage
    // to a single work item without a unique, complete ownership chain.
    const countableForWork=countable&&resolved?.bucket!=='unattributed'&&!shared&&owners.size===1&&workRefs.length===1&&reviews.gaps.length===0;
    const item={id:row.id,sourceKey:row.source_key,at:row.at,organizationId:row.organization_id,role:row.role,event:row.event,
      historyId:refs.historyId??null,sessionSeq:refs.sessionSeq,workRefs,triggerIds,shared,
      workOrganizationId:owners.size===1?[...owners][0]:null,attributionGaps:reviews.gaps,
      workAttribution:unresolved?'unattributed':reviews.gaps.length?'incomplete':!workRefs.length?'unassigned':shared?'shared':'linked',
      ...receipt,...(row.corrupt?{detailCorrupt:true}:{}),gaps,duplicateOf:replacement?.id??duplicate?.id??null,
      countable,countableForWork};
    return {item,refs,reviews,linked,level:row.level,trace,unattributed:unresolved};
  }
  return {
    get(id) {
      const row=byId.get(id);
      return row && inspect(row);
    },
    page(after,limit) {
      const queued=hasFacts && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='usage_dirty'").get();
      if (!queued || db.prepare('SELECT 1 FROM usage_dirty LIMIT 1').get()) {
        legacyRows=db.prepare(`SELECT id FROM entries WHERE event IN (${modelEvents}) AND event='assistant/message'
          AND id>? AND id<? AND json_extract(refs,'$.modelUsage.responseIdHash') IS NULL
          ${queued?'AND id IN (SELECT entry_id FROM usage_dirty)':''} ORDER BY id`);
      }
      // Keep at most one decoded detail live even for a full audit page.
      const rows=db.prepare(`SELECT id FROM entries WHERE event IN (${modelEvents}) AND id>? ORDER BY id LIMIT ?`).all(after,limit+1);
      const items=rows.slice(0,limit).map(({id})=>inspect(byId.get(id)).item);
      return {items,nextAfter:rows.length>limit?items.at(-1).id:null,
        sourceGaps:db.prepare('SELECT COUNT(*) AS n FROM gaps').get().n};
    },
  };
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
    return modelUsageReader(db).page(after,limit);
  } finally {db.close();}
}

// A membership is one request in one independent view. Only the work
// membership can be shared or lack the proof needed to bill that work.
// Use the same contributions for incremental totals and filtered GROUP BYs.
function contributions(member) {
  const counted = `(${member}.status='counted')`;
  return {
    countedRequests: counted,
    missingRequests: `(${member}.status='missing')`,
    unverifiedRequests: `(${member}.status='unverified')`,
    sharedRequests: 'f.shared',
    duplicateRequests: 'f.duplicates',
    ...Object.fromEntries(tokenFields.map(field=>[field,`CASE WHEN ${counted} THEN f.${field} END`])),
    ...Object.fromEntries(optionalCounters.map(field=>[field+'Known',`(${counted} AND f.${field} IS NOT NULL)`])),
  };
}
const usageCounts = Object.keys(contributions('m')).filter(name=>!tokenFields.includes(name));
// Maintain exact high and low words. Even a long run of individually safe
// receipts can exceed both JS safe integers and SQLite's signed 64-bit SUM.
// The low-word delta always fits in int64, including a negative borrow on
// removal. Removing an offending member restores the exact prior value.
const wordColumns = tokenFields.flatMap(name=>[name+'Lo',name+'Hi']);
const rollupColumns = [...usageCounts,...wordColumns];
const storedCounters = [
  ...usageCounts.map(name=>name+' INTEGER NOT NULL DEFAULT 0'),
  ...wordColumns.map(name=>name+' INTEGER NOT NULL DEFAULT 0'),
  `overflow INTEGER AS (${tokenFields.map(name=>name+'Hi>2097151').join(' OR ')})`,
  ...tokenFields.map(name=>{
    const known = optionalCounters.includes(name) ? name+'Known' : 'countedRequests';
    return `${name} INTEGER AS (CASE WHEN NOT overflow AND ${known}>0 THEN (${name}Hi << 32)+${name}Lo END)`;
  }),
];

// Removal needs the old fact. Delete memberships before the fact, inside
// the same savepoint. Known counts keep an unreported component NULL even
// after its last measured request is pruned.
function aggregateTrigger(add) {
  const member = add ? 'NEW' : 'OLD', sign = add ? '+' : '-', values = contributions(member);
  const updates = usageCounts.map(name=>`usage_groups.${name} ${sign} (${values[name]})`);
  for (const name of tokenFields) {
    const low = `(usage_groups.${name}Lo ${sign} COALESCE(${values[name]},0))`;
    updates.push(`(${low} & 4294967295)`,`usage_groups.${name}Hi + (${low} >> 32)`);
  }
  const latest = add ? 'MAX(COALESCE(latest_id,0),NEW.entry_id)' :
    '(SELECT MAX(entry_id) FROM usage_members WHERE group_id=OLD.group_id)';
  return `CREATE TRIGGER IF NOT EXISTS usage_member_${add?'added':'removed'}
    AFTER ${add?'INSERT':'DELETE'} ON usage_members BEGIN
      UPDATE usage_groups SET (latest_id,${rollupColumns}) = (
        SELECT ${latest},${updates} FROM usage_facts f WHERE f.entry_id=${member}.entry_id)
        WHERE id=${member}.group_id;
      ${add?'':'DELETE FROM usage_groups WHERE id=OLD.group_id AND latest_id IS NULL;'}
    END;`;
}

const usageSources = requestEvents+','+timingEvents;
const usageRevision = "UPDATE metadata SET value=value+1 WHERE key='usage-revision';";
// Compaction markers have no billable fact of their own. Invalidate the
// linked summary before a marker can disappear through a uniqueness conflict.
function summariesForBoundary(condition) {
  return `SELECT s.id FROM entries b CROSS JOIN entries s
    WHERE b.event IN ('compaction/start','compaction/end') AND (${condition})
      AND s.event IN (${compactionEvents}) AND s.event='compaction/summary'
      AND json_extract(s.refs,'$.historyId')=json_extract(b.refs,'$.historyId')
      AND json_extract(s.refs,'$.modelUsage.compactionIdHash')=json_extract(b.refs,'$.modelUsage.compactionIdHash')`;
}

// Queue only identities. Triggers cover both in-process relinks and edits
// committed through another SQLite connection. No trigger needs a JS UDF.
function usageTriggers(action, row) {
  const name = action.toLowerCase()+'_'+row.toLowerCase();
  const ref = key=>`json_extract(${row}.refs,'$.${key}')`;
  const enqueue = sql=>`INSERT OR IGNORE INTO usage_dirty(entry_id) ${sql};`;
  const affected = `SELECT id FROM entries WHERE event IN (${requestEvents}) AND json_extract(refs,'$.historyId')`;
  const review = `${row}.event='user/message' AND ${ref('reviewRelay')} IS NOT NULL`;
  const admission = `${row}.event='instance/native-delivery/snapshot' AND ${ref('reviewAdmission')} IS NOT NULL`;
  return `
    CREATE TRIGGER IF NOT EXISTS usage_source_${name} AFTER ${action} ON entries
      WHEN ${row}.event IN (${usageSources},'compaction/start','compaction/end') BEGIN
        ${action==='INSERT'?usageRevision:''}
        ${enqueue(`VALUES (${row}.id)`)}
      END;
    CREATE TRIGGER IF NOT EXISTS usage_compaction_${name} AFTER ${action} ON entries
      WHEN ${row}.event IN (${compactionEvents}) BEGIN
        ${enqueue(`SELECT id FROM entries WHERE event IN (${compactionEvents}) AND event='compaction/summary'
          AND json_extract(refs,'$.historyId')=${ref('historyId')}
          AND json_extract(refs,'$.modelUsage.compactionIdHash')=${ref('modelUsage.compactionIdHash')}`)}
      END;
    CREATE TRIGGER IF NOT EXISTS usage_review_${name} AFTER ${action} ON entries
      WHEN (${review}) OR (${admission}) OR (${row}.event='core/ticket/snapshot' AND EXISTS(
        SELECT 1 FROM entries WHERE event='instance/native-delivery/snapshot' AND organization_id=${row}.organization_id
          AND json_extract(refs,'$.reviewTicket')=${ref('ticketId')})) BEGIN
        ${action==='INSERT'?usageRevision:''}
        ${enqueue(`SELECT f.entry_id FROM entries r JOIN usage_facts f
          ON f.history_id=json_extract(r.refs,'$.historyId') AND f.turn=json_extract(r.refs,'$.nativeTurn')
          AND f.session_seq>json_extract(r.refs,'$.sessionSeq')
          WHERE r.organization_id=${row}.organization_id AND r.event='user/message'
          AND json_extract(r.refs,'$.reviewRelay') IS NOT NULL AND f.role='router'
          AND (${row}.event='core/ticket/snapshot' OR json_extract(r.refs,'$.reviewRelay')=
            COALESCE(${ref('reviewRelay')},${ref('reviewAdmission')}))`)}
        ${enqueue(`SELECT entry_id FROM usage_facts WHERE ${review} AND role='router'
          AND history_id=${ref('historyId')} AND turn=${ref('nativeTurn')} AND session_seq>${ref('sessionSeq')}`)}
      END;
    CREATE TRIGGER IF NOT EXISTS usage_receipt_${name} AFTER ${action} ON session_receipts BEGIN
      ${enqueue(`${affected}=${row}.history AND json_extract(refs,'$.sessionSeq')=${row}.seq`)}
      ${enqueue(summariesForBoundary(`json_extract(b.refs,'$.historyId')=${row}.history
        AND json_extract(b.refs,'$.sessionSeq')=${row}.seq`))}
      ${enqueue(`SELECT entry_id FROM usage_steps WHERE history_id=${row}.history AND seq=${row}.seq`)}
      ${enqueue(`SELECT sibling.entry_id FROM usage_facts source JOIN usage_facts sibling
        ON sibling.organization_id=source.organization_id AND sibling.session_id=source.session_id
        AND sibling.session_seq=source.session_seq WHERE source.history_id=${row}.history
        AND source.session_seq=${row}.seq`)}
    END;
    CREATE TRIGGER IF NOT EXISTS usage_segment_${name} AFTER ${action} ON history_segments BEGIN
      ${usageRevision}
      ${enqueue(`${affected} IN (SELECT ${row}.base UNION ALL SELECT ${row}.history UNION ALL
        SELECT history FROM history_roots WHERE base=${row}.base) AND json_extract(refs,'$.sessionSeq')>=${row}.first`)}
      -- A retained summary before the cut may have lost its closing marker.
      ${enqueue(`SELECT id FROM entries WHERE event IN (${compactionEvents}) AND event='compaction/summary'
        AND json_extract(refs,'$.historyId') IN (SELECT ${row}.base UNION ALL SELECT ${row}.history UNION ALL
          SELECT history FROM history_roots WHERE base=${row}.base)`)}
    END;
    CREATE TRIGGER IF NOT EXISTS usage_root_${name} AFTER ${action} ON history_roots BEGIN
      ${usageRevision}
      ${enqueue(`${affected}=${row}.history`)}
    END;`;
}

function initializeUsage(db) {
  const tables = ['usage_facts','usage_groups','usage_members','usage_dirty','usage_steps','usage_proofs'];
  const existing = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'usage_%'").all().map(r=>r.name));
  const schema = '5';
  const previous = db.prepare("SELECT value FROM metadata WHERE key='usage-schema'").get()?.value;
  const rebuild = tables.some(name=>!existing.has(name)) || (previous!==schema && previous!=='4');
  db.exec('SAVEPOINT usage_schema');
  try {
    if (rebuild) {
      // Triggers attached to archive tables survive dropping derived tables.
      for (const {name} of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'usage_*'").all()) {
        if (/^usage_(?:source|compaction|review|receipt|segment|root)_(?:insert_new|update_new|update_old|delete_old)$/.test(name)
            || name==='usage_replaced' || name==='usage_replaced_boundary') db.exec('DROP TRIGGER '+name);
      }
      for (const table of tables) db.exec(`DROP TABLE IF EXISTS ${table}`);
      db.prepare("INSERT OR REPLACE INTO metadata VALUES ('usage-schema',?)").run(schema);
    }
    db.exec(`
      INSERT OR IGNORE INTO metadata VALUES ('usage-revision','0');
      CREATE TABLE IF NOT EXISTS usage_dirty(entry_id INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS usage_allocations(
        entry_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('exclusive','shared','unattributed','unverified')),
        work_refs TEXT NOT NULL, ticket_id TEXT, total_tokens INTEGER, status TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS allocation_kind ON usage_allocations(kind,entry_id,total_tokens);
      CREATE TABLE IF NOT EXISTS usage_facts(
        entry_id INTEGER PRIMARY KEY, source_key TEXT NOT NULL, organization_id TEXT NOT NULL, role TEXT NOT NULL, level TEXT NOT NULL,
        trace_id TEXT, session_id TEXT, history_id TEXT, session_seq INTEGER, turn INTEGER, step INTEGER,
        stage TEXT, provider TEXT, model TEXT, ticket_id TEXT, work_organization_id TEXT, work_ref TEXT,
        response_hash TEXT, duplicate_of INTEGER, duplicates INTEGER NOT NULL, shared INTEGER NOT NULL, status TEXT NOT NULL,
        ${tokenFields.map(field=>field+' INTEGER')});
      CREATE TABLE IF NOT EXISTS usage_steps(
        entry_id INTEGER PRIMARY KEY, history_id TEXT NOT NULL, seq INTEGER NOT NULL, turn INTEGER, step INTEGER,
        event TEXT NOT NULL, time_ms INTEGER, source_key TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_proofs(
        entry_id INTEGER NOT NULL, proof_id INTEGER NOT NULL, source_key TEXT NOT NULL, PRIMARY KEY(entry_id,proof_id));
      CREATE INDEX IF NOT EXISTS usage_proof_id ON usage_proofs(proof_id,entry_id);
      CREATE INDEX IF NOT EXISTS usage_proof_source ON usage_proofs(source_key,entry_id);
      CREATE TABLE IF NOT EXISTS usage_groups(
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, latest_id INTEGER,
        ${storedCounters}, UNIQUE(kind,key));
      CREATE TABLE IF NOT EXISTS usage_members(
        group_id INTEGER NOT NULL, entry_id INTEGER NOT NULL, status TEXT NOT NULL,
        PRIMARY KEY(group_id,entry_id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS usage_members_entry ON usage_members(entry_id,group_id);
      CREATE INDEX IF NOT EXISTS usage_shared ON usage_members(entry_id,group_id) WHERE status='shared';
      CREATE INDEX IF NOT EXISTS usage_tokens ON usage_groups(kind,totalTokens DESC,latest_id DESC,key);
      CREATE INDEX IF NOT EXISTS usage_recent ON usage_groups(kind,latest_id DESC,key);
      CREATE INDEX IF NOT EXISTS usage_work_ref ON usage_groups(json_extract(key,'$[1]')) WHERE kind='work';
      CREATE INDEX IF NOT EXISTS usage_step_times ON usage_steps(history_id,turn,step,seq);
      CREATE INDEX IF NOT EXISTS usage_boundary ON usage_steps(history_id,seq);
      CREATE INDEX IF NOT EXISTS usage_step_source ON usage_steps(source_key);
      CREATE INDEX IF NOT EXISTS usage_fact_source ON usage_facts(source_key);
      CREATE INDEX IF NOT EXISTS usage_response ON usage_facts(response_hash,provider,entry_id) WHERE response_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS usage_history ON usage_facts(history_id,turn,step,session_seq);
      CREATE INDEX IF NOT EXISTS usage_identity ON usage_facts(history_id,session_seq);
      CREATE INDEX IF NOT EXISTS usage_session ON usage_facts(session_id,organization_id,history_id);
      CREATE INDEX IF NOT EXISTS usage_sequence ON usage_facts(organization_id,session_id,session_seq);
      CREATE INDEX IF NOT EXISTS usage_ticket ON usage_facts(ticket_id,organization_id) WHERE ticket_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS usage_trace ON usage_facts(trace_id);
      CREATE INDEX IF NOT EXISTS usage_stage ON usage_facts(stage,totalTokens DESC,entry_id DESC);
      CREATE INDEX IF NOT EXISTS usage_role ON usage_facts(role);
      CREATE INDEX IF NOT EXISTS usage_level ON usage_facts(level);
      CREATE INDEX IF NOT EXISTS usage_turn ON usage_facts(turn,step);
      CREATE INDEX IF NOT EXISTS usage_step ON usage_facts(step);
      CREATE INDEX IF NOT EXISTS usage_duplicate ON usage_facts(duplicate_of) WHERE duplicate_of IS NOT NULL;
      CREATE INDEX IF NOT EXISTS entries_usage_sources ON entries(id) WHERE event IN (${usageSources});
      CREATE INDEX IF NOT EXISTS entries_usage_history ON entries(json_extract(refs,'$.historyId'),
        json_extract(refs,'$.sessionSeq')) WHERE event IN (${requestEvents});
      CREATE INDEX IF NOT EXISTS entries_usage_boundary ON entries(json_extract(refs,'$.historyId'),
        json_extract(refs,'$.sessionSeq')) WHERE event IN ('compaction/start','compaction/end');
      CREATE INDEX IF NOT EXISTS entries_review_ticket ON entries(organization_id,json_extract(refs,'$.reviewTicket'))
        WHERE event='instance/native-delivery/snapshot';
      CREATE INDEX IF NOT EXISTS usage_roots ON history_roots(base,history);
      ${aggregateTrigger(true)}
      ${aggregateTrigger(false)}
      ${usageTriggers('INSERT','NEW')}
      ${usageTriggers('UPDATE','NEW')}
      ${usageTriggers('UPDATE','OLD')}
      ${usageTriggers('DELETE','OLD')}
      -- REPLACE can silently delete an old row without firing its DELETE
      -- triggers, including when a tool or status row takes the old identity.
      CREATE TRIGGER IF NOT EXISTS usage_replaced_boundary BEFORE INSERT ON entries BEGIN
        INSERT OR IGNORE INTO usage_dirty ${summariesForBoundary('b.id=NEW.id OR b.source_key=NEW.source_key')};
      END;
      CREATE TRIGGER IF NOT EXISTS usage_replaced AFTER INSERT ON entries
        WHEN EXISTS (SELECT 1 FROM usage_facts WHERE entry_id=NEW.id OR source_key=NEW.source_key)
          OR EXISTS (SELECT 1 FROM usage_steps WHERE entry_id=NEW.id OR source_key=NEW.source_key)
          OR EXISTS (SELECT 1 FROM usage_proofs WHERE proof_id=NEW.id OR source_key=NEW.source_key) BEGIN
        INSERT OR IGNORE INTO usage_dirty SELECT entry_id FROM usage_facts
          WHERE entry_id=NEW.id OR source_key=NEW.source_key;
        INSERT OR IGNORE INTO usage_dirty SELECT entry_id FROM usage_steps
          WHERE entry_id=NEW.id OR source_key=NEW.source_key;
        INSERT OR IGNORE INTO usage_dirty SELECT entry_id FROM usage_proofs
          WHERE proof_id=NEW.id OR source_key=NEW.source_key;
        ${usageRevision}
      END;
    `);
    if (rebuild || !existing.has('usage_allocations')) db.exec(`DELETE FROM usage_allocations;
      INSERT OR IGNORE INTO usage_dirty SELECT entry_id FROM usage_facts;
      ${usageRevision}`);
    if (rebuild) db.exec(`${usageRevision}
      INSERT INTO usage_dirty SELECT id FROM entries INDEXED BY entries_usage_sources WHERE event IN (${usageSources});`);
    else if (previous==='4') {
      // Version four could bill a legacy omission without proof. Recheck
      // just the omitted requests through the normal ordered queue, which
      // also revisits any later responses they previously suppressed.
      db.exec(`INSERT OR IGNORE INTO usage_dirty SELECT id FROM entries INDEXED BY entries_usage_sources
        WHERE event IN (${usageSources}) AND event IN (${requestEvents}) AND json_extract(refs,'$.detailOmitted')=1;
        ${usageRevision}`);
      db.prepare("UPDATE metadata SET value=? WHERE key='usage-schema'").run(schema);
    }
    db.exec('RELEASE usage_schema');
  } catch (error) {
    db.exec('ROLLBACK TO usage_schema; RELEASE usage_schema');
    throw error;
  }
}

const usageBatch = 256;
const keyOf = (...values)=>JSON.stringify(values);
const requests = new Set(['assistant/message','assistant/attempt','compaction/summary']);
const timings = new Set(['step/start','step/end','session/end-seed','turn/end']);
const validKey = value => nonempty(value) && !value.includes('[REDACTED') ? value : null;
const factFields = ['entry_id','source_key','organization_id','role','level','trace_id','session_id','history_id','session_seq',
  'turn','step','stage','provider','model','ticket_id','work_organization_id','work_ref','response_hash',
  'duplicate_of','duplicates','shared','status',...tokenFields];

function requestStatus(item) {
  if (item.duplicateOf !== null) return 'duplicate';
  if (item.countable) return 'counted';
  if (item.usage?.totalTokens == null && !item.gaps.some(gap=>[
    'invalid-counter','invalid-receipt','inconsistent-total','corrupt-detail','conflicting-usage',
    'conflicting-response-id','superseded-live-event',
  ].includes(gap))) return 'missing';
  return 'unverified';
}

const usageStage=(event,role)=>event==='compaction/summary'?'compaction':Object.hasOwn(stageNames,role)?role:null;

function usageProjection({item,refs,reviews,linked,level,trace,unattributed}, duplicates) {
  const {id,organizationId:org,role,historyId,sessionSeq,shared} = item;
  const turn = count(item.turn), step = count(item.step), session = validKey(refs.sessionId);
  const stage = usageStage(item.event,role);
  const status = requestStatus(item);
  // Only explicit owner/ref pairs are billable. Related candidates without an
  // owner can still show shared activity in their own department.
  const works = new Map();
  for (const match of [linked,...reviews.links]) if (validKey(match?.[1]) && validKey(match[2]))
    works.set(keyOf(match[1],match[2]),match[2]);
  if (shared) for (const ref of item.workRefs) if (validKey(ref) && ![...works.values()].includes(ref))
    works.set(keyOf(item.workOrganizationId ?? org,ref),ref);
  if (unattributed) works.clear();
  const exclusive = !shared && works.size===1 && !item.attributionGaps.length;
  const ticketTrace = /^ticket:([^:]+):(.+)$/.exec(trace);
  const tickets = new Set([refs.ticketId,ticketTrace?.[1]===org && ticketTrace[2],
    ...(reviews.verified??[]).map(review=>review.ticket)].filter(validKey));
  const ticket = !unattributed && turn!==null && !shared && !item.attributionGaps.length && tickets.size===1 ? [...tickets][0] : null;
  const fact = {
    entry_id:id,source_key:item.sourceKey,organization_id:org,role,level,trace_id:turn===null && /^(?:ticket|work):/.test(trace)?null:trace,
    session_id:session,history_id:historyId,session_seq:count(sessionSeq),turn,step,stage,
    provider:validKey(item.provider),model:validKey(item.model),ticket_id:ticket,
    work_organization_id:exclusive?item.workOrganizationId:null, work_ref:exclusive?item.workRefs[0]:null,
    response_hash:item.responseIdHash??null,duplicate_of:item.duplicateOf,duplicates,shared:Number(shared),status,
  };
  for (const field of tokenFields) fact[field] = item.countable ? item.usage[field]??null : null;
  // Duplicate observations remain addressable in the raw log. Charge their
  // primary once and report the number of duplicates on that primary.
  const groups = [];
  if (status!=='duplicate') {
    const add = (kind,key,contribution=status)=>groups.push([kind,key,contribution]);
    add('request',historyId && count(sessionSeq)!==null ? keyOf(historyId,sessionSeq) : keyOf(null,id));
    if (session) add('session',keyOf(org,session,historyId));
    if (ticket) add('ticket',keyOf(org,ticket));
    if (stage) add('stage',keyOf(stage));
    if (historyId && turn!==null && step!==null) add('step',keyOf(historyId,turn,step));
    for (const key of works.keys()) add('work',key,shared?'shared':
      item.countableForWork?'counted':status==='missing'?'missing':'unverified');
  }
  // A shared receipt represents one measured call. Its work memberships
  // are references, never N copies of the charge or guessed equal shares.
  const kind=status!=='counted' ? 'unverified' : unattributed || item.attributionGaps.length ? 'unattributed' :
    shared ? 'shared' : exclusive || ticket ? 'exclusive' : 'unattributed';
  const allocation=status==='duplicate' ? null : [id,kind,JSON.stringify([...works.keys()].map(k=>JSON.parse(k))),
    ticket,kind==='unverified'?null:fact.totalTokens,status];
  return {fact,groups,allocation,dependencies:reviews.dependencies};
}

// The end of an interrupted or forked turn may be a synthetic closer with
// the last event's timestamp. Do not time across it or a restore boundary.
function restored(event) {
  return event?.restored || event?.data?.restored || event?.synthetic || event?.data?.synthetic ||
    ['restored','interrupted','forked'].includes(event?.data?.reason?.kind);
}

function usageState(row,kind) {
  if (row.overflow) return 'unverified';
  if (row.countedRequests) {
    if (row.missingRequests || row.unverifiedRequests) return 'partial';
    return row.totalTokens===0 ? 'zero' : 'verified';
  }
  if (kind==='work' && row.sharedRequests) return 'shared_only';
  return row.unverifiedRequests ? 'unverified' : 'missing';
}

function usageFields(row) {
  return Object.fromEntries(tokenFields.map(field=>[field,row.overflow?null:row[field]]));
}

// Narrow the request set *before* grouping. A work filter chooses memberships,
// never a share of a request. Applying minTokens before SUM would lose retries.
function usageSelection(query, values, pending) {
  const where = [];
  if (pending) where.push('NOT EXISTS (SELECT 1 FROM usage_dirty d WHERE d.entry_id=f.entry_id)');
  const add = (condition,...args)=>{where.push(condition);values.push(...args);};
  if (query.allocation) add('f.entry_id IN (SELECT entry_id FROM usage_allocations WHERE kind=?)',query.allocation);
  for (const [name,column] of Object.entries({ organization:'organization_id', role:'role', level:'level',
    sessionId:'session_id', historyId:'history_id', ticketId:'ticket_id', turn:'turn', step:'step', stage:'stage' })) {
    if (query[name]!==null) add(`f.${column}=?`,query[name]);
  }
  const workEntries = (condition,index='')=>`SELECT w.entry_id FROM usage_groups a ${index} CROSS JOIN usage_members w ON w.group_id=a.id
    WHERE a.kind='work' AND ${condition}`;
  if (query.workOrganizationId) {
    // A ticket or turn trace can cover identically named works. Match the
    // owner and reference on the same membership, not the executing org.
    const key = keyOf(query.workOrganizationId,query.workRef);
    add(`f.entry_id IN (${workEntries('a.key=?')})`,key);
    if (query.groupBy==='work') add('g.key=?',key);
  } else if (query.workRef) {
    add(`f.entry_id IN (${workEntries("json_extract(a.key,'$[1]')=?",'INDEXED BY usage_work_ref')})`,query.workRef);
    if (query.groupBy==='work') add("json_extract(g.key,'$[1]')=?",query.workRef);
  }
  if (query.trace) {
    const work = /^work:([^:]+):(.+)$/.exec(query.trace), ticket = /^ticket:([^:]+):(.+)$/.exec(query.trace);
    if (work) {
      const key = keyOf(work[1],work[2]);
      add(`(f.trace_id=? OR f.entry_id IN (${workEntries('a.key=?')}))`,query.trace,key);
      if (query.groupBy==='work') add('g.key=?',key);
    } else if (ticket) {
      add('(f.trace_id=? OR (f.organization_id=? AND f.ticket_id=?))',query.trace,ticket[1],ticket[2]);
    } else add('f.trace_id=?',query.trace);
  }
  if (query.q) {
    const pattern = '%'+query.q.replace(/[!%_]/g,'!$&')+'%';
    // Only matching request candidates ever reach the sanitized detail reader.
    add(`EXISTS (SELECT 1 FROM entries e WHERE e.id=f.entry_id AND
      (e.title LIKE ? ESCAPE '!' OR e.summary LIKE ? ESCAPE '!' OR e.trace_id LIKE ? ESCAPE '!'
       OR log_detail(e.detail) LIKE ? ESCAPE '!'))`,pattern,pattern,pattern,pattern);
  }
  if (!where.length) return '';
  add('g.kind=?',query.groupBy);
  return `matches AS MATERIALIZED (
    SELECT m.entry_id,m.group_id,m.status FROM usage_facts f
    CROSS JOIN usage_members m ON m.entry_id=f.entry_id
    CROSS JOIN usage_groups g ON g.id=m.group_id WHERE ${where.join(' AND ')}
  ),`;
}

// TOTAL never throws int64 overflow. Every term is a nonnegative safe
// integer, so a sum inside the accepted range is exact. Do not convert
// anything outside that range into a JS number or a threshold match.
function safeSum(expr,emptyZero=false) {
  return `CASE WHEN ${emptyZero?'':'COUNT('+expr+')>0 AND '}TOTAL(${expr})<=${Number.MAX_SAFE_INTEGER}
    THEN CAST(TOTAL(${expr}) AS INTEGER) END`;
}

function usageQuery(query, pending) {
  const values = [], matches = usageSelection(query,values,pending);
  const index = query.sort==='tokens_desc' ? 'usage_tokens' : 'usage_recent';
  let eligible;
  if (matches) {
    const fields = contributions('m');
    const overflow = tokenFields.map(name=>`TOTAL(${fields[name]})>${Number.MAX_SAFE_INTEGER}`).join(' OR ');
    // If any component overflowed, the SQL rank must match the null total
    // sent to the client. The cursor and threshold use that same rank.
    const rank = `CASE WHEN NOT (${overflow}) THEN ${safeSum(fields.totalTokens)} END`;
    const metrics = Object.entries(fields).map(([name,expr])=>
      `${name==='totalTokens'?rank:tokenFields.includes(name)?safeSum(expr):'SUM('+expr+')'} AS ${name}`);
    const threshold = query.minTokens===null ? '' : ' HAVING '+rank+'>=?';
    eligible = `MATERIALIZED (SELECT g.id,g.key,MAX(m.entry_id) AS latest_id,${metrics},(${overflow}) AS overflow
      FROM matches m JOIN usage_facts f ON f.entry_id=m.entry_id JOIN usage_groups g ON g.id=m.group_id
      GROUP BY m.group_id${threshold})`;
  } else {
    // Reuse the covering order for both high-consumption and recent pages.
    eligible = `NOT MATERIALIZED (SELECT * FROM usage_groups INDEXED BY ${index}
      WHERE kind=?${query.minTokens===null?'':' AND totalTokens>=?'})`;
    values.push(query.groupBy);
  }
  if (query.minTokens!==null) values.push(query.minTokens);
  let shared = 'COALESCE(SUM(sharedRequests),0)';
  if (query.groupBy==='work') {
    // A shared call can be visible under several qualifying works. The
    // summary counts its identity exactly once, including after a threshold.
    shared = matches ? `(SELECT COUNT(DISTINCT s.entry_id) FROM matches s
      JOIN eligible e ON e.id=s.group_id WHERE s.status='shared')` :
      `(SELECT COUNT(DISTINCT s.entry_id) FROM usage_members s INDEXED BY usage_shared
        ${query.minTokens===null?'':'JOIN usage_groups w ON w.id=s.group_id'}
        WHERE s.status='shared'${query.minTokens===null?'':' AND w.totalTokens>=?'})`;
    if (!matches && query.minTokens!==null) values.push(query.minTokens);
  }
  const byTokens = query.sort==='tokens_desc', cursor = query.cursor;
  let after = '';
  let anchor = '';
  if (cursor) {
    // Validate the complete rank against the same filtered snapshot used by
    // the page. A canonical encoding alone cannot prove a key or total exists.
    anchor = ',EXISTS(SELECT 1 FROM eligible WHERE key=? AND latest_id=? AND totalTokens IS ?) AS validAnchor';
    values.push(cursor.key,cursor.id,cursor.tokens);
    const tie = '(latest_id<? OR (latest_id=? AND key>?))';
    if (!byTokens) after = 'WHERE '+tie;
    else if (cursor.tokens===null) after = 'WHERE totalTokens IS NULL AND '+tie;
    else {
      after = `WHERE (totalTokens IS NULL OR totalTokens<? OR (totalTokens=? AND ${tie}))`;
      values.push(cursor.tokens,cursor.tokens);
    }
    values.push(cursor.id,cursor.id,cursor.key);
  }
  values.push(query.limit+1);
  const sql = `WITH ${matches} eligible AS ${eligible},
    summary AS (
      SELECT COUNT(*) AS totalGroups,${safeSum('totalTokens',true)} AS verifiedTotalTokens,
        (MAX(overflow) OR TOTAL(totalTokens)>${Number.MAX_SAFE_INTEGER}) AS sumOverflow,
        ${safeSum('inputTokens')} AS verifiedInputTokens,${safeSum('cacheReadTokens')} AS verifiedCacheReadTokens,
        ${safeSum('outputTokens')} AS verifiedOutputTokens,COALESCE(SUM(countedRequests) FILTER (WHERE NOT overflow),0) AS numCounted,
        COALESCE(SUM(missingRequests),0) AS numMissing,
        COALESCE(SUM(unverifiedRequests + CASE WHEN overflow THEN countedRequests ELSE 0 END),0) AS numUnverified,
        ${shared} AS numShared${anchor} FROM eligible
    ), page AS (
      SELECT * FROM eligible ${after}
      ORDER BY ${byTokens?'totalTokens DESC,':''}latest_id DESC,key ASC LIMIT ?
    )
    SELECT page.*,summary.*,e.at,e.title,e.organization_name,f.organization_id,f.session_id,f.history_id,
      f.role,f.stage,f.turn,f.step,f.provider,f.model,f.ticket_id,f.work_ref,f.work_organization_id
    FROM summary LEFT JOIN page ON true LEFT JOIN usage_facts f ON f.entry_id=page.latest_id
    LEFT JOIN entries e ON e.id=page.latest_id`;
  return {sql,values};
}

function usageItem(row,query,index,pending) {
  const kind = query.groupBy, usageStatus = usageState(row,kind);
  // A mixed group must not point at just the most recent request's session,
  // model or department. Keep drill-down keys that apply to the whole group.
  const single = row.countedRequests+row.missingRequests+row.unverifiedRequests+(kind==='work'?row.sharedRequests:0)===1;
  const inStep = single || kind==='step';
  const inSession = inStep || kind==='session' || !!query.historyId;
  const inOrg = inSession || kind==='ticket' || !!query.organization;
  const stage = single || kind==='stage' || query.stage ? row.stage : null;
  const [owner,work] = kind==='work' ? JSON.parse(row.key) : [row.work_organization_id,row.work_ref];
  const titles = { request:row.title, session:'会话 '+row.session_id, ticket:'工单 '+row.ticket_id,
    work:'任务 '+work, stage:stageNames[stage], step:`第 ${row.turn} 轮 · 第 ${row.step} 步` };
  return {
    key:row.key,latestId:row.latest_id,latestAt:row.at,
    organizationId:inOrg?row.organization_id:null, organizationName:inOrg?row.organization_name:null,
    sessionId:inSession?row.session_id:query.sessionId, historyId:inSession?row.history_id:null,
    workRef:single || kind==='work'?work:null, workOrganizationId:single || kind==='work'?owner:null,
    ticketId:single || kind==='ticket'?row.ticket_id:query.ticketId,
    role:inSession || query.role || stage && stage!=='compaction'?row.role:null,
    stage,turn:inStep?row.turn:query.turn,step:inStep?row.step:query.step,
    title:redactText(titles[kind]),model:single?row.model:null,provider:single?row.provider:null,
    durationMs:kind==='step' || kind==='request'?index.duration(row.history_id,row.turn,row.step):null,
    usage:usageFields(row),usageStatus,
    countedRequests:row.overflow?0:row.countedRequests,missingRequests:row.missingRequests,
    unverifiedRequests:row.unverifiedRequests+(row.overflow?row.countedRequests:0),
    sharedRequests:row.sharedRequests,duplicateRequests:row.duplicateRequests,
    complete:!pending && (usageStatus==='verified' || usageStatus==='zero') && !(kind==='work' && row.sharedRequests),
  };
}

class UsageIndex {
  constructor(db) {
    this.db = db;
    initializeUsage(db);
    this.history = historyReader(db);
    this.pending = db.prepare('SELECT entry_id FROM usage_dirty ORDER BY entry_id LIMIT 1');
    this.batchIds = db.prepare('SELECT entry_id FROM usage_dirty ORDER BY entry_id LIMIT ?');
    this.dequeue = db.prepare('DELETE FROM usage_dirty WHERE entry_id=?');
    this.enqueue = db.prepare('INSERT OR IGNORE INTO usage_dirty VALUES (?)');
    this.entry = db.prepare('SELECT event FROM entries WHERE id=?');
    this.previous = db.prepare('SELECT * FROM usage_facts WHERE entry_id=?');
    this.dropMembers = db.prepare('DELETE FROM usage_members WHERE entry_id=?');
    this.dropProofs = db.prepare('DELETE FROM usage_proofs WHERE entry_id=?');
    this.linkProof = db.prepare('INSERT INTO usage_proofs SELECT ?,id,source_key FROM entries WHERE id=?');
    this.dropFact = db.prepare('DELETE FROM usage_facts WHERE entry_id=?');
    this.dropAllocation = db.prepare('DELETE FROM usage_allocations WHERE entry_id=?');
    this.writeAllocation = db.prepare(`INSERT INTO usage_allocations
      (entry_id,kind,work_refs,ticket_id,total_tokens,status) VALUES (?,?,?,?,?,?)`);
    this.dirtyEntry = db.prepare('SELECT 1 FROM usage_dirty WHERE entry_id=?');
    this.writeFact = db.prepare(`INSERT INTO usage_facts(${factFields}) VALUES (${factFields.map(()=>'?')})`);
    this.addGroup = db.prepare('INSERT OR IGNORE INTO usage_groups(kind,key) VALUES (?,?)');
    this.addMember = db.prepare('INSERT INTO usage_members SELECT id,?,? FROM usage_groups WHERE kind=? AND key=?');
    this.duplicates = db.prepare('SELECT count(*) AS n FROM usage_facts WHERE duplicate_of=?');
    this.responses = db.prepare(`INSERT OR IGNORE INTO usage_dirty SELECT id FROM entries
      WHERE json_extract(refs,'$.modelUsage.responseIdHash')=? AND id>?
      UNION ALL SELECT entry_id FROM usage_facts WHERE response_hash=? AND entry_id>?`);
    this.siblings = db.prepare(`INSERT OR IGNORE INTO usage_dirty SELECT id FROM entries
      WHERE event IN (${modelEvents}) AND organization_id=? AND json_extract(refs,'$.sessionId')=?
        AND json_extract(refs,'$.sessionSeq')=? AND id<>?`);
    this.dropTime = db.prepare('DELETE FROM usage_steps WHERE entry_id=?');
    this.timeRow = db.prepare('SELECT source_key,at,refs,detail FROM entries WHERE id=?');
    this.receipt = db.prepare('SELECT fingerprint FROM session_receipts WHERE history=? AND seq=?');
    this.writeTime = db.prepare('INSERT OR REPLACE INTO usage_steps VALUES (?,?,?,?,?,?,?,?)');
    this.version = db.prepare(`SELECT SUM(CAST(value AS INTEGER)) AS v FROM metadata
      WHERE key IN ('usage-revision','archive-revision','receipt-revision')`);
    this.checks = ['usage_facts','usage_steps','usage_proofs'].map(table=>({after:0,read:db.prepare(`
      SELECT f.rowid AS position,f.entry_id,e.source_key IS NOT f.source_key AS stale FROM ${table} f
      LEFT JOIN entries e ON e.id=f.${table==='usage_proofs'?'proof_id':'entry_id'}
      WHERE f.rowid>? ORDER BY f.rowid LIMIT ?`)}));
  }
  // The insert trigger handles both uniqueness conflicts immediately. Also
  // walk bounded key ranges to repair older or externally restored archives.
  reconcile() {
    for (const check of this.checks) {
      const rows = check.read.all(check.after,usageBatch);
      for (const row of rows) if (row.stale) this.enqueue.run(row.entry_id);
      check.after = rows.length===usageBatch ? rows.at(-1).position : 0;
    }
  }
  indexTime(id,type) {
    const row = this.timeRow.get(id), refs = JSON.parse(row.refs), event = parseDetail(row.detail).sessionEvent;
    const {historyId:history,sessionSeq:seq} = refs;
    if (!history || count(seq)===null || type==='turn/end' && event && !restored(event)) return;
    const turn = count(event?.data?.turn), step = count(event?.data?.step);
    const reliable = event?.type===type && event.seq===seq && event.time===Date.parse(row.at) &&
      turn===refs.nativeTurn && !refs.restored && !restored(event) &&
      (!refs.timeBasis || refs.timeBasis==='source') &&
      this.receipt.get(history,seq)?.fingerprint===eventFingerprint(event);
    this.writeTime.run(id,history,seq,turn,step,type,reliable?count(event.time):null,row.source_key);
  }
  replace(id, event, reader) {
    const prior = this.previous.get(id);
    this.dropTime.run(id);
    if (timings.has(event)) this.indexTime(id,event);
    if (!prior && !requests.has(event)) return;
    const current = requests.has(event) ? usageProjection(reader.get(id),this.duplicates.get(id).n) : null;
    this.dropAllocation.run(id);
    if (prior) {
      this.dropProofs.run(id);
      this.dropMembers.run(id);
      this.dropFact.run(id);
    }
    const next = current?.fact;
    if (next) {
      this.writeFact.run(...factFields.map(field=>next[field]));
      if (current.allocation) this.writeAllocation.run(...current.allocation);
      for (const proof of current.dependencies??[]) this.linkProof.run(id,proof);
      for (const [kind,key,status] of current.groups) {
        this.addGroup.run(kind,key);
        this.addMember.run(id,status,kind,key);
      }
    }
    // A formerly counted row may have been pruned, corrupted, or superseded.
    // Re-evaluate its dependants from the original receipts, never from sums.
    if (prior?.duplicate_of !== next?.duplicate_of) {
      for (const primary of [prior?.duplicate_of,next?.duplicate_of]) if (primary) this.enqueue.run(primary);
    }
    if (['status','response_hash','provider','history_id','session_seq','session_id','organization_id']
        .some(key=>prior?.[key]!==next?.[key])) {
      for (const fact of [prior,next]) if (fact?.status==='counted') {
        if (fact.response_hash) this.responses.run(fact.response_hash,id,fact.response_hash,id);
        this.siblings.run(fact.organization_id,fact.session_id,fact.session_seq,id);
      }
    }
  }
  batch(limit=usageBatch,deadline) {
    if (!this.pending.get()) return false;
    this.db.exec('SAVEPOINT usage_batch');
    try {
      let processed=0;
      // Always start from the oldest outstanding entry, including when a
      // detail is opened. On a usage GET, newly queued dependants may use
      // the remainder of this same batch's count and time budgets.
      do {
        let reader;
        const rows=this.batchIds.all(limit-processed);
        if (!rows.length) break;
        for (const {entry_id:id} of rows) {
          this.dequeue.run(id);
          const event = this.entry.get(id)?.event;
          if (requests.has(event)) reader ??= modelUsageReader(this.db);
          this.replace(id,event,reader);
          processed++;
          if (deadline!==undefined && performance.now()>=deadline) break;
        }
      } while (deadline!==undefined && processed<limit && performance.now()<deadline && this.pending.get());
      // Partial backfill pages must never reuse an earlier page's cursor.
      if (processed) this.db.exec(usageRevision);
      this.db.exec('RELEASE usage_batch');
    } catch (error) {
      this.db.exec('ROLLBACK TO usage_batch; RELEASE usage_batch');
      throw error;
    }
    return !!this.pending.get();
  }
  duration(history,turn,step) {
    if (!history || turn===null || step===null) return null;
    this.bracket ??= this.db.prepare(`SELECT event,seq,time_ms FROM usage_steps
      WHERE history_id=? AND turn=? AND step=? AND event IN ('step/start','step/end')
        AND NOT EXISTS (SELECT 1 FROM usage_dirty d WHERE d.entry_id=usage_steps.entry_id) ORDER BY seq LIMIT 3`);
    this.boundary ??= this.db.prepare(`SELECT 1 FROM usage_steps WHERE history_id=? AND seq BETWEEN ? AND ?
      AND event IN ('session/end-seed','turn/end') LIMIT 1`);
    const [start,end,extra] = this.bracket.all(history,turn,step);
    if (extra || start?.event!=='step/start' || end?.event!=='step/end' || start.seq>=end.seq ||
        start.time_ms===null || end.time_ms===null || end.time_ms<start.time_ms ||
        this.history.owner(history,start.seq)!==history || this.history.owner(history,end.seq)!==history ||
        this.boundary.get(history,start.seq,end.seq+1)) return null;
    return end.time_ms-start.time_ms;
  }
  summary(entry) {
    let row;
    if (requests.has(entry.event)) {
      if (this.dirtyEntry.get(entry.id)) {
        entry.modelUsage={usage:Object.fromEntries(tokenFields.map(field=>[field,null])),
          usageStatus:'unverified',provider:null,model:null,stage:usageStage(entry.event,entry.role),durationMs:null};
        return entry;
      }
      this.requestSummary ??= this.db.prepare(`SELECT f.*,g.countedRequests,g.unverifiedRequests,g.missingRequests
        FROM usage_facts f JOIN usage_members m ON m.entry_id=f.entry_id JOIN usage_groups g ON g.id=m.group_id
        WHERE f.entry_id=? AND g.kind='request'`);
      row = this.requestSummary.get(entry.id);
    } else if (entry.event==='step/start' || entry.event==='step/end') {
      if (this.dirtyEntry.get(entry.id)) return entry;
      this.stepSummary ??= this.db.prepare(`SELECT g.*,f.provider,f.model,f.stage,f.history_id,f.turn,f.step
        FROM usage_steps s JOIN usage_groups g ON g.kind='step' AND g.key=json_array(s.history_id,s.turn,s.step)
        JOIN usage_facts f ON f.entry_id=g.latest_id WHERE s.entry_id=?
        AND NOT EXISTS (SELECT 1 FROM usage_members m JOIN usage_dirty d USING(entry_id) WHERE m.group_id=g.id)`);
      row = this.stepSummary.get(entry.id);
    }
    if (row) entry.modelUsage = {
      usage:usageFields(row),usageStatus:usageState(row),provider:row.provider,model:row.model,stage:row.stage,
      durationMs:this.duration(row.history_id,row.turn,row.step),
    };
    return entry;
  }
  workTraces(id) {
    // The archive has one primary trace, but a model call can serve multiple
    // works. Never use stale memberships while attribution is being rebuilt.
    // Keep the entry lookup first. Otherwise SQLite can traverse every work
    // in key order just to avoid sorting this request's few memberships.
    this.requestWorks ??= this.db.prepare(`SELECT g.key FROM usage_members m
      CROSS JOIN usage_groups g ON g.id=m.group_id WHERE m.entry_id=? AND g.kind='work'
      AND NOT EXISTS (SELECT 1 FROM usage_dirty d WHERE d.entry_id=m.entry_id) ORDER BY g.key`);
    return this.requestWorks.all(id).map(({key})=>{
      const [owner,ref]=JSON.parse(key);
      return `work:${owner}:${ref}`;
    });
  }
  allocationSummary(query,pending,items) {
    // Count physical requests once across all work memberships, including
    // public calls that have no work group to appear in. Match request filters
    // before grouping, applying a per-request threshold only in that view.
    const values=[];
    const matches=usageSelection({...query,groupBy:'request'},values,pending);
    const conditions=[];
    if (matches) conditions.push('entry_id IN (SELECT entry_id FROM matches)');
    if (query.groupBy==='request' && query.minTokens!==null) {
      conditions.push('total_tokens>=?');
      values.push(query.minTokens);
    }
    const sql=(matches ? 'WITH '+matches.slice(0,-1) : '')+`
      SELECT kind,COUNT(*) AS requests,${safeSum('total_tokens')} AS totalTokens
      FROM usage_allocations ${conditions.length?'WHERE '+conditions.join(' AND '):''} GROUP BY kind`;
    const allocations=Object.fromEntries(allocationKinds.map(kind=>[kind,{requests:0,totalTokens:kind==='unverified'?null:0}]));
    for (const {kind,requests,totalTokens} of this.db.prepare(sql).all(...values)) allocations[kind]={requests,totalTokens};
    const singles=items.filter(i=>i.countedRequests+i.unverifiedRequests+i.missingRequests+
      (query.groupBy==='work'?i.sharedRequests:0)===1).map(i=>i.latestId);
    const allocationByEntry=Object.fromEntries(this.db.prepare(`SELECT entry_id,kind FROM usage_allocations
      WHERE entry_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(singles)).map(r=>[r.entry_id,r.kind]));
    return {allocations,allocationByEntry};
  }
  page(query) {
    this.db.exec('SAVEPOINT usage_read');
    try {
      this.reconcile();
      // Stop between records, even if the next one is in the same batch.
      // The collector resumes the durable queue on its next tick.
      const pending=this.batch(usageBatch/2,performance.now()+25);
      const statsVersion = this.version.get().v;
      if (query.cursor && (query.cursor.version!==statsVersion || query.cursor.fingerprint!==query.fingerprint))
        throw Object.assign(new UserError('用量或筛选条件已更新，请从第一页重新查看',409),{statsVersion});
      const {sql,values} = usageQuery(query,pending);
      const rows = this.db.prepare(sql).all(...values);
      if (query.cursor && !rows[0].validAnchor) throw new UserError('分页信息有误，请刷新后重试');
      const {totalGroups,verifiedTotalTokens,verifiedInputTokens,verifiedCacheReadTokens,verifiedOutputTokens,sumOverflow,
        numCounted,numMissing,numUnverified,numShared} = rows[0];
      const summary = {totalGroups,verifiedTotalTokens,verifiedInputTokens,verifiedCacheReadTokens,verifiedOutputTokens,
        countedRequests:numCounted,missingRequests:numMissing,unverifiedRequests:numUnverified,sharedRequests:numShared};
      if (sumOverflow) Object.assign(summary,{usageStatus:'unverified',verifiedTotalTokens:null,
        verifiedInputTokens:null,verifiedCacheReadTokens:null,verifiedOutputTokens:null});
      const items = rows.filter(row=>row.latest_id!==null).slice(0,query.limit).map(row=>usageItem(row,query,this,pending));
      const last = items.at(-1);
      const nextCursor = rows.length>query.limit ? Buffer.from(JSON.stringify([
        statsVersion,query.fingerprint,last.usage.totalTokens,last.latestId,last.key,
      ])).toString('base64url') : null;
      const sourceGaps = this.db.prepare('SELECT COUNT(*) AS n FROM gaps').get().n;
      return {groupBy:query.groupBy,sort:query.sort,items,summary,total:totalGroups,nextCursor,statsVersion,sourceGaps,
        ...this.allocationSummary(query,pending,items)};
    } finally { this.db.exec('RELEASE usage_read'); }
  }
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

function validToolResult(callId,nativeTurn,seq,sources,data,omitted) {
  const message=data.message;
  if(typeof callId!=='string'||!callId||omitted)return false;
  if(data.step!==undefined&&(!Number.isSafeInteger(data.step)||data.step<0))return false;
  if(data.turn!==undefined&&data.turn!==nativeTurn)return false;
  if([data.callId,message?.callId,message?.toolCallId].some(id=>id!==undefined&&id!==callId)||
     (message?.role!==undefined&&message.role!=='tool')||
     (message?.source!==undefined&&(message.source?.kind!=='tool'||message.source.callId!==callId)))return false;
  // An explicit native link is authoritative. Never guess a replacement if it is malformed.
  if(sources!==undefined&&(!Array.isArray(sources)||sources.length!==1||
     !Number.isSafeInteger(sources[0])||sources[0]<0||!(sources[0]<seq)))return false;
  if(seq!==undefined&&(!Number.isSafeInteger(seq)||seq<0))return false;
  return true;
}

// Preserve the original segment kinds for artifact matching and older readers.
const timelineState = {route:'routing', work:'executing', wait_children:'waiting_children'};
const timelineLabels = { intake:'接单理解', routing:'分派决策', executing:'动手执行', waiting_children:'等待下级',
  review:'结果审核', waiting_human:'等你回复或确认', waiting_slot_or_material:'等工作目录或资料', idle:'空闲' };
const productiveStates = new Set(['intake','routing','review','executing']);
const processStopEvents = new Set(['instance/stop','instance/exit','instance/crash','instance/initialization-failed']);
const processStops = [...processStopEvents].map(event=>"'"+event+"'").join(',');
const healthLabels = { active:'正常推进中', long_command:'慢命令执行中', attention:'等待响应中',
  waiting_human:'等你回复或确认', stalled:'疑似停滞', completed:'已完成', failed:'执行失败', stopped:'已停止' };
const timelineLimit = 100_000;
const outgoingEvent = 'instance/process-delegation/out/snapshot';
const incomingEvent = 'instance/process-delegation/in/snapshot';
const ticketEvent = 'core/ticket/snapshot';
const entryEvents = new Set(['gateway/command/snapshot',ticketEvent,'user/message']);
const isoTime = ms => new Date(ms).toISOString();
const chronological = (a,b) => a.ms-b.ms || a.id-b.id;
const terminal = status => status==='completed' || status==='failed' || status==='stopped';

function timelineText(value, fallback, limit=100) {
  if (!nonempty(value)) return fallback;
  // Check the whole line before clipping. A SQLite identifier may contain
  // spaces, quotes or line breaks, so never assume it is a single token.
  const line=value.replace(/\s+/g,' ');
  const quotedIdentifier=/\b(?:table|column|index|trigger|view|database|function) ["'`\[]/i.test(line);
  const schemaError=/\b(?:primary key missing on table |cannot modify .+ because it is a view\b)/i.test(line) ||
    /\bthere is already another table or index with this name\b/i.test(line) ||
    /\bforeign key on\b/i.test(line) && /\bshould reference\b/i.test(line) && /\bof table\b/i.test(line) ||
    /\b(?:table|column|index|trigger|view|database) /i.test(line) &&
    /\b(?:already exists|has (?:no column|\d+ columns?)|not found|does not exist|may not be)\b/i.test(line);
  const diagnostic=/\b(?:ERR_\w+|SQLITE(?:_\w+)?|ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|file:|database (?:disk image|is |schema|connection|table)|disk I\/O error|no such (?:table|column|function|index|database|trigger|view|collation sequence|module)|(?:duplicate|ambiguous) column name|syntax error|constraint failed|datatype mismatch|unrecognized token|cannot (?:start|commit|rollback|drop|rename|add column)|wrong number of arguments to function|transaction|malformed (?:database|schema)|unable to open database|unique constraint|misuse of|foreign key mismatch|(?:\w*Error|Exception)\s*:|at (?:async |new )?[\w.$<>]+(?:\s*\(|:\d+)|node:internal|stack trace|line \d+:\d+)/i;
  const buildFile=/\b(?:(?:Make|GNUmake|Docker|Jenkins|Container|Rake|Vagrant|Gem|Pod|Proc|Just|Brew|Caddy|Pip|Fast|Guard|Cap)file|CODEOWNERS|CONTRIBUTING|CHANGELOG|LICENSE|README|AUTHORS|NOTICE|SECURITY)\b/i;
  const windowsPath=/\\/;
  const unixPath=/(?:^|[\s"'`([<:：])(?:\/|~\/|\.\.?\/)[\p{L}\p{M}\p{N}_.-]+/u;
  const relativePath=/(?<![\p{L}\p{M}\p{N}_-])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+(?![\p{L}\p{M}\p{N}_-])/u;
  const encodedPath=/%(?:25)*(?:2f|5c|2e)/i;
  // Allow decimal numbers and versions such as v2.1.3 or V4.1 while catching filenames with extensions.
  const dottedFile=/(?<![\p{L}\p{M}\p{N}_-])(?!(?:[A-Za-z]-?)?v?\d+(?:\.\d+)+(?![\p{L}\p{M}\p{N}_-]))[\p{L}\p{M}\p{N}_-]*\.(?:\p{L}[\p{L}\p{M}\p{N}_-]{0,11}|\d{4})(?![\p{L}\p{M}\p{N}_-])/iu;
  if (quotedIdentifier || schemaError || diagnostic.test(line) || buildFile.test(line) ||
      windowsPath.test(line) || unixPath.test(line) || relativePath.test(line) ||
      encodedPath.test(line) || dottedFile.test(line)) return fallback;
  return cleanLine(redactText(value),limit) || fallback;
}

// Use the same proof checks as the list, but start with only the attempts
// reachable from this work, its child submissions and its review receipts.
function timelineRouting(db,work,sources) {
  const lookup=db.prepare('SELECT entry_id FROM routing_refs WHERE organization_id=? AND kind=? AND ref=?');
  const ids=new Set();
  const collect=rows=>{for (const row of rows) ids.add(row.entry_id);};
  collect(lookup.iterate(work[1],'work',work[2]));
  let reviews;
  for (const row of sources) {
    if (row.trigger) collect(lookup.iterate(row.link.child,'trigger',row.trigger));
    if (!row.refs.reviewKeys?.length || !row.refs.ticketId) continue;
    reviews ??= db.prepare(`SELECT a.id AS entry_id FROM entries d INDEXED BY entries_review_ticket
      CROSS JOIN entries r INDEXED BY entries_review_relays
      CROSS JOIN entries a INDEXED BY entries_turn_outcomes
      WHERE d.event='instance/native-delivery/snapshot' AND d.organization_id=? AND json_extract(d.refs,'$.reviewTicket')=?
        AND r.event='user/message' AND r.organization_id=d.organization_id AND json_extract(r.refs,'$.reviewRelay') IS NOT NULL
        AND json_extract(r.refs,'$.reviewRelay')=json_extract(d.refs,'$.reviewAdmission')
        AND a.event IN (${outcomeEvents}) AND a.event='assistant/attempt' AND a.role='router' AND a.level='error'
        AND a.organization_id=r.organization_id AND json_extract(a.refs,'$.sessionId')=json_extract(r.refs,'$.sessionId')
        AND json_extract(a.refs,'$.nativeTurn')=json_extract(r.refs,'$.nativeTurn')
        AND json_extract(a.refs,'$.historyId')=json_extract(r.refs,'$.historyId')
        AND json_extract(a.refs,'$.sessionSeq')>json_extract(r.refs,'$.sessionSeq')`);
    collect(reviews.iterate(row.org,row.refs.ticketId));
  }
  if (!ids.size) return [];
  const attempts=db.prepare(`SELECT id,organization_id,trace_id,refs FROM entries
    WHERE id IN (SELECT value FROM json_each(?)) AND event='assistant/attempt' AND role='router' AND level='error'`);
  return routingEvidence(db,attempts.iterate(JSON.stringify([...ids])),commandLinks(db,work[0])).failures.get(work[0]) ?? [];
}

// Read only the small archive columns. Native step times are trusted only
// after receipt verification. Never advance the accounting queue on a GET.
function timelineEntries(store, traceId, work) {
  const {db} = store;
  const ticket=/^ticket:([^:]+):(.+)$/.exec(traceId);
  // Before step receipts have been indexed there is nothing to join.
  const steps=db.prepare('SELECT 1 FROM usage_steps LIMIT 1').get();
  const select = index => `SELECT e.id,e.at,e.organization_id,
      NULLIF(e.role,'worker'),NULLIF(e.level,'info'),e.event,NULLIF(e.summary,e.event),e.refs,e.historical
      ${steps ? ',s.time_ms,s.step' : ''}
    FROM entries e ${index?'INDEXED BY '+index:''}
    ${steps ? `LEFT JOIN usage_steps s ON s.entry_id=e.id AND s.source_key=e.source_key AND s.event=e.event
      AND NOT EXISTS (SELECT 1 FROM usage_dirty d WHERE d.entry_id=s.entry_id)` : ''}
    WHERE `;
  const eligible=work||ticket ? ' AND '+eligibleAttribution('e',ticket) : '';
  const query = db.prepare(select('entries_trace')+'e.trace_id=?'+eligible+' ORDER BY e.id LIMIT ?');
  query.setReturnArrays(true);
  const readName=db.prepare('SELECT organization_name AS name FROM entries WHERE id=?');
  const emptyRefs={}, rows=[], sources=[], requestsById=new Map(), byOrg=new Map(), nativeRows=new Map();
  const read=db.prepare('SELECT detail FROM entries WHERE id=?');
  let checkClosures = false, unordered=false;
  function add(a) {
    const id=a[0],at=a[1],org=a[2],role=a[3],level=a[4],event=a[5],
      summary=a[6],json=a[7],historical=a[8],stepTime=a[9],step=a[10];
    if (rows.length >= timelineLimit) throw new UserError('这条流程的记录太多，暂时无法完整显示时间线。',503);
    const ms=Date.parse(at);
    if (!Number.isFinite(ms)) throw new UserError('这条流程有记录缺少有效时间，暂时无法显示时间线。',503);
    const tool=event==='tool/call' || event==='tool/result';
    const stepEvent=event==='step/start' || event==='step/end';
    const metadata=event.startsWith('job/') || event.endsWith('/snapshot') || event.startsWith('instance/') ||
      event==='turn/end' || json.includes('OrganizationId');
    const fallback=json.includes('observed-fallback');
    const needsRefs = fallback || metadata || tool || stepEvent || level==='error' || stepTime!=null || event==='session/end-seed' ||
      event==='turn/start' || event==='user/message' || /"(?:attribution|waiting\w*|\w*WaitMs|nativeTurn|state|status|stage|interrupted|missingEnd)"/.test(json) ||
      requests.has(event) && json.includes('modelUsage');
    const refs = !needsRefs || json==='{}' ? emptyRefs : JSON.parse(json);
    const row = {id,at,ms,org,role:role ?? 'worker',level:level ?? 'info',event,summary:summary ?? event,
      refs,stepTime,step,historical,error:level==='error',call:refs.callId,tool:refs.toolName,sources:refs.toolSources,
      unverified:false,closures:0,delegationId:refs.delegationId,reportState:undefined};
    if (fallback && refs.timeBasis==='observed-fallback') row.observed=row.observation=true;
    if (level==='error' && (event==='turn/end' || event==='core/disposition/snapshot')) checkClosures = true;
    if (requests.has(event)) requestsById.set(id,row);
    if (tool || stepEvent) {
      nativeRows.set(id,row);
      row.fatal=timelineFatal(refs);
      row.error ||= row.fatal || !!refs.isError || failedStatus(refs);
      row.invalid=!!refs.detailOmitted;
      row.unverified=row.invalid || tool && !row.error && row.tool==='orchestrator_report';
    } else if (metadata) {
      timelineEvidence(row,read);
      if (row.trigger || event===ticketEvent && refs.reviewKeys) sources.push(row);
    }
    if (needsRefs && !row.observation && !metadata) readWaitEvidence(row);
    let lane=byOrg.get(org);
    if (!lane) {
      lane={id:org,name:timelineText(readName.get(id).name,'未命名部门'),actions:[],rows:[],markers:[],children:[]};
      byOrg.set(org,lane);
    }
    // A first observation can already be terminal. Keep its genuine start
    // for this lane without counting the snapshot or the error twice.
    if (row.dispatch && (!lane.firstDispatch || row.dispatch.ms<lane.firstDispatch.ms))
      lane.firstDispatch=row.dispatch;
    lane.rows.push(row);
    if (needsRefs || event==='assistant/message' || event==='turn/start' || event==='user/message') lane.actions.push(row);
    if (rows.length && chronological(rows[rows.length-1],row)>0) unordered=true;
    rows.push(row);
    return row;
  }
  // Bounded array reads avoid one SQLite iterator transition per entry.
  for (const record of query.all(traceId,...(eligible?[ticket?.[2]??traceId]:[]),timelineLimit+1)) add(record);
  if(work || ticket) {
    const byId=db.prepare(select(null)+'e.id=?');
    byId.setReturnArrays(true);
    for (const {id,envelope} of replayRows(db,traceId,ticket)) {
      const row=add(byId.get(id));
      row.refs=attributedRefs(row.refs,JSON.parse(envelope).attribution);
    }
  }
  if (ticket) {
    const related=db.prepare(select('entries_org_ticket')+`e.organization_id=? AND json_extract(e.refs,'$.ticketId')=?
      AND e.trace_id<>? AND ${eligibleAttribution('e',ticket)} ORDER BY e.id LIMIT ?`);
    related.setReturnArrays(true);
    for (const record of related.all(ticket[1],ticket[2],traceId,ticket[2],timelineLimit+1)) add(record);
  }
  // Older captures did not flag fatal steps. Check step and tool envelopes
  // one at a time, with the same validation for plain and compressed rows.
  if (nativeRows.size) {
    const native=db.prepare(`SELECT id,detail FROM entries WHERE id IN (SELECT value FROM json_each(?))
      AND (octet_length(detail)<>2 OR detail<>'{}')`);
    for (const {id,detail} of native.iterate(JSON.stringify([...nativeRows.keys()])))
      timelineEvidence(nativeRows.get(id),read,parseDetail(detail));
    indexTimelineCalls(db,nativeRows,traceId);
  }
  const linked = db.prepare('SELECT id,at,organization_id,role,level,event,summary,refs FROM entries WHERE id=?');
  linked.setReturnArrays(true);
  // The router keeps its own turn trace. Use the list's confirmed links,
  // never every candidate mentioned in the same turn. Keep older errors
  // visible, but decide admission in native order before sorting by time.
  const lastAdmission=new Map();
  const knownErrors=new Map(rows.filter(row=>row.error).map(row=>[row.id,row]));
  if (work) for (const [id,proof] of timelineRouting(db,work,sources)) {
    const row=knownErrors.get(id)??add(linked.get(id));
    row.routing=proof;
    row.delegationId=proof.edge?.request?.delegationId;
    if (proof.attempt || proof.ticket || !proof.terminal && !proof.recovered) continue;
    const key=keyOf(row.org,row.delegationId,row.refs.sessionId,row.refs.historyId);
    const prior=lastAdmission.get(key);
    if (prior && prior.refs.sessionSeq>row.refs.sessionSeq) proof.superseded=true;
    else {
      if (prior) prior.routing.superseded=true;
      lastAdmission.set(key,row);
    }
  }
  if (checkClosures) {
    const {ids} = confirmedClosures(store,traceId);
    for (const row of rows) if (ids.has(row.id)) {
      row.level='warn';
      row.error=false;
      row.turnOutcome=undefined;
    }
  }

  // A verified review can belong exclusively to this work while the
  // original message remains in a different turn trace. Use precisely the
  // materialized work membership, including its attribution and dedup rules.
  // SQLite sorts TEXT and BLOB above numbers. Only an integer total can
  // prove overflow, and no other counter may carry a malformed value.
  const counters=tokenFields.filter(field=>field!=='totalTokens').map(field=>{
    const valid=`typeof(f.${field})='integer' AND f.${field} BETWEEN 0 AND 9007199254740991`;
    return optionalCounters.includes(field) ? `(f.${field} IS NULL OR (${valid}))` : valid;
  });
  const facts = db.prepare(`SELECT f.status,
      CASE WHEN f.totalTokens<=9007199254740991 THEN f.totalTokens END,
      e.id,f.totalTokens>9007199254740991
    FROM ${work ? `usage_groups g CROSS JOIN usage_members m ON m.group_id=g.id
      CROSS JOIN usage_facts f ON f.entry_id=m.entry_id` : 'usage_facts f'}
    CROSS JOIN entries e ON e.id=f.entry_id AND e.source_key=f.source_key
    WHERE ${work ? "g.kind='work' AND g.key=? AND m.status=f.status AND f.shared=0" :
      ticket ? '(f.trace_id=? OR (f.organization_id=? AND f.ticket_id=?))' : 'f.trace_id=?'}
      AND f.duplicate_of IS NULL AND e.event IN (${requestEvents})
      AND ((f.status='missing' AND ${tokenFields.map(field=>'f.'+field+' IS NULL').join(' AND ')}) OR
        (f.status='counted' AND typeof(f.totalTokens)='integer' AND f.totalTokens>=0
        AND ${counters.join(' AND ')}
        AND (f.totalTokens>9007199254740991 OR
          f.totalTokens=f.inputTokens+f.outputTokens+coalesce(f.cacheReadTokens,0)+coalesce(f.cacheWriteTokens,0))))
      AND NOT EXISTS (SELECT 1 FROM usage_dirty d WHERE d.entry_id=f.entry_id)
    LIMIT ?`);
  facts.setReturnArrays(true);
  const values=work ? [keyOf(work[1],work[2])] : ticket ? [traceId,ticket[1],ticket[2]] : [traceId];
  for (const [status,tokens,id,overflow] of facts.iterate(...values,timelineLimit+1)) {
    const row = requestsById.get(id) ?? add(linked.get(id));
    row.usageStatus=overflow ? 'overflow' : status;
    row.tokens=tokens;
  }
  if (!rows.length) throw new UserError('未找到这条流程的日志',404);
  for(const row of rows)if(row.error)row.recoveryState=store.recoveryState(row.id);
  if (!unordered) return {rows,byOrg};
  rows.sort(chronological);
  for (const lane of byOrg.values()) {
    lane.rows.sort(chronological);
    lane.actions.sort(chronological);
  }
  return {rows,byOrg:new Map([...byOrg].sort((a,b)=>chronological(a[1].rows[0],b[1].rows[0])))};
}

function timelineOutcome(value) {
  switch (value) {
    case 'completed': case 'merged': case 'closed': case 'done': case 'succeeded': return 'completed';
    case 'stopped': case 'cancelled': case 'canceled': case 'aborted': return 'stopped';
    case 'failed': case 'error': case 'rejected': return 'failed';
    case 'waiting': case 'blocked': case 'pending': return 'waiting';
    case 'running': return 'running';
  }
}

// Process snapshots can preserve both ends of a submit. The receiving
// command is keyed by the original submit, never by the last note or stop.
// Use this for new captures and for archives that only indexed observedAt.
export function delegationTimes(record,incoming=false,fallbackStatus) {
  const time=(...values)=>{
    for (const value of values) {
      if (typeof value==='string' && Number.isFinite(Date.parse(value))) return value;
      if (Number.isSafeInteger(value) && value>=0 && value<=8640000000000000) return isoTime(value);
    }
  };
  const commandId=record?.request?.commandId ?? record?.commandId;
  const command=commandId && record?.commands?.[commandId]?.at;
  const start=incoming ? time(command,record?.createdAt,record?.startedAt) :
    time(record?.createdAt,record?.startedAt,command);
  const handoff=record?.handoff, status=record?.snapshot?.status ?? record?.status ?? fallbackStatus;
  const held=!incoming && (status==='blocked' || handoff?.stopping===true || !!handoff?.error ||
    handoff?.retryAt!=null || record?.retryAt!=null);
  const response=!held && !!(time(record?.finishedAt) || (incoming ? terminal(timelineOutcome(record?.phase)) :
    record?.finished || handoff?.stopped?.executionStopped || terminal(timelineOutcome(status))));
  const at=response ? time(record?.finishedAt,record?.at,record?.updatedAt) :
    time(start,record?.at,record?.updatedAt,record?.finishedAt);
  return {start,at,response,held};
}

export function timelineFatal(value) {
  return value?.fatal===true || value?.error?.fatal===true ||
    value?.result?.fatal===true || value?.result?.error?.fatal===true;
}

// A receipt can acknowledge progress, a request for help or a rejected
// submission. No affirmative field may mask a conflicting block or argument.
const successfulReportStates=new Set(['ready','completed','done','succeeded','success','ok','accepted','applied','reported']);
function* reportParts(...roots) {
  for (let part of roots) {
    while (part && typeof part==='object' && !Array.isArray(part)) {
      yield part;
      part=part.result;
    }
  }
}
// These identifiers can disprove a match, but never establish a ticket
// binding in place of the archived session references.
const reportIds=[['ticket_id','ticketId'],['assignment_id','assignmentId']];
function conflictingReportIds(row,part) {
  for (const [key,alias] of reportIds) {
    for (const value of [part[key],part[alias],part.terminal_completion?.[key]]) {
      if (value==null) continue; // Absent optional references are archived as null.
      const ids=row.reportIds ??= {};
      if (ids[key]!==undefined && ids[key]!==value) return true;
      ids[key]=value;
    }
  }
  return false;
}
function pendingReport(part) {
  return part.blocked===true || waitsForDepartment(part) || !!part.help_wait || !!part.helpWait || !!part.concludeSkippedReason ||
    part.reported!==undefined && part.reported!==true || !!part.rejected || !!part.refused || part.accepted===false ||
    part.notification==='internal_only' || [part.state,part.status,part.outcome].some(
      value=>value!==undefined && !successfulReportStates.has(value));
}
function timelineReport(row,data) {
  const call=row.event==='tool/call', content=data?.message?.content;
  const payloads=call ? [data?.arguments] : Array.isArray(content)
    ? content.filter(part=>part?.type==='text').map(part=>typeof part.text==='string' ? part.text : null)
    : [content ?? (data?.reported!==undefined ? data : data?.result)];
  let invalid=false, affirmative=false, structured=false;
  const parts=[...reportParts(row.refs,data,data?.message)];
  for (let value of payloads) {
    if (call && value===undefined) continue; // Older calls have no archived arguments.
    if (typeof value==='string') {
      try { value=/^\s*\{/.test(value) ? JSON.parse(value) : null; } catch { value=null; }
    }
    if (!value || typeof value!=='object' || Array.isArray(value)) { invalid=true; continue; }
    structured=true;
    for (const part of reportParts(value)) {
      affirmative ||= part.reported===true;
      parts.push(part);
    }
  }
  const report=row.tool==='orchestrator_report';
  // A plain-text tool can return ordinary prose. A structured result must
  // be consistent across all its text blocks, even if its name is missing.
  row.blocked=invalid && (report || structured || payloads.length>1);
  for (const part of parts) {
    row.fatal ||= timelineFatal(part);
    row.blocked ||= pendingReport(part) || (report || !row.tool) && conflictingReportIds(row,part);
    if (failedStatus(part)) row.reportState='failed';
    const rejected=part.reported===false || failedStatus(part) || !!nativeFailure(part) ||
      !!part.rejected || !!part.refused || part.accepted===false;
    if (!call && (report || !row.tool)) row.badResult ||= rejected;
    else row.blocked ||= rejected;
  }
  row.badResult ||= row.fatal;
  if (!call) {
    row.validReport=affirmative && !row.badResult && !row.blocked;
    if (!row.error && !row.badResult) row.unverified ||= row.blocked || report && !row.validReport;
  }
}

function timelineEvidence(row,read,envelope) {
  const {refs,event,summary} = row;
  const ticket = event===ticketEvent, out = event===outgoingEvent, incoming = event===incomingEvent;
  const gateway = event.startsWith('gateway/');
  const job = event==='job/registered' || event==='job/settled';
  const tool = event==='tool/call' || event==='tool/result';
  const end = event==='turn/end';
  const detail = envelope ?? (ticket || out || incoming || gateway || job || end ? parseDetail(read.get(row.id).detail) : null);
  const record = detail?.record, data = detail?.sessionEvent?.data;
  const assignment = ticket && Array.isArray(record?.assignments) ? record.assignments.at(-1) : null;
  const authority = ticket ? record?.mandate?.basis?.delegation : undefined;
  const request = record?.request;
  const parent = refs.parentOrganizationId ?? refs.fromOrganizationId ?? (incoming ?
    record?.source ?? request?.parentInstanceId ?? request?.path?.at?.(-1) : authority?.parentInstanceId);
  const child = refs.targetOrganizationId ?? request?.targetInstanceId ?? record?.snapshot?.childInstanceId;
  row.delegationId=refs.delegationId ?? request?.delegationId ?? authority?.delegationId ??
    record?.delegationId ?? record?.snapshot?.delegationId ?? data?.delegationId;
  row.passive=event==='gateway/deliveries/snapshot' || event==='gateway/work_links/snapshot' ||
    event==='instance/native-delivery/snapshot' || event==='instance/process-runtime/request/snapshot';
  // Archive observation time is not evidence of execution. Keep the
  // relationship, but only use a separately recorded source clock for timing.
  if (detail?.timeBasis==='observed-fallback') row.observed=true;
  const delegation=out || incoming ? delegationTimes(record,incoming,refs.status) : null;
  if (event.endsWith('/snapshot')) {
    const source=delegation?.at ?? record?.ended?.at ?? refs.sourceAt ?? record?.at ?? detail?.sourceAt;
    const ms=typeof source==='string' ? Date.parse(source) : NaN;
    if (Number.isFinite(ms)) {
      row.ms=ms;
      row.at=isoTime(ms);
      if (delegation?.at) row.observation=row.observed=false;
    }
    else if (String(refs.timeBasis).startsWith('observed') || String(detail?.timeBasis).startsWith('observed') ||
        refs.sourceAt===null || detail?.sourceAt===null ||
        row.historical && refs.timeBasis!=='source' || refs.observedAt===row.at && !refs.sourceAt ||
        detail?.observedAt===row.at && !detail?.sourceAt) row.observed=true;
  }
  if (out || incoming || parent || refs.targetOrganizationId) {
    const sending=out || (!incoming && refs.targetOrganizationId);
    if (delegation?.response && delegation.start) {
      const ms=Date.parse(delegation.start);
      if (row.observed || ms<=row.ms) row.dispatch={id:row.id,ms,at:isoTime(ms),event,role:row.role,refs,measured:true};
    }
    if (out) {
      row.childTicket=record?.snapshot?.ticketId ?? record?.ticketId;
      row.replyOutcome=timelineOutcome(record?.snapshot?.status ?? record?.status ?? refs.status);
      if (child && request?.operation==='submit' && request.commandId && request.delegationId)
        row.trigger=digest(JSON.stringify(['delegation',row.org,request.delegationId,request.commandId])).slice(0,32);
    }
    row.link = {parent:sending ? row.org : parent, child:sending ? child : row.org,
      key:row.delegationId,
      outbound:out, incoming, response:out && delegation.response,held:out && delegation.held,
      submit:!request?.operation || request.operation==='submit'};
  }
  if (ticket || gateway && !row.passive) {
    row.activeAssignment=assignment?.state==='pending' || assignment?.state==='running';
    row.applied=record?.consumption?.outcome==='applied' &&
      (!record.consumption.commandId || record.consumption.commandId===record.id) &&
      (!record.consumption.triggerId || record.consumption.triggerId===record.triggerId);
    if (event==='gateway/command/snapshot' && record?.operation==='new' && record.origin?.conversationId &&
        record.id && record.workRef && row.applied && record.consumption?.ticketId) {
      row.commandTicketId=record.consumption.ticketId;
      row.commandWorkRef=record.workRef;
    }
    row.taskTitle = record?.title ?? request?.summary ?? record?.summary ?? summary;
    row.outcome = timelineOutcome(record?.ended?.outcome ?? record?.status ?? record?.state ?? record?.outcome ??
      refs.outcome ?? refs.status ?? (gateway ? record?.kind : undefined));
    if (ticket && !record?.ended && assignment && !row.outcome) {
      const state=ticketState(record);
      row.outcome = state?.status==='error' ? (assignment.report?.state==='failed' ? 'failed' : 'waiting') : state?.status;
    }
    if (record?.transport==='rejected' && record?.operation==='new') row.outcome='failed';
    const report=assignment?.report;
    // Cancellation ends the assignment before the ticket and survives stop confirmation.
    row.hasCancellation=ticket && !!record?.cancellation;
    row.held=ticket && (row.hasCancellation || record?.status==='blocked' || record?.state==='blocked' || refs.status==='blocked' ||
      !!record?.attention && !record.attention.answeredBy);
    if (row.held) row.outcome=row.hasCancellation && record.ended?.outcome==='stopped' ? 'stopped' : 'waiting';
    row.report = !row.held && report?.state==='ready' &&
      [...reportParts(report)].every(part=>!pendingReport(part) && !nativeFailure(part));
    if (ticket) {
      row.ticketId=record?.id ?? refs.ticketId;
      row.ticketRecordId=record?.id;
      row.explicitTicketTitle=typeof record?.title==='string' ? record.title : undefined;
      row.assignmentId=assignment?.id ?? refs.assignmentId;
    }
    row.review = !!(record?.ended || assignment?.resultReviews?.length);
  } else if (incoming) {
    row.ticketId=record?.ticketId ?? record?.snapshot?.ticketId ?? refs.ticketId;
    row.outcome=timelineOutcome(record?.phase ?? refs.status);
  } else if (end) {
    const reason = data?.reason?.kind ?? refs.reason?.kind ?? refs.reason;
    row.turnOutcome = row.level==='error' ? 'failed' : reason==='stop' ? 'completed' : timelineOutcome(reason);
    row.interrupted=['interrupted','aborted','crashed'].includes(reason) || refs.interrupted===true || data?.interrupted===true;
    if (row.interrupted && !row.turnOutcome) row.turnOutcome='stopped';
  } else if (event==='instance/stop' || event==='instance/exit' || event==='instance/crash') row.outcome='stopped';
  else if (event==='instance/initialization-failed') row.outcome='failed';
  if (event==='step/start' || event==='step/end') {
    row.nativeStep=data?.step;
    row.nativeTurn=data?.turn;
    row.fatal ||= timelineFatal(data);
    row.unverified ||= !!detail?.omitted;
  }
  if (job || tool) {
    if (data) {
      row.nativeStep=data.step;
      row.nativeTurn=data.turn;
    }
    row.call = job ? refs.jobId ?? data?.jobId : refs.callId ?? data?.callId ?? data?.message?.toolCallId ?? data?.message?.callId;
    row.tool = refs.toolName ?? data?.name;
    row.jobLabel = data?.label;
    row.fatal=timelineFatal(data) || timelineFatal(refs);
    if (tool) {
      const native=detail?.sessionEvent;
      row.nativeSeq=native?.seq;
      row.sources=native ? native.sourceEventSeqs : refs.toolSources;
      row.pairStep=native ? data?.step ?? null : refs.toolStep ?? refs.step;
      row.invalid=!!detail?.omitted || !!refs.detailOmitted ||
        refs.sessionSeq!=null && count(refs.sessionSeq)===null ||
        native?.seq!==undefined && refs.sessionSeq!==undefined && native.seq!==refs.sessionSeq ||
        data?.step!==undefined && count(data.step)===null ||
        data?.turn!==undefined && refs.nativeTurn!=null && data.turn!==refs.nativeTurn ||
        data?.callId!==undefined && data.callId!==row.call ||
        event==='tool/result' && !validToolResult(row.call,refs.nativeTurn ?? data?.turn,native?.seq ?? refs.sessionSeq,
          row.sources,data ?? {},refs.detailOmitted);
      row.unverified=row.invalid;
    }
    row.badResult = !!(nativeFailure(data) || failedStatus(data) || failedStatus(data?.result) || data?.reported===false ||
      data?.result?.reported===false || failedStatus(refs) || refs.isError);
    if (event==='tool/result' || event==='tool/call' && (!row.tool || row.tool==='orchestrator_report'))
      timelineReport(row,data);
  }
  row.error ||= row.fatal || row.badResult || row.outcome==='failed' || row.turnOutcome==='failed' ||
    row.replyOutcome==='failed' || (incoming || out) && !!record?.error;
  if (row.passive || row.observed) row.observation=true;
  if (!row.observation) {
    readWaitEvidence(row,assignment?.execution ?? data,record);
    if (ticket && record && !row.hasCancellation && !record.ended) {
      // Mirror ticketStage's person, queued and idle branches, including the
      // human follow-up that makes a blocked report obsolete.
      const report=assignment?.report, disposition=assignment?.execution?.disposition;
      const replied=Array.isArray(record.inputs) && record.inputs.some(input=>input?.kind==='trigger' &&
        (input.human || input.delegated) && !input.context && input.at>report?.at);
      if (record.delivery || record.attention && !record.attention.answeredBy ||
          report?.state==='ready' && !['active','queued'].includes(disposition) ||
          ['blocked','failed'].includes(report?.state) && !replied) row.waitKind='waiting_human';
      else if (record.workerHelp?.waiting && ticketState(record)?.statusLabel==='等待上级补充资料') row.waitKind='waitingMaterialsMs';
      else if (disposition==='queued' || assignment?.state==='pending') row.waitKind='slotWaitMs';
      else if (disposition==='handoff') row.waitKind='handoffWaitMs';
      else if (disposition==='waiting' || report?.state==='waiting' && !row.review) row.waitKind='idle';
    }
  }
  row.measured=!row.observation && (delegation?.at!=null || refs.timeBasis==='source' || refs.sourceAt!=null || detail?.sourceAt!=null ||
    record?.at!=null || record?.ended?.at!=null || !event.endsWith('/snapshot'));
}

const measuredWaits=['slotWaitMs','waitingMaterialsMs','handoffWaitMs'];
function readWaitEvidence(row,execution,record) {
  const {refs,event}=row;
  const read=key=>refs[key] ?? execution?.[key] ?? record?.[key];
  const state=read('state') ?? read('status') ?? read('stage');
  if (read('waitingHuman')===true || read('waitsForPerson')===true ||
      ['waiting_human','awaiting_human','waiting_user','person'].includes(state)) row.waitKind='waiting_human';
  else if (read('waitingSlot')===true || read('waitForSlot')===true || state==='waiting_slot' ||
      /(?:^|\/)slot[-/]wait(?:ing)?(?:\/start)?$/.test(event)) row.waitKind='slotWaitMs';
  else if (read('waitingMaterials')===true || ['waiting_material','waiting_materials','waiting_slot_or_material'].includes(state))
    row.waitKind='waitingMaterialsMs';
  else if (read('waitingChildren')===true || state==='waiting_children') row.waitKind='wait_children';
  else if (state==='idle' || read('waitingHuman')===false || read('waitingMaterials')===false ||
      read('waitingSlot')===false || read('waitingChildren')===false || event==='slot/wait/end') row.waitKind='idle';
  for (const kind of measuredWaits) {
    const duration=read(kind);
    if (Number.isSafeInteger(duration) && duration>0 && row.ms>=duration && !row.waitSpans?.some(span=>span.kind===kind))
      (row.waitSpans ??= []).push({from:row.ms-duration,to:row.ms,kind});
  }
}

// Native sequence, not the time the collector saw the call, determines the
// candidates. Even closed calls and calls with no clock can make a replay
// ambiguous. Legacy events without a sequence use the archive ID instead.
function indexTimelineCalls(db,rows,traceId) {
  const groups=new Map(), lookups=new Map();
  const seq=row=>row.refs.sessionSeq ?? row.nativeSeq;
  const scope=row=>keyOf(row.refs.sessionId,row.refs.sessionId ? null : row.org,row.refs.historyId,
    row.refs.nativeTurn ?? row.nativeTurn,row.pairStep===undefined ? row.refs.toolStep ?? row.refs.step : row.pairStep,
    row.call,seq(row)!=null);
  for (const row of rows.values()) {
    if (row.event!=='tool/result' || !nonempty(row.call)) continue;
    const key=scope(row);
    if (!groups.has(key)) groups.set(key,{first:Infinity,second:Infinity,bySeq:new Map()});
    const {sessionId,historyId,nativeTurn}=row.refs;
    if (sessionId) {
      const fields=[sessionId,row.call,historyId,nativeTurn ?? row.nativeTurn];
      lookups.set(keyOf(...fields),fields);
    }
  }
  function index(row) {
    const group=groups.get(scope(row));
    if (!group) return;
    const n=seq(row) ?? row.id;
    if (n<group.first) { group.second=group.first; group.first=n; }
    else if (n<group.second) group.second=n;
    group.bySeq.set(n,group.bySeq.has(n) ? null : row);
  }
  for (const row of rows.values()) if (row.event==='tool/call') index(row);
  // A relink can leave a competing call on a different trace. Probe only
  // the matching native identifiers, never attach or time another trace.
  if (lookups.size) {
    const other=db.prepare(`SELECT e.id,e.refs,e.detail FROM json_each(?) q
      CROSS JOIN entries e INDEXED BY entries_tool_call
      WHERE e.event='tool/call' AND json_extract(e.refs,'$.sessionId')=json_extract(q.value,'$[0]')
        AND json_extract(e.refs,'$.callId')=json_extract(q.value,'$[1]')
        AND json_extract(e.refs,'$.historyId') IS json_extract(q.value,'$[2]')
        AND json_extract(e.refs,'$.nativeTurn') IS json_extract(q.value,'$[3]') AND e.trace_id<>?`);
    for (const entry of other.iterate(JSON.stringify([...lookups.values()]),traceId)) {
      if (rows.has(entry.id)) continue;
      const refs=JSON.parse(entry.refs), native=parseDetail(entry.detail).sessionEvent;
      index({id:entry.id,refs,call:refs.callId,pairStep:native ? native.data?.step ?? null : undefined,nativeSeq:native?.seq});
    }
  }
  for (const row of rows.values()) {
    if (row.event!=='tool/result' || row.invalid || !nonempty(row.call)) continue;
    const group=groups.get(scope(row)), n=seq(row) ?? row.id, sources=row.sources;
    if (sources!==undefined && (!Array.isArray(sources) || sources.length!==1 ||
        count(sources[0])===null || seq(row)==null || sources[0]>=n)) { row.unverified=true; continue; }
    if (sources===undefined && group.second<n) { row.unverified=true; continue; }
    const source=sources?.[0] ?? group.first;
    if (source<n) row.sourceCall=group.bySeq.get(source);
  }
}

function timelinePair(open,row) {
  const call=row.sourceCall, refs=row.refs;
  if (!call || !open.has(call) || call.invalid ||
      call.tool && row.tool && call.tool!==row.tool ||
      call.refs.ticketId && refs.ticketId && call.refs.ticketId!==refs.ticketId ||
      call.refs.assignmentId && refs.assignmentId && call.refs.assignmentId!==refs.assignmentId ||
      call.delegationId && row.delegationId && call.delegationId!==row.delegationId) return;
  return call;
}

// Lifecycle events are normally on their own trace. They can close a native
// turn in this department, but may not give the work a new unrelated event
// or expose any details of the other trace.
function timelineClocks(db,lane) {
  lane.waitSpans=[];
  // A completed first snapshot may be all that remains of a material pull.
  // Its verified duration gives a start even if we missed the active snapshot.
  const first=lane.rows.find(row=>!row.observation);
  const initialWait=first?.waitSpans?.reduce((earliest,span)=>earliest.from<span.from ? earliest : span);
  if (initialWait) lane.firstWait={id:'wait-'+first.id,ms:initialWait.from,at:isoTime(initialWait.from),
    event:'timeline/wait',role:'runtime',refs:{},waitKind:initialWait.kind};
  const started=lane.rows.find(r=>!r.observation && ['turn/start','job/registered','tool/call'].includes(r.event));
  const stops=started ? db.prepare(`SELECT id,at,refs FROM entries INDEXED BY entries_timeline_stops
    WHERE organization_id=? AND at>=? AND event IN (${processStops}) AND trace_id GLOB 'lifecycle:*'
    ORDER BY at`).all(lane.id,started.at).map(stop=>({...stop,ms:Date.parse(stop.at),refs:JSON.parse(stop.refs),external:true}))
    .filter(stop=>Number.isFinite(stop.ms) && !stop.refs.timeBasis?.startsWith?.('observed')) : [];
  const open=new Map(), reviews=new Set(), boundaries=[], endedTurns=new Map();
  const history=row=>keyOf(row.refs.sessionId,row.refs.historyId);
  const nativeTurn=row=>row.refs.nativeTurn ?? row.nativeTurn;
  const turnKey=row=>keyOf(history(row),nativeTurn(row));
  for (const row of lane.rows) if (row.event==='turn/end' && !row.observation) endedTurns.set(turnKey(row),row.ms);
  const interrupt=(key,at,processStop=false)=>{
    const turn=open.get(key);
    open.delete(key);
    if (!turn) return;
    const marker={id:turn.last.id,ms:at,at:isoTime(at),event:'timeline/interrupted',refs:turn.start.refs,
      missingEnd:true,interrupted:true,inferredEnd:true,processStop,role:turn.start.role};
    boundaries.push(marker);
  };
  const events=stops.length ? [...lane.rows,...stops].sort(chronological) : lane.rows;
  for (const row of events) {
    if (row.observation) continue;
    const {event,refs}=row;
    if (row.waitSpans) lane.waitSpans.push(...row.waitSpans);
    if (row.external || processStopEvents.has(event)) {
      for (const [key,{start}] of open) {
        if (refs.pid!=null && start.refs.pid!=null && start.refs.pid!==refs.pid ||
            refs.generation!=null && start.refs.generation!=null && start.refs.generation!==refs.generation) continue;
        interrupt(key,row.ms,true);
      }
      if (row.external) boundaries.push({...row,event:'timeline/process-stop',processStop:true});
      continue;
    }
    const key=history(row), turn=open.get(key);
    if (row.role==='router' && (refs.reviewRelay || refs.stage==='result_review' ||
        refs.attribution?.role==='review' || row.tool==='orchestrator_result_review')) reviews.add(turnKey(row));
    if (event===ticketEvent && (terminal(row.outcome) || row.waitKind)) {
      for (const [id,active] of open) {
        if (active.start.refs.ticketId && row.ticketId && row.ticketId!==active.start.refs.ticketId) continue;
        if (endedTurns.get(turnKey(active.start))>=row.ms) continue;
        interrupt(id,active.last.ms);
      }
    } else if (event==='turn/start') {
      // Another start in this history cannot time the missing end. The last
      // confirmed activity is the only safe bound across a restart gap.
      if (turn) interrupt(key,turn.last.ms);
      open.set(key,{start:row,last:row});
      if (refs.missingEnd || refs.interrupted) interrupt(key,row.ms);
    } else if (turn && (nativeTurn(row)==null || nativeTurn(turn.start)==null || nativeTurn(row)===nativeTurn(turn.start))) {
      if (event==='turn/end') open.delete(key);
      else if (event==='session/end-seed' || refs.interrupted || refs.missingEnd) interrupt(key,row.ms);
      else if (/^(?:assistant|user|request|job|tool|step)\//.test(event)) turn.last=row;
    }
  }
  if (reviews.size) for (const row of lane.rows) {
    if (row.role==='router' && nativeTurn(row)!=null && reviews.has(turnKey(row))) row.review=true;
  }
  if (boundaries.length) {
    lane.actions=lane.actions.concat(boundaries).sort(chronological);
    lane.interruptions=boundaries.filter(row=>row.missingEnd);
  }
}

// Match only within the recorded history and turn. Jobs can outlive their
// starting turn. A turn closer cancels a pending call without timing it.
function timelineActivity(lane) {
  const calls = new Set(), jobs = new Map(), steps = new Map();
  const spans = lane.spans = [];
  let hasErrors=false;
  const admitted=lane.actions.some(row=>row.activeAssignment && !row.error);
  // A backfilled attempt without a source clock cannot postdate verified
  // execution just because the collector encountered it later.
  const executing=lane.actions.some(row=>!row.observation && !row.error &&
    (row.event===ticketEvent && row.outcome==='running' || row.role==='worker' && row.event==='tool/call'));
  for (const row of lane.actions) {
    const {event,refs,ms} = row;
    if (!row.observation && (event==='timeline/process-stop' || processStopEvents.has(event))) {
      const activeAtStop=call=>(refs.pid==null || call.refs.pid==null || call.refs.pid===refs.pid) &&
        (refs.generation==null || call.refs.generation==null || call.refs.generation===refs.generation);
      for (const call of calls) if (activeAtStop(call)) { calls.delete(call); row.closures=(row.closures || 0)+1; }
      for (const [key,job] of jobs) if (activeAtStop(job)) { jobs.delete(key); row.closures=(row.closures || 0)+1; }
      if (row.external && row.closures) lane.interruptions.push({...row,interrupted:true,missingEnd:true,inferredEnd:true});
      if (row.external) continue;
    }
    if (row.error) hasErrors=true;
    // An attached router turn belongs to another history. Its end must
    // never close a worker turn or override a successful later admission.
    if (row.routing) {
      const proof=row.routing;
      if (proof.terminal && !proof.attempt && !proof.recovered && !proof.superseded &&
          !(admitted && proof.candidate) && !(row.observed && executing && !proof.ticket))
        lane.routingFailed=true;
      continue;
    }
    if (row.observed && !event.endsWith('/snapshot')) continue;
    if (lane.routingFailed && !row.error && (row.applied || row.activeAssignment || row.outcome==='running' ||
        row.outcome==='completed' || !row.observation && (event==='tool/call' || event==='step/start' ||
        event==='job/registered' || event==='assistant/message' || event==='turn/start' && row.role==='worker')))
      lane.routingFailed=false;
    if (event==='assistant/message' && !refs.modelUsage && row.stepTime==null) continue;
    if (event==='step/start' && row.stepTime==null) { lane.turn=null; continue; }
    if (event==='step/end' && row.stepTime==null || event==='request/context' || event==='request/header') continue;
    const turn = refs.nativeTurn ?? row.nativeTurn ?? refs.modelUsage?.turn;
    const step = row.step ?? refs.modelUsage?.step;
    const position = step==null ? null : keyOf(refs.sessionId,refs.historyId,turn,step);
    const reliable = refs.timeBasis!=='observed-fallback' && !refs.restored;
    if (event==='step/start' && position && reliable && row.stepTime===ms) {
      steps.set(position,steps.has(position) ? null : row);
    } else if (requests.has(event) && reliable) {
      const usage = refs.modelUsage, start = steps.get(position);
      let from = count(usage?.firstChunkTime), to = count(usage?.finishTime);
      if (from===null || to===null || from>to || to>ms) {
        from = event==='assistant/message' && start && start.refs.sessionSeq<refs.sessionSeq ? start.ms : null;
        to = ms;
      }
      if (from!==null && from<to) spans.push({from,to,kind:'modelMs'});
      steps.delete(position);
    } else if (event==='step/end') steps.delete(position);
    else if (event==='tool/call') calls.add(row);
    else if (event==='tool/result') {
      const call=timelinePair(calls,row);
      // A legacy error without its original call can still be resolved by
      // independent completion evidence. Never accept an unpaired success.
      if (!call) row.unverified ||= !row.error || refs.sessionSeq!=null || row.nativeSeq!=null;
      else {
        calls.delete(call);
        row.pairedCall=call;
        if (reliable && !call.refs.restored && call.ms<ms) spans.push({from:call.ms,to:ms,kind:'toolMs'});
        row.tool ??= call.tool;
        row.reportState ??= call.reportState;
        if (row.tool==='orchestrator_report') {
          row.blocked ||= call.blocked || call.error || !!call.reportIds && conflictingReportIds(row,call.reportIds);
          if (row.reportState==='failed') row.error=hasErrors=true;
          if (!row.error) row.unverified ||= !row.validReport || !!row.blocked;
        }
        row.ticketId ??= call.refs.ticketId;
        row.assignmentId ??= call.refs.assignmentId;
        row.delegationId ??= call.delegationId;
        row.closures=1;
      }
    } else if (event==='turn/end' || event==='session/end-seed' || row.missingEnd) {
      for (const call of calls) {
        if (call.refs.sessionId!==refs.sessionId || call.refs.historyId!==refs.historyId ||
            turn!=null && (call.refs.nativeTurn ?? call.nativeTurn)!==turn) continue;
        row.closures++;
        calls.delete(call);
      }
      for (const [key,start] of steps) if (!start || start.refs.historyId===refs.historyId &&
        start.refs.sessionId===refs.sessionId && (turn==null || start.refs.nativeTurn===turn)) steps.delete(key);
      if (row.processStop) {
        for (const [key,job] of jobs) if (job.refs.historyId===refs.historyId && job.refs.sessionId===refs.sessionId) {
          jobs.delete(key);
          row.closures++;
        }
      }
    } else if (event==='job/registered') jobs.set(keyOf(refs.sessionId,refs.historyId,row.call ?? row.id),row);
    else if (event==='job/settled' && row.call!=null && jobs.delete(keyOf(refs.sessionId,refs.historyId,row.call)))
      row.closures=1;

    if (row.waitKind==='waiting_human' && !terminal(row.outcome)) row.outcome='waiting';
    if (lane.state==='waiting' && !row.observation && ['turn/start','user/message','tool/call'].includes(event)) lane.state='running';
    if (row.outcome && (!terminal(lane.state) || terminal(row.outcome) || event===ticketEvent)) lane.state=row.outcome;
    if (row.turnOutcome) lane.turn=row.turnOutcome;
    else if (event==='turn/start' || event==='step/start' || event==='tool/call' || event==='user/message') lane.turn=null;
  }
  const open=[...jobs.values(),...calls];
  lane.open=open.sort(chronological)[0];
  lane.status = lane.open && !terminal(lane.state) ? 'running' : lane.state ?? lane.turn ?? 'running';
  if (!terminal(lane.state) && lane.routingFailed) lane.status='failed';
  if (hasErrors) timelineRecovery(lane);
}

// A department may execute several unrelated assignments at once. Only a
// matching retry or the clean end of the same assignment proves recovery.
function timelineRecovery(lane) {
  const successes=new Map(), completions=new Set();
  const remember=(key,start)=>{
    if (key && (!successes.has(key) || chronological(start,successes.get(key))>0)) successes.set(key,start);
  };
  for (let i=lane.rows.length-1;i>=0;i--) {
    const row=lane.rows[i], r=row.refs, tool=row.event==='tool/result';
    if (row.unverified) {
      if (row.error) row.recovered=false;
      continue;
    }
    const ticket=row.ticketId ?? r.ticketId, assignment=row.assignmentId ?? r.assignmentId;
    const delegation=row.delegationId ?? r.delegationId;
    const scope=keyOf(ticket,assignment,delegation,r.sessionId,r.historyId,r.nativeTurn ?? row.nativeTurn);
    const identity=r.retryOf ?? r.retryId ?? row.tool ?? row.call;
    const retryKey=identity && keyOf(scope,identity);
    const step=r.step ?? row.step ?? row.nativeStep ?? r.modelUsage?.step;
    const stepKey=step!=null && keyOf(scope,'step',step);
    const completion=ticket && keyOf(ticket,assignment,delegation);
    const scopedCompletion=ticket && keyOf(ticket,assignment,delegation,r.sessionId,r.historyId);
    if (row.error) {
      const retry=successes.get(tool ? retryKey : stepKey);
      const after=retry && chronological(retry,row)>0 &&
        (r.sessionSeq==null || retry.refs.sessionSeq==null || retry.refs.sessionSeq>r.sessionSeq);
      row.recovered=!!(!row.observed && !r.fatal && !row.fatal && (tool || row.event==='step/end' || row.event==='step/start') &&
        (completion && (completions.has(completion) || completions.has(scopedCompletion)) ||
          (ticket || assignment || r.sessionId || r.historyId || delegation) &&
          after));
      continue;
    }
    if (row.level!=='info' || row.observed) continue;
    if (row.outcome==='completed' && row.event===ticketEvent && completion)
      completions.add(r.sessionId || r.historyId ? scopedCompletion : completion);
    if (tool && row.pairedCall) {
      remember(retryKey,row.pairedCall);
      remember(stepKey,row.pairedCall);
    }
  }
}

// Outbound and inbound snapshots describe one dispatch. Group by the real
// delegation identity before considering observation order or child reports.
function timelineFlow(rows, byOrg, root, transfers) {
  // Preparation can have its own conversation and a normal turn stop, even
  // before the parent's side of the submit has been linked into this trace.
  for (const lane of byOrg.values()) if (lane.turn==='completed' && !lane.state && !lane.routingFailed &&
      lane.rows.some(row=>row.link?.incoming && row.link.submit)) lane.status='running';
  if (byOrg.size===1) {
    const lane=byOrg.get(root);
    lane.depth=0;
    lane.parent=null;
    return {ordered:[lane],handoffs:[]};
  }
  const links = new Map(), senders = new Map(), recipients = new Map();
  // Bind the child ticket before inspecting any terminal rows. The parent's
  // outbound binding takes precedence over a conflicting child observation.
  const byTicket=new Map(), byDelegation=new Map();
  for (const row of rows) {
    const link=row.link;
    const ticket=link?.outbound ? row.childTicket : row.ticketId;
    if (row.delegationId && ticket && (link?.outbound || link?.incoming ||
        row.event===ticketEvent && !terminal(row.outcome) && !row.report)) {
      const child=link?.child ?? row.org, key=keyOf(child,row.delegationId), alias=keyOf(child,ticket);
      const priority=link?.outbound ? 3 : link?.incoming ? 2 : 1;
      const previous=byDelegation.get(key);
      if (!previous || priority>previous.priority) byDelegation.set(key,{ticket,priority});
      byTicket.set(alias,byTicket.has(alias) && byTicket.get(alias)!==row.delegationId ? null : row.delegationId);
    }
    if (!link) continue;
    if (link.key && link.outbound) senders.set(link.key,row.org);
    if (link.key && link.incoming) recipients.set(link.key,row.org);
    if (link.child && link.parent && link.child!==root && link.child!==link.parent &&
        byOrg.has(link.child) && byOrg.has(link.parent)) byOrg.get(link.child).parent ??= link.parent;
  }
  // Keep an untimed relationship when no source clock is available. A
  // subsequent observation of the same submit may supply the missing clock.
  const earliest=(prior,row)=>!prior || prior.observation && !row.observation ||
    !prior.observation && !row.observation && chronological(row,prior)<0 ? row : prior;
  let lastParent,unbound;
  for (const row of rows) {
    const link=row.link;
    if (link?.outbound || row.event==='core/decision/snapshot') lastParent=row.org;
    if (!link) continue;
    const child = link.child ?? recipients.get(link.key);
    if (!child && link.outbound && !link.key && !link.response) unbound=row;
    const lane = byOrg.get(child);
    const parent = link.parent ?? senders.get(link.key) ?? lane?.parent ??
      (link.incoming && lastParent!==child ? lastParent : undefined) ?? root;
    if (!lane || child===parent || child===root || !byOrg.has(parent)) continue;
    lane.parent ??= parent;
    if (parent!==lane.parent || !link.submit) continue;
    const ticket=link.outbound ? row.childTicket : link.incoming ? row.ticketId : undefined;
    const delegation=link.key ?? (ticket ? byTicket.get(keyOf(child,ticket)) : undefined);
    const bound=delegation && byDelegation.get(keyOf(child,delegation))?.ticket;
    if (ticket && bound && ticket!==bound) continue;
    const key=keyOf(parent,child,delegation,delegation ? null : ticket);
    let edge=links.get(key);
    if (!edge) {
      edge={parent,child,key:delegation,ticket:bound ?? ticket};
      links.set(key,edge);
    }
    // The same submit clock can recur on later snapshots during cleanup.
    // A stop or retry in progress takes precedence over a stale result.
    if (link.outbound && (!edge.outbound || row.id>edge.outbound.id)) edge.outbound=row;
    if (link.response) {
      edge.reply=earliest(edge.reply,row);
      if (row.dispatch) edge.out=earliest(edge.out,row.dispatch);
    } else if (link.outbound || row.org===parent) edge.out=earliest(edge.out,row);
    else if (link.incoming || !terminal(row.outcome) && !row.report) {
      edge.in=earliest(edge.in,row.dispatch ?? row);
      if (link.incoming && unbound?.org===parent) {
        edge.out ??= unbound;
        unbound=undefined;
      }
    }
  }

  const ordered=[], visited=new Set();
  for (const lane of byOrg.values()) if (lane.parent) byOrg.get(lane.parent).children.push(lane);
  // Break inconsistent historical cycles and keep disconnected lanes visible.
  const roots=[...byOrg.values()].filter(lane=>!lane.parent);
  for (const first of [byOrg.get(root),...roots,...byOrg.values()]) {
    const stack=[[first,null,0]];
    while (stack.length) {
      const [lane,parent,depth]=stack.pop();
      if (visited.has(lane.id)) continue;
      visited.add(lane.id);
      lane.parent=parent;
      lane.depth=depth;
      ordered.push(lane);
      for (let i=lane.children.length-1;i>=0;i--) stack.push([lane.children[i],lane.id,depth+1]);
    }
  }
  const handoffs=[], pendingChildren=new Set(), dispatches=new Map(), bindings=new Map();
  for (const edge of links.values()) {
    if (!edge.out && !edge.in) {
      if (!edge.reply) continue;
      edge.out={id:edge.reply.id,observation:true};
    }
    edge.sent=edge.out && !edge.out.observation ? edge.out : edge.in ?? edge.out;
    if (edge.key || !edge.ticket) dispatches.set(keyOf(edge.child,edge.key),edge);
    if (edge.ticket) {
      const key=keyOf(edge.child,edge.ticket);
      bindings.set(key,bindings.has(key) ? null : edge);
    }
  }
  for (const row of rows) {
    if (row.routing || row.event===outgoingEvent || row.observation && row.event!==ticketEvent && row.event!==incomingEvent) continue;
    const ticket=row.ticketId ?? row.refs.ticketId;
    if (row.refs.ticketId && row.refs.ticketId!==ticket) continue;
    let edge=dispatches.get(keyOf(row.org,row.delegationId));
    if (!row.delegationId && ticket) {
      const key=keyOf(row.org,ticket);
      if (bindings.has(key)) edge=bindings.get(key);
      // For old records with neither ID on the dispatch, require independent
      // child activity and a report for that same ticket within this work.
      else if (edge && !edge.ticket && (edge.sent.observation || row.ms>=edge.sent.ms)) {
        if (row.event!=='tool/call' && row.event!=='tool/result') continue;
        if (row.tool!=='orchestrator_report') {
          edge.activeTicket=edge.activeTicket===undefined || edge.activeTicket===ticket ? ticket : null;
          continue;
        }
        if (edge.activeTicket!==ticket && !row.pairedCall) continue;
        edge.ticket=ticket;
        bindings.set(key,edge);
      } else continue;
    }
    if (!edge || edge.ticket && (ticket && ticket!==edge.ticket || !ticket && !row.delegationId) ||
        !edge.sent.observation && !row.observation && row.ms<edge.sent.ms) continue;
    if (row.event===ticketEvent) {
      if (row.hasCancellation) edge.cancellationStatus=row.outcome;
      edge.ticketHeld=row.held || !!edge.cancellationStatus;
      if (row.held) edge.result=undefined;
    }
    if (edge.ticketHeld) continue;
    const finished=terminal(row.outcome) || row.report ||
      row.event==='tool/result' && row.tool==='orchestrator_report' && row.pairedCall && row.validReport && !row.error &&
        !row.unverified && !row.blocked && row.level==='info';
    if (finished) edge.result=earliest(edge.result,row);
  }
  for (const edge of links.values()) {
    const parent=byOrg.get(edge.parent), child=byOrg.get(edge.child);
    if (child.parent!==parent.id) continue;
    const {sent}=edge;
    const held=edge.ticketHeld || edge.outbound?.link.held;
    const result=held ? undefined : edge.result;
    const start=sent && !sent.observation ? sent.ms : -Infinity;
    // Never time a transfer to an arbitrary later activity or collection.
    const transfer=(from,to)=>{
      const span={from,to,kind:'handoffWaitMs'};
      parent.waitSpans.push(span);
      transfers.push({from,to,kind:'handoffMs'});
    };
    if (edge.out?.measured && edge.in?.measured && edge.in.event===incomingEvent && edge.in.ms>start)
      transfer(start,edge.in.ms);
    if (!sent && !edge.reply) continue;
    const returned = held ? undefined : result ? earliest(edge.reply,result) : edge.reply;
    if (sent && !returned) {
      parent.waiting=true;
      if (edge.cancellationStatus) child.status=edge.cancellationStatus;
      else if (!child.routingFailed) pendingChildren.add(child);
    }
    if (result?.measured && edge.reply?.measured && edge.reply.ms>result.ms)
      transfer(result.ms,edge.reply.ms);
    const emit=(row,back)=>{
      const handoff={id:'ho-'+(back?'return-':'dispatch-')+(sent?.id ?? row.id),kind:back?'return':'dispatch',
        fromLaneId:back?child.id:parent.id,toLaneId:back?parent.id:child.id,at:row.observation?null:row.at,label:back?'交回结果':'派发任务'};
      handoffs.push(handoff);
      if (!row.observation && (back || !returned?.observation))
        parent.markers.push({id:row.id,ms:row.ms,at:row.at,handoff,back,sent:!!sent && !sent.observation});
      if (back && (!terminal(child.status) || !terminal(child.state)) &&
          (row.observation || row.ms>=(child.rows.findLast(item=>!item.observation)?.ms ?? -Infinity))) {
        const outcome=row.replyOutcome ?? row.outcome;
        if (terminal(outcome)) child.status=outcome;
      }
    };
    if (sent) emit(sent,false);
    if (returned && (returned.observation || returned.ms>=start)) emit(returned,true);
  }
  for (const child of pendingChildren) child.status='running';
  for (const lane of ordered) {
    lane.markers.sort(chronological);
    let pending=0, first;
    for (const m of lane.markers) {
      if (m.back) { if (m.sent) pending--; }
      else {
        if (pending>0) first.label=m.handoff.label='并行派发';
        else first=m.handoff;
        pending++;
      }
    }
    if (lane.waiting && !terminal(lane.state) && !lane.routingFailed) lane.status=lane.open ? 'running' : 'waiting';
  }
  handoffs.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  return {ordered,handoffs};
}

function timelineStage(row,review) {
  const {event,role}=row;
  if (row.review || row.refs.reviewRelay || ['review','result_review'].includes(row.refs.stage) ||
      event==='gateway/events/snapshot' || ['orchestrator_report','orchestrator_result_review'].includes(row.tool)) return 'review';
  if (review && role==='router' && event!==outgoingEvent && event!=='core/decision/snapshot') return 'review';
  if (event===outgoingEvent || role==='router' || event==='core/decision/snapshot') return 'route';
  if (event===incomingEvent || role==='jarvis' || role==='gateway' || event==='gateway/command/snapshot' ||
      event==='core/trigger/snapshot' || event==='core/disposition/snapshot') return 'intake';
  return /^(?:turn|step|job|assistant|user|request|tool|core)\//.test(event) ? 'work' : 'idle';
}

function timelineSummary(row) {
  const {event,summary}=row;
  if (row.error) return timelineText(summary!==event ? summary : null,'执行时出错，请查看相关日志');
  if (event==='tool/result' && row.unverified) return row.blocked ? '正在等待处理' : '结果尚未确认';
  if (event==='tool/result') return row.tool==='orchestrator_report' ? '已提交结果' : '工具已返回结果';
  if (event==='job/settled') return '后台任务已结束';
  if (event==='tool/call' || event==='job/registered') return timelineText(row.jobLabel ?? (summary!==event ? summary : null),'正在执行命令');
  if (row.outcome && terminal(row.outcome)) return healthLabels[row.outcome];
  if (event===outgoingEvent) return '已向下级交办任务';
  if (event===incomingEvent) return '已收到上级交办的任务';
  return timelineText(row.taskTitle ?? summary,'正在处理');
}

function addUsage(target,row) {
  if (row.usageStatus==='overflow') target.verifiedTotalTokens=null;
  if (row.usageStatus==='missing') target.missingUsageRequests++;
  if (row.usageStatus!=='counted' || count(row.tokens)===null) return;
  target.verifiedRequests++;
  if (target.verifiedTotalTokens!==null) target.verifiedTotalTokens=count(target.verifiedTotalTokens+row.tokens);
}
const usageTotals=()=>({verifiedRequests:0,verifiedTotalTokens:0,missingUsageRequests:0});

// Sweep interval boundaries once. Concurrent calls count as wall time once,
// with measured tool time taking precedence over overlapping model streams.
function timelineDurations(spans,from,to,segments) {
  const points=[], active={toolMs:0,modelMs:0,handoffMs:0}, totals={...active};
  if (segments?.length===1 && spans.every((span,i)=>!i || spans[i-1].to<=span.from)) {
    for (const {from:start,to:end,kind} of spans)
      totals[kind]+=Math.max(0,Math.min(to,end)-Math.max(from,start));
    segments[0].modelMs=totals.modelMs;
    segments[0].toolMs=totals.toolMs;
    return totals;
  }
  for (const span of spans) {
    const start=Math.max(from,span.from), end=Math.min(to,span.to);
    if (start<end) points.push({ms:start,kind:span.kind,n:1},{ms:end,kind:span.kind,n:-1});
  }
  points.sort((a,b)=>a.ms-b.ms);
  let cursor=from, index=0;
  for (const point of points) {
    const field=active.toolMs ? 'toolMs' : active.modelMs ? 'modelMs' : active.handoffMs ? 'handoffMs' : null;
    if (field && point.ms>cursor) {
      totals[field]+=point.ms-cursor;
      while (segments && cursor<point.ms && index<segments.length) {
        const s=segments[index], end=Math.min(point.ms,s.end);
        if (end>cursor) s[field]+=end-cursor;
        if (end===s.end) index++;
        cursor=Math.max(cursor,end);
      }
    }
    active[point.kind]+=point.n;
    cursor=point.ms;
  }
  return totals;
}

const clockBuckets=['toolMs','modelMs','executingMs','reviewMs','routingMs','intakeMs',
  'slotWaitMs','waitingMaterialsMs','handoffWaitMs','waitingHumanMs','waitingChildrenMs','idleMs','unclassifiedMs'];
const stateBuckets={intake:'intakeMs',routing:'routingMs',review:'reviewMs',executing:'executingMs',
  waiting_human:'waitingHumanMs',waiting_children:'waitingChildrenMs',waiting_slot_or_material:'waitingMaterialsMs',idle:'idleMs'};

// A sweep first within each department and then across departments. Productive
// work wins over a simultaneous wait elsewhere. Within a lane a measured
// transfer replaces inferred phase time. A tool and its enclosing model step
// are charged only once. Error markers never enter this sweep.
export function computeTimelineStates({segments,spans=[],from,to}) {
  const points=[], result=[], active=new Map();
  function add(start,end,state,activity,priority) {
    start=Math.max(from,start);
    end=Math.min(to,end);
    if (!(start<end)) return;
    const item={state,activity,priority};
    points.push({ms:start,item,change:1},{ms:end,item,change:-1});
  }
  for (const s of segments) {
    const state=s.state ?? timelineState[s.kind] ?? s.kind;
    const activity=s.activity ?? stateBuckets[state];
    const priority=clockBuckets.indexOf(activity);
    if (priority<0 || !Object.hasOwn(stateBuckets,state)) continue;
    add(s.from ?? Date.parse(s.startedAt),s.to ?? Date.parse(s.endedAt),state,activity,priority);
  }
  for (const {from:start,to:end,kind} of spans) {
    if (kind==='toolMs' || kind==='modelMs') add(start,end,null,kind,kind==='toolMs' ? -5 : -4);
    if (measuredWaits.includes(kind)) add(start,end,'waiting_slot_or_material',kind,measuredWaits.indexOf(kind)-3);
  }
  // Fixed priorities keep each boundary O(1) even for deeply overlapping spans.
  points.push({ms:to,change:0});
  points.sort((a,b)=>a.ms-b.ms);
  let cursor=from;
  for (const {ms,item,change} of points) {
    if (ms>cursor) {
      let state,activity;
      for (let rank=-5;rank<clockBuckets.length;rank++) {
        const first=active.get(rank)?.values().next().value;
        if (!first) continue;
        activity ??= first.activity;
        state=first.state;
        if (state) break;
      }
      if (['modelMs','toolMs'].includes(activity) && !productiveStates.has(state)) state='executing';
      state ??= 'idle';
      activity ??= 'unclassifiedMs';
      const previous=result.at(-1);
      if (previous?.state===state && previous.activity===activity) previous.to=ms;
      else result.push({from:cursor,to:ms,state,activity,isWorking:productiveStates.has(state)});
      cursor=ms;
    }
    if (change===1) {
      if (!active.has(item.priority)) active.set(item.priority,new Set());
      active.get(item.priority).add(item);
    } else if (change===-1) active.get(item.priority).delete(item);
  }
  return result;
}

// Round at boundaries rather than rounding each share independently. The last
// boundary is exactly the elapsed duration, including unknown and idle time.
function clockPercentages(durations,totalDurationMs) {
  let elapsed=0,prior=0;
  return Object.fromEntries(Object.entries(durations).map(([key,ms])=>{
    elapsed+=ms;
    const current=totalDurationMs ? Math.round(elapsed / totalDurationMs * 100) : 0;
    const percent=current-prior;
    prior=current;
    return [key,percent];
  }));
}

export function computeWallClockBuckets(input) {
  const intervals=computeTimelineStates(input);
  const states=Object.fromEntries(Object.keys(stateBuckets).map(state=>[state,0]));
  const buckets=Object.fromEntries(clockBuckets.map(name=>[name,0]));
  for (const {from,to,state,activity} of intervals) {
    states[state]+=to-from;
    buckets[activity]+=to-from;
  }
  const totalDurationMs=input.to-input.from;
  return {totalDurationMs,states,buckets,percentages:clockPercentages(buckets,totalDurationMs),
    statePercentages:clockPercentages(states,totalDurationMs),intervals};
}

function timelineLane(lane,until,breakdown,activity) {
  const {rows,id,status}=lane;
  const events=lane.markers.length || lane.interruptions?.length || lane.firstWait ?
    [...rows,...lane.markers,...(lane.interruptions ?? []),...(lane.firstWait?[lane.firstWait]:[])].sort(chronological) : rows;
  const initial=events.find(row=>!row.observation);
  const timed=lane.firstDispatch && (!initial || lane.firstDispatch.ms<initial.ms) ? lane.firstDispatch : initial;
  // Untimed lanes still carry errors and usage, but have no execution bounds.
  const first=timed ?? {id:events[0].id,at:null,ms:0},last=events.findLast(row=>!row.observation) ?? first;
  const closed=!timed || terminal(status) || until.closed;
  const end=closed ? last.ms : Math.max(until.ms,last.ms);
  const segments=[], usage=usageTotals();
  let segment, pending=0, busy=0, review=false, errorCount=0, recoveredErrorCount=0;
  let previousCommand, previousLabel;
  const errorStates={recovered:0,superseded:0,awaiting_human:0,unresolved:0};
  function enter(kind,role,row,activity) {
    if (segment?.kind===kind && segment.activity===activity && !segment.interrupted) {
      if (role) {
        segment._roles.add(role);
        if (segment._roles.size>1) segment.role='runtime';
      }
      return;
    }
    if (segment) segment.end=Math.min(end,row.ms);
    const state=timelineState[kind] ?? kind;
    segment={id:'seg-'+id+'-'+row.id+'-'+kind,kind,state,activity,isWorking:productiveStates.has(state),
      label:timelineLabels[state],role,startedAt:row.at,
      end,active:false,stepCount:0,toolCallCount:0,modelMs:0,toolMs:0,...usageTotals(),errorCount:0,
      recoveredErrorCount:0,summary:timelineLabels[state],milestones:[],errors:[],
      _roles:new Set(role ? [role] : [])};
    segments.push(segment);
  }
  if (timed && timed!==initial) enter(timelineStage(timed,false),timed.role,timed);
  for (const row of events) {
    if (row.observation) {
      if (!row.error && !row.usageStatus && (timed || segment)) continue;
      if (!segment) enter('intake','runtime',first);
    }
    if (row.missingEnd) {
      busy=Math.max(0,busy-(row.closures ?? 0));
      if (segment && segment.isWorking) {
        segment.interrupted=segment.missingEnd=segment.inferredEnd=true;
        if (!busy && row.ms<end) enter(pending?'wait_children':'idle','runtime',row);
      }
      continue;
    }
    if (row.handoff) {
      if (row.back) {
        if (row.sent) pending--;
        if (!pending || !segment) { review=true; enter('review','runtime',row); }
      } else {
        pending++;
        if (!busy) enter('wait_children','runtime',row);
      }
      segment.milestones.push({id:row.id,at:row.at,kind:'handoff',label:row.handoff.label});
      if (!busy) segment.summary=pending?'正在等待下级交回结果':'已收到下级的结果';
      continue;
    }
    const {event,role}=row;
    if (!row.observation) {
      if (event==='tool/call' || event==='job/registered') busy++;
      if (row.closures) busy=Math.max(0,busy-row.closures);
    }
    const silent=event==='request/header' || event==='request/context' || event==='system/message' || processStopEvents.has(event) ||
      event==='developer/message' || event==='step/end' || event==='turn/end' || event==='session/end-seed';
    const turnEnd=event==='turn/end' || event==='session/end-seed' || processStopEvents.has(event);
    if (segment && silent && !turnEnd && !row.error && !pending && !row.usageStatus && !row.waitKind) continue;
    const internalPromptNoise=!row.error && event==='user/message' && typeof row.summary==='string' &&
      /^(?:<system-reminder>|Current runtime context\.|Time sampled while preparing |\{"(?:inlineCardComplete|ticket_id|kind)":)/i.test(row.summary.trim());
    const stateSnapshotOnly=(event===ticketEvent && !row.review ||
      event==='core/trigger/snapshot' || event==='core/disposition/snapshot') && !row.error;
    if (event==='core/decision/snapshot' || event===outgoingEvent) review=false;
    if (!row.observation && row.waitKind && !terminal(row.outcome)) {
      if (measuredWaits.includes(row.waitKind)) enter('waiting_slot_or_material','runtime',row,row.waitKind);
      else enter(row.waitKind,'runtime',row);
    } else if (!row.observation && (!segment || !row.error && !silent && (!stateSnapshotOnly ||
        !segment.isWorking && row.activeAssignment && row.outcome==='running') && !internalPromptNoise && !(busy && event===outgoingEvent) &&
        !(pending && (event===outgoingEvent || row.outcome==='waiting')))) {
      const kind=timelineStage(row,review);
      enter(kind,Object.hasOwn(stageNames,role)?role:'runtime',row,kind==='idle'?'unclassifiedMs':undefined);
    }
    if (event==='step/start') segment.stepCount++;
    if (event==='tool/call') segment.toolCallCount++;
    if (row.usageStatus) {
      addUsage(segment,row);
      addUsage(usage,row);
      addUsage(breakdown,row);
    }
    if (row.observation && !row.error) continue;
    if (row.error) {
      segment._roles.add(Object.hasOwn(stageNames,role)?role:'runtime');
      if (segment._roles.size>1) segment.role='runtime';
    }
    if (row.error || !silent && !internalPromptNoise && (entryEvents.has(event) || event==='tool/call' || event==='tool/result' ||
        event==='assistant/message' && row.summary!==event || event==='core/decision/snapshot' ||
        event==='job/registered' || event==='job/settled' || event==='gateway/events/snapshot')) {
      let label;
      if (event==='tool/call' && !row.error) {
        if (row.summary!==previousCommand) {
          previousCommand=row.summary;
          previousLabel=timelineSummary(row);
        }
        label=previousLabel;
      } else label=timelineSummary(row);
      segment.summary=label;
      const kind=row.error?'error':row.outcome==='completed' || row.report || event==='tool/result' ||
        event==='job/settled' ? 'result':'action';
      const milestone={id:row.id,at:row.observed ? null : row.at,kind,label};
      segment.milestones.push(milestone);
      if (row.error) {
        const recoveryState=row.recoveryState && row.recoveryState!=='unresolved'
          ? row.recoveryState : row.recovered ? 'recovered' : 'unresolved';
        errorStates[recoveryState]++;
        milestone.recoveryState=recoveryState;
        milestone.recovered=row.recovered;
        segment.errors.push({id:row.id,at:milestone.at,summary:label,recovered:row.recovered,recoveryState});
        segment.errorCount++;
        errorCount++;
        if (row.recovered) { segment.recoveredErrorCount++; recoveredErrorCount++; }
      }
    }
    if (!row.observation && turnEnd && segment.isWorking) {
      if (row.interrupted || processStopEvents.has(event)) segment.interrupted=true;
      if (row.ms<end && !busy) enter(pending?'wait_children':'idle','runtime',row);
      review=false;
    }
    if (!row.observation && pending && !busy && segment.isWorking &&
        (turnEnd || event==='step/end' || event==='tool/result' || event==='job/settled'))
      enter('wait_children','runtime',row);
  }
  segment.active=!closed;
  const durations=timelineDurations(lane.spans,first.ms,end,segments);
  if (until.single) Object.assign(breakdown,durations);
  for (const s of segments) {
    const start=timed ? Date.parse(s.startedAt) : 0;
    s.end=Math.max(start,Math.min(end,s.end));
    s.endedAt=timed ? isoTime(s.end) : null;
    s.durationMs=s.end-start;
    delete s.end;
    delete s._roles;
  }
  const wallClock=computeWallClockBuckets({from:first.ms,to:end,segments,spans:[...lane.spans,...lane.waitSpans]});
  for (const interval of wallClock.intervals) if (interval.isWorking)
    activity.push([interval.from,1],[interval.to,-1]);
  const waitingHuman=!closed && segment.state==='waiting_human';
  const isWorking=!closed && segment.isWorking && !segment.interrupted;
  return {id,organizationId:id,organizationName:lane.name,depth:lane.depth,parentLaneId:lane.parent,
    status:waitingHuman?'waiting':status,startedAt:first.at,endedAt:closed?last.at:null,durationMs:end-first.ms,lastActivityAt:last.at,
    waitingHuman,isWorking,wallClock,errorStates,
    currentAction:terminal(status)?healthLabels[status]:lane.open?timelineSummary(lane.open):segment.summary,
    errorCount,recoveredErrorCount,...usage,segments};
}

// Cache one immutable set of observations for polling. Local writes and
// other SQLite connections both invalidate it. Never publish a transaction's
// speculative view, and always recompute the live clock and health.
function timelineSnapshot(store,traceId,cacheable) {
  const version=cacheable && store.db.prepare('SELECT total_changes() AS writes,data_version AS version FROM pragma_data_version').get();
  const prior=store.timelineCache;
  if (version && prior?.traceId===traceId && prior.writes===version.writes && prior.version===version.version)
    return prior;
  const work=/^work:([^:]+):(.+)$/.exec(traceId);
  const {rows,byOrg}=timelineEntries(store,traceId,work);
  let commandTicketId;
  if (work) {
    for (const row of rows) {
      if (row.org===work[1] && row.commandTicketId && row.commandWorkRef===work[2])
        commandTicketId=row.commandTicketId;
    }
  }
  const spans=[];
  const owner=work?.[1] ?? /^ticket:([^:]+):/.exec(traceId)?.[1];
  const root=byOrg.get(owner) ?? byOrg.get(rows.find(row=>row.link?.outbound)?.org) ?? byOrg.get(rows[0].org);
  for (const lane of byOrg.values()) {
    timelineClocks(store.db,lane);
    timelineActivity(lane);
    if (byOrg.size>1) for (const span of lane.spans) spans.push(span);
  }
  const {ordered,handoffs}=timelineFlow(rows,byOrg,root.id,spans);
  let first=rows.find(row=>!row.observation), last=rows.findLast(row=>!row.observation);
  for (const lane of ordered) {
    if (lane.firstWait && (!first || lane.firstWait.ms<first.ms)) first=lane.firstWait;
    const interrupted=lane.interruptions?.filter(row=>row.processStop).sort(chronological).at(-1);
    if (!interrupted || interrupted.ms<(lane.rows.findLast(row=>!row.observation)?.ms ?? -Infinity)) continue;
    if (!lane.waiting && !terminal(lane.status)) lane.status='stopped';
    if (!last || interrupted.ms>last.ms) last=interrupted;
  }
  // A completed snapshot can be the first record we receive. Its original
  // submit predates the row's own completion clock.
  for (const row of rows) if (row.dispatch) {
    if (!first || row.dispatch.ms<first.ms) first=row.dispatch;
    if (!last || row.dispatch.ms>last.ms) last=row.dispatch;
  }
  const snapshot={traceId,...version,commandTicketId,root,ordered,byOrg,spans,handoffs,first,last};
  if (version) store.timelineCache=snapshot;
  return snapshot;
}

function buildTimeline(snapshot,now) {
  const {traceId,commandTicketId,root,ordered,byOrg,spans,handoffs,first,last}=snapshot;
  const status=terminal(root.status) ? root.status : root.state || root.open || root.markers.length ||
    root.rows.some(row=>entryEvents.has(row.event) || /^(?:turn|step|tool|job|assistant|instance|core|gateway|request)\//.test(row.event))
    ? 'running' : 'unknown';
  const closed=terminal(status);
  // With no execution clocks the chart has a zero-width axis at now. Leave
  // the activity and lane timestamps unknown rather than using collection.
  const start=first?.ms ?? now;
  const end=!last ? now : closed || status==='unknown' ? last.ms : Math.max(now,last.ms);
  const activity=[], breakdown=usageTotals();
  const until={ms:end,closed:closed || status==='unknown',single:ordered.length===1};
  const lanes=ordered.map(lane=>timelineLane(lane,until,breakdown,activity));
  if (!until.single) Object.assign(breakdown,timelineDurations(spans,start,end));
  const {intervals,...wallClock}=computeWallClockBuckets({from:start,to:end,segments:lanes.flatMap(lane=>lane.wallClock.intervals)});
  const errorStates={recovered:0,superseded:0,awaiting_human:0,unresolved:0};
  let activeLaneCount=0,parallelPeak=0,concurrent=0,errorCount=0,recoveredErrorCount=0,open;
  for (const lane of lanes) {
    for (const state of Object.keys(errorStates)) errorStates[state]+=lane.errorStates[state];
    errorCount+=lane.errorCount;
    recoveredErrorCount+=lane.recoveredErrorCount;
    if (until.closed || terminal(lane.status) || lane.endedAt) continue;
    if (lane.isWorking) activeLaneCount++;
    const command=byOrg.get(lane.id).open;
    if (command && (!open || command.ms<open.ms)) open=command;
  }
  activity.sort((a,b)=>a[0]-b[0] || a[1]-b[1]);
  for (const [,change] of activity) parallelPeak=Math.max(parallelPeak,concurrent+=change);
  parallelPeak=Math.max(parallelPeak,activeLaneCount);
  const openCommand=open ? {organizationName:byOrg.get(open.org).name,summary:timelineSummary(open),
    elapsedMs:Math.max(0,now-open.ms)} : null;
  const idleMs=last ? Math.max(0,now-last.ms) : null;
  const waitingHuman=!closed && lanes.some(lane=>lane.waitingHuman) && !activeLaneCount;
  const code=closed ? status : waitingHuman ? 'waiting_human' : !last ? 'attention' : idleMs<=90_000 ? 'active' : openCommand ? 'long_command' :
    idleMs<=180_000 ? 'attention' : 'stalled';
  const action=openCommand ? openCommand.organizationName+'正在执行命令' :
    code==='stalled' ? '暂时没有新进展，请查看最近的日志' :
    code==='attention' ? '还在等待新的执行记录' : lanes[0].currentAction;
  const reason=closed ? healthLabels[code] : waitingHuman ? '请查看最近的问题，回复或确认后就能继续' :
    !last ? '还没有可核实的执行时间' : Math.floor(idleMs/1000)+' 秒前有更新 · '+action+
    (activeLaneCount>1 ? '，'+activeLaneCount+' 个部门并行推进中' : '');
  const genericTitle=new Set(['queued','sent','accepted','delivered','pending','running','applied','command','ticket','completed','failed','stopped']);
  const isInternalPrompt=text=>typeof text==='string' &&
    /^(?:<system-reminder>|Current runtime context\.|Time sampled while preparing |\{"(?:inlineCardComplete|ticket_id|kind)":)/i.test(text.trim());
  const usableTitle=raw=>nonempty(raw) && !genericTitle.has(raw) && !isInternalPrompt(raw) ? timelineText(raw,'') : '';
  let title='';
  for (const row of root.rows) {
    if (row.event!==ticketEvent || !row.ticketRecordId || row.refs.ticketId!==row.ticketRecordId ||
        (commandTicketId && row.ticketRecordId!==commandTicketId)) continue;
    const candidate=usableTitle(row.explicitTicketTitle);
    if (candidate) title=candidate;
  }
  if (!title) {
    for (const row of root.rows) {
      if (!entryEvents.has(row.event) || row.event===ticketEvent) continue;
      const candidate=usableTitle(row.taskTitle ?? row.summary);
      if (candidate) { title=candidate; break; }
    }
  }
  if (!title) title=(first && first.event!==ticketEvent ? usableTitle(first.summary) : '') || '任务执行记录';
  return {traceId,title,
    status,startedAt:first?.at ?? isoTime(now),updatedAt:last?.at ?? null,nowAt:isoTime(now),totalDurationMs:end-start,
    health:{code,label:healthLabels[code],reason,lastActivityAt:last?.at ?? null,idleMs,activeLaneCount,parallelPeak,
      waitingHuman,openCommand,errorStates,errorCount,recoveredErrorCount,unresolvedErrorCount:errorCount-recoveredErrorCount},
    breakdown,wallClock,lanes,handoffs:handoffs.map(edge=>({...edge}))};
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
      CREATE INDEX IF NOT EXISTS entries_timeline_stops ON entries(organization_id,at) WHERE event IN (${processStops});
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
    indexRoutingRefs(this.db);
    initializeAttribution(this.db);
    this.attribution=attributionReader(this.db);
    this.db.function('classify_operation_error',errorReader(this));
    this.db.exec(`CREATE VIEW IF NOT EXISTS v_classified_errors AS
      SELECT id,at,event,organization_id,trace_id,refs,classify_operation_error(id) AS recoveryState
      FROM entries WHERE level='error'`);
    this.classifiedError=this.db.prepare('SELECT recoveryState FROM v_classified_errors WHERE id=?');
    this.usageIndex = new UsageIndex(this.db);
    this.usageIndex.batch();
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
    // A legacy plain-text error must not prevent the rest of the log from loading.
    return {count,recent:this.db.prepare('SELECT detail FROM gaps ORDER BY rowid DESC LIMIT 3').all().map(row=>parseDetail(row.detail))};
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
    const data=event?.data??{};
    if (!validToolResult(callId,nativeTurn,seq,sources,data,refs.detailOmitted)) return;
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
    if (row) return JSON.parse(row.refs);
    // Most turns have no envelope on the start event. Never scan all earlier
    // turns in a long-running session just to prove that this one has none.
    const start=this.db.prepare(`SELECT refs FROM entries INDEXED BY entries_attributed_starts WHERE event='turn/start'
      AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.historyId') IS ?
      AND json_extract(refs,'$.nativeTurn')=? AND json_extract(refs,'$.sessionSeq')<=?
      AND json_type(refs,'$.attribution')='object' ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1`)
      .get(sessionId,historyId,turn,seq);
    if(start)return {attribution:JSON.parse(start.refs).attribution};
  }
  append(record, sourceKey) {
    const attribution=operationAttribution(record.attribution ?? record.refs?.attribution,record.organizationId,record.role,record.refs);
    if (!attribution && record.refs?.attribution!==undefined) {
      const {attribution:invalid,...refs}=record.refs;
      record={...record,refs};
    }
    if (attribution) {
      const refs=attributedRefs(record.refs,attribution);
      const traceId=record.traceId?.startsWith('work:') ? record.traceId :
        attribution.workRef ? `work:${record.organizationId}:${attribution.workRef}` :
          `ticket:${record.organizationId}:${attribution.ticketId}`;
      record={...record,refs,traceId};
    }
    if (record.event === 'assistant/attempt') {
      const issue = modelFailure(record.refs?.modelUsage, record.detail?.sessionEvent?.data);
      if (issue) record = { ...record, ...issue };
    }
    const clean = redact(record), detail = JSON.stringify(clean.detail ?? {}), bytes = Buffer.byteLength(detail);
    const limited = bytes > MAX_DETAIL_BYTES;
    const storedDetail = limited ? omittedDetail(record,detail,bytes) : encodeDetail(detail,bytes);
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
    if (!this.db.isTransaction) this.usageIndex.batch(8);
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
    const prior = this.db.isTransaction ? null : this.traceCache, revision = this.archiveRevision();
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
    const attempts = this.db.prepare(`SELECT id,organization_id,trace_id,refs FROM entries INDEXED BY entries_model_events
      WHERE event IN (${modelEvents}) AND role='router' AND level='error' AND event='assistant/attempt' ORDER BY id`);
    const commands=commandLinks(this.db);
    const evidence={maxId,version,revision,receipts,commands,...routingEvidence(this.db,attempts.iterate(),commands),
      closures:confirmedClosures(this),projections:new Map()};
    if (!this.db.isTransaction) this.traceCache=evidence;
    return evidence;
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
    let ticketTitle = tickets.get(owner)?.title;
    if (!ticketTitle && owner) {
      const ownerSnapshots = this.db.prepare(`SELECT refs,detail FROM entries INDEXED BY entries_work_summary
        WHERE trace_id LIKE 'work:%' AND trace_id=? AND organization_id=? AND event='core/ticket/snapshot' ORDER BY id DESC`).all(trace, owner);
      for (const snap of ownerSnapshots) {
        const rec = parseDetail(snap.detail).record, refs = JSON.parse(snap.refs);
        if (!rec?.id || refs.ticketId !== rec.id || (command?.ticketId && command.ticketId !== rec.id)) continue;
        if (typeof rec.title === 'string' && rec.title.trim()) { ticketTitle = rec.title; break; }
      }
    }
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
    const genericTraceTitle = new Set(['queued','sent','accepted','delivered','pending','running','applied','command','ticket','completed','failed','stopped']);
    const validTraceTitle = raw => nonempty(raw) && !genericTraceTitle.has(raw) &&
      !/^(?:<system-reminder>|Current runtime context\.|Time sampled while preparing |\{"(?:inlineCardComplete|ticket_id|kind)":)/i.test(String(raw).trim())
      ? timelineText(raw, '') : '';
    let resolvedTitle = validTraceTitle(ticketTitle);
    if (!resolvedTitle) {
      const infoRows = this.db.prepare(`SELECT summary FROM entries WHERE trace_id=?
        AND event IN ('gateway/command/snapshot','user/message') AND summary!='' ORDER BY id LIMIT 10`).all(trace);
      for (const item of infoRows) {
        resolvedTitle = validTraceTitle(item.summary);
        if (resolvedTitle) break;
      }
    }
    const projection = { departments, trace: {
      traceId: trace, workRef,
      title: resolvedTitle || '任务执行记录',
      ...(command?.predecessorWorkRef ? { predecessorWorkRef: command.predecessorWorkRef } : {}),
      ...(command?.successorWorkRefs ? { successorWorkRefs: command.successorWorkRefs } : {}),
      rawCount: row.raw_count, keyCount: row.key_count, errorCount: row.error_count, warnCount: row.warn_count,
      orgCount: orgRows.length, organizations: orgRows.map(o => ({ id: o.organization_id, name: timelineText(o.name || o.organization_id, '未命名部门') })),
      latestId: row.latest_id, latestAt: row.latest_at,
      latestOrgName: timelineText(latest?.organization_name || latest?.organization_id, '未命名部门'),
      latestTitle: timelineText(latest?.title, ''),
      latestSummary: timelineText(latest?.summary, '', 80),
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
      const matter = info?.matter;
      return { ...trace, ...(matter ? { matter: { ...matter, title: timelineText(matter.title, '关联事项', 500) } } : {}),
        title: timelineText(info?.title, trace.title) };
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
        name: timelineText(row.name || row.id, '未命名部门'),
        rawCount: Number(row.raw_count || 0),
        keyCount: Number(row.key_count || 0),
        errorCount: errCount,
        lastAt: row.last_at,
        lastTitle: timelineText(lastKey?.title, '', 36),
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
  timeline(parameters) {
    const input = parameters instanceof URLSearchParams ? parameters : new URLSearchParams(parameters);
    const trace = input.get('trace');
    if (input.size !== 1 || !trace || trace.length > 500 || /[\s\u0000-\u001f\u007f\ufffd]/u.test(trace))
      throw new UserError('请提供一个有效的流程编号');
    const cacheable = !this.db.isTransaction;
    this.db.exec('SAVEPOINT timeline_read');
    try {
      return buildTimeline(timelineSnapshot(this,trace,cacheable),Date.now());
    } finally { this.db.exec('RELEASE timeline_read'); }
  }
  rebuildOperationLogsAttribution(options) {
    return rebuildOperationLogsAttribution(this,options);
  }
  usage(parameters) {
    return this.usageIndex.page(parseUsageQuery(parameters));
  }
  recoveryState(id) {
    return this.classifiedError.get(id)?.recoveryState??'unresolved';
  }
  projectAttribution(entry) {
    if(entry.level==='error')entry.recoveryState=this.recoveryState(entry.id);
    const result=this.attribution(entry.organizationId,entry.role,entry.refs);
    if (result?.attribution) {
      entry.refs=attributedRefs(entry.refs,result.attribution);
      entry.traceId=result.trace;
    } else if (result?.bucket) {
      entry.attributionBucket=result.bucket;
      entry.traceId=`turn:${entry.refs.historyId}:${entry.refs.nativeTurn}`;
      for(const key of ['attribution','workRef','ticketId','assignmentId']) delete entry.refs[key];
      entry.refs.relatedWorkRefs=(result.traces??[]).map(trace=>trace.split(':').slice(2).join(':'));
    }
    return entry;
  }
  list(query, { resolveTraceInfo } = {}) {
    this.usageIndex.batch(16);
    const cache = this.traceEvidence(), key = JSON.stringify(query);
    // Keep just one page. Matter titles, ownership and source coverage are
    // request-local and can change independently of the operation log.
    const usageVersion = this.usageIndex.version.get().v;
    const previous = cache.page?.key === key && cache.page.usageVersion === usageVersion ? cache.page : null;
    if (!previous || (previous.maxId !== cache.maxId && !query.trace?.startsWith('work:'))) {
      cache.page = { key, usageVersion, maxId: cache.maxId, result: this.readPage(query, cache, previous) };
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
          for(const row of replayRows(this.db,query.trace))ids.add(row.id);
          const related = this.db.prepare(`SELECT id FROM entries WHERE organization_id=?
            AND id NOT IN (SELECT value FROM json_each(?))
            AND EXISTS (SELECT 1 FROM json_each(entries.refs,'$.relatedWorkRefs') WHERE value=?)`);
          for (const row of related.iterate(workMatch[1], cache.scoped, workMatch[2])) ids.add(row.id);
          cache.related = { trace: query.trace, json: JSON.stringify([...ids]) };
        }
        where.push(traceWithFailures);
        values.push(query.trace, cache.related.json);
        where.push(eligibleAttribution('entries',false,true));
        values.push(query.trace,query.trace);
      }
      else if(ticketMatch){
        const ids=Array.from(replayRows(this.db,query.trace,ticketMatch),row=>row.id);
        where.push("(trace_id=? OR (organization_id=? AND json_extract(entries.refs,'$.ticketId')=?) OR id IN (SELECT value FROM json_each(?)))");
        values.push(query.trace,ticketMatch[1],ticketMatch[2],JSON.stringify(ids));
        where.push(eligibleAttribution('entries',true));
        values.push(ticketMatch[2]);
      }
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
      const entry = this.projectAttribution(this.usageIndex.summary(item(displayedEntry(row, cache.closures))));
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
      supportsTokenUsage: true,
      pipeline: query.trace ? this.tracePipeline(query.trace) : [],
    };
  }
  detail(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new UserError('日志标识无效');
    if (this.usageIndex.pending.get()?.entry_id===id) this.usageIndex.batch(1);
    const row = this.db.prepare('SELECT * FROM entries WHERE id=?').get(id);
    if (!row) throw new UserError('未找到此日志记录',404);
    const detail = parseDetail(row.detail), receipt = detail.record?.consumption;
    // Normal requests and tools never participate in projected error
    // closures. Avoid rebuilding the complete work rail to open one detail.
    const evidence = row.level==='error' && ['assistant/attempt','turn/end','core/disposition/snapshot'].includes(row.event)
      ? this.traceEvidence() : null;
    const related = evidence?.byEvent.get(row.id);
    row.corrupt = detail === corruptDetail;
    row.ignored = row.event === 'core/disposition/snapshot' && receipt?.outcome === 'ignored' && receipt.reason === 'targetEnded';
    return { ...this.projectAttribution(this.usageIndex.summary(item(displayedEntry(row, evidence?.closures)))), detail,
      ...(requests.has(row.event) ? { usageWorkTraces: this.usageIndex.workTraces(id) } : {}),
      ...(related ? { relatedTraces: [...related] } : {}) };
  }
  close() { this.db.close(); }
}
