import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createApp } from './server.mjs';
import { listenApp } from './http.test-helpers.mjs';

const publicRoot = new URL('./public/', import.meta.url);
const html = readFileSync(new URL('index.html', publicRoot), 'utf8');
const files = ['identity', 'layout', 'model-catalog', 'model-picker', 'capabilities', 'composition', 'organization-copy', 'settings', 'chat'];
const scripts = files.map(file => readFileSync(new URL(file + '.js', publicRoot), 'utf8'));
const legacyDraft = {version:1,nodes:[
  {id:'root',parent:null,kind:'root',name:'集团中枢',description:'统一接收目标，协调交付。',capabilities:'目标协调、结果交付',mode:'local',concurrency:3,depth:2,model:'follow',workspace:'',endpoint:'',credential:'',scope:'',redelegate:true,recovery:true,autostart:false},
  {id:'development',parent:'root',kind:'instance',name:'研发',description:'承接产品开发与代码审查。',capabilities:'开发、代码审查',mode:'local',concurrency:3,depth:1,model:'follow',workspace:'',endpoint:'',credential:'',scope:'',redelegate:true,recovery:true,autostart:false},
  {id:'quality',parent:'development',kind:'instance',name:'质量保障',description:'负责测试与交付质量检查。',capabilities:'测试、质量检查',mode:'local',concurrency:2,depth:0,model:'follow',workspace:'',endpoint:'',credential:'',scope:'',redelegate:false,recovery:true,autostart:false},
]};

async function until(predicate, label) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await delay(10);
  }
}

async function open(t, { hash = '', legacy = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-composition-settings-'));
  const app = createApp({ dataFile: join(directory, 'state.sqlite') });
  app.store.addTurn({ id: 'existing-conversation', user: '之前的工作目标', assistant: '已经保留的对话结果', status: 'complete', createdAt: '2026-11-14T00:00:00.000Z' });
  const { origin, fetch: request } = await listenApp(t, app);
  const dom = new JSDOM(html, { url: origin + '/' + hash, runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, document = w.document, errors = [], writes = [], dialogs = [];
  w.sessionStorage.setItem('superjarvis.composition.draft.v1',JSON.stringify(legacyDraft));
  const id = name => document.getElementById(name);
  if (legacy) {
    id('composition-page').remove();
    id('settings-nav-system').remove();
  }
  w.structuredClone = structuredClone;
  w.TextDecoder = TextDecoder;
  w.matchMedia = () => ({ matches: false });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};
  w.fetch = (url, options = {}) => {
    if (options.method && options.method !== 'GET') writes.push({ url: String(url), method: options.method });
    return request(new URL(url, origin), options);
  };
  for (const name of ['alert', 'confirm', 'prompt']) w[name] = message => { dialogs.push({ name, message }); return false; };
  w.addEventListener('error', event => { errors.push(String(event.error || event.message)); event.preventDefault(); });
  t.after(async () => {
    w.close();
    await app.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('jarvis-composition-settings-'));
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(errors, [], 'all settings and conversation scripts remain usable');
    assert.deepEqual(writes, [], 'system configuration drafts do not modify real settings or conversation state');
    assert.deepEqual(dialogs, [], 'settings guards use the existing inline controls');
  });
  for (const content of scripts) {
    const element = document.createElement('script'); element.textContent = content; document.body.append(element);
  }
  await until(() => id('thread').textContent.includes('已经保留的对话结果') && !id('settings-form').inert, 'initial page state');
  const visibleRoute = requested => {
    if (!requested) return id('settings-page').hidden && !id('conversation-page').hidden;
    if (id('settings-page').hidden) return false;
    if (requested === '#settings') return !id('basic-form').hidden;
    if (requested === '#settings/model') return !id('settings-form').hidden;
    if (requested === '#settings/system') return !id('composition-page').hidden && !!id('composition-page').querySelector('[data-current-instance]');
    return !id('capabilities-page').hidden && id('capabilities-page').dataset.route === requested;
  };
  const go = async requested => {
    w.location.hash = requested;
    await until(() => w.location.hash === requested && visibleRoute(requested), 'route ' + requested);
  };
  const button = (label, scope = id('composition-page')) => {
    const found = [...scope.querySelectorAll('button')].find(element => element.textContent.trim() === label);
    assert.ok(found, 'Expected button: ' + label);
    return found;
  };
  const input = (element, value) => {
    assert.ok(element, 'Expected an editable field'); element.value = value;
    element.dispatchEvent(new w.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const edit = name => input(id('unit-form').querySelector('[name="name"]'), name);
  const action = (name, instanceId, scope = id('composition-page')) => {
    const element = scope.querySelector(`[data-action="${name}"][data-id="${instanceId}"]`);
    assert.ok(element, `Expected action ${name} for ${instanceId}`);
    return element;
  };
  const current = instanceId => {
    assert.equal(id('composition-page').querySelector('[data-current-instance]').dataset.currentInstance, instanceId);
    assert.equal(id('composition-page').querySelector('[aria-label="组织层级"] [aria-current="location"]').dataset.id, instanceId);
  };
  const editDevelopment = () => {
    action('topology-toggle', 'development').click();
    action('enter-instance', 'development').click();
    current('development');
    action('edit', 'development').click();
  };
  const state = async () => (await request(origin + '/api/state')).json();
  if (hash==='#settings/system' && !legacy) await until(()=>visibleRoute(hash),'initial system settings');
  return { w, document, id, go, visibleRoute, button, input, edit, editDevelopment, action, current, state };
}

test('integrated system settings share the Jarvis frame and preserve conversation messages and the input draft', async t => {
  const ui = await open(t);
  const before = await ui.state();
  const messages = [...ui.id('thread').children];
  const content = ui.id('thread').textContent;
  ui.input(ui.id('input'), '系统设置期间保留的下一条消息');
  assert.equal(ui.id('composition-main').children.length, 0, 'the component waits for its settings route');
  ui.id('settings-open').click();
  await until(() => ui.visibleRoute('#settings'), 'basic settings');
  ui.id('settings-nav-system').click();
  await until(() => ui.visibleRoute('#settings/system'), 'integrated system settings');
  assert.equal(ui.w.location.hash, '#settings/system');
  assert.equal(ui.id('settings-page').getAttribute('aria-labelledby'), 'composition-title');
  assert.equal(ui.id('settings-nav-system').getAttribute('aria-current'), 'page');
  assert.equal(ui.document.title, '系统管理 · 贾维斯');
  assert.equal(ui.document.querySelectorAll('.settings-rail [aria-current="page"]').length, 1);
  assert.equal(ui.id('settings-form').hidden, true);
  assert.equal(ui.id('basic-form').hidden, true);
  ui.current('root');
  for (const view of ['children', 'workers', 'runtime', 'overview']) {
    ui.id('composition-page').querySelector(`[data-view="${view}"]`).click();
    ui.current('root');
    assert.equal(ui.w.location.hash, '#settings/system', 'component views do not replace the outer route');
  }
  ui.id('composition-main').querySelector('[data-action="topology-expand-all"]').click();
  ui.action('enter-instance', 'development').click();
  ui.action('enter-instance', 'quality').click();
  ui.current('quality');
  assert.equal(ui.w.location.hash, '#settings/system', 'instance ancestry stays within the existing system route');
  await ui.go('#settings/model');
  ui.id('settings-tab-generation').click();
  assert.equal(ui.id('settings-generation').hidden, false);
  assert.equal(ui.id('settings-tab-generation').getAttribute('aria-selected'), 'true');
  assert.equal(ui.id('composition-page').hidden, true);
  ui.id('settings-back').click();
  await until(() => ui.visibleRoute(''), 'return to conversation');
  assert.equal(ui.id('thread').textContent, content);
  assert.deepEqual([...ui.id('thread').children], messages, 'returning reuses the current conversation DOM');
  assert.equal(ui.id('input').value, '系统设置期间保留的下一条消息');
  assert.equal(ui.id('send-message').disabled, false);
  assert.deepEqual(await ui.state(), before);
});

test('system leave guards preserve model and basic drafts while discarding only the requested configuration edit', async t => {
  const ui = await open(t);
  const before = await ui.state();
  await ui.go('#settings/model');
  ui.input(ui.id('setting-model'), '保留的模型草稿');
  ui.input(ui.id('setting-key'), 'unsaved-test-key');
  await ui.go('#settings');
  ui.input(ui.id('setting-assistantName'), '保留的名称草稿');
  await ui.go('#settings/system');
  ui.editDevelopment();
  ui.edit('尚未保存的研发名称');
  ui.current('development');
  ui.w.dispatchEvent(new ui.w.HashChangeEvent('hashchange'));
  assert.equal(ui.id('unit-form').querySelector('[name="name"]').value, '尚未保存的研发名称', 'a repeated route event preserves editor fields');
  ui.current('development');
  ui.action('enter-instance', 'root').click();
  assert.match(ui.id('leave-request').textContent, /还有未保存的更改/, 'instance navigation uses the component leave guard');
  ui.button('继续编辑').click();
  ui.current('development');
  assert.equal(ui.id('unit-form').querySelector('[name="name"]').value, '尚未保存的研发名称');
  assert.equal(ui.id('setting-model').value, '保留的模型草稿');
  assert.equal(ui.id('setting-assistantName').value, '保留的名称草稿');
  ui.id('settings-nav-model').click();
  await until(() => !ui.id('settings-unsaved').hidden, 'system leave guard');
  assert.equal(ui.w.location.hash, '#settings/system');
  assert.equal(ui.id('composition-page').hidden, false);
  ui.id('settings-stay').click();
  assert.equal(ui.id('unit-form').querySelector('[name="name"]').value, '尚未保存的研发名称');
  ui.id('settings-nav-model').click();
  await until(() => !ui.id('settings-unsaved').hidden, 'system leave guard again');
  ui.id('settings-discard').click();
  await until(() => ui.visibleRoute('#settings/model'), 'model draft after system discard');
  assert.equal(ui.id('setting-model').value, '保留的模型草稿');
  assert.equal(ui.id('setting-key').value, 'unsaved-test-key');
  assert.equal(ui.id('setting-assistantName').value, '保留的名称草稿');
  assert.equal(ui.w.compositionUI.isDirty(), false);
  await ui.go('#settings/system');
  ui.editDevelopment();
  assert.equal(ui.id('unit-form').querySelector('[name="name"]').value, '研发');
  ui.edit('返回对话时放弃的配置');
  ui.id('settings-back').click();
  assert.equal(ui.id('settings-unsaved').hidden, false);
  ui.id('settings-stay').click();
  assert.equal(ui.id('unit-form').querySelector('[name="name"]').value, '返回对话时放弃的配置');
  ui.w.location.hash = '';
  await until(() => !ui.id('settings-unsaved').hidden, 'direct hash navigation is guarded');
  assert.equal(ui.w.location.hash, '#settings/system');
  ui.id('settings-discard').click();
  await until(() => ui.visibleRoute(''), 'discard and return to conversation');
  assert.equal(ui.id('setting-model').value, before.model.value.model);
  assert.equal(ui.id('setting-key').value, '');
  assert.equal(ui.id('setting-assistantName').value, before.basic.value.assistantName);
  assert.deepEqual(await ui.state(), before);
});

test('runtime navigation from configuration preserves the outer route, conversation and independent model draft', async t => {
  const ui = await open(t);
  const before = await ui.state();
  const messages = [...ui.id('thread').children];
  ui.input(ui.id('input'), '运行状态期间保留的消息');
  await ui.go('#settings/model');
  ui.input(ui.id('setting-model'), '独立保留的模型草稿');
  await ui.go('#settings/system');
  ui.editDevelopment();
  ui.edit('尚未保存的运行配置名称');
  ui.id('composition-page').querySelector('[data-action="editor-tab"][data-id="runtime"]').click();
  const workspace = () => ui.id('unit-form').querySelector('[name="workspace"]');
  ui.input(workspace(), 'D:/SuperJarvis/pending-runtime');
  ui.button('查看运行状态').click();
  assert.match(ui.id('leave-request').textContent, /还有未保存的更改/);
  assert.equal(ui.w.location.hash, '#settings/system');
  ui.button('继续编辑').click();
  assert.equal(workspace().value, 'D:/SuperJarvis/pending-runtime');
  assert.equal(ui.id('setting-model').value, '独立保留的模型草稿');
  ui.button('查看运行状态').click();
  ui.button('放弃更改').click();
  ui.current('development');
  assert.ok(ui.id('composition-page').querySelector('[data-runtime-instance="development"]'));
  assert.equal(ui.id('unit-form'), null);
  assert.equal(ui.w.location.hash, '#settings/system');
  assert.equal(ui.id('settings-nav-system').getAttribute('aria-current'), 'page');
  assert.equal(ui.w.compositionUI.isDirty(), false);
  assert.match(ui.id('runtime-records').textContent, /暂无运行维护记录/);
  assert.deepEqual([...ui.id('thread').children], messages);
  assert.equal(ui.id('input').value, '运行状态期间保留的消息');
  await ui.go('#settings/model');
  assert.equal(ui.id('setting-model').value, '独立保留的模型草稿');
  assert.deepEqual(await ui.state(), before, 'configuration and runtime navigation never change real server state');
});

test('capability edits guard entry to system settings and preserve the independent model draft', async t => {
  const ui = await open(t, { hash: '#settings/system' });
  assert.equal(ui.visibleRoute('#settings/system'), true, 'refreshing the integrated URL opens system settings');
  await ui.go('#settings/model');
  ui.input(ui.id('setting-model'), '另一份模型草稿');
  await ui.go('#settings/tools/files');
  ui.input(ui.id('cap-resource'), 'D:/uncommitted-resource');
  ui.id('settings-nav-system').click();
  await until(() => !ui.id('settings-unsaved').hidden, 'capability leave guard');
  assert.equal(ui.w.location.hash, '#settings/tools/files');
  ui.id('settings-stay').click();
  assert.equal(ui.id('cap-resource').value, 'D:/uncommitted-resource');
  ui.id('settings-nav-system').click();
  await until(() => !ui.id('settings-unsaved').hidden, 'capability leave guard again');
  ui.id('settings-discard').click();
  await until(() => ui.visibleRoute('#settings/system'), 'system after capability discard');
  await ui.go('#settings/model');
  assert.equal(ui.id('setting-model').value, '另一份模型草稿');
  await ui.go('#settings/tools/files');
  assert.notEqual(ui.id('cap-resource').value, 'D:/uncommitted-resource');
  await ui.go('#settings/skills');
  assert.equal(ui.id('settings-nav-skills').getAttribute('aria-current'), 'page');
  assert.ok(ui.id('cap-list'));
});

test('new settings code continues to support an already-open index without composition markup', async t => {
  const ui = await open(t, { legacy: true });
  assert.equal(ui.w.compositionUI, undefined);
  await ui.go('#settings/model');
  ui.input(ui.id('setting-model'), '旧页面中的模型草稿');
  await ui.go('#settings');
  await ui.go('#settings/tools');
  await ui.go('#settings/model');
  assert.equal(ui.id('setting-model').value, '旧页面中的模型草稿');
  ui.id('settings-back').click();
  assert.equal(ui.id('settings-unsaved').hidden, false);
  ui.id('settings-discard').click();
  await until(() => ui.visibleRoute(''), 'legacy page returns to conversation');
  assert.match(ui.id('thread').textContent, /已经保留的对话结果/);
});

const organizationRoute='#settings/organization';
const engineFixture = prefix => ({prompts:Object.fromEntries(['router','worker','communication','scope','delivery'].map(key=>[key,prefix+' '+key+' guidance']))});
async function openOrganization(t, hash='#settings/model', { systemUnavailable=false, engineAvailable=true, reorderedModel=false, workerTools=['read'], workerSkills=[], runtimeInstances=[], draft, modelCatalog, tree } = {}) {
  const roleModel={provider:'provider',model:'execution-model',reasoningEffort:'max'};
  const instance=(id,parent=null)=>({id,parent,kind:parent?'instance':'root',name:parent?'研发':'集团中枢',brainName:'旧名称',description:'组织职责',capabilities:'开发',concurrency:3,workerTools:[...workerTools],workerSkills:[...workerSkills],workspace:'D:/fixture/'+id,redelegate:!parent,model:{...roleModel},roleModels:{router:{...roleModel},worker:{...roleModel}},engine:engineFixture(id)});
  const backend={state:{runtime:'dsh',csrf:'fixture',basic:{revision:1,value:{assistantName:'贾维斯'}},model:{revision:2,hasKey:false,value:{endpoint:'provider',model:'chat-model',temperature:'',maxTokens:'',reasoning:'max',timeout:'120',stream:true}},models:{groups:[{id:'provider',name:'已连接服务',models:[{id:'chat-model',name:'对话模型',reasoning:{efforts:[{id:'max',name:'Max'},{id:'low',name:'Low'}]}},{id:'execution-model',name:'执行模型'}]}]},turns:[],active:null},system:{available:true,configured:true,revision:3,rootId:'root',nodes:[instance('root'),instance('child','root')],defaults:{model:{...roleModel},workerTools:['read']},catalogs:{root:{complete:true,tools:[{name:'read',label:'读取文件',available:true,group:'文件'}],skills:[{name:'review-code',description:'代码审查'}]}},runtime:{hostPid:100,instances:[]}},tools:{revision:1,tools:[{name:'read',description:'读取指定文件',parameters:{},allowed:true}]},hook:null};
  const dom=new JSDOM(html,{url:'http://organization.invalid/jarvis/'+hash,runScripts:'dangerously',pretendToBeVisual:true});
  if(modelCatalog)backend.state.models=structuredClone(modelCatalog);
  backend.state.tasksAvailable=true;
  if(tree)backend.system.nodes=tree.map(item=>({...instance(item.id,item.parent),name:item.name||item.id}));
  backend.system.runtime.instances=structuredClone(runtimeInstances);
  backend.systemUnavailable=systemUnavailable;
  if(reorderedModel)backend.state.model.value=Object.fromEntries(Object.entries(backend.state.model.value).reverse());
  if (engineAvailable) backend.system.defaults.engine=engineFixture('default');
  else backend.system.nodes.forEach(node=>{delete node.engine;});
  const w=dom.window,d=w.document,requests=[],errors=[],engine={mounts:[],current:null,fail:false};
  if(draft!==undefined)w.sessionStorage.setItem('superjarvis.composition.draft.v1',JSON.stringify(draft));
  backend.execution={};
  const systemView=()=>({...backend.system,nodes:backend.system.nodes.map(item=>({...item,execution:backend.execution[item.id]??null,
    ...backend.execution[item.id]?{}:{executionError:'Actual configuration is unavailable'}}))});
  // The classic shell owns only the mount/controller contract. The real React editors and API are verified in panel-organization.spec.tsx.
  w.superagentSettings={mountSuperagentSettings(target,options){
    if(engine.fail)throw Error('Full settings bundle failed');
    const record={target,options,dirty:false,busy:false,unmounted:false,updates:[],value:''};
    target.innerHTML='<div data-engine-contract><input id="engine-contract-input" aria-label="Engine draft"></div>';
    const input=target.querySelector('input');input.addEventListener('input',()=>{record.value=input.value;record.dirty=true;});
    const controller={isDirty:()=>record.dirty,isBusy:()=>record.busy,discard:()=>{record.dirty=false;record.value='';input.value='';},
      update:location=>{record.location={...location};record.updates.push(location);target.dataset.engineGroup=location.group;},
      unmount:()=>{record.unmounted=true;target.replaceChildren();}};
    record.controller=controller;controller.update(options.location);engine.mounts.push(record);engine.current=record;return controller;
  }};
  w.structuredClone=structuredClone;w.HTMLElement.prototype.scrollIntoView=()=>{};w.HTMLElement.prototype.scrollTo=()=>{};
  const originalTimer=w.setTimeout.bind(w);w.setTimeout=(fn,ms,...args)=>ms===5000?0:originalTimer(fn,ms,...args);
  w.fetch=async(url,options={})=>{
    const path=new URL(url,w.location.href).pathname.replace(/^\/jarvis/,'');
    const method=options.method||'GET',body=options.body?JSON.parse(options.body):undefined;
    requests.push({path,method,body});
    if(path==='/api/system'&&backend.systemUnavailable)return Response.json({error:'运行服务暂不可用'},{status:503});
    if(backend.hook){const result=await backend.hook({path,method,body,query:new URL(url,w.location.href).searchParams});if(result)return result;}
    if(path==='/api/tasks')return Response.json({organizations:backend.system.nodes.map(n=>({instanceId:n.id,items:[],nextCursor:null,availability:'live'}))});
    if(path==='/api/models/refresh'&&method==='POST')return Response.json(backend.state.models);
    const preview=/^\/api\/system\/([^/]+)\/prompts\/preview$/.exec(path);
    if(preview&&method==='POST'){
      assert.equal(body.revision,backend.system.revision);assert.ok(['router','worker'].includes(body.role));
      assert.ok(backend.system.nodes.some(node=>node.id===decodeURIComponent(preview[1])));
      return Response.json({revision:backend.system.revision,role:body.role,text:'ROLE: '+body.role+'\n'+[body.role,'communication','scope','delivery'].map(key=>body.engine.prompts[key]).join('\n\n'),contextNote:'执行时绑定任务要求、任务目录及实际权限。保存后重新启动当前组织生效。'});
    }
    const key=({'/api/system':'system','/api/tools':'tools'})[path];
    if(method==='GET')return Response.json(path==='/api/state'?backend.state:path==='/api/system'?systemView():backend[key]);
    if(path==='/api/model'||path==='/api/basic'){
      const field=path.slice('/api/'.length);assert.equal(body.revision,backend.state[field].revision);
      backend.state[field]={...backend.state[field],revision:body.revision+1,value:body.value};return Response.json(backend.state[field]);
    }
    if(path==='/api/system'){
      assert.equal(body.revision,backend.system.revision);
      const nodes=body.update?backend.system.nodes.map(node=>node.id===body.update.id?{...node,...body.update.changes}:node):body.nodes;
      backend.system={...backend.system,revision:body.revision+1,nodes};
      return Response.json({...systemView(),...body.update?{view:'configuration',saved:{instanceId:body.update.id,fields:Object.keys(body.update.changes),effect:Object.hasOwn(body.update.changes,'parent')?'immediate':'next-start'}}:{}});
    }
    if(path==='/api/tools'){assert.equal(body.revision,backend.tools.revision);backend.tools.revision++;backend.tools.tools.find(tool=>tool.name===body.name).allowed=body.allowed;return Response.json(backend.tools);}
    throw Error('Unexpected request '+path);
  };
  w.addEventListener('error',event=>{errors.push(String(event.error||event.message));event.preventDefault();});
  t.after(()=>{w.close();assert.deepEqual(errors,[]);});
  for(const file of ['identity','model-catalog','capabilities','composition','organization-copy','dsh-tools','settings']){
    const script=d.createElement('script');script.textContent=readFileSync(new URL(file+'.js',publicRoot),'utf8');d.body.append(script);
  }
  const id=name=>d.getElementById(name);
  await until(()=>!id('settings-form').inert&&id('settings-page').classList.contains('organization-settings'),'organization ready');
  const go=async route=>{w.location.hash=route;await delay(15);};
  const input=(name,value)=>{const el=id(name);assert.ok(el,name);el.value=value;el.dispatchEvent(new w.Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));};
  const submit=name=>id(name).dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  return {w,d,id,go,input,submit,backend,requests,engine};
}

test('organization chart distinguishes delegated tasks from local Workers, pages scoped records and recovers from a failed read',async t=>{
  const ui=await openOrganization(t);
  let fail=false;
  const calls=[];
  ui.backend.hook=({path,query})=>{
    if(path!=='/api/tasks')return;
    const ids=query.getAll('organizationId'),cursor=Number(query.get('cursor'));
    calls.push({ids,cursor});
    if(fail)return Response.json({error:'暂时不可用'},{status:503});
    return Response.json({organizations:ids.map(id=>({instanceId:id,availability:'live',nextCursor:id==='root'&&!cursor?5:null,items:[{
      workRef:cursor?'JW-old':'JW-example',title:'写一篇笔记',status:'blocked',statusLabel:'受阻',
      execution:id==='root'?{kind:'delegated',instanceId:'child',name:'研发'}:{kind:'local',name:'研发',workerId:'worker-abc'},
      progress:{summary:'等待交付文件'},updatedAt:'2026-11-18T03:11:00Z',logs:{traceId:'work:root:JW-example'}
    }]}))});
  };
  await ui.go(organizationRoute);
  const org=id=>ui.d.querySelector('[data-task-organization="'+id+'"]');
  await until(()=>org('root')?.textContent.includes('JW-example'),'task projections');
  assert.equal(org('child'),null);
  assert.ok(calls.some(c=>c.ids.join(',')==='root'));
  ui.d.querySelector('[data-action="topology-toggle"][data-id="child"]').click();
  await until(()=>org('child')?.textContent.includes('JW-example'),'expanded child tasks');
  assert.ok(calls.some(c=>c.ids.join(',')==='root,child'));
  assert.match(org('root').querySelector('summary').textContent,/受阻.*研发/);
  assert.doesNotMatch(org('root').textContent,/worker-abc/);
  assert.match(org('child').textContent,/本级执行.*worker-abc/);
  assert.equal(org('root').querySelector('a').hash,'#logs?trace=work%3Aroot%3AJW-example');
  org('root').open=true; org('root').querySelector('[data-action="org-tasks-next"]').click();
  await until(()=>org('root').textContent.includes('JW-old'));
  assert.ok(calls.some(c=>c.ids.join(',')==='root'&&c.cursor===5));
  fail=true;org('root').querySelector('[data-action="org-tasks-first"]').click();
  await until(()=>org('root').textContent.includes('状态未同步'));
  assert.doesNotMatch(org('root').textContent,/暂无任务记录/);
  fail=false;ui.d.dispatchEvent(new ui.w.Event('visibilitychange'));
  await until(()=>org('root').textContent.includes('JW-example'));
  assert.equal(org('root').open,true);
});

test('an existing running host shows the archived ticket and only labels delegation for the matching assignment',async t=>{
  const ui=await openOrganization(t), trace='work:root:JW-record';
  ui.w.eval('jarvis.state.tasksAvailable = undefined');
  const entry = {id:1,organizationId:'root',traceId:trace,event:'core/ticket/snapshot',refs:{ticketId:'ticket'}};
  ui.backend.hook=({path,query})=>{
    if(path==='/api/logs') {
      assert.ok(query.has('organization'));
      const items=query.get('organization')!=='root'?[]:query.get('role')==='worker'?[entry]:[
        {id:2,event:'instance/process-delegation/out/snapshot',traceId:trace,organizationId:'root',refs:{ticketId:'ticket',assignmentId:'old'}},
        {id:3,event:'instance/process-delegation/out/snapshot',traceId:trace,organizationId:'root',refs:{ticketId:'ticket',assignmentId:'current'}}];
      return Response.json({items,nextCursor:null});
    }
    if(path==='/api/logs/1')return Response.json({...entry,detail:{record:{id:'ticket',title:'历史工单',assignments:[{id:'current',report:{state:'blocked',summary:'缺少写入权限'}}]}}});
    if(path==='/api/logs/3')return Response.json({detail:{record:{request:{parentTicketId:'ticket',parentAssignmentId:'current',targetInstanceId:'child'}}}});
  };
  await ui.go(organizationRoute);
  const root=()=>ui.d.querySelector('[data-task-organization="root"]');
  await until(()=>root()?.textContent.includes('缺少写入权限'));
  assert.match(root().querySelector('summary').textContent,/上次记录.*执行受阻.*研发/);
  assert.equal(root().querySelector('a').hash,'#logs?trace=work%3Aroot%3AJW-record');
  assert.ok(!ui.requests.some(r=>r.path==='/api/logs/2'||r.path==='/api/tasks'));
});

test('unchanged Jarvis model navigation ignores JSON property order and still protects real edits',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/jarvis/model',{reorderedModel:true});
  await ui.go(organizationRoute+'/root/jarvis/tools');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/jarvis/tools');
  assert.equal(ui.id('settings-unsaved').hidden,true);
  await ui.go(organizationRoute+'/root/jarvis/model');ui.input('setting-model','changed-model');
  await ui.go(organizationRoute+'/root/jarvis/tools');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/jarvis/model');
  assert.equal(ui.id('settings-unsaved').hidden,false);
  assert.equal(ui.requests.filter(r=>r.method!=='GET').length,0);
});

test('organization owns the full root Jarvis model form and saves only the actual conversation model',async t=>{
  const ui=await openOrganization(t);
  await until(()=>ui.id('organization-role-header').textContent.includes('集团中枢'),'root context');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/jarvis/model');
  assert.equal(ui.d.querySelector('.settings-rail').hidden,true);
  assert.equal(ui.id('settings-open').getAttribute('aria-current'),'page');
  assert.equal(ui.id('settings-form').hidden,false);assert.equal(ui.id('composition-page').hidden,true);
  assert.equal(ui.id('settings-form').querySelector('.model-tabs').hidden,true,'no third navigation level inside model settings');
  assert.equal(ui.id('settings-generation').hidden,false);assert.equal(ui.id('settings-request').hidden,false,'all parameters belong to one model form');
  assert.match(ui.id('organization-role-header').textContent,/组织信息贾维斯任务引擎部署与运行/);
  const original=structuredClone(ui.backend.system);
  ui.input('setting-model','new-chat-model');ui.id('settings-tab-request').click();ui.input('setting-timeout','300');ui.submit('settings-form');
  await until(()=>ui.backend.state.model.revision===3&&!ui.id('settings-form').inert,'root model saved');
  assert.equal(ui.backend.state.model.value.model,'new-chat-model');assert.equal(ui.backend.state.model.value.timeout,'300');
  assert.deepEqual(ui.backend.system,original);assert.deepEqual(ui.requests.filter(r=>r.method!=='GET').map(r=>r.path),['/api/model']);
});

test('unavailable organization service exposes no legacy draft controls and leaves actual Jarvis settings usable',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/router',{systemUnavailable:true});
  await until(()=>ui.id('composition-main').textContent.includes('暂时无法读取组织配置'),'service error');
  assert.equal(ui.id('unit-form'),null);
  assert.equal(ui.id('composition-main').querySelector('input,select,textarea,[data-action="edit"],[data-action="add-instance"]'),null);
  assert.doesNotMatch(ui.id('composition-main').textContent,/配置草稿|连接已有|随系统启动|自动恢复/);
  await ui.go(organizationRoute+'/root/jarvis/model');
  await until(()=>!ui.id('settings-form').hidden&&!ui.id('settings-form').inert,'actual model remains available');
  ui.input('setting-timeout','180');ui.submit('settings-form');
  await until(()=>ui.backend.state.model.revision===3&&!ui.id('settings-form').inert,'model saves without organization service');
  assert.equal(ui.backend.state.model.value.timeout,'180');
  await ui.go(organizationRoute+'/root/router');
  await until(()=>ui.id('composition-main').querySelector('[data-action="system-retry"]'),'retry available');
  ui.backend.systemUnavailable=false;
  ui.id('composition-main').querySelector('[data-action="system-retry"]').click();
  await until(()=>ui.engine.current?.location.group==='eval','requested full evaluation page recovers');
  assert.equal(ui.id('composition-main').querySelector('[name="redelegate"], [name="depth"]'),null);
  assert.equal(ui.requests.filter(request=>request.method!=='GET'&&request.path!=='/api/model').length,0);
});

test('organization keeps original engine drafts together and guards the transition to root Jarvis',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/router');
  await until(()=>ui.engine.current,'full original engine');
  assert.equal(ui.engine.current.location.group,'eval');
  ui.input('engine-contract-input','retained original draft');
  await ui.go(organizationRoute+'/root/worker');
  assert.equal(ui.engine.mounts.length,1);assert.equal(ui.engine.current.location.group,'execution');
  assert.equal(ui.id('engine-contract-input').value,'retained original draft');
  await ui.go(organizationRoute+'/root/jarvis/model');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/worker');assert.equal(ui.id('settings-unsaved').hidden,false);
  ui.id('settings-stay').click();assert.equal(ui.id('engine-contract-input').value,'retained original draft');
  await ui.go(organizationRoute+'/root/router');assert.equal(ui.engine.current.location.group,'eval');
  await ui.go(organizationRoute+'/root/jarvis/model');ui.id('settings-discard').click();
  await until(()=>!ui.id('settings-form').hidden,'actual Jarvis after discard');
  assert.equal(ui.engine.current.unmounted,true);assert.equal(ui.backend.state.model.value.model,'chat-model');
  assert.equal(ui.requests.some(request=>request.method!=='GET'),false);
});

test('Jarvis identity has one authority, while legacy tool and skill links stay within organization context',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/jarvis/basic');
  ui.input('setting-assistantName','新贾维斯');ui.submit('basic-form');await until(()=>ui.backend.state.basic.revision===2&&!ui.id('basic-form').inert,'identity saved');
  await ui.go(organizationRoute);await until(()=>ui.id('composition-page').querySelector('[data-brain-id="root"]'),'root topology');
  assert.match(ui.id('composition-page').querySelector('[data-brain-id="root"]').textContent,/新贾维斯/);
  await ui.go(organizationRoute+'/root/organization');assert.equal(ui.id('field-brainName'),null,'no duplicate root identity');
  await ui.go('#settings/tools/read');await until(()=>ui.id('dsh-tool-feedback'),'tool detail');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/jarvis/tools/read');
  assert.match(ui.id('capabilities-page').querySelector('a.cap-secondary').getAttribute('href'),/organization\/root\/jarvis\/tools$/);
  ui.id('capabilities-page').querySelector('[data-dsh-tool="read"]').click();await until(()=>ui.backend.tools.revision===2,'Jarvis tool saved');
  assert.deepEqual(ui.backend.system.nodes[0].workerTools,['read'],'Jarvis tool switches do not change Worker');
  await ui.go('#settings/skills');assert.match(ui.id('capabilities-page').textContent,/暂时不能设置贾维斯的对话技能/);assert.equal(ui.id('organization-role-header').hidden,false);
  assert.deepEqual(ui.requests.filter(r=>r.method!=='GET').map(r=>r.path),['/api/basic','/api/tools']);
});

test('root role transitions guard drafts, preserve failed saves and block navigation during an in-flight save',async t=>{
  const ui=await openOrganization(t);ui.input('setting-model','unsaved');
  await ui.go(organizationRoute+'/root/worker');assert.equal(ui.id('settings-unsaved').hidden,false);assert.equal(ui.w.location.hash,organizationRoute+'/root/jarvis/model');
  ui.id('settings-discard').click();await until(()=>ui.engine.current?.location.group==='execution','discard and enter Worker');
  await ui.go(organizationRoute+'/root/jarvis/model');assert.equal(ui.id('setting-model').value,'chat-model');
  ui.input('setting-model','conflict-draft');ui.backend.hook=({method,path})=>method==='PUT'&&path==='/api/model'?Response.json({error:'模型配置版本已更新'},{status:409}):null;
  ui.submit('settings-form');await until(()=>ui.id('settings-feedback').textContent.includes('版本已更新'),'model conflict');
  assert.equal(ui.id('setting-model').value,'conflict-draft');assert.equal(ui.backend.state.model.value.model,'chat-model');
  let finish;const waiting=new Promise(resolve=>{finish=resolve;});ui.backend.hook=async({method})=>{if(method==='PUT')await waiting;};
  ui.submit('settings-form');await ui.go(organizationRoute+'/root/worker');assert.equal(ui.w.location.hash,organizationRoute+'/root/jarvis/model');
  finish();await until(()=>!ui.id('settings-form').inert,'model save settled');
  await ui.go(organizationRoute+'/root/worker');await until(()=>ui.engine.current?.location.group==='execution','navigation after save');
  assert.equal(ui.backend.state.model.value.model,'conflict-draft');
});

test('organization home, brain nodes and direct links retain the intended instance and never substitute a missing one',async t=>{
  const ui=await openOrganization(t,'#settings');
  await until(()=>ui.id('composition-page').querySelector('[data-action="topology-config"][data-id="root"]'),'root brain');
  ui.id('composition-page').querySelector('[data-action="topology-config"][data-id="root"]').click();
  await until(()=>!ui.id('settings-form').hidden,'root brain opens actual Jarvis model');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/jarvis/model');
  await ui.go(organizationRoute+'/child/worker');await until(()=>ui.engine.current?.location.group==='execution','child Worker');
  assert.equal(ui.id('composition-page').querySelector('[data-current-instance]').dataset.currentInstance,'child');
  ui.id('settings-open').click();await until(()=>ui.w.location.hash===organizationRoute&&ui.id('composition-page').querySelector('[data-brain-id="root"]'),'organization home');
  assert.ok(ui.id('composition-page').querySelector('[data-brain-id="root"]'));
  await ui.go(organizationRoute+'/missing/router');assert.match(ui.id('composition-page').textContent,/找不到此组织/);assert.equal(ui.id('unit-form'),null);
  await ui.go(organizationRoute);await until(()=>ui.id('composition-page').querySelector('[data-brain-id="root"]'),'recover overview');
  assert.equal(ui.requests.some(r=>r.method!=='GET'),false);
});


test('organization engine aliases mount the full settings entry once with a fixed identity and retain route query context',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/engine/sources');
  await until(()=>ui.engine.current,'full engine mount');
  assert.equal(ui.engine.current.options.instanceId,'child');assert.equal(ui.engine.current.options.csrf,'fixture');
  assert.equal(ui.engine.current.location.group,'source');assert.equal(ui.id('unit-form'),null,'React forms are never nested in the node form');
  assert.deepEqual([...ui.id('composition-page').querySelectorAll('.editor-nav button')].map(item=>item.textContent),['组织信息','贾维斯','任务引擎','部署与运行']);
  const original=structuredClone(ui.backend.system);
  for(const [path,group] of [['router','eval'],['worker','execution'],['engine/workspace','execution'],['engine/prompts','prompts'],['engine/deployment','deployment']]){
    await ui.go(organizationRoute+'/child/'+path);assert.equal(ui.engine.current.location.group,group);assert.equal(ui.engine.mounts.length,1);
  }
  ui.engine.current.options.onNavigate({group:'eval',source:'feishu',version:'7'});
  await until(()=>ui.engine.current.location.version==='7','preserve config history focus');
  assert.match(ui.w.location.hash,/engine\/eval\?source=feishu&version=7$/);
  assert.equal(ui.id('field-enginePrompt'),null);assert.equal(ui.id('field-workerModelId'),null);assert.equal(ui.id('field-routerModelId'),null);
  assert.deepEqual(ui.backend.system,original);assert.equal(ui.requests.some(request=>request.method!=='GET'),false);
});

test('busy and dirty original settings are reflected by the outer organization leave guard',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/engine/source');await until(()=>ui.engine.current,'engine');
  const record=ui.engine.current;record.busy=true;
  await ui.go(organizationRoute+'/root/engine/prompts');assert.equal(ui.w.location.hash,organizationRoute+'/root/engine/source');
  assert.equal(ui.w.compositionUI.isBusy(),true);record.busy=false;
  ui.input('engine-contract-input','preserved original draft');
  await ui.go(organizationRoute+'/root/organization');assert.equal(ui.id('settings-unsaved').hidden,false);
  assert.equal(ui.w.location.hash,organizationRoute+'/root/engine/source');
  ui.id('settings-stay').click();assert.equal(ui.id('engine-contract-input').value,'preserved original draft');
  await ui.go(organizationRoute+'/root/engine/prompts');assert.equal(ui.engine.mounts.length,1);
  assert.equal(ui.w.compositionUI.isDirty(),true);
  await ui.go(organizationRoute+'/child/engine/source');assert.equal(ui.w.location.hash,organizationRoute+'/root/engine/prompts');
  ui.id('settings-discard').click();await until(()=>ui.engine.current.options.instanceId==='child','different organization after discard');
  assert.equal(record.unmounted,true);assert.equal(record.dirty,false);assert.equal(ui.engine.current.value,'');
});

test('legacy connections routes resolve into engine settings with the selected organization and no unrelated save footer',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/connections?source=github&version=4');
  await until(()=>ui.id('composition-page').querySelector('.editor-layout'),'connections');
  assert.ok(ui.engine.current,'legacy connections mount the existing complete settings entry');
  assert.equal(ui.engine.current.options.instanceId,'child');
  assert.deepEqual(ui.engine.current.location,{group:'source',source:'github',version:'4'});
  assert.equal(ui.id('unit-form'),null,'engine editors are not nested in the organization metadata form');
  assert.equal(ui.id('composition-page').querySelector('.form-footer'),null,'the engine page owns its actual actions');
  assert.equal(ui.id('composition-page').querySelector('.editor-nav [aria-current="page"]').textContent,'任务引擎');
  assert.equal(ui.w.compositionUI.isDirty(),false);
  assert.equal(ui.requests.some(request=>request.method!=='GET'),false);
});

test('resource navigation aliases preserve the original settings mount and resolve onto engine source and execution deep links',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/engine/source');await until(()=>ui.engine.current,'engine');
  const record=ui.engine.current;
  record.options.onNavigate({group:'resources'});
  await delay(20);
  assert.equal(ui.w.location.hash,organizationRoute+'/child/engine/source?source=github');
  assert.equal(record.location.group,'source');assert.equal(record.location.source,'github');assert.equal(ui.engine.mounts.length,1);
  assert.equal(ui.id('composition-page').querySelector('.editor-nav [aria-current="page"]').textContent,'任务引擎');
  record.options.onNavigate({group:'source',source:'feishu',version:'7'});
  await until(()=>record.location.source==='feishu','resource source link');
  assert.equal(ui.w.location.hash,organizationRoute+'/child/engine/source?source=feishu&version=7');
  assert.equal(ui.id('composition-page').querySelector('.editor-nav [aria-current="page"]').textContent,'任务引擎');
  record.options.onNavigate({group:'execution'});
  await until(()=>record.location.group==='execution','resource Worker link');
  assert.equal(ui.w.location.hash,organizationRoute+'/child/engine/execution');
  record.options.onNavigate({group:'resources',source:'github'});
  await until(()=>record.location.group==='source','engine account link');
  assert.equal(ui.w.location.hash,organizationRoute+'/child/engine/source?source=github');
  assert.equal(record.location.source,'github');
  assert.equal(ui.engine.mounts.length,1);assert.equal(ui.engine.current,record);
  assert.equal(ui.requests.some(request=>request.method!=='GET'),false);
});

test('legacy connections route shares the engine draft owner and guards leaving or changing organization',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/engine/execution');await until(()=>ui.engine.current,'engine');
  const record=ui.engine.current;
  ui.input('engine-contract-input','preserved Worker tool draft');
  await ui.go(organizationRoute+'/root/connections');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/connections','legacy alias stays inside the same draft owner');
  assert.equal(record.location.group,'source');assert.equal(record.location.source,'github');assert.equal(ui.engine.mounts.length,1);
  assert.equal(ui.id('engine-contract-input').value,'preserved Worker tool draft');
  assert.equal(ui.id('settings-unsaved').hidden,true);assert.equal(ui.w.compositionUI.isDirty(),true);
  record.busy=true;
  record.options.onNavigate({group:'source',source:'github'});
  await ui.go(organizationRoute+'/root/engine/source');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/connections');record.busy=false;
  await ui.go(organizationRoute+'/root/organization');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/connections');assert.equal(ui.id('settings-unsaved').hidden,false);
  ui.id('settings-stay').click();assert.equal(ui.id('engine-contract-input').value,'preserved Worker tool draft');
  await ui.go(organizationRoute+'/child/connections');
  assert.equal(ui.w.location.hash,organizationRoute+'/root/connections');
  ui.id('settings-discard').click();await until(()=>ui.engine.current?.options.instanceId==='child','different engine owner');
  assert.equal(record.unmounted,true);assert.equal(record.dirty,false);assert.equal(ui.engine.current.location.group,'source');assert.equal(ui.engine.current.location.source,'github');
});

test('legacy connections bundle failures retry the real engine entry without an unrelated save form',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/organization');await until(()=>ui.id('unit-form'),'metadata');
  ui.engine.fail=true;await ui.go(organizationRoute+'/child/connections');
  await until(()=>ui.id('composition-page').querySelector('.editor-layout'),'connections');
  assert.match(ui.id('composition-page').textContent,/Full settings bundle failed/);
  assert.equal(ui.id('unit-form'),null);assert.equal(ui.id('composition-page').querySelector('.form-footer'),null);
  ui.engine.fail=false;ui.id('composition-page').querySelector('[data-action="engine-retry"]').click();
  await until(()=>ui.engine.current,'engine retry');assert.equal(ui.engine.current.location.group,'source');assert.equal(ui.engine.current.location.source,'github');
  assert.equal(ui.engine.current.options.instanceId,'child');
});

test('organization runtime points to original machine and execution settings',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/runtime');await until(()=>ui.id('unit-form'),'runtime');
  assert.ok(ui.id('unit-form').querySelector('a[href$="/engine/deployment"]'));
  assert.ok(ui.id('unit-form').querySelector('a[href$="/engine/execution"]'));
  assert.equal(ui.id('field-workspace'),null);
  assert.equal(ui.requests.some(request=>request.method!=='GET'),false);
});

test('failed full settings loading is explicit and retry mounts the real entry without replacing it with five short prompts',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/organization');await until(()=>ui.id('unit-form'),'metadata');
  ui.engine.fail=true;await ui.go(organizationRoute+'/root/engine/prompts');
  await until(()=>ui.id('composition-page').querySelector('.engine-load-failure'),'entry failure');
  assert.match(ui.id('composition-page').textContent,/Full settings bundle failed/);assert.equal(ui.id('field-enginePrompt'),null);
  ui.engine.fail=false;ui.id('composition-page').querySelector('[data-action="engine-retry"]').click();
  await until(()=>ui.engine.current,'retry mount');assert.equal(ui.engine.current.location.group,'prompts');
  assert.equal(ui.requests.some(request=>request.method!=='GET'),false);
});

test('new organizations save real identity before opening complete settings and retain compatibility fields without editing old prompt strings',async t=>{
  const ui=await openOrganization(t,organizationRoute);await until(()=>ui.id('composition-page').querySelector('[data-action="add-instance"]'),'add');
  const before=structuredClone(ui.backend.system.nodes);
  ui.id('composition-page').querySelector('[data-action="add-instance"]').click();ui.input('field-name','新组织');
  ui.id('composition-page').querySelector('[data-action="editor-tab"][data-id="engine"]').click();
  assert.match(ui.id('unit-form').textContent,/保存组织信息后/);assert.equal(ui.engine.mounts.length,0);assert.equal(ui.id('field-enginePrompt'),null);
  ui.submit('unit-form');await until(()=>ui.backend.system.nodes.length===3&&!ui.id('unit-form'),'identity saved');
  const added=ui.backend.system.nodes.find(item=>item.name==='新组织');assert.ok(added);
  assert.deepEqual(ui.backend.system.nodes.filter(item=>item.id!==added.id),before);
  await ui.go(organizationRoute+'/'+added.id+'/engine/prompts');await until(()=>ui.engine.current,'new organization complete settings');
  assert.equal(ui.engine.current.options.instanceId,added.id);assert.equal(ui.engine.current.location.group,'prompts');
});

test('running organization adds a stopped child through the existing CAS save and starts only that child on explicit request',async t=>{
  const runtimeInstances=[{instanceId:'root',pid:101,phase:'running',generation:6},{instanceId:'child',pid:102,phase:'running',generation:2}];
  const ui=await openOrganization(t,organizationRoute,{runtimeInstances,draft:legacyDraft});
  await until(()=>ui.id('composition-page').querySelector('[data-action="add-instance"]'),'add while running');
  const page=ui.id('composition-page'),before=structuredClone(ui.backend.system.nodes),running=structuredClone(ui.backend.system.runtime);
  const active={id:'current-conversation',status:'streaming',text:'正在处理的对话'};
  ui.backend.state.active=active;ui.backend.state.turns=[{...active,assistant:'保留已经产生的回复'}];
  const conversations=structuredClone(ui.backend.state),message=ui.d.createElement('article');
  message.textContent='保留已经产生的回复';ui.id('thread').append(message);ui.id('input').value='尚未发送的消息';
  let addedId;
  ui.backend.hook=({path,method,body})=>{
    if(path==='/api/system'&&method==='PUT'){
      assert.equal(body.revision,3);assert.deepEqual(body.nodes.slice(0,before.length),before);
      addedId=body.nodes.at(-1).id;ui.backend.system={...ui.backend.system,revision:4,nodes:body.nodes};
      ui.backend.system.runtime.instances.push({instanceId:addedId,pid:null,phase:'stopped',generation:0});
      return Response.json(ui.backend.system);
    }
    if(path==='/api/system/'+addedId&&method==='GET')return Response.json({available:true,instanceId:addedId,stateAvailable:false,
      runtime:ui.backend.system.runtime.instances.find(item=>item.instanceId===addedId),counts:{},lifecycle:[]});
    if(path==='/api/system/'+addedId+'/start'&&method==='POST'){
      assert.deepEqual(body,{revision:4,view:'topology'});
      Object.assign(ui.backend.system.runtime.instances.find(item=>item.instanceId===addedId),{pid:103,phase:'running',generation:1});
      return Response.json(ui.backend.system);
    }
  };
  page.querySelector('[data-action="add-instance"]').click();ui.input('field-name','运行中新增的下级');
  assert.match(ui.id('unit-form').querySelector('.save-scope small').textContent,/集团运行时.*当前对话和任务继续运行/);
  assert.match(ui.id('unit-form').querySelector('.save-scope small').textContent,/尚未启动.*运行状态.*启动后.*接单/);
  assert.doesNotMatch(ui.id('unit-form').querySelector('.save-scope small').textContent,/修改前先停止|重新启动当前组织/);
  page.querySelector('[data-action="editor-tab"][data-id="brain"]').click();ui.input('field-brainName','新增大脑');
  page.querySelector('[data-action="editor-tab"][data-id="basic"]').click();
  assert.equal(ui.id('field-name').value,'运行中新增的下级','switching sections retains the new child draft');
  ui.submit('unit-form');await until(()=>ui.backend.system.revision===4&&!ui.id('unit-form'),'new child saved while running');
  assert.equal(ui.w.location.hash,organizationRoute,'save keeps the existing return route');
  assert.match(ui.id('composition-toast').textContent,/下级组织已添加.*尚未启动.*运行状态.*启动后.*接单/);
  assert.deepEqual(ui.backend.system.nodes.filter(item=>item.id!==addedId),before);
  assert.deepEqual(ui.backend.system.runtime.instances.filter(item=>item.instanceId!==addedId),running.instances);
  assert.equal(ui.backend.system.runtime.instances.find(item=>item.instanceId===addedId).phase,'stopped');
  assert.deepEqual(ui.backend.state,conversations);assert.equal(ui.id('thread').firstElementChild,message);assert.equal(ui.id('input').value,'尚未发送的消息');
  assert.equal(ui.w.sessionStorage.getItem('superjarvis.composition.draft.v1'),JSON.stringify(legacyDraft));
  assert.deepEqual(ui.requests.filter(request=>request.method!=='GET').map(({method,path})=>({method,path})),[{method:'PUT',path:'/api/system'}]);
  assert.equal(page.querySelector('[data-brain-id="'+addedId+'"]'),null);
  page.querySelector('[data-action="topology-toggle"][data-id="'+addedId+'"]').click();
  page.querySelector('[data-action="enter-instance"][data-id="'+addedId+'"]').click();page.querySelector('[data-view="runtime"]').click();
  const start=page.querySelector('[data-action="runtime-start"][data-id="'+addedId+'"]');
  assert.ok(start);assert.equal(start.disabled,false);assert.match(page.querySelector('[data-runtime-phase]').textContent,/已停止/);
  start.click();await until(()=>page.querySelector('[data-runtime-phase]').textContent==='运行中','explicit child start');
  assert.deepEqual(ui.requests.filter(request=>request.method==='POST').map(request=>request.path),['/api/system/'+addedId+'/start']);
  assert.deepEqual(ui.backend.system.runtime.instances.filter(item=>item.instanceId!==addedId),running.instances);
  assert.deepEqual(ui.backend.state,conversations);assert.equal(ui.id('input').value,'尚未发送的消息');
});

test('new child conflict retains its draft until review and preserves current settings and running instances when rebased',async t=>{
  const runtimeInstances=[{instanceId:'root',pid:101,phase:'running',generation:6},{instanceId:'child',pid:102,phase:'running',generation:2}];
  const ui=await openOrganization(t,organizationRoute,{runtimeInstances,draft:legacyDraft});
  await until(()=>ui.id('composition-page').querySelector('[data-action="add-instance"]'),'add');
  const page=ui.id('composition-page');page.querySelector('[data-action="add-instance"]').click();ui.input('field-name','保留的新下级草稿');
  ui.backend.system.revision=4;ui.backend.system.nodes[1].name='另一窗口保存的组织名称';ui.backend.system.nodes[1].workerTools=['glob'];
  ui.backend.system.nodes[1].engine.prompts.router='另一窗口保存的原提示词';
  const latest=structuredClone(ui.backend.system),draftId=ui.id('field-instance-display').value;
  ui.backend.hook=({path,method,body})=>path==='/api/system'&&method==='PUT'&&body.revision!==ui.backend.system.revision
    ?Response.json({error:'系统配置版本已更新'},{status:409}):null;
  ui.submit('unit-form');await until(()=>ui.id('system-conflict-review')&&!ui.id('system-conflict-review').hidden,'explicit new-child conflict review');
  assert.equal(ui.id('field-name').value,'保留的新下级草稿');assert.equal(ui.id('field-instance-display').value,draftId);
  assert.match(ui.id('system-conflict-review').textContent,/保留的新下级草稿/);assert.equal(ui.w.compositionUI.isDirty(),true);
  assert.deepEqual(ui.backend.system,latest,'the rejected save does not replace current configuration or runtime');
  page.querySelector('[data-action="accept-latest"]').click();
  assert.equal(ui.id('field-name').value,'保留的新下级草稿');assert.equal(ui.id('field-instance-display').value,draftId);
  ui.submit('unit-form');await until(()=>ui.backend.system.revision===5&&!ui.id('unit-form'),'reviewed new child saved');
  assert.deepEqual(ui.backend.system.nodes.filter(item=>item.id!==draftId),latest.nodes);
  assert.equal(ui.backend.system.nodes.find(item=>item.id===draftId).name,'保留的新下级草稿');
  assert.deepEqual(ui.backend.system.runtime,latest.runtime);assert.equal(ui.requests.some(request=>request.method==='POST'),false);
  assert.deepEqual(ui.requests.filter(request=>request.method==='PUT').map(request=>request.body.revision),[3,4]);
  assert.equal(ui.w.sessionStorage.getItem('superjarvis.composition.draft.v1'),JSON.stringify(legacyDraft));
});

test('running metadata explains its save scope and transitional refusal preserves drafts without stopping the group',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/organization',{runtimeInstances:[{instanceId:'root',pid:101,phase:'running',generation:6},{instanceId:'child',pid:102,phase:'running',generation:2}]});
  await until(()=>ui.id('field-name'),'existing organization');
  assert.match(ui.id('unit-form').querySelector('.save-scope small').textContent,/组织信息可在运行时保存.*页面名称立即更新.*下次启动后生效/);
  const before=structuredClone(ui.backend.system);ui.input('field-name','现有组织的未保存更改');
  ui.backend.hook=({path,method})=>path==='/api/system'&&method==='PUT'
    ?Response.json({error:'相关组织正在启停或清理，请完成后再保存。'},{status:409}):null;
  ui.submit('unit-form');await until(()=>ui.id('form-error').textContent.includes('正在启停或清理')&&!ui.id('unit-form').inert,'transitional edit refused');
  assert.equal(ui.id('field-name').value,'现有组织的未保存更改');assert.equal(ui.w.compositionUI.isDirty(),true);
  assert.equal(ui.id('system-conflict-review').hidden,true,'an unchanged revision remains a lifecycle refusal');
  assert.deepEqual(ui.backend.system,before);assert.equal(ui.requests.some(request=>request.method==='POST'),false);
});

test('metadata conflict review never writes stale Worker capabilities or obsolete prompt mirrors over newer saves',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/organization');await until(()=>ui.id('field-name'),'metadata');
  const oldEngine=structuredClone(ui.backend.system.nodes[0].engine);
  ui.input('field-name','保留的组织名');
  ui.backend.system.revision=4;ui.backend.system.nodes[0].workerTools=['glob'];ui.backend.system.nodes[0].workerSkills=[];
  ui.backend.system.nodes[0].engine.prompts.router='preserved compatibility text from other editor';
  ui.backend.hook=({path,method})=>path==='/api/system'&&method==='PUT'?Response.json({error:'系统配置版本已更新'},{status:409}):null;
  ui.submit('unit-form');await until(()=>ui.id('system-conflict-review')&&!ui.id('system-conflict-review').hidden,'explicit review');
  ui.id('composition-page').querySelector('[data-action="accept-latest"]').click();ui.backend.hook=null;
  ui.submit('unit-form');await until(()=>ui.backend.system.revision===5&&!ui.id('unit-form'),'metadata saved after review');
  assert.equal(ui.backend.system.nodes[0].name,'保留的组织名');assert.deepEqual(ui.backend.system.nodes[0].workerTools,['glob']);
  assert.deepEqual(ui.backend.system.nodes[0].workerSkills,[]);
  assert.equal(ui.backend.system.nodes[0].engine.prompts.router,'preserved compatibility text from other editor');
  for(const key of ['worker','communication','scope','delivery'])assert.equal(ui.backend.system.nodes[0].engine.prompts[key],oldEngine.prompts[key]);
});

test('standalone Session navigation waits for a matching host acknowledgement and rejects forged or refused replies',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/engine/prompts');await until(()=>ui.engine.current,'engine');
  const target=new JSDOM('<body></body>',{url:'http://organization.invalid/'});t.after(()=>target.window.close());
  const opened=[];ui.w.open=(url,name)=>{opened.push({url,name});return target.window;};
  let completed=false;const opening=ui.engine.current.options.openSession('native-session-1').then(()=>{completed=true;});
  assert.deepEqual(opened,[{url:'http://organization.invalid/?jarvis-session=native-session-1',name:'_blank'}]);
  const answer={type:'jarvis:session:opened',version:1,requestId:'deep-link',sessionId:'native-session-1',ok:true};
  ui.w.dispatchEvent(new ui.w.MessageEvent('message',{origin:'http://foreign.invalid',source:target.window,data:answer}));
  ui.w.dispatchEvent(new ui.w.MessageEvent('message',{origin:ui.w.location.origin,source:ui.w,data:answer}));
  await delay(0);assert.equal(completed,false,'an opened window is not proof of workspace navigation');
  ui.w.dispatchEvent(new ui.w.MessageEvent('message',{origin:ui.w.location.origin,source:target.window,data:answer}));
  await opening;assert.equal(completed,true);
  const refused=ui.engine.current.options.openSession('missing-session');
  ui.w.dispatchEvent(new ui.w.MessageEvent('message',{origin:ui.w.location.origin,source:target.window,
    data:{...answer,sessionId:'missing-session',ok:false,error:'Session catalog refused'}}));
  await assert.rejects(refused,/Session catalog refused/);
  ui.w.open=()=>null;await assert.rejects(ui.engine.current.options.openSession('native-session-1'),/弹出窗口/);
});

test('iframe Session navigation sends a scoped request and only accepts its exact parent source and correlated acknowledgement',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/engine/prompts');await until(()=>ui.engine.current,'engine');
  const parent=new JSDOM('<body></body>',{url:'http://organization.invalid/'});t.after(()=>parent.window.close());
  Object.defineProperty(ui.w,'parent',{value:parent.window,configurable:true});
  const sent=[];parent.window.postMessage=(message,origin)=>sent.push({message,origin});
  const opening=ui.engine.current.options.openSession('native-session-2');
  assert.equal(sent.length,1);assert.equal(sent[0].origin,'http://organization.invalid');
  assert.deepEqual(Object.keys(sent[0].message).sort(),['requestId','sessionId','type','version']);
  assert.equal(sent[0].message.type,'jarvis:session:open');assert.equal(sent[0].message.sessionId,'native-session-2');
  const answer={...sent[0].message,type:'jarvis:session:opened',ok:true};
  ui.w.dispatchEvent(new ui.w.MessageEvent('message',{origin:ui.w.location.origin,source:parent.window,data:answer}));
  await opening;
  await assert.rejects(ui.engine.current.options.openSession('../unsafe'),/标识无效/);
});

test('organization Worker summaries use actual Settings capacity and refresh without a node revision, never displaying the old mirror as current',async t=>{
  const ui=await openOrganization(t,organizationRoute);await until(()=>ui.id('composition-page').querySelector('[data-worker-capacity="root"]'),'Worker capacity');
  const root=()=>ui.id('composition-page').querySelector('[data-worker-owner="root"]');
  assert.match(root().textContent,/可同时执行的任务数未同步/);assert.doesNotMatch(root().textContent,/最多同时执行 3/);
  const revision=ui.backend.system.revision;
  ui.backend.execution.root={evalModel:null,workerModel:null,maxWorkers:7,directory:'/actual/root'};
  ui.w.document.dispatchEvent(new ui.w.Event('visibilitychange'));
  await until(()=>root().textContent.includes('最多同时执行 7 个任务'),'actual configuration read');
  assert.equal(ui.backend.system.revision,revision);
  root().querySelector('[data-action="topology-pool-toggle"]').click();
  assert.match(root().textContent,/最多同时执行 7 个任务/);
  ui.backend.execution.root.maxWorkers=9;ui.w.document.dispatchEvent(new ui.w.Event('visibilitychange'));
  await until(()=>root().querySelector('[data-worker-capacity]').textContent==='最多同时执行 9 个任务'&&root().querySelector('[data-worker-capacity-detail]').textContent.includes('最多同时执行 9 个任务'),'updated Settings without node revision');
  ui.backend.execution.root=null;ui.w.document.dispatchEvent(new ui.w.Event('visibilitychange'));
  await until(()=>root().textContent.includes('可同时执行的任务数未同步'),'missing actual projection');
  assert.doesNotMatch(root().textContent,/最多同时执行 [379]|同时执行 [379] 个/);
});

test('node metadata saves omit read-only execution projections and preserve initialized legacy routing fields',async t=>{
  const ui=await openOrganization(t,organizationRoute);await until(()=>ui.id('composition-page').querySelector('[data-brain-id="root"]'),'overview');
  ui.backend.execution.root={evalModel:null,workerModel:null,maxWorkers:7,directory:'/actual/root'};
  await ui.go(organizationRoute+'/root/organization');await until(()=>ui.id('field-name'),'metadata');
  const original=structuredClone(ui.backend.system.nodes[0]);ui.input('field-name','组织新名称');ui.submit('unit-form');
  await until(()=>ui.backend.system.revision===4&&!ui.id('unit-form'),'metadata saved');
  const saved=ui.requests.find(request=>request.method==='PUT'&&request.path==='/api/system');
  assert.deepEqual(saved.body,{revision:3,update:{id:'root',changes:{name:'组织新名称'}}});
  assert.equal(ui.backend.system.nodes[0].concurrency,original.concurrency);assert.deepEqual(ui.backend.system.nodes[0].roleModels,original.roleModels);
  assert.equal(ui.backend.execution.root.maxWorkers,7);assert.equal(ui.backend.system.nodes[0].name,'组织新名称');
  const savedIndex=ui.requests.indexOf(saved);
  assert.equal(ui.requests[savedIndex+1].method,'GET','a committed update is read back before showing success');
  assert.match(ui.id('composition-toast').textContent,/组织信息已保存.*页面已更新.*下次启动后生效/);
});

test('metadata conflict review resubmits only edited fields and preserves newer names, descriptions and model selections',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/organization');await until(()=>ui.id('field-name'),'metadata');
  ui.input('field-name','我修改的名称');
  ui.backend.system.revision=4;
  const actual=ui.backend.system.nodes[1];actual.description='其他窗口的新职责';actual.brainName='其他窗口的新大脑';actual.model={provider:'other',model:'new',reasoningEffort:'low'};
  ui.backend.hook=({path,method,body})=>path==='/api/system'&&method==='PUT'&&body.revision!==ui.backend.system.revision
    ?Response.json({error:'系统配置版本已更新'},{status:409}):null;
  ui.submit('unit-form');await until(()=>!ui.id('system-conflict-review').hidden,'conflict');
  ui.id('composition-page').querySelector('[data-action="accept-latest"]').click();
  assert.equal(ui.id('field-description').value,'其他窗口的新职责');
  ui.submit('unit-form');await until(()=>!ui.id('unit-form'),'reviewed save');
  assert.deepEqual(ui.requests.filter(request=>request.method==='PUT').map(request=>request.body),[
    {revision:3,update:{id:'child',changes:{name:'我修改的名称'}}},
    {revision:4,update:{id:'child',changes:{name:'我修改的名称'}}},
  ]);
  assert.equal(ui.backend.system.nodes[1].description,'其他窗口的新职责');assert.equal(ui.backend.system.nodes[1].brainName,'其他窗口的新大脑');
  assert.deepEqual(ui.backend.system.nodes[1].model,actual.model);
});

test('an existing department selects its new direct parent, retains blocked drafts and confirms the saved live relationship',async t=>{
  const tree=[{id:'root',parent:null},{id:'old',parent:'root'},{id:'new',parent:'root'},
    {id:'research',parent:'old',name:'研究'},{id:'leaf',parent:'research'}];
  const ui=await openOrganization(t,organizationRoute+'/research/organization',{tree});
  await until(()=>ui.id('field-name'),'department editor');
  const parent=ui.id('field-parent');assert.ok(parent,'saved departments expose their real parent editor');
  assert.deepEqual([...parent.options].map(item=>item.value).sort(),['new','old','root']);
  assert.equal(parent.value,'old');ui.input('field-parent','new');
  ui.backend.hook=({path,method})=>path==='/api/system'&&method==='PUT'
    ?Response.json({error:'请等待研究的旧工单结束：等待人工，工单 ticket-old。旧工单继续沿原路径处理。'},{status:409}):null;
  ui.submit('unit-form');await until(()=>ui.id('form-error')&&!ui.id('form-error').hidden,'blocked move');
  assert.match(ui.id('form-error').textContent,/等待人工.*ticket-old/);
  assert.equal(ui.id('field-parent').value,'new');assert.equal(ui.w.compositionUI.isDirty(),true);
  assert.equal(ui.backend.system.nodes.find(node=>node.id==='research').parent,'old');
  ui.backend.hook=null;ui.submit('unit-form');await until(()=>!ui.id('unit-form'),'move saved');
  assert.deepEqual(ui.requests.filter(request=>request.method==='PUT').at(-1).body,{revision:3,update:{id:'research',changes:{parent:'new'}}});
  assert.equal(ui.backend.system.nodes.find(node=>node.id==='research').parent,'new');
  assert.match(ui.id('composition-toast').textContent,/上级已更新.*历史/);
  await ui.go(organizationRoute+'/research/organization');await until(()=>ui.id('field-parent'),'reopen department');
  assert.equal(ui.id('field-parent').value,'new');
});

test('a failed readback preserves the committed metadata draft and distinguishes saved state from confirmation',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/organization');await until(()=>ui.id('field-name'),'metadata');
  let written=false;
  const refresh=Promise.withResolvers();
  ui.backend.hook=({path,method,query})=>{
    if(path==='/api/system'&&method==='PUT')written=true;
    if(written&&path==='/api/system'&&method==='GET'&&query.get('view')==='topology')return refresh.promise;
  };
  ui.input('field-name','已经落盘的新名称');ui.submit('unit-form');
  await until(()=>ui.id('draft-indicator').textContent==='已保存，刷新确认中','refresh pending');
  assert.equal(ui.id('unit-form').inert,true);
  refresh.resolve(Response.json({error:'暂时无法刷新'},{status:503}));
  await until(()=>ui.id('form-error').textContent.includes('已保存，但未能刷新确认')&&!ui.id('unit-form').inert,'readback failure');
  assert.equal(ui.backend.system.revision,4);assert.equal(ui.backend.system.nodes[1].name,'已经落盘的新名称');
  assert.equal(ui.id('draft-indicator').textContent,'已保存，但未能刷新确认');assert.equal(ui.id('field-name').value,'已经落盘的新名称');
  assert.doesNotMatch(ui.id('unit-form').textContent,/刷新确认中/);
  assert.equal(ui.w.compositionUI.isDirty(),true);assert.doesNotMatch(ui.id('composition-toast').textContent,/已保存/);
});

test('concurrent organization removal retains the metadata draft and prevents rebasing a deleted identity',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/organization');await until(()=>ui.id('field-name'),'metadata');
  ui.input('field-name','被删除组织的未保存草稿');
  ui.backend.system.revision=4;ui.backend.system.nodes=ui.backend.system.nodes.filter(node=>node.id!=='child');
  ui.backend.hook=({path,method})=>path==='/api/system'&&method==='PUT'?Response.json({error:'系统配置版本已更新'},{status:409}):null;
  ui.submit('unit-form');await until(()=>!ui.id('system-conflict-review').hidden,'removed conflict');
  assert.equal(ui.id('field-name').value,'被删除组织的未保存草稿');assert.equal(ui.w.compositionUI.isDirty(),true);
  assert.match(ui.id('form-error').textContent,/组织已在其他位置移除.*草稿已保留/);
  const accept=ui.id('composition-page').querySelector('[data-action="accept-latest"]');assert.equal(accept.disabled,true);
  // A stale enabled control or synthetic replay must also keep the removed organization out of the saved tree.
  accept.disabled=false;accept.click();
  assert.equal(ui.id('field-name').value,'被删除组织的未保存草稿');assert.equal(ui.backend.system.nodes.some(node=>node.id==='child'),false);
  assert.equal(ui.id('composition-page').querySelector('[data-action="accept-latest"]').disabled,true);
  assert.equal(ui.requests.filter(request=>request.method==='PUT').length,1);
});

test('forged, incomplete and mismatching save receipts never clear metadata drafts or claim success',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/organization');await until(()=>ui.id('field-name'),'metadata');
  ui.input('field-name','保留的草稿');
  for(const change of [value=>({...value,revision:3}),value=>({...value,saved:{...value.saved,instanceId:'root'}}),
    value=>({...value,saved:{...value.saved,fields:['model']}}),value=>({...value,nodes:ui.backend.system.nodes})]){
    ui.backend.hook=({path,method})=>path==='/api/system'&&method==='PUT'?Response.json(change({...ui.backend.system,revision:4,
      nodes:ui.backend.system.nodes.map(node=>node.id==='child'?{...node,name:'保留的草稿'}:node),
      saved:{instanceId:'child',fields:['name'],effect:'next-start'},view:'configuration'})):null;
    ui.submit('unit-form');await until(()=>ui.id('draft-indicator').textContent==='保存结果待核对'&&!ui.id('unit-form').inert,'unverified receipt');
    assert.equal(ui.id('field-name').value,'保留的草稿');assert.equal(ui.backend.system.revision,3);assert.equal(ui.w.compositionUI.isDirty(),true);
    assert.match(ui.id('form-error').textContent,/无法确认保存结果/);
  }
});

const desktopModelCatalog=()=>({refreshable:true,groups:[
  {id:'desktop:first-fixture',desktopProvider:'first-fixture',name:'订阅模型来源',models:[{id:'same-model',name:'相同显示名称',description:'原始模型说明',reasoning:{efforts:[{id:'low',name:'Low'},{id:'max',name:'Max'}]}}]},
  {id:'desktop:second-fixture',desktopProvider:'second-fixture',name:'API 模型来源',models:[{id:'same-model',name:'相同显示名称',badge:{text:'API',tone:'info'},reasoning:{efforts:[{id:'low',name:'Low'}]}}]},
  {id:'desktop:other',name:'其他来源',models:['a','b','c'].map(id=>({id,name:id}))},
]});

test('root Jarvis model picker searches desktop sources, saves the exact provider pair and retains other role settings',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/root/jarvis/model',{modelCatalog:desktopModelCatalog()});
  const roles=structuredClone(ui.backend.system.nodes.map(node=>node.roleModels));
  ui.id('setting-model-toggle').click();ui.id('setting-model-model-entry').click();
  const picker=ui.id('setting-model-panel');
  ui.input('setting-model-search','first-fixture');
  assert.equal(ui.id('setting-model-results').querySelectorAll('[role="option"]').length,1);
  assert.equal(ui.id('setting-model-results').querySelector('[role="option"]').dataset.provider,'desktop:first-fixture');
  assert.equal(ui.id('settings-save').disabled,true,'search is not a configuration edit');
  ui.input('setting-model-search','');
  picker.querySelector('[data-provider="desktop:second-fixture"]').click();
  assert.equal(ui.id('setting-endpoint').value,'desktop:second-fixture');
  assert.equal(ui.id('setting-model').value,'same-model');
  assert.equal(ui.id('setting-reasoning').value,'default','an unsupported old level is not copied to the other provider');
  ui.id('setting-model-toggle').click();ui.id('setting-model-effort-entry').click();
  picker.querySelector('[data-effort="low"]').click();
  assert.equal(ui.id('setting-reasoning').value,'low');
  assert.equal(ui.backend.state.model.value.endpoint,'provider','selection remains a draft until Save');
  ui.input('setting-timeout','150');ui.submit('settings-form');
  await until(()=>ui.backend.state.model.revision===3&&!ui.id('settings-form').inert,'desktop model saved');
  assert.equal(ui.backend.state.model.value.endpoint,'desktop:second-fixture');
  assert.equal(ui.backend.state.model.value.reasoning,'low');
  assert.equal(ui.backend.state.model.value.model,'same-model');assert.equal(ui.backend.state.model.value.timeout,'150');
  assert.deepEqual(ui.backend.system.nodes.map(node=>node.roleModels),roles);
  assert.doesNotMatch(picker.textContent,/desktop:/,'internal routing prefixes are not model source labels');
  ui.input('setting-timeout','180');ui.backend.state.models={groups:[],available:false,refreshable:true,status:'桌面暂未连接'};
  if(ui.id('setting-model-panel').hidden)ui.id('setting-model-toggle').click();
  ui.id('setting-model-model-entry').click();
  picker.querySelector('.model-catalog-refresh').click();
  await until(()=>picker.querySelector('.model-catalog-feedback').textContent==='桌面暂未连接','offline catalog read');
  assert.equal(ui.id('setting-model-results').querySelectorAll('[role="option"]').length,0);
  assert.match(picker.querySelector('.model-catalog-warning').textContent,/保留当前配置/);
  assert.equal(ui.id('setting-endpoint').value,'desktop:second-fixture');assert.equal(ui.id('setting-model').value,'same-model');
  assert.equal(ui.id('setting-timeout').value,'180','a catalog refresh preserves unrelated form drafts');
  assert.equal(ui.backend.state.model.value.timeout,'150');
});

test('child Jarvis model search does not dirty the organization and its saved desktop selection stays isolated from Router, Worker and chat',async t=>{
  const ui=await openOrganization(t,organizationRoute+'/child/jarvis',{modelCatalog:desktopModelCatalog()});
  await until(()=>ui.id('brain-model-toggle'),'child model picker');
  const original=structuredClone(ui.backend.system.nodes.find(node=>node.id==='child'));
  const chat=structuredClone(ui.backend.state.model);
  ui.id('brain-model-toggle').click();ui.id('brain-model-model-entry').click();ui.input('brain-model-search','相同显示名称');
  assert.equal(ui.w.compositionUI.isDirty(),false);
  const picker=ui.id('brain-model-panel');assert.equal(ui.id('brain-model-results').querySelectorAll('[role="option"]').length,2);
  picker.querySelector('[data-provider="desktop:first-fixture"]').click();
  assert.equal(ui.w.compositionUI.isDirty(),true);
  assert.equal(ui.id('field-brainModelProvider').value,'desktop:first-fixture');assert.equal(ui.id('field-brainModelId').value,'same-model');
  assert.equal(ui.id('field-brainReasoningEffort').value,'max','the supported level stays exact');
  ui.submit('unit-form');await until(()=>ui.backend.system.revision===4&&!ui.id('unit-form'),'child model saved');
  const saved=ui.backend.system.nodes.find(node=>node.id==='child');
  assert.deepEqual(saved.model,{provider:'desktop:first-fixture',model:'same-model',reasoningEffort:'max'});
  assert.deepEqual(saved.roleModels,original.roleModels);assert.deepEqual(ui.backend.state.model,chat);
});

test('organization editor checks global name uniqueness across branches with NFKC and case folding',async t=>{
  const tree=[
    {id:'root',parent:null,name:'集团中枢'},
    {id:'dept-a',parent:'root',name:'研发中心'},
    {id:'leaf-a',parent:'dept-a',name:'TTJF-测试部'},
    {id:'dept-b',parent:'root',name:'运营中心'},
  ];
  const ui=await openOrganization(t,organizationRoute+'/dept-b/organization',{tree});
  await until(()=>ui.id('field-name'),'dept-b editor');
  ui.input('field-name',' ｔｔｊｆ-测试部 ');
  ui.submit('unit-form');
  await until(()=>ui.id('form-error')&&!ui.id('form-error').hidden,'global name collision error');
  assert.match(ui.id('form-error').textContent,/已被「集团中枢 \/ 研发中心 \/ TTJF-测试部」使用/);
  assert.equal(ui.requests.some(r=>r.method==='PUT'),false);
  ui.input('field-name','唯一运营中心');
  ui.submit('unit-form');
  await until(()=>!ui.id('unit-form'),'unique rename saved');
  assert.equal(ui.backend.system.nodes.find(n=>n.id==='dept-b').name,'唯一运营中心');
});

test('quick-move dialog shows org tree selector, path preview, full grouped blockers, and preserves selection across retry',async t=>{
  const tree=[
    {id:'root',parent:null,name:'集团中枢'},
    {id:'old',parent:'root',name:'旧事业部'},
    {id:'new',parent:'root',name:'新事业部'},
    {id:'research',parent:'old',name:'研发中心'},
    {id:'leaf',parent:'research',name:'测试小组'},
  ];
  const blockers=Array.from({length:15},(_,i)=>({
    kind:'ticket',
    instanceId:i<8?'research':'old',
    organization:i<8?'研发中心':'旧事业部',
    ticketId:`TK-${100+i}`,
    title:`阻塞任务 ${i+1}`,
    status:i%2===0?'awaiting_input':'running',
  }));
  const ui=await openOrganization(t,organizationRoute,{tree});
  await until(()=>ui.d.querySelector('[data-action="move-org-open"][data-id="research"]'),'rail quick-move trigger');
  assert.equal(ui.d.querySelector('[data-action="move-org-open"][data-id="root"]'),null,'root does not expose quick move');

  ui.d.querySelector('[data-action="move-org-open"][data-id="research"]').click();
  await until(()=>ui.id('org-move-modal'),'quick-move dialog opened');

  assert.equal(ui.d.querySelector('[data-action="move-select-parent"][data-id="research"]').disabled,true);
  assert.equal(ui.d.querySelector('[data-action="move-select-parent"][data-id="leaf"]').disabled,true);
  assert.equal(ui.d.querySelector('[data-action="move-select-parent"][data-id="new"]').disabled,false);

  ui.d.querySelector('[data-action="move-select-parent"][data-id="new"]').click();
  await until(()=>ui.id('org-move-modal').textContent.includes('集团中枢 / 新事业部 / 研发中心'),'updated target path preview');
  assert.match(ui.id('org-move-modal').textContent,/集团中枢 \/ 旧事业部 \/ 研发中心/);
  assert.match(ui.id('org-move-modal').textContent,/1 个下级组织/);

  ui.backend.hook=async({method,path})=>{
    if(method==='PUT'&&path==='/api/system'){
      return new Response(JSON.stringify({error:'请等待相关组织的旧工单与会话结束后再移动：摘要…；另有 3 项。',blockers}),{status:409,headers:{'Content-Type':'application/json'}});
    }
  };
  ui.d.querySelector('[data-action="move-dialog-confirm"]').click();
  await until(()=>ui.id('org-move-blockers')&&!ui.id('org-move-blockers').hidden,'blockers panel rendered');

  assert.equal(ui.id('org-move-blockers').querySelectorAll('.org-blocker-item').length,15);
  assert.ok(ui.id('org-move-blockers').querySelector('a[href="#logs?trace=ticket%3Aresearch%3ATK-100"]'),'ticket trace link present');
  assert.ok(ui.id('org-move-blockers').querySelector('a[href="#settings/organization/research/organization"]'),'org link present');
  assert.equal(ui.d.querySelector('[data-action="move-select-parent"][data-id="new"]').getAttribute('aria-selected'),'true','selected target preserved after 409');
  assert.match(ui.d.querySelector('[data-action="move-dialog-confirm"]').textContent,/重试移动/);

  ui.backend.hook=null;
  ui.d.querySelector('[data-action="move-dialog-confirm"]').click();
  await until(()=>!ui.id('org-move-modal'),'move dialog closed after retry');
  assert.equal(ui.backend.system.nodes.find(n=>n.id==='research').parent,'new');
});

test('quick-move button refuses silently dropping dirty editor drafts',async t=>{
  const tree=[
    {id:'root',parent:null,name:'集团中枢'},
    {id:'dept',parent:'root',name:'研发中心'},
  ];
  const ui=await openOrganization(t,organizationRoute+'/dept/organization',{tree});
  await until(()=>ui.id('field-name')&&ui.d.querySelector('[data-action="move-org-open"][data-id="dept"]'),'editor header move trigger');
  ui.input('field-name','未保存名称');
  ui.d.querySelector('[data-action="move-org-open"][data-id="dept"]').click();
  assert.equal(ui.id('org-move-modal'),null);
  assert.match(ui.id('composition-toast').textContent,/请先保存或取消当前编辑草稿/);
});

async function assertCopyRequestBlocked(ui, action) {
  const helpers = ui.w.jarvisCompositionHelpers;
  const target = ui.d.querySelector(`[data-action="${action}"]`);
  assert.equal(target.disabled, false, action + ' is available before a conflicting operation starts');
  const before = ui.requests.length;
  helpers.setServiceBusy(true);
  try {
    target.click();
    await delay(0);
    assert.deepEqual(ui.requests.slice(before), [], action + ' must not start a competing request');
    assert.equal(helpers.isBusy(), true);
  } finally {
    helpers.setServiceBusy(false);
  }
}

test('copy commit and recovery respect a pending organization start and cannot release another operation’s lock',async t=>{
  const ui = await openOrganization(t, organizationRoute);
  const helpers = ui.w.jarvisCompositionHelpers;
  const start = Promise.withResolvers(), commit = Promise.withResolvers();
  const action = name => ui.d.querySelector(`[data-action="${name}"]`);
  const writes = () => ui.requests.filter(r => r.method !== 'GET').map(r => r.method + ' ' + r.path);
  const invalidCount = '<span data-bad-count>invalid</span>';
  ui.backend.system.nodes[1].origin = { kind:'copy', sourceId:'root', requestId:'previous-copy' };
  ui.backend.hook = ({ method, path }) => {
    if (path.endsWith('/copy-seed/status')) return Response.json({ state:'failed', reason:'配置尚未生效' });
    if (path.endsWith('/copy-context')) return Response.json({
      revision:3, defaultParent:'root', repositories:[], units:[{ sourceId:'child', parentId:'root', name:'研发' }],
    });
    if (path === '/api/system/copy-plan') return Response.json({
      digest:'test-plan', units:[{ sourceId:'child', node:{ name:'新研发' }, skillFileCount:invalidCount }],
      untouched:[{ location:'SKILL.md', from:'研发', count:invalidCount }],
    });
    if (path === '/api/system/root/start' && method === 'POST') return start.promise;
    if (path === '/api/system' && method === 'PUT') return commit.promise;
  };
  helpers.installSnapshot(ui.backend.system);
  await ui.go(organizationRoute+'/child/organization');
  await until(()=>action('copy-seed-discard'),'recovery actions');
  await ui.w.jarvisCopyUI.openCopyDialog('child');
  action('copy-to-preview').click();
  await until(()=>action('copy-commit'),'copy preview');
  assert.equal(ui.d.querySelector('[data-bad-count]'),null);
  assert.match(ui.id('org-copy-modal').textContent,/0 个技能文件/);
  assert.match(ui.id('org-copy-modal').textContent,/按原样复制.*「研发」0 处/s);
  ui.requests.length = 0;
  ui.d.querySelector('[data-action="rail-start"][data-id="root"]').click();
  await until(()=>writes().includes('POST /api/system/root/start'),'real start request pending');
  helpers.setServiceBusy(false);
  assert.equal(helpers.isBusy(),true,'an unmatched helper release cannot unlock the native start');
  action('copy-commit').click();
  action('copy-seed-discard').click();
  action('copy-seed-reapply').click();
  assert.deepEqual(writes(),['POST /api/system/root/start']);
  assert.equal(action('copy-commit').disabled,false,'blocked actions stay available for retry');
  helpers.setServiceBusy(true);
  helpers.setServiceBusy(true);
  start.resolve(Response.json({...ui.backend.system, runtime:{ instances:[{ instanceId:'root', phase:'running', pid:43 }] }}));
  await until(()=>ui.id('composition-toast').textContent.includes('已启动'),'start finished');
  helpers.setServiceBusy(false);
  assert.equal(helpers.isBusy(),true);
  action('copy-commit').click();
  action('copy-seed-discard').click();
  assert.deepEqual(writes(),['POST /api/system/root/start']);
  helpers.setServiceBusy(false);
  assert.equal(helpers.isBusy(),false);
  action('copy-commit').click();
  await until(()=>writes().includes('PUT /api/system'),'commit started after unlock');
  helpers.setServiceBusy(false);
  helpers.setServiceBusy(true);
  helpers.setServiceBusy(false);
  assert.equal(ui.w.compositionUI.isBusy(),true);
  action('copy-seed-discard').click();
  action('copy-seed-reapply').click();
  assert.deepEqual(writes(),['POST /api/system/root/start','PUT /api/system']);
  commit.resolve(Response.json({error:'请检查名称'},{status:400}));
  await until(()=>!helpers.isBusy() && action('copy-commit'),'failed commit released its lock');
});

async function openCopyStartBatch(t, runtimes, connection) {
  const ui = await openOrganization(t, organizationRoute);
  const {system} = ui.backend;
  const action = name => ui.d.querySelector(`[data-action="${name}"]`);
  const units = runtimes.map(({instanceId}, i) => ({
    sourceId:i ? 'child-' + i : 'child', newId:instanceId, name:'新部门' + i,
  }));
  const starts = [], polls = new Map();
  const setTimer = ui.w.setTimeout, clearTimer = ui.w.clearTimeout.bind(ui.w);
  let nextTimer = 100000;
  // Drive the connection poll and its retry explicitly, independent of wall time.
  ui.w.setTimeout = (fn,ms,...args) => {
    if (![800,3000].includes(ms)) return setTimer(fn,ms,...args);
    polls.set(++nextTimer,fn);
    return nextTimer;
  };
  ui.w.clearTimeout = id => { if (!polls.delete(id)) clearTimer(id); };
  const poll = () => {
    assert.equal(polls.size,1,'one connection status check is scheduled');
    const [[id,fn]] = polls;
    polls.delete(id);
    return fn();
  };
  ui.backend.hook = async ({method,path,body}) => {
    if (path.endsWith('/copy-context')) return Response.json({
      revision:system.revision, defaultParent:'root', repositories:[],
      units:units.map(({sourceId},i) => ({sourceId, parentId:i ? 'child' : 'root', name:'原部门'+i})),
    });
    if (path === '/api/system/copy-plan') return Response.json({
      digest:'d'.repeat(64), units:units.map(({sourceId,name}) => ({sourceId,node:{name}})),
    });
    if (path === '/api/system' && method === 'PUT' && body.copy) {
      system.revision++;
      system.runtime.instances = runtimes;
      for (const unit of units) system.nodes.push({...system.nodes[1],id:unit.newId,name:unit.name});
      const followUps = connection ? [{
        kind:'connect-github',instanceId:units[0].newId,name:units[0].name,repository:'org/repo',
      }] : [];
      return Response.json({...system,saved:{units,followUps}});
    }
    if (path.endsWith('/superagent/settings')) return Response.json({
      sources:[{id:'github',revision:1,value:{enabled:false,config:{repository:'org/repo'}}}],
    });
    if (path.endsWith('/superagent/github/connection')) return Response.json(await connection(method));
    if (path.endsWith('/superagent/github/connection/cancel')) return Response.json({job:{id:body.id,status:'cancelled'}});
    const start = /^\/api\/system\/([^/]+)\/start$/.exec(path);
    if (start && method === 'POST') {
      starts.push(start[1]);
      Object.assign(runtimes.find(rt=>rt.instanceId === start[1]),{phase:'running',pid:123});
      return Response.json({...system,view:'topology'});
    }
  };
  await ui.w.jarvisCopyUI.openCopyDialog('child');
  action('copy-to-preview').click();
  await until(()=>action('copy-commit'),'copy preview');
  action('copy-commit').click();
  const button = () => action('copy-start-batch');
  const labels = () => [...ui.d.querySelectorAll('.org-copy-created-item .muted')].map(el=>el.textContent);
  await until(()=>button() && !ui.w.compositionUI.isBusy() && !labels()[0].includes('正在读取'),'copy startup controls');
  const batch = async () => {
    assert.equal(button().disabled,false);
    button().click();
    await until(()=>!ui.w.compositionUI.isBusy(),'batch start finished');
  };
  return {...ui,action,starts,button,labels,batch,poll,pollCount:()=>polls.size};
}

test('an initial GitHub read failure blocks startup through incomplete replies until confirmed idle', async t => {
  let view;
  const ui = await openCopyStartBatch(t,[{instanceId:'github-org',phase:'stopped'}],()=>{
    if (!view) throw new Error('连接状态读取超时');
    return view;
  });
  assert.equal(ui.button().disabled,true);
  assert.match(ui.labels()[0],/正在检查 GitHub/);
  for (view of [{available:false},{available:true,connection:{configured:true}},{job:{status:'unknown'}}]) {
    await ui.poll();
    assert.equal(ui.button().disabled,true);
    assert.equal(ui.action('copy-fu-connect').disabled,true);
    ui.button().click();
  }
  assert.deepEqual(ui.starts,[]);
  view = {available:true,job:null,connection:{configured:false}};
  await ui.poll();
  assert.equal(ui.action('copy-fu-connect').disabled,false);
  await ui.batch();
  assert.deepEqual(ui.starts,['github-org']);
});

test('an unconfirmed GitHub submission keeps polling and blocks only its organization until a terminal result', async t => {
  let view = {available:true,job:null,connection:{configured:false}};
  const ui = await openCopyStartBatch(t,[
    {instanceId:'github-org',phase:'stopped'}, {instanceId:'other-org',phase:'stopped'},
  ],method=>{
    if (method === 'POST') throw new Error('提交后连接中断');
    return view;
  });
  ui.action('copy-fu-connect').click();
  await until(()=>!ui.w.compositionUI.isBusy(),'connection request settled');
  assert.match(ui.labels()[0],/正在检查 GitHub/);
  await ui.batch();
  assert.deepEqual(ui.starts,['other-org']);
  for (view of [
    {available:true,job:null},
    {available:true,job:{id:'setup',status:'saving'}},
    {available:false,job:{id:'setup',status:'done'}},
    {connection:{configured:true}},
    {available:false,job:null,connection:{configured:true}},
    {available:true,job:{id:'setup'}},
  ]) {
    await ui.poll();
    assert.equal(ui.button().disabled,true,'incomplete progress must keep the start guard');
    assert.equal(ui.action('copy-fu-connect').disabled,true);
  }
  view = {available:true,job:{id:'setup',status:'done'}};
  await ui.poll();
  assert.match(ui.id('org-copy-modal').textContent,/已连接/);
  await ui.batch();
  assert.deepEqual(ui.starts,['other-org','github-org']);
});

test('a GitHub timeout after closing the dialog keeps rail startup disabled until a confirmed idle read', async t => {
  const submitted = Promise.withResolvers();
  const idle = {available:true,job:null,connection:{configured:false}};
  const ui = await openCopyStartBatch(t,[{instanceId:'github-org',phase:'stopped'}],
    method=>method === 'POST' ? submitted.promise : idle);
  ui.action('copy-fu-connect').click();
  await until(()=>ui.requests.some(r=>r.method === 'POST' && r.path.endsWith('/github/connection')),'GitHub request sent');
  ui.action('copy-dialog-close').click();
  assert.equal(ui.id('org-copy-modal'),null);
  submitted.reject(new Error('连接超时'));
  await until(()=>!ui.w.compositionUI.isBusy(),'connection submission timeout');
  const rail = () => ui.d.querySelector('[data-action="rail-start"][data-id="github-org"]');
  assert.equal(rail().disabled,true);
  assert.match(rail().title,/正在检查 GitHub/);
  assert.deepEqual(ui.starts,[]);
  await ui.poll();
  assert.equal(rail().disabled,false);
});

test('a GitHub cancellation without a confirmed result retains the job until the next terminal poll', async t => {
  let status = 'checking', cancel;
  const ui = await openCopyStartBatch(t,[{instanceId:'github-org',phase:'stopped'}],
    ()=>({available:true,job:{id:'setup',status}}));
  const api = ui.backend.hook;
  ui.backend.hook = request => request.path.endsWith('/github/connection/cancel') ? Response.json(cancel) : api(request);
  for (cancel of [{cancelled:false,job:{id:'setup',status:'cancelled'}},{cancelled:true,job:null},{}]) {
    ui.action('copy-fu-cancel').click();
    await until(()=>!ui.w.compositionUI.isBusy(),'cancellation request settled');
    assert.equal(ui.button().disabled,true);
    assert.doesNotMatch(ui.id('org-copy-modal').textContent,/已取消连接检查/);
    await ui.poll();
    assert.equal(ui.button().disabled,true);
  }
  status = 'failed';
  await ui.poll();
  assert.equal(ui.action('copy-fu-connect').disabled,false);
  await ui.batch();
  assert.deepEqual(ui.starts,['github-org']);
});

test('confirmed GitHub cancellation with a null job releases startup and stops polling immediately', async t => {
  const ui = await openCopyStartBatch(t,[{instanceId:'github-org',phase:'stopped'}],
    ()=>({available:true,job:{id:'job-a',status:'checking'}}));
  const api = ui.backend.hook;
  ui.backend.hook = request => request.path.endsWith('/github/connection/cancel')
    ? Response.json({available:true,cancelled:true,job:null}) : api(request);
  assert.equal(ui.button().disabled,true);
  assert.equal(ui.pollCount(),1);
  ui.action('copy-fu-cancel').click();
  await until(()=>!ui.w.compositionUI.isBusy(),'confirmed cancellation');
  assert.equal(ui.pollCount(),0);
  assert.equal(ui.button().disabled,false);
  assert.equal(ui.action('copy-fu-connect').disabled,false);
  assert.match(ui.id('org-copy-modal').textContent,/已取消连接检查/);
  await ui.batch();
  assert.deepEqual(ui.starts,['github-org']);
});

test('late GitHub cancellation for job A cannot unlock job B after the copy dialog closes', async t => {
  let view = {available:true,job:{id:'job-a',status:'checking'}};
  const ui = await openCopyStartBatch(t,[{instanceId:'github-org',phase:'stopped'}],()=>view);
  const api = ui.backend.hook, cancel = Promise.withResolvers();
  const rail = () => ui.d.querySelector('[data-action="rail-start"][data-id="github-org"]');
  ui.backend.hook = request => request.path.endsWith('/github/connection/cancel') ? cancel.promise : api(request);
  ui.action('copy-fu-cancel').click();
  await until(()=>ui.requests.some(r=>r.path.endsWith('/connection/cancel') && r.body.id === 'job-a'),'cancelling job A');
  ui.action('copy-dialog-close').click();
  assert.equal(ui.id('org-copy-modal'),null);
  view = {available:true,job:{id:'job-b',status:'saving'}};
  await ui.poll();
  cancel.resolve(Response.json({available:true,job:{id:'job-a',status:'cancelled'}}));
  await until(()=>!ui.w.compositionUI.isBusy(),'job A cancellation returned');
  assert.equal(rail().disabled,true);
  assert.match(rail().title,/正在保存 GitHub 设置/);
  assert.equal(ui.pollCount(),1);
  view = {available:true,job:null};
  await ui.poll();
  assert.equal(rail().disabled,false);
  assert.equal(ui.pollCount(),0);
});

test('copy startup treats pending as starting and ignores stale, unavailable or incomplete topology reads', async t => {
  const runtimes = [
    {instanceId:'queued',phase:'stopped',startup:{state:'pending'}},
    {instanceId:'accepted',phase:'stopped'},
    {instanceId:'lost',phase:'stopped'},
  ];
  const ui = await openCopyStartBatch(t,runtimes);
  const api = ui.backend.hook, system = ui.backend.system;
  let badRead;
  ui.backend.hook = async request => {
    if (badRead && request.method === 'GET' && request.query.get('view') === 'topology') {
      const mode = badRead;
      badRead = null;
      if (mode === 'timeout') throw new Error('读取超时');
      const instances = mode === 'missing' ? [] : runtimes.map(({instanceId})=>({instanceId,phase:'stopped'}));
      const revision = system.revision + (mode === 'stale' ? -1 : 1);
      return Response.json({available:mode !== 'unavailable',revision,runtime:{instances}});
    }
    if (request.path.endsWith('/accepted/start')) runtimes[1].startup = {state:'pending'};
    const response = await api(request);
    if (request.path.endsWith('/lost/start')) {
      // The main view already saw the start, but the copy dialog lost its response.
      ui.w.jarvisCompositionHelpers.installSnapshot(structuredClone(system),false);
      badRead = 'stale';
      throw new Error('启动响应超时');
    }
    return response;
  };
  badRead = 'missing';
  await ui.batch();
  assert.deepEqual(ui.starts,[],'a missing runtime cannot authorize a start from a cached stopped state');
  assert.equal(ui.button().textContent,'刷新启动状态');
  await ui.batch();
  assert.deepEqual(ui.starts,[],'a successful status refresh does not start an organization');
  assert.equal(ui.button().textContent,'一键启动新建组织');
  await ui.batch();
  assert.deepEqual(ui.starts,['accepted','lost']);
  assert.deepEqual(ui.labels(),['启动中','启动中','已启动']);
  for (const mode of ['unavailable','missing','timeout','stale']) {
    badRead = mode;
    await ui.batch();
    assert.equal(badRead,null);
    assert.deepEqual(ui.labels(),['启动中','启动中','已启动'],mode);
    assert.deepEqual(ui.starts,['accepted','lost'],mode);
  }
  for (const runtime of runtimes) Object.assign(runtime,{phase:'running',startup:{state:'ready'}});
  await ui.batch();
  assert.equal(ui.button().textContent,'已全部启动');
  assert.deepEqual(ui.starts,['accepted','lost']);
});

test('copy startup reconciles a lost start response with the latest runtime without a second POST', async t => {
  const runtimes = ['started','pending','blocked'].map(instanceId=>({instanceId,phase:'stopped'}));
  const ui = await openCopyStartBatch(t,runtimes);
  const api = ui.backend.hook;
  ui.backend.hook = async request => {
    const response = await api(request);
    if (request.method !== 'POST' || !request.path.endsWith('/start')) return response;
    if (request.path.endsWith('/pending/start')) runtimes[1].phase = 'starting';
    if (request.path.endsWith('/blocked/start')) runtimes[2].startup = {state:'blocked'};
    throw new Error('启动请求超时');
  };
  await ui.batch();
  assert.deepEqual(ui.starts,['started','pending','blocked']);
  assert.deepEqual(ui.labels(),['已启动','启动中','等待设置，暂不能启动']);
  assert.equal(ui.button().textContent,'刷新启动状态');
  runtimes[1].phase = 'running';
  runtimes[2].startup.state = 'ready';
  await ui.batch();
  assert.deepEqual(ui.starts,['started','pending','blocked']);
  assert.equal(ui.button().textContent,'已全部启动');
});

test('a confirmed failed copy startup retains the reason and allows an explicit retry', async t => {
  const runtime = {instanceId:'retry-org',phase:'stopped'};
  const ui = await openCopyStartBatch(t,[runtime]);
  const api = ui.backend.hook;
  ui.backend.hook = request => {
    if (request.method === 'POST' && request.path.endsWith('/start')) {
      runtime.phase = 'failed';
      return Response.json({error:'模型暂不可用'},{status:409});
    }
    return api(request);
  };
  await ui.batch();
  assert.deepEqual(ui.labels(),['启动受阻：模型暂不可用']);
  ui.backend.hook = api;
  await ui.batch();
  assert.deepEqual(ui.labels(),['已启动']);
  assert.equal(ui.requests.filter(r=>r.method === 'POST' && r.path.endsWith('/start')).length,2);
});

test('copy startup waits for GitHub checking and saving even with an old connection, while other organizations start', async t => {
  let status;
  const ui = await openCopyStartBatch(t, [
    {instanceId:'github-org',phase:'stopped'}, {instanceId:'other-org',phase:'stopped'},
  ], method => {
    if (method === 'POST') status = 'checking';
    return {connection:{configured:!!status},job:status ? {id:'setup',status} : null};
  });
  ui.action('copy-fu-connect').click();
  await until(()=>!ui.w.compositionUI.isBusy() && ui.labels()[0].includes('正在检查'),'checking GitHub');
  await ui.batch();
  assert.deepEqual(ui.starts,['other-org']);
  assert.equal(ui.button().disabled,true);
  status = 'saving';
  await ui.poll();
  assert.match(ui.labels()[0],/正在保存 GitHub 设置/);
  assert.equal(ui.button().disabled,true);
  ui.button().click();
  assert.deepEqual(ui.starts,['other-org']);
  status = 'connected';
  await ui.poll();
  await ui.batch();
  assert.deepEqual(ui.starts,['other-org','github-org']);
  assert.equal(ui.button().textContent,'已全部启动');
});

test('an existing GitHub job keeps rail startup disabled after closing the copy dialog until polling finishes', async t => {
  let status = 'saving';
  const ui = await openCopyStartBatch(t, [{instanceId:'github-org',phase:'stopped'}], () => {
    if (!status) throw new Error('暂时无法读取连接状态');
    return {connection:{configured:true},job:{id:'setup',status}};
  });
  assert.equal(ui.button().disabled,true);
  ui.action('copy-dialog-close').click();
  const rail = () => ui.d.querySelector('[data-action="rail-start"][data-id="github-org"]');
  assert.equal(rail().disabled,true);
  assert.match(rail().title,/正在保存 GitHub 设置/);
  status = null;
  await ui.poll();
  assert.equal(rail().disabled,true,'a failed status read does not finish the job');
  rail().click();
  assert.deepEqual(ui.starts,[]);
  status = 'connected';
  await ui.poll();
  assert.equal(rail().disabled,false);
  rail().click();
  await until(()=>!ui.w.compositionUI.isBusy(),'rail startup finished');
  assert.deepEqual(ui.starts,['github-org']);
});

test('a stale GitHub poll cannot reinstate the start restriction after a confirmed cancellation', async t => {
  const pending = Promise.withResolvers();
  const checking = {connection:{configured:false},job:{id:'setup',status:'checking'}};
  let reads = 0;
  const ui = await openCopyStartBatch(t, [{instanceId:'github-org',phase:'stopped'}],
    () => ++reads === 1 ? checking : pending.promise);
  const poll = ui.poll();
  await until(()=>reads === 2,'connection status request in progress');
  ui.action('copy-fu-cancel').click();
  await until(()=>!ui.w.compositionUI.isBusy() && !ui.button().disabled,'GitHub setup cancelled');
  pending.resolve(checking);
  await poll;
  await ui.batch();
  assert.deepEqual(ui.starts,['github-org']);
});

test('copy batch startup skips stopping, cleanup, blocked and active organizations using the latest runtime', async t => {
  const runtimes = ['stopping','cleanup','blocked','running','starting','eligible'].map(instanceId=>({instanceId,phase:'stopped'}));
  const ui = await openCopyStartBatch(t,runtimes);
  runtimes[0].phase = 'stopping';
  runtimes[1].cleanupPending = true;
  runtimes[2].startup = {state:'blocked'};
  runtimes[3].phase = 'running';
  runtimes[4].phase = 'starting';
  await ui.batch();
  assert.deepEqual(ui.starts,['eligible']);
  assert.deepEqual(ui.labels(),['停止中，请稍后启动','等待清理，暂不能启动','等待设置，暂不能启动','已启动','启动中','已启动']);
  assert.equal(ui.button().textContent,'刷新启动状态');
  runtimes[0].phase = 'stopped';
  runtimes[1].cleanupPending = false;
  delete runtimes[2].startup;
  await ui.batch();
  assert.deepEqual(ui.starts,['eligible'],'refresh does not submit new start requests');
  await ui.batch();
  assert.deepEqual(ui.starts,['eligible','stopping','cleanup','blocked']);
});

test('a failed editor status update releases its lock, and missing status elements allow a retry', async t => {
  const ui = await openOrganization(t, organizationRoute+'/child/organization');
  await until(()=>ui.id('field-name'),'metadata editor ready');
  const indicator = ui.id('draft-indicator');
  ui.input('field-name','更新后的研发部');
  let threwWhileBusy = false;
  Object.defineProperty(indicator, 'textContent', {
    configurable:true,
    set() {
      delete indicator.textContent;
      threwWhileBusy = ui.w.compositionUI.isBusy();
      throw new Error('状态暂时无法显示');
    },
  });
  ui.submit('unit-form');
  assert.equal(threwWhileBusy, true);
  assert.equal(ui.w.compositionUI.isBusy(), false);
  assert.equal(ui.id('unit-form').inert, false);
  assert.equal(ui.requests.some(r=>r.method==='PUT'), false);
  indicator.remove();
  ui.id('composition-toast').remove();
  ui.submit('unit-form');
  await until(()=>!ui.id('unit-form') && !ui.w.compositionUI.isBusy(),'save completed without the missing labels');
  assert.equal(ui.backend.system.nodes[1].name,'更新后的研发部');
  assert.equal(ui.requests.filter(r=>r.method==='PUT').length,1);
});

test('4-step copy dialog enforces uniqueness/length, updates excludedHits & planDigest, recovers lost response via requestId, and runs ordered follow-ups',async t=>{
  const tree=[
    {id:'root',parent:null,name:'集团中枢'},
    {id:'src-mgmt',parent:'root',name:'superjarvis-研发管理部'},
    {id:'src-dev',parent:'src-mgmt',name:'研发部'},
    {id:'existing-other',parent:'root',name:'已有独立组织'},
  ];
  const ui=await openOrganization(t,organizationRoute,{tree});
  const followUpState={
    connected:new Set(),
    enabled:new Set(),
    parentBound:new Set(),
    started:new Set(),
  };
  let planCallCount=0;
  let commitMode='conflict-with-plan-fail';
  let lastCreatedIds=[];
  let putCopyCalls=0;

  ui.backend.hook=async({method,path,body})=>{
    if(path==='/api/system/src-mgmt/copy-context'&&method==='GET'){
      return Response.json({
        available:true,
        revision:ui.backend.system.revision,
        source:'src-mgmt',
        defaultParent:'root',
        repositories:['org/superjarvis'],
        units:[
          {sourceId:'src-mgmt',parentId:'root',name:'superjarvis-研发管理部',hasGithub:true,repository:'org/superjarvis',hasParentRepository:false},
          {sourceId:'src-dev',parentId:'src-mgmt',name:'研发部',hasGithub:false,repository:null,hasParentRepository:true},
        ],
      });
    }
    if(path==='/api/system/copy-plan'&&method==='POST'){
      if(commitMode==='replan-error'){
        commitMode='lost-after-commit';
        return Response.json({error:'并发冲突：目标名称已被占用'},{status:409});
      }
      planCallCount++;
      const excluded=new Set(body.excludedHits||[]);
      const hit1='src-mgmt:prompts.communication:0:deadbeef';
      const hit2='src-mgmt:node.description:5:cafebabe';
      const hits=[hit1,hit2].map((id,idx)=>({
        id,
        sourceId:'src-mgmt',
        field:idx===0?'prompts.communication':'node.description',
        fieldLabel:idx===0?'沟通提示词':'组织职责',
        offset:idx*5,
        from:'SuperJarvis',
        to:'TTJF',
        contextBefore:'关于 ',
        contextAfter:' 流程',
        included:!excluded.has(id),
      }));
      const digest=`digest-${planCallCount}-${[...excluded].sort().join(',')}`;
      return Response.json({
        digest,
        units:[
          {sourceId:'src-mgmt',parentRef:{kind:'external',id:body.parent},node:{name:body.names['src-mgmt']},seed:{version:1},skillsDigest:'s1',skillFileCount:12},
          {sourceId:'src-dev',parentRef:{kind:'copied',sourceId:'src-mgmt'},node:{name:body.names['src-dev']},seed:null,skillsDigest:'s2',skillFileCount:0},
        ],
        hits,
        untouched:[{sourceId:'src-mgmt',locationKind:'skill',location:'.dsh/skills/sj/SKILL.md',from:'SuperJarvis',count:3,contextBefore:'',contextAfter:''}],
        warnings:[],
        followUps:[
          {kind:'connect-github',sourceId:'src-mgmt',name:body.names['src-mgmt'],repository:'org/ttjf'},
          {kind:'enable-github',sourceId:'src-mgmt',name:body.names['src-mgmt'],repository:'org/ttjf'},
          {kind:'select-parent-repository',sourceId:'src-dev',name:body.names['src-dev'],parentRef:{kind:'copied',sourceId:'src-mgmt'},repository:'org/ttjf'},
        ],
      });
    }
    if(path==='/api/system'&&method==='PUT'&&body.copy){
      putCopyCalls++;
      if(commitMode==='conflict-with-plan-fail'){
        commitMode='replan-error';
        ui.backend.system.revision++;
        return Response.json({error:'系统配置已在其他位置更新，请刷新后重试'},{status:409});
      }
      if(commitMode==='conflict-then-ok'){
        commitMode='lost-after-commit';
        ui.backend.system.revision++;
        return Response.json({error:'系统配置已在其他位置更新，请刷新后重试'},{status:409});
      }
      if(commitMode==='lost-after-commit'){
        commitMode='done';
        const reqId=body.copy.requestId;
        const mgmtNew={id:'copy-mgmt',parent:body.copy.parent,kind:'instance',name:body.copy.names['src-mgmt'],brainName:'贾维斯',description:'',capabilities:'',concurrency:2,workerTools:['read'],workerSkills:[],model:ui.backend.system.nodes[0].model,roleModels:{router:ui.backend.system.nodes[0].model,worker:ui.backend.system.nodes[0].model},origin:{requestId:reqId,sourceId:'src-mgmt',sourceName:'superjarvis-研发管理部'}};
        const devNew={id:'copy-dev',parent:'copy-mgmt',kind:'instance',name:body.copy.names['src-dev'],brainName:'贾维斯',description:'',capabilities:'',concurrency:2,workerTools:['read'],workerSkills:[],model:ui.backend.system.nodes[0].model,roleModels:{router:ui.backend.system.nodes[0].model,worker:ui.backend.system.nodes[0].model},origin:{requestId:reqId,sourceId:'src-dev',sourceName:'研发部'}};
        ui.backend.system.revision++;
        ui.backend.system.nodes=[...ui.backend.system.nodes,mgmtNew,devNew];
        lastCreatedIds=['copy-mgmt','copy-dev'];
        ui.backend.system.runtime.instances.push(...lastCreatedIds.map(instanceId=>({instanceId,phase:'stopped'})));
        return Response.json({error:'Gateway closed unexpectedly'},{status:502});
      }
    }
    const inst=/^\/api\/system\/instances\/([^/]+)\/superagent\/(.+)$/.exec(path);
    if(inst){
      const[,instId,sub]=inst;
      if(sub==='settings'&&method==='GET'){
        return Response.json({blocks:{policy:{revision:1},eval:{revision:1},executor:{revision:1}},sources:[{id:'github',kind:'github',revision:3,value:{enabled:followUpState.enabled.has(instId),config:{repository:instId==='copy-mgmt'?'org/ttjf':''}}}]});
      }
      if(sub==='settings/source:github'&&method==='PUT'){
        followUpState.enabled.add(instId);
        return Response.json({revision:4,value:body.value});
      }
      if(sub==='github/connection'&&method==='GET'){
        const configured=followUpState.connected.has(instId);
        return Response.json({available:true,tokenSupported:false,browserSupported:false,cli:'gh',connection:{repository:configured?'org/ttjf':'',login:configured?'tester':null,managed:false,configured},job:null});
      }
      if(sub==='github/connection'&&method==='POST'){
        followUpState.connected.add(instId);
        return Response.json({available:true,tokenSupported:false,browserSupported:false,cli:'gh',connection:{repository:body.repository,login:'tester',managed:false,configured:true},job:{id:'11111111-1111-4111-8111-111111111111',status:'connected',message:'Connected'}});
      }
      if(sub==='parent-repository'&&method==='GET'){
        return Response.json({revision:0,selected:followUpState.parentBound.has(instId)?{parentId:'copy-mgmt',repository:'org/ttjf',commit:'0'.repeat(40)}:null});
      }
      if(sub==='parent-repository'&&method==='PUT'){
        followUpState.parentBound.add(instId);
        return Response.json({revision:1,selected:{parentId:body.parentId,repository:body.repository,commit:'0'.repeat(40)}});
      }
      if(sub==='copy-seed/status'&&method==='GET'){
        return Response.json({state:'pending'});
      }
    }
    const startMatch=/^\/api\/system\/([^/]+)\/start$/.exec(path);
    if(startMatch&&method==='POST'){
      followUpState.started.add(startMatch[1]);
      ui.backend.system.runtime.instances.find(item=>item.instanceId === startMatch[1]).phase = 'starting';
      return Response.json({...ui.backend.system,available:true});
    }
  };

  await until(()=>ui.d.querySelector('[data-action="copy-org-open"][data-id="src-mgmt"]'),'copy button in rail');
  ui.d.querySelector('[data-action="copy-org-open"][data-id="src-mgmt"]').click();
  await until(()=>ui.id('org-copy-modal')&&ui.d.querySelector('[data-copy-name="src-mgmt"]'),'copy dialog step 1');

  const mgmtInput=ui.d.querySelector('[data-copy-name="src-mgmt"]');
  mgmtInput.value=' 已有独立组织 ';
  mgmtInput.dispatchEvent(new ui.w.Event('input',{bubbles:true}));
  assert.match(ui.id('org-copy-modal').textContent,/已被「集团中枢 \/ 已有独立组织」使用/);
  assert.equal(ui.d.querySelector('[data-action="copy-to-preview"]').disabled,true);

  mgmtInput.value='x'.repeat(41);
  mgmtInput.dispatchEvent(new ui.w.Event('input',{bubbles:true}));
  assert.match(ui.id('org-copy-modal').textContent,/组织名称最多 40 个字符/);
  assert.equal(ui.d.querySelector('[data-action="copy-to-preview"]').disabled,true);
  assert.equal(ui.d.querySelector('[data-copy-name="src-mgmt"]').maxLength,40);

  ui.input('org-copy-prefix','TTJF');
  ui.d.querySelector('[data-action="copy-apply-prefix"]').click();
  assert.equal(ui.d.querySelector('[data-copy-name="src-mgmt"]').value,'TTJF-研发管理部');
  assert.equal(ui.d.querySelector('[data-copy-name="src-dev"]').value,'TTJF-研发部');

  assert.equal(ui.d.querySelector('[data-action="copy-to-preview"]').disabled,true);
  assert.match(ui.id('org-copy-step1-hint').textContent,/请填写目标 GitHub 仓库/);

  const repoInput=ui.d.querySelector('[data-copy-repo="org/superjarvis"]');
  repoInput.value='not-a-valid-repo';
  repoInput.dispatchEvent(new ui.w.Event('input',{bubbles:true}));
  assert.equal(ui.d.querySelector('[data-action="copy-to-preview"]').disabled,true);
  assert.match(ui.d.querySelector('[data-copy-repo-row="org/superjarvis"]').textContent,/仓库格式无效/);

  repoInput.value='https://github.com/org/ttjf/';
  repoInput.dispatchEvent(new ui.w.Event('input',{bubbles:true}));
  assert.equal(ui.d.querySelector('[data-copy-repo-row="org/superjarvis"] .field-error'),null);
  assert.equal(ui.d.querySelector('[data-action="copy-to-preview"]').disabled,false);

  ui.d.querySelector('[data-action="copy-add-replace"]').click();
  const fromIn=ui.d.querySelector('[data-copy-replace-from="0"]');
  const toIn=ui.d.querySelector('[data-copy-replace-to="0"]');
  fromIn.value='SuperJarvis'; fromIn.dispatchEvent(new ui.w.Event('input',{bubbles:true}));
  toIn.value='TTJF'; toIn.dispatchEvent(new ui.w.Event('input',{bubbles:true}));

  ui.d.querySelector('[data-action="copy-to-preview"]').click();
  await until(()=>ui.d.querySelectorAll('[data-copy-hit]').length===2,'step 2 hits rendered');
  assert.match(ui.id('org-copy-modal').textContent,/\.dsh\/skills\/sj\/SKILL\.md/);

  const hitsBeforeReplan=planCallCount;
  assert.match(ui.id('org-copy-modal').textContent,/含原组织配置与提示词 · 12 个技能文件/);
  assert.match(ui.id('org-copy-modal').textContent,/默认配置 · 0 个技能文件/);
  const hitBoxes=[...ui.d.querySelectorAll('[data-copy-hit]')];
  assert.equal(hitBoxes.every(box=>box.checked),true);
  hitBoxes[1].checked=false;
  hitBoxes[1].dispatchEvent(new ui.w.Event('change',{bubbles:true}));
  await until(()=>{
    const btn=ui.d.querySelector('[data-action="copy-commit"]');
    return planCallCount>hitsBeforeReplan&&btn&&!btn.disabled&&!ui.d.querySelectorAll('[data-copy-hit]')[1]?.checked;
  },'re-planned after excluding hit');
  const lastPlanReq=ui.requests.filter(r=>r.path==='/api/system/copy-plan').at(-1).body;
  assert.deepEqual(lastPlanReq.excludedHits,[hitBoxes[1].dataset.copyHit]);

  // First 409 commit triggers failing copy-plan -> dialog must exit step3 cleanly back to step2 with error & enabled Close
  ui.d.querySelector('[data-action="copy-commit"]').click();
  assert.match(ui.id('org-copy-modal').textContent,/正在创建新组织并复制配置、权限和技能…/);
  await until(()=>{
    const closeBtn=ui.d.querySelector('.org-modal-head [data-action="copy-dialog-close"]');
    const commitBtn=ui.d.querySelector('[data-action="copy-commit"]');
    return ui.id('org-copy-error')?.textContent.includes('并发冲突')&&closeBtn&&!closeBtn.disabled&&commitBtn&&!commitBtn.disabled;
  },'returned to step 2 cleanly even when post-409 replan fails');
  assert.equal(ui.d.querySelectorAll('[data-copy-hit]')[1].checked,false,'exclusion preserved after 409 replan failure');

  ui.d.querySelector('[data-action="copy-commit"]').click();
  await until(()=>ui.d.querySelector('[data-follow-up="connect-github:copy-mgmt"]'),'recovered lost response via requestId into step 4');
  assert.equal(putCopyCalls,2,'no duplicate retry POST after lost response');

  assert.equal(ui.d.querySelector('[data-action="copy-fu-enable"]').disabled,true,'enable-github waits for connect-github');
  assert.equal(ui.d.querySelector('[data-action="copy-fu-parent-repo"]').disabled,true,'select-parent-repository waits for parent github');

  await assertCopyRequestBlocked(ui,'copy-fu-connect');
  ui.d.querySelector('[data-action="copy-fu-connect"]').click();
  await until(()=>followUpState.connected.has('copy-mgmt')&&!ui.d.querySelector('[data-action="copy-fu-enable"]').disabled,'connect-github unlocked enable-github');
  await assertCopyRequestBlocked(ui,'copy-fu-enable');
  ui.d.querySelector('[data-action="copy-fu-enable"]').click();
  await until(()=>followUpState.enabled.has('copy-mgmt')&&!ui.d.querySelector('[data-action="copy-fu-parent-repo"]').disabled,'enable-github unlocked select-parent-repository');
  await assertCopyRequestBlocked(ui,'copy-fu-parent-repo');
  ui.d.querySelector('[data-action="copy-fu-parent-repo"]').click();
  await until(()=>followUpState.parentBound.has('copy-dev'),'select-parent-repository completed');

  await assertCopyRequestBlocked(ui,'copy-start-batch');
  ui.d.querySelector('[data-action="copy-start-batch"]').click();
  await until(()=>!ui.w.compositionUI.isBusy()&&lastCreatedIds.every(id=>followUpState.started.has(id)),'all copied orgs received start requests');
  assert.equal(ui.d.querySelectorAll('.org-copy-created-item').length,2);
  for (const row of ui.d.querySelectorAll('.org-copy-created-item')) assert.match(row.textContent,/启动中/);
  assert.doesNotMatch(ui.id('org-copy-modal').textContent,/已全部启动|已启动/);
  assert.equal(ui.d.querySelector('[data-action="copy-start-batch"]').textContent,'刷新启动状态');
  for (const runtime of ui.backend.system.runtime.instances) runtime.phase='running';
  ui.d.querySelector('[data-action="copy-start-batch"]').click();
  await until(()=>!ui.w.compositionUI.isBusy(),'pending starts rechecked');
  assert.equal(ui.d.querySelector('[data-action="copy-start-batch"]').textContent,'已全部启动');
  assert.equal(ui.requests.filter(r=>r.method==='POST'&&r.path.endsWith('/start')).length,2,'refresh does not duplicate start requests');
});

test('copied organization resolves origin name from live node tree and uses real failed-seed recovery status shape',async t=>{
  const tree=[
    {id:'root',parent:null,name:'集团中枢'},
    {id:'src-mgmt',parent:'root',name:'superjarvis-研发管理部'},
    {id:'copied-org',parent:'root',name:'TTJF-研发管理部'},
  ];
  const ui=await openOrganization(t,organizationRoute+'/copied-org/organization',{tree});
  ui.backend.system.nodes=ui.backend.system.nodes.map(n=>n.id==='copied-org'?{...n,origin:{kind:'copy',requestId:'r1',sourceId:'src-mgmt'}}:n);
  let seedState={state:'failed',reason:'SQLITE_READONLY: mock schema failure',failedAt:'2026-12-10T10:00:00Z',origin:{sourceId:'src-mgmt',sourceName:'superjarvis-研发管理部'}};
  const actions=[];
  ui.backend.hook=async({method,path})=>{
    if(path==='/api/system/instances/copied-org/superagent/copy-seed/status'&&method==='GET'){
      return Response.json(seedState);
    }
    if(path==='/api/system/instances/copied-org/superagent/copy-seed/reapply'&&method==='POST'){
      actions.push('reapply');
      seedState={state:'applied'};
      return Response.json({applied:true});
    }
    if(path==='/api/system/instances/copied-org/superagent/copy-seed/discard'&&method==='POST'){
      actions.push('discard');
      seedState={state:'none'};
      return Response.json({discarded:true});
    }
    if(/^\/api\/system\/instances\/copied-org\/superagent\/(settings|github\/connection|parent-repository)$/.test(path)){
      return Response.json({available:false,blocks:{},connection:{configured:false},selected:null});
    }
  };
  await ui.go(organizationRoute);
  await ui.go(organizationRoute+'/copied-org/organization');
  await until(()=>ui.id('org-copy-failed-banner'),'failed seed recovery banner rendered');
  assert.match(ui.id('composition-page').textContent,/复制自 superjarvis-研发管理部/);
  assert.match(ui.id('org-copy-failed-banner').textContent,/SQLITE_READONLY/);

  ui.d.querySelector('[data-action="copy-seed-reapply"]').click();
  await until(()=>!ui.id('org-copy-failed-banner'),'reapply cleared failed seed banner');
  assert.deepEqual(actions,['reapply']);

  seedState={state:'failed',reason:'Corrupt seed digest',failedAt:'2026-12-10T10:01:00Z'};
  await ui.go(organizationRoute);
  await ui.go(organizationRoute+'/copied-org/organization');
  await until(()=>ui.id('org-copy-failed-banner')&&ui.id('org-copy-failed-banner').textContent.includes('Corrupt seed digest'),'failed seed banner re-shown on navigation');
  ui.d.querySelector('[data-action="copy-seed-discard"]').click();
  await until(()=>!ui.id('org-copy-failed-banner'),'discard cleared failed seed banner');
  assert.deepEqual(actions,['reapply','discard']);
});

test('copied parent organization banner one-click binds all unbound direct children sequentially',async t=>{
  const tree=[
    {id:'root',parent:null,name:'集团中枢'},
    {id:'src-mgmt',parent:'root',name:'superjarvis-研发管理部'},
    {id:'copy-mgmt',parent:'root',name:'TTJF-研发管理部'},
    {id:'copy-req',parent:'copy-mgmt',name:'TTJF-需求分析部'},
    {id:'copy-dev',parent:'copy-mgmt',name:'TTJF-研发部'},
  ];
  const ui=await openOrganization(t,organizationRoute+'/copy-mgmt/organization',{tree});
  ui.backend.system.nodes=ui.backend.system.nodes.map(n=>{
    if(['copy-mgmt','copy-req','copy-dev'].includes(n.id)){
      return{...n,origin:{kind:'copy',requestId:'req-batch',sourceId:'src-mgmt',sourceName:'superjarvis-研发管理部'}};
    }
    return n;
  });
  const bound=new Map();
  const putOrder=[];
  ui.backend.hook=async({method,path,body})=>{
    const m=/^\/api\/system\/instances\/([^/]+)\/superagent\/(.+)$/.exec(path);
    if(!m)return;
    const[,instId,sub]=m;
    if(sub==='copy-seed/status'&&method==='GET')return Response.json({state:'applied'});
    if(sub==='settings'&&method==='GET'){
      return Response.json({
        blocks:{policy:{revision:1},eval:{revision:1},executor:{revision:1}},
        sources:[{id:'github',kind:'github',revision:2,value:{enabled:instId==='copy-mgmt',config:{repository:instId==='copy-mgmt'?'org/ttjf':''}}}],
      });
    }
    if(sub==='github/connection'&&method==='GET'){
      const configured=instId==='copy-mgmt';
      return Response.json({available:true,tokenSupported:false,browserSupported:false,cli:'gh',connection:{repository:configured?'org/ttjf':'',login:configured?'tester':null,managed:false,configured},job:null});
    }
    if(sub==='parent-repository'&&method==='GET'){
      return Response.json({revision:bound.has(instId)?1:0,selected:bound.get(instId)||null});
    }
    if(sub==='parent-repository'&&method==='PUT'){
      putOrder.push({instId,parentId:body.parentId,repository:body.repository,revision:body.revision});
      const sel={parentId:body.parentId,repository:body.repository,commit:'a'.repeat(40)};
      bound.set(instId,sel);
      return Response.json({revision:1,selected:sel});
    }
  };
  await ui.go(organizationRoute);
  await ui.go(organizationRoute+'/copy-mgmt/organization');
  await until(()=>ui.d.querySelector('[data-action="copy-sync-children-parent-repo"]'),'batch bind button visible in parent banner');
  assert.match(ui.d.querySelector('[data-action="copy-sync-children-parent-repo"]').textContent,/一键为 2 个下级部门绑定上级仓库/);
  await assertCopyRequestBlocked(ui,'copy-sync-children-parent-repo');
  ui.d.querySelector('[data-action="copy-sync-children-parent-repo"]').click();
  await until(()=>putOrder.length===2&&!ui.d.querySelector('[data-action="copy-sync-children-parent-repo"]'),'all children bound and banner cleared');
  assert.deepEqual(putOrder,[
    {instId:'copy-req',parentId:'copy-mgmt',repository:'org/ttjf',revision:0},
    {instId:'copy-dev',parentId:'copy-mgmt',repository:'org/ttjf',revision:0},
  ]);
});

test('copy dialog step 4 offers one-click batch bind when 2+ child parent-repository steps are ready',async t=>{
  const ui=await openOrganization(t,organizationRoute,{tree:[
    {id:'root',parent:null,name:'集团中枢'},
    {id:'src-mgmt',parent:'root',name:'superjarvis-研发管理部'},
    {id:'src-req',parent:'src-mgmt',name:'需求分析部'},
    {id:'src-dev',parent:'src-mgmt',name:'研发部'},
  ]});
  const bound=[];
  ui.backend.hook=async({method,path})=>{
    if(path==='/api/system/src-mgmt/copy-context'&&method==='GET'){
      return Response.json({available:true,revision:ui.backend.system.revision,source:'src-mgmt',defaultParent:'root',repositories:[],units:[
        {sourceId:'src-mgmt',parentId:'root',name:'superjarvis-研发管理部',hasGithub:false,hasParentRepository:false},
        {sourceId:'src-req',parentId:'src-mgmt',name:'需求分析部',hasGithub:false,hasParentRepository:true},
        {sourceId:'src-dev',parentId:'src-mgmt',name:'研发部',hasGithub:false,hasParentRepository:true},
      ]});
    }
    if(path==='/api/system/copy-plan'&&method==='POST'){
      return Response.json({
        digest:'d'.repeat(64),
        units:[
          {sourceId:'src-mgmt',parentRef:{kind:'external',id:'root'},node:{name:'TTJF-研发管理部'},seed:null,skillsDigest:'s1',skillFileCount:0},
          {sourceId:'src-req',parentRef:{kind:'copied',sourceId:'src-mgmt'},node:{name:'TTJF-需求分析部'},seed:null,skillsDigest:'s2',skillFileCount:0},
          {sourceId:'src-dev',parentRef:{kind:'copied',sourceId:'src-mgmt'},node:{name:'TTJF-研发部'},seed:null,skillsDigest:'s3',skillFileCount:0},
        ],
        hits:[],untouched:[],warnings:[],
        followUps:[
          {kind:'select-parent-repository',sourceId:'src-req',name:'TTJF-需求分析部',parentRef:{kind:'copied',sourceId:'src-mgmt'},repository:'org/ttjf'},
          {kind:'select-parent-repository',sourceId:'src-dev',name:'TTJF-研发部',parentRef:{kind:'copied',sourceId:'src-mgmt'},repository:'org/ttjf'},
        ],
      });
    }
    if(path==='/api/system'&&method==='PUT'){
      ui.backend.system.revision++;
      return Response.json({
        ...ui.backend.system,
        saved:{effect:'added-stopped',requestId:'req-fu-all',units:[
          {sourceId:'src-mgmt',newId:'copy-mgmt',name:'TTJF-研发管理部'},
          {sourceId:'src-req',newId:'copy-req',name:'TTJF-需求分析部'},
          {sourceId:'src-dev',newId:'copy-dev',name:'TTJF-研发部'},
        ],followUps:[
          {kind:'select-parent-repository',instanceId:'copy-req',name:'TTJF-需求分析部',parentId:'copy-mgmt',repository:'org/ttjf'},
          {kind:'select-parent-repository',instanceId:'copy-dev',name:'TTJF-研发部',parentId:'copy-mgmt',repository:'org/ttjf'},
        ]},
      });
    }
    const m=/^\/api\/system\/instances\/([^/]+)\/superagent\/(.+)$/.exec(path);
    if(m){
      const[,instId,sub]=m;
      if(sub==='settings'&&method==='GET'){
        return Response.json({blocks:{policy:{revision:1},eval:{revision:1},executor:{revision:1}},sources:[{id:'github',kind:'github',revision:1,value:{enabled:true,config:{repository:'org/ttjf'}}}]});
      }
      if(sub==='github/connection'&&method==='GET'){
        return Response.json({available:true,connection:{configured:true,repository:'org/ttjf',login:'tester'},job:null});
      }
      if(sub==='parent-repository'&&method==='GET')return Response.json({revision:0,selected:null});
      if(sub==='parent-repository'&&method==='PUT'){bound.push(instId);return Response.json({revision:1,selected:{parentId:'copy-mgmt',repository:'org/ttjf',commit:'b'.repeat(40)}});}
    }
  };
  await until(()=>ui.d.querySelector('[data-action="copy-org-open"][data-id="src-mgmt"]'),'copy button');
  ui.d.querySelector('[data-action="copy-org-open"][data-id="src-mgmt"]').click();
  await until(()=>ui.d.querySelector('[data-action="copy-to-preview"]')?.disabled===false,'step 1 ready');
  ui.d.querySelector('[data-action="copy-to-preview"]').click();
  await until(()=>ui.d.querySelector('[data-action="copy-commit"]'),'step 2 ready');
  ui.d.querySelector('[data-action="copy-commit"]').click();
  await until(()=>ui.d.querySelector('[data-action="copy-fu-parent-repo-all"]'),'step 4 batch bind button');
  await assertCopyRequestBlocked(ui,'copy-fu-parent-repo-all');
  ui.d.querySelector('[data-action="copy-fu-parent-repo-all"]').click();
  await until(()=>bound.length===2&&!ui.d.querySelector('[data-action="copy-fu-parent-repo-all"]'),'all step 4 follow-ups bound sequentially');
  assert.deepEqual(bound,['copy-req','copy-dev']);
});

test('the external Router model has its own draft, busy guard and scope across navigation and metadata saves',async t=>{
  const ui=await openOrganization(t,organizationRoute);
  let mountCount=0,unmounted=0,dirty=false,busy=false,options;
  const change=(d,b=false)=>{dirty=d;busy=b;options.onDraftStateChange({dirty,busy});};
  ui.w.superagentSettings.mountSuperagentRouterModel=(target,opts)=>{
    mountCount++;options=opts;
    target.innerHTML='<input id="router-standin">';
    return {isDirty:()=>dirty,isBusy:()=>busy,discard:()=>change(false),unmount:()=>{unmounted++;}};
  };
  const current=organizationRoute+'/child/organization?focus=router';
  await ui.go(current);await until(()=>ui.id('router-standin'),'router editor');
  assert.equal(options.instanceId,'child');assert.equal(options.csrf,'fixture');
  ui.input('router-standin','new-router');change(true);ui.submit('unit-form');
  assert.equal(ui.requests.filter(r=>r.method==='PUT').length,0);
  await ui.go(organizationRoute+'/child/organization');
  assert.equal(mountCount,1);assert.equal(ui.id('router-standin').value,'new-router');
  await ui.go(organizationRoute+'/child/engine/eval');
  assert.equal(ui.id('settings-unsaved').hidden,false);ui.id('settings-stay').click();
  assert.equal(unmounted,0);assert.equal(ui.id('router-standin').value,'new-router');
  change(true,true);
  await ui.go(organizationRoute+'/root/organization');
  assert.equal(ui.w.location.hash,organizationRoute+'/child/organization');
  assert.equal(unmounted,0);change(false);
  assert.equal(ui.w.compositionUI.isDirty(),false,'editing Router inputs never dirties metadata');
  ui.input('field-name','元数据草稿');change(true);
  ui.submit('unit-form');assert.equal(ui.requests.filter(r=>r.method==='PUT').length,0);
  change(false);ui.submit('unit-form');await until(()=>unmounted===1,'saved metadata');
  assert.deepEqual(ui.requests.filter(r=>r.method==='PUT').map(r=>r.body.update),[{id:'child',changes:{name:'元数据草稿'}}]);
});

async function openRouterProjection(t) {
  const ui=await openOrganization(t,organizationRoute);
  let settings;
  ui.w.superagentSettings.mountSuperagentRouterModel=(_target,options)=>{
    settings=options;
    return {isDirty:()=>false,isBusy:()=>false,discard(){},unmount(){}};
  };
  await ui.go(organizationRoute+'/child/organization');
  await until(()=>settings?.instanceId==='child','child Router');
  const child=ui.backend.system.nodes[1];
  ui.backend.hook=({path,method,body})=>{
    if(path==='/api/system/child' && method==='GET')return Response.json({
      available:true,instanceId:'child',node:child,revision:ui.backend.system.revision,
    });
    if(path==='/api/system' && method==='PUT' && body.revision!==ui.backend.system.revision)
      return Response.json({error:'系统配置版本已更新'},{status:409});
  };
  return {ui,child,async refresh(){
    child.execution={evalModel:{provider:'provider',model:'new-router'}};
    ui.backend.system.revision=4;
    settings.onSettingsChanged();
    await until(()=>ui.w.jarvisCompositionHelpers.node('child').execution?.evalModel?.model==='new-router','Router projection');
  }};
}

for (const edited of [false,true]) test('a Router refresh preserves the metadata version when another tab renamed the organization '+(edited?'after typing':'before typing'),async t=>{
  const {ui,child,refresh}=await openRouterProjection(t);
  if(edited)ui.input('field-name','本窗口的草稿');
  child.name='另一个窗口更新的组织名称';
  await refresh();
  assert.equal(ui.id('field-name').value,edited?'本窗口的草稿':'研发');
  if(!edited)ui.input('field-name','本窗口的草稿');
  ui.submit('unit-form');
  await until(()=>ui.id('system-conflict-review')?.hidden===false,'explicit conflict review');
  assert.match(ui.id('system-conflict-review').textContent,/另一个窗口更新的组织名称/);
  assert.equal(ui.id('field-name').value,'本窗口的草稿');
  assert.equal(ui.backend.system.nodes[1].name,'另一个窗口更新的组织名称');
  assert.deepEqual(ui.requests.filter(r=>r.method==='PUT').map(r=>r.body),[
    {revision:3,update:{id:'child',changes:{name:'本窗口的草稿'}}},
  ]);
});

test('a Router refresh can accept an unrelated revision only after comparing the unchanged metadata',async t=>{
  const {ui,refresh}=await openRouterProjection(t);
  ui.backend.system.nodes[0].name='另一个窗口更新的集团名称';
  await refresh();
  ui.input('field-name','本窗口的新部门名');
  ui.submit('unit-form');
  await until(()=>!ui.id('unit-form'),'scoped save after Router refresh');
  assert.equal(ui.backend.system.nodes[0].name,'另一个窗口更新的集团名称');
  assert.deepEqual(ui.requests.filter(r=>r.method==='PUT').map(r=>r.body),[
    {revision:4,update:{id:'child',changes:{name:'本窗口的新部门名'}}},
  ]);
});

test('switching organizations after a Router refresh uses the matching topology and revision together',async t=>{
  const {ui,refresh}=await openRouterProjection(t);
  ui.backend.system.nodes[0].name='其他页面保存的集团名';
  await refresh();
  await ui.go(organizationRoute+'/root/organization');
  await until(()=>ui.id('field-name')?.value==='其他页面保存的集团名','new root metadata');
  assert.equal(ui.requests.filter(r=>r.method==='PUT').length,0);
});
