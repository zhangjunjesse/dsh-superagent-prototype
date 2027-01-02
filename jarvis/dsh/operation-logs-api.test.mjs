import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { duplexPair } from 'node:stream';
import { createHash } from 'node:crypto';
import { GatewayLedger, key } from '../../lib/jarvis-gateway.js';
import { Store } from '../../lib/process-runtime.js';
import { createJarvisHandler, apply } from './index.mjs';
import { TaskVisibility } from './task-visibility.mjs';
import { OperationLogs, attachTimelineArtifacts } from '../operation-logs/index.mjs';
import { UserError } from '../config.mjs';
import fs, { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

async function listen(t, server) {
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return { port: server.address().port };
  } catch (error) {
    if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
    // Match the prompts API suite. Use the same HTTP client, parsers, server and
    // handler when the test process cannot bind a loopback socket.
    t.diagnostic('Loopback listen denied. Running HTTP over paired streams.');
    return { port: 4200, createConnection() {
      const [client, peer] = duplexPair();
      server.emit('connection', peer);
      return client;
    } };
  }
}

function send(url, { method, headers, body, createConnection }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers, createConnection }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text,
        value: method !== 'HEAD' && res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : undefined }));
    });
    req.on('error', reject); req.end(body);
  });
}

async function host(t, logs, connection = { requestRejection: req => req.headers['x-test-login'] === 'yes' ? undefined : 401 }, { system, tasks } = {}) {
  const ctx = { webServer: { port: 0 }, connection };
  const runtime = { state: async () => ({ runtime: 'dsh', turns: [], active: null }) };
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'fixture-csrf', logs, system, tasks }));
  const { port, createConnection } = await listen(t, server);
  ctx.webServer.port = port;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return (path, { headers = {}, method = 'GET' } = {}) =>
    send(`http://127.0.0.1:${port}/jarvis${path}`, {
      method, createConnection, headers: { 'x-test-login': 'yes', 'x-jarvis-csrf': 'fixture-csrf', ...headers },
    });
}

test('logs lists and details retain filters and work independently of instance management', async t => {
  const seen = [];
  const request = await host(t, {
    list: async parameters => { seen.push(Object.fromEntries(parameters)); return { items: [{ id: 31, title: '工具调用完成' }], nextCursor: 31 }; },
    detail: async id => ({ id, detail: { tool: 'read', result: '真实结果' } }),
  });
  const page = await request('/api/logs?organization=child&role=worker&q=read&before=60&limit=20');
  assert.equal(page.status, 200); assert.equal(page.value.items[0].id, 31);
  assert.deepEqual(seen, [{ organization: 'child', role: 'worker', q: 'read', before: '60', limit: '20' }]);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.deepEqual((await request('/api/logs/31')).value, { id: 31, detail: { tool: 'read', result: '真实结果' } });
  assert.equal((await request('/api/system')).status, 503);
  assert.equal((await request('/api/state')).value.runtime, 'dsh');
});

test('all log reads require login and same-origin before reaching the collector', async t => {
  let called = 0;
  const logs = { list: () => { called++; return {}; }, detail: () => { called++; return {}; } };
  const request = await host(t, logs);
  for (const path of ['/api/logs', '/api/logs/1']) {
    assert.equal((await request(path, { headers: { 'x-test-login': '' } })).status, 401);
    for (const headers of [{ origin: 'https://external.invalid' }, { 'sec-fetch-site': 'cross-site' }, { host: 'external.invalid' }]) {
      assert.equal((await request(path, { headers })).status, 403);
    }
  }
  assert.equal(called, 0);
  const withoutAuth = await host(t, logs, {});
  assert.equal((await withoutAuth('/api/logs')).status, 503);
  assert.equal(called, 0);
});

test('logs reject mutations and invalid record paths, and hide unexpected internal errors', async t => {
  const request = await host(t, {
    list: () => { throw new Error('secret-private-database-path'); },
    detail: id => { throw new UserError(id === 2 ? '没有此日志' : '查询不正确', id === 2 ? 404 : 400); },
  });
  for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await request('/api/logs', { method })).status, 405);
  for (const path of ['/api/logs/0', '/api/logs/-1', '/api/logs/1/anything', '/api/logs/9007199254740992']) {
    assert.equal((await request(path)).status, 404);
  }
  assert.deepEqual((await request('/api/logs')).value, { error: '服务暂时无法处理请求' });
  assert.equal((await request('/api/logs/2')).status, 404);
  assert.equal((await request('/api/logs/3')).status, 400);
  const unavailable = await host(t);
  assert.equal((await unavailable('/api/logs')).status, 503);
});

test('an unwritable log database does not take the existing conversation or settings offline', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-logs-api-'));
  // A directory at the database path reproduces an actual open failure without stubbing the collector.
  mkdirSync(join(directory, 'operation-logs.sqlite'));
  const effects = [], agents = new Map(), warnings = [];
  const noop = () => () => {};
  let registered;
  const server = createServer((req, res) => registered.handler(req, res));
  const { port, createConnection } = await listen(t, server);
  const fetch = !createConnection ? globalThis.fetch : async (url, options) => {
    const { text, status, headers } = await send(url, { ...options, createConnection });
    return new Response(text, { status, headers });
  };
  t.after(async () => {
    for (const dispose of effects.reverse()) await dispose();
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('jarvis-logs-api-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const ctx = {
    on: noop, agents, tools: { get: () => undefined }, agentPresets: {},
    llm: { resolveCallConfig: async () => ({}) }, logger: { info() {}, warn: value => warnings.push(value) },
    effect: callback => effects.push(callback()), sessionPersistence: { flush: async () => {} },
    connection: { requestRejection: () => undefined },
    webServer: { host: '127.0.0.1', port, register: route => { registered = route; return () => { registered = undefined; }; } },
    sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => agents.set(sessionId, {
        id: sessionId, cancel() {}, whenIdle: async () => {}, session: { snapshotEvents: () => [] },
        ctx: { on: noop, tools: { schemas: () => [], guard: noop }, systemPrompt: { section: noop } },
      }),
    },
  };
  await apply(ctx, { stateDir: directory, workspace: directory, systemManagement: false });
  const base = `http://127.0.0.1:${ctx.webServer.port}/jarvis/api`;
  const state = await (await fetch(base + '/state')).json();
  assert.equal(state.runtime, 'dsh'); assert.equal(agents.size, 1);
  const logs = await fetch(base + '/logs');
  assert.equal(logs.status, 503);
  assert.deepEqual(await logs.json(), { error: '运行日志暂不可用，请稍后重试' });
  const saved = await fetch(base + '/basic', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-jarvis-csrf': state.csrf },
    body: JSON.stringify({ revision: state.basic.revision, value: { assistantName: '仍可正常使用' } }) });
  assert.equal(saved.status, 200); assert.equal((await saved.json()).value.assistantName, '仍可正常使用');
  assert.deepEqual(warnings, ['运行日志暂不可用，原对话和任务服务继续运行']);
});

async function usageHost(t) {
  const logs=new OperationLogs({},{dataFile:':memory:'});
  await logs.start();
  clearTimeout(logs.timer);
  logs.timer=undefined;
  t.after(()=>logs.close());
  const binding={sessionId:'session',historyId:'history',organizationId:'sample',organizationName:'示例',
    role:'worker',refs:{workRef:'task',ticketId:'case'}};
  const record=(seq,type,data)=>assert.ok(logs.sessionEvent(binding,{seq,type,time:100+seq,data},false)?.inserted,logs.storageFailure);
  const pos={turn:0,step:1};
  const settle=(seq,usage)=>record(seq,'assistant/message',{...pos,usage,message:{
    source:{kind:'model',provider:'fixture',model:'test-model'},
    content:[{type:'text',text:'response-only password=private-value'}],
  }});
  record(0,'step/start',pos);
  settle(1,{inputTokens:4,cacheReadTokens:5,cacheWriteTokens:2,outputTokens:3,totalTokens:14,reasoningTokens:1});
  settle(2,{inputTokens:0,outputTokens:0,totalTokens:0});
  settle(3,undefined);
  record(4,'tool/call',{...pos,name:'read',callId:'call',arguments:'{"token":"private-value"}'});
  record(5,'step/end',pos);
  record(6,'turn/end',{turn:0,reason:{kind:'stop'}});
  return {logs,request:await host(t,logs),settle};
}

test('usage HTTP inherits login, origin, host, method, no-store and unexpected-error protections',async t=>{
  let calls=0;
  const logs={usage:()=>{calls++;throw Object.assign(new Error('private-database-path'),{statsVersion:99});}};
  const request=await host(t,logs);
  const path='/api/logs/usage';
  for (const [options,status] of [
    [{headers:{'x-test-login':''}},401],[{headers:{origin:'https://external.invalid'}},403],
    [{headers:{host:'external.invalid'}},403],[{headers:{'sec-fetch-site':'cross-site'}},403],
    ...['POST','PUT','DELETE'].map(method=>[{method,headers:{'x-jarvis-csrf':''}},403]),
    [{method:'POST'},405],[{method:'PUT'},405],[{method:'DELETE'},405],[{method:'HEAD'},405],
  ]) {
    const response=await request(path,options);
    assert.equal(response.status,status);
    assert.equal(response.headers['cache-control'],'no-store');
  }
  assert.equal((await (await host(t,logs,{}))(path)).status,503);
  assert.equal((await (await host(t,undefined))(path)).status,503);
  assert.equal((await request(path+'/1')).status,404);
  assert.equal(calls,0);
  const error=await request(path);
  assert.equal(calls,1);
  assert.equal(error.status,500);
  assert.equal(error.headers['cache-control'],'no-store');
  assert.deepEqual(error.value,{error:'服务暂时无法处理请求'});
});

test('usage HTTP returns genuine summaries, redacted entries and matching drill-down coverage without side effects',async t=>{
  const {request,logs}=await usageHost(t);
  const before=logs.store.changes();
  const list=await request('/api/logs');
  assert.equal(list.value.supportsModes,true);
  assert.equal(list.value.supportsTokenUsage,true);
  assert.equal(list.value.total,7);
  assert.doesNotMatch(list.text,/private-value/);
  for (const row of list.value.items) {
    const detail=await request('/api/logs/'+row.id);
    assert.equal(detail.status,200);
    assert.equal(detail.headers['cache-control'],'no-store');
    assert.doesNotMatch(detail.text,/private-value/);
    assert.deepEqual(detail.value.modelUsage,row.modelUsage);
    if (row.event==='tool/call'||row.event==='turn/end') assert.equal(Object.hasOwn(row,'modelUsage'),false);
    else {
      assert.equal(row.modelUsage.durationMs,5);
      assert.equal(row.modelUsage.stage,'worker');
      assert.equal(row.modelUsage.model,'test-model');
      if (row.event.startsWith('step/')) assert.equal(row.modelUsage.usageStatus,'partial');
    }
  }
  const base=await request('/api/logs/usage');
  assert.equal(base.status,200);
  assert.equal(base.headers['cache-control'],'no-store');
  assert.equal(base.value.groupBy,'work');
  assert.equal(base.value.sort,'tokens_desc');
  assert.equal(base.value.total,1);
  assert.equal(base.value.sourceGaps,0);
  assert.deepEqual(base.value.coverage,list.value.coverage);
  assert.deepEqual(base.value.summary,{totalGroups:1,verifiedTotalTokens:14,verifiedInputTokens:4,verifiedCacheReadTokens:5,
    verifiedOutputTokens:3,countedRequests:2,missingRequests:1,unverifiedRequests:0,sharedRequests:0});
  assert.equal(base.value.items[0].usageStatus,'partial');
  assert.equal(base.value.items[0].complete,false);
  assert.doesNotMatch(base.text,/response-only|private-value|arguments|sessionEvent|password/);
  const filtered=await request('/api/logs/usage?groupBy=request&organization=sample&role=worker&level=info&stage=worker'+
    '&sessionId=session&historyId=history&turn=0&step=1&workRef=task&ticketId=case&trace=work%3Asample%3Atask'+
    '&minTokens=0&limit=200&q=response-only');
  assert.equal(filtered.status,200);
  assert.deepEqual(filtered.value.items.map(row=>row.usageStatus),['verified','zero']);
  assert.deepEqual(filtered.value.items[0].usage,{inputTokens:4,cacheReadTokens:5,cacheWriteTokens:2,
    outputTokens:3,reasoningTokens:1,totalTokens:14});
  assert.equal(filtered.value.items[0].latestId,2);
  assert.equal(filtered.value.items[0].durationMs,5);
  assert.equal(filtered.value.items[0].complete,true);
  assert.deepEqual(Object.keys(filtered.value.items[0]).sort(),[
    'key','latestId','latestAt','organizationId','organizationName','sessionId','historyId','workRef','workOrganizationId',
    'ticketId','role','stage','turn','step','title','model','provider','durationMs','usage','usageStatus','countedRequests',
    'missingRequests','unverifiedRequests','sharedRequests','duplicateRequests','complete',
  ].sort());
  assert.doesNotMatch(filtered.text,/response-only|private-value/);
  assert.equal(logs.store.changes(),before);
});

test('usage HTTP strictly validates every parameter and distinguishes bad cursors from version or filter conflicts',async t=>{
  const {request,settle}=await usageHost(t);
  const endpoint='/api/logs/usage?';
  for (const bad of ['extra=1','mode=all','before=1','sort=desc','groupBy=turn','groupBy=','stage=tool','stage=toString',
    'level=bad','minTokens=-1','minTokens=1.0','minTokens=1e3','minTokens=01','minTokens=9007199254740992',
    'turn=-1','turn=NaN','step=+2','step=2.5','step=9007199254740992','limit=0','limit=201','limit=2a',
    'organization=%00','sessionId=%09','workRef=','historyId='+'x'.repeat(501),'q='+'x'.repeat(1001),
    'cursor=','cursor=garbage','cursor=W10','cursor=ZmFrZQ']) {
    const response=await request(endpoint+bad);
    assert.equal(response.status,400,bad.slice(0,30));
    assert.equal(response.headers['cache-control'],'no-store');
    assert.equal(typeof response.value.error,'string');
  }
  const params={groupBy:'request',sort:'recent',minTokens:'0',stage:'worker',organization:'sample',role:'worker',
    level:'info',q:'test',trace:'trace',historyId:'history',sessionId:'session',workRef:'task',ticketId:'case',
    turn:'0',step:'1',limit:'1'};
  const first=await request(endpoint+'groupBy=request&limit=1');
  const cursor=first.value.nextCursor;
  assert.ok(cursor);
  for (const [key,value] of Object.entries({...params,cursor})) {
    const duplicate=new URLSearchParams([[key,value],[key,value]]);
    assert.equal((await request(endpoint+duplicate)).status,400,key);
  }
  const next=endpoint+'groupBy=request&limit=1&cursor='+encodeURIComponent(cursor);
  const second=await request(next);
  assert.equal(second.status,200);
  assert.equal(second.value.statsVersion,first.value.statsVersion);
  assert.equal(second.value.items[0].usageStatus,'zero');
  for (const suffix of ['&stage=worker','&minTokens=0','&sort=recent','&q=another']) {
    const response=await request(next+suffix);
    assert.equal(response.status,409);
    assert.equal(response.value.statsVersion,first.value.statsVersion);
  }
  settle(7,{inputTokens:10,outputTokens:10,totalTokens:20});
  const stale=await request(next);
  const fresh=await request(endpoint+'groupBy=request&limit=1');
  assert.equal(stale.status,409);
  assert.equal(stale.headers['cache-control'],'no-store');
  assert.ok(stale.value.statsVersion>first.value.statsVersion);
  assert.equal(stale.value.statsVersion,fresh.value.statsVersion);
  assert.equal(fresh.value.items[0].usage.totalTokens,20);
});

test('usage HTTP rejects non-string fingerprints, malformed group keys and altered rank anchors before paging',async t=>{
  const {request}=await usageHost(t);
  for (const sort of ['tokens_desc','recent']) {
    const url='/api/logs/usage?groupBy=request&limit=1&sort='+sort;
    const first=await request(url);
    const token=first.value.nextCursor;
    const parts=JSON.parse(Buffer.from(token,'base64url').toString());
    assert.equal((await request(url+'&cursor='+token)).status,200);
    for (const [position,value] of [
      [0,String(parts[0])],[1,[parts[1]]],[1,{}],[2,[parts[2]]],[2,parts[2]===null?0:null],
      [2,parts[2]===20?21:20],[3,parts[3]+10],[4,['history',1]],[4,'not-json'],[4,'[]'],
      [4,'[{}]'],[4,'["history","1"]'],[4,'["history",1,2]'],[4,'["history",999]'],
    ]) {
      const edited=[...parts];
      edited[position]=value;
      const cursor=Buffer.from(JSON.stringify(edited)).toString('base64url');
      const response=await request(url+'&cursor='+cursor);
      assert.equal(response.status,400,JSON.stringify([sort,position,value]));
      assert.deepEqual(Object.keys(response.value),['error']);
    }
    const other=await request(url.replace('groupBy=request','groupBy=stage')+'&cursor='+token);
    assert.equal(other.status,409);
    assert.equal(other.value.statsVersion,first.value.statsVersion);
  }
});

test('usage and list coverage do not expose file paths in live, retained or storage errors',async t=>{
  const {logs,request}=await usageHost(t);
  logs.mark('sample','记录','partial',"ENOENT: no such file, open '/internal-needle/log directory/sample.sqlite'");
  logs.mark('sample2','记录','partial',String.raw`EACCES: denied C:\folder-needle\test file\sample.sqlite`);
  logs.mark('sample3','记录','partial',String.raw`EPERM: access \\server-needle\share\test.txt`);
  logs.mark('sample4','记录','partial',"ENOENT: no such file, open 'filename-needle.txt'");
  logs.mark('sample5','记录','partial','Could not open relative-needle.sqlite-wal');
  logs.store.gap('missing',{reason:'Read failed in file:///gap-needle/secret/record.json'});
  logs.storageFailure='read failed at %2Fstorage-needle%2Ftest.db';
  for (const url of ['/api/logs','/api/logs/usage']) {
    const page=await request(url);
    assert.equal(page.status,200);
    const sources=page.value.coverage.sources;
    assert.doesNotMatch(JSON.stringify(sources),/needle|\.sqlite|\.db|\.txt|file:|\\\\/);
    for (const id of ['sample','sample2','sample3','sample4','sample5','source-gaps','index']) {
      const row=sources.find(r=>r.id===id);
      assert.equal(row.status,'partial');
      assert.match(row.detail,/暂时无法读取/);
    }
    assert.match(sources.find(r=>r.id==='sample').detail,/ENOENT/);
  }
});

test('usage and list coverage suppress SQLite errors and arbitrary internal exceptions without a path',async t=>{
  const {logs,request}=await usageHost(t);
  logs.mark('sample','记录','partial','SQLITE_ERROR: no such table: private_needle');
  logs.mark('sample2','记录','partial','Error: internal-needle at Object.read (line 16)');
  logs.mark('sample3','记录','partial','ERR_SQLITE_ERROR: near "private_needle": syntax error');
  logs.store.gap('unreadable',{reason:'no such column: private_needle'});
  logs.storageFailure='database-needle: a low-level failure without an error code';
  for (const url of ['/api/logs','/api/logs/usage']) {
    const page=await request(url);
    assert.equal(page.status,200);
    const sources=page.value.coverage.sources;
    assert.doesNotMatch(JSON.stringify(sources),/needle|SQLITE|syntax error|no such|Object\.read|line 16/i);
    for (const id of ['sample','sample2','sample3','source-gaps','index']) {
      const row=sources.find(r=>r.id===id);
      assert.equal(row.status,'partial');
      assert.match(row.detail,/暂时无法读取|暂时不可用/);
    }
  }
  logs.sources.daily=()=>{throw new Error('arbitrary-needle')};
  await logs.refresh();
  const live=await request('/api/logs/usage');
  assert.doesNotMatch(JSON.stringify(live.value.coverage),/needle/);
  assert.equal(live.value.coverage.sources.find(row=>row.id==='jarvis').status,'partial');
});

test('usage and list coverage allow only known historical gap reasons, without appending raw diagnostics',async t=>{
  const {logs,request}=await usageHost(t);
  const safe='会话历史倒退或内容变化，旧记录仍可查看。';
  const check=async expected=>{
    for (const url of ['/api/logs','/api/logs/usage']) {
      const page=await request(url);
      assert.equal(page.status,200);
      const gaps=page.value.coverage.sources.find(row=>row.id==='source-gaps');
      assert.equal(gaps.status,'partial');
      assert.ok(gaps.detail.includes(expected));
      assert.match(gaps.detail,/暂时无法读取/);
      assert.doesNotMatch(gaps.detail,/transaction|database|malformed|needle|内部异常/i);
    }
  };
  logs.store.gap('safe',{reason:safe});
  logs.store.gap('first',{reason:'cannot start a transaction within a transaction'});
  logs.store.gap('second',{reason:'database disk image is malformed'});
  await check(safe);
  const lifecycle='生命周期记录在字节 42 无法解析或身份不符，已跳过该行。';
  logs.store.gap('life',{provenance:'gap',source:'lifecycle.jsonl',byteOffset:42,reason:lifecycle});
  logs.store.gap('suffix',{reason:safe+'内部异常 needle'});
  logs.store.gap('unknown',{reason:'arbitrary needle'});
  await check(lifecycle);
  logs.store.db.prepare('INSERT INTO gaps VALUES (?,?)').run('legacy-text','database disk image is malformed');
  await check('有 7 处');
});

test('list and usage hide uncategorized runtime exceptions and retained diagnostics, even after equal-rank merges', async t => {
  const { logs, request } = await usageHost(t);
  const messages = ['cannot start a transaction within a transaction', 'database disk image is malformed',
    'unexpected reader detail with hidden marker'];
  const fallback = '部分日志暂时无法读取，请稍后刷新。';
  for (const [index, text] of messages.entries()) {
    logs.mark('live-' + index, '示例', 'partial', text);
    logs.store.gap('history-' + index, { reason: text });
    logs.mark('mixed', '示例', 'partial', text);
  }
  const safe = '会话历史倒退或内容变化，旧记录仍可查看。';
  logs.mark('mixed', '示例', 'partial', safe);
  logs.mark('suffix', '示例', 'partial', safe + '额外的内部信息');
  for (const url of ['/api/logs', '/api/logs/usage']) {
    const page = await request(url);
    assert.equal(page.status, 200);
    assert.equal(page.headers['cache-control'], 'no-store');
    const sources = page.value.coverage.sources;
    const detail = id => sources.find(item => item.id === id).detail;
    for (const [index, text] of messages.entries()) {
      assert.equal(detail('live-' + index), fallback);
      assert.ok(!page.text.includes(text));
    }
    assert.equal(detail('mixed'), fallback + ' ' + safe);
    assert.equal(detail('suffix'), fallback);
    assert.ok(detail('source-gaps').includes(fallback));
  }
});

test('timeline HTTP validates a single trace and keeps the existing read protections',async t=>{
  const {logs,request}=await usageHost(t);
  const endpoint='/api/logs/timeline', path=endpoint+'?trace=work%3Asample%3Atask';
  const before=logs.store.changes();
  for (const [options,status] of [
    [{headers:{'x-test-login':''}},401],[{headers:{origin:'https://external.invalid'}},403],
    [{headers:{host:'external.invalid'}},403],[{headers:{'sec-fetch-site':'cross-site'}},403],
    ...['POST','PUT','DELETE','PATCH','HEAD'].map(method=>[{method},405]),
  ]) {
    const response=await request(path,options);
    assert.equal(response.status,status);
    assert.equal(response.headers['cache-control'],'no-store');
  }
  for (const params of ['','trace','trace=','trace=%20','trace=%00','trace=a%0Ab','trace=%7f','trace=%ff',
    'trace='+'a'.repeat(501),'trace=a&trace=b','trace=one&limit=1','other=value']) {
    const response=await request(endpoint+'?'+params);
    assert.equal(response.status,400,params);
    assert.equal(response.headers['cache-control'],'no-store');
  }
  for (const [client,url,status] of [[request,endpoint+'?trace=missing',404],[request,endpoint+'/1',404],
    [await host(t),path,503],[await host(t,logs,{}),path,503]]) {
    const response=await client(url);
    assert.equal(response.status,status);
    assert.equal(response.headers['cache-control'],'no-store');
  }
  const broken=await host(t,{timeline(){throw new Error('hidden /private-location/db.sqlite');}});
  const failure=await broken(path);
  assert.equal(failure.status,500);
  assert.equal(failure.headers['cache-control'],'no-store');
  assert.deepEqual(failure.value,{error:'服务暂时无法处理请求'});
  assert.equal(logs.store.changes(),before);
});

test('timeline HTTP returns the verified usage and safe coverage of the same archive without writes',async t=>{
  const {logs,request}=await usageHost(t);
  logs.mark('fixture','测试记录','partial',"ENOENT: open '/private-location/archive.sqlite'");
  logs.store.gap('missing',{reason:'file:///private-location/history.json'});
  const before=logs.store.changes();
  const page=await request('/api/logs/timeline?trace=work%3Asample%3Atask');
  assert.equal(page.status,200);
  assert.equal(page.headers['cache-control'],'no-store');
  assert.doesNotMatch(page.text,/private-location|private-value|sqlite|history\.json|sessionEvent|arguments/);
  assert.equal(page.value.traceId,'work:sample:task');
  assert.equal(page.value.status,'completed');
  assert.equal(page.value.totalDurationMs,6);
  assert.equal(page.value.health.openCommand,null);
  assert.equal(page.value.health.code,'completed');
  assert.deepEqual(page.value.breakdown,{verifiedTotalTokens:14,verifiedRequests:2,missingUsageRequests:1,
    toolMs:0,modelMs:1,handoffMs:0});
  assert.deepEqual(page.value.coverage,(await request('/api/logs')).value.coverage);
  assert.deepEqual(page.value.coverage,(await request('/api/logs/usage')).value.coverage);
  assert.equal(logs.store.changes(),before);
});

const artifactAt = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const digest = text => createHash('sha256').update(text).digest('hex');

async function artifactHost(t) {
  const rootDir = mkdtempSync(join(realpathSync(tmpdir()), 'logs-artifacts-'));
  const ids = ['root', 'dept-spec', 'dept-dev'], stores = {}, configs = {}, tickets = {}, calls = [];
  const trace = 'work:root:JW-sample', workRef = 'JW-sample';
  const logs = new OperationLogs({}, { dataFile: ':memory:' });
  await logs.start();
  clearTimeout(logs.timer);
  logs.timer = undefined;
  const save = id => stores[id].tickets.save(tickets[id]);
  for (const [i, id] of ids.entries()) {
    const stateDir = join(rootDir, 'instances', id, 'state'), workspace = join(rootDir, 'files', id);
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    configs[id] = { stateDir, workspace };
    stores[id] = new Store(join(stateDir, 'orchestrator.sqlite'));
    tickets[id] = { id: 'case-' + i, decisionId: 'decision-' + i, origin: { triggerId: 'trigger-' + i },
      title: '整理报告', execution: { directory: workspace }, inputs: [], undelivered: [], updatedAt: artifactAt(40),
      assignments: [{ id: 'round-' + i, state: 'running', startedAt: artifactAt(10) }] };
    save(id);
    for (const traceId of [trace, 'ticket:' + id + ':' + tickets[id].id]) {
      for (const [n, event] of ['step/start', 'step/end'].entries()) {
        logs.store.append({ at: artifactAt(10 + 30 * n), organizationId: id, organizationName: '部门' + i,
          event, level: 'info', role: 'worker', title: '执行', summary: '整理报告', traceId,
          refs: { ticketId: tickets[id].id }, detail: {} }, [traceId, i, n].join('-'));
      }
    }
  }
  const identity = { deploymentId: 'sample', principalId: 'user' }, at = artifactAt(0);
  const ledger = new GatewayLedger(join(configs.root.stateDir, 'jarvis-gateway.sqlite'), identity);
  t.after(async () => {
    ledger.close();
    for (const store of Object.values(stores)) store.close();
    await logs.close();
    assert.equal(dirname(resolve(rootDir)), realpathSync(tmpdir()));
    assert.ok(basename(rootDir).startsWith('logs-artifacts-'));
    rmSync(rootDir, { recursive: true, force: true });
  });
  ledger.enqueue({ id: 'cmd', workRef, triggerId: 'trigger-0', threadId: 'thread', operation: 'new', hash: 'hash',
    identity, receivedAt: at, summary: '整理报告', quote: '整理报告', references: [],
    origin: { conversationId: 'chat', userMessageId: 'msg', text: '整理报告', source: 'user', at } });
  ledger.settle('cmd', { commandId: 'cmd', payloadHash: 'hash', triggerId: 'trigger-0', outcome: 'applied', ticketId: tickets.root.id, at });
  function delegate(from, to, artifacts = []) {
    const parent = tickets[from], child = tickets[to], assignment = parent.assignments.at(-1);
    const request = { targetInstanceId: to, operation: 'submit', commandId: 'send-' + to, delegationId: 'link-' + to,
      parentTicketId: parent.id, parentAssignmentId: assignment.id, parentDecisionId: parent.decisionId };
    const parallelTarget = assignment.executionTargets?.includes(to) ? to : undefined;
    if (!parallelTarget) assignment.executionTarget = to;
    save(from);
    const outKey = parallelTarget ? key(parent.id, assignment.id, to) : key(parent.id, assignment.id);
    stores[from].set('process-delegation:out:' + outKey, { request, parallelTarget,
      snapshot: { delegationId: request.delegationId, parentTicketId: parent.id, parentAssignmentId: assignment.id,
        childInstanceId: to, ticketId: child.id, assignmentId: child.assignments.at(-1).id, status: 'running', receipts: {}, artifacts } });
    child.mandate = { basis: { via: 'delegation', delegation: { ...request, parentInstanceId: from } } };
    save(to);
  }
  const record = method => () => { calls.push(method); throw new Error(method); };
  const system = { rootDir, nodes: ids.map((id, i) => ({ id, parent: ids[i - 1] ?? null, name: '部门' + i })),
    management: record('management'), manager: { status: () => ({ instances: ids.map(instanceId => ({ instanceId, phase: 'stopped' })) }),
      instance: id => ({ config: configs[id] }), start: record('start'), wakeTarget: record('wakeTarget'), managementOwner: record('managementOwner'),
      state: record('state'), gateway: record('gateway'), management: record('manager.management') } };
  const tasks = new TaskVisibility({ system });
  const request = await host(t, logs, undefined, { system, tasks });
  const read = async (traceId = trace) => {
    const page = await request('/api/logs/timeline?trace=' + encodeURIComponent(traceId));
    assert.equal(page.status, 200);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.ok(!page.text.includes(rootDir));
    assert.deepEqual(calls, []);
    return Object.fromEntries(page.value.lanes.map(lane => [lane.organizationId, lane]));
  };
  const index = id => join(configs[id].stateDir, 'task-files.json');
  const versionPath = (id, item) => join(configs[id].stateDir, 'task-artifact-versions', digest(tickets[id].id),
    digest(item.assignmentId), item.version.sha256, item.path);
  const register = (id, data) => writeFileSync(index(id), JSON.stringify({ version: 1, tasks: {
    [tickets[id].id]: { workspace: configs[id].workspace, ...data }, unrelated: { artifacts: [{ path: 'unrelated.txt' }] },
  } }));
  return { read, request, logs, delegate, save, configs, tickets, stores, ledger, index, register, versionPath, tasks, system };
}

test('timeline HTTP reads registered files through verified delegations before rollup and retains earlier versions', async t => {
  const { read, request, logs, delegate, save, configs, tickets, stores, ledger, index, register, versionPath } = await artifactHost(t);
  const spec = 'dept-spec', dev = 'dept-dev', child = tickets[dev];
  tickets[spec].assignments[0].executionTargets = [dev, 'dept-review'];
  save(spec);
  child.assignments[0].report = { state: 'progress', at: artifactAt(35) };
  child.assignments.unshift({ id: 'first', state: 'ended', endedAt: artifactAt(20) });
  delegate('root', spec, [{ title: '无效记录' }]);
  delegate(spec, dev);
  writeFileSync(join(configs.root.workspace, 'notes.txt'), '说明');
  writeFileSync(join(configs[spec].workspace, 'preview.PNG'), '图片');
  register('root', { artifacts: [{ path: 'notes.txt', title: '  说明  ' }] });
  register(spec, { artifacts: [{ path: 'preview.PNG' }] });
  const contents = '# 报告', path = '输出/report.md', assignmentId = 'round-2', bundle = digest('bundle');
  const version = { path, sha256: digest(contents), size: Buffer.byteLength(contents), bundle };
  const prior = { path, assignmentId: 'first', version: { path, sha256: digest('old'), size: 3 } };
  const current = { path, assignmentId, version };
  for (const item of [prior, current]) {
    const file = versionPath(dev, item);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, item === current ? contents : 'old');
  }
  register(dev, { currentBundle: { assignmentId, bundle }, artifacts: [{ path }], versions: [
    prior, current, { ...current, version: { ...version, bundle: digest('replaced') } },
    { ...current, assignmentId: 'absent' },
  ] });
  const snapshot = () => [...Object.values(stores).map(store => store.db.prepare('SELECT value FROM ticket').all()),
    ledger.db.prepare('SELECT * FROM commands').all(), ...Object.keys(configs).map(id => readFileSync(index(id), 'utf8')), logs.store.changes()];
  const before = snapshot(), lanes = await read();
  assert.deepEqual(snapshot(), before);
  assert.equal(lanes.root.artifacts[0].title, '说明');
  assert.equal(lanes[spec].artifacts[0].kind, 'image');
  assert.equal(lanes[spec].artifacts[0].ext, 'png');
  for (const lane of Object.values(lanes)) {
    assert.deepEqual(lane.segments.flatMap(segment => segment.artifacts), lane.artifacts);
  }
  const prefix = '/jarvis/api/system/dept-dev/artifacts/case-2/';
  const suffix = encodeURIComponent('输出') + '/report.md';
  const url = prefix + '@version/round-2/' + bundle + '/' + suffix;
  const oldUrl = prefix + '@version/first/' + prior.version.sha256 + '/' + suffix;
  const files = lanes[dev].artifacts;
  assert.deepEqual(files.map(item => item.url).sort(), [oldUrl, url].sort());
  assert.equal(files.find(item => item.url === oldUrl).at, artifactAt(20));
  const expected = { url, downloadUrl: url + '?download=1', title: 'report.md', name: 'report.md', ext: 'md', kind: 'doc',
    size: version.size, at: artifactAt(35), organizationId: dev, ticketId: child.id, assignmentId };
  assert.deepEqual(files.find(item => item.url === url), expected);
  assert.deepEqual((await read('ticket:dept-dev:case-2'))[dev].artifacts, files);
  child.assignments.at(-1).execution = { disposition: 'waiting' };
  save(dev);
  assert.deepEqual((await read())[dev].artifacts, files);
  child.ended = { outcome: 'completed', at: artifactAt(40) };
  save(dev);
  assert.deepEqual((await read())[dev].artifacts, files);
  for (const [link, body] of [[lanes.root.artifacts[0].url, '说明'], [lanes[spec].artifacts[0].url, '图片'],
    [url, contents], [oldUrl, 'old'], [expected.downloadUrl, contents]]) {
    const response = await request(link.slice('/jarvis'.length));
    assert.equal(response.status, 200);
    assert.equal(response.text, body);
  }
  const artifact = (link, title) => ({ instanceId: dev, ticketId: child.id, url: link, downloadUrl: link + '?download=1', title });
  const unregistered = prefix + 'status.log', superseded = url.replace(bundle, digest('replaced'));
  writeFileSync(join(configs[dev].workspace, 'status.log'), '未登记');
  delegate(spec, dev, [artifact(url, '核对报告'), artifact(unregistered, '未登记文件'), artifact(superseded, '已替换文件'),
    artifact(prefix + '%2e%2e/extra.txt', '无效路径')]);
  const merged = (await read())[dev].artifacts;
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.find(item => item.url === url), { ...expected, title: '核对报告' });
  assert.deepEqual(merged.find(item => item.url === oldUrl), files.find(item => item.url === oldUrl));
  assert.equal(merged.some(item => item.url === superseded || item.url === unregistered), false);
  assert.equal((await request(unregistered.slice('/jarvis'.length))).status, 404);
  const registration = readFileSync(index(dev));
  rmSync(index(dev));
  assert.deepEqual((await read())[dev].artifacts, [], 'delegation cannot replace a missing file index');
  writeFileSync(index(dev), registration);
  child.mandate.basis.delegation.parentAssignmentId = 'wrong';
  save(dev);
  assert.deepEqual((await read())[dev].artifacts, []);
});

test('timeline keeps only the last published bundle of each earlier round, including all its files', async t => {
  const { read, request, register, tickets, versionPath, save } = await artifactHost(t);
  const id = 'dept-dev', task = tickets[id], trace = 'ticket:' + id + ':' + task.id;
  task.assignments.unshift({ id: 'first', state: 'ended', endedAt: artifactAt(20) });
  save(id);
  const versions = [];
  // TaskFiles appends each newly published set of files to the same history.
  function publish(assignmentId, contents) {
    const entries = Object.entries(contents).map(([path, text]) => ({ path, sha256: digest(text), size: Buffer.byteLength(text) }));
    const bundle = digest(JSON.stringify(entries.sort((a, b) => a.path.localeCompare(b.path))));
    for (const version of entries) {
      const item = { path: version.path, assignmentId, version: { ...version, bundle } };
      const file = versionPath(id, item);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents[item.path]);
      versions.push(item);
    }
    register(id, { versions, currentBundle: { assignmentId, bundle }, artifacts: entries.map(({ path }) => ({ path })) });
  }
  publish('first', { 'removed.log': '旧记录', 'report.md': '草稿' });
  publish('first', { 'notes.txt': '说明', 'report.md': '修订稿' });
  const prior = (await read(trace))[id].artifacts;
  assert.deepEqual(prior.map(item => item.name), ['notes.txt', 'report.md']);
  publish('round-2', { 'report.md': '终稿' });
  const [current, ...earlier] = (await read(trace))[id].artifacts;
  assert.equal(current.assignmentId, 'round-2');
  assert.deepEqual(earlier, prior);
  for (const [item, expected] of [[current, '终稿'], [earlier[0], '说明'], [earlier[1], '修订稿']]) {
    assert.equal((await request(item.url.slice('/jarvis'.length))).text, expected);
  }
});

test('timeline HTTP checks metadata on each poll while serving verifies immutable bytes', async t => {
  const { read, request, register, configs, tickets, versionPath, save } = await artifactHost(t);
  const id = 'dept-dev', task = tickets[id], trace = 'ticket:' + id + ':' + task.id;
  const path = 'report.md', assignmentId = task.assignments[0].id;
  const entry = { path, assignmentId, version: { path, sha256: digest('ok'), size: 2 } };
  const file = versionPath(id, entry);
  const url = '/api/system/dept-dev/artifacts/case-2/@version/round-2/' + entry.version.sha256 + '/' + path;
  register(id, { versions: [entry], artifacts: [{ path }] });
  const check = async (status, listed = status === 200) => {
    const lane = (await read(trace))[id];
    const expected = listed ? ['/jarvis' + url] : [];
    assert.deepEqual(lane.artifacts.map(item => item.url), expected);
    assert.deepEqual(lane.segments.flatMap(segment => segment.artifacts.map(item => item.url)), expected);
    assert.equal((await request(url)).status, status);
  };
  await check(404);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'ok');
  await check(200);
  task.execution = {};
  save(id);
  await check(409);
  task.execution.directory = configs.root.workspace;
  save(id);
  await check(409);
  task.execution.directory = configs[id].workspace;
  save(id);
  await check(200);
  writeFileSync(file, 'no');
  await check(409, true); // Same size is listed, but the download gate rejects the changed bytes.
  assert.equal((await request(url + '?download=1')).status, 409);
  writeFileSync(file, 'long');
  await check(409);
  rmSync(file);
  await check(404);
  mkdirSync(file);
  assert.deepEqual((await read(trace))[id].artifacts, []);
  renameSync(dirname(file), dirname(file) + '-previous');
  writeFileSync(join(configs[id].workspace, path), 'ok');
  symlinkSync(configs[id].workspace, dirname(file), 'junction');
  await check(409); // Correct bytes outside the immutable directory are not a version.
});

test('timeline bounds cold reads and never reads artifact contents, even on the first poll', async t => {
  const { configs, tickets, index, register, tasks, versionPath } = await artifactHost(t);
  const id = 'dept-dev', task = tickets[id], trace = 'ticket:' + id + ':' + task.id;
  const assignmentId = task.assignments[0].id, bundle = digest('reports');
  const versions = Array.from({ length: 100 }, (_, i) => {
    const path = 'report-' + i + '.md';
    const item = { path, assignmentId, version: { path, bundle, sha256: digest('ok'), size: 2 } };
    const file = versionPath(id, item);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'ok');
    return item;
  });
  register(id, { versions, currentBundle: { assignmentId, bundle } });
  const file = index(id), read = () => tasks.timelineArtifacts(trace).get(id) ?? [];
  const registry = readFileSync(file, 'utf8');
  const reads = t.mock.method(fs, 'readFileSync'), chunks = t.mock.method(fs, 'readSync');
  syncBuiltinESMExports();
  try {
    assert.equal(read().length, 100);
    assert.equal(chunks.mock.calls.length, 0);
    assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [file]);
    const limit = 4 * 1024 * 1024;
    writeFileSync(file, registry + ' '.repeat(limit + 1 - Buffer.byteLength(registry)));
    assert.deepEqual(read(), []);
    assert.equal(reads.mock.calls.length, 1, 'an oversized registry must be rejected before reading');
    writeFileSync(file, registry + ' '.repeat(limit - Buffer.byteLength(registry)));
    assert.equal(read().length, 100);
    assert.equal(reads.mock.calls.length, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const legacy = { path: 'notes.txt' };
  writeFileSync(join(configs[id].workspace, legacy.path), '说明');
  const invalid = Array.from({ length: 255 }, () => ({ path: '..' }));
  register(id, { artifacts: [...invalid, legacy, { path: 'report.md' }] });
  assert.deepEqual(read().map(item => item.name), [legacy.path]);
  register(id, { artifacts: [...invalid, {}, legacy] });
  assert.deepEqual(read(), []);
  // Versions are appended, so even long histories must include the latest report.
  register(id, { versions: [versions[0], ...invalid, versions[1]], currentBundle: { assignmentId, bundle } });
  assert.deepEqual(read().map(item => item.name), [versions[1].path]);
});

test('timeline HTTP verifies legacy file containment and preserves authorized original directories', async t => {
  const { read, request, register, configs, tickets, save } = await artifactHost(t);
  const id = 'dept-spec', task = tickets[id], trace = 'ticket:' + id + ':' + task.id;
  const { workspace } = configs[id], original = join(dirname(workspace), 'original'), path = 'report.md';
  mkdirSync(original);
  writeFileSync(join(original, path), '原始报告');
  mkdirSync(join(workspace, 'folder'));
  symlinkSync(original, join(workspace, 'moved'), 'junction');
  register(id, { artifacts: [{ path }, { path: 'folder' }, { path: 'moved/report.md' }] });
  assert.deepEqual((await read(trace))[id].artifacts, [], 'missing, directory and escaped file');
  const url = '/api/system/dept-spec/artifacts/case-1/report.md';
  assert.equal((await request(url)).status, 404);
  assert.equal((await request(url.replace(path, 'moved/report.md'))).status, 409);
  register(id, { workspace: original, artifacts: [{ path }] });
  assert.deepEqual((await read(trace))[id].artifacts, []);
  assert.equal((await request(url)).status, 409);
  task.execution.directory = original;
  save(id);
  assert.deepEqual((await read(trace))[id].artifacts.map(item => item.url), ['/jarvis' + url]);
  assert.equal((await request(url)).text, '原始报告');
  rmSync(join(original, path));
  assert.deepEqual((await read(trace))[id].artifacts, []);
});

test('timeline redacts absolute paths from registered and delegated titles before publishing', async t => {
  const { read, register, delegate, configs, tickets, tasks } = await artifactHost(t);
  const id = 'dept-spec', ticketId = tickets[id].id;
  const paths = ['Users', 'home', 'var', 'tmp', 'private', 'etc', 'opt', 'Volumes', 'folder']
    .map(root => '报告位于 /' + root + '/local-folder/report.md')
    .concat(['/dir/file', '</dir/file.md>', 'C:\\local-folder\\report.md', 'D:/local-folder/report.md', '\\\\server\\local-folder\\report.md']);
  paths.push('输出到/示例文件.md', '输出到/项目<甲>组/示例文档.md', '/ 临时文件.md');
  const prose = ['完成/取消/改期', 'Before/After 对比', '1/2', 'PR #55'];
  const entries = [...paths, ...prose].map((title, i) => ({ path: 'file-' + i + '.log', title }));
  for (const entry of entries) writeFileSync(join(configs[id].workspace, entry.path), '记录');
  const snapshots = entries.map(({ path, title }) => {
    const url = '/jarvis/api/system/' + id + '/artifacts/' + ticketId + '/' + path;
    return { instanceId: id, ticketId, title, url, downloadUrl: url + '?download=1' };
  });
  const names = entries.map((item, i) => i < paths.length ? item.path : item.title);
  async function verify() {
    assert.deepEqual(tasks.timelineArtifacts('work:root:JW-sample').get(id).map(item => item.title), names);
    const lane = (await read())[id];
    assert.deepEqual(lane.artifacts.map(item => item.title), names);
    assert.ok(lane.artifacts.every(item => item.kind === 'log'));
    assert.doesNotMatch(JSON.stringify(lane), /local-folder/);
  }
  delegate('root', id);
  register(id, { artifacts: entries });
  await verify();
  register(id, { artifacts: entries.map(({ path }) => ({ path })) });
  delegate('root', id, snapshots);
  await verify();
  const lane = { organizationId: id, segments: [{ kind: 'review' }] };
  attachTimelineArtifacts({ lanes: [lane] }, { [id]: snapshots.map(item => ({ ...item, organizationId: id })) });
  assert.deepEqual(lane.artifacts.map(item => item.title), names);
  assert.doesNotMatch(JSON.stringify(lane), /local-folder/);
});

test('timeline HTTP skips malformed local files, caps unique items and survives unavailable task records', async t => {
  const { read, index, register, logs, tasks, configs } = await artifactHost(t);
  const trace = 'ticket:dept-dev:case-2', dev = 'dept-dev';
  const empty = async () => {
    const lane = (await read(trace))[dev];
    assert.deepEqual(lane.artifacts, []);
    for (const segment of lane.segments) assert.deepEqual(segment.artifacts, []);
  };
  await empty();
  for (const corrupt of ['{', JSON.stringify({ version: 2, tasks: { 'case-2': { artifacts: [{ path: 'other.md' }] } } })]) {
    writeFileSync(index(dev), corrupt);
    await empty();
  }
  const path = 'report.md', assignmentId = 'round-2', version = { path, sha256: digest('ok'), size: 2 };
  register(dev, { artifacts: [{ path }], currentBundle: { assignmentId, bundle: digest('missing') } });
  await empty();
  const unsafe = ['.', '../bad', 'a/./b', 'a//b', 'a:b', 'a\\b', 'a\u0000b', 'a\u001fb', '/bad', 'bad/'];
  register(dev, { artifacts: [{ path }], versions: [
    { path, assignmentId: 'unknown', version },
    ...unsafe.map(path => ({ path, assignmentId, version: { ...version, path } })),
    ...[{ path: 'other.md' }, { sha256: 'bad' }, { size: -1 }, { size: 1.2 }, { bundle: 'bad' }]
      .map(changes => ({ path, assignmentId, version: { ...version, ...changes } })),
  ] });
  await empty();
  const entries = [{ path: 'report.JSON', title: '长'.repeat(300) },
    ...Array.from({ length: 110 }, (_, i) => ({ path: i + '.diff' }))];
  for (const item of entries) writeFileSync(join(configs[dev].workspace, item.path), '{}');
  register(dev, { artifacts: [null, entries[0]] });
  await empty();
  register(dev, { artifacts: [...unsafe.map(path => ({ path })), entries[0], ...entries] });
  const items = (await read(trace))[dev].artifacts;
  assert.deepEqual(tasks.timelineArtifacts(trace).get(dev), items);
  assert.equal(items.length, 100);
  assert.equal(new Set(items.map(item => item.url)).size, 100);
  assert.equal(items[0].kind, 'data');
  assert.equal(items[0].title.length, 240);
  assert.ok(items.slice(1).every(item => item.kind === 'code'));
  const request = await host(t, logs, undefined, { tasks: { timelineArtifacts() { throw new Error('private-error'); } } });
  const response = await request('/api/logs/timeline?trace=' + encodeURIComponent(trace));
  assert.equal(response.status, 200);
  assert.deepEqual(response.value.lanes[0].artifacts, []);
  assert.doesNotMatch(response.text, /private-error/);
});

test('timeline HTTP distinguishes legacy names from version URLs and requires a complete delegation identity', async t => {
  const { tickets, stores, delegate, register, configs, read, request, save } = await artifactHost(t);
  const id = 'dept-spec', root = tickets.root, child = tickets[id];
  const path = '@version/report.md';
  mkdirSync(join(configs[id].workspace, '@version'));
  writeFileSync(join(configs[id].workspace, path), '成果');
  register(id, { artifacts: [{ path }, { path: '@version/round/' + digest('alias') + '/report.md' }] });
  delegate('root', id);
  const { artifacts } = (await read())[id];
  assert.deepEqual(artifacts.map(file => file.url), ['/jarvis/api/system/dept-spec/artifacts/case-1/%40version/report.md']);
  assert.equal((await request(artifacts[0].url.slice('/jarvis'.length))).text, '成果');

  const out = 'process-delegation:out:' + key(root.id, root.assignments[0].id);
  const binding = stores.root.get(out);
  delete binding.request.delegationId;
  delete binding.snapshot.delegationId;
  delete child.mandate.basis.delegation.delegationId;
  stores.root.set(out, binding);
  save(id);
  assert.deepEqual((await read())[id].artifacts, []);

  delete root.decisionId;
  save('root');
  delegate('root', id);
  assert.deepEqual((await read())[id].artifacts, []);
});

test('only root work traces may use the legacy owner, and only for a verified work link', async t => {
  const { system, stores, ledger, register, delegate, configs } = await artifactHost(t);
  const runtime = { gateway: { service: () => ({ ledger }) }, ctx: { orchestrator: { store: stores.root } } };
  const tasks = new TaskVisibility({ runtime, system: { ...system, nodes: system.nodes.filter(node => node.id !== 'root') } });
  delegate('root', 'dept-spec');
  writeFileSync(join(configs.root.workspace, 'notes.md'), '说明');
  writeFileSync(join(configs['dept-spec'].workspace, 'preview.png'), '图片');
  register('root', { artifacts: [{ path: 'notes.md' }] });
  register('dept-spec', { artifacts: [{ path: 'preview.png' }] });
  const files = tasks.timelineArtifacts('work:root:JW-sample');
  assert.equal(files.get('root')[0].name, 'notes.md');
  assert.equal(files.get('dept-spec')[0].name, 'preview.png');
  for (const trace of ['work:dept-spec:JW-sample', 'work:root:JW-missing', 'work:root:invalid',
    'work:root:JW-sample:extra', 'ticket:root:case-0', 'ticket:../root:case-0', 'other:root:JW-sample']) {
    assert.equal(tasks.timelineArtifacts(trace).size, 0, trace);
  }
});

test('timeline attachment validates decoded paths, assigns every output once, and supports both map and object inputs', () => {
  const org = 'dept-spec', prefix = '/jarvis/api/system/' + org + '/artifacts/case-1/';
  const artifact = (name, at = null) => ({ url: prefix + name, title: name, organizationId: org, ticketId: 'case-1', at });
  const files = [artifact('one.md', artifactAt(4)), artifact('two.md', artifactAt(14)),
    artifact('three.md', artifactAt(21)), artifact('four.md')];
  const invalid = ['.', '..', 'x/%2e%2E/test', '%2f', '%5c', 'a%3ab', 'x//y', 'a%00b', '%7f', '%zz', 'x?y', 'x#y',
    'report%E2%80%A8part.md', 'report%E2%80%A9part.md']
    .map(name => artifact(name));
  for (const url of ['/other', prefix.replace(org, 'dept-dev') + 'other', prefix.replace('case-1', '%2e%2e') + 'other']) {
    invalid.push({ ...files[0], url });
  }
  for (const field of ['organizationId', 'ticketId']) {
    for (const value of [null, undefined, '', 'other']) invalid.push({ ...artifact('wrong.md'), [field]: value });
  }
  const all = [...invalid, ...files, files[0]];
  const segment = (kind, start, end) => ({ kind, startedAt: artifactAt(start), endedAt: artifactAt(end) });
  for (const [input, kinds, counts] of [
    [new Map([[org, all]]), ['work', 'review', 'work', 'wait_children'], [3, 0, 1, 0]],
    [{ [org]: all }, ['intake', 'review', 'wait_children'], [0, 4, 0]],
    [{ [org]: all }, ['wait_children', 'wait_children'], [0, 4]],
    [{ [org]: all }, [], []],
  ]) {
    const timeline = { lanes: [{ organizationId: org, segments: kinds.map((kind, i) => segment(kind, i * 20, i * 20 + 10)) },
      { organizationId: 'dept-dev', segments: [] }] };
    const [lane, absent] = attachTimelineArtifacts(timeline, input).lanes;
    assert.deepEqual(lane.artifacts.map(item => item.url), files.map(item => item.url));
    assert.deepEqual(lane.segments.map(item => item.artifacts.length), counts);
    assert.deepEqual(lane.segments.flatMap(item => item.artifacts.map(file => file.url)), kinds.length ? files.map(file => file.url) : []);
    assert.deepEqual(absent.artifacts, []);
  }
  const work = [segment('work', 0, 10), segment('work', 20, 60)];
  const timed = [artifact('near.md', artifactAt(16)), artifact('inside.md', artifactAt(22))];
  attachTimelineArtifacts({ lanes: [{ organizationId: org, segments: work }] }, { [org]: timed });
  assert.deepEqual(work[0].artifacts, []);
  assert.deepEqual(work[1].artifacts.map(file => file.url), timed.map(item => item.url));
});

test('timeline never publishes diagnostic codes, stack frames or relative filenames in public text',async t=>{
  const {logs,request}=await usageHost(t);
  const diagnostics=['ERR_SQLITE_ERROR: hidden-marker','database disk image is malformed','SQLITE_BUSY: hidden-marker',
    'no such column: hidden-marker','no such table: hidden-marker','at Object.read (hidden-marker:3:9)',
    'table a already exists','table r has no column named y','index hidden-marker not found',
    'view hidden-marker already exists','trigger hidden-marker already exists','column hidden-marker not found',
    'NOT NULL constraint failed','FOREIGN KEY constraint failed','CHECK constraint failed','constraint failed',
    'near "hidden-marker": syntax error','syntax error near hidden-marker','fixture-relative.2026',
    'Makefile','Dockerfile','package.json','file.part7','fixture-relative.csv','a/b.ext','ERR_OUT_OF_RANGE: hidden-marker','cannot start a transaction within a transaction'];
  for (const [index,summary] of diagnostics.entries()) {
    const traceId='trace-'+index;
    for (const [seq,event] of ['user/message','tool/result','tool/call'].entries())
      logs.store.append({at:new Date(Date.now()-100+seq).toISOString(),organizationId:'sample',organizationName:summary,
        role:'worker',level:seq===1?'error':'info',event,title:summary,summary,traceId,refs:{callId:'test'},detail:{}},traceId+'-'+seq);
    const page=await request('/api/logs/timeline?trace='+traceId);
    assert.equal(page.status,200);
    assert.ok(page.value.health.openCommand);
    assert.equal(page.value.health.errorCount,1);
    assert.ok(!page.text.includes(summary),summary);
    assert.doesNotMatch(page.text,/hidden-marker|fixture-relative|ERR_|SQLITE_|malformed|Object\.read/);
  }
});

test('timeline and trace titles hide SQLite identifiers, build files and Unicode filenames',async t=>{
  const {logs,request}=await usageHost(t);
  const diagnostics=['table "secret name" already exists',"index 'two words' already exists",
    'view [private details] already exists','trigger `private details` already exists','column "private id" is not unique',
    'table r has 1 columns but 2 values were supplied','cannot drop column "private field": PRIMARY KEY',
    'no such collation sequence: "private field"','no such module: "private field"',
    'wrong number of arguments to function "private function"()', '表格异常，table "a "" b" already exists',
    'Jenkinsfile','Containerfile','Rakefile','Vagrantfile','Gemfile','Podfile','Procfile','Justfile',
    'Brewfile','Caddyfile','资料.2026','name.2026','示例.备份','archive.資料','读入 résumé.2026'];
  for (const [index,summary] of diagnostics.entries()) {
    const traceId='work:sample:headline-'+index;
    for (const [seq,event] of ['user/message','tool/result','tool/call'].entries())
      logs.store.append({at:new Date(Date.now()-100+seq).toISOString(),organizationId:'sample',organizationName:summary,
        role:'worker',level:seq===1?'error':'info',event,title:summary,summary,traceId,refs:{callId:'test'},detail:{}},traceId+'-'+seq);
    const timeline=await request('/api/logs/timeline?trace='+traceId);
    assert.equal(timeline.status,200);
    assert.equal(timeline.value.title,'任务执行记录',summary);
    assert.equal(timeline.value.health.openCommand.summary,'正在执行命令',summary);
    assert.equal(timeline.value.health.errorCount,1);
    const [lane]=timeline.value.lanes;
    const labels=[timeline.value.health.reason,lane.organizationName,lane.currentAction,
      ...lane.segments.flatMap(s=>[s.summary,...s.milestones.map(m=>m.label),...s.errors.map(e=>e.summary)])];
    assert.ok(labels.every(label=>!label.includes(summary)),summary);
    const list=await request('/api/logs?trace='+traceId);
    assert.equal(list.status,200);
    const trace=list.value.traces.find(item=>item.traceId===traceId);
    assert.equal(trace.title,'任务执行记录',summary);
    assert.ok([trace.latestTitle,trace.latestSummary,trace.latestOrgName,trace.organizations[0].name,
      list.value.pipeline[0].lastTitle].every(label=>!label.includes(summary)),summary);
    assert.equal(list.value.items[0].summary,summary);
  }
});

test('trace title filtering covers ticket and matter overrides and preserves normal release numbers',async t=>{
  const {logs,request}=await usageHost(t);
  const traceId='work:sample:ticket-title', title='修复 table "private field" already exists';
  logs.store.append({at:new Date().toISOString(),organizationId:'sample',organizationName:'示例',
    role:'worker',level:'info',event:'core/ticket/snapshot',title:'收到任务',summary:'核对工单',
    traceId,refs:{ticketId:'ticket'},detail:{record:{id:'ticket',title}}},traceId);
  const read=async()=> (await request('/api/logs')).value.traces.find(item=>item.traceId===traceId);
  assert.equal((await read()).title,'任务执行记录');
  logs.matterLookup=()=>()=>({title:'资料.2026',matter:{id:'m',title:'运行 Jenkinsfile'}});
  const hidden=await read();
  assert.doesNotMatch(JSON.stringify(hidden),/private field|资料\.2026|Jenkinsfile/);
  const safe='发布 v2.1.3 后核对 12.5 秒的等待时间';
  logs.matterLookup=()=>()=>({title:safe,matter:{id:'m',title:safe}});
  const visible=await read();
  assert.equal(visible.title,safe);
  assert.equal(visible.matter.title,safe);
});
