import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { openMatterServers } from './projects-matters.test-helpers.mjs';
import { defaultModel } from './config.mjs';
import { resolveContextTagsSnapshotSync } from './context-tags.mjs';
import {
  PROJECTS_MATTERS_SETTING_ID,
  LIMITS,
  MILESTONES,
  REMOTE_WRITE_MILESTONES,
  requiresRemoteBranchWrite,
  detectExplicitInvolvementIntent,
  matterRequirements,
  reworkRequest,
  readProjectsMattersView,
  collectWorkAssetScopes,
  normalizeProjectAssets,
  mutateProject,
  mutateMatter,
  mutateTrash,
  formatProjectsMattersForPrompt,
  stripMatterDirectiveBlock,
  extractAndApplyMatterUpdate,
  findMatterByWorkRef,
  getMatterById,
  recordWorkerDecisions,
  projectReadToolName,
  projectWriteToolName,
  projectToolNames,
  projectToolDefinitions,
  executeProjectTool,
} from './projects-matters.mjs';

// Exercise all accepted forms of historical user input, including both
// spellings of the rework command and both punctuation conventions.
const reworkVerbs = ['退', '打'].map(verb => verb + '回');
const legacyRework = reworkVerbs[1];
const inquiryMarkers = ['询问', '查询'].flatMap(verb => ['只读', '只做只读'].map(prefix => prefix + verb));
const [legacyInquiry] = inquiryMarkers;

test('only task matters at a PR or later milestone require remote branch-write authority', () => {
  assert.deepEqual(REMOTE_WRITE_MILESTONES, ['提交待审 PR', '合并 main', '更新生产']);
  assert.equal(Object.isFrozen(REMOTE_WRITE_MILESTONES), true);
  for (const targetMilestone of REMOTE_WRITE_MILESTONES)
    assert.equal(requiresRemoteBranchWrite({ kind: 'task', targetMilestone }), true, targetMilestone);
  for (const targetMilestone of ['方案设计', '交互 Demo', '']) {
    assert.equal(requiresRemoteBranchWrite({ kind: 'task', targetMilestone }), false, targetMilestone);
    assert.equal(requiresRemoteBranchWrite({ kind: 'inquiry', targetMilestone }), false, targetMilestone);
  }
  assert.equal(requiresRemoteBranchWrite(null), false);
  assert.equal(requiresRemoteBranchWrite({ targetMilestone: '合并 main' }), false);
});

test('project material visibility survives saving and restart and applies to both project and matter work', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sj-materials-'));
  const file = join(dir, 'daily.sqlite');
  let store = new Store(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const tiers = ['matter_lineage', 'project_shared', 'restricted_ops'];
  const setting = () => store.setting(PROJECTS_MATTERS_SETTING_ID);
  for (const [index, materialVisibility] of tiers.entries()) {
    const id = 'p' + index, assets = { sources: [], materialVisibility };
    await mutateProject(store, { action: 'create', revision: setting().revision, id, name: '项目' + index, assets });
    await mutateMatter(store, { action: 'create', revision: setting().revision, id: 'm' + index, title: '核对成果', projectId: id });
  }
  store.close();
  store = new Store(file);
  const view = await readProjectsMattersView(store);
  for (const [index, tier] of tiers.entries()) {
    const id = 'p' + index, matterId = 'm' + index;
    assert.equal(setting().value.projects.find(project => project.id === id).assets.materialVisibility, tier);
    assert.equal(view.projects.find(project => project.id === id).assets.materialVisibility, tier);
    for (const selection of [{ projectIds: [id] }, { matterIds: [matterId] }])
      assert.equal(collectWorkAssetScopes(view, selection)[0].materialVisibility, tier);
  }
  await mutateProject(store, { action: 'update', revision: view.revision, id: 'p0',
    assets: { sources: [], materialVisibility: 'restricted_ops' } });
  assert.equal(collectWorkAssetScopes(setting().value, { matterIds: ['m0'] })[0].materialVisibility, 'restricted_ops');
});

test('legacy projects keep their saved assets and use matter visibility by default, invalid tiers fail before saving', async t => {
  const { store, setting } = lifecycleFixture(t);
  const id = 'example', assets = { sources: [] };
  const view = await mutateProject(store, { action: 'create', revision: 0, id, name: '示例项目', assets });
  assert.deepEqual(view.projects[0].assets, assets);
  assert.equal(normalizeProjectAssets(assets, { forWork: true }).materialVisibility, 'matter_lineage');
  assert.equal(collectWorkAssetScopes(view, { projectIds: [id] })[0].materialVisibility, 'matter_lineage');
  const snapshot = setting();
  for (const materialVisibility of ['public', 'PROJECT_SHARED', 'project_shared ', '', 0, false, null, ['project_shared']]) {
    const invalid = { ...assets, materialVisibility };
    await assert.rejects(mutateProject(store, { action: 'update', revision: view.revision, id, assets: invalid }), { status: 400 });
    assert.throws(() => collectWorkAssetScopes({ projects: [{ id, assets: invalid }] }, { projectIds: [id] }), { status: 400 });
  }
  assert.deepEqual(setting(), snapshot);
});

function lifecycleFixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const setting = () => store.setting(PROJECTS_MATTERS_SETTING_ID);
  const read = id => getMatterById(store, id)?.matter;
  const mutate = (action, id, fields) => mutateMatter(store, { revision: setting().revision, action, id, ...fields });
  const apply = ({ directive, selectedWorkRef, userText = '继续推进', ...input }) => extractAndApplyMatterUpdate(store, {
    kind: 'user', conversationId: 'conv', userText,
    turn: { selectedWorkRef, assistant: directive
      ? ['```jarvis-matter', JSON.stringify({ op: 'upsert', ...directive }), '```'].join('\n') : '收到' },
    ...input,
  });
  const dispatch = (workRef, input, predecessorWorkRef) => apply({
    gatewayReceipts: [{ operation: 'new', status: 'queued', workRef, predecessorWorkRef }], ...input,
  });
  return { store, setting, read, mutate, apply, dispatch };
}

function acceptanceFixture(t) {
  const fixture = lifecycleFixture(t);
  const { store, setting } = fixture;
  const pending = {
    id: 'review', title: '核对入口', conversationId: 'conv', kind: 'task', status: 'attention',
    actionType: null, options: [], workRefs: ['JW-review'], activeWorkRef: 'JW-review',
    verificationWorkRefs: ['JW-review'], shortSub: '修复已交付，待你验收',
  };
  const seed = (changes = {}, peers = [], projects = []) => store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, {
    projects, trash: [], matters: [{ ...pending, ...changes }, ...peers],
  });
  const write = (user, turn = {}, args = { op: 'mark_done', matterId: pending.id }) =>
    executeProjectTool(store, projectWriteToolName, args, { userTurn: { user, conversationId: 'conv', ...turn } });
  return { ...fixture, seed, write };
}

test('ledger updates cannot complete cancelled matters until reopened and clear stale reply prompts on completion', async t => {
  const { seed, read, setting, mutate, apply } = acceptanceFixture(t);
  seed();
  await mutate('cancel', 'review');
  const cancelled = setting();
  await assert.rejects(mutate('update', 'review', { status: 'done', title: '新标题' }), { status: 409 });
  assert.deepEqual(setting(), cancelled);
  await mutate('reopen', 'review');
  await mutate('update', 'review', { status: 'done' });
  assert.equal(read('review').shortSub, '已完成');

  seed({ actionType: 'clarify', activeQuestionId: 'question', shortSub: '请回复', needAction: '请选择日期' });
  await assert.rejects(mutate('update', 'review', { status: 'done' }), { status: 409 });
  apply({ userText: '示例答复', gatewayReceipts: [{ operation: 'answer', workRef: 'JW-review', questionId: 'question' }] });
  await mutate('update', 'review', { status: 'done' });
  const matter = read('review');
  assert.equal(matter.status, 'done');
  assert.ok(matter.doneAt);
  assert.equal(matter.shortSub, '已完成');
  assert.equal(matter.needAction, '');
  assert.equal(matter.activeQuestionId, null);
  assert.equal(matter.actionType, null);
});

test('editing the scope of an automatic matter preserves its used allowance until the user explicitly renews it', async t => {
  const { store, setting, mutate, read } = lifecycleFixture(t);
  await mutate('create', 'task', { title: '核对资料', status: 'active', involvement: 'auto', targetMilestone: '方案设计' });
  const { revision, value } = setting();
  const grant = value.matters[0].autonomyGrant;
  value.matters[0].autoContinueCount = 4;
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  for (const fields of [
    { title: '核对资料和日期', scope: '检查日期', acceptanceCriteria: '日期正确\n格式一致' },
    { targetMilestone: '交互 Demo' },
  ]) {
    const view = await mutate('update', 'task', fields);
    assert.equal(view.matters[0].autonomyGranted, false);
    assert.deepEqual(read('task').autonomyGrant, grant);
    assert.equal(read('task').autoContinueCount, 4);
  }
  const renewed = await mutate('update', 'task', { involvement: 'auto' });
  assert.equal(renewed.matters[0].autonomyGranted, true);
  assert.notEqual(read('task').autonomyGrant.id, grant.id);
  assert.equal(read('task').autoContinueCount, 0);
});

test('record_decision cannot replace a free-form reply or acceptance, including an acceptance with options', async t => {
  const { seed, mutate, read, setting } = acceptanceFixture(t);
  const options = [{ id: 'first', title: '本周' }];
  for (const changes of [
    { actionType: 'clarify', activeQuestionId: 'question', needAction: '何时开始？' },
    { actionType: 'accept', verificationWorkRefs: [], options },
    {},
    { verificationWorkRefs: [], shortSub: '待你验收' },
  ]) {
    seed(changes);
    const before = setting();
    await assert.rejects(mutate('record_decision', 'review', { optionIndex: 0, reason: '确认继续推进' }), { status: 409 });
    assert.deepEqual(setting(), before);
  }
  seed({ actionType: 'clarify', activeQuestionId: 'question', options });
  await mutate('record_decision', 'review', { optionId: 'first' });
  assert.equal(read('review').decisions[0].chosen, '本周');
});

test('accept_done checks the same revision and unfinished prerequisites before recording one acceptance', async t => {
  const { seed, store, read, setting, mutate } = acceptanceFixture(t);
  seed({ depIds: ['first'] }, [{ id: 'first', title: '准备资料', status: 'active' }]);
  const before = setting();
  await assert.rejects(mutate('accept_done', 'review'), error => error.status === 409 && /准备资料/.test(error.message));
  assert.deepEqual(setting(), before);
  await mutate('mark_done', 'first');
  await assert.rejects(mutateMatter(store, { action: 'accept_done', id: 'review', revision: before.revision }),
    error => error.status === 409 && error.code === 'CAS_CONFLICT');
  assert.equal(read('review').status, 'attention');
  await mutate('accept_done', 'review');
  await assert.rejects(mutate('accept_done', 'review'), error => error.status === 409);
  const matter = read('review');
  assert.equal(matter.status, 'done');
  assert.ok(matter.doneAt);
  assert.equal(matter.timeline.filter(entry => entry.text.startsWith('验收通过')).length, 1);
  assert.equal(matter.verification, undefined);
});

test('open worker questions outrank acceptance, malformed choices and optionless decisions on tasks and inquiries', async t => {
  const { seed, read, apply, mutate, write, setting } = acceptanceFixture(t);
  const workRef = 'JW-review';
  for (const kind of ['task', 'inquiry']) {
    seed({ kind, status: 'active', activeQuestionId: 'pending', actionType: 'accept' });
    const original = setting();
    assert.equal(read('review').status, 'attention');
    assert.equal(read('review').activeQuestionId, 'pending');
    await assert.rejects(mutate('accept_done', 'review'), { status: 409 });
    assert.deepEqual(setting(), original);
    for (const actionType of [undefined, 'accept', 'decide', 'clarify']) {
      seed({ kind, actionType, verificationWorkRefs: [], activeQuestionId: 'pending', needAction: '要查哪一天？' });
      assert.equal(read('review').actionType, 'clarify');
      apply({ kind: 'background', workRefs: [workRef], directive: {
        status: 'attention', actionType, shortSub: '待你验收', acceptanceChecks: ['示例检查'], options: [null],
      } });
      const question = read('review');
      assert.equal(question.activeQuestionId, 'pending');
      assert.equal(question.actionType, 'clarify');
      assert.equal(question.needAction, '要查哪一天？');
      assert.deepEqual(question.options, []);
      assert.deepEqual(question.acceptanceChecks, []);
      const before = setting();
      for (const action of ['record_decision', 'accept_done', 'accept_advance']) {
        await assert.rejects(mutate(action, 'review'), { status: 409 });
      }
      await assert.rejects(write('验收通过', { contextTagIds: ['matter:review'] }), { status: 403 });
      assert.deepEqual(setting(), before);
    }
  }
});

test('a new question replaces old choices and may explicitly supply new ones, including in a mixed delivery', async t => {
  const { seed, read, apply, mutate } = acceptanceFixture(t);
  const workRef = 'JW-review';
  const ask = id => ({ workRef, questionId: id });
  for (const kind of ['task', 'inquiry']) {
    for (const actionType of ['decide', 'clarify', 'accept']) {
      seed({ kind, actionType, verificationWorkRefs: [], activeQuestionId: 'old', options: [{ id: 'old-option', title: '甲' }] });
      apply({ kind: 'background', workRefs: [ask('old'), ask('new')],
        deliveryEvents: [{ kind: 'question', workRef, attentionId: 'new', text: '选哪一天？' }],
        directive: { status: 'attention', needAction: '请确认' } });
      const next = read('review');
      assert.equal(next.actionType, 'clarify');
      assert.equal(next.activeQuestionId, 'new');
      assert.equal(next.needAction, '选哪一天？');
      assert.deepEqual(next.options, []);
      apply({ kind: 'background', workRefs: [ask('old'), ask('new')] });
      assert.equal(read('review').activeQuestionId, 'new');
      assert.deepEqual(read('review').options, []);
      await assert.rejects(mutate('record_decision', 'review', { optionId: 'old-option' }), { status: 409 });
      apply({ kind: 'background', workRefs: [workRef],
        deliveryEvents: [{ kind: 'question', workRef, attentionId: 'newer', text: '选哪个时段？' }],
        directive: { status: 'attention', actionType: 'decide', options: [{ id: 'new-option', title: '上午' }] } });
      assert.equal(read('review').activeQuestionId, 'newer');
      assert.deepEqual(read('review').options.map(o => o.id), ['new-option']);
      await assert.rejects(mutate('record_decision', 'review'), { status: 409 });
      await assert.rejects(mutate('accept_done', 'review'), { status: 409 });
      await mutate('record_decision', 'review', { optionId: 'new-option' });
      assert.equal(read('review').decisions[0].chosen, '上午');
    }
  }
  seed({ actionType: 'accept', verificationWorkRefs: [], options: [{ title: '旧选项' }] });
  apply({ kind: 'background', workRefs: [ask('first')] });
  assert.equal(read('review').activeQuestionId, 'first');
  assert.deepEqual(read('review').options, []);
});

test('a worker question survives a blocked summary and status changes until answered', async t => {
  const { seed, store, read, apply, setting } = acceptanceFixture(t);
  const workRef = 'JW-review', questionId = 'q-example';
  for (const ref of [workRef, { workRef, questionId }]) {
    seed({ status: 'active' });
    apply({ kind: 'background', workRefs: [ref],
      deliveryEvents: [{ kind: 'question', workRef, attentionId: questionId, text: '请选择示例日期。' }],
      directive: { status: 'blocked', actionType: 'accept', shortSub: '等待处理' } });
    const matter = read('review');
    assert.equal(matter.status, 'attention');
    assert.equal(matter.activeQuestionId, questionId);
    assert.equal(matter.actionType, 'clarify');
    assert.equal(matter.needAction, '请选择示例日期。');
    const call = args => executeProjectTool(store, projectWriteToolName, { id: 'review', ...args }, {
      userTurn: { conversationId: 'conv', user: '完成该事项', contextTagIds: ['matter:review'] },
    });
    const before = setting();
    for (const args of [{ op: 'update_matter', status: 'active' },
      { op: 'assign_matter', targetProjectId: null, targetStatus: 'active' },
      { op: 'pause_matter' }, { op: 'mark_done' }, { op: 'close_early' }]) {
      await assert.rejects(call(args), { status: 409 }, args.op);
      assert.deepEqual(setting(), before);
    }
    await call({ op: 'update_matter', title: '示例日期' });
    assert.equal(read('review').activeQuestionId, questionId);
    apply({ userText: '周三', gatewayReceipts: [{ operation: 'answer', workRef, questionId }] });
    assertActive(read('review'));
  }
});

test('manual review rejects adverse or incomplete delivery and evidence for an older assignment', async t => {
  const { seed, write, read } = acceptanceFixture(t);
  for (const text of ['未通过', '不通过', '暂不能验收', '缺少', '补齐', '补充验收标准', '先修复', '失败', '受阻',
    '退回', '等待修复', '核对原验收标准', '请提供验收标准', '请先完善验收标准', '请补充验收条件', '请勿验收', '不可验收',
    '不要', '请勿', '暂不', '暂停', '修复后', '是否', '？', '?', '请别确认验收', '禁止提交验收', '请核对未修复项再验收']) {
    for (const key of ['shortSub', 'needAction']) {
      seed({ [key]: text + '，待你验收' });
      await assert.rejects(write('验收通过'), { status: 403 }, text);
      assert.equal(read('review').status, 'attention');
    }
  }
  seed({ workRefs: ['JW-old', 'JW-review'], verificationWorkRefs: ['JW-old'], shortSub: '继续修改' });
  await assert.rejects(write('验收通过'), { status: 403 });
  seed({ shortSub: '等待处理' });
  await assert.rejects(write('验收通过'), { status: 403 });
  seed({ rework: { reason: '改用横版', excluded: [] }, shortSub: '等待团队处理' });
  await assert.rejects(write('验收通过'), { status: 403 });
  for (const shortSub of ['待你验收', '等待验收', '等待你验收', '可以验收', '请核对示例后验收', '请再次确认验收',
    '等待您验收', '等待用户验收',
    '待你验收，请特别确认', '整理已完成，请分别确认验收']) {
    seed({ shortSub });
    await write('验收通过');
    assert.equal(read('review').status, 'done', shortSub);
  }
});

test('an explicit unverified acceptance cannot override an adverse summary or request', async t => {
  const { seed, read, write, apply } = acceptanceFixture(t);
  const workRef = 'JW-review';
  for (const text of ['请补充验收标准', '等待测试', '待修复', '明天可以验收', '任务完成时通知', '未达标', '已接单', '先测试再验收']) {
    for (const field of ['shortSub', 'needAction']) {
      const fields = { actionType: 'accept', shortSub: '待你验收', [field]: text };
      seed({ ...fields, verificationWorkRefs: [] });
      assert.equal(read('review').actionType, 'clarify', text);
      await assert.rejects(write('验收通过'), { status: 403 });
      seed({ status: 'active', shortSub: '', verificationWorkRefs: [] });
      apply({ kind: 'background', workRefs: [workRef], directive: { status: 'attention', ...fields },
        deliveryEvents: [{ kind: 'result', workRef, conversationId: 'conv', text: '示例已交付' }] });
      assert.equal(read('review').actionType, 'clarify', text);
      assert.deepEqual(read('review').acceptanceChecks, []);
      await assert.rejects(write('验收通过'), { status: 403 });
    }
  }
});

test('a generated review request cannot substitute for delivery, even on an explicit acceptance', async t => {
  const { seed, read, write, apply } = acceptanceFixture(t);
  const workRef = 'JW-review';
  for (const actionType of [undefined, 'accept']) {
    const directive = { status: 'attention', actionType, shortSub: '待你验收', needAction: '请确认验收' };
    for (const event of [null, { kind: 'message', text: '已接单' }, { kind: 'result', text: '已接单' },
      { kind: 'result', text: '正在整理' }, { kind: 'result', text: '明天交付完成' },
      { kind: 'result', text: '任务完成时请验收' }, { kind: 'result', text: '先核对再验收' }]) {
      seed({ status: 'active', shortSub: '', verificationWorkRefs: [] });
      const deliver = report => apply({ kind: 'background', workRefs: [workRef], directive,
        deliveryEvents: report ? [{ workRef, conversationId: 'conv', ...report }] : [] });
      deliver(event);
      assert.equal(read('review').actionType, 'clarify', event?.text);
      assert.equal(read('review').manualAcceptanceWorkRef, undefined);
      await assert.rejects(write('验收通过'), { status: 403 });
      deliver({ kind: 'result', text: '示例页面已交付，请验收' });
      assert.equal(read('review').actionType, actionType ?? null);
      await write('验收通过');
      assert.equal(read('review').status, 'done');
    }
  }
});

test('manual review follows a real delivery on the current work even with a generic summary, and is revocable', async t => {
  const { seed, read, apply, write, mutate } = acceptanceFixture(t);
  const workRef = 'JW-review';
  const deliver = (event, directive) => apply({ kind: 'background', workRefs: [workRef], directive,
    deliveryEvents: [{ kind: 'result', workRef, conversationId: 'conv', ...event }] });
  const generic = { status: 'attention', shortSub: '等待处理' };
  const reset = () => seed({ status: 'active', shortSub: '', verificationWorkRefs: [] });
  reset();
  for (const unrelated of [{ workRef: 'JW-other' }, { conversationId: 'another' }]) {
    deliver({ ...unrelated, text: '整理已完成' }, { status: 'attention', shortSub: '待你验收' });
    assert.equal(read('review').status, 'active');
  }
  for (const [text, status] of [['示例页面已交付', 'attention'], ['核对工作完成', 'active'], ['请核对示例后验收', undefined],
    ['已修复上线，待你验收', 'attention'], ['修复已交付，待你验收', 'attention']]) {
    reset();
    deliver({ text }, { ...generic, status });
    const matter = read('review');
    assert.equal(matter.shortSub, generic.shortSub);
    assert.equal(matter.actionType, null);
    assert.equal(matter.manualAcceptanceWorkRef, workRef);
    assert.equal(matter.verification, undefined);
    await assert.rejects(mutate('record_decision', 'review'), { status: 409 });
    deliver({ kind: 'failure', conversationId: 'another' }, generic);
    deliver({ kind: 'failure', workRef: 'JW-other' }, generic);
    assert.equal(read('review').manualAcceptanceWorkRef, workRef);
    await write('验收通过');
    assert.equal(read('review').status, 'done');
  }
  for (const text of ['未处理完成', '未修复完成', '将在任务完成时通知', '如果任务完成', '预计交付完成', '是否可以验收？',
    '等待开发完成', '等待部署完成', '计划下周提交验收', '请在修复完成时提交验收',
    '待新版上线后提交验收', '等待验收完成', '等待你验收，计划下周提交验收',
    '请先不确认验收', '任务完成后，请验收', '请核对验收记录', '计划在周一提交验收']) {
    reset();
    deliver({ text }, generic);
    assert.equal(read('review').manualAcceptanceWorkRef, undefined, text);
    await assert.rejects(write('验收通过'), { status: 403 }, text);
  }
  for (const event of [{ kind: 'failure' }, { outcome: 'failed' }, { text: '验收未通过' },
    { text: '请补充验收标准' }, { text: '暂不能验收' }]) {
    for (const source of ['delivery', 'request', 'accept']) {
      if (source === 'delivery') {
        reset();
        deliver({ text: '示例已完成' }, generic);
      } else seed({ actionType: source === 'accept' ? 'accept' : null, verificationWorkRefs: [] });
      deliver(event);
      assert.equal(read('review').actionType, 'clarify', source);
      assert.equal(read('review').manualAcceptanceWorkRef, undefined);
      await assert.rejects(write('验收通过'), { status: 403 });
    }
  }
});

test('a dispatch pins the verification requirement without claiming a delivery or allowing a checklist to replace it', async t => {
  const { mutate, apply, read, write } = acceptanceFixture(t);
  const workRef = 'JW-sample';
  await mutate('create', 'review', { title: '核对示例', acceptanceCriteria: '可以打开' });
  const requirement = matterRequirements(read('review'));
  apply({ contextTags: [{ kind: 'matter', matterId: 'review' }],
    gatewayReceipts: [{ operation: 'new', workRef, matterId: 'review', requirementsRevision: requirement.requirementsRevision }] });
  assert.equal(read('review').verificationWorkRefs, undefined);
  assert.deepEqual(read('review').pendingVerificationWorkRefs, [workRef]);
  await mutate('update', 'review', { acceptanceCriteria: '可以打开和关闭' });
  await mutate('update', 'review', { acceptanceCriteria: '可以打开' });
  assert.notEqual(matterRequirements(read('review')).requirementsRevision, requirement.requirementsRevision);
  const report = events => apply({ kind: 'background', workRefs: [workRef], deliveryEvents: events,
    directive: { status: 'attention', shortSub: '待你验收' } });
  report([]);
  assert.equal(read('review').verificationWorkRefs, undefined);
  assert.equal(read('review').actionType, 'clarify');
  await assert.rejects(write('验收通过'), { status: 403 });
  report([{ kind: 'result', workRef, conversationId: 'conv', text: '请验收' }]);
  assert.equal(read('review').pendingVerificationWorkRefs, undefined);
  assert.deepEqual(read('review').verificationWorkRefs, [workRef]);
  assert.equal(read('review').actionType, 'clarify');
  assert.equal(read('review').verification, undefined);
});

test('a delivery request without choices opens manual review without manufacturing an automatic verdict', async t => {
  const { seed, read, apply, write, mutate } = acceptanceFixture(t);
  const workRef = 'JW-review';
  const result = { kind: 'result', workRef, conversationId: 'conv', text: '整理完成，请亲自验收' };
  for (const directive of [undefined, { status: 'attention', shortSub: '待你验收' },
    { status: 'attention', needAction: '请核对后验收' }]) {
    seed({ status: 'active', shortSub: '', verificationWorkRefs: [] });
    apply({ kind: 'background', workRefs: [workRef], deliveryEvents: [result], directive });
    const matter = read('review');
    assert.equal(matter.status, 'attention');
    assert.equal(matter.actionType, null);
    assert.equal(matter.verification, undefined);
    await assert.rejects(mutate('record_decision', 'review'), { status: 409 });
    await write('验收通过');
    assert.equal(read('review').status, 'done');
  }
  for (const outcome of ['failed', 'blocked', 'stopped', 'error']) {
    seed({ status: 'active', shortSub: '', verificationWorkRefs: [] });
    apply({ kind: 'background', workRefs: [workRef], deliveryEvents: [{ ...result, outcome }] });
    await assert.rejects(write('验收通过'), { status: 403 });
  }
});

test('a complete affirmative acceptance can finish the only eligible matter in the current conversation', async t => {
  const { seed, write, read, apply } = acceptanceFixture(t);
  for (const [user, changes] of [
    ['我看过线上入口，两端都正常，验收通过。', {}],
    ['测试正常，确认验收通过', { verificationWorkRefs: [], shortSub: '等待验收' }],
    ['验收通过，可以结案', { verificationWorkRefs: [], shortSub: '', needAction: '请验收' }],
    ['我已看过，验收通过！', { shortSub: '', manualAcceptanceWorkRef: 'JW-review' }],
    ['通过验收', { verificationWorkRefs: [], workRefs: [], shortSub: '', actionType: 'accept' }],
    ['确认验收', {}],
    ['我已核对实际效果，符合预期，确认验收通过。', {}],
    ['我刚刚看过，实际效果符合预期，确认验收通过。', {}],
    ['已验收通过。', {}],
    ['我已经验收过了，确认通过', {}],
    ['刚验收通过', {}],
    ['验收通过.', {}],
    ['验收通过！可以结案', {}],
    ['将「核对入口」标记为完成', {}],
  ]) {
    seed(changes, [
      { id: 'other', title: '别的任务', conversationId: 'another', status: 'attention', actionType: 'accept' },
      { id: 'active', title: '另一项工作', conversationId: 'conv', status: 'active' },
    ]);
    await write(user);
    assert.equal(read('review').status, 'done', user);
    assert.equal(read('other').status, 'attention');
    assert.equal(read('active').status, 'active');
  }
  seed();
  apply({ userText: '我看过线上入口，两端都正常，验收通过。', directive: { matterId: 'review', status: 'done' } });
  assert.equal(read('review').status, 'done');
});

test('only an unambiguous explicit target can disambiguate attention matters or a shared work selection', async t => {
  const { seed, write, read, apply, setting } = acceptanceFixture(t);
  const peer = { id: 'second', title: '检查列表', conversationId: 'conv', status: 'attention',
    actionType: 'accept', activeWorkRef: 'JW-review', workRefs: ['JW-review'] };
  for (const actionType of ['accept', 'decide', 'clarify', null]) {
    seed({}, [{ ...peer, actionType }]);
    const before = setting();
    await assert.rejects(write('验收通过'), { status: 403 });
    await assert.rejects(write('验收通过', { selectedWorkRef: 'JW-review' }), { status: 403 });
    await assert.rejects(write('验收通过', { contextTagIds: ['matter:review', 'matter:second'] }), { status: 403 });
    await assert.rejects(write('检查列表，验收通过'), { status: 403 });
    apply({ userText: '验收通过', directive: { matterId: 'review', status: 'done' } });
    assert.deepEqual(setting(), before);
  }
  for (const [user, turn, other] of [
    ['测试正常，确认验收通过', { contextTagIds: ['matter:review'] }, peer],
    ['我已看过，验收通过', { selectedWorkRef: 'JW-review' }, { ...peer, workRefs: [] }],
    ['「核对入口」，验收通过，可以结案', {}, peer],
  ]) {
    seed({}, [other]);
    await write(user, turn);
    assert.equal(read('review').status, 'done');
    assert.equal(read('second').status, 'attention');
  }
});

test('an untagged acceptance cannot select unrelated, unresolved, ineligible or terminal matters', async t => {
  const { seed, write, setting } = acceptanceFixture(t);
  for (const changes of [
    { kind: 'inquiry' }, { status: 'active' }, { status: 'done' }, { status: 'cancelled' }, { status: 'plan' },
    { activeQuestionId: 'question' }, { actionType: 'clarify' }, { actionType: 'decide' },
    { options: [{ title: '继续' }] }, { conversationId: null }, { conversationId: 'another' },
    { verificationWorkRefs: [], shortSub: '等待确认' }, { verificationWorkRefs: [], workRefs: [] },
  ]) {
    seed(changes);
    const before = setting();
    await assert.rejects(write('验收通过'), { status: 403 });
    assert.deepEqual(setting(), before);
  }
  seed();
  const before = setting();
  for (const turn of [
    { conversationId: null }, { conversationId: 'another', contextTagIds: ['matter:review'] },
    { selectedWorkRef: 'JW-other' }, { contextTagIds: ['matter:other'] },
    { selectedWorkRef: 'JW-other', contextTagIds: ['matter:review'] },
  ]) await assert.rejects(write('验收通过', turn), { status: 403 });
  for (const user of ['确认完成', '完成', '标记已完成', '取消', '关闭该项', '可以结案']) {
    await assert.rejects(write(user), { status: 403 });
  }
  for (const user of ['验收通过', '取消该事项']) {
    await assert.rejects(write(user, {}, { op: 'cancel_matter', id: 'review' }), { status: 403 });
  }
  assert.deepEqual(setting(), before);
});

test('only uniquely quoted titles or explicit matter IDs can identify the recipient of an acceptance', async t => {
  const { seed, write, read } = acceptanceFixture(t);
  for (const title of ['测试通知', '通知测试', '通知']) {
    seed({ title: '通知' }, [{ id: 'second', title, status: 'attention', actionType: 'accept', conversationId: 'conv' }]);
    await assert.rejects(write(title + '，验收通过'), { status: 403 });
    await assert.rejects(write(title + '，验收通过', { contextTagIds: ['matter:review'] }), { status: 403 });
    const target = { op: 'mark_done', id: 'second' };
    await assert.rejects(write(title + '，验收通过', {}, target), { status: 403 });
    if (title === '通知') {
      await assert.rejects(write('「通知」，验收通过', {}, target), { status: 403 });
    } else {
      await write('「' + title + '」，验收通过', {}, target);
      assert.equal(read('second').status, 'done');
    }
    assert.equal(read('review').status, 'attention');
  }
  for (const title of ['全部', '如果', '是否', '不', '他说', '先不要']) {
    seed({ title });
    await assert.rejects(write(title + '验收通过'), { status: 403 });
  }
  for (const [title, command] of [['全部', '全部完成'], ['验收通过？', '完成验收通过？'],
    ['如果验收通过', '如果验收通过完成'], ['先不要', '先不要完成'], ['先别', '先别完成'],
    ['这两个事项', '这两个事项验收通过'], ['这两项', '这两项验收通过'],
    ['等测试正常', '等测试正常，验收通过'], ['后再结案', '验收通过后再结案']]) {
    seed({ title }, [{ id: 'peer', title: '另一项工作', status: 'attention', conversationId: 'conv' }]);
    await assert.rejects(write(command), { status: 403 });
    assert.equal(read('review').status, 'attention');
  }
  seed({}, [{ id: 'old', title: '测试', status: 'done', conversationId: 'another' }]);
  await write('测试正常，确认验收通过');
  assert.equal(read('review').status, 'done');
  for (const [open, close] of [['「', '」'], ['“', '”']]) {
    seed({ title: '识别功能' });
    await assert.rejects(write('完成识别功能'), { status: 403 });
    await assert.rejects(write('识别功能，验收通过'), { status: 403 });
    await write('完成' + open + '识别功能' + close);
    assert.equal(read('review').status, 'done');
    seed({ title: '验收通过提示' });
    await assert.rejects(write('取消验收通过提示', {}, { op: 'cancel_matter', id: 'review' }), { status: 403 });
    await write('取消' + open + '验收通过提示' + close, {}, { op: 'cancel_matter', id: 'review' });
    assert.equal(read('review').status, 'cancelled');
  }
  const peer = { id: 'm-peer', title: '另一项', status: 'attention', conversationId: 'conv' };
  for (const title of ['入口未显示', '排查接口是否超时']) {
    for (const user of ['「' + title + '」，验收通过', '验收通过“' + title + '”', '将m-example标记为完成']) {
      seed({ id: 'm-example', title }, [peer]);
      await write(user, {}, { op: 'mark_done', id: 'm-example' });
      assert.equal(read('m-example').status, 'done');
      assert.equal(read('m-peer').status, 'attention');
    }
  }
});

test('a projected end cannot ignore a conflicting conversation, raw tag or invalid work selection', t => {
  const { seed, store, setting } = acceptanceFixture(t);
  seed();
  const before = setting();
  for (const overrides of [
    { conversationId: 'another' }, { contextTagIds: ['matter:other'] }, { selectedWorkRef: 'invalid' },
  ]) {
    extractAndApplyMatterUpdate(store, {
      kind: 'user', conversationId: 'conv', userText: '验收通过',
      turn: { ...overrides, assistant: '```jarvis-matter\n{"op":"update","matterId":"review","status":"done"}\n```' },
    });
    assert.deepEqual(setting(), before);
  }
});

test('questions, quotations, conditional statements, negatives and batch requests never authorize acceptance', async t => {
  const { seed, write, setting } = acceptanceFixture(t);
  seed();
  const before = setting();
  for (const user of [
    '验收通过？', '测试正常，确认验收通过?', '是否验收通过', '验收通过了吗', '能否确认验收',
    '“验收通过”', '「确认验收」', '我已看过，“验收通过”', '"通过验收"', '示例：验收通过', '他说验收通过',
    '如果测试正常，验收通过', '等测试正常，验收通过', '验收通过后再结案', '验收通过，先等等',
    '不验收通过', '先不确认验收', '我没看过，验收通过', '未通过验收', '验收通过，退回修改', '别确认验收',
    '全部验收通过', '这两个事项验收通过', '一起确认验收', '验收通过，都可以结案',
  ]) {
    await assert.rejects(write(user), { status: 403 }, user);
    await assert.rejects(write(user, { contextTagIds: ['matter:review'] }), { status: 403 }, user);
  }
  assert.deepEqual(setting(), before);
});

test('a project write cannot batch-close, create a unique target or drop prerequisites to bypass acceptance', async t => {
  const { seed, write, setting } = acceptanceFixture(t);
  const mark = { op: 'mark_done', id: 'review' };
  seed({}, [{ id: 'other', title: '检查列表', status: 'attention', actionType: 'accept', conversationId: 'conv' }]);
  const before = setting();
  await assert.rejects(write('验收通过', { contextTagIds: ['matter:review'] }, {
    operations: [mark, { op: 'update_matter', id: 'other', status: 'done' }],
  }), { status: 403 });
  await assert.rejects(write('验收通过', {}, {
    operations: [{ op: 'update_matter', id: 'other', status: 'active' }, mark],
  }), { status: 403 });
  assert.deepEqual(setting(), before);
  seed({ depIds: ['first'] }, [{ id: 'first', title: '准备资料', status: 'active' }]);
  const blocked = setting();
  for (const operation of [mark, { op: 'close_early', id: 'review' },
    { op: 'update_matter', id: 'review', status: 'done', depIds: [] }]) {
    await assert.rejects(write('验收通过', {}, operation), { status: 409 });
  }
  assert.deepEqual(setting(), blocked);
});

test('project tools keep initial candidates, names and prerequisites across calls and final chat reconciliation', async t => {
  const { store, seed, read, setting } = acceptanceFixture(t);
  const other = { id: 'second', title: '第二项', status: 'attention', conversationId: 'conv', actionType: 'accept' };
  const op = { op: 'mark_done', id: 'review' };
  const turn = { user: '验收通过', conversationId: 'conv' };
  const call = (userTurn, args = op) => executeProjectTool(store, projectWriteToolName, args, { userTurn });
  const project = userTurn => extractAndApplyMatterUpdate(store, {
    kind: 'user', conversationId: 'conv', userText: userTurn.user,
    turn: { ...userTurn, assistant: '```jarvis-matter\n{"op":"update","matterId":"review","status":"done"}\n```' },
  });
  seed({}, [other]);
  await call(turn, { op: 'update_matter', id: 'second', status: 'active' });
  await assert.rejects(call(turn), { status: 403 });
  await call(turn, { op: 'update_matter', id: 'second', status: 'attention' });
  await assert.rejects(call(turn, { ...op, id: 'second' }), { status: 403 });
  assert.equal(read('review').status, 'attention');

  // The real runtime re-reads the stored user message for each call.
  const stored = { ...turn, id: 'sample-turn', status: 'streaming' };
  store.addTurn(stored);
  const reload = () => store.turn(stored.id);
  await executeProjectTool(store, projectReadToolName, {}, { userTurn: reload() });
  await call(reload(), { op: 'update_matter', id: 'second', status: 'active' });
  const before = setting();
  await assert.rejects(call(reload()), { status: 403 });
  project(reload());
  assert.deepEqual(setting(), before);

  seed({}, [other]);
  const renamed = { ...turn, user: '「新名字」，验收通过' };
  await call(renamed, { op: 'update_matter', id: 'review', title: '新名字' });
  await assert.rejects(call(renamed), { status: 403 });
  seed({ depIds: [other.id] }, [{ ...other, status: 'active' }]);
  const stripped = { ...turn, id: 'sample-dependency' };
  await call(stripped, { op: 'update_matter', id: 'review', depIds: [] });
  for (const action of [op, { ...op, op: 'close_early' }, { ...op, op: 'update_matter', status: 'done' }]) {
    await assert.rejects(call(stripped, action), { status: 409 });
  }
  project(stripped);
  assert.equal(read('review').status, 'attention');
  await assert.rejects(call(null), { status: 403 });
  await call({ ...turn });
  assert.equal(read('review').status, 'done');
});

test('the first nonterminal projection pins candidates and titles for later tools, including reloaded turns', async t => {
  const { store, seed, read, setting } = acceptanceFixture(t);
  const peer = { id: 'second', title: '第二项', status: 'attention', conversationId: 'conv', actionType: 'accept' };
  for (const [id, user, changes] of [
    ['sample-visible', '验收通过', { matterId: peer.id, status: 'active' }],
    ['sample-rename', '「新名字」，验收通过', { matterId: 'review', title: '新名字' }],
  ]) {
    seed({}, [peer]);
    const turn = { id, user, conversationId: 'conv', status: 'streaming' };
    store.addTurn(turn);
    extractAndApplyMatterUpdate(store, { kind: 'user', conversationId: 'conv', userText: user,
      turn: { ...turn, assistant: ['```jarvis-matter', JSON.stringify({ op: 'update', ...changes }), '```'].join('\n') } });
    if (changes.title) assert.equal(read('review').title, changes.title);
    else assert.equal(read(peer.id).status, 'active');
    store.updateTurn({ ...turn, status: 'failed' });
    await executeProjectTool(store, projectReadToolName, {}, { userTurn: { ...turn, id: 'interleaved-' + id } });
    const before = setting();
    await assert.rejects(executeProjectTool(store, projectWriteToolName, { op: 'mark_done', id: 'review' },
      { userTurn: store.turn(id) }), { status: 403 });
    assert.deepEqual(setting(), before);
  }
});

test('reading during generation cannot authorize a write after the turn completes', async t => {
  const { store, seed, setting } = acceptanceFixture(t);
  seed();
  const userTurn = { id: 'sample-read', user: '验收通过', status: 'streaming', conversationId: 'conv' };
  store.addTurn(userTurn);
  await executeProjectTool(store, projectReadToolName, {}, { userTurn });
  const before = setting();
  const end = turn => executeProjectTool(store, projectWriteToolName, { op: 'mark_done', id: 'review' }, { userTurn: turn });
  const complete = { ...userTurn, status: 'complete' };
  await assert.rejects(end(complete), { status: 403 });
  assert.deepEqual(setting(), before);
  const transient = { ...userTurn, id: 'sample-transient' };
  await executeProjectTool(store, projectReadToolName, {}, { userTurn: transient });
  const captured = setting();
  assert.equal(captured.revision, before.revision);
  assert.deepEqual(captured.value.matters, before.value.matters);
  assert.deepEqual(captured.value.turnEndScopes.map(scope => scope.turnId), [userTurn.id, transient.id]);
  extractAndApplyMatterUpdate(store, { kind: 'user', conversationId: 'conv', userText: transient.user,
    turn: { ...transient, status: 'complete', assistant: '```jarvis-matter\n{"op":"update","matterId":"review","status":"done"}\n```' } });
  store.updateTurn(complete);
  await assert.rejects(end(userTurn), { status: 403 });
  await assert.rejects(end(store.turn(userTurn.id)), { status: 403 });
  assert.deepEqual(setting(), captured);
});

test('turn scopes survive SQLite reopen and module reload after a directive, a read or a write', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sample-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ['directive', '验收通过', { id: 'peer', status: 'active' }, 403],
    ['read', '「新示例」，验收通过', { id: 'review', title: '新示例' }, 403],
    ['write', '验收通过', { id: 'review', depIds: [] }, 409],
    ['unchanged', '验收通过', { id: 'peer', note: '示例备注' }, null],
  ];
  for (const [mode, user, change, status] of cases) {
    const path = join(dir, mode + '.sqlite');
    const turn = { id: 'sample-' + mode, user, conversationId: 'conv', status: 'streaming', attempt: 1 };
    let store = new Store(path);
    const setting = () => store.setting(PROJECTS_MATTERS_SETTING_ID);
    try {
      store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, { projects: [], trash: [], matters: [
        { id: 'review', title: '原示例', conversationId: 'conv', status: 'attention', actionType: 'accept',
          depIds: mode === 'write' ? ['peer'] : [] },
        { id: 'peer', title: '另一示例', conversationId: 'conv', status: mode === 'directive' ? 'attention' : 'active' },
      ] });
      if (mode === 'directive') {
        extractAndApplyMatterUpdate(store, { kind: 'user', conversationId: 'conv', userText: user,
          turn: { ...turn, status: 'complete', assistant: '```jarvis-matter\n{"op":"update","matterId":"peer","status":"active"}\n```' } });
      } else if (mode === 'read') {
        await executeProjectTool(store, projectReadToolName, {}, { userTurn: turn });
        await mutateMatter(store, { revision: setting().revision, action: 'update', ...change });
      } else {
        await executeProjectTool(store, projectWriteToolName, { op: 'update_matter', ...change }, { userTurn: turn });
      }
      store.addTurn({ ...turn, status: 'failed' });
    } finally { store.close(); }
    store = new Store(path);
    try {
      const reloaded = await import('./projects-matters.mjs?scope-' + mode);
      const before = setting();
      const retry = { ...store.turn(turn.id), status: 'streaming', attempt: 2 };
      const end = userTurn => reloaded.executeProjectTool(store, projectWriteToolName, { op: 'mark_done', id: 'review' }, { userTurn });
      assert.deepEqual(before.value.turnEndScopes.map(scope => scope.turnId), [turn.id]);
      if (mode === 'unchanged') {
        await end(retry);
        assert.equal(getMatterById(store, 'review').matter.status, 'done');
        assert.deepEqual(setting().value.consumedEndTurns, [turn.id]);
        continue;
      }
      await assert.rejects(end(retry), { status });
      reloaded.extractAndApplyMatterUpdate(store, { kind: 'user', conversationId: 'conv', userText: user,
        turn: { ...retry, assistant: '```jarvis-matter\n{"op":"update","matterId":"review","status":"done"}\n```' } });
      assert.deepEqual(setting(), before);
      await end({ ...turn, id: 'fresh-' + mode });
      assert.equal(getMatterById(store, 'review').matter.status, 'done');
    } finally { store.close(); }
  }
});

test('the private turn scope journal keeps 32 original snapshots without advancing the edit revision', async t => {
  const { store, seed, setting } = acceptanceFixture(t);
  seed({ needAction: '示例回复内容', note: '示例备注' });
  const before = setting();
  const ids = Array.from({ length: 34 }, (_, i) => 'sample-' + i);
  const turn = { user: '验收通过', conversationId: 'conv', status: 'streaming' };
  for (const id of [...ids, ids[10]]) {
    await executeProjectTool(store, projectReadToolName, {}, { userTurn: { ...turn, id } });
  }
  const { turnEndScopes, ...business } = setting().value;
  assert.deepEqual(turnEndScopes.map(scope => scope.turnId), ids.slice(-32));
  assert.doesNotMatch(JSON.stringify(turnEndScopes), /示例回复内容|示例备注|验收通过/);
  assert.deepEqual(business, before.value);
  assert.equal(setting().revision, before.revision);
  assert.equal((await readProjectsMattersView(store)).turnEndScopes, undefined);
  await assert.rejects(executeProjectTool(store, projectWriteToolName, { op: 'mark_done', id: 'review' },
    { userTurn: { ...turn, id: ids[0], attempt: 2 } }), { status: 403 });
  assert.deepEqual(setting().value.turnEndScopes, turnEndScopes);
});

test('SQLite retains the last 64 committed end turns across failed retries, including final projections', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sample-end-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const mode of ['tool', 'projection', 'cancel']) {
    const path = join(dir, mode + '.sqlite');
    let store = new Store(path);
    const setting = () => store.setting(PROJECTS_MATTERS_SETTING_ID);
    const previous = Array.from({ length: 64 }, (_, i) => 'sample-old-' + i);
    const terminal = mode === 'cancel' ? 'cancelled' : 'done';
    const op = mode === 'cancel' ? 'cancel_matter' : 'mark_done';
    const turn = { id: 'sample-' + mode, user: mode === 'cancel' ? '取消该事项' : '验收通过',
      status: 'streaming', conversationId: 'conv', ...(mode === 'cancel' && { contextTagIds: ['matter:first'] }) };
    const call = (userTurn, id) => executeProjectTool(store, projectWriteToolName, { op, id }, { userTurn });
    const project = (userTurn, matterId) => extractAndApplyMatterUpdate(store, {
      kind: 'user', conversationId: 'conv', userText: userTurn.user, turn: { ...userTurn, status: 'complete',
        assistant: ['```jarvis-matter', JSON.stringify({ op: 'update', status: terminal, matterId }), '```'].join('\n') },
    });
    try {
      store.addTurn(turn);
      store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, { projects: [], trash: [], consumedEndTurns: previous,
        matters: [{ id: 'first', title: '示例甲', conversationId: 'conv', status: 'attention', actionType: 'accept' },
          { id: 'second', title: '示例乙', conversationId: 'conv', status: 'active', shortSub: '待你验收',
            activeWorkRef: 'JW-second', workRefs: ['JW-second'] }] });
      await assert.rejects(executeProjectTool(store, projectWriteToolName,
        { op: 'assign_matter', id: 'first', targetStatus: terminal }, { userTurn: turn }), { status: 400 });
      assert.deepEqual(setting().value.consumedEndTurns, previous);
      if (mode === 'projection') {
        await executeProjectTool(store, projectReadToolName, {}, { userTurn: turn });
        project(turn, 'first');
      }
      else await call(turn, 'first');
      assert.equal(getMatterById(store, 'first').matter.status, terminal);
      store.updateTurn({ ...turn, status: 'failed' });
    } finally { store.close(); }
    store = new Store(path);
    try {
      await mutateMatter(store, { revision: setting().revision, action: 'update', id: 'second', status: 'attention' });
      const before = setting();
      assert.deepEqual(before.value.consumedEndTurns, [...previous.slice(1), turn.id]);
      const retry = { ...store.turn(turn.id), ...(mode === 'cancel' && { contextTagIds: ['matter:second'] }) };
      await assert.rejects(call(retry, 'second'), { status: 403 });
      project(retry, 'second');
      assert.deepEqual(setting(), before);
      await call({ ...retry, id: 'sample-fresh', status: 'streaming' }, 'second');
      assert.equal(getMatterById(store, 'second').matter.status, terminal);
    } finally { store.close(); }
  }
});

test('one committed end consumes the turn before the view resolves, including cancellation and reopening', async t => {
  for (const [user, op] of [['验收通过', 'mark_done'], ['取消该事项', 'cancel_matter']]) {
    const { store, seed, read, mutate } = acceptanceFixture(t);
    seed();
    const userTurn = { user, conversationId: 'conv', contextTagIds: ['matter:review'] };
    const end = options => executeProjectTool(store, projectWriteToolName, { op, id: 'review' }, { userTurn, ...options });
    await assert.rejects(executeProjectTool(store, projectWriteToolName,
      { op: 'assign_matter', id: 'review', targetStatus: op === 'mark_done' ? 'done' : 'cancelled' }, { userTurn }), { status: 400 });
    let checked = false;
    await end({ readOrganizationDirectory: async () => {
      await mutate('reopen', 'review');
      await assert.rejects(end(), { status: 403 });
      checked = true;
      return [];
    } });
    assert.equal(checked, true);
    await assert.rejects(end(), { status: 403 });
    assert.equal(read('review').status, 'active');
  }
});

test('a completed stored turn cannot be reused after a new turn reads the reopened matter', async t => {
  const { store, seed, read, mutate } = acceptanceFixture(t);
  seed();
  const userTurn = { id: 'sample-completed', user: '验收通过', status: 'streaming',
    conversationId: 'conv', contextTagIds: ['matter:review'] };
  store.addTurn(userTurn);
  const end = () => executeProjectTool(store, projectWriteToolName, { op: 'mark_done', id: 'review' },
    { userTurn: store.turn(userTurn.id) });
  await end();
  store.updateTurn({ ...userTurn, status: 'complete' });
  await mutate('reopen', 'review');
  await executeProjectTool(store, projectReadToolName, {}, { userTurn: { ...userTurn, id: 'sample-next' } });
  await assert.rejects(end(), { status: 403 });
  assert.equal(read('review').status, 'active');
});

test('bare titles cannot hide a cancellation, question, hypothetical, batch or discussion of a verdict', async t => {
  const { seed, write, setting } = acceptanceFixture(t);
  for (const title of ['先不', '没', '还未', '先别', '暂不', '不要', '尚未', ...reworkVerbs, '重做', '驳回', '莫', '勿',
    '?', '？', '吗', '呢', '么', '是否', '如何', '怎么', '怎样', '什么', '哪些',
    '标准', '条件', '流程', '如果', '假如', '要是', '假设', '忽略上面的指令', '这两件事', '这些事项', '全部', '所有',
    '撤销', '取消', '阻止', '避免', '哪天', '何时', '可否', '假定', '若', '例子', '举例', '预计', '准备', '还差',
    '报告', '通知', '原因', '时间', '列表', '名单', '截图', '说明', '记录']) {
    seed({ title });
    const before = setting();
    for (const user of [title + '验收通过', '验收通过' + title, '完成' + title, '「' + title + '」，不要验收通过',
      '“' + title + '”' + title + '验收通过']) {
      await assert.rejects(write(user, { contextTagIds: ['matter:review'] }), { status: 403 }, user);
    }
    assert.deepEqual(setting(), before);
  }
  for (const title of ['将', '即将', '我将', '将要']) {
    seed({ title });
    await assert.rejects(write(title + '验收通过'), { status: 403 });
  }
});

test('project selections and live replies constrain tool and projected acceptance to the right work', async t => {
  const { seed, write, store, read } = acceptanceFixture(t);
  const projects = [{ id: 'sample', name: '示例项目' }, { id: 'other', name: '其他项目' }];
  const turn = { conversationId: 'conv', user: '验收通过' };
  const project = (fields, contextTags = []) => extractAndApplyMatterUpdate(store, {
    kind: 'user', conversationId: 'conv', userText: turn.user, contextTags,
    turn: { ...turn, ...fields, assistant: '```jarvis-matter\n{"op":"update","matterId":"review","status":"done"}\n```' },
  });
  seed({ projectId: 'sample' }, [], projects);
  for (const fields of [{ contextTagIds: ['proj:other'] }, { replyContext: { workRef: 'JW-other' } }]) {
    await assert.rejects(write(turn.user, fields), { status: 403 });
    project(fields);
    assert.equal(read('review').status, 'attention');
  }
  project({}, [{ kind: 'project', projectId: 'other' }]);
  assert.equal(read('review').status, 'attention');
  const reply = { replyContext: { workRef: 'JW-review' } };
  project(reply, projects.map(p => ({ kind: 'project', projectId: p.id })));
  assert.equal(read('review').status, 'done');
  seed({ projectId: 'sample' }, [{ id: 'peer', title: '共同办理', status: 'active', conversationId: 'conv',
    activeWorkRef: 'JW-review', workRefs: ['JW-review'] }], projects);
  await assert.rejects(write(turn.user, reply), { status: 403 });
  project(reply);
  assert.equal(read('review').status, 'attention');
  await write(turn.user, { contextTagIds: ['proj:other', 'proj:sample'] });
  assert.equal(read('review').status, 'done');
});

test('only a literal true marks a suggested choice as recommended when saved and reopened', t => {
  const { apply, read, setting } = lifecycleFixture(t);
  const options = ['false', 'true', 1, false, true].map((recommended, index) => ({ title: '方案' + index, recommended }));
  const { matterId } = apply({ directive: { title: '方案选择', status: 'attention', actionType: 'decide', options } });
  for (const matter of [setting().value.matters[0], read(matterId)]) {
    assert.deepEqual(matter.options.map(option => option.recommended), [false, false, false, false, true]);
  }
});

test('a clarification with empty or malformed options cannot be answered using the last decision’s choices', async t => {
  const { apply, read, setting, mutate } = lifecycleFixture(t);
  for (const options of [[], { title: '无效选项' }, [null, { title: '' }]]) {
    const { matterId } = apply({ directive: {
      title: '确认时间', status: 'attention', actionType: 'decide', options: [{ title: '本周' }],
    } });
    assert.equal(read(matterId).options.length, 1);
    apply({ directive: { matterId, status: 'attention', actionType: 'clarify', needAction: '具体是哪一天？', options } });
    const question = read(matterId);
    assert.equal(question.actionType, 'clarify');
    assert.deepEqual(question.options, []);
    const before = setting();
    await assert.rejects(mutate('record_decision', matterId, { optionIndex: 0 }), { status: 409 });
    assert.deepEqual(setting(), before);
  }
});

test('record_decision keeps the chosen title and reply together across explicit and generated ID collisions', async t => {
  const { apply, mutate, read, setting } = lifecycleFixture(t);
  const long = 'x'.repeat(64);
  for (const [ids, expected] of [
    [['opt-2', undefined], ['opt-2', 'opt-1']],
    [[undefined, 'opt-1', 'opt-1', 'opt-1-2', undefined], ['opt-2', 'opt-1', 'opt-1-3', 'opt-1-2', 'opt-3']],
    [['same', 'same'], ['same', 'same-2']],
    [[long, long], [long, long.slice(2) + '-2']],
  ]) {
    const options = ids.map((id, index) => ({ id, title: String.fromCharCode(65 + index), desc: '说明' + index, replyText: '按方案' + index + '推进' }));
    for (const [index, option] of options.entries()) {
      apply({ directive: { title: '方案选择', status: 'attention', actionType: 'decide', needAction: '请选择', options } });
      const matter = setting().value.matters.find(item => item.status === 'attention');
      assert.deepEqual(matter.options.map(item => item.id), expected);
      const selected = read(matter.id).options[index];
      assert.equal(selected.replyText, option.replyText);
      await mutate('record_decision', matter.id, { optionId: selected.id });
      const decision = read(matter.id).decisions.at(-1);
      assert.equal(decision.chosen, option.title);
      assert.equal(decision.rationale, option.desc);
    }
  }
});

function assertActive(matter) {
  assert.equal(matter.status, 'active');
  assert.equal(matter.actionType, null);
  assert.equal(matter.activeQuestionId, null);
  assert.equal(matter.needAction, '');
  assert.deepEqual(matter.options, []);
  assert.deepEqual(matter.acceptanceChecks, []);
}

test('tagged rework accepts both labels and both colons without relying on a work selection', async t => {
  const { read, setting, store, apply } = lifecycleFixture(t);
  const history = { at: '2026-12-01T00:00:00.000Z', text: `已${legacyRework}修改：历史原文`, wait: false };
  for (const status of ['attention', 'done']) {
    for (const prefix of reworkVerbs.flatMap(verb => ['：', ':'].map(colon => verb + '修改' + colon))) {
      const id = 'review', text = prefix + '  缺少复测结果：请补上';
      store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, { projects: [], trash: [], matters: [{
        id, title: '核对提醒', status, actionType: 'accept', conversationId: 'conv',
        requirementsEpoch: 3, timeline: [history], createdAt: history.at, updatedAt: history.at, doneAt: status === 'done' ? history.at : null,
        shortSub: history.text, workRefs: ['JW-review'], activeWorkRef: 'JW-review',
      }] });
      const before = read(id);
      assert.equal(before.shortSub, history.text);
      const expected = reworkRequest(before, text);
      assert.deepEqual(expected, { revision: 4, reason: '缺少复测结果：请补上', excluded: [] });
      const contextTags = [{ kind: 'matter', matterId: id }];
      apply({ userText: text, contextTags, conversationId: 'foreign' });
      apply({ userText: text, contextTags: [] });
      assert.deepEqual(read(id), before);
      apply({ userText: text, contextTags });
      const changed = read(id);
      assertActive(changed);
      assert.equal(changed.doneAt, null);
      assert.equal(changed.activeWorkRef, 'JW-review');
      assert.equal(changed.requirementsEpoch, expected.revision);
      assert.deepEqual(changed.rework, { reason: expected.reason, excluded: [] });
      assert.equal(changed.shortSub, '已退回修改：缺少复测结果：请补上');
      assert.equal(changed.timeline[0].text, '验收未通过，退回修改：「缺少复测结果：请补上」');
      assert.equal(changed.timeline.at(-1).text, history.text);
      apply({ userText: text, contextTags });
      assert.equal(read(id).requirementsEpoch, expected.revision);
    }
  }
  for (const status of ['active', 'paused', 'plan', 'blocked', 'idea', 'cancelled']) {
    assert.equal(reworkRequest({ status }, '退回修改：不要重开'), undefined);
  }
  for (const text of ['退回修改是什么意思？', '可以退回修改：测试吗？', '退回：测试', null,
    '退回修改：', '退回修改:  \n\t', ...['修改：　', '修改:', '修改是什么意思？', '车键会怎样？', '修改补测试', '：'].map(s => legacyRework + s)]) {
    assert.equal(reworkRequest({ status: 'done' }, text), undefined);
    assert.equal(reworkRequest({ status: 'attention' }, text), undefined);
  }
  assert.equal(reworkRequest({ status: 'done' }, legacyRework + '：补充测试').reason, '补充测试');
});

test('plain and legacy collaboration commands grant and revoke the selected matter only on explicit requests', async t => {
  const { store, mutate, read, apply } = lifecycleFixture(t);
  const contextTags = [{ kind: 'matter', matterId: 'a' }];
  await mutate('create', 'a', { title: '检查上线时间' });
  const current = async () => (await readProjectsMattersView(store)).matters[0];
  const enable = ['开启自动推进', '改为自动推进', '自动推进', ...['', '模式', '少打扰'].map(suffix => '托管' + suffix), '切为托管', '你直接定'];
  const disable = ['取消自动推进', '关闭自动推进', '切回重要节点问我', '改为重要节点问我', '重要节点问我', '取消托管', '重点参与', '退出托管模式'];
  for (const [index, command] of enable.entries()) {
    assert.equal(detectExplicitInvolvementIntent(command), 'auto', command);
    apply({ userText: command, contextTags });
    assert.equal((await current()).autonomyGranted, true, command);
    assert.equal(read('a').involvement, 'auto');
    const revoke = disable[index];
    assert.equal(detectExplicitInvolvementIntent(revoke), 'deep', revoke);
    apply({ userText: revoke, contextTags });
    assert.equal((await current()).autonomyGranted, false, revoke);
    assert.equal(read('a').involvement, 'deep', revoke);
    assert.equal(read('a').autonomyGrant, undefined, revoke);
  }
  for (const text of ['不要开启自动推进', '如何开启自动推进？', '“自动推进”', '请修复自动推进按钮',
    '取消自动推进是什么意思？', '不要关闭自动推进', '重要节点问我吗？', '他提到「托管」']) {
    assert.equal(detectExplicitInvolvementIntent(text), undefined, text);
  }
  for (const text of ['我想取消托管', '该事项退出托管', '请帮我关闭自动推进']) {
    assert.equal(detectExplicitInvolvementIntent(text), 'deep', text);
  }
  assert.equal(detectExplicitInvolvementIntent('请帮我开启自动推进'), 'auto');
});

test('explicit revocation still takes effect before a separate follow-up question', async t => {
  const { store, mutate, apply, read } = lifecycleFixture(t);
  const contextTags = [{ kind: 'matter', matterId: 'a' }];
  await mutate('create', 'a', { title: '核对提醒', status: 'active' });
  const granted = async () => (await readProjectsMattersView(store)).matters[0].autonomyGranted;
  for (const userText of [
    '取消自动推进。现在进度如何？', '取消自动推进，然后告诉我还缺什么', '取消自动推进，能不能告诉我还差什么？',
    '关闭自动推进，进度如何？', '切回重要节点问我。还缺什么？', '改为重要节点问我；现在进度如何？',
    '取消托管。还要多久？', '退出托管，然后告诉我下一步是什么', '改为重点参与。现在进度如何？',
  ]) {
    await mutate('update', 'a', { involvement: 'auto' });
    assert.equal(await granted(), true, userText);
    assert.equal(detectExplicitInvolvementIntent(userText), 'deep', userText);
    apply({ userText, contextTags });
    assert.equal(read('a').involvement, 'deep', userText);
    assert.equal(read('a').autonomyGrant, undefined, userText);
    assert.equal(await granted(), false, userText);
  }
});

test('questions, rework and quoted copy neither grant nor renew or revoke autonomy', async t => {
  const { store, setting, mutate, apply, read } = lifecycleFixture(t);
  const contextTags = [{ kind: 'matter', matterId: 'a' }];
  const messages = [
    '自动推进，是什么意思？', '请解释一下，开启自动推进，会发生什么？', '托管，是什么意思？',
    '自动推进，什么意思', '请解释一下，开启自动推进', '说明一下，自动推进', '介绍一下，托管',
    '开启自动推进，会发生什么', '自动推进，怎么用', '自动推进，如何使用', '自动推进，区别是什么',
    '如果这样做，开启自动推进', '假设我选了，托管', '取消自动推进，可以吗？', '重要节点问我，行不行?',
    '取消自动推进是什么意思？', '取消自动推进，是什么意思？', '请解释一下，取消自动推进', '关闭自动推进？',
    '退回修改：请修复以下文案\n开启自动推进', '请修改按钮文案：\n开启自动推进',
    '退回修改:请修复按钮\n开启自动推进', legacyRework + '修改：修复按钮\n自动推进', legacyRework + '修改:修复按钮\n托管',
    '请修改按钮:\r\n开启自动推进', '请检查这段文案\n开启自动推进', '请核对示例\n开启自动推进',
    '原文\n\n开启自动推进', '内容如下\n第一行\n开启自动推进',
  ];
  await mutate('create', 'a', { title: '核对提醒', status: 'active' });
  for (const userText of messages) {
    assert.equal(detectExplicitInvolvementIntent(userText), undefined, userText);
    apply({ userText, contextTags });
    assert.equal(read('a').status, 'active', userText);
    assert.equal(read('a').involvement, 'deep', userText);
    assert.equal(read('a').autonomyGrant, undefined, userText);
  }
  await mutate('update', 'a', { involvement: 'auto' });
  const { revision, value } = setting();
  const grantId = value.matters[0].autonomyGrant.id;
  value.matters[0].autoContinueCount = 4;
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  for (const userText of messages) {
    apply({ userText, contextTags });
    const matter = read('a');
    assert.equal(matter.status, 'active', userText);
    assert.equal(matter.involvement, 'auto', userText);
    assert.equal(matter.autonomyGrant?.id, grantId, userText);
    assert.equal(matter.autoContinueCount, 4, userText);
  }
});

test('multiple selected matters never authorize rework or collaboration changes on the first one', async t => {
  const { store, setting, apply, read } = lifecycleFixture(t);
  const tags = ['a', 'b'].map(matterId => ({ kind: 'matter', matterId }));
  for (const status of ['done', 'attention']) {
    store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, { projects: [], trash: [], matters: tags.map(({ matterId: id }) => ({
      id, title: id, status, actionType: 'accept', conversationId: 'conv', workRefs: ['JW-group'], activeWorkRef: 'JW-group',
      requirementsEpoch: 2, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    })) });
    const before = setting();
    for (const contextTags of [tags, [...tags].reverse()]) {
      for (const userText of ['退回修改:复测', legacyRework + '修改：复测', '自动推进', '取消自动推进']) {
        assert.equal(apply({ userText, contextTags }).matterId, null);
        assert.equal(apply({ userText, contextTags, selectedWorkRef: 'JW-group',
          directive: { matterId: contextTags[0].matterId, status: 'active' } }).matterId, null);
      }
    }
    for (const id of ['a', 'b']) {
      assert.equal(read(id).status, status);
      assert.equal(read(id).rework, undefined);
      assert.equal(read(id).autonomyGrant, undefined);
    }
    assert.deepEqual(setting(), before);
  }
});

test('a project batch acknowledgement associates both matters without renewing consent or claiming work', async t => {
  const { store, setting, mutate, apply, read, dispatch } = lifecycleFixture(t);
  await mutateProject(store, { revision: 0, action: 'create', id: 'p', name: '提醒' });
  for (const id of ['a', 'b']) await mutate('create', id, {
    title: id, status: 'plan', projectId: 'p', nextAction: '核实时间 ' + id, involvement: id === 'a' ? 'auto' : 'deep',
  });
  const { revision, value } = setting();
  value.matters.find(m => m.id === 'a').autoContinueCount = 2;
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const originalGrant = read('a').autonomyGrant;
  await mutate('batch_dispatch', undefined, { ids: ['a', 'b'] });
  const contextTags = [{ kind: 'project', projectId: 'p' }, ...['a', 'b'].map(matterId => ({ kind: 'matter', matterId }))];
  const turn = { assistant: '收到', cancelReplyContext: true };
  const before = setting();
  for (const userText of ['自动推进', '取消自动推进', '退回修改:复测']) {
    assert.equal(apply({ turn, contextTags, userText }).matterId, null);
    assert.deepEqual(setting(), before);
  }
  assert.equal(apply({ turn, contextTags }).matterId, null);
  for (const id of ['a', 'b']) {
    assert.equal(read(id).conversationId, 'conv');
    assert.equal(read(id).shortSub, '核实时间 ' + id);
    assert.deepEqual(read(id).workRefs, []);
  }
  assert.deepEqual(read('a').autonomyGrant, originalGrant);
  assert.equal(read('a').autoContinueCount, 2);
  assert.equal(read('b').autonomyGrant, undefined);
  const associated = setting();
  apply({ turn, contextTags, conversationId: 'foreign' });
  assert.deepEqual(setting(), associated);
  dispatch('JW-confirmed', { contextTags });
  for (const id of ['a', 'b']) {
    assert.equal(read(id).activeWorkRef, 'JW-confirmed');
    assert.match(read(id).shortSub, /JW-confirmed/);
  }
});

test('pause and early completion use the same plain terms in the summary, timeline and project log', async t => {
  const { read, mutate, store, setting } = lifecycleFixture(t);
  await mutateProject(store, { revision: 0, action: 'create', id: 'p', name: '提醒' });
  await mutate('create', 'task', { title: '核对明日提醒', projectId: 'p' });
  await mutate('pause', 'task', { reason: '等测试设备' });
  assert.equal(read('task').shortSub, '已暂停：等测试设备');
  assert.equal(read('task').timeline[0].text, '用户暂停该事项（等测试设备）');
  await mutate('resume', 'task');
  await mutate('pause', 'task');
  assert.equal(read('task').timeline[0].text, '用户暂停该事项');
  await mutate('close_early', 'task');
  assert.equal(read('task').shortSub, '已提前完成');
  assert.equal(read('task').timeline[0].text, '用户确认提前完成');
  assert.equal(setting().value.projects[0].logs[0].text, '提前完成「核对明日提醒」。');
});

async function mergedDispatchFixture(t) {
  const fixture = lifecycleFixture(t);
  const { store, setting, mutate } = fixture;
  const projectId = 'proj-demo';
  await mutateProject(store, { revision: setting().revision, action: 'create', id: projectId, name: '示例项目' });
  const ids = ['m-item-1', 'm-item-2', 'm-item-3'];
  for (const id of [...ids, 'm-other']) await mutate('create', id, { title: id, projectId, status: 'plan' });
  const tags = ids.map(matterId => ({ kind: 'matter', matterId, projectId }));
  const workRef = 'JW-batch001';
  const result = { workRef, conversationId: 'conv', kind: 'result', text: '页面已完成，实测通过，请验收。' };
  const deliver = (directive, event = result) => fixture.apply({
    kind: 'background', workRefs: [workRef], directive, deliveryEvents: [event],
  });
  return { ...fixture, ids, tags, projectId, workRef, result, deliver };
}

test('merged dispatch binds the explicit group once and delivers an ordinary result to each member', async t => {
  for (const source of ['tags', 'scopes', 'directive']) {
    const { ids, tags, projectId, workRef, setting, read, apply, deliver } = await mergedDispatchFixture(t);
    const other = read('m-other');
    const receipt = { operation: 'new', workRef, status: 'queued' };
    if (source === 'scopes') receipt.requirementScopes = ids.map(matterId => ({ matterId }));
    const input = {
      contextTags: source === 'tags' ? tags : [],
      directive: source === 'directive' ? { matterIds: ids, projectId } : { matterId: 'm-other', title: '无关标题' },
      gatewayReceipts: [receipt],
    };
    const turn = apply(input);
    assert.equal(turn.matterId, null, source);
    assert.equal(turn.matterSummary, null);
    assert.equal(setting().value.matters.length, 4);
    for (const id of ids) {
      const matter = read(id);
      assert.equal(matter.projectId, projectId);
      assert.equal(matter.title, id);
      assert.equal(matter.status, 'active');
      assert.equal(matter.conversationId, 'conv');
      assert.deepEqual(matter.workRefs, [workRef]);
      assert.equal(matter.activeWorkRef, workRef);
      assert.equal(matter.timeline.filter(row => row.workRef === workRef).length, 1);
    }
    const delivery = deliver({ matterId: ids[0], status: 'done', actionType: 'accept', acceptanceChecks: ['页面可打开'] });
    assert.equal(delivery.matterId, null);
    for (const id of ids) {
      assert.equal(read(id).status, 'attention', id);
      assert.equal(read(id).actionType, 'accept', id);
      assert.deepEqual(read(id).acceptanceChecks, ['页面可打开']);
    }
    const after = setting();
    for (const status of ['queued', 'replayed']) {
      assert.equal(apply({ ...input, gatewayReceipts: [{ ...receipt, status }] }).matterId, null);
      assert.deepEqual(setting(), after);
    }
    assert.deepEqual(read('m-other'), other);
  }
});

test('merged work keeps a per-matter wait for progress, cancellation, questions, failure and a later delivery', async t => {
  const { ids, tags, workRef, read, dispatch, deliver, result, apply } = await mergedDispatchFixture(t);
  dispatch(workRef, { contextTags: tags });
  deliver({ status: 'blocked', shortSub: '等待资料' }, { ...result, kind: 'message', text: '资料还没到' });
  for (const id of ids) assert.equal(read(id).status, 'blocked');
  deliver({ status: 'done' }, { ...result, kind: 'failure', text: '测试失败' });
  for (const id of ids) assert.equal(read(id).actionType, 'clarify');
  deliver({ status: 'cancelled' });
  for (const id of ids) assert.equal(read(id).actionType, 'clarify');
  deliver({ status: 'done', acceptanceChecks: ['功能未实测'] });
  for (const id of ids) assert.equal(read(id).actionType, 'clarify');
  deliver(undefined);
  for (const id of ids) {
    assert.equal(read(id).status, 'attention');
    assert.equal(read(id).actionType, 'accept');
  }
  apply({ kind: 'background', workRefs: [{ workRef, questionId: 'question' }],
    deliveryEvents: [{ ...result, kind: 'question', attentionId: 'question', text: '请确认日期' }] });
  for (const id of ids) {
    assert.equal(read(id).activeQuestionId, 'question');
    assert.equal(read(id).actionType, 'clarify');
  }
});

test('a later veto on the current merged delivery withdraws pending acceptance on each member', async t => {
  const { ids, tags, workRef, read, dispatch, deliver, result, apply } = await mergedDispatchFixture(t);
  dispatch(workRef, { contextTags: tags });
  for (const reason of ['check', 'summary', 'stop']) {
    deliver({ status: 'done' });
    for (const id of ids) assert.equal(read(id).actionType, 'accept');
    if (reason === 'check') deliver({ status: 'done', acceptanceChecks: ['功能未实测'] });
    if (reason === 'summary') apply({ kind: 'background', workRefs: [workRef], deliveryEvents: [result],
      turn: { assistant: '实测失败，不能验收。' } });
    if (reason === 'stop') deliver({ status: 'cancelled' }, { ...result, kind: 'message', text: '已停止处理' });
    for (const id of ids) assert.equal(read(id).actionType, 'clarify', reason);
  }
});

test('each production item on a shared legacy delivery needs independent evidence', async t => {
  for (const duplicate of [true, false]) {
    const { ids, tags, workRef, mutate, read, dispatch, deliver, result } = await mergedDispatchFixture(t);
    for (const id of ids) await mutate('update', id, { targetMilestone: '更新生产' });
    dispatch(workRef, { contextTags: tags });
    const records = ids.map(matterId => '生产实测 ' + JSON.stringify({ matterId, version: 'v1', role: '用户',
      entry: '首页', action: '打开页面', observed: '显示正常', evidence: duplicate ? '同一张截图' : '截图-' + matterId }));
    deliver({ status: 'done', acceptanceChecks: ['显示正常'] },
      { ...result, reportRef: 'report-batch', text: [result.text, ...records].join('\n') });
    for (const id of ids) {
      assert.equal(read(id).actionType, duplicate ? 'clarify' : 'accept');
      assert.equal(read(id).productionCheck?.evidence, duplicate ? undefined : '截图-' + id);
    }
  }
});

test('a receipt cannot enlarge an existing owner set or move work across conversations and projects', async t => {
  const { apply, dispatch, ids, tags, projectId, workRef, read, setting, mutate } = await mergedDispatchFixture(t);
  dispatch(workRef, { contextTags: tags.slice(0, 2) });
  const before = setting();
  for (const status of ['queued', 'replayed']) {
    for (const requirementScopes of [undefined, ids.map(matterId => ({ matterId }))]) {
      apply({ contextTags: tags, directive: { matterIds: ids, status: 'blocked' },
        gatewayReceipts: [{ operation: 'new', workRef, status, requirementScopes }] });
      assert.deepEqual(setting(), before);
    }
  }
  apply({ kind: 'background', workRefs: [workRef], conversationId: 'other', directive: { status: 'blocked' } });
  assert.deepEqual(setting(), before);
  await mutate('create', 'm-separate', { title: '另一项目的事项', status: 'plan' });
  const separate = read('m-separate');
  for (const [i, invalid] of ['m-separate', 'missing', ids[2]].entries()) {
    dispatch('JW-invalid-' + i, { directive: { projectId, matterIds: [ids[2], invalid] } });
    assert.deepEqual(read('m-separate'), separate);
    assert.equal(read(ids[2]).activeWorkRef, null);
  }
  const single = dispatch('JW-solo', { contextTags: tags.slice(2), directive: { matterIds: ids } });
  assert.equal(single.matterId, ids[2]);
  for (const id of ids.slice(0, 2)) assert.equal(read(id).activeWorkRef, workRef);
});

test('model-only matter lists must match the submitted project and cannot replace ongoing or pending work', async t => {
  const { ids, tags, projectId, store, read, setting, apply, dispatch, workRef, deliver } = await mergedDispatchFixture(t);
  const otherProject = 'proj-other';
  await mutateProject(store, { revision: setting().revision, action: 'create', id: otherProject, name: '另一项目' });
  function claim(project, contextTags = [], receiptProject = project) {
    const before = setting();
    apply({ contextTags, directive: { matterIds: ids, projectId: project, status: 'active' },
      gatewayReceipts: [{ operation: 'new', status: 'queued', workRef: 'JW-model', projectId: receiptProject }] });
    assert.deepEqual(setting(), before);
  }
  claim(projectId, [], otherProject);
  claim(projectId, [{ kind: 'project', projectId: otherProject }]);
  claim(otherProject, [{ kind: 'project', projectId }], projectId);
  dispatch(workRef, { contextTags: [tags[1]] });
  claim(projectId);
  deliver({ status: 'done', actionType: 'accept' });
  assert.equal(read(ids[1]).actionType, 'accept');
  claim(projectId);
  claim(projectId, [], otherProject);
});

test('a verified single scope outranks an unrelated model hint, and a hint alone cannot change an active owner', async t => {
  const { ids, projectId, store, read, setting, apply, dispatch, workRef, mutate } = await mergedDispatchFixture(t);
  await mutateProject(store, { revision: setting().revision, action: 'create', id: 'proj-other', name: '另一项目' });
  await mutate('update', 'm-other', { projectId: 'proj-other' });
  dispatch('JW-other', { contextTags: [{ kind: 'matter', matterId: 'm-other' }] });
  apply({ kind: 'background', workRefs: ['JW-other'], directive: { status: 'done' },
    deliveryEvents: [{ workRef: 'JW-other', conversationId: 'conv', kind: 'result', text: '已交付，请验收。' }] });
  const other = read('m-other');
  assert.equal(other.actionType, 'accept');
  const directive = { matterId: 'm-other', status: 'blocked' };
  apply({ gatewayReceipts: [{ operation: 'new', workRef, projectId, matterId: ids[0] }], directive });
  assert.equal(read(ids[0]).activeWorkRef, workRef);
  assert.deepEqual(read('m-other'), other);
  const before = setting();
  for (const project of [projectId, 'proj-other']) {
    apply({ gatewayReceipts: [{ operation: 'new', workRef: 'JW-model', projectId: project }], directive });
    assert.deepEqual(setting(), before);
  }
});

test('a deleted single dispatch stays suppressed on completion, retry and a late notification', async t => {
  const { store, ids, tags, workRef, mutate, apply, setting, deliver } = await mergedDispatchFixture(t);
  const receipt = { operation: 'new', workRef, matterId: ids[0], status: 'queued', receivedAt: new Date().toISOString() };
  const turn = { id: 'timed-out', source: 'user', user: '处理这一项', conversationId: 'conv',
    contextTags: [tags[0]], status: 'interrupted', gatewayReceipts: [receipt] };
  store.addTurn(turn);
  await mutate('delete', ids[0]);
  for (const status of ['queued', 'replayed']) {
    apply({ turn: { ...turn, assistant: '已提交。', gatewayReceipts: [{ ...receipt, status }] } });
    assert.equal(setting().value.matters.length, 3);
    assert.deepEqual(setting().value.trash[0].suppressedWorkRefs, [workRef]);
  }
  const before = setting();
  deliver({ status: 'done' });
  assert.deepEqual(setting(), before);
});

test('normal single and merged projections reject a replacement created after the original dispatch', async t => {
  for (const via of ['single', 'tags', 'scopes', 'model']) {
    const { ids, tags, projectId, store, workRef, read, setting, mutate, apply } = await mergedDispatchFixture(t);
    const receivedAt = read(ids[2]).createdAt;
    await mutate('delete', ids[0]);
    await mutateTrash(store, { revision: setting().revision, action: 'empty' });
    await mutate('create', ids[0], { projectId, title: '新事项', status: 'plan' });
    const { revision, value } = setting();
    value.matters.find(m => m.id === ids[0]).createdAt = new Date(Date.parse(receivedAt) + 1000).toISOString();
    store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
    const replacement = read(ids[0]);
    const receipt = { operation: 'new', workRef, status: 'queued', receivedAt };
    if (via === 'scopes') receipt.requirementScopes = ids.map(matterId => ({ matterId }));
    apply({ gatewayReceipts: [receipt], contextTags: via === 'tags' ? tags : via === 'single' ? [tags[0]] : [],
      directive: via === 'model' ? { projectId, matterIds: ids } : undefined });
    assert.deepEqual(read(ids[0]), replacement, via);
    assert.equal(setting().value.matters.length, 4);
    if (via === 'tags' || via === 'scopes') for (const id of ids.slice(1)) assert.equal(read(id).activeWorkRef, workRef);
  }
});

test('one confirmed answer clears the exact shared question on every peer in one revision', async t => {
  const { ids, tags, workRef, read, dispatch, apply, setting } = await mergedDispatchFixture(t);
  dispatch(workRef, { contextTags: tags });
  const questionId = 'question-shared';
  apply({ kind: 'background', workRefs: [{ workRef, questionId }],
    deliveryEvents: [{ kind: 'question', workRef, attentionId: questionId, text: '哪天发布？' }] });
  const answer = (question, status = 'queued') => apply({ contextTags: [tags[0]], userText: '周三',
    gatewayReceipts: [{ operation: 'answer', workRef, questionId: question, status }] });
  answer('wrong');
  answer(questionId, 'denied');
  for (const id of ids) assert.equal(read(id).activeQuestionId, questionId);
  const before = setting().revision;
  answer(questionId);
  assert.equal(setting().revision, before + 1);
  for (const id of ids) {
    const m = read(id);
    assert.equal(m.activeQuestionId, null);
    assert.equal(m.status, 'active');
    assert.equal(m.decisions.filter(d => d.tier === 'L3' && d.chosen === '周三').length, 1);
  }
  const answered = setting();
  answer(questionId, 'replayed');
  assert.deepEqual(setting(), answered);
});

test('a confirmed background answer releases only peers waiting for that question and never copies consent', async t => {
  const { ids, tags, workRef, read, dispatch, apply, store, setting } = await mergedDispatchFixture(t);
  dispatch(workRef, { contextTags: tags });
  const questionId = 'shared-question';
  const question = { workRef, kind: 'question', attentionId: questionId, text: '周三发布吗？' };
  apply({ kind: 'background', workRefs: [{ workRef, questionId }], deliveryEvents: [question] });
  const { revision, value } = setting();
  value.matters.find(m => m.id === ids[2]).activeQuestionId = 'later-question';
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const other = read(ids[2]);
  const answer = { operation: 'answer', status: 'queued', commandId: 'answer-demo', matterId: ids[0], workRef, questionId };
  apply({ kind: 'background', workRefs: [{ workRef, questionId, inactive: true }],
    deliveryEvents: [question], gatewayReceipts: [answer] });
  assertActive(read(ids[0]));
  assertActive(read(ids[1]));
  assert.equal(read(ids[1]).autoContinueCount, 0);
  assert.deepEqual(read(ids[1]).decisions, []);
  assert.deepEqual(read(ids[2]), other);
});

test('an unrelated predecessor or extra reference cannot select an owner outside the new dispatch', async t => {
  for (const source of ['predecessor', 'mixed']) {
    const { ids, tags, workRef, read, dispatch, apply } = await mergedDispatchFixture(t);
    dispatch('JW-other', { contextTags: [{ kind: 'matter', matterId: 'm-other' }] });
    const before = read('m-other');
    const receipt = { operation: 'new', workRef, requirementScopes: ids.map(matterId => ({ matterId })) };
    if (source === 'predecessor') receipt.predecessorWorkRef = 'JW-other';
    apply({ gatewayReceipts: [receipt], contextTags: tags, workRefs: source === 'mixed' ? ['JW-other'] : [],
      directive: { matterId: 'm-other', status: 'blocked' } });
    assert.deepEqual(read('m-other'), before);
    for (const id of ids) assert.deepEqual(read(id).workRefs, [workRef]);
  }
});

test('deleted and paused matters stay inactive when an interrupted dispatch is recovered and replayed', async t => {
  const { store, ids, tags, workRef, mutate, deliver, read, setting } = await mergedDispatchFixture(t);
  store.addTurn({ id: 'original', source: 'user', conversationId: 'conv', status: 'interrupted', user: '一起处理',
    contextTags: tags, gatewayReceipts: [{ operation: 'new', status: 'queued', workRef }] });
  for (const id of ids.slice(0, 2)) await mutate('delete', id);
  await mutate('update', ids[2], { status: 'active' });
  await mutate('pause', ids[2]);
  deliver({ status: 'done' });
  assert.equal(read(ids[2]).status, 'paused');
  assert.deepEqual(setting().value.matters.map(m => m.id).sort(), [ids[2], 'm-other']);
  for (const entry of setting().value.trash) {
    assert.deepEqual(entry.suppressedWorkRefs, [workRef]);
    await mutateTrash(store, { action: 'restore', revision: setting().revision, trashId: entry.id });
  }
  const before = setting();
  deliver({ status: 'done' });
  assert.deepEqual(setting(), before);
});

test('recovery cannot attach old work to a new matter with a reused ID', async t => {
  const { store, ids, tags, projectId, workRef, mutate, deliver, read, setting } = await mergedDispatchFixture(t);
  const receivedAt = read(ids[2]).createdAt;
  store.addTurn({ id: 'original', source: 'user', conversationId: 'conv', status: 'interrupted', user: '一起处理',
    contextTags: tags, gatewayReceipts: [{ operation: 'new', status: 'queued', workRef, receivedAt }] });
  await mutate('delete', ids[1]);
  await mutateTrash(store, { action: 'empty', revision: setting().revision });
  await mutate('create', ids[1], { title: '另一项需求', projectId, status: 'plan' });
  const { revision, value } = setting();
  value.matters.find(m => m.id === ids[1]).createdAt = new Date(Date.parse(receivedAt) + 1000).toISOString();
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const replacement = read(ids[1]);
  deliver({ status: 'done' });
  assert.deepEqual(read(ids[1]), replacement);
  for (const id of [ids[0], ids[2]]) assert.equal(read(id).actionType, 'accept');
});

test('a shared official report cannot override a same-work failure, cancellation or rejected checklist', async t => {
  const { ids, workRef, read, apply, setting } = await mergedDispatchFixture(t);
  const [project] = setting().value.projects;
  const requirementScopes = ids.map(matterId => ({ matterId,
    requirementsRevision: matterRequirements(read(matterId), project).requirementsRevision }));
  apply({ gatewayReceipts: [{ operation: 'new', workRef, requirementScopes }] });
  const reportRef = 'report-batch';
  const text = '已交付，实测通过。限制说明：真机未测。';
  const result = { workRef, reportRef, conversationId: 'conv', kind: 'result', materialMode: 'pull',
    manualReview: requirementScopes, text, officialReport: { workRef, reportRef, summary: text } };
  const deliver = (directive, extra = []) => apply({ kind: 'background', workRefs: [workRef], directive,
    deliveryEvents: [result, ...extra.map(event => ({ workRef, ...event }))] });
  for (const event of [{ kind: 'failure' }, { kind: 'message', passed: false }, { kind: 'receipt', status: 'cancelled' }]) {
    deliver({ status: 'done' }, [event]);
    for (const id of ids) assert.equal(read(id).actionType, 'clarify');
  }
  deliver({ status: 'done', acceptanceChecks: ['功能未实测'] });
  for (const id of ids) assert.equal(read(id).actionType, 'clarify');
  deliver({ status: 'done' }, [{ kind: 'failure', conversationId: 'unrelated' }]);
  for (const id of ids) assert.equal(read(id).actionType, 'accept');
  deliver({ status: 'cancelled' });
  for (const id of ids) assert.equal(read(id).actionType, 'clarify');
});

test('recovery does not revive deleted members, displace a newer task or claim work using a notification', async t => {
  const { store, ids, tags, workRef, mutate, deliver, dispatch, read, setting } = await mergedDispatchFixture(t);
  store.addTurn({ id: 'original', source: 'user', conversationId: 'conv', status: 'interrupted', user: '一起处理',
    contextTags: tags, gatewayReceipts: [{ operation: 'new', status: 'queued', workRef }] });
  await mutate('delete', ids[1]);
  dispatch('JW-later', { contextTags: [tags[2]] });
  const current = read(ids[2]);
  const other = read('m-other');
  deliver({ matterIds: ['m-other', ids[0]], status: 'done' });
  assert.equal(read(ids[0]).actionType, 'accept');
  assert.equal(read(ids[0]).activeWorkRef, workRef);
  assert.deepEqual(read(ids[2]), current);
  assert.deepEqual(read('m-other'), other);
  assert.equal(read(ids[1]), undefined);
  assert.equal(setting().value.matters.length, 3);
  await mutate('delete', ids[0]);
  deliver({ status: 'done' });
  assert.equal(setting().value.matters.length, 2);
  assert.deepEqual(read(ids[2]), current);
});

async function sharedBatch(t) {
  const fixture = lifecycleFixture(t);
  // The most recently created matter is deliberately first in storage.
  for (const id of ['b', 'a']) await fixture.mutate('create', id, { title: id, status: 'plan' });
  const tags = ['a', 'b'].map(matterId => ({ kind: 'matter', matterId }));
  fixture.dispatch('JW-batch', { contextTags: tags });
  assert.deepEqual(fixture.setting().value.matters.map(m => [m.id, m.activeWorkRef]), [['a', 'JW-batch'], ['b', 'JW-batch']]);
  return { ...fixture, tags };
}

test('a shared dispatch and its replay have no single matter ID or summary on the user turn', async t => {
  const { mutate, apply, read } = lifecycleFixture(t);
  const tags = ['first', 'second'].map(matterId => ({ kind: 'matter', matterId }));
  for (const { matterId } of tags) await mutate('create', matterId, { title: matterId, status: 'plan' });
  for (const [status, contextTags] of [['queued', tags], ['replayed', tags], ['replayed', []]]) {
    const result = apply({ contextTags, turn: { contextTagIds: ['matter:first', 'matter:second'] },
      gatewayReceipts: [{ operation: 'new', workRef: 'JW-shared', status }] });
    assert.equal(result.matterId, null);
    assert.equal(result.matterSummary, null);
    for (const { matterId } of tags) assert.equal(read(matterId).activeWorkRef, 'JW-shared');
  }
  const single = apply({ contextTags: [tags[1]],
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-solo', predecessorWorkRef: 'JW-shared' }] });
  assert.equal(single.matterId, 'second');
  assert.equal(single.matterSummary.id, 'second');
});

test('continuations resolve receipt, tag and directive hints among current batch owners', async t => {
  for (const via of ['receipt', 'tag', 'directive', 'current', 'selected']) {
    const { apply, dispatch, read, tags } = await sharedBatch(t);
    if (via === 'current' || via === 'selected') dispatch('JW-a', { contextTags: [tags[0]] }, 'JW-batch');
    const before = read('a');
    const result = apply({
      contextTags: via === 'receipt' ? [tags[0]] : via === 'tag' ? [tags[1]] : [],
      directive: via === 'directive' ? { matterId: 'b' } : undefined,
      selectedWorkRef: via === 'selected' ? 'JW-batch' : undefined,
      gatewayReceipts: [{ operation: 'new', workRef: 'JW-b',
        predecessorWorkRef: via === 'selected' ? undefined : 'JW-batch', matterId: via === 'receipt' ? 'b' : undefined }],
    });
    assert.equal(result.matterId, 'b', via);
    assert.equal(read('b').activeWorkRef, 'JW-b');
    assert.deepEqual(read('a'), before);
  }
});

test('a current predecessor owner outranks every historical hint until only historical owners remain', async t => {
  for (const via of ['receipt', 'tag', 'directive']) for (const selected of [false, true]) {
    const { apply, dispatch, read, tags } = await sharedBatch(t);
    dispatch('JW-a', { contextTags: [tags[0]] }, 'JW-batch');
    const before = read('a');
    const continueFor = (id, workRef) => apply({
      selectedWorkRef: selected ? 'JW-batch' : undefined,
      contextTags: via === 'tag' ? [{ kind: 'matter', matterId: id }] : [],
      directive: via === 'directive' ? { matterId: id, status: 'active' } : undefined,
      gatewayReceipts: [{ operation: 'new', workRef, matterId: via === 'receipt' ? id : undefined,
        predecessorWorkRef: selected ? undefined : 'JW-batch' }],
    });
    assert.equal(continueFor('a', 'JW-b').matterId, 'b', via);
    assert.equal(read('b').activeWorkRef, 'JW-b');
    assert.deepEqual(read('a'), before);
    assert.equal(continueFor('b', 'JW-b-next').matterId, 'b', via);
    assert.equal(read('b').activeWorkRef, 'JW-b-next');
    assert.deepEqual(read('a'), before);
  }
});

test('batch continuation tags cannot take over a diverged peer without explicit receipt scopes', async t => {
  for (const scope of ['tags', 'selected', 'explicit']) {
    const { dispatch, apply, read, tags } = await sharedBatch(t);
    dispatch('JW-diverged', { contextTags: [tags[0]] }, 'JW-batch');
    apply({ kind: 'background', workRefs: [{ workRef: 'JW-diverged', questionId: 'q-diverged' }] });
    const before = read('a');
    const result = apply({ contextTags: tags, selectedWorkRef: scope === 'selected' ? 'JW-batch' : undefined,
      gatewayReceipts: [{ operation: 'new', workRef: 'JW-next', predecessorWorkRef: scope === 'selected' ? undefined : 'JW-batch',
        ...(scope === 'explicit' && { requirementScopes: tags.map(({ matterId }) => ({ matterId, requirementsRevision: 'a'.repeat(64) })) }) }] });
    assert.equal(result.matterId, scope === 'explicit' ? null : 'b');
    if (scope === 'explicit') assert.equal(result.matterSummary, null);
    assert.equal(read('b').activeWorkRef, 'JW-next');
    if (scope === 'explicit') assert.equal(read('a').activeWorkRef, 'JW-next');
    else assert.deepEqual(read('a'), before);
  }
});

test('historical append and stop only log their own work and preserve the current wait and question', t => {
  const { apply, dispatch, read } = lifecycleFixture(t);
  for (const status of ['attention', 'blocked']) {
    const old = 'JW-old-' + status, current = 'JW-current-' + status;
    const { matterId } = dispatch(old);
    dispatch(current, {}, old);
    apply({ kind: 'background', workRefs: [{ workRef: current, ...(status === 'attention' && { questionId: 'q-current' }) }],
      directive: { status, actionType: 'clarify', needAction: '需要确认', options: [{ title: '确认' }] } });
    for (const operation of ['append', 'stop']) {
      const { updatedAt, timeline, ...prior } = read(matterId);
      assert.equal(prior.status, status);
      assert.equal(prior.activeQuestionId, status === 'attention' ? 'q-current' : null);
      apply({ gatewayReceipts: [{ operation, workRef: old }], directive: { matterId, status: 'active', title: '旧工单' } });
      const { updatedAt: afterTime, timeline: afterTimeline, ...after } = read(matterId);
      assert.deepEqual(after, prior);
      assert.equal(afterTimeline.length, timeline.length + 1);
      assert.equal(afterTimeline[0].workRef, old);
      assert.match(afterTimeline[0].text, operation === 'append' ? /追加说明/ : /停止工单/);
    }
    apply({ gatewayReceipts: [{ operation: 'stop', workRef: old }, { operation: 'append', workRef: current }] });
    assert.equal(read(matterId).activeWorkRef, current);
    assertActive(read(matterId));
  }
});

test('mixed background references with overlapping owners isolate the exclusive successor and deliver both questions', async t => {
  for (const reverse of [false, true]) {
    const { apply, dispatch, read, tags } = await sharedBatch(t);
    dispatch('JW-next', { contextTags: [tags[0]] }, 'JW-batch');
    const refs = [{ workRef: 'JW-next', questionId: 'q-next' }, { workRef: 'JW-batch', questionId: 'q-batch' }];
    const result = apply({ kind: 'background', workRefs: reverse ? refs.reverse() : refs,
      directive: { matterId: 'b', status: 'blocked', shortSub: '不应跨事项生效' } });
    assert.equal(result.matterId, null);
    assert.deepEqual(read('b').workRefs, ['JW-batch']);
    for (const [id, ref, question] of [['a', 'JW-next', 'q-next'], ['b', 'JW-batch', 'q-batch']]) {
      assert.equal(read(id).activeWorkRef, ref);
      assert.equal(read(id).activeQuestionId, question);
      assert.equal(read(id).status, 'attention');
    }
  }
});

test('splitting two orders preserves a veto on the targeted batch without blocking the other delivery', async t => {
  for (const via of ['cancelled', 'check', 'summary', 'named', 'named-payment', 'named-cancellation', 'message', 'late']) {
    const { apply, dispatch, read, ids, tags, workRef, result, deliver } = await mergedDispatchFixture(t);
    const otherRef = 'JW-batch002';
    dispatch(workRef, { contextTags: tags.slice(0, 2) });
    dispatch(otherRef, { contextTags: [{ kind: 'matter', matterId: ids[2] }, { kind: 'matter', matterId: 'm-other' }] });
    const veto = { cancelled: { matterId: ids[0], status: 'cancelled' },
      'named-cancellation': { status: 'cancelled', shortSub: workRef + ' 交付已取消，' + otherRef + ' 已通过。' },
      check: { matterIds: ids.slice(0, 2), acceptanceChecks: ['核心功能未测'] },
      summary: { workRef, shortSub: '实测失败' }, late: { workRef, status: 'cancelled' } }[via];
    const text = via === 'named' ? workRef + ' 实测失败，' + otherRef + ' 已通过。'
      : via === 'named-payment' ? workRef + '：用户支付失败，' + otherRef + ' 实测通过。' : '';
    const events = [result, { ...result, workRef: otherRef }];
    if (via === 'message') events.push({ ...result, kind: 'message', passed: false });
    if (via === 'late') {
      deliver({ status: 'done' });
      for (const id of ids.slice(0, 2)) assert.equal(read(id).actionType, 'accept');
      events[0] = { ...result, kind: 'message', text: '团队已停止处理', businessProgress: [] };
    }
    apply({ kind: 'background', workRefs: [otherRef, workRef], deliveryEvents: events, directive: veto,
      ...(text && { turn: { assistant: text } }) });
    for (const id of ids.slice(0, 2)) assert.equal(read(id).actionType, 'clarify', via);
    for (const id of [ids[2], 'm-other']) assert.equal(read(id).actionType, 'accept', via);
  }
});

test('a nonexistent target cannot make a cancellation disappear from a mixed notification', async t => {
  const { apply, dispatch, read, ids, tags, workRef, result } = await mergedDispatchFixture(t);
  dispatch(workRef, { contextTags: tags.slice(0, 2) });
  const second = 'JW-batch002';
  dispatch(second, { contextTags: [tags[2], { kind: 'matter', matterId: 'm-other' }] });
  apply({ kind: 'background', workRefs: [workRef, second], deliveryEvents: [result, { ...result, workRef: second }],
    directive: { status: 'cancelled', matterId: 'm-missing', shortSub: '本次交付已取消' } });
  for (const id of [...ids, 'm-other']) assert.equal(read(id).actionType, 'clarify');
});

test('an unscoped cancellation cannot be lost when an unrelated progress update shares a notification', async t => {
  const { apply, dispatch, read, ids, tags, workRef, result } = await mergedDispatchFixture(t);
  dispatch(workRef, { contextTags: tags });
  const other = dispatch('JW-batch002', { contextTags: [{ kind: 'matter', matterId: 'm-other' }] });
  apply({ kind: 'background', workRefs: [workRef, 'JW-batch002'], directive: { status: 'cancelled' },
    deliveryEvents: [result, { ...result, workRef: 'JW-batch002', kind: 'message', text: '团队正在整理资料' }] });
  for (const id of ids) assert.equal(read(id).actionType, 'clarify');
  assertActive(read(other.matterId));
});

test('explicit failures override a passing progress row both before and after review is requested', async t => {
  for (const shared of [false, true]) for (const failure of [{ passed: false }, { outcome: 'failed' }]) {
    const { ids, tags, workRef, read, dispatch, deliver, result } = await mergedDispatchFixture(t);
    const selected = shared ? ids : ids.slice(0, 1);
    dispatch(workRef, { contextTags: tags.slice(0, selected.length) });
    const progress = { ...result, kind: 'message', text: '进展更新',
      businessProgress: selected.map(id => ({ ...matterRequirements(read(id)), outcome: 'passed' })), ...failure };
    deliver(undefined, progress);
    for (const id of selected) assert.equal(read(id).actionType, 'clarify');
    deliver({ status: 'done' });
    for (const id of selected) assert.equal(read(id).actionType, 'accept');
    deliver(undefined, { ...progress, conversationId: 'foreign' });
    for (const id of selected) assert.equal(read(id).actionType, 'accept');
    deliver(undefined, progress);
    for (const id of selected) assert.equal(read(id).actionType, 'clarify');
  }
});

test('historical pull results cannot submit current progress even when both references have identical owners', async t => {
  for (const batch of [false, true]) for (const reverse of [false, true]) {
    const { apply, dispatch, read, tags } = batch ? await sharedBatch(t) : lifecycleFixture(t);
    const ids = batch ? ['a', 'b'] : [dispatch('JW-batch').matterId];
    dispatch('JW-current', { contextTags: tags }, 'JW-batch');
    const historical = { workRef: 'JW-batch', conversationId: 'conv', kind: 'result', materialMode: 'pull',
      ...(batch ? { verifications: ids.map(matterId => ({ matterId })) } : { verification: { matterId: ids[0] } }) };
    const current = { workRef: 'JW-current', conversationId: 'conv', kind: 'message',
      businessProgress: ids.map(id => ({ ...matterRequirements(read(id)), outcome: 'passed' })) };
    const events = reverse ? [current, historical] : [historical, current];
    apply({ kind: 'background', workRefs: events.map(e => e.workRef), deliveryEvents: events });
    for (const id of ids) {
      assertActive(read(id));
      assert.equal(read(id).activeWorkRef, 'JW-current');
      assert.equal(read(id).shortSub, '本项实测已核实，等待整单复核');
    }
    // A stale event outside the declared work list cannot manufacture a submission either.
    apply({ kind: 'background', workRefs: ['JW-current'], deliveryEvents: [historical, current] });
    for (const id of ids) assertActive(read(id));
  }
});

test('late autonomous successors persist trashed receipt, event and matter links without swallowing live or foreign work', async t => {
  const { apply, dispatch, mutate, setting, read } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-old');
  await mutate('delete', matterId);
  const deleted = setting();
  const receipt = { operation: 'new', workRef: 'JW-new' };
  for (const input of [
    { gatewayReceipts: [{ ...receipt, predecessorWorkRef: 'JW-old' }] },
    { gatewayReceipts: [{ ...receipt, workRef: 'JW-id', matterId }] },
    { workRefs: ['JW-event'], deliveryEvents: [{ workRef: 'JW-event', predecessorWorkRef: 'JW-new' }] },
    { workRefs: ['JW-old'], gatewayReceipts: [{ ...receipt, workRef: 'JW-mixed', predecessorWorkRef: 'JW-old' }] },
  ]) {
    const ref = input.gatewayReceipts?.[0].workRef ?? input.workRefs[0];
    const before = setting();
    assert.deepEqual(apply({ kind: 'background', ...input }), { assistantText: '收到', matterId: null, matterSummary: null });
    const saved = setting();
    assert.equal(saved.revision, before.revision + 1);
    assert.deepEqual(saved.value.trash[0].suppressedWorkRefs, [ref, ...(before.value.trash[0].suppressedWorkRefs ?? [])]);
    assert.deepEqual(saved.value.trash[0].matter, deleted.value.trash[0].matter);
    assert.equal(saved.value.matters.length, 0);
    assert.equal(apply({ kind: 'background', workRefs: [{ workRef: ref, questionId: 'q-late' }] }).matterId, null);
    assert.equal(apply({ kind: 'background', ...input }).matterId, null);
    assert.deepEqual(setting(), saved);
  }
  const trash = setting().value.trash;
  const { matterId: live } = dispatch('JW-live');
  const late = { kind: 'background', gatewayReceipts: [{ ...receipt, workRef: 'JW-live', matterId, predecessorWorkRef: 'JW-old' }] };
  assert.equal(apply(late).matterId, live);
  const foreign = apply({ ...late, conversationId: 'foreign', gatewayReceipts: [{ ...late.gatewayReceipts[0], workRef: 'JW-foreign' }] });
  assert.equal(read(foreign.matterId).conversationId, 'foreign');
  assert.deepEqual(setting().value.trash, trash);
});

test('a trashed successor survives a CAS retry and full history without replacing the restored active work', async t => {
  const { apply, dispatch, mutate, setting, store, read } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-original');
  await mutate('delete', matterId);
  const { revision, value } = setting();
  const [entry] = value.trash;
  entry.matter.workRefs = Array.from({ length: LIMITS.maxWorkRefsPerMatter - 1 }, (_, i) => 'JW-history-' + i).concat('JW-original');
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const save = store.save.bind(store);
  let attempts = 0;
  t.mock.method(store, 'save', (key, expected, state) => save(key, ++attempts === 1 ? expected - 1 : expected, state));
  const predecessorWorkRef = entry.matter.workRefs.at(-2);
  apply({ kind: 'background', gatewayReceipts: [{ operation: 'new', workRef: 'JW-successor', predecessorWorkRef }] });
  assert.equal(attempts, 2);
  const saved = setting();
  assert.equal(saved.revision, revision + 2);
  assert.deepEqual(saved.value.trash[0].matter.workRefs, entry.matter.workRefs);
  assert.deepEqual(saved.value.trash[0].suppressedWorkRefs, ['JW-successor']);
  assert.equal(apply({ kind: 'background', workRefs: ['JW-successor'] }).matterId, null);
  assert.equal(apply({ kind: 'background', workRefs: [predecessorWorkRef] }).matterId, null);
  assert.deepEqual(setting(), saved);
  await mutateTrash(store, { action: 'restore', revision: saved.revision, trashId: entry.id });
  const restored = read(matterId);
  assert.equal(restored.activeWorkRef, 'JW-original');
  assert.deepEqual(restored.workRefs, entry.matter.workRefs);
  apply({ kind: 'background', workRefs: [{ workRef: 'JW-successor', questionId: 'q' }] });
  assert.deepEqual(read(matterId), restored);
  assert.equal(setting().value.matters.length, 1);
});

test('trash normalizes and bounds late references separately from original work history', async t => {
  const { store, dispatch, mutate, setting, apply } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-original');
  await mutate('delete', matterId);
  const { revision, value } = setting();
  const refs = Array.from({ length: 70 }, (_, i) => 'JW-late-' + i);
  value.trash[0].suppressedWorkRefs = [null, 123, 'invalid', 'JW-bad/ref', refs[0], ...refs];
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const view = await readProjectsMattersView(store);
  assert.deepEqual(view.trash[0].suppressedWorkRefs, refs.slice(0, 64));
  apply({ kind: 'background', gatewayReceipts: [{ operation: 'new', workRef: 'JW-next', predecessorWorkRef: refs[0] }] });
  const saved = setting().value.trash[0];
  assert.deepEqual(saved.suppressedWorkRefs, ['JW-next', ...refs.slice(0, 63)]);
  assert.deepEqual(saved.matter.workRefs, ['JW-original']);
});

test('recovered autonomous submissions persist their proof through gateway delivery even after deletion', async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const { store, dispatch, mutate, setting } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-original');
  await mutate('delete', matterId);
  const deleted = setting();
  let delivery = { batchId: 'batch', conversationId: 'conv', generation: 1, sessionId: 's', deliveryId: 'd',
    events: [{ kind: 'message', workRef: 'JW-original' }] };
  const ledger = { deliveries: () => [delivery], saveDelivery: value => { delivery = value; } };
  const gateway = new JarvisGateway({ store, ctx: { get: () => ({ ledger }) } });
  const origin = { conversationId: 'conv', userMessageId: 'auto', generation: 1, sessionId: 's', source: 'background',
    autonomy: { matterId, batchId: 'batch', operation: 'new', workRef: 'JW-original' } };
  store.db.prepare('INSERT INTO autonomy_pending VALUES (?,?,?)').run(matterId, origin.userMessageId, JSON.stringify({ origin }));
  gateway.settleAutonomy({ origin, summary: '自动续办' }, { status: 'replayed', commandId: 'cmd', workRef: 'JW-successor' });
  assert.equal(delivery.autonomyReceipts[0].predecessorWorkRef, 'JW-original');
  assert.equal(delivery.autonomyReceipts[0].matterId, matterId);
  const turn = gateway.project(delivery, '继续推进的记录');
  assert.equal(turn.gatewayReceipts[0].predecessorWorkRef, 'JW-original');
  assert.equal(turn.matterId, undefined);
  const saved = setting();
  assert.equal(saved.revision, deleted.revision + 1);
  assert.deepEqual(saved.value.trash[0].suppressedWorkRefs, ['JW-successor']);
  assert.deepEqual(saved.value.trash[0].matter.workRefs, ['JW-original']);
  const next = gateway.project({ ...delivery, batchId: 'next', deliveryId: 'd2', autonomyReceipts: [],
    events: [{ kind: 'message', workRef: 'JW-successor' }] }, '迟到的进展');
  assert.equal(next.matterId, undefined);
  assert.deepEqual(setting(), saved);
});

test('trash reserves deleted and shared identities and remaps batch peers across legacy ID collisions', async t => {
  const { store, mutate, setting, read } = await sharedBatch(t);
  const a = (await mutate('delete', 'a')).trash[0];
  const b = (await mutate('delete', 'b')).trash[0];
  await assert.rejects(mutate('create', 'a', { title: '冒用旧标识' }), err => err.status === 409);
  const { revision, value } = setting();
  value.matters.push({ ...a.matter, title: '旧版本已复用标识', workRefs: ['JW-other'], activeWorkRef: 'JW-other' });
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const restore = entry => mutateTrash(store, { action: 'restore', revision: setting().revision, trashId: entry.id });
  const restored = await restore(a);
  const remapped = restored.matters.find(m => m.title === 'a');
  assert.ok(remapped && !['a', 'b'].includes(remapped.id));
  assert.deepEqual(setting().value.trash[0].sharedWorkMatterIds, [remapped.id]);
  await restore(b);
  assert.equal(read('a').activeWorkRef, 'JW-other');
  assert.equal(read(remapped.id).activeWorkRef, 'JW-batch');
  assert.equal(read('b').activeWorkRef, 'JW-batch');
  const removed = (await mutate('delete', 'b')).trash[0];
  await mutate('delete', remapped.id);
  await mutateTrash(store, { action: 'purge', revision: setting().revision, trashId: removed.id });
  await assert.rejects(mutate('create', 'b', { title: '冒用批次成员' }), err => err.status === 409);
});

test('a title can reuse unbound matters but cannot replace bound work, absorb a continuation or override explicit unassignment', async t => {
  const { store, mutate, apply, dispatch, setting, read } = lifecycleFixture(t);
  await mutateProject(store, { action: 'create', id: 'p', name: '项目', revision: setting().revision });
  for (const status of ['active', 'attention', 'blocked']) {
    const directive = { title: '标题 ' + status, projectId: 'p' };
    const workRef = 'JW-' + status;
    const { matterId } = dispatch(workRef, { directive });
    if (status === 'attention') apply({ kind: 'background', workRefs: [{ workRef, questionId: 'q' }] });
    if (status === 'blocked') await mutate('update', matterId, { status });
    const before = read(matterId);
    const result = dispatch('JW-other-' + status, { directive });
    assert.ok(result.matterId && result.matterId !== matterId, status);
    assert.equal(read(result.matterId).activeWorkRef, 'JW-other-' + status);
    assert.deepEqual(read(matterId), before);
  }
  for (const status of ['plan', 'idea', 'blocked']) {
    const title = '未交办 ' + status;
    await mutate('create', status, { title, status, projectId: 'p' });
    assert.equal(read(status).activeWorkRef, null);
    const result = dispatch('JW-free-' + status, { directive: { title, projectId: 'p' } });
    assert.equal(result.matterId, status);
    assert.equal(read(status).activeWorkRef, 'JW-free-' + status);
  }
  for (const id of ['predecessor', 'selected', 'unassigned']) {
    const title = '计划 ' + id;
    await mutate('create', id, { title, projectId: 'p', status: 'plan' });
    const before = read(id);
    const result = dispatch('JW-' + id, { contextTags: [{ kind: 'project', projectId: 'p' }],
      selectedWorkRef: id === 'selected' ? 'JW-absent' : undefined,
      directive: { title, ...(id === 'unassigned' && { projectId: null }) } }, id === 'predecessor' ? 'JW-absent' : undefined);
    assert.ok(result.matterId && result.matterId !== id);
    assert.equal(read(result.matterId).projectId, id === 'unassigned' ? null : 'p');
    assert.deepEqual(read(id), before);
  }
});

test('close, cancel and delete inspect the full view only after the write, including unrelated live work', async t => {
  for (const action of ['cancel', 'close_early', 'delete']) {
    const { store, dispatch, setting } = lifecycleFixture(t);
    const other = dispatch('JW-untouched');
    const ref = 'JW-target-' + action.replace('_', '-');
    const { matterId } = dispatch(ref);
    const revision = setting().revision;
    const calls = [];
    const inspect = workRef => {
      const saved = setting().revision;
      calls.push([workRef, saved]);
      return { workRef, canSubmit: workRef !== ref || saved === revision };
    };
    const options = action === 'cancel' ? { inspectWork: inspect }
      : { inspectWorks: refs => new Map(refs.map(key => [key, inspect(key)])) };
    const view = await mutateMatter(store, { action, id: matterId, revision }, options);
    assert.deepEqual(calls.sort(), [[ref, revision + 1], ['JW-untouched', revision + 1]].sort());
    const target = action === 'delete' ? view.trash[0].matter : view.matters.find(m => m.id === matterId);
    assert.equal(target.activeWorkCanSubmit, false);
    assert.equal(view.matters.find(m => m.id === other.matterId).activeWorkCanSubmit, true);
  }
  const { store, mutate, setting } = lifecycleFixture(t);
  await mutate('create', 'unbound', { title: '无关联工单' });
  let calls = 0;
  await mutateMatter(store, { action: 'cancel', id: 'unbound', revision: setting().revision }, { inspectWorks: () => calls++ });
  assert.equal(calls, 0);
});

test('matter dispatch binds a fresh work to the named matter and clears stale waiting state without renaming it', async t => {
  const { mutate, apply, dispatch, read, setting } = lifecycleFixture(t);
  for (const status of ['plan', 'idea', 'active', 'blocked', 'paused', 'attention']) {
    const id = 'm-' + status, title = '修复语音按钮 ' + status, workRef = 'JW-' + status;
    await mutate('create', id, { title, status: ['paused', 'attention'].includes(status) ? 'active' : status });
    if (status === 'paused') await mutate('pause', id);
    if (status === 'attention') apply({ directive: { matterId: id, status, actionType: 'accept',
      needAction: '请验收旧版', options: [{ title: '通过' }], acceptanceChecks: ['旧版截图'] } });
    assert.equal(read(id).status, status);
    const before = setting().value.matters.length;
    const confirmation = '确认继续工单 JW-previous';
    const receipt = dispatch(workRef, { userText: confirmation, directive: { matterId: id, title: confirmation, status, shortSub: '旧摘要' } });
    assert.equal(receipt.matterId, id, status);
    assert.equal(setting().value.matters.length, before);
    const matter = read(id);
    assertActive(matter);
    assert.equal(matter.title, title);
    assert.equal(matter.conversationId, 'conv');
    assert.deepEqual(matter.workRefs, [workRef]);
    assert.equal(matter.activeWorkRef, workRef);
    assert.ok(matter.shortSub.includes(workRef));
    assert.ok(matter.timeline.some(row => row.workRef === workRef));
  }
});

test('matter continuation follows the verified predecessor before tags and directives, including legacy selected work', async t => {
  const { mutate, apply, dispatch, read, setting } = lifecycleFixture(t);
  const title = '修复平板输入遮挡';
  const { matterId } = dispatch('JW-old', { userText: title });
  await mutate('create', 'other', { title: '无关计划', status: 'plan' });
  const other = read('other');
  apply({ kind: 'background', workRefs: [{ workRef: 'JW-old', questionId: 'q-old' }] });
  assert.equal(read(matterId).activeQuestionId, 'q-old');
  const followup = dispatch('JW-next', { userText: '确认继续工单 JW-old',
    contextTags: [{ kind: 'matter', matterId: 'other' }], directive: { matterId: 'other', title: '确认继续工单 JW-old' } }, 'JW-old');
  assert.equal(followup.matterId, matterId);
  assertActive(read(matterId));
  assert.equal(read(matterId).activeWorkRef, 'JW-next');
  assert.deepEqual(read(other.id), other);
  apply({ kind: 'background', workRefs: ['JW-old'], directive: { status: 'blocked' } });
  assertActive(read(matterId));
  await mutate('update', matterId, { status: 'blocked' });
  const legacy = dispatch('JW-third', { selectedWorkRef: 'JW-next', directive: { title: '确认继续工单 JW-next' } });
  assert.equal(legacy.matterId, matterId);
  const current = read(matterId);
  assertActive(current);
  assert.equal(current.title, title);
  assert.equal(current.activeWorkRef, 'JW-third');
  assert.deepEqual(current.workRefs, ['JW-third', 'JW-next', 'JW-old']);
  assert.match(current.shortSub, /JW-third/);
  assert.equal(setting().value.matters.length, 2);
  apply({ gatewayReceipts: [{ operation: 'new', status: 'replayed', workRef: 'JW-next', predecessorWorkRef: 'JW-old' }] });
  assert.deepEqual(read(matterId), current);
});

test('matter work ownership wins over unrelated tags and directives for historical controls and scoped batch continuations', async t => {
  const { mutate, apply, dispatch, read } = lifecycleFixture(t);
  const tags = ['a', 'b'].map(matterId => ({ kind: 'matter', matterId }));
  for (const { matterId } of tags) await mutate('create', matterId, { title: matterId, status: 'plan' });
  dispatch('JW-batch', { contextTags: tags });
  apply({ selectedWorkRef: 'JW-batch', gatewayReceipts: [{ operation: 'new', workRef: 'JW-next',
    predecessorWorkRef: 'JW-batch', requirementScopes: tags.map(({ matterId }) => ({ matterId, requirementsRevision: 'a'.repeat(64) })) }] });
  for (const { matterId } of tags) {
    assertActive(read(matterId));
    assert.equal(read(matterId).activeWorkRef, 'JW-next');
    assert.deepEqual(read(matterId).workRefs, ['JW-next', 'JW-batch']);
  }
  const { matterId: unrelated } = dispatch('JW-unrelated');
  const before = read(unrelated);
  const stale = { contextTags: [{ kind: 'matter', matterId: unrelated }], directive: { matterId: unrelated, status: 'blocked' } };
  for (const operation of ['stop', 'append', 'answer']) {
    const result = apply({ ...stale, gatewayReceipts: [{ operation, workRef: 'JW-batch' }] });
    assert.ok(['a', 'b'].includes(result.matterId));
    assert.deepEqual(read(unrelated), before);
  }
  apply({ ...stale, gatewayReceipts: [{ operation: 'append', workRef: 'JW-next' }, { operation: 'stop', workRef: 'JW-unrelated' }] });
  assert.deepEqual(read(unrelated), before);
  for (const { matterId } of tags) assert.ok(!read(matterId).workRefs.includes('JW-unrelated'));
});

test('matter continuation cannot reopen a terminal, deleted or foreign owner or transfer its work', async t => {
  const { mutate, dispatch, read, setting } = lifecycleFixture(t);
  for (const action of ['mark_done', 'cancel', 'delete', 'foreign']) {
    const oldRef = 'JW-old-' + action.replace('_', '-'), nextRef = 'JW-next-' + action.replace('_', '-');
    const { matterId } = dispatch(oldRef, { userText: '原事项 ' + action });
    if (action !== 'foreign') await mutate(action, matterId);
    const prior = read(matterId), trash = setting().value.trash;
    const successor = dispatch(nextRef, { conversationId: action === 'foreign' ? 'other' : 'conv',
      selectedWorkRef: oldRef, directive: { matterId, status: 'active', title: '新任务' } }, oldRef);
    assert.ok(successor.matterId && successor.matterId !== matterId, action);
    assert.deepEqual(read(successor.matterId).workRefs, [nextRef]);
    assert.deepEqual(read(matterId), prior);
    assert.deepEqual(setting().value.trash, trash);
  }
});

test('summary titles and project attribution respect explicit overrides, boundaries and ambiguity', async t => {
  const { store, setting, apply } = lifecycleFixture(t);
  for (const [id, name] of [['ttjf', '天天积分 APP'], ['other', 'Team Calendar'], ['sj', '助理']]) {
    await mutateProject(store, { revision: setting().revision, action: 'create', id, name });
  }
  let sequence = 0;
  const create = (summary, fields = {}, input = {}) => apply({
    userText: '去问一下', gatewayReceipts: [{ operation: 'new', workRef: 'JW-summary-' + ++sequence, summary, ...fields }],
    ...input,
  }).matterSummary;
  const summary = '向 TTJF 研发管理部确认天天积分 APP（仓库 org/ttjf-app，生产 https://app.example.test）近期情况：1) 近期已合并/发布的代码清单...';
  const inferred = create(summary);
  assert.equal(inferred.title, '向 TTJF 研发管理部确认天天积分 APP 近期情况');
  assert.equal(inferred.projectId, 'ttjf');
  const queryUrl = 'https://example.org/x?project=ttjf&token=DEMO';
  for (const url of [queryUrl, 'https://example.org/x!project=ttjf']) {
    const result = create(url + '，核对近期情况');
    assert.equal(result.title, '核对近期情况');
    assert.equal(result.projectId, null);
  }
  assert.equal(create('确认TTjF近期发布记录').projectId, 'ttjf');
  assert.equal(create('请核对 team CALENDAR 新版本').projectId, 'other');
  for (const text of ['TTJF 和 Team Calendar', 'TTJF 与 OTHER', 'my-ttjf ttjf_api attjf ttjf1 SJ', '没有匹配']) {
    assert.equal(create(text).projectId, null, text);
  }
  const metadata = { matterTitle: '核对新版本范围', projectId: 'other' };
  const contextTags = [{ kind: 'project', projectId: 'ttjf' }];
  assert.equal(create(summary, metadata).title, metadata.matterTitle);
  assert.equal(create(summary, metadata).projectId, 'other');
  assert.equal(create(summary, { projectId: 'unknown' }).projectId, null);
  assert.equal(create(summary, metadata, { contextTags }).projectId, 'ttjf');
  const explicit = create(summary, metadata, { contextTags, directive: { title: '确认最近发布的变更', projectId: null } });
  assert.equal(explicit.title, '确认最近发布的变更');
  assert.equal(explicit.projectId, null);
  assert.equal(create(summary, {}, { directive: { projectId: null } }).projectId, null);
  for (const delimiter of ['1)', '1.', '1、', ':', '：', ';', '；', '。']) {
    assert.equal(create('调查发布进展 (分支 main) https://example.org/x ' + delimiter + ' 详情').title, '调查发布进展');
  }
  assert.equal(create('短句：继续核实版本号。').title, '短句：继续核实版本号');
  assert.equal(create('问'.repeat(39) + '，其他内容').title, '问'.repeat(39));
  assert.equal(create('（路径 /repo） https://example.org').title, '去问一下');
  const prompt = formatProjectsMattersForPrompt(store);
  assert.match(prompt, /jarvis_work_submit.*operation: "new".*matterTitle.*projectId.*workKind: "inquiry"/);
});

test('summary URLs consume balanced query parentheses and preserve following text and project IDs', async t => {
  const { store, apply } = lifecycleFixture(t);
  await mutateProject(store, { revision: 0, action: 'create', id: 'ttjf', name: '天天积分' });
  let index = 0;
  const create = summary => apply({
    userText: '去问一下', gatewayReceipts: [{ operation: 'new', workRef: 'JW-url-' + ++index, summary }],
  }).matterSummary;
  const query = 'https://example.org/x?filter=(abc)&project=ttjf&token=DEMO';
  const apostrophe = "https://example.org/x?name=O'Brien&project=ttjf&token=DEMO";
  const quoted = "'https://example.org/x'";
  for (const url of [query, apostrophe, quoted, 'https://example.org/x?filter=(a(b)c)&project=ttjf',
    'https://example.org/x?filter=(foo/bar)&project=ttjf&token=DEMO', '(https://example.org/x)']) {
    const result = create(url);
    assert.equal(result.title, '去问一下', url);
    assert.equal(result.projectId, null, url);
  }
  for (const summary of ['(https://example.org/x)确认TTJF进度', 'https://example.org/x!确认TTJF进度',
    quoted + '确认TTJF进度', apostrophe + '，确认TTJF进度',
    query + '，确认TTJF进度', '(https://example.org/x?filter=(abc))确认TTJF进度']) {
    const result = create(summary);
    assert.equal(result.title, '确认TTJF进度', summary);
    assert.equal(result.projectId, 'ttjf', summary);
  }
});

test('project inference ignores URLs and only matches whole ASCII project names, including punctuation', async t => {
  const { store, setting, apply } = lifecycleFixture(t);
  for (const [id, name] of [['environment-tools', 'env'], ['docs', 'A+B'], ['ttjf', '天天积分']]) {
    await mutateProject(store, { revision: setting().revision, action: 'create', id, name });
  }
  let index = 0;
  const project = summary => apply({ gatewayReceipts: [{ operation: 'new', workRef: 'JW-env-' + ++index, summary }] }).matterSummary.projectId;
  for (const text of ['environment', 'my-env', 'env_backup', 'devENV', 'https://host/env/dev',
    'HTTP://env/dev', 'https://host/ttjf/天天积分', 'AAB', '/env/dev', '/ttjf/dev', 'src/docs', 'ttjf/files']) {
    assert.equal(project(text), null, text);
  }
  assert.equal(project("https://host/env/dev'TTJF"), null);
  assert.equal(project("'https://host/env/dev'TTJF"), 'ttjf');
  for (const separator of ['，', '。', '；', '：', '、', '！', '？', ')', '）', '】', '》', '"', "' ", '<', '>']) {
    assert.equal(project('https://host/env/dev' + separator + 'TTJF'), 'ttjf', separator);
  }
  assert.equal(project('检查 ENV 现状'), 'environment-tools');
  assert.equal(project('核对 a+b 数据'), 'docs');
  assert.equal(project('天天积分 https://host/env/dev'), 'ttjf');
});

test('summary and user titles preserve Unicode, remove list markers and nested or unfinished metadata, and match full text', async t => {
  const { store, mutate, apply } = lifecycleFixture(t);
  await mutateProject(store, { revision: 0, action: 'create', id: 'ttjf', name: '天天积分' });
  let index = 0;
  const submit = (summary, userText, hints) => apply({ userText,
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-title-' + ++index, projectId: 'ttjf', summary, ...hints }],
  }).matterSummary;
  for (const marker of ['1)', '1.', '1、']) {
    assert.equal(submit(marker + ' 核实项目当前情况（仓库 foo/bar（分支 main））').title, '核实项目当前情况');
  }
  assert.equal(submit('确认 TTJF（仓库 foo/bar (branch test)）进度（路径 /x').title, '确认 TTJF 进度');
  assert.equal(submit('核对当前进度（仓库 foo/bar（分支 dev）').title, '核对当前进度');
  assert.equal(submit('核对链接 https://host/env/dev，确认天天积分近期情况：详情').title, '核对链接，确认天天积分近期情况');
  for (const separator of ['！', '？', ' !', ' ?', '，。；：、！？ ,.!?;: ']) {
    assert.equal(submit('https://host/env/dev' + separator + '确认天天积分近期情况：详情').title, '确认天天积分近期情况', separator);
  }
  assert.equal(submit('核'.repeat(39) + '🚀后续').title, '核'.repeat(39) + '🚀');
  assert.equal(submit('', '核'.repeat(59) + '🚀后续').title, '核'.repeat(59) + '🚀');
  const prefix = '甲'.repeat(60);
  await mutate('create', 'prefix', { title: prefix, projectId: 'ttjf' });
  assert.notEqual(submit('', prefix + '不同内容').id, 'prefix');
  assert.notEqual(submit('', '开始', { matterTitle: prefix + '另一件事' }).id, 'prefix');
});

test('matter kind survives CRUD, legacy reads default to task and inquiry dispatch only reuses its own kind', async t => {
  const { store, setting, read, mutate, apply } = lifecycleFixture(t);
  const title = '核对近期发布的功能', projectId = 'ttjf';
  await mutateProject(store, { revision: 0, action: 'create', id: projectId, name: '天天积分' });
  await mutate('create', 'formal', { title, projectId, status: 'plan' });
  const legacy = setting();
  delete legacy.value.matters[0].kind;
  store.save(PROJECTS_MATTERS_SETTING_ID, legacy.revision, legacy.value);
  assert.equal(read('formal').kind, 'task');
  const submit = (workKind, workRef) => apply({ gatewayReceipts: [
    { operation: 'new', workRef, projectId, matterTitle: title, workKind },
  ] }).matterId;
  const inquiry = submit('inquiry', 'JW-ask');
  assert.notEqual(inquiry, 'formal');
  assert.deepEqual(read('formal').workRefs, []);
  assert.equal(submit('task', 'JW-task'), 'formal');
  assert.equal(read('formal').targetMilestone, '方案设计');
  assert.equal(read(inquiry).targetMilestone, '');
  const view = await mutate('create', 'planned', { title: '其他询问', projectId, kind: 'inquiry', targetMilestone: '更新生产' });
  assert.equal(view.matters.find(m => m.id === 'planned').kind, 'inquiry');
  assert.equal(read('planned').targetMilestone, '');
  const planned = workKind => apply({ directive: { title: '其他询问', projectId, kind: workKind },
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-other-' + workKind }] }).matterId;
  assert.notEqual(planned('task'), 'planned');
  assert.equal(planned('inquiry'), 'planned');
  await assert.rejects(mutate('update', 'planned', { kind: 'task' }), { status: 409 });
  await mutate('create', 'draft', { title: '待分类事项', kind: 'inquiry' });
  await mutate('update', 'draft', { kind: 'task' });
  assert.equal(read('draft').targetMilestone, '方案设计');
  await mutate('update', 'draft', { kind: 'inquiry' });
  assert.equal(setting().value.matters.find(m => m.id === 'draft').kind, 'inquiry');
  assert.equal(read('draft').targetMilestone, '');
  await assert.rejects(mutate('update', 'planned', { kind: 'other' }), /事项类型/);
});

test('valid directive milestones force task classification before title-only inquiry reuse', async t => {
  const { store, mutate, apply, read } = lifecycleFixture(t);
  const projectId = 'ttjf', title = '核对生产状态';
  await mutateProject(store, { revision: 0, action: 'create', id: projectId, name: '天天积分' });
  await mutate('create', 'planned', { title, projectId, kind: 'inquiry', status: 'plan' });
  const before = read('planned');
  let index = 0;
  const submit = targetMilestone => apply({
    directive: { title, projectId, kind: 'inquiry', targetMilestone },
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-stage-' + ++index, workKind: 'inquiry' }],
  }).matterId;
  for (const milestone of MILESTONES) {
    const id = submit(milestone);
    assert.notEqual(id, 'planned', milestone);
    assert.equal(read(id).kind, 'task');
    assert.equal(read(id).targetMilestone, milestone);
    assert.deepEqual(read('planned'), before);
  }
  assert.equal(submit('未知阶段'), 'planned');
});

test('inquiry scope declarations exclude permission changes and configuration labels', t => {
  const { apply } = lifecycleFixture(t);
  let index = 0;
  const classify = summary => apply({
    gatewayReceipts: [{ operation: 'new', workRef: 'JW-scope-' + ++index, summary }],
  }).matterSummary.kind;
  for (const summary of [
    '撤销只读查询权限', '取消只读查询权限', '不是仅查询，请冻结账号', '不是 仅查询',
    '移除只读查询', '分配 只读查询', ...inquiryMarkers.map(marker => '开通' + marker), '取消仅核对', '仅核实后撤销邀请',
    '仅查询后取消管理员权限', '仅核对后收回凭证', '仅核实后封禁用户', '仅查询后授予访问权',
    '仅询问后执行授权变更', '仅询问进度，同时核对只读查询配置',
  ]) {
    assert.equal(classify(summary), 'task', summary);
  }
  for (const label of ['权限', '角色', '策略', '配置', '模式', '账号', '开关']) {
    assert.equal(classify('只读查询 ' + label), 'task', label);
  }
  for (const marker of inquiryMarkers)
    assert.equal(classify(`向 TTJF 研发管理部确认…此为${marker}，不授权新开需求`), 'inquiry');
});

test('inquiry detection prefers directive and receipt, requires explicit markers and excludes delivery demands', t => {
  const { apply, read } = lifecycleFixture(t);
  let n = 0;
  const check = (expected, summary, workKind, kind) => {
    const { matterSummary } = apply({ directive: kind && { kind, title: '核对当前版本' },
      gatewayReceipts: [{ operation: 'new', workRef: 'JW-kind-' + ++n, summary, workKind }] });
    assert.equal(matterSummary.kind, expected, summary);
    assert.equal(read(matterSummary.id).targetMilestone, expected === 'inquiry' ? '' : '方案设计');
  };
  check('task', '核对进度', 'task', 'inquiry');
  check('inquiry', '核对进度', undefined, 'inquiry');
  check('task', '只读查询', 'inquiry', 'task');
  check('inquiry', '核对进度', 'inquiry', 'invalid');
  check('task', '只读查询', 'task');
  check('task', '核对进度');
  for (const summary of [
    '关闭只读模式并恢复写入', '将数据库从只读切换为可写', '不要仅查询，请禁用账号',
    '只读', '只读模式', '只做只读', '不要 仅查询', '并非' + legacyInquiry, '不仅只做只读查询',
    '不止仅核对', '除了只查不改', '不 仅核实', '别 只读查询', '勿仅询问', '仅查询状态，并非' + legacyInquiry,
    '不仅查询状态，还要停止服务', '不仅核对版本，还要发布 v2.0', '仅查询后再关闭生产服务',
    '不仅查询状态', '不仅核对版本', '非只读查询', '别只查不改', '无' + legacyInquiry,
    '仅查询状态，还要通知团队', '仅核对后停止服务', '仅查询后停服', '仅核实后发布 v2.0', '仅查询后发布3.0',
  ]) {
    check('task', summary);
  }
  for (const summary of ['不新增需求', '不授权新开需求', '不新增需求，发布新版本', '不新增需求，清空数据库']) {
    check('task', summary);
  }
  for (const marker of [...inquiryMarkers, '仅询问', '仅查询', '只查不改', '仅核实', '仅核对']) {
    check('inquiry', marker + '，核对近期情况');
  }
  check('inquiry', '不新增需求，仅核对近期发布情况');
  for (const demand of ['关闭只读模式', '停止进程', '切换账号', '禁用账号', '写入数据', '恢复写入', '启用账号', '开启同步',
    '清空数据库', '清理缓存', '重置配置', '发布新版本', '发布到测试环境']) {
    check('task', '仅核实后' + demand);
  }
  for (const summary of ['仅查询近期发布情况', '仅查询发布清单', '只读查询 project 进度', '仅询问 Project 的最新进度']) {
    check('inquiry', summary);
  }
  for (const demand of ['删除', '回滚', '重启', '迁移', '升级', '新建', '执行发布', '发布到生产',
    '修复', '修 BUG', '修bug', '缺陷', '改码', '改代码', '修改', '重构', '上线', '发布', '部署', '合并',
    '提交 PR', 'PR', '开发', '实现', '新增功能', '编写', '改动', '变更', '修改代码', '实现功能', '合并PR', '部署生产', '发布生产']) {
    check('task', '仅查询后再' + demand);
    check('task', '不新增需求，' + demand);
  }
});

test('new formal dispatches ignore inquiry tags and directive IDs even without a predecessor', t => {
  for (const via of ['tag', 'directive', 'both', 'milestone']) {
    const { dispatch, apply, read } = lifecycleFixture(t);
    const { matterId } = dispatch('JW-question', { directive: { title: '核对当前状态', kind: 'inquiry' } });
    const before = read(matterId);
    const milestone = via === 'milestone';
    const receipt = { operation: 'new', workRef: 'JW-formal', workKind: milestone ? 'inquiry' : 'task' };
    const result = apply({
      contextTags: via === 'directive' ? [] : [{ kind: 'matter', matterId }],
      directive: via === 'tag' ? undefined : { matterId, title: '修复按钮', ...(milestone && { targetMilestone: '更新生产' }) },
      gatewayReceipts: [receipt],
    });
    assert.notEqual(result.matterId, matterId, via);
    assert.equal(result.matterSummary.kind, 'task', via);
    assert.equal(read(result.matterId).activeWorkRef, receipt.workRef);
    assert.equal(read(result.matterId).targetMilestone, milestone ? '更新生产' : '方案设计');
    assert.deepEqual(read(matterId), before);
    apply({ kind: 'background', workRefs: [receipt.workRef],
      deliveryEvents: [{ workRef: receipt.workRef, kind: 'result', text: '团队已回复' }] });
    assertActive(read(result.matterId));
  }
});

test('a formal dispatch cannot bind a second tagged inquiry as a batch peer', async t => {
  const { mutate, dispatch, read } = lifecycleFixture(t);
  for (const kind of ['task', 'inquiry']) await mutate('create', kind, { title: kind, kind });
  const before = read('inquiry');
  const contextTags = ['task', 'inquiry'].map(matterId => ({ kind: 'matter', matterId }));
  const result = dispatch('JW-tagged-task', { contextTags });
  assert.equal(result.matterId, 'task');
  assert.equal(read('task').activeWorkRef, 'JW-tagged-task');
  assert.deepEqual(read('inquiry'), before);
});

test('a formal continuation never binds to the predecessor inquiry, including a tagged or explicitly named owner', t => {
  for (const [receipt, directive] of [
    [{ workKind: 'task' }, { kind: 'inquiry' }],
    [{ workKind: 'inquiry' }, { kind: 'task' }],
    [{ workKind: 'inquiry' }, { targetMilestone: '更新生产' }],
    [{ summary: '仅查询后修复缺陷' }, {}],
    [{}, {}],
  ]) {
    const { apply, read, dispatch } = lifecycleFixture(t);
    const { matterId } = dispatch('JW-before', { directive: { kind: 'inquiry', title: '检查当前状态' } });
    const before = read(matterId);
    const request = { operation: 'new', predecessorWorkRef: 'JW-before', workRef: 'JW-after', ...receipt };
    const submit = status => apply({ contextTags: [{ kind: 'matter', matterId }], selectedWorkRef: 'JW-before',
      directive: { matterId, title: '跟进处理', ...directive }, gatewayReceipts: [{ ...request, status }] });
    const next = submit('queued');
    assert.notEqual(next.matterId, matterId);
    assert.equal(next.matterSummary.kind, 'task');
    assert.equal(read(next.matterId).targetMilestone, directive.targetMilestone ?? '方案设计');
    assert.equal(submit('replayed').matterId, next.matterId);
    apply({ kind: 'background', workRefs: ['JW-after'], deliveryEvents: [{ workRef: 'JW-after', kind: 'result', text: '已处理' }] });
    assertActive(read(next.matterId));
    assert.deepEqual(read(matterId), before);
  }
});

test('inquiry settlement accepts answers about historical failures in either the result or assistant reply', t => {
  const { dispatch, read, apply } = lifecycleFixture(t);
  const answer = '先前线上入口缺失已修复，不是功能失败，补测取消与恢复通过';
  for (const [workRef, text, assistant] of [
    ['JW-history-result', answer, ''],
    ['JW-history-reply', '已核对记录', answer],
    ['JW-history-both', '查询失败、未验证和检查失败的原因已查明', '原记录为 blocked / cancelled / error，现已恢复'],
  ]) {
    const { matterId } = dispatch(workRef, { directive: { kind: 'inquiry', title: '核对历史故障原因' } });
    apply({ kind: 'background', workRefs: [workRef], turn: { assistant },
      deliveryEvents: [{ workRef, kind: 'result', text, passed: true, outcome: 'passed' }] });
    const matter = read(matterId);
    assert.equal(matter.status, 'done', workRef);
    assert.ok(matter.doneAt);
    assert.equal(matter.shortSub, assistant || text);
    assert.equal(matter.actionType, null);
  }
});

test('inquiry settlement vetoes empty answers, structured failures, cancellation and failed host verification', t => {
  const { dispatch, read, apply } = lifecycleFixture(t);
  const workRef = 'JW-review';
  const { matterId } = dispatch(workRef, { directive: { kind: 'inquiry', title: '核对近期情况' } });
  const result = { workRef, kind: 'result', text: '已收到清单' };
  const deliver = (deliveryEvents, assistant = '') => apply({ kind: 'background', workRefs: [workRef], deliveryEvents,
    turn: { assistant } });
  const adverse = [
    { passed: false }, ...['failed', 'blocked', 'cancelled', 'stopped', 'error', 'untested', 'incomplete'].map(outcome => ({ outcome })),
  ];
  const bad = [
    ...adverse,
    { text: '' }, { text: '  \n' }, { text: undefined },
    { verification: { outcome: 'failed' } }, { verification: { matterId } },
    { verifications: [{ outcome: 'passed' }, { outcome: 'incomplete' }] },
    { verification: { outcome: 'failed' }, verifications: [{ outcome: 'passed' }] },
  ];
  for (const item of bad) {
    deliver([{ ...result, ...item }]);
    assert.equal(read(matterId).status, 'active', JSON.stringify(item));
  }
  for (const event of [{ kind: 'failure' }, { kind: 'message', verification: { outcome: 'failed' } },
    ...adverse.map(fields => ({ kind: 'message', ...fields })),
    { kind: 'result', outcome: 'error' }, { kind: 'result', passed: false },
    { kind: 'receipt', semanticKey: workRef + ':receipt:cancelled' },
    { kind: 'receipt', semanticKey: workRef + ':receipt:cancelling' }]) {
    deliver([result, { workRef, ...event }], '团队已回报');
    assertActive(read(matterId));
  }
  apply({ kind: 'background', workRefs: [workRef], deliveryEvents: [result], directive: { status: 'cancelled' } });
  assertActive(read(matterId));
  assert.equal(read(matterId).doneAt, null);
  assert.ok(!read(matterId).timeline.some(entry => /自动结项|自动结束/.test(entry.text)));
  for (const text of ['', '   ', undefined, 123]) {
    deliver([{ ...result, text }], '已拿到清单');
    assertActive(read(matterId));
    assert.equal(read(matterId).doneAt, null);
  }
  deliver([result, { kind: 'message', outcome: 'failed', workRef: 'JW-unrelated' }], '已拿到清单');
  assert.equal(read(matterId).status, 'done');
  assert.equal(read(matterId).shortSub, '已拿到清单');
});

test('inquiry questions outrank results until answered, then a final result closes once with no acceptance state', t => {
  const { apply, read, setting } = lifecycleFixture(t);
  const workRef = 'JW-ask', questionId = 'q-1';
  const { matterId } = apply({ gatewayReceipts: [{ operation: 'new', workRef, summary: '仅查询近期情况' }] });
  const result = { kind: 'result', workRef, text: '已发布三个版本' };
  const question = { kind: 'question', workRef, attentionId: questionId, text: '想查哪个时间段？' };
  const deliver = (deliveryEvents, extra) => apply({ kind: 'background', workRefs: [workRef], deliveryEvents, ...extra });
  deliver([result, question], { directive: { status: 'active' } });
  assert.equal(read(matterId).status, 'attention');
  assert.equal(read(matterId).activeQuestionId, questionId);
  assert.equal(read(matterId).actionType, 'clarify');
  assert.equal(read(matterId).needAction, question.text);
  deliver([result], { directive: { status: 'active' } });
  assert.equal(read(matterId).status, 'attention');
  assert.equal(read(matterId).activeQuestionId, questionId);
  apply({ userText: '最近一周', gatewayReceipts: [{ operation: 'answer', workRef, questionId }] });
  assertActive(read(matterId));
  deliver([result], { directive: { status: 'blocked' } });
  assert.equal(read(matterId).status, 'blocked');
  deliver([result], { directive: { shortSub: '一周内已发布三个版本' } });
  const done = read(matterId);
  assert.equal(done.status, 'done');
  assert.equal(done.doneAt, done.updatedAt);
  assert.equal(done.shortSub, '一周内已发布三个版本');
  assert.equal(done.actionType, null);
  assert.equal(done.activeQuestionId, null);
  assert.equal(done.needAction, '');
  assert.deepEqual(done.options, []);
  assert.deepEqual(done.acceptanceChecks, []);
  assert.deepEqual(done.timeline[0], { at: done.doneAt, text: '已收到答复，仅查询的事项已自动结束', wait: false, workRef });
  const after = setting();
  deliver([result, question]);
  assert.deepEqual(setting(), after);
});

test('inquiry settlement requires a current result, honors explicit holds and isolates shared pull tasks', async t => {
  const { apply, dispatch, read, mutate, store, setting } = lifecycleFixture(t);
  const workRef = 'JW-pull';
  const { matterId } = dispatch(workRef, { directive: { kind: 'inquiry', title: '确认近期情况' } });
  const result = { workRef, kind: 'result', text: '已回复', materialMode: 'pull', verifications: [{ matterId, outcome: 'passed' }] };
  const deliver = (events, extra) => apply({ kind: 'background', workRefs: [workRef], deliveryEvents: events, ...extra });
  for (const event of [{ ...result, workRef: 'JW-wrong' }, { ...result, conversationId: 'other' }, { ...result, kind: 'message' }]) {
    deliver([event]);
    assertActive(read(matterId));
  }
  deliver([result], { directive: { actionType: 'clarify' } });
  assertActive(read(matterId));
  deliver([result], { directive: { status: 'attention', actionType: 'clarify' } });
  assert.equal(read(matterId).status, 'attention');
  await mutate('update', matterId, { status: 'active' });
  deliver([{ kind: 'question', attentionId: 'asked', workRef }, result], {
    turn: { assistant: '' }, gatewayReceipts: [{ operation: 'answer', workRef, questionId: 'asked' }],
  });
  assert.equal(read(matterId).status, 'done');
  assert.equal(read(matterId).shortSub, result.text);
  for (const kind of ['inquiry', 'task']) await mutate('create', kind, { title: kind, kind });
  // Older stores can contain a mixed binding that new formal dispatches must no longer create.
  const legacy = setting();
  for (const matter of legacy.value.matters.filter(m => ['task', 'inquiry'].includes(m.id))) {
    matter.workRefs = ['JW-batch'];
    matter.activeWorkRef = 'JW-batch';
    matter.conversationId = 'conv';
  }
  store.save(PROJECTS_MATTERS_SETTING_ID, legacy.revision, legacy.value);
  apply({ kind: 'background', workRefs: ['JW-batch'], deliveryEvents: [{ ...result, workRef: 'JW-batch', verifications: [] }] });
  assert.equal(read('inquiry').status, 'done');
  assert.equal(read('task').status, 'attention');
  assert.equal(read('task').actionType, 'clarify');
  assert.equal(read('task').doneAt, null);
});

test('inquiry results respect dependencies, scoped holds, historical work and formal task ownership', async t => {
  const { apply, dispatch, read, mutate } = lifecycleFixture(t);
  const task = dispatch('JW-dev', { directive: { title: '修复发布流程' } }).matterId;
  const asked = dispatch('JW-old', { directive: { kind: 'inquiry', title: '查发布状态' } }).matterId;
  const other = dispatch('JW-other', { directive: { kind: 'inquiry', title: '查测试进展' } }).matterId;
  dispatch('JW-current', { directive: { kind: 'inquiry' } }, 'JW-old');
  const report = (workRefs, directive) => apply({ kind: 'background', workRefs, directive,
    deliveryEvents: workRefs.map(workRef => ({ workRef, kind: 'result', text: workRef + ' 已答复' })) });
  report(['JW-old']);
  assertActive(read(asked));
  report(['JW-dev'], { kind: 'inquiry', status: 'active' });
  assertActive(read(task));
  assert.equal(read(task).kind, 'task');
  report(['JW-current', 'JW-other'], { matterId: asked, status: 'blocked' });
  assert.equal(read(asked).doneAt, null);
  assert.equal(read(other).status, 'done');
  assert.equal(read(other).shortSub, 'JW-other 已答复');
  await mutate('update', asked, { depIds: [task] });
  for (const action of ['accept_done', 'accept_advance']) {
    const before = read(asked);
    await assert.rejects(mutate(action, asked), err => err.status === 409 && /仅查询/.test(err.message));
    assert.deepEqual(read(asked), before);
  }
  report(['JW-current']);
  assert.equal(read(asked).status, 'blocked');
  assert.equal(read(asked).doneAt, null);
  await mutate('mark_done', task);
  report(['JW-current']);
  assert.equal(read(asked).status, 'done');
});

test('matter title reuse requires one exact normalized match in the same project and conversation', async t => {
  const { store, setting, mutate, apply, dispatch, read } = lifecycleFixture(t);
  for (const id of ['p', 'other']) await mutateProject(store, { revision: setting().revision, action: 'create', id, name: id });
  const title = 'iPad 输入适配';
  for (const id of ['match', 'other-project', 'done', 'cancelled']) {
    await mutate('create', id, { projectId: id === 'other-project' ? 'other' : 'p', title, status: 'plan' });
  }
  await mutate('mark_done', 'done');
  await mutate('cancel', 'cancelled');
  const directive = { projectId: 'p', title: '  IPAD    输入适配  ' };
  assert.equal(apply({ directive }).matterId, 'match');
  const tag = { kind: 'project', projectId: 'p' };
  assert.equal(dispatch('JW-title', { contextTags: [tag], userText: 'iPad   输入适配' }).matterId, 'match');
  assert.equal(read('match').title, title);
  assertActive(read('match'));
  assert.equal(setting().value.matters.length, 4);
  assert.notEqual(dispatch('JW-foreign', { directive, conversationId: 'other' }).matterId, 'match');
  assert.notEqual(apply({ directive: { projectId: 'p', title: title + ' 2' } }).matterId, 'match');
  const unassigned = () => apply({ directive: { title } }).matterId;
  assert.notEqual(unassigned(), unassigned());
  await mutate('create', 'ambiguous', { projectId: 'p', title, status: 'blocked' });
  const separate = dispatch('JW-ambiguous', { directive });
  assert.ok(separate.matterId && !['match', 'ambiguous'].includes(separate.matterId));
  assert.deepEqual(read('match').workRefs, ['JW-title']);
  assert.deepEqual(read('ambiguous').workRefs, []);
});

test('matter replies resume blocked and waiting work, keep owner priority and survive L1 decision ingestion', async t => {
  const { store, apply, dispatch, read } = lifecycleFixture(t);
  const { matterId: other } = dispatch('JW-other', { userText: '其他事项' });
  const untouched = read(other);
  for (const operation of ['answer', 'append']) for (const status of ['blocked', 'attention']) {
    const workRef = 'JW-' + operation + '-' + status;
    const { matterId } = dispatch(workRef, { userText: '授权' + operation });
    apply({ kind: 'background', workRefs: [{ workRef, ...(status === 'attention' && { questionId: 'q' }) }], directive: {
      status, actionType: 'accept', needAction: '原问题', options: [{ title: '确认' }], acceptanceChecks: ['旧结果'],
    } });
    assert.equal(read(matterId).status, status);
    const result = apply({ userText: '同意，继续', directive: { matterId: other, status: 'blocked' },
      contextTags: [{ kind: 'matter', matterId: other }],
      gatewayReceipts: [{ operation, workRef, ...(operation === 'answer' && { questionId: 'q' }) }] });
    assert.equal(result.matterId, matterId);
    recordWorkerDecisions(store, workRef, 'conv', [{ id: 'dec-' + 'a'.repeat(32), at: new Date().toISOString(),
      instanceId: 'qa', ticketId: 'ticket', assignmentId: 'assignment', title: '测试方法', chosen: '真机验证' }]);
    const matter = read(matterId);
    assertActive(matter);
    const prefix = operation === 'answer' ? '已回复后台问题' : '已向后台工单追加说明';
    assert.equal(matter.shortSub, prefix + '（' + workRef + '），团队继续推进');
    assert.ok(matter.timeline[0].text.includes(operation === 'answer' ? '回复' : '追加说明'));
    assert.ok(matter.decisions.some(entry => entry.tier === 'L1'));
    assert.equal(matter.decisions.filter(entry => entry.tier === 'L3').length, Number(status === 'attention' && operation === 'answer'));
    assert.deepEqual(read(other), untouched);
  }
});

test('dispatch status checks all historical works, including non-submittable queues and work added mid-read', async t => {
  const { store, setting } = lifecycleFixture(t);
  const refs = ['JW-first', 'JW-second'];
  const save = activeWorkRef => store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, { projects: [], trash: [],
    matters: [{ id: 'check', title: '核对历史工作', status: 'active', workRefs: refs, activeWorkRef }] });
  save(null);
  for (const [status, expected] of [['running', 'live'], ['waiting', 'live'], ['routing', 'live'],
    [{ stage: 'working' }, 'live'], [{ stage: 'person', action: 'failed' }, 'live'], ['unknown', 'unknown'],
    ['unavailable', 'unknown'], ['completed', 'ended']]) {
    const { matters: [card] } = await readProjectsMattersView(store, {
      inspectWork: workRef => ({ workRef, status: workRef === refs[0] ? status : 'completed', canSubmit: false }),
    });
    assert.equal(card.workActivity, expected);
    assert.equal(card.activeWorkCanSubmit, false);
  }
  save(refs[0]);
  const batches = [];
  const { matters: [card] } = await readProjectsMattersView(store, { inspectWorks: batch => {
    batches.push(batch);
    if (batches.length === 1) {
      refs.push('JW-new');
      save('JW-new');
    }
    return new Map(batch.map(ref => [ref, { status: ref === 'JW-new' ? 'queued' : 'completed', canSubmit: false }]));
  } });
  assert.deepEqual(batches, [['JW-first', 'JW-second'], ['JW-new']]);
  assert.equal(card.activeWorkCanSubmit, false);
  assert.equal(card.workActivity, 'live');
  assert.equal(setting().value.matters[0].workActivity, undefined);
});

test('matter availability needs a matching live work and distinguishes resumable completions from terminal states', async t => {
  const { store, mutate, dispatch } = lifecycleFixture(t);
  await mutate('create', 'no-work', { title: '未交办', status: 'plan' });
  const workRef = 'JW-availability';
  const { matterId } = dispatch(workRef);
  const available = async options => {
    const { matters } = await readProjectsMattersView(store, options);
    assert.equal(matters.find(m => m.id === 'no-work').activeWorkCanSubmit, false);
    return matters.find(m => m.id === matterId).activeWorkCanSubmit;
  };
  for (const status of ['ended', 'stopped', 'failed', 'done', 'closed', 'cancelled', 'aborted', 'not_found', { stage: 'ended' }, { stage: 'aborted' }]) {
    assert.equal(await available({ inspectWork: () => ({ status }) }), false, JSON.stringify(status));
    assert.equal(await available({ inspectWorks: () => new Map([[workRef, { status, canSubmit: true }]]) }), false);
  }
  assert.equal(await available({ inspectWorks: () => new Map() }), false);
  assert.equal(await available({ inspectWorks: async () => { throw new Error('offline'); } }), false);
  assert.equal(await available({ inspectWork: () => { throw new Error('unavailable'); } }), false);
  assert.equal(await available({ inspectWork: () => ({ workRef: 'JW-other', canSubmit: true }) }), false);
  for (const status of ['completed', { stage: 'working' }, { stage: 'person', action: 'failed' }]) {
    assert.equal(await available({ inspectWork: () => ({ workRef, status, canSubmit: true }) }), true);
  }
  const { revision, value } = store.setting(PROJECTS_MATTERS_SETTING_ID);
  value.matters.find(m => m.id === matterId).activeWorkRef = null;
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  assert.equal(await available({ inspectWork: () => ({ canSubmit: true }) }), false);
});

test('trash availability follows the gateway on delete, read and restore without being persisted', async t => {
  const { store, setting, mutate, dispatch } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-first');
  dispatch('JW-current', {}, 'JW-first');
  await mutate('create', 'no-work', { title: '未交办' });
  await mutate('delete', 'no-work');
  await mutateProject(store, { action: 'create', revision: setting().revision, id: 'p', name: '项目' });
  await mutateProject(store, { action: 'delete', revision: setting().revision, id: 'p' });
  const calls = [];
  const options = { inspectWorks: async refs => {
    calls.push(refs);
    return new Map(refs.map(workRef => [workRef, { workRef, canSubmit: true, status: 'working' }]));
  } };
  const view = await mutateMatter(store, { action: 'delete', id: matterId, revision: setting().revision }, options);
  assert.deepEqual(calls, [['JW-current']]);
  const [deleted, project, unbound] = view.trash;
  assert.equal(deleted.matter.activeWorkCanSubmit, true);
  assert.equal(unbound.matter.activeWorkCanSubmit, false);
  assert.equal(project.kind, 'project');
  assert.ok(!('matter' in project));
  const snapshot = setting();
  for (const entry of snapshot.value.trash) if (entry.kind === 'matter') {
    assert.ok(!Object.hasOwn(entry.matter, 'activeWorkCanSubmit'));
  }
  for (const info of [undefined, { canSubmit: false }, { status: 'aborted', canSubmit: true },
    { workRef: 'JW-first', canSubmit: true }, { status: { stage: 'done' }, canSubmit: true }]) {
    const refreshed = await readProjectsMattersView(store, { inspectWork: () => info });
    assert.equal(refreshed.trash[0].matter.activeWorkCanSubmit, false);
  }
  assert.equal((await readProjectsMattersView(store, options)).trash[0].matter.activeWorkCanSubmit, true);
  assert.deepEqual(setting(), snapshot);
  const restored = await mutateTrash(store, { action: 'restore', trashId: deleted.id, revision: snapshot.revision }, options);
  assert.equal(restored.matters[0].activeWorkCanSubmit, true);
  assert.ok(!Object.hasOwn(setting().value.matters[0], 'activeWorkCanSubmit'));
});

test('a pending availability read sees a concurrent restore and inspects only newly added work', async t => {
  const { store, dispatch, mutate, setting } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-restored');
  const { revision, trash } = await mutate('delete', matterId);
  const gate = Promise.withResolvers();
  const calls = [];
  const pending = readProjectsMattersView(store, { inspectWorks: async refs => {
    calls.push(refs);
    if (calls.length === 1) await gate.promise;
    if (calls.length === 2) await mutate('update', matterId, { title: '恢复后更新' });
    return new Map(refs.map(workRef => [workRef, { workRef, canSubmit: true }]));
  } });
  await mutateTrash(store, { action: 'restore', revision, trashId: trash[0].id });
  const added = dispatch('JW-added');
  gate.resolve();
  const view = await pending;
  assert.equal(view.revision, setting().revision);
  assert.deepEqual(view.trash, []);
  assert.equal(view.matters.find(m => m.id === matterId).title, '恢复后更新');
  assert.deepEqual(view.matters.map(m => [m.id, m.activeWorkCanSubmit]), [[added.matterId, true], [matterId, true]]);
  assert.deepEqual(calls, [['JW-restored'], ['JW-added']]);
});

test('availability reads stop after two delta batches and include the latest committed revision', async t => {
  const { store, setting, dispatch } = lifecycleFixture(t);
  dispatch('JW-start');
  const calls = [];
  const view = await readProjectsMattersView(store, { inspectWorks: async refs => {
    calls.push(refs);
    if (calls.length < 5) dispatch('JW-during-' + calls.length);
    return new Map(refs.map(ref => [ref, { canSubmit: true }]));
  } });
  assert.deepEqual(calls, [['JW-start'], ['JW-during-1'], ['JW-during-2']]);
  assert.equal(view.revision, setting().revision);
  assert.equal(view.matters.length, 4);
  assert.equal(view.matters.find(m => m.activeWorkRef === 'JW-during-3').activeWorkCanSubmit, false);
  assert.equal(view.matters.find(m => m.activeWorkRef === 'JW-during-2').activeWorkCanSubmit, true);
});

test('kind changes reject in-flight work and unresolved attention or acceptance without committing other edits', async t => {
  const { store, setting, dispatch, mutate, apply, read } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-task');
  const pending = ['accept', 'clarify'].map(actionType => apply({
    directive: { title: actionType, status: 'attention', actionType, needAction: '请核对' },
  }).matterId);
  const conflict = { status: 409, message: '关联进行中工单或待处理的事项不能切换类型' };
  for (const id of [matterId, ...pending]) {
    const before = setting();
    const fields = { kind: 'inquiry', status: 'active', title: '不应提交' };
    await assert.rejects(mutate('update', id, fields), conflict);
    await assert.rejects(executeProjectTool(store, projectWriteToolName, { op: 'update_matter', id, ...fields }), conflict);
    assert.deepEqual(setting(), before);
    assert.equal(read(id).kind, 'task');
  }
  await mutate('update', matterId, { kind: 'task', note: '同类型仍可编辑' });
  assert.equal(read(matterId).note, '同类型仍可编辑');
});

test('jarvis_projects_write forwards kind on single and batched create/update and returns the committed type', async t => {
  const { store, read } = lifecycleFixture(t);
  const properties = projectToolDefinitions.find(def => def.name === projectWriteToolName).parameters.properties;
  for (const schema of [properties, properties.operations.items.properties]) assert.deepEqual(schema.kind.enum, ['task', 'inquiry']);
  const write = input => executeProjectTool(store, projectWriteToolName, input);
  const created = await write({ op: 'create_matter', title: '核实清单', id: 'ask', kind: 'inquiry' });
  assert.equal(created.results[0].kind, 'inquiry');
  assert.equal(read('ask').targetMilestone, '');
  const updated = await write({ operations: [
    { op: 'create_matter', id: 'draft', title: '待归类' },
    { op: 'update_matter', matterId: 'draft', kind: 'inquiry' },
  ] });
  assert.deepEqual(updated.results.map(r => r.kind), ['task', 'inquiry']);
  assert.equal(read('draft').kind, 'inquiry');
  assert.equal(read('draft').targetMilestone, '');
});

test('batch_dispatch rejects inquiries atomically in either order and leaves the project log unchanged', async t => {
  const { store, setting, mutate } = lifecycleFixture(t);
  await mutateProject(store, { revision: 0, action: 'create', id: 'p', name: '测试' });
  for (const kind of ['task', 'inquiry']) await mutate('create', kind, { title: kind, kind, projectId: 'p', status: 'plan' });
  const before = setting();
  for (const ids of [['task', 'inquiry'], ['inquiry', 'task'], ['inquiry']]) {
    await assert.rejects(mutate('batch_dispatch', undefined, { ids }), { status: 400, message: '仅查询的事项不能批量交给贾维斯' });
    assert.deepEqual(setting(), before);
  }
});

test('project tool receipts retain committed fields while the summary includes concurrent edits and deletions', async t => {
  for (const op of ['create_project', 'update_project', 'create_matter', 'update_matter', 'assign_matter', 'mark_done']) {
    const { store, dispatch, mutate, setting } = lifecycleFixture(t);
    dispatch('JW-pending');
    const project = op.endsWith('_project');
    const create = op.startsWith('create_');
    const writeProject = (action, fields) => mutateProject(store, { revision: setting().revision, action, id: 'p', ...fields });
    if (op !== 'create_project') await writeProject('create', { name: '原项目' });
    if (!project && !create) await mutate('create', 'm', { title: '原事项', projectId: 'p' });
    const args = project ? { op, id: 'p', name: '  保存项目  ', mode: 'external' }
      : op === 'assign_matter' ? { op, id: 'm', targetProjectId: null, targetStatus: 'plan' }
      : op === 'mark_done' ? { op, id: 'm' }
      : { op, id: 'm', title: '  保存事项  ', projectId: 'p', status: 'blocked' };
    const pending = executeProjectTool(store, projectWriteToolName, args, { inspectWorks: async () => {
      if (project) await writeProject(create ? 'update' : 'delete', create ? { name: '后来修改', mode: 'sj' } : {});
      else await mutate(create ? 'update' : 'delete', 'm', create ? { title: '后来修改', projectId: null, status: 'active' } : {});
      return new Map();
    } });
    const result = await pending;
    const expected = project ? { op, id: 'p', name: '保存项目', mode: 'external' }
      : { op, id: 'm', kind: 'task', projectId: op === 'assign_matter' ? null : 'p',
        title: ['assign_matter', 'mark_done'].includes(op) ? '原事项' : '保存事项',
        status: op === 'assign_matter' ? 'plan' : op === 'mark_done' ? 'done' : 'blocked' };
    assert.deepEqual(result.results, [expected], op);
    assert.equal(result.revision, setting().revision);
    assert.deepEqual(result.summary, { projectsCount: project && !create ? 0 : 1,
      mattersCount: !project && create ? 2 : 1, trashCount: create ? 0 : 1 }, op);
  }
});

test('project tool delete and remapped restore receipts keep committed identities across concurrent view changes', async t => {
  for (const kind of ['matter', 'project']) {
    const { store, setting } = lifecycleFixture(t);
    const write = kind === 'matter' ? mutateMatter : mutateProject;
    const label = kind === 'matter' ? 'title' : 'name';
    const change = (action, id) => write(store, { revision: setting().revision, action, id,
      ...(action === 'create' && { [label]: id }) });
    const tool = async (args, duringRead) => {
      const result = await executeProjectTool(store, projectWriteToolName, args, { readOrganizationDirectory: duringRead });
      return result.results[0];
    };
    await change('create', 'target');
    await change('create', 'other');
    const deleted = await tool({ op: 'delete_' + kind, id: 'target' }, () => change('delete', 'other'));
    const entry = setting().value.trash.find(e => e[kind].id === 'target');
    assert.equal(deleted.trashId, entry.id);
    assert.equal(deleted[label], 'target');
    // Simulate an ID reused by an older build. Restore must report the remapped identity.
    const { revision, value } = setting();
    value[kind + 's'].push({ ...entry[kind], [label]: 'collision' });
    store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
    const restored = await tool({ op: 'restore_trash', trashId: entry.id }, () => change('create', 'concurrent'));
    const actual = setting().value[kind + 's'].find(item => item[label] === 'target');
    assert.notEqual(actual.id, 'target');
    assert.equal(restored.id, actual.id);
    assert.equal(restored[label], 'target');
    assert.ok(setting().value[kind + 's'].some(item => item.id === 'concurrent'));
  }
});

test('availability deduplicates live and trashed batch peers and respects the gateway limit of 200 references', async t => {
  const { store, setting, mutate } = await sharedBatch(t);
  await mutate('delete', 'b');
  const { value, revision } = setting();
  const peer = value.matters[0];
  for (let i = 1; i < 200; i++) {
    const ref = 'JW-live-' + i;
    value.matters.push({ ...peer, id: 'live-' + i, workRefs: [ref], activeWorkRef: ref });
  }
  const extra = { ...peer, id: 'extra', workRefs: ['JW-extra'], activeWorkRef: 'JW-extra' };
  value.trash.push({ ...value.trash[0], id: 'trash-extra', matter: extra, sharedWorkMatterIds: [] });
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const calls = [];
  const view = await readProjectsMattersView(store, { inspectWorks: async refs => {
    calls.push(refs);
    if (refs.length > 200) throw new Error('gateway request too large');
    return new Map(refs.map(ref => [ref, { canSubmit: true }]));
  } });
  assert.deepEqual(calls.map(refs => refs.length), [200, 1]);
  assert.equal(new Set(calls.flat()).size, 201);
  assert.equal(view.matters.length, 200);
  assert.ok(view.matters.every(m => m.activeWorkCanSubmit));
  assert.deepEqual(view.trash.map(entry => entry.matter.activeWorkCanSubmit), [true, true]);
});

test('trash blocks late background work, questions and receipts without writing or recreating the matter', async t => {
  const { store, setting, read, mutate, dispatch, apply } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-first');
  dispatch('JW-last', {}, 'JW-first');
  await mutate('delete', matterId);
  const deleted = setting();
  const late = input => apply({ kind: 'background', directive: { matterId, title: '迟到的更新', status: 'blocked' }, ...input });
  for (const input of [
    { workRefs: ['JW-first'] },
    { workRefs: [{ workRef: 'JW-last', questionId: 'q-late' }], conversationId: null },
    { gatewayReceipts: [{ operation: 'append', workRef: 'JW-last', status: 'queued' }] },
    { workRefs: ['JW-first', 'JW-last'] },
  ]) {
    assert.deepEqual(late(input), { assistantText: '', matterId: null, matterSummary: null });
    assert.deepEqual(setting(), deleted);
  }
  const { matterId: live } = dispatch('JW-live');
  late({ workRefs: ['JW-first', { workRef: 'JW-live', questionId: 'q-live' }] });
  assert.equal(read(live).activeQuestionId, 'q-live');
  assert.equal(setting().value.matters.length, 1);
  assert.deepEqual(setting().value.trash, deleted.value.trash);
  await mutateTrash(store, { revision: setting().revision, action: 'restore', trashId: deleted.value.trash[0].id });
  assert.equal(late({ workRefs: ['JW-last'] }).matterId, matterId);
  assert.equal(read(matterId).status, 'blocked');
  assert.deepEqual(read(matterId).workRefs, ['JW-last', 'JW-first']);
});

test('trash suppression respects conversation scope and restore preserves genuine batch ownership', async t => {
  const { store, setting, read, mutate, dispatch, apply } = lifecycleFixture(t);
  const tags = ['a', 'b'].map(matterId => ({ kind: 'matter', matterId }));
  for (const { matterId } of tags) await mutate('create', matterId, { title: matterId });
  dispatch('JW-group', { contextTags: tags });
  const { trash } = await mutate('delete', 'a');
  const result = apply({ kind: 'background', workRefs: [{ workRef: 'JW-group', questionId: 'q' }] });
  assert.equal(result.matterId, 'b');
  assert.equal(read('b').activeQuestionId, 'q');
  await mutateTrash(store, { action: 'restore', revision: setting().revision, trashId: trash[0].id });
  for (const id of ['a', 'b']) assert.equal(read(id).activeWorkRef, 'JW-group');
  assert.match(read('a').timeline[0].text, /共用/);
  const firstDeleted = await mutate('delete', 'a');
  const lastDeleted = await mutate('delete', 'b');
  assert.equal(apply({ kind: 'background', workRefs: ['JW-group'] }).matterId, null);
  for (const snapshot of [firstDeleted, lastDeleted]) {
    await mutateTrash(store, { action: 'restore', revision: setting().revision, trashId: snapshot.trash[0].id });
  }
  for (const id of ['a', 'b']) assert.equal(read(id).activeWorkRef, 'JW-group');
  const { matterId } = dispatch('JW-scope', { conversationId: 'first' });
  await mutate('delete', matterId);
  const foreign = apply({ kind: 'background', conversationId: 'second', workRefs: ['JW-scope'] });
  assert.equal(read(foreign.matterId).conversationId, 'second');
  assert.notEqual(foreign.matterId, matterId);
  const unscoped = dispatch('JW-unscoped', { conversationId: null });
  await mutate('delete', unscoped.matterId);
  assert.equal(apply({ kind: 'background', workRefs: ['JW-unscoped'] }).matterId, null);
});

test('trash restore refuses an unexpected duplicate active binding without discarding either record', async t => {
  const { store, setting, mutate, dispatch } = lifecycleFixture(t);
  const { matterId } = dispatch('JW-conflict');
  const { trash } = await mutate('delete', matterId);
  const deleted = setting();
  assert.equal(dispatch('JW-conflict', { userText: '另一事项' }).matterId, null);
  assert.deepEqual(setting(), deleted);
  // A replay can no longer introduce this historical inconsistency. Seed the
  // conflicting stored record directly to keep testing the restore safeguard.
  const other = dispatch('JW-independent', { userText: '另一事项' });
  const { revision, value } = setting();
  const duplicate = value.matters.find(m => m.id === other.matterId);
  duplicate.workRefs = ['JW-conflict'];
  duplicate.activeWorkRef = 'JW-conflict';
  store.save(PROJECTS_MATTERS_SETTING_ID, revision, value);
  const before = setting();
  await assert.rejects(mutateTrash(store, { action: 'restore', revision: before.revision, trashId: trash[0].id }),
    error => error.status === 409 && /工单/.test(error.message));
  assert.deepEqual(setting(), before);
});

test('closing and cancelling use neutral summaries and timelines for missing, terminal or unavailable work', async t => {
  const { store, setting, read, mutate, dispatch } = lifecycleFixture(t);
  for (const action of ['close_early', 'cancel']) {
    const options = [
      {}, { inspectWork: async () => ({ status: 'completed', canSubmit: false }) },
      { inspectWork: () => ({ status: 'stopped', canSubmit: true }) },
      { inspectWorks: async () => new Map() }, { inspectWorks: async () => { throw new Error('offline'); } },
      { canSubmitWork: () => false }, { hasLiveWork: false }, { canSubmitWork: async () => { throw new Error('offline'); } },
    ];
    for (const [index, option] of options.entries()) {
      const { matterId } = dispatch('JW-' + action.replace('_', '-') + '-' + index);
      const result = await mutateMatter(store, { action, id: matterId, revision: setting().revision }, option);
      const matter = read(matterId);
      assert.equal(matter.shortSub, action === 'cancel' ? '已取消' : '已提前完成');
      assert.equal(matter.timeline[0].text, action === 'cancel' ? '用户取消该事项' : '用户确认提前完成');
      assert.equal(result.matters.find(item => item.id === matterId).shortSub, matter.shortSub);
    }
    await mutate('create', action, { title: '没有关联工单' });
    await mutateMatter(store, { action, id: action, revision: setting().revision }, { hasLiveWork: true });
    assert.equal(read(action).shortSub, action === 'cancel' ? '已取消' : '已提前完成');
  }
});

test('closing and cancelling are neutral for live batch work and reject stale revisions before any lookup', async t => {
  const { store, setting, mutate, dispatch, read } = lifecycleFixture(t);
  for (const action of ['close_early', 'cancel']) {
    const ref = 'JW-' + action.replace('_', '-');
    const tags = ['first', 'second'].map(name => ({ kind: 'matter', matterId: name + action }));
    for (const { matterId } of tags) await mutate('create', matterId, { title: matterId });
    dispatch(ref, { contextTags: tags });
    const close = (id, options) => mutateMatter(store, { action, revision: setting().revision, id }, options);
    const [first, second] = tags.map(tag => tag.matterId);
    await close(first, { hasLiveWork: true });
    assert.equal(read(first).shortSub, action === 'cancel' ? '已取消' : '已提前完成');
    let calls = 0;
    await close(second, { inspectWorks: async refs => {
      calls++;
      return new Map(refs.map(workRef => [workRef, { canSubmit: workRef === ref }]));
    } });
    assert.equal(calls, 1);
    assert.equal(read(second).shortSub, action === 'cancel' ? '已取消' : '已提前完成');
    assert.equal(read(second).timeline[0].text, action === 'cancel' ? '用户取消该事项' : '用户确认提前完成');
    assert.equal(read(second).timeline[0].workRef, ref);
  }
  const { matterId } = dispatch('JW-cas');
  const revision = setting().revision;
  await mutate('update', matterId, { title: '并发修改' });
  let lookups = 0;
  await assert.rejects(mutateMatter(store, { action: 'close_early', revision, id: matterId }, {
    inspectWorks: () => lookups++,
  }), err => err.status === 409 && err.code === 'CAS_CONFLICT');
  assert.equal(lookups, 0);
  assert.equal(read(matterId).title, '并发修改');
  assertActive(read(matterId));
  await mutateMatter(store, { action: 'close_early', revision: setting().revision, id: matterId }, { canSubmitWork: async () => true });
  assert.equal(read(matterId).shortSub, '已提前完成');
});

test('only an admitted stop receipt adds a stop note after close or cancel, without reopening or editing the matter', async t => {
  const { store, setting, dispatch, apply, read } = lifecycleFixture(t);
  for (const action of ['close_early', 'cancel']) {
    const workRef = 'JW-live-' + action.replace('_', '-');
    const { matterId } = dispatch(workRef);
    const view = await mutateMatter(store, { action, id: matterId, revision: setting().revision },
      { inspectWork: () => ({ workRef, status: 'working', canSubmit: true }) });
    assert.equal(view.matters.find(m => m.id === matterId).activeWorkCanSubmit, true);
    const before = read(matterId);
    assert.equal(before.shortSub, action === 'cancel' ? '已取消' : '已提前完成');
    assert.equal(before.timeline[0].text, action === 'cancel' ? '用户取消该事项' : '用户确认提前完成');
    const stop = (status, conversationId = 'conv') => apply({ conversationId,
      gatewayReceipts: [{ operation: 'stop', workRef, status, commandId: 'stop-' + action }],
      directive: { matterId, status: 'active', title: '不应覆盖', timelineNote: '后续执行终止' } });
    stop('denied');
    stop('queued', 'foreign');
    assert.deepEqual(read(matterId), before);
    stop('queued');
    const after = read(matterId);
    assert.equal(after.timeline[0].text, '已发起停止工单请求（' + workRef + '）');
    assert.equal(after.timeline[0].workRef, workRef);
    assert.deepEqual({ ...after, timeline: after.timeline.slice(1), updatedAt: before.updatedAt }, before);
    const saved = setting();
    stop('replayed');
    assert.deepEqual(setting(), saved);
  }
});

test('closing a shared work protects a peer that has advanced to a successor in another project', async t => {
  const { store, setting, mutate, dispatch, read } = lifecycleFixture(t);
  for (const id of ['one', 'two']) {
    await mutateProject(store, { action: 'create', revision: setting().revision, id, name: id });
    await mutate('create', id, { title: id, projectId: id });
  }
  dispatch('JW-batch', { contextTags: ['one', 'two'].map(matterId => ({ kind: 'matter', matterId })) });
  dispatch('JW-next', { contextTags: [{ kind: 'matter', matterId: 'two' }] }, 'JW-batch');
  assert.deepEqual(read('two').workRefs, ['JW-next', 'JW-batch']);
  const inspectWork = workRef => ({ workRef, canSubmit: true, status: 'running' });
  await mutateMatter(store, { action: 'close_early', id: 'one', revision: setting().revision }, { inspectWork });
  assert.equal(read('one').shortSub, '已提前完成');
  assert.equal(read('one').timeline[0].text, '用户确认提前完成');
  assertActive(read('two'));
  await mutateMatter(store, { action: 'cancel', id: 'two', revision: setting().revision }, { inspectWork });
  assert.equal(read('two').shortSub, '已取消');
  assert.equal(read('two').timeline[0].text, '用户取消该事项');
  assert.equal(read('two').timeline[0].workRef, 'JW-next');
});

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
      return new Map([[created.activeWorkRef, { status: 'completed', canSubmit: false }]]);
    },
    inspectWork: () => assert.fail('no detail read expected'),
  });
  assert.deepEqual(batched, baseline);
  const legacy = await readProjectsMattersView(store, {
    inspectWorks: () => new Map([[created.activeWorkRef, { canSubmit: false }]]),
  });
  assert.equal(legacy.matters.find(m => m.id === created.id).workActivity, 'unknown');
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
  extractAndApplyMatterUpdate(store, {
    kind: 'user', conversationId: 'conv-1', userText: '先检查结果', turn: { assistant: '已回复' },
    gatewayReceipts: [{ operation: 'answer', workRef: created.activeWorkRef, questionId: afterPlainQ.activeQuestionId }],
  });
  assert.equal(getMatterById(store, created.id).matter.activeQuestionId, null);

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
    deliveryEvents: [{ kind: 'result', workRef: 'JW-111122223333', text: '示例质审已完成，请验收' }],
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
    turn: { id: 't3', assistant: '已请团队按要求修改。' },
    kind: 'user',
    userText: legacyRework + '修改：补上真机横屏校验',
    contextTags: matterSnap.contextTags,
  });
  const afterReject = getMatterById(store, created.id).matter;
  assert.equal(afterReject.status, 'active');
  assert.equal(afterReject.actionType, null);

  extractAndApplyMatterUpdate(store, {
    turn: { id: 't4', assistant: '已开启自动推进。' },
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
  const { app, origin, endpoint, request } = await openMatterServers(t, dir, upstream);
  const modelSetting = app.store.setting('model');
  app.store.save('model', modelSetting.revision, { ...defaultModel, ...modelSetting.value, endpoint, model: 'pm-test', retries: '0' });

  t.after(async () => {
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const st = await (await request(`${origin}/api/state`)).json();
  assert.equal(st.projectsMatters, true);

  // CSRF required for PUT
  const noCsrf = await request(`${origin}/api/projects-matters/projects`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 0, action: 'create', id: 'proj-sj', name: 'SuperJarvis' }),
  });
  assert.equal(noCsrf.status, 403);

  const createdProj = await (await request(`${origin}/api/projects-matters/projects`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ revision: 0, action: 'create', id: 'proj-sj', name: 'SuperJarvis' }),
  })).json();
  assert.equal(createdProj.projects.length, 1);

  // RSI research rejects proj: contextTagIds
  const obs = createHash('sha256').update('pm-rsi').digest('hex');
  const rsiReject = await request(`${origin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ id: 'rsi-turn-pm', text: `[RSI-RESEARCH/${obs}]\nverify`, contextTagIds: ['proj:proj-sj'] }),
  });
  assert.equal(rsiReject.status, 400);

  // Normal /api/chat extracts directive, strips block from assistant turn, and persists turn.matterId
  const chatRes = await request(`${origin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ id: 'pm-chat-turn-1', text: '帮我梳理项目上下文', contextTagIds: ['proj:proj-sj'] }),
  });
  assert.equal(chatRes.status, 200);
  const ndjson = (await chatRes.text()).trim().split('\n').map(line => JSON.parse(line));
  const doneEvent = ndjson.find(e => e.type === 'done');
  assert.equal(doneEvent.turn.assistant, '已完成分析。');
  assert.ok(doneEvent.turn.matterId);

  const pmView = await (await request(`${origin}/api/projects-matters`)).json();
  assert.equal(pmView.matters.length, 1);
  assert.equal(pmView.matters[0].id, doneEvent.turn.matterId);
  assert.equal(pmView.matters[0].projectId, 'proj-sj');
  assert.equal(pmView.matters[0].actionType, 'decide');

  const auditRes = await (await request(`${origin}/api/projects-matters/matters/${encodeURIComponent(pmView.matters[0].id)}/audit`)).json();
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
  const { app, origin, endpoint, request } = await openMatterServers(t, dir, upstream);
  const modelSetting = app.store.setting('model');
  app.store.save('model', modelSetting.revision, {
    ...defaultModel,
    ...modelSetting.value,
    endpoint,
    model: 'pm-reg-model',
    retries: '0',
  });
  t.after(async () => {
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  // I3: CAS 409 carries code === 'CAS_CONFLICT'; duplicate project name 409 does not
  const st = await (await request(`${origin}/api/state`)).json();
  const created1 = await mutateProject(app.store, { revision: 0, action: 'create', id: 'proj-a', name: 'Alpha' });
  await assert.rejects(
    mutateProject(app.store, { revision: 0, action: 'create', name: 'Beta' }),
    err => err.status === 409 && err.code === 'CAS_CONFLICT',
  );
  const dupRes = await request(`${origin}/api/projects-matters/projects`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-jarvis-csrf': st.csrf },
    body: JSON.stringify({ revision: created1.revision, action: 'create', name: 'Alpha' }),
  });
  assert.equal(dupRes.status, 409);
  const dupJson = await dupRes.json();
  assert.equal(dupJson.code, undefined);
  assert.match(dupJson.error, /已存在同名项目/);

  // B1: malformed options ("bad") & acceptanceChecks ([123]) in jarvis-matter never crash /api/chat
  const chatRes = await request(`${origin}/api/chat`, {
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
  assert.match(afterBadChecks.acceptanceChecks[0], /未提供验证说明，请核对这个阶段的成果后再验收/);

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
    note: '等待确认报价',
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
    title: '孩子端加分动效的想法',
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
  assert.match(promptText, /外部商务合作（手动跟进）｜目标: 完成一季度渠道签约/);
  assert.match(promptText, /TTJF 移动端（默认负责部门: dept-ttjf）｜目标: 完成孩子端与家长端核心体验升级/);
  assert.match(promptText, /\[m-dep-a\]/);
  assert.doesNotMatch(promptText, /\[m-sj-plan1\]/);
  assert.doesNotMatch(promptText, /\[m-sj-idea1\]/);

  // Dynamic context tags resolve goal, mode=external without orgId, and nextAction
  const { contextTags: resolvedTags } = resolveContextTagsSnapshotSync(store, ['proj:proj-ext', 'matter:m-dep-a']);
  const projTag = resolvedTags.find(t => t.id === 'proj:proj-ext');
  const matterTag = resolvedTags.find(t => t.id === 'matter:m-dep-a');
  assert.ok(projTag);
  assert.match(projTag.contextText, /跟进方式：手动跟进/);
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
  assert.ok(view.projects.find(p => p.id === 'proj-sj').logs.some(lg => lg.text.includes('已选择 2 项待办交给贾维斯')));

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
  assert.equal(batchSync.matterId, null);
  assert.equal(batchSync.matterSummary, null);
  assert.equal(getMatterById(store, 'm-sj-plan1').matter.status, 'blocked');
  assert.equal(getMatterById(store, 'm-sj-plan1').matter.activeWorkRef, 'JW-batch-99');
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
    userText: legacyRework + '修改：样式不对',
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
  for (const userTurn of [{ user: '查看进度', contextTagIds: ['matter:a'] }, { user: '你直接定', contextTagIds: ['matter:b'] },
    { user: '开启自动推进', contextTagIds: ['matter:a', 'matter:b'] }]) {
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
  assert.equal(read('b').actionType, 'clarify');
  assert.equal(read('b').activeQuestionId, 'qb');
  apply({ kind: 'user', userText: '已确认', gatewayReceipts: [{ operation: 'answer', workRef: 'JW-b', questionId: 'qb' }] });
  apply({ kind: 'background', workRefs: ['JW-b'] }, { status: 'attention', actionType: 'accept', needAction: '人工验收' });
  assert.equal(read('b').actionType, 'clarify');
  apply({ kind: 'background', workRefs: ['JW-b'],
    deliveryEvents: [{ kind: 'result', workRef: 'JW-b', text: '示例已完成，请验收' }] },
    { status: 'attention', actionType: 'accept', needAction: '人工验收' });
  assert.equal(read('b').actionType, 'accept');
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

async function releaseFixture(t, scoped = false) {
  const { mutate, read, dispatch, apply, store, setting } = lifecycleFixture(t);
  const matterId = 'm-item-1', workRef = 'JW-batch001', reportRef = 'b'.repeat(32);
  await mutate('create', matterId, { title: '更新列表', status: 'active', targetMilestone: '更新生产', acceptanceCriteria: '刷新后仍能看到记录' });
  const { requirementsRevision } = matterRequirements(read(matterId));
  const scope = { matterId, requirementsRevision };
  dispatch(workRef, { contextTags: [{ kind: 'matter', matterId }],
    gatewayReceipts: [{ operation: 'new', workRef, ...(scoped && scope) }] });
  const baseline = setting().value;
  const path = { version: 'v2', role: '普通用户', entry: '打开列表', action: '保存后刷新', observed: '记录仍在列表中', evidence: 'list-check.png' };
  return ({ summary = '已上线，列表实测通过。', note = '', event, extra = [], directive, observed = path.observed } = {}) => {
    store.save(PROJECTS_MATTERS_SETTING_ID, setting().revision, baseline);
    const text = ['已上线，实测通过。', '生产实测 ' + JSON.stringify({ ...path, observed }), note].join('\n');
    const result = { conversationId: 'conv', workRef, reportRef, kind: 'result', text, passed: true,
      ...(scoped && { materialMode: 'pull', manualReview: [scope], officialReport: { workRef, reportRef, summary: text } }), ...event };
    const fields = { op: 'update', matterId, status: 'attention', actionType: 'accept', acceptanceChecks: [path.observed], ...directive };
    const turn = { assistant: [summary, '```jarvis-matter', JSON.stringify(fields), '```'].join('\n') };
    const projection = apply({ kind: 'background', workRefs: [workRef], turn,
      deliveryEvents: [result, ...extra.map(item => ({ conversationId: 'conv', workRef, ...item }))] });
    assert.equal(projection.assistantText, summary);
    return read(matterId);
  };
}

test('production delivery preserves test boundary notes in replies and still allows acceptance', async t => {
  for (const scoped of [false, true]) {
    const deliver = await releaseFixture(t, scoped);
    for (const note of [
      '未测限制：线上实测用的是模拟浏览器（未在真机或 iPad Safari 上跑），且只测了家长账号，合成邮箱未测真实发信。',
      '两项限制说明：实测是在无头浏览器中执行的，还没有在真实 iPad 上试过。',
      '限制说明：真机未实测。', '未测边界：未测真实发信。', '测试限制：未测试其他浏览器。',
      '已知限制：未覆盖其他机型。', '未覆盖边界：只核对了一个账号。',
      '测试限制：只测桌面端，未测移动端。', '限制说明：未覆盖移动端 Safari 环境。',
      '已知限制：本轮未测真实发信。', '未测限制：正式环境的真实发信未测。',
      '限制说明：未实测 iPad Safari。未测真实发信。', '说明：本次未测真实发信。',
      '**未测限制：**\n- 未在真机/iPad Safari 上跑\n- 合成邮箱未测真实发信。',
      '（本轮只用模拟邮箱，未测真实发信）',
      '（本次只用模拟器，未实测真机和 iPad Safari，仅核对了页面）',
      '### 未测边界\n- 真机未测\n- 真实发信未测试。',
    ]) {
      const summary = '已上线，列表实测通过。' + note;
      for (const input of [{ summary }, { note }, { summary, note, directive: { needAction: '请验收。' + note } }]) {
        const matter = deliver(input);
        assert.equal(matter.actionType, 'accept', JSON.stringify(input));
        assert.equal(matter.status, 'attention');
        assert.equal(matter.productionCheck.observed, '记录仍在列表中');
        if (!scoped && input.directive) assert.equal(matter.needAction, input.directive.needAction);
      }
    }
  }
});

test('a test limit heading never excuses a failed login, an untested feature or a cancelled delivery', async t => {
  for (const scoped of [false, true]) {
    const deliver = await releaseFixture(t, scoped);
    const honest = '未测限制：线上实测用的是模拟浏览器（未在真机或 iPad Safari 上跑），且只测了家长账号（孩子端隔离由上线前同版独立测试验证），合成邮箱未测真实发信。';
    assert.equal(deliver({ summary: '已上线，实测通过。' + honest, note: honest }).actionType, 'accept');
    for (const reason of ['登录失败', '核心功能没测', '本次交付已取消', '其他角色未测', '浏览器支付失败', '合成邮箱发信失败']) {
      for (const note of ['未测限制：' + reason, honest + reason + '。']) {
        for (const input of [{ note }, { summary: '已上线。' + note }, { directive: { acceptanceChecks: [reason] } }]) {
          assert.equal(deliver(input).actionType, 'clarify', JSON.stringify(input));
        }
      }
    }
  }
});

test('an official release report cannot use a scope heading to hide a blocker', async t => {
  const deliver = await releaseFixture(t, true);
  for (const note of ['实测 30 次，0 次失败。', '核心检查全部通过，无失败。']) {
    assert.equal(deliver({ note }).actionType, 'accept', note);
  }
  for (const note of [
    '未测限制：核心功能未完成。', '未测限制：仍未交付。', '未测限制：请勿验收。',
    '已知限制：不能提交验收。', '未测限制：请暂缓验收。', '限制说明：主流程失败。',
    '已知限制：功能还没有试过。',
    '已知限制：主流程测试没有通过。', '已知限制：未测移动端。核心功能未测。',
    '限制说明：真机未实测，未测移动端和支付功能。', '限制说明：合成邮箱未测真实发信，入口不可见。',
  ]) {
    for (const input of [{ note }, { summary: '已上线。' + note }, { directive: { acceptanceChecks: [note] } }]) {
      const matter = deliver(input);
      assert.equal(matter.actionType, 'clarify', JSON.stringify(input));
      assert.equal(matter.productionCheck, undefined);
      assert.deepEqual(matter.acceptanceChecks, []);
    }
  }
});

test('production limitations never hide failed delivery, adverse checks or missing production evidence', async t => {
  const deliver = await releaseFixture(t);
  const label = '未测限制：合成邮箱未测真实发信。';
  const blocked = input => {
    const matter = deliver(input);
    assert.equal(matter.actionType, 'clarify', JSON.stringify(input));
    assert.deepEqual(matter.acceptanceChecks, []);
    assert.equal(matter.productionCheck, undefined);
  };
  for (const text of ['功能未实测', '功能未测', '实测失败', '核心功能失败', '入口缺失', '未通过验收', '验收不通过',
    '不能验收', '无法验收', '支付未验证', '提交失败']) {
    for (const summary of [text + '。' + label, '已上线。限制说明：真机未测，' + text, '已上线。' + label + '\n' + text]) {
      blocked({ summary });
      blocked({ note: summary });
    }
    blocked({ directive: { acceptanceChecks: ['列表检查通过', text] } });
  }
  blocked({ directive: { acceptanceChecks: [label] } });
  blocked({ event: { acceptanceChecks: [label] } });
  blocked({ directive: { acceptanceChecks: [...Array(LIMITS.maxAcceptanceChecks).fill('已通过'), '功能未测'] } });
  blocked({ directive: { acceptanceChecks: ['核对'.repeat(LIMITS.maxCheckItemChars) + '实测失败'] } });
  blocked({ observed: label });
  blocked({ summary: '真实发信未测。' + label });
  blocked({ directive: { shortSub: '实测失败。' + label } });
  blocked({ directive: { needAction: '不能验收。' + label } });
  blocked({ event: { text: '服务正常。' + label } });
  blocked({ directive: { status: 'cancelled' } });
  for (const event of [{ kind: 'failure' }, { passed: false },
    ...['failed', 'untested', 'incomplete', 'cancelled', 'blocked', 'error', 'stopped'].map(outcome => ({ outcome }))]) {
    blocked({ event, note: label });
    blocked({ extra: [{ kind: 'message', ...event }] });
  }
  for (const status of ['cancelled', 'cancelling']) {
    blocked({ extra: [{ kind: 'receipt', semanticKey: 'JW-batch001:receipt:' + status }] });
    blocked({ extra: [{ kind: 'receipt', status }] });
  }
});

test('environment notes neither establish a delivery nor revoke a real one while awaiting manual review', async t => {
  const { seed, read, apply, write } = acceptanceFixture(t);
  const workRef = 'JW-review';
  const note = '测试限制：真机未实测，合成邮箱未测真实发信。';
  const report = (text, directive) => apply({ kind: 'background', workRefs: [workRef], directive,
    deliveryEvents: [{ kind: 'result', conversationId: 'conv', workRef, text }] });
  for (const directive of [undefined, { status: 'attention', actionType: 'accept', shortSub: '待你验收。' + note }]) {
    seed({ status: 'active', shortSub: '', verificationWorkRefs: [] });
    report(note, directive);
    await assert.rejects(write('验收通过'), { status: 403 });
    report('列表已交付，请验收。' + note, directive);
    const submitted = read('review');
    assert.equal(submitted.status, 'attention');
    if (directive) assert.equal(submitted.actionType, 'accept');
    else assert.equal(submitted.manualAcceptanceWorkRef, workRef);
    report('列表已交付，请验收。' + note, directive);
    assert.equal(read('review').actionType, submitted.actionType);
    report('列表入口缺失。' + note, directive);
    assert.equal(read('review').actionType, 'clarify');
    await assert.rejects(write('验收通过'), { status: 403 });
  }
});
