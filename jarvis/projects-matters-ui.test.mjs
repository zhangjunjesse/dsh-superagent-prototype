import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createApp } from './server.mjs';
import { mutateProject, mutateMatter } from './projects-matters.mjs';

const root = new URL('./public/', import.meta.url);

async function until(check, label) {
  const deadline = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await delay(15);
  }
}

test('Projects & Matters UI: radar tabs, context-tag link, single-row anchor bar, masked sheet flows, lazy audit, XSS & CAS 409', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-ui-'));
  const chatBodies = [];
  let responder = () => '好的，正常探讨。';

  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    chatBodies.push(body);
    const reply = responder(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: reply } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const app = createApp({ dataFile: join(dir, 'state.sqlite'), vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint: `http://127.0.0.1:${upstream.address().port}`,
    model: 'pm-ui-model',
    retries: '0',
  });

  const windows = [];
  let forceNextConflict = false;
  async function openPage() {
    const html = readFileSync(new URL('index.html', root), 'utf8');
    const dom = new JSDOM(html, { url: origin, runScripts: 'dangerously', pretendToBeVisual: true });
    const w = dom.window;
    windows.push(w);
    const errors = [];
    w.addEventListener('error', ev => errors.push(String(ev.error || ev.message)));
    w.fetch = (url, options = {}) => {
      if (forceNextConflict && String(url).includes('/api/projects-matters/') && options.method === 'PUT') {
        forceNextConflict = false;
        return Promise.resolve(new Response(JSON.stringify({ error: '项目与事项已在其他窗口更新' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return fetch(new URL(url, origin), options);
    };
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    for (const name of ['identity', 'layout', 'projects-matters', 'model-catalog', 'model-picker', 'capabilities', 'settings', 'context-tags', 'chat']) {
      const script = w.document.createElement('script');
      script.textContent = readFileSync(new URL(name + '.js', root), 'utf8');
      w.document.body.append(script);
    }
    const byId = id => w.document.getElementById(id);
    const getJarvis = () => w.eval('jarvis');
    await until(() => byId('tags-toggle-btn') && byId('thread').children.length > 0 && w.jarvisProjectsMatters?.getState?.().loaded && !byId('context-tags-dock')?.textContent.includes('正在读取') && getJarvis().state?.csrf, 'pm & context tags ready');
    return { w, d: w.document, byId, errors, getJarvis };
  }

  t.after(async () => {
    for (const w of windows) w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  let ui = await openPage();

  // Topbar trigger replaced 经营概览 with 项目与事项
  const toggleBtn = ui.byId('context-toggle');
  assert.match(toggleBtn.textContent, /项目与事项/);
  assert.doesNotMatch(toggleBtn.textContent, /经营概览/);

  // Open sidebar & verify Layer 1 (项目 / 运营) + Layer 2 + create project
  toggleBtn.click();
  await until(() => !ui.byId('context-sidebar').hidden && ui.byId('pm-tab-ops'), 'sidebar opened');
  ui.byId('pm-tab-ops').click();
  assert.match(ui.byId('context-sidebar').textContent, /运营板块暂未开放/);
  ui.byId('pm-tab-projects').click();

  ui.byId('pm-add-project-btn').click();
  await until(() => ui.byId('pm-new-proj-name'), 'create project form open');
  ui.byId('pm-new-proj-name').value = 'TTJF';
  ui.byId('pm-new-proj-guard').value = '不合并 main，不发布';
  ui.byId('pm-create-project-form').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => ui.d.querySelector('[data-project-tab].active')?.textContent.includes('TTJF'), 'TTJF tab active');
  // Auto-attached project pill appears inside #composer-context-strip
  assert.equal(ui.byId('composer-context-strip').hidden, false);
  assert.match(ui.byId('composer-context-strip').textContent, /TTJF/);
  assert.ok(ui.getJarvis().contextTags.getSelectedIds().some(id => id.startsWith('proj:')));

  // Dismiss project context pill via × and re-select TTJF tab to restore it
  ui.byId('pm-clear-project-tag-btn').click();
  assert.equal(ui.byId('composer-context-strip').hidden, true);
  ui.d.querySelector('[data-project-tab]').click(); // 'all' clears
  ui.d.querySelectorAll('[data-project-tab]')[1].click(); // re-click TTJF
  assert.equal(ui.byId('composer-context-strip').hidden, false);

  // Send a message whose upstream reply creates a decide matter with XSS-guarded strings
  const projId = ui.w.jarvisProjectsMatters.getState().projects[0].id;
  responder = () => [
    '已收口候选 6ba32e79。<img src=x onerror=unsafe()> [bad](javascript:alert(1))',
    '```jarvis-matter',
    JSON.stringify({
      op: 'upsert',
      projectId: projId,
      title: 'iPad 输入适配<img src=x onerror=alert(1)>',
      scope: '解决键盘遮挡',
      targetMilestone: '提交待审 PR',
      acceptanceCriteria: '独立回归通过',
      status: 'attention',
      actionType: 'decide',
      needAction: '请选择下一步推进方式',
      options: [
        { title: '推送候选 6ba32e79 提待审 PR', desc: '不合并 main', recommended: true, replyText: '按选项 1 推送候选' },
        { title: '先补真机测试', desc: '暂缓提审', recommended: false, replyText: '按选项 2 先补测' },
      ],
    }),
    '```',
  ].join('\n');

  ui.byId('input').value = '推进 TTJF iPad 输入适配';
  ui.byId('input').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => ui.d.querySelector('#thread .matter-anchor-bar'), 'matter anchor bar rendered');
  assert.equal(ui.d.querySelector('#thread .chat-task-card'), null, 'no legacy task card in main chat');
  assert.equal(ui.d.querySelector('#thread .task-artifacts-drawer'), null, 'no exposed delivery drawer in main chat');
  assert.equal(ui.d.querySelectorAll('#thread img, #thread script').length, 0, 'XSS markup stayed inert');
  assert.doesNotMatch(ui.byId('thread').textContent, /jarvis-matter/);

  const anchor = ui.d.querySelector('#thread .matter-anchor-bar');
  assert.match(anchor.textContent, /TTJF/);
  assert.match(anchor.textContent, /待你拍板/);
  assert.match(anchor.textContent, /去拍板 →/);

  // Click anchor bar -> opens masked floating sheet; scrim click dismisses; re-open & Escape dismisses sheet first
  anchor.click();
  await until(() => !ui.byId('pm-sheet-overlay').hidden && ui.d.querySelector('.pm-matter-sheet'), 'sheet opened');
  assert.equal(ui.d.querySelectorAll('.pm-sheet-overlay img, .pm-sheet-overlay script').length, 0);

  // Scrim click dismisses
  ui.byId('pm-sheet-overlay').dispatchEvent(new ui.w.MouseEvent('click', { bubbles: true }));
  assert.equal(ui.byId('pm-sheet-overlay').hidden, true);

  // Reopen via anchor and test Esc layered dismiss (sheet closes while sidebar stays open)
  anchor.click();
  await until(() => !ui.byId('pm-sheet-overlay').hidden, 'reopened');
  ui.d.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(ui.byId('pm-sheet-overlay').hidden, true);
  assert.equal(ui.byId('context-sidebar').hidden, false, 'sidebar stays open when sheet closes via Esc');

  // Reopen via right radar row -> test keyboard '2'/'1', inline edit, 托管 toggle, lazy audit, 在对话中聊
  const matterId = anchor.getAttribute('data-open-matter-id');
  ui.d.querySelector(`.pm-matter-row[data-matter-id="${matterId}"]`).click();
  await until(() => !ui.byId('pm-sheet-overlay').hidden, 'sheet reopened via radar row');

  ui.d.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: '2', bubbles: true }));
  assert.ok(ui.d.querySelector('.pm-option-row[data-option-idx="1"].is-selected'));
  ui.d.dispatchEvent(new ui.w.KeyboardEvent('keydown', { key: '1', bubbles: true }));
  assert.ok(ui.d.querySelector('.pm-option-row[data-option-idx="0"].is-selected'));

  // Inline edit title
  ui.byId('pm-sheet-edit-btn').click();
  ui.byId('pm-edit-title').value = '孩子端 iPad 打字不便适配';
  ui.byId('pm-save-edit-btn').click();
  await until(() => ui.d.querySelector('.pm-sheet-title')?.textContent === '孩子端 iPad 打字不便适配', 'inline edit persisted');

  // Involvement switch to auto
  ui.d.querySelector('[data-involvement="auto"]').click();
  await until(() => ui.byId('pm-auto-resolve-btn'), 'auto resolve button shown');

  // Lazy audit drawer open
  const auditDrawer = ui.d.querySelector('.pm-audit-drawer');
  auditDrawer.open = true;
  auditDrawer.dispatchEvent(new ui.w.Event('toggle'));
  await until(() => auditDrawer.textContent.includes('尚未关联底层后台工单'), 'lazy audit loaded');

  // 在对话中聊 mounts matter tag while keeping attention status
  ui.byId('pm-discuss-btn').click();
  assert.equal(ui.byId('pm-sheet-overlay').hidden, true);
  assert.match(ui.byId('composer-context-strip').textContent, /孩子端 iPad 打字不便适配/);

  // Quick confirm [data-quick-confirm-idx="0"] sends decision & flips main-chat anchor bar live to 推进中
  responder = () => '已收到你在「孩子端 iPad 打字不便适配」的拍板，开始推送候选 6ba32e79。';
  ui.d.querySelector(`.pm-matter-row[data-matter-id="${matterId}"]`).click();
  await until(() => ui.d.querySelector('[data-quick-confirm-idx="0"]'), 'quick confirm ready');
  ui.d.querySelector('[data-quick-confirm-idx="0"]').click();
  await until(() => ui.d.querySelector('.pm-status-chip')?.textContent.includes('推进中'), 'matter flipped to 推进中');
  await until(() => ui.d.querySelector('#thread').textContent.includes('开始推送候选 6ba32e79'), 'quick confirm chat settled');
  assert.match(ui.d.querySelector(`#thread .matter-anchor-bar[data-open-matter-id="${matterId}"]`).textContent, /推进中/);

  // Seed an unassigned accept matter directly in Store to test 未归类 tab auto-hide + 验收 + 打回 + 提前结项 + CAS 409
  await mutateMatter(app.store, { revision: app.store.setting('projects-matters').revision, action: 'create', id: 'm-accept', projectId: null, title: '积分周报原型', targetMilestone: '交互 Demo' });
  const rawSetting = app.store.setting('projects-matters');
  const nextAccept = rawSetting.value.matters.map(m => m.id === 'm-accept'
    ? { ...m, status: 'attention', actionType: 'accept', needAction: '交互 Demo 已就绪', acceptanceChecks: ['已附样例数据'] }
    : m);
  app.store.save('projects-matters', rawSetting.revision, { ...rawSetting.value, matters: nextAccept });
  await ui.w.jarvisProjectsMatters.refresh({ force: true });

  await until(() => ui.d.querySelector('[data-project-tab="unassigned"]'), 'unassigned tab appeared');
  ui.d.querySelector('[data-project-tab="unassigned"]').click();
  await until(() => ui.d.querySelector('[data-matter-id="m-accept"]'), 'm-accept card rendered under unassigned');
  ui.d.querySelector('[data-matter-id="m-accept"]').click();
  await until(() => ui.byId('pm-reject-btn'), 'accept hero shown');

  assert.match(ui.d.querySelector('.pm-accept-label').textContent, /团队报告「交互 Demo」.*待你验收/);
  assert.doesNotMatch(ui.d.querySelector('.pm-accept-checks').textContent, /✓/);

  const production = { targetMilestone: '更新生产', activeWorkRef: 'JW-release', acceptanceChecks: ['版本已部署'] };
  const report = ui.w.jarvisProjectsMatters.acceptanceReport;
  assert.match(report(production)[0], /未附可追溯/);
  const quoted = { workRef: 'JW-release', version: 'abcd1234', role: '普通用户', entry: '提醒详情', action: '点击提前完成',
    observed: '刷新后显示提前完成', evidence: '操作录像' };
  assert.match(report({ ...production, productionCheck: quoted }).join(' '), /JW-release.*abcd1234.*普通用户.*提醒详情.*点击提前完成.*刷新后.*操作录像/);
  assert.match(report({ ...production, productionCheck: { ...quoted, workRef: 'JW-old' } })[0], /未附可追溯/);

  // 打回修改 prefill
  ui.byId('pm-reject-btn').click();
  assert.equal(ui.byId('pm-sheet-overlay').hidden, true);
  assert.equal(ui.byId('input').value, '打回修改：');
  assert.ok(ui.getJarvis().contextTags.getSelectedIds().includes('matter:m-accept'));

  // Test CAS 409 recovery when remote revision jumped
  forceNextConflict = true;
  ui.d.querySelector('[data-matter-id="m-accept"]').click();
  await until(() => ui.byId('pm-accept-done-btn'), 'accept done btn');
  ui.byId('pm-accept-done-btn').click();
  await until(() => ui.byId('pm-toast').textContent.includes('已同步最新版本'), 'CAS 409 recovery toast');

  // Retry accept_done cleanly succeeds
  ui.byId('pm-accept-done-btn').click();
  await until(() => ui.d.querySelector('.pm-status-chip')?.textContent.includes('已完成'), 'accept done persisted');

  // Reassign m-accept to TTJF -> 未归类 tab auto-hides
  ui.byId('pm-sheet-proj-btn').click();
  const assignTtjf = [...ui.d.querySelectorAll('.pm-inline-btns button')].find(b => b.textContent === 'TTJF');
  assignTtjf.click();
  await until(() => !ui.d.querySelector('[data-project-tab="unassigned"]'), 'unassigned tab auto-hidden after assigning last unassigned matter');

  // Close sheet & reopen in fresh window to confirm SQLite persistence across reload
  ui.byId('pm-sheet-back-btn').click();
  assert.deepEqual(ui.errors, []);

  const ui2 = await openPage();
  const persistedAnchors = ui2.d.querySelectorAll('#thread .matter-anchor-bar');
  assert.ok(persistedAnchors.length >= 1, 'matter anchor bars persist across reload');
  assert.deepEqual(ui2.errors, []);
});

test('UI review regressions: I1 audit retry, I3 duplicate 409 & draft retention, I4 tag boundaries, B2 RSI artifact drawer, I5 ghost bar, I6 busy notice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-ui-reg-'));
  let holdChat = null;

  const upstream = createServer(async (_req, res) => {
    if (holdChat) await holdChat;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '完成对话处理。' } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const app = createApp({ dataFile: join(dir, 'state.sqlite'), vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint: `http://127.0.0.1:${upstream.address().port}`,
    model: 'pm-ui-reg-model',
    retries: '0',
  });

  // Seed two projects, a linked decide matter with workRef, an RSI research turn with artifacts, and custom context tag category
  const p1 = await mutateProject(app.store, { revision: 0, action: 'create', id: 'proj-alpha', name: 'Alpha', guardrails: 'Alpha 护栏' });
  const p2 = await mutateProject(app.store, { revision: p1.revision, action: 'create', id: 'proj-beta', name: 'Beta', guardrails: 'Beta 护栏' });
  const m1 = await mutateMatter(app.store, { revision: p2.revision, action: 'create', id: 'm-beta-1', projectId: 'proj-beta', title: 'Beta 事项' });
  const rawSet = app.store.setting('projects-matters');
  app.store.save('projects-matters', rawSet.revision, {
    ...rawSet.value,
    matters: rawSet.value.matters.map(m => m.id === 'm-beta-1'
      ? {
        ...m,
        status: 'attention',
        actionType: 'decide',
        needAction: '选一个推进方式',
        workRefs: ['JW-beta-1'],
        activeWorkRef: 'JW-beta-1',
        options: [{ id: 'opt-1', title: '按推荐推进', recommended: true }],
      }
      : m),
  });

  const binding = app.store.sessionBinding();
  const rsiHash = createHash('sha256').update('reg-rsi').digest('hex');
  app.store.addTurn({
    id: 'turn-rsi-artifacts',
    role: 'user',
    source: 'user',
    conversationId: binding.conversationId,
    generation: binding.generation,
    user: `[RSI-RESEARCH/${rsiHash}]\nverify`,
    assistant: '调研完成，附报告。',
    artifacts: [{ title: 'RSI 调查报告', url: '/jarvis/api/system/dept-ttjf/artifacts/rsi1/report.md', downloadUrl: '/jarvis/api/system/dept-ttjf/artifacts/rsi1/report.md?download=1' }],
    status: 'complete',
    error: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  app.store.addTurn({
    id: 'turn-beta-linked',
    role: 'user',
    source: 'user',
    conversationId: binding.conversationId,
    generation: binding.generation,
    user: '推进 Beta 事项',
    assistant: '待你拍板。',
    matterId: 'm-beta-1',
    matterSummary: { id: 'm-beta-1', title: 'Beta 事项', projectId: 'proj-beta', status: 'attention', actionType: 'decide' },
    status: 'complete',
    error: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  let failAudit = true;
  let auditHits = 0;
  const windows = [];
  async function openPage() {
    const html = readFileSync(new URL('index.html', root), 'utf8');
    const dom = new JSDOM(html, { url: origin, runScripts: 'dangerously', pretendToBeVisual: true });
    const w = dom.window;
    windows.push(w);
    const errors = [];
    w.addEventListener('error', ev => errors.push(String(ev.error || ev.message)));
    w.fetch = (url, options = {}) => {
      if (String(url).includes('/audit')) {
        auditHits++;
        if (failAudit) {
          return Promise.resolve(new Response(JSON.stringify({ error: '审计接口暂时异常' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }));
        }
        return Promise.resolve(new Response(JSON.stringify({
          matterId: 'm-beta-1',
          tickets: [{ workRef: 'JW-beta-1', traceId: 'work:root:JW-beta-1', organizationName: '研发部', status: '推进中' }],
          files: [{ title: '合法成果', url: '/jarvis/api/system/dept-ttjf/artifacts/tk1/ok.md', downloadUrl: 'javascript:alert(1)' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return fetch(new URL(url, origin), options);
    };
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    for (const name of ['identity', 'layout', 'projects-matters', 'model-catalog', 'model-picker', 'capabilities', 'settings', 'context-tags', 'chat']) {
      const script = w.document.createElement('script');
      script.textContent = readFileSync(new URL(name + '.js', root), 'utf8');
      w.document.body.append(script);
    }
    const byId = id => w.document.getElementById(id);
    const getJarvis = () => w.eval('jarvis');
    await until(() => byId('tags-toggle-btn') && byId('thread').children.length > 0 && w.jarvisProjectsMatters?.getState?.().loaded && !byId('context-tags-dock')?.textContent.includes('正在读取') && getJarvis().state?.csrf, 'pm UI ready');
    return { w, d: w.document, byId, errors, getJarvis };
  }

  t.after(async () => {
    for (const w of windows) w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const ui = await openPage();

  // B2: RSI turn without matter keeps its .task-artifacts-drawer accessible
  const drawers = ui.d.querySelectorAll('#thread .task-artifacts-drawer');
  assert.equal(drawers.length, 1);
  assert.match(drawers[0].textContent, /RSI 调查报告/);

  // I3: Duplicate project name returns 409 without CAS_CONFLICT -> shows exact error & preserves form draft
  ui.byId('context-toggle').click();
  await until(() => ui.byId('pm-add-project-btn'), 'radar open');
  ui.byId('pm-add-project-btn').click();
  await until(() => ui.byId('pm-new-proj-name'), 'create project form open');
  ui.byId('pm-new-proj-name').value = 'Alpha';
  ui.byId('pm-new-proj-name').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('pm-new-proj-guard').value = '保留输入草稿';
  ui.byId('pm-new-proj-guard').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('pm-create-project-form').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => ui.byId('pm-toast').textContent.includes('已存在同名项目'), 'duplicate 409 exact message shown');
  assert.equal(ui.byId('pm-new-proj-guard').value, '保留输入草稿', 'draft preserved across 409');

  // Also test inline matter edit draft stays intact across background refresh
  ui.byId('pm-add-project-btn').click();
  ui.d.querySelector('[data-matter-id="m-beta-1"]').click();
  await until(() => ui.byId('pm-sheet-edit-btn'), 'sheet open');
  ui.byId('pm-sheet-edit-btn').click();
  await until(() => ui.byId('pm-edit-title'), 'edit open');
  ui.byId('pm-edit-title').value = '用户正在打字中的标题';
  ui.byId('pm-edit-title').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  await ui.w.jarvisProjectsMatters.refresh({ force: true });
  assert.equal(ui.byId('pm-edit-title').value, '用户正在打字中的标题', 'matter edit draft survives background refresh');
  ui.byId('pm-sheet-edit-btn').click();

  // I1: Failing /audit executes once without infinite loop and recovers on retry button click
  const auditDrawer = ui.d.querySelector('.pm-audit-drawer');
  auditDrawer.open = true;
  auditDrawer.dispatchEvent(new ui.w.Event('toggle'));
  await until(() => ui.byId('pm-audit-retry-btn'), 'audit error retry shown');
  await delay(80);
  assert.equal(auditHits, 1, 'failed /audit must not re-fetch infinitely');
  failAudit = false;
  ui.byId('pm-audit-retry-btn').click();
  await until(() => ui.d.querySelector('.pm-audit-drawer')?.textContent.includes('JW-beta-1'), 'audit retry succeeded');
  assert.equal(auditHits, 2);
  // M1: client download link rejects poisoned downloadUrl and uses valid url + '?download=1'
  const dlLink = [...ui.d.querySelector('.pm-audit-drawer').querySelectorAll('a')].find(a => a.textContent === '下载');
  assert.ok(dlLink);
  assert.equal(dlLink.getAttribute('href'), '/jarvis/api/system/dept-ttjf/artifacts/tk1/ok.md?download=1');

  // I4: Cross-project setMatterContext clears prior proj: tag; chip click does not open custom-tag modal; saveCatalogPayload keeps matter:/proj:; deleting project clears stale proj:
  ui.byId('pm-sheet-back-btn').click();
  ui.d.querySelector('[data-project-tab="proj-alpha"]').click();
  assert.ok(ui.getJarvis().contextTags.getSelectedIds().includes('proj:proj-alpha'));
  ui.byId('tags-toggle-btn').click();
  // Clicking Beta matter's "在对话中聊" clears proj-alpha and attaches matter:m-beta-1
  ui.d.querySelector('[data-project-tab="proj-beta"]').click();
  ui.d.querySelector('[data-matter-id="m-beta-1"]').click();
  await until(() => ui.byId('pm-discuss-btn'), 'sheet ready');
  ui.byId('pm-discuss-btn').click();
  const idsAfterMatter = ui.getJarvis().contextTags.getSelectedIds();
  assert.ok(idsAfterMatter.includes('matter:m-beta-1'));
  assert.ok(!idsAfterMatter.includes('proj:proj-alpha'), 'old proj:alpha must be cleared when discussing Beta matter');
  // Clicking dynamic matter chip opens sheet instead of custom-tag modal
  const matterChip = ui.d.querySelector('#context-tags-attached .ct-chip-body');
  assert.ok(matterChip);
  matterChip.click();
  assert.equal(ui.byId('context-tags-modal').hidden, true, 'must never open custom-tag modal for matter chip');
  assert.equal(ui.byId('pm-sheet-overlay').hidden, false, 'clicking matter chip opens matter sheet');
  ui.byId('pm-sheet-back-btn').click();

  // Creating a custom tag does not strip selected proj:/matter: IDs
  if (!ui.byId('ct-dock-create-btn')) ui.byId('tags-toggle-btn').click();
  await until(() => ui.byId('ct-dock-create-btn'), 'tag add button visible');
  ui.byId('ct-dock-create-btn').click();
  await until(() => ui.byId('ct-m-tag-name'), 'custom tag modal open');
  ui.byId('ct-m-tag-name').value = '临时约束';
  ui.byId('ct-m-tag-name').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('ct-m-tag-context').value = '测试补充上下文';
  ui.byId('ct-m-tag-context').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('ct-m-save-tag').click();
  await until(() => ui.byId('context-tags-modal').hidden, 'custom tag saved');
  assert.ok(ui.getJarvis().contextTags.getSelectedIds().includes('matter:m-beta-1'), 'saveCatalogPayload preserves matter tag');

  // restoreSelection syncs composer-context-strip banner for restored proj: tag
  ui.getJarvis().contextTags.clearSelection();
  ui.getJarvis().contextTags.restoreSelection(['proj:proj-alpha']);
  assert.equal(ui.byId('composer-context-strip').hidden, false, 'restoreSelection restores proj banner');
  assert.match(ui.byId('composer-context-strip').textContent, /Alpha/);

  // Deleting project cleans up selected proj: tag on jarvis:matters-updated
  ui.d.querySelector('[data-project-tab="proj-alpha"]').click();
  assert.ok(ui.getJarvis().contextTags.getSelectedIds().includes('proj:proj-alpha'));
  ui.byId('pm-proj-settings-btn').click();
  await until(() => ui.byId('pm-delete-proj-btn'), 'proj settings open');
  ui.byId('pm-delete-proj-btn').click();
  await until(() => !ui.getJarvis().contextTags.getSelectedIds().includes('proj:proj-alpha'), 'deleted project tag cleared via jarvis:matters-updated');

  // I6: Triggering quick confirm while main chat is busy shows clear warning in toast
  let releaseChat;
  holdChat = new Promise(resolve => { releaseChat = resolve; });
  ui.byId('input').value = '先占住主对话';
  ui.byId('input').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => ui.byId('stop-generation') && !ui.byId('stop-generation').hidden, 'chat busy');

  ui.d.querySelector('[data-matter-id="m-beta-1"]').click();
  await until(() => ui.d.querySelector('[data-quick-confirm-idx="0"]'), 'quick confirm present');
  ui.d.querySelector('[data-quick-confirm-idx="0"]').click();
  await until(() => ui.byId('pm-toast').textContent.includes('主对话当前忙碌或未就绪'), 'busy submitFromMatter warns user');
  releaseChat();
  holdChat = null;
  await until(() => ui.d.querySelector('#thread').textContent.includes('完成对话处理') && ui.byId('stop-generation').hidden, 'busy chat finished');

  // I5: Deleting a matter removes its old anchor bar in #thread (no ghost bar)
  assert.ok(ui.d.querySelector('#thread .matter-anchor-bar[data-open-matter-id="m-beta-1"]'));
  const curRaw = app.store.setting('projects-matters');
  app.store.save('projects-matters', curRaw.revision, { ...curRaw.value, matters: [] });
  await ui.w.jarvisProjectsMatters.refresh({ force: true });
  await until(() => !ui.d.querySelector('#thread .matter-anchor-bar[data-open-matter-id="m-beta-1"]'), 'ghost anchor removed');
  assert.deepEqual(ui.errors, []);
  assert.ok(m1);
});
