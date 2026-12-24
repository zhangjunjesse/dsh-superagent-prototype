import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { setTimeout as delay } from 'node:timers/promises';

test('verified deliverables remain openable and downloadable even when the assistant omits their links', async t => {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html',import.meta.url),'utf8'), {
    url:'http://127.0.0.1:4318/jarvis/', runScripts:'dangerously', pretendToBeVisual:true,
  });
  const w=dom.window; t.after(()=>w.close());
  const url='/jarvis/api/system/root/artifacts/ticket1/index.html';
  w.assistantIdentity={name:'贾维斯'};
  w.jarvis={ready:Promise.resolve(),state:{runtime:'dsh',model:{value:{endpoint:'configured'}},active:null,
    turns:[{id:'result',role:'assistant',source:'gateway',assistant:'小游戏已完成。',status:'complete',
      artifacts:[{title:'小游戏',url,downloadUrl:url+'?download=1'},
        {title:'invalid',url:'javascript:alert(1)',downloadUrl:'javascript:alert(1)'}]}]},url:path=>path};
  const script=w.document.createElement('script');script.textContent=readFileSync(new URL('./public/chat.js',import.meta.url),'utf8');w.document.body.append(script);
  await delay(20);
  const drawer = w.document.querySelector('.task-artifacts-drawer');
  assert.ok(drawer);
  assert.equal(drawer.open, false);
  const artifacts=w.document.querySelectorAll('.task-artifact');
  assert.equal(artifacts.length,1);
  const links=[...artifacts[0].querySelectorAll('a')];
  assert.deepEqual(links.map(link=>link.getAttribute('href')),[url,url+'?download=1']);
  assert.equal(links.every(link=>link.rel.includes('noopener')),true);
  assert.match(artifacts[0].textContent,/小游戏/);
});

test('a linked research notification keeps the matter anchor and only its verified research download', async t => {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'), {
    url: 'http://127.0.0.1:4318/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  t.after(() => w.close());
  const [research, other] = ['report.md', 'other.md'].map(name => '/jarvis/api/system/root/artifacts/ticket1/' + name);
  const turn = { id: 'notification:paired', role: 'assistant', source: 'gateway', status: 'complete', assistant: '已交付',
    matterSummary: { id: 'm-1', title: '复核', status: 'active' }, researchArtifactUrls: [research, 'javascript:alert(1)'],
    artifacts: [research, other, 'javascript:alert(1)'].map(url => ({ title: '报告', url, downloadUrl: url + '?download=1' })) };
  w.assistantIdentity = { name: '贾维斯' };
  w.jarvis = { ready: Promise.resolve(), state: { runtime: 'dsh', model: { value: { endpoint: 'configured' } },
    active: null, projectsMatters: true, turns: [turn] }, url: path => path };
  w.eval(readFileSync(new URL('./public/chat.js', import.meta.url), 'utf8'));
  await delay(20);
  assert.ok(w.document.querySelector('.matter-anchor-bar[data-open-matter-id="m-1"]'));
  const drawer = w.document.querySelector('.task-artifacts-drawer');
  assert.equal(drawer.dataset.turnId, turn.id);
  drawer.querySelector('summary').click();
  assert.ok(drawer.open);
  assert.deepEqual([...drawer.querySelectorAll('a')].map(a => a.getAttribute('href')), [research, research + '?download=1']);
});

test('Gateway notifications have no fake user bubble, recover by cursor, and bind a user-selected work reference', async t => {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html',import.meta.url),'utf8'),{
    url:'http://127.0.0.1:4318/jarvis/',runScripts:'dangerously',pretendToBeVisual:true,
  });
  const w = dom.window; t.after(() => w.close());
  const notification = {id:'notification:batch1',role:'assistant',source:'gateway',assistant:'需要你确认验收范围。',status:'complete',
    workRefs:[{workRef:'JW-one',questionId:'question-old',inactive:true},{workRef:'JW-one',questionId:'question-one'}]};
  const normal = {id:'user-turn-0001',user:'处理这个任务',assistant:'已经收到。',status:'complete',
    gatewayReceipts:[{workRef:'JW-one',commandId:'command-one',status:'queued'}]};
  const polled = []; let submitted;
  w.assistantIdentity = {name:'贾维斯'}; w.TextDecoder = TextDecoder;
  w.jarvis = { ready:Promise.resolve(),state:{runtime:'dsh',gateway:false,csrf:'fixture',model:{value:{endpoint:'fixture'}},turns:[normal],active:'notification:in-progress',activeSource:'background'},
    url:path=>path,api:async path=>{
      polled.push(path);
      return {items:[{cursor:8,turn:notification}],nextCursor:8,pending:0};
    } };
  w.fetch = async (_url,options)=>{
    submitted = JSON.parse(options.body);
    const turn = {id:submitted.id,user:submitted.text,selectedWorkRef:submitted.selectedWorkRef,selectedQuestionId:submitted.selectedQuestionId,assistant:'已收到你的回答。',status:'complete'};
    return new Response(JSON.stringify({type:'start',turn})+'\n'+JSON.stringify({type:'done',turn})+'\n');
  };
  const script = w.document.createElement('script'); script.textContent = readFileSync(new URL('./public/chat.js',import.meta.url),'utf8');
  w.document.body.append(script);
  const until = async check => { const end=Date.now()+2000; while(!check()) {if(Date.now()>end) throw new Error('UI condition timed out'); await delay(10);} };
  await until(()=>w.document.getElementById('thread').textContent.includes('验收范围'));
  assert.equal(w.document.querySelectorAll('.message.user').length,1);
  assert.equal(w.document.querySelectorAll('.message.jarvis').length,2);
  const reply = [...w.document.querySelectorAll('.work-reference')].find(node=>node.textContent.startsWith('回答问题'));
  assert.equal([...w.document.querySelectorAll('.work-reference')].filter(node=>node.textContent.startsWith('回答问题')).length,1);
  reply.click();
  assert.match(w.document.querySelector('.reply-context').textContent,/JW-one/);
  const input=w.document.getElementById('input'); input.value='按照原范围验收'; input.dispatchEvent(new w.Event('input'));
  assert.equal(w.document.getElementById('send-message').disabled,false,'background expression must yield to a user message');
  w.document.getElementById('composer').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  await until(()=>submitted);
  assert.equal(submitted.selectedWorkRef,'JW-one'); assert.equal(submitted.selectedQuestionId,'question-one');
  await until(()=>w.document.getElementById('stop-generation').hidden);
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await until(()=>polled.some(path=>path.includes('cursor=8')));
  assert.equal([...w.document.querySelectorAll('.message.jarvis')].filter(node=>node.textContent.includes('验收范围')).length,1);
});

test('a delayed notification poll cannot restore cleared history or consume its cursor', async t => {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html',import.meta.url),'utf8'),{
    url:'http://127.0.0.1:4318/jarvis/',runScripts:'dangerously',pretendToBeVisual:true,
  });
  const w = dom.window; t.after(() => w.close());
  let release, cleared = false; const polls = [];
  w.assistantIdentity = {name:'贾维斯'};
  w.jarvis = {ready:Promise.resolve(),state:{runtime:'dsh',gateway:true,csrf:'fixture',model:{value:{endpoint:'fixture'}},
    turns:[{id:'old-user',user:'old user',assistant:'old reply',status:'complete'}],active:null},url:path=>path,
    api:async(path,method)=>{
      if(method==='DELETE') {cleared=true; return {cleared:true};}
      polls.push(path);
      if(polls.length===1) return await new Promise(resolve=>{release=resolve;});
      return {items:[],nextCursor:0,pending:0};
    }};
  const script=w.document.createElement('script');script.textContent=readFileSync(new URL('./public/chat.js',import.meta.url),'utf8');w.document.body.append(script);
  const until=async check=>{const end=Date.now()+2000;while(!check()){if(Date.now()>end)throw new Error('UI condition timed out');await delay(10);}};
  await until(()=>release);
  w.document.getElementById('reset').click();w.document.getElementById('clear-confirm').click();
  await until(()=>cleared && w.document.querySelectorAll('.message').length===0);
  release({items:[{cursor:9,turn:{id:'notification:old',role:'assistant',source:'gateway',assistant:'旧结果',status:'complete'}}],nextCursor:9});
  await delay(20);
  assert.equal(w.document.querySelectorAll('.message').length,0);
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await until(()=>polls.length===2);
  assert.match(polls[1],/cursor=0/);
});

test('a question expires without a new notification and never retargets the user draft', async t => {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html',import.meta.url),'utf8'),{
    url:'http://127.0.0.1:4318/jarvis/',runScripts:'dangerously',pretendToBeVisual:true,
  });
  const w = dom.window; t.after(() => w.close());
  let questionId = 'question-one', polls = 0;
  w.assistantIdentity = {name:'贾维斯'};
  w.jarvis = {ready:Promise.resolve(),state:{runtime:'dsh',gateway:true,csrf:'fixture',model:{value:{endpoint:'fixture'}},active:null,
    turns:[{id:'question-notification',role:'assistant',source:'gateway',assistant:'请选择验收范围。',status:'complete',
      workRefs:[{workRef:'JW-one',questionId:'question-one'}]}]},url:path=>path,
    api:async()=>{polls++;return {items:[],nextCursor:7,pending:0,questionStates:[{workRef:'JW-one',questionId}]};}};
  const script=w.document.createElement('script');script.textContent=readFileSync(new URL('./public/chat.js',import.meta.url),'utf8');w.document.body.append(script);
  const until=async check=>{const end=Date.now()+2000;while(!check()){if(Date.now()>end)throw new Error('UI condition timed out');await delay(10);}};
  await until(()=>polls===1);
  w.document.querySelector('.work-reference').click();
  const input=w.document.getElementById('input');input.value='保留当前验收范围';input.dispatchEvent(new w.Event('input'));
  questionId='question-two';w.document.dispatchEvent(new w.Event('visibilitychange'));
  await until(()=>w.document.querySelector('.reply-context').hidden);
  assert.equal(w.document.querySelectorAll('.work-reference').length,0,'old question must not become a reply to the new question');
  assert.equal(input.value,'保留当前验收范围');
  assert.match(w.document.getElementById('chat-feedback').textContent,/问题状态已更新/);
  assert.match(w.document.getElementById('thread').textContent,/请选择验收范围/,'history remains visible');
});

test('failed background delivery exposes an explicit retry without sending a user message', async t => {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html',import.meta.url),'utf8'),{
    url:'http://127.0.0.1:4318/jarvis/',runScripts:'dangerously',pretendToBeVisual:true,
  });
  const w=dom.window;t.after(()=>w.close());let retryable=true;const requests=[];
  w.assistantIdentity={name:'贾维斯'};
  w.jarvis={ready:Promise.resolve(),state:{runtime:'dsh',gateway:true,model:{value:{endpoint:'fixture'}},turns:[],active:null},url:path=>path,
    api:async(path,method)=>{requests.push({path,method});if(method==='POST')retryable=false;
      return {items:[],nextCursor:0,notificationRetryable:retryable,questionStates:[]};}};
  const script=w.document.createElement('script');script.textContent=readFileSync(new URL('./public/chat.js',import.meta.url),'utf8');w.document.body.append(script);
  const until=async check=>{const end=Date.now()+2000;while(!check()){if(Date.now()>end)throw new Error('UI condition timed out');await delay(10);}};
  await until(()=>w.document.querySelector('.notification-status')?.hidden===false);
  const input=w.document.getElementById('input');input.value='还没发送的草稿';
  w.document.querySelector('.notification-status button').click();
  await until(()=>w.document.querySelector('.notification-status').hidden);
  assert.equal(requests.filter(item=>item.method==='POST').length,1);
  assert.equal(requests.find(item=>item.method==='POST').path,'/api/notifications/retry');
  assert.equal(w.document.querySelectorAll('.message').length,0);
  assert.equal(input.value,'还没发送的草稿');
});

test('a still-running older DSH backend is not polled for an endpoint it does not declare', async t => {
  const dom=new JSDOM(readFileSync(new URL('./public/index.html',import.meta.url),'utf8'),{
    url:'http://127.0.0.1:4318/jarvis/',runScripts:'dangerously',pretendToBeVisual:true,
  });
  const w=dom.window;t.after(()=>w.close());let calls=0;
  w.assistantIdentity={name:'贾维斯'};
  w.jarvis={ready:Promise.resolve(),state:{runtime:'dsh',model:{value:{endpoint:'configured'}},turns:[],active:null},url:path=>path,
    api:async()=>{calls++;throw new Error('未找到此页面');}};
  const script=w.document.createElement('script');script.textContent=readFileSync(new URL('./public/chat.js',import.meta.url),'utf8');w.document.body.append(script);
  await delay(20);w.document.dispatchEvent(new w.Event('visibilitychange'));await delay(20);
  const input=w.document.getElementById('input');input.value='原会话继续';input.dispatchEvent(new w.Event('input'));
  assert.equal(calls,0);
  assert.equal(w.document.getElementById('send-message').disabled,false);
});

test('25 verified artifacts render once on the latest turn inside a default-collapsed drawer that keeps open state across updates', async t => {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'), {
    url: 'http://127.0.0.1:4318/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  const w = dom.window; t.after(() => w.close());
  const artifacts = Array.from({ length: 25 }, (_, i) => {
    const url = `/jarvis/api/system/unit-dev/artifacts/ticket-1/file-${i + 1}.md`;
    return { title: `交付文件 ${i + 1}`, url, downloadUrl: `${url}?download=1` };
  });
  let polls = 0;
  w.assistantIdentity = { name: '贾维斯' };
  w.jarvis = {
    ready: Promise.resolve(),
    state: {
      runtime: 'dsh', gateway: true, model: { value: { endpoint: 'configured' } }, active: null,
      turns: [
        { id: 't1', role: 'user', user: '第一步', assistant: '收到', status: 'complete', workRefs: [{ workRef: 'JW-many' }], artifacts },
        { id: 't2', role: 'assistant', source: 'gateway', assistant: '全部阶段已完成', status: 'complete', workRefs: [{ workRef: 'JW-many' }], artifacts },
      ],
    },
    url: path => path,
    api: async path => {
      if (path.startsWith('/api/notifications')) {
        polls++;
        if (polls === 2) {
          return { items: [{ cursor: 2, turn: { id: 'notification:other', role: 'assistant', source: 'gateway', assistant: '另一条无关提醒', status: 'complete' } }], nextCursor: 2, pending: 0, questionStates: [] };
        }
        return { items: [], nextCursor: 1, pending: 0, questionStates: [] };
      }
      return {};
    },
  };
  const script = w.document.createElement('script'); script.textContent = readFileSync(new URL('./public/chat.js', import.meta.url), 'utf8');
  w.document.body.append(script);
  const until = async check => { const end = Date.now() + 2000; while (!check()) { if (Date.now() > end) throw new Error('UI condition timed out'); await delay(10); } };
  await until(() => polls >= 1 && w.document.querySelectorAll('.task-artifacts-drawer').length === 1);
  const drawer = w.document.querySelector('.task-artifacts-drawer');
  assert.equal(drawer.closest('.message'), w.document.querySelectorAll('.message.jarvis')[1]);
  assert.equal(drawer.open, false);
  assert.match(drawer.querySelector('.task-artifacts-summary').textContent, /25/);
  assert.equal(w.document.querySelectorAll('.task-artifact').length, 25);

  drawer.open = true;
  drawer.dispatchEvent(new w.Event('toggle'));
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await until(() => w.document.getElementById('thread').textContent.includes('另一条无关提醒'));
  assert.equal(w.document.querySelectorAll('.task-artifacts-drawer').length, 1);
  assert.equal(w.document.querySelector('.task-artifacts-drawer').open, true);
});

async function matterChat(t) {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'), {
    url: 'http://example.invalid/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  const w = dom.window;
  t.after(() => w.close());
  w.assistantIdentity = { name: '贾维斯' };
  w.TextDecoder = TextDecoder;
  w.matchMedia = () => ({ matches: false });
  const binding = { conversationId: 'conv', generation: 4, dshSessionId: 'session', status: 'ready' };
  const turns = [{ id: 'daily-turn', source: 'user', user: '处理旧工单', assistant: '已提交', status: 'complete',
    gatewayReceipts: [{ workRef: 'JW-old', commandId: 'command-submitted', status: 'queued' }] }];
  w.jarvis = { ready: Promise.resolve(), state: { contextTags: true, runtime: 'dsh', model: { value: { endpoint: 'fixture' } },
    turns, active: null, binding, csrf: 'fixture' }, url: path => path, api: async () => ({}) };
  const sent = [];
  w.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    sent.push(payload);
    const turn = { ...payload, user: payload.text, assistant: '好的', status: 'complete' };
    return new Response(JSON.stringify({ type: 'start', turn }) + '\n' + JSON.stringify({ type: 'done', turn }) + '\n');
  };
  for (const name of ['projects-matters', 'context-tags', 'chat']) {
    const script = w.document.createElement('script');
    script.textContent = readFileSync(new URL('./public/' + name + '.js', import.meta.url), 'utf8');
    w.document.body.append(script);
  }
  await delay(0);
  return { w, sent, pm: w.jarvisProjectsMatters };
}

test('returning a terminal matter for revision replaces unrelated selections and never carries an old question', async t => {
  const { w, sent, pm } = await matterChat(t);
  w.document.querySelector('.work-reference').click();
  assert.match(w.document.querySelector('.reply-context').textContent, /JW-old/);
  const matter = { id: 'm-100000000001', title: '新事项', activeWorkRef: 'JW-new', activeWorkCanSubmit: false, activeQuestionId: 'answered' };
  pm.openInMainChatWithTag(matter, '打回修改：', { bindWork: true });
  assert.match(w.document.querySelector('.reply-context').textContent, /JW-new/);
  w.document.getElementById('input').value += '补充测试';
  w.document.getElementById('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await delay(0);
  assert.equal(sent[0].selectedWorkRef, 'JW-new');
  assert.equal(sent[0].selectedQuestionId, undefined);
  assert.deepEqual(sent[0].contextTagIds, ['matter:' + matter.id]);
});

test('opening an unbound matter clears unrelated explicit and automatic reply targets', async t => {
  const { w, sent, pm } = await matterChat(t);
  w.document.querySelector('.work-reference').click();
  pm.openInMainChatWithTag({ id: 'm-100000000001', title: '新事项' }, '请继续');
  w.document.getElementById('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await delay(0);
  assert.equal(sent[0].selectedWorkRef, undefined);
  assert.equal(sent[0].cancelReplyContext, true);
});

test('out-of-order matter PUT and GET snapshots cannot roll back decisions, work availability or the CAS revision', async t => {
  const { w, pm } = await matterChat(t);
  const snapshot = (revision, canSubmit) => ({ revision, projects: [], matters: [{ id: 'm-cat', title: '已登记事项',
    status: 'active', activeWorkRef: 'JW-test', activeWorkCanSubmit: canSubmit, workRefs: ['JW-test'], involvement: 'auto',
    timeline: [], decisions: revision >= 3 ? [{ title: '已确认', chosen: '推进' }] : [] }] });
  w.jarvis.state.projectsMatters = true;
  w.jarvis.api = async () => snapshot(1, true);
  await pm.refresh({ force: true });
  const pending = Promise.withResolvers();
  w.jarvis.api = async (_path, method) => method === 'PUT' ? pending.promise : snapshot(3, false);
  const mutation = pm.sendMutation('/api/projects-matters/matters', { action: 'update', id: 'm-cat', pinned: true });
  await pm.refresh({ force: true });
  pending.resolve(snapshot(2, true));
  const result = await mutation;
  assert.equal(pm.getState().revision, 3);
  assert.equal(pm.getMatter('m-cat').decisions.length, 1);
  assert.equal(pm.getMatter('m-cat').activeWorkCanSubmit, false);
  assert.equal(result.stale, true, 'do not chain a chat action from a superseded save');
  const lateGet = Promise.withResolvers();
  w.jarvis.api = async (_path, method) => method === 'PUT' ? snapshot(4, false) : lateGet.promise;
  const refresh = pm.refresh({ force: true });
  await pm.sendMutation('/api/projects-matters/matters', { action: 'update', id: 'm-cat', pinned: false });
  lateGet.resolve(snapshot(4, true));
  await refresh;
  assert.equal(pm.getState().revision, 4);
  assert.equal(pm.getMatter('m-cat').activeWorkCanSubmit, false, 'a stale GET with the same revision must not replace fresh work data');
});

async function projectSyncPage(t, { cursor, turns, notifications } = {}) {
  const dom = new JSDOM(readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'), {
    url: 'http://example.invalid/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  const w = dom.window;
  t.after(() => w.close());
  w.matchMedia = () => ({ matches: false });
  w.TextDecoder = TextDecoder;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  const reads = [], polls = [], writes = [];
  const state = { runtime: 'dsh', gateway: true, projectsMatters: true, instance: { phase: 'running', canChat: true },
    model: { value: { endpoint: 'fixture' } }, active: null, turns: turns ?? [], notificationCursor: cursor };
  w.fetch = async (url, options) => {
    const path = String(url).slice('/jarvis/api/'.length);
    if (path === 'state') return Response.json(state);
    if (path.startsWith('notifications?')) {
      const from = Number(new URLSearchParams(path.split('?')[1]).get('cursor'));
      polls.push(from);
      return Response.json(await notifications?.(from, polls.length) ?? { items: [], nextCursor: from });
    }
    if (options.method === 'PUT') {
      writes.push(JSON.parse(options.body));
      return Response.json({ error: 'unexpected mutation' }, { status: 400 });
    }
    if (path === 'projects-matters') {
      const read = Promise.withResolvers();
      reads.push(read);
      options.signal.addEventListener('abort', () => read.reject(new Error('aborted')));
      return read.promise;
    }
    return Response.json({});
  };
  for (const name of ['identity', 'layout', 'projects-matters', 'project-hub', 'chat']) {
    const script = w.document.createElement('script');
    script.textContent = readFileSync(new URL('./public/' + name + '.js', import.meta.url), 'utf8');
    w.document.body.append(script);
  }
  await w.eval('jarvis.ready');
  w.projectHubUI.enter('#projects');
  await delay(10);
  const poll = async () => {
    w.document.dispatchEvent(new w.Event('visibilitychange'));
    await delay(15);
  };
  const finish = async (index, revision) => {
    reads[index].resolve(Response.json({ revision, projects: [], matters: [] }));
    await delay(10);
  };
  return { w, state, reads, writes, polls, poll, finish, pm: w.jarvisProjectsMatters };
}

test('project first load adopts the state cursor, rejects a late poll and coalesces real changes into one trailing read', async t => {
  const late = Promise.withResolvers();
  const page = await projectSyncPage(t, { cursor: 75, turns: [{ id: 'known', user: '已加载', assistant: '收到', status: 'complete' }],
    notifications: (_, call) => call === 1 ? late.promise : { items: [] } });
  const { w, state, reads, polls, poll, finish, pm } = page;
  assert.deepEqual(polls, [75]);
  assert.equal(reads.length, 1);
  assert.match(w.document.getElementById('ph-root').textContent, /正在同步/);
  await poll();
  assert.equal(reads.length, 1);
  state.turns.push({ id: 'new', user: '新事项', assistant: '已登记', status: 'complete' });
  state.notificationCursor = 81;
  await poll();
  late.resolve({ items: [{ turn: { id: 'known', user: '过期历史', assistant: '旧消息', status: 'complete' } }], nextCursor: 77 });
  await delay(10);
  await poll();
  assert.equal(polls.at(-1), 81);
  assert.doesNotMatch(w.document.getElementById('thread').textContent, /过期历史/);
  for (let i = 0; i < 4; ++i) w.document.dispatchEvent(new w.Event('jarvis:turn-completed'));
  assert.equal(reads.length, 1);
  await finish(0, 1);
  assert.equal(reads.length, 2);
  assert.equal(pm.getState().loaded, true);
  assert.doesNotMatch(w.document.getElementById('ph-root').textContent, /正在同步/);
  await finish(1, 2);
  await poll();
  assert.equal(reads.length, 2);
  assert.equal(pm.getState().revision, 2);
});

test('replayed pages without a state cursor leave project reads alone while new notifications refresh the list', async t => {
  const old = { id: 'seen', user: '历史内容', assistant: '收到', status: 'complete' };
  const fresh = { id: 'fresh', role: 'assistant', assistant: '新的后台反馈', status: 'complete' };
  const { w, reads, polls, poll, finish } = await projectSyncPage(t, { turns: [old],
    notifications: (from, call) => ({ items: [{ turn: call < 3 ? old : fresh }], nextCursor: from + 1 }) });
  await poll();
  await finish(0, 1);
  assert.equal(reads.length, 1, 'replays must not even queue a trailing refresh');
  await poll();
  assert.deepEqual(polls, [0, 1, 2]);
  assert.match(w.document.getElementById('thread').textContent, /新的后台反馈/);
  assert.equal(reads.length, 2);
  await finish(1, 2);
});

test('project hub replaces a failed initial load with retry and preserves the last list on refresh failure', async t => {
  const { w, reads, pm, finish } = await projectSyncPage(t);
  const root = w.document.getElementById('ph-root');
  reads[0].resolve(Response.json({ error: '暂时离线' }, { status: 503 }));
  await delay(10);
  assert.match(root.textContent, /暂时离线/);
  assert.doesNotMatch(root.textContent, /正在同步/);
  root.querySelector('#ph-sync-status button').click();
  assert.match(root.textContent, /正在同步/);
  await finish(1, 4);
  assert.equal(root.querySelector('#ph-sync-status'), null);
  const retry = pm.refresh({ force: true });
  reads[2].reject(new Error('读取失败'));
  await retry;
  assert.match(root.textContent, /仍显示上次的数据/);
  assert.equal(pm.getState().revision, 4);
  root.querySelector('#ph-sync-status button').click();
  await finish(3, 5);
  assert.equal(pm.getState().revision, 5);
  assert.equal(root.querySelector('#ph-sync-status'), null);
});

test('project refresh protects a focused draft across a pending response and rechecks once on blur', async t => {
  const { w, reads, finish } = await projectSyncPage(t);
  await finish(0, 1);
  const invalidate = () => w.document.dispatchEvent(new w.Event('jarvis:turn-completed'));
  invalidate();
  w.document.getElementById('pm-add-project-btn').click();
  const field = w.document.getElementById('pm-new-proj-name');
  field.value = '还未保存的名字';
  field.dispatchEvent(new w.Event('input'));
  field.focus();
  field.setSelectionRange(2, 4);
  invalidate(); invalidate();
  await finish(1, 2);
  assert.equal(reads.length, 2);
  assert.equal(w.document.activeElement, field);
  assert.equal(field.selectionStart, 2);
  field.blur();
  await delay(15);
  assert.equal(reads.length, 3);
  await finish(2, 3);
  assert.equal(w.document.getElementById(field.id).value, field.value);
});

test('project read deadline aborts a stalled fetch and releases the retry button', async t => {
  const { w, pm, finish } = await projectSyncPage(t);
  await finish(0, 1);
  const timeout = w.setTimeout;
  let expire;
  w.setTimeout = (fn, ms, ...args) => {
    if (ms !== 30000) return timeout(fn, ms, ...args);
    expire = fn;
    return 0;
  };
  const read = pm.refresh({ force: true });
  expire();
  assert.equal((await read).ok, false);
  assert.equal(pm.getState().loading, false);
  assert.match(w.document.getElementById('ph-sync-status').textContent, /读取项目与事项超时/);
  w.setTimeout = timeout;
  w.document.querySelector('#ph-sync-status button').click();
  await finish(2, 2);
  assert.equal(pm.getState().revision, 2);
});

test('instance invalidations while hidden cause one project read on the next visible transition', async t => {
  const { w, reads, finish } = await projectSyncPage(t);
  await finish(0, 1);
  let visibility = 'hidden';
  Object.defineProperty(w.document, 'visibilityState', { get: () => visibility });
  for (let i = 0; i < 3; i++) w.document.dispatchEvent(new w.Event('jarvis:instance-updated'));
  assert.equal(reads.length, 1);
  visibility = 'visible';
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  assert.equal(reads.length, 2);
  await finish(1, 2);
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await delay(225);
  assert.equal(reads.length, 2);
});

for (const [editor, field, save] of [
  ['sidebar', 'pm-edit-proj-name', 'pm-save-proj-btn'],
  ['sheet', 'pm-edit-title', 'pm-save-edit-btn'],
  ['modal', 'ph-pm-name', 'ph-pm-save'],
  ['drawer', 'ph-dr-title', 'ph-dr-save'],
]) test('an in-flight refresh cannot rebase an old ' + editor + ' draft over a concurrent edit', async t => {
  const { w, pm, reads, writes } = await projectSyncPage(t);
  const byId = id => w.document.getElementById(id);
  const snapshot = revision => ({ revision,
    projects: [{ id: 'p-alpha', name: '项目版本' + revision, mode: 'sj', groups: [], upstreamDeps: [], logs: [] }],
    matters: [{ id: 'm-alpha', title: '事项版本' + revision, projectId: 'p-alpha', status: 'active',
      workRefs: [], timeline: [], decisions: [], options: [], depIds: [] }] });
  reads[0].resolve(Response.json(snapshot(1)));
  await delay(10);
  const refresh = pm.refresh({ force: true });
  if (editor === 'sidebar') {
    w.document.querySelector('[data-project-tab="p-alpha"]').click();
    byId('pm-proj-settings-btn').click();
  } else if (editor === 'sheet') {
    pm.openMatter('m-alpha');
    byId('pm-sheet-edit-btn').click();
  } else if (editor === 'modal') {
    w.document.querySelector('[data-ph-inner-tab="about"]').click();
    byId('ph-edit-project-btn').click();
  } else {
    w.projectHubUI.enter('#projects/item/m-alpha');
  }
  const draft = byId(field);
  draft.focus();
  draft.value = '我的本地草稿';
  draft.dispatchEvent(new w.Event('input', { bubbles: true }));
  reads[1].resolve(Response.json(snapshot(2)));
  await refresh;
  assert.equal(pm.getState().revision, 2);
  assert.equal(byId(field).value, draft.value);
  byId(save).click();
  await delay(15);
  assert.deepEqual(writes, []);
  assert.equal(byId(field).value, '我的本地草稿');
  assert.match(byId('pm-toast').textContent + byId('ph-toast-host').textContent, /草稿已保留/);
});

for (const action of ['milestone', 'decision', 'accept', 'drawer', 'batch']) {
  test('stale ' + action + ' controls cannot act after a background change revokes delegated authority', async t => {
    const { w, pm, reads, writes } = await projectSyncPage(t);
    const d = w.document;
    const byId = id => d.getElementById(id);
    const snapshot = revision => ({ revision,
      projects: [{ id: 'p', name: '项目', mode: 'sj', groups: [], upstreamDeps: [], logs: [] }],
      matters: [{ id: 'm', title: '待处理', projectId: 'p', status: action === 'batch' ? 'plan' : 'attention',
        actionType: action === 'decision' ? 'decide' : 'accept', options: [{ id: 'opt', title: '执行' }],
        involvement: revision === 1 ? 'auto' : 'deep', autonomyGranted: revision === 1,
        targetMilestone: '方案设计', workRefs: [], timeline: [], decisions: [], depIds: [] }] });
    reads[0].resolve(Response.json(snapshot(1)));
    await delay(10);
    const pending = pm.refresh({ force: true });
    let buttons, field;
    if (action === 'batch') {
      if (!d.querySelector('.ph-row-check')) d.querySelector('.ph-module-head')?.click();
      d.querySelector('.ph-row-check').click();
      byId('ph-toggle-inline-capture').click();
      field = byId('ph-inline-title');
      buttons = [byId('ph-batch-dispatch')];
    } else if (action === 'drawer') {
      w.projectHubUI.enter('#projects/item/m');
      field = byId('ph-dr-title');
      buttons = [d.querySelector('.ph-decision-actions button'), byId('ph-dr-done'), byId('ph-dr-delete')];
    } else {
      pm.openMatter('m');
      byId('pm-sheet-edit-btn').click();
      field = byId('pm-edit-title');
      buttons = [action === 'milestone' ? d.querySelector('[data-milestone="更新生产"]')
        : action === 'decision' ? d.querySelector('[data-quick-confirm-idx="0"]') : byId('pm-accept-done-btn')];
    }
    field.focus();
    field.value = '尚未提交';
    field.dispatchEvent(new w.Event('input', { bubbles: true }));
    reads[1].resolve(Response.json(snapshot(2)));
    await pending;
    assert.equal(pm.getMatter('m').involvement, 'deep');
    for (const button of buttons) {
      assert.ok(button?.isConnected && !button.disabled, 'the stale card is still visible while typing');
      button.click();
      await delay(5);
      assert.equal(writes.length, 0);
      assert.match(byId('pm-toast').textContent + byId('ph-toast-host').textContent, /操作未执行/);
    }
    assert.equal(byId(field.id).value, '尚未提交');
  });
}
