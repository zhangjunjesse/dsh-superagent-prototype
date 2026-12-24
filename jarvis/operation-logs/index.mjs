import { LogStore, parseQuery, toolCallPreview } from './store.mjs';
import { Correlations } from './correlation.mjs';
import { Sources } from './sources.mjs';
import { redactText } from './redact.mjs';
import { workMatterLookup } from '../projects-matters.mjs';
import { createHash } from 'node:crypto';

// A profile owns one log store. Forked logs include a copied prefix that never executed here.
function historyBinding(binding,session) {
  const header=session.header;
  if(!header)return binding;
  if(header.id!==binding.sessionId||!Number.isSafeInteger(header.createdAt)||header.createdAt<0)
    throw new Error('Session header does not match the bound history');
  const inherited=session.inheritedEventCount??0;
  if(!Number.isSafeInteger(inherited)||inherited<0||(!header.isSeeded&&inherited>0)||
      (header.isSeeded&&session.inheritedEventCount==null))
    throw new Error('Unknown inherited prefix in Session history');
  const identity=[header.id,header.createdAt,header.parentSession??null,inherited];
  if(header.isSeeded&&inherited===0)identity.push('empty-fork');
  const historyId=createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return {...binding,historyId,inherited};
}

const legacyReason='旧日志没有持久历史身份，禁止把两代统计直接相加。';
const receiptOwner=binding=>binding.historyId??'legacy:'+binding.sessionId;
// DSH revisions are comparable only for one persistence service and Session.
// A missing/unsupported metadata probe always falls back to the verified read.
async function historyStamp(persistence, sessionId, signal) {
  if (typeof persistence.stat !== 'function') return;
  try {
    const snapshot = await persistence.stat(sessionId, { signal });
    if (snapshot?.header?.id === sessionId && typeof snapshot.revision === 'string' && snapshot.revision)
      return snapshot;
  } catch { signal.throwIfAborted(); }
}
const validTime=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?new Date(value).toISOString():null;
const statusRank={ready:0,partial:1,unavailable:2};
const textOf=value=>Array.isArray(value)?value.filter(block=>block?.type==='text').map(block=>block.text).join('\n'):'';
const titles={'turn/start':'开始处理','turn/end':'处理结束','user/message':'收到输入','assistant/message':'模型回复','assistant/attempt':'模型请求尝试',
  'tool/call':'调用工具','tool/result':'工具返回','request/header':'模型与工具配置','system/message':'本轮指令','developer/message':'执行约束',
  'step/start':'执行步骤开始','step/end':'执行步骤结束','request/context':'模型请求信息','job/registered':'登记后台执行','job/settled':'后台执行结束'};

const tokenFields=['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','totalTokens','reasoningTokens'];
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const identifierHash=value=>typeof value==='string'&&value.length?createHash('sha256').update(value).digest('hex'):null;
const routeName=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9._:+-]*(?:\/[a-z0-9][a-z0-9._:+-]*)?$/i.test(value)&&
  value.length<=160&&redactText(value)===value?value:null;

// DSH TokenUsage is already disjoint: input excludes cache reads and writes. Reasoning
// is diagnostic and is never added a second time to the model's output.
function usageCounters(usage,gaps) {
  if(usage===undefined){gaps.push('usage-missing');return null;}
  const fields=Object.fromEntries(tokenFields.map(key=>[key,count(usage?.[key])]));
  if(tokenFields.some(key=>usage?.[key]!==undefined&&fields[key]===null))gaps.push('invalid-counter');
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

// Project just the final native accounting record. The stream is never copied to refs.
function modelUsage(store,binding,event) {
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
  const route=summary?data:source?.kind==='model'?source:store.requestRoute(binding,event.seq);
  const provider=routeName(route?.provider),model=routeName(route?.model);
  if(!provider||!model)gaps.push('route-unreported');
  if(summary&&data.llmStreamCall!==true)gaps.push('unverified-compaction-call');
  if(data.interrupted===true||!summary&&!finish&&(type==='assistant/attempt'||data.usage===undefined&&finalChunk!==undefined))
    gaps.push('unsettled-stream');
  if(!summary&&data.usage!==undefined&&finalChunk!==undefined&&
     tokenFields.some(key=>data.usage?.[key]!==finalChunk?.[key]))gaps.push('conflicting-usage');
  const usage=usageCounters(type==='assistant/attempt'||data.usage===undefined?finalChunk:data.usage,gaps);
  const first=stream[0],firstChunkTime=count(first?.type==='chunk'?first.time:first?.time0);
  const finishTime=finish?count(terminal.time):null;
  if(firstChunkTime!==null&&firstChunkTime>(finishTime??event.time)||finishTime!==null&&finishTime>event.time)
    gaps.push('clock-inconsistent');
  const response=source?.replayState?.response??finish?.replayState?.response;
  const reason=finish?.reason?.kind;
  const outcome=data.interrupted===true?'interrupted':
    ['stop','max-tokens','tool-calls','error','aborted'].includes(reason)?reason:null;
  return {...base,kind:'request',provider,model,usage,gaps,firstChunkTime,finishTime,outcome,
    ...(summary?{compactionIdHash:identifierHash(data.compactionId)}:{}),
    responseIdHash:identifierHash(response?.responseId),responseModel:routeName(response?.responseModel)};
}

/** Independent, sanitized evidence index. No operation on this service drives business work. */
export class OperationLogs {
  constructor(ctx,{dataFile,runtime,system}={}) {
    this.ctx=ctx;this.dataFile=dataFile;this.runtime=runtime;this.system=system;
    this.sessions=new Map();this.statuses=new Map();this.completed=new Map();this.sessionIndex=0;this.closed=false;this.storageFailure='';
  }
  async start() {
    if(this.store||this.closing)return;
    this.store=new LogStore(this.dataFile);this.links=new Correlations(this.store);this.sources=new Sources(this);
    try {
      this.unsubscribe=this.ctx.on?.('session/event',(session,event)=>{
        // Unknown Sessions are neither inspected nor buffered. Later trusted discovery backfills them.
        const binding=this.sessions.get(session?.id);if(!binding||this.closing||this.closed)return;
        try { this.sessionEvent(historyBinding(binding,session),event,false); }
        catch(error){this.storageFailure=redactText(error.message);}
      });
      await this.refresh();this.schedule();
    }catch(error){this.unsubscribe?.();this.sources.close();this.store.close();this.store=null;throw error;}
  }
  mark(id,label,status,detail) {
    const statuses=this.pendingStatuses??this.statuses,prior=statuses.get(id),next={id,label,status,detail:redactText(detail)};
    if(!prior||statusRank[status]>statusRank[prior.status])statuses.set(id,next);
    else if(statusRank[status]===statusRank[prior.status]&&prior.detail!==next.detail)statuses.set(id,{...next,detail:prior.detail+' '+next.detail});
  }
  capture(record,key,snapshot=false) {
    if(this.closed||!this.store)return;
    try{
      const result=snapshot?this.store.snapshot(key,record):this.store.append(record,key);
      if(result.limited)this.detailLimited=true;
      return result;
    }catch(error){this.storageFailure=redactText(error.message);return {failed:true};}
  }
  sessionEvent(binding,event,historical) {
    try {
      if(!Number.isSafeInteger(event?.seq)||event.seq<0||typeof event.type!=='string')return;
      if(event.seq<(binding.inherited??0))return;
      const owner=receiptOwner(binding);
      if(!this.store.eventMatches(owner,event,true)){
        const collision = ['collision:'+owner+':'+event.seq,{reason:'同一会话历史序号的内容不一致，计量不完整。'}];
        this.store.gap(...collision);
        return {failed:true,collision};
      }
      const legacy=binding.historyId&&this.store.legacyEvent(binding.sessionId,event);
      if(legacy){
        this.store.gap('history:'+binding.sessionId,{reason:legacyReason});
        if(legacy!=='different')return {inserted:false};
      }
      const observedAt=new Date().toISOString(),at=validTime(event.time),data=event.data??{};
      if(event.type==='user/message'&&event.surfaceOp?.op==='replace'&&data.source?.kind==='jarvis-credential-history'){
        // A historical projection is neither a new user request nor a child of the most recent turn.
        return this.capture({at:at??observedAt,organizationId:binding.organizationId,organizationName:binding.organizationName,role:binding.role,
          level:'info',event:'credential/history-mask',title:'历史消息凭据已隐藏',summary:'仅更新模型可见的历史内容，原始消息保留。',
          traceId:`turn:${owner}:event-${event.seq}`,refs:{sessionId:binding.sessionId,...(binding.historyId?{historyId:binding.historyId}:{}),sessionSeq:event.seq,observedAt,timeBasis:at?'source':'observed-fallback'},historical,
          detail:{provenance:'event',observedAt,sourceEventSeqs:event.sourceEventSeqs}},`dsh:${binding.historyId?'history:'+binding.historyId:binding.sessionId}:${event.seq}`);
      }
      const link=this.links.event(binding,event),reason=data.reason?.kind;
      const usage=modelUsage(this.store,binding,event);
      if(usage)link.refs.modelUsage=usage;
      const failed=reason==='error'||data.isError||data.result?.isError||data.message?.isError;
      const level=failed?'error':['aborted','blocked','interrupted','max-tokens'].includes(reason)?'warn':event.type==='request/header'||event.type==='system/message'?'debug':'info';
      const name=event.type==='tool/result'?link.refs.toolName:data.name??data.call?.name??data.toolCall?.name??link.refs.toolName;
      const callPreview=event.type==='tool/call'?toolCallPreview(name,data.arguments):'';
      const summary=callPreview||textOf(data.content??data.message?.content)||data.error?.message||data.error?.reason||data.reason?.error?.message||reason||name||event.type;
      return this.capture({at:at??observedAt,organizationId:binding.organizationId,organizationName:binding.organizationName,role:binding.role,
        level,event:event.type,title:(titles[event.type]??event.type)+(name?' · '+name:''),summary,
        traceId:link.traceId,refs:{...link.refs,...(binding.historyId?{historyId:binding.historyId}:{}),sessionSeq:event.seq,observedAt,timeBasis:at?'source':'observed-fallback'},historical,
        detail:{provenance:'event',observedAt,timeBasis:at?'source':'observed-fallback',sessionEvent:event}},`dsh:${binding.historyId?'history:'+binding.historyId:binding.sessionId}:${event.seq}`);
    }catch(error){this.storageFailure=redactText(error.message);return {failed:true};}
  }
  schedule(delay = this.pollDelay()) {
    clearTimeout(this.timer);if(this.closing||this.closed)return;
    this.due = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refresh().catch(error => { this.storageFailure=redactText(error.message); })
        .finally(() => this.schedule());
    },delay);
    this.timer.unref?.();
  }
  pollDelay() {
    if (Date.now() < this.foregroundUntil || !this.quiet) return 2000;
    return this.quiet < 3 ? 4000 : 8000;
  }
  async refresh() {
    if(this.closing||this.closed)return;if(this.refreshing)return this.refreshing;
    const before = this.lastChanges ?? this.store.changes();
    this.refreshing=this.collect().then(() => {
      try { this.store.checkpoint(); }
      catch (error) { this.storageFailure = redactText(error.message); }
      this.lastChanges = this.store.changes();
      this.quiet = this.lastChanges === before && !this.backfillPending
        ? (this.quiet ?? 0) + 1 : 0;
    }).finally(()=>{this.refreshing=null;});
    return this.refreshing;
  }
  async collect() {
    const statuses=new Map();this.pendingStatuses=statuses;this.sources.visited=new WeakSet();
    try{
      for(const [name,run] of [['jarvis',()=>this.sources.daily()],['core',()=>this.sources.core()],['instances',()=>this.sources.instances()]]) {
        try{run();}catch(error){this.mark(name,{jarvis:'贾维斯对话',core:'任务与派工',instances:'组织运行'}[name],'partial','读取失败，将重试：'+redactText(error.message));}
      }
      if(!statuses.has('core'))this.mark('core','任务与派工','unavailable','底座尚未连接；会在后续发现时自动接入。');
      if(!statuses.has('gateway'))this.mark('gateway','交办与反馈','unavailable','交办账本尚未连接。');
      await this.backfill();
      this.mark('process-output','底层进程输出','unavailable','底层进程标准输出未纳入；这里记录会话、任务与实例事件。');
      // API readers keep the previous complete coverage until every source has finished this pass.
      this.statuses=statuses;
    }finally{this.pendingStatuses=null;}
  }
  async backfill() {
    this.backfillPending = false;
    const known=[...this.sessions.values()],persistence=this.ctx.sessionPersistence;
    if (this.historyProvider !== persistence) {
      this.completed.clear();
      this.historyProvider = persistence;
    }
    if(!persistence?.open){this.mark('sessions','模型与工具会话','unavailable','会话持久记录读取接口不可用；仅能接收已知会话的新事件。');return;}
    const exhausted = new Set();
    for(let count=0;count<Math.min(known.length,4);count++) {
      const binding=known[this.sessionIndex++%known.length],legacy='history:'+binding.sessionId;let handle;
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),4000);timer.unref?.();
      try {
        const prior = this.completed.get(binding.sessionId);
        const stamp = await historyStamp(persistence, binding.sessionId, controller.signal);
        if (prior && stamp?.revision === prior.revision && stamp.eventCount === prior.next &&
            historyBinding(binding, { header: stamp.header, inheritedEventCount: prior.inherited }).historyId === prior.historyId &&
            this.store.cursor(prior.key) === prior.next &&
            (prior.next === prior.inherited || this.store.eventReceipt(prior.historyId, prior.next - 1) === prior.fingerprint)) {
          if (this.store.cursor(legacy) > 0) {
            this.store.gap(legacy,{reason:legacyReason});
            this.mark('sessions','模型与工具会话','partial',legacyReason);
          }
          continue;
        }
        handle=await persistence.open(binding.sessionId,'read',{signal:controller.signal});
        const owner=historyBinding(binding,handle),key=owner.historyId?'history-v2:'+owner.historyId:legacy;
        const offset=Math.max(owner.inherited??0,this.store.cursor(key));
        if(owner.historyId&&this.store.cursor(legacy)>0){
          this.store.gap(legacy,{reason:legacyReason});
          this.mark('sessions','模型与工具会话','partial',legacyReason);
        }
        // Recheck one boundary event in the same read. A truncated log must not look caught up.
        const overlap=offset>(owner.inherited??0)?1:0;
        const page=await handle.read(offset-overlap,200+overlap,{signal:controller.signal});
        if(overlap&&(page.events[0]?.seq!==offset-1||!this.store.eventMatches(receiptOwner(owner),page.events[0]))) {
          this.store.gap('rewind:'+key,{reason:'会话历史倒退或游标内容变化，计量不完整。'});
          throw new Error('Session history cursor changed');
        }
        let pending = page.events.slice(overlap);
        // A provider may cap the read at one event. Keep the verified overlap
        // and resume at the next sequence instead of asking for it forever.
        if (overlap && !pending.length && (stamp?.eventCount == null || stamp.eventCount > offset))
          pending = (await handle.read(offset,200,{signal:controller.signal})).events;
        let next=offset,collision;
        try {
          const committed = this.links.atomicPage(() => {
            for(const event of pending) {
              if(this.closed)break;
              if(event?.seq!==next || typeof event.type !== 'string' || !event.type.trim())
                throw new Error('Session history sequence or event type is invalid');
              const result = this.sessionEvent(owner,event,true);
              if(result?.failed) {
                collision = result.collision;
                throw new Error('Session event could not be indexed');
              }
              next++;
            }
            this.store.setCursor(key,next);
          });
          if (!committed) { this.completed.delete(binding.sessionId); continue; }
        } catch(error) {
          // The failed page rolled back, but a conflict with a committed receipt
          // must remain visible and must disqualify a purported ready closure.
          if (collision) this.store.gap(...collision);
          throw error;
        }
        this.completed.delete(binding.sessionId);
        // A provider may cap a page by bytes. Only the matching absolute event
        // count can certify the end of a history, even on a very short read.
        if (owner.historyId && stamp?.eventCount === next && Number.isSafeInteger(next) &&
            this.store.historyCovered(owner.historyId,owner.inherited,next,owner)) {
          const after = await historyStamp(persistence, binding.sessionId, controller.signal);
          if (after?.revision === stamp.revision && after.eventCount === next &&
              historyBinding(binding, { header: stamp.header, inheritedEventCount: owner.inherited }).historyId === owner.historyId &&
              historyBinding(binding, { header: after.header, inheritedEventCount: owner.inherited }).historyId === owner.historyId) {
            const fingerprint = next > owner.inherited ? this.store.eventReceipt(owner.historyId, next - 1) : null;
            if (next === owner.inherited || fingerprint)
              this.completed.set(binding.sessionId, { revision: stamp.revision, historyId: owner.historyId, inherited: owner.inherited, key, next, fingerprint });
          }
        } else if (!stamp && !pending.length &&
            this.store.historyCovered(receiptOwner(owner),owner.inherited??0,next,owner)) {
          // Legacy readers can report exhaustion for this pass only.
          exhausted.add(binding.sessionId);
        }
      }catch(error){this.completed.delete(binding.sessionId);this.mark('sessions','模型与工具会话','partial','部分已知会话历史暂不可读，将继续回补：'+redactText(error.message));}
      finally{clearTimeout(timer);try{if(handle?.close)await handle.close();else await handle?.[Symbol.asyncDispose]?.();}catch(error){this.completed.delete(binding.sessionId);this.mark('sessions','模型与工具会话','partial','会话读取句柄未正常关闭：'+redactText(error.message));}}
    }
    const caught=known.filter(binding=>this.completed.has(binding.sessionId)||exhausted.has(binding.sessionId)).length;
    this.backfillPending = caught < known.length;
    this.mark('sessions','模型与工具会话',caught===known.length?'ready':'partial',`只归档已关联的 ${known.length} 个会话；${caught} 个已完成当前历史页回补。按事件序号继续分页，不读取其他 DSH 会话。`);
  }
  coverage() {
    const sources=[...this.statuses.values()];
    const gaps=this.store.gaps();if(gaps.count)sources.push({id:'source-gaps',label:'已知来源缺口',status:'partial',detail:`有 ${gaps.count} 处原始记录无法归档；缺口记录已保存，后续有效记录继续读取。`+gaps.recent.map(gap=>gap.reason).join(' ')});
    if(this.storageFailure)sources.push({id:'index',label:'日志索引',status:'partial',detail:'日志归档曾失败；可读取历史将继续回补：'+this.storageFailure});
    if(this.detailLimited)sources.push({id:'detail-limit',label:'超大明细',status:'partial',detail:'有单条明细超过 4 MiB；对应记录明确注明未保存正文。'});
    return {since:this.store.since,sources};
  }
  matterLookup() {
    // One settings read per page. Only root Gateway work in the same
    // conversation may claim a matter. Ambiguous bindings stay unassigned.
    const lookup = workMatterLookup(this.runtime?.store);
    return (workRef, traceId, conversationId) => {
      const matter = lookup(workRef, conversationId);
      if (!matter || traceId !== 'work:root:' + workRef) return null;
      return { matter: { id: redactText(matter.id), title: redactText(matter.title).slice(0, 500),
        active: matter.activeWorkRef === workRef } };
    };
  }
  async list(parameters) {
    const query = parseQuery(parameters);
    // Visible list polling renews the short cadence. Never run a source scan
    // synchronously on the API path or postpone an already earlier timer.
    this.foregroundUntil = Date.now() + 10000;
    if (this.timer && this.due > Date.now() + 2000) this.schedule(0);
    const result = this.store.list(query, { resolveTraceInfo: query.before === null ? this.matterLookup() : undefined });
    return { ...result, coverage: this.coverage() };
  }
  async detail(id) { return this.store.detail(id); }
  close() {
    this.closing=true;
    clearTimeout(this.timer);
    this.closePromise??=Promise.resolve().then(async()=>{
      // Business shutdown happens first; never reopen business stores or trigger a final business-state read here.
      try{await this.refreshing;}catch{/* Coverage already records collection failures. */}
      const failures=[];
      try{await this.unsubscribe?.();this.unsubscribe=undefined;}catch(error){failures.push(error);}
      try { this.sources?.close(); } catch(error) { failures.push(error); }
      // Always attempt store cleanup even if unsubscription failed. Retry only unconfirmed resources.
      if(!this.storeClosed)try{await this.store?.close();this.storeClosed=true;}catch(error){failures.push(error);}
      if(failures.length===1)throw failures[0];
      if(failures.length)throw new AggregateError(failures,'Operation log cleanup failed');
      this.closed=true;
    }).catch(error=>{this.closePromise=undefined;throw error;});
    return this.closePromise;
  }
}
