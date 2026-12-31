import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { JSDOM, VirtualConsole } from 'jsdom';
import { defaultModel } from './config.mjs';

const read = name => readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
const draftKey = 'superjarvis:self-update-draft';
const settle = () => new Promise(resolve => setImmediate(resolve));
const current = { releaseId: 'rel-2', title: '当前正式版', commit: 'a12bcde876543210', appliedAt: '2026-12-25T08:30:00Z' };
const candidate = {
  releaseId: 'rel-3', title: '新版工作台', summary: '修复切换项目后丢失上下文的问题',
  commit: 'b12bcde876543210', stagedAt: '2026-12-26T01:00:00Z', changedFiles: ['jarvis/public/chat.js', 'src/<em>text</em>.ts'],
  checks: { typecheck: true, build: true, plainLanguage: true, smoke: true },
  screenshots: [{ file: 'workspace-1.png', caption: '切换项目后的工作台' }],
};
const inactive = { hasBlockingWork: false, chatActive: false, blockingCount: 0, activeShellCount: 0, waitingHumanCount: 2, organizations: [] };
const busy = {
  ...inactive, hasBlockingWork: true, chatActive: true, blockingCount: 1, activeShellCount: 1,
  organizations: [{ id: 'dev', name: '研发部', blocking: true, activeWorkers: 1, activeShells: 1, summary: '正在运行测试' }],
};

// Keep real UI timers, including request deadlines, on this window's clock only.
function clock(w) {
  const timers = new Map();
  let now = Date.parse('2026-12-27T00:00:00Z'), next = 0;
  w.Date.now = () => now;
  const schedule = repeat => (fn, ms = 0) => {
    timers.set(++next, { fn, ms, repeat, at: now + ms });
    return next;
  };
  w.setTimeout = schedule(false);
  w.setInterval = schedule(true);
  w.clearTimeout = w.clearInterval = id => timers.delete(id);
  return async ms => {
    const end = now + ms;
    for (;;) {
      const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first || first[1].at > end) break;
      const [id, timer] = first;
      now = timer.at;
      if (timer.repeat) timer.at += timer.ms;
      else timers.delete(id);
      timer.fn();
      await settle();
    }
    now = end;
  };
}

async function page(t, { available = true, staged = [candidate], running = inactive, result = null, transaction = null,
  channel = false, draft, input = '', chat = false, replyContext, hub = false, sidebar = false, needsRecovery, settings = false } = {}) {
  const errors = [], navigation = [], messages = [], reads = [], posts = [];
  const virtualConsole = new VirtualConsole();
  // JSDOM reports location.reload() here instead of actually navigating.
  virtualConsole.on('jsdomError', error => {
    if (error.type === 'not-implemented' && /navigation/.test(error.message)) navigation.push(error);
    else errors.push(error);
  });
  const dom = new JSDOM(read('index.html'), {
    url: 'https://example.invalid/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole,
  });
  const w = dom.window, d = w.document, id = name => d.getElementById(name);
  w.TextDecoder = TextDecoder;
  w.addEventListener('error', event => errors.push(event.error || event.message));
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  const advance = clock(w);
  let peer;
  if (channel) w.BroadcastChannel = class extends w.EventTarget {
    constructor(name) { super(); this.name = name; peer = this; }
    postMessage(message) { messages.push(structuredClone(message)); }
    close() { peer = null; }
  };
  const detail = {
    available, staged, previous: { releaseId: 'rel-1', title: '旧版工作台', backupId: 'backup-1' }, current, history: [],
    transaction, lastResult: result, busy: running,
  };
  const server = { csrf: 'csrf-token', needsRecovery };
  w.fetch = async (path, options = {}) => {
    const url = new URL(path, w.location.href);
    if (!url.href.startsWith('https://example.invalid/jarvis/api/')) errors.push('错误的请求地址 ' + url.href);
    const route = url.pathname.slice('/jarvis/api/'.length);
    if (options.method === 'POST') {
      posts.push({ route, body: JSON.parse(options.body), csrf: options.headers['X-Jarvis-CSRF'] });
      if (route === 'chat') return server.chat(posts.at(-1).body);
      if (server.csrf !== posts.at(-1).csrf) return new Response(null, { status: 403 });
      if (server.conflict) return Response.json(server.conflict, { status: 409 });
      if (server.reject) return new Response(null, { status: server.reject });
      if (route === 'self-update/dismiss-result') {
        detail.lastResult = { ...detail.lastResult, dismissed: true };
        return Response.json({ ok: true });
      }
      const { mode } = posts.at(-1).body;
      const phase = server.phase ?? (route === 'self-update/cancel' ? 'cancelled' : mode === 'drain' ? 'draining' : 'stopping');
      const action = route === 'self-update/switch-mode' ? detail.transaction.action :
        route === 'self-update/rollback' ? 'rollback' : 'apply';
      detail.transaction = { id: 'tx1', phase, action, mode, creatorPid: server.creatorPid };
      if (server.dropResponse) throw new TypeError('Failed to fetch');
      return Response.json({ ok: true, transaction: detail.transaction });
    }
    reads.push(route);
    if (chat && route === 'rsi/suggestions') return Response.json({ suggestions: [] });
    if (sidebar && route === 'projects-matters') return Response.json({ revision: 1, matters: [], projects: [] });
    const active = detail.transaction && !['cancelled', 'completed', 'failed', 'rolled_back'].includes(detail.transaction.phase)
      ? detail.transaction : null;
    if (route === 'state') return server.state?.() ?? Response.json({
      csrf: server.csrf,
      projectsMatters: sidebar,
      ...(settings && { basic: { revision: 1, value: { assistantName: '贾维斯' } }, model: { revision: 1, value: defaultModel } }),
      ...(chat && { model: { value: { endpoint: 'configured' } }, turns: [], active: null, runtime: 'dsh', replyContext,
        binding: { conversationId: 'chat', generation: 0, dshSessionId: 'session', status: 'ready' },
        instance: { instanceId: 'root', phase: 'running', generation: 1, runtimeId: 'session', canChat: true } }),
      selfUpdate: available === null ? undefined : {
        available, needsRecovery: server.needsRecovery, pendingCount: detail.staged.length, currentReleaseId: detail.current.releaseId,
        lastResult: detail.lastResult?.dismissed ? null : detail.lastResult, activePhase: active?.phase, activeTxId: active?.id,
      },
    });
    if (route === 'self-update') return server.read?.() ?? Response.json(detail);
    if (route === 'health') return server.health?.() ?? Response.json({ ready: false }, { status: 503 });
    errors.push('未预期的请求 ' + route);
    return new Response(null, { status: 404 });
  };
  if (draft) w.sessionStorage.setItem(draftKey, draft);
  id('input').value = input;
  const context = dom.getInternalVMContext();
  const expected = ['identity.js', 'layout.js', ...(sidebar ? ['projects-matters.js'] : []),
    ...(settings ? ['capabilities.js'] : []), ...(hub ? ['project-hub.js'] : []),
    ...(settings ? ['settings.js'] : []), ...(chat ? ['chat.js'] : []), 'self-update.js'];
  const scripts = [...d.scripts].map(script => script.getAttribute('src')?.slice(1))
    .filter(filename => expected.includes(filename));
  assert.deepEqual(scripts, expected);
  for (const filename of scripts) {
    new Script(read(filename), { filename }).runInContext(context);
  }
  const jarvis = new Script('jarvis').runInContext(context);
  await jarvis.ready;
  await settle();
  if (hub) {
    id('projects-page').hidden = false;
    w.jarvisProjectsMatters = {
      getState: () => ({ loaded: true, projects: [{ id: 'p', name: '研发项目', groups: ['近期计划'] }],
        matters: [], organizations: [], trash: [] }),
      async sendMutation() {
        d.dispatchEvent(new w.Event('jarvis:matters-updated'));
        return { ok: !server.reject };
      },
    };
    if (settings) {
      w.history.replaceState(null, '', '#projects/p/' + hub);
      w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    } else w.projectHubUI.enter('#projects/p/' + hub);
  }
  const ui = w.jarvisSelfUpdate;
  if (available) assert.ok(ui.state);
  const dialog = () => d.querySelector('dialog#self-update-dialog[open]');
  const button = (text, scope = dialog()) => [...scope.querySelectorAll('button')].find(node =>
    node.textContent.trim() === text && !node.closest('[hidden]'));
  async function click(text, scope) {
    const node = button(text, scope);
    assert.ok(node && !node.disabled, '找不到可点击的按钮 ' + text);
    node.click();
    await settle();
  }
  const banner = id('self-update-banner'), dot = id('self-update-rail-dot'), entry = id('self-update-open');
  return { w, d, id, entry, dot, banner, jarvis, ui, advance, dialog, button, click, peer, messages, navigation, detail, server, reads, posts };
}

test('没有升级服务时隐藏入口和通知，也不发起额外请求', async t => {
  for (const available of [null, false]) {
    const { id, d, w, entry, dot, banner, reads, advance } = await page(t, { available });
    await advance(60_000);
    d.dispatchEvent(new w.Event('visibilitychange'));
    await settle();
    for (const node of [entry, dot, id('self-update-menu-badge'), banner]) assert.equal(node.hidden, true);
    assert.deepEqual(reads, ['state']);
  }
});

test('右侧菜单按待确认数量提醒，空闲不轮询，重新显示页面时至少间隔 15 秒再查', async t => {
  const { w, d, id, entry, dot, banner, jarvis, advance, reads, detail, ui } = await page(t);
  assert.equal(entry.hidden, false);
  assert.equal(dot.hidden, false);
  assert.equal(id('self-update-menu-badge').hidden, false);
  assert.equal(banner.hidden, true);
  assert.equal(jarvis.initialReleaseId, 'rel-2');
  await advance(120_000);
  assert.deepEqual(reads, ['state']);
  detail.staged = [];
  const visibility = async value => {
    Object.defineProperty(d, 'visibilityState', { value, configurable: true });
    d.dispatchEvent(new w.Event('visibilitychange'));
    await settle();
  };
  await visibility('hidden');
  assert.equal(reads.length, 1);
  await visibility('visible');
  assert.equal(dot.hidden, true);
  assert.equal(id('self-update-menu-badge').hidden, true);
  await advance(14_999);
  await visibility('visible');
  assert.equal(reads.length, 2);
  detail.current = candidate;
  await ui.refreshSummary();
  assert.equal(jarvis.initialReleaseId, 'rel-2');
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /服务已切换到新版本，刷新页面即可使用最新界面/);
});

test('详情里只有当前版本和基于其他版本准备的旧包时，清除提醒并显示空列表', async t => {
  const { id, entry, dot, dialog, button } = await page(t, { staged: [
    { ...candidate, stagedFromReleaseId: 'rel-1' }, { ...candidate, releaseId: current.releaseId },
  ] });
  assert.equal(id('self-update-menu-badge').textContent, '2');
  entry.click();
  await settle();
  assert.equal(dialog().querySelector('.su-release'), null);
  assert.doesNotMatch(dialog().textContent, /最新版本|可以直接升级/);
  assert.match(dialog().textContent, /目前没有待确认的新版本/);
  assert.equal(button('立即升级并重启'), undefined);
  assert.equal(id('self-update-menu-badge').hidden, true);
  assert.equal(dot.hidden, true);
});

test('缺少有效基线编号的旧记录保持可见，点击已被替换的版本后可以重新检查', async t => {
  const { id, entry, dialog, server, detail, click, posts } = await page(t, {
    staged: [{ ...candidate, stagedFromReleaseId: ' ' }],
  });
  entry.click();
  await settle();
  assert.equal(id('self-update-menu-badge').textContent, '1');
  assert.ok(dialog().querySelector('.su-release'));
  detail.staged = [{ ...candidate, releaseId: 'rel-4', title: '新准备的版本' }];
  server.reject = 404;
  await click('立即升级并重启');
  assert.match(dialog().textContent, /找不到这个待更新版本/);
  await click('重新检查');
  assert.match(dialog().textContent, /新准备的版本/);
  assert.equal(posts.length, 1);
});

test('创建时间早于或等于当前版本启用时间的首个候选仍可查看，但不标为最新版本', async t => {
  for (const dates of [{ stagedAt: '2026-12-25T01:00:00Z' }, { createdAt: current.appliedAt }]) {
    const { entry, dialog } = await page(t, { staged: [{ ...candidate, ...dates }] });
    entry.click();
    await settle();
    assert.ok(dialog().querySelector('.su-release'));
    assert.equal(dialog().querySelector('.su-latest'), null);
    assert.doesNotMatch(dialog().textContent, /最新版本/);
  }
});

test('旧服务返回的过期包能查看但不能升级，创建时间无效时仍检查准备时间', async t => {
  for (const [createdAt, stagedAt, running] of [['', '2025-01-01', inactive], ['bad', current.appliedAt, busy],
    [current.appliedAt, candidate.stagedAt, inactive]]) {
    const { ui, dialog } = await page(t, { running, staged: [
      { ...candidate, stagedFromReleaseId: ' ', createdAt, stagedAt },
    ] });
    await ui.open();
    const card = dialog().querySelector('.su-release');
    assert.match(card.textContent, /请重新检查可用版本/);
    assert.doesNotMatch(card.textContent, /最新版本|立即升级|自动升级|立即暂停并升级/);
    assert.doesNotMatch(dialog().textContent, /可以直接升级/);
  }
});

test('启用时间有效时缺少日期不能标为最新，时间无效时按有效准备时间排序', async t => {
  for (const createdAt of [undefined, '', 'bad', false]) {
    const { ui, dialog } = await page(t, { staged: [{ ...candidate, createdAt, stagedAt: '' }] });
    await ui.open();
    assert.ok(dialog().querySelector('.su-release'));
    assert.equal(dialog().querySelector('.su-latest'), null);
    assert.doesNotMatch(dialog().textContent, /最新版本/);
  }
  const older = { ...candidate, releaseId: 'older', title: '较早的版本', stagedAt: '2025-01-01' };
  for (const appliedAt of ['bad', null, current.appliedAt]) {
    const { ui, dialog, detail } = await page(t, { staged: [older, { ...candidate, createdAt: 'bad' }] });
    detail.current = { ...current, appliedAt };
    await ui.open();
    assert.equal(dialog().querySelector('.su-release h4').textContent, candidate.title);
    assert.equal(dialog().querySelector('.su-latest h4').textContent, candidate.title);
  }
});

test('取消等待后立刻刷新版本和提醒，时钟回拨时保留服务端登记顺序', async t => {
  const { ui, dialog, click, detail, id, reads, posts } = await page(t, { running: busy });
  await ui.open();
  await click('等当前任务完成后自动升级');
  const next = { ...candidate, releaseId: 'rel-4', title: '后准备的版本', createdAt: '2026-12-25T12:00:00Z' };
  detail.stagedOrder = 'registration';
  detail.staged = [next, candidate];
  const before = reads.length;
  await click('取消升级');
  assert.deepEqual(reads.slice(before), ['self-update']);
  assert.equal(id('self-update-menu-badge').textContent, '2');
  assert.deepEqual([...dialog().querySelectorAll('.su-release h4')].map(node => node.textContent), [next.title, candidate.title]);
  assert.equal(dialog().querySelector('.su-latest h4').textContent, next.title);
  assert.equal(dialog().querySelectorAll('.su-latest').length, 1);
  await click('等当前任务完成后自动升级');
  assert.equal(posts.at(-1).body.releaseId, next.releaseId);
});

test('第一份详情还没返回就取消时，迟到的旧详情不能覆盖更新后的列表', async t => {
  const transaction = { id: 'tx1', action: 'apply', mode: 'drain', phase: 'draining' };
  const { entry, server, click, detail, dialog, id, posts } = await page(t, { transaction });
  const old = Response.json(detail);
  let sendOld;
  server.read = () => new Promise(resolve => { sendOld = resolve; });
  entry.click();
  await settle();
  delete server.read;
  detail.staged = [{ ...candidate, title: '新登记的版本', releaseId: 'rel-4' }, candidate];
  await click('取消升级');
  sendOld(old);
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(id('self-update-menu-badge').textContent, '2');
  assert.match(dialog().textContent, /新登记的版本/);
  assert.doesNotMatch(dialog().textContent, /正在重启服务|取消升级/);
});

test('时钟回拨至启用前时明确基于当前版本的包仍可升级，较早登记的包也不能标为最新', async t => {
  const next = { ...candidate, releaseId: 'rel-4', title: '后来登记', stagedFromReleaseId: current.releaseId, createdAt: '2025-01-01' };
  const { ui, detail, dialog, button } = await page(t, { staged: [next, candidate] });
  detail.stagedOrder = 'registration';
  await ui.open();
  assert.equal(dialog().querySelector('.su-release h4').textContent, next.title);
  assert.equal(dialog().querySelector('.su-latest'), null);
  assert.ok(button('立即升级并重启', dialog().querySelector('.su-release')));
});

test('连续切回页面时旧服务的摘要不会恢复已过滤的提醒，数量改变后正常更新', async t => {
  const { w, d, id, dot, ui, dialog, advance, reads, detail } = await page(t, {
    staged: [{ ...candidate, stagedFromReleaseId: 'rel-1' }], needsRecovery: false,
  });
  await ui.open();
  dialog().querySelector('.su-close').click();
  const revisit = async () => {
    await advance(15_000);
    d.dispatchEvent(new w.Event('visibilitychange'));
    await settle();
    assert.equal(reads.at(-1), 'state');
  };
  for (let i = 0; i < 2; i++) {
    await revisit();
    assert.ok(id('self-update-menu-badge').hidden && dot.hidden);
  }
  detail.staged = [candidate, { ...candidate, releaseId: 'rel-4' }];
  await revisit();
  assert.equal(id('self-update-menu-badge').textContent, '2');
  detail.staged = [];
  await revisit();
  assert.ok(dot.hidden);
  detail.staged = [candidate];
  await revisit();
  assert.equal(id('self-update-menu-badge').hidden, false);
});

test('恢复确认后再次读取同一份旧摘要，不再提示恢复也不重新显示已过滤的提醒', async t => {
  const { ui, id, dot, detail, dialog, server, banner } = await page(t, {
    staged: [{ ...candidate, stagedFromReleaseId: 'rel-1' }], needsRecovery: true,
  });
  detail.needsRecovery = true;
  await ui.open();
  dialog().querySelector('.su-close').click();
  server.needsRecovery = false;
  for (let i = 0; i < 2; i++) {
    await ui.refreshSummary();
    assert.ok(banner.hidden);
    assert.ok(id('self-update-menu-badge').hidden && dot.hidden);
  }
});

test('没有可从网页升级的版本时不提示可以直接升级', async t => {
  const incomplete = [
    { typecheck: 'unavailable' }, { build: false }, { plainLanguage: 'failed' },
    { smoke: { status: 'skipped' } }, { smoke: 'pending' },
    { packageHealth: 'failed' }, { chrome: 'failed' }, { liveCompatibility: { status: 'failed' } },
    { runningUpdater: false }, { chrome: 'skipped', smoke: 'skipped' },
  ].map(checks => ({ checks: { ...candidate.checks, ...checks } }));
  for (const change of [{ requiresUpdaterBootstrap: true }, ...incomplete]) {
    const { ui, dialog, button } = await page(t, { staged: [{ ...candidate, ...change }] });
    await ui.open();
    assert.match(dialog().textContent, /当前没有正在执行的任务/);
    assert.doesNotMatch(dialog().textContent, /可以直接升级/);
    assert.equal(button('立即升级并重启'), undefined);
  }
});

for (const [name, status] of [
  ['chrome', 'skipped'], ['chrome', 'unavailable'], ['liveCompatibility', 'skipped'],
  ['runningUpdater', 'skipped'], ['packageHealth', 'pending'],
]) {
  test(`可选检查 ${name} 为 ${status} 时仍可从网页直接升级`, async t => {
    const checks = { ...candidate.checks, [name]: status };
    const { ui, dialog, click, posts } = await page(t, { staged: [{ ...candidate, checks }] });
    await ui.open();
    assert.match(dialog().textContent, /当前没有正在执行的任务，可以直接升级/);
    await click('立即升级并重启');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].route, 'self-update/apply');
    assert.deepEqual(posts[0].body, { releaseId: candidate.releaseId, mode: 'immediate', confirmBusy: false });
  });
}

test('只能用新版命令切换的版本不显示升级按钮，误点时显示原因而不是笼统提示', async t => {
  const blocked = { ...candidate, requiresUpdaterBootstrap: true, checks: { ...candidate.checks, runningUpdater: false } };
  const { entry, dialog, button } = await page(t, { staged: [blocked] });
  entry.click();
  await settle();
  const text = dialog().textContent;
  assert.match(text, /这个版本无法从网页切换，点升级会在启动这一步失败。请在终端用新版的升级命令完成这次切换。/);
  assert.equal(button('立即升级并重启'), undefined);
  assert.equal(button('等当前任务完成后自动升级'), undefined);
});

test('展示版本、检查结果、修改的文件和截图，按 Escape 先关闭大图再返回菜单', async t => {
  const older = { ...candidate, releaseId: 'rel-2-old', title: '较早的候选版本', stagedAt: '2026-12-25T01:00:00Z',
    checks: { ...candidate.checks, build: false }, screenshots: [] };
  const { w, d, id, dialog, entry, button } = await page(t, { staged: [older, candidate] });
  assert.ok(d.querySelector('link[rel="stylesheet"][href="/self-update.css"]'));
  assert.equal(d.querySelector('script:not([src])'), null);
  id('conversation-menu').open = true;
  entry.click();
  await settle();
  assert.equal(id('conversation-menu').open, false);
  const modal = dialog(), text = modal.textContent;
  assert.ok(modal.contains(d.activeElement));
  for (const el of d.querySelectorAll('*')) assert.ok(!el.getAttributeNames().some(attr => /^on/i.test(attr)));
  assert.match(text, /当前正式版/);
  assert.match(text, /a12bcde/);
  assert.ok(!text.includes(current.commit));
  assert.ok(text.includes(new w.Date(current.appliedAt).toLocaleString('zh-CN', { hour12: false })));
  assert.ok(text.includes(new w.Date(candidate.stagedAt).toLocaleString('zh-CN', { hour12: false })));
  assert.ok(text.indexOf(candidate.title) >= 0 && text.indexOf(candidate.title) < text.indexOf(older.title));
  assert.ok(text.includes(candidate.summary));
  const checks = [...modal.querySelectorAll('.su-latest .su-checks > *')].map(pill => pill.textContent);
  for (const check of ['类型检查', '构建编译', '文案规范', '隔离启动检查']) {
    assert.ok(checks.some(pill => pill.includes(check) && pill.includes('通过') && !pill.includes('未通过')), check);
  }
  assert.match(text, /未通过|失败/);
  const paths = [...modal.querySelectorAll('details')].find(node => node.textContent.includes('jarvis/public/chat.js'));
  assert.match(paths.querySelector('summary').textContent, /2 个文件/);
  assert.ok(paths.textContent.includes('src/<em>text</em>.ts'));
  assert.equal(paths.querySelector('em'), null);
  assert.match(text, /当前没有正在执行的任务，可以直接升级/);
  assert.match(text, /另有 2 项等待你回复的任务，升级重启后会自动保留/);
  assert.ok(button('立即升级并重启'));
  assert.equal(button('立即暂停并升级'), undefined);
  const thumb = modal.querySelector('button img');
  assert.equal(thumb.getAttribute('src'), '/jarvis/api/self-update/assets/rel-3/' + encodeURIComponent(candidate.screenshots[0].file));
  thumb.closest('button').click();
  assert.ok([...modal.querySelectorAll('img')].some(img => img !== thumb && img.src === thumb.src && !img.closest('[hidden]')));
  const escape = () => d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  escape();
  assert.ok(dialog());
  assert.equal(d.activeElement, thumb.closest('button'));
  escape();
  assert.equal(dialog(), null);
  assert.equal(d.activeElement, d.querySelector('#conversation-menu > summary'));
  assert.equal(id('context-sidebar').hidden, false);
});

test('发现任务和命令仍在运行时可先等候，再取消或改为立即升级', async t => {
  const { ui, click, button, dialog, posts, banner, detail, advance } = await page(t, { running: busy });
  await ui.open();
  assert.match(dialog().textContent, /研发部/);
  assert.match(dialog().textContent, /正在运行测试/);
  assert.match(dialog().textContent, /正在回复/);
  assert.match(dialog().textContent, /有命令正在执行，如果立即升级可能会中断当前步骤，重启后需要你确认才能继续/);
  assert.ok(button('立即暂停并升级'));
  assert.equal(button('立即升级并重启'), undefined);
  await click('等当前任务完成后自动升级');
  assert.deepEqual(posts[0], { route: 'self-update/apply', body: { releaseId: 'rel-3', mode: 'drain' }, csrf: 'csrf-token' });
  assert.equal(banner.hidden, false);
  assert.match(dialog().querySelector('[aria-current=step]').textContent, /等待任务完成/);
  for (const step of ['等待任务完成', '停止当前服务', '备份数据', '切换版本', '启动新版本', '检查健康状态']) {
    assert.ok(dialog().textContent.includes(step), step);
  }
  detail.busy = { ...busy, organizations: [{ ...busy.organizations[0], summary: '正在整理结果' }] };
  await advance(6000);
  assert.match(dialog().textContent, /正在整理结果/);
  await click('取消升级');
  assert.deepEqual(posts[1].body, { transactionId: 'tx1' });
  assert.equal(posts[1].route, 'self-update/cancel');
  await click('等当前任务完成后自动升级');
  await click('不等了，立即升级');
  assert.deepEqual(posts[3], { route: 'self-update/switch-mode', body: { transactionId: 'tx1', mode: 'immediate', confirmBusy: true }, csrf: 'csrf-token' });
  assert.equal(button('取消升级'), undefined);
});

test('进入工作台时已有升级在等待，服务突然重启也能重新连接', async t => {
  const transaction = { id: 'tx1', phase: 'queued', action: 'apply', mode: 'drain' };
  const { ui, id, dot, banner, dialog, button, server, detail, reads, advance, navigation } = await page(t, { transaction, staged: [] });
  assert.equal(dot.hidden, false);
  assert.equal(banner.hidden, false);
  await ui.open();
  assert.ok(button('取消升级'));
  assert.ok(button('不等了，立即升级'));
  assert.equal(button('退回上一版本'), undefined);
  id('settings-unsaved').hidden = false;
  server.read = () => new Response(null, { status: 503 });
  server.health = () => {
    server.read = null;
    return finish(detail);
  };
  await advance(8000);
  assert.ok(reads.includes('health'));
  assert.match(dialog().textContent, /升级已完成/);
  assert.equal(navigation.length, 0);
});

test('退回需单独确认，默认保留记录，只有勾选后才恢复备份', async t => {
  for (const restoreBackup of [false, true]) {
    const { ui, dialog, click, posts } = await page(t, { staged: [] });
    await ui.open();
    assert.match(dialog().textContent, /目前没有待确认的新版本。当研发部门完成代码修改并通过打包检查后，新版本会出现在这里。/);
    await click('退回上一版本');
    assert.match(dialog().textContent, /同时恢复升级前的数据备份（会覆盖升级后的改动）/);
    await click('取消');
    assert.equal(posts.length, 0);
    await click('退回上一版本');
    const checkbox = dialog().querySelector('input[type=checkbox]');
    assert.equal(checkbox.checked, false);
    if (restoreBackup) checkbox.click();
    await click('确认退回');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].route, 'self-update/rollback');
    assert.equal(posts[0].body.restoreBackup, restoreBackup);
    assert.equal(posts[0].body.confirmBusy, false);
    assert.equal(posts[0].body.mode, 'immediate');
    if (posts[0].body.releaseId) assert.equal(posts[0].body.releaseId, 'rel-1');
  }
});

function finish(detail, status = 'completed') {
  if (status === 'completed') {
    detail.staged = [];
    detail.current = candidate;
  }
  detail.lastResult = { id: 'tx1', txId: 'tx1', resultId: 'tx1', action: 'apply', activeReleaseId: detail.current.releaseId, status };
  detail.transaction = { ...detail.transaction, phase: status, result: detail.lastResult };
  return Response.json({ ready: true, pid: 42, releaseId: detail.current.releaseId });
}

test('重启时依次经历断网、503 和启动中，保留草稿和未保存设置，并通知其他标签页', async t => {
  const { w, id, click, button, dialog, ui, jarvis, posts, advance, reads, server, detail, messages, navigation } = await page(t, { channel: true });
  const probes = [];
  server.health = () => {
    probes.push(w.Date.now());
    if (probes.length === 1) throw new TypeError('Failed to fetch');
    if (probes.length === 2) return new Response(null, { status: 503 });
    if (probes.length === 3) return Response.json({ ready: false });
    server.csrf = 'csrf-after-restart';
    return finish(detail);
  };
  id('settings-unsaved').hidden = false;
  id('input').value = '  下一条消息\n还没写完';
  await ui.open();
  await click('立即升级并重启');
  assert.deepEqual(posts[0].body, { releaseId: 'rel-3', mode: 'immediate', confirmBusy: false });
  assert.equal(w.sessionStorage.getItem(draftKey), id('input').value);
  await advance(2500);
  assert.match(dialog().textContent, /正在重启服务，请稍候…（已等待 \d+ 秒）/);
  assert.doesNotMatch(dialog().textContent, /Failed to fetch|503|请求失败/);
  assert.equal(dialog().querySelector('[role=alert]:not([hidden])'), null);
  await advance(6500);
  assert.deepEqual(probes.map(ms => ms - probes[0]), [0, 1200, 2400, 3600]);
  assert.ok(reads.lastIndexOf('self-update') > reads.lastIndexOf('health'));
  assert.equal(jarvis.state.csrf, 'csrf-after-restart');
  assert.ok(messages.some(data => data.type === 'version-changed' && data.releaseId === 'rel-3' && data.status === 'completed'));
  assert.match(dialog().textContent, /升级已完成，保存完当前内容后点击刷新即可加载新界面/);
  assert.ok(button('刷新页面'));
  assert.equal(navigation.length, 0);
  assert.equal(w.sessionStorage.getItem(draftKey), id('input').value);
});

test('确认升级成功 1.2 秒后才自动刷新，恢复最新草稿且不覆盖已有输入', async t => {
  const { ui, w, id, server, detail, advance, navigation, click, button, reads } = await page(t);
  server.health = () => finish(detail);
  await ui.open();
  await click('立即升级并重启');
  if (!reads.includes('health')) await advance(1200);
  assert.ok(button('立即刷新'));
  id('input').value = '升级期间补充的内容';
  await advance(1199);
  assert.equal(navigation.length, 0);
  await advance(1);
  assert.equal(navigation.length, 1);
  const draft = w.sessionStorage.getItem(draftKey);
  assert.equal(draft, id('input').value);
  const restored = await page(t, { draft });
  assert.equal(restored.id('input').value, draft);
  assert.equal(restored.w.sessionStorage.getItem(draftKey), null);
  const existing = await page(t, { draft, input: '已在继续撰写' });
  assert.equal(existing.id('input').value, '已在继续撰写');
});

test('正在执行命令时选择立即升级，即使提交后断线也不重复提交', async t => {
  const { ui, server, click, posts, detail, advance, navigation, reads } = await page(t, { running: busy });
  server.dropResponse = true;
  server.health = () => finish(detail);
  await ui.open();
  await click('立即暂停并升级');
  await advance(5000);
  assert.deepEqual(posts, [{ route: 'self-update/apply', body: { releaseId: 'rel-3', mode: 'immediate', confirmBusy: true }, csrf: 'csrf-token' }]);
  assert.ok(reads.includes('health'));
  assert.equal(navigation.length, 1);
});

test('倒计时内开始编辑设置，或无法保存聊天草稿时，取消自动刷新', async t => {
  for (const block of ['settings', 'editing', 'storage']) {
    const { ui, w, id, server, detail, advance, navigation, click, button, reads } = await page(t);
    server.health = () => finish(detail);
    id('input').value = '待发送内容';
    if (block === 'storage') w.Storage.prototype.setItem = () => { throw new w.DOMException('QuotaExceededError'); };
    await ui.open();
    await click('立即升级并重启');
    if (!reads.includes('health')) await advance(1200);
    if (block === 'settings') id('settings-unsaved').hidden = false;
    if (block === 'editing') id('settings-save').disabled = false;
    await advance(3000);
    assert.equal(navigation.length, 0);
    assert.equal(id('input').value, '待发送内容');
    assert.ok(button('刷新页面'));
  }
});

test('服务仍在切换时不提前刷新，自动退回后保留弹窗和错误记录', async t => {
  const { ui, server, detail, dialog, click, button, advance, navigation, banner } = await page(t);
  let probes = 0;
  server.health = () => {
    if (++probes === 1) {
      detail.transaction.phase = 'rolling_back';
      return Response.json({ ready: true, releaseId: current.releaseId, pid: 41 });
    }
    const response = finish(detail, 'rolled_back');
    detail.lastResult.error = '启动超时';
    detail.lastResult.logTail = '检查端口时没有收到响应\n恢复 <strong>成功</strong>';
    return response;
  };
  await ui.open();
  await click('立即升级并重启');
  await advance(6000);
  assert.equal(probes, 2);
  assert.equal(navigation.length, 0);
  assert.match(dialog().textContent, /新版本启动检查未通过，已自动恢复到上一版本/);
  assert.equal(banner.hidden, false);
  const logs = [...dialog().querySelectorAll('details')].find(node => node.textContent.includes('启动超时'));
  assert.match(logs.textContent, /检查端口时没有收到响应/);
  assert.ok(logs.textContent.includes('恢复 <strong>成功</strong>'));
  assert.ok(button('刷新页面'));
});

test('服务恢复后登录已过期，提示重新打开工作台，停止自动重试', async t => {
  const { ui, click, server, detail, button, advance, navigation, reads } = await page(t);
  server.health = () => {
    server.read = () => new Response(null, { status: 401 });
    return finish(detail);
  };
  await ui.open();
  await click('立即升级并重启');
  await advance(8000);
  assert.ok(button('重新打开工作台'));
  assert.equal(navigation.length, 0);
  assert.equal(reads.filter(path => path === 'health').length, 1);
});

test('关闭弹窗后后台继续等待，重启超过 90 秒停止探测', async t => {
  const { ui, click, dialog, banner, advance, reads, navigation } = await page(t);
  await ui.open();
  await click('立即升级并重启');
  ui.close();
  assert.equal(dialog(), null);
  assert.equal(banner.hidden, false);
  await advance(90_000);
  const count = reads.filter(path => path === 'health').length;
  assert.ok(count >= 74 && count <= 76, String(count));
  await advance(60_000);
  assert.equal(reads.filter(path => path === 'health').length, count);
  assert.equal(navigation.length, 0);
  assert.equal(banner.hidden, false);
});

test('打开工作台时显示上次升级结果，确认后清除提示和圆点', async t => {
  const result = { status: 'completed', id: 'result2' };
  const { ui, banner, dot, button, click, posts, navigation, advance } = await page(t, { result, staged: [] });
  assert.equal(dot.hidden, false);
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /已升级到新版本/);
  assert.ok(button('查看详情', banner));
  await advance(10_000);
  assert.equal(navigation.length, 0);
  await click('知道了', banner);
  assert.deepEqual(posts, [{ route: 'self-update/dismiss-result', body: { resultId: 'result2' }, csrf: 'csrf-token' }]);
  assert.equal(dot.hidden, true);
  assert.equal(banner.hidden, true);
  await ui.refreshSummary();
  assert.equal(banner.hidden, true);
  await ui.open();
  assert.equal(banner.hidden, true);
  assert.equal(dot.hidden, true);
});

test('其他标签页切换版本只提示刷新，不自动刷新或重复广播', async t => {
  const { w, peer, messages, detail, server, jarvis, banner, button, id, navigation, advance, click } = await page(t, { channel: true, staged: [] });
  assert.equal(peer.name, 'superjarvis-self-update');
  const receive = async releaseId => {
    const event = new w.MessageEvent('message', { data: { type: 'version-changed', releaseId, status: 'completed' } });
    peer.dispatchEvent(event);
    peer.onmessage?.(event);
    await settle();
  };
  await receive('rel-2');
  assert.equal(banner.hidden, true);
  detail.current = candidate;
  server.csrf = 'csrf-after-restart';
  await receive('rel-3');
  assert.equal(jarvis.state.csrf, 'csrf-after-restart');
  assert.match(banner.textContent, /服务已切换到新版本，刷新页面即可使用最新界面/);
  assert.ok(button('刷新页面', banner));
  await advance(5000);
  assert.equal(navigation.length, 0);
  assert.equal(messages.length, 0);
  id('input').value = '准备发送的消息';
  await click('刷新页面', banner);
  assert.equal(navigation.length, 1);
  assert.equal(w.sessionStorage.getItem(draftKey), id('input').value);
});

test('只查看进度的标签页收到完成消息后停止等待，保留原页且不重复广播', async t => {
  const transaction = { id: 'tx1', phase: 'draining', mode: 'drain' };
  const { w, ui, peer, detail, server, banner, navigation, messages, advance, button, jarvis } =
    await page(t, { channel: true, transaction });
  await ui.open();
  assert.ok(button('取消升级'));
  server.csrf = 'new-session';
  finish(detail);
  peer.onmessage({ data: { type: 'version-changed', releaseId: candidate.releaseId, status: 'completed' } });
  await settle();
  await advance(6000);
  assert.equal(jarvis.state.csrf, 'new-session');
  assert.ok(button('刷新页面', banner));
  assert.equal(button('取消升级'), undefined);
  assert.deepEqual(messages, []);
  assert.deepEqual(navigation, []);
});

test('取消升级会清除这次保存的草稿，输入框保持原样', async t => {
  const { w, id, ui, click } = await page(t, { running: busy, input: '还没发送的消息' });
  await ui.open();
  await click('等当前任务完成后自动升级');
  assert.equal(w.sessionStorage.getItem(draftKey), id('input').value);
  await click('取消升级');
  assert.equal(id('input').value, '还没发送的消息');
  assert.equal(w.sessionStorage.getItem(draftKey), null);
});

test('检查后上一版本已变，必须重新确认，恢复数据的选项不会沿用', async t => {
  const { ui, detail, dialog, click, posts } = await page(t);
  await ui.open();
  await click('退回上一版本');
  dialog().querySelector('input[type=checkbox]').click();
  detail.previous = { releaseId: 'other', title: '不同的旧版本' };
  await click('刷新状态');
  assert.equal(dialog().querySelector('input[type=checkbox]'), null);
  await click('退回上一版本');
  assert.match(dialog().textContent, /不同的旧版本/);
  assert.equal(dialog().querySelector('input[type=checkbox]').checked, false);
  await click('确认退回');
  assert.equal(posts[0].body.releaseId, 'other');
  assert.equal(posts[0].body.restoreBackup, false);
});

test('服务已接受立即升级但步骤尚未改变时，不能重复切换，也不误报等待任务', async t => {
  for (const phase of ['queued', 'draining']) {
    const { ui, server, dialog, button, click, banner, detail, advance, navigation } =
      await page(t, { running: phase === 'queued' ? inactive : busy });
    await ui.open();
    server.phase = phase;
    if (phase === 'draining') {
      await click('等当前任务完成后自动升级');
      await click('不等了，立即升级');
    } else await click('立即升级并重启');
    assert.match(banner.textContent, /准备重启/);
    assert.match(dialog().textContent, /已选择立即重启/);
    assert.equal(button('不等了，立即升级'), undefined);
    detail.transaction.phase = 'stopping';
    server.health = () => finish(detail);
    await advance(6000);
    assert.equal(navigation.length, 1);
  }
});

test('版本已在别处切换，直接打开弹窗也会先更新登录信息，再提交确认', async t => {
  const { ui, detail, server, click, posts } = await page(t);
  finish(detail);
  server.csrf = 'new-session';
  await ui.open();
  await click('知道了');
  assert.equal(posts[0].csrf, 'new-session');
});

test('登录过期时有编辑内容，可以在新标签页登录并保留原页', async t => {
  const { ui, id, server, w, click, navigation, dialog, button } = await page(t);
  server.read = () => new Response(null, { status: 401 });
  id('settings-unsaved').hidden = false;
  const opened = [];
  w.open = (...args) => opened.push(args);
  await ui.open();
  await click('重新打开工作台');
  assert.deepEqual(opened, [['/', '_blank', 'noopener']]);
  assert.deepEqual(navigation, []);
  assert.match(dialog().textContent, /重新检查/);
  server.read = null;
  await click('重新检查');
  assert.ok(button('立即升级并重启'));
});

test('恢复尚未确认时不显示可升级提示，关闭消息失败时给出重试入口', async t => {
  const result = { id: 'failed1', status: 'failed', needsRecovery: true, error: '恢复中断' };
  const { ui, server, banner, button, click, dialog, dot } = await page(t, { result });
  server.reject = 500;
  await click('知道了', banner);
  assert.equal(banner.hidden, false);
  assert.equal(dot.hidden, false);
  assert.ok(button('重新检查', banner));
  await ui.open();
  assert.doesNotMatch(dialog().textContent, /可以直接升级/);
  assert.equal(button('立即升级并重启'), undefined);
  assert.equal(button('退回上一版本'), undefined);
  assert.match(dialog().textContent, /恢复中断/);
});

test('空闲时提交升级遇到新任务，按最新任务列表重新确认，不能自动改为暂停', async t => {
  for (const inline of [true, false]) {
    const { ui, click, server, detail, reads, posts, button, dialog } = await page(t);
    await ui.open();
    server.conflict = { code: 'SELF_UPDATE_BUSY_CHANGED', ...(inline && { busy }) };
    if (!inline) detail.busy = busy;
    await click('立即升级并重启');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.confirmBusy, false);
    assert.equal(reads.filter(route => route === 'self-update').length, inline ? 1 : 2);
    assert.match(dialog().textContent, /刚刚有部门开始处理任务，请重新确认是等任务完成还是立即暂停升级。/);
    assert.match(dialog().textContent, /研发部.*正在运行测试/);
    assert.ok(button('等当前任务完成后自动升级'));
    assert.ok(button('立即暂停并升级'));
    assert.equal(button('立即升级并重启'), undefined);
    server.conflict = null;
    await click(inline ? '立即暂停并升级' : '等当前任务完成后自动升级');
    assert.equal(posts[1].body.mode, inline ? 'immediate' : 'drain');
    assert.equal(posts[1].body.confirmBusy === true, inline);
    assert.doesNotMatch(dialog().textContent, /刚刚有部门/);
  }
});

test('退回时有了新任务，重新选择备份和等待方式，明确暂停后才确认中断', async t => {
  const { ui, click, dialog, server, posts, button } = await page(t);
  await ui.open();
  await click('退回上一版本');
  dialog().querySelector('input[type=checkbox]').click();
  server.conflict = { code: 'SELF_UPDATE_BUSY_CHANGED', busy };
  await click('确认退回');
  assert.deepEqual(posts[0].body, { releaseId: 'rel-1', mode: 'immediate', restoreBackup: true, confirmBusy: false });
  assert.equal(button('确认退回'), undefined);
  assert.match(dialog().textContent, /研发部/);
  server.conflict = null;
  await click('退回上一版本');
  assert.equal(dialog().querySelector('input[type=checkbox]').checked, false);
  await click('确认退回');
  assert.deepEqual(posts[1].body, { releaseId: 'rel-1', mode: 'drain', restoreBackup: false });
  await click('不等了，立即退回');
  assert.deepEqual(posts[2].body, { transactionId: 'tx1', mode: 'immediate', confirmBusy: true });
});

test('升级完成和即将刷新时都要保护正在编辑的事项、标签和回复内容', async t => {
  const contexts = [
    ['事项详情', ({ w }) => { w.jarvisProjectsMatters = { isSheetOpen: () => true }; }],
    ['收起的标签', ({ jarvis }) => { jarvis.contextTags = { getSelectedIds: () => ['proj:we'] }; }],
    ...['pm-sheet-overlay', 'pm-create-project-form', 'context-tags-modal', 'context-tags-library'].map(name =>
      [name, ({ d }) => { const pane = d.createElement('div'); pane.id = name; d.body.append(pane); }]),
    ...[['composer-context-strip', 'pm-ctx-pill'], ['context-tags-attached', 'ct-chip']].map(([name, cls]) =>
      [name, ({ d, id }) => {
        const strip = d.createElement('div'), chip = d.createElement('span');
        strip.id = name;
        chip.className = cls;
        strip.append(chip);
        id('composer').append(strip);
      }]),
    ['回复引用', ({ d }) => { d.querySelector('#composer .reply-context').hidden = false; }],
  ];
  for (const [index, [name, edit]] of contexts.entries()) {
    const fixture = await page(t, { chat: name === '回复引用', input: '尚未发送' });
    const { ui, click, server, detail, advance, navigation, button, dialog, w } = fixture;
    server.health = () => finish(detail);
    await ui.open();
    if (index % 2 === 0) edit(fixture);
    await click('立即升级并重启');
    await advance(1200);
    if (index % 2) {
      assert.ok(button('立即刷新'), name);
      edit(fixture);
    }
    await advance(3000);
    assert.equal(navigation.length, 0, name);
    assert.match(dialog().textContent, /升级已完成，保存完当前内容后点击刷新即可加载新界面/, name);
    assert.ok(button('刷新页面'), name);
    assert.equal(w.sessionStorage.getItem(draftKey), '尚未发送', name);
  }
});

test('聊天在发送前被升级服务明确拒绝，清除待发送气泡、恢复原文并保留后写的消息', async t => {
  for (const [code, status, message] of [
    ['SELF_UPDATE_DRAINING', 409, '正在等待任务结束，升级后请重新发送。'],
    ['SELF_UPDATE_VERIFYING', 503, '正在检查新版本，请稍后再发。'],
    ['SELF_UPDATE_NEEDS_RECOVERY', 503, '还没有确认数据是否已恢复，请先检查。'],
  ]) {
    const { w, id, server, posts } = await page(t, { chat: true });
    const input = id('input'), thread = id('thread');
    const type = text => { input.value = text; input.dispatchEvent(new w.Event('input', { bubbles: true })); };
    for (const next of ['', '重启时刚写的另一条消息']) {
      const response = Promise.withResolvers();
      server.chat = () => response.promise;
      const original = '  请检查项目\n再告诉我结果  ';
      type(original);
      id('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      assert.equal(posts.at(-1).route, 'chat');
      assert.equal(input.value, '');
      assert.match(thread.textContent, /发送中/);
      if (next) type(next);
      response.resolve(Response.json({ error: message, code }, { status }));
      await settle();
      assert.equal(input.value, next || original, code);
      assert.equal(id('send-message').disabled, false);
      assert.equal(id('chat-feedback').textContent, message);
      assert.equal(thread.querySelector('.message.user'), null);
      assert.doesNotMatch(thread.textContent, /发送中|发送结果|请检查项目/);
      assert.deepEqual(JSON.parse(w.sessionStorage.getItem('jarvis.chat.outbox:/jarvis/')), []);
    }
    assert.equal(posts.length, 2);
  }
});

test('重试发送时遇到升级，只有上次发送结果仍不明确时才保留待确认消息', async t => {
  for (const previousStatus of [400, 503]) {
    const { w, id, server, posts, button } = await page(t, { chat: true });
    const input = id('input'), thread = id('thread');
    server.chat = () => Response.json({ error: '发送失败' }, { status: previousStatus });
    input.value = '之前发过的消息';
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    id('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    server.chat = () => Response.json({ code: 'SELF_UPDATE_VERIFYING', error: '正在检查新版本。' }, { status: 503 });
    button('重试发送', thread).click();
    await settle();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].body.submissionId, posts[0].body.submissionId);
    assert.equal(id('chat-feedback').textContent, '正在检查新版本。');
    if (previousStatus === 400) {
      assert.equal(input.value, '之前发过的消息');
      assert.equal(thread.querySelector('.message.user'), null);
    } else {
      assert.match(thread.textContent, /发送状态待确认/);
      assert.ok(button('重试发送', thread));
    }
  }
});

test('退回旧版后连续稳定十五秒才通知其他页面，提示仅说明服务已恢复响应', async t => {
  const { ui, click, dialog, banner, button, server, reads, advance, messages, navigation } = await page(t, { channel: true });
  await ui.open();
  await click('退回上一版本');
  await click('确认退回');
  server.health = () => Response.json({ ready: true, pid: 21 });
  server.read = () => new Response(null, { status: 404 });
  await advance(1200);
  assert.equal(ui.state.reconnecting, true);
  assert.doesNotMatch(dialog().textContent, /先前版本已恢复响应/);
  assert.deepEqual(messages, []);
  await advance(14_999);
  assert.equal(ui.state.reconnecting, true);
  assert.deepEqual(messages, []);
  await advance(601);
  assert.equal(ui.state.reconnecting, false);
  const message = /先前版本已恢复响应，刷新页面即可重新打开；如后台仍在收尾，请稍候片刻/;
  assert.match(dialog().textContent, message);
  assert.match(banner.textContent, message);
  assert.ok(button('刷新页面'));
  assert.ok(button('刷新页面', banner));
  assert.equal(messages.length, 1);
  const event = messages[0];
  assert.ok(event.eventId);
  assert.equal(event.type, 'version-changed');
  assert.equal(event.txId, 'tx1');
  assert.equal(event.fromReleaseId, 'rel-2');
  assert.equal(event.toReleaseId, 'rel-1');
  assert.equal(event.status, 'completed');
  assert.equal(event.legacy, true);
  ui.close();
  await ui.open();
  await advance(100000);
  assert.equal(reads.filter(path => path === 'health').length, 14);
  assert.equal(reads.filter(path => path === 'self-update').length, 15);
  assert.equal(navigation.length, 0);
  assert.ok(button('刷新页面'));
  const other = await page(t, { channel: true });
  await other.ui.open();
  other.server.csrf = 'renewed-legacy-token';
  other.server.read = server.read;
  other.peer.onmessage({ data: event });
  await settle();
  assert.match(other.banner.textContent, message);
  assert.equal(other.jarvis.state.csrf, 'renewed-legacy-token');
  assert.equal(other.reads.filter(path => path === 'self-update').length, 1);
});

test('普通读取遇到 404 不会误报已恢复版本', async t => {
  const { ui, server, dialog, messages } = await page(t, { channel: true });
  server.read = () => new Response(null, { status: 404 });
  await ui.open();
  assert.doesNotMatch(dialog().textContent, /先前版本已恢复响应/);
  assert.match(dialog().textContent, /重新检查/);
  assert.deepEqual(messages, []);
});

test('升级后找不到升级接口或退回目标与运行版本不同，不误报已恢复', async t => {
  for (const rollback of [true, false]) {
    const { ui, click, server, dialog, advance, messages, reads, button } = await page(t, { channel: true });
    await ui.open();
    if (rollback) {
      await click('退回上一版本');
      await click('确认退回');
    } else await click('立即升级并重启');
    server.health = () => Response.json({ ready: true, releaseId: current.releaseId });
    server.read = () => new Response(null, { status: 404 });
    await advance(100_000);
    assert.equal(ui.state.reconnecting, false);
    assert.equal(reads.filter(path => path === 'health').length, 1);
    assert.doesNotMatch(dialog().textContent, /先前版本已恢复响应|升级已完成/);
    assert.match(dialog().textContent, /暂时无法确认当前版本/);
    assert.ok(button('刷新页面'));
    assert.equal(messages[0].status, 'unknown');
    assert.equal(messages[0].toReleaseId, current.releaseId);
  }
});

test('退回旧版后，草稿和未完成的编辑都要在手动刷新前得到保护', async t => {
  const { ui, click, server, dialog, advance, id, reads, navigation, w } = await page(t, { input: '尚未发送' });
  await ui.open();
  await click('退回上一版本');
  await click('确认退回');
  server.health = () => Response.json({ ready: true, releaseId: 'rel-1', pid: 21 });
  server.read = () => new Response(null, { status: 404 });
  await advance(16_800);
  await click('刷新页面');
  assert.match(dialog().textContent, /请先复制草稿并清空输入框/);
  assert.equal(w.sessionStorage.getItem(draftKey), '尚未发送');
  assert.equal(navigation.length, 0);
  id('input').value = '';
  id('settings-unsaved').hidden = false;
  await click('刷新页面');
  assert.match(dialog().textContent, /请先保存当前内容/);
  assert.equal(navigation.length, 0);
  ui.close();
  await ui.open();
  assert.equal(reads.filter(path => path === 'self-update').length, 15);
  id('settings-unsaved').hidden = true;
  await click('刷新页面');
  assert.equal(navigation.length, 1);
});

test('跨页从原版本升级再退回原版本，按事件编号去重，两次都同步登录信息', async t => {
  const { peer, detail, server, jarvis, banner, button, reads, messages, navigation, advance } = await page(t, { channel: true });
  const first = { type: 'version-changed', eventId: 'change-a', txId: 'tx-a', fromReleaseId: current.releaseId,
    toReleaseId: candidate.releaseId, status: 'completed', action: 'apply' };
  const second = { ...first, eventId: 'change-b', txId: 'tx-b', fromReleaseId: candidate.releaseId,
    toReleaseId: current.releaseId, action: 'rollback' };
  const deliver = async data => { peer.onmessage({ data }); await settle(); };
  server.csrf = 'session-a';
  detail.current = candidate;
  await deliver(first);
  assert.equal(jarvis.state.csrf, 'session-a');
  assert.match(banner.textContent, /服务已切换到新版本/);
  assert.ok(button('刷新页面', banner));
  banner.querySelector('[aria-label="关闭提示"]').click();
  await deliver(first);
  assert.equal(banner.hidden, true);
  server.csrf = 'session-b';
  detail.current = current;
  await deliver(second);
  assert.equal(jarvis.initialReleaseId, current.releaseId);
  assert.equal(jarvis.state.csrf, 'session-b');
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /服务已切换版本，刷新页面即可使用对应界面/);
  assert.doesNotMatch(banner.textContent, /新版本/);
  assert.ok(button('刷新页面', banner));
  await deliver(first);
  await deliver(second);
  await advance(5000);
  assert.deepEqual(reads, ['state', 'state', 'state']);
  assert.deepEqual(navigation, []);
  assert.deepEqual(messages, []);
});

test('退回未通过检查时，进度、结果和其他标签页都说明正在恢复或已恢复原版本', async t => {
  const { ui, server, detail, dialog, click, advance, messages, navigation, banner } = await page(t, { channel: true });
  await ui.open();
  await click('退回上一版本');
  await click('确认退回');
  server.health = () => Response.json({ ready: true, releaseId: current.releaseId });
  detail.transaction.phase = 'rolling_back';
  await advance(1200);
  assert.match(dialog().textContent, /退回过程检查未通过，正在恢复原版本。/);
  assert.equal(dialog().querySelector('[aria-current=step]').textContent, '恢复原版本');
  assert.doesNotMatch(dialog().textContent, /新版本启动检查未通过/);
  finish(detail, 'rolled_back');
  detail.lastResult.action = 'rollback';
  await advance(2400);
  assert.deepEqual(navigation, []);
  const copy = /退回上一版本未通过启动检查，已自动恢复原版本/;
  assert.match(dialog().textContent, copy);
  assert.match(banner.textContent, copy);
  assert.doesNotMatch(dialog().textContent, /新版本启动检查未通过/);
  assert.equal(messages[0].action, 'rollback');
  const other = await page(t, { channel: true });
  other.peer.onmessage({ data: messages[0] });
  await settle();
  assert.match(other.banner.textContent, copy);
  const reopened = await page(t, { result: detail.lastResult });
  assert.match(reopened.banner.textContent, copy);
});

async function startLegacyRollback(t, creatorPid = 10) {
  const fixture = await page(t, { channel: true });
  const { ui, server, click } = fixture;
  server.creatorPid = creatorPid;
  await ui.open();
  await click('退回上一版本');
  await click('确认退回');
  server.read = () => new Response(null, { status: 404 });
  return fixture;
}

test('旧版健康检查中断后，从下一次正常回复起重新计算稳定时间', async t => {
  for (const fault of [
    () => new Response(null, { status: 503 }),
    () => { throw new TypeError('Failed to fetch'); },
    () => Response.json({ ready: false, pid: 20 }),
    () => Response.json({ ready: true, pid: 20, shutdown: true }),
    () => Response.json({ ready: true }),
  ]) {
    const { ui, server, advance, messages, banner } = await startLegacyRollback(t);
    const healthy = () => Response.json({ ready: true, pid: 20 });
    server.health = healthy;
    await advance(14_400);
    server.health = fault;
    await advance(1200);
    server.health = healthy;
    await advance(15_600);
    assert.equal(ui.state.reconnecting, true);
    assert.match(banner.textContent, /正在重启服务/);
    assert.deepEqual(messages, []);
    await advance(1200);
    assert.equal(ui.state.reconnecting, false);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].status, 'completed');
  }
});

test('旧服务不计入稳定时间，更换进程后至少再通过三次检查并稳定十五秒', async t => {
  const { ui, server, advance, messages, w } = await startLegacyRollback(t);
  let pid = 10;
  server.health = () => Response.json({ ready: true, pid });
  await advance(19_200);
  assert.equal(ui.state.reconnecting, true);
  pid = 11;
  await advance(14_400);
  pid = 12;
  await advance(14_400);
  assert.equal(ui.state.reconnecting, true);
  assert.deepEqual(messages, []);
  pid = 13;
  await advance(1200);
  const now = w.Date.now;
  w.Date.now = () => now() + 16_000;
  await advance(1200);
  assert.equal(ui.state.reconnecting, true);
  assert.deepEqual(messages, []);
  await advance(1200);
  assert.equal(ui.state.reconnecting, false);
  assert.equal(messages.length, 1);
});

test('旧服务没有退出或始终缺少进程编号时，九十秒后停止检查，不广播成功', async t => {
  const { ui, server, advance, messages, reads, dialog, button, jarvis, click } = await page(t, { channel: true });
  jarvis.state.pid = 10;
  await ui.open();
  await click('退回上一版本');
  await click('确认退回');
  server.read = () => new Response(null, { status: 404 });
  server.health = () => Response.json({ ready: true, pid: 10 });
  await advance(48_000);
  server.health = () => Response.json({ ready: true });
  await advance(42_000);
  assert.equal(ui.state.reconnecting, false);
  assert.match(dialog().textContent, /已等待 90 秒/);
  assert.ok(button('重新检查'));
  const count = reads.length;
  await advance(12_000);
  assert.equal(reads.length, count);
  assert.deepEqual(messages, []);
});

test('重试旧消息时遇到升级，原来的失败消息还能重试，输入框保留另一条草稿', async t => {
  const { w, id, server, posts, button } = await page(t, { chat: true });
  const input = id('input'), thread = id('thread');
  const type = text => { input.value = text; input.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const outbox = () => JSON.parse(w.sessionStorage.getItem('jarvis.chat.outbox:/jarvis/'));
  server.chat = () => Response.json({ error: '发送失败' }, { status: 400 });
  type('第一条发送失败的消息');
  id('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const failed = outbox();
  assert.equal(failed[0].phase, 'failed');
  type('另一条尚未写完的消息');
  for (const [status, code] of [[503, 'SELF_UPDATE_VERIFYING'], [409, 'SELF_UPDATE_DRAINING'], [503, 'SELF_UPDATE_NEEDS_RECOVERY']]) {
    server.chat = () => Response.json({ error: '请等服务恢复后再试。', code }, { status });
    button('重试发送', thread).click();
    await settle();
    assert.deepEqual(posts.at(-1).body, posts[0].body);
    assert.deepEqual(outbox(), failed);
    assert.equal(input.value, '另一条尚未写完的消息');
    assert.equal(thread.querySelectorAll('.message.user').length, 1);
    assert.match(thread.textContent, /第一条发送失败的消息.*发送失败/);
    assert.doesNotMatch(thread.textContent, /发送状态待确认/);
    assert.ok(button('重试发送', thread));
    assert.equal(id('chat-feedback').textContent, '请等服务恢复后再试。');
  }
  assert.equal(posts.length, 4);
});

test('项目管理中仅填补充说明、收起待办或项目草稿后，升级都不会自动刷新', async t => {
  for (const [hub, field, collapse] of [
    ['__inbox__', 'ph-inbox-inline-next', false],
    ['__inbox__', 'ph-inbox-inline-next', true],
    ['__inbox__', 'ph-inbox-inline-title', true],
    ['p', 'ph-inline-title', true],
    ['p', 'ph-inline-status', true],
    ['p', 'ph-inline-group', true],
  ]) {
    const { w, ui, click, id, server, detail, advance, dialog, button, navigation } = await page(t, { hub });
    const toggle = () => hub === 'p' ? id('ph-toggle-inline-capture') :
      id('ph-root').querySelector('.ph-sheet-head-top button');
    toggle().click();
    const editor = id(field);
    const select = editor.tagName === 'SELECT';
    editor.value = field === 'ph-inline-group' ? '' : select ? 'idea' : '重启后继续补充';
    editor.dispatchEvent(new w.Event(select ? 'change' : 'input', { bubbles: true }));
    if (collapse) {
      toggle().click();
      assert.equal(id(field), null);
    }
    assert.equal(w.projectHubUI.isDirty(), true, field);
    server.health = () => finish(detail);
    await ui.open();
    await click('立即升级并重启');
    await advance(3600);
    assert.deepEqual(navigation, [], field);
    assert.match(dialog().textContent, /升级已完成，保存完当前内容后点击刷新即可加载新界面/);
    assert.ok(button('刷新页面'));
    if (collapse) toggle().click();
    assert.equal(id(field).value, editor.value);
  }
});

test('项目草稿保存失败后仍保护内容，成功保存后可以刷新', async t => {
  const { w, ui, click, id, server, detail, advance, navigation } = await page(t, { hub: 'p' });
  id('ph-toggle-inline-capture').click();
  id('ph-inline-title').value = '准备保存';
  id('ph-inline-title').dispatchEvent(new w.Event('input', { bubbles: true }));
  const save = async () => {
    id('ph-inline-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    await advance(0);
  };
  server.reject = 500;
  await save();
  assert.equal(id('ph-inline-title').value, '准备保存');
  id('ph-toggle-inline-capture').click();
  server.reject = null;
  server.health = () => finish(detail);
  await ui.open();
  await click('立即升级并重启');
  await advance(3600);
  assert.deepEqual(navigation, []);
  ui.close();
  id('ph-toggle-inline-capture').click();
  await save();
  assert.equal(id('ph-inline-form'), null);
  await click('刷新页面', id('self-update-banner'));
  assert.equal(navigation.length, 1);
});

test('选中回复或取消问题关联，即使引用已经隐藏也会阻止自动刷新', async t => {
  for (const mode of ['select', 'unlink', 'automatic']) {
    const replyContext = mode === 'automatic' ? { id: 'q1', workRef: 'JW-1' } : null;
    const { jarvis, d, ui, click, server, detail, advance, dialog, navigation, button } = await page(t, { chat: true, replyContext });
    server.health = () => finish(detail);
    await ui.open();
    await click('立即升级并重启');
    if (!replyContext) {
      await advance(1200);
      assert.ok(button('立即刷新'));
      jarvis.selectWork({ workRef: 'JW-1', questionId: 'q1' });
    }
    const quote = d.querySelector('.reply-context');
    assert.equal(quote.hidden, false);
    if (mode !== 'select') {
      quote.querySelector('button').click();
      assert.equal(quote.hidden, true);
    }
    assert.equal(jarvis.hasReplyEdits(), true);
    await advance(3600);
    assert.deepEqual(navigation, []);
    assert.match(dialog().textContent, /保存完当前内容后点击刷新/);
  }
});

test('升级失败后恢复了原版本或更换了服务进程，先更新登录信息再结束等待', async t => {
  for (const restored of [true, false]) {
    const { jarvis, ui, click, detail, server, dialog, advance, button, posts, reads, navigation, messages } =
      await page(t, { channel: true });
    server.creatorPid = 18;
    await ui.open();
    await click('立即升级并重启');
    const response = Promise.withResolvers();
    server.csrf = 'renewed-token';
    server.state = () => response.promise;
    server.health = () => Response.json({ ready: true, releaseId: current.releaseId, pid: restored ? 18 : 19 });
    finish(detail, 'failed');
    detail.lastResult.failedPhase = 'backing_up';
    if (restored) detail.lastResult.restoredReleaseId = current.releaseId;
    await advance(1200);
    assert.equal(reads.at(-1), 'state');
    assert.equal(ui.state.reconnecting, true);
    assert.equal(button('知道了'), undefined);
    assert.deepEqual(messages, []);
    response.resolve(Response.json({ csrf: server.csrf }));
    await settle();
    assert.equal(ui.state.reconnecting, false);
    assert.equal(jarvis.state.csrf, server.csrf);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].eventId);
    assert.deepEqual(messages[0], { type: 'session-rotated', eventId: messages[0].eventId,
      restoredReleaseId: current.releaseId, action: 'apply' });
    assert.match(dialog().textContent, /升级未完成/);
    assert.match(dialog().querySelector('[role=status]').textContent, /备份数据/);
    if (restored) assert.match(dialog().textContent, /已恢复到版本 rel-2/);
    await advance(5000);
    assert.equal(reads.filter(path => path === 'health').length, 1);
    assert.deepEqual(navigation, []);
    await click('知道了');
    assert.equal(posts.at(-1).csrf, server.csrf);
    assert.equal(button('知道了'), undefined);
    await click('立即升级并重启');
    assert.equal(posts.at(-1).csrf, server.csrf);
    assert.equal(ui.state.reconnecting, true);
  }
});

test('自动恢复记录显示出错的步骤和恢复版本，也能使用中断时记录的步骤', async t => {
  for (const fromTransaction of [true, false]) {
    const result = { id: 'tx-r', txId: 'tx-r', action: 'rollback', status: 'rolled_back',
      restoredReleaseId: 'rel-2', ...(!fromTransaction && { phase: 'verifying' }), error: '启动检查超时' };
    const transaction = { id: 'tx-r', action: 'rollback', phase: 'rolled_back',
      ...(fromTransaction && { interruptedPhase: 'starting' }) };
    const { ui, dialog } = await page(t, { result, transaction });
    await ui.open();
    const box = dialog().querySelector('[role=status]');
    assert.match(box.textContent, /已恢复到版本 rel-2/);
    assert.match(box.textContent, fromTransaction ? /启动上一版本/ : /检查健康状态/);
    assert.match(box.querySelector('details').textContent, /启动检查超时/);
    assert.doesNotMatch(box.textContent, /verifying|starting/);
  }
});

test('需要恢复时始终提示检查版本和数据，确认恢复后显示可关闭的成功消息', async t => {
  for (const topLevel of [false, true]) {
    const result = topLevel ? null : { id: 'interrupted', needsRecovery: true };
    const { ui, dialog, banner, detail, button, click, posts, dot } = await page(t, { result, staged: [] });
    if (!topLevel) assert.match(banner.textContent, /还无法确认版本和数据是否已恢复/);
    detail.needsRecovery = topLevel;
    await ui.open();
    for (const el of [dialog(), banner]) assert.match(el.textContent, /请先检查服务、日志和备份/);
    assert.equal(button('退回上一版本'), undefined);
    assert.doesNotMatch(dialog().textContent, /可以直接升级/);
    detail.needsRecovery = false;
    detail.lastResult = { id: 'checked', action: 'recover', status: 'recovered', needsRecovery: false, restoredReleaseId: 'rel-2' };
    await click('刷新状态');
    for (const el of [dialog(), banner]) {
      assert.match(el.textContent, /已完成异常恢复检查，服务已恢复正常/);
      assert.ok(button('知道了', el));
    }
    assert.ok(button('退回上一版本'));
    await click('知道了');
    assert.equal(posts.at(-1).body.resultId, 'checked');
    assert.equal(banner.hidden, true);
    assert.equal(dot.hidden, true);
    assert.doesNotMatch(dialog().textContent, /异常恢复检查/);
  }
});

test('保存中收起项目表单，保存失败后仍保留草稿并阻止自动刷新', async t => {
  const { w, d, ui, click, id, server, detail, advance, dialog, navigation } = await page(t, { hub: 'p' });
  const pending = Promise.withResolvers();
  w.jarvisProjectsMatters.sendMutation = () => pending.promise;
  id('ph-toggle-inline-capture').click();
  id('ph-inline-title').value = '未能保存的计划';
  id('ph-inline-title').dispatchEvent(new w.Event('input', { bubbles: true }));
  id('ph-inline-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  id('ph-toggle-inline-capture').click();
  assert.equal(id('ph-inline-form'), null);
  d.dispatchEvent(new w.Event('jarvis:matters-updated'));
  pending.resolve({ ok: false });
  await settle();
  await advance(0);
  server.health = () => finish(detail);
  await ui.open();
  await click('立即升级并重启');
  await advance(3600);
  assert.deepEqual(navigation, []);
  assert.match(dialog().textContent, /保存完当前内容后点击刷新/);
  ui.close();
  id('ph-toggle-inline-capture').click();
  assert.equal(id('ph-inline-title').value, '未能保存的计划');
});

test('右侧跟进栏切换到运营后，新建项目表单里的草稿也能阻止自动刷新', async t => {
  const { w, id, ui, click, server, detail, advance, navigation, dialog } = await page(t, { sidebar: true });
  id('pm-add-project-btn').click();
  id('pm-new-proj-name').value = '还未保存的项目';
  id('pm-new-proj-name').dispatchEvent(new w.Event('input', { bubbles: true }));
  id('pm-tab-ops').click();
  id('pm-tab-ops').click();
  assert.equal(id('pm-create-project-form'), null);
  server.health = () => finish(detail);
  await ui.open();
  await click('立即升级并重启');
  await advance(3600);
  assert.deepEqual(navigation, []);
  assert.match(dialog().textContent, /保存完当前内容后点击刷新/);
  ui.close();
  id('pm-tab-projects').click();
  assert.equal(id('pm-new-proj-name').value, '还未保存的项目');
});

test('恢复数据访问期间保持重连，只显示一个检查健康状态步骤', async t => {
  const { ui, click, server, detail, advance, dialog, banner, navigation, messages } = await page(t, { channel: true });
  await ui.open();
  await click('立即升级并重启');
  server.health = () => Response.json({ ready: true, pid: 24, releaseId: candidate.releaseId });
  detail.current = candidate;
  for (const phase of ['verifying', 'releasing', 'releasing']) {
    detail.transaction.phase = phase;
    await advance(1200);
    assert.equal(ui.state.activePhase, phase);
    assert.equal(ui.state.reconnecting, true);
    const steps = [...dialog().querySelectorAll('.su-steps li')];
    assert.equal(steps.filter(step => step.textContent === '检查健康状态').length, 1);
    assert.equal(dialog().querySelector('[aria-current="step"]').textContent, '检查健康状态');
    assert.match(banner.textContent, /正在重启服务/);
    assert.deepEqual(navigation, []);
    assert.deepEqual(messages, []);
  }
  finish(detail);
  await advance(1200);
  assert.equal(ui.state.reconnecting, false);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'version-changed');
  const fresh = await page(t, { transaction: { id: 'tx2', phase: 'releasing' } });
  await fresh.ui.open();
  assert.equal(fresh.ui.state.reconnecting, true);
  assert.equal(fresh.dialog().querySelector('[aria-current="step"]').textContent, '检查健康状态');
});

test('离开项目管理前，未保存的补充说明和收起的草稿仍会要求确认', async t => {
  for (const [hub, field, collapse] of [
    ['__inbox__', 'ph-inbox-inline-next', false], ['__inbox__', 'ph-inbox-inline-next', true],
    ['__inbox__', 'ph-inbox-inline-title', true], ['p', 'ph-inline-title', true],
  ]) {
    const { w, id } = await page(t, { hub, settings: true });
    const toggle = () => (hub === 'p' ? id('ph-toggle-inline-capture') :
      id('ph-root').querySelector('.ph-sheet-head-top button')).click();
    toggle();
    const edit = value => {
      id(field).value = value;
      id(field).dispatchEvent(new w.Event('input', { bubbles: true }));
    };
    edit('  ');
    assert.equal(w.projectHubUI.isDirty(), false);
    edit('离开前还需要保存的内容');
    if (collapse) toggle();
    assert.equal(w.projectHubUI.isDirty(), true);
    w.history.replaceState(null, '', '#settings');
    w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    assert.equal(w.location.hash, '#projects/p/' + hub);
    assert.equal(w.projectHubUI.isActive(), true);
    id('ph-unsaved-stay').click();
    if (collapse) toggle();
    assert.equal(id(field).value, '离开前还需要保存的内容');
    edit('');
    assert.equal(w.projectHubUI.isDirty(), false);
  }
});

test('仅摘要要求检查恢复情况时，关闭上次结果也不会隐藏警告或允许升级', async t => {
  for (const result of [null, { id: 'older', status: 'failed', dismissed: true }]) {
    const { ui, banner, dialog, button, server, click, detail } = await page(t, { result, needsRecovery: true });
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent, /还无法确认版本和数据是否已恢复/);
    await ui.open();
    assert.match(dialog().textContent, /请先检查服务、日志和备份/);
    assert.equal(button('立即升级并重启'), undefined);
    assert.equal(button('退回上一版本'), undefined);
    assert.equal(button('知道了'), undefined);
    assert.equal(ui.state.needsRecovery, true);
    server.needsRecovery = false;
    detail.needsRecovery = true;
    await click('刷新状态');
    assert.match(banner.textContent, /还无法确认版本和数据是否已恢复/);
    detail.needsRecovery = false;
    await click('刷新状态');
    assert.equal(banner.hidden, true);
    assert.ok(button('立即升级并重启'));
  }
});

test('退回失败并重启后，其他页面只更新一次登录信息，保留正在输入的消息', async t => {
  const origin = await page(t, { channel: true });
  await origin.ui.open();
  await origin.click('退回上一版本');
  await origin.click('确认退回');
  origin.server.csrf = 'after-restart';
  origin.server.health = () => Response.json({ ready: true, pid: 24, releaseId: current.releaseId });
  finish(origin.detail, 'failed');
  Object.assign(origin.detail.lastResult, { action: 'rollback', restoredReleaseId: current.releaseId });
  await origin.advance(1200);
  const [event] = origin.messages;
  assert.equal(event.type, 'session-rotated');
  assert.equal(event.action, 'rollback');
  assert.ok(event.eventId);
  assert.equal(JSON.stringify(event).includes(origin.server.csrf), false);
  for (const opened of [true, false]) {
    const { ui, click, server, detail, peer, reads, posts, jarvis, dialog, banner, id, navigation, messages } =
      await page(t, { channel: true, input: '尚未写完的消息' });
    if (opened) await ui.open();
    server.csrf = 'peer-session';
    if (opened) detail.lastResult = origin.detail.lastResult;
    peer.onmessage({ data: event });
    peer.onmessage({ data: event });
    await settle();
    assert.equal(jarvis.state.csrf, server.csrf);
    assert.equal(id('input').value, '尚未写完的消息');
    assert.equal(banner.hidden, false);
    assert.match(banner.textContent, /退回未完成，服务已重新启动。当前页面已重新连接/);
    assert.doesNotMatch(banner.textContent, /新版本|已升级/);
    peer.onmessage({ data: event });
    await settle();
    assert.equal(reads.filter(route => route === 'state').length, 2);
    assert.deepEqual(messages, []);
    assert.deepEqual(navigation, []);
    if (opened) {
      assert.match(dialog().textContent, /当前页面已重新连接/);
      await click('知道了');
    } else await ui.open();
    await click('立即升级并重启');
    assert.ok(posts.every(post => post.csrf === server.csrf));
    assert.equal(ui.state.reconnecting, true);
  }
});

test('升级未重启服务也没有恢复版本时，不发送登录信息已更新的通知', async t => {
  const { ui, click, server, advance, messages, detail, banner } = await page(t, { channel: true });
  server.creatorPid = 21;
  await ui.open();
  await click('立即升级并重启');
  server.health = () => Response.json({ ready: true, releaseId: current.releaseId, pid: 21 });
  finish(detail, 'failed');
  await advance(3600);
  assert.match(banner.textContent, /升级未完成/);
  assert.deepEqual(messages, []);
});

test('未提供重启前进程编号时，连续检查发现进程变化也会通知其他页面', async t => {
  const { ui, click, detail, server, messages, advance } = await page(t, { channel: true });
  await ui.open();
  await click('立即升级并重启');
  server.health = () => Response.json({ ready: true, releaseId: current.releaseId, pid: 21 });
  await advance(1200);
  assert.deepEqual(messages, []);
  server.health = () => Response.json({ ready: true, releaseId: current.releaseId, pid: 22 });
  finish(detail, 'failed');
  await advance(1200);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'session-rotated');
  assert.equal(messages[0].restoredReleaseId, current.releaseId);
});

test('其他页面重新连接期间不能用旧的登录信息提交升级，连接后可以操作', async t => {
  const { ui, peer, click, dialog, button, server, jarvis, posts, reads } = await page(t, { channel: true });
  await ui.open();
  const pending = Promise.withResolvers();
  server.csrf = 'current-token';
  server.state = () => pending.promise;
  const event = { type: 'session-rotated', eventId: 'session-1', restoredReleaseId: current.releaseId, action: 'apply' };
  peer.onmessage({ data: event });
  assert.match(dialog().textContent, /正在重新连接/);
  assert.equal(button('立即升级并重启'), undefined);
  assert.deepEqual(posts, []);
  pending.resolve(Response.json({ csrf: server.csrf }));
  await settle();
  assert.equal(jarvis.state.csrf, server.csrf);
  assert.match(dialog().textContent, /升级未完成，服务已重新启动/);
  assert.equal(reads.filter(path => path === 'state').length, 2);
  await click('立即升级并重启');
  assert.equal(posts[0].csrf, server.csrf);
});

test('退回时页面错过重启阶段，等待中的首次 404 会开始检查旧版能否持续响应', async t => {
  for (const phase of ['queued', 'draining']) {
    const transaction = { id: 'tx1', action: 'rollback', mode: 'drain', phase,
      creatorPid: 20, fromReleaseId: current.releaseId, targetReleaseId: 'rel-1' };
    const { ui, server, reads, messages, advance, button, banner, dialog, navigation } =
      await page(t, { transaction, channel: true });
    await ui.open();
    assert.ok(button('取消退回'));
    server.read = () => new Response(null, { status: 404 });
    server.health = () => Response.json({ ready: true, pid: 21 });
    await advance(1200);
    assert.equal(reads.at(-1), 'self-update');
    assert.equal(ui.state.reconnecting, true);
    assert.equal(button('取消退回'), undefined);
    assert.equal(dialog().querySelector('[aria-current="step"]').textContent, '检查健康状态');
    assert.match(banner.textContent, /正在重启服务/);
    assert.doesNotMatch(dialog().textContent, /暂时无法读取升级信息|重新检查|已恢复响应/);
    await advance(15_600);
    assert.equal(ui.state.reconnecting, true);
    assert.deepEqual(messages, []);
    await advance(1200);
    assert.equal(ui.state.reconnecting, false);
    assert.equal(reads.filter(route => route === 'health').length, 14);
    assert.match(dialog().textContent, /先前版本已恢复响应/);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].toReleaseId, 'rel-1');
    assert.equal(messages[0].legacy, true);
    assert.deepEqual(navigation, []);
  }
});

test('等待升级时直接收到 404 不会把它当作退回旧版', async t => {
  const transaction = { id: 'tx1', action: 'apply', mode: 'drain', phase: 'draining' };
  const { ui, server, advance, reads, button, messages } = await page(t, { transaction, channel: true });
  await ui.open();
  server.read = () => new Response(null, { status: 404 });
  await advance(20_000);
  assert.equal(ui.state.reconnecting, false);
  assert.ok(button('重新检查'));
  assert.equal(reads.includes('health'), false);
  assert.deepEqual(messages, []);
});

test('登录信息更新前或更新中发出的聊天请求晚到，不会覆盖新登录信息', async t => {
  for (const origin of ['session-rotated', 'during-refresh', 'reconnect']) {
    const { w, jarvis, id, ui, peer, server, detail, advance, reads, click, posts } =
      await page(t, { chat: true, channel: true });
    const stale = Promise.withResolvers();
    const oldState = structuredClone(jarvis.state);
    oldState.instance.generation = 999;
    const event = { type: 'session-rotated', eventId: 'rotation-1', action: 'apply', restoredReleaseId: current.releaseId };
    if (origin === 'during-refresh') {
      const refresh = Promise.withResolvers();
      server.state = () => refresh.promise;
      peer.onmessage({ data: event });
      server.state = () => stale.promise;
      w.dispatchEvent(new w.Event('online'));
      assert.equal(reads.filter(route => route === 'state').length, 3);
      server.csrf = 'new-session';
      refresh.resolve(Response.json({ csrf: server.csrf }));
    } else {
      server.state = () => stale.promise;
      await advance(5000);
      assert.equal(reads.filter(route => route === 'state').length, 2);
      server.state = null;
      if (origin === 'reconnect') {
        await ui.open();
        await click('立即升级并重启');
        server.csrf = 'new-session';
        server.health = () => finish(detail, 'failed');
        await advance(1200);
        ui.close();
      } else {
        server.csrf = 'new-session';
        peer.onmessage({ data: event });
      }
    }
    await settle();
    assert.equal(jarvis.state.csrf, server.csrf);
    stale.resolve(Response.json(oldState));
    await settle();
    assert.equal(jarvis.state.csrf, server.csrf, origin);
    assert.equal(jarvis.state.instance.generation, 1, origin);
    server.chat = () => Response.json({ error: '请稍后重试。', code: 'SELF_UPDATE_VERIFYING' }, { status: 503 });
    id('input').value = '重新连接后发送';
    id('input').dispatchEvent(new w.Event('input', { bubbles: true }));
    id('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    assert.equal(posts.at(-1).route, 'chat');
    assert.equal(posts.at(-1).csrf, server.csrf, origin);
  }
});

test('恢复检查失败时显示具体步骤', async t => {
  const result = { id: 'recovery', action: 'recover', status: 'failed', failedPhase: 'recovering', needsRecovery: true };
  const { ui, dialog } = await page(t, { result });
  await ui.open();
  const text = dialog().querySelector('[role=status]').textContent;
  assert.match(text, /在「恢复检查」这一步出了问题/);
  assert.doesNotMatch(text, /没有记录具体在哪一步出错|recovering/);
});

test('只改分类或分组就会在离开时提示保存，改回初始值后不再阻止刷新', async t => {
  for (const [field, value] of [['ph-inline-status', 'idea'], ['ph-inline-group', ''],
    ['ph-cap-status', 'active'], ['ph-cap-group', '']]) {
    const { w, id, ui, click, detail, server, advance, navigation } = await page(t, { hub: 'p', settings: true });
    const inline = field.startsWith('ph-inline-');
    const toggle = () => id('ph-toggle-inline-capture').click();
    if (inline) toggle();
    else w.projectHubUI.openCapture();
    const initial = id(field).value;
    assert.equal(initial, field.endsWith('status') ? 'plan' : '近期计划');
    assert.equal(w.projectHubUI.isDirty(), false);
    const select = option => {
      id(field).value = option;
      id(field).dispatchEvent(new w.Event('change', { bubbles: true }));
    };
    select(value);
    assert.equal(w.projectHubUI.isDirty(), true, field);
    if (inline) toggle();
    assert.equal(w.projectHubUI.isDirty(), true);
    w.history.replaceState(null, '', '#settings');
    w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    assert.equal(w.location.hash, '#projects/p/p');
    id('ph-unsaved-stay').click();
    if (inline) toggle();
    assert.equal(id(field).value, value);
    select(initial);
    assert.equal(w.projectHubUI.isDirty(), false);
    server.health = () => finish(detail);
    await ui.open();
    await click('立即升级并重启');
    await advance(2400);
    assert.equal(navigation.length, 1, field);
  }
});

test('只改新建待办的下拉选项也会阻止倒计时结束后自动刷新', async t => {
  for (const [field, value] of [['ph-cap-group', ''], ['ph-cap-status', 'blocked']]) {
    const { w, id, ui, click, detail, server, advance, dialog, navigation, button } = await page(t, { hub: 'p' });
    server.health = () => finish(detail);
    await ui.open();
    await click('立即升级并重启');
    await advance(1200);
    assert.ok(button('立即刷新'));
    w.projectHubUI.openCapture();
    id(field).value = value;
    id(field).dispatchEvent(new w.Event('change', { bubbles: true }));
    await advance(2400);
    assert.deepEqual(navigation, []);
    assert.match(dialog().textContent, /保存完当前内容后点击刷新/);
    assert.equal(id(field).value, value);
  }
});

test('保存后沿用上次所选分组，重新打开不会误报草稿', async t => {
  const { w, id } = await page(t, { hub: 'p' });
  const toggle = () => id('ph-toggle-inline-capture').click();
  toggle();
  id('ph-inline-group').value = '';
  id('ph-inline-group').dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.equal(w.projectHubUI.isDirty(), true);
  id('ph-inline-title').value = '安排新任务';
  id('ph-inline-title').dispatchEvent(new w.Event('input', { bubbles: true }));
  id('ph-inline-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  assert.equal(w.projectHubUI.isDirty(), false);
  toggle();
  assert.equal(id('ph-inline-group').value, '');
  assert.equal(w.projectHubUI.isDirty(), false);
});
