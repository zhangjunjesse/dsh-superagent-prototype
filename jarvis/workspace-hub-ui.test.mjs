import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { Store } from './store.mjs';
import { mutateProject, readProjectsMattersView } from './projects-matters.mjs';

const read = file => readFileSync(new URL('./public/' + file, import.meta.url), 'utf8');
const workRef = 'JW-abc000000001';
const repo = { alias: 'game', kind: 'git', localPath: '/Projects/game', defaultBranch: 'main', writePolicy: 'worktree' };
const folder = { alias: 'art', kind: 'folder', localPath: '/Design/art', writePolicy: 'small-snapshot' };
const assets = sources => ({ sources, dependencyCache: { strategy: 'auto' }, env: { inheritHost: true } });
const project = { id: 'proj-game', name: '游戏', mode: 'sj', assets: assets([repo, folder]) };
const matter = { id: 'm-game', title: '调整游戏画面', projectId: project.id, status: 'done', activeWorkRef: workRef, workRefs: [workRef] };
const git = { revName: 'r1', kind: 'git-tree', changedFiles: ['game.js', 'src/<img src=x>.ts'], summary: '更新场景' };
const directory = { revName: 'r2', kind: 'directory', changes: [{ path: '图标.png' }] };
const versions = (...revisions) => ({ workRef, revisions, currentRev: revisions.at(-1)?.revName, latestLandings: [], latestWritebacks: [] });
const revisionPath = 'revisions/' + workRef;
const response = (status, obj) => Response.json(obj, { status });

async function until(check, label) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('等待超时 ' + label);
    await delay(5);
  }
}

// Use the real browser client (including its /jarvis URL and CSRF handling),
// both real project UIs and the same in-memory project Store as the UI suite.
// Only the workspace operations and HTTP transport are controlled here.
async function open(t, routes = {}, options = {}) {
  const { window: w } = new JSDOM(read('index.html'), {
    url: 'http://example.invalid/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true,
  });
  const d = w.document;
  const store = new Store(':memory:');
  const calls = [], errors = [];
  const initial = { projects: [project], matters: [matter], trash: [] };
  store.save('projects-matters', 0, initial);
  const latest = async () => readProjectsMattersView(store, {
    readOrganizationDirectory: () => ({ organizations: [{ id: 'art', name: '美术部', parentId: 'root' }] }),
  });
  const byId = id => d.getElementById(id);
  const find = (label, within = d) => [...within.querySelectorAll('button')].find(node => node.textContent === label);
  const click = (label, within) => {
    const node = find(label, within);
    assert.ok(node, '找不到按钮 ' + label);
    node.click();
    return node;
  };
  const fill = (node, value) => {
    node.value = value;
    node.dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  const all = path => calls.filter(call => call.path === path);
  const posts = () => calls.filter(call => call.method === 'POST');
  const card = () => d.querySelector('#pm-sheet-overlay .pm-wh-delivery');
  const show = async (id = matter.id) => {
    pm.openMatter(id);
    await until(() => card() && !card().hidden, '显示交付版本');
    return card();
  };
  w.addEventListener('error', event => errors.push(event.error || event.message));
  t.after(() => {
    w.close();
    store.close();
    assert.deepEqual(errors, []);
  });
  w.fetch = async (url, { method, headers, body } = {}) => {
    const path = url.replace('/jarvis/api/workspace-hub/', '');
    const data = body && JSON.parse(body);
    calls.push({ path, method, data, headers });
    if (!url.startsWith('/jarvis/api/')) errors.push('缺少 /jarvis 前缀 ' + url);
    if (method !== 'GET' && new Headers(headers).get('x-jarvis-csrf') !== 'page-token') errors.push('缺少页面验证 ' + url);
    if (url === '/jarvis/api/state') return options.stateResponse?.() ?? Response.json({
      projectsMatters: true, csrf: 'page-token', workspaceHub: true, ...options.state,
    });
    if (url === '/jarvis/api/projects-matters') return Response.json(options.snapshot || await latest());
    if (url === '/jarvis/api/projects-matters/projects') {
      try {
        if (options.save) return options.save(data);
        return Response.json(await mutateProject(store, data));
      } catch (error) {
        errors.push(error.message);
        return response(400, { error: error.message });
      }
    }
    if (method === 'GET' && path === 'status' && !Object.hasOwn(routes, path)) {
      return Response.json({ recoverySlots: [] });
    }
    if (!Object.hasOwn(routes, path)) {
      errors.push('意外请求 ' + method + ' ' + path);
      return response(404, { error: '找不到记录' });
    }
    const route = routes[path];
    const result = typeof route === 'function' ? await route(data) : route;
    return result instanceof Response ? result : Response.json(result);
  };
  const names = ['identity', 'workspace-hub-ui', 'projects-matters', 'project-hub'];
  const scripts = [...d.scripts].map(script => script.getAttribute('src').slice(1, -3)).filter(name => names.includes(name));
  assert.deepEqual(scripts, names);
  for (const name of scripts) {
    const script = d.createElement('script');
    script.textContent = read(name + '.js');
    d.body.append(script);
  }
  const pm = w.jarvisProjectsMatters;
  await until(() => pm?.getState().loaded, '读取项目');
  const enter = (route = '#projects') => {
    byId('projects-page').hidden = false;
    w.projectHubUI.enter(route);
  };
  return { w, d, pm, calls, all, posts, show, card, enter, fill, byId, find, click, latest };
}

const saves = ui => ui.all('/jarvis/api/projects-matters/projects');
function detected({ writePolicy, ...source }, fields = {}) {
  return { detected: { ...source, recommendedWritePolicy: writePolicy, ...fields } };
}
async function identify(ui, address, form = ui.d) {
  const input = form.querySelector('.pm-wh-assets input');
  assert.equal(input.closest('[hidden]'), null, '输入框应已展开');
  ui.fill(input, address);
  ui.click('自动识别', form);
  await until(() => !input.closest('fieldset').disabled, '自动识别');
}

test('未开放目录功能时，两个页面都不显示目录、交付和清理，也不发出相关请求', async t => {
  for (const workspaceHub of [undefined, false, 'true', 1]) {
    const ui = await open(t, {}, { state: { workspaceHub } });
    ui.byId('pm-add-project-btn').click();
    ui.pm.openMatter(matter.id);
    ui.enter('#projects/item/' + matter.id);
    ui.byId('ph-new-project-btn').click();
    await delay(0);
    for (const id of ['pm-create-project-form', 'pm-sheet-overlay', 'ph-drawer-body', 'ph-project-form']) {
      assert.ok(ui.byId(id), id);
    }
    assert.equal(ui.d.querySelector('.pm-wh-assets, .pm-wh-delivery, .pm-wh-cleanup'), null);
    assert.deepEqual(ui.calls.map(call => call.path), ['/jarvis/api/state', '/jarvis/api/projects-matters']);
  }
});

test('页面打开后启用或关闭目录功能，已打开的界面同步更新，旧按钮失效', async t => {
  const ui = await open(t, { [revisionPath]: versions(git) }, { state: { workspaceHub: false } });
  const client = ui.w.eval('jarvis');
  const setEnabled = async workspaceHub => {
    client.state = { ...client.state, workspaceHub };
    await ui.pm.refresh();
    if (workspaceHub) await until(() => count('.pm-wh-delivery:not([hidden])') === 2, '两处交付操作可用');
  };
  const count = selector => ui.d.querySelectorAll(selector).length;
  ui.byId('pm-add-project-btn').click();
  ui.pm.openMatter(matter.id);
  ui.enter('#projects/item/' + matter.id);
  ui.byId('ph-new-project-btn').click();
  await setEnabled(true);
  assert.equal(count('.pm-wh-assets'), 2);
  assert.equal(count('.pm-wh-cleanup'), 2);
  assert.equal(count('.pm-wh-delivery:not([hidden])'), 2);
  const merge = ui.find('合并到分支');
  const clean = ui.byId('pm-wh-cleanup');
  const input = ui.d.querySelector('.pm-wh-assets input');
  ui.fill(input, folder.localPath);
  const detect = ui.find('自动识别');
  await setEnabled(false);
  assert.equal(count('.pm-wh-assets, .pm-wh-delivery, .pm-wh-cleanup'), 0);
  const before = ui.calls.length;
  for (const button of [merge, clean, detect]) button.click();
  assert.equal(ui.calls.length, before);
  await setEnabled(true);
  assert.equal(count('.pm-wh-assets'), 2);
  assert.equal(count('.pm-wh-cleanup'), 2);
  assert.equal(count('.pm-wh-delivery:not([hidden])'), 2);
});

test('状态未变化时保留目录功能，权限取消后丢弃迟到的版本、识别结果和清理统计', async t => {
  const options = {};
  const reading = Promise.withResolvers(), identifying = Promise.withResolvers(), counting = Promise.withResolvers();
  const routes = {
    [revisionPath]: () => reading.promise, detect: () => identifying.promise, 'legacy-workspaces': () => counting.promise,
  };
  const ui = await open(t, routes, options);
  const client = ui.w.eval('jarvis');
  ui.enter('#projects/item/' + matter.id);
  ui.byId('ph-new-project-btn').click();
  await until(() => ui.d.querySelector('#ph-project-form .pm-wh-assets'), '打开项目设置');
  const form = ui.byId('ph-project-form');
  ui.fill(form.querySelector('.pm-wh-assets input'), folder.localPath);
  ui.click('自动识别', form);
  ui.byId('ph-wh-cleanup').click();
  assert.deepEqual([revisionPath, 'detect', 'legacy-workspaces'].map(key => ui.all(key).length), [1, 1, 1]);
  options.stateResponse = () => new Response(null, { status: 304 });
  const unchanged = await client.api('/api/state', 'GET', undefined, undefined, undefined, { etag: '"old"' });
  assert.equal(unchanged.notModified, true);
  assert.ok(ui.byId('ph-wh-cleanup'));
  delete options.stateResponse;
  options.state = { workspaceHub: undefined };
  await client.refresh();
  await delay(0);
  assert.equal(ui.d.querySelector('.pm-wh-assets, .pm-wh-delivery, .pm-wh-cleanup'), null);
  routes[revisionPath] = versions(directory);
  options.state.workspaceHub = true;
  await client.refresh();
  await until(() => ui.find('写回原目录'), '恢复目录功能');
  reading.resolve(versions(git));
  identifying.resolve(detected(folder));
  counting.resolve({ totalBytes: 2048, organizations: [{ id: 'art', bytes: 2048, count: 1 }] });
  await delay(10);
  assert.ok(ui.find('写回原目录'));
  assert.equal(ui.find('合并到分支'), undefined);
  assert.equal(ui.d.querySelector('#ph-project-form .pm-wh-list li'), null);
  assert.equal(ui.find('清理旧工作区'), undefined);
});

test('后台直接读取完整状态时可开启或关闭目录功能，迟到的旧状态不能重新开启', async t => {
  const options = { state: { workspaceHub: false } };
  const ui = await open(t, {}, options);
  const client = ui.w.eval('jarvis');
  assert.equal(ui.byId('pm-wh-cleanup'), null);
  options.state.workspaceHub = true;
  await client.api('/api/state');
  assert.ok(ui.byId('pm-wh-cleanup'));
  const earlier = Promise.withResolvers();
  options.stateResponse = () => earlier.promise;
  const firstRead = client.api('/api/state');
  delete options.stateResponse;
  await client.api('/api/state');
  earlier.resolve(Response.json({ projectsMatters: true, workspaceHub: false }));
  await firstRead;
  assert.ok(ui.byId('pm-wh-cleanup'));
  const old = Promise.withResolvers();
  options.stateResponse = () => old.promise;
  const pending = client.refresh();
  delete options.stateResponse;
  options.state.workspaceHub = undefined;
  await client.api('/api/state');
  assert.equal(ui.byId('pm-wh-cleanup'), null);
  old.resolve(Response.json({ projectsMatters: true, workspaceHub: true }));
  await pending;
  assert.notEqual(client.state.workspaceHub, true);
  assert.equal(ui.d.querySelector('.pm-wh-cleanup'), null);
});

test('刷新时同时切换会话并开启目录功能，交付卡使用新会话且只查询一次', async t => {
  const options = {
    state: { workspaceHub: false, binding: { conversationId: 'before' } },
    snapshot: { revision: 1, projects: [project], matters: [matter] },
  };
  const ui = await open(t, { [revisionPath]: versions(git) }, options);
  ui.pm.openMatter(matter.id);
  assert.equal(ui.card(), null);
  options.state = { workspaceHub: true, binding: { conversationId: 'after' } };
  await ui.w.eval('jarvis').refresh();
  await until(() => ui.find('合并到分支'), '在新会话中显示版本');
  const card = ui.card();
  await ui.pm.refresh();
  assert.equal(ui.card(), card);
  assert.equal(ui.all(revisionPath).length, 1);
});

test('新建项目自动识别，附加目录只读，保存后可编辑、移除，展示信息不混入项目字段', async t => {
  const routes = {
    detect: ({ input }) => input === repo.localPath ? detected(repo, {
      envFiles: ['.env', '.env.local'], packageManager: 'pnpm', hasSubmodules: true, estimatedBytes: 1048576,
    }) : detected(folder),
    preflight: { ok: true, checks: [], warnings: [], diskFreeBytes: 2 ** 30 },
  };
  const ui = await open(t, routes);
  const { byId, fill, click, d, pm } = ui;
  assert.equal(ui.calls.length, 2);
  byId('pm-add-project-btn').click();
  fill(byId('pm-new-proj-name'), '全新项目');
  const form = byId('pm-create-project-form');
  assert.match(form.textContent, /项目目录与素材/);
  assert.equal(form.querySelector('.pm-wh-assets input').placeholder, '粘贴本机目录路径或 Git 仓库地址');
  await identify(ui, repo.localPath);
  assert.deepEqual(ui.posts()[0].data, { input: repo.localPath });
  for (const text of ['Git 仓库', '默认分支 main', 'pnpm', '.env.local', '子模块', '1 MB']) assert.ok(form.textContent.includes(text));
  const entry = form.querySelector('.pm-wh-entry');
  assert.ok(entry.hidden);
  click('添加附加目录');
  assert.equal(entry.hidden, false);
  assert.equal(d.activeElement, entry.querySelector('input'));
  fill(d.activeElement, '/Design/unused');
  click('取消添加');
  assert.ok(entry.hidden);
  assert.equal(entry.querySelector('input').value, '');
  click('添加附加目录');
  await identify(ui, folder.localPath);
  assert.ok(entry.hidden);
  assert.match(form.textContent, /普通文件夹.*只读/);
  const additional = { ...folder, writePolicy: 'readonly-link' };
  click('检查目录');
  await until(() => form.textContent.includes('磁盘剩余 1 GB'), '检查草稿目录');
  assert.deepEqual(ui.all('preflight')[0].data, { scopes: [{ sources: [repo, additional] }] });
  byId('pm-submit-new-proj-btn').click();
  await until(() => !byId('pm-create-project-form'), '创建项目');
  const saved = saves(ui)[0];
  assert.equal(saved.method, 'PUT');
  assert.deepEqual(saved.data.assets, assets([repo, additional]));
  assert.deepEqual((await ui.latest()).projects.find(p => p.id === saved.data.id).assets, saved.data.assets);
  byId('pm-proj-settings-btn').click();
  assert.match(byId('pm-edit-project-form').textContent, /Projects\/game.*Design\/art/);
  click('检查目录');
  await until(() => d.querySelector('.pm-wh-notice').textContent.includes('目录可用'), '检查已保存的目录');
  assert.deepEqual(ui.all('preflight')[1].data, { projectIds: [saved.data.id] });
  click('移除');
  click('移除');
  byId('pm-save-proj-btn').click();
  await until(() => !byId('pm-edit-project-form'), '保存空列表');
  assert.deepEqual(saves(ui)[1].data.assets, assets([]));
  assert.equal(pm.getProject(saved.data.id).assets.sources.length, 0);
});

test('不填目录也可以创建，只修改名称时不提交目录，增添来源时保留旧设置', async t => {
  const ui = await open(t);
  ui.byId('pm-add-project-btn').click();
  ui.fill(ui.byId('pm-new-proj-name'), '没有目录');
  ui.byId('pm-submit-new-proj-btn').click();
  await until(() => !ui.byId('pm-create-project-form'), '创建无目录的项目');
  assert.equal('assets' in saves(ui)[0].data, false);
  assert.deepEqual(ui.posts(), []);
  const original = { sources: [{ ...folder, required: false }], dependencyCache: { strategy: 'offline' },
    env: { inheritHost: false, extra: { LANG: 'zh_CN' } } };
  const options = { snapshot: { revision: 3, projects: [{ ...project, assets: original }], matters: [] },
    save: () => response(409, { error: '这个名称已使用' }) };
  const edit = await open(t, { detect: detected(repo) }, options);
  edit.byId('pm-project-tab-proj-game').click();
  edit.byId('pm-proj-settings-btn').click();
  edit.fill(edit.byId('pm-edit-proj-name'), '新名称');
  edit.byId('pm-save-proj-btn').click();
  await until(() => !edit.pm.isSaving(), '保存被拒绝');
  assert.equal(saves(edit)[0].data.name, '新名称');
  assert.equal('assets' in saves(edit)[0].data, false);
  assert.match(edit.byId('pm-edit-project-form').textContent, /Design\/art/);
  edit.click('添加附加目录');
  await identify(edit, repo.localPath);
  edit.byId('pm-save-proj-btn').click();
  await until(() => !edit.pm.isSaving(), '再次保存被拒绝');
  assert.deepEqual(saves(edit)[1].data.assets, {
    ...original, sources: [...original.sources, { ...repo, writePolicy: 'readonly-link' }],
  });
});

test('项目管理中只改名或检查已有目录时，保存不会重写项目来源', async t => {
  const ui = await open(t, { preflight: { ok: true } });
  ui.enter('#projects/p/' + project.id);
  ui.d.querySelector('[data-ph-inner-tab="about"]').click();
  ui.byId('ph-edit-project-btn').click();
  const form = ui.byId('ph-project-form');
  await until(() => ui.find('检查目录', form), '显示项目目录');
  assert.equal(form.dataset.projectId, project.id);
  ui.click('检查目录', form);
  await until(() => form.textContent.includes('目录可用'), '检查已有目录');
  assert.deepEqual(ui.all('preflight')[0].data, { projectIds: [project.id] });
  ui.fill(ui.byId('ph-pm-name'), '美术资源');
  ui.byId('ph-pm-save').click();
  await until(() => !ui.byId('ph-project-form'), '项目改名');
  assert.equal('assets' in saves(ui)[0].data, false);
  const saved = (await ui.latest()).projects.find(item => item.id === project.id);
  assert.equal(saved.name, '美术资源');
  assert.deepEqual(saved.assets, project.assets);
});

test('已有目录和新目录的别名按 NFC 和大小写去重，检查变更时附带项目编号', async t => {
  const existing = [{ ...repo, alias: 'Cafe\u0301' }, { ...folder, alias: 'CAFÉ-2', writePolicy: 'readonly-link' }];
  const extra = { ...folder, alias: 'café', localPath: '/Design/cafe' };
  const ui = await open(t, { detect: detected(extra), preflight: { ok: true } }, {
    snapshot: { revision: 1, projects: [{ ...project, assets: assets(existing) }], matters: [] },
  });
  ui.byId('pm-project-tab-proj-game').click();
  ui.byId('pm-proj-settings-btn').click();
  const form = ui.byId('pm-edit-project-form');
  assert.ok(form.querySelector('.pm-wh-entry').hidden);
  ui.click('添加附加目录');
  await identify(ui, extra.localPath, form);
  ui.click('检查目录');
  await until(() => form.textContent.includes('目录可用'), '检查修改过的目录');
  const sources = [...existing, { ...extra, alias: 'café-3', writePolicy: 'readonly-link' }];
  assert.deepEqual(ui.all('preflight')[0].data, { scopes: [{ projectId: project.id, sources }] });
});

test('侧栏刷新时保留新建、编辑、空间清理按钮的焦点和清理确认状态', async t => {
  const ui = await open(t, { 'legacy-workspaces': { totalBytes: 12, organizations: [{ id: 'art', count: 1, bytes: 12 }] } });
  const keepFocus = async button => {
    button.focus();
    assert.equal(ui.d.activeElement, button);
    assert.equal((await ui.pm.refresh()).ok, true);
    assert.ok(button.isConnected);
    assert.equal(ui.d.activeElement, button);
    button.blur();
    await delay(5);
  };
  ui.byId('pm-add-project-btn').click();
  await keepFocus(ui.byId('pm-cancel-new-proj-btn'));
  ui.byId('pm-cancel-new-proj-btn').click();
  ui.byId('pm-project-tab-proj-game').click();
  ui.byId('pm-proj-settings-btn').click();
  await keepFocus(ui.byId('pm-save-proj-btn'));
  ui.byId('pm-wh-cleanup').click();
  await until(() => ui.find('清理旧工作区'), '清理按钮');
  ui.click('清理旧工作区');
  await keepFocus(ui.find('确认清理'));
  assert.ok(ui.find('确认清理'));
  assert.deepEqual(ui.posts(), []);
});

test('识别失败保留输入，回车重试，重绘期间不重复请求，也不能提前保存', async t => {
  const pending = Promise.withResolvers();
  const routes = { detect: () => response(400, { error: '无法访问' }) };
  const ui = await open(t, routes);
  ui.byId('pm-add-project-btn').click();
  ui.fill(ui.byId('pm-new-proj-name'), '资料项目');
  const field = ui.d.querySelector('.pm-wh-assets input');
  ui.click('自动识别');
  assert.equal(ui.posts().length, 0);
  assert.equal(ui.d.activeElement, field);
  await identify(ui, '/Design/art');
  assert.equal(field.value, '/Design/art');
  assert.match(ui.d.querySelector('.pm-wh-notice').textContent, /无法访问/);
  ui.byId('pm-submit-new-proj-btn').click();
  assert.equal(saves(ui).length, 0);
  routes.detect = () => pending.promise;
  field.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  ui.click('自动识别');
  await ui.pm.refresh();
  ui.byId('pm-submit-new-proj-btn').click();
  assert.equal(saves(ui).length, 0);
  assert.equal(ui.all('detect').length, 2);
  pending.resolve(detected(folder));
  await until(() => !field.closest('fieldset').disabled, '识别完成');
  assert.ok(field.isConnected);
  ui.click('添加附加目录');
  await identify(ui, '/Design/art');
  assert.match(field.closest('fieldset').textContent, /已经有/);
  assert.equal(ui.d.querySelectorAll('.pm-wh-list li').length, 1);
  ui.byId('pm-cancel-new-proj-btn').click();
  ui.byId('pm-add-project-btn').click();
  assert.equal(ui.d.querySelectorAll('.pm-wh-list li').length, 0);
});

test('识别、检查目录和清理时显示 4xx 和 503 的具体提示，过滤技术报错和内部用语', async t => {
  const routes = { 'legacy-workspaces': { totalBytes: 4, organizations: [{ id: 'art', bytes: 4, count: 1 }] } };
  const ui = await open(t, routes);
  ui.byId('pm-add-project-btn').click();
  const form = ui.byId('pm-create-project-form');
  const notice = form.querySelector('.pm-wh-notice');
  const cases = [
    [403, '你没有这个目录的访问权限。', true],
    [503, '项目所在的磁盘暂时无法访问。', true],
    [503, 'TypeError: Cannot read properties of undefined', false],
    [409, '回执处理失败，无法下发。', false],
  ];
  const checkNotice = (text, message, safe) => {
    assert.match(text, /\p{Script=Han}/u);
    assert.equal(text.includes(message), safe);
    assert.doesNotMatch(text, /TypeError|undefined|回执|下发/);
  };
  for (const [status, message, safe] of cases) {
    routes.detect = () => response(status, { error: message });
    await identify(ui, repo.localPath, form);
    checkNotice(notice.textContent, message, safe);
  }
  routes.detect = detected(repo);
  await identify(ui, repo.localPath, form);
  ui.byId('pm-wh-cleanup').click();
  const panel = ui.byId('pm-wh-cleanup-panel');
  await until(() => ui.find('清理旧工作区', panel), '读取清理统计');
  for (const [status, message, safe] of cases) {
    routes.preflight = routes['cleanup-legacy'] = () => response(status, { error: message });
    ui.click('检查目录', form);
    await until(() => !form.querySelector('.pm-wh-assets').disabled, '检查目录失败');
    checkNotice(notice.textContent, message, safe);
    ui.click('清理旧工作区', panel);
    ui.click('确认清理', panel);
    await until(() => ui.find('清理旧工作区', panel), '清理失败后重新统计');
    checkNotice(panel.querySelector('.pm-wh-notice').textContent, message, safe);
  }
});

test('项目管理弹窗可识别远程仓库，切换跟进方式后保留草稿，保存与再次编辑共用项目接口', async t => {
  const remote = { kind: 'git', remoteUrl: 'https://example.invalid/game.git', alias: 'game', writePolicy: 'worktree' };
  const routes = {
    detect: ({ input }) => detected(input.startsWith('https') ? remote : { ...folder, alias: 'GAME' }),
    preflight: { ok: false, checks: [{ ok: false, message: '无法访问图库' }], warnings: ['请检查磁盘空间'] },
  };
  const ui = await open(t, routes);
  const { click, byId, fill, d, w } = ui;
  ui.enter();
  byId('ph-new-project-btn').click();
  const body = () => byId('ph-project-form');
  await until(() => body()?.querySelector('.pm-wh-assets'), '项目管理中的目录设置');
  await identify(ui, remote.remoteUrl, body());
  assert.equal(w.projectHubUI.isDirty(), true);
  byId('ph-pm-mode').value = 'external';
  byId('ph-pm-mode').dispatchEvent(new w.Event('change'));
  await until(() => body().textContent.includes(remote.remoteUrl), '保留地址');
  fill(byId('ph-pm-name'), '远程项目');
  byId('ph-pm-save').click();
  await until(() => !body(), '项目弹窗保存完成');
  assert.deepEqual(saves(ui)[0].data.assets, assets([remote]));
  assert.equal(saves(ui)[0].data.mode, 'external');
  d.querySelector('[data-ph-inner-tab="about"]').click();
  byId('ph-edit-project-btn').click();
  d.querySelector('[data-ph-project-tab][aria-selected="true"]')?.removeAttribute('aria-selected');
  await until(() => body()?.textContent.includes(remote.remoteUrl), '重新打开项目设置');
  const projectId = saves(ui)[0].data.id;
  assert.equal(body().dataset.projectId, projectId);
  assert.equal(w.projectHubUI.isDirty(), false);
  click('添加附加目录', body());
  await identify(ui, folder.localPath, body());
  click('检查目录', body());
  await until(() => body().textContent.includes('请检查磁盘空间'), '预检提醒');
  assert.match(body().textContent, /无法访问图库/);
  const sources = [remote, { ...folder, alias: 'GAME-2', writePolicy: 'readonly-link' }];
  assert.deepEqual(ui.all('preflight')[0].data, { scopes: [{ projectId, sources }] });
  byId('ph-pm-save').click();
  await until(() => !body(), '修改已保存');
  assert.deepEqual(saves(ui)[1].data.assets, assets(sources));
  assert.equal(saves(ui)[1].data.id, saves(ui)[0].data.id);
});

test('取消项目管理弹窗后晚到的识别结果不会写进下个项目', async t => {
  const pending = Promise.withResolvers();
  const ui = await open(t, { detect: () => pending.promise });
  ui.enter();
  ui.byId('ph-new-project-btn').click();
  const field = () => ui.d.querySelector('#ph-project-form .pm-wh-assets input');
  await until(field, '新建窗口');
  ui.fill(field(), folder.localPath);
  ui.click('自动识别');
  ui.byId('ph-pm-cancel').click();
  ui.byId('ph-new-project-btn').click();
  await until(field, '再打开新建窗口');
  pending.resolve(detected(folder));
  await delay(10);
  assert.equal(field().value, '');
  assert.equal(ui.d.querySelector('#ph-project-form .pm-wh-list li'), null);
  assert.equal(ui.w.projectHubUI.isDirty(), false);
});

test('没有任务时不查询，404、空列表和其他任务的版本静默隐藏，服务失败可以重试', async t => {
  const routes = { [revisionPath]: () => response(404, { error: '暂无版本' }) };
  const options = { snapshot: { revision: 1, projects: [project], matters: [
    { ...matter, id: 'none', activeWorkRef: null, workRefs: [] }, matter,
  ] } };
  const ui = await open(t, routes, options);
  ui.pm.openMatter('none');
  assert.equal(ui.card(), null);
  assert.equal(ui.all(revisionPath).length, 0);
  for (const reply of [routes[revisionPath], versions(), { ...versions(git), workRef: 'JW-abc000000002' }]) {
    routes[revisionPath] = reply;
    ui.pm.openMatter(matter.id);
    await delay(8);
    assert.ok(ui.card().hidden);
    assert.doesNotMatch(ui.byId('pm-sheet-overlay').textContent, /代码与文件交付/);
    ui.pm.closeSheet();
  }
  routes[revisionPath] = () => response(503, { error: '服务暂停' });
  await ui.show();
  assert.match(ui.card().textContent, /服务暂停/);
  routes[revisionPath] = versions(git);
  ui.click('重试', ui.card());
  await until(() => ui.find('合并到分支'), '重试读取成功');
  assert.equal(ui.all(revisionPath).length, 5);
  assert.ok(ui.all(revisionPath).every(call => call.method === 'GET'));
  assert.deepEqual(ui.posts(), []);
});

test('已完成的任务可以合并和撤销，重复点击只请求一次，刷新不丢进度', async t => {
  const pending = Promise.withResolvers();
  const routes = {
    [revisionPath]: versions(git), land: () => pending.promise, undo: { undone: true, result: { ok: true } },
  };
  const ui = await open(t, routes);
  const card = await ui.show();
  assert.match(card.textContent, /代码与文件交付.*r1.*2 个文件.*更新场景.*game\.js/);
  assert.match(card.textContent, /src\/<img src=x>.ts/);
  assert.equal(card.querySelector('img'), null);
  assert.equal(ui.find('写回原目录'), undefined);
  const original = ui.w.fetch;
  const merge = ui.click('合并到分支');
  merge.click();
  assert.equal(ui.w.fetch, original);
  await ui.pm.refresh();
  assert.equal(ui.card(), card);
  assert.ok(ui.find('应用改动到工作区（不提交）').disabled);
  assert.equal(ui.all(revisionPath).length, 1);
  assert.equal(ui.posts().length, 1);
  assert.deepEqual(ui.posts()[0].data, { workRef, revName: 'r1', alias: 'game', mode: 'merge' });
  pending.resolve({ landed: true, receipt: { id: 'merge-1', targetBranch: 'dev', mode: 'merge' } });
  await until(() => ui.find('撤销这次合并'), '合并结果');
  assert.match(card.textContent, /已合并到分支 dev/);
  ui.click('撤销这次合并');
  await until(() => ui.find('合并到分支'), '撤销完成');
  assert.deepEqual(ui.all('undo')[0].data, { kind: 'git', workRef, receiptId: 'merge-1' });
  assert.match(card.textContent, /已撤销/);
  assert.equal(ui.find('撤销这次合并'), undefined);
});

for (const { revision, save, undo, path, reply } of [
  {
    revision: git, save: '合并到分支', undo: '撤销这次合并', path: 'land',
    reply: { landed: true, receipt: { id: 'merge', revName: 'r1', alias: 'game', mode: 'merge' } },
  },
  {
    revision: directory, save: '写回原目录', undo: '撤销这次写回', path: 'writeback',
    reply: { written: true, receipt: { id: 'save', revName: 'r2', alias: 'art' } },
  },
]) {
  test(save + '时抽屉暂时离开页面，成功结果不会丢失，旧按钮不会重新启用', async t => {
    const pending = Promise.withResolvers();
    const ui = await open(t, {
      [revisionPath]: versions(revision), [path]: () => pending.promise, undo: { undone: true, result: { ok: true } },
    });
    ui.enter('#projects/item/' + matter.id);
    await until(() => ui.find(save), '抽屉显示交付结果');
    const body = ui.byId('ph-drawer-body');
    const holder = body.parentElement;
    const card = body.querySelector('.pm-wh-delivery');
    const old = ui.click(save, card);
    assert.ok(old.disabled);
    body.remove();
    assert.equal(old.isConnected, false);
    assert.ok(card.contains(old));
    pending.resolve(reply);
    await until(() => ui.find(undo, card) || !old.disabled, '重绘期间收到成功结果');
    holder.append(body);
    assert.ok(old.disabled);
    assert.equal(card.contains(old), false);
    assert.ok(ui.find(undo, card)?.isConnected);
    ui.click(undo, card);
    await until(() => ui.find(save, card), '重挂后仍可撤销');
    assert.equal(ui.all(path).length, 1);
    assert.equal(ui.all('undo').length, 1);
  });

  test(save + '和撤销后，工作台与项目管理中同一任务的按钮保持一致', async t => {
    const data = versions(revision);
    const history = path === 'land' ? data.latestLandings : data.latestWritebacks;
    const ui = await open(t, {
      [revisionPath]: data,
      [path]: () => { history.push(reply.receipt); return reply; },
      undo: () => { history.length = 0; return { undone: true, result: { ok: true } }; },
    });
    await ui.show();
    ui.enter('#projects/item/' + matter.id);
    const sheet = ui.byId('pm-sheet-overlay'), drawer = ui.byId('ph-detail-backdrop');
    await until(() => ui.find(save, drawer), '两个页面都可以操作');
    const [origin, other] = path === 'land' ? [sheet, drawer] : [drawer, sheet];
    const stale = ui.find(save, other);
    ui.click(save, origin);
    await until(() => ui.find(undo, sheet) && ui.find(undo, drawer), '两处都显示撤销按钮');
    assert.equal(ui.find(save, other), undefined);
    stale.click();
    assert.equal(ui.all(path).length, 1);
    ui.click(undo, other);
    await until(() => ui.find(save, sheet) && ui.find(save, drawer), '撤销后两处都可再次操作');
    assert.equal(ui.find(undo, origin), undefined);
    assert.equal(ui.all('undo').length, 1);
  });
}

test('合并期间收到多次事项更新，完成后只查询一次新版本，还能撤销先前的合并', async t => {
  const pending = Promise.withResolvers();
  const options = { snapshot: { revision: 1, projects: [project], matters: [{ ...matter }] } };
  const routes = { [revisionPath]: versions(git), land: () => pending.promise };
  const ui = await open(t, routes, options);
  const card = await ui.show();
  const merge = ui.click('合并到分支', card);
  for (let i = 0; i < 2; i++) {
    options.snapshot.matters[0].updatedAt = ++options.snapshot.revision;
    await ui.pm.refresh();
  }
  assert.equal(ui.all(revisionPath).length, 1);
  assert.ok(merge.disabled);
  const receipt = { workRef, revName: 'r1', alias: repo.alias, id: 'saved', mode: 'merge' };
  // The version list changed, but this response still has the old history.
  routes[revisionPath] = versions(git, directory);
  pending.resolve({ landed: true, receipt });
  await until(() => card.querySelector('select')?.value === 'r2', '显示新增的版本');
  const select = card.querySelector('select');
  select.value = 'r1';
  select.dispatchEvent(new ui.w.Event('change'));
  assert.ok(ui.find('撤销这次合并', card));
  assert.equal(ui.all(revisionPath).length, 2);
  assert.equal(ui.all('land').length, 1);
});

test('抽屉先发出的查询晚于工作台合并完成，不能恢复过期的合并按钮', async t => {
  const pending = Promise.withResolvers();
  const receipt = { id: 'merge', revName: 'r1', alias: 'game', mode: 'merge' };
  const routes = { [revisionPath]: versions(git), land: { landed: true, receipt } };
  const ui = await open(t, routes);
  const sheet = await ui.show();
  routes[revisionPath] = () => pending.promise;
  ui.enter('#projects/item/' + matter.id);
  await until(() => ui.all(revisionPath).length === 2, '抽屉开始读取版本');
  routes[revisionPath] = { ...versions(git), latestLandings: [receipt] };
  ui.click('合并到分支', sheet);
  await until(() => ui.find('撤销这次合并', sheet), '合并已完成');
  pending.resolve(versions(git));
  const drawer = ui.byId('ph-detail-backdrop');
  await until(() => ui.find('撤销这次合并', drawer), '抽屉也显示撤销按钮');
  assert.equal(ui.find('合并到分支', drawer), undefined);
  assert.equal(ui.all('land').length, 1);
});

test('点击合并后关闭工作台详情，仍会更新已打开的项目管理抽屉', async t => {
  const pending = Promise.withResolvers();
  const ui = await open(t, { [revisionPath]: versions(git), land: () => pending.promise });
  const sheet = await ui.show();
  ui.enter('#projects/item/' + matter.id);
  const drawer = ui.byId('ph-detail-backdrop');
  await until(() => ui.find('合并到分支', drawer), '两处都显示交付版本');
  ui.click('合并到分支', sheet);
  ui.pm.closeSheet();
  assert.ok(ui.byId('pm-sheet-overlay').hidden);
  ui.click('合并到分支', drawer);
  assert.equal(ui.all('land').length, 1);
  pending.resolve({ landed: true, receipt: { id: 'merge', revName: 'r1', mode: 'merge', targetBranch: 'dev' } });
  await until(() => ui.find('撤销这次合并', drawer), '抽屉接收已关闭页面的操作结果');
  assert.match(drawer.textContent, /已合并到分支 dev/);
  assert.equal(ui.find('合并到分支', drawer), undefined);
});

test('请求出错时保留冲突、警告和待核对标记，忽略错误类型的字段', async t => {
  const conflicts = [{ path: 'src/game.ts', reason: '本地文件已修改' }];
  const routes = { [revisionPath]: () => response(409, { error: '本地有改动', conflicts,
    recoveryRequired: true, interrupted: true, warning: '请先检查文件。' }) };
  const ui = await open(t, routes);
  const read = () => ui.w.eval('jarvis').api('/api/workspace-hub/' + revisionPath);
  await assert.rejects(read(), error => {
    assert.equal(error.status, 409);
    assert.equal(error.message, '本地有改动');
    assert.deepEqual(error.conflicts, conflicts);
    assert.equal(error.recoveryRequired, true);
    assert.equal(error.interrupted, true);
    assert.equal(error.warning, '请先检查文件。');
    return true;
  });
  routes[revisionPath] = () => response(503, { error: '稍后再试', conflicts: '出错了',
    recoveryRequired: 'true', interrupted: 1, warning: {} });
  await assert.rejects(read(), error => error.status === 503 && error.conflicts === undefined &&
    error.recoveryRequired === undefined && error.interrupted === undefined && error.warning === undefined);
});

test('409 保留未提交改动的提示和冲突原因，不替换 fetch、不重复写入，应用改动后展示路径', async t => {
  const routes = {
    [revisionPath]: versions(git),
    land: () => response(409, {
      error: '本机还有未提交的改动，请先处理。',
      conflicts: [{ path: 'src/game.ts', reason: '本地文件已修改' }, '<img src=x>.txt'],
    }),
  };
  const ui = await open(t, routes);
  const card = await ui.show();
  Object.defineProperty(ui.w, 'fetch', { value: ui.w.fetch, writable: false, configurable: true });
  const button = ui.click('合并到分支');
  await until(() => !button.disabled, '冲突后可重试');
  assert.match(card.textContent, /本机还有未提交的改动，请先处理。/);
  assert.match(card.textContent, /原目录没有改动/);
  assert.match(card.textContent, /src\/game.ts.*本地文件已修改.*<img src=x>.txt/);
  assert.equal(card.querySelector('img'), null);
  assert.equal(ui.find('撤销这次合并'), undefined);
  assert.equal(ui.all('land').length, 1);
  routes.land = { landed: true, receipt: { receiptId: 'p1', mode: 'patch', patchPath: '/patches/game.patch' } };
  ui.click('应用改动到工作区（不提交）');
  await until(() => card.textContent.includes('/patches/game.patch'), '显示补丁路径');
  assert.match(card.textContent, /已应用到工作区，尚未提交/);
  assert.deepEqual(ui.all('land')[1].data, { workRef, alias: 'game', revName: 'r1', mode: 'patch' });
  routes.undo = { undone: true, result: { ok: true } };
  ui.click('撤销这次改动');
  await until(() => ui.find('应用改动到工作区（不提交）'), '撤销工作区改动');
  assert.deepEqual(ui.all('undo')[0].data, { workRef, kind: 'git', receiptId: 'p1' });
  assert.match(card.textContent, /已撤销/);
  assert.doesNotMatch(card.textContent, /game\.patch|已应用到工作区/);
});

test('合并和撤销失败时保留服务端中文提示，英文错误或内部用语不展示，用户仍可重试', async t => {
  const routes = { [revisionPath]: versions(git), land: () => response(503, { error: '仓库正忙，请稍后重试。' }) };
  const ui = await open(t, routes);
  const card = await ui.show();
  const merge = ui.click('合并到分支');
  await until(() => !merge.disabled, '仓库正忙');
  assert.match(card.textContent, /仓库正忙，请稍后重试。/);
  routes.land = () => response(409, { error: 'fatal: merge failed', conflicts: [
    { path: 'game.js', reason: '无法读取回执' }, { path: 'logo.png', reason: 'EACCES: permission denied' },
  ] });
  ui.click('合并到分支');
  await until(() => !merge.disabled, '文件冲突');
  assert.match(card.textContent, /有冲突.*game\.js.*logo\.png/);
  assert.doesNotMatch(card.textContent, /fatal|EACCES|回执/);
  routes.land = { landed: true, receipt: { id: 'merge-1', mode: 'merge' } };
  ui.click('合并到分支');
  await until(() => ui.find('撤销这次合并'), '重试合并');
  routes.undo = () => response(409, { error: '合并后你又修改了文件。', conflicts: [{ path: 'game.js', reason: '请先保存修改' }] });
  const undo = ui.click('撤销这次合并');
  await until(() => !undo.disabled, '撤销冲突');
  assert.match(card.textContent, /合并后你又修改了文件。.*game\.js.*请先保存修改/);
  assert.match(card.querySelector('.pm-wh-success').textContent, /已合并到分支/);
  assert.equal(ui.find('撤销这次合并'), undo);
  assert.equal(ui.all(revisionPath).length, 1);
  assert.doesNotMatch(card.textContent, /已撤销/);
});

test('项目管理中的文件写回需用户点击，保留冲突和备份路径，撤销失败时保留重试入口', async t => {
  const routes = {
    [revisionPath]: versions(git, directory),
    writeback: { written: true, receipt: { receiptId: 'save1', alias: folder.alias,
      backupDir: '/backup/art', conflicts: [
        { path: '图标.png', savedAs: '图标.sj-r2.png', reason: '两边都改过' }, { path: '说明.txt', savedAs: null },
      ] } },
    undo: { undone: true, result: { ok: false, conflicts: [{ path: '又改了.txt' }] } },
  };
  const ui = await open(t, routes);
  ui.enter('#projects/item/' + matter.id);
  const body = ui.byId('ph-drawer-body');
  await until(() => ui.find('写回原目录', body), '普通文件夹交付');
  const card = body.querySelector('.pm-wh-delivery');
  assert.equal(card.querySelector('select').value, 'r2');
  assert.match(card.textContent, /1 个文件.*图标\.png.*交付区/);
  assert.equal(ui.find('合并到分支'), undefined);
  assert.deepEqual(ui.posts(), []);
  ui.click('写回原目录');
  await until(() => ui.find('撤销这次写回'), '写回完成');
  assert.deepEqual(ui.all('writeback')[0].data, { workRef, revName: 'r2', alias: 'art' });
  assert.match(card.textContent, /已写回原目录.*\/backup\/art.*有冲突.*图标\.sj-r2\.png.*说明\.txt/);
  assert.match(card.textContent, /两边都改过/);
  assert.doesNotMatch(card.textContent, /null|undefined/);
  ui.click('撤销这次写回');
  await until(() => card.textContent.includes('又改了.txt'), '撤销失败');
  assert.match(card.textContent, /未能撤销/);
  assert.doesNotMatch(card.textContent, /已撤销/);
  assert.deepEqual(ui.all('undo')[0].data, { kind: 'folder', workRef, receiptId: 'save1' });
  routes.undo = { undone: true, result: { ok: true, conflicts: [] } };
  ui.click('撤销这次写回');
  await until(() => card.textContent.includes('已撤销这次写回'), '再次撤销');
  assert.ok(ui.find('写回原目录'));
  assert.doesNotMatch(card.textContent, /有冲突|备份保存在/);
});

test('撤销写回前遇到文件冲突，重新打开后仍可重试，解决冲突后能撤销', async t => {
  const receipt = { id: 'saved', workRef, revName: directory.revName, alias: folder.alias, ok: true, canUndo: true };
  const reason = '写回后文件又有改动，已保留。';
  const routes = {
    [revisionPath]: versions(directory),
    writeback: { written: true, receipt },
    undo: () => response(409, { error: reason, conflicts: [{ path: 'a.txt', reason }] }),
  };
  const ui = await open(t, routes);
  const card = await ui.show();
  ui.click('写回原目录', card);
  await until(() => ui.find('撤销这次写回', card), '写回完成');
  assert.equal(card.querySelector('.pm-wh-success').textContent, '已写回原目录');
  const undo = ui.click('撤销这次写回', card);
  await until(() => card.querySelector('.pm-wh-list li'), '显示冲突文件');
  assert.equal(card.querySelector('.pm-wh-list li').textContent, 'a.txt · ' + reason);
  assert.equal(card.querySelector('.pm-wh-success').textContent, '已写回原目录');
  assert.equal(ui.find('撤销这次写回', card), undo);
  assert.equal(undo.disabled, false);
  assert.equal(ui.all(revisionPath).length, 1);

  ui.pm.closeSheet();
  routes[revisionPath] = { ...versions(directory), latestWritebacks: [receipt] };
  const reopened = await ui.show();
  assert.notEqual(reopened, card);
  assert.equal(ui.all(revisionPath).length, 2);
  assert.equal(reopened.querySelector('.pm-wh-success').textContent, '已写回原目录');
  assert.equal(ui.find('撤销这次写回', reopened).disabled, false);
  routes.undo = { undone: true, result: { ok: true } };
  ui.click('撤销这次写回', reopened);
  await until(() => reopened.textContent.includes('已撤销这次写回'), '解决冲突后撤销成功');
  assert.equal(ui.find('撤销这次写回', reopened), undefined);
  assert.ok(ui.find('写回原目录', reopened));
  assert.equal(reopened.querySelector('.pm-wh-warning'), null);
  const request = { kind: 'folder', workRef, receiptId: receipt.id };
  assert.deepEqual(ui.all('undo').map(call => call.data), [request, request]);
  assert.equal(ui.all('writeback').length, 1);
});

const reviewNotice = '上次操作中途中断，请先核对目录文件，再决定是否撤销。';

function assertNeedsReview(card) {
  assert.ok([...card.querySelectorAll('.pm-wh-warning')].some(node => node.textContent === reviewNotice));
  assert.equal(card.querySelector('.pm-wh-success'), null);
  assert.doesNotMatch(card.textContent, /已合并到分支|已写回原目录|已应用到工作区|已创建分支|原目录没有改动|保留了原文件/);
}

for (const example of [
  {
    kind: 'git', revision: git, alias: repo.alias, action: '撤销这次合并',
    record: { receiptId: 'merge', mode: 'merge', ok: false, recoveryRequired: true,
      refUpdated: true, beforeHead: 'aaa', afterHead: 'bbb', canUndo: true },
  },
  {
    kind: 'folder', revision: directory, alias: folder.alias, action: '撤销这次写回',
    record: { id: 'save', interrupted: true, ok: true, canUndo: true },
  },
  {
    kind: 'git', revision: git, alias: repo.alias, action: '撤销这次应用',
    record: { id: 'patch', mode: 'patch', status: 'recovery-required', ok: false, canUndo: true },
  },
  {
    kind: 'folder', revision: directory, alias: folder.alias, action: '撤销这次写回',
    record: { receiptId: 'copy', status: 'interrupted' },
  },
]) {
  const { kind, revision, alias, action, record } = example;
  test('历史操作中断时显示提醒和相关文件，仍可' + action + '（' + (record.id || record.receiptId) + '）', async t => {
    const info = versions(revision);
    const item = { ...record, revName: revision.revName, workRef, alias,
      warning: '服务中断，请检查本机文件。', backupDir: '/备份/场景',
      conflicts: [{ path: '<img src=x>.txt', reason: '写入时文件又有变化。', savedAs: '副本.txt' }],
    };
    info[kind === 'git' ? 'latestLandings' : 'latestWritebacks'] = [
      { ...item, receiptId: 'undone', undoneAt: 10 },
      { ...item, receiptId: 'wrong', workRef: 'JW-other' },
      { ...item, receiptId: 'other', alias: 'other' },
      item, { revName: revision.revName, id: 'older', ok: true },
    ];
    const ui = await open(t, { [revisionPath]: info, undo: { undone: true, result: { ok: true } } });
    const card = await ui.show();
    assertNeedsReview(card);
    assert.match(card.textContent, /服务中断，请检查本机文件。/);
    assert.ok(card.textContent.includes('/备份/场景'));
    assert.match(card.textContent, /<img src=x>.txt.*副本.txt.*写入时文件又有变化/);
    assert.equal(card.querySelector('img'), null);
    assert.deepEqual(ui.posts(), []);
    ui.click(action, card);
    await until(() => card.textContent.includes('已撤销'), '完成撤销');
    assert.deepEqual(ui.all('undo')[0].data, { kind, workRef, receiptId: record.receiptId || record.id });
    assert.equal(card.textContent.includes(reviewNotice), false);
  });
}

test('明确不允许撤销的中断记录只显示警告，不沿用旧的撤销按钮', async t => {
  const info = versions(git, directory);
  const failed = { id: 'failed', ok: false, recoveryRequired: true, canUndo: false };
  info.latestWritebacks = [{ ...failed, revName: 'r2' }, { id: 'old', revName: 'r2', ok: true, canUndo: true }];
  info.latestLandings = [{ ...failed, revName: 'r1', refUpdated: true, beforeHead: 'aaa', afterHead: 'bbb' }];
  const ui = await open(t, { [revisionPath]: info });
  const card = await ui.show();
  for (const revName of ['r2', 'r1']) {
    const select = card.querySelector('select');
    select.value = revName;
    select.dispatchEvent(new ui.w.Event('change'));
    assert.match(card.querySelector('.pm-wh-warning').textContent, /核对目录文件/);
    assert.equal(card.querySelector('.pm-wh-success, button'), null);
  }
  assert.deepEqual(ui.posts(), []);
});

test('旧记录只有实际更新分支才允许撤销失败操作，明确的权限优先，空编号或已撤销时禁用', async t => {
  const records = [
    { ok: false, recoveryRequired: true, refUpdated: true, beforeHead: 'a', afterHead: 'b' },
    { ok: false, recoveryRequired: true, refUpdated: true, beforeHead: 'a', afterHead: 'a' },
    { ok: false, recoveryRequired: true, refUpdated: false, beforeHead: 'a', afterHead: 'b' },
    { ok: true, canUndo: false },
    { ok: true, canUndo: true, id: ' ' },
    { ok: true, canUndo: true, undone: true },
    { ok: true, canUndo: true, undoneAt: 10 },
  ];
  const info = versions(...records.map((_, index) => ({ ...git, revName: 'r' + (index + 1) })));
  info.latestLandings = records.map((record, i) => ({ id: 'id-' + i, ...record, revName: info.revisions[i].revName }));
  const ui = await open(t, { [revisionPath]: info });
  const card = await ui.show();
  for (const [i, rev] of info.revisions.entries()) {
    const select = card.querySelector('select');
    select.value = rev.revName;
    select.dispatchEvent(new ui.w.Event('change'));
    assert.equal(Boolean(ui.find('撤销这次合并', card)), i === 0, rev.revName);
  }
});

test('合并响应带有中断标记时，两处界面都只提醒核对，并保留撤销按钮', async t => {
  const ui = await open(t, {
    [revisionPath]: versions(git),
    land: { landed: true, receipt: { id: 'merge', ok: true, status: 'interrupted',
      warning: '请检查本机分支。', conflicts: ['场景.js'] } },
  });
  const sheet = await ui.show();
  ui.enter('#projects/item/' + matter.id);
  const drawer = ui.byId('ph-detail-backdrop');
  await until(() => ui.find('合并到分支', drawer), '两个页面都显示交付版本');
  ui.click('合并到分支', sheet);
  await until(() => ui.find('撤销这次合并', sheet), '收到中断记录');
  for (const card of [sheet, drawer.querySelector('.pm-wh-delivery')]) {
    assertNeedsReview(card);
    assert.match(card.textContent, /请检查本机分支。.*场景.js/);
    assert.ok(ui.find('撤销这次合并', card));
  }
  assert.equal(ui.posts().length, 1);
});

test('写回中断且没有可用的操作编号时，显示备份，不显示撤销或重复写回按钮', async t => {
  const ui = await open(t, {
    [revisionPath]: versions(directory),
    writeback: { written: false, receipt: { recoveryRequired: true, ok: false, receiptId: ' ',
      warning: 'TypeError: 无法读取文件', backupDir: '/backup/<img src=x>', conflicts: ['背景.png'] } },
  });
  const card = await ui.show();
  const save = ui.click('写回原目录', card);
  await until(() => !card.contains(save) || !save.disabled, '写回返回结果');
  assertNeedsReview(card);
  assert.ok(card.textContent.includes('/backup/<img src=x>'));
  assert.match(card.textContent, /背景.png/);
  assert.doesNotMatch(card.textContent, /TypeError/);
  assert.equal(card.querySelector('img, button'), null);
});

test('中断标记出现在写回响应外层时，保留警告、冲突和备份路径', async t => {
  const ui = await open(t, {
    [revisionPath]: versions(directory),
    writeback: { written: true, status: 'recovery-required', receipt: { id: 'save', ok: true },
      warning: '写回时服务中断。', backupDir: '/backup/game', conflicts: ['资源.dat'] },
  });
  const card = await ui.show();
  ui.click('写回原目录', card);
  await until(() => ui.find('撤销这次写回', card), '显示可以撤销的写回');
  assertNeedsReview(card);
  assert.match(card.textContent, /写回时服务中断。.*backup.*资源.dat/);
});

test('任务中断记录没有对应的版本和操作编号时，仅提醒核对，不推断可以撤销', async t => {
  const warning = '上次操作中断，无法确认结果，请核对本机文件。';
  const info = { ...versions(git, directory), interrupted: [{ kind: 'land', warning }, { kind: 'undo', warning }] };
  const ui = await open(t, { [revisionPath]: info });
  const card = await ui.show();
  for (const revName of ['r2', 'r1']) {
    const select = card.querySelector('select');
    select.value = revName;
    select.dispatchEvent(new ui.w.Event('change'));
    assert.deepEqual([...card.querySelectorAll('.pm-wh-warning')].map(node => node.textContent), [warning]);
    assert.equal(card.querySelector('.pm-wh-success'), null);
    assert.doesNotMatch(card.textContent, /撤销|原目录没有改动/);
    assert.deepEqual([...card.querySelectorAll('button')].map(node => node.textContent), ['重新检查']);
  }
  assert.deepEqual(ui.posts(), []);
});

test('重开页面时只有 r1 合并中断且没有操作记录，重新检查只读取历史，其他版本仍可写回', async t => {
  const warning = '合并中断，请先核对分支上的文件。';
  const info = { ...versions(git, directory), currentRev: 'r1' };
  const routes = { [revisionPath]: { ...info, interrupted: [{ kind: 'land', revName: 'r1', warning }] } };
  const ui = await open(t, routes);
  const card = await ui.show();
  const buttons = () => [...card.querySelectorAll('button')].map(node => node.textContent);
  const select = revName => {
    const pick = card.querySelector('select');
    pick.value = revName;
    pick.dispatchEvent(new ui.w.Event('change'));
  };
  assert.ok(card.textContent.includes(warning));
  assert.equal(card.querySelector('.pm-wh-success'), null);
  assert.deepEqual(buttons(), ['重新检查']);
  select('r2');
  assert.deepEqual(buttons(), ['写回原目录']);
  assert.equal(card.querySelector('.pm-wh-warning'), null);
  select('r1');
  assert.deepEqual(buttons(), ['重新检查']);

  const before = ui.calls.length;
  routes[revisionPath] = { ...info, interrupted: [] };
  const check = ui.click('重新检查', card);
  check.click();
  await until(() => ui.find('合并到分支', card), '中断解除后恢复写入按钮');
  assert.deepEqual(buttons(), ['合并到分支', '应用改动到工作区（不提交）']);
  assert.equal(card.querySelector('.pm-wh-warning'), null);
  assert.deepEqual(ui.calls.slice(before).map(call => [call.method, call.path]), [['GET', revisionPath]]);
  assert.deepEqual(ui.posts(), []);
});

test('任务有未确认的撤销时，旧写回记录不显示绿色成功提示和撤销按钮', async t => {
  const warning = '上次撤销中断，请检查备份和原目录。';
  const info = versions({ ...directory, revName: 'r1' });
  info.latestWritebacks = [{ revName: 'r1', ok: true, id: 'saved', canUndo: false }];
  info.interrupted = [{ id: 'unfinished', kind: 'undo', revName: null, receiptId: null,
    interrupted: true, recoveryRequired: true, warning }];
  const ui = await open(t, { [revisionPath]: info });
  const card = await ui.show();
  assert.ok(card.textContent.includes(warning));
  assert.equal(card.querySelector('.pm-wh-success'), null);
  assert.doesNotMatch(card.textContent, /已写回原目录/);
  assert.equal(ui.find('撤销这次写回', card), undefined);
  assert.deepEqual(ui.posts(), []);
});

test('中断记录按版本或操作编号匹配，切换到其他版本不会误报', async t => {
  const info = versions(git, directory, { ...git, revName: 'r3' });
  info.latestLandings = [{ id: 'first', revName: 'r1', ok: true, canUndo: true }, { id: 'third', revName: 'r3', ok: true }];
  info.latestWritebacks = [{ id: 'second', revName: 'r2', ok: true }];
  info.interrupted = [
    { revName: 'r1', receiptId: 'unrelated', warning: '请核对第一版的文件。' },
    { revName: null, receiptId: 'second', warning: '请核对第二版的文件。' },
  ];
  const ui = await open(t, { [revisionPath]: info });
  const card = await ui.show();
  for (const [revName, expected] of [['r1', '第一版'], ['r2', '第二版'], ['r3', null]]) {
    const select = card.querySelector('select');
    select.value = revName;
    select.dispatchEvent(new ui.w.Event('change'));
    assert.equal(Boolean(card.querySelector('.pm-wh-success')), expected === null);
    const action = revName === 'r2' ? '撤销这次写回' : '撤销这次合并';
    assert.equal(Boolean(ui.find(action, card)), expected === null, revName);
    assert.equal(Boolean(ui.find('重新检查', card)), expected !== null, revName);
    assert.equal(card.textContent.includes('第一版'), expected === '第一版');
    assert.equal(card.textContent.includes('第二版'), expected === '第二版');
    if (!expected) assert.equal(card.querySelector('.pm-wh-warning'), null);
  }
});

async function interruptMerge(ui, card) {
  const before = ui.all(revisionPath).length;
  const old = ui.click('合并到分支', card);
  await until(() => ui.all(revisionPath).length === before + 1 &&
    ui.find('合并到分支', card)?.disabled === false, '补查历史后可重试');
  assert.ok(old.disabled && !card.contains(old));
  assert.equal(card.querySelector('.pm-wh-success'), null);
}

test('错误信息不能证明原目录未改时，提示先核对文件，并显示冲突详情', async t => {
  const routes = { [revisionPath]: versions(git) };
  const ui = await open(t, routes);
  const card = await ui.show();
  for (const message of ['分支或文件有变化，无法确认恢复结果，请检查工作目录。', '写入时服务中断。', '这次操作未完成。']) {
    routes.land = () => response(409, { error: message, recoveryRequired: true, conflicts: ['场景.js'] });
    await interruptMerge(ui, card);
    assert.ok(card.textContent.includes(message));
    assert.match(card.textContent, /请先核对目录文件.*场景.js/);
    assert.doesNotMatch(card.textContent, /原目录没有改动/);
  }
  routes.land = () => response(409, { error: '目标分支又有变化，请检查分支和工作目录。' });
  const merge = ui.click('合并到分支', card);
  await until(() => !merge.disabled, '没有冲突明细时收到提醒');
  assert.match(card.textContent, /目标分支又有变化.*请先核对目录文件/);
  assert.doesNotMatch(card.textContent, /原目录没有改动/);
});

test('真实请求封装保留 409 的待核对标记、警告和冲突文件，不承诺目录未改', async t => {
  const routes = { [revisionPath]: versions(git) };
  const ui = await open(t, routes);
  const card = await ui.show();
  for (const flags of [{ recoveryRequired: true }, { interrupted: true }, { code: 'RECOVERY_REQUIRED' }]) {
    routes.land = () => response(409, {
      error: '本机还有未提交的改动，请先处理。', ...flags,
      warning: '部分文件可能已经改动。', conflicts: ['file.txt'],
    });
    await interruptMerge(ui, card);
    assert.match(card.textContent, /部分文件可能已经改动。/);
    assert.match(card.textContent, /请先核对目录文件.*file\.txt/);
    assert.doesNotMatch(card.textContent, /原目录没有改动/);
  }
  assert.equal(ui.all('land').length, 3);
  for (const status of ['interrupted', 'recovery-required']) {
    routes.land = () => { throw Object.assign(new Error('操作中断。'), { status, conflicts: ['图标.png'] }); };
    await interruptMerge(ui, card);
    assert.match(card.textContent, /操作中断。.*请先核对目录文件.*图标.png/);
    assert.doesNotMatch(card.textContent, /原目录没有改动/);
  }
});

test('写回后撤销中断，立即清除成功提示，只补查一次历史并采用最新撤销权限', async t => {
  const history = Promise.withResolvers();
  const receipt = { id: 'write-1', revName: 'r2', alias: folder.alias, ok: true, canUndo: true };
  const warning = '文件可能已经恢复，请核对原目录。';
  const routes = {
    [revisionPath]: versions(directory),
    writeback: { written: true, receipt },
    undo: () => response(409, { error: '未能保存撤销结果。', interrupted: true, recoveryRequired: true, warning }),
  };
  const ui = await open(t, routes);
  const card = await ui.show();
  ui.click('写回原目录', card);
  await until(() => ui.find('撤销这次写回', card), '写回完成');
  assert.equal(card.querySelector('.pm-wh-success').textContent, '已写回原目录');
  assert.equal(ui.all(revisionPath).length, 1);
  routes[revisionPath] = () => history.promise;
  const old = ui.click('撤销这次写回', card);
  await until(() => card.textContent.includes(warning), '历史查询完成前已经显示警告');
  assert.equal(card.querySelector('.pm-wh-success'), null);
  assert.doesNotMatch(card.textContent, /已写回原目录|已撤销/);
  assert.equal(ui.all(revisionPath).length, 2);
  assert.ok(old.disabled && !card.contains(old));
  assert.equal(ui.find('撤销这次写回', card), undefined);
  history.resolve({ ...versions(directory), latestWritebacks: [
    { ...receipt, canUndo: false, recoveryRequired: true, warning: '请检查备份文件。' },
  ] });
  await until(() => card.textContent.includes('请检查备份文件。'), '使用服务端最新记录');
  assert.equal(card.querySelector('.pm-wh-success'), null);
  assert.equal(ui.find('撤销这次写回', card), undefined);
  assert.equal(ui.all(revisionPath).length, 2);
  assert.deepEqual(ui.posts().map(call => call.path), ['writeback', 'undo']);
});

test('撤销中断后补查失败，两处都只能重试查询，确认已撤销前不会再发撤销请求', async t => {
  const receipt = { id: 'save', revName: 'r2', ok: true, canUndo: true };
  const info = { ...versions(directory), latestWritebacks: [receipt] };
  const history = Promise.withResolvers(), retry = Promise.withResolvers();
  const routes = {
    [revisionPath]: info,
    undo: () => response(409, { error: '撤销中断。', interrupted: true, recoveryRequired: true, warning: '请检查原目录文件。' }),
  };
  const ui = await open(t, routes);
  const sheet = await ui.show();
  ui.enter('#projects/item/' + matter.id);
  const drawer = ui.byId('ph-detail-backdrop');
  await until(() => ui.find('撤销这次写回', drawer), '两处都可撤销');
  const cards = [sheet, drawer.querySelector('.pm-wh-delivery')];
  const oldButtons = cards.map(card => ui.find('撤销这次写回', card));
  const initialReads = ui.all(revisionPath).length;
  const checkPending = failed => {
    assert.equal(ui.find('撤销这次写回'), undefined);
    for (const card of cards) {
      assert.equal(card.querySelector('.pm-wh-success'), null);
      assert.match(card.textContent, /请检查原目录文件/);
      assert.deepEqual([...card.querySelectorAll('button')].map(node => node.textContent), failed ? ['重试'] : []);
      if (failed) assert.equal(ui.find('重试', card).disabled, false);
    }
    for (const old of oldButtons) old.click();
    assert.equal(ui.all('undo').length, 1);
  };
  routes[revisionPath] = () => history.promise;
  oldButtons[0].click();
  await until(() => ui.all(revisionPath).length > initialReads, '中断后开始补查');
  checkPending(false);
  history.resolve(response(503, { error: '暂时无法查询。' }));
  await until(() => cards.every(card => ui.find('重试', card)), '两处都可重试查询');
  checkPending(true);
  assert.equal(ui.all(revisionPath).length, initialReads + 1);

  routes[revisionPath] = () => retry.promise;
  const retries = cards.map(card => ui.find('重试', card));
  retries[1].click();
  retries[0].click();
  checkPending(false);
  assert.equal(ui.all(revisionPath).length, initialReads + 2);
  retry.resolve({ ...info, latestWritebacks: [{ ...receipt, undone: true, canUndo: false }] });
  await until(() => cards.every(card => ui.find('写回原目录', card)), '两处都确认已撤销');
  for (const card of cards) {
    assert.equal(card.querySelector('.pm-wh-warning, .pm-wh-success'), null);
    assert.equal(ui.find('撤销这次写回', card), undefined);
    assert.equal(ui.find('重试', card), undefined);
  }
  assert.equal(ui.all(revisionPath).length, initialReads + 2);
  assert.equal(ui.all('undo').length, 1);
});

for (const [mode, action] of [['merge', '撤销这次合并'], ['patch', '撤销这次改动']]) {
  test(action + '时中断，查询失败后迟到的旧记录不能恢复按钮', async t => {
    const receipt = { id: 'applied', revName: 'r1', mode, ok: true, canUndo: true };
    const info = { ...versions(git), latestLandings: [receipt] };
    const routes = {
      [revisionPath]: info,
      undo: () => response(409, { error: '撤销结果还未确认。', recoveryRequired: true, conflicts: ['game.js'] }),
    };
    const ui = await open(t, routes);
    const sheet = await ui.show();
    const earlier = Promise.withResolvers();
    routes[revisionPath] = () => earlier.promise;
    ui.enter('#projects/item/' + matter.id);
    await until(() => ui.all(revisionPath).length === 2, '抽屉开始查询');
    const cards = [sheet, ui.byId('ph-detail-backdrop').querySelector('.pm-wh-delivery')];
    routes[revisionPath] = () => response(503, { error: '暂时无法查询。' });
    ui.click(action, sheet);
    await until(() => cards.every(card => ui.find('重试', card)), '两处都等用户重试');
    earlier.resolve(info);
    await delay(0);
    for (const card of cards) {
      assert.equal(card.querySelector('.pm-wh-success'), null);
      assert.match(card.textContent, /撤销结果还未确认.*game\.js/);
      assert.deepEqual([...card.querySelectorAll('button')].map(node => node.textContent), ['重试']);
    }
    assert.equal(ui.all(revisionPath).length, 3);
    assert.equal(ui.all('undo').length, 1);
  });
}

test('合并中断后两个页面立即提示核对，共用一次历史查询并显示可撤销的记录', async t => {
  const history = Promise.withResolvers();
  const warning = '分支可能已经更新，请先核对文件。';
  const routes = {
    [revisionPath]: versions(git),
    land: () => response(409, { error: '合并中断。', recoveryRequired: true, warning }),
  };
  const ui = await open(t, routes);
  const sheet = await ui.show();
  ui.enter('#projects/item/' + matter.id);
  const drawer = ui.byId('ph-detail-backdrop');
  await until(() => ui.find('合并到分支', drawer), '两处都显示版本');
  const initialReads = ui.all(revisionPath).length;
  routes[revisionPath] = () => history.promise;
  ui.click('合并到分支', sheet);
  await until(() => sheet.textContent.includes(warning), '合并中断');
  for (const card of [sheet, drawer]) {
    assert.ok(card.textContent.includes(warning));
    assert.equal(card.querySelector('.pm-wh-success'), null);
    assert.equal(ui.find('撤销这次合并', card), undefined);
  }
  assert.equal(ui.all(revisionPath).length, initialReads + 1);
  history.resolve({ ...versions(git), latestLandings: [
    { id: 'applied', revName: 'r1', ok: false, recoveryRequired: true, canUndo: true, mode: 'merge' },
  ] });
  await until(() => ui.find('撤销这次合并', sheet) && ui.find('撤销这次合并', drawer), '两处都更新操作记录');
  assert.equal(ui.all(revisionPath).length, initialReads + 1);
  assert.equal(ui.all('land').length, 1);
});

test('撤销合并中断后，旧记录仍允许撤销时只能重新检查，确认已撤销后恢复正常', async t => {
  const receipt = { id: 'old', revName: 'r1', ok: true, canUndo: true };
  const info = { ...versions(git), latestLandings: [receipt], interrupted: [] };
  const routes = { [revisionPath]: info, undo: () => response(409, {
    error: '撤销中断。', interrupted: true, warning: '请检查分支上的文件。', conflicts: ['code.js'],
  }) };
  const ui = await open(t, routes);
  const card = await ui.show();
  assert.ok(card.querySelector('.pm-wh-success'));
  const old = ui.click('撤销这次合并', card);
  await until(() => card.textContent.includes('code.js') && card.textContent.includes(git.summary), '补查返回旧记录');
  assert.match(card.textContent, /请检查分支上的文件。/);
  assert.equal(ui.all(revisionPath).length, 2);
  assert.equal(card.querySelector('.pm-wh-success'), null);
  assert.equal(ui.find('撤销这次合并', card), undefined);
  assert.doesNotMatch(card.textContent, /已合并到分支|已撤销|原目录没有改动/);
  old.click();
  routes[revisionPath] = { ...info, interrupted: [{ revName: 'r2', receiptId: 'other' }] };
  const firstCheck = ui.click('重新检查', card);
  firstCheck.click();
  await until(() => ui.find('重新检查', card) && !card.contains(firstCheck), '再次读到旧记录');
  assert.equal(ui.all(revisionPath).length, 3);
  assert.equal(ui.find('撤销这次合并', card), undefined);
  assert.equal(card.querySelector('.pm-wh-success'), null);
  assert.equal(ui.all('undo').length, 1);

  routes[revisionPath] = { ...info, latestLandings: [{ ...receipt, undone: true, canUndo: false }] };
  ui.click('重新检查', card);
  await until(() => ui.find('合并到分支', card), '确认已经撤销');
  assert.equal(card.querySelector('.pm-wh-warning, .pm-wh-success'), null);
  assert.equal(ui.find('重新检查', card), undefined);
  assert.equal(ui.find('撤销这次合并', card), undefined);
  assert.equal(ui.all(revisionPath).length, 4);
  assert.deepEqual(ui.posts().map(call => call.path), ['undo']);
});

for (const [revision, field, undo, write] of [
  [git, 'latestLandings', '撤销这次合并', '合并到分支'],
  [directory, 'latestWritebacks', '撤销这次写回', '写回原目录'],
]) {
  for (const hasOlder of [true, false]) {
    test(undo + '中断，' + (hasOlder ? '只查到更早的操作' : '查不到操作记录') + '时只能重新检查', async t => {
      const fresh = { id: 'fresh', revName: revision.revName, ok: true, canUndo: true };
      const older = { ...fresh, id: 'older', backupDir: '/older-backup' };
      const info = { ...versions(revision), [field]: [fresh], interrupted: [] };
      const routes = {
        [revisionPath]: info,
        undo: () => response(409, { error: '撤销中断。', interrupted: true, recoveryRequired: true }),
      };
      const ui = await open(t, routes);
      const card = await ui.show();
      const checkPending = async reads => {
        await until(() => ui.all(revisionPath).length === reads && card.querySelector('button'), '读取操作记录');
        assert.equal(card.querySelector('.pm-wh-success'), null);
        assert.ok(card.querySelector('.pm-wh-warning'));
        assert.doesNotMatch(card.textContent, /已写回原目录|已合并到分支|older-backup/);
        assert.deepEqual([...card.querySelectorAll('button')].map(node => node.textContent), ['重新检查']);
        assert.equal(ui.find('重新检查', card).disabled, false);
      };
      routes[revisionPath] = { ...info, [field]: hasOlder ? [older] : [] };
      ui.click(undo, card);
      await checkPending(2);
      routes[revisionPath] = { ...info, [field]: [
        { ...older, undone: true }, { ...fresh, revName: 'r3', undone: true },
      ] };
      ui.click('重新检查', card);
      await checkPending(3);
      routes[revisionPath] = { ...info, [field]: [{ ...fresh, undone: true, canUndo: false }] };
      ui.click('重新检查', card);
      await until(() => ui.find(write, card), '确认本次撤销后恢复操作');
      assert.equal(ui.find('重新检查', card), undefined);
      assert.equal(card.querySelector('.pm-wh-warning, .pm-wh-success'), null);
      assert.deepEqual(ui.posts().map(call => [call.path, call.data.receiptId]), [['undo', 'fresh']]);
    });
  }
}

test('撤销时服务端正忙但没有中断，仍可直接重试', async t => {
  const receipt = { id: 'fresh', revName: git.revName, ok: true, canUndo: true };
  const routes = {
    [revisionPath]: { ...versions(git), latestLandings: [receipt] },
    undo: () => response(409, { error: '另一个操作还没完成，请稍后再试。', interrupted: false }),
  };
  const ui = await open(t, routes);
  const card = await ui.show();
  const undo = ui.click('撤销这次合并', card);
  await until(() => card.textContent.includes('另一个操作还没完成'), '提示稍后重试');
  assert.equal(ui.find('撤销这次合并', card), undo);
  assert.equal(undo.disabled, false);
  assert.equal(ui.find('重新检查', card), undefined);
  assert.equal(ui.all(revisionPath).length, 1);
  routes.undo = { undone: true, result: { ok: true } };
  undo.click();
  await until(() => ui.find('合并到分支', card), '重试撤销成功');
  assert.deepEqual(ui.all('undo').map(call => call.data.receiptId), ['fresh', 'fresh']);
});

test('写回撤销中断后关闭重开仍需检查，两个页面共同确认后只允许撤销同版本的新写回', async t => {
  const receipt = { receiptId: 'saved', revName: 'r2', ok: true, canUndo: true };
  const info = { ...versions(directory), latestWritebacks: [receipt] };
  const routes = {
    [revisionPath]: info,
    undo: () => response(409, { error: '还不能确认撤销结果。', recoveryRequired: true }),
  };
  const ui = await open(t, routes);
  ui.click('撤销这次写回', await ui.show());
  await until(() => ui.find('重新检查'), '写回记录尚未更新');
  ui.pm.closeSheet();
  const sheet = await ui.show();
  ui.enter('#projects/item/' + matter.id);
  const drawer = ui.byId('ph-detail-backdrop');
  await until(() => ui.find('重新检查', drawer), '新打开的页面也不能再次撤销');
  for (const card of [sheet, drawer]) {
    assert.ok(ui.find('重新检查', card));
    assert.equal(ui.find('撤销这次写回', card), undefined);
    assert.equal(card.querySelector('.pm-wh-success'), null);
  }
  const reads = ui.all(revisionPath).length;
  routes[revisionPath] = { ...info, latestWritebacks: [
    { ...receipt, receiptId: 'new' }, { ...receipt, undoneAt: 20, canUndo: false },
  ] };
  ui.click('重新检查', drawer);
  await until(() => ui.find('撤销这次写回', sheet) && ui.find('撤销这次写回', drawer), '两处显示新的写回记录');
  assert.equal(ui.all(revisionPath).length, reads + 1);
  assert.equal(ui.find('重新检查'), undefined);
  assert.equal(sheet.querySelector('.pm-wh-warning'), null);
  assert.equal(ui.all('undo').length, 1);
  routes.undo = { undone: true, result: { ok: true } };
  ui.click('撤销这次写回', sheet);
  await until(() => ui.find('写回原目录', sheet), '撤销的是新的写回');
  assert.deepEqual(ui.all('undo').map(call => call.data.receiptId), ['saved', 'new']);
});

test('服务端报告撤销中断后又返回旧记录，仍需等到明确确认结果', async t => {
  const receipt = { id: 'saved', revName: 'r2', ok: true, canUndo: true };
  const info = { ...versions(directory), latestWritebacks: [receipt] };
  const routes = { [revisionPath]: info, undo: () => response(409, {
    error: '撤销中断。', interrupted: true, recoveryRequired: true,
  }) };
  const ui = await open(t, routes);
  const card = await ui.show();
  routes[revisionPath] = { ...info, latestWritebacks: [{ ...receipt, canUndo: false }],
    interrupted: [{ kind: 'undo', receiptId: receipt.id, interrupted: true, warning: '请检查备份目录。' }] };
  ui.click('撤销这次写回', card);
  await until(() => card.textContent.includes('请检查备份目录。'), '服务端也报告中断');
  routes[revisionPath] = info;
  ui.click('重新检查', card);
  await until(() => card.textContent.includes('图标.png'), '再次读到旧的写回记录');
  assert.equal(ui.find('撤销这次写回', card), undefined);
  assert.equal(card.querySelector('.pm-wh-success'), null);
  routes[revisionPath] = { ...info, latestWritebacks: [{ ...receipt, undone: true, undoneAt: 1798502400000, canUndo: false }] };
  ui.click('重新检查', card);
  await until(() => ui.find('写回原目录', card), '服务端已确认撤销完成');
  assert.equal(ui.find('撤销这次写回', card), undefined);
  assert.equal(ui.find('重新检查', card), undefined);
  assert.equal(card.querySelector('.pm-wh-warning, .pm-wh-success'), null);
  assert.equal(ui.all('undo').length, 1);
});

test('切换会话后不沿用上一会话未确认的撤销', async t => {
  const options = { state: { binding: { conversationId: 'before' } } };
  const info = { ...versions(git), latestLandings: [{ id: 'same', revName: 'r1', ok: true, canUndo: true }] };
  const ui = await open(t, { [revisionPath]: info,
    undo: () => response(409, { error: '撤销中断。', interrupted: true }),
  }, options);
  ui.click('撤销这次合并', await ui.show());
  await until(() => ui.find('重新检查'), '原会话需要确认');
  const oldCheck = ui.find('重新检查');
  options.state.binding = { conversationId: 'after' };
  const client = ui.w.eval('jarvis');
  await client.refresh();
  assert.equal(client.state.binding.conversationId, 'after');
  oldCheck.click();
  assert.equal(ui.all(revisionPath).length, 2);
  await ui.pm.refresh();
  await until(() => ui.find('撤销这次合并'), '新会话按自己的记录显示');
  assert.equal(ui.find('重新检查'), undefined);
  assert.equal(ui.card().querySelector('.pm-wh-warning'), null);
  assert.equal(ui.all(revisionPath).length, 3);
  assert.equal(ui.all('undo').length, 1);
});

test('历史操作按版本和来源显示，过滤失败、已撤销和其他项目的记录', async t => {
  const info = versions(git, directory, { ...directory, projectId: 'proj-other', revName: 'r3' });
  info.latestLandings = [
    { id: 'failed', revName: 'r1', ok: false }, { id: 'undone', revName: 'r1', undone: true },
    { id: 'other', revName: 'r1', alias: 'other' },
    { id: 'good', revName: 'r1', alias: 'game', targetBranch: 'release', mode: 'merge' },
  ];
  info.latestWritebacks = [{ receiptId: 'save', revName: 'r2', alias: 'art', backupDir: '/old',
    conflicts: [{ path: 'logo.png', savedAs: 'logo.sj-r2.png' }] }];
  const ui = await open(t, { [revisionPath]: info, undo: { undone: true, result: { ok: true } } });
  const card = await ui.show();
  assert.match(card.textContent, /logo.sj-r2.png/);
  assert.ok(ui.find('撤销这次写回'));
  const select = card.querySelector('select');
  assert.equal(select.options.length, 2);
  select.value = 'r1';
  select.dispatchEvent(new ui.w.Event('change'));
  assert.equal(ui.d.activeElement, card.querySelector('select'));
  assert.match(card.textContent, /已合并到分支 release/);
  assert.doesNotMatch(card.textContent, /logo|写回/);
  ui.click('撤销这次合并');
  await until(() => ui.find('合并到分支'), '撤销历史合并');
  assert.deepEqual(ui.all('undo')[0].data, { workRef, kind: 'git', receiptId: 'good' });
});

test('后台收到新版本后保留手动选择，所选版本已不存在时才改选当前版本', async t => {
  const options = { snapshot: { revision: 1, projects: [project], matters: [{ ...matter }] } };
  const routes = { [revisionPath]: versions(git, directory) };
  const ui = await open(t, routes, options);
  const card = await ui.show();
  const select = card.querySelector('select');
  assert.equal(select.value, 'r2');
  select.value = 'r1';
  select.dispatchEvent(new ui.w.Event('change'));
  const refresh = async (...revisions) => {
    routes[revisionPath] = versions(...revisions);
    options.snapshot.matters[0].updatedAt = ++options.snapshot.revision;
    await ui.pm.refresh();
    await until(() => ui.card().querySelector('select')?.options.length === revisions.length, '更新版本列表');
    return ui.card().querySelector('select').value;
  };
  const latest = { ...directory, revName: 'r3' };
  assert.equal(await refresh(git, directory, latest), 'r1');
  assert.ok(ui.find('合并到分支'));
  const extra = { ...folder, alias: 'extra', localPath: '/extra', writePolicy: 'readonly-link' };
  options.snapshot.projects = [{ ...project, assets: assets([repo, folder, extra]) }];
  assert.equal(await refresh(git, directory, latest, { ...directory, revName: 'r4' }), 'r1');
  assert.ok(ui.find('合并到分支'));
  assert.equal(await refresh(directory, latest), 'r3');
  assert.ok(ui.find('写回原目录'));
  assert.deepEqual(ui.posts(), []);
});

test('单个交付文件即使关联只读目录，也明确说明文件保留在交付区', async t => {
  const source = { ...folder, writePolicy: 'readonly-link' };
  const ui = await open(t, { [revisionPath]: versions({ revName: 'r1', kind: 'file', alias: source.alias }) }, {
    snapshot: { revision: 1, projects: [{ ...project, assets: assets([source]) }], matters: [matter] },
  });
  const card = await ui.show();
  assert.match(card.textContent, /已生成交付版本.*文件保留在交付区/);
  assert.doesNotMatch(card.textContent, /只供查看/);
  assert.equal(card.querySelector('button'), null);
});

test('切换事项时忽略迟到的版本，当前任务优先，旧式 workRef 也能显示，不能对只读目录写入', async t => {
  const pending = Promise.withResolvers();
  const other = 'JW-abc000000002';
  const readonly = { ...folder, alias: '图库', writePolicy: 'readonly-link' };
  const options = { snapshot: { revision: 1, projects: [{ ...project, assets: assets([repo, folder, readonly]) }],
    matters: [matter, { ...matter, id: 'other', workRefs: [workRef], activeWorkRef: null, workRef: other }] } };
  const ui = await open(t, {
    [revisionPath]: () => pending.promise,
    ['revisions/' + other]: { ...versions({ ...directory, alias: readonly.alias }), workRef: other },
  }, options);
  ui.pm.openMatter(matter.id);
  const card = await ui.show('other');
  assert.match(card.textContent, /只供查看/);
  pending.resolve(versions(git));
  await delay(10);
  assert.equal(ui.card(), card);
  assert.equal(card.querySelector('button'), null);
  assert.equal(ui.all(revisionPath).length, 1);
  assert.equal(ui.all('revisions/' + other).length, 1);
  assert.deepEqual(ui.posts(), []);
});

test('无法确认写入结果时不误报成功，工作区切换后旧按钮不能提交', async t => {
  const routes = { [revisionPath]: versions(git), land: { landed: false, receipt: { id: 'failed' } } };
  const ui = await open(t, routes);
  const card = await ui.show();
  ui.click('合并到分支');
  await until(() => card.textContent.includes('无法确认'), '结果未知');
  assert.equal(ui.find('撤销这次合并'), undefined);
  ui.w.eval('jarvis').state.binding = { conversationId: 'new' };
  ui.click('合并到分支');
  assert.equal(ui.posts().length, 1);
});

test('版本还没读完就收到新进展时补查一次，不让旧结果盖住新版本', async t => {
  const pending = Promise.withResolvers();
  const options = { snapshot: { revision: 1, projects: [project], matters: [{ ...matter, status: 'active' }] } };
  const routes = { [revisionPath]: () => pending.promise };
  const ui = await open(t, routes, options);
  ui.pm.openMatter(matter.id);
  options.snapshot = { revision: 2, projects: [project], matters: [matter] };
  await ui.pm.refresh();
  assert.equal(ui.all(revisionPath).length, 1);
  routes[revisionPath] = versions(directory);
  pending.resolve(versions());
  await until(() => ui.find('写回原目录'), '看到刚刚交付的新版本');
  assert.equal(ui.all(revisionPath).length, 2);
  assert.deepEqual(ui.posts(), []);
});

test('目录已变化的 409 不当作文件冲突，只有远程地址时不提供本机操作', async t => {
  const routes = { [revisionPath]: versions(git),
    land: () => response(409, { error: '本机来源已改变，请核对目录后重新发布。' }) };
  const ui = await open(t, routes);
  const card = await ui.show();
  ui.click('合并到分支');
  await until(() => card.textContent.includes('请核对目录'), '提示原目录发生变化');
  assert.doesNotMatch(card.textContent, /文件有冲突|已合并/);
  const remote = { ...repo, localPath: null, remoteUrl: 'https://example.invalid/game.git' };
  const other = await open(t, routes, { snapshot: { revision: 1,
    projects: [{ ...project, assets: assets([remote]) }], matters: [matter] } });
  const remoteCard = await other.show();
  assert.match(remoteCard.textContent, /需要本机仓库/);
  assert.equal(remoteCard.querySelector('button'), null);
});

test('版本未给出改动清单时显示已有文件名，写回后按实际操作补充文件数', async t => {
  const ui = await open(t, {
    [revisionPath]: versions({ revName: 'r1', kind: 'directory', alias: 'art', docs: ['说明.md'] }),
    writeback: { written: true, receipt: { id: 'save', operations: [
      { path: '说明.md', action: 'modified' }, { path: '保留.txt', action: 'skipped' },
    ] } },
  });
  const card = await ui.show();
  assert.match(card.textContent, /已生成交付版本.*说明.md/);
  ui.click('写回原目录');
  await until(() => ui.find('撤销这次写回'), '完成写回');
  assert.match(card.textContent, /改动了 1 个文件.*说明.md/);
  assert.doesNotMatch(card.textContent, /保留.txt/);
});

function recoverySlot(projectName, slotIndex, workRef, recoveryReason) {
  const projectKey = 'profile-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.' + projectName;
  return { slotId: projectKey + ':' + slotIndex, projectKey, slotIndex, workRef, recoveryReason, status: 'recovery-required' };
}

test('旧工作区为 0 B 时仍可核对工作目录，409 保留列表，确认成功后重新读取状态和空间', async t => {
  const stats = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const slot = recoverySlot('game', 2, workRef, '有未提交的改动，请先保存。');
  const other = recoverySlot('art', 1, null, 'EACCES: permission denied');
  const routes = {
    'legacy-workspaces': () => stats.promise,
    status: { recoverySlots: [slot, other] },
    'slots/acknowledge': () => response(409, { error: '目录里还有未处理的文件。' }),
  };
  const ui = await open(t, routes);
  assert.equal(ui.all('status').length, 0);
  ui.byId('pm-wh-cleanup').click();
  const panel = ui.byId('pm-wh-cleanup-panel');
  assert.equal(ui.all('legacy-workspaces').length, 1);
  assert.equal(ui.all('status')[0].method, 'GET', '空间统计返回前就开始查询目录');
  stats.resolve({ totalBytes: 0, organizations: [] });
  await until(() => ui.find('已核对，重新启用', panel), '显示待核对目录');
  assert.match(panel.textContent, /可释放约 0 B.*待核对工作目录/);
  assert.ok(panel.textContent.includes(workRef));
  assert.match(panel.textContent, /有未提交的改动，请先保存。.*art.*请先检查目录/);
  assert.doesNotMatch(panel.textContent, /EACCES|permission denied|recovery-required|game:2|art:1/);
  assert.equal(ui.find('清理旧工作区', panel), undefined);
  assert.equal(panel.querySelectorAll('li').length, 2);
  assert.deepEqual(ui.posts(), []);

  const action = ui.click('已核对，重新启用', panel);
  await until(() => !action.disabled, '重新启用被拒绝');
  assert.match(action.closest('li').querySelector('.pm-wh-warning').textContent, /还有未处理的文件.*保存或移走/);
  assert.equal(panel.querySelector('.pm-wh-success'), null);
  assert.equal(ui.all('status').length, 1);
  assert.equal(ui.posts()[0].path, 'slots/acknowledge');
  assert.deepEqual(ui.posts()[0].data, { slotId: 'profile-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.game:2' });

  routes['slots/acknowledge'] = () => pending.promise;
  action.click();
  assert.ok(action.disabled);
  action.click();
  assert.equal(ui.posts().length, 2);
  routes.status = { recoverySlots: [other] };
  routes['legacy-workspaces'] = { totalBytes: 1048576, organizations: [{ id: 'art', bytes: 1048576, count: 1 }] };
  pending.resolve({ acknowledged: true, slotId: slot.slotId });
  await until(() => panel.textContent.includes('可释放约 1 MB'), '重新统计可清理空间');
  assert.match(panel.textContent, /工作目录已重新启用。.*待核对工作目录.*art/);
  assert.ok(!panel.textContent.includes(workRef));
  assert.doesNotMatch(panel.textContent, /还有未处理的文件/);
  assert.ok(ui.find('清理旧工作区', panel));
  assert.equal(ui.all('legacy-workspaces').length, 2);
  assert.equal(ui.all('status').length, 2);
  assert.equal(ui.all('cleanup-legacy').length, 0);
});

test('两个清理面板不能同时启用同一目录，成功后同步刷新，旧按钮失效', async t => {
  const pending = Promise.withResolvers();
  const slot = recoverySlot('game', 3, workRef, '回执已丢失');
  const routes = {
    'legacy-workspaces': { totalBytes: 0, organizations: [] },
    status: { recoverySlots: [slot] },
    'slots/acknowledge': () => pending.promise,
  };
  const ui = await open(t, routes);
  ui.enter();
  const panels = ['pm-wh-cleanup', 'ph-wh-cleanup'].map(id => {
    ui.byId(id).click();
    return ui.byId(id + '-panel');
  });
  await until(() => panels.every(panel => ui.find('已核对，重新启用', panel)), '两处都显示工作目录');
  for (const panel of panels) assert.doesNotMatch(panel.textContent, /回执/);
  const first = ui.click('已核对，重新启用', panels[0]);
  const peer = ui.find('已核对，重新启用', panels[1]);
  assert.ok(first.disabled && peer.disabled);
  peer.click();
  assert.equal(ui.posts().length, 1);
  routes.status = { recoverySlots: [] };
  pending.resolve({ acknowledged: true, slotId: slot.slotId });
  await until(() => panels.every(panel => panel.textContent.includes('已重新启用') &&
    panel.textContent.includes('可释放约 0 B')), '两处均已更新');
  for (const panel of panels) assert.doesNotMatch(panel.textContent, /待核对工作目录|已核对，重新启用/);
  assert.equal(ui.all('status').length, 4);
  assert.equal(ui.all('legacy-workspaces').length, 4);
  first.click();
  assert.equal(ui.posts().length, 1);
});

test('目录状态读取失败不影响清理，重新启用遇到 404 或编号不符时不误报成功', async t => {
  const routes = {
    'legacy-workspaces': { totalBytes: 1024, organizations: [{ id: 'art', bytes: 1024, count: 1 }] },
    status: () => response(503, { error: '暂时无法读取目录。' }),
  };
  const ui = await open(t, routes);
  const toggle = ui.byId('pm-wh-cleanup');
  const panel = ui.byId('pm-wh-cleanup-panel');
  toggle.click();
  await until(() => ui.find('清理旧工作区', panel), '保留清理功能');
  assert.equal(ui.find('已核对，重新启用', panel), undefined);
  toggle.click();
  routes.status = { recoverySlots: [recoverySlot('art', 0, null)] };
  routes['slots/acknowledge'] = () => response(404, { error: '找不到这个工作目录。' });
  toggle.click();
  await until(() => ui.find('已核对，重新启用', panel), '显示待核对目录');
  const action = ui.click('已核对，重新启用', panel);
  await until(() => !action.disabled, '提示目录不存在');
  assert.match(panel.textContent, /找不到这个工作目录/);
  routes['slots/acknowledge'] = { acknowledged: true, slotId: recoverySlot('art', 1, null).slotId };
  action.click();
  await until(() => !action.disabled, '确认返回的目录编号不匹配');
  assert.match(panel.textContent, /无法确认目录是否已重新启用/);
  assert.equal(panel.querySelector('.pm-wh-success'), null);
  assert.equal(ui.all('status').length, 2);
});

test('空间清理按需读取，确认前不删除，显示各部门大小、本次清理量和未清理目录数', async t => {
  const before = { totalBytes: 2 ** 30 + 5 * 2 ** 20, organizations: [
    { id: 'art', bytes: 5 * 2 ** 20, count: 1 }, { id: 'root', bytes: 2 ** 30, count: 3 },
  ] };
  const pending = Promise.withResolvers();
  const routes = { 'legacy-workspaces': before, 'cleanup-legacy': () => pending.promise };
  const ui = await open(t, routes);
  assert.equal(ui.all('legacy-workspaces').length, 0);
  ui.byId('pm-wh-cleanup').click();
  const panel = ui.byId('pm-wh-cleanup-panel');
  await until(() => ui.find('清理旧工作区', panel), '读取空间');
  assert.match(panel.textContent, /美术部.*1 个.*5 MB.*root.*3 个.*1 GB/);
  assert.match(panel.textContent, /不会影响正在运行的任务和代码仓库/);
  assert.equal(ui.all('legacy-workspaces')[0].method, 'GET');
  ui.click('清理旧工作区', panel);
  const cancelled = ui.find('确认清理', panel);
  ui.click('取消', panel);
  cancelled.click();
  assert.deepEqual(ui.posts(), []);
  ui.click('清理旧工作区', panel);
  const confirm = ui.click('确认清理', panel);
  confirm.click();
  assert.equal(ui.posts().length, 1);
  assert.deepEqual(ui.all('cleanup-legacy')[0].data, { dryRun: false });
  assert.match(panel.textContent, /正在清理/);
  routes['legacy-workspaces'] = { totalBytes: 0, organizations: [] };
  pending.resolve({ cleaned: true, reclaimedBytes: 2 ** 30, removedDirs: ['one'], skippedDirs: ['running'] });
  await until(() => panel.textContent.includes('可释放约 0 B'), '清理后刷新');
  assert.match(panel.textContent, /本次清理了 1 GB.*跳过了 1 个目录.*24 小时.*释放磁盘空间/);
  assert.doesNotMatch(panel.textContent, /已释放/);
  assert.equal(ui.all('legacy-workspaces').length, 2);
  assert.equal(ui.find('清理旧工作区', panel), undefined);
  ui.byId('pm-wh-cleanup').click();
  assert.equal(panel.hidden, true);
  ui.byId('pm-wh-cleanup').click();
  await until(() => panel.textContent.includes('可释放约 0 B'), '重新展开并统计');
  assert.doesNotMatch(panel.textContent, /本次清理|跳过了/);
  assert.equal(ui.all('legacy-workspaces').length, 3);
});

test('旧工作区即使为 0 B 也能清理，目录数为零的部门不显示', async t => {
  const routes = {
    'legacy-workspaces': { totalBytes: 0, organizations: [
      { id: 'art', count: 2, bytes: 0 }, { id: 'empty', count: 0, bytes: 0 },
    ] },
    'cleanup-legacy': { cleaned: true, reclaimedBytes: 0, removedDirs: ['one', 'two'], skippedDirs: [] },
  };
  const ui = await open(t, routes);
  ui.byId('pm-wh-cleanup').click();
  const panel = ui.byId('pm-wh-cleanup-panel');
  await until(() => panel.textContent.includes('可释放约 0 B'), '统计空目录');
  assert.match(panel.textContent, /美术部.*2 个.*0 B/);
  assert.doesNotMatch(panel.textContent, /empty/);
  ui.click('清理旧工作区', panel);
  routes['legacy-workspaces'] = { totalBytes: 0, organizations: [{ id: 'art', count: 0, bytes: 0 }] };
  ui.click('确认清理', panel);
  await until(() => ui.all('legacy-workspaces').length === 2 && panel.textContent.includes('可释放约 0 B'), '空目录清理完成');
  assert.equal(panel.querySelector('li'), null);
  assert.equal(ui.find('清理旧工作区', panel), undefined);
  assert.equal(ui.all('cleanup-legacy').length, 1);
});

test('项目管理的空间清理可重试，只统计可清理目录，失败后重新读取且不自动再次清理', async t => {
  const routes = { 'legacy-workspaces': () => response(503, { error: '服务暂不可用' }),
    'cleanup-legacy': () => response(409, { error: '不能清理' }) };
  const ui = await open(t, routes);
  ui.enter();
  ui.byId('ph-wh-cleanup').click();
  const panel = ui.byId('ph-wh-cleanup-panel');
  await until(() => ui.find('重试', panel), '统计失败');
  assert.match(panel.textContent, /服务暂不可用/);
  routes['legacy-workspaces'] = { totalBytes: 2 ** 30, reclaimableBytes: 524288, organizations: [
    { organizationId: 'game', name: '<img src=x>', totalBytes: 2 ** 30, reclaimableBytes: 524288,
      directories: [{ active: true }, { active: false }] },
  ] };
  ui.click('重试', panel);
  await until(() => ui.find('清理旧工作区', panel), '重试成功');
  assert.match(panel.textContent, /可释放约 512 KB.*<img src=x>.*1 个.*512 KB/);
  assert.equal(panel.querySelector('img'), null);
  ui.click('清理旧工作区', panel);
  ui.click('确认清理', panel);
  await until(() => panel.textContent.includes('不能清理') && ui.find('清理旧工作区', panel), '失败后刷新');
  assert.doesNotMatch(panel.textContent, /已释放/);
  assert.equal(ui.all('legacy-workspaces').length, 3);
  assert.equal(ui.posts().length, 1);
});
