import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const source = name => readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
const current = 'JW-111111111111', previous = 'JW-222222222222';
const base = { id: 'm-test', title: '小程序设置', status: 'active', projectId: 'p-test', conversationId: 'chat',
  activeWorkRef: current, workRefs: [current], activeWorkCanSubmit: true, targetMilestone: '交互 Demo' };
const candidate = action => ({ repository: 'team/mini-app', prNumber: 42, action, baseRef: 'main',
  baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: 'd'.repeat(64) });

async function page(t, matter = {}, { ghostWorks = [], turns = [], contextTags = false, projectHub = false } = {}) {
  const { window: w } = new JSDOM(source('index.html'), {
    url: 'http://localhost/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => w.close());
  const d = w.document, find = selector => d.querySelector(selector);
  const requests = [], chat = [], confirms = [];
  const view = { revision: 4, projects: [{ id: 'p-test', name: '小程序' }], matters: [{ ...base, ...matter }], ghostWorks };
  const options = { confirm: false, reply: () => {
    view.revision++;
    return structuredClone(view);
  } };
  w.confirm = text => { confirms.push(text); return options.confirm; };
  w.TextDecoder = TextDecoder;
  w.assistantIdentity = { name: '贾维斯' };
  w.jarvis = {
    ready: Promise.resolve(),
    state: { projectsMatters: true, contextTags, tasksAvailable: false, csrf: 'csrf', turns, model: { value: { endpoint: 'test' } },
      binding: { status: 'ready', conversationId: 'chat', generation: 0 } },
    url: path => path,
    api: async (path, method, body) => {
      if (method === 'GET' && path === '/api/projects-matters') return structuredClone(view);
      if (path === '/api/context-tags' && (!method || method === 'GET')) return { revision: 0, categories: [], tags: [] };
      if (path === '/api/rsi/suggestions') return { suggestions: [] };
      if (path === '/api/state') return w.jarvis.state;
      requests.push({ path, method, body: structuredClone(body) });
      return options.reply(requests.at(-1));
    },
  };
  w.fetch = async (path, init) => {
    assert.equal(path, '/api/chat');
    const payload = JSON.parse(init.body);
    chat.push(payload);
    return new Response(JSON.stringify({ type: 'done', turn: { ...payload, user: payload.text, assistant: '收到', status: 'complete' } }) + '\n');
  };
  for (const name of ['layout', 'projects-matters', ...(contextTags ? ['context-tags'] : []), ...(projectHub ? ['project-hub'] : []), 'chat']) await w.eval(source(name + '.js'));
  await setImmediate();
  const pm = w.jarvisProjectsMatters;
  assert.equal(pm.getState().loaded, true);
  async function click(selector) {
    const node = find(selector);
    assert.ok(node && !node.disabled, 'missing or disabled: ' + selector);
    node.click();
    await setImmediate();
  }
  async function send(text) {
    find('#input').value = text;
    find('#input').dispatchEvent(new w.Event('input'));
    find('#composer').requestSubmit();
    await setImmediate();
  }
  return { w, d, pm, view, options, requests, chat, confirms, find, click, send };
}

test('the owner selects exact originals in the matter without starting or resuming work', async t => {
  const rule = { ruleDigest: 'c'.repeat(64), instruction: '这个页面必须复用原图', reason: '请先指定要复用的原件，确认后再继续推进。',
    choices: ['design.svg', 'design2.svg'].map((path, i) => ({ path, title: '图案', assetId: String(i).repeat(64),
      bundle: String(i + 2).repeat(64), finalizedAt: Date.now() })) };
  const { pm, click, requests, chat, find, options } = await page(t, {
    status: 'paused', pendingReuse: [{ ruleDigest: rule.ruleDigest, reason: rule.reason }] });
  pm.openMatter('m-test');
  assert.match(find('#pm-select-reuse').parentElement.textContent, /请先指定要复用的原件/);
  const originalReply = options.reply;
  options.reply = request => request.path.endsWith('/reuseChoices') ? { rules: [rule] } : originalReply(request);
  await click('#pm-select-reuse');
  const form = find('input[name=reuseAsset]').form;
  assert.match(form.textContent, /这个页面必须复用原图/);
  assert.match(form.textContent, /design2.svg/);
  assert.equal(form.querySelector('button').disabled, true);
  await click('input[name=reuseAsset][value^="1"]');
  form.requestSubmit();
  await setImmediate();
  assert.deepEqual(requests, [{ path: '/api/matters/m-test/reuseChoices', method: 'POST', body: { revision: 4 } },
    { path: '/api/matters/m-test/confirmReuseAssets', method: 'POST',
    body: { revision: 4, ruleDigest: rule.ruleDigest, assetIds: [rule.choices[1].assetId], confirmed: true } }]);
  assert.equal(chat.length, 0);
});

test('safe pause, force confirmation, resume and reopen use direct controls without overwriting the chat draft', async t => {
  const { pm, find, click, view, options, chat, requests, confirms } = await page(t);
  const m = view.matters[0];
  find('#input').value = '保留我的草稿';
  pm.openMatter(m.id);
  await click('#pm-sheet-pause-btn');
  assert.match(find('.pm-inline-strip').textContent, /等当前这步完成后暂停/);
  await click('#pm-confirm-force-btn');
  assert.equal(requests.length, 0);
  assert.match(confirms[0], /强行中断.*核实/);
  m.status = 'paused';
  await click('#pm-confirm-pause-btn');
  assert.equal(requests[0].body.mode, 'safe');
  assert.equal(requests[0].body.confirmedForce, undefined);
  m.status = 'active';
  await click('#pm-sheet-resume-btn');
  await click('#pm-sheet-pause-btn');
  options.confirm = true;
  m.status = 'paused';
  m.control = { state: 'paused_unknown' };
  await click('#pm-confirm-force-btn');
  assert.equal(requests.at(-1).body.mode, 'force');
  assert.equal(requests.at(-1).body.confirmedForce, true);
  assert.match(find('#matter-attention-bar').textContent, /外部结果待核实/);
  m.status = 'done';
  delete m.control;
  await pm.refresh();
  await click('#pm-sheet-reopen-btn');
  assert.deepEqual(requests.map(r => r.path), ['pause', 'resume', 'pause', 'reopen'].map(action => '/api/matters/m-test/' + action));
  assert.ok(requests.every(r => r.method === 'POST' && r.body.workRef === current));
  assert.deepEqual(requests.map(r => r.body.revision), [4, 5, 6, 7]);
  assert.equal(new Set(requests.map(r => r.body.requestId)).size, requests.length);
  assert.equal(find('#input').value, '保留我的草稿');
  assert.equal(chat.length, 0);
});

test('drawer delete, cancel, early completion, decisions and free answers use typed requests', async t => {
  const { pm, find, view, click, chat, requests } = await page(t, {
    status: 'attention', activeQuestionId: 'q-one', actionType: 'decide', options: [{ id: 'yes', title: '采用' }],
  });
  pm.openMatter('m-test');
  await click('[data-option-id=yes]');
  assert.equal(requests[0].path, '/api/matters/m-test/answer');
  assert.equal(requests[0].body.questionId, 'q-one');
  assert.equal(requests[0].body.optionId, 'yes');
  Object.assign(view.matters[0], { activeQuestionId: 'q-two', actionType: 'clarify', options: [] });
  await pm.refresh();
  const input = find('#pm-direct-response');
  input.value = '先核对上周的记录';
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input'));
  input.form.requestSubmit();
  await setImmediate();
  assert.equal(requests[1].body.questionId, 'q-two');
  assert.equal(requests[1].body.answer, '先核对上周的记录');
  for (const [action, target] of [['delete', 'cancel'], ['cancel', 'cancel'], ['close_early', 'complete'], ['mark_done', 'complete']]) {
    await pm.sendMutation('/api/projects-matters/matters', { action, id: 'm-test' }, pm.getMatter('m-test'));
    assert.equal(requests.at(-1).path, '/api/matters/m-test/' + target);
    assert.equal(requests.at(-1).body.delete, action === 'delete' ? true : undefined);
    assert.equal(requests.at(-1).body.markDone, action === 'mark_done' ? true : undefined);
  }
  assert.equal(chat.length, 0);
});

test('review asks before merge and deployment, binds rework to the reviewed work and sends no chat message', async t => {
  const { pm, find, view, click, chat, requests, options, confirms } = await page(t, {
    status: 'attention', actionType: 'accept', targetMilestone: '提交待审 PR',
  });
  pm.openMatter('m-test');
  for (const [before, after] of [['提交待审 PR', '合并 main'], ['合并 main', '更新生产']]) {
    view.matters[0].targetMilestone = before;
    const version = candidate(after === '合并 main' ? 'merge' : 'deploy');
    view.matters[0].releaseCandidate = version;
    await pm.refresh();
    const count = requests.length;
    options.confirm = false;
    await click('#pm-accept-next-btn');
    assert.equal(requests.length, count);
    assert.ok(confirms.at(-1).includes(after));
    for (const [key, value] of Object.entries(version)) {
      if (key !== 'action') assert.ok(confirms.at(-1).includes(String(value)), key);
    }
    options.confirm = true;
    await click('#pm-accept-next-btn');
    const { path, body } = requests.at(-1);
    assert.equal(path, '/api/matters/m-test/review');
    assert.equal(body.decision, 'accept_advance');
    assert.equal(body.nextMilestone, after);
    assert.equal(body.confirmedRelease, true);
    assert.deepEqual(body.releaseCandidate, version);
  }
  await click('#pm-reject-btn');
  const input = find('#pm-direct-response');
  input.value = '请核对结果';
  input.form.requestSubmit();
  await setImmediate();
  assert.equal(requests.at(-1).body.decision, 'rework');
  assert.equal(requests.at(-1).body.reason, '请核对结果');
  await click('#pm-accept-done-btn');
  assert.equal(requests.at(-1).body.decision, 'accept_done');
  assert.equal(chat.length, 0);
});

test('one top alert cycles between orphan actions, blocked progress and exhausted authorization, then disappears', async t => {
  const ghost = { matterId: 'unlinked', workRef: previous, title: '没关联的任务', reason: '仍有问题没答复' };
  const { d, pm, find, view, click, chat, requests, options } = await page(t, {
    status: 'failed', department: '研发部', blockerReason: '未上传结果', nextStep: '核对版本', completedSteps: ['写完文案'],
    involvement: 'auto', autonomyGrant: { remaining: 0, valid: false },
  }, { ghostWorks: [ghost] });
  assert.equal(d.querySelectorAll('#matter-attention-bar').length, 1);
  assert.match(find('#matter-attention-bar').textContent, /重新打开.*立即停止/);
  await click('#matter-attention-bar button');
  assert.equal(requests[0].path, '/api/matters/unlinked/reopen');
  assert.equal(requests[0].body.ghostWork, true);
  options.confirm = true;
  await click('[data-ghost-work] button:last-child');
  assert.equal(requests[1].path, '/api/matters/unlinked/cancel');
  assert.equal(requests[1].body.workRef, previous);
  await click('#matter-attention-bar button:last-child');
  assert.match(find('#matter-attention-bar').textContent, /研发部.*未上传结果.*核对版本/);
  await click('#matter-attention-bar button');
  assert.match(find('.pm-sheet-meta-col').textContent, /写完文案.*未上传结果.*需要你重新确认自动推进/);
  await click('[data-involvement=auto]');
  assert.equal(requests.length, 2);
  view.matters = [base];
  view.ghostWorks = [];
  await pm.refresh();
  assert.equal(find('#matter-attention-bar'), null);
  assert.equal(chat.length, 0);
});

test('paused history asks for a resume target and only sends the explicitly selected work', async t => {
  const { pm, view, requests, chat, find, click, w } = await page(t, {
    status: 'paused', workRefs: [current, previous], activeWorkRef: null,
  });
  pm.openMatter(base.id);
  await click('#pm-sheet-resume-btn');
  const select = find('[aria-label="选择要恢复的任务"]');
  assert.ok(select);
  assert.equal(select.value, '');
  assert.ok(find('#pm-confirm-resume-btn').disabled);
  assert.equal(requests.length, 0);
  select.value = previous;
  select.dispatchEvent(new w.Event('change'));
  view.matters[0].status = 'active';
  await click('#pm-confirm-resume-btn');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/matters/m-test/resume');
  assert.equal(requests[0].body.workRef, previous);
  assert.equal(chat.length, 0);
  assert.equal(find('#pm-confirm-resume-btn'), null);
});

test('historical work is selectable even after stop, without inheriting a closed question', async t => {
  const { pm, find, send, chat, click } = await page(t, { workRefs: [current, previous], activeWorkCanSubmit: false, activeQuestionId: 'closed' });
  pm.openMatter('m-test');
  await click('#pm-discuss-btn');
  assert.match(find('.reply-context').textContent, new RegExp(current));
  await send('继续这件事');
  assert.equal(chat[0].selectedWorkRef, current);
  assert.equal(chat[0].selectedQuestionId, undefined);
  pm.openMatter('m-test', 'history');
  find('[aria-label="选择历史任务"]').value = previous;
  await click('.pm-inline-btns button');
  await send('核对之前的决定');
  assert.equal(chat[1].selectedWorkRef, previous);
  assert.equal(chat[1].selectedQuestionId, undefined);
});

test('initial and renewed automatic progress require the user to send consent for the selected matter', async t => {
  const { w, pm, view, find, click, requests, chat, send } = await page(t, {
    involvement: 'deep', activeQuestionId: 'unanswered', status: 'attention', actionType: 'clarify',
  }, { contextTags: true });
  for (const involvement of ['deep', 'auto']) {
    const renewal = involvement === 'auto';
    if (renewal) {
      Object.assign(view.matters[0], { involvement, autonomyGranted: false, autonomyGrant: { remaining: 0, valid: false } });
      await pm.refresh();
    }
    const draft = renewal ? '尚未决定' : '';
    find('#input').value = draft;
    pm.openMatter('m-test');
    await click('[data-involvement=auto]');
    assert.equal(pm.isSheetOpen(), false);
    assert.equal(pm.getMatter('m-test').involvement, involvement);
    assert.equal(find('#input').value, draft);
    assert.ok(w.jarvis.contextTags.getSelectedIds().includes('matter:m-test'));
    assert.match(find('#pm-toast').textContent, /尚未开启自动推进/);
    assert.equal(requests.length, 0);
    assert.equal(chat.length, 0);
  }
  await send('我确认这件事可以自动推进');
  assert.equal(chat.length, 1);
  assert.equal(chat[0].text, '我确认这件事可以自动推进');
  assert.equal(chat[0].selectedWorkRef, current);
  assert.equal(chat[0].selectedQuestionId, undefined);
  assert.ok(chat[0].contextTagIds.includes('matter:m-test'));
  assert.equal(requests.length, 0);
});

test('preview reads granted versions directly, skips malformed links, and leaves mixed requests in chat', async t => {
  const { d, options, send, chat, requests, find } = await page(t);
  const url = '/jarvis/api/system/root/artifacts/ticket/@version/a1/' + 'a'.repeat(64) + '/demo.html';
  const entry = { title: '交互 Demo', name: 'demo.html', assignmentId: 'a1', workRef: current, url, downloadUrl: url + '?download=1' };
  const invalid = url.replace('/demo.html', '/%2e%2e/settings');
  options.reply = () => ({ status: 'choose', artifacts: [entry, { ...entry, url: invalid, downloadUrl: invalid + '?download=1' }] });
  await send('把昨天的 Demo 发我看看');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/artifacts/preview');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].body.query, '把昨天的 Demo 发我看看');
  assert.equal(chat.length, 0);
  assert.equal(d.querySelectorAll('#thread .chat-task-file').length, 1);
  assert.equal(find('.chat-task-file-open').getAttribute('href'), url);
  assert.equal(find('.chat-task-file-download').getAttribute('href'), entry.downloadUrl);
  await send('把昨天的 Demo 发我看看，并发布到生产');
  assert.equal(chat.length, 1);
});

test('named previews bypass chat while changes and mixed requests reach the ordinary conversation', async t => {
  const { options, send, chat, requests } = await page(t);
  options.reply = () => ({ status: 'empty', artifacts: [] });
  const reads = ['把昨天的每日积分 Demo 发我看看', '打开刚才的首页报表', '麻烦帮我预览每日积分原型',
    '请把设置页截图发给我', '查看 2026-12-27 的营收报告', '下载上次的月度清单.xlsx', '打开 Credit Demo'];
  for (const text of reads) await send(text);
  assert.equal(chat.length, 0);
  assert.deepEqual(requests.map(item => item.body.query), reads);
  assert.ok(requests.every(item => item.path === '/api/artifacts/preview' && item.method === 'POST'));
  const changes = ['打开首页报表并修复积分统计', '打开并编辑昨日的首页报表', '查看刚才的 Demo 然后发布到生产',
    '把每天积分改成每日积分 Demo 发我看看', '下载修订后的页面再部署首页 Demo', '帮我合并 PR 再打开报表',
    '打开首页并更新 Demo', '请不要打开刚才的首页报表', '打开 deploy 新 Demo', '请帮我润色首页报表发我看看', '查看问题怎么解决'];
  for (const text of changes) await send(text);
  assert.deepEqual(chat.map(item => item.text), changes);
  assert.equal(requests.length, reads.length);
});

const unbound = { activeWorkRef: null, workRefs: [], activeWorkCanSubmit: false };
const planning = { ...unbound, status: 'attention', actionType: 'decide',
  options: [{ id: 'choose', title: '直接推进到更新生产', desc: '先核实需求' }] };

function commitChoice({ view, options }) {
  const reply = options.reply;
  options.reply = req => {
    const item = view.matters[0];
    const choice = item.options.find(opt => opt.id === req.body.optionId);
    Object.assign(item, { status: 'active', options: [], actionType: null,
      decisions: [{ actorRole: 'user', chosen: choice.title }] });
    return reply(req);
  };
}

test('dispatch: planning commits once, sends the updated project context through chat and closes on admission', async t => {
  const ui = await page(t, { ...planning, targetMilestone: '更新生产' });
  const { w, view, pm, find, requests, confirms, chat } = ui;
  commitChoice(ui);
  view.projects[0].defaultOrgId = 'team';
  w.jarvis.contextTags = { resolveSnapshotForIds: ids => ids.includes('org:team') ? [{ id: 'org:team' }] : [] };
  const admitted = Promise.withResolvers();
  const send = w.fetch;
  w.fetch = async (...args) => { await admitted.promise; return send(...args); };
  pm.openMatter(base.id);
  const res = pm.confirmOptionOnMatter(pm.getMatter(base.id), 0);
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/matters/m-test/answer');
  assert.equal(requests[0].body.optionId, 'choose');
  assert.equal(requests[0].body.confirmedRelease, undefined);
  assert.equal(confirms.length, 0);
  assert.equal(pm.getMatter(base.id).decisions[0].chosen, '直接推进到更新生产');
  find('#pm-dispatch-matter-btn').click();
  assert.equal(find('#input').value, '');
  assert.equal(pm.isSheetOpen(), true);
  admitted.resolve();
  assert.equal((await res).ok, true);
  assert.equal(pm.isSheetOpen(), false);
  assert.equal(chat.length, 1);
  assert.deepEqual(chat[0].contextTagIds, ['matter:m-test', 'proj:p-test', 'org:team']);
  assert.equal(chat[0].text, '关于事项「小程序设置」，我已确认采用方案「直接推进到更新生产」（先核实需求），请直接按此方案推进并交办负责部门。');
  assert.equal(chat[0].cancelReplyContext, true);
  assert.equal(chat[0].selectedWorkRef, undefined);
  assert.match(find('#pm-toast').textContent, /已确认方案.*已交给贾维斯安排派单/);
});

test('dispatch: a second click while waiting for admission cannot create a duplicate request or draft', async t => {
  const { w, pm, find, chat } = await page(t, unbound);
  const pending = Promise.withResolvers();
  const fetch = w.fetch;
  w.fetch = async (...args) => { await pending.promise; return fetch(...args); };
  pm.openMatter(base.id);
  find('#pm-dispatch-matter-btn').click();
  find('#pm-dispatch-matter-btn').click();
  assert.equal(find('#input').value, '');
  assert.ok(pm.isSheetOpen());
  pending.resolve();
  await setImmediate();
  assert.equal(chat.length, 1);
  assert.equal(pm.isSheetOpen(), false);
});

test('dispatch: a concurrent pause, deletion, assignment or change to manual tracking cancels automatic handoff', async t => {
  for (const change of [
    view => { view.matters[0].status = 'paused'; },
    view => { view.matters = []; },
    view => { Object.assign(view.matters[0], base); },
    view => { view.projects[0].mode = 'external'; },
  ]) {
    const ui = await page(t, planning);
    commitChoice(ui);
    const { options, pm, chat, find } = ui;
    const reply = options.reply;
    options.reply = req => {
      const view = reply(req);
      change(view);
      return view;
    };
    await pm.confirmOptionOnMatter(pm.getMatter(base.id), 0);
    assert.equal(chat.length, 0);
    assert.match(find('#pm-toast.warning').textContent, /已有变化/);
  }
});

test('dispatch: busy chat leaves decision untouched, rejected admission keeps it for retry, later failure warns', async t => {
  const ui = await page(t, { ...planning, options: [{ id: 'choose', title: '方案一', replyText: '  先处理导航  ' }] });
  const { w, pm, requests, find, click } = ui;
  commitChoice(ui);
  pm.openMatter(base.id);
  w.jarvis.canSubmitFromMatter = () => false;
  const result = await pm.confirmOptionOnMatter(pm.getMatter(base.id), 0);
  assert.deepEqual({ ...result }, { ok: false, busy: true });
  assert.equal(requests.length, 0);
  assert.equal(pm.getMatter(base.id).status, 'attention');
  assert.match(find('#pm-toast.warning').textContent, /主对话当前忙碌或尚未就绪/);
  w.jarvis.canSubmitFromMatter = () => true;
  const sent = [];
  const settled = Promise.withResolvers();
  w.jarvis.submitFromMatter = async payload => {
    sent.push(payload);
    return { admitted: Promise.resolve(sent.length === 1 ? { ok: false, error: '未连接' } : { ok: true }),
      settled: settled.promise };
  };
  await click('[data-option-id=choose]');
  assert.equal(sent[0].text, '先处理导航');
  assert.equal(pm.getMatter(base.id).status, 'active');
  assert.match(find('#pm-toast.warning').textContent, /已记录方案「方案一」.*未连接.*交给贾维斯安排/);
  await click('#pm-dispatch-matter-btn');
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /方案一/);
  assert.equal(requests.length, 1, 'retry must not record another decision');
  assert.equal(pm.isSheetOpen(), false);
  assert.equal(find('#pm-toast').textContent, '已交给贾维斯安排派单');
  settled.resolve({ ok: false, error: '已断开', hasWork: false });
  await setImmediate();
  assert.match(find('#pm-toast.warning').textContent, /未能完成自动派单.*已断开.*重试/);
});

test('dispatch: existing work and external manual decisions only save the choice even with busy chat', async t => {
  for (const external of [false, true]) {
    const ui = await page(t, { ...(external ? unbound : {}), status: 'attention', actionType: 'decide',
      options: [{ id: 'choose', title: '先核对' }] });
    const { view, pm, w, requests, chat, find, click } = ui;
    commitChoice(ui);
    if (external) view.projects[0].mode = 'external';
    await pm.refresh();
    w.jarvis.canSubmitFromMatter = () => false;
    w.jarvis.submitFromMatter = async payload => { chat.push(payload); };
    pm.openMatter(base.id);
    await click('[data-option-id=choose]');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.workRef, external ? undefined : current);
    assert.equal(pm.getMatter(base.id).status, 'active');
    assert.equal(find('#pm-toast').textContent, '已决定：先核对');
    assert.deepEqual(chat, []);
    assert.equal(find('#pm-dispatch-matter-btn'), null);
    assert.doesNotMatch(find('.pm-status-chip').textContent, /待安排/);
    assert.equal(pm.isWaitingForDispatch(pm.getMatter(base.id)), false);
  }
});

test('dispatch: release options on existing work and explicit confirmation on unbound plans stay protected', async t => {
  for (const change of [
    { activeWorkRef: current, workRefs: [current] }, { workRefs: [previous] },
    { requiresReleaseConfirmation: true }, { options: [{ id: 'choose', title: '采用', requiresReleaseConfirmation: true }] },
    { releaseCandidate: candidate('deploy'), options: [{ id: 'choose', title: '采用' }] },
    { releaseCandidate: candidate('deploy') }, { releaseCandidates: [candidate('deploy'), { ...candidate('deploy'), prNumber: 43 }] },
  ]) {
    const { pm, requests, chat, click, find, confirms } = await page(t, { ...planning, ...change });
    pm.openMatter(base.id);
    await click('[data-option-id=choose]');
    assert.equal(requests.length, 0);
    assert.equal(chat.length, 0);
    if (change.releaseCandidate || change.releaseCandidates) assert.match(confirms[0], /发布到生产环境/);
    else assert.match(find('#pm-toast').textContent, /核对要合并或发布的版本/);
  }
});

test('dispatch: confirming without an option sends only the matter when unassigned and requires the chat bridge', async t => {
  for (const chatAvailable of [true, false]) {
    const { pm, w, chat, requests, find, options, view } = await page(t, { ...planning, projectId: null, options: [] });
    if (!chatAvailable) delete w.jarvis.submitFromMatter;
    const reply = options.reply;
    options.reply = () => {
      Object.assign(view.matters[0], { status: 'active', actionType: null });
      return reply();
    };
    pm.openMatter(base.id);
    const result = await pm.confirmOptionOnMatter(pm.getMatter(base.id), 0);
    assert.equal(result.ok, chatAvailable);
    assert.equal(chat.length, chatAvailable ? 1 : 0);
    if (chatAvailable) {
      assert.equal(requests[0].body.answer, '确认继续推进');
      assert.deepEqual(chat[0].contextTagIds, ['matter:m-test']);
      assert.equal(chat[0].text, '关于事项「小程序设置」，我已确认继续推进，请安排负责部门处理。');
    } else {
      assert.equal(requests.length, 0);
      assert.equal(pm.getMatter(base.id).status, 'attention');
      assert.ok(pm.isSheetOpen());
      assert.equal(find('#pm-toast.warning').textContent, '主对话尚未就绪，暂时无法提交给贾维斯派单，请稍后再试');
    }
  }
});

test('dispatch: removing the project during confirmation drops both previous project and department tags', async t => {
  const ui = await page(t, planning);
  const { w, pm, view, options, chat } = ui;
  view.projects[0].defaultOrgId = 'old';
  w.jarvis.contextTags = { resolveSnapshotForIds: ids => ids.map(id => ({ id })) };
  await pm.refresh();
  commitChoice(ui);
  const reply = options.reply;
  options.reply = req => {
    view.matters[0].projectId = null;
    return reply(req);
  };
  await pm.confirmOptionOnMatter(pm.getMatter(base.id), 0);
  assert.equal(pm.getMatter(base.id).projectId, null);
  assert.deepEqual(chat[0].contextTagIds, ['matter:m-test']);
});

test('dispatch: reopening during a streaming reply cannot create a duplicate draft and retry works after it ends', async t => {
  const { w, pm, find, click, chat } = await page(t, unbound);
  const fetch = w.fetch;
  let finish;
  w.fetch = async (path, init) => {
    const payload = JSON.parse(init.body);
    chat.push(payload);
    const turn = { ...payload, user: payload.text, assistant: '' };
    return new Response(new ReadableStream({
      start(controller) {
        const send = (type, status) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, turn: { ...turn, status } }) + '\n'));
        send('start', 'streaming');
        finish = () => { send('done', 'complete'); controller.close(); };
      },
    }));
  };
  pm.openMatter(base.id);
  await click('#pm-dispatch-matter-btn');
  assert.equal(pm.isSheetOpen(), false);
  assert.equal(w.jarvis.canSubmitFromMatter(), false);
  pm.openMatter(base.id);
  await click('#pm-dispatch-matter-btn');
  assert.equal(find('#input').value, '');
  assert.equal(chat.length, 1);
  assert.match(find('#pm-toast').textContent, /已发给贾维斯，正在处理中/);
  finish();
  await setImmediate();
  // A project-wide submission may also include this matter without going through the sheet.
  const batch = await w.jarvis.submitFromMatter({
    text: '请安排项目里的两项工作', contextTagIds: ['proj:p-test', 'matter:other', 'matter:m-test'],
  });
  assert.ok((await batch.admitted).ok);
  await click('#pm-dispatch-matter-btn');
  assert.equal(find('#input').value, '');
  assert.equal(chat.length, 2);
  finish();
  await batch.done;
  w.fetch = fetch;
  pm.openMatter(base.id);
  await click('#pm-dispatch-matter-btn');
  assert.equal(chat.length, 3);
});

test('dispatch: delayed admission leaves a new edit, inline action or reopened sheet intact', async t => {
  for (const action of ['edit', 'pause', 'reopen']) {
    const { w, pm, find, click } = await page(t, unbound);
    const admission = Promise.withResolvers();
    w.jarvis.submitFromMatter = async () => ({ admitted: admission.promise });
    pm.openMatter(base.id);
    await click('#pm-dispatch-matter-btn');
    if (action === 'edit') {
      await click('#pm-sheet-edit-btn');
      find('#pm-edit-title').value = '新草稿';
      find('#pm-edit-title').dispatchEvent(new w.Event('input'));
    } else if (action === 'pause') await click('#pm-sheet-pause-btn');
    else { pm.closeSheet(); pm.openMatter(base.id); }
    admission.resolve({ ok: true });
    await setImmediate();
    assert.equal(pm.isSheetOpen(), true, action);
    assert.equal(find('#pm-toast').textContent, '已交给贾维斯安排派单');
    if (action === 'edit') assert.equal(find('#pm-edit-title').value, '新草稿');
    if (action === 'pause') assert.ok(find('#pm-confirm-pause-btn'));
  }
});

test('dispatch: chat, sheet and sidebar agree about pending and live work, one click sends the latest user decision', async t => {
  const { pm, view, w, find, click, chat } = await page(t, { ...unbound, scope: '设置页', acceptanceCriteria: '核对导航',
    decisions: [{ actorRole: 'root', chosen: '内部选择' }, { actorRole: 'user', chosen: '用横版' },
      { actorRole: 'user', chosen: '旧选择' }] },
  { turns: [{ id: 'msg', user: '继续', assistant: '收到', status: 'complete', matterId: base.id }] });
  pm.openMatter(base.id);
  const waiting = () => {
    assert.equal(find('.anchor-status').textContent, '待安排');
    assert.equal(find('.anchor-cta').textContent, '查看事项 →');
    assert.equal(find('.pm-status-chip').textContent, '待安排');
    assert.match(find('.pm-row-top').textContent, /待安排/);
    assert.equal(find('#pm-dispatch-matter-btn').textContent, '交给贾维斯安排');
    assert.equal(find('#pm-dispatch-matter-btn').nextElementSibling.id, 'pm-discuss-btn');
  };
  waiting();
  Object.assign(view.matters[0], { workRefs: [current], activeWorkRef: current, activeWorkCanSubmit: true });
  await pm.refresh();
  assert.equal(find('.anchor-status').textContent, '进行中');
  assert.doesNotMatch(find('.pm-row-top').textContent, /待安排/);
  assert.equal(find('.pm-status-chip').textContent, '推进中');
  assert.equal(find('#pm-dispatch-matter-btn'), null);
  view.matters[0].activeWorkCanSubmit = false;
  view.projects[0].defaultOrgId = 'old';
  w.jarvis.contextTags = { resolveSnapshotForIds: () => [] };
  await pm.refresh();
  waiting();
  await click('#pm-dispatch-matter-btn');
  assert.equal(chat.length, 1);
  assert.deepEqual(chat[0].contextTagIds, ['matter:m-test', 'proj:p-test']);
  for (const part of [base.title, '用横版', '设置页', '交互 Demo', '核对导航', '负责部门']) assert.ok(chat[0].text.includes(part), part);
  assert.doesNotMatch(chat[0].text, /内部选择|旧选择/);
  assert.equal(chat[0].selectedWorkRef, undefined);
  assert.equal(pm.isSheetOpen(), false);
});

test('dispatch: an old conversation cannot send or fill a new conversation with its matter', async t => {
  const { pm, w, find, click, chat } = await page(t, { ...unbound, conversationId: 'old' }, { contextTags: true });
  pm.openMatter(base.id);
  for (const ready of [true, false]) {
    w.jarvis.canSubmitFromMatter = () => ready;
    await click('#pm-dispatch-matter-btn');
    assert.equal(chat.length, 0);
    assert.equal(find('#input').value, '');
    assert.ok(pm.isSheetOpen());
    assert.match(find('#pm-toast.warning').textContent, /不在当前对话/);
  }
});

test('dispatch: busy fallback prepares a fresh tagged draft even with multiple historical refs and protects existing input', async t => {
  const { pm, w, find, click, chat } = await page(t, { ...unbound, workRefs: [current, previous] }, { contextTags: true });
  w.jarvis.canSubmitFromMatter = () => false;
  pm.openMatter(base.id);
  await click('#pm-dispatch-matter-btn');
  assert.equal(pm.isSheetOpen(), false);
  assert.match(find('#input').value, /小程序设置.*负责部门/s);
  assert.ok(w.jarvis.contextTags.getSelectedIds().includes('matter:m-test'));
  assert.equal(find('.reply-context').hidden, true);
  assert.equal(find('#pm-toast.warning').textContent, '主对话当前忙碌，已将安排内容填入输入框，请稍后发送');
  find('#input').value = '保留我的文字';
  pm.openMatter(base.id);
  await click('#pm-dispatch-matter-btn');
  assert.equal(find('#input').value, '保留我的文字');
  assert.doesNotMatch(find('#pm-toast.warning').textContent, /已将安排内容填入/);
  assert.equal(chat.length, 0);
});

test('the option title cannot name a different PR from its reply or release confirmation', async t => {
  const { pm, view, requests, confirms, click, options } = await page(t, {
    status: 'attention', actionType: 'decide', targetMilestone: '提交待审 PR', releaseCandidate: candidate('merge'),
    options: [{ id: 'use', title: '合并 PR #99', replyText: '合并 PR #42' }],
  });
  pm.openMatter(base.id);
  options.confirm = true;
  await click('[data-option-id=use]');
  assert.equal(requests.length, 0);
  assert.equal(confirms.length, 0);
  view.matters[0].options[0].title = '合并 PR #42';
  await pm.refresh();
  await click('[data-option-id=use]');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.releaseCandidate, candidate('merge'));
});

test('question options ignore already completed releases but still check an outstanding request', async t => {
  const { pm, view, requests, click } = await page(t, {
    status: 'attention', actionType: 'clarify', targetMilestone: '提交待审 PR', activeQuestionId: 'q',
    needAction: '请确认合并 PR #42', options: [{ id: 'ok', title: '同意' }],
  });
  pm.openMatter(base.id);
  await click('[data-option-id=ok]');
  assert.equal(requests.length, 0);
  view.matters[0].needAction = 'PR #42 已合并，是否结束？';
  await pm.refresh();
  await click('[data-option-id=ok]');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.questionId, 'q');
  assert.equal(requests[0].body.confirmedRelease, undefined);
});

test('release risk is confirmed on both resume and answer, including an option whose title omits the risk', async t => {
  const { pm, view, click, requests, confirms, options } = await page(t, {
    status: 'paused', targetMilestone: '更新生产', requiresReleaseConfirmation: true, releaseCandidate: candidate('deploy'),
  });
  pm.openMatter('m-test');
  await click('#pm-sheet-resume-btn');
  assert.equal(requests.length, 0);
  assert.match(confirms[0], /更新生产/);
  options.confirm = true;
  await click('#pm-sheet-resume-btn');
  assert.equal(requests[0].body.confirmedRelease, true);
  assert.deepEqual(requests[0].body.releaseCandidate, candidate('deploy'));
  Object.assign(view.matters[0], {
    status: 'attention', requiresReleaseConfirmation: false, targetMilestone: '提交待审 PR',
    releaseCandidate: candidate('merge'),
    actionType: 'decide', options: [{ id: 'use', title: '采用', replyText: '合并 PR 42' }],
  });
  await pm.refresh();
  options.confirm = false;
  await click('[data-option-id=use]');
  assert.equal(requests.length, 1);
  assert.match(confirms.at(-1), /合并 PR 42/);
  options.confirm = true;
  await click('[data-option-id=use]');
  assert.equal(requests.at(-1).body.confirmedRelease, true);
  assert.deepEqual(requests.at(-1).body.releaseCandidate, candidate('merge'));
});

test('multi-PR review lists every version for merge and production confirmation and sends the whole approved list', async t => {
  const { pm, view, options, confirms, requests, click, chat } = await page(t, {
    status: 'attention', actionType: 'accept', targetMilestone: '提交待审 PR',
  });
  pm.openMatter(base.id);
  for (const action of ['merge', 'deploy']) {
    const releaseCandidates = [{ ...candidate(action), repoId: 'mini-app' },
      { ...candidate(action), repoId: 'service', repository: 'team/service', headSha: 'e'.repeat(40), candidateTreeSha: 'f'.repeat(40) }];
    Object.assign(view.matters[0], { targetMilestone: action === 'merge' ? '提交待审 PR' : '合并 main', releaseCandidates });
    await pm.refresh();
    options.confirm = false;
    const count = requests.length;
    await click('#pm-accept-next-btn');
    assert.equal(requests.length, count);
    const prompt = confirms.at(-1);
    assert.match(prompt, /2 个版本/);
    for (const row of releaseCandidates) {
      assert.ok(prompt.includes(row.repository + ' 的 PR #' + row.prNumber));
      for (const field of ['baseRef', 'baseSha', 'headSha', 'candidateTreeSha', 'acceptanceSpecDigest'])
        assert.ok(prompt.includes(row[field]));
    }
    options.confirm = true;
    await click('#pm-accept-next-btn');
    assert.equal(requests.length, count + 1);
    const { path, body } = requests.at(-1);
    assert.equal(path, '/api/matters/m-test/review');
    assert.equal(body.confirmedRelease, true);
    assert.equal(body.releaseCandidate, undefined);
    assert.deepEqual(body.releaseCandidates, releaseCandidates);
  }
  assert.equal(chat.length, 0);
});

test('R4-11 the card for two followed PRs names only the pending web merge and submits it once', async t => {
  const pending = { ...candidate('merge'), repository: 'team/repo-web', prNumber: 6 };
  const done = { repository: 'team/shop', prNumber: 5, action: 'merge' };
  const { pm, options, requests, confirms, click, find } = await page(t, {
    status: 'attention', actionType: 'accept', targetMilestone: '合并 main', needAction: 'PR #5 已合并，请确认合并 PR #6',
    releaseCandidate: pending, settledReleaseCandidates: [done],
  });
  pm.openMatter(base.id);
  const card = find('.pm-accept-hero');
  assert.match(card.textContent, /team\/shop 的 PR #5 已合并/);
  assert.deepEqual([...card.querySelectorAll('.pm-pending-release')].map(item => item.dataset.repository), ['team/repo-web']);
  assert.match(find('#pm-accept-next-btn').textContent, /合并/);
  await click('#pm-accept-next-btn');
  assert.equal(requests.length, 0);
  assert.match(confirms[0], /将把 team\/repo-web 的 PR #6 合并到 main/);
  assert.doesNotMatch(confirms[0], /将把 team\/shop|发布到生产环境/);
  options.confirm = true;
  await click('#pm-accept-next-btn');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.nextMilestone, '合并 main');
  assert.deepEqual(requests[0].body.releaseCandidate, pending);
  assert.equal(requests[0].body.settledReleaseCandidates, undefined);
});

test('a settled deployment is shown separately and only the remaining version is submitted', async t => {
  const pending = candidate('deploy');
  const done = { repository: 'team/finished', prNumber: 41, action: 'deploy' };
  const { pm, options, requests, confirms, click, view } = await page(t, {
    status: 'attention', actionType: 'accept', targetMilestone: '合并 main', needAction: '上线 PR #41 和 PR #42',
    releaseCandidate: pending, settledReleaseCandidates: [done],
  });
  pm.openMatter(base.id);
  options.confirm = true;
  await click('#pm-accept-next-btn');
  assert.equal(requests.length, 1);
  assert.match(confirms[0], /team\/finished 的 PR #41 已上线/);
  assert.doesNotMatch(confirms[0], /将把 team\/finished/);
  assert.match(confirms[0], /将把 team\/mini-app 的 PR #42/);
  assert.deepEqual(requests[0].body.releaseCandidate, pending);
  assert.equal(requests[0].body.releaseCandidates, undefined);
  assert.equal(requests[0].body.settledReleaseCandidates, undefined);
  Object.assign(view.matters[0], { targetMilestone: '提交待审 PR', needAction: '合并 PR #42', releaseCandidate: candidate('merge') });
  await pm.refresh();
  await click('#pm-accept-next-btn');
  assert.equal(requests.length, 2);
  assert.match(confirms[1], /team\/finished 的 PR #41 已上线/);
  assert.equal(requests[1].body.releaseCandidate.action, 'merge');
  view.matters[0].settledReleaseCandidates = [{ ...done, repository: pending.repository, prNumber: pending.prNumber }];
  await pm.refresh();
  await click('#pm-accept-next-btn');
  assert.equal(requests.length, 2);
});

test('multi-PR review refuses duplicate, mixed, incomplete and stale versions', async t => {
  const a = candidate('merge'), b = { ...a, prNumber: 43 };
  const { pm, view, options, confirms, requests, click, w } = await page(t, {
    status: 'attention', actionType: 'accept', targetMilestone: '提交待审 PR',
  });
  pm.openMatter(base.id);
  options.confirm = true;
  for (const versions of [[a, a], [a, { ...b, action: 'deploy' }], [a, { ...b, candidateTreeSha: '' }]]) {
    view.matters[0].releaseCandidates = versions;
    await pm.refresh();
    await click('#pm-accept-next-btn');
  }
  assert.equal(confirms.length, 0);
  view.matters[0].releaseCandidates = [a, b];
  await pm.refresh();
  w.confirm = message => {
    assert.match(message, /PR #43/);
    pm.getMatter(base.id).releaseCandidates[1].headSha = 'f'.repeat(40);
    return true;
  };
  await click('#pm-accept-next-btn');
  assert.equal(requests.length, 0);
});

test('a release needs a complete matching candidate and cannot reuse an earlier confirmation', async t => {
  const { pm, w, view, requests, chat, options, confirms, find, click } = await page(t, {
    status: 'attention', actionType: 'accept', targetMilestone: '提交待审 PR',
  });
  options.confirm = true;
  pm.openMatter(base.id);
  await click('#pm-accept-next-btn');
  assert.match(find('#pm-toast').textContent, /核对.*版本/);
  const payload = { id: base.id, action: 'review', decision: 'accept_advance', nextMilestone: '合并 main',
    releaseCandidate: candidate('merge'), confirmedRelease: true };
  for (const changes of [{ action: 'deploy' }, { prNumber: 0 }, { repository: '' }, { baseRef: 'main\nnext' },
    { headSha: undefined }, { candidateTreeSha: 'c'.repeat(12) }, { acceptanceSpecDigest: '' }]) {
    view.matters[0].releaseCandidate = { ...candidate('merge'), ...changes };
    await pm.refresh();
    const declined = await pm.sendMutation('/api/projects-matters/matters', payload, pm.getMatter(base.id));
    assert.equal(declined.ok, false);
  }
  assert.equal(confirms.length, 0);
  view.matters[0].releaseCandidate = candidate('merge');
  await pm.refresh();
  const stale = pm.getMatter(base.id);
  view.matters[0].releaseCandidate.headSha = 'e'.repeat(40);
  await pm.refresh();
  assert.equal((await pm.sendMutation('/api/projects-matters/matters', payload, stale)).conflict, true);
  assert.equal(confirms.length, 0);
  w.confirm = message => {
    assert.ok(message.includes('e'.repeat(40)));
    pm.getMatter(base.id).releaseCandidate.headSha = 'f'.repeat(40);
    return true;
  };
  await click('#pm-accept-next-btn');
  assert.equal(requests.length, 0);
  assert.equal(chat.length, 0);
});

test('the chat card confirms the exact repository binding and refuses a mismatched PR or combined action', async t => {
  const { repository, action, prNumber, ...binding } = candidate('merge');
  const repoId = 'mini-app';
  const { pm, view, requests, confirms, chat, options, click } = await page(t, {
    status: 'attention', actionType: 'decide', targetMilestone: '提交待审 PR',
    releaseCandidate: { binding: { ...binding, repoId }, action, prNumber },
    options: [{ id: 'use', title: '采用', replyText: '合并 PR 43' }],
  }, { turns: [{ id: 'message', user: '进展如何', assistant: '请确认版本', matterId: base.id,
    workRefs: [current], status: 'complete' }] });
  options.confirm = true;
  await click('.anchor-cta');
  await click('[data-option-id=use]');
  view.matters[0].options[0].replyText = '合并 PR 42 并上线';
  await pm.refresh();
  await click('[data-option-id=use]');
  assert.equal(requests.length, 0);
  assert.equal(confirms.length, 0);
  view.matters[0].options[0].replyText = '合并 PR 42';
  view.matters[0].targetMilestone = '更新生产';
  await pm.refresh();
  await click('[data-option-id=use]');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/matters/m-test/answer');
  assert.equal(requests[0].body.confirmedRelease, true);
  assert.deepEqual(requests[0].body.releaseCandidate, { ...binding, repository: repoId, action, prNumber });
  assert.ok(confirms[0].includes(repoId) && !confirms[0].includes(repository));
  assert.equal(chat.length, 0);
});

test('shared work lists each owner and sibling navigation keeps actions bound to that single matter', async t => {
  const { d, view, pm, find, click, requests } = await page(t, { siblingMatterIds: ['m-peer'] }, {
    turns: [{ id: 'turn', user: '查看进度', assistant: '稍等', workRefs: [current], status: 'complete' }],
  });
  view.matters.push({ ...base, id: 'm-peer', title: '小程序文档', siblingMatterIds: [base.id] });
  await pm.refresh();
  assert.deepEqual([...d.querySelectorAll('#thread [data-related-matter]')].map(el => el.textContent), ['小程序设置', '小程序文档']);
  assert.equal(find('#thread .anchor-accept'), null);
  await click('[data-related-matter=m-peer]');
  assert.equal(find('.pm-sheet-title').textContent, '小程序文档');
  const sibling = [...d.querySelectorAll('.pm-sheet-meta-col button')].find(node => node.textContent === '小程序设置');
  sibling.click();
  assert.equal(find('.pm-sheet-title').textContent, '小程序设置');
  assert.equal(requests.length, 0);
});

test('dispatch: pending operations suppress dispatch even after all associated tasks ended', async t => {
  const { pm, view, find, chat } = await page(t, { workActivity: 'ended', activeWorkCanSubmit: true });
  pm.openMatter(base.id);
  assert.ok(find('#pm-dispatch-matter-btn'));
  for (const state of ['waiting', 'pending']) {
    view.matters[0].control = { state };
    await pm.refresh();
    assert.equal(find('#pm-dispatch-matter-btn'), null);
    assert.equal(find('.pm-status-chip').textContent, '状态待核实');
    await pm.dispatchMatter(pm.getMatter(base.id));
    assert.equal(chat.length, 0);
  }
});

test('waiting for an external result never shows success, and a stale confirmation never executes', async t => {
  const { pm, view, click, find, requests } = await page(t);
  pm.openMatter('m-test', 'pause');
  const prior = pm.getMatter('m-test');
  view.matters[0].control = { state: 'waiting', reason: '等当前这步完成后暂停' };
  await click('#pm-confirm-pause-btn');
  assert.match(find('#pm-toast').textContent, /等当前这步完成/);
  assert.match(find('#matter-attention-bar').textContent, /等当前这步完成/);
  const stale = await pm.sendMutation('/api/projects-matters/matters', { id: prior.id, action: 'cancel' }, prior);
  assert.equal(stale.conflict, true);
  assert.equal(requests.length, 1);
  view.matters[0].control = { state: 'done', reason: '已停止' };
  await pm.refresh();
  assert.equal(find('#matter-attention-bar'), null);
});

test('a failed read never starts work, keeps the draft, and does not reuse a link from a previous search', async t => {
  const { send, chat, requests, find, options } = await page(t);
  const pending = Promise.withResolvers();
  options.reply = () => pending.promise;
  await send('查看昨天的报告');
  options.reply = () => { throw new Error('你没有查看权限'); };
  await send('下载今天的成果');
  pending.resolve({ status: 'empty', message: '过期的结果' });
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.match(find('#thread').textContent, /没有查看权限/);
  assert.doesNotMatch(find('#thread').textContent, /过期的结果/);
  assert.equal(find('#input').value, '下载今天的成果');
  assert.equal(chat.length, 0);
});

test('non-release clarification reply submits cleanly even on 更新生产 milestone, while release text still blocks without a candidate', async t => {
  const { pm, w, view, find, requests, confirms } = await page(t, {
    status: 'attention',
    actionType: 'clarify',
    targetMilestone: '更新生产',
    requiresReleaseConfirmation: true,
    activeQuestionId: 'q-close',
    options: [],
    needAction: '家长端版本号与更新时间已在生产上线（同版生产实测 32/32 通过），请确认：是否同意按「产品已上线且事项已人工完成」结束本工单？',
  });
  pm.openMatter('m-test');
  const input = find('#pm-direct-response');
  input.value = '同意';
  input.dispatchEvent(new w.Event('input'));
  input.form.requestSubmit();
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/matters/m-test/answer');
  assert.equal(requests[0].body.answer, '同意');
  assert.equal(requests[0].body.questionId, 'q-close');
  assert.equal(requests[0].body.confirmedRelease, undefined);
  assert.equal(confirms.length, 0);

  // Active release confirmation prompt in needAction without a releaseCandidate still blocks '同意'.
  Object.assign(view.matters[0], { activeQuestionId: 'q-active-rel', needAction: '请确认合并 PR #5' });
  await pm.refresh();
  const relInput = find('#pm-direct-response');
  relInput.value = '同意';
  relInput.dispatchEvent(new w.Event('input'));
  relInput.form.requestSubmit();
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.match(find('#pm-toast').textContent, /还不能核对要合并或发布的版本/);

  // Explicit merge/deploy text in a clarification reply still checks for a verified release candidate.
  Object.assign(view.matters[0], { activeQuestionId: 'q-next', needAction: '请补充说明' });
  await pm.refresh();
  const nextInput = find('#pm-direct-response');
  nextInput.value = '发布到生产';
  nextInput.dispatchEvent(new w.Event('input'));
  nextInput.form.requestSubmit();
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.match(find('#pm-toast').textContent, /还不能核对要合并或发布的版本/);
});

test('ended attention matter without open question shows followup安排 prompts and preserves shortSub beside autonomy note', async t => {
  const { pm, view, find, click, requests } = await page(t, {
    status: 'attention',
    actionType: 'clarify',
    activeQuestionId: null,
    activeWorkCanSubmit: false,
    options: [],
    involvement: 'auto',
    autonomyGranted: false,
    shortSub: '当前工单有取消、失败或未测记录',
    needAction: '当前工单有取消、失败或未测记录，暂时还不能验收。你可以去对话让团队补齐实测证据后重新提交，或者先暂停、取消这件事。',
  }, {
    turns: [{ id: 'turn-1', user: '续推报表', assistant: '已停止', workRefs: [current], status: 'complete' }],
  });

  assert.match(find('.pm-row-sub').textContent, /当前工单有取消、失败或未测记录.*需要你重新确认自动推进/);
  assert.equal(find('.pm-row-cta').textContent, '去安排 ›');
  assert.equal(find('.anchor-status').textContent, '待你安排');
  assert.equal(find('.anchor-cta').textContent, '去安排 →');
  assert.match(find('#matter-attention-bar').textContent, /当前工单有取消、失败或未测记录.*需要你重新确认自动推进/);

  pm.openMatter('m-test');
  assert.equal(find('.pm-decision-label').textContent, '上次任务已结束，待你安排下一步');
  assert.match(find('.pm-decision-prompt').textContent, /当前工单有取消、失败或未测记录.*当前没有需要你回答的问题/);
  // P2-4: generated requireVerification needAction is not duplicated as 上次记录.
  assert.equal(find('.pm-sheet-action-col .pm-audit-note'), null);
  assert.equal(find('#pm-direct-response'), null);
  assert.equal(find('#pm-reply-in-chat-btn').textContent, '去对话继续安排 →');
  assert.equal(find('#pm-cancel-btn').textContent, '取消事项');

  // Legacy distinct needAction IS shown cleanly as 上次记录; shortSub already containing autonomy hint is not duplicated.
  Object.assign(view.matters[0], {
    shortSub: '当前工单有取消、失败或未测记录 · 需要你重新确认自动推进',
    needAction: '请核对当前工单的原验收标准、实测版本和未完成项',
  });
  await pm.refresh();
  assert.equal(find('.pm-row-sub').textContent.match(/需要你重新确认自动推进/g)?.length, 1);
  assert.equal(find('#matter-attention-bar').textContent.match(/需要你重新确认自动推进/g)?.length, 1);
  assert.match(find('.pm-sheet-action-col .pm-audit-note').textContent, /^上次记录：请核对当前工单的原验收标准/);

  // P2-3: workless clarify matter without workRefs stays 'clarify', not 'followup'.
  Object.assign(view.matters[0], { activeWorkRef: null, workRefs: [], activeWorkCanSubmit: undefined, shortSub: '待补充范围', needAction: '请提供详细说明' });
  await pm.refresh();
  assert.equal(pm.attentionKind(pm.getMatter('m-test')), 'clarify');
  assert.equal(find('.pm-row-cta').textContent, '澄清 ›');

  // Restore followup state and exercise cancel button.
  Object.assign(view.matters[0], { activeWorkRef: current, workRefs: [current], activeWorkCanSubmit: false, shortSub: '当前工单有取消、失败或未测记录' });
  await pm.refresh();
  await click('#pm-cancel-btn');
  await click('#pm-confirm-cancel-btn');
  assert.equal(requests.at(-1).path, '/api/matters/m-test/cancel');
});

test('project-hub drawer mirrors followup copy, hides duplicate note, and gates cancel confirmation and verified status', async t => {
  const { w, view, d, find, options, confirms, requests } = await page(t, {
    status: 'attention',
    actionType: 'clarify',
    activeQuestionId: null,
    activeWorkCanSubmit: false,
    options: [],
    shortSub: '当前工单有取消、失败或未测记录',
    needAction: '当前工单有取消、失败或未测记录，暂时还不能验收。你可以去对话让团队补齐实测证据后重新提交，或者先暂停、取消这件事。',
  }, { projectHub: true });

  w.projectHubUI.enter('#projects/p/p-test');
  await setImmediate();
  const rowBtn = find('[data-ph-item-id="m-test"] button') || find('[data-ph-item-id="m-test"]');
  assert.ok(rowBtn);
  rowBtn.click();
  await setImmediate();

  assert.equal(find('.ph-decision-title').textContent, '上次任务已结束，待你安排下一步');
  assert.match(find('.ph-decision-prompt').textContent, /当前工单有取消、失败或未测记录.*当前没有需要你回答的问题/);
  assert.equal(find('.ph-decision-box .pm-audit-note'), null);

  const buttons = [...d.querySelectorAll('.ph-decision-actions button')];
  assert.deepEqual(buttons.map(btn => btn.textContent), ['去对话继续安排 →', '取消事项']);

  // Cancel requires confirm first.
  options.confirm = false;
  buttons[1].click();
  await setImmediate();
  assert.equal(confirms.length, 1);
  assert.equal(requests.length, 0);

  // If server did not settle status === 'cancelled', warn instead of claiming success.
  options.confirm = true;
  buttons[1].click();
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/matters/m-test/cancel');
  assert.match(find('.ph-toast').textContent, /还没有确认取消结果/);

  // Settled cancel succeeds and reports '已取消该事项'.
  const origReply = options.reply;
  options.reply = req => {
    view.matters[0].status = 'cancelled';
    return origReply(req);
  };
  const nextCancelBtn = [...d.querySelectorAll('.ph-decision-actions button')].find(btn => btn.textContent === '取消事项');
  nextCancelBtn.click();
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.match(find('.ph-toast').textContent, /已取消该事项/);
});

test('top attention bar ignores plan, idea, terminal and external manual matters without active control, prevents grant leaks and avoids duplicate ghost control banners', async t => {
  const { d, pm, view, find, click } = await page(t, {
    id: 'm-plan',
    title: '未开始计划',
    status: 'plan',
    activeWorkRef: null,
    workRefs: [],
    involvement: 'auto',
    autonomyGranted: false,
    autonomyGrant: { remaining: 0, valid: false },
  });
  view.projects.push({ id: 'env', name: '外部事务', mode: 'external' });
  view.matters.push(
    {
      id: 'm-idea',
      title: '随手记灵感',
      status: 'idea',
      projectId: 'p-test',
      involvement: 'auto',
      autonomyGranted: false,
      autonomyGrant: { remaining: 0, valid: false },
      workRefs: [],
    },
    {
      id: 'env-kyc',
      title: 'KYC 验证审核',
      status: 'blocked',
      projectId: 'env',
      blockerReason: '需人工去外部后台提交',
      workRefs: [],
    },
    {
      id: 'env-attn',
      title: '外部手工待办',
      status: 'attention',
      projectId: 'env',
      shortSub: '仅手动记录',
      workRefs: [],
    },
    {
      id: 'm-done-auto',
      title: '已完成自动推进事项',
      status: 'done',
      projectId: 'p-test',
      involvement: 'auto',
      autonomyGranted: false,
      autonomyGrant: { remaining: 0, valid: false },
      workRefs: [current],
    },
    {
      id: 'm-cancelled-auto',
      title: '已取消自动推进事项',
      status: 'cancelled',
      projectId: 'p-test',
      involvement: 'auto',
      autonomyGranted: false,
      autonomyGrant: { remaining: 0, valid: false },
      workRefs: [current],
    },
  );
  await pm.refresh();
  assert.equal(find('#matter-attention-bar'), null);

  // Active radar blocked/attention/autonomy-renewal matters, external matters with workRefs or active control,
  // and terminal/external matters with failed/pending control DO appear without leaking autonomy confirmation text.
  view.ghostWorks = [
    {
      matterId: 'm-done-ghost-dup',
      workRef: current,
      title: '已结束伴随等待停止',
      department: '研发部',
      reason: '事项已结束，旧任务仍未关闭',
    },
    {
      matterId: 'm-done-ghost-dup',
      workRef: previous,
      title: '已结束第二遗留任务',
      department: '研发部',
      reason: '事项已结束，旧任务仍未关闭',
    },
  ];
  view.matters.push(
    {
      id: 'm-done-ghost-dup',
      title: '已结束伴随等待停止',
      status: 'done',
      projectId: 'p-test',
      control: { state: 'waiting', workRef: current, reason: '已请求停止，等待团队确认。' },
      workRefs: [current, previous],
    },
    {
      id: 'm-radar-blocked',
      title: '需要推进的雷达事项',
      status: 'blocked',
      projectId: 'p-test',
      department: '研发部',
      blockerReason: '等待补充说明',
      nextStep: '去对话补充',
      workRefs: [current],
    },
    {
      id: 'm-radar-attn',
      title: '需要确认的雷达事项',
      status: 'attention',
      projectId: 'p-test',
      actionType: 'clarify',
      activeQuestionId: 'q-attn',
      needAction: '请确认参数',
      workRefs: [current],
    },
    {
      id: 'm-radar-grant',
      title: '需要重授权的运行中事项',
      status: 'active',
      projectId: 'p-test',
      involvement: 'auto',
      autonomyGranted: false,
      workRefs: [previous],
    },
    {
      id: 'env-with-work',
      title: '外部关联工单受阻',
      status: 'blocked',
      projectId: 'env',
      blockerReason: '需核实结果',
      workRefs: [current],
    },
    {
      id: 'env-with-ctrl',
      title: '外部控制等待中',
      status: 'blocked',
      projectId: 'env',
      involvement: 'auto',
      autonomyGranted: false,
      control: { state: 'failed', reason: '操作未确认' },
      workRefs: [],
    },
    {
      id: 'm-done-control',
      title: '已结束失败控制事项',
      status: 'done',
      projectId: 'p-test',
      involvement: 'auto',
      autonomyGranted: false,
      control: { state: 'failed', reason: '停止未确认' },
      workRefs: [current],
    },
  );
  await pm.refresh();
  const seen = [];
  for (let i = 0; i < 8; i++) {
    const barText = find('#matter-attention-bar').textContent;
    assert.match(barText, new RegExp(`${i + 1}/8`));
    if (i === 0) {
      for (const btn of d.querySelectorAll('#matter-attention-bar button')) {
        if (['重新打开', '立即停止'].includes(btn.textContent)) assert.equal(btn.disabled, true);
      }
      assert.doesNotMatch(barText, /请重新打开事项或停止任务/);
    }
    if (i === 1) {
      for (const btn of d.querySelectorAll('#matter-attention-bar button')) {
        if (['重新打开', '立即停止'].includes(btn.textContent)) assert.equal(btn.disabled, false);
      }
      assert.match(barText, /事项已结束，旧任务仍未关闭.*请重新打开事项或停止任务/);
    }
    seen.push(barText);
    if (i < 7) await click('#matter-attention-bar button:last-child');
  }
  const combined = seen.join('\n');
  assert.match(combined, /已结束伴随等待停止 · JW-111111111111 · 已请求停止，等待团队确认.*1\/8/);
  assert.match(combined, /已结束第二遗留任务 · JW-222222222222 · 事项已结束，旧任务仍未关闭.*2\/8/);
  assert.match(combined, /需要推进的雷达事项/);
  assert.match(combined, /需要确认的雷达事项/);
  assert.match(combined, /需要重授权的运行中事项.*需要你重新确认自动推进.*请在原事项的对话中确认/);
  assert.match(combined, /外部关联工单受阻/);
  assert.match(combined, /外部控制等待中.*操作未确认.*请查看事项/);
  assert.match(combined, /已结束失败控制事项.*停止未确认.*请查看事项/);
  // Never duplicate m-done-ghost-dup via matter row, never cross-overwrite JW-2, never leak autonomy confirmation, never show excluded items.
  assert.equal(seen.filter(text => text.includes('已结束伴随等待停止')).length, 1);
  assert.doesNotMatch(seen.find(text => text.includes('已结束第二遗留任务')), /已请求停止，等待团队确认/);
  assert.doesNotMatch(seen.find(text => text.includes('外部控制等待中')), /自动推进|原事项的对话/);
  assert.doesNotMatch(seen.find(text => text.includes('已结束失败控制事项')), /自动推进|原事项的对话/);
  assert.doesNotMatch(combined, /未开始计划|随手记灵感|KYC 验证审核|外部手工待办|已完成自动推进事项|已取消自动推进事项/);
  void d;
});
