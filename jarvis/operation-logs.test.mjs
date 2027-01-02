import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { OperationLogs } from './operation-logs/index.mjs';

const publicRoot = new URL('./public/', import.meta.url);
const html = readFileSync(new URL('index.html', publicRoot), 'utf8');
const model = { provider: 'provider', model: 'fixture', reasoningEffort: 'max' };
const organization = (id, parent) => ({ id, parent, kind: parent ? 'instance' : 'root', name: parent ? '研发' : '集团中枢', brainName: '贾维斯',
  description: '组织职责', capabilities: '分析', concurrency: 3, workerTools: ['read'], workspace: 'D:/fixture/' + id, model, roleModels: { router: model, worker: model } });
const event = (id, changes = {}) => ({ id, at: `2026-11-${id === 1 ? '17' : '16'}T0${id}:00:00Z`, organizationId: 'root', organizationName: '集团中枢',
  role: id === 2 ? 'router' : 'worker', level: 'info', event: id === 2 ? 'task.snapshot' : 'tool/result', title: `事件 ${id}`, summary: `任务 task-${id} 已有进展`,
  traceId: id === 2 ? 'work:root:JW-two' : 'work:root:JW-one', refs: {}, historical: id === 2, ...changes });
const coverage = { since: '2026-11-16T00:00:00Z', sources: [{ id: 'sessions', label: '模型与工具事件', status: 'ready', detail: '已开始记录' },
  { id: 'history', label: '历史数据', status: 'partial', detail: '只保留已有记录，不补造缺失环节' }] };
const until = async (predicate, label = 'UI condition') => {
  const deadline = Date.now() + 2500;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out: ' + label); await delay(10); }
};

async function open(t, { hash = '#logs', runtime = 'dsh', rows = [event(3), event(2), event(1)], hook } = {}) {
  const dom = new JSDOM(html, { url: 'http://logs.invalid/jarvis/' + hash, runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, d = w.document, requests = [], errors = [], timers = new Map(), downloads = [], blobs = [];
  const state = { runtime, csrf: 'fixture', gateway: false, basic: { revision: 1, value: { assistantName: '贾维斯' } },
    model: { revision: 1, hasKey: false, value: { protocol: 'chat-completions', endpoint: 'provider', model: 'fixture', sampling: 'default', temperature: '', topP: '', maxTokens: '', reasoning: 'max', timeout: '120', retries: '2', stream: true } },
    models: { groups: [{ id: 'provider', name: '模型服务', models: [{ id: 'fixture', name: 'Fixture', reasoning: { efforts: [{ id: 'max', name: 'Max' }] } }] }] },
    turns: [{ id: 'old-turn', user: '原来的目标', assistant: '保留的回复', status: 'complete' }], active: null };
  if (runtime === 'dsh') for (const key of ['protocol', 'sampling', 'topP', 'retries']) delete state.model.value[key];
  const backend = { hook, rows, state, coverage, details: new Map(rows.map(item => [item.id, { ...item, detail: { provenance: 'event', observedAt: item.at,
    sessionEvent: { seq: item.id, time: item.at, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'message-' + item.id,
      role: 'tool', callId: 'call-' + item.id, source: { kind: 'tool', callId: 'call-' + item.id }, content: [{ type: 'text', text: `实际结果 ${item.id}` }] } } } } }])) };
  const id = name => d.getElementById(name);
  w.structuredClone = structuredClone; w.TextDecoder = TextDecoder; w.Blob = Blob;
  w.HTMLElement.prototype.scrollTo = () => {}; w.HTMLElement.prototype.scrollIntoView = function () { this.dataset.scrolledIntoView = 'true'; };
  w.matchMedia = () => ({ matches: false });
  let visibility = 'visible', timerId = 1000000;
  Object.defineProperty(d, 'visibilityState', { configurable: true, get: () => visibility });
  const originalTimeout = w.setTimeout.bind(w), originalClear = w.clearTimeout.bind(w);
  w.setTimeout = (callback, ms, ...args) => {
    if (ms !== 5000) return originalTimeout(callback, ms, ...args);
    const result = ++timerId; timers.set(result, () => callback(...args)); return result;
  };
  w.clearTimeout = timer => { timers.delete(timer); originalClear(timer); };
  w.URL.createObjectURL = blob => { blobs.push(blob); return 'blob:log-event'; }; w.URL.revokeObjectURL = () => {};
  const originalClick = w.HTMLAnchorElement.prototype.click;
  w.HTMLAnchorElement.prototype.click = function () { if (this.download) downloads.push(this.download); else originalClick.call(this); };
  w.fetch = async (url, options = {}) => {
    const parsed = new URL(url, w.location.href), path = parsed.pathname.replace(/^\/jarvis/, ''), method = options.method || 'GET';
    const request = { path, method, query: parsed.searchParams, body: options.body ? JSON.parse(options.body) : undefined }; requests.push(request);
    if (backend.hook) { const response = await backend.hook(request, options); if (response) return response; }
    if (path === '/api/state') return Response.json(backend.state);
    if (path === '/api/system') return Response.json({ available: true, configured: true, revision: 1, rootId: 'root', nodes: [organization('root', null), organization('child', 'root')],
      defaults: { model, workerTools: ['read'] }, catalogs: { root: { tools: [], skills: [], complete: true } }, runtime: { instances: [] } });
    if (path === '/api/tools') return Response.json({ revision: 1, tools: [] });
    if (path === '/api/logs') {
      const filtered = backend.rows.filter(item => (!request.query.get('organization') || item.organizationId === request.query.get('organization')) &&
        (!request.query.get('role') || item.role === request.query.get('role')) && (!request.query.get('level') || item.level === request.query.get('level')) &&
        (!request.query.get('trace') || item.traceId === request.query.get('trace')) && (!request.query.get('q') || JSON.stringify(item).includes(request.query.get('q'))));
      const candidates = filtered.filter(item => !request.query.get('before') || item.id < Number(request.query.get('before'))), items = candidates.slice(0, 2);
      return Response.json({ items, nextCursor: candidates.length > items.length ? items.at(-1).id : null, total: filtered.length,
        organizations: [{ id: 'root', name: '集团中枢' }, { id: 'child', name: '研发' }], coverage: backend.coverage });
    }
    if (/^\/api\/logs\/\d+$/.test(path)) return backend.details.has(Number(path.split('/').at(-1))) ? Response.json(backend.details.get(Number(path.split('/').at(-1)))) : Response.json({ error: '记录已不可用' }, { status: 404 });
    if (path === '/api/notifications') return Response.json({ items: [], nextCursor: 0, pending: 0 });
    if (method === 'PUT' && ['/api/basic', '/api/model'].includes(path)) {
      const key = path.slice('/api/'.length); backend.state[key] = { ...backend.state[key], revision: backend.state[key].revision + 1, value: request.body.value };
      return Response.json(backend.state[key]);
    }
    throw new Error('Unexpected request ' + method + ' ' + path);
  };
  w.addEventListener('error', e => { errors.push(String(e.error || e.message)); e.preventDefault(); });
  t.after(() => { w.operationLogsUI?.leave(); w.close(); assert.deepEqual(errors, [], 'page scripts remain usable'); });
  for (const file of ['identity', 'layout', 'model-catalog', 'model-picker', 'capabilities', 'composition', 'operation-logs', 'settings', 'chat']) {
    const script = d.createElement('script'); script.textContent = readFileSync(new URL(file + '.js', publicRoot), 'utf8'); d.body.append(script);
  }
  await until(() => !id('settings-form').inert, 'workspace ready');
  await delay(15);
  const go = async hash => { w.location.hash = hash; await delay(20); };
  const input = (name, value) => { const element = id(name); element.value = value; element.dispatchEvent(new w.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
  const submit = name => id(name).dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  const listRequests = () => requests.filter(request => request.path === '/api/logs');
  const tick = async () => { const pending = [...timers.values()]; timers.clear(); for (const callback of pending) callback(); await delay(20); };
  const setVisibility = async value => { visibility = value; d.dispatchEvent(new w.Event('visibilitychange')); await delay(20); };
  return { w, d, id, go, input, submit, backend, requests, listRequests, tick, timers, setVisibility, downloads, blobs };
}

test('unified right rail hosts navigation and tools while log controls occupy a separate wrapping status row', t => {
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const d = window.document;
  for (const file of ['ui.css', 'operation-logs.css']) {
    const style = d.createElement('style');
    style.textContent = readFileSync(new URL(file, publicRoot), 'utf8');
    d.head.append(style);
  }
  const css = element => window.getComputedStyle(element);
  assert.equal(d.querySelector('#rsi-suggestions small').textContent, '请核对授权内容。填入输入框后，仍需你手动发送才会发起请求。');
  for (const id of ['conversation-page', 'projects-page', 'settings-page', 'operation-logs-page']) {
    assert.equal(d.querySelector('#' + id + ' > header'), null, id + ' has no topbar');
  }
  const rail = d.getElementById('app-right-rail');
  assert.ok(rail?.matches('.right-rail'));
  const nav = rail.querySelector('.rail-nav.app-nav');
  assert.deepEqual([...nav.children].map(tab => tab.querySelector('span')?.textContent), ['工作台', '项目', '组织', '日志']);
  const link = rail.querySelector('[data-dsh-host-link]');
  assert.ok(link);
  assert.equal(link.textContent, '打开原生工作区');
  assert.equal(link.title, '打开原生工作区');
  assert.equal(css(rail).display, 'flex');
  assert.equal(css(rail).width, '60px');

  const logsPage = d.getElementById('operation-logs-page');
  const bar = logsPage.querySelector(':scope > .logs-status-bar');
  assert.ok(bar);
  assert.ok(bar.nextElementSibling.matches('.logs-workspace'));
  for (const id of ['logs-count', 'logs-refresh-status', 'logs-refresh', 'logs-toggle-refresh', 'logs-coverage',
    'logs-coverage-summary', 'logs-coverage-since', 'logs-coverage-sources']) {
    assert.equal(d.querySelectorAll('#' + id).length, 1, id);
    assert.ok(bar.contains(d.getElementById(id)), id);
  }
  assert.equal(css(bar).display, 'flex');
  assert.equal(css(bar).flexWrap, 'wrap');
  assert.equal(css(bar).justifyContent, 'space-between');
  const popover = bar.querySelector('#logs-coverage .logs-coverage-popover');
  assert.equal(css(popover).position, 'absolute');
  assert.equal(css(popover).overflow, 'auto');
  assert.ok(Number(css(bar).zIndex) > 0);
  for (let parent = popover.parentElement; parent !== logsPage; parent = parent.parentElement) {
    assert.doesNotMatch(css(parent).overflow, /hidden|clip|auto|scroll/);
  }
});

test('status row keeps manual refresh, pause, resume and the coverage disclosure interactive', async t => {
  const ui = await open(t);
  await until(() => !ui.id('logs-coverage').hidden);
  const bar = ui.d.querySelector('.logs-status-bar');
  const refresh = bar.querySelector('#logs-refresh'), toggle = bar.querySelector('#logs-toggle-refresh');
  const info = bar.querySelector('#logs-coverage'), summary = bar.querySelector('#logs-coverage-summary');
  assert.equal(ui.id('logs-refresh-status').textContent, '自动刷新中');
  assert.match(summary.textContent, /2 项来源.*1 项记录不完整/);
  summary.click();
  assert.equal(info.open, true);
  assert.equal(info.querySelectorAll('#logs-coverage-sources li').length, 2);
  ui.id('logs-coverage-since').click();
  assert.equal(info.open, true);
  ui.d.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(info.open, false);
  summary.click();
  toggle.click();
  assert.equal(info.open, false);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(ui.id('logs-refresh-status').textContent, '已暂停更新');
  const before = ui.listRequests().length;
  await ui.tick();
  assert.equal(ui.listRequests().length, before);
  ui.backend.rows.unshift(event(4));
  refresh.click();
  await until(() => ui.id('logs-count').textContent === '匹配 4 条 · 已显示 2 条');
  assert.equal(ui.listRequests().length, before + 1);
  assert.equal(toggle.textContent, '恢复更新');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  await ui.tick();
  assert.equal(ui.listRequests().length, before + 2);
  assert.ok(ui.listRequests().every(request => request.method === 'GET'));
});

test('coverage keeps every failure reason and its separators when describing task forwarding', async t => {
  const detail = '部分交办记录读取失败：文件 A 无法打开；部分交办记录读取失败：文件 B 已损坏;保留这条补充说明。';
  const ui = await open(t);
  ui.backend.coverage = { ...coverage, sources: [{ id: 'gateway', status: 'partial', label: '交办与反馈', detail }] };
  ui.id('logs-refresh').click();
  await until(() => ui.id('logs-coverage-sources').textContent.includes('文件 B'));
  const note = ui.id('logs-coverage-sources').querySelector('li span:last-child');
  assert.equal(note.textContent, ' · 部分任务转发记录读取失败：文件 A 无法打开；部分任务转发记录读取失败：文件 B 已损坏;保留这条补充说明。');
});

test('logs are an independent DSH page and preserve conversation DOM, input and original organization navigation', async t => {
  const ui = await open(t, { hash: '' });
  const messages = [...ui.id('thread').children]; ui.input('input', '尚未发送的内容');
  assert.ok([...ui.d.querySelectorAll('[data-operation-logs-link]')].every(link => !link.hidden));
  ui.id('settings-open').click();
  await until(() => !ui.id('settings-page').hidden, 'settings page');
  ui.d.querySelector('.right-rail [data-operation-logs-link]').click();
  await until(() => !ui.id('operation-logs-page').hidden && ui.id('logs-list').children.length === 2, 'logs page');
  assert.equal(ui.id('settings-page').hidden, true); assert.equal(ui.id('conversation-page').hidden, true);
  assert.match(ui.d.title, /^运行日志/); assert.equal(ui.d.activeElement, ui.id('operation-logs-title'));
  assert.equal(ui.id('operation-logs-page').parentElement, ui.d.querySelector('.app-pages'));
  assert.equal(ui.id('logs-count').textContent, '匹配 3 条 · 已显示 2 条');
  assert.deepEqual([...ui.id('logs-list').querySelectorAll('[data-log-id]')].map(button => button.dataset.logId), ['3', '2']);
  assert.match(ui.id('logs-coverage-since').textContent, /^记录开始时间：.*每个流程只显示已保存的记录/);
  assert.equal(ui.id('logs-list-heading-title').textContent, '最新记录');
  assert.equal(ui.id('logs-list-heading-sub').textContent, '按时间顺序');
  await ui.go(''); assert.deepEqual([...ui.id('thread').children], messages); assert.equal(ui.id('input').value, '尚未发送的内容');
  ui.w.superagentSettings = { mountSuperagentSettings(target, options) {
    target.dataset.instance = options.instanceId; target.dataset.section = options.location.group;
    return { unmount() {}, isDirty: () => false, isBusy: () => false, update() {} };
  } };
  await ui.go('#settings/organization/child/worker');
  await until(() => ui.id('superagent-engine-host')?.dataset.section === 'execution', 'child Worker execution settings');
  assert.equal(ui.id('superagent-engine-host').dataset.instance, 'child');
  await ui.go('#logs');
  ui.id('settings-open').click(); await until(() => ui.w.location.hash.endsWith('/child/worker') && !ui.id('composition-page').hidden, 'original organization');
  assert.equal(ui.id('composition-page').querySelector('[data-current-instance]').dataset.currentInstance, 'child');
  assert.equal(ui.requests.filter(request => request.method !== 'GET').length, 0);
});

test('a task link opens its own trace, updates on navigation and allows clearing the filter', async t => {
  const ui = await open(t, { hash: '#logs?trace=work%3Aroot%3AJW-one' });
  await until(() => ui.id('logs-list').querySelector('[data-log-id="3"]'));
  assert.ok(ui.requests.filter(r => r.path === '/api/logs').every(r => r.query.get('trace') === 'work:root:JW-one'));
  await ui.go('#logs?trace=work%3Aroot%3AJW-two');
  await until(() => ui.id('logs-list').querySelector('[data-log-id="2"]'));
  assert.equal(ui.id('logs-list').children.length, 1);
  ui.id('logs-clear-trace').click();
  await until(() => ui.id('logs-count').textContent.includes('匹配 3 条'));
  assert.equal(ui.w.location.hash, '#logs');
});

test('standalone hides logs entry and a direct log route reports unavailable without querying a missing endpoint', async t => {
  const ui = await open(t, { runtime: 'standalone' });
  assert.ok([...ui.d.querySelectorAll('[data-operation-logs-link]')].every(link => link.hidden));
  assert.equal(ui.id('operation-logs-page').hidden, false); assert.match(ui.id('logs-error-message').textContent, /暂不支持运行日志/);
  assert.equal(ui.id('logs-empty').hidden, true); assert.equal(ui.id('logs-retry').hidden, true);
  await ui.tick(); assert.equal(ui.listRequests().length, 0);
});

test('filters send exact encoded server queries and empty results remain distinct from loading or errors', async t => {
  const ui = await open(t);
  await until(() => ui.id('logs-list').children.length === 2);
  ui.input('logs-organization-filter', 'child'); ui.input('logs-role', 'worker'); ui.input('logs-level', 'warn');
  ui.input('logs-query', '任务 & <标签>'); ui.submit('logs-filters');
  await until(() => !ui.id('logs-empty').hidden);
  const query = ui.listRequests().at(-1).query;
  assert.equal(query.get('organization'), 'child'); assert.equal(query.get('role'), 'worker'); assert.equal(query.get('level'), 'warn');
  assert.equal(query.get('q'), '任务 & <标签>'); assert.equal(query.get('limit'), '50'); assert.equal(query.has('before'), false);
  assert.match(ui.id('logs-empty').textContent, /没有符合筛选条件/); assert.equal(ui.id('logs-error').hidden, true);
  assert.equal(ui.requests.filter(request => request.method !== 'GET').length, 0);
});

test('selected details render hostile content as text, retain exact JSON, follow the explicit trace and export one event', async t => {
  const malicious = '<img src=x onerror="window.unsafe=true"><script>unsafe()</script>';
  const ui = await open(t, { rows: [event(3, { title: malicious, summary: malicious }), event(2), event(1)] });
  const selected = ui.backend.details.get(3); selected.detail.sessionEvent.data.message.content[0].text = malicious;
  await until(() => ui.id('logs-list').children.length === 2);
  ui.id('logs-list').querySelector('[data-log-id="3"]').click();
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-detail-title').textContent, malicious); assert.match(ui.id('logs-detail-data').textContent, /unsafe/);
  assert.equal(ui.id('operation-logs-page').querySelector('img,script'), null);
  assert.match(ui.id('logs-readable').textContent, /输出/); assert.match(ui.id('logs-readable').textContent, /unsafe/);
  assert.equal(ui.id('logs-detail-raw').open, false, 'raw JSON is available without dominating the readable details');
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), selected);
  ui.id('logs-export').click(); assert.deepEqual(ui.downloads, ['operation-event-3.json']);
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), selected);
  ui.id('logs-show-trace').click(); await until(() => ui.listRequests().at(-1).query.get('trace') === selected.traceId);
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-trace-filter').hidden, false); assert.equal(ui.id('logs-detail-title').textContent, malicious);
  ui.id('logs-clear-trace').click(); await until(() => !ui.listRequests().at(-1).query.has('trace'));
  assert.equal(ui.id('logs-trace-filter').hidden, true);
});

test('only a visible first page polls; pagination, pause and navigation stop it while refresh keeps selected details', async t => {
  const ui = await open(t);
  await until(() => ui.id('logs-list').children.length === 2);
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => !ui.id('logs-export').disabled);
  const detail = ui.id('logs-detail-data').textContent;
  const firstButton = ui.id('logs-list').querySelector('[data-log-id="3"]');
  const before = ui.listRequests().length; await ui.tick(); assert.equal(ui.listRequests().length, before + 1);
  assert.equal(ui.id('logs-list').querySelector('[data-log-id="3"]'), firstButton, 'unchanged events keep the same clickable DOM');
  assert.equal(ui.id('logs-detail-data').textContent, detail);
  ui.id('logs-more').click(); await until(() => ui.id('logs-list').children.length === 3);
  assert.equal(ui.listRequests().at(-1).query.get('before'), '2'); assert.equal(ui.id('logs-more').hidden, true);
  const oldCount = ui.listRequests().length; await ui.tick(); assert.equal(ui.listRequests().length, oldCount);
  assert.match(ui.id('logs-refresh-status').textContent, /查看历史/);
  ui.id('logs-refresh').click(); await until(() => ui.id('logs-list').children.length === 2);
  ui.id('logs-toggle-refresh').click(); const paused = ui.listRequests().length; await ui.tick(); assert.equal(ui.listRequests().length, paused);
  assert.equal(ui.id('logs-toggle-refresh').textContent, '恢复更新');
  ui.id('logs-toggle-refresh').click(); await ui.setVisibility('hidden'); const hidden = ui.listRequests().length; await ui.tick(); assert.equal(ui.listRequests().length, hidden);
  await ui.setVisibility('visible'); await until(() => ui.listRequests().length === hidden + 1);
  await ui.go(''); const left = ui.listRequests().length; await ui.tick(); assert.equal(ui.listRequests().length, left);
  await ui.go('#logs'); await until(() => ui.listRequests().length === left + 1);
  assert.equal(ui.id('logs-detail-data').textContent, detail);
});

test('stale list and detail responses cannot replace newer queries or the selected event', async t => {
  const ui = await open(t); await until(() => ui.id('logs-list').children.length === 2);
  let releaseList, releaseDetail;
  ui.backend.hook = request => {
    if (request.path === '/api/logs' && request.query.get('q') === 'slow') return new Promise(resolve => { releaseList = resolve; });
    if (request.path === '/api/logs/3') return new Promise(resolve => { releaseDetail = resolve; });
  };
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => releaseDetail);
  ui.id('logs-list').querySelector('[data-log-id="2"]').click(); await until(() => !ui.id('logs-export').disabled);
  releaseDetail(Response.json(ui.backend.details.get(3))); await delay(20); assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, 2);
  ui.input('logs-query', 'slow'); ui.submit('logs-filters'); await until(() => releaseList);
  ui.input('logs-query', 'task-2'); ui.submit('logs-filters'); await until(() => ui.id('logs-list').children.length === 1);
  releaseList(Response.json({ items: [event(3)], nextCursor: null, total: 1, organizations: [], coverage })); await delay(20);
  assert.equal(ui.id('logs-list').querySelector('[data-log-id]').dataset.logId, '2');
});

function assertExportBlocked(ui) {
  assert.equal(ui.id('logs-export').disabled, true);
  const before = ui.blobs.length;
  ui.id('logs-export').dispatchEvent(new ui.w.Event('click'));
  assert.equal(ui.blobs.length, before);
}

function assertNoLogDetail(ui) {
  assert.equal(ui.id('logs-body').classList.contains('has-detail'), false);
  assert.equal(ui.id('logs-detail-data').textContent, '');
  assert.equal(ui.id('logs-readable').textContent, '');
  assert.equal(ui.id('logs-related-work').childElementCount, 0);
  assertExportBlocked(ui);
}

test('a pending search immediately blocks export and manual refresh applies it exactly once', async t => {
  const ui = await open(t);
  const list = ui.id('logs-list');
  await until(() => list.querySelector('[data-log-id="3"]'));
  list.querySelector('[data-log-id="3"]').click();
  await until(() => !ui.id('logs-export').disabled);
  const before = ui.listRequests().length;
  ui.input('logs-query', ' task-2 ');
  assertExportBlocked(ui);
  assert.equal(ui.listRequests().length, before);
  ui.id('logs-refresh').click();
  assert.equal(ui.listRequests().at(-1).query.get('q'), 'task-2');
  await until(() => list.children.length === 1);
  assert.equal(list.querySelector('[data-log-id]').dataset.logId, '2');
  assertNoLogDetail(ui);
  await delay(300);
  assert.equal(ui.listRequests().length, before + 1);
});

test('refresh rereads changed event metadata and exports only the matching detail', async t => {
  const row = event(3, { level: 'error' });
  const ui = await open(t, { rows: [row] });
  const reads = () => ui.requests.filter(request => request.path === '/api/logs/3').length;
  await until(() => ui.id('logs-list').children.length);
  ui.id('logs-list').querySelector('[data-log-id]').click();
  await until(() => !ui.id('logs-export').disabled);
  await ui.tick();
  assert.equal(reads(), 1, 'an unchanged list keeps the verified detail');
  for (const change of [{ level: 'warn' }, { title: '已恢复' }, { summary: '重试成功' }, { traceId: 'work:root:B' }]) {
    const before = reads(), pending = Promise.withResolvers();
    ui.backend.hook = ({ path }) => path === '/api/logs/3' ? pending.promise : undefined;
    Object.assign(row, change);
    const fresh = Object.assign(ui.backend.details.get(3), change);
    await ui.tick();
    assert.equal(reads(), before + 1, Object.keys(change)[0]);
    assertExportBlocked(ui);
    assert.equal(ui.id('logs-detail-data').textContent, '');
    pending.resolve(Response.json(fresh));
    await until(() => !ui.id('logs-export').disabled);
    assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), fresh);
    assert.match(ui.id('logs-detail-meta').textContent, /警告/);
    assert.equal(ui.id('logs-detail-title').textContent, row.title);
    assert.equal(ui.id('logs-detail-summary').textContent, row.summary);
    ui.id('logs-export').click();
    assert.deepEqual(JSON.parse(await ui.blobs.at(-1).text()), fresh);
  }
});

test('same-ID detail refresh follows relateTurn and ignores refs key order', async t => {
  const { logs, ui, ready } = await openRecordedUsage(t);
  ui.d.querySelector('[data-log-mode="all"]').click();
  await until(ready);
  const row = (await logs.list({ mode: 'all' })).items.find(item => item.event === 'assistant/message');
  const path = '/api/logs/' + row.id, reads = () => ui.requests.filter(r => r.path === path).length;
  ui.id('logs-list').querySelector(`[data-log-id="${row.id}"]`).click();
  await until(() => !ui.id('logs-export').disabled);
  const respond = ui.backend.hook;
  ui.backend.hook = async request => {
    if (request.path !== '/api/logs') return respond(request);
    const page = await logs.list(request.query);
    const item = page.items.find(entry => entry.id === row.id);
    item.refs = Object.fromEntries(Object.entries(item.refs).reverse());
    return Response.json(page);
  };
  await ui.tick();
  assert.equal(reads(), 1);
  const { sessionId, nativeTurn, historyId } = row.refs;
  logs.store.relateTurn(sessionId, nativeTurn, { relatedWorkRefs: ['new-work'] }, historyId);
  await ui.tick();
  assert.equal(reads(), 2);
  assert.match(ui.id('logs-related-work').textContent, /new-work/);
  ui.id('logs-export').click();
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), await logs.detail(row.id));
});

test('a changed or removed tool pairing invalidates even an in-flight read of the same event', async t => {
  const row = event(3);
  const ui = await open(t, { rows: [row] });
  // The list supplies the pairing. The original event JSON contains no pairedCall.
  const result = ui.backend.details.get(3);
  const call = id => Response.json({ ...event(id), detail: { sessionEvent: {
    type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ path: 'file-' + id }) },
  } } });
  const pending = Promise.withResolvers();
  let reads = 0;
  ui.backend.hook = ({ path }) => {
    if (path === '/api/logs/3') return Response.json({ ...result, revision: ++reads });
    if (path === '/api/logs/1') return call(1);
    if (path === '/api/logs/2') return pending.promise;
  };
  row.pairedCall = { id: 1 };
  await ui.tick();
  ui.id('logs-list').querySelector('[data-log-id]').click();
  await until(() => !ui.id('logs-export').disabled);
  assert.match(ui.id('logs-readable').textContent, /file-1/);
  await ui.tick();
  assert.equal(reads, 1);
  row.pairedCall = { id: 2 };
  await ui.tick();
  assert.equal(reads, 2);
  assertExportBlocked(ui);
  assert.doesNotMatch(ui.id('logs-readable').textContent, /file-1/);
  delete row.pairedCall;
  await ui.tick();
  assert.equal(reads, 3);
  await until(() => !ui.id('logs-export').disabled);
  pending.resolve(call(2));
  await delay(20);
  assert.doesNotMatch(ui.id('logs-readable').textContent, /执行参数|file-/);
  ui.id('logs-export').click();
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), { ...result, revision: 3 });
});

test('a late tool call updates the displayed result title and arguments without rewriting the archived JSON', async t => {
  const logs = new OperationLogs({}, { dataFile: ':memory:' });
  await logs.start();
  t.after(() => logs.close());
  const binding = { organizationId: 'root', organizationName: '集团中枢', role: 'worker',
    sessionId: 'sample', historyId: 'history-sample', refs: { ticketId: 'task' } };
  const emit = (seq, type, data) => logs.sessionEvent(binding,
    { seq, type, time: 1700000000000 + seq, data: { turn: 1, step: 1, ...data } }, false);
  emit(3, 'tool/result', { message: { role: 'tool', callId: 'tool-1', content: [{ type: 'text', text: 'ok' }] } });
  const ui = await open(t, { async hook({ path, query }) {
    if (path === '/api/logs') return Response.json(await logs.list(query));
    if (/^\/api\/logs\/\d+$/.test(path)) return Response.json(await logs.detail(Number(path.split('/').at(-1))));
  } });
  const list = ui.id('logs-list');
  await until(() => list.querySelector('[data-log-id]'));
  list.querySelector('[data-log-id]').click();
  await until(() => !ui.id('logs-export').disabled);
  const original = JSON.parse(ui.id('logs-detail-data').textContent);
  assert.equal(original.title, '工具返回');
  emit(1, 'tool/call', { name: 'read', callId: 'tool-1', arguments: '{"path":"example.md"}' });
  await ui.tick();
  await until(() => ui.id('logs-readable').textContent.includes('example.md'));
  assert.equal(ui.id('logs-detail-title').textContent, '工具返回 · read');
  ui.id('logs-export').click();
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), original);
});

test('log detail closes before a related task loads and a late read cannot follow a trace switch', async t => {
  const first = event(3, { relatedTraces: [event(2).traceId] }), second = event(2);
  const ui = await open(t, { rows: [first, second], hash: '#logs?trace=' + encodeURIComponent(first.traceId) });
  const list = ui.id('logs-list');
  await until(() => list.querySelector('[data-log-id="3"]'));
  list.querySelector('[data-log-id="3"]').click();
  await until(() => ui.id('logs-related-work').querySelector('button'));
  const pending = Promise.withResolvers(), detail = Promise.withResolvers();
  ui.backend.hook = ({ path, query }) => {
    if (path === '/api/logs' && query.get('trace') === second.traceId) return pending.promise;
    if (path === '/api/logs/2') return detail.promise;
  };
  ui.id('logs-related-work').querySelector('button').click();
  assert.equal(ui.listRequests().at(-1).query.get('trace'), second.traceId);
  assertNoLogDetail(ui);
  pending.resolve(Response.json({ items: [second], total: 1, nextCursor: null }));
  await until(() => list.querySelector('[data-log-id="2"]'));
  assertNoLogDetail(ui);
  list.querySelector('[data-log-id="2"]').click();
  await until(() => ui.requests.at(-1).path === '/api/logs/2');
  ui.id('logs-clear-trace').click();
  detail.resolve(Response.json(ui.backend.details.get(2)));
  await until(() => list.children.length === 2);
  assertNoLogDetail(ui);
});

test('log detail follows only visible results after filters, polling and paired tool folding', async t => {
  const ui = await open(t, { rows: [event(3), event(2, { organizationId: 'child', level: 'warn' })] });
  const list = ui.id('logs-list');
  const ready = () => list.getAttribute('aria-busy') === 'false';
  const select = async () => {
    await until(() => ready() && list.querySelector('[data-log-id="3"]'));
    list.querySelector('[data-log-id="3"]').click();
    await until(() => !ui.id('logs-export').disabled);
  };
  for (const [field, value] of [['logs-organization-filter', 'child'], ['logs-role', 'router'],
    ['logs-level', 'warn'], ['logs-query', 'task-2']]) {
    await select();
    ui.input(field, value);
    if (field === 'logs-query') ui.submit('logs-filters');
    await until(() => ready() && list.children.length === 1);
    assert.equal(list.querySelector('[data-log-id]').dataset.logId, '2');
    assertNoLogDetail(ui);
    ui.id('logs-reset-filters').click();
  }
  await select();
  ui.input('logs-role', 'worker');
  await until(() => ready() && !ui.id('logs-export').disabled);
  assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, 3);
  ui.backend.rows = [];
  await ui.tick();
  assertNoLogDetail(ui);
  const call = event(3, { event: 'tool/call' }), rows = [call];
  ui.backend.hook = ({ path }) => path === '/api/logs' ?
    Response.json({ items: rows, total: rows.length, nextCursor: null, supportsModes: true }) : undefined;
  await ui.tick();
  await select();
  rows.push(event(4, { event: 'tool/result', pairedCall: { id: 3 } }));
  await ui.tick();
  assert.equal(list.querySelector('[data-log-id="3"]'), null);
  assertNoLogDetail(ui);
});

test('log detail ignores reads across page leave and applies pending search without a manual trace on return', async t => {
  const ui = await open(t);
  const select = () => ui.id('logs-list').querySelector('[data-log-id="3"]').click();
  await until(() => ui.id('logs-list').children.length === 2);
  select();
  await until(() => !ui.id('logs-export').disabled);
  ui.id('logs-show-trace').click();
  await until(() => ui.id('logs-list').getAttribute('aria-busy') === 'false' && !ui.id('logs-export').disabled);
  assert.equal(ui.w.location.hash, '#logs');
  assert.equal(ui.listRequests().at(-1).query.get('trace'), event(3).traceId);
  ui.id('logs-toggle-refresh').click();
  const pending = Promise.withResolvers();
  ui.backend.hook = ({ path }) => path === '/api/logs/3' ? pending.promise : undefined;
  select();
  await until(() => ui.requests.at(-1).path === '/api/logs/3');
  const count = ui.listRequests().length;
  ui.input('logs-query', 'task-2');
  await ui.go('');
  assertNoLogDetail(ui);
  assert.equal(ui.listRequests().length, count);
  await ui.go('#logs');
  pending.resolve(Response.json(ui.backend.details.get(3)));
  await delay(20);
  assertNoLogDetail(ui);
  assert.equal(ui.id('logs-query').value, 'task-2');
  assert.equal(ui.id('logs-trace-filter').hidden, true);
  assert.equal(ui.listRequests().length, count + 1);
  assert.deepEqual(Object.fromEntries(ui.listRequests().at(-1).query), { limit: '50', mode: 'key', q: 'task-2' });
  assert.equal(ui.id('logs-list').querySelector('[data-log-id]').dataset.logId, '2');
});

test('log detail applies a pending search on bare re-entry without waiting for another keystroke', async t => {
  const ui = await open(t);
  await until(() => ui.id('logs-list').children.length === 2);
  ui.id('logs-toggle-refresh').click();
  ui.input('logs-query', 'task-2');
  await ui.go('');
  const count = ui.listRequests().length;
  await ui.go('#logs');
  await until(() => ui.id('logs-list').children.length === 1);
  assert.equal(ui.listRequests().length, count + 1);
  assert.equal(ui.listRequests().at(-1).query.get('q'), ui.id('logs-query').value);
  assert.equal(ui.id('logs-list').querySelector('[data-log-id]').dataset.logId, '2');
});

test('log detail never reopens an old selection over a newer choice on return', async t => {
  const ui = await open(t);
  const row = id => ui.id('logs-list').querySelector('[data-log-id="' + id + '"]');
  const pending = Promise.withResolvers();
  await until(() => row(3));
  ui.backend.hook = ({ path }) => path === '/api/logs/3' ? pending.promise : undefined;
  row(3).click();
  await until(() => ui.requests.at(-1).path === '/api/logs/3');
  await ui.go('');
  ui.backend.hook = undefined;
  await ui.go('#logs');
  row(3).click();
  await until(() => !ui.id('logs-export').disabled);
  pending.resolve(Response.json({ ...ui.backend.details.get(3), title: '离开之前的记录' }));
  await delay(20);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), ui.backend.details.get(3));
  await ui.go('');
  assertNoLogDetail(ui);
  const reload = Promise.withResolvers();
  ui.backend.hook = ({ path }) => path === '/api/logs' ? reload.promise : undefined;
  await ui.go('#logs');
  assertNoLogDetail(ui);
  row(2).click();
  await until(() => !ui.id('logs-export').disabled);
  ui.id('logs-close-detail').click();
  reload.resolve(Response.json({ items: ui.backend.rows, total: 3, nextCursor: null }));
  await until(() => ui.id('logs-list').getAttribute('aria-busy') === 'false');
  assertNoLogDetail(ui);
});

test('log detail ignores hidden responses and refuses mismatched or inactive exports even on a dispatched click', async t => {
  const ui = await open(t, { hash: '#logs?trace=' + encodeURIComponent(event(3).traceId) });
  const pending = Promise.withResolvers();
  ui.backend.hook = ({ path }) => path === '/api/logs/3' ? pending.promise : undefined;
  const row = () => ui.id('logs-list').querySelector('[data-log-id="3"]');
  await until(row);
  row().click();
  await ui.setVisibility('hidden');
  pending.resolve(Response.json(ui.backend.details.get(3)));
  await delay(20);
  assertNoLogDetail(ui);
  await ui.setVisibility('visible');
  ui.backend.hook = undefined;
  const detail = ui.backend.details.get(3);
  detail.traceId = event(2).traceId;
  row().click();
  await until(() => !ui.id('logs-detail-retry').hidden || !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-detail-data').textContent, '');
  assert.equal(ui.id('logs-export').disabled, true);
  detail.traceId = event(3).traceId;
  // Keep the returned object accessible so a change after rendering exercises the click guard itself.
  ui.backend.hook = ({ path }) => path === '/api/logs/3' ? { ok: true, json: async () => detail } : undefined;
  ui.id('logs-detail-retry').click();
  await until(() => !ui.id('logs-export').disabled);
  const exportEvent = () => ui.id('logs-export').dispatchEvent(new ui.w.Event('click'));
  detail.id = 2;
  exportEvent();
  detail.id = 3;
  detail.traceId = event(2).traceId;
  exportEvent();
  detail.traceId = event(3).traceId;
  await ui.go('');
  exportEvent();
  assert.deepEqual(ui.downloads, []);
  assert.equal(ui.blobs.length, 0);
});

test('list and detail failures show retryable errors without inventing empty successful results', async t => {
  let failing = true;
  const ui = await open(t, { hook: request => request.path === '/api/logs' && failing ? Response.json({ error: '暂时无法读取日志' }, { status: 503 }) : undefined });
  await until(() => !ui.id('logs-error').hidden); assert.equal(ui.id('logs-empty').hidden, true); assert.equal(ui.id('logs-list').children.length, 0);
  failing = false; ui.id('logs-retry').click(); await until(() => ui.id('logs-list').children.length === 2);
  assert.equal(ui.id('logs-error').hidden, true);
  ui.backend.hook = request => request.path === '/api/logs/3' ? Response.json({ error: '记录已不可用' }, { status: 404 }) : undefined;
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => !ui.id('logs-detail-retry').hidden);
  assert.match(ui.id('logs-detail-status').textContent, /记录已不可用/); assert.equal(ui.id('logs-export').disabled, true);
  ui.backend.hook = undefined; ui.id('logs-detail-retry').click(); await until(() => !ui.id('logs-export').disabled);
});

test('logs navigation uses the existing draft and in-flight save guards', async t => {
  const ui = await open(t, { hash: '#settings/organization/root/jarvis/model' });
  ui.input('setting-model', 'unsaved-value'); await ui.go('#logs');
  assert.equal(ui.w.location.hash, '#settings/organization/root/jarvis/model'); assert.equal(ui.id('operation-logs-page').hidden, true);
  assert.equal(ui.id('settings-unsaved').hidden, false); assert.equal(ui.listRequests().length, 0);
  ui.id('settings-stay').click(); assert.equal(ui.id('setting-model').value, 'unsaved-value');
  await ui.go('#logs'); ui.id('settings-discard').click(); await until(() => !ui.id('operation-logs-page').hidden);
  assert.equal(ui.id('setting-model').value, 'fixture');
  ui.id('settings-open').click(); await until(() => !ui.id('settings-form').hidden);
  ui.input('setting-model', 'saved-value'); let finish;
  ui.backend.hook = request => request.method === 'PUT' ? new Promise(resolve => { finish = () => resolve(Response.json({ revision: 2, hasKey: false, value: request.body.value })); }) : undefined;
  ui.submit('settings-form'); await until(() => finish); await ui.go('#logs');
  assert.equal(ui.w.location.hash, '#settings/organization/root/jarvis/model'); assert.equal(ui.id('operation-logs-page').hidden, true);
  finish(); await until(() => !ui.id('settings-form').inert); await ui.go('#logs'); await until(() => !ui.id('operation-logs-page').hidden);
});

test('an ongoing chat stream completes while logs are visible and returns without a new chat or stop', async t => {
  let stream, turnId;
  const turn = { id: 'stream-turn', user: '继续这项工作', assistant: '', status: 'streaming' };
  const ui = await open(t, { hash: '', hook: request => {
    if (request.path !== '/api/chat') return undefined;
    turnId = request.body.id;
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
  } });
  ui.input('input', turn.user); ui.submit('composer'); await until(() => stream);
  const send = value => stream.enqueue(new TextEncoder().encode(JSON.stringify(value) + '\n'));
  send({ type: 'start', turn: { ...turn, id: turnId } }); send({ type: 'delta', text: '正在处理' });
  await until(() => ui.id('thread').textContent.includes('正在处理'));
  await ui.go('#logs'); assert.equal(ui.id('conversation-page').hidden, true);
  send({ type: 'delta', text: '，已经完成。' }); send({ type: 'done', turn: { ...turn, id: turnId, assistant: '正在处理，已经完成。', status: 'complete' } }); stream.close();
  await until(() => ui.id('stop-generation').hidden);
  await ui.go(''); assert.match(ui.id('thread').textContent, /已经完成/);
  assert.equal(ui.requests.filter(request => request.path === '/api/chat').length, 1); assert.equal(ui.requests.filter(request => request.path === '/api/stop').length, 0);
});

test('native tool calls, results, errors and model headers have readable sections using their recorded fields', async t => {
  const ui = await open(t, { rows: [event(3, { event: 'tool/call' }), event(2, { event: 'tool/result', historical: false }), event(1, { event: 'request/header' })] });
  ui.backend.details.get(3).detail.sessionEvent = { seq: 3, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-one', name: 'read', arguments: '{"path":"D:/work/evidence.md"}' } };
  const result = ui.backend.details.get(2).detail.sessionEvent.data;
  result.message.content = [{ type: 'text', text: '无法读取指定文件' }]; result.message.isError = true;
  result.error = { name: 'PermissionError', code: 'DENIED', reason: '当前任务未获准读取此目录' };
  ui.backend.details.get(1).detail.sessionEvent = { seq: 1, type: 'request/header', data: { header: { config: { provider: 'provider', model: 'fixture', reasoningEffort: 'max' }, tools: [{ name: 'read' }] }, reason: 'initial' } };
  await until(() => ui.id('logs-list').children.length === 2);
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => !ui.id('logs-export').disabled);
  assert.match(ui.id('logs-readable').textContent, /工具名称read调用标识call-one/); assert.match(ui.id('logs-readable').textContent, /输入pathD:\/work\/evidence.md/);
  ui.id('logs-list').querySelector('[data-log-id="2"]').click(); await until(() => ui.id('logs-readable').textContent.includes('PermissionError'));
  assert.match(ui.id('logs-readable').textContent, /输出无法读取指定文件/); assert.match(ui.id('logs-readable').textContent, /错误.*DENIED/);
  assert.match(ui.id('logs-readable').textContent, /调用标识call-2/);
  assert.match(ui.id('logs-readable').textContent, /结果执行失败/);
  assert.equal(Object.hasOwn(JSON.parse(ui.id('logs-detail-data').textContent).detail.sessionEvent.data.message, 'toolCallId'), false);
  result.message.toolCallId = 'legacy-call-2'; delete result.message.callId;
  ui.id('logs-list').querySelector('[data-log-id="2"]').click(); await until(() => !ui.id('logs-export').disabled);
  assert.match(ui.id('logs-readable').textContent, /调用标识legacy-call-2/, 'persisted toolCallId history remains readable');
  result.message.callId = 'current-call-2';
  ui.id('logs-list').querySelector('[data-log-id="2"]').click(); await until(() => !ui.id('logs-export').disabled);
  assert.match(ui.id('logs-readable').textContent, /调用标识current-call-2/, 'current callId takes precedence when both protocols are present');
  assert.doesNotMatch(ui.id('logs-readable').textContent, /legacy-call-2/);
  delete result.message.callId; delete result.message.toolCallId; result.error.reason = '';
  result.meta = { blank: '', missing: null, emptyList: [], emptyObject: {}, enabled: false, count: 0 };
  ui.id('logs-list').querySelector('[data-log-id="2"]').click(); await until(() => !ui.id('logs-export').disabled);
  const readableLabels = [...ui.id('logs-readable').querySelectorAll('dt')].map(label => label.textContent);
  for (const label of ['调用标识', 'reason', 'blank', 'missing', 'emptyList', 'emptyObject']) assert.equal(readableLabels.includes(label), false, `empty ${label} is omitted`);
  assert.match(ui.id('logs-readable').textContent, /enabledfalsecount0/, 'false and zero remain meaningful values');
  ui.id('logs-more').click(); await until(() => ui.id('logs-list').children.length === 3);
  ui.id('logs-list').querySelector('[data-log-id="1"]').click(); await until(() => ui.id('logs-readable').textContent.includes('reasoningEffort'));
  assert.match(ui.id('logs-readable').textContent, /模型providerprovidermodelfixture/); assert.match(ui.id('logs-readable').textContent, /可用工具nameread/);
});

test('message inputs and outputs remain readable, while snapshots and omitted data are identified honestly', async t => {
  const ui = await open(t);
  ui.backend.details.get(3).detail.sessionEvent = { type: 'user/message', data: { content: [{ type: 'text', text: '请核对任务验收证据' }], source: { kind: 'user' }, turn: 1, step: 1 } };
  ui.backend.details.get(2).detail = { provenance: 'snapshot', observedAt: '2026-11-16T08:00:00Z', sourceAt: null, record: { status: 'waiting', summary: '等待确认验收' } };
  ui.backend.rows[1].historical = false; ui.backend.details.get(2).historical = false;
  await until(() => ui.id('logs-list').children.length === 2);
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => ui.id('logs-readable').textContent.includes('请核对'));
  assert.match(ui.id('logs-readable').textContent, /^输入请核对/);
  ui.id('logs-list').querySelector('[data-log-id="2"]').click(); await until(() => ui.id('logs-readable').textContent.includes('等待确认验收'));
  assert.match(ui.id('logs-record-note').textContent, /当时状态/);
  assert.match(ui.id('logs-readable').textContent, /状态详情.*等待确认验收/);
  ui.backend.details.get(3).detail = { omitted: true, reason: '记录超过明细大小上限', originalBytes: 5000000, sha256: 'known-hash' };
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => ui.id('logs-readable').textContent.includes('known-hash'));
  assert.match(ui.id('logs-detail-status').textContent, /详情未完整保存/); assert.match(ui.id('logs-readable').textContent, /详情未完整保存.*5000000/);
  assert.equal(ui.id('logs-detail-status').hidden, false);
});

test('archived system titles and statuses read naturally while original data and exports stay exact', async t => {
  const cases = [
    ['core/outbox/snapshot', '结果投递状态快照', 'sent', '结果已发送', '已发送给上级'],
    ['instance/process-delegation/in/snapshot', '接收上级交办状态快照', 'trigger', '已收到上级安排', '触发执行'],
    ['core/trigger/snapshot', '收到请求状态快照', 'disposition', '已收到新请求', '处理方式'],
    ['core/outbox/snapshot', '结果投递状态快照', 'failed', '结果发送失败', '处理失败'],
    ['core/outbox/snapshot', '结果投递状态快照', 'pending', '结果等待发送', '等待处理'],
  ];
  const rows = cases.map(([kind, title, summary], index) => event(index + 1, { role: 'gateway', event: kind, title, summary, traceId: 'work:root:JW-one' }));
  const traceId = rows[0].traceId;
  const traces = [{ traceId, workRef: 'JW-one', title: '任务记录', latestId: rows[0].id, latestTitle: rows[0].title, latestSummary: 'sent' }];
  const pipeline = [{ id: 'root', name: '集团', keyCount: 3, lastTitle: rows[2].title }];
  const ui = await open(t, { rows, hash: '#logs?trace=' + encodeURIComponent(traceId), hook: request => request.path === '/api/logs' ?
    Response.json({ items: rows, supportsModes: true, nextCursor: null, total: rows.length, coverage, traces, pipeline }) : undefined });
  await until(() => ui.id('logs-list').children.length === rows.length);
  const traceTitle = () => ui.d.querySelector('[data-pick-trace="work:root:JW-one"] .logs-tc-sub:last-child').textContent;
  const railTitle = () => ui.d.querySelector('[data-pipeline-org="root"]').title;
  assert.equal(traceTitle(), '结果已发送');
  assert.equal(railTitle(), '集团 · 已收到新请求');
  assert.equal(ui.id('logs-role').querySelector('[value="gateway"]').textContent, '任务转发');
  assert.equal(ui.id('logs-detail-raw').querySelector('summary').textContent, '原始数据 (JSON)');
  for (const [index, row] of rows.entries()) {
    const [, , status, title, summary] = cases[index];
    const original = ui.backend.details.get(row.id);
    original.detail = { provenance: 'snapshot', record: { status, id: 'sent' } };
    const button = ui.id('logs-list').querySelector('[data-log-id="' + row.id + '"]');
    assert.equal(button.querySelector('.logs-event-title').textContent, title);
    assert.equal(button.querySelector('.logs-event-summary').textContent, summary);
    button.click();
    await until(() => !ui.id('logs-export').disabled);
    assert.equal(ui.id('logs-detail-title').textContent, title);
    assert.equal(ui.id('logs-detail-summary').textContent, summary);
    assert.equal(ui.id('logs-readable').textContent, '状态详情状态' + summary + 'idsent');
    assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), original);
    ui.id('logs-export').click();
    assert.deepEqual(JSON.parse(await ui.blobs.at(-1).text()), original);
  }
  ui.d.querySelector('[data-log-mode="all"]').click();
  await until(() => ui.id('logs-list').children.length === rows.length);
  assert.deepEqual([...ui.d.querySelectorAll('.logs-event-title')].map(title => title.textContent), rows.map(row => row.title));
  assert.equal(traceTitle(), rows[0].title);
  assert.equal(railTitle(), '集团 · ' + rows[2].title);
  assert.equal(ui.id('logs-detail-title').textContent, rows.at(-1).title);
  assert.equal(ui.id('logs-detail-summary').textContent, 'pending');
  ui.d.querySelector('[data-log-mode="milestones"]').click();
  await until(() => ui.id('logs-list').children.length === rows.length);
  assert.equal(ui.id('logs-detail-summary').textContent, '等待处理');
  assert.equal(ui.id('logs-detail-title').textContent, '结果等待发送');
  assert.equal(ui.id('logs-list-heading-sub').textContent, '部门交接与结果');
  assert.equal(traceTitle(), '结果已发送');
  assert.equal(railTitle(), '集团 · 已收到新请求');
});

test('custom titles ending in 快照 and unrelated sent values survive in the list, detail and trace', async t => {
  const rows = [
    event(3, { event: 'gateway/events/snapshot', title: '请保存快照', summary: 'sent' }),
    event(2, { event: 'notification/send', title: '通知已发送', summary: 'sent' }),
    event(1, { event: 'core/outbox/snapshot', title: '结果投递状态快照', summary: 'sent' }),
  ];
  const traceId = rows[0].traceId;
  const traces = [{ traceId, workRef: 'JW-one', title: '工作进展', latestId: 3, latestTitle: rows[0].title, latestSummary: 'sent' }];
  const ui = await open(t, { hash: '#logs?trace=' + encodeURIComponent(traceId), rows, hook: request => request.path === '/api/logs' ?
    Response.json({ items: rows, total: rows.length, nextCursor: null, supportsModes: true, traces,
      pipeline: [{ id: 'root', name: '集团', keyCount: 3, lastTitle: rows[0].title }] }) : undefined });
  await until(() => ui.id('logs-list').children.length === rows.length);
  const button = id => ui.id('logs-list').querySelector('[data-log-id="' + id + '"]');
  assert.equal(button(3).querySelector('.logs-event-title').textContent, '请保存快照');
  assert.match(ui.id('logs-trace-list').textContent, /请保存快照/);
  assert.match(ui.d.querySelector('[data-pipeline-org="root"]').title, /请保存快照/);
  assert.equal(button(2).querySelector('.logs-event-summary').textContent, 'sent');
  assert.equal(button(3).querySelector('.logs-event-summary').textContent, 'sent');
  assert.equal(button(1).querySelector('.logs-event-summary').textContent, '已发送给上级');
  ui.backend.details.get(3).detail = { provenance: 'snapshot', record: { status: 'sent' } };
  button(3).click();
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-detail-title').textContent, '请保存快照');
  assert.equal(ui.id('logs-detail-summary').textContent, 'sent');
  assert.equal(ui.id('logs-readable').textContent, '状态详情状态sent');
});

test('non-snapshot titles containing 状态快照 stay verbatim in every log mode', async t => {
  const rows = [
    event(3, { kind: 'event', event: 'user/message', title: '请保存状态快照' }),
    // An explicit record kind takes precedence over a legacy event code.
    event(1, { kind: 'event', event: 'core/outbox/snapshot', title: '请保存订单状态快照', summary: 'sent' }),
  ];
  const traceId = rows[0].traceId;
  const traces = [{ traceId, workRef: 'JW-one', latestId: rows[1].id, latestTitle: rows[1].title }];
  const pipeline = [{ id: 'root', name: '集团', lastTitle: rows[1].title, keyCount: 2 }];
  const ui = await open(t, { hash: '#logs?trace=' + encodeURIComponent(traceId), rows, hook: request => request.path === '/api/logs' ?
    Response.json({ items: rows, supportsModes: true, nextCursor: null, total: rows.length, traces, pipeline }) : undefined });
  for (const mode of ['key', 'milestones', 'all']) {
    if (mode !== 'key') ui.d.querySelector('[data-log-mode="' + mode + '"]').click();
    await until(() => ui.listRequests().at(-1)?.query.get('mode') === mode && ui.id('logs-list').children.length === rows.length);
    assert.deepEqual([...ui.d.querySelectorAll('.logs-event-title')].map(el => el.textContent), rows.map(row => row.title), mode);
    assert.equal(ui.d.querySelector('[data-log-id="1"] .logs-event-summary').textContent, 'sent', mode);
    assert.equal(ui.d.querySelector('[data-pick-trace="work:root:JW-one"] .logs-tc-sub:last-child').textContent, rows[1].title, mode);
    assert.equal(ui.d.querySelector('[data-pipeline-org="root"]').title, '集团 · ' + rows[1].title, mode);
    for (const row of rows) {
      ui.d.querySelector('[data-log-id="' + row.id + '"]').click();
      await until(() => !ui.id('logs-export').disabled);
      assert.equal(ui.id('logs-detail-title').textContent, row.title, mode);
      assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).title, row.title, mode);
    }
  }
});

test('the key heading reports a merge only when both recorded tool rows are present', async t => {
  const call = event(1, { event: 'tool/call', title: '调用工具 · read' });
  const result = event(2, { event: 'tool/result', title: '工具返回 · read', pairedCall: { id: 1, toolName: 'read' } });
  const rows = [result];
  const ui = await open(t, { rows, hook: request => request.path === '/api/logs' ?
    Response.json({ items: rows, total: rows.length, nextCursor: null, supportsModes: true }) : undefined });
  await until(() => ui.id('logs-list').children.length === 1);
  const heading = ui.id('logs-list-heading-sub');
  assert.equal(heading.textContent, '关键步骤');
  rows.push(call);
  await ui.tick();
  assert.equal(heading.textContent, '关键步骤 · 已合并同类工具记录');
  assert.equal(ui.id('logs-list').children.length, 1);
  ui.d.querySelector('[data-log-mode="all"]').click();
  await until(() => ui.id('logs-list').children.length === 2);
  assert.equal(ui.d.querySelector('[data-log-id="2"] .logs-event-title').textContent, result.title);
  assert.equal(ui.d.querySelector('[data-log-id="2"] .logs-event-summary').textContent, result.summary);
});

test('explicit related work references open separate task flows without joining all tasks in one turn', async t => {
  const ui = await open(t, { rows: [event(3, { role: 'jarvis', traceId: 'turn:session:1', refs: { relatedWorkRefs: ['JW-first', 'JW-second'] } }), event(2)] });
  await until(() => ui.id('logs-list').children.length === 2);
  ui.input('logs-role', 'jarvis'); await until(() => ui.id('logs-list').children.length === 1);
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => ui.id('logs-related-work').querySelectorAll('button').length === 2);
  const button = [...ui.id('logs-related-work').querySelectorAll('button')].find(element => element.textContent.includes('JW-second'));
  button.click(); await until(() => ui.listRequests().at(-1).query.get('trace') === 'work:root:JW-second');
  assert.equal(ui.listRequests().at(-1).query.has('role'), false, 'task flow starts with all roles so it can include Router and Worker');
  assert.equal(ui.id('logs-role').value, '');
  assertNoLogDetail(ui);
});

test('trace sidebar and header distinguish one matter, the completed original, its continuation and the owning Router failure', async t => {
  const matter = { id: 'matter-1', title: '同一事项 <img src=x>' };
  const original = { workRef: 'JW-first', traceId: 'work:root:JW-first', matter, title: '原工单',
    status: 'done', statusLabel: '已完成', endedAt: '2026-12-18T13:12:00Z', latestAt: '2026-12-21T13:12:00Z',
    successorWorkRefs: ['JW-next'], latestTitle: '目标工单已结束，已忽略请求', keyCount: 1, rawCount: 1 };
  const next = { workRef: 'JW-next', traceId: 'work:root:JW-next', matter, title: '打回修复',
    status: 'error', statusLabel: '模型请求失败 · 待复核', predecessorWorkRef: 'JW-first', errorCount: 1, keyCount: 1, rawCount: 1 };
  const row = event(2,{traceId:'turn:session:6',organizationId:'manager',organizationName:'研发管理部',level:'error',
    title:'模型配额已用尽',event:'assistant/attempt',relatedTraces:[next.traceId]});
  const ui = await open(t,{rows:[row],hook:request=>{
    if (request.path !== '/api/logs') return;
    const items=request.query.get('trace')===original.traceId ? [] : [row];
    return Response.json({traces:[next,original],mode:'key',supportsModes:true,total:items.length,items,nextCursor:null});
  }});
  const card = ref => ui.id('logs-trace-list').querySelector('[data-pick-trace="work:root:'+ref+'"]');
  await until(() => card('JW-first'));
  assert.match(card('JW-first').textContent,/已完成.*同一事项.*续办工单.*JW-next.*已忽略/);
  assert.match(card('JW-next').textContent,/待复核.*同一事项.*前序工单.*JW-first/);
  ui.d.querySelector('[data-trace-tab="running"]').click();
  assert.equal(card('JW-first'),null);assert.equal(card('JW-next'),null);
  ui.d.querySelector('[data-trace-tab="all"]').click();
  card('JW-first').click();
  await until(() => ui.d.querySelector('.logs-trace-link')?.textContent.includes('JW-next'));
  ui.d.querySelector('.logs-trace-link').click();
  await until(() => ui.listRequests().at(-1)?.query.get('trace')===next.traceId && ui.id('logs-list').textContent.includes('模型配额已用尽'));
  assert.match(ui.d.querySelector('.logs-trace-context').textContent,/待复核.*同一事项.*前序工单.*JW-first/);
  assert.equal(ui.id('operation-logs-page').querySelector('img'),null);
  ui.id('logs-list').querySelector('[data-log-id="2"]').click();
  await until(() => ui.id('logs-related-work').querySelector('button'));
  ui.id('logs-export').click();
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), ui.backend.details.get(2));
  ui.id('logs-related-work').querySelector('button').click();
  assert.equal(ui.listRequests().at(-1).query.get('trace'),next.traceId);
});

test('narrow-screen selection brings readable details into view without opening raw JSON', async t => {
  const ui = await open(t); ui.w.matchMedia = query => ({ matches: query.includes('max-width') });
  await until(() => ui.id('logs-list').children.length === 2);
  ui.id('logs-list').querySelector('[data-log-id="3"]').click(); await until(() => !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-detail').dataset.scrolledIntoView, 'true'); assert.equal(ui.d.activeElement, ui.id('logs-detail-title'));
  assert.equal(ui.id('logs-detail-raw').open, false);
  const css = readFileSync(new URL('operation-logs.css', publicRoot), 'utf8');
  assert.match(css, /@media \(max-width:720px\)/); assert.match(css, /grid-template-columns:minmax\(0,1fr\) minmax\(0,1fr\)/);
});

test('desktop scrolls the log pane while mobile lets the page grow through the last row and load-more button', t => {
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const d = window.document;
  const addCSS = text => {
    const style = d.createElement('style');
    style.textContent = text;
    d.head.append(style);
    return style.sheet;
  };
  const sheet = addCSS(readFileSync(new URL('operation-logs.css', publicRoot), 'utf8'));
  const page = d.getElementById('operation-logs-page');
  page.hidden = false;
  const css = element => window.getComputedStyle(element);
  const panel = page.querySelector('.logs-list-panel');
  assert.equal(css(page).height, '100%');
  assert.equal(css(page).overflow, 'hidden');
  assert.equal(css(panel).overflow, 'auto');
  // jsdom does not evaluate viewport widths. Apply the matching rules in source order.
  const mobileRules = [...sheet.cssRules].filter(rule => {
    const match = rule.conditionText?.match(/^\(max-width:\s*(\d+)px\)$/);
    return match && Number(match[1]) >= 320;
  });
  addCSS(mobileRules.flatMap(rule => [...rule.cssRules].map(child => child.cssText)).join('\n'));
  assert.equal(css(page).minHeight, '100dvh');
  for (const id of ['logs-list', 'logs-more']) {
    for (let element = d.getElementById(id).parentElement; element !== page.parentElement; element = element.parentElement) {
      const style = css(element);
      assert.equal(style.height, 'auto', element.className);
      assert.equal(style.maxHeight, 'none', element.className);
      assert.equal(style.overflow, 'visible', element.className);
      if (element !== page) assert.equal(style.flexShrink, '0', element.className);
    }
  }
});

test('quick filter chips filter logs by level and role, support reset, and search input debounces cleanly', async t => {
  const ui = await open(t, { rows: [
    event(4, { role: 'worker', level: 'error', title: 'Worker 失败事件' }),
    event(3, { role: 'jarvis', level: 'info', title: '贾维斯思考记录' }),
    event(2, { role: 'worker', level: 'warn', title: 'Worker 警告' }),
    event(1),
  ] });
  await until(() => ui.id('logs-list').children.length === 2);
  const chip = spec => ui.d.querySelector(`[data-quick-filter="${spec}"]`);
  const reset = ui.id('logs-reset-filters');
  assert.equal(chip('all').getAttribute('aria-pressed'), 'true');
  assert.equal(reset.hidden, true);
  assert.equal(ui.id('logs-list').querySelector('[data-log-id="4"]').dataset.level, 'error');
  chip('level:error').click();
  await until(() => ui.listRequests().at(-1)?.query.get('level') === 'error' && ui.id('logs-list').children.length === 1);
  assert.equal(ui.id('logs-level').value, 'error');
  assert.equal(chip('level:error').getAttribute('aria-pressed'), 'true');
  assert.equal(chip('all').getAttribute('aria-pressed'), 'false');
  assert.equal(reset.hidden, false);
  chip('role:worker').click();
  await until(() => ui.listRequests().at(-1)?.query.get('role') === 'worker');
  assert.equal(chip('role:worker').getAttribute('aria-pressed'), 'true');
  reset.click();
  await until(() => !ui.listRequests().at(-1)?.query.has('level') && !ui.listRequests().at(-1)?.query.has('role') && ui.id('logs-list').children.length === 2);
  assert.equal(chip('all').getAttribute('aria-pressed'), 'true');
  assert.equal(reset.hidden, true);
  const beforeSearch = ui.listRequests().length;
  ui.input('logs-query', '思考');
  assert.equal(ui.listRequests().length, beforeSearch, 'search input waits for debounce instead of firing synchronously');
  await until(() => ui.listRequests().length === beforeSearch + 1 && ui.listRequests().at(-1).query.get('q') === '思考');
  assert.equal(ui.id('logs-list').children.length, 1);
  assert.equal(ui.id('logs-list').children[0].querySelector('[data-log-id]').dataset.logId, '3');
});

test('the real log projection keeps a ready guard inspectable and out of both error filters until a genuine error arrives', async t => {
  const logs = new OperationLogs({}, { dataFile: ':memory:' });
  await logs.start();
  t.after(() => logs.close());
  const trace = 'work:root:JW-ready', other = 'work:root:JW-failed';
  const worker = { organizationId: 'ops', organizationName: '发布运维部', role: 'worker',
    sessionId: 'worker-ready', historyId: 'history-ready', refs: { ticketId: 'ready' } };
  logs.links.remember('ops', worker.refs, trace);
  logs.links.remember('ops', { ticketId: 'failed' }, other);
  const at = new Date(1700000000001).toISOString();
  const saveTicket = outcome => logs.sources.coreRow('ticket', { id: 'ready', value: JSON.stringify({
    id: 'ready', updatedAt: at, ended: { outcome, by: 'executor', at },
    assignments: [{ id: 'assignment', state: 'ended', report: { state: 'ready', summary: 'released', at } }],
  }) }, { organizationId: 'ops', organizationName: '发布运维部' }, 'core:ops');
  const emit = (binding, seq, type, data, sources) => logs.sessionEvent(binding,
    { seq, type, time: 1700000000000 + seq, data, ...(sources ? {sourceEventSeqs:sources} : {}) }, false);
  const callId = 'report', message = 'Ticket ended; new work needs a new authorized ticket';
  emit(worker, 0, 'tool/call', { turn: 1, step: 1, name: 'orchestrator_report', callId, arguments: '{"state":"ready","summary":"released"}' });
  emit(worker, 1, 'tool/result', { turn: 1, step: 1, message: { callId, isError: false, content: [{ type: 'text', text: '{"reported":true}' }] } }, [0]);
  emit(worker, 2, 'turn/end', { turn: 1, reason: { kind: 'error', error: { message } } });
  assert.equal((await logs.list({trace,level:'error'})).total, 1, 'a ready response alone does not prove completion');
  saveTicket('completed');
  emit({ ...worker, sessionId: 'worker-failed', historyId: 'history-failed', refs: { ticketId: 'failed' } }, 0, 'turn/end',
    { turn: 1, reason: { kind: 'error', error: { message: 'IPC timeout' } } });
  const ui = await open(t, { hash: '#logs?trace=' + encodeURIComponent(trace), async hook(request) {
    if (request.path === '/api/logs') return Response.json(await logs.list(request.query));
    if (/^\/api\/logs\/\d+$/.test(request.path)) return Response.json(await logs.detail(Number(request.path.split('/').at(-1))));
  } });
  const card = id => ui.id('logs-trace-list').querySelector(`[data-pick-trace="${id}"]`);
  const rail = () => ui.id('logs-handoff-rail').querySelector('[data-pipeline-org="ops"]');
  await until(() => card(trace) && card(other) && rail());
  assert.doesNotMatch(card(trace).textContent, /报错/);
  assert.doesNotMatch(rail().textContent, /报错|✕/);
  const guard = ui.id('logs-list').querySelector('[data-level="warn"]');
  assert.ok(guard.textContent.includes(message));
  guard.click();
  await until(() => !ui.id('logs-export').disabled);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent).detail.sessionEvent.data.reason,
    { kind: 'error', error: { message } });
  ui.id('logs-close-detail').click();
  ui.d.querySelector('[data-trace-tab="error"]').click();
  assert.equal(card(trace), null);
  assert.match(card(other).textContent, /1 报错/);
  ui.d.querySelector('[data-quick-filter="level:error"]').click();
  await until(() => !ui.id('logs-empty').hidden);
  assert.equal(ui.id('logs-list').children.length, 0);
  await ui.tick();
  assert.equal(card(trace), null);
  const fingerprint = logs.store.eventReceipt(worker.historyId,1);
  const replace = logs.store.db.prepare('UPDATE session_receipts SET fingerprint=? WHERE history=? AND seq=1');
  replace.run('conflicting-fingerprint',worker.historyId);
  await ui.tick();
  await until(() => card(trace) && ui.id('logs-list').textContent.includes(message));
  assert.match(card(trace).textContent,/1 报错/);
  replace.run(fingerprint,worker.historyId);
  await ui.tick();
  await until(() => !card(trace) && !ui.id('logs-empty').hidden);
  emit(worker, 3, 'tool/result', { turn: 2, message: { isError: true, content: [{ type: 'text', text: 'deployment failed' }] } });
  await ui.tick();
  await until(() => card(trace) && ui.id('logs-list').textContent.includes('deployment failed'));
  assert.match(card(trace).textContent, /1 报错/);
  assert.match(rail().textContent, /累计 1 条报错/);
  assert.equal(ui.id('logs-list').children.length, 1);
  saveTicket('stopped');
  await ui.tick();
  await until(() => ui.id('logs-list').children.length === 2);
  assert.match(card(trace).textContent, /2 报错/);
  assert.match(rail().textContent, /累计 2 条报错/);
  assert.ok(ui.id('logs-list').textContent.includes(message));
});

test('handoff rail distinguishes failed admission from ended history and subsequent progress on refresh', async t => {
  const traceId = 'work:root:JW-one';
  const child = { id: 'child', name: '发布运维部', keyCount: 9, rawCount: 12, errorCount: 9, state: 'error', statusLabel: '未接单' };
  const malicious = '<img src=x onerror=alert(1)>';
  const ui = await open(t, { hash: '#logs?trace=' + encodeURIComponent(traceId), hook(request) {
    if (request.path === '/api/logs') return Response.json({
      items: [event(1)], total: 1, nextCursor: null, supportsModes: true, mode: 'key', coverage,
      traces: [{ traceId, workRef: 'JW-one', status: 'running' }],
      pipeline: [{ id: 'root', name: '集团', state: 'done', keyCount: 2 }, child],
    });
  } });
  const pill = id => ui.id('logs-handoff-rail').querySelector('[data-pipeline-org="' + id + '"]');
  await until(() => pill('child'));
  assert.equal(pill('root').querySelector('.logs-dp-icon').textContent, '✓');
  assert.doesNotMatch(pill('root').textContent, /报错/);
  assert.match(pill('child').textContent, /✕.*未接单.*累计 9 条报错/);
  Object.assign(child, { state: 'done', historical: true, statusLabel: '已结束' });
  await ui.tick();
  assert.match(pill('child').textContent, /已结束.*累计 9 条报错/);
  assert.doesNotMatch(pill('child').textContent, /✓|✕|未接单/);
  assert.equal(pill('child').querySelector('.done,.error'), null);
  Object.assign(child, { state: 'running', historical: false, statusLabel: malicious });
  await ui.tick();
  assert.equal(pill('child').querySelector('.logs-dp-icon.running').textContent, '●');
  assert.ok(pill('child').textContent.includes(malicious));
  assert.equal(pill('child').querySelector('img'), null);
  assert.match(pill('child').textContent, /累计 9 条报错/);
  assert.doesNotMatch(pill('child').textContent, /已结束|未接单/);
});

test('redesigned mode=key trace sidebar, handoff rail, paired tool call detail and keyboard controls', async t => {
  const malicious = '<img src=x onerror="window.xss=true"><script>xss()</script>';
  const baseTime = '2026-12-14T08:00:00Z';
  const rows = [
    event(10, {
      at: baseTime, organizationId: 'root', organizationName: '集团中枢', role: 'worker', level: 'info',
      event: 'tool/call', title: '调用工具 · bash', summary: '运行构建检查 · pnpm build',
      traceId: 'work:root:JW-alpha', refs: { sessionId: 'sess-1', callId: 'call-paired', toolName: 'bash' },
    }),
    event(11, {
      at: '2026-12-14T08:00:02Z', organizationId: 'child', organizationName: malicious, role: 'worker', level: 'info',
      event: 'tool/result', title: '工具返回 · bash', summary: 'build ok',
      traceId: 'work:root:JW-alpha', refs: { sessionId: 'sess-1', callId: 'call-paired', toolName: 'bash' },
      pairedCall: { id: 10, at: baseTime, toolName: 'bash', preview: '运行构建检查 · pnpm build', durationMs: 2000 },
    }),
    event(12, {
      at: '2026-12-14T08:00:05Z', organizationId: 'root', organizationName: '集团中枢', role: 'jarvis', level: 'info',
      event: 'gateway/command/snapshot', title: '集团下达指令', summary: '完成跨部门联调',
      traceId: 'work:root:JW-alpha', refs: {},
    }),
    event(13, {
      at: '2026-12-14T07:50:00Z', organizationId: 'child', organizationName: malicious, role: 'worker', level: 'error',
      event: 'tool/result', title: '工具返回 · bash', summary: 'lint failed',
      traceId: 'work:child:JW-beta', refs: {},
    }),
  ];
  const traceAlpha = {
    traceId: 'work:root:JW-alpha', workRef: 'JW-alpha', title: `联调任务 ${malicious}`, status: 'running',
    rawCount: 10, keyCount: 3, errorCount: 0, warnCount: 0, orgCount: 2,
    latestId: 12, latestAt: '2026-12-14T08:00:05Z', latestOrgName: '集团中枢', latestTitle: '集团下达指令',
  };
  const traceBeta = {
    traceId: 'work:child:JW-beta', workRef: 'JW-beta', title: '异常排查任务', status: 'error',
    rawCount: 4, keyCount: 1, errorCount: 1, warnCount: 0, orgCount: 1,
    latestId: 13, latestAt: '2026-12-14T07:50:00Z', latestOrgName: malicious, latestTitle: '工具返回 · bash',
  };
  const ui = await open(t, {
    rows,
    hook: request => {
      if (request.path === '/api/logs') {
        const mode = request.query.get('mode') || 'all';
        const trace = request.query.get('trace') || '';
        const org = request.query.get('organization') || '';
        const q = request.query.get('q') || '';
        const matching = rows.filter(r => (!trace || r.traceId === trace) && (!org || r.organizationId === org) && (!q || JSON.stringify(r).includes(q)));
        const items = matching.map(r => r.id === 10 ? { ...r, commandPreview: `cmd ${malicious}` } : r);
        const pipeline = trace === 'work:child:JW-beta'
          ? [{ id: 'child', name: malicious, rawCount: 4, keyCount: 1, errorCount: 1, state: 'error', lastTitle: '失败' }]
          : trace === 'work:root:JW-alpha'
            ? [{ id: 'root', name: '集团中枢', rawCount: 6, keyCount: 2, errorCount: 0, state: 'done' }, { id: 'child', name: malicious, rawCount: 4, keyCount: 1, errorCount: 0, state: 'running' }]
            : [];
        return Response.json({
          items, nextCursor: null, total: items.length, rawTotal: items.length + (mode === 'key' ? 7 : 0),
          foldedCount: mode === 'key' ? 7 : 0, mode, supportsModes: true,
          organizations: [{ id: 'root', name: '集团中枢' }, { id: 'child', name: malicious }],
          traces: [traceAlpha, traceBeta], pipeline, coverage,
        });
      }
      if (request.path === '/api/logs/10') {
        return Response.json({
          ...rows[0],
          detail: { provenance: 'event', observedAt: baseTime, sessionEvent: { seq: 10, time: baseTime, type: 'tool/call', data: { name: 'bash', callId: 'call-paired', arguments: JSON.stringify({ command: 'pnpm build', description: '运行构建检查' }) } } },
        });
      }
      if (request.path === '/api/logs/11') {
        return Response.json({
          ...rows[1],
          detail: { provenance: 'event', observedAt: '2026-12-14T08:00:02Z', sessionEvent: { seq: 11, time: '2026-12-14T08:00:02Z', type: 'tool/result', data: { message: { role: 'tool', callId: 'call-paired', content: [{ type: 'text', text: 'build succeeded' }] } } } },
        });
      }
      if (request.path === '/api/logs/12') {
        return Response.json({ ...rows[2], detail: { provenance: 'snapshot', observedAt: '2026-12-14T08:00:05Z', record: { ok: true } } });
      }
      if (request.path === '/api/logs/13') {
        return Response.json({ ...rows[3], detail: { provenance: 'event', observedAt: '2026-12-14T07:50:00Z', sessionEvent: { seq: 13, type: 'tool/result', data: { message: { role: 'tool', isError: true, content: [{ type: 'text', text: 'lint failed' }] } } } } });
      }
      return undefined;
    },
  });

  await until(() => ui.listRequests().length >= 1 && ui.id('logs-list').children.length === 3);
  assert.equal(ui.listRequests().at(-1).query.get('mode'), 'key');
  assert.equal(ui.id('logs-trace-sidebar').hidden, false);
  assert.equal(ui.id('logs-body').classList.contains('has-detail'), false);
  assert.equal(ui.id('logs-noise-fold').hidden, false);
  assert.equal(ui.id('logs-noise-fold-text').textContent, '已隐藏 7 条系统内部过程记录');
  assert.equal(ui.id('logs-mode-switch').getAttribute('aria-label'), '日志显示范围');
  assert.deepEqual([...ui.d.querySelectorAll('[data-log-mode]')].map(b => b.textContent), ['关键步骤', '部门交接与结果', '全部明细', 'Token 用量']);
  assert.equal(ui.id('logs-list-heading-sub').textContent, '关键步骤 · 已合并同类工具记录');
  assert.match(ui.id('logs-trace-list').textContent, /全部动态包含所有部门和系统记录/);
  assert.match(ui.id('logs-trace-list').textContent, /3 条关键（共 10 条）/);
  // Paired tool/call (id 10) is collapsed into paired tool/result (id 11) in key mode without q.
  assert.equal(ui.id('logs-list').querySelector('[data-log-id="10"]'), null);
  const pairedRow = ui.id('logs-list').querySelector('[data-log-id="11"]');
  assert.ok(pairedRow);
  assert.match(pairedRow.textContent, /bash/);
  assert.match(pairedRow.textContent, /运行构建检查 · pnpm build/);
  assert.match(pairedRow.textContent, /2\.0s/);
  assert.equal(ui.id('logs-count').textContent, '匹配 4 条 · 已显示 3 条');

  // Entering q unhides tool/call so exact text search matches remain clickable.
  ui.input('logs-query', 'bash');
  await until(() => ui.listRequests().at(-1)?.query.get('q') === 'bash' && ui.id('logs-list').querySelector('[data-log-id="10"]') !== null);
  assert.match(ui.id('logs-list').querySelector('[data-log-id="10"]').textContent, /xss/);
  assert.equal(ui.id('logs-list-heading-sub').textContent, '关键步骤');
  ui.input('logs-query', '');
  ui.submit('logs-filters');
  await until(() => !ui.listRequests().at(-1)?.query.get('q') && ui.id('logs-list').querySelector('[data-log-id="11"]') !== null && ui.id('logs-list').querySelector('[data-log-id="10"]') === null);

  // Clicking paired tool/result opens on-demand drawer and loads both input command & output while preserving exact JSON for primary event 11.
  ui.id('logs-list').querySelector('[data-log-id="11"]').click();
  await until(() => ui.id('logs-body').classList.contains('has-detail') && !ui.id('logs-export').disabled);
  assert.match(ui.id('logs-readable').textContent, /调用的工具.*执行参数/);
  assert.match(ui.id('logs-readable').textContent, /pnpm build/);
  assert.match(ui.id('logs-readable').textContent, /build succeeded/);
  assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, 11);

  // Keyboard navigation steps down to event 12, and Escape closes the detail drawer.
  ui.d.body.focus?.();
  ui.d.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  await until(() => JSON.parse(ui.id('logs-detail-data').textContent || '{}').id === 12);
  ui.d.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !ui.id('logs-body').classList.contains('has-detail'));

  // Trace tabs & collapse toggle work; selecting an unrelated trace closes open detail drawer and shows handoff rail.
  ui.id('logs-list').querySelector('[data-log-id="11"]').click();
  await until(() => !ui.id('logs-export').disabled);
  ui.d.querySelector('[data-trace-tab="error"]').click();
  assert.equal(ui.id('logs-trace-list').querySelectorAll('[data-pick-trace]').length, 2); // All stream + beta
  ui.d.querySelector('[data-trace-tab="all"]').click();
  ui.id('logs-trace-list').querySelector('[data-pick-trace="work:child:JW-beta"]').click();
  await until(() => ui.listRequests().at(-1)?.query.get('trace') === 'work:child:JW-beta' && !ui.id('logs-handoff-rail').hidden);
  assert.equal(ui.id('logs-body').classList.contains('has-detail'), false);
  assert.equal(ui.id('logs-handoff-rail').getAttribute('aria-label'), '部门流转');
  assert.equal(ui.id('logs-handoff-rail').querySelector('.logs-rail-label').textContent, '部门流转');
  assert.equal(ui.id('operation-logs-page').querySelector('img,script'), null);

  // Handoff rail org pill toggles organization filter; sidebar collapse toggles; noise fold switches to mode=all.
  ui.id('logs-handoff-rail').querySelector('[data-pipeline-org="child"]').click();
  await until(() => ui.listRequests().at(-1)?.query.get('organization') === 'child' && ui.id('logs-list').children.length === 1);
  assert.equal(ui.id('logs-organization-filter').value, 'child');
  ui.id('logs-toggle-sidebar').click();
  assert.equal(ui.id('logs-trace-sidebar').classList.contains('is-collapsed'), true);
  ui.id('logs-noise-fold').click();
  await until(() => ui.listRequests().at(-1)?.query.get('mode') === 'all' && ui.id('logs-list').getAttribute('aria-busy') === 'false');
  assert.equal(ui.id('logs-noise-fold').hidden, true);
});

// The totals deliberately cover more than one page and cannot be reconstructed
// from any of the rows in the fixture.
const usageSummary = {
  totalGroups: 37, verifiedTotalTokens: 987654, verifiedInputTokens: 654321, verifiedCacheReadTokens: 222222,
  verifiedOutputTokens: 111111, countedRequests: 101, missingRequests: 7, unverifiedRequests: 4, sharedRequests: 2,
};
function usageItem(id, changes = {}) {
  return {
    key: 'group-' + id, latestId: id, latestAt: '2026-11-16T08:21:02Z', organizationName: '示例部门',
    organizationId: 'sample', workOrganizationId: 'sample-owner',
    role: 'worker', stage: 'worker', sessionId: 'sample session', historyId: 'sample/history', workRef: 'sample-' + id,
    ticketId: 'sample-task-' + id, turn: 0, step: 2, title: '示例请求 ' + id, model: 'model-test', provider: 'fixture',
    durationMs: 1450, usageStatus: 'verified', countedRequests: 1, missingRequests: 0, unverifiedRequests: 0,
    sharedRequests: 0, duplicateRequests: 0, complete: true,
    usage: { totalTokens: 12000, inputTokens: 9000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 1000, reasoningTokens: 500 },
    ...changes,
  };
}
// Requests opened from the first sample work group belong to the same work, regardless of event ID.
const sampleWorkEvent = (id, changes) => event(id, {
  traceId: 'work:sample-owner:sample-3', refs: { workRef: 'sample-3' }, ...changes,
});
async function openUsage(t, { rows = [sampleWorkEvent(3)], hash, reply = () => ({}), pipeline = [],
  organizations = [{ id: 'sample', name: '示例部门' }] } = {}) {
  const ui = await open(t, { rows, hash, async hook({ path, query }) {
    if (path === '/api/logs') return Response.json({
      items: rows, nextCursor: null, total: rows.length, supportsModes: true, foldedCount: 3, coverage, traces: [], pipeline,
      organizations,
    });
    if (path !== '/api/logs/usage') return;
    const page = await reply(query);
    if (page instanceof Response) return page;
    return Response.json({
      groupBy: query.get('groupBy'), sort: query.get('sort'), items: [usageItem(3)], summary: usageSummary,
      total: usageSummary.totalGroups, nextCursor: null, statsVersion: 'version A', sourceGaps: 0, coverage, ...page,
    });
  } });
  await until(() => !ui.id('logs-mode-switch').hidden && ui.id('logs-list').getAttribute('aria-busy') === 'false');
  const usageRequests = () => ui.requests.filter(r => r.path === '/api/logs/usage');
  const usageRows = () => [...ui.id('logs-list').querySelectorAll('.logs-usage-row')];
  const usageButton = ui.id('logs-mode-switch').querySelector('[data-mode="usage"]');
  const changeUsage = async action => {
    const before = usageRequests().length;
    action();
    await until(() => usageRequests().length > before && ui.id('logs-list').getAttribute('aria-busy') === 'false', 'usage response');
    assert.equal(ui.id('logs-error').hidden, true, ui.id('logs-error-message').textContent);
    return Object.fromEntries(usageRequests().at(-1).query);
  };
  return { ...ui, usageRequests, usageRows, usageButton, changeUsage, enterUsage: () => changeUsage(() => usageButton.click()) };
}

test('Token controls stay in the dock and preserve both header rows, department order and ordinary log modes', async t => {
  const pipeline = [{ id: 'second', name: '示例乙', keyCount: 3 }, { id: 'first', name: '示例甲', keyCount: 5 }];
  const ui = await openUsage(t, { hash: '#logs?trace=sample-flow', pipeline,
    reply: () => ({ total: 1, summary: { ...usageSummary, totalGroups: 1 } }) });
  const page = ui.id('operation-logs-page');
  const rail = ui.id('app-right-rail'), status = page.querySelector(':scope > .logs-status-bar');
  const dock = page.querySelector(':scope > .logs-workspace > .logs-main-stage > .logs-controls-dock');
  const protectedElements = [status, ...status.querySelectorAll('*')];
  const original = [rail.outerHTML, status.outerHTML];
  const departments = () => [...ui.id('logs-handoff-rail').querySelectorAll('[data-pipeline-org]')].map(el => el.dataset.pipelineOrg);
  const checkLayout = () => {
    assert.deepEqual([rail.outerHTML, status.outerHTML], original);
    assert.ok(protectedElements.every(element => page.contains(element)));
    assert.deepEqual(departments(), ['', 'second', 'first']);
    for (const control of [ui.usageButton, ui.id('logs-usage-filters'), ui.id('logs-usage-back'),
      ...page.querySelectorAll('[data-min-tokens], [name="groupBy"], [name="sort"], [name="minTokens"], [name="stage"]')]) {
      assert.ok(dock.contains(control), control.outerHTML);
    }
  };
  checkLayout();
  assert.equal(ui.id('logs-usage-filters').hidden, true);
  assert.equal(ui.id('logs-noise-fold').hidden, false);
  assert.deepEqual(await ui.enterUsage(), { groupBy: 'work', sort: 'tokens_desc', limit: '50', trace: 'sample-flow' });
  assert.equal(ui.usageButton.getAttribute('aria-pressed'), 'true');
  assert.equal(ui.id('logs-usage-filters').hidden, false);
  assert.equal(ui.id('logs-noise-fold').hidden, true);
  checkLayout();
  await ui.changeUsage(() => ui.usageRows()[0].click());
  checkLayout();
  ui.d.querySelector('[data-log-mode="milestones"]').click();
  await until(() => ui.id('logs-list').querySelector('[data-log-id]') && ui.listRequests().at(-1).query.get('mode') === 'milestones');
  assert.equal(ui.usageButton.getAttribute('aria-pressed'), 'false');
  assert.equal(ui.id('logs-usage-filters').hidden, true);
  assert.equal(ui.id('logs-usage-drill').hidden, true);
  assert.equal(ui.id('logs-usage-summary'), null);
  assert.deepEqual(Object.fromEntries(ui.listRequests().at(-1).query), { limit: '50', trace: 'sample-flow', mode: 'milestones' });
  checkLayout();
});

test('all Token groupings, ordering, stage, thresholds and existing filters are sent to the usage endpoint', async t => {
  const ui = await openUsage(t, { hash: '#logs?trace=sample-flow' });
  const group = ui.id('logs-usage-group-by'), sort = ui.id('logs-usage-sort'), stage = ui.id('logs-usage-stage');
  const options = select => Object.fromEntries([...select.options].map(option => [option.value, option.textContent]));
  assert.deepEqual(options(group), { work: '按工单', session: '按会话', stage: '按环节', step: '按步骤', ticket: '按工单内任务', request: '按请求' });
  assert.deepEqual(options(sort), { tokens_desc: '用量从高到低', recent: '最新在前' });
  assert.deepEqual(options(stage), { '': '全部环节', jarvis: '贾维斯', router: '任务分派', worker: '任务执行', compaction: '整理上下文' });
  await ui.enterUsage();
  const change = (id, value) => ui.changeUsage(() => ui.input(id, value));
  for (const groupBy of ['session', 'stage', 'step', 'ticket', 'request', 'work']) {
    assert.deepEqual(await change(group.id, groupBy), { groupBy, sort: 'tokens_desc', trace: 'sample-flow', limit: '50' });
  }
  assert.equal((await change(sort.id, 'recent')).sort, 'recent');
  for (const value of ['jarvis', 'router', 'worker', 'compaction', '']) {
    assert.equal((await change(stage.id, value)).stage, value || undefined);
  }
  const threshold = ui.id('logs-usage-min-tokens');
  assert.equal(threshold.type, 'number');
  assert.equal(threshold.placeholder, '至少使用多少 Token');
  const presets = [...ui.id('logs-usage-filters').querySelectorAll('[data-min-tokens]')];
  assert.deepEqual(presets.map(chip => chip.textContent), ['全部', '≥ 1万', '≥ 5万', '≥ 10万']);
  for (const index of [1, 2, 3, 0]) {
    const value = ['', '10000', '50000', '100000'][index];
    assert.equal((await ui.changeUsage(() => presets[index].click())).minTokens, value || undefined);
    assert.equal(threshold.value, value);
    assert.deepEqual(presets.filter(chip => chip.getAttribute('aria-pressed') === 'true'), [presets[index]]);
  }
  const before = ui.usageRequests().length;
  for (const invalid of ['-1', '1.2', '1e3']) {
    ui.input(threshold.id, invalid); ui.submit('logs-usage-filters');
    assert.equal(threshold.getAttribute('aria-invalid'), 'true');
    assert.equal(ui.id('logs-usage-validation').hidden, false);
  }
  assert.equal(ui.usageRequests().length, before);
  assert.equal((await change(threshold.id, '0')).minTokens, '0');
  assert.equal(ui.id('logs-usage-validation').hidden, true);
  assert.equal((await change(threshold.id, '34567')).minTokens, '34567');
  assert.equal(presets.some(chip => chip.getAttribute('aria-pressed') === 'true'), false);
  await change('logs-organization-filter', 'sample');
  await change('logs-role', 'worker');
  await change('logs-level', 'warn');
  await change('logs-usage-stage', 'worker');
  const filtered = await ui.changeUsage(() => { ui.input('logs-query', ' 数量 & + / ? '); ui.submit('logs-filters'); });
  assert.deepEqual(filtered, { groupBy: 'work', sort: 'recent', minTokens: '34567', stage: 'worker', trace: 'sample-flow',
    q: '数量 & + / ?', role: 'worker', organization: 'sample', level: 'warn', limit: '50' });
  assert.deepEqual(await ui.changeUsage(() => ui.id('logs-reset-filters').click()), { groupBy: 'work', sort: 'recent', limit: '50' });
  assert.equal(threshold.value, '');
  assert.equal(stage.value, '');
  assert.equal((await change(sort.id, 'tokens_desc')).sort, 'tokens_desc');
  assert.ok(ui.usageRequests().every(r => r.method === 'GET' && !r.query.has('mode') && !r.query.has('before')));
});

test('Token rejects nonnumeric paste before a number field silently drops the invalid characters', async t => {
  const ui = await openUsage(t);
  await ui.enterUsage();
  const input = ui.id('logs-usage-min-tokens');
  await ui.changeUsage(() => { ui.input(input.id, '22'); ui.submit('logs-usage-filters'); });
  const count = ui.usageRequests().length;
  const paste = new ui.w.InputEvent('beforeinput', { inputType: 'insertFromPaste', data: 'abc23', cancelable: true });
  input.dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true);
  assert.equal(ui.id('logs-usage-validation').hidden, false);
  assert.equal(input.value, '22');
  assert.equal(ui.usageRequests().length, count);
  await ui.changeUsage(() => { ui.input(input.id, '23'); ui.submit('logs-usage-filters'); });
  assert.equal(ui.id('logs-usage-validation').hidden, true);
});

test('Token totals and breakdowns come only from the server, with six explicit statuses and proportional bars', async t => {
  const hostile = '<img src=x onerror="window.unsafe=true">';
  const unknown = { totalTokens: 999999, inputTokens: 999999 };
  const items = [
    usageItem(6, { title: hostile, stage: 'compaction' }),
    usageItem(5, { usageStatus: 'partial', complete: false, missingRequests: 1, stage: 'router',
      usage: { totalTokens: 3000, inputTokens: 2500, cacheReadTokens: 300, outputTokens: 200 } }),
    usageItem(4, { usageStatus: 'zero', durationMs: 0, stage: 'jarvis',
      usage: { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 } }),
    usageItem(3, { usageStatus: 'missing', usage: null }),
    usageItem(2, { usageStatus: 'unverified', usage: unknown }),
    usageItem(1, { usageStatus: 'shared_only', usage: unknown }),
  ];
  const ui = await openUsage(t, { reply: query => ({ items: query.get('sort') === 'recent' ? [...items].reverse() : items }) });
  await ui.enterUsage();
  const summary = ui.id('logs-usage-summary');
  assert.equal(ui.id('logs-list').firstElementChild, summary);
  assert.deepEqual([...summary.children].map(el => el.textContent), [
    '已核实 987,654 Token', '输入 654,321 · 缓存命中 222,222 · 输出 111,111', '已计入 101 次请求',
    '7 次请求未提供用量 · 4 次请求用量待核实 · 含 2 次多单共用请求，未计入单张工单',
  ]);
  const rows = ui.usageRows();
  assert.deepEqual(rows.map(row => row.querySelector('.logs-usage-amounts strong').textContent), [
    '已核实 12,000 Token', '已核实 3,000 Token · 部分请求未提供用量', '已核实 0 Token',
    '未提供用量', '用量待核实', '多张工单共用，未计入单张工单',
  ]);
  assert.deepEqual(rows.map(row => row.querySelector('.logs-usage-bar > span')?.style.width),
    ['100%', '25%', '0%', undefined, undefined, undefined]);
  assert.match(rows[0].textContent, /输入 9,000 · 缓存命中 2,000 · 输出 1,000/);
  assert.match(rows[0].textContent, /示例部门.*整理上下文.*model-test.*耗时 1\.4s/);
  assert.match(rows[0].textContent, /工单 sample-6.*任务 sample-task-6.*会话 sample session.*第 0 轮.*第 2 步/);
  assert.equal(rows[0].querySelector('time').dateTime, items[0].latestAt);
  assert.match(rows[1].textContent, /任务分派/);
  assert.match(rows[2].textContent, /贾维斯.*耗时 0ms/);
  assert.match(rows[3].textContent, /任务执行/);
  assert.ok(rows[0].textContent.includes(hostile));
  assert.equal(ui.id('logs-list').querySelector('img'), null);
  assert.doesNotMatch(ui.id('logs-list').textContent, /999,999|999999/);
  await ui.changeUsage(() => ui.input('logs-usage-sort', 'recent'));
  assert.deepEqual(ui.usageRows().map(row => row.dataset.usageKey), [...items].reverse().map(item => item.key));
  assert.equal(ui.usageRows()[4].querySelector('.logs-usage-bar > span').style.width, '25%');
});

test('each Token group opens only its own requests and returns to its previous threshold and grouping', async t => {
  const ui = await openUsage(t, { hash: '#logs?trace=sample-flow' });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.d.querySelector('[data-min-tokens="10000"]').click());
  await ui.changeUsage(() => ui.input('logs-usage-sort', 'recent'));
  const scopes = {
    work: { workRef: 'sample-3', workOrganizationId: 'sample-owner' },
    session: { organization: 'sample', historyId: 'sample/history', sessionId: 'sample session' },
    stage: { stage: 'worker' },
    step: { organization: 'sample', historyId: 'sample/history', sessionId: 'sample session', turn: '0', step: '2' },
    ticket: { organization: 'sample', ticketId: 'sample-task-3' },
  };
  const group = ui.id('logs-usage-group-by'), back = ui.id('logs-usage-back');
  assert.equal(back.textContent, '← 返回汇总');
  for (const [name, scope] of Object.entries(scopes)) {
    if (group.value !== name) await ui.changeUsage(() => ui.input(group.id, name));
    assert.equal(ui.usageRows()[0].querySelector('.logs-usage-action').textContent, '查看请求');
    const query = await ui.changeUsage(() => ui.usageRows()[0].querySelector('.logs-usage-action').click());
    assert.deepEqual(query, { groupBy: 'request', sort: 'recent', limit: '50', trace: 'sample-flow', ...scope }, name);
    assert.equal(group.value, 'request');
    assert.equal(ui.id('logs-usage-drill').hidden, false);
    assert.match(ui.id('logs-usage-scope').textContent, /sample-3/);
    assert.equal(ui.id('logs-usage-min-tokens').value, '');
    assert.equal(ui.id('logs-usage-stage').disabled, name === 'stage');
    assert.equal(ui.usageRows()[0].querySelector('.logs-usage-action').textContent, '查看原始记录');
    const restored = await ui.changeUsage(() => back.click());
    assert.deepEqual(restored, { groupBy: name, sort: 'recent', minTokens: '10000', limit: '50', trace: 'sample-flow' });
    assert.equal(ui.id('logs-usage-drill').hidden, true);
    assert.equal(ui.id('logs-usage-stage').disabled, false);
    assert.equal(ui.id('logs-usage-min-tokens').value, '10000');
    assert.equal(group.value, name);
  }
});

test('Token request rows use latestId for the existing drawer, navigation, export and return', async t => {
  const modelUsage = usageItem(3, { durationMs: 810 });
  const rows = [sampleWorkEvent(3, { event: 'assistant/message', modelUsage }), sampleWorkEvent(2, { event: 'step/end' })];
  const ui = await openUsage(t, { rows, reply: () => ({ items: [usageItem(3, { key: 'not-an-event-id' }), usageItem(2)] }) });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.usageRows()[0].click());
  ui.usageRows()[0].querySelector('.logs-usage-action').click();
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-body').classList.contains('has-detail'), true);
  assert.equal(ui.requests.filter(r => r.path === '/api/logs/3' && r.method === 'GET').length, 1);
  assert.match(ui.id('logs-readable').textContent, /已核实 12,000 Token.*耗时 810ms/);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), ui.backend.details.get(3));
  ui.id('logs-export').click();
  await until(() => ui.blobs.length === 1);
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), ui.backend.details.get(3));
  ui.id('logs-next-detail').click();
  await until(() => !ui.id('logs-export').disabled && ui.id('logs-detail-title').textContent === rows[1].title);
  assert.equal(ui.id('logs-readable').querySelector('.logs-usage-pill'), null);
  await ui.changeUsage(() => ui.id('logs-usage-back').click());
  assert.equal(ui.id('logs-body').classList.contains('has-detail'), false);
  assert.equal(ui.id('logs-detail-data').textContent, '');
  await ui.changeUsage(() => ui.input('logs-usage-group-by', 'request'));
  assert.equal(ui.id('logs-usage-drill').hidden, true);
  ui.usageRows()[1].click();
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, 2);
});

test('Token pagination appends by group key and a stale cursor reloads page one with the same scope exactly once', async t => {
  const cursor = 'page / + ? =', stale = 'page-3';
  let changed = false;
  const ui = await openUsage(t, { reply(query) {
    if (query.get('groupBy') !== 'request') return {};
    if (query.get('cursor') === stale) {
      changed = true;
      return Response.json({ error: '统计已更新' }, { status: 409 });
    }
    if (changed) return { statsVersion: 'version B', items: [usageItem(8)], nextCursor: 'new-page',
      summary: { ...usageSummary, verifiedTotalTokens: 567890 } };
    if (query.get('cursor') === cursor) return { items: [usageItem(3), usageItem(2)], nextCursor: stale };
    return { nextCursor: cursor };
  } });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-stage', 'worker'));
  const original = await ui.changeUsage(() => ui.usageRows()[0].click());
  const more = ui.id('logs-more');
  assert.equal(more.hidden, false);
  assert.equal(more.textContent, '加载更多');
  ui.usageRows()[0].click();
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-next-detail').disabled, true);
  assert.deepEqual(await ui.changeUsage(() => more.click()), { ...original, cursor });
  assert.equal(ui.id('logs-next-detail').disabled, false);
  assert.deepEqual(ui.usageRows().map(row => row.dataset.logId), ['3', '2']);
  assert.equal(ui.id('logs-list').querySelectorAll('#logs-usage-summary').length, 1);
  assert.match(ui.id('logs-usage-summary').textContent, /^已核实 987,654 Token/);
  const before = ui.usageRequests().length;
  assert.deepEqual(await ui.changeUsage(() => more.click()), original);
  assert.deepEqual(ui.usageRequests().slice(before).map(r => r.query.get('cursor')), [stale, null]);
  assert.deepEqual(ui.usageRows().map(row => row.dataset.logId), ['8']);
  assert.ok(ui.id('logs-prev-detail').disabled && ui.id('logs-next-detail').disabled);
  assert.match(ui.id('logs-usage-summary').textContent, /^已核实 567,890 Token/);
  assert.equal(ui.id('logs-usage-drill').hidden, false);
  assert.equal(ui.id('logs-usage-stage').value, 'worker');
  assert.equal(ui.id('logs-refresh-status').textContent, '自动刷新中');
  assert.equal(ui.id('logs-error').hidden, true);
});

test('Token background refresh preserves inputs, drilldown, selection and DOM when unchanged', async t => {
  let current = usageItem(3);
  const ui = await openUsage(t, { reply: () => ({ items: [current] }) });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-sort', 'recent'));
  await ui.changeUsage(() => ui.input('logs-usage-stage', 'worker'));
  await ui.changeUsage(() => ui.usageRows()[0].click());
  const input = ui.id('logs-usage-min-tokens');
  const applied = await ui.changeUsage(() => { ui.input(input.id, '00300'); ui.submit('logs-usage-filters'); });
  assert.deepEqual(applied, { groupBy: 'request', sort: 'recent', limit: '50', workRef: 'sample-3',
    trace: 'work:sample-owner:sample-3', stage: 'worker', minTokens: '300' });
  ui.usageRows()[0].click();
  await until(() => !ui.id('logs-export').disabled);
  const first = ui.usageRows()[0], summary = ui.id('logs-usage-summary');
  const original = ui.id('logs-detail-data').textContent;
  input.focus();
  const before = ui.usageRequests().length;
  await ui.tick();
  assert.equal(ui.usageRequests().length, before + 1);
  assert.deepEqual(Object.fromEntries(ui.usageRequests().at(-1).query), applied);
  assert.equal(ui.usageRows()[0], first);
  assert.equal(ui.id('logs-usage-summary'), summary);
  assert.equal(ui.usageButton.getAttribute('aria-pressed'), 'true');
  assert.equal(ui.id('logs-usage-drill').hidden, false);
  assert.equal(ui.id('logs-detail-data').textContent, original);
  assert.equal(input.value, '00300');
  assert.equal(ui.d.activeElement, input);
  current = { ...current, durationMs: 2500 };
  await ui.tick();
  assert.match(ui.usageRows()[0].textContent, /耗时 2\.5s/);
  assert.equal(ui.usageRows()[0].getAttribute('aria-current'), 'true');
  assert.equal(ui.d.activeElement, input);
  assert.equal(input.value, '00300');
  ui.id('logs-toggle-refresh').click();
  const paused = ui.usageRequests().length;
  await ui.tick();
  assert.equal(ui.usageRequests().length, paused);
});

test('Token summary distinguishes safe-integer overflow from malformed data', async t => {
  const overflow = { ...usageSummary, usageStatus: 'unverified', verifiedTotalTokens: null,
    verifiedInputTokens: null, verifiedCacheReadTokens: null, verifiedOutputTokens: null };
  let summary = overflow;
  const ui = await openUsage(t, { reply: () => ({ summary }) });
  await ui.enterUsage();
  assert.equal(ui.id('logs-usage-summary').querySelector('strong').textContent, '用量超出上限');
  assert.equal(ui.usageRows().length, 1);
  for (const invalid of [{ usageStatus: undefined }, { verifiedInputTokens: 0 }, { countedRequests: -1 }]) {
    summary = { ...overflow, ...invalid };
    ui.id('logs-refresh').click();
    await until(() => !ui.id('logs-error').hidden);
    assert.match(ui.id('logs-error-message').textContent, /用量数据不完整/);
  }
});

test('Token errors do not invent totals, repeat stale retries or replace newer log views', async t => {
  let release;
  const ui = await openUsage(t, { reply: query => {
    if (query.get('stage') === 'worker') return new Promise(resolve => { release = resolve; });
    if (query.get('stage') === 'router') return { items: [], total: 0, summary: {
      totalGroups: 0, verifiedTotalTokens: 0, verifiedInputTokens: 0, verifiedCacheReadTokens: 0, verifiedOutputTokens: 0,
      countedRequests: 0, missingRequests: 0, unverifiedRequests: 0, sharedRequests: 0,
    } };
    if (query.get('stage') === 'compaction') return Response.json({ error: '无法读取用量' }, { status: 409 });
    return { summary: null };
  } });
  ui.usageButton.click();
  await until(() => !ui.id('logs-error').hidden);
  assert.equal(ui.id('logs-usage-summary'), null);
  assert.equal(ui.id('logs-list').children.length, 0);
  assert.equal(ui.id('logs-empty').hidden, true);
  ui.input('logs-usage-stage', 'compaction');
  await until(() => ui.id('logs-error-message').textContent === '无法读取用量');
  assert.equal(ui.usageRequests().length, 2);
  await ui.changeUsage(() => ui.input('logs-usage-stage', 'router'));
  assert.match(ui.id('logs-usage-summary').textContent, /已核实 0 Token/);
  assert.equal(ui.id('logs-usage-summary').querySelector('.logs-usage-notice'), null);
  assert.equal(ui.id('logs-empty').hidden, false);
  assert.equal(ui.id('logs-more').hidden, true);
  ui.input('logs-usage-stage', 'worker');
  await until(() => release);
  ui.d.querySelector('[data-log-mode="all"]').click();
  await until(() => ui.id('logs-list').querySelector('[data-log-id]'));
  release({ items: [usageItem(9)] });
  await delay(20);
  assert.equal(ui.id('logs-list').querySelector('[data-log-id]').dataset.logId, '3');
  assert.equal(ui.id('logs-usage-summary'), null);
  assert.equal(ui.id('logs-error').hidden, true);
});

test('only top-level modelUsage supplies Token pills and duration in all three ordinary modes and the readable drawer', async t => {
  const usage = usageItem(1).usage;
  const rows = [
    event(6, { event: 'assistant/message', modelUsage: { usage, usageStatus: 'verified', durationMs: 2300 } }),
    event(5, { event: 'step/end', modelUsage: { usage: null, usageStatus: 'missing', durationMs: 162 } }),
    event(4, { event: 'assistant/attempt', modelUsage: { usage, usageStatus: 'unverified', durationMs: 0 } }),
    event(3, { event: 'tool/result', refs: { modelUsage: { usage, usageStatus: 'verified' } } }),
    event(2, { event: 'task.snapshot', durationMs: 1234, usage }),
    event(1, { event: 'tool/call' }),
  ];
  const ui = await openUsage(t, { rows });
  const expected = ['已核实 12,000 Token耗时 2.3s', '未提供用量耗时 162ms', '用量待核实耗时 0ms'];
  const badges = root => [...root.querySelectorAll('.logs-usage-pill, .logs-dur')].map(el => el.textContent).join('');
  for (const mode of ['key', 'milestones', 'all']) {
    ui.d.querySelector('[data-log-mode="' + mode + '"]').click();
    await until(() => ui.listRequests().at(-1).query.get('mode') === mode && ui.id('logs-list').children.length === rows.length);
    for (const [index, entry] of rows.entries()) {
      const button = ui.id('logs-list').querySelector('[data-log-id="' + entry.id + '"]');
      assert.equal(badges(button), expected[index] ?? '', mode + ' ' + entry.event);
      button.click();
      await until(() => !ui.id('logs-export').disabled);
      assert.equal(badges(ui.id('logs-readable')), expected[index] ?? '');
      if (index >= 3) {
        assert.doesNotMatch(button.textContent, /Token|耗时/);
        assert.doesNotMatch(ui.id('logs-readable').textContent, /Token|耗时/);
      }
    }
  }
  rows[0].modelUsage = { usage: null, usageStatus: 'missing', durationMs: 544 };
  await ui.tick();
  assert.equal(badges(ui.id('logs-list').querySelector('[data-log-id="6"]')), '未提供用量耗时 544ms');
  assert.equal(ui.usageRequests().length, 0);
});

async function openRecordedUsage(t, workOwner, hash) {
  const logs = new OperationLogs({}, { dataFile: ':memory:' });
  await logs.start();
  t.after(() => logs.close());
  const emitStep = (suffix, inputTokens) => {
    const binding = { organizationId: 'sample-' + suffix, organizationName: '示例部门 ' + suffix, role: 'worker',
      sessionId: 'sample-session', historyId: 'sample-history-' + suffix, refs: { ticketId: 'sample-task' } };
    logs.links.remember(binding.organizationId, binding.refs, 'work:' + (workOwner ?? binding.organizationId) + ':sample-work');
    const emit = (seq, type, elapsed, data = {}) => logs.sessionEvent(binding,
      { seq, type, time: 1700000000000 + elapsed, data: { turn: 1, step: 2, ...data } }, false);
    emit(0, 'step/start', 0);
    emit(1, 'assistant/message', 1000, {
      usage: { inputTokens, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 0, totalTokens: inputTokens + 500 },
      message: { role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'model-test' },
        content: [{ type: 'text', text: '示例内容 ' + suffix }] },
    });
    emit(2, 'step/end', 1500);
  };
  emitStep('a', 2500);
  emitStep('b', 1200);
  const ui = await open(t, { hash, async hook({ path, query }) {
    if (path === '/api/logs') return Response.json(await logs.list(query));
    if (path === '/api/logs/usage') return Response.json(await logs.usage(query));
    if (/^\/api\/logs\/\d+$/.test(path)) return Response.json(await logs.detail(Number(path.split('/').at(-1))));
  } });
  const rows = () => [...ui.id('logs-list').querySelectorAll('.logs-usage-row')];
  const ready = () => ui.id('logs-list').getAttribute('aria-busy') === 'false';
  await until(() => !ui.id('logs-mode-switch').hidden);
  ui.d.querySelector('[data-mode="usage"]').click();
  await until(() => ready() && rows().length > 0, 'real work groups');
  return { logs, ui, rows, ready };
}

test('Token work requests keep all executing departments or only the selected child, regardless of work ownership', async t => {
  const { ui, rows, ready } = await openRecordedUsage(t, 'sample-a');
  const query = () => ui.requests.filter(r => r.path === '/api/logs/usage').at(-1).query;
  for (const [department, tokens, names] of [['', '4,700', ['a', 'b']], ['sample-b', '1,700', ['b']]]) {
    if (department) {
      ui.input('logs-organization-filter', department);
      await until(ready);
    }
    assert.equal(rows().length, 1);
    const expected = '已核实 ' + tokens + ' Token';
    assert.ok(rows()[0].textContent.includes(expected));
    assert.equal(ui.id('logs-usage-summary').querySelector('strong').textContent, expected);
    rows()[0].click();
    await until(ready);
    assert.equal(query().get('groupBy'), 'request');
    assert.equal(query().get('organization'), department || null);
    assert.equal(query().get('workRef'), 'sample-work');
    assert.equal(query().get('trace'), 'work:sample-a:sample-work');
    assert.equal(ui.id('logs-usage-summary').querySelector('strong').textContent, expected);
    assert.deepEqual(rows().map(row => row.querySelector('.logs-event-meta span').textContent),
      names.map(name => '示例部门 ' + name));
    ui.id('logs-usage-back').click();
    await until(ready);
    assert.equal(query().get('groupBy'), 'work');
    assert.equal(query().get('organization'), department || null);
    assert.ok(!query().has('trace') && !query().has('workRef'));
    assert.equal(ui.id('logs-organization-filter').value, department);
  }
});

test('Token back restores the entire summary query after a request-only search and allocation change', async t => {
  const ui = await openUsage(t);
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-stage', 'worker'));
  await ui.changeUsage(() => ui.input('logs-role', 'worker'));
  await ui.changeUsage(() => ui.input('logs-level', 'info'));
  await ui.changeUsage(() => { ui.input('logs-query', 'original'); ui.submit('logs-filters'); });
  const original = await ui.changeUsage(() => ui.d.querySelector('[data-min-tokens="10000"]').click());
  await ui.changeUsage(() => ui.usageRows()[0].click());
  for (const [id, value] of [['logs-usage-allocation', 'shared'], ['logs-usage-sort', 'recent'],
    ['logs-level', 'warn'], ['logs-role', 'router'], ['logs-usage-stage', 'router']]) {
    await ui.changeUsage(() => ui.input(id, value));
  }
  await ui.changeUsage(() => { ui.input('logs-query', 'request'); ui.submit('logs-filters'); });
  ui.input('logs-query', 'still typing');
  assert.deepEqual(await ui.changeUsage(() => ui.id('logs-usage-back').click()), original);
  assert.equal(ui.id('logs-query').value, 'original');
  assert.equal(ui.id('logs-role').value, 'worker');
  assert.equal(ui.id('logs-level').value, 'info');
  assert.equal(ui.id('logs-usage-allocation').value, '');
  assert.equal(ui.id('logs-usage-sort').value, 'tokens_desc');
  await ui.tick();
  assert.deepEqual(Object.fromEntries(ui.usageRequests().at(-1).query), original);
});

test('Token work drilldown opens a secondary shared request and rechecks its exact membership before export', async t => {
  const { logs, ui, rows, ready } = await openRecordedUsage(t, 'sample-a');
  const binding = { organizationId: 'sample-a', organizationName: '示例部门 a', role: 'worker',
    sessionId: 'shared', historyId: 'shared-history', refs: { workRef: 'primary', relatedWorkRefs: ['sample-work'] } };
  assert.ok(logs.sessionEvent(binding, { seq: 0, type: 'assistant/message', time: 1700000000001, data: {
    turn: 0, step: 0, usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    message: { source: { kind: 'model', provider: 'fixture', model: 'model' } },
  } }, false).inserted);
  ui.input('logs-usage-min-tokens', '4700'); ui.submit('logs-usage-filters');
  await until(ready);
  assert.equal(rows().length, 1);
  assert.match(rows()[0].textContent, /已核实 4,700 Token/);
  rows()[0].click(); await until(ready);
  assert.match(ui.id('logs-usage-summary').textContent, /已核实 4,720 Token.*含 1 次多单共用请求/);
  rows().at(-1).click();
  await until(() => !ui.id('logs-detail-retry').hidden || !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-export').disabled, false, ui.id('logs-detail-status').textContent);
  ui.id('logs-export').click(); await until(() => ui.blobs.length === 1);
  const exported = JSON.parse(await ui.blobs[0].text());
  assert.equal(exported.traceId, 'work:sample-a:primary');
  assert.equal(exported.modelUsage.usage.totalTokens, 20);
  logs.store.linkTurn('shared', 0, { relatedWorkRefs: ['other'] }, exported.traceId, binding.historyId);
  ui.id('logs-export').click(); await until(() => !ui.id('logs-detail-retry').hidden || ui.blobs.length > 1);
  assert.equal(ui.blobs.length, 1);
  assertExportBlocked(ui);
});

test('Token rows distinguish missing and invalid usage even in their shared allocation filter', async t => {
  const { logs, ui, rows, ready } = await openRecordedUsage(t);
  const binding = { organizationId: 'sample-a', organizationName: '示例部门 a', role: 'worker', sessionId: 'old', historyId: 'old-history',
    refs: { workRef: 'old-work' } };
  const message = { role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'sample' } };
  for (const [seq, extra] of [{}, { usage: { totalTokens: -1 } }].entries()) {
    assert.ok(logs.sessionEvent(binding, { seq, type: 'assistant/message', time: 1700000000000 + seq,
      data: { turn: 0, step: seq, message, ...extra } }, false).inserted);
  }
  ui.input('logs-usage-allocation', 'unverified'); await until(ready);
  assert.equal(rows().length, 2);
  const missing = rows().find(row => row.textContent.includes('未提供用量'));
  assert.ok(missing);
  assert.doesNotMatch(missing.textContent, /待核实/);
  assert.match(rows().find(row => row !== missing).textContent, /用量待核实/);
  assert.match(ui.id('logs-usage-summary').textContent, /1 次请求未提供用量.*1 次请求用量待核实/);
  assert.match(ui.id('logs-usage-summary').querySelector('.logs-allocation-totals').textContent, /用量缺失或待核实 2 次/);
});

test('Token groups show the work owner, session history, duplicates and the scope of allocation totals', async t => {
  const { logs, ui, rows, ready } = await openRecordedUsage(t);
  const binding = { organizationId: 'sample-a', organizationName: '示例部门 a', role: 'worker',
    sessionId: 'sample-session', historyId: 'another-history', refs: { workRef: 'sample-work' } };
  const data = { turn: 0, step: 0, usage: { inputTokens: 2, outputTokens: 0, totalTokens: 2 },
    message: { source: { kind: 'model', provider: 'fixture', model: 'model', replayState: { response: { responseId: 'repeat' } } } } };
  for (const seq of [0, 1]) assert.ok(logs.sessionEvent(binding,
    { seq, type: 'assistant/message', time: 1700000000001 + seq, data }, false).inserted);
  ui.input('logs-usage-min-tokens', '2000'); ui.submit('logs-usage-filters'); await until(ready);
  assert.match(rows()[0].textContent, /所属组织.*示例部门 a/);
  assert.match(ui.id('logs-usage-summary').textContent, /按请求去重.*未按高耗阈值筛选/);
  ui.d.querySelector('[data-min-tokens=""]').click(); await until(ready);
  ui.input('logs-usage-group-by', 'session'); await until(ready);
  assert.equal(rows().length, 3);
  assert.match(rows().at(-1).textContent, /历史.*another-history/);
  assert.match(rows().at(-1).textContent, /计入 1 次.*重复 1 次/);
});

test('Token work drilldown rejects relinked requests on open and export', async t => {
  for (const [hash, nextTrace] of [['#logs', 'work:other:sample-work'],
    ['#logs?trace=ticket%3Asample-b%3Asample-task', 'work:sample-a:other-work']]) {
    const { logs, ui, rows, ready } = await openRecordedUsage(t, 'sample-a', hash);
    rows()[0].click();
    await until(ready);
    rows()[0].click();
    await until(() => !ui.id('logs-export').disabled);
    const detail = JSON.parse(ui.id('logs-detail-data').textContent);
    logs.store.relink('ticketId', detail.refs.ticketId, nextTrace, detail.organizationId);
    assert.equal((await logs.detail(detail.id)).traceId, nextTrace);
    for (const button of [ui.id('logs-export'), rows()[0]]) {
      button.click();
      await until(() => !ui.id('logs-detail-retry').hidden || ui.blobs.length);
      assert.equal(ui.blobs.length, 0);
      assert.equal(ui.id('logs-detail-data').textContent, '');
      assert.match(ui.id('logs-detail-status').textContent, /当前流程|当前工单/);
      assertExportBlocked(ui);
    }
  }
});

test('Token navigation preserves the selected sidebar work, pause and threshold but accepts another explicit trace', async t => {
  const { ui, rows, ready } = await openRecordedUsage(t);
  const requests = () => ui.requests.filter(r => r.path === '/api/logs/usage');
  const selected = 'work:sample-a:sample-work';
  ui.d.querySelector(`[data-pick-trace="${selected}"]`).click(); await until(ready);
  ui.input('logs-usage-min-tokens', '2000'); ui.submit('logs-usage-filters'); await until(ready);
  const before = requests().length;
  await ui.go(''); await ui.go('#logs'); await until(ready);
  assert.equal(requests().length, before + 1);
  assert.equal(requests().at(-1).query.get('trace'), selected);
  assert.equal(requests().at(-1).query.get('minTokens'), '2000');
  ui.id('logs-toggle-refresh').click();
  await ui.go(''); await ui.go('#logs'); await until(ready);
  assert.equal(requests().length, before + 1);
  assert.equal(rows().length, 1);
  await ui.go(''); await ui.go('#logs?trace=work%3Asample-b%3Asample-work'); await until(ready);
  assert.equal(requests().at(-1).query.get('trace'), 'work:sample-b:sample-work');
  assert.equal(rows().length, 0);
  ui.id('logs-clear-trace').click(); await until(ready);
  assert.equal(requests().at(-1).query.has('trace'), false);
});

test('Token work drilldown intersects the active ticket trace with the work in the real store', async t => {
  const trace = 'ticket:sample-b:sample-task';
  const { ui, rows, ready } = await openRecordedUsage(t, 'sample-a', '#logs?trace=' + encodeURIComponent(trace));
  const checkScope = (group, workRef) => {
    const query = ui.requests.filter(r => r.path === '/api/logs/usage').at(-1).query;
    assert.equal(ui.id('logs-error').hidden, true);
    assert.equal(ui.id('logs-trace-filter').hidden, false);
    assert.ok(ui.id('logs-trace-label').textContent.includes(trace));
    assert.equal(ui.id('logs-usage-summary').querySelector('strong').textContent, '已核实 1,700 Token');
    assert.equal(rows().length, 1);
    assert.match(rows()[0].textContent, /示例部门 b.*已核实 1,700 Token/);
    assert.equal(query.get('groupBy'), group);
    assert.deepEqual(query.getAll('trace'), [trace]);
    assert.equal(query.get('workRef'), workRef);
    assert.equal(query.has('organization'), false);
  };
  checkScope('work', null);
  rows()[0].click();
  await until(ready);
  checkScope('request', 'sample-work');
  await ui.tick();
  checkScope('request', 'sample-work');
  rows()[0].click();
  await until(() => !ui.id('logs-export').disabled);
  ui.id('logs-export').click();
  await until(() => ui.blobs.length === 1);
  const exported = JSON.parse(await ui.blobs[0].text());
  assert.equal(exported.traceId, 'work:sample-a:sample-work');
  assert.equal(`ticket:${exported.organizationId}:${exported.refs.ticketId}`, trace);
  ui.id('logs-usage-back').click();
  await until(ready);
  checkScope('work', null);
});

test('Token controls read real in-memory log groups, isolate same-named tickets and handle empty SQL breakdowns', async t => {
  const { logs, ui, rows, ready } = await openRecordedUsage(t);
  assert.equal(rows().length, 2);
  assert.match(ui.id('logs-usage-summary').textContent, /已核实 4,700 Token/);
  for (const name of ['work', 'ticket', 'session', 'step']) {
    if (name !== 'work') ui.input('logs-usage-group-by', name);
    await until(() => ready() && rows().length === 2, name + ' groups');
    assert.match(rows()[0].textContent, /已核实 3,000 Token/);
    rows()[0].click();
    await until(() => ready() && rows().length === 1, name + ' request');
    assert.match(ui.id('logs-usage-summary').textContent, /已核实 3,000 Token/);
    assert.match(rows()[0].textContent, /示例部门 a.*耗时 1\.5s/);
    rows()[0].click();
    await until(() => !ui.id('logs-export').disabled);
    assert.match(ui.id('logs-readable').textContent, /已核实 3,000 Token.*耗时 1\.5s.*示例内容 a/);
    assert.match(ui.id('logs-readable').textContent, /用量.*inputTokens2500.*outputTokens200/);
    ui.id('logs-usage-back').click();
    await until(() => ready() && rows().length === 2);
  }
  ui.d.querySelector('[data-min-tokens="10000"]').click();
  await until(() => ready() && !ui.id('logs-empty').hidden, 'no matching requests');
  assert.equal(ui.id('logs-error').hidden, true);
  assert.equal(rows().length, 0);
  assert.match(ui.id('logs-usage-summary').textContent, /已核实 0 Token/);
  const empty = (await logs.usage({ groupBy: 'step', minTokens: '10000' })).summary;
  if (empty.verifiedInputTokens === null) assert.match(ui.id('logs-usage-summary').textContent, /输入 —/);
});

test('Token filter and row styles wrap, with two columns and full-width presets on mobile', t => {
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const d = window.document;
  const style = d.createElement('style');
  style.textContent = readFileSync(new URL('operation-logs.css', publicRoot), 'utf8');
  d.head.append(style);
  const get = selector => window.getComputedStyle(d.querySelector(selector));
  d.getElementById('operation-logs-page').hidden = false;
  d.getElementById('logs-mode-switch').hidden = false;
  d.getElementById('logs-usage-filters').hidden = false;
  // Some engines use flex-start for buttons, collapsing an empty bar to zero width.
  const button = d.createElement('button'), bar = d.createElement('span');
  button.className = 'logs-event logs-usage-row';
  bar.className = 'logs-usage-bar';
  button.append(bar);
  d.getElementById('logs-list').append(button);
  assert.equal(get('.logs-usage-row').alignItems, 'stretch');
  assert.equal(get('.logs-usage-bar').width, '100%');
  for (const selector of ['.logs-controls-row', '.logs-mode-switch', '.logs-usage-filters', '.logs-usage-presets']) {
    assert.equal(get(selector).flexWrap, 'wrap', selector);
  }
  const mobile = d.createElement('style');
  mobile.textContent = [...style.sheet.cssRules].filter(rule => /^\(max-width:\s*(720|380)px\)$/.test(rule.conditionText))
    .flatMap(rule => [...rule.cssRules].map(child => child.cssText)).join('\n');
  d.head.append(mobile);
  for (const selector of ['.logs-mode-switch', '.logs-usage-filters']) {
    assert.equal(get(selector).display, 'grid');
    assert.equal(get(selector).gridTemplateColumns.replaceAll(' ', ''), 'repeat(2,minmax(0,1fr))');
  }
  assert.equal(get('.logs-usage-presets').gridColumn.replaceAll(' ', ''), '1/-1');
  assert.equal(get('#logs-usage-min-tokens').width, '100%');
});

test('Token organization changes through either control leave the group and restore its filters in both directions', async t => {
  const organizations = [{ id: 'sample-a', name: '示例甲' }, { id: 'sample-b', name: '示例乙' }];
  const ui = await openUsage(t, { hash: '#logs?trace=sample-flow', rows: [sampleWorkEvent(3, { traceId: 'sample-flow' })], organizations, pipeline: organizations,
    reply(query) {
      const group = query.get('groupBy');
      const items = organizations.filter(org => !query.has('organization') || query.get('organization') === org.id)
        .map(org => usageItem(3, { key: org.id, organizationName: org.name,
          organizationId: group === 'work' ? 'sample-executor' : org.id, workOrganizationId: org.id }));
      return { items };
    },
  });
  await ui.enterUsage();
  const select = id => ui.input('logs-organization-filter', id);
  const rail = id => ui.id('logs-handoff-rail').querySelector('[data-pipeline-org="' + id + '"]').click();
  const groupControl = ui.id('logs-usage-group-by');
  const summary = { trace: 'sample-flow', limit: '50', sort: 'tokens_desc', minTokens: '10000' };
  await ui.changeUsage(() => ui.d.querySelector('[data-min-tokens="10000"]').click());
  for (const [group, change] of [['session', select], ['ticket', rail], ['step', select], ['work', rail]]) {
    if (groupControl.value !== group) await ui.changeUsage(() => ui.input(groupControl.id, group));
    const first = await ui.changeUsage(() => ui.usageRows()[0].click());
    assert.equal(first.organization, group === 'work' ? undefined : 'sample-a', group);
    assert.equal(first.trace, summary.trace);
    assert.equal(first.groupBy, 'request');
    assert.equal(ui.id('logs-usage-drill').hidden, false);
    ui.usageRows()[0].click();
    await until(() => !ui.id('logs-export').disabled);
    const second = await ui.changeUsage(() => change('sample-b'));
    assert.deepEqual(second, { ...summary, groupBy: group, organization: 'sample-b' }, group);
    assert.equal(ui.id('logs-usage-drill').hidden, true);
    assert.equal(ui.id('logs-body').classList.contains('has-detail'), false);
    assert.equal(ui.id('logs-organization-filter').value, 'sample-b');
    assert.deepEqual(ui.usageRows().map(row => row.dataset.usageKey), ['sample-b']);
    const scoped = await ui.changeUsage(() => ui.usageRows()[0].click());
    assert.equal(scoped.organization, 'sample-b');
    assert.equal(scoped.trace, summary.trace);
    assert.equal(scoped.groupBy, 'request');
    const all = await ui.changeUsage(() => change(''));
    assert.deepEqual(all, { ...summary, groupBy: group }, group);
    assert.equal(ui.id('logs-usage-drill').hidden, true);
    assert.equal(ui.id('logs-organization-filter').value, '');
    assert.deepEqual(ui.usageRows().map(row => row.dataset.usageKey), ['sample-a', 'sample-b']);
  }
  // The global selector still says "all" while the group narrows its own requests.
  await ui.changeUsage(() => ui.usageRows()[0].click());
  assert.equal(ui.id('logs-organization-filter').value, '');
  assert.deepEqual(await ui.changeUsage(() => rail('')), { ...summary, groupBy: 'work' });
  assert.equal(ui.id('logs-usage-drill').hidden, true);
});

test('Token groups with incomplete keys only offer their original record, even with a department selected', async t => {
  const incomplete = {
    work: [{ workRef: null }, { workOrganizationId: null }, { workRef: '   ' }, { workOrganizationId: 'a:b' },
      { workRef: 'x'.repeat(500) }],
    ticket: [{ organizationId: null }, { ticketId: null }, { ticketId: '[REDACTED]' }],
    session: [{ organizationId: null }, { sessionId: null }, { historyId: null }],
    step: [{ organizationId: null }, { sessionId: null }, { historyId: null }, { turn: null }, { step: null },
      { turn: -1 }, { step: 1.5 }],
  };
  const ui = await openUsage(t, { rows: Array.from({ length: 7 }, (_, index) => event(index + 1)),
    reply(query) {
      const cases = incomplete[query.get('groupBy')];
      if (!cases) return {};
      return { items: [...cases.map((changes, i) => usageItem(i + 1, changes)), usageItem(8, { ...cases[0], latestId: null })] };
    },
  });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-organization-filter', 'sample'));
  for (const [group, cases] of Object.entries(incomplete)) {
    if (group !== 'work') await ui.changeUsage(() => ui.input('logs-usage-group-by', group));
    const before = ui.usageRequests().length;
    assert.equal(ui.usageRows().length, cases.length + 1);
    for (let i = 0; i <= cases.length; i++) {
      const button = ui.usageRows()[i];
      assert.match(button.textContent, /无法单独展开请求/, group + ' ' + i);
      assert.doesNotMatch(button.textContent, /查看请求/);
      assert.equal(button.disabled, i === cases.length);
      assert.equal(button.querySelector('.logs-usage-action').textContent, button.disabled ? '暂无原始记录' : '查看原始记录');
      button.click();
      if (!button.disabled) {
        await until(() => !ui.id('logs-export').disabled);
        assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, i + 1);
        ui.id('logs-close-detail').click();
      }
      assert.equal(ui.usageRequests().length, before);
      assert.equal(ui.id('logs-usage-drill').hidden, true);
    }
  }
});

test('Token groups missing history never query all histories, but their recorded event remains accessible', async t => {
  const items = [
    usageItem(3, { historyId: null }), usageItem(2, { historyId: '   ' }), usageItem(1),
  ];
  const ui = await openUsage(t, { rows: [event(3), event(2), event(1)], reply: () => ({ items }) });
  await ui.enterUsage();
  for (const group of ['session', 'step']) {
    await ui.changeUsage(() => ui.input('logs-usage-group-by', group));
    const before = ui.usageRequests().length;
    for (const [index, id] of [[0, '3'], [1, '2']]) {
      const button = ui.usageRows()[index];
      assert.match(button.textContent, /缺少会话历史标识，无法单独展开请求/);
      assert.doesNotMatch(button.textContent, /查看请求/);
      assert.equal(button.querySelector('.logs-usage-action').textContent, '查看原始记录');
      button.click();
      await until(() => !ui.id('logs-export').disabled);
      assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, Number(id));
      assert.equal(ui.id('logs-next-detail').disabled, index === 1);
      assert.equal(ui.usageRequests().length, before);
      assert.equal(ui.id('logs-usage-drill').hidden, true);
      ui.id('logs-close-detail').click();
    }
    const request = await ui.changeUsage(() => ui.usageRows()[2].click());
    assert.equal(request.historyId, 'sample/history');
    await ui.changeUsage(() => ui.id('logs-usage-back').click());
  }
  items[0] = usageItem(3, { historyId: null, latestId: null });
  await ui.changeUsage(() => ui.id('logs-refresh').click());
  assert.equal(ui.usageRows()[0].disabled, true);
  assert.match(ui.usageRows()[0].textContent, /缺少会话历史标识/);
});

test('Token partial labels separate unavailable and unverified requests and disclose shared usage on both levels', async t => {
  const partial = (id, missingRequests, unverifiedRequests) => usageItem(id, {
    usageStatus: 'partial', complete: false, missingRequests, unverifiedRequests,
  });
  const items = [partial(4, 1, 0), partial(3, 0, 1), partial(2, 1, 1), usageItem(1, { sharedRequests: 3 })];
  const ui = await openUsage(t, { reply: () => ({ items }) });
  await ui.enterUsage();
  assert.deepEqual(ui.usageRows().slice(0, 3).map(row => row.querySelector('.logs-usage-amounts strong').textContent), [
    '已核实 12,000 Token · 部分请求未提供用量', '已核实 12,000 Token · 部分请求用量待核实',
    '已核实 12,000 Token · 部分请求缺失或待核实',
  ]);
  assert.match(ui.usageRows()[3].textContent, /含 3 次多单共用请求/);
  assert.doesNotMatch(ui.usageRows()[0].textContent, /多单共用/);
  assert.match(ui.id('logs-usage-summary').textContent, /含 2 次多单共用请求/);
  await ui.changeUsage(() => ui.usageRows()[3].click());
  assert.match(ui.id('logs-usage-summary').textContent, /含 2 次多单共用请求.*工单汇总/);
  assert.match(ui.usageRows()[3].textContent, /含 3 次多单共用请求/);
});

test('Token manual and automatic refresh synchronize trace departments, open details and navigation without losing focus', async t => {
  const pipeline = [{ id: 'sample-a', name: '示例甲', state: 'running', keyCount: 1 }];
  let items = [usageItem(3)];
  const rows = [4, 3, 2].map(id => sampleWorkEvent(id, { traceId: 'sample-flow' }));
  const ui = await openUsage(t, { rows, hash: '#logs?trace=sample-flow', pipeline, reply: () => ({ items }) });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.usageRows()[0].click());
  ui.usageRows()[0].click();
  await until(() => !ui.id('logs-export').disabled);
  const prev = ui.id('logs-prev-detail'), next = ui.id('logs-next-detail'), raw = ui.id('logs-detail-raw');
  const rail = () => [...ui.id('logs-handoff-rail').querySelectorAll('[data-pipeline-org]')].map(button => button.dataset.pipelineOrg);
  assert.ok(prev.disabled && next.disabled);
  raw.open = true;
  pipeline.unshift({ id: 'sample-b', name: '示例乙', keyCount: 2 });
  items = [usageItem(4), usageItem(3)];
  ui.backend.details.get(3).modelUsage = { usageStatus: 'missing', durationMs: 250 };
  const before = ui.listRequests().length;
  await ui.changeUsage(() => ui.id('logs-refresh').click());
  assert.equal(ui.listRequests().length, before + 1);
  assert.deepEqual(rail(), ['', 'sample-b', 'sample-a']);
  assert.equal(prev.disabled, false);
  assert.equal(next.disabled, true);
  assert.match(ui.id('logs-readable').textContent, /未提供用量耗时 250ms/);
  assert.equal(raw.open, true);
  const input = ui.id('logs-usage-min-tokens');
  input.focus();
  items = [usageItem(3), usageItem(2)];
  pipeline.shift();
  pipeline[0].state = 'done';
  ui.backend.details.get(3).modelUsage = { usageStatus: 'verified', usage: usageItem(3).usage, durationMs: 1100 };
  await ui.tick();
  assert.deepEqual(rail(), ['', 'sample-a']);
  assert.ok(ui.id('logs-handoff-rail').querySelector('.logs-dp-icon.done'));
  assert.equal(prev.disabled, true);
  assert.equal(next.disabled, false);
  assert.equal(ui.d.activeElement, input);
  assert.equal(raw.open, true);
  assert.match(ui.id('logs-readable').textContent, /已核实 12,000 Token耗时 1\.1s/);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), ui.backend.details.get(3));
  assert.equal(ui.id('logs-usage-drill').hidden, false);
  const unchanged = ui.id('logs-readable').firstElementChild;
  await ui.tick();
  assert.equal(ui.id('logs-readable').firstElementChild, unchanged);
  next.click();
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, 2);
  items = [usageItem(4)];
  await ui.tick();
  assert.ok(prev.disabled && next.disabled);
  assert.equal(ui.id('logs-list').querySelector('[aria-current]'), null);
  assertNoLogDetail(ui);
});

test('Token refreshes during an initial detail read coalesce into one fresh read of the open request', async t => {
  const ui = await openUsage(t, { rows: [event(3, { event: 'assistant/message' })] });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-group-by', 'request'));
  const respond = ui.backend.hook;
  const initial = Promise.withResolvers();
  const reads = () => ui.requests.filter(r => r.path === '/api/logs/3').length;
  ui.backend.hook = request => request.path === '/api/logs/3' && reads() === 1 ? initial.promise : respond(request);
  ui.usageRows()[0].click();
  await until(() => reads() === 1);
  const first = Response.json(ui.backend.details.get(3));
  ui.backend.details.get(3).modelUsage = { usageStatus: 'verified', usage: usageItem(3).usage, durationMs: 860 };
  await ui.changeUsage(() => ui.id('logs-refresh').click());
  const before = ui.usageRequests().length;
  await ui.tick();
  assert.equal(ui.usageRequests().length, before + 1);
  assert.equal(reads(), 1);
  assert.equal(ui.id('logs-export').disabled, true);
  initial.resolve(first);
  await until(() => ui.id('logs-readable').textContent.includes('耗时 860ms'), 'queued detail refresh');
  assert.equal(ui.id('logs-export').disabled, false);
  assert.equal(reads(), 2);
  assert.match(ui.id('logs-readable').textContent, /已核实 12,000 Token耗时 860ms/);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), ui.backend.details.get(3));
  assert.equal(ui.usageRows()[0].getAttribute('aria-current'), 'true');
});

test('a queued Token detail refresh survives loading more requests with the same filters', async t => {
  const ui = await openUsage(t, { rows: [sampleWorkEvent(3, { event: 'assistant/message' }), sampleWorkEvent(2)],
    reply: query => query.has('cursor') ? { items: [usageItem(2)] } : { nextCursor: 'page-2' },
  });
  await ui.enterUsage();
  const scope = await ui.changeUsage(() => ui.usageRows()[0].click());
  const respond = ui.backend.hook;
  const initial = Promise.withResolvers(), queued = Promise.withResolvers();
  let reads = 0;
  ui.backend.hook = request => request.path === '/api/logs/3'
    ? (++reads === 1 ? initial.promise : queued.promise) : respond(request);
  ui.usageRows()[0].click();
  await ui.changeUsage(() => ui.id('logs-refresh').click());
  assert.equal(reads, 1);
  const old = ui.backend.details.get(3);
  initial.resolve(Response.json(old));
  await until(() => reads === 2, 'queued detail read started');
  assert.deepEqual(await ui.changeUsage(() => ui.id('logs-more').click()), { ...scope, cursor: 'page-2' });
  assert.deepEqual(ui.usageRows().map(row => row.dataset.logId), ['3', '2']);
  const current = { ...old, modelUsage: { usageStatus: 'verified', usage: usageItem(3).usage, durationMs: 620 } };
  queued.resolve(Response.json(current));
  await until(() => ui.id('logs-readable').textContent.includes('耗时 620ms'), 'detail updated after pagination');
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), current);
  assert.equal(reads, 2);
  assert.equal(ui.usageRows()[0].getAttribute('aria-current'), 'true');
  assert.equal(ui.id('logs-next-detail').disabled, false);
});

test('a queued Token detail read finishing last cannot undo a newer refresh of the same record', async t => {
  const ui = await openUsage(t, { rows: [event(3, { event: 'assistant/message' })] });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-group-by', 'request'));
  const respond = ui.backend.hook;
  const initial = Promise.withResolvers(), queued = Promise.withResolvers(), nextPage = Promise.withResolvers();
  let reads = 0, holdPage = false;
  ui.backend.hook = async request => {
    if (request.path === '/api/logs/3') {
      reads++;
      if (reads === 1) return initial.promise;
      if (reads === 2) return queued.promise;
    }
    if (holdPage && request.path === '/api/logs/usage') await nextPage.promise;
    return respond(request);
  };
  ui.usageRows()[0].click();
  await ui.changeUsage(() => ui.id('logs-refresh').click());
  holdPage = true;
  ui.id('logs-refresh').click();
  assert.equal(ui.id('logs-list').getAttribute('aria-busy'), 'true');
  const old = ui.backend.details.get(3);
  initial.resolve(Response.json(old));
  await until(() => reads === 2);
  const current = { ...old, modelUsage: { usageStatus: 'missing', durationMs: 560 } };
  ui.backend.details.set(3, current);
  nextPage.resolve();
  await until(() => ui.id('logs-list').getAttribute('aria-busy') === 'false');
  assert.equal(reads, 3);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), current);
  queued.resolve(Response.json(old));
  await delay(20);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), current);
});

test('a pending Token detail refresh does not follow the user to a different record', async t => {
  const ui = await openUsage(t, { rows: [event(3), event(2)], reply: () => ({ items: [usageItem(3), usageItem(2)] }) });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-group-by', 'request'));
  const respond = ui.backend.hook;
  const initial = Promise.withResolvers();
  ui.backend.hook = request => request.path === '/api/logs/3' ? initial.promise : respond(request);
  ui.usageRows()[0].click();
  await ui.changeUsage(() => ui.id('logs-refresh').click());
  ui.usageRows()[1].click();
  await until(() => !ui.id('logs-export').disabled);
  initial.resolve(Response.json(ui.backend.details.get(3)));
  await delay(20);
  assert.deepEqual(ui.requests.map(r => r.path).filter(path => /^\/api\/logs\/\d+$/.test(path)), ['/api/logs/3', '/api/logs/2']);
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), ui.backend.details.get(2));
});

test('late Token detail refresh cannot replace a different selection or an organization change', async t => {
  const ui = await openUsage(t, { rows: [sampleWorkEvent(3), sampleWorkEvent(2)], reply: () => ({ items: [usageItem(3), usageItem(2)] }) });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.usageRows()[0].click());
  ui.usageRows()[0].click();
  await until(() => !ui.id('logs-export').disabled);
  const respond = ui.backend.hook;
  let release;
  ui.backend.hook = request => request.path === '/api/logs/3' ? new Promise(resolve => { release = resolve; }) : respond(request);
  ui.id('logs-refresh').click();
  await until(() => release);
  ui.usageRows()[1].click();
  await until(() => !ui.id('logs-export').disabled);
  release(Response.json({ ...ui.backend.details.get(3), title: '旧记录' }));
  await until(() => ui.id('logs-list').getAttribute('aria-busy') === 'false');
  assert.deepEqual(JSON.parse(ui.id('logs-detail-data').textContent), ui.backend.details.get(2));
  assert.equal(ui.usageRows()[1].getAttribute('aria-current'), 'true');
  release = undefined;
  ui.backend.hook = request => request.path === '/api/logs/2' ? new Promise(resolve => { release = resolve; }) : respond(request);
  ui.id('logs-refresh').click();
  await until(() => release);
  const query = await ui.changeUsage(() => ui.input('logs-organization-filter', 'sample'));
  assert.equal(query.groupBy, 'work');
  release(Response.json(ui.backend.details.get(2)));
  await delay(20);
  assert.equal(ui.id('logs-body').classList.contains('has-detail'), false);
  assert.equal(ui.id('logs-detail-data').textContent, '');
  assert.equal(ui.id('logs-usage-scope').textContent, '');
});

test('a trace-filtered Token refresh clears details that moved to another task', async t => {
  const traceId = 'work:root:A';
  const ui = await openUsage(t, { hash: '#logs?trace=' + encodeURIComponent(traceId), rows: [event(3, { traceId })] });
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-group-by', 'request'));
  ui.usageRows()[0].click();
  await until(() => !ui.id('logs-export').disabled);
  ui.backend.details.get(3).traceId = 'work:root:B';
  await ui.changeUsage(() => ui.id('logs-refresh').click());
  assert.equal(ui.id('logs-detail-data').textContent, '');
  assert.equal(ui.id('logs-readable').textContent, '');
  assert.match(ui.id('logs-detail-status').textContent, /当前流程/);
  assertExportBlocked(ui);
});

test('Token refresh marks a stale detail after a failed read and clears the warning on recovery', async t => {
  const ui = await openUsage(t);
  await ui.enterUsage();
  await ui.changeUsage(() => ui.input('logs-usage-group-by', 'request'));
  ui.usageRows()[0].click();
  await until(() => !ui.id('logs-export').disabled);
  const respond = ui.backend.hook;
  const original = ui.id('logs-detail-data').textContent;
  ui.backend.hook = request => request.path === '/api/logs/3' ?
    Response.json({ error: '无法读取详情' }, { status: 503 }) : respond(request);
  await ui.tick();
  assert.equal(ui.id('logs-detail-data').textContent, original);
  assert.match(ui.id('logs-detail-status').textContent, /详情更新失败.*上次读取/);
  assert.equal(ui.id('logs-detail-retry').hidden, false);
  assert.equal(ui.id('logs-error').hidden, true);
  assertExportBlocked(ui);
  ui.backend.hook = respond;
  await ui.tick();
  assert.equal(ui.id('logs-detail-status').hidden, true);
  assert.equal(ui.id('logs-detail-retry').hidden, true);
  assert.equal(ui.id('logs-detail-data').textContent, original);
  ui.id('logs-export').click();
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), JSON.parse(original));
});

const timelineTime = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const sampleTraces = [
  { traceId: 'sample-late', latestAt: timelineTime(95), status: 'done', title: '已完成的任务' },
  { traceId: 'sample-early', latestAt: timelineTime(10), status: 'running', title: '先开始的任务' },
  { traceId: 'sample:测试+&/?', latestAt: timelineTime(90), status: 'running', title: '近期任务' },
];
function timelineFixture(traceId) {
  const segment = (kind, label, start, end, fields = {}) => ({
    id: kind, kind, label, role: 'router', startedAt: timelineTime(start), endedAt: timelineTime(end),
    durationMs: (end - start) * 1000, stepCount: 2, toolCallCount: 1, modelMs: 320, toolMs: 80,
    verifiedTotalTokens: 135, missingUsageRequests: 0, errorCount: 0, recoveredErrorCount: 0, active: false,
    milestones: [], errors: [], ...fields,
  });
  const lane = { id: 'first', organizationId: 'sample-a', organizationName: '示例甲', depth: 0, parentLaneId: null,
    status: 'waiting', startedAt: timelineTime(0), endedAt: null, durationMs: 83050, lastActivityAt: timelineTime(90),
    currentAction: '正在等另一部门回复', errorCount: 2, recoveredErrorCount: 1, verifiedTotalTokens: 510, verifiedRequests: 3 };
  return {
    traceId, title: '示例执行过程', status: 'running', startedAt: timelineTime(0), updatedAt: timelineTime(98),
    nowAt: timelineTime(100), totalDurationMs: 100000, coverage,
    health: { code: 'active', label: '正常推进中', reason: '最近有新进展', lastActivityAt: timelineTime(98),
      idleMs: 2000, activeLaneCount: 2, parallelPeak: 3, openCommand: null,
      errorCount: 3, recoveredErrorCount: 2, unresolvedErrorCount: 1 },
    breakdown: { modelMs: 12000, toolMs: 24000, handoffMs: 4000, verifiedTotalTokens: 1234567,
      verifiedRequests: 11, missingUsageRequests: 1 },
    lanes: [
      { ...lane, segments: [
        segment('intake', '接单理解', 0, 1), segment('route', '分派决策', 1, 20, {
          summary: '委托另一部门核对', milestones: [{ id: 1, at: timelineTime(4), kind: 'handoff', label: '提交核对' }],
          errorCount: 2, recoveredErrorCount: 1,
          errors: [{ id: 2, at: timelineTime(5), summary: '第一次未成功', recovered: true },
            { id: 3, at: timelineTime(16), summary: '仍需处理', recovered: false }],
        }), segment('wait_children', '等待下级', 20, 95), segment('review', '结果审核', 95, 100),
      ] },
      { ...lane, id: 'second', organizationId: 'sample-b', organizationName: '示例乙', depth: 1, parentLaneId: 'first',
        status: 'running', errorCount: 1, currentAction: '正在核对文件', segments: [
          segment('work', '动手执行', 20, 100, { role: 'worker', active: true, endedAt: null,
            durationMs: 71234, verifiedTotalTokens: 312, missingUsageRequests: 2 }),
        ] },
    ],
    handoffs: [
      { id: 'out', kind: 'dispatch', fromLaneId: 'first', toLaneId: 'second', at: timelineTime(20), label: '并行派发' },
      { id: 'back', kind: 'return', fromLaneId: 'second', toLaneId: 'first', at: timelineTime(95), label: '交回结果' },
    ],
  };
}
async function openTimeline(t, { traces = sampleTraces, reply = timelineFixture, hash,
  rows = [1, 2, 3].map(id => event(id, { traceId: sampleTraces[2].traceId })) } = {}) {
  const ui = await open(t, { hash, rows, async hook({ path, query }) {
    if (path === '/api/logs') return Response.json({
      items: [rows[0]], total: 1, nextCursor: null, foldedCount: 2, supportsModes: true, traces, coverage,
      pipeline: query.has('trace') ? [{ id: 'sample-a', name: '示例甲', keyCount: 1 }] : [],
    });
    if (path !== '/api/logs/timeline') return;
    const value = await reply(query.get('trace'));
    return value instanceof Response ? value : Response.json(value);
  } });
  const view = ui.id('logs-timeline'), tab = ui.d.querySelector('[data-mode="timeline"]');
  const requests = () => ui.requests.filter(request => request.path === '/api/logs/timeline');
  const ready = () => !view.hidden && view.getAttribute('aria-busy') === 'false';
  await until(() => !ui.id('logs-mode-switch').hidden && ui.id('logs-list').getAttribute('aria-busy') === 'false');
  return { ...ui, view, tab, timelineRequests: requests, ready, enter: async () => {
    tab.click();
    await until(ready, 'timeline loaded');
    assert.equal(ui.id('logs-error').hidden, true, ui.id('logs-error-message').textContent);
  } };
}

test('执行图 stays in the dock, selects the newest running task and never mutates the status row or right rail', async t => {
  const ui = await openTimeline(t);
  const headers = ['#app-right-rail', '.logs-status-bar'].map(selector => ui.d.querySelector(selector));
  const original = headers.map(element => element.outerHTML);
  const changes = [], observer = new ui.w.MutationObserver(records => changes.push(...records));
  for (const element of headers) observer.observe(element, { subtree: true, attributes: true, characterData: true, childList: true });
  assert.ok(ui.tab.closest('.logs-controls-dock .logs-mode-group'));
  assert.equal(ui.tab.textContent, '执行图');
  assert.equal(ui.d.querySelector('[data-log-mode="key"]').getAttribute('aria-pressed'), 'true');
  assert.equal(ui.id('logs-open-timeline').hidden, true);
  assert.equal(ui.timelineRequests().length, 0);
  await ui.enter();
  assert.equal(ui.tab.getAttribute('aria-pressed'), 'true');
  assert.equal(ui.id('logs-list').hidden, true);
  assert.equal(ui.id('logs-noise-fold').hidden, true);
  assert.equal(ui.d.querySelector('[data-pick-trace][aria-current]').dataset.pickTrace, sampleTraces[2].traceId);
  assert.equal(ui.timelineRequests()[0].method, 'GET');
  assert.deepEqual(Object.fromEntries(ui.timelineRequests()[0].query), { trace: sampleTraces[2].traceId });
  ui.view.querySelector('[data-zoom="in"]').click();
  await ui.tick();
  assert.deepEqual(headers.map(element => element.outerHTML), original);
  observer.disconnect();
  assert.equal(changes.length, 0);
  ui.d.querySelector('[data-pick-trace=""]').click();
  await until(() => ui.view.hidden && ui.listRequests().at(-1).query.get('mode') === 'key');
  assert.equal(ui.listRequests().at(-1).query.has('trace'), false);
});

test('执行图 handles an empty picker, then uses the newest task even when no department is running', async t => {
  const traces = [], ui = await openTimeline(t, { traces });
  await ui.enter();
  assert.equal(ui.timelineRequests().length, 0);
  assert.match(ui.id('logs-tl-message').textContent, /选一条任务.*并行时间轴.*受阻/);
  assert.equal(ui.id('logs-tl-scroll').hidden, true);
  traces.push({ ...sampleTraces[1], status: 'done' }, sampleTraces[0]);
  await ui.tick();
  assert.equal(ui.timelineRequests()[0].query.get('trace'), 'sample-late');
  assert.equal(ui.id('logs-tl-message').hidden, true);
  ui.id('logs-clear-trace').click();
  await until(() => ui.view.hidden);
  await ui.enter();
  assert.equal(ui.timelineRequests().at(-1).query.get('trace'), 'sample-late');
});

test('执行图 trace links match the store on decoded characters, parameter count and UTF-16 length', async t => {
  const logs = new OperationLogs({}, { dataFile: ':memory:' });
  await logs.start();
  t.after(() => logs.close());
  const { w } = await openTimeline(t);
  const limit = '🚀'.repeat(250);
  const valid = ['trace=x', 'trace=' + encodeURIComponent(sampleTraces[2].traceId), 'trace=' + limit];
  const invalid = ['', 'trace', 'trace=', 'other=x', 'trace=x&trace=y', 'trace=x&limit=1', 'trace=a+b',
    'trace=%20a', 'trace=a%20b', 'trace=a%20', 'trace=a%C2%A0b', 'trace=a%E3%80%80b',
    'trace=a%00b', 'trace=a%09b', 'trace=a%0Ab', 'trace=a%1Fb', 'trace=a%7Fb', 'trace=a%EF%BF%BDb',
    'trace=%ff', 'trace=' + limit + 'x'];
  for (const query of [...valid, ...invalid]) {
    const accepted = valid.includes(query);
    // An empty archive returns 404 only after the trace passes validation.
    await assert.rejects(logs.timeline(new URLSearchParams(query)), { status: accepted ? 404 : 400 }, query);
    assert.equal(w.operationLogsUI.isRoute('#logs?' + query), accepted, query);
  }
});

test('执行图 skips invalid trace IDs on entry, refresh and manual selection', async t => {
  const traces = ['sample:测试 &/?', 'bad\u001f', 'bad\u007f', 'bad\ufffd', 'x'.repeat(501)]
    .map(traceId => ({ ...sampleTraces[2], traceId }));
  const ui = await openTimeline(t, { traces });
  await ui.enter();
  assert.equal(ui.timelineRequests().length, 0);
  const traceId = 'x'.repeat(500);
  traces.push({ ...sampleTraces[0], traceId });
  await ui.tick();
  assert.deepEqual(ui.timelineRequests().map(r => r.query.get('trace')), [traceId]);
  const cards = ui.id('logs-trace-list').querySelectorAll('[data-pick-trace]');
  for (const card of cards) {
    if (card.dataset.pickTrace && card.dataset.pickTrace !== traceId) card.click();
  }
  await until(ui.ready);
  assert.equal(ui.timelineRequests().length, 1);
  assert.equal(ui.d.querySelector('[data-pick-trace][aria-current]').dataset.pickTrace, traceId);
});

test('看执行图 enters from either task header and keeps the selected task when switching back', async t => {
  const ui = await openTimeline(t, { hash: '#logs?trace=sample-early' });
  const button = ui.id('logs-open-timeline');
  assert.ok(button.closest('.logs-list-heading'));
  for (const mode of ['key', 'all']) {
    ui.d.querySelector('[data-log-mode="' + mode + '"]').click();
    await until(() => !button.hidden && !ui.id('logs-handoff-rail').hidden);
    assert.equal(button.textContent, '看执行图');
    button.click();
    await until(ui.ready);
    assert.equal(ui.timelineRequests().at(-1).query.get('trace'), 'sample-early');
    assert.equal(ui.id('logs-handoff-rail').hidden, true);
    assert.equal(button.hidden, true);
  }
  ui.d.querySelector('[data-log-mode="milestones"]').click();
  await until(() => !ui.id('logs-handoff-rail').hidden);
  assert.equal(button.hidden, true);
  assert.equal(ui.listRequests().at(-1).query.get('trace'), 'sample-early');
});

test('执行图 diagnosis uses server labels, elapsed time, verified figures and only the measured breakdown', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  const card = ui.id('logs-tl-health');
  assert.match(card.textContent, /正常推进中.*最近有新进展.*1分40秒.*同时 3 个部门/);
  assert.match(card.textContent, /模型思考 30% · 工具执行 60% · 交接等待 10%/);
  assert.match(card.textContent, /已核实 1,234,567 Token.*1 次请求未提供用量.*2 处已恢复 · 1 处未恢复/);
  for (const [code, label] of [['long_command', '慢命令执行中'], ['attention', '等待响应中'], ['stalled', '疑似停滞'],
    ['completed', '已完成'], ['failed', '执行失败'], ['stopped', '已停止']]) {
    data.health.code = code;
    data.health.label = label;
    data.health.openCommand = code === 'long_command' ? { organizationName: '示例甲', summary: '编译文件', elapsedMs: 65000 } : null;
    await ui.tick();
    assert.equal(card.querySelector('[data-health="' + code + '"]').textContent, label);
    if (data.health.openCommand) assert.match(card.textContent, /正在执行：示例甲 · 编译文件（已持续 1 分 5 秒）/);
    else assert.equal(card.querySelector('.logs-tl-command'), null);
  }
  data.breakdown = { modelMs: 0, toolMs: 0, handoffMs: 0, verifiedRequests: 0, verifiedTotalTokens: 888888 };
  Object.assign(data.health, { errorCount: 0, recoveredErrorCount: 0, unresolvedErrorCount: 0 });
  await ui.tick();
  assert.doesNotMatch(card.textContent, /耗时构成|888,888|已核实/);
  assert.match(card.textContent, /未提供用量.*0 报错/);
  data.breakdown = { modelMs: 120, toolMs: null };
  await ui.tick();
  assert.doesNotMatch(card.textContent, /耗时构成|NaN/);
});

test('执行图 distinguishes overflow, missing usage and verified zero in the summary, lane and stage', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const lane = data.lanes[1], segment = lane.segments[0];
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  ui.view.querySelector('[data-kind="work"]').click();
  for (const [verifiedRequests, verifiedTotalTokens, missingUsageRequests, label] of [
    [2, null, 0, '用量超出上限'], [0, null, 0, '用量超出上限'], [0, null, 1, '用量超出上限'],
    [0, 0, 1, '未提供用量'], [0, undefined, 0, '未提供用量'], [1, 0, 0, '已核实 0 Token'],
    [1, Number.MAX_SAFE_INTEGER, 0, '已核实 9,007,199,254,740,991 Token'],
  ]) {
    for (const record of [data.breakdown, lane, segment]) {
      Object.assign(record, { verifiedRequests, verifiedTotalTokens, missingUsageRequests });
    }
    await ui.tick();
    const summary = [...ui.id('logs-tl-health').querySelectorAll('dt')].find(dt => dt.textContent === '核实 Token');
    const note = missingUsageRequests ? ' · 1 次请求未提供用量' : '';
    assert.equal(summary.nextElementSibling.textContent, label === '未提供用量' ? label : label + note);
    assert.equal(ui.view.querySelector('[data-lane-id="second"] .logs-tl-tokens').textContent, label);
    const facts = ui.id('logs-tl-inspector').querySelector('.logs-tl-facts').textContent.split(' · ');
    assert.equal(facts.filter(text => /Token|用量/.test(text)).join(' · '), label + note);
  }
});

test('执行图 plots actual offsets, parallel rows, directional SVG handoffs, wait bars and error times', async t => {
  const ui = await openTimeline(t);
  await ui.enter();
  const board = ui.id('logs-tl-board');
  assert.match(board.querySelector('.logs-tl-axis').textContent, /^0s.*现在$/);
  assert.equal(board.querySelectorAll('.logs-tl-lane').length, 2);
  assert.match(board.querySelector('[data-status="waiting"]').textContent, /示例甲.*1分23秒.*待关注.*510 Token/);
  assert.match(board.querySelector('[data-status="running"]').textContent, /示例乙.*已恢复/);
  const work = board.querySelector('[data-kind="work"]');
  assert.ok(work.matches('button.is-active.is-selected'));
  assert.equal(work.style.width, '71.234%');
  assert.match(work.style.left, /20%/);
  assert.equal(work.tabIndex, 0);
  assert.match(work.getAttribute('aria-label'), /示例乙.*动手执行.*1分11秒/);
  const arrows = board.querySelectorAll('svg.logs-tl-arrows path');
  assert.deepEqual([...arrows].map(el => el.querySelector('title').textContent), ['并行派发', '交回结果']);
  assert.deepEqual([...arrows].map(el => el.parentNode.getAttribute('x')), ['20%', '95%']);
  assert.deepEqual([...arrows].map(el => el.getAttribute('marker-end')), ['url(#logs-tl-dispatch)', 'url(#logs-tl-return)']);
  assert.deepEqual([...board.querySelectorAll('.logs-tl-error-dot')].map(dot => [dot.style.left, dot.dataset.recovered]),
    [['5%', 'true'], ['16%', 'false']]);
  const style = ui.d.createElement('style');
  style.textContent = readFileSync(new URL('operation-logs.css', publicRoot), 'utf8');
  ui.d.head.append(style);
  const css = selector => ui.w.getComputedStyle(ui.view.querySelector(selector));
  assert.equal(css('[data-kind="wait_children"]').borderStyle, 'dashed');
  assert.equal(css('[data-kind="intake"]').minWidth, '10px');
  assert.equal(css('.logs-tl-lane-header').position, 'sticky');
  assert.equal(css('.logs-tl-scroll').overflowX, 'auto');
  assert.equal(css('path[data-kind="return"]').strokeDasharray, '5 3');
  const mobile = ui.d.createElement('style');
  mobile.textContent = [...style.sheet.cssRules].filter(rule => rule.conditionText === '(max-width:720px)')
    .flatMap(rule => [...rule.cssRules].map(child => child.cssText)).join('\n');
  ui.d.head.append(mobile);
  assert.equal(css('.logs-tl-metrics').flexDirection, 'column');
  assert.equal(css('.logs-tl-lane-header').position, 'sticky');
});

test('执行图 stage selection, milestones and both kinds of errors use the existing event drawer', async t => {
  const ui = await openTimeline(t);
  await ui.enter();
  const panel = ui.id('logs-tl-inspector');
  assert.match(panel.textContent, /示例乙.*动手执行.*1分11秒.*进行中.*2 步.*调用工具 1 次.*已核实 312 Token.*2 次请求未提供用量.*正在核对文件/);
  const route = ui.view.querySelector('[data-kind="route"]');
  route.click();
  assert.equal(route.getAttribute('aria-pressed'), 'true');
  assert.match(panel.textContent, /分派决策.*委托另一部门核对.*提交核对.*第一次未成功.*已自动恢复.*仍需处理.*未恢复/);
  for (const id of [1, 2, 3]) {
    const eventButton = panel.querySelector('[data-log-id="' + id + '"]');
    eventButton.click();
    await until(() => !ui.id('logs-export').disabled);
    assert.equal(ui.requests.at(-1).path, '/api/logs/' + id);
    assert.equal(ui.id('logs-body').classList.contains('has-detail'), true);
    assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, id);
    ui.id('logs-close-detail').click();
    assert.equal(ui.d.activeElement, eventButton);
    assert.equal(route.classList.contains('is-selected'), true);
  }
  ui.view.querySelector('[data-status="running"]').click();
  assert.match(panel.textContent, /示例乙.*动手执行/);
  ui.view.querySelector('[data-status="waiting"]').click();
  assert.match(panel.textContent, /示例甲.*等待下级/);
});

test('执行图 rechecks the active trace on export and rejects an old event button after relinking', async t => {
  const traceId = 'work:root:A', rows = [event(1, { traceId, refs: { ticketId: 'same-ticket' } })];
  const ui = await openTimeline(t, { hash: '#logs?trace=' + encodeURIComponent(traceId), rows });
  await ui.enter();
  ui.view.querySelector('[data-kind="route"]').click();
  const button = ui.id('logs-tl-inspector').querySelector('[data-log-id="1"]');
  button.click();
  await until(() => !ui.id('logs-export').disabled);
  ui.id('logs-export').click();
  await until(() => ui.blobs.length === 1);
  assert.deepEqual(JSON.parse(await ui.blobs[0].text()), ui.backend.details.get(1));
  ui.backend.details.get(1).traceId = 'work:root:B';
  for (const action of [ui.id('logs-export'), button]) {
    action.click();
    await until(() => !ui.id('logs-detail-retry').hidden || ui.blobs.length > 1);
    assert.equal(ui.blobs.length, 1);
    assert.equal(ui.id('logs-detail-data').textContent, '');
    assert.equal(ui.id('logs-readable').textContent, '');
    assert.match(ui.id('logs-detail-status').textContent, /当前流程/);
    assertExportBlocked(ui);
  }
});

test('执行图 links to key steps with exactly the chosen organization, role and original trace', async t => {
  const ui = await openTimeline(t);
  ui.input('logs-level', 'error');
  ui.input('logs-query', '无关条件');
  await ui.enter();
  ui.view.querySelector('[data-kind="work"]').click();
  const jump = ui.id('logs-tl-inspector').querySelector('button');
  assert.equal(jump.textContent, '查看该环节详细日志 →');
  jump.click();
  await until(() => ui.view.hidden && !ui.id('logs-handoff-rail').hidden);
  assert.deepEqual(Object.fromEntries(ui.listRequests().at(-1).query), {
    limit: '50', trace: sampleTraces[2].traceId, mode: 'key', organization: 'sample-b', role: 'worker',
  });
  assert.equal(ui.id('logs-organization-filter').value, 'sample-b');
  assert.equal(ui.id('logs-role').value, 'worker');
  assert.equal(ui.id('logs-level').value, '');
  assert.equal(ui.id('logs-query').value, '');
  assert.equal(ui.id('logs-filters').hidden, false);
  assert.equal(ui.d.querySelector('[data-log-mode="key"]').getAttribute('aria-pressed'), 'true');
});

test('执行图 preserves focus, selection, scroll and bounded zoom through refresh, pause and visibility changes', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  const scroll = ui.id('logs-tl-scroll'), board = ui.id('logs-tl-board');
  const zoom = action => ui.view.querySelector('[data-zoom="' + action + '"]');
  assert.equal(zoom('out').disabled, true);
  for (let i = 0; i < 8; i++) zoom('in').click();
  assert.equal(zoom('in').disabled, true);
  assert.equal(ui.id('logs-tl-scale').textContent, '400%');
  zoom('out').click();
  const scale = board.style.getPropertyValue('--tl-zoom');
  assert.ok(Number(scale) < 4 && Number(scale) > 1);
  const select = () => board.querySelector('[data-kind="route"]');
  select().focus();
  select().click();
  scroll.scrollLeft = 127;
  data.lanes[0].segments[1].summary = '更新后的说明';
  data.totalDurationMs = 104000;
  await ui.tick();
  assert.equal(ui.timelineRequests().length, 2);
  assert.match(ui.id('logs-tl-inspector').textContent, /更新后的说明/);
  assert.equal(select().classList.contains('is-selected'), true);
  assert.equal(ui.d.activeElement, select());
  assert.equal(board.style.getPropertyValue('--tl-zoom'), scale);
  assert.equal(scroll.scrollLeft, 127);
  ui.id('logs-toggle-refresh').click();
  await ui.tick();
  assert.equal(ui.timelineRequests().length, 2);
  ui.id('logs-toggle-refresh').click();
  await ui.setVisibility('hidden');
  await ui.tick();
  assert.equal(ui.timelineRequests().length, 2);
  await ui.setVisibility('visible');
  assert.equal(ui.timelineRequests().length, 3);
  assert.equal(scroll.scrollLeft, 127);
  zoom('fit').click();
  assert.equal(ui.id('logs-tl-scale').textContent, '100%');
  assert.equal(scroll.scrollLeft, 0);
});

test('执行图 rejects late responses across refreshes, task selection and mode changes', async t => {
  let hold = false;
  const pending = [];
  const ui = await openTimeline(t, { reply: trace => hold ?
    new Promise(resolve => pending.push(() => resolve({ ...timelineFixture(trace), title: '迟到的记录' }))) :
    { ...timelineFixture(trace), title: '已更新 ' + trace } });
  await ui.enter();
  const title = ui.id('logs-list-heading-title');
  for (const [index, action] of [
    () => ui.id('logs-refresh').click(),
    () => ui.d.querySelector('[data-pick-trace="sample-late"]').click(),
    () => ui.d.querySelector('[data-log-mode="all"]').click(),
  ].entries()) {
    hold = true;
    ui.id('logs-refresh').click();
    await until(() => pending.length === 1);
    hold = false;
    action();
    await until(() => index === 2 ? ui.view.hidden : ui.ready());
    pending.shift()();
    await delay(20);
    assert.doesNotMatch(title.textContent, /迟到/);
    if (index < 2) assert.equal(title.textContent, '已更新 ' + (index ? 'sample-late' : sampleTraces[2].traceId));
    else assert.equal(ui.id('logs-list').hidden, false);
  }
});

test('执行图 distinguishes a failed read, an empty result, the longest completed stage and stale data', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  let current = { ...data, traceId: 'wrong-task' };
  const ui = await openTimeline(t, { reply: () => current });
  ui.tab.click();
  await until(() => !ui.id('logs-error').hidden);
  assert.equal(ui.id('logs-tl-health').hidden, true);
  assert.equal(ui.id('logs-tl-message').hidden, true);
  current = { ...data, lanes: [], handoffs: [] };
  ui.id('logs-retry').click();
  await until(ui.ready);
  assert.match(ui.id('logs-tl-message').textContent, /还没有部门执行记录/);
  assert.equal(ui.id('logs-tl-scroll').hidden, true);
  data.status = 'completed';
  data.lanes[1].segments[0].active = false;
  current = data;
  await ui.tick();
  assert.match(ui.view.querySelector('.logs-tl-axis').textContent, /1分40秒$/);
  assert.equal(ui.view.querySelector('.logs-tl-segment.is-selected').dataset.kind, 'wait_children');
  current = Response.json({ error: '读取失败' }, { status: 500 });
  await ui.tick();
  assert.match(ui.id('logs-error-message').textContent, /显示上次读取的记录/);
  assert.equal(ui.view.querySelectorAll('.logs-tl-lane').length, 2);
  current = data;
  ui.id('logs-retry').click();
  await until(ui.ready);
  assert.equal(ui.id('logs-error').hidden, true);
});

test('执行图 keeps hostile text inert in labels, SVG titles, actions, attributes and inspector records', async t => {
  const payload = '"><img src=x onerror="window.xss=1"><script>window.xss=2</script></title><svg onload="window.xss=3">';
  const data = timelineFixture(sampleTraces[2].traceId);
  data.title = data.health.label = data.health.reason = payload;
  data.health.openCommand = { organizationName: payload, summary: payload, elapsedMs: 1000 };
  const lane = data.lanes[0], stage = lane.segments[1];
  lane.id = data.handoffs[0].fromLaneId = data.handoffs[1].toLaneId = payload;
  lane.organizationName = stage.label = stage.summary = stage.id = stage.errors[0].summary = stage.milestones[0].label = payload;
  data.handoffs[0].label = payload;
  stage.errors[1].id = '../../invalid';
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  ui.view.querySelector('[data-kind="route"]').click();
  assert.equal(ui.id('logs-list-heading-title').textContent, payload);
  assert.equal(ui.view.querySelector('path title').textContent, payload);
  assert.equal(ui.view.querySelector('path').getAttribute('aria-label'), payload);
  assert.ok(ui.id('logs-tl-inspector').textContent.includes(payload));
  assert.equal(ui.id('operation-logs-page').querySelector('script,img,[onerror],[onload]'), null);
  assert.equal(ui.view.querySelectorAll('.logs-tl-event:disabled').length, 1);
  assert.equal(ui.w.xss, undefined);
});

test('执行图 regression: intake never inherits verified requests from another segment in its lane', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const lane = data.lanes[0], [intake, route] = lane.segments;
  lane.segments = [intake, route];
  lane.verifiedRequests = route.verifiedRequests = 1;
  lane.verifiedTotalTokens = route.verifiedTotalTokens;
  Object.assign(intake, { verifiedRequests: 0, verifiedTotalTokens: 0 });
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  const facts = () => ui.view.querySelector('.logs-tl-facts').textContent.split(' · ');
  ui.view.querySelector('[data-kind="route"]').click();
  assert.ok(facts().includes('已核实 135 Token'));
  ui.view.querySelector('[data-kind="intake"]').click();
  assert.ok(facts().includes('未提供用量'));
  assert.doesNotMatch(facts().join(' '), /已核实/);
  for (const [requests, tokens, missing, label] of [
    [2, 0, 1, '已核实 0 Token'], [undefined, 0, 0, '未提供用量'], [undefined, 0, 2, '未提供用量'],
    [null, 0, 1, '未提供用量'], [undefined, 25, 0, '已核实 25 Token'], [null, 25, 1, '已核实 25 Token'],
    [0, 25, 1, '未提供用量'], [3, 25, 1, '已核实 25 Token'],
  ]) {
    Object.assign(intake, { verifiedRequests: requests, verifiedTotalTokens: tokens, missingUsageRequests: missing });
    await ui.tick();
    assert.deepEqual(facts().filter(value => /Token|未提供用量/.test(value)),
      missing ? [label, missing + ' 次请求未提供用量'] : [label], JSON.stringify(intake));
  }
});

test('执行图 regression: waiting and runtime links include intake events and clear stale roles', async t => {
  const trace = sampleTraces[2].traceId;
  const data = timelineFixture(trace), lane = data.lanes[0];
  const intake = event(1, { traceId: trace, organizationId: lane.organizationId, role: 'gateway', title: '收到任务' });
  const ui = await open(t, { hook({ path, query }) {
    if (path === '/api/logs/timeline') return Response.json(data);
    if (path !== '/api/logs') return;
    const items = query.has('role') && query.get('role') !== intake.role ? [] : [intake];
    return Response.json({ items, total: items.length, nextCursor: null, traces: sampleTraces, supportsModes: true });
  } });
  const tab = ui.d.querySelector('[data-mode="timeline"]');
  for (const [kind, role, expected] of [
    ['intake', 'runtime'], ['wait_children', 'runtime'], ['wait_children', 'router'], ['intake', 'gateway'],
    ['intake', 'wait_children'], ['intake', undefined], ['intake', 'jarvis', 'jarvis'], ['route', 'router', 'router'],
  ]) {
    lane.segments.find(segment => segment.kind === kind).role = role;
    ui.input('logs-role', 'worker');
    await until(() => ui.id('logs-list').getAttribute('aria-busy') === 'false');
    tab.click();
    await until(() => ui.id('logs-timeline').getAttribute('aria-busy') === 'false');
    ui.id('logs-tl-board').querySelector('[data-kind="' + kind + '"]').click();
    ui.id('logs-tl-inspector').querySelector('.logs-trace-link').click();
    await until(() => ui.id('logs-list').getAttribute('aria-busy') === 'false');
    assert.deepEqual(Object.fromEntries(ui.listRequests().at(-1).query), {
      limit: '50', mode: 'key', trace, organization: lane.organizationId, ...(expected && { role: expected }),
    }, kind + '/' + role);
    assert.equal(ui.id('logs-role').value, expected || '');
    if (!expected) assert.match(ui.id('logs-list').textContent, /收到任务/);
  }
});

test('执行图 regression: timeline coverage updates on entry and refresh, ignoring a late response', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const source = { id: 'sample', label: '示例记录', status: 'partial', detail: '部分记录尚未保存' };
  data.coverage = { since: timelineTime(1), sources: [source] };
  let delayNext = false, release;
  const ui = await openTimeline(t, { reply: () => {
    if (!delayNext) return data;
    delayNext = false;
    const old = structuredClone(data);
    return new Promise(resolve => { release = () => resolve(old); });
  } });
  assert.match(ui.id('logs-coverage-summary').textContent, /2 项来源/);
  await ui.enter();
  const disclosure = ui.id('logs-coverage');
  assert.equal(disclosure.hidden, false);
  assert.match(ui.id('logs-coverage-summary').textContent, /1 项来源.*1 项记录不完整/);
  assert.match(ui.id('logs-coverage-sources').textContent, /示例记录.*部分记录尚未保存/);
  disclosure.open = true;
  delayNext = true;
  await ui.tick();
  await until(() => release);
  source.status = 'ready';
  source.detail = '已补齐';
  ui.id('logs-refresh').click();
  assert.equal(disclosure.open, false, 'clicking outside the disclosure closes it');
  ui.id('logs-coverage-summary').click();
  await until(ui.ready);
  assert.match(ui.id('logs-coverage-sources').textContent, /已补齐/);
  release();
  await delay(20);
  assert.equal(ui.id('logs-coverage-summary').textContent, '记录范围 · 1 项来源');
  assert.match(ui.id('logs-coverage-sources').textContent, /已补齐/);
  assert.equal(disclosure.open, true);
  data.coverage = null;
  await ui.tick();
  assert.equal(disclosure.hidden, true);
});

test('执行图 regression: detail navigation visits each event once across milestones and errors', async t => {
  const data = timelineFixture(sampleTraces[2].traceId), route = data.lanes[0].segments[1];
  route.milestones.push({ id: 2, at: timelineTime(5), kind: 'error', label: '重试' });
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  ui.view.querySelector('[data-kind="route"]').click();
  const duplicates = ui.id('logs-tl-inspector').querySelectorAll('[data-log-id="2"]');
  assert.equal(duplicates.length, 2, 'both lists retain the recorded event');
  const prev = ui.id('logs-prev-detail'), next = ui.id('logs-next-detail');
  for (const [button, expected] of [[duplicates[1], 2], [next, 3], [prev, 2], [prev, 1], [next, 2], [next, 3]]) {
    button.click();
    await until(() => !ui.id('logs-export').disabled);
    assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).id, expected);
    assert.equal(prev.disabled, expected === 1);
    assert.equal(next.disabled, expected === 3);
  }
  assert.deepEqual(ui.requests.filter(r => /^\/api\/logs\/\d+$/.test(r.path)).map(r => Number(r.path.split('/').at(-1))),
    [2, 3, 2, 1, 2, 3]);
});

test('执行图 regression: shared detail stays synchronized and unrelated detail closes even during a read', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const [intake, route] = data.lanes[0].segments;
  intake.milestones = [route.milestones[0]];
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  const choose = kind => ui.view.querySelector('[data-kind="' + kind + '"]').click();
  const openDetail = () => ui.id('logs-tl-inspector').querySelector('[data-log-id="1"]').click();
  const hasDetail = () => ui.id('logs-body').classList.contains('has-detail');
  choose('route');
  openDetail();
  await until(() => !ui.id('logs-export').disabled);
  assert.equal(ui.id('logs-next-detail').disabled, false);
  choose('intake');
  assert.equal(hasDetail(), true);
  assert.equal(ui.id('logs-next-detail').disabled, true);
  choose('work');
  assert.equal(hasDetail(), false);
  assert.equal(ui.id('logs-detail-data').textContent, '');
  choose('route');
  let release;
  const original = ui.backend.hook;
  ui.backend.hook = request => request.path === '/api/logs/1' ? new Promise(resolve => {
    release = () => resolve(Response.json(ui.backend.details.get(1)));
  }) : original(request);
  openDetail();
  await until(() => release);
  choose('work');
  release();
  await delay(20);
  assert.equal(hasDetail(), false);
  assert.equal(ui.id('logs-detail-data').textContent, '');
  ui.backend.hook = original;
  choose('route');
  openDetail();
  await until(() => !ui.id('logs-export').disabled);
  route.milestones = [];
  await ui.tick();
  assert.equal(hasDetail(), false);
  ui.id('logs-tl-inspector').querySelector('[data-log-id="2"]').click();
  await until(() => !ui.id('logs-export').disabled);
  data.lanes = [];
  data.handoffs = [];
  await ui.tick();
  assert.equal(hasDetail(), false);
  assert.equal(ui.id('logs-tl-inspector').childElementCount, 0);
});

test('执行图 regression: a focused segment retains keyboard focus as its active styling ends', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  const work = () => ui.view.querySelector('[data-lane-id="second"][data-segment-id="work"]');
  const active = work();
  active.focus();
  assert.equal(active.classList.contains('is-active'), true);
  Object.assign(data.lanes[1].segments[0], { active: false, endedAt: timelineTime(100) });
  data.lanes[1].status = 'completed';
  await ui.tick();
  assert.notEqual(work(), active);
  assert.equal(work().classList.contains('is-active'), false);
  assert.equal(ui.d.activeElement, work());
  assert.equal(work().getAttribute('aria-pressed'), 'true');
});

test('执行图 regression: an explicitly selected empty lane survives refresh and receives its first segment', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  const lane = data.lanes[0], segments = lane.segments;
  lane.segments = [];
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  const header = () => ui.view.querySelector('.logs-tl-lane-header[data-lane-id="first"]');
  header().focus();
  header().click();
  lane.currentAction = '还在等待资料';
  await ui.tick();
  assert.equal(header().getAttribute('aria-pressed'), 'true');
  assert.equal(ui.d.activeElement, header());
  assert.match(ui.id('logs-tl-inspector').textContent, /示例甲.*还在等待资料/);
  assert.equal(ui.view.querySelector('.logs-tl-segment.is-selected'), null);
  lane.segments = [segments[0]];
  await ui.tick();
  assert.equal(header().getAttribute('aria-pressed'), 'true');
  assert.equal(ui.view.querySelector('.logs-tl-segment.is-selected').dataset.segmentId, 'intake');
});

test('执行图 regression: keeps each department on a single compact row and highlights active bottleneck', async t => {
  const data = timelineFixture(sampleTraces[2].traceId);
  data.status = 'completed';
  data.health.code = 'completed';
  data.health.label = '已完成';
  data.health.reason = '已完成';
  // Simulate 6 rapid consecutive micro-segments at 0s..3s plus a long wait_children.
  data.lanes[0].segments = [
    { ...data.lanes[0].segments[0], id: 'm1', startedAt: timelineTime(0), endedAt: timelineTime(0.5), durationMs: 500 },
    { ...data.lanes[0].segments[1], id: 'm2', startedAt: timelineTime(0.5), endedAt: timelineTime(1.0), durationMs: 500 },
    { ...data.lanes[0].segments[0], id: 'm3', startedAt: timelineTime(1.0), endedAt: timelineTime(1.5), durationMs: 500 },
    { ...data.lanes[0].segments[1], id: 'm4', startedAt: timelineTime(1.5), endedAt: timelineTime(2.0), durationMs: 500 },
    data.lanes[0].segments[2],
    data.lanes[0].segments[3],
  ];
  const ui = await openTimeline(t, { reply: () => data });
  await ui.enter();
  const lanes = [...ui.view.querySelectorAll('.logs-tl-lane')];
  assert.equal(lanes.length, 2);
  for (const lane of lanes) assert.equal(lane.style.height, '64px');
  assert.match(ui.view.querySelector('.logs-tl-reason').textContent, /共 2 个部门参与/);
  assert.match(ui.view.querySelector('.logs-tl-bottleneck').textContent, /耗时大头：示例乙/);
  assert.doesNotMatch(ui.view.querySelector('.logs-tl-bottleneck').textContent, /示例甲 1分23秒/);
  // Stage picker strip exposes every micro-segment with keyboard focus retention.
  const firstHeader = ui.view.querySelector('.logs-tl-lane-header[data-lane-id="first"]');
  firstHeader.click();
  const pills = [...ui.id('logs-tl-inspector').querySelectorAll('[data-stage-pick]')];
  assert.equal(pills.length, 6);
  pills[1].focus();
  pills[1].click();
  assert.equal(ui.d.activeElement?.dataset.stagePick, 'm2');
  assert.equal(ui.view.querySelector('.logs-tl-segment.is-selected')?.dataset.segmentId, 'm2');
});

function timelineArtifact(name, kind, title = name, organizationId = 'dept-dev') {
  const url = '/jarvis/api/system/' + organizationId + '/artifacts/sample/' + encodeURIComponent(name);
  return { name, kind, title, organizationId, ticketId: 'sample', assignmentId: null, at: timelineTime(70), size: 39424,
    ext: name.split('.').at(-1), url, downloadUrl: url + '?download=1' };
}

function sampleOutputs() {
  return [timelineArtifact('report.md', 'doc', '报告'), timelineArtifact('data.json', 'data', '数据'),
    timelineArtifact('preview.png', 'image', '预览图'), timelineArtifact('changes.diff', 'code', '改动'),
    timelineArtifact('build.log', 'log', '构建记录'), timelineArtifact('archive.zip', 'file', '压缩包')];
}

async function openOutputs(t, artifacts, { read, configure } = {}) {
  const data = timelineFixture(sampleTraces[2].traceId);
  const lane = data.lanes[1];
  Object.assign(lane, { organizationId: 'dept-dev', organizationName: '开发部', artifacts });
  lane.segments[0].artifacts = artifacts;
  configure?.(data);
  const ui = await openTimeline(t, { reply: traceId => ({ ...data, traceId }) });
  const respond = ui.backend.hook;
  ui.backend.hook = (request, options) => request.path.includes('/artifacts/')
    ? read?.(request.path.split('/').at(-1), options.signal) : respond(request);
  await ui.enter();
  return { ...ui, data, board: ui.id('logs-tl-board'),
    icons: () => [...ui.id('logs-tl-board').querySelectorAll('.logs-tl-artifact-btn')],
    popover: () => ui.d.querySelector('.logs-tl-artifact-popover'), modal: () => ui.d.querySelector('.logs-artifact-modal'),
    key: key => ui.d.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) };
}

test('时间轴输出物只显示小图标，按阶段靠左或靠右排，交接箭头跟随每行的阶段中心', async t => {
  const outputs = sampleOutputs().slice(0, 4);
  const ui = await openOutputs(t, outputs);
  const style = ui.d.createElement('style');
  style.textContent = readFileSync(new URL('operation-logs.css', publicRoot), 'utf8');
  ui.d.head.append(style);
  const css = node => ui.w.getComputedStyle(node);
  const rows = () => [...ui.board.querySelectorAll('.logs-tl-lane')];
  const arrows = () => [...ui.board.querySelectorAll('.logs-tl-arrows path')].map(path => [
    Number(path.parentNode.getAttribute('y')), Number(path.getAttribute('d').split(' ').at(-1)),
  ]);
  const legend = ui.view.querySelector('.logs-tl-legend li:last-child');
  assert.equal(legend.textContent.trim(), '输出物');
  assert.equal(css(legend.querySelector('[data-swatch="artifact"][aria-hidden="true"]')).width, '10px');
  assert.deepEqual(rows().map(row => [row.style.height, row.classList.contains('has-artifacts')]), [['64px', false], ['78px', true]]);
  // The arrows begin and end at the bar edges, 15px above/below the center.
  assert.deepEqual(arrows(), [[32 + 15, 28], [64 + 26 - 15, -28]]);
  const tray = rows()[1].querySelector('.logs-tl-artifacts');
  assert.equal(tray.dataset.align, 'end');
  assert.equal(parseFloat(tray.style.left).toFixed(3), '91.234');
  assert.equal(css(tray).top, '46px');
  assert.equal(css(tray).transform, 'translateX(-100%)');
  assert.equal(css(rows()[1].querySelector('.logs-tl-segment')).top, '26px');
  assert.equal(tray.querySelector('.logs-tl-artifact-more'), null);
  assert.equal(ui.icons().length, 4);
  for (const [index, button] of ui.icons().entries()) {
    const { title, name } = outputs[index];
    assert.equal(button.type, 'button');
    assert.equal(button.title, title + ' (' + name + ')');
    assert.equal(button.getAttribute('aria-label'), '查看输出物：' + title);
    assert.equal(css(button).width, '20px');
    const svg = button.querySelector('svg');
    assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(svg.getAttribute('width'), '13');
    assert.equal(svg.getAttribute('height'), '13');
    assert.equal(ui.board.textContent.includes(name), false);
    assert.equal(ui.board.textContent.includes(title), false);
  }
  assert.equal(ui.requests.some(r => r.path.includes('/artifacts/')), false);
  const first = ui.data.lanes[0], note = timelineArtifact('note.txt', 'doc', '记录', first.organizationId);
  first.artifacts = first.segments[1].artifacts = [note];
  await ui.tick();
  const left = rows()[0].querySelector('.logs-tl-artifacts');
  assert.equal(left.dataset.align, 'start');
  assert.equal(left.style.left, '1%');
  assert.equal(css(rows()[0].querySelector('.logs-tl-error-dot')).top, '10px');
  assert.deepEqual(arrows(), [[26 + 15, 48], [78 + 26 - 15, -48]]);
});

test('时间轴输出物忽略不属于本部门或路径无效的链接，空行也保留该部门已核实的文件', async t => {
  const file = timelineArtifact('report.md', 'doc');
  const base = file.url.slice(0, -file.name.length);
  const invalid = ['../x.md', '%2e%2E/x.md', 'a//b', '%2f', '%5c', 'a%3ab', 'a%0ab', '%00', '%ff', 'file?q', 'a#b',
    'report%E2%80%A8part.md', 'report%E2%80%A9part.md']
    .map(value => base + value).concat(['javascript:void(0)', file.url.replace('dept-dev', 'dept-spec'), file.url.replace('sample', '%2E')]);
  const mismatches = [{ organizationId: undefined }, { organizationId: null }, { organizationId: 'dept-spec' },
    { ticketId: undefined }, { ticketId: null }, { ticketId: 'another' }];
  const ui = await openOutputs(t, [
    ...invalid.map(url => ({ ...file, url })),
    ...mismatches.map((fields, i) => ({ ...timelineArtifact('file-' + i + '.md', 'doc'), ...fields })),
  ], { read: () => new Response('内容') });
  assert.equal(ui.board.querySelector('.has-artifacts,.logs-tl-artifacts'), null);
  assert.equal(ui.view.querySelector('.logs-tl-inspector-artifacts'), null);
  const lane = ui.data.lanes[1];
  lane.segments = [];
  lane.artifacts = [{ ...file, url: base + '%40version/report.md' }];
  await ui.tick();
  assert.equal(ui.icons().length, 1);
  ui.board.querySelector('.logs-tl-lane-header[data-lane-id="second"]').click();
  const chip = ui.view.querySelector('.logs-tl-inspector-artifacts .logs-tl-artifact-chip');
  assert.ok(chip.textContent.includes(file.title));
  chip.click();
  assert.equal(ui.modal().querySelector('[data-artifact-nav]'), null);
  assert.equal(ui.modal().querySelector('[download]').getAttribute('href'), base + '%40version/report.md?download=1');
  ui.key('Escape');
});

test('时间轴输出物的图标、清单和预览标题不会显示本机目录', async t => {
  const paths = [
    '输出到/示例文件.md', '输出到/项目<甲>组/示例文档.md', '/ 临时文件.md',
    '报告 /Users/private-folder/工作/report.md', 'C:\\private-folder\\reports\\report.md',
    '\\\\private-folder\\share\\report.md', '生成位置：/dir/private-folder/report.md',
    '/tmp/private-folder/report.md', '下载自 D:/private-folder/report.md',
  ];
  const prose = ['完成/取消/改期', 'Before/After 对比', '1/2', 'PR #55'];
  const files = [...paths, ...prose].map((title, i) => timelineArtifact('report-' + i + '.md', 'doc', title));
  const expected = files.map((file, i) => i < paths.length ? file.name : file.title);
  const ui = await openOutputs(t, files, { read: () => new Response('报告正文') });
  const check = element => {
    assert.doesNotMatch(element.textContent, /private-folder/);
    for (const item of element.querySelectorAll('[title],[aria-label]')) {
      assert.doesNotMatch(item.title + ' ' + item.getAttribute('aria-label'), /private-folder/);
    }
  };
  check(ui.view);
  assert.deepEqual(ui.icons().map(button => button.title), files.slice(0, 3).map(file => file.name));
  ui.board.querySelector('.logs-tl-artifact-more').click();
  check(ui.popover());
  const items = ui.popover().querySelectorAll('.logs-tl-pop-item');
  assert.deepEqual([...items].map(item => item.title), expected);
  items[0].click();
  for (const title of expected) {
    check(ui.modal());
    assert.equal(ui.id('logs-artifact-modal-title').textContent, title);
    ui.key('ArrowRight');
  }
});

test('时间轴输出物只列出所选阶段的文件，切到没有文件的审核阶段会隐藏清单', async t => {
  const file = timelineArtifact('notes.txt', 'doc');
  const ui = await openOutputs(t, [file], { configure(data) {
    data.lanes[1].segments.push({ ...data.lanes[0].segments.at(-1), artifacts: [] });
  } });
  const strip = () => ui.view.querySelector('.logs-tl-inspector-artifacts');
  assert.match(strip().textContent, /notes\.txt/);
  ui.view.querySelector('[data-stage-pick="review"]').click();
  assert.ok(!strip());
  assert.equal(ui.icons().length, 1);
  await ui.tick();
  assert.ok(!strip());
  ui.view.querySelector('[data-stage-pick="work"]').click();
  assert.match(strip().textContent, /notes\.txt/);
});

test('时间轴输出物按同一部门不同轮次分别显示，重名文件预览对应的版本', async t => {
  const files = ['first', 'second'].map(id => {
    const item = timelineArtifact('notes.txt', 'doc', '报告');
    const url = item.url.replace('/notes.txt', '/@version/' + id + '/' + 'a'.repeat(64) + '/notes.txt');
    return { ...item, url, assignmentId: id, downloadUrl: url + '?download=1' };
  });
  const ui = await openOutputs(t, files, { configure(data) {
    const lane = data.lanes[1], current = lane.segments[0];
    lane.segments = [
      { ...current, id: 'first', startedAt: timelineTime(0), endedAt: timelineTime(10), durationMs: 10000,
        active: false, artifacts: [files[0]] },
      { ...current, id: 'second', artifacts: [files[1]] },
    ];
  }, read: () => new Response('内容') });
  const trays = [...ui.board.querySelectorAll('.logs-tl-artifacts')];
  assert.equal(trays.length, 2);
  assert.equal(ui.icons().length, 2);
  for (const [index, tray] of trays.entries()) {
    tray.querySelector('.logs-tl-artifact-btn').click();
    assert.equal(ui.modal().querySelector('a[download]').getAttribute('href'), files[index].downloadUrl);
    ui.key('Escape');
  }
});

test('时间轴输出物在紧邻的短阶段均可点击，两端的图标都在时间轴内', async t => {
  const files = [0, 1, 98, 99].map(i => timelineArtifact('report-' + i + '.txt', 'doc'));
  const ui = await openOutputs(t, files, { configure(data) {
    const lane = data.lanes[1];
    lane.segments = [0, 1, 98, 99].map((start, i) => ({
      ...lane.segments[0], id: 'segment-' + i, startedAt: timelineTime(start), endedAt: timelineTime(start + 1),
      durationMs: 1000, active: false, artifacts: [files[i]],
    }));
  }, read: () => new Response('正文') });
  // JSDOM does not lay out inline elements. Use the track's minimum width and
  // the 20px button with 4px padding and 1px border on each side of the tray.
  const width = 320, single = 30;
  function checkTrays(expected) {
    const trays = [...ui.board.querySelectorAll('.logs-tl-artifacts')];
    const fileNames = [];
    let edge = 0;
    for (const tray of trays) {
      const icons = [...tray.querySelectorAll('.logs-tl-artifact-btn')];
      const more = tray.querySelector('.logs-tl-artifact-more');
      const trayWidth = single + (icons.length - 1) * 23 + (more ? 27 : 0);
      const anchor = parseFloat(tray.style.left) * (tray.style.left.endsWith('%') ? width / 100 : 1);
      const left = tray.dataset.align === 'end' ? anchor - trayWidth : anchor;
      assert.ok(left >= edge - .01, '相邻两组图标不应互相遮住，最左侧图标应在时间轴内');
      edge = left + trayWidth;
      assert.ok(edge <= width + .01, '右侧图标不应超出时间轴');
      if (more) {
        more.click();
        fileNames.push(...[...ui.popover().querySelectorAll('a[download]')].map(link => link.download));
        ui.key('Escape');
      } else fileNames.push(...icons.map(icon => icon.title));
    }
    assert.deepEqual(fileNames.sort(), expected.map(file => file.name).sort());
  }
  checkTrays(files);
  for (const icon of ui.icons()) {
    icon.click();
    assert.equal(ui.id('logs-artifact-modal-title').textContent, icon.title);
    ui.key('Escape');
  }
  // Four full groups no longer fit. Each file must remain reachable once.
  const lane = ui.data.lanes[1];
  lane.artifacts = lane.segments.flatMap((segment, i) => {
    segment.artifacts = files.map(file => timelineArtifact(i + '-' + file.name, 'doc'));
    return segment.artifacts;
  });
  await ui.tick();
  checkTrays(lane.artifacts);
});

test('时间轴输出物超过四项时可查看全部，列表能下载、预览、随时关闭，刷新时保留焦点', async t => {
  const outputs = sampleOutputs();
  outputs[0].title = '<img src=x onerror="window.xss=1">';
  outputs[0].downloadUrl = 'javascript:void(0)';
  const ui = await openOutputs(t, outputs, { read: () => new Response('构建已完成') });
  const more = () => ui.board.querySelector('.logs-tl-artifact-more');
  assert.equal(ui.icons().length, 3);
  assert.equal(more().type, 'button');
  assert.equal(more().textContent, '+3');
  assert.equal(more().title, '查看全部 6 项输出物');
  const strip = ui.view.querySelector('.logs-tl-inspector-artifacts');
  assert.match(strip.textContent, /输出物\s*[(（]6[)）]/);
  assert.equal(strip.querySelectorAll('.logs-tl-artifact-chip').length, 4);
  const all = [...strip.querySelectorAll('button')].find(btn => /\+2\s*查看全部/.test(btn.textContent));
  all.click();
  assert.equal(ui.popover().querySelectorAll('.logs-tl-pop-item').length, 6);
  ui.key('Escape');
  assert.equal(ui.popover(), null);
  const rect = ui.w.HTMLElement.prototype.getBoundingClientRect;
  ui.w.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.matches('.logs-tl-artifact-more')) return { left: 985, top: 730, right: 1010, bottom: 750, width: 25, height: 20 };
    if (this.matches('.logs-tl-artifact-popover')) return { width: 348, height: 340 };
    return rect.call(this);
  };
  more().click();
  const pop = ui.popover(), items = pop.querySelectorAll('.logs-tl-pop-item');
  assert.equal(ui.id('logs-tl-scroll').contains(pop), false);
  assert.ok(parseFloat(pop.style.left) >= 12 && parseFloat(pop.style.left) + 348 <= ui.w.innerWidth - 12);
  assert.ok(parseFloat(pop.style.top) >= 12 && parseFloat(pop.style.top) + 340 <= 730);
  assert.match(pop.textContent, /开发部.*共\s*6\s*项输出物.*report.md.*38\.5\s*KB/);
  assert.equal(pop.querySelector('img,[onerror]'), null);
  assert.equal(items.length, outputs.length);
  const downloads = pop.querySelectorAll('a.logs-tl-pop-dl[download]');
  assert.deepEqual([...downloads].map(link => link.getAttribute('href')), outputs.map(item => item.url + '?download=1'));
  pop.querySelector('ul').dispatchEvent(new ui.w.Event('scroll'));
  assert.equal(ui.popover(), pop);
  items[4].focus();
  await ui.tick();
  assert.equal(ui.popover(), pop);
  assert.equal(ui.d.activeElement, items[4]);
  items[4].click();
  assert.equal(ui.popover(), null);
  await until(() => ui.modal()?.querySelector('.logs-artifact-code'));
  assert.equal(ui.id('logs-artifact-modal-title').textContent, '构建记录');
  assert.match(ui.modal().textContent, /5\s*\/\s*6/);
  ui.key('Escape');
  assert.equal(ui.modal(), null);
  assert.equal(ui.d.activeElement, more());
  for (const close of [() => more().click(), () => ui.board.click(),
    () => ui.id('logs-tl-scroll').dispatchEvent(new ui.w.Event('scroll')), () => ui.w.dispatchEvent(new ui.w.Event('resize'))]) {
    more().click();
    assert.ok(ui.popover());
    close();
    assert.equal(ui.popover(), null);
  }
});

test('时间轴输出物清单随刷新替换文件和下载地址，保留焦点并按新顺序预览', async t => {
  const files = sampleOutputs();
  const ui = await openOutputs(t, files, { read: name => new Response(name) });
  const more = () => ui.board.querySelector('.logs-tl-artifact-more');
  more().click();
  const card = ui.popover(), downloads = () => [...card.querySelectorAll('.logs-tl-pop-dl')];
  downloads()[4].focus();
  files.splice(0, 2, timelineArtifact('latest.log', 'log', '最新进度'));
  files[3].title = '更新后的记录';
  await ui.tick();
  assert.equal(ui.popover(), card);
  assert.equal(more().getAttribute('aria-expanded'), 'true');
  assert.match(card.textContent, /共 5 项输出物.*最新进度.*更新后的记录/);
  assert.doesNotMatch(card.textContent, /report\.md|data\.json/);
  assert.deepEqual(downloads().map(link => link.getAttribute('href')), files.map(file => file.downloadUrl));
  assert.ok(ui.d.activeElement === downloads()[3]);
  files[3] = timelineArtifact('updated.log', 'log', '本次记录');
  await ui.tick();
  assert.ok(ui.d.activeElement === downloads()[3]);
  assert.equal(downloads()[3].getAttribute('href'), files[3].downloadUrl);
  assert.doesNotMatch(card.textContent, /build\.log/);
  card.querySelector('.logs-tl-pop-item').click();
  await until(() => ui.modal()?.querySelector('.logs-artifact-code'));
  assert.equal(ui.modal().querySelector('.logs-artifact-code').textContent, 'latest.log');
  assert.match(ui.modal().textContent, /1\s*\/\s*5/);
  ui.key('Escape');
  assert.ok(ui.d.activeElement === more());
});

test('时间轴输出物减少至四项或更少时关闭清单，焦点回到该部门的文件', async t => {
  const files = sampleOutputs();
  const ui = await openOutputs(t, files);
  ui.board.querySelector('.logs-tl-artifact-more').click();
  files.length = 3;
  await ui.tick();
  assert.equal(ui.popover(), null);
  assert.ok(ui.icons().includes(ui.d.activeElement));

  files.push(...sampleOutputs().slice(3));
  await ui.tick();
  ui.view.querySelector('.logs-tl-inspector-more').click();
  assert.ok(ui.popover());
  files.length = 4;
  await ui.tick();
  assert.equal(ui.popover(), null);
  assert.ok(ui.d.activeElement.matches('.logs-tl-artifact-chip'));

  files.push(...sampleOutputs().slice(4));
  await ui.tick();
  ui.board.querySelector('.logs-tl-artifact-more').click();
  ui.data.lanes[1].segments[0].id += '-latest';
  files.length = 3;
  await ui.tick();
  assert.equal(ui.popover(), null);
  assert.ok(ui.icons().includes(ui.d.activeElement));
});

test('时间轴输出物可原地阅读 Markdown、JSON、图片和差异，标题及正文中的标签只显示为文字', async t => {
  const outputs = sampleOutputs().slice(0, 4);
  const hostile = '<img onerror="window.xss=1" src=x><script>window.xss=2</script>';
  outputs[0].title = hostile;
  const markdown = ['# 标题', '## 小节', '### 细节', '#### 补充', '', '正文 **要点** 和 `例子`', hostile,
    '', '- 清单', '', '1. 步骤', '', '> 引用', '', '| 甲 | 乙 |', '| --- | --- |', '| 1 | 2 |', '',
    '```js', hostile, '```'].join('\n');
  const content = { 'report.md': markdown, 'data.json': '{"值":1}', 'changes.diff': '@@ -1 +1 @@\n-旧的\n+新的' + hostile };
  const ui = await openOutputs(t, outputs, { read: name => new Response(content[name]) });
  const icon = ui.icons()[0];
  icon.focus();
  icon.click();
  const modal = ui.modal();
  assert.ok(modal);
  const dialog = '[role="dialog"][aria-modal="true"][aria-labelledby="logs-artifact-modal-title"]';
  assert.ok(modal.matches(dialog) || modal.querySelector(dialog));
  assert.equal(ui.id('logs-artifact-modal-title').textContent, hostile);
  assert.match(modal.textContent, /开发部.*report.md.*38\.5\s*KB/);
  assert.match(modal.textContent, /1\s*\/\s*4/);
  assert.equal(modal.querySelector('a[target="_blank"][rel~="noopener"][rel~="noreferrer"]').getAttribute('href'), outputs[0].url);
  assert.equal(modal.querySelector('a[download]').getAttribute('href'), outputs[0].downloadUrl);
  const md = () => modal.querySelector('.logs-artifact-markdown');
  await until(md);
  for (const [selector, text] of [['h1', '标题'], ['h2', '小节'], ['h3', '细节'], ['h4', '补充'],
    ['p strong', '要点'], ['p code', '例子'], ['ul li', '清单'], ['ol li', '步骤'], ['blockquote', '引用'],
    ['table th', '甲'], ['table td', '1'], ['pre', hostile]]) assert.equal(md().querySelector(selector)?.textContent.trim(), text, selector);
  assert.ok(md().querySelector('p').textContent.includes('正文'));
  assert.equal(modal.querySelector('img,script,[onerror]'), null);
  modal.querySelector('[data-artifact-view="raw"]').click();
  assert.equal(modal.querySelector('pre').textContent, markdown);
  modal.querySelector('[data-artifact-view="rendered"]').click();
  assert.ok(md().querySelector('table'));
  const nav = action => ui.modal().querySelector('[data-artifact-nav="' + action + '"]').click();
  nav('next');
  await until(() => ui.modal().querySelector('pre.logs-artifact-code')?.textContent === JSON.stringify({ 值: 1 }, null, 2));
  assert.equal(ui.id('logs-artifact-modal-title').textContent, '数据');
  ui.key('ArrowRight');
  const image = ui.modal().querySelector('img.logs-artifact-img');
  assert.equal(image.getAttribute('src'), outputs[2].url);
  assert.equal(image.alt, outputs[2].title);
  image.dispatchEvent(new ui.w.Event('error'));
  assert.match(ui.modal().textContent, /无法|失败/);
  nav('next');
  await until(() => ui.modal().querySelector('pre.logs-artifact-code.logs-artifact-diff'));
  for (const [kind, prefix] of [['add', '+新的'], ['del', '-旧的'], ['hunk', '@@']]) {
    assert.ok(ui.modal().querySelector('.logs-artifact-diff [data-line="' + kind + '"]').textContent.startsWith(prefix));
  }
  assert.equal(ui.modal().querySelector('img,script,[onerror]'), null);
  assert.equal(ui.w.xss, undefined);
  ui.key('ArrowLeft');
  assert.equal(ui.modal().querySelector('img.logs-artifact-img').getAttribute('src'), outputs[2].url);
  nav('prev');
  assert.equal(ui.id('logs-artifact-modal-title').textContent, '数据');
  ui.modal().querySelector('[aria-label="关闭预览"]').click();
  assert.equal(ui.modal(), null);
  assert.equal(ui.d.activeElement, icon);
});

test('时间轴输出物在隔离窗口中预览网页，无法直接预览的文件保留打开和下载入口', async t => {
  const web = timelineArtifact('report.html', 'doc'), pdf = timelineArtifact('report.pdf', 'doc');
  const ui = await openOutputs(t, [web, pdf], { read: () => new Response(null, { status: 404 }) });
  const chip = ui.view.querySelector('.logs-tl-artifact-chip');
  chip.focus();
  chip.click();
  const frame = ui.modal().querySelector('iframe.logs-artifact-frame');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.getAttribute('src'), web.url);
  assert.equal(frame.title, web.title);
  frame.dispatchEvent(new ui.w.Event('load'));
  await until(() => ui.modal().textContent.includes('暂时无法加载该输出物，可尝试下载查看'));
  assert.equal(ui.requests.filter(r => r.path.endsWith('/report.html') && r.method === 'HEAD').length, 1);
  assert.equal(ui.modal().querySelector('iframe'), null);
  ui.key('ArrowRight');
  assert.equal(ui.modal().querySelector('iframe'), null);
  assert.match(ui.modal().textContent, /暂不支持页内直接预览此格式/);
  assert.equal(ui.modal().querySelector('a[target="_blank"]').getAttribute('href'), pdf.url);
  assert.equal(ui.modal().querySelector('a[download]').getAttribute('href'), pdf.downloadUrl);
  ui.modal().click();
  assert.equal(ui.modal(), null);
  assert.equal(ui.d.activeElement, chip);
});

test('时间轴输出物限制 Markdown 预览字节数，JSON 不完整时显示原文，读取失败时提示下载', async t => {
  const files = sampleOutputs().slice(0, 2).concat(timelineArtifact('error.txt', 'doc'), timelineArtifact('readme.txt', 'doc'));
  const ui = await openOutputs(t, files, { read: name => {
    if (name === 'report.md') return new Response('文'.repeat(180000) + '结尾');
    if (name === 'data.json') return new Response('{"未写完":');
    if (name === 'error.txt') return new Response('错误详情', { status: 404 });
    throw new Error('连接失败');
  } });
  ui.icons()[0].click();
  await until(() => ui.modal()?.querySelector('.logs-artifact-markdown'));
  assert.match(ui.modal().textContent, /512\s*KB|截断/);
  ui.modal().querySelector('[data-artifact-view="raw"]').click();
  const raw = ui.modal().querySelector('pre').textContent;
  assert.ok(Buffer.byteLength(raw) <= 512 * 1024 && Buffer.byteLength(raw) > 511 * 1024);
  assert.doesNotMatch(raw, /结尾|\ufffd/);
  ui.key('ArrowRight');
  await until(() => ui.modal().querySelector('pre.logs-artifact-code')?.textContent === '{"未写完":');
  for (const file of files.slice(2)) {
    ui.key('ArrowRight');
    await until(() => ui.modal().textContent.includes('暂时无法加载该输出物，可尝试下载查看'));
    assert.equal(ui.modal().querySelector('a[download]').getAttribute('href'), file.downloadUrl);
    assert.doesNotMatch(ui.modal().textContent, /错误详情|连接失败/);
  }
});

test('时间轴输出物对 JSON、代码、日志和差异都按字节限制预览，中文保持完整', async t => {
  const files = [timelineArtifact('sample.json', 'data'), timelineArtifact('source.js', 'code'),
    timelineArtifact('build.log', 'log'), timelineArtifact('changes.diff', 'code')];
  const text = '字'.repeat(180000) + '结束';
  const ui = await openOutputs(t, files, { read: name => new Response(name === 'sample.json' ? JSON.stringify({ value: text }) : text) });
  for (const [i, file] of files.entries()) {
    ui.icons()[i].click();
    await until(() => ui.modal().querySelector('pre.logs-artifact-code'));
    const body = ui.modal().querySelector('.logs-artifact-body'), raw = body.querySelector('pre').textContent;
    const bytes = Buffer.byteLength(raw);
    assert.ok(bytes <= 512 * 1024 && bytes > 511 * 1024, file.name + ' 实际字节数 ' + bytes);
    assert.doesNotMatch(raw, /结束|\ufffd/);
    assert.match(body.querySelector('.logs-artifact-note').textContent, /512\s*KB/);
    assert.equal(body.querySelector('a[download]').getAttribute('href'), file.downloadUrl);
    ui.key('Escape');
  }
});

test('时间轴输出物的大整数不丢精度，排版后的 JSON 不超出预览上限', async t => {
  const files = [timelineArtifact('records.json', 'data'), timelineArtifact('rows.json', 'data')];
  const big = '{"id":9007199254740993,"items":[-123456789012345678901]}';
  const rows = '[' + '0,'.repeat(110000) + '1]';
  const ui = await openOutputs(t, files, { read: name => new Response(name === 'records.json' ? big : rows) });
  const text = () => ui.modal().querySelector('pre.logs-artifact-code')?.textContent;
  ui.icons()[0].click();
  await until(text);
  assert.match(text(), /9007199254740993/);
  assert.match(text(), /-123456789012345678901/);
  ui.key('ArrowRight');
  await until(() => text()?.startsWith('['));
  assert.ok(Buffer.byteLength(text()) <= 512 * 1024);
  assert.deepEqual(JSON.parse(text()), JSON.parse(rows));
});

test('时间轴输出物在 JSON 中保留高精度小数和科学计数法的原文', async t => {
  const numbers = ['123456789012345.51', '-0.000123456789012345', '1e400', '2.5e+12', '3E-11'];
  const ordinary = { 标题: '记录中的 "1e400"', 数值: 3.14 };
  const values = numbers.map(number => '{"数值":' + number + '}').concat(JSON.stringify(ordinary));
  const files = values.map((_, i) => timelineArtifact(i + '.json', 'data'));
  const ui = await openOutputs(t, files, { read: name => new Response(values[parseInt(name, 10)]) });
  ui.icons()[0].click();
  const code = () => ui.modal().querySelector('pre.logs-artifact-code');
  for (const [i, raw] of values.entries()) {
    if (i) ui.key('ArrowRight');
    await until(code);
    assert.equal(code().textContent, i === values.length - 1 ? JSON.stringify(ordinary, null, 2) : raw);
  }
});

test('时间轴输出物预览差异最多显示三千行，能直接下载完整文件', async t => {
  const file = timelineArtifact('changes.patch', 'code');
  const patch = Array.from({ length: 3001 }, (_, i) => '+第' + (i + 1) + '行').join('\n');
  const ui = await openOutputs(t, [file], { read: () => new Response(patch) });
  ui.icons()[0].click();
  await until(() => ui.modal().querySelector('.logs-artifact-diff'));
  const body = ui.modal().querySelector('.logs-artifact-body'), diff = body.querySelector('.logs-artifact-diff');
  assert.equal(diff.querySelectorAll('span').length, 3000);
  assert.match(diff.textContent, /第3000行/);
  assert.doesNotMatch(diff.textContent, /第3001行/);
  assert.match(body.querySelector('.logs-artifact-note').textContent, /3,?000\s*行/);
  assert.equal(body.querySelector('a[download]').getAttribute('href'), file.downloadUrl);
});

test('时间轴输出物增加到五项、切换预览和重新显示页面后，键盘焦点仍可用', async t => {
  const files = sampleOutputs().slice(0, 4);
  const ui = await openOutputs(t, files, { read: () => new Response('正文') });
  const more = () => ui.board.querySelector('.logs-tl-artifact-more');
  ui.icons()[3].focus();
  files.push(timelineArtifact('extra.log', 'log'));
  await ui.tick();
  assert.ok(more() && ui.d.activeElement === more());
  more().click();
  await ui.setVisibility('hidden');
  assert.ok(!ui.popover());
  await ui.setVisibility('visible');
  await until(ui.ready);
  assert.ok(ui.d.activeElement === more());

  ui.icons()[0].focus();
  ui.icons()[0].click();
  await until(() => ui.modal().querySelector('[data-artifact-view="raw"]'));
  ui.modal().querySelector('[data-artifact-view="raw"]').focus();
  ui.key('ArrowRight');
  await until(() => ui.modal().querySelector('pre.logs-artifact-code'));
  assert.ok(ui.modal().contains(ui.d.activeElement));
  for (const [selector, key, i] of [['a[download]', 'ArrowLeft', 0], ['a[target="_blank"]', 'ArrowRight', 1]]) {
    ui.modal().querySelector(selector).focus();
    ui.key(key);
    assert.equal(ui.id('logs-artifact-modal-title').textContent, files[i].title);
    assert.ok(ui.d.activeElement.matches(selector));
    assert.equal(ui.d.activeElement.getAttribute('href'), i === 0 ? files[i].downloadUrl : files[i].url);
  }
  await ui.setVisibility('hidden');
  assert.ok(!ui.modal());
  await ui.setVisibility('visible');
  await until(ui.ready);
  assert.ok(ui.d.activeElement === ui.icons()[0]);
});

test('时间轴输出物切换和退出会取消读取，迟到的结果不能覆盖新文件，刷新保留预览和焦点', async t => {
  const loads = [];
  const ui = await openOutputs(t, sampleOutputs().slice(0, 2), { read: (name, signal) => {
    const request = Promise.withResolvers();
    loads.push({ name, signal, ...request });
    return request.promise;
  } });
  ui.icons()[0].click();
  await until(() => loads.length === 1);
  assert.equal(loads[0].signal.aborted, false);
  assert.match(ui.modal().textContent, /读取|加载/);
  ui.key('ArrowRight');
  await until(() => loads.length === 2);
  assert.equal(loads[0].signal.aborted, true);
  assert.equal(loads[1].signal.aborted, false);
  loads[1].resolve(Response.json({ result: '新文件' }));
  await until(() => ui.modal().querySelector('pre')?.textContent.includes('新文件'));
  loads[0].resolve(new Response('迟到的内容'));
  const modal = ui.modal(), close = modal.querySelector('[aria-label="关闭预览"]');
  close.focus();
  ui.data.lanes[1].currentAction = '进度已更新';
  await ui.tick();
  assert.equal(ui.timelineRequests().length, 2);
  assert.equal(ui.modal(), modal);
  assert.equal(ui.d.activeElement, close);
  assert.match(modal.textContent, /新文件/);
  assert.doesNotMatch(modal.textContent, /迟到的内容/);
  assert.equal(loads.length, 2);
  ui.key('ArrowLeft');
  await until(() => loads.length === 3);
  ui.key('Escape');
  assert.equal(loads[2].signal.aborted, true);
  assert.equal(ui.modal(), null);
  assert.equal(ui.d.activeElement, ui.icons()[0]);
  loads[2].resolve(new Response('退出后的内容'));
  await delay(0);
  assert.equal(ui.modal(), null);
});

test('时间轴输出物在切换任务、退出时间轴或离开日志时自动关闭', async t => {
  const ui = await openOutputs(t, sampleOutputs(), { read: () => new Response('内容') });
  const more = () => ui.board.querySelector('.logs-tl-artifact-more').click();
  more();
  assert.ok(ui.popover());
  ui.d.querySelector('[data-pick-trace="sample-late"]').click();
  await until(ui.ready);
  assert.equal(ui.popover(), null);
  ui.icons()[0].click();
  assert.ok(ui.modal());
  ui.d.querySelector('[data-pick-trace="sample-early"]').click();
  await until(ui.ready);
  assert.equal(ui.modal(), null);
  ui.icons()[0].click();
  ui.d.querySelector('[data-log-mode="all"]').click();
  await until(() => ui.view.hidden);
  assert.equal(ui.modal(), null);
  await ui.enter();
  more();
  await ui.setVisibility('hidden');
  assert.equal(ui.popover(), null);
  await ui.setVisibility('visible');
  await until(ui.ready);
  ui.icons()[0].click();
  await ui.go('');
  assert.equal(ui.modal(), null);
  assert.equal(ui.popover(), null);
});
