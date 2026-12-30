import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { key as evidenceKey } from '../lib/index.js';
import { Store } from './store.mjs';
import { materialDispatch, matterControlView, recordDerivedDeliverable, registerMatterControl } from './dsh/matter-control.mjs';
import { mutateMatter, mutateProject } from './projects-matters.mjs';
import { SharedTaskStore } from './workspace-hub/shared-task-store.mjs';
import { handleArtifactRequest } from './process-runtime/artifact-http.mjs';
import {
  MaterialGrantStore, signHostAttestedConstraints, verifyHostAttestedConstraints, signReuseProof,
} from './workspace-hub/material-grant-store.mjs';
import { OperationPermits } from './process-runtime/operation-permits.mjs';
import { LaunchLock } from './process-runtime/operation-changes.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
// Keep fixture paths in the same spelling as the worker's canonical workspace on macOS.
const temporaryRoot = fs.realpathSync.native(tmpdir());
const binding = { instanceId: 'department', ticketId: 'create', assignmentId: 'derived' };
const work = { matterId: 'matter', projectKey: 'project', workRef: 'work' };
const isBlocked = { code: 'MUST_REUSE', needsUser: true, status: 'blocked' };

function publish(root, binding, path, data, title) {
  const { instanceId, ticketId, assignmentId } = binding;
  const stateDir = join(root, instanceId), workspace = join(stateDir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'));
  db.exec('CREATE TABLE ticket(id TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO ticket VALUES(?,?)').run(ticketId, JSON.stringify({ id: ticketId, execution: { directory: workspace },
    assignments: [{ id: assignmentId, state: 'ended', report: { state: 'ready' } }] }));
  db.close();
  const version = { path, sha256: sha(data), size: Buffer.byteLength(data) };
  version.bundle = sha(JSON.stringify([version]));
  const folder = join(stateDir, 'task-artifact-versions', sha(ticketId), sha(assignmentId), version.sha256);
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), data, { mode: 0o400 });
  writeFileSync(join(stateDir, 'task-files.json'), JSON.stringify({ version: 1, tasks: {
    [ticketId]: { workspace, artifacts: [{ path }], versions: [{ path, version, assignmentId, title }],
      currentBundle: { assignmentId, bundle: version.bundle } },
  } }));
  return { ...binding, version };
}

async function reuseSetup(t) {
  const root = mkdtempSync(join(temporaryRoot, 'reuse-links-')), hostKey = randomBytes(32);
  const store = new Store(join(root, 'daily.sqlite'));
  const session = store.initializeSessionBinding();
  const current = () => store.setting('projects-matters');
  const scope = { matterId: 'page', projectKey: 'studio', workRef: 'JW-page' };
  const hub = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false, hostKey,
    resolveConstraints: query => store.resolveMaterialConstraints(query, { hostKey }) });
  t.after(() => { hub.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  await mutateProject(store, { action: 'create', id: 'studio', revision: 0, name: '首页', mode: 'sj' });
  for (const id of ['page', 'design']) {
    await mutateMatter(store, { id, projectId: 'studio', title: id, scope: '图片', targetMilestone: '交互 Demo',
      action: 'create', revision: current().revision, acceptanceCriteria: '可打开' });
    const { revision, value } = current();
    Object.assign(value.matters.find(m => m.id === id), { conversationId: session.conversationId,
      workRefs: ['JW-' + id], activeWorkRef: 'JW-' + id });
    store.save('projects-matters', revision, value);
  }
  hub.bindMaterialBrowser(store);
  hub.bindMaterialConsumer(({ receiver }) => receiver === binding.instanceId && { ...scope, canRead: true, authorityRevision: 1 });
  store.materialBinding = query => {
    const workRef = hub.materialWorkRef(query);
    return workRef && hub.materialScope(workRef);
  };
  const runtime = { store, allowed: () => true, materialHostKey: hostKey, openWorkspaceHub: () => hub,
    projectsMatters: () => ({ ...current().value, revision: current().revision }) };
  const instances = new Map();
  const handle = registerMatterControl(runtime, { system: { manager: { instances, materialGrants: hub.materialGrants } } });
  const source = (name, path, title, matterId = 'page', visibility = 'matter_lineage', bytes) => {
    const producer = { instanceId: name, ticketId: name, assignmentId: 'initial' };
    const stateDir = join(root, name);
    instances.set(name, { config: { stateDir, instanceId: name } });
    const asset = publish(root, producer, path, bytes ?? '<svg id="' + name + '"/>', title);
    hub.bindMaterialWork({ ...producer, workRef: 'JW-' + matterId });
    assert.deepEqual(hub.finalizeReportedArtifacts({ ...producer, stateDir, visibility }), [asset]);
    return asset;
  };
  const say = (id, user, attachments) => store.addTurn({ ...session, id, user, attachments, source: 'user',
    status: 'streaming', contextTagIds: ['matter:page'], createdAt: new Date().toISOString() });
  const rules = () => store.constraintsForMatter('page');
  const resolve = () => store.resolveMaterialConstraints(scope, { hostKey });
  const choices = async () => {
    const summary = matterControlView(runtime, runtime.projectsMatters()).matters.find(m => m.id === 'page').pendingReuse;
    if (!summary) return;
    assert.equal(summary[0].choices, undefined);
    const result = await handle('/api/matters/page/reuseChoices', { revision: current().revision }, () => {});
    assert.deepEqual(result.rules.map(rule => rule.ruleDigest), summary.map(rule => rule.ruleDigest));
    return result.rules;
  };
  return { root, instances, runtime, store, hub, session, scope, hostKey, say, source, rules, resolve, choices,
    confirm: (body, check = () => {}) => handle('/api/matters/page/confirmReuseAssets',
      { revision: current().revision, confirmed: true, ...body }, check) };
}

test('only authorized finalized originals match a path, title, attachment or unique shared project version', async t => {
  const f = await reuseSetup(t);
  f.source('private', 'private.svg', '独立插图', 'design');
  f.source('restricted', 'secret.svg', '内部原件', 'page', 'restricted_ops');
  const shared = f.source('team', 'team.svg', '团队底图', 'design', 'project_shared');
  const first = f.source('brand', 'brand.svg', '品牌标志');
  const second = f.source('cover', 'cover.svg', '封面插图');
  f.say('one', '修改首页时必须复用 brand.svg');
  f.say('two', '这个页面必须复用封面插图');
  f.say('three', '更新首页时务必沿用附件原稿', [first]);
  f.say('four', '设计必须复用团队底图');
  assert.deepEqual(f.rules().map(rule => rule.assets), [[first], [second], [first], [shared]]);
  assert.equal(f.resolve().status, 'ok');
  f.say('five', '本次必须复用 missing.svg');
  f.say('six', '必须复用附件', [{ ...first, version: { ...first.version, sha256: sha('fake') } }]);
  assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
  const choices = await f.choices();
  assert.equal(choices.length, 2);
  assert.deepEqual(choices[0].choices.map(row => row.path).sort(), ['brand.svg','cover.svg','team.svg']);
});

test('R7-01 modal filename stems and the files after them survive binding, signing and dispatch', async t => {
  const f = await reuseSetup(t);
  const names = ['logo.png', '是否需要.svg', '封面.png', '能否修改.png', '是否修改.svg', '可否替换.png'];
  const files = names.map((name, index) => f.source('original' + index, name));
  const turns = [
    ['必须复用 logo.png，是否需要.svg，封面.png', files.slice(0, 3)],
    ['不得修改 logo.png，是否需要.svg，封面.png', names.slice(0, 3)],
    ['必须复用 logo.png，能否修改.png，是否修改.svg', [files[0], files[3], files[4]]],
    ['不得修改 logo.png，可否替换.png，封面.png', [names[0], names[5], names[2]]],
    ['必须复用 logo.png，是否需要.svg吗', [files[0]]],
  ];
  for (const [i, [user, expected]] of turns.entries()) {
    const userMessageId = 'modal-' + i;
    f.say(userMessageId, user);
    const origin = { userMessageId, conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
    f.store.assertMaterialTurnRecorded(origin, new Set(['page']));
    const { materialConstraints } = materialDispatch(f.runtime, {}, 'append', origin);
    const entries = materialConstraints.filter(row => row.userMessageId === userMessageId);
    assert.equal(entries.length, 1, user);
    assert.deepEqual(entries[0].paths ?? entries[0].assets, expected, user);
    assert.deepEqual(materialConstraints, f.resolve().constraints);
  }
});

test('R8-03 mixed separators preserve complete file lists through binding, signing and dispatch', async t => {
  const f = await reuseSetup(t);
  const names = ['logo.png', '是否需要.svg', '封面.png', '可否修改.svg', '是否只读.svg', '能否只读.png'];
  const files = names.map((name, index) => f.source('original' + index, name));
  const turns = [
    ['必须复用 logo.png，是否需要.svg、封面.png', files.slice(0, 3)],
    ['不得修改 logo.png，是否需要.svg、封面.png', names.slice(0, 3)],
    ['必须复用 logo.png，是否需要.svg & 封面.png', files.slice(0, 3)],
    ['必须复用 logo.png，可否修改.svg 和 封面.png', [files[0], files[3], files[2]]],
    ['必须复用 logo.png，是否只读.svg，封面.png', [files[0], files[4], files[2]]],
    ['不得修改 logo.png；能否只读.png以及封面.png，能否只改 封面.png？', [names[0], names[5], names[2]]],
  ];
  for (const [i, [user, expected]] of turns.entries()) {
    const userMessageId = 'list-' + i;
    f.say(userMessageId, user);
    const origin = { userMessageId, conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
    f.store.assertMaterialTurnRecorded(origin, new Set(['page']));
    const { materialConstraints } = materialDispatch(f.runtime, {}, 'append', origin);
    const entries = materialConstraints.filter(row => row.userMessageId === userMessageId);
    assert.equal(entries.length, 1, user);
    assert.deepEqual(entries[0].paths ?? entries[0].assets, expected, user);
    assert.deepEqual(materialConstraints, f.resolve().constraints);
  }
});

function dispatchTurn(f, userMessageId) {
  return materialDispatch(f.runtime, {}, 'append', { userMessageId, conversationId: f.session.conversationId,
    selectedWorkRef: f.scope.workRef });
}

test('R14-01 and R14-11 the publication catalog distinguishes a filename confirmation from a new question', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png');
  f.say('reuse', '必须复用 logo.png 和 还得改封面.png吗？');
  f.say('protect', '不得修改 logo.png 和 我该选封面.png吗？');
  const before = dispatchTurn(f, 'protect').materialConstraints;
  assert.deepEqual(before.map(row => row.assets ?? row.paths), [[logo], ['logo.png']]);
  f.source('log', '更新日志.md', '说明', 'design', 'project_shared');
  for (const [i, question] of ['必须复用 logo.png、更新日志.md 吗？', '不得修改 logo.png 和 “更新日志.md” 吗？',
    '必须复用 logo.png 和 b.png 吗？'].entries()) {
    f.say('question-' + i, question);
    assert.deepEqual(dispatchTurn(f, 'question-' + i).materialConstraints, before);
  }
  assert.throws(() => f.store.attestHostAttestedConstraints({ matterId: 'page', userMessageId: 'question-0',
    must_reuse: ['必须复用 logo.png'], assets: [logo] }), { status: 403 });
  f.say('partial', '不得修改 logo.png，封面.png、更新日志.md 吗？');
  assert.deepEqual(dispatchTurn(f, 'partial').materialConstraints.at(-1).paths, ['logo.png']);
});

test('R14-02 an empty catalog cannot establish which spelling the user meant', async t => {
  const f = await reuseSetup(t);
  f.say('empty', '不得修改 logo.png，同时发布.png。');
  const clarification = { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' };
  assert.throws(() => dispatchTurn(f, 'empty'), clarification);
  assert.deepEqual(f.rules(), []);
  f.say('retry', '继续做');
  assert.throws(() => dispatchTurn(f, 'retry'), clarification);
  f.store.clear();
  f.source('shared', '同时发布.png', '完整文件名', 'design', 'project_shared');
  f.say('next', '继续做');
  assert.throws(() => dispatchTurn(f, 'next'), clarification);
  f.say('confirmed', '不得修改 logo.png、“同时发布.png”。');
  assert.deepEqual(dispatchTurn(f, 'confirmed').materialConstraints.map(rule => rule.paths),
    [['logo.png', '同时发布.png']]);
});

test('R13-01 and R13-09 modal questions keep a signed file while literal list confirmations sign nothing', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('logo', 'logo.png');
  f.source('cover', '封面.png');
  for (const [i, user] of ['必须复用 logo.png 和 “更新日志.md” 吗？', '不得修改 logo.png、封面.png吗？',
    '必须复用 logo.png 与 “新建封面.png” 吗？'].entries()) {
    f.say('confirmation-' + i, user);
    assert.deepEqual(f.rules(), []);
    assert.equal(dispatchTurn(f, 'confirmation-' + i).constraintsRequired, undefined);
  }
  f.say('original', '必须复用 logo.png 和 能换封面.png吗？');
  f.say('protected', '不得修改 logo.png & 还需要美化封面.png吗？');
  const rows = dispatchTurn(f, 'protected').materialConstraints;
  assert.deepEqual(rows.map(row => row.assets ?? row.paths), [[logo], ['logo.png']]);
  assert.deepEqual(f.resolve().constraints, rows);
});

test('R13-01 a known suffix of an unknown question tail cannot quietly remove the previous instruction', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    const f = await reuseSetup(t);
    const logo = f.source('logo', 'logo.png');
    f.source('cover', 'art/封面.png');
    f.source('named', '明天见封面.png');
    f.say('exact', verb + ' logo.png 和 明天见封面.png吗？');
    assert.equal(dispatchTurn(f, 'exact').constraintsRequired, undefined);
    f.say('unknown', verb + ' logo.png 和 晚些来封面.png吗？');
    // R15-01 classifies the long unmatched stem as a separate question.
    const rows = dispatchTurn(f, 'unknown').materialConstraints;
    assert.deepEqual(rows.map(row => row.assets ?? row.paths), [verb === '必须复用' ? [logo] : ['logo.png']]);
    f.say('continue', '继续做');
    assert.deepEqual(dispatchTurn(f, 'continue').materialConstraints, rows);
    f.say('restated', verb + ' “logo.png”。');
    assert.equal(dispatchTurn(f, 'restated').constraintsRequired, true);
  }
});

test('R15-01 and R15-08 the complete catalog name wins before a question is classified by its stem', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    const f = await reuseSetup(t);
    const logo = f.source('brand', 'logo.png');
    f.say('question', verb + ' logo.png 和 顺便上传封面.png吗？');
    const rows = dispatchTurn(f, 'question').materialConstraints;
    assert.deepEqual(rows.map(row => row.assets ?? row.paths), [verb === '必须复用' ? [logo] : ['logo.png']]);
    f.say('next', '继续做');
    assert.deepEqual(dispatchTurn(f, 'next').materialConstraints, rows);
    f.source('personal', '我的封面.png', '封面', 'design', 'project_shared');
    for (const [i, tail] of ['我的封面.png', '“我的封面.png”', '原图.png', 'b.png', '图片素材/b.png'].entries()) {
      f.say('literal-' + i, verb + ' logo.png、' + tail + ' 吗？');
      assert.deepEqual(dispatchTurn(f, 'literal-' + i).materialConstraints, rows);
    }
    f.store.clear();
    assert.deepEqual(f.resolve().constraints, rows);
  }
});

test('R13-02 a unique catalog spelling is persisted for protection, reuse, attestation and dispatch', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('logo', 'logo.png');
  for (const [index, [written, name]] of [
    ['同时发布.png', '同时发布.png'], ['另外一份.png', '另外一份.png'], ['以及附录.md', '以及附录.md'],
    ['并且报告.md', '报告.md'], ['而且图例.svg', '而且图例.svg'], ['和平.png', '和平.png'],
  ].entries()) {
    const original = f.source('asset-' + index, name, name, 'design', 'project_shared');
    for (const [kind, verb] of [['must_not_touch', '不得修改'], ['must_reuse', '必须复用']]) {
      const userMessageId = kind + index, value = verb + ' logo.png，' + written;
      f.say(userMessageId, value + '。');
      const inspect = rows => {
        const matching = rows.filter(row => row.userMessageId === userMessageId);
        assert.equal(matching.length, 1, value);
        const [rule] = matching;
        assert.equal(rule.kind, kind);
        assert.equal(rule.value, value);
        assert.deepEqual(rule.paths ?? rule.files, ['logo.png', name], value);
        if (kind === 'must_reuse') assert.deepEqual(rule.assets, [logo, original]);
      };
      inspect(f.rules());
      inspect(f.store.attestHostAttestedConstraints({ matterId: 'page', userMessageId,
        [kind]: [value], ...(kind === 'must_reuse' && { assets: [logo, original] }) }));
      inspect(dispatchTurn(f, userMessageId).materialConstraints);
      inspect(f.resolve().constraints);
    }
  }
});

test('R13-02 a populated catalog with neither spelling requires clarification except for an explicit 以及 list', async t => {
  for (const tail of ['，同时发布.png', '，另外一份.png', '和封面.png', '、复用说明.md']) {
    const f = await reuseSetup(t);
    f.source('logo', 'logo.png');
    f.say('explicit', '不得修改 logo.png，以及missing.png。');
    assert.deepEqual(dispatchTurn(f, 'explicit').materialConstraints[0].paths, ['logo.png', 'missing.png']);
    f.say('missing', '不得修改 logo.png' + tail);
    assert.throws(() => dispatchTurn(f, 'missing'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' }, tail);
    assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
  }
});

test('R13-02 and R13-10 a later catalog can invalidate a provisional spelling and an explicit correction replaces it', async t => {
  const f = await reuseSetup(t);
  f.say('empty', '不得修改 logo.png，以及发布.png。');
  const [before] = dispatchTurn(f, 'empty').materialConstraints;
  assert.deepEqual(before.paths, ['logo.png', '发布.png']);
  f.store.clear();
  f.source('shared', '以及发布.png', '完整文件名', 'design', 'project_shared');
  f.say('next', '继续做');
  assert.throws(() => dispatchTurn(f, 'next'), { status: 409 });
  f.say('confirmed', '不得修改 logo.png、“以及发布.png”。');
  const active = dispatchTurn(f, 'confirmed').materialConstraints;
  assert.deepEqual(active.map(rule => rule.paths), [['logo.png', '以及发布.png']]);
  assert.equal(f.store.db.prepare('SELECT superseded_by_message_id FROM matter_constraints WHERE digest=?')
    .get(before.digest).superseded_by_message_id, 'confirmed');
});

test('R13-03 a joined auxiliary binds the second original only when the name is unambiguous', async t => {
  for (const [join, verb] of [['并且', '要复用'], ['同时', '还要沿用']]) {
    const f = await reuseSetup(t);
    const cover = f.source('cover', '封面.png');
    f.say('initial', '不得修改 logo.png' + join + verb + '封面.png。');
    const first = dispatchTurn(f, 'initial').materialConstraints;
    assert.deepEqual(first.map(rule => rule.paths ?? rule.assets), [['logo.png'], [cover]]);
    f.source('literal', verb + '封面.png', '另一份', 'design', 'project_shared');
    f.say('next', '继续做');
    assert.throws(() => dispatchTurn(f, 'next'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
    f.say('explicit', '必须复用 “封面.png”。');
    assert.deepEqual(dispatchTurn(f, 'explicit').materialConstraints.map(rule => rule.paths ?? rule.assets),
      [['logo.png'], [cover]]);
  }
});

test('R13-03 a compact auxiliary cannot be confirmed using a third unrelated file', async t => {
  const f = await reuseSetup(t);
  f.source('cover', '封面.png');
  const literal = f.source('literal', '要复用封面.png');
  f.source('other', 'other.png');
  f.say('draft', '不得修改 logo.png并且要复用封面.png。');
  assert.throws(() => dispatchTurn(f, 'draft'), { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 });
  const [pending] = await f.choices();
  const confirm = (...names) => f.confirm({ ruleDigest: pending.ruleDigest,
    assetIds: names.map(name => pending.choices.find(row => row.path === name).assetId) });
  await assert.rejects(confirm('other.png'), { status: 409 });
  await assert.rejects(confirm('封面.png', '要复用封面.png'), { status: 409 });
  await confirm('要复用封面.png');
  const result = dispatchTurn(f, 'draft');
  assert.deepEqual(result.materialConstraints.flatMap(row => row.assets ?? []), [literal]);
  assert.deepEqual(result.materialConstraints.flatMap(row => row.paths ?? []), ['logo.png']);
});

test('R13-08 a stranded second file cannot be dropped by a later partial restatement', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), cover = f.source('cover', '封面.png');
  f.say('draft', '必须复用 logo.png，以及：\n封面.png。');
  assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
  f.say('partial', '必须复用 logo.png。');
  assert.throws(() => dispatchTurn(f, 'partial'), { status: 409 });
  f.say('complete', '必须复用 logo.png、封面.png。');
  const rows = dispatchTurn(f, 'complete').materialConstraints;
  assert.deepEqual(rows.map(row => row.assets), [[logo], [logo, cover]]);
});

test('R12-01 an independent question keeps the signed constraint on the preceding file', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png');
  f.source('cover', '封面.png');
  for (const [i, user] of [
    '必须复用 logo.png 和 如何优化封面.png？',
    '不得修改 logo.png & 怎么优化封面.png？',
    '不得修改 logo.png 和 怎样优化封面.png？',
    '必须复用 logo.png、为什么换封面.png和说明.md？',
    '必须复用 logo.png 与 换不换封面.png？',
  ].entries()) {
    const id = 'question-' + i;
    f.say(id, user);
    const envelope = dispatchTurn(f, id);
    assert.equal(envelope.constraintsRequired, true);
    const current = envelope.materialConstraints.filter(row => row.userMessageId === id);
    assert.deepEqual(current.map(row => row.assets ?? row.paths), [user.startsWith('不得') ? ['logo.png'] : [logo]], user);
    assert.deepEqual(envelope.materialConstraints, f.resolve().constraints);
  }
});

test('R12-02 literal prefixes after an enumeration bind the full filename in the publication catalog', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png');
  f.source('publish', '发布.png');
  f.source('extra', '一份.png');
  for (const [i, name] of ['同时发布.png', '另外一份.png', '同时.png', '以及.md', '并且发布.png', '而且发布.png'].entries()) {
    const asset = f.source('item-' + i, name, name, 'design', 'project_shared');
    for (const verb of ['必须复用', '不得修改']) {
      const id = verb + i;
      f.say(id, verb + ' logo.png、' + name + '。');
      const current = dispatchTurn(f, id).materialConstraints.filter(row => row.userMessageId === id);
      assert.deepEqual(current.map(row => row.assets ?? row.paths), [verb === '必须复用' ? [logo, asset] : ['logo.png', name]]);
    }
  }
});

test('R12-03 a joined reuse instruction signs the cover and protects the logo independently', async t => {
  const f = await reuseSetup(t);
  const cover = f.source('cover', '封面.png');
  for (const [i, phrase] of ['并且复用', '同时沿用', '并使用原有', '且保留原有'].entries()) {
    const id = 'both-' + i;
    f.say(id, '不得修改 logo.png' + phrase + '封面.png。');
    const current = dispatchTurn(f, id).materialConstraints.filter(row => row.userMessageId === id);
    assert.deepEqual(current.map(row => [row.kind, row.assets ?? row.paths]), [
      ['must_not_touch', ['logo.png']], ['must_reuse', [cover]],
    ]);
  }
});

test('R12-02 and R12-03 two published spellings require clarification on every continuation', async t => {
  for (const [user, full, short] of [
    ['不得修改 logo.png，同时发布.png。', '同时发布.png', '发布.png'],
    ['必须复用 logo.png，以及封面.png。', '以及封面.png', '封面.png'],
    ['不得修改 logo.png、复用说明.md', '复用说明.md', '说明.md'],
    ['不得修改 logo.png并且复用封面.png。', '复用封面.png', '封面.png'],
    ['不得修改 logo.png同时沿用封面.png。', '沿用封面.png', '封面.png'],
  ]) {
    const f = await reuseSetup(t);
    f.source('logo', 'logo.png');
    f.source('short', short);
    f.source('full', full);
    f.say('draft', user);
    f.say('next', '继续做');
    for (const id of ['draft', 'next'])
      assert.throws(() => dispatchTurn(f, id), { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 }, user);
  }
});

test('R12-06 extra punctuation after an unfinished join blocks dispatch even with a verified first file', async t => {
  for (const text of ['必须复用 logo.png，以及，', '必须复用 logo.png，以及；。', '不得修改 logo.png，以及；']) {
    const f = await reuseSetup(t);
    f.source('logo', 'logo.png');
    f.say('unfinished', text);
    assert.throws(() => dispatchTurn(f, 'unfinished'), { status: 409, message: /补全/ });
    f.say('retry', '开始');
    assert.equal(f.resolve().status, 'unreadable');
    assert.throws(() => dispatchTurn(f, 'retry'), { status: 409, message: /补全/ });
  }
});

test('R11-01 trailing questions with arbitrary verbs preserve the signed original, even before a list', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png');
  f.source('cover', '封面.png');
  f.source('notes', '说明.md');
  for (const [i, user] of [
    '必须复用 logo.png 和 能否优化封面.png？',
    '必须复用 logo.png & 能否仅更改说明.md？',
    '必须复用 logo.png 与 能否更新封面.png？',
    '必须复用 logo.png 和 能否优化封面.png、说明.md？',
    '必须复用 logo.png & 可否美化封面.png，说明.md，别的.md?',
    '必须复用 logo.png 以及 是否可以翻译说明.md和“封面！.png”？',
  ].entries()) {
    const id = 'tail-' + i;
    f.say(id, user);
    const envelope = dispatchTurn(f, id);
    assert.equal(envelope.constraintsRequired, true, user);
    const rows = envelope.materialConstraints.filter(row => row.userMessageId === id);
    assert.deepEqual(rows.map(row => [row.value, row.assets]), [['必须复用 logo.png', [logo]]], user);
    assert.deepEqual(envelope.materialConstraints, f.resolve().constraints);
  }
});

test('R11-02 explicit separators bind 和平.png even with 平.png available', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), peace = f.source('peace', '和平.png');
  f.source('short', '平.png');
  const cover = f.source('cover', '封面.png');
  for (const [i, [user, expected]] of [
    ['必须复用 logo.png、和平.png。', [logo, peace]],
    ['不得修改 logo.png、和平.png。', ['logo.png', '和平.png']],
    ['必须复用 logo.png，以及和平.png。', [logo, peace]],
    ['必须复用 logo.png和封面.png。', [logo, cover]],
    ['必须复用 logo.png和“和平.png”。', [logo, peace]],
  ].entries()) {
    const id = 'peace-' + i;
    f.say(id, user);
    const rows = dispatchTurn(f, id).materialConstraints.filter(row => row.userMessageId === id);
    assert.deepEqual(rows.map(row => row.paths ?? row.assets), [expected], user);
  }
});

test('R11-02 two catalog matches for an unspaced join require the owner to select the original', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), short = f.source('short', '平.png');
  const peace = f.source('peace', '和平.png', '和平', 'design', 'project_shared');
  const userMessageId = 'ambiguous', value = '必须复用 logo.png和平.png';
  f.say(userMessageId, value + '。');
  const clarification = { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 };
  assert.equal(f.rules()[0].assets, undefined);
  assert.equal(f.resolve().code, clarification.code);
  assert.throws(() => dispatchTurn(f, userMessageId), clarification);
  for (const assets of [undefined, [logo, short], [logo, peace]]) {
    assert.throws(() => f.store.attestHostAttestedConstraints({
      matterId: 'page', userMessageId, must_reuse: [value], assets,
    }), clarification);
  }
  const [pending] = await f.choices();
  const confirm = (...paths) => f.confirm({ ruleDigest: pending.ruleDigest,
    assetIds: paths.map(path => pending.choices.find(row => row.path === path).assetId) });
  await assert.rejects(confirm('和平.png'), clarification);
  await confirm('logo.png', '和平.png');
  const envelope = dispatchTurn(f, userMessageId);
  assert.equal(envelope.constraintsRequired, true);
  assert.deepEqual(envelope.materialConstraints.flatMap(row => row.assets ?? []), [logo, peace]);
  assert.deepEqual(envelope.materialConstraints, f.resolve().constraints);
  f.say('ambiguous-protection', '不得修改 logo.png和平.png。');
  assert.throws(() => dispatchTurn(f, 'ambiguous-protection'), clarification);
});

test('R11-02 dispatch rechecks a newly ambiguous path within the authorized catalog', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('logo', 'logo.png'), short = f.source('name', '平.png');
  f.source('private', '和平.png', '另一事项', 'design');
  f.say('before', '必须复用 logo.png和平.png');
  assert.deepEqual(dispatchTurn(f, 'before').materialConstraints[0].assets, [logo, short]);
  f.source('late', '和平.png', '新增共享原件', 'design', 'project_shared');
  assert.throws(() => dispatchTurn(f, 'before'), { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 });
});

test('R11-03 and R11-05 chained instructions sign separately and unfinished instructions cannot dispatch', async t => {
  const f = await reuseSetup(t);
  const cover = f.source('cover', '封面.png');
  f.source('logo', 'logo.png');
  for (const join of ['并且', '同时', '另外', '而且', '并', '且']) {
    const user = '不得修改 logo.png' + join + '必须复用封面.png。';
    f.say(join, user);
    const rows = dispatchTurn(f, join).materialConstraints.filter(row => row.userMessageId === join);
    assert.deepEqual(rows.map(row => [row.kind, row.paths ?? row.assets]), [
      ['must_not_touch', ['logo.png']], ['must_reuse', [cover]],
    ], user);
  }
  for (const [i, user] of ['不得修改 logo.png直接必须复用封面.png。', '必须复用 logo.png，以及。', '不得修改 logo.png，以及'].entries()) {
    const id = 'unfinished-' + i;
    f.say(id, user);
    assert.throws(() => dispatchTurn(f, id), { status: 409 }, user);
  }
});

test('R15-03 a newly published question tail cannot hide a signed compact instruction', async t => {
  const f = await reuseSetup(t);
  f.source('logo', 'logo.png');
  f.source('short', '平.png');
  f.say('draft', '不得修改 logo.png和平.png 和 顺便上传封面.png吗？');
  assert.deepEqual(dispatchTurn(f, 'draft').materialConstraints[0].paths, ['logo.png', '平.png']);
  f.store.clear();
  f.source('tail', '顺便上传封面.png', '附件', 'design', 'project_shared');
  f.source('peace', '和平.png', '新图片', 'design', 'project_shared');
  f.say('next', '继续做');
  assert.throws(() => dispatchTurn(f, 'next'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  f.say('repair', '不得修改 “logo.png”、“和平.png”。');
  assert.deepEqual(dispatchTurn(f, 'repair').materialConstraints.map(rule => rule.paths), [['logo.png', '和平.png']]);
});

test('R15-03 upgrading a resolved draft without a guessed path still checks its active sibling', async t => {
  const f = await reuseSetup(t);
  for (const [i, name] of ['logo.png', '平.png', '和平.png', 'a.png', 'b.png'].entries()) f.source('item' + i, name);
  f.say('draft', '不得修改 logo.png和平.png。不得修改 a.png和b.png。');
  assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
  assert.deepEqual(f.rules().map(row => row.paths), [['a.png', 'b.png']]);
  f.say('repair', '不得修改 “logo.png”、“和平.png”。');
  const rows = dispatchTurn(f, 'repair').materialConstraints;
  f.store.clear();
  f.store.db.exec('DROP TABLE material_rule_replacements');
  const reader = new Store(join(f.root, 'daily.sqlite'));
  try {
    reader.materialSources = f.store.materialSources;
    assert.deepEqual(reader.resolveMaterialConstraints(f.scope, { hostKey: f.hostKey }).constraints, rows);
    f.source('late', '和b.png', '新图片', 'design', 'project_shared');
    assert.throws(() => reader.assertOriginalsBound('page'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  } finally { reader.close(); }
});

test('R15-03 successive catalog changes reopen only the remaining compact rule on a pinned work item', async t => {
  for (const verb of ['必须复用', '不得修改']) {
    await t.test(verb, async child => {
      const f = await reuseSetup(child);
      const logo = f.source('logo', 'logo.png'), a = f.source('a', 'a.png');
      f.source('short', '平.png');
      f.source('b', 'b.png');
      f.say('compact', verb + ' logo.png和平.png。' + verb + ' a.png和b.png。');
      const [first, second] = dispatchTurn(f, 'compact').materialConstraints;
      const audit = f.store.db.prepare('SELECT * FROM matter_constraints WHERE digest=?');
      const dispatch = f.store.db.prepare('SELECT * FROM material_dispatches WHERE work_ref=?');
      const pin = dispatch.get(f.scope.workRef);
      assert.deepEqual(JSON.parse(pin.digests), [first.digest, second.digest]);
      const firstRow = audit.get(first.digest), secondRow = audit.get(second.digest);
      const clarification = { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' };

      const peace = f.source('peace', '和平.png', '新图片', 'design', 'project_shared');
      f.say('check-one', '继续做');
      assert.throws(() => dispatchTurn(f, 'check-one'), clarification);
      f.say('repair-one', verb + ' “logo.png”、“和平.png”。');
      const repaired = dispatchTurn(f, 'repair-one').materialConstraints;
      assert.deepEqual(repaired.find(row => row.digest === second.digest), second);
      assert.throws(() => f.store.db.prepare(
        "UPDATE matter_constraints SET superseded_by_message_id='repair-one' WHERE digest=?").run(second.digest));
      assert.deepEqual(audit.get(second.digest), secondRow);
      const corrected = repaired.find(row => row.userMessageId === 'repair-one');
      assert.deepEqual(corrected.assets ?? corrected.paths, verb === '必须复用' ? [logo, peace] : ['logo.png', '和平.png']);
      f.store.clear();
      assert.deepEqual(f.resolve().constraints, repaired);

      const full = f.source('full', '和b.png', '另一份', 'design', 'project_shared');
      f.say('check-two', '继续做');
      assert.throws(() => dispatchTurn(f, 'check-two'), clarification);
      const block = f.store.db.prepare("SELECT * FROM material_turn_blocks WHERE user_message_id='compact'").get();
      assert.equal(block.reason_code, 'ambiguous');
      assert.equal(block.resolved_by_message_id, null);
      assert.equal(f.resolve().code, clarification.code);
      f.store.clear();
      assert.throws(() => f.store.assertOriginalsBound('page'), clarification);
      f.say('repair-two', verb + ' “a.png”、“和b.png”。');
      const final = dispatchTurn(f, 'repair-two').materialConstraints;
      assert.equal(final.length, 2);
      assert.deepEqual(final.find(row => row.digest === corrected.digest), corrected);
      const other = final.find(row => row.userMessageId === 'repair-two');
      assert.deepEqual(other.assets ?? other.paths, verb === '必须复用' ? [a, full] : ['a.png', '和b.png']);
      assert.deepEqual({ ...audit.get(first.digest) }, { ...firstRow, superseded_by_message_id: 'repair-one' });
      assert.deepEqual({ ...audit.get(second.digest) }, { ...secondRow, superseded_by_message_id: 'repair-two' });
      assert.deepEqual(dispatch.get(f.scope.workRef), pin);
      f.store.clear();
      f.say('again', '继续做');
      assert.deepEqual(dispatchTurn(f, 'again').materialConstraints, final);
      assert.deepEqual(f.resolve().constraints, final);
    });
  }
});

test('R15-09 quoted corrections can distinguish a protected filename from a second reuse directive', async t => {
  for (const prefix of ['要复用', '记得复用']) {
    for (const literal of [true, false]) {
      const filename = prefix + '封面.png';
      await t.test(filename + (literal ? ' as a filename' : ' as an instruction'), async child => {
        const f = await reuseSetup(child);
        f.source('logo', 'logo.png');
        const cover = f.source('cover', '封面.png');
        f.source('literal', filename);
        f.say('draft', '不得修改 logo.png、' + filename + '。');
        assert.throws(() => dispatchTurn(f, 'draft'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
        f.say('repair', literal ? '不得修改 “logo.png”、“' + filename + '”。' : '必须复用 “封面.png”。');
        const rows = dispatchTurn(f, 'repair').materialConstraints;
        assert.deepEqual(rows.map(row => [row.kind, ...(row.paths ?? row.assets)]), literal
          ? [['must_not_touch', 'logo.png', filename]]
          : [['must_not_touch', 'logo.png'], ['must_reuse', cover]]);
        assert.equal(await f.choices(), undefined);
        f.say('again', '继续做');
        assert.deepEqual(dispatchTurn(f, 'again').materialConstraints, rows);
        f.store.clear();
        const reader = new Store(join(f.root, 'daily.sqlite'));
        try {
          reader.materialSources = f.store.materialSources;
          assert.deepEqual(reader.resolveMaterialConstraints(f.scope, { hostKey: f.hostKey }).constraints, rows);
        } finally { reader.close(); }
      });
    }
  }
});

test('R15-09 a correction must pair the requested action with its matching interpretation of the name', async t => {
  for (const user of ['不得修改 “logo.png”、“封面.png”。', '必须复用 “要复用封面.png”。']) {
    const f = await reuseSetup(t);
    f.source('logo', 'logo.png');
    f.source('cover', '封面.png');
    f.source('literal', '要复用封面.png');
    f.say('draft', '不得修改 logo.png、要复用封面.png。');
    const clarification = { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' };
    assert.throws(() => dispatchTurn(f, 'draft'), clarification);
    f.say('other', user);
    assert.throws(() => dispatchTurn(f, 'other'), clarification, user);
    f.say('repeat', '继续做');
    assert.throws(() => dispatchTurn(f, 'repeat'), clarification, user);
  }
});

test('R14-04 choosing an original keeps every other compact join under review after chat cleanup', async t => {
  for (const verb of ['不得修改', '必须复用']) {
    const compact = verb + ' logo.png和平.png。';
    for (const user of ['必须复用原图。' + compact, compact + '必须复用原图。']) {
      await t.test(user, async child => {
        const f = await reuseSetup(child);
        const a = f.source('chosen', 'a.png');
        f.source('brand', 'logo.png');
        f.source('short', '平.png');
        f.say('draft', user);
        const joined = f.store.db.prepare("SELECT raw_text,turn_seq FROM material_turn_joins WHERE user_message_id='draft'");
        const { seq } = f.store.db.prepare("SELECT seq FROM turns WHERE id='draft'").get();
        assert.deepEqual({ ...joined.get() }, { raw_text: user, turn_seq: seq });
        assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
        const [pending] = await f.choices();
        await f.confirm({ ruleDigest: pending.ruleDigest,
          assetIds: [pending.choices.find(row => row.path === 'a.png').assetId] });
        const rows = dispatchTurn(f, 'draft').materialConstraints;
        assert.deepEqual(rows.find(row => row.ownerSelected).assets, [a]);
        assert.equal(rows.some(row => row.kind === (verb === '不得修改' ? 'must_not_touch' : 'must_reuse') && row.value.includes('logo.png')), true);
        f.store.clear();
        assert.deepEqual(f.resolve().constraints, rows);
        f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
        f.say('next', '继续做');
        assert.throws(() => dispatchTurn(f, 'next'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
        assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
      });
    }
  }
});

test('R14-04 another ambiguous clause remains blocked when the owner confirms only the image', async t => {
  const f = await reuseSetup(t);
  f.source('chosen', 'a.png');
  f.source('brand', 'logo.png');
  f.source('short', '平.png');
  f.say('draft', '必须复用原图。不得修改 logo.png和平.png。');
  const [pending] = await f.choices();
  f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
  await f.confirm({ ruleDigest: pending.ruleDigest, assetIds: [pending.choices.find(row => row.path === 'a.png').assetId] });
  const blocked = f.store.db.prepare("SELECT * FROM material_turn_blocks WHERE user_message_id='draft'").get();
  assert.equal(blocked.reason_code, 'ambiguous');
  assert.equal(blocked.resolved_by_message_id, null);
  f.say('next', '继续做');
  assert.throws(() => dispatchTurn(f, 'next'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
});

test('R14-04 a selection after clearing chat still checks the other rule against the latest catalog', async t => {
  const f = await reuseSetup(t);
  f.source('chosen', 'a.png');
  f.source('logo', 'logo.png');
  f.source('short', '平.png');
  f.say('draft', '必须复用 logo.png和平.png。必须复用原图。');
  const [pending] = await f.choices();
  f.store.clear();
  f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
  await f.confirm({ ruleDigest: pending.ruleDigest, assetIds: [pending.choices.find(row => row.path === 'a.png').assetId] });
  f.say('again', '继续做');
  assert.throws(() => dispatchTurn(f, 'again'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  f.say('repair', '必须复用 “logo.png”、“和平.png”。');
  assert.deepEqual(dispatchTurn(f, 'repair').materialConstraints.flatMap(row => row.assets ?? [])
    .map(asset => asset.version.path), ['a.png', 'logo.png', '和平.png']);
});

test('R14-08 restating one ambiguous join preserves other signed joins and all unaffected original versions', async t => {
  for (const repeat of [false, true]) {
    await t.test(repeat ? 'repeat the other rule' : 'repair only the disputed rule', async child => {
      const f = await reuseSetup(child);
      const logo = f.source('logo', 'logo.png'), short = f.source('short', '平.png');
      const a = f.source('first', 'a.png'), b = f.source('second', 'b.png');
      f.say('compact', '必须复用 logo.png和平.png。必须复用 a.png和b.png。');
      const [draft, signed] = dispatchTurn(f, 'compact').materialConstraints;
      assert.deepEqual(draft.assets, [logo, short]);
      assert.deepEqual(signed.assets, [a, b]);
      const audit = f.store.db.prepare('SELECT * FROM matter_constraints WHERE digest=?');
      const original = audit.get(signed.digest);
      const peace = f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
      for (const asset of [logo, a, b]) {
        const next = f.source('new-' + asset.instanceId, asset.version.path, '新版', 'design', 'project_shared');
        assert.notEqual(next.version.sha256, asset.version.sha256);
      }
      f.say('next', '继续做');
      assert.throws(() => dispatchTurn(f, 'next'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      f.say('repair', '必须复用 “logo.png”、“和平.png”。' + (repeat ? '必须复用 a.png和b.png。' : ''));
      const repaired = dispatchTurn(f, 'repair').materialConstraints;
      assert.deepEqual(audit.get(signed.digest), original);
      assert.deepEqual(repaired.find(row => row.digest === signed.digest), signed);
      assert.equal(audit.get(draft.digest).superseded_by_message_id, 'repair');
      const pins = repaired.flatMap(row => row.assets);
      const expected = [logo, peace, a, b];
      assert.deepEqual(new Set(pins.map(asset => asset.version.path)), new Set(expected.map(asset => asset.version.path)));
      for (const pin of pins) assert.deepEqual(pin, expected.find(asset => asset.version.path === pin.version.path));
      f.store.clear();
      assert.deepEqual(f.resolve().constraints, repaired);
    });
  }
});

test('R14-08 correcting one compact name cannot replace a different pin in the same list', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('logo', 'logo.png'), b = f.source('b', 'b.png');
  f.source('short', '平.png');
  f.say('draft', '必须复用 logo.png和平.png和b.png。');
  const [draft] = dispatchTurn(f, 'draft').materialConstraints;
  assert.deepEqual(draft.assets.map(asset => asset.version.path), ['logo.png', '平.png', 'b.png']);
  const peace = f.source('full', '和平.png', '新图片', 'design', 'project_shared');
  f.source('latest', 'b.png', '另一份', 'design', 'project_shared');
  f.say('partial', '必须复用 “logo.png”、“和平.png”。');
  assert.throws(() => dispatchTurn(f, 'partial'), { status: 409 });
  f.say('correct', '必须复用 “logo.png”、“和平.png”、“b.png”。');
  const repaired = dispatchTurn(f, 'correct').materialConstraints;
  assert.deepEqual(repaired.at(-1).assets, [logo, peace, b]);
  assert.ok(!repaired.some(row => row.digest === draft.digest));
});

test('R14-09 a legacy join recovers its wording from signed requirements after chat cleanup', async t => {
  for (const reopen of [true, false]) {
    await t.test(reopen ? 'on startup' : 'on dispatch', async child => {
      const f = await reuseSetup(child);
      f.source('brand', 'logo.png');
      f.source('short', '平.png');
      f.say('old', '不得修改 logo.png和平.png。');
      const before = dispatchTurn(f, 'old').materialConstraints;
      f.store.clear();
      f.store.db.exec("UPDATE material_turn_joins SET raw_text='',turn_seq=0 WHERE user_message_id='old'");
      const saved = f.store.db.prepare("SELECT raw_text FROM material_turn_joins WHERE user_message_id='old'");
      if (reopen) {
        const reader = new Store(join(f.root, 'daily.sqlite'));
        try { assert.match(saved.get().raw_text, /logo\.png和平\.png/u); }
        finally { reader.close(); }
      }
      assert.deepEqual(f.resolve().constraints, before);
      f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
      f.say('next', '继续做');
      assert.throws(() => dispatchTurn(f, 'next'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      f.say('repair', '不得修改 “logo.png”、“和平.png”。');
      const repaired = dispatchTurn(f, 'repair').materialConstraints;
      assert.deepEqual(repaired.map(row => row.paths), [['logo.png', '和平.png']]);
      assert.deepEqual(f.resolve().constraints, repaired);
    });
  }
});

test('R14-09 an empty legacy join blocks continuation until an explicit replacement or original selection', async t => {
  for (const confirm of [false, true]) {
    await t.test(confirm ? 'owner selection' : 'complete replacement', async child => {
      const f = await reuseSetup(child);
      const a = f.source('chosen', 'a.png');
      const matter = f.runtime.projectsMatters().matters.find(row => row.id === 'page');
      f.store.clear();
      f.store.db.prepare(`INSERT INTO material_turn_joins
        (conversation_id,matter_id,matter_created_at,user_message_id) VALUES (?,?,?,?)`)
        .run(f.session.conversationId, matter.id, matter.createdAt, 'lost');
      const block = f.store.db.prepare("SELECT * FROM material_turn_blocks WHERE user_message_id='lost'");
      f.say('next', '继续做');
      assert.throws(() => dispatchTurn(f, 'next'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      assert.equal(block.get().reason_code, 'ambiguous');
      assert.equal(block.get().raw_text, '');
      assert.equal(block.get().resolved_by_message_id, null);
      f.say('repair', confirm ? '必须复用原图。' : '必须复用 a.png。');
      if (confirm) {
        assert.throws(() => dispatchTurn(f, 'repair'), { status: 409 });
        const [pending] = await f.choices();
        await f.confirm({ ruleDigest: pending.ruleDigest, assetIds: [pending.choices.find(row => row.path === 'a.png').assetId] });
      }
      const repaired = dispatchTurn(f, 'repair').materialConstraints;
      assert.deepEqual(repaired.flatMap(row => row.assets ?? []), [a]);
      if (confirm) assert.deepEqual(repaired.find(row => row.ownerSelected).assets, [a]);
      assert.equal(block.get().resolved_by_message_id, 'repair');
      f.store.clear();
      f.say('again', '继续做');
      assert.deepEqual(dispatchTurn(f, 'again').materialConstraints, repaired);
    });
  }
});

test('R13-04 compact names remain subject to catalog changes after clearing the chat', async t => {
  for (const verb of ['不得修改', '必须复用']) {
    await t.test(verb, async child => {
      const f = await reuseSetup(child);
      f.source('brand', 'logo.png');
      f.source('short', '平.png');
      const user = verb + ' logo.png和平.png。';
      f.say('compact', user);
      const before = dispatchTurn(f, 'compact').materialConstraints;
      const { seq } = f.store.db.prepare("SELECT seq FROM turns WHERE id='compact'").get();
      f.store.clear();
      assert.equal(f.store.turn('compact'), null);
      assert.deepEqual(f.resolve().constraints, before);
      f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
      f.say('resume', '继续做');
      assert.throws(() => dispatchTurn(f, 'resume'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
      const saved = f.store.db.prepare("SELECT * FROM material_turn_joins WHERE user_message_id='compact'").get();
      assert.equal(saved.raw_text, user);
      assert.equal(saved.turn_seq, seq);
      f.store.clear();
      assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409 });
    });
  }
});

test('R13-04 an inherited compact join checks the receiving catalog independently after its source chat is gone', async t => {
  const f = await reuseSetup(t);
  f.source('brand', 'logo.png', '标志', 'page', 'project_shared');
  f.source('short', '平.png', '小图', 'page', 'project_shared');
  f.source('local', '和平.png', '另一事项的图片', 'design');
  const user = '必须复用 logo.png和平.png。';
  f.say('compact', user);
  const before = dispatchTurn(f, 'compact').materialConstraints;
  f.store.clear();
  f.store.inheritConstraints('page', 'design');
  const resume = { conversationId: f.session.conversationId, userMessageId: 'matter-control:resume', selectedWorkRef: 'JW-design' };
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', resume, 'design'),
    { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  const saved = f.store.db.prepare("SELECT * FROM material_turn_joins WHERE user_message_id='compact' ORDER BY matter_id").all();
  assert.deepEqual(saved.map(row => [row.matter_id, row.raw_text]), [['design', user], ['page', user]]);
  assert.deepEqual(f.resolve().constraints, before);
});

test('R13-04 a compact join with a unique shared spelling remains valid when inherited after cleanup', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png', '标志', 'page', 'project_shared');
  const short = f.source('short', '平.png', '小图', 'page', 'project_shared');
  f.say('compact', '必须复用 logo.png和平.png。');
  f.store.clear();
  f.store.inheritConstraints('page', 'design');
  const resume = { conversationId: f.session.conversationId, userMessageId: 'matter-control:resume', selectedWorkRef: 'JW-design' };
  const result = materialDispatch(f.runtime, {}, 'append', resume, 'design');
  assert.deepEqual(result.materialConstraints.map(row => row.assets), [[logo, short]]);
});

test('R13-04 upgrading old join records backfills the original wording before chat cleanup and preserves signatures', async t => {
  const f = await reuseSetup(t);
  f.source('brand', 'logo.png');
  f.source('short', '平.png');
  const user = '不得修改 logo.png和平.png。';
  f.say('compact', user);
  const before = f.rules();
  const { seq } = f.store.db.prepare("SELECT seq FROM turns WHERE id='compact'").get();
  // Restore the two previous table layouts, including the old update trigger.
  f.store.db.exec(`
    ALTER TABLE material_turn_joins RENAME TO current_joins;
    CREATE TABLE material_turn_joins (
      conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, matter_created_at TEXT NOT NULL,
      user_message_id TEXT NOT NULL, PRIMARY KEY(conversation_id,matter_id,matter_created_at,user_message_id));
    INSERT INTO material_turn_joins SELECT conversation_id,matter_id,matter_created_at,user_message_id FROM current_joins;
    DROP TABLE current_joins;
    ALTER TABLE matter_constraints RENAME TO current_constraints;
    CREATE TABLE matter_constraints (
      matter_id TEXT NOT NULL, created_at TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL,
      signature TEXT NOT NULL, PRIMARY KEY(matter_id,created_at,digest));
    INSERT INTO matter_constraints SELECT matter_id,created_at,digest,value,signature FROM current_constraints;
    DROP TABLE current_constraints;
    CREATE TRIGGER immutable_matter_constraint BEFORE UPDATE ON matter_constraints
      BEGIN SELECT RAISE(ABORT,'请保留用户原始要求'); END;
  `);
  for (let i = 0; i < 2; i++) {
    const reader = new Store(join(f.root, 'daily.sqlite'));
    try {
      const row = reader.db.prepare("SELECT * FROM material_turn_joins WHERE user_message_id='compact'").get();
      assert.equal(row.raw_text, user);
      assert.equal(row.turn_seq, seq);
      assert.deepEqual(reader.constraintsForMatter('page'), before);
      assert.equal(reader.db.prepare('SELECT superseded_by_message_id FROM matter_constraints').get().superseded_by_message_id, null);
      reader.clear();
    } finally { reader.close(); }
  }
  f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
  assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  f.say('explicit', '不得修改 logo.png、和平.png。');
  assert.deepEqual(dispatchTurn(f, 'explicit').materialConstraints.map(row => row.paths), [['logo.png', '和平.png']]);
});

test('R13-10 a verified restatement replaces just the ambiguous prior instruction on the same pinned work', async t => {
  for (const verb of ['不得修改', '必须复用']) {
    await t.test(verb, async child => {
      const f = await reuseSetup(child);
      const original = f.source('earlier', 'brand.svg'), logo = f.source('brand', 'logo.png');
      f.source('short', '平.png');
      f.say('earlier', '必须复用 brand.svg');
      f.say('compact', verb + ' logo.png和平.png。');
      const [signed, draft] = dispatchTurn(f, 'compact').materialConstraints;
      const get = f.store.db.prepare("SELECT * FROM matter_constraints WHERE matter_id='page' AND digest=?");
      const draftRow = get.get(draft.digest), originalRow = get.get(signed.digest);
      const peace = f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
      f.say('continue', '继续做');
      assert.throws(() => dispatchTurn(f, 'continue'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      f.say('partial', verb + ' logo.png。');
      assert.throws(() => dispatchTurn(f, 'partial'), { status: 409 });
      assert.deepEqual(get.get(draft.digest), draftRow);
      f.say('explicit', verb + ' logo.png、和平.png。');
      const repaired = dispatchTurn(f, 'explicit').materialConstraints;
      assert.deepEqual(repaired.map(row => row.userMessageId), ['earlier', 'partial', 'explicit']);
      assert.deepEqual(repaired[0], signed);
      assert.deepEqual(repaired[0].assets, [original]);
      assert.deepEqual(repaired.at(-1).paths ?? repaired.at(-1).assets,
        verb === '必须复用' ? [logo, peace] : ['logo.png', '和平.png']);
      assert.deepEqual(f.rules().map(rule => rule.digest), repaired.map(rule => rule.digest));
      assert.deepEqual(f.resolve().constraints, repaired);
      assert.deepEqual(get.get(signed.digest), originalRow);
      assert.deepEqual({ ...get.get(draft.digest) }, { ...draftRow, superseded_by_message_id: 'explicit' });
      for (const column of ['digest', 'value', 'signature']) {
        const mutate = f.store.db.prepare("UPDATE matter_constraints SET " + column + "='other' WHERE digest=?");
        for (const id of [draft.digest, signed.digest]) assert.throws(() => mutate.run(id), column);
      }
      const change = f.store.db.prepare('UPDATE matter_constraints SET superseded_by_message_id=? WHERE digest=?');
      assert.throws(() => change.run('explicit', signed.digest));
      assert.throws(() => change.run(null, draft.digest));
      assert.throws(() => change.run('other', draft.digest));
      f.store.clear();
      assert.deepEqual(f.resolve().constraints, repaired);
      f.say('again', '继续做');
      assert.deepEqual(dispatchTurn(f, 'again').materialConstraints, repaired);
    });
  }
});

test('R13-10 only a complete human restatement retires a partial or unfinished protection list', async t => {
  for (const reason of ['partial', 'incomplete']) {
    const f = await reuseSetup(t);
    if (reason === 'partial') {
      const matter = f.runtime.projectsMatters().matters.find(row => row.id === 'page');
      const turn = { ...f.session, id: 'draft', user: '不得修改 logo.png、theme.css', source: 'user',
        status: 'complete', contextTagIds: ['matter:page'], createdAt: new Date().toISOString() };
      f.store.db.prepare('INSERT INTO turns(id,value) VALUES(?,?)').run(turn.id, JSON.stringify(turn));
      const sourceTurnDigest = sha(JSON.stringify([turn.id, turn.source, turn.role, turn.human, turn.user, turn.createdAt,
        turn.conversationId, turn.generation, turn.contextTagIds, turn.selectedWorkRef]));
      f.store.saveConstraints(matter, [{ kind: 'must_not_touch', userMessageId: turn.id, sourceMatterId: matter.id,
        value: turn.user, sourceTurnDigest, digest: sha(turn.user), paths: ['logo.png'] }]);
    } else f.say('draft', '不得修改 logo.png，以及；。');
    const [draft] = f.rules();
    assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
    const block = f.store.db.prepare("SELECT * FROM material_turn_blocks WHERE user_message_id='draft'");
    assert.equal(block.get().reason_code, reason);
    f.say('question', '不得修改 logo.png 和 theme.css 吗？');
    assert.throws(() => dispatchTurn(f, 'question'), { status: 409 });
    assert.equal(block.get().resolved_by_message_id, null);
    f.say('complete', '不得修改 logo.png、theme.css。');
    const rows = dispatchTurn(f, 'complete').materialConstraints;
    assert.deepEqual(rows.map(row => [row.userMessageId, row.paths]), [['complete', ['logo.png', 'theme.css']]]);
    assert.equal(block.get().resolved_by_message_id, 'complete');
    const audit = f.store.db.prepare('SELECT * FROM matter_constraints WHERE digest=?').get(draft.digest);
    assert.equal(audit.superseded_by_message_id, 'complete');
    assert.deepEqual(JSON.parse(audit.value), draft);
  }
});

test('R13-10 a repair to one list keeps a separately signed original from that same message', async t => {
  const f = await reuseSetup(t);
  const brand = f.source('brand', 'brand.svg');
  f.say('draft', '必须复用 brand.svg。不得修改 logo.png，以及。');
  const [original, incomplete] = f.rules();
  assert.deepEqual(original.assets, [brand]);
  assert.deepEqual(incomplete.paths, ['logo.png']);
  const get = f.store.db.prepare("SELECT * FROM matter_constraints WHERE matter_id='page' AND digest=?");
  const signed = get.get(original.digest);
  assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
  f.say('repair', '不得修改 logo.png、theme.css。');
  const rows = dispatchTurn(f, 'repair').materialConstraints;
  assert.deepEqual(rows.map(row => [row.userMessageId, row.paths ?? row.assets]), [
    ['draft', [brand]], ['repair', ['logo.png', 'theme.css']],
  ]);
  assert.equal(rows[0].digest, original.digest);
  assert.deepEqual(get.get(original.digest), signed);
  assert.equal(get.get(incomplete.digest).superseded_by_message_id, 'repair');
  assert.deepEqual(f.resolve().constraints, rows);
});

test('R13-10 a new sibling inherits the explicit paths without reactivating the superseded join', async t => {
  const f = await reuseSetup(t);
  f.source('brand', 'logo.png', '标志', 'page', 'project_shared');
  f.source('short', '平.png', '小图', 'page', 'project_shared');
  f.say('compact', '不得修改 logo.png和平.png。');
  f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
  assert.throws(() => dispatchTurn(f, 'compact'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
  f.say('explicit', '不得修改 logo.png、和平.png。');
  f.store.clear();
  f.store.inheritConstraints('page', 'design');
  assert.doesNotThrow(() => f.store.assertOriginalsBound('design'));
  const active = f.store.constraintsForMatter('design');
  assert.deepEqual(active.map(row => [row.userMessageId, row.paths]), [['explicit', ['logo.png', '和平.png']]]);
});

test('R12-04 each unresolved draft still blocks the next user turn in the same matter', async t => {
  for (const user of ['不得修改 logo.png和平.png。', '不得修改 logo.png直接必须复用封面.png。',
    '必须复用 logo.png，以及。', '不得修改 logo.png，以及']) {
    await t.test(user, async child => {
      const f = await reuseSetup(child);
      f.source('brand', 'logo.png');
      f.source('short', '平.png');
      f.source('peace', '和平.png');
      f.say('draft', user);
      assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
      f.store.updateTurn({ ...f.store.turn('draft'), status: 'complete' });
      for (const [index, text] of ['继续做', '开始', '好的', '今天先看一下进度'].entries()) {
        const id = 'next-' + index;
        f.say(id, text);
        assert.throws(() => dispatchTurn(f, id), { status: 409 }, text);
        assert.throws(() => f.store.assertMaterialTurnRecorded({ userMessageId: id,
          conversationId: f.session.conversationId }, new Set(['page'])), { status: 409 }, text);
        assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409 }, text);
      }
    });
  }
});

test('R12-04 SQLite retains a draft with no rules after reopen and loss of the turn projection', async t => {
  const f = await reuseSetup(t);
  const path = join(f.root, 'daily.sqlite');
  const writer = new Store(path);
  try {
    writer.addTurn({ ...f.session, id: 'draft', source: 'user', status: 'complete',
      user: '不得修改 logo.png直接必须复用封面.png。', selectedWorkRef: f.scope.workRef,
      createdAt: new Date().toISOString() });
    assert.deepEqual(writer.constraintsForMatter('page'), []);
    // Simulate losing the chat projection before the first dispatch. Only
    // the durable material restriction can survive this restart.
    writer.clear();
  } finally { writer.close(); }
  const reader = new Store(path);
  try {
    assert.deepEqual(reader.sessionBinding(), f.session);
    assert.equal(reader.turn('draft'), null);
    reader.addTurn({ ...f.session, id: 'retry', user: '继续做', source: 'user', status: 'streaming',
      contextTagIds: ['matter:page'], createdAt: new Date().toISOString() });
    assert.throws(() => reader.assertOriginalsBound('page'), { status: 409 });
    assert.throws(() => materialDispatch({ store: reader, materialHostKey: f.hostKey }, {}, 'append', {
      conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef, userMessageId: 'retry',
    }), { status: 409 });
  } finally { reader.close(); }
});

test('R12-04 an unresolved draft blocks click and machine continuations while allowing stop', async t => {
  const f = await reuseSetup(t);
  f.say('draft', '不得修改 logo.png直接必须复用封面.png。');
  const origin = { conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
  const click = { ...origin, userMessageId: 'matter-control:resume' };
  const machine = { ...origin, userMessageId: 'auto-next', source: 'background', human: false,
    autonomy: { matterId: 'page', workRef: f.scope.workRef } };
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', click, 'page'), { status: 409 });
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', machine), { status: 409 });
  assert.equal(materialDispatch(f.runtime, {}, 'stop', click, 'page'), click);
});

test('R12-04 a sibling stays independent until it explicitly inherits the unresolved matter lineage', async t => {
  const f = await reuseSetup(t);
  f.say('draft', '不得修改 logo.png直接必须复用封面.png。');
  assert.deepEqual(f.rules(), []);
  const origin = { conversationId: f.session.conversationId, selectedWorkRef: 'JW-design', userMessageId: 'sibling' };
  f.store.addTurn({ ...f.session, id: 'sibling', source: 'user', status: 'complete', contextTagIds: ['matter:design'],
    user: '不得修改 logo.png', createdAt: new Date().toISOString() });
  assert.equal(materialDispatch(f.runtime, {}, 'append', origin).constraintsRequired, true);
  assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409 });
  f.store.inheritConstraints('page', 'design');
  assert.throws(() => f.store.assertOriginalsBound('design'), { status: 409 });
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', origin), { status: 409 });
});

test('R12-04 a batch draft must be resolved for every selected matter by a human', async t => {
  const f = await reuseSetup(t);
  const add = (id, user, ids, source = 'user') => f.store.addTurn({ ...f.session, id, user, source,
    status: 'complete', contextTagIds: ids.map(key => 'matter:' + key), createdAt: new Date().toISOString() });
  add('both', '不得修改 logo.png，以及', ['page', 'design']);
  add('machine', '不得修改 logo.png、theme.css', ['page', 'design'], 'gateway');
  for (const id of ['page', 'design']) assert.throws(() => f.store.assertOriginalsBound(id), { status: 409 }, id);
  add('fix-page', '不得修改 logo.png、theme.css', ['page']);
  const page = dispatchTurn(f, 'fix-page');
  assert.deepEqual(page.materialConstraints.find(row => row.userMessageId === 'fix-page').paths, ['logo.png', 'theme.css']);
  add('design-next', '继续做', ['design']);
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', {
    conversationId: f.session.conversationId, selectedWorkRef: 'JW-design', userMessageId: 'design-next',
  }), { status: 409 });
  add('fix-design', '不得修改 logo.png、brand.css', ['design']);
  assert.doesNotThrow(() => f.store.assertOriginalsBound('design'));
});

test('R12-04 lazy history review requires every unrecorded clause from the original turn to be attested', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png');
  const legacy = { ...f.session, id: 'historical', source: 'user', status: 'complete', contextTagIds: ['matter:page'],
    user: '必须复用 logo.png。不得修改 theme.css', createdAt: new Date().toISOString() };
  f.store.db.prepare('INSERT INTO turns(id,value) VALUES(?,?)').run(legacy.id, JSON.stringify(legacy));
  f.say('retry', '继续做');
  assert.throws(() => dispatchTurn(f, 'retry'), { status: 409 });
  const original = { matterId: 'page', userMessageId: legacy.id };
  f.store.attestHostAttestedConstraints({ ...original, must_reuse: ['必须复用 logo.png'], assets: [logo] });
  assert.throws(() => dispatchTurn(f, 'retry'), { status: 409 });
  f.store.attestHostAttestedConstraints({ ...original, must_not_touch: ['不得修改 theme.css'] });
  const result = dispatchTurn(f, 'retry');
  assert.deepEqual(result.materialConstraints.map(rule => rule.paths ?? rule.assets), [[logo], ['theme.css']]);
});

test('R12-04 only a verified restatement of the missing paths can resolve a historical protection rule', async t => {
  const f = await reuseSetup(t);
  const insert = f.store.db.prepare('INSERT INTO turns(id,value) VALUES(?,?)');
  const historical = (id, fields = {}) => insert.run(id, JSON.stringify({
    ...f.session, id, source: 'user', status: 'complete', contextTagIds: ['matter:page'],
    user: '不得修改 logo.png', createdAt: new Date().toISOString(), ...fields,
  }));
  historical('missing');
  f.say('retry', '继续做');
  assert.throws(() => dispatchTurn(f, 'retry'), { status: 409 });
  historical('anonymous', { contextTagIds: [] });
  historical('stale', { generation: f.session.generation - 1 });
  historical('machine', { human: false });
  historical('wrong-session', { dshSessionId: 'old-session' });
  assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409 });
  f.say('elsewhere', '不得修改 other.png');
  assert.deepEqual(f.rules().map(rule => rule.paths), [['other.png']]);
  assert.throws(() => dispatchTurn(f, 'elsewhere'), { status: 409 });
  f.say('fixed', '不得修改 logo.png');
  const { materialConstraints } = dispatchTurn(f, 'fixed');
  assert.deepEqual(materialConstraints.map(row => row.paths), [['other.png'], ['logo.png']]);
});

test('R12-04 a different file cannot resolve a compact join but explicit paths can', async t => {
  const f = await reuseSetup(t);
  f.source('brand', 'logo.png');
  f.source('short', '平.png');
  f.source('peace', '和平.png');
  f.say('draft', '不得修改 logo.png和平.png。');
  assert.throws(() => dispatchTurn(f, 'draft'), { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 });
  f.say('elsewhere', '不得修改 other.png');
  assert.throws(() => dispatchTurn(f, 'elsewhere'), { status: 409 });
  f.say('restated', '不得修改 logo.png、和平.png。');
  const { materialConstraints } = dispatchTurn(f, 'restated');
  assert.deepEqual(materialConstraints.find(rule => rule.userMessageId === 'restated').paths, ['logo.png', '和平.png']);
  f.say('next', '继续做');
  assert.deepEqual(dispatchTurn(f, 'next').materialConstraints, materialConstraints);
});

test('R12-04 a complete restatement resolves the draft while preserving a previously verified original', async t => {
  const f = await reuseSetup(t);
  const original = f.source('brand', 'brand.svg');
  f.say('original', '必须复用 brand.svg');
  const [signed] = dispatchTurn(f, 'original').materialConstraints;
  f.say('draft', '不得修改 logo.png，以及；。');
  assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
  f.say('question', '不得修改 logo.png 和 theme.css 吗？');
  assert.throws(() => dispatchTurn(f, 'question'), { status: 409 });
  f.say('complete', '不得修改 logo.png、theme.css。');
  const fixed = dispatchTurn(f, 'complete');
  assert.ok(fixed.materialConstraints.some(row => row.digest === signed.digest && row.signature === signed.signature));
  assert.deepEqual(fixed.materialConstraints.flatMap(row => row.assets ?? []), [original]);
  assert.deepEqual(fixed.materialConstraints.find(row => row.userMessageId === 'complete').paths, ['logo.png', 'theme.css']);
  f.say('again', '继续做');
  assert.deepEqual(dispatchTurn(f, 'again').materialConstraints, fixed.materialConstraints);
});

test('R12-04 an owner confirmation clears only the ambiguity it identifies', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), peace = f.source('peace', '和平.png');
  f.source('short', '平.png');
  const photo = f.source('photo', 'photo.png'), cover = f.source('cover', '和封面.png');
  f.source('other-short', '封面.png');
  f.say('ambiguous', '必须复用 logo.png和平.png。');
  f.say('other', '必须复用 photo.png和封面.png。');
  f.say('retry', '继续做');
  assert.throws(() => dispatchTurn(f, 'retry'), { status: 409 });
  const confirm = async (first, second) => {
    const pending = (await f.choices()).find(row => row.instruction.includes(first.version.path));
    await f.confirm({ ruleDigest: pending.ruleDigest,
      assetIds: [first, second].map(asset => pending.choices.find(row => row.path === asset.version.path).assetId) });
  };
  await confirm(logo, peace);
  assert.throws(() => dispatchTurn(f, 'retry'), { status: 409 });
  await confirm(photo, cover);
  assert.deepEqual(dispatchTurn(f, 'retry').materialConstraints.flatMap(row => row.assets ?? []), [logo, peace, photo, cover]);
});

test('R12-04 a newly shared file can make an earlier compact join ambiguous on continuation', async t => {
  for (const directive of ['不得修改', '必须复用']) {
    await t.test(directive, async child => {
      const f = await reuseSetup(child);
      f.source('brand', 'logo.png');
      f.source('short', '平.png');
      f.say('first', directive + ' logo.png和平.png。');
      assert.equal(dispatchTurn(f, 'first').constraintsRequired, true);
      f.source('late', '和平.png', '共享图片', 'design', 'project_shared');
      f.say('retry', '继续做');
      assert.throws(() => dispatchTurn(f, 'retry'), { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
      assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409 });
    });
  }
});

test('R12-04 a worker lookup reviews older user messages before reporting no constraints', async t => {
  const f = await reuseSetup(t);
  const message = { ...f.session, id: 'legacy', source: 'user', status: 'complete', user: '不得修改 logo.png',
    selectedWorkRef: f.scope.workRef, createdAt: new Date().toISOString() };
  f.store.db.prepare('INSERT INTO turns(id,value) VALUES(?,?)').run(message.id, JSON.stringify(message));
  assert.equal(f.resolve().status, 'unreadable');
  f.store.clear();
  assert.equal(f.resolve().status, 'unreadable');
  f.say('repair', '不得修改 logo.png');
  assert.deepEqual(f.resolve().constraints.map(row => row.paths), [['logo.png']]);
});

test('R12-04 the stored work selection fences a continuation even without repeated routing hints', async t => {
  const f = await reuseSetup(t);
  f.say('draft', '不得修改 logo.png，以及');
  const origin = { userMessageId: 'resume', conversationId: f.session.conversationId };
  f.store.addTurn({ ...f.session, id: origin.userMessageId, user: '继续做', source: 'user',
    selectedWorkRef: f.scope.workRef, status: 'complete', createdAt: new Date().toISOString() });
  assert.throws(() => f.store.assertMaterialTurnRecorded(origin, new Set()), { status: 409 });
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', origin), { status: 409 });
});

test('R12-04 a signed owner choice resolves its own draft after the chat projection has been cleared', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png');
  f.say('draft', '这个页面必须复用原图');
  f.store.clear();
  assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409 });
  const [pending] = await f.choices();
  await f.confirm({ ruleDigest: pending.ruleDigest, assetIds: [pending.choices[0].assetId] });
  f.say('retry', '继续做');
  assert.deepEqual(dispatchTurn(f, 'retry').materialConstraints.flatMap(rule => rule.assets ?? []), [logo]);
});

test('R12-04 the owner can confirm an inherited original without clearing its source matter', async t => {
  const f = await reuseSetup(t);
  f.say('draft', '必须复用原图');
  const original = f.source('drawing', 'design.svg', '设计图', 'design');
  f.store.inheritConstraints('page', 'design');
  assert.throws(() => f.store.assertOriginalsBound('design'), { status: 409 });
  const [pending] = f.store.reuseChoices('design');
  const { assetId } = pending.choices.find(row => row.path === 'design.svg');
  f.store.bindMatterConstraintAssets({ matterId: 'design', revision: f.runtime.projectsMatters().revision,
    ruleDigest: pending.ruleDigest, assetIds: [assetId] });
  assert.doesNotThrow(() => f.store.assertOriginalsBound('design'));
  const result = materialDispatch(f.runtime, {}, 'append', { conversationId: f.session.conversationId,
    selectedWorkRef: 'JW-design', userMessageId: 'matter-control:resume' }, 'design');
  assert.deepEqual(result.materialConstraints.flatMap(rule => rule.assets ?? []), [original]);
  assert.throws(() => f.store.assertOriginalsBound('page'), { status: 409 });
});

test('R12-04 an unrelated directive cannot clear an embedded instruction with no recorded rules', async t => {
  const f = await reuseSetup(t);
  const cover = f.source('cover', '封面.png');
  f.say('draft', '不得修改 logo.png直接必须复用封面.png。');
  assert.deepEqual(f.rules(), []);
  assert.throws(() => dispatchTurn(f, 'draft'), { status: 409 });
  f.say('elsewhere', '不得修改 other.png');
  assert.throws(() => dispatchTurn(f, 'elsewhere'), { status: 409 });
  f.say('repair', '不得修改 logo.png，必须复用 封面.png。');
  const fixed = dispatchTurn(f, 'repair').materialConstraints;
  assert.deepEqual(fixed.map(rule => rule.paths ?? rule.assets), [['other.png'], ['logo.png'], [cover]]);
});

test('R10-01 only affirmative files reach signed dispatch when a list changes into a question', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), cover = f.source('cover', '封面.png');
  const revision = f.source('revision', '复用版.png');
  const cases = [
    ['必须复用 logo.png、能否仅改 说明.md？', 'must_reuse', [logo]],
    ['不得修改 logo.png、能否仅改 说明.md？', 'must_not_touch', ['logo.png']],
    ['必须复用 logo.png，封面.png、能否仅修改说明.md和修改记录.md？', 'must_reuse', [logo, cover]],
    ['必须复用 logo.png、封面.png 与 顺便问下能否将说明.md和修改记录.md一起调整？', 'must_reuse', [logo, cover]],
    ['必须复用 logo.png，“复用版.png”、尺寸可以调整吗？', 'must_reuse', [logo, revision]],
  ];
  for (const [index, [user, kind, expected]] of cases.entries()) {
    const userMessageId = 'question-list-' + index;
    f.say(userMessageId, user);
    const origin = { userMessageId, conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
    f.store.assertMaterialTurnRecorded(origin, new Set(['page']));
    const envelope = materialDispatch(f.runtime, {}, 'append', origin);
    assert.equal(envelope.constraintsRequired, true, user);
    const entries = envelope.materialConstraints.filter(entry => entry.userMessageId === userMessageId);
    assert.deepEqual(entries.map(entry => [entry.kind, entry.paths ?? entry.assets]), [[kind, expected]], user);
    assert.deepEqual(envelope.materialConstraints, f.resolve().constraints);
  }
});

test('R10-03 a second directive cannot borrow the first directive’s original or protected paths', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), cover = f.source('cover', '封面.png');
  f.source('instructions', '说明.md');
  for (const [i, [user, expected]] of [
    ['必须复用 logo.png，以及不得修改封面.png。', [['must_reuse', [logo]], ['must_not_touch', ['封面.png']]]],
    ['不得修改 logo.png，以及必须复用封面.png。', [['must_not_touch', ['logo.png']], ['must_reuse', [cover]]]],
    ['必须复用 logo.png；另外不得修改说明.md、以及必须复用封面.png。', [
      ['must_reuse', [logo]], ['must_not_touch', ['说明.md']], ['must_reuse', [cover]],
    ]],
  ].entries()) {
    const userMessageId = 'switch-' + i;
    f.say(userMessageId, user);
    const origin = { userMessageId, conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
    const result = materialDispatch(f.runtime, {}, 'append', origin);
    assert.equal(result.constraintsRequired, true, user);
    assert.deepEqual(result.materialConstraints.filter(row => row.userMessageId === userMessageId)
      .map(row => [row.kind, row.paths ?? row.assets]), expected, user);
    assert.deepEqual(result.materialConstraints, f.resolve().constraints);
  }
  for (const [i, user] of ['必须复用 logo.png，以及不得修改。', '不得修改 logo.png，以及必须复用。'].entries()) {
    const userMessageId = 'unfinished-' + i;
    f.say(userMessageId, user);
    assert.throws(() => materialDispatch(f.runtime, {}, 'append', { userMessageId,
      conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef }), { status: 409 }, user);
  }
});

test('R9-03 dispatch checks conjunctions against the same finalized filenames used at binding', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), cover = f.source('cover', '封面.png');
  const readOnly = f.source('readonly', '是否只读.svg');
  f.source('editable', '可否修改.svg');
  const cases = [
    ['不得修改 logo.png，以及是否需要.svg、封面.png', ['logo.png', '是否需要.svg', '封面.png']],
    ['必须复用 logo.png，以及封面.png', [logo, cover]],
    ['必须复用 logo.png，以及是否只读.svg & 封面.png', [logo, readOnly, cover]],
    ['必须复用 logo.png、以及“封面.png”', [logo, cover]],
    ['不得修改 logo.png、是否需要.svg和可否修改.svg。', ['logo.png', '是否需要.svg', '可否修改.svg']],
  ];
  for (const [i, [user, expected]] of cases.entries()) {
    const userMessageId = 'conjunction-' + i;
    f.say(userMessageId, user);
    const origin = { userMessageId, conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
    const { materialConstraints } = materialDispatch(f.runtime, {}, 'append', origin);
    const entries = materialConstraints.filter(row => row.userMessageId === userMessageId);
    assert.equal(entries.length, 1, user);
    assert.deepEqual(entries[0].paths ?? entries[0].assets, expected, user);
    assert.deepEqual(materialConstraints, f.resolve().constraints);
  }
  f.say('missing-after-join', '必须复用 logo.png，以及没有这张图.png');
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', { userMessageId: 'missing-after-join',
    conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef }), { code: 'ASSET_CLARIFICATION_REQUIRED' });
});

test('R9-04 dispatch leaves every file in a trailing multi-file question outside the signed mandate', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png');
  for (const [i, question] of ['能否修改封面.png和修改记录.md？', '能否修改封面.png和修改记录.md',
    '可否替换封面.png、修改记录.md吗', '是否可以删除 封面.png & 修改记录.md?',
    '能否修改封面.png，以及修改记录.md？', '能否修改封面.png，说明.md，修改记录.md呢'].entries()) {
    for (const verb of ['不得修改', '必须复用']) {
      const userMessageId = verb + '-' + i;
      const instruction = verb + ' logo.png', user = instruction + '，' + question;
      f.say(userMessageId, user);
      const { materialConstraints } = materialDispatch(f.runtime, {}, 'append', { userMessageId,
        conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef });
      const entries = materialConstraints.filter(row => row.userMessageId === userMessageId);
      assert.deepEqual(entries.map(row => row.value), [instruction], user);
      assert.deepEqual(entries[0].paths ?? entries[0].assets, verb === '不得修改' ? ['logo.png'] : [logo], user);
      assert.deepEqual(materialConstraints, f.resolve().constraints);
    }
  }
});

test('R7-01 an ambiguous middle clause cannot hide a missing file after a fully bound original', async t => {
  const f = await reuseSetup(t);
  f.source('brand', 'logo.png');
  for (const [i, middle] of ['请问', '能不能', '是否可以', '可否只改说明.svg', '是否可以修改 说明.svg'].entries()) {
    for (const verb of ['必须复用', '不得修改']) {
      const userMessageId = verb + '-' + i;
      const user = verb + ' logo.png，' + middle + '，封面.png';
      f.say(userMessageId, user);
      const origin = { userMessageId, conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
      assert.throws(() => f.store.assertMaterialTurnRecorded(origin, new Set(['page'])), { status: 409 }, user);
      assert.throws(() => materialDispatch(f.runtime, {}, 'append', origin), { status: 409 }, user);
    }
  }
});

test('R6-01 a trailing question never absorbs the signed instruction or contributes a second asset', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), cover = f.source('cover', '封面.png');
  const toggle = f.source('toggle', '是否启用.svg');
  const literal = f.source('literal', '能否先调整封面.png');
  const turns = [
    ['必须复用 logo.png，能否只改封面.png？', [logo]],
    ['不得修改 logo.png，是否可以修改封面.png？', ['logo.png']],
    ['必须复用 logo.png，能否只改 封面.png？', [logo]],
    ['不得修改 logo.png；那封面.png呢？', ['logo.png']],
    ['必须复用 logo.png,能否先调整封面.png？', [logo]],
    ['必须复用 logo.png,能否先调整封面.png', [logo, literal]],
    ['请问必须复用 logo.png，封面.png。必须复用 logo.png，能否只改封面.png？', [logo]],
    ['必须复用 是否启用.svg，封面.png', [toggle, cover]],
  ];
  for (const [index, [text, expected]] of turns.entries()) {
    const userMessageId = 'instruction-' + index;
    f.say(userMessageId, text);
    const recorded = f.rules().filter(rule => rule.userMessageId === userMessageId);
    assert.equal(recorded.length, 1, text);
    const [rule] = recorded;
    assert.equal(rule.kind, typeof expected[0] === 'string' ? 'must_not_touch' : 'must_reuse');
    assert.deepEqual(rule.paths ?? rule.assets, expected, text);
    const origin = { userMessageId, conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef };
    f.store.assertMaterialTurnRecorded(origin, new Set(['page']));
    const dispatch = () => materialDispatch(f.runtime, {}, 'append', origin);
    assert.deepEqual(dispatch().materialConstraints, f.resolve().constraints);
  }
  const before = f.rules();
  f.say('questions', '请问是否需要复用 logo.png，封面.png？要不要修改 “是否启用.svg” 和 “封面.png”？');
  assert.deepEqual(f.rules(), before);
  // Keep each missing-record check independent. An earlier unresolved
  // historical message would otherwise block every later probe too.
  for (const [index, [text]] of turns.entries()) {
    const isolated = await reuseSetup(t);
    for (const asset of [logo, cover, toggle, literal]) isolated.source(asset.instanceId, asset.version.path);
    isolated.say('recorded', text);
    assert.equal(dispatchTurn(isolated, 'recorded').constraintsRequired, true, text);
    const id = 'missing-' + index;
    const missing = { ...isolated.store.turn('recorded'), id };
    isolated.store.db.prepare('INSERT INTO turns(id,value) VALUES(?,?)').run(id, JSON.stringify(missing));
    assert.throws(() => dispatchTurn(isolated, id), { status: 409 }, text);
  }
});

test('R5-01 literal stems survive rule extraction, binding and an independent check before dispatch', async t => {
  const f = await reuseSetup(t);
  const names = ['logo.png', '更新日志.md', '是否启用.svg', '封面.png'];
  const files = names.map((name, index) => f.source('original' + index, name));
  const turns = ['必须复用 logo.png，更新日志.md', '首页不得修改 logo.png，更新日志.md',
    '不得修改 “是否启用.svg” 和 “封面.png”', '这个页面必须复用 “是否启用.svg” 与 “封面.png”', '不要重写是否启用.svg'];
  turns.forEach((user, index) => f.say('literal' + index, user));
  assert.deepEqual(f.rules().map(row => row.paths ?? row.assets),
    [files.slice(0, 2), names.slice(0, 2), names.slice(2), files.slice(2), [files[2]]]);
  for (const index of turns.keys()) {
    const dispatched = materialDispatch(f.runtime, {}, 'append', { userMessageId: 'literal' + index,
      conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef });
    assert.deepEqual(dispatched.materialConstraints, f.resolve().constraints);
  }
});

test('R5-01 no rule or a signed partial list cannot authorize an affirmative request with a question-like filename', async t => {
  const f = await reuseSetup(t);
  const matter = f.runtime.projectsMatters().matters.find(row => row.id === 'page');
  const one = f.source('first', '封面.png');
  for (const [kind, user, subset] of [
    ['must_reuse', '必须复用 封面.png，是否启用.svg', { assets: [one] }],
    ['must_not_touch', '不得修改 “是否启用.svg” 和 “封面.png”', { paths: ['封面.png'] }],
  ]) {
    const turn = { ...f.session, id: kind, user, source: 'user', status: 'streaming', contextTagIds: ['matter:page'],
      createdAt: new Date().toISOString() };
    f.store.db.prepare('INSERT INTO turns(id,value) VALUES(?,?)').run(turn.id, JSON.stringify(turn));
    const dispatch = () => materialDispatch(f.runtime, {}, 'append', { userMessageId: turn.id,
      conversationId: turn.conversationId, selectedWorkRef: f.scope.workRef });
    assert.throws(dispatch, { status: 409 });
    const sourceTurnDigest = sha(JSON.stringify([turn.id, turn.source, turn.role, turn.human, turn.user, turn.createdAt,
      turn.conversationId, turn.generation, turn.contextTagIds, turn.selectedWorkRef]));
    f.store.saveConstraints(matter, [{ kind, userMessageId: turn.id, sourceMatterId: matter.id, value: user,
      sourceTurnDigest, digest: sha(user), ...subset }]);
    assert.throws(dispatch, kind === 'must_reuse' ? { code: 'ASSET_CLARIFICATION_REQUIRED' } :
      { status: 409, message: /有些文件的修改要求还未记录/ });
  }
});

test('R4-01 commas retain every reuse and protected file, including Chinese and backticked names', async t => {
  const f = await reuseSetup(t);
  const logo = f.source('brand', 'logo.png'), cover = f.source('cover', 'cover.png');
  f.say('pair', '这个页面必须复用 logo.png，cover.png');
  f.say('chinese', '首页不得修改 logo.png，封面.png');
  f.say('ticks', '请不要修改 `logo.png`，`theme.css`');
  const [reused, chinese, ticks] = f.rules();
  assert.deepEqual(reused.assets, [logo, cover]);
  assert.deepEqual(chinese.paths, ['logo.png', '封面.png']);
  assert.deepEqual(ticks.paths, ['logo.png', 'theme.css']);
  for (const userMessageId of ['pair', 'chinese', 'ticks']) {
    const result = materialDispatch(f.runtime, {}, 'append', { userMessageId, conversationId: f.session.conversationId,
      selectedWorkRef: f.scope.workRef });
    assert.deepEqual(result.materialConstraints, f.resolve().constraints);
  }
});

test('R4-01 punctuation, conjunctions and quoted path lists stop before an independent instruction or question', async t => {
  const f = await reuseSetup(t);
  const paths = ['logo.png', 'assets/封面.png', '原图_v2.webp', 'icons/和平.svg', 'theme.css', 'theme-dark.css', 'a.png', 'b.png', 'c.svg'];
  const originals = paths.map((path, index) => f.source('src' + index, path));
  const list = 'logo.png、`assets/封面.png` 和 「原图_v2.webp」与“icons/和平.svg”以及"theme.css"及\'theme-dark.css\' & a.png;b.png,c.svg';
  f.say('pair', '请务必沿用' + list + '，能否修改 banner.png？');
  f.say('mixed', '首页不得修改 ' + list + '；这个页面必须复用 logo.png，cover.png');
  const [all, protectedFiles, missing] = f.rules();
  assert.deepEqual(all.assets, originals);
  assert.deepEqual(protectedFiles.paths, paths);
  assert.equal(missing.assets, undefined);
  assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
  const [pending] = await f.choices();
  const selected = pending.choices.find(row => row.path === 'logo.png');
  await assert.rejects(f.confirm({ ruleDigest: pending.ruleDigest, assetIds: [selected.assetId] }),
    { code: 'ASSET_CLARIFICATION_REQUIRED' });
  f.source('late', 'cover.png', '封面', 'design', 'project_shared');
  const [available] = await f.choices();
  await f.confirm({ ruleDigest: available.ruleDigest, assetIds: available.choices
    .filter(row => ['logo.png', 'cover.png'].includes(row.path)).map(row => row.assetId) });
  for (const userMessageId of ['pair', 'mixed']) {
    assert.equal(materialDispatch(f.runtime, {}, 'append', { userMessageId, conversationId: f.session.conversationId,
      selectedWorkRef: f.scope.workRef }).constraintsRequired, true);
  }
});

test('R4-01 quote delimiters protect literal separators and a subsequent edit stays independent', async t => {
  const f = await reuseSetup(t);
  const a = f.source('first', 'assets/标志,封面.png'), b = f.source('second', '和平.svg');
  const c = f.source('third', '复用版.png'), d = f.source('fourth', 'cover.png');
  const turn = '首页必须复用「assets/标志,封面.png」，以及 和平.svg，调整首页时请挪动 nav.svg';
  f.say('quoted-list', turn);
  f.say('conjunction', '必须复用和平.svg和cover.png以及「复用版.png」');
  assert.deepEqual(f.rules().map(rule => rule.assets), [[a, b], [b, d, c]]);
  for (const userMessageId of ['quoted-list', 'conjunction']) {
    assert.equal(materialDispatch(f.runtime, {}, 'append', { userMessageId,
      conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef }).constraintsRequired, true);
  }
});

test('R4-01 dispatch independently rejects signed rows with complete text but only a subset of the named files', async t => {
  const f = await reuseSetup(t);
  const one = f.source('first', 'a.svg');
  f.source('second', 'b.svg');
  const matter = f.runtime.projectsMatters().matters.find(row => row.id === 'page');
  for (const [kind, verb, subset] of [['must_reuse', '必须复用', { assets: [one] }], ['must_not_touch', '不得修改', { paths: ['a.svg'] }]]) {
    const turn = { ...f.session, id: kind, user: verb + ' a.svg、“b.svg”', source: 'user',
      status: 'streaming', contextTagIds: ['matter:page'], createdAt: new Date().toISOString() };
    f.store.db.prepare('INSERT INTO turns(id,value) VALUES(?,?)').run(turn.id, JSON.stringify(turn));
    const sourceTurnDigest = sha(JSON.stringify([turn.id, turn.source, turn.role, turn.human, turn.user, turn.createdAt,
      turn.conversationId, turn.generation, turn.contextTagIds, turn.selectedWorkRef]));
    f.store.saveConstraints(matter, [{ kind, userMessageId: turn.id, sourceMatterId: matter.id, value: turn.user,
      sourceTurnDigest, digest: sha(turn.user), ...subset }]);
    assert.throws(() => f.store.assertMaterialTurnRecorded({ userMessageId: turn.id, conversationId: f.session.conversationId },
      new Set(['page'])), { status: 409 });
  }
});

test('R3-04 neither a sole README nor a mismatched attachment is the requested image', async t => {
  const f = await reuseSetup(t);
  const readme = f.source('notes', 'README.md', '项目说明');
  f.say('plain', '这个页面必须复用原图');
  f.say('wrong-attachment', '必须复用附件图片', [readme]);
  f.say('wrong-name', '必须复用原图 logo.png');
  assert.equal(f.resolve().status, 'unreadable');
  assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
  assert.ok(f.resolve().choices.some(choice => choice.path === 'README.md'));
  const outstanding = await f.choices();
  assert.equal(outstanding.length, 3);
  assert.ok(outstanding.every(row => row.choices.length === 1 && row.choices[0].path === 'README.md'));
  assert.ok(f.rules().every(row => !row.assets));
  assert.throws(() => materialDispatch(f.runtime, {}, 'append', {
    conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef, userMessageId: 'plain' }),
  { status: 409, code: 'ASSET_CLARIFICATION_REQUIRED' });
});

test('R3-04 even a single matching medium requires a name or this turn’s verified attachment', async t => {
  const f = await reuseSetup(t);
  const image = f.source('cover', 'page.svg', '封面');
  f.say('exact', '这个页面必须复用原图', [image]);
  f.say('another', '这个页面必须复用原图');
  f.say('title', '封面必须复用其他原图');
  f.say('target', '这个页面必须复用封面');
  f.say('path', '必须复用 page.svg');
  assert.deepEqual(f.rules().map(row => row.assets), [[image], undefined, undefined, [image], [image]]);
  assert.equal((await f.choices()).length, 2);
});

test('a single shared original binds across matters and old selections cannot follow a session change', async t => {
  const f = await reuseSetup(t);
  const shared = f.source('studio', 'main.svg', '首页', 'design', 'project_shared');
  f.say('first', '这个页面必须复用 main.svg');
  assert.deepEqual(f.rules()[0].assets, [shared]);
  f.say('second', '必须复用 missing.svg');
  const [pending] = await f.choices();
  const selection = { ruleDigest: pending.ruleDigest, assetIds: [pending.choices[0].assetId] };
  f.store.db.prepare('UPDATE session_binding SET value=?').run(JSON.stringify({ ...f.session, dshSessionId: 'different' }));
  await assert.rejects(f.confirm(selection), { status: 403 });
  assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
});

test('unavailable and ambiguous originals block dispatch until the owner confirms an authorized version for this rule', async t => {
  const f = await reuseSetup(t);
  f.say('first', '这个页面必须复用原图');
  assert.equal(f.resolve().code, 'ASSET_CLARIFICATION_REQUIRED');
  assert.deepEqual((await f.choices())[0].choices, []);
  const dispatch = () => materialDispatch(f.runtime, {}, 'append', {
    conversationId: f.session.conversationId, selectedWorkRef: f.scope.workRef, userMessageId: 'first' });
  assert.throws(dispatch, { code: 'ASSET_CLARIFICATION_REQUIRED', status: 409 });
  const a = f.source('firstsource', 'a.svg', '初稿', 'design', 'project_shared');
  const b = f.source('secondsource', 'b.svg', '原稿', 'design', 'project_shared');
  f.say('second', '修改首页时必须复用昨日的原件');
  const [first, second] = await f.choices();
  const assetIds = [first.choices.find(item => item.path === 'b.svg').assetId];
  const input = { ruleDigest: first.ruleDigest, assetIds };
  assert.equal(first.choices.length, 2);
  assert.equal(first.choices[0].artifact, undefined);
  await assert.rejects(f.confirm({ ...input, confirmed: false }), { status: 403 });
  await assert.rejects(f.confirm(input, () => ({ source: 'gateway' })), { status: 403 });
  await assert.rejects(f.confirm({ ...input, revision: 0 }), { status: 409 });
  await assert.rejects(f.confirm({ ...input, assetIds: [sha('unregistered')] }), { status: 403 });
  await assert.rejects(f.confirm({ ...input, ruleDigest: second.ruleDigest }), { status: 403 });
  const browser = f.hub.materialGrants.authenticatedConsumer(undefined, a);
  const denied = first.choices.find(item => item.path === 'a.svg').assetId;
  f.hub.materialGrants.revokeMaterialGrant(f.hub.authorizeMaterialGrant({ ...browser, artifact: a }).grantId);
  await assert.rejects(f.confirm({ ...input, assetIds: [denied] }), { status: 403 });
  assert.equal((await f.confirm(input)).control.state, 'done');
  await assert.rejects(f.confirm(input), { status: 409 });
  assert.throws(dispatch, { code: 'ASSET_CLARIFICATION_REQUIRED' });
  await f.confirm({ ruleDigest: second.ruleDigest, assetIds: [second.choices.find(row => row.path === 'b.svg').assetId] });
  assert.equal(await f.choices(), undefined);
  assert.equal(dispatch().constraintsRequired, true);
  assert.equal(f.resolve().status, 'ok');
  assert.deepEqual(f.rules().slice(-2).map(row => row.assets), [[b], [b]]);
});

test('when two instructions are confirmed in reverse order the original mandate stays stable', async t => {
  const f = await reuseSetup(t);
  f.source('first', 'a.svg', '初稿');
  f.source('second', 'b.svg', '原稿');
  f.say('both', '修改首页时必须复用原件。第二页务必沿用《原稿》。');
  const [first] = await f.choices();
  const selected = first.choices.find(item => item.path === 'a.svg');
  assert.equal(f.rules()[1].assets[0].version.path, 'b.svg');
  await f.confirm({ ruleDigest: first.ruleDigest, assetIds: [selected.assetId] });
  const signed = await f.store.materialConstraintsForWork('page', f.scope.workRef, 1, f.hostKey);
  f.hub.bindMaterialWork({ ...binding, workRef: f.scope.workRef });
  assert.deepEqual(signed.constraints.assets.map(asset => asset.version.path), ['a.svg', 'b.svg']);
  assert.equal(f.hub.materialGrants.resolveConstraints(binding).attestation.signature, signed.signature);
});

async function derivative(t, data = '<svg id="original" width="120"/>', {
  ext = 'svg', bytes, sourcePath = 'old.' + ext, outputPath = 'result.' + ext,
  sources = (_f, original) => [original],
} = {}) {
  const f = await reuseSetup(t);
  const original = f.source('original', sourcePath, '原稿', 'page', 'matter_lineage', bytes);
  const originals = sources(f, original);
  f.say('derive', '缩放时必须复用 ' + originals.map(asset => asset.version.path).join('，'));
  const output = publish(f.root, binding, outputPath, data);
  f.hub.bindMaterialWork({ ...binding, workRef: f.scope.workRef });
  f.hub.issueBoundMaterialGrants(binding);
  const verify = (stage, outputs) => f.hub.verifyHostAttestedConstraints({ ...binding, stage, outputs });
  assert.equal(verify('dispatch'), true);
  const { instanceId, ticketId, assignmentId } = binding;
  const granted = originals.map(artifact => {
    const { immutablePath, grantId } = f.hub.authorizeMaterialGrant({ receiver: instanceId, ticketId, assignmentId, artifact });
    const identity = JSON.stringify([artifact.instanceId, artifact.ticketId, artifact.assignmentId, artifact.version]);
    return { artifact, immutablePath, grantId, sourceAssetId: sha(JSON.stringify([instanceId, ticketId, assignmentId, identity])) };
  });
  const { immutablePath, grantId, sourceAssetId } = granted.find(item => item.artifact === original);
  const origin = { sourceAssetId, sourceSha256: original.version.sha256, transformation: 'resize:120',
    outputSha256: output.version.sha256 };
  const stateDir = join(f.root, instanceId), workspace = join(stateDir, 'workspace');
  const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'));
  t.after(() => db.close());
  const stamp = { id: sha('pull'), revision: sha('revision') };
  const pulled = overrides => db.prepare('INSERT OR REPLACE INTO kv VALUES(?,?)').run('process-runtime:material-pull:' + stamp.id,
    JSON.stringify({ ticketId, assignmentId, stamp, status: 'ready', verified: Date.now(), artifacts: originals,
      files: granted.map(item => ({ ...item.artifact, path: item.immutablePath })), direct: granted.map(({ grantId }) => ({ grantId })),
      pathsByRef: Object.fromEntries(granted.map(item => [item.sourceAssetId, item.immutablePath])), ...overrides }));
  const policy = () => f.store.resolveMaterialConstraints(binding, { hostKey: f.hostKey });
  const finalize = () => f.hub.finalizeReportedArtifacts({ ...binding, stateDir });
  return { ...f, pulled, policy, verify, finalize, stateDir, workspace, immutablePath, grantId, db, original, output, origin, data, granted };
}

// A small, valid grayscale PNG keeps the input and output binary even
// though all orchestration metadata is JSON.
function png(width) {
  const uint = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(n); return bytes; };
  const chunk = (name, bytes) => {
    const payload = Buffer.concat([Buffer.from(name), bytes]);
    return Buffer.concat([uint(bytes.length), payload, uint(crc32(payload))]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([uint(width), uint(1), Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(Buffer.alloc(width + 1))), chunk('IEND', Buffer.alloc(0))]);
}

async function reportingAttempt(t, data = png(2), options = { ext: 'png', bytes: png(1) }) {
  const f = await derivative(t, data, options);
  const { instanceId, ticketId, assignmentId } = binding;
  const { workspace, stateDir, output } = f;
  const path = output.version.path, file = join(workspace, path);
  const index = join(stateDir, 'task-files.json'), staged = readFileSync(index);
  rmSync(index);
  const events = [], agent = { session: { snapshotEvents: () => events } };
  const report = { state: 'ready', artifacts: [{ path }] };
  const invocation = { name: 'orchestrator_report', agent, callId: 'report', arguments: report };
  const worker = { id: 'worker', agent, role: 'worker', cwd: workspace, assignmentId, policy: { ticketId, assignmentId },
    toolInvocations: new Map([[invocation.callId, invocation.name]]) };
  f.instances.set(instanceId, { config: { instanceId, stateDir }, native: { bindings: new Map([[worker.id, worker]]),
    nativeInvocations: new Map([[invocation, { name: invocation.name, sessionId: worker.id }]]) } });
  f.db.prepare("UPDATE ticket SET value=json_set(value, '$.assignments[0].state', 'running')").run();
  f.pulled();
  const call = (name, args, { isError = false, text = '', meta, time = Date.now() } = {}) => {
    const seq = events.length + 1, callId = 'call-' + seq;
    events.push({ type: 'tool/call', seq, time, data: { name, callId, arguments: JSON.stringify(args) } },
      { type: 'tool/result', seq: seq + 1, time, sourceEventSeqs: [seq],
        data: { meta, message: { toolCallId: callId, isError, content: [{ type: 'text', text }] } } });
  };
  // A synthetic successful conversion must write its bytes between the
  // call and result. A plain call alone deliberately has no file effect.
  const convert = (name, args, { destination = args.output ?? args.output_path ?? path, bytes = data, ...result } = {}) => {
    call(name, args, result);
    const completed = events.pop();
    writeFileSync(join(workspace, destination), bytes);
    events.push({ ...completed, time: Date.now() });
  };
  const stage = bytes => {
    writeFileSync(file, bytes);
    const version = { path, sha256: sha(bytes), size: bytes.length };
    return { ...binding, version: { ...version, bundle: sha(JSON.stringify([version])) } };
  };
  stage(data);
  const commit = () => {
    f.instances.delete(instanceId);
    writeFileSync(index, staged);
    f.db.prepare("UPDATE ticket SET value=json_set(value, '$.assignments[0].state', 'ended')").run();
    return f.finalize();
  };
  const register = (candidate = output) => f.verify('registration', [candidate]);
  return { ...f, call, convert, report, events, path, file, register, stage, commit };
}

test('R4-08 binary registration checks the actual read, result order, target and foreground exit before signing', async t => {
  const f = await reportingAttempt(t);
  const read = { file_path: f.immutablePath };
  const transform = { command: 'magick "' + f.immutablePath + '" -resize 2x1 ' + f.path };
  const blocked = () => {
    assert.throws(() => f.register(), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  };
  f.report.artifacts[0].derivedFromAsset = f.origin;
  f.convert('bash', transform);
  blocked();
  f.call('read_image', read, { isError: true });
  f.convert('bash', transform);
  blocked();
  f.call('read_image', read);
  f.convert('bash', transform);
  // Concurrent starts cannot use a read which completed after the transform started.
  [f.events[7], f.events[8]] = [f.events[8], f.events[7]];
  blocked();
  f.call('bash', { command: transform.command + '.unrelated' });
  blocked();
  for (const result of [{ isError: true }, { text: '[exit code: 2]' }, { text: '[timed out after 50ms]' },
    { text: '[still running after 100ms]' }, { meta: { exitCode: 1 } }]) {
    f.call('bash', transform, result);
    blocked();
  }
  f.call('bash', { ...transform, run_in_background: true }, { meta: { jobId: 'resize' } });
  blocked();
  f.convert('bash', transform);
  blocked();
  f.events.push({ type: 'job/settled', time: Date.now(), data: { jobId: 'resize' } });
  blocked();
  f.convert('bash', transform);
  assert.equal(f.register(), true);
  assert.equal(f.register(), true);
  const { reuseProof, provenance } = f.policy();
  assert.deepEqual(reuseProof.evidence.outputs, [f.output]);
  assert.equal(provenance[0].transformation, 'bash');
  assert.match(provenance[0].stepsDigest, /^[a-f0-9]{64}$/);
  f.call('bash', transform, { isError: true });
  assert.throws(() => f.register(), isBlocked);
});

test('R4-08 write and image tools must produce the reported binary from this assignment’s authorized read', async t => {
  const f = await reportingAttempt(t);
  const resource = 'ticket/' + binding.ticketId + '/material/' + sha('revision') + '.' + sha('pull') + '.' + f.origin.sourceAssetId;
  const transform = { input_path: f.immutablePath, output_path: f.path, width: 2 };
  f.call('orchestrator_read', { resource: resource + '0' });
  f.convert('resize_image', transform);
  assert.throws(() => f.register(), isBlocked);
  f.call('orchestrator_read', { resource });
  f.convert('resize_image', { ...transform, input_path: 'unrelated.png' });
  assert.throws(() => f.register(), isBlocked);
  f.call('write', { file_path: f.path, encoding: 'base64', content: png(5).toString('base64') });
  assert.throws(() => f.register(), isBlocked);
  f.call('write', { file_path: f.path, encoding: 'base64', content: f.data.toString('base64') });
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);

  const valid = await reportingAttempt(t);
  valid.call('orchestrator_read', { resource });
  valid.convert('resize_image', { ...transform, input_path: resource });
  assert.equal(valid.register(), true);
  assert.equal(valid.policy().provenance[0].transformation, 'resize_image');
  valid.hub.materialGrants.revokeMaterialGrant(valid.grantId);
  assert.throws(() => valid.register(), isBlocked);
});

test('R5-03 a read and a matching write, a source hint or a comment cannot establish derivation', async t => {
  const f = await reportingAttempt(t, 'hello', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.txt' });
  f.call('read_image', { file_path: f.immutablePath });
  const input = '"' + f.immutablePath + '"';
  for (const [name, args] of [
    ['write', { file_path: f.path, content: f.data }],
    ['bash', { command: 'echo hello > hero.txt # magick ' + input }],
    ['bash', { command: 'echo ' + input + ' > hero.txt' }],
    ['bash', { command: 'magick another.png hero.txt # ' + input }],
    ['bash', { command: 'magick another.png hero.txt --comment=' + input }],
    ['bash', { command: 'magick ' + input + ' other.png # hero.txt' }],
    ['bash', { command: 'magick ' + input + ' other.png; echo hello > hero.txt' }],
    ['pwsh', { command: 'Write-Output "hello" > hero.txt # ' + input }],
    ['resize_image', { output: f.path }],
    ['transform', { output: f.path, sourceSha256: f.origin.sourceSha256 }],
  ]) {
    f.events.length = 2;
    f.call(name, args);
    for (const hint of [f.immutablePath, f.origin, undefined]) {
      f.report.artifacts[0].derivedFromAsset = hint;
      assert.throws(() => f.register(), isBlocked, JSON.stringify(args));
      assert.equal(f.policy().reuseProof, undefined);
    }
  }
});

test('R6-03 text requires a replayed edit even with an exact input, output and reported transformation', async t => {
  const f = await reportingAttempt(t, 'new heading', { bytes: 'old heading', sourcePath: 'original.txt', outputPath: 'hero.txt' });
  f.call('read', { file_path: f.immutablePath });
  f.report.artifacts[0].derivedFromAsset = f.origin;
  const input = '"' + f.immutablePath + '"';
  for (const [name, args] of [
    ...['head -n 1', 'diff', 'cat', 'sed -n 1p'].map(program => ['bash', { command: program + ' ' + input + ' hero.txt' }]),
    ['pwsh', { command: 'Compare-Object ' + input + ' hero.txt' }],
    ['bash', { command: 'magick ' + input + ' -resize 2x1 hero.txt' }],
    ['pwsh', { command: 'sips -Z 40 ' + input + ' --out hero.txt' }],
    ['transform_document', { input_path: f.immutablePath, output_path: f.path }],
    ['write', { file_path: f.path, content: f.data }],
  ]) {
    f.events.length = 2;
    f.call(name, args);
    assert.throws(() => f.register(), isBlocked, JSON.stringify(args));
    assert.equal(f.policy().reuseProof, undefined);
  }
  f.events.length = 2;
  f.call('edit', { file_path: f.path, old_string: 'old', new_string: 'new' });
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
  assert.equal(f.policy().provenance[0].transformation, 'edit');
});

test('R6-03 UTF-8 crossing a chunk boundary cannot pass as media by size or filename', async t => {
  const suffix = 'x'.repeat(2 * 1024 * 1024);
  const block = 'a'.repeat(65535) + '原图';
  const f = await reportingAttempt(t, block + 'new' + suffix, { ext: 'png', bytes: block + 'old' + suffix });
  f.call('read_image', { path: f.immutablePath });
  f.convert('resize_image', { input: f.immutablePath, output: f.path });
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R5-03 literal input and output in a completed processing command support a binary proof', async t => {
  for (const [name, program] of [['bash', '/usr/bin/magick'], ['bash', 'convert'], ['pwsh', 'magick.exe']]) {
    const f = await reportingAttempt(t);
    f.call('read_image', { path: f.immutablePath });
    f.convert(name, { command: program + ' "' + f.immutablePath + '" -resize 2x1 "./' + f.path + '" # resize' });
    assert.equal(f.register(), true);
    assert.equal(f.policy().provenance[0].transformation, name);
    assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
  }
});

const inspectionLimit = { status: 409, message: '这次成果核对超出限制，请缩小文件或分批交付。' };
function expectInspectionLimit(f) {
  assert.throws(() => f.store.inspectDerivedDeliverable(binding, [f.original], 'registration', [f.output]), inspectionLimit);
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
}

test('R5-03 edit cannot sign binary, oversized input or oversized output, even with claimed provenance', async t => {
  const binary = await reportingAttempt(t);
  binary.call('read_image', { file_path: binary.immutablePath });
  binary.call('edit', { file_path: binary.path, old_string: 'a', new_string: 'b' });
  assert.throws(() => binary.register(), isBlocked);
  assert.equal(binary.policy().reuseProof, undefined);
  binary.convert('resize_image', { input: binary.immutablePath, output: binary.path });
  assert.throws(() => binary.register(), isBlocked);
  assert.equal(binary.policy().reuseProof, undefined);
  const big = 'a'.repeat(2097153);
  for (const [bytes, result] of [[big, 'b'], ['b', big]]) {
    const f = await reportingAttempt(t, result, { ext: 'txt', bytes });
    f.report.artifacts[0].derivedFromAsset = f.origin;
    f.call('read', { file_path: f.immutablePath });
    f.call('edit', { file_path: f.path, old_string: 'a', new_string: 'b' });
    expectInspectionLimit(f);
  }
});

test('R5-03 every edit and every binary transformation counts toward the 200-step allowance across reads', async t => {
  const f = await reportingAttempt(t, 'b!', { ext: 'txt', bytes: 'a!' });
  const image = await reportingAttempt(t);
  for (let i = 0; i < 201; i++) {
    if (i === 0 || i === 200) {
      f.call('read', { file_path: f.immutablePath });
      image.call('read_image', { path: image.immutablePath });
    }
    f.call('edit', { file_path: f.path, old_string: i % 2 ? 'b' : 'a', new_string: i % 2 ? 'a' : 'b' });
    image.convert('crop', { input: image.immutablePath, output: image.path, width: i + 1 });
  }
  expectInspectionLimit(f);
  expectInspectionLimit(image);
});

test('R5-07 replay starts at the first read and includes edits on both sides of a second read', async t => {
  const f = await reportingAttempt(t, 'fresh news', { ext: 'txt', bytes: 'old headline' });
  f.call('read', { file_path: f.immutablePath });
  f.call('edit', { file_path: f.path, old_string: 'old', new_string: 'fresh' });
  f.call('read', { file_path: f.immutablePath });
  f.call('edit', { file_path: f.path, old_string: 'headline', new_string: 'news' });
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
  assert.deepEqual(f.commit(), [f.output]);
  assert.equal(f.verify('verification', [f.output]), true);
});

test('R5-07 a second read cannot hide incompatible edits, a rewrite or an exhausted text allowance', async t => {
  const f = await reportingAttempt(t, 'fresh headline', { ext: 'txt', bytes: 'old headline' });
  for (const [name, args] of [
    ['edit', { old_string: 'old', new_string: 'first' }],
    ['write', { content: 'old headline' }],
    ['transform_document', { input: f.immutablePath, output_path: f.path }],
  ]) {
    f.events.length = 0;
    f.call('read', { file_path: f.immutablePath });
    f.call(name, { file_path: f.path, ...args });
    f.call('read', { file_path: f.immutablePath });
    f.call('edit', { file_path: f.path, old_string: 'old', new_string: 'fresh' });
    assert.throws(() => f.register(), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  }
  const suffix = '.'.repeat(1024 * 1024);
  const large = await reportingAttempt(t, 'b' + suffix, { ext: 'txt', bytes: 'a' + suffix });
  for (let i = 0; i < 7; i++) {
    large.call('read', { file_path: large.immutablePath });
    large.call('edit', { file_path: large.path, old_string: i % 2 ? 'b' : 'a', new_string: i % 2 ? 'a' : 'b' });
  }
  expectInspectionLimit(large);
});

test('R6-03 inspections, scripts, chained commands and misplaced converter arguments cannot prove a binary transformation', async t => {
  const f = await reportingAttempt(t, png(2), { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.png' });
  const input = '"' + f.immutablePath + '"';
  f.call('read_image', { file_path: f.immutablePath });
  f.report.artifacts[0].derivedFromAsset = f.origin;
  const commands = [
    ...['head -n 1', 'diff', 'cat', 'sed -n 1p', 'sha256sum', 'cp', 'identify', 'ffprobe', 'magick identify',
      'magick compare', 'python3 resize.py', './resize.ps1'].map(program => program + ' ' + input + ' hero.png'),
    'magick ' + input + ' -resize 2x1 other.png # hero.png',
    'magick other.png -resize 2x1 hero.png # ' + input,
    'magick hero.png -resize 2x1 ' + input,
    'magick -resize 2x1 ' + input + ' hero.png',
    'magick ' + input + ' hero.png -resize 2x1 other.png',
    'magick ' + input + ' -resize 2x1 hero.png; true',
    'magick ' + input + ' -resize 2x1 hero.png | cat',
    'true && magick ' + input + ' -resize 2x1 hero.png',
    'magick ' + input + ' -resize $(echo 2x1) hero.png',
    'sips -g pixelWidth ' + input + ' hero.png',
    'sips -g pixelWidth ' + input + ' --out hero.png',
    'sips -z 1 2 hero.png --out ' + input,
    'sips --verify ' + input + ' hero.png',
    'ffmpeg -i hero.png -f null ' + input,
    'ffmpeg -i ' + input + ' -i hero.png',
    'ffmpeg -i ' + input + ' -f null hero.png',
    'ffmpeg -i ' + input + ' -filters -hide_banner hero.png',
    'sips ' + input + ' -- --out hero.png',
    'ffmpeg -i ' + input + ' -i hero.png -f null -',
    'ffmpeg ' + input + ' -vf scale=2:1 hero.png',
    'cwebp -q 80 ' + input + ' hero.png',
    'pngquant --output ' + input + ' hero.png',
    'qpdf --show-pages ' + input + ' hero.png',
  ];
  for (const command of commands) {
    f.events.length = 2;
    f.call('bash', { command });
    assert.throws(() => f.register(), isBlocked, command);
    assert.equal(f.policy().reuseProof, undefined, command);
  }
  f.events.length = 2;
  f.call('pwsh', { command: 'Compare-Object ' + input + ' hero.png' });
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R6-03 converter events must bind the granted input and the explicit or positional destination', async t => {
  const f = await reportingAttempt(t, png(2), { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.png' });
  const input = '"' + f.immutablePath + '"';
  f.call('read_image', { file_path: f.immutablePath });
  // Exercise argument roles against the same binary pair. Discard the staged
  // proof after each observation so a previous success can never satisfy it.
  for (const command of [
    '/usr/bin/sips -z 1 2 ' + input + ' --out ./hero.png',
    'sips -Z 2 ' + input + ' -o "' + f.file + '"',
    'magick ' + input + ' -resize 2x1 hero.png # done',
    'convert ' + input + ' -scale 2x1 hero.png',
    'ffmpeg -y -i ' + input + ' -vf scale=2:1 hero.png',
    'cwebp -q 80 ' + input + ' -o hero.png',
    'dwebp ' + input + ' -o hero.png',
    'pngquant --output hero.png ' + input,
    'oxipng -o 2 --out hero.png ' + input,
    'jpegtran ' + input + ' -o hero.png',
    'avifenc ' + input + ' hero.png',
    'qpdf --linearize ' + input + ' hero.png',
    'gs -sDEVICE=pdfwrite ' + input + ' -sOutputFile=hero.png',
    'pdftoppm -png ' + input + ' hero.png',
  ]) {
    f.events.length = 2;
    f.convert('bash', { command });
    assert.doesNotThrow(() => assert.equal(f.register(), true), command);
    const { reuseProof, provenance } = f.policy();
    assert.deepEqual(reuseProof.evidence.outputs, [f.output], command);
    assert.equal(provenance[0].sourceSha256, f.original.version.sha256, command);
    assert.equal(provenance[0].transformation, 'bash', command);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
  }
});

test('R6-03 dedicated converters need separate input and output fields and later inspections leave a valid proof intact', async t => {
  const f = await reportingAttempt(t, png(2), { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.png' });
  const pair = { input_path: f.immutablePath, output_path: f.path };
  f.call('read_image', { file_path: f.immutablePath });
  for (const [name, args] of [
    ...['read_file', 'view_image', 'inspect_image', 'compare_images', 'hash_file', 'search', 'probe'].map(name => [name, pair]),
    ['resize_image', { input: f.immutablePath, file_path: f.path }],
    ['resize_image', { input: f.immutablePath, path: f.path }],
    ['resize_image', { input: f.immutablePath, target: f.path }],
    ['resize_image', { output: f.path }],
    ['resize_image', { input: f.file, output: f.path }],
  ]) {
    f.events.length = 2;
    f.call(name, args);
    assert.throws(() => f.register(), isBlocked, name + ' ' + JSON.stringify(args));
    assert.equal(f.policy().reuseProof, undefined);
  }
  f.events.length = 2;
  f.convert('resize_image', { ...pair, width: 2 });
  assert.equal(f.register(), true);
  const { provenance, reuseProof } = f.policy();
  assert.equal(provenance[0].transformation, 'resize_image');
  assert.deepEqual(reuseProof.evidence.outputs, [f.output]);
  f.call('read', { file_path: f.file });
  f.call('read_image', { path: f.path });
  f.call('bash', { command: 'head -n 1 notes.txt' });
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().provenance, provenance);
  // Only the registered read tools may name the output after conversion.
  for (const [name, args] of [
    ['bash', { command: 'head -n 1 "' + f.immutablePath + '" hero.png' }],
    ['bash', { command: 'diff "' + f.immutablePath + '" hero.png' }],
    ['compare_images', pair],
  ]) {
    const end = f.events.length;
    f.call(name, args);
    assert.throws(() => f.register(), isBlocked);
    f.events.length = end;
  }
  f.call('write', { file_path: f.path, content: f.data.toString('base64'), encoding: 'base64', ...pair });
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
  f.convert('resize_image', { ...pair, width: 2 });
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

function malformedCall(f, name, raw = '{"path":', error) {
  f.call(name, {}, { isError: true });
  f.events.at(-2).data.arguments = raw;
  if (error) f.events.at(-1).data.error = error;
}

test('R9-05 malformed read arguments cannot prove a read or poison a later successful report', async t => {
  const f = await reportingAttempt(t);
  const convert = () => f.convert('resize_image', { input: f.immutablePath, output: f.path });
  malformedCall(f, 'read');
  convert();
  assert.equal(f.store.inspectDerivedDeliverable(binding, [f.original], 'registration', [f.output]), null);
  assert.throws(() => f.register(), isBlocked);
  f.call('read_image', { file_path: f.immutablePath });
  convert();
  for (const name of ['read', 'read_image', 'grep', 'glob', 'list', 'search', 'orchestrator_read', 'orchestrator_report'])
    malformedCall(f, name);
  for (const [name, code] of [['ToolArgsError', 'INVALID_ARGS'], ['ToolNotFoundError', 'UNKNOWN_TOOL'],
    ['AbortError', 'ABORTED_BEFORE_DISPATCH']]) malformedCall(f, 'write', '{"path":', { name, code });
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
  malformedCall(f, 'write', '{"path":', { name: 'ToolArgsError', code: 'INVALID_ARGS' });
  f.events.at(-1).sourceEventSeqs = [];
  assert.throws(() => f.register(), isBlocked);
});

test('R9-05 an unknown writer fences an overlapping conversion until a fresh read and retry', async t => {
  const f = await reportingAttempt(t);
  const read = () => f.call('read_image', { file_path: f.immutablePath });
  const convert = () => f.convert('resize_image', { input: f.immutablePath, output: f.path });
  for (const name of ['write', 'edit', 'bash', 'pwsh', 'undocumented']) {
    f.events.length = 0;
    read();
    malformedCall(f, name);
    const failed = f.events.pop();
    convert();
    assert.throws(() => f.register(), isBlocked, name);
    f.events.push(failed);
    assert.throws(() => f.register(), isBlocked, name);
    assert.equal(f.policy().reuseProof, undefined);
    read();
    convert();
    assert.equal(f.register(), true, name);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
  }
});

test('R9-05 text retries require a new verified read after the last malformed write', async t => {
  const f = await reportingAttempt(t, 'new title', { ext: 'txt', bytes: 'old title' });
  const read = () => f.call('read', { file_path: f.immutablePath });
  const edit = word => f.call('edit', { file_path: f.path, old_string: 'old', new_string: word });
  read();
  edit('draft');
  malformedCall(f, 'write', '{"file_path":"' + f.path + '","content":');
  edit('new');
  assert.throws(() => f.register(), isBlocked);
  read();
  edit('new');
  assert.equal(f.register(), true);
  assert.equal(f.policy().provenance[0].transformation, 'edit');
});

test('R10-04 a verified pre-dispatch error with valid JSON never interrupts a replayed text edit', async t => {
  const f = await reportingAttempt(t, 'new title', { bytes: 'old title', sourcePath: 'draft.txt', outputPath: 'hero.txt' });
  f.call('read', { file_path: f.immutablePath });
  for (const [name, code] of [['ToolArgsError', 'INVALID_ARGS'], ['AbortError', 'ABORTED_BEFORE_DISPATCH']]) {
    f.events.length = 2;
    const rejected = () => {
      const args = { file_path: './hero.txt' };
      if (name === 'AbortError') args.content = 'not written';
      f.call('write', args, { isError: true });
      f.events.at(-1).data.error = { name, code };
    };
    rejected();
    f.call('edit', { file_path: f.path, old_string: 'old', new_string: 'new' });
    rejected();
    assert.equal(f.register(), true, code);
    assert.equal(f.policy().provenance[0].transformation, 'edit');
    assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
  }
});

test('R10-04 runtime failures, unlinked errors and registered shell jobs still fence possible writes', async t => {
  const f = await reportingAttempt(t, 'new title', { bytes: 'old title', sourcePath: 'draft.txt', outputPath: 'hero.txt' });
  f.call('read', { file_path: f.immutablePath });
  f.call('edit', { file_path: f.path, old_string: 'old', new_string: 'new' });
  const blocked = label => {
    assert.throws(() => f.register(), isBlocked, label);
    assert.equal(f.policy().reuseProof, undefined);
  };
  for (const [name, code, linked] of [
    ['Error', 'EACCES', true], ['Error', 'ENOSPC', true], ['AbortError', 'ABORTED', true],
    ['Error', 'INVALID_ARGS', true], ['ToolArgsError', 'INVALID_ARGS', false],
  ]) {
    f.events.length = 4;
    f.call('write', { file_path: './hero.txt', content: 'replacement' }, { isError: true });
    const result = f.events.at(-1);
    result.data.error = { name, code };
    if (!linked) result.sourceEventSeqs = [1];
    blocked(code);
  }
  f.events.length = 4;
  const command = 'cp draft.txt hero.txt';
  f.call('bash', { command }, { text: '[exit code: 1]', meta: { exitCode: 1 } });
  blocked('non-zero exit');
  f.events.length = 4;
  f.call('bash', { command }, { isError: true });
  const result = f.events.pop(), callId = result.data.message.toolCallId;
  result.data.error = { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' };
  const job = { jobId: 'bash-write', owner: 'worker', kind: 'bash', label: command,
    toolCall: { callId, rootCallId: callId }, startedAt: Date.now() };
  f.events.push(jobEvent('job/registered', job), result);
  blocked('registered');
  f.events.push(jobEvent('job/settled', job));
  blocked('settled');
  f.events.splice(5); // Keep only the original shell call before restoring its result.
  result.data.meta = { jobId: job.jobId };
  f.events.push(result);
  blocked('job in result metadata');
  result.data.meta = { exitCode: 1 };
  blocked('exit status contradicts dispatch error');
});

test('R9-06 path tokens distinguish independent targets and still fence exact names and nested aliases', async t => {
  const f = await reportingAttempt(t, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  f.call('read_image', { path: f.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output: f.path });
  for (const [name, args] of [
    ['write', { path: 'dark-hero.svg', content: 'unrelated' }],
    ['external_tool', { options: { files: ['./dark-hero.svg', 'hero.svg.bak'] } }],
    ['external_tool', { description: 'copy /tmp/dark-hero.svg to hero.svg.bak' }],
    ['bash', { command: 'cp banner.svg "./dark-hero.svg"' }],
    ['pwsh', { command: 'Get-Item "hero.svg.bak"' }],
    ['bash', { command: 'cat notes.svg > hero.svg.bak' }],
    ['bash', { command: 'cat /tmp/hero.svg' }],
    ['pwsh', { command: 'echo "C:\\tmp\\hero.svg"' }],
  ]) f.call(name, args);
  malformedCall(f, 'write', '{"file_path":"dark-hero.svg","content":');
  malformedCall(f, 'vectorize_image', '{"input":"logo.png","output":"dark-hero.svg","options":');
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
  const count = f.events.length;
  for (const key of ['path', 'file_path', 'target', 'output', 'outputPath', 'destination', 'dest', 'to']) {
    f.events.length = count;
    f.call('external_tool', { options: { [key]: '.\\hero.svg' } }, { isError: true });
    assert.throws(() => f.register(), isBlocked, key);
  }
  for (const command of ['cat "' + f.file + '"', 'echo "hero.svg"', 'echo file=hero.svg', 'echo "' + f.file.replaceAll('/', '\\') + '"',
    'cat banner.svg>hero.svg', 'echo HERO.SVG']) {
    f.events.length = count;
    f.call('bash', { command });
    assert.throws(() => f.register(), isBlocked, command);
  }
  f.events.length = count;
  malformedCall(f, 'external_tool', '{"path":"banner.png","output":');
  assert.throws(() => f.register(), isBlocked);
  f.events.length = count;
  malformedCall(f, 'write', '{"file_path":"hero.svg","content":');
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

function jobEvent(type, job, extra) {
  return { type, time: Date.now(), data: { ...job, ...(type === 'job/settled'
    ? { status: 'completed', producerReported: true, cause: 'producer', detail: 'exit code: 0' } : {}), ...extra } };
}

test('R8-02 shell lifetimes include settlement, even when the write started before the foreground conversion', async t => {
  const f = await reportingAttempt(t);
  const command = 'cp other.png ' + f.path;
  const convert = () => f.convert('bash', { command: 'magick "' + f.immutablePath + '" -resize 2x1 ' + f.path });
  const blocked = () => {
    assert.throws(() => f.register(), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  };
  f.call('bash', { command });
  const result = f.events.pop(), callId = result.data.message.toolCallId;
  const job = { jobId: 'bash-bg', kind: 'bash', owner: 'worker', startedAt: Date.now(),
    toolCall: { callId, rootCallId: callId }, label: command };
  f.events.push(jobEvent('job/registered', job), result);
  f.call('read_image', { path: f.immutablePath });
  convert();
  const overwritten = f.stage(png(8));
  assert.throws(() => f.register(overwritten), isBlocked);
  f.stage(png(2));
  for (const mismatch of [{ jobId: 'other' }, { toolCall: { callId: 'other' } }, { owner: 'other' },
    { startedAt: job.startedAt + 1 }, { cause: 'teardown', producerReported: false }]) {
    f.events.splice(3, 0, jobEvent('job/settled', job, mismatch));
    blocked();
    f.events.splice(3, 1);
  }
  f.events.splice(-1, 0, jobEvent('job/settled', job));
  blocked(); // The write finished during conversion.
  f.events.push(f.events.splice(-2, 1)[0]);
  blocked(); // The write finished after conversion.
  // A fresh foreground conversion can itself register and settle a native
  // shell job before the successful tool result.
  convert();
  const foreground = f.events.at(-2).data;
  const own = { ...job, jobId: 'bash-fg', toolCall: { callId: foreground.callId, rootCallId: foreground.callId },
    label: JSON.parse(foreground.arguments).command };
  f.events.at(-1).data.meta = { jobId: own.jobId, sha256: f.output.version.sha256 };
  f.events.splice(-1, 0, jobEvent('job/registered', own), jobEvent('job/settled', own));
  foreground.outputSha256 = overwritten.version.sha256;
  blocked();
  foreground.outputSha256 = f.output.version.sha256;
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
});

test('R8-02 background markers and standalone jobs fence a report even without a matching tool result', async t => {
  const f = await reportingAttempt(t);
  const command = 'node generate.js';
  const convert = () => f.convert('resize_image', { input: f.immutablePath, output: f.path });
  f.call('read_image', { file_path: f.immutablePath });
  for (const [args, result] of [
    [{ run_in_background: true }, {}], [{}, { meta: { jobId: 'copy' } }],
    [{}, { text: 'started background job copy' }], [{}, { text: '[still running after 10ms; moved to background job copy]' }],
  ]) {
    f.events.length = 2;
    f.call('pwsh', { command, ...args }, result);
    convert();
    assert.throws(() => f.register(), isBlocked);
  }
  f.events.length = 2;
  f.call('bash', { command: 'cp banner.png ' + f.path });
  f.events.pop();
  const pending = { jobId: 'copy-pending', kind: 'bash', callId: f.events.at(-1).data.callId };
  f.events.push(jobEvent('job/registered', pending));
  convert();
  assert.throws(() => f.register(), isBlocked);
  f.events.push(jobEvent('job/settled', pending));
  assert.throws(() => f.register(), isBlocked);
  f.events.length = 2;
  const job = { jobId: 'copy', kind: 'pwsh', toolCallId: 'missing', label: command };
  f.events.push(jobEvent('job/registered', job));
  convert();
  assert.throws(() => f.register(), isBlocked);
  f.events.push(jobEvent('job/settled', job));
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
  convert();
  assert.equal(f.register(), true);
});

test('R8-02 a background writer overlapping the first text read invalidates even byte-exact replay', async t => {
  const f = await reportingAttempt(t, 'new headline', { ext: 'txt', bytes: 'old headline' });
  f.call('bash', { command: 'cat other.txt > ' + f.path }, { text: 'started background job text-copy' });
  f.call('read', { path: f.immutablePath });
  f.events.push(jobEvent('job/settled', { jobId: 'text-copy' }));
  f.call('edit', { file_path: f.path, old_string: 'old', new_string: 'new' });
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
  f.events.splice(2, 0, f.events.splice(4, 1)[0]);
  assert.equal(f.register(), true);
});

test('R8-06 a failed report and a new report call leave the verified transform intact', async t => {
  const f = await reportingAttempt(t);
  const resource = 'ticket/' + binding.ticketId + '/material/' + sha('revision') + '.' + sha('pull') + '.' + f.origin.sourceAssetId;
  f.call('orchestrator_read', { resource });
  f.convert('resize_image', { input: f.immutablePath, output: f.path }, { meta: { outputSha256: f.output.version.sha256 } });
  f.call('orchestrator_report', f.report, { isError: true, text: 'retry' });
  f.call('orchestrator_result_review', { artifacts: f.report.artifacts });
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
  f.call('write', { file_path: f.path, content: 'overwrite' }, { isError: true });
  assert.throws(() => f.register(), isBlocked);
});

test('R8-02 a launch message quoted inside an original is data, not a shell job', async t => {
  const text = 'started background job example';
  const f = await reportingAttempt(t, text + '!', { ext: 'txt', bytes: text });
  f.call('read', { path: f.immutablePath }, { text });
  f.call('edit', { file_path: f.path, old_string: 'example', new_string: 'example!' });
  assert.equal(f.register(), true);
  assert.equal(f.policy().provenance[0].transformation, 'edit');
});

test('R7-03 an explicit input and output cannot turn an unregistered tool into a converter', async t => {
  const f = await reportingAttempt(t);
  f.call('read_image', { path: f.immutablePath });
  f.report.artifacts[0].derivedFromAsset = f.origin;
  const pair = { input: f.immutablePath, output: f.path };
  for (const name of ['image_compare', 'image_info', 'inspect_image', 'probe_image', 'copy_file', 'arbitrary_tool']) {
    f.events.length = 2;
    f.call(name, pair, { meta: { outputSha256: f.output.version.sha256 } });
    assert.throws(() => f.register(), isBlocked, name);
    assert.equal(f.policy().reuseProof, undefined);
  }
});

test('R7-03 shell and dedicated conversions cannot sign later overwrites or partial writes', async t => {
  const f = await reportingAttempt(t, png(2), { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.png' });
  f.call('read_image', { path: f.immutablePath });
  for (const [name, args] of [
    ['bash', { command: 'magick "' + f.immutablePath + '" -resize 2x1 hero.png' }],
    ['resize_image', { input: f.immutablePath, output: f.path, width: 2 }],
  ]) {
    f.events.length = 2;
    f.convert(name, args);
    assert.equal(f.register(), true);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
    // The staged version and live bytes agree. The last writer does not.
    const replaced = f.stage(png(7));
    f.events[3].data.meta = { outputSha256: f.output.version.sha256 };
    assert.throws(() => f.register(replaced), isBlocked);
    delete f.events[3].data.meta;
    for (const [writer, params, result] of [
      ['bash', { command: 'cp /work/banner.png hero.png' }],
      ['bash', { command: 'cat /work/banner.png > ./hero.png' }],
      ['bash', { command: 'mv /work/banner.png "' + f.file + '"' }],
      ['bash', { command: 'dd if=/work/banner.png of=hero.png' }, { isError: true }],
      ['bash', { command: 'tee hero.png' }, { meta: { timedOut: true } }],
      ['pwsh', { command: 'Copy-Item banner.png hero.png' }, { meta: { exitCode: 2 } }],
      ['bash', { command: 'python rebuild.py' }],
      ['bash', { command: 'node regenerate.mjs' }, { isError: true }],
      ['bash', { command: 'bash replace.sh' }],
      ['bash', { command: 'cp banner.png "$DESTINATION"' }],
      ['external_tool', { options: { files: [f.file] } }, { isError: true }],
      ['arbitrary_tool', { description: 'restore ./hero.png' }],
    ]) {
      f.events.length = 4;
      f.call(writer, params, result);
      assert.throws(() => f.register(replaced), isBlocked, name + ' then ' + JSON.stringify(params));
      assert.equal(f.policy().reuseProof, undefined);
    }
    // A partial overwrite may finish before the converter result arrives.
    f.events.length = 4;
    f.call('bash', { command: 'cp banner.png hero.png' }, { isError: true });
    const result = f.events.splice(3, 1)[0];
    f.events.push(result);
    assert.throws(() => f.register(replaced), isBlocked);
    f.events.splice(4, 1); // A tool with no result can still have written partial output.
    assert.throws(() => f.register(replaced), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  }
});

test('R7-03 a later reference to just the basename of a nested output is enough to block publication', async t => {
  const f = await reportingAttempt(t);
  const path = 'assets/hero.png';
  mkdirSync(join(f.workspace, 'assets'));
  writeFileSync(join(f.workspace, path), f.data);
  f.report.artifacts[0].path = path;
  const version = { path, sha256: sha(f.data), size: f.data.length };
  const nested = { ...binding, version: { ...version, bundle: sha(JSON.stringify([version])) } };
  f.call('read_image', { file_path: f.immutablePath });
  f.convert('crop_image', { input_path: f.immutablePath, output_path: path });
  f.call('write', { file_path: 'notes.txt', content: 'summary' });
  f.call('bash', { command: 'cp notes.txt notes-copy.txt' });
  f.call('bash', { command: 'cat notes.txt > summary.txt' });
  assert.equal(f.register(nested), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: nested.version.bundle }), 1);
  f.call('external_tool', { args: ['replace', 'hero.png'] });
  assert.throws(() => f.register(nested), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R7-03 conversion result hashes must all agree with the reported file and later reads are harmless', async t => {
  const f = await reportingAttempt(t, '<svg width="2"/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  f.call('read_image', { path: f.immutablePath });
  const actual = f.output.version.sha256, wrong = sha('different output');
  for (const receipt of [
    { meta: { outputSha256: wrong } }, { meta: { sha256: wrong } },
    { outputSha256: wrong }, { sha256: wrong },
    { meta: { outputSha256: actual }, sha256: wrong },
    { meta: { sha256: wrong }, outputSha256: actual },
  ]) {
    f.events.length = 2;
    f.convert('vectorize_image', { input: f.immutablePath, output: f.path });
    Object.assign(f.events.at(-1).data, receipt);
    assert.throws(() => f.register(), isBlocked, JSON.stringify(receipt));
    assert.equal(f.policy().reuseProof, undefined);
  }
  f.events.length = 2;
  f.convert('vectorize_image', { input: f.immutablePath, output: f.path }, { meta: { outputSha256: actual } });
  f.events.at(-1).data.sha256 = actual;
  f.call('read', { file_path: f.file });
  f.call('read_image', { path: f.path });
  f.call('orchestrator_read', { resource: 'ticket/create/artifacts/' + f.path });
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
  assert.equal(f.policy().provenance[0].transformation, 'vectorize_image');
});

test('R7-03 non-edit touches before or after a replayed text edit invalidate matching bytes', async t => {
  const f = await reportingAttempt(t, 'new heading', { bytes: 'old heading', sourcePath: 'original.txt', outputPath: 'hero.txt' });
  const edit = () => f.call('edit', { file_path: f.path, old_string: 'old', new_string: 'new' });
  f.call('read', { file_path: f.immutablePath });
  for (const editFirst of [true, false]) {
    for (const [name, args] of [
      ['bash', { command: 'cat copied.txt > hero.txt' }],
      ['pwsh', { command: 'Copy-Item banner.txt ./hero.txt' }],
      ['unregistered_tool', { nested: { path: f.file } }],
      ['write', { file_path: f.path, content: f.data }],
    ]) {
      f.events.length = 2;
      if (editFirst) edit();
      f.call(name, args, { isError: true });
      if (!editFirst) edit();
      assert.throws(() => f.register(), isBlocked, name);
      assert.equal(f.policy().reuseProof, undefined);
    }
  }
  f.events.length = 2;
  edit();
  f.call('read', { file_path: f.file });
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
});

test('R4-09 discarded A cannot pin an assignment to A when B is staged, committed and verified', async t => {
  const f = await reportingAttempt(t, png(3));
  f.call('read_image', { path: f.immutablePath });
  const resize = width => f.convert('image_resize', { input: f.immutablePath, output: f.path, width }, { bytes: png(width) });
  const a = f.stage(png(2));
  resize(2);
  assert.equal(f.register(a), true);
  const find = version => f.store.findReuseProof({ ...binding, outputSha256: version.sha256, bundle: version.bundle });
  assert.deepEqual(find(a.version).reuseProof.evidence.outputs, [a]);
  // Simulate discard without a callback. The old staging proof survives.
  const b = f.stage(f.data);
  assert.throws(() => f.register(b), isBlocked);
  assert.equal(find(b.version), undefined);
  resize(3);
  assert.equal(f.register(b), true);
  assert.equal(f.register(b), true);
  assert.throws(() => f.register(a), isBlocked);
  assert.deepEqual(find(b.version).reuseProof.evidence.outputs, [b]);
  assert.equal(find({ ...a.version, bundle: b.version.bundle }), undefined);
  assert.equal(f.store.findReuseProof({ ...binding, outputs: [{ ...b, version: { ...b.version, path: 'wrong.png' } }] }), undefined);
  assert.equal(f.store.findReuseProof(binding), undefined);
  assert.deepEqual(f.commit(), [b]);
  assert.equal(f.verify('verification', [b]), true);
  assert.throws(() => f.verify('verification', [a]), isBlocked);
  assert.throws(() => f.store.discardReuseProofs({ ...binding, bundle: b.version.bundle }), { status: 409 });
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: a.version.bundle }), 1);
  assert.equal(find(a.version), undefined);
  assert.equal(f.verify('verification', [b]), true);
});

test('R4-09 a fresh read and continuing text edit can replace a discarded staged attempt', async t => {
  const f = await reportingAttempt(t, 'updated headline', { ext: 'txt', bytes: 'old headline' });
  const edit = (before, after) => {
    f.call('read', { file_path: f.immutablePath });
    f.call('edit', { file_path: f.path, old_string: before, new_string: after });
  };
  edit('old', 'first');
  const a = f.stage('first headline');
  assert.equal(f.register(a), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: a.version.bundle }), 1);
  assert.equal(f.store.findReuseProof({ ...binding, outputs: [a] }), undefined);
  edit('first', 'updated');
  f.stage(f.data);
  assert.equal(f.register(), true);
  assert.deepEqual(f.commit(), [f.output]);
  assert.equal(f.verify('verification', [f.output]), true);
});

test('R4-09 upgrades legacy producer and three-column keys without losing signed evidence', async t => {
  const f = await reportingAttempt(t);
  f.call('read', { file_path: f.immutablePath });
  f.convert('crop', { input_path: f.immutablePath, output_path: f.path });
  assert.equal(f.register(), true);
  const { work_ref, mandate, evidence } = f.store.db.prepare('SELECT * FROM material_reuse_proofs').get();
  const ids = [binding.instanceId, binding.ticketId, binding.assignmentId];
  for (const legacy of [true, false]) {
    const file = join(f.root, 'previous-' + legacy + '.sqlite');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE material_reuse_proofs (' + (legacy ? 'producer TEXT PRIMARY KEY,' :
      'instance_id TEXT, ticket_id TEXT, assignment_id TEXT,') + 'work_ref TEXT, mandate TEXT, evidence TEXT' +
      (legacy ? ')' : ', UNIQUE(instance_id,ticket_id,assignment_id))'));
    const args = [...(legacy ? [JSON.stringify(ids)] : ids), work_ref, mandate, evidence];
    db.prepare('INSERT INTO material_reuse_proofs VALUES (' + args.map(() => '?').join(',') + ')').run(...args);
    db.close();
    for (let round = 0; round < 2; round++) {
      const restored = new Store(file);
      try {
        const keys = restored.db.prepare('PRAGMA table_info(material_reuse_proofs)').all().filter(row => row.pk).map(row => row.name);
        assert.deepEqual(keys, ['instance_id', 'ticket_id', 'assignment_id', 'output_sha256']);
        assert.deepEqual(restored.findReuseProof({ ...binding, bundle: f.output.version.bundle }), JSON.parse(evidence));
      } finally { restored.close(); }
    }
  }
});

test('R4-10 streams originals and outputs over 2 MiB, detects a changed tail and refuses the cumulative byte limit', async t => {
  const large = Buffer.alloc(2 * 1024 * 1024 + 17, 0x81);
  const original = Buffer.from(large);
  original[original.length - 1] = 98;
  const f = await reportingAttempt(t, large, { ext: 'bin', bytes: original });
  f.call('read', { file_path: f.immutablePath });
  f.convert('transform_document', { input_path: f.immutablePath, output_path: f.path });
  assert.equal(f.register(), true);
  assert.equal(f.policy().provenance[0].sourceSha256, sha(original));
  assert.equal(f.policy().provenance[0].outputSha256, sha(large));
  truncateSync(f.file, 63 * 1024 * 1024);
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM material_reuse_proofs').get().n, 1);
});

const MiB = 1024 * 1024;
function verifyColdReads(t, f, expectedBinary, allow, extraFiles = []) {
  // Start a fresh owner on the real grant database so publication cannot warm its digest cache.
  const grants = f.hub.materialGrants;
  const { dataRoot, db, resolveConsumer, resolveVisibility, checkWorkProfile } = grants;
  const cold = new MaterialGrantStore({ dataRoot, db, resolveConsumer, resolveVisibility, checkWorkProfile });
  t.after(() => cold.close());
  const requests = [], classifications = [];
  t.mock.method(grants, 'authorizeMaterialGrant', request => {
    requests.push(request);
    const receipt = cold.authorizeMaterialGrant(request);
    classifications.push(receipt.verifiedBinary);
    return receipt;
  });
  const { readSync } = fs;
  const files = [{ path: f.immutablePath, bytes: f.original.version.size, binary: expectedBinary },
    { path: f.file, bytes: f.output.version.size }, ...extraFiles];
  const counts = new Map(files.map(({ path }) => [fs.statSync(path).ino, 0]));
  const reads = t.mock.method(fs, 'readSync', (fd, ...args) => {
    const count = readSync(fd, ...args), { ino } = fs.fstatSync(fd);
    if (counts.has(ino)) counts.set(ino, counts.get(ino) + count);
    return count;
  });
  syncBuiltinESMExports();
  try {
    if (allow) assert.equal(f.register(), true);
    else assert.throws(() => f.register(), isBlocked);
  }
  finally { reads.mock.restore(); syncBuiltinESMExports(); }
  for (const { path, bytes } of files) assert.equal(counts.get(fs.statSync(path).ino), bytes, path);
  const { budget } = requests[0];
  for (const { immutablePath, artifact } of f.granted) {
    const { binary } = files.find(item => item.path === immutablePath);
    const matching = requests.flatMap((request, i) => request.artifact.instanceId === artifact.instanceId ? [i] : []);
    assert.deepEqual(matching.map(i => requests[i].fd !== undefined), [false, true, true]);
    assert.deepEqual(matching.map(i => classifications[i]), [binary, binary, binary]);
  }
  assert.equal(requests.length, f.granted.length * 3);
  assert.ok(requests.every(request => request.budget === budget));
  const total = [...counts.values()].reduce((sum, bytes) => sum + bytes, 0);
  assert.equal(budget.bytes, 64 * MiB - total);
  return total;
}

test('R5-09 a cold grant and a binary transform share one 41 MiB read within the 64 MiB allowance', async t => {
  const f = await reportingAttempt(t, Buffer.alloc(MiB, 0x81), { ext: 'bin', bytes: Buffer.alloc(40 * MiB, 0x80) });
  f.call('read', { file_path: f.immutablePath });
  f.call('edit', { file_path: 'notes.txt', old_string: 'todo', new_string: 'done' });
  f.convert('resize_image', { input_path: f.immutablePath, output_path: f.path, width: 20 });
  assert.equal(verifyColdReads(t, f, true, true), 41 * MiB);
  assert.equal(f.policy().provenance[0].sourceSha256, f.original.version.sha256);
});

test('R7-06 cold vectorization reads a 40 MiB binary original and a 1 MiB SVG only once', async t => {
  const svg = Buffer.alloc(MiB, 32);
  svg.write('<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/>');
  svg.write('</svg>', svg.length - 6);
  const f = await reportingAttempt(t, svg, { bytes: Buffer.alloc(40 * MiB, 0x80), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  f.call('read_image', { path: f.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output: f.path });
  assert.equal(verifyColdReads(t, f, true, true), 41 * MiB);
  assert.equal(f.policy().provenance[0].transformation, 'vectorize_image');
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
});

async function mixedReport(t, imageSize, textSourceFirst, textOutputFirst) {
  const svg = Buffer.alloc(MiB, 32);
  svg.write('<svg xmlns="http://www.w3.org/2000/svg"><circle r="3"/>');
  svg.write('</svg>', svg.length - 6);
  const f = await reportingAttempt(t, svg, {
    bytes: Buffer.alloc(imageSize, 0x80), sourcePath: 'logo.png', outputPath: 'hero.svg',
    sources(setup, image) {
      const text = setup.source('copy', 'original.txt', '标题', 'page', 'matter_lineage', 'old headline');
      return textSourceFirst ? [text, image] : [image, text];
    },
  });
  const text = f.granted.find(item => item.artifact.version.path === 'original.txt');
  const path = 'headline.txt', file = join(f.workspace, path), headline = 'new headline';
  writeFileSync(file, headline);
  const imageVersion = { path: f.path, sha256: sha(svg), size: svg.length };
  const textVersion = { path, sha256: sha(headline), size: Buffer.byteLength(headline) };
  const versions = [textVersion, imageVersion];
  const bundle = sha(JSON.stringify(versions));
  const outputs = versions.map(version => ({ ...binding, version: { ...version, bundle } }));
  const ordered = textOutputFirst ? outputs : [...outputs].reverse();
  // Both inputs were read before either transform. No source hints on the report.
  f.report.artifacts = ordered.map(({ version }) => ({ path: version.path }));
  f.call('read_image', { path: f.immutablePath });
  f.call('read', { file_path: text.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output: f.path });
  f.call('edit', { file_path: path, old_string: 'old', new_string: 'new' });
  const register = () => f.verify('registration', ordered);
  // Only the short text source is read twice, for authorization and edit replay.
  assert.equal(verifyColdReads(t, { ...f, register }, true, true, [
    { path: text.immutablePath, bytes: 2 * 12, binary: false }, { path: file, bytes: 12 },
  ]), imageSize + MiB + 36);
  const { derivedFromAsset, provenance, reuseProof } = f.policy();
  assert.deepEqual(derivedFromAsset, f.granted.map(item => item.artifact));
  assert.deepEqual(reuseProof.evidence.outputs, outputs);
  assert.deepEqual(provenance.map(row => [row.outputPath, row.outputSha256, row.transformation, row.sourceSha256, row.grantId]), [
    [path, textVersion.sha256, 'edit', text.artifact.version.sha256, text.grantId],
    [f.path, imageVersion.sha256, 'vectorize_image', f.original.version.sha256, f.grantId],
  ]);
  f.report.artifacts.reverse();
  assert.equal(f.verify('registration', [...ordered].reverse()), true);
  const retry = f.policy();
  assert.deepEqual(retry.reuseProof, reuseProof);
  assert.deepEqual(retry.provenance, provenance);
}

test('R8-07 mixed text replay and vectorization read a cold 40 MiB binary original once', async t => {
  await mixedReport(t, 40 * MiB, false, true);
});

test('R8-07 an oversized UTF-8 original is read only once and still cannot be replayed', async t => {
  const f = await reportingAttempt(t, 'new headline', {
    bytes: Buffer.alloc(2 * MiB + 1, 97), sourcePath: 'original.txt', outputPath: 'headline.txt',
  });
  f.call('read', { file_path: f.immutablePath });
  f.call('edit', { file_path: f.path, old_string: 'a', new_string: 'new headline' });
  verifyColdReads(t, f, false, false);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R8-08 each output binds to the same original in every source and report order without hints', async t => {
  for (const sourceFirst of [true, false]) for (const outputFirst of [true, false]) {
    await t.test('text source first=' + sourceFirst + ', text output first=' + outputFirst,
      child => mixedReport(child, 3 * MiB, sourceFirst, outputFirst));
  }
});

function stageReport(f, files) {
  for (const [path, data] of files) {
    mkdirSync(dirname(join(f.workspace, path)), { recursive: true });
    writeFileSync(join(f.workspace, path), data);
  }
  return declaredOutputs(f, files);
}

// Preparing a report must not alter the file identity or its modification time.
function declaredOutputs(f, files) {
  const versions = files.map(([path, data]) => ({ path, sha256: sha(data), size: Buffer.byteLength(data) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const bundle = sha(JSON.stringify(versions));
  f.report.artifacts = files.map(([path]) => ({ path }));
  return versions.map(version => ({ ...binding, version: { ...version, bundle } }));
}

// Historical conversions without a recorded directory or digest can only
// demonstrate separation if both directory entries predate both outputs.
async function stageExistingFiles(f, files) {
  for (const [path] of files) {
    const file = join(f.workspace, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  await new Promise(resolve => setTimeout(resolve, 8));
  return stageReport(f, files);
}

async function sameNamedOutputs(t, program, first) {
  const light = '<svg id="light"/>', dark = '<svg id="night"/>';
  const f = await reportingAttempt(t, light, {
    bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg',
    sources: (setup, logo) => [logo, setup.source('other', 'second.png', '夜间', 'page', 'matter_lineage', png(2))],
  });
  const pairs = [[f.granted[0], first, light], [f.granted[1], 'night/hero.svg', dark]];
  const outputs = await stageExistingFiles(f, pairs.map(([, path, data]) => [path, data]));
  for (const [source] of pairs) f.call('read_image', { file_path: source.immutablePath });
  for (const reverse of [false, true]) for (const absolute of [true, false]) {
    f.events.length = 4;
    for (const [source, path, bytes] of reverse ? [...pairs].reverse() : pairs) {
      const output = absolute ? join(f.workspace, path) : './' + path;
      if (program === 'magick') f.convert('bash', { command: 'magick "' + source.immutablePath + '" -resize 2x1 "' + output + '"' }, { destination: path, bytes });
      else f.convert('vectorize_image', { input: source.immutablePath, output }, { destination: path, bytes });
    }
    assert.equal(f.verify('registration', outputs), true, JSON.stringify({ program, reverse, absolute }));
    const { reuseProof, provenance } = f.policy();
    assert.deepEqual(reuseProof.evidence.outputs, outputs);
    for (const [source, path, data] of pairs) {
      const row = provenance.find(item => item.outputPath === path);
      assert.equal(row.sourceAssetId, source.sourceAssetId);
      assert.equal(row.outputSha256, sha(data));
      assert.equal(row.transformation, program === 'magick' ? 'bash' : program);
    }
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
  }
}

test('R10-05 vectorization distinguishes hero.svg and night/hero.svg in either order', async t => {
  await sameNamedOutputs(t, 'vectorize_image', 'hero.svg');
});

test('R10-05 foreground magick distinguishes light/hero.svg and night/hero.svg in either order', async t => {
  await sameNamedOutputs(t, 'magick', 'light/hero.svg');
});

test('R10-05 relative writes use the tool directory and shell directory changes preserve ambiguous writes', async t => {
  const f = await reportingAttempt(t, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  const path = 'night/hero.svg', night = join(f.workspace, 'night'), light = join(f.workspace, 'light');
  const other = join(light, 'hero.svg'), target = join(night, 'hero.svg');
  mkdirSync(light);
  mkdirSync(join(f.workspace, 'day light'));
  // Both sibling destinations exist independently of the reported file.
  writeFileSync(other, 'sibling');
  writeFileSync(join(f.workspace, 'day light/hero.svg'), 'separate');
  const outputs = stageReport(f, [[path, f.data]]);
  f.call('read_image', { path: f.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output: path });
  for (const [tool, args, cwd] of [
    ['write', { file_path: 'hero.svg', content: 'root' }],
    ['write', { file_path: other, content: 'sibling' }],
    ['write', { file_path: './hero.svg', content: 'sibling' }, light],
    ['bash', { command: 'cp input.svg hero.svg' }],
    ['bash', { command: 'cp input.svg "./light/hero.svg"' }],
    ['bash', { command: 'cp input.svg "day light/hero.svg"' }],
    ['bash', { command: 'cp input.svg hero.svg' }, light],
    ['bash', { command: 'cd "' + night + '" && cp input.svg "' + other + '"' }],
    ['bash', { command: 'pushd "' + f.workspace + '" && cp input.svg "light/hero.svg"' }],
  ]) {
    f.call(tool, args, { meta: { cwd } });
    assert.doesNotThrow(() => assert.equal(f.verify('registration', outputs), true), JSON.stringify(args));
  }
  malformedCall(f, 'write', '{"file_path":"hero.svg","content":');
  // The truncated call alone cannot establish which hero.svg it meant.
  // A verified workspace directory excludes the nested deliverable.
  f.events.at(-1).data.meta = { cwd: f.workspace };
  assert.equal(f.verify('registration', outputs), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
  const count = f.events.length;
  for (const [tool, args, cwd] of [
    ['write', { file_path: './hero.svg', content: 'overwrite' }, night],
    ['write', { file_path: './light/../night/hero.svg', content: 'overwrite' }],
    ['bash', { command: 'cp input.svg hero.svg' }, night],
    ['bash', { command: 'cp input.svg "day light/../night/hero.svg"' }],
    ['bash', { command: 'cd "' + night + '" && cp a.svg hero.svg' }],
    ['bash', { command: 'pushd "' + night + '" && cp a.svg "hero.svg"' }],
    ['bash', { command: 'cd "' + light + '" && cp a.svg "' + target + '"' }],
    ['bash', { command: 'cd "' + f.workspace + '" && cp a.svg "night/hero.svg"' }],
  ]) {
    f.events.length = count;
    f.call(tool, args, { meta: { cwd } });
    assert.throws(() => f.verify('registration', outputs), isBlocked, JSON.stringify(args));
    assert.equal(f.policy().reuseProof, undefined);
  }
});

async function nightReport(t) {
  const f = await reportingAttempt(t, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  const path = 'night/hero.svg', light = join(f.workspace, 'light'), night = join(f.workspace, 'night');
  mkdirSync(light);
  const outputs = stageReport(f, [[path, f.data]]);
  f.call('read_image', { path: f.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output: path });
  const register = () => f.verify('registration', outputs);
  const blocked = label => {
    assert.throws(register, isBlocked, label);
    assert.equal(f.policy().reuseProof, undefined, label);
  };
  return { ...f, light, night, register, blocked, outputs };
}

const overwriteStates = ['pending', 'registered', 'EACCES', 'ENOSPC', 'exitCode: 1'];
function recordOverwrite(f, tool, args, state) {
  f.call(tool, args);
  const result = f.events.pop(), callId = result.data.message.toolCallId;
  if (state === 'registered') {
    f.events.push(jobEvent('job/registered', { jobId: 'copy', kind: tool, label: args.command,
      toolCall: { callId, rootCallId: callId } }));
  } else if (state !== 'pending') {
    if (state === 'exitCode: 1') result.data.meta = { exitCode: 1 };
    else {
      result.data.message.isError = true;
      result.data.error = { name: 'Error', code: state };
    }
    f.events.push(result);
  }
  return callId;
}

async function checkShellOverwriteStates(t, request, beforeReport, tool = 'bash') {
  for (const state of overwriteStates) {
    await t.test(state, async child => {
      const f = await nightReport(child);
      const argsOrDir = request(f);
      const args = typeof argsOrDir === 'string' ? { workdir: argsOrDir, command: 'cp other.svg hero.svg' } : argsOrDir;
      recordOverwrite(f, tool, args, state);
      await beforeReport?.(f, args);
      f.blocked(state);
    });
  }
}

test('R11-04 a relative shell write in the output directory remains a possible overwrite without result cwd', async t => {
  await checkShellOverwriteStates(t, () => 'night');
});

test('R12-05 an alias of the output directory fences every shell state without result cwd', async t => {
  await checkShellOverwriteStates(t, f => {
    const control = mkdtempSync(join(f.workspace, 'control-'));
    fs.symlinkSync(f.night, join(control, 'outside-link'), 'junction');
    return join(control.slice(f.workspace.length + 1), 'outside-link');
  });
});

function parentViaLink(f) {
  const target = join(f.night, 'child');
  // Creating child changes the output directory. The original conversion
  // must still be valid before testing either spelling of the later write.
  f.events.at(-1).data.meta = { outputHash: sha(readFileSync(join(f.night, 'hero.svg'))) };
  mkdirSync(target);
  fs.symlinkSync(target, join(f.light, 'alias'), 'junction');
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  return 'light/alias/..';
}

test('R13-05 a parent segment after a link resolves from its physical directory for every shell outcome', async t => {
  await checkShellOverwriteStates(t, f => ({ command: 'cp other.svg ' + parentViaLink(f) + '/hero.svg' }));
});

test('R13-05 preserve physical and lexical destinations for commands, structured writes and directory changes', async t => {
  const f = await nightReport(t), dir = parentViaLink(f);
  const count = f.events.length;
  for (const [tool, args] of [
    ['bash', { command: 'cp other.svg "' + dir + '/hero.svg"' }],
    ['bash', { command: 'cd ' + dir + ' && cp other.svg canvas/../hero.svg' }],
    ['pwsh', { command: 'cp other.svg "' + f.workspace + '/' + dir + '/hero.svg"' }],
    ['write', { file_path: dir + '/hero.svg', content: 'overwrite' }],
    ['external_tool', { destination: dir + '/hero.svg' }],
    ['write', { file_path: 'light/missing/../hero.svg', content: 'unverified' }],
  ]) {
    f.events.length = count;
    f.call(tool, args);
    f.blocked(JSON.stringify(args));
  }
});

function linkToOutput(f) {
  fs.symlinkSync(f.night, join(f.workspace, 'alias'), 'junction');
  return 'alias';
}

function redirectAlias(f) {
  fs.unlinkSync(join(f.workspace, 'alias'));
  fs.symlinkSync(f.light, join(f.workspace, 'alias'), 'junction');
}

test('R13-06 an execution directory removed before the report cannot establish a disjoint destination', async t => {
  await checkShellOverwriteStates(t, linkToOutput, f => fs.unlinkSync(join(f.workspace, 'alias')));
});

test('R13-06 a newer link cannot explain earlier shell calls without recorded execution directories', async t => {
  await checkShellOverwriteStates(t, linkToOutput, async f => {
    // Separate the call and replacement on filesystems with millisecond precision.
    await new Promise(resolve => setTimeout(resolve, 12));
    redirectAlias(f);
  });
});

test('R13-06 the native directory evidence fences a retargeted link in every shell state', async t => {
  const { nativeShellJournal, shellRecovery } = await import('./process-runtime/shell-recovery.mjs');
  await checkShellOverwriteStates(t, linkToOutput, (f, args) => {
    const native = f.instances.get(binding.instanceId).native;
    native.journal = { db: f.db };
    const shell = shellRecovery(nativeShellJournal(f.db), () => []);
    const callId = f.events.findLast(event => event.type === 'tool/call').data.callId;
    shell.start({ sessionId: 'worker', ...binding, cwd: f.workspace, execution: { callId }, name: 'bash', args });
    redirectAlias(f);
  });
});

test('R13-06 execution metadata and recovery by call or root id prevent a new link from explaining an earlier write', async t => {
  const f = await nightReport(t), workdir = linkToOutput(f);
  const native = f.instances.get(binding.instanceId).native;
  f.call('bash', { workdir, command: 'cp other.svg hero.svg' });
  const call = f.events.at(-2).data, result = f.events.at(-1).data;
  call.rootCallId = 'outer-call';
  redirectAlias(f);
  result.meta = { directory: f.night };
  f.blocked('metadata directory');
  delete result.meta;
  native.shellRecovery = new Map([[call.callId, { directory: f.night }]]);
  f.blocked('native attempt');
  delete native.shellRecovery;
  native.bindings.get('worker').shellRecovery = new Map([[call.rootCallId, { directory: f.night }]]);
  f.blocked('worker attempt');
});

test('R13-06 directory mutation events invalidate unverified symlink destinations without relying on timestamp precision', async t => {
  const f = await nightReport(t), workdir = linkToOutput(f);
  redirectAlias(f);
  await new Promise(resolve => setTimeout(resolve, 15));
  const count = f.events.length;
  // Advance past the link timestamp so only recorded mutation events can block registration.
  f.events.length = 2;
  f.convert('vectorize_image', { input: f.immutablePath, output: 'night/hero.svg' });
  f.call('bash', { workdir, command: 'cp other.svg hero.svg' });
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  for (const command of ['ln -sfn light alias', 'unlink alias', 'mv backup alias', 'node -e "fs.symlinkSync(a,b)"']) {
    for (const overlap of [false, true]) {
      f.events.length = 2;
      if (overlap) f.call('bash', { command });
      const pending = overlap && f.events.pop();
      f.convert('vectorize_image', { input: f.immutablePath, output: 'night/hero.svg' });
      f.call('bash', { workdir, command: 'cp other.svg hero.svg' });
      if (pending) f.events.push({ ...pending, time: Date.now() });
      else f.call('bash', { command });
      assert.equal(f.events.length, count + 4);
      f.blocked(command + (overlap ? ' (overlap)' : ' (after)'));
    }
  }
});

function setShellEventTime(f, time) {
  const start = f.events.findLastIndex(event => event.type === 'tool/call' && event.data.name === 'bash');
  assert.ok(start >= 0);
  for (const event of f.events.slice(start)) event.time = time;
}

test('R13-06 a replacement in the same millisecond as the shell call cannot prove a disjoint write', async t => {
  await checkShellOverwriteStates(t, linkToOutput, f => {
    redirectAlias(f);
    // The event clock has whole milliseconds. Use the actual link timestamp
    // so that this exercises equality independently of filesystem speed.
    setShellEventTime(f, Math.floor(fs.lstatSync(join(f.workspace, 'alias')).ctimeMs));
  });
});

test('R13-06 a changed link before a parent segment cannot disappear from the directory history', async t => {
  await checkShellOverwriteStates(t, f => ({ command: 'cp other.svg ' + parentViaLink(f) + '/hero.svg' }), async f => {
    const alias = join(f.light, 'alias'), child = join(f.light, 'child');
    mkdirSync(child);
    await new Promise(resolve => setTimeout(resolve, 12));
    fs.unlinkSync(alias);
    fs.symlinkSync(child, alias, 'junction');
    // After this change both the lexical and the current physical parent
    // point to light. At execution the parent was night.
    setShellEventTime(f, Math.floor(fs.lstatSync(alias).ctimeMs) - 1);
  });
});

test('R13-06 a stable outer link cannot establish the identity of a changed inner link', async t => {
  await checkShellOverwriteStates(t, f => {
    const inner = linkToOutput(f);
    fs.symlinkSync(join(f.workspace, inner), join(f.workspace, 'outer'), 'junction');
    return 'outer';
  }, async f => {
    const outer = join(f.workspace, 'outer'), prior = fs.lstatSync(outer).ctimeMs;
    await new Promise(resolve => setTimeout(resolve, 12));
    redirectAlias(f);
    const replaced = Math.floor(fs.lstatSync(join(f.workspace, 'alias')).ctimeMs);
    assert.equal(fs.lstatSync(outer).ctimeMs, prior);
    assert.ok(prior < replaced - 1);
    setShellEventTime(f, replaced - 1);
  });
});

test('R13-11 a converter in an existing alias can prove a real output with and without a physical directory result', async t => {
  const f = await nightReport(t), workdir = linkToOutput(f);
  writeFileSync(join(f.workspace, workdir, 'hero.svg'), f.data);
  for (const meta of [undefined, { cwd: f.night }, { directory: f.night }]) {
    f.events.length = 2;
    f.convert('bash', { workdir, command: 'magick "' + f.immutablePath + '" -resize 2x1 hero.svg' }, { meta, destination: workdir + '/hero.svg' });
    assert.equal(f.register(), true);
    assert.deepEqual(f.policy().reuseProof.evidence.outputs, f.outputs);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  }
  f.events.length = 2;
  f.convert('vectorize_image', { input: f.immutablePath, output: 'alias/hero.svg' });
  assert.equal(f.register(), true);
});

function commandLink(f, destination = f.night) {
  const alias = join(f.light, 'outside-link');
  fs.symlinkSync(destination, alias, 'junction');
  return { alias, path: 'light/outside-link/hero.svg' };
}

test('R14-05 removing a parent in the command destination fences every shell state without changing cwd', async t => {
  await checkShellOverwriteStates(t, f => ({ command: 'cp other.svg ' + commandLink(f).path }),
    f => fs.unlinkSync(join(f.light, 'outside-link')));
});

test('R14-05 a redirected file argument cannot prove an unrelated write even in the same event tick', async t => {
  await checkShellOverwriteStates(t, f => ({ command: 'cp other.svg "' + commandLink(f).path + '"' }), async f => {
    const alias = join(f.light, 'outside-link');
    await new Promise(resolve => setTimeout(resolve, 5));
    fs.unlinkSync(alias);
    fs.symlinkSync(f.light, alias, 'junction');
    const { ctimeNs } = fs.lstatSync(alias, { bigint: true });
    assert.ok(ctimeNs > fs.statSync(join(f.night, 'hero.svg'), { bigint: true }).mtimeNs);
    setShellEventTime(f, Number(ctimeNs / 1_000_000n));
  });
});

test('R14-05 a redirected argument cannot hide a structured write or attribute a converter to the new target', async t => {
  const f = await nightReport(t);
  const { alias, path } = commandLink(f);
  f.call('write', { file_path: path, content: 'replacement' });
  fs.unlinkSync(alias);
  f.blocked('removed parent');
  await new Promise(resolve => setTimeout(resolve, 5));
  fs.symlinkSync(f.light, alias, 'junction');
  f.blocked('redirected parent');

  f.events.length = 2;
  f.call('vectorize_image', { input: f.immutablePath, output: path });
  writeFileSync(join(f.workspace, path), f.data);
  fs.unlinkSync(alias);
  fs.symlinkSync(f.night, alias, 'junction');
  const { ctimeNs } = fs.lstatSync(alias, { bigint: true });
  const time = Number(ctimeNs / 1_000_000n);
  assert.ok(ctimeNs > fs.statSync(join(f.night, 'hero.svg'), { bigint: true }).mtimeNs);
  for (const event of f.events.slice(2)) event.time = time;
  f.blocked('new destination of a successful image tool');
  f.events.length = 2;
  f.call('bash', { command: 'magick "' + f.immutablePath + '" -resize 2x1 ' + path }, { time });
  f.blocked('new destination of a successful shell converter');
});

test('R14-05 an unchanged argument link must also agree with directory mutation history', async t => {
  const f = await nightReport(t);
  const { path } = commandLink(f);
  f.events.length = 2;
  f.call('bash', { command: 'ln -sfn night light/outside-link' });
  const settled = f.events.pop();
  f.convert('vectorize_image', { input: f.immutablePath, output: path });
  // An overlapping link operation can still redirect the converter.
  f.events.push(settled);
  f.blocked('recorded link change');
});

test('R15-04 replacing a command or native file link with a fresh directory fences all overwrite outcomes', async t => {
  for (const tool of ['bash', 'write']) await t.test(tool, async child => {
    await checkShellOverwriteStates(child, f => {
      const { path } = commandLink(f);
      return tool === 'bash' ? { command: 'cp other.svg ' + path } : { file_path: path, content: 'overwrite' };
    }, async f => {
      const dir = join(f.light, 'outside-link');
      await new Promise(resolve => setTimeout(resolve, 5));
      fs.unlinkSync(dir);
      mkdirSync(dir);
      assert.ok(fs.statSync(dir, { bigint: true }).birthtimeNs > fs.statSync(join(f.night, 'hero.svg'), { bigint: true }).mtimeNs);
    }, tool);
  });
});

async function launchRecordedTool(f, name, args, callId, execute) {
  const { executeWorkerTool } = await import('./process-runtime/worker-execution.mjs');
  const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
  return executeWorkerTool({ ...binding, workspace: f.workspace, check() {}, name, args,
    ...(['read_image', 'vectorize_image'].includes(name) && {
      readRoots: f.granted.map(source => dirname(source.immutablePath)),
      authorizeMaterial: file => f.granted.some(source => file === source.immutablePath),
    }),
    execution: { callId, agent }, definition: { execute, parameters: name === 'read_image' ? { path: { type: 'string' } } : undefined } });
}

function directoryEvidence(path) {
  const { dev, ino, birthtimeNs } = fs.statSync(path, { bigint: true });
  return { path, dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs) };
}

async function recordedConversion(f, name, args, execute) {
  f.call(name, args);
  const result = f.events.pop(), id = f.events.at(-1).data.callId;
  await launchRecordedTool(f, name, args, id, execute);
  f.events.push({ ...result, time: Date.now() });
  return id;
}

async function conversionAttempt(f, name, live, convert) {
  const input = f.immutablePath, output = f.path;
  const args = name === 'bash' ? { command: 'magick "' + input + '" -resize 2x1 ' + output } : { input, output };
  if (!live) {
    f.call(name, args);
    await convert(f.file);
    f.events.at(-1).time = Date.now();
    return;
  }
  const { workerFileTarget, workerShellTarget } = await import('./process-runtime/worker-execution.mjs');
  const id = await recordedConversion(f, name, args, actual => {
    const file = name === 'bash' ? join(actual.workdir, output) : actual.output;
    assert.equal(file, f.file);
    return convert(file);
  });
  const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
  const keys = [agent, binding.ticketId, binding.assignmentId, id];
  return name === 'bash' ? workerShellTarget(...keys).prefixes.get(output) : workerFileTarget(...keys);
}

function rejectConversion(f, data) {
  // The proposed bundle describes exactly the current bytes, so rejection
  // must come from the independent conversion evidence.
  const outputs = declaredOutputs(f, [[f.path, data]]);
  assert.equal(f.store.inspectDerivedDeliverable(binding, [f.original], 'registration', outputs), null);
  assert.throws(() => f.verify('registration', outputs), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
}

test('R20-10 a successful tool that left a pre-existing output untouched cannot claim it', async t => {
  for (const name of ['bash', 'vectorize_image']) for (const live of [false, true]) {
    await t.test(name + (live ? ' live' : ' events'), async child => {
      const f = await reportingAttempt(child, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
      const before = fs.statSync(f.file, { bigint: true });
      await new Promise(resolve => setTimeout(resolve, 12));
      f.call('read_image', { path: f.immutablePath });
      const proof = await conversionAttempt(f, name, live, () => {});
      const start = BigInt(f.events.at(-2).time) * 1_000_000n;
      assert.ok(before.mtimeNs < start && before.ctimeNs < start);
      assert.equal(fs.statSync(f.file, { bigint: true }).ctimeNs, before.ctimeNs);
      rejectConversion(f, f.data);
      if (live) {
        assert.equal(proof.produced, false);
        assert.equal(proof.beforeFile.exists, true);
        for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
          assert.equal(proof.beforeFile[field], String(before[field]));
          assert.equal(proof.afterFile[field], proof.beforeFile[field]);
        }
        assert.equal(proof.beforeFile.sha256, sha(f.data));
        assert.equal(proof.afterFile.sha256, proof.beforeFile.sha256);
        // Even a journal with millisecond timestamps overlapping the old
        // file cannot override the host's unchanged before/after pair.
        const time = Number(before.mtimeNs / 1_000_000n);
        f.pulled({ verified: time });
        for (const event of f.events.slice(0, 3)) event.time = time;
        rejectConversion(f, f.data);
      }
    });
  }
});

test('R20-11 equal-length replacement with the original inode and exact mtime cannot be signed', async t => {
  for (const name of ['bash', 'vectorize_image']) for (const live of [false, true]) {
    await t.test(name + (live ? ' live' : ' events'), async child => {
      const good = '<svg id="1"/>', changed = '<svg id="2"/>';
      const f = await reportingAttempt(child, good, { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
      if (name === 'bash') fs.unlinkSync(f.file);
      else writeFileSync(f.file, 'old');
      f.call('read_image', { path: f.immutablePath });
      const proof = await conversionAttempt(f, name, live, async file => {
        writeFileSync(file, good);
        // An eighth of a second round-trips through utimes on both APFS
        // and Linux. Keep the chosen mtime within the successful call.
        const tick = Math.ceil(Date.now() / 125) * 125;
        fs.utimesSync(file, tick / 1000, tick / 1000);
        await new Promise(resolve => setTimeout(resolve, tick - Date.now() + 2));
      });
      const before = fs.statSync(f.file, { bigint: true });
      const end = f.events.at(-1).time;
      if (live) {
        assert.equal(proof.beforeFile.exists, name !== 'bash');
        if (name !== 'bash') assert.equal(proof.beforeFile.sha256, sha('old'));
        assert.equal(proof.produced, true);
        assert.equal(proof.afterFile.ctimeNs, String(before.ctimeNs));
        assert.equal(proof.afterFile.sha256, sha(good));
      }
      assert.deepEqual(f.store.inspectDerivedDeliverable(binding, [f.original], 'registration', [f.output]), [f.output]);
      assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
      await new Promise(resolve => setTimeout(resolve, 12));
      writeFileSync(f.file, changed);
      const mtime = Number(before.mtimeNs / 1_000_000n) / 1000;
      fs.utimesSync(f.file, mtime, mtime);
      const after = fs.statSync(f.file, { bigint: true });
      for (const field of ['dev', 'ino', 'size', 'mtimeNs']) assert.equal(after[field], before[field]);
      assert.ok(after.ctimeNs > before.ctimeNs && Number(after.ctimeNs / 1_000_000n) > end);
      assert.notEqual(sha(readFileSync(f.file)), sha(good));
      rejectConversion(f, changed);
    });
  }
});

test('R20-11 each completion-time file pin must match even inside the result time window', async t => {
  const f = await reportingAttempt(t, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  f.call('read_image', { path: f.immutablePath });
  await conversionAttempt(f, 'vectorize_image', false, file => writeFileSync(file, f.data));
  const stat = fs.statSync(f.file, { bigint: true });
  const pin = Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));
  pin.sha256 = sha(f.data);
  for (const difference of [{ sha256: sha('other') }, { ctimeNs: String(stat.ctimeNs - 1n) }]) {
    f.events.at(-1).data.meta = { outputFile: { ...pin, ...difference } };
    rejectConversion(f, f.data);
  }
  f.events.at(-1).data.meta = { outputFile: pin };
  assert.equal(f.register(), true);
});

test('R19-10 including a later decoy cannot certify two conversions that wrote the same file', async t => {
  for (const name of ['vectorize_image', 'bash']) await t.test(name, async child => {
    const f = await reportingAttempt(child, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
    const night = join(f.workspace, 'night'), light = join(f.workspace, 'light');
    mkdirSync(night);
    fs.symlinkSync(night, light, 'junction');
    const input = f.immutablePath, path = 'night/hero.svg', alias = 'light/hero.svg';
    f.call('read_image', { path: input });
    const convert = (output, bytes) => {
      const args = name === 'bash' ? { command: 'magick "' + input + '" -resize 2x1 ' + output } : { input, output };
      f.call(name, args);
      writeFileSync(join(f.workspace, output), bytes);
      f.events.at(-1).time = Date.now();
    };
    convert(path, 'first');
    convert(alias, 'second');
    assert.equal(readFileSync(join(night, 'hero.svg'), 'utf8'), 'second');
    const end = f.events.at(-1).time;
    await new Promise(resolve => setTimeout(resolve, 8));
    fs.unlinkSync(light);
    mkdirSync(light);
    writeFileSync(join(light, 'hero.svg'), 'decoy');
    assert.ok(Math.floor(fs.statSync(light).birthtimeMs) > end);
    const first = [path, 'second'], second = [alias, 'decoy'];
    for (const files of [[first], [first, second], [second, first]]) {
      const outputs = declaredOutputs(f, files);
      assert.throws(() => f.verify('registration', outputs), isBlocked);
      assert.equal(f.policy().reuseProof, undefined);
    }
    // A matching digest cannot make a directory which did not exist at launch genuine.
    f.events.at(-1).data.meta = { outputHash: sha('decoy') };
    assert.throws(() => f.verify('registration', declaredOutputs(f, [second])), isBlocked);
  });
});

test('R19-10 a later outer ancestor is invalid even when the leaf directory, output inode and digest survive', async t => {
  const f = await reportingAttempt(t, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  const output = 'night/assets/hero.svg', file = join(f.workspace, output);
  const outputs = stageReport(f, [[output, f.data]]), targetDir = directoryEvidence(dirname(file));
  f.call('read_image', { path: f.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output },
    { meta: { targetDir, executionPath: file, outputHash: sha(f.data) } });
  const before = fs.statSync(file, { bigint: true });
  assert.equal(f.verify('registration', outputs), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
  await new Promise(resolve => setTimeout(resolve, 8));
  const night = join(f.workspace, 'night');
  fs.renameSync(night, night + '-old');
  mkdirSync(night);
  fs.renameSync(join(night + '-old', 'assets'), dirname(file));
  assert.deepEqual(directoryEvidence(dirname(file)), targetDir);
  assert.equal(fs.statSync(file, { bigint: true }).ino, before.ino);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, before.mtimeNs);
  assert.ok(Math.floor(fs.statSync(night).birthtimeMs) > f.events.at(-1).time);
  assert.throws(() => f.verify('registration', outputs), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R19-10 a late rewrite requires a new conversion with valid result evidence', async t => {
  const f = await nightReport(t);
  const file = join(f.night, 'hero.svg'), result = f.events.at(-1);
  const parent = directoryEvidence(f.night);
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  await new Promise(resolve => setTimeout(resolve, 8));
  writeFileSync(file, f.data);
  assert.ok(Math.floor(fs.statSync(file).mtimeMs) > result.time);
  f.blocked('same directory but later output');
  const call = f.events.at(-2).data, args = call.arguments;
  call.arguments = JSON.stringify({ ...JSON.parse(args), outputHash: sha(f.data), targetDir: parent, executionPath: file });
  f.blocked('the request cannot attest its own result');
  call.arguments = args;
  result.data.meta = { outputHash: sha('wrong') };
  f.blocked('wrong digest');
  result.data.meta = { outputHash: sha(f.data), targetDir: parent, executionPath: file };
  f.blocked('a matching digest cannot extend the completed call');
  f.convert('vectorize_image', JSON.parse(args), { meta: { ...result.data.meta } });
  const retry = f.events.at(-1);
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  retry.data.meta.executionPath = join(f.light, 'hero.svg');
  f.blocked('conflicting executed path');
  retry.data.meta.executionPath = file;
  retry.data.meta.targetDir = { ...parent, ino: directoryEvidence(f.light).ino };
  f.blocked('conflicting execution directory');
});

async function independentConversions(t, paths) {
  const f = await reportingAttempt(t, '<svg/>', {
    bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg',
    sources: (setup, logo) => [logo, setup.source('other', 'second.png', '夜间', 'page', 'matter_lineage', png(2))],
  });
  const files = paths.map((path, index) => [path, '<svg id="' + (index + 1) + '"/>']);
  const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
  const verify = () => {
    const outputs = declaredOutputs(f, files);
    assert.equal(f.verify('registration', outputs), true);
    const { provenance } = f.policy();
    assert.deepEqual(files.map(([path]) => provenance.find(row => row.outputPath === path).sourceAssetId),
      f.granted.map(item => item.sourceAssetId));
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
    return provenance;
  };
  const blocked = () => {
    assert.throws(() => f.verify('registration', declaredOutputs(f, files)), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  };
  for (const source of f.granted) f.call('read_image', { path: source.immutablePath });
  return { ...f, files, agent, verifyPair: verify, blocked };
}

test('R19-10 a structured launch cannot substitute a different input or carry conflicting output operands', async t => {
  const f = await nightReport(t);
  const output = 'night/hero.svg', input = f.immutablePath;
  const alternate = join(f.workspace, 'scratch.png');
  writeFileSync(alternate, png(3));
  mkdirSync(join(f.workspace, 'task-artifact-versions'));
  const alias = join(f.workspace, 'task-artifact-versions', 'redirected.png');
  fs.symlinkSync(alternate, alias);
  for (const args of [
    { input, source: alternate, output }, { input, output, output_path: 'light/hero.svg' },
    { input: alias, output },
  ]) {
    let called = false;
    await assert.rejects(launchRecordedTool(f, 'vectorize_image', args, 'invalid', () => { called = true; }),
      /one input and one output|Material path was redirected/);
    assert.equal(called, false);
  }
  f.events.length = 2;
  await recordedConversion(f, 'vectorize_image', { input: alternate, output }, actual => writeFileSync(actual.output, f.data));
  f.events.at(-2).data.arguments = JSON.stringify({ input, output });
  f.blocked('the event cannot replace the input captured at launch');
});

test('R19-12 an extra file beside a conversion preserves only independently verified outputs', async t => {
  const { workerFileTarget } = await import('./process-runtime/worker-execution.mjs');
  for (const evidence of ['live', 'directory', 'digest', 'inode']) await t.test(evidence, async child => {
    const f = await independentConversions(child, ['night/hero.svg', 'light/hero.svg']);
    for (const [i, [output, data]] of f.files.entries()) {
      const input = f.granted[i].immutablePath, file = join(f.workspace, output), dir = dirname(file);
      // The second directory is younger than the first artifact but predates its own conversion.
      if (i) await new Promise(resolve => setTimeout(resolve, 8));
      mkdirSync(dir);
      const targetDir = directoryEvidence(dir);
      if (i) assert.ok(BigInt(targetDir.birthtimeNs) > fs.statSync(join(f.workspace, f.files[0][0]), { bigint: true }).mtimeNs);
      if (evidence === 'live') {
        const id = await recordedConversion(f, 'vectorize_image', { input, output }, actual => {
          assert.equal(actual.output, file);
          writeFileSync(actual.output, data);
        });
        const record = workerFileTarget(f.agent, binding.ticketId, binding.assignmentId, id);
        const stat = fs.statSync(file, { bigint: true });
        assert.equal(record.path, file);
        assert.equal(record.ancestors.at(-1).ino, targetDir.ino);
        assert.equal(record.postParent.ino, targetDir.ino);
        for (const key of ['dev', 'ino', 'size', 'mtimeNs']) assert.equal(record.outputFile[key], String(stat[key]));
      } else {
        f.call('vectorize_image', { input, output });
        writeFileSync(file, data);
        f.events.at(-1).time = Date.now();
        const stat = fs.statSync(file, { bigint: true });
        const outputFile = Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs'].map(key => [key, String(stat[key])]));
        f.events.at(-1).data.meta = evidence === 'directory' ? { targetDir, executionPath: file } :
          evidence === 'digest' ? { outputHash: sha(data) } : { outputFile };
      }
    }
    const before = f.verifyPair(), light = join(f.workspace, 'light');
    const parent = directoryEvidence(light);
    await new Promise(resolve => setTimeout(resolve, 8));
    writeFileSync(join(light, 'extra.txt'), 'unrelated');
    assert.deepEqual(directoryEvidence(light), parent);
    assert.deepEqual(f.verifyPair(), before);
    if (evidence === 'live') {
      // Replace only the file and retain its bytes and the original parent.
      const file = join(light, 'hero.svg');
      fs.renameSync(file, file + '-old');
      writeFileSync(file, f.files[1][1]);
    } else {
      // A report-time stat alone cannot stand in for the removed tool result.
      delete f.events.at(-1).data.meta;
    }
    f.blocked();
  });
});

test('R19-13 nested shell conversions pin every ancestor before scanning the workspace', async t => {
  const { workerShellTarget } = await import('./process-runtime/worker-execution.mjs');
  for (const count of [0, 5000]) for (const depth of [2, 3]) {
    await t.test(count + ' entries / ' + depth + ' levels', async child => {
      const suffix = depth === 2 ? '/assets/hero.svg' : '/assets/icons/hero.svg';
      const f = await independentConversions(child, ['night' + suffix, 'light' + suffix]);
      for (let i = 0; i < count; i++) writeFileSync(join(f.workspace, 'other-' + i), '');
      for (const [path] of f.files) mkdirSync(dirname(join(f.workspace, path)), { recursive: true });
      for (const [i, [output, data]] of f.files.entries()) {
        const args = { command: 'magick "' + f.granted[i].immutablePath + '" -resize 2x1 "./' + output + '"' };
        const id = await recordedConversion(f, i ? 'pwsh' : 'bash', args, actual => {
          writeFileSync(join(actual.workdir, output), data);
        });
        const record = workerShellTarget(f.agent, binding.ticketId, binding.assignmentId, id);
        if (count === 5000) assert.equal(record.entriesComplete, false);
        for (let length = 1; length <= depth; length++) {
          const prefix = output.split('/').slice(0, length).join('/');
          const entry = record.prefixes.get(prefix), dir = directoryEvidence(join(f.workspace, prefix));
          assert.equal(entry.link, false, prefix);
          assert.equal(entry.dev, dir.dev, prefix);
          assert.equal(entry.ino, dir.ino, prefix);
          assert.equal(entry.targetDev, dir.dev, prefix);
          assert.equal(entry.targetIno, dir.ino, prefix);
          assert.equal(entry.birthtimeNs, dir.birthtimeNs, prefix);
        }
      }
      const before = f.verifyPair();
      writeFileSync(join(f.workspace, 'light', 'assets', 'extra.txt'), 'separate');
      assert.deepEqual(f.verifyPair(), before);
      // The file inode and timestamp survive moving the leaf into a different parent.
      const old = dirname(join(f.workspace, f.files[0][0]));
      fs.renameSync(old, old + '-original');
      mkdirSync(old);
      fs.renameSync(join(old + '-original', 'hero.svg'), join(old, 'hero.svg'));
      f.blocked();
    });
  }
});

test('R19-13 a named outer or inner symlink cannot be exchanged after a large-directory launch', async t => {
  const { workerShellTarget } = await import('./process-runtime/worker-execution.mjs');
  for (const prefix of ['night', 'night/assets']) await t.test(prefix, async child => {
    const f = await reportingAttempt(child);
    for (let i = 0; i < 5000; i++) writeFileSync(join(f.workspace, 'other-' + i), '');
    const output = 'night/assets/hero.png', file = join(f.workspace, output);
    mkdirSync(dirname(file), { recursive: true });
    const alias = join(f.workspace, prefix), real = alias + '-actual';
    fs.renameSync(alias, real);
    fs.symlinkSync(real, alias, 'junction');
    const command = 'magick "' + f.immutablePath + '" -resize 2x1 ' + output;
    f.call('read_image', { path: f.immutablePath });
    const id = await recordedConversion(f, 'bash', { command }, () => writeFileSync(file, f.data));
    const record = workerShellTarget(f.instances.get(binding.instanceId).native.bindings.get('worker').agent,
      binding.ticketId, binding.assignmentId, id);
    assert.equal(record.prefixes.get(prefix).link, true);
    assert.equal(record.prefixes.get(prefix).targetIno, directoryEvidence(real).ino);
    const before = fs.statSync(file, { bigint: true });
    fs.unlinkSync(alias);
    fs.renameSync(real, alias);
    assert.equal(fs.statSync(file, { bigint: true }).ino, before.ino);
    f.events.at(-1).data.meta = { outputHash: sha(f.data) };
    assert.throws(() => f.verify('registration', declaredOutputs(f, [[output, f.data]])), isBlocked);
  });
});

test('R19-13 a shell records missing ancestors created during the call and rejects later replacement', async t => {
  const { workerShellTarget } = await import('./process-runtime/worker-execution.mjs');
  const f = await reportingAttempt(t);
  const output = 'night/assets/hero.png', file = join(f.workspace, output);
  mkdirSync(join(f.workspace, 'night'));
  f.call('read_image', { path: f.immutablePath });
  const command = 'magick "' + f.immutablePath + '" -resize 2x1 ' + output;
  const id = await recordedConversion(f, 'bash', { command }, async () => {
    await new Promise(resolve => setTimeout(resolve, 8));
    mkdirSync(dirname(file));
    writeFileSync(file, f.data);
  });
  const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
  const created = workerShellTarget(agent, binding.ticketId, binding.assignmentId, id).prefixes.get('night/assets');
  assert.equal(created.missingAtLaunch, true);
  assert.equal(created.createdDuringCall, true);
  assert.equal(created.link, false);
  assert.equal(created.ino, directoryEvidence(dirname(file)).ino);
  const outputs = declaredOutputs(f, [[output, f.data]]);
  assert.equal(f.verify('registration', outputs), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
  fs.renameSync(dirname(file), dirname(file) + '-old');
  mkdirSync(dirname(file));
  fs.renameSync(join(dirname(file) + '-old', 'hero.png'), file);
  assert.throws(() => f.verify('registration', outputs), isBlocked);
});

test('R19-13 a mkdir preamble requires live creation of the converter’s exact parent', async t => {
  const f = await reportingAttempt(t);
  const path = 'night/assets/hero.png', file = join(f.workspace, path);
  mkdirSync(join(f.workspace, 'night'));
  f.call('read_image', { path: f.immutablePath });
  const convert = 'magick "' + f.immutablePath + '" -resize 2x1 ' + path;
  const args = { command: 'mkdir -p night/assets && ' + convert };
  await recordedConversion(f, 'bash', args, () => {
    mkdirSync(dirname(file));
    writeFileSync(file, f.data);
  });
  const outputs = declaredOutputs(f, [[path, f.data]]);
  assert.equal(f.verify('registration', outputs), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
  f.events.at(-2).data.arguments = JSON.stringify({ command: 'mkdir -p other && ' + convert });
  assert.throws(() => f.verify('registration', outputs), isBlocked);
  f.events.at(-2).data.arguments = JSON.stringify(args);
  f.events.at(-2).data.callId = f.events.at(-1).data.message.toolCallId = 'unrecorded';
  assert.throws(() => f.verify('registration', outputs), isBlocked);
});

test('R18-08 a later independent artifact cannot clear an earlier possible overwrite', async t => {
  for (const name of ['bash', 'write']) await t.test(name, async child => {
    const f = await nightReport(child);
    const first = 'night/hero.svg', second = 'light/second.svg', data = '<svg id="second"/>';
    const existing = join(f.workspace, 'existing'), alias = join(f.workspace, 'outside-link');
    mkdirSync(existing);
    fs.symlinkSync(f.night, alias, 'junction');
    await new Promise(resolve => setTimeout(resolve, 5));
    const outputs = stageReport(f, [[first, f.data], [second, data]]);
    f.events.at(-1).time = Date.now();
    const reference = fs.statSync(join(f.workspace, first), { bigint: true }).mtimeNs;
    assert.ok(fs.statSync(existing, { bigint: true }).birthtimeNs < reference);
    const args = name === 'bash' ? { command: 'cp scratch.svg outside-link/hero.svg' }
      : { file_path: 'outside-link/hero.svg', content: 'overwrite' };
    const start = f.events.length;
    const attempts = [...overwriteStates, 'success'].map(state => {
      if (state === 'success') f.call(name, args);
      else recordOverwrite(f, name, args, state);
      return { state, events: f.events.splice(start) };
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    fs.unlinkSync(alias);
    fs.renameSync(existing, alias);
    writeFileSync(join(alias, 'hero.svg'), 'decoy');
    const parent = fs.statSync(f.workspace, { bigint: true }).ctimeNs;
    assert.ok(parent > reference);
    await new Promise(resolve => setTimeout(resolve, 5));
    const report = f.report.artifacts;
    for (const { state, events } of attempts) {
      f.events.splice(start, f.events.length, ...events);
      const single = stageReport(f, [[second, data]]);
      f.convert('vectorize_image', { input: f.immutablePath, output: second }, { bytes: data });
      assert.ok(fs.statSync(join(f.workspace, second), { bigint: true }).mtimeNs > parent);
      assert.equal(f.verify('registration', single), true, 'independent output / ' + state);
      assert.equal(f.store.discardReuseProofs({ ...binding, bundle: single[0].version.bundle }), 1);
      f.report.artifacts = report;
      assert.throws(() => f.verify('registration', outputs), isBlocked, state);
      assert.equal(f.policy().reuseProof, undefined, state);
    }
  });
});

test('R18-11 an unrelated root file preserves independent conversions with the same basename', async t => {
  for (const name of ['vectorize_image', 'bash', 'pwsh']) await t.test(name, async child => {
    const f = await reportingAttempt(child, '<svg/>', {
      bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg',
      sources: (setup, logo) => [logo, setup.source('other', 'second.png', '夜间', 'page', 'matter_lineage', png(2))],
    });
    const files = [['night/hero.svg', '<svg id="night"/>'], ['light/hero.svg', '<svg id="light"/>']];
    for (const source of f.granted) f.call('read_image', { path: source.immutablePath });
    const outputs = await stageExistingFiles(f, files);
    for (const [index, [output, bytes]] of files.entries()) {
      const input = f.granted[index].immutablePath;
      const args = name === 'vectorize_image' ? { input, output } : { command: 'magick "' + input + '" -resize 2x1 ' + output };
      if (name === 'vectorize_image') f.convert(name, args, { bytes });
      else await recordedConversion(f, name, args, ({ workdir }) => writeFileSync(join(workdir, output), bytes));
    }
    const verify = () => {
      assert.equal(f.verify('registration', outputs), true);
      const { provenance } = f.policy();
      for (const [index, [path]] of files.entries())
        assert.equal(provenance.find(row => row.outputPath === path).sourceAssetId, f.granted[index].sourceAssetId);
      assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
      return provenance;
    };
    const before = verify();
    const parents = () => files.map(([path]) => {
      const { dev, ino, ctimeNs } = fs.statSync(dirname(join(f.workspace, path)), { bigint: true });
      return { dev, ino, ctimeNs };
    });
    const identities = parents();
    await new Promise(resolve => setTimeout(resolve, 5));
    writeFileSync(join(f.workspace, 'notes.txt'), 'unrelated');
    assert.deepEqual(parents(), identities);
    assert.deepEqual(verify(), before);
  });
});

test('R18-11 a verified sibling directory survives a root change even without a sibling report', async t => {
  const f = await nightReport(t);
  const args = { command: 'cp scratch.svg light/hero.svg' };
  f.call('bash', args);
  await launchRecordedTool(f, 'bash', args, f.events.at(-2).data.callId, () => {
    writeFileSync(join(f.light, 'hero.svg'), 'separate');
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  writeFileSync(join(f.workspace, 'notes.txt'), 'not an output');
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  fs.renameSync(f.light, f.light + '-old');
  mkdirSync(f.light);
  writeFileSync(join(f.light, 'hero.svg'), 'decoy');
  f.blocked('sibling identity changed');
});

test('R18-12 named shell directories are captured independently of workspace enumeration order', async t => {
  const { workerShellTarget } = await import('./process-runtime/worker-execution.mjs');
  for (const count of [0, 255, 256, 300, 5000]) await t.test(String(count), async child => {
    const f = await reportingAttempt(child);
    for (let i = 0; i < count; i++) writeFileSync(join(f.workspace, 'f-' + i), '');
    const path = 'night/hero.png', night = join(f.workspace, 'night');
    const outputs = stageReport(f, [[path, f.data]]);
    const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
    f.call('read_image', { path: f.immutablePath });
    const run = async (name, output) => {
      const args = { command: 'magick "' + f.immutablePath + '" -resize 2x1 "' + output + '"' };
      const id = await recordedConversion(f, name, args, () => writeFileSync(join(f.workspace, path), f.data));
      const record = workerShellTarget(agent, binding.ticketId, binding.assignmentId, id);
      const stat = fs.lstatSync(night, { bigint: true });
      assert.deepEqual(record.entries.get('night'), { link: stat.isSymbolicLink(), dev: String(stat.dev), ino: String(stat.ino) });
      const target = fs.statSync(night, { bigint: true });
      assert.deepEqual(record.named.get('night'), { dev: String(target.dev), ino: String(target.ino) });
      if (count === 5000) assert.equal(record.entriesComplete, false);
    };
    await run('bash', './' + path);
    assert.equal(f.verify('registration', outputs), true);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
    if (count >= 300) {
      fs.renameSync(night, night + '-actual');
      fs.symlinkSync(night + '-actual', night, 'junction');
      await run('pwsh', join(f.workspace, path));
      fs.unlinkSync(night);
      fs.renameSync(night + '-actual', night);
      writeFileSync(join(f.workspace, path), f.data);
      assert.throws(() => f.verify('registration', outputs), isBlocked);
      assert.equal(f.policy().reuseProof, undefined);
    }
  });
});

test('R18-11 and R18-12 two named outputs beyond the scan limit remain independent', async t => {
  const f = await reportingAttempt(t);
  for (let i = 0; i < 5000; i++) mkdirSync(join(f.workspace, 'folder-' + i));
  const dir = fs.opendirSync(f.workspace), paths = [];
  try {
    for (let entry; (entry = dir.readSync());) {
      if (entry.isDirectory()) paths.push(entry.name + '/hero.png');
    }
  } finally { dir.closeSync(); }
  const files = paths.slice(-2).map((path, index) => [path, png(index + 2)]);
  f.call('read_image', { path: f.immutablePath });
  const outputs = stageReport(f, files);
  for (const [path, data] of files) {
    const args = { command: 'magick "' + f.immutablePath + '" -resize 2x1 ' + path };
    await recordedConversion(f, 'bash', args, ({ workdir }) => writeFileSync(join(workdir, path), data));
  }
  writeFileSync(join(f.workspace, 'notes.txt'), 'independent');
  assert.equal(f.verify('registration', outputs), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, outputs);
});

test('R17-05 a first-level link replaced by an old directory and a new decoy cannot hide a possible overwrite', async t => {
  for (const name of ['bash', 'write']) for (const state of [...overwriteStates, 'success']) {
    await t.test(name + ' / ' + state, async child => {
      const f = await nightReport(child);
      const existing = join(f.workspace, 'existing'), alias = join(f.workspace, 'outside-link');
      mkdirSync(existing);
      fs.symlinkSync(f.night, alias, 'junction');
      await new Promise(resolve => setTimeout(resolve, 5));
      const file = join(f.night, 'hero.svg');
      writeFileSync(file, f.data);
      f.events.at(-1).time = Date.now();
      const reference = fs.statSync(file, { bigint: true }).mtimeNs;
      assert.ok(fs.statSync(existing, { bigint: true }).birthtimeNs < reference);
      const args = name === 'bash' ? { command: 'cp scratch.svg outside-link/hero.svg' }
        : { file_path: 'outside-link/hero.svg', content: 'overwrite' };
      const start = f.events.length;
      if (state === 'success') f.call(name, args);
      else recordOverwrite(f, name, args, state);
      await new Promise(resolve => setTimeout(resolve, 5));
      fs.unlinkSync(alias);
      fs.renameSync(existing, alias);
      writeFileSync(join(alias, 'hero.svg'), 'decoy');
      const dir = fs.lstatSync(alias, { bigint: true });
      const parent = fs.lstatSync(f.workspace, { bigint: true });
      assert.ok(!dir.isSymbolicLink() && dir.birthtimeNs < reference && dir.ctimeNs > reference);
      assert.equal(dir.ctimeNs, dir.mtimeNs);
      assert.ok(parent.ctimeNs > reference && Number(parent.ctimeNs / 1_000_000n) >= f.events[start].time);
      f.blocked(state);
      if (state !== 'success') {
        // Even without a corroborating parent clock, a failed or unfinished tool proves no separate write.
        for (const event of f.events.slice(start)) event.time = Number(parent.ctimeNs / 1_000_000n) + 1;
        f.blocked(state + ' without parent clock');
      }
    });
  }
});

test('P0-R17-1 recorded unlink and move still fence a scratch copy after the link is gone', async t => {
  for (const live of [false, true]) await t.test(live ? 'executeWorkerTool' : 'session events', async child => {
    const f = await reportingAttempt(child);
    const alias = join(f.workspace, 'outside-link'), existing = join(f.workspace, 'existing');
    const night = join(f.workspace, 'night'), path = 'night/hero.png', scratch = join(f.workspace, 'scratch.png');
    mkdirSync(night);
    writeFileSync(scratch, png(3));
    const run = async (name, args, execute) => {
      f.call(name, args);
      const result = f.events.pop();
      if (live) await launchRecordedTool(f, name, args, f.events.at(-1).data.callId, execute);
      else execute(args);
      f.events.push({ ...result, time: Date.now() });
    };
    const shell = (command, execute) => run('bash', { command }, actual => {
      if (live) assert.equal(actual.workdir, f.workspace);
      execute();
    });
    await shell('mkdir existing && ln -s night outside-link', () => {
      mkdirSync(existing);
      fs.symlinkSync(night, alias, 'junction');
    });
    await run('read_image', { path: f.immutablePath }, actual => assert.deepEqual(readFileSync(actual.path), png(1)));
    await new Promise(resolve => setTimeout(resolve, 5));
    let outputs;
    await shell('magick "' + f.immutablePath + '" -resize 2x1 ' + path, () => {
      outputs = stageReport(f, [[path, png(2)]]);
    });
    assert.equal(f.verify('registration', outputs), true);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
    const start = f.events.length;
    await shell('cp scratch.png outside-link/hero.png', () => {
      fs.copyFileSync(scratch, join(alias, 'hero.png'));
      assert.deepEqual(readFileSync(join(night, 'hero.png')), png(3));
      outputs = stageReport(f, [[path, png(3)]]);
    });
    await shell('rm outside-link', () => fs.unlinkSync(alias));
    await shell('mv existing outside-link', () => fs.renameSync(existing, alias));
    await shell('echo decoy > outside-link/hero.png', () => writeFileSync(join(alias, 'hero.png'), 'decoy'));
    // Put the recorded calls beyond the filesystem clock so only the history and launch evidence apply.
    const time = Date.now() + 100;
    for (const event of f.events.slice(start)) event.time = time;
    assert.throws(() => f.verify('registration', outputs), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  });
});

test('R17-05 cleanup cannot establish separation through a later replaced parent', async t => {
  const f = await nightReport(t);
  const alias = join(f.workspace, 'outside-link'), existing = join(f.workspace, 'existing');
  mkdirSync(existing);
  fs.symlinkSync(f.night, alias, 'junction');
  f.call('bash', { command: 'rm -f outside-link/temp.txt' });
  f.call('bash', { command: 'mv existing outside-link' });
  fs.unlinkSync(alias);
  fs.renameSync(existing, alias);
  f.blocked('entry parent changed');
});

test('R17-05 shell launch evidence identifies a replaced child independently of timestamps and cleanup events', async t => {
  const { workerShellTarget } = await import('./process-runtime/worker-execution.mjs');
  for (const name of ['bash', 'pwsh']) for (const link of [true, false]) {
    await t.test(name + (link ? ' / link' : ' / directory'), async child => {
      const f = await nightReport(child);
      const alias = join(f.workspace, 'outside-link'), existing = join(f.workspace, 'existing');
      mkdirSync(existing);
      if (link) fs.symlinkSync(f.night, alias, 'junction');
      else mkdirSync(alias);
      const before = fs.lstatSync(alias, { bigint: true });
      const args = { command: 'cp scratch.svg outside-link/hero.svg' };
      // The same-byte timestamp refresh below must not itself be the reason for refusal.
      f.events.at(-1).data.meta = { outputHash: sha(f.data) };
      f.call(name, args, { time: Date.now() + 1000 });
      const id = f.events.at(-2).data.callId;
      await launchRecordedTool(f, name, args, id, () => {
        fs.renameSync(alias, alias + '-old');
        fs.renameSync(existing, alias);
        writeFileSync(join(alias, 'hero.svg'), 'decoy');
      });
      const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
      const record = workerShellTarget(agent, binding.ticketId, binding.assignmentId, id);
      assert.deepEqual(record.entries.get('outside-link'), { link, dev: String(before.dev), ino: String(before.ino) });
      writeFileSync(join(f.night, 'hero.svg'), f.data);
      f.events[3].time = Date.now();
      f.blocked('only the launch identity survives');
    });
  }
});

test('R16-07 a directory older than the conversion cannot replace an intermediate link to hide a write', async t => {
  for (const name of ['bash', 'write']) for (const recorded of [false, true]) {
    for (const decoy of ['empty', 'pre-existing', 'post-move']) {
      await t.test([name, recorded ? 'recorded' : 'event only', decoy].join(' / '), async child => {
        const f = await nightReport(child);
        const control = mkdtempSync(join(f.workspace, 'control-')), alias = join(control, 'outside-link');
        const existing = mkdtempSync(join(f.workspace, 'existing-'));
        if (decoy === 'pre-existing') writeFileSync(join(existing, 'hero.svg'), 'separate');
        fs.symlinkSync(f.night, alias, 'junction');
        const file = join(f.night, 'hero.svg'), workdir = alias.slice(f.workspace.length + 1);
        await new Promise(resolve => setTimeout(resolve, 5));
        writeFileSync(file, f.data);
        f.events.at(-1).time = Date.now();
        const reference = fs.statSync(file, { bigint: true }).mtimeNs;
        assert.ok(fs.statSync(existing, { bigint: true }).birthtimeNs < reference);
        assert.ok(fs.statSync(control, { bigint: true }).birthtimeNs < reference);
        const args = name === 'write' ? { file_path: workdir + '/hero.svg', content: 'overwrite' }
          : recorded ? { workdir, command: 'cp other.svg hero.svg' } : { command: 'cp other.svg ' + workdir + '/hero.svg' };
        const base = f.events.slice(), attempts = [];
        for (const state of overwriteStates) {
          const start = f.events.length, id = recordOverwrite(f, name, args, state);
          if (recorded) await launchRecordedTool(f, name, args, id, actual => {
            if (name === 'write') assert.equal(actual.file_path, file);
            else assert.equal(actual.workdir, f.night);
          });
          attempts.push({ state, events: f.events.slice(start) });
        }
        await new Promise(resolve => setTimeout(resolve, 5));
        fs.unlinkSync(alias);
        fs.renameSync(existing, alias);
        if (decoy === 'post-move') writeFileSync(join(alias, 'hero.svg'), 'separate');
        assert.ok(fs.statSync(control, { bigint: true }).ctimeNs > reference);
        for (const { state, events } of attempts) {
          f.events.splice(0, f.events.length, ...base, ...events);
          f.blocked(state);
        }
      });
    }
  }
});

test('R16-07 recorded directory identity detects replacement at the same canonical path', async t => {
  const { workerShellTarget, workerFileTarget } = await import('./process-runtime/worker-execution.mjs');
  for (const name of ['bash', 'pwsh', 'write', 'edit']) {
    const f = await nightReport(t);
    const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
    const shell = name === 'bash' || name === 'pwsh';
    const args = shell ? { command: 'cp other.svg hero.svg', workdir: 'light' } : { file_path: 'light/hero.svg' };
    writeFileSync(join(f.light, 'hero.svg'), 'original');
    const other = mkdtempSync(join(f.workspace, 'other-'));
    writeFileSync(join(other, 'hero.svg'), 'decoy');
    f.events.at(-1).data.meta = { outputHash: sha(f.data) };
    const callId = recordOverwrite(f, name, args, 'ENOSPC');
    await assert.rejects(launchRecordedTool(f, name, args, callId, () => { throw new Error('ENOSPC'); }), /ENOSPC/);
    const lookup = shell ? workerShellTarget : workerFileTarget;
    const row = lookup(agent, binding.ticketId, binding.assignmentId, callId);
    assert.equal(lookup({}, binding.ticketId, binding.assignmentId, callId), undefined);
    assert.equal(lookup(agent, 'another', binding.assignmentId, callId), undefined);
    assert.equal(lookup(agent, binding.ticketId, 'another', callId), undefined);
    const identity = shell ? row : row.parent, st = fs.statSync(f.light, { bigint: true });
    assert.ok(Object.isFrozen(identity));
    assert.equal(identity.path, f.light);
    assert.equal(identity.dev, String(st.dev));
    assert.equal(identity.ino, String(st.ino));
    fs.renameSync(f.light, f.light + '-old');
    fs.renameSync(other, f.light);
    assert.notEqual(fs.statSync(f.light, { bigint: true }).ino, st.ino);
    // Remove timestamp ambiguity. Only the recorded identity distinguishes the directories.
    await new Promise(resolve => setTimeout(resolve, 5));
    writeFileSync(join(f.night, 'hero.svg'), f.data);
    f.events[3].time = Date.now();
    for (const event of f.events.slice(-2)) event.time = Date.now() + 1;
    f.blocked(name);
  }
});

test('R16-10 native write and edit execute the lexical destination even when a shell would traverse a link first', async t => {
  for (const name of ['write', 'edit']) {
    const f = await nightReport(t), dir = parentViaLink(f), sibling = join(f.light, 'hero.svg');
    const file_path = dir + '/hero.svg';
    const args = name === 'write' ? { file_path, content: 'separate' } : { file_path, old_string: 'old', new_string: 'separate' };
    if (name === 'edit') writeFileSync(sibling, 'old');
    assert.equal(fs.realpathSync.native(join(f.light, 'alias') + '/../hero.svg'), join(f.night, 'hero.svg'));
    f.call(name, args);
    const call = f.events.at(-2).data;
    f.blocked('no execution record');
    await launchRecordedTool(f, name, args, call.callId, actual => {
      assert.equal(actual.file_path, sibling);
      writeFileSync(actual.file_path, 'separate');
    });
    assert.equal(f.register(), true, name);
    assert.deepEqual(f.policy().reuseProof.evidence.outputs, f.outputs);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
    call.arguments = JSON.stringify({ ...args, file_path: 'night/hero.svg' });
    f.blocked('conflicting request');
  }
});

test('R16-10 a native write can create a separate parent without invalidating the root conversion', async t => {
  const { workerFileTarget } = await import('./process-runtime/worker-execution.mjs');
  for (const outcome of ['success', 'ENOSPC', 'EACCES']) await t.test(outcome, async child => {
    const f = await reportingAttempt(child, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
    f.call('read_image', { path: f.immutablePath });
    f.convert('vectorize_image', { input: f.immutablePath, output: 'hero.svg' });
    const args = { file_path: 'new-sub/hero.svg', content: 'independent' };
    const dir = join(f.workspace, 'new-sub');
    const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
    await new Promise(resolve => setTimeout(resolve, 5));
    f.call('write', args, { isError: outcome !== 'success' });
    const callId = f.events.at(-2).data.callId;
    const target = () => workerFileTarget(agent, binding.ticketId, binding.assignmentId, callId);
    const attempt = launchRecordedTool(f, 'write', args, callId, async actual => {
      assert.equal(actual.file_path, join(dir, 'hero.svg'));
      assert.equal(fs.existsSync(dir), false);
      assert.equal(target().parent, undefined);
      assert.equal(target().postParent, undefined);
      if (outcome === 'EACCES') throw new Error(outcome);
      await fs.promises.mkdir(dir);
      if (outcome === 'ENOSPC') throw new Error(outcome);
      await fs.promises.writeFile(actual.file_path, actual.content);
    });
    if (outcome === 'success') await attempt;
    else await assert.rejects(attempt, { message: outcome });
    assert.equal(f.register(), true);
    assert.deepEqual(f.policy().reuseProof.evidence.outputs, [f.output]);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.output.version.bundle }), 1);
    const row = target();
    assert.equal(row.anchor.requestedDir, f.workspace);
    assert.ok(Object.isFrozen(row.anchor));
    if (outcome === 'EACCES') {
      assert.equal(row.postParent, undefined);
      assert.equal(fs.existsSync(dir), false);
    } else {
      assert.ok(Object.isFrozen(row.postParent));
      assert.equal(row.postParent.path, dir);
      assert.equal(row.postParent.ino, String(fs.statSync(dir, { bigint: true }).ino));
      fs.renameSync(dir, dir + '-original');
    }
    // A new inode or a directory created after a failed launch has no matching record.
    mkdirSync(dir);
    writeFileSync(join(dir, 'hero.svg'), 'decoy');
    assert.throws(() => f.register(), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
    fs.renameSync(dir, dir + '-decoy');
    fs.symlinkSync(dir + '-decoy', dir, 'junction');
    assert.throws(() => f.register(), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  });
});

test('R16-07 a new native parent cannot be vouched for through a substituted intermediate directory', async t => {
  const f = await nightReport(t);
  const base = join(f.workspace, 'existing'), sub = join(base, 'new-sub'), parent = join(sub, 'nested');
  mkdirSync(base);
  const args = { file_path: 'existing/new-sub/nested/hero.svg', content: 'separate' };
  f.call('write', args);
  await launchRecordedTool(f, 'write', args, f.events.at(-2).data.callId, actual => {
    mkdirSync(parent, { recursive: true });
    writeFileSync(actual.file_path, actual.content);
  });
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  // Keep the final directory inode intact while changing the existing anchor.
  fs.renameSync(base, base + '-old');
  mkdirSync(base);
  fs.renameSync(join(base + '-old', 'new-sub'), sub);
  f.blocked('replaced anchor');
  fs.renameSync(sub, join(base + '-old', 'new-sub'));
  fs.rmdirSync(base);
  fs.renameSync(base + '-old', base);
  fs.renameSync(sub, sub + '-old');
  fs.symlinkSync(sub + '-old', sub, 'junction');
  f.blocked('intermediate link');
});

test('R16-07 an intermediate link at write completion cannot become a verified missing parent by cleanup', async t => {
  const { workerFileTarget } = await import('./process-runtime/worker-execution.mjs');
  const f = await nightReport(t);
  const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
  const args = { file_path: 'new-sub/night/hero.svg', content: 'overwrite' };
  const callId = recordOverwrite(f, 'write', args, 'ENOSPC');
  const link = join(f.workspace, 'new-sub');
  await assert.rejects(launchRecordedTool(f, 'write', args, callId, actual => {
    fs.symlinkSync(f.workspace, link, 'junction');
    assert.equal(fs.realpathSync.native(actual.file_path), join(f.night, 'hero.svg'));
    throw new Error('ENOSPC');
  }), /ENOSPC/);
  fs.unlinkSync(link);
  assert.equal(workerFileTarget(agent, binding.ticketId, binding.assignmentId, callId).postParent, undefined);
  f.blocked('link removed after execution');
});

test('R15-10 native reads and edits resolve the lexical path before traversing links', async t => {
  const f = await reportingAttempt(t, 'aYb', { bytes: 'aXb', sourcePath: 'original.txt', outputPath: 'processes.json' });
  const control = join(f.workspace, 'control'), outside = join(f.workspace, 'outside');
  mkdirSync(control);
  mkdirSync(outside);
  fs.symlinkSync(outside, join(control, 'outside-link'), 'junction');
  const file_path = 'control/outside-link/../processes.json';
  f.call('read', { file_path: dirname(f.immutablePath) + '/unused/../original.txt' });
  const correct = stageReport(f, [['control/processes.json', f.data]]);
  f.call('edit', { file_path, old_string: 'X', new_string: 'Y' });
  assert.equal(f.verify('registration', correct), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, correct);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: correct[0].version.bundle }), 1);
  const wrong = stageReport(f, [['processes.json', f.data]]);
  assert.throws(() => f.verify('registration', wrong), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R15-04 native write evidence is private to the live agent and fences a changed destination', async t => {
  const { executeWorkerTool, workerFileTarget } = await import('./process-runtime/worker-execution.mjs');
  const f = await nightReport(t), { alias, path } = commandLink(f);
  const agent = f.instances.get(binding.instanceId).native.bindings.get('worker').agent;
  const args = { file_path: path, content: 'overwrite' };
  f.events.at(-1).data.meta = { outputHash: sha(f.data) };
  f.call('write', args, { isError: true });
  const callId = f.events.at(-2).data.callId;
  await assert.rejects(executeWorkerTool({ ...binding, workspace: f.workspace, check() {}, name: 'write', args,
    execution: { callId, agent }, definition: { execute(value) {
      assert.equal(value.file_path, join(f.night, 'hero.svg'));
      throw new Error('ENOSPC');
    } } }), /ENOSPC/);
  assert.equal(workerFileTarget(agent, binding.ticketId, binding.assignmentId, callId).path, join(f.night, 'hero.svg'));
  assert.equal(workerFileTarget({}, binding.ticketId, binding.assignmentId, callId), undefined);
  assert.equal(workerFileTarget(agent, binding.ticketId, 'other', callId), undefined);
  fs.unlinkSync(alias);
  mkdirSync(alias);
  writeFileSync(join(alias, 'hero.svg'), 'decoy');
  writeFileSync(join(f.night, 'hero.svg'), f.data);
  f.events[3].time = Date.now();
  f.blocked('actual execution path');
});

test('R15-11 a completed cleanup does not poison a subsequent transformation via a stable link', async t => {
  const f = await nightReport(t), { path } = commandLink(f);
  writeFileSync(join(f.workspace, path), f.data);
  const checks = [];
  for (const relative of [false, true]) for (const tool of ['vectorize_image', 'bash']) {
    const output = relative ? path : join(f.workspace, path);
    f.events.length = 2;
    f.call('bash', { command: 'rm old-preview.svg' });
    f.convert(tool, tool === 'bash' ? { command: 'magick "' + f.immutablePath + '" -resize 2x1 "' + output + '"' }
      : { input: f.immutablePath, output }, { destination: path });
    checks.push(f.register());
    assert.deepEqual(f.policy().reuseProof.evidence.outputs, f.outputs);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  }
  assert.deepEqual(checks, [true, true, true, true]);
});

test('R15-11 link history is limited to the paths and lifetime of the conversion', async t => {
  const f = await nightReport(t);
  const { path } = commandLink(f);
  writeFileSync(join(f.workspace, path), f.data);
  for (const [command, overlap] of [['ln -sfn night light/outside-link', false], ['rm old-preview.svg', true]]) {
    f.events.length = 2;
    f.call('bash', { command });
    const result = overlap && f.events.pop();
    f.convert('vectorize_image', { input: f.immutablePath, output: path });
    if (result) f.events.push(result);
    assert.equal(f.register(), true, command);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  }
  // The same command can no longer be proved disjoint if it could have
  // removed the alias while the converter was still running.
  f.events.length = 2;
  f.call('bash', { command: 'rm light/outside-link' });
  const result = f.events.pop();
  f.convert('vectorize_image', { input: f.immutablePath, output: path });
  f.events.push(result);
  f.blocked('alias removed during conversion');
});

test('R16-11 overlapping cleanup compares full link locations, including literal directory changes and moves', async t => {
  const f = await nightReport(t);
  const control = mkdtempSync(join(f.workspace, 'control-')), outside = mkdtempSync(join(f.workspace, 'outside-'));
  const relative = dir => dir.slice(f.workspace.length + 1);
  const link = dir => relative(dir) + '/outside-link';
  const output = link(control) + '/hero.svg';
  fs.symlinkSync(f.night, join(control, 'outside-link'), 'junction');
  fs.symlinkSync(control, join(f.workspace, 'control-alias'), 'junction');
  fs.symlinkSync(outside, join(f.workspace, 'outside-alias'), 'junction');
  writeFileSync(join(f.workspace, output), f.data);
  const overlap = (command, workdir) => {
    f.events.length = 2;
    f.call('bash', { command, workdir });
    const result = f.events.pop();
    f.convert('vectorize_image', { input: f.immutablePath, output });
    f.events.push(result);
  };
  for (const [command, workdir] of [
    ['rm -f ' + link(outside)], ['rm -f outside-link', outside], ['rm -f outside-alias/outside-link'],
    ['cd ' + relative(outside) + ' && rm -f outside-link'], ['pushd "' + outside + '" && rm -f outside-link'],
    ['mv ' + link(outside) + ' backup'], ['mv backup ' + link(outside)],
  ]) {
    overlap(command, workdir);
    assert.equal(f.register(), true, command);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  }
  for (const [command, workdir] of [
    ['rm -f ' + link(control)], ['rm -rf ' + relative(control)], ['rm -f outside-link', control],
    ['rm -f control-alias/outside-link'], ['cd ' + relative(control) + ' && rm -f outside-link'],
    ['mv backup ' + link(control)], ['mv ' + link(control) + ' backup'], ['mv ' + relative(control) + ' backup'],
    ['mv backup ' + relative(control)], ['ln -sfn night ' + link(control)],
    ['cd ' + relative(outside) + ' && cd ../' + relative(control) + ' && rm -f outside-link'],
  ]) {
    overlap(command, workdir);
    f.blocked(command);
  }
  // Removing another link to the same directory does not remove the link used for the conversion.
  fs.symlinkSync(f.night, join(outside, 'outside-link'), 'junction');
  overlap('rm -f ' + link(outside));
  assert.equal(f.register(), true);
});

test('R14-12 shell workdir collapses parent segments before looking up links', async t => {
  const f = await nightReport(t);
  const { alias } = commandLink(f);
  const workdir = 'light/outside-link/..';
  assert.equal(fs.realpathSync.native(alias + '/..'), f.workspace);
  const command = 'magick "' + f.immutablePath + '" -resize 2x1 hero.svg';
  const outputs = stageReport(f, [['light/hero.svg', f.data]]);
  for (const meta of [undefined, { cwd: f.light }]) {
    f.events.length = 2;
    f.convert('bash', { command, workdir }, { meta, destination: 'light/hero.svg' });
    assert.equal(f.verify('registration', outputs), true);
    assert.deepEqual(f.policy().reuseProof.evidence.outputs, outputs);
    assert.equal(f.store.discardReuseProofs({ ...binding, bundle: outputs[0].version.bundle }), 1);
  }
  const wrong = stageReport(f, [['hero.svg', f.data]]);
  f.events.length = 2;
  f.call('bash', { command, workdir });
  assert.throws(() => f.verify('registration', wrong), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R12-05 directory and file aliases are checked in command tokens, arguments, metadata and jobs', async t => {
  const f = await nightReport(t);
  const alias = join(f.workspace, 'night link');
  fs.symlinkSync(f.night, alias, 'junction');
  fs.symlinkSync(f.night, join(f.light, 'outside-link'), 'junction');
  fs.symlinkSync(join(f.night, 'hero.svg'), join(f.light, 'canvas.svg'), 'file');
  const count = f.events.length;
  for (const [name, args, cwd] of [
    ['bash', { command: 'cp other.svg "night link/hero.svg"' }],
    ['pwsh', { command: 'cp other.svg hero.svg' }, alias],
    ['write', { file_path: join(alias, 'hero.svg'), content: 'replacement' }],
    ['write', { file_path: 'light/canvas.svg', content: 'replacement' }],
    ['bash', { command: 'cat other.svg > light/canvas.svg' }],
    ['external_tool', { options: { destination: 'night link/hero.svg' } }],
    ['bash', { command: 'cd light && cp other.svg outside-link/hero.svg' }],
    ['external_tool', { workdir: 'light', argv: ['replace', 'outside-link/hero.svg'] }],
    ['bash', { command: 'cp other.svg hero.svg', workdir: f.light }, alias],
  ]) {
    f.events.length = count;
    f.call(name, args, { meta: { cwd } });
    f.blocked(JSON.stringify(args));
  }
  f.events.length = count;
  f.events.push(jobEvent('job/registered', { jobId: 'write-via-link', kind: 'bash',
    args: { workdir: alias, command: 'cp other.svg hero.svg' } }));
  f.blocked('unpaired background write');
});

test('R12-05 unresolved links fence matching names and resolvable unrelated paths stay independent', async t => {
  const f = await nightReport(t);
  const link = name => join(f.workspace, name);
  fs.symlinkSync(f.light, link('sunny'), 'junction');
  fs.symlinkSync(f.night, link('moon'), 'junction');
  mkdirSync(link('moon/future'));
  writeFileSync(link('moon/hero.svg'), f.data);
  f.events.at(-1).time = Date.now();
  // Model a stable link that predates the command, distinct from the
  // same-tick replacement cases where the original directory is unknown.
  const time = Math.max(Date.now(), Math.floor(fs.lstatSync(link('sunny')).ctimeMs) + 1);
  f.call('bash', { workdir: 'sunny', command: 'cp other.svg hero.svg' }, { time });
  f.call('write', { file_path: 'moon/future/hero.svg', content: 'nested' });
  writeFileSync(link('moon/future/hero.svg'), 'nested');
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  fs.symlinkSync(link('no-such-folder'), link('dangling'), 'junction');
  fs.symlinkSync(link('loop'), link('loop'), 'junction');
  const count = f.events.length;
  for (const bad of ['loop', 'dangling']) {
    f.events.length = count;
    f.call('bash', { workdir: bad, command: 'cp other.svg hero.svg' });
    f.blocked(bad);
    f.events.length = count;
    f.call('write', { file_path: link(bad + '/hero.svg'), content: 'replacement' });
    f.blocked(bad);
  }
});

test('R11-04 every possible directory is checked for aliases, contradictory metadata and missing arguments', async t => {
  const f = await nightReport(t);
  const count = f.events.length;
  for (const [dir, cwd] of [
    [{ cwd: 'night' }], [{ directory: './light/../night' }], [{ workdir: f.night }],
    [{ workdir: 'night' }, f.light], [{ workdir: 'light' }, f.night],
    [{ workdir: '' }], [{ workdir: '   ' }], [{ workdir: 12 }],
  ]) {
    f.events.length = count;
    f.call('pwsh', { ...dir, command: 'cp other.svg hero.svg' }, { meta: { cwd } });
    f.blocked(JSON.stringify({ dir, cwd }));
  }
  f.events.length = count;
  f.call('write', { directory: 'night', file_path: 'hero.svg', content: 'changed' }, { meta: { cwd: f.light } });
  f.blocked('requested write directory');
  f.events.length = count;
  malformedCall(f, 'write', '{"file_path":"hero.svg","content":');
  f.blocked('truncated write without result cwd');
  f.events.length = count;
  f.events.push(jobEvent('job/registered', { jobId: 'unpaired', kind: 'bash',
    args: { workdir: 'night', command: 'cp other.svg hero.svg' } }));
  f.blocked('standalone job');
});

test('R11-04 disjoint work stays independent and the assignment root supplies an absent worker directory', async t => {
  const f = await nightReport(t);
  f.call('bash', { workdir: 'light', command: 'magick a.png hero.svg' });
  f.call('write', { cwd: './light', file_path: 'hero.svg', content: 'separate' });
  f.call('bash', { directory: f.light, command: 'cp other.svg hero.svg' });
  writeFileSync(join(f.light, 'hero.svg'), 'separate');
  assert.equal(f.register(), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, f.outputs);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  delete f.instances.get(binding.instanceId).native.bindings.get('worker').cwd;
  assert.equal(f.register(), true);
  assert.equal(f.store.discardReuseProofs({ ...binding, bundle: f.outputs[0].version.bundle }), 1);
  f.call('bash', { workdir: 'night', command: 'cp other.svg hero.svg' });
  f.blocked('assignment directory');
});

test('R11-04 a relative converter destination needs one consistent working directory to prove derivation', async t => {
  const f = await nightReport(t);
  const command = 'magick "' + f.immutablePath + '" -resize 2x1 hero.svg';
  for (const [workdir, cwd] of [['light', f.night], ['night', f.light]]) {
    f.events.length = 2; // Keep only the original read.
    f.convert('bash', { workdir, command }, { meta: { cwd }, destination: 'night/hero.svg' });
    f.blocked('conflicting converter directories');
  }
  f.events.length = 2;
  f.convert('bash', { workdir: './light/../night', command }, { destination: 'night/hero.svg' });
  assert.equal(f.register(), true);
  assert.equal(f.policy().provenance[0].transformation, 'bash');
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, f.outputs);
});

test('R9-06 hero.svg and dark-hero.svg are independent outputs in both conversion orders', async t => {
  for (const reverse of [false, true]) {
    const light = '<svg id="light"/>', dark = '<svg id="dark"/>';
    const f = await reportingAttempt(t, light, {
      bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg',
      sources: (setup, logo) => [logo, setup.source('other', 'second.png', '夜间', 'page', 'matter_lineage', png(2))],
    });
    const pairs = [[f.granted[0], 'hero.svg', light], [f.granted[1], 'dark-hero.svg', dark]];
    if (reverse) pairs.reverse();
    for (const [source] of pairs) f.call('read_image', { path: source.immutablePath });
    const outputs = stageReport(f, pairs.map(([, path, data]) => [path, data]));
    for (const [source, output, bytes] of pairs) f.convert('vectorize_image', { input: source.immutablePath, output }, { bytes });
    assert.equal(f.verify('registration', outputs), true);
    const { reuseProof, provenance } = f.policy();
    assert.deepEqual(reuseProof.evidence.outputs, outputs);
    for (const [source, path, data] of pairs) {
      const row = provenance.find(item => item.outputPath === path);
      assert.equal(row.sourceAssetId, source.sourceAssetId);
      assert.equal(row.outputSha256, sha(data));
      assert.equal(row.grantId, source.grantId);
    }
    f.call('write', { path: './hero.svg', content: light }, { isError: true });
    assert.throws(() => f.verify('registration', outputs), isBlocked);
  }
});

async function textPair(t, lengths, { reverse = false, commonFirstEdit = false, padding = '' } = {}) {
  const original = id => 'heading ' + id + ':0\n' + padding;
  const counts = lengths.map(length => length - Number(commonFirstEdit));
  const edited = (id, count) => (commonFirstEdit ? 'title ' : 'heading ') + id + ':' + count + '\n' + padding;
  const f = await reportingAttempt(t, edited('a', counts[0]), {
    bytes: original('a'), sourcePath: 'a.txt', outputPath: 'edited-a.txt',
    sources(setup, first) {
      const second = setup.source('other', 'b.txt', '第二份', 'page', 'matter_lineage', original('b'));
      return reverse ? [second, first] : [first, second];
    },
  });
  // Both originals were read before any edit. The only way to choose an
  // original is to replay that output's edits against the two candidates.
  for (const source of f.granted) f.call('read', { path: source.immutablePath });
  const files = counts.map((count, index) => {
    const id = index ? 'b' : 'a', path = 'edited-' + id + '.txt';
    if (commonFirstEdit) f.call('edit', { path, old_string: 'heading', new_string: 'title' });
    for (let step = 0; step < count; step++)
      f.call('edit', { file_path: './' + path, old_string: id + ':' + step, new_string: id + ':' + (step + 1) });
    return [path, edited(id, count)];
  });
  const outputs = stageReport(f, files);
  return { f, outputs };
}

test('R9-07 two 67-step text edits bind the same outputs without source hints in both source orders', async t => {
  const signed = [];
  for (const reverse of [false, true]) {
    const { f, outputs } = await textPair(t, [67, 67], { reverse });
    assert.equal(f.verify('registration', outputs), true);
    const { provenance, reuseProof, derivedFromAsset } = f.policy();
    assert.deepEqual(derivedFromAsset, f.granted.map(source => source.artifact));
    assert.deepEqual(reuseProof.evidence.outputs, outputs);
    const links = provenance.map(row => [row.outputPath, row.sourceSha256, row.outputSha256, row.transformation]);
    assert.deepEqual(links, ['a', 'b'].map(id =>
      ['edited-' + id + '.txt', sha('heading ' + id + ':0\n'), sha('heading ' + id + ':67\n'), 'edit']));
    signed.push({ outputs: reuseProof.evidence.outputs, links });
    f.report.artifacts.reverse();
    assert.equal(f.verify('registration', [...outputs].reverse()), true);
    assert.deepEqual(f.policy().reuseProof, reuseProof);
  }
  assert.deepEqual(signed[0], signed[1]);
});

test('R9-07 only verified chains spend the 200 edits, even when both originals match the first edit', async t => {
  const { f, outputs } = await textPair(t, [100, 100], { reverse: true, commonFirstEdit: true });
  assert.equal(f.verify('registration', outputs), true);
  assert.deepEqual(f.policy().reuseProof.evidence.outputs, outputs);
});

test('R9-07 two valid text edits exceeding 200 steps together cannot publish a partial proof', async t => {
  const { f, outputs } = await textPair(t, [100, 101]);
  const originals = f.granted.map(source => source.artifact);
  assert.throws(() => f.store.inspectDerivedDeliverable(binding, originals, 'registration', outputs), inspectionLimit);
  assert.throws(() => f.verify('registration', outputs), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R9-07 the 8 MiB text allowance counts accepted chains together without charging failed probes', async t => {
  // Each input, output and intermediate result is just over 768 KiB.
  // Three edits per file cost 7.5 MiB total, four per file cost 9 MiB.
  const options = { commonFirstEdit: true, padding: '.'.repeat(768 * 1024) };
  const within = await textPair(t, [3, 3], options);
  assert.equal(within.f.verify('registration', within.outputs), true);
  assert.deepEqual(within.f.policy().reuseProof.evidence.outputs, within.outputs);
  const { f, outputs } = await textPair(t, [4, 4], options);
  const originals = f.granted.map(source => source.artifact);
  assert.throws(() => f.store.inspectDerivedDeliverable(binding, originals, 'registration', outputs), inspectionLimit);
  assert.throws(() => f.verify('registration', outputs), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R7-06 cold UTF-8 larger than 2 MiB cannot use a binary tool to produce text', async t => {
  const bytes = Buffer.from('a'.repeat(65535) + '原图' + 'x'.repeat(2 * MiB));
  const f = await reportingAttempt(t, '<svg/>', { bytes, sourcePath: 'logo.png', outputPath: 'hero.svg' });
  f.call('read_image', { path: f.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output: f.path });
  verifyColdReads(t, f, false, false);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R7-06 a binary output cannot bypass the replay limit for an oversized UTF-8 original', async t => {
  const f = await reportingAttempt(t, png(2), {
    bytes: Buffer.alloc(2 * MiB + 1, 97), sourcePath: 'drawing.svg', outputPath: 'hero.png',
  });
  f.call('read', { file_path: f.immutablePath });
  f.convert('convert_image', { input: f.immutablePath, output: f.path });
  verifyColdReads(t, f, false, false);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R7-06 source classification must agree across the path and both descriptor checks, with a fallback for missing types', async t => {
  const f = await reportingAttempt(t, '<svg/>', { bytes: png(1), sourcePath: 'logo.png', outputPath: 'hero.svg' });
  f.call('read_image', { path: f.immutablePath });
  f.convert('vectorize_image', { input: f.immutablePath, output: f.path });
  const grants = f.hub.materialGrants, authorize = grants.authorizeMaterialGrant.bind(grants);
  let classifications, budget;
  t.mock.method(grants, 'authorizeMaterialGrant', request => {
    budget = request.budget;
    return { ...authorize(request), verifiedBinary: classifications.shift() };
  });
  for (const sequence of [[false, true, true], [true, false, true], [true, true, false]]) {
    classifications = sequence;
    assert.throws(() => f.register(), isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  }
  classifications = [];
  assert.equal(f.register(), true);
  assert.equal(budget.bytes, 64 * MiB - f.original.version.size - f.output.version.size);
});

test('R5-09 missing grant digests require a local hash and conflicting descriptor evidence blocks publication', async t => {
  const f = await reportingAttempt(t);
  f.call('read_image', { path: f.immutablePath });
  f.convert('resize', { input: f.immutablePath, output: f.path });
  const grants = f.hub.materialGrants, authorize = grants.authorizeMaterialGrant.bind(grants);
  let budget, mismatch = true;
  t.mock.method(grants, 'authorizeMaterialGrant', request => {
    budget = request.budget;
    const { grantId, immutablePath } = authorize(request);
    return { grantId, immutablePath, ...(mismatch && request.fd !== undefined &&
      { verifiedSha256: sha('changed'), verifiedSize: f.original.version.size }) };
  });
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
  mismatch = false;
  assert.equal(f.register(), true);
  assert.equal(budget.bytes, 64 * 1024 * 1024 - f.original.version.size - f.output.version.size);
});

test('R4-10 the two-second deadline stops inspection without persisting partial evidence', async t => {
  const f = await reportingAttempt(t);
  f.call('read_image', { path: f.immutablePath });
  f.convert('resize', { input: f.immutablePath, output: f.path });
  const now = performance.now();
  let calls = 0;
  const clock = t.mock.method(performance, 'now', () => now + (calls++ < 2 ? 0 : 2001));
  try { assert.throws(() => f.register(), isBlocked); }
  finally { clock.mock.restore(); }
  assert.equal(f.policy().reuseProof, undefined);
  assert.equal(f.register(), true);
});

test('R4-10 rejects edit expansion and more than 200 steps before signing', async t => {
  const f = await reportingAttempt(t, 'a'.repeat(4096) + '!', { ext: 'txt', bytes: 'a'.repeat(4096) + '.' });
  f.call('read', { file_path: f.immutablePath });
  const edit = (before, after) => f.call('edit', { file_path: f.path, old_string: before, new_string: after, replace_all: true });
  edit('a', 'a'.repeat(65536));
  assert.throws(() => f.register(), isBlocked);
  f.events.length = 2;
  for (let i = 0; i < 201; i++) edit(i % 2 ? '!' : '.', i % 2 ? '.' : '!');
  assert.throws(() => f.register(), isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
});

test('R3-12 registration reconstructs a successful worker edit and never trusts an unsupported rewrite', async t => {
  const f = await derivative(t);
  const { instanceId, ticketId, assignmentId } = binding;
  const { workspace, stateDir, output, origin, immutablePath, data } = f;
  const events = [], agent = { session: { snapshotEvents: () => events } };
  const invocation = { name: 'orchestrator_report', agent, callId: 'report', arguments: { state: 'ready', artifacts: [{ path: 'result.svg' }] } };
  const worker = { id: 'worker', agent, role: 'worker', cwd: workspace, assignmentId, policy: { ticketId, assignmentId },
    toolInvocations: new Map([[invocation.callId, invocation.name]]) };
  f.instances.set(instanceId, { config: { instanceId, stateDir }, native: { bindings: new Map([[worker.id, worker]]),
    nativeInvocations: new Map([[invocation, { name: invocation.name, sessionId: worker.id }]]) } });
  f.db.prepare("UPDATE ticket SET value=json_set(value, '$.assignments[0].state', 'running')").run();
  const call = (callId, name, args) => {
    const seq = events.length + 1;
    events.push({ type: 'tool/call', seq, time: Date.now(), data: { name, callId, arguments: JSON.stringify(args) } },
      { type: 'tool/result', sourceEventSeqs: [seq], data: { message: { toolCallId: callId, isError: false } } });
  };
  const file = join(workspace, 'result.svg');
  writeFileSync(file, data);
  const register = () => f.verify('registration', [output]);
  f.pulled();
  assert.throws(register, isBlocked);
  call('read', 'read', { file_path: immutablePath });
  call('resize', 'edit', { file_path: 'result.svg', old_string: '/>', new_string: ' width="120"/>' });
  events[1].data.message.isError = true;
  assert.throws(register, isBlocked);
  events[1].data.message.isError = false;
  const currentRead = events[0].time;
  events[0].time = 1;
  assert.throws(register, isBlocked);
  events[0].time = currentRead;
  events[1].sourceEventSeqs = [0];
  assert.throws(register, isBlocked);
  events[1].sourceEventSeqs = [events[0].seq];
  worker.assignmentId = 'other';
  assert.throws(register, isBlocked);
  worker.assignmentId = assignmentId;
  writeFileSync(file, 'rewritten from scratch');
  assert.throws(register, isBlocked);
  assert.equal(f.policy().reuseProof, undefined);
  writeFileSync(file, data);
  assert.equal(register(), true);
  const { provenance, reuseProof, derivedFromAsset } = f.policy();
  assert.equal(provenance[0].sourceAssetId, origin.sourceAssetId);
  assert.equal(provenance[0].grantId, f.grantId);
  assert.equal(provenance[0].transformation, 'edit');
  assert.deepEqual(derivedFromAsset, [f.original]);
  assert.deepEqual(reuseProof.evidence.outputs, [output]);
  f.instances.delete(instanceId);
  f.db.prepare("UPDATE ticket SET value=json_set(value, '$.assignments[0].state', 'ended')").run();
  assert.deepEqual(f.finalize(), [output]);
  assert.equal(f.verify('verification', [output]), true);
  f.hub.materialGrants.revokeMaterialGrant(f.grantId);
  assert.throws(() => f.verify('verification', [output]), isBlocked);
});

test('R3-12 an unchanged handoff still verifies after worker read access ends', async t => {
  const f = await derivative(t, '<svg id="original"/>');
  f.pulled();
  f.hub.bindMaterialConsumer(({ receiver, evidenceOnly }) => receiver === binding.instanceId && evidenceOnly &&
    { ...f.scope, canRead: true, authorityRevision: 1 });
  assert.deepEqual(f.finalize(), [f.output]);
  assert.equal(f.policy().reuseProof, undefined);
  assert.equal(f.verify('verification', [f.output]), true);
});

test('R3-12 committed handoff requires exact verified source read, transformation and output before signing', async t => {
  const f = await derivative(t);
  f.db.prepare("UPDATE ticket SET value=json_set(value, '$.assignments[0].state', 'running')").run();
  const path = join(f.stateDir, 'task-files.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const report = changes => {
    manifest.tasks[binding.ticketId].versions[0].derivedFromAsset = { ...f.origin, ...changes };
    writeFileSync(path, JSON.stringify(manifest));
  };
  report();
  assert.throws(f.finalize, isBlocked);
  f.pulled({ status: 'activating' });
  assert.throws(f.finalize, isBlocked);
  f.pulled({ direct: [{ grantId: 'other' }] });
  assert.throws(f.finalize, isBlocked);
  f.pulled();
  for (const bad of [{ sourceAssetId: sha('unrelated') }, { sourceSha256: sha('another') }, { transformation: '  ' },
    { outputSha256: sha('replaced') }]) {
    report(bad);
    assert.throws(f.finalize, isBlocked);
    assert.equal(f.policy().reuseProof, undefined);
  }
  report();
  assert.deepEqual(f.finalize(), [f.output]);
  assert.equal(f.verify('verification', [f.output]), true);
  assert.deepEqual(f.policy().provenance, [{ ...f.origin, grantId: f.grantId, outputPath: 'result.svg' }]);
  f.store.db.prepare("UPDATE material_reuse_proofs SET evidence=json_set(evidence,'$.provenance[0].transformation','other')").run();
  assert.throws(() => f.verify('verification', [f.output]), isBlocked);
});

test('verified provenance permits changed bytes only for the exact source, output bundle and producing assignment', async t => {
  const f = await reuseSetup(t);
  const original = f.source('original', 'old.svg', '原稿');
  f.say('derive', '这个页面必须复用原图', [original]);
  const output = publish(f.root, binding, 'result.svg', '<svg id="original"><title>首页</title></svg>');
  f.hub.bindMaterialWork({ ...binding, workRef: f.scope.workRef });
  f.hub.issueBoundMaterialGrants(binding);
  const verify = (stage, outputs) => f.hub.verifyHostAttestedConstraints({ ...binding, stage, outputs });
  assert.equal(verify('dispatch'), true);
  assert.throws(() => verify('registration', [output]), isBlocked);
  const { signature } = f.hub.materialGrants.resolveConstraints(binding).attestation;
  const reuseProof = signReuseProof(f.hostKey, { ...binding, signature, action: 'reuse', outputs: [output] });
  const input = { ...binding, derivedFromAsset: original, outputs: [output], reuseProof };
  const record = async fields => recordDerivedDeliverable(f.runtime, { ...input, ...fields });
  await assert.rejects(record({ reuseProof: undefined }), isBlocked);
  await assert.rejects(record({ derivedFromAsset: output }), { status: 409 });
  await assert.rejects(record({ reuseProof: { ...reuseProof, signature: sha('fake') } }), isBlocked);
  await assert.rejects(record({ outputs: [original] }), isBlocked);
  const evidence = await record();
  assert.deepEqual(evidence, { derivedFromAsset: [original], reuseProof });
  assert.deepEqual(await record(), evidence);
  assert.equal(f.resolve().reuseProof, undefined);
  assert.deepEqual(f.store.resolveMaterialConstraints(binding, { hostKey: f.hostKey }).reuseProof, reuseProof);
  assert.equal(verify('registration', [output]), true);
  assert.throws(() => verify('registration', [{ ...output, version: { ...output.version, sha256: sha('another') } }]), isBlocked);
  assert.deepEqual(f.hub.finalizeReportedArtifacts({ ...binding, stateDir: join(f.root, binding.instanceId) }), [output]);
  assert.equal(verify('verification', [output]), true);
});

function setup(t) {
  const root = mkdtempSync(join(temporaryRoot, 'attestation-'));
  const hostKey = randomBytes(32);
  const source = { instanceId: 'design', ticketId: 'original', assignmentId: 'approved' };
  const asset = publish(root, source, 'original.svg', '<svg/>');
  const output = publish(root, binding, 'result.svg', '<svg id="derived"/>');
  const constraints = { ...work, requirementsRevision: 1, policy: 'must_reuse', forbidScratchRewrite: true, assets: [asset] };
  const attestation = signHostAttestedConstraints(hostKey, constraints);
  const reuseProof = signReuseProof(hostKey, { ...binding, signature: attestation.signature, action: 'reuse', outputs: [output] });
  const policy = { requirementsRevision: 1, action: 'reuse', attestation, reuseProof };
  const active = { policy };
  const open = () => new MaterialGrantStore({ dataRoot: root, hostKey,
    resolveConsumer: () => ({ ...work, canRead: true, authorityRevision: 1 }),
    resolveProducer: ({ instanceId }) => ({ ...work, visibility: 'matter_lineage', stateDir: join(root, instanceId) }),
    resolveConstraints: ({ instanceId }) => instanceId === 'design' ? null : active.policy });
  let store = open();
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  store.finalizeArtifacts(source);
  const request = { receiver: binding.instanceId, ticketId: binding.ticketId, assignmentId: binding.assignmentId, artifact: asset };
  const issue = () => store.issueMaterialGrant({ ...request, expiresAt: Date.now() + 60000 });
  const verify = (stage, overrides) => store.verifyHostAttestedConstraints({ ...binding, stage, outputs: [output], ...overrides });
  return { hostKey, root, output, asset, attestation, policy, active, issue, verify,
    reopen() { store.close(); store = open(); }, get store() { return store; },
    path: () => store.authorizeMaterialGrant(request).immutablePath };
}

test('requires the exact signed source and a live grant at dispatch and pins both through restart', t => {
  const f = setup(t);
  assert.throws(() => f.verify('dispatch'), isBlocked);
  const grant = f.issue();
  assert.throws(() => f.verify('tool'), isBlocked);
  assert.equal(f.verify('dispatch'), true);
  f.reopen();
  assert.equal(f.verify('dispatch'), true);
  assert.equal(f.verify('tool'), true);
  assert.throws(() => f.verify('tool', { assignmentId: 'successor' }), isBlocked);
  f.active.policy = null;
  assert.throws(() => f.verify('tool'), isBlocked);
  f.active.policy = f.policy;
  f.store.revokeMaterialGrant(grant);
  f.issue();
  assert.throws(() => f.verify('tool'), isBlocked);
  assert.throws(() => f.verify('dispatch'), isBlocked);
});

test('rejects wrong key, changed instructions, altered digest, producer substitution, stale revision and scratch work', t => {
  const f = setup(t);
  const context = { ...work, stage: 'dispatch', requirementsRevision: 1, action: 'inspect', verifyAsset: () => true };
  assert.throws(() => verifyHostAttestedConstraints(randomBytes(32), f.attestation, context), isBlocked);
  for (const mutate of [
    rule => { rule.matterId = 'different'; }, rule => { rule.policy = 'optional'; },
    rule => { rule.forbidScratchRewrite = false; }, rule => { rule.assets[0].ticketId = 'other'; },
    rule => { rule.assets[0].version.sha256 = sha('rewritten'); }, rule => { rule.assets = []; },
  ]) {
    const changed = structuredClone(f.attestation);
    mutate(changed.constraints);
    assert.throws(() => verifyHostAttestedConstraints(f.hostKey, changed, context), isBlocked);
  }
  for (const patch of [{ requirementsRevision: 2 }, { workRef: 'reopened' }, { action: 'rewrite' },
    { scratchRewrite: true }, { verifyAsset: async () => true }, { stage: 'unknown' }])
    assert.throws(() => verifyHostAttestedConstraints(f.hostKey, f.attestation, { ...context, ...patch }), isBlocked);
});

test('registration rejects unsigned outputs and replayed evidence, acceptance rechecks inputs and outputs', t => {
  const f = setup(t);
  f.issue();
  f.verify('dispatch');
  const proof = f.policy.reuseProof;
  for (const invalid of [undefined, f.attestation,
    { ...proof, evidence: { ...proof.evidence, action: 'rewrite' } },
    signReuseProof(f.hostKey, { ...proof.evidence, assignmentId: 'different' }),
    signReuseProof(f.hostKey, { ...proof.evidence, outputs: [f.asset] }),
    signReuseProof(f.hostKey, { ...proof.evidence, signature: sha('other requirement') })]) {
    f.policy.reuseProof = invalid;
    assert.throws(() => f.store.finalizeArtifacts(binding), isBlocked);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM artifact_versions').get().n, 1);
  }
  f.policy.reuseProof = proof;
  assert.throws(() => f.verify('verification'), isBlocked);
  assert.deepEqual(f.store.finalizeArtifacts(binding), [f.output]);
  assert.equal(f.verify('verification'), true);
  assert.throws(() => f.verify('verification', { outputs: [] }), isBlocked);
  f.policy.action = 'rewrite';
  assert.throws(() => f.verify('verification'), isBlocked);
  f.policy.action = 'reuse';
  const file = f.store.db.prepare('SELECT immutablePath FROM artifact_versions WHERE ticketId=?').get(binding.ticketId).immutablePath;
  chmodSync(file, 0o600);
  writeFileSync(file, 'unexpected');
  assert.throws(() => f.verify('verification'), isBlocked);
});

test('only a committed local ready report can publish its exact review evidence while awaiting acceptance', t => {
  const f = setup(t);
  f.issue();
  f.verify('dispatch');
  const db = new DatabaseSync(join(f.root, binding.instanceId, 'orchestrator.sqlite'));
  t.after(() => db.close());
  const ticket = JSON.parse(db.prepare('SELECT value FROM ticket WHERE id=?').get(binding.ticketId).value);
  const at = new Date().toISOString(), summary = '待核实的图稿';
  const review = { at, summary, evidenceRef: evidenceKey('local-result', binding.assignmentId, 'ready', summary, '') };
  const report = { id: binding.assignmentId, state: 'running', report: { state: 'waiting', at, summary },
    execution: { lastWorkerReport: { state: 'ready', at } }, resultReviews: [review] };
  const submit = patch => {
    db.prepare('UPDATE ticket SET value=? WHERE id=?')
      .run(JSON.stringify({ ...ticket, assignments: [{ ...report, ...patch }] }), binding.ticketId);
    return f.store.finalizeArtifacts(binding);
  };
  for (const patch of [{ execution: {} }, { execution: { lastWorkerReport: { state: 'waiting', at } } },
    { resultReviews: [] }, { resultReviews: [{ ...review, evidenceRef: 'old' }] },
    { resultReviews: [{ ...review, decision: { kind: 'continue' } }] }, { executionTarget: 'design' }])
    assert.throws(() => submit(patch));
  assert.deepEqual(f.store.verificationOutputs(binding), []);
  assert.deepEqual(submit({}), [f.output]);
  assert.equal(f.verify('verification'), true);
});

test('a queued tool cannot start when the original disappears or the host forbids a scratch rewrite', t => {
  const f = setup(t);
  f.issue();
  f.verify('dispatch');
  const item = { phase: 'running', generation: 1, stopEpoch: 0, peer: {}, pullProtocol: 1, operationProtocol: 2,
    config: { instanceId: binding.instanceId, stateDir: join(f.root, binding.instanceId) } };
  const launchLock = new LaunchLock(f.root);
  t.after(() => launchLock.close());
  const manager = { launchLock, instances: new Map([[binding.instanceId, item]]), topologyTransitions: new Set(),
    capabilityTransitions: new Set(), capabilityHolds: new Map(), requireHostAttestedConstraints: true,
    verifyHostAttestedConstraints: input => {
      assert.equal(launchLock.db.isTransaction, true);
      assert.equal(input.stage, 'tool');
      return f.store.verifyHostAttestedConstraints(input);
    } };
  const permits = new OperationPermits(manager);
  let started = 0;
  function queue() {
    const gate = permits.gate(item, 1).open({ ...binding, sessionId: 's', tool: 'write' });
    gate.accept({ id: gate.id });
    return () => {
      try { gate.lock(() => ++started); } finally { gate.finish(); }
    };
  }
  queue()();
  const unsafe = queue();
  f.policy.action = 'rewrite';
  assert.throws(unsafe, isBlocked);
  f.policy.action = 'reuse';
  const missing = queue();
  rmSync(f.path());
  assert.throws(missing, isBlocked);
  assert.throws(() => f.store.finalizeArtifacts(binding), isBlocked);
  assert.equal(started, 1);
});

test('the daily Store signs every rule and the shared host checks original bytes and protected paths at all four stages', async t => {
  const root = mkdtempSync(join(temporaryRoot, 'attested-hub-')), key = randomBytes(32);
  const daily = new Store(join(root, 'daily.sqlite')), workRef = 'JW-initial';
  const { conversationId, generation } = daily.initializeSessionBinding();
  const scope = { projectKey: 'project', matterId: 'alpha', workRef };
  const hub = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false, hostKey: key,
    resolveConstraints: query => daily.resolveMaterialConstraints(query, { hostKey: key }) });
  t.after(() => { hub.close(); daily.close(); rmSync(root, { recursive: true, force: true }); });
  hub.bindMaterialBrowser(daily);
  const source = { instanceId: 'design', ticketId: 'design', assignmentId: 'publish' };
  hub.bindMaterialConsumer(({ receiver }) => receiver === binding.instanceId && { ...scope, canRead: true, authorityRevision: 4 });
  daily.materialBinding = query => {
    const ref = hub.materialWorkRef(query);
    return ref && hub.materialScope(ref);
  };
  await mutateProject(daily, { revision: 0, id: scope.projectKey, name: '原图', mode: 'sj', action: 'create' });
  const current = () => daily.setting('projects-matters');
  await mutateMatter(daily, { revision: current().revision, id: scope.matterId, title: '原图', projectId: scope.projectKey,
    scope: '设计', acceptanceCriteria: '原件核实', targetMilestone: '交互 Demo', action: 'create' });
  const { value, revision } = current();
  Object.assign(value.matters.find(row => row.id === scope.matterId), { workRefs: [workRef], activeWorkRef: workRef, conversationId });
  daily.save('projects-matters', revision, value);
  const original = publish(root, source, 'original.svg', '<svg/>');
  const output = publish(root, binding, 'result.svg', '<svg/>');
  for (const assignment of [source, binding]) hub.bindMaterialWork({ ...assignment, workRef });
  const finalize = assignment => hub.finalizeReportedArtifacts({ ...assignment, stateDir: join(root, assignment.instanceId) });
  assert.deepEqual(finalize(source), [original]);
  const view = { receiver: binding.instanceId, ticketId: binding.ticketId, assignmentId: binding.assignmentId };
  const { grantId } = hub.authorizeMaterialGrant({ ...view, artifact: original });
  assert.deepEqual(hub.issueBoundMaterialGrants(binding), [grantId]);
  const read = async materialConsumer => {
    const path = '/api/system/design/artifacts/design/@version/publish/' + original.version.bundle + '/original.svg';
    const chunks = [], res = new Writable({ write(data, _, next) { chunks.push(data); next(); } });
    res.writeHead = status => assert.equal(status, 200);
    await handleArtifactRequest({ path, req: { method: 'GET', url: path + '?receiver=design&download=1' }, res,
      system: { materialConsumer, manager: { materialGrants: hub.materialGrants } } });
    return Buffer.concat(chunks).toString();
  };
  assert.equal(await read(), '<svg/>');
  let calls = 0;
  const viewer = hub.materialGrants.authenticatedConsumer({}, original);
  await assert.rejects(read(async () => ++calls === 1 ? viewer : { ...viewer, assignmentId: 'another' }), { status: 403 });
  assert.equal(calls, 2);
  daily.addTurn({ id: 'original', conversationId, generation, user: '必须复用原图。不得修改 assets/core',
    source: 'user', status: 'streaming', createdAt: new Date().toISOString(), contextTagIds: ['matter:alpha'] });
  const verify = (stage, extra) => hub.verifyHostAttestedConstraints({ ...binding, stage, ...extra });
  const clarification = daily.resolveMaterialConstraints(binding, { hostKey: key });
  assert.deepEqual(clarification, { status: 'unreadable', code: 'ASSET_CLARIFICATION_REQUIRED',
    reason: '请先指定要复用的原件，确认后再继续推进。' });
  assert.equal(hub.materialPolicy(binding).missingMaterial.policy, 'must_reuse');
  assert.equal(hub.materialPolicy(binding).constraintsRequired, true);
  assert.throws(() => daily.prepareMaterialDispatch({ workRef, conversationId, matterId: scope.matterId },
    { hostKey: key }), { status: 409, code: clarification.code, message: clarification.reason });
  assert.throws(() => verify('dispatch'), isBlocked);
  daily.attestHostAttestedConstraints({ matterId: 'alpha', userMessageId: 'original', must_reuse: ['必须复用原图'], assets: [original] });
  const next = 'JW-rework';
  daily.prepareMaterialDispatch({ workRef: next, conversationId, matterId: scope.matterId }, { hostKey: key });
  assert.deepEqual(daily.mattersForWork(next), []);
  assert.deepEqual(hub.materialScope(next), { ...scope, workRef: next });
  hub.setWorkScopes(next, [{ projectKey: scope.projectKey, sources: [] }]);
  assert.deepEqual(hub.materialScope(next), { ...scope, workRef: next });
  assert.deepEqual(hub.materialPolicy(binding), { constraintsRequired: true, mustNotTouch: ['assets/core'], missingMaterial: null });
  assert.equal(verify('dispatch'), true);
  assert.equal(verify('tool', { tool: 'read' }), true);
  const signed = daily.resolveMaterialConstraints(binding, { hostKey: key });
  assert.equal(signed.status, 'ok');
  const tampered = structuredClone(signed);
  tampered.constraints.find(rule => rule.kind === 'must_not_touch').paths = ['something-else'];
  const invalid = new MaterialGrantStore({ dataRoot: root, db: hub.db, hostKey: key, resolveConstraints: () => tampered,
    resolveConsumer: () => ({ ...scope, canRead: true, authorityRevision: 4 }) });
  try {
    for (const stage of ['dispatch', 'tool', 'registration', 'verification'])
      assert.throws(() => invalid.verifyHostAttestedConstraints({ ...binding, stage, outputs: [output] }), isBlocked);
  } finally { invalid.close(); }
  for (const request of [{ tool: 'edit', path: 'Assets/CORE/icon.svg' }, { tool: 'write' }, { tool: 'pwsh' },
    { tool: 'write', path: 'repo/assets/core/file' }, { tool: 'edit', path: 'repos/one/assets/core/file' }])
    assert.throws(() => verify('tool', request), isBlocked);
  assert.equal(verify('tool', { tool: 'edit', path: 'assets/other/icon.svg' }), true);
  assert.throws(() => verify('registration', { outputs: [{ ...output, version: { ...output.version, sha256: sha('changed') } }] }), isBlocked);
  assert.throws(() => verify('registration', { outputs: [{ ...output, version: { ...output.version, path: 'assets/core/icon.svg' } }] }), isBlocked);
  assert.throws(() => verify('verification', { outputs: [output] }), isBlocked);
  assert.deepEqual(finalize(binding), [output]);
  assert.deepEqual(hub.verificationOutputs(binding), [output]);
  assert.equal(verify('verification', { outputs: [output] }), true);
  assert.deepEqual(hub.resolveFinalizedArtifact({ ...binding, bundle: output.version.bundle, path: 'result.svg' }),
    { ...output, originWorkRef: workRef, producerTicketId: binding.ticketId, producerAssignmentId: binding.assignmentId });
  hub.revokeMaterialGrant(grantId);
  finalize(source);
  assert.throws(() => hub.authorizeMaterialGrant({ ...view, artifact: original }), { code: 'MATERIAL_DENIED' });
  assert.throws(() => verify('tool', { tool: 'read' }), isBlocked);
  const browser = hub.materialGrants.authenticatedConsumer({}, original);
  const browserGrant = hub.authorizeMaterialGrant({ ...browser, artifact: original });
  hub.revokeMaterialGrant(browserGrant.grantId);
  await assert.rejects(read(), { status: 403 });
  daily.db.prepare('UPDATE matter_attestation_key SET value=randomblob(32)').run();
  assert.deepEqual(daily.resolveMaterialConstraints(binding, { hostKey: key }).status, 'unreadable');
  for (const stage of ['dispatch', 'tool', 'registration', 'verification'])
    assert.throws(() => verify(stage, { outputs: [output] }), isBlocked);
});

test('dispatch and publication issue idempotent grants restricted to live project, lineage and operation authority', t => {
  const root = mkdtempSync(join(temporaryRoot, 'bound-grants-'));
  const live = { ...work, workRef: 'next', lineage: ['work'], canRead: true, authorityRevision: 1 };
  const hub = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false, resolveConsumer: () => live });
  t.after(() => { hub.close(); rmSync(root, { recursive: true, force: true }); });
  hub.setWorkScopes(work.workRef, [work]);
  hub.setWorkScopes(live.workRef, [live]);
  const versions = [];
  for (const [i, visibility] of ['matter_lineage', 'restricted_ops', 'project_shared'].entries()) {
    const producer = { instanceId: 'studio' + i, ticketId: 'original', assignmentId: 'v1' };
    const version = publish(root, producer, 'file.svg', '<svg/>');
    hub.bindMaterialWork({ ...producer, workRef: work.workRef });
    hub.finalizeReportedArtifacts({ ...producer, visibility, stateDir: join(root, producer.instanceId) });
    versions.push(version);
  }
  hub.bindMaterialWork({ ...binding, workRef: live.workRef });
  const request = { receiver: binding.instanceId, ticketId: binding.ticketId, assignmentId: binding.assignmentId };
  const read = artifact => hub.authorizeMaterialGrant({ ...request, artifact });
  const id = read(versions[0]).grantId;
  assert.throws(() => read(versions[1]));
  assert.ok(read(versions[2]).grantId);
  assert.equal(hub.issueBoundMaterialGrants(binding).length, 2);
  assert.equal(read(versions[0]).grantId, id);
  Object.assign(live, { restrictedOps: true, operationId: 'preview' });
  assert.equal(hub.issueBoundMaterialGrants(binding).length, 3);
  assert.ok(read(versions[1]).grantId);
  live.operationId = 'other';
  assert.throws(() => read(versions[1]));
  live.lineage = [];
  assert.throws(() => read(versions[0]));
  assert.ok(read(versions[2]).grantId);
  live.projectKey = 'other';
  assert.throws(() => read(versions[2]));
});

test('raw host rules remain compatible, malformed decisions and asynchronous resolution cannot mean no restrictions', t => {
  const root = mkdtempSync(join(temporaryRoot, 'legacy-rules-'));
  let result = null;
  const hub = new MaterialGrantStore({ dataRoot: root, hostKey: randomBytes(32),
    resolveConstraints: () => result, resolveConsumer: () => ({ ...work, canRead: true, authorityRevision: 3 }) });
  t.after(() => { hub.close(); rmSync(root, { recursive: true, force: true }); });
  const verify = () => hub.verifyHostAttestedConstraints({ ...binding, stage: 'dispatch' });
  for (result of [null, [], { status: 'none' }]) assert.equal(verify(), true);
  for (result of [undefined, {}, Promise.resolve(null), { status: 'unreadable' }, { status: 'other' },
    { status: 'ok', constraints: [] }, { status: 'ok', constraints: [{ kind: 'must_not_touch', paths: ['a'] }] },
    { status: 'none', constraints: [{ kind: 'must_reuse' }] }]) assert.throws(verify, isBlocked);
  result = [{ kind: 'draft', materialId: 'provisional', critical: false, originalText: 'draft',
    headSha: 'a'.repeat(40), justification: 'The draft was optional.' }];
  assert.equal(hub.materialPolicy(binding).missingMaterial.policy, 'draft');
  result = { kind: 'required', materialId: 'essential' };
  assert.equal(hub.materialPolicy(binding).missingMaterial.policy, 'required');
  assert.throws(verify, isBlocked);
  result = { kind: 'must_not_touch', paths: ['docs/'] };
  assert.equal(verify(), true);
  result = [result];
  assert.equal(verify(), true);
  result = { status: 'none' };
  assert.throws(verify, isBlocked);
});
