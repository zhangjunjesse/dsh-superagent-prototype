import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync,readFileSync,mkdirSync,writeFileSync,realpathSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { OperationLogs } from './index.mjs';
import { redact,redactText } from './redact.mjs';
import { LogStore,parseQuery,readModelUsage } from './store.mjs';
import { NativeJournal } from '../process-runtime/native-journal.mjs';
import { available, nativeFixture } from '../process-runtime/native-host-fixture.mjs';
import { reviewAdmission } from './correlation.mjs';

const event=(seq,type,data={})=>({seq,time:1700000000000+seq,type,data});
const hash=value=>createHash('sha256').update(value).digest('hex');
const identity=(...parts)=>hash(JSON.stringify(parts));

test('out-of-order confirmed delegation edges relink the leaf execution to the original group trace',async t=>{
  const ui=await fixture(t), sources=ui.logs.sources, org=id=>({organizationId:id,organizationName:id});
  function edge(parent,child,parentId,childId,delegationId) {
    const request={targetInstanceId:child,parentTicketId:parentId,parentAssignmentId:'a-'+parentId,parentDecisionId:'d-'+parentId,delegationId};
    const snapshot={...request,childInstanceId:child,ticketId:childId};
    const authority={...request,parentInstanceId:parent};
    sources.coreRow('ticket',{id:childId,value:JSON.stringify({id:childId,mandate:{basis:{via:'delegation',delegation:authority}}})},org(child),'core:'+child);
    sources.processRow({key:'process-delegation:out:'+delegationId,value:JSON.stringify({request,snapshot})},org(parent));
  }
  edge('manager','research','middle','leaf','second');
  edge('root','manager','top','middle','first');
  const worker={...ui.logs.sessions.get('known-session'),...org('research'),role:'worker',historyId:hash('leaf'),refs:{ticketId:'leaf'}};
  const report=seq=>ui.logs.sessionEvent(worker,event(seq,'assistant/message',{turn:1,step:seq+1,
    message:{source:{kind:'model',provider:'deepseek',model:'chat'}},usage:{inputTokens:6,outputTokens:2,totalTokens:8}}),false);
  report(0);
  assert.deepEqual(readModelUsage(ui.logs.dataFile).items[0].workRefs,[]);
  assert.equal(readModelUsage(ui.logs.dataFile).items[0].countableForWork,false);
  sources.coreRow('ticket',{id:'unrelated',value:JSON.stringify({id:'unrelated'})},org('research'),'core:research');
  ui.logs.links.command('root',{id:'cmd',workRef:'JW-chain',origin:{}},{ticketId:'top'});
  const linked=await ui.list({trace:'work:root:JW-chain'});
  assert.ok(linked.some(row=>row.organizationId==='research'&&row.refs.ticketId==='leaf'&&row.event==='core/ticket/snapshot'));
  assert.ok(!linked.some(row=>row.refs.ticketId==='unrelated'));
  report(1);
  const usage=readModelUsage(ui.logs.dataFile).items.filter(row=>row.historyId===hash('leaf'));
  assert.equal(usage.length,2);
  for(const row of usage){
    assert.deepEqual(row.workRefs,['JW-chain']);
    assert.equal(row.workOrganizationId,'root');
    assert.equal(row.organizationId,'research');
    assert.ok(row.countable);
    assert.equal(row.countableForWork,true);
  }
});
function syntheticStore(file) {
  const db=new DatabaseSync(file);db.exec(`CREATE TABLE turns(id TEXT,value TEXT);CREATE TABLE session_switches(id TEXT,value TEXT);
    CREATE TABLE trigger(id TEXT,value TEXT);CREATE TABLE disposition(id TEXT,value TEXT);CREATE TABLE decision(id TEXT,value TEXT);
    CREATE TABLE ticket(id TEXT,value TEXT);CREATE TABLE outbox(id TEXT,value TEXT);CREATE TABLE effect(kind TEXT,key TEXT,value TEXT,attempts INTEGER,error TEXT,due INTEGER,since TEXT);
    CREATE TABLE kv(key TEXT,value TEXT);CREATE TABLE commands(id TEXT,value TEXT,transport TEXT,attempts INTEGER,error TEXT,consumption TEXT);
    CREATE TABLE work_links(work_ref TEXT,value TEXT);CREATE TABLE events(id TEXT,value TEXT);CREATE TABLE deliveries(batch_id TEXT,value TEXT);`);
  return db;
}
async function fixture(t,{events=[],core=false,system,rows=[]}={}) {
  const directory=mkdtempSync(join(tmpdir(),'operation-logs-')),db=syntheticStore(join(directory,'business.sqlite')),opened=[],listeners=new Set();
  const runtime={agent:{id:'known-session'},store:{db,sessionBinding:()=>({dshSessionId:'known-session',conversationId:'conversation-a',generation:0})}};
  for(const turn of rows)db.prepare('INSERT INTO turns VALUES (?,?)').run(turn.id,JSON.stringify(turn));
  const history=new Map([['known-session',events]]),services={};if(core)services.orchestrator={masterId:'router-session',store:{db}};
  const ctx={get:name=>services[name],on(name,callback){assert.equal(name,'session/event');listeners.add(callback);return()=>listeners.delete(callback);},
    sessionPersistence:{async open(id,access){opened.push(id);assert.equal(access,'read');return {async read(offset,length){return {events:(history.get(id)??[]).slice(offset,offset+length)};},async close(){}};}}};
  const logs=new OperationLogs(ctx,{dataFile:join(directory,'logs.sqlite'),runtime,system}),cleanup=[];await logs.start();
  t.after(async()=>{await logs.close();for(const close of cleanup)await close();try{db.close();}catch{}rmSync(directory,{recursive:true,force:true});});
  return {logs,db,directory,ctx,services,opened,history,cleanup,emit:(id,value)=>{for(const listener of listeners)listener({id},value);},runtime,list:async query=>(await logs.list(new URLSearchParams(query))).items};
}

test('redacts common authentication headers, env secrets, tokens, embedded JSON/YAML and numeric secrets before persistence',async t=>{
  const values={password:1234,pin:4567,token:345,'x-auth-token':'auth-canary',AWS_SECRET_ACCESS_KEY:'aws-canary',AWS_ACCESS_KEY_ID:'keyid-canary',
    targetToken:'target-canary',questionToken:'question-canary',maxTokens:100,tokens:23,usage:{inputTokens:12},
    text:'Authorization: Basic YmFzaWMtY2FuYXJ5\nCookie: a=cookie-canary; b=second-cookie-canary\nSet-Cookie: sid=set-cookie-canary; HttpOnly\napi_key: yaml-canary\nAWS_SECRET_ACCESS_KEY=env-canary\nrequest {"x-auth-token":"json-canary"}\nhttps://a.test/path?token=url-canary&maxTokens=100',
    embedded:JSON.stringify({password:'embedded-canary'}),header:{Authorization:'Bearer bearer-canary'}};
  const clean=redact(values),text=JSON.stringify(clean);for(const value of ['1234','4567','345','auth-canary','aws-canary','keyid-canary','target-canary','question-canary','YmFzaWMtY2FuYXJ5','cookie-canary','second-cookie-canary','set-cookie-canary','yaml-canary','env-canary','json-canary','url-canary','embedded-canary','bearer-canary'])assert.equal(text.includes(value),false,value);
  assert.equal(clean.maxTokens,100);assert.equal(clean.tokens,23);assert.equal(clean.usage.inputTokens,12);
  for(const name of ['secret','pwd','credentials','connectionString','X-Auth-Token','JARVIS_DSH_MODEL_KEY'])assert.equal(redactText('tool stdout: '+name+'=prefixed-canary').includes('prefixed-canary'),false,name);
  const ui=await fixture(t);ui.emit('known-session',event(0,'tool/call',{turn:1,step:1,callId:'call-a',name:'pwsh',arguments:JSON.stringify(values)}));
  const [entry]=await ui.list({});assert.equal(JSON.stringify(await ui.logs.detail(entry.id)).includes('env-canary'),false);
  const stored=ui.logs.store.db.prepare('SELECT detail FROM entries').all().map(row=>row.detail).join();assert.equal(stored.includes('env-canary'),false);
});

test('GitHub CLI credentials are redacted in archived tool arguments and stdout while usage remains readable', async t => {
  const names = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
  const env = Object.fromEntries(names.map((name, i) => [name, `synthetic-argument-${i}`]));
  const stdout = names.map((name, i) => `tool stdout: ${name}=synthetic-output-${i}`).join('\n');
  const counts = { maxTokens: 100, tokens: 23, usage: { inputTokens: 12 } };
  const call = { turn: 1, step: 1, callId: 'github-cli', name: 'pwsh' };
  const ui = await fixture(t, { events: [
    event(0, 'tool/call', { ...call, arguments: JSON.stringify({ env, ...counts }) }),
    event(1, 'tool/result', { turn: 1, step: 1, message: {
      callId: call.callId, isError: false, content: [{ type: 'text', text: stdout }],
    } }),
  ] });
  const items = await ui.list({});
  const details = await Promise.all(items.map(item => ui.logs.detail(item.id)));
  const archived = ui.logs.store.db.prepare('SELECT * FROM entries').all();
  for (const [surface, rows] of Object.entries({ archived, items, details })) {
    const leaked = JSON.stringify(rows).match(/synthetic-(?:argument|output)-\d+/g) ?? [];
    assert.deepEqual([...new Set(leaked)].sort(), [], surface);
  }
  const args = details.find(row => row.event === 'tool/call').detail.sessionEvent.data.arguments;
  const result = details.find(row => row.event === 'tool/result').detail.sessionEvent.data.message;
  assert.deepEqual(JSON.parse(args), { env: Object.fromEntries(names.map(name => [name, '[REDACTED]'])), ...counts });
  assert.equal(result.content[0].text, names.map(name => `tool stdout: ${name}=[REDACTED]`).join('\n'));
});

test('GitHub CLI credential assignments respect quoting and preserve unrelated diagnostics', () => {
  const diagnostics = { GH_TOKEN_COUNT: 5, GITHUB_TOKENS: 8, GITHUB_ENTERPRISE_TOKEN_STATUS: 'absent', inputTokens: 12 };
  assert.deepEqual(redact({ ...diagnostics, gh_token: 'synthetic-value' }), { ...diagnostics, gh_token: '[REDACTED]' });
  assert.equal(redactText(`$env:GITHUB_TOKEN = "offline value"; echo GH_TOKEN_COUNT=5`),
    '$env:GITHUB_TOKEN = [REDACTED]; echo GH_TOKEN_COUNT=5');
  assert.equal(redactText("export GH_ENTERPRISE_TOKEN='offline; value' && gh status"),
    'export GH_ENTERPRISE_TOKEN=[REDACTED] && gh status');
  assert.equal(redactText('request {"GITHUB_ENTERPRISE_TOKEN":"offline value","tokens":8}'),
    'request {"GITHUB_ENTERPRISE_TOKEN":[REDACTED],"tokens":8}');
});

test('archived GitHub CLI assignments keep line boundaries, escaped quotes and explicit environment paths distinct', async t => {
  const text = [
    'GH_TOKEN=',
    'GITHUB_TOKEN = "synthetic-canary"',
    'GH_TOKEN=',
    'usage=50',
    "$env:GH_TOKEN='prefix''synthetic-suffix'; echo done",
    'env.GITHUB_TOKEN=synthetic-dotted',
    'process.env.GH_ENTERPRISE_TOKEN="prefix`"synthetic-escaped"; keep=1',
    'trace.env.GH_TOKEN=label env.GH_TOKEN_COUNT=7',
  ].join('\n');
  const ui = await fixture(t, { events: [
    event(0, 'tool/result', { turn: 1, step: 1, message: {
      callId: 'env-check', isError: false, content: [{ type: 'text', text }],
    } }),
  ] });
  const [entry] = await ui.list({});
  const archived = ui.logs.store.db.prepare('SELECT * FROM entries').all();
  const leaked = JSON.stringify(archived).match(/synthetic-(canary|suffix|dotted|escaped)/g) ?? [];
  assert.deepEqual([...new Set(leaked)].sort(), [], 'archived tool result');
  const { detail } = await ui.logs.detail(entry.id);
  assert.equal(detail.sessionEvent.data.message.content[0].text, [
    'GH_TOKEN=',
    'GITHUB_TOKEN = [REDACTED]',
    'GH_TOKEN=',
    'usage=50',
    '$env:GH_TOKEN=[REDACTED]; echo done',
    'env.GITHUB_TOKEN=[REDACTED]',
    'process.env.GH_ENTERPRISE_TOKEN=[REDACTED]; keep=1',
    'trace.env.GH_TOKEN=label env.GH_TOKEN_COUNT=7',
  ].join('\n'));
});

test('multiline assignments redact values and escaped line continuations without hiding the next key', async t => {
  const text = [
    'password:\n  synthetic-pass',
    'api_key=\r\n  "synthetic-value"',
    'request {"token":\n "synthetic-secret","usage":1}',
    'token\n : synthetic-value',
    'token=\n\n  synthetic-pass',
    'password:\n  "synthetic = value"',
    'password="prefix`\nsynthetic-second"',
    'GITHUB_TOKEN =\n"synthetic-token"',
    'password=\nsynthetic-base64==',
    'GH_TOKEN=\r\nGITHUB_TOKEN = synthetic-next',
    'GH_TOKEN=\n$env:GITHUB_TOKEN = "synthetic-canary"',
    'GH_TOKEN=\nGH_TOKEN_COUNT=5',
    'GH_TOKEN=\ninputTokens=12',
    'GH_TOKEN=\nexport GH_TOKEN = "synthetic-export"',
  ].join('\n');
  const ui = await fixture(t, { events: [
    event(0, 'tool/result', { turn: 1, step: 1, message: {
      callId: 'multiline', isError: false, content: [{ type: 'text', text }],
    } }),
  ] });
  const [entry] = await ui.list({});
  const archived = ui.logs.store.db.prepare('SELECT * FROM entries').all();
  assert.doesNotMatch(JSON.stringify(archived), /synthetic/i);
  const result = (await ui.logs.detail(entry.id)).detail.sessionEvent.data.message.content[0].text;
  assert.ok(result.includes('GH_TOKEN=\r\nGITHUB_TOKEN = [REDACTED]'));
  assert.ok(result.includes('GH_TOKEN=\n$env:GITHUB_TOKEN = [REDACTED]'));
  assert.ok(result.includes('GH_TOKEN=\nGH_TOKEN_COUNT=5'));
  assert.ok(result.includes('GH_TOKEN=\ninputTokens=12'));
  assert.ok(result.includes('GH_TOKEN=\nexport GH_TOKEN = [REDACTED]'));
  assert.ok(result.includes('"usage":1'));
});

test('only captures known Sessions, preserves actual DSH event shape and pairs model/tool errors',async t=>{
  const events=[event(0,'turn/start',{turn:1}),event(1,'user/message',{turn:1,step:1,id:'input-a',source:{kind:'user',rpcId:'request-a'},content:[{type:'text',text:'synthetic input'}]}),
    event(2,'request/header',{header:{config:{provider:'fixture',model:'model-a',maxTokens:80}},reason:'initial'}),event(3,'tool/call',{turn:1,step:1,callId:'call-a',name:'read',arguments:'{"file_path":"fixture.txt"}'}),
    event(4,'tool/result',{turn:1,step:1,message:{callId:'call-a',isError:true,content:[{type:'text',text:'synthetic failure'}]},error:{name:'Failure',code:'E_FIXTURE',reason:'file missing'}}),
    event(5,'assistant/message',{turn:1,step:1,message:{content:[{type:'text',text:'synthetic output'}]},stream:[],usage:{inputTokens:12,outputTokens:6}})];
  const ui=await fixture(t,{events});const before=(await ui.logs.list(new URLSearchParams())).total;
  ui.emit('unrelated-session',{get data(){throw new Error('must not inspect unknown data');}});
  ui.emit('known-session',events[4]);assert.equal((await ui.logs.list(new URLSearchParams())).total,before);
  assert.deepEqual([...new Set(ui.opened)],['known-session']);
  const items=await ui.list({}),header=items.find(item=>item.event==='request/header'),failure=items.find(item=>item.event==='tool/result');
  assert.equal(header.traceId,'turn:known-session:1');assert.equal(failure.level,'error');assert.equal(failure.refs.callId,'call-a');
  assert.equal(failure.refs.toolName,'read');assert.equal(failure.title,'工具返回 · read');
  assert.equal((await ui.logs.detail(header.id)).detail.sessionEvent.data.header.config.maxTokens,80);
  assert.equal(header.at,new Date(events[2].time).toISOString());
});

test('stable reverse ID pagination, strict query validation, filtered totals and complete detail search',async t=>{
  const ui=await fixture(t);for(let index=0;index<5;index++)ui.emit('known-session',event(index,'assistant/message',{turn:index+1,message:{content:[{type:'text',text:'a'.repeat(600)+'deep-detail-needle-'+index}]}}));
  const first=await ui.logs.list(new URLSearchParams('limit=2'));assert.equal(first.items.length,2);assert.equal(first.total,5);assert.ok(first.nextCursor);
  ui.emit('known-session',event(9,'turn/end',{turn:9,reason:{kind:'completed'}}));
  const second=await ui.logs.list(new URLSearchParams({limit:'2',before:String(first.nextCursor)}));assert.ok(second.items.every(item=>item.id<first.nextCursor));
  assert.equal(new Set([...first.items,...second.items].map(item=>item.id)).size,4);
  const search=await ui.logs.list(new URLSearchParams({q:'deep-detail-needle-0'}));assert.equal(search.total,1);
  assert.ok((await ui.logs.detail(search.items[0].id)).detail.sessionEvent.data.message.content[0].text.endsWith('needle-0'));
  for(const query of ['limit=0','limit=101','before=-1','before=1.5','limit=1&limit=2','unknown=x','level=fatal'])assert.throws(()=>parseQuery(new URLSearchParams(query)),error=>error.status===400,query);
  await assert.rejects(ui.logs.detail(999999),error=>error.status===404);await assert.rejects(ui.logs.detail(0),error=>error.status===400);
});

test('history continues beyond 5000 events and live/replayed events do not create duplicates',async t=>{
  const events=Array.from({length:5005},(_,index)=>event(index,'turn/start',{turn:index+1})),ui=await fixture(t,{events});
  for(let index=0;index<26;index++)await ui.logs.refresh();
  assert.equal((await ui.logs.list(new URLSearchParams())).total,5005);ui.emit('known-session',events[5004]);
  assert.equal((await ui.logs.list(new URLSearchParams())).total,5005);
});

test('history across pages and concurrent live headers use the nearest earlier turn by sequence',async t=>{
  const events=Array.from({length:202},(_,index)=>event(index,index===0?'turn/start':'request/header',index===0?{turn:1}:{header:{config:{model:'fixture'}},reason:'change'}));
  const ui=await fixture(t,{events});ui.emit('known-session',event(300,'turn/start',{turn:2}));ui.emit('known-session',event(301,'request/header',{header:{config:{model:'new'}},reason:'change'}));
  await ui.logs.refresh();const items=await ui.list({limit:'100'}),recent=items.find(item=>(item.refs.nativeTurn===2&&item.event==='request/header'));
  assert.equal(recent.traceId,'turn:known-session:2');
  const old=ui.logs.store.db.prepare("SELECT trace_id,refs FROM entries WHERE event='request/header' AND json_extract(detail,'$.sessionEvent.seq')=200").get();
  assert.equal(old.trace_id,'turn:known-session:1');assert.equal(JSON.parse(old.refs).nativeTurn,1);
});

test('same conversation turn can link multiple tasks without combining their task traces',async t=>{
  const row={id:'user-a',requestId:'request-a',dshSessionId:'known-session',conversationId:'conversation-a',generation:0};
  const ui=await fixture(t,{rows:[row],events:[event(0,'turn/start',{turn:1}),event(1,'user/message',{turn:1,id:'message',source:{kind:'user',rpcId:'request-a'},content:[{type:'text',text:'synthetic request'}]})]});
  ui.runtime.gateway={service:()=>({ledger:{db:ui.db}})};
  for(const [id,workRef]of [['command-a','JW-A'],['command-b','JW-B']])ui.db.prepare('INSERT INTO commands VALUES (?,?,?,?,?,?)').run(id,JSON.stringify({id,triggerId:'trigger-'+id,workRef,origin:{userMessageId:'user-a',conversationId:'conversation-a'},receivedAt:'2026-01-01T00:00:00Z'}),'recorded',0,null,null);
  await ui.logs.refresh();const items=await ui.list({}),input=items.find(item=>item.event==='user/message');
  assert.equal(input.traceId,'turn:known-session:1');assert.deepEqual(input.refs.relatedWorkRefs,['JW-A','JW-B']);
  assert.equal((await ui.logs.list(new URLSearchParams({trace:'work:root:JW-A'}))).items.some(item=>item.refs.workRef==='JW-B'),false);
});

test('late core discovery captures task snapshots, keeps failures visible and tolerates business stores closing first',async t=>{
  const ui=await fixture(t);assert.equal((await ui.logs.list(new URLSearchParams())).coverage.sources.find(item=>item.id==='core').status,'unavailable');
  ui.services.orchestrator={masterId:'router-session',store:{db:ui.db}};
  ui.db.prepare('INSERT INTO ticket VALUES (?,?)').run('ticket-a',JSON.stringify({id:'ticket-a',title:'synthetic task',updatedAt:'2026-01-01T00:00:00Z',assignments:[{id:'assignment-a',state:'pending'}],origin:{triggerId:'trigger-a'}}));
  await ui.logs.refresh();assert.ok(ui.opened.includes('worker-ticket-a'));
  const snapshot=(await ui.list({})).find(item=>item.event==='core/ticket/snapshot');assert.ok(snapshot.historical);
  assert.equal((await ui.logs.detail(snapshot.id)).detail.provenance,'snapshot');
  ui.db.exec('DROP TABLE effect');await ui.logs.refresh();assert.match((await ui.logs.list(new URLSearchParams())).coverage.sources.find(item=>item.id==='core').detail,/effect/);
  ui.db.close();await assert.doesNotReject(ui.logs.close());
});

test('oversized details are explicitly omitted while normal details stay complete',t=>{
  const directory=mkdtempSync(join(tmpdir(),'operation-logs-limit-')),store=new LogStore(join(directory,'logs.sqlite'));t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  const result=store.append({at:new Date().toISOString(),organizationId:'root',organizationName:'Root',role:'jarvis',level:'info',event:'test',title:'Test',summary:'summary',traceId:'turn:test:1',refs:{},detail:{text:'z'.repeat(4*1024*1024+1)}},'large');
  assert.equal(result.limited,true);const detail=store.detail(1);assert.equal(detail.detail.omitted,true);assert.ok(detail.detail.originalBytes>4*1024*1024);assert.match(detail.summary,/未保存正文/);
});

test('managed lifecycle logs are read without accepting a corrupted bridge Session identity',async t=>{
  const root=mkdtempSync(join(tmpdir(),'operation-logs-managed-')),directory=join(root,'instances','child','state'),workspace=join(root,'workspaces','child');mkdirSync(directory,{recursive:true});mkdirSync(workspace,{recursive:true});
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(directory,'dsh-bridge-state.json'),JSON.stringify({version:1,instanceId:'foreign',namespace:'fake',workspace,sessions:{fake:{sessionKey:'worker:fake',sessionId:'unrelated-session',role:'worker'}},requests:{}}));
  const system={rootDir:root,manager:{instances:new Map([['child',{config:{organizationName:'Child',workspace}}]])}},ui=await fixture(t,{system});
  assert.equal(ui.opened.includes('unrelated-session'),false);
  assert.match((await ui.logs.list(new URLSearchParams())).coverage.sources.find(item=>item.id==='instances').detail,/identity/);
});

test('credential history replacement neither replays an input in the logs nor copies its text or joins the last turn',async t=>{
  const ui=await fixture(t),binding={organizationId:'child',organizationName:'Child',role:'jarvis',sessionId:'history-mask',refs:{}};
  ui.logs.sessionEvent(binding,event(0,'turn/start',{turn:1}),false);
  ui.logs.sessionEvent(binding,event(1,'user/message',{source:{kind:'user',rpcId:'request-1'},content:[{type:'text',text:'original'}]}),false);
  const replacement={...event(2,'user/message',{source:{kind:'jarvis-credential-history'},content:[{type:'text',text:'never-index-this'}]}),
    surfaceOp:{op:'replace',startSeq:1,endSeq:1},sourceEventSeqs:[1]};
  ui.logs.sessionEvent(binding,replacement,false);
  ui.logs.sessionEvent(binding,replacement,true);
  const items=await ui.list({organization:'child'});
  assert.equal(items.filter(x=>x.event==='user/message').length,1);
  const masks=items.filter(x=>x.event==='credential/history-mask');
  assert.equal(masks.length,1);
  assert.equal(masks[0].refs.nativeTurn,undefined);
  assert.equal(masks[0].refs.requestId,undefined);
  assert.equal(JSON.stringify(items).includes('never-index-this'),false);
});

test('process user request IDs link native inputs and late task links without treating a Session as one task',async t=>{
  const ui=await fixture(t),org={organizationId:'child',organizationName:'Child'},binding={...org,role:'jarvis',sessionId:'process-session',refs:{sessionKey:'jarvis'}};
  const requestId='user:'+identity('user-a').slice(0,32);ui.logs.sources.bind(binding.sessionId,org,binding.role,binding.refs);
  ui.logs.sessionEvent(binding,event(0,'turn/start',{turn:1}),false);
  ui.logs.sessionEvent(binding,event(1,'user/message',{turn:1,id:'sjp:fixture',source:{kind:'superjarvis-process',instanceId:'child',sessionKey:'jarvis',requestId},content:[{type:'text',text:'synthetic process input'}]}),false);
  ui.logs.sources.processRow({key:'process-runtime:turn:fixture',value:JSON.stringify({id:'user-a',user:'synthetic process input',at:'2026-01-01T00:00:00Z',status:'complete'})},org);
  ui.logs.links.command('child',{id:'command-a',workRef:'JW-CHILD',triggerId:'trigger-a',origin:{userMessageId:'user-a',conversationId:'process:child'}});
  ui.logs.sessionEvent(binding,event(2,'assistant/message',{turn:1,message:{content:[{type:'text',text:'synthetic reply'}]}}),false);
  const items=await ui.list({organization:'child'}),input=items.find(item=>item.event==='user/message'),output=items.find(item=>item.event==='assistant/message');
  assert.equal(input.refs.userMessageId,'user-a');assert.equal(output.refs.userMessageId,'user-a');assert.deepEqual(input.refs.relatedWorkRefs,['JW-CHILD']);
  assert.equal(input.traceId,'turn:process-session:1');assert.ok((await ui.list({trace:'work:child:JW-CHILD'})).some(item=>item.id===output.id));
});

test('real legacy Router candidate messages link snake_case primary and batched tasks without merging shared turns',async t=>{
  const ui=await fixture(t,{core:true}),binding={organizationId:'root',organizationName:'Root',role:'router',sessionId:'router-session',refs:{}};
  const candidate=(seq,id,triggerId,batch=[])=>event(seq,'user/message',{turn:4,id:'dsh-superagent:'+identity('candidate:'+id).slice(0,32),source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text:JSON.stringify({kind:'candidate',trigger_id:triggerId,batch:batch.map(trigger_id=>({trigger_id})),dispatch:{command_id:'command-'+id}})}]});
  ui.logs.sessionEvent(binding,event(0,'turn/start',{turn:4}),false);ui.logs.sessionEvent(binding,candidate(1,'a','trigger-a',['trigger-b']),false);
  ui.logs.sessionEvent(binding,event(2,'tool/call',{turn:4,step:1,callId:'route-call',name:'orchestrator_route',arguments:'{"trigger_id":"trigger-a"}'}),false);
  for(const id of ['a','b'])ui.logs.links.command('root',{id:'command-'+id,workRef:'JW-'+id.toUpperCase(),triggerId:'trigger-'+id,origin:{userMessageId:'user-'+id}});
  ui.logs.sessionEvent(binding,candidate(3,'b','trigger-b'),false);
  ui.logs.sessionEvent(binding,event(4,'tool/result',{turn:4,step:1,message:{callId:'route-call',isError:false,content:[]}}),false);
  const items=await ui.list({role:'router'}),call=items.find(item=>item.event==='tool/call'),result=items.find(item=>item.event==='tool/result');
  assert.equal(call.traceId,'turn:router-session:4');assert.deepEqual(call.refs.relatedWorkRefs,['JW-A','JW-B']);
  assert.equal(result.traceId,'turn:router-session:4');assert.equal(result.refs.toolName,'orchestrator_route');assert.equal(result.refs.triggerId,undefined);
  for(const work of ['JW-A','JW-B'])assert.ok((await ui.list({trace:'work:root:'+work})).some(item=>item.id===call.id));
  ui.logs.sessionEvent(binding,event(5,'user/message',{turn:5,id:'user',source:{kind:'user',rpcId:'real-user'},content:[{type:'text',text:'{"kind":"candidate","trigger_id":"trigger-a"}'}]}),false);
  const plain=(await ui.list({role:'router'})).find(item=>item.refs.nativeTurn===5);assert.equal(plain.refs.triggerId,undefined);assert.equal(plain.refs.relatedWorkRefs,undefined);
});

test('historical Worker events do not inherit the current assignment and process request snapshots use their actual role',async t=>{
  const ui=await fixture(t,{core:true}),org={organizationId:'root',organizationName:'Root'};
  ui.logs.sources.coreRow('ticket',{id:'ticket-a',value:JSON.stringify({id:'ticket-a',assignments:[{id:'assignment-old',state:'ended'},{id:'assignment-new',state:'running'}],origin:{triggerId:'trigger-a'}})},org,'core:main');
  const binding=ui.logs.sessions.get('worker-ticket-a');ui.logs.sessionEvent(binding,event(0,'turn/start',{turn:1}),true);
  ui.logs.sessionEvent(binding,event(1,'user/message',{turn:1,id:'dsh-superagent:'+identity('assignment:ticket-a').slice(0,32),source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text:'{"ticket_id":"ticket-a"}'}]}),true);
  ui.logs.sessionEvent(binding,event(2,'assistant/message',{turn:1,message:{content:[{type:'text',text:'old assignment output'}]}}),true);
  for(const role of ['router','worker'])ui.logs.sources.processRow({key:'process-runtime:request:'+role,value:JSON.stringify({role,requestId:'request-'+role,sessionKey:role==='worker'?'worker:ticket-a':'router',status:'failed',error:'synthetic failure'})},org);
  const items=await ui.list({}),worker=items.filter(item=>item.refs.sessionId==='worker-ticket-a');assert.ok(worker.length);assert.ok(worker.every(item=>item.refs.assignmentId===undefined));
  const snapshots=items.filter(item=>item.event==='instance/process-runtime/request/snapshot');assert.deepEqual(snapshots.map(item=>item.role).sort(),['router','worker']);
  assert.equal(snapshots.find(item=>item.role==='worker').traceId,'ticket:root:ticket-a');
});

test('lifecycle archive retries a failed index page and retains its byte cursor until success',async t=>{
  const ui=await fixture(t),file=join(ui.directory,'synthetic-lifecycle.jsonl'),org={organizationId:'child',organizationName:'Child'};
  writeFileSync(file,JSON.stringify({instanceId:'child',event:'ready',at:'2026-01-01T00:00:00Z',hostPid:1,pid:2,generation:3})+'\n');
  const capture=ui.logs.capture.bind(ui.logs);let fail=true;ui.logs.capture=(...args)=>fail&&args[0].event==='instance/ready'?{failed:true}:capture(...args);
  assert.throws(()=>ui.logs.sources.lifecycle(file,org),/cursor retained/);assert.equal(ui.logs.store.cursor('lifecycle:'+file),0);
  fail=false;ui.logs.sources.lifecycle(file,org);assert.ok(ui.logs.store.cursor('lifecycle:'+file)>0);ui.logs.sources.lifecycle(file,org);
  const entries=await ui.list({organization:'child'});assert.equal(entries.filter(item=>item.event==='instance/ready').length,1);assert.equal(entries[0].title,'实例启动完成');
});

test('invalid lifecycle rows leave durable gaps and do not block later lifecycle, core or Gateway records, including WAL data',async t=>{
  const ui=await fixture(t),root=join(ui.directory,'managed'),directory=join(root,'instances','child','state');mkdirSync(directory,{recursive:true});
  const gateway=syntheticStore(join(directory,'jarvis-gateway.sqlite')),core=syntheticStore(join(directory,'orchestrator.sqlite'));ui.cleanup.push(()=>{gateway.close();core.close();});
  gateway.exec('PRAGMA journal_mode=WAL');gateway.prepare('INSERT INTO commands VALUES (?,?,?,?,?,?)').run('managed-command',JSON.stringify({id:'managed-command',triggerId:'managed-trigger',workRef:'JW-MANAGED',origin:{userMessageId:'managed-user'},receivedAt:'2026-01-01T00:00:00Z'}),'recorded',0,null,null);
  core.prepare('INSERT INTO ticket VALUES (?,?)').run('managed-ticket',JSON.stringify({id:'managed-ticket',origin:{triggerId:'managed-trigger'}}));
  writeFileSync(join(directory,'lifecycle.jsonl'),'invalid json\n'+JSON.stringify({instanceId:'child',event:'exit',at:'2026-01-01T00:00:00Z',hostPid:1,pid:2,generation:3,code:1})+'\n');
  ui.logs.system={rootDir:root,manager:{instances:new Map([['child',{config:{organizationName:'Child',workspace:root}}]])}};
  await ui.logs.refresh();const items=await ui.list({organization:'child'});
  for(const name of ['instance/lifecycle-gap','instance/exit','gateway/command/snapshot','core/ticket/snapshot'])assert.ok(items.some(item=>item.event===name),name);
  assert.equal(items.find(item=>item.event==='instance/exit').level,'error');assert.equal(items.find(item=>item.event==='core/ticket/snapshot').traceId,'work:child:JW-MANAGED');
  await ui.logs.refresh();assert.equal(ui.logs.coverage().sources.find(item=>item.id==='source-gaps').status,'partial');
  assert.equal(ui.logs.store.gaps().count,1);
});

test('separate same-organization stores keep distinct snapshot identities and valid bridge bindings authorize only their derived Session',async t=>{
  const ui=await fixture(t),org={organizationId:'root',organizationName:'Root'},other=syntheticStore(join(ui.directory,'independent.sqlite'));ui.cleanup.push(()=>other.close());
  for(const [db,title]of [[ui.db,'daily task'],[other,'independent task']])db.prepare('INSERT INTO ticket VALUES (?,?)').run('same-ticket',JSON.stringify({id:'same-ticket',title}));
  ui.logs.sources.coreDatabase(ui.db,org,'core:main');ui.logs.sources.coreDatabase(other,org,'core:root');
  assert.equal((await ui.list({})).filter(item=>item.event==='core/ticket/snapshot').length,2);
  const root=join(ui.directory,'managed'),directory=join(root,'instances','child','state'),workspace=join(root,'workspaces','child');mkdirSync(directory,{recursive:true});mkdirSync(workspace,{recursive:true});
  const realDirectory=realpathSync.native(directory),realWorkspace=realpathSync.native(workspace),namespace=identity('child',process.platform==='win32'?realDirectory.toLowerCase():realDirectory,process.platform==='win32'?realWorkspace.toLowerCase():realWorkspace),sessionKey='worker:ticket-a',requestId='request-a';
  const sessionId='sjp-'+namespace.slice(0,24)+'-'+hash(sessionKey).slice(0,32),state={version:1,instanceId:'child',namespace,workspace:realWorkspace,sessions:{[hash(sessionKey)]:{sessionKey,sessionId,role:'worker'}},requests:{[identity(sessionKey,requestId)]:{sessionKey,requestId,role:'worker',state:'settled',messageId:'sjp:'+identity(namespace,sessionKey,requestId),fingerprint:hash('fixture')}}};
  writeFileSync(join(directory,'dsh-bridge-state.json'),JSON.stringify(state));ui.logs.system={rootDir:root,manager:{instances:new Map([['child',{config:{organizationName:'Child',workspace}}]])}};
  await ui.logs.refresh();assert.ok(ui.opened.includes(sessionId));const request=(await ui.list({organization:'child'})).find(item=>item.event==='instance/request/snapshot');
  assert.equal(request.refs.ticketId,'ticket-a');assert.equal(request.traceId,'ticket:child:ticket-a');assert.equal(request.role,'worker');
});

test('snapshot indexing failures retain source pages and source gap coverage survives reopening the independent index',async t=>{
  const ui=await fixture(t);ui.db.prepare('INSERT INTO ticket VALUES (?,?)').run('retry-ticket',JSON.stringify({id:'retry-ticket',title:'synthetic retry'}));
  const org={organizationId:'root',organizationName:'Root'},capture=ui.logs.capture.bind(ui.logs);let fail=true;ui.logs.capture=(...args)=>fail&&args[0].event==='core/ticket/snapshot'?{failed:true}:capture(...args);
  assert.throws(()=>ui.logs.sources.table(ui.db,'core:retry','ticket',row=>ui.logs.sources.coreRow('ticket',row,org,'core:retry')),/cursor retained/);
  assert.equal(ui.logs.store.cursor('core:retry:ticket'),0);fail=false;ui.logs.sources.table(ui.db,'core:retry','ticket',row=>ui.logs.sources.coreRow('ticket',row,org,'core:retry'));
  assert.equal((await ui.list({})).filter(item=>item.event==='core/ticket/snapshot').length,1);
  ui.logs.store.gap('synthetic-gap',{reason:'Synthetic retained gap'});const file=join(ui.directory,'logs.sqlite');await ui.logs.close();
  const reopened=new OperationLogs(ui.ctx,{dataFile:file,runtime:ui.runtime});await reopened.start();ui.cleanup.push(()=>reopened.close());
  assert.match(reopened.coverage().sources.find(item=>item.id==='source-gaps').detail,/Synthetic retained gap/);
});

test('a single matter spans a completed work and a distinct continuation, never a re-execution from a late cleanup', async t => {
  const ui = await fixture(t), org = { organizationId: 'root', organizationName: '集团中枢' };
  const start = (workRef, predecessorWorkRef, conversationId = 'c') => {
    const id = 'command-'+workRef, ticketId = 'ticket-'+workRef;
    ui.db.prepare('INSERT INTO commands VALUES (?,?,?,?,?,?)').run(id,
      JSON.stringify({ id, operation: 'new', workRef, predecessorWorkRef, origin: { conversationId } }),
      'recorded', 1, null, JSON.stringify({ outcome: 'applied', ticketId }));
    return ticketId;
  };
  const first = start('JW-first'), second = start('JW-second','JW-first');
  start('JW-other','JW-first','other');
  ui.logs.sources.gateway(ui.db,org,'gateway:root');
  const core = (table, record) => ui.logs.sources.coreRow(table,{id:record.id,value:JSON.stringify(record)},org,'core:root');
  core('ticket',{id:first,title:'初次开发',ended:{outcome:'completed',at:'2026-12-18T10:02:08.024Z'}});
  core('ticket',{id:second,title:'打回修改',assignments:[{id:'a',state:'running'}]});
  core('disposition',{id:'stop',consumption:{outcome:'ignored',reason:'targetEnded',ticketId:first}});
  const matter = {id:'m-1',title:'同一事项',conversationId:'c',workRefs:['JW-first','JW-second','JW-other'],activeWorkRef:'JW-second',status:'active'};
  const matters = [matter];
  ui.runtime.store.setting = setting => setting === 'projects-matters' ? {value:{matters}} : undefined;
  const before = ui.db.prepare('SELECT total_changes() AS n').get().n;
  const view = await ui.logs.list({trace:'work:root:JW-first'});
  const old = view.traces.find(t=>t.workRef==='JW-first');
  const next = view.traces.find(t=>t.workRef==='JW-second');
  const foreign = view.traces.find(t=>t.workRef==='JW-other');
  assert.equal(old.title,'初次开发');assert.equal(next.title,'打回修改');
  assert.equal(old.status,'done');assert.equal(old.statusLabel,'已完成');assert.equal(old.endedAt,'2026-12-18T10:02:08.024Z');
  assert.equal(view.pipeline[0].state,'done');assert.match(old.latestTitle,/已忽略/);
  assert.equal(view.items[0].title,old.latestTitle);assert.equal((await ui.logs.detail(view.items[0].id)).title,old.latestTitle);
  assert.equal(next.status,'running');assert.deepEqual(old.successorWorkRefs,['JW-second']);
  assert.equal(next.predecessorWorkRef,'JW-first');assert.equal(foreign.predecessorWorkRef,undefined);
  assert.equal(old.matter.id,next.matter.id);assert.equal(old.matter.active,false);assert.equal(next.matter.active,true);
  assert.equal(foreign.matter,undefined);
  matter.title='新标题 api_key=never-expose';matter.status='done';
  const changed = (await ui.logs.list({})).traces.find(t=>t.workRef==='JW-second');
  assert.equal(changed.status,'running');assert.match(changed.matter.title,/新标题/);assert.doesNotMatch(changed.matter.title,/never-expose/);
  matters.push({...matter,id:'m-2'});
  assert.equal((await ui.logs.list({})).traces.find(t=>t.workRef==='JW-second').matter,undefined);
  assert.equal(ui.db.prepare('SELECT total_changes() AS n').get().n,before);
});

test('model error summaries use credential and status codes before quota, never provider prose', async t => {
  const ui=await fixture(t);
  const cases=[
    [{code:'INVALID_CREDENTIAL'},'AUTH'],[{code:'MISSING_CREDENTIAL'},'AUTH'],[{code:'QUOTA',status:401},'AUTH'],
    [{code:'QUOTA',status:'403'},'AUTH'],[{code:'QUOTA'},'QUOTA'],[{status:429},'RATE_LIMIT'],[{code:'UNKNOWN'},'PROVIDER'],
  ];
  for (const [seq,[input]] of cases.entries()) {
    const failure={ ...input, message:'quota reached, private diagnostic api_key=never-expose' };
    ui.emit('known-session',event(seq,'assistant/attempt',{turn:seq,step:1,
      stream:[{type:'chunk',chunk:{type:'finish',reason:{kind:'error',failure}}}]}));
  }
  const verify=async()=>{
    const entries=(await ui.list({mode:'key',level:'error'})).reverse();
    assert.deepEqual(entries.map(entry=>entry.summary),cases.map(([,code])=>code));
    assert.ok(entries.slice(0,4).every(entry=>entry.title==='模型认证或权限异常'));
    assert.doesNotMatch(JSON.stringify(entries),/never-expose|private diagnostic/);
  };
  await verify();
  const db=ui.logs.store.db;
  db.exec("UPDATE entries SET summary='QUOTA',title='模型配额已用尽'; DELETE FROM metadata WHERE key='attempt-errors-v2'; INSERT INTO metadata VALUES ('attempt-errors-v1','1')");
  db.close();ui.logs.store=ui.logs.links.store=ui.logs.sources.store=new LogStore(ui.logs.dataFile);
  await verify();
});

test('candidate failures before admission stay visible in the owning work, department and matter without claiming a Core ticket',async t=>{
  const ui=await fixture(t),workRef='JW-pending',trace='work:root:'+workRef;
  const command={id:'c',operation:'new',workRef,triggerId:'t',origin:{conversationId:'x'},transport:'recorded'};
  const org={organizationId:'root',organizationName:'集团中枢'};
  const publish=()=>ui.logs.sources.snapshot('gateway','command','c',command,org,'gateway',{workRef,triggerId:'t'},null,trace);
  const binding={...org,sessionId:'router',historyId:hash('candidate-history'),role:'router',refs:{}};
  const emit=(seq,type,data)=>ui.logs.sessionEvent(binding,event(seq,type,data),false);
  const failure={code:'QUOTA'},stream=[{type:'chunk',chunk:{type:'finish',reason:{kind:'error',failure}}}];
  ui.runtime.store.setting=()=>({value:{matters:[{id:'m',title:'事项',workRefs:[workRef],conversationId:'x'}]}});
  const view=()=>ui.logs.list({trace,mode:'key'});
  publish();emit(0,'turn/start',{turn:1});
  emit(1,'user/message',{turn:1,id:'dsh-superagent:'+identity('candidate:a').slice(0,32),role:'user',
    source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text:JSON.stringify({kind:'candidate',trigger_id:'t'})}]});
  emit(2,'assistant/attempt',{turn:1,step:1,stream});
  assert.equal((await view()).traces[0].errorCount,0);
  // Late command correlation updates refs on existing entries, without a new row id.
  ui.logs.links.command('root',command);
  const pending=await view();
  assert.equal(pending.items[0].title,'模型配额已用尽');
  assert.equal(pending.traces[0].matter.id,'m');assert.equal(pending.traces[0].status,'error');
  assert.match(pending.traces[0].statusLabel,/待确认/);
  assert.equal(pending.traces[0].errorCount,1);assert.equal(pending.pipeline[0].errorCount,1);
  assert.equal(pending.pipeline[0].state,'error');assert.equal(pending.pipeline[0].lastTitle,'模型配额已用尽');
  assert.equal((await ui.logs.list({trace,level:'error'})).total,1);
  emit(3,'turn/end',{turn:1,reason:{kind:'error'}});
  assert.match((await view()).traces[0].statusLabel,/路由模型异常/);
  assert.equal((await ui.logs.list({trace,level:'error'})).total,2,'the attempt and turn summary both remain visible');
  emit(4,'turn/start',{turn:2});
  emit(5,'user/message',{turn:2,id:'dsh-superagent:'+identity('router-retry:a:1').slice(0,32),role:'user',
    source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text:JSON.stringify({kind:'resume_candidate',eval_id:'a',trigger_id:'t',retry_of_turn:1})}]});
  emit(6,'assistant/attempt',{turn:2,step:1,stream});
  emit(7,'assistant/message',{turn:2,step:1,message:{content:[]}});
  assert.equal((await view()).traces[0].status,'waiting');
  assert.equal((await view()).traces[0].errorCount,3);
  assert.equal((await ui.logs.list({trace:'work:child:'+workRef,level:'error'})).total,0);
  command.consumption={commandId:'c',triggerId:'t',outcome:'applied',ticketId:'owner'};publish();
  ui.logs.links.command('root',command,{ticketId:'owner'});
  ui.logs.sources.coreRow('ticket',{id:'owner',value:JSON.stringify({id:'owner',ended:{outcome:'completed'}})},org,'core:root');
  const done=await view();
  assert.equal(done.traces[0].statusLabel,'已完成');assert.equal(done.pipeline[0].state,'done');
  assert.equal(done.traces[0].errorCount,3);
});

test('a later candidate cannot claim an earlier failure in the same turn, including across a batch',async t=>{
  const ui=await fixture(t),org={organizationId:'root',organizationName:'Root'};
  const binding={...org,sessionId:'router',historyId:hash('shared-candidates'),role:'router',refs:{}};
  const emit=(seq,type,data)=>ui.logs.sessionEvent(binding,event(seq,type,data),false);
  for (const id of ['a','b','c']) {
    const command={id,operation:'new',workRef:'JW-'+id,triggerId:id,origin:{conversationId:'session-'+id}};
    const link=ui.logs.links.command('root',command);
    ui.logs.sources.snapshot('gateway','command',id,command,org,'gateway',link.refs,null,link.traceId);
  }
  const card=(seq,id,batch=[])=>emit(seq,'user/message',{turn:1,id:'dsh-superagent:'+identity('candidate:'+id).slice(0,32),
    source:{kind:'dsh-superagent',form:'relay'},role:'user',
    content:[{type:'text',text:JSON.stringify({kind:'candidate',trigger_id:id,batch:batch.map(trigger_id=>({trigger_id}))})}]});
  emit(0,'turn/start',{turn:1});card(1,'a',['b']);
  emit(2,'assistant/attempt',{turn:1,step:1,stream:[{type:'chunk',chunk:{type:'finish',reason:{kind:'error',failure:{code:'QUOTA'}}}}]});
  card(3,'c');emit(4,'turn/end',{turn:1,reason:{kind:'error'}});
  for (const [id,count] of [['a',2],['b',2],['c',0]]) {
    const trace='work:root:JW-'+id, view=await ui.logs.list({trace,level:'error'});
    assert.equal(view.total,count);
    assert.equal(view.traces.find(row=>row.traceId===trace).errorCount,count);
    assert.equal(view.pipeline[0].errorCount,count);
  }
});

test('pending child admission failures require the child trigger and both sides of the parent delegation',async t=>{
  const ui=await fixture(t),sources=ui.logs.sources,trace='work:root:JW-parent';
  const root={organizationId:'root',organizationName:'集团'},child={organizationId:'child',organizationName:'管理部'};
  const binding={...child,sessionId:'router',historyId:hash('child-candidate-history'),role:'router',refs:{}};
  const emit=(seq,type,data)=>ui.logs.sessionEvent(binding,event(seq,type,data),false);
  const parent={id:'p',decisionId:'d',assignments:[{id:'a',state:'running',report:{state:'waiting'}}]};
  const saveParent=()=>sources.coreRow('ticket',{id:'p',value:JSON.stringify(parent)},root,'core:root');
  ui.logs.links.command('root',{id:'c',workRef:'JW-parent',origin:{}},{ticketId:'p'});saveParent();
  const key=(...parts)=>identity(...parts).slice(0,32),delegationId=key('delegation','root','p','a'),commandId=key(delegationId,'submit');
  const request={operation:'submit',targetInstanceId:'child',parentTicketId:'p',parentDecisionId:'d',parentAssignmentId:'a',
    path:['root'],delegationId,commandId};
  const id=key('delegation','root',delegationId,commandId),payloadHash=hash(JSON.stringify(request));
  const trigger={id,source:'delegation',actor:{source:'delegation',id:'root'},human:false,meta:{delegationId},
    dispatch:{operation:'new',commandId,payloadHash}};
  const incoming={source:'root',request,phase:'routed',commands:{[commandId]:{request,trigger,hash:payloadHash}}};
  const snapshot={delegationId,parentTicketId:'p',parentAssignmentId:'a',childInstanceId:'child',status:'pending',receipts:{[commandId]:'pending'}};
  const saveIn=record=>sources.processRow({key:'process-delegation:in:'+delegationId,value:JSON.stringify(record)},child);
  const saveOut=record=>sources.processRow({key:'process-delegation:out:'+key('p','a'),value:JSON.stringify(record)},root);
  const view=()=>ui.logs.list({trace,level:'error'});
  emit(0,'turn/start',{turn:1});
  emit(1,'user/message',{turn:1,id:'dsh-superagent:'+key('candidate:child'),source:{kind:'dsh-superagent',form:'relay'},
    role:'user',content:[{type:'text',text:JSON.stringify({kind:'candidate',trigger_id:id})}]});
  emit(2,'assistant/attempt',{turn:1,step:1,stream:[{type:'chunk',chunk:{type:'finish',reason:{kind:'error',failure:{code:'INVALID_CREDENTIAL'}}}}]});
  emit(3,'turn/end',{turn:1,reason:{kind:'error'}});
  saveIn(incoming);saveOut({request,snapshot});
  assert.equal((await view()).total,0,'no Core trigger');
  sources.coreRow('trigger',{id,value:JSON.stringify(trigger)},child,'core:child');
  saveIn({...incoming,source:'other'});assert.equal((await view()).total,0);
  saveIn({...incoming,request:{...request,path:['child','root']}});assert.equal((await view()).total,0);
  saveIn(incoming);saveOut({request:{...request,parentDecisionId:'other'},snapshot});assert.equal((await view()).total,0);
  saveOut({request,snapshot});const pending=await view();
  assert.equal(pending.total,1);assert.equal(pending.items[0].title,'模型认证或权限异常');
  assert.equal(pending.traces[0].status,'error');assert.equal(pending.traces[0].errorCount,1);
  assert.equal(pending.pipeline.find(row=>row.id==='child').state,'error');
  assert.equal((await ui.logs.detail(pending.items[0].id)).traceId,'turn:'+binding.historyId+':1');
  const department=async()=> (await view()).pipeline.find(row=>row.id==='child');
  const rejected={...snapshot,status:'failed',receipts:{[commandId]:'unavailable'}};
  saveOut({request,snapshot:rejected});
  assert.equal((await department()).state,'error');
  assert.equal((await department()).statusLabel,'未接单');
  assert.equal((await view()).traces[0].status,'waiting','only the parent controls the work outcome');
  for(const changed of [{receipts:{}},{receipts:{other:'unavailable'}},{ticketId:'accepted'},{assignmentId:'active'}]){
    saveOut({request,snapshot:{...rejected,...changed}});
    assert.equal((await department()).statusLabel,'等待同步');
  }
  saveOut({request,error:{code:'transport'}});
  assert.equal((await department()).state,'waiting');
  saveOut({request,snapshot:rejected,accepted:true});
  assert.notEqual((await department()).statusLabel,'未接单');
  saveOut({request,snapshot:rejected});
  parent.assignments[0].report.state='failed';saveParent();
  assert.equal((await department()).statusLabel,'未接单');
  assert.equal((await view()).traces[0].statusLabel,'执行失败');
  parent.assignments[0].report.state='waiting';saveParent();
  saveOut({request,snapshot});
  parent.attention={question:'approve?'};saveParent();
  assert.equal((await view()).traces[0].statusLabel,'等待答复');
  delete parent.attention;parent.assignments.push({id:'other',state:'running'});saveParent();
  assert.equal((await view()).traces[0].status,'running');
  assert.equal((await view()).pipeline.find(row=>row.id==='child').state,'done');
  saveOut({request,snapshot:rejected});
  assert.equal((await department()).historical,true);
  assert.equal((await department()).statusLabel,'已结束');
  assert.equal((await view()).traces[0].status,'running');
  saveOut({request,snapshot:{...rejected,status:'stopped'},stopped:true,finished:true});
  assert.equal((await department()).historical,true);
  assert.equal((await department()).errorCount,1);
  assert.equal((await view()).total,1,'historical attribution survives a replacement');
  parent.assignments.pop();saveParent();saveOut({request,snapshot:{...snapshot,status:'running',ticketId:'accepted'},accepted:true});
  assert.equal((await view()).traces[0].status,'waiting');
  assert.equal((await department()).state,'waiting');
  assert.equal((await department()).statusLabel,'等待同步');
  assert.equal((await department()).historical,undefined);
  assert.equal((await view()).total,1,'historical attribution survives admission');

  // A new submit to the same department need not have any model failures.
  // Its verified pending admission takes precedence over the old attempt.
  parent.assignments.push({id:'next',state:'running',report:{state:'waiting'}});saveParent();
  const nextDelegation=key('delegation','root','p','next'),nextCommand=key(nextDelegation,'submit');
  const nextId=key('delegation','root',nextDelegation,nextCommand);
  const nextRequest={...request,parentAssignmentId:'next',delegationId:nextDelegation,commandId:nextCommand};
  const nextHash=hash(JSON.stringify(nextRequest));
  const nextTrigger={...trigger,id:nextId,meta:{delegationId:nextDelegation},
    dispatch:{operation:'new',commandId:nextCommand,payloadHash:nextHash}};
  sources.coreRow('trigger',{id:nextId,value:JSON.stringify(nextTrigger)},child,'core:child');
  sources.processRow({key:'process-delegation:out:'+key('p','next'),value:JSON.stringify({request:nextRequest,
    snapshot:{...snapshot,delegationId:nextDelegation,parentAssignmentId:'next',receipts:{[nextCommand]:'pending'}}})},root);
  assert.equal((await department()).historical,true,'outbound alone is not admission evidence');
  sources.processRow({key:'process-delegation:in:'+nextDelegation,value:JSON.stringify({...incoming,request:nextRequest,
    commands:{[nextCommand]:{request:nextRequest,trigger:nextTrigger,hash:nextHash}}})},child);
  assert.equal((await department()).statusLabel,'等待派工');
  emit(4,'turn/start',{turn:2});
  emit(5,'user/message',{turn:2,id:'dsh-superagent:'+key('candidate:next'),source:{kind:'dsh-superagent',form:'relay'},
    role:'user',content:[{type:'text',text:JSON.stringify({kind:'candidate',trigger_id:nextId})}]});
  const refuse=(seq,trigger_id,refused)=>{
    const callId='route-'+seq,decision={kind:'accept',trigger_id};
    emit(seq,'tool/call',{turn:2,step:seq,callId,name:'orchestrator_route',arguments:JSON.stringify({decisions:[decision]})});
    emit(seq+1,'tool/result',{turn:2,step:seq,message:{callId,role:'tool',
      content:[{type:'text',text:JSON.stringify({results:[{...decision,refused}]})}]}});
  };
  refuse(6,id,'worktree_name: previous candidate');
  assert.equal((await department()).statusLabel,'等待派工');
  refuse(8,nextId,'worktree_name: sensitive detail');
  assert.equal((await department()).statusLabel,'工作目录名不合规，等待派工');
  assert.equal((await department()).state,'waiting');
  assert.equal((await department()).errorCount,1,'a format refusal is not another provider error');
  assert.equal((await view()).traces[0].status,'waiting');
});

test('a verified Router failure follows its original review and retry only, preserving historical raw events and human blockers',async t=>{
  const ui=await fixture(t),org={organizationId:'child',organizationName:'管理部'},sessionId='router-a';
  const binding={...org,sessionId,historyId:hash('history'),role:'router',refs:{}};
  const summary='review pending',evidenceRef='evidence',contextRef='context',at='2026-12-21T02:07:13Z';
  const review={id:identity('result-review','child-id','a',evidenceRef,contextRef).slice(0,32),evidenceRef,contextRef,summary,at};
  const report={state:'waiting',summary,at};
  const ticket={id:'child-id',assignments:[{id:'a',state:'running',report,resultReviews:[review]}]};
  const register=()=>ui.logs.sources.coreRow('ticket',{id:ticket.id,value:JSON.stringify(ticket)},org,'core:child');
  const emit=(seq,type,data)=>ui.logs.sessionEvent(binding,event(seq,type,data),false);
  const failure={code:'QUOTA',message:'provider-private api_key=never-expose'};
  const stream=[{type:'chunk',chunk:{type:'finish',reason:{kind:'error',failure}}}];
  const attempt=(seq,turn)=>emit(seq,'assistant/attempt',{turn,step:1,stream});
  const send=(seq,turn,retry)=>{
    const requestId=identity(retry===undefined?review.id:'router-retry:'+review.id+':'+retry).slice(0,32);
    const text=JSON.stringify({kind:'result_review',review_id:review.id,ticket_id:ticket.id,assignment_id:'a',
      evidence_ref:evidenceRef,summary,chars:summary.length,retry_of_turn:retry});
    const input={sessionId,requestId,text,mode:'steer'},id=identity(sessionId,requestId);
    const record={id,input,hash:hash(JSON.stringify(input)),state:'acknowledged',authority:{role:'orchestrator'}};
    emit(seq,'turn/start',{turn});
    emit(seq+1,'user/message',{id:'dsh-superagent:'+requestId,role:'user',source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text}]});
    attempt(seq+2,turn);
    return ()=>ui.logs.sources.snapshot('instance','native-delivery',id,record,org,'router',reviewAdmission(record,record));
  };
  const trace='work:root:JW-owner',view=()=>ui.logs.list({trace,mode:'key'}),card=async()=>(await view()).traces.find(t=>t.traceId===trace);
  const parent={id:'parent',decisionId:'d',assignments:[{id:'p',state:'running',report:{state:'waiting'}}]};
  const saveParent=()=>ui.logs.sources.coreRow('ticket',{id:'parent',value:JSON.stringify(parent)},{organizationId:'root',organizationName:'中枢'},'core:root');
  ui.logs.links.command('root',{id:'cmd',workRef:'JW-owner',origin:{}},{ticketId:parent.id});saveParent();
  const request={targetInstanceId:'child',parentTicketId:'parent',parentAssignmentId:'p',parentDecisionId:'d',delegationId:'child-delegation'};
  ticket.mandate={basis:{via:'delegation',delegation:{...request,parentInstanceId:'root'}}};
  register();ui.logs.links.delegationOut('root',request,{...request,childInstanceId:'child',ticketId:ticket.id});
  const acknowledge=send(0,1);
  assert.equal((await card()).errorCount,0);
  acknowledge();
  assert.equal((await card()).errorCount,1);
  assert.equal((await card()).status,'waiting','retryable attempt alone cannot establish a terminal failure');
  emit(3,'turn/end',{turn:1,reason:{kind:'error'}});
  const failed=await view(),entry=failed.items[0];
  assert.equal(entry.event,'assistant/attempt');assert.equal(entry.level,'error');assert.match(entry.title,/配额/);
  assert.equal((await card()).status,'error');assert.match((await card()).statusLabel,/待复核/);
  assert.doesNotMatch(entry.summary,/provider-private|never-expose/);
  assert.equal(failed.pipeline.find(p=>p.id==='child').state,'error');
  assert.deepEqual((await ui.logs.detail(entry.id)).relatedTraces,[trace]);
  assert.equal((await ui.logs.list({trace,mode:'milestones',level:'error'})).total,1);
  const db=ui.logs.store.db,raw=db.prepare('SELECT detail FROM entries WHERE id=?').get(entry.id).detail;
  assert.doesNotMatch(raw,/never-expose/);
  db.prepare("UPDATE entries SET level='info',title='模型请求尝试',summary='assistant/attempt' WHERE id=?").run(entry.id);
  db.prepare("DELETE FROM metadata WHERE key='attempt-errors-v2'").run();
  db.close();ui.logs.store=ui.logs.links.store=ui.logs.sources.store=new LogStore(ui.logs.dataFile);
  assert.equal((await view()).items[0].level,'error');
  assert.equal(ui.logs.store.db.prepare('SELECT detail FROM entries WHERE id=?').get(entry.id).detail,raw);
  review.modelFailure={turn:1,code:'QUOTA',retryAt:at,reportRef:identity('report','a',report.state,report.at,report.summary).slice(0,32)};
  register();assert.match((await card()).statusLabel,/等待重试/);
  const waiting = review.modelFailure;
  report.state='failed';register();
  assert.equal((await card()).status,'waiting','the old waiting report cannot claim a newer failed report');
  review.modelFailure={turn:1,code:'QUOTA',reportRef:identity('report','a',report.state,report.at,report.summary).slice(0,32)};
  register();assert.equal((await card()).statusLabel,'执行失败 · 复核模型异常，需处理');
  report.state='waiting';review.modelFailure=waiting;register();
  send(4,2,1)();emit(7,'turn/end',{turn:2,reason:{kind:'error'}});
  assert.equal((await card()).errorCount,2);
  parent.attention={id:'q',question:'approval?'};saveParent();assert.equal((await card()).statusLabel,'等待答复');
  delete parent.attention;saveParent();
  parent.assignments.push({id:'p2',state:'running'});saveParent();
  assert.equal((await card()).status,'running','a superseded department never blocks the replacement assignment');
  parent.assignments.pop();saveParent();
  report.at='2026-12-21T02:08:00Z';register();
  assert.equal((await card()).status,'waiting','a later same-text report does not inherit a stale model error');
  review.decision={kind:'accept'};register();
  assert.equal((await card()).status,'waiting');
  parent.ended={outcome:'completed',at};saveParent();assert.equal((await card()).status,'done');
  assert.equal((await card()).errorCount,2,'historical errors remain inspectable');
});

test('real DSH steer matches a Router review admission by message ID and exact body', {skip:!available},async t=>{
  const ui=await fixture(t),f=await nativeFixture(t,{role:'orchestrator',inherited:[],local:[],allowedTools:[]});
  await f.ensure();
  const sessionId=f.policy().sessionId,agent=f.ctx.agents.get(sessionId),review_id=identity('review').slice(0,32);
  const requestId=identity(review_id).slice(0,32);
  const text=JSON.stringify({kind:'result_review',ticket_id:'bound-ticket',assignment_id:'bound-assignment',
    review_id,evidence_ref:'evidence',summary:'real relay',chars:10});
  await f.transport.sessions.deliver({sessionId,requestId,text,mode:'steer'});
  await agent.whenIdle();
  const delivery=f.host.journal.db.prepare('SELECT * FROM deliveries WHERE id=?').get(identity(sessionId,requestId));
  const {reviewAdmission:expected}=reviewAdmission(delivery,JSON.parse(delivery.value));
  assert.ok(expected);
  const row=agent.session.snapshotEvents().find(item=>item.type==='user/message'&&item.data.id===f.coreModule.messageId(requestId));
  assert.ok(row);
  const {refs}=ui.logs.links.event({role:'router',organizationId:f.config.instanceId,sessionId,historyId:hash('native')},row);
  assert.equal(refs.reviewRelay,expected);
  const retryId=identity('router-retry:'+review_id+':7').slice(0,32);
  const retryText=JSON.stringify({...JSON.parse(text),retry_of_turn:7});
  await f.transport.sessions.deliver({sessionId,requestId:retryId,text:retryText,mode:'steer'});
  await agent.whenIdle();
  const acknowledgment=f.host.journal.db.prepare('SELECT * FROM deliveries WHERE id=?').get(identity(sessionId,retryId));
  const retry=reviewAdmission(acknowledgment,JSON.parse(acknowledgment.value));
  const message=agent.session.snapshotEvents().find(item=>item.type==='user/message'&&item.data.id===f.coreModule.messageId(retryId));
  const relay=event=>ui.logs.links.event({role:'router',organizationId:f.config.instanceId,sessionId,historyId:hash('native')},event).refs.reviewRelay;
  assert.ok(retry.reviewAdmission);assert.notEqual(retry.reviewAdmission,expected);
  assert.equal(relay(message),retry.reviewAdmission);
  assert.equal(relay({...message,data:{...message.data,id:row.data.id}}),'unverified');
  const tampered=JSON.stringify({...JSON.parse(retryText),retry_of_turn:8});
  assert.equal(relay({...message,data:{...message.data,content:[{type:'text',text:tampered}]}}),'unverified');
});

test('Router review usage needs an exact consumed relay, acknowledged host journal and the matching Core decision chain',async t=>{
  const ui=await fixture(t),root=join(ui.directory,'managed'),stateDir=join(root,'instances','child','state');
  mkdirSync(stateDir,{recursive:true});
  const sessionId='router-a',org={organizationId:'child',organizationName:'child'},config={workspace:root};
  const journal=new NativeJournal(join(stateDir,'native-host.sqlite'),{instanceId:'child',stateDir:realpathSync.native(stateDir),workspace:realpathSync.native(root)});
  ui.cleanup.push(()=>journal.close());
  journal.bind({id:sessionId,role:'orchestrator',cwd:root});
  const scan=()=>ui.logs.sources.nativeSessions(root,'child',{config},org);
  scan();
  const binding={...ui.logs.sessions.get(sessionId),historyId:hash('review-history')};
  const emit=(seq,type,data)=>ui.logs.sessionEvent(binding,event(seq,type,data),false);
  const model=(seq,turn)=>emit(seq,'assistant/message',{turn,step:seq,message:{source:{kind:'model',model:'chat',provider:'deepseek'}},
    usage:{inputTokens:9,outputTokens:2,totalTokens:11}});
  const task=name=>{
    const id='ticket-'+name,assignment='assignment-'+name,contextRef='context-'+name,evidenceRef='evidence-'+name;
    const review={id:identity('result-review',id,assignment,evidenceRef,contextRef).slice(0,32),
      summary:'private-summary-'+name,contextRef,evidenceRef};
    const ticket={id,assignments:[{id:assignment,resultReviews:[review]}]};
    const card={kind:'result_review',review_id:review.id,ticket_id:id,assignment_id:assignment,evidence_ref:evidenceRef,
      summary:review.summary,chars:review.summary.length};
    const requestId=identity(review.id).slice(0,32),input={sessionId,requestId,text:JSON.stringify(card),mode:'steer'};
    const data={id:'dsh-superagent:'+requestId,role:'user',source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text:input.text}]};
    const stage=()=>journal.stage(identity(sessionId,requestId),input,{role:'orchestrator'});
    const acknowledge=()=>journal.saveDelivery({...stage(),state:'acknowledged'});
    const register=()=>ui.logs.sources.coreRow('ticket',{id,value:JSON.stringify(ticket)},org,'core:child');
    const link=()=>{
      const request={targetInstanceId:'child',parentTicketId:'parent-'+name,parentAssignmentId:'from-'+name,parentDecisionId:'d-'+name,delegationId:'delegation-'+name};
      ticket.mandate={basis:{via:'delegation',delegation:{...request,parentInstanceId:'root'}}};
      ui.logs.links.delegationIn('child',ticket);
      ui.logs.links.delegationOut('root',request,{...request,childInstanceId:'child',ticketId:id});
      ui.logs.links.command('root',{id:'cmd-'+name,workRef:'JW-'+name,origin:{}},{ticketId:request.parentTicketId});
    };
    return {id,card,data,stage,acknowledge,register,link,ticket,review};
  };
  const a=task('A'),b=task('B'),c=task('C');
  const usage=()=>readModelUsage(ui.logs.dataFile).items;
  a.link();a.register();a.stage();scan();
  emit(0,'turn/start',{turn:1});emit(1,'user/message',a.data);model(2,1);
  assert.deepEqual(usage()[0].workRefs,[]);
  assert.deepEqual(usage()[0].attributionGaps,['unverified-review']);
  assert.equal(usage()[0].countableForWork,false);
  a.acknowledge();scan();
  assert.deepEqual(usage()[0].workRefs,['JW-A']);
  assert.equal(usage()[0].countableForWork,true);
  // A later review in this turn must never claim the earlier model step.
  model(4,1);emit(3,'user/message',b.data);
  b.acknowledge();scan();b.register();
  assert.deepEqual(usage()[1].attributionGaps,['unverified-review']);
  assert.equal(usage()[1].countableForWork,false);
  b.link();
  assert.deepEqual(usage().map(row=>row.workRefs),[['JW-A'],['JW-A','JW-B']]);
  assert.equal(usage()[1].shared,true);
  assert.equal(usage()[1].workOrganizationId,'root');
  assert.equal(usage()[1].workAttribution,'shared');
  assert.equal(usage()[1].countable,true);
  assert.equal(usage()[1].countableForWork,false);
  assert.equal(usage().filter(row=>row.countableForWork).length,1);
  // The message alone cannot certify an altered decision or a forged user/model relay.
  c.acknowledge();scan();c.link();c.review.contextRef='tampered';c.register();
  for(const [i,data] of [c.data,{...a.data,source:{kind:'user'}},
    {...a.data,content:[{type:'text',text:a.data.content[0].text+' '}]},{...b.data,id:a.data.id},
    {...b.data,source:{kind:'dsh-superagent',form:'notice'}}].entries()){
    const turn=2+i,seq=5+3*i;
    emit(seq,'turn/start',{turn});emit(seq+1,'user/message',data);model(seq+2,turn);
    const row=usage().at(-1);
    assert.deepEqual(row.workRefs,[]);
    assert.deepEqual(row.attributionGaps,['unverified-review']);
  }
  assert.doesNotMatch(JSON.stringify(usage()),/private-summary/);
  assert.equal(usage().length,7);
  // The same admission in a different history cannot authenticate two executions.
  const replacement={...binding,historyId:hash('replacement')};
  ui.logs.sessionEvent(replacement,event(0,'turn/start',{turn:1}),false);
  ui.logs.sessionEvent(replacement,event(1,'user/message',a.data),false);
  assert.deepEqual(usage()[0].workRefs,[]);
  assert.deepEqual(usage()[0].attributionGaps,['unverified-review']);
  assert.deepEqual(usage()[1].workRefs,['JW-B']);
  assert.equal(usage()[1].workAttribution,'incomplete');
});

test('a rebuilt session reusing its ID and seq starts a separate history without inheriting calls or charging forked prefixes',async t=>{
  const ui=await fixture(t),id='known-session',open=ui.ctx.sessionPersistence.open;
  let createdAt=1,inheritedEventCount=0;
  ui.ctx.sessionPersistence.open=async (...args)=>({...await open(...args),header:{id,createdAt,isSeeded:inheritedEventCount>0},inheritedEventCount});
  ui.history.set(id,[event(0,'turn/start',{turn:7}),event(1,'tool/call',{turn:7,callId:'same',name:'read'})]);
  await ui.logs.refresh();
  createdAt=2;
  ui.history.set(id,[event(0,'tool/result',{callId:'same'})]);
  await ui.logs.refresh();await ui.logs.refresh();
  createdAt=3;inheritedEventCount=1;
  ui.history.set(id,[event(0,'tool/result',{callId:'same'}),event(1,'assistant/message',{usage:{outputTokens:2}})]);
  await ui.logs.refresh();
  const rows=(await ui.list({})).filter(row=>row.refs.historyId);
  assert.equal(rows.length,4);
  assert.equal(new Set(rows.map(row=>row.refs.historyId)).size,3);
  const result=rows.find(row=>row.event==='tool/result');
  assert.equal(result.refs.toolName,null);
  assert.equal(result.refs.nativeTurn,undefined);
  ui.history.get(id).pop();
  await ui.logs.refresh();
  assert.match(ui.logs.coverage().sources.find(item=>item.id==='source-gaps').detail,/历史倒退/);
});

test('restart resumes history after the persisted cursor and restores earlier turn, user context and tool names read-only',async t=>{
  const row={id:'user-restart',requestId:'request-restart',dshSessionId:'known-session',conversationId:'conversation-a',generation:0};
  const ui=await fixture(t,{rows:[row],events:[event(0,'turn/start',{turn:7}),event(1,'user/message',{turn:7,id:'native-message',source:{kind:'user',rpcId:'request-restart'},content:[{type:'text',text:'synthetic restart input'}]}),event(2,'tool/call',{turn:7,step:1,callId:'restart-call',name:'read',arguments:'{"file_path":"fixture.txt"}'})]});
  assert.equal(ui.logs.store.cursor('history:known-session'),3);await ui.logs.close();
  ui.history.get('known-session').push(event(3,'request/header',{header:{config:{model:'after-restart'}},reason:'retry'}),event(4,'tool/result',{turn:7,step:1,message:{role:'tool',source:{kind:'tool',callId:'restart-call'},toolCallId:'restart-call',isError:true,content:[],id:'persisted-result'},error:{reason:'synthetic file missing'}}));
  const reopened=new OperationLogs(ui.ctx,{dataFile:join(ui.directory,'logs.sqlite'),runtime:ui.runtime});await reopened.start();ui.cleanup.push(()=>reopened.close());
  const {items,total}=await reopened.list(new URLSearchParams()),header=items.find(item=>item.event==='request/header'),result=items.find(item=>item.event==='tool/result');
  assert.equal(total,5);assert.equal(header.traceId,'turn:known-session:7');assert.equal(header.refs.nativeTurn,7);assert.equal(header.refs.userMessageId,'user-restart');
  assert.equal(result.title,'工具返回 · read');assert.equal(result.refs.toolName,'read');assert.equal(result.refs.userMessageId,'user-restart');assert.equal(result.summary,'synthetic file missing');
  assert.equal(reopened.store.cursor('history:known-session'),5);
});

test('list keeps the complete previous coverage while a new collection waits for Session history',async t=>{
  const ui=await fixture(t),before=(await ui.logs.list(new URLSearchParams())).coverage;
  assert.ok(before.sources.some(source=>source.id==='sessions'));assert.ok(before.sources.some(source=>source.id==='process-output'));
  let release,entered;const delayed=new Promise(resolve=>{release=resolve;}),waiting=new Promise(resolve=>{entered=resolve;}),open=ui.ctx.sessionPersistence.open;
  ui.ctx.sessionPersistence.open=async(...args)=>{entered();await delayed;return open(...args);};
  ui.services.orchestrator={masterId:'router-session',store:{db:ui.db}};
  const collection=ui.logs.refresh();await waiting;
  try{
    const during=(await ui.logs.list(new URLSearchParams())).coverage;assert.deepEqual(during,before);
  }finally{release();await collection;}
  const after=(await ui.logs.list(new URLSearchParams())).coverage;
  assert.equal(after.sources.find(source=>source.id==='core').status,'partial');
  assert.deepEqual(after.sources.map(source=>source.id).sort(),before.sources.map(source=>source.id).sort());
});

test('persisted toolCallId results recover the actual tool name and verified native events have readable titles',async t=>{
  const native=[event(0,'turn/start',{turn:1}),event(1,'tool/call',{turn:1,step:1,callId:'native-call',name:'read',arguments:'{"file_path":"fixture.txt"}'}),
    event(2,'tool/result',{turn:1,step:1,message:{role:'tool',source:{kind:'tool',callId:'native-call'},toolCallId:'native-call',content:[{type:'text',text:'synthetic tool output'}],isError:false,id:'native-result'}}),
    event(3,'step/start',{turn:1,step:2}),event(4,'step/end',{turn:1,step:2}),event(5,'request/context',{provider:'fixture',model:'fixture-model',contextWindow:12345}),
    event(6,'job/registered',{jobId:'native-job',owner:'known-session',kind:'shell',label:'synthetic execution',startedAt:1700000000006}),
    event(7,'job/settled',{jobId:'native-job',owner:'known-session',kind:'shell',label:'synthetic execution',startedAt:1700000000006,finishedAt:1700000000007,status:'completed',cause:'producer',producerReported:true}),
    event(8,'fixture/unknown',{turn:1})];
  const ui=await fixture(t,{events:native}),items=await ui.list({}),result=items.find(item=>item.event==='tool/result');
  assert.equal(result.refs.callId,'native-call');assert.equal(result.refs.toolName,'read');assert.equal(result.title,'工具返回 · read');
  assert.equal((await ui.logs.detail(result.id)).detail.sessionEvent.data.message.toolCallId,'native-call');
  for(const [eventName,title]of [['step/start','执行步骤开始'],['step/end','执行步骤结束'],['request/context','模型请求信息'],['job/registered','登记后台执行'],['job/settled','后台执行结束'],['fixture/unknown','fixture/unknown']])assert.equal(items.find(item=>item.event===eventName).title,title);
});

test('original native Router, Worker and descendants are discovered from durable ownership after restart without a legacy plugin',async t=>{
  const ui=await fixture(t),root=join(ui.directory,'managed'),stateDir=join(root,'instances','child','state'),workspace=join(root,'workspace');
  mkdirSync(stateDir,{recursive:true});mkdirSync(workspace,{recursive:true});
  const journal=new NativeJournal(join(stateDir,'native-host.sqlite'),{instanceId:'child',stateDir:realpathSync.native(stateDir),workspace:realpathSync.native(workspace)});
  journal.bind({id:'native-router',role:'orchestrator',cwd:workspace});
  journal.bind({id:'worker-native-ticket',role:'worker',cwd:workspace});
  journal.bind({id:'native-subagent',role:'worker',cwd:workspace,parent:'worker-native-ticket'});
  journal.stage('delivery-a',{sessionId:'worker-native-ticket',text:'original delivery'});journal.close();
  const core=syntheticStore(join(stateDir,'orchestrator.sqlite'));
  core.prepare('INSERT INTO ticket VALUES (?,?)').run('native-ticket',JSON.stringify({id:'native-ticket',title:'Original task'}));core.close();
  const system={rootDir:root,manager:{instances:new Map([['child',{config:{organizationName:'Child',workspace}}]])}};
  ui.history.set('native-subagent',[event(0,'turn/start',{turn:1}),event(1,'tool/call',{turn:1,callId:'sub-read',name:'read',arguments:'{}'})]);
  ui.logs.system=system;await ui.logs.refresh();
  for(const id of ['native-router','worker-native-ticket','native-subagent'])assert.ok(ui.opened.includes(id),id);
  const items=await ui.list({organization:'child'}),sub=items.find(item=>item.event==='tool/call');
  assert.equal(sub.refs.ticketId,'native-ticket');assert.equal(sub.refs.parentSessionId,'worker-native-ticket');
  assert.equal(sub.traceId,'ticket:child:native-ticket');
  assert.equal(items.find(item=>item.event==='instance/native-delivery/snapshot').refs.deliveryId,'delivery-a');
  assert.equal(ui.logs.coverage().sources.find(source=>source.id==='core').status,'partial');
  await ui.logs.close();ui.opened.length=0;
  const reopened=new OperationLogs(ui.ctx,{dataFile:join(ui.directory,'logs.sqlite'),runtime:ui.runtime,system});
  await reopened.start();ui.cleanup.push(()=>reopened.close());
  for(const id of ['native-router','worker-native-ticket','native-subagent'])assert.ok(ui.opened.includes(id),id);
  assert.equal((await reopened.list(new URLSearchParams('organization=child'))).items.filter(item=>item.event==='tool/call').length,1);
  assert.equal(ui.opened.includes('unrelated-session'),false);
});

test('native journal foreign identity or invalid descendant binding cannot authorize reading unrelated Session history',async t=>{
  const ui=await fixture(t),root=join(ui.directory,'managed'),stateDir=join(root,'instances','child','state'),workspace=join(root,'workspace');
  mkdirSync(stateDir,{recursive:true});mkdirSync(workspace,{recursive:true});
  const file=join(stateDir,'native-host.sqlite'),identity={instanceId:'foreign',stateDir:realpathSync.native(stateDir),workspace:realpathSync.native(workspace)};
  const journal=new NativeJournal(file,identity);journal.bind({id:'unrelated-session',role:'orchestrator',cwd:workspace});journal.close();
  ui.logs.system={rootDir:root,manager:{instances:new Map([['child',{config:{organizationName:'Child',workspace}}]])}};
  await ui.logs.refresh();assert.equal(ui.opened.includes('unrelated-session'),false);
  assert.match(ui.logs.coverage().sources.find(source=>source.id==='instances').detail,/another instance/);
  const db=new DatabaseSync(file);
  db.prepare("UPDATE metadata SET value=? WHERE key='identity'").run(JSON.stringify({...identity,instanceId:'child'}));
  db.prepare('UPDATE sessions SET value=? WHERE id=?').run(JSON.stringify({id:'unrelated-session',role:'worker',cwd:workspace,parent:'missing-parent'}),'unrelated-session');db.close();
  await ui.logs.refresh();assert.equal(ui.opened.includes('unrelated-session'),false);
  assert.match(ui.logs.coverage().sources.find(source=>source.id==='instances').detail,/descendant ownership/);
});

test('a known Session cannot be relabeled as another organization or role',async t=>{
  const ui=await fixture(t);
  assert.throws(()=>ui.logs.sources.bind('known-session',{organizationId:'child',organizationName:'Child'},'jarvis'),/ownership conflicts/);
  assert.throws(()=>ui.logs.sources.bind('known-session',{organizationId:'root',organizationName:'Root'},'worker'),/ownership conflicts/);
  assert.equal(ui.logs.sessions.get('known-session').organizationId,'root');
  assert.equal(ui.logs.sessions.get('known-session').role,'jarvis');
});

for(const scenario of ['junction','different','missing-equal'])test(`adopted native logs preserve workspace ownership after relocation: ${scenario}`,async t=>{
  const ui=await fixture(t),root=join(ui.directory,'managed'),stateDir=join(root,'instances','child','state'),workspace=join(root,'workspace');
  mkdirSync(stateDir,{recursive:true});mkdirSync(workspace,{recursive:true});
  const alias=join(root,'old-workspace');symlinkSync(workspace,alias,process.platform==='win32'?'junction':'dir');
  const other=join(root,'different-workspace');mkdirSync(other);
  const prior=scenario==='missing-equal'?join(root,'missing'):alias;
  const current=scenario==='junction'?workspace:scenario==='different'?other:prior;
  const journalPath=join(root,'adoption-journal.json');
  const adoption={version:1,instanceId:'child',identity:{deploymentId:'fixture',principalId:'fixture'},masterId:'adopted-router',
    sessions:[{sessionId:'adopted-router',role:'orchestrator',cwd:prior}],journalPath,
    sourcePaths:{core:join(root,'old-core.sqlite'),gateway:join(root,'old-gateway.sqlite'),stateDir:join(root,'old-state')},
    sourceHashes:{core:'fixture-core',gateway:'fixture-gateway'},machineDefaults:{promptMaxChars:1000,admissionContextMaxPages:1,admissionContextTimeoutMs:1000}};
  writeFileSync(join(stateDir,'original-adoption.json'),JSON.stringify(adoption));
  writeFileSync(journalPath,JSON.stringify({...adoption,phase:'complete',stateDir:realpathSync.native(stateDir),
    files:['orchestrator.sqlite','jarvis-gateway.sqlite'].map(name=>({target:join(realpathSync.native(stateDir),name),staged:join(root,`adopted-${name}`),prior:null})),
    before:{core:{hash:'fixture-core'},gateway:{hash:'fixture-gateway'}}}));
  const native=new NativeJournal(join(stateDir,'native-host.sqlite'),{instanceId:'child',stateDir:realpathSync.native(stateDir),workspace:realpathSync.native(workspace)});
  native.bind({id:'adopted-router',role:'orchestrator',cwd:current});native.close();
  ui.logs.system={rootDir:root,manager:{instances:new Map([['child',{config:{organizationName:'Child',workspace}}]])}};
  await ui.logs.refresh();
  assert.equal(ui.opened.includes('adopted-router'),scenario!=='different');
  if(scenario==='different')assert.match(ui.logs.coverage().sources.find(source=>source.id==='instances').detail,/conflicts with adopted ownership/);
});

test('partial expression indexes cover relink, request, work, and tool queries and unchanged refreshes skip redundant DB rescans', async t => {
  const ui = await fixture(t, { rows: [{ id: 'turn-1', requestId: 'req-1', dshSessionId: 'known-session', conversationId: 'conv-1', generation: 0 }] });
  const root = join(ui.directory, 'managed'), stateDir = join(root, 'instances', 'child', 'state'), workspace = join(root, 'workspace');
  mkdirSync(stateDir, { recursive: true }); mkdirSync(workspace, { recursive: true });
  const coreFile = join(stateDir, 'orchestrator.sqlite');
  const childDb = syntheticStore(coreFile);
  childDb.exec('PRAGMA journal_mode=WAL;');
  childDb.prepare('INSERT INTO ticket VALUES (?,?)').run('ticket-1', JSON.stringify({ id: 'ticket-1', title: 'Initial task' }));
  childDb.close();
  ui.logs.system = { rootDir: root, manager: { instances: new Map([['child', { config: { organizationName: 'Child', workspace } }]]) } };
  await ui.logs.refresh();

  const plan = (sql, ...params) => ui.logs.store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => row.detail).join(' | ');
  for (const [label, sql, params] of [
    ['relink ticketId', "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.ticketId')=? AND trace_id!=?", ['w', 'child', 't', 'w']],
    ['relink triggerId', "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.triggerId')=? AND trace_id!=?", ['w', 'child', 'tr', 'w']],
    ['relink commandId', "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.commandId')=? AND trace_id!=?", ['w', 'child', 'c', 'w']],
    ['relink userMessageId', "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.userMessageId')=? AND trace_id!=?", ['w', 'child', 'u', 'w']],
    ['relink delegationId', "UPDATE entries SET trace_id=? WHERE organization_id=? AND json_extract(refs,'$.delegationId')=? AND trace_id!=?", ['w', 'child', 'd', 'w']],
    ['relatedWork', "SELECT id,refs FROM entries WHERE organization_id=? AND json_extract(refs,'$.userMessageId')=?", ['root', 'u']],
    ['attachRequest', "SELECT id,refs FROM entries WHERE organization_id=? AND json_extract(refs,'$.requestId')=?", ['root', 'r']],
    ['toolName', "SELECT json_extract(refs,'$.toolName') AS name FROM entries WHERE event='tool/call' AND json_extract(refs,'$.sessionId')=? AND json_extract(refs,'$.callId')=? ORDER BY id DESC LIMIT 1", ['s', 'c']],
  ]) {
    const detail = plan(sql, ...params);
    assert.match(detail, /USING INDEX/, `${label}: ${detail}`);
    assert.doesNotMatch(detail, /\bSCAN entries\b/, `${label}: ${detail}`);
  }

  let coreDatabaseReads = 0, relinkCalls = 0, attachCalls = 0, relatedCalls = 0, relateTurnCalls = 0;
  const origCoreDb = ui.logs.sources.coreDatabase.bind(ui.logs.sources);
  ui.logs.sources.coreDatabase = (...args) => { coreDatabaseReads++; return origCoreDb(...args); };
  const origRelink = ui.logs.store.relink.bind(ui.logs.store);
  ui.logs.store.relink = (...args) => { relinkCalls++; return origRelink(...args); };
  const origAttach = ui.logs.store.attachRequest.bind(ui.logs.store);
  ui.logs.store.attachRequest = (...args) => { attachCalls++; return origAttach(...args); };
  const origRelated = ui.logs.store.relatedWork.bind(ui.logs.store);
  ui.logs.store.relatedWork = (...args) => { relatedCalls++; return origRelated(...args); };
  const origRelateTurn = ui.logs.store.relateTurn.bind(ui.logs.store);
  ui.logs.store.relateTurn = (...args) => { relateTurnCalls++; return origRelateTurn(...args); };

  await ui.logs.refresh();
  assert.equal(coreDatabaseReads, 0, 'unchanged instance SQLite (+WAL) skips re-opening');
  assert.equal(relinkCalls, 0);
  assert.equal(attachCalls, 0);
  assert.equal(relatedCalls, 0);
  assert.equal(relateTurnCalls, 0);
  assert.equal(ui.logs.coverage().sources.find(s => s.id === 'core')?.status, 'partial');

  // Mutating the instance WAL triggers immediate rescan & snapshot capture on next refresh.
  const writer = new DatabaseSync(coreFile);
  writer.prepare('INSERT INTO ticket VALUES (?,?)').run('ticket-2', JSON.stringify({ id: 'ticket-2', title: 'Updated task' }));
  writer.close();
  await ui.logs.refresh();
  assert.equal(coreDatabaseReads, 1, 'WAL mutation invalidates signature and rescans instance core DB');
  const childEntries = await ui.list({ organization: 'child' });
  assert.ok(childEntries.some(row => row.refs?.ticketId === 'ticket-2'));
});

test('LogStore modes, toolCallPreview masking, pairedCall hydration, recentTraces and pipeline state semantics', async t => {
  const { LogStore, parseQuery, toolCallPreview } = await import('./store.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');

  const dir = mkdtempSync(join(tmpdir(), 'oplogs-redesign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LogStore(join(dir, 'logs.sqlite'));
  t.after(() => store.close());

  assert.throws(() => parseQuery(new URLSearchParams('mode=bogus')), { status: 400 });
  assert.equal(parseQuery(new URLSearchParams('')).mode, 'all');
  assert.equal(parseQuery(new URLSearchParams('mode=key')).mode, 'key');
  assert.equal(parseQuery(new URLSearchParams('mode=milestones')).mode, 'milestones');

  assert.equal(toolCallPreview('bash', JSON.stringify({ description: 'Store cred', command: "security add-generic-password -s svc -a acc -w 'top-secret-pw'" })), 'Store cred · security add-generic-password -s svc -a acc -w [REDACTED]');
  assert.equal(toolCallPreview('read', JSON.stringify({ file_path: '/tmp/foo.mjs' })), '/tmp/foo.mjs');
  assert.equal(toolCallPreview('grep', JSON.stringify({ pattern: 'LogStore', path: 'jarvis/operation-logs' })), 'LogStore @ jarvis/operation-logs');
  assert.equal(toolCallPreview('orchestrator_report', JSON.stringify({ state: 'completed', summary: 'all green' })), 'completed · all green');
  assert.equal(toolCallPreview('jarvis_work_submit', JSON.stringify({ operation: 'dispatch', workRef: 'JW-1', request: { summary: 'do work' } })), 'dispatch · JW-1 · do work');
  assert.doesNotMatch(toolCallPreview('bash', JSON.stringify({ command: 'curl -H "Authorization: Bearer supersecret999" https://x.invalid' })), /supersecret999/);

  const baseMs = Date.now() - 600_000;
  const iso = offsetMs => new Date(baseMs + offsetMs).toISOString();
  const baseRec = (overrides) => ({
    at: iso(overrides.offset || 0), organizationId: 'root', organizationName: '集团中枢',
    role: 'worker', level: 'info', event: 'assistant/message', title: 'ev', summary: 'ok',
    traceId: 'work:root:JW-1', refs: {}, historical: false, detail: {}, ...overrides,
  });

  // Noise events + error-level noise retention + blank vs non-blank assistant messages
  store.append(baseRec({ offset: 1000, event: 'gateway/command/snapshot', title: '派工', summary: '完成模块重构' }), 'k1');
  store.append(baseRec({ offset: 2000, event: 'step/start', title: '步骤开始', summary: 'step 1' }), 'k2');
  store.append(baseRec({ offset: 3000, event: 'step/end', level: 'error', title: '步骤异常', summary: 'boom' }), 'k3');
  store.append(baseRec({ offset: 4000, event: 'assistant/message', title: '模型回复', summary: 'assistant/message' }), 'k4');
  store.append(baseRec({ offset: 5000, event: 'assistant/message', title: '模型回复', summary: '真实回复正文' }), 'k5');

  // Paired tool call & result across root and child org (transient error on child followed by success)
  store.append(baseRec({
    offset: 6000, organizationId: 'child', organizationName: 'TTJF-研发部', event: 'tool/call', title: '调用工具 · bash', summary: 'npm test',
    refs: { sessionId: 's-child', callId: 'c-1', toolName: 'bash' },
    detail: { sessionEvent: { type: 'tool/call', data: { name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) } } },
  }), 'k6');
  store.append(baseRec({
    offset: 6500, organizationId: 'child', organizationName: 'TTJF-研发部', level: 'error', event: 'tool/result', title: '工具返回 · bash', summary: 'grep exit 1',
    refs: { sessionId: 's-child', callId: 'c-1', toolName: 'bash' },
  }), 'k7');
  store.append(baseRec({
    offset: 8000, organizationId: 'child', organizationName: 'TTJF-研发部', level: 'info', event: 'tool/call', title: '调用工具 · read', summary: 'ok.mjs',
    refs: { sessionId: 's-child', callId: 'c-2', toolName: 'read' },
    detail: { sessionEvent: { type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ file_path: 'src/ok.mjs' }) } } },
  }), 'k8');
  store.append(baseRec({
    offset: 8250, organizationId: 'child', organizationName: 'TTJF-研发部', level: 'info', event: 'tool/result', title: '工具返回 · read', summary: 'file body',
    refs: { sessionId: 's-child', callId: 'c-2', toolName: 'read' },
  }), 'k9');

  const keyRes = store.list(parseQuery(new URLSearchParams('mode=key')), {
    resolveTraceInfo: ref => ref === 'JW-1' ? { title: '来自事项的标题', status: 'done' } : null,
  });
  assert.equal(keyRes.supportsModes, true);
  assert.equal(keyRes.rawTotal, 9);
  assert.equal(keyRes.total, 7); // Excludes step/start and blank assistant/message; retains error-level step/end
  assert.equal(keyRes.foldedCount, 2);
  assert.ok(keyRes.items.some(item => item.event === 'step/end' && item.level === 'error'));
  assert.ok(!keyRes.items.some(item => item.summary === 'assistant/message'));
  const callItem = keyRes.items.find(item => item.event === 'tool/call' && item.refs.callId === 'c-2');
  assert.equal(callItem.commandPreview, 'src/ok.mjs');
  const resultItem = keyRes.items.find(item => item.event === 'tool/result' && item.refs.callId === 'c-2');
  assert.equal(resultItem.pairedCall.toolName, 'read');
  assert.equal(resultItem.pairedCall.preview, 'src/ok.mjs');
  assert.equal(resultItem.pairedCall.durationMs, 250);

  const milestoneRes = store.list(parseQuery(new URLSearchParams('mode=milestones')));
  assert.equal(milestoneRes.total, 4); // gateway/command/snapshot + assistant/message non-blank + 2 error rows

  // Trace metadata & pipeline org state semantics
  assert.equal(keyRes.traces[0].title, '来自事项的标题');
  assert.equal(keyRes.traces[0].status, 'done');
  const traced = store.list(parseQuery(new URLSearchParams('mode=key&trace=work:root:JW-1')));
  assert.deepEqual(traced.pipeline.map(p => [p.id, p.state, p.errorCount]), [
    ['root', 'done', 1],
    ['child', 'done', 1],
  ]);

  // Last-key error turns org state & inactive trace status to 'error'
  store.append({
    at: iso(9000), organizationId: 'qa', organizationName: '质量部', role: 'worker', level: 'error',
    event: 'tool/result', title: '测试失败', summary: 'assertion failed',
    traceId: 'work:root:JW-err', refs: {}, historical: false, detail: {},
  }, 'k-err');
  const errPipeline = store.tracePipeline('work:root:JW-err');
  assert.equal(errPipeline[0].state, 'error');
  assert.equal(store.recentTraces().find(t => t.traceId === 'work:root:JW-err').status, 'error');

  // Outside top-25 fallback & relink cache invalidation
  for (let i = 0; i < 26; i++) {
    store.append({
      at: iso(10_000 + i * 100), organizationId: 'root', organizationName: '集团中枢', role: 'jarvis', level: 'info',
      event: 'gateway/command/snapshot', title: '最新', summary: `任务 ${i}`,
      traceId: `work:root:JW-top-${i}`, refs: {}, historical: false, detail: {},
    }, `k-top-${i}`);
  }
  const activeOutsideTop = store.recentTraces('work:root:JW-1').find(t => t.traceId === 'work:root:JW-1');
  assert.equal(activeOutsideTop.status, 'done', 'activeTrace outside top-25 uses latest.level instead of errorCount > 0');

  store.append({
    at: iso(20_000), organizationId: 'root', organizationName: '集团中枢', role: 'worker', level: 'info',
    event: 'tool/result', title: '未关联', summary: 'unlinked', traceId: 'session:root:1',
    refs: { ticketId: 'tick-relink' }, historical: false, detail: {},
  }, 'k-relink');
  store.recentTraces(); // Warm cache at current maxId
  store.relink('ticketId', 'tick-relink', 'work:root:JW-relinked', 'root');
  assert.ok(store.recentTraces().some(t => t.traceId === 'work:root:JW-relinked'), 'relink invalidates traceCache on same maxId');

  // EXPLAIN QUERY PLAN verifies partial index entries_work_summary is used
  const plan = store.db.prepare("EXPLAIN QUERY PLAN SELECT trace_id, COUNT(*) FROM entries WHERE trace_id LIKE 'work:%' GROUP BY trace_id ORDER BY MAX(id) DESC LIMIT 25").all();
  assert.ok(plan.some(step => /entries_work_summary/.test(step.detail)), 'work trace query uses entries_work_summary partial index');
});

test('native source links survive reused call IDs and complete fingerprints detect envelope edits',async t=>{
  const ui=await fixture(t),id='known-session',open=ui.ctx.sessionPersistence.open;
  ui.ctx.sessionPersistence.open=async (...args)=>({...await open(...args),header:{id,createdAt:123}});
  const call=(seq,name,step=1)=>event(seq,'tool/call',{turn:1,step,callId:'same',name});
  const result=(seq,sources,turn=1,step=1)=>({...event(seq,'tool/result',{turn,step,message:{
    role:'tool',source:{kind:'tool',callId:'same'},toolCallId:'same',content:[]}}),
    surfaceOp:'append',...(sources?{sourceEventSeqs:sources}:{})});
  const original=result(2,[1]);
  const forged=result(10,[1]);forged.data.message.source.callId='other';
  ui.history.set(id,[event(0,'turn/start',{turn:1}),call(1,'read'),original,call(3,'write'),result(4,[3]),
    result(5,[1,3]),result(6),result(7,[1],2),result(8,[1],1,2),result(9,[11]),forged,call(11,'bash',2),result(12,undefined,1,2)]);
  await ui.logs.refresh();await ui.logs.refresh();
  const all=await ui.list({}),bySeq=seq=>all.find(row=>row.refs.sessionSeq===seq);
  for(const [seq,source,name] of [[2,1,'read'],[4,3,'write'],[12,11,'bash']]){
    assert.equal(bySeq(seq).pairedCall.id,bySeq(source).id);
    assert.equal(bySeq(seq).pairedCall.toolName,name);
    assert.equal((await ui.logs.detail(bySeq(seq).id)).refs.toolName,name);
  }
  for(const seq of [5,6,7,8,9,10]){
    assert.equal(bySeq(seq).pairedCall,undefined);
    assert.equal(bySeq(seq).refs.toolName,null);
  }
  const history=bySeq(2).refs.historyId;
  assert.ok(ui.logs.store.eventMatches(history,{...original,data:{message:original.data.message,step:1,turn:1}}));
  for(const edit of [{sourceEventSeqs:[3]},{surfaceOp:'replace'},{ignorable:true}])
    assert.equal(ui.logs.store.eventMatches(history,{...original,...edit}),false);
});

test('headerless same-ID replacement cannot pass its old cursor and missing receipts expose a gap',async t=>{
  const id='known-session',first=event(0,'turn/start',{turn:1}),ui=await fixture(t,{events:[first]});
  ui.history.set(id,[event(0,'turn/start',{turn:2})]);
  await ui.logs.refresh();
  const status=()=>ui.logs.coverage().sources.find(source=>source.id==='sessions').status;
  assert.equal(status(),'partial');assert.equal(ui.logs.store.gaps().count,1);
  ui.history.set(id,[first]);ui.logs.store.db.exec('DELETE FROM session_receipts');
  await ui.logs.refresh();assert.equal(status(),'partial');
  const open=ui.ctx.sessionPersistence.open;
  ui.ctx.sessionPersistence.open=async (...args)=>({...await open(...args),header:{id,createdAt:123}});
  ui.history.set(id,[first,event(1,'assistant/message',{usage:{outputTokens:23}})]);
  await ui.logs.refresh();await ui.logs.refresh();
  assert.equal(status(),'partial');assert.equal((await ui.list({})).length,2);
  assert.ok(ui.logs.store.gaps().recent.some(gap=>gap.reason.includes('旧日志')));
});

test('a seeded empty prefix indexes new events once and remains distinct from an unseeded history',async t=>{
  const ui=await fixture(t),id='known-session',open=ui.ctx.sessionPersistence.open;
  let isSeeded=true;
  ui.ctx.sessionPersistence.open=async (...args)=>({...await open(...args),header:{id,createdAt:1,isSeeded},inheritedEventCount:0});
  ui.history.set(id,[event(0,'assistant/message',{usage:{outputTokens:5}})]);
  await ui.logs.refresh();await ui.logs.refresh();
  assert.equal(ui.logs.coverage().sources.find(source=>source.id==='sessions').status,'ready');
  assert.equal((await ui.list({})).length,1);
  isSeeded=false;await ui.logs.refresh();
  assert.equal(new Set((await ui.list({})).map(entry=>entry.refs.historyId)).size,2);
  assert.equal(ui.logs.store.gaps().count,0);
});

test('read-only accounting counts each native retry settlement and summary once, without private stream content',async t=>{
  const ui=await fixture(t),id='known-session',open=ui.ctx.sessionPersistence.open;
  ui.ctx.sessionPersistence.open=async (...args)=>({...await open(...args),header:{id,createdAt:100}});
  const provider='desktop:pi-ai',model='model-2',pos={turn:1,step:1},route={provider,model};
  const usage={inputTokens:7,outputTokens:11,cacheReadTokens:100,cacheWriteTokens:3,totalTokens:121,reasoningTokens:5};
  const failed={inputTokens:2,outputTokens:0,totalTokens:2};
  const record=(time,chunk)=>({type:'chunk',time:1700000000000+time,chunk});
  const response={kind:'pi-ai',version:2,responseId:'private-response-id',responseModel:'model-rev2'};
  const source={kind:'model',...route,replayState:{response,blocks:[{signature:'private-signature'}]}};
  const result=event(6,'assistant/message',{...pos,message:{source,content:[{type:'text',text:'private-output'}]},
    usage,stream:[record(4,{type:'usage',usage:{inputTokens:4,outputTokens:5}}),record(5,{type:'usage',usage}),
      record(6,{type:'finish',reason:{kind:'stop'}})]});
  ui.history.set(id,[event(0,'turn/start',{turn:1}),event(1,'request/header',{header:{config:route},reason:'initial'}),
    event(2,'assistant/attempt',{...pos,stream:[record(1,{type:'usage',usage:failed}),
      record(2,{type:'finish',reason:{kind:'error',failure:{message:'private-failure'}}})]}),
    event(3,'llm/retry',{...pos,provider,retryId:'private-retry-id',retry:1}),
    event(4,'llm/retry-started',{...pos,retryId:'private-retry-id',retry:1}),
    event(5,'request/context',route),result,
    event(7,'compaction/start',{turn:1,compactionId:'private-compaction-id'}),
    event(8,'compaction/summary',{compactionId:'private-compaction-id',summary:[{text:'private-summary'}],llmStreamCall:true,
      rawOutput:[{text:'private-raw'}],provider:'deepseek',model:'chat',usage:{inputTokens:9,outputTokens:4,totalTokens:13}}),
    event(9,'user/message',{source:{kind:'compaction'},content:[{type:'text',text:'private-summary'}]}),
    event(10,'compaction/end',{turn:1,compactionId:'private-compaction-id'}),
    {...result,seq:11}]);
  await ui.logs.refresh();await ui.logs.refresh();
  const file=ui.logs.dataFile,before=ui.logs.store.db.prepare('SELECT total_changes() AS n').get().n;
  const first=readModelUsage(file,{limit:3}),next=readModelUsage(file,{after:first.nextAfter});
  const receipts=[...first.items,...next.items],counted=receipts.filter(item=>item.countable);
  assert.equal(first.items.length,3);assert.equal(next.nextAfter,null);assert.equal(next.sourceGaps,0);
  assert.equal(ui.logs.store.db.prepare('SELECT total_changes() AS n').get().n,before);
  assert.deepEqual(counted.map(item=>item.sessionSeq),[2,6,8]);
  assert.deepEqual(counted.map(item=>item.provider),[provider,provider,'deepseek']);
  assert.deepEqual(counted.map(item=>item.model),[model,model,'chat']);
  assert.equal(counted[0].usage.cacheReadTokens,null);
  assert.equal(counted[0].outcome,'error');assert.equal(counted[2].turn,1);
  assert.deepEqual(counted[1].usage,usage);
  assert.equal(counted[1].responseModel,'model-rev2');assert.equal(counted[1].responseIdHash,hash('private-response-id'));
  assert.equal(counted[1].firstChunkTime,1700000000004);assert.equal(counted[1].finishTime,1700000000006);
  assert.equal(counted.reduce((total,row)=>total+row.usage.totalTokens,0),136);
  assert.equal(receipts.at(-1).duplicateOf,counted[1].id);
  assert.equal(receipts.at(-1).countableForWork,false);
  assert.equal(receipts.filter(row=>row.kind==='retry-marker').length,2);
  assert.doesNotMatch(JSON.stringify(receipts),/private-/);
  assert.throws(()=>readModelUsage(file,{limit:0}),/分页/);
  assert.throws(()=>readModelUsage(join(ui.directory,'missing.sqlite')));
});

test('measurement gaps distinguish absent receipts, unfinished streams, failed compaction, single tokens and measured zero',async t=>{
  const ui=await fixture(t),binding={...ui.logs.sessions.get('known-session'),historyId:hash('sample')};
  const source={kind:'model',model:'chat',provider:'deepseek'};
  const message=(seq,usage)=>event(seq,'assistant/message',{turn:1,step:seq,message:{source},usage});
  const zero={inputTokens:0,outputTokens:0,totalTokens:0};
  const rows=[message(0,undefined),message(1,zero),message(2,{...zero,inputTokens:1,totalTokens:1}),
    message(3,{inputTokens:20,outputTokens:3}),message(4,{...zero,cacheReadTokens:3}),
    event(5,'assistant/attempt',{turn:1,step:5,stream:[{type:'chunk',time:12,chunk:{type:'usage',usage:zero}}]}),
    event(6,'compaction/end',{turn:null,compactionId:'err',error:[{message:'private-compaction-failure'}]}),
    event(7,'compaction/summary',{...source,usage:zero}),
    message(8,{inputTokens:-1,outputTokens:2,totalTokens:1})];
  for(const row of rows)ui.logs.sessionEvent(binding,row,false);
  const {items}=readModelUsage(ui.logs.dataFile);
  assert.equal(items.length,9);assert.equal(items[0].usage,null);assert.ok(items[0].gaps.includes('usage-missing'));
  assert.deepEqual(items.filter(item=>item.countable).map(item=>item.sessionSeq),[1]);
  assert.equal(items[1].usage.totalTokens,0);
  for(const [seq,gap] of [[2,'single-token'],[3,'cache-unreported'],[4,'inconsistent-total'],[5,'unsettled-stream'],
    [6,'compaction-failed'],[7,'unverified-compaction-call'],[8,'invalid-counter']])assert.ok(items[seq].gaps.includes(gap));
  assert.equal(items[6].usage,undefined);assert.doesNotMatch(JSON.stringify(items),/private-/);
});

test('shared work attributed after settlement stays one receipt and legacy history remains non-additive',async t=>{
  const ui=await fixture(t),binding=ui.logs.sessions.get('known-session');
  const row=event(0,'assistant/message',{turn:1,step:1,message:{source:{kind:'model',provider:'deepseek',model:'chat'}},
    usage:{inputTokens:9,outputTokens:2,totalTokens:11}});
  for(const historyId of [undefined,hash('session')]){
    const owner={...binding,historyId};
    ui.logs.sessionEvent(owner,{...row,seq:historyId?1:0},false);
    ui.logs.store.relateTurn(binding.sessionId,1,{relatedWorkRefs:['JW-A','JW-B'],relatedTriggerIds:['a','b']},historyId);
  }
  const {items}=readModelUsage(ui.logs.dataFile);
  assert.equal(items.length,2);assert.ok(items[0].gaps.includes('unverified-history'));
  assert.equal(items.filter(item=>item.countable).length,1);
  assert.equal(items[1].shared,true);assert.deepEqual(items[1].workRefs,['JW-A','JW-B']);
  assert.deepEqual(items[1].triggerIds,['a','b']);
});

test('manual compaction never borrows the previous work and missing settlement stays measurable as a gap',async t=>{
  const ui=await fixture(t),binding={...ui.logs.sessions.get('known-session'),historyId:hash('manual')};
  const manual={turn:null,compactionId:'manual'},usage={inputTokens:12,outputTokens:4,totalTokens:16};
  for(const row of [event(0,'turn/start',{turn:1}),event(1,'compaction/start',manual),
    event(2,'compaction/summary',{compactionId:'manual',llmStreamCall:true,provider:'deepseek',model:'chat',usage}),
    event(3,'compaction/end',manual),event(4,'compaction/start',{turn:1,compactionId:'failed'}),
    event(5,'compaction/end',{turn:1,compactionId:'failed',error:[{message:'failure'}]}),
    event(6,'compaction/start',{turn:1,compactionId:'open'})])ui.logs.sessionEvent(binding,row,false);
  ui.logs.store.relateTurn(binding.sessionId,1,{relatedWorkRefs:['JW-PRIOR']},binding.historyId);
  const {items}=readModelUsage(ui.logs.dataFile);
  assert.equal(items[1].turn,null);assert.deepEqual(items[1].workRefs,[]);
  assert.equal(items[1].countable,true);
  assert.ok(items[4].gaps.includes('compaction-unmeasured'));
  assert.ok(items[5].gaps.includes('compaction-incomplete'));
});

test('null inbound history keeps the surrounding delegation snapshots, advances paging and stays idempotent', async t => {
  const { db, logs } = await fixture(t);
  const org = { organizationId: 'ops', organizationName: '发布运维部' };
  const insert = db.prepare('INSERT INTO kv VALUES (?,?)');
  const edge = id => insert.run('process-delegation:in:' + id, JSON.stringify({ source: 'parent', request: { delegationId: id }, phase: 'routed' }));
  edge('first');
  insert.run('process-delegation:history-in-v2:first', 'null');
  for (let i = 0; i < 198; ++i) insert.run('process-delegation:trigger:' + i, JSON.stringify('trigger-' + i));
  insert.run('process-delegation:history-in-v2:last', 'null');
  edge('last');
  const page = () => logs.sources.coreDatabase(db, org, 'core:ops');
  const entries = logs.store.db.prepare("SELECT event,refs,detail FROM entries WHERE organization_id='ops' ORDER BY id");
  page();
  assert.equal(logs.store.cursor('core:ops:kv'), 200);
  page();
  assert.equal(logs.store.cursor('core:ops:kv'), 0);
  const rows = entries.all();
  assert.equal(rows.length, 202);
  assert.deepEqual(rows.filter(r => r.event === 'instance/process-delegation/in/snapshot').map(r => JSON.parse(r.refs).delegationId), ['first', 'last']);
  for (const row of [rows[1], rows[200]]) {
    assert.equal(JSON.parse(row.detail).record, null);
    assert.equal(JSON.parse(row.refs).delegationId, undefined);
  }
  page(); page();
  assert.equal(entries.all().length, 202);
  db.prepare('UPDATE kv SET value=? WHERE key=?').run('{"version":2,"entries":[]}', 'process-delegation:history-in-v2:first');
  page();
  assert.equal(entries.all().length, 203);
  assert.equal(logs.storageFailure, '');
});

test('serial preparation logs follow each request, including through a checkpoint on a reused native Session', async t => {
  const ui = await fixture(t), org = { organizationId: 'child', organizationName: 'Child' };
  const sessionKey = 'delegation:first', binding = { ...org, role: 'jarvis', sessionId: 'shared-prepare', refs: { sessionKey } };
  ui.logs.sources.bind(binding.sessionId, org, binding.role, binding.refs);
  const second = 'prepare-next:' + hash(JSON.stringify(sessionKey)) + ':second';
  let seq = 0;
  for (const [turn, requestId] of [[1, 'prepare:first'], [2, second], [3, 'prepare-next:' + '0'.repeat(64) + ':foreign']]) {
    ui.logs.sources.processRow({ key: 'process-runtime:request:' + turn, value: JSON.stringify({ role: 'jarvis', sessionKey, requestId }) }, org);
    const source = { kind: 'superjarvis-process', instanceId: 'child', sessionKey, requestId };
    const emit = (type, data) => ui.logs.sessionEvent(binding, event(seq++, type, { turn, ...data }), false);
    emit('turn/start', {});
    emit('user/message', { id: 'sjp:' + turn, source, content: [{ type: 'text', text: 'Prepare' }] });
    for (const kind of ['compact-checkpoint', 'runtime-context', 'time-context'])
      emit('user/message', { id: kind + turn, source: { kind }, content: [{ type: 'text', text: 'Summary' }] });
    emit('assistant/message', { message: { content: [{ type: 'text', text: 'Done' }] } });
  }
  const items = await ui.list({ organization: 'child' });
  for (const [turn, expected] of [[1, 'first'], [2, 'second'], [3, undefined]]) {
    const output = items.find(item => item.event === 'assistant/message' && item.refs.nativeTurn === turn);
    assert.equal(output.refs.delegationId, expected);
    const request = items.find(item => item.event === 'instance/process-runtime/request/snapshot' && item.refs.requestId === output.refs.requestId);
    assert.equal(request.refs.delegationId, expected);
  }
});

test('a failed preparation without a child ticket links only through both authentic submit records and the parent assignment', async t => {
  const ui = await fixture(t), { sources, links } = ui.logs;
  const root = { organizationId: 'root', organizationName: 'Root' }, child = { organizationId: 'child', organizationName: 'Child' };
  const trace = 'work:root:JW-prepare', parent = { id: 'ticket', decisionId: 'decision', assignments: [{ id: 'assignment' }] };
  const key = (...parts) => identity(...parts).slice(0, 32);
  const delegationId = key('delegation', 'root', parent.id, 'assignment'), commandId = key(delegationId, 'submit');
  const request = { operation: 'submit', commandId, delegationId, targetInstanceId: 'child', parentTicketId: parent.id,
    parentAssignmentId: 'assignment', parentDecisionId: 'decision', path: ['root'], tools: ['read'] };
  const sessionKey = 'delegation:prior', requestId = 'prepare-next:' + hash(JSON.stringify(sessionKey)) + ':' + delegationId;
  const binding = { ...child, role: 'jarvis', sessionId: 'prepare', refs: { sessionKey } };
  const emit = (seq, type, data) => ui.logs.sessionEvent(binding, event(seq, type, { turn: 2, ...data }), false);
  emit(0, 'turn/start', {});
  emit(1, 'user/message', { id: 'sjp:test', role: 'user', source: { kind: 'superjarvis-process', instanceId: 'child', sessionKey, requestId },
    content: [{ type: 'text', text: JSON.stringify({ ticketId: 'untrusted', assignmentId: 'untrusted' }) }] });
  emit(2, 'user/message', { id: 'time', role: 'user', source: { kind: 'time-context' }, content: [] });
  emit(3, 'assistant/attempt', { step: 1, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: {
    kind: 'error', failure: { code: 'INVALID_CREDENTIAL' } } } }] });
  emit(4, 'turn/end', { reason: { kind: 'error' } });
  const errors = async () => (await ui.logs.list({ trace, level: 'error' })).items.filter(item => item.event === 'assistant/attempt');
  const incoming = (r, source = 'root', digest = hash(JSON.stringify(r))) => sources.processRow({ key: 'process-delegation:in:' + delegationId,
    value: JSON.stringify({ phase: 'failed', source, request: r, commands: { [commandId]: { request: r, hash: digest } } }) }, child);
  const saveParent = value => sources.coreRow('ticket', { id: parent.id, value: JSON.stringify(value) }, root, 'core:root');
  const snapshot = { delegationId, parentTicketId: parent.id, parentAssignmentId: 'assignment', childInstanceId: 'child', status: 'failed',
    receipts: { [commandId]: 'unavailable' } };
  sources.processRow({ key: 'process-delegation:out:' + key(parent.id, 'assignment'),
    value: JSON.stringify({ submitAttempted: true, request, snapshot }) }, root);
  links.command('root', { id: 'root-command', workRef: 'JW-prepare', origin: {} }, { ticketId: parent.id });
  saveParent({ ...parent, assignments: [{ id: 'different' }] });
  incoming(request);
  assert.deepEqual(await errors(), []);
  incoming({ ...request, tools: ['write'] });
  saveParent(parent);
  assert.deepEqual(await errors(), []);
  incoming(request, 'foreign');
  assert.deepEqual(await errors(), []);
  incoming(request, 'root', 'mismatch');
  assert.deepEqual(await errors(), []);
  incoming(request);
  const linked = await errors();
  assert.equal(linked.length, 1);
  assert.equal(linked[0].refs.delegationId, delegationId);
  assert.equal(linked[0].refs.ticketId, undefined);
  assert.equal(linked[0].traceId, trace);
});

test('isolated preparation retries follow their original task even when the native error predates journal discovery', async t => {
  const ui = await fixture(t), { sources, links } = ui.logs;
  const root = { organizationId: 'root', organizationName: 'Root' }, child = { organizationId: 'child', organizationName: 'Child' };
  const key = (...parts) => identity(...parts).slice(0, 32);
  const delegationId = key('delegation', 'root', 'parent', 'a', 'child'), commandId = key(delegationId, 'submit');
  const request = { operation: 'submit', commandId, delegationId, targetInstanceId: 'child', parentTicketId: 'parent',
    parentAssignmentId: 'a', parentDecisionId: 'd', path: ['root'], tools: ['read'] };
  const submit = { request, hash: hash(JSON.stringify(request)) };
  const incoming = bindingHash => sources.processRow({ key: 'process-delegation:in:' + delegationId, value: JSON.stringify({
    request, phase: 'failed', source: 'root', commands: { [commandId]: submit }, preparation: { number: 3, bindingHash, suspendedNonce: 1 },
  }) }, child);
  const emit = (id, digest, sessionKey = 'delegation-retry:' + digest) => {
    const requestId = 'prepare-retry:' + digest;
    const binding = { ...child, sessionId: id, role: 'jarvis', refs: { sessionKey } };
    sources.processRow({ key: 'process-runtime:request:' + id, value: JSON.stringify({ sessionKey, requestId, role: 'jarvis' }) }, child);
    const source = { kind: 'superjarvis-process', instanceId: 'child', sessionKey, requestId };
    ui.logs.sessionEvent(binding, event(0, 'user/message', { source, turn: 1, id: 'sjp:test-' + id, content: [] }), false);
    ui.logs.sessionEvent(binding, event(1, 'assistant/attempt', { turn: 1, step: 1, stream: [
      { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_CREDENTIAL' } } } },
    ] }), false);
  };
  const trace = 'work:root:JW-retry';
  const attempts = async () => (await ui.logs.list({ trace })).items.filter(item => item.event === 'assistant/attempt');
  emit('earlier', identity(delegationId, 2));
  emit('wrong-session', identity(delegationId, 2), 'delegation-retry:' + '0'.repeat(64));
  emit('wrong-retry', identity(delegationId, 4));
  links.command('root', { id: 'parent-command', workRef: 'JW-retry', origin: {} }, { ticketId: 'parent' });
  sources.coreRow('ticket', { id: 'parent', value: JSON.stringify({ id: 'parent', decisionId: 'd', assignments: [{ id: 'a' }] }) }, root, 'core:root');
  sources.processRow({ key: 'process-delegation:out:' + key('parent', 'a', 'child'), value: JSON.stringify({ request, submitAttempted: true }) }, root);
  incoming('unverified');
  assert.deepEqual(await attempts(), []);
  incoming(identity('root', submit.hash));
  emit('resumed', identity(delegationId, 3, 1));
  assert.deepEqual((await attempts()).map(item => item.refs.sessionId).sort(), ['earlier', 'resumed']);
  const snapshots = (await ui.logs.list({ trace })).items.filter(item => item.event === 'instance/process-runtime/request/snapshot');
  assert.equal(snapshots.length, 2);
  assert.ok(snapshots.every(item => item.refs.delegationId === delegationId && item.refs.sessionKey === '[REDACTED]'));
});

test('material and help snapshots expose the real assignment, progress and safe diagnosis without granting the file', async t => {
  const ui = await fixture(t), org = { organizationId: 'root', organizationName: 'Group' };
  const base = { ticketId: 'test-ticket', assignmentId: 'test-assignment' };
  ui.logs.sources.processRow({ key: 'process-delegation:help:fixture', value: { ...base, id: 'fixture',
    receivedAt: '2026-01-01T00:00:00Z', request: { missing: '基础版本' }, modelFailure: { code: 'AUTH' } } }, org);
  ui.logs.sources.processRow({ key: 'process-runtime:material-pull:fixture', value: { ...base, status: 'ready',
    stamp: { id: 'fetch-1' }, transferred: 17, files: [{ path: '/private/content' }], verified: 1700000000000 } }, org);
  const rows = await ui.list({ organization: 'root' });
  const help = rows.find(row => row.title === '部门求助状态快照');
  assert.equal(help.refs.ticketId, base.ticketId);
  assert.equal(help.level, 'warn');
  assert.match(help.summary, /基础版本.*协调受阻.*AUTH/);
  const receipt = rows.find(row => row.title === '领取资料状态快照');
  assert.equal(receipt.refs.assignmentId, base.assignmentId);
  assert.match(receipt.summary, /已校验/);
  assert.doesNotMatch(JSON.stringify(receipt), /private\/content/);
});
