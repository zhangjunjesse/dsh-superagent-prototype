import { MAX_PREPARATION_ATTEMPTS, preparationInvocation } from '../../lib/process-runtime.js';
import { nativeHash } from '../process-runtime/native-journal.mjs';
import { continuedDelegationId, preparationRequest, preparationSession } from '../process-runtime/preparation-deadline.mjs';

// A preparation Session can span several delegations. Attribute a specific
// request using only its verified host source, never the model's message body.
function sessionRefs(key, requestId) {
  if (typeof key !== 'string') return {};
  if (key.startsWith('worker:')) return { ticketId: key.slice(7) };
  if (!key.startsWith('delegation:')) return {};
  const origin = key.slice('delegation:'.length);
  const id = requestId === 'prepare:' + origin ? origin : continuedDelegationId(key, requestId);
  return id ? { delegationId: id } : {};
}

const stableRefs=refs=>Object.fromEntries(Object.entries(refs).filter(([key])=>!['assignmentId','evalId','decisionId','callId','toolName','attribution'].includes(key)));
const payloadOf=data=>{try{return JSON.parse((data.content??[]).filter(block=>block.type==='text').map(block=>block.text).join('\n'));}catch{return null;}};
const key=(...values)=>nativeHash(values).slice(0,32);
const reviewKey=(ticket,assignment,review,evidence,summary,chars)=>nativeHash([ticket,assignment,review,evidence,summary,chars]);

// Only the producer's envelope can name the executing department and role.
// Never read these fields from a user's text, tool arguments or a model reply.
export function operationAttribution(value, org, role, refs={}) {
  const id = v => typeof v==='string' && /^[^\s\x00-\x1f\x7f]{1,500}$/u.test(v) && !v.includes('[REDACTED');
  if (!value || typeof value!=='object' || Array.isArray(value) || value.instanceId!==org ||
      !id(org) || !id(value.role) || !id(value.workRef) && !id(value.ticketId)) return;
  const mapped = value.role==='orchestrator' ? 'router' : value.role;
  if (!['router','jarvis','worker'].includes(mapped) ||
      ['router','jarvis','worker'].includes(role) && mapped!==role) return;
  const attribution={instanceId:org,role:mapped};
  for (const field of ['workRef','ticketId','assignmentId']) {
    if (value[field]==null) continue;
    if (!id(value[field]) || refs[field]!=null && refs[field]!==value[field]) return;
    attribution[field]=value[field];
  }
  if (attribution.assignmentId && !attribution.ticketId) return;
  return attribution;
}

export function attributedRefs(refs, attribution) {
  if (!attribution) return refs;
  const {instanceId,role,...identities}=attribution;
  return {...refs,...identities,attribution};
}

export function eventAttribution(event, org, role, refs={}) {
  const source=event?.data?.source;
  const trusted=source?.kind==='dsh-superagent' || source?.kind==='jarvis-gateway' ||
    source?.kind==='superjarvis-process' && source.instanceId===org;
  if (event?.type==='user/message' && !trusted) return;
  const value=event?.attribution ?? event?.data?.attribution ?? (trusted ? source.attribution : undefined);
  return operationAttribution(value,org,role,refs);
}

export function verifiedDelivery(record) {
  const {input,id,hash,authority,state}=record??{};
  return state==='acknowledged' && authority?.role==='orchestrator' &&
    typeof input?.sessionId==='string' && typeof input.requestId==='string' &&
    id===nativeHash([input.sessionId,input.requestId]) && hash===nativeHash(input);
}

export function reviewFailure(assignment) {
  const report = assignment?.report, review = assignment?.resultReviews?.at(-1);
  if (assignment?.state !== 'running' || !['waiting', 'failed'].includes(report?.state) ||
      !review || review.decision || report.summary !== review.summary) return;
  if (report.state === 'failed' && !(report.at <= review.at)) return;
  const failure = review.modelFailure;
  if (failure?.reportRef === key('report', assignment.id, report.state, report.at, report.summary)) return failure;
}

// Sessions uses the unsuffixed relay for the first native delivery. ScopedRouter
// addresses a reissued request by session, full logical ID and request sequence.
function reviewAddress(card) {
  if (typeof card?.review_id!=='string' || !card.review_id) return;
  const {review_id:id,retry_of_turn:turn,retry_of_delivery:delivery,retry_of_request:seq}=card;
  if (turn===undefined && delivery===undefined) return seq===undefined ? {logical:id,relay:id} : undefined;
  if (turn!==undefined && delivery!==undefined || seq!==undefined && (!Number.isSafeInteger(seq) || seq<1)) return;
  const prior=delivery===undefined ? turn : delivery;
  if (!Number.isSafeInteger(prior) || prior<0) return;
  const relay=(delivery===undefined ? 'router-retry:' : 'review-redelivery:')+id+':'+prior;
  return {relay,logical:seq===undefined ? relay : relay+':request:'+seq};
}

function reviewRequest(card) {
  const address=reviewAddress(card);
  if (address) return key(address.relay);
}

// The short parallel card lists departments, while Core retains the full
// reports. Bind the ordered producers and their evidence to the same review.
function parallelProof(ticket,assignment,id,evidence,chars,producers,card) {
  if (!Array.isArray(producers) || producers.length<2 || producers.some(p=>
    !p?.instanceId || typeof p.instanceId!=='string' || typeof p.status!=='string' ||
    typeof p.evidenceRef!=='string') || new Set(producers.map(p=>p.instanceId)).size!==producers.length ||
    nativeHash(producers.map(p=>p.evidenceRef))!==evidence) return;
  const short=producers.map(p=>p.instanceId+' ('+p.status+')').join(', ');
  const state=producers.every(p=>p.status==='completed') ? 'completed' :
    producers.some(p=>['failed','stopped'].includes(p.status)) ? 'failed' : 'blocked';
  if (card && (short!==card.summary || card.producer_state!==undefined && card.producer_state!==state)) return;
  return nativeHash(['parallel-review',ticket,assignment,id,evidence,chars,short,
    producers.map(p=>[p.instanceId,p.status,p.ticketId??null,p.assignmentId??null,p.evidenceRef,
      p.chars,p.summary_range_utf16,p.preview])]);
}

function cardProof(card) {
  const {ticket_id:ticket,assignment_id:assignment,review_id:id,evidence_ref:evidence,summary,chars}=card;
  if (typeof summary!=='string' || !Number.isSafeInteger(chars) || chars<0) return;
  if (card.parallel_producers!==undefined)
    return parallelProof(ticket,assignment,id,evidence,chars,card.parallel_producers,card);
  return reviewKey(ticket,assignment,id,evidence,summary,chars);
}

function parallelTicketProof(ticket,assignment,review,card) {
  const {summary,id,evidenceRef}=review;
  const producers=card.parallel_producers;
  if (card.chars!==summary.length || card.evidence_ref!==evidenceRef || !Array.isArray(producers) ||
      assignment.executionTargets!==undefined &&
      JSON.stringify(assignment.executionTargets)!==JSON.stringify(producers.map(p=>p?.instanceId))) return;
  // Only the admitted card knows each body's UTF-16 length. A report can
  // quote any heading, so consume contiguous sections exactly as the writer did.
  let offset=0;
  for (const p of producers) {
    if (!Number.isSafeInteger(p?.chars) || p.chars<0) return;
    const heading='### Parallel Target: '+p.instanceId+' ('+p.status+')\n';
    const start=offset+heading.length,end=start+p.chars,range=p.summary_range_utf16;
    if (!summary.startsWith(heading,offset) || !Array.isArray(range) || range.length!==2 ||
        range[0]!==start || range[1]!==end || !summary.startsWith('\n\n',end) ||
        p.preview!==summary.slice(start,Math.min(start+600,end)).replace(/[\ud800-\udbff]$/,'')) return;
    offset=end+2;
  }
  let manifest;
  try { manifest=JSON.parse(summary.slice(offset)); } catch { return; }
  const entries=manifest?.parallel_producers;
  if (manifest?.evidence_ref!==evidenceRef || !Array.isArray(entries) || entries.length!==producers.length ||
      entries.some((entry,i)=>entry?.instanceId!==producers[i].instanceId || entry.status!==producers[i].status ||
        (entry.ticketId??null)!==(producers[i].ticketId??null) || (entry.assignmentId??null)!==(producers[i].assignmentId??null) ||
        entry.evidence_ref!==producers[i].evidenceRef)) return;
  return parallelProof(ticket,assignment.id,id,evidenceRef,summary.length,producers,card);
}

// Match Core's original CAS chain, including superseded reviews. Never infer a
// review from the latest assignment, a summary, or the Router's tool arguments.
export function reviewProofs(ticket,card) {
  const proofs=new Map();
  if(typeof ticket.id!=='string'||!Array.isArray(ticket.assignments))return proofs;
  for(const assignment of ticket.assignments){
    if(typeof assignment?.id!=='string'||!Array.isArray(assignment.resultReviews))continue;
    let previous;
    for(const review of assignment.resultReviews){
      const {id,evidenceRef,contextRef,summary}=review??{};
      if(typeof summary!=='string'||typeof evidenceRef!=='string'||typeof contextRef!=='string'||
         id!==key('result-review',ticket.id,assignment.id,evidenceRef,contextRef,...(previous?[previous]:[])))break;
      const full=reviewKey(ticket.id,assignment.id,id,evidenceRef,summary.slice(0,600),summary.length);
      proofs.set(full,full);
      if (card?.parallel_producers && card.review_id===id) {
        const parallel=parallelTicketProof(ticket.id,assignment,review,card);
        if (parallel) proofs.set(parallel,full);
      }
      previous=id;
    }
  }
  return proofs;
}

export function reviewKeys(ticket) {
  const keys=[...reviewProofs(ticket).keys()];
  return keys.length?{reviewKeys:keys}:{};
}

// Only the actual acknowledged native steer can authenticate the card bytes.
export function reviewAdmission(row,record) {
  const {id,input,hash,state,authority}=record;
  if(state!=='acknowledged'||row.state!==state||authority?.role!=='orchestrator'||input?.mode!=='steer'||
     typeof input.text!=='string'||!input.text.startsWith('{')||
     row.id!==id||id!==nativeHash([input.sessionId,input.requestId])||row.hash!==hash||hash!==nativeHash(input))return {};
  let card;
  try{card=JSON.parse(input.text);}catch{return {};}
  if(card?.kind!=='result_review'||!input.requestId||reviewRequest(card)!==input.requestId||
     typeof card.ticket_id!=='string'||typeof card.assignment_id!=='string')return {};
  const proof=cardProof(card);
  return proof ? {reviewAdmission:nativeHash([input.sessionId,input.requestId,input.text]),reviewTicket:card.ticket_id,
    reviewKey:proof} : {};
}

function reviewRelay(binding,data,payload,requestId=reviewRequest(payload)) {
  const block=data.content?.[0];
  if(!requestId||!binding.historyId||data.source?.kind!=='dsh-superagent'||data.source.form!=='relay'||Object.keys(data.source).length!==2||
      data.role!=='user'||
      data.id!=='dsh-superagent:'+requestId||!Array.isArray(data.content)||data.content.length!==1||
      block?.type!=='text'||typeof block.text!=='string')return 'unverified';
  return nativeHash([binding.sessionId,requestId,block.text]);
}

// Called only after replay has verified the matching native steer and its exact bytes.
export function scopedReviewProof(binding,data,card,request,hasSuccessor) {
  const { sessionId } = binding, seq=request?.routerRequestSeq, address=reviewAddress(card);
  if (card?.kind!=='result_review' || !address || !Number.isSafeInteger(seq) || seq<1 ||
      card.retry_of_request!==undefined && card.retry_of_request>=seq ||
      !request.ticketId || request.ticketId!==card.ticket_id || !request.assignmentId || request.assignmentId!==card.assignment_id ||
      !/^router\/[^/]+\/[^/]+\/e[1-9]\d*$/.test(sessionId)) return;
  const expected='router:request:'+key(request.instanceId,address.logical);
  if (request.requestKey!==undefined && request.requestKey!==expected) return;
  // A legacy row can lose its snapshot index when a newer epoch arrives.
  // Its sequence address still commits to the complete logical request ID.
  const sequence=key(sessionId,address.logical,String(seq));
  if (reviewRelay(binding,data,card,sequence)==='unverified') {
    if (request.attempt===2 || reviewRelay(binding,data,card)==='unverified') return;
    if (!request.requestKey && !hasSuccessor?.(request,expected)) return;
  }
  return cardProof(card);
}

/** Correlation is based on persisted task identities; a Session is never one task trace. */
export class Correlations {
  incoming = new Map();
  outgoing = new Map();
  ticketAliases = new Map();
  parentAssignments = new Map();
  receivedSubmits = new Map();
  retryRequests = new Map();
  constructor(store) { this.store=store; this.links=new Map(); this.turns=new Map(); this.requests=new Map();this.turnStarts=new Map();this.worksByMessage=new Map();this.routerTurns=new Map(); }
  // Capture only mutations made by this synchronous page. Copying every
  // historical binding for each table would make idle refreshes expensive.
  atomicPage(run) {
    const db = this.store.db, parent = this.undo, undo = [];
    // An external BEGIN has no commit hook for our JS state. Leave the
    // collection pending until this reader can own the outer transaction.
    if (db.isTransaction !== false && !parent) return false;
    db.exec('SAVEPOINT log_page');
    this.undo = undo;
    try {
      run();
      db.exec('RELEASE log_page');
      if (parent) for (const revert of undo) parent.push(revert);
      return !parent;
    } catch (error) {
      try { db.exec('ROLLBACK TO log_page; RELEASE log_page'); }
      finally {
        for (let i = undo.length - 1; i >= 0; i--) undo[i]();
        this.store.traceCache = null;
      }
      throw error;
    } finally { this.undo = parent; }
  }
  put(map, key, value) {
    if (this.undo) {
      const had = map.has(key), before = map.get(key);
      this.undo.push(() => had ? map.set(key,before) : map.delete(key));
    }
    map.set(key,value);
  }
  include(set, value) {
    if (set.has(value)) return;
    this.undo?.push(() => set.delete(value));
    set.add(value);
  }
  key(org,kind,id) { return `${org}\0${kind}\0${id}`; }
  find(org,refs={}) {
    for(const kind of ['ticketId','commandId','triggerId','delegationId']) {
      const link=refs[kind]&&this.links.get(this.key(org,kind,refs[kind])); if(link)return link;
    }
    if(refs.workRef)return {traceId:`work:${org}:${refs.workRef}`,refs};
    return {traceId:refs.ticketId?`ticket:${org}:${refs.ticketId}`:null,refs};
  }
  // Core can identify a ticket and its triggers before Gateway names the
  // work. Keep those explicit pairs across pages, independent of JSON caches.
  core(org, refs) {
    if (refs.ticketId && (refs.triggerId || refs.commandId)) {
      const key = this.key(org,'ticketId',refs.ticketId);
      if (!this.ticketAliases.has(key)) this.put(this.ticketAliases,key,new Map());
      const aliases = this.ticketAliases.get(key);
      for (const kind of ['triggerId','commandId']) if (refs[kind]) {
        const alias = this.key(org,kind,refs[kind]);
        if (!aliases.has(alias)) this.put(aliases,alias,{ [kind]: refs[kind] });
      }
    }
    const link = this.find(org,refs);
    this.remember(org,refs,link.traceId);
    return link;
  }
  remember(org,refs,traceId,visited=new Set()) {
    if(!traceId)return;
    let changed=false;
    for(const kind of ['ticketId','commandId','triggerId','delegationId']) if(refs[kind]) {
      const key=this.key(org,kind,refs[kind]),old=this.links.get(key);
      const nextRefs={...old?.refs,...refs};
      const sameTrace=old?.traceId===traceId;
      const sameRefs=sameTrace && JSON.stringify(old.refs)===JSON.stringify(nextRefs);
      if(!sameTrace)this.store.relink(kind,refs[kind],traceId,org);
      if(!sameRefs){
        this.put(this.links,key,{traceId,refs:nextRefs});
        changed=true;
      }
    }
    if(changed)this.relateRouter(org);
    if(!refs.ticketId || !traceId.startsWith('work:'))return;
    const parentKey=this.key(org,'ticketId',refs.ticketId);
    if(visited.has(parentKey))return;
    visited.add(parentKey);
    for (const [key, alias] of this.ticketAliases.get(parentKey) ?? []) {
      const prior = this.links.get(key)?.traceId;
      if (!prior || prior === `ticket:${org}:${refs.ticketId}`)
        this.remember(org,{...alias, ticketId:refs.ticketId, workRef:this.links.get(parentKey)?.refs.workRef},traceId,visited);
    }
    for(const edge of this.outgoing.get(parentKey)?.values()??[])this.linkDelegation(edge,traceId,visited);
  }
  linkDelegation(edge,traceId,visited) {
    const {parent,request,snapshot}=edge;
    const childKey = this.key(request.targetInstanceId, 'delegationId', request.delegationId);
    const child = this.incoming.get(childKey);
    if (!snapshot?.ticketId) {
      // No child Ticket exists during preparation. Require the actual parent
      // assignment and both sides of the same immutable submit before linking
      // only preparation events. Never invent a child ticket or admission.
      const ticket = this.parentAssignments.get(this.key(parent, 'ticketId', request.parentTicketId));
      const received = this.receivedSubmits.get(childKey);
      if (child || ticket?.decision !== request.parentDecisionId || !ticket?.assignments.has(request.parentAssignmentId) ||
          received?.source !== parent || received.hash !== edge.submitHash) return;
      this.remember(request.targetInstanceId, { delegationId: request.delegationId }, traceId, visited);
      return;
    }
    if(!child || child.id!==snapshot.ticketId || child.authority.parentInstanceId!==parent
      || child.authority.parentTicketId!==request.parentTicketId || child.authority.parentAssignmentId!==request.parentAssignmentId
      || child.authority.parentDecisionId!==request.parentDecisionId)return;
    this.remember(request.targetInstanceId,{ticketId:child.id,delegationId:request.delegationId},traceId,visited);
  }
  delegationOut(parent, request, snapshot, attempted) {
    if (!request?.targetInstanceId || snapshot && (snapshot.childInstanceId !== request.targetInstanceId ||
        snapshot.delegationId !== request.delegationId || snapshot.parentTicketId !== request.parentTicketId ||
        snapshot.parentAssignmentId !== request.parentAssignmentId)) return;
    const { targetInstanceId: target, parentTicketId: ticket, parentAssignmentId: assignment, delegationId: id } = request;
    if (!snapshot?.ticketId && (attempted !== true || request.operation !== 'submit' || snapshot?.assignmentId ||
        ![target, ticket, assignment, request.parentDecisionId, id].every(value => typeof value === 'string' && value) ||
        request.commandId !== key(id, 'submit') || !Array.isArray(request.path) || request.path.at(-1) !== parent ||
        request.path.includes(target) || new Set(request.path).size !== request.path.length ||
        ![key('delegation', parent, ticket, assignment), key('delegation', parent, ticket, assignment, target)].includes(id))) return;
    const parentKey = this.key(parent, 'ticketId', ticket);
    if (!this.outgoing.has(parentKey)) this.put(this.outgoing,parentKey,new Map());
    // Keep immutable identifiers and the digest, not potentially large task materials.
    const edge = { parent, request: { targetInstanceId: target, delegationId: id, parentTicketId: ticket,
      parentAssignmentId: assignment, parentDecisionId: request.parentDecisionId },
      ...(snapshot?.ticketId ? { snapshot: { ticketId: snapshot.ticketId } } : { submitHash: nativeHash(request) }) };
    this.put(this.outgoing.get(parentKey),id,edge);
    const trace = this.find(parent, { ticketId: ticket }).traceId;
    if (trace?.startsWith('work:')) this.linkDelegation(edge, trace, new Set([parentKey]));
  }
  sessionRefs(org, sessionKey, requestId) {
    if (typeof sessionKey === 'string' && sessionKey.startsWith('delegation-retry:')) {
      if (!preparationRequest({ role: 'jarvis', sessionKey, requestId })) return {};
      // sessionKey is always redacted at rest. Preserve a non-reversible pair
      // digest to join native events that arrived before their ingress record.
      const preparationBinding = nativeHash([sessionKey, requestId]);
      const bound = this.retryRequests.get(this.key(org, 'retry', requestId));
      return bound?.preparationBinding === preparationBinding ? bound : { preparationBinding };
    }
    return sessionRefs(sessionKey, requestId);
  }
  retryBindings(org, { source, request, preparation }, submitHash) {
    if (!preparation || preparation.continuation || preparation.bindingHash !== nativeHash([source, submitHash])) return;
    const { number, suspendedNonce = 0 } = preparation, { delegationId } = request;
    if (!Number.isSafeInteger(number) || number < 1 || number > MAX_PREPARATION_ATTEMPTS ||
        !Number.isSafeInteger(suspendedNonce) || suspendedNonce < 0 || suspendedNonce > MAX_PREPARATION_ATTEMPTS) return;
    // A later checkpoint replaces the prior attempt number. Reconstruct bounded
    // candidate pairs. A request or native event must match *both* stored IDs.
    for (let count = 1; count <= number; count++) for (let nonce = 0; nonce <= Math.min(count - 1, suspendedNonce); nonce++) {
      const { sessionKey, requestId } = preparationInvocation(delegationId, count, nonce);
      if (!sessionKey.startsWith('delegation-retry:')) continue;
      const index = this.key(org, 'retry', requestId);
      if (this.retryRequests.has(index)) continue;
      const refs = { preparationBinding: nativeHash([sessionKey, requestId]), delegationId };
      this.put(this.retryRequests,index,refs);
      this.store.attachRequest(org, requestId, refs);
      const traceId = this.find(org, refs).traceId;
      if (traceId) this.store.relink('delegationId', delegationId, traceId, org);
    }
  }
  receivedSubmit(org, record) {
    const { request, source } = record;
    const submit = record.commands?.[request?.commandId];
    if (!source || request?.targetInstanceId !== org || typeof request.delegationId !== 'string' ||
        request.operation !== 'submit' || !submit?.hash ||
        submit.hash !== nativeHash(request) || submit.hash !== nativeHash(submit.request)) return;
    this.put(this.receivedSubmits,this.key(org, 'delegationId', request.delegationId), { source, hash: submit.hash });
    this.retryBindings(org, record, submit.hash);
    const parentKey = this.key(source, 'ticketId', request.parentTicketId);
    const edge = this.outgoing.get(parentKey)?.get(request.delegationId);
    const trace = this.find(source, { ticketId: request.parentTicketId }).traceId;
    if (edge && trace?.startsWith('work:')) this.linkDelegation(edge, trace, new Set([parentKey]));
  }
  delegationIn(org,ticket) {
    if (ticket.id && ticket.decisionId && Array.isArray(ticket.assignments))
      this.put(this.parentAssignments,this.key(org, 'ticketId', ticket.id), {
        decision: ticket.decisionId, assignments: new Set(ticket.assignments.map(assignment => assignment.id)),
      });
    const authority=ticket.mandate?.basis?.via==='delegation' && ticket.mandate.basis.delegation;
    if(!authority?.delegationId)return;
    this.put(this.incoming,this.key(org,'delegationId',authority.delegationId),{id:ticket.id,authority});
    const parent=authority.parentInstanceId, key=this.key(parent,'ticketId',authority.parentTicketId);
    const edge=this.outgoing.get(key)?.get(authority.delegationId);
    const trace=this.find(parent,{ticketId:authority.parentTicketId}).traceId;
    if(edge && trace?.startsWith('work:'))this.linkDelegation(edge,trace,new Set([key]));
  }
  relateRouter(org) {
    for(const turn of this.routerTurns.values())if(turn.organizationId===org){
      for(const triggerId of turn.triggerIds){const work=this.find(org,{triggerId}).refs?.workRef;if(work)this.include(turn.workRefs,work);}
      for(const commandId of turn.commandIds){const work=this.find(org,{commandId}).refs?.workRef;if(work)this.include(turn.workRefs,work);}
      if(turn.nativeTurn!==undefined){
        const triggerList=[...turn.triggerIds],workList=[...turn.workRefs];
        const sig=JSON.stringify([[...triggerList].sort(),[...workList].sort()]);
        if(turn.lastPersisted!==sig){
          this.store.relateTurn(turn.sessionId,turn.nativeTurn,{relatedTriggerIds:triggerList,relatedWorkRefs:workList},turn.historyId);
          const previous = turn.lastPersisted;
          this.undo?.push(() => { if (previous === undefined) delete turn.lastPersisted; else turn.lastPersisted = previous; });
          turn.lastPersisted=sig;
        }
      }
    }
  }
  userRequest(org,turn) {
    if(!turn?.requestId)return;
    const refs=attributedRefs({userMessageId:turn.id,conversationId:turn.conversationId,generation:turn.generation},
      operationAttribution(turn.attribution,org,'jarvis'));
    const works=this.worksByMessage.get(this.key(org,'message',turn.id));if(works)refs.relatedWorkRefs=[...works];
    const key=this.key(org,'request',turn.requestId),prev=this.requests.get(key);
    if(prev && JSON.stringify(prev)===JSON.stringify(refs))return;
    this.put(this.requests,key,refs);this.store.attachRequest(org,turn.requestId,refs);
  }
  command(org,command,extra={}) {
    const refs={workRef:command.workRef,commandId:command.id,triggerId:command.triggerId,
      userMessageId:command.origin?.userMessageId,conversationId:command.origin?.conversationId,...extra};
    const existing=this.find(org,refs),traceId=existing.traceId?.startsWith('work:')?existing.traceId:`work:${org}:${command.workRef}`;
    let addedWork=false;
    if(command.origin?.userMessageId){
      const key=this.key(org,'message',command.origin.userMessageId),works=this.worksByMessage.get(key)??new Set();
      if(!works.has(command.workRef)){this.include(works,command.workRef);this.put(this.worksByMessage,key,works);addedWork=true;}
    }
    if(addedWork)this.store.relatedWork(org,command.origin?.userMessageId,command.workRef);
    this.remember(org,refs,traceId); return {traceId,refs};
  }
  event(binding,event) {
    const owner=binding.historyId??binding.sessionId;
    const data=event.data??{},starts=this.turnStarts.get(owner)??new Map();
    if(event.type==='turn/start'&&data.turn!==undefined){this.put(starts,event.seq,data.turn);this.put(this.turnStarts,owner,starts);}
    let prior=-1,previousTurn;for(const [seq,turn] of starts)if(seq<=event.seq&&seq>prior){prior=seq;previousTurn=turn;}
    if(data.turn===undefined){const persisted=this.store.turnStart(binding.sessionId,event.seq,binding.historyId);if(persisted&&persisted.seq>prior)previousTurn=persisted.turn;}
    const nativeTurn=data.turn??previousTurn,turnKey=`${owner}\0${nativeTurn}`;
    let refs={...binding.refs,sessionId:binding.sessionId,...(nativeTurn!==undefined?{nativeTurn}:{})};
    if(event.type==='user/message' && !['compact-checkpoint','runtime-context','time-context'].includes(data.source?.kind)) {
      const source=data.source??{},requestId=source.rpcId??source.requestId;
      const payload=payloadOf(data),internal=source.kind==='superjarvis-process'&&source.instanceId===binding.organizationId;
      const preparation=binding.role==='jarvis'&&typeof binding.refs?.sessionKey==='string'&&preparationSession(binding.refs.sessionKey);
      const trusted=!preparation||internal&&source.sessionKey===binding.refs.sessionKey&&(!source.role||source.role===binding.role);
      const review=binding.role==='router'&&payload?.kind==='result_review';
      if(review)refs.reviewRelay=reviewRelay(binding,data,payload);
      if(!review&&trusted&&requestId)refs={...refs,requestId,...this.requests.get(this.key(binding.organizationId,'request',requestId))};
      if(!review&&trusted&&internal) {
        if(source.sessionKey===binding.refs?.sessionKey)Object.assign(refs,this.sessionRefs(binding.organizationId,source.sessionKey,source.requestId));
        for(const key of ['sessionKey','requestId'])if(source[key])refs[key]=source[key];
        if(!preparation)for(const key of ['ticketId','assignmentId','triggerId'])if(typeof payload?.[key]==='string')refs[key]=payload[key];
      }
      const legacy=(source.kind==='dsh-superagent'||source.kind==='plugin'&&source.plugin==='dsh-superagent')&&/^dsh-superagent:[a-f0-9]{32}$/.test(data.id??'');
      const retry=payload?.kind==='resume_candidate'&&legacy&&source.form==='relay'&&data.role==='user'
        &&typeof payload.eval_id==='string'&&Number.isSafeInteger(payload.retry_of_turn)&&payload.retry_of_turn>=0
        &&data.id==='dsh-superagent:'+key('router-retry:'+payload.eval_id+':'+payload.retry_of_turn);
      if(binding.role==='router'&&((internal||legacy)&&payload?.kind==='candidate'||retry)){
        if(legacy&&typeof payload.trigger_id==='string')refs.triggerId=payload.trigger_id;
        if(legacy&&typeof payload.dispatch?.command_id==='string')refs.commandId=payload.dispatch.command_id;
        const turn=this.routerTurns.get(turnKey)??{organizationId:binding.organizationId,sessionId:binding.sessionId,historyId:binding.historyId,nativeTurn,triggerIds:new Set(),commandIds:new Set(),workRefs:new Set()};
        if(refs.triggerId)this.include(turn.triggerIds,refs.triggerId);if(refs.commandId)this.include(turn.commandIds,refs.commandId);
        if(legacy)for(const peer of payload.batch??[])if(typeof peer?.trigger_id==='string')this.include(turn.triggerIds,peer.trigger_id);
        this.put(this.routerTurns,turnKey,turn);this.relateRouter(binding.organizationId);
      }
      // Router may receive several candidates in one model turn. Shared model/tool events retain all explicit related tasks.
      const inputAttribution=eventAttribution(event,binding.organizationId,binding.role,refs);
      refs=attributedRefs(refs,inputAttribution);
      const context=binding.role==='router'?{...binding.refs,sessionId:binding.sessionId,nativeTurn,
        ...(inputAttribution && {attribution:inputAttribution})}:refs;
      if((this.turns.get(turnKey)?.sessionSeq??-1)<event.seq)this.put(this.turns,turnKey,{...context,sessionSeq:event.seq});
    }else if(nativeTurn!==undefined){
      const latest=this.turns.get(turnKey);
      const persisted=latest?.sessionSeq<=event.seq ? latest : this.store.turnContext(binding.sessionId,nativeTurn,event.seq,binding.historyId);
      if(persisted){
        const context=binding.role==='router'?{relatedWorkRefs:persisted.relatedWorkRefs,relatedTriggerIds:persisted.relatedTriggerIds,
          ...(persisted.attribution && {attribution:persisted.attribution})}:persisted;
        const {callId,toolName,observedAt,timeBasis,sessionSeq,...turnRefs}=context;refs={...refs,...turnRefs};
      }
    }
    if(refs.requestId)refs={...refs,...this.requests.get(this.key(binding.organizationId,'request',refs.requestId))};
    if(binding.role==='jarvis'&&refs.sessionKey===binding.refs?.sessionKey&&refs.sessionKey?.startsWith('delegation-retry:'))
      Object.assign(refs,this.sessionRefs(binding.organizationId,refs.sessionKey,refs.requestId));
    if(refs.userMessageId){const works=this.worksByMessage.get(this.key(binding.organizationId,'message',refs.userMessageId));if(works)refs.relatedWorkRefs=[...works];}
    const callId=data.callId??data.message?.callId??data.message?.toolCallId;
    if(callId){
      refs.callId=callId;
      refs.toolName=event.type==='tool/result'
        ?this.store.pairedCall({...refs,historyId:binding.historyId},event)?.toolName
        :data.name;
    }
    const router=this.routerTurns.get(turnKey);if(router){refs.relatedTriggerIds=[...router.triggerIds];refs.relatedWorkRefs=[...new Set([...(refs.relatedWorkRefs??[]),...router.workRefs])];}
    const envelope=eventAttribution(event,binding.organizationId,binding.role,refs) ??
      operationAttribution(refs.attribution,binding.organizationId,binding.role,refs);
    refs=attributedRefs(refs,envelope);
    if(envelope && event.type==='turn/start' && (this.turns.get(turnKey)?.sessionSeq??-1)<event.seq)
      this.put(this.turns,turnKey,{...refs,sessionSeq:event.seq});
    const link=this.find(binding.organizationId,refs);
    refs={...stableRefs(link.refs),...refs};
    const traceId=(binding.role==='router'&&!envelope?null:link.traceId)??`turn:${owner}:${nativeTurn??'event-'+event.seq}`;
    if(event.type==='user/message'&&nativeTurn!==undefined&&binding.role!=='router'&&!envelope)this.store.linkTurn(binding.sessionId,nativeTurn,refs,traceId,binding.historyId);
    return {refs,traceId};
  }
}
