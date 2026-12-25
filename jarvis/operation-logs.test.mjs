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
    if (backend.hook) { const response = await backend.hook(request); if (response) return response; }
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

test('all four topbars reserve a centered navigation slot and log controls occupy a separate wrapping row', t => {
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
    const header = d.querySelector('#' + id + ' > header');
    assert.equal(header.children.length, 3, id);
    const [brand, nav, actions] = header.children;
    assert.ok(brand.querySelector('[data-assistant-initial]'));
    assert.ok(brand.querySelector('[data-assistant-name]'));
    assert.ok(nav.matches('.app-nav'));
    assert.deepEqual([...nav.children].map(tab => tab.firstChild.textContent), ['工作台', '项目管理', '组织架构', '运行日志']);
    const link = header.querySelector('[data-dsh-host-link]');
    assert.ok(actions.contains(link));
    assert.equal(link.textContent, '原生工作区');
    assert.equal(link.title, '打开原生工作区');
    assert.equal(css(header).display, 'grid', id);
    assert.equal(css(header).gridTemplateColumns.replaceAll(' ', ''), 'minmax(0,1fr)max-contentminmax(max-content,1fr)', id);
    assert.equal(css(nav).justifySelf, 'center', id);
    assert.equal(css(brand).minWidth, '0px', id);
  }
  const header = d.querySelector('#operation-logs-page > .logs-topbar');
  assert.ok(header.firstElementChild.matches('.logs-topbar-brand'));
  assert.ok(header.lastElementChild.matches('[data-dsh-host-link]'));
  assert.equal(header.querySelectorAll('button, details, [role="status"]').length, 0);
  const bar = header.nextElementSibling;
  assert.ok(bar.matches('.logs-status-bar'));
  assert.ok(bar.nextElementSibling.matches('.logs-workspace'));
  for (const id of ['logs-count', 'logs-refresh-status', 'logs-refresh', 'logs-toggle-refresh', 'logs-coverage',
    'logs-coverage-summary', 'logs-coverage-since', 'logs-coverage-sources']) {
    assert.equal(d.querySelectorAll('#' + id).length, 1, id);
    assert.equal(header.querySelector('#' + id), null, id);
    assert.ok(bar.contains(d.getElementById(id)), id);
  }
  assert.equal(css(bar).display, 'flex');
  assert.equal(css(bar).flexWrap, 'wrap');
  assert.equal(css(bar).justifyContent, 'space-between');
  const popover = bar.querySelector('#logs-coverage .logs-coverage-popover');
  assert.equal(css(popover).position, 'absolute');
  assert.equal(css(popover).overflow, 'auto');
  assert.ok(Number(css(bar).zIndex) > 0);
  for (let parent = popover.parentElement; parent !== header.parentElement; parent = parent.parentElement) {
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
  assert.equal(ui.d.querySelector('.topbar [data-operation-logs-link]'), null);
  ui.id('settings-open').click();
  await until(() => !ui.id('settings-page').hidden, 'settings page');
  ui.d.querySelector('.settings-topbar [data-operation-logs-link]').click();
  await until(() => !ui.id('operation-logs-page').hidden && ui.id('logs-list').children.length === 2, 'logs page');
  assert.equal(ui.id('settings-page').hidden, true); assert.equal(ui.id('conversation-page').hidden, true);
  assert.match(ui.d.title, /^运行日志/); assert.equal(ui.d.activeElement, ui.id('operation-logs-title'));
  assert.equal(ui.id('operation-logs-page').parentElement, ui.d.body);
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
  await ui.go('#logs'); assert.equal(ui.id('logs-organization').getAttribute('href'), '#settings/organization/child/worker');
  ui.id('logs-organization').click(); await until(() => ui.w.location.hash.endsWith('/child/worker') && !ui.id('composition-page').hidden, 'original organization');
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
  ui.id('logs-organization').click(); await until(() => !ui.id('settings-form').hidden);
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
  const rows = cases.map(([kind, title, summary], index) => event(index + 1, { role: 'gateway', event: kind, title, summary }));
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
  assert.equal(ui.id('logs-role').value, ''); assert.equal(JSON.parse(ui.id('logs-detail-data').textContent).traceId, 'turn:session:1');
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
  assert.equal(css(page).height, '100dvh');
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
    for (let element = d.getElementById(id).parentElement; element !== d.body; element = element.parentElement) {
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
  assert.deepEqual([...ui.d.querySelectorAll('[data-log-mode]')].map(b => b.textContent), ['关键步骤', '部门交接与结果', '全部明细']);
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
