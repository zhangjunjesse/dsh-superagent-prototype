import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { listen, listenApp } from '../http.test-helpers.mjs';
import { createApp } from '../server.mjs';
import { UserError } from '../config.mjs';
import { collectWorkAssetScopes } from '../projects-matters.mjs';
import {
  SharedTaskStore, WarmSlotPool, ensureBareHub, gitRun, inspectDirtyAndCommit, prepareFolderOverlay, syncLocalRepo, withFileLock,
} from '../workspace-hub/index.mjs';
import { JarvisRuntime } from './runtime.mjs';
import { apply, createJarvisHandler } from './index.mjs';
import { SelfUpdateService } from './self-update-service.mjs';
import { createPrecisionBackup, restorePrecisionBackup, verifyPrecisionBackup } from './self-update.mjs';

const write = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const read = file => readFileSync(file, 'utf8');
const git = async (cwd, ...args) => (await gitRun(cwd, args)).trim();
const api = '/api/workspace-hub/';
const projects = '/api/projects-matters';
const csrf = 'test-workspace';

function temporary(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sj-hub-api-')));
  const env = process.env;
  process.env = { ...env, SUPERJARVIS_DATA_DIR: join(root, 'data'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_AUTHOR_NAME: 'Workspace Test', GIT_AUTHOR_EMAIL: 'test@localhost',
    GIT_COMMITTER_NAME: 'Workspace Test', GIT_COMMITTER_EMAIL: 'test@localhost' };
  t.after(() => { process.env = env; rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return root;
}

// HTTP, the two SQLite databases, Git, slots, overlays and rollback are real.
// Only authentication, the unused model and the optional update worker are local fixtures.
async function fixture(t, { services = {}, config = {}, envOnly = false, root = temporary(t) } = {}) {
  const legacyDir = join(root, 'old', 'workspaces');
  const browserPeer = { principal: { kind: 'owner' } };
  const ctx = {
    on: () => () => {}, get: () => undefined, webServer: {}, sessionPersistence: { flush: async () => {} },
    connection: {
      browserPeer, requestRejection: req => req.headers.cookie === 'login=yes' ? undefined : 401,
      admit: req => ({ peer: req.headers['x-api'] ? { ...browserPeer } : browserPeer }),
    },
  };
  let server, client, runtime;
  const close = async () => {
    server.closeAllConnections();
    server.close();
    await runtime.close();
  };
  async function start() {
    runtime = new JarvisRuntime(ctx, { dataFile: join(root, 'daily.sqlite'), workspace: join(root, 'chat'),
      workspaceHub: { ...(!envOnly && { dataRoot: join(root, 'custom') }), tmutil: false, legacyDir },
      ...(typeof config === 'function' ? config(root) : config) });
    server = createServer(createJarvisHandler(ctx, runtime, { csrf, ...services }));
    client = await listen(t, server);
    ctx.webServer.port = client.port;
  }
  await start();
  t.after(close);
  const request = async (action, input, { status = 200, headers = {}, method = input ? 'POST' : 'GET' } = {}) => {
    const path = action.startsWith('/') ? action : api + action;
    const response = await client.fetch('http://127.0.0.1:' + client.port + '/jarvis' + path, {
      method, headers: { cookie: 'login=yes', 'content-type': 'application/json', 'x-jarvis-csrf': csrf, ...headers },
      body: input && JSON.stringify(input),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + JSON.stringify(result).slice(0, 500));
    if (status >= 400) assert.match(result.error, /[\u4e00-\u9fff]/);
    return result;
  };
  return {
    root, legacyDir, ctx, request, get runtime() { return runtime; }, get store() { return runtime.workspaceHub; },
    get client() { return client; },
    async reopen() { await close(); await start(); },
    project: (input, options) => request(projects + '/projects', input, { method: 'PUT', ...options }),
  };
}

test('state advertises the open workspace service only to its browser owner and rechecks cached responses', async t => {
  let frozen = false;
  const f = await fixture(t, { services: { selfUpdate: { isWriteFrozen: () => frozen } } });
  f.ctx.sessionController = { modelCatalog: async () => ({ groups: [] }) };
  f.runtime.catalog = [];
  const state = tag => f.client.fetch('http://127.0.0.1:' + f.client.port + '/jarvis/api/state', {
    headers: { cookie: 'login=yes', ...(tag && { 'if-none-match': tag }) },
  });
  const initial = await state();
  assert.equal(initial.status, 200);
  assert.equal((await initial.json()).workspaceHub, true);
  const tag = initial.headers.get('etag');
  assert.ok(tag);
  assert.equal((await state(tag)).status, 304);
  const unavailable = async () => {
    const response = await state(tag);
    assert.equal(response.status, 200);
    assert.notEqual(response.headers.get('etag'), tag);
    assert.equal(Object.hasOwn(await response.json(), 'workspaceHub'), false);
  };
  // Same principal and request headers, but not the current browser peer.
  const browser = f.ctx.connection.browserPeer;
  f.ctx.connection.browserPeer = { ...browser };
  await unavailable();
  f.ctx.connection.browserPeer = browser;
  browser.principal.kind = 'guest';
  await unavailable();
  browser.principal.kind = 'owner';
  frozen = true;
  await unavailable();
  frozen = false;
  assert.equal((await state(tag)).status, 304);
  await f.runtime.closeWorkspaceHub();
  await unavailable();
  assert.equal(f.runtime.workspaceHub, undefined);

  const standalone = createApp({ dataFile: ':memory:' });
  t.after(() => standalone.close());
  const client = await listenApp(t, standalone);
  const response = await client.fetch(client.origin + '/api/state');
  assert.equal(response.status, 200);
  assert.equal(Object.hasOwn(await response.json(), 'workspaceHub'), false);
});

test('a failed verification release closes the newly opened hub before the host is disposed', async t => {
  const root = temporary(t), disposers = [];
  let runtime, release, hub, poolClose;
  const selfUpdate = {
    isWriteFrozen: () => true,
    startInspection(_system, _at, service) { runtime = service; },
    onVerificationReleased(resume) { release = resume; },
  };
  const ctx = {
    on: () => () => {}, effect: fn => disposers.push(fn()), get: () => undefined,
    logger: { info() {}, warn() {} }, webServer: { host: '127.0.0.1', register: () => () => {} },
    sessionPersistence: { flush: async () => {} },
    sessionController: {
      modelCatalog: async () => ({ groups: [] }),
      resolveAgent: async () => {
        hub = runtime.workspaceHub;
        assert.equal(hub.db.isOpen, true);
        poolClose = t.mock.method(runtime.warmSlotPool, 'close');
        throw new Error('会话恢复失败');
      },
    },
  };
  try {
    await apply(ctx, { stateDir: join(root, 'state'), workspace: join(root, 'chat'), systemManagement: false,
      workspaceHub: { tmutil: false }, selfUpdate });
    assert.equal(runtime.workspaceHub, undefined);
    await assert.rejects(release(), /会话恢复失败/);
    assert.equal(hub.db.isOpen, false);
    assert.equal(runtime.workspaceHub, undefined);
    assert.equal(runtime.warmSlotPool, undefined);
    assert.equal(runtime.workspaces, undefined);
  } finally { for (const dispose of disposers.reverse()) await dispose(); }
  assert.equal(poolClose.mock.callCount(), 1);
});

test('all workspace routes require the signed-in owner and same origin, and every POST requires CSRF', async t => {
  const f = await fixture(t, { envOnly: true });
  const { request, ctx } = f;
  for (const path of ['status', 'revisions/JW-test', 'legacy-workspaces', 'detect', 'preflight', 'land', 'writeback', 'undo',
    'cleanup-legacy', 'slots/acknowledge']) {
    const input = ['status', 'revisions/JW-test', 'legacy-workspaces'].includes(path) ? undefined : {};
    await request(path, input, { status: 401, headers: { cookie: '' } });
    for (const headers of [{ origin: 'https://example.invalid' }, { 'sec-fetch-site': 'cross-site' }, { 'x-api': 'yes' }])
      await request(path, input, { status: 403, headers });
    if (input) await request(path, input, { status: 403, headers: { 'x-jarvis-csrf': '' } });
  }
  ctx.connection.browserPeer.principal.kind = 'guest';
  await request('status', undefined, { status: 403 });
  await request('slots/acknowledge', { slotId: 'missing:0' }, { status: 403 });
  ctx.connection.browserPeer.principal.kind = 'owner';
  const status = await request('status');
  assert.equal(status.available, true);
  assert.equal(status.dataRoot, process.env.SUPERJARVIS_DATA_DIR);
  assert.ok(status.diskFreeBytes > 0);
  assert.deepEqual(status.activeBlocking, []);
  assert.deepEqual(status.recoverySlots, []);
  assert.equal(status.legacySummary.totalBytes, 0);
  assert.ok(f.store instanceof SharedTaskStore);
  assert.ok(f.runtime.warmSlotPool instanceof WarmSlotPool);
  assert.equal(f.runtime.warmSlotPool.store, f.store);
  await request('revisions/JW-invalid%2Fref', undefined, { status: 400 });
  await request('land', { workRef: 'JW-a', revName: 'r1', mode: 'merge', userLocalPath: f.root }, { status: 400 });
  await request('cleanup-legacy', { organizationIds: ['../root'], dryRun: false }, { status: 400 });
  await request('unknown', undefined, { status: 404 });
  await request('undo', undefined, { status: 405 });
});

async function assertSlotPrivate(f, slotId) {
  const other = new JarvisRuntime(f.ctx, { ...f.runtime.config, dataFile: join(f.root, 'other.sqlite') });
  try {
    assert.equal(other.workspaceHub.dataRoot, f.store.dataRoot);
    assert.deepEqual(other.workspaceHub.listRecoverySlots(), []);
    assert.throws(() => other.workspaceHub.acknowledgeRecoveredSlotById(slotId), { status: 404 });
  } finally { await other.close(); }
}

test('slot IDs accept only a bounded project key and a canonical decimal index', async t => {
  const f = await fixture(t);
  const action = 'slots/acknowledge';
  await f.request(action, undefined, { status: 405 });
  for (const slotId of [undefined, null, 1, ['a:0'], '', 'slot-1', 'a'.repeat(127) + ':0', 'a b:0',
    '../pool/slot-0', '../pool:0', 'a/b:0', 'a\\b:0', 'a..b:0', 'a\0b:0', '.a:0', 'a.:0', f.root,
    ':0', 'a:', 'a:00', 'a:01', 'a:-1', 'a:+1', 'a:1.5', 'a:0:1', 'a:0\n'])
    await f.request(action, { slotId }, { status: 400 });
  for (const slotId of ['missing:0', 'a:1', '项目.资料_2-甲:10', '_a:0', '-b:2', 'a'.repeat(126) + ':0'])
    await f.request(action, { slotId }, { status: 404 });
});

test('workspace errors preserve integer 4xx statuses without exposing private diagnostics', async t => {
  const f = await fixture(t);
  const read = action => f.runtime.workspaces.read(action);
  await assert.rejects(read(() => SharedTaskStore.prototype.acknowledgeRecoveredSlotById.call(f.store, 'missing:0')),
    { constructor: UserError, status: 404, message: '找不到需要恢复的工作目录，请刷新列表。' });
  const fail = (status, message) => read(() => { throw Object.assign(new Error(message), { status }); });
  const message = '请先检查工作目录。';
  for (const status of [400, 403, 422, 429, 499])
    await assert.rejects(fail(status, message), { constructor: UserError, status, message });
  for (const status of [399, 422.5, '422', 500])
    await assert.rejects(fail(status, message), { constructor: UserError, status: 409, message });
  for (const detail of ['private path', '检查失败\nprivate path'])
    await assert.rejects(fail(422, detail), error =>
      error instanceof UserError && error.status === 422 && !error.message.includes('private path'));
});

test('slot acknowledgement uses the real profile-qualified slot ID and requires a verified clean directory', async t => {
  let draining = false;
  const f = await fixture(t, { services: { selfUpdate: { isDraining: () => draining } } });
  const action = 'slots/acknowledge';
  const { slot, projectKey, baseSha, workRef } = await repository(f);
  assert.ok(f.store instanceof SharedTaskStore);
  assert.equal(slot.slotId, f.store.projectKey(projectKey) + ':0');
  assert.match(slot.slotId, /^profile-[0-9a-f]{32}\.alpha:0$/);
  const pool = f.runtime.warmSlotPool;
  const file = join(slot.slotPath, 'file.txt');
  write(file, 'unfinished\n');
  await pool.releaseSlot(slot.leaseId);
  // Reuse must isolate the dirty worktree and allocate a different one.
  const next = await pool.acquireSlot({ projectKey: f.store.projectKey(projectKey), commitSha: baseSha, workRef: 'JW-next' });
  try { assert.notEqual(next.slotPath, slot.slotPath); }
  finally { await pool.releaseSlot(next.leaseId, { remove: true }); }
  const pending = (await f.request('status')).recoverySlots;
  assert.equal(pending.length, 1);
  assert.deepEqual(pending, SharedTaskStore.prototype.listRecoverySlots.call(f.store));
  const [item] = pending;
  assert.deepEqual(Object.keys(item).sort(), ['lastUsedAt', 'projectKey', 'recoveryReason', 'slotId', 'slotIndex', 'status', 'workRef']);
  assert.equal(item.status, 'recovery-required');
  assert.equal(item.workRef, workRef);
  assert.equal(item.slotIndex, slot.slotIndex);
  assert.ok(item.recoveryReason);
  assert.equal(item.slotId, slot.slotId);
  assert.equal(item.projectKey, f.store.projectKey(projectKey));
  const input = { slotId: item.slotId };
  await f.request(action, { ...input, slotPath: slot.slotPath }, { status: 400 });
  await f.request(action, { ...input, workRef }, { status: 400 });
  await f.request(action, input, { status: 409 });
  assert.equal(read(file), 'unfinished\n');
  assert.deepEqual((await f.request('status')).recoverySlots, pending);
  write(file, 'before\n');
  await assertSlotPrivate(f, item.slotId);
  draining = true;
  assert.equal((await f.request(action, input, { status: 409 })).code, 'SELF_UPDATE_DRAINING');
  draining = false;
  await f.reopen();
  assert.deepEqual((await f.request('status')).recoverySlots, pending);
  assert.deepEqual(await f.request(action, input), { acknowledged: true, slotId: item.slotId });
  assert.deepEqual((await f.request('status')).recoverySlots, []);
  assert.equal(read(file), 'before\n');
  await f.request(action, input, { status: 404 });
});

test('the owner can confirm a recovered directory with no task once its files have been moved to safety', async t => {
  const { renameSync } = await import('node:fs');
  const f = await fixture(t);
  const { slot, projectKey, baseSha } = await repository(f);
  const pool = f.runtime.warmSlotPool;
  await pool.releaseSlot(slot.leaseId);
  // A restored database may predate the directory, so the store cannot
  // assume ownership of its contents or infer a task number.
  const unassigned = join(dirname(slot.slotPath), 'slot-7');
  write(join(unassigned, 'draft.txt'), 'keep');
  const next = await pool.acquireSlot({ projectKey: f.store.projectKey(projectKey), commitSha: baseSha, workRef: 'JW-next' });
  await pool.releaseSlot(next.leaseId);
  const [item] = (await f.request('status')).recoverySlots;
  assert.equal(item.workRef, null);
  assert.equal(item.slotIndex, 7);
  assert.equal(item.slotId, f.store.projectKey(projectKey) + ':7');
  const input = { slotId: item.slotId };
  await f.request('slots/acknowledge', input, { status: 409 });
  const saved = join(f.root, 'saved');
  renameSync(unassigned, saved);
  await assertSlotPrivate(f, item.slotId);
  assert.deepEqual(await f.request('slots/acknowledge', input), { acknowledged: true, slotId: item.slotId });
  assert.equal(read(join(saved, 'draft.txt')), 'keep');
  assert.deepEqual((await f.request('status')).recoverySlots, []);
  f.store.listRecoverySlots = undefined;
  f.store.acknowledgeRecoveredSlotById = undefined;
  assert.deepEqual((await f.request('status')).recoverySlots, []);
  await f.request('slots/acknowledge', input, { status: 503 });
});

test('two profiles hide an unowned source directory and only the reserving profile can confirm its own slot', async t => {
  const a = await fixture(t);
  const b = await fixture(t, { root: a.root, config: { dataFile: join(a.root, 'second.sqlite') } });
  assert.equal(a.store.dataRoot, b.store.dataRoot);
  assert.notEqual(a.store.projectKey('app'), b.store.projectKey('app'));
  const projectKey = 'source-' + 'ab'.repeat(12);
  const repo = await localRepository(a);
  const hub = await ensureBareHub(a.store.dataRoot, projectKey);
  const { baseSha } = await syncLocalRepo(hub, repo);
  const orphan = join(a.store.dataRoot, 'pool', projectKey, 'slot-0', 'draft.txt');
  write(orphan, 'unclaimed');
  const workRef = 'JW-source', action = 'slots/acknowledge';
  const pool = a.runtime.warmSlotPool;
  const slot = await pool.acquireSlot({ projectKey, workRef, commitSha: baseSha });
  assert.equal(slot.slotId, projectKey + ':1');
  const file = join(slot.slotPath, 'file.txt');
  write(file, 'unfinished\n');
  await pool.releaseSlot(slot.leaseId);
  // Rediscovery must not claim slot 0 or transfer the dirty slot to the next task.
  const next = await pool.acquireSlot({ projectKey, workRef: 'JW-next', commitSha: baseSha });
  await pool.releaseSlot(next.leaseId, { remove: true });
  const recovered = SharedTaskStore.prototype.listRecoverySlots.call(a.store);
  assert.deepEqual(recovered.map(row => row.slotId).sort(), [projectKey + ':0', slot.slotId]);
  assert.equal(recovered.find(row => row.slotIndex === 0).workRef, null);
  const visible = async profile => (await profile.request('status')).recoverySlots.map(row => row.slotId);
  const hidden = async () => {
    assert.deepEqual(await visible(a), [slot.slotId]);
    assert.deepEqual(await visible(b), []);
    for (const profile of [a, b]) await profile.request(action, { slotId: projectKey + ':0' }, { status: 404 });
    await b.request(action, { slotId: slot.slotId }, { status: 404 });
  };
  await hidden();
  await a.request(action, { slotId: slot.slotId }, { status: 409 });
  assert.equal(read(file), 'unfinished\n');
  await a.reopen();
  const db = a.store.db;
  const owners = db.prepare('SELECT slotId,profile FROM workspace_slot_owners').all();
  assert.deepEqual(owners.map(row => row.slotId), [slot.slotId]);
  const owner = owners[0].profile;
  assert.equal(owner + 'app', a.store.projectKey('app'));
  assert.equal(db.prepare('SELECT profile FROM workspace_owners WHERE workRef=?').get(workRef.toUpperCase()).profile, owner);
  assert.throws(() => b.store.reserveSlot({ projectKey, workRef: workRef.toUpperCase(), role: 'dev', maxSlots: 3, leaseMs: 60_000 }),
    { status: 404 });
  // Older leases may have only a task owner. Conflicting evidence hides the slot from both profiles.
  db.prepare('DELETE FROM workspace_slot_owners WHERE slotId=?').run(slot.slotId);
  await hidden();
  db.prepare('INSERT INTO workspace_slot_owners VALUES (?,?)').run(slot.slotId, owner);
  b.store.setWorkScopes('JW-other', []);
  db.prepare('UPDATE slot_leases SET workRef=? WHERE slotId=?').run('JW-other', slot.slotId);
  for (const profile of [a, b]) {
    assert.deepEqual(await visible(profile), []);
    await profile.request(action, { slotId: slot.slotId }, { status: 404 });
  }
  // The durable slot owner alone is sufficient if the task reference has been lost.
  db.prepare('UPDATE slot_leases SET workRef=NULL WHERE slotId=?').run(slot.slotId);
  write(file, 'before\n');
  await hidden();
  assert.deepEqual(await a.request(action, { slotId: slot.slotId }), { acknowledged: true, slotId: slot.slotId });
  assert.deepEqual(await visible(a), []);
  assert.deepEqual(await visible(b), []);
  assert.equal(read(orphan), 'unclaimed');
  assert.equal(read(file), 'before\n');
});

test('a failed slot owner write rolls back the reservation and task claim together', async t => {
  const f = await fixture(t);
  const projectKey = 'source-' + 'cd'.repeat(12), workRef = 'JW-unclaimed';
  await ensureBareHub(f.store.dataRoot, projectKey);
  const { db } = f.store;
  db.exec('CREATE TRIGGER skip_owner BEFORE INSERT ON workspace_slot_owners BEGIN SELECT RAISE(IGNORE); END');
  assert.throws(() => f.store.reserveSlot({ projectKey, workRef, role: 'dev', maxSlots: 2, leaseMs: 60_000 }), { status: 409 });
  assert.deepEqual(db.prepare('SELECT * FROM slot_leases').all(), []);
  assert.deepEqual(db.prepare('SELECT * FROM workspace_owners').all(), []);
  assert.deepEqual(f.store.getActiveBlockingWork(), []);
});

test('project assets survive CAS, restart and restore, and only the owner can read or change them', async t => {
  const f = await fixture(t);
  assert.equal(f.store.dataRoot, join(f.root, 'custom'));
  const assets = {
    sources: ['git', 'folder', 'url', 'cloud-doc', 'mcp'].map((kind, i) => ({
      alias: ['main', '原图', 'site', 'plan', 'mcp'][i], kind, required: i !== 4,
      writePolicy: ['worktree', 'readonly-link', 'small-snapshot', 'sparse-overlay', 'inplace'][i],
      ...(i === 0 && { localPath: f.root, remoteUrl: 'https://example.invalid/repo.git', defaultBranch: 'main' }),
    })), dependencyCache: { strategy: 'offline' }, env: { inheritHost: false, extra: { LABEL: 'private-value' } },
  };
  const peer = { 'x-api': 'yes' };
  const create = { revision: 0, action: 'create', id: 'alpha', name: '项目甲', assets };
  await f.project(create, { status: 403, headers: peer });
  assert.deepEqual((await f.project(create)).projects[0].assets, assets);
  const stored = () => f.store.getProjectAssets('alpha');
  assert.deepEqual(stored(), { projectKey: 'alpha', ...assets });
  const update = { action: 'update', id: 'alpha', revision: 1 };
  await f.project({ ...update, assets: { sources: [assets.sources[0], assets.sources[0]] } }, { status: 400 });
  for (const invalid of [{ sources: [{}] }, { sources: [], env: { extra: { x: 1 } } },
    { sources: [], dependencyCache: { strategy: 'wrong' } }, { sources: [{ ...assets.sources[0], writePolicy: 'overwrite' }] }]) {
    await f.project({ ...update, assets: invalid }, { status: 400 });
  }
  const main = f.runtime.store, atomic = main.atomic;
  const savedAssets = f.store.saveProjectAssets;
  let writes = 0;
  f.store.saveProjectAssets = function (input) {
    assert.equal(main.db.isTransaction, false);
    writes++;
    return savedAssets.call(this, input);
  };
  main.atomic = work => atomic.call(main, () => {
    const value = work();
    if (main.depth === 1) throw new Error('rollback before releasing the savepoint');
    return value;
  });
  await f.project({ ...update, assets: { sources: [] } }, { status: 500 });
  main.atomic = atomic;
  assert.equal(writes, 0);
  assert.deepEqual(stored(), { projectKey: 'alpha', ...assets });
  assert.equal((await f.request(projects)).revision, 1);
  assert.deepEqual((await f.project({ ...update, name: '甲' })).projects[0].assets, assets);
  const conflict = await f.project({ ...update, assets: null }, { status: 409 });
  assert.equal(conflict.code, 'CAS_CONFLICT');
  assert.deepEqual(stored(), { projectKey: 'alpha', ...assets });
  assert.ok(!('assets' in (await f.request(projects, undefined, { headers: peer })).projects[0]));
  const replacement = { ...assets, dependencyCache: { strategy: 'none' } };
  await f.project({ ...update, revision: 2, assets: replacement });
  assert.equal(writes, 1);
  await f.reopen();
  assert.deepEqual(stored(), { projectKey: 'alpha', ...replacement });
  const trash = (await f.project({ ...update, action: 'delete', revision: 3 })).trash[0];
  assert.equal(stored(), null);
  assert.deepEqual(trash.project.assets, replacement);
  assert.ok(!('assets' in (await f.request(projects, undefined, { headers: peer })).trash[0].project));
  const restore = { revision: 4, action: 'restore', trashId: trash.id };
  await f.request(projects + '/trash', restore, { method: 'PUT', status: 403, headers: peer });
  await f.request(projects + '/trash', restore, { method: 'PUT' });
  assert.deepEqual(stored(), { projectKey: 'alpha', ...replacement });
  assert.ok(!('assets' in (await f.project({ ...update, revision: 5, assets: null })).projects[0]));
  assert.equal(stored(), null);
});

test('two daily databases sharing a hub isolate projects, scopes and repository keys and reconcile only their own data', async t => {
  const f = await fixture(t);
  const second = new JarvisRuntime(f.ctx, { ...f.runtime.config, dataFile: join(f.root, 'other.sqlite') });
  try {
    const source = path => ({ alias: 'main', kind: 'git', localPath: join(f.root, path) });
    const project = path => ({ revision: 0, action: 'create', name: '项目', id: 'app', assets: { sources: [source(path)] } });
    for (const local of ['first', 'second']) {
      mkdirSync(source(local).localPath);
      await git(source(local).localPath, 'init');
    }
    await f.project(project('first'));
    await second.saveProject(project('second'));
    const other = second.workspaceHub;
    assert.equal(other.dataRoot, f.store.dataRoot);
    const firstKey = f.store.projectKey('app'), secondKey = other.projectKey('app');
    assert.notEqual(firstKey, secondKey);
    assert.deepEqual(f.store.db.prepare('SELECT projectKey FROM project_assets ORDER BY rowid').all().map(x => x.projectKey),
      [firstKey, secondKey]);
    for (const [store, key, name] of [[f.store, firstKey, 'first'], [other, secondKey, 'second']]) {
      const ref = 'JW-' + name;
      store.setWorkScopes(ref, [{ projectKey: 'app' }]);
      assert.equal(store.db.prepare('SELECT projectKey FROM work_scopes WHERE workRef=?').get(ref).projectKey, key);
      const result = await store.preflight(store.getWorkAssets(ref).scopes);
      assert.equal(result.ok, true);
      assert.equal(result.sources[0].repoKey, key);
      assert.equal(result.sources[0].localPath, source(name).localPath);
    }
    assert.throws(() => other.listRevisions('JW-FIRST'), { status: 404 });
    assert.throws(() => other.setWorkScopes('JW-first', []), { status: 404 });
    await f.request('revisions/JW-second', undefined, { status: 404 });
    f.store.saveProjectAssets({ projectKey: 'obsolete', sources: [] });
    f.store.deleteProjectAssets('app');
    await f.reopen();
    assert.equal(f.store.getProjectAssets('obsolete'), null);
    assert.equal(f.store.projectKey('app'), firstKey);
    assert.deepEqual(f.store.getProjectAssets('app').sources, [source('first')]);
    await f.project({ revision: 1, action: 'update', id: 'app', assets: null });
    assert.equal(f.store.getProjectAssets('app'), null);
    assert.deepEqual(other.getProjectAssets('app').sources, [source('second')]);
  } finally { await second.close(); }
});

test('a committed save survives a projection failure and is reconciled on the next startup', async t => {
  const f = await fixture(t);
  const input = { revision: 0, action: 'create', name: '项目', id: 'app', assets: { sources: [] } };
  let nested;
  assert.throws(() => f.runtime.store.atomic(() => {
    nested = f.runtime.saveProject(input);
    assert.equal(f.store.getProjectAssets('app'), null);
    throw Error('rollback');
  }), /rollback/);
  await assert.rejects(nested, { status: 409 });
  assert.equal(f.store.getProjectAssets('app'), null);
  assert.equal((await f.request(projects)).revision, 0);
  f.store.saveProjectAssets = () => { throw new Error('disk unavailable'); };
  const error = await f.project(input, { status: 503 });
  assert.match(error.error, /项目已保存/);
  assert.equal((await f.request(projects)).revision, 1);
  assert.equal(f.store.getProjectAssets('app'), null);
  await f.reopen();
  assert.deepEqual(f.store.getProjectAssets('app'), { projectKey: 'app', sources: [] });
});

test('detection and preflight keep project, matter and temporary scopes distinct', async t => {
  const f = await fixture(t);
  const mounts = [];
  for (const [i, id] of ['alpha', 'beta'].entries()) {
    const localPath = join(f.root, id);
    write(join(localPath, 'notes.md'), 'ok');
    const { detected } = await f.request('detect', { input: localPath });
    assert.deepEqual(detected, { kind: 'folder', alias: id, localPath, remoteUrl: null, defaultBranch: null,
      packageManager: null, envFiles: [], hasSubmodules: false, estimatedBytes: 2, recommendedWritePolicy: 'small-snapshot' });
    const source = { alias: 'main', kind: 'folder', localPath };
    mounts.push(source);
    await f.project({ revision: i, action: 'create', id, name: id, assets: { sources: [source] } });
  }
  const value = f.runtime.store.setting('projects-matters').value;
  value.matters = [{ id: 'm-1', projectId: 'alpha' }, { id: 'm-2', projectId: 'beta' }];
  const scopes = collectWorkAssetScopes(value, { projectIds: ['beta', 'alpha'], matterIds: ['m-1', 'm-2'], adHocMounts: mounts });
  assert.equal(scopes.length, 4);
  assert.equal(new Set(scopes.map(s => s.scopeId)).size, 4);
  assert.deepEqual(scopes.map(s => s.matterId), ['m-2', 'm-1', undefined, undefined]);
  assert.deepEqual(f.store.setWorkScopes('JW-combined', scopes).scopes, scopes);
  const both = await f.request('preflight', { projectIds: ['alpha', 'beta'], adHocMounts: mounts });
  assert.ok(both.ok && both.diskFreeBytes > 0);
  assert.deepEqual(both.checks.map(c => c.projectId), ['alpha', 'beta', undefined, undefined]);
  assert.deepEqual(both.warnings, []);
  assert.ok((await f.request('preflight', { scopes })).ok);
  assert.ok((await f.request('preflight', { adHocMounts: mounts })).ok);
  const failed = await f.request('preflight', { scopes: [{ sources: [{ ...mounts[0], localPath: join(f.root, 'missing') }] }] });
  assert.equal(failed.ok, false);
  assert.equal(failed.checks[0].ok, false);
  assert.doesNotMatch(JSON.stringify(failed), /ENOENT/);
  await f.request('detect', { input: join(f.root, 'missing') }, { status: 400 });
  await f.request('preflight', { projectIds: ['missing'] }, { status: 404 });
});

async function localRepository(f) {
  const root = join(f.root, 'repo');
  write(join(root, 'file.txt'), 'before\n');
  await git(root, 'init', '-b', 'main');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'before');
  return root;
}

async function repository(f, { linked = false } = {}) {
  const root = await localRepository(f), projectKey = 'alpha', workRef = 'JW-git';
  const ide = linked ? join(f.root, 'linked') : root;
  if (linked) await git(root, 'worktree', 'add', '-b', 'linked', ide);
  const source = { alias: 'main', kind: 'git', localPath: ide, writePolicy: 'worktree' };
  await f.project({ revision: 0, action: 'create', name: '项目', id: projectKey, assets: { sources: [source] } });
  f.store.setWorkScopes(workRef, [{ projectKey, alias: 'main' }]);
  const repoKey = f.store.projectKey(projectKey);
  const hub = await ensureBareHub(f.store.dataRoot, repoKey);
  const { baseSha } = await syncLocalRepo(hub, ide);
  const slot = await f.runtime.warmSlotPool.acquireSlot({ projectKey: repoKey, commitSha: baseSha, workRef });
  return { slot, ide, hub, baseSha, workRef, projectKey, source };
}

async function publishedGit(f, options) {
  const repo = await repository(f, options);
  const { slot, projectKey, workRef } = repo;
  try {
    write(join(slot.slotPath, 'file.txt'), 'after\n');
    const commit = await inspectDirtyAndCommit(slot.slotPath, { commit: true, message: '修改文件' });
    const { revName } = await f.store.publishRevision({ kind: 'git-tree', projectKey, workRef, ...commit });
    return { ...repo, revName, headSha: commit.headSha };
  } finally { await f.runtime.warmSlotPool.releaseSlot(slot.leaseId); }
}

test('a nested data root uses a private external runtime and invalid Git origins never enter saved assets', async t => {
  const f = await fixture(t, { config: root => ({ stateDir: root }) });
  const { ide, slot, projectKey } = await repository(f);
  const tmp = f.runtime.warmSlotPool.runtimeTmpRoot;
  try {
    assert.ok(tmp.startsWith(realpathSync(tmpdir()) + '/'));
    assert.ok(!tmp.startsWith(f.root + '/'));
    assert.ok(slot.env.SUPERJARVIS_DATA_DIR.startsWith(tmp + '/'));
    assert.ok(existsSync(slot.env.TEST_DATA_DIR));
  } finally { await f.runtime.warmSlotPool.releaseSlot(slot.leaseId); }
  await git(ide, 'remote', 'add', 'origin', 'invalid-protocol://example.invalid/remote.git');
  const { detected } = await f.request('detect', { input: ide });
  assert.equal(detected.remoteUrl, null);
  const { alias, kind, localPath, remoteUrl, defaultBranch } = detected;
  await f.project({ revision: 1, action: 'update', id: projectKey,
    assets: { sources: [{ alias, kind, localPath, remoteUrl, defaultBranch }] } });
  await f.reopen();
  assert.equal(existsSync(tmp), false);
});

test('detection, preflight and cleanup previews never create a blocking operation', async t => {
  const f = await fixture(t);
  write(join(f.legacyDir, 'JW-old', 'doc'), 'abc');
  f.store.db.exec(`CREATE TRIGGER reject_preview BEFORE INSERT ON hub_operations
    BEGIN SELECT RAISE(ABORT, 'unexpected operation'); END`);
  await f.request('detect', { input: f.legacyDir });
  assert.ok((await f.request('preflight', { adHocMounts: [{ alias: 'old', kind: 'folder', localPath: f.legacyDir }] })).ok);
  for (const body of [{}, { dryRun: true }]) {
    const preview = await f.request('cleanup-legacy', body);
    assert.deepEqual(preview.candidates, ['JW-old']);
    assert.deepEqual(preview.removedDirs, []);
  }
  assert.deepEqual(f.store.getActiveBlockingWork(), []);
});

function interrupted(store, kind, workRef, id, expected, pid = Number(execFileSync(process.execPath, ['-p', 'process.pid']))) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  store.db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)').run(id, kind, workRef, pid, Date.now());
  if (expected) store.db.prepare('INSERT INTO workspace_operations VALUES (?,?)').run(id, JSON.stringify(expected));
  return pid;
}

test('startup and upgrade checks release confirmed dead operations, keeping live writers and uncertain results visible', async t => {
  const f = await fixture(t);
  const ref = 'JW-interrupted';
  const pid = interrupted(f.store, 'cleanup-legacy', '', 'cleanup', { directories: [] });
  for (const kind of ['detect', 'preflight', 'land', 'undo', 'writeback']) interrupted(f.store, kind, ref, kind, null, pid);
  await f.reopen();
  const { db } = f.store;
  assert.equal(db.prepare('SELECT count(*) AS n FROM hub_operations').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM workspace_operations').get().n, 0);
  const { interrupted: unbound } = await f.request('revisions/' + ref);
  assert.deepEqual(unbound.map(x => x.kind).sort(), ['land', 'undo', 'writeback']);
  assert.ok(unbound.every(item => item.revName === null && item.receiptId === null));
  const service = new SelfUpdateService({ runtime: f.runtime });
  interrupted(f.store, 'land', ref, 'later', null, pid);
  db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)').run('live', 'writeback', ref, process.pid, Date.now());
  assert.equal((await service.inspectBusyWork()).workspaceBlockingCount, 1);
  db.prepare("DELETE FROM hub_operations WHERE id='live'").run();
  assert.equal((await service.inspectBusyWork()).hasBlockingWork, false);
  const stale = new SelfUpdateService({ workspaceHub: { getActiveBlockingWork: () => [
    { kind: 'land', ownerAlive: false }, { kind: 'writeback', ownerAlive: false }, { kind: 'undo', ownerAlive: true },
  ] } });
  assert.equal((await stale.inspectBusyWork()).workspaceBlockingCount, 1);
  await assertApplyBlocked(t, f, 'land', { workRef: ref, revName: 'r1', mode: 'merge' });
  await f.request('land', { workRef: 'JW-missing', revName: 'r1', mode: 'merge' }, { status: 404 });
});

test('a folder plan survives another host inspecting a dead writer and remains safe to undo', async t => {
  const f = await fixture(t);
  const workRef = 'JW-folder', revName = 'r1', alias = 'source';
  const originalDir = join(f.root, 'docs'), taskDir = join(f.store.dataRoot, 'tasks', workRef);
  write(join(originalDir, 'note'), 'original');
  const source = { kind: 'folder', alias, localPath: originalDir, writePolicy: 'small-snapshot' };
  await f.project({ revision: 0, action: 'create', id: 'alpha', name: '文档', assets: { sources: [source] } });
  f.store.setWorkScopes(workRef, [{ projectKey: 'alpha' }]);
  const { overlayDir } = await prepareFolderOverlay({ originalDir, taskDir, alias });
  write(join(overlayDir, 'note'), 'published');
  const input = { workRef, kind: 'directory', sourcePath: overlayDir, projectKey: 'alpha' };
  f.store.db.exec(`CREATE TRIGGER interrupt_publish BEFORE INSERT ON revisions
    WHEN json_extract(NEW.sourceBinding,'$.source.alias')='source' BEGIN SELECT RAISE(ABORT,'stop publication'); END`);
  await assert.rejects(f.store.publishRevision(input), /stop publication/);
  assert.deepEqual(f.store.listRevisions(workRef), []);
  assert.equal(existsSync(join(taskDir, 'snapshots', revName)), false);
  f.store.db.exec('DROP TRIGGER interrupt_publish');
  await f.store.publishRevision(input);
  const stored = f.store.getRevision(workRef, revName);
  assert.equal(stored.sourceBinding.source.projectKey, 'alpha');
  assert.equal(stored.sourceBinding.source.alias, alias);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM workspace_sources').get().n, 0);
  const lock = join(originalDir, '.sj-writeback.lock');
  write(lock, 'keep');
  const failure = await f.request('writeback', { workRef, revName, alias }, { status: 409 });
  assert.match(failure.error, /同名文件/);
  rmSync(lock);
  const { receipt } = await f.request('writeback', { workRef, revName, alias });
  // Simulate an exit after installing the files but before saving the result.
  f.store.db.prepare('DELETE FROM workspace_changes WHERE id=?').run(receipt.id);
  const pid = interrupted(f.store, 'writeback', workRef, receipt.id, { revName, alias, backupDir: receipt.backupDir });
  interrupted(f.store, 'writeback', workRef, 'secondary', null, pid);
  const observer = new SharedTaskStore({ dataRoot: f.store.dataRoot, tmutil: false });
  try {
    observer.getActiveBlockingWork();
    assert.equal(observer.db.prepare('SELECT expected FROM workspace_operations WHERE id=?').get(receipt.id).expected,
      JSON.stringify({ revName, alias, backupDir: receipt.backupDir }));
  } finally { observer.close(); }
  await f.reopen();
  const view = await f.request('revisions/' + workRef);
  assert.equal(view.interrupted, undefined);
  assert.equal(view.latestWritebacks.length, 1);
  assert.equal(view.latestWritebacks[0].interrupted, true);
  assert.equal(read(join(originalDir, 'note')), 'published');
  const undo = { kind: 'folder', workRef, receiptId: receipt.id };
  await f.request('undo', undo);
  assert.equal(read(join(originalDir, 'note')), 'original');
  f.store.db.prepare('UPDATE workspace_changes SET undoneAt=NULL WHERE id=?').run(receipt.id);
  interrupted(f.store, 'undo', workRef, 'undo', undo);
  assert.equal((await f.request('revisions/' + workRef)).latestWritebacks[0].undone, true);
  await f.request('undo', undo, { status: 409 });
});

test('old Git rows derive the real diff and a verified interrupted branch operation can be undone', async t => {
  const f = await fixture(t);
  const { slot, workRef, ide, projectKey } = await repository(f);
  write(join(slot.slotPath, 'file.txt'), 'new content');
  const commit = await inspectDirtyAndCommit(slot.slotPath, { commit: true, message: '修改文件' });
  const revision = await f.store.publishRevision({ workRef, projectKey, kind: 'git-tree', ...commit });
  await f.runtime.warmSlotPool.releaseSlot(slot.leaseId);
  const old = 'JW-old';
  f.store.setWorkScopes(old, [{ projectKey }]);
  f.store.db.prepare(`INSERT INTO revisions(workRef,revName,ordinal,kind,repoKey,baseSha,headSha,treeSha,docsJson,mediaJson,createdAt)
    SELECT ?,revName,ordinal,kind,repoKey,baseSha,headSha,treeSha,docsJson,mediaJson,createdAt FROM revisions WHERE workRef=?`)
    .run(old, workRef);
  const ops = f.runtime.workspaces, legacyFiles = ops.legacyFiles.bind(ops);
  const diff = t.mock.method(ops, 'legacyFiles', (...args) => {
    assert.equal(f.store.db.isTransaction, false);
    return legacyFiles(...args);
  });
  const [legacy] = (await f.request('revisions/' + old)).revisions;
  assert.equal(diff.mock.callCount(), 1);
  assert.deepEqual(legacy.changedFiles, ['file.txt']);
  assert.equal(legacy.changedFileCount, 1);
  assert.equal(legacy.alias, 'main');
  assert.equal(legacy.projectId, 'alpha');
  assert.match(legacy.summary, /1/);
  const input = { workRef, revName: revision.revName, mode: 'branch' };
  const { receipt } = await f.request('land', input);
  f.store.db.prepare('DELETE FROM workspace_changes WHERE id=?').run(receipt.id);
  interrupted(f.store, 'land', workRef, receipt.id, { ...input, targetBranch: receipt.targetBranch, beforeHead: null });
  await f.reopen();
  const view = await f.request('revisions/' + workRef);
  assert.equal(view.latestLandings[0].interrupted, true);
  assert.equal(view.latestLandings[0].afterHead, commit.headSha);
  await f.request('undo', { workRef, kind: 'git', receiptId: receipt.id });
  assert.equal(await git(ide, 'branch', '--list', receipt.targetBranch), '');
  const real = f.runtime.workspaces.api;
  f.runtime.workspaces.api = { ...real, landRevision: () => { throw Object.assign(Error('lock'), { code: 'ETIMEDOUT' }); } };
  assert.match((await f.request('land', input, { status: 409 })).error, /稍后/);
  f.runtime.workspaces.api = real;
  assert.deepEqual(f.store.getActiveBlockingWork(), []);
});

test('landing pins the branch, target commit and checkout before a concurrent switch or commit', async t => {
  const f = await fixture(t);
  const { workRef, revName, ide, baseSha } = await publishedGit(f);
  const ops = f.runtime.workspaces, real = ops.api;
  const calls = [];
  const pins = ({ targetBranch, expectedBranch, expectedHead, expectedCheckedOut }) =>
    ({ targetBranch, expectedBranch, expectedHead, expectedCheckedOut });
  let race;
  ops.api = { ...real, async landRevision(hub, local, input) {
    const row = f.store.db.prepare(`SELECT expected FROM workspace_operations JOIN hub_operations USING(id)
      WHERE kind='land' AND workRef=?`).get(workRef);
    calls.push({ plan: pins(JSON.parse(row.expected)), sent: pins(input) });
    await race?.();
    return real.landRevision(hub, local, input);
  } };
  const expected = { targetBranch: 'main', expectedBranch: 'main', expectedHead: baseSha, expectedCheckedOut: true };
  const request = { workRef, revName, mode: 'merge' };
  race = () => git(ide, 'switch', '-c', 'other');
  await f.request('land', request, { status: 409 });
  assert.deepEqual(calls.pop(), { plan: expected, sent: expected });
  assert.equal(await git(ide, 'branch', '--show-current'), 'other');
  for (const branch of ['main', 'other']) assert.equal(await git(ide, 'rev-parse', branch), baseSha);
  assert.equal(read(join(ide, 'file.txt')), 'before\n');
  await git(ide, 'switch', 'main');
  let moved;
  race = async () => {
    await git(ide, 'commit', '--allow-empty', '-m', 'another commit');
    moved = await git(ide, 'rev-parse', 'HEAD');
  };
  await f.request('land', request, { status: 409 });
  assert.deepEqual(calls.pop(), { plan: expected, sent: expected });
  assert.notEqual(moved, baseSha);
  assert.equal(await git(ide, 'rev-parse', 'HEAD'), moved);
  assert.equal(read(join(ide, 'file.txt')), 'before\n');
  race = undefined;
  for (const [mode, targetBranch, expectedHead] of [['merge', 'other', baseSha], ['branch', 'sj/' + workRef, null]]) {
    const { receipt } = await f.request('land', { ...request, mode, targetBranch: 'other' });
    const values = { targetBranch, expectedBranch: targetBranch, expectedHead, expectedCheckedOut: false };
    assert.deepEqual(calls.pop(), { plan: values, sent: values });
    await f.request('undo', { kind: 'git', workRef, receiptId: receipt.id });
  }
});

async function retryableUndoConflict(f, undo) {
  const conflict = await f.request('undo', undo, { status: 409 });
  assert.equal(conflict.interrupted, false);
  assert.equal(conflict.recoveryRequired, false);
  assert.equal(conflict.warning, conflict.error);
  const { db } = f.store;
  for (const table of ['hub_operations', 'interrupted_operations', 'workspace_recovery']) {
    assert.deepEqual(db.prepare(`SELECT id FROM ${table} WHERE kind='undo' AND workRef=?`).all(undo.workRef), []);
  }
  const waiting = await f.request('revisions/' + undo.workRef);
  assert.equal(waiting.interrupted, undefined);
  const [receipt] = undo.kind === 'git' ? waiting.latestLandings : waiting.latestWritebacks;
  assert.equal(receipt.id, undo.receiptId);
  assert.equal(receipt.canUndo, true);
  assert.equal(receipt.undoneAt, undefined);
  return conflict;
}

async function assertUndoBlocked(t, f, undo) {
  const ops = f.runtime.workspaces;
  const reverse = t.mock.method(ops, 'reverse');
  const expect = t.mock.method(ops, 'expect');
  const pending = () => f.store.db.prepare(`
    SELECT id FROM hub_operations WHERE workRef=?
    UNION ALL SELECT id FROM interrupted_operations WHERE workRef=?
    UNION ALL SELECT id FROM workspace_recovery WHERE workRef=? ORDER BY id`)
    .all(undo.workRef, undo.workRef, undo.workRef);
  const before = pending();
  try {
    const refused = await f.request('undo', undo, { status: 409 });
    assert.equal(refused.interrupted, true, JSON.stringify(refused));
    assert.equal(refused.recoveryRequired, true);
    assert.equal(refused.warning, refused.error);
    assert.equal(expect.mock.callCount(), 0);
    assert.equal(reverse.mock.callCount(), 0);
    assert.deepEqual(pending(), before);
  } finally {
    expect.mock.restore();
    reverse.mock.restore();
  }
}

async function assertApplyBlocked(t, f, action, input) {
  const ops = f.runtime.workspaces, api = ops.api;
  const expect = t.mock.method(ops, 'expect');
  const getRevision = t.mock.method(f.store, 'getRevision');
  const writeback = t.mock.method(f.store, 'writebackThreeWay');
  const land = t.mock.fn(api.landRevision), prepare = t.mock.fn(api.prepareFolderOverlay);
  ops.api = { ...api, landRevision: land, prepareFolderOverlay: prepare };
  const pending = () => f.store.db.prepare(`SELECT id FROM hub_operations
    UNION ALL SELECT id FROM interrupted_operations UNION ALL SELECT id FROM workspace_recovery
    UNION ALL SELECT id FROM workspace_operations UNION ALL SELECT id FROM workspace_changes ORDER BY id`).all();
  const before = pending();
  try {
    const refused = await f.request(action, input, { status: 409 });
    assert.equal(refused.interrupted, true);
    assert.equal(refused.recoveryRequired, true);
    assert.equal(refused.warning, refused.error);
    assert.match(refused.error, /核对/);
    for (const method of [expect, getRevision, prepare, writeback, land]) assert.equal(method.mock.callCount(), 0);
    assert.deepEqual(pending(), before);
  } finally {
    ops.api = api;
    for (const method of [expect, getRevision, writeback]) method.mock.restore();
  }
}

function checkoutOnTargetUpdate(ide, other) {
  // Git calls this hook after the ref has moved but before update-ref
  // returns to the engine. A second real checkout now depends on that ref.
  const hook = join(ide, '.git', 'hooks', 'reference-transaction');
  process.env.SJ_OTHER_CHECKOUT = other;
  writeFileSync(hook, [
    '#!/bin/sh',
    'test "$1" = committed || exit 0',
    'grep -Fq " refs/heads/target" || exit 0',
    'unset GIT_DIR GIT_COMMON_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX',
    'git -C "$SJ_OTHER_CHECKOUT" -c core.hooksPath=/dev/null switch target',
  ].join('\n') + '\n', { mode: 0o755 });
  return hook;
}

async function landWithConcurrentCheckout(f) {
  const { workRef, revName, ide, baseSha, headSha } = await publishedGit(f);
  const other = join(f.root, 'other');
  await git(ide, 'worktree', 'add', '--detach', other, baseSha);
  await git(ide, 'branch', 'target', baseSha);
  // The engine warning must already be durable when delivery recording starts.
  f.store.db.exec(`CREATE TEMP TRIGGER require_saved_outcome BEFORE INSERT ON workspace_changes
    WHEN NOT EXISTS (SELECT 1 FROM workspace_operations WHERE id=NEW.id
      AND json_extract(expected,'$.interrupted')=1 AND json_extract(expected,'$.recoveryRequired')=1
      AND json_extract(expected,'$.receipt.warning')=json_extract(NEW.receipt,'$.warning'))
    BEGIN SELECT RAISE(ABORT,'missing outcome'); END`);
  const hook = checkoutOnTargetUpdate(ide, other);
  const conflict = await f.request('land', { workRef, revName, mode: 'merge', targetBranch: 'target' }, { status: 409 });
  rmSync(hook);
  assert.equal(conflict.recoveryRequired, true);
  assert.equal(conflict.interrupted, true);
  assert.deepEqual(conflict.conflicts, []);
  assert.equal(conflict.warning, conflict.error);
  assert.match(conflict.warning, /分支/);
  assert.equal(await git(other, 'branch', '--show-current'), 'target');
  assert.equal(await git(ide, 'rev-parse', 'target'), headSha);
  assert.equal(read(join(other, 'file.txt')), 'after\n');
  assert.equal(read(join(ide, 'file.txt')), 'before\n');
  await f.reopen();
  const history = () => f.request('revisions/' + workRef);
  const [receipt] = (await history()).latestLandings;
  assert.equal(receipt.ok, false);
  assert.equal(receipt.recoveryRequired, true);
  assert.equal(receipt.refUpdated, true);
  assert.equal(receipt.beforeHead, baseSha);
  assert.equal(receipt.afterHead, headSha);
  assert.equal(receipt.updatedHead, headSha);
  assert.equal(receipt.canUndo, true);
  const undo = { kind: 'git', workRef, receiptId: receipt.id };
  return { ide, other, baseSha, headSha, history, undo, revName };
}

test('a checkout racing a committed Git update returns an actionable 409 and allows a checked undo after switching away', async t => {
  const f = await fixture(t);
  const { ide, other, baseSha, headSha, history, undo } = await landWithConcurrentCheckout(f);
  const reverse = t.mock.method(f.runtime.workspaces, 'reverse');
  const refusal = await retryableUndoConflict(f, undo);
  assert.equal(reverse.mock.callCount(), 0);
  assert.deepEqual(refusal.conflicts, []);
  assert.match(refusal.warning, /分支/);
  assert.equal(await git(ide, 'rev-parse', 'target'), headSha);
  assert.equal(read(join(other, 'file.txt')), 'after\n');
  await git(other, 'switch', '--detach', headSha);
  await git(ide, 'update-ref', 'refs/heads/target', baseSha, headSha);
  assert.match((await retryableUndoConflict(f, undo)).warning, /分支/);
  assert.equal(reverse.mock.callCount(), 0);
  await git(ide, 'update-ref', 'refs/heads/target', headSha, baseSha);
  const { undone, result } = await f.request('undo', undo);
  assert.equal(reverse.mock.callCount(), 1);
  assert.equal(undone, true);
  assert.equal(result.ok, true);
  assert.equal(result.recoveryRequired, false);
  assert.equal(await git(ide, 'rev-parse', 'target'), baseSha);
  assert.equal(await git(other, 'rev-parse', 'HEAD'), headSha);
  assert.equal(read(join(other, 'file.txt')), 'after\n');
  const resolved = await history();
  assert.equal(resolved.interrupted, undefined);
  assert.equal(resolved.latestLandings[0].canUndo, false);
  await f.request('undo', undo, { status: 409 });
});

test('checkout after the host check but before Git updates the ref leaves the recovery undo retryable', async t => {
  const f = await fixture(t);
  const { ide, other, baseSha, headSha, history, undo } = await landWithConcurrentCheckout(f);
  await git(other, 'switch', '--detach', headSha);
  const log = () => git(ide, 'reflog', 'show', '--format=%H', 'refs/heads/target');
  const before = await log();
  const ops = f.runtime.workspaces, reverse = ops.reverse;
  // Run the second checkout precisely after the host's check. The real
  // engine must now refuse inside its lock without ever moving the ref.
  const race = t.mock.method(ops, 'reverse', async function (...args) {
    await git(other, 'switch', 'target');
    return reverse.apply(this, args);
  }, { times: 1 });
  await retryableUndoConflict(f, undo);
  assert.equal(race.mock.callCount(), 1);
  const refusal = await race.mock.calls[0].result;
  assert.equal(refusal.ok, false);
  assert.equal(refusal.preWrite, true);
  assert.equal(refusal.recoveryRequired, false);
  assert.ok(!refusal.interrupted);
  assert.equal(await log(), before);
  assert.equal(await git(ide, 'rev-parse', 'target'), headSha);
  assert.equal(await git(other, 'branch', '--show-current'), 'target');
  assert.equal(read(join(other, 'file.txt')), 'after\n');
  await git(other, 'switch', '--detach', headSha);
  assert.equal((await f.request('undo', undo)).undone, true);
  assert.equal(await git(ide, 'rev-parse', 'target'), baseSha);
  assert.equal((await history()).latestLandings[0].undone, true);
});

async function undoWithConcurrentCheckout(t, fault) {
  const f = await fixture(t);
  const { ide, other, baseSha, headSha, history, undo, revName } = await landWithConcurrentCheckout(f);
  await git(other, 'switch', '--detach', headSha);
  if (fault === 'archive') f.store.db.exec(`CREATE TRIGGER no_archive BEFORE INSERT ON interrupted_operations
    BEGIN SELECT RAISE(ABORT,'archive failed'); END`);
  if (fault === 'outcome') f.store.db.exec(`CREATE TRIGGER no_outcome BEFORE UPDATE OF expected ON workspace_operations
    WHEN json_extract(OLD.expected, '$.destination') IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'outcome unavailable'); END`);
  const reverse = t.mock.method(f.runtime.workspaces, 'reverse');
  const hook = checkoutOnTargetUpdate(ide, other);
  const conflict = await f.request('undo', undo, { status: 409 });
  rmSync(hook);
  assert.equal(conflict.recoveryRequired, true);
  assert.equal(conflict.interrupted, true);
  assert.equal(conflict.warning, conflict.error);
  const engine = await reverse.mock.calls[0].result;
  assert.equal(engine.recoveryRequired, true);
  assert.equal(engine.refUpdated, true);
  assert.equal(engine.afterHead, baseSha);
  assert.equal(await git(ide, 'rev-parse', 'target'), baseSha);
  assert.equal(await git(other, 'branch', '--show-current'), 'target');
  assert.equal(read(join(other, 'file.txt')), 'before\n');
  return { f, history, undo, revName, conflict, baseSha, headSha };
}

test('a second checkout after undo moves the Git ref reports a new interruption', async t => {
  const { f, history, undo, revName } = await undoWithConcurrentCheckout(t);
  const { id } = pendingRecovery(f.store, 'undo');
  await f.reopen();
  const waiting = await history();
  assert.equal(waiting.latestLandings[0].canUndo, false);
  assert.equal(waiting.latestLandings[0].undoneAt, undefined);
  const [notice] = waiting.interrupted;
  assert.equal(notice.id, id);
  assert.equal(notice.revName, revName);
  assert.equal(notice.receiptId, undo.receiptId);
  assert.equal(notice.kind, 'undo');
  assert.equal(notice.interrupted, true);
  assert.equal(notice.recoveryRequired, true);
  assert.ok(!('expected' in notice));
  await assertUndoBlocked(t, f, undo);
  await assertApplyBlocked(t, f, 'land', { workRef: undo.workRef, revName, mode: 'merge', targetBranch: 'target' });
});

test('a Git undo warning survives a rejected archive and process exit even at the original head', async t => {
  const { f, history, undo, conflict, baseSha, headSha } = await undoWithConcurrentCheckout(t, 'archive');
  // Read through a second connection so uncommitted or in-memory state cannot pass.
  const observer = new DatabaseSync(join(f.store.dataRoot, 'hub.sqlite'), { readOnly: true });
  let retained;
  try {
    retained = observer.prepare(`SELECT id,expected FROM hub_operations JOIN workspace_operations USING(id)
      WHERE kind='undo'`).get();
    assert.deepEqual(observer.prepare('SELECT id FROM interrupted_operations').all(), []);
  } finally { observer.close(); }
  const plan = JSON.parse(retained.expected);
  assert.equal(plan.interrupted, true);
  assert.equal(plan.recoveryRequired, true);
  assert.equal(plan.receiptId, undo.receiptId);
  assert.equal(plan.receipt.recoveryRequired, true);
  assert.equal(plan.receipt.warning, conflict.warning);
  assert.equal(plan.receipt.beforeHead, headSha);
  assert.equal(plan.receipt.afterHead, baseSha);
  await assertUndoBlocked(t, f, undo);
  // A different, exited owner forces the store's startup path, bypassing this
  // process's retry queue. Leave the trigger installed through the first open.
  const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid']));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  f.store.db.prepare('UPDATE hub_operations SET pid=? WHERE id=?').run(pid, retained.id);
  await f.reopen();
  assert.equal((await history()).latestLandings[0].canUndo, false);
  f.store.db.exec('DROP TRIGGER no_archive');
  await f.reopen();
  const row = f.store.db.prepare('SELECT outcome,expected FROM workspace_recovery WHERE id=?').get(retained.id);
  assert.equal(row.outcome, 'review');
  assert.deepEqual(JSON.parse(JSON.parse(row.expected).expected), plan);
  const view = await history();
  assert.equal(view.interrupted.length, 1);
  assert.equal(view.interrupted[0].receiptId, undo.receiptId);
  assert.equal(view.interrupted[0].warning, conflict.warning);
  assert.equal(view.latestLandings[0].undoneAt, undefined);
  assert.equal(view.latestLandings[0].canUndo, false);
  await assertUndoBlocked(t, f, undo);
});

test('a failed post-write plan update leaves reversing on disk and never confirms Git undo from the old head', async t => {
  const { f, history, undo, baseSha, revName } = await undoWithConcurrentCheckout(t, 'outcome');
  const observer = new DatabaseSync(join(f.store.dataRoot, 'hub.sqlite'), { readOnly: true });
  let retained;
  try {
    retained = observer.prepare(`SELECT id,expected FROM hub_operations JOIN workspace_operations USING(id)
      WHERE kind='undo'`).get();
    assert.deepEqual(observer.prepare('SELECT id FROM interrupted_operations').all(), []);
  } finally { observer.close(); }
  const plan = JSON.parse(retained.expected);
  assert.equal(plan.stage, 'reversing');
  assert.equal(plan.receiptId, undo.receiptId);
  assert.equal(plan.receipt, undefined);
  assert.equal(plan.recoveryRequired, undefined);
  assert.equal(plan.interrupted, undefined);
  // Use a dead owner to force recovery from disk without the current process's retry queue.
  const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid']));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  f.store.db.prepare('UPDATE hub_operations SET pid=? WHERE id=?').run(pid, retained.id);
  await f.reopen();
  f.store.db.exec('DROP TRIGGER no_outcome');
  const view = await history();
  const row = f.store.db.prepare('SELECT outcome,expected FROM workspace_recovery WHERE id=?').get(retained.id);
  assert.equal(row.outcome, 'review');
  assert.equal(JSON.parse(row.expected).observedHead, baseSha);
  assert.equal(view.latestLandings[0].undoneAt, undefined);
  assert.equal(view.latestLandings[0].canUndo, false);
  assert.equal(view.interrupted.length, 1);
  const [notice] = view.interrupted;
  assert.equal(notice.id, retained.id);
  assert.equal(notice.receiptId, undo.receiptId);
  assert.equal(notice.revName, revName);
  assert.equal(notice.interrupted, true);
  assert.equal(notice.recoveryRequired, true);
  assert.match(notice.warning, /核对/);
  await assertUndoBlocked(t, f, undo);
});

test('a clean Git undo saves reversed before updating undoneAt and reconciles after a database failure', async t => {
  const f = await fixture(t);
  const { ide, workRef, revName, baseSha } = await publishedGit(f);
  const { receipt } = await f.request('land', { workRef, revName, mode: 'merge' });
  const undo = { kind: 'git', workRef, receiptId: receipt.id };
  const { db } = f.store;
  db.exec(`CREATE TABLE seen_undo_stage (stage TEXT, ok INTEGER);
    CREATE TRIGGER no_undo BEFORE UPDATE OF undoneAt ON workspace_changes BEGIN
      INSERT INTO seen_undo_stage SELECT json_extract(expected,'$.stage'),json_extract(expected,'$.receipt.ok')
        FROM workspace_operations WHERE json_extract(expected,'$.receiptId')=OLD.id;
      SELECT RAISE(IGNORE);
    END`);
  const refusal = await f.request('undo', undo, { status: 409 });
  assert.equal(refusal.interrupted, true);
  assert.equal(refusal.recoveryRequired, true);
  assert.deepEqual(db.prepare('SELECT stage,ok FROM seen_undo_stage').all().map(row => ({ ...row })),
    [{ stage: 'reversed', ok: 1 }]);
  assert.equal(await git(ide, 'rev-parse', 'HEAD'), baseSha);
  assert.equal(read(join(ide, 'file.txt')), 'before\n');
  const { id } = pendingRecovery(f.store, 'undo', 'reversed');
  const history = () => f.request('revisions/' + workRef);
  assert.equal((await history()).interrupted[0].id, id);
  db.exec('DROP TRIGGER no_undo');
  await f.reopen();
  const resolved = await history();
  assert.equal(f.store.db.prepare('SELECT outcome FROM workspace_recovery WHERE id=?').get(id).outcome, 'undone');
  assert.equal(resolved.interrupted, undefined);
  assert.equal(resolved.latestLandings[0].undone, true);
  assert.equal(resolved.latestLandings[0].canUndo, false);
  assert.deepEqual(f.store.getActiveBlockingWork(), []);
});

test('a Git read failure with explicit preWrite proof keeps the undo retryable', async t => {
  const f = await fixture(t);
  const { workRef, revName, ide } = await publishedGit(f);
  const { receipt } = await f.request('land', { workRef, revName, mode: 'patch' });
  const undo = { kind: 'git', workRef, receiptId: receipt.id };
  const gitDir = join(ide, '.git'), offline = join(f.root, 'offline');
  // Make Git's initial rev-parse fail inside the engine before it takes a lock.
  renameSync(gitDir, offline);
  try {
    const conflict = await retryableUndoConflict(f, undo);
    assert.doesNotMatch(conflict.warning, /fatal:|rev-parse/);
    assert.equal(read(join(ide, 'file.txt')), 'after\n');
  } finally { renameSync(offline, gitDir); }
  assert.equal((await f.request('undo', undo)).undone, true);
  assert.equal(read(join(ide, 'file.txt')), 'before\n');
});

for (const explicit of [false, true]) {
  test('a failed post-apply undo check retains its plan ' + (explicit ? 'with recoveryRequired' : 'without preWrite proof'), async t => {
    const f = await fixture(t);
    const { ide, revName, workRef } = await publishedGit(f);
    const { receipt } = await f.request('land', { workRef, revName, mode: 'patch' });
    const undo = { kind: 'git', workRef, receiptId: receipt.id };
    const ops = f.runtime.workspaces, real = ops.api;
    const failure = { ok: false, conflicts: ['a.txt'], warning: '应用补丁后无法确认文件状态，请核对目录。',
      ...(explicit && { recoveryRequired: true }) };
    ops.api = { ...real, async undoLanding(...args) {
      // Simulate only the post-apply check failure, after Git actually ran.
      assert.equal((await real.undoLanding(...args)).undone, true);
      return failure;
    } };
    const conflict = await f.request('undo', undo, { status: 409 });
    assert.equal(read(join(ide, 'file.txt')), 'before\n');
    assert.equal(conflict.interrupted, true);
    assert.equal(conflict.recoveryRequired, true);
    assert.equal(conflict.warning, failure.warning);
    assert.deepEqual(conflict.conflicts, failure.conflicts);
    const { id, plan } = pendingRecovery(f.store, 'undo');
    assert.equal(plan.receiptId, receipt.id);
    assert.deepEqual(plan.receipt, failure);
    const view = await f.request('revisions/' + workRef);
    assert.equal(view.interrupted.length, 1);
    assert.equal(view.interrupted[0].id, id);
    assert.equal(view.interrupted[0].revName, revName);
    assert.equal(view.interrupted[0].receiptId, receipt.id);
    assert.equal(view.latestLandings[0].canUndo, false);
    await assertUndoBlocked(t, f, undo);
  });
}

test('interrupted land and undo inspect the linked checkout and its actual index lock even at the old commit', async t => {
  const f = await fixture(t);
  const { workRef, revName, ide, baseSha, headSha } = await publishedGit(f, { linked: true });
  const input = { workRef, revName, mode: 'merge', targetBranch: 'linked' };
  const { receipt } = await f.request('land', input);
  assert.equal(receipt.afterHead, headSha);
  // The checkout has returned to the old commit but the host has not
  // recorded completion. Exercise both sides of this interruption.
  const reverted = await f.runtime.workspaces.api.undoLanding(receipt.hubDir, ide, receipt);
  assert.ok(reverted.undone);
  const lock = join(await git(ide, 'rev-parse', '--absolute-git-dir'), 'index.lock');
  assert.ok(read(join(ide, '.git')).startsWith('gitdir:'));
  const file = join(ide, 'file.txt');
  const plan = { ...input, beforeHead: baseSha, headSha, checkedOut: true };
  const undo = { kind: 'git', workRef, receiptId: receipt.id };
  const outcome = id => f.store.db.prepare('SELECT outcome FROM workspace_recovery WHERE id=?').get(id).outcome;
  interrupted(f.store, 'undo', workRef, 'undo-legacy', undo);
  await f.reopen();
  assert.equal(outcome('undo-legacy'), 'review');
  assert.equal((await f.request('revisions/' + workRef)).latestLandings[0].undoneAt, undefined);
  for (const reason of ['dirty', 'locked', 'clean']) {
    if (reason === 'dirty') write(file, 'half installed\n');
    if (reason === 'locked') write(lock, 'do not remove');
    assert.equal(await git(ide, 'rev-parse', 'HEAD'), baseSha);
    const pid = interrupted(f.store, 'land', workRef, 'land-' + reason, plan);
    interrupted(f.store, 'undo', workRef, 'undo-' + reason, { ...undo, stage: 'reversed', receipt: reverted }, pid);
    await f.reopen();
    const view = await f.request('revisions/' + workRef);
    assert.deepEqual(f.store.getActiveBlockingWork(), []);
    if (reason === 'clean') {
      assert.equal(outcome('land-clean'), 'unchanged');
      assert.equal(outcome('undo-clean'), 'undone');
      assert.equal(view.latestLandings[0].undone, true);
      continue;
    }
    assert.equal(view.latestLandings[0].undone, undefined);
    for (const kind of ['land', 'undo']) {
      const id = kind + '-' + reason;
      const item = view.interrupted.find(row => row.id === id);
      assert.equal(outcome(id), 'review');
      assert.equal(item.interrupted, true);
      assert.equal(item.recoveryRequired, true);
      assert.equal(item.revName, revName);
      assert.equal(item.receiptId, kind === 'undo' ? receipt.id : null);
    }
    if (reason === 'dirty') {
      assert.equal(read(file), 'half installed\n');
      write(file, 'before\n');
    } else {
      assert.equal(read(lock), 'do not remove');
      rmSync(lock);
    }
  }
});

test('Git revisions, merge, patch and branch use the pinned version, persist results and undo after restart', async t => {
  const f = await fixture(t);
  const { ide, hub, slot, baseSha, workRef, projectKey, source } = await repository(f);
  write(join(slot.slotPath, 'file.txt'), 'after\n');
  const commit = await inspectDirtyAndCommit(slot.slotPath, { commit: true, message: 'change' });
  await f.store.publishRevision({ kind: 'git-tree', projectKey, workRef, ...commit, summary: '修改了说明文件' });
  await f.runtime.warmSlotPool.releaseSlot(slot.leaseId);
  write(join(ide, '.env.local'), 'not returned');
  const detect = await f.request('detect', { input: ide });
  assert.equal(detect.detected.defaultBranch, 'main');
  assert.equal(detect.detected.recommendedWritePolicy, 'worktree');
  assert.deepEqual(detect.detected.envFiles, ['.env.local']);
  assert.doesNotMatch(JSON.stringify(detect), /not returned/);
  rmSync(join(ide, '.env.local'));
  const history = () => f.request('revisions/' + workRef);
  const view = await history();
  assert.equal(view.currentRev, 'r1');
  assert.equal(view.revisions[0].alias, 'main');
  assert.equal(view.revisions[0].projectId, 'alpha');
  assert.deepEqual(view.revisions[0].changedFiles, ['file.txt']);
  assert.equal(view.revisions[0].changedFileCount, 1);
  assert.equal(view.revisions[0].summary, '修改了说明文件');
  assert.ok(!('sourceBinding' in view.revisions[0]));
  assert.equal(view.revisions[0].headSha, commit.headSha);
  const land = { workRef, revName: 'r1', mode: 'merge', targetBranch: 'main' };
  await f.request('land', { ...land, alias: 'wrong' }, { status: 409 });
  await f.request('land', { ...land, revName: 'r2' }, { status: 404 });
  write(join(ide, 'file.txt'), 'mine\n');
  const conflict = await f.request('land', land, { status: 409 });
  assert.deepEqual(conflict.conflicts, ['file.txt']);
  assert.equal(conflict.recoveryRequired, false);
  assert.equal(conflict.interrupted, false);
  assert.equal(read(join(ide, 'file.txt')), 'mine\n');
  const [failed] = (await history()).latestLandings;
  assert.equal(failed.ok, false);
  assert.equal(failed.canUndo, false);
  await f.request('undo', { kind: 'git', workRef, receiptId: failed.id }, { status: 409 });
  assert.equal(read(join(ide, 'file.txt')), 'mine\n');
  write(join(ide, 'file.txt'), 'before\n');
  for (const mode of ['merge', 'branch', 'patch']) {
    let response;
    await withFileLock(join(hub, 'land.lock'), async () => {
      response = f.request('land', { ...land, mode });
      await waitForBlocker(f, 'land');
    });
    const { landed, receipt } = await response;
    assert.equal(landed, true);
    assert.equal(receipt.canUndo, true);
    assert.equal(receipt.alias, 'main');
    assert.equal(receipt.mode, mode);
    if (mode === 'branch') assert.equal(await git(ide, 'rev-parse', 'sj/' + workRef), commit.headSha);
    else assert.equal(read(join(ide, 'file.txt')), 'after\n');
    assert.equal(await git(ide, 'rev-parse', 'HEAD'), mode === 'merge' ? commit.headSha : baseSha);
    await f.reopen();
    assert.deepEqual((await history()).latestLandings[0], receipt);
    const undo = { kind: 'git', workRef, receiptId: receipt.id };
    await f.request('undo', { ...undo, workRef: 'JW-other' }, { status: 404 });
    await f.request('undo', { ...undo, kind: 'folder' }, { status: 404 });
    if (mode === 'patch') {
      write(join(ide, 'file.txt'), 'newer\n');
      assert.deepEqual((await retryableUndoConflict(f, undo)).conflicts, ['file.txt']);
      write(join(ide, 'file.txt'), 'after\n');
    }
    assert.equal((await f.request('undo', undo)).undone, true);
    assert.equal(read(join(ide, 'file.txt')), 'before\n');
    assert.equal(await git(ide, 'rev-parse', 'HEAD'), baseSha);
    assert.equal(await git(ide, 'branch', '--list', 'sj/' + workRef), '');
    assert.equal((await history()).latestLandings[0].undone, true);
    assert.equal((await history()).latestLandings[0].canUndo, false);
    await f.request('undo', undo, { status: 409 });
  }
  await f.project({ revision: 1, action: 'update', id: projectKey, assets: { sources: [{ ...source, writePolicy: 'readonly-link' }] } });
  await f.request('land', land, { status: 403 });
});

async function publishedFolder(f, relativeFile = 'note') {
  const originalDir = join(f.root, 'documents'), file = join(originalDir, relativeFile);
  const workRef = 'JW-save', alias = 'original', taskDir = join(f.store.dataRoot, 'tasks', workRef);
  write(file, 'before');
  f.store.mountAdHoc(workRef, { alias, kind: 'folder', localPath: originalDir, writePolicy: 'small-snapshot' });
  const { overlayDir } = await prepareFolderOverlay({ originalDir, taskDir, alias });
  write(join(overlayDir, relativeFile), 'after');
  const { revName } = await f.store.publishRevision({ kind: 'directory', sourcePath: overlayDir, workRef });
  return { file, taskDir, input: { workRef, alias, revName } };
}

function assertReversedPlan(plan) {
  assert.equal(plan.stage, 'reversed');
  assert.equal(plan.receipt.ok, true);
  assert.ok(!plan.receipt.recoveryRequired && !plan.receipt.interrupted);
  assert.equal(plan.interrupted, true);
  assert.equal(plan.recoveryRequired, true);
  assert.equal(plan.confirmationPending, true);
}

function pendingRecovery(store, kind, stage) {
  const rows = store.db.prepare(`SELECT id,expected FROM interrupted_operations JOIN workspace_operations USING(id)
    WHERE kind=?`).all(kind);
  assert.equal(rows.length, 1);
  const { id, expected } = rows[0], plan = JSON.parse(expected);
  if (stage === 'reversed') assertReversedPlan(plan);
  else {
    assert.equal(plan.interrupted, true);
    assert.equal(plan.recoveryRequired, true);
    if (kind === 'undo') assert.equal(plan.stage, 'reversing');
  }
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM hub_operations').get().count, 0);
  return { id, plan };
}

test('a regular file replacing the parent of sub/note refuses undo before writing and allows a retry', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f, 'sub/note');
  const { receipt } = await f.request('writeback', input);
  assert.equal(read(file), 'after');
  const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
  const sub = dirname(file), saved = join(f.root, 'saved-sub');
  renameSync(sub, saved);
  write(sub, 'user file');
  await retryableUndoConflict(f, undo);
  assert.equal(read(sub), 'user file');
  assert.equal(read(join(saved, 'note')), 'after');
  assert.equal(existsSync(join(receipt.backupDir, 'undone.json')), false);
  rmSync(sub);
  renameSync(saved, sub);
  assert.equal((await f.request('undo', undo)).undone, true);
  assert.equal(read(file), 'before');
  const view = await f.request('revisions/' + input.workRef);
  assert.equal(view.interrupted, undefined);
  assert.equal(view.latestWritebacks[0].undone, true);
});

test('history sees one snapshot when another connection commits undo between the receipt and interruption reads', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const { workRef, revName } = input;
  const { db } = f.store, ops = f.runtime.workspaces;
  const result = await f.store.undoWriteback(receipt);
  assert.equal(result.ok, true);
  assert.equal(read(file), 'before');
  db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)').run('pending', 'undo', workRef, process.pid, Date.now());
  db.prepare('INSERT INTO workspace_operations VALUES (?,?)').run('pending',
    JSON.stringify({ stage: 'reversed', receiptId: receipt.id, revName, receipt: result }));
  const writer = new DatabaseSync(join(f.store.dataRoot, 'hub.sqlite'));
  t.after(() => writer.close());
  const list = f.store.listRevisions.bind(f.store), inspect = ops.unresolvedInterruptions.bind(ops);
  const transactions = [];
  t.mock.method(f.store, 'listRevisions', ref => {
    transactions.push(db.isTransaction);
    return list(ref);
  }, { times: 1 });
  const undoneAt = Date.now();
  t.mock.method(ops, 'unresolvedInterruptions', (ref, options) => {
    assert.equal(options.receipts.get(receipt.id).canUndo, true);
    transactions.push(db.isTransaction);
    writer.exec('BEGIN IMMEDIATE');
    assert.equal(writer.prepare('UPDATE workspace_changes SET undoneAt=? WHERE id=?').run(undoneAt, receipt.id).changes, 1);
    assert.equal(writer.prepare("DELETE FROM hub_operations WHERE id='pending'").run().changes, 1);
    writer.exec('COMMIT');
    return inspect(ref, options);
  }, { times: 1 });
  const history = () => f.request('revisions/' + workRef);
  db.exec('PRAGMA query_only=ON');
  try {
    const before = await history();
    assert.equal(before.latestWritebacks[0].undoneAt, undefined);
    assert.equal(before.latestWritebacks[0].canUndo, false);
    assert.equal(before.interrupted[0].receiptId, receipt.id);
    assert.equal(before.interrupted[0].revName, revName);
    assert.deepEqual(transactions, [true, true]);
    assert.equal(db.isTransaction, false);
    const after = await history();
    assert.equal(after.interrupted, undefined);
    assert.equal(after.latestWritebacks[0].undoneAt, undoneAt);
    assert.equal(after.latestWritebacks[0].canUndo, false);
  } finally { db.exec('PRAGMA query_only=OFF'); }
});

test('history releases its snapshot on error and leaves a caller transaction open', async t => {
  const f = await fixture(t);
  const { db } = f.store, ops = f.runtime.workspaces;
  t.mock.method(ops, 'unresolvedInterruptions', () => {
    assert.equal(db.isTransaction, true);
    throw new Error('history read failed');
  }, { times: 1 });
  await assert.rejects(ops.history('JW-read'), /history read failed/);
  assert.equal(db.isTransaction, false);
  db.exec('BEGIN DEFERRED');
  try {
    assert.deepEqual((await ops.history('JW-read')).revisions, []);
    assert.equal(db.isTransaction, true);
  } finally { db.exec('ROLLBACK'); }
});

test('a concurrent undo is busy while a live writer waits and stays retryable after its clean refusal', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
  const history = () => f.request('revisions/' + input.workRef);
  const reverse = t.mock.method(f.runtime.workspaces, 'reverse');
  let first, busy, during;
  write(file, 'user edit');
  await withFileLock(join(dirname(file), '.sj-writeback.lock'), async () => {
    first = f.request('undo', undo, { status: 409 });
    await waitForBlocker(f, 'undo');
    busy = await f.request('undo', undo, { status: 409 });
    during = await history();
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM hub_operations WHERE kind='undo'").get().n, 1);
  });
  const refused = await first;
  assert.equal(busy.error, '这个任务正在修改文件，请等操作结束后再试。');
  assert.strictEqual(busy.interrupted, false);
  assert.strictEqual(busy.recoveryRequired, false);
  assert.equal(during.interrupted?.length, 1);
  assert.equal(during.interrupted[0].kind, 'undo');
  assert.equal(during.interrupted[0].revName, input.revName);
  assert.equal(during.interrupted[0].receiptId, receipt.id);
  assert.equal(during.latestWritebacks[0].canUndo, false);
  assert.equal(reverse.mock.callCount(), 1);
  assert.equal(refused.interrupted, false);
  assert.equal(refused.recoveryRequired, false);
  assert.equal(refused.conflicts[0].path, 'note');
  assert.equal(read(file), 'user edit');
  const after = await history();
  assert.equal(after.interrupted, undefined);
  assert.deepEqual(after.latestWritebacks, [receipt]);
  assert.equal(after.latestWritebacks[0].canUndo, true);
  for (const table of ['hub_operations', 'workspace_operations', 'interrupted_operations', 'workspace_recovery'])
    assert.deepEqual(f.store.db.prepare('SELECT id FROM ' + table).all(), []);
  write(file, 'after');
  assert.equal((await f.request('undo', undo)).undone, true);
  assert.equal(read(file), 'before');
});

test('a regular file at the folder undo lock path leaves the writeback retryable', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
  const lock = join(dirname(file), '.sj-writeback.lock');
  write(lock, 'user file');
  const refusal = await retryableUndoConflict(f, undo);
  assert.match(refusal.error, /同名文件/);
  assert.equal(read(lock), 'user file');
  assert.equal(read(file), 'after');
  assert.equal(existsSync(join(receipt.backupDir, 'undone.json')), false);
  rmSync(lock);
  assert.equal((await f.request('undo', undo)).undone, true);
  assert.equal(read(file), 'before');
  const view = await f.request('revisions/' + input.workRef);
  assert.equal(view.interrupted, undefined);
  assert.equal(view.latestWritebacks[0].undone, true);
});

test('a folder undo refused before writing preserves the edit and can be retried after restoring the published content', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  assert.equal(read(file), 'after');
  const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
  write(file, 'user edit');
  const conflict = await retryableUndoConflict(f, undo);
  assert.deepEqual(conflict.conflicts.map(item => item.path), ['note']);
  assert.equal(read(file), 'user edit');
  assert.equal(existsSync(join(receipt.backupDir, 'undone.json')), false);
  await f.reopen();
  const history = () => f.request('revisions/' + input.workRef);
  const waiting = await history();
  assert.equal(waiting.interrupted, undefined);
  assert.deepEqual(waiting.latestWritebacks, [receipt]);
  write(file, 'after');
  const { undone, result } = await f.request('undo', undo);
  assert.equal(undone, true);
  assert.deepEqual(result.restored, ['note']);
  assert.equal(read(file), 'before');
  const resolved = await history();
  assert.equal(resolved.interrupted, undefined);
  assert.equal(resolved.latestWritebacks[0].undone, true);
  assert.equal(resolved.latestWritebacks[0].canUndo, false);
});

test('an interruption flag after restoring files keeps the undo unconfirmed even without recoveryRequired', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const undoWriteback = f.store.undoWriteback.bind(f.store);
  // Inject only the interruption signal after the real files have been restored.
  f.store.undoWriteback = async saved => ({ ...await undoWriteback(saved), interrupted: true });
  const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
  const failure = await f.request('undo', undo, { status: 409 });
  assert.equal(failure.interrupted, true);
  assert.equal(failure.recoveryRequired, true);
  assert.equal(read(file), 'before');
  const { id } = pendingRecovery(f.store, 'undo');
  const view = await f.request('revisions/' + input.workRef);
  assert.equal(view.interrupted[0].id, id);
  assert.equal(view.interrupted[0].receiptId, receipt.id);
  assert.equal(view.latestWritebacks[0].canUndo, false);
  assert.equal(view.latestWritebacks[0].undoneAt, undefined);
  await assertApplyBlocked(t, f, 'writeback', input);
  assert.equal(read(file), 'before');
});

test('temporary overlay cleanup failure does not lose the written files or their undo record', async t => {
  const f = await fixture(t);
  const { input, file, taskDir } = await publishedFolder(f);
  const warnings = [];
  f.ctx.logger = { warn: message => warnings.push(message) };
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const remove = fs.rmSync;
  let cleanupPath;
  const writeback = f.store.writebackThreeWay.bind(f.store);
  f.store.writebackThreeWay = async args => {
    const result = await writeback(args);
    cleanupPath = args.overlayDir;
    return result;
  };
  const fail = t.mock.method(fs, 'rmSync', (path, options) => {
    if (cleanupPath && path === cleanupPath) {
      throw Object.assign(new Error('cleanup unavailable'), { code: 'EACCES' });
    }
    return remove(path, options);
  });
  let receipt;
  try {
    syncBuiltinESMExports();
    ({ receipt } = await f.request('writeback', input));
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /临时目录/);
  assert.equal(read(file), 'after');
  assert.ok(existsSync(join(taskDir, 'overlay', input.alias, 'writeback-' + receipt.id)));
  await f.reopen();
  assert.deepEqual((await f.request('revisions/' + input.workRef)).latestWritebacks, [receipt]);
  await f.request('undo', { kind: 'folder', workRef: input.workRef, receiptId: receipt.id });
  assert.equal(read(file), 'before');
});

test('uncommitted folder delivery retains a failed reversal across restart and retries once storage recovers', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { workRef } = input;
  f.store.db.exec('CREATE TRIGGER no_delivery BEFORE INSERT ON workspace_changes BEGIN SELECT RAISE(IGNORE); END');
  // A complete compensation can retire the plan even when SQLite skipped the insert.
  const compensated = await f.request('writeback', input, { status: 409 });
  assert.equal(compensated.interrupted, undefined);
  assert.equal(compensated.recoveryRequired, undefined);
  assert.equal(read(file), 'before');
  assert.deepEqual(f.store.db.prepare('SELECT * FROM workspace_operations').all(), []);
  const originalUndo = f.store.undoWriteback.bind(f.store);
  f.store.undoWriteback = receipt => {
    write(file, 'edited by user');
    return originalUndo(receipt);
  };
  const failure = await f.request('writeback', input, { status: 409 });
  assert.equal(failure.conflicts[0].path, 'note');
  assert.equal(failure.interrupted, true);
  assert.equal(failure.recoveryRequired, true);
  const { id, plan } = pendingRecovery(f.store, 'writeback');
  assert.equal(plan.receipt.id, id);
  assert.equal(read(join(plan.backupDir, 'originals', 'note')), 'before');
  assert.ok(existsSync(join(plan.backupDir, 'receipt.json')));
  await f.reopen();
  const history = () => f.request('revisions/' + workRef);
  const waiting = await history();
  assert.equal(waiting.interrupted[0].id, id);
  assert.equal(waiting.interrupted[0].recoveryRequired, true);
  assert.equal(waiting.interrupted[0].revName, input.revName);
  assert.equal(waiting.interrupted[0].receiptId, id);
  assert.ok(!('expected' in waiting.interrupted[0]));
  assert.equal(waiting.latestWritebacks.length, 0);
  assert.deepEqual(f.store.getActiveBlockingWork(), []);
  assert.deepEqual(pendingRecovery(f.store, 'writeback'), { id, plan });
  f.store.db.exec('DROP TRIGGER no_delivery');
  const view = await history();
  assert.equal(view.latestWritebacks.length, 1);
  assert.equal(view.latestWritebacks[0].id, id);
  assert.equal(view.latestWritebacks[0].interrupted, true);
  assert.equal(view.latestWritebacks[0].recoveryRequired, true);
  assert.equal(read(file), 'edited by user');
  write(file, 'after');
  const undo = { kind: 'folder', workRef, receiptId: id };
  f.store.db.exec('CREATE TRIGGER no_undo BEFORE UPDATE ON workspace_changes BEGIN SELECT RAISE(IGNORE); END');
  const first = await f.request('undo', undo, { status: 409 });
  assert.equal(first.interrupted, true);
  assert.equal(first.recoveryRequired, true);
  assert.equal(first.warning, first.error);
  assert.equal(read(file), 'before');
  const pending = pendingRecovery(f.store, 'undo', 'reversed');
  assert.equal(pending.plan.receiptId, id);
  const waitingForUndo = await history();
  assert.equal(waitingForUndo.latestWritebacks[0].canUndo, false);
  const [pendingUndo] = waitingForUndo.interrupted;
  assert.equal(pendingUndo.id, pending.id);
  assert.equal(pendingUndo.revName, input.revName);
  assert.equal(pendingUndo.receiptId, id);
  f.store.db.exec('DROP TRIGGER no_undo');
  await f.reopen();
  assert.equal((await history()).latestWritebacks[0].undone, true);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM workspace_operations').all(), []);
  await f.request('undo', undo, { status: 409 });
});

for (const reopen of [false, true]) {
  test('the first undo response reports interruption if recording it also fails, with retry ' +
      (reopen ? 'after reopening the same profile' : 'on the same connection'), async t => {
    const f = await fixture(t);
    const { input, file } = await publishedFolder(f);
    const { receipt } = await f.request('writeback', input);
    const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
    const { db } = f.store;
    db.exec('CREATE TRIGGER no_undo BEFORE UPDATE ON workspace_changes BEGIN SELECT RAISE(IGNORE); END');
    db.exec("CREATE TRIGGER no_archive BEFORE INSERT ON interrupted_operations BEGIN SELECT RAISE(ABORT,'archive failed'); END");
    const first = await f.request('undo', undo, { status: 409 });
    assert.equal(first.interrupted, true);
    assert.equal(first.recoveryRequired, true);
    assert.equal(first.warning, first.error);
    assert.match(first.error, /未能保存/);
    assert.doesNotMatch(JSON.stringify(first), /archive failed|SQLITE/);
    assert.equal(read(file), 'before');
    const retained = db.prepare("SELECT id,expected FROM hub_operations JOIN workspace_operations USING(id) WHERE kind='undo'").get();
    const plan = JSON.parse(retained.expected);
    assert.equal(plan.receiptId, receipt.id);
    assertReversedPlan(plan);
    assert.equal(db.prepare('SELECT undoneAt FROM workspace_changes WHERE id=?').get(receipt.id).undoneAt, null);
    const refresh = async () => {
      const view = await f.request('revisions/' + input.workRef);
      assert.equal(view.interrupted?.length, 1);
      const [notice] = view.interrupted;
      assert.equal(notice.id, retained.id);
      assert.equal(notice.kind, 'undo');
      assert.equal(notice.revName, input.revName);
      assert.equal(notice.receiptId, receipt.id);
      assert.equal(notice.interrupted, true);
      assert.equal(notice.recoveryRequired, true);
      assert.ok(!('expected' in notice));
      assert.equal(view.latestWritebacks[0].canUndo, false);
      assert.equal(view.latestWritebacks[0].undone, undefined);
      assert.equal(f.store.db.prepare('SELECT expected FROM workspace_operations WHERE id=?').get(retained.id).expected,
        retained.expected);
    };
    await refresh();
    const notices = f.runtime.workspaces.unarchivedInterrupted;
    assert.equal(notices.get(retained.id).receiptId, receipt.id);
    if (reopen) await f.reopen();
    await refresh();
    assert.equal(f.runtime.workspaces.unarchivedInterrupted.has(retained.id), true);
    await assertUndoBlocked(t, f, undo);
    await assertApplyBlocked(t, f, 'writeback', input);
    assert.ok(f.store.getActiveBlockingWork().some(row => row.kind === 'undo'));
    f.store.db.exec('DROP TRIGGER no_archive; DROP TRIGGER no_undo');
    const view = await f.request('revisions/' + input.workRef);
    assert.equal(view.interrupted, undefined);
    assert.equal(notices.size, 0);
    assert.equal(f.runtime.workspaces.unarchivedInterrupted.size, 0);
    assert.equal(view.latestWritebacks[0].undone, true);
    assert.equal(view.latestWritebacks[0].canUndo, false);
    assert.deepEqual(f.store.getActiveBlockingWork(), []);
    assert.equal(read(file), 'before');
  });
}

// Blocking the parent keeps the failed writer alive without letting it
// retry while a separate Node process opens the same profile and hub.
function readHistoryInAnotherProcess(f, workRef) {
  const script = `
    import { createServer } from 'node:http';
    import { listen } from '../http.test-helpers.mjs';
    import { JarvisRuntime } from './runtime.mjs';
    import { createJarvisHandler } from './index.mjs';
    const [dataFile, workspace, dataRoot, workRef] = process.argv.slice(1);
    const browserPeer = { principal: { kind: 'owner' } };
    const ctx = { on: () => () => {}, get: () => undefined, webServer: {}, sessionPersistence: { flush: async () => {} },
      connection: { browserPeer, requestRejection: () => undefined, admit: () => ({ peer: browserPeer }) } };
    const runtime = new JarvisRuntime(ctx, { dataFile, workspace, workspaceHub: { dataRoot, tmutil: false } });
    const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'test-workspace' }));
    try {
      const client = await listen({ diagnostic() {} }, server);
      ctx.webServer.port = client.port;
      const response = await client.fetch('http://127.0.0.1:' + client.port +
        '/jarvis/api/workspace-hub/revisions/' + workRef, { method: 'GET' });
      process.stdout.write(JSON.stringify({ pid: process.pid, status: response.status,
        pending: runtime.workspaces.unarchivedInterrupted.size, view: await response.json() }));
    } finally {
      server.closeAllConnections();
      server.close();
      await runtime.close();
    }
  `;
  const { dataFile, workspace } = f.runtime.config;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script,
    dataFile, workspace, f.store.dataRoot, workRef], { cwd: new URL('.', import.meta.url), encoding: 'utf8', timeout: 30000 });
  const { pid, status, pending, view } = JSON.parse(output);
  assert.notEqual(pid, process.pid);
  assert.equal(status, 200, JSON.stringify(view));
  assert.equal(pending, 0);
  return view;
}

for (const [fault, scenario] of [
  ['confirmation', 'after both confirmation and archive fail'],
  ['notice', 'with only the reversed stage saved'],
  ['outcome', 'with only the reversing stage saved'],
]) {
  test('another process sees an unconfirmed reversal while the writer lives ' + scenario, async t => {
    const f = await fixture(t);
    const { input, file } = await publishedFolder(f);
    const { workRef, revName } = input;
    const { receipt } = await f.request('writeback', input);
    const { db } = f.store;
    db.exec("CREATE TRIGGER no_archive BEFORE INSERT ON interrupted_operations BEGIN SELECT RAISE(ABORT,'archive failed'); END");
    if (fault === 'outcome') db.exec(`CREATE TRIGGER no_outcome BEFORE UPDATE OF expected ON workspace_operations
      WHEN json_extract(OLD.expected,'$.stage')='reversing' BEGIN SELECT RAISE(ABORT,'outcome failed'); END`);
    else db.exec('CREATE TRIGGER no_undo BEFORE UPDATE OF undoneAt ON workspace_changes BEGIN SELECT RAISE(IGNORE); END');
    if (fault === 'notice') db.exec(`CREATE TRIGGER no_notice BEFORE UPDATE OF expected ON workspace_operations
      WHEN json_extract(NEW.expected,'$.interrupted')=1 BEGIN SELECT RAISE(ABORT,'notice failed'); END`);
    const undo = { kind: 'folder', workRef, receiptId: receipt.id };
    const refused = await f.request('undo', undo, { status: 409 });
    assert.equal(refused.interrupted, true);
    assert.equal(refused.recoveryRequired, true);
    assert.equal(read(file), 'before');
    const row = db.prepare("SELECT id,pid,expected FROM hub_operations JOIN workspace_operations USING(id) WHERE kind='undo'").get();
    assert.equal(row.pid, process.pid);
    assert.deepEqual(db.prepare('SELECT id FROM interrupted_operations').all(), []);
    const plan = JSON.parse(row.expected);
    assert.equal(plan.receiptId, receipt.id);
    assert.equal(plan.revName, revName);
    if (fault === 'outcome') {
      assert.equal(plan.stage, 'reversing');
      assert.equal(plan.receipt, undefined);
      assert.equal(plan.interrupted, undefined);
      assert.equal(plan.recoveryRequired, undefined);
      assert.equal(db.prepare('SELECT undoneAt FROM workspace_changes WHERE id=?').get(receipt.id).undoneAt, null);
    } else if (fault === 'notice') {
      assert.equal(plan.stage, 'reversed');
      assert.equal(plan.receipt.ok, true);
      assert.equal(plan.interrupted, undefined);
      assert.equal(plan.recoveryRequired, undefined);
    } else assertReversedPlan(plan);
    const view = readHistoryInAnotherProcess(f, workRef);
    assert.equal(view.interrupted?.length, 1);
    const [notice] = view.interrupted;
    assert.equal(notice.id, row.id);
    assert.equal(notice.kind, 'undo');
    assert.equal(notice.revName, revName);
    assert.equal(notice.receiptId, receipt.id);
    assert.equal(notice.interrupted, true);
    assert.equal(notice.recoveryRequired, true);
    assert.equal(view.latestWritebacks[0].canUndo, false);
    assert.equal(view.latestWritebacks[0].undone, undefined);
    assert.equal(db.prepare('SELECT expected FROM workspace_operations WHERE id=?').get(row.id).expected, row.expected);
    db.exec(`DROP TRIGGER no_archive; DROP TRIGGER IF EXISTS no_undo;
      DROP TRIGGER IF EXISTS no_notice; DROP TRIGGER IF EXISTS no_outcome;`);
    const resolved = await f.request('revisions/' + workRef);
    if (fault === 'outcome') {
      assert.equal(resolved.interrupted?.[0].id, row.id);
      assert.equal(resolved.latestWritebacks[0].canUndo, false);
      await assertUndoBlocked(t, f, undo);
    } else {
      assert.equal(resolved.interrupted, undefined);
      assert.equal(resolved.latestWritebacks[0].undone, true);
    }
    assert.equal(read(file), 'before');
  });
}

test('an active writer in another process is busy even before its recovery plan is available', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  f.store.db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)')
    .run('other-process', 'land', input.workRef.toUpperCase(), process.ppid, Date.now());
  const view = await f.request('revisions/' + input.workRef);
  assert.equal(view.interrupted, undefined);
  assert.equal(view.latestWritebacks[0].canUndo, true);
  const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
  const busy = await f.request('undo', undo, { status: 409 });
  assert.equal(busy.error, '这个任务正在修改文件，请等操作结束后再试。');
  assert.strictEqual(busy.interrupted, false);
  assert.strictEqual(busy.recoveryRequired, false);
  assert.equal(read(file), 'after');
});

test('unconfirmed writes disable undo by receipt, revision or whole task without changing saved receipts', async t => {
  const f = await fixture(t);
  const { input } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const { db } = f.store;
  const history = () => f.request('revisions/' + input.workRef);
  const id = 'pending', ref = input.workRef.toUpperCase();
  const start = db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)');
  start.run(id, 'writeback', ref, process.pid, Date.now());
  start.run('child', 'writeback', ref, process.pid, Date.now());
  start.run('unrelated', 'undo', 'JW-other', process.pid, Date.now());
  const save = db.prepare('INSERT OR REPLACE INTO workspace_operations VALUES (?,?)');
  for (const plan of [{}, { revName: 'r2', receiptId: receipt.id },
    { revName: input.revName, interrupted: false, recoveryRequired: false }]) {
    save.run(id, JSON.stringify(plan));
    const view = await history();
    assert.equal(view.interrupted, undefined);
    assert.equal(view.latestWritebacks[0].canUndo, true);
  }
  for (const [plan, allowed] of [
    [{ revName: 'r2', interrupted: true }, true],
    [{ revName: 'r2', receiptId: receipt.id, interrupted: true }, false],
    [{ revName: input.revName, recoveryRequired: true }, false],
    [{ recoveryRequired: true }, false],
  ]) {
    save.run(id, JSON.stringify(plan));
    const view = await history();
    assert.deepEqual(view.interrupted.map(item => item.id), [id]);
    assert.equal(view.latestWritebacks[0].canUndo, allowed);
  }
  db.exec("DELETE FROM hub_operations WHERE id IN ('pending','child','unrelated')");
  const notices = f.runtime.workspaces.unarchivedInterrupted;
  notices.set(id, { id, kind: 'undo', inspectedAt: Date.now(), workRef: ref, revName: null, receiptId: receipt.id });
  const memoryOnly = await history();
  assert.equal(memoryOnly.interrupted[0].receiptId, receipt.id);
  assert.equal(memoryOnly.interrupted[0].revName, input.revName);
  assert.equal(memoryOnly.latestWritebacks[0].canUndo, false);
  await assertUndoBlocked(t, f, { kind: 'folder', workRef: input.workRef, receiptId: receipt.id });
  await assertApplyBlocked(t, f, 'writeback', input);
  notices.delete(id);
  assert.deepEqual((await history()).latestWritebacks, [receipt]);
});

test('pending review blocks writeback of the same or an unknown version but permits a different version', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const review = f.store.db.prepare(`INSERT OR REPLACE INTO workspace_recovery VALUES
    ('review',?,'undo',?,'review',?)`);
  for (const expected of [{ revName: input.revName }, {}]) {
    review.run(input.workRef.toUpperCase(), Date.now(), JSON.stringify(expected));
    await assertApplyBlocked(t, f, 'writeback', input);
    assert.equal(read(file), 'before');
  }
  review.run(input.workRef, Date.now(), JSON.stringify({ revName: 'r2' }));
  assert.equal((await f.request('writeback', input)).written, true);
  assert.equal(read(file), 'after');
});

test('a review blocks only the affected receipt, version or whole task in both history and the undo API', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const { workRef, revName } = input;
  const undo = { kind: 'folder', workRef, receiptId: receipt.id };
  const review = f.store.db.prepare(`INSERT OR REPLACE INTO workspace_recovery VALUES
    ('review',?,'writeback',?,'review',?)`);
  const history = () => f.request('revisions/' + workRef);
  for (const expected of [{ receiptId: receipt.id, revName: 'r2' }, { revName }, {}]) {
    review.run(workRef.toUpperCase(), Date.now(), JSON.stringify(expected));
    assert.equal((await history()).latestWritebacks[0].canUndo, false);
    await assertUndoBlocked(t, f, undo);
    assert.equal(read(file), 'after');
  }
  review.run(workRef, Date.now(), JSON.stringify({ revName: 'r2' }));
  assert.equal((await history()).latestWritebacks[0].canUndo, true);
  assert.equal((await f.request('undo', undo)).undone, true);
  assert.equal(read(file), 'before');
});

for (const [reason, change] of [
  ['a missing file', path => rmSync(path)],
  ['a directory', path => { rmSync(path); mkdirSync(path); }],
  ['a symlink to the valid marker', path => {
    renameSync(path, path + '.saved');
    symlinkSync(path + '.saved', path, 'file');
  }],
  ['invalid JSON', path => write(path, '{')],
  ['a non-boolean success flag', { ok: 1 }],
  ['a missing restored list', { restored: undefined }],
  ['a missing conflicts list', { conflicts: undefined }],
  ['an unresolved conflict', { conflicts: ['note'] }],
  ['a different backup directory', { backupDir: 'elsewhere' }],
  ['a different original directory', { originalDir: 'elsewhere' }],
  ['a different revision', { revName: 'r2' }],
  ['an interruption warning', { interrupted: true }],
  ['a recovery warning', { recoveryRequired: true }],
]) {
  test('folder undo recovery requires review when undone.json has ' + reason, async t => {
    const f = await fixture(t);
    const { input, file } = await publishedFolder(f);
    const { receipt } = await f.request('writeback', input);
    const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
    f.store.db.exec('CREATE TRIGGER no_undo BEFORE UPDATE OF undoneAt ON workspace_changes BEGIN SELECT RAISE(IGNORE); END');
    const refused = await f.request('undo', undo, { status: 409 });
    assert.equal(refused.interrupted, true);
    const { id } = pendingRecovery(f.store, 'undo', 'reversed');
    const path = join(receipt.backupDir, 'undone.json');
    const marker = JSON.parse(read(path));
    assert.equal(marker.backupDir, receipt.backupDir);
    assert.equal(marker.originalDir, dirname(file));
    assert.equal(marker.revName, input.revName);
    if (typeof change === 'function') change(path);
    else write(path, JSON.stringify({ ...marker, ...change }));
    f.store.db.exec('DROP TRIGGER no_undo');
    await f.reopen();
    const view = await f.request('revisions/' + input.workRef);
    assert.equal(f.store.db.prepare('SELECT outcome FROM workspace_recovery WHERE id=?').get(id).outcome, 'review');
    assert.equal(view.interrupted?.[0].receiptId, receipt.id);
    assert.equal(view.interrupted[0].recoveryRequired, true);
    assert.equal(view.latestWritebacks[0].undoneAt, undefined);
    assert.equal(view.latestWritebacks[0].canUndo, false);
    await assertUndoBlocked(t, f, undo);
    assert.equal(read(file), 'before');
  });
}

test('top-level and nested warnings prevent an undo from being inferred from the on-disk result alone', async t => {
  const f = await fixture(t);
  const { input } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
  await f.request('undo', undo);
  f.store.db.prepare('UPDATE workspace_changes SET undoneAt=NULL WHERE id=?').run(receipt.id);
  let pid;
  for (const flag of ['interrupted', 'recoveryRequired']) {
    for (const nested of [true, false]) {
      const warning = { [flag]: true };
      const expected = { ...undo, ...(nested ? { receipt: warning } : warning) };
      pid = interrupted(f.store, 'undo', input.workRef, flag + '-' + nested, expected, pid);
    }
  }
  await f.reopen();
  const view = await f.request('revisions/' + input.workRef);
  assert.equal(view.interrupted.length, 4);
  assert.ok(view.interrupted.every(row => row.receiptId === receipt.id && row.revName === input.revName));
  assert.equal(view.latestWritebacks[0].undoneAt, undefined);
  assert.equal(view.latestWritebacks[0].canUndo, false);
  await assertUndoBlocked(t, f, undo);
});

test('a failed archive from an earlier process using the same PID stays visible after reopening', async t => {
  const f = await fixture(t);
  const { input, file } = await publishedFolder(f);
  const { receipt } = await f.request('writeback', input);
  const { db } = f.store;
  const { ownerStartedAt } = db.prepare('SELECT ownerStartedAt FROM process_owners WHERE pid=?').get(process.pid);
  db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)')
    .run('old-undo', 'undo', input.workRef, process.pid, ownerStartedAt - 1);
  db.prepare('INSERT INTO workspace_operations VALUES (?,?)').run('old-undo',
    JSON.stringify({ receiptId: receipt.id, revName: input.revName, stage: 'reversing' }));
  db.exec("CREATE TRIGGER no_archive BEFORE INSERT ON interrupted_operations BEGIN SELECT RAISE(ABORT,'archive failed'); END");
  await f.reopen();
  const view = await f.request('revisions/' + input.workRef);
  assert.equal(view.interrupted?.[0].id, 'old-undo');
  assert.equal(view.latestWritebacks[0].canUndo, false);
  await assertApplyBlocked(t, f, 'writeback', input);
  assert.equal(read(file), 'after');
  f.store.db.exec('DROP TRIGGER no_archive');
  const reviewed = await f.request('revisions/' + input.workRef);
  assert.equal(reviewed.interrupted[0].id, 'old-undo');
  assert.deepEqual(f.store.getActiveBlockingWork(), []);
});

for (const failure of ['IGNORE', "ABORT,'archive unavailable'"]) {
  test('startup retains a dead writer and its recovery plan when SQLite rejects the archive with ' + failure, async t => {
    const f = await fixture(t);
    const { input, file } = await publishedFolder(f);
    const { receipt } = await f.request('writeback', input);
    const undo = { kind: 'folder', workRef: input.workRef, receiptId: receipt.id };
    await f.request('undo', undo);
    assert.equal(read(file), 'before');
    const { db } = f.store;
    db.prepare('UPDATE workspace_changes SET undoneAt=NULL WHERE id=?').run(receipt.id);
    const expected = { ...undo, revName: input.revName };
    interrupted(f.store, 'undo', input.workRef, 'dead-undo', expected);
    db.exec('CREATE TRIGGER no_archive BEFORE INSERT ON interrupted_operations BEGIN SELECT RAISE(' + failure + '); END');
    await f.reopen();
    const history = () => f.request('revisions/' + input.workRef);
    const waiting = await history();
    assert.equal(waiting.interrupted?.length, 1);
    assert.equal(waiting.interrupted[0].receiptId, receipt.id);
    assert.equal(waiting.interrupted[0].revName, input.revName);
    assert.equal(waiting.latestWritebacks[0].canUndo, false);
    assert.equal(f.store.db.prepare(`SELECT expected FROM hub_operations JOIN workspace_operations USING(id)
      WHERE id='dead-undo'`).get().expected, JSON.stringify(expected));
    f.store.db.exec('DROP TRIGGER no_archive');
    const confirmed = await history();
    assert.equal(confirmed.interrupted, undefined);
    assert.equal(confirmed.latestWritebacks[0].undone, true);
    assert.deepEqual(f.store.getActiveBlockingWork(), []);
    assert.equal(read(file), 'before');
  });
}

test('a failed Git delivery commit and failed compensation retain the exact patch for a checked undo', async t => {
  const f = await fixture(t);
  const { workRef, revName, ide } = await publishedGit(f);
  const file = join(ide, 'file.txt');
  f.store.db.exec(`CREATE TRIGGER reject_delivery BEFORE INSERT ON workspace_changes
    BEGIN SELECT RAISE(ABORT,'delivery unavailable'); END`);
  const ops = f.runtime.workspaces, real = ops.api;
  ops.api = { ...real, undoLanding: async (...args) => {
    write(file, 'newer\n');
    return real.undoLanding(...args);
  } };
  const first = await f.request('land', { workRef, revName, mode: 'patch' }, { status: 409 });
  assert.equal(first.interrupted, true);
  assert.equal(first.recoveryRequired, true);
  const { id, plan } = pendingRecovery(f.store, 'land');
  assert.ok(plan.receipt.patchDigest);
  assert.equal(read(file), 'newer\n');
  assert.deepEqual(f.store.getActiveBlockingWork(), []);
  assert.equal(pendingRecovery(f.store, 'land').id, id);
  f.store.db.exec('DROP TRIGGER reject_delivery');
  await f.reopen();
  const { latestLandings } = await f.request('revisions/' + workRef);
  assert.equal(latestLandings[0].id, id);
  assert.equal(latestLandings[0].patchDigest, plan.receipt.patchDigest);
  assert.equal(latestLandings[0].recoveryRequired, true);
  const undo = { kind: 'git', workRef, receiptId: id };
  assert.deepEqual((await retryableUndoConflict(f, undo)).conflicts, ['file.txt']);
  assert.equal(read(file), 'newer\n');
  write(file, 'after\n');
  await f.request('undo', undo);
  assert.equal(read(file), 'before\n');
  assert.equal((await f.request('revisions/' + workRef)).interrupted, undefined);
});

async function waitForBlocker(f, kind) {
  const service = new SelfUpdateService({ runtime: f.runtime });
  for (let i = 0; i < 150; i++) {
    if (f.store.getActiveBlockingWork().some(item => item.kind === kind)) {
      const busy = await service.inspectBusyWork();
      assert.equal(busy.hasBlockingWork, true);
      assert.match(busy.summary, /工作目录/);
      return;
    }
    await delay(10);
  }
  assert.fail('没有看到正在进行的操作 ' + kind);
}

for (const mode of ['small-snapshot', 'sparse-overlay']) {
  test(mode + ' uses the published files, preserves user changes and reverses additions, deletions and conflict copies', async t => {
    const f = await fixture(t);
    const workRef = 'JW-docs', alias = 'main', originalDir = join(f.root, 'original');
    const taskDir = join(f.store.dataRoot, 'tasks', workRef);
    const file = name => join(originalDir, name);
    for (const name of ['old.txt', 'note.txt', 'mine.txt', 'unchanged.txt']) write(file(name), 'first');
    f.store.mountAdHoc(workRef, { alias, kind: 'folder', localPath: originalDir, writePolicy: mode });
    const { overlayDir } = await prepareFolderOverlay({ originalDir, taskDir, alias, mode });
    write(join(overlayDir, 'note.txt'), 'published');
    write(join(overlayDir, 'mine.txt'), 'new text');
    write(join(overlayDir, 'added', 'photo.png'), Buffer.from([0, 1, 2, 3]));
    if (mode === 'small-snapshot') rmSync(join(overlayDir, 'old.txt'));
    await f.store.publishRevision({ kind: 'directory', sourcePath: overlayDir, workRef,
      tombstones: mode === 'sparse-overlay' ? ['old.txt'] : [] });
    const [revision] = (await f.request('revisions/' + workRef)).revisions;
    assert.deepEqual(revision.changedFiles, ['added/photo.png', 'mine.txt', 'note.txt', 'old.txt']);
    assert.equal(revision.changedFileCount, 4);
    assert.match(revision.summary, /4/);
    assert.equal(revision.alias, 'main');
    assert.equal(revision.projectId, null);
    write(join(overlayDir, 'note.txt'), 'unpublished');
    write(file('mine.txt'), 'my version');
    const action = { workRef, revName: 'r1', alias };
    await f.request('writeback', { ...action, alias: 'elsewhere' }, { status: 409 });
    await f.request('writeback', { ...action, alias: '../original' }, { status: 400 });
    let request;
    await withFileLock(file('.sj-writeback.lock'), async () => {
      request = f.request('writeback', action);
      await waitForBlocker(f, 'writeback');
      await f.request('writeback', action, { status: 409 });
    });
    const { written, receipt } = await request;
    assert.equal(written, true);
    assert.equal(receipt.canUndo, true);
    assert.equal(receipt.conflicts.length, 1);
    assert.equal(receipt.conflicts[0].path, 'mine.txt');
    assert.equal(read(file(receipt.conflicts[0].savedAs)), 'new text');
    assert.equal(read(file('mine.txt')), 'my version');
    assert.equal(read(file('note.txt')), 'published');
    assert.equal(read(file('unchanged.txt')), 'first');
    assert.equal(read(join(receipt.backupDir, 'originals', 'note.txt')), 'first');
    assert.equal(read(join(receipt.backupDir, 'trash', 'old.txt')), 'first');
    assert.equal(existsSync(file('old.txt')), false);
    await f.reopen();
    assert.deepEqual((await f.request('revisions/' + workRef)).latestWritebacks, [receipt]);
    const undo = { kind: 'folder', receiptId: receipt.id, workRef };
    write(file('note.txt'), 'my newer version');
    const conflict = await retryableUndoConflict(f, undo);
    assert.equal(conflict.conflicts[0].path, 'note.txt');
    assert.equal(existsSync(file('old.txt')), false);
    write(file('note.txt'), 'published');
    assert.equal((await f.request('undo', undo)).undone, true);
    assert.equal(read(file('note.txt')), 'first');
    assert.equal(read(file('old.txt')), 'first');
    assert.equal(read(file('mine.txt')), 'my version');
    assert.equal(existsSync(file(receipt.conflicts[0].savedAs)), false);
    assert.equal(existsSync(file('added')), false);
    assert.equal((await f.request('revisions/' + workRef)).latestWritebacks[0].undone, true);
    assert.equal((await f.request('revisions/' + workRef)).latestWritebacks[0].canUndo, false);

    // A documentation-only directory must never become a replacement of the original.
    const unrelated = join(f.root, 'reports');
    write(join(unrelated, 'summary.txt'), 'report');
    await f.store.publishRevision({ kind: 'directory', sourcePath: unrelated, workRef });
    await f.request('writeback', { ...action, revName: 'r2' }, { status: 409 });
    assert.equal(read(file('old.txt')), 'first');
  });
}

test('cleanup previews and moves only inactive selected tickets, preserves all other files and respects the batch limit', async t => {
  const tasks = { detailByRef: ref => ({ status: ref === 'JW-pending' ? 'waiting' : 'completed' }) };
  const f = await fixture(t, { services: { tasks } });
  const path = rel => join(f.legacyDir, rel);
  for (const rel of ['alpha/JW-pending', 'alpha/JW-worker', 'alpha/JW-free', 'beta/JW-free', 'alpha/credentials', 'alpha/.dsh'])
    write(path(rel + '/data'), 'abcd');
  symlinkSync(path('alpha/credentials'), path('alpha/JW-link'), 'dir');
  const token = f.store.registerRuntimeRun({ workRef: 'JW-worker', pid: process.pid });
  const inspect = await f.request('legacy-workspaces');
  assert.equal(inspect.reclaimableBytes, 8);
  assert.deepEqual(inspect.organizations.map(({ id, bytes, count }) => ({ id, bytes, count })).sort((a, b) => a.id.localeCompare(b.id)),
    [{ id: 'alpha', bytes: 4, count: 1 }, { id: 'beta', bytes: 4, count: 1 }]);
  assert.equal((await f.request('status')).legacySummary.reclaimableBytes, 8);
  const preview = await f.request('cleanup-legacy', { organizationIds: ['alpha'], dryRun: true });
  assert.deepEqual(preview.removedDirs, []);
  assert.equal(preview.reclaimableBytes, 4);
  assert.ok(existsSync(path('alpha/JW-free')));
  const result = await f.request('cleanup-legacy', { organizationIds: ['alpha'], dryRun: false });
  assert.equal(result.cleaned, true);
  assert.deepEqual(result.removedDirs, [join('alpha', 'JW-free')]);
  assert.equal(existsSync(path('alpha/JW-free')), false);
  assert.equal(read(join(f.store.db.prepare('SELECT trashPath FROM trash_queue').get().trashPath, 'data')), 'abcd');
  for (const rel of ['alpha/JW-pending', 'alpha/JW-worker', 'beta/JW-free', 'alpha/credentials', 'alpha/.dsh', 'alpha/JW-link'])
    assert.equal(read(path(rel + '/data')), 'abcd');
  f.store.finishRuntimeRun(token);
  for (let i = 0; i < 12; i++) write(path('beta/JW-' + i + '/data'), 'x');
  const batch = await f.request('cleanup-legacy', { organizationIds: ['beta'], dryRun: false });
  assert.equal(batch.removedDirs.length, 10);
  assert.equal((await f.request('cleanup-legacy', { organizationIds: ['beta'], dryRun: false })).removedDirs.length, 3);
  assert.equal(read(path('alpha/JW-worker/data')), 'abcd');
});

test('legacy cleanup checks stored tickets and downloads, then resumes expiry after a restart', async t => {
  const system = { nodes: [{ id: 'alpha', name: '研发' }] };
  const f = await fixture(t, { services: { system } });
  system.rootDir = dirname(f.legacyDir);
  const state = join(system.rootDir, 'instances', 'alpha', 'state');
  mkdirSync(state, { recursive: true });
  const org = join(f.legacyDir, 'alpha');
  const tasks = {};
  const db = new DatabaseSync(join(state, 'orchestrator.sqlite'));
  try {
    db.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
    for (const id of ['finished', 'active', 'publishing', 'download', 'hashed']) {
      const hash = createHash('sha256').update(id).digest('hex').slice(0, 32);
      const workspace = id === 'hashed' ? join(org, 'tasks', hash) : join(org, 'check-' + id);
      write(join(workspace, 'output'), id);
      tasks[id] = { workspace, artifacts: id === 'download' ? [{ name: 'output' }] : [] };
      db.prepare('INSERT INTO ticket VALUES (?,?)').run(id, JSON.stringify({
        ...(id !== 'hashed' && { execution: { directory: workspace } }),
        ...(id !== 'active' && { ended: { outcome: 'completed' } }),
      }));
    }
    db.prepare('INSERT INTO kv VALUES (?,?)').run('process-task-files:publish:publishing', '{}');
  } finally { db.close(); }
  write(join(state, 'task-files.json'), JSON.stringify({ tasks }));
  const report = await f.request('legacy-workspaces');
  assert.equal(report.organizations[0].name, '研发');
  assert.equal(report.reclaimableBytes, 'finishedhashed'.length);
  const result = await f.request('cleanup-legacy', { dryRun: false });
  assert.equal(result.reclaimedBytes, report.reclaimableBytes);
  assert.equal(result.removedDirs.length, 2);
  for (const id of ['active', 'publishing', 'download']) assert.equal(read(join(tasks[id].workspace, 'output')), id);
  const queued = f.store.db.prepare('SELECT * FROM trash_queue WHERE originalPath=?');
  const first = queued.get(tasks.finished.workspace), second = queued.get(tasks.hashed.workspace);
  assert.equal(first.deleteAfter - first.movedAt, 24 * 60 * 60 * 1000);
  assert.equal(read(join(first.trashPath, 'output')), 'finished');
  // Advance only one deadline, leaving the other directory under protection.
  f.store.db.prepare('UPDATE trash_queue SET deleteAfter=? WHERE id=?').run(Date.now() - 1, first.id);
  const gc = t.mock.method(SharedTaskStore.prototype, 'runWatermarkGc');
  await f.reopen();
  for (let count = 0; count < 200 && !gc.mock.callCount(); count++) await delay(10);
  assert.equal(gc.mock.callCount(), 1);
  const expiry = await gc.mock.calls[0].result;
  const pending = f.store.db.prepare('SELECT id FROM trash_queue ORDER BY id').all().map(row => row.id);
  if (process.platform === 'win32') {
    assert.deepEqual(expiry.skipped, [first.id]);
    assert.deepEqual(expiry.deleted, []);
    assert.deepEqual(pending, [first.id, second.id].sort());
    assert.equal(read(join(first.trashPath, 'output')), 'finished');
  } else {
    assert.deepEqual(expiry.deleted, [first.id]);
    assert.deepEqual(pending, [second.id]);
    assert.equal(existsSync(first.trashPath), false);
  }
  assert.equal(read(join(second.trashPath, 'output')), 'hashed');
});

test('upgrades wait for real leases and unfinished runs, including immediate updates, and prevent new writes while draining', async t => {
  let tx, probe;
  const storeApi = {
    detectRunningRelease: () => ({ releaseId: 'old' }), readSelfUpdateState: () => ({ transaction: tx }),
    readSelfUpdateSummary: () => ({ activePhase: tx?.phase }), writeDrainProbe: (_home, value) => { probe = value; },
    createTransaction: (_home, options) => (tx = { id: 'tx', phase: 'queued', ...options }),
    cancelTransaction: () => { tx = null; }, spawnUpdateWorker: () => {}, clearDrainProbe: () => {},
  };
  const service = new SelfUpdateService({ storeApi, homePath: 'unused', deferInspection: true });
  const f = await fixture(t, { services: { selfUpdate: service } });
  service.startInspection(undefined, new Date().toISOString(), f.runtime);
  t.after(() => service.close());
  const { slot, workRef } = await repository(f);
  const busy = await service.inspectBusyWork();
  assert.equal(busy.hasBlockingWork, true);
  assert.equal(busy.workspaceBlockingCount, 1);
  assert.match(busy.summary, /工作目录/);
  assert.equal((await f.request('status')).activeBlocking[0].kind, 'slot');
  assert.ok(!JSON.stringify(busy).includes(slot.leaseId));
  await assert.rejects(service.apply({ releaseId: 'next', mode: 'immediate', confirmBusy: true }), { code: 'SELF_UPDATE_WORKSPACE_BUSY' });
  await assert.rejects(service.apply({ releaseId: 'next', mode: 'immediate' }), { code: 'SELF_UPDATE_BUSY_CHANGED' });
  await service.apply({ releaseId: 'next', mode: 'drain' });
  assert.equal(probe.workspaceBlockingCount, 1);
  assert.equal(probe.hasBlockingWork, true);
  assert.throws(() => service.switchMode({ transactionId: tx.id, mode: 'immediate' }), { code: 'SELF_UPDATE_WORKSPACE_BUSY' });
  await f.request('preflight', {}, { status: 409 });
  await f.request('cleanup-legacy', { dryRun: false }, { status: 409 });
  await f.project({ action: 'update', revision: 1, id: 'alpha', assets: null }, { status: 409 });
  await f.runtime.warmSlotPool.releaseSlot(slot.leaseId);
  const run = f.store.registerRuntimeRun({ workRef, pid: process.pid });
  await service.probe(service.drain);
  assert.equal(probe.hasBlockingWork, true);
  assert.ok(!JSON.stringify(probe).includes(run));
  f.store.finishRuntimeRun(run);
  await service.probe(service.drain);
  assert.equal(probe.hasBlockingWork, false);
  tx.phase = 'verifying';
  await f.request('preflight', {}, { status: 503 });
  const unavailable = new SelfUpdateService({ workspaceHub: { getActiveBlockingWork() { throw Error(); } } });
  assert.equal((await unavailable.inspectBusyWork()).queryError, true);
  assert.equal((await unavailable.inspectBusyWork()).hasBlockingWork, true);
});

test('a shared state root keeps ordinary trash records while excluding the actual .trash queue', t => {
  const home = temporary(t);
  write(join(home, 'launch.json'), JSON.stringify({ profile: 'jarvis' }));
  const root = process.env.SUPERJARVIS_DATA_DIR = join(home, 'jarvis-state');
  write(join(root, 'trash', 'keep.json'), '{}');
  write(join(root, '.trash', 'gone.json'), '{}');
  const paths = createPrecisionBackup(home, 'shared').files.map(row => row.path);
  assert.ok(paths.includes('jarvis-state/trash/keep.json'));
  assert.ok(!paths.includes('jarvis-state/.trash/gone.json'));
});

test('cold backup verifies and restores the shared index, docs and media without copying or restoring caches', t => {
  const home = temporary(t);
  write(join(home, 'launch.json'), JSON.stringify({ profile: 'jarvis' }));
  const dataRoot = process.env.SUPERJARVIS_DATA_DIR = join(home, 'jarvis-state', 'shared');
  const store = new SharedTaskStore({ dataRoot, tmutil: false });
  store.saveProjectAssets({ projectKey: 'app', sources: [{ alias: 'main', kind: 'mcp' }] });
  store.close();
  const files = ['tasks/JW-test/docs/note.txt', 'tasks/JW-test/media/nested/photo.png'];
  const caches = ['pool/cached.sqlite', 'repos/index.json', 'deps/data.json', '.trash/data.sqlite'];
  for (const file of [...files, ...caches]) write(join(dataRoot, file), 'first');
  const manifest = createPrecisionBackup(home, 'one');
  const names = manifest.files.map(row => row.path);
  for (const name of ['hub.sqlite', ...files]) assert.ok(names.includes('jarvis-state/shared/' + name), name);
  for (const name of caches) assert.ok(!names.includes('jarvis-state/shared/' + name), name);
  verifyPrecisionBackup(home, 'one');
  for (const file of [...files, ...caches]) write(join(dataRoot, file), 'changed');
  const reopened = new SharedTaskStore({ dataRoot, tmutil: false });
  reopened.saveProjectAssets({ projectKey: 'app', sources: [] });
  reopened.close();
  restorePrecisionBackup(home, 'one');
  const restored = new SharedTaskStore({ dataRoot, tmutil: false });
  try { assert.equal(restored.getProjectAssets('app').sources[0].alias, 'main'); }
  finally { restored.close(); }
  for (const file of files) assert.equal(read(join(dataRoot, file)), 'first');
  for (const file of caches) assert.equal(read(join(dataRoot, file)), 'changed');
});

test('legacy inspection and cleanup keep bare repositories, their children and dangling Git markers', async t => {
  const f = await fixture(t);
  const path = rel => join(f.legacyDir, rel);
  const repos = ['JW-nested/vendor/mirror.git', 'JW-bare', 'team'];
  for (const rel of repos) {
    mkdirSync(path(rel), { recursive: true });
    await git(path(rel), 'init', '--bare', '-b', 'main');
  }
  write(path('team/JW-child/data'), 'inside');
  write(path('JW-marker/deep/data'), 'linked');
  symlinkSync(path('absent'), path('JW-marker/deep/.git'), 'file');
  write(path('JW-uncertain/data'), 'unreadable link');
  symlinkSync(path('absent'), path('JW-uncertain/vendor'), 'dir');
  write(path('JW-free/HEAD'), 'ordinary');
  const entries = f.store.inspectLegacyWorkspaces(f.legacyDir).entries;
  assert.deepEqual(entries.filter(e => e.gitProtected).map(e => e.workRef).sort(),
    ['JW-bare', 'JW-child', 'JW-marker', 'JW-nested', 'JW-uncertain']);
  assert.equal((await f.request('legacy-workspaces')).reclaimableBytes, 8);
  for (const dryRun of [true, false]) {
    const result = await f.request('cleanup-legacy', { dryRun });
    assert.deepEqual(result.candidates, ['JW-free']);
    assert.deepEqual(result.removedDirs, dryRun ? [] : ['JW-free']);
    assert.deepEqual(result.skippedDirs, []);
  }
  for (const rel of repos) assert.equal(await git(path(rel), 'rev-parse', '--is-bare-repository'), 'true');
  assert.equal(read(path('team/JW-child/data')), 'inside');
  assert.equal(read(path('JW-marker/deep/data')), 'linked');
  assert.equal(read(path('JW-uncertain/data')), 'unreadable link');
  assert.deepEqual(f.store.db.prepare('SELECT originalPath FROM trash_queue').all().map(row => row.originalPath),
    [path('JW-free')]);
});

test('legacy cleanup rechecks bare repositories before both moving and expiring old directories', async t => {
  const f = await fixture(t);
  const mirror = dir => {
    const bare = join(dir, 'vendor', 'mirror.git');
    for (const name of ['HEAD', 'config']) write(join(bare, name), '');
    for (const name of ['objects', 'refs']) mkdirSync(join(bare, name));
    return join(bare, 'HEAD');
  };
  const changing = join(f.legacyDir, 'JW-changing');
  for (const dir of [changing, join(f.legacyDir, 'JW-old')]) write(join(dir, 'file'), 'data');
  const cleanup = f.store.cleanupLegacyWorkspaces.bind(f.store);
  let inserted;
  f.store.cleanupLegacyWorkspaces = (dir, options) => {
    inserted = mirror(changing); // No byte count or directory identity change.
    return cleanup(dir, options);
  };
  const result = await f.request('cleanup-legacy', { dryRun: false });
  assert.deepEqual(result.removedDirs, ['JW-old']);
  assert.deepEqual(result.skippedDirs, ['JW-changing']);
  assert.ok(existsSync(inserted));
  const row = f.store.db.prepare('SELECT * FROM trash_queue').get();
  const oldMirror = mirror(row.trashPath);
  f.store.db.prepare('UPDATE trash_queue SET deleteAfter=? WHERE id=?').run(Date.now() - 1, row.id);
  const gc = await f.store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(gc.deleted, []);
  assert.deepEqual(gc.skipped, [row.id]);
  assert.ok(existsSync(oldMirror));
  assert.equal(f.store.db.prepare('SELECT id FROM trash_queue').get().id, row.id);
});

test('legacy cleanup protects Git repositories at any depth and counts only skipped tickets in the selected group', async t => {
  const tasks = { detailByRef: ref => ref.toUpperCase() === 'JW-UNKNOWN' ? null :
    ({ status: ref === 'JW-REVIEW' ? 'waiting' : 'completed' }) };
  const f = await fixture(t, { services: { tasks } });
  const path = rel => join(f.legacyDir, rel);
  const repos = ['JW-clone', 'JW-sub/repo', 'JW-deep/project/packages/client', 'team'];
  for (const rel of repos) {
    write(path(rel + '/file'), 'kept');
    await git(path(rel), 'init', '-b', 'main');
  }
  const protectedFiles = ['JW-worktree/.git', 'JW-linked/other/checkout/.git', 'team/JW-child/data',
    'credentials/key', '.dsh/config', 'alpha/JW-unselected/data', 'JW-unknown/data', 'jw-review/data', 'JW-running/data'];
  for (const file of protectedFiles) write(path(file), 'kept');
  symlinkSync(path('credentials'), path('JW-link'), 'dir');
  write(path('JW-expired/data'), 'old');
  const token = f.store.registerRuntimeRun({ workRef: 'JW-RUNNING', pid: process.pid });
  try {
    const report = await f.request('legacy-workspaces');
    const org = report.organizations.find(row => row.id === 'root');
    assert.equal(org.name, '集团中枢');
    assert.equal(org.reclaimableBytes, 3);
    assert.equal(org.count, 1);
    assert.equal(report.organizations.find(row => row.id === 'team').reclaimableBytes, 0);
    for (const dryRun of [true, false]) {
      const result = await f.request('cleanup-legacy', { organizationIds: ['root'], dryRun });
      assert.deepEqual(result.skippedDirs.sort(), ['JW-running', 'jw-review']);
      assert.deepEqual(result.candidates, ['JW-expired']);
      assert.deepEqual(result.removedDirs, dryRun ? [] : ['JW-expired']);
    }
    for (const rel of repos) assert.equal(await git(path(rel), 'rev-parse', '--is-inside-work-tree'), 'true');
    for (const file of protectedFiles) assert.equal(read(path(file)), 'kept');
    assert.deepEqual(f.store.db.prepare('SELECT originalPath FROM trash_queue').all().map(row => row.originalPath),
      [path('JW-expired')]);
  } finally { f.store.finishRuntimeRun(token); }
});

test('legacy cleanup rechecks a zero-byte Git marker before moving and counts tickets outside the batch', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 12; i++) write(join(f.legacyDir, 'JW-' + i, 'file'), 'old');
  const clean = f.store.cleanupLegacyWorkspaces.bind(f.store);
  let marker;
  f.store.cleanupLegacyWorkspaces = (dir, options) => {
    const operation = f.store.db.prepare(`SELECT pid, startedAt, expected FROM hub_operations
      JOIN workspace_operations USING (id) WHERE kind='cleanup-legacy'`).get();
    assert.equal(operation.pid, process.pid);
    assert.ok(operation.startedAt > 0);
    const { directories } = JSON.parse(operation.expected);
    assert.equal(directories.length, 10);
    assert.ok(directories.every(row => row.identity && row.path === row.workRef));
    const first = f.store.inspectLegacyWorkspaces(dir, options).entries[0].path;
    marker = join(first, 'deep', 'new', '.git');
    mkdirSync(marker, { recursive: true });
    return clean(dir, options);
  };
  const result = await f.request('cleanup-legacy', { dryRun: false });
  assert.equal(result.skippedDirs.length, 3);
  assert.equal(result.removedDirs.length, 9);
  assert.ok(existsSync(marker));
  assert.ok(result.skippedDirs.some(rel => marker === join(f.legacyDir, rel, 'deep', 'new', '.git')));
  assert.equal(new Set([...result.removedDirs, ...result.skippedDirs]).size, 12);
  assert.equal(f.store.db.prepare('SELECT count(*) AS count FROM workspace_operations').get().count, 0);
});

test('legacy cleanup reports a failed move without counting protected files or claiming space', async t => {
  const f = await fixture(t);
  write(join(f.legacyDir, 'JW-failed', 'doc'), 'original');
  write(join(f.legacyDir, 'credentials', 'key'), 'kept');
  // Simulate an unavailable destination on disk. The source must survive a failed rename.
  const trash = join(f.root, 'custom', '.trash');
  rmSync(trash, { recursive: true });
  write(trash, 'unavailable');
  const result = await f.request('cleanup-legacy', { dryRun: false });
  assert.deepEqual(result.skippedDirs, ['JW-failed']);
  assert.deepEqual(result.removedDirs, []);
  assert.equal(result.reclaimedBytes, 0);
  assert.equal(read(join(f.legacyDir, 'JW-failed', 'doc')), 'original');
  assert.equal(f.store.db.prepare('SELECT count(*) AS count FROM trash_queue').get().count, 0);
});

test('a backup from before shared storage preserves the entire nested hub on rollback', async t => {
  const { resolveRuntimePaths, sameRuntimePaths } = await import('./self-update.mjs');
  const home = join(temporary(t), 'home');
  const state = join(home, 'jarvis-state'), hub = join(state, 'shared');
  write(join(home, 'launch.json'), JSON.stringify({ profile: 'jarvis' }));
  write(join(state, 'settings.json'), '{"before":true}');
  // A previous profile scan could include files in the future hub directory.
  write(join(hub, 'settings.json'), '{}');
  const db = new DatabaseSync(join(hub, 'hub.sqlite'));
  try { db.exec('CREATE TABLE old(id INTEGER)'); } finally { db.close(); }
  const old = createPrecisionBackup(home, 'old', { fromReleaseId: 'previous' });
  assert.equal(Object.hasOwn(old.runtimePaths, 'workspaceHubDir'), false);
  assert.ok(old.files.some(entry => entry.path === 'jarvis-state/shared/hub.sqlite'));

  process.env.SUPERJARVIS_DATA_DIR = hub;
  const current = resolveRuntimePaths(home);
  assert.equal(current.workspaceHubDir, hub);
  const verified = verifyPrecisionBackup(home, 'old');
  assert.equal(verified.fromReleaseId, 'previous');
  assert.ok(sameRuntimePaths(verified.runtimePaths, current));
  assert.equal(sameRuntimePaths({ ...current, workspaceHubDir: join(home, 'other') }, current), false);
  const kept = ['hub.sqlite', 'hub.sqlite-wal', 'hub.sqlite-shm', 'hub.sqlite-journal', 'settings.json',
    'tasks/JW-new/docs/data.sqlite', 'tasks/JW-new/media/image.jpg', 'pool/cache.sqlite', '.trash/note.json'];
  for (const path of kept) write(join(hub, path), 'current ' + path);
  for (const options of [{ paths: current }, {}]) {
    write(join(state, 'settings.json'), '{}');
    write(join(state, 'new.sqlite'), 'new');
    restorePrecisionBackup(home, 'old', options);
    assert.equal(read(join(state, 'settings.json')), '{"before":true}');
    assert.equal(existsSync(join(state, 'new.sqlite')), false);
    for (const path of kept) assert.equal(read(join(hub, path)), 'current ' + path);
  }
});

test('legacy restore also preserves hub data when the profile and hub share a directory', t => {
  const home = join(temporary(t), 'home');
  const state = join(home, 'jarvis-state');
  write(join(home, 'launch.json'), '{}');
  write(join(state, 'settings.json'), '{"before":true}');
  const old = createPrecisionBackup(home, 'old');
  assert.equal(Object.hasOwn(old.runtimePaths, 'workspaceHubDir'), false);
  process.env.SUPERJARVIS_DATA_DIR = state;
  const store = new SharedTaskStore({ dataRoot: state, tmutil: false });
  try { store.saveProjectAssets({ projectKey: 'current', sources: [{ alias: 'main', kind: 'mcp' }] }); }
  finally { store.close(); }
  write(join(state, 'settings.json'), '{}');
  const doc = join(state, 'tasks/JW-new/docs/current.sqlite');
  write(doc, 'current');
  restorePrecisionBackup(home, 'old');
  assert.equal(read(join(state, 'settings.json')), '{"before":true}');
  assert.equal(read(doc), 'current');
  const reopened = new SharedTaskStore({ dataRoot: state, tmutil: false });
  try { assert.equal(reopened.getProjectAssets('current').sources[0].alias, 'main'); }
  finally { reopened.close(); }
});

test('rollback keeps a hub configured only by the newer profile even after replacing that profile', async t => {
  const { resolveRuntimePaths, resolveSelfUpdatePaths, sameRuntimePaths } = await import('./self-update.mjs');
  const home = join(temporary(t), 'home');
  const stateDir = join(home, 'jarvis-state'), hub = join(stateDir, 'hub');
  const profile = join(home, 'profiles/jarvis/cordis.patch.yml');
  const configure = config => write(profile, JSON.stringify([{ id: 'jarvis', config: { stateDir, ...config } }]));
  configure({});
  createPrecisionBackup(home, 'old');
  configure({ workspaceHub: { dataRoot: hub } });
  const current = resolveRuntimePaths(home);
  assert.equal(current.workspaceHubDir, hub);
  const backup = verifyPrecisionBackup(home, 'old');
  assert.ok(sameRuntimePaths(backup.runtimePaths, current));
  const db = join(hub, 'hub.sqlite');
  write(db, 'current');
  restorePrecisionBackup(home, 'old');
  assert.equal(read(db), 'current');
  const restored = resolveRuntimePaths(home);
  assert.equal(restored.workspaceHubDir, undefined);
  assert.ok(sameRuntimePaths(restored, backup.runtimePaths));
  assert.equal(sameRuntimePaths(restored, current), false);
  // Reproduce an interruption after the profile replacement but before the
  // restore journal was removed. A retry must preserve the same directory.
  const { restoreJournalFile } = resolveSelfUpdatePaths(home);
  write(restoreJournalFile, JSON.stringify({ backupId: 'old', status: 'restoring', workspaceHubDir: hub }));
  restorePrecisionBackup(home, 'old');
  assert.equal(read(db), 'current');
  assert.equal(existsSync(restoreJournalFile), false);
});

test('legacy rollback protects both the environment hub and the active profile hub across a real retry', async t => {
  const { resolveRuntimePaths, resolveSelfUpdatePaths, sameRuntimePaths } = await import('./self-update.mjs');
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const home = join(temporary(t), 'home');
  const stateDir = join(home, 'jarvis-state');
  const fallback = join(stateDir, 'environment'), configured = join(stateDir, 'profile');
  const profile = join(home, 'profiles/jarvis/cordis.patch.yml');
  const configure = config => write(profile, JSON.stringify([{ id: 'jarvis', config: { stateDir, ...config } }]));
  configure({});
  write(join(configured, 'settings.json'), '{"before":true}');
  createPrecisionBackup(home, 'old');
  process.env.SUPERJARVIS_DATA_DIR = fallback;
  configure({ dataRoot: configured });
  write(join(configured, 'settings.json'), '{"keep":true}');
  write(join(configured, 'tasks', 'JW-one', 'docs', 'data.sqlite'), 'keep');
  const current = resolveRuntimePaths(home);
  const saved = verifyPrecisionBackup(home, 'old').runtimePaths;
  assert.ok(sameRuntimePaths(saved, current));
  assert.equal(current.workspaceHubDir, configured);
  for (const hub of [fallback, configured]) write(join(hub, 'hub.sqlite'), hub);
  const { restoreJournalFile } = resolveSelfUpdatePaths(home);
  const unlink = fs.unlinkSync;
  const mock = t.mock.method(fs, 'unlinkSync', file => {
    if (file === restoreJournalFile) throw new Error('interrupted before journal removal');
    return unlink(file);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => restorePrecisionBackup(home, 'old', { paths: current }), /interrupted before journal removal/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const restored = resolveRuntimePaths(home);
  assert.equal(restored.workspaceHubDir, fallback);
  assert.ok(sameRuntimePaths(restored, saved));
  assert.equal(sameRuntimePaths(restored, current), false);
  assert.deepEqual(new Set(JSON.parse(read(restoreJournalFile)).workspaceHubDirs), new Set([fallback, configured]));
  restorePrecisionBackup(home, 'old');
  // The previous restore replaced the newer profile and removed the journal.
  // Restoring the same backup again must still leave both hubs alone.
  assert.equal(existsSync(restoreJournalFile), false);
  restorePrecisionBackup(home, 'old');
  for (const hub of [fallback, configured]) assert.equal(read(join(hub, 'hub.sqlite')), hub);
  assert.equal(read(join(configured, 'settings.json')), '{"keep":true}');
  assert.equal(read(join(configured, 'tasks', 'JW-one', 'docs', 'data.sqlite')), 'keep');
});

test('normal and legacy restores keep external shared files byte-for-byte while restoring the profile database', async t => {
  const { resolveRuntimePaths } = await import('./self-update.mjs');
  const root = temporary(t), home = join(root, 'home'), stateDir = join(root, 'profile');
  const rootDir = join(root, 'organizations'), hub = join(stateDir, 'shared');
  const profile = join(home, 'profiles/jarvis/cordis.patch.yml');
  write(profile, JSON.stringify([{ id: 'jarvis', config: { stateDir, systemManagement: { rootDir } } }]));
  const profileDb = join(stateDir, 'profile.sqlite');
  const doc = join(hub, 'tasks', 'A', 'docs', 'data.sqlite');
  function save(file, value) {
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS settings (value TEXT); DELETE FROM settings');
      db.prepare('INSERT INTO settings VALUES (?)').run(value);
    } finally { db.close(); }
  }
  save(profileDb, 'legacy');
  save(doc, 'old file under future hub');
  const old = createPrecisionBackup(home, 'legacy');
  assert.ok(!Object.hasOwn(old.runtimePaths, 'workspaceHubDir'));
  assert.ok(old.files.some(row => row.path === '@external/state/shared/tasks/A/docs/data.sqlite'));

  process.env.SUPERJARVIS_DATA_DIR = hub;
  const protectedFiles = [join(hub, 'hub.sqlite'), join(hub, 'hub.sqlite-wal'), doc,
    join(rootDir, 'other', 'hub.sqlite'), join(rootDir, 'other', 'tasks', 'B', 'docs', 'files.sqlite')];
  for (const file of protectedFiles) write(file, Buffer.from([0, 1, 255]));
  save(profileDb, 'normal');
  const normal = createPrecisionBackup(home, 'normal');
  assert.deepEqual(normal.files.filter(row => row.path.startsWith('@external/')).map(row => row.path),
    ['@external/state/profile.sqlite']);
  for (const id of ['normal', 'legacy']) {
    verifyPrecisionBackup(home, id);
    save(profileDb, 'later');
    const stray = join(rootDir, 'stray.sqlite');
    write(stray, 'new');
    const bytes = protectedFiles.map((file, i) => {
      const value = Buffer.from([0, 0xff, i, id.length]);
      write(file, value);
      return value;
    });
    restorePrecisionBackup(home, id, { paths: resolveRuntimePaths(home) });
    const db = new DatabaseSync(profileDb, { readOnly: true });
    try { assert.equal(db.prepare('SELECT value FROM settings').get().value, id); }
    finally { db.close(); }
    assert.equal(existsSync(stray), false);
    protectedFiles.forEach((file, i) => assert.deepEqual(readFileSync(file), bytes[i], file));
  }
});

test('external hub exclusions survive an interrupted profile replacement without a shared index', async t => {
  const { resolveSelfUpdatePaths } = await import('./self-update.mjs');
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const root = temporary(t), home = join(root, 'home'), stateDir = join(root, 'profile');
  const rootDir = join(root, 'organizations'), hub = join(rootDir, 'archive');
  const profile = join(home, 'profiles/jarvis/cordis.patch.yml');
  const configure = options => write(profile, JSON.stringify([{ id: 'jarvis',
    config: { stateDir, systemManagement: { rootDir }, ...options } }]));
  configure({});
  createPrecisionBackup(home, 'legacy');
  configure({ workspaceHub: { dataRoot: hub } });
  const file = join(hub, 'tasks', 'A', 'docs', 'data.sqlite');
  write(file, 'keep');
  assert.ok(!createPrecisionBackup(home, 'current').files.some(row => row.path.includes('archive')));
  const { restoreJournalFile } = resolveSelfUpdatePaths(home);
  const unlink = fs.unlinkSync;
  const mock = t.mock.method(fs, 'unlinkSync', path => {
    if (path === restoreJournalFile) throw new Error('interrupted');
    return unlink(path);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => restorePrecisionBackup(home, 'legacy'), /interrupted/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(JSON.parse(read(restoreJournalFile)).workspaceHubDirs.includes(hub));
  restorePrecisionBackup(home, 'legacy');
  assert.equal(read(file), 'keep');
  assert.equal(existsSync(restoreJournalFile), false);
});

test('an external shared root keeps its own index and tasks without hiding profile settings', t => {
  const root = temporary(t), home = join(root, 'home'), stateDir = join(root, 'profile');
  process.env.SUPERJARVIS_DATA_DIR = stateDir;
  write(join(home, 'profiles/jarvis/cordis.patch.yml'), JSON.stringify([{ id: 'jarvis', config: { stateDir } }]));
  const files = ['hub.sqlite', 'hub.sqlite-wal', 'tasks/A/docs/data.sqlite', 'repos/cache.sqlite'];
  for (const name of files) write(join(stateDir, name), 'keep');
  write(join(stateDir, 'settings.json'), '{}');
  const backup = createPrecisionBackup(home, 'shared');
  assert.deepEqual(backup.files.filter(row => row.path.startsWith('@external/')).map(row => row.path),
    ['@external/state/settings.json']);
  write(join(stateDir, 'settings.json'), '{"changed":true}');
  restorePrecisionBackup(home, 'shared');
  assert.equal(read(join(stateDir, 'settings.json')), '{}');
  for (const name of files) assert.equal(read(join(stateDir, name)), 'keep');
});

test('an independently scanned system root cannot bypass an enclosing external hub', t => {
  const root = temporary(t), home = join(root, 'home'), stateDir = join(root, 'profile');
  const hub = join(stateDir, 'shared'), rootDir = join(hub, 'organizations');
  write(join(home, 'profiles/jarvis/cordis.patch.yml'), JSON.stringify([{ id: 'jarvis',
    config: { stateDir, systemManagement: { rootDir } } }]));
  const settings = join(rootDir, 'system-config.json'), database = join(rootDir, 'new.sqlite');
  write(settings, '{}');
  const legacy = createPrecisionBackup(home, 'legacy');
  assert.ok(legacy.files.some(row => row.path === '@external/system/system-config.json'));
  write(join(hub, 'hub.sqlite'), 'external');
  write(settings, '{"keep":true}');
  write(database, 'keep');
  const normal = createPrecisionBackup(home, 'normal');
  assert.ok(!normal.files.some(row => row.path.startsWith('@external/')));
  for (const id of ['legacy', 'normal']) {
    restorePrecisionBackup(home, id);
    assert.equal(read(settings), '{"keep":true}');
    assert.equal(read(database), 'keep');
  }
});
