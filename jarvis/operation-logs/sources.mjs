import { DatabaseSync } from 'node:sqlite';
import { statSync, realpathSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { totalmem } from 'node:os';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { NativeJournal } from '../process-runtime/native-journal.mjs';
import { attributedRefs, operationAttribution, reviewAdmission, reviewKeys, verifiedDelivery } from './correlation.mjs';
import { delegationTimes } from './store.mjs';
import { readOriginalAdoption } from '../process-runtime/original-adoption.mjs';

// Only the private reader holds source bytes. Nothing from this cache is
// attached to the log store, serialized with a receipt or written to disk.
const compact = bytes => zlib.zstdCompressSync
  ? zlib.zstdCompressSync(bytes ?? '', {params:{[zlib.constants.ZSTD_c_compressionLevel]:-3}})
  : Buffer.from(bytes ?? '');
// Admission is estimated from source files, including their WAL. Allow
// smaller hosts/containers to keep more of the working set compressed.
const MIRROR_BYTES = Math.min(512 * 1024 * 1024, (process.constrainedMemory() || totalmem()) / 32);
const PAGE=200;
const GATEWAY_TABLES=['commands','work_links','events','deliveries'];
const CORE_TABLES=['ticket','trigger','disposition','decision','outbox','effect'];

const readFailure = '部分日志暂时无法读取，请稍后刷新。';
const cursorRetained = '已保留读取进度，稍后会重试（cursor retained）。';
const readFailures = new Map([
  ['Bridge identity or format mismatch', '无法确认组织身份或记录格式（identity）。'],
  ['Native journal belongs to another instance', '记录属于其他组织（another instance）。'],
  ['Invalid native descendant ownership', '无法确认下级会话的归属（descendant ownership）。'],
  ['Native Session conflicts with adopted ownership', '会话与已确认的归属不一致（conflicts with adopted ownership）。'],
  ['State snapshot could not be indexed; cursor retained', cursorRetained],
  ['Lifecycle event could not be indexed; cursor retained', cursorRetained],
  ['Lifecycle gap could not be indexed; cursor retained', cursorRetained],
]);
const fileFailures = new Map(['EACCES','EPERM','ENOENT','ENOTDIR','EISDIR','EBUSY','ENOSPC','EROFS']
  .map(code => [code, readFailure + '错误代码 ' + code]));

// Exceptions can contain SQL, identifiers, file names and stack traces.
// Keep the existing diagnostic categories, never the thrown message.
export function logReadFailure(error) {
  const text=typeof error==='string'?error:error?.message;
  const code = typeof text === 'string' && /^([A-Z]+)(?:\s*:|$)/.exec(text)?.[1];
  return readFailures.get(text) ?? fileFailures.get(error?.code) ?? fileFailures.get(code) ?? readFailure;
}

const sourceMessages = {
  dailyMissing: '日常对话数据源尚未连接。',
  dailyPending: '等待当前对话数据库事务结束后再采集。',
  daily: '对话正文与工具过程来自授权会话事件；对话清空前的会话按现有持久关联回补。',
  core: '读取已有任务、决策、派工、收件与副作用状态；采样间的瞬时状态不是完整历史事件。',
  gatewayPending: '等待当前交办数据库事务结束后再采集。',
  gateway: '读取已登记命令、回执、任务映射与通知批次；这些记录有当前状态更新，不代表每次投递尝试的历史。',
  corePending: '等待当前任务数据库事务结束后再采集。',
  logsPending: '等待日志库事务结束后再采集。',
  instancesMissing: '独立组织运行服务尚未连接。',
  instances: '按既有绑定读取组织会话、桥接状态与生命周期；未启动或无持久记录的组织没有历史。',
  longLine: '生命周期单行超过 64 KiB，停留在此处等待人工检查。',
};
const gatewayFailure = '部分交办记录读取失败。';
const tableFailure = table => `部分 ${table} 状态无法读取。`;
const lifecycleFailure = offset => `生命周期记录在字节 ${offset} 无法解析或身份不符，已跳过该行。`;

// Only complete messages emitted by the collector can cross the coverage boundary.
const publicDetails = new Set(Object.values(sourceMessages));
for (const failure of [readFailure, ...readFailures.values(), ...fileFailures.values()]) {
  publicDetails.add(failure);
  publicDetails.add(gatewayFailure + failure);
  for (const table of CORE_TABLES) publicDetails.add(tableFailure(table) + failure);
}

export function publicSourceDetail(value) {
  if (publicDetails.has(value)) return value;
  if (typeof value === 'string') {
    const offset = Number(/^生命周期记录在字节 (\d{1,16}) /.exec(value)?.[1]);
    if (Number.isSafeInteger(offset) && value === lifecycleFailure(offset)) return value;
  }
  return logReadFailure(value);
}

// A pass has a shared pre-read sample. Post-read checks deliberately use a
// separate sample so that a writer racing the SQLite snapshot stays visible.
function fileSample() {
  const stats = new Map(), paths = new Map();
  const stat = path => {
    if (!stats.has(path)) stats.set(path,statSync(path,{bigint:true,throwIfNoEntry:false}));
    return stats.get(path);
  };
  const real = path => {
    if (!paths.has(path)) paths.set(path,realpathSync.native(path));
    return paths.get(path);
  };
  const part = path => {
    const st = path && stat(path);
    return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : 'missing';
  };
  const signature = (path,sqlite=false) => path && sqlite
    ? `${part(path)}|${part(path+'-wal')}|${part(path+'-journal')}` : part(path);
  return {stat,real,part,signature};
}
// data_version only sees commits from other connections. The daily and
// in-process stores also receive local updates, including in-place edits.
function databaseStamp(db, org) {
  if (db.isTransaction !== false) return;
  const state = db.prepare(`SELECT total_changes() AS writes,data_version,schema_version
    FROM pragma_data_version,pragma_schema_version`).get();
  return { source: db, version: JSON.stringify([org.organizationName, state]) };
}
const within=(root,path)=>{const part=relative(root,path);return part===''||!isAbsolute(part)&&part!=='..'&&!part.startsWith('..'+sep);};
const parsed=value=>{try{return typeof value==='string'?JSON.parse(value):value;}catch{return {invalidJson:true};}};
const iso=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const metadata=(id,name)=>({organizationId:id,organizationName:name||id});
const summary=value=>typeof value==='string'?value:JSON.stringify(value??{});
const kindNames={'process-delegation/help':'部门求助','process-runtime/material-pull':'领取资料',command:'交办命令',work_links:'任务关联',events:'后台反馈',deliveries:'通知投递',ticket:'任务',trigger:'收到请求',disposition:'请求去向',decision:'路由决策',outbox:'结果投递',effect:'待执行操作','session-switch':'会话切换',request:'会话请求','process-runtime/turn':'用户轮次','process-runtime/request':'执行请求','process-delegation/out':'向下级交办','process-delegation/in':'接收上级交办','process-delegation/route':'任务路由'};
const lifecycleNames={start:'开始启动',ready:'启动完成',stop:'开始停止',exit:'进程退出','initialization-failed':'启动失败'};
const hash=value=>createHash('sha256').update(value).digest('hex');
const identity=(...parts)=>hash(JSON.stringify(parts));
const sameWorkspace=(first,second,sample)=>{
  // Keep historical equal paths readable, and recognize junctions after a directory move.
  if(relative(first,second)==='')return true;
  try{return relative(sample.real(first),sample.real(second))==='';}catch{return false;}
};

/** Reads only known application stores and fixed artifacts in the managed instance state tree. */
export class Sources {
  pages = new Map();
  #coreChecks = new Map();
  #compact = new WeakMap();
  #readers = new Map();
  #generation = 0;
  #cold = new WeakMap();
  close() {
    for (const {db} of this.#readers.values()) if (db?.isOpen) db.close();
    this.#readers.clear();
    this.#compact = new WeakMap();
    this.#coreChecks.clear();
  }
  releaseReader(source) {
    const reader = this.#readers.get(source);
    if (reader?.db?.isOpen) reader.db.close();
    this.#readers.delete(source);
    this.fileSigs.delete(source);
    for (const table of [...CORE_TABLES,'kv']) {
      this.pages.delete(source+':'+table);
      this.#coreChecks.delete(source+':'+table);
    }
  }
  // Keep only volatile SQLite pages between passes. Detach on every exit:
  // no long-lived file handles, WAL read marks, or writes to a business DB.
  managedCore(path,org,source,stamp,sample=fileSample()) {
    let reader = this.#readers.get(source);
    if (reader && reader.path !== path) { this.releaseReader(source); reader = undefined; }
    const size = Number(sample.stat(path).size + (sample.stat(path+'-wal')?.size ?? 0n));
    let budget = MIRROR_BYTES;
    for (const item of this.#readers.values()) if (item !== reader) budget -= item.size;
    if (!reader) {
      reader = {path,size:0};
      this.#readers.set(source,reader);
    }
    // Stay on one representation through pagination, even if checkpointing
    // makes the WAL alternate above and below the admission threshold.
    if (size > budget) reader.compact = true;
    if (!reader.compact) {
      try {
        if (!reader.db) {
          reader.db = new DatabaseSync(':memory:');
          reader.db.exec('PRAGMA page_size=16384; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF');
          for (const table of [...CORE_TABLES,'kv'])
            reader.db.exec(`CREATE TABLE prior_${table}(id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, bytes BLOB)`);
        }
        reader.db.prepare('ATTACH DATABASE ? AS business').run(pathToFileURL(path).href+'?mode=ro');
        reader.db.exec('PRAGMA business.mmap_size=268435456');
      } catch {
        // SQLite cannot attach databases of a different text encoding.
        // The independent read-only path also reports genuine open errors.
        reader.compact = true;
      }
    }
    if (reader.compact) {
      if (reader.db?.isOpen) reader.db.close();
      reader.db = undefined;
      reader.size = 0;
      const db = new DatabaseSync(path,{readOnly:true});
      try { this.coreDatabase(db,org,source,stamp); } finally { db.close(); }
      return;
    }
    reader.size = size;
    try { this.coreDatabase(reader.db,org,source,stamp); }
    finally {
      try { reader.db.exec('DETACH DATABASE business'); }
      catch (error) { this.releaseReader(source); throw error; }
    }
  }
  constructor(owner) { this.owner=owner; this.store=owner.store; this.links=owner.links; this.sessions=owner.sessions; this.fileSigs=new Map(); }
  checkArchive() {
    const revision = this.store.archiveRevision();
    if (this.archiveStore === this.store && revision === this.archiveRevision) return;
    this.archiveStore = this.store;
    this.archiveRevision = revision;
    this.pages.clear();
    this.fileSigs.clear();
    this.#cold = new WeakMap();
    this.owner.completed.clear();
    // Keep byte comparisons. Each hit must still match a live snapshot hash.
  }
  samePage(key, stamp, offset) {
    const page = this.pages.get(key);
    return !!stamp && page?.source === stamp.source && page.version === stamp.version && page.next === offset;
  }
  status(id,label,status,detail){this.owner.mark(id,label,status,detail);}
  bind(sessionId,organization,role,refs={}) {
    if(typeof sessionId!=='string'||!sessionId||sessionId.length>500)return;
    const prior=this.sessions.get(sessionId);
    if(prior && (prior.organizationId!==organization.organizationId || prior.role!==role))throw new Error('Session log ownership conflicts with an existing binding');
    this.links.put(this.sessions,sessionId,{...organization,role,sessionId,refs:{...prior?.refs,...refs}});
  }
  service(name) { try{return this.owner.ctx.get?.(name)??this.owner.ctx[name];}catch{return undefined;} }
  daily() {
    const runtime=this.owner.runtime;
    if(!runtime?.store){this.status('jarvis','贾维斯对话','unavailable',sourceMessages.dailyMissing);return;}
    if (runtime.store.db?.isTransaction) {
      this.status('jarvis','贾维斯对话','partial',sourceMessages.dailyPending);
      return;
    }
    const org=metadata('root',this.owner.system?.nodes?.find(node=>node.id==='root')?.name||'集团中枢');
    const binding=runtime.store.sessionBinding?.();
    this.bind(binding?.dshSessionId,org,'jarvis',{conversationId:binding?.conversationId,generation:binding?.generation});
    this.bind(runtime.agent?.id,org,'jarvis',{conversationId:binding?.conversationId,generation:binding?.generation});
    if(runtime.store.db) {
      const stamp = databaseStamp(runtime.store.db, org);
      this.page(runtime.store.db,'daily-turn-bindings',`SELECT rowid AS log_rowid,json_extract(value,'$.id') AS id,json_extract(value,'$.requestId') AS requestId,
        json_extract(value,'$.dshSessionId') AS dshSessionId,json_extract(value,'$.conversationId') AS conversationId,json_extract(value,'$.generation') AS generation,
        json_extract(value,'$.attribution') AS attribution
        FROM turns WHERE rowid>? ORDER BY rowid LIMIT ?`,row=>{
        this.bind(row.dshSessionId,org,'jarvis',{conversationId:row.conversationId,generation:row.generation});
        this.links.userRequest('root',{...row,attribution:parsed(row.attribution)});
      },stamp);
      this.page(runtime.store.db,'daily-switches','SELECT rowid AS log_rowid,value FROM session_switches WHERE rowid>? ORDER BY rowid LIMIT ?',row=>{
        const record=parsed(row.value);for(const part of [record.from,record.target])this.bind(part?.dshSessionId,org,'jarvis',{conversationId:part?.conversationId,generation:part?.generation});
        this.snapshot('jarvis','session-switch',row.log_rowid,record,org,'jarvis',{sessionId:record.target?.dshSessionId},record.createdAt);
      },stamp);
    }
    let gateway;try{gateway=runtime.gateway?.service?.();}catch{/* Optional late service. */}
    if(gateway?.ledger?.db)this.gateway(gateway.ledger.db,org,'gateway:daily');
    this.status('jarvis','贾维斯对话','partial',sourceMessages.daily);
  }
  core() {
    const service=this.service('orchestrator'),org=metadata('root',this.owner.system?.nodes?.find(node=>node.id==='root')?.name||'集团中枢');
    if(!service?.store?.db)return;
    if (!service.store.db.isTransaction) this.bind(service.masterId,org,'router',{});
    this.coreDatabase(service.store.db,org,'core:main');
    const gateway=this.service('jarvisGateway');if(gateway?.ledger?.db)this.gateway(gateway.ledger.db,org,'gateway:core');
    this.status('core','任务与派工','partial',sourceMessages.core);
  }
  page(db,key,sql,visit,stamp,check) {
    if (db.isTransaction !== false) return 0;
    this.checkArchive();
    const offset = this.store.cursor(key), continuing = this.samePage(key, stamp, offset);
    if (!offset && continuing) return 0;
    // A saved cursor alone cannot certify the prefix after a restart, failure
    // or source change. Finish the suffix, then revisit the prefix from zero.
    this.pages.delete(key);
    let count = 0, last = offset, next = 0;
    const committed = this.links.atomicPage(() => {
      for (const row of db.prepare(sql).iterate(offset, check ? -1 : PAGE)) {
        const change = check ? check.changed(row) : row;
        if (!change) { last = Number(row.log_rowid); continue; }
        // A restored cursor may have already covered the entire suffix. Only
        // schedule a further checked page when another change actually exists.
        if (count === PAGE) { next = last; break; }
        visit(change);
        last = Number(row.log_rowid);
        count++;
      }
      if (!check && count === PAGE) next = last;
      this.store.setCursor(key,next);
    });
    if (!committed) return 0;
    check?.commit(offset, next);
    if (stamp && (!offset || continuing)) this.pages.set(key, { ...stamp, next });
    return count;
  }
  table(db,source,table,visit,condition='',stamp) {
    return this.page(db,`${source}:${table}`,`SELECT rowid AS log_rowid,* FROM ${table} WHERE rowid>? ${condition} ORDER BY rowid LIMIT ?`,visit,stamp);
  }
  coreTable(db,source,table,org,visit,stamp) {
    const condition = table === 'kv' ? "AND (key LIKE 'process-runtime:%' OR key LIKE 'process-delegation:%' OR key LIKE 'router:request:%')" : '';
    const key = `${source}:${table}`, prior = this.#coreChecks.get(key);
    if (!stamp || db.isTransaction !== false) return 0;
    const scope = JSON.stringify([org.organizationId, org.organizationName]);
    const known = prior?.source === stamp.source && prior.scope === scope ? prior.rows : new Map();
    const pending = new Map();
    // processRow also archives unknown subtypes and JSON null. Preserve
    // SQLite LIKE semantics (including ASCII case) before touching values.
    const mirrored = this.#readers.get(source)?.db === db;
    const from = mirrored ? 'business.'+table : table;
    const columns = table === 'kv' ? 'key' : table === 'effect' ? 'kind,key,attempts,error,due,since' : 'id';
    // The scalar subquery compares the entire BLOB in SQLite. A rowid,
    // length, WAL timestamp or short digest alone can never prove equality.
    const compare = mirrored
      ? `(SELECT generation FROM prior_${table} WHERE id=current.rowid AND bytes IS CAST(current.value AS BLOB)) AS matched`
      : 'CAST(value AS BLOB) AS bytes';
    const sql = `SELECT rowid AS log_rowid,${columns},typeof(value) AS storage,${compare}
      FROM ${from} AS current WHERE rowid>? ${condition} ORDER BY rowid LIMIT ?`;
    let read, save, live;
    const capture = ({id,fields,packed}) => {
      // The iterator pins the original committed source snapshot. Give each
      // replacement a fresh generation: a failed archive page cannot make
      // new bytes match an old receipt, even after a retry or a reversion.
      read ??= db.prepare(`SELECT rowid AS log_rowid,* FROM ${from} WHERE rowid=?`);
      const receipt = visit(read.get(id));
      if (!receipt?.hash) return;
      const entry = { fields, ...receipt };
      if (mirrored) {
        save ??= db.prepare(`INSERT OR REPLACE INTO prior_${table}
          SELECT rowid,?,CAST(value AS BLOB) FROM ${from} WHERE rowid=?`);
        entry.generation = ++this.#generation;
        save.run(entry.generation,id);
      } else {
        // zlib returns slices of at least 16 KiB, even for tiny values.
        this.#compact.set(entry,Buffer.from(packed));
      }
      pending.set(id,entry);
      live?.set(receipt.key,receipt.hash);
    };
    return this.page(db,key,sql,capture,stamp,{
      changed: ({bytes,matched,...metadata}) => {
        const id = metadata.log_rowid, previous = known.get(id), fields = JSON.stringify(metadata);
        // Shared in-process connections must never have temporary tables or
        // settings changed. Use lossless, private frames there and over budget.
        const packed = mirrored ? undefined : compact(bytes);
        const same = previous?.fields === fields && (mirrored
          ? matched != null && matched === previous.generation
          : this.#compact.get(previous)?.equals(packed));
        if (same) live ??= this.store.snapshotHashes(known.values());
        if (same && live.get(previous.key) === previous.hash) {
          // New Gateway or parent evidence may now connect these identifiers.
          if (previous.refs) this.links.remember(org.organizationId,previous.refs,this.links.find(org.organizationId,previous.refs).traceId);
          if (previous.turn) this.links.userRequest(org.organizationId,previous.turn);
          pending.set(id, previous);
          return;
        }
        return {id,fields,packed};
      },
      commit: (offset,next) => {
        // Publish only after the page and its cursor have committed together.
        // A complete scan also evicts deleted rows.
        if (mirrored && !next) db.exec(`DELETE FROM prior_${table} WHERE id NOT IN
          (SELECT rowid FROM ${from} WHERE rowid>0 ${condition})`);
        if (offset || next) for (const [id, entry] of pending) known.set(id,entry);
        this.#coreChecks.set(key,{source:stamp.source,scope,rows:offset || next ? known : pending});
      },
    });
  }
  gateway(db,org,source,stamp=databaseStamp(db,org)) {
    if (!stamp || db.isTransaction !== false) {
      this.status('gateway','交办与反馈','partial',sourceMessages.gatewayPending);
      return;
    }
    if(this.visited?.has(db))return;this.visited??=new WeakSet();this.visited.add(db);
    try {
      this.table(db,source,'commands',row=>{
        const command=parsed(row.value),receipt=parsed(row.consumption),refs=this.links.command(org.organizationId,command,{...(receipt?.ticketId?{ticketId:receipt.ticketId}:{}),...(receipt?.decisionId?{decisionId:receipt.decisionId}:{})});
        this.snapshot('gateway','command',`${source}:${row.id}`,{...command,transport:row.transport,attempts:row.attempts,error:row.error,consumption:receipt},org,'gateway',refs.refs,command.receivedAt,refs.traceId);
      },'',stamp);
      for(const table of ['work_links','events','deliveries'])this.table(db,source,table,row=>{
        const record=parsed(row.value),refs={workRef:record.workRef,commandId:record.commandId,ticketId:record.ticketId,conversationId:record.conversationId,
          deliveryId:record.deliveryId,batchId:record.batchId,attentionId:record.attentionId};
        const link=this.links.find(org.organizationId,refs);this.links.remember(org.organizationId,refs,link.traceId);
        this.snapshot('gateway',table,`${source}:${row.work_ref??row.id??row.batch_id}`,record,org,'gateway',refs,record.at??record.receivedAt,link.traceId);
      },'',stamp);
      this.status('gateway','交办与反馈','partial',sourceMessages.gateway);
    }catch(error){this.status('gateway','交办与反馈','partial',gatewayFailure+logReadFailure(error));}
  }
  coreDatabase(db,org,source,stamp=databaseStamp(db,org)) {
    if (!stamp || db.isTransaction !== false) {
      this.status('core','任务与派工','partial',sourceMessages.corePending);
      return;
    }
    this.status('core','任务与派工','partial',sourceMessages.core);
    for(const table of CORE_TABLES) {
      try{this.coreTable(db,source,table,org,row=>this.coreRow(table,row,org,source),stamp);}
      catch(error){this.status('core','任务与派工','partial',tableFailure(table)+logReadFailure(error));}
    }
    try{this.coreTable(db,source,'kv',org,row=>this.processRow(row,org),stamp);}
    catch(error){this.status('instances','组织运行','partial',logReadFailure(error));}
  }
  coreRow(table,row,org,source) {
    const value=parsed(row.value),record=table==='effect'?{...value,kind:row.kind,key:row.key,attempts:row.attempts,error:row.error,due:row.due,since:row.since}:value;
    const refs={ticketId:table==='ticket'?value.id:value.ticketId??value.consumption?.ticketId,
      triggerId:table==='trigger'||table==='disposition'?row.id:value.triggerId??value.origin?.triggerId,
      decisionId:table==='decision'?value.id:value.decisionId,commandId:value.dispatch?.commandId??value.consumption?.commandId,
      assignmentId:value.assignmentId??value.assignments?.at(-1)?.id,evalId:value.evalId};
    if(table==='ticket'&&source==='core:main')this.bind('worker-'+value.id,org,'worker',{ticketId:value.id});
    if(table==='ticket'&&row.id===value.id)this.links.delegationIn(org.organizationId,value);
    const link=this.links.core(org.organizationId,refs);
    const evidence=table==='ticket'&&row.id===value.id&&source==='core:'+org.organizationId?{...refs,...reviewKeys(value)}:refs;
    const receipt=this.snapshot('core',table,`${source}:${row.id??row.kind+':'+row.key}`,record,org,table==='decision'?'router':table==='effect'?'system':'worker',evidence,
      value.updatedAt??value.at??value.createdAt??row.since,link.traceId);
    return {...receipt,refs};
  }
  processRow(row,org) {
    const record=parsed(row.value),key=String(row.key);
    // ScopedRouter persists its owner fields on the request. Retain only
    // its identity, never the working brief or a mutable session default.
    if (key.startsWith('router:request:')) {
      const {instanceId,requestId,sessionId,routerRequestSeq,workRef,epoch}=record??{};
      const valid=instanceId===org.organizationId && typeof requestId==='string' && requestId &&
        typeof workRef==='string' && workRef && Number.isSafeInteger(epoch) && epoch>0 &&
        Number.isSafeInteger(routerRequestSeq) && routerRequestSeq>0 &&
        key==='router:request:'+identity(instanceId,requestId).slice(0,32) &&
        sessionId===`router/${encodeURIComponent(instanceId)}/${encodeURIComponent(workRef)}/e${epoch}`;
      const attribution=valid && operationAttribution(record.attribution??{...record,role:'router'},instanceId,'router',record);
      // A first attempt can reuse the original relay ID. Older rows only
      // contain the fields needed for the sequence-based request ID.
      const nativeRequestId=attribution && (typeof record.nativeRequestId==='string' && /^[a-f0-9]{32}$/.test(record.nativeRequestId)
        ? record.nativeRequestId : identity(sessionId,requestId,String(routerRequestSeq)).slice(0,32));
      return this.snapshot('instance','router/request',key,attribution
        ? {attribution,nativeRequestId,sessionId,routerRequestSeq,state:record.state,requestKey:key,
          ...(record.attempt!==undefined && {attempt:record.attempt})}
        : {error:'无法核对这次分派的任务编号'},org,'router',attribution?{sessionId,nativeRequestId}:{});
    }
    // Inbound history without a transferable index is persisted as JSON null.
    // Keep that observation without inferring a delegation or losing its page.
    if (record === null) {
      return this.snapshot('instance',key.split(':').slice(0,2).join('/'),key,record,org,'runtime');
    }
    const turn=key.startsWith('process-runtime:turn:')&&record.id?{id:record.id,requestId:'user:'+identity(record.id).slice(0,32),conversationId:'process:'+org.organizationId}:undefined;
    if(turn){
      turn.attribution=record.attribution;
      this.links.userRequest(org.organizationId,turn);
    }
    if (key.startsWith('process-delegation:help:') || key.startsWith('process-runtime:material-pull:')) {
      const help = key.startsWith('process-delegation:help:');
      const refs = { ticketId: record.ticketId, assignmentId: record.assignmentId,
        delegationId: record.delegationId ?? record.parent?.delegationId, requestId: record.id ?? record.stamp?.id };
      if (help) refs.waitingHuman=!!record.attentionId && !record.reply && !record.superseded;
      else {
        refs.waitingMaterials=['activating','active'].includes(record.status);
        if (Number.isSafeInteger(record.verified) && Number.isSafeInteger(record.started) && record.verified>=record.started)
          refs.waitingMaterialsMs=record.verified-record.started;
      }
      const problem = record.failure || (!record.decision && !record.superseded && record.modelFailure?.code);
      const status = help ? problem ? '协调受阻' : record.reply ? '已答复，等待接收方核实' : record.attentionId ? '等待用户决定'
        : record.supplier ? '已安排补件' : record.forwarded ? '已转上级' : '已收到，待处理'
        : ({ activating: '核对授权', active: '正在领取', ready: '已校验', invalid: '材料失效', interrupted: '领取中断' })[record.status] ?? '待核实';
      const stamp = record.verified ?? record.started;
      const at = help ? record.decidedAt ?? record.modelFailure?.at ?? record.receivedAt
        : Number.isFinite(stamp) && Math.abs(stamp) <= 8640000000000000 ? new Date(stamp).toISOString() : undefined;
      const brief = help ? { missing: record.request?.missing, checks: record.request?.checks, continuing: record.request?.continuing,
        target: record.decision?.target_instance_id, receivedAt: record.receivedAt, decidedAt: record.decidedAt,
        model: record.modelFailure?.model, retryAt: record.modelFailure?.retryAt } :
        { purpose: record.purpose, attempts: record.attempts, bytes: record.transferred, manifest: record.manifest, files: record.artifacts?.length };
      const error = problem || (!help && ['interrupted','invalid'].includes(record.status) ? status : undefined);
      const summary = [brief.missing ?? brief.purpose, status, brief.target, problem].filter(Boolean).join(' · ');
      return this.snapshot('instance', help ? 'process-delegation/help' : 'process-runtime/material-pull', key,
        { ...brief, status, error, summary, attribution:record.attribution }, org, help ? 'router' : 'worker', refs, at);
    }
    const outbound=key.startsWith('process-delegation:out:'),incoming=key.startsWith('process-delegation:in:');
    const session=this.links.sessionRefs(org.organizationId,record.sessionKey,record.requestId);
    const refs={...session,...(outbound?{ticketId:record.request?.parentTicketId,assignmentId:record.request?.parentAssignmentId}:{}),delegationId:record.request?.delegationId??session.delegationId,
      requestId:record.requestId,sessionKey:record.sessionKey,userMessageId:key.startsWith('process-runtime:turn:')?record.id:undefined};
    let link=this.links.find(org.organizationId,refs);
    if(outbound) {
      this.links.delegationOut(org.organizationId,record.request,record.snapshot,record.submitAttempted);
      this.links.remember(org.organizationId,refs,link.traceId);
    }
    if(incoming) {
      refs.delegationId=record.request?.delegationId;
      if(refs.delegationId&&key==='process-delegation:in:'+refs.delegationId)this.links.receivedSubmit(org.organizationId,record);
      link=this.links.find(org.organizationId,refs);
    }
    const role=key.includes('delegation')?'runtime':['jarvis','router','worker'].includes(record.role)?record.role:'jarvis';
    const at=outbound || incoming ? delegationTimes(record,incoming).at : record.at;
    const receipt=this.snapshot('instance',key.split(':').slice(0,2).join('/'),key,record,org,role,refs,at,link.traceId);
    return {...receipt,refs:outbound?refs:undefined,turn};
  }
  snapshot(source,kind,id,record,org,role,refs={},sourceAt,traceId) {
    const raw=kind==='native-delivery' ? verifiedDelivery(record) && record.input.attribution : record?.attribution;
    const attribution=operationAttribution(raw,org.organizationId,role,refs);
    refs=attributedRefs(refs,attribution);
    for(const name of ['slotWaitMs','handoffWaitMs','waitingMaterialsMs'])
      if(Number.isSafeInteger(record?.[name]) && record[name]>=0) refs[name]=record[name];
    if(typeof record?.waitingHuman==='boolean')refs.waitingHuman=record.waitingHuman;
    const observedAt=new Date().toISOString(),at=iso(sourceAt),link=this.links.find(org.organizationId,refs);
    if (attribution && link.traceId) traceId=link.traceId;
    const cleanRefs=Object.fromEntries(Object.entries({...link.refs,...refs,observedAt,sourceAt:at,timeBasis:at?'source':'observed'}).filter(([,value])=>value!==undefined));
    const detail={provenance:'snapshot',observedAt,sourceAt:at,record};
    const key=`snapshot:${source}:${org.organizationId}:${kind}:${id}`;
    const result=this.owner.capture({at:at??observedAt,...org,role,level:record?.error||record?.status==='failed'?'warn':'info',event:`${source}/${kind}/snapshot`,
      title:`${kindNames[kind]??'运行记录'}状态快照`,
      summary:summary(record?.summary??record?.title??record?.transport??record?.status??record?.phase??record?.state??kind),
      traceId:traceId??link.traceId??`snapshot:${org.organizationId}:${source}:${kind}:${id}`,refs:cleanRefs,historical:true,detail},key,true);
    if(result?.failed)throw new Error('State snapshot could not be indexed; cursor retained');
    return {key,hash:result?.hash};
  }
  managedFile(root,id,name,sample=fileSample()) {
    if(typeof root!=='string'||!isAbsolute(root)||!/^[a-z][a-z0-9-]{0,47}$/.test(id))return null;
    const file=join(root,'instances',id,'state',name);if(!sample.stat(file))return null;
    const realRoot=sample.real(root),realFile=sample.real(file),expected=join(realRoot,'instances',id,'state',name);
    if(!within(realRoot,realFile)||relative(expected,realFile)!=='')throw new Error('Managed artifact path escaped its instance state');
    return realFile;
  }
  validateBridge(state,item,id,root,sample=fileSample()) {
    const directory=sample.real(join(root,'instances',id,'state')),workspace=sample.real(item.config.workspace);
    const namespace=identity(id,process.platform==='win32'?directory.toLowerCase():directory,process.platform==='win32'?workspace.toLowerCase():workspace);
    if(state.version!==1||state.instanceId!==id||state.namespace!==namespace||state.workspace!==workspace||!state.sessions||typeof state.sessions!=='object'||!state.requests||typeof state.requests!=='object')throw new Error('Bridge identity or format mismatch');
    for(const [key,row]of Object.entries(state.sessions))if(typeof row.sessionKey!=='string'||key!==hash(row.sessionKey)||!['jarvis','router','worker'].includes(row.role)||row.sessionId!==`sjp-${namespace.slice(0,24)}-${hash(row.sessionKey).slice(0,32)}`)throw new Error('Invalid bridge Session binding');
    for(const [key,row]of Object.entries(state.requests))if(key!==identity(row.sessionKey,row.requestId)||state.sessions[hash(row.sessionKey)]?.role!==row.role||!['pending','settled'].includes(row.state)||row.messageId!==`sjp:${identity(namespace,row.sessionKey,row.requestId)}`||!/^[a-f0-9]{64}$/.test(row.fingerprint??''))throw new Error('Invalid bridge request binding');
    return state;
  }
  nativeSessions(root,id,item,org,stamp,sample=fileSample()) {
    const file=this.managedFile(root,id,'native-host.sqlite',sample);
    const manifest=this.managedFile(root,id,'original-adoption.json',sample);
    if(!file&&!manifest)return;
    const stateDir=sample.real(join(root,'instances',id,'state'));
    const rows=new Map();
    if(manifest)for(const session of readOriginalAdoption(stateDir,id).sessions) {
      rows.set(session.sessionId,{id:session.sessionId,role:session.role,cwd:session.cwd});
    }
    let journal;
    try {
      if(file) {
        journal=new NativeJournal(file,{instanceId:id,stateDir,workspace:sample.real(item.config.workspace)},{readOnly:true});
        for(const row of journal.sessions()) {
          const prior=rows.get(row.id);
          if(prior&&(prior.role!==row.role||!sameWorkspace(prior.cwd,row.cwd,sample)||row.parent))throw new Error('Native Session conflicts with adopted ownership');
          rows.set(row.id,row);
        }
      }
      // Validate all bindings before reading any Session, including descendants rediscovered after restart.
      for(const row of rows.values()) {
        if(typeof row.id!=='string'||!row.id||!isAbsolute(row.cwd??'')||!['orchestrator','worker'].includes(row.role))throw new Error('Invalid native Session log binding');
        if(row.parent!==undefined) {
          const parent=rows.get(row.parent);
          if(row.role!=='worker'||!parent||parent.role!=='worker'||parent.parent!==undefined||row.id===parent.id||relative(parent.cwd,row.cwd)!=='')throw new Error('Invalid native descendant ownership');
        }else if(row.role==='worker'&&(!row.id.startsWith('worker-')||row.id.length===7))throw new Error('Native Worker has no task binding');
      }
      for(const row of rows.values()) {
        const worker=row.parent?rows.get(row.parent):row;
        const refs=row.role==='worker'?{ticketId:worker.id.slice(7),...(row.parent?{parentSessionId:row.parent}:{})}:{};
        this.bind(row.id,org,row.role==='orchestrator'?'router':'worker',refs);
      }
      if(journal)this.table(journal.db,`native:${id}`,'deliveries',row=>{
        const record=parsed(row.value),binding=this.sessions.get(record.input?.sessionId);
        if(!binding||binding.organizationId!==id)throw new Error('Native delivery has no verified Session');
        this.snapshot('instance','native-delivery',`${id}:${row.id}`,record,org,binding.role,{...binding.refs,sessionId:binding.sessionId,deliveryId:row.id,
          ...(binding.role==='router'?reviewAdmission(row,record):{})},record.at);
      },'',stamp);
    }finally{journal?.close();}
  }
  instances() {
    if (this.store.db.isTransaction !== false) {
      this.status('instances','组织运行','partial',sourceMessages.logsPending);
      return;
    }
    this.checkArchive();
    const system=this.owner.system,manager=system?.manager;
    for (const source of this.#readers.keys()) {
      if (!manager?.instances?.has(source.slice('core:'.length))) this.releaseReader(source);
    }
    if(!manager?.instances){this.status('instances','组织运行','unavailable',sourceMessages.instancesMissing);return;}
    const sample = fileSample();
    for(const [id,item] of manager.instances) {
      const org=metadata(id,item.config?.organizationName),root=system.rootDir;
      const itemScope=`${org.organizationName}\0${item.config?.workspace??''}`;
      // Only confirmed stopped instances without a live bridge may sleep.
      // Directory changes wake immediately. In-place WAL/file edits that do
      // not touch the directory are reconciled at least every fourth pass.
      let coldKey, complete = true;
      if ((item.phase ?? item.status ?? item.state) === 'stopped' && !item.bridge && !item.child &&
          !item.native && !item.management && !item.operation && !item.cleanupPending &&
          typeof root === 'string' && isAbsolute(root) && /^[a-z][a-z0-9-]{0,47}$/.test(id)) {
        const directory = join(root,'instances',id,'state');
        try { coldKey = JSON.stringify([directory,itemScope,item.generation,item.stopEpoch,sample.part(directory)]); }
        catch { /* Leave caching off. Each source below reports its own read failure. */ }
        const prior = this.#cold.get(item);
        if (coldKey && prior?.key === coldKey && prior.remaining-- > 0) {
          for (const status of prior.statuses) this.status(...status);
          continue;
        }
      }
      this.#cold.delete(item);
      const statuses = [];
      const bridgeKey=`bridge:${id}`;
      try{
        let state=item.bridge?.state;
        const file=!state&&this.managedFile(root,id,'dsh-bridge-state.json',sample);
        const sig=file?`${itemScope}|${sample.signature(file)}`:null;
        if(file && this.fileSigs.get(bridgeKey)===sig){
          // Bridge file unchanged; reuse existing session bindings and snapshots.
        }else{
          if(file){if(sample.stat(file).size>16*1024*1024)throw new Error('Bridge state exceeds the 16 MiB read limit');state=JSON.parse(readFileSync(file,'utf8'));}
          if(state)this.validateBridge(state,item,id,root,sample);
          for(const binding of Object.values(state?.sessions??{})) {
            const refs={sessionKey:binding.sessionKey,...this.links.sessionRefs(id,binding.sessionKey)};
            this.bind(binding.sessionId,org,binding.role,refs);
          }
          for(const request of Object.values(state?.requests??{}))this.snapshot('instance','request',`${id}:${request.sessionKey}:${request.requestId}`,request,org,request.role,{...this.links.sessionRefs(id,request.sessionKey,request.requestId),sessionKey:request.sessionKey,requestId:request.requestId,messageId:request.messageId},null);
          if(file)this.fileSigs.set(bridgeKey,sig); else this.fileSigs.delete(bridgeKey);
        }
      }catch(error){complete=false;this.fileSigs.delete(bridgeKey);this.status('instances','组织运行','partial',logReadFailure(error));}
      const nativeKey=`native:${id}`;
      try{
        const nativeFile=this.managedFile(root,id,'native-host.sqlite',sample),manifest=this.managedFile(root,id,'original-adoption.json',sample);
        const sig=(nativeFile||manifest)?`${itemScope}|${sample.signature(nativeFile,true)}|${sample.signature(manifest)}`:null;
        const stamp={source:nativeFile,version:sig};
        const ready=sig && this.fileSigs.get(nativeKey)===sig && (!nativeFile || this.store.cursor(`native:${id}:deliveries`)===0);
        if(!ready){
          this.nativeSessions(root,id,item,org,stamp,sample);
          if(sig && (!nativeFile || this.samePage(`native:${id}:deliveries`,stamp,0)))this.fileSigs.set(nativeKey,sig);
          else { this.fileSigs.delete(nativeKey); if (sig) complete=false; }
        }
      }catch(error){complete=false;this.fileSigs.delete(nativeKey);this.status('instances','组织运行','partial',logReadFailure(error));}
      const lifecycleKey=`lifecycle:${id}`;
      try{
        const lifecycle=this.managedFile(root,id,'lifecycle.jsonl',sample);
        if(lifecycle){
          const st=sample.stat(lifecycle);
          const sig=st?`${org.organizationName}\0${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`:null;
          const cursorAtEnd=st && BigInt(this.store.cursor('lifecycle:'+lifecycle))===st.size;
          if(!(sig && cursorAtEnd && this.fileSigs.get(lifecycleKey)===sig)){
            this.lifecycle(lifecycle,org);
            if(sig && BigInt(this.store.cursor('lifecycle:'+lifecycle))===st.size)this.fileSigs.set(lifecycleKey,sig);
            else { this.fileSigs.delete(lifecycleKey); complete=false; }
          }
        }else this.fileSigs.delete(lifecycleKey);
      }catch(error){complete=false;this.fileSigs.delete(lifecycleKey);this.status('instances','组织运行','partial',logReadFailure(error));}
      for(const [name,kind] of [['jarvis-gateway.sqlite','gateway'],['orchestrator.sqlite','core']]) {
        const dbKey=`${kind}:${id}`;
        try{
          const path=this.managedFile(root,id,name,sample);
          if (!path) {
            if (kind === 'core' && this.#readers.has(dbKey)) this.releaseReader(dbKey);
            else this.fileSigs.delete(dbKey);
            continue;
          }
          const status = kind==='gateway'
            ? ['gateway','交办与反馈','partial',sourceMessages.gateway]
            : ['core','任务与派工','partial',sourceMessages.core];
          statuses.push(status);
          const prefix=`${kind}:${id}`;
          const cursorKeys=kind==='gateway'
            ?GATEWAY_TABLES.map(t=>`${prefix}:${t}`)
            :[...CORE_TABLES.map(t=>`${prefix}:${t}`),`${prefix}:kv`];
          const sig=`${org.organizationName}\0${sample.signature(path,true)}`;
          const stamp={source:path,version:sig};
          if(this.fileSigs.get(dbKey)===sig && cursorKeys.every(key=>this.store.cursor(key)===0)){
            this.status(...status);
            continue;
          }
          const preMain=sample.part(path);
          if (kind === 'core') this.managedCore(path,org,prefix,stamp,sample);
          else {
            const db=new DatabaseSync(path,{readOnly:true});
            try { this.gateway(db,org,prefix,stamp); } finally { db.close(); }
          }
          if(cursorKeys.every(key=>this.samePage(key,stamp,0))){
            const after=fileSample();
            const postSig=`${org.organizationName}\0${after.signature(path,true)}`;
            const walSize=after.stat(path+'-wal')?.size;
            this.fileSigs.set(dbKey,(postSig===sig||(after.part(path)===preMain&&(walSize===undefined||walSize===0n)))?postSig:sig);
            if (postSig!==sig) complete=false;
          } else { this.fileSigs.delete(dbKey); complete=false; }
        }catch(error){complete=false;this.fileSigs.delete(dbKey);this.status('instances','组织运行','partial',logReadFailure(error));}
      }
      if (coldKey && complete) this.#cold.set(item,{key:coldKey,remaining:3,statuses});
    }
    this.status('instances','组织运行','partial',sourceMessages.instances);
  }
  lifecycle(file,org) {
    const key='lifecycle:'+file,offset=this.store.cursor(key),fd=openSync(file,'r'),buffer=Buffer.alloc(65536);
    let size;try{size=readSync(fd,buffer,0,buffer.length,offset);}finally{closeSync(fd);}
    const end=buffer.subarray(0,size).lastIndexOf(10);if(end<0){if(size===buffer.length)this.lifecycleGap(file,offset,org,sourceMessages.longLine);return;}
    let position=offset;this.store.db.exec('SAVEPOINT log_lifecycle');
    try{
      for(const line of buffer.subarray(0,end+1).toString('utf8').split('\n').slice(0,-1)) {
        if(!line){position++;continue;}let record;
        try{record=JSON.parse(line);if(!record||typeof record!=='object'||record.instanceId!==org.organizationId||typeof record.event!=='string')throw new Error('Invalid lifecycle identity');}
        catch{this.lifecycleGap(file,position,org,lifecycleFailure(position));position+=Buffer.byteLength(line)+1;continue;}
        const observedAt=new Date().toISOString(),at=iso(record.at);
        const result=this.owner.capture({at:at??observedAt,...org,role:'runtime',level:record.event==='initialization-failed'||record.event==='exit'&&record.code?'error':'info',
          event:'instance/'+record.event,title:'实例'+(lifecycleNames[record.event]??'运行事件'),summary:`PID ${record.pid??'—'} · 代次 ${record.generation??'—'}`,
          traceId:`lifecycle:${org.organizationId}:${record.hostPid}:${record.generation}`,refs:{generation:record.generation,pid:record.pid,observedAt,timeBasis:at?'source':'observed'},historical:true,
          detail:{provenance:'event',observedAt,record}},`lifecycle:${file}:${position}:${hash(line)}`);
        if(result?.failed)throw new Error('Lifecycle event could not be indexed; cursor retained');position+=Buffer.byteLength(line)+1;
      }
      this.store.setCursor(key,offset+end+1);this.store.db.exec('RELEASE log_lifecycle');
    }catch(error){this.store.db.exec('ROLLBACK TO log_lifecycle; RELEASE log_lifecycle');throw error;}
  }
  lifecycleGap(file,position,org,reason) {
    const key=`gap:${file}:${position}`,observedAt=new Date().toISOString(),detail={provenance:'gap',observedAt,source:'lifecycle.jsonl',byteOffset:position,reason};
    const result=this.owner.capture({at:observedAt,...org,role:'runtime',level:'warn',event:'instance/lifecycle-gap',title:'实例生命周期记录存在缺口',summary:reason,
      traceId:`lifecycle-gap:${org.organizationId}`,refs:{observedAt,timeBasis:'observed',byteOffset:position},historical:true,detail},key);
    if(result?.failed)throw new Error('Lifecycle gap could not be indexed; cursor retained');this.store.gap(key,detail);this.status('instances','组织运行','partial',reason);
  }
}
