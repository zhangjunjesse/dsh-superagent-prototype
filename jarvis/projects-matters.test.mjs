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
  stripMatterDirectiveBlock,
  extractAndApplyMatterUpdate,
  findMatterByWorkRef,
  getMatterById,
} from './projects-matters.mjs';

test('Store seeds projects-matters revision 0 and enforces project/matter CRUD, uniqueness & CAS 409', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-pm-unit-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const seeded = store.setting(PROJECTS_MATTERS_SETTING_ID);
  assert.equal(seeded.revision, 0);
  assert.deepEqual(seeded.value, { projects: [], matters: [] });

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
