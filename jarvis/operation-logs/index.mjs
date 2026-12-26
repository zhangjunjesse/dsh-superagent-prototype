import { LogStore, parseQuery, toolCallPreview } from './store.mjs';
import { Correlations } from './correlation.mjs';
import { Sources } from './sources.mjs';
import { redactText } from './redact.mjs';
import { workMatterLookup } from '../projects-matters.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// A profile owns one log store. Forked logs include a copied prefix that never executed here.
function historyBinding(binding,session) {
  const header=session.header;
  if(!header)return binding;
  if(header.id!==binding.sessionId||!Number.isSafeInteger(header.createdAt)||header.createdAt<0)
    throw new Error('Session header does not match the bound history');
  if (header.parentSession != null && (typeof header.parentSession !== 'string' ||
      !header.parentSession.trim() || header.parentSession === header.id))
    throw new Error('Invalid Session parent');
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
const segmentAt=(segments,seq)=>segments.findLast(segment=>segment.first<=seq)?.history;
function segmentOwner(owner,segments,seq) {
  const historyId = segmentAt(segments,seq);
  return owner.historyId && historyId && historyId !== owner.historyId ? {...owner,historyId} : owner;
}
function coveredSegments(store,owner,segments,next) {
  return segments.every(({first,history},i)=>{
    const end = Math.min(next,segments[i+1]?.first ?? next);
    return first >= end || store.historyCovered(history,first,end,segmentOwner(owner,segments,first));
  });
}
// DSH revisions are comparable only for one persistence service and Session.
// A missing/unsupported metadata probe always falls back to the verified read.
async function historyStamp(persistence, sessionId, signal) {
  if (typeof persistence.stat !== 'function') return;
  try {
    const snapshot = await persistence.stat(sessionId, { signal });
    if (snapshot?.header?.id === sessionId && typeof snapshot.revision === 'string' && snapshot.revision) {
      // Some adapters reuse a mutable header. Compare its value, including
      // the parent, independently of field order and subsequent mutations.
      const {header,revision,sizeBytes,formatStatus,eventCount,inheritedEventCount} = snapshot;
      return structuredClone({header,revision,sizeBytes,formatStatus,eventCount,inheritedEventCount});
    }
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
    this.verified = new Map();
    this.sessions=new Map();this.statuses=new Map();this.completed=new Map();this.sessionIndex=0;this.closed=false;this.storageFailure='';
  }
  async start() {
    if(this.store||this.closing)return;
    this.store=new LogStore(this.dataFile);this.links=new Correlations(this.store);this.sources=new Sources(this);
    try {
      this.unsubscribe=this.ctx.on?.('session/event',(session,event)=>{
        // Unknown Sessions are neither inspected nor buffered. Later trusted discovery backfills them.
        const binding=this.sessions.get(session?.id);if(!binding||this.closing||this.closed)return;
        this.completed.delete(binding.sessionId);
        try {
          const owner = historyBinding(binding,session);
          this.sessionEvent(segmentOwner(owner,this.store.historySegments(owner),event?.seq),event,false);
        }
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
      this.verified.clear();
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
        if (prior && stamp && isDeepStrictEqual(stamp,prior.stamp) &&
            historyBinding(binding, { header: stamp.header, inheritedEventCount: prior.inherited }).historyId === prior.historyId &&
            this.store.cursor(prior.key) === prior.next &&
            (prior.next === prior.inherited || this.store.eventReceipt(prior.lastHistory, prior.next - 1) === prior.fingerprint)) {
          if (this.store.cursor(legacy) > 0) {
            this.store.gap(legacy,{reason:legacyReason});
            this.mark('sessions','模型与工具会话','partial',legacyReason);
          }
          continue;
        }
        this.completed.delete(binding.sessionId);
        handle=await persistence.open(binding.sessionId,'read',{signal:controller.signal});
        const owner=historyBinding(binding,handle),key=owner.historyId?'history-v2:'+owner.historyId:legacy;
        const cursor = this.store.cursor(key);
        // A split can move the contiguous cursor behind a previously observed
        // tail. Keep that lower bound across pages and process restarts.
        const endKey = 'history-end:'+owner.historyId;
        const savedEnd = owner.historyId ? this.store.cursor(endKey) : 0;
        let offset=Math.max(owner.inherited??0,cursor);
        const segments = this.store.historySegments(owner), archive = this.store.archiveRevision();
        const stable = async () => (!stamp || isDeepStrictEqual(stamp,await historyStamp(persistence,binding.sessionId,controller.signal)))
          && this.store.cursor(key) === cursor && this.store.archiveRevision() === archive;
        const rewind = () => this.store.gap('rewind:'+key,{reason:'会话历史倒退或游标内容变化，计量不完整。'});
        const withoutCount = stamp && stamp.eventCount === undefined;
        if (handle.id != null && handle.id !== binding.sessionId ||
            stamp && (!isDeepStrictEqual(handle.header,stamp.header) ||
              stamp.inheritedEventCount != null && stamp.inheritedEventCount !== owner.inherited ||
              !withoutCount && (!Number.isSafeInteger(stamp.eventCount) || stamp.eventCount < owner.inherited)))
          throw new Error('Session metadata changed or inherited bounds are invalid');
        if(owner.historyId&&this.store.cursor(legacy)>0){
          this.store.gap(legacy,{reason:legacyReason});
          this.mark('sessions','模型与工具会话','partial',legacyReason);
        }
        // Recheck one boundary event in the same read. A truncated log must not look caught up.
        const overlap=offset>(owner.inherited??0)?1:0;
        const page=await handle.read(offset-overlap,200+overlap,{signal:controller.signal});
        const boundary = offset-1, anchor = page.events[0];
        const anchorHistory = segmentAt(segments,boundary);
        const changed = overlap && (anchor?.seq!==boundary || !this.store.eventMatches(anchorHistory,anchor));
        if (changed && (!stamp || anchor?.seq!==boundary || !this.store.eventReceipt(anchorHistory,boundary))) {
          if (!await stable()) continue;
          rewind();
          this.verified.delete(key);
          if (stamp && !page.events.length && (withoutCount || stamp.eventCount < offset)) {
            this.links.atomicPage(() => {
              this.store.setCursor(endKey,Math.max(savedEnd,cursor));
              this.store.setCursor(key,owner.inherited);
            });
          }
          throw new Error('Session history cursor changed');
        }
        let pending = page.events.slice(overlap);
        let emptyOffset = !overlap && !pending.length ? offset : undefined;
        const previous = this.verified.get(key);
        const sameArchive = previous && previous.archive === archive;
        const sameStamp = isDeepStrictEqual(previous?.stamp,stamp);
        const growing = stamp && sameArchive && !changed && previous.next===offset &&
          stamp.revision!==previous.stamp.revision && isDeepStrictEqual(stamp.header,previous.stamp.header) &&
          isDeepStrictEqual(stamp.formatStatus,previous.stamp.formatStatus) &&
          (withoutCount || stamp.eventCount>offset) &&
          !(stamp.sizeBytes < previous.stamp.sizeBytes);
        const readNext = async () => {
          pending = (await handle.read(offset,200,{signal:controller.signal})).events;
          if (!pending.length) emptyOffset=offset;
        };
        if (growing && overlap && !pending.length) await readNext();
        // The ingestion cursor can move ahead of prefix verification. Only
        // reuse proof for this exact revision. On another append, resume the
        // unfinished scan first, then revisit its earlier part under the new
        // revision. The anchor itself was checked by the overlapping read.
        let remaining=[], separateTail=[];
        if (stamp && overlap) {
          if (sameStamp && sameArchive && !changed && previous.next===offset) {
            remaining=previous.remaining.map(range=>({...range}));
          } else {
            const resume=growing && pending[0]?.seq===offset ? previous.remaining[0]?.from : undefined;
            const start=resume ?? owner.inherited;
            if (start<boundary) remaining.push({from:start,to:boundary});
            if (start>owner.inherited) remaining.push({from:owner.inherited,to:start});
          }
          let conflict;
          for (let pages=0; remaining.length && pages<8; pages++) {
            const range=remaining[0];
            const prefix=await handle.read(range.from,Math.min(200,range.to-range.from),{signal:controller.signal});
            if (!prefix.events.length) { conflict=range.from; break; }
            for (const event of prefix.events) {
              if (event?.seq!==range.from || !this.store.eventMatches(segmentAt(segments,range.from),event)) {
                conflict=range.from; break;
              }
              range.from++;
            }
            if (conflict!==undefined) break;
            if (range.from>=range.to) remaining.shift();
          }
          if (conflict!==undefined || changed) {
            const first = conflict ?? boundary, history = segmentAt(segments,first);
            if (!this.store.eventReceipt(history,first)) {
              if (await stable()) this.store.gap('missing:'+history+':'+first,{reason:'会话历史缺少用于核对的事件记录，计量不完整。'});
              throw new Error('Session history receipt missing');
            }
            // An edited local receipt alone is not evidence of a source rewrite.
            if (sameStamp && !sameArchive) {
              if (await stable()) rewind();
              throw new Error('Session receipt changed without a new source revision');
            }
            // The replacement segment will be checked as it is ingested.
            // Preserve any still unchecked range preceding the split.
            remaining=remaining.filter(range=>range.from<first);
            const tail=pending;
            offset=first;
            pending=first===boundary ? [anchor] : (await handle.read(first,Math.min(200,cursor-first),{signal:controller.signal})).events;
            if (pending[0]?.seq!==first || this.store.eventMatches(history,pending[0])) {
              if (await stable()) rewind();
              throw new Error('Inconsistent Session history at divergence');
            }
            // Preserve the already-read append even if rebuilding the new
            // segment takes several pages. Advance only over contiguous rows.
            if (offset+pending.length===cursor) pending=pending.concat(tail);
            else separateTail=tail;
          }
        }
        // A provider may cap the read at one event.
        if (overlap && !pending.length && emptyOffset!==offset && (stamp?.eventCount == null || stamp.eventCount > offset))
          await readNext();
        const next=offset+pending.length;
        if (!Number.isSafeInteger(next)) throw new Error('Invalid Session history offset');
        let eof = stamp && stamp.eventCount===next;
        if (withoutCount) {
          eof = emptyOffset===next || (await handle.read(next,1,{signal:controller.signal})).events.length===0;
          if (eof && next===owner.inherited && next>0 &&
              (await handle.read(next-1,1,{signal:controller.signal})).events[0]?.seq!==next-1)
            throw new Error('Session history is shorter than its inherited prefix');
        }
        // A nonempty lookahead proves at least one more event exists, even
        // when this page has reached the old bound. An empty read under the
        // same revision cannot contradict that observation on a later page.
        const priorObservation = sameStamp ? previous?.observedEnd ?? 0
          : savedEnd && withoutCount ? this.store.observedHistoryEnd(endKey,stamp) : 0;
        const observedEnd = Math.max(cursor+separateTail.length, withoutCount && !eof ? next+1 : 0, priorObservation);
        if (!Number.isSafeInteger(observedEnd)) throw new Error('Invalid Session history end');
        const knownEnd = Math.max(savedEnd,observedEnd);
        if (eof && next<knownEnd) {
          // An empty page cannot override this read's anchor or detached tail.
          // For an older bound, confirm truncation at both ends under the
          // same pre/post stamp, unless stat already supplies an exact count.
          if (next<observedEnd) eof=false;
          else if (withoutCount) {
            const oldTail=await handle.read(knownEnd-1,1,{signal:controller.signal});
            eof=!oldTail.events.length && !(await handle.read(next,1,{signal:controller.signal})).events.length;
          }
        }
        const unfinishedEnd = next<knownEnd && !eof ? knownEnd : 0;
        // Only the retained prefix can still authenticate legacy base receipts.
        const retained = Math.min(next,offset,segments[1]?.first ?? next);
        const legacyTools = eof && !remaining.length ? this.store.legacyToolSequences(owner,retained) : [];
        const originals = [];
        for (const seq of legacyTools.slice(-16)) {
          const original = (await handle.read(seq,1,{signal:controller.signal})).events[0];
          if (original?.seq !== seq || !this.store.eventMatches(owner.historyId,original)) {
            if (await stable()) rewind();
            throw new Error('Session history tool receipt changed');
          }
          originals.push(original);
        }
        // Never hold a SQLite transaction across I/O. Publish neither events
        // nor cursor from a page whose metadata changed during any read.
        if (!await stable()) continue;
        let collision;
        try {
          const committed = this.links.atomicPage(() => {
            if (this.store.cursor(key)!==cursor) throw new Error('Session cursor changed during read');
            const staged=separateTail.length ? pending.concat(separateTail) : pending;
            for (const [index,event] of staged.entries()) {
              const expected=index<pending.length ? offset+index : cursor+index-pending.length;
              if (this.closed || event?.seq!==expected || typeof event.type !== 'string' || !event.type.trim())
                throw new Error('Session history sequence or event type is invalid');
              const history = segmentAt(segments,event.seq);
              if (stamp && owner.historyId && this.store.eventReceipt(history,event.seq) &&
                  !this.store.eventMatches(history,event)) {
                const branch = this.store.branchHistory(owner.historyId,event.seq);
                segments.splice(segments.filter(segment=>segment.first<event.seq).length);
                segments.push({first:event.seq,history:branch});
                collision=['collision:'+history+':'+event.seq,{reason:'同一会话历史序号的内容不一致，计量不完整。'}];
                this.store.gap(...collision);
                this.store.gap('rewind:history-v2:'+history,{reason:'会话历史倒退或内容变化，旧记录仍可查看。'});
              }
              const result = this.sessionEvent(segmentOwner(owner,segments,event.seq),event,true);
              if (result?.failed) {
                collision=result.collision ?? collision;
                throw new Error('Session event could not be indexed');
              }
            }
            for (const original of originals) {
              if (!this.store.eventMatches(owner.historyId,original,true)) throw new Error('Session tool receipt changed');
            }
            if (eof && next<knownEnd) rewind();
            if (savedEnd!==unfinishedEnd || unfinishedEnd && observedEnd>priorObservation)
              this.store.saveHistoryEnd(endKey,unfinishedEnd,stamp,observedEnd);
            this.store.setCursor(key,next);
          });
          if (!committed) continue;
        } catch(error) {
          if (collision) this.store.gap(...collision);
          throw error;
        }
        legacyTools.splice(legacyTools.length-originals.length);
        if (owner.historyId && stamp) {
          this.verified.set(key,{stamp,archive,next,remaining,observedEnd});
          if (!eof || unfinishedEnd || remaining.length || legacyTools.length) continue;
          const last = pending.at(-1) ?? page.events.at(-1), lastHistory=segmentAt(segments,next-1);
          if (this.store.cursor(key) !== next ||
              next > owner.inherited && (last?.seq !== next-1 || !this.store.eventMatches(lastHistory,last)) ||
              !coveredSegments(this.store,owner,segments,next)) continue;
          const fingerprint = next > owner.inherited ? this.store.eventReceipt(lastHistory,next-1) : null;
          this.store.legacyTurns.delete(owner.historyId);
          this.completed.set(binding.sessionId, { stamp, revision: stamp.revision, lastHistory,
            historyId: owner.historyId, inherited: owner.inherited, key, next, fingerprint });
        } else if (!stamp && !unfinishedEnd && !pending.length && coveredSegments(this.store,owner,segments,next)) {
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
