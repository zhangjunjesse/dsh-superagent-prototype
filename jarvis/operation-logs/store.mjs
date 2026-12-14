import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { UserError } from '../config.mjs';
import { redact, redactText } from './redact.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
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
      CREATE TABLE IF NOT EXISTS snapshots (key TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gaps (key TEXT PRIMARY KEY, detail TEXT NOT NULL);`);
    this.relinkStmts = new Map();
    this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('since', new Date().toISOString());
    this.since = String(this.db.prepare("SELECT value FROM metadata WHERE key='since'").get().value);
  }
  cursor(key) { return Number(this.db.prepare('SELECT value FROM cursors WHERE key=?').get(key)?.value ?? 0); }
  setCursor(key, value) { this.db.prepare('INSERT INTO cursors VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value); }
  gap(key,detail) { this.db.prepare('INSERT OR IGNORE INTO gaps VALUES (?,?)').run(digest(key),JSON.stringify(redact(detail))); }
  gaps() {
    const count=Number(this.db.prepare('SELECT COUNT(*) AS n FROM gaps').get().n);
    return {count,recent:this.db.prepare('SELECT detail FROM gaps ORDER BY rowid DESC LIMIT 3').all().map(row=>JSON.parse(row.detail))};
  }
  toolName(sessionId,callId) {
    return this.db.prepare("SELECT json_extract(refs,'$.toolName') AS name FROM entries WHERE event='tool/call' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.callId')=? ORDER BY id DESC LIMIT 1").get(sessionId,callId)?.name;
  }
  turnStart(sessionId,seq) {
    return this.db.prepare("SELECT json_extract(refs,'$.nativeTurn') AS turn,json_extract(refs,'$.sessionSeq') AS seq FROM entries WHERE event='turn/start' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.sessionSeq')<=? ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1").get(sessionId,seq);
  }
  turnContext(sessionId,turn,seq) {
    const row=this.db.prepare("SELECT refs FROM entries WHERE event='user/message' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=? AND json_extract(refs,'$.sessionSeq')<=? ORDER BY json_extract(refs,'$.sessionSeq') DESC LIMIT 1").get(sessionId,turn,seq);
    return row?JSON.parse(row.refs):undefined;
  }
  append(record, sourceKey) {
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
    const hash = digest(JSON.stringify(redact(record.detail?.record ?? record.detail)));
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
  linkTurn(sessionId, turn, refs, traceId) {
    const rows = this.db.prepare("SELECT id,refs FROM entries WHERE json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?").all(sessionId,turn);
    const update = this.db.prepare('UPDATE entries SET refs=?,trace_id=? WHERE id=?');
    for (const row of rows) update.run(JSON.stringify(redact({ ...JSON.parse(row.refs), ...refs })),redactText(traceId),row.id);
    if (rows.length > 0) this.traceCache = null;
  }
  relateTurn(sessionId,turn,extra) {
    const rows=this.db.prepare("SELECT id,refs FROM entries WHERE json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.nativeTurn')=?").all(sessionId,turn),update=this.db.prepare('UPDATE entries SET refs=? WHERE id=?');
    for(const row of rows){const refs=JSON.parse(row.refs);update.run(JSON.stringify(redact({...refs,relatedTriggerIds:[...new Set([...(refs.relatedTriggerIds??[]),...(extra.relatedTriggerIds??[])])],relatedWorkRefs:[...new Set([...(refs.relatedWorkRefs??[]),...(extra.relatedWorkRefs??[])])]})),row.id);}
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
    for(const row of rows){const refs=JSON.parse(row.refs);update.run(JSON.stringify(redact({...refs,...extra,relatedWorkRefs:[...new Set([...(refs.relatedWorkRefs??[]),...(extra.relatedWorkRefs??[])])]})),row.id);}
  }
  recentTraces(activeTrace = '', resolveTraceInfo) {
    const maxRow = this.db.prepare('SELECT COALESCE(MAX(id),0) AS maxId FROM entries').get();
    const maxId = Number(maxRow?.maxId ?? 0);
    if (!this.traceCache || this.traceCache.maxId !== maxId) {
      const summaryRows = this.db.prepare(`
        SELECT trace_id,
          COUNT(*) AS raw_count,
          SUM(CASE WHEN ${KEY_MODE_SQL} THEN 1 ELSE 0 END) AS key_count,
          SUM(CASE WHEN level='error' THEN 1 ELSE 0 END) AS error_count,
          SUM(CASE WHEN level='warn' THEN 1 ELSE 0 END) AS warn_count,
          MIN(id) AS first_id,
          MAX(id) AS latest_id,
          MAX(at) AS latest_at,
          COUNT(DISTINCT organization_id) AS org_count
        FROM entries
        WHERE trace_id LIKE 'work:%'
        GROUP BY trace_id
        ORDER BY latest_id DESC
        LIMIT 25
      `).all();
      const orgsStmt = this.db.prepare('SELECT organization_id, MAX(organization_name) AS name, COUNT(*) AS n FROM entries WHERE trace_id=? GROUP BY organization_id ORDER BY MIN(id) ASC');
      const latestStmt = this.db.prepare('SELECT id, at, organization_id, organization_name, level, event, title, summary FROM entries WHERE trace_id=? ORDER BY id DESC LIMIT 1');
      const firstTitleStmt = this.db.prepare(`SELECT event, summary, title FROM entries WHERE trace_id=? AND event IN ('gateway/command/snapshot','core/ticket/snapshot','user/message') AND summary!='' ORDER BY id ASC LIMIT 1`);
      const baseTraces = summaryRows.map(row => {
        const latest = latestStmt.get(row.trace_id);
        const firstInfo = firstTitleStmt.get(row.trace_id);
        const workMatch = /^work:[^:]+:(.+)$/.exec(row.trace_id);
        const workRef = workMatch ? workMatch[1] : row.trace_id;
        const orgRows = orgsStmt.all(row.trace_id);
        const errorCount = Number(row.error_count || 0);
        const fallbackTitle = cleanLine(firstInfo?.summary || workRef, 68);
        return {
          traceId: row.trace_id,
          workRef,
          fallbackTitle: fallbackTitle && fallbackTitle !== 'gateway/command/snapshot' ? fallbackTitle : workRef,
          rawCount: Number(row.raw_count || 0),
          keyCount: Number(row.key_count || 0),
          errorCount,
          warnCount: Number(row.warn_count || 0),
          orgCount: Number(row.org_count || 0),
          organizations: orgRows.map(o => ({ id: o.organization_id, name: o.name || o.organization_id })),
          latestId: Number(row.latest_id || 0),
          latestAt: row.latest_at,
          latestLevel: latest?.level || '',
          latestOrgName: latest?.organization_name || latest?.organization_id || '',
          latestTitle: latest?.title || '',
          latestSummary: cleanLine(latest?.summary || '', 80),
        };
      });
      this.traceCache = { maxId, baseTraces };
    }
    const entries = [...this.traceCache.baseTraces];
    if (activeTrace && typeof activeTrace === 'string' && activeTrace.startsWith('work:') && !entries.some(t => t.traceId === activeTrace)) {
      const row = this.db.prepare(`
        SELECT trace_id,
          COUNT(*) AS raw_count,
          SUM(CASE WHEN ${KEY_MODE_SQL} THEN 1 ELSE 0 END) AS key_count,
          SUM(CASE WHEN level='error' THEN 1 ELSE 0 END) AS error_count,
          SUM(CASE WHEN level='warn' THEN 1 ELSE 0 END) AS warn_count,
          MAX(id) AS latest_id,
          MAX(at) AS latest_at,
          COUNT(DISTINCT organization_id) AS org_count
        FROM entries
        WHERE trace_id=?
      `).get(activeTrace);
      if (row && Number(row.raw_count) > 0) {
        const latest = this.db.prepare('SELECT level FROM entries WHERE trace_id=? ORDER BY id DESC LIMIT 1').get(activeTrace);
        const workMatch = /^work:[^:]+:(.+)$/.exec(activeTrace);
        entries.push({
          traceId: activeTrace,
          workRef: workMatch ? workMatch[1] : activeTrace,
          fallbackTitle: workMatch ? workMatch[1] : activeTrace,
          rawCount: Number(row.raw_count || 0),
          keyCount: Number(row.key_count || 0),
          errorCount: Number(row.error_count || 0),
          warnCount: Number(row.warn_count || 0),
          orgCount: Number(row.org_count || 0),
          organizations: [],
          latestId: Number(row.latest_id || 0),
          latestAt: row.latest_at,
          latestLevel: latest?.level || '',
          latestOrgName: '',
          latestTitle: '',
          latestSummary: '',
        });
      }
    }
    const now = Date.now();
    return entries.map(({ fallbackTitle, latestLevel, ...rest }) => {
      const ageMs = now - Date.parse(rest.latestAt || '');
      const inferredStatus = Number.isFinite(ageMs) && ageMs < 180_000
        ? 'running'
        : (latestLevel === 'error' ? 'error' : 'done');
      const info = typeof resolveTraceInfo === 'function' ? resolveTraceInfo(rest.workRef, rest.traceId) : null;
      const status = info?.status === 'running' ? 'running' : inferredStatus;
      return {
        ...rest,
        title: info?.title || fallbackTitle,
        status,
      };
    });
  }
  tracePipeline(traceId) {
    if (!traceId) return [];
    const rows = this.db.prepare(`
      SELECT organization_id AS id,
        MAX(organization_name) AS name,
        MIN(id) AS first_id,
        MAX(id) AS last_id,
        MAX(at) AS last_at,
        COUNT(*) AS raw_count,
        SUM(CASE WHEN ${KEY_MODE_SQL} THEN 1 ELSE 0 END) AS key_count,
        SUM(CASE WHEN level='error' THEN 1 ELSE 0 END) AS error_count
      FROM entries
      WHERE trace_id=?
      GROUP BY organization_id
      ORDER BY first_id ASC
    `).all(traceId);
    if (!rows.length) return [];
    const maxTraceId = Math.max(...rows.map(r => Number(r.last_id || 0)));
    const now = Date.now();
    const lastKeyStmt = this.db.prepare(`SELECT title, event, level FROM entries WHERE trace_id=? AND organization_id=? AND ${KEY_MODE_SQL} ORDER BY id DESC LIMIT 1`);
    return rows.map(row => {
      const lastKey = lastKeyStmt.get(traceId, row.id);
      const lastAtMs = Date.parse(row.last_at || '');
      const isRecent = Number(row.last_id) === maxTraceId && Number.isFinite(lastAtMs) && (now - lastAtMs) < 180_000;
      const errCount = Number(row.error_count || 0);
      const state = lastKey?.level === 'error'
        ? 'error'
        : (isRecent ? 'running' : 'done');
      return {
        id: row.id,
        name: row.name || row.id,
        rawCount: Number(row.raw_count || 0),
        keyCount: Number(row.key_count || 0),
        errorCount: errCount,
        lastAt: row.last_at,
        lastTitle: cleanLine(lastKey?.title || '', 36),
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
      if(workMatch){where.push("(trace_id=? OR (organization_id=? AND EXISTS (SELECT 1 FROM json_each(entries.refs,'$.relatedWorkRefs') WHERE value=?)))");values.push(query.trace,workMatch[1],workMatch[2]);}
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
    const rows = this.db.prepare(`SELECT id,at,organization_id,organization_name,role,level,event,title,summary,trace_id,refs,historical,CASE WHEN event='tool/call' THEN json_extract(detail,'$.sessionEvent.data.arguments') ELSE NULL END AS call_args FROM entries`
      + (pagedWhere.length ? ' WHERE ' + pagedWhere.join(' AND ') : '')
      + ' ORDER BY id DESC LIMIT ?').all(...pagedValues, query.limit + 1);
    const callLookupStmt = this.db.prepare("SELECT id,at,title,summary,json_extract(refs,'$.toolName') AS toolName,json_extract(detail,'$.sessionEvent.data.arguments') AS args FROM entries WHERE event='tool/call' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.callId')=? ORDER BY id DESC LIMIT 1");
    const items = rows.slice(0, query.limit).map(row => {
      const entry = item(row);
      if (row.event === 'tool/call') {
        const preview = toolCallPreview(entry.refs?.toolName || row.title?.replace(/^调用工具 · /, ''), row.call_args);
        if (preview) entry.commandPreview = preview;
      } else if (row.event === 'tool/result' && entry.refs?.sessionId && entry.refs?.callId) {
        const call = callLookupStmt.get(entry.refs.sessionId, entry.refs.callId);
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
      organizations: this.db.prepare('SELECT organization_id AS id,MAX(organization_name) AS name FROM entries GROUP BY organization_id ORDER BY organization_id').all(),
      ...(query.before === null ? { traces: this.recentTraces(query.trace, resolveTraceInfo) } : {}),
      pipeline: query.trace ? this.tracePipeline(query.trace) : [],
    };
  }
  detail(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new UserError('日志标识无效');
    const row = this.db.prepare('SELECT * FROM entries WHERE id=?').get(id);
    if (!row) throw new UserError('未找到此日志记录',404);
    return { ...item(row), detail:JSON.parse(row.detail) };
  }
  close() { this.db.close(); }
}
