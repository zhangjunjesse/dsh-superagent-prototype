import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { extractAndApplyMatterUpdate, getMatterById, matterRequirements, mutateMatter, recoverMatterDispatch,
  requirementReceiptFor, PROJECTS_MATTERS_SETTING_ID } from './projects-matters.mjs';
import { resolveChatDeliveryAuthority } from './dsh/runtime.mjs';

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

async function fixture(t, targetMilestone = '更新生产', acceptanceCriteria = '入口可见；积分只计一次', legacy = false, resolvePlan = businessPlan) {
  const dir = mkdtempSync(join(tmpdir(), 'matter-verification-'));
  const file = join(dir, 'state.sqlite');
  let store = new Store(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const mutate = (action, fields) => mutateMatter(store, {
    revision: store.setting('projects-matters').revision, action, id, ...fields,
  });
  await mutate('create', { title: '未来提醒提前完成', scope: '普通用户从正常入口提前完成', targetMilestone, acceptanceCriteria, status: 'active' });
  const read = () => getMatterById(store, id).matter;
  const requirements = matterRequirements(read(), undefined, resolvePlan);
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
  return { file, dir, get store() { return store; }, mutate, report, result, read, restart() { store.close(); store = new Store(file); } };
}

async function ordinaryDelivery(t) {
  const f = await fixture(t, '更新生产', '入口可见；积分只计一次', false, () => undefined);
  const { verification, ...event } = f.result;
  const { matterId, requirementsRevision } = verification;
  assert.equal(verification.plan, undefined);
  assert.deepEqual(f.read().verificationScopes, [{ workRef, requirementsRevision }]);
  const text = '团队已按验收标准完成更新，请验收。\n' + event.text;
  return { f, event: { ...event, manualReview: [{ matterId, requirementsRevision }], text,
    officialReport: { workRef, reportRef, summary: text } } };
}

test('branch-write milestone authority does not replace the evidence required to accept a matter', async t => {
  const f = await fixture(t, '提交待审 PR');
  const authority = resolveChatDeliveryAuthority({}, { store: f.store, binding: { conversationId },
    requestedTagIds: ['matter:' + id], text: '请提交待审 PR' });
  assert.equal(authority.remoteWriteAuthorized, true);
  assert.equal(f.store.setting(PROJECTS_MATTERS_SETTING_ID).value.matters[0].status, 'active');
  const incomplete = { workRef, conversationId, kind: 'result', reportRef, text: '已推送代码，请验收。' };
  const result = f.report([incomplete]);
  assert.equal(result.actionType, 'clarify');
  assert.equal(result.verification, undefined);
  assert.equal(result.productionCheck, undefined);
});

test('an automated revision stays pinned on successor work after restart and work history eviction', async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const f = await fixture(t);
  const turn = { conversationId, user: '继续核对', contextTagIds: ['matter:' + id] };
  const extract = plan => new JarvisGateway({ store: f.store, config: { systemManagement: { businessPlan: plan } }, ctx: {} })
    .extractUserContext(turn);
  const requirements = matterRequirements(f.read());
  const changed = input => {
    const plan = businessPlan(input);
    plan.checks[0].role = '管理员';
    return plan;
  };
  const check = () => {
    for (const plan of [undefined, () => undefined, changed]) assert.throws(() => extract(plan), { status: 409 });
    assert.deepEqual(extract(businessPlan).requirements.plan, f.result.verification.plan);
  };
  // Import an older persisted record that only has the per-work receipt.
  const saved = f.store.setting('projects-matters');
  delete saved.value.matters[0].planDigests;
  f.store.save('projects-matters', saved.revision, saved.value);
  f.restart();
  check();
  await f.mutate('pause');
  check();
  await f.mutate('resume');
  const manual = requirementReceiptFor(requirements);
  for (let index = 0; index <= 20; index++) {
    const next = 'JW-next-' + index;
    extractAndApplyMatterUpdate(f.store, { kind: 'user', turn: { assistant: '已交办' }, conversationId,
      contextTags: [{ kind: 'matter', matterId: id }], gatewayReceipts: [{ operation: 'new', workRef: next, ...manual }] });
  }
  f.restart();
  assert.ok(!f.read().workRefs.includes(workRef));
  check();
  assert.throws(() => new JarvisGateway({ store: f.store, config: {}, ctx: {} })
    .extractUserContext({ ...turn, selectedWorkRef: 'JW-next-19' }), { status: 409 });
  const next = f.read().activeWorkRef, summary = f.result.text;
  const event = { kind: 'result', conversationId, materialMode: 'pull', text: summary, workRef: next, reportRef,
    officialReport: { workRef: next, reportRef, summary }, manualReview: [manual] };
  assert.equal(f.report([event], {}, { workRefs: [next] }).actionType, 'clarify');
  // A successor with an old-format receipt must not lose the revision's plan.
  const successor = 'JW-successor';
  extractAndApplyMatterUpdate(f.store, { kind: 'user', turn: { assistant: '已交办' }, conversationId,
    contextTags: [{ kind: 'matter', matterId: id }], gatewayReceipts: [{ operation: 'new', workRef: successor }] });
  f.restart();
  assert.equal(f.report([{ kind: 'result', conversationId, workRef: successor, reportRef, text: summary }],
    {}, { workRefs: [successor] }).actionType, 'clarify');
  await f.mutate('update', { acceptanceCriteria: '核对新入口' });
  assert.notEqual(extract(undefined).requirements.requirementsRevision, requirements.requirementsRevision);
});

test('the first automated plan received on append pins the revision even after an ordinary dispatch', async t => {
  const { f, event } = await ordinaryDelivery(t);
  const original = matterRequirements(f.read(), undefined, businessPlan);
  extractAndApplyMatterUpdate(f.store, { kind: 'user', turn: { assistant: '补充核对' }, conversationId,
    contextTags: [{ kind: 'matter', matterId: id }],
    gatewayReceipts: [{ operation: 'append', workRef, ...requirementReceiptFor(original) }] });
  f.restart();
  assert.equal(f.read().planDigests[original.requirementsRevision], requirementReceiptFor(original).planDigest);
  assert.throws(() => matterRequirements(f.read(), undefined, undefined, { dispatch: true }), { status: 409 });
  assert.deepEqual(matterRequirements(f.read(), undefined, businessPlan, { dispatch: true }), original);
  assert.equal(f.report([event]).actionType, 'clarify');
});

test('a notification cannot invent, replace, or suppress the official production check', async t => {
  const { notificationText } = await import('./dsh/gateway.mjs');
  const { f, event } = await ordinaryDelivery(t);
  for (const officialReport of [undefined, { ...event.officialReport, summary: '仅做了本地测试' },
    { ...event.officialReport, workRef: 'JW-other' }, { ...event.officialReport, reportRef: 'different' }]) {
    assert.equal(f.report([{ ...event, officialReport }]).actionType, 'clarify');
  }
  const shortened = { ...event, text: '测试失败，尚未部署。' };
  const notice = notificationText({ events: [shortened] });
  assert.ok(notice.includes(event.officialReport.summary));
  assert.ok(!notice.includes(shortened.text));
  const submitted = f.report([shortened], { status: 'attention', actionType: undefined, acceptanceChecks: undefined });
  assert.equal(submitted.actionType, 'accept');
  assert.deepEqual(submitted.productionCheck, { ...path, workRef, reportRef });
  assert.deepEqual(f.report([{ ...event, text: '生产实测 ' + JSON.stringify({ ...path, version: 'other' }) }]), submitted);
});

test('explicit non-production reports never qualify for ordinary production acceptance', async t => {
  const { f, event } = await ordinaryDelivery(t);
  for (const summary of ['尚未部署到生产。\n' + event.text, '未上线。\n' + event.text,
    ...[{ production: false }, { environment: 'staging' }, { environment: 'test' }, { deployed: false }]
      .map(patch => '生产实测 ' + JSON.stringify({ ...path, ...patch }))]) {
    const matter = f.report([{ ...event, text: summary, officialReport: { ...event.officialReport, summary } }]);
    assert.equal(matter.actionType, 'clarify', summary);
    assert.equal(matter.productionCheck, undefined);
  }
  assert.equal(f.report([event]).actionType, 'accept');
});

test('an ordinary production delivery survives replay and restart and waits for the user to confirm', async t => {
  const { JarvisGateway, notificationText } = await import('./dsh/gateway.mjs');
  const { GatewayLedger } = await import('../lib/jarvis-gateway.js');
  const { executeProjectTool, projectWriteToolName } = await import('./projects-matters.mjs');
  const { f, event } = await ordinaryDelivery(t);
  const ledger = new GatewayLedger(join(f.dir, 'gateway.sqlite'), { deploymentId: 'test', principalId: 'user' });
  t.after(() => ledger.close());
  const gateway = new JarvisGateway({ store: f.store, config: {}, ctx: { get: () => ({ ledger }) } });
  const result = { ...event, id: 'release', semanticKey: 'result:release', at: new Date().toISOString(), actionable: true };
  const pending = { ...result, manualReview: undefined, officialReport: undefined };
  ledger.receiveEvent(pending.id, pending, pending);
  ledger.receiveSnapshot(result);
  const delivery = ledger.reserve(conversationId, 1, 'session');
  assert.doesNotMatch(notificationText(delivery), /执行引擎|观察器|宿主|不能申报验收/);
  assert.deepEqual(delivery.events.map(item => item.manualReview), [event.manualReview]);
  gateway.project(delivery, directive({ status: 'attention', actionType: 'accept', acceptanceChecks: [path.observed] }));
  assert.ok(ledger.hasProjectedEvent(conversationId, workRef, 'result', result.text, result));
  assert.ok(!ledger.hasProjectedEvent(conversationId, workRef, 'result', pending.text, pending));
  const submitted = f.read();
  assert.equal(submitted.status, 'attention');
  assert.equal(submitted.actionType, 'accept');
  assert.equal(submitted.verification, undefined);
  assert.deepEqual(submitted.productionCheck, { ...path, workRef, reportRef });
  f.restart();
  assert.deepEqual(f.read(), submitted);
  assert.deepEqual(f.report([event]), submitted);
  const confirm = user => executeProjectTool(f.store, projectWriteToolName, { op: 'mark_done', matterId: id },
    { userTurn: { conversationId, user } });
  await assert.rejects(confirm('现在能验收了吗？'), { status: 403 });
  await confirm('验收通过');
  assert.equal(f.read().status, 'done');
});

test('a failure retires the ordinary report across restart until a new report arrives', async t => {
  const { f, event } = await ordinaryDelivery(t);
  assert.equal(f.report([event]).actionType, 'accept');
  assert.equal(f.report([{ ...event, kind: 'failure' }]).actionType, 'clarify');
  f.restart();
  assert.equal(f.report([event]).actionType, 'clarify');
  const next = { ...event, reportRef: 'c'.repeat(32), officialReport: { ...event.officialReport, reportRef: 'c'.repeat(32) } };
  assert.equal(f.report([next]).actionType, 'accept');
  assert.equal(f.read().productionCheck.reportRef, next.reportRef);
});

test('an ordinary production delivery still needs current evidence and cannot outlive a requirements edit', async t => {
  const { f, event } = await ordinaryDelivery(t);
  const rejected = events => {
    const matter = f.report(events);
    assert.equal(matter.actionType, 'clarify');
    assert.equal(matter.productionCheck, undefined);
    assert.equal(matter.verification, undefined);
  };
  for (const text of ['已上线，服务正常。', '生产实测 ' + JSON.stringify({ ...path, matterId: 'other' })]) {
    rejected([{ ...event, text, officialReport: { ...event.officialReport, summary: text } }]);
  }
  rejected([event, { ...event, kind: 'failure' }]);
  rejected([{ ...event, manualReview: [{ matterId: id, requirementsRevision: 'b'.repeat(64) }] }]);
  rejected([{ ...event, manualReview: [{ ...event.manualReview[0], matterId: 'other' }] }]);
  rejected([{ ...event, manualReview: undefined }]);
  assert.equal(f.report([event], {}, { turn: { assistant: '已上线，请亲自核对后验收。' } }).actionType, 'accept');
  await f.mutate('update', { acceptanceCriteria: '入口可见；刷新后核对' });
  f.restart();
  rejected([event]);
});

test('a manual review declaration cannot replace the automated plan pinned at dispatch', async t => {
  const { result, read, restart, report } = await fixture(t);
  const { verification: { matterId, requirementsRevision }, ...event } = result;
  assert.ok(read().verificationScopes[0].planDigest);
  const forged = { ...event, manualReview: [{ matterId, requirementsRevision }], text: '已上线，请验收。\n' + event.text,
    officialReport: { workRef, reportRef, summary: event.text } };
  restart();
  assert.equal(report([forged]).actionType, 'clarify');
  assert.equal(read().productionCheck, undefined);
  assert.equal(report([result]).actionType, 'accept');
});

test('a mixed production batch keeps separate evidence for automated and ordinary matters', async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const f = await fixture(t);
  const batch = 'JW-batch', otherId = 'other';
  const other = () => getMatterById(f.store, otherId).matter;
  await f.mutate('create', { id: otherId, title: '显示详情', targetMilestone: '更新生产', acceptanceCriteria: '详情可见', status: 'active' });
  const manual = requirementReceiptFor(matterRequirements(other()));
  const planned = requirementReceiptFor(matterRequirements(f.read(), undefined, businessPlan));
  const persisted = { conversationId, contextTagIds: [id, otherId].map(value => 'matter:' + value) };
  const gateway = plan => new JarvisGateway({ store: f.store, ctx: {}, config: { systemManagement: { businessPlan: plan } } });
  assert.throws(() => gateway(() => null).extractUserContext(persisted), { status: 409 });
  const context = gateway(item => item.matterId === id ? businessPlan(item) : undefined).extractUserContext(persisted);
  assert.deepEqual(context.requirementsBatch.map(requirementReceiptFor), [planned, manual]);
  extractAndApplyMatterUpdate(f.store, { kind: 'user', turn: { assistant: '已交办' }, conversationId,
    contextTags: [id, otherId].map(matterId => ({ kind: 'matter', matterId })),
    gatewayReceipts: [{ operation: 'new', workRef: batch, requirementScopes: [planned, manual] }] });
  const submit = (text, ref) => f.report([{ workRef: batch, conversationId, kind: 'result', reportRef: ref, materialMode: 'pull',
    text, officialReport: { workRef: batch, reportRef: ref, summary: text },
    manualReview: [manual], verifications: [{ ...f.result.verification, workRef: batch, reportRef: ref }] }], {}, { workRefs: [batch] });
  const first = '生产实测 ' + JSON.stringify({ ...path, matterId: id });
  assert.equal(submit(first, reportRef).actionType, 'accept');
  assert.equal(other().actionType, 'clarify');
  for (const detail of [{ ...path, matterId: otherId }, { ...path, evidence: 'trace/ledger.zip', matterId: otherId },
    { ...path, evidence: 'trace/not-labelled' }]) {
    const text = first + '\n生产实测 ' + JSON.stringify(detail);
    assert.equal(submit(text, reportRef).verification.matterId, id);
    assert.equal(other().actionType, 'clarify');
    assert.equal(other().productionCheck, undefined);
  }
  const details = { ...path, action: '查看详情', observed: '详情可见', evidence: 'trace/details' };
  const both = first + '\n生产实测 ' + JSON.stringify({ ...details, matterId: otherId });
  const latest = 'b'.repeat(32);
  assert.equal(submit(both, latest).verification.matterId, id);
  f.restart();
  assert.equal(submit(both, latest).verification.matterId, id);
  assert.equal(other().actionType, 'accept');
  assert.deepEqual(other().productionCheck, { ...details, workRef: batch, reportRef: latest });
  assert.equal(other().verification, undefined);
});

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

for (const status of ['attention', 'done']) test('automated rework requires a fresh plan and observations from ' + status, async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const f = await fixture(t);
  assert.equal(f.report([f.result]).actionType, 'accept');
  if (status === 'done') await f.mutate('accept_done');
  f.restart();
  assert.equal(f.read().status, status);
  const user = '退回修改：请再核对一次刷新后的结果';
  const turn = { conversationId, user, contextTagIds: ['matter:' + id], selectedWorkRef: workRef };
  const extract = (plan, input = turn) => new JarvisGateway({
    store: f.store, config: { systemManagement: { businessPlan: plan } }, ctx: {},
  }).extractUserContext(input).requirements;
  const old = f.result.verification;
  for (const plan of [undefined, () => undefined, () => old.plan]) {
    assert.throws(() => extract(plan), { status: 409 });
    assert.throws(() => extract(plan, { ...turn, selectedWorkRef: undefined }), { status: 409 });
  }
  const required = extract(businessPlan);
  const { requirementsRevision, plan } = required;
  assert.notEqual(requirementsRevision, old.requirementsRevision);
  assert.equal(plan.requirementsRevision, requirementsRevision);
  assert.equal(required.rework.requiresPlan, true);
  const next = 'JW-retest', nextReport = 'b'.repeat(32);
  const commit = (text, gatewayReceipts) => extractAndApplyMatterUpdate(f.store, {
    kind: 'user', userText: text, turn: { ...turn, user: text, assistant: '已收到' }, conversationId,
    contextTags: [{ kind: 'matter', matterId: id }], gatewayReceipts,
  });
  // Rework can be saved in a separate turn before the replacement order is submitted.
  if (status === 'done') {
    commit(user, []);
    f.restart();
    assert.equal(f.read().status, 'active');
    assert.equal(f.read().planDigests[requirementsRevision], undefined);
    assert.throws(() => extract(undefined), { status: 409 });
    assert.throws(() => extract(() => undefined), { status: 409 });
    assert.deepEqual(extract(businessPlan), required);
  }
  commit(status === 'done' ? '继续核对' : user, [
    { operation: 'new', workRef: next, predecessorWorkRef: workRef, ...requirementReceiptFor(required) },
  ]);
  f.restart();
  assert.equal(f.read().activeWorkRef, next);
  assert.deepEqual(matterRequirements(f.read(), undefined, businessPlan), required);
  const submit = verification => f.report([{ ...f.result, workRef: next, reportRef: nextReport, verification,
    text: '生产实测 ' + JSON.stringify({ ...path, evidence: verification.checks[0].evidence }) }], {}, { workRefs: [next] });
  const stale = { ...old, workRef: next, reportRef: nextReport };
  assert.equal(submit(stale).actionType, 'clarify');
  const checks = old.checks.map((check, index) => ({ ...check, jobId: 'retest-' + index,
    evidence: 'trace/retest-' + index, requestRef: 'new-request-' + index, responseRef: 'new-response-' + index }));
  const fresh = { ...stale, requirementsRevision, plan, checks };
  for (const field of ['jobId', 'evidence']) {
    const reused = structuredClone(fresh);
    reused.checks[0][field] = old.checks[0][field];
    assert.equal(submit(reused).actionType, 'clarify');
  }
  assert.equal(submit(fresh).actionType, 'accept');
  f.restart();
  assert.deepEqual(f.read().verification, fresh);
});

for (const status of ['attention', 'done']) test('interrupted rework keeps the authorized revision and retires the original evidence from ' + status, async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  for (const operation of ['new', 'append']) {
    const f = await fixture(t);
    assert.equal(f.report([f.result]).actionType, 'accept');
    if (status === 'done') await f.mutate('accept_done');
    const user = '退回修改：请重新检查入口';
    const turn = { id: 'rework-turn', user, conversationId, source: 'user', status: 'interrupted',
      selectedWorkRef: workRef, contextTagIds: ['matter:' + id], contextTags: [{ kind: 'matter', matterId: id }] };
    const gateway = new JarvisGateway({ store: f.store, ctx: {}, config: { systemManagement: { businessPlan } } });
    const { requirements } = gateway.extractUserContext(turn);
    const target = operation === 'new' ? 'JW-retest' : workRef;
    const receipt = { ...requirementReceiptFor(requirements), operation, workRef: target, status: 'queued',
      receivedAt: new Date().toISOString(), ...(operation === 'new' && { predecessorWorkRef: workRef }) };
    turn.gatewayReceipts = [receipt];
    f.store.addTurn(turn);
    f.restart();
    assert.equal(recoverMatterDispatch(f.store, f.store.turn(turn.id)), true, operation);
    f.restart();
    const reopened = f.read();
    assert.equal(reopened.status, 'active');
    assert.equal(reopened.doneAt, null);
    assert.equal(reopened.activeWorkRef, target);
    assert.equal(reopened.rework?.reason, '请重新检查入口');
    assert.deepEqual(reopened.retiredChecks, [{ workRef, reportRef }]);
    assert.deepEqual(matterRequirements(reopened, undefined, businessPlan), requirements);
    assert.equal(reopened.verification, undefined);
    assert.equal(reopened.productionCheck, undefined);
    const next = 'c'.repeat(32);
    const submit = checks => f.report([{ ...f.result, workRef: target, reportRef: next,
      text: '生产实测 ' + JSON.stringify({ ...path, evidence: checks[0].evidence }),
      verification: { ...f.result.verification, workRef: target, reportRef: next, checks,
        requirementsRevision: requirements.requirementsRevision, plan: requirements.plan } }], {}, { workRefs: [target] });
    assert.equal(submit(f.result.verification.checks).actionType, 'clarify');
    const fresh = f.result.verification.checks.map((check, i) => ({ ...check, jobId: 'retest-' + i, evidence: 'new-check-' + i }));
    const ready = submit(fresh);
    assert.equal(ready.actionType, 'accept');
    recoverMatterDispatch(f.store, f.store.turn(turn.id));
    assert.deepEqual(f.read(), ready);
  }
});

test('a recovered replacement without predecessor metadata must match the authorized rework revision', async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const { f, event } = await ordinaryDelivery(t);
  const original = f.report([event]);
  const user = '退回修改：请重新核对入口';
  const gateway = new JarvisGateway({ store: f.store, config: {}, ctx: {} });
  const { requirements } = gateway.extractUserContext({ conversationId, user, contextTagIds: ['matter:' + id] });
  const next = 'JW-retest';
  const receipt = { operation: 'new', workRef: next, status: 'queued', ...requirementReceiptFor(requirements) };
  const turn = { source: 'user', conversationId, user, status: 'interrupted', gatewayReceipts: [receipt] };
  recoverMatterDispatch(f.store, { ...turn, user: '退回修改：另一项要求', selectedWorkRef: workRef });
  assert.deepEqual(f.read(), original);
  recoverMatterDispatch(f.store, turn);
  assert.equal(f.read().activeWorkRef, next);
  assert.deepEqual(matterRequirements(f.read()), requirements);
  const text = event.text.replace(path.evidence, 'new-evidence');
  const updated = { ...event, workRef: next, manualReview: [requirementReceiptFor(requirements)],
    text, officialReport: { workRef: next, reportRef, summary: text } };
  assert.equal(f.report([updated], {}, { workRefs: [next] }).actionType, 'accept');
});

test('a single rework on a shared order preserves independent manual reviews and their evidence', async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const f = await fixture(t, '更新生产', '入口可见', false, () => undefined);
  const ids = [id, 'm-item-2', 'm-item-3'];
  const read = key => getMatterById(f.store, key).matter;
  for (const item of ids.slice(1)) await f.mutate('create', { id: item, title: '检查入口 ' + item,
    targetMilestone: '更新生产', acceptanceCriteria: '入口可见', status: 'active' });
  const batch = 'JW-batch001';
  const original = ids.map(item => requirementReceiptFor(matterRequirements(read(item))));
  extractAndApplyMatterUpdate(f.store, { kind: 'user', turn: { assistant: '已交办' }, conversationId,
    contextTags: ids.map(matterId => ({ kind: 'matter', matterId })),
    gatewayReceipts: [{ operation: 'new', workRef: batch, requirementScopes: original }] });
  const submit = (ref, rows, changed = []) => {
    const text = rows.map(({ matterId }) => '生产实测 ' + JSON.stringify({ ...path, matterId,
      evidence: (changed.includes(matterId) ? 'new-' : 'old-') + matterId })).join('\n');
    return f.report([{ kind: 'result', workRef: batch, conversationId, reportRef: ref, materialMode: 'pull',
      text, manualReview: rows, officialReport: { workRef: batch, reportRef: ref, summary: text } }], {}, { workRefs: [batch] });
  };
  submit(reportRef, original);
  for (const item of ids) assert.equal(read(item).actionType, 'accept');
  const peers = () => ids.slice(1).map(read);
  const saved = peers();
  const user = '退回修改：请重新检查第一个入口';
  const turn = { conversationId, user, selectedWorkRef: batch, contextTagIds: ['matter:' + id] };
  const gateway = new JarvisGateway({ store: f.store, ctx: {}, config: {} });
  const updated = requirementReceiptFor(gateway.extractUserContext(turn).requirements);
  extractAndApplyMatterUpdate(f.store, { kind: 'user', userText: user, conversationId, turn,
    contextTags: [{ kind: 'matter', matterId: id }], gatewayReceipts: [{ operation: 'append', workRef: batch, ...updated }] });
  f.restart();
  assert.equal(read(id).status, 'active');
  assert.deepEqual(peers(), saved);
  const rows = [updated, ...original.slice(1)];
  assert.equal(submit('b'.repeat(32), rows).actionType, 'clarify');
  assert.deepEqual(peers(), saved);
  assert.equal(submit('c'.repeat(32), [updated], [id]).actionType, 'accept');
  assert.deepEqual(peers(), saved);
  assert.equal(submit('d'.repeat(32), rows, [id]).actionType, 'accept');
  assert.deepEqual(peers(), saved);
  submit(reportRef, original);
  f.restart();
  assert.equal(read(id).productionCheck.reportRef, 'c'.repeat(32));
  assert.deepEqual(peers(), saved);
  submit('e'.repeat(32), rows, [id, ids[1]]);
  assert.equal(read(ids[1]).actionType, 'clarify');
  assert.deepEqual(read(ids[2]), saved[1]);
  // An explicit replacement order after acceptance must still select the
  // completed member, never an open sibling on the shared predecessor.
  await f.mutate('accept_done');
  const beforeReplacement = peers();
  const next = 'JW-retest';
  const required = new JarvisGateway({ store: f.store, ctx: {}, config: {} }).extractUserContext(turn).requirements;
  extractAndApplyMatterUpdate(f.store, { kind: 'user', userText: user, conversationId, turn,
    contextTags: [{ kind: 'matter', matterId: id }], gatewayReceipts: [
      { operation: 'new', workRef: next, predecessorWorkRef: batch, ...requirementReceiptFor(required) },
    ] });
  assert.equal(read(id).activeWorkRef, next);
  assert.deepEqual(matterRequirements(read(id)), required);
  assert.deepEqual(peers(), beforeReplacement);
});

test('ordinary non-production rework cannot be submitted again by replaying the returned report', async t => {
  for (const implicit of [false, true]) for (const identity of [{ reportRef }, { id: 'ordinary-result' }, {}]) {
    const f = await fixture(t, '方案设计', '能打开页面', true);
    const event = { kind: 'result', workRef, conversationId, text: '页面已完成，请验收。', ...identity };
    const submit = row => f.report([row], {}, implicit ? { turn: { assistant: '请验收。' } } : {});
    const pending = submit(event);
    assert.equal(pending.status, 'attention');
    assert.equal(implicit ? pending.manualAcceptanceWorkRef : pending.actionType, implicit ? workRef : 'accept');
    extractAndApplyMatterUpdate(f.store, { kind: 'user', conversationId, turn: { assistant: '已收到' },
      userText: '退回修改：请补上详情', contextTags: [{ kind: 'matter', matterId: id }] });
    f.restart();
    assert.equal(submit(event).status, 'active');
    assert.ok(pending.lastSubmission.reportRef);
    assert.deepEqual(f.read().retiredChecks, [{ workRef, reportRef: identity.reportRef ?? pending.lastSubmission.reportRef }]);
    const latest = submit({ ...event, reportRef: 'b'.repeat(32), text: '详情已完成，请验收。' });
    assert.equal(latest.status, 'attention');
    assert.equal(latest.lastSubmission.reportRef, 'b'.repeat(32));
    assert.deepEqual(submit(event), latest);
  }
});

test('an ordinary production rework still needs new evidence even if the delivery has a new report ID', async t => {
  const f = await fixture(t, '更新生产', '页面可见', true);
  const event = { kind: 'result', workRef, conversationId, text: f.result.text, reportRef };
  assert.equal(f.report([event]).actionType, 'accept');
  extractAndApplyMatterUpdate(f.store, { kind: 'user', conversationId, turn: { assistant: '已收到' },
    userText: '退回修改：请再次实测入口', contextTags: [{ kind: 'matter', matterId: id }] });
  f.restart();
  const next = { ...event, reportRef: 'b'.repeat(32) };
  assert.equal(f.report([next]).actionType, 'clarify');
  assert.equal(f.report([{ ...next, text: event.text.replace(path.evidence, 'new-evidence') }]).actionType, 'accept');
});

test('ordinary rework without an automated predecessor still allows a manual review', async t => {
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const { f, event } = await ordinaryDelivery(t);
  assert.equal(f.report([event]).actionType, 'accept');
  const { requirements } = new JarvisGateway({ store: f.store, config: {}, ctx: {} }).extractUserContext({
    conversationId, user: '退回修改：请核对新结果', contextTagIds: ['matter:' + id],
  });
  assert.equal(requirements.plan, undefined);
  assert.equal(requirements.rework.requiresPlan, undefined);
  assert.ok(requirements.rework.excluded.length);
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
  const { JarvisGateway } = await import('./dsh/gateway.mjs');
  const { store, read, result, report, restart } = await fixture(t);
  const original = matterRequirements(read());
  const scoped = matterRequirements(read(), undefined, businessPlan);
  const saved = read().verificationScopes;
  assert.deepEqual(saved, [{ workRef, requirementsRevision: original.requirementsRevision,
    planDigest: requirementReceiptFor(scoped).planDigest }]);
  for (const bad of [
    () => null,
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
  ]) {
    // Read-only lookups stay available. Dispatch must not turn a broken plan into an ordinary matter.
    assert.deepEqual(matterRequirements(read(), undefined, bad), original);
    const gateway = new JarvisGateway({ store, config: { systemManagement: { businessPlan: bad } }, ctx: {} });
    assert.throws(() => gateway.extractUserContext({ conversationId, contextTagIds: ['matter:' + id] }), { status: 409 });
  }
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
