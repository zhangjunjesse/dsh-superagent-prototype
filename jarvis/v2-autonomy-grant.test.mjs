import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { JarvisGateway } from './dsh/gateway.mjs';
import { JarvisRuntime } from './dsh/runtime.mjs';
import { mutateMatter, mutateProject, recordBackgroundAutonomyReceipt } from './projects-matters.mjs';
import { verifyHostAttestedConstraints } from './workspace-hub/material-grant-store.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sj-matter-grant-'));
  const file = join(root, 'daily.sqlite');
  const state = { store: new Store(file), restart() { state.store.close(); state.store = new Store(file); } };
  t.after(() => { state.store.close(); rmSync(root, { recursive: true, force: true }); });
  const { conversationId, generation } = state.store.initializeSessionBinding();
  const current = () => state.store.setting('projects-matters');
  const matter = id => current().value.matters.find(item => item.id === (id ?? 'alpha'));
  const change = (action, input = {}) => mutateMatter(state.store, { revision: current().revision, id: 'alpha', action, ...input });
  await mutateProject(state.store, { revision: 0, id: 'project', name: '验收', mode: 'sj', action: 'create' });
  for (const id of ['alpha', 'beta']) await change('create', { id, title: id, projectId: 'project',
    scope: '原方案', acceptanceCriteria: '原件核实', targetMilestone: '交互 Demo' });
  const { value, revision } = current();
  Object.assign(value.matters.find(item => item.id === 'alpha'), { workRefs: ['JW-initial'], activeWorkRef: 'JW-initial', conversationId });
  state.store.save('projects-matters', revision, value);
  function turn(id, overrides) {
    const message = { id, conversationId, generation, user: '开启自动推进', source: 'user', status: 'streaming',
      createdAt: new Date().toISOString(), contextTagIds: ['matter:alpha'], ...overrides };
    state.store.addTurn(message);
    return message;
  }
  function confirm(id, overrides) {
    const message = turn(id, overrides);
    state.store.updateTurn({ ...message, status: 'complete' });
    return state.store.autonomyGrant('alpha');
  }
  return Object.assign(state, { change, current, matter, confirm, turn });
}

test('an explicit, genuine human turn binds one grant and four spends across continuation, pause, restart and reopen', async t => {
  const f = await fixture(t);
  const original = f.confirm('author');
  assert.equal(original.remaining, 4);
  assert.equal(original.valid, true);
  assert.equal(f.store.consumeAutonomyGrant(original.grantId, 'one'), true);
  assert.equal(f.store.consumeAutonomyGrant(original.grantId, 'one'), true);
  assert.equal(f.store.autonomyGrant('alpha').remaining, 3);
  await f.change('pause');
  assert.equal(f.store.consumeAutonomyGrant(original.grantId), false);
  await f.change('resume');
  recordBackgroundAutonomyReceipt(f.store, { matterId: 'alpha', proof: { grantId: original.grantId, workRef: 'JW-initial', ordinal: 2 },
    receipt: { commandId: 'two', operation: 'new', workRef: 'JW-next', summary: '继续核实' } });
  assert.equal(f.matter().activeWorkRef, 'JW-next');
  assert.equal(f.store.consumeAutonomyGrant(original.grantId, 'two'), true);
  assert.equal(f.store.autonomyGrant('alpha').remaining, 2);
  await f.change('cancel');
  await f.change('reopen');
  f.restart();
  assert.deepEqual(f.store.autonomyGrant('alpha'), { ...original, remaining: 2 });
  assert.equal(f.store.consumeAutonomyGrant(original.grantId), true);
  assert.equal(f.store.consumeAutonomyGrant(original.grantId), true);
  assert.equal(f.store.consumeAutonomyGrant(original.grantId), false);
  assert.equal(f.matter().autoContinueCount, 4);
  assert.equal(f.store.grantAutonomy({ matterId: 'alpha', userMessageId: 'author' }).valid, false);
  const renewal = f.confirm('renewal');
  assert.notEqual(renewal.grantId, original.grantId);
  assert.equal(renewal.remaining, 4);
  assert.equal(f.store.consumeAutonomyGrant(original.grantId), false);
  assert.throws(() => f.store.grantAutonomy({ matterId: 'alpha', userMessageId: 'author' }), { status: 409 });
});

test('machine messages, unrelated turns, edited messages and changing scope cannot create or renew a grant', async t => {
  const f = await fixture(t);
  for (const [i, overrides] of [
    { source: 'gateway' }, { human: false }, { role: 'assistant' }, { autonomy: {} },
    { user: '如何开启自动推进？' }, { contextTagIds: ['matter:alpha', 'matter:beta'] },
    { selectedWorkRef: 'JW-foreign' }, { generation: 1 }, { conversationId: 'foreign' },
  ].entries()) {
    const id = 'denied-' + i;
    f.confirm(id, overrides);
    assert.throws(() => f.store.grantAutonomy({ matterId: 'alpha', userMessageId: id }), { status: 403 });
  }
  const edited = f.turn('edited', { user: '查询进度' });
  f.store.updateTurn({ ...edited, user: '自动推进', status: 'complete' });
  assert.throws(() => f.store.grantAutonomy({ matterId: 'alpha', userMessageId: edited.id }), { status: 409 });
  const stale = f.turn('stale');
  await f.change('update', { scope: '已变更范围' });
  f.store.updateTurn({ ...stale, status: 'complete' });
  assert.equal(f.store.autonomyGrant('alpha'), undefined);
  const grant = f.confirm('real');
  await f.change('update', { scope: '扩大范围' });
  await f.change('update', { scope: '已变更范围' });
  assert.equal(f.store.autonomyGrant('alpha').valid, false);
  assert.equal(f.store.consumeAutonomyGrant(grant.grantId), false);
});

test('gateway reserves exactly one step until a denial or a settled result, including an unknown response across restart', async t => {
  const f = await fixture(t);
  const { grantId } = f.confirm('author');
  const binding = f.store.sessionBinding();
  const { scopeHash } = f.matter().autonomyGrant;
  const reserve = (id, extras = {}) => {
    const origin = { source: 'background', userMessageId: id, conversationId: binding.conversationId,
      generation: binding.generation, sessionId: binding.dshSessionId, autonomy: { grantId, scopeHash,
        revision: f.current().revision, matterId: 'alpha', ordinal: 1, workRef: 'JW-initial' }, ...extras };
    return f.store.db.prepare('INSERT OR IGNORE INTO autonomy_pending VALUES (?,?,?)')
      .run('alpha', id, JSON.stringify({ origin })).changes;
  };
  const release = id => f.store.db.prepare('DELETE FROM autonomy_pending WHERE message_id=?').run(id);
  assert.equal(reserve('forged', { human: true }), 0);
  assert.equal(reserve('unknown'), 1);
  f.restart();
  assert.equal(f.store.autonomyGrant('alpha').remaining, 3);
  assert.equal(reserve('concurrent'), 0);
  assert.equal(f.store.consumeAutonomyGrant(grantId, 'wrong'), false);
  release('unknown');
  assert.equal(f.store.autonomyGrant('alpha').remaining, 4);
  assert.equal(reserve('accepted'), 1);
  f.store.atomic(() => {
    release('accepted');
    recordBackgroundAutonomyReceipt(f.store, { matterId: 'alpha', proof: { grantId, workRef: 'JW-initial', ordinal: 1 },
      receipt: { commandId: 'answer', operation: 'answer', workRef: 'JW-initial', summary: '已经核实' } });
  });
  assert.equal(f.store.autonomyGrant('alpha').remaining, 3);
  assert.equal(reserve('replayed-ordinal'), 0);
  assert.equal(f.matter().autoContinueCount, 1);
});

test('only a human turn can activate a bound gateway, then an unknown submission is recovered exactly once', async t => {
  const f = await fixture(t);
  const { conversationId, generation, dshSessionId: sessionId } = f.store.sessionBinding();
  const workRef = 'JW-initial', batchId = 'batch';
  const active = { kind: 'background', delivery: { batchId, conversationId, generation, sessionId, events: [{ workRef, kind: 'message' }] } };
  let calls = 0, resolutions = 0;
  const service = {
    submit: (_input, wire) => {
      assert.deepEqual(wire, origin);
      calls++;
      return { status: 'unavailable' };
    },
    resolveAutonomy: async wire => {
      assert.deepEqual(wire, origin);
      resolutions++;
      return { status: 'replayed', commandId: 'committed', workRef, receivedAt: new Date().toISOString() };
    },
  };
  const gateway = new JarvisGateway({ store: f.store, ctx: { get: () => service }, active,
    allowed: name => name === 'jarvis_work_submit', assertLease: lease => assert.equal(lease, 'lease') });
  const changed = await f.change('update', { involvement: 'auto' });
  assert.equal(changed.matters.find(item => item.id === 'alpha').autonomyGranted, false);
  assert.equal(gateway.canBackgroundAutonomy(), null);
  assert.equal(f.matter().autonomyGrant, undefined);
  const { grantId } = f.confirm('author');
  const { revision, matter } = gateway.canBackgroundAutonomy();
  const proof = { grantId, scopeHash: matter.autonomyGrant.scopeHash, matterId: matter.id, operation: 'append',
    workRef, revision, batchId, ordinal: 1 };
  const origin = { source: 'background', conversationId, generation, sessionId, autonomy: proof,
    userMessageId: 'matter-autonomy:alpha:batch', selectedWorkRef: workRef };
  const submit = extra => gateway.submitAutonomous(service, { operation: 'append', request: { summary: '继续检查' } },
    { ...origin, ...extra }, active, 'lease');
  for (const extra of [{ human: true }, { source: 'user' }, { selectedWorkRef: 'JW-other' },
    { userMessageId: 'author' }, { autonomy: { ...proof, grantId: 'grant-aaa' } }]) {
    assert.equal((await submit(extra)).status, 'denied');
  }
  assert.equal(calls, 0);
  assert.equal(f.store.autonomyGrant('alpha').remaining, 4);
  assert.equal((await submit()).status, 'unavailable');
  assert.equal((await submit()).status, 'denied');
  const { value } = f.store.db.prepare('SELECT value FROM autonomy_pending').get();
  assert.deepEqual(JSON.parse(value).origin, { ...origin, human: false });
  f.store.db.prepare("UPDATE autonomy_pending SET value=json_set(value,'$.origin.human',json('true'))").run();
  await gateway.recoverAutonomy();
  assert.equal(resolutions, 0);
  assert.equal(f.store.autonomyGrant('alpha').remaining, 3);
  f.store.db.prepare('UPDATE autonomy_pending SET value=?').run(value);
  assert.equal(await gateway.recoverAutonomy(), true);
  assert.equal(await gateway.recoverAutonomy(), false);
  assert.equal(calls, 1);
  assert.equal(resolutions, 1);
  assert.equal(f.store.autonomyGrant('alpha').remaining, 3);
  assert.equal(f.matter().autoContinueCount, 1);
});

test('a change in involvement forwards only the original completed user request for this session, revision and work', async t => {
  const f = await fixture(t);
  const workRef = 'JW-initial', sent = [];
  const service = {
    query: () => ({ workRef, status: 'running', canSubmit: true, targetToken: 'bound' }),
    submit: (input, origin) => sent.push({ input, origin }),
  };
  const gateway = new JarvisGateway({ store: f.store, ctx: { get: () => service }, allowed: () => true });
  const propagate = (id = 'confirmed') => gateway.propagateMatterAutonomy(f.matter(), workRef, f.current().revision, id);
  await f.change('update', { involvement: 'auto' });
  await propagate();
  assert.equal(sent.length, 0);
  const { dshSessionId } = f.store.sessionBinding();
  const grant = f.confirm('confirmed', { selectedWorkRef: workRef, dshSessionId });
  await propagate('other');
  assert.equal(sent.length, 0);
  const forward = turn => JarvisRuntime.prototype.propagateTurnAutonomy.call({ store: f.store, gateway, ctx: {} }, turn);
  const original = f.store.turn('confirmed');
  for (const extra of [{ source: 'gateway' }, { status: 'failed' }, { autonomyError: '授权已过期' },
    { gatewayReceipts: [{ workRef }] }]) await forward({ ...original, ...extra });
  assert.equal(sent.length, 0);
  await forward(original);
  assert.equal(sent.length, 1);
  const { input, origin } = sent[0];
  assert.equal(input.operation, 'append');
  assert.equal(input.request.quote, f.store.turn('confirmed').user);
  assert.equal(origin.userMessageId, 'confirmed');
  assert.equal(origin.source, 'user');
  assert.equal(origin.selectedWorkRef, workRef);
  assert.equal(origin.sessionId, dshSessionId);
  assert.equal(origin.at, f.store.turn('confirmed').createdAt);
  assert.deepEqual(f.store.autonomyGrant('alpha'), grant);
  const old = f.matter(), revision = f.current().revision;
  await f.change('update', { scope: '修改授权范围' });
  await gateway.propagateMatterAutonomy(old, workRef, revision, 'confirmed');
  await propagate();
  assert.equal(sent.length, 1);
});

test('a shared work retains both matter IDs after history trimming and cannot spend either grant', async t => {
  const f = await fixture(t);
  const { conversationId, generation } = f.store.sessionBinding(), workRef = 'JW-initial';
  const grant = f.confirm('original');
  const gateway = new JarvisGateway({ store: f.store, ctx: {}, allowed: () => true });
  const delivery = { conversationId, generation, events: [{ workRef }] };
  assert.equal(gateway.canBackgroundAutonomy(delivery).matter.id, 'alpha');
  for (const ref of [workRef, 'JW-current']) {
    const { value, revision } = f.current();
    Object.assign(value.matters.find(item => item.id === 'beta'), { workRefs: [ref], activeWorkRef: ref, conversationId });
    f.store.save('projects-matters', revision, value);
    assert.equal(gateway.canBackgroundAutonomy(delivery), null);
    const original = { conversationId, matterId: 'alpha', workRefs: [{ workRef }], gatewayReceipts: [{ workRef }] };
    const [turn] = gateway.viewTurns([original]);
    assert.equal(turn.matterId, 'alpha');
    assert.deepEqual(turn.matterIds, ['alpha', 'beta']);
    assert.deepEqual(turn.workRefs[0].matterIds, turn.matterIds);
    assert.deepEqual(turn.gatewayReceipts[0].matterIds, turn.matterIds);
    assert.equal(original.matterIds, undefined);
  }
  assert.deepEqual(f.store.autonomyGrant('alpha'), grant);
});

test('must_reuse follows the original signed request across reopen and split and cannot be removed by prose', async t => {
  const f = await fixture(t);
  const user = '必须复用原图';
  const origin = f.turn('original', { user });
  const asset = { instanceId: 'studio', ticketId: 'design', assignmentId: 'original',
    version: { path: 'original.svg', sha256: 'a'.repeat(64), size: 12, bundle: 'b'.repeat(64) } };
  const key = randomBytes(32);
  const input = { matterId: 'alpha', userMessageId: origin.id, must_reuse: [user] };
  assert.throws(() => f.store.attestHostAttestedConstraints({ ...input, must_reuse: ['编造的要求'] }), { status: 403 });
  await assert.rejects(f.store.materialConstraintsForWork('alpha', 'JW-initial', 1, key), { status: 409 });
  const rules = f.store.attestHostAttestedConstraints({ ...input, assets: [asset] });
  f.confirm('untrusted', { user: '取消所有原要求', source: 'gateway' });
  await f.change('cancel');
  await f.change('reopen');
  assert.deepEqual(f.store.inheritConstraints('alpha', 'beta'), rules);
  f.store.clear();
  f.restart();
  assert.deepEqual(f.store.constraintsForMatter('beta'), rules);
  const attestation = await f.store.materialConstraintsForWork('alpha', 'JW-initial', 1, key);
  assert.equal(verifyHostAttestedConstraints(key, attestation, { matterId: 'alpha', projectKey: 'project', workRef: 'JW-initial',
    requirementsRevision: 1, stage: 'dispatch', action: 'reuse', verifyAsset: item => item.version.sha256 === asset.version.sha256 }), true);
  assert.throws(() => f.store.db.prepare('DELETE FROM matter_constraints').run(), /原始要求/);
  assert.throws(() => f.store.db.prepare("UPDATE matter_constraints SET value='{}' WHERE matter_id='alpha'").run(), /原始要求/);
  f.store.db.prepare('UPDATE matter_attestation_key SET value=randomblob(32)').run();
  assert.throws(() => f.store.inheritConstraints('alpha'), { status: 409 });
});

test('one selected work records user restrictions without authorizing automatic continuation or a shared owner', async t => {
  const f = await fixture(t);
  const selected = { selectedWorkRef: 'JW-initial', contextTagIds: [], dshSessionId: f.store.sessionBinding().dshSessionId };
  f.turn('bound', { ...selected, user: '本次必须复用昨日的原件，请务必不要修改 assets/header。开启自动推进' });
  const rows = f.store.constraintsForMatter('alpha');
  assert.deepEqual(rows.map(rule => rule.kind), ['must_reuse', 'must_not_touch']);
  assert.equal(rows[0].value, '本次必须复用昨日的原件');
  assert.deepEqual(rows[1].paths, ['assets/header']);
  assert.throws(() => f.store.humanMatterTurn(f.matter(), 'bound'), { status: 403 });
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM matter_authorizations').get().n, 0);
  const { revision, value } = f.current();
  Object.assign(value.matters.find(m => m.id === 'beta'), { workRefs: ['JW-initial'], conversationId: f.matter().conversationId });
  f.store.save('projects-matters', revision, value);
  f.turn('shared', { ...selected, user: '必须复用另一张图片' });
  assert.deepEqual(f.store.constraintsForMatter('alpha'), rows);
  assert.deepEqual(f.store.constraintsForMatter('beta'), []);
});

test('the receiving gateway detects dropped, changed and cross-work constraints before invoking a worker', async t => {
  const { OrganizationGateway } = await import('./dsh/organization-gateway.mjs');
  const { materialDispatch } = await import('./dsh/matter-control.mjs');
  const f = await fixture(t), hostKey = randomBytes(32);
  const root = mkdtempSync(join(tmpdir(), 'material-dispatch-'));
  const { conversationId, generation, dshSessionId } = f.store.sessionBinding();
  const user = '不要修改 assets/core';
  const turn = f.turn('dispatch', { user });
  const origin = { userMessageId: turn.id, conversationId, generation, sessionId: dshSessionId,
    text: user, at: turn.createdAt, source: 'user', selectedWorkRef: 'JW-initial' };
  const sent = [];
  const bridge = new OrganizationGateway({ dataFile: join(root, 'gateway.sqlite'), binding: () => f.store.sessionBinding(),
    legacy: () => undefined, store: f.store, resolveMaterialConstraints: query => f.store.resolveMaterialConstraints(query, { hostKey }),
    manager: { gateway: async (_owner, frame) => {
      sent.push(frame);
      return { status: 'queued', workRef: 'JW-initial', commandId: 'control', receivedAt: turn.createdAt };
    } } });
  t.after(async () => { await bridge.close(); rmSync(root, { recursive: true, force: true }); });
  for (const ref of ['JW-initial', 'JW-other']) {
    bridge.rememberWork(ref, 'root', conversationId);
    bridge.db.prepare('INSERT INTO targets VALUES (?,?)').run('jt_' + ref, ref);
  }
  const signed = materialDispatch({ store: f.store, materialHostKey: hostKey }, bridge, 'append', origin);
  assert.equal(signed.constraintsRequired, true);
  assert.equal(signed.materialConstraints[0].constraintsRequired, true);
  const submit = (request, ref = 'JW-initial') => bridge.submit({ operation: 'append', targetToken: 'jt_' + ref,
    request: { quote: user, summary: user } }, request);
  const changed = structuredClone(signed);
  changed.materialConstraints[0].paths = [];
  for (const bad of [origin, changed, { ...signed, constraintsRequired: false }])
    assert.equal((await submit(bad)).status, 'denied');
  assert.equal((await submit(signed, 'JW-other')).status, 'denied');
  assert.equal(sent.length, 0);
  assert.equal((await submit(signed)).status, 'queued');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].origin, origin);
  f.restart();
  const query = { workRef: origin.selectedWorkRef, conversationId };
  assert.deepEqual(f.store.resolveMaterialConstraints(query, { hostKey }).constraints, signed.materialConstraints);
  assert.equal(f.store.resolveMaterialConstraints(query, { hostKey: randomBytes(32) }).status, 'unreadable');
});
