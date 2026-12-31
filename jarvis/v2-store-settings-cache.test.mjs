import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { SharedTaskStore } from './workspace-hub/shared-task-store.mjs';

const id = 'projects-matters';
const workRef = 'JW-origin';
const scope = { projectKey: 'studio', matterId: 'page', workRef };

function fixture(t, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'sj-settings-'));
  const file = join(dir, 'daily.sqlite');
  const store = new Store(file);
  const other = new DatabaseSync(file);
  const hub = new SharedTaskStore({ dataRoot: join(dir, 'hub'), browserStore: store, tmutil: false });
  t.after(() => {
    hub.close();
    other.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { conversationId, generation } = store.initializeSessionBinding();
  const matter = { id: 'page', title: '首页', projectId: 'studio', conversationId, createdAt: '2026-12-01T00:00:00Z',
    workRefs: [workRef], activeWorkRef: workRef, status: 'active' };
  store.save(id, 0, { projects: [{ id: 'studio', materialVisibility: 'project_shared' }],
    matters: [...extra, matter], trash: [] });
  return { store, other, hub, conversationId, generation, file };
}

test('a separate connection changes revision, visibility and ownership on the very next read', t => {
  const { store, other, hub } = fixture(t);
  const original = store.setting(id);
  assert.deepEqual(hub.materialScope(workRef), scope);
  assert.equal(hub.materialVisibility(workRef), 'project_shared');
  other.exec(`UPDATE settings SET revision=revision+1,
    value=json_set(value,'$.matters[0].materialVisibility','restricted_ops') WHERE id='projects-matters'`);
  assert.equal(hub.materialVisibility(workRef), 'restricted_ops');
  assert.equal(store.setting(id).revision, original.revision + 1);
  assert.throws(() => store.save(id, original.revision, original.value), { status: 409 });
  // Some journal updates deliberately keep the visible revision unchanged.
  other.exec(`UPDATE settings SET value=json_set(value,'$.matters[0].createdAt','2026-12-02T00:00:00Z')
    WHERE id='projects-matters'`);
  assert.deepEqual(store.mattersForWork(workRef), []);
  assert.match(hub.materialScope(workRef).projectKey, /^work:/);
  assert.equal(store.setting(id).value.matters[0].createdAt, '2026-12-02T00:00:00Z');
});

test('grant revocation, rollback and deletion never reuse a cached authorization', t => {
  const { store, other, conversationId, generation } = fixture(t);
  const turn = { id: 'author', user: '开启自动推进', source: 'user', status: 'streaming',
    conversationId, generation, createdAt: '2026-12-02T00:00:00Z', contextTagIds: ['matter:page'] };
  store.addTurn(turn);
  store.updateTurn({ ...turn, status: 'complete' });
  const { revision, value } = store.setting(id);
  const grant = value.matters[0].autonomyGrant;
  assert.ok(grant?.id);
  const current = () => store.setting(id).value.matters[0].autonomyGrant;
  other.exec('UPDATE autonomy_grants SET revoked=1');
  assert.equal(current(), undefined);
  assert.equal(store.autonomyGrant('page').valid, false);
  other.exec('UPDATE autonomy_grants SET revoked=0');
  assert.deepEqual(current(), grant);
  assert.throws(() => store.atomic(() => {
    store.db.exec('UPDATE autonomy_grants SET revoked=1');
    assert.equal(current(), undefined);
    throw new Error('rollback');
  }), /rollback/);
  assert.deepEqual(current(), grant);
  other.exec('DELETE FROM autonomy_grants');
  assert.equal(current(), undefined);
  assert.equal(store.setting(id).revision, revision);
});

test('editing returned settings or owner lists cannot change the next read or its permissions', t => {
  const { store, hub } = fixture(t);
  const row = store.setting(id);
  row.value.projects[0].materialVisibility = 'restricted_ops';
  row.value.matters[0].projectId = 'another';
  row.value.matters[0].workRefs.length = 0;
  store.mattersForWork(workRef).push('other');
  assert.deepEqual(store.mattersForWork(workRef), ['page']);
  assert.deepEqual(hub.materialScope(workRef), scope);
  assert.equal(hub.materialVisibility(workRef), 'project_shared');
  assert.deepEqual(store.setting(id).value.matters[0].workRefs, [workRef]);
  assert.throws(() => { store.matterRecord('page').workRefs.length = 0; }, TypeError);
  assert.throws(() => { store.settingReadOnly(id).value.projects[0].materialVisibility = 'restricted_ops'; }, TypeError);
  assert.equal(hub.materialVisibility(workRef), 'project_shared');
  const basic = store.setting('basic');
  const name = basic.value.assistantName;
  basic.value.assistantName = 'edited';
  assert.equal(store.setting('basic').value.assistantName, name);
  assert.equal(store.save('basic', basic.revision, basic.value).value.assistantName, 'edited');
});

test('invalid legacy elements leave valid owners, visibility and signed material restrictions intact', t => {
  const { store, hub, other, conversationId, generation } = fixture(t);
  const hostKey = Buffer.alloc(32, 1);
  const resolve = () => store.resolveMaterialConstraints(scope, { hostKey });
  store.addTurn({ id: 'protect', user: '不得修改 logo.png', source: 'user', status: 'streaming',
    conversationId, generation, createdAt: '2026-12-02T00:00:00Z', contextTagIds: ['matter:page'] });
  const before = resolve();
  assert.equal(before.status, 'ok');
  assert.deepEqual(before.constraints.map(rule => rule.kind), ['must_not_touch']);
  const original = store.setting(id);
  const invalid = [null, false, 0, 'invalid', []];
  for (const field of ['projects', 'matters']) {
    const value = { ...original.value, [field]: [...invalid, ...original.value[field]] };
    other.prepare('UPDATE settings SET value=? WHERE id=?').run(JSON.stringify(value), id);
    assert.deepEqual(store.mattersForWork(workRef, conversationId), ['page']);
    assert.deepEqual(hub.materialScope(workRef), scope);
    assert.equal(hub.materialVisibility(workRef), 'project_shared');
    assert.deepEqual(store.matterDecisions('page'), []);
    assert.deepEqual(resolve(), before);
    assert.equal(store.resolveMaterialConstraints(scope).status, 'unreadable');
    assert.deepEqual(store.setting(id), { revision: original.revision, value });
  }
});

test('saving and reopening legacy elements preserves a verified grant and respects revocation', t => {
  const { store, other, conversationId, generation, file } = fixture(t);
  const turn = { id: 'authorize', user: '开启自动推进', source: 'user', status: 'streaming',
    conversationId, generation, createdAt: '2026-12-02T00:00:00Z', contextTagIds: ['matter:page'] };
  store.addTurn(turn);
  store.updateTurn({ ...turn, status: 'complete' });
  const grant = store.autonomyGrant('page');
  assert.equal(grant.valid, true);
  const { revision, value } = store.setting(id);
  value.matters.unshift(null, 0, false, 'invalid', []);
  value.projects.unshift(null);
  other.prepare('UPDATE settings SET value=? WHERE id=?').run(JSON.stringify(value), id);
  assert.deepEqual(store.autonomyGrant('page'), grant);
  assert.deepEqual(store.save(id, revision, value).value, value);
  const reopened = new Store(file);
  try {
    assert.deepEqual(reopened.mattersForWork(workRef), ['page']);
    assert.deepEqual(reopened.autonomyGrant('page'), grant);
    other.exec('UPDATE autonomy_grants SET revoked=1');
    assert.equal(reopened.autonomyGrant('page').valid, false);
  } finally { reopened.close(); }
});

test('legacy elements do not prevent new material restrictions or explicit grants for a valid matter', t => {
  const { store, conversationId, generation } = fixture(t, [null, 'invalid']);
  const { revision, value } = store.setting(id);
  value.projects.unshift(null);
  store.save(id, revision, value);
  const turn = { source: 'user', status: 'streaming', conversationId, generation,
    createdAt: '2026-12-02T00:00:00Z', contextTagIds: ['matter:page'] };
  const hostKey = Buffer.alloc(32, 1);
  store.addTurn({ ...turn, id: 'protect', user: '不得修改 logo.png' });
  store.prepareMaterialDispatch({ ...scope, conversationId }, { hostKey });
  assert.deepEqual(store.resolveMaterialConstraints(scope, { hostKey }).constraints.map(rule => rule.kind), ['must_not_touch']);
  const authorize = { ...turn, id: 'authorize', user: '开启自动推进' };
  store.addTurn(authorize);
  store.updateTurn({ ...authorize, status: 'complete' });
  const grant = store.autonomyGrant('page');
  assert.equal(grant.valid, true);
  assert.equal(store.consumeAutonomyGrant(grant.grantId, 'first'), true);
  assert.equal(store.autonomyGrant('page').remaining, grant.remaining - 1);
});

test('invalid legacy elements cannot mask duplicate matter or project IDs', t => {
  const { store, other } = fixture(t);
  const { value } = store.setting(id);
  for (const field of ['projects', 'matters']) {
    const [record] = value[field];
    const duplicate = { ...value, [field]: [record, null, false, record] };
    other.prepare('UPDATE settings SET value=? WHERE id=?').run(JSON.stringify(duplicate), id);
    assert.throws(() => store.mattersForWork(workRef), { status: 409 });
    assert.equal(store.resolveMaterialConstraints(scope).status, 'unreadable');
  }
});

test('a shared work stays isolated when a legacy owner can only identify its multiple links', t => {
  const { hub } = fixture(t);
  hub.bindMaterialBrowser({ mattersForWork: () => ['page', 'other'] });
  assert.match(hub.materialScope(workRef).matterId, /^work:/);
});

test('savepoint reads respect same-revision edits, nested rollback and later committed links', t => {
  const { store, hub, other } = fixture(t);
  assert.deepEqual(hub.materialScope(workRef), scope);
  store.atomic(() => {
    assert.deepEqual(store.mattersForWork('JW-unlinked'), []);
    assert.deepEqual(hub.materialScope(workRef), scope);
    assert.throws(() => store.atomic(() => {
      store.db.exec("UPDATE settings SET value=json_set(value,'$.matters[0].projectId','draft') WHERE id='projects-matters'");
      assert.equal(hub.materialScope(workRef).projectKey, 'draft');
      throw new Error('rollback');
    }), /rollback/);
    assert.deepEqual(hub.materialScope(workRef), scope);
  });
  assert.deepEqual(hub.materialScope(workRef), scope);
  other.exec('DELETE FROM work_matter_links');
  store.atomic(() => assert.deepEqual(store.mattersForWork(workRef), []));
  assert.match(hub.materialScope(workRef).matterId, /^work:/);
});

test('durable links survive truncated work lists and reject ambiguous, deleted and foreign owners', t => {
  const { store, other, hub, conversationId, file } = fixture(t);
  const { revision, value } = store.setting(id);
  const [page] = value.matters;
  value.matters.push({ ...page, id: 'alpha', conversationId: 'elsewhere' });
  page.workRefs = ['JW-later'];
  store.save(id, revision, value);
  assert.deepEqual(store.mattersForWork(workRef), ['alpha', 'page']);
  assert.deepEqual(store.mattersForWork(workRef, conversationId), ['page']);
  assert.match(hub.materialScope(workRef).matterId, /^work:/);
  other.exec("DELETE FROM work_matter_links WHERE matter_id='alpha'");
  assert.deepEqual(hub.materialScope(workRef), scope);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // The runtime opens an existing Store without running migrations during a hold.
    const reader = Object.create(Store.prototype, { db: { value: db } });
    assert.deepEqual(reader.mattersForWork(workRef), ['page']);
    other.exec("UPDATE settings SET value=json_set(value,'$.matters[0].conversationId','other') WHERE id='projects-matters'");
    assert.deepEqual(reader.mattersForWork(workRef), []);
    assert.deepEqual(store.mattersForWork(workRef), []);
  } finally { db.close(); }
});

test('500 consecutive work and material scope lookups take less than 50 ms on 500 KiB of settings', t => {
  const extra = Array.from({ length: 499 }, (_, i) => ({
    id: 'item-' + i, projectId: 'studio', title: '事项 ' + i, scope: '核对项目资料'.repeat(56),
    workRefs: ['JW-' + i], conversationId: 'history', createdAt: '2026-12-01T00:00:00Z',
  }));
  const { store, hub } = fixture(t, extra);
  const bytes = store.db.prepare('SELECT length(CAST(value AS BLOB)) AS bytes FROM settings WHERE id=?').get(id).bytes;
  assert.ok(bytes >= 500 * 1024);
  const pairs = [];
  const start = performance.now();
  for (let i = 0; i < 500; i++) pairs.push([store.mattersForWork(workRef), hub.materialScope(workRef)]);
  const ms = performance.now() - start;
  t.diagnostic(`${bytes} bytes, 500 pairs in ${ms.toFixed(2)} ms`);
  for (const pair of pairs) assert.deepEqual(pair, [['page'], scope]);
  assert.ok(ms < 50, `Expected < 50 ms, got ${ms.toFixed(2)} ms`);
});
