import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
const catalogSource = readFileSync(new URL('./public/model-catalog.js', import.meta.url), 'utf8');
const compositionSource = readFileSync(new URL('./public/composition.js', import.meta.url), 'utf8');

const validModel = { provider: 'magpie', model: 'agy-tui/gemini-4-neon', reasoningEffort: 'high' };
const workerModel = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' };

function makeNode(id, parent = null, overrides = {}) {
  return {
    id,
    parent,
    kind: parent ? 'instance' : 'root',
    name: id === 'root' ? '集团中枢' : id,
    brainName: '贾维斯',
    description: `${id} 职责`,
    capabilities: id === 'dev' ? '研发 架构' : '日常协调',
    concurrency: 3,
    workerTools: ['read', 'grep'],
    model: { ...validModel },
    roleModels: { router: { ...validModel }, worker: { ...workerModel } },
    execution: { maxWorkers: 4, evalModel: { ...validModel }, workerModel: { ...workerModel } },
    ...overrides,
  };
}

function makeFixture({
  nodes = [
    makeNode('root', null, { name: '集团中枢' }),
    makeNode('dev', 'root', { name: '研发管理部' }),
    makeNode('qa', 'dev', { name: '测试验收部' }),
  ],
  instances = [
    { instanceId: 'root', phase: 'running', pid: 101, generation: 2, startup: { state: 'blocked', stage: 'github', elapsedMs: 320, stages: [] } },
    { instanceId: 'dev', phase: 'stopped', pid: null, generation: 0 },
    { instanceId: 'qa', phase: 'stopped', pid: null, generation: 0 },
  ],
  catalogs = {
    root: {
      complete: true,
      tools: [
        { name: 'read', label: '读取文件', group: '文件', available: true },
        { name: 'grep', label: '搜索内容', group: '文件', available: true },
        { name: 'pwsh', label: 'PowerShell', group: '命令', available: false },
      ],
      skills: [],
    },
  },
  groups = [
    { id: 'magpie', name: 'Magpie', models: [{ id: 'agy-tui/gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
  ],
} = {}) {
  return {
    groups,
    snapshot: {
      available: true,
      configured: true,
      revision: 12,
      rootId: 'root',
      nodes,
      defaults: { model: { ...validModel }, workerTools: ['read'] },
      catalogs,
      runtime: { hostPid: 9001, instances },
    },
  };
}

async function until(predicate, label = 'condition') {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await delay(5);
  }
}

async function openWorkbench(t, { fixture = makeFixture(), handleApi, directoryPreferences } = {}) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4318/jarvis/#settings/organization', runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, d = w.document, requests = [], errors = [], pollCallbacks = [];
  w.structuredClone = structuredClone;
  if (directoryPreferences) w.localStorage.setItem('superjarvis.composition.ui.v1', JSON.stringify(directoryPreferences));
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};
  const origTimeout = w.setTimeout.bind(w);
  const origClear = w.clearTimeout.bind(w);
  const pollIds = new Set();
  let seq = 1;
  w.setTimeout = (fn, ms, ...args) => {
    if (ms === 5000) {
      const id = 90000 + seq++;
      pollIds.add(id);
      pollCallbacks.push(() => fn(...args));
      return id;
    }
    return origTimeout(fn, ms, ...args);
  };
  w.clearTimeout = id => {
    if (pollIds.has(id)) pollIds.delete(id);
    else origClear(id);
  };
  w.jarvis = {
    ready: Promise.resolve(),
    state: {
      runtime: 'dsh',
      csrf: 'test-csrf',
      tasksAvailable: true,
      basic: { value: { assistantName: '贾维斯' } },
      model: { value: { endpoint: 'magpie', model: 'agy-tui/gemini-4-neon', reasoning: 'high' } },
      models: { groups: fixture.groups },
    },
    url: path => '/jarvis' + path,
    async api(path, method = 'GET', body) {
      requests.push({ path, method, body: structuredClone(body) });
      if (handleApi) {
        const custom = await handleApi(path, method, body, fixture);
        if (custom !== undefined) return structuredClone(custom);
      }
      if (path === '/api/system?view=topology' && method === 'GET') {
        return {
          ...structuredClone(fixture.snapshot),
          view: 'topology',
          nodes: fixture.snapshot.nodes.map(({ execution, ...rest }) => structuredClone(rest)),
          catalogs: {},
        };
      }
      if (path === '/api/system' && method === 'GET') {
        return structuredClone(fixture.snapshot);
      }
      if (path.startsWith('/api/tasks?') && method === 'GET') {
        return { organizations: fixture.snapshot.nodes.map(n => ({ instanceId: n.id, items: [] })) };
      }
      const detailMatch = /^\/api\/system\/([^/]+)$/.exec(path);
      if (detailMatch && method === 'GET') {
        const id = decodeURIComponent(detailMatch[1]);
        const rt = fixture.snapshot.runtime.instances.find(i => i.instanceId === id);
        return { available: true, revision: fixture.snapshot.revision, instanceId: id, runtime: rt, stateAvailable: rt?.phase === 'running', counts: { workersRunning: 0, openTickets: 0 }, lifecycle: [] };
      }
      const ctrlMatch = /^\/api\/system\/([^/]+)\/(start|stop|restart)$/.exec(path);
      if (ctrlMatch && method === 'POST') {
        const id = decodeURIComponent(ctrlMatch[1]);
        const action = ctrlMatch[2];
        const nextPhase = action === 'stop' ? 'stopped' : 'running';
        const existing = fixture.snapshot.runtime.instances.find(i => i.instanceId === id);
        if (existing) {
          existing.phase = nextPhase;
          existing.pid = action === 'stop' ? null : (existing.pid || 400) + 1;
          existing.generation = (existing.generation || 0) + (action === 'stop' ? 0 : 1);
          if (action === 'stop') delete existing.startup;
        } else {
          fixture.snapshot.runtime.instances.push({ instanceId: id, phase: nextPhase, pid: 401, generation: 1 });
        }
        return { ...structuredClone(fixture.snapshot), view: 'topology', catalogs: {} };
      }
      throw new Error(`Unexpected API ${method} ${path}`);
    },
  };
  w.addEventListener('error', e => { errors.push(String(e.error || e.message)); e.preventDefault(); });
  t.after(() => { w.close(); assert.deepEqual(errors, []); });

  for (const src of [catalogSource, compositionSource]) {
    const s = d.createElement('script');
    s.textContent = src;
    d.body.append(s);
  }
  d.getElementById('settings-page').hidden = false;
  const page = d.getElementById('composition-page');
  page.hidden = false;
  w.addEventListener('hashchange', () => w.compositionUI.render(w.location.hash));
  w.compositionUI.render('#settings/organization');
  await until(() => page.querySelector('#org-rail-list .org-rail-item'), 'workbench rendered');
  return {
    w, d, page, fixture, requests, pollCallbacks,
    query: sel => page.querySelector(sel),
    queryAll: sel => [...page.querySelectorAll(sel)],
    action: (name, id) => page.querySelector(`[data-action="${name}"]${id !== undefined ? `[data-id="${id}"]` : ''}`),
  };
}

test('org directory rail filters hierarchically, selects orgs, and respects unsaved editor guard', async t => {
  const ui = await openWorkbench(t);
  const rail = ui.query('#org-directory-rail');
  assert.equal(rail.hidden, false);
  assert.match(ui.query('[data-rail-summary]').textContent, /3 组织/);
  assert.deepEqual(ui.queryAll('#org-rail-list [data-rail-org]').map(el => el.dataset.railOrg), ['root', 'dev', 'qa']);

  ui.action('rail-filter', 'running').click();
  assert.deepEqual(ui.queryAll('#org-rail-list [data-rail-org]').map(el => el.dataset.railOrg), []);
  ui.action('rail-filter', 'issue').click();
  assert.deepEqual(ui.queryAll('#org-rail-list [data-rail-org]').map(el => el.dataset.railOrg), ['root']);
  ui.action('rail-filter', 'stopped').click();
  assert.deepEqual(ui.queryAll('#org-rail-list [data-rail-org]').map(el => el.dataset.railOrg), ['dev', 'qa']);
  ui.action('rail-filter', 'all').click();

  const search = ui.query('#org-rail-search');
  search.focus();
  search.value = '研发';
  search.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  assert.equal(ui.d.activeElement, search, 'filtering keeps search input focus');
  assert.deepEqual(ui.queryAll('#org-rail-list [data-rail-org]').map(el => el.dataset.railOrg), ['dev']);

  search.value = '';
  search.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.action('rail-select', 'dev').click();
  await until(() => ui.query('[data-current-instance]')?.dataset.currentInstance === 'dev', 'select dev');

  ui.action('edit', 'dev').click();
  await until(() => ui.query('#unit-form'), 'open dev editor');
  const nameField = ui.query('#unit-form [name="name"]');
  nameField.value = '研发部-未保存草稿';
  nameField.dispatchEvent(new ui.w.Event('input', { bubbles: true }));

  ui.action('rail-select', 'qa').click();
  assert.ok(ui.query('#leave-request'), 'unsaved edit prompts before switching org from rail');
  assert.equal(ui.query('#unit-form [name="name"]').value, '研发部-未保存草稿');
  ui.action('discard').click();
  await until(() => ui.query('[data-current-instance]')?.dataset.currentInstance === 'qa', 'switched after discard');
});

test('overview switches cleanly between topology canvas and scannable list view', async t => {
  const ui = await openWorkbench(t);
  assert.ok(ui.query('#topology-canvas'), 'topology view is active by default');
  assert.equal(ui.query('#org-list-view'), null);

  ui.action('overview-mode', 'list').click();
  const listView = ui.query('#org-list-view');
  assert.ok(listView, 'list view renders');
  assert.equal(ui.query('#topology-canvas'), null);
  assert.equal(ui.queryAll('[data-list-org]').length, 3);
  assert.match(listView.textContent, /Gemini 4 Neon/);
  assert.match(listView.textContent, /DeepSeek Flash/);
  assert.match(listView.textContent, /最多同时执行 4/);

  ui.action('overview-mode', 'topology').click();
  assert.ok(ui.query('#topology-canvas'), 'switches back to topology cleanly');
  assert.equal(ui.query('#org-list-view'), null);
});

test('topology opens only the selected branch, counts all descendants and resets to the focused brain', async t => {
  const nodes = [
    makeNode('root'), makeNode('branch', 'root'), makeNode('child', 'branch'),
    makeNode('leaf', 'child'), makeNode('sibling', 'root'),
  ];
  const instances = nodes.map(({ id }) => ({ instanceId: id, phase: 'stopped' }));
  const ui = await openWorkbench(t, { fixture: makeFixture({ nodes, instances }) });
  const brains = () => ui.queryAll('#topology-tree [data-brain-id]').map(el => el.dataset.brainId);
  const portals = () => ui.queryAll('[data-proxy-target]').map(el => el.dataset.proxyTarget);
  const toggle = id => ui.action('topology-toggle', id);

  assert.deepEqual(brains(), ['root']);
  assert.deepEqual(portals(), ['branch', 'sibling']);
  assert.equal(toggle('branch').getAttribute('aria-expanded'), 'false');
  assert.equal(toggle('sibling').getAttribute('aria-expanded'), 'false');
  assert.equal(toggle('branch').querySelector('.proxy-child-count').textContent, '+2');
  assert.equal(toggle('sibling').querySelector('.proxy-child-count'), null);

  toggle('branch').querySelector('.proxy-child-count').click();
  assert.deepEqual(brains(), ['root', 'branch']);
  assert.deepEqual(portals(), ['branch', 'sibling', 'child']);
  assert.equal(toggle('branch').getAttribute('aria-expanded'), 'true');
  assert.equal(toggle('sibling').getAttribute('aria-expanded'), 'false');
  assert.equal(toggle('child').getAttribute('aria-expanded'), 'false');
  assert.equal(toggle('child').querySelector('.proxy-child-count').textContent, '+1');
  toggle('branch').click();
  assert.deepEqual(brains(), ['root']);
  assert.deepEqual(portals(), ['branch', 'sibling']);

  assert.equal(ui.action('topology-expand-all').textContent, '全部展开');
  ui.action('topology-expand-all').click();
  assert.deepEqual(brains(), nodes.map(node => node.id));
  assert.ok(portals().every(id => toggle(id).getAttribute('aria-expanded') === 'true'));
  assert.equal(ui.action('topology-collapse-all').textContent, '收起下级');
  ui.action('topology-collapse-all').click();
  assert.deepEqual(brains(), ['root']);
  assert.deepEqual(portals(), ['branch', 'sibling']);
  assert.ok(portals().every(id => toggle(id).getAttribute('aria-expanded') === 'false'));
  toggle('branch').click();
  ui.action('enter-instance', 'branch').click();
  assert.deepEqual(brains(), ['branch']);
  assert.deepEqual(portals(), ['child']);
  assert.ok(ui.requests.every(r => r.method === 'GET'));
});

test('polling updates the collapsed portal status and its tooltips in place', async t => {
  const ui = await openWorkbench(t);
  const branch = ui.fixture.snapshot.nodes[1];
  const runtime = ui.fixture.snapshot.runtime.instances[1];
  const portal = ui.query('[data-proxy-target="dev"]');
  const label = portal.querySelector('[data-proxy-runtime="dev"]');
  const toggle = ui.action('topology-toggle', 'dev');
  const check = (state, short, full = short) => {
    assert.equal(ui.query('[data-proxy-target="dev"]'), portal);
    assert.equal(portal.dataset.runtimeState, state);
    assert.equal(label.textContent, ' · ' + short);
    assert.equal(label.title, full);
    assert.equal(toggle.title, [branch.name, full, branch.description].join(' · '));
    assert.equal(toggle.querySelector('.proxy-child-count').textContent, '+1');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(ui.query('[data-brain-id="dev"]'), null);
  };
  check('stopped', '已停止');
  for (const [change, state, short, full] of [
    [{ sleepReason: 'idle' }, 'sleeping', '空闲休眠', '空闲休眠 · 可按需唤醒'],
    [{ phase: 'running', pid: 202 }, 'running', '运行中'],
    [{ phase: 'stopped', pid: null, explicitlyStopped: true }, 'stopped', '已手动停止'],
  ]) {
    Object.assign(runtime, change);
    const before = ui.requests.length;
    await ui.pollCallbacks.at(-1)();
    assert.ok(ui.requests.slice(before).some(r => r.path === '/api/system?view=topology'));
    check(state, short, full);
  }
  assert.ok(ui.requests.every(r => r.method === 'GET'));
});

for (const mode of ['topology', 'list']) test(`${mode} shows startup immediately when waking a sleeping organization`, async t => {
  const fixture = makeFixture();
  fixture.snapshot.runtime.instances[1].sleepReason = 'idle';
  const ui = await openWorkbench(t, { fixture });
  if (mode === 'list') ui.action('overview-mode', 'list').click();
  const label = () => ui.query(mode === 'list' ? '[data-runtime-label="dev"]' : '[data-proxy-runtime="dev"]');
  const prefix = mode === 'list' ? '' : ' · ';
  assert.equal(label().textContent, prefix + (mode === 'list' ? '空闲休眠 · 可按需唤醒' : '空闲休眠'));
  ui.query('[data-rail-org="dev"] [data-action="rail-start"]').click();
  assert.equal(label().title, '启动中');
  assert.equal(label().textContent, prefix + '启动中');
  await until(() => label().textContent === prefix + '运行中', 'wake completed');
  assert.equal(label().title, '运行中');
});

test('the list aligns six columns with checkboxes, hierarchy depth, one-line descriptions and three model rows', async t => {
  const fixture = makeFixture();
  const description = '整理“示例”与 <记录>，核对 "内容" & 结果。'.repeat(4);
  fixture.snapshot.nodes[1].description = description;
  const ui = await openWorkbench(t, { fixture });
  const style = ui.d.createElement('style');
  style.textContent = readFileSync(new URL('./public/composition.css', import.meta.url), 'utf8');
  ui.d.head.append(style);
  ui.action('overview-mode', 'list').click();
  const head = ui.query('#org-list-view .org-list-head');
  assert.ok(head.firstElementChild.querySelector('input#org-list-select-all[type="checkbox"]'));
  assert.deepEqual([...head.children].slice(1).map(el => el.textContent), ['组织与职责', '状态', '模型配置', '并发容量', '操作']);
  const grid = ui.w.getComputedStyle(head);
  assert.equal(grid.display, 'grid');
  assert.ok(grid.gridTemplateColumns);
  const rows = ui.queryAll('#org-list-view .org-list-card');
  assert.deepEqual(rows.map(row => [row.dataset.listOrg, row.dataset.depth]), [['root', '0'], ['dev', '1'], ['qa', '2']]);
  for (const row of rows) {
    const id = row.dataset.listOrg;
    const rowStyle = ui.w.getComputedStyle(row);
    assert.equal(rowStyle.display, 'grid');
    assert.equal(rowStyle.gridTemplateColumns, grid.gridTemplateColumns);
    assert.deepEqual([...row.children].slice(0, 6).map(el => el.className),
      ['org-list-cb-wrap', 'org-list-col-org', 'org-list-col-status', 'org-list-facts', 'org-list-col-cap', 'org-list-actions']);
    assert.equal(row.firstElementChild.querySelector('input.org-list-cb[type="checkbox"]').dataset.id, id);
    assert.deepEqual([...row.querySelectorAll('.org-list-facts .org-fact-row dt')].map(el => el.textContent), ['大脑', '分派', '执行']);
    assert.equal(row.querySelector('[data-worker-capacity="' + id + '"]').textContent, '最多同时执行 4 个任务');
    const actions = row.querySelector('.org-list-actions');
    assert.deepEqual([...actions.querySelectorAll(':scope > button')].map(el => el.textContent), [id === 'root' ? '停止' : '启动', '配置']);
    assert.equal(actions.querySelector(':scope > details.org-row-more > summary').textContent, '⋯');
  }
  const desc = rows[1].querySelector('.org-list-desc');
  assert.equal(desc.textContent, description);
  assert.equal(desc.title, description);
  const computed = ui.w.getComputedStyle(desc);
  assert.equal(computed.whiteSpace, 'nowrap');
  assert.equal(computed.overflow, 'hidden');
  assert.equal(computed.textOverflow, 'ellipsis');
});

function makeListFixture() {
  const nodes = [
    makeNode('root'), makeNode('branch', 'root'), makeNode('child', 'branch'),
    makeNode('leaf', 'child'), makeNode('sibling', 'root'),
  ];
  const instances = nodes.map(({ id }) => ({ instanceId: id, phase: 'stopped' }));
  return makeFixture({ nodes, instances });
}

const listRows = ui => ui.queryAll('[data-list-org]').map(row => row.dataset.listOrg);
const listPreferences = ui => JSON.parse(ui.w.localStorage.getItem('superjarvis.composition.ui.v1'));

test('list folds count every descendant and survive reload independently of the directory', async t => {
  const fixture = makeListFixture();
  const ui = await openWorkbench(t, { fixture });
  const all = fixture.snapshot.nodes.map(item => item.id);
  ui.action('toggle-rail-branch', 'child').click();
  ui.action('overview-mode', 'list').click();
  assert.deepEqual(listRows(ui), all);
  assert.equal(ui.action('toggle-list-branch', 'leaf'), null);
  const toggle = id => ui.action('toggle-list-branch', id);
  toggle('branch').focus();
  toggle('branch').click();
  assert.deepEqual(listRows(ui), ['root', 'branch', 'sibling']);
  assert.equal(ui.query('[data-list-org="branch"] .proxy-child-count').textContent, '+2');
  assert.equal(toggle('branch').getAttribute('aria-expanded'), 'false');
  assert.equal(ui.d.activeElement, toggle('branch'));
  assert.deepEqual(listPreferences(ui).foldedIds, ['child']);
  assert.deepEqual(listPreferences(ui).listFoldedIds, ['branch']);

  const restored = await openWorkbench(t, { fixture, directoryPreferences: listPreferences(ui) });
  restored.action('overview-mode', 'list').click();
  assert.deepEqual(listRows(restored), listRows(ui));
  restored.action('toggle-list-branch', 'branch').click();
  assert.deepEqual(listRows(restored), all);
  assert.equal(restored.query('[data-list-org="branch"] .proxy-child-count'), null);

  const foldAll = () => restored.action('toggle-all-list-branches');
  foldAll().focus();
  foldAll().click();
  assert.deepEqual(listRows(restored), ['root', 'branch', 'sibling']);
  assert.deepEqual(listPreferences(restored).listFoldedIds.sort(), ['branch', 'child']);
  assert.equal(restored.d.activeElement, foldAll());
  foldAll().click();
  assert.deepEqual(listRows(restored), all);
  restored.action('toggle-list-branch', 'root').click();
  assert.deepEqual(listRows(restored), ['root']);
  assert.equal(foldAll().textContent, '全部展开');
  foldAll().click();
  assert.deepEqual(listRows(restored), all);
  assert.deepEqual(listPreferences(restored).listFoldedIds ?? [], []);
  assert.deepEqual(listPreferences(restored).foldedIds, ['child']);
  assert.ok([...ui.requests, ...restored.requests].every(r => r.method === 'GET'));
});

test('list status filters show hidden descendants and track runtime changes without changing folds', async t => {
  const fixture = makeListFixture();
  const [root, branch, child, leaf, sibling] = fixture.snapshot.runtime.instances;
  Object.assign(root, { phase: 'running', startup: { state: 'blocked' } });
  branch.phase = 'starting';
  child.phase = 'running';
  leaf.sleepReason = 'idle';
  sibling.phase = 'failed';
  const ui = await openWorkbench(t, { fixture });
  ui.action('overview-mode', 'list').click();
  ui.action('toggle-list-branch', 'root').click();
  const filter = status => ui.action('list-filter', status);
  const show = (status, ids) => {
    filter(status).focus();
    filter(status).click();
    assert.equal(filter(status).getAttribute('aria-pressed'), 'true');
    assert.equal(ui.d.activeElement, filter(status));
    assert.deepEqual(listRows(ui), ids);
  };
  show('running', ['child']);
  assert.ok(ui.action('toggle-all-list-branches').disabled);
  assert.equal(ui.action('toggle-list-branch', 'child'), null);
  show('stopped', []);
  assert.ok(ui.query('.org-list-empty'));
  show('sleeping', ['leaf']);
  child.phase = 'stopped';
  child.sleepReason = 'idle';
  leaf.phase = 'running';
  await ui.pollCallbacks.at(-1)();
  assert.deepEqual(listRows(ui), ['child'], 'rows change even when the filter counts are identical');
  child.explicitlyStopped = true;
  await ui.pollCallbacks.at(-1)();
  assert.deepEqual(listRows(ui), []);
  assert.match(filter('stopped').textContent, /已停止 1/);
  show('stopped', ['child']);
  show('running', ['leaf']);
  show('all', ['root']);
  assert.equal(filter('all').textContent, '全部 5');
  assert.deepEqual(listPreferences(ui).listFoldedIds, ['root']);
});

test('list selection tracks visible rows, keeps hidden selections and selects whole folded branches', async t => {
  const ui = await openWorkbench(t, { fixture: makeListFixture() });
  ui.action('overview-mode', 'list').click();
  const master = () => ui.query('#org-list-select-all');
  const checked = () => ui.queryAll('.org-list-cb:checked').map(el => el.dataset.id);
  const selected = () => ui.queryAll('[data-list-org].is-selected').map(el => el.dataset.listOrg);
  ui.action('list-select-row', 'child').click();
  ui.action('list-select-row', 'leaf').click();
  assert.deepEqual(checked(), ['child', 'leaf']);
  assert.deepEqual(selected(), checked());
  assert.equal(master().checked, false);
  assert.equal(master().indeterminate, true);
  ui.action('toggle-list-branch', 'branch').click();
  assert.equal(master().indeterminate, false);
  master().click();
  assert.equal(master().checked, true);
  assert.deepEqual(checked(), ['root', 'branch', 'sibling']);
  assert.equal(ui.query('[data-list-selected-count]').textContent, '已选 5 个组织');
  master().click();
  assert.deepEqual(checked(), []);
  assert.equal(ui.query('[data-list-selected-count]').textContent, '已选 2 个组织');
  ui.action('list-clear-selection').click();
  assert.equal(ui.query('#org-list-batch-bar'), null);

  ui.query('[data-list-org="branch"] summary').click();
  ui.action('list-select-branch', 'branch').click();
  assert.equal(ui.query('[data-list-selected-count]').textContent, '已选 3 个组织');
  ui.action('toggle-list-branch', 'branch').click();
  assert.deepEqual(checked(), ['branch', 'child', 'leaf']);
  assert.equal(master().indeterminate, true);
  ui.action('list-select-visible').click();
  assert.equal(master().checked, true);
  assert.equal(master().indeterminate, false);
  ui.action('list-batch-start').click();
  assert.ok(ui.query('#org-list-batch-confirm'));
  ui.action('list-select-row', 'root').click();
  assert.equal(ui.query('#org-list-batch-confirm'), null, 'changing selection invalidates confirmation');
  ui.action('list-clear-selection').click();
  assert.deepEqual(selected(), []);
  assert.deepEqual(checked(), []);
  assert.equal(master().indeterminate, false);
  assert.ok(ui.requests.every(r => r.method === 'GET'));
});

test('polling while a checkbox has focus keeps renamed selections and forgets deleted rows and folds', async t => {
  const fixture = makeListFixture();
  const ui = await openWorkbench(t, { fixture });
  ui.action('overview-mode', 'list').click();
  ui.action('toggle-list-branch', 'child').click();
  ui.action('list-select-branch', 'branch').click();
  const retained = () => ui.action('list-select-row', 'branch');
  retained().focus();
  const snapshot = fixture.snapshot;
  snapshot.nodes[1].name = '部门 <示例> & "一"';
  snapshot.nodes.splice(2, 2);
  snapshot.runtime.instances.splice(2, 2);
  snapshot.revision++;
  await ui.pollCallbacks.at(-1)();
  assert.deepEqual(listRows(ui), ['root', 'branch', 'sibling']);
  assert.equal(ui.query('[data-list-org="branch"] h3').textContent, snapshot.nodes[1].name);
  assert.equal(retained().getAttribute('aria-label'), '选中 ' + snapshot.nodes[1].name);
  assert.equal(ui.d.activeElement, retained());
  assert.equal(retained().checked, true);
  assert.equal(ui.query('[data-list-selected-count]').textContent, '已选 1 个组织');
  assert.deepEqual(listPreferences(ui).listFoldedIds ?? [], []);
  snapshot.nodes.push(makeNode('child', 'branch'));
  snapshot.runtime.instances.push({ instanceId: 'child', phase: 'stopped' });
  snapshot.revision++;
  await ui.pollCallbacks.at(-1)();
  assert.equal(ui.action('list-select-row', 'child').checked, false);
});

test('selected controls start parents first, report progress and stop sleeping children before the root', async t => {
  const fixture = makeListFixture();
  const gate = Promise.withResolvers();
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method === 'POST' && path === '/api/system/branch/start') return gate.promise;
      if (method === 'POST' && path === '/api/system/leaf/stop') {
        const leaf = fixture.snapshot.runtime.instances.find(rt => rt.instanceId === 'leaf');
        leaf.explicitlyStopped = true;
        delete leaf.sleepReason;
      }
    },
  });
  ui.action('overview-mode', 'list').click();
  for (const id of ['leaf', 'child', 'branch', 'root']) ui.action('list-select-row', id).click();
  const posts = () => ui.requests.filter(r => r.method === 'POST').map(r => r.path);
  ui.action('list-batch-start').click();
  assert.match(ui.query('#org-list-batch-confirm').textContent, /启动.*4 个组织/);
  ui.action('list-batch-confirm-cancel').click();
  assert.deepEqual(posts(), []);
  ui.action('list-batch-start').click();
  ui.action('list-batch-confirm-go').click();
  await until(() => posts().length === 2, 'waiting for second start');
  assert.match(ui.query('#org-list-batch-bar').textContent, /启动.*1\/4.*branch/s);
  assert.equal(ui.query('#org-list-batch-bar .org-batch-results li.is-ok').textContent, '集团中枢已启动');
  gate.resolve();
  await until(() => !ui.w.compositionUI.isBusy(), 'selected start finished');
  assert.deepEqual(posts(), ['root', 'branch', 'child', 'leaf'].map(id => '/api/system/' + id + '/start'));
  assert.match(ui.query('#composition-toast').textContent, /已批量启动 4 个组织/);

  const instances = fixture.snapshot.runtime.instances;
  Object.assign(instances[3], { phase: 'stopped', sleepReason: 'idle', pid: null });
  instances[4].phase = 'running';
  await ui.pollCallbacks.at(-1)();
  ui.requests.length = 0;
  assert.equal(ui.query('[data-list-org="leaf"]').dataset.runtimeState, 'sleeping');
  ui.action('list-batch-stop').click();
  assert.match(ui.query('#org-list-batch-confirm').textContent, /停止.*4 个组织.*集团中枢.*日常对话.*中断/);
  assert.deepEqual(posts(), []);
  ui.action('list-batch-confirm-go').click();
  await until(() => !ui.w.compositionUI.isBusy(), 'selected stop finished');
  assert.deepEqual(posts(), ['leaf', 'child', 'branch', 'root'].map(id => '/api/system/' + id + '/stop'));
  assert.equal(ui.query('[data-list-org="leaf"]').dataset.runtimeState, 'stopped');
  assert.equal(ui.action('list-batch-stop').disabled, true);
  assert.equal(instances[4].phase, 'running');
});

test('selected stops skip an organization already stopped by the previous response', async t => {
  const fixture = makeListFixture();
  const [, branch, child] = fixture.snapshot.runtime.instances;
  branch.phase = child.phase = 'running';
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method === 'POST' && path === '/api/system/child/stop') branch.phase = 'stopped';
    },
  });
  ui.action('overview-mode', 'list').click();
  ui.action('list-select-row', 'branch').click();
  ui.action('list-select-row', 'child').click();
  ui.action('list-batch-stop').click();
  assert.doesNotMatch(ui.query('#org-list-batch-confirm').textContent, /中枢/);
  ui.action('list-batch-confirm-go').click();
  await until(() => !ui.w.compositionUI.isBusy(), 'selected stop rechecked');
  assert.deepEqual(ui.requests.filter(r => r.method === 'POST').map(r => r.path), ['/api/system/child/stop']);
  assert.match(ui.query('#composition-toast').textContent, /跳过 1 个组织/);
});

test('a new control snapshot removes deleted targets and supplies the next selected start revision', async t => {
  const fixture = makeListFixture();
  const { snapshot } = fixture;
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method !== 'POST' || path !== '/api/system/root/start') return;
      snapshot.runtime.instances[0].phase = 'running';
      snapshot.nodes.splice(3, 1);
      snapshot.runtime.instances.splice(3, 1);
      snapshot.nodes.at(-1).name = '部门二';
      snapshot.revision++;
      return { ...snapshot, view: 'topology', catalogs: {}, nodes: snapshot.nodes.map(({ execution, ...item }) => item) };
    },
  });
  ui.action('overview-mode', 'list').click();
  for (const id of ['root', 'leaf', 'sibling']) ui.action('list-select-row', id).click();
  ui.action('list-batch-start').click();
  ui.action('list-batch-confirm-go').click();
  await until(() => !ui.w.compositionUI.isBusy(), 'selected start adopted updated organizations');
  assert.deepEqual(ui.requests.filter(r => r.method === 'POST').map(r => [r.path, r.body.revision]), [
    ['/api/system/root/start', 12], ['/api/system/sibling/start', 13],
  ]);
  assert.deepEqual(listRows(ui), ['root', 'branch', 'child', 'sibling']);
  assert.equal(ui.query('[data-list-org="sibling"] h3').textContent, '部门二');
  assert.equal(ui.query('[data-list-selected-count]').textContent, '已选 2 个组织');
  assert.equal(ui.w.jarvisCompositionHelpers.getSnapshot().revision, 13);
});

test('a selected branch does not start descendants that moved away with their parent', async t => {
  const fixture = makeListFixture();
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method === 'POST' && path === '/api/system/branch/start') {
        fixture.snapshot.nodes.find(item => item.id === 'child').parent = 'sibling';
        fixture.snapshot.revision++;
      }
    },
  });
  ui.action('overview-mode', 'list').click();
  ui.action('list-select-row', 'sibling').click();
  ui.action('rail-select', 'branch').click();
  assert.deepEqual(listRows(ui), ['branch', 'child', 'leaf']);
  assert.equal(ui.query('#org-list-batch-bar'), null, 'the previous scope cannot contribute hidden targets');
  ui.query('#org-list-select-all').click();
  ui.action('list-batch-start').click();
  ui.action('list-batch-confirm-go').click();
  await until(() => !ui.w.compositionUI.isBusy(), 'selected start rechecked the branch');
  assert.deepEqual(ui.requests.filter(r => r.method === 'POST').map(r => r.path), ['/api/system/branch/start']);
  assert.deepEqual(listRows(ui), ['branch']);
  assert.equal(ui.query('[data-list-selected-count]').textContent, '已选 1 个组织');
});

test('a pending selected stop cannot switch to a newly running organization with the same count', async t => {
  const fixture = makeListFixture();
  const [root, branch] = fixture.snapshot.runtime.instances;
  branch.phase = 'running';
  const ui = await openWorkbench(t, { fixture });
  ui.action('overview-mode', 'list').click();
  ui.action('list-select-row', 'branch').click();
  ui.action('list-select-row', 'root').click();
  ui.action('list-batch-stop').click();
  assert.match(ui.query('#org-list-batch-confirm').textContent, /停止.*1 个组织/);
  branch.phase = 'stopped';
  root.phase = 'running';
  await ui.pollCallbacks.at(-1)();
  ui.action('list-batch-confirm-go')?.click();
  assert.ok(ui.requests.every(r => r.method === 'GET'));
  ui.action('list-batch-stop').click();
  assert.match(ui.query('#org-list-batch-confirm').textContent, /集团中枢/);
});

test('selected actions stay disabled after an interrupted refresh until the service recovers', async t => {
  const fixture = makeListFixture();
  fixture.snapshot.runtime.instances[0].phase = 'running';
  let offline = false;
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (offline && method === 'GET' && path.startsWith('/api/system')) throw new Error('连接已断开');
    },
  });
  ui.action('overview-mode', 'list').click();
  ui.query('#org-list-select-all').click();
  const check = disabled => {
    for (const suffix of ['start', 'stop', 'model-open', 'cap-open']) {
      assert.equal(ui.action('list-batch-' + suffix).disabled, disabled, suffix);
    }
  };
  check(false);
  offline = true;
  await ui.pollCallbacks.at(-1)();
  check(true);
  offline = false;
  await ui.pollCallbacks.at(-1)();
  check(false);
  assert.ok(ui.requests.every(r => r.method === 'GET'));
});

test('discard during a selected start stops the queue and ignores the late response', async t => {
  const gate = Promise.withResolvers();
  const ui = await openWorkbench(t, {
    fixture: makeListFixture(),
    handleApi(path, method) {
      if (method === 'POST' && path === '/api/system/root/start') return gate.promise;
    },
  });
  ui.action('overview-mode', 'list').click();
  ui.query('#org-list-select-all').click();
  ui.action('list-batch-start').click();
  ui.action('list-batch-confirm-go').click();
  assert.equal(ui.w.compositionUI.isBusy(), true);
  const polls = ui.pollCallbacks.length;
  ui.w.compositionUI.discard();
  ui.page.hidden = true;
  gate.resolve();
  await delay(0);
  assert.equal(ui.w.compositionUI.isBusy(), false);
  assert.deepEqual(ui.requests.filter(r => r.method === 'POST').map(r => r.path), ['/api/system/root/start']);
  assert.equal(ui.query('#composition-main').childElementCount, 0);
  assert.equal(ui.query('#org-directory-rail').hidden, true);
  assert.equal(ui.pollCallbacks.length, polls);
});

test('list menus close on another menu, outside click, Escape with focus return, and action selection', async t => {
  const ui = await openWorkbench(t);
  ui.action('overview-mode', 'list').click();
  const [first, second] = ui.queryAll('.org-list-card details.org-row-more');
  const summary = second.querySelector('summary');
  const openMenus = () => ui.queryAll('.org-row-more[open]').map(menu => menu.closest('[data-list-org]').dataset.listOrg);
  assert.deepEqual(openMenus(), []);
  const opened = new Promise(resolve => first.addEventListener('toggle', resolve, { once: true }));
  first.querySelector('summary').click();
  await opened;
  assert.deepEqual(openMenus(), ['root']);
  summary.click();
  await until(() => !first.open, 'other menu closes on toggle');
  assert.deepEqual(openMenus(), ['dev']);
  ui.query('.org-list-head').click();
  assert.deepEqual(openMenus(), []);

  summary.click();
  const action = second.querySelector('.org-row-more-menu [data-action="branch-batch-request"][data-batch-action="start"]');
  action.focus();
  assert.equal(ui.d.activeElement, action);
  const escape = new ui.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  action.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.deepEqual(openMenus(), []);
  assert.equal(ui.d.activeElement, summary);

  summary.click();
  assert.equal(second.open, true);
  action.querySelector('span').click();
  assert.equal(second.open, false);
  assert.equal(ui.query('#org-batch-confirm').hidden, false);
  assert.match(ui.query('#org-batch-confirm').textContent, /启动.*2 个未运行组织/);
  assert.ok(ui.requests.every(r => r.method === 'GET'), 'opening the confirmation does not start a branch');
});

test('the last clicked list menu stays open even when both toggle events are queued', async t => {
  const ui = await openWorkbench(t);
  ui.action('overview-mode', 'list').click();
  const [first, second] = ui.queryAll('.org-list-card details.org-row-more');
  const toggled = new Promise(resolve => second.addEventListener('toggle', resolve, { once: true }));
  first.querySelector('summary').click();
  second.querySelector('summary').click();
  await toggled;
  assert.equal(first.open, false);
  assert.equal(second.open, true);
});

test('the list renders unknown service node kinds only as ordinary organization tiles', async t => {
  const fixture = makeFixture();
  fixture.snapshot.nodes[1].kind = 'instance" data-untrusted-kind="unexpected';
  const ui = await openWorkbench(t, { fixture });
  ui.action('overview-mode', 'list').click();
  assert.ok(ui.query('[data-list-org="root"] .icon-tile.root'));
  assert.equal(ui.query('[data-list-org="dev"] .icon-tile').className, 'icon-tile instance');
  assert.equal(ui.query('[data-untrusted-kind]'), null);
});

test('inline quick start/stop works without switching org and batch start/stop confirms and reports partial failures', async t => {
  const fixture = makeFixture();
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (path === '/api/system/qa/start' && method === 'POST') {
        throw Object.assign(new Error('测试部配置受限'), { status: 400 });
      }
      return undefined;
    },
  });

  // Inline start dev directly from rail while root remains selected.
  assert.equal(ui.query('[data-current-instance]').dataset.currentInstance, 'root');
  ui.action('rail-start', 'dev').click();
  await until(() => ui.query('[data-rail-status="dev"]')?.textContent === '运行中', 'inline dev start');
  assert.equal(ui.query('[data-current-instance]').dataset.currentInstance, 'root');

  // Batch start requires confirmation. Reset dev to stopped first.
  fixture.snapshot.runtime.instances.find(i => i.instanceId === 'dev').phase = 'stopped';
  fixture.snapshot.runtime.instances.find(i => i.instanceId === 'dev').pid = null;
  await ui.pollCallbacks.at(-1)();
  assert.equal(ui.query('[data-rail-status="dev"]')?.textContent, '已停止');

  ui.requests.length = 0;
  ui.action('batch-request', 'start').click();
  const confirmBox = ui.query('#org-batch-confirm');
  assert.equal(confirmBox.hidden, false);
  assert.match(confirmBox.textContent, /2 个未运行的组织/);

  ui.action('batch-confirm').click();
  await until(() => confirmBox.hidden && ui.query('[data-rail-status="dev"]')?.textContent === '运行中', 'batch start done');
  const startCalls = ui.requests.filter(r => r.method === 'POST').map(r => r.path);
  assert.deepEqual(startCalls, ['/api/system/dev/start', '/api/system/qa/start'], 'batch start runs top-down and continues past error');
  assert.match(ui.query('#composition-toast').textContent, /1\/2 成功.*测试部配置受限/);

  // Batch stop runs bottom-up (dev then root).
  ui.requests.length = 0;
  ui.action('batch-request', 'stop').click();
  assert.match(ui.query('#org-batch-confirm').textContent, /2 个运行中的组织/);
  ui.action('batch-confirm').click();
  await until(() => ui.query('#org-batch-confirm').hidden && ui.query('[data-rail-status="root"]')?.textContent === '已停止', 'batch stop done');
  const stopCalls = ui.requests.filter(r => r.method === 'POST').map(r => r.path);
  assert.deepEqual(stopCalls, ['/api/system/dev/stop', '/api/system/root/stop'], 'batch stop runs children before parent');
});

test('a synchronous toast failure cannot leak the startup lock, and a missing toast does not block the retry', async t => {
  const ui = await openWorkbench(t);
  const toast = ui.query('#composition-toast');
  const h = ui.w.jarvisCompositionHelpers;
  let failedWhileBusy = false;
  Object.defineProperty(toast, 'textContent', {
    configurable: true,
    set() {
      delete toast.textContent;
      failedWhileBusy = h.isBusy();
      throw new Error('消息暂时无法显示');
    },
  });
  ui.action('rail-start', 'dev').click();
  await until(() => !h.isBusy(), 'failed start released its lock');
  assert.equal(failedWhileBusy, true);
  assert.equal(ui.requests.some(r => r.method === 'POST'), false);
  toast.remove();
  ui.action('rail-start', 'dev').click();
  await until(() => !h.isBusy() && h.runtimeOf('dev').phase === 'running', 'retry after failure');
  assert.deepEqual(ui.requests.filter(r => r.method === 'POST').map(r => r.path), ['/api/system/dev/start']);
});

test('batch stop distinguishes stopping and cleanup from a confirmed stop', async t => {
  const fixture = makeFixture({ instances: ['root','dev','qa'].map((instanceId,i) => ({instanceId, phase:'running', pid:400+i})) });
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method !== 'POST' || !path.endsWith('/stop')) return;
      const runtime = fixture.snapshot.runtime.instances.find(item => path === '/api/system/' + item.instanceId + '/stop');
      if (runtime.instanceId === 'dev') runtime.phase = 'stopping';
      else Object.assign(runtime, { phase:'stopped', pid:null, cleanupPending:runtime.instanceId === 'qa' });
      return { ...fixture.snapshot, view:'topology' };
    },
  });
  ui.action('batch-request','stop').click();
  ui.action('batch-confirm').click();
  await until(() => ui.query('#org-batch-confirm').hidden, 'stop requests sent');
  assert.equal(ui.query('#composition-toast').textContent, '已发起停止 3 个组织，1 个已停止，1 个停止中，1 个等待清理');
  assert.equal(ui.query('[data-rail-status="dev"]').textContent, '停止中');
  assert.equal(ui.query('[data-rail-status="qa"]').textContent, '停止未完成');
  assert.equal(ui.query('[data-rail-status="root"]').textContent, '已停止');
});

test('batch start distinguishes accepted requests from running organizations for both startup signals', async t => {
  const fixture = makeFixture();
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method !== 'POST' || !path.endsWith('/start')) return;
      const runtime = fixture.snapshot.runtime.instances.find(item => path === '/api/system/' + item.instanceId + '/start');
      if (runtime.instanceId === 'dev') runtime.phase = 'starting';
      else Object.assign(runtime, { phase:'running', pid:402, startup:{ state:'starting' } });
      return { ...fixture.snapshot, view:'topology' };
    },
  });
  ui.action('batch-request', 'start').click();
  ui.action('batch-confirm').click();
  await until(() => ui.query('#org-batch-confirm').hidden, 'both starts accepted');
  assert.equal(ui.query('#composition-toast').textContent, '已发起启动 2 个组织，2 个启动中');
  for (const id of ['dev', 'qa']) assert.equal(ui.query(`[data-rail-status="${id}"]`).textContent, '启动中');
});

test('batch startup rechecks every remaining organization against the preceding start response', async t => {
  const ids = ['root','stopping','running','cleanup','blocked','starting','ready','eligible'];
  const fixture = makeFixture({
    nodes:ids.map(id=>makeNode(id,id === 'root' ? null : 'root')),
    instances:ids.map(instanceId=>({instanceId,phase:'stopped'})),
  });
  const ui = await openWorkbench(t,{
    fixture,
    handleApi(path,method) {
      if (path !== '/api/system/root/start' || method !== 'POST') return;
      const instances = fixture.snapshot.runtime.instances;
      for (const rt of instances) {
        if (rt.instanceId === 'root') Object.assign(rt,{phase:'running',pid:400});
        else if (rt.instanceId === 'cleanup') rt.cleanupPending = true;
        else if (rt.instanceId === 'blocked') rt.startup = {state:'blocked'};
        else if (rt.instanceId !== 'eligible') rt.phase = rt.instanceId;
      }
      return {...fixture.snapshot,view:'topology'};
    },
  });
  ui.action('batch-request','start').click();
  ui.action('batch-confirm').click();
  await until(()=>ui.query('#org-batch-confirm').hidden,'batch rechecked each organization');
  assert.deepEqual(ui.requests.filter(r=>r.method === 'POST').map(r=>r.path),[
    '/api/system/root/start','/api/system/eligible/start',
  ]);
  const message = ui.query('#composition-toast').textContent;
  assert.match(message,/2 个已启动.*跳过 6 个组织/);
  assert.doesNotMatch(message,/请求失败|已批量启动 8 个组织/);
});

test('branch startup preserves pending and failed results in a single report', async t => {
  const fixture = makeFixture();
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method === 'POST' && path === '/api/system/dev/start') {
        fixture.snapshot.runtime.instances.find(item => item.instanceId === 'dev').phase = 'starting';
        return { ...fixture.snapshot, view:'topology' };
      }
      if (method === 'POST' && path === '/api/system/qa/start') throw new Error('请先设置模型');
    },
  });
  ui.action('rail-select', 'dev').click();
  ui.query('#org-rail-branch-batch [data-batch-action="start"]').click();
  ui.action('batch-confirm').click();
  await until(() => ui.query('#org-batch-confirm').hidden, 'pending and failed results');
  const message = ui.query('#composition-toast').textContent;
  assert.match(message, /「研发管理部」分支已发起启动 1 个组织，1 个启动中.*1 个请求失败.*测试验收部.*请先设置模型/);
  assert.doesNotMatch(message, /成功|已启动/);
});

test('runtime panel collapses technical facts, displays readiness checklist with deep links, and skips redundant steady-state DOM writes', async t => {
  const fixture = makeFixture({
    nodes: [
      makeNode('root', null, { name: '集团中枢', workerTools: ['read', 'pwsh'], executionError: '缺少工具说明' }),
      makeNode('dev', 'root', {
        name: '研发管理部',
        model: { provider: 'missing-provider', model: 'ghost-model' },
        roleModels: { router: { ...validModel }, worker: { ...workerModel } },
        workerTools: ['read'],
      }),
    ],
    instances: [
      { instanceId: 'root', phase: 'running', pid: 555, generation: 7, startup: { state: 'blocked', stage: 'github', elapsedMs: 250, stages: [] } },
      { instanceId: 'dev', phase: 'stopped', pid: null, generation: 0 },
    ],
  });
  const ui = await openWorkbench(t, { fixture });

  ui.query('[data-view="runtime"]').click();
  await until(() => ui.query('[data-runtime-instance="root"]'), 'root runtime view');
  const techDetails = ui.query('.runtime-tech-details');
  assert.ok(techDetails);
  assert.equal(techDetails.open, false, 'technical diagnostics start collapsed');
  assert.equal(ui.query('[data-runtime-pid]').textContent, '555');
  assert.equal(ui.query('[data-runtime-generation]').textContent, '7');
  assert.equal(ui.query('[data-runtime-restarts]').textContent, '6');
  assert.equal(ui.query('[data-runtime-host]').textContent, '9001');

  const readiness = ui.query('[data-runtime-readiness]');
  assert.equal(readiness.hidden, false);
  assert.match(readiness.textContent, /pwsh/);
  assert.match(readiness.textContent, /GitHub 连接检查等待设置/);
  assert.match(readiness.textContent, /缺少工具说明/);
  assert.ok(readiness.querySelector('a[href="#settings/organization/root/engine/execution"]'));
  assert.ok(readiness.querySelector('a[href="#settings/organization/root/engine/source?source=github"]'));
  assert.ok(readiness.querySelector('a[href="#settings/organization/root/engine/execution"]'));

  // Perf gate: steady-state poll without state changes performs 0 extra innerHTML writes on rail list & readiness.
  const railList = ui.query('#org-rail-list');
  let railWrites = 0, readinessWrites = 0;
  const origRailDesc = Object.getOwnPropertyDescriptor(ui.w.Element.prototype, 'innerHTML');
  Object.defineProperty(railList, 'innerHTML', {
    get: () => origRailDesc.get.call(railList),
    set: v => { railWrites++; origRailDesc.set.call(railList, v); },
  });
  Object.defineProperty(readiness, 'innerHTML', {
    get: () => origRailDesc.get.call(readiness),
    set: v => { readinessWrites++; origRailDesc.set.call(readiness, v); },
  });
  await ui.pollCallbacks.at(-1)();
  await ui.pollCallbacks.at(-1)();
  assert.equal(railWrites, 0, 'steady-state poll writes 0 rail list updates');
  assert.equal(readinessWrites, 0, 'steady-state poll writes 0 readiness updates');

  // Check missing model flagged on child org too.
  ui.action('rail-select', 'dev').click();
  await until(() => ui.query('[data-current-instance]')?.dataset.currentInstance === 'dev', 'enter dev');
  ui.query('[data-view="runtime"]').click();
  await until(() => ui.query('[data-runtime-instance="dev"]'), 'dev runtime view');
  assert.match(ui.query('[data-runtime-readiness]').textContent, /missing-provider\/ghost-model/);
  assert.ok(readiness || ui.query('[data-runtime-readiness] a[href="#settings/organization/dev/jarvis"]'));
});

test('sub-department removal hides from root, enforces hierarchy/running blockers with inline stop, and confirms by typed name without dirtying form', async t => {
  const fixture = makeFixture();
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method, body) {
      if (path === '/api/system' && method === 'PUT') {
        assert.ok(Array.isArray(body.nodes), 'deletion submits full nodes list');
        fixture.snapshot.nodes = body.nodes.map(n => ({ ...n, execution: { maxWorkers: 4 } }));
        fixture.snapshot.revision++;
        return structuredClone(fixture.snapshot);
      }
      return undefined;
    },
  });

  // Root must never expose sub-department delete zone.
  ui.action('edit', 'root').click();
  await until(() => ui.query('#unit-form'), 'open root editor');
  assert.equal(ui.query('[data-org-delete-zone]'), null);
  ui.action('cancel-edit').click();
  await until(() => !ui.query('#unit-form'), 'back to root overview');

  // Dev has child 'qa', so delete is blocked cleanly.
  ui.action('rail-config', 'dev').click();
  await until(() => ui.query('#unit-form'), 'open dev editor');
  const devZone = ui.query('[data-org-delete-zone]');
  assert.ok(devZone);
  assert.match(devZone.textContent, /仍有 1 个下级部门（测试验收部）/);
  assert.equal(ui.action('delete-org-open', 'dev').disabled, true);
  ui.action('cancel-edit').click();
  await until(() => !ui.query('#unit-form'), 'back from dev editor');

  // QA has running ancestor? Wait: QA's direct parent is stopped 'dev', make 'dev' running to test active blocker & inline stop.
  fixture.snapshot.runtime.instances.find(i => i.instanceId === 'dev').phase = 'running';
  fixture.snapshot.runtime.instances.find(i => i.instanceId === 'dev').pid = 777;
  await ui.pollCallbacks.at(-1)();

  ui.action('rail-config', 'qa').click();
  await until(() => ui.query('#unit-form'), 'open qa editor');
  const qaZone = ui.query('[data-org-delete-zone]');
  assert.match(qaZone.textContent, /请先停止以下组织，再移除部门：研发管理部/);
  assert.equal(ui.action('delete-org-open', 'qa').disabled, true);

  // Stop parent inline from inside the danger zone and confirm blocker clears automatically.
  ui.action('rail-stop', 'dev').click();
  await until(() => !ui.action('delete-org-open', 'qa').disabled, 'danger zone unblocks once parent stops');

  // Opening confirm & typing department name must NOT mark #unit-form dirty.
  ui.action('delete-org-open', 'qa').click();
  const input = ui.query('#org-delete-confirm-input');
  const confirmBtn = ui.action('delete-org-confirm', 'qa');
  assert.equal(confirmBtn.disabled, true);
  assert.equal(ui.query('#draft-indicator').textContent, '保存当前组织设置');

  input.value = '错误名称';
  input.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  assert.equal(confirmBtn.disabled, true);

  input.value = '测试验收部';
  input.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  assert.equal(confirmBtn.disabled, false);
  assert.equal(ui.query('#draft-indicator').textContent, '保存当前组织设置', 'typed confirmation never dirties unit form');

  confirmBtn.click();
  await until(() => ui.query('[data-current-instance]')?.dataset.currentInstance === 'dev', 'navigated to parent after removal');
  assert.deepEqual(ui.queryAll('#org-rail-list [data-rail-org]').map(el => el.dataset.railOrg), ['root', 'dev']);
  assert.match(ui.query('#composition-toast').textContent, /已移除部门「测试验收部」/);
});

test('sub-department removal handles 409 conflict without losing draft or crashing', async t => {
  const fixture = makeFixture({
    instances: [
      { instanceId: 'root', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'dev', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'qa', phase: 'stopped', pid: null, generation: 0 },
    ],
  });
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (path === '/api/system' && method === 'PUT') {
        fixture.snapshot.revision = 99;
        throw Object.assign(new Error('系统配置已更新，请重新读取'), { status: 409 });
      }
      return undefined;
    },
  });

  ui.action('rail-config', 'qa').click();
  await until(() => ui.query('#unit-form'), 'open qa');
  ui.action('delete-org-open', 'qa').click();
  const input = ui.query('#org-delete-confirm-input');
  input.value = '测试验收部';
  input.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.action('delete-org-confirm', 'qa').click();

  await until(() => !ui.query('#org-delete-error').hidden, 'shows 409 error inside danger zone');
  assert.match(ui.query('#org-delete-error').textContent, /系统配置已更新/);
  assert.equal(ui.query('#unit-form').inert, false);
});

test('topology, list view, readiness check, and editor shortcuts prefer effective execution models and expose 1-click links', async t => {
  const staleModel = { provider: 'desktop:local-astra62', model: 'codex/gpt-6.2-astra' };
  const fixture = makeFixture({
    nodes: [
      makeNode('root', null, {
        name: '集团中枢',
        roleModels: { router: { ...staleModel }, worker: { ...staleModel } },
        execution: { maxWorkers: 4, evalModel: { ...validModel }, workerModel: { ...workerModel } },
      }),
      makeNode('dev', 'root', {
        name: '研发管理部',
        roleModels: { router: { ...staleModel }, worker: { ...staleModel } },
        execution: { maxWorkers: 4, evalModel: { ...validModel }, workerModel: { ...workerModel } },
      }),
    ],
    instances: [
      { instanceId: 'root', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'dev', phase: 'stopped', pid: null, generation: 0 },
    ],
  });
  const ui = await openWorkbench(t, { fixture });

  const workerModelLine = ui.query('[data-worker-id="workers:root"] [data-worker-model="root"]');
  assert.ok(workerModelLine, 'topology worker card displays effective worker model');
  assert.match(workerModelLine.textContent, /DeepSeek Flash/);
  assert.doesNotMatch(workerModelLine.textContent, /codex/);
  assert.equal(ui.action('topology-worker-config', 'root').title, '更换任务执行模型、工具与技能');

  ui.action('overview-mode', 'list').click();
  const devCard = ui.query('[data-list-org="dev"]');
  assert.match(devCard.textContent, /DeepSeek Flash/);
  assert.match(devCard.querySelector('[data-org-eval-model="dev"]').textContent, /Gemini 4 Neon.*high/);
  assert.doesNotMatch(devCard.textContent, /codex/);
  const devEditLinks = [...devCard.querySelectorAll('.org-model-edit')].map(el => el.getAttribute('href'));
  assert.deepEqual(devEditLinks, ['#settings/organization/dev/jarvis', '#settings/organization/dev/organization?focus=router', '#settings/organization/dev/engine/execution']);
  const rootEditLinks = [...ui.query('[data-list-org="root"]').querySelectorAll('.org-model-edit')].map(el => el.getAttribute('href'));
  assert.deepEqual(rootEditLinks, ['#settings/model', '#settings/organization/root/organization?focus=router', '#settings/organization/root/engine/execution']);

  devCard.querySelector('.org-row-more > summary').click();
  ui.query('[data-view="runtime"][data-instance-id="dev"]').click();
  assert.equal(devCard.querySelector('.org-row-more').open, false);
  await until(() => ui.query('[data-runtime-instance="dev"]'), 'dev runtime view');
  assert.match(ui.query('[data-runtime-readiness]').textContent, /就绪检查通过/);

  ui.action('rail-config', 'dev').click();
  await until(() => ui.query('#unit-form'), 'open dev editor');
  const shortcuts = ui.query('[data-org-model-shortcuts]');
  assert.ok(shortcuts, 'basic tab renders model shortcuts');
  assert.ok(ui.query('[data-router-model-host]'), 'basic tab exposes the Router model editor outside task-engine tabs');
  const shortcutLinks = [...shortcuts.querySelectorAll('.org-model-edit')].map(el => el.getAttribute('href'));
  assert.deepEqual(shortcutLinks, [
    '#settings/organization/dev/jarvis',
    '#settings/organization/dev/organization?focus=router',
    '#settings/organization/dev/engine/execution',
  ]);
  assert.match(shortcuts.textContent, /DeepSeek Flash/);
  assert.match(shortcuts.textContent, /Gemini 4 Neon/);
});

test('inline start shows instant spinner and loading feedback while POST is in flight and clears on settle', async t => {
  let release;
  const fixture = makeFixture({
    instances: [
      { instanceId: 'root', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'dev', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'qa', phase: 'stopped', pid: null, generation: 0 },
    ],
  });
  const ui = await openWorkbench(t, {
    fixture,
    async handleApi(path, method) {
      if (path === '/api/system/dev/start' && method === 'POST') {
        await new Promise(resolve => { release = resolve; });
        fixture.snapshot.runtime.instances.find(i => i.instanceId === 'dev').phase = 'running';
        fixture.snapshot.runtime.instances.find(i => i.instanceId === 'dev').pid = 321;
        return { ...structuredClone(fixture.snapshot), view: 'topology', catalogs: {} };
      }
      return undefined;
    },
  });

  ui.action('overview-mode', 'list').click();
  const listCtrl = ui.query('[data-list-org="dev"] [data-action="rail-start"]');
  assert.ok(listCtrl);
  listCtrl.click();

  // Synchronous feedback before POST resolves.
  const railItem = ui.query('[data-rail-org="dev"]');
  const railBtn = ui.query('[data-rail-org="dev"] [data-action="rail-start"]');
  assert.equal(listCtrl.classList.contains('is-loading'), true);
  assert.equal(listCtrl.getAttribute('aria-busy'), 'true');
  assert.equal(listCtrl.disabled, true);
  assert.match(listCtrl.textContent, /启动中/);
  assert.equal(railBtn.classList.contains('is-loading'), true);
  assert.equal(railBtn.getAttribute('aria-busy'), 'true');
  assert.equal(ui.query('[data-rail-status="dev"]').textContent, '启动中');
  assert.equal(railItem.dataset.runtimeState, 'starting');
  assert.match(ui.query('#composition-toast').textContent, /正在启动 研发管理部/);

  await until(() => typeof release === 'function', 'POST entered handler');
  release();
  await until(() => ui.query('[data-rail-status="dev"]')?.textContent === '运行中', 'dev finished starting');
  const settledCtrl = ui.query('[data-list-org="dev"] .org-inline-ctrl');
  assert.equal(settledCtrl.classList.contains('is-loading'), false);
  assert.equal(settledCtrl.hasAttribute('aria-busy'), false);
  assert.equal(settledCtrl.dataset.action, 'rail-stop');
  assert.match(ui.query('#composition-toast').textContent, /研发管理部 已启动/);
});

test('blocked GitHub startup surfaces actionable 等待设置 guidance across rail, list, topology, toast, and runtime panel', async t => {
  const fixture = makeFixture({
    instances: [
      {
        instanceId: 'root',
        phase: 'running',
        pid: 101,
        generation: 1,
        startup: {
          state: 'blocked',
          stage: 'github',
          elapsedMs: 404,
          stages: [
            { stage: 'process', status: 'complete', durationMs: 390 },
            { stage: 'github', status: 'blocked', durationMs: 4 },
          ],
        },
      },
      { instanceId: 'dev', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'qa', phase: 'stopped', pid: null, generation: 0 },
    ],
  });
  const ui = await openWorkbench(t, { fixture });

  assert.equal(ui.query('[data-rail-status="root"]').textContent, '等待设置 · 缺 GitHub CLI');
  const topoBar = ui.query('[data-topology-blocked-bar]');
  assert.equal(topoBar.hidden, false);
  assert.match(topoBar.textContent, /集团中枢 · 等待设置/);
  assert.match(topoBar.textContent, /日常对话正常可用/);
  assert.equal(topoBar.querySelector('a.org-blocked-cta').getAttribute('href'), '#settings/organization/root/engine/source?source=github');

  ui.action('overview-mode', 'list').click();
  const listGuide = ui.query('[data-org-blocked-guide="root"]');
  assert.equal(listGuide.hidden, false);
  assert.match(listGuide.textContent, /待完成配置/);
  assert.match(listGuide.textContent, /GitHub 连接未完成/);
  assert.equal(listGuide.querySelector('a.org-blocked-cta').getAttribute('href'), '#settings/organization/root/engine/source?source=github');

  ui.query('[data-list-org="root"] .org-row-more > summary').click();
  ui.query('[data-list-org="root"] [data-view="runtime"]').click();
  await until(() => ui.query('[data-runtime-instance="root"]'), 'root runtime open');
  const links = [...ui.queryAll('[data-runtime-readiness] .readiness-link')].map(el => el.getAttribute('href'));
  assert.equal(links.includes('#settings/organization/root/engine/source?source=github'), true);
  assert.equal(links.includes('#settings/organization/root/engine/deployment'), true);
  assert.match(ui.query('[data-runtime-summary]').textContent, /日常对话可用/);
});

test('subtree batch control starts top-down and stops bottom-up without affecting sibling branches', async t => {
  const fixture = makeFixture({
    nodes: [
      makeNode('root', null, { name: '集团中枢' }),
      makeNode('branch-a', 'root', { name: 'TTJF-研发管理部' }),
      makeNode('a1', 'branch-a', { name: 'TTJF-需求分析部' }),
      makeNode('a2', 'branch-a', { name: 'TTJF-研发部' }),
      makeNode('branch-b', 'root', { name: 'superjarvis-研发管理部' }),
      makeNode('b1', 'branch-b', { name: '研发部' }),
    ],
    instances: [
      { instanceId: 'root', phase: 'running', pid: 101, generation: 1 },
      { instanceId: 'branch-a', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'a1', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'a2', phase: 'stopped', pid: null, generation: 0 },
      { instanceId: 'branch-b', phase: 'running', pid: 201, generation: 1 },
      { instanceId: 'b1', phase: 'running', pid: 202, generation: 1 },
    ],
  });
  const ui = await openWorkbench(t, { fixture });

  assert.equal(ui.query('#org-rail-branch-batch').hidden, true, 'root org does not render branch batch box');

  ui.action('rail-select', 'branch-a').click();
  await until(() => ui.query('[data-current-instance]')?.dataset.currentInstance === 'branch-a', 'selected branch-a');

  const branchBox = ui.query('#org-rail-branch-batch');
  assert.equal(branchBox.hidden, false);
  assert.match(branchBox.textContent, /当前分支 · TTJF-研发管理部/);
  const railBranchStart = branchBox.querySelector('[data-batch-action="start"]');
  const railBranchStop = branchBox.querySelector('[data-batch-action="stop"]');
  assert.match(railBranchStart.textContent, /启动本分支 \(3\)/);
  assert.equal(railBranchStart.disabled, false);
  assert.match(railBranchStop.textContent, /停止本分支 \(0\)/);
  assert.equal(railBranchStop.disabled, true);
  assert.ok(ui.query('.topology-command-actions [data-action="branch-batch-request"][data-batch-action="start"]'), 'commandbar renders branch start button');

  railBranchStart.click();
  const confirmBox = ui.query('#org-batch-confirm');
  assert.equal(confirmBox.hidden, false);
  assert.match(confirmBox.textContent, /依次启动「TTJF-研发管理部」及下级共 3 个未运行组织（自上而下）？/);

  ui.requests.length = 0;
  ui.action('batch-confirm').click();
  await until(() => confirmBox.hidden && ui.query('[data-rail-status="a2"]')?.textContent === '运行中', 'branch-a started');
  assert.deepEqual(
    ui.requests.filter(r => r.method === 'POST').map(r => r.path),
    ['/api/system/branch-a/start', '/api/system/a1/start', '/api/system/a2/start'],
    'subtree start executes top-down and ignores root and sibling branch-b',
  );
  assert.match(ui.query('#composition-toast').textContent, /已启动「TTJF-研发管理部」分支共 3 个组织/);
  assert.equal(branchBox.querySelector('[data-batch-action="start"]').disabled, true);
  assert.match(branchBox.querySelector('[data-batch-action="stop"]').textContent, /停止本分支 \(3\)/);
  assert.equal(branchBox.querySelector('[data-batch-action="stop"]').disabled, false);

  branchBox.querySelector('[data-batch-action="stop"]').click();
  assert.equal(confirmBox.hidden, false);
  assert.match(confirmBox.textContent, /依次停止「TTJF-研发管理部」及下级共 3 个运行中组织（自下而上）？/);

  ui.requests.length = 0;
  ui.action('batch-confirm').click();
  await until(() => confirmBox.hidden && ui.query('[data-rail-status="branch-a"]')?.textContent === '已停止', 'branch-a stopped');
  assert.deepEqual(
    ui.requests.filter(r => r.method === 'POST').map(r => r.path),
    ['/api/system/a2/stop', '/api/system/a1/stop', '/api/system/branch-a/stop'],
    'subtree stop executes bottom-up and leaves sibling branch-b untouched',
  );
  assert.equal(ui.query('[data-rail-status="branch-b"]').textContent, '运行中');
  assert.equal(ui.query('[data-rail-status="b1"]').textContent, '运行中');

  ui.action('rail-select', 'a1').click();
  await until(() => ui.query('[data-current-instance]')?.dataset.currentInstance === 'a1', 'selected leaf a1');
  assert.equal(ui.query('#org-rail-branch-batch').hidden, true, 'leaf org hides branch batch box');
});

test('onSettingsChanged, refreshDetail, and model/catalog events immediately refresh list, topology, shortcuts, and readiness without reload', async t => {
  const newModel = { provider: 'magpie', model: 'codex/gpt-6.2-astra', reasoningEffort: 'high' };
  const fixture = makeFixture({
    groups: [
      { id: 'magpie', name: 'Magpie', models: [
        { id: 'agy-tui/gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'codex/gpt-6.2-astra', name: 'GPT-6.2 Astra' },
      ] },
      { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
    ],
    instances: [
      { instanceId: 'root', phase: 'running', pid: 101, generation: 2 },
      { instanceId: 'dev', phase: 'running', pid: 102, generation: 1 },
      { instanceId: 'qa', phase: 'stopped', pid: null, generation: 0 },
    ],
  });
  let engineOpts;
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (path === '/api/system/dev' && method === 'GET') {
        const devNode = fixture.snapshot.nodes.find(n => n.id === 'dev');
        const rt = fixture.snapshot.runtime.instances.find(i => i.instanceId === 'dev');
        return {
          available: true,
          revision: fixture.snapshot.revision,
          instanceId: 'dev',
          node: structuredClone(devNode),
          runtime: structuredClone(rt),
          stateAvailable: true,
          counts: { workersRunning: 0, openTickets: 0 },
          lifecycle: [],
        };
      }
      return undefined;
    },
  });
  ui.w.superagentSettings = {
    mountSuperagentSettings(_target, opts) {
      engineOpts = opts;
      return { update() {}, isDirty: () => false, isBusy: () => false, discard() {}, unmount() {} };
    },
  };

  // Navigate to dev embedded engine settings, simulate saving Worker model + maxWorkers + Eval model without bumping revision.
  ui.w.location.hash = '#settings/organization/dev/engine/execution';
  await until(() => Boolean(engineOpts), 'embedded engine mounted');
  const devNode = fixture.snapshot.nodes.find(n => n.id === 'dev');
  devNode.execution = { evalModel: { ...workerModel }, workerModel: { ...newModel }, maxWorkers: 7, directory: '/tmp/dev' };
  ui.requests.length = 0;

  engineOpts.onSettingsChanged({ kind: 'block', block: 'executor' });
  await until(() => ui.requests.some(r => r.path === '/api/system/dev' && r.method === 'GET'), 'refetched /api/system/dev');
  await delay(10);

  // Switching to basic tab inside editor immediately reflects new Router & Worker models in orgModelShortcuts.
  ui.w.location.hash = '#settings/organization/dev/organization';
  await until(() => ui.query('[data-org-worker-model="dev"]'), 'basic tab rendered');
  assert.match(ui.query('[data-org-worker-model="dev"]').textContent, /GPT-6\.2 Astra/);
  assert.match(ui.query('[data-org-eval-model="dev"]').textContent, /DeepSeek Flash/);

  // Returning to overview list & topology immediately reflects new Worker model & concurrency without reload.
  ui.action('cancel-edit').click();
  await until(() => ui.query('[data-worker-id="workers:dev"]'), 'returned to topology overview');
  assert.match(ui.query('[data-worker-id="workers:dev"] [data-worker-model="dev"]').textContent, /GPT-6\.2 Astra/);
  assert.equal(ui.query('[data-worker-id="workers:dev"] [data-worker-capacity="dev"]').textContent, '最多同时执行 7 个任务');

  ui.action('overview-mode', 'list').click();
  await until(() => ui.query('[data-list-org="dev"]'), 'list view rendered');
  assert.match(ui.query('[data-list-org="dev"] [data-worker-model="dev"]').textContent, /GPT-6\.2 Astra/);
  assert.equal(ui.query('[data-list-org="dev"] [data-worker-capacity="dev"]').textContent, '最多同时执行 7 个任务');

  // refreshDetail merges detail.node.execution when entering Workers/Runtime view.
  devNode.execution.maxWorkers = 9;
  devNode.execution.workerModel = { ...validModel };
  ui.query('[data-list-org="dev"] .org-row-more > summary').click();
  ui.query('[data-list-org="dev"] [data-view="runtime"]').click();
  await until(() => ui.query('[data-runtime-instance="dev"]'), 'runtime opened');
  await until(() => ui.w.jarvisCompositionHelpers.node('dev')?.execution?.maxWorkers === 9, 'refreshDetail merged node execution');
  ui.action('enter-instance', 'root').click();
  await until(() => ui.query('[data-list-org="root"]'), 'list re-rendered on root');
  assert.equal(ui.query('[data-list-org="dev"] [data-worker-capacity="dev"]').textContent, '最多同时执行 9 个任务');
  assert.match(ui.query('[data-list-org="dev"] [data-worker-model="dev"]').textContent, /Gemini 4 Neon/);

  // jarvis:model-updated & jarvis:catalog-updated repaint root data-brain-model immediately.
  ui.w.jarvis.state.model.value = { endpoint: 'magpie', model: 'codex/gpt-6.2-astra', reasoning: 'high' };
  ui.d.dispatchEvent(new ui.w.Event('jarvis:model-updated'));
  await until(() => ui.query('[data-list-org="root"] [data-brain-model="root"]')?.textContent.includes('GPT-6.2 Astra'), 'root brain model repainted');
});


test('explicitly unset and unavailable Router settings never display the initial configuration as active', async t => {
  const fixture = makeFixture();
  fixture.snapshot.nodes[1].execution.evalModel = null;
  fixture.snapshot.nodes[2].execution = null;
  fixture.snapshot.nodes[2].executionError = '服务不可用';
  const ui = await openWorkbench(t, { fixture });
  ui.action('overview-mode', 'list').click();
  assert.equal(ui.query('[data-org-eval-model="dev"]').textContent, '未配置');
  assert.equal(ui.query('[data-org-eval-model="qa"]').textContent, '未同步');
  assert.equal(ui.query('[data-worker-model="qa"]').textContent, '未同步');
});

test('failed automatic recovery is retried from the list and directory without stopping delegated work', async t => {
  const fixture = makeFixture();
  const instance = fixture.snapshot.runtime.instances.find(rt => rt.instanceId === 'root');
  Object.assign(instance, { phase: 'failed', pid: null, startup: undefined, cleanupPending: true, canRetryRecovery: true, recoveryId: 'failed-attempt' });
  const posted = [];
  const ui = await openWorkbench(t, {
    fixture,
    async handleApi(path, method, body) {
      if (method !== 'POST') return;
      posted.push([path, body.recoveryId]);
      if (path !== '/api/system/root/start') throw new Error('unexpected action');
      Object.assign(instance, { phase: 'running', pid: 777, cleanupPending: false, canRetryRecovery: false });
      return { ...structuredClone(fixture.snapshot), view: 'topology' };
    },
  });
  ui.action('overview-mode', 'list').click();
  for (const mode of ['list', 'rail']) {
    const ctrl = ui.query(`[data-${mode}-org="root"] [data-action="rail-start"]`);
    assert.equal(ctrl.title, '重试恢复');
    assert.equal(ctrl.disabled, false);
  }
  ui.query('[data-rail-org="root"] [data-action="rail-start"]').click();
  await until(() => ui.query('[data-rail-status="root"]')?.textContent === '运行中', 'recovered');
  assert.equal(ui.query('[data-list-org="root"] [data-action="rail-stop"]').title, '停止');
  assert.deepEqual(posted, [['/api/system/root/start', 'failed-attempt']]);
});

test('idle sleep has its own marker, keeps stopped controls and follows runtime changes without losing the indicator', async t => {
  const fixture = makeFixture();
  const [, dev, qa] = fixture.snapshot.runtime.instances;
  dev.sleepReason = 'idle';
  Object.assign(qa, { explicitlyStopped: true, sleepReason: 'idle' });
  const ui = await openWorkbench(t, { fixture });
  const rail = id => ui.query(`[data-rail-org="${id}"]`);
  assert.equal(ui.query('[data-proxy-target="dev"]').dataset.runtimeState, 'sleeping');
  ui.action('topology-toggle', 'dev').click();
  assert.equal(ui.query('[data-brain-id="dev"]').dataset.runtimeState, 'sleeping');
  assert.match(ui.query('[data-rail-summary]').textContent, /2 停止/);
  ui.action('rail-filter', 'stopped').click();
  assert.deepEqual(ui.queryAll('[data-rail-org]').map(el => el.dataset.railOrg), ['dev', 'qa']);
  assert.equal(rail('dev').querySelector('.org-dot').getAttribute('aria-hidden'), 'true');
  assert.equal(rail('dev').querySelector('.org-rail-state').firstChild.textContent, '空闲休眠');
  assert.match(ui.action('rail-select', 'dev').title, /空闲休眠 · 可按需唤醒/);
  assert.ok(ui.action('rail-start', 'dev'));
  assert.equal(rail('qa').dataset.runtimeState, 'stopped');
  assert.equal(ui.query('[data-rail-status="qa"]').textContent, '已手动停止');
  ui.action('rail-filter', 'all').click();
  ui.action('overview-mode', 'list').click();
  const pill = ui.query('[data-runtime-label="dev"]');
  assert.ok(pill.matches('.org-list-col-status .status-pill[data-compact-runtime="1"]'));
  const marker = pill.querySelector('i');
  assert.ok(marker);
  const check = (state, text) => {
    assert.equal(rail('dev').dataset.runtimeState, state);
    assert.equal(ui.query('[data-list-org="dev"]').dataset.runtimeState, state);
    assert.equal(pill.dataset.runtimeState, state);
    assert.equal(pill.textContent, text);
    assert.equal(pill.title, text);
    assert.equal(pill.querySelector('span').firstChild.textContent, state === 'sleeping' ? '空闲休眠' : text);
    assert.equal(pill.querySelector('.sr-only')?.textContent, state === 'sleeping' ? ' · 可按需唤醒' : undefined);
    assert.equal(ui.query('[data-rail-status="dev"]').textContent, text);
    assert.equal(pill.querySelector('i'), marker);
  };
  check('sleeping', '空闲休眠 · 可按需唤醒');
  for (const [change, state, label] of [
    [{ phase: 'starting' }, 'starting', '启动中'],
    [{ phase: 'running', pid: 203 }, 'running', '运行中'],
    [{ phase: 'stopped', pid: null, explicitlyStopped: true }, 'stopped', '已手动停止'],
    [{ explicitlyStopped: false, cleanupPending: true }, 'failed', '停止未完成'],
    [{ cleanupPending: false }, 'sleeping', '空闲休眠 · 可按需唤醒'],
    [{ sleepReason: undefined }, 'stopped', '已停止'],
  ]) {
    Object.assign(dev, change);
    await ui.pollCallbacks.at(-1)();
    check(state, label);
  }
  assert.ok(ui.requests.every(r => r.method === 'GET'));
});

const batchModel = { provider: 'source', model: 'target<&">', reasoningEffort: 'low' };
const batchBlockPath = (id, block = '') => '/api/system/instances/' + encodeURIComponent(id) + '/superagent/settings' + (block ? '/' + block : '');

async function openBatchWorkbench(t, { intercept, ids = ['root', 'one', 'two', 'live'], syncRoot = true } = {}) {
  const initial = { provider: 'source', model: 'initial' };
  const fixture = makeFixture({
    nodes: ids.map(id => makeNode(id, id === 'root' ? null : 'root', {
      name: id === 'two' ? '<b>部门二</b> & "示例"' : id,
      model: { ...initial }, roleModels: { worker: initial, router: initial },
      execution: { evalModel: initial, workerModel: initial, maxWorkers: 3 },
    })),
    instances: ids.map(instanceId => ['root', 'live'].includes(instanceId)
      ? { instanceId, phase: 'running', pid: 101 } : { instanceId, phase: 'stopped' }),
    groups: [{ id: 'source', name: '示例来源', models: [
      { id: 'initial', name: '原模型' },
      { id: batchModel.model, name: '新模型', reasoning: { efforts: [{ id: 'low', name: '低' }] } },
    ] }],
  });
  const { snapshot } = fixture;
  const blocks = new Map(ids.map((id, i) => [id, {
    eval: { revision: i + 1, value: { model: initial, mode: 'auto', timeoutSeconds: 180 } },
    executor: { revision: i + 8, value: { model: initial, maxWorkers: 3, directory: '/sample/' + id, prepare: 'sample', blockedCommands: ['sample'] } },
  }]));
  const ui = await openWorkbench(t, {
    fixture,
    async handleApi(path, method, body) {
      const custom = await intercept?.(path, method, body, snapshot, blocks);
      if (custom !== undefined) return custom;
      if (path === '/api/model' && method === 'PUT') {
        if (syncRoot) {
          snapshot.nodes[0].model = { provider: body.value.endpoint, model: body.value.model,
            ...(body.value.reasoning === 'default' ? {} : { reasoningEffort: body.value.reasoning }) };
          snapshot.revision++;
        }
        return { revision: body.revision + 1, value: body.value };
      }
      if (path === '/api/system' && method === 'PUT') {
        if (body.revision !== snapshot.revision) throw Object.assign(new Error('版本冲突'), { status: 409 });
        const { id, changes } = body.update;
        const org = snapshot.nodes.find(item => item.id === id);
        if (!org || snapshot.runtime.instances.find(rt => rt.instanceId === id)?.phase !== 'stopped') throw new Error('请先停机');
        const fields = Object.keys(changes).filter(key => JSON.stringify(org[key]) !== JSON.stringify(changes[key]));
        Object.assign(org, structuredClone(changes));
        snapshot.revision++;
        return { ...snapshot, view: 'configuration', catalogs: {}, nodes: snapshot.nodes.map(({ execution, ...item }) => item),
          saved: { instanceId: id, fields, effect: 'next-start' } };
      }
      for (const [id, settings] of blocks) {
        const org = snapshot.nodes.find(n => n.id === id);
        if (method === 'GET' && path === batchBlockPath(id)) return { blocks: settings };
        if (method === 'GET' && path === '/api/system/' + encodeURIComponent(id)) {
          return { available: true, revision: snapshot.revision, instanceId: id, node: org };
        }
        for (const block of ['eval', 'executor']) {
          if (method !== 'PUT' || path !== batchBlockPath(id, block)) continue;
          const current = settings[block];
          if (body.revision !== current.revision) throw Object.assign(new Error('设置版本冲突'), { status: 409 });
          current.value = structuredClone(body.value);
          if (block === 'eval') org.execution.evalModel = current.value.model;
          else Object.assign(org.execution, { workerModel: current.value.model, maxWorkers: current.value.maxWorkers });
          return { saved: true, revision: ++current.revision, restarting: false };
        }
      }
    },
  });
  ui.w.jarvis.state.model = { revision: 5, value: { endpoint: 'source', model: 'initial', reasoning: 'default', temperature: '', maxTokens: '', timeout: '30', stream: true } };
  ui.action('overview-mode', 'list').click();
  ui.query('#org-list-select-all').click();
  const role = name => ui.query('[data-batch-role="' + name + '"]');
  const submit = () => ui.action('batch-dialog-submit');
  const results = () => ui.queryAll('#org-batch-results li');
  const finish = () => until(() => !ui.w.compositionUI.isBusy() && results().length, 'batch results');
  const escape = (target = ui.d.activeElement) => target.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const writes = () => ui.requests.filter(r => r.method === 'PUT');
  const pick = () => {
    ui.query('#org-batch-model-toggle').click();
    ui.d.getElementById('org-batch-model-model-entry').click();
    ui.d.querySelectorAll('#org-batch-model-results [data-model]')[1].click();
    ui.query('#org-batch-model-toggle').click();
    ui.d.getElementById('org-batch-model-effort-entry').click();
    ui.d.querySelector('#org-batch-model-efforts [data-effort="low"]').click();
  };
  return { ...ui, blocks, role, submit, results, finish, escape, writes, pick };
}

test('batch models use distinct chat, organization and role versions, ordered child saves and live results', async t => {
  const gate = Promise.withResolvers();
  const ui = await openBatchWorkbench(t, {
    intercept(path) { if (path === batchBlockPath('two')) return gate.promise; },
  });
  const original = structuredClone(ui.blocks);
  let updates = 0;
  ui.d.addEventListener('jarvis:model-updated', () => updates++);
  ui.action('list-batch-model-open').click();
  assert.equal(ui.role('brain').checked, false);
  for (const role of ['worker', 'router']) ui.role(role).click();
  assert.ok(ui.submit().disabled);
  for (const role of ['brain', 'router', 'worker']) ui.role(role).click();
  assert.ok(ui.query('#org-batch-skip-running').checked);
  ui.pick();
  assert.match(ui.query('#org-batch-model-toggle').textContent, /新模型.*低/);
  ui.submit().click();
  await until(() => ui.requests.some(r => r.path === batchBlockPath('two')), 'third organization pending');
  assert.equal(ui.results().length, 2);
  assert.match(ui.query('.org-batch-progress').textContent, /2\/4.*<b>部门二<\/b>/s);
  assert.ok(ui.query('#org-batch-model-toggle').disabled);
  assert.ok(ui.queryAll('#org-batch-modal button').every(el => el.disabled));
  ui.escape();
  ui.query('#org-batch-modal-host .org-modal-backdrop').click();
  ui.submit().click();
  assert.ok(ui.query('#org-batch-modal'));
  gate.resolve();
  await ui.finish();
  assert.equal(updates, 1);
  const daily = { endpoint: 'source', model: batchModel.model, reasoning: 'low', temperature: '', maxTokens: '', timeout: '30', stream: true };
  assert.deepEqual(ui.writes().filter(r => r.path === '/api/model').map(r => r.body), [{ revision: 5, value: daily }]);
  assert.deepEqual(ui.w.jarvis.state.model, { revision: 6, value: daily });
  assert.deepEqual(ui.writes().filter(r => r.path === '/api/system').map(r => r.body),
    ['one', 'two'].map((id, i) => ({ revision: 13 + i, update: { id, changes: { model: batchModel } } })));
  assert.equal(ui.w.jarvisCompositionHelpers.getSnapshot().revision, 15);
  assert.equal(ui.writes().length, 11);
  for (const [id, settings] of original) {
    for (const key of ['eval', 'executor']) {
      assert.deepEqual(ui.writes().find(r => r.path === batchBlockPath(id, key))?.body, {
        revision: settings[key].revision, value: { ...settings[key].value, model: batchModel },
      });
    }
    for (const attr of ['data-org-eval-model', 'data-worker-model']) assert.match(ui.query('[' + attr + '="' + id + '"]').textContent, /新模型/);
    assert.match(ui.query('[data-brain-model="' + id + '"]').textContent, id === 'live' ? /原模型/ : /新模型/);
  }
  assert.match(ui.results().at(-1).textContent, /大脑已跳过.*分派已更新.*执行已更新/);
  assert.equal(ui.query('#org-batch-modal b'), null);
  assert.equal(ui.results()[2].querySelector('strong').textContent, ui.fixture.snapshot.nodes[2].name);
  assert.match(ui.query('.org-modal-foot .muted').textContent, /4 个成功/);
});

test('consecutive child brain saves update both the snapshot and visible models without any role writes', async t => {
  const ui = await openBatchWorkbench(t, { ids: ['root', 'one', 'two'] });
  ui.action('list-select-row', 'root').click();
  ui.action('list-batch-model-open').click();
  assert.ok(ui.role('brain').checked);
  ui.role('worker').click();
  ui.pick();
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.writes().map(r => [r.path, r.body.revision]), [['/api/system', 12], ['/api/system', 13]]);
  assert.equal(ui.w.jarvisCompositionHelpers.getSnapshot().revision, 14);
  for (const id of ['one', 'two']) {
    assert.deepEqual(structuredClone(ui.w.jarvisCompositionHelpers.node(id).model), batchModel);
    assert.match(ui.query('[data-brain-model="' + id + '"]').title, /新模型/);
    assert.match(ui.query('[data-worker-model="' + id + '"]').textContent, /原模型/);
  }
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.writes().map(r => r.body.revision), [12, 13, 14, 15]);
  assert.ok(ui.results().every(row => row.classList.contains('is-ok')));
});

test('batch model errors are isolated per role and organization, including unavailable blocks and failed reads', async t => {
  const ui = await openBatchWorkbench(t, {
    ids: ['root', 'one', 'two', 'live', 'last'],
    intercept(path) {
      if (path === batchBlockPath('root', 'eval')) throw Object.assign(new Error('冲突 <i>示例</i>'), { status: 409 });
      if (path === batchBlockPath('one', 'executor')) throw new TypeError('连接中断');
      if (path === batchBlockPath('two')) throw Object.assign(new Error('读取失败'), { status: 503 });
      if (path === batchBlockPath('live')) return { blocks: { executor: { revision: 0, value: null } } };
    },
  });
  ui.action('list-batch-model-open').click();
  ui.pick();
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.results().map(r => r.className), ['is-error', 'is-error', 'is-error', 'is-error', 'is-ok']);
  assert.match(ui.results()[0].textContent, /分派.*冲突 <i>示例<\/i>.*执行已更新/);
  assert.equal(ui.query('#org-batch-results i, #org-batch-results b'), null);
  assert.match(ui.results()[1].textContent, /分派已更新.*执行.*连接中断/);
  assert.match(ui.results()[2].textContent, /读取失败/);
  assert.match(ui.results()[3].textContent, /分派.*执行/);
  assert.match(ui.query('[data-org-eval-model="one"]').textContent, /新模型/);
  assert.match(ui.query('[data-worker-model="root"]').textContent, /新模型/);
  assert.deepEqual(ui.writes().map(r => r.path), ['root', 'one', 'last'].flatMap(id => [batchBlockPath(id, 'eval'), batchBlockPath(id, 'executor')]));
  assert.match(ui.query('.org-modal-foot .muted').textContent, /1 个成功.*4 个失败/);
});

test('batch capacity accepts only whole numbers from 1 to 16 and preserves executor fields across presets and retries', async t => {
  const ui = await openBatchWorkbench(t, { ids: ['root', 'one', 'two'] });
  const initial = structuredClone(ui.blocks);
  ui.action('list-batch-cap-open').click();
  const input = () => ui.query('#org-batch-capacity-input');
  const type = value => { input().value = value; input().dispatchEvent(new ui.w.Event('input', { bubbles: true })); };
  for (const value of ['', '0', '-1', '1.5', '17']) {
    type(value);
    assert.ok(ui.submit().disabled, value);
    ui.submit().click();
  }
  assert.equal(ui.writes().length, 0);
  for (const v of [2, 4, 8, 16]) {
    const preset = () => ui.action('batch-cap-preset', String(v));
    preset().focus();
    preset().click();
    assert.equal(ui.d.activeElement, preset());
    assert.equal(input().value, String(v));
    assert.ok(preset().classList.contains('is-active'));
    assert.equal(ui.submit().disabled, false);
  }
  for (const maxWorkers of [16, 1]) {
    if (maxWorkers === 1) type('1');
    ui.submit().click();
    await ui.finish();
    assert.equal(ui.results().length, 3);
    for (const [id, { executor }] of initial) {
      assert.deepEqual(ui.writes().filter(r => r.path === batchBlockPath(id, 'executor')).at(-1).body,
        { revision: executor.revision++, value: { ...executor.value, maxWorkers } });
      assert.match(ui.query('[data-worker-capacity="' + id + '"]').textContent, new RegExp('同时执行 ' + maxWorkers + ' 个'));
    }
  }
  assert.equal(ui.writes().length, 6);
  assert.equal(ui.w.jarvisCompositionHelpers.getSnapshot().revision, 12);
});

test('batch dialog respects picker Escape, keeps tab focus inside, and cleans up on backdrop, view switch and discard', async t => {
  const ui = await openBatchWorkbench(t);
  const opener = () => ui.action('list-batch-model-open');
  const host = ui.query('#org-batch-modal-host');
  const panels = () => ui.d.querySelectorAll('#org-batch-model-panel');
  const closed = () => {
    assert.ok(host.hidden);
    assert.equal(host.childElementCount, 0);
    assert.equal(panels().length, 0);
  };
  opener().focus();
  opener().click();
  assert.ok(host.contains(ui.d.activeElement));
  ui.role('brain').focus();
  ui.role('brain').click();
  assert.equal(ui.d.activeElement, ui.role('brain'));
  assert.equal(panels().length, 1);
  ui.query('#org-batch-model-toggle').click();
  assert.equal(panels()[0].hidden, false);
  ui.escape();
  assert.equal(panels()[0].hidden, true);
  assert.equal(host.hidden, false);
  ui.submit().focus();
  ui.submit().dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(ui.d.activeElement, ui.action('batch-dialog-close'));
  ui.escape();
  closed();
  assert.equal(ui.d.activeElement, opener());
  opener().click();
  ui.query('#org-batch-title').click();
  assert.ok(!host.hidden);
  ui.query('#org-batch-modal-host .org-modal-backdrop').click();
  closed();
  assert.equal(ui.d.activeElement, opener());
  opener().click();
  ui.action('overview-mode', 'topology').click();
  closed();
  await delay(0);
  ui.action('overview-mode', 'list').click();
  opener().click();
  ui.w.compositionUI.discard();
  closed();
  ui.w.compositionUI.render('#settings/organization');
  await delay(0);
  ui.action('overview-mode', 'list').click();
  assert.equal(ui.query('#org-list-batch-bar'), null);
  assert.equal(ui.query('#org-list-select-all').checked, false);
  assert.deepEqual(ui.writes(), []);
});

test('discard during a batch settings read cancels unissued writes and late picker refreshes cannot replace the catalog', async t => {
  const pending = Promise.withResolvers(), catalog = Promise.withResolvers();
  const ui = await openBatchWorkbench(t, {
    intercept(path) {
      if (path === batchBlockPath('root')) return pending.promise;
      if (path === '/api/models/refresh') return catalog.promise;
    },
  });
  const models = ui.w.jarvis.state.models;
  ui.action('list-batch-model-open').click();
  ui.query('#org-batch-model-toggle').click();
  ui.d.getElementById('org-batch-model-model-entry').click();
  ui.d.querySelector('#org-batch-model-panel .model-catalog-refresh').click();
  ui.action('batch-dialog-close').click();
  ui.action('list-batch-cap-open').click();
  catalog.resolve({ groups: [] });
  await delay(0);
  assert.equal(ui.w.jarvis.state.models, models);
  ui.submit().click();
  assert.ok(ui.w.compositionUI.isBusy());
  assert.ok(ui.requests.some(r => r.path === batchBlockPath('root')));
  ui.w.compositionUI.discard();
  pending.resolve();
  await until(() => !ui.w.compositionUI.isBusy(), 'batch released after discard');
  assert.deepEqual(ui.writes(), []);
  assert.equal(ui.query('#composition-main').childElementCount, 0);
  assert.equal(ui.query('#org-directory-rail').hidden, true);
  assert.ok(ui.query('#org-batch-modal-host').hidden);
  assert.equal(ui.d.getElementById('org-batch-model-panel'), null);
});

test('a batch dialog follows changes to names, running states and removals before submit', async t => {
  const ui = await openBatchWorkbench(t, { ids: ['root', 'one', 'two', 'live'] });
  ui.action('list-select-row', 'root').click();
  ui.action('list-batch-model-open').click();
  ui.role('brain').click();
  ui.role('router').click();
  ui.role('worker').click();
  ui.pick();
  const { snapshot } = ui.fixture;
  snapshot.nodes[1].name = '部门 <示例>';
  snapshot.nodes.splice(2, 1);
  snapshot.runtime.instances.splice(2, 1);
  Object.assign(snapshot.runtime.instances[1], { cleanupPending: true, pid: 99 });
  snapshot.revision++;
  await ui.pollCallbacks.at(-1)();
  assert.match(ui.query('#org-batch-title').textContent, /2 个组织/);
  assert.match(ui.query('#org-batch-modal .org-modal-sub').textContent, /部门 <示例>/);
  assert.match(ui.query('.org-batch-notice').textContent, /2 个部门/);
  assert.match(ui.query('#org-batch-model-toggle').textContent, /新模型/);
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.results().map(row => row.className), ['is-skipped', 'is-skipped']);
  assert.match(ui.query('.org-modal-foot .muted').textContent, /2 个跳过/);
  ui.query('#org-batch-skip-running').click();
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.results().map(row => row.className), ['is-error', 'is-error']);
  assert.deepEqual(ui.writes(), [], 'unchecked skip never forces a running organization to stop or save');
  Object.assign(snapshot.runtime.instances[1], { cleanupPending: false, pid: null, sleepReason: 'idle' });
  await ui.pollCallbacks.at(-1)();
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.writes().map(r => r.body.update.id), ['one']);
  assert.deepEqual(ui.results().map(row => row.className), ['is-ok', 'is-error']);
});

test('a child conflict refreshes the next revision without replaying the failed edit or overwriting another changed brain', async t => {
  const ui = await openBatchWorkbench(t, {
    ids: ['root', 'one', 'two', 'last'],
    intercept(path, method, body, snapshot) {
      if (path !== '/api/system' || method !== 'PUT' || body.update.id !== 'one') return;
      snapshot.revision += 2;
      snapshot.nodes[2].model = { provider: 'source', model: 'other' };
      throw Object.assign(new Error('版本冲突'), { status: 409 });
    },
  });
  ui.action('list-select-row', 'root').click();
  ui.action('list-batch-model-open').click();
  ui.role('worker').click();
  ui.pick();
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.writes().map(r => [r.body.update.id, r.body.revision]), [['one', 12], ['last', 14]]);
  assert.deepEqual(ui.results().map(row => row.className), ['is-error', 'is-error', 'is-ok']);
  assert.match(ui.query('[data-brain-model="two"]').textContent, /other/);
  assert.equal(ui.w.jarvisCompositionHelpers.getSnapshot().revision, 15);
});

test('unchanged organization version after a chat save does not invent a revision or hide failed root sync', async t => {
  const ui = await openBatchWorkbench(t, { ids: ['root', 'one'], syncRoot: false });
  ui.action('list-batch-model-open').click();
  ui.role('worker').click();
  ui.pick();
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.writes().map(r => [r.path, r.body.revision]), [['/api/model', 5], ['/api/system', 12]]);
  assert.deepEqual(ui.results().map(row => row.className), ['is-error', 'is-ok']);
  assert.match(ui.results()[0].textContent, /日常对话模型已保存.*尚未同步/);
  assert.match(ui.query('[data-brain-model="root"]').textContent, /新模型/);
  assert.equal(ui.w.jarvisCompositionHelpers.getSnapshot().revision, 13);
});

test('chat conflict reads the new chat settings and waits for manual retry with the new revision', async t => {
  const other = { endpoint: 'source', model: 'other', reasoning: 'default', temperature: '0.2', maxTokens: '100', timeout: '40', stream: false };
  const ui = await openBatchWorkbench(t, {
    ids: ['root'],
    intercept(path, method, body, snapshot) {
      if (path === '/api/model' && body.revision === 5) {
        snapshot.revision++;
        snapshot.nodes[0].model = { provider: other.endpoint, model: other.model };
        throw Object.assign(new Error('版本冲突'), { status: 409 });
      }
      if (path === '/api/state') return { model: { revision: 6, value: other } };
    },
  });
  ui.action('list-batch-model-open').click();
  ui.role('worker').click();
  ui.pick();
  ui.submit().click();
  await ui.finish();
  assert.equal(ui.writes().length, 1);
  assert.match(ui.results()[0].textContent, /版本冲突/);
  assert.match(ui.query('[data-brain-model="root"]').textContent, /other/);
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.writes()[1].body, { revision: 6, value: { ...other, model: batchModel.model, reasoning: 'low' } });
  assert.equal(ui.results()[0].className, 'is-ok');
});

test('batch rejects incomplete settings, unconfirmed writes and mismatched organization responses', async t => {
  const ui = await openBatchWorkbench(t, {
    ids: ['root', 'one', 'two'],
    intercept(path, method, body, snapshot, blocks) {
      if (path === batchBlockPath('one')) {
        const { blockedCommands, ...partial } = blocks.get('one').executor.value;
        return { blocks: { executor: { revision: 1, value: partial } } };
      }
      if (path === batchBlockPath('two', 'executor')) return { saved: false };
      if (path === '/api/system' && method === 'PUT' && body.update.id === 'one') {
        return { ...snapshot, revision: snapshot.revision + 1, saved: { instanceId: 'two', fields: ['model'], effect: 'next-start' } };
      }
    },
  });
  ui.action('list-select-row', 'root').click();
  ui.action('list-batch-model-open').click();
  ui.pick();
  ui.submit().click();
  await ui.finish();
  assert.deepEqual(ui.writes().map(r => r.path), ['/api/system', '/api/system', batchBlockPath('two', 'executor')]);
  assert.deepEqual(ui.results().map(r => r.className), ['is-error', 'is-error']);
  assert.match(ui.results()[0].textContent, /未能确认组织模型.*无法读取执行设置/);
  assert.match(ui.results()[1].textContent, /大脑已更新.*执行保存失败/);
  assert.equal(ui.w.jarvisCompositionHelpers.getSnapshot().revision, 13);
});

test('a background poll and an inline start both refresh renamed rows without changing their IDs', async t => {
  const fixture = makeListFixture();
  const { snapshot } = fixture;
  const ui = await openWorkbench(t, {
    fixture,
    handleApi(path, method) {
      if (method === 'POST' && path === '/api/system/branch/start') {
        snapshot.nodes[1].name = '新部门';
        snapshot.revision++;
      }
    },
  });
  ui.action('overview-mode', 'list').click();
  const selected = () => ui.action('list-select-row', 'branch');
  selected().click();
  snapshot.nodes[0].name = '新集团';
  snapshot.nodes[1].name = '新分部';
  snapshot.revision++;
  const poll = ui.pollCallbacks.at(-1)();
  Object.defineProperty(ui.d, 'visibilityState', { configurable: true, value: 'hidden' });
  await poll;
  Object.defineProperty(ui.d, 'visibilityState', { configurable: true, value: 'visible' });
  await ui.w.jarvisCompositionHelpers.refreshService();
  assert.equal(ui.query('#composition-title').textContent, '新集团');
  assert.equal(selected().getAttribute('aria-label'), '选中 新分部');
  ui.query('[data-list-org="branch"] .org-inline-ctrl').click();
  await until(() => !ui.w.compositionUI.isBusy(), 'inline start refreshed');
  assert.equal(ui.query('[data-list-org="branch"] h3').textContent, '新部门');
  assert.equal(selected().getAttribute('aria-label'), '选中 新部门');
  assert.ok(selected().checked);
});

test('when saved capacity cannot be read back the list retries the full settings read without a second write', async t => {
  const ui = await openBatchWorkbench(t, {
    ids: ['root'],
    intercept(path) { if (path === '/api/system/root') throw new TypeError('连接中断'); },
  });
  ui.action('list-batch-cap-open').click();
  ui.action('batch-cap-preset', '8').click();
  ui.submit().click();
  await ui.finish();
  assert.match(ui.results()[0].textContent, /并发已设为 8.*未能刷新/);
  assert.match(ui.query('[data-worker-capacity="root"]').textContent, /未同步/);
  await ui.pollCallbacks.at(-1)();
  assert.match(ui.query('[data-worker-capacity="root"]').textContent, /同时执行 8 个/);
  assert.equal(ui.writes().length, 1);
});
