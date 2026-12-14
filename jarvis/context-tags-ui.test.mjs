import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createApp } from './server.mjs';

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
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const app = createApp({ dataFile: join(dir, 'state.sqlite'), vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint: `http://127.0.0.1:${upstream.address().port}`,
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
      return fetch(new URL(url, origin), options);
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
  const serverCatalog = await (await fetch(origin + '/api/context-tags')).json();
  await fetch(origin + '/api/context-tags', {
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
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const app = createApp({ dataFile: join(dir, 'state.sqlite'), vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint: `http://127.0.0.1:${upstream.address().port}`,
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
      return fetch(new URL(target, origin), options);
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
  const curCat = await (await fetch(origin + '/api/context-tags')).json();
  await fetch(origin + '/api/context-tags', {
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
  const curCat2 = await (await fetch(origin + '/api/context-tags')).json();
  await fetch(origin + '/api/context-tags', {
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
