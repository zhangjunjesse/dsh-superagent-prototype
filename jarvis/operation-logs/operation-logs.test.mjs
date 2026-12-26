import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync,readFileSync,statSync,mkdirSync,writeFileSync,realpathSync,symlinkSync } from 'node:fs';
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
  return {logs,db,directory,ctx,services,opened,history,cleanup,emit:(id,value,session={})=>{for(const listener of listeners)listener({id,...session},value);},runtime,list:async query=>(await logs.list(new URLSearchParams(query))).items};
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
  const stored=ui.logs.store.db.prepare('SELECT log_detail(detail) AS detail FROM entries').all().map(row=>row.detail).join();assert.equal(stored.includes('env-canary'),false);
});

test('Keychain command passwords and environment suffixes are masked in the full archived tool event', async t => {
  const commands = [
    "security add-generic-password -s service -a user -w 'canary-one extra' -U",
    '/usr/bin/security add-internet-password -a user -w "canary-two words" -s host',
    'security add-generic-password -w canary-three\\ escaped -U',
    'security add-generic-password -w=canary-four',
    'client --password "canary-five words" --token=canary-six',
    'security add-generic-password -s svc -w \\\n  "canary-seven words"',
    'security add-generic-password -a user "-w" "canary-eight words" -U',
    "security add-generic-password '-w' canary-nine -U",
    'security add-internet-password "-w"=\'canary-ten words\' -U',
    "security add-generic-password '-w'=\"canary-eleven words\" -U",
    "client '--password' 'canary-twelve words'",
  ];
  const env = { DEPLOY_TOKEN: 'canary-token', SERVICE_SECRET: 'canary-secret', DB_PASSWORD: 'canary-password', SIGNING_KEY: 'canary-key' };
  const ordinary = { maxTokens: 500, inputTokens: 100, outputTokens: 50, totalTokens: 150, key: 'normal', workRef: 'JW-safe' };
  const input = { commands, env, ordinary, argv: ['security','add-generic-password','-w','canary-argv','-U'],
    script: Object.entries(env).map(([k,v]) => 'export ' + k + '=' + v).join('\n') };
  const clean = redact(input);
  assert.deepEqual(clean.ordinary, ordinary);
  assert.ok(Object.values(clean.env).every(value => value === '[REDACTED]'));
  assert.equal(clean.commands[0], 'security add-generic-password -s service -a user -w [REDACTED] -U');
  assert.equal(clean.argv[3], '[REDACTED]');
  assert.equal(clean.commands[6], 'security add-generic-password -a user "-w" [REDACTED] -U');
  assert.equal(clean.commands[8], 'security add-internet-password "-w"=[REDACTED] -U');
  assert.deepEqual(redact(['security','add-generic-password','"-w"','canary-argv']),['security','add-generic-password','"-w"','[REDACTED]']);
  assert.doesNotMatch(JSON.stringify(clean), /canary|extra|escaped|words/);
  assert.equal(redactText('curl -w response-time'), 'curl -w response-time');
  const ui = await fixture(t);
  ui.emit('known-session', event(0,'tool/call',{ turn: 1, step: 1, callId: 'secret-command', name: 'bash',
    arguments: JSON.stringify({ command: commands[0], ...input }) }));
  const row = ui.logs.store.db.prepare("SELECT summary,log_detail(detail) AS detail FROM entries WHERE event='tool/call'").get();
  assert.doesNotMatch(row.summary + row.detail, /canary|extra|escaped|words/);
  const saved = JSON.parse(JSON.parse(row.detail).sessionEvent.data.arguments);
  assert.deepEqual(saved.ordinary, ordinary);
  assert.equal(saved.command, clean.commands[0]);
});

test('quoted shell assignments mask nested command passwords without changing ordinary variables', async t => {
  const commands = ['cmd="security add-generic-password -w canary-one"; sh -c "$cmd"',
    "cmd_2='security add-internet-password -w canary-two'; curl -w response-time"];
  for (const command of commands) {
    const expected = command.replace(/canary-\w+/,'[REDACTED]');
    assert.equal(redactText(command),expected);
    assert.equal(redactText(expected),expected);
  }
  const ordinary = 'label="normal words"; formatter=\'curl -w response-time\'';
  assert.equal(redactText(ordinary),ordinary);
  const ui = await fixture(t);
  ui.emit('known-session',event(0,'tool/call',{turn:1,step:1,callId:'assigned',name:'bash',arguments:JSON.stringify({commands})}));
  const row = ui.logs.store.db.prepare("SELECT summary,log_detail(detail) AS detail FROM entries WHERE event='tool/call'").get();
  assert.doesNotMatch(row.summary+row.detail,/canary/);
});

test('shell option fragments are masked within each command without consuming a later curl formatter', async t => {
  const commands = [];
  for (const separator of [' && ',' || ',';',' | ','\n']) {
    const command = 'security add-generic-password -s "svc;name" -"w" "canary && private"' + separator + 'curl -w response-time';
    commands.push(command);
    assert.equal(redactText(command),command.replace('"canary && private"','[REDACTED]'));
    const reversed = 'curl -w response-time' + separator + 'security add-internet-password -w canary';
    assert.equal(redactText(reversed),reversed.replace('canary','[REDACTED]'));
  }
  for (const flag of ['"-password"', "'-token'", '-secret', '"--pass"word', "--to'ke'n", '-"secret"']) {
    commands.push('client '+flag+' "canary one" '+flag+"='canary two'");
    assert.equal(redactText(commands.at(-1)),'client '+flag+' [REDACTED] '+flag+'=[REDACTED]');
    assert.deepEqual(redact(['client',flag,'canary']),['client',flag,'[REDACTED]']);
  }
  const args = ['security','add-generic-password','-"w"','canary','&&','curl','-w','response-time'];
  assert.deepEqual(redact(args),args.with(3,'[REDACTED]'));
  const ui = await fixture(t);
  ui.emit('known-session',event(0,'tool/call',{turn:1,step:1,callId:'mixed',name:'bash',arguments:JSON.stringify({commands,args})}));
  const row = ui.logs.store.db.prepare("SELECT summary,log_detail(detail) AS detail FROM entries WHERE event='tool/call'").get();
  assert.doesNotMatch(row.summary+row.detail,/canary|private/);
  assert.match(row.detail,/curl -w response-time/);
});

test('LogStore waits ten seconds for locks and closes the handle if index initialization fails', t => {
  const store = new LogStore(':memory:');
  try { assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 10000); }
  finally { store.close(); }
  const dir = mkdtempSync(join(tmpdir(), 'operation-logs-init-')), file = join(dir, 'invalid.sqlite');
  t.after(() => rmSync(dir,{ recursive:true, force:true }));
  const invalid = new DatabaseSync(file);
  invalid.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY)');
  invalid.close();
  const original = DatabaseSync.prototype.close, closed = [];
  const close = t.mock.method(DatabaseSync.prototype, 'close', function () {
    original.call(this);
    closed.push(this);
  });
  try { assert.throws(() => new LogStore(file), /no such column: trace_id/); }
  finally { close.mock.restore(); }
  assert.equal(closed.length, 1);
  assert.equal(closed[0].isOpen, false);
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
  assert.equal(reopened.store.gaps().recent[0].reason,'Synthetic retained gap');
  const gap=reopened.coverage().sources.find(item=>item.id==='source-gaps');
  assert.equal(gap.status,'partial');
  assert.match(gap.detail,/暂时无法读取/);
  assert.doesNotMatch(gap.detail,/Synthetic retained gap/);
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

const endedMessage = 'Ticket ended; new work needs a new authorized ticket';
function readyTicket(logs, binding, overrides = {}) {
  const { organizationId, organizationName } = binding, id = binding.refs.ticketId;
  const at = new Date(1700000000001).toISOString();
  const ticket = { id, updatedAt: at, ended: { outcome: 'completed', by: 'executor', at },
    assignments: [{ id: binding.refs.assignmentId ?? 'a-' + id, state: 'ended', report: { state: 'ready', summary: '交付', at } }],
    ...overrides };
  return logs.sources.coreRow('ticket', { id, value: JSON.stringify(ticket) }, { organizationId, organizationName }, 'core:' + organizationId);
}
function readyEvents({ state = 'ready', reported = true, failed = false, code = 'UNKNOWN' } = {}) {
  const step = { turn: 1, step: 9 }, callId = 'report-9';
  return [
    event(0, 'tool/call', { ...step, name: 'orchestrator_report', callId, arguments: JSON.stringify({ state, summary: '交付' }) }),
    { ...event(1, 'tool/result', { ...step, message: { role: 'tool', source: { kind: 'tool', callId },
      toolCallId: callId, isError: failed, content: [{ type: 'text', text: JSON.stringify({ reported, notification: 'internal_only' }) }] } }),
      sourceEventSeqs: [0] },
    event(2, 'step/end', step),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: endedMessage, code } } }),
  ];
}

test('a confirmed Worker ready receipt keeps the native end guard readable without a work or department error', async t => {
  const ui = await fixture(t), { logs } = ui, trace = 'work:root:JW-guard';
  const org = { organizationId: 'ops', organizationName: '发布运维部' };
  const binding = { ...org, role: 'worker', sessionId: 'worker-deploy', historyId: hash('deploy'), refs: { ticketId: 'deploy' } };
  logs.links.remember('ops', binding.refs, trace);
  readyTicket(logs, binding);
  const events = readyEvents();
  for (const e of events) logs.sessionEvent(binding, e, false);
  const verify = async () => {
    const page = await logs.list({ trace, mode: 'key' });
    const guard = page.items.find(row => row.event === 'turn/end');
    assert.equal(page.traces[0].errorCount, 0);
    assert.equal(page.traces[0].warnCount, 1);
    assert.equal(page.traces[0].status, 'done');
    assert.equal(page.pipeline[0].errorCount, 0);
    assert.equal(page.pipeline[0].state, 'done');
    assert.equal(guard.level, 'warn');
    assert.match(guard.title, /工单已结束/);
    assert.equal(page.traces[0].latestTitle, guard.title);
    assert.equal(page.pipeline[0].lastTitle, guard.title);
    assert.equal(page.rawTotal, events.length + 1, 'the independent ticket proof and all four native events remain readable');
    assert.equal((await logs.list({ trace, level: 'error' })).total, 0);
    assert.equal((await logs.list({ level: 'error', mode: 'milestones' })).rawTotal, 0);
    assert.deepEqual((await ui.list({ level: 'warn', organization: 'ops', mode: 'milestones' })).map(row => row.id), [guard.id]);
    const detail = await logs.detail(guard.id);
    assert.equal(detail.level, guard.level);
    assert.equal(detail.title, guard.title);
    assert.equal(detail.summary, endedMessage);
    assert.deepEqual(detail.detail.sessionEvent, events.at(-1));
    assert.equal((await ui.list({ trace, q: endedMessage }))[0].id, guard.id);
    return guard.id;
  };
  const id = await verify();
  // Existing archives retain the DSH error and the complete original event.
  const raw = () => logs.store.db.prepare('SELECT level,detail FROM entries WHERE id=?').get(id);
  const stored = raw();
  assert.equal(stored.level, 'error');
  logs.store.close();
  logs.store = logs.links.store = logs.sources.store = new LogStore(logs.dataFile);
  assert.equal(await verify(), id);
  assert.deepEqual(raw(), stored);
  logs.sessionEvent(binding, event(4, 'tool/result', { turn: 2, message: { isError: true,
    content: [{ type: 'text', text: endedMessage }] } }), false);
  logs.sessionEvent(binding, event(5, 'turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'IPC timeout' } } }), false);
  readyTicket(logs, binding, { title: '验收已完成' });
  const errors = await logs.list({ trace, level: 'error' });
  assert.deepEqual(errors.items.map(row => row.summary), ['IPC timeout', endedMessage]);
  assert.equal(errors.total, 2);
  assert.equal(errors.traces[0].errorCount, 2);
  assert.equal(errors.pipeline[0].errorCount, 2);
});

test('a ready call alone, a failed report, another history or turn, or a separate fault cannot excuse a Worker error', async t => {
  const ui = await fixture(t), { logs } = ui;
  for (const [name, options] of Object.entries({
    unconfirmed: { reported: false }, failed: { failed: true }, blocked: { state: 'blocked' }, timeout: { code: 'ETIMEDOUT' },
    history: {}, turn: {}, ticket: {}, call: {}, intervening: {}, missing: {}, provider: {}, mixed: {},
  })) {
    const trace = 'work:root:JW-' + name, binding = { organizationId: 'root', organizationName: '集团',
      sessionId: 'worker-' + name, role: 'worker', historyId: hash(name), refs: { ticketId: name } };
    logs.links.remember('root', binding.refs, trace);
    const events = readyEvents(options);
    if (name === 'call') events[1].sourceEventSeqs = [99];
    if (name === 'turn') events[3].data.turn = 2;
    if (name === 'intervening') events[2].type = 'assistant/message';
    if (name === 'provider') events[3].data.reason.failure = { code: 'AUTH' };
    if (name === 'mixed') events[3].data.error = { message: 'IPC timeout' };
    for (const e of events) {
      if (name === 'missing' && e.seq === 1) continue;
      const other = e.seq === 3 ? {} : name === 'history' ? { historyId: hash('prior') }
        : name === 'ticket' ? { refs: { ticketId: 'unrelated' } } : {};
      logs.sessionEvent({ ...binding, ...other }, e, true);
    }
    const errors = await logs.list({ trace, level: 'error' });
    const expected = options.failed ? 2 : 1;
    assert.equal(errors.total, expected, name);
    assert.equal(errors.traces.find(row => row.traceId === trace).errorCount, expected, name);
    assert.equal(errors.pipeline[0].errorCount, expected, name);
    assert.equal(errors.pipeline[0].state, 'error', name);
    assert.equal(errors.items[0].event, 'turn/end', name);
  }
});

test('out-of-order native history resolves the guard only after the matching ready call arrives', async t => {
  const ui = await fixture(t), { logs } = ui, trace = 'work:root:JW-history';
  const binding = { organizationId: 'root', organizationName: '集团', role: 'worker', sessionId: 'worker-a', historyId: hash('worker-a'), refs: { ticketId: 'a' } };
  logs.links.remember('root', binding.refs, trace);
  readyTicket(logs, binding);
  const [call, result, step, end] = readyEvents();
  logs.sessionEvent(binding, end, false);
  assert.equal((await logs.list({ trace })).traces[0].errorCount, 1);
  for (const e of [result, step]) logs.sessionEvent(binding, e, true);
  assert.equal((await logs.list({ trace, level: 'error' })).total, 1);
  logs.sessionEvent(binding, call, true);
  const completed = await logs.list({ trace, level: 'error' });
  assert.equal(completed.total, 0);
  assert.equal(completed.traces[0].errorCount, 0);
  assert.equal(completed.pipeline[0].errorCount, 0);
  assert.deepEqual((await logs.detail((await ui.list({ trace, level: 'warn' }))[0].id)).detail.sessionEvent, end);
});

test('ready guards fail closed on waits, conflicting identities, status, reversed time, unfinished writes and receipt collisions', async t => {
  const { logs } = await fixture(t);
  clearTimeout(logs.timer);
  for (const name of ['valid', 'unconfirmed', 'failed-report', 'department_wait', 'missing_department', 'stopped', 'blocked', 'running', 'no-proof',
    'wrong-org', 'wrong-ticket', 'wrong-assignment', 'assignmentId', 'requestId', 'missing-history', 'blank-history',
    'status', 'earlier', 'open-write', 'failed-write', 'collision', 'rewind']) {
    const trace = 'work:root:JW-' + name;
    const binding = { organizationId: 'ops', organizationName: '发布运维部', role: 'worker', sessionId: 'worker-' + name,
      historyId: name === 'missing-history' ? undefined : name === 'blank-history' ? ' ' : hash(name),
      refs: { ticketId: name, assignmentId: 'a-' + name, requestId: 'r-' + name } };
    logs.links.remember('ops', binding.refs, trace);
    const overrides = {};
    if (name === 'stopped') overrides.ended = { outcome: 'stopped', at: new Date(1700000000001).toISOString() };
    if (name === 'running') overrides.ended = undefined;
    if (name === 'blocked' || name === 'wrong-assignment') overrides.assignments = [{
      id: name === 'blocked' ? binding.refs.assignmentId : 'other', state: 'ended',
      report: { state: name === 'blocked' ? 'blocked' : 'ready', at: new Date(1700000000001).toISOString() },
    }];
    if (name !== 'no-proof') readyTicket(logs, name === 'wrong-org' ? { ...binding, organizationId: 'other' }
      : name === 'wrong-ticket' ? { ...binding, refs: { ticketId: 'other' } } : binding, overrides);
    const [call, result, step, end] = readyEvents();
    if (name === 'unconfirmed') result.data.message.content[0].text = '{"reported":false}';
    if (name === 'failed-report') result.data.message.isError = true;
    if (name === 'department_wait') result.data.message.content[0].text = JSON.stringify({ reported: true, department_wait: { state: 'waiting' } });
    if (name === 'missing_department') call.data.arguments = JSON.stringify({ state: 'ready', missing_department: { responsibility: 'review' } });
    if (name === 'status') end.data.reason.error.status = 403;
    if (name === 'earlier') end.time = result.time - 1;
    const writes = [];
    if (name === 'open-write' || name === 'failed-write') {
      writes.push(event(0, 'tool/call', { turn: 1, step: 9, name: 'write', callId: 'write', arguments: '{}' }));
      if (name === 'failed-write') writes.push(event(1, 'tool/result', { turn: 1, step: 9, message: { callId: 'write',
        isError: true, content: [{ type: 'text', text: 'write failed' }] } }));
      for (const native of [call, result, step, end]) native.seq += writes.length;
      result.sourceEventSeqs = [call.seq];
    }
    for (const native of [...writes, call, result, step, end]) {
      const mismatch = (name === 'assignmentId' && native === call) || (name === 'requestId' && native === result);
      logs.sessionEvent(mismatch ? { ...binding, refs: { ...binding.refs, [name]: 'other' } } : binding, native, false);
    }
    if (name === 'collision' || name === 'rewind') {
      assert.equal((await logs.list({ trace, level: 'error' })).total, 0);
      if (name === 'collision') assert.equal(logs.sessionEvent(binding, { ...call, time: call.time + 1 }, true).failed, true);
      else logs.store.gap('rewind:history-v2:' + binding.historyId, { reason: 'rewound' });
    }
    const errors = await logs.list({ trace, level: 'error' });
    const expected = name === 'valid' ? 0 : ['failed-write','failed-report'].includes(name) ? 2 : 1;
    assert.equal(errors.total, expected, name);
    assert.equal(errors.pipeline[0].errorCount, expected, name);
    assert.equal(logs.store.traceSummaryRows().find(row => row.trace_id === trace).error_count, expected, name);
    const [guard] = (await logs.list({ trace, q: endedMessage })).items;
    assert.equal(guard.level, name === 'valid' ? 'warn' : 'error', name);
    assert.deepEqual((await logs.detail(guard.id)).detail.sessionEvent, end, name);
  }
});

test('a ready guard requires explicit sources, a continuous receipt chain, settled writes and a consistent final report', async t => {
  const {logs} = await fixture(t);
  clearTimeout(logs.timer);
  for (const scenario of ['no-source','missing-event','missing-receipt','middle-collision','complete-chain',
    'open-write','failed-write','failed-shell','settled-write','unreviewed','failure','summary','report-time']) {
    const trace = 'work:root:JW-' + scenario;
    const binding = { organizationId:'ops', organizationName:'Ops', role:'worker', sessionId:'w-' + scenario,
      historyId:hash(scenario), refs:{ticketId:scenario} };
    logs.links.remember('ops',binding.refs,trace);
    const changes = {}, at = new Date(1700000000001).toISOString();
    if (['unreviewed','summary','report-time'].includes(scenario)) changes.assignments = [{
      id:'a-'+scenario, state:'ended', report:{state:'ready',summary:scenario==='summary' ? 'a different delivery' : '交付',
        at:scenario==='report-time' ? new Date(1700000000002).toISOString() : at},
      ...(scenario==='unreviewed' ? {resultReviews:[{id:'review-without-decision'}]} : {}),
    }];
    if (scenario==='report-time') changes.ended={outcome:'completed',at:new Date(1700000000002).toISOString()};
    readyTicket(logs,binding,changes);
    const [call, result, step, end] = readyEvents(), events = [];
    if (scenario === 'no-source') delete result.sourceEventSeqs;
    if (scenario === 'failure') result.data.message.content[0].text = JSON.stringify({reported:true,failure:{code:'ERROR'}});
    if (['open-write','failed-write','failed-shell','settled-write'].includes(scenario)) {
      events.push({ ...event(0,'tool/call',{turn:1,step:8,name:scenario==='failed-shell'?'bash':'write',callId:'w',arguments:'{}'}),time:1699999999998 });
      if (scenario !== 'open-write') events.push({ ...event(1,'tool/result',{turn:1,step:8,
        message:{callId:'w',isError:scenario!=='settled-write',content:[{type:'text',text:'write result'}]}}),
        sourceEventSeqs:[0],time:1699999999999 });
      for (const e of [call,result,step,end]) e.seq += events.length;
      result.sourceEventSeqs = [call.seq];
    }
    events.push(call);
    if (['missing-event','missing-receipt','middle-collision','complete-chain'].includes(scenario)) {
      for (const e of [result,step,end]) e.seq++;
      const middle = event(1,'job/settled',{turn:1,step:9,status:'completed'});
      if (scenario === 'missing-event') logs.store.eventMatches(binding.historyId,middle,true);
      else events.push(middle);
    }
    for (const e of [...events,result,step,end]) logs.sessionEvent(binding,e,false);
    if (scenario === 'missing-receipt') logs.store.db.prepare('DELETE FROM session_receipts WHERE history=? AND seq=1').run(binding.historyId);
    if (scenario === 'middle-collision') logs.store.gap('collision:'+binding.historyId+':1',{reason:'conflict'});
    const allowed = ['settled-write','complete-chain'].includes(scenario);
    const expected = allowed ? 0 : ['failed-write','failed-shell'].includes(scenario) ? 2 : 1;
    const page = await logs.list({trace,level:'error'});
    assert.equal(page.total,expected,scenario);
    assert.equal(page.pipeline[0].errorCount,expected,scenario);
    assert.equal((await logs.list({trace,level:'warn'})).total,allowed?1:0,scenario);
  }
});

test('a ready guard cannot overlook pending tools with string or larger step numbers in the same turn', async t => {
  const {logs} = await fixture(t);
  clearTimeout(logs.timer);
  for (const [name,step] of [['write','8'],['write',10],['read',8]]) {
    const id = name+'-'+step, trace = 'work:root:JW-'+id;
    const binding = {organizationId:'ops',organizationName:'Ops',role:'worker',sessionId:'s-'+id,
      historyId:hash(id),refs:{ticketId:id}};
    logs.links.remember('ops',binding.refs,trace);
    readyTicket(logs,binding);
    const pending = event(0,'tool/call',{turn:1,step,name,callId:'pending',arguments:'{}'});
    pending.time--;
    const final = readyEvents();
    for (const e of final) e.seq++;
    final[1].sourceEventSeqs = [1];
    for (const e of [pending,...final]) logs.sessionEvent(binding,e,false);
    const errors = await logs.list({trace,level:'error'});
    assert.equal(errors.total,1,id);
    assert.equal(errors.pipeline[0].errorCount,1,id);
    assert.equal((await logs.list({trace,level:'warn'})).total,0,id);
  }
});

test('prior writes and reports require matching archived calls, results and intact native receipts even with a warm cache', async t => {
  const {logs} = await fixture(t);
  clearTimeout(logs.timer);
  const db = logs.store.db;
  for (const scenario of ['ok','reported','open-report','failed-report','missing-call','missing-result','deleted-pair','no-receipt',
    'changed-receipt','collision','failure','error','edit-call','edit-result','wrong-source']) {
    const trace = 'work:root:JW-prior-'+scenario, historyId = hash('prior-'+scenario);
    const binding = {organizationId:'ops',organizationName:'Ops',role:'worker',sessionId:'s-'+scenario,
      historyId,refs:{ticketId:scenario}};
    logs.links.remember('ops',binding.refs,trace);
    readyTicket(logs,binding);
    const name = scenario.includes('report') ? 'orchestrator_report' : 'write';
    const call = event(0,'tool/call',{turn:1,step:8,name,callId:'prior',arguments:'{}'});
    const result = event(1,'tool/result',{turn:1,step:8,message:{callId:'prior',isError:scenario==='failed-report',
      content:[{type:'text',text:name==='write'?'written':'{"reported":true}'}]}});
    result.sourceEventSeqs = [0];
    if (scenario==='failure' || scenario==='error') result.data[scenario]={message:'write rejected'};
    call.time-=2; result.time-=2;
    const previous = scenario==='open-report' ? [call] : [call,result];
    const final = readyEvents();
    for (const e of final) e.seq+=previous.length;
    final[1].sourceEventSeqs=[final[0].seq];
    for (const e of [...previous,...final]) logs.sessionEvent(binding,e,false);
    const check = async allowed => {
      const page = await logs.list({trace,level:'error'});
      const count = allowed?0:scenario==='failed-report'?2:1;
      assert.equal(page.total,count,scenario);
      assert.equal(page.pipeline[0].errorCount,count,scenario);
      assert.equal((await logs.list({trace,level:'warn'})).total,allowed?1:0,scenario);
    };
    await check(!['open-report','failed-report','failure','error'].includes(scenario));
    const key = seq => hash('dsh:history:'+historyId+':'+seq);
    if (scenario.startsWith('missing-')) db.prepare('DELETE FROM entries WHERE source_key=?').run(key(scenario==='missing-call'?0:1));
    if (scenario==='deleted-pair') db.prepare('DELETE FROM entries WHERE source_key IN (?,?)').run(key(0),key(1));
    if (scenario==='no-receipt') db.prepare('DELETE FROM session_receipts WHERE history=? AND seq=1').run(historyId);
    if (scenario==='changed-receipt') db.prepare('UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=0').run(hash('changed'),historyId);
    if (scenario==='collision') logs.store.gap('collision:'+historyId+':1',{reason:'conflict'});
    if (scenario.startsWith('edit-')) {
      const id = key(scenario==='edit-call'?0:1);
      const {detail} = db.prepare('SELECT detail FROM entries WHERE source_key=?').get(id);
      db.prepare("UPDATE entries SET detail=json_set(detail,'$.sessionEvent.data.unverified',1) WHERE source_key=?").run(id);
      await check(false);
      db.prepare('UPDATE entries SET detail=? WHERE source_key=?').run(detail,id);
      await check(true);
      continue;
    }
    if (scenario==='wrong-source') db.prepare('UPDATE entries SET source_key=? WHERE source_key=?').run(hash('wrong'),key(0));
    await check(['ok','reported'].includes(scenario));
  }
});

test('receipt edits and deletions immediately revoke a cached ready warning, even without new entries', async t => {
  const {logs}=await fixture(t), trace='work:root:JW-receipts';
  const binding={organizationId:'ops',organizationName:'Ops',role:'worker',sessionId:'receipt-worker',historyId:hash('receipts'),refs:{ticketId:'receipt'}};
  logs.links.remember('ops',binding.refs,trace);
  readyTicket(logs,binding);
  for (const e of readyEvents()) logs.sessionEvent(binding,e,false);
  const check = async n => {
    const errors = await logs.list({trace,level:'error'});
    assert.equal(errors.total,n);
    assert.equal(errors.traces[0].errorCount,n);
    assert.equal((await logs.list({trace,level:'warn'})).total,1-n);
  };
  const db = logs.store.db;
  for (const seq of [0,1,2,3]) {
    const key = [binding.historyId,seq], fingerprint = logs.store.eventReceipt(...key);
    await check(0);
    db.prepare('UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=?').run(hash('other'),...key);
    await check(1);
    db.prepare('UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=?').run(fingerprint,...key);
    await check(0);
    db.prepare('DELETE FROM session_receipts WHERE history=? AND seq=?').run(...key);
    await check(1);
    db.prepare('INSERT INTO session_receipts VALUES (?,?,?)').run(...key,fingerprint);
    await check(0);
  }
});

test('only authentic native chunks can verify a compacted legacy ready argument string', async t => {
  const {logs} = await fixture(t);
  for (const variant of ['exact','different','absent']) {
    const trace='work:root:JW-chunks-'+variant, binding={organizationId:'ops',organizationName:'Ops',role:'worker',
      sessionId:'worker-'+variant,historyId:hash('chunk-'+variant),refs:{ticketId:variant}};
    logs.links.remember('ops',binding.refs,trace);
    readyTicket(logs,binding);
    const [call,result,step,end] = readyEvents(), {name,callId} = call.data;
    const raw = '{ "state": "ready", "summary": "交付" }';
    call.data.arguments=raw;
    for(const e of [call,result,step,end]) e.seq++;
    result.sourceEventSeqs=[1];
    const assistant=event(0,'assistant/message',{turn:1,step:9,message:{
      content:[{type:'tool-call',name,id:callId,arguments:raw}]},stream:variant==='absent'?[]:[
        {type:'tool-call-chunks',name,id:callId,index:0,args:[raw.slice(0,10)]},
        {type:'tool-call-chunks',id:callId,index:0,args:[raw.slice(10),variant==='different'?' ':'']},
      ]});
    for(const e of [assistant,call,result,step,end]) logs.sessionEvent(binding,e,false);
    assert.equal((await logs.list({trace,level:'error'})).total,variant==='exact'?0:1,variant);
  }
});

test('a conflicting backfill receipt remains a gap after the history page rolls back', async t => {
  const ui = await fixture(t), { logs } = ui, sessionId = 'worker-conflict';
  clearTimeout(logs.timer);
  const header = { id:sessionId, createdAt:10 }, historyId = identity(sessionId,header.createdAt,null,0);
  const org = { organizationId:'ops',organizationName:'Ops' }, refs = {ticketId:'conflict'};
  const binding = { ...org, sessionId,historyId,refs,role:'worker' }, trace = 'work:root:JW-conflict';
  logs.sources.bind(sessionId,org,'worker',refs);
  logs.links.remember('ops',refs,trace);
  readyTicket(logs,binding);
  const events = readyEvents();
  for (const e of events) logs.sessionEvent(binding,e,false);
  assert.equal((await logs.list({trace,level:'error'})).total,0);
  const open = ui.ctx.sessionPersistence.open;
  ui.ctx.sessionPersistence.open = async (id,...args) => ({ ...await open(id,...args), ...(id===sessionId ? {header} : {}) });
  ui.history.set(sessionId,events.map(e => e.seq === 1 ? { ...e,time:e.time+1 } : e));
  await logs.refresh();
  assert.equal(logs.store.cursor('history-v2:'+historyId),0);
  assert.equal(logs.store.gaps().count,1);
  assert.equal((await logs.list({trace,level:'error'})).total,1);
  assert.equal((await logs.list({trace,level:'warn'})).total,0);
});

test('only an ignored targetEnded disposition is neutral, not a conflict or a separate business failure', async t => {
  const { logs } = await fixture(t), trace = 'work:root:JW-dispositions';
  const add = (name, outcome, other) => logs.store.append({ at: new Date().toISOString(), organizationId: 'root',
    organizationName: '集团', role: 'worker', level: 'error', event: 'core/disposition/snapshot',
    title: '请求去向状态快照', summary: name, refs: {}, traceId: trace,
    detail: { record: { consumption: { outcome, reason: 'targetEnded' }, ...other } } }, name);
  add('cleanup', 'ignored');
  assert.equal((await logs.list({ trace, level: 'error' })).total, 0);
  const [cleanup] = (await logs.list({ trace })).items;
  assert.match(cleanup.title, /已忽略/);
  assert.equal((await logs.detail(cleanup.id)).detail.record.consumption.reason, 'targetEnded');
  add('unauthorized append', 'conflict');
  add('transport', 'ignored', { error: 'IPC timeout' });
  add('unrecovered', 'ignored', { status: 'failed' });
  const result = await logs.list({ trace, level: 'error' });
  assert.deepEqual(result.items.map(item => item.summary), ['unrecovered', 'transport', 'unauthorized append']);
  assert.equal(result.traces[0].errorCount, 3);
  assert.equal(result.pipeline[0].errorCount, 3);
  assert.equal(result.pipeline[0].state, 'error');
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

test('history revision skips only a complete verified page from the same persistence service', async t => {
  const ui = await fixture(t), { logs } = ui, id = 'known-session';
  const persistence = ui.ctx.sessionPersistence, open = persistence.open;
  const header = { id, createdAt: 10 };
  let revision = 'initial', probes = 0;
  persistence.stat = async sessionId => {
    assert.equal(sessionId, id);
    probes++;
    return { header, revision, eventCount: ui.history.get(id).length };
  };
  persistence.open = async (...args) => ({ ...await open(...args), header });
  ui.history.set(id, Array.from({ length: 201 }, (_, seq) => event(seq, 'turn/start', { turn: seq })));
  ui.opened.length = 0;
  await logs.refresh();
  assert.equal((await logs.list({})).total, 200);
  await logs.refresh();
  assert.equal((await logs.list({})).total, 201);
  const initialProbes = probes;
  await logs.refresh();
  assert.equal(probes, initialProbes + 1);
  assert.equal(ui.opened.length, 2, 'no full reopen once the page is complete');
  revision = 'appended';
  ui.history.get(id).push(event(201, 'turn/end', { turn: 200, reason: { kind: 'error', error: { message: 'IPC timeout' } } }));
  await logs.refresh();
  assert.equal((await logs.list({ level: 'error' })).total, 1);
  assert.equal(ui.opened.length, 3);
  ui.ctx.sessionPersistence = { ...persistence };
  await logs.refresh();
  assert.equal(ui.opened.length, 4, 'equal revisions from another provider are unrelated');
  await logs.refresh();
  assert.equal(ui.opened.length, 4);
  const history = (await ui.list({}))[0].refs.historyId;
  logs.store.setCursor('history-v2:' + history, 201);
  await logs.refresh();
  assert.equal(ui.opened.length, 5, 'a changed cursor is rechecked');
  assert.equal((await logs.list({})).total, 202);
  logs.store.db.prepare('DELETE FROM session_receipts WHERE history=? AND seq=201').run(history);
  await logs.refresh();
  assert.equal(ui.opened.length, 6, 'an absent receipt cannot be masked by a stable revision');
  assert.match(logs.store.gaps().recent[0].reason, /历史倒退/);
  assert.equal(logs.coverage().sources.find(row => row.id === 'sessions').status, 'partial');
});

test('short history reads keep advancing until stat eventCount is covered, even at a stable revision', async t => {
  const ui = await fixture(t), { logs } = ui, id = 'known-session';
  clearTimeout(logs.timer);
  const persistence = ui.ctx.sessionPersistence, open = persistence.open, header = { id, createdAt: 22 };
  const events = Array.from({ length: 5 }, (_, seq) => event(seq,'turn/start',{ turn:seq }));
  ui.history.set(id,events);
  let count = 5;
  const offsets = [];
  persistence.stat = async () => ({ header, revision: 'fixed', eventCount: count });
  persistence.open = async (...args) => {
    const handle = await open(...args);
    return { ...handle, header, read(offset,length) {
      offsets.push(offset);
      return handle.read(offset, Math.min(length,2));
    } };
  };
  for (const size of [2,3,4,5]) {
    await logs.refresh();
    assert.equal((await logs.list({})).total,size);
    assert.equal(logs.completed.has(id),size === 5);
    assert.equal(logs.coverage().sources.find(row => row.id === 'sessions').status, size === 5 ? 'ready' : 'partial');
  }
  await logs.refresh();
  assert.deepEqual(offsets,[0,1,2,3]);
  count = 6;
  await logs.refresh();
  assert.equal(logs.completed.has(id),false,'overlap alone cannot certify a longer history');
  assert.deepEqual(offsets.slice(-4),[4,0,2,5],'recheck the boundary and prefix before reading at the cursor');
  events.push(event(5,'turn/end',{ turn:4,reason:{kind:'completed'} }));
  await logs.refresh();
  assert.equal((await logs.list({})).total,6);
  assert.equal(logs.completed.get(id).next,6);
  count = undefined;
  await logs.refresh();
  await logs.refresh();
  assert.equal(logs.completed.has(id),true,'the direct empty read proves EOF without a count');
  assert.deepEqual(offsets.slice(-5),[5,0,2,4,6]);
});

test('one-event providers advance past the overlap and never certify missing, untyped or unreceipted middle events', async t => {
  const ui = await fixture(t), {logs} = ui, id = 'known-session';
  clearTimeout(logs.timer);
  const persistence = ui.ctx.sessionPersistence, open = persistence.open, header = {id,createdAt:33};
  const events = Array.from({length:4},(_,seq)=>event(seq,'turn/start',{turn:seq}));
  const history = identity(id,33,null,0), cursor = () => logs.store.cursor('history-v2:'+history);
  let missing = true;
  const reads = [];
  persistence.stat = async () => ({header,revision:'stable',eventCount:4});
  persistence.open = async (...args) => {
    const handle = await open(...args);
    return {...handle,header,async read(offset) {
      reads.push(offset);
      if (missing && offset === 1) return {events:[events[2]]};
      return {events:events.slice(offset,offset+1)};
    }};
  };
  await logs.refresh();
  assert.equal(cursor(),1);
  await logs.refresh();
  assert.equal(cursor(),1);
  assert.equal(logs.completed.has(id),false);
  missing = false;
  const second = events[1];
  events[1] = {seq:1,time:second.time,data:second.data};
  await logs.refresh();
  assert.equal(cursor(),1);
  assert.equal(logs.store.eventReceipt(history,1),undefined);
  assert.equal(logs.completed.has(id),false);
  events[1] = second;
  for (const n of [2,3,4]) {
    await logs.refresh();
    assert.equal(cursor(),n);
    assert.equal(logs.completed.has(id),n===4);
  }
  assert.deepEqual(reads,[0,0,1,0,1,0,1,1,2,2,3]);
  assert.equal((await logs.list({})).total,4);
  await logs.refresh();
  assert.equal(reads.length,11);
  logs.store.db.prepare('DELETE FROM session_receipts WHERE history=? AND seq=1').run(history);
  await logs.refresh();
  assert.equal(logs.completed.has(id),false);
  assert.equal(logs.coverage().sources.find(row=>row.id==='sessions').status,'partial');
});

test('history coverage requires the matching archived middle entry alongside each receipt, including masked events', async t => {
  const ui=await fixture(t), {logs}=ui, id='known-session';
  clearTimeout(logs.timer);
  const persistence=ui.ctx.sessionPersistence, open=persistence.open, header={id,createdAt:71,isSeeded:true};
  const events=[event(0,'turn/start',{turn:0}),event(1,'turn/start',{turn:1}),
    {...event(2,'user/message',{source:{kind:'jarvis-credential-history'}}),surfaceOp:{op:'replace'}},
    event(3,'turn/end',{turn:1})];
  ui.history.set(id,events);
  persistence.stat=async()=>({header,revision:'stable',eventCount:events.length});
  persistence.open=async(...args)=>({...await open(...args),header,inheritedEventCount:1});
  const db=logs.store.db, history=identity(id,71,null,1);
  const status=()=>logs.coverage().sources.find(row=>row.id==='sessions').status;
  await logs.refresh();
  assert.equal(logs.completed.get(id).next,4);
  assert.equal(status(),'ready');
  assert.equal(logs.store.eventReceipt(history,0),undefined);
  const middle=db.prepare("SELECT * FROM entries WHERE event='credential/history-mask'").get();
  assert.equal(JSON.parse(middle.refs).sessionSeq,2);
  const checkMissing=async()=>{
    assert.ok(logs.store.eventReceipt(history,2));
    await logs.refresh();
    assert.equal(logs.completed.has(id),false);
    assert.equal(status(),'partial');
  };
  db.prepare("UPDATE entries SET organization_id='other' WHERE id=?").run(middle.id);
  await checkMissing();
  db.prepare('UPDATE entries SET organization_id=?,refs=json_set(refs,\'$.sessionId\',\'wrong\') WHERE id=?').run(middle.organization_id,middle.id);
  await checkMissing();
  db.prepare('UPDATE entries SET refs=? WHERE id=?').run(middle.refs,middle.id);
  await logs.refresh();
  assert.equal(status(),'ready');
  db.prepare('DELETE FROM entries WHERE id=?').run(middle.id);
  await checkMissing();
  logs.store.setCursor('history-v2:'+history,2);
  await logs.refresh();
  assert.equal(logs.completed.get(id).next,4);
  assert.equal(status(),'ready');
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries WHERE event='credential/history-mask'").get().n,1);
});

test('racing revisions, unavailable probes and truncation still use the contiguous history checks', async t => {
  const ui = await fixture(t), { logs } = ui, id = 'known-session';
  const persistence = ui.ctx.sessionPersistence, open = persistence.open, header = { id, createdAt: 20 };
  let revision = 'one', race = true;
  persistence.stat = async () => ({ header, revision, eventCount: ui.history.get(id).length });
  persistence.open = async (...args) => {
    const handle = await open(...args);
    return { ...handle, header, async read(...slice) {
      const result = await handle.read(...slice);
      if (race) {
        race = false;
        ui.history.get(id).push(event(1, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
        revision = 'two';
      }
      return result;
    } };
  };
  ui.history.set(id, [event(0, 'turn/start', { turn: 1 })]);
  ui.opened.length = 0;
  await logs.refresh();
  await logs.refresh();
  assert.equal((await logs.list({})).total, 2, 'the read did not certify a newer revision');
  await logs.refresh();
  assert.equal(ui.opened.length, 2);
  revision = null;
  await logs.refresh();
  assert.equal(ui.opened.length, 3);
  persistence.stat = async () => { throw new Error('metadata unavailable'); };
  await logs.refresh();
  assert.equal(ui.opened.length, 4);
  persistence.stat = async () => ({ header, revision: 'three', eventCount: ui.history.get(id).length });
  await logs.refresh();
  ui.history.get(id).pop();
  persistence.stat = async () => ({ header, revision: 'truncated', eventCount: ui.history.get(id).length });
  await logs.refresh();
  assert.equal(ui.opened.length, 6);
  assert.match(logs.store.gaps().recent[0].reason, /历史倒退/);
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

test('unchanged daily and Core pages avoid decoding rows, including after local and external in-place edits', async t => {
  const turn = { id: 'user-turn', requestId: 'req', dshSessionId: 'known-session', conversationId: 'first', generation: 1 };
  const ui = await fixture(t, { rows: [turn], core: true }), { logs, db } = ui;
  db.prepare('INSERT INTO ticket VALUES (?,?)').run('owner', JSON.stringify({ id: 'owner', title: 'initial' }));
  const requests = [], tickets = [];
  const request = logs.links.userRequest.bind(logs.links), visit = logs.sources.coreRow.bind(logs.sources);
  logs.links.userRequest = (org, entry) => { requests.push(entry.conversationId); return request(org, entry); };
  logs.sources.coreRow = (table, row, ...args) => {
    if (table === 'ticket') tickets.push(JSON.parse(row.value).title);
    return visit(table, row, ...args);
  };
  await logs.refresh();
  await logs.refresh();
  const update = (connection, label) => {
    connection.prepare('UPDATE turns SET value=? WHERE id=?').run(JSON.stringify({ ...turn, conversationId: label }), turn.id);
    connection.prepare('UPDATE ticket SET value=? WHERE id=?').run(JSON.stringify({ id: 'owner', title: label }), 'owner');
  };
  update(db, 'local');
  await logs.refresh();
  await logs.refresh();
  const other = new DatabaseSync(join(ui.directory, 'business.sqlite'));
  try { update(other, 'external'); } finally { other.close(); }
  await logs.refresh();
  await logs.refresh();
  assert.deepEqual(requests, ['first', 'local', 'external']);
  assert.deepEqual(tickets, ['initial', 'local', 'external']);
  const rows = await ui.list({ trace: 'ticket:root:owner' });
  assert.deepEqual(rows.map(row => row.summary), ['external', 'local', 'initial']);
});

test('upgrading 6221 legacy snapshots without snapshot_entries preserves IDs and repairs deleted receipts and entries', t => {
  const dir = mkdtempSync(join(tmpdir(),'operation-logs-upgrade-')), file = join(dir,'legacy.sqlite');
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const n = 6221, at = '2026-12-24T08:00:00.000Z';
  const key = i => 'snapshot:core:root:ticket:core:main:t-' + i;
  const record = i => ({
    at,organizationId:'root',organizationName:'Root',role:'worker',level:'info',event:'core/ticket/snapshot',
    title:'任务状态快照',summary:'ticket '+i,traceId:'ticket:root:t-'+i,refs:{ticketId:'t-'+i},historical:true,
    detail:{provenance:'snapshot',observedAt:at,sourceAt:at,record:{id:'t-'+i,title:'ticket '+i}},
  });
  const old = new DatabaseSync(file);
  try {
    old.exec(`CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT UNIQUE NOT NULL,
      at TEXT NOT NULL, organization_id TEXT NOT NULL, organization_name TEXT NOT NULL, role TEXT NOT NULL,
      level TEXT NOT NULL, event TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, trace_id TEXT NOT NULL,
      refs TEXT NOT NULL, historical INTEGER NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE snapshots (key TEXT PRIMARY KEY, hash TEXT NOT NULL); BEGIN`);
    const add = old.prepare('INSERT INTO entries VALUES (NULL,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const snap = old.prepare('INSERT INTO snapshots VALUES (?,?)');
    for (let i=0; i<n; i++) {
      const r = record(i);
      add.run(hash('old:'+i),r.at,r.organizationId,r.organizationName,r.role,r.level,r.event,r.title,r.summary,
        r.traceId,JSON.stringify(r.refs),1,JSON.stringify(r.detail));
      snap.run(key(i),hash(JSON.stringify(r.detail.record)));
    }
    old.exec('COMMIT');
    assert.equal(old.prepare("SELECT 1 FROM sqlite_schema WHERE name='snapshot_entries'").get(),undefined);
  } finally { old.close(); }

  let store = new LogStore(file);
  const counts = () => Object.values(store.db.prepare(`SELECT (SELECT COUNT(*) FROM entries) AS archived,
    (SELECT COUNT(*) FROM snapshots) AS receipts, (SELECT COUNT(*) FROM snapshot_entries) AS linked,
    (SELECT COUNT(*) FROM legacy_snapshot_hashes) AS unresolved`).get());
  const rescan = () => {
    let added = 0;
    store.db.exec('BEGIN');
    try {
      for (let i=0; i<n; i++) if (store.snapshot(key(i),record(i)).inserted) added++;
      store.db.exec('COMMIT');
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
    return added;
  };
  try {
    assert.deepEqual(counts(),[n,n,n,0]);
    const ids = () => store.db.prepare('SELECT id FROM entries ORDER BY id').all().map(r => r.id);
    const before = ids();
    assert.equal(rescan(),0);
    store.db.exec('DELETE FROM snapshots');
    assert.deepEqual(counts(),[n,0,n,0]);
    assert.equal(rescan(),0);
    assert.deepEqual(ids(),before);
    assert.deepEqual(counts(),[n,n,n,0]);
    const i = 3110;
    store.db.prepare('DELETE FROM entries WHERE id=?').run(i+1);
    assert.equal(store.snapshotHash(key(i)),undefined);
    assert.deepEqual(counts(),[n-1,n-1,n-1,0]);
    assert.equal(store.snapshot(key(i),record(i)).inserted,true);
    assert.equal(store.snapshot(key(i),record(i)).inserted,false);
    assert.equal(store.db.prepare('SELECT entry_id FROM snapshot_entries WHERE key=?').get(key(i)).entry_id,n+1);
    assert.deepEqual(counts(),[n,n,n,0]);
  } finally { store.close(); }
  store = new LogStore(file);
  try {
    assert.deepEqual(counts(),[n,n,n,0]);
    assert.equal(rescan(),0);
  } finally { store.close(); }
});

test('ambiguous legacy digests survive receipt cleanup without guessed entry IDs until a real transition', t => {
  const dir = mkdtempSync(join(tmpdir(),'operation-logs-ambiguous-')), file = join(dir,'legacy.sqlite');
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const key = id => 'snapshot:core:root:ticket:core:main:'+id;
  const record = {at:'2026-12-24T08:00:00.000Z',organizationId:'root',organizationName:'Root',role:'worker',
    level:'info',event:'core/ticket/snapshot',title:'状态快照',summary:'identical',traceId:'work:root:shared',
    refs:{},historical:true,detail:{record:{state:'identical'}}};
  let store = new LogStore(file);
  try {
    for (const id of ['a','b']) {
      store.append(record,'old:'+id);
      store.db.prepare('INSERT INTO snapshots VALUES (?,?)').run(key(id),hash(JSON.stringify(record.detail.record)));
    }
  } finally { store.close(); }
  store = new LogStore(file);
  try {
    const counts = () => Object.values(store.db.prepare(`SELECT (SELECT COUNT(*) FROM entries) AS archived,
      (SELECT COUNT(*) FROM snapshot_entries) AS linked, (SELECT COUNT(*) FROM legacy_snapshot_hashes) AS unresolved`).get());
    assert.deepEqual(counts(),[2,0,2]);
    store.db.exec('DELETE FROM snapshots');
    for (const id of ['a','b']) assert.equal(store.snapshot(key(id),record).inserted,false);
    assert.deepEqual(counts(),[2,0,2]);
    assert.equal(store.snapshot(key('a'),{...record,detail:{record:{state:'changed'}}}).inserted,true);
    assert.deepEqual(counts(),[3,1,1]);
    assert.equal(store.snapshot(key('a'),record).inserted,true);
    assert.equal(store.snapshot(key('a'),record).inserted,false);
    store.db.exec('DELETE FROM entries');
    assert.deepEqual(counts(),[0,0,0]);
    assert.equal(store.snapshot(key('b'),record).inserted,true);
    assert.deepEqual(counts(),[1,1,0]);
  } finally { store.close(); }
});

test('legacy snapshots reject conflicting trace keys and recheck unresolved receipts after scoped partial deletion', t => {
  const dir=mkdtempSync(join(tmpdir(),'operation-logs-legacy-scope-')), file=join(dir,'log.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=(org,id)=>'snapshot:core:'+org+':ticket:core:main:'+id;
  const record=(org,traceId,state)=>({at:'2026-12-24T08:00:00.000Z',organizationId:org,organizationName:org,
    role:'worker',level:'info',event:'core/ticket/snapshot',title:'状态快照',summary:state,traceId,refs:{},
    historical:true,detail:{record:{state}}});
  let store=new LogStore(file);
  try {
    for(const [org,id,trace,state] of [
      ['root','t1','snapshot:root:core:ticket:core:main:other','singleton'],
      ['root','t2','ticket:root:other','another'],
      ['root','x','work:root:shared','ambiguous'],['root','y','work:root:shared','ambiguous'],
      ['ops','x','work:root:shared','ambiguous'],['ops','y','work:root:shared','ambiguous'],
    ]){
      const r=record(org,trace,state);
      store.append(r,'legacy:'+org+':'+id);
      store.db.prepare('INSERT INTO snapshots VALUES (?,?)').run(key(org,id),hash(JSON.stringify(r.detail.record)));
    }
  } finally { store.close(); }
  store=new LogStore(file);
  try {
    assert.deepEqual(store.db.prepare('SELECT key FROM snapshot_entries').all(),[]);
    const current=record('root','work:root:shared','ambiguous');
    assert.equal(store.snapshot(key('root','x'),current).inserted,false);
    const other=new DatabaseSync(file);
    try { other.prepare('DELETE FROM entries WHERE source_key=?').run(hash('legacy:root:x')); } finally { other.close(); }
    assert.equal(store.snapshotHash(key('root','x')),undefined);
    assert.equal(store.snapshot(key('root','x'),current).inserted,true);
    assert.equal(store.snapshot(key('root','x'),current).inserted,false);
    assert.equal(store.snapshot(key('ops','x'),record('ops','work:root:shared','ambiguous')).inserted,false);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM entries').get().n,6);
  } finally { store.close(); }
});

test('clearing snapshot receipts or archived rows locally and externally invalidates stable source pages', async t => {
  const ui = await fixture(t,{core:true}), { logs, db } = ui;
  clearTimeout(logs.timer);
  db.exec(`INSERT INTO ticket VALUES ('ticket','{"id":"ticket","title":"retained ticket"}');
    INSERT INTO kv VALUES ('process-runtime:request:pending','{"summary":"retained request"}')`);
  await logs.refresh();
  const archive = logs.store.db, external = new DatabaseSync(logs.dataFile);
  ui.cleanup.push(() => external.close());
  const state = () => [
    archive.prepare('SELECT COUNT(*) AS n FROM entries').get().n,
    archive.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n,
  ];
  const original = archive.prepare('SELECT id FROM entries ORDER BY id').all();
  assert.deepEqual(state(), [2,2]);
  for (const writer of [archive,external]) {
    const before = archive.prepare('SELECT id FROM entries ORDER BY id').all();
    writer.exec('DELETE FROM snapshots');
    assert.deepEqual(state(), [2,0]);
    await logs.refresh();
    assert.deepEqual(state(), [2,2]);
    assert.deepEqual(archive.prepare('SELECT id FROM entries ORDER BY id').all(),before);
    writer.exec("DELETE FROM entries WHERE event='core/ticket/snapshot'");
    await logs.refresh();
    assert.deepEqual(state(), [2,2]);
    assert.equal((await ui.list({ q:'retained ticket' })).length,1);
    writer.exec('DELETE FROM entries; DELETE FROM snapshots');
    assert.deepEqual(state(), [0,0]);
    await logs.refresh();
    await logs.refresh();
    assert.deepEqual(state(), [2,2]);
    assert.equal((await ui.list({ q:'retained request' })).length,1);
  }
  assert.notDeepEqual(archive.prepare('SELECT id FROM entries ORDER BY id').all(),original);
  assert.equal(logs.storageFailure,'');
});

for (const failFirst of [false,true]) test(failFirst
  ? 'rolled-back Gateway pages restore in-memory correlations and retry the SQL relink'
  : 'a late Gateway ticket mapping reaches cached Core triggers without another Core write', async t => {
  const ui = await fixture(t,{ core:true }), { logs, db } = ui;
  clearTimeout(logs.timer);
  db.exec(`INSERT INTO ticket VALUES ('t','{"id":"t","origin":{"triggerId":"tr"}}');
    INSERT INTO trigger VALUES ('tr','{"id":"tr"}');
    INSERT INTO kv VALUES ('process-runtime:request:large','{"summary":"large"}')`);
  await logs.refresh();
  const coreWrites = () => db.prepare('SELECT total_changes() AS n').get().n, before = coreWrites();
  const traces = () => logs.store.db.prepare("SELECT trace_id FROM entries WHERE event IN ('core/ticket/snapshot','core/trigger/snapshot') ORDER BY id").all().map(row => row.trace_id);
  assert.deepEqual(traces(),['ticket:root:t','ticket:root:t']);
  const gateway = syntheticStore(join(ui.directory,'late.sqlite'));
  ui.cleanup.push(() => gateway.close());
  const insert = gateway.prepare('INSERT INTO commands VALUES (?,?,?,?,?,?)');
  insert.run('c', JSON.stringify({ id:'c',workRef:'JW-late',origin:{userMessageId:'m'} }), 'accepted',1,null,'{"ticketId":"t"}');
  if (failFirst) insert.run('fail',JSON.stringify({id:'fail',workRef:'JW-other',origin:{}}),'accepted',1,null,null);
  ui.services.jarvisGateway = {ledger:{db:gateway}};
  const visit = logs.sources.coreRow.bind(logs.sources), process = logs.sources.processRow.bind(logs.sources);
  let decoded = 0;
  logs.sources.coreRow = (...args) => { decoded++; return visit(...args); };
  logs.sources.processRow = (...args) => { decoded++; return process(...args); };
  if (failFirst) {
    const capture = logs.capture.bind(logs);
    logs.capture = (record,...args) => record.refs.commandId === 'fail' ? {failed:true} : capture(record,...args);
    await logs.refresh();
    assert.match(logs.coverage().sources.find(s=>s.id==='gateway').detail,/cursor retained/);
    assert.deepEqual(traces(),['ticket:root:t','ticket:root:t']);
    assert.equal(logs.links.find('root',{ticketId:'t'}).traceId,'ticket:root:t');
    assert.equal(logs.links.find('root',{commandId:'c'}).traceId,null);
    assert.equal(logs.links.worksByMessage.size,0);
    assert.equal((await ui.list({ trace:'work:root:JW-late' })).length,0);
    logs.capture = capture;
  }
  await logs.refresh();
  assert.deepEqual(traces(),['work:root:JW-late','work:root:JW-late']);
  assert.equal(logs.links.find('root',{triggerId:'tr'}).traceId,'work:root:JW-late');
  assert.equal(coreWrites(),before);
  assert.equal(decoded,0,'late correlation must not replay stable Core or KV rows');
});

test('outer archive rollbacks cannot publish page progress, row checks, session bindings or relinks', async t => {
  const ui=await fixture(t,{core:true}), {db,logs}=ui, archive=logs.store.db;
  clearTimeout(logs.timer);
  db.exec(`INSERT INTO ticket VALUES ('outer','{"id":"outer","origin":{"triggerId":"late"}}');
    INSERT INTO kv VALUES ('process-runtime:request:w','{"summary":"committed source"}')`);
  const scan=()=>logs.sources.coreDatabase(db,{organizationId:'root',organizationName:'集团中枢'},'core:main');
  const count=()=>archive.prepare('SELECT COUNT(*) AS n FROM entries').get().n;
  archive.exec('BEGIN');
  scan();
  assert.ok(archive.isTransaction);
  archive.exec('ROLLBACK');
  assert.equal(count(),0);
  assert.equal(logs.sessions.has('worker-outer'),false);
  assert.equal(logs.links.find('root',{triggerId:'late'}).traceId,null);
  assert.throws(()=>logs.links.atomicPage(()=>{ scan(); throw new Error('abort outer page'); }),/abort outer page/);
  assert.equal(count(),0);
  assert.equal(logs.sessions.has('worker-outer'),false);
  assert.equal(logs.links.find('root',{triggerId:'late'}).traceId,null);
  scan();
  assert.equal(count(),2);
  assert.ok(logs.sessions.has('worker-outer'));
  assert.equal(logs.links.find('root',{triggerId:'late'}).traceId,'ticket:root:outer');
  db.exec(`UPDATE kv SET value='{"summary":"changed"}'`);
  archive.exec('BEGIN');
  scan();
  archive.exec('ROLLBACK');
  assert.equal(count(),2);
  scan();scan();
  assert.equal(count(),3,'retry sees the changed source exactly once');
});

test('uncommitted daily, Gateway, Core and KV rows never become log entries or session bindings', async t => {
  const ui = await fixture(t,{core:true}), {logs,db} = ui;
  clearTimeout(logs.timer);
  ui.services.jarvisGateway = {ledger:{db}};
  const stage = () => db.exec(`BEGIN;
    INSERT INTO turns VALUES ('user','{"id":"user","dshSessionId":"uncommitted","requestId":"r"}');
    INSERT INTO session_switches VALUES ('s','{"target":{"dshSessionId":"uncommitted"}}');
    INSERT INTO commands VALUES ('c','{"id":"c","workRef":"JW-new","origin":{}}','ok',1,NULL,'{"ticketId":"t"}');
    INSERT INTO ticket VALUES ('t','{"id":"t"}');
    INSERT INTO kv VALUES ('process-runtime:request:r','{"requestId":"r"}')`);
  for (const decision of ['ROLLBACK','COMMIT']) {
    stage();
    assert.equal(db.isTransaction,true);
    await logs.refresh();
    assert.equal((await logs.list({})).total,0);
    assert.equal(logs.sessions.has('worker-t'),false);
    assert.equal(logs.sessions.has('uncommitted'),false);
    assert.equal(logs.store.db.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n,0);
    assert.equal(db.isTransaction,true);
    db.exec(decision);
    await logs.refresh();
    assert.equal((await logs.list({})).total,decision==='COMMIT' ? 4 : 0);
  }
  assert.ok(logs.sessions.has('worker-t'));
  assert.ok(logs.sessions.has('uncommitted'));
  assert.equal(logs.storageFailure,'');
});

test('managed scans do not repeat shorter tables or cache a partial, changed or failed pass', async t => {
  const ui = await fixture(t), { logs } = ui, root = join(ui.directory, 'managed');
  const state = join(root, 'instances', 'ops', 'state');
  mkdirSync(state, { recursive: true });
  const db = syntheticStore(join(state, 'jarvis-gateway.sqlite'));
  ui.cleanup.push(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; BEGIN');
  db.prepare('INSERT INTO commands VALUES (?,?,?,?,?,?)').run('cmd', JSON.stringify({
    id: 'cmd', workRef: 'JW-many', triggerId: 'trigger', origin: { conversationId: 'c' },
  }), 'recorded', 1, null, null);
  const insert = db.prepare('INSERT INTO events VALUES (?,?)');
  for (let row = 0; row < 201; row++) insert.run('event-' + row, JSON.stringify({ id: row, workRef: 'JW-many', summary: 'item-' + row }));
  db.exec('COMMIT');
  logs.system = { rootDir: root, manager: { instances: new Map([['ops', { config: { organizationName: 'Ops', workspace: root } }]]) } };
  const capture = logs.capture.bind(logs);
  let commands = 0, events = 0, fail = false;
  logs.capture = (record, ...args) => {
    if (record.event === 'gateway/command/snapshot') {
      commands++;
      if (fail) return { failed: true };
    }
    if (record.event === 'gateway/events/snapshot') events++;
    return capture(record, ...args);
  };
  await logs.refresh();
  assert.deepEqual([commands, events], [1, 200]);
  await logs.refresh();
  await logs.refresh();
  assert.deepEqual([commands, events], [1, 201]);
  const change = text => db.prepare("UPDATE events SET value=? WHERE id='event-0'").run(JSON.stringify({ id: 0, workRef: 'JW-many', summary: text }));
  change('first mutation');
  await logs.refresh();
  assert.equal(logs.store.cursor('gateway:ops:events'), 200);
  change('changed during pagination');
  await logs.refresh();
  await logs.refresh();
  assert.equal((await ui.list({ q: 'changed during pagination' })).length, 1);
  await logs.refresh();
  const complete = [commands, events];
  await logs.refresh();
  assert.deepEqual([commands, events], complete);
  db.exec("UPDATE commands SET transport='rejected' WHERE id='cmd'");
  fail = true;
  await logs.refresh();
  assert.match(logs.coverage().sources.find(row => row.id === 'gateway').detail, /读取失败/);
  fail = false;
  await logs.refresh();
  assert.equal((await ui.list({ q: 'rejected' })).length, 1, 'zero offsets after failure never certify untouched rows');
});

async function pagedCore(t) {
  const ui = await fixture(t), { logs } = ui, root = join(ui.directory, 'managed');
  clearTimeout(logs.timer);
  const state = join(root, 'instances', 'ops', 'state');
  mkdirSync(state, { recursive: true });
  const writer = syntheticStore(join(state, 'orchestrator.sqlite'));
  ui.cleanup.push(() => writer.close());
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN');
  const insert = writer.prepare('INSERT INTO kv VALUES (?,?)');
  const payload = (summary, password = 'raw-canary') => JSON.stringify({
    summary, nested: { password, material: '资料'.repeat(32768) },
  });
  // Real 48300 page shape: 131 unrelated keys, then 200 selected rows through
  // rowid 331 and another 108. Keep a large record on both sides of the cut.
  for (let i = 0; i < 131; i++) insert.run('other:' + i, '0');
  for (let i = 0; i < 308; i++) insert.run('process-runtime:request:' + i,
    i === 0 || i === 307 ? payload('original-' + i) : JSON.stringify({ summary: 'item-' + i }));
  writer.exec(`INSERT INTO ticket VALUES ('t','{"id":"t","origin":{"triggerId":"tr"}}');
    INSERT INTO trigger VALUES ('tr','{"id":"tr"}');
    INSERT INTO effect VALUES ('send','e','{}',1,NULL,1,'start'); COMMIT`);
  logs.system = { rootDir: root, manager: { instances: new Map([['ops', { config: { organizationName: 'Ops', workspace: root } }]]) } };
  const cursor = () => logs.store.cursor('core:ops:kv');
  const update = (n, ...args) => writer.prepare('UPDATE kv SET value=? WHERE key=?').run(payload(...args),'process-runtime:request:' + n);
  const reads = { pages: 0, decoded: 0 };
  const core = logs.sources.coreDatabase.bind(logs.sources), processRow = logs.sources.processRow.bind(logs.sources);
  logs.sources.coreDatabase = (...args) => { reads.pages++; return core(...args); };
  logs.sources.processRow = (...args) => { reads.decoded++; return processRow(...args); };
  const snapshots = [], snapshot = logs.store.snapshot.bind(logs.store);
  logs.store.snapshot = (key, record) => {
    if (record.organizationId === 'ops') snapshots.push(record.summary);
    return snapshot(key, record);
  };
  const refresh = async (changeWal = true) => {
    snapshots.length = 0;
    if (changeWal) writer.exec("UPDATE kv SET value=CAST(value+1 AS TEXT) WHERE key='other:0'");
    await logs.refresh();
    return [...snapshots];
  };
  const count = () => logs.store.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE organization_id='ops'").get().n;
  return { logs, writer, cursor, update, refresh, count, payload, reads };
}

test('WAL churn skips unchanged large Core and KV snapshots, including across a page boundary', async t => {
  const { logs, writer, cursor, refresh, count, update, payload, reads } = await pagedCore(t);
  assert.equal((await refresh()).length, 203);
  assert.equal(cursor(), 331);
  update(0, 'revision-0');
  assert.equal((await refresh()).length, 108);
  assert.equal(cursor(), 0);
  assert.deepEqual(await refresh(), ['revision-0'], 'recheck the changed prefix after a different WAL revision');
  assert.equal(count(), 312);
  const before = { ...reads };
  for (let pass = 0; pass < 4; pass++) {
    assert.deepEqual(await refresh(), [], 'no recursive redaction or snapshot hashing on unrelated commits');
    assert.equal(cursor(), 0);
  }
  assert.deepEqual(reads, { pages: before.pages + 4, decoded: before.decoded }, 'all four commits were checked without re-parsing KV');
  assert.deepEqual(await refresh(false), []);
  assert.equal(reads.pages, before.pages + 4, 'stable signatures skip reopening the source');
  update(0, 'original-0');
  update(307, 'revision-307');
  assert.deepEqual(await refresh(), ['original-0', 'revision-307'], 'same-size edits and reversions keep both transitions');
  update(307, 'revision-307', 'new-canary');
  assert.deepEqual(await refresh(), ['revision-307'], 'a secret-only edit must still go through redaction');
  assert.equal(count(), 314, 'equal sanitized records remain deduplicated');
  assert.deepEqual(await refresh(), []);
  const key = 'snapshot:instance:ops:process-runtime/request:process-runtime:request:307';
  assert.equal(logs.store.snapshotHash(key), hash(JSON.stringify(redact(JSON.parse(payload('revision-307'))))));
  const details = logs.store.db.prepare("SELECT log_detail(detail) AS detail FROM entries WHERE organization_id='ops'").all();
  assert.doesNotMatch(JSON.stringify(details), /raw-canary|new-canary/);
  assert.match(JSON.stringify(details), /REDACTED/);
  writer.exec("UPDATE effect SET attempts=2,error='IPC timeout' WHERE key='e'");
  assert.equal((await refresh()).length, 1, 'a non-JSON effect column also invalidates its row');
  const effect = logs.store.db.prepare("SELECT detail FROM entries WHERE event='core/effect/snapshot' ORDER BY id DESC LIMIT 1").get();
  assert.equal(JSON.parse(effect.detail).record.error, 'IPC timeout');
  logs.links.command('ops', { id: 'command', workRef: 'JW-late', origin: {} }, { ticketId: 't' });
  assert.deepEqual(await refresh(), []);
  const trigger = logs.store.db.prepare("SELECT trace_id FROM entries WHERE event='core/trigger/snapshot'").get();
  assert.equal(trigger.trace_id, 'work:ops:JW-late', 'late evidence propagates through a cached ticket');
  assert.equal(logs.storageFailure, '');
});

test('managed file signatures cannot hide an externally deleted large snapshot on an unchanged WAL', async t => {
  const { logs, refresh, count, reads, cursor } = await pagedCore(t);
  await refresh(false);
  await refresh(false);
  await refresh(false);
  assert.equal(count(),311);
  const before = { ...reads };
  const other = new DatabaseSync(logs.dataFile);
  try {
    other.exec("DELETE FROM entries WHERE summary='original-307'");
    assert.equal(count(),310);
    assert.deepEqual(await refresh(false), ['original-307']);
    assert.equal(count(),311);
    assert.equal(cursor(),0);
    assert.deepEqual(await refresh(false), []);
    assert.deepEqual(reads,{ pages:before.pages+1, decoded:before.decoded+1 });
  } finally { other.close(); }
});

test('a restart at rowid 331 verifies the missing prefix once and retries rolled-back snapshots', async t => {
  const { logs, cursor, refresh, count, update, payload, reads } = await pagedCore(t);
  logs.store.setCursor('core:ops:kv', 331);
  assert.equal((await refresh(false)).length, 111);
  assert.equal(cursor(), 0);
  assert.equal((await refresh(false)).length, 200);
  assert.equal(cursor(), 0, 'the already verified suffix does not need another page');
  assert.deepEqual(await refresh(false), []);
  assert.deepEqual(await refresh(), []);
  assert.equal(reads.decoded, 308, 'no duplicate decoding of the previously scanned suffix');
  assert.equal(count(), 311);
  update(0, 'retry-first');
  update(307, 'retry-last');
  const capture = logs.capture.bind(logs);
  logs.capture = (record, ...args) => record.summary === 'retry-last' ? { failed: true } : capture(record, ...args);
  assert.deepEqual(await refresh(), ['retry-first']);
  assert.equal(count(), 311, 'a failure in the last row rolls back the first one too');
  assert.match(logs.coverage().sources.find(row => row.id === 'instances').detail, /cursor retained/);
  logs.capture = capture;
  assert.deepEqual(await refresh(false), ['retry-first', 'retry-last']);
  assert.equal(count(), 313);
  assert.deepEqual(await refresh(), []);
  logs.sources.processRow({ key: 'process-runtime:request:0', value: payload('other-source') },
    { organizationId: 'ops', organizationName: 'Ops' });
  assert.deepEqual(await refresh(), ['retry-first'], 'a changed archive hash invalidates the prior row receipt');
  assert.deepEqual(await refresh(), []);
  assert.equal(count(), 315);
  assert.equal(cursor(), 0);
});

test('polling reuses work evidence and the selected page across lifecycle writes, then sees new and relinked errors', async t => {
  const { logs } = await fixture(t), { store } = logs, trace = 'work:root:JW-poll', query = { trace, mode: 'key' };
  const append = (key, overrides = {}) => store.append({
    at: new Date().toISOString(), organizationId: 'root', organizationName: 'Root', role: 'worker',
    level: 'info', event: 'tool/result', title: '工具返回', summary: key, refs: {}, traceId: trace, ...overrides,
  }, key);
  const lifecycle = (key, changes) => append(key, { role: 'runtime', traceId: 'lifecycle:ops:1:2',
    organizationId: 'ops', organizationName: 'Ops', event: 'instance/management-open', ...changes });
  append('work');
  append('shared', { traceId: 'turn:root:1', refs: { userMessageId: 'u' } });
  append('pending', { traceId: 'turn:root:2', refs: { requestId: 'r' } });
  const prepared = [], prepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => { prepared.push(sql); return prepare(sql); };
  const view = () => logs.list(query);
  const cold = await view(), evidence = store.traceEvidence(), summary = store.traceSummaryRows();
  assert.equal(cold.total, 1);
  cold.items[0].refs.mutation = true;
  cold.pipeline[0].errorCount = 100;
  const warm = await view();
  assert.equal(warm.items[0].refs.mutation, undefined);
  assert.equal(warm.pipeline[0].errorCount, 0);
  lifecycle('open');
  const updated = await view();
  assert.equal(updated.total, 1);
  assert.deepEqual(updated.organizations.map(row => row.id), ['ops', 'root']);
  assert.equal(store.traceEvidence(), evidence);
  assert.equal(store.traceSummaryRows(), summary);
  for (const pattern of [/SELECT trace_id,COUNT\(\*\) AS raw_count/, /json_each\(entries.refs,'\$\.relatedWorkRefs'/,
    /AS latest_key/, /AS call_args FROM entries/, /SELECT COUNT\(\*\) AS raw,/]) {
    assert.equal(prepared.filter(sql => pattern.test(sql)).length, 1, pattern.source);
  }
  // Explain the production statements captured above, so the checks also
  // catch a predicate drifting away from its partial index.
  for (const [prefix, params, index] of [
    ['SELECT id,at,organization_id,event,refs,detail FROM entries', [], 'entries_errors'],
    ['SELECT id,event,at,level,organization_id,role,refs,detail FROM entries WHERE event IN', ['worker', 1, 'history', 1, 2], 'entries_turn_outcomes'],
    ['SELECT id,event,at,level,organization_id,role,refs,detail FROM entries INDEXED BY', ['worker', 1, 'history', 9], 'entries_tool_steps'],
    ['SELECT level,refs,detail FROM entries WHERE organization_id=', ['root','ticket'], 'entries_org_ticket'],
    ['SELECT id,event,level,trace_id,refs,json_extract', ['router', 1, 'history', 2, 'root'], 'entries_turn_outcomes'],
    ['SELECT trace_id,COUNT(*) AS raw_count', ['[]', '[]'], 'entries_work_summary'],
  ]) {
    const sql = prepared.find(statement => statement.trimStart().replace(/\s+/g,' ').startsWith(prefix));
    assert.ok(sql, prefix);
    const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => row.detail).join(' | ');
    assert.ok(plan.includes(index), plan);
    assert.doesNotMatch(plan, /SCAN entries(?:$| \|)/);
  }
  const priorId = evidence.maxId;
  store.relatedWork('root', 'u', 'JW-poll');
  assert.equal((await view()).total, 2);
  store.attachRequest('root', 'r', { relatedWorkRefs: ['JW-poll'] });
  const linked = await view();
  assert.equal(linked.total, 3);
  assert.equal(linked.traces[0].rawCount, 1, 'shared turns are not billed as exclusive work');
  assert.equal(store.traceEvidence().maxId, priorId);
  assert.equal((await logs.list({ ...query, level: 'error' })).total, 0);
  lifecycle('close', { event: 'instance/management-close' });
  append('timeout', { level: 'error' });
  const failed = await logs.list({ ...query, level: 'error' });
  assert.deepEqual(failed.items.map(row => row.summary), ['timeout']);
  assert.equal(failed.pipeline[0].errorCount, 1);
  assert.equal(failed.traces[0].errorCount, 1);
  assert.notEqual(store.traceSummaryRows(), summary);
});

test('incremental unscoped counts, organization names, pagination and external edits match a fresh log reader', async t => {
  const { logs } = await fixture(t), store = logs.store;
  const append = (key, name, level = 'info') => store.append({
    at: new Date().toISOString(), organizationId: 'ops', organizationName: name, role: 'runtime',
    level, event: 'instance/management-close', title: '进程退出', summary: key, refs: {}, traceId: 'lifecycle:ops:1:2',
  }, key);
  const query = { mode: 'milestones', limit: '1' };
  append('initial', 'Ops', 'error');
  assert.equal((await logs.list(query)).total, 1);
  append('new', 'Z');
  const folded = await logs.list(query);
  assert.deepEqual([folded.total, folded.rawTotal, folded.foldedCount], [1, 2, 1]);
  assert.equal(folded.organizations[0].name, 'Z');
  append('changed', 'A', 'error');
  const first = await logs.list(query);
  assert.deepEqual([first.total, first.rawTotal, first.foldedCount], [2, 3, 1]);
  assert.equal(first.organizations[0].name, 'Z');
  const before = String(first.nextCursor);
  assert.equal((await logs.list({ ...query, before })).items[0].summary, 'initial');
  append('another', 'AA', 'warn');
  const history = await logs.list({ ...query, before });
  assert.equal(history.items[0].summary, 'initial');
  assert.equal(history.total, 3);
  assert.equal(history.rawTotal, 4);
  const writer = new DatabaseSync(logs.dataFile);
  try { writer.exec("UPDATE entries SET level='info',organization_name='New' WHERE organization_id='ops'"); }
  finally { writer.close(); }
  const changed = await logs.list({ ...query, before });
  assert.equal(changed.total, 0);
  assert.equal(changed.rawTotal, 4);
  assert.equal(changed.organizations[0].name, 'New');
  const reader = new LogStore(logs.dataFile);
  try { assert.deepEqual(store.list(parseQuery(query)), reader.list(parseQuery(query))); }
  finally { reader.close(); }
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

test('managed byte comparisons detect a single interior byte with stable rowid and length, even in a secret', async t => {
  const { logs, writer, refresh, count } = await pagedCore(t);
  const key = 'process-delegation:out:byte';
  const value = (letter,secret) => JSON.stringify({
    summary:'byte', material:'a'.repeat(180001)+letter+'z'.repeat(180001), password:'hidden-byte-'+secret,
  });
  writer.prepare('INSERT INTO kv VALUES (?,?)').run(key,value('A','1'));
  await refresh(false);
  await refresh(false);
  const shape = () => writer.prepare('SELECT rowid,octet_length(value) AS n FROM kv WHERE key=?').get(key);
  const initial = shape(), before = count();
  for (const [letter,secret,added] of [['B','1',1],['B','2',1],['A','2',2]]) {
    writer.prepare('UPDATE kv SET value=? WHERE key=?').run(value(letter,secret),key);
    assert.deepEqual(shape(),initial);
    assert.deepEqual(await refresh(false),['byte']);
    assert.equal(count(),before+added);
    assert.deepEqual(await refresh(false),[]);
  }
  const rows = logs.store.db.prepare("SELECT log_detail(detail) AS detail FROM entries WHERE summary='byte' ORDER BY id").all();
  assert.deepEqual(rows.map(row => JSON.parse(row.detail).record.material[180001]), ['A','B','A']);
  assert.doesNotMatch(JSON.stringify(rows),/hidden-byte/);
  for (const suffix of ['', '-wal']) assert.equal(readFileSync(logs.dataFile+suffix).includes('hidden-byte-'),false);
  assert.deepEqual(logs.store.db.prepare('PRAGMA database_list').all().map(row=>row.name).filter(n=>n!=='temp'),['main']);
});

test('managed KV keeps both LIKE families, filters unrelated keys and batches live receipts across 512 rows', async t => {
  const { logs, writer, refresh, reads } = await pagedCore(t);
  const insert = writer.prepare('INSERT INTO kv VALUES (?,?)');
  writer.exec('BEGIN');
  for (let i=0;i<260;i++) insert.run('process-runtime:future:'+i,JSON.stringify({summary:'future-'+i}));
  for (const key of ['process-runtime:', 'Process-Delegation:unknown:1','process-delegation:unlisted',
    'process-runtime','process-delegationX:test','prefix:process-runtime:request','other:large'])
    insert.run(key,JSON.stringify({summary:key,material:'a'.repeat(131072)}));
  writer.exec('COMMIT');
  const eligible = writer.prepare("SELECT key FROM kv WHERE rowid>0 AND (key LIKE 'process-runtime:%' OR key LIKE 'process-delegation:%') ORDER BY rowid").all();
  const seen = [], visit = logs.sources.processRow.bind(logs.sources);
  logs.sources.processRow = (row,org) => { seen.push(row.key); return visit(row,org); };
  for (let i=0;i<3;i++) await refresh(false);
  assert.deepEqual(seen,eligible.map(row=>row.key));
  const batch = t.mock.method(logs.store,'snapshotHashes');
  const point = t.mock.method(logs.store,'snapshotHash');
  assert.deepEqual(await refresh(),[]);
  assert.equal(point.mock.callCount(),0);
  assert.ok(batch.mock.calls.some(call=>call.result.size===eligible.length));
  const scanned = { ...reads };
  batch.mock.resetCalls();
  await refresh(false);
  assert.deepEqual(reads,scanned);
  assert.equal(batch.mock.callCount(),0);
  writer.exec("UPDATE kv SET key='other:excluded' WHERE key='process-runtime:future:250'");
  assert.deepEqual(await refresh(false),[]);
  writer.exec(`UPDATE kv SET key='process-runtime:future:250',value='{"summary":"reentered"}' WHERE key='other:excluded'`);
  assert.deepEqual(await refresh(false),['reentered']);
});

test('legacy tool step index upgrades once without changing observations or sorting either production query', async t => {
  const dir = mkdtempSync(join(tmpdir(),'operation-logs-index-')), file = join(dir,'logs.sqlite');
  let store = new LogStore(file);
  t.after(()=>{ if(store.db.isOpen)store.close();rmSync(dir,{recursive:true,force:true}); });
  store.db.exec(`DROP INDEX entries_tool_steps;
    CREATE INDEX entries_tool_steps ON entries(json_extract(refs,'$.sessionId'),json_extract(refs,'$.nativeTurn'),
      json_extract(refs,'$.historyId'),IFNULL(json_extract(detail,'$.sessionEvent.data.step'),-1),
      json_extract(refs,'$.sessionSeq'),event,level,json_extract(refs,'$.toolName'),json_extract(refs,'$.callId'),
      json_extract(detail,'$.sessionEvent.sourceEventSeqs')) WHERE event IN ('tool/call','tool/result')`);
  store.append({event:'tool/call',organizationId:'ops',organizationName:'Ops',role:'worker',level:'info',
    at:'2026-12-23T00:00:00Z',traceId:'old',title:'prior',summary:'prior',historical:true,
    refs:{sessionId:'s',nativeTurn:1,historyId:'h',sessionSeq:3},detail:{sessionEvent:{data:{step:1}}}},'tool-legacy');
  const rows = () => store.db.prepare('SELECT * FROM entries').all();
  const original = rows();
  store.close();
  store = new LogStore(file);
  assert.deepEqual(rows(),original);
  const version = () => store.db.prepare('PRAGMA schema_version').get().schema_version, after = version();
  store.close();
  store = new LogStore(file);
  assert.equal(version(),after);
  const prepared = [], prepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => { if (/INDEXED BY entries_tool_steps/.test(sql)) prepared.push(sql); return prepare(sql); };
  store.traceEvidence();
  assert.equal(prepared.length,2);
  for (const sql of prepared) {
    const plan = prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>row.detail).join(' | ');
    assert.match(plan,/SEARCH entries USING (COVERING )?INDEX entries_tool_steps/);
    assert.doesNotMatch(plan,/TEMP B-TREE/);
  }
});

test('large WAL retries passive checkpoint after a pinned reader and limits retention on reuse', t => {
  const dir = mkdtempSync(join(tmpdir(),'operation-logs-wal-')), file = join(dir,'logs.sqlite');
  const store = new LogStore(file), reader = new DatabaseSync(file,{readOnly:true});
  t.after(()=>{reader.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const {db} = store;
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous,2);
  assert.equal(db.prepare('PRAGMA journal_size_limit').get().journal_size_limit,16*1024*1024);
  db.exec('CREATE TABLE wal_test (body BLOB)');
  reader.exec('BEGIN; SELECT * FROM wal_test');
  db.exec('INSERT INTO wal_test VALUES (zeroblob(18874368))');
  const pinned = store.checkpoint();
  assert.ok(pinned.log>pinned.checkpointed);
  assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM wal_test').get().n,0);
  reader.exec('COMMIT');
  db.exec('BEGIN');
  assert.equal(store.checkpoint(),undefined);
  db.exec('ROLLBACK');
  const complete = store.checkpoint();
  assert.equal(complete.log,complete.checkpointed);
  assert.equal(store.checkpoint(),undefined);
  store.setCursor('resume',1);
  assert.ok(statSync(file+'-wal').size<=16*1024*1024);
  assert.equal(reader.prepare('SELECT length(body) AS n FROM wal_test').get().n,18874368);
});

test('idle polling backs off only after quiet passes and list activity restores two-second discovery', async t => {
  const {logs,db} = await fixture(t,{core:true});
  const collect = t.mock.method(logs,'collect');
  await Promise.all([logs.refresh(),logs.refresh()]);
  assert.equal(collect.mock.callCount(),1);
  for (let i=0;i<3;i++) await logs.refresh();
  assert.equal(logs.pollDelay(),8000);
  db.exec(`INSERT INTO kv VALUES ('process-runtime:request:active','{"summary":"active"}')`);
  await logs.refresh();
  assert.equal(logs.pollDelay(),2000);
  for (let i=0;i<3;i++) await logs.refresh();
  logs.schedule();
  const previous = logs.timer;
  await logs.list(new URLSearchParams());
  assert.equal(logs.pollDelay(),2000);
  assert.notEqual(logs.timer,previous);
  assert.ok(logs.due<=Date.now()+2000);
});

test('a UTF-16 managed source keeps exact byte checks when SQLite cannot attach it to the UTF-8 reader', async t => {
  const ui = await fixture(t), {logs} = ui, root = join(ui.directory,'managed');
  clearTimeout(logs.timer);
  const state = join(root,'instances','old','state'), file = join(state,'orchestrator.sqlite');
  mkdirSync(state,{recursive:true});
  const seed = new DatabaseSync(file);
  seed.exec("PRAGMA encoding='UTF-16le'; CREATE TABLE legacy (id INTEGER PRIMARY KEY)");
  seed.close();
  const writer = syntheticStore(file);
  ui.cleanup.push(()=>writer.close());
  writer.exec(`PRAGMA journal_mode=WAL;
    INSERT INTO kv VALUES ('process-runtime:future:old','{"summary":"old-A"}'),('other:0','0')`);
  logs.system = {rootDir:root,manager:{instances:new Map([['old',{config:{workspace:root}}]])}};
  const read = t.mock.method(logs.sources,'processRow');
  await logs.refresh();
  writer.exec("UPDATE kv SET value='1' WHERE key='other:0'");
  await logs.refresh();
  writer.exec(`UPDATE kv SET value='{"summary":"old-B"}' WHERE key LIKE 'process-runtime:%'`);
  await logs.refresh();
  assert.equal(read.mock.callCount(),2);
  assert.deepEqual(logs.store.db.prepare("SELECT summary FROM entries WHERE organization_id='old' ORDER BY id").all()
    .map(row=>row.summary),['old-A','old-B']);
});

test('revision-only history requires exact EOF, backs off and wakes on every metadata change', async t => {
  const ui = await fixture(t), { logs, ctx, history } = ui, id = 'known-session';
  clearTimeout(logs.timer);
  const header = { id, createdAt: 11, parentSession: 'sample-parent', isSeeded: true };
  const stamp = { header, revision: 'initial', formatStatus: 'ok', sizeBytes: 400 };
  const events = [event(0,'turn/start'),event(1,'turn/start',{turn:1}),event(2,'step/start',{turn:1,step:1})];
  history.set(id,events);
  const offsets = [];
  let race = false;
  ctx.sessionPersistence.stat = async () => stamp;
  ctx.sessionPersistence.open = async () => ({ header, inheritedEventCount: 1, async read(offset) {
    offsets.push(offset);
    const page = events.slice(offset,offset+1);
    if (!page.length && race) { stamp.revision += '-race'; race = false; }
    return { events: page };
  } });
  await logs.refresh();
  assert.deepEqual(offsets,[1,2]);
  assert.equal(logs.backfillPending,true);
  await logs.refresh();
  assert.deepEqual(offsets,[1,2,1,2,3]);
  assert.equal(logs.backfillPending,false);
  assert.equal(logs.pollDelay(),2000);
  for (const delay of [4000,4000,8000,8000]) {
    await logs.refresh();
    assert.equal(logs.pollDelay(),delay);
  }
  assert.equal(offsets.length,5);
  for (const [update,reads] of [[()=>stamp.revision='next',[2,3,1]],[()=>stamp.sizeBytes++,[2,1,3]],[()=>header.label='changed',[2,1,3]]]) {
    update();
    const before = offsets.length;
    await logs.refresh();
    assert.deepEqual(offsets.slice(before),reads);
    assert.equal(logs.backfillPending,false);
  }
  events.push(event(3,'turn/end',{turn:1,reason:{kind:'completed'}}));
  stamp.sizeBytes++;
  race = true;
  await logs.refresh();
  assert.equal(logs.backfillPending,true);
  await logs.refresh();
  assert.equal(logs.completed.get(id).next,4);
  assert.equal(logs.store.eventReceipt(logs.completed.get(id).historyId,0),undefined);
  const prior = logs.completed.get(id).historyId;
  header.parentSession = 'other-parent';
  await logs.refresh();
  await logs.refresh();
  await logs.refresh();
  assert.notEqual(logs.completed.get(id).historyId,prior);
  events.pop();
  stamp.sizeBytes--;
  await logs.refresh();
  assert.equal(logs.backfillPending,true);
  assert.match(logs.store.gaps().recent[0].reason,/历史倒退/);
});

test('revision-only history refuses missing prefixes and receipts, then branches on a replacement at the cursor', async t => {
  const {logs,ctx,history} = await fixture(t), id='known-session';
  clearTimeout(logs.timer);
  const header={id,createdAt:5,isSeeded:true};
  const open=ctx.sessionPersistence.open;
  let revision='0';
  ctx.sessionPersistence.stat=async()=>({header,revision,sizeBytes:100});
  ctx.sessionPersistence.open=async(...args)=>({...await open(...args),header,inheritedEventCount:1});
  await logs.refresh();
  assert.equal(logs.backfillPending,true);
  const events=[event(0,'turn/start'),event(1,'turn/start'),event(2,'turn/end')];
  history.set(id,events);
  await logs.refresh();
  const {historyId}=logs.completed.get(id);
  logs.store.db.prepare('DELETE FROM session_receipts WHERE history=? AND seq=1').run(historyId);
  await logs.refresh();
  assert.equal(logs.backfillPending,true);
  logs.store.eventMatches(historyId,events[1],true);
  await logs.refresh();
  assert.equal(logs.backfillPending,false);
  const original=logs.store.eventReceipt(historyId,2);
  events[2]=event(2,'turn/start');
  revision='1';
  await logs.refresh();
  assert.equal(logs.backfillPending,false);
  assert.equal(logs.completed.get(id).next,3);
  assert.notEqual(logs.completed.get(id).lastHistory,historyId);
  assert.equal(logs.store.eventReceipt(historyId,2),original);
  assert.ok(logs.store.eventMatches(logs.completed.get(id).lastHistory,events[2]));
  assert.match(logs.store.gaps().recent[0].reason,/历史倒退/);
});

test('Zstd frames preserve sanitized system, stream, model usage and paired tool data alongside plain JSON', async t => {
  const {logs}=await fixture(t);
  clearTimeout(logs.timer);
  const binding={organizationId:'sample',organizationName:'Sample',role:'worker',sessionId:'storage',historyId:hash('storage'),refs:{}};
  const text=Array.from({length:96},(_,i)=>hash('sample-'+i)+' 第 '+i+' 条记录').join('\n');
  const stream=Array.from({length:96},(_,i)=>({type:'chunk',time:1700000000000+i,chunk:{type:'text',text:hash('chunk-'+i)}}));
  const events=[
    event(0,'system/message',{turn:1,content:[{type:'text',text:text+'-inside-system'}],password:'never-stored'}),
    event(1,'request/header',{turn:1,header:{config:{provider:'sample',model:'demo'},instruction:text}}),
    event(2,'assistant/message',{turn:1,step:1,stream,message:{content:[{type:'text',text:'done'}]},usage:{inputTokens:7,outputTokens:4,totalTokens:11}}),
    event(3,'tool/call',{turn:1,step:1,name:'bash',callId:'c',arguments:JSON.stringify({command:'echo example',description:text})}),
    {...event(4,'tool/result',{turn:1,step:1,message:{callId:'c',content:[{type:'text',text:text+'-inside-result'}]}}),sourceEventSeqs:[3]},
    event(5,'turn/end',{turn:1}),
  ];
  for (const e of events) assert.equal(logs.sessionEvent(binding,e,true).inserted,true);
  const rows=logs.store.db.prepare('SELECT id,detail,refs FROM entries ORDER BY id').all();
  let raw=0,stored=0;
  for (const [i,row] of rows.entries()) {
    const {detail}=await logs.detail(row.id);
    assert.deepEqual(detail.sessionEvent,redact(events[i]));
    assert.doesNotMatch(JSON.stringify(detail),/never-stored/);
    const bytes=Buffer.byteLength(JSON.stringify(detail));
    assert.equal(row.detail instanceof Uint8Array,bytes>1024);
    if (bytes>1024) { raw+=bytes; stored+=row.detail.byteLength; }
  }
  assert.equal(typeof rows.at(-1).detail,'string');
  t.diagnostic(`Zstd detail bytes ${raw} -> ${stored}, saved ${((1-stored/raw)*100).toFixed(2)}%`);
  assert.ok(stored<raw);
  // Recreate a pre-upgrade large TEXT entry and reopen a mixed archive.
  logs.store.db.prepare('UPDATE entries SET detail=log_detail(detail) WHERE id=?').run(rows[0].id);
  logs.store.close();
  logs.store=logs.sources.store=logs.links.store=new LogStore(logs.dataFile);
  assert.deepEqual((await logs.detail(rows[0].id)).detail.sessionEvent,redact(events[0]));
  for(const q of ['inside-system','inside-result']) assert.equal((await logs.list({q})).total,1);
  const paired=(await logs.list({q:'inside-result'})).items[0].pairedCall;
  assert.equal(paired.id,rows[3].id);
  const usage=readModelUsage(logs.dataFile).items[0];
  assert.equal(usage.provider,'sample');
  assert.deepEqual(usage.usage,JSON.parse(rows[2].refs).modelUsage.usage);
  assert.deepEqual((await logs.detail(rows[2].id)).detail.sessionEvent.data.stream,stream);
  assert.equal(logs.store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});

test('verified earlier skill and redacted bash pairs allow only the final guard, never a failed or edited tool',async t=>{
  const {logs}=await fixture(t);
  clearTimeout(logs.timer);
  for (const name of ['skill','bash']) for (const failed of [false,true]) {
    const id=name+Number(failed), trace='work:sample:'+id;
    const binding={organizationId:'sample',organizationName:'Sample',role:'worker',sessionId:id,historyId:hash(id),refs:{ticketId:id}};
    logs.links.remember('sample',binding.refs,trace);
    readyTicket(logs,binding,{title:'x'.repeat(1800)});
    const args=name==='skill'?' { "name": "sample" } ':'{ "command": "client --password hidden-value" }';
    const call=event(0,'tool/call',{turn:1,step:8,name,callId:'before',arguments:args});
    const result={...event(1,'tool/result',{turn:1,step:8,message:{callId:'before',isError:failed,
      content:[{type:'text',text:'output '.repeat(200)+'password=hidden-value'}]}}),sourceEventSeqs:[0]};
    call.time-=2; result.time-=2;
    const final=readyEvents();
    for(const e of final)e.seq+=2;
    final[1].sourceEventSeqs=[2];
    for(const e of [call,result,...final])logs.sessionEvent(binding,e,false);
    const errors=async()=> (await logs.list({trace,level:'error'})).items.map(row=>row.event);
    assert.deepEqual(await errors(),failed?['turn/end','tool/result']:[]);
    assert.equal((await logs.list({trace,level:'warn'})).total,failed?0:1);
    assert.equal((await logs.list({trace,q:'hidden-value'})).total,0);
    if (!failed) {
      logs.store.db.prepare("UPDATE entries SET detail=json_set(detail,'$.sessionEvent.data.arguments','{}') WHERE source_key=?")
        .run(hash('dsh:history:'+binding.historyId+':0'));
      assert.deepEqual(await errors(),['turn/end']);
    }
  }
});

test('cold stopped instances reconcile in-place edits periodically and wake on state or directory changes',async t=>{
  const {logs,directory,cleanup}=await fixture(t);
  clearTimeout(logs.timer);
  const state=join(directory,'instances','sample','state');
  mkdirSync(state,{recursive:true});
  const file=join(state,'lifecycle.jsonl'), item={phase:'stopped',config:{workspace:directory}};
  logs.system={rootDir:directory,manager:{instances:new Map([['sample',item]])}};
  const writer=syntheticStore(join(state,'orchestrator.sqlite'));
  cleanup.push(()=>writer.close());
  writer.exec("PRAGMA journal_mode=WAL; INSERT INTO ticket VALUES ('t','{\"id\":\"t\",\"title\":\"old\"}')");
  const scan=t.mock.method(logs.sources,'managedFile');
  await logs.refresh();
  const calls=scan.mock.callCount();
  assert.ok(calls>0);
  await logs.refresh();
  assert.equal(scan.mock.callCount(),calls);
  writer.exec(`UPDATE ticket SET value='{"id":"t","title":"new"}'`);
  for(let n=0;n<4;n++)await logs.refresh();
  assert.equal((await logs.list({q:'new',organization:'sample'})).total,1);
  scan.mock.resetCalls();
  writeFileSync(file,'');
  await logs.refresh();
  assert.ok(scan.mock.callCount()>0);
  scan.mock.resetCalls();
  item.phase='running';
  await logs.refresh();
  assert.ok(scan.mock.callCount()>0);
});

test('installed JSONL persistence backs off after verified EOF and rediscovers a real append', {skip:!available}, async t=>{
  const f=await nativeFixture(t,{role:'orchestrator',inherited:[],local:[],allowedTools:[]});
  await f.ensure();
  const sessionId=f.policy().sessionId, agent=f.ctx.agents.get(sessionId), persistence=f.ctx.sessionPersistence;
  const deliver=async requestId=>{
    await f.transport.sessions.deliver({sessionId,requestId,text:'sample',mode:'steer'});
    await agent.whenIdle();
    await persistence.flush();
  };
  await deliver('first');
  let opens=0;
  const logs=new OperationLogs({sessionPersistence:{
    stat:(...args)=>persistence.stat(...args),
    open:(...args)=>{ opens++; return persistence.open(...args); },
  }},{dataFile:':memory:'});
  await logs.start();
  clearTimeout(logs.timer);
  t.after(()=>logs.close());
  logs.sources.bind(sessionId,{organizationId:'sample',organizationName:'Sample'},'router');
  await logs.refresh();
  assert.equal(logs.backfillPending,false,JSON.stringify(logs.coverage()));
  const next=logs.completed.get(sessionId).next;
  assert.ok(next>0);
  for(let i=0;i<3;i++)await logs.refresh();
  assert.equal(logs.pollDelay(),8000);
  assert.equal(opens,1);
  await deliver('second');
  await logs.refresh();
  assert.equal(opens,2);
  assert.ok(logs.completed.get(sessionId).next>next);
  assert.equal(logs.store.gaps().count,0);
});

test('a legacy cursor already at EOF recovers redacted tool proof only from matching source events', async t=>{
  const {logs,ctx,history}=await fixture(t);
  clearTimeout(logs.timer);
  const id='sample-worker', header={id,createdAt:10}, historyId=identity(id,10,null,0);
  logs.sessions.clear();
  logs.sources.bind(id,{organizationId:'sample',organizationName:'Sample'},'worker',{ticketId:'sample'});
  readyTicket(logs,logs.sessions.get(id));
  const call=event(0,'tool/call',{turn:1,step:8,name:'bash',callId:'earlier',arguments:'{"command":"cmd --password masked-value"}'});
  const result={...event(1,'tool/result',{turn:1,step:8,message:{callId:'earlier',content:[]}}),sourceEventSeqs:[0]};
  call.time-=2; result.time-=2;
  const final=readyEvents();
  for(const e of final)e.seq+=2;
  final[1].sourceEventSeqs=[2];
  history.set(id,[call,result,...final]);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  persistence.stat=async()=>({header,revision:'stable'});
  const reads=[];
  persistence.open=async(...args)=>{
    const handle=await open(...args);
    return {...handle,header,read(offset,length){reads.push(offset);return handle.read(offset,length);}};
  };
  await logs.backfill();
  assert.equal(logs.store.cursor('history-v2:'+historyId),6);
  logs.store.db.exec('DROP TABLE tool_receipts');
  logs.store.close();
  logs.store=logs.sources.store=logs.links.store=new LogStore(logs.dataFile);
  logs.completed.clear();
  assert.equal((await logs.list({level:'error'})).total,1);
  reads.length=0;
  await logs.backfill();
  assert.deepEqual(reads,[5,6,0]);
  assert.equal(logs.backfillPending,false);
  assert.equal((await logs.list({level:'error'})).total,0);
  await logs.backfill();
  assert.deepEqual(reads,[5,6,0]);
});

test('a revision race publishes neither the page nor its cursor, including a non-final page', async t=>{
  for (const count of [2,205]) {
    const {logs,history,ctx}=await fixture(t), id='known-session', header={id,createdAt:count};
    clearTimeout(logs.timer);
    const historyId=identity(id,count,null,0), key='history-v2:'+historyId;
    let revision='old';
    const persistence=ctx.sessionPersistence, open=persistence.open;
    history.set(id,Array.from({length:count},(_,seq)=>event(seq,'turn/start',{turn:seq})));
    persistence.stat=async()=>({header,revision,sizeBytes:200});
    persistence.open=async(...args)=>{
      const handle=await open(...args);
      return {...handle,header,async read(offset,length){
        const page=await handle.read(offset,length);
        if (revision==='old' && (offset===count || count>200)) {
          revision='next';
          history.set(id,[event(0,'turn/start',{turn:91})]);
        }
        return page;
      }};
    };
    await logs.refresh();
    assert.equal(logs.backfillPending,true);
    assert.equal(logs.store.cursor(key),0);
    assert.equal(logs.store.eventReceipt(historyId,0),undefined);
    assert.equal((await logs.list({})).total,0);
    await logs.refresh();
    assert.equal(logs.store.cursor(key),1);
    assert.equal(logs.backfillPending,false);
    assert.equal((await logs.list({})).items[0].refs.nativeTurn,91);
    assert.equal(logs.store.gaps().count,0);
  }
});

test('a new revision with identical header, length and final event cannot hide a middle rewrite',async t=>{
  const {logs,history,ctx}=await fixture(t), id='known-session', header={id,createdAt:101};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  let revision='before';
  persistence.stat=async()=>({header,revision,sizeBytes:800});
  persistence.open=async(...args)=>({...await open(...args),header});
  const events=Array.from({length:5},(_,seq)=>event(seq,'turn/start',{turn:seq}));
  history.set(id,events);
  await logs.refresh();
  const {historyId}=logs.completed.get(id), original=logs.store.eventReceipt(historyId,2);
  const originalFirst=logs.store.eventReceipt(historyId,1);
  const edit=logs.store.db.prepare('UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=1');
  edit.run(hash('changed'),historyId);
  await logs.refresh();
  assert.equal(logs.backfillPending,true);
  edit.run(originalFirst,historyId);
  await logs.refresh();
  assert.equal(logs.backfillPending,false);
  const gaps=logs.store.gaps().count;
  events[2]=event(2,'turn/start',{turn:7});
  revision='after';
  await logs.refresh();
  const {lastHistory,next}=logs.completed.get(id);
  assert.equal(next,5);
  assert.equal(logs.backfillPending,false);
  assert.equal(logs.store.eventReceipt(historyId,2),original);
  assert.notEqual(lastHistory,historyId);
  assert.ok(logs.store.eventMatches(lastHistory,events[2]));
  assert.equal(logs.store.historySegments({historyId}).at(-1).first,2);
  assert.ok(gaps>0);
  assert.equal(logs.store.gaps().count,gaps+1);
  await logs.refresh();
  assert.equal(logs.completed.get(id).lastHistory,lastHistory);
  assert.equal((await logs.list({})).total,8);
});

test('stable truncation recovers at a shorter prefix, keeps prior events and accepts reused sequence numbers across restart',async t=>{
  for (const withCount of [false,true]) {
    const ui=await fixture(t), {logs,history,ctx}=ui, id='known-session', header={id,createdAt:201};
    clearTimeout(logs.timer);
    const persistence=ctx.sessionPersistence, open=persistence.open;
    const events=[event(0,'turn/start',{turn:1}),event(1,'step/start',{turn:1}),event(2,'turn/end',{turn:1})];
    let revision='initial';
    persistence.stat=async()=>({header,revision,...(withCount?{eventCount:events.length}:{})});
    persistence.open=async(...args)=>({...await open(...args),header});
    history.set(id,events);
    await logs.refresh();
    const {historyId,key}=logs.completed.get(id), prior=logs.store.eventReceipt(historyId,1);
    events.length=1;
    revision='shorter';
    await logs.refresh();
    assert.equal(logs.backfillPending,true);
    assert.ok(logs.store.cursor(key)<=1);
    assert.match(logs.store.gaps().recent[0].reason,/历史倒退/);
    await logs.refresh();
    assert.equal(logs.completed.get(id).next,1);
    events.push(event(1,'turn/start',{turn:2}),event(2,'turn/end',{turn:2}),event(3,'turn/start',{turn:3}));
    revision='regrown';
    await logs.refresh();
    assert.equal(logs.store.cursor(key),4);
    assert.equal(logs.backfillPending,false);
    assert.equal(logs.store.eventReceipt(historyId,1),prior);
    assert.equal((await logs.list({})).total,6);
    await logs.close();
    const restarted=new OperationLogs(ctx,{dataFile:logs.dataFile,runtime:ui.runtime});
    await restarted.start();
    ui.cleanup.push(()=>restarted.close());
    clearTimeout(restarted.timer);
    assert.equal(restarted.backfillPending,false);
    events.push(event(4,'turn/end',{turn:3}));
    revision='again';
    await restarted.refresh();
    assert.equal(restarted.completed.get(id).next,5);
    assert.equal((await restarted.list({})).total,7);
    assert.ok(restarted.store.gaps().count>0);
  }
});

test('corrupt and truncated Zstd rows stay isolated from search, closures, usage and intact details',async t=>{
  const {logs}=await fixture(t);
  clearTimeout(logs.timer);
  const binding={organizationId:'sample',organizationName:'Sample',role:'worker',sessionId:'damaged',
    historyId:hash('damaged'),refs:{ticketId:'sample'}};
  const fill='detail '.repeat(400);
  readyTicket(logs,binding,{title:fill});
  const final=readyEvents();
  final[1].data.message.extra=fill;
  for(const e of final)logs.sessionEvent(binding,e,true);
  const assistant=seq=>event(seq,'assistant/message',{turn:2,step:seq,usage:{inputTokens:4,outputTokens:2,totalTokens:6},
    message:{source:{kind:'model',model:'sample',provider:'sample'},content:[{type:'text',text:fill+'needle-'+seq}]}});
  for(const seq of [4,5,6])logs.sessionEvent(binding,assistant(seq),true);
  const db=logs.store.db;
  const rows=db.prepare('SELECT id,event,detail FROM entries ORDER BY id').all();
  const [ticket,,result,,guard,intact,cut,broken]=rows;
  assert.ok(logs.store.traceEvidence().closures.ids.has(guard.id));
  const change=db.prepare('UPDATE entries SET detail=? WHERE id=?');
  for (const row of [ticket,result,cut,broken]) assert.ok(row.detail instanceof Uint8Array);
  // The original raw checksummed frame must still decode, but losing even
  // one trailer byte must be detectable independently of decoder behavior.
  const wrapped=Buffer.from(cut.detail);
  assert.equal(wrapped.subarray(0,4).toString(),'OLZ1');
  const legacy=wrapped.subarray(20);
  for (const blob of [legacy,wrapped]) {
    change.run(blob,cut.id);
    assert.deepEqual((await logs.detail(cut.id)).detail.sessionEvent,assistant(5));
    for(let bytes=1;bytes<=4;bytes++) {
      change.run(blob.subarray(0,-bytes),cut.id);
      assert.equal((await logs.detail(cut.id)).detail.corrupt,true);
    }
  }
  for(const field of [4,8,12]) {
    const tampered=Buffer.from(wrapped);
    tampered[field]^=1;
    change.run(tampered,cut.id);
    assert.equal((await logs.detail(cut.id)).detail.corrupt,true);
  }
  change.run(cut.detail.subarray(0,-1),cut.id);
  const altered=Buffer.from(broken.detail);
  altered[altered.length-1]^=1;
  change.run(altered,broken.id);
  change.run(Buffer.from([1,2,3,4]),result.id);
  change.run(ticket.detail.subarray(0,9),ticket.id);
  assert.equal(logs.store.traceEvidence().closures.ids.has(guard.id),false);
  const list=await logs.list({});
  assert.equal(list.total,rows.length);
  assert.deepEqual(list.items.filter(row=>row.detailCorrupt).map(row=>row.id),[broken.id,cut.id,result.id,ticket.id]);
  for (const row of [ticket,result,cut,broken]) {
    const entry=await logs.detail(row.id);
    assert.equal(entry.detail.corrupt,true);
    assert.match(entry.detail.reason,/损坏/);
  }
  assert.equal((await logs.detail(guard.id)).level,'error');
  assert.deepEqual((await logs.detail(intact.id)).detail.sessionEvent,assistant(4));
  assert.deepEqual((await logs.list({q:'needle-4'})).items.map(row=>row.id),[intact.id]);
  assert.equal((await logs.list({q:'needle-5'})).total,0);
  const usage=readModelUsage(logs.dataFile).items;
  assert.equal(usage.length,3);
  assert.equal(usage[0].countable,true);
  for(const bad of usage.slice(1)) {
    assert.equal(bad.detailCorrupt,true);
    assert.ok(bad.gaps.includes('corrupt-detail'));
    assert.equal(bad.countable,false);
  }
  change.run(ticket.detail,ticket.id);
  assert.equal(logs.store.traceEvidence().closures.ids.has(guard.id),false);
  change.run(result.detail,result.id);
  assert.ok(logs.store.traceEvidence().closures.ids.has(guard.id));
});

test('failed prior reports, failed jobs and contradictory final result fields keep the end error visible',async t=>{
  const {logs}=await fixture(t);
  clearTimeout(logs.timer);
  for(const scenario of ['prior-report','prior-job','middle-job','ticket','assignment','status','envelope','blocked','nested-false','valid']) {
    const trace='work:sample:'+scenario;
    const binding={organizationId:'sample',organizationName:'Sample',role:'worker',sessionId:scenario,
      historyId:hash(scenario),refs:{ticketId:scenario}};
    logs.links.remember('sample',binding.refs,trace);
    readyTicket(logs,binding);
    const earlier=[], final=readyEvents(), receipt={reported:true,ticketId:scenario,assignmentId:'a-'+scenario};
    if (scenario==='prior-report') {
      earlier.push(event(0,'tool/call',{turn:1,step:8,callId:'previous',name:'orchestrator_report',arguments:'{"state":"failed"}'}),
        {...event(1,'tool/result',{turn:1,step:8,message:{callId:'previous',content:[{type:'text',text:'{"reported":true}'}]}}),sourceEventSeqs:[0]});
    }
    if (scenario==='prior-job') earlier.push(event(0,'job/settled',{turn:1,step:8,status:'failed'}));
    if (scenario==='middle-job') {
      for(const e of final.slice(1))e.seq++;
      final.splice(1,0,event(1,'job/settled',{turn:1,step:9,status:'failed'}));
    }
    if (scenario==='ticket') receipt.ticketId='other';
    if (scenario==='assignment') receipt.assignmentId='other';
    if (scenario==='status') receipt.status='failed';
    if (scenario==='blocked') receipt.state='blocked';
    if (scenario==='nested-false') receipt.result={reported:false};
    for(const e of earlier)e.time-=earlier.length;
    for(const e of final)e.seq+=earlier.length;
    const result=final.find(e=>e.type==='tool/result');
    if (scenario==='envelope') result.data.status='failed';
    result.data.message.content[0].text=JSON.stringify(receipt);
    result.sourceEventSeqs=[final[0].seq];
    for(const e of [...earlier,...final])logs.sessionEvent(binding,e,true);
    const guard=(await logs.list({trace,q:endedMessage})).items[0];
    assert.equal(guard.level,scenario==='valid'?'warn':'error',scenario);
    assert.equal((await logs.detail(guard.id)).level,guard.level);
  }
});

test('a truncate and regrowth between refreshes archives the first divergence and progresses past the old tail',async t=>{
  for(const withCount of [false,true]) {
    const {logs,history,ctx}=await fixture(t), id='known-session', header={id,createdAt:301};
    clearTimeout(logs.timer);
    const persistence=ctx.sessionPersistence, open=persistence.open;
    const events=Array.from({length:6},(_,seq)=>event(seq,'turn/start',{turn:seq}));
    history.set(id,events);
    persistence.stat=async()=>({header,revision:String(events.length),...(withCount?{eventCount:events.length}:{})});
    persistence.open=async(...args)=>({...await open(...args),header});
    await logs.refresh();
    const {key,historyId}=logs.completed.get(id);
    const old=events.slice();
    events.length=2;
    for(let seq=2;seq<9;seq++)events.push(event(seq,'turn/start',{turn:seq+20}));
    await logs.refresh();
    const {lastHistory}=logs.completed.get(id);
    assert.notEqual(lastHistory,historyId);
    assert.equal(logs.store.cursor(key),9);
    assert.equal(logs.backfillPending,false);
    assert.ok(logs.store.gaps().count>0);
    assert.deepEqual(logs.store.historySegments({historyId}).map(row=>({...row})),[{first:0,history:historyId},{first:2,history:lastHistory}]);
    for(const e of old)assert.ok(logs.store.eventMatches(historyId,e));
    for(const e of events.slice(2))assert.ok(logs.store.eventMatches(lastHistory,e));
    events.push(event(9,'turn/end',{turn:28}));
    await logs.refresh();
    assert.equal(logs.store.cursor(key),10);
    assert.equal(logs.completed.get(id).lastHistory,lastHistory);
    assert.equal((await logs.list({})).total,14);
  }
});

test('long histories ingest each append while bounded prefix checks advance independently',async t=>{
  const {logs,ctx}=await fixture(t), id='known-session', header={id,createdAt:302};
  clearTimeout(logs.timer);
  const events=Array.from({length:1621},(_,seq)=>event(seq,'step/start',{turn:1,step:seq}));
  const reads=[];
  let cap=201;
  ctx.sessionPersistence.stat=async()=>({header,revision:String(events.length),sizeBytes:events.length*100});
  ctx.sessionPersistence.open=async()=>({header,async read(offset,length){
    reads.push(offset);
    return {events:events.slice(offset,offset+Math.min(cap,length))};
  }});
  for(let i=0;i<9;i++)await logs.refresh();
  const {key,historyId,next}=logs.completed.get(id);
  assert.equal(next,1621);
  const append=async limit=>{
    cap=limit;
    const before=events.length;
    events.push(event(before,'step/end',{turn:1,step:before}));
    reads.length=0;
    await logs.refresh();
    assert.equal(reads[0],before-1);
    assert.equal(logs.store.cursor(key),before+1);
    assert.ok(logs.store.eventMatches(historyId,events.at(-1)));
    assert.equal(logs.completed.has(id),false);
    assert.equal(logs.backfillPending,true);
  };
  await append(201);
  assert.deepEqual(reads,[1620,0,200,400,600,800,1000,1200,1400,1622]);
  reads.length=0;
  await logs.refresh();
  assert.ok(reads.includes(1600));
  assert.ok(!reads.includes(0));
  assert.equal(logs.completed.get(id).next,1622);
  // A second revision partway through the scan must not starve the far end
  // or certify a prefix read under the previous revision.
  await append(201);
  await append(1);
  assert.ok(reads.includes(1600));
  assert.ok(!reads.includes(0));
  cap=201;
  reads.length=0;
  for(let i=0;i<3 && logs.backfillPending;i++)await logs.refresh();
  assert.ok(reads.includes(1608));
  assert.ok(reads.includes(0));
  assert.equal(logs.completed.get(id).next,1624);
  assert.equal(logs.backfillPending,false);
  reads.length=0;
  await logs.refresh();
  assert.deepEqual(reads,[]);
  assert.equal(logs.store.gaps().count,0);
});

test('a live model event without responseId counts once across a later backfill split and usage pages',async t=>{
  const {logs,ctx,history,emit}=await fixture(t), id='known-session', header={id,createdAt:303};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  const events=[event(0,'turn/start',{turn:1}),event(1,'step/start',{turn:1}),event(2,'turn/end',{turn:1})];
  history.set(id,events);
  persistence.stat=async()=>({header,revision:String(events.length)});
  persistence.open=async(...args)=>({...await open(...args),header});
  await logs.refresh();
  const {historyId}=logs.completed.get(id);
  events.length=1;
  events.push(event(1,'turn/start',{turn:2}),event(2,'step/start',{turn:2}),
    event(3,'assistant/message',{turn:2,step:1,usage:{inputTokens:4,outputTokens:2,totalTokens:6},
      message:{source:{kind:'model',provider:'sample',model:'sample'},content:[]}}));
  emit(id,events[3],{header});
  const live=readModelUsage(logs.dataFile).items[0];
  assert.equal(live.historyId,historyId);
  assert.equal(live.responseIdHash,null);
  assert.equal(live.countable,true);
  await logs.refresh();
  assert.equal(logs.completed.get(id).next,4);
  const {items}=readModelUsage(logs.dataFile);
  assert.equal(items.length,2);
  assert.equal(items.filter(row=>row.countable).length,1);
  assert.equal(items[0].id,live.id);
  assert.equal(items[0].countable,false);
  assert.equal(items[0].countableForWork,false);
  assert.ok(items[0].gaps.includes('superseded-live-event'));
  assert.ok(items[0].gaps.includes('event-reused'));
  assert.equal(items[0].duplicateOf,items[1].id);
  assert.equal(items[1].duplicateOf,null);
  assert.equal(items[1].countable,true);
  assert.equal(readModelUsage(logs.dataFile,{limit:1}).items[0].duplicateOf,items[1].id);
  assert.equal(readModelUsage(logs.dataFile,{after:live.id}).items[0].countable,true);
});

test('an empty read at the old tail cannot certify a shorter page after a middle rewrite',async t=>{
  const {logs,ctx}=await fixture(t), id='known-session', header={id,createdAt:304};
  clearTimeout(logs.timer);
  const events=Array.from({length:5},(_,seq)=>event(seq,'turn/start',{turn:seq}));
  let revision='original';
  ctx.sessionPersistence.stat=async()=>({header,revision});
  ctx.sessionPersistence.open=async()=>({header,async read(offset,length){
    return {events:events.slice(offset,offset+(revision==='original'?length:1))};
  }});
  await logs.refresh();
  const {key}=logs.completed.get(id);
  events[1]=event(1,'turn/start',{turn:9});
  revision='replaced';
  for(const next of [2,3,4,5]) {
    await logs.refresh();
    assert.equal(logs.store.cursor(key),next);
    assert.equal(logs.backfillPending,next!==5);
  }
  assert.equal(logs.completed.get(id).next,5);
  assert.ok(logs.store.gaps().count>0);
});

test('a middle rewrite and simultaneous append cannot pass verification on an unchanged tail anchor',async t=>{
  for(const withCount of [false,true]) {
    const {logs,ctx,history}=await fixture(t), id='known-session', header={id,createdAt:305};
    clearTimeout(logs.timer);
    const persistence=ctx.sessionPersistence, open=persistence.open;
    const events=Array.from({length:6},(_,seq)=>event(seq,'turn/start',{turn:seq}));
    history.set(id,events);
    persistence.stat=async()=>({header,revision:String(events.length),sizeBytes:events.length*100,
      ...(withCount?{eventCount:events.length}:{})});
    persistence.open=async(...args)=>({...await open(...args),header});
    await logs.refresh();
    const {key,historyId}=logs.completed.get(id), old=events[2];
    events[2]=event(2,'turn/start',{turn:20});
    events.push(event(6,'turn/end',{turn:5}));
    await logs.refresh();
    const {lastHistory,next}=logs.completed.get(id);
    assert.notEqual(lastHistory,historyId);
    assert.equal(logs.store.historySegments({historyId}).at(-1).first,2);
    assert.ok(logs.store.eventMatches(historyId,old));
    for(const e of events.slice(2))assert.ok(logs.store.eventMatches(lastHistory,e));
    assert.equal(next,7);
    assert.equal(logs.store.cursor(key),7);
    assert.ok(logs.store.gaps().count>0);
    assert.equal(logs.backfillPending,false);
  }
});

test('an uncountable live attempt with route-unreported cannot suppress a complete backfill across usage pages',async t=>{
  const {logs,ctx,history,emit}=await fixture(t), id='known-session', header={id,createdAt:306};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  const events=[event(0,'turn/start',{turn:1}),event(1,'step/start',{turn:1}),event(2,'turn/end',{turn:1})];
  history.set(id,events);
  persistence.stat=async()=>({header,revision:String(events.length)});
  persistence.open=async(...args)=>({...await open(...args),header});
  await logs.refresh();
  const usage={inputTokens:4,outputTokens:2,totalTokens:6};
  const attempt=event(3,'assistant/attempt',{turn:2,step:1,stream:[
    {type:'chunk',time:1700000000001,chunk:{type:'usage',usage}},
    {type:'chunk',time:1700000000002,chunk:{type:'finish',reason:{kind:'stop'}}}
  ]});
  events.splice(1,2,event(1,'turn/start',{turn:2}),event(2,'request/context',{provider:'sample',model:'sample'}),attempt);
  emit(id,attempt,{header});
  const file=logs.dataFile, live=readModelUsage(file).items[0];
  assert.deepEqual(live.gaps,['route-unreported']);
  assert.equal(live.countable,false);
  await logs.refresh();
  const complete=readModelUsage(file,{after:live.id}).items[0];
  assert.notEqual(complete.historyId,live.historyId);
  assert.equal(complete.provider,'sample');
  assert.equal(complete.model,'sample');
  assert.equal(complete.countable,true);
  assert.equal(complete.duplicateOf,null);
  assert.deepEqual(complete.gaps,[]);
  assert.equal(complete.usage.totalTokens,6);
  // A second split retires both earlier copies, including the complete
  // backfill before the page boundary.
  events[1]=event(1,'turn/start',{turn:2,label:'updated'});
  events.push(event(4,'turn/end',{turn:2}));
  await logs.refresh();
  const current=readModelUsage(file,{after:complete.id}).items[0];
  assert.equal(current.duplicateOf,null);
  assert.equal(current.countable,true);
  const {items}=readModelUsage(file);
  assert.deepEqual(items.slice(0,2).map(row=>row.duplicateOf),[current.id,current.id]);
  assert.deepEqual(items.filter(row=>row.countable).map(row=>row.id),[current.id]);
});

test('a distant middle rewrite preserves the newly observed tail before the replacement segment is contiguous',async t=>{
  const {logs,ctx,history}=await fixture(t), id='known-session', header={id,createdAt:307};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  const events=Array.from({length:405},(_,seq)=>event(seq,'step/start',{turn:1,step:seq}));
  history.set(id,events);
  persistence.stat=async()=>({header,revision:String(events.length)});
  persistence.open=async(...args)=>({...await open(...args),header});
  for(let i=0;i<3;i++)await logs.refresh();
  const {key,historyId}=logs.completed.get(id);
  events[5]=event(5,'step/start',{turn:2,step:5});
  events.push(event(405,'turn/end',{turn:2}));
  await logs.refresh();
  const branch=logs.store.historySegments({historyId}).at(-1);
  assert.equal(branch.first,5);
  assert.equal(logs.store.cursor(key),205);
  assert.ok(logs.store.eventMatches(branch.history,events[405]));
  assert.equal(logs.backfillPending,true);
  await logs.refresh();
  assert.equal(logs.store.cursor(key),405);
  assert.equal(logs.completed.has(id),false);
  await logs.refresh();
  assert.equal(logs.completed.get(id).next,406);
  assert.equal(logs.backfillPending,false);
  assert.equal((await logs.list({})).total,806);
});

test('a transient empty probe below a segmented history end cannot complete backfill, even across restart',async t=>{
  for (const restart of [false,true]) {
    const ui=await fixture(t), {ctx,runtime,cleanup}=ui, id='known-session', header={id,createdAt:308};
    let {logs}=ui;
    clearTimeout(logs.timer);
    const events=Array.from({length:605},(_,seq)=>event(seq,'step/start',{turn:1,step:seq}));
    let revision='original', miss=false;
    ctx.sessionPersistence.stat=async()=>({header,revision});
    ctx.sessionPersistence.open=async()=>({header,async read(offset,length){
      if(miss && offset===405) { miss=false; return {events:[]}; }
      return {events:events.slice(offset,offset+length)};
    }});
    for(let i=0;i<4;i++)await logs.refresh();
    const {key,historyId,next}=logs.completed.get(id);
    assert.equal(next,605);
    events[5]=event(5,'step/start',{turn:2,step:5});
    revision='rewritten';
    await logs.refresh();
    const branch=logs.store.historySegments({historyId}).at(-1);
    assert.equal(branch.first,5);
    assert.equal(logs.store.cursor(key),205);
    miss=true;
    if(restart) {
      await logs.close();
      logs=new OperationLogs(ctx,{dataFile:logs.dataFile,runtime});
      cleanup.push(()=>logs.close());
      await logs.start();
      clearTimeout(logs.timer);
    } else await logs.refresh();
    assert.equal(miss,false);
    assert.equal(logs.store.cursor(key),405);
    assert.equal(logs.completed.has(id),false);
    assert.equal(logs.backfillPending,true);
    await logs.refresh();
    assert.equal(logs.completed.get(id).next,605);
    assert.equal(logs.backfillPending,false);
    for(const e of events.slice(5))assert.ok(logs.store.eventMatches(branch.history,e));

    // A real shortening while the replacement is incomplete must still recover.
    events[5]=event(5,'step/start',{turn:3,step:5});
    revision='another-rewrite';
    await logs.refresh();
    assert.equal(logs.store.cursor(key),205);
    events.length=305;
    revision='shorter';
    await logs.refresh();
    assert.equal(logs.completed.get(id).next,305);
    assert.equal(logs.backfillPending,false);
    events.push(event(305,'turn/end',{turn:3}));
    revision='resumed';
    await logs.refresh();
    assert.equal(logs.completed.get(id).next,306);
  }
});

test('a segmented attempt inherits the unchanged request header but never the discarded suffix route',async t=>{
  const {logs,ctx,history,emit}=await fixture(t), id='known-session', header={id,createdAt:309};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  const config={provider:'sample',model:'first'};
  const events=[event(0,'turn/start',{turn:1}),event(1,'request/header',{header:{config}}),
    event(2,'step/start',{turn:1,step:1}),event(3,'request/context',{provider:'obsolete',model:'obsolete'}),
    event(4,'step/end',{turn:1,step:1})];
  history.set(id,events);
  let revision='original';
  persistence.stat=async()=>({header,revision});
  persistence.open=async(...args)=>({...await open(...args),header});
  await logs.refresh();
  const {historyId}=logs.completed.get(id);
  const attempt=seq=>event(seq,'assistant/attempt',{turn:1,step:seq,stream:[
    {type:'chunk',time:1700000000001,chunk:{type:'usage',usage:{inputTokens:4,outputTokens:2,totalTokens:6}}},
    {type:'chunk',time:1700000000002,chunk:{type:'finish',reason:{kind:'stop'}}}
  ]});
  events.splice(2,3,event(2,'step/start',{turn:1,step:2}),event(3,'step/end',{turn:1,step:2}),attempt(4));
  revision='rewritten';
  await logs.refresh();
  const branch=logs.store.historySegments({historyId}).at(-1);
  assert.equal(branch.first,2);
  const [usage]=readModelUsage(logs.dataFile).items;
  assert.equal(usage.historyId,branch.history);
  assert.equal(usage.sessionSeq,4);
  assert.equal(usage.provider,config.provider);
  assert.equal(usage.model,config.model);
  assert.deepEqual(usage.gaps,[]);
  assert.equal(usage.countable,true);

  events[3]=event(3,'step/start',{turn:1,step:3});
  events.push(attempt(5));
  revision='second-split';
  await logs.refresh();
  const latest=()=>readModelUsage(logs.dataFile).items.at(-1);
  assert.equal(latest().sessionSeq,5);
  assert.equal(latest().model,config.model);
  assert.equal(latest().countable,true);
  emit(id,event(6,'request/context',{provider:'sample',model:'second'}),{header});
  emit(id,attempt(7),{header});
  assert.equal(latest().model,'second');
  assert.equal(latest().countable,true);
});

test('lookahead extends the unfinished end past each page and a transient empty read cannot erase it',async t=>{
  const ui=await fixture(t), {ctx}=ui, id='known-session', header={id,createdAt:310};
  let {logs}=ui;
  clearTimeout(logs.timer);
  const events=Array.from({length:4},(_,seq)=>event(seq,'turn/start',{turn:seq}));
  let transient=false;
  ctx.sessionPersistence.stat=async()=>({header,revision:'stable'});
  ctx.sessionPersistence.open=async()=>({header,async read(offset){
    return {events:transient && offset===2 ? [] : events.slice(offset,offset+1)};
  }});
  const history=identity(id,310,null,0);
  const end=()=>logs.store.cursor('history-end:'+history);
  await logs.refresh();
  assert.equal(end(),2);
  await logs.refresh();
  assert.equal(logs.store.cursor('history-v2:'+history),2);
  assert.equal(end(),3);
  transient=true;
  await logs.refresh();
  assert.equal(logs.completed.has(id),false);
  assert.equal(logs.backfillPending,true);
  assert.equal(end(),3);
  // Reopening during the same temporary outage must honor the stored bound.
  await logs.close();
  logs=new OperationLogs(ctx,{dataFile:logs.dataFile,runtime:ui.runtime});
  ui.cleanup.push(()=>logs.close());
  await logs.start();
  clearTimeout(logs.timer);
  assert.equal(logs.completed.has(id),false);
  assert.equal(logs.backfillPending,true);
  assert.equal(end(),3);
  transient=false;
  await logs.refresh();
  assert.equal(end(),4);
  await logs.refresh();
  assert.equal(logs.completed.get(id).next,4);
  assert.equal(end(),0);
  assert.equal(logs.store.gaps().count,0);
});

test('a rewritten route owns usage even when a live attempt in a retired segment has the same response ID',async t=>{
  const {logs,ctx,history,emit}=await fixture(t), id='known-session', header={id,createdAt:311};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  const route=model=>event(2,'request/context',{provider:'sample',model});
  const events=[event(0,'turn/start',{turn:1}),event(1,'step/start',{turn:1,step:1}),route('initial')];
  history.set(id,events);
  let revision='initial';
  persistence.stat=async()=>({header,revision});
  persistence.open=async(...args)=>({...await open(...args),header});
  await logs.refresh();
  events[2]=route('retired');
  revision='first-split';
  await logs.refresh();
  const attempt=event(3,'assistant/attempt',{turn:1,step:1,stream:[
    {type:'chunk',time:1700000000001,chunk:{type:'usage',usage:{inputTokens:4,outputTokens:2,totalTokens:6}}},
    {type:'chunk',time:1700000000002,chunk:{type:'finish',reason:{kind:'stop'},replayState:{response:{responseId:'sample'}}}}
  ]});
  emit(id,attempt,{header});
  const [live]=readModelUsage(logs.dataFile).items;
  assert.equal(live.countable,true);
  assert.equal(live.model,'retired');
  assert.ok(live.responseIdHash);
  events[2]=route('current');
  events.push(attempt);
  revision='second-split';
  await logs.refresh();
  const [old,current]=readModelUsage(logs.dataFile).items;
  assert.equal(old.id,live.id);
  assert.equal(old.countable,false);
  assert.equal(old.countableForWork,false);
  assert.ok(old.gaps.includes('superseded-live-event'));
  assert.equal(current.historyId,logs.completed.get(id).lastHistory);
  assert.equal(current.model,'current');
  assert.equal(current.countable,true);
  assert.equal(current.duplicateOf,null);
  assert.deepEqual(current.gaps,[]);
  assert.equal(readModelUsage(logs.dataFile,{after:live.id}).items[0].countable,true);
});

test('a split retains live usage before the boundary and excludes a different payload at the boundary',async t=>{
  const {logs,ctx,history,emit}=await fixture(t), id='known-session', header={id,createdAt:312};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  const message=(seq,tokens)=>event(seq,'assistant/message',{turn:1,step:seq,
    message:{source:{kind:'model',provider:'sample',model:'sample'},content:[]},
    usage:{inputTokens:tokens,outputTokens:2,totalTokens:tokens+2}});
  const events=[event(0,'turn/start',{turn:1}),message(1,3),message(2,5)];
  history.set(id,events);
  let revision='before';
  persistence.stat=async()=>({header,revision});
  persistence.open=async(...args)=>({...await open(...args),header});
  for(const e of events)emit(id,e,{header});
  await logs.refresh();
  events[2]=message(2,7);
  revision='after';
  await logs.refresh();
  const {items}=readModelUsage(logs.dataFile);
  assert.deepEqual(items.map(row=>row.countable),[true,false,true]);
  assert.deepEqual(items.filter(row=>row.countable).map(row=>row.usage.totalTokens),[5,9]);
  assert.equal(items[1].duplicateOf,null);
  assert.ok(items[1].gaps.includes('superseded-live-event'));
  assert.equal(items[2].duplicateOf,null);
});

test('a delayed rewrite at 1601 supersedes the historical tail ingested before prefix verification',async t=>{
  const {logs,ctx,history}=await fixture(t), id='known-session', header={id,createdAt:313};
  clearTimeout(logs.timer);
  const persistence=ctx.sessionPersistence, open=persistence.open;
  const events=Array.from({length:1603},(_,seq)=>event(seq,'step/start',{turn:1,step:seq}));
  const route=model=>event(1601,'request/context',{provider:'sample',model});
  events[1601]=route('previous');
  history.set(id,events);
  persistence.stat=async()=>({header,revision:String(events.length)});
  persistence.open=async(...args)=>({...await open(...args),header});
  for(let i=0;i<9;i++)await logs.refresh();
  const {historyId}=logs.completed.get(id);
  events[1601]=route('current');
  events.push(event(1603,'assistant/attempt',{turn:1,step:1602,stream:[
    {type:'chunk',time:1700000001601,chunk:{type:'usage',usage:{inputTokens:4,outputTokens:2,totalTokens:6}}},
    {type:'chunk',time:1700000001602,chunk:{type:'finish',reason:{kind:'stop'}}}
  ]}));
  await logs.refresh();
  const [early]=readModelUsage(logs.dataFile).items;
  assert.equal(logs.backfillPending,true);
  assert.equal(early.historyId,historyId);
  assert.equal(early.model,'previous');
  assert.equal((await logs.detail(early.id)).historical,true);
  await logs.refresh();
  const {items}=readModelUsage(logs.dataFile);
  const [old,current]=items;
  assert.equal(logs.store.historySegments({historyId}).at(-1).first,1601);
  assert.equal(old.id,early.id);
  assert.equal(old.countable,false);
  assert.equal(old.duplicateOf,current.id);
  assert.equal(current.historyId,logs.completed.get(id).lastHistory);
  assert.equal(current.model,'current');
  assert.equal(current.duplicateOf,null);
  assert.deepEqual(items.filter(row=>row.countable).map(row=>row.id),[current.id]);
});

const usageOwner = (name, { org='sample', role='worker', session=name, refs={} }={}) => ({
  sessionId:session,historyId:hash(name),organizationId:org,organizationName:'Example '+org,role,refs,
});
const usageRoute = { provider:'fixture',model:'fixture-model' };
const reportedUsage = { inputTokens:7,cacheReadTokens:3,cacheWriteTokens:2,outputTokens:8,reasoningTokens:5,totalTokens:20 };
const reportedZero = { inputTokens:0,outputTokens:0,totalTokens:0 };
function settlement(seq,usage,{turn=0,step=0,responseId,text}={}) {
  return event(seq,'assistant/message',{turn,step,usage,message:{
    source:{kind:'model',...usageRoute,...(responseId?{replayState:{response:{responseId}}}:{})},
    ...(text?{content:[{type:'text',text}]}:{}),
  }});
}
function recordUsage(logs,binding,...events) {
  for (const row of events) assert.ok(logs.sessionEvent(binding,row,false)?.inserted,logs.storageFailure || row.type);
}

test('usage views reuse offline accounting for retries, separate session histories, compaction and shared works',async t=>{
  const {logs}=await fixture(t);
  const worker=usageOwner('first',{session:'again',refs:{ticketId:'case',workRef:'primary'}});
  const retry={inputTokens:2,outputTokens:0,totalTokens:2};
  const manual={turn:null,compactionId:'manual'};
  recordUsage(logs,worker,event(0,'turn/start',{turn:0}),event(1,'request/context',usageRoute),
    event(2,'step/start',{turn:0,step:0}),
    event(3,'assistant/attempt',{turn:0,step:0,stream:[
      {type:'chunk',time:1,chunk:{type:'usage',usage:retry}},
      {type:'chunk',time:2,chunk:{type:'finish',reason:{kind:'error'}}},
    ]}),event(4,'llm/retry',{turn:0,step:0,retry:1}),
    settlement(5,reportedUsage,{responseId:'one'}),event(6,'step/end',{turn:0,step:0}),
    settlement(7,reportedUsage,{responseId:'one'}),
    event(8,'compaction/start',manual),
    event(9,'compaction/summary',{...usageRoute,compactionId:'manual',llmStreamCall:true,usage:reportedUsage}));
  const incomplete=await logs.usage({stage:'compaction',groupBy:'request'});
  assert.equal(incomplete.items[0].usageStatus,'unverified');
  recordUsage(logs,worker,event(10,'compaction/end',manual));
  const next=usageOwner('second',{session:'again',refs:{ticketId:'case',workRef:'primary'}});
  recordUsage(logs,next,settlement(0,reportedUsage));
  recordUsage(logs,usageOwner('another',{org:'other',refs:{ticketId:'case',workRef:'primary'}}),settlement(0,reportedZero));
  recordUsage(logs,usageOwner('chat',{role:'jarvis',refs:{relatedWorkRefs:['primary']}}),settlement(0,reportedUsage));
  recordUsage(logs,usageOwner('batch',{role:'router',refs:{
    relatedTriggerIds:['first','second'],relatedWorkRefs:['primary','secondary','third'],
  }}),settlement(0,reportedUsage));
  const offline=readModelUsage(logs.dataFile),verified=offline.items.filter(row=>row.countable);
  const total=verified.reduce((sum,row)=>sum+row.usage.totalTokens,0);
  assert.equal(total,102);
  const before=logs.store.changes();
  const views=Object.fromEntries(await Promise.all(['request','session','stage','work','ticket','step'].map(async groupBy=>
    [groupBy,await logs.usage({groupBy})])));
  assert.equal(logs.store.changes(),before,'reading an up-to-date index leaves SQLite unchanged');
  for (const [kind,page] of Object.entries(views)) {
    assert.equal(page.groupBy,kind);
    assert.equal(page.sort,'tokens_desc');
    assert.equal(page.total,page.items.length);
    assert.equal(page.total,page.summary.totalGroups);
    assert.equal(page.sourceGaps,offline.sourceGaps);
    assert.equal(page.statsVersion,views.request.statsVersion);
    assert.deepEqual(page.coverage,logs.coverage());
    assert.equal(page.items.reduce((sum,row)=>sum+row.duplicateRequests,0),1);
  }
  const {request,session,stage,work,ticket,step}=views;
  for (const page of [request,session,stage]) {
    assert.equal(page.summary.countedRequests,verified.length);
    assert.equal(page.summary.verifiedTotalTokens,total);
    assert.equal(page.summary.sharedRequests,1);
    assert.equal(page.summary.verifiedInputTokens,37);
    assert.equal(page.summary.verifiedCacheReadTokens,15);
    assert.equal(page.summary.verifiedOutputTokens,40);
  }
  assert.deepEqual(request.items.map(i=>i.latestId).sort((a,b)=>a-b),verified.map(row=>row.id));
  assert.deepEqual(request.items.find(i=>i.duplicateRequests).usage,reportedUsage);
  const compaction=request.items.find(i=>i.stage==='compaction');
  assert.equal(compaction.usageStatus,'verified');
  assert.equal(compaction.turn,null);
  assert.equal(compaction.workRef,null);
  assert.equal(compaction.ticketId,null);
  assert.ok(request.statsVersion>incomplete.statsVersion);
  assert.deepEqual(session.items.filter(i=>i.sessionId==='again').map(i=>i.usage.totalTokens),[42,20]);
  assert.equal(session.items.find(i=>i.sessionId==='chat').usage.totalTokens,20);
  assert.deepEqual(Object.fromEntries(stage.items.map(i=>[i.stage,i.usage.totalTokens])),
    {jarvis:20,worker:42,router:20,compaction:20});
  assert.deepEqual((await logs.usage({})),work);
  assert.equal(work.summary.verifiedTotalTokens,verified.filter(r=>r.countableForWork).reduce((n,r)=>n+r.usage.totalTokens,0));
  assert.equal(work.summary.countedRequests,4);
  assert.equal(work.summary.sharedRequests,1);
  assert.equal(work.total,4);
  assert.deepEqual(work.items.map(i=>i.usage.totalTokens),[42,0,null,null]);
  assert.deepEqual(work.items.map(i=>i.usageStatus),['verified','zero','shared_only','shared_only']);
  assert.equal(work.items[0].sharedRequests,1);
  assert.equal(work.items[0].workOrganizationId,'sample');
  assert.equal(work.items[1].workOrganizationId,'other');
  assert.deepEqual(work.items.slice(2).map(i=>i.workRef),['secondary','third'],'ties use key order');
  assert.deepEqual(ticket.items.map(i=>[i.organizationId,i.ticketId,i.usage.totalTokens]),[['sample','case',42],['other','case',0]]);
  assert.equal(step.summary.verifiedTotalTokens,82);
  const first=step.items.find(i=>i.historyId===worker.historyId);
  assert.equal(first.countedRequests,2);
  assert.equal(first.usage.totalTokens,22);
  assert.equal(first.durationMs,4);
  assert.equal(first.usage.reasoningTokens,5);
  const above=await logs.usage({groupBy:'step',minTokens:21});
  assert.deepEqual(above.items,[first],'threshold applies after the two settlements are combined');
});

test('usage statuses separate missing, anomalous, partial and measured zero, including threshold zero and recent order',async t=>{
  const {logs}=await fixture(t);
  const binding=usageOwner('partial',{refs:{workRef:'unit',ticketId:'case'}});
  recordUsage(logs,binding,settlement(0,reportedUsage),settlement(1,reportedZero),
    settlement(2,{inputTokens:1,outputTokens:0,totalTokens:1}),settlement(3,undefined),
    settlement(4,{inputTokens:7,cacheReadTokens:3,cacheWriteTokens:2,outputTokens:8}),
    settlement(5,{...reportedUsage,totalTokens:19}),settlement(6,{...reportedUsage,totalTokens:-1}));
  const byRequest=await logs.usage({groupBy:'request'});
  assert.deepEqual(byRequest.items.map(i=>i.usageStatus),
    ['verified','zero','unverified','unverified','missing','missing','unverified']);
  assert.deepEqual(byRequest.items.map(i=>i.usage.totalTokens),[20,0,null,null,null,null,null]);
  assert.equal(byRequest.items[1].usage.cacheReadTokens,null);
  for (const item of byRequest.items.slice(2)) assert.ok(Object.values(item.usage).every(n=>n===null));
  const recent=await logs.usage({groupBy:'request',sort:'recent'});
  assert.deepEqual(recent.items.map(i=>i.latestId),[7,6,5,4,3,2,1]);
  assert.deepEqual((await logs.usage({groupBy:'request',minTokens:0})).items,byRequest.items.slice(0,2));
  assert.deepEqual((await logs.usage({groupBy:'request',minTokens:20})).items,[byRequest.items[0]]);
  assert.equal((await logs.usage({groupBy:'request',minTokens:21})).total,0);
  for (const groupBy of ['work','stage','session','step','ticket']) {
    const page=await logs.usage({groupBy});
    assert.equal(page.total,1);
    assert.equal(page.items[0].usageStatus,'partial');
    assert.equal(page.items[0].complete,false);
    assert.equal(page.summary.verifiedTotalTokens,20);
    assert.equal(page.summary.countedRequests,2);
    assert.equal(page.summary.missingRequests,2);
    assert.equal(page.summary.unverifiedRequests,3);
  }
  assert.deepEqual(readModelUsage(logs.dataFile).items.filter(i=>i.countable).map(i=>i.sessionSeq),[0,1]);
});

test('usage drill-down intersects log filters without charging shared work or reading manual compaction as prior work',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('detail',{refs:{workRef:'focus',ticketId:'case'}});
  recordUsage(logs,owner,settlement(0,reportedUsage,{text:'needle %_!'}),settlement(1,reportedZero,{step:1}),
    settlement(2,reportedUsage,{turn:1,text:'needle other'}));
  const query={groupBy:'request',organization:'sample',role:'worker',stage:'worker',level:'info',
    trace:'work:sample:focus',sessionId:'detail',historyId:owner.historyId,workRef:'focus',ticketId:'case',turn:0,step:0,q:'%_!'};
  const page=await logs.usage(query);
  assert.equal(page.total,1);
  assert.equal(page.items[0].latestId,1);
  assert.deepEqual(page.items[0].usage,reportedUsage);
  for (const [key,other] of Object.entries({organization:'other',role:'router',stage:'jarvis',level:'warn',
    trace:'elsewhere',sessionId:'other',historyId:hash('other'),workRef:'other',ticketId:'other',turn:3,step:3,q:'none'}))
    assert.equal((await logs.usage({...query,[key]:other})).total,0,key);
  assert.equal((await logs.usage({groupBy:'session',trace:'ticket:sample:case'})).summary.verifiedTotalTokens,40);
  const before=await logs.usage({});
  logs.store.relateTurn('detail',0,{relatedWorkRefs:['focus','two']},owner.historyId);
  const after=await logs.usage({});
  assert.ok(after.statsVersion>before.statsVersion);
  assert.equal(after.summary.sharedRequests,2);
  assert.equal(after.summary.verifiedTotalTokens,20);
  assert.equal((await logs.usage({workRef:'two'})).items[0].usageStatus,'shared_only');
  assert.equal((await logs.usage({workRef:'two'})).total,1);
  assert.equal((await logs.usage({trace:'work:sample:two'})).total,1);
  assert.equal((await logs.usage({groupBy:'request',trace:'work:sample:two'})).total,2);
  for (const params of [{},{role:'worker'}]) {
    const selected=await logs.usage({...params,minTokens:0});
    assert.equal(selected.total,1);
    assert.equal(selected.summary.sharedRequests,2);
    assert.equal(selected.summary.verifiedTotalTokens,20);
    assert.equal((await logs.usage({...params,minTokens:21})).summary.sharedRequests,0);
  }
});

test('usage timing requires a unique reliable native step bracket and never labels tools or status records',async t=>{
  const {logs}=await fixture(t);
  const owner=usageOwner('clock');
  const pos=step=>({turn:1,step});
  const start=(seq,step)=>event(seq,'step/start',pos(step));
  const finish=(seq,step)=>event(seq,'step/end',pos(step));
  const message=(seq,step)=>settlement(seq,reportedUsage,pos(step));
  recordUsage(logs,owner,start(0,1),message(1,1),event(2,'tool/call',{...pos(1),callId:'call',name:'read'}),
    event(3,'tool/result',{...pos(1),callId:'call'}),finish(4,1),
    start(5,2),message(6,2),{...finish(7,2),time:event(4,'').time},
    start(8,3),message(9,3),message(10,4),finish(11,4),
    start(12,5),message(13,5),event(14,'step/end',{...pos(5),restored:true}),
    start(15,6),message(16,6),event(17,'session/end-seed'),finish(18,6),
    start(19,7),message(20,7),start(21,7),finish(22,7),
    start(23,8),message(24,8),finish(25,8),event(26,'turn/end',{turn:1,reason:{kind:'interrupted'}}),
    start(27,9),message(28,9),{...finish(29,9),time:undefined},
    start(30,10),message(31,10),{...finish(32,10),time:event(30,'').time},
    event(33,'llm/retry',{...pos(10),retry:1}),event(34,'request/context',usageRoute));
  recordUsage(logs,usageOwner('another-clock'),finish(0,3));
  for (const groupBy of ['step','request']) {
    const rows=(await logs.usage({groupBy})).items.sort((a,b)=>a.step-b.step);
    assert.deepEqual(rows.map(i=>i.durationMs),[4,null,null,null,null,null,null,null,null,0]);
  }
  const list=await logs.list({});
  assert.equal(list.supportsTokenUsage,true);
  for (const entry of list.items) {
    const detail=await logs.detail(entry.id);
    assert.deepEqual(detail.modelUsage,entry.modelUsage);
    if (!['step/start','step/end','assistant/message'].includes(entry.event)) {
      assert.equal(Object.hasOwn(entry,'modelUsage'),false,entry.event);
      assert.equal(Object.hasOwn(detail,'modelUsage'),false,entry.event);
    } else if (entry.refs.sessionSeq<=4 && entry.refs.historyId===owner.historyId) {
      assert.deepEqual(entry.modelUsage,{usage:reportedUsage,usageStatus:'verified',...usageRoute,stage:'worker',durationMs:4});
    }
  }
  const before=await logs.usage({groupBy:'step',step:3});
  recordUsage(logs,owner,finish(35,3));
  const late=await logs.usage({groupBy:'step',step:3});
  assert.ok(late.statsVersion>before.statsVersion);
  assert.equal(late.items[0].durationMs,null,'the late end crosses a restored boundary');
  const receipt=logs.store.eventReceipt(owner.historyId,4);
  const change=logs.store.db.prepare('UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=4');
  change.run(hash('untrusted'),owner.historyId);
  assert.equal((await logs.usage({groupBy:'step',step:1})).items[0].durationMs,null);
  change.run(receipt,owner.historyId);
  assert.equal((await logs.usage({groupBy:'step',step:1})).items[0].durationMs,4);
});

test('usage cursor follows null and tied groups, rejects stale snapshots, and survives a rolled-back update',async t=>{
  const {logs}=await fixture(t);
  const owner=usageOwner('pages',{refs:{ticketId:'case'}});
  recordUsage(logs,owner,settlement(0,reportedUsage),settlement(1,reportedZero),settlement(2,undefined),
    settlement(3,reportedUsage),settlement(4,undefined));
  recordUsage(logs,usageOwner('more',{role:'router',refs:{relatedWorkRefs:['one','two','three']}}),settlement(0,reportedUsage));
  for (const groupBy of ['work','request']) for (const sort of ['tokens_desc','recent']) {
    const full=await logs.usage({groupBy,sort});
    const items=[];
    let cursor;
    do {
      const page=await logs.usage({groupBy,sort,limit:1,...(cursor?{cursor}:{})});
      assert.deepEqual(page.summary,full.summary);
      assert.equal(page.statsVersion,full.statsVersion);
      assert.equal(page.items.length,1);
      items.push(page.items[0]);
      cursor=page.nextCursor;
      assert.ok(items.length<=full.total,'pages always advance');
    } while (cursor);
    assert.deepEqual(items,full.items);
  }
  const query={groupBy:'request',limit:2},first=await logs.usage(query),cursor=first.nextCursor;
  const next=await logs.usage({...query,cursor});
  assert.ok(cursor);
  assert.deepEqual(await logs.usage({cursor,limit:2,sort:'tokens_desc',groupBy:'request'}),next);
  const stale = error=>error.status===409 && error.statsVersion===first.statsVersion;
  await assert.rejects(logs.usage({...query,cursor,role:'worker'}),stale);
  await assert.rejects(logs.usage({...query,cursor,sort:'recent'}),stale);
  await assert.rejects(logs.usage({...query,cursor,groupBy:'step'}),stale);
  assert.throws(()=>logs.links.atomicPage(()=>{
    logs.store.relink('ticketId','case','work:sample:assigned','sample');
    throw new Error('rollback');
  }),/rollback/);
  assert.deepEqual(await logs.usage({...query,cursor}),next);
  logs.store.relink('ticketId','case','work:sample:assigned','sample');
  const updated=await logs.usage({});
  assert.equal(updated.items[0].workRef,'assigned');
  assert.equal(updated.summary.verifiedTotalTokens,40);
  assert.ok(updated.statsVersion>first.statsVersion);
  await assert.rejects(logs.usage({...query,cursor}),error=>error.status===409 && error.statsVersion===updated.statsVersion);
});

test('usage follows late proof, revoked review attribution and matching parent links without charging sibling tickets',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('approval',{role:'router'});
  const snapshot=(event,refs,traceId='none')=>logs.store.append({event,refs,traceId,role:'router',level:'info',
    organizationId:owner.organizationId,organizationName:owner.organizationName,title:'test',at:new Date().toISOString()},
    'review-'+event+'-'+JSON.stringify(refs));
  const relay=hash('relay'),proof=hash('proof'),ticketId='one';
  snapshot('user/message',{sessionId:owner.sessionId,historyId:owner.historyId,nativeTurn:0,sessionSeq:0,reviewRelay:relay});
  recordUsage(logs,owner,settlement(1,reportedUsage));
  assert.equal((await logs.usage({})).total,0);
  snapshot('core/ticket/snapshot',{ticketId,reviewKeys:[proof]},'ticket:sample:one');
  snapshot('instance/native-delivery/snapshot',{reviewTicket:ticketId,reviewAdmission:relay,reviewKey:proof});
  assert.equal((await logs.usage({})).total,0);
  logs.store.relink('ticketId',ticketId,'work:parent:main','sample');
  const linked=await logs.usage({});
  assert.equal(linked.items[0].workOrganizationId,'parent');
  assert.equal(linked.items[0].usage.totalTokens,20);
  assert.equal((await logs.usage({groupBy:'ticket'})).items[0].ticketId,ticketId);
  snapshot('user/message',{sessionId:'other',historyId:hash('new'),nativeTurn:0,sessionSeq:0,reviewRelay:relay});
  assert.equal((await logs.usage({})).total,0,'a repeated relay prevents exclusive attribution');
  assert.equal((await logs.usage({groupBy:'ticket'})).total,0);
  logs.store.db.exec('DELETE FROM entries WHERE id=(SELECT max(id) FROM entries)');
  assert.equal((await logs.usage({})).summary.verifiedTotalTokens,20);
  snapshot('core/ticket/snapshot',{ticketId,reviewKeys:[]},'work:parent:main');
  assert.equal((await logs.usage({})).total,0);
  assert.equal((await logs.usage({groupBy:'session'})).summary.verifiedTotalTokens,20);
});

test('usage re-evaluates response reuse on corruption, pruning and history splits across external SQLite edits',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('rewrite',{refs:{ticketId:'one'}});
  const event0=settlement(0,reportedUsage,{responseId:'same',text:'compressed'.repeat(500)});
  recordUsage(logs,owner,event0,settlement(1,reportedUsage,{responseId:'same'}));
  const external=new DatabaseSync(logs.dataFile);
  t.after(()=>external.close());
  const read=async()=>{
    const rows=readModelUsage(logs.dataFile).items;
    const page=await logs.usage({groupBy:'request'});
    assert.deepEqual(page.items.filter(i=>i.countedRequests).map(i=>i.latestId).sort((a,b)=>a-b),
      rows.filter(r=>r.countable).map(i=>i.id));
    assert.equal(page.items.reduce((sum,i)=>sum+i.duplicateRequests,0),rows.filter(i=>i.duplicateOf).length);
    return page;
  };
  const original=await read();
  assert.equal(original.total,1);
  assert.equal(original.items[0].duplicateRequests,1);
  const bytes=external.prepare('SELECT detail FROM entries WHERE id=1').get().detail;
  assert.equal(Buffer.from(bytes).subarray(0,4).toString(),'OLZ1');
  const edit=external.prepare('UPDATE entries SET detail=? WHERE id=1');
  edit.run(bytes.subarray(0,-1));
  const repaired=await read();
  assert.ok(repaired.statsVersion>original.statsVersion);
  assert.equal(repaired.items[0].latestId,2);
  assert.equal(repaired.summary.unverifiedRequests,1);
  edit.run(bytes);
  assert.deepEqual((await read()).items,original.items);
  const branch=logs.store.branchHistory(owner.historyId,0);
  assert.equal((await read()).summary.countedRequests,0);
  recordUsage(logs,{...owner,historyId:branch},event0);
  const split=await read();
  assert.equal(split.items[0].historyId,branch);
  assert.equal(split.items[0].duplicateRequests,1);
  const update=external.prepare('UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=0');
  update.run(hash('changed'),branch);
  assert.equal((await read()).items[0].duplicateRequests,0);
  update.run(logs.store.eventReceipt(owner.historyId,0),branch);
  assert.equal((await read()).items[0].duplicateRequests,1);
  external.exec('DELETE FROM history_segments');
  const restored=await read();
  assert.equal(restored.items[0].latestId,1);
  external.exec('DELETE FROM entries WHERE id=1');
  assert.equal((await read()).items[0].latestId,2);
  external.exec('DELETE FROM entries');
  assert.equal((await read()).total,0);
  for (const name of ['usage_groups','usage_members','usage_facts','usage_steps','usage_dirty'])
    assert.equal(external.prepare(`SELECT count(*) AS n FROM ${name}`).get().n,0);
});

test('usage migrates in resumable batches from a pre-index mixed archive, preserving omitted and OLZ1 details byte for byte',async t=>{
  const {logs,directory}=await fixture(t),owner=usageOwner('mixed',{refs:{workRef:'main',ticketId:'case'}});
  const privateBody='body-only-not-an-index-key';
  const oldFile=join(directory,'before.sqlite'),db=logs.store.db;
  recordUsage(logs,owner,settlement(0,reportedUsage),settlement(1,reportedUsage,{text:privateBody.repeat(150)}),
    settlement(2,reportedUsage,{text:'x'.repeat(4*1024*1024+1)}));
  assert.equal((await logs.detail(3)).detail.omitted,true);
  assert.equal((await logs.detail(3)).modelUsage.usage.totalTokens,20);
  assert.equal((await logs.usage({q:privateBody,groupBy:'request'})).total,1);
  logs.links.atomicPage(()=>{
    for (let seq=3;seq<525;seq++) recordUsage(logs,owner,settlement(seq,reportedUsage,{step:seq}));
  });
  // Copy just the original schema, entry bytes and native event receipts. No
  // usage table, new metadata, trigger or derived count goes into this file.
  const copy=new DatabaseSync(oldFile);
  try {
    copy.prepare('ATTACH DATABASE ? AS original').run(logs.dataFile);
    for (const name of ['entries','session_receipts']) {
      copy.exec(db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name).sql);
      copy.exec(`INSERT INTO ${name} SELECT * FROM original.${name}`);
    }
    assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'usage_%'").get().n,0);
  } finally {copy.close();}
  const archived=db.prepare('SELECT * FROM entries ORDER BY id').all();
  assert.equal(typeof archived[0].detail,'string');
  assert.equal(Buffer.from(archived[1].detail).subarray(0,4).toString(),'OLZ1');
  assert.equal(JSON.parse(archived[2].detail).omitted,true);
  const interrupted=new LogStore(oldFile);
  const remaining=interrupted.db.prepare('SELECT COUNT(*) AS n FROM usage_dirty').get().n;
  interrupted.close();
  assert.ok(remaining>0 && remaining<525,'first migration commit is bounded');
  const reopened=new OperationLogs({},{dataFile:oldFile});
  await reopened.start();
  t.after(()=>reopened.close());
  const migrated=reopened.store.db;
  assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM usage_dirty').get().n,0);
  assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM usage_facts').get().n,525);
  assert.deepEqual(migrated.prepare('SELECT * FROM entries ORDER BY id').all(),archived);
  const full=await reopened.usage({groupBy:'request'});
  assert.equal(full.items.length,50);
  assert.equal(full.total,525);
  assert.equal(full.summary.countedRequests,525);
  assert.equal(full.summary.verifiedTotalTokens,10500);
  assert.equal((await reopened.usage({groupBy:'request',limit:200})).items.length,200);
  assert.equal((await reopened.usage({})).items[0].usage.totalTokens,10500);
  const original=await reopened.detail(3);
  assert.ok(original.detail.omitted);
  assert.deepEqual(original.modelUsage.usage,reportedUsage);
  for (const table of ['usage_facts','usage_members','usage_steps','usage_groups']) {
    const records=migrated.prepare(`SELECT * FROM ${table}`).all();
    assert.ok(!JSON.stringify(records).includes(privateBody));
    assert.doesNotMatch(migrated.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table).sql,
      /\b(?:detail|arguments|content|message|summary|refs|stream)\b/i);
  }
  assert.doesNotMatch(JSON.stringify(await reopened.usage({q:privateBody,groupBy:'request'})),/body-only/);
  const again=new LogStore(oldFile);
  try {
    assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM usage_dirty').get().n,0);
    assert.equal(again.usage({}).statsVersion,full.statsVersion);
  } finally {again.close();}
});

test('usage EXPLAIN QUERY PLAN covers the production rankings, thresholds, filters and step lookups',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('index',{refs:{workRef:'main',ticketId:'case'}});
  recordUsage(logs,owner,event(0,'step/start',{turn:0,step:0}),settlement(1,reportedUsage),event(2,'step/end',{turn:0,step:0}));
  const {db}=logs.store,prepare=db.prepare.bind(db);
  const plans=[];
  db.prepare=sql=>{
    const stmt=prepare(sql);
    if (sql.includes('eligible AS') || sql.includes('SELECT event,seq,time_ms FROM usage_steps')) {
      const all=stmt.all.bind(stmt);
      stmt.all=(...args)=>{
        plans.push({sql,plan:prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join(' | ')});
        return all(...args);
      };
    }
    return stmt;
  };
  const check=async (query,index)=>{
    plans.length=0;
    assert.equal((await logs.usage(query)).total,1);
    const {plan}=plans.find(({sql})=>sql.includes('eligible AS'));
    assert.match(plan,index);
    assert.doesNotMatch(plan,/\bSCAN (?:entries|f|usage_facts|e)\b/);
    return plan;
  };
  for (const groupBy of ['request','session','work','ticket','stage','step']) {
    const plan=await check({groupBy,minTokens:0},/usage_tokens \(kind=\? AND totalTokens>\?\)/);
    assert.doesNotMatch(plan,/TEMP B-TREE FOR ORDER BY/);
    if (groupBy==='request') {
      assert.match(plans.find(({sql})=>sql.includes('usage_steps')).plan,/usage_step_times/);
      t.diagnostic('PLAN tokens_desc '+plan);
    }
    const recent=await check({groupBy,sort:'recent'},/usage_recent \(kind=\?\)/);
    assert.doesNotMatch(recent,/TEMP B-TREE FOR ORDER BY/);
    if (groupBy==='work') t.diagnostic('PLAN recent '+recent);
  }
  for (const [name,value,index] of [
    ['stage','worker','usage_stage'],['organization','sample','usage_sequence'],['role','worker','usage_role'],
    ['trace','work:sample:main','usage_trace'],['level','info','usage_level'],['historyId',owner.historyId,'usage_(history|identity)'],
    ['sessionId','index','usage_session'],['workRef','main','usage_work_ref'],['ticketId','case','usage_ticket'],
    ['turn',0,'usage_turn'],['step',0,'usage_step'],
  ]) {
    const plan=await check({groupBy:'request',[name]:value},new RegExp('SEARCH .*'+index+' '));
    t.diagnostic('PLAN '+name+' '+plan.split(' | ').filter(line=>line.includes('USING') && line.includes('usage_')).join(' | '));
  }
  await check({groupBy:'step',historyId:owner.historyId,turn:0,step:0},/usage_history \(history_id=\? AND turn=\? AND step=\?\)/);
});

test('usage resolves finish and source response IDs independently and never bills conflicting identities',async t=>{
  const {logs,directory}=await fixture(t),owner=usageOwner('response-ids');
  const pair=(seq,fromMessage,fromFinish)=>{
    const row=settlement(seq,reportedUsage,{step:seq});
    row.data.message.source.replayState={response:{responseModel:'fixture',responseId:fromMessage}};
    row.data.stream=[{type:'chunk',time:row.time,chunk:{type:'finish',reason:{kind:'stop'},
      replayState:{response:{responseId:fromFinish}}}}];
    return row;
  };
  recordUsage(logs,owner,pair(0,undefined,'seen-once'),pair(1,'seen-once','seen-once'),
    pair(2,'different','seen-once'),pair(3,'message-only',undefined),pair(4,' ','message-only'));
  const check=async()=>{
    const page=await logs.usage({groupBy:'request'});
    assert.equal(page.summary.verifiedTotalTokens,40);
    assert.equal(page.summary.countedRequests,2);
    assert.equal(page.summary.unverifiedRequests,1);
    assert.deepEqual(page.items.map(row=>[row.latestId,row.duplicateRequests]),[[4,1],[1,1],[3,0]]);
    assert.equal(page.items.at(-1).usageStatus,'unverified');
    assert.equal(page.items.at(-1).usage.totalTokens,null);
    const {items}=readModelUsage(logs.dataFile);
    assert.equal(items[0].responseIdHash,hash('seen-once'));
    assert.equal(items[1].duplicateOf,1);
    assert.ok(items[2].gaps.includes('conflicting-response-id'));
    assert.equal(items[2].countable,false);
    assert.equal(items[4].duplicateOf,4);
    assert.doesNotMatch(JSON.stringify(items),/seen-once|message-only/);
    assert.equal(readModelUsage(logs.dataFile,{after:1,limit:1}).items[0].duplicateOf,1);
  };
  await check();
  // A previously archived message with just responseModel masked the finish ID.
  logs.store.db.exec("UPDATE entries SET refs=json_set(refs,'$.modelUsage.responseIdHash',NULL) WHERE id=1");
  // The standalone reader must also work before the first migration, even
  // when the first occurrence is outside this audit page.
  const file=join(directory,'pre-index.sqlite');
  const copy=new DatabaseSync(file);
  try {
    copy.prepare('ATTACH DATABASE ? AS original').run(logs.dataFile);
    for (const table of ['entries','gaps','session_receipts'])
      copy.exec(`CREATE TABLE ${table} AS SELECT * FROM original.${table}`);
    copy.prepare("UPDATE entries SET refs=json_set(refs,'$.modelUsage.responseIdHash',?,'$.modelUsage.gaps',json('[]')) WHERE id=3")
      .run(hash('different'));
  } finally {copy.close();}
  const legacy=readModelUsage(file,{after:1,limit:2}).items;
  assert.equal(legacy[0].duplicateOf,1);
  assert.ok(legacy[1].gaps.includes('conflicting-response-id'));
  assert.deepEqual(readModelUsage(file).items.filter(row=>row.countable).map(row=>row.id),[1,4]);
  await check();
});

test('usage preserves a genuine final usage chunk when the message omitted optional usage',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('final-chunk');
  const row=settlement(0,undefined);
  row.data.stream=[
    {type:'chunk',time:row.time,chunk:{type:'usage',usage:reportedUsage}},
    {type:'chunk',time:row.time,chunk:{type:'finish',reason:{kind:'stop'}}},
  ];
  recordUsage(logs,owner,row);
  assert.deepEqual((await logs.detail(1)).modelUsage.usage,reportedUsage);
  assert.equal(readModelUsage(logs.dataFile).items[0].countable,true);
  assert.equal((await logs.usage({groupBy:'request'})).summary.verifiedTotalTokens,20);
});

test('usage quarantines malformed and forged receipts without stranding valid rows in the same batch',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('damaged-projection',{refs:{workRef:'case'}});
  const changes=[
    ['usage',{...reportedUsage,inputTokens:107,totalTokens:120}],
    ['gaps',0],['gaps',{}],['gaps',[{}]],['kind','compaction-marker'],['provider',{}],['model',[]],
    ['usage','20'],['turn',{}],['step',[]],['usage.totalTokens','20'],['responseIdHash',{}],
    ['usage.cacheWriteTokens',-1],['version',false],['outcome',[]],['compactionIdHash',{}],
  ];
  const db=logs.store.db;
  const edit=db.prepare('UPDATE entries SET refs=json_set(refs,?,json(?)) WHERE id=?');
  logs.links.atomicPage(()=>{
    for (const [seq,[field,value]] of changes.entries()) {
      recordUsage(logs,owner,settlement(seq,reportedUsage,{step:seq,text:seq===0?'payload'.repeat(500):undefined}));
      edit.run('$.modelUsage.'+field,JSON.stringify(value),seq+1);
    }
    recordUsage(logs,owner,settlement(changes.length,reportedUsage));
  });
  const page=await logs.usage({groupBy:'request'});
  assert.equal(page.summary.verifiedTotalTokens,20);
  assert.equal(page.summary.unverifiedRequests,changes.length);
  assert.equal(page.summary.countedRequests,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_dirty').get().n,0);
  const list=await logs.list({});
  for (const [i,[field]] of changes.entries()) {
    const item=page.items.find(value=>value.latestId===i+1);
    assert.equal(item.usageStatus,'unverified',field);
    assert.equal(item.usage.totalTokens,null,field);
    const entry=list.items.find(e=>e.id===item.latestId);
    assert.equal(entry.modelUsage.usageStatus,'unverified',field);
    assert.equal((await logs.detail(item.latestId)).modelUsage.usage.totalTokens,null,field);
  }
  const offline=readModelUsage(logs.dataFile);
  assert.deepEqual(offline.items.filter(item=>item.countable).map(item=>item.id),[changes.length+1]);
  assert.equal((await logs.usage({})).items[0].usageStatus,'partial');
  recordUsage(logs,owner,settlement(changes.length+1,reportedUsage));
  assert.equal((await logs.usage({})).summary.verifiedTotalTokens,40);
});

test('usage invalidates a warm list and detached compaction and step ends across a history branch',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('boundaries');
  const pos={turn:1,step:1},marker={turn:1,compactionId:'compress'};
  recordUsage(logs,owner,event(0,'step/start',pos),settlement(1,reportedUsage,pos),
    event(2,'compaction/start',marker),event(3,'compaction/summary',{...usageRoute,
      compactionId:marker.compactionId,llmStreamCall:true,usage:reportedUsage}),
    event(4,'compaction/end',marker),event(5,'step/end',pos),settlement(6,reportedUsage,{turn:1,step:2}));
  const list=async()=>new Map((await logs.list({})).items.map(row=>[row.id,row.modelUsage]));
  const db=logs.store.db,read=db.prepare('SELECT detail FROM entries WHERE id=?');
  const edit=db.prepare('UPDATE entries SET detail=? WHERE id=?');
  for (const id of [5,6]) {
    const original=read.get(id).detail;
    edit.run('bad-json',id);
    const broken=await list();
    if (id===5) assert.equal(broken.get(4).usageStatus,'unverified');
    else assert.equal(broken.get(2).durationMs,null);
    edit.run(original,id);
  }
  const before=await list();
  assert.equal(before.get(2).durationMs,5);
  assert.equal(before.get(4).usageStatus,'verified');
  assert.equal(before.get(7).usageStatus,'verified');
  assert.deepEqual(await list(),before);
  logs.store.branchHistory(owner.historyId,4);
  const after=await list();
  assert.equal(after.get(7).usageStatus,'unverified');
  assert.equal(after.get(7).usage.totalTokens,null);
  assert.equal(after.get(2).durationMs,null);
  assert.equal(after.get(4).usageStatus,'unverified');
  assert.equal((await logs.detail(2)).modelUsage.durationMs,null);
  assert.equal((await logs.usage({groupBy:'request'})).summary.verifiedTotalTokens,20);
  assert.deepEqual(readModelUsage(logs.dataFile).items.filter(row=>row.countable).map(row=>row.id),[2]);
});

test('usage repairs replacement by source, replacement by id and orphaned facts even with delete triggers disabled',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('replacement',{refs:{workRef:'main',ticketId:'case'}});
  recordUsage(logs,owner,settlement(0,reportedUsage),settlement(1,reportedUsage));
  const start=await logs.usage({});
  const external=new DatabaseSync(logs.dataFile);
  t.after(()=>external.close());
  external.exec('PRAGMA recursive_triggers=OFF');
  const columns='source_key,at,organization_id,organization_name,role,level,event,title,summary,trace_id,refs,historical,detail';
  const replace=external.prepare(`INSERT OR REPLACE INTO entries(${columns}) SELECT ${columns} FROM entries WHERE id=?`);
  const id=Number(replace.run(1).lastInsertRowid);
  assert.notEqual(id,1);
  const moved=await logs.usage({});
  assert.ok(moved.statsVersion>start.statsVersion);
  assert.equal(moved.summary.verifiedTotalTokens,40);
  assert.equal(moved.items[0].latestId,id);
  assert.equal(external.prepare('SELECT 1 FROM usage_facts WHERE entry_id=1').get(),undefined);
  assert.equal(external.prepare('SELECT COUNT(*) AS n FROM usage_facts').get().n,2);
  const change=external.prepare(`INSERT OR REPLACE INTO entries(id,${columns})
    SELECT id,?,at,organization_id,organization_name,role,level,'other',title,summary,trace_id,'{}',historical,'{}'
    FROM entries WHERE id=?`);
  change.run(hash('repaired'),id);
  const reduced=await logs.usage({groupBy:'request'});
  assert.equal(reduced.summary.verifiedTotalTokens,20);
  assert.deepEqual(reduced.items.map(row=>row.latestId),[2]);
  assert.equal(external.prepare('SELECT 1 FROM usage_members WHERE entry_id=?').get(id),undefined);
  // Simulate a restored copy missing the dirty notification. Check that
  // bounded reconciliation notices both an absent row and a changed key.
  const latest=Number(replace.run(2).lastInsertRowid);
  external.exec('DELETE FROM usage_dirty WHERE entry_id=2');
  assert.equal((await logs.usage({})).summary.verifiedTotalTokens,20);
  assert.equal(external.prepare('SELECT COUNT(*) AS n FROM usage_facts').get().n,1);
  change.run(hash('restored'),latest);
  external.exec('DELETE FROM usage_dirty');
  assert.equal((await logs.usage({})).total,0);
  for (const name of ['usage_facts','usage_groups','usage_members','usage_dirty'])
    assert.equal(external.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n,0);
});

test('usage rejects group and summary overflow, preserves exact single requests, and recovers after pruning',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('large',{refs:{workRef:'main',ticketId:'case'}});
  const max=Number.MAX_SAFE_INTEGER,large={inputTokens:max,outputTokens:0,totalTokens:max};
  recordUsage(logs,owner,event(0,'step/start',{turn:0,step:0}),settlement(1,large),
    settlement(2,reportedUsage),event(3,'step/end',{turn:0,step:0}));
  for (const filters of [{},{stage:'worker',role:'worker'}]) {
    const request=await logs.usage({...filters,groupBy:'request'});
    assert.deepEqual(request.items.map(row=>row.usage.totalTokens),[max,20]);
    assert.equal(request.summary.verifiedTotalTokens,null);
    assert.equal(request.summary.usageStatus,'unverified');
    assert.equal((await logs.usage({...filters,groupBy:'request',minTokens:max})).summary.verifiedTotalTokens,max);
    for (const groupBy of ['session','work','ticket','stage','step']) {
      const page=await logs.usage({...filters,groupBy});
      const item=page.items[0];
      assert.equal(item.usageStatus,'unverified',groupBy);
      assert.equal(item.complete,false);
      assert.equal(item.usage.totalTokens,null);
      assert.ok(Object.values(item.usage).every(value=>value===null));
      assert.equal(page.summary.verifiedTotalTokens,null);
      assert.equal(page.summary.usageStatus,'unverified');
      assert.equal((await logs.usage({...filters,groupBy,minTokens:0})).total,0);
    }
  }
  assert.equal((await logs.detail(4)).modelUsage.usageStatus,'unverified');
  assert.equal((await logs.detail(2)).modelUsage.usage.totalTokens,max);
  logs.store.db.exec('DELETE FROM entries WHERE id=3');
  assert.equal((await logs.usage({})).summary.verifiedTotalTokens,max);
  recordUsage(logs,owner,settlement(4,reportedUsage));
  logs.store.db.exec('DELETE FROM entries WHERE id=2');
  const exact=await logs.usage({});
  assert.equal(exact.summary.verifiedTotalTokens,20);
  assert.deepEqual(exact.items[0].usage,reportedUsage);
  assert.equal(exact.items[0].usageStatus,'verified');
});

test('usage bounds reads with a 2876-row backlog, reports partial coverage and completes in collector batches',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('backlog',{refs:{ticketId:'case',workRef:'main'}});
  clearTimeout(logs.timer);
  logs.links.atomicPage(()=>{
    for (let seq=0;seq<2876;seq++) recordUsage(logs,owner,settlement(seq,reportedUsage,{step:seq}));
  });
  const db=logs.store.db,backlog=()=>db.prepare('SELECT COUNT(*) AS n FROM usage_dirty').get().n;
  assert.equal(backlog(),2876);
  const start=performance.now();
  const detail=await logs.detail(1);
  const elapsed=performance.now()-start;
  t.diagnostic(`detail(1) with 2876 pending rows: ${elapsed.toFixed(2)} ms`);
  assert.ok(elapsed<50,`detail took ${elapsed} ms`);
  assert.equal(detail.modelUsage.usage.totalTokens,20);
  assert.equal(backlog(),2875);
  const page=await logs.list({limit:10});
  assert.equal(page.items.length,10);
  assert.ok(page.coverage.sources.some(row=>row.id==='token-usage' && row.status==='partial'));
  const remaining=backlog();
  assert.ok(remaining>=2875-16);
  const readStart=performance.now();
  const partial=await logs.usage({groupBy:'request',limit:2});
  t.diagnostic(`usage() with ${remaining} pending rows: ${(performance.now()-readStart).toFixed(2)} ms, processed ${remaining-backlog()}`);
  assert.ok(backlog()>=remaining-128,'one GET handles at most one bounded batch');
  assert.ok(partial.items.every(item=>item.complete===false));
  assert.ok(partial.coverage.sources.some(row=>row.id==='token-usage' && row.status==='partial'));
  assert.equal(partial.summary.verifiedTotalTokens,(2876-backlog())*20);
  assert.ok(partial.nextCursor);
  const before=backlog();
  await logs.refresh();
  assert.ok(backlog()>0 && backlog()>=before-1024 && backlog()<before);
  await assert.rejects(logs.usage({groupBy:'request',limit:2,cursor:partial.nextCursor}),
    error=>error.status===409 && error.statsVersion>partial.statsVersion);
  for (let pass=0;pass<5 && backlog();pass++) await logs.refresh();
  assert.equal(backlog(),0);
  const final=await logs.usage({});
  assert.equal(final.summary.countedRequests,2876);
  assert.equal(final.summary.verifiedTotalTokens,57520);
  assert.ok(!final.coverage.sources.some(row=>row.id==='token-usage'));
  assert.ok((await logs.list({limit:10})).items.every(entry=>entry.modelUsage.usage.totalTokens===20));
});

test('usage checks the original compaction boundary after repairs and silent replacement by another event',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('replaced-marker');
  const marker={turn:1,compactionId:'compact'};
  recordUsage(logs,owner,event(0,'compaction/start',marker),
    event(1,'compaction/summary',{...usageRoute,compactionId:marker.compactionId,llmStreamCall:true,usage:reportedUsage}),
    event(2,'compaction/end',marker));
  const check=async expected=>{
    const page=await logs.usage({groupBy:'request'});
    assert.equal(page.items[0].usageStatus,expected);
    assert.equal(page.items[0].usage.totalTokens,expected==='verified'?20:null);
    assert.equal(readModelUsage(logs.dataFile).items.find(row=>row.id===2).countable,expected==='verified');
    assert.equal((await logs.detail(2)).modelUsage.usageStatus,expected);
  };
  await check('verified');
  const db=new DatabaseSync(logs.dataFile);
  t.after(()=>db.close());
  db.exec('PRAGMA recursive_triggers=OFF');
  const {detail}=db.prepare('SELECT detail FROM entries WHERE id=3').get();
  const edit=db.prepare("UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=2");
  const receipt=logs.store.eventReceipt(owner.historyId,2);
  edit.run(hash('different'),owner.historyId);
  await check('unverified');
  edit.run(receipt,owner.historyId);
  await check('verified');
  db.exec("UPDATE entries SET detail=json_set(detail,'$.sessionEvent.data.restored',1) WHERE id=3");
  await check('unverified');
  db.prepare('UPDATE entries SET detail=? WHERE id=3').run(detail);
  await check('verified');
  db.exec(`INSERT OR REPLACE INTO entries(source_key,at,organization_id,organization_name,role,level,
      event,title,summary,trace_id,refs,historical,detail)
    SELECT source_key,at,organization_id,organization_name,role,level,
      'other',title,summary,trace_id,'{}',historical,'{}' FROM entries WHERE id=3`);
  await check('unverified');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_dirty').get().n,0);
});

test('usage keeps filtered overflow ranks, nulls and page cursors consistent for independent diagnostic counters',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('diagnostic');
  recordUsage(logs,owner,settlement(0,{...reportedUsage,reasoningTokens:Number.MAX_SAFE_INTEGER}),
    settlement(1,reportedUsage));
  recordUsage(logs,usageOwner('separate'),settlement(0,reportedZero));
  for (const filters of [{},{role:'worker'}]) {
    const query={...filters,groupBy:'session',limit:1};
    const first=await logs.usage(query);
    assert.equal(first.items[0].usageStatus,'zero');
    assert.equal(first.items[0].usage.totalTokens,0);
    assert.ok(first.nextCursor);
    const next=await logs.usage({...query,cursor:first.nextCursor});
    assert.equal(next.items[0].usageStatus,'unverified');
    assert.equal(next.items[0].usage.totalTokens,null);
    assert.equal(next.nextCursor,null);
    assert.equal((await logs.usage({...query,minTokens:0})).total,1);
  }
});

test('usage rechecks linked review evidence silently replaced by source or id and repairs missed notifications',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('replaced-proof',{role:'router'});
  const relay=hash('relay'),proof=hash('proof'),ticketId='case';
  const snapshot=(event,refs,traceId='none')=>logs.store.append({event,refs,traceId,role:'router',level:'info',
    organizationId:owner.organizationId,organizationName:owner.organizationName,title:'test',at:new Date().toISOString()},
    'review-'+event);
  snapshot('user/message',{sessionId:owner.sessionId,historyId:owner.historyId,nativeTurn:0,sessionSeq:0,reviewRelay:relay});
  recordUsage(logs,owner,settlement(1,reportedUsage));
  snapshot('core/ticket/snapshot',{ticketId,reviewKeys:[proof]},'work:sample:primary');
  snapshot('instance/native-delivery/snapshot',{reviewTicket:ticketId,reviewAdmission:relay,reviewKey:proof});
  const db=new DatabaseSync(logs.dataFile);
  t.after(()=>db.close());
  db.exec('PRAGMA recursive_triggers=OFF');
  const check=async linked=>{
    const page=await logs.usage({});
    assert.equal(page.summary.verifiedTotalTokens,linked?20:0);
    assert.equal(page.total,linked?1:0);
    assert.equal((await logs.usage({groupBy:'ticket'})).total,linked?1:0);
    assert.equal((await logs.usage({groupBy:'session'})).summary.verifiedTotalTokens,20);
    assert.equal(readModelUsage(logs.dataFile).items[0].countableForWork,linked);
    return page.statsVersion;
  };
  const columns='source_key,at,organization_id,organization_name,role,level,event,title,summary,trace_id,refs,historical,detail';
  const write=db.prepare(`INSERT OR REPLACE INTO entries(id,${columns}) VALUES (${Array(14).fill('?')})`);
  const put=row=>write.run(row.id,...columns.split(',').map(key=>row[key]));
  for (const [event,byId,missed] of [['instance/native-delivery/snapshot',false,false],
    ['core/ticket/snapshot',true,true],['user/message',false,true],['instance/native-delivery/snapshot',true,false]]) {
    const version=await check(true);
    const old=db.prepare('SELECT * FROM entries WHERE event=?').get(event);
    const replacement=db.prepare(`INSERT OR REPLACE INTO entries(${byId?'id,':''}${columns})
      SELECT ${byId?'id,?,':'source_key,'}at,organization_id,organization_name,role,level,
        'other',title,summary,trace_id,'{}',historical,'{}' FROM entries WHERE id=?`);
    replacement.run(...(byId?[hash('change-'+event)]:[]),old.id);
    assert.ok(db.prepare('SELECT 1 FROM usage_dirty WHERE entry_id=2').get(),event);
    if (missed) db.exec('DELETE FROM usage_dirty');
    assert.ok(await check(false)>version);
    put(old);
    assert.ok(await check(true)>version);
  }
  // A repair can keep both unique keys and the event type but replace
  // the relay or invalidate its proof. No raw correction can confer a link.
  for (const [event,change] of [
    ['instance/native-delivery/snapshot',{reviewAdmission:hash('another-relay')}],
    ['core/ticket/snapshot',{reviewKeys:'malformed'}],
  ]) {
    const old=db.prepare('SELECT * FROM entries WHERE event=?').get(event);
    put({...old,refs:JSON.stringify({...JSON.parse(old.refs),...change})});
    await check(false);
    put(old);
    await check(true);
  }
  db.exec('DELETE FROM entries WHERE id=2');
  assert.equal((await logs.usage({})).total,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_proofs').get().n,0);
});

test('usage never promotes a later duplicate across works while 520 older observations await indexing',async t=>{
  const {logs}=await fixture(t),db=logs.store.db;
  clearTimeout(logs.timer);
  const first=usageOwner('primary',{refs:{workRef:'primary'}}),late=usageOwner('later',{refs:{workRef:'later'}});
  const source=settlement(519,reportedUsage);
  source.data.message.source.replayState={response:{responseModel:'fixture'}};
  source.data.stream=[{type:'chunk',time:source.time,chunk:{type:'finish',reason:{kind:'stop'},
    replayState:{response:{responseId:'same-response'}}}}];
  logs.links.atomicPage(()=>{
    for (let seq=0;seq<519;seq++) recordUsage(logs,first,settlement(seq,reportedUsage,{step:seq}));
    recordUsage(logs,first,source);
    db.exec("UPDATE entries SET refs=json_set(refs,'$.modelUsage.responseIdHash',NULL) WHERE id=520");
    recordUsage(logs,late,settlement(0,reportedUsage,{responseId:'same-response'}));
  });
  const backlog=()=>db.prepare('SELECT COUNT(*) AS n FROM usage_dirty').get().n;
  assert.equal(backlog(),521);
  const before=logs.store.changes();
  const detail=await logs.detail(521);
  assert.equal(detail.modelUsage?.usageStatus,'unverified');
  assert.equal(detail.modelUsage.usage.totalTokens,null);
  assert.equal(logs.store.changes(),before);
  assert.equal(backlog(),521);
  assert.equal(db.prepare('SELECT 1 FROM usage_facts WHERE entry_id=521').get(),undefined);
  assert.equal(readModelUsage(logs.dataFile,{after:520}).items[0].duplicateOf,520);
  const partial=await logs.usage({});
  assert.ok(partial.items.length);
  assert.ok(partial.items.every(row=>row.workRef==='primary' && row.complete===false));
  assert.ok(partial.coverage.sources.some(row=>row.id==='token-usage' && row.status==='partial'));
  assert.equal(partial.summary.verifiedTotalTokens,(521-backlog())*20);
  assert.equal((await logs.usage({workRef:'later'})).total,0);
  await logs.refresh();
  assert.equal(backlog(),0);
  const final=await logs.usage({});
  assert.equal(final.total,1);
  assert.equal(final.items[0].workRef,'primary');
  assert.equal(final.items[0].complete,true);
  assert.equal(final.items[0].duplicateRequests,1);
  assert.equal(final.summary.countedRequests,520);
  assert.equal(final.summary.verifiedTotalTokens,520*20);
  assert.equal((await logs.usage({workRef:'later'})).total,0);
  assert.equal(db.prepare('SELECT duplicate_of FROM usage_facts WHERE entry_id=521').get().duplicate_of,520);
});

test('usage accepts absent optional counters serialized as null without inventing reported zeroes',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('optional');
  const measured={inputTokens:7,outputTokens:13,totalTokens:20};
  const optional={...measured,cacheReadTokens:undefined};
  const streamed=settlement(2,{...optional,cacheWriteTokens:undefined,reasoningTokens:undefined});
  streamed.data.stream=[{type:'chunk',time:streamed.time,chunk:{type:'usage',usage:measured}},
    {type:'chunk',time:streamed.time,chunk:{type:'finish',reason:{kind:'stop'}}}];
  recordUsage(logs,owner,settlement(0,optional),settlement(1,{...measured,cacheWriteTokens:undefined}),
    streamed,settlement(3,{...measured,inputTokens:null}),settlement(4,{...measured,reasoningTokens:'5'}));
  const expected={...measured,cacheReadTokens:null,cacheWriteTokens:null,reasoningTokens:null};
  assert.equal((await logs.detail(1)).detail.sessionEvent.data.usage.cacheReadTokens,null);
  for (const id of [1,2,3]) {
    const row=await logs.detail(id);
    assert.equal(row.modelUsage.usageStatus,'verified');
    assert.deepEqual(row.modelUsage.usage,expected);
  }
  const page=await logs.usage({groupBy:'request'});
  assert.equal(page.summary.verifiedTotalTokens,60);
  assert.equal(page.summary.verifiedCacheReadTokens,null);
  assert.equal(page.summary.unverifiedRequests,2);
  assert.deepEqual(readModelUsage(logs.dataFile).items.filter(row=>row.countable).map(row=>row.id),[1,2,3]);
});

test('usage authenticates omitted counters independently of mutable refs and rejects unproven legacy totals',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('omitted-counters',{refs:{workRef:'main'}});
  const text='x'.repeat(4*1024*1024+1);
  recordUsage(logs,owner,settlement(0,reportedUsage,{text}));
  const db=logs.store.db,original=db.prepare('SELECT refs,detail FROM entries WHERE id=1').get();
  const envelope=JSON.parse(original.detail);
  assert.equal(envelope.omitted,true);
  assert.match(envelope.usageDigest,/^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(original.detail)<512);
  assert.equal((await logs.detail(1)).modelUsage.usageStatus,'verified');
  const change=db.prepare("UPDATE entries SET refs=json_set(refs,'$.modelUsage.usage',json(?)) WHERE id=1");
  for (const usage of [{...reportedUsage,inputTokens:107,totalTokens:120},{...reportedUsage,reasoningTokens:4}]) {
    change.run(JSON.stringify(usage));
    const page=await logs.usage({});
    assert.equal(page.summary.countedRequests,0);
    assert.equal(page.items[0].usageStatus,'unverified');
    assert.equal(page.items[0].usage.totalTokens,null);
    assert.equal((await logs.detail(1)).modelUsage.usageStatus,'unverified');
    assert.equal((await logs.list({})).items[0].modelUsage.usage.totalTokens,null);
    assert.equal(readModelUsage(logs.dataFile).items[0].countable,false);
  }
  const restore=db.prepare('UPDATE entries SET refs=?,detail=? WHERE id=1');
  restore.run(original.refs,JSON.stringify({...envelope,usageDigest:null}));
  assert.equal((await logs.usage({})).items[0].usageStatus,'unverified');
  restore.run(original.refs,original.detail);
  assert.equal((await logs.usage({})).summary.verifiedTotalTokens,20);
  const {omitted,reason,originalBytes,sha256}=envelope;
  restore.run(original.refs,JSON.stringify({omitted,reason,originalBytes,sha256}));
  for (const counters of [reportedUsage,{...reportedUsage,inputTokens:107,totalTokens:120}]) {
    change.run(JSON.stringify(counters));
    const legacy=await logs.detail(1);
    assert.equal(legacy.detail.omitted,true);
    assert.equal(legacy.modelUsage.usageStatus,'unverified');
    assert.equal(legacy.modelUsage.usage.totalTokens,null);
    assert.deepEqual((await logs.list({})).items[0].modelUsage,legacy.modelUsage);
    const page=await logs.usage({});
    assert.equal(page.summary.countedRequests,0);
    assert.equal(page.summary.unverifiedRequests,1);
    assert.equal(page.summary.verifiedTotalTokens,0);
    assert.equal(page.items[0].usageStatus,'unverified');
    assert.equal(page.items[0].usage.totalTokens,null);
    assert.equal((await logs.usage({minTokens:0})).total,0);
    assert.equal(readModelUsage(logs.dataFile).items[0].countable,false);
  }
  restore.run(original.refs,original.detail);
  assert.equal((await logs.detail(1)).modelUsage.usageStatus,'verified');
  assert.deepEqual((await logs.usage({})).items[0].usage,reportedUsage);
});

test('usage upgrade revokes cached legacy omission totals and releases the first verifiable duplicate',async t=>{
  const {logs}=await fixture(t),owner=usageOwner('old-omission');
  const responseId='same-response';
  recordUsage(logs,owner,settlement(0,reportedUsage,{responseId,text:'x'.repeat(4*1024*1024+1)}),
    settlement(1,reportedUsage,{responseId}));
  const query={groupBy:'request'},before=await logs.usage(query);
  assert.deepEqual(before.items.map(row=>row.latestId),[1]);
  const db=logs.store.db,file=logs.dataFile;
  // Model a fully indexed version-four archive, with no queued edit to
  // rescue it. Reopening must revoke the stale credit without a source read.
  db.exec(`UPDATE entries SET detail=json_remove(detail,'$.usageDigest') WHERE id=1;
    DELETE FROM usage_dirty;
    UPDATE metadata SET value='4' WHERE key='usage-schema';`);
  const old=db.prepare('SELECT detail FROM entries WHERE id=1').get().detail;
  assert.equal(db.prepare('SELECT status FROM usage_facts WHERE entry_id=1').get().status,'counted');
  await logs.close();
  let version;
  for (let pass=0;pass<2;pass++) {
    const reopened=new LogStore(file);
    try {
      const result=reopened.usage(query);
      assert.deepEqual(result.items.map(row=>[row.latestId,row.usageStatus,row.usage.totalTokens]),
        [[2,'verified',20],[1,'unverified',null]]);
      assert.equal(result.summary.verifiedTotalTokens,20);
      assert.equal(result.summary.unverifiedRequests,1);
      assert.ok(result.statsVersion>before.statsVersion);
      if (pass) assert.equal(result.statsVersion,version);
      version=result.statsVersion;
      assert.equal(reopened.db.prepare('SELECT detail FROM entries WHERE id=1').get().detail,old);
      assert.deepEqual(readModelUsage(file).items.filter(row=>row.countable).map(row=>row.id),[2]);
    } finally {reopened.close();}
  }
});

test('runtime coverage sanitizes each mark before merging and rechecks stored details for list and usage', async t => {
  const { logs } = await fixture(t);
  const { createJarvisHandler } = await import('../dsh/index.mjs');
  const handler = createJarvisHandler({ webServer: { port: 4200 }, connection: { requestRejection: () => undefined } },
    {}, { csrf: 'fixture', logs });
  const fallback = '部分日志暂时无法读取，请稍后刷新。';
  const raw = ['cannot start a transaction within a transaction', 'database disk image is malformed',
    'unrecognized internal diagnostic with private fields'];
  const safe = '会话历史倒退或内容变化，旧记录仍可查看。';
  for (const [index, text] of raw.entries()) {
    logs.mark('live-' + index, '示例', 'partial', text);
    assert.equal(logs.statuses.get('live-' + index).detail, fallback);
    logs.mark('mixed', '示例', 'partial', safe);
    logs.mark('mixed', '示例', 'partial', text);
    logs.store.gap('history-' + index, { reason: text });
    // A status left by an older collector must also be safe at publication.
    logs.statuses.set('prior-' + index, { id: 'prior-' + index, label: '示例', status: 'partial', detail: text });
  }
  assert.equal(logs.statuses.get('mixed').status, 'partial');
  assert.deepEqual([...logs.statuses.get('mixed').detail], [safe, fallback]);
  logs.statuses.set('prior-mixed', { id: 'prior-mixed', label: '示例', status: 'partial', detail: new Set([safe, ...raw]) });
  logs.mark('suffix', '示例', 'partial', safe + '内部提示');
  logs.mark('severity', '示例', 'ready', safe);
  logs.mark('severity', '示例', 'unavailable', raw[0]);
  logs.mark('severity', '示例', 'partial', safe);
  for (const [path, method] of [['/api/logs', 'list'], ['/api/logs/usage', 'usage']]) {
    const { coverage } = await logs[method](new URLSearchParams());
    const response = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
    await handler({ method: 'GET', url: '/jarvis' + path, headers: { host: '127.0.0.1:4200' } }, response);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body).coverage, coverage);
    const row = id => coverage.sources.find(source => source.id === id);
    for (const [index, text] of raw.entries()) {
      assert.equal(row('live-' + index).detail, fallback);
      assert.equal(row('prior-' + index).detail, fallback);
      assert.ok(!JSON.stringify(coverage).includes(text));
      assert.ok(!response.body.includes(text));
    }
    assert.equal(row('mixed').detail, safe + ' ' + fallback);
    assert.equal(row('prior-mixed').detail, safe + ' ' + fallback);
    assert.equal(row('suffix').detail, fallback);
    assert.equal(row('severity').status, 'unavailable');
    assert.equal(row('severity').detail, fallback);
    assert.ok(row('source-gaps').detail.includes(fallback));
  }
});
