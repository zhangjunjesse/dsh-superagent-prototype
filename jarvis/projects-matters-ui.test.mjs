import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createMatterControlFixture, createMatterControlTransport, openMatterServers } from './projects-matters.test-helpers.mjs';
import { Store } from './store.mjs';
import { extractAndApplyMatterUpdate, mutateProject, mutateMatter, mutateTrash, readProjectsMattersView } from './projects-matters.mjs';
import { readContextTagsView, resolveContextTagsSnapshotSync } from './context-tags.mjs';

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
  const chatSubmissions = [];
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
  const { app, origin, endpoint, request } = await openMatterServers(t, dir, upstream);
  const requestControl = await createMatterControlTransport({ app, origin, request });
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint,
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
      if (String(url).includes('/api/chat') && options.body) chatSubmissions.push(JSON.parse(options.body));
      if (forceNextConflict && String(url).includes('/api/matters/') && options.method === 'POST') {
        forceNextConflict = false;
        return Promise.resolve(new Response(JSON.stringify({ error: '项目与事项已在其他窗口更新' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      if (String(url).includes('/api/matters/')) return requestControl(new URL(url, origin), options);
      return request(new URL(url, origin), options);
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
    return { w, d: w.document, byId, errors, getJarvis, chatSubmissions };
  }

  t.after(async () => {
    for (const w of windows) w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  let ui = await openPage();

  // Unified right-rail sidebar toggle starts expanded on desktop and switches 跟进 / 运营
  const toggleBtn = ui.byId('context-toggle');
  assert.match(toggleBtn.textContent, /收起/);
  assert.doesNotMatch(toggleBtn.textContent, /经营概览/);
  assert.equal(ui.byId('context-sidebar').hidden, false, 'right sidebar starts expanded on refresh');

  await until(() => !ui.byId('context-sidebar').hidden && ui.byId('pm-tab-ops'), 'sidebar opened');
  assert.equal(ui.byId('pm-tab-projects').textContent, '跟进');
  ui.byId('pm-tab-ops').click();
  assert.match(ui.byId('context-sidebar').textContent, /运营板块暂未开放/);
  ui.byId('pm-tab-projects').click();

  ui.byId('pm-add-project-btn').click();
  await until(() => ui.byId('pm-new-proj-name'), 'create project form open');
  ui.byId('pm-new-proj-name').value = '示例项目';
  ui.byId('pm-new-proj-guard').value = '不合并 main，不发布';
  ui.byId('pm-create-project-form').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => ui.d.querySelector('[data-project-tab].active')?.textContent.includes('示例项目'), '示例项目 tab active');
  // Auto-attached project pill appears inside #composer-context-strip
  assert.equal(ui.byId('composer-context-strip').hidden, false);
  assert.match(ui.byId('composer-context-strip').textContent, /示例项目/);
  assert.ok(ui.getJarvis().contextTags.getSelectedIds().some(id => id.startsWith('proj:')));

  // Dismiss project context pill via × and re-select 示例项目 tab to restore it
  ui.byId('pm-clear-project-tag-btn').click();
  assert.equal(ui.byId('composer-context-strip').hidden, true);
  ui.d.querySelector('[data-project-tab]').click(); // 'all' clears
  ui.d.querySelectorAll('[data-project-tab]')[1].click(); // re-click 示例项目
  assert.equal(ui.byId('composer-context-strip').hidden, false);

  // Send a message whose upstream reply creates a decide matter with XSS-guarded strings
  const projId = ui.w.jarvisProjectsMatters.getState().projects[0].id;
  responder = () => [
    '已整理好候选版本 abcd1234。<img src=x onerror=unsafe()> [bad](javascript:alert(1))',
    '```jarvis-matter',
    JSON.stringify({
      op: 'upsert',
      projectId: projId,
      title: '平板输入适配<img src=x onerror=alert(1)>',
      scope: '解决键盘遮挡',
      targetMilestone: '提交待审 PR',
      acceptanceCriteria: '独立回归通过',
      status: 'attention',
      actionType: 'decide',
      needAction: '请选择下一步推进方式',
      options: [
        { title: '推送候选 abcd1234 提待审 PR', desc: '不合并 main', recommended: true, replyText: '按选项 1 推送候选' },
        { title: '先补真机测试', desc: '暂缓提审', recommended: false, replyText: '按选项 2 先补测' },
      ],
    }),
    '```',
  ].join('\n');

  ui.byId('input').value = '完善示例项目的平板输入体验';
  ui.byId('input').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => ui.d.querySelector('#thread .matter-anchor-bar'), 'matter anchor bar rendered');
  assert.equal(ui.d.querySelector('#thread .chat-task-card'), null, 'no legacy task card in main chat');
  assert.equal(ui.d.querySelector('#thread .task-artifacts-drawer'), null, 'no exposed delivery drawer in main chat');
  assert.equal(ui.d.querySelectorAll('#thread img, #thread script').length, 0, 'XSS markup stayed inert');
  assert.doesNotMatch(ui.byId('thread').textContent, /jarvis-matter/);

  const anchor = ui.d.querySelector('#thread .matter-anchor-bar');
  assert.match(anchor.textContent, /示例项目/);
  assert.match(anchor.textContent, /待你决定/);
  assert.match(anchor.textContent, /去决定 →/);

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
  ui.byId('pm-edit-title').value = '解决平板打字时键盘遮挡的问题';
  ui.byId('pm-save-edit-btn').click();
  await until(() => ui.d.querySelector('.pm-sheet-title')?.textContent === '解决平板打字时键盘遮挡的问题', 'inline edit persisted');

  // The switch requests consent in the conversation. Only a completed
  // tagged user message can actually grant it.
  ui.d.querySelector('[data-involvement="auto"]').click();
  assert.ok(ui.getJarvis().contextTags.getSelectedIds().includes('matter:' + matterId));
  assert.ok(!ui.w.jarvisProjectsMatters.getMatter(matterId).autonomyGranted);
  // Standalone chat does not publish DSH user turns. Exercise the same
  // persistent authorization path as DSH with the UI's actual tag selection.
  const { conversationId, generation } = app.store.sessionBinding();
  const turn = { id: 'confirm-edit', source: 'user', conversationId, generation,
    status: 'streaming', user: '开启自动推进', createdAt: new Date().toISOString(),
    contextTagIds: Array.from(ui.getJarvis().contextTags.getSelectedIds()) };
  app.store.addTurn(turn);
  assert.ok(!app.store.autonomyGrant(matterId)?.valid);
  app.store.updateTurn({ ...turn, status: 'complete' });
  assert.equal(app.store.autonomyGrant(matterId)?.valid, true);
  await ui.w.jarvisProjectsMatters.refresh({ force: true });
  ui.w.jarvisProjectsMatters.openMatter(matterId);
  await until(() => ui.byId('pm-auto-resolve-btn'), 'auto resolve button shown');

  // Lazy audit drawer open
  const auditDrawer = ui.d.querySelector('.pm-audit-drawer');
  auditDrawer.open = true;
  auditDrawer.dispatchEvent(new ui.w.Event('toggle'));
  await until(() => auditDrawer.textContent.includes('尚未关联任务'), 'lazy audit loaded');

  // 在对话中聊 mounts matter tag while keeping attention status
  ui.byId('pm-discuss-btn').click();
  assert.equal(ui.byId('pm-sheet-overlay').hidden, true);
  assert.match(ui.byId('composer-context-strip').textContent, /解决平板打字时键盘遮挡的问题/);

  // Quick confirmation updates the chat anchor independently of the sheet's status chip.
  responder = () => '已收到你在「解决平板打字时键盘遮挡的问题」的决定，开始推送候选 abcd1234。';
  ui.d.querySelector(`.pm-matter-row[data-matter-id="${matterId}"]`).click();
  await until(() => ui.d.querySelector('[data-quick-confirm-idx="0"]'), 'quick confirm ready');
  ui.d.querySelector('[data-quick-confirm-idx="0"]').click();
  await until(() => ui.byId('pm-sheet-overlay').hidden, 'admission returns to chat');
  await until(() => ui.d.querySelector('#thread').textContent.includes('开始推送候选 abcd1234'), 'quick confirm chat settled');
  assert.equal(ui.chatSubmissions.at(-1).remoteWriteAuthorized, true);
  assert.ok(ui.chatSubmissions.at(-1).contextTagIds.includes('matter:' + matterId));
  const lowerMilestone = ui.getJarvis().submitFromMatter({ matterId: 'm-lower', text: '继续方案设计',
    contextTagIds: ['matter:m-lower'] });
  await lowerMilestone.done;
  assert.equal(Object.hasOwn(ui.chatSubmissions.at(-1), 'remoteWriteAuthorized'), false);
  assert.equal(ui.d.querySelector(`#thread .matter-anchor-bar[data-open-matter-id="${matterId}"] .anchor-status`).textContent, '待安排');
  ui.w.jarvisProjectsMatters.openMatter(matterId);
  assert.equal(ui.d.querySelector('.pm-status-chip').textContent, '待安排');
  ui.byId('pm-sheet-back-btn').click();

  // Seed an unassigned accept matter directly in Store to test 未归类 tab auto-hide + 验收 + 退回修改 + 提前完成 + CAS 409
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

  // The original review stays in the sheet, without changing the chat draft.
  const draft = ui.byId('input').value;
  ui.byId('pm-reject-btn').click();
  assert.equal(ui.byId('pm-sheet-overlay').hidden, false);
  assert.equal(ui.byId('pm-direct-response').getAttribute('aria-label'), '修改要求');
  assert.equal(ui.byId('input').value, draft);
  ui.byId('pm-sheet-back-btn').click();

  // Test CAS 409 recovery when remote revision jumped
  forceNextConflict = true;
  ui.d.querySelector('[data-matter-id="m-accept"]').click();
  await until(() => ui.byId('pm-accept-done-btn'), 'accept done btn');
  ui.byId('pm-accept-done-btn').click();
  await until(() => ui.byId('pm-toast').textContent.includes('已同步最新版本'), 'CAS 409 recovery toast');

  // Retry accept_done cleanly succeeds
  ui.byId('pm-accept-done-btn').click();
  await until(() => ui.d.querySelector('.pm-status-chip')?.textContent.includes('已完成'), 'accept done persisted');

  // Reassign m-accept to 示例项目 -> 未归类 tab auto-hides
  ui.byId('pm-sheet-proj-btn').click();
  const assignProject = [...ui.d.querySelectorAll('.pm-inline-btns button')].find(b => b.textContent === '示例项目');
  assignProject.click();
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
  const { app, origin, endpoint, request } = await openMatterServers(t, dir, upstream);
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint,
    model: 'pm-ui-reg-model',
    retries: '0',
  });

  // Seed two projects, a linked decide matter with workRef, an RSI research turn with artifacts, and custom context tag category
  const p1 = await mutateProject(app.store, { revision: 0, action: 'create', id: 'proj-alpha', name: 'Alpha', guardrails: 'Alpha 注意事项' });
  const p2 = await mutateProject(app.store, { revision: p1.revision, action: 'create', id: 'proj-beta', name: 'Beta', guardrails: 'Beta 注意事项' });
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
    artifacts: [{ title: 'RSI 调查报告', url: '/jarvis/api/system/sample-team/artifacts/rsi1/report.md', downloadUrl: '/jarvis/api/system/sample-team/artifacts/rsi1/report.md?download=1' }],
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
    assistant: '待你决定。',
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
          files: [{ title: '合法成果', url: '/jarvis/api/system/sample-team/artifacts/tk1/ok.md', downloadUrl: 'javascript:alert(1)' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return request(new URL(url, origin), options);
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
  assert.equal(dlLink.getAttribute('href'), '/jarvis/api/system/sample-team/artifacts/tk1/ok.md?download=1');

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

  // I6: Only an option without work relies on the main chat for dispatch.
  const beforeBusy = app.store.setting('projects-matters');
  beforeBusy.value.matters.push({ id: 'busy', projectId: 'proj-beta', title: '下一项', status: 'attention',
    actionType: 'decide', options: [{ id: 'opt', title: '确认' }], workRefs: [], createdAt: new Date().toISOString() });
  app.store.save('projects-matters', beforeBusy.revision, beforeBusy.value);
  await ui.w.jarvisProjectsMatters.refresh({ force: true });
  let releaseChat;
  holdChat = new Promise(resolve => { releaseChat = resolve; });
  ui.byId('input').value = '先占住主对话';
  ui.byId('input').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => ui.byId('stop-generation') && !ui.byId('stop-generation').hidden, 'chat busy');

  ui.d.querySelector('[data-matter-id="busy"]').click();
  await until(() => ui.d.querySelector('[data-quick-confirm-idx="0"]'), 'quick confirm present');
  ui.d.querySelector('[data-quick-confirm-idx="0"]').click();
  await until(() => ui.byId('pm-toast').textContent.includes('主对话当前忙碌或尚未就绪'), 'busy submitFromMatter warns user');
  assert.equal(app.store.setting('projects-matters').value.matters.find(m => m.id === 'busy').status, 'attention');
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

test('Inquiry UI: chat summaries, live anchors, sidebar and sheet distinguish inquiries from tasks and legacy matters', async t => {
  const { window: w } = new JSDOM(readFileSync(new URL('index.html', root), 'utf8'), {
    url: 'http://example.invalid/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => w.close());
  const d = w.document;
  const project = { id: 'project', name: '积分' };
  const matters = [
    { id: 'question', kind: 'inquiry', title: '核实上线时间', targetMilestone: '', activeWorkRef: 'JW-question', workRefs: ['JW-question'] },
    { id: 'task', kind: 'task', title: '优化动效', targetMilestone: '交互 Demo' },
    { id: 'legacy', title: '调整布局', targetMilestone: '合并 main' },
  ].map(m => ({ ...m, status: 'active', projectId: project.id }));
  const turns = matters.map(m => ({
    id: 'turn-' + m.id, user: m.title, assistant: '已收到', status: 'complete', matterSummary: { ...m },
  }));
  delete turns[0].matterSummary.activeWorkRef;
  turns[0].workRefs = [{ workRef: 'JW-earlier' }];
  turns[1].workRefs = ['JW-first', 'JW-second'];
  const initialLoad = Promise.withResolvers();
  let snapshot = { revision: 1, projects: [project], matters };
  w.assistantIdentity = { name: '贾维斯' };
  w.jarvis = {
    state: { projectsMatters: true, turns },
    api: async (path, method) => {
      assert.equal(path, '/api/projects-matters');
      assert.equal(method, 'GET');
      await initialLoad.promise;
      return snapshot;
    },
  };
  d.getElementById('context-sidebar').hidden = false;
  w.eval(readFileSync(new URL('projects-matters.js', root), 'utf8'));
  await w.eval(readFileSync(new URL('chat.js', root), 'utf8'));
  const pm = w.jarvisProjectsMatters;
  const anchor = id => d.querySelector(`#thread .matter-anchor-bar[data-open-matter-id="${id}"]`);
  const row = id => d.querySelector(`.pm-matter-row[data-matter-id="${id}"]`);
  const sheet = () => d.querySelector('.pm-matter-sheet');
  const badge = '.pm-mini-badge.inquiry';

  assert.equal(pm.getState().loaded, false);
  assert.equal(anchor('question').querySelector(`.anchor-proj + ${badge}`).textContent, '仅查询');
  assert.equal(anchor('question').querySelector('.anchor-status').textContent, '查询中');
  assert.equal(anchor('task').querySelector('.anchor-status').textContent, '进行中');
  assert.equal(anchor('question').querySelector('.matter-anchor-ref').textContent, 'JW-earlier');
  assert.equal(anchor('task').querySelector('.matter-anchor-ref').textContent, 'JW-first');
  assert.equal(anchor('legacy').querySelector('.matter-anchor-ref'), null);
  for (const id of ['task', 'legacy']) assert.equal(anchor(id).querySelector(badge), null);
  initialLoad.resolve();
  await until(() => pm.getState().loaded, 'live matters loaded');
  assert.equal(anchor('question').querySelector('.anchor-proj').textContent, project.name);
  assert.equal(anchor('question').querySelectorAll(badge).length, 1);
  assert.equal(anchor('question').querySelector('.matter-anchor-ref').textContent, 'JW-question');
  assert.equal(anchor('question').querySelector('.anchor-status').textContent, '查询中');
  assert.equal(anchor('task').querySelector('.matter-anchor-ref').textContent, 'JW-first');
  assert.equal(anchor('task').querySelector('.anchor-status').textContent, '待安排');
  assert.equal(row('question').querySelector(`.pm-row-top ${badge}`).textContent, '仅查询');
  anchor('question').click();
  assert.equal(sheet().querySelector(`.pm-status-chip + ${badge}`).textContent, '仅查询');
  assert.equal(sheet().querySelector('.pm-status-hero-title').textContent, '团队正在核实，查完会把答复发给你，这件事会自动结束。');
  assert.match(sheet().querySelector('.pm-sheet-meta-col').textContent, /仅查询 · 查完自动结束/);
  assert.equal(sheet().querySelector('.pm-milestones-track, [data-milestone]'), null);
  assert.doesNotMatch(sheet().textContent, /做到哪一步/);

  snapshot = { ...snapshot, revision: 2, matters: matters.map(m => m.kind === 'inquiry' ? { ...m, status: 'done' } : m) };
  await pm.refresh();
  assert.equal(anchor('question').querySelector('.anchor-status').textContent, '已完成');
  assert.equal(anchor('question').querySelectorAll(badge).length, 1);
  assert.equal(row('question').querySelector(badge).textContent, '仅查询');
  assert.equal(sheet().querySelector('.pm-inquiry-note').textContent, '仅查询 · 已结束');
  assert.doesNotMatch(sheet().textContent, /收到后台答复后|做到哪一步/);
  assert.equal(sheet().querySelector('.pm-milestones-track'), null);

  snapshot = { ...snapshot, revision: 3, matters: matters.map(m => m.kind === 'inquiry' ? { ...m, status: 'cancelled' } : m) };
  await pm.refresh();
  assert.equal(sheet().querySelector('.pm-inquiry-note').textContent, '仅查询 · 已取消');
  assert.equal(sheet().querySelector('.pm-milestones-track'), null);

  for (const id of ['task', 'legacy']) {
    assert.equal(row(id).querySelector(badge), null);
    assert.equal(anchor(id).querySelector(badge), null);
    row(id).click();
    assert.equal(sheet().querySelector(badge), null);
    assert.equal(sheet().querySelector('.pm-status-hero-title').textContent, '等待安排处理');
    assert.doesNotMatch(sheet().textContent, /只读询问|仅查询/);
    assert.deepEqual([...sheet().querySelectorAll('.pm-milestones-track [data-milestone]')].map(el => el.textContent),
      ['方案设计', '交互 Demo', '提交待审 PR', '合并 main', '更新生产']);
    assert.equal(sheet().querySelector('.pm-ms-pill.is-target').textContent, pm.getMatter(id).targetMilestone);
  }
});

async function openLifecyclePage(t, matters, { initiallyTrashed, projects = [], ...options } = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const control = createMatterControlFixture(store, options);
  const { revision } = store.save('projects-matters', 0, { projects, matters, trash: [] });
  if (initiallyTrashed) await mutateMatter(store, { revision, action: 'delete', id: initiallyTrashed }, options);
  const { window: w } = new JSDOM(readFileSync(new URL('index.html', root), 'utf8'), {
    url: 'http://example.invalid/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => w.close());
  const d = w.document;
  const byId = id => d.getElementById(id);
  const writes = [], notices = [];
  w.jarvis = {
    state: { projectsMatters: true },
    api: async (path, method, body) => {
      if (method === 'GET' && path === '/api/projects-matters') return readProjectsMattersView(store, options);
      writes.push({ path, method, ...body });
      if (path.startsWith('/api/matters/') && method === 'POST') return control(path, structuredClone(body));
      if (path === '/api/projects-matters/projects') return mutateProject(store, structuredClone(body), options);
      return mutateMatter(store, structuredClone(body), options);
    },
    submitFromMatter: async payload => {
      notices.push(payload);
      return { submitted: true, admitted: Promise.resolve({ ok: true }) };
    },
  };
  const css = d.createElement('style');
  css.textContent = readFileSync(new URL('projects-matters.css', root), 'utf8');
  d.head.append(css);
  byId('context-sidebar').hidden = false;
  w.eval(readFileSync(new URL('layout.js', root), 'utf8'));
  w.eval(readFileSync(new URL('projects-matters.js', root), 'utf8'));
  const pm = w.jarvisProjectsMatters;
  await until(() => pm.getState().loaded, 'matter lifecycle page ready');
  const row = id => d.querySelector(`.pm-matter-row[data-matter-id="${id}"]`);
  const menuItem = label => [...d.querySelectorAll('.pm-menu-item')].find(btn => btn.textContent === label);
  const footerButton = label => [...d.querySelectorAll('.pm-status-hero .pm-action-footer button')].find(btn => btn.textContent === label);
  return { w, d, pm, store, byId, row, menuItem, footerButton, writes, notices };
}

test('dispatch payload carries branch-write authority only for task matters at PR or later milestones', async t => {
  const matters = [
    ...['提交待审 PR', '合并 main', '更新生产'].map((targetMilestone, index) =>
      ({ id: 'write-' + index, kind: 'task', title: '任务 ' + index, status: 'active', targetMilestone })),
    { id: 'design', kind: 'task', title: '方案', status: 'active', targetMilestone: '方案设计' },
    { id: 'demo', kind: 'task', title: '演示', status: 'active', targetMilestone: '交互 Demo' },
    { id: 'inquiry', kind: 'inquiry', title: '查询', status: 'active', targetMilestone: '提交待审 PR' },
  ];
  const { w, pm, notices } = await openLifecyclePage(t, matters);
  w.jarvis.canSubmitFromMatter = () => true;
  for (const matter of matters) await pm.dispatchMatter(pm.getMatter(matter.id));
  assert.equal(notices.length, matters.length);
  for (const [index, matter] of matters.entries()) {
    if (index < 3) assert.equal(notices[index].remoteWriteAuthorized, true, matter.id);
    else assert.equal(Object.hasOwn(notices[index], 'remoteWriteAuthorized'), false, matter.id);
  }
});

function pressKey(w, key, modifiers = {}) {
  const event = new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
  w.document.activeElement.dispatchEvent(event);
  return event.defaultPrevented;
}

test('sheet edits keep multiline requirements and never renew the automatic work allowance', async t => {
  const scope = '核对入口\n核对结果';
  const acceptanceCriteria = '标题正确\r\n结果可见';
  const { w, d, byId, pm, store, writes } = await openLifecyclePage(t, [
    { id: 'edit', title: '检查页面', status: 'active', targetMilestone: '方案设计', scope, acceptanceCriteria },
  ]);
  pm.openMatter('edit');
  const auto = () => d.querySelector('[data-involvement="auto"]');
  for (const change of ['title', 'requirements', 'milestone']) {
    // An unbound settings client can still explicitly grant an allowance
    // by API. The sheet itself must never grant it on a toggle click.
    const before = writes.length;
    auto().click();
    assert.equal(writes.length, before);
    assert.equal(pm.getMatter('edit').autonomyGranted, false);
    await w.jarvis.api('/api/projects-matters/matters', 'PUT', {
      action: 'update', id: 'edit', revision: pm.getState().revision, involvement: 'auto',
    });
    await pm.refresh({ force: true });
    assert.equal(pm.getMatter('edit').autonomyGranted, true);
    assert.equal(writes.at(-1).involvement, 'auto');
    assert.equal(pm.getMatter('edit').autoContinueCount, 0);
    const { revision, value } = store.setting('projects-matters');
    const grant = value.matters[0].autonomyGrant.id;
    value.matters[0].autoContinueCount = 3;
    store.save('projects-matters', revision, value);
    await pm.refresh();
    if (change === 'milestone') {
      d.querySelector('[data-milestone="交互 Demo"]').click();
    } else {
      byId('pm-sheet-edit-btn').click();
      assert.equal(byId('pm-edit-criteria').tagName, 'TEXTAREA');
      assert.equal(byId('pm-edit-criteria').value, '标题正确\n结果可见');
      const edit = (name, text) => {
        const field = byId('pm-edit-' + name);
        field.value = text;
        field.dispatchEvent(new w.Event('input', { bubbles: true }));
      };
      if (change === 'title') edit('title', '检查页面入口');
      else {
        edit('scope', '检查导航\n核对结果');
        edit('criteria', '导航正确\n结果可见');
      }
      byId('pm-save-edit-btn').click();
    }
    await until(() => !pm.isSaving(), 'sheet edit saved');
    const saved = pm.getMatter('edit');
    assert.equal(writes.at(-1).action, 'update');
    assert.equal(Object.hasOwn(writes.at(-1), 'involvement'), false);
    assert.equal(saved.autonomyGrant.id, grant);
    assert.equal(saved.autoContinueCount, 3);
    assert.equal(saved.autonomyGranted, false);
    assert.equal(auto().textContent, '去对话确认');
    assert.match(d.querySelector('.pm-sheet-meta-col').textContent, /需要你重新确认自动推进/);
    assert.equal(saved.title, '检查页面入口');
    assert.equal(saved.scope, change === 'title' ? scope : '检查导航\n核对结果');
    assert.equal(saved.acceptanceCriteria, change === 'title' ? acceptanceCriteria : '导航正确\n结果可见');
    assert.equal(saved.targetMilestone, change === 'milestone' ? '交互 Demo' : '方案设计');
  }
});

test('a clarification without choices opens the actual question and cannot submit a canned answer', async t => {
  const workRef = 'JW-sample-question', questionId = 'sample-question';
  const { w, d, byId, pm, notices, writes } = await openLifecyclePage(t, [{
    id: 'question', title: '核对时间', status: 'attention', actionType: 'clarify', options: [],
    needAction: '哪天开始？', activeQuestionId: questionId, activeWorkRef: workRef, workRefs: [workRef],
  }], { inspectWork: () => ({ workRef, status: 'waiting', canSubmit: true }) });
  let selected;
  w.jarvis.selectWork = value => { selected = { ...value }; };
  pm.openMatter('question');
  assert.equal(byId('pm-mark-resolved-btn'), null);
  assert.equal(byId('pm-auto-resolve-btn'), null);
  assert.equal(byId('pm-reply-in-chat-btn').textContent, '去对话回复 →');
  pressKey(w, 'Enter', { ctrlKey: true });
  await pm.confirmOptionOnMatter(pm.getMatter('question'), 0);
  byId('pm-reply-in-chat-btn').click();
  assert.deepEqual(selected, { workRef, questionId });
  assert.equal(d.activeElement, byId('input'));
  assert.equal(byId('input').value, '');
  assert.equal(pm.getMatter('question').activeQuestionId, questionId);
  assert.deepEqual(writes, []);
  assert.deepEqual(notices, []);
});

test('the sheet offers a recommendation only for an explicitly recommended choice', async t => {
  const options = [{ id: 'one', title: '周一' }, { id: 'two', title: '周二' }];
  const { byId, pm, store, writes } = await openLifecyclePage(t, [{
    id: 'choose', title: '选择时间', status: 'attention', actionType: 'decide', involvement: 'auto', options,
  }]);
  pm.openMatter('choose');
  assert.equal(byId('pm-auto-resolve-btn'), null);
  const { revision, value } = store.setting('projects-matters');
  value.matters[0].options[1].recommended = true;
  store.save('projects-matters', revision, value);
  await pm.refresh();
  byId('pm-auto-resolve-btn').click();
  await until(() => pm.getMatter('choose').status === 'active', 'recommendation selected');
  assert.deepEqual(writes.map(write => write.optionId), ['two']);
});

function manualReview(id, changes = {}) {
  const ref = 'JW-sample-' + id;
  return {
    id, title: '核对入口 ' + id, kind: 'task', status: 'attention', actionType: null, options: [],
    workRefs: [ref], verificationWorkRefs: [ref], activeWorkRef: ref, shortSub: '修复已完成，待你验收',
    targetMilestone: '方案设计', ...changes,
  };
}

test('a pending question takes priority over legacy action types, acceptance wording and unverified delivery', async t => {
  const pending = manualReview('reply', { activeQuestionId: 'sample-question', actionType: 'accept' });
  const { w, byId, pm, row, writes, notices } = await openLifecyclePage(t, [pending]);
  for (const actionType of ['accept', 'decide', null, undefined]) {
    const legacy = { ...pending, actionType };
    assert.equal(pm.attentionKind(legacy), 'clarify');
    assert.equal(pm.attentionKind({ ...legacy, options: [{ id: 'one', title: '周一' }] }), 'decide');
  }
  assert.equal(row(pending.id).querySelector('.pm-row-accept'), null);
  pm.openMatter(pending.id);
  assert.equal(byId('pm-mark-resolved-btn'), null);
  assert.equal(byId('pm-accept-done-btn'), null);
  assert.ok(byId('pm-reply-in-chat-btn'));
  pressKey(w, 'Enter', { ctrlKey: true });
  const matter = pm.getMatter(pending.id);
  await pm.confirmOptionOnMatter(matter, 0);
  await pm.acceptDoneOnMatter(matter);
  await pm.acceptAdvanceOnMatter(matter, '交互 Demo');
  assert.deepEqual(writes, []);
  assert.deepEqual(notices, []);
});

test('manual review needs a current report or delivery request and never masks a blocker', async t => {
  const review = manualReview('delivery');
  const { pm, row } = await openLifecyclePage(t, [
    review, manualReview('blocked', { needAction: '请先修复，再验收' }),
    manualReview('unverified', { actionType: 'accept', verificationWorkRefs: [] }),
  ]);
  for (const text of ['未通过', '不通过', '暂不能验收', '缺少', '补齐', '补充验收标准', '先修复', '失败', '受阻',
    '退回', '等待修复', '核对原验收标准', '无法验收', '等待返工', '未实测', '暂缓验收',
    '请提供验收标准', '请先完善验收标准', '请补充验收条件', '请勿验收', '不可验收',
    '不要提交验收', '请勿确认验收', '暂不提交验收', '暂停', '标准', '条件', '修复后可以验收',
    '请别确认验收', '请先别确认验收', '暂时别确认验收', '无需确认验收', '尚待修复', '未上线', '不得确认验收',
    '不应该提交验收', '不建议提交验收', '禁止提交验收', '请核对未修复项再验收', '验收不成功，请核对验收',
    '尚有未处理项', '预计可以验收', '如果可以验收', '假如可以验收', '将在周一提交验收', '将要提交验收',
    '请先不确认验收', '任务完成后，请验收', '计划在周一提交验收',
    '等待测试', '待修复', '明天可以验收', '任务完成时请验收', '未达标', '已接单', '先核对再提交验收',
    '等待开发完成', '等待部署完成', '计划下周提交验收', '请在修复完成时提交验收',
    '待新版上线后提交验收', '等待验收完成', '等待你验收，计划下周提交验收',
    '是否可以验收', '可以验收？', '可以验收?', '不能提交验收', '尚未提交验收', '请核对验收流程', '请核对能否验收']) {
    for (const field of ['shortSub', 'needAction']) {
      assert.equal(pm.attentionKind({ ...review, [field]: text + '，待你验收' }), 'confirm', field + text);
      assert.equal(pm.attentionKind({ ...review, manualAcceptanceWorkRef: review.activeWorkRef, [field]: text }), 'confirm', field + text);
      assert.equal(pm.attentionKind({ ...review, actionType: 'accept', [field]: text }), 'clarify', field + text);
    }
  }
  assert.equal(row('blocked').querySelector('.pm-row-accept'), null);
  const old = { ...review, workRefs: [...review.workRefs, 'JW-older'], verificationWorkRefs: ['JW-older'], shortSub: '' };
  assert.equal(pm.attentionKind(old), 'confirm');
  assert.equal(pm.attentionKind({ ...old, activeWorkRef: null }), 'confirm');
  assert.equal(pm.attentionKind({ ...old, shortSub: '正在整理验收要求' }), 'confirm');
  assert.equal(pm.attentionKind({ ...old, needAction: '请亲自验收' }), 'manual_accept');
  const dispatched = { ...review, shortSub: '等待处理' };
  assert.equal(pm.attentionKind(dispatched), 'confirm');
  assert.equal(pm.attentionKind({ ...dispatched, manualAcceptanceWorkRef: 'JW-older' }), 'confirm');
  assert.equal(pm.attentionKind({ ...dispatched, manualAcceptanceWorkRef: review.activeWorkRef }), 'manual_accept');
  assert.equal(pm.attentionKind({ ...dispatched, needAction: '请核对验收记录' }), 'confirm');
  for (const needAction of ['待你验收', '等待验收', '等待你验收', '可以验收', '请核对结果后验收', '请查看后确认验收',
    '等待您验收', '等待用户验收', '已修复上线，待你验收', '修复已交付，待你验收',
    '待你验收，请特别确认', '整理已完成，请分别确认验收']) {
    assert.equal(pm.attentionKind({ ...dispatched, needAction }), 'manual_accept', needAction);
    assert.equal(pm.attentionKind({ ...dispatched, needAction, activeWorkRef: null }), 'confirm', needAction);
    assert.equal(pm.attentionKind({ ...dispatched, needAction, activeWorkRef: 'JW-other' }), 'confirm', needAction);
  }
  const unreported = { ...review, verificationWorkRefs: [], pendingVerificationWorkRefs: review.workRefs };
  assert.equal(pm.attentionKind(unreported), 'confirm');
  assert.equal(pm.attentionKind({ ...unreported, actionType: 'accept' }), 'clarify');
  assert.equal(pm.attentionKind({ ...review, shortSub: '等待团队处理', rework: { reason: '改用横版', excluded: [] } }), 'confirm');
  for (const id of ['delivery', 'unverified']) {
    const button = row(id).querySelector('.pm-row-accept');
    assert.match(row(id).textContent, /核对后验收/);
    assert.match(button.title, /暂未生成自动实测记录.*亲自核对/);
    assert.ok(button.getAttribute('aria-label').includes(button.title));
    assert.ok(button.getAttribute('aria-label').includes(pm.getMatter(id).title));
  }
  const verified = { ...review, actionType: 'accept', verification: { workRef: review.activeWorkRef } };
  assert.equal(pm.attentionKind({ ...verified, needAction: '请核对本次交付与实测记录，确认是否符合原验收标准。' }), 'accept');
  assert.equal(pm.attentionPresentation(verified).manualCue, undefined);
});

test('tagless batch continuations ignore the inherited first matter ID even without a gateway receipt', async t => {
  const workRef = 'JW-sample-continuation';
  const ids = ['m-example-one', 'm-example-two'];
  const { w, d, pm, store, writes } = await openLifecyclePage(t, ids.map(id =>
    manualReview(id, { activeWorkRef: workRef, workRefs: [workRef], verificationWorkRefs: [] })));
  const requirementScopes = ids.map(matterId => ({ matterId }));
  const turns = ['work', 'workRefs', 'gatewayReceipts'].map(field => ({
    id: 'sample-' + field, user: '继续处理', assistant: '已提交', status: 'complete',
    matterId: ids[0], matterSummary: { id: ids[0] }, [field]: [{ workRef, operation: 'new', requirementScopes }],
  }));
  for (const turn of turns) assert.equal(pm.findMatterForTurn(turn), null, turn.id);
  assert.equal(pm.findMatterForTurn({ matterId: ids[0], work: { workRef, requirementScopes } }), null);
  assert.equal(pm.findMatterForTurn({ matterSummary: { id: ids[0] }, workRefs: [{ workRef, requirementScopes }] }), null);
  assert.equal(pm.findMatterForTurn({ matterId: ids[0], workRefs: [{ workRef, requirementScopes: requirementScopes.slice(0, 1) }] }),
    pm.getMatter(ids[0]));
  w.assistantIdentity = { name: '助手' };
  w.jarvis.state.turns = turns;
  await w.eval(readFileSync(new URL('chat.js', root), 'utf8'));
  assert.equal(d.querySelector('#thread .anchor-accept'), null);
  const { revision, value } = store.setting('projects-matters');
  value.matters[0].status = 'done';
  store.save('projects-matters', revision, value);
  await pm.refresh();
  for (const turn of turns) assert.equal(pm.findMatterForTurn(turn), pm.getMatter(ids[1]), turn.id);
  assert.deepEqual(writes, []);
});

test('a shared dispatch with multiple selected matters cannot use a legacy first-item link for chat acceptance', async t => {
  const workRef = 'JW-sample-group';
  const ids = ['m-sample-one', 'm-sample-two'];
  const { w, d, pm, store, writes } = await openLifecyclePage(t, ids.map(id =>
    manualReview(id, { activeWorkRef: workRef, workRefs: [workRef], verificationWorkRefs: [] })));
  const turn = {
    id: 'sample-group-turn', user: '一起办理', assistant: '已提交', status: 'complete',
    contextTagIds: ids.map(id => 'matter:' + id), gatewayReceipts: [{ operation: 'new', workRef }],
    matterId: ids[0], matterSummary: { id: ids[0] },
  };
  assert.equal(pm.findMatterForTurn(turn), null);
  assert.equal(pm.findMatterForTurn({ ...turn, contextTagIds: undefined,
    contextTags: ids.map(matterId => ({ kind: 'matter', matterId })) }), null);
  assert.equal(pm.findMatterForTurn({ ...turn, contextTagIds: ['matter:' + ids[0]] }), pm.getMatter(ids[0]));
  assert.equal(pm.findMatterForTurn({ ...turn, contextTagIds: ['matter:' + ids[0], 'matter:unrelated'] }), pm.getMatter(ids[0]));
  w.assistantIdentity = { name: '助手' };
  w.jarvis.state.turns = [turn];
  await w.eval(readFileSync(new URL('chat.js', root), 'utf8'));
  assert.equal(d.querySelector('#thread .anchor-accept'), null);
  assert.ok(d.querySelector('#thread .shared-matters'));
  const { revision, value } = store.setting('projects-matters');
  value.matters[0].status = 'done';
  store.save('projects-matters', revision, value);
  await pm.refresh();
  assert.equal(pm.findMatterForTurn(turn), pm.getMatter(ids[1]));
  assert.ok(d.querySelector(`[data-open-matter-id="${ids[1]}"] .anchor-accept`));
  assert.deepEqual(writes, []);
});

test('a shared task cannot pick one matter for chat acceptance without an explicit matter ID', async t => {
  const ref = 'JW-shared-sample';
  const shared = { activeWorkRef: ref, workRefs: [ref], verificationWorkRefs: [ref] };
  const { w, d, pm, store, writes } = await openLifecyclePage(t, [
    manualReview('first', shared), manualReview('second', shared),
  ]);
  const turn = { id: 'sample-turn', user: '请核对', assistant: '请验收', status: 'complete', workRefs: [ref] };
  assert.equal(pm.isSharedWorkRef(ref), true);
  assert.equal(pm.findMatterForTurn(turn), null);
  assert.equal(pm.findMatterForTurn({ workRefs: [{ workRef: ref }] }), null);
  assert.equal(pm.findMatterForTurn({ gatewayReceipts: [{ workRef: ref }], matterSummary: { id: 'first' } }), null);
  assert.equal(pm.findMatterForTurn({ ...turn, matterId: 'second' }), pm.getMatter('second'));
  w.assistantIdentity = { name: '助手' };
  w.jarvis.state.turns = [turn];
  await w.eval(readFileSync(new URL('chat.js', root), 'utf8'));
  assert.equal(d.querySelector('#thread .anchor-accept'), null);
  const { revision, value } = store.setting('projects-matters');
  value.matters[0].status = 'done';
  store.save('projects-matters', revision, value);
  await pm.refresh();
  assert.equal(pm.isSharedWorkRef(ref), false);
  assert.equal(pm.findMatterForTurn(turn), pm.getMatter('second'));
  assert.ok(d.querySelector('[data-open-matter-id="second"] .anchor-accept'));
  assert.deepEqual(writes, []);
});

test('a conflicting save unlocks before refresh and notifies once even when the refresh fails', async t => {
  const { w, d, pm, store, row } = await openLifecyclePage(t, [manualReview('retry')]);
  const events = [], reads = [];
  d.addEventListener('jarvis:matters-updated', () => events.push(pm.isSaving()));
  const api = w.jarvis.api;
  for (const fail of [false, true]) {
    w.jarvis.api = async (...args) => {
      if (args[1] === 'GET') {
        reads.push(pm.isSaving());
        if (fail) throw new Error('示例读取失败');
      }
      return api(...args);
    };
    const { revision, value } = store.setting('projects-matters');
    store.save('projects-matters', revision, value);
    const result = await pm.acceptDoneOnMatter(pm.getMatter('retry'));
    assert.equal(result.conflict, true);
    assert.deepEqual(events.splice(0), [false]);
    assert.deepEqual(reads.splice(0), [false]);
    assert.equal(pm.getMatter('retry').status, 'attention');
    assert.equal(row('retry').querySelector('.pm-row-accept').disabled, false);
  }
});

test('a committed stale acceptance distinguishes a concurrent refresh from a previous visit to the conversation', async t => {
  for (const switchAway of [false, true]) {
    const { w, d, pm } = await openReviewPage(t, [manualReview('sample')]);
    const pending = holdCommittedReply(w);
    const saved = pm.acceptDoneOnMatter(pm.getMatter('sample'));
    await pending.committed;
    if (switchAway) {
      w.jarvis.state.binding = { conversationId: 'different-session' };
      d.dispatchEvent(new w.Event('jarvis:business-updated'));
      w.jarvis.state.binding = undefined;
    }
    await pm.refresh({ force: true });
    pending.release();
    const result = await saved;
    assert.equal(result.ok, false);
    assert.equal(result.committed, true);
    assert.equal(result.stale, true);
    assert.equal(result.scopeChanged, switchAway);
    assert.equal(pm.getMatter('sample').status, 'done');
  }
});

async function openReviewPage(t, matters, inspectWork) {
  const page = await openLifecyclePage(t, matters.map(m => ({ projectId: 'sample', ...m })), {
    projects: [{ id: 'sample', name: '示例项目' }],
    inspectWork: inspectWork ?? (workRef => ({ workRef, status: 'completed', canSubmit: false })),
  });
  const { w, d } = page;
  w.assistantIdentity = { name: '助手' };
  w.jarvis.state.turns = matters.map(m => ({
    id: 'turn-' + m.id, matterId: m.id, user: m.title, assistant: '请核对结果。', status: 'complete',
  }));
  w.eval(readFileSync(new URL('project-hub.js', root), 'utf8'));
  await w.eval(readFileSync(new URL('chat.js', root), 'utf8'));
  const anchor = id => d.querySelector(`#thread .matter-anchor-bar[data-open-matter-id="${id}"]`);
  const hubRow = id => d.querySelector(`[data-ph-item-id="${id}"]`);
  return { ...page, anchor, hubRow };
}

test('a merged delivery keeps its test limitations visible and allows separate acceptance of each matter', async t => {
  const ids = ['m-item-1', 'm-item-2'];
  const note = '未测限制：实测用的是模拟浏览器，合成邮箱未测真实发信。';
  const workRef = 'JW-batch001';
  const { pm, row, anchor, d, byId, store, writes } = await openReviewPage(t,
    ids.map(id => manualReview(id, { actionType: 'accept', workRefs: [workRef], activeWorkRef: workRef,
      verificationWorkRefs: [], needAction: '已上线，请验收。\n' + note, acceptanceChecks: ['入口实测通过'] })));
  for (const id of ids) {
    assert.equal(anchor(id).querySelector('.anchor-status').textContent, '待你验收');
    assert.equal(anchor(id).querySelector('.anchor-accept').textContent, '验收通过');
    assert.ok(row(id).querySelector('.pm-row-accept'));
    pm.openMatter(id);
    assert.match(d.querySelector('.pm-accept-label').textContent, /待你验收/);
    assert.ok(d.querySelector('.pm-accept-hero').textContent.includes(note));
    assert.match(byId('pm-accept-done-btn').textContent, /验收通过/);
    pm.closeSheet();
  }
  await pm.acceptDoneOnMatter(pm.getMatter(ids[0]));
  const matters = store.setting('projects-matters').value.matters;
  assert.equal(matters.find(m => m.id === ids[0]).status, 'done');
  assert.equal(matters.find(m => m.id === ids[1]).actionType, 'accept');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, ids[0]);
});

test('attention labels and actions agree in chat, the sidebar, matter details and the project drawer', async t => {
  const options = [{ title: '按原计划继续' }];
  const cases = [
    ['report', 'accept', { actionType: 'accept', options, verificationWorkRefs: [] }],
    ['manual', 'manual_accept', { shortSub: '等待处理', manualAcceptanceWorkRef: 'JW-sample-manual' }],
    ['dispatched', 'confirm', { shortSub: '等待处理' }],
    ['subtitle', 'manual_accept', { verificationWorkRefs: [] }],
    ['request', 'manual_accept', { verificationWorkRefs: [], shortSub: '', needAction: '请验收' }],
    ['clarify', 'clarify', { actionType: 'clarify', options }],
    ['decision', 'decide', { actionType: 'decide' }],
    ['options', 'decide', { options }],
    ['generic', 'confirm', { shortSub: '', verificationWorkRefs: [] }],
    ['question', 'clarify', { activeQuestionId: 'question' }],
    ['text-only', 'confirm', { workRefs: [], verificationWorkRefs: [] }],
    ['inquiry', 'confirm', { kind: 'inquiry' }],
  ];
  const labels = {
    accept: ['待你验收', '去验收 →', '验收 ›', '待验收', '团队报告「方案设计」· 待你验收'],
    clarify: ['待你澄清', '去澄清 →', '澄清 ›', '待澄清', '需要你澄清或回复'],
    decide: ['待你决定', '去决定 →', '去决定 ›', '待你决定', '需要你决定'],
    confirm: ['待你确认', '去确认 →', '去确认 ›', '待确认', '待你确认'],
  };
  const { w, d, pm, byId, row, anchor, hubRow, writes } = await openReviewPage(t,
    cases.map(([id, , fields]) => manualReview(id, fields)));
  for (const [id, kind] of cases) {
    const [status, cta, action, , title] = labels[kind === 'manual_accept' ? 'accept' : kind];
    const accept = kind === 'accept' || kind === 'manual_accept';
    assert.equal(pm.attentionKind(pm.getMatter(id)), kind, id);
    assert.equal(anchor(id).querySelector('.anchor-status').textContent, status, id);
    assert.equal(anchor(id).querySelector('.anchor-cta').textContent, cta, id);
    assert.equal(row(id).querySelector('.pm-row-cta').textContent, action, id);
    assert.equal(Boolean(anchor(id).querySelector('button.anchor-accept')), accept, id);
    assert.equal(Boolean(row(id).querySelector('button.pm-row-accept')), accept, id);
    row(id).querySelector('.pm-row-cta').click();
    assert.equal(d.querySelector('.pm-accept-label, .pm-decision-label').textContent, title, id);
    assert.equal(Boolean(byId('pm-accept-done-btn')), accept, id);
    if (accept) {
      assert.equal(byId('pm-accept-done-btn').textContent, '验收通过，事项完成');
      assert.equal(byId('pm-accept-next-btn').textContent, '通过，进入「交互 Demo」');
      assert.equal(byId('pm-reject-btn').textContent, '退回修改');
      assert.match(d.querySelector('.pm-accept-checks').textContent, /暂未生成自动实测记录.*亲自核对实际效果/);
    }
    pm.closeSheet();
  }
  w.projectHubUI.enter('#projects/p/sample');
  for (const [id, kind] of cases) {
    if (id === 'inquiry') continue; // Inquiries are excluded from the project roadmap.
    const [, , action, pill, title] = labels[kind === 'manual_accept' ? 'accept' : kind];
    assert.equal(hubRow(id).querySelector('.ph-pill').textContent, pill, id);
    const open = hubRow(id).querySelector('button');
    assert.equal(open.textContent, action, id);
    open.click();
    assert.equal(d.querySelector('.ph-decision-title').textContent, title, id);
    const accept = kind === 'accept' || kind === 'manual_accept';
    assert.equal(Boolean(byId('pm-accept-done-btn')), accept, id);
    if (accept) {
      assert.ok(byId('pm-accept-done-btn').matches('.ph-decision-actions .emerald'));
      assert.deepEqual([...d.querySelectorAll('.ph-decision-actions button')].map(b => b.textContent),
        ['验收通过，事项完成', '通过，进入「交互 Demo」', '退回修改']);
      assert.match(d.querySelector('.ph-accept-checks').textContent, /暂未生成自动实测记录.*亲自核对实际效果/);
    }
    byId('ph-close-drawer').click();
  }
  assert.deepEqual(writes, []);
});

test('one click in chat, sidebar or project drawer commits exactly one acceptance and leaves the draft alone', async t => {
  const ids = ['chat', 'sidebar', 'drawer', 'reported'];
  const { w, d, pm, byId, row, anchor, hubRow, store, writes, notices } = await openReviewPage(t,
    ids.map(id => manualReview(id, id === 'reported' ? { actionType: 'accept', verificationWorkRefs: [] } : {})));
  const api = w.jarvis.api;
  let pending;
  w.jarvis.api = async (...args) => {
    if (args[1] === 'POST') await pending.promise;
    return api(...args);
  };
  byId('input').value = '另一件事的草稿';
  for (const id of ids) {
    const inHub = id === 'drawer';
    if (inHub) {
      w.history.replaceState(null, '', '#projects/p/sample');
      w.projectHubUI.enter(w.location.hash);
      hubRow(id).click();
    }
    const button = inHub ? byId('pm-accept-done-btn') : id === 'sidebar'
      ? row(id).querySelector('.pm-row-accept') : anchor(id).querySelector('.anchor-accept');
    if (!inHub) {
      assert.equal(button.textContent, '验收通过');
      assert.ok(button.getAttribute('aria-label').includes(pm.getMatter(id).title));
    }
    const revision = pm.getState().revision;
    pending = Promise.withResolvers();
    button.focus();
    button.click();
    button.click();
    anchor(id).querySelector('.anchor-accept').click();
    assert.ok(pm.isSaving());
    assert.equal(pm.isSheetOpen(), false);
    assert.ok(row(id).querySelector('.pm-row-accept').disabled);
    if (id !== 'sidebar') assert.ok(button.disabled);
    pending.resolve();
    await until(() => !pm.isSaving(), 'one acceptance saved');
    assert.equal(writes.length, ids.indexOf(id) + 1);
    const { requestId, ...request } = writes.at(-1);
    assert.ok(requestId);
    assert.deepEqual(request, { method: 'POST', path: '/api/matters/' + id + '/review',
      decision: 'accept_done', workRef: 'JW-sample-' + id, revision });
    assert.equal((await readProjectsMattersView(store)).matters.find(m => m.id === id).status, 'done');
    assert.equal(anchor(id).querySelector('.anchor-status').textContent, '已完成');
    assert.equal(anchor(id).querySelector('.anchor-accept'), null);
    assert.equal(row(id).querySelector('.pm-row-accept'), null);
    assert.match(byId(inHub ? 'ph-toast-host' : 'pm-toast').textContent, /验收通过.*已完成/);
    assert.equal(byId('input').value, '另一件事的草稿');
    assert.equal(pm.isSheetOpen(), false);
    if (inHub) {
      assert.equal(byId('ph-dr-status').value, 'done');
      w.projectHubUI.leave();
      w.history.replaceState(null, '', '/');
    }
  }
  assert.deepEqual(notices, []);
});

test('manual acceptance keeps focus on refresh, reports unmet dependencies and conflicts, and supports keyboard retry', async t => {
  const { w, d, pm, byId, row, anchor, store, writes } = await openReviewPage(t, [
    manualReview('check', { depIds: ['before'] }), { id: 'before', title: '先完成的步骤', status: 'active' },
  ]);
  const accept = () => row('check').querySelector('.pm-row-accept');
  const cta = anchor('check').querySelector('.anchor-cta');
  accept().focus();
  await pm.refresh();
  assert.equal(d.activeElement, accept());
  accept().click();
  await until(() => !pm.isSaving(), 'dependency rejection');
  assert.match(byId('pm-toast').textContent, /需先完成前置.*先完成的步骤/);
  assert.equal(d.activeElement, accept());
  assert.equal(pm.getMatter('check').status, 'attention');
  await mutateMatter(store, { revision: pm.getState().revision, id: 'before', action: 'mark_done' });
  anchor('check').querySelector('.anchor-accept').click();
  await until(() => byId('pm-toast').textContent.includes('已同步最新版本'), 'stale acceptance rejected');
  assert.equal(pm.getMatter('check').status, 'attention');
  assert.equal(anchor('check').querySelector('.anchor-accept').disabled, false);
  cta.click();
  assert.ok(pm.isSheetOpen());
  pm.closeSheet();
  assert.equal(d.activeElement, cta);
  row('check').querySelector('.pm-row-main').click();
  assert.match(d.querySelector('.pm-kbd-guide').textContent, /验收通过/);
  assert.ok(pressKey(w, 'Enter', { metaKey: true }));
  await until(() => !pm.isSaving(), 'manual acceptance via keyboard');
  assert.equal(pm.getMatter('check').status, 'done');
  assert.deepEqual(writes.map(write => write.decision), ['accept_done', 'accept_done', 'accept_done']);
});

test('a dispatch acknowledgement cannot enable chat or sidebar acceptance through an assistant summary', async t => {
  const conversationId = 'sample-session';
  const cases = [['message', {}], ['result', { actionType: 'accept' }]];
  const { store, pm, anchor, row, writes } = await openReviewPage(t, cases.map(([kind]) => ({
    id: 'sample-' + kind, title: '核对目录', status: 'active', activeWorkRef: 'JW-' + kind, workRefs: ['JW-' + kind], conversationId,
  })));
  for (const [kind, fields] of cases) {
    const id = 'sample-' + kind, workRef = 'JW-' + kind;
    const directive = { op: 'upsert', matterId: id, status: 'attention', shortSub: '待你验收', ...fields };
    extractAndApplyMatterUpdate(store, {
      kind: 'background', conversationId, workRefs: [workRef],
      turn: { assistant: ['```jarvis-matter', JSON.stringify(directive), '```'].join('\n') },
      deliveryEvents: [{ kind, workRef, conversationId, text: '已接单' }],
    });
    await pm.refresh();
    assert.equal(anchor(id).querySelector('.anchor-accept'), null, kind);
    assert.equal(row(id).querySelector('.pm-row-accept'), null, kind);
  }
  assert.deepEqual(writes, []);
});

test('a delivery with a generic summary enables manual review until the same assignment reports a failure', async t => {
  const id = 'sample-delivery', workRef = 'JW-sample-delivery', conversationId = 'sample-session';
  // The assignment failed but its work is still open for a reply.
  let status = 'running';
  const { store, pm, anchor, row, writes } = await openReviewPage(t, [
    { id, title: '核对日期', status: 'active', activeWorkRef: workRef, workRefs: [workRef], conversationId },
  ], ref => ({ workRef: ref, status, canSubmit: true }));
  const deliver = async (kind, text, assistant = '') => {
    status = kind === 'failure' ? { stage: 'person', action: 'failed' } : 'completed';
    extractAndApplyMatterUpdate(store, {
      kind: 'background', conversationId, workRefs: [workRef], turn: { assistant },
      deliveryEvents: [{ kind, workRef, conversationId, text }],
    });
    await pm.refresh();
  };
  await deliver('result', '结果已交付，请核对日期后验收', [
    '```jarvis-matter', JSON.stringify({ op: 'upsert', matterId: id, status: 'attention',
      shortSub: '等待处理', needAction: '等待处理' }), '```',
  ].join('\n'));
  assert.equal(pm.attentionKind(pm.getMatter(id)), 'manual_accept');
  const chat = anchor(id).querySelector('.anchor-accept');
  const sidebar = row(id).querySelector('.pm-row-accept');
  assert.ok(chat && sidebar);
  await deliver('failure', '核对失败，等待修复');
  assert.equal(pm.attentionKind(pm.getMatter(id)), 'clarify');
  assert.equal(anchor(id).querySelector('.anchor-accept'), null);
  assert.equal(row(id).querySelector('.pm-row-accept'), null);
  chat.click();
  sidebar.click();
  assert.deepEqual(writes, []);
});

test('a review refresh updates the focused chat button, then removes it if a question replaces acceptance', async t => {
  const { w, d, pm, anchor, row, store, writes } = await openReviewPage(t, [manualReview('change')]);
  const bar = anchor('change');
  const accept = bar.querySelector('.anchor-accept');
  const rowButton = row('change').querySelector('.pm-row-accept');
  assert.equal(w.getComputedStyle(rowButton.parentElement).display, 'grid');
  assert.equal(w.getComputedStyle(accept.parentElement).flexWrap, 'wrap');
  assert.equal(w.getComputedStyle(bar).height, 'auto');
  accept.focus();
  await mutateMatter(store, { revision: pm.getState().revision, action: 'update', id: 'change', title: '更新后的入口' });
  await pm.refresh();
  assert.equal(d.activeElement, accept);
  assert.match(accept.getAttribute('aria-label'), /更新后的入口/);
  const snapshot = store.setting('projects-matters');
  snapshot.value.matters[0].activeQuestionId = 'follow-up';
  store.save('projects-matters', snapshot.revision, snapshot.value);
  await pm.refresh();
  assert.equal(d.activeElement, bar.querySelector('.anchor-cta'));
  assert.equal(bar.querySelector('.anchor-status').textContent, '待你澄清');
  assert.equal(bar.querySelector('.anchor-accept'), null);
  assert.equal(row('change').querySelector('.pm-row-accept'), null);
  accept.click();
  rowButton.click();
  assert.deepEqual(writes, []);
});

test('project acceptance reloads the changed record after a conflict and protects local edits', async t => {
  const { w, byId, pm, hubRow, store, writes } = await openReviewPage(t, [manualReview('clean'), manualReview('edited')]);
  w.history.replaceState(null, '', '#projects/p/sample');
  w.projectHubUI.enter(w.location.hash);
  for (const id of ['clean', 'edited']) {
    hubRow(id).click();
    if (id === 'edited') {
      byId('ph-dr-title').value = '本地草稿';
      byId('ph-dr-title').dispatchEvent(new w.Event('input'));
    }
    await mutateMatter(store, { revision: pm.getState().revision, action: 'update', id, title: '新版入口' });
    const previousWrites = writes.length;
    const revision = store.setting('projects-matters').revision;
    byId('pm-accept-done-btn').click();
    await until(() => pm.getState().revision === revision && !pm.isSaving(), 'new snapshot shown after conflict');
    assert.equal(pm.getMatter(id).status, 'attention');
    assert.equal(byId('ph-dr-title').value, id === 'edited' ? '本地草稿' : '新版入口');
    assert.equal(writes.length, previousWrites + 1);
    byId('pm-accept-done-btn').click();
    await until(() => !pm.isSaving(), 'review after conflict');
    assert.equal(pm.getMatter(id).status, id === 'edited' ? 'attention' : 'done');
    assert.equal(writes.length, previousWrites + (id === 'edited' ? 1 : 2));
    if (id === 'edited') assert.equal(byId('ph-dr-title').value, '本地草稿');
    byId('ph-close-drawer').click();
  }
});

test('UX03: a background insert or deletion keeps the visible matter, horizontal position and exact row control', async t => {
  const matters = Array.from({ length: 8 }, (_, i) => ({
    id: 'item-' + i, title: '事项 ' + i, status: 'active', priority: 8 - i,
  }));
  const { w, d, row, store, pm, byId } = await openLifecyclePage(t, matters);
  const list = () => d.querySelector('.pm-side-scroll');
  const strip = () => d.querySelector('.pm-project-tabs-scroll');
  // JSDOM has no layout. Derive row positions from the rendered order and actual scroll offset.
  const proto = w.HTMLElement.prototype, measure = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function () {
    if (this.matches('.pm-side-scroll')) return { top: 100, bottom: 250 };
    if (!this.matches('.pm-matter-row')) return measure.call(this);
    const top = 100 + [...list().querySelectorAll('.pm-matter-row')].indexOf(this) * 50 - list().scrollTop;
    return { top, bottom: top + 46 };
  };
  const update = async items => {
    const current = store.setting('projects-matters');
    const saved = store.save('projects-matters', current.revision, { ...current.value, matters: items });
    d.dispatchEvent(new w.Event('jarvis:turn-completed'));
    await until(() => !pm.getState().loading && pm.getState().revision === saved.revision, 'background update');
    assert.equal(strip().scrollLeft, 63);
  };
  strip().scrollLeft = 63;
  list().scrollTop = 65;
  const main = row('item-2').querySelector('.pm-row-main');
  main.focus();
  const before = row('item-2').getBoundingClientRect().top;
  const added = { id: 'added', title: '新增事项', status: 'attention' };
  await update([added, ...matters]);
  assert.equal(main.isConnected, false);
  assert.equal(d.activeElement, row('item-2').querySelector('.pm-row-main'));
  assert.equal(row('item-2').getBoundingClientRect().top, before);
  assert.equal(list().scrollTop, 115);
  row('item-2').querySelector('.pm-row-more-btn').focus();
  await update(matters);
  assert.equal(list().scrollTop, 65);
  assert.equal(d.activeElement, row('item-2').querySelector('.pm-row-more-btn'));
  const neighbour = row('item-3').getBoundingClientRect().top;
  await update(matters.filter(m => m.id !== 'item-2'));
  assert.equal(d.activeElement, list());
  assert.equal(row('item-3').getBoundingClientRect().top, neighbour);
  byId('input').focus();
  await update([added, ...matters]);
  assert.equal(d.activeElement, byId('input'), 'a background read must not take focus from chat');
});

test('UX03: a focused menu follows its matter across groups and returns to the list if the matter disappears', async t => {
  const { d, store, pm, row, writes } = await openLifecyclePage(t, [
    { id: 'moving', title: '核对计划', status: 'active' }, { id: 'stay', title: '准备资料', status: 'active' },
  ]);
  row('moving').querySelector('.pm-row-more-btn').click();
  d.querySelector('[data-menu-action="assign"]').focus();
  await mutateMatter(store, { action: 'pause', id: 'moving', revision: pm.getState().revision });
  await pm.refresh();
  assert.equal(row('moving').closest('details').open, true);
  assert.equal(d.activeElement, row('moving').querySelector('[data-menu-action="assign"]'));
  await mutateMatter(store, { action: 'delete', id: 'moving', revision: pm.getState().revision });
  await pm.refresh();
  assert.equal(row('moving'), null);
  assert.equal(d.querySelector('.pm-menu'), null);
  assert.equal(d.activeElement, d.querySelector('.pm-side-scroll'));
  assert.deepEqual(writes, []);
});

test('UX03: tab keys move only as far as needed, arrows scroll without selecting and resize removes overflow', async t => {
  const { w, d, store, pm, byId } = await openLifecyclePage(t, []);
  const projects = ['a', 'b', 'c', 'd'].map(id => ({ id, name: '项目 ' + id }));
  store.save('projects-matters', pm.getState().revision, { projects, matters: [], trash: [] });
  const strip = () => d.querySelector('.pm-project-tabs-scroll');
  const tab = key => d.querySelector(`[data-project-tab="${key}"]`);
  const prev = () => d.querySelector('[aria-label="查看前面的项目"]');
  const next = () => d.querySelector('[aria-label="查看后面的项目"]');
  let width = 160;
  const proto = w.HTMLElement.prototype, measure = proto.getBoundingClientRect;
  Object.defineProperties(proto, {
    clientWidth: { get() { return this.matches('.pm-project-tabs-scroll') ? width : 0; } },
    scrollWidth: { get() { return this.matches('.pm-project-tabs-scroll') ? 80 * this.children.length : 0; } },
  });
  proto.getBoundingClientRect = function () {
    if (this === strip()) return { left: 20, right: 20 + width };
    if (!this.hasAttribute('data-project-tab')) return measure.call(this);
    const left = 20 + 80 * [...strip().children].indexOf(this) - strip().scrollLeft;
    return { left, right: left + 80 };
  };
  const contexts = [];
  w.jarvis.contextTags = { setProjectContext: project => contexts.push(project?.id || 'all') };
  await pm.refresh();
  assert.equal(strip().getAttribute('role'), 'tablist');
  assert.equal(prev().hidden || next().hidden, false);
  assert.equal(prev().getAttribute('aria-disabled'), 'true');
  assert.equal(tab('all').getAttribute('aria-selected'), 'true');
  tab('all').focus();
  for (const [key, selected, offset] of [
    ['ArrowRight', 'a', 0], ['ArrowRight', 'b', 80], ['ArrowLeft', 'a', 80],
    ['Home', 'all', 0], ['End', 'd', 240], ['ArrowRight', 'all', 0], ['ArrowLeft', 'd', 240],
  ]) {
    assert.ok(pressKey(w, key));
    assert.equal(d.activeElement, tab(selected));
    assert.equal(contexts.at(-1), selected);
    assert.equal(strip().scrollLeft, offset);
    for (const item of strip().children) {
      assert.equal(item.getAttribute('role'), 'tab');
      assert.equal(item.getAttribute('aria-selected'), String(item === tab(selected)));
      assert.equal(item.tabIndex, item === tab(selected) ? 0 : -1);
    }
  }
  assert.equal(next().getAttribute('aria-disabled'), 'true');
  prev().click();
  const left = strip().scrollLeft;
  assert.ok(left > 0 && left < 240);
  await pm.refresh({ force: true });
  assert.equal(strip().scrollLeft, left, 'refresh must not auto-centre a manually scrolled strip');
  assert.equal(d.activeElement, tab('d'));
  next().focus();
  next().click();
  assert.ok(strip().scrollLeft > left);
  assert.equal(tab('d').getAttribute('aria-selected'), 'true');
  width = 500;
  w.dispatchEvent(new w.Event('resize'));
  assert.ok(prev().hidden && next().hidden);
  assert.equal(d.activeElement, tab('d'));
  const filter = () => byId('pm-only-attention-btn');
  assert.equal(filter().getAttribute('aria-pressed'), 'false');
  filter().focus();
  filter().click();
  await pm.refresh();
  assert.equal(d.activeElement, filter());
  assert.equal(filter().getAttribute('aria-pressed'), 'true');
  filter().click();
  assert.equal(filter().getAttribute('aria-pressed'), 'false');
  byId('pm-refresh-btn').focus();
  await pm.refresh();
  assert.equal(d.activeElement, byId('pm-refresh-btn'));
});

test('UX03: project navigation leaves composition keys to the input method', async t => {
  const { w, d, byId } = await openLifecyclePage(t, [{ id: 'plan', title: '核对安排', status: 'active' }]);
  const all = byId('pm-project-tab-all');
  all.focus();
  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
      assert.equal(pressKey(w, key, composing), false, key);
      assert.equal(d.activeElement, all);
      assert.equal(all.getAttribute('aria-selected'), 'true');
    }
  }
  assert.ok(pressKey(w, 'End'));
  assert.equal(d.activeElement, byId('pm-project-tab-unassigned'));
});

test('UX03: a delayed project creation selects the project without interrupting chat input', async t => {
  const { w, d, pm, byId } = await openLifecyclePage(t, []);
  const held = holdCommittedReply(w);
  byId('pm-add-project-btn').click();
  const name = byId('pm-new-proj-name');
  name.focus();
  name.value = '春季计划';
  name.dispatchEvent(new w.Event('input', { bubbles: true }));
  byId('pm-create-project-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  const saved = await held.committed;
  const input = byId('input');
  input.focus();
  input.value = '还在写的消息';
  input.setSelectionRange(1, 4);
  held.release();
  await until(() => !pm.isSaving() && !byId('pm-create-project-form'), 'project created');
  assert.equal(d.querySelector('[data-project-tab][aria-selected="true"]').dataset.projectTab, saved.projects[0].id);
  assert.equal(d.activeElement, input);
  assert.equal(input.value, '还在写的消息');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 4]);

  byId('pm-add-project-btn').click();
  byId('pm-new-proj-name').focus();
  byId('pm-new-proj-name').value = '夏季计划';
  byId('pm-create-project-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => !pm.isSaving() && !byId('pm-create-project-form'), 'second project created');
  assert.equal(d.activeElement, d.querySelector('[data-project-tab][aria-selected="true"]'));
  assert.equal(d.activeElement.textContent, '夏季计划');
});

test('UX04: a deleted matter closes silently without moving focus out of another control', async t => {
  const { d, pm, row, store, byId } = await openLifecyclePage(t, [
    { id: 'first', title: '核对计划', status: 'active' },
    { id: 'second', title: '整理记录', status: 'active' },
  ]);
  for (const id of ['first', 'second']) {
    row(id).querySelector('.pm-row-main').click();
    assert.ok(byId('pm-sheet-overlay').contains(d.activeElement));
    await mutateMatter(store, { action: 'delete', id, revision: pm.getState().revision });
    if (id === 'first') byId('settings-open').focus();
    await pm.refresh({ force: true });
    assert.equal(pm.isSheetOpen(), false);
    assert.equal(row(id), null);
    assert.equal(d.activeElement, id === 'first' ? byId('settings-open') : d.querySelector('.pm-side-scroll'));
  }
});

test('UX04: row and menu openers survive refresh, next matter and layered Escape through the sidebar', async t => {
  const { w, d, pm, byId, row, menuItem, writes } = await openLifecyclePage(t, [
    { id: 'first', title: '核对需求', status: 'attention' },
    { id: 'next', title: '核对进度', status: 'attention' },
  ]);
  const main = () => row('first').querySelector('button.pm-row-main');
  const trigger = main();
  trigger.click();
  byId('pm-sheet-close-btn').click();
  assert.equal(d.activeElement, trigger);
  row('first').querySelector('.pm-row-more-btn').click();
  menuItem('查看详情').click();
  byId('pm-sheet-back-btn').click();
  assert.equal(d.activeElement, row('first').querySelector('.pm-row-more-btn'));
  main().click();
  byId('pm-sheet-next-btn').click();
  assert.equal(d.querySelector('.pm-sheet-title').textContent, '核对进度');
  await pm.refresh();
  byId('pm-sheet-edit-btn').click();
  byId('pm-edit-title').focus();
  byId('pm-sheet-more-btn').click();
  assert.equal(d.activeElement, d.querySelector('.pm-menu-item'));
  const escape = () => assert.ok(pressKey(w, 'Escape'));
  escape();
  assert.equal(d.querySelector('.pm-menu'), null);
  assert.ok(byId('pm-edit-title'));
  assert.equal(d.activeElement, byId('pm-sheet-more-btn'));
  escape();
  assert.equal(byId('pm-edit-title'), null);
  assert.equal(d.activeElement, byId('pm-sheet-edit-btn'));
  assert.ok(pm.isSheetOpen());
  escape();
  assert.equal(pm.isSheetOpen(), false);
  assert.equal(d.activeElement, main());
  assert.ok(w.jarvisLayout.isOpen());
  escape();
  assert.equal(w.jarvisLayout.isOpen(), false);
  assert.equal(d.activeElement, byId('context-toggle'));
  assert.deepEqual(writes, []);
});

test('UX04: Tab loops through available sheet controls in both directions and excludes collapsed or hidden controls', async t => {
  const { w, d, pm, row, byId } = await openLifecyclePage(t, [{ id: 'item', title: '整理计划', status: 'active' }]);
  row('item').click();
  const first = byId('pm-sheet-back-btn');
  const last = d.querySelector('.pm-audit-summary');
  const sheet = d.querySelector('.pm-matter-sheet');
  assert.equal(d.activeElement, first);
  const tab = (shiftKey = false) => {
    assert.ok(pressKey(w, 'Tab', { shiftKey }));
    assert.ok(sheet.contains(d.activeElement));
  };
  const closedLink = d.createElement('a');
  closedLink.href = '#file';
  d.querySelector('.pm-audit-body').append(closedLink);
  for (const field of ['hidden', 'disabled', 'tabIndex']) {
    const skip = d.createElement('button');
    skip[field] = field === 'tabIndex' ? -1 : true;
    sheet.append(skip);
  }
  const hiddenGroup = d.createElement('div');
  hiddenGroup.style.display = 'none';
  hiddenGroup.append(d.createElement('button'));
  sheet.append(hiddenGroup);
  tab(true);
  assert.equal(d.activeElement, last);
  tab();
  assert.equal(d.activeElement, first);
  tab();
  assert.equal(d.activeElement, byId('pm-sheet-proj-btn'));
  byId('input').focus();
  assert.equal(d.activeElement, byId('pm-sheet-proj-btn'), 'finishing a chat cannot take focus');
  tab(true);
  assert.equal(d.activeElement, first);
  d.querySelector('.pm-audit-drawer').open = true;
  tab(true);
  assert.equal(d.activeElement, closedLink);
  tab();
  assert.equal(d.activeElement, first);
  byId('pm-sheet-edit-btn').focus();
  await pm.refresh();
  assert.equal(d.activeElement, byId('pm-sheet-edit-btn'));
  byId('pm-sheet-edit-btn').click();
  byId('pm-edit-title').focus();
  assert.ok(pressKey(w, 'Tab'));
  assert.equal(d.activeElement, byId('pm-edit-criteria'));
  assert.ok(pressKey(w, 'Tab', { shiftKey: true }));
  assert.equal(d.activeElement, byId('pm-edit-title'));
});

test('UX04: digit selection moves focus so plain Enter submits only the newly selected option', async t => {
  const { w, d, row, pm, writes } = await openLifecyclePage(t, [
    { id: 'decide', title: '选择计划', status: 'attention', actionType: 'decide',
      options: [{ id: 'one', title: '今天' }, { id: 'two', title: '明天' }] },
  ]);
  row('decide').click();
  d.querySelector('[data-option-id="one"]').focus();
  assert.ok(pressKey(w, '2'));
  const focused = d.activeElement;
  assert.equal(d.querySelector('.pm-option-row.is-selected button').dataset.optionId, 'two');
  // JSDOM leaves the browser's default Enter activation to the test.
  if (!pressKey(w, 'Enter')) focused.click();
  await until(() => !pm.isSaving(), 'selected option saved');
  assert.deepEqual(writes.map(write => write.optionId), ['two']);
  assert.equal(focused.dataset.optionId, 'two');
});

async function openDecisionPage(t, initialOptions) {
  const one = { id: 'one', title: '今天' }, two = { id: 'two', title: '明天' };
  const three = { id: 'three', title: '后天', recommended: true };
  const matter = { id: 'decide', title: '选择日期', status: 'attention', actionType: 'decide', options: initialOptions ?? [one, two] };
  const ui = await openLifecyclePage(t, [matter]);
  const { w, d, pm, store, row } = ui;
  row(matter.id).click();
  const update = async options => {
    const saved = store.save('projects-matters', pm.getState().revision,
      { projects: [], matters: [{ ...matter, options }], trash: [] });
    d.dispatchEvent(new w.Event('jarvis:turn-completed'));
    await until(() => !pm.getState().loading && pm.getState().revision === saved.revision, 'updated choices');
  };
  const checkSelection = id => {
    const selected = d.querySelectorAll('.pm-option-row.is-selected .pm-opt-confirm-btn');
    assert.equal(selected.length, 1);
    assert.equal(selected[0].dataset.optionId, id);
    assert.equal(d.activeElement, selected[0]);
  };
  return { ...ui, one, two, three, update, checkSelection };
}

for (const ctrlKey of [false, true]) {
  test(`UX04: refreshed options keep the selected ID and ${ctrlKey ? 'Ctrl+Enter' : 'Enter'} submits that choice`, async t => {
    const { w, d, pm, writes, one, two, three, update, checkSelection } = await openDecisionPage(t);
    assert.ok(pressKey(w, '2'));
    checkSelection('two');
    await update([one, two, three]);
    checkSelection('two');
    await update([three, one, { ...two, desc: '下午' }]);
    checkSelection('two');
    const focused = d.activeElement;
    const handled = pressKey(w, 'Enter', { ctrlKey });
    if (ctrlKey) assert.ok(handled);
    else if (!handled) focused.click();
    await until(() => !pm.isSaving(), 'refreshed choice saved');
    assert.deepEqual(writes.map(write => write.optionId), ['two']);
  });

  test(`UX04: ${ctrlKey ? 'Ctrl+Enter' : 'Enter'} follows B when inserting C shifts generated option IDs`, async t => {
    const a = { title: '今天' };
    const b = { title: '明天', replyText: '请安排在明天', desc: '下午' };
    const c = { title: '后天', replyText: '请安排在后天', desc: '上午', recommended: true };
    const { w, d, pm, writes, notices, update, checkSelection } = await openDecisionPage(t, [a, b]);
    assert.ok(pressKey(w, '2'));
    checkSelection('opt-2');
    await update([a, c, b]);
    checkSelection('opt-3');
    assert.equal(d.querySelector('.pm-option-row.is-selected .pm-opt-title').textContent, b.title);
    const focused = d.activeElement;
    const handled = pressKey(w, 'Enter', { ctrlKey });
    if (ctrlKey) assert.ok(handled);
    else if (!handled) focused.click();
    await until(() => !pm.isSaving() && notices.length, 'moved choice submitted');
    assert.deepEqual(writes.map(write => write.optionId), ['opt-3']);
    assert.deepEqual(notices.map(notice => notice.text), [b.replyText]);
  });
}

test('UX04: reused IDs and duplicate titles follow the original reply and description, then fall back safely', async t => {
  const first = { id: 'first', title: '今天' };
  const choice = { id: 'second', title: '明天', replyText: '请安排在明天', desc: '下午' };
  const { w, update, checkSelection, writes } = await openDecisionPage(t, [first, choice]);
  pressKey(w, '2');
  const moved = { ...choice, id: 'third' };
  await update([first, { ...choice, replyText: '请改到后天' }, moved]);
  checkSelection('third');
  await update([first, { ...moved, desc: '上午' }, { ...choice, id: 'fourth' }]);
  checkSelection('fourth');
  await update([first, { ...choice, id: 'fourth', replyText: '请改到后天' }, { ...moved, title: '下周', recommended: true }]);
  checkSelection('third');
  await update([{ title: '今天' }, { title: '明天' }]);
  checkSelection('opt-1');
  pressKey(w, '2');
  await update([{ title: '今天' }, { title: '后天' }]);
  checkSelection('opt-1');
  assert.deepEqual(writes, []);
});

test('UX04: refreshed options move focus to the recommended or first choice only when the selection disappears', async t => {
  const { w, d, byId, writes, one, two, three, update, checkSelection } = await openDecisionPage(t);
  pressKey(w, '2');
  await update([one, three]);
  checkSelection('three');
  await update([two, one]);
  checkSelection('two');
  byId('pm-sheet-more-btn').focus();
  await update([one]);
  assert.equal(d.activeElement, byId('pm-sheet-more-btn'));
  d.querySelector('[data-option-id="one"]').focus();
  await update([]);
  assert.equal(d.activeElement, byId('pm-sheet-back-btn'));
  assert.equal(d.querySelector('.pm-option-row.is-selected'), null);
  assert.equal(pressKey(w, 'Enter', { ctrlKey: true }), false);
  assert.deepEqual(writes, []);
});

test('UX04: disabled or missing option controls cannot change selection or submit a decision', async t => {
  const { w, d, writes, checkSelection } = await openDecisionPage(t);
  const errors = [];
  w.addEventListener('error', event => { errors.push(event.message); event.preventDefault(); });
  const first = d.querySelector('[data-option-id="one"]');
  const second = d.querySelector('[data-option-id="two"]');
  const row = second.closest('.pm-option-row');
  first.focus();
  second.disabled = true;
  pressKey(w, '2');
  row.click();
  checkSelection('one');
  second.remove();
  pressKey(w, '2');
  row.click();
  checkSelection('one');
  first.disabled = true;
  d.getElementById('pm-sheet-back-btn').focus();
  pressKey(w, 'Enter', { ctrlKey: true });
  first.remove();
  pressKey(w, 'Enter', { ctrlKey: true });
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
});

test('UX04: hints match the platform and action, while composition, text editing and menus block quick decisions', async t => {
  const { w, d, byId, row, pm, writes } = await openLifecyclePage(t, [
    { id: 'decide', title: '选择计划', status: 'attention', actionType: 'decide',
      options: [{ id: 'one', title: '今天' }, { id: 'two', title: '明天' }] },
    { id: 'accept', title: '核对结果', status: 'attention', actionType: 'accept' },
    { id: 'ask', title: '补充需求', status: 'attention', actionType: 'clarify' },
  ]);
  const hint = () => d.querySelector('.pm-kbd-guide')?.textContent || '';
  const selected = () => d.querySelector('.pm-option-row.is-selected')?.dataset.optionIdx;
  Object.defineProperty(w.navigator, 'platform', { value: 'MacIntel', configurable: true });
  row('decide').click();
  assert.match(hint(), /按数字键选择.*⌘\+Enter/);
  const blocked = (extra = {}) => {
    pressKey(w, '2', extra);
    pressKey(w, 'Enter', { ctrlKey: true, ...extra });
    pressKey(w, 'Enter', { metaKey: true, ...extra });
    assert.equal(selected(), '0');
    assert.deepEqual(writes, []);
  };
  blocked({ isComposing: true });
  blocked({ keyCode: 229 });
  pressKey(w, 'Escape', { isComposing: true });
  assert.ok(pm.isSheetOpen());
  const editor = d.createElement('textarea');
  d.querySelector('.pm-sheet-body').append(editor);
  editor.focus();
  blocked();
  byId('pm-sheet-edit-btn').click();
  byId('pm-edit-title').focus();
  blocked();
  pressKey(w, 'Escape');
  byId('pm-sheet-more-btn').click();
  blocked();
  pressKey(w, 'Escape');
  byId('conversation-menu').open = true;
  blocked();
  pressKey(w, 'Escape');
  assert.ok(pm.isSheetOpen());
  assert.ok(pressKey(w, '2'));
  assert.equal(selected(), '1');
  await pm.refresh();
  assert.equal(d.activeElement, d.querySelector('.pm-option-row.is-selected [data-option-id="two"]'));
  assert.ok(pressKey(w, 'Enter', { metaKey: true }));
  await until(() => !pm.isSaving(), 'choice saved');
  assert.equal(writes[0].optionId, 'two');
  pm.closeSheet();
  Object.defineProperty(w.navigator, 'platform', { value: 'Linux' });
  row('ask').click();
  assert.equal(hint(), '');
  pressKey(w, 'Enter', { ctrlKey: true });
  assert.equal(writes.length, 1);
  pm.closeSheet();
  row('accept').click();
  assert.match(hint(), /Ctrl\+Enter/);
  assert.doesNotMatch(hint(), /按数字键选择/);
  assert.ok(pressKey(w, 'Enter', { ctrlKey: true }));
  await until(() => !pm.isSaving(), 'acceptance saved');
  assert.deepEqual(writes.map(write => [write.path, write.decision]), [
    ['/api/matters/decide/answer', undefined], ['/api/matters/accept/review', 'accept_done'],
  ]);
});

test('rework is sent and displayed verbatim after typing, editing the colon or clearing the work selection', async t => {
  const prefixes = ['退回修改：', '退回修改:', '打回修改：', '打回修改:'];
  const matters = prefixes.map((_, i) => ({
    id: 'review-' + i, title: '核对提醒 ' + i, status: 'attention', actionType: 'accept',
    activeWorkRef: 'JW-' + i, workRefs: ['JW-' + i], involvement: i === 0 ? 'auto' : 'deep',
  }));
  const { w, d, byId, pm, store } = await openLifecyclePage(t, matters);
  const api = w.jarvis.api;
  Object.assign(w.jarvis, {
    ready: Promise.resolve(), url: path => path,
    state: { contextTags: true, projectsMatters: true, csrf: 'test', turns: [], model: { value: { endpoint: 'test' } } },
    api: async (path, ...args) => {
      if (path === '/api/context-tags') return readContextTagsView(store);
      if (path === '/api/state') return w.jarvis.state;
      if (path === '/api/rsi/suggestions') return { suggestions: [] };
      return api(path, ...args);
    },
  });
  w.assistantIdentity = { name: '贾维斯' };
  w.TextDecoder = TextDecoder;
  const sent = [];
  w.fetch = async (url, options) => {
    assert.equal(url, '/api/chat');
    const payload = JSON.parse(options.body);
    sent.push(payload);
    const { contextTags } = resolveContextTagsSnapshotSync(store, payload.contextTagIds);
    const turn = { ...payload, contextTags, user: payload.text, assistant: '收到', status: 'complete' };
    extractAndApplyMatterUpdate(store, { kind: 'user', userText: turn.user, turn, contextTags });
    w.jarvis.state.turns.push(turn);
    return new Response(JSON.stringify({ type: 'done', turn }) + '\n');
  };
  for (const name of ['context-tags', 'chat']) await w.eval(readFileSync(new URL(name + '.js', root), 'utf8'));
  const type = value => {
    byId('input').value = value;
    byId('input').dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  for (const [index, prefix] of prefixes.entries()) {
    const { id, activeWorkRef } = matters[index];
    pm.openMatter(id);
    byId('pm-reject-btn').click();
    assert.equal(byId('pm-direct-response').getAttribute('aria-label'), '修改要求');
    assert.equal(byId('input').value, '');
    // Users can also type a rework request directly in the conversation.
    pm.openInMainChatWithTag(pm.getMatter(id), '退回修改：');
    assert.equal(byId('input').value, '退回修改：');
    const [tag] = w.jarvis.contextTags.getSelectedSnapshot();
    assert.equal(tag.id, 'matter:' + id);
    assert.ok(tag.contextText.includes(index === 0 ? '协作方式：自动推进待确认' : '协作方式：重要节点问我'));
    if (index !== 0) {
      type('');
      d.querySelector('.reply-context button').click();
    }
    const text = prefix + '补充说明 ' + index;
    type(text);
    byId('composer').requestSubmit();
    await until(() => sent.length === index + 1 && byId('conversation-page').dataset.busy === 'false', 'rework persisted');
    assert.equal(sent[index].text, text);
    assert.equal(sent[index].selectedWorkRef, index === 0 ? activeWorkRef : undefined);
    assert.deepEqual(sent[index].contextTagIds, ['matter:' + id]);
    const saved = store.setting('projects-matters').value.matters.find(m => m.id === id);
    assert.equal(saved.status, 'active');
    assert.equal(saved.rework.reason, '补充说明 ' + index);
    assert.deepEqual([...d.querySelectorAll('#thread .message.user .bubble > p')].map(p => p.textContent), sent.map(p => p.text));
  }
});

test('Inquiry UI: external inquiries without work references stay on the workbench except plans and ideas', async t => {
  const { store, pm, row, byId, d } = await openLifecyclePage(t, []);
  store.save('projects-matters', pm.getState().revision, {
    projects: [{ id: 'ext', mode: 'external', name: '原外部项目' }, { id: 'ext2', mode: 'external', name: '另一外部项目' }],
    matters: ['active', 'attention', 'done', 'plan', 'idea'].map(status => ({
      id: status, kind: 'inquiry', projectId: 'ext', status, title: status, workRefs: [],
    })).concat({ id: 'task', kind: 'task', projectId: 'ext', status: 'active', title: '外部任务' }),
    trash: [],
  });
  await pm.refresh();
  for (const id of ['active', 'attention', 'done']) assert.ok(row(id)?.querySelector('.pm-mini-badge.inquiry'), id);
  for (const id of ['plan', 'idea', 'task']) assert.equal(row(id), null, id);
  row('active').click();
  byId('pm-sheet-proj-btn').click();
  assert.match(d.querySelector('.pm-inline-strip').textContent, /原外部项目/);
  assert.doesNotMatch(d.querySelector('.pm-inline-strip').textContent, /另一外部项目/);
});

test('Inquiry UI: a stale sheet assignment button rejects a newly external project without a PUT', async t => {
  const time = '2026-12-24T00:00:00.000Z';
  const { w, d, pm, store, byId, row, writes } = await openLifecyclePage(t, [
    { id: 'ask', kind: 'inquiry', title: '核实进度', status: 'active', createdAt: time, updatedAt: time },
  ]);
  await mutateProject(store, { action: 'create', revision: pm.getState().revision, id: 'dest', name: '目标项目' });
  await pm.refresh();
  const original = pm.getMatter('ask');
  row('ask').click();
  byId('pm-sheet-edit-btn').click();
  byId('pm-sheet-proj-btn').click();
  const strip = d.querySelector('.pm-inline-strip');
  const target = [...strip.querySelectorAll('button')].find(btn => btn.textContent === '目标项目');
  const title = byId('pm-edit-title');
  title.focus(); // Defer the sheet redraw while the project snapshot updates.
  title.value = '未保存的标题';
  title.dispatchEvent(new w.Event('input'));
  await mutateProject(store, { action: 'update', revision: pm.getState().revision, id: 'dest', mode: 'external' });
  await pm.refresh();
  assert.equal(pm.getProject('dest').mode, 'external');
  assert.deepEqual(pm.getMatter('ask'), original);
  assert.ok(target.isConnected);
  target.click();
  assert.deepEqual(writes, []);
  assert.equal(byId('pm-toast').hidden, false);
  assert.equal(byId('pm-toast').textContent, '这个项目已改为手动跟进。仅查询的事项需要 AI 协作，请选择其他项目。');
  assert.notEqual(d.querySelector('.pm-inline-strip'), strip);
  assert.doesNotMatch(d.querySelector('.pm-inline-strip').textContent, /目标项目/);
  assert.equal(byId('pm-edit-title').value, '未保存的标题');
});

test('Inquiry UI: workbench keeps inquiry attention separate from project navigation and caps long row badges', async t => {
  const { w, d, pm, store, byId, row } = await openLifecyclePage(t, [
    { id: 'ask', kind: 'inquiry', title: '等待确认', status: 'attention' },
    { id: 'blocked', kind: 'inquiry', title: '等待资料', status: 'blocked' },
  ]);
  const radar = byId('context-toggle').querySelector('.pm-toggle-badge');
  assert.equal(radar.hidden, false);
  assert.equal(radar.textContent, '1');
  assert.equal(byId('nav-projects-badge').hidden, true);
  assert.ok([...d.querySelectorAll('[data-projects-nav-badge]')].every(badge => badge.hidden));

  const current = store.setting('projects-matters');
  const project = { id: 'p', name: '很长的项目名称'.repeat(4) };
  store.save('projects-matters', current.revision, {
    ...current.value, projects: [project],
    matters: [...current.value.matters, { id: 'task', projectId: 'p', title: '正式事项', status: 'attention' }],
  });
  await pm.refresh();
  assert.equal(radar.textContent, '2');
  assert.equal(byId('nav-projects-badge').hidden, false);
  assert.equal(byId('nav-projects-badge').textContent, '1');
  const tag = row('task').querySelector('.pm-mini-badge');
  assert.equal(tag.textContent, project.name);
  const style = w.getComputedStyle(tag);
  assert.equal(style.maxWidth, '120px');
  assert.equal(style.overflow, 'hidden');
  assert.equal(style.textOverflow, 'ellipsis');
});

test('Matter lifecycle: blocked, paused, planned and ended sheets only offer valid transitions', async t => {
  const statuses = ['blocked', 'paused', 'attention', 'active', 'plan', 'idea', 'done', 'cancelled'];
  const { d, pm, byId, row, menuItem, footerButton, writes } = await openLifecyclePage(t,
    statuses.map(status => ({ id: status, title: status, status })));
  for (const status of statuses) {
    pm.openMatter(status);
    const pausable = ['blocked', 'attention', 'active', 'plan'].includes(status);
    const ended = ['done', 'cancelled'].includes(status);
    assert.equal(byId('pm-sheet-pause-btn')?.textContent, pausable ? '暂停' : undefined, status);
    assert.equal(byId('pm-sheet-resume-btn')?.textContent, status === 'paused' ? '恢复推进' : undefined, status);
    assert.equal(byId('pm-sheet-reopen-btn')?.textContent, ended ? '重新打开' : undefined, status);
    if (status === 'blocked' || status === 'paused' || ended) {
      assert.ok(footerButton('在对话中聊'), status);
      assert.equal(Boolean(footerButton('取消事项')), !ended, status);
      if (!ended) {
        footerButton('取消事项').click();
        assert.ok(byId('pm-confirm-cancel-btn'));
      }
      footerButton('移入回收站').click();
      assert.ok(byId('pm-confirm-delete-btn'));
      d.querySelector('.pm-inline-btns .pm-btn-ghost').click();
      assert.equal(d.querySelector('.pm-matter-sheet > .pm-inline-strip'), null);
      assert.equal(byId('pm-confirm-delete-btn'), null);
      assert.equal(byId('pm-inline-close-btn'), null);
    }
    byId('pm-sheet-more-btn').click();
    assert.equal(Boolean(menuItem('暂停…')), pausable, status);
    assert.equal(Boolean(menuItem('提前完成…')), !ended, status);
    assert.equal(Boolean(menuItem('取消事项…')), !ended, status);
    assert.equal(Boolean(menuItem('重新打开')), ended, status);
    assert.ok(menuItem('移入回收站…').classList.contains('danger'), status);
    pm.closeSheet();
  }
  assert.deepEqual(writes, [], 'opening and dismissing confirmations must not save');
  row('blocked').click();
  byId('pm-sheet-pause-btn').click();
  byId('pm-confirm-pause-btn').click();
  await until(() => pm.getMatter('blocked').status === 'paused' && !pm.isSaving(), 'blocked matter paused');
  assert.equal(byId('pm-confirm-pause-btn'), null);
  byId('pm-sheet-resume-btn').click();
  await until(() => pm.getMatter('blocked').status === 'active', 'paused matter resumed');
  assert.deepEqual(writes.map(write => write.path), ['/api/matters/blocked/pause', '/api/matters/blocked/resume']);
  assert.equal(pm.getMatter('blocked').shortSub, '已恢复，等待安排处理');
});

test('Matter lifecycle: sidebar trash requires confirmation, removes only that card and allows restoration', async t => {
  const { w, d, pm, byId, row, menuItem, writes, notices, store } = await openLifecyclePage(t, [
    { id: 'duplicate', title: '重复问题', status: 'blocked' },
    { id: 'keep', title: '继续推进', status: 'active' },
  ]);
  const more = row('duplicate').querySelector('.pm-row-more-btn');
  assert.ok(Number(w.getComputedStyle(more).opacity) > 0, 'menu is discoverable before hover');
  assert.equal(more.getAttribute('aria-label'), '更多操作：重复问题');
  assert.equal(w.getComputedStyle(more).width, '26px');
  assert.equal(w.getComputedStyle(more).height, '26px');
  d.querySelector('.pm-side-scroll').scrollTop = 240;
  more.click();
  assert.equal(d.querySelector('.pm-side-scroll').scrollTop, 240, 'opening the menu retains the list position');
  assert.equal(d.activeElement, d.querySelector('.pm-menu-item'));
  assert.ok(Number(w.getComputedStyle(row('duplicate')).zIndex) > 0, 'open row is above its siblings');
  assert.ok(menuItem('暂停…'));
  assert.ok(menuItem('提前完成…'));
  assert.ok(menuItem('取消事项…'));
  assert.ok(menuItem('移入回收站…').classList.contains('danger'));
  menuItem('移入回收站…').click();
  assert.ok(pm.isSheetOpen());
  assert.equal(d.activeElement, d.querySelector('.pm-inline-btns .pm-btn-ghost'));
  await pm.refresh({ force: true });
  assert.equal(d.activeElement, byId('pm-inline-close-btn'), 'a refresh retains focus on the safe action');
  assert.match(d.querySelector('.pm-inline-label').textContent, /项目管理.*回收站.*还原/);
  assert.equal(byId('pm-confirm-delete-btn').textContent, '移入回收站');
  assert.deepEqual(writes, []);
  byId('pm-confirm-delete-btn').click();
  await until(() => !pm.isSaving(), 'delete saved');
  assert.equal(writes.length, 1);
  const { requestId, ...request } = writes[0];
  assert.ok(requestId);
  assert.deepEqual(request, { path: '/api/matters/duplicate/cancel', method: 'POST', revision: 1, delete: true });
  assert.equal(pm.isSheetOpen(), false);
  assert.equal(byId('pm-sheet-overlay').hidden, true);
  assert.equal(d.querySelector('.pm-matter-sheet'), null);
  assert.equal(row('duplicate'), null);
  assert.ok(row('keep'));
  assert.deepEqual(notices, []);
  const { revision, trash } = pm.getState();
  assert.equal(trash[0].matter.id, 'duplicate');
  await mutateTrash(store, { revision, action: 'restore', trashId: trash[0].id });
  await pm.refresh();
  assert.ok(row('duplicate').classList.contains('status-blocked'));
});

const liveOrders = { inspectWork: workRef => ({ workRef, status: 'running', canSubmit: true }) };

test('active matter details only claim work is underway for a live current binding', async t => {
  const { d, row, w } = await openLifecyclePage(t, [
    { id: 'unbound', title: '待安排', status: 'active' },
    { id: 'inquiry', title: '待核实', kind: 'inquiry', status: 'active' },
    { id: 'history', title: '历史任务', status: 'active', workRefs: ['JW-old'] },
    workMatter('finished', 'JW-ended', 'active'),
    workMatter('live', 'JW-current', 'active'),
  ], { inspectWork: workRef => workRef === 'JW-current' ? liveOrders.inspectWork(workRef)
    : { workRef, status: 'completed', canSubmit: false } });
  w.jarvis.isWorkTerminal = ref => ref === 'JW-ended';
  const title = () => d.querySelector('.pm-status-hero-title').textContent;
  for (const id of ['unbound', 'inquiry', 'history', 'finished']) {
    row(id).click();
    assert.equal(title(), '等待安排处理', id);
  }
  row('live').click();
  assert.equal(title(), '团队正在处理，有重要进展或结果会告诉你。');
});

function workMatter(id, ref, status = 'blocked') {
  return { id, title: `事项-${id}`, status, activeWorkRef: ref, workRefs: [ref] };
}

const liveNow = Date.parse('2026-12-25T08:00:00Z');
const liveTime = seconds => new Date(liveNow - seconds * 1000).toISOString();
const liveTask = (workRef, fields = {}) => ({
  workRef, status: 'running', statusLabel: '执行中', availability: 'live',
  execution: { name: '示例项目研发小组', assignment: { startedAt: liveTime(14) } },
  progress: { summary: '正在核对输入框的位置' },
  receivedAt: liveTime(128), updatedAt: liveTime(2), logs: { url: '#logs?trace=work%3Aroot%3A' + workRef },
  ...fields,
});

// Exercise the real API helper and page markup. Only this window's clock and HTTP responses are controlled.
async function openLivePage(t, matters, tasks, { hidden = false, chat = false } = {}) {
  const { window: w } = new JSDOM(readFileSync(new URL('index.html', root), 'utf8'), {
    url: 'https://example.invalid/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => w.close());
  const d = w.document, byId = id => d.getElementById(id);
  const css = d.createElement('style');
  css.textContent = readFileSync(new URL('projects-matters.css', root), 'utf8');
  d.head.append(css);
  const timers = new Map();
  let now = liveNow, nextId = 0;
  w.Date.now = () => now;
  const schedule = repeat => (fn, ms) => {
    timers.set(++nextId, { fn, ms, repeat, at: now + ms });
    return nextId;
  };
  w.setTimeout = schedule(false);
  w.setInterval = schedule(true);
  w.clearTimeout = w.clearInterval = id => timers.delete(id);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [id, timer] = next;
      now = timer.at;
      if (timer.repeat) timer.at += timer.ms;
      else timers.delete(id);
      timer.fn();
      await settle();
    }
    now = end;
  }
  Object.defineProperty(d, 'visibilityState', { get: () => hidden ? 'hidden' : 'visible' });
  async function visibility(value) {
    hidden = value === 'hidden';
    d.dispatchEvent(new w.Event('visibilitychange'));
    await settle();
  }
  const binding = { conversationId: '对话 + 1', generation: 3, dshSessionId: 's3', status: 'ready' };
  const state = { binding, projectsMatters: true, tasksAvailable: true, turns: chat ? matters.map(m => ({
    id: 'turn-' + m.id, user: m.title, assistant: '已收到', status: 'complete', matterId: m.id,
  })) : [] };
  const requests = [], errors = [];
  const server = { matters, tasks, reads: 0 };
  w.addEventListener('error', ev => errors.push(ev.message));
  w.fetch = async (path, options) => {
    const url = new URL(path, w.location.href);
    if (url.pathname === '/jarvis/api/state') return Response.json(state);
    if (url.pathname === '/jarvis/api/projects-matters') {
      const revision = ++server.reads;
      if (server.readMatters) return server.readMatters(revision);
      return Response.json({ revision, projects: [], matters: server.matters });
    }
    if (url.pathname === '/jarvis/api/tasks') {
      const refs = url.searchParams.getAll('workRef');
      const request = { url, refs, ...options };
      requests.push(request);
      const current = structuredClone(w.jarvis.state.binding);
      const result = typeof server.tasks === 'function' ? await server.tasks(request) : server.tasks;
      if (result instanceof Response) return result;
      return Response.json({ binding: current, conversationId: current.conversationId, available: true,
        items: result.filter(item => refs.includes(item.workRef)).map(item => ({ conversationId: current.conversationId, ...item })) });
    }
    throw new Error('Unexpected request ' + path);
  };
  w.jarvis = w.eval(readFileSync(new URL('identity.js', root), 'utf8') + '\njarvis;');
  w.assistantIdentity = { name: '贾维斯' };
  w.eval(readFileSync(new URL('layout.js', root), 'utf8'));
  w.eval(readFileSync(new URL('projects-matters.js', root), 'utf8'));
  if (chat) await w.eval(readFileSync(new URL('chat.js', root), 'utf8'));
  await settle();
  assert.deepEqual(errors, []);
  const pm = w.jarvisProjectsMatters;
  assert.equal(pm.getState().loaded, true);
  const strip = byId('pm-live-progress-strip');
  assert.ok(strip?.matches('section.conversation > .pm-live-strip'));
  assert.equal(strip.nextElementSibling, byId('composer'));
  const button = text => [...strip.querySelectorAll('button')].find(node => node.textContent === text);
  return { w, d, pm, strip, button, byId, server, requests, timers, advance, visibility, settle };
}

test('UX04: exact chat and live buttons regain focus after backdrop, back or Escape, even without pointer focus', async t => {
  const matter = workMatter('review', 'test-review', 'active');
  const { w, d, pm, strip, byId } = await openLivePage(t, [matter], [liveTask(matter.activeWorkRef)], { chat: true });
  const cta = d.querySelector('.matter-anchor-bar .anchor-cta');
  const details = strip.querySelector('.pm-live-action');
  byId('input').focus();
  cta.click();
  assert.ok(pm.isSheetOpen());
  byId('pm-sheet-overlay').click();
  assert.equal(d.activeElement, cta);
  details.click();
  assert.equal(d.activeElement, byId('pm-sheet-back-btn'));
  byId('pm-sheet-back-btn').click();
  assert.equal(d.activeElement, details);
  cta.click();
  await pm.refresh();
  assert.ok(pressKey(w, 'Escape'));
  assert.equal(d.activeElement, cta);
  byId('context-sidebar').hidden = true;
  cta.click();
  cta.remove();
  byId('pm-sheet-close-btn').click();
  assert.equal(d.activeElement, byId('context-toggle'));
  byId('context-sidebar').hidden = false;
  details.click();
  details.remove();
  byId('pm-sheet-back-btn').click();
  assert.equal(d.activeElement, d.querySelector('.pm-side-scroll'));
});

test('Chat anchor: copying the active inquiry number keeps the sheet closed and restores the number after 1.5 seconds', async t => {
  const ref = 'test-copy-00001';
  const matter = { ...workMatter('ask', ref, 'active'), kind: 'inquiry' };
  const { w, d, pm, advance, settle, server } = await openLivePage(t, [matter], [liveTask(ref)], { chat: true });
  const writes = [];
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async text => { writes.push(text); } } });
  const bar = d.querySelector('#thread .matter-anchor-bar');
  const button = bar.querySelector('button.matter-anchor-ref');
  assert.ok(button);
  assert.equal(button.type, 'button');
  assert.equal(button.textContent, ref);
  assert.equal(button.title, '点击复制编号');
  assert.equal(button.nextElementSibling.textContent, '查询中');
  assert.equal(bar.querySelector('button button'), null);
  assert.ok(bar.querySelector('.matter-anchor-live'));
  let clicks = 0;
  bar.addEventListener('click', () => clicks++);
  button.focus();
  button.click();
  await settle();
  assert.deepEqual(writes, [ref]);
  assert.equal(clicks, 0);
  assert.equal(pm.isSheetOpen(), false);
  assert.equal(button.textContent, '已复制');
  await pm.refresh();
  assert.equal(d.activeElement, button);
  await advance(1499);
  assert.equal(button.textContent, '已复制');
  await advance(1);
  assert.equal(button.textContent, ref);
  assert.equal(button.title, '点击复制编号');
  server.matters = [{ ...matter, activeWorkRef: 'JW-next', workRefs: ['JW-next', ref] }];
  await pm.refresh();
  bar.querySelector('.matter-anchor-ref').click();
  await settle();
  assert.deepEqual(writes, [ref, 'JW-next']);
  assert.equal(clicks, 0);
  bar.querySelector('button.anchor-cta').click();
  assert.equal(pm.isSheetOpen(), true);
  assert.equal(clicks, 1);
});

test('Chat anchor: missing or denied clipboard lets the user copy the selected number manually', async t => {
  const ref = 'test-copy-00002';
  const { w, d, pm, settle, advance } = await openLivePage(t, [workMatter('task', ref, 'active')], [], { chat: true });
  const button = d.querySelector('#thread .matter-anchor-ref');
  assert.ok(button);
  for (const clipboard of [undefined, { writeText: async () => { throw new Error('denied'); } }]) {
    Object.defineProperty(w.navigator, 'clipboard', { value: clipboard, configurable: true });
    w.getSelection().removeAllRanges();
    button.click();
    await settle();
    assert.equal(pm.isSheetOpen(), false);
    assert.equal(button.textContent, ref);
    assert.match(button.title, /手动复制/);
    assert.equal(w.getSelection().toString(), ref);
    await advance(1500);
    assert.equal(button.title, '点击复制编号');
    assert.equal(w.getSelection().toString(), ref);
  }
});

test('Chat anchor: an older copy failure cannot replace a newer success or restart its timer', async t => {
  const ref = 'test-copy-00003';
  const { w, d, pm, settle, advance, timers, server } = await openLivePage(t, [workMatter('task', ref, 'active')], [], { chat: true });
  const button = d.querySelector('#thread .matter-anchor-ref');
  const first = Promise.withResolvers(), second = Promise.withResolvers(), third = Promise.withResolvers();
  const pending = [first, second, third], writes = [];
  const resets = () => [...timers.values()].filter(timer => timer.ms === 1500).length;
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText(text) {
    writes.push(text);
    return pending.shift().promise;
  } } });
  button.click();
  button.click();
  second.resolve();
  await settle();
  assert.equal(button.textContent, '已复制');
  await advance(500);
  first.reject(new Error('older request denied'));
  await settle();
  assert.equal(button.textContent, '已复制');
  assert.equal(button.title, '已复制');
  assert.equal(w.getSelection().toString(), '');
  assert.equal(resets(), 1);
  button.click();
  assert.equal(resets(), 0, 'starting another copy cancels the previous reset immediately');
  third.resolve();
  await settle();
  assert.deepEqual(writes, [ref, ref, ref]);
  await advance(1000);
  assert.equal(button.textContent, '已复制');
  assert.equal(resets(), 1);
  server.matters = [workMatter('task', 'JW-next', 'active')];
  await pm.refresh();
  assert.equal(resets(), 0, 'a replaced number cannot keep a reset timer');
  assert.equal(d.querySelector('#thread .matter-anchor-ref').textContent, 'JW-next');
  assert.equal(pm.isSheetOpen(), false);
});

test('Chat anchor: failure to select text after a denied copy still leaves manual copy available', async t => {
  const ref = 'test-copy-00004';
  const { w, d, pm, settle, advance } = await openLivePage(t, [workMatter('task', ref, 'active')], [], { chat: true });
  const button = d.querySelector('#thread .matter-anchor-ref');
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } } });
  let attempts = 0;
  w.getSelection = () => { attempts++; throw new Error('selection unavailable'); };
  button.click();
  await settle();
  assert.equal(attempts, 1);
  assert.equal(button.textContent, ref);
  assert.match(button.getAttribute('aria-label'), /手动复制/);
  assert.equal(pm.isSheetOpen(), false);
  await advance(1500);
  assert.equal(button.title, '点击复制编号');
});

test('Chat anchor: compact styles shorten the visible number without hiding the copy button', async t => {
  const ref = 'test-copy-00005';
  const { w, d, settle } = await openLivePage(t, [workMatter('task', ref, 'active')], [liveTask(ref)], { chat: true });
  const button = d.querySelector('#thread .matter-anchor-ref');
  const compact = [...d.styleSheets[0].cssRules].filter(rule => rule.containerName === 'matter-anchor');
  const rules = compact.flatMap(group => [...group.cssRules].filter(rule => button.matches(rule.selectorText)));
  assert.ok(rules.some(rule => rule.style.maxWidth === '72px'));
  assert.ok(rules.every(rule => rule.style.display !== 'none' && rule.style.visibility !== 'hidden'));
  const style = w.getComputedStyle(button);
  assert.equal(style.flexShrink, '1');
  assert.equal(w.getComputedStyle(button.parentElement.querySelector('.anchor-cta')).flexShrink, '0');
  assert.equal(style.textOverflow, 'ellipsis');
  assert.equal(style.whiteSpace, 'nowrap');
  assert.equal(style.overflow, 'hidden');
  let copied;
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async text => { copied = text; } } });
  button.click();
  await settle();
  assert.equal(copied, ref);
});

test('UX06: hidden progress directives never reach the visible step, tooltip or accessible description', async t => {
  const ref = 'test-progress';
  const task = summary => liveTask(ref, { progress: { summary } });
  const visible = '正在核对计划';
  const cases = [
    ['\n```jarvis-actions\n{"note":"hidden-value"}\n```', ''],
    ['\n```jarvis-matter\nhidden-value', ''],
    ['\r\n~~~JARVIS-ACTIONS\r\nhidden-value\r\n~~~\r\n继续检查', ' 继续检查'],
    ['\u2028> - ````jarvis-matter\u2028> ```\u2028> hidden-value\u2028> ````\u2028检查完毕', ' 检查完毕'],
    ['\u2029\u30001.\u2003* \uFEFF~~~ jarvis-actions\u2029hidden-value\u2029~~~~\u2029完成核对', ' 完成核对'],
    ['\n```jarvis-matter\nhidden-value\n```\n```jarvis-actions\nhidden-value', ''],
    ['\n```jarvis-act', ''],
  ];
  for (const chat of [false, true]) {
    const { pm, strip, byId, server, advance } = await openLivePage(t, [workMatter('plan', ref, 'active')],
      [task(visible + cases[0][0])], { chat });
    for (const [index, [source, tail]] of cases.entries()) {
      if (index) {
        server.tasks = [task(visible + source)];
        await advance(4000);
      }
      const step = strip.querySelector('.pm-live-step');
      const expected = '执行中 · ' + visible + tail;
      assert.equal(step.title, expected);
      assert.equal(step.textContent, expected);
      assert.equal(pm.getLiveProgress(ref).stepText, visible + tail);
      const description = byId('pm-live-description').textContent;
      assert.ok(description.includes(expected));
      assert.doesNotMatch(description, /hidden-value|jarvis-|```|~~~/i);
    }
    for (const prefix of ['<details><summary>说明</summary>> - ', '说明</details>~~~\n']) {
      server.tasks = [task(visible + '\n' + prefix + '```jarvis-actions\nhidden-value\n```\n继续核对')];
      await advance(4000);
      for (const text of [strip.querySelector('.pm-live-step').title, byId('pm-live-description').textContent,
        pm.getLiveProgress(ref).stepText]) {
        assert.match(text, /继续核对/);
        assert.doesNotMatch(text, /hidden-value|jarvis-/i);
      }
    }
    server.tasks = [task('```jarvis-actions\nhidden-value')];
    await advance(4000);
    assert.equal(strip.querySelector('.pm-live-step').title, '执行中');
    assert.equal(pm.getLiveProgress(ref).stepText, '');
    assert.doesNotMatch(byId('pm-live-description').textContent, /hidden-value|jarvis-/i);
  }
});

test('UX06: before chat loads a details code fence cannot expose the next private block', async t => {
  const ref = 'test-details';
  const task = summary => liveTask(ref, { progress: { summary } });
  const { w, pm, strip, byId, server, advance } = await openLivePage(t,
    [workMatter('plan', ref, 'active')], [task('正在核对')]);
  assert.equal(w.jarvis.taskReportView, undefined);
  for (const start of ['<details>```', '说明<details>```', '<details open><summary>说明</summary>```',
    '<details>说明<details>```', '<details>说明</details>```']) {
    for (const fence of ['```', '~~~']) {
      for (const name of ['jarvis-actions', 'jarvis-matter']) {
        for (const closed of [true, false]) {
          const lines = ['正在核对', start, '示例内容', '```', fence + name, 'hidden-value'];
          if (closed) lines.push(fence, '核对完毕');
          server.tasks = [task(lines.join('\n'))];
          await advance(4000);
          const step = strip.querySelector('.pm-live-step');
          const description = byId('pm-live-description').textContent;
          for (const text of [step.textContent, step.title, description, pm.getLiveProgress(ref).stepText]) {
            assert.match(text, /正在核对/);
            assert.doesNotMatch(text, /jarvis-|hidden-value/i);
          }
          assert.match(step.title, /正在核对.*示例内容/);
          assert.ok(description.includes(step.title));
          if (closed) assert.match(step.title, /核对完毕$/);
        }
      }
    }
  }
});

test('UX06: before chat loads inline code cannot change details nesting and expose a private fence', async t => {
  const ref = 'test-inline';
  const task = summary => liveTask(ref, { progress: { summary } });
  const summary = '<details>`<details>`</details>\n说明<details>~~~\n```jarvis-matter\nZZ\n```\n完成';
  const { w, pm, strip, byId, server, advance } = await openLivePage(t,
    [workMatter('plan', ref, 'active')], [task(summary)]);
  assert.equal(w.jarvis.taskReportView, undefined);
  function check() {
    const step = strip.querySelector('.pm-live-step');
    for (const text of [step.textContent, step.title, byId('pm-live-description').textContent, pm.getLiveProgress(ref).stepText]) {
      assert.doesNotMatch(text, /ZZ|jarvis-(?:matter|actions)/i);
    }
    assert.match(step.title, /说明.*完成$/);
    assert.ok(byId('pm-live-description').textContent.includes(step.title));
  }
  check();
  for (const sample of ['````示例 `<details>` 内容````', '``示例 ` <details>``',
    '[示例`](#a) `<details>`', '[示例](#`) `<details>`', '**示例`** `<details>`', '**示例 `<details>`**',
    '`示例\n<details>\n结束`', '```示例\n<details>\n结束```']) {
    server.tasks = [task([`<details>${sample}</details>`, '说明<details>```', '~~~jarvis-actions', 'ZZ', '~~~', '完成'].join('\n'))];
    await advance(4000);
    check();
    assert.match(strip.querySelector('.pm-live-step').title, /示例/);
  }
});

test('UX06: details fences preserve literal examples while hiding subsequent directives with or without chat', async t => {
  const ref = 'test-example';
  const task = summary => liveTask(ref, { progress: { summary } });
  for (const chat of [false, true]) {
    const { strip, server, advance, byId } = await openLivePage(t, [workMatter('plan', ref, 'active')],
      [task('正在核对')], { chat });
    for (const lines of [
      ['说明<details>```', '示例内容', '```', '~~~jarvis-actions', 'hidden-value'],
      ['说明<details>```', '示例内容', '~~~jarvis-matter', 'hidden-value'],
      ['<details>> ```md', '> 示例内容', '```jarvis-actions', 'hidden-value'],
      ['<details><summary>说明</summary>> ~~~md', '> 示例内容', '```jarvis-matter', 'hidden-value'],
      ['<details>````md', '示例内容', '```jarvis-matter', 'hidden-value', '```', '`````', '~~~jarvis-actions', 'hidden-value'],
      ['> <details open>~~~~', '> ~~~jarvis-actions', '> hidden-value', '> ~~~', '> 示例内容', '> ~~~~', '```jarvis-matter', 'hidden-value'],
    ]) {
      server.tasks = [task(lines.join('\n'))];
      await advance(4000);
      const step = strip.querySelector('.pm-live-step');
      assert.match(step.title, /示例内容/);
      assert.doesNotMatch(step.title, /hidden-value|jarvis-(?:actions|matter)/i);
      assert.doesNotMatch(byId('pm-live-description').textContent, /hidden-value|jarvis-(?:actions|matter)/i);
    }
  }
});

async function checkLiveFences(t, chat, cases) {
  const ref = 'test-fences';
  const { w, pm, strip, byId, server, advance } = await openLivePage(t, [workMatter('plan', ref, 'active')],
    [liveTask(ref)], { chat });
  assert.equal(typeof w.jarvis.taskReportView, chat ? 'function' : 'undefined');
  for (const [lines, visible] of cases) {
    server.tasks = [liveTask(ref, { progress: { summary: lines.join('\n') } })];
    await advance(4000);
    const step = strip.querySelector('.pm-live-step');
    const description = byId('pm-live-description').textContent;
    for (const text of [step.title, step.textContent, description, pm.getLiveProgress(ref).stepText]) {
      assert.doesNotMatch(text, /jarvis-(?:actions|matter)|hidden-value/i);
    }
    assert.match(step.title, visible);
    assert.ok(description.includes(step.title));
  }
}

for (const chat of [false, true]) {
  const phase = chat ? 'after chat loads' : 'before chat loads';
  test(`UX06: multiline list continuations keep private fences out of live progress ${phase}`, async t => {
    await checkLiveFences(t, chat, [
      [['- 开始 `示例', '  ```jarvis-actions', '  hidden-value', '  ```', '  结束`', '完成'], /开始.*示例.*结束.*完成$/],
      [['1. 核对 ``清单', '  ~~~jarvis-matter', '  hidden-value', '  ~~~~', '  记录``', '完成'], /核对.*清单.*记录.*完成$/],
      [['检查', '## ```jarvis-actions', 'hidden-value', '## ```', '完成'], /检查.*完成$/],
    ]);
  });

  test(`UX06: mixed nested fences hide only private progress blocks ${phase}`, async t => {
    await checkLiveFences(t, chat, [
      [['说明<details>````md', '```js', '普通代码', '```jarvis-actions', 'hidden-value', '```',
        '保留正文', '```', '````', '完成'], /普通代码.*保留正文.*完成$/],
      [['说明<details>````md', '```js', '检查', ' > > ~~~~ JARVIS-MATTER 记录', 'hidden-value',
        '> ~~~', 'hidden-value', '> `````', 'hidden-value', '> ~~~~js', 'hidden-value', '> ~~~~~', '继续', '```', '````', '完成'],
        /检查.*继续.*完成$/],
      [['````md', '保留正文', '````jarvis-actions', 'hidden-value', '~~~', 'hidden-value', '```', 'hidden-value'], /保留正文$/],
      [['```js', '普通代码', '```', '```md', '位置说明', '```', '完成'], /普通代码.*位置说明.*完成$/],
    ]);
  });
}

test('UX06: full task and step remain available to assistive technology and cycling announces the item number', async t => {
  const title = '整理本周所有待确认的计划和跟进时间'.repeat(4);
  const summary = '正在核对各项安排'.repeat(9) + '，最后核对截止日期';
  const tasks = [liveTask('test-a', { progress: { summary: summary + '\n```jarvis-actions\nhidden-value\n```' } }),
    liveTask('test-b', { updatedAt: liveTime(9) })];
  const { d, pm, strip, byId } = await openLivePage(t, [
    { ...workMatter('a', 'test-a', 'active'), title }, workMatter('b', 'test-b', 'active'),
  ], tasks);
  const more = strip.querySelector('.pm-live-more');
  const description = node => byId(node.getAttribute('aria-describedby'));
  assert.equal(description(strip).getAttribute('aria-live'), 'polite');
  for (const control of strip.querySelectorAll('button')) {
    control.focus();
    assert.equal(d.activeElement, control);
    assert.ok(description(control).textContent.includes(title));
    assert.ok(description(control).textContent.includes(summary));
  }
  assert.match(more.getAttribute('aria-label'), /当前第 1 项，共 2 项/);
  assert.match(strip.querySelector('.pm-live-step').textContent, /…$/);
  assert.equal(strip.querySelector('.pm-live-step').title, '执行中 · ' + summary);
  assert.doesNotMatch(description(more).textContent, /hidden-value|jarvis-/i);
  assert.equal(Array.from(pm.getLiveProgress('test-a').stepText).length, 48);
  more.focus();
  more.click();
  assert.equal(d.activeElement, more);
  assert.match(more.getAttribute('aria-label'), /当前第 2 项，共 2 项/);
  assert.match(description(more).textContent, /当前第 2 项，共 2 项.*事项-b/);
  assert.ok(!description(more).textContent.includes(title));
  more.click();
  assert.equal(d.activeElement, more);
  assert.match(description(more).textContent, /当前第 1 项，共 2 项/);
});

test('UX06: rotation and completion migrate focus from removed controls and clear descriptions when the strip hides', async t => {
  const a = workMatter('a', 'test-a', 'active'), b = workMatter('b', 'test-b', 'active');
  const earlier = liveTask('test-b', { logs: null, updatedAt: liveTime(9) });
  const { d, server, strip, byId, button, advance } = await openLivePage(t, [a, b], [liveTask('test-a'), earlier]);
  const details = button('查看事项');
  button('查看日志').focus();
  server.tasks = [liveTask('test-a'), { ...earlier, updatedAt: liveTime(0) }];
  await advance(4000);
  assert.equal(strip.dataset.matterId, 'b');
  assert.equal(button('查看日志'), undefined);
  assert.equal(d.activeElement, details);
  strip.querySelector('.pm-live-more').focus();
  server.tasks = [liveTask('test-a', { status: 'completed' }), earlier];
  await advance(4000);
  assert.equal(strip.querySelector('.pm-live-more'), null);
  assert.equal(d.activeElement, details);
  assert.doesNotMatch(strip.textContent, /当前第/);
  server.tasks = [{ ...earlier, status: 'completed' }];
  await advance(4000);
  assert.ok(strip.hidden);
  assert.equal(d.activeElement, byId('context-toggle'));
  assert.equal(byId('pm-live-description').textContent, '');
});

test('UX06: changing the live set keeps the surviving action focused without taking focus from chat', async t => {
  const a = workMatter('a', 'test-a', 'active'), b = workMatter('b', 'test-b', 'active');
  const { d, server, strip, byId, pm, settle } = await openLivePage(t, [a, b], [liveTask('test-a'), liveTask('test-b')]);
  const details = strip.querySelector('.pm-live-action');
  strip.querySelector('.pm-live-more').focus();
  server.matters = [b];
  await pm.refresh();
  await settle();
  assert.equal(d.activeElement, details);
  assert.equal(strip.dataset.matterId, 'b');
  byId('input').focus();
  server.matters = [];
  await pm.refresh();
  assert.ok(strip.hidden);
  assert.equal(d.activeElement, byId('input'));
});

test('UX06: 34px single row stays next to the composer and gives task and step space at all narrow widths', async t => {
  const { w, d, strip, byId } = await openLivePage(t,
    [workMatter('a', 'test-a', 'active'), workMatter('b', 'test-b', 'active')], [liveTask('test-a'), liveTask('test-b')]);
  assert.equal(byId('composer').previousElementSibling, strip);
  const style = w.getComputedStyle(strip);
  assert.equal(style.height, '34px');
  assert.equal(style.flexShrink, '0');
  assert.equal(style.flexWrap, 'nowrap');
  assert.equal(style.whiteSpace, 'nowrap');
  for (const part of ['dot', 'department', 'title', 'step', 'elapsed', 'more', 'action']) {
    assert.ok(strip.querySelector('.pm-live-' + part));
  }
  for (const part of ['department', 'title', 'step']) {
    const text = w.getComputedStyle(strip.querySelector('.pm-live-' + part));
    assert.equal(text.textOverflow, 'ellipsis');
    assert.equal(text.whiteSpace, 'nowrap');
  }
  const rules = [...d.styleSheets[0].cssRules];
  let previous = 26;
  for (const width of [520, 375, 320]) {
    const condition = `(max-width: ${width}px)`;
    const media = rules.find(rule => rule.conditionText === condition);
    assert.ok([...media.cssRules].some(rule => rule.selectorText === '.pm-live-strip' && rule.style.gap));
    const container = rules.find(rule => rule.containerName === 'pm-live' && rule.conditionText.endsWith(condition));
    const child = selector => [...container.cssRules].find(rule => rule.selectorText === selector)?.style;
    const max = child('.pm-live-department').maxWidth;
    assert.match(max, /%$/);
    assert.ok(parseFloat(max) > 0 && parseFloat(max) < previous);
    previous = parseFloat(max);
    if (width === 520) {
      assert.ok(Number(child('.pm-live-title').flexGrow) > 0);
      assert.ok(Number(child('.pm-live-step').flexGrow) > 0);
      assert.ok(Number(child('.pm-live-department').flexShrink) > Number(child('.pm-live-title').flexShrink));
    }
  }
});

test('Live progress: idle, historical, paused, ended and other conversations do no polling', async t => {
  const ui = await openLivePage(t, [
    { id: 'pending', title: '待安排', status: 'active', workRefs: ['JW-history'] },
    workMatter('paused', 'JW-paused', 'paused'), workMatter('ended', 'JW-done', 'done'),
    { ...workMatter('other', 'JW-other', 'active'), conversationId: '另一段对话' },
  ], []);
  assert.equal(ui.strip.hidden, true);
  assert.equal(ui.w.getComputedStyle(ui.strip).display, 'none');
  await ui.visibility('hidden');
  await ui.visibility('visible');
  await ui.advance(16000);
  assert.equal(ui.requests.length, 0);
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.pm.getLiveProgress('JW-history'), null);
});

test('Live progress: real chat anchors, newest task, parallel departments, cycling, actions and elapsed time', async t => {
  const matters = [
    { ...workMatter('ask', 'JW-ask', 'attention'), kind: 'inquiry' },
    workMatter('build', 'JW-build', 'active'), workMatter('shared', 'JW-build', 'active'),
  ];
  const tasks = [
    liveTask('JW-ask', { execution: { name: '集团中枢' }, status: 'routing', statusLabel: '正在分派', updatedAt: liveTime(5),
      admissions: [{ name: '测试部', status: 'routing' }, { name: '质审部', status: 'waiting' },
        { name: '测试部', status: 'routing' }, { name: '已结束的部门', status: 'completed' }],
      logs: { url: '/jarvis/#logs?trace=work%3Aroot%3AJW-ask' } }),
    liveTask('JW-build', { progress: { summary: '## 正在**核对**\n[输入框](https://example.invalid/) 的 `位置`' } }),
  ];
  const { w, d, pm, strip, button, requests, advance } = await openLivePage(t, matters, tasks, { chat: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url.searchParams.get('conversationId'), '对话 + 1');
  assert.deepEqual(requests[0].refs.sort(), ['JW-ask', 'JW-build']);
  assert.equal(requests[0].url.searchParams.get('limit'), '20');
  assert.equal(strip.hidden, false);
  assert.ok(strip.querySelector('.pm-live-dot'));
  assert.match(strip.textContent, /事项-build/);
  assert.match(strip.textContent, /正在核对 输入框 的 位置/);
  assert.match(strip.textContent, /已用 14秒/);
  assert.equal(w.getComputedStyle(strip).height, '34px');
  assert.equal(w.getComputedStyle(strip.querySelector('.pm-live-title')).textOverflow, 'ellipsis');
  assert.deepEqual({ ...pm.getLiveProgress('JW-build') }, {
    workRef: 'JW-build', status: 'running', statusLabel: '执行中', department: '示例项目研发小组',
    stepText: '正在核对 输入框 的 位置', startedAt: liveTime(14), updatedAt: liveTime(2), active: true,
    logsUrl: '#logs?trace=work%3Aroot%3AJW-build',
  });
  const pill = id => d.querySelector(`#thread [data-open-matter-id="${id}"] .matter-anchor-live`);
  assert.match(pill('ask').textContent, /测试部 · 质审部 · 正在分派 · 已用 2分08秒/);
  assert.match(pill('build').textContent, /示例项目研发小组 · 执行中 · 已用 14秒/);
  assert.equal(pill('shared').textContent, pill('build').textContent);
  await advance(1000);
  assert.match(strip.textContent, /已用 15秒/);
  assert.match(pill('build').textContent, /已用 15秒/);
  await pm.refresh();
  assert.equal(d.querySelectorAll('#thread .matter-anchor-live').length, 3, 'chat rewrites the anchor on refresh');
  assert.equal(requests.length, 1);
  button('+1 项也在进行').click();
  assert.match(strip.textContent, /测试部 · 质审部/);
  assert.match(strip.textContent, /已用 2分09秒/);
  button('查看事项').click();
  assert.equal(d.querySelector('.pm-sheet-title').textContent, '事项-ask');
  pm.closeSheet();
  button('查看日志').click();
  assert.equal(w.location.hash, '#logs?trace=work%3Aroot%3AJW-ask');
});

test('Live progress: terminal transitions remove all pills, stop both clocks and refresh matters once', async t => {
  const endings = ['completed', 'failed', 'stopped', 'rejected'];
  const matters = endings.map(id => workMatter(id, 'JW-' + id, 'active'));
  const { d, byId, pm, strip, server, advance, requests, timers, settle } =
    await openLivePage(t, matters, matters.map(m => liveTask(m.activeWorkRef)));
  const bar = d.createElement('button');
  bar.className = 'matter-anchor-bar';
  bar.dataset.matterId = 'completed';
  byId('thread').append(bar);
  await settle();
  assert.match(bar.querySelector('.matter-anchor-live').textContent, /执行中/);
  server.tasks = matters.map(m => liveTask(m.activeWorkRef, { status: m.id, statusLabel: '已结束' }));
  await advance(3999);
  assert.equal(requests.length, 1);
  assert.equal(strip.hidden, false);
  await advance(1);
  assert.equal(requests.length, 2);
  assert.equal(strip.hidden, true);
  assert.equal(bar.querySelector('.matter-anchor-live'), null);
  assert.equal(pm.getLiveProgress('JW-completed').active, false);
  assert.equal(server.reads, 2, 'one initial read, one refresh for the entire batch');
  assert.equal(timers.size, 0, 'the matter view can still contain the terminal references');
  await advance(16000);
  assert.equal(requests.length, 2);
  assert.equal(server.reads, 2);
});

test('Live progress: untrusted fields stay literal and only a local logs route can be opened', async t => {
  const name = '<img src=x onerror=unsafe()>', summary = '<svg onload=unsafe()>核实</svg>';
  const bad = ['javascript:alert(1)', '//elsewhere.invalid/jarvis/#logs', 'https://elsewhere.invalid/jarvis/#logs',
    '/other/#logs', '/jarvis/#logsX', '#logs?trace=<img src=x>', '#settings',
    '#logs?trace=a\u0000b', '#logs?trace=a\u001fb', '#logs?trace=a\u007fb', '#logs?trace=a\n',
    '#logs?trace=a\u0085b', '/jarvis/#logs?trace=a%C2%85b', '#logs?trace=%C2%9F',
    '/jarvis/#logs?trace=a%0Ab', '#logs?trace=a%0db', '#logs?trace=%', '#logs?trace=%XX', '#logs?trace=%E0%A4'];
  const task = url => liveTask('JW-xss', { execution: { name }, progress: { summary }, logs: { url } });
  const { w, d, pm, strip, button, server, advance } = await openLivePage(t,
    [{ ...workMatter('xss', 'JW-xss', 'active'), title: '<iframe>标题</iframe>' }], [task(bad[0])], { chat: true });
  for (const url of bad) {
    server.tasks = [task(url)];
    await advance(4000);
    assert.equal(button('查看日志'), undefined);
    assert.equal(pm.getLiveProgress('JW-xss').logsUrl, null);
    assert.equal(w.location.hash, '');
  }
  assert.ok(strip.textContent.includes(name));
  assert.ok(strip.textContent.includes(summary));
  assert.ok(strip.textContent.includes('<iframe>标题</iframe>'));
  assert.ok(d.querySelector('.matter-anchor-live').textContent.includes(name));
  assert.equal(d.querySelector('.pm-live-strip :is(img,svg,iframe,script), .matter-anchor-live :is(img,svg,iframe,script)'), null);
  server.tasks = [liveTask('JW-xss', { progress: { summary: '**正在**\n核对' + '测试👋'.repeat(38) } })];
  await advance(4000);
  const text = strip.querySelector('.pm-live-step').textContent;
  assert.match(text, /^执行中 · 正在 核对.*…$/);
  assert.ok(Array.from(text).length <= 48);
  assert.doesNotMatch(text, /\uFFFD/);
  button('查看日志').click();
  assert.equal(w.location.hash, '#logs?trace=work%3Aroot%3AJW-xss');
});

test('Live progress: hidden tabs stop timers and abort in-flight reads, late responses cannot overwrite a resumed poll', async t => {
  const delayed = Promise.withResolvers();
  const matter = workMatter('active', 'JW-active', 'active');
  const ui = await openLivePage(t, [matter], [liveTask('JW-active')], { hidden: true });
  const { strip, server, pm, requests, timers, advance, visibility, settle } = ui;
  assert.equal(requests.length, 0);
  await visibility('visible');
  assert.match(strip.textContent, /已用 14秒/);
  server.tasks = () => delayed.promise;
  await advance(12000);
  assert.equal(requests.length, 2, 'only one outstanding poll');
  assert.match(strip.textContent, /已用 26秒/);
  await visibility('hidden');
  assert.ok(requests[1].signal.aborted);
  assert.equal(timers.size, 0);
  await advance(20000);
  assert.equal(requests.length, 2);
  server.tasks = [liveTask('JW-active', { execution: { name: '新部门' }, status: 'waiting', statusLabel: '等待答复' })];
  await visibility('visible');
  assert.equal(requests.length, 3);
  assert.match(strip.textContent, /新部门.*等待答复.*已用 2分40秒/);
  delayed.resolve([liveTask('JW-active', { status: 'completed', statusLabel: '已完成' })]);
  await settle();
  assert.equal(pm.getLiveProgress('JW-active').status, 'waiting');
  assert.equal(server.reads, 1);
  assert.equal(timers.size, 2);
  await advance(4000);
  assert.equal(requests.length, 4);
  server.matters = [];
  await pm.refresh();
  assert.equal(timers.size, 0);
  assert.equal(strip.hidden, true);
  assert.equal(pm.getLiveProgress('JW-active'), null);
});

test('Live progress: resetting the conversation or changing its binding rejects stale work and clears the strip', async t => {
  const pending = Promise.withResolvers();
  const ui = await openLivePage(t, [workMatter('old', 'JW-old', 'active')], [liveTask('JW-old')]);
  const { d, w, server, pm, strip, requests, timers, advance, settle } = ui;
  server.tasks = () => pending.promise;
  await advance(4000);
  w.jarvis.state.binding = { ...w.jarvis.state.binding, generation: 4 };
  server.matters = [workMatter('new', 'JW-new', 'attention')];
  server.tasks = [liveTask('JW-new', { status: 'queued', statusLabel: '等待执行', execution: null, receivedAt: null })];
  d.dispatchEvent(new w.Event('jarvis:turn-completed'));
  await settle();
  assert.equal(requests[1].signal.aborted, true);
  assert.deepEqual(requests.at(-1).refs, ['JW-new']);
  assert.equal(pm.getLiveProgress('JW-old'), null);
  assert.match(strip.textContent, /等待分配部门.*等待执行.*已用 6秒/);
  pending.resolve([liveTask('JW-old')]);
  await settle();
  assert.doesNotMatch(strip.textContent, /事项-old/);
  assert.equal(pm.getLiveProgress('JW-old'), null);
  w.jarvis.state.binding = null;
  d.dispatchEvent(new w.Event('jarvis:turn-completed'));
  await settle();
  assert.equal(strip.hidden, true);
  assert.equal(timers.size, 0);
  assert.equal(pm.getLiveProgress('JW-new'), null);
  assert.equal(requests.length, 3);
});

test('Live progress: a failed read after switching conversations cannot reuse the old matters on visibility changes', async t => {
  const old = workMatter('old', 'JW-old', 'active'); // Older records can lack a conversationId.
  const { w, d, pm, strip, server, requests, timers, visibility, settle, advance } =
    await openLivePage(t, [old], [liveTask('JW-old')]);
  const bar = d.createElement('button');
  bar.className = 'matter-anchor-bar';
  bar.dataset.matterId = 'old';
  d.getElementById('thread').append(bar);
  await settle();
  assert.ok(bar.querySelector('.matter-anchor-live'));
  server.readMatters = () => { throw new Error('offline'); };
  w.jarvis.state.binding = { ...w.jarvis.state.binding, conversationId: 'B' };
  d.dispatchEvent(new w.Event('jarvis:turn-completed'));
  await settle();
  assert.equal(pm.getState().error, 'offline');
  await visibility('hidden');
  await visibility('visible');
  await advance(12000);
  assert.equal(requests.length, 1, 'only the original conversation was polled');
  assert.equal(strip.hidden, true);
  assert.equal(bar.querySelector('.matter-anchor-live'), null);
  assert.equal(pm.getLiveProgress('JW-old'), null);
  assert.equal(timers.size, 0);
  server.readMatters = null;
  server.matters = [workMatter('new', 'JW-new', 'active')];
  server.tasks = [liveTask('JW-new')];
  await pm.refresh();
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url.searchParams.get('conversationId'), 'B');
  assert.deepEqual(requests[1].refs, ['JW-new']);
  assert.match(strip.textContent, /事项-new/);
});

test('Live progress: a late projects response from a prior conversation cannot overwrite a newer snapshot', async t => {
  const old = workMatter('old', 'JW-old', 'active');
  const { w, pm, strip, server, requests, settle } = await openLivePage(t, [old], [liveTask('JW-old')]);
  const late = Promise.withResolvers();
  server.readMatters = () => late.promise;
  const read = pm.refresh();
  w.jarvis.state.binding = { ...w.jarvis.state.binding, conversationId: 'B' };
  server.readMatters = null;
  server.matters = [workMatter('new', 'JW-new', 'active')];
  server.tasks = [liveTask('JW-new')];
  await pm.refresh({ force: true });
  await settle();
  late.resolve(Response.json({ revision: 99, projects: [], matters: [old] }));
  assert.equal((await read).stale, true);
  await settle();
  assert.equal(pm.getMatter('old'), null);
  assert.match(strip.textContent, /事项-new/);
  assert.deepEqual(requests.map(r => r.refs), [['JW-old'], ['JW-new']]);
});

test('Live progress: a business update clears immediately and an A to B to A switch rejects first-visit reads', async t => {
  const old = workMatter('old', 'JW-old', 'active');
  const { w, d, pm, strip, server, requests, advance, settle } =
    await openLivePage(t, [old], [liveTask('JW-old')], { chat: true });
  const bindingA = w.jarvis.state.binding;
  const switchTo = binding => {
    w.jarvis.state.binding = binding;
    d.dispatchEvent(new w.Event('jarvis:business-updated'));
  };
  assert.ok(d.querySelector('.matter-anchor-live'));
  const late = Promise.withResolvers();
  server.readMatters = () => late.promise;
  const firstVisit = pm.refresh();
  switchTo({ ...bindingA, conversationId: 'B' });
  assert.equal(strip.hidden, true, 'do not wait for the 200 ms debounce');
  assert.equal(d.querySelector('.matter-anchor-live'), null);
  switchTo(bindingA);
  assert.equal(pm.getLiveProgress('JW-old'), null);
  server.readMatters = null;
  server.matters = [workMatter('fresh', 'JW-fresh', 'active')];
  server.tasks = [liveTask('JW-fresh')];
  await advance(199);
  assert.equal(server.reads, 2);
  assert.equal(strip.hidden, true);
  await advance(1);
  assert.equal(server.reads, 3, 'the second visit needs its own read even with the same binding');
  assert.match(strip.textContent, /事项-fresh/);
  late.resolve(Response.json({ revision: 99, projects: [], matters: [old] }));
  assert.equal((await firstVisit).stale, true);
  await settle();
  assert.equal(pm.getMatter('old'), null);
  assert.match(strip.textContent, /事项-fresh/);
  assert.deepEqual(requests.map(r => r.refs), [['JW-old'], ['JW-fresh']]);
});

test('Live progress: a single remaining admission takes precedence over the parent department', async t => {
  const { pm, strip, d } = await openLivePage(t, [workMatter('review', 'JW-review', 'active')], [
    liveTask('JW-review', { execution: { name: '管理部' }, admissions: [
      { name: '研发部', status: 'completed' }, { name: '质审部', status: 'running' },
    ] }),
  ], { chat: true });
  assert.equal(pm.getLiveProgress('JW-review').department, '质审部');
  assert.equal(strip.querySelector('.pm-live-department').textContent, '质审部');
  assert.match(d.querySelector('.matter-anchor-live').textContent, /^质审部 · /);
});

test('Live progress: two offline polls hide stale work, keep only the retry, then recover the clock and anchor', async t => {
  const { d, pm, strip, server, requests, timers, advance, settle } =
    await openLivePage(t, [workMatter('build', 'JW-build', 'active')], [liveTask('JW-build')]);
  const bar = d.createElement('button');
  bar.className = 'matter-anchor-bar';
  bar.dataset.matterId = 'build';
  d.getElementById('thread').append(bar);
  await settle();
  server.tasks = () => { throw new Error('offline'); };
  await advance(4000);
  assert.match(strip.textContent, /已用 18秒/);
  await advance(4000);
  assert.equal(strip.hidden, true);
  assert.equal(bar.querySelector('.matter-anchor-live'), null);
  assert.equal(pm.getLiveProgress('JW-build'), null);
  assert.deepEqual([...timers.values()].map(timer => timer.ms), [4000]);
  await pm.refresh();
  assert.equal(strip.hidden, true, 'a matter refresh is not a fresh task read');
  server.tasks = [liveTask('JW-build')];
  await advance(4000);
  assert.equal(requests.length, 4);
  assert.equal(strip.hidden, false);
  assert.match(strip.textContent, /已用 26秒/);
  await advance(1000);
  assert.match(bar.querySelector('.matter-anchor-live').textContent, /已用 27秒/);
  assert.equal(timers.size, 2);
});

test('Live progress: mismatched conversation responses retry without displaying another conversation', async t => {
  const other = liveTask('JW-a', { conversationId: 'other' });
  const { strip, pm, server, requests, advance } = await openLivePage(t, [workMatter('a', 'JW-a', 'active')],
    () => Response.json({ conversationId: 'other', items: [other] }));
  assert.equal(strip.hidden, true);
  server.tasks = [other];
  await advance(4000);
  assert.equal(pm.getLiveProgress('JW-a'), null);
  server.tasks = [liveTask('JW-a')];
  await advance(4000);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(req => req.url.searchParams.get('conversationId') === '对话 + 1'));
  assert.equal(strip.hidden, false);
});

test('Live progress: a failed read is quiet and recoverable, missing tasks never keep a stale clock running', async t => {
  const ui = await openLivePage(t, [workMatter('read', 'JW-read', 'active')], () => { throw new Error('offline'); });
  const { server, pm, strip, requests, byId, timers, advance } = ui;
  assert.equal(strip.hidden, true);
  for (const failure of [Response.json({ error: 'missing' }, { status: 404 }), new Response('not JSON')]) {
    server.tasks = () => failure;
    await advance(4000);
    assert.equal(strip.hidden, true);
    assert.equal(pm.getState().error, '');
    assert.equal(byId('pm-toast').hidden, true);
    assert.ok(byId('context-sidebar').querySelector('.pm-matter-row'));
  }
  server.tasks = [liveTask('JW-read', { execution: null, receivedAt: 'invalid', updatedAt: null })];
  await advance(4000);
  assert.equal(requests.length, 4);
  assert.equal(strip.hidden, false);
  assert.match(strip.textContent, /集团中枢/);
  assert.doesNotMatch(strip.textContent, /已用|NaN/);
  server.tasks = [];
  await advance(4000);
  assert.equal(strip.hidden, true);
  assert.equal(timers.size, 0);
  assert.equal(pm.getLiveProgress('JW-read'), null);
  assert.equal(server.reads, 1, 'no invented terminal transition');
});

test('Live progress: batches are sequential and bounded, deduplicate shared references, and retire only finished work', async t => {
  const matters = Array.from({ length: 23 }, (_, i) => workMatter(String(i), 'JW-' + i, 'active'));
  matters.push(workMatter('shared', 'JW-3', 'attention'));
  const first = Promise.withResolvers();
  const ui = await openLivePage(t, matters, () => first.promise);
  const { strip, requests, advance, settle, server } = ui;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].refs.length, 20);
  const tasks = matters.slice(0, 23).map(m => liveTask(m.activeWorkRef));
  server.tasks = tasks;
  first.resolve(tasks);
  await settle();
  assert.deepEqual(requests.map(r => r.refs.length), [20, 3]);
  assert.equal(new Set(requests.flatMap(r => r.refs)).size, 23);
  assert.match(strip.textContent, /\+22 项也在进行/);
  server.tasks = tasks.map((item, i) => i === 22 ? item : { ...item, status: 'stopped', statusLabel: '已停止' });
  await advance(4000);
  assert.equal(server.reads, 2);
  assert.doesNotMatch(strip.textContent, /项也在进行/);
  assert.match(strip.textContent, /事项-22/);
  await advance(4000);
  assert.deepEqual(requests.at(-1).refs, ['JW-22']);
  assert.equal(server.reads, 2);
});

test('Live progress: a timeout in the first batch cannot starve task 21 or hide its confirmed updates', async t => {
  const matters = Array.from({ length: 21 }, (_, i) => workMatter(String(i), 'JW-' + i, 'active'));
  const tasks = matters.map(m => liveTask(m.activeWorkRef));
  const { strip, pm, server, requests, advance } = await openLivePage(t, matters, tasks);
  server.tasks = ({ refs, signal }) => refs.length === 20
    ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    : [liveTask('JW-20', { execution: { name: '测试部' }, updatedAt: liveTime(0) })];
  await advance(4000 + 30000);
  assert.deepEqual(requests.map(req => req.refs.length), [20, 1, 20, 1]);
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(requests[3].signal.aborted, false);
  assert.match(strip.textContent, /测试部.*事项-20/);
  await advance(4000 + 30000);
  assert.equal(pm.getLiveProgress('JW-0'), null);
  assert.equal(pm.getLiveProgress('JW-20').department, '测试部');
  assert.doesNotMatch(strip.textContent, /项也在进行/);
  assert.equal(requests.length, 6);
});

test('Live progress: completed work disappears before a slow second chunk resolves', async t => {
  const matters = Array.from({ length: 21 }, (_, i) => workMatter(String(i), 'JW-' + i, 'active'));
  const tasks = matters.map(m => liveTask(m.activeWorkRef));
  const slow = Promise.withResolvers();
  const { strip, pm, server, advance, settle } = await openLivePage(t, matters, tasks);
  server.tasks = ({ refs }) => refs.length === 20
    ? tasks.map(task => ({ ...task, status: 'completed', statusLabel: '已完成' })) : slow.promise;
  await advance(4000);
  assert.equal(pm.getLiveProgress('JW-0').active, false);
  assert.equal(server.reads, 2, 'the first chunk refreshes the sidebar without waiting for the next one');
  assert.match(strip.textContent, /事项-20/);
  assert.doesNotMatch(strip.textContent, /项也在进行/);
  slow.resolve([tasks[20]]);
  await settle();
  assert.equal(server.reads, 2);
});

// Hold only the write reply. A failed or pending control has no commit to wait for.
function holdCommittedReply(w) {
  const api = w.jarvis.api;
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.jarvis.api = async (...args) => {
    if (!['PUT', 'POST'].includes(args[1])) return api(...args);
    let snapshot;
    try {
      snapshot = await api(...args);
      if (snapshot.control) assert.equal(snapshot.control.state, 'done', snapshot.control.reason);
    } catch (error) {
      committed.reject(error);
      throw error;
    }
    committed.resolve(snapshot);
    await release.promise;
    return snapshot;
  };
  return { committed: committed.promise, release: release.resolve };
}

for (const [label, action, confirmId, success] of [
  ['提前完成…', 'close_early', 'pm-confirm-close-early-btn', '已提前完成'],
  ['取消事项…', 'cancel', 'pm-confirm-cancel-btn', '已取消该事项'],
  ['移入回收站…', 'delete', 'pm-confirm-delete-btn', '已移入回收站（可在项目管理回收站还原）'],
]) {
  test(`Matter lifecycle: ${action} only notifies the live, submittable work order`, async t => {
    const ids = ['historical', 'terminal', 'live'];
    const { w, d, pm, byId, row, menuItem, notices, writes } = await openLifecyclePage(t, ids.map(id => ({
      id, title: `事项-${id}`, status: 'blocked', workRefs: [`JW-old-${id}`, `JW-${id}`], activeWorkRef: `JW-${id}`,
    })), { inspectWork: ref => ({ canSubmit: ref !== 'JW-historical' }) });
    w.jarvis.isWorkTerminal = ref => ref === 'JW-terminal';
    for (const id of ids) {
      const live = id === 'live';
      assert.equal(pm.getMatter(id).activeWorkCanSubmit, id !== 'historical');
      row(id).click();
      byId('pm-sheet-more-btn').click();
      menuItem(label).click();
      const copy = d.querySelector('.pm-inline-label').textContent;
      assert.doesNotMatch(copy, /2 张关联工单推进中|2 项关联任务推进中/);
      if (live) assert.match(copy, /通知团队.*停止.*任务/);
      else assert.doesNotMatch(copy, /停止|通知团队|推进中/);
      byId(confirmId).click();
      await until(() => !pm.isSaving() && !pm.getState().loading && !byId(confirmId), `${action} saved for ${id}`);
      assert.equal(writes.at(-1).action, action);
      assert.equal(writes.at(-1).id, id);
      if (action === 'delete') assert.equal(row(id), null);
      else assert.equal(pm.getMatter(id).status, action === 'cancel' ? 'cancelled' : 'done');
      if (!live) {
        assert.equal(pm.getMatter('live').activeWorkCanSubmit, true, 'other live work remains submittable after a local-only action');
        assert.deepEqual(notices, []);
        assert.equal(byId('pm-toast').textContent, success);
      }
    }
    assert.equal(notices.length, 1);
    assert.equal(notices[0].workRef, 'JW-live');
    assert.match(notices[0].text, /停止.*JW-live/);
    assert.doesNotMatch(notices[0].text, /JW-old/);
    assert.equal(notices[0].matterId, action === 'delete' ? undefined : 'live', 'a trashed matter no longer resolves as a chat tag');
  });

  test(`Matter lifecycle: ${action} protects shared orders across all projects, including historical links`, async t => {
    const { d, row, byId, menuItem, pm, notices } = await openLifecyclePage(t, [
      workMatter('first', 'JW-batch'), workMatter('second', 'JW-batch', 'paused'),
      workMatter('third', 'JW-history'),
      { ...workMatter('plan', 'JW-other', 'plan'), workRefs: ['JW-other', 'JW-history'] },
      workMatter('last', 'JW-last'), workMatter('ended', 'JW-last', 'done'), workMatter('cancelled', 'JW-last', 'cancelled'),
    ], liveOrders);
    for (const id of ['first', 'third', 'last']) {
      row(id).querySelector('.pm-row-more-btn').click();
      menuItem(label).click();
      const copy = d.querySelector('.pm-inline-label').textContent;
      if (id === 'last') {
        assert.match(copy, /通知团队.*停止.*任务/);
      } else {
        assert.match(copy, /其他.*事项.*共享任务.*不会停止/);
        assert.doesNotMatch(byId(confirmId).textContent, /停止/);
      }
      byId(confirmId).click();
      await until(() => !pm.isSaving() && !pm.getState().loading, `${action} for ${id}`);
      if (id !== 'last') {
        assert.equal(pm.getMatter('last').activeWorkCanSubmit, true, 'a shared order must not obscure another live order');
        assert.deepEqual(notices, []);
        assert.match(byId('pm-toast').textContent, /未.*停止.*共享任务/);
      }
    }
    assert.deepEqual(notices.map(item => item.workRef), ['JW-last']);
  });

  test(`Matter lifecycle: a newer GET after committed ${action} preserves the stop request and the latest state`, async t => {
    const { w, pm, byId, row, menuItem, store, notices, writes } = await openLifecyclePage(t, [
      workMatter('target', 'JW-running'), workMatter('other', 'JW-unrelated'),
    ], liveOrders);
    const pending = holdCommittedReply(w);
    row('target').querySelector('.pm-row-more-btn').click();
    menuItem(label).click();
    byId(confirmId).click();
    const saved = await pending.committed;
    await mutateMatter(store, { revision: saved.revision, action: 'update', id: 'other', title: '其他窗口已更新' });
    await pm.refresh({ force: true });
    assert.deepEqual(notices, [], 'the GET alone must never send a stop request');
    pending.release();
    await until(() => !pm.isSaving(), 'delayed PUT response handled');
    assert.equal(pm.getState().revision, saved.revision + 1);
    assert.equal(pm.getMatter('other').title, '其他窗口已更新');
    assert.equal(writes.length, 1);
    assert.deepEqual(notices.map(item => item.workRef), ['JW-running']);
    assert.equal(byId(confirmId), null);
    if (action === 'delete') {
      assert.equal(pm.isSheetOpen(), false);
      assert.equal(row('target'), null);
    }
  });

  test(`Matter lifecycle: ${action} detects a batch peer restored while the PUT reply is in flight`, async t => {
    const { w, pm, row, byId, menuItem, store, notices } = await openLifecyclePage(t, [
      workMatter('target', 'JW-batch'), workMatter('peer', 'JW-batch', 'active'),
    ], { ...liveOrders, initiallyTrashed: 'peer' });
    const [peer] = pm.getState().trash;
    assert.equal(peer.matter.id, 'peer');
    const pending = holdCommittedReply(w);
    row('target').click();
    byId('pm-sheet-more-btn').click();
    menuItem(label).click();
    byId(confirmId).click();
    const saved = await pending.committed;
    const restored = await mutateTrash(store, { revision: saved.revision, action: 'restore', trashId: peer.id }, liveOrders);
    assert.equal(pm.getMatter('peer'), null, 'the other window has not notified this page');
    pending.release();
    await until(() => !pm.isSaving() && !pm.getState().loading, 'post-commit check finished');
    assert.equal(pm.getState().revision, restored.revision);
    assert.ok(row('peer'));
    assert.deepEqual(notices, []);
    assert.match(byId('pm-toast').textContent, /未.*停止.*共享任务/);
  });

  test(`Matter lifecycle: ${action} rechecks the server projection when work stops after commit`, async t => {
    let running = true;
    const { w, pm, byId, row, menuItem, notices } = await openLifecyclePage(t, [workMatter('target', 'JW-stopped')], {
      inspectWork: workRef => ({ workRef, status: running ? 'running' : 'stopped', canSubmit: running }),
    });
    assert.equal(pm.getMatter('target').activeWorkCanSubmit, true);
    const pending = holdCommittedReply(w);
    const target = snapshot => action === 'delete' ? snapshot.trash[0].matter : snapshot.matters[0];
    row('target').click();
    byId('pm-sheet-more-btn').click();
    menuItem(label).click();
    byId(confirmId).click();
    const saved = await pending.committed;
    running = false;
    pending.release();
    await until(() => !pm.isSaving() && !pm.getState().loading, 'liveness projection refreshed');
    assert.equal(target(saved).activeWorkCanSubmit, true, 'the real PUT response still showed live work');
    assert.equal(target(pm.getState()).activeWorkCanSubmit, false, 'the fresh GET must see stopped work');
    assert.deepEqual(notices, []);
    assert.equal(byId('pm-toast').textContent, success);
  });

  test(`Matter lifecycle: failed verification after ${action} keeps the change and warns without sending a stop`, async t => {
    const { w, pm, row, byId, menuItem, writes, notices } = await openLifecyclePage(t, [
      workMatter('target', 'JW-unverified'),
    ], liveOrders);
    const api = w.jarvis.api;
    w.jarvis.api = async (...args) => {
      if (args[1] === 'GET') throw new Error('verification unavailable');
      return api(...args);
    };
    row('target').querySelector('.pm-row-more-btn').click();
    menuItem(label).click();
    byId(confirmId).click();
    await until(() => !pm.isSaving() && !pm.getState().loading, 'verification failure handled');
    assert.equal(pm.getState().error, 'verification unavailable');
    if (action === 'delete') {
      assert.equal(row('target'), null);
      assert.equal(pm.isSheetOpen(), false);
      assert.equal(pm.getState().trash[0].matter.id, 'target');
    } else {
      assert.equal(pm.getMatter('target').status, action === 'cancel' ? 'cancelled' : 'done');
    }
    assert.deepEqual(writes.map(item => item.action), [action]);
    assert.deepEqual(notices, []);
    const toast = byId('pm-toast');
    assert.ok(toast.classList.contains('warning'));
    assert.match(toast.textContent, /^无法核实.*任务.*未自动通知停止任务.*对话.*确认/);
    assert.ok(toast.textContent.includes(success.split('（')[0]));
  });
}

test('Matter lifecycle: purging the trash entry before verification prevents a stop request', async t => {
  const { w, pm, row, byId, footerButton, store, notices } = await openLifecyclePage(t, [
    workMatter('target', 'JW-purged'),
  ], liveOrders);
  const pending = holdCommittedReply(w);
  row('target').click();
  footerButton('移入回收站').click();
  byId('pm-confirm-delete-btn').click();
  const saved = await pending.committed;
  await mutateTrash(store, { revision: saved.revision, action: 'purge', trashId: saved.trash[0].id }, liveOrders);
  pending.release();
  await until(() => !pm.isSaving() && !pm.getState().loading, 'fresh GET observed the purge');
  assert.equal(pm.getState().revision, saved.revision + 1);
  assert.equal(pm.getState().trash.length, 0);
  assert.equal(pm.getMatter('target'), null);
  assert.deepEqual(notices, []);
});

test('Matter lifecycle: failed delete keeps the card and sheet, with no stop request before a successful retry', async t => {
  const { w, pm, byId, row, footerButton, store, notices } = await openLifecyclePage(t, [
    { id: 'stuck', title: '待解决的问题', status: 'paused', workRefs: ['JW-stuck'], activeWorkRef: 'JW-stuck' },
  ], liveOrders);
  w.jarvis.submitFromMatter = async payload => { notices.push(payload); return { submitted: false }; };
  pm.openMatter('stuck');
  footerButton('移入回收站').click();
  await mutateMatter(store, { revision: 1, action: 'create', title: '其他窗口的事项' });
  byId('pm-confirm-delete-btn').click();
  await until(() => byId('pm-toast').textContent.includes('已同步最新版本'), 'conflict reported');
  assert.ok(pm.isSheetOpen() && row('stuck'));
  assert.deepEqual(notices, []);
  byId('pm-confirm-delete-btn').click();
  await until(() => byId('pm-toast').textContent.includes('主对话当前忙碌'), 'stop notification warning');
  assert.match(byId('pm-toast').textContent, /^主对话当前忙碌.*未.*通知.*停止任务.*已移入回收站/);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].workRef, 'JW-stuck');
  assert.equal(pm.isSheetOpen(), false);
  assert.equal(row('stuck'), null);
});

test('Matter lifecycle: a same-revision GET can revoke submission, and a restored matter stays open after a late delete reply', async t => {
  let running = true;
  const { w, pm, byId, row, footerButton, store, notices } = await openLifecyclePage(t, [
    workMatter('cancel', 'JW-cancel'), workMatter('restore', 'JW-restore'),
  ], { inspectWork: workRef => ({ workRef, canSubmit: workRef !== 'JW-cancel' || running }) });
  const cancel = holdCommittedReply(w);
  row('cancel').click();
  footerButton('取消事项').click();
  byId('pm-confirm-cancel-btn').click();
  const saved = await cancel.committed;
  running = false;
  await pm.refresh({ force: true });
  assert.equal(pm.getState().revision, saved.revision);
  const api = w.jarvis.api;
  w.jarvis.api = async (...args) => {
    if (args[1] === 'GET') throw new Error('post-commit read failed');
    return api(...args);
  };
  cancel.release();
  await until(() => !pm.isSaving() && !pm.getState().loading, 'late cancellation received');
  w.jarvis.api = api;
  assert.equal(pm.getState().error, 'post-commit read failed');
  assert.equal(pm.getMatter('cancel').activeWorkCanSubmit, false);
  assert.deepEqual(notices, [], 'a failed read cannot override the newer same-revision work projection');

  const deletion = holdCommittedReply(w);
  row('restore').click();
  footerButton('移入回收站').click();
  byId('pm-confirm-delete-btn').click();
  const deleted = await deletion.committed;
  await mutateTrash(store, { revision: deleted.revision, action: 'restore', trashId: deleted.trash[0].id });
  await pm.refresh({ force: true });
  deletion.release();
  await until(() => !pm.isSaving(), 'late deletion received');
  assert.ok(row('restore') && pm.isSheetOpen());
  assert.equal(byId('pm-confirm-delete-btn'), null, 'a restored card must not retain the obsolete confirmation');
  assert.deepEqual(notices, []);
});

test('Matter lifecycle: deleting rechecks the chat terminal flag even when the server reports live work', async t => {
  const { w, pm, byId, row, footerButton, notices } = await openLifecyclePage(t, [workMatter('target', 'JW-chat')], liveOrders);
  const pending = holdCommittedReply(w);
  row('target').click();
  footerButton('移入回收站').click();
  byId('pm-confirm-delete-btn').click();
  await pending.committed;
  w.jarvis.isWorkTerminal = ref => ref === 'JW-chat';
  pending.release();
  await until(() => !pm.isSaving(), 'terminal flag checked');
  assert.deepEqual(notices, []);
});

test('Matter lifecycle: menu, edit and confirmation layers block quick decisions and Escape dismisses one layer at a time', async t => {
  const { w, d, pm, byId, row, menuItem, writes, notices } = await openLifecyclePage(t, [
    { id: 'accept', title: '验收事项', status: 'attention', actionType: 'accept' },
    { id: 'decide', title: '待决定事项', status: 'attention', actionType: 'decide', options: [{ id: 'go', title: '选用' }] },
  ]);
  const press = (key, modifiers) => d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true, ...modifiers,
  }));
  const blocked = () => {
    press('Enter', { ctrlKey: true });
    press('Enter', { metaKey: true });
    assert.deepEqual(writes, [], 'shortcut must not accept or decide underneath a layer');
  };
  for (const id of ['accept', 'decide']) {
    row(id).click();
    byId('pm-sheet-edit-btn').click();
    blocked();
    byId('pm-sheet-edit-btn').click();
    for (const label of ['取消事项…', '提前完成…', '移入回收站…']) {
      byId('pm-sheet-more-btn').click();
      blocked();
      menuItem(label).click();
      assert.equal(d.activeElement, d.querySelector('.pm-inline-btns .pm-btn-ghost'));
      blocked();
      byId('pm-sheet-more-btn').click();
      press('Escape');
      assert.equal(d.querySelector('.pm-menu'), null);
      assert.ok(d.querySelector('.pm-inline-strip'));
      press('Escape');
      assert.equal(d.querySelector('.pm-inline-strip'), null);
      assert.ok(pm.isSheetOpen());
    }
    row(id).querySelector('.pm-row-more-btn').click();
    blocked();
    press('Escape');
    assert.equal(d.querySelector('.pm-menu'), null);
    assert.ok(pm.isSheetOpen());
    press('Escape');
    assert.equal(pm.isSheetOpen(), false);
    assert.equal(byId('context-sidebar').hidden, false);
  }
  assert.deepEqual(notices, []);
  row('decide').click();
  press('Enter', { metaKey: true });
  await until(() => !pm.isSaving(), 'shortcut after dismissing overlays');
  assert.deepEqual(writes.map(write => [write.path, write.optionId]), [['/api/matters/decide/answer', 'go']]);
});

test('Matter lifecycle: row and sheet menus are mutually exclusive and block shortcuts while either is visible', async t => {
  const { w, d, byId, row, writes } = await openLifecyclePage(t, [
    { id: 'accept', title: '验收事项', status: 'attention', actionType: 'accept' },
    workMatter('peer', 'JW-peer'),
  ]);
  const rowTrigger = () => row('peer').querySelector('.pm-row-more-btn');
  const sheetTrigger = () => byId('pm-sheet-more-btn');
  const checkMenu = container => {
    assert.equal(d.querySelectorAll('.pm-menu').length, 1);
    assert.ok(container.querySelector('.pm-menu'));
    for (const modifier of ['ctrlKey', 'metaKey']) {
      const event = new w.KeyboardEvent('keydown', { key: 'Enter', [modifier]: true, bubbles: true, cancelable: true });
      d.activeElement.dispatchEvent(event);
      assert.ok(event.defaultPrevented);
      assert.deepEqual(writes, []);
    }
  };
  row('accept').click();
  const sheet = byId('pm-sheet-overlay'), sidebar = byId('context-sidebar');
  sheetTrigger().click();
  checkMenu(sheet);
  rowTrigger().click();
  checkMenu(sidebar);
  assert.equal(sheetTrigger().getAttribute('aria-expanded'), 'false');
  sheetTrigger().click();
  checkMenu(sheet);
  assert.equal(rowTrigger().getAttribute('aria-expanded'), 'false');
  sidebar.querySelector('.pm-layer1').click();
  assert.equal(d.querySelector('.pm-menu'), null);
  rowTrigger().click();
  const menu = sidebar.querySelector('.pm-menu');
  sheet.querySelector('.pm-sheet-head').click();
  assert.equal(d.querySelector('.pm-menu'), null);
  // An attached menu must still block quick decisions even if its scope has been cleared.
  for (const container of [sidebar, sheet]) {
    container.append(menu);
    checkMenu(container);
    menu.remove();
  }
});

test('Matter lifecycle: keyboard navigation wraps and refresh restores the focused item in either menu', async t => {
  const { w, d, pm, byId, row } = await openLifecyclePage(t, [workMatter('target', 'JW-focus')]);
  row('target').click();
  for (const trigger of [() => row('target').querySelector('.pm-row-more-btn'), () => byId('pm-sheet-more-btn')]) {
    trigger().click();
    const items = () => [...d.querySelectorAll('.pm-menu-item')];
    const press = key => d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    assert.equal(d.activeElement, items()[0]);
    for (const [key, index] of [['ArrowUp', -1], ['ArrowDown', 0], ['End', -1], ['Home', 0], ['ArrowDown', 1]]) {
      assert.equal(press(key), false, key);
      assert.equal(d.activeElement, items().at(index), key);
    }
    const before = d.activeElement;
    await pm.refresh({ force: true });
    assert.equal(before.isConnected, false);
    assert.equal(d.activeElement, items()[1]);
    press('Escape');
    assert.equal(d.querySelector('.pm-menu'), null);
    assert.equal(d.activeElement, trigger());
  }
});

test('Matter lifecycle: refresh keeps the same action when earlier menu items disappear', async t => {
  const { d, pm, byId, row, menuItem, store } = await openLifecyclePage(t, [
    workMatter('target', 'JW-shift', 'active'),
  ], liveOrders);
  row('target').click();
  byId('pm-sheet-more-btn').click();
  const actions = () => [...d.querySelectorAll('.pm-menu-item')].map(item => item.dataset.menuAction);
  assert.deepEqual(actions(), ['edit', 'pin', 'promote', 'assign', 'pause', 'closeEarly', 'cancel', 'delete']);
  menuItem('取消事项…').focus();
  await mutateMatter(store, { action: 'pause', id: 'target', revision: pm.getState().revision }, liveOrders);
  await pm.refresh({ force: true });
  assert.deepEqual(actions(), ['edit', 'assign', 'resume', 'closeEarly', 'cancel', 'delete']);
  assert.equal(d.activeElement, menuItem('取消事项…'));
});

test('Matter lifecycle: a vanished pause action never transfers Enter or Space to resume or reopen', async t => {
  const cases = [['row', 'pause', 'Enter'], ['row', 'cancel', ' '], ['stage', 'pause', ' '], ['stage', 'cancel', 'Enter']];
  const { w, d, pm, byId, row, menuItem, store, writes } = await openLifecyclePage(t,
    cases.map(([zone, action]) => workMatter(zone + action, 'JW-' + zone + action)), liveOrders);
  for (const [zone, action, key] of cases) {
    const id = zone + action;
    pm.closeSheet();
    if (zone === 'stage') row(id).click();
    const trigger = () => zone === 'stage' ? byId('pm-sheet-more-btn') : row(id).querySelector('.pm-row-more-btn');
    trigger().click();
    menuItem('暂停…').focus();
    await mutateMatter(store, { action, id, revision: pm.getState().revision }, liveOrders);
    await pm.refresh({ force: true });
    assert.equal(d.querySelector('.pm-menu'), null);
    assert.equal(d.activeElement, trigger());
    // JSDOM dispatches key events without the browser's native button activation.
    const focused = d.activeElement;
    const press = type => focused.dispatchEvent(new w.KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
    if (press('keydown') && press('keyup')) focused.click();
    assert.deepEqual(writes, []);
    assert.equal(pm.getMatter(id).status, action === 'pause' ? 'paused' : 'cancelled');
    const replacement = menuItem(action === 'pause' ? '恢复推进' : '重新打开');
    assert.equal(replacement.dataset.menuAction, action === 'pause' ? 'resume' : 'reopen');
    assert.notEqual(d.activeElement, replacement);
    trigger().click();
  }
});

test('Matter lifecycle: bottom menus open upward, fit the scroll area and switch back when there is room', async t => {
  const { w, d, row } = await openLifecyclePage(t, [workMatter('first', 'JW-first'), workMatter('last', 'JW-last')]);
  // JSDOM does not lay out the list. Supply the visible bounds and natural menu height.
  let top = 314;
  const prototype = w.HTMLElement.prototype;
  const measure = prototype.getBoundingClientRect;
  prototype.getBoundingClientRect = function () {
    if (this.matches('.pm-side-scroll')) return { top: 100, bottom: 360, height: 260 };
    if (this.matches('.pm-row-right, .pm-row-more-btn')) return { top, bottom: top + 26, height: 26 };
    return measure.call(this);
  };
  Object.defineProperty(prototype, 'scrollHeight', { configurable: true, get() { return this.matches('.pm-menu') ? 300 : 0; } });
  row('last').querySelector('.pm-row-more-btn').click();
  const menu = d.querySelector('.pm-menu');
  assert.ok(menu.classList.contains('drop-up'));
  assert.equal(w.getComputedStyle(menu).overflowY, 'auto');
  assert.ok(parseFloat(menu.style.maxHeight) > 0 && parseFloat(menu.style.maxHeight) <= top - 100);
  top = 106;
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(menu.classList.contains('drop-up'), false);
  assert.ok(parseFloat(menu.style.maxHeight) > 0 && parseFloat(menu.style.maxHeight) <= 360 - top - 26);
});

test('Matter lifecycle: negative and rejected admissions warn first, wrap and remain visible longer', async t => {
  const { w, pm, byId, row, footerButton } = await openLifecyclePage(t, [
    workMatter('refused', 'JW-refused'), workMatter('rejected', 'JW-rejected'),
  ], liveOrders);
  const timer = t.mock.method(w, 'setTimeout');
  const toast = byId('pm-toast');
  assert.equal(w.getComputedStyle(toast).whiteSpace, 'normal');
  for (const id of ['refused', 'rejected']) {
    const admission = Promise.withResolvers();
    w.jarvis.submitFromMatter = async () => ({ submitted: true, admitted: admission.promise });
    row(id).click();
    footerButton('取消事项').click();
    byId('pm-confirm-cancel-btn').click();
    await until(() => !pm.isSaving(), 'local update committed');
    assert.notEqual(toast.textContent, '已取消该事项', 'do not announce success while admission is pending');
    const prior = timer.mock.callCount();
    if (id === 'rejected') admission.reject(new Error('connection lost'));
    else admission.resolve({ ok: false, error: 'not admitted' });
    await until(() => timer.mock.callCount() > prior, 'failed admission warning');
    assert.match(toast.textContent, /^停止任务.*通知未确认.*主对话.*已取消该事项/);
    assert.ok(timer.mock.calls.at(-1).arguments[1] >= 4500);
  }
});
