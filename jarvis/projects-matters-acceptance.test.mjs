import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { extractAndApplyMatterUpdate, getMatterById, matterRequirements, mutateMatter, requirementReceiptFor } from './projects-matters.mjs';

const workRef = 'JW-reminder', id = 'reminder', conversationId = 'current-session';
const reportRef = 'a'.repeat(32);
const path = { version: 'v2.03', role: '普通用户', entry: '从首页打开日历中的明日提醒', action: '点击提前完成',
  observed: '刷新后日历与积分流水各一条', evidence: 'trace/entry.zip' };
const directive = overrides => ['```jarvis-matter', JSON.stringify({ op: 'update', status: 'done',
  matterId: id, shortSub: '已上线', acceptanceChecks: ['模型自行声称全部完成'], ...overrides }), '```'].join('\n');

function businessPlan({ requirementsRevision, requiredChecks, targetMilestone }) {
  return { requirementsRevision, version: path.version,
    ...(targetMilestone === '更新生产' && { productionCheckId: requiredChecks[0],
      productionTarget: { environment: 'deployment-42', production: true } }),
    checks: requiredChecks.map((id, index) => ({ id, instanceId: index ? 'qa' : 'test', sopRevision: index ? 'qa-v2' : 'test-v1',
      role: path.role, entry: path.entry, channel: 'browser', action: index ? '刷新并重新登录后对账' : path.action, expected: path.observed })) };
}

async function fixture(t, targetMilestone = '更新生产', acceptanceCriteria = '入口可见；积分只计一次', legacy = false) {
  const dir = mkdtempSync(join(tmpdir(), 'matter-verification-'));
  const file = join(dir, 'state.sqlite');
  let store = new Store(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const mutate = (action, fields) => mutateMatter(store, {
    revision: store.setting('projects-matters').revision, action, id, ...fields,
  });
  await mutate('create', { title: '未来提醒提前完成', scope: '普通用户从正常入口提前完成', targetMilestone, acceptanceCriteria, status: 'active' });
  const read = () => getMatterById(store, id).matter;
  const requirements = matterRequirements(read(), undefined, businessPlan);
  const { requirementsRevision, requiredChecks, plan } = requirements;
  const receipt = { operation: 'new', workRef, ...(!legacy && requirementReceiptFor(requirements)) };
  extractAndApplyMatterUpdate(store, { kind: 'user', turn: { assistant: '交办' }, conversationId,
    contextTags: [{ kind: 'matter', matterId: id }], gatewayReceipts: [receipt] });
  const verification = { workRef, reportRef, matterId: id, plan, targetMilestone, requirementsRevision, requiredChecks, outcome: 'passed',
    checks: (plan?.checks || []).map(({ instanceId, ...step }, index) => ({ ...step, outcome: 'passed', observed: path.observed,
      evidence: index ? 'trace/ledger.zip' : path.evidence, producer: instanceId, ticketId: 'ticket-' + index, assignmentId: 'assignment-' + index,
      jobId: 'job-' + index, ...(index === 0 && targetMilestone === '更新生产'
        ? { environment: 'deployment-42', production: true } : { environment: 'isolated-' + index }), frontendVersion: path.version, backendVersion: path.version,
      requestRef: 'request-' + index, responseRef: 'response-' + index, version: path.version })) };
  const result = { workRef, conversationId, kind: 'result', reportRef, text: '生产实测 ' + JSON.stringify(path),
    materialMode: 'pull', verification };
  const report = (events, fields = {}, extra = {}) => {
    extractAndApplyMatterUpdate(store, { kind: 'background', conversationId, workRefs: [workRef],
      deliveryEvents: events, turn: { assistant: directive(fields) }, ...extra });
    return read();
  };
  return { file, dir, store, mutate, report, result, read, restart() { store.close(); store = new Store(file); } };
}

test('pull requires the original host verdict for this work, report, milestone, revision, full check set and version', async t => {
  const { report, result, restart } = await fixture(t);
  const { verification } = result;
  const forged = { verification, productionCheck: path, actionType: 'accept', status: 'attention' };
  const rejected = (events, fields = forged) => {
    const matter = report(events, fields);
    assert.equal(matter.actionType, 'clarify', JSON.stringify(events));
    assert.equal(matter.verification, undefined);
    assert.equal(matter.productionCheck, undefined);
    assert.deepEqual(matter.acceptanceChecks, []);
  };
  rejected([{ ...result, verification: undefined }]);
  restart();
  rejected([{ ...result, verification: undefined, materialMode: undefined }]);
  rejected([], { status: 'done' });
  rejected([result], { status: 'cancelled' });
  rejected([{ ...result, kind: 'failure' }]);
  rejected([result, { ...result, kind: 'failure' }]);
  rejected([result, { ...result, kind: 'question' }]);
  rejected([{ ...result, conversationId: 'foreign' }]);
  rejected([{ ...result, workRef: 'JW-earlier' }]);
  rejected([{ ...result, text: '服务与静态资源正常' }]);
  rejected([{ ...result, text: result.text.replace(path.version, 'v1') }]);
  rejected([{ ...result, text: result.text.replace(path.evidence, 'different.zip') }]);
  rejected([{ ...result, text: result.text.replace(path.observed, '已通过') }]);
  rejected([result], { status: 'attention', actionType: 'accept', acceptanceChecks: ['日历未测'] });
  for (const patch of [{ workRef: 'JW-earlier' }, { reportRef: 'previous' }, { targetMilestone: '方案设计' },
    { requirementsRevision: 'old' }, { outcome: 'failed' }, { outcome: 'incomplete' },
    { requiredChecks: verification.requiredChecks.slice(0, 1), checks: verification.checks.slice(0, 1) },
    { checks: [verification.checks[0], verification.checks[0]] }]) {
    rejected([{ ...result, verification: { ...verification, ...patch } }]);
  }
  for (const field of [{ version: 'older' }, { producer: '' }, { evidence: '' }, { observed: '未实测' },
    { expected: '' }, { expected: '另一个结果' }, { outcome: 'untested' }, { outcome: 'failed' }]) {
    const checks = [verification.checks[0], { ...verification.checks[1], ...field }];
    rejected([{ ...result, verification: { ...verification, checks } }]);
  }
  const submitted = report([result]);
  assert.equal(submitted.actionType, 'accept');
  assert.equal(submitted.status, 'attention');
  assert.deepEqual(submitted.verification, verification);
  assert.deepEqual(submitted.acceptanceChecks, verification.checks.map(c => c.id + ' · ' + c.observed));
  assert.deepEqual(report([result]), submitted);
  assert.deepEqual(report([{ ...result, kind: 'failure', conversationId: 'different' }]), submitted);
  rejected([{ ...result, verification: { ...verification, outcome: 'failed' } }]);
  restart();
  rejected([result]); // An old report cannot revive the withdrawn submission.
  assert.equal(report([{ ...result, reportRef: 'new', verification: { ...verification, reportRef: 'new' } }]).actionType, 'accept');
});

test('restored verdict is rechecked after editing acceptance requirements, with manual closing and reopening preserved', async t => {
  const { report, read, result, restart, mutate } = await fixture(t, '提交待审 PR');
  assert.equal(report([result], { status: 'attention', actionType: 'accept' }).actionType, 'accept');
  restart();
  assert.equal(read().actionType, 'accept');
  await mutate('update', { acceptanceCriteria: '入口可见；积分只计一次；刷新后再次核对' });
  assert.equal(read().actionType, 'clarify');
  assert.equal(report([result]).actionType, 'clarify');
  await mutate('update', { acceptanceCriteria: '入口可见；积分只计一次' });
  assert.notEqual(matterRequirements(read()).requirementsRevision, result.verification.requirementsRevision);
  assert.equal(report([result]).actionType, 'clarify');
  assert.equal(report([result], {}, { gatewayReceipts: [{ operation: 'append', workRef }] }).status, 'active');
  await mutate('mark_done');
  assert.equal(report([result]).status, 'done');
  assert.equal(read().verification, undefined);
  await mutate('reopen');
  assert.equal(read().status, 'active');
  assert.equal(read().verification, undefined);
});

test('missing original criteria cannot be filled from a report', async t => {
  const { report, result } = await fixture(t, '方案设计', '');
  assert.equal(report([result]).actionType, 'clarify');
  const check = { id: '替换标准', expected: '通过', observed: '通过', producer: 'qa', version: 'v1', evidence: 'trace', outcome: 'passed' };
  assert.equal(report([{ ...result, verification: { ...result.verification, checks: [check], requiredChecks: [check.id] } }]).actionType, 'clarify');
});

test('a historical production report with an explicit failure, untested path or cancellation cannot submit or retain acceptance', async t => {
  const { report, result } = await fixture(t, undefined, undefined, true);
  const { verification: _verification, materialMode: _mode, ...legacy } = result;
  for (const fields of [{ passed: false }, { tested: false }, { status: 'failed' }, { observed: '刷新后找不到提前完成入口' },
    { observed: '未测' }, { uncovered: ['积分流水'] }, { conflicts: ['前后端版本不同'] }]) {
    assert.equal(report([{ ...legacy, text: '生产实测 ' + JSON.stringify({ ...path, ...fields }) }]).actionType, 'clarify');
  }
  assert.equal(report([legacy], { status: 'cancelled' }).actionType, 'clarify');
  assert.equal(report([legacy]).actionType, 'accept');
  assert.equal(report([{ ...legacy, text: legacy.text + '\n实测失败' }]).actionType, 'clarify');
});

test('gateway and persisted rework agree on both command labels, and prior evidence cannot be reused', async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  for (const prefix of ['退回修改：', '退回修改:', '打回修改：', '打回修改:']) {
    const { store, read, report, result, mutate, restart } = await fixture(t);
    assert.equal(report([result]).actionType, 'accept');
    await mutate('accept_done');
    assert.equal(read().status, 'done');
    const previous = matterRequirements(read(), undefined, businessPlan);
    const gateway = new JarvisGateway({ store, config: { systemManagement: { businessPlan } }, ctx: {} });
    const user = prefix + '请重新验证刷新后的积分';
    const turn = { conversationId, user, contextTagIds: ['matter:' + id] };
    const required = gateway.extractUserContext(turn).requirements;
    assert.equal(required.rework.reason, '请重新验证刷新后的积分');
    assert.ok(required.rework.excluded.length > 0);
    assert.notEqual(required.requirementsRevision, previous.requirementsRevision);
    assert.deepEqual(gateway.extractUserContext({ ...turn, selectedWorkRef: workRef }).requirements, required);
    assert.equal(gateway.extractUserContext({ ...turn, conversationId: 'another' })?.requirements, undefined);
    assert.equal(gateway.extractUserContext({ ...turn, user: '退回修改是什么意思？' })?.requirements, undefined);
    extractAndApplyMatterUpdate(store, {
      kind: 'user', userText: user, turn: { ...turn, assistant: '收到' }, conversationId,
      contextTags: [{ kind: 'matter', matterId: id }],
    });
    restart();
    assert.equal(read().status, 'active');
    assert.deepEqual(matterRequirements(read(), undefined, businessPlan), required);
    assert.equal(read().verification, undefined);
    assert.notEqual(report([result]).actionType, 'accept');
  }
});

test('the DSH gateway binds the persisted unique matter and projects the host verdict from the SQLite delivery', async t => {
  const { JarvisGateway, notificationText } = await import('./dsh/gateway.mjs');
  const { GatewayLedger, GatewayService, UserContextSchema } = await import('../lib/jarvis-gateway.js');
  const { dir, store, result, read } = await fixture(t);
  const ledger = new GatewayLedger(join(dir, 'gateway.sqlite'), { deploymentId: 'test', principalId: 'user' });
  t.after(() => ledger.close());
  const gateway = new JarvisGateway({ store, config: { systemManagement: { businessPlan } }, ctx: { get: () => ({ ledger }) } });
  const persisted = { conversationId, user: '继续修复', contextTagIds: ['matter:' + id] };
  assert.deepEqual(gateway.extractUserContext(persisted).requirements, matterRequirements(read(), undefined, businessPlan));
  assert.deepEqual(gateway.extractUserContext({ ...persisted, selectedWorkRef: workRef }).requirements, matterRequirements(read(), undefined, businessPlan));
  assert.equal(gateway.extractUserContext({ ...persisted, conversationId: 'foreign' })?.requirements, undefined);
  assert.equal(gateway.extractUserContext({ ...persisted, contextTagIds: ['matter:' + id, 'matter:other'] })?.requirements, undefined);
  const origin = { conversationId, source: 'user', text: persisted.user, userMessageId: 'user-1', at: new Date().toISOString(),
    userContext: UserContextSchema.parse(gateway.extractUserContext(persisted)) };
  const service = new GatewayService(ledger, { available: () => true }, { deploymentId: 'test', principalId: 'user' });
  const request = { operation: 'new', request: { quote: persisted.user, summary: '继续修复' } };
  assert.equal(service.submit({ ...request, requirements: origin.userContext.requirements }, origin).status, 'needs_clarification');
  const command = service.submit(request, origin);
  assert.equal(command.status, 'queued');
  assert.deepEqual(ledger.command(command.commandId).command.origin.userContext.requirements, matterRequirements(read(), undefined, businessPlan));
  const changedSop = structuredClone(origin);
  changedSop.userContext.requirements.plan.checks[0].sopRevision = 'a-different-policy';
  assert.equal(service.submit(request, changedSop).status, 'conflict');
  const changed = structuredClone(origin);
  changed.userContext.requirements.requiredChecks.pop();
  assert.equal(service.submit(request, changed).status, 'conflict');
  const event = { ...result, id: 'verified-event', semanticKey: 'report:a', at: new Date().toISOString(), actionable: true };
  ledger.receiveEvent('result:a', event, event);
  const delivery = ledger.reserve(conversationId, 1, 'session');
  assert.match(notificationText(delivery), /执行引擎已核实/);
  assert.match(notificationText({ events: [{ ...event, verification: undefined }] }), /不能申报验收/);
  gateway.project(delivery, directive({ status: 'done', verification: { outcome: 'failed' } }));
  assert.equal(read().actionType, 'accept');
  assert.deepEqual(read().verification, result.verification);
});

test('only the first dispatch receipt can pin the original SOP for a revision', async t => {
  const { store, read, result, report, restart } = await fixture(t);
  const original = matterRequirements(read());
  const scoped = matterRequirements(read(), undefined, businessPlan);
  const saved = read().verificationScopes;
  assert.deepEqual(saved, [{ workRef, requirementsRevision: original.requirementsRevision,
    planDigest: requirementReceiptFor(scoped).planDigest }]);
  for (const bad of [
    () => { throw new Error('offline'); },
    async () => { throw new Error('not available at dispatch'); },
    () => ({ ...scoped.plan, requirementsRevision: 'f'.repeat(64) }),
    () => ({ ...scoped.plan, checks: scoped.plan.checks.slice(0, 1) }),
    () => ({ ...scoped.plan, checks: [...scoped.plan.checks, scoped.plan.checks[0]] }),
    () => ({ ...scoped.plan, productionCheckId: 'foreign' }),
    () => ({ ...scoped.plan, productionTarget: undefined }),
    () => ({ ...scoped.plan, productionTarget: { environment: 'deployment-42', production: false } }),
    () => ({ ...scoped.plan, productionTarget: { environment: '', production: true } }),
    () => ({ ...scoped.plan, unsupported: 'unrecorded constraint' }),
  ]) assert.deepEqual(matterRequirements(read(), undefined, bad), original);
  const different = structuredClone(scoped);
  different.plan.checks[0].role = '管理员';
  extractAndApplyMatterUpdate(store, { kind: 'user', turn: { assistant: '补充要求' }, conversationId,
    contextTags: [{ kind: 'matter', matterId: id }],
    gatewayReceipts: [{ operation: 'append', workRef, ...requirementReceiptFor(different) }] });
  restart();
  assert.deepEqual(read().verificationScopes, saved);
  const claimed = structuredClone(result);
  claimed.verification.plan = different.plan;
  claimed.verification.checks[0].role = '管理员';
  claimed.text = claimed.text.replace('普通用户', '管理员');
  assert.equal(report([claimed]).actionType, 'clarify');
  assert.equal(report([result]).actionType, 'accept');
});

test('a later result cannot supply a missing original plan or its dispatch digest', async t => {
  const { report, result, restart } = await fixture(t, undefined, undefined, true);
  assert.equal(report([result]).actionType, 'clarify');
  restart();
  assert.equal(report([result]).actionType, 'clarify');
});


test('a reply receipt alone does not turn an inherited legacy assignment into a pull assignment', async t => {
  const { store, read, report, result, restart } = await fixture(t, undefined, undefined, true);
  const context = matterRequirements(read(), undefined, businessPlan);
  extractAndApplyMatterUpdate(store, { kind: 'user', turn: { assistant: '补充信息已送达' }, conversationId,
    contextTags: [{ kind: 'matter', matterId: id }],
    gatewayReceipts: [{ operation: 'append', workRef, ...requirementReceiptFor(context) }] });
  restart();
  assert.equal(read().verificationWorkRefs, undefined);
  const { verification: _verification, materialMode: _mode, ...legacy } = result;
  assert.equal(report([legacy]).actionType, 'accept');
});


test('the production check retains its pinned target across delivery and SQLite restoration', async t => {
  const { store, read, result, report, restart } = await fixture(t);
  for (const patch of [{ production: false }, { production: undefined },
    { environment: 'isolated-local', production: false }, { environment: 'another-release', production: true }]) {
    const event = structuredClone(result);
    Object.assign(event.verification.checks[0], patch);
    assert.equal(report([event]).actionType, 'clarify');
  }
  const switched = structuredClone(result);
  switched.verification.plan.productionTarget.environment = 'another-release';
  switched.verification.checks[0].environment = 'another-release';
  assert.equal(report([switched]).actionType, 'clarify');
  assert.equal(report([result]).actionType, 'accept');
  const state = store.setting('projects-matters');
  state.value.matters[0].verification.checks[0].environment = 'isolated-local';
  store.save('projects-matters', state.revision, state.value);
  restart();
  assert.equal(read().actionType, 'clarify');
});

test('a progress query or ambiguous close cannot pick a personal plan or close several plans', async t => {
  const { store } = await fixture(t);
  const { executeProjectTool, projectWriteToolName } = await import('./projects-matters.mjs');
  const ids = ['plan-a', 'plan-b'];
  for (const id of ids) await mutateMatter(store, { revision: store.setting('projects-matters').revision,
    action: 'create', id, title: id, status: 'plan' });
  const read = id => getMatterById(store, id).matter;
  for (const userText of ['现在进展如何？', '关闭该项']) {
    extractAndApplyMatterUpdate(store, { kind: 'user', conversationId, userText, turn: { assistant: directive({ matterId: ids[1] }) } });
    await assert.rejects(executeProjectTool(store, projectWriteToolName, { operations: ids.map(id => ({ op: 'mark_done', id })) },
      { userTurn: { conversationId, user: userText } }), /明确/);
    assert.deepEqual(ids.map(id => read(id).status), ['plan','plan']);
  }
  extractAndApplyMatterUpdate(store, { kind: 'user', conversationId, userText: '关闭该项',
    contextTags: [{ kind: 'matter', matterId: ids[0] }], turn: { assistant: directive({ matterId: ids[1] }) } });
  assert.deepEqual(ids.map(id => read(id).status), ['done','plan']);
});
