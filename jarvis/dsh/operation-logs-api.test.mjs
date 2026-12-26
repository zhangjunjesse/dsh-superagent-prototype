import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { duplexPair } from 'node:stream';
import { createJarvisHandler, apply } from './index.mjs';
import { OperationLogs } from '../operation-logs/index.mjs';
import { UserError } from '../config.mjs';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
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

async function host(t, logs, connection = { requestRejection: req => req.headers['x-test-login'] === 'yes' ? undefined : 401 }) {
  const ctx = { webServer: { port: 0 }, connection };
  const runtime = { state: async () => ({ runtime: 'dsh', turns: [], active: null }) };
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'fixture-csrf', logs }));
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
