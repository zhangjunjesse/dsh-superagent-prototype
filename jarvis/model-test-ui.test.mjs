import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const read = name => readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
const id = 'p-test', sentinel = 'sk-probe-only-do-not-display';
const endpoint = '/jarvis/api/projects-matters/projects/p-test/model-test';
const action = name => '[data-model-action="' + name + '"]';
const launch = '[data-model-test="p-test"]';
const saved = {
  enabled: true, connectionId: 'connection-a', model: 'deepseek-flash', budgetFen: 250,
  grants: [{ instanceId: 'qa', purpose: 'acceptance' }, { instanceId: 'dev', purpose: 'development' }],
  maxRequests: 12,
};

async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for model-test UI');
    await pause(5);
  }
}

// Use the actual page scripts and CSRF client. No host credentials or requests are needed.
async function fixture(t, state = {}) {
  const dom = new JSDOM(read('index.html'), { url: 'http://localhost/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, d = w.document, requests = [], errors = [];
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  w.addEventListener('error', event => errors.push(event.message));
  w.confirm = () => true;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};
  const project = { id, mode: 'sj', name: '演示项目', defaultOrgId: 'qa', groups: [] };
  const matter = { id: 'm-test', projectId: id, title: '原工单', status: 'blocked', modelTestRequired: true };
  const data = {
    revision: 8, projects: [project, { id: 'outside', name: '外部项目', mode: 'external' }],
    matters: [matter], organizations: [{ id: 'qa', name: '测试部' }, { id: 'dev', name: '研发部' }],
  };
  const view = {
    projectId: id, revision: 1, available: true, departments: data.organizations, models: ['deepseek-v4-pro', saved.model],
    connections: [{ id: 'connection-a', name: '专用测试账号' }], binding: null,
    pending: 1, usage: { spentFen: 0, requests: 0, heldFen: 0 }, history: [],
  };
  const api = { reply: () => Response.json(view) };
  w.fetch = async (path, options) => {
    if (path === '/jarvis/api/state') return Response.json({ csrf: 'test-csrf', projectsMatters: true, ...state });
    if (path === '/jarvis/api/projects-matters') return Response.json(data);
    const call = { path, method: options.method, csrf: options.headers['X-Jarvis-CSRF'],
      body: options.body && JSON.parse(options.body) };
    requests.push(call);
    return api.reply(call.body);
  };
  for (const name of ['identity', 'layout', 'projects-matters', 'project-hub']) {
    const script = d.createElement('script');
    script.textContent = read(name + '.js');
    d.body.append(script);
  }
  await until(() => w.jarvisProjectsMatters.getState().loaded);
  w.projectHubUI.enter('#projects/p/' + id);
  const get = selector => d.querySelector(selector);
  const click = selector => { assert.ok(get(selector), selector); get(selector).click(); };
  const ready = () => until(() => get('.ph-model-form')?.getAttribute('aria-busy') === 'false');
  const open = async (selector = launch) => { click(selector); await ready(); };
  return { w, d, requests, api, project, matter, view, get, click, open, ready };
}

test('model-test UI defers loading, edits grants by department and submits exact limits and references only', async t => {
  const { w, d, requests, view, api, open, click, get, ready } = await fixture(t);
  assert.equal(requests.length, 0);
  click('[data-ph-inner-tab="about"]');
  click('#ph-edit-project-btn');
  const name = get('#ph-pm-name');
  name.value = '项目草稿';
  name.dispatchEvent(new w.Event('input'));
  await open('#ph-project-form ' + launch);
  assert.equal(requests[0].path, endpoint);
  assert.equal(requests[0].method, 'GET');
  assert.equal(get('.ph-model-test input[type=password]'), null);
  assert.match(get('.ph-model-test').textContent, /未绑定/);
  get('#ph-model-connection').value = saved.connectionId;
  assert.equal(get('#ph-model-choice').value, '');
  assert.equal(get('#ph-model-choice').options[1].value, 'deepseek-v4-pro');
  get('#ph-model-choice').value = saved.model;
  get('#ph-model-budget').value = '2.50';
  get('#ph-model-requests').value = '12';
  click('.ph-model-form [type=submit]');
  assert.match(get('.ph-model-notice').textContent, /至少选择/);
  assert.equal(requests.length, 1);
  const roles = d.querySelectorAll('.ph-model-grants select');
  roles[0].value = 'acceptance';
  roles[1].value = 'development';
  const deferred = Promise.withResolvers();
  api.reply = () => deferred.promise;
  click('.ph-model-form [type=submit]');
  click('.ph-model-form [type=submit]');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { path: endpoint, method: 'PUT', csrf: 'test-csrf',
    body: { revision: 1, action: 'bind', binding: saved } });
  view.binding = saved;
  view.revision++;
  view.usage = { spentFen: 25, heldFen: 10, requests: 2 };
  view.history = [{ time: '2026-12-23T01:00:00Z', department: '测试部', status: '已完成', requests: 2, costFen: 25 }];
  deferred.resolve(Response.json(view));
  await ready();
  assert.match(get('.ph-model-stats').textContent, /¥2\.15/);
  assert.match(get('.ph-model-history').textContent, /测试部已完成2 次 · ¥0\.25/);
  assert.equal(get('.ph-model-grants select').value, 'acceptance');
  click(action('close'));
  assert.equal(get('#ph-pm-name').value, '项目草稿');
  assert.ok(!JSON.stringify(w.localStorage).includes('connection-a'));
});

test('model-test UI follows authoritative matter flag, supports native operations and keeps project scope', async t => {
  const { w, requests, api, view, click, get, ready, open, matter } = await fixture(t);
  w.projectHubUI.enter('#projects/item/m-test');
  await open('#ph-drawer-body ' + launch);
  click(action('close'));
  w.projectHubUI.leave();
  w.jarvisProjectsMatters.openMatter('m-test');
  view.connections = [];
  await open('#pm-sheet-model-test');
  assert.ok(get('.ph-model-form [type=submit]').disabled);
  const reply = Promise.withResolvers();
  api.reply = () => reply.promise;
  click(action('create'));
  assert.match(get('.ph-model-notice').textContent, /本机凭据窗口/);
  assert.deepEqual(requests.at(-1).body, { action: 'create', revision: 1 });
  view.connections.push({ id: saved.connectionId, name: '专用测试账号' });
  view.revision++;
  view.binding = saved;
  reply.resolve(Response.json(view));
  await ready();
  api.reply = input => {
    if (input.action === 'disable') view.binding = { ...saved, enabled: false };
    if (input.action === 'remove') { view.binding = null; view.connections = []; }
    view.revision++;
    return Response.json(view);
  };
  for (const command of ['rotate', 'disable', 'remove']) {
    const revision = view.revision;
    click(action(command));
    await ready();
    assert.deepEqual(requests.at(-1).body, { action: command, revision,
      ...(command === 'disable' ? {} : { connectionId: saved.connectionId }) });
    if (command === 'disable') assert.match(get('.ph-model-strip').textContent, /已停用/);
  }
  click(action('close'));
  assert.ok(w.jarvisProjectsMatters.isSheetOpen());
  matter.modelTestRequired = false;
  await w.jarvisProjectsMatters.refresh({ force: true });
  assert.equal(get('#pm-sheet-model-test'), null);
  w.projectHubUI.enter('#projects/p/outside');
  assert.equal(get('.ph-sheet-head [data-model-test]'), null);
  w.projectHubUI.openModelTest('outside');
  assert.equal(get('#ph-model-test'), null);
  assert.ok(requests.every(req => req.path === endpoint));
});

test('model-test UI never displays provider errors or tainted references, and blocks stale or unavailable writes', async t => {
  const { w, d, requests, api, view, open, click, get, ready } = await fixture(t);
  view.binding = saved;
  view.extra = sentinel;
  view.reason = sentinel;
  view.history = [{ time: Date.now(), department: '测试', status: sentinel, requests: 1, costFen: 1 }];
  await open();
  api.reply = () => Response.json({ error: 'credential ' + sentinel }, { status: 409 });
  click('.ph-model-form [type=submit]');
  await ready();
  assert.match(get('.ph-model-notice').textContent, /刷新/);
  assert.equal(get('.ph-model-form [type=submit]').disabled, true);
  assert.equal(requests.length, 2);
  api.reply = () => Response.json({ ...view, available: false, reason: '凭据服务尚未连接' });
  await open(action('reload'));
  assert.match(get('.ph-model-strip').textContent, /凭据服务尚未连接/);
  assert.ok(get(action('create')).disabled && get('.ph-model-form [type=submit]').disabled);
  for (const malicious of [{ projectId: 'other' }, { connections: [{ id: sentinel, name: '<img src=x>' }] }]) {
    api.reply = () => Response.json({ ...view, ...malicious });
    await open(action('reload'));
    assert.match(get('.ph-model-notice').textContent, /无法读取/);
    assert.equal(get('.ph-model-test img'), null);
    assert.ok(get('.ph-model-form [type=submit]').disabled);
  }
  assert.ok(!d.documentElement.outerHTML.includes(sentinel));
  assert.ok(!JSON.stringify(requests).includes(sentinel));
  assert.ok(!JSON.stringify(w.localStorage).includes(sentinel));
});

test('an older model-test request cannot replace a newer editor, even after transport cancellation', async t => {
  const { api, view, click, open, get } = await fixture(t);
  const deferred = Promise.withResolvers();
  api.reply = () => deferred.promise;
  click(launch);
  click(action('close'));
  api.reply = () => Response.json({ ...view, binding: saved });
  await open();
  deferred.resolve(Response.json(view));
  await pause(10);
  assert.match(get('.ph-model-strip').textContent, /已启用/);
});

for (const operation of ['rotate', 'create', 'bind', 'reload']) {
  test('emergency disable supersedes a pending ' + operation + ' in the same editor', async t => {
    const { api, view, requests, open, click, get, ready } = await fixture(t);
    view.binding = saved;
    await open();
    const prior = Promise.withResolvers(), stop = Promise.withResolvers();
    // Ignore cancellation to simulate a response that was already in flight.
    api.reply = body => body?.action === 'disable' ? stop.promise : prior.promise;
    click(action(operation));
    const form = get('.ph-model-form');
    assert.equal(form.inert, true);
    assert.ok(!form.contains(get(action('disable'))));
    assert.equal(get(action('disable')).disabled, false);
    click(action('disable'));
    click(action('disable'));
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.at(-1), { path: endpoint, method: 'PUT', csrf: 'test-csrf',
      body: { revision: 1, action: 'disable' } });
    if (operation === 'create' || operation === 'bind') {
      prior.resolve(Response.json({ error: 'late conflict' }, { status: 409 }));
      await pause(10);
      assert.equal(form.inert, true);
      assert.equal(get(action('disable')).disabled, true);
      assert.match(get('.ph-model-notice').textContent, /正在停用/);
    }
    stop.resolve(Response.json({ ...view, revision: 2, binding: { ...saved, enabled: false } }));
    await ready();
    if (operation === 'rotate' || operation === 'reload') {
      prior.resolve(Response.json(view));
      await pause(10);
    }
    assert.equal(form.inert, false);
    assert.equal(get(action('disable')), null);
    assert.match(get('.ph-model-strip').textContent, /已停用/);
    assert.match(get('.ph-model-notice').textContent, /已停用/);
    assert.equal(requests.length, 3);
  });
}

test('a stale or unconfirmed disable receipt cannot report successful revocation', async t => {
  const { api, view, requests, open, click, get, ready } = await fixture(t);
  view.binding = saved;
  await open();
  for (const reply of [
    Response.json({ error: 'conflict' }, { status: 409 }),
    Response.json({ ...view, revision: 2 }),
    Response.json({ ...view, binding: { ...saved, enabled: false } }),
  ]) {
    api.reply = () => reply;
    click(action('disable'));
    await ready();
    assert.match(get('.ph-model-notice').textContent, /尚未确认停用/);
    assert.match(get('.ph-model-strip').textContent, /已启用/);
    assert.equal(get(action('bind')).disabled, true);
    assert.equal(get(action('reload')).disabled, false);
  }
  assert.equal(requests.length, 4);
});

test('model-test UI requires current model and grant, preserves valid edits across updates, and rejects stale project mode', async t => {
  const { w, view, click, open, get, project, requests } = await fixture(t);
  view.binding = saved;
  view.models = ['deepseek-v4-pro'];
  view.departments = [{ id: 'new-org', name: '其他部门' }];
  await open();
  assert.match(get('.ph-model-test').textContent, /原模型不可用/);
  assert.equal(get('#ph-model-choice').value, '');
  get('#ph-model-choice').value = 'deepseek-v4-pro';
  click(action('bind'));
  assert.equal(requests.length, 1);
  assert.match(get('.ph-model-notice').textContent, /已失效部门/);
  get('#ph-model-budget').value = '13.25';
  project.mode = 'external';
  await w.jarvisProjectsMatters.refresh({ force: true });
  assert.equal(get('#ph-model-budget').value, '13.25');
  click(action('disable'));
  assert.match(get('.ph-model-notice').textContent, /项目已变更/);
  assert.equal(requests.length, 1);
});

test('a disconnected credential service still allows disabling a binding and distinguishes tiny charges from zero', async t => {
  const { view, api, open, get, click, ready, requests } = await fixture(t);
  view.binding = { ...saved };
  view.available = false;
  view.usage = { spentFen: 0.12, heldFen: 0, requests: 1 };
  await open();
  assert.match(get('.ph-model-test').textContent, /余额不足时停止发送/);
  assert.match(get('.ph-model-test').textContent, /独立服务账户/);
  assert.match(get('.ph-model-test').textContent, /不足 ¥0\.01/);
  assert.ok(get(action('bind')).disabled);
  assert.equal(get(action('disable')).disabled, false);
  api.reply = () => Response.json({ ...view, revision: 2, binding: { ...saved, enabled: false } });
  click(action('disable'));
  await ready();
  assert.deepEqual(requests.at(-1).body, { action: 'disable', revision: 1 });
  assert.equal(get(action('disable')), null);
});

test('department display names cannot lock out a revoke, and a disconnected connection can be removed', async t => {
  const { view, open, get, api } = await fixture(t);
  view.binding = { ...saved };
  view.departments = view.departments.map(row => ({ ...row, name: '<bad>' }));
  view.ready = false;
  await open();
  assert.match(get('.ph-model-strip').textContent, /环境未就绪/);
  assert.equal(get(action('disable')).disabled, false);
  api.reply = () => Response.json({ ...view, available: false });
  await open(action('reload'));
  assert.equal(get(action('remove')).disabled, false);
  assert.equal(get(action('rotate')).disabled, true);
});


test('after an interrupted wait the matter can notify only its original live work', async t => {
  const { w, click, get, matter } = await fixture(t);
  Object.assign(matter, { modelTestRequired: false, modelTestResume: true, activeWorkRef: 'JW-resume' });
  const calls = [];
  w.eval('jarvis').submitFromMatter = async input => { calls.push(input); return { submitted: true, admitted: Promise.resolve({ ok: true }) }; };
  await w.jarvisProjectsMatters.refresh({ force: true });
  w.jarvisProjectsMatters.openMatter('m-test');
  matter.activeWorkRef = 'JW-other';
  click('#pm-sheet-model-resume');
  await until(() => w.jarvisProjectsMatters.getState().matters[0].activeWorkRef === 'JW-other');
  assert.equal(calls.length, 0);
  matter.activeWorkRef = 'JW-resume';
  await w.jarvisProjectsMatters.refresh({ force: true });
  assert.ok(get('#pm-sheet-model-resume'));
  click('#pm-sheet-model-resume');
  await until(() => calls.length === 1);
  assert.equal(calls[0].matterId, 'm-test');
  assert.equal(calls[0].workRef, 'JW-resume');
});


test('global credential sites expose the legacy verification controls only for their own configured projects', async t => {
  for (const enabled of [true, false]) {
    const { w, get, requests, click } = await fixture(t, { globalCredentials: true, verificationProjects: enabled ? [id] : ['p-other'] });
    assert.equal(Boolean(get(launch)), enabled);
    click('[data-ph-inner-tab="about"]');
    click('#ph-edit-project-btn');
    assert.equal(Boolean(get('#ph-project-form ' + launch)), enabled);
    if (!enabled) {
      await w.projectHubUI.openModelTest(id);
      assert.equal(get('#ph-model-test'), null);
    }
    assert.equal(requests.length, 0);
  }
});
