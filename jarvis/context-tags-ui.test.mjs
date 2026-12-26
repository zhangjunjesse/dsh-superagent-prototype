import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { openMatterServers } from './projects-matters.test-helpers.mjs';
import { readContextTagsView } from './context-tags.mjs';

const root = new URL('./public/', import.meta.url);

async function until(check, label) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await delay(15);
  }
}

test('Context Tags UI: fixed-anchor toggle, # library, custom create/reload persistence, chat send, drawer XSS safety, keep toggle & 409 recovery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ct-ui-'));
  const requests = [];
  let rejectNextChat = false;

  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    requests.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '已按附带标签处理' } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const { app, origin, endpoint, request } = await openMatterServers(t, dir, upstream);
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint,
    model: 'ui-test-model',
    retries: '0',
  });

  const windows = [];
  async function openPage() {
    const html = readFileSync(new URL('index.html', root), 'utf8');
    const dom = new JSDOM(html, { url: origin, runScripts: 'dangerously', pretendToBeVisual: true });
    const w = dom.window;
    windows.push(w);
    const errors = [];
    w.addEventListener('error', event => errors.push(String(event.error || event.message)));
    w.fetch = (url, options = {}) => {
      if (rejectNextChat && String(url).endsWith('/api/chat') && options.method === 'POST') {
        rejectNextChat = false;
        return Promise.resolve(new Response(JSON.stringify({ error: '模拟提交校验失败' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return request(new URL(url, origin), options);
    };
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    for (const name of ['identity', 'layout', 'model-catalog', 'model-picker', 'capabilities', 'settings', 'context-tags', 'chat']) {
      const script = w.document.createElement('script');
      script.textContent = readFileSync(new URL(name + '.js', root), 'utf8');
      w.document.body.append(script);
    }
    const byId = id => w.document.getElementById(id);
    const getJarvis = () => w.eval('jarvis');
    await until(() => byId('tags-toggle-btn') && byId('thread').children.length > 0 && getJarvis()?.contextTags?.getSelectedIds, 'context tags mounted');
    // Wait until background /api/context-tags load finishes
    await until(() => !byId('context-tags-dock')?.textContent.includes('正在读取') && getJarvis().state?.csrf, 'initial sync check');
    return { w, d: w.document, byId, errors, getJarvis };
  }

  t.after(async () => {
    for (const w of windows) w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  let ui = await openPage();
  const toggleBtn = ui.byId('tags-toggle-btn');
  assert.ok(toggleBtn, 'toggle button mounted in composer footer');
  assert.equal(ui.byId('context-tags-dock').hidden, true, 'starts collapsed at rest');

  // Click toggle button to expand dock, click same button to collapse
  toggleBtn.click();
  await until(() => !ui.byId('context-tags-dock').hidden && ui.d.querySelectorAll('#context-tags-dock .ct-pill').length >= 2, 'dock expanded with default tags');
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
  toggleBtn.click();
  assert.equal(ui.byId('context-tags-dock').hidden, true, 'collapses on second click of same button');

  // Typing '#' triggers categorized Tag Library popover
  const inp = ui.byId('input');
  inp.value = '#';
  inp.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  await until(() => !ui.byId('context-tags-library').hidden, 'library popover opened via #');
  assert.equal(inp.value, '', '# trigger stripped cleanly');

  // Create custom category and custom XSS-probe tag inside modal
  ui.byId('ct-lib-new-cat-btn').click();
  await until(() => !ui.byId('context-tags-modal').hidden, 'category modal open');
  ui.byId('ct-m-cat-name').value = '汇报偏好';
  ui.byId('ct-m-cat-name').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('ct-m-save-cat').click();
  await until(() => ui.byId('ct-m-tag-name') && ui.byId('ct-m-tag-cat')?.selectedOptions[0]?.textContent === '汇报偏好', 'switched to tag form with new category preselected');

  const xssName = '先给结论 <img src=x onerror=alert(1)>';
  ui.byId('ct-m-tag-name').value = xssName;
  ui.byId('ct-m-tag-name').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('ct-m-tag-context').value = '第一句先给明确结论。';
  ui.byId('ct-m-tag-context').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('ct-m-save-tag').click();
  await until(() => ui.byId('context-tags-modal').hidden && ui.getJarvis().contextTags.getSelectedIds().length === 1, 'custom tag created, persisted, and auto-attached');

  // Close library -> verify footer pill reflects attached count, and attach second tag via dock
  ui.byId('ct-lib-close-btn').click();
  toggleBtn.click();
  await until(() => !ui.byId('context-tags-attached').hidden, 'attached strip visible when tagsOpen');
  const discussPill = [...ui.d.querySelectorAll('#context-tags-dock .ct-pill')].find(btn => btn.textContent.includes('仅与我讨论'));
  discussPill.click();
  assert.equal(ui.getJarvis().contextTags.getSelectedIds().length, 2);

  // Test 400 error rejection restores BOTH draft text and attached tags
  rejectNextChat = true;
  inp.value = '失败保留草稿与标签测试';
  inp.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => ui.byId('chat-feedback').textContent.includes('模拟提交校验失败'), '400 surfaced');
  assert.equal(inp.value, '失败保留草稿与标签测试');
  assert.equal(ui.getJarvis().contextTags.getSelectedIds().length, 2, 'attached tags restored on rejected send');

  // Real send clears attached tags by default and renders expandable bubble drawer with zero HTML injection
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => ui.byId('thread').textContent.includes('已按附带标签处理') && ui.byId('stop-generation').hidden, 'chat reply received');
  assert.equal(ui.getJarvis().contextTags.getSelectedIds().length, 0, 'tags cleared after successful send');
  assert.equal(ui.d.querySelectorAll('.ct-msg-chip').length, 2);
  assert.equal(ui.d.querySelectorAll('#thread img').length, 0, 'tag names escaped safely as textContent');

  // Expand sent context drawer inside user bubble
  const msgToggle = ui.d.querySelector('.ct-msg-toggle');
  const msgDrawer = ui.d.querySelector('.ct-msg-drawer');
  assert.equal(msgDrawer.hidden, true);
  msgToggle.click();
  assert.equal(msgDrawer.hidden, false);
  assert.match(msgDrawer.textContent, /第一句先给明确结论/);

  // Test '保持标签' keeps tags after send
  const createdPill = [...ui.d.querySelectorAll('#context-tags-dock .ct-pill')].find(btn => btn.textContent.includes('先给结论'));
  createdPill.click();
  ui.byId('ct-toggle-keep-btn').click();
  inp.value = '下一句继续保持标签';
  inp.dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => requests.length === 2 && ui.byId('stop-generation').hidden, 'second message complete');
  assert.equal(ui.getJarvis().contextTags.getSelectedIds().length, 1, 'kept tag stayed attached when 保持标签 is on');

  // Test CAS 409 conflict recovery inside modal when revision changed concurrently
  const serverCatalog = await (await request(origin + '/api/context-tags')).json();
  await request(origin + '/api/context-tags', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': ui.getJarvis().state.csrf },
    body: JSON.stringify({
      revision: serverCatalog.revision,
      categories: serverCatalog.categories.map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) })),
      tags: serverCatalog.tags.map(({ id, categoryId, name, contextText, pinned }) => ({ id, categoryId, name, contextText, pinned })),
      orgNotes: serverCatalog.orgNotes,
    }),
  });
  ui.byId('ct-dock-create-btn').click();
  await until(() => !ui.byId('context-tags-modal').hidden, 'modal opened with stale revision');
  ui.byId('ct-m-tag-name').value = '并发新标签';
  ui.byId('ct-m-tag-name').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('ct-m-tag-context').value = '正文保留等待刷新重试';
  ui.byId('ct-m-tag-context').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('ct-m-save-tag').click();
  await until(() => ui.d.querySelector('.ct-modal-error')?.textContent.includes('重新加载'), '409 CAS error banner shown');
  assert.equal(ui.byId('ct-m-tag-name').value, '并发新标签', '409 keeps typed draft intact');
  ui.d.querySelector('.ct-modal-error button').click();
  await until(() => !ui.d.querySelector('.ct-modal-error'), 'reloaded latest revision');
  ui.byId('ct-m-save-tag').click();
  await until(() => ui.byId('context-tags-modal').hidden, 'retry save succeeded after reload');

  assert.deepEqual(ui.errors, []);

  // Reopen fresh window -> verify SQLite persistence of custom category, custom tag, and turn context tags
  ui.w.close();
  ui = await openPage();
  assert.ok(ui.d.querySelectorAll('.ct-msg-chip').length >= 3, 'message context chips persist across page reload');
  ui.byId('tags-toggle-btn').click();
  await until(() => ui.d.querySelectorAll('#context-tags-dock .ct-pill').length >= 4, 'custom persisted tags loaded on fresh page');
  assert.ok(ui.d.body.textContent.includes('并发新标签'));
  assert.deepEqual(ui.errors, []);
});

test('Context Tags UI hardening: pre-load guard, 409 Escape/fail/delete/remote-adopt, keyboard card Edit, and RSI retry coexistence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ct-ui-hard-'));
  let failNextUpstream = false;
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {}
    if (failNextUpstream) {
      failNextUpstream = false;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream fail' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '回复完成' } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const { app, origin, endpoint, request } = await openMatterServers(t, dir, upstream);
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint,
    model: 'ui-hard-model',
    retries: '0',
  });

  const windows = [];
  t.after(async () => {
    for (const w of windows) w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Pre-load / failed load guard never sends PUT with revision: 0 + empty arrays
  let tagsGate = Promise.withResolvers();
  let failTagsGet = false;
  let putCalls = 0;
  let chatCalls = 0;

  function mountDom({ waitTags = true, interceptTags = false, failNextChat = false } = {}) {
    const html = readFileSync(new URL('index.html', root), 'utf8');
    const dom = new JSDOM(html, { url: origin, runScripts: 'dangerously', pretendToBeVisual: true });
    const w = dom.window;
    windows.push(w);
    const errors = [];
    w.addEventListener('error', event => errors.push(String(event.error || event.message)));
    w.fetch = async (url, options = {}) => {
      const target = String(url);
      if (target.endsWith('/api/context-tags') && (!options.method || options.method === 'GET')) {
        if (interceptTags) {
          await tagsGate.promise;
          if (failTagsGet) return new Response(JSON.stringify({ error: '目录读取故障' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
        }
      }
      if (target.endsWith('/api/context-tags') && options.method === 'PUT') putCalls++;
      if (target.endsWith('/api/chat') && options.method === 'POST') {
        chatCalls++;
        if (failNextChat) {
          failNextChat = false;
          return new Response(JSON.stringify({ error: '模型通道暂时故障' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return request(new URL(target, origin), options);
    };
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    for (const name of ['identity', 'layout', 'model-catalog', 'model-picker', 'capabilities', 'settings', 'context-tags', 'chat']) {
      const script = w.document.createElement('script');
      script.textContent = readFileSync(new URL(name + '.js', root), 'utf8');
      w.document.body.append(script);
    }
    const byId = id => w.document.getElementById(id);
    const getJarvis = () => w.eval('jarvis');
    return { w, d: w.document, byId, errors, getJarvis, ready: async () => {
      await until(() => byId('tags-toggle-btn') && byId('thread').children.length > 0 && getJarvis()?.state?.csrf, 'mounted');
      if (waitTags) await until(() => !byId('context-tags-dock')?.textContent.includes('正在读取'), 'tags synced');
    } };
  }

  const preload = mountDom({ waitTags: false, interceptTags: true });
  await preload.ready();
  preload.byId('tags-toggle-btn').click();
  preload.byId('ct-dock-create-btn').click();
  await until(() => !preload.byId('context-tags-modal').hidden && preload.byId('ct-m-save-tag'), 'modal open pre-load');
  assert.equal(preload.byId('ct-m-save-tag').disabled, true, 'save disabled before catalog loads');
  preload.byId('ct-m-save-tag').click();
  assert.equal(putCalls, 0, 'pre-load cannot emit PUT with revision 0');
  tagsGate.resolve();
  await until(() => !preload.byId('ct-m-save-tag').disabled, 'save enables after load completes');
  assert.equal(putCalls, 0);
  preload.byId('ct-modal-cancel').click();
  preload.w.close();

  // 2. CAS 409 recovery: failed reload keeps error banner, Escape blocked while reloading, remote update & delete handled safely
  tagsGate = Promise.withResolvers();
  tagsGate.resolve();
  const page = mountDom({ waitTags: true });
  await page.ready();
  page.byId('tags-toggle-btn').click();
  await until(() => page.d.querySelectorAll('#context-tags-dock .ct-pill').length >= 2, 'pills rendered');

  // Create a custom tag to test concurrent edit + concurrent delete
  page.byId('ct-dock-create-btn').click();
  page.byId('ct-m-tag-name').value = '初始待改标签';
  page.byId('ct-m-tag-name').dispatchEvent(new page.w.Event('input', { bubbles: true }));
  page.byId('ct-m-tag-context').value = '本地旧正文';
  page.byId('ct-m-tag-context').dispatchEvent(new page.w.Event('input', { bubbles: true }));
  page.byId('ct-m-save-tag').click();
  await until(() => page.byId('context-tags-modal').hidden, 'custom tag saved');
  const createdId = page.getJarvis().contextTags.getSelectedIds()[0];
  assert.ok(createdId);

  // Test keyboard Enter on "编辑" button inside library card opens edit modal instead of toggling card selection
  page.byId('ct-open-library-btn').click();
  await until(() => !page.byId('context-tags-library').hidden, 'library open');
  const editButtons = [...page.d.querySelectorAll('#ct-lib-tags .ct-lib-edit')];
  const targetEditBtn = editButtons[editButtons.length - 1];
  targetEditBtn.focus();
  targetEditBtn.dispatchEvent(new page.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal(page.getJarvis().contextTags.getSelectedIds().includes(createdId), true, 'Enter on nested 编辑 button must not toggle selection');
  targetEditBtn.click();
  await until(() => !page.byId('context-tags-modal').hidden && page.byId('ct-m-tag-name').value === '初始待改标签', 'edit modal open');

  // Concurrent edit on server -> hit 409
  const curCat = await (await request(origin + '/api/context-tags')).json();
  await request(origin + '/api/context-tags', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': page.getJarvis().state.csrf },
    body: JSON.stringify({
      revision: curCat.revision,
      categories: curCat.categories.filter(c => !c.system).map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) })),
      tags: curCat.tags.map(t => t.id === createdId
        ? { id: t.id, categoryId: t.categoryId, name: '初始待改标签', contextText: '另一窗口新保存正文', pinned: t.pinned }
        : { id: t.id, categoryId: t.categoryId, name: t.name, contextText: t.contextText, pinned: t.pinned }),
      orgNotes: curCat.orgNotes,
    }),
  });
  page.byId('ct-m-tag-context').value = '本窗口未存草稿';
  page.byId('ct-m-tag-context').dispatchEvent(new page.w.Event('input', { bubbles: true }));
  page.byId('ct-m-save-tag').click();
  await until(() => page.d.querySelector('.ct-modal-error button'), '409 shown on concurrent edit');

  // Force GET failure + pause gate while reloading -> Escape must NOT close modal, failed reload keeps error banner
  failTagsGet = true;
  tagsGate = Promise.withResolvers();
  const realFetch = page.w.fetch;
  page.w.fetch = async (url, options = {}) => {
    if (String(url).endsWith('/api/context-tags') && (!options.method || options.method === 'GET')) {
      await tagsGate.promise;
      if (failTagsGet) return new Response(JSON.stringify({ error: '网络超时故障' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, options);
  };
  page.d.querySelector('.ct-modal-error button').click();
  page.d.dispatchEvent(new page.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(page.byId('context-tags-modal').hidden, false, 'Escape cannot close modal while reloading');
  tagsGate.resolve();
  await until(() => page.d.querySelector('.ct-modal-error')?.textContent.includes('网络超时故障') && !page.d.querySelector('.ct-modal-error button').disabled, 'failed reload kept error banner');

  // Retry reload cleanly -> remote diff notice + "采用最新内容" appears
  failTagsGet = false;
  page.d.querySelector('.ct-modal-error button').click();
  await until(() => page.byId('ct-m-adopt-remote'), 'remote update diff banner shown');
  assert.equal(page.byId('ct-m-tag-context').value, '本窗口未存草稿', 'local draft still preserved until adopted');
  page.byId('ct-m-adopt-remote').click();
  assert.equal(page.byId('ct-m-tag-context').value, '另一窗口新保存正文');
  assert.equal(page.byId('ct-m-adopt-remote'), null);

  // Concurrent delete on server -> hit 409 -> reload shows deleted notice safely without crashing
  const curCat2 = await (await request(origin + '/api/context-tags')).json();
  await request(origin + '/api/context-tags', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': page.getJarvis().state.csrf },
    body: JSON.stringify({
      revision: curCat2.revision,
      categories: curCat2.categories.filter(c => !c.system).map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) })),
      tags: curCat2.tags.filter(t => t.id !== createdId).map(({ id, categoryId, name, contextText, pinned }) => ({ id, categoryId, name, contextText, pinned })),
      orgNotes: curCat2.orgNotes,
    }),
  });
  page.byId('ct-m-save-tag').click();
  await until(() => page.d.querySelector('.ct-modal-error button'), '409 shown before delete notice');
  page.d.querySelector('.ct-modal-error button').click();
  await until(() => page.d.querySelector('.ct-modal-error')?.textContent.includes('已在其他窗口被删除'), 'deleted-tag recovery notice shown');
  page.byId('ct-modal-cancel').click();
  assert.deepEqual(page.errors, []);

  // 3. Composer tags must NOT block retrying an already-failed untagged RSI research turn, and tagged RSI shows accurate error
  failNextUpstream = true;
  const page2 = mountDom({ waitTags: true });
  await page2.ready();
  const obsHex = 'a'.repeat(64);
  const rsiText = `[RSI-RESEARCH/${obsHex}]\n只读调研授权`;
  page2.byId('input').value = rsiText;
  page2.byId('input').dispatchEvent(new page2.w.Event('input', { bubbles: true }));
  page2.byId('composer').dispatchEvent(new page2.w.Event('submit', { bubbles: true, cancelable: true }));
  const findRetryBtn = () => [...page2.d.querySelectorAll('button')].find(b => b.textContent === '重新生成' || b.textContent === '重试发送');
  await until(() => findRetryBtn(), 'failed untagged RSI turn renders retry button');

  // Attach an unrelated context tag in composer while clicking Retry on the untagged RSI turn
  page2.byId('tags-toggle-btn').click();
  await until(() => page2.d.querySelector('#context-tags-dock .ct-pill'), 'dock pill available');
  page2.d.querySelector('#context-tags-dock .ct-pill').click();
  const beforeChats = chatCalls;
  findRetryBtn().click();
  await until(() => chatCalls > beforeChats && page2.byId('stop-generation').hidden, 'retry on prior untagged RSI turn succeeded despite composer tag');

  // Now trying to send a NEW RSI research message while composer tag is selected shows context-tag-specific error
  page2.byId('input').value = rsiText;
  page2.byId('input').dispatchEvent(new page2.w.Event('input', { bubbles: true }));
  const beforeBlocked = chatCalls;
  page2.byId('composer').dispatchEvent(new page2.w.Event('submit', { bubbles: true, cancelable: true }));
  assert.match(page2.byId('chat-feedback').textContent, /不能附带上下文标签/);
  assert.equal(chatCalls, beforeBlocked);
  assert.deepEqual(page2.errors, []);
});

async function openCatalogPage(t, { categories, tags, orgNotes = {}, directory }) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ct-catalog-'));
  const upstream = createServer();
  const { app, origin, request } = await openMatterServers(t, dir, upstream);
  const dom = new JSDOM(readFileSync(new URL('index.html', root), 'utf8'), {
    url: origin, runScripts: 'dangerously', pretendToBeVisual: true,
  });
  const w = dom.window, d = w.document;
  const byId = id => d.getElementById(id);
  const errors = [], puts = [];
  w.addEventListener('error', event => errors.push(String(event.error || event.message)));
  t.after(async () => {
    w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });

  const url = origin + '/api/context-tags';
  const readCatalog = async () => (await request(url)).json();
  const { csrf } = await (await request(origin + '/api/state')).json();
  async function writeCatalog(changes) {
    const { revision, value } = app.store.setting('context-tags');
    const response = await request(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': csrf },
      body: JSON.stringify({ revision, ...value, ...changes }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  await writeCatalog({ categories, tags, orgNotes });
  w.fetch = async (path, options = {}) => {
    if (path === '/api/context-tags' && options.method === 'PUT') puts.push(JSON.parse(options.body));
    const response = await request(new URL(path, origin), options);
    // The standalone server has no department directory. Use the same view builder as the runtime.
    if (directory && path === '/api/context-tags' && response.ok) {
      await response.json();
      return Response.json(await readContextTagsView(app.store, { readOrganizationDirectory: async () => directory }));
    }
    return response;
  };
  for (const name of ['ui', 'context-tags']) {
    const style = d.createElement('style');
    style.textContent = readFileSync(new URL(name + '.css', root), 'utf8');
    d.head.append(style);
  }
  for (const name of ['identity', 'layout', 'context-tags']) {
    const script = d.createElement('script');
    script.textContent = readFileSync(new URL(name + '.js', root), 'utf8');
    d.body.append(script);
  }
  await until(() => byId('tags-toggle-btn'), 'context tags mounted');
  const api = w.eval('jarvis.contextTags');
  assert.ok((await api.refresh()).ok);
  byId('tags-toggle-btn').click();
  byId('ct-open-library-btn').click();
  const selected = () => Array.from(api.getSelectedIds());
  const input = (id, value) => {
    byId(id).value = value;
    byId(id).dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  const openCategory = id => d.querySelector(`[data-ct-cat-row="${id}"] .ct-lib-cat`).click();
  const key = (target, key, options) => target.dispatchEvent(new w.KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true, ...options,
  }));
  return { w, d, byId, api, selected, puts, readCatalog, writeCatalog, input, openCategory, key };
}

const sourceCategory = { id: 'cat-a', name: '分类甲', color: 'blue', desc: '原说明' };
const spareCategory = { id: 'cat-b', name: '分类乙', color: 'cyan' };
const targetCategory = { id: 'cat-c', name: '分类丙', color: 'emerald' };
const sourceTags = [
  { id: 'tag-a', categoryId: 'cat-a', name: '标签甲', contextText: '内容甲', pinned: true },
  { id: 'tag-b', categoryId: 'cat-a', name: '标签乙', contextText: '内容乙', pinned: false },
];
const spareTag = { id: 'tag-c', categoryId: 'cat-b', name: '标签丙', contextText: '内容丙', pinned: true };

test('Context Tags UI: edit category name, color and description from the pencil and the category bar', async t => {
  const { d, byId, puts, readCatalog, input, openCategory } = await openCatalogPage(t, {
    categories: [sourceCategory, spareCategory], tags: sourceTags,
  });
  let expected = sourceCategory;
  for (const [selector, name, color, desc] of [
    ['.ct-lib-cat-row .ct-lib-cat-edit[data-edit-cat="cat-a"]', '分类甲一', 'violet', '第一条说明'],
    ['#ct-lib-edit-cat-btn', '分类甲二', 'rose', '第二条说明'],
  ]) {
    const { revision } = await readCatalog();
    d.querySelector(selector).click();
    assert.equal(byId('ct-m-cat-name').value, expected.name);
    assert.equal(byId('ct-m-cat-desc').value, expected.desc);
    assert.equal(d.querySelector('.ct-swatch.selected').dataset.ctSwatch, expected.color);
    input('ct-m-cat-name', name);
    input('ct-m-cat-desc', desc);
    d.querySelector(`[data-ct-swatch="${color}"]`).click();
    byId('ct-m-save-cat').click();
    await until(() => byId('context-tags-modal').hidden, 'category edit saved');
    expected = { id: 'cat-a', name, color, desc };
    assert.equal(puts.at(-1).revision, revision);
    assert.deepEqual(puts.at(-1).categories, [expected, spareCategory]);
    assert.deepEqual(puts.at(-1).tags, sourceTags);
    const saved = await readCatalog();
    assert.equal(saved.revision, revision + 1);
    assert.deepEqual(saved.categories[0], { ...expected, system: false });
    openCategory('cat-a');
    const bar = byId('ct-lib-cat-bar');
    assert.equal(bar.dataset.ctColor, color);
    assert.equal(bar.querySelector('strong').textContent, name);
    assert.equal(bar.querySelector('.ct-lib-cat-bar-desc').textContent, desc);
  }
  assert.equal(puts.length, 2);
});

for (const mode of ['empty', 'move', 'drop', 'last']) {
  test(`Context Tags UI: delete active custom category (${mode}) and reconcile selections and tabs`, async t => {
    const others = mode === 'last' ? [] : mode === 'move' ? [spareCategory, targetCategory] : [spareCategory];
    const unrelated = mode === 'last' ? [] : [spareTag];
    const tags = mode === 'empty' ? unrelated : [...sourceTags, ...unrelated];
    const { w, d, byId, selected, puts, readCatalog, openCategory } = await openCatalogPage(t, {
      categories: [sourceCategory, ...others], tags,
    });
    const { revision } = await readCatalog();
    for (const tag of tags) d.querySelector(`[data-ct-card-id="${tag.id}"]`).click();
    const selectedBefore = tags.map(tag => tag.id);
    assert.deepEqual(selected(), selectedBefore);
    byId('ct-lib-close-btn').click();
    const activeDock = () => d.querySelector('.ct-dock-tab[aria-selected="true"]').textContent;
    Array.from(d.querySelectorAll('.ct-dock-tab')).find(tab => tab.textContent === sourceCategory.name).click();
    assert.equal(activeDock(), sourceCategory.name);
    byId('ct-open-library-btn').click();
    openCategory('cat-a');
    if (mode === 'empty') {
      byId('ct-lib-edit-cat-btn').click();
      byId('ct-m-delete-cat').click();
    } else {
      byId('ct-lib-del-cat-btn').click();
    }
    const box = byId('ct-cat-delete-box');
    assert.ok(box);
    if (mode === 'move') {
      assert.ok(byId('ct-m-del-cat-move').checked);
      const target = byId('ct-m-delete-cat-target');
      assert.deepEqual(Array.from(target.options, opt => opt.value), ['cat-b', 'cat-c']);
      target.value = 'cat-c';
      target.dispatchEvent(new w.Event('change', { bubbles: true }));
    } else if (mode === 'drop') {
      byId('ct-m-del-cat-drop').click();
      assert.ok(byId('ct-m-del-cat-drop').checked);
      assert.equal(byId('ct-m-delete-cat-target'), null);
    } else {
      assert.equal(box.querySelector('select, input[type="radio"]'), null);
      assert.match(box.textContent, mode === 'empty' ? /没有标签/ : /2 个标签.*一并删除/);
    }
    assert.equal(puts.length, 0);
    byId('ct-m-confirm-delete-cat').click();
    await until(() => byId('context-tags-modal').hidden, 'category deletion saved');
    const remaining = mode === 'move'
      ? [...sourceTags.map(tag => ({ ...tag, categoryId: 'cat-c' })), spareTag]
      : unrelated;
    assert.equal(puts.length, 1);
    assert.equal(puts[0].revision, revision);
    assert.deepEqual(puts[0].categories, others);
    assert.deepEqual(puts[0].tags, remaining);
    const saved = await readCatalog();
    assert.equal(saved.revision, revision + 1);
    assert.deepEqual(saved.categories.map(c => c.id), others.map(c => c.id));
    assert.deepEqual(saved.tags, remaining.map(tag => ({ ...tag, kind: 'custom' })));
    assert.deepEqual(selected(), remaining.map(tag => tag.id));
    assert.equal(activeDock(), '常用');
    assert.equal(d.querySelector('[data-ct-cat-row="cat-a"]'), null);
    const activeLibrary = d.querySelector('.ct-lib-cat[aria-selected="true"] .ct-lib-cat-left');
    assert.equal(activeLibrary.textContent, mode === 'move' ? targetCategory.name : '全部标签');
    if (mode === 'move') {
      assert.deepEqual(Array.from(d.querySelectorAll('.ct-lib-card.selected'), card => card.dataset.ctCardId), ['tag-a', 'tag-b']);
    } else if (mode === 'last') {
      assert.equal(byId('context-tags-attached').hidden, true);
      assert.equal(d.querySelector('.ct-lib-card'), null);
      byId('ct-lib-new-cat-btn').click();
      assert.equal(byId('ct-m-cat-name').value, '');
    }
  });
}

const twoCategories = { categories: [sourceCategory, spareCategory], tags: [...sourceTags, spareTag] };
const modalReload = d => d.querySelector('#context-tags-modal [role="alert"] button');
const inlineAlert = d => d.querySelector('#ct-lib-tags [role="alert"]');

function holdResponse(w, method) {
  const fetch = w.fetch;
  const received = Promise.withResolvers(), release = Promise.withResolvers();
  const timer = setTimeout(() => received.reject(new Error('Timed out waiting for ' + method)), 5000);
  w.fetch = async (path, options) => {
    const result = fetch(path, options);
    if (path === '/api/context-tags' && options.method === method) {
      w.fetch = fetch;
      received.resolve(await result);
      clearTimeout(timer);
      await release.promise;
    }
    return result;
  };
  return { received: received.promise, release: release.resolve };
}

test('Context Tags UI: repeated edit conflicts preserve the draft and unadopted category until adoption', async t => {
  const { d, byId, input, puts, writeCatalog, readCatalog, openCategory } = await openCatalogPage(t, twoCategories);
  openCategory('cat-a');
  byId('ct-lib-edit-cat-btn').click();
  input('ct-m-cat-name', '本地分类');
  input('ct-m-cat-desc', '本地说明');
  d.querySelector('[data-ct-swatch="amber"]').click();
  const remote = { ...sourceCategory, name: '更新后的分类', color: 'rose', desc: '更新后的说明' };
  for (const changes of [{ categories: [remote, spareCategory] }, { tags: sourceTags }]) {
    await writeCatalog(changes);
    byId('ct-m-save-cat').click();
    await until(() => modalReload(d), 'edit conflict');
    assert.equal(byId('ct-m-adopt-remote-cat'), null, 'do not offer a stale version during a new conflict');
    modalReload(d).click();
    await until(() => !modalReload(d), 'category reloaded');
    assert.match(byId('context-tags-modal').textContent, /分类已在其他窗口更新/);
    assert.match(d.querySelector('.ct-readonly-box').textContent, /更新后的说明/);
    assert.equal(byId('ct-m-cat-name').value, '本地分类');
    assert.equal(byId('ct-m-cat-desc').value, '本地说明');
    assert.equal(d.querySelector('.ct-swatch.selected').dataset.ctSwatch, 'amber');
  }
  byId('ct-m-adopt-remote-cat').click();
  assert.equal(byId('ct-m-adopt-remote-cat'), null);
  assert.equal(byId('ct-m-cat-name').value, remote.name);
  assert.equal(byId('ct-m-cat-desc').value, remote.desc);
  assert.equal(d.querySelector('.ct-swatch.selected').dataset.ctSwatch, remote.color);
  input('ct-m-cat-desc', '');
  byId('ct-m-save-cat').click();
  await until(() => byId('context-tags-modal').hidden, 'adopted version saved');
  assert.deepEqual(puts.map(p => p.revision), [1, 2, 3]);
  assert.deepEqual(puts[2].tags, sourceTags);
  assert.deepEqual((await readCatalog()).categories[0], { id: remote.id, name: remote.name, color: remote.color, system: false });
});

test('Context Tags UI: a deleted category becomes a draft with a fresh id after a 409', async t => {
  const { d, byId, input, selected, puts, writeCatalog, openCategory } = await openCatalogPage(t, twoCategories);
  openCategory('cat-a');
  d.querySelector('.ct-lib-card').click();
  byId('ct-lib-edit-cat-btn').click();
  input('ct-m-cat-name', '保留的草稿');
  input('ct-m-cat-desc', '保留的说明');
  byId('ct-m-delete-cat').click();
  await writeCatalog({ categories: [spareCategory], tags: [spareTag] });
  byId('ct-m-confirm-delete-cat').click();
  await until(() => modalReload(d), 'remote deletion conflict');
  modalReload(d).click();
  await until(() => !modalReload(d), 'remote deletion reloaded');
  assert.match(byId('context-tags-modal').textContent, /已在其他窗口被删除/);
  assert.equal(byId('ct-m-cat-name').value, '保留的草稿');
  assert.equal(byId('ct-m-cat-desc').value, '保留的说明');
  assert.equal(byId('ct-m-delete-cat'), null);
  assert.equal(byId('ct-cat-delete-box'), null);
  assert.equal(byId('ct-lib-cat-bar'), null);
  assert.deepEqual(selected(), []);
  byId('ct-m-save-cat').click();
  await until(() => byId('ct-m-tag-cat'), 'new category created');
  const created = puts[1].categories[1];
  assert.notEqual(created.id, 'cat-a');
  assert.equal(created.name, '保留的草稿');
  assert.equal(byId('ct-m-tag-cat').value, created.id);
  assert.deepEqual(puts[1].tags, [spareTag]);
});

test('Context Tags UI: delete conflict requires a new decision when the move target disappears', async t => {
  const { w, d, byId, key, puts, writeCatalog, openCategory } = await openCatalogPage(t, twoCategories);
  openCategory('cat-a');
  byId('ct-lib-del-cat-btn').click();
  assert.equal(byId('ct-m-delete-cat-target').value, 'cat-b');
  await writeCatalog({ categories: [{ ...sourceCategory, name: '更新分类' }], tags: sourceTags });
  byId('ct-m-confirm-delete-cat').click();
  await until(() => modalReload(d), 'delete conflict');
  const pending = holdResponse(w, 'GET');
  modalReload(d).click();
  await pending.received;
  key(d, 'Escape');
  assert.equal(byId('context-tags-modal').hidden, false);
  assert.ok(byId('ct-m-save-cat').disabled);
  pending.release();
  await until(() => byId('ct-m-adopt-remote-cat'), 'remote changes shown');
  assert.equal(byId('ct-m-confirm-delete-cat'), null);
  byId('ct-m-adopt-remote-cat').click();
  assert.equal(byId('ct-m-cat-name').value, '更新分类');
  byId('ct-m-delete-cat').click();
  assert.match(byId('ct-cat-delete-box').textContent, /2 个标签.*一并删除/);
  assert.equal(byId('ct-m-delete-cat-target'), null);
  assert.equal(puts.length, 1);
  byId('ct-m-confirm-delete-cat').click();
  await until(() => byId('context-tags-modal').hidden, 'fresh confirmation saved');
  assert.deepEqual(puts[1], { revision: 2, categories: [], tags: [], orgNotes: {} });
});

test('Context Tags UI: a background refresh cannot authorize an old empty-category deletion or overwrite a remote edit', async t => {
  const { d, byId, api, input, puts, writeCatalog, readCatalog, openCategory } = await openCatalogPage(t, {
    categories: twoCategories.categories, tags: [spareTag],
  });
  openCategory('cat-a');
  byId('ct-lib-del-cat-btn').click();
  assert.match(byId('ct-cat-delete-box').textContent, /没有标签/);
  const staleConfirmation = byId('ct-m-confirm-delete-cat');
  byId('ct-m-cat-name').focus();
  input('ct-m-cat-name', '本地名称');
  await writeCatalog({ categories: [{ ...sourceCategory, desc: '远程说明' }, spareCategory], tags: twoCategories.tags });
  await api.refresh();
  byId('ct-m-confirm-delete-cat')?.click();
  byId('ct-m-save-cat').click();
  assert.equal(puts.length, 0);
  assert.equal((await readCatalog()).tags.length, 3);
  modalReload(d).click();
  await until(() => byId('ct-m-adopt-remote-cat'), 'remote category diff');
  assert.equal(byId('ct-m-cat-name').value, '本地名称');
  assert.equal(byId('ct-cat-delete-box'), null);
  staleConfirmation.click();
  assert.equal(puts.length, 0);
  byId('ct-m-delete-cat').click();
  assert.ok(byId('ct-m-del-cat-move').checked);
  assert.match(byId('ct-cat-delete-box').textContent, /2 个标签/);
  const cancelled = byId('ct-m-confirm-delete-cat');
  byId('ct-m-cancel-delete-cat').click();
  cancelled.click();
  assert.equal(puts.length, 0);
});

test('Context Tags UI: keyboard pencil, modal focus, Escape and inline cancellation never activate the card or submit chat', async t => {
  const { d, w, byId, key, selected, puts, api, openCategory } = await openCatalogPage(t, twoCategories);
  assert.equal(key(byId('ct-lib-search'), 'Enter'), false);
  const pencil = d.querySelector('[data-edit-cat="cat-a"]');
  assert.equal(pencil.tabIndex, 0);
  pencil.focus();
  assert.equal(w.getComputedStyle(pencil).opacity, '1');
  assert.equal(w.getComputedStyle(pencil).pointerEvents, 'auto');
  pencil.click();
  assert.equal(d.activeElement, byId('ct-m-cat-name'));
  key(d.activeElement, 'Escape', { isComposing: true });
  assert.equal(byId('context-tags-modal').hidden, false);
  byId('ct-m-save-cat').focus();
  key(d.activeElement, 'Tab');
  assert.equal(d.activeElement, d.querySelector('#context-tags-modal button'));
  key(d.activeElement, 'Tab', { shiftKey: true });
  assert.equal(d.activeElement, byId('ct-m-save-cat'));
  key(d.activeElement, 'Escape');
  assert.equal(d.activeElement, pencil);
  assert.equal(byId('context-tags-library').hidden, false);

  const start = () => d.querySelector('[data-delete-tag="tag-a"]');
  const confirm = () => d.querySelector('[data-confirm-delete-tag="tag-a"]');
  start().focus();
  key(start(), 'Enter');
  start().click();
  assert.equal(d.activeElement, confirm());
  assert.equal(key(confirm(), 'Enter', { repeat: true }), false);
  key(confirm(), ' ');
  key(confirm(), 'Escape');
  assert.equal(d.activeElement, start());
  assert.equal(confirm(), null);
  assert.equal(byId('context-tags-library').hidden, false);
  start().click();
  const detachedConfirm = confirm();
  d.querySelector('[data-edit-cat="cat-a"]').click();
  byId('ct-modal-cancel').click();
  assert.equal(confirm(), null);
  start().click();
  detachedConfirm.click();
  assert.equal(puts.length, 0);
  await api.refresh();
  assert.equal(confirm(), null);
  start().click();
  d.querySelector('[data-ct-card-id="tag-c"]').click();
  assert.equal(confirm(), null);
  d.querySelector('[data-ct-card-id="tag-c"]').click();
  start().click();
  openCategory('cat-b');
  openCategory('cat-a');
  assert.equal(d.activeElement, d.querySelector('[data-ct-cat-row="cat-a"] .ct-lib-cat'));
  assert.equal(confirm(), null);
  start().click();
  byId('ct-open-library-btn').click();
  byId('ct-open-library-btn').click();
  assert.equal(confirm(), null);
  key(d, 'Escape');
  assert.equal(byId('context-tags-library').hidden, true);
  assert.deepEqual(selected(), []);
  assert.equal(puts.length, 0);
});

test('Context Tags UI: quick delete cancel, confirm, selection and CAS survive a late GET', async t => {
  const { w, d, api, byId, key, selected, puts, readCatalog } = await openCatalogPage(t, twoCategories);
  const start = () => d.querySelector('[data-delete-tag="tag-a"]');
  const confirm = () => d.querySelector('[data-confirm-delete-tag="tag-a"]');
  start().click();
  const cancel = confirm().nextElementSibling;
  assert.equal(cancel.textContent, '取消');
  key(cancel, 'Enter');
  cancel.click();
  assert.deepEqual(selected(), []);
  assert.equal(puts.length, 0);
  assert.equal((await readCatalog()).tags.length, 3);
  for (const id of ['tag-a', 'tag-c']) d.querySelector(`[data-ct-card-id="${id}"]`).click();
  const stale = holdResponse(w, 'GET');
  const refreshing = api.refresh();
  await stale.received;
  start().click();
  assert.deepEqual(selected(), ['tag-a', 'tag-c']);
  const pending = holdResponse(w, 'PUT');
  confirm().click();
  await pending.received;
  confirm()?.click();
  d.querySelector('[data-edit-cat="cat-a"]').click();
  assert.equal(byId('context-tags-modal').hidden, true);
  assert.deepEqual(selected(), ['tag-a', 'tag-c']);
  assert.equal(puts.length, 1);
  pending.release();
  await until(() => !start() && !confirm(), 'quick delete committed');
  assert.equal(d.activeElement, byId('ct-lib-search'));
  stale.release();
  await refreshing;
  assert.equal(start(), null);
  assert.equal(confirm(), null);
  assert.equal(puts[0].revision, 1);
  assert.deepEqual(puts[0].tags, [sourceTags[1], spareTag]);
  assert.deepEqual(selected(), ['tag-c']);
  assert.equal((await readCatalog()).revision, 2);
});

test('Context Tags UI: quick delete 409 survives a rerender and failed refresh, then requires fresh confirmation', async t => {
  const { w, d, puts, selected, writeCatalog } = await openCatalogPage(t, twoCategories);
  const remote = { ...sourceTags[0], name: '更新后的标签' };
  await writeCatalog({ tags: [remote, spareTag] });
  d.querySelector('[data-delete-tag="tag-a"]').click();
  const pending = holdResponse(w, 'PUT');
  d.querySelector('[data-confirm-delete-tag="tag-a"]').click();
  assert.equal((await pending.received).status, 409);
  d.querySelector('[data-ct-card-id="tag-c"]').click();
  pending.release();
  await until(() => inlineAlert(d), 'inline quick delete error on live list');
  assert.match(inlineAlert(d).textContent, /其他窗口更新/);
  assert.equal(d.querySelector('[data-confirm-delete-tag]'), null);
  const fetch = w.fetch;
  w.fetch = () => Promise.resolve(Response.json({ error: '列表暂时不可用' }, { status: 500 }));
  inlineAlert(d).querySelector('button').click();
  await until(() => inlineAlert(d)?.textContent.includes('列表暂时不可用'), 'retryable reload failure');
  w.fetch = fetch;
  inlineAlert(d).querySelector('button').click();
  await until(() => d.querySelector('[data-ct-card-id="tag-a"]')?.textContent.includes(remote.name), 'remote tag loaded');
  assert.equal(inlineAlert(d), null);
  assert.equal(d.querySelector('[data-confirm-delete-tag]'), null);
  assert.deepEqual(selected(), ['tag-c']);
  assert.equal(puts.length, 1);
  d.querySelector('[data-delete-tag="tag-a"]').click();
  d.querySelector('[data-confirm-delete-tag="tag-a"]').click();
  await until(() => !d.querySelector('[data-ct-card-id="tag-a"]'), 'retry succeeded');
  assert.deepEqual(puts.map(p => p.revision), [1, 2]);
  assert.deepEqual(puts[1].tags, [spareTag]);
});

test('Context Tags UI: department category and tags cannot be deleted or used as move targets', async t => {
  const orgNotes = { team: { extraNote: '示例说明', pinned: false } };
  const directory = { organizations: [{ id: 'team', parentId: 'root', name: '示例部门', phase: 'running' }] };
  const { d, byId, selected, puts, openCategory } = await openCatalogPage(t, {
    categories: [sourceCategory], tags: sourceTags, orgNotes, directory,
  });
  const org = [...d.querySelectorAll('.ct-lib-cat')].find(btn => btn.textContent.includes('组织部门'));
  assert.ok(org);
  assert.equal(org.closest('.ct-lib-cat-row'), null);
  assert.equal(d.querySelector('[data-edit-cat="cat-org"]'), null);
  org.click();
  assert.equal(byId('ct-lib-cat-bar'), null);
  assert.equal(byId('ct-lib-edit-cat-btn'), null);
  assert.equal(byId('ct-lib-del-cat-btn'), null);
  const card = () => d.querySelector('[data-ct-card-id="org:team"]');
  assert.ok(card());
  assert.equal(card().querySelector('[data-delete-tag], [data-confirm-delete-tag]'), null);
  card().querySelector('.ct-lib-edit').click();
  assert.ok(byId('ct-m-tag-name').readOnly);
  assert.equal(byId('ct-m-delete-tag'), null);
  assert.equal(byId('ct-m-tag-extra').value, orgNotes.team.extraNote);
  byId('ct-modal-cancel').click();
  card().click();
  openCategory('cat-a');
  byId('ct-lib-del-cat-btn').click();
  assert.equal(byId('ct-m-delete-cat-target'), null);
  byId('ct-m-confirm-delete-cat').click();
  await until(() => byId('context-tags-modal').hidden, 'only custom category removed');
  assert.deepEqual(puts, [{ revision: 1, categories: [], tags: [], orgNotes }]);
  assert.deepEqual(selected(), ['org:team']);
  assert.ok(card());
});

test('Context Tags UI: a missing department stays read-only and an older GET cannot undo recovery', async t => {
  const team = { id: 'team', parentId: 'root', name: '示例部门', phase: 'running' };
  const directory = { revision: 1, organizations: [team] };
  const { w, d, byId, api, input, puts } = await openCatalogPage(t, { ...twoCategories, directory });
  const card = () => d.querySelector('[data-ct-card-id="org:team"]');
  card().querySelector('.ct-lib-edit').click();
  input('ct-m-tag-extra', '补充说明草稿');
  directory.organizations = [];
  directory.revision++;
  await api.refresh();
  assert.equal(card(), null);
  assert.ok(byId('ct-m-save-tag').disabled);
  modalReload(d).click();
  await until(() => byId('context-tags-modal').textContent.includes('部门暂时不可用'), 'department absent on reload');
  assert.equal(byId('ct-m-delete-tag'), null);
  assert.equal(byId('ct-m-tag-context'), null);
  assert.ok(byId('ct-m-tag-name').readOnly);
  assert.equal(byId('ct-m-tag-extra').value, '补充说明草稿');
  assert.equal(puts.length, 0);
  const old = holdResponse(w, 'GET');
  const reading = api.refresh();
  await old.received;
  directory.organizations = [team];
  directory.revision++;
  modalReload(d).click();
  await until(() => card() && !byId('ct-m-save-tag').disabled, 'fresh read supersedes pending GET');
  old.release();
  await reading;
  assert.ok(card());
  byId('ct-m-save-tag').click();
  await until(() => byId('context-tags-modal').hidden, 'department note saved');
  assert.deepEqual(puts, [{ ...twoCategories, revision: 1, orgNotes: { team: { extraNote: '补充说明草稿', pinned: true } } }]);
});

test('Context Tags UI: an in-flight category save locks the form and cannot replace a newer catalog', async t => {
  const { w, d, byId, api, key, input, openCategory, writeCatalog, puts } = await openCatalogPage(t, twoCategories);
  openCategory('cat-a');
  byId('ct-lib-edit-cat-btn').click();
  input('ct-m-cat-name', '本地更新');
  const pending = holdResponse(w, 'PUT');
  byId('ct-m-save-cat').click();
  assert.equal((await pending.received).status, 200);
  assert.ok(byId('ct-m-cat-name').disabled);
  assert.ok(byId('ct-m-cat-desc').disabled);
  assert.ok(d.querySelector('.ct-swatch').disabled);
  byId('ct-m-save-cat').click();
  key(d, 'Escape');
  assert.equal(byId('context-tags-modal').hidden, false);
  assert.equal(puts.length, 1);
  await writeCatalog({ categories: [{ ...sourceCategory, name: '后来更新' }, spareCategory] });
  await api.refresh();
  pending.release();
  await until(() => byId('context-tags-modal').hidden, 'first save finished');
  assert.equal(byId('ct-lib-cat-bar').querySelector('strong').textContent, '后来更新');
  byId('ct-lib-edit-cat-btn').click();
  assert.equal(byId('ct-m-cat-name').value, '后来更新');
  byId('ct-m-save-cat').click();
  await until(() => byId('context-tags-modal').hidden, 'latest revision used');
  assert.deepEqual(puts.map(p => p.revision), [1, 3]);
});
