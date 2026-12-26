import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('./public/composition.js', import.meta.url), 'utf8');
const model = { provider: 'controlled', model: 'model-a' };
const node = (id, parent = null) => ({ id, parent, kind: parent ? 'instance' : 'root', name: id === 'root' ? '真实集团' : '真实下级',
  brainName: '贾维斯', description: '真实职责', capabilities: '', concurrency: 3, workerTools: ['read'], model,
  roleModels: { router: model, worker: model }, workspace: 'D:/fixture/' + id });
const complete = () => ({ available: true, configured: true, revision: 7, rootId: 'root',
  nodes: [node('root'), node('child', 'root')].map(value => ({ ...value, execution: { maxWorkers: 8 } })),
  defaults: { model, workerTools: ['read'] }, catalogs: { root: { tools: [{ name: 'read', available: true }], skills: [], complete: true } },
  runtime: { hostPid: 100, instances: [{ instanceId: 'root', phase: 'running', pid: 101 }, { instanceId: 'child', phase: 'stopped', pid: null }] } });
const topology = snapshot => ({ ...structuredClone(snapshot), view: 'topology',
  nodes: snapshot.nodes.map(({ execution, ...node }) => structuredClone(node)), catalogs: {} });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
async function until(predicate, label) {
  const deadline = Date.now() + 2500;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out: ' + label); await delay(5); }
}
async function open(t, { read, route = '#settings/organization', draft, capturePolls = false, getVisibility } = {}) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4318/jarvis/' + route, runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, d = w.document, requests = [], errors = [], pollTimers = new Map();
  let nextPollId = 1;
  if (getVisibility) Object.defineProperty(d, 'visibilityState', { configurable: true, get: getVisibility });
  if (draft) w.sessionStorage.setItem('superjarvis.composition.draft.v1', JSON.stringify(draft));
  w.structuredClone = structuredClone;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};
  const originalTimeout = w.setTimeout.bind(w);
  const originalClearTimeout = w.clearTimeout.bind(w);
  w.setTimeout = (callback, ms, ...args) => {
    if (ms === 5000) {
      if (!capturePolls) return -1;
      const id = 100000 + nextPollId++;
      pollTimers.set(id, () => callback(...args));
      return id;
    }
    return originalTimeout(callback, ms, ...args);
  };
  w.clearTimeout = handle => {
    if (pollTimers.has(handle)) pollTimers.delete(handle);
    else originalClearTimeout(handle);
  };
  w.jarvis = { ready: Promise.resolve(), state: { runtime: 'dsh', tasksAvailable: true, basic: { value: { assistantName: '贾维斯' } }, models: { groups: [] } },
    async api(path, method = 'GET', body, signal, onProgress) {
      requests.push({ path, method, body });
      if (path.startsWith('/api/tasks?')) return { organizations: ['root', 'child'].map(instanceId => ({ instanceId, items: [] })) };
      return structuredClone(await read(path, method, body, signal, onProgress));
    } };
  w.addEventListener('error', event => { errors.push(String(event.error || event.message)); event.preventDefault(); });
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  const script = d.createElement('script'); script.textContent = source; d.body.append(script);
  d.getElementById('settings-page').hidden = false;
  const page = d.getElementById('composition-page'); page.hidden = false; w.compositionUI.render(route);
  const action = (name, id) => page.querySelector(`[data-action="${name}"]${id ? `[data-id="${id}"]` : ''}`);
  return { w, d, page, requests, action, pollTimers, runPoll: () => {
    const callbacks = [...pollTimers.values()];
    pollTimers.clear();
    return callbacks.map(fn => fn());
  } };
}

test('organization topology appears while full native settings are still pending, then receives authoritative execution limits', async t => {
  const snapshot = complete(), held = deferred(); t.after(() => held.resolve(snapshot));
  const ui = await open(t, { read: path => path === '/api/system?view=topology' ? topology(snapshot) : held.promise });
  await until(() => ui.page.querySelector('[data-brain-id="root"]'), 'fast organization graph');
  assert.match(ui.page.textContent, /真实集团|真实下级/);
  assert.doesNotMatch(ui.page.textContent, /正在读取系统配置/);
  assert.equal(ui.page.querySelector('[data-brain-runtime="root"]').textContent, '大脑 · 运行中');
  assert.equal(ui.page.querySelector('[data-worker-capacity="root"]').textContent, '可同时执行的任务数未同步');
  assert.match(ui.page.textContent, /正在读取执行设置/);
  assert.equal(ui.action('add-instance').disabled, true, 'configuration writes wait for the full snapshot');
  assert.equal(ui.action('topology-worker-config', 'root').disabled, true);
  assert.equal(ui.page.querySelector('[data-brain-id="child"]'), null);
  ui.action('topology-toggle', 'child').click();
  ui.action('enter-instance', 'child').click();
  held.resolve(snapshot);
  await until(() => ui.page.querySelector('[data-worker-capacity="child"]')?.textContent === '最多同时执行 8 个任务', 'execution summary hydration');
  assert.equal(ui.page.querySelector('[data-current-instance]').dataset.currentInstance, 'child', 'hydration preserves graph navigation');
  assert.equal(ui.action('topology-worker-config', 'child').disabled, false);
  assert.equal(ui.requests.filter(request => request.path === '/api/system').length, 1);
  assert.equal(ui.requests.some(request => request.method !== 'GET'), false);
});

test('a direct organization settings route waits for complete data and resumes the requested editor', async t => {
  const snapshot = complete(), held = deferred(); t.after(() => held.resolve(snapshot));
  const ui = await open(t, { route: '#settings/organization/child/organization',
    read: path => path === '/api/system?view=topology' ? topology(snapshot) : held.promise });
  await until(() => ui.requests.some(request => request.path === '/api/system'), 'full settings request');
  assert.equal(ui.page.querySelector('#unit-form'), null, 'a partial snapshot never initializes an editable form');
  assert.match(ui.page.textContent, /正在读取执行设置/);
  held.resolve(snapshot);
  await until(() => ui.page.querySelector('#unit-form'), 'requested organization editor');
  assert.equal(ui.page.querySelector('[data-current-instance]').dataset.currentInstance, 'child');
  assert.equal(ui.page.querySelector('[name="name"]').value, '真实下级');
});

test('failed full settings retain the authoritative topology, keep writes closed and recover on retry', async t => {
  const snapshot = complete(); let failing = true;
  const ui = await open(t, { read: path => {
    if (path === '/api/system?view=topology') return topology(snapshot);
    if (failing) throw new Error('执行设置读取失败');
    return snapshot;
  } });
  await until(() => ui.action('system-retry'), 'partial read retry');
  assert.ok(ui.page.querySelector('[data-brain-id="root"]'));
  assert.equal(ui.action('add-instance').disabled, true);
  assert.match(ui.page.textContent, /已保留最近一次配置/);
  failing = false; ui.action('system-retry').click();
  await until(() => !ui.action('add-instance').disabled, 'full read retry recovery');
  assert.equal(ui.page.querySelector('[data-worker-capacity="root"]').textContent, '最多同时执行 8 个任务');
  assert.equal(ui.requests.filter(request => request.path === '/api/system?view=topology').length, 1);
});

test('older hosts that return a full snapshot for the topology query remain usable without a duplicate full request', async t => {
  const snapshot = complete();
  const ui = await open(t, { read: () => snapshot });
  await until(() => ui.page.querySelector('[data-brain-id="root"]'), 'legacy full snapshot');
  assert.equal(ui.action('add-instance').disabled, false);
  assert.equal(ui.page.querySelector('[data-worker-capacity="root"]').textContent, '最多同时执行 8 个任务');
  assert.equal(ui.requests.filter(request => request.path === '/api/system').length, 0);
  assert.equal(ui.requests.filter(request => request.path === '/api/system?view=topology').length, 1);
});

test('returning to the graph cancels a deep link queued during hydration', async t => {
  const snapshot = complete(), held = deferred(); t.after(() => held.resolve(snapshot));
  const ui = await open(t, { route: '#settings/organization/child/organization',
    read: path => path === '/api/system?view=topology' ? topology(snapshot) : held.promise });
  await until(() => ui.requests.some(request => request.path === '/api/system'), 'pending direct route');
  ui.w.location.hash = '#settings/organization'; ui.w.compositionUI.render('#settings/organization');
  assert.ok(ui.page.querySelector('[data-brain-id="root"]'));
  held.resolve(snapshot);
  await until(() => ui.page.querySelector('[data-worker-capacity="root"]')?.textContent === '最多同时执行 8 个任务', 'graph hydration');
  assert.equal(ui.page.querySelector('#unit-form'), null);
});

test('reviewed window drafts cannot be imported until the complete system snapshot arrives', async t => {
  const snapshot = complete(), held = deferred(); t.after(() => held.resolve(snapshot));
  const ui = await open(t, { draft: { version: 1, nodes: snapshot.nodes.map(({ execution, ...node }) => node) },
    read: path => path === '/api/system?view=topology' ? topology(snapshot) : held.promise });
  await until(() => ui.action('draft-review'), 'draft review entry');
  ui.action('draft-review').click();
  assert.equal(ui.action('draft-save').disabled, true);
  held.resolve(snapshot);
  await until(() => ui.action('draft-save')?.disabled === false, 'complete draft import validation');
  assert.equal(ui.requests.some(request => request.method !== 'GET'), false);
});

async function openNormalPage(t, { route = '#settings/organization', legacy = false } = {}) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4318/jarvis/' + route, runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, d = w.document, requests = [], errors = [], state = deferred(), full = deferred();
  const snapshot = complete();
  w.structuredClone = structuredClone; w.TextDecoder = TextDecoder;
  w.matchMedia = () => ({ matches: false });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};
  const originalTimeout = w.setTimeout.bind(w);
  w.setTimeout = (callback, ms, ...args) => ms >= 1000 ? -1 : originalTimeout(callback, ms, ...args);
  w.fetch = async (url, options = {}) => {
    const target = new URL(url, w.location.href);
    assert.equal(target.origin, w.location.origin, 'startup reads remain on the authenticated page origin');
    const path = target.pathname.replace(/^\/jarvis/, '') + target.search, method = options.method ?? 'GET';
    requests.push({ path, method, headers: options.headers, body: options.body });
    let body, status = 200;
    if (path === '/api/state') { const result = await state.promise; status = result.status; body = result.body; }
    else if (path === '/api/system?view=topology') body = legacy ? snapshot : topology(snapshot);
    else if (path === '/api/system') {
      body = await full.promise;
      if (body instanceof Response) return body;
    }
    else if (path.startsWith('/api/tasks?')) body = { organizations: [] };
    else if (path.startsWith('/api/logs?')) body = { entries: [] };
    else throw new Error('Unexpected startup request: ' + path);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  w.addEventListener('error', event => { errors.push(String(event.error || event.message)); event.preventDefault(); });
  t.after(async () => {
    state.resolve({ status: 503, body: { error: 'fixture closed' } }); full.resolve(snapshot);
    await delay(10); w.close(); assert.deepEqual(errors, []);
  });
  const scripts = [...d.querySelectorAll('script[src]')].map(script => script.getAttribute('src'));
  for (const path of scripts) {
    const script = d.createElement('script'); script.textContent = readFileSync(new URL(path.slice(1), new URL('./public/', import.meta.url)), 'utf8');
    d.body.append(script);
  }
  const stateValue = { runtime: 'dsh', csrf: 'normal-index-csrf', basic: { revision: 1, value: { assistantName: '贾维斯' } },
    model: { revision: 1, value: { endpoint: 'controlled', model: 'model-a', temperature: '', maxTokens: '', reasoning: 'default', timeout: '120', stream: true } },
    models: { groups: [{ id: 'controlled', name: '测试服务', models: [{ id: 'model-a', name: '测试模型' }] }] }, turns: [], active: null, tasksAvailable: true };
  return { w, d, requests, snapshot, page: d.getElementById('composition-page'),
    ready: () => state.resolve({ status: 200, body: stateValue }), fail: () => state.resolve({ status: 503, body: { error: 'state unavailable' } }),
    hydrate: (response = snapshot) => full.resolve(response), action: (name, id) => d.querySelector(`#composition-page [data-action="${name}"]${id ? `[data-id="${id}"]` : ''}`) };
}

test('normal index scripts render the initial organization before workspace state and keep writes closed through full hydration', async t => {
  const ui = await openNormalPage(t);
  await until(() => !ui.page.hidden && ui.page.querySelector('[data-brain-id="root"]'), 'normal startup topology while /api/state is held');
  assert.equal(ui.d.getElementById('settings-page').hidden, false);
  assert.equal(ui.action('add-instance').disabled, true);
  assert.equal(ui.requests.filter(request => request.path === '/api/system').length, 0, 'full settings wait for workspace readiness');
  assert.ok(ui.requests.every(request => request.method === 'GET'));
  ui.action('add-instance').disabled = false; ui.action('add-instance').click();
  assert.equal(ui.page.querySelector('#unit-form'), null, 'the event handler also guards early editing');
  ui.action('topology-toggle', 'child').click();
  ui.action('enter-instance', 'child').click();
  ui.ready();
  await until(() => ui.requests.some(request => request.path === '/api/system'), 'full settings start after workspace readiness');
  assert.equal(ui.action('topology-worker-config', 'child').disabled, true);
  ui.hydrate();
  await until(() => ui.action('topology-worker-config', 'child')?.disabled === false, 'normal page enables complete settings');
  assert.equal(ui.page.querySelector('[data-current-instance]').dataset.currentInstance, 'child');
  assert.equal(ui.requests.filter(request => request.path === '/api/system').length, 1);
  assert.equal(ui.requests.some(request => request.method !== 'GET'), false);
});

test('normal startup hash navigation reads organizations even when workspace initialization fails, and cannot write', async t => {
  const ui = await openNormalPage(t, { route: '' });
  assert.equal(ui.requests.some(request => request.path.startsWith('/api/system')), false);
  ui.w.location.hash = '#settings/organization';
  await until(() => !ui.page.hidden && ui.page.querySelector('[data-brain-id="root"]'), 'startup hash opens topology before state');
  ui.fail();
  await until(() => ui.action('system-retry'), 'workspace failure remains readable with read retry');
  ui.action('topology-toggle', 'child').click();
  assert.ok(ui.page.querySelector('[data-brain-id="child"]'));
  assert.equal(ui.action('add-instance').disabled, true);
  const reads = ui.requests.filter(request => request.path === '/api/system?view=topology').length;
  ui.action('system-retry').click();
  await until(() => ui.requests.filter(request => request.path === '/api/system?view=topology').length > reads, 'read-only topology retry after state failure');
  ui.page.querySelector('[data-view="runtime"]').click();
  const start = ui.action('runtime-start', 'root'); assert.equal(start.disabled, true);
  start.disabled = false; start.click();
  assert.equal(ui.requests.some(request => request.method !== 'GET'), false, 'an unavailable CSRF state never admits management actions');
  assert.equal(ui.requests.filter(request => request.path === '/api/system').length, 0);
});

test('normal legacy startup uses the topology response once and waits for workspace state before editing', async t => {
  const ui = await openNormalPage(t, { legacy: true });
  await until(() => ui.page.querySelector('[data-brain-id="root"]'), 'legacy full response before state');
  assert.equal(ui.action('add-instance').disabled, true, 'a complete legacy response alone cannot authorize writes');
  ui.ready();
  await until(() => ui.action('add-instance')?.disabled === false, 'legacy response becomes editable after workspace readiness');
  assert.equal(ui.requests.filter(request => request.path === '/api/system?view=topology').length, 1);
  assert.equal(ui.requests.filter(request => request.path === '/api/system').length, 0, 'the legacy full response is not fetched twice');
  ui.action('edit', 'root').click();
  await until(() => ui.page.querySelector('#unit-form'), 'normal settings router opens hydrated legacy editor');
  assert.equal(ui.page.querySelector('[name="name"]').value, '真实集团');
});

test('normal direct organization settings wait for workspace state and complete details before mounting the requested editor', async t => {
  const ui = await openNormalPage(t, { route: '#settings/organization/child/organization' });
  await until(() => ui.requests.some(request => request.path === '/api/system?view=topology'), 'direct route reads topology before state');
  assert.equal(ui.page.hidden, false); assert.equal(ui.page.querySelector('#unit-form'), null);
  ui.ready();
  await until(() => ui.requests.some(request => request.path === '/api/system'), 'direct route hydrates after state');
  assert.equal(ui.page.querySelector('#unit-form'), null, 'workspace readiness alone never opens the partial editor');
  ui.hydrate();
  await until(() => ui.page.querySelector('#unit-form'), 'normal direct editor resumes');
  assert.equal(ui.page.querySelector('[data-current-instance]').dataset.currentInstance, 'child');
  assert.equal(ui.page.querySelector('[name="name"]').value, '真实下级');
  assert.equal(ui.requests.some(request => request.method !== 'GET'), false);
});

test('steady-state 5s poll uses lightweight topology when revision is unchanged and re-hydrates when revision changes', async t => {
  const snapshot = complete();
  let topoSnapshot = topology(snapshot);
  const ui = await open(t, { capturePolls: true, read: path => path === '/api/system?view=topology' ? topoSnapshot : snapshot });
  await until(() => ui.page.querySelector('[data-worker-capacity="root"]')?.textContent === '最多同时执行 8 个任务', 'initial hydration');
  assert.equal(ui.requests.filter(r => r.path === '/api/system').length, 1);
  assert.equal(ui.requests.filter(r => r.path === '/api/system?view=topology').length, 1);

  // Unchanged revision poll: only fetches ?view=topology, updates live runtime, keeps capacity.
  const stoppedRoot = topology(snapshot);
  stoppedRoot.runtime.instances[0] = { instanceId: 'root', phase: 'stopped', pid: null };
  topoSnapshot = stoppedRoot;
  ui.runPoll();
  await until(() => ui.page.querySelector('[data-brain-runtime="root"]')?.textContent === '大脑 · 已停止', 'lightweight runtime update');
  assert.equal(ui.page.querySelector('[data-worker-capacity="root"]').textContent, '最多同时执行 8 个任务');
  assert.equal(ui.requests.filter(r => r.path === '/api/system').length, 1, 'steady poll skips full /api/system');
  assert.equal(ui.requests.filter(r => r.path === '/api/system?view=topology').length, 2);

  // Changed revision poll: triggers full /api/system re-hydration once.
  snapshot.revision = 8;
  snapshot.nodes[0].execution.maxWorkers = 12;
  topoSnapshot = topology(snapshot);
  ui.runPoll();
  await until(() => ui.page.querySelector('[data-worker-capacity="root"]')?.textContent === '最多同时执行 12 个任务', 're-hydration on revision change');
  assert.equal(ui.requests.filter(r => r.path === '/api/system').length, 2);
});

test('organization polling pauses when document visibilityState becomes hidden', async t => {
  let visibility = 'visible';
  const snapshot = complete();
  const ui = await open(t, {
    capturePolls: true,
    getVisibility: () => visibility,
    read: path => path === '/api/system?view=topology' ? topology(snapshot) : snapshot,
  });
  await until(() => ui.page.querySelector('[data-worker-capacity="root"]')?.textContent === '最多同时执行 8 个任务', 'hydrated state');
  assert.equal(ui.pollTimers.size, 1, 'visible view schedules 5s poll');
  visibility = 'hidden';
  ui.d.dispatchEvent(new ui.w.Event('visibilitychange'));
  assert.equal(ui.pollTimers.size, 0, 'hidden document clears pending poll');
  visibility = 'visible';
  ui.d.dispatchEvent(new ui.w.Event('visibilitychange'));
  await until(() => ui.pollTimers.size === 1, 'resumes poll when visible again');
});

const roleText = (ui, id, role) => ui.page.querySelector(`[data-${role}-model="${id}"]`)?.textContent;
const rolePair = (ui, id) => [roleText(ui, id, 'worker'), roleText(ui, id, 'org-eval')];
const modelsFor = name => ({ maxWorkers: 6, workerModel: { ...model, model: name + '-worker' },
  evalModel: { ...model, model: name + '-router' } });
const executionRow = (snapshot, instanceId, execution, extra = {}) => ({ revision: snapshot.revision, instanceId, execution, ...extra });

test('each department shows its own persisted models immediately, without seeding pending roles or allowing partial settings writes', async t => {
  const snapshot = complete(), held = deferred();
  for (const item of snapshot.nodes) {
    item.model = { ...model, model: item.id + '-brain' };
    item.roleModels = { worker: { ...model, model: item.id + '-worker-seed' }, router: { ...model, model: item.id + '-router-seed' } };
    item.execution = modelsFor(item.id);
  }
  let report;
  const ui = await open(t, { read(path, method, body, signal, progress) {
    if (path === '/api/system?view=topology') return topology(snapshot);
    report = progress;
    return held.promise;
  } });
  await until(() => ui.requests.some(r => r.path === '/api/system'), 'full settings read');
  ui.action('topology-toggle', 'child').click();
  assert.equal(roleText(ui, 'child', 'worker'), '读取中…');
  assert.equal(typeof report, 'function');
  ui.action('overview-mode', 'list').click();
  for (const item of snapshot.nodes) {
    assert.deepEqual(rolePair(ui, item.id), ['读取中…', '读取中…']);
    assert.match(roleText(ui, item.id, 'brain'), new RegExp(item.id + '-brain'));
  }
  report(executionRow(snapshot, 'child', modelsFor('wrong'), { revision: 6 }));
  report(executionRow(snapshot, 'unknown', modelsFor('wrong')));
  assert.deepEqual(rolePair(ui, 'child'), ['读取中…', '读取中…']);
  report(executionRow(snapshot, 'child', snapshot.nodes[1].execution));
  assert.deepEqual(rolePair(ui, 'child'), ['controlled · child-worker', 'controlled · child-router']);
  assert.deepEqual(rolePair(ui, 'root'), ['读取中…', '读取中…']);
  ui.action('overview-mode', 'topology').click();
  assert.equal(roleText(ui, 'child', 'worker'), 'controlled · child-worker');
  assert.equal(roleText(ui, 'root', 'worker'), '读取中…');
  report(executionRow(snapshot, 'root', snapshot.nodes[0].execution));
  assert.equal(roleText(ui, 'root', 'worker'), 'controlled · root-worker');
  assert.equal(ui.action('topology-worker-config', 'root').disabled, true);
  assert.equal(ui.action('add-instance').disabled, true);
  ui.action('overview-mode', 'list').click();
  assert.deepEqual(rolePair(ui, 'root'), ['controlled · root-worker', 'controlled · root-router']);
  held.resolve(snapshot);
  await until(() => !ui.action('add-instance').disabled, 'complete settings unlock writes');
  report(executionRow(snapshot, 'child', modelsFor('late')));
  assert.deepEqual(rolePair(ui, 'child'), ['controlled · child-worker', 'controlled · child-router']);
  assert.equal(ui.requests.filter(req => req.path === '/api/system').length, 1);
  assert.ok(ui.requests.every(req => req.method === 'GET'));
});

test('explicit empty models, unavailable execution settings and initial configuration remain distinct across views', async t => {
  const snapshot = complete(), held = deferred();
  let report;
  const ui = await open(t, { read(path, method, body, signal, progress) {
    if (path === '/api/system?view=topology') return topology(snapshot);
    report = progress;
    return held.promise;
  } });
  await until(() => typeof report === 'function', 'per-organization callback');
  ui.action('overview-mode', 'list').click();
  snapshot.nodes[0].execution = { workerModel: null, evalModel: null, maxWorkers: 2 };
  report(executionRow(snapshot, 'root', snapshot.nodes[0].execution));
  assert.deepEqual(rolePair(ui, 'root'), ['未配置', '未配置']);
  snapshot.nodes[1].execution = null;
  report(executionRow(snapshot, 'child', null));
  assert.deepEqual(rolePair(ui, 'child'), ['初始配置 · controlled · model-a', '初始配置 · controlled · model-a']);
  held.resolve(snapshot);
  await until(() => !ui.action('add-instance').disabled, 'initial configuration snapshot');
  ui.action('overview-mode', 'topology').click();
  assert.equal(roleText(ui, 'root', 'worker'), '未配置');
  ui.action('topology-toggle', 'child').click();
  assert.equal(roleText(ui, 'child', 'worker'), '初始配置 · controlled · model-a');
});

test('failed full settings and obsolete callbacks cannot replace retry progress at the same revision', async t => {
  const snapshot = complete(), first = deferred(), second = deferred(), callbacks = [];
  const ui = await open(t, { read(path, method, body, signal, progress) {
    if (path === '/api/system?view=topology') return topology(snapshot);
    callbacks.push(progress);
    return callbacks.length === 1 ? first.promise : second.promise;
  } });
  await until(() => callbacks.length === 1, 'first read');
  callbacks[0](executionRow(snapshot, 'root', modelsFor('first')));
  first.reject(new Error('断开'));
  await until(() => ui.action('system-retry'), 'retry available');
  assert.equal(roleText(ui, 'root', 'worker'), '未同步');
  ui.action('system-retry').click();
  await until(() => callbacks.length === 2, 'second read');
  snapshot.nodes[0].execution = modelsFor('retry');
  callbacks[1](executionRow(snapshot, 'root', snapshot.nodes[0].execution));
  callbacks[0](executionRow(snapshot, 'root', { ...modelsFor('obsolete'), maxWorkers: 99 }));
  assert.equal(roleText(ui, 'root', 'worker'), 'controlled · retry-worker');
  snapshot.nodes[1].execution = null;
  snapshot.nodes[1].executionError = '设置读取失败';
  callbacks[1](executionRow(snapshot, 'child', null, { executionError: snapshot.nodes[1].executionError }));
  ui.action('overview-mode', 'list').click();
  assert.deepEqual(rolePair(ui, 'child'), ['未同步', '未同步']);
  assert.equal(ui.action('add-instance').disabled, true);
  second.resolve(snapshot);
  await until(() => !ui.action('add-instance').disabled, 'retry snapshot applied');
  assert.deepEqual(rolePair(ui, 'root'), ['controlled · retry-worker', 'controlled · retry-router']);
  assert.deepEqual(rolePair(ui, 'child'), ['未同步', '未同步']);
});

for (const interrupted of [false, true]) test('normal organization page reads split UTF-8 progress frames and ' +
  (interrupted ? 'keeps writes closed when the final snapshot is missing' : 'unlocks only after the complete stream'), async t => {
  const ui = await openNormalPage(t);
  await until(() => roleText(ui, 'root', 'worker') === '读取中…', 'topology before workspace');
  ui.ready();
  await until(() => ui.requests.some(request => request.path === '/api/system'), 'streaming settings request');
  ui.action('topology-toggle', 'child').click();
  assert.equal(roleText(ui, 'child', 'worker'), '读取中…');
  const request = ui.requests.find(r => r.path === '/api/system');
  assert.equal(new Headers(request.headers).get('accept'), 'application/x-ndjson');
  assert.notEqual(new Headers(ui.requests.find(r => r.path === '/api/system?view=topology').headers).get('accept'), 'application/x-ndjson');
  let stream;
  ui.hydrate(new Response(new ReadableStream({ start(controller) { stream = controller; } }),
    { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } }));
  const frame = (type, value) => Buffer.from(JSON.stringify({ type, value }) + '\n');
  const child = modelsFor('研发');
  ui.snapshot.nodes[1].execution = child;
  const progress = frame('execution', executionRow(ui.snapshot, 'child', child));
  const mid = progress.indexOf('研发') + 1;
  stream.enqueue(progress.subarray(0, mid));
  stream.enqueue(progress.subarray(mid));
  await until(() => roleText(ui, 'child', 'worker')?.includes('研发-worker'), 'department visible without root');
  assert.equal(roleText(ui, 'root', 'worker'), '读取中…');
  assert.equal(ui.action('add-instance').disabled, true);
  ui.action('overview-mode', 'list').click();
  assert.match(roleText(ui, 'child', 'org-eval'), /研发-router/);
  assert.equal(roleText(ui, 'root', 'org-eval'), '读取中…');
  if (!interrupted) {
    ui.snapshot.nodes[0].execution = modelsFor('group');
    stream.enqueue(Buffer.concat([frame('execution', executionRow(ui.snapshot, 'root', ui.snapshot.nodes[0].execution)),
      frame('snapshot', ui.snapshot)]));
    await until(() => roleText(ui, 'root', 'worker')?.includes('group-worker'), 'progress before EOF');
    assert.equal(ui.action('add-instance').disabled, true);
  }
  stream.close();
  if (interrupted) {
    await until(() => ui.action('system-retry'), 'interrupted stream retry');
    assert.equal(ui.action('add-instance').disabled, true);
    assert.deepEqual(rolePair(ui, 'child'), ['未同步', '未同步']);
  } else {
    await until(() => !ui.action('add-instance').disabled, 'complete stream finalization');
    assert.match(roleText(ui, 'root', 'org-eval'), /group-router/);
    assert.match(roleText(ui, 'child', 'worker'), /研发-worker/);
  }
  assert.equal(ui.requests.filter(r => r.path === '/api/system').length, 1);
  assert.ok(ui.requests.every(r => r.method === 'GET'));
});
