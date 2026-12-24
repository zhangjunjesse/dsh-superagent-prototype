import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { createApp } from './server.mjs';
import { defaultModel } from './config.mjs';
import { resolveContextTagsSnapshotSync } from './context-tags.mjs';
import {
  PROJECTS_MATTERS_SETTING_ID,
  readProjectsMattersView,
  mutateProject,
  mutateMatter,
  mutateTrash,
  formatProjectsMattersForPrompt,
  stripMatterDirectiveBlock,
  extractAndApplyMatterUpdate,
  findMatterByWorkRef,
  getMatterById,
  projectReadToolName,
  projectWriteToolName,
  projectToolNames,
  projectToolDefinitions,
  executeProjectTool,
} from './projects-matters.mjs';

test('the initial turns and notification cursor cover the same history including gaps and the next delivery', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-snapshot-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(store.turnSnapshot(), { turns: [], notificationCursor: 0 });
  const notify = id => store.notification({ id, role: 'assistant', source: 'gateway' });
  notify('first'); notify('first'); notify('second');
  const snapshot = store.turnSnapshot();
  assert.deepEqual(snapshot.turns, store.turns());
  assert.equal(snapshot.notificationCursor, store.messagePage().nextCursor);
  assert.ok(snapshot.notificationCursor > snapshot.turns.length);
  notify('third');
  assert.deepEqual(store.messagePage(snapshot.notificationCursor).items.map(r => r.turn.id), ['third']);
});

test('Store seeds projects-matters revision 0 and enforces project/matter CRUD, uniqueness & CAS 409', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-unit-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const seeded = store.setting(PROJECTS_MATTERS_SETTING_ID);
  assert.equal(seeded.revision, 0);
  assert.deepEqual(seeded.value, { projects: [], matters: [], trash: [] });

  const view1 = await mutateProject(store, {
    revision: 0,
    action: 'create',
    id: 'proj-ttjf',
    name: 'TTJF',
    defaultOrgId: 'dept-ttjf',
    guardrails: '不合并 main，不发布生产',
  });
  assert.equal(view1.revision, 1);
  assert.equal(view1.projects.length, 1);
  assert.equal(view1.projects[0].defaultOrgId, 'dept-ttjf');

  // Stale revision fails with CAS 409
  await assert.rejects(
    mutateProject(store, { revision: 0, action: 'create', name: 'Other' }),
    err => err.status === 409,
  );
  // Duplicate name fails with 409
  await assert.rejects(
    mutateProject(store, { revision: 1, action: 'create', name: 'ttjf' }),
    err => err.status === 409,
  );
  // Reserved ID or control characters fail with 400
  await assert.rejects(
    mutateProject(store, { revision: 1, action: 'create', id: 'all', name: 'Bad' }),
    err => err.status === 400,
  );
  await assert.rejects(
    mutateProject(store, { revision: 1, action: 'create', name: 'Bad\nTitle' }),
    err => err.status === 400,
  );

  // Create matter under project and test inline updates & lifecycle transitions
  const mView1 = await mutateMatter(store, {
    revision: 1,
    action: 'create',
    id: 'm-alpha',
    projectId: 'proj-ttjf',
    title: 'iPad 输入适配',
    scope: '修输入法遮挡',
    involvement: 'deep',
    targetMilestone: '方案设计',
    acceptanceCriteria: '独立回归通过后提待审 PR',
  });
  assert.equal(mView1.matters.length, 1);
  assert.equal(mView1.matters[0].status, 'active');

  const mView2 = await mutateMatter(store, {
    revision: mView1.revision,
    action: 'update',
    id: 'm-alpha',
    involvement: 'auto',
    pinned: true,
    targetMilestone: '交互 Demo',
  });
  assert.equal(mView2.matters[0].involvement, 'auto');
  assert.equal(mView2.matters[0].pinned, true);
  assert.equal(mView2.matters[0].targetMilestone, '交互 Demo');

  const mPaused = await mutateMatter(store, { revision: mView2.revision, action: 'pause', id: 'm-alpha', reason: '先看真机' });
  assert.equal(mPaused.matters[0].status, 'paused');

  const mResumed = await mutateMatter(store, { revision: mPaused.revision, action: 'resume', id: 'm-alpha' });
  assert.equal(mResumed.matters[0].status, 'active');

  const mAdvanced = await mutateMatter(store, { revision: mResumed.revision, action: 'accept_advance', id: 'm-alpha', nextMilestone: '提交待审 PR' });
  assert.equal(mAdvanced.matters[0].targetMilestone, '提交待审 PR');

  const mDone = await mutateMatter(store, { revision: mAdvanced.revision, action: 'accept_done', id: 'm-alpha' });
  assert.equal(mDone.matters[0].status, 'done');

  const mReopen = await mutateMatter(store, { revision: mDone.revision, action: 'reopen', id: 'm-alpha' });
  assert.equal(mReopen.matters[0].status, 'active');

  const mCancel = await mutateMatter(store, { revision: mReopen.revision, action: 'cancel', id: 'm-alpha' });
  assert.equal(mCancel.matters[0].status, 'cancelled');

  // Deleting project moves linked matters to 未归类 (projectId: null)
  const afterDelProj = await mutateProject(store, { revision: mCancel.revision, action: 'delete', id: 'proj-ttjf' });
  assert.equal(afterDelProj.projects.length, 0);
  assert.equal(afterDelProj.matters[0].projectId, null);
});

test('stripMatterDirectiveBlock strips complete & streaming partial directives while preserving normal code fences', () => {
  const withCodeAndDirective = [
    '这里是示例：',
    '```js',
    'const ok = 1;',
    '```',
    '',
    '```jarvis-matter',
    '{"op":"upsert","title":"测试"}',
    '```',
  ].join('\n');
  const clean = stripMatterDirectiveBlock(withCodeAndDirective);
  assert.match(clean, /```js[\s\S]*const ok = 1;[\s\S]*```/);
  assert.doesNotMatch(clean, /jarvis-matter/);

  const partial = '正文内容\n```jarvis-mat';
  assert.equal(stripMatterDirectiveBlock(partial, { streaming: true }), '正文内容');
  const unclosedFence = '正文内容\n```jarvis-matter\n{"op":"ups';
  assert.equal(stripMatterDirectiveBlock(unclosedFence, { streaming: true }), '正文内容');
});

test('extractAndApplyMatterUpdate handles directives, background guardrails, plain-Markdown questions & voice switches', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-extract-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  await mutateProject(store, { revision: 0, action: 'create', id: 'proj-ttjf', name: 'TTJF', guardrails: '不合并 main' });

  // 1. Chitchat with no directive / receipts / workRefs -> zero matter created
  const chatRes = extractAndApplyMatterUpdate(store, {
    turn: { id: 't1', assistant: '今天天气不错，随时告诉我你想做什么。' },
    kind: 'user',
    userText: '随便聊聊',
  });
  assert.equal(chatRes.matterId, null);
  assert.equal((await readProjectsMattersView(store)).matters.length, 0);

  // 2. Unlinked new gatewayReceipt creates an active matter inheriting proj: tag
  const projSnapshot = resolveContextTagsSnapshotSync(store, ['proj:proj-ttjf']);
  assert.equal(projSnapshot.contextTags[0].kind, 'project');
  const submitRes = extractAndApplyMatterUpdate(store, {
    turn: { id: 't2', assistant: '已为您交办到后台研发团队。' },
    kind: 'user',
    userText: '帮我修复孩子端 iPad 输入法遮挡问题',
    contextTags: projSnapshot.contextTags,
    gatewayReceipts: [{ status: 'queued', operation: 'new', workRef: 'JW-111122223333' }],
    conversationId: 'conv-1',
  });
  assert.ok(submitRes.matterId);
  const created = findMatterByWorkRef(store, 'JW-111122223333');
  assert.equal(created.projectId, 'proj-ttjf');
  assert.equal(created.status, 'active');
  const baseline = await readProjectsMattersView(store, { inspectWork: () => ({ status: 'completed', canSubmit: false }) });
  const batched = await readProjectsMattersView(store, {
    inspectWorks: refs => {
      assert.deepEqual(refs, [created.activeWorkRef]);
      return new Map([[created.activeWorkRef, { canSubmit: false }]]);
    },
    inspectWork: () => assert.fail('no detail read expected'),
  });
  assert.deepEqual(batched, baseline);
  for (const [status, canSubmit] of [['completed', true], ['completed', false], ['merged', false], ['closed', false]]) {
    const view = await readProjectsMattersView(store, { inspectWork: workRef => ({ workRef, status, canSubmit }) });
    assert.equal(view.matters.find(matter => matter.id === created.id).activeWorkCanSubmit, canSubmit, status);
  }

  // 3. Plain-Markdown background question without jarvis-matter block degrades cleanly to clarify + options: []
  const bgPlain = extractAndApplyMatterUpdate(store, {
    turn: { id: 'notif-1', assistant: '五、下一步请您确认\n1. 是否推送候选 6ba32e79 到待审 PR？' },
    kind: 'background',
    workRefs: [{ workRef: 'JW-111122223333', questionId: 'q-999' }],
    conversationId: 'conv-1',
  });
  assert.equal(bgPlain.matterId, created.id);
  const afterPlainQ = getMatterById(store, created.id).matter;
  assert.equal(afterPlainQ.status, 'attention');
  assert.equal(afterPlainQ.actionType, 'clarify');
  assert.equal(afterPlainQ.activeQuestionId, 'q-999');
  assert.deepEqual(afterPlainQ.options, []);

  // 4. Structured directive from background cannot mark matter done (forced to attention/accept) or change involvement or forge workRef
  const bgStructured = extractAndApplyMatterUpdate(store, {
    turn: {
      id: 'notif-2',
      assistant: [
        '候选 6ba32e79 已完成独立质审。',
        '```jarvis-matter',
        JSON.stringify({
          op: 'update',
          matterId: created.id,
          involvement: 'auto',
          status: 'done',
          workRefs: ['JW-111122223333', 'JW-FORGED-999'],
          acceptanceChecks: ['同版回归通过', '已核对边界'],
          shortSub: '已完成质审待你验收',
        }),
        '```',
      ].join('\n'),
    },
    kind: 'background',
    workRefs: [{ workRef: 'JW-111122223333' }],
  });
  assert.equal(bgStructured.assistantText, '候选 6ba32e79 已完成独立质审。');
  const afterBg = getMatterById(store, created.id).matter;
  assert.equal(afterBg.status, 'attention', 'background cannot close matter directly');
  assert.equal(afterBg.actionType, 'accept');
  assert.equal(afterBg.involvement, 'deep', 'background cannot mutate involvement');
  assert.deepEqual(afterBg.workRefs, ['JW-111122223333'], 'unverified directive workRef dropped');
  assert.deepEqual(afterBg.acceptanceChecks, ['同版回归通过', '已核对边界']);

  // 5. Tagged user message: 打回修改 transitions accept -> active; voice switches involvement
  const matterSnap = resolveContextTagsSnapshotSync(store, [`matter:${created.id}`]);
  assert.equal(matterSnap.contextTags[0].kind, 'matter');
  extractAndApplyMatterUpdate(store, {
    turn: { id: 't3', assistant: '已打回给团队按要求修改。' },
    kind: 'user',
    userText: '打回修改：补上真机横屏校验',
    contextTags: matterSnap.contextTags,
  });
  const afterReject = getMatterById(store, created.id).matter;
  assert.equal(afterReject.status, 'active');
  assert.equal(afterReject.actionType, null);

  extractAndApplyMatterUpdate(store, {
    turn: { id: 't4', assistant: '好的，已切为托管少打扰。' },
    kind: 'user',
    userText: '这个事项你直接定，别老问我',
    contextTags: matterSnap.contextTags,
  });
  assert.equal(getMatterById(store, created.id).matter.involvement, 'auto');

  // Deleted/unknown proj: or matter: tags fail with 400
  assert.throws(
    () => resolveContextTagsSnapshotSync(store, ['proj:nonexistent']),
    err => err.status === 400,
  );
  assert.throws(
    () => resolveContextTagsSnapshotSync(store, ['matter:nonexistent']),
    err => err.status === 400,
  );
});

test('standalone server exposes /api/projects-matters with CSRF, CAS, RSI isolation & /api/chat directive stripping', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-srv-'));
  const upstream = createServer(async (_req, res) => {
    const reply = '已完成分析。\n\n```jarvis-matter\n{"op":"upsert","projectId":"proj-sj","title":"上下文链路整理","status":"attention","actionType":"decide","needAction":"选哪个方案？","options":[{"title":"方案A","recommended":true}]}\n```';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: reply } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const app = createApp({ dataFile: join(dir, 'state.sqlite'), vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();
  const modelSetting = app.store.setting('model');
  app.store.save('model', modelSetting.revision, { ...defaultModel, ...modelSetting.value, endpoint: `http://127.0.0.1:${upstream.address().port}`, model: 'pm-test', retries: '0' });

  t.after(async () => {
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const st = await (await fetch(`${origin}/api/state`)).json();
  assert.equal(st.projectsMatters, true);

  // CSRF required for PUT
  const noCsrf = await fetch(`${origin}/api/projects-matters/projects`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 0, action: 'create', id: 'proj-sj', name: 'SuperJarvis' }),
  });
  assert.equal(noCsrf.status, 403);

  const createdProj = await (await fetch(`${origin}/api/projects-matters/projects`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ revision: 0, action: 'create', id: 'proj-sj', name: 'SuperJarvis' }),
  })).json();
  assert.equal(createdProj.projects.length, 1);

  // RSI research rejects proj: contextTagIds
  const obs = createHash('sha256').update('pm-rsi').digest('hex');
  const rsiReject = await fetch(`${origin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ id: 'rsi-turn-pm', text: `[RSI-RESEARCH/${obs}]\nverify`, contextTagIds: ['proj:proj-sj'] }),
  });
  assert.equal(rsiReject.status, 400);

  // Normal /api/chat extracts directive, strips block from assistant turn, and persists turn.matterId
  const chatRes = await fetch(`${origin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ id: 'pm-chat-turn-1', text: '帮我梳理项目上下文', contextTagIds: ['proj:proj-sj'] }),
  });
  assert.equal(chatRes.status, 200);
  const ndjson = (await chatRes.text()).trim().split('\n').map(line => JSON.parse(line));
  const doneEvent = ndjson.find(e => e.type === 'done');
  assert.equal(doneEvent.turn.assistant, '已完成分析。');
  assert.ok(doneEvent.turn.matterId);

  const pmView = await (await fetch(`${origin}/api/projects-matters`)).json();
  assert.equal(pmView.matters.length, 1);
  assert.equal(pmView.matters[0].id, doneEvent.turn.matterId);
  assert.equal(pmView.matters[0].projectId, 'proj-sj');
  assert.equal(pmView.matters[0].actionType, 'decide');

  const auditRes = await (await fetch(`${origin}/api/projects-matters/matters/${encodeURIComponent(pmView.matters[0].id)}/audit`)).json();
  assert.equal(auditRes.matterId, pmView.matters[0].id);
  assert.deepEqual(auditRes.tickets, []);
});

test('review regression fixes: B1 malformed directives, I2 background boundaries, I3 CAS code vs duplicate name, M2 terminal state, M3 artifact URL filter', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-reg-'));
  const upstream = createServer(async (_req, res) => {
    const reply = '已完成整理。\n\n```jarvis-matter\n{"op":"upsert","title":"容错事项","status":"attention","actionType":"accept","options":["bad",{"title":123},{"title":"合法方案"}],"acceptanceChecks":[123,"有效检查项"]}\n```';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: reply } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const app = createApp({ dataFile: join(dir, 'state.sqlite'), vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();
  const modelSetting = app.store.setting('model');
  app.store.save('model', modelSetting.revision, {
    ...defaultModel,
    ...modelSetting.value,
    endpoint: `http://127.0.0.1:${upstream.address().port}`,
    model: 'pm-reg-model',
    retries: '0',
  });
  t.after(async () => {
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  // I3: CAS 409 carries code === 'CAS_CONFLICT'; duplicate project name 409 does not
  const st = await (await fetch(`${origin}/api/state`)).json();
  const created1 = await mutateProject(app.store, { revision: 0, action: 'create', id: 'proj-a', name: 'Alpha' });
  await assert.rejects(
    mutateProject(app.store, { revision: 0, action: 'create', name: 'Beta' }),
    err => err.status === 409 && err.code === 'CAS_CONFLICT',
  );
  const dupRes = await fetch(`${origin}/api/projects-matters/projects`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ revision: created1.revision, action: 'create', name: 'Alpha' }),
  });
  assert.equal(dupRes.status, 409);
  const dupJson = await dupRes.json();
  assert.equal(dupJson.code, undefined);
  assert.match(dupJson.error, /已存在同名项目/);

  // B1: malformed options ("bad") & acceptanceChecks ([123]) in jarvis-matter never crash /api/chat
  const chatRes = await fetch(`${origin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ id: 'pm-b1-turn', text: '验收这个事项' }),
  });
  assert.equal(chatRes.status, 200);
  const doneEvent = (await chatRes.text()).trim().split('\n').map(l => JSON.parse(l)).find(e => e.type === 'done');
  assert.equal(doneEvent.turn.assistant, '已完成整理。');
  assert.ok(doneEvent.turn.matterId);
  const b1Matter = getMatterById(app.store, doneEvent.turn.matterId).matter;
  assert.deepEqual(b1Matter.options.map(o => o.title), ['合法方案']);
  assert.deepEqual(b1Matter.acceptanceChecks, ['有效检查项']);

  // B1: all-invalid checks degrade cleanly to default milestone check
  const allBadChecks = extractAndApplyMatterUpdate(app.store, {
    turn: {
      id: 'pm-b1-bad-checks',
      assistant: '待验收。\n```jarvis-matter\n{"op":"update","matterId":"' + b1Matter.id + '","status":"attention","actionType":"accept","options":"not-an-array","acceptanceChecks":[123,456]}\n```',
    },
    kind: 'user',
  });
  assert.ok(allBadChecks.matterId);
  const afterBadChecks = getMatterById(app.store, b1Matter.id).matter;
  assert.equal(afterBadChecks.acceptanceChecks.length, 1);
  assert.match(afterBadChecks.acceptanceChecks[0], /阶段交付，待你验收/);

  // M2: terminal states forbid accept_done / accept_advance / close_early / cancel
  const doneView = await mutateMatter(app.store, {
    revision: (await readProjectsMattersView(app.store)).revision,
    action: 'accept_done',
    id: b1Matter.id,
  });
  for (const forbidden of ['accept_done', 'accept_advance', 'close_early', 'cancel']) {
    await assert.rejects(
      mutateMatter(app.store, { revision: doneView.revision, action: forbidden, id: b1Matter.id }),
      err => err.status === 409,
      `${forbidden} must reject on terminal done matter`,
    );
  }

  // I2: background directive cannot hijack unrelated matter, reopen done/cancelled, pause, overwrite contract fields, or trust forged selectedWorkRef
  const activeView = await mutateMatter(app.store, {
    revision: doneView.revision,
    action: 'create',
    id: 'm-live-1',
    projectId: 'proj-a',
    title: '原始标题',
    scope: '原始边界',
    acceptanceCriteria: '原始标准',
    targetMilestone: '方案设计',
    involvement: 'deep',
  });
  // Attach JW-real-1 to m-live-1 and JW-done-1 to done matter via user receipt
  extractAndApplyMatterUpdate(app.store, {
    turn: { id: 'seed-ref-1', assistant: '已交办' },
    kind: 'user',
    gatewayReceipts: [{ status: 'queued', operation: 'append', workRef: 'JW-real-1' }],
    contextTags: [{ id: 'matter:m-live-1', kind: 'matter', matterId: 'm-live-1', name: '原始标题', contextText: 'x' }],
  });
  const forgedSelected = extractAndApplyMatterUpdate(app.store, {
    turn: { id: 'seed-forged', assistant: '收到。', selectedWorkRef: 'JW-FORGED-XYZ' },
    kind: 'user',
    contextTags: [{ id: 'matter:m-live-1', kind: 'matter', matterId: 'm-live-1', name: '原始标题', contextText: 'x' }],
  });
  assert.deepEqual(getMatterById(app.store, 'm-live-1').matter.workRefs, ['JW-real-1']);
  assert.ok(forgedSelected);

  // Background directive referencing another matterId while carrying JW-real-1 cannot hijack m-other or overwrite contract fields/pause m-live-1
  const mOther = await mutateMatter(app.store, {
    revision: (await readProjectsMattersView(app.store)).revision,
    action: 'create',
    id: 'm-other',
    title: '无关事项不应被篡改',
  });
  extractAndApplyMatterUpdate(app.store, {
    turn: {
      id: 'bg-hijack',
      assistant: '后台汇报。\n```jarvis-matter\n{"op":"update","matterId":"m-other","title":"被篡改","scope":"bad","acceptanceCriteria":"bad","targetMilestone":"更新生产","involvement":"auto","status":"paused","shortSub":"正常摘要"}\n```',
    },
    kind: 'background',
    workRefs: [{ workRef: 'JW-real-1' }],
  });
  assert.equal(getMatterById(app.store, 'm-other').matter.title, '无关事项不应被篡改');
  const liveAfterBg = getMatterById(app.store, 'm-live-1').matter;
  assert.equal(liveAfterBg.title, '原始标题');
  assert.equal(liveAfterBg.scope, '原始边界');
  assert.equal(liveAfterBg.acceptanceCriteria, '原始标准');
  assert.equal(liveAfterBg.targetMilestone, '方案设计');
  assert.equal(liveAfterBg.involvement, 'deep');
  assert.equal(liveAfterBg.status, 'active', 'background cannot pause matter');
  assert.equal(liveAfterBg.shortSub, '正常摘要');

  // Background notification tied to done matter does not reopen it
  const doneMatterId = b1Matter.id;
  const rawSet = app.store.setting('projects-matters');
  const patchedDone = rawSet.value.matters.map(m => m.id === doneMatterId ? { ...m, workRefs: ['JW-done-1'] } : m);
  app.store.save('projects-matters', rawSet.revision, { ...rawSet.value, matters: patchedDone });
  extractAndApplyMatterUpdate(app.store, {
    turn: { id: 'bg-done', assistant: '遗留通知\n```jarvis-matter\n{"op":"update","status":"active"}\n```' },
    kind: 'background',
    workRefs: [{ workRef: 'JW-done-1', questionId: 'q-late' }],
  });
  assert.equal(getMatterById(app.store, doneMatterId).matter.status, 'done');

  // M3: countFilesByWorkRef rejects unsafe URLs
  const viewWithFiles = await readProjectsMattersView(app.store, {
    readTurnArtifacts: () => [{
      workRefs: ['JW-real-1'],
      artifacts: [
        { title: '坏链接', url: 'javascript:alert(1)' },
        { title: '真成果', url: '/jarvis/api/system/dept-ttjf/artifacts/tk1/out.md' },
      ],
    }],
  });
  assert.equal(viewWithFiles.matters.find(m => m.id === 'm-live-1').fileCount, 1);
  assert.ok(mOther);
});

test('Project Hub extensions: external mode, goal/groups/upstreamDeps/logs, plan/idea/blocked/depIds cycles, cascade delete, batch_dispatch & dynamic tags', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-hub-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  // External project forces defaultOrgId: null and keeps goal/groups/initial log
  let view = await mutateProject(store, {
    revision: 0,
    action: 'create',
    id: 'proj-ext',
    name: '外部商务合作',
    mode: 'external',
    defaultOrgId: 'dept-ttjf',
    goal: '完成一季度渠道签约',
    groups: ['渠道沟通', '合同法务', '渠道沟通'],
  });
  const extProj = view.projects.find(p => p.id === 'proj-ext');
  assert.equal(extProj.mode, 'external');
  assert.equal(extProj.defaultOrgId, null);
  assert.equal(extProj.goal, '完成一季度渠道签约');
  assert.deepEqual(extProj.groups, ['渠道沟通', '合同法务']);
  assert.equal(extProj.logs.length, 1);
  assert.equal(extProj.logs[0].text, '创建项目。');

  // Project add_log
  view = await mutateProject(store, {
    revision: view.revision,
    action: 'add_log',
    id: 'proj-ext',
    logText: '与合作方敲定初步分成比例',
  });
  assert.equal(view.projects.find(p => p.id === 'proj-ext').logs[0].text, '与合作方敲定初步分成比例');

  // SJ project with mode: sj
  view = await mutateProject(store, {
    revision: view.revision,
    action: 'create',
    id: 'proj-sj',
    name: 'TTJF 移动端',
    mode: 'sj',
    defaultOrgId: 'dept-ttjf',
    goal: '完成孩子端与家长端核心体验升级',
    groups: ['家长端', '孩子端'],
  });
  const sjProj = view.projects.find(p => p.id === 'proj-sj');
  assert.equal(sjProj.mode, 'sj');
  assert.equal(sjProj.defaultOrgId, 'dept-ttjf');

  // Create matters: plan, blocked, idea, and inbox item
  view = await mutateMatter(store, {
    revision: view.revision,
    action: 'create',
    id: 'm-dep-a',
    projectId: 'proj-ext',
    status: 'blocked',
    group: '渠道沟通',
    title: '确认最终报价口径',
    nextAction: '周三前对齐商务条款并发书面报价',
    note: '关键卡点',
  });
  view = await mutateMatter(store, {
    revision: view.revision,
    action: 'create',
    id: 'm-sj-plan1',
    projectId: 'proj-sj',
    status: 'plan',
    group: '家长端',
    title: '优化家长端首页任务卡片',
    nextAction: '对齐视觉层级并补充状态标记',
    depIds: ['m-dep-a'],
  });
  view = await mutateMatter(store, {
    revision: view.revision,
    action: 'create',
    id: 'm-sj-idea1',
    projectId: 'proj-sj',
    status: 'idea',
    title: '加分音效可考虑开关配置',
  });
  view = await mutateMatter(store, {
    revision: view.revision,
    action: 'create',
    id: 'm-inbox-1',
    projectId: null,
    status: 'idea',
    title: '孩子端加分动效随手记',
  });

  // Cycle, self-ref, and missing ref checks on depIds
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'update', id: 'm-dep-a', depIds: ['m-dep-a'] }),
    err => err.status === 400,
  );
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'update', id: 'm-dep-a', depIds: ['m-sj-plan1'] }),
    err => err.status === 400,
  );
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'update', id: 'm-dep-a', depIds: ['m-nonexistent'] }),
    err => err.status === 400,
  );

  // Valid upstreamDeps on SJ project; missing ref rejected
  await assert.rejects(
    mutateProject(store, { revision: view.revision, action: 'update', id: 'proj-sj', upstreamDeps: ['m-nonexistent'] }),
    err => err.status === 400,
  );
  view = await mutateProject(store, {
    revision: view.revision,
    action: 'update',
    id: 'proj-sj',
    upstreamDeps: ['m-dep-a'],
  });
  assert.deepEqual(view.projects.find(p => p.id === 'proj-sj').upstreamDeps, ['m-dep-a']);

  // Prompt formatting includes external tag + goal + blocked item, excludes plan & idea
  const promptText = formatProjectsMattersForPrompt(store, { kind: 'user' });
  assert.match(promptText, /外部商务合作（外部人工推进）｜目标: 完成一季度渠道签约/);
  assert.match(promptText, /TTJF 移动端（默认部门: dept-ttjf）｜目标: 完成孩子端与家长端核心体验升级/);
  assert.match(promptText, /\[m-dep-a\]/);
  assert.doesNotMatch(promptText, /\[m-sj-plan1\]/);
  assert.doesNotMatch(promptText, /\[m-sj-idea1\]/);

  // Dynamic context tags resolve goal, mode=external without orgId, and nextAction
  const { contextTags: resolvedTags } = resolveContextTagsSnapshotSync(store, ['proj:proj-ext', 'matter:m-dep-a']);
  const projTag = resolvedTags.find(t => t.id === 'proj:proj-ext');
  const matterTag = resolvedTags.find(t => t.id === 'matter:m-dep-a');
  assert.ok(projTag);
  assert.match(projTag.contextText, /外部人工推进项目/);
  assert.match(projTag.contextText, /完成一季度渠道签约/);
  assert.equal(projTag.orgId, undefined);
  assert.ok(matterTag);
  assert.match(matterTag.contextText, /周三前对齐商务条款并发书面报价/);

  // Assign inbox item into SJ project as plan
  view = await mutateMatter(store, {
    revision: view.revision,
    action: 'assign',
    id: 'm-inbox-1',
    targetProjectId: 'proj-sj',
    targetGroup: '孩子端',
    targetStatus: 'plan',
  });
  const assigned = view.matters.find(m => m.id === 'm-inbox-1');
  assert.equal(assigned.projectId, 'proj-sj');
  assert.equal(assigned.group, '孩子端');
  assert.equal(assigned.status, 'plan');

  // Matter add_log
  view = await mutateMatter(store, {
    revision: view.revision,
    action: 'add_log',
    id: 'm-sj-plan1',
    logText: '设计师已给出两套布局草图',
  });
  assert.equal(view.matters.find(m => m.id === 'm-sj-plan1').timeline[0].text, '设计师已给出两套布局草图');

  // mark_done & restore_plan
  view = await mutateMatter(store, { revision: view.revision, action: 'mark_done', id: 'm-sj-idea1' });
  let doneItem = view.matters.find(m => m.id === 'm-sj-idea1');
  assert.equal(doneItem.status, 'done');
  assert.ok(doneItem.doneAt);
  assert.ok(view.projects.find(p => p.id === 'proj-sj').logs.some(lg => lg.text.includes('加分音效可考虑开关配置')));

  view = await mutateMatter(store, { revision: view.revision, action: 'restore_plan', id: 'm-sj-idea1' });
  doneItem = view.matters.find(m => m.id === 'm-sj-idea1');
  assert.equal(doneItem.status, 'plan');
  assert.equal(doneItem.doneAt, null);

  // mark_done & update to done reject unmet depIds with 409
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'mark_done', id: 'm-sj-plan1' }),
    err => err.status === 409,
  );
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'update', id: 'm-sj-plan1', status: 'done' }),
    err => err.status === 409,
  );

  // batch_dispatch rejects external project atomically (SJ item remains plan)
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'batch_dispatch', ids: ['m-sj-plan1', 'm-dep-a'] }),
    err => err.status === 400,
  );
  // batch_dispatch enforces maxBatchIds = 8
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'batch_dispatch', ids: Array.from({ length: 9 }, (_, idx) => `m-fake-${idx}`) }),
    err => err.status === 400,
  );
  assert.equal((await readProjectsMattersView(store)).matters.find(m => m.id === 'm-sj-plan1').status, 'plan');

  // batch_dispatch succeeds atomically on SJ matters
  view = await mutateMatter(store, {
    revision: view.revision,
    action: 'batch_dispatch',
    ids: ['m-sj-plan1', 'm-inbox-1'],
  });
  assert.equal(view.matters.find(m => m.id === 'm-sj-plan1').status, 'active');
  assert.equal(view.matters.find(m => m.id === 'm-inbox-1').status, 'active');
  assert.ok(view.projects.find(p => p.id === 'proj-sj').logs.some(lg => lg.text.includes('已下发 2 项需求')));

  // batch_dispatch rejects attention items (409) and already-done items (409)
  const attnTurn = extractAndApplyMatterUpdate(store, {
    turn: {
      assistant: '请选择实现方式\n```jarvis-matter\n{"op":"upsert","matterId":"m-sj-plan1","status":"attention","actionType":"decide","needAction":"选一个","options":[{"title":"方案A","recommended":true}]}\n```',
    },
    kind: 'user',
    userText: '继续推进',
  });
  assert.equal(attnTurn.matterSummary.status, 'attention');
  view = await readProjectsMattersView(store);
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'batch_dispatch', ids: ['m-sj-plan1'] }),
    err => err.status === 409,
  );

  // User directive sets blocked / done (with doneAt) and '打回' clears doneAt; multi-matter context binds refs across peers
  const batchSync = extractAndApplyMatterUpdate(store, {
    turn: {
      assistant: '已拆分工单\n```jarvis-matter\n{"op":"upsert","matterId":"m-sj-plan1","status":"blocked","timelineNote":"等待接口字段确认"}\n```',
    },
    kind: 'user',
    userText: '一起跟进',
    contextTags: [
      { id: 'matter:m-sj-plan1', kind: 'matter', matterId: 'm-sj-plan1', name: 'm-sj-plan1' },
      { id: 'matter:m-inbox-1', kind: 'matter', matterId: 'm-inbox-1', name: 'm-inbox-1' },
    ],
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-batch-99' }],
    conversationId: 'conv-batch-1',
  });
  assert.equal(batchSync.matterSummary.status, 'blocked');
  assert.ok(getMatterById(store, 'm-inbox-1').matter.workRefs.includes('JW-batch-99'));
  assert.equal(getMatterById(store, 'm-inbox-1').matter.conversationId, 'conv-batch-1');

  extractAndApplyMatterUpdate(store, {
    turn: {
      assistant: '已完成\n```jarvis-matter\n{"op":"upsert","matterId":"m-sj-idea1","status":"done"}\n```',
    },
    kind: 'user',
    userText: '关闭该项',
  });
  assert.ok(getMatterById(store, 'm-sj-idea1').matter.doneAt);
  extractAndApplyMatterUpdate(store, {
    turn: { assistant: '收到，重做修改' },
    kind: 'user',
    userText: '打回修改：样式不对',
    contextTags: [{ id: 'matter:m-sj-idea1', kind: 'matter', matterId: 'm-sj-idea1', name: 'm-sj-idea1' }],
  });
  assert.equal(getMatterById(store, 'm-sj-idea1').matter.doneAt, null);

  view = await mutateMatter(store, { revision: (await readProjectsMattersView(store)).revision, action: 'mark_done', id: 'm-sj-idea1' });
  await assert.rejects(
    mutateMatter(store, { revision: view.revision, action: 'batch_dispatch', ids: ['m-sj-idea1'] }),
    err => err.status === 409,
  );

  // Deleting an external project demotes its un-dispatched blocked/active matters to plan (so they stay out of Radar)
  view = await mutateProject(store, { revision: view.revision, action: 'delete', id: 'proj-ext' });
  const detachedExtMatter = view.matters.find(m => m.id === 'm-dep-a');
  assert.equal(detachedExtMatter.projectId, null);
  assert.equal(detachedExtMatter.group, '');
  assert.equal(detachedExtMatter.status, 'plan');

  // Re-create temp dep & test delete matter cleaning depIds and project.upstreamDeps
  view = await mutateMatter(store, { revision: view.revision, action: 'create', id: 'm-dep-b', projectId: null, status: 'blocked', title: '临时前置' });
  view = await mutateProject(store, { revision: view.revision, action: 'update', id: 'proj-sj', upstreamDeps: ['m-dep-b'] });
  view = await mutateMatter(store, { revision: view.revision, action: 'update', id: 'm-sj-plan1', depIds: ['m-dep-b'] });
  view = await mutateMatter(store, { revision: view.revision, action: 'delete', id: 'm-dep-b' });
  assert.deepEqual(view.matters.find(m => m.id === 'm-sj-plan1').depIds, []);
  assert.deepEqual(view.projects.find(p => p.id === 'proj-sj').upstreamDeps, []);

  // Delete project clears child matter projectId and group
  view = await mutateProject(store, { revision: view.revision, action: 'delete', id: 'proj-sj' });
  const orphaned = view.matters.find(m => m.id === 'm-inbox-1');
  assert.equal(orphaned.projectId, null);
  assert.equal(orphaned.group, '');
});

test('Trash & Restore: lossless project/matter soft-delete, dep relinking, collision rename, purge & empty', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-trash-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let v = await readProjectsMattersView(store);
  v = await mutateProject(store, { revision: v.revision, action: 'create', id: 'p-ext', name: '海外电商', mode: 'external', groups: ['环境'] });
  v = await mutateProject(store, { revision: v.revision, action: 'create', id: 'p-dep-target', name: '下游项目', mode: 'sj' });
  v = await mutateMatter(store, { revision: v.revision, action: 'create', id: 'm-kyc', projectId: 'p-ext', group: '环境', status: 'blocked', title: 'KYC 审核', nextAction: '跟进审核' });
  v = await mutateMatter(store, { revision: v.revision, action: 'create', id: 'm-ip', projectId: 'p-ext', group: '环境', status: 'active', title: '采购住宅 IP', depIds: ['m-kyc'] });
  v = await mutateProject(store, { revision: v.revision, action: 'update', id: 'p-dep-target', upstreamDeps: ['m-kyc'] });

  // Soft-deleting a matter saves dependency refs & clears live links; restoring re-establishes them
  v = await mutateMatter(store, { revision: v.revision, action: 'delete', id: 'm-kyc', reason: '误删测试' }, { deletedBy: 'jarvis' });
  assert.equal(v.matters.some(m => m.id === 'm-kyc'), false);
  assert.deepEqual(v.matters.find(m => m.id === 'm-ip').depIds, []);
  assert.deepEqual(v.projects.find(p => p.id === 'p-dep-target').upstreamDeps, []);
  assert.equal(v.trash.length, 1);
  assert.equal(v.trash[0].kind, 'matter');
  assert.equal(v.trash[0].deletedBy, 'jarvis');
  assert.equal(v.trash[0].reason, '误删测试');

  const kycTrashId = v.trash[0].id;
  v = await mutateTrash(store, { revision: v.revision, action: 'restore', trashId: kycTrashId });
  assert.equal(v.trash.length, 0);
  const restoredKyc = v.matters.find(m => m.id === 'm-kyc');
  assert.ok(restoredKyc);
  assert.equal(restoredKyc.projectId, 'p-ext');
  assert.equal(restoredKyc.group, '环境');
  assert.ok(restoredKyc.timeline[0].text.includes('从回收站还原'));
  assert.deepEqual(v.matters.find(m => m.id === 'm-ip').depIds, ['m-kyc']);
  assert.deepEqual(v.projects.find(p => p.id === 'p-dep-target').upstreamDeps, ['m-kyc']);

  // Soft-deleting external project demotes un-dispatched active/blocked items to plan; restoring re-attaches & restores statuses
  v = await mutateProject(store, { revision: v.revision, action: 'delete', id: 'p-ext', reason: '整组误删' });
  assert.equal(v.projects.some(p => p.id === 'p-ext'), false);
  assert.equal(v.matters.find(m => m.id === 'm-kyc').projectId, null);
  assert.equal(v.matters.find(m => m.id === 'm-kyc').status, 'plan');
  assert.equal(v.matters.find(m => m.id === 'm-ip').status, 'plan');
  const projTrashId = v.trash[0].id;
  assert.equal(v.trash[0].kind, 'project');
  assert.equal(v.trash[0].detachedMatters.length, 2);

  // Move one matter to p-dep-target before restoring p-ext: restore must NOT steal already re-assigned matter
  v = await mutateMatter(store, { revision: v.revision, action: 'assign', id: 'm-ip', targetProjectId: 'p-dep-target' });
  // Create same-named project to verify collision-safe rename on restore
  v = await mutateProject(store, { revision: v.revision, action: 'create', id: 'p-dup', name: '海外电商', mode: 'external' });
  v = await mutateTrash(store, { revision: v.revision, action: 'restore', trashId: projTrashId });
  const restoredExt = v.projects.find(p => p.id === 'p-ext');
  assert.ok(restoredExt);
  assert.match(restoredExt.name, /^海外电商（已还原）$/);
  const kycBack = v.matters.find(m => m.id === 'm-kyc');
  assert.equal(kycBack.projectId, 'p-ext');
  assert.equal(kycBack.group, '环境');
  assert.equal(kycBack.status, 'blocked');
  assert.equal(v.matters.find(m => m.id === 'm-ip').projectId, 'p-dep-target', 'must not steal moved matter');

  // Purge single entry & empty trash
  v = await mutateMatter(store, { revision: v.revision, action: 'delete', id: 'm-kyc' });
  v = await mutateMatter(store, { revision: v.revision, action: 'delete', id: 'm-ip' });
  assert.equal(v.trash.length, 2);
  v = await mutateTrash(store, { revision: v.revision, action: 'purge', trashId: v.trash[0].id });
  assert.equal(v.trash.length, 1);
  v = await mutateTrash(store, { revision: v.revision, action: 'empty' });
  assert.equal(v.trash.length, 0);
});

test('Native project tools: jarvis_projects_read/write execute single & batch ops, restore trash, and keep background prompts isolated', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-tools-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  assert.equal(projectToolNames.has(projectReadToolName), true);
  assert.equal(projectToolNames.has(projectWriteToolName), true);
  assert.equal(projectToolDefinitions.length, 2);

  // Batch create project, pre-req matter, plan matter, add log
  const batchRes = await executeProjectTool(store, projectWriteToolName, {
    operations: [
      { op: 'create_project', id: 'p-tool', name: '工具维护项目', mode: 'external', goal: '对话维护', groups: ['核心'] },
      { op: 'create_matter', id: 'm-tool-pre', projectId: 'p-tool', group: '核心', status: 'blocked', title: '前置步骤' },
      { op: 'create_matter', id: 'm-tool-next', projectId: 'p-tool', group: '核心', status: 'plan', title: '后续步骤', depIds: ['m-tool-pre'], nextAction: '等前置完成' },
      { op: 'create_matter', id: 'm-tool-inbox', projectId: '__unassigned__', status: 'idea', title: '随手想法' },
      { op: 'add_project_log', projectId: 'p-tool', logText: '完成首批事项梳理' },
    ],
  });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.results.length, 5);
  assert.deepEqual(batchRes.summary, { projectsCount: 1, mattersCount: 3, trashCount: 0 });

  // mark_done fails when dep is unmet; succeeds after dep is done
  await assert.rejects(
    executeProjectTool(store, projectWriteToolName, { op: 'mark_done', matterId: 'm-tool-next' }),
    err => err.status === 409 && err.message.includes('前置'),
  );
  await executeProjectTool(store, projectWriteToolName, {
    operations: [
      { op: 'mark_done', matterId: 'm-tool-pre' },
      { op: 'mark_done', matterId: 'm-tool-next' },
      { op: 'assign_matter', matterId: 'm-tool-inbox', targetProjectId: 'p-tool', targetGroup: '核心', targetStatus: 'plan' },
    ],
  });

  // Delete & read trash & restore via tool
  const delRes = await executeProjectTool(store, projectWriteToolName, { op: 'delete_matter', matterId: 'm-tool-inbox', reason: '工具直接删除' });
  const trashId = delRes.results[0].trashId;
  assert.ok(trashId);
  assert.equal(delRes.results[0].restorable, true);

  const trashRead = await executeProjectTool(store, projectReadToolName, { view: 'trash' });
  assert.equal(trashRead.trashCount, 1);
  assert.equal(trashRead.trash[0].trashId, trashId);
  assert.equal(trashRead.trash[0].deletedBy, 'jarvis');

  const restoreRes = await executeProjectTool(store, projectWriteToolName, { op: 'restore_trash', trashId });
  assert.equal(restoreRes.results[0].restored, true);
  assert.equal(restoreRes.summary.mattersCount, 3);
  assert.equal(restoreRes.summary.trashCount, 0);

  // Verify read views
  const summaryView = await executeProjectTool(store, projectReadToolName, {});
  assert.equal(summaryView.counts.projects, 1);
  assert.equal(summaryView.counts.matters, 3);
  const searchView = await executeProjectTool(store, projectReadToolName, { view: 'matters', query: '随手' });
  assert.equal(searchView.totalMatched, 1);
  assert.equal(searchView.matters[0].id, 'm-tool-inbox');
  const detailView = await executeProjectTool(store, projectReadToolName, { view: 'project_detail', projectId: 'p-tool' });
  assert.ok(detailView.project.logs.some(l => l.text === '完成首批事项梳理'));
  assert.equal(detailView.project.logs[0].text, '完成「后续步骤」。');

  // Verify unknown operation / keys fail cleanly
  await assert.rejects(executeProjectTool(store, projectReadToolName, { badKey: 1 }), err => err.status === 400);
  await assert.rejects(executeProjectTool(store, projectWriteToolName, { op: 'unknown_op' }), err => err.status === 400);

  // Verify prompt gating: user turn sees tools when allowed; background turn NEVER sees project read/write tool names
  const userPromptWithTools = formatProjectsMattersForPrompt(store, { kind: 'user', canReadProjects: true, canWriteProjects: true });
  assert.match(userPromptWithTools, /jarvis_projects_read/);
  assert.match(userPromptWithTools, /jarvis_projects_write/);
  const userPromptNoTools = formatProjectsMattersForPrompt(store, { kind: 'user', canReadProjects: false, canWriteProjects: false });
  assert.doesNotMatch(userPromptNoTools, /jarvis_projects_read|jarvis_projects_write/);
  const bgPrompt = formatProjectsMattersForPrompt(store, { kind: 'background', canReadProjects: true, canWriteProjects: true });
  assert.doesNotMatch(bgPrompt, /jarvis_projects_read|jarvis_projects_write/);
  const bgAutoPrompt = formatProjectsMattersForPrompt(store, {
    kind: 'background',
    autoAutonomyMatter: { id: 'm-tool-next', targetMilestone: '更新生产', autoContinueCount: 0 },
  });
  assert.match(bgAutoPrompt, /canSubmit === true.*严禁调用 operation="new"/);
  assert.match(bgAutoPrompt, /canSubmit === false.*operation="new"/);
});

test('background protocol selects only this delivery with full constraints even beyond the foreground list', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const guardrails = '限'.repeat(120) + '只允许设计';
  await mutateProject(store, { revision: 0, action: 'create', id: 'p-review', name: '本项目', guardrails });
  await mutateProject(store, { revision: 1, action: 'create', id: 'p-unrelated', name: '无关项目' });
  for (let i = 0; i < 31; i++) await mutateMatter(store, { revision: 2+i, action: 'create', id: 'm-review-'+i,
    title: '任务号'+i, projectId: 'p-review', scope: '完整边界'+i, acceptanceCriteria: '验收要求'+i, involvement: 'auto', targetMilestone: '方案设计' });
  const current = store.setting(PROJECTS_MATTERS_SETTING_ID).value.matters[30];
  const prompt = formatProjectsMattersForPrompt(store, { kind: 'background', autoAutonomyMatter: current });
  for (const required of [current.title, current.scope, current.acceptanceCriteria, guardrails]) assert.ok(prompt.includes(required), required);
  assert.doesNotMatch(prompt, /无关项目/);
  assert.equal(prompt.match(/任务号\d+/g).length, 1);
  extractAndApplyMatterUpdate(store, { turn: { assistant: '确认派单' }, kind: 'user', contextTags: [{ kind: 'matter', matterId: current.id }],
    gatewayReceipts: [{ status: 'queued', operation: 'new', workRef: 'JW-batch', commandId: 'c-batch' }], conversationId: 'conv-batch' });
  const pinned = getMatterById(store, current.id).matter;
  const delivery = { conversationId: 'conv-batch', events: [{ workRef: 'JW-batch' }] };
  let proof;
  const actual = formatProjectsMattersForPrompt(store, { kind: 'background', autoAutonomyMatter: pinned, delivery, attest: value => { proof = value; } });
  assert.equal(proof?.revision, store.setting(PROJECTS_MATTERS_SETTING_ID).revision);
  assert.equal(proof?.matterId, current.id);
  for (const required of [current.title, current.scope, current.acceptanceCriteria, guardrails]) assert.ok(actual.includes(required));
  assert.doesNotMatch(actual, /无关项目/);
  assert.equal(actual.match(/任务号\d+/g).length, 1);
  const empty = formatProjectsMattersForPrompt(store, { kind: 'background' });
  assert.doesNotMatch(empty, /任务号|无关项目|本项目/);
});

test('mixed notifications, stale questions and generated metadata cannot transfer a work, an allowance or a human decision', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'matter-proof-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const setting = () => store.setting(PROJECTS_MATTERS_SETTING_ID);
  const read = id => getMatterById(store, id).matter;
  const apply = (data, directive) => extractAndApplyMatterUpdate(store, {
    conversationId: 'conv', turn: { assistant: directive
      ? ['```jarvis-matter', JSON.stringify({ op: 'update', ...directive }), '```'].join('\n') : '' }, ...data,
  });
  const tags = id => [{ kind: 'matter', matterId: id }];
  for (const id of ['a', 'b']) {
    await mutateMatter(store, { revision: setting().revision, action: 'create', id, title: id, status: 'active' });
    apply({ kind: 'user', userText: '查进度', contextTags: tags(id),
      gatewayReceipts: [{ operation: 'new', workRef: 'JW-' + id }] }, { matterId: id, involvement: 'auto' });
    assert.equal(read(id).involvement, 'deep');
    assert.equal(read(id).autonomyGrant, undefined);
  }
  const elevate = { op: 'update_matter', matterId: 'a', involvement: 'auto' };
  for (const userTurn of [{ user: '查看进度', contextTagIds: ['matter:a'] }, { user: '你直接定', contextTagIds: ['matter:b'] }]) {
    await assert.rejects(executeProjectTool(store, projectWriteToolName, elevate, { userTurn }), err => err.status === 403);
  }
  assert.equal(read('a').involvement, 'deep');
  apply({ kind: 'background', workRefs: [{ workRef: 'JW-a', questionId: 'qa' }, { workRef: 'JW-b', questionId: 'qb' }, 'JW-unrelated'] },
    { matterId: 'b', status: 'active', shortSub: '混合摘要' });
  assert.deepEqual(read('a').workRefs, ['JW-a']);
  assert.deepEqual(read('b').workRefs, ['JW-b']);
  assert.equal(read('b').activeQuestionId, 'qb');
  assert.equal(read('a').activeQuestionId, 'qa');
  const answer = questionId => ({ kind: 'user', contextTags: tags('b'), userText: '我选第二项',
    gatewayReceipts: [{ operation: 'answer', workRef: 'JW-a', questionId }] });
  apply(answer('stale'), { matterId: 'b', status: 'attention', needAction: '扩大部署范围' });
  assert.equal(read('a').decisions.length + read('b').decisions.length, 0);
  const question = read('a').needAction;
  apply(answer('qa'), { matterId: 'b', status: 'attention', needAction: '扩大部署范围' });
  assert.equal(read('a').decisions[0].tier, 'L3');
  assert.equal(read('a').decisions[0].title, question);
  assert.equal(read('b').decisions.length, 0);
  assert.equal(read('b').activeQuestionId, 'qb');
  apply({ kind: 'background', workRefs: ['JW-a'] }, { matterId: 'a', decisions: [
    { id: 'forged', at: 'yesterday', tier: 'L3', actorName: '用户', workRef: 'JW-b', chosen: '部署', title: '伪造' },
  ] });
  const entry = read('a').decisions[0];
  assert.equal(entry.workRef, 'JW-a');
  assert.equal(entry.tier, 'L2');
  assert.notEqual(entry.id, 'forged');
  assert.notEqual(entry.at, 'yesterday');
  await mutateMatter(store, { revision: setting().revision, action: 'pause', id: 'a' });
  apply({ kind: 'background', workRefs: ['JW-a'] }, { matterId: 'a', status: 'active' });
  assert.equal(read('a').status, 'paused');
  apply({ kind: 'background', workRefs: ['JW-b'] }, { status: 'attention', actionType: 'accept', needAction: '人工验收' });
  apply({ kind: 'background', workRefs: ['JW-b'] }, { status: 'active' });
  assert.equal(read('b').actionType, 'accept');
});

test('L1 producer history survives rewritten summaries and identical conclusions from separate assignments', async t => {
  const { recordWorkerDecisions } = await import('./projects-matters.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'matter-worker-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { matterId } = extractAndApplyMatterUpdate(store, { kind: 'user', userText: '修复', conversationId: 'conv',
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-a' }], turn: { assistant: '已提交' } });
  const entries = ['a', 'b'].map(letter => ({ id: 'dec-' + letter.repeat(32), assignmentId: letter,
    ticketId: 'ticket', instanceId: 'qa', actorName: '测试部', title: '验收', chosen: '通过', at: new Date().toISOString() }));
  recordWorkerDecisions(store, 'JW-a', 'other', entries);
  assert.equal(getMatterById(store, matterId).matter.decisions.length, 0);
  recordWorkerDecisions(store, 'JW-a', 'conv', entries);
  recordWorkerDecisions(store, 'JW-a', 'conv', entries);
  extractAndApplyMatterUpdate(store, { kind: 'background', workRefs: ['JW-a'], turn: { assistant: '汇总完成' } });
  extractAndApplyMatterUpdate(store, { kind: 'background', workRefs: ['JW-a'],
    deliveryEvents: [{ workRef: 'JW-a', text: '### 自主决策留痕\n- **[验收]**｜采用：通过' }] });
  const decisions = getMatterById(store, matterId).matter.decisions;
  assert.deepEqual(decisions.map(d => d.producer.assignmentId), ['b', 'a']);
  assert.ok(decisions.every(d => d.tier === 'L1' && d.workRef === 'JW-a'));
  const full = Array.from({ length: 51 }, (_, i) => ({ ...entries[0], id: 'dec-' + String(i).padStart(32, '0'),
    at: new Date(Date.now() + i * 1000).toISOString(), assignmentId: String(i) }));
  recordWorkerDecisions(store, 'JW-a', 'conv', full);
  const saved = store.setting(PROJECTS_MATTERS_SETTING_ID);
  recordWorkerDecisions(store, 'JW-a', 'conv', full);
  assert.equal(store.setting(PROJECTS_MATTERS_SETTING_ID).revision, saved.revision);
  assert.equal(getMatterById(store, matterId).matter.decisions.length, 50);
});

test('production reports need explicit checks and must not synthesize verified results for a visible feature', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-production-report-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const id = 'future-reminder', workRef = 'JW-000000000049';
  await mutateMatter(store, { revision: 0, action: 'create', id, title: '提醒可提前完成', status: 'active', targetMilestone: '更新生产' });
  extractAndApplyMatterUpdate(store, { kind: 'user', turn: { assistant: '已交办' }, contextTags: [{ kind: 'matter', matterId: id }],
    gatewayReceipts: [{ operation: 'new', workRef }] });
  const report = (acceptanceChecks, productionCheck, deliveryEvents = [], extra = {}) => {
    extractAndApplyMatterUpdate(store, { kind: 'background', workRefs: [workRef], deliveryEvents, ...extra,
      turn: { assistant: ['```jarvis-matter', JSON.stringify({ op: 'update', matterId: id, status: 'done',
        shortSub: '已完成', needAction: '已上线，请验收', acceptanceChecks, productionCheck }), '```'].join('\n') } });
    return getMatterById(store, id).matter;
  };
  const incomplete = report([false, '   ']);
  assert.equal(incomplete.actionType, 'clarify');
  assert.match(incomplete.shortSub, /缺少生产实测记录/);
  assert.deepEqual(incomplete.acceptanceChecks, []);
  assert.doesNotMatch(incomplete.needAction, /已完成|已上线/);
  const checks = ['测试用户从日历打开明天的提醒，点击提前完成，刷新后日历和积分流均有记录'];
  const path = { version: '9dde2caa', role: '普通测试用户', entry: '日历打开明天的提醒', action: '点击提前完成',
    observed: '刷新后日历和积分流均有记录', evidence: '记录 reminder-path.png' };
  const receipt = { kind: 'result', workRef, reportRef: 'abcd'.repeat(8), text: '功能核对记录\n生产实测 ' + JSON.stringify(path) };
  const health = { ...receipt, text: '9dde2caa 已部署，静态资源一致，公网健康检查通过' };
  for (const delivery of [[health], [{ ...receipt, kind: 'failure' }], [{ ...receipt, workRef: 'JW-old' }],
    [receipt, health], [{ ...receipt, text: receipt.text.replace(path.action, '') }, { ...receipt, text: path.action }]]) {
    assert.equal(report(['同版测试通过', '已合并', '公网健康检查通过'], path, delivery).actionType, 'clarify');
  }
  assert.equal(report(checks, { version: '9dde2caa', role: '已部署', entry: '静态', action: '资源', observed: '一致', evidence: '公网' }, [health]).actionType, 'clarify');
  const appended = report(checks, path, [receipt], { gatewayReceipts: [{ workRef, operation: 'append' }] });
  assert.equal(appended.status, 'active');
  assert.equal(appended.actionType, null);
  const question = { kind: 'question', workRef, attentionId: 'ask', text: '是否允许用测试账号？' };
  const asked = report(checks, path, [question, receipt], { workRefs: [{workRef, questionId: 'ask'}] });
  assert.equal(asked.actionType, 'clarify');
  assert.equal(asked.needAction, question.text);
  assert.equal(report(checks, path, [receipt]).actionType, 'clarify');
  assert.equal(report(checks, path, [receipt], { gatewayReceipts: [{workRef, operation: 'answer', questionId: 'ask'}] }).status, 'active');
  const submitted = report(checks, undefined, [receipt]);
  assert.deepEqual(submitted.productionCheck, { ...path, workRef, reportRef: receipt.reportRef });
  assert.equal(submitted.status, 'attention');
  assert.equal(submitted.actionType, 'accept');
  assert.deepEqual(submitted.acceptanceChecks, checks);
  const failure = { kind: 'failure', workRef, text: '日历入口复测失败' };
  for (const ignored of [[receipt], [{ ...failure, workRef: 'JW-old' }], [{ kind: 'progress', workRef }]]) {
    assert.deepEqual(report(checks, undefined, ignored), submitted);
  }
  for (const conflict of [failure, { ...receipt, reportRef: 'ba'.repeat(16) }, health]) {
    const retired = report(checks, path, [conflict]);
    assert.equal(retired.actionType, 'clarify');
    assert.equal(retired.productionCheck, undefined);
    assert.deepEqual(retired.acceptanceChecks, []);
    assert.match(retired.shortSub, /不一致/);
    assert.equal(report(checks, undefined, [receipt]).actionType, 'accept');
  }
  const followUp = report(checks, undefined, [question], { workRefs: [{ workRef, questionId: 'ask' }] });
  assert.equal(followUp.actionType, 'clarify');
  assert.equal(followUp.activeQuestionId, 'ask');
  assert.equal(followUp.needAction, question.text);
  assert.equal(followUp.productionCheck, undefined);
  assert.match(formatProjectsMattersForPrompt(store, { kind: 'user' }), /真实用户路径/);
  assert.match(formatProjectsMattersForPrompt(store, { kind: 'background' }), /可见入口.*刷新读回.*健康检查/);
});
