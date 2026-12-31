import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createMatterControlFixture, createMatterControlTransport, openMatterServers } from './projects-matters.test-helpers.mjs';
import { Store } from './store.mjs';
import { extractAndApplyMatterUpdate, mutateMatter, mutateProject, mutateTrash, readProjectsMattersView } from './projects-matters.mjs';

const root = new URL('./public/', import.meta.url);

const SCRIPTS = [
  'identity',
  'layout',
  'projects-matters',
  'model-catalog',
  'model-picker',
  'capabilities',
  'composition',
  'organization-copy',
  'operation-logs',
  'project-hub',
  'prompts',
  'settings',
  'context-tags',
  'chat',
];

async function until(check, label) {
  const deadline = Date.now() + 7000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await delay(15);
  }
}

function inquiryHubData() {
  return {
    projects: [{ id: 'p', name: '积分' }, { id: 'other', name: '运营' }],
    matters: [
      ...['active', 'done', 'attention', 'plan', 'idea', 'blocked'].map(status => ({
        id: 'q-' + status, kind: 'inquiry', title: '核实状态-' + status, status, targetMilestone: '',
        projectId: status === 'blocked' ? null : 'p',
      })),
      { id: 'active', projectId: 'p', kind: 'task', status: 'active', title: '优化动效' },
      { id: 'legacy', projectId: 'p', status: 'plan', title: '调整布局' },
      { id: 'done', projectId: 'p', kind: 'task', status: 'done', title: '保存积分' },
      { id: 'inbox', status: 'blocked', title: '确认预算' },
    ],
    trash: [],
  };
}

async function openInquiryHub(t, hash, data = inquiryHubData(), options = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (const matter of data.matters) matter.createdAt ??= '2026-12-01T00:00:00.000Z';
  store.save('projects-matters', 0, data);
  const control = createMatterControlFixture(store, options);
  const { window: w } = new JSDOM(readFileSync(new URL('index.html', root), 'utf8'), {
    url: 'http://example.invalid/' + hash, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => w.close());
  const d = w.document;
  const byId = id => d.getElementById(id);
  const errors = [];
  const writes = [];
  w.addEventListener('error', ev => errors.push(String(ev.error || ev.message)));
  t.after(() => assert.deepEqual(errors, []));
  const initialLoad = Promise.withResolvers();
  w.fetch = async (path, { method, body }) => {
    if (path === '/api/state') {
      return Response.json({ projectsMatters: true, basic: store.setting('basic'), model: store.setting('model') });
    }
    if (path === '/api/projects-matters' && method === 'GET') {
      await initialLoad.promise;
      const view = await readProjectsMattersView(store, options);
      delete view.matters.find(m => m.id === 'legacy').kind;
      return Response.json(view);
    }
    const payload = JSON.parse(body);
    if (path.startsWith('/api/matters/')) {
      assert.equal(method, 'POST');
      writes.push({ ...payload, path });
      return Response.json(await control(path, payload));
    }
    assert.equal(method, 'PUT');
    writes.push(payload);
    if (path === '/api/projects-matters/matters') return Response.json(await mutateMatter(store, payload));
    if (path === '/api/projects-matters/projects') return Response.json(await mutateProject(store, payload));
    if (path === '/api/projects-matters/trash') return Response.json(await mutateTrash(store, payload));
    throw new Error('Unexpected request ' + path);
  };
  const scripts = ['identity', 'layout', 'projects-matters', 'capabilities', 'project-hub', 'settings']
    .map(name => readFileSync(new URL(name + '.js', root), 'utf8'));
  scripts.splice(1, 0, 'window.sampleClient = jarvis');
  await w.eval(scripts.join('\n;\n'));
  const pm = w.jarvisProjectsMatters;
  assert.equal(pm.getState().loaded, false);
  initialLoad.resolve();
  await until(() => pm.getState().loaded, 'project hub initially loaded');
  return { w, d, byId, pm, store, writes, client: w.sampleClient };
}

test('work activity on the hub and sheet keeps live, uncertain and external history out of dispatch', async t => {
  const data = inquiryHubData();
  data.projects[1].mode = 'external';
  data.matters.push(
    { id: 'batch', projectId: 'p', title: '仍在处理', status: 'active', workRefs: ['JW-live', 'JW-old'], activeWorkRef: null },
    { id: 'queue', projectId: 'p', title: '已排队', status: 'active', workRefs: ['JW-q'], activeWorkRef: 'JW-q' },
    { id: 'lost', projectId: 'p', title: '暂时离线', status: 'active', workRefs: ['JW-lost'] },
    { id: 'ext', projectId: 'other', title: '手动记录', status: 'active', workRefs: ['JW-ended'], activeWorkRef: 'JW-ended' },
  );
  const { d, pm, byId } = await openInquiryHub(t, '#projects/p/p', data, {
    inspectWork: workRef => ({ workRef, canSubmit: false,
      status: ({ 'JW-live': 'running', 'JW-q': 'queued', 'JW-lost': 'unavailable' })[workRef] ?? 'completed' }),
  });
  for (const id of ['batch', 'queue', 'lost', 'ext']) {
    if (id === 'ext') d.querySelector('[data-ph-project-tab="other"]').click();
    const row = d.querySelector('.ph-focus-row[data-ph-item-id="' + id + '"]');
    assert.equal(row.querySelector('.ph-pill').textContent, id === 'lost' ? '状态待核实' : '进行中');
    row.click();
    assert.equal(byId('ph-dr-dispatch'), null);
    assert.equal(pm.isWaitingForDispatch(pm.getMatter(id)), false);
    pm.openMatter(id);
    assert.equal(byId('pm-dispatch-matter-btn'), null);
    assert.equal(d.querySelector('.pm-status-chip').textContent, id === 'lost' ? '状态待核实' : '推进中');
    pm.closeSheet();
  }
});

test('focus rows distinguish waiting for dispatch from live, manual and dependency-blocked work', async t => {
  const data = inquiryHubData();
  data.projects[1].mode = 'external';
  data.matters.push(
    { id: 'live', projectId: 'p', status: 'active', title: '已派工', activeWorkRef: 'JW-live', workRefs: ['JW-live'] },
    { id: 'ended', projectId: 'p', status: 'active', title: '旧任务', activeWorkRef: 'JW-ended', workRefs: ['JW-ended'] },
    { id: 'dependent', projectId: 'p', status: 'active', title: '需要前置成果', depIds: ['live'] },
    { id: 'manual', projectId: 'other', status: 'active', title: '手动跟进' },
  );
  const { d } = await openInquiryHub(t, '#projects/p/p', data, {
    inspectWork: workRef => workRef === 'JW-live'
      ? { workRef, status: 'running', canSubmit: true } : { workRef, status: 'completed', canSubmit: false },
  });
  const pill = id => d.querySelector(`.ph-focus-row[data-ph-item-id="${id}"] .ph-pill`);
  for (const id of ['active', 'ended']) {
    assert.equal(pill(id).textContent, '待安排');
    assert.ok(pill(id).classList.contains('ph-pill-neutral'));
  }
  assert.equal(pill('live').textContent, '进行中');
  assert.equal(pill('dependent').textContent, '等待前置事项');
  d.querySelector('[data-ph-project-tab="other"]').click();
  assert.equal(pill('manual').textContent, '进行中');
});

test('drawer dispatch retries a saved choice without repeating it or overwriting the user draft', async t => {
  const data = inquiryHubData();
  data.matters.push({ id: 'decision', projectId: 'p', title: '核对选项', status: 'attention', actionType: 'decide',
    options: [{ id: 'use', title: '采用横版' }] });
  const { w, d, pm, byId, client, writes } = await openInquiryHub(t, '#projects/item/decision', data);
  const sent = [];
  client.canSubmitFromMatter = () => true;
  client.submitFromMatter = async payload => {
    sent.push(payload);
    return { admitted: Promise.resolve({ ok: sent.length > 1, error: '对话中断' }) };
  };
  const toast = () => byId('ph-toast-host').textContent;
  d.querySelector('.ph-decision-actions button').click();
  await until(() => !pm.isSaving() && toast().includes('对话中断'), 'decision recorded before admission failed');
  assert.equal(byId('ph-dr-dispatch')?.textContent, '交给贾维斯安排');
  byId('ph-dr-title').value = '还没保存的标题';
  byId('ph-dr-title').dispatchEvent(new w.Event('input'));
  byId('ph-dr-dispatch').click();
  assert.equal(sent.length, 1);
  assert.match(toast(), /先保存/);
  assert.equal(byId('ph-dr-title').value, '还没保存的标题');
  byId('ph-dr-title').value = '核对选项';
  byId('ph-dr-title').dispatchEvent(new w.Event('input'));
  byId('ph-dr-dispatch').click();
  await until(() => toast().includes('已交给贾维斯安排派单'), 'retry admitted');
  assert.equal(sent.length, 2);
  assert.deepEqual([...sent[1].contextTagIds], ['matter:decision', 'proj:p']);
  assert.match(sent[1].text, /采用横版/);
  assert.equal(writes.length, 1);
  assert.equal(byId('ph-detail-backdrop').hidden, false);
});

test('drawer dispatch opens the prepared chat draft only when no draft would be lost', async t => {
  const { byId, client, writes } = await openInquiryHub(t, '#projects/item/active');
  client.canSubmitFromMatter = () => false;
  byId('input').value = '未发送';
  byId('ph-dr-dispatch').click();
  assert.equal(byId('input').value, '未发送');
  assert.equal(byId('ph-detail-backdrop').hidden, false);
  byId('input').value = '';
  byId('ph-dr-dispatch').click();
  await until(() => !byId('conversation-page').hidden, 'chat draft visible');
  assert.match(byId('input').value, /优化动效/);
  assert.deepEqual(writes, []);
});

test('resuming from the hub requires a choice when several tasks have no current selection', async t => {
  const data = inquiryHubData();
  data.matters.push({ id: 'paused', projectId: 'p', title: '继续处理', status: 'paused',
    activeWorkRef: null, workRefs: ['JW-first', 'JW-second'] });
  const { d, byId, writes } = await openInquiryHub(t, '#projects/p/p', data);
  d.querySelector('.ph-focus-row[data-ph-item-id="paused"] .ph-hover-act').click();
  await until(() => byId('pm-confirm-resume-btn'), 'inline resume selector visible');
  assert.equal(d.querySelector('[aria-label="选择要恢复的任务"]').value, '');
  assert.ok(byId('pm-confirm-resume-btn').disabled);
  assert.deepEqual(writes, []);
});

test('drawer rework opens the inline review form after navigation without focusing or overwriting chat', async t => {
  const data = inquiryHubData();
  data.matters.push({ id: 'review', projectId: 'p', title: '核对交付', status: 'attention', actionType: 'accept',
    activeWorkRef: 'JW-review', workRefs: ['JW-review'] });
  const { w, d, byId, writes } = await openInquiryHub(t, '#projects/item/review', data);
  const input = byId('input');
  input.value = '尚未发送的对话草稿';
  let focused = false;
  input.addEventListener('focus', () => { focused = true; });
  const reject = () => [...d.querySelectorAll('.ph-decision-actions button')].find(b => b.textContent === '退回修改').click();
  byId('ph-dr-title').value = '修改中的标题';
  byId('ph-dr-title').dispatchEvent(new w.Event('input', { bubbles: true }));
  reject();
  assert.equal(byId('ph-unsaved-backdrop').hidden, false);
  byId('ph-unsaved-stay').click();
  assert.equal(byId('ph-dr-title').value, '修改中的标题');
  assert.equal(w.location.hash, '#projects/item/review');
  reject();
  byId('ph-unsaved-discard').click();
  await until(() => !byId('conversation-page').hidden && byId('pm-direct-response'), 'inline rework form visible');
  assert.equal(w.location.hash, '');
  assert.equal(byId('ph-detail-backdrop').hidden, true);
  assert.equal(byId('pm-direct-response').getAttribute('aria-label'), '修改要求');
  assert.equal(d.querySelector('.pm-sheet-title').textContent, '核对交付');
  assert.equal(input.value, '尚未发送的对话草稿');
  assert.equal(focused, false);
  byId('pm-sheet-back-btn').click();
  // A drawer entered while already on the workbench will not get a hashchange.
  w.projectHubUI.enter('#projects/item/review');
  reject();
  assert.equal(byId('pm-direct-response').getAttribute('aria-label'), '修改要求');
  assert.deepEqual(writes, []);
});

test('drawer navigation never overrides a later open, close or route, including when already at home', async t => {
  const data = inquiryHubData();
  data.matters.push({ id: 'review', projectId: 'p', title: '核对交付', status: 'attention', actionType: 'accept',
    activeWorkRef: 'JW-review', workRefs: ['JW-review'] });
  const { w, d, byId, pm } = await openInquiryHub(t, '#projects/item/review', data);
  pm.openMatterAfterNav('review', 'rework');
  w.location.hash = '';
  pm.openMatter('active');
  await until(() => !byId('conversation-page').hidden, 'home route activated');
  await delay(10);
  assert.equal(d.querySelector('.pm-sheet-title')?.textContent, '优化动效');
  pm.closeSheet();
  pm.openMatterAfterNav('review', 'rework');
  await delay(10);
  assert.equal(byId('pm-direct-response')?.getAttribute('aria-label'), '修改要求');
  pm.openMatterAfterNav('active');
  pm.closeSheet();
  await delay(10);
  assert.equal(pm.isSheetOpen(), false);
  w.location.hash = '#projects/item/review';
  await until(() => !byId('ph-detail-backdrop').hidden, 'review drawer reopened');
  pm.openMatterAfterNav('review', 'rework');
  w.addEventListener('hashchange', () => { w.location.hash = '#settings'; }, { once: true });
  w.location.hash = '';
  await until(() => w.location.hash === '#settings', 'another route selected');
  assert.equal(pm.isSheetOpen(), false);
});

for (const [action, milestone, label] of [
  ['merge', '合并 main', '确认其余版本合并'], ['deploy', '更新生产', '确认其余版本上线'],
]) test('drawer and sheet confirm only remaining PRs at the same milestone for ' + action, async t => {
  const data = inquiryHubData();
  data.matters.push({ id: 'review', projectId: 'p', title: '核对交付', status: 'attention', actionType: 'accept',
    targetMilestone: milestone, activeWorkRef: 'JW-review', workRefs: ['JW-review'] });
  const { w, d, pm, client, byId } = await openInquiryHub(t, '#projects/item/review', data);
  const pending = { repository: 'team/web', prNumber: 42, action, baseRef: 'main',
    baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: 'd'.repeat(64) };
  const settled = { repository: 'team/app', prNumber: 41, action };
  const api = client.api, requests = [], prompts = [];
  client.api = async (path, method, body) => {
    if (method === 'POST') {
      requests.push({ path, body: structuredClone(body) });
      throw new Error('版本已更新，请重新确认');
    }
    const view = await api(path, method, body);
    if (path === '/api/projects-matters') Object.assign(view.matters.find(m => m.id === 'review'),
      { releaseCandidate: pending, settledReleaseCandidates: [settled] });
    return view;
  };
  await pm.refresh({ force: true });
  w.confirm = message => { prompts.push(message); return true; };
  const advance = [...d.querySelectorAll('.ph-decision-actions button')].find(b => b.textContent === label);
  assert.ok(advance, label);
  advance.click();
  await until(() => !pm.isSaving(), 'drawer confirmation sent');
  byId('ph-dr-open-chat').click();
  await until(() => !byId('conversation-page').hidden && byId('pm-accept-next-btn'), 'workbench review visible');
  assert.equal(byId('pm-accept-next-btn').textContent, label);
  byId('pm-accept-next-btn').click();
  await until(() => !pm.isSaving(), 'sheet confirmation sent');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], prompts[1]);
  assert.equal(requests.length, 2);
  for (const { path, body } of requests) {
    assert.equal(path, '/api/matters/review/review');
    assert.equal(body.decision, 'accept_advance');
    assert.equal(body.nextMilestone, milestone);
    assert.equal(body.confirmedRelease, true);
    assert.deepEqual(body.releaseCandidate, pending);
    assert.equal(body.settledReleaseCandidates, undefined);
  }
});

test('overview accepts reported and manual work once each and leaves the next action enabled', async t => {
  const data = inquiryHubData();
  data.matters.push(
    { id: 'report', projectId: 'p', title: '检查格式', status: 'attention', actionType: 'accept',
      options: [{ id: 'old', title: '旧选项', recommended: true }] },
    { id: 'manual', projectId: 'p', title: '核对显示', status: 'attention', actionType: null,
      shortSub: '已交付，待你验收',
      activeWorkRef: 'JW-sample-review', verificationWorkRefs: ['JW-sample-review'], workRefs: ['JW-sample-review'] },
  );
  const { d, byId, pm, writes } = await openInquiryHub(t, '#projects/p/p', data, {
    inspectWork: workRef => ({ workRef, status: 'completed', canSubmit: false }),
  });
  byId('ph-subtab-overview').click();
  const saving = [];
  d.addEventListener('jarvis:matters-updated', () => saving.push(pm.isSaving()));
  const action = id => d.querySelector('[data-ph-ov-item="' + id + '"] button');
  for (const id of ['report', 'manual']) {
    const button = action(id);
    assert.equal(button.textContent, '验收通过');
    assert.match(button.closest('.ph-ov-list-row').textContent, /核对后验收/);
    assert.match(button.title, /暂未生成自动实测记录.*亲自核对/);
    assert.match(button.getAttribute('aria-label'), /暂未生成自动实测记录.*亲自核对.*验收通过/);
    assert.ok(button.getAttribute('aria-label').includes(pm.getMatter(id).title));
    assert.equal(button.disabled, false);
    button.click();
    assert.equal(button.disabled, true);
    button.click();
    await until(() => !pm.isSaving(), 'overview acceptance saved');
    assert.equal(pm.getMatter(id).status, 'done');
    assert.equal(pm.getMatter(id).decisions.length, 0);
    assert.equal(action(id), null);
    assert.equal(byId('ph-detail-backdrop').hidden, true);
    assert.equal(action('inbox').disabled, false);
  }
  assert.deepEqual(saving, [false, false]);
  assert.deepEqual(writes.map(w => [w.decision, w.path, w.workRef]), [
    ['accept_done', '/api/matters/report/review', undefined],
    ['accept_done', '/api/matters/manual/review', 'JW-sample-review'],
  ]);
});

test('drawer acceptance keeps edits made before and during the request and saves them against the accepted status', async t => {
  const data = inquiryHubData();
  data.matters.push({ id: 'review', projectId: 'p', title: '检查表格', status: 'attention', actionType: 'accept' });
  const { w, byId, pm, writes } = await openInquiryHub(t, '#projects/item/review', data);
  const edit = (id, value) => {
    byId(id).value = value;
    byId(id).dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  edit('ph-dr-title', '核对表格格式');
  assert.equal(w.projectHubUI.isDirty(), true);
  byId('pm-accept-done-btn').click();
  assert.equal(pm.isSaving(), true);
  edit('ph-dr-note', '后续核对页码');
  await until(() => !pm.isSaving(), 'acceptance saved');
  assert.equal(pm.getMatter('review').status, 'done');
  assert.equal(pm.getMatter('review').title, '检查表格');
  assert.equal(byId('ph-dr-status').value, 'done');
  assert.equal(byId('ph-dr-title').value, '核对表格格式');
  assert.equal(byId('ph-dr-note').value, '后续核对页码');
  assert.equal(w.projectHubUI.isDirty(), true);
  assert.match(byId('ph-toast-host').textContent, /验收通过.*已完成.*未保存.*保留/);
  byId('ph-dr-save').click();
  await until(() => !pm.isSaving(), 'local edits saved separately');
  assert.deepEqual(writes.map(w => w.decision ?? w.action), ['accept_done', 'update']);
  assert.equal(pm.getMatter('review').status, 'done');
  assert.equal(pm.getMatter('review').title, '核对表格格式');
  assert.equal(pm.getMatter('review').note, '后续核对页码');
  assert.equal(w.projectHubUI.isDirty(), false);
});

for (const race of ['same revision', 'newer revision', 'different conversation']) {
  test('drawer retains edits when a GET overtakes a committed acceptance (' + race + ')', async t => {
    const data = inquiryHubData();
    data.matters.push({ id: 'review', projectId: 'p', title: '核对目录', status: 'attention', actionType: 'accept' });
    const { w, byId, pm, store, writes, client } = await openInquiryHub(t, '#projects/item/review', data);
    let revision;
    const release = Promise.withResolvers();
    const api = client.api;
    client.api = async (...args) => {
      const view = await api(...args);
      if (args[2]?.decision === 'accept_done') {
        revision = view.revision;
        await release.promise;
      }
      return view;
    };
    const edit = (id, text) => {
      byId(id).value = text;
      byId(id).dispatchEvent(new w.Event('input', { bubbles: true }));
    };
    edit('ph-dr-title', '我的目录');
    byId('pm-accept-done-btn').click();
    await until(() => Number.isSafeInteger(revision), 'review committed before its reply is delivered');
    if (race === 'different conversation') client.state.binding = { conversationId: 'other-sample', generation: 1 };
    if (race === 'newer revision') {
      await mutateMatter(store, { action: 'update', revision, id: 'review', note: '另一窗口补充的备注',
        nextAction: '补充日期', targetMilestone: '交互 Demo', depIds: ['done'] });
    }
    assert.equal((await pm.refresh({ force: true })).ok, true);
    assert.equal(pm.isSaving(), true);
    assert.equal(pm.getMatter('review').status, 'done');
    const latestRevision = pm.getState().revision;
    edit('ph-dr-scope', '核对所有目录项');
    release.resolve();
    await until(() => !pm.isSaving(), 'delayed acceptance reply returned');
    assert.equal(byId('ph-dr-title').value, '我的目录');
    assert.equal(byId('ph-dr-scope').value, '核对所有目录项');
    assert.equal(w.projectHubUI.isDirty(), true);
    if (race === 'different conversation') {
      byId('ph-dr-save').click();
      await delay(0);
      assert.deepEqual(writes.map(w => w.decision), ['accept_done']);
      return;
    }
    assert.equal(byId('ph-dr-status').value, 'done');
    assert.equal(byId('ph-dr-save').disabled, false);
    assert.match(byId('ph-toast-host').textContent, /未保存.*保留/);
    byId('ph-dr-save').click();
    await until(() => !pm.isSaving(), 'draft saved at latest revision');
    assert.deepEqual(writes.map(w => w.decision ?? w.action), ['accept_done', 'update']);
    assert.equal(writes[1].revision, latestRevision);
    const saved = pm.getMatter('review');
    assert.equal(saved.status, 'done');
    assert.equal(saved.title, '我的目录');
    assert.equal(saved.scope, '核对所有目录项');
    assert.equal(w.projectHubUI.isDirty(), false);
    if (race === 'newer revision') {
      assert.equal(saved.note, '另一窗口补充的备注');
      assert.equal(saved.nextAction, '补充日期');
      assert.equal(saved.targetMilestone, '交互 Demo');
      assert.deepEqual([...saved.depIds], ['done']);
    }
  });
}

for (const reopen of ['before', 'after']) test('rebuilt drawer opens audit ' + reopen + ' the original request resolves', async t => {
  const data = inquiryHubData();
  const workRef = 'JW-sample-audit';
  Object.assign(data.matters.find(m => m.id === 'active'), {
    workRefs: [workRef], activeWorkRef: workRef, createdAt: '2026-01-01T00:00:00Z',
  });
  const { w, byId, pm } = await openInquiryHub(t, '#projects/item/active', data);
  const pending = Promise.withResolvers();
  const fetch = w.fetch;
  let calls = 0;
  w.fetch = async (path, init) => {
    if (path !== '/api/projects-matters/matters/active/audit') return fetch(path, init);
    calls++;
    await pending.promise;
    return Response.json({
      tickets: [{ workRef, organizationName: '示例小组', status: '已处理' }],
      files: [{ title: '示例表格', url: '/jarvis/api/system/sample/artifacts/task/table.csv' }],
    });
  };
  const details = () => byId('ph-dr-audit-details');
  const initial = details();
  initial.open = true;
  await until(() => calls === 1, 'audit request started');
  await pm.refresh({ force: true });
  assert.equal(initial.isConnected, false);
  assert.match(details().textContent, /正在读取/);
  if (reopen === 'before') {
    details().open = true;
    await delay(0);
  }
  pending.resolve();
  await delay(0);
  if (reopen === 'after') details().open = true;
  await until(() => details().textContent.includes('示例表格'), 'cached audit visible in current drawer');
  assert.match(details().textContent, /示例小组/);
  assert.doesNotMatch(details().textContent, /正在读取/);
  assert.equal(calls, 1);
});

test('an older audit cannot replace the results for a changed work reference', async t => {
  const data = inquiryHubData();
  const updateRef = (matter, ref) => Object.assign(matter, { workRefs: [ref], activeWorkRef: ref });
  updateRef(data.matters.find(m => m.id === 'active'), 'JW-sample-old');
  const { w, byId, pm, store } = await openInquiryHub(t, '#projects/item/active', data);
  const pending = Promise.withResolvers();
  const fetch = w.fetch;
  let calls = 0;
  w.fetch = async (path, init) => {
    if (!path.endsWith('/active/audit')) return fetch(path, init);
    if (++calls === 1) return pending.promise;
    return Response.json({ tickets: [{ workRef: 'JW-sample-current' }] });
  };
  const details = () => byId('ph-dr-audit-details');
  details().open = true;
  await until(() => calls === 1, 'first audit started');
  const { revision, value } = store.setting('projects-matters');
  updateRef(value.matters.find(m => m.id === 'active'), 'JW-sample-current');
  store.save('projects-matters', revision, value);
  await pm.refresh({ force: true });
  details().open = true;
  await until(() => details().textContent.includes('JW-sample-current'), 'new audit visible');
  pending.resolve(Response.json({ tickets: [{ workRef: 'JW-sample-old' }] }));
  await delay(0);
  byId('ph-dr-status').dispatchEvent(new w.Event('change'));
  details().open = true;
  await delay(0);
  assert.match(details().textContent, /JW-sample-current/);
  assert.doesNotMatch(details().textContent, /JW-sample-old/);
  assert.equal(calls, 2);
});

test('inbox moves preserve the current status and never dispatch an unanswered request', async t => {
  const data = inquiryHubData();
  for (const status of ['attention', 'paused', 'idea']) {
    data.matters.push({ id: 'move-' + status, title: '检查表格', status,
      ...(status === 'attention' && { actionType: 'clarify', activeQuestionId: 'question', needAction: '请补充日期' }) });
  }
  const { d, pm, writes } = await openInquiryHub(t, '#projects/p/p', data);
  d.querySelector('[data-ph-project-tab="__inbox__"]').click();
  for (const status of ['attention', 'paused', 'idea']) {
    const id = 'move-' + status;
    const row = d.querySelector('.ph-inbox-row[data-ph-item-id="' + id + '"]');
    const button = text => [...row.querySelectorAll('button')].find(b => b.textContent === text);
    assert.equal(Boolean(button('移入并交给贾维斯')), status !== 'attention');
    const target = row.querySelector('select').value;
    button('移入').click();
    await until(() => !pm.isSaving(), 'inbox move saved');
    assert.equal(writes.at(-1).action, 'assign');
    assert.equal(Object.hasOwn(writes.at(-1), 'targetStatus'), false);
    assert.equal(pm.getMatter(id).projectId, target);
    assert.equal(pm.getMatter(id).status, status);
    assert.equal(row.isConnected, false);
  }
  assert.equal(writes.length, 3);
  assert.equal(pm.getMatter('move-attention').actionType, 'clarify');
  assert.equal(pm.getMatter('move-attention').activeQuestionId, 'question');
  assert.equal(pm.getMatter('move-attention').needAction, '请补充日期');
});

test('a clean drawer follows live updates while an edited draft keeps its comparison base and scroll position', async t => {
  const { w, d, byId, pm, writes, store } = await openInquiryHub(t, '#projects/item/active');
  const body = () => byId('ph-drawer-body');
  const title = () => byId('ph-dr-title');
  const update = async text => {
    await mutateMatter(store, { action: 'update', id: 'active', title: text, revision: pm.getState().revision });
    await pm.refresh({ force: true });
  };
  title().focus();
  title().setSelectionRange(1, 2);
  body().scrollTop = 184;
  await update('新的标题');
  assert.equal(title().value, '新的标题');
  assert.equal(d.activeElement, title());
  assert.equal(title().selectionStart, 1);
  assert.equal(title().selectionEnd, 2);
  assert.equal(body().scrollTop, 184);
  assert.equal(w.projectHubUI.isDirty(), false);
  const note = byId('ph-dr-note');
  note.value = '补充说明';
  note.dispatchEvent(new w.Event('input', { bubbles: true }));
  byId('ph-dr-save').click();
  await until(() => !pm.isSaving(), 'save on newest snapshot');
  assert.equal(writes.length, 1);
  assert.equal(pm.getMatter('active').title, '新的标题');
  assert.equal(pm.getMatter('active').note, '补充说明');
  assert.equal(body().scrollTop, 184);
  assert.equal(byId('ph-dr-save').disabled, false);
  assert.equal(w.projectHubUI.isDirty(), false);

  title().value = '未保存的标题';
  title().dispatchEvent(new w.Event('input', { bubbles: true }));
  body().scrollTop = 92;
  await update('另一窗口的标题');
  assert.equal(title().value, '未保存的标题');
  assert.equal(w.projectHubUI.isDirty(), true);
  assert.equal(body().scrollTop, 92);
  byId('ph-dr-save').click();
  await delay(0);
  assert.equal(writes.length, 1, 'a real edit cannot silently overwrite the concurrent update');
  assert.equal(pm.getMatter('active').title, '另一窗口的标题');
  assert.equal(title().value, '未保存的标题');
  assert.equal(body().scrollTop, 92);
  w.projectHubUI.enter('#projects/item/legacy');
  assert.equal(body().scrollTop, 0);
});

test('a rejected acceptance unlocks controls rebuilt during the request and keeps the focused draft', async t => {
  const data = inquiryHubData();
  data.matters.push({ id: 'review', projectId: 'p', title: '核对结果', status: 'attention',
    actionType: 'accept', depIds: ['active'] });
  const { w, d, byId, pm, writes } = await openInquiryHub(t, '#projects/item/review', data);
  byId('pm-accept-done-btn').click();
  assert.equal(pm.isSaving(), true);
  byId('ph-dr-status').value = 'paused';
  byId('ph-dr-status').dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.equal(byId('ph-dr-save').disabled, true);
  byId('ph-dr-title').focus();
  byId('ph-dr-title').value = '核对更新后的结果';
  byId('ph-dr-title').dispatchEvent(new w.Event('input', { bubbles: true }));
  await until(() => !pm.isSaving(), 'unmet dependency rejected');
  assert.deepEqual(writes.map(w => w.decision), ['accept_done']);
  assert.equal(pm.getMatter('review').status, 'attention');
  assert.equal(byId('ph-dr-save').disabled, false);
  assert.equal(byId('pm-accept-done-btn').disabled, false);
  assert.equal(byId('ph-dr-status').value, 'paused');
  assert.equal(byId('ph-dr-title').value, '核对更新后的结果');
  assert.equal(d.activeElement, byId('ph-dr-title'));
  assert.equal(w.projectHubUI.isDirty(), true);
});

test('undoing a local edit after a remote change allows review and retry without a stale-card loop', async t => {
  const { w, byId, pm, store, writes } = await openInquiryHub(t, '#projects/item/active');
  const field = byId('ph-dr-title');
  const original = field.value;
  field.focus();
  field.value = '本地编辑';
  field.dispatchEvent(new w.Event('input'));
  await mutateMatter(store, { action: 'update', id: 'active', revision: pm.getState().revision, title: '新标题' });
  await pm.refresh();
  assert.equal(byId('ph-dr-title'), field);
  field.value = original;
  field.dispatchEvent(new w.Event('input'));
  assert.equal(w.projectHubUI.isDirty(), false);
  byId('ph-dr-done').click();
  assert.deepEqual(writes, [], 'the changed record must be shown before the user can act');
  assert.equal(byId('ph-dr-title').value, '新标题');
  byId('ph-dr-done').click();
  await until(() => !pm.isSaving(), 'retry with the latest record');
  assert.deepEqual(writes.map(w => [w.path, w.markDone]), [['/api/matters/active/complete', true]]);
  assert.equal(pm.getMatter('active').status, 'done');
  assert.equal(pm.getMatter('active').title, '新标题');
});

test('failed batch dispatch from the drawer restores a paused matter with its pending request', async t => {
  const data = inquiryHubData();
  data.projects[0].createdAt = '2026-12-01T00:00:00.000Z';
  data.matters.push({ id: 'paused', projectId: 'p', title: '核对提醒', status: 'paused', needAction: '请核对', shortSub: '已暂停' });
  const { w, byId, pm, store, writes } = await openInquiryHub(t, '#projects/item/paused', data);
  const settled = Promise.withResolvers();
  w.jarvis = {
    canSubmitFromMatter: () => true,
    submitFromMatter: async () => ({ submitted: true, admitted: Promise.resolve({ ok: true }), settled: settled.promise }),
  };
  assert.equal(byId('ph-dr-status').value, 'paused');
  byId('ph-dr-save-dispatch').click();
  const toast = () => byId('ph-toast-host').textContent;
  await until(() => toast() === '已发给贾维斯，等待确认安排', 'paused matter sent');
  assert.equal(pm.getMatter('paused').status, 'active');
  settled.resolve({ ok: false, hasWork: false, error: '对话失败' });
  await until(() => toast().includes('恢复'), 'paused matter rollback');
  assert.deepEqual(writes.map(write => write.action), ['update', 'batch_dispatch', 'update']);
  assert.equal(pm.getMatter('paused').status, 'paused');
  assert.equal(pm.getMatter('paused').needAction, '请核对');
  const saved = (await readProjectsMattersView(store)).matters.find(m => m.id === 'paused');
  assert.equal(saved.status, 'paused');
  assert.equal(saved.needAction, '请核对');
  assert.equal(saved.shortSub, '已暂停');
  assert.match(toast(), /已恢复事项原状态/);
});

for (const failure of ['partial', 'conflict', 'new work', 'summary changed', 'request changed', 'grant revoked']) test('batch dispatch distinguishes pending delivery and restore outcome: ' + failure, async t => {
  const data = inquiryHubData();
  Object.assign(data.matters.find(m => m.id === 'legacy'), { involvement: 'auto', shortSub: '待复核布局' });
  data.matters.push({ id: 'second', projectId: 'p', status: 'plan', title: '更新说明', shortSub: '待补图片' });
  const { w, d, byId, pm, store } = await openInquiryHub(t, '#projects/p/p', data);
  await mutateMatter(store, { revision: pm.getState().revision, action: 'update', id: 'second', involvement: 'auto' });
  await pm.refresh({ force: true });
  const originalGrant = pm.getMatter('second').autonomyGrant.id;
  assert.equal(pm.getMatter('legacy').autonomyGranted, false);
  assert.equal(pm.getMatter('second').autonomyGranted, true);
  const settled = Promise.withResolvers();
  w.jarvis = {
    canSubmitFromMatter: () => true,
    submitFromMatter: async () => ({ submitted: true, admitted: Promise.resolve({ ok: true }), settled: settled.promise }),
  };
  for (const id of ['legacy', 'second']) {
    const check = d.querySelector(`.ph-plan-row[data-ph-item-id="${id}"] .ph-row-check`);
    check.checked = true;
    check.dispatchEvent(new w.Event('change', { bubbles: true }));
  }
  byId('ph-batch-dispatch').click();
  const toast = () => byId('ph-toast-host').textContent;
  await until(() => toast() === '已发给贾维斯，等待确认安排', 'waiting for dispatch confirmation');
  assert.equal(pm.getMatter('legacy').status, 'active');
  assert.equal(pm.getMatter('second').status, 'active');
  assert.equal(pm.getMatter('legacy').autonomyGranted, false, 'preparing a message cannot authorize a legacy matter');
  assert.equal(pm.getMatter('second').autonomyGrant.id, originalGrant);
  const send = pm.sendMutation;
  let attempts = 0;
  pm.sendMutation = async (endpoint, payload, original) => {
    if (payload.id === 'second' && ++attempts === 1) {
      if (failure === 'partial') return { ok: false };
      if (failure !== 'conflict') {
        const { revision, value } = store.setting('projects-matters');
        const current = value.matters.find(m => m.id === 'second');
        if (failure === 'new work') {
          current.workRefs = ['JW-abc000000001'];
          current.activeWorkRef = current.workRefs[0];
        } else {
          current.status = 'plan'; // The status alone now looks restored.
          if (failure === 'summary changed') current.shortSub = '其他窗口更新的说明';
          else if (failure === 'request changed') current.needAction = '请核对新版本';
          else delete current.autonomyGrant;
        }
        store.save('projects-matters', revision, value);
        await pm.refresh({ force: true });
      }
      return { ok: false, conflict: true };
    }
    return send(endpoint, payload, original);
  };
  settled.resolve({ ok: false, hasWork: false, error: '对话失败' });
  await until(() => toast().includes('恢复'), 'restore outcome');
  assert.equal(pm.getMatter('legacy').status, 'plan');
  assert.equal(pm.getMatter('legacy').autonomyGranted, false);
  assert.equal(pm.getMatter('legacy').shortSub, '待复核布局');
  const saved = await readProjectsMattersView(store);
  const second = saved.matters.find(m => m.id === 'second');
  assert.equal(second.autonomyGranted, failure !== 'grant revoked');
  assert.equal(second.autonomyGrant?.id, failure === 'grant revoked' ? undefined : originalGrant);
  assert.equal(second.shortSub, failure === 'summary changed' ? '其他窗口更新的说明' : '待补图片');
  if (failure === 'conflict') {
    assert.equal(attempts, 2);
    assert.match(toast(), /已恢复事项原状态/);
    assert.equal(pm.getMatter('second').status, 'plan');
  } else {
    assert.equal(attempts, 1);
    assert.match(toast(), /部分事项未能恢复，请刷新核对/);
    assert.doesNotMatch(toast(), /已恢复事项原状态/);
    assert.equal(pm.getMatter('second').status, ['summary changed', 'request changed', 'grant revoked'].includes(failure) ? 'plan' : 'active');
    if (failure === 'request changed') assert.equal(second.needAction, '请核对新版本');
    if (failure === 'new work') assert.equal(pm.getMatter('second').activeWorkRef, 'JW-abc000000001');
  }
});

test('Inquiry UI: project lists, counts, inbox, overview and top navigation only include formal tasks', async t => {
  const { d, byId, pm } = await openInquiryHub(t, '#projects/p/p');
  const tab = id => d.querySelector(`[data-ph-project-tab="${id}"]`);
  const inner = id => d.querySelector(`[data-ph-inner-tab="${id}"]`);
  const listedIds = () => [...d.querySelectorAll('#ph-project-body [data-ph-item-id]')].map(el => el.dataset.phItemId);
  assert.equal(tab('p').querySelector('.ph-proj-tab-count').textContent, '2');
  assert.equal(tab('p').querySelector('.ph-proj-tab-warn'), null);
  assert.equal(tab('other').querySelector('.ph-proj-tab-warn'), null);
  assert.equal(tab('__inbox__').querySelector('.ph-proj-tab-count').textContent, '1');
  assert.equal(inner('work').querySelector('.ph-inner-tab-cnt').textContent, '2');
  assert.equal(inner('done').querySelector('.ph-inner-tab-cnt').textContent, '1');
  assert.deepEqual(listedIds(), ['active', 'legacy']);
  assert.doesNotMatch(byId('ph-project-body').textContent, /核实状态/);
  d.querySelector('[data-ph-item-id="active"]').click();
  assert.ok(byId('ph-dr-milestone'));
  assert.doesNotMatch(byId('ph-detail-backdrop').textContent, /核实状态/);
  byId('ph-close-drawer').click();
  inner('done').click();
  assert.deepEqual(listedIds(), ['done']);
  tab('__inbox__').click();
  assert.deepEqual(listedIds(), ['inbox']);
  assert.match(byId('ph-project-body').textContent, /1 条待整理/);

  byId('ph-subtab-overview').click();
  await pm.refresh();
  assert.equal(byId('ph-overview-badge').textContent, '1');
  assert.deepEqual([...d.querySelectorAll('[data-ph-ov-item]')].map(el => el.dataset.phOvItem), ['inbox']);
  assert.doesNotMatch(byId('ph-overview-body').textContent, /核实状态/);
  assert.equal(d.querySelector('[data-ph-ov-proj="p"] .ph-ov-status-col').textContent, '推进中：优化动效');
  assert.equal(d.querySelector('[data-ph-ov-proj="p"] .ph-ov-count-col').textContent, '2 项');
  assert.equal(d.querySelector('[data-ph-ov-proj="__inbox__"] .ph-ov-count-col').textContent, '1 条');
  assert.equal(byId('context-toggle').querySelector('.pm-toggle-badge').textContent, '1');
  for (const badge of d.querySelectorAll('#nav-projects-badge, [data-projects-nav-badge]')) {
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, byId('ph-overview-badge').textContent);
  }
});

test('Inquiry UI: saving a note or title never reconfirms autonomy, while explicit changes still save', async t => {
  const data = inquiryHubData();
  for (const id of ['active', 'q-active']) {
    Object.assign(data.matters.find(m => m.id === id), { involvement: 'auto', autonomyGranted: false });
  }
  const { w, byId, pm, writes, store } = await openInquiryHub(t, '#projects/p/p', data);
  const edit = async (field, value) => {
    const control = byId(field);
    control.value = value;
    control.dispatchEvent(new w.Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    const before = writes.length;
    byId('ph-dr-save').click();
    await until(() => writes.length > before && !pm.isSaving(), 'drawer update received');
    return writes.at(-1);
  };
  for (const [id, field] of [['active', 'ph-dr-title'], ['q-active', 'ph-dr-note']]) {
    w.projectHubUI.enter('#projects/item/' + id);
    assert.equal(pm.getMatter(id).autonomyGranted, false);
    const payload = await edit(field, '仅修改文字');
    assert.equal(payload.action, 'update');
    assert.equal(Object.hasOwn(payload, 'involvement'), false);
    const saved = (await readProjectsMattersView(store)).matters.find(m => m.id === id);
    assert.equal(saved[field === 'ph-dr-note' ? 'note' : 'title'], '仅修改文字');
    assert.equal(saved.involvement, 'auto');
    assert.equal(saved.autonomyGranted, false);
  }
  assert.equal((await edit('ph-dr-involvement', 'deep')).involvement, 'deep');
  assert.equal(pm.getMatter('q-active').involvement, 'deep');
  assert.equal((await edit('ph-dr-involvement', 'auto')).involvement, 'auto');
  assert.equal(pm.getMatter('q-active').autonomyGranted, true);
});

test('Inquiry UI: only previously assigned external projects appear, and switching a task to external omits hidden involvement', async t => {
  const data = inquiryHubData();
  data.projects.push({ id: 'ext', name: '外部', mode: 'external' }, { id: 'ext2', name: '其他外部', mode: 'external' });
  data.matters.find(m => m.id === 'q-done').projectId = 'ext';
  const { w, byId, pm, writes } = await openInquiryHub(t, '#projects/item/q-active', data);
  const projects = () => [...byId('ph-dr-project').options].map(option => option.value);
  assert.ok(projects().includes('p') && !projects().includes('ext'));
  w.projectHubUI.enter('#projects/item/q-done');
  assert.equal(byId('ph-dr-project').value, 'ext');
  assert.ok(!projects().includes('ext2'));
  assert.equal(byId('ph-dr-involvement'), null);

  w.projectHubUI.enter('#projects/item/active');
  byId('ph-dr-involvement').value = 'auto';
  byId('ph-dr-involvement').dispatchEvent(new w.Event('change'));
  byId('ph-dr-project').value = 'ext';
  byId('ph-dr-project').dispatchEvent(new w.Event('change'));
  assert.equal(byId('ph-dr-involvement'), null);
  byId('ph-dr-save').click();
  await until(() => writes.length && !pm.isSaving(), 'external assignment saved');
  assert.equal(pm.getMatter('active').projectId, 'ext');
  assert.equal(Object.hasOwn(writes[0], 'involvement'), false);
  assert.notEqual(pm.getMatter('active').autonomyGranted, true);
});

test('Inquiry UI: save preserves the draft without a PUT if the selected project became external', async t => {
  const data = inquiryHubData();
  const inquiry = data.matters.find(m => m.id === 'q-active');
  inquiry.createdAt = inquiry.updatedAt = '2026-12-24T00:00:00.000Z';
  const { w, byId, pm, writes, store } = await openInquiryHub(t, '#projects/item/q-active', data);
  const original = pm.getMatter(inquiry.id);
  byId('ph-dr-project').value = 'other';
  byId('ph-dr-project').dispatchEvent(new w.Event('change'));
  const note = byId('ph-dr-note');
  note.focus(); // Keep the existing drawer mounted during the background refresh.
  note.value = '保留这条草稿';
  note.dispatchEvent(new w.Event('input'));
  await mutateProject(store, { action: 'update', revision: pm.getState().revision, id: 'other', mode: 'external' });
  await pm.refresh();
  assert.equal(pm.getProject('other').mode, 'external');
  assert.deepEqual(pm.getMatter(inquiry.id), original);
  byId('ph-dr-save').click();
  assert.deepEqual(writes, []);
  assert.equal(byId('ph-toast-host').textContent, '这个项目已改为手动跟进。仅查询的事项需要 AI 协作，请选择其他项目。');
  assert.equal(byId('ph-detail-backdrop').hidden, false);
  assert.equal(byId('ph-dr-note').value, '保留这条草稿');
  assert.equal(byId('ph-dr-project').value, 'other');
  assert.equal(pm.getMatter('q-active').projectId, 'p');
});

test('Inquiry UI: pending autonomy needs an explicit checkbox and one save to reconfirm', async t => {
  const data = inquiryHubData();
  Object.assign(data.matters.find(m => m.id === 'q-active'), { involvement: 'auto', autonomyGranted: false });
  const { w, byId, pm, writes, store } = await openInquiryHub(t, '#projects/item/q-active', data);
  const confirm = () => byId('ph-dr-reconfirm-autonomy');
  assert.equal(byId('ph-dr-involvement').selectedOptions[0].textContent, '自动推进待确认');
  assert.equal(confirm().checked, false);
  assert.match(confirm().labels[0].textContent, /重新确认自动推进/);
  assert.equal(w.projectHubUI.isDirty(), false);
  confirm().click();
  assert.equal(w.projectHubUI.isDirty(), true);
  assert.equal(writes.length, 0);
  byId('ph-dr-save').click();
  await until(() => !pm.isSaving() && writes.length === 1, 'explicit reconfirmation saved');
  assert.equal(writes[0].involvement, 'auto');
  assert.equal((await readProjectsMattersView(store)).matters.find(m => m.id === 'q-active').autonomyGranted, true);
  assert.equal(confirm(), null);
  assert.equal(byId('ph-dr-involvement').selectedOptions[0].textContent, '自动推进');
  assert.equal(w.projectHubUI.isDirty(), false);
});

test('Inquiry UI: existing inquiry dependencies remain visible, block completion, and can be removed beyond candidate limits', async t => {
  const data = inquiryHubData();
  data.projects.find(p => p.id === 'other').upstreamDeps = ['q-active'];
  data.matters.find(m => m.id === 'active').depIds = ['q-active', 'q-done'];
  data.matters.find(m => m.id === 'inbox').depIds = ['q-active'];
  data.matters.push({ id: 'idea', projectId: 'p', title: '更换配色', status: 'idea', depIds: ['q-active'] });
  data.matters.unshift(...Array.from({ length: 42 }, (_, i) => ({
    id: 'old-' + i, projectId: 'p', title: '历史事项 ' + i, status: 'done',
  })));
  const { d, byId, pm, store } = await openInquiryHub(t, '#projects/p/p', data);
  const tab = id => d.querySelector(`[data-ph-project-tab="${id}"]`);
  const row = id => d.querySelector(`[data-ph-item-id="${id}"]`);
  const bound = status => [...d.querySelectorAll('.ph-dep-opt')]
    .find(label => label.textContent.includes('核实状态-' + status))?.querySelector('input');
  assert.equal(row('q-active'), null);
  assert.equal(row('active').querySelector('.ph-btn-soft-green').disabled, true);
  assert.equal(row('idea').querySelector('.ph-row-check').disabled, true);
  assert.ok(tab('other').querySelector('.ph-proj-tab-warn'));
  assert.equal(byId('nav-projects-badge').textContent, '2');
  assert.equal(byId('ph-overview-badge').textContent, '2');

  row('active').click();
  assert.equal(byId('ph-dr-done').disabled, true);
  assert.equal(bound('active').checked, true);
  assert.equal(bound('done').checked, true);
  assert.equal(bound('attention'), undefined);
  bound('active').click();
  byId('ph-dr-save').click();
  await until(() => pm.getMatter('active').depIds.length === 1 && !pm.isSaving(), 'item dependency removed');
  assert.deepEqual((await readProjectsMattersView(store)).matters.find(m => m.id === 'active').depIds, ['q-done']);
  assert.equal(bound('active'), undefined);
  assert.equal(byId('ph-dr-done').disabled, false);
  byId('ph-close-drawer').click();
  assert.equal(row('active').querySelector('.ph-btn-soft-green').disabled, false);

  byId('ph-subtab-overview').click();
  assert.equal(d.querySelector('[data-ph-ov-item="inbox"] button').disabled, true);
  assert.equal(d.querySelector('[data-ph-ov-item="q-active"]'), null);
  d.querySelector('[data-ph-ov-proj="other"]').click();
  assert.match(byId('ph-project-body').querySelector('.ph-upstream-strip').textContent, /核实状态-active/);
  d.querySelector('[data-ph-inner-tab="about"]').click();
  assert.match(d.querySelector('.ph-about-val button').textContent, /核实状态-active/);
  byId('ph-edit-project-btn').click();
  assert.equal(bound('active').checked, true);
  assert.equal(bound('done'), undefined);
  bound('active').click();
  byId('ph-project-form').requestSubmit();
  await until(() => byId('ph-project-backdrop').hidden && !pm.isSaving(), 'project dependency removed');
  assert.deepEqual((await readProjectsMattersView(store)).projects.find(p => p.id === 'other').upstreamDeps, []);
  assert.equal(tab('other').querySelector('.ph-proj-tab-warn'), null);
  assert.equal(byId('nav-projects-badge').textContent, '1');
  assert.equal(byId('ph-overview-badge').textContent, '1');

  await mutateMatter(store, { action: 'mark_done', revision: pm.getState().revision, id: 'q-active' });
  await pm.refresh();
  tab('p').click();
  assert.equal(row('idea').querySelector('.ph-row-check').disabled, false);
  byId('ph-subtab-overview').click();
  assert.equal(d.querySelector('[data-ph-ov-item="inbox"] button').disabled, false);
});

test('Inquiry UI: the drawer excludes hidden statuses for new transitions and preserves existing plan and idea values', async t => {
  const { w, byId } = await openInquiryHub(t, '#projects/p/p');
  const options = id => {
    w.projectHubUI.enter('#projects/item/' + id);
    const select = byId('ph-dr-status');
    assert.equal(select.value, id.startsWith('q-') ? id.slice(2) : 'active');
    return [...select.options].map(option => option.value);
  };
  for (const id of ['q-active', 'q-done', 'q-blocked', 'q-attention']) {
    const values = options(id);
    assert.ok(!values.includes('plan') && !values.includes('idea'), id);
    assert.ok(values.includes('active') && values.includes('cancelled'), id);
  }
  for (const id of ['q-plan', 'q-idea']) assert.ok(options(id).includes('active'));
  const task = options('active');
  assert.ok(task.includes('plan') && task.includes('idea'));
});

test('Inquiry UI: direct and workbench routes open the drawer, and trash restores or purges without adding roadmap items', async t => {
  const { w, d, byId, pm, store } = await openInquiryHub(t, '#projects/item/q-done');
  const drawer = byId('ph-detail-backdrop');
  const badge = '.pm-mini-badge.inquiry';
  const trash = byId('ph-trash-backdrop');
  assert.equal(drawer.hidden, false);
  assert.equal(byId('ph-dr-title').value, '核实状态-done');
  assert.equal(drawer.querySelector(badge).textContent, '仅查询');
  assert.equal(byId('ph-dr-milestone'), null);
  assert.equal(w.projectHubUI.isDirty(), false);
  assert.equal(d.querySelector('[data-ph-item-id="q-done"]'), null);
  byId('ph-close-drawer').click();

  w.location.hash = '';
  await until(() => !byId('conversation-page').hidden, 'returned to the workbench');
  byId('context-toggle').click();
  d.querySelector('.pm-matter-row[data-matter-id="q-active"]').click();
  byId('pm-sheet-open-hub-btn').click();
  await until(() => !drawer.hidden && !byId('projects-page').hidden, 'opened from the workbench sheet');
  assert.equal(w.location.hash, '#projects/item/q-active');
  assert.equal(byId('ph-dr-title').value, '核实状态-active');
  assert.equal(byId('ph-dr-milestone'), null);
  assert.equal(byId('ph-dr-save-dispatch'), null);
  byId('ph-dr-note').value = '仅核实';
  byId('ph-dr-note').dispatchEvent(new w.Event('input', { bubbles: true }));
  byId('ph-dr-save').click();
  await until(() => pm.getMatter('q-active')?.note === '仅核实' && !pm.isSaving(), 'inquiry metadata saved');
  assert.equal(pm.getMatter('q-active').targetMilestone, '');
  assert.equal(pm.getMatter('q-active').kind, 'inquiry');
  assert.equal(w.projectHubUI.isDirty(), false);

  const moveToTrash = async () => {
    byId('ph-dr-delete').click();
    await until(() => drawer.hidden && !pm.getMatter('q-active'), 'inquiry deleted');
    assert.equal(byId('ph-trash-btn').textContent, '回收站 · 1');
    byId('ph-trash-btn').click();
    assert.equal(trash.querySelector('.ph-trash-title').textContent, '核实状态-active');
    assert.equal(trash.querySelector(badge).textContent, '仅查询');
  };
  await moveToTrash();
  trash.querySelector('[data-ph-trash-restore]').click();
  await until(() => byId('ph-trash-empty-state'), 'inquiry restored');
  byId('ph-trash-close').click();
  assert.equal(pm.getMatter('q-active').kind, 'inquiry');
  assert.ok(d.querySelector('.pm-matter-row[data-matter-id="q-active"] .pm-mini-badge.inquiry'));
  assert.equal(d.querySelector('[data-ph-item-id="q-active"]'), null);
  w.location.hash = '#projects/item/q-blocked';
  await until(() => byId('ph-dr-title')?.value === '核实状态-blocked', 'unassigned inquiry opened');
  assert.equal(byId('ph-dr-save-dispatch'), null);
  assert.deepEqual([...d.querySelectorAll('.ph-inbox-row')].map(row => row.dataset.phItemId), ['inbox']);
  w.location.hash = '#projects/item/q-active';
  await until(() => byId('ph-dr-title')?.value === '核实状态-active', 'restored inquiry reopened');
  await moveToTrash();
  trash.querySelector('[data-ph-trash-purge]').click();
  await until(() => byId('ph-trash-empty-state'), 'inquiry purged');
  const persisted = await readProjectsMattersView(store);
  assert.equal(persisted.trash.length, 0);
  assert.equal(persisted.matters.some(m => m.id === 'q-active'), false);
  assert.equal(persisted.matters.some(m => m.id === 'active'), true);
});

test('Project Hub UI: topbar switching, SJ/external isolation, quick capture inbox, batch dispatch, drawer deps/logs, overview, XSS, CAS 409 & reload persistence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ph-ui-'));
  const chatBodies = [];
  let failNextUpstream = false;

  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    chatBodies.push(JSON.parse(raw));
    if (failNextUpstream) {
      failNextUpstream = false;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '上游服务暂不可用' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '已收到下发需求，集团贾维斯正在评估与拆解推进。' } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const { app, origin, endpoint, request } = await openMatterServers(t, dir, upstream);
  const requestControl = await createMatterControlTransport({ app, origin, request });
  const modelState = app.store.setting('model');
  app.store.save('model', modelState.revision, {
    ...modelState.value,
    endpoint,
    model: 'ph-ui-model',
    retries: '0',
  });

  const windows = [];
  let forceNextConflict = false;

  async function openPage(hash = '') {
    const html = readFileSync(new URL('index.html', root), 'utf8');
    const dom = new JSDOM(html, { url: origin + (hash || ''), runScripts: 'dangerously', pretendToBeVisual: true });
    const w = dom.window;
    windows.push(w);
    const errors = [];
    w.addEventListener('error', ev => {
      errors.push(String(ev.error || ev.message));
      ev.preventDefault();
    });
    w.fetch = (url, options = {}) => {
      const control = String(url).includes('/api/matters/');
      if (forceNextConflict && control && options.method === 'POST') {
        forceNextConflict = false;
        return Promise.resolve(new Response(JSON.stringify({ error: '项目与事项已在其他窗口更新' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return (control ? requestControl : request)(new URL(url, origin), options);
    };
    w.structuredClone = structuredClone;
    w.TextDecoder = TextDecoder;
    w.Blob = Blob;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    w.HTMLElement.prototype.scrollTo = () => {};
    w.HTMLElement.prototype.scrollIntoView = () => {};
    for (const name of SCRIPTS) {
      const script = w.document.createElement('script');
      script.textContent = readFileSync(new URL(name + '.js', root), 'utf8');
      w.document.body.append(script);
    }
    const byId = id => w.document.getElementById(id);
    const getJarvis = () => w.eval('jarvis');
    await until(() => (
      !byId('settings-form')?.inert
      && w.jarvisProjectsMatters?.getState?.().loaded
      && w.projectHubUI
      && getJarvis().state?.csrf
    ), 'project hub workspace ready');
    return { w, d: w.document, byId, errors, getJarvis };
  }

  t.after(async () => {
    for (const w of windows) {
      try { w.projectHubUI?.leave?.(); } catch {}
      try { w.operationLogsUI?.leave?.(); } catch {}
      try { w.close(); } catch {}
    }
    await app.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const p1 = await openPage();
  const { w, d, byId, errors } = p1;
  const setVal = (el, val) => {
    el.value = val;
    el.dispatchEvent(new w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };

  // 1. Existing UI invariants + Unified right-rail navigation
  assert.equal(d.querySelector('.topbar'), null, 'topbar removed in favor of unified right rail');
  assert.ok(d.querySelector('.right-rail .app-nav [aria-current="page"]')?.textContent.includes('工作台'));
  assert.ok(byId('topbar-projects-link'));
  assert.equal(byId('projects-page').hidden, true);
  assert.equal(byId('conversation-page').hidden, false);

  byId('topbar-projects-link').click();
  await until(() => !byId('projects-page').hidden && w.projectHubUI.isActive(), 'navigated to #projects');
  assert.equal(byId('conversation-page').hidden, true);
  assert.equal(byId('ph-subtab-projects').getAttribute('aria-selected'), 'true');

  // 2. Create SJ project and External project via Modal
  byId('ph-new-project-btn').click();
  await until(() => !byId('ph-project-backdrop').hidden, 'new project modal open');
  setVal(byId('ph-pm-name'), '天天积分');
  setVal(byId('ph-pm-mode'), 'sj');
  setVal(byId('ph-pm-goal'), '打通家长与孩子习惯闭环');
  setVal(byId('ph-pm-groups'), '家长端, 孩子端');
  setVal(byId('ph-pm-guardrail'), '保留历史积分记录');
  byId('ph-project-form').requestSubmit();
  await until(() => byId('ph-project-backdrop').hidden && d.querySelector('[data-ph-project-tab]')?.textContent.includes('天天积分'), 'SJ project created');
  const sjProjId = w.jarvisProjectsMatters.getState().projects.find(p => p.name === '天天积分').id;

  byId('ph-new-project-btn').click();
  await until(() => !byId('ph-project-backdrop').hidden, 'external project modal open');
  setVal(byId('ph-pm-name'), '线下门店合作');
  setVal(byId('ph-pm-mode'), 'external');
  await until(() => !byId('ph-pm-org'), 'external mode hides defaultOrg selector');
  setVal(byId('ph-pm-goal'), '签约 3 家试点门店');
  setVal(byId('ph-pm-groups'), '渠道沟通');
  byId('ph-project-form').requestSubmit();
  await until(() => w.jarvisProjectsMatters.getState().projects.length === 2, 'external project created');
  const extProjId = w.jarvisProjectsMatters.getState().projects.find(p => p.name === '线下门店合作').id;

  // Add a blocked item on the External project via inline form
  byId('ph-toggle-inline-capture').click();
  await until(() => byId('ph-inline-form'), 'inline capture open on external project');
  setVal(byId('ph-inline-title'), '确认合同补充条款');
  setVal(byId('ph-inline-status'), 'blocked');
  byId('ph-inline-form').requestSubmit();
  await until(() => w.jarvisProjectsMatters.getState().matters.some(m => m.title === '确认合同补充条款'), 'external blocked matter saved');
  const extBlockedId = w.jarvisProjectsMatters.getState().matters.find(m => m.title === '确认合同补充条款').id;

  // Switch back to SJ project, add a plan item & an idea item
  d.querySelector(`[data-ph-project-tab="${sjProjId}"]`).click();
  await until(() => d.querySelector('.ph-sheet-title')?.textContent === '天天积分', 'switched to SJ project');
  byId('ph-toggle-inline-capture').click();
  await until(() => byId('ph-inline-form'), 'inline form open on SJ');
  setVal(byId('ph-inline-title'), '家长端首页状态升级');
  setVal(byId('ph-inline-status'), 'plan');
  setVal(byId('ph-inline-group'), '家长端');
  byId('ph-inline-form').requestSubmit();
  await until(() => w.jarvisProjectsMatters.getState().matters.some(m => m.title === '家长端首页状态升级'), 'SJ plan item saved');

  byId('ph-toggle-inline-capture').click();
  await until(() => byId('ph-inline-form'), 'inline form open for idea');
  setVal(byId('ph-inline-title'), '增加积分兑换皮肤灵感');
  setVal(byId('ph-inline-status'), 'idea');
  byId('ph-inline-form').requestSubmit();
  await until(() => w.jarvisProjectsMatters.getState().matters.some(m => m.title === '增加积分兑换皮肤灵感'), 'SJ idea item saved');

  // Verify Radar isolation on Workbench
  w.location.hash = '';
  await until(() => byId('projects-page').hidden && !byId('conversation-page').hidden, 'returned to workbench');
  assert.equal(byId('nav-projects-badge').hidden, false);
  assert.equal(byId('nav-projects-badge').textContent, '1');
  if (!byId('context-sidebar').classList.contains('open')) byId('context-toggle').click();
  await until(() => byId('context-sidebar').textContent.includes('天天积分'), 'Radar displays SJ project');
  assert.equal(byId('context-sidebar').textContent.includes('线下门店合作'), false, 'external project excluded from Radar');
  assert.equal(byId('context-sidebar').textContent.includes('家长端首页状态升级'), false, 'plan item excluded from Radar');
  assert.equal(byId('context-sidebar').textContent.includes('增加积分兑换皮肤灵感'), false, 'idea item excluded from Radar');
  assert.equal(byId('context-sidebar').textContent.includes('确认合同补充条款'), false, 'external blocked item without workRefs excluded from Radar');

  // 3. Quick Capture (Cmd/Ctrl+K) -> Inbox -> Assign -> Batch Dispatch
  w.location.hash = '#projects';
  await until(() => !byId('projects-page').hidden && w.projectHubUI.isActive(), 'back to #projects');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
  await until(() => !byId('ph-capture-backdrop').hidden, 'capture modal opened by Cmd+K');
  setVal(byId('ph-cap-title'), '孩子端加分动效优化');
  setVal(byId('ph-cap-next'), '保留 0.5 秒轻提示音');
  setVal(byId('ph-cap-project'), '');
  setVal(byId('ph-cap-status'), 'idea');
  byId('ph-capture-form').requestSubmit();
  await until(() => byId('ph-capture-backdrop').hidden && w.jarvisProjectsMatters.getState().matters.some(m => m.title === '孩子端加分动效优化'), 'captured into inbox');
  const inboxItemId = w.jarvisProjectsMatters.getState().matters.find(m => m.title === '孩子端加分动效优化').id;

  // Assign from Inbox into SJ project
  assert.equal(d.querySelector('[data-ph-project-tab="__inbox__"]').getAttribute('aria-selected'), 'true');
  const inboxRow = d.querySelector(`[data-ph-item-id="${inboxItemId}"]`);
  const targetSel = inboxRow.querySelector('select[aria-label="选择目标项目"]');
  setVal(targetSel, sjProjId);
  const assignBtn = [...d.querySelector(`[data-ph-item-id="${inboxItemId}"]`).querySelectorAll('button')].find(b => b.textContent.trim() === '移入');
  assignBtn.click();
  await until(() => w.jarvisProjectsMatters.getState().matters.find(m => m.id === inboxItemId)?.projectId === sjProjId, 'assigned to SJ project');

  // Moving an idea keeps it an idea. Explicitly plan it before batch dispatch.
  assert.equal(w.jarvisProjectsMatters.getMatter(inboxItemId).status, 'idea');
  d.querySelector(`[data-ph-project-tab="${sjProjId}"]`).click();
  await until(() => d.querySelector('.ph-sheet-title')?.textContent === '天天积分', 'on SJ project sheet');
  d.querySelector(`[data-ph-item-id="${inboxItemId}"]`).click();
  assert.equal(byId('ph-dr-status').value, 'idea');
  setVal(byId('ph-dr-status'), 'plan');
  byId('ph-dr-save').click();
  await until(() => w.jarvisProjectsMatters.getMatter(inboxItemId).status === 'plan', 'explicitly planned the moved idea');
  byId('ph-close-drawer').click();
  const allChecks = () => [...d.querySelectorAll('.ph-plan-row input.ph-row-check[type="checkbox"]')].filter(cb => cb.getAttribute('aria-label')?.startsWith('选择'));
  await until(() => allChecks().length >= 2, '2 selectable plan checkboxes visible');
  for (const cb of allChecks()) {
    cb.checked = true;
    cb.dispatchEvent(new w.Event('change', { bubbles: true }));
  }
  await until(() => !byId('ph-batch-bar').hidden && byId('ph-batch-bar').textContent.includes('已选 2 项'), 'batch bar visible');
  const chatCallsBefore = chatBodies.length;
  byId('ph-batch-dispatch').click();
  await until(() => (
    chatBodies.length > chatCallsBefore
    && w.jarvisProjectsMatters.getState().matters.filter(m => m.projectId === sjProjId && m.status === 'active').length >= 2
    && Boolean(w.jarvisProjectsMatters.getState().matters.find(m => m.id === inboxItemId)?.conversationId)
  ), 'batch dispatch sent real /api/chat and transitioned matters to active');
  const lastChatPayload = JSON.stringify(chatBodies.at(-1));
  assert.match(lastChatPayload, /家长端首页状态升级/);
  assert.match(lastChatPayload, /孩子端加分动效优化/);
  assert.match(lastChatPayload, /涉及项目「天天积分」/);

  // 4. L3 Drawer edit, dependency lock/unlock, progress log, and mark done
  d.querySelector(`[data-ph-item-id="${inboxItemId}"]`).click();
  await until(() => !byId('ph-detail-backdrop').hidden && byId('ph-dr-title')?.value === '孩子端加分动效优化', 'L3 drawer opened');

  // Dynamically toggling #ph-dr-status shows/hides #ph-dr-save-dispatch
  assert.equal(byId('ph-dr-save-dispatch'), null, 'active item hides save-dispatch initially');
  setVal(byId('ph-dr-status'), 'plan');
  await until(() => Boolean(byId('ph-dr-save-dispatch')), 'switching drawer status to plan shows save-dispatch');
  setVal(byId('ph-dr-status'), 'active');
  await until(() => !byId('ph-dr-save-dispatch'), 'switching drawer status back to active hides save-dispatch');

  // Test #ph-dr-project reset to '' updates header & group control cleanly, plus acceptanceCriteria save
  setVal(byId('ph-dr-project'), '');
  await until(() => byId('ph-drawer-head-title')?.textContent === '待归类 · 事项详情' && byId('ph-dr-group').disabled === true, 'drawer reflects待归类 immediately when project cleared');
  setVal(byId('ph-dr-project'), sjProjId);
  await until(() => byId('ph-drawer-head-title')?.textContent.includes('天天积分') && !byId('ph-dr-group').disabled, 'drawer restored to SJ project');

  // Bind predecessor dep on external blocked item, edit note, nextAction, acceptanceCriteria, save, and add log
  const depCb = [...d.querySelectorAll('#ph-detail-backdrop .ph-dep-opt')]
    .find(lbl => lbl.textContent.includes('确认合同补充条款'))
    .querySelector('input[type="checkbox"]');
  depCb.checked = true;
  depCb.dispatchEvent(new w.Event('change', { bubbles: true }));
  setVal(byId('ph-dr-note'), '先对齐音效');
  setVal(byId('ph-dr-next'), '等待门店条款确认后上线');
  setVal(byId('ph-dr-criteria'), '音效时长小于 0.5 秒且不打断语音');
  byId('ph-dr-save').click();
  await until(() => w.jarvisProjectsMatters.getState().matters.find(m => m.id === inboxItemId)?.note === '先对齐音效', 'drawer changes saved');
  assert.equal(w.jarvisProjectsMatters.getState().matters.find(m => m.id === inboxItemId)?.acceptanceCriteria, '音效时长小于 0.5 秒且不打断语音');

  setVal(byId('ph-dr-log-input'), '已完成动效原型走查');
  byId('ph-dr-add-log').click();
  await until(() => (
    w.jarvisProjectsMatters.getState().matters.find(m => m.id === inboxItemId)?.timeline?.[0]?.text === '已完成动效原型走查'
  ), 'matter progress log added');

  // Verify downstream done button in drawer is blocked until predecessor completes
  assert.equal(byId('ph-dr-done').disabled, true, 'downstream done blocked while predecessor unmet');
  byId('ph-close-drawer').click();

  // Switch to Overview View, mark predecessor done, verify unlock + card navigation
  byId('ph-subtab-overview').click();
  await until(() => byId('ph-overview-body'), 'overview rendered');
  const ovExtRow = d.querySelector(`[data-ph-ov-item="${extBlockedId}"]`);
  assert.ok(ovExtRow);
  ovExtRow.querySelector('button').click();
  await until(() => w.jarvisProjectsMatters.getState().matters.find(m => m.id === extBlockedId)?.status === 'done', 'external blocked item completed from overview');

  d.querySelector(`[data-ph-ov-proj="${sjProjId}"]`).click();
  await until(() => byId('ph-subtab-projects').getAttribute('aria-selected') === 'true' && d.querySelector('.ph-sheet-title')?.textContent === '天天积分', 'overview card row navigated back to SJ project');

  // Verify downstream item is now unlocked and can be marked done -> moves to Done inner tab
  d.querySelector(`[data-ph-item-id="${inboxItemId}"]`).click();
  await until(() => !byId('ph-detail-backdrop').hidden && byId('ph-dr-done') && !byId('ph-dr-done').disabled, 'downstream done unlocked after predecessor completed');
  byId('ph-dr-done').click();
  await until(() => w.jarvisProjectsMatters.getState().matters.find(m => m.id === inboxItemId)?.status === 'done', 'downstream item marked done');
  byId('ph-close-drawer').click();

  d.querySelector('[data-ph-inner-tab="done"]').click();
  await until(() => d.querySelector(`.ph-done-row[data-ph-item-id="${inboxItemId}"]`), 'completed item appears under Done inner tab');

  // 5a. Workbench Radar -> "在项目管理打开 ↗" cross-navigation
  const activeSjId = w.jarvisProjectsMatters.getState().matters.find(m => m.projectId === sjProjId && m.status === 'active').id;
  w.location.hash = '';
  await until(() => !byId('conversation-page').hidden, 'workbench shown');
  if (!byId('context-sidebar').classList.contains('open')) byId('context-toggle').click();
  await until(() => d.querySelector(`#context-sidebar [data-matter-id="${activeSjId}"]`), 'dispatched SJ matter visible in Radar');
  const radarRow = d.querySelector(`#context-sidebar [data-matter-id="${activeSjId}"]`);
  radarRow.click();
  await until(() => byId('pm-sheet-open-hub-btn'), 'Radar sheet shows open-in-hub button');
  byId('pm-sheet-open-hub-btn').click();
  await until(() => (
    !byId('projects-page').hidden
    && w.location.hash === `#projects/item/${activeSjId}`
    && !byId('ph-detail-backdrop').hidden
    && byId('ph-dr-title')?.value === w.jarvisProjectsMatters.getState().matters.find(m => m.id === activeSjId).title
  ), 'cross-navigation opened item drawer in Project Hub');
  byId('ph-close-drawer').click();

  // 5b. XSS immunity across Project Hub and Workbench Radar
  const xssTitle = '<img src=x onerror=alert(1)><script>window.__xss=1</script>测试标题';
  byId('ph-new-project-btn').click();
  await until(() => !byId('ph-project-backdrop').hidden, 'XSS project modal open');
  setVal(byId('ph-pm-name'), '<img src=x onerror=1>安全项目');
  setVal(byId('ph-pm-mode'), 'sj');
  byId('ph-project-form').requestSubmit();
  await until(() => w.jarvisProjectsMatters.getState().projects.some(p => p.name.includes('安全项目')), 'XSS-named project saved');
  byId('ph-toggle-inline-capture').click();
  await until(() => byId('ph-inline-form'), 'inline capture on XSS project');
  setVal(byId('ph-inline-title'), xssTitle);
  setVal(byId('ph-inline-status'), 'active');
  byId('ph-inline-form').requestSubmit();
  await until(() => w.jarvisProjectsMatters.getState().matters.some(m => m.title.includes('测试标题')), 'XSS-titled matter saved');
  assert.equal(d.querySelectorAll('#projects-page img, #projects-page script, #context-sidebar img, #context-sidebar script').length, 0);
  assert.equal(w.__xss, undefined);

  // 5c. CAS 409 toast shows inside Project Hub
  forceNextConflict = true;
  byId('ph-subtab-projects').click();
  const xssMatter = w.jarvisProjectsMatters.getState().matters.find(m => m.title.includes('测试标题'));
  d.querySelector(`[data-ph-item-id="${xssMatter.id}"]`).click();
  await until(() => !byId('ph-detail-backdrop').hidden && byId('ph-dr-done'), 'XSS matter drawer opened');
  byId('ph-dr-done').click();
  await until(() => byId('ph-toast-host').textContent.includes('已同步最新版本'), 'CAS 409 toast rendered in Project Hub');

  // 5c-1. B4 regression: leaving #projects while L3 drawer is open cleans up #ph-detail-backdrop on re-entry
  w.location.hash = '';
  await until(() => !byId('conversation-page').hidden && byId('projects-page').hidden, 'left #projects while drawer open');
  w.location.hash = '#projects/overview';
  await until(() => !byId('projects-page').hidden && byId('ph-overview-body'), 're-entered #projects/overview');
  assert.equal(byId('ph-detail-backdrop').hidden, true, 'drawer backdrop must stay hidden after leave()');

  // 5c-2. B2 regression: '#ph-dr-open-chat' opens Workbench floating sheet after hashchange settles
  extractAndApplyMatterUpdate(app.store, {
    turn: { assistant: '已创建关联工单' },
    kind: 'user',
    userText: '关联工单',
    contextTags: [{ id: `matter:${xssMatter.id}`, kind: 'matter', matterId: xssMatter.id, name: xssMatter.title }],
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-ph-99' }],
    conversationId: app.store.sessionBinding().conversationId,
  });
  await w.jarvisProjectsMatters.refresh({ force: true });
  byId('ph-subtab-projects').click();
  d.querySelector(`[data-ph-item-id="${xssMatter.id}"]`).click();
  await until(() => !byId('ph-detail-backdrop').hidden && byId('ph-dr-open-chat'), 'drawer with workRef shows open-in-workbench-sheet button');
  byId('ph-dr-open-chat').click();
  await until(() => !byId('conversation-page').hidden && !byId('pm-sheet-overlay').hidden, 'Workbench floating sheet opens after hashchange');
  await delay(60);
  assert.equal(byId('pm-sheet-overlay').hidden, false, 'floating sheet must not be immediately closed by hashchange');
  byId('pm-sheet-back-btn').click();

  // 5c-3. B3 regression: failed /api/chat rolls back dispatched plan instead of leaving fake active status
  w.location.hash = '#projects';
  await until(() => !byId('projects-page').hidden, 'back on #projects for dispatch rollback check');
  d.querySelector(`[data-ph-project-tab="${sjProjId}"]`).click();
  byId('ph-toggle-inline-capture').click();
  await until(() => byId('ph-inline-form'), 'inline capture open for rollback item');
  setVal(byId('ph-inline-title'), '验证下发失败自动回滚');
  setVal(byId('ph-inline-status'), 'plan');
  byId('ph-inline-form').requestSubmit();
  await until(() => w.jarvisProjectsMatters.getState().matters.some(m => m.title === '验证下发失败自动回滚'), 'rollback test plan item created');
  const rollbackId = w.jarvisProjectsMatters.getState().matters.find(m => m.title === '验证下发失败自动回滚').id;
  failNextUpstream = true;
  const rbRow = d.querySelector(`.ph-plan-row[data-ph-item-id="${rollbackId}"]`);
  const rbDispatchBtn = [...rbRow.querySelectorAll('button')].find(b => b.textContent.trim() === '交给贾维斯');
  rbDispatchBtn.click();
  await until(() => byId('ph-toast-host').textContent.includes('已恢复事项原状态'), 'dispatch failure toast triggered rollback');
  await until(() => w.jarvisProjectsMatters.getState().matters.find(m => m.id === rollbackId)?.status === 'plan', 'matter status rolled back to plan');

  // Test "带到工作台" transfers matter tag & returns to Workbench with focused composer input
  d.querySelector(`[data-ph-project-tab]`).click();
  d.querySelector(`[data-ph-item-id="${xssMatter.id}"]`)?.click();
  if (!byId('ph-detail-backdrop').hidden && byId('ph-dr-chat')) {
    byId('ph-dr-chat').click();
  } else {
    byId('ph-subtab-projects').click();
    const xssProj = w.jarvisProjectsMatters.getState().projects.find(p => p.name.includes('安全项目'));
    d.querySelector(`[data-ph-project-tab="${xssProj.id}"]`).click();
    d.querySelector(`[data-ph-item-id="${xssMatter.id}"]`).click();
    await until(() => !byId('ph-detail-backdrop').hidden && byId('ph-dr-chat'), 're-opened XSS drawer');
    byId('ph-dr-chat').click();
  }
  await until(() => !byId('conversation-page').hidden && byId('projects-page').hidden, 'chat button returned to Workbench');
  await until(() => (
    !byId('composer-context-strip')?.hidden
    && byId('composer-context-strip')?.textContent.includes('测试标题')
    && p1.getJarvis().contextTags.getSelectedIds().includes(`matter:${xssMatter.id}`)
  ), 'matter context tag attached to Workbench composer');
  await delay(20);
  assert.equal(d.activeElement?.id, 'input', 'composer input receives focus after returning to Workbench');

  // 5c-4. I4 regression: dirty draft inside Project Hub prompts unsaved confirmation on leaving
  w.location.hash = '#projects';
  await until(() => !byId('projects-page').hidden && w.projectHubUI.isActive(), 'returned to #projects for dirty leave guard');
  byId('ph-global-capture').click();
  await until(() => !byId('ph-capture-backdrop').hidden, 'capture modal opened for dirty guard');
  setVal(byId('ph-cap-title'), '尚未保存的草稿标题');
  w.location.hash = '';
  await until(() => !byId('ph-unsaved-backdrop').hidden, 'unsaved leave modal blocks leaving #projects');
  assert.equal(byId('projects-page').hidden, false);
  byId('ph-unsaved-discard').click();
  await until(() => byId('projects-page').hidden && !byId('conversation-page').hidden, 'discarding Project Hub draft completes navigation');

  // 5d. Unsaved settings leave guard blocks navigating directly to #projects
  w.location.hash = '#settings';
  await until(() => !byId('settings-page').hidden, 'settings opened');
  setVal(byId('setting-assistantName'), '临时改名');
  w.location.hash = '#projects';
  await until(() => !byId('settings-unsaved').hidden, 'unsaved settings guard blocked route switch to #projects');
  assert.equal(byId('projects-page').hidden, true);
  byId('settings-discard').click();
  await until(() => !byId('projects-page').hidden && byId('settings-page').hidden, 'discarding settings unlocked #projects route');

  // 5e. Reload persistence check with fresh JSDOM against same SQLite
  const p2 = await openPage('#projects');
  const persisted = p2.w.jarvisProjectsMatters.getState();
  assert.ok(persisted.projects.some(p => p.id === sjProjId && p.name === '天天积分'));
  assert.ok(persisted.projects.some(p => p.id === extProjId && p.mode === 'external'));
  const persistedDone = persisted.matters.find(m => m.id === inboxItemId);
  assert.equal(persistedDone.status, 'done');
  assert.equal(persistedDone.note, '先对齐音效');
  assert.match(persistedDone.timeline[0].text, /^标记为已完成/);
  assert.ok(persistedDone.timeline.some(entry => entry.text === '已完成动效原型走查'));

  // 5f. Trash UI flow: create an external blocked matter -> delete matter & project -> restore both -> verify persistence
  const setVal2 = (el, val) => {
    el.value = val;
    el.dispatchEvent(new p2.w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  p2.byId('ph-subtab-projects').click();
  p2.d.querySelector(`[data-ph-project-tab="${extProjId}"]`).click();
  p2.byId('ph-global-capture').click();
  await until(() => !p2.byId('ph-capture-backdrop').hidden && p2.byId('ph-cap-title'), 'capture modal open in extProjId');
  setVal2(p2.byId('ph-cap-title'), '外部待恢复卡点');
  setVal2(p2.byId('ph-cap-status'), 'blocked');
  p2.byId('ph-capture-form').requestSubmit();
  await until(() => p2.w.jarvisProjectsMatters.getState().matters.some(m => m.title === '外部待恢复卡点'), 'external blocked matter created');
  const extTarget = p2.w.jarvisProjectsMatters.getState().matters.find(m => m.title === '外部待恢复卡点');
  assert.equal(extTarget.projectId, extProjId);
  assert.equal(extTarget.status, 'blocked');
  await until(() => p2.d.querySelector(`[data-ph-item-id="${extTarget.id}"]`), 'external blocked matter rendered in project view');

  p2.d.querySelector(`[data-ph-item-id="${extTarget.id}"]`).click();
  await until(() => !p2.byId('ph-detail-backdrop').hidden && p2.byId('ph-dr-delete'), 'drawer open for delete');
  p2.byId('ph-dr-delete').click();
  await until(() => p2.byId('ph-trash-btn')?.textContent.includes('回收站 · 1'), 'deleted matter counted in trash button');

  p2.d.querySelector('[data-ph-inner-tab="about"]').click();
  await until(() => p2.byId('ph-edit-project-btn'), 'about inner tab shows edit project button');
  p2.byId('ph-edit-project-btn').click();
  await until(() => !p2.byId('ph-project-backdrop').hidden && p2.byId('ph-pm-delete'), 'project edit modal shows delete button');
  p2.byId('ph-pm-delete').click();
  await until(() => p2.byId('ph-trash-btn')?.textContent.includes('回收站 · 2'), 'deleted project counted in trash button');
  assert.equal(p2.w.jarvisProjectsMatters.getState().projects.some(p => p.id === extProjId), false);

  p2.byId('ph-trash-btn').click();
  await until(() => !p2.byId('ph-trash-backdrop').hidden && p2.d.querySelectorAll('[data-ph-trash-restore]').length === 2, 'trash modal lists both deleted items');
  const restoreBtns = [...p2.d.querySelectorAll('[data-ph-trash-restore]')];
  restoreBtns[0].click(); // restore deleted project first
  await until(() => p2.d.querySelectorAll('[data-ph-trash-restore]').length === 1, 'project restored from trash');
  p2.d.querySelector('[data-ph-trash-restore]').click(); // restore deleted matter next
  await until(() => p2.byId('ph-trash-empty-state'), 'all trash entries restored');
  p2.byId('ph-trash-close').click();
  await until(() => p2.byId('ph-trash-backdrop').hidden, 'trash modal closed');

  const p3 = await openPage('#projects');
  const afterRestore = p3.w.jarvisProjectsMatters.getState();
  assert.ok(afterRestore.projects.some(p => p.id === extProjId), 'deleted project restored and persisted');
  const restoredExtMatter = afterRestore.matters.find(m => m.id === extTarget.id);
  assert.equal(restoredExtMatter?.projectId, extProjId, 'restored matter re-linked to restored project');
  assert.equal(restoredExtMatter?.status, 'blocked', 'restored matter kept blocked status');

  assert.deepEqual(errors, [], 'no uncaught page errors');
  assert.deepEqual(p2.errors, [], 'no uncaught page errors after reload');
  assert.deepEqual(p3.errors, [], 'no uncaught page errors after trash restore');
});
