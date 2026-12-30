import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SharedTaskStore, ExternalOperationLedger } from './workspace-hub/index.mjs';
import {
  WorkspaceReclaimer, reclaimLegacyWorkspaces, restoreReclaimedWorkspaces, verifyReclaimChecks, verifyRestoredWorkspaces,
  verifyWorkspaceRestorePlan,
} from './workspace-hub/workspace-reclaimer.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function put(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}
function git(cwd, ...args) {
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'protocol.file.allow=always', '-c', 'core.hooksPath=' + nullDevice, ...args],
  { cwd, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT,
    GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
}

function fixture(t, profile = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'v2-reclaim-')));
  const base = profile ? join(home, 'jarvis-state') : home;
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const stateDir = join(base, 'superjarvis'), dataRoot = join(base, 'hub');
  const instanceId = 'dev', ticketId = 'ticket-9234', workRef = 'JW-123456789abc', assignmentId = 'a-1';
  const dir = join(stateDir, 'instances', instanceId, 'state');
  const root = join(stateDir, 'custom-workspaces', instanceId), workspace = join(root, 'tasks', digest(ticketId).slice(0, 32));
  const path = join(workspace, 'duplicate'), mainRepo = join(base, 'main');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dir, { recursive: true });
  put(join(stateDir, 'system-config.json'), JSON.stringify({ version: 1, identities: { [instanceId]: root },
    nodes: [{ id: instanceId, workspace: root }] }));
  git(base, 'init', '-q', '-b', 'main', mainRepo);
  put(join(mainRepo, 'readme'), 'first version');
  put(join(mainRepo, '.gitignore'), '.env\nnode_modules/\n');
  git(mainRepo, 'add', '.');
  git(mainRepo, 'commit', '-qm', 'initial');
  git(workspace, 'clone', '-q', '--no-hardlinks', mainRepo, path);

  const hub = new SharedTaskStore({ dataRoot, tmutil: false });
  t.after(() => { if (hub.db.isOpen) hub.close(); });
  const { db } = hub;
  new ExternalOperationLedger(db);
  db.prepare('INSERT INTO ticket_workspaces(ticketDir,instanceId,ticketId,workRef) VALUES(?,?,?,?)')
    .run(workspace, instanceId, ticketId, workRef);
  const ticket = { id: ticketId, execution: { directory: workspace }, assignments: [{ id: assignmentId, state: 'ended' }],
    ended: { at: '2026-01-01T00:00:00Z', outcome: 'completed', by: 'executor' }, undelivered: [] };
  const core = new DatabaseSync(join(dir, 'orchestrator.sqlite'));
  t.after(() => { if (core.isOpen) core.close(); });
  core.exec('PRAGMA journal_mode=WAL; CREATE TABLE ticket(id TEXT PRIMARY KEY,value TEXT); CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)');
  const saveTicket = () => core.prepare('INSERT OR REPLACE INTO ticket VALUES(?,?)').run(ticket.id, JSON.stringify(ticket));
  saveTicket();
  const task = { workspace, artifacts: [], versions: [] };
  function saveTask() {
    put(join(dir, 'task-files.json'), JSON.stringify({ version: 1, tasks: { [ticketId]: task } }));
  }
  function snapshot(name, bytes) {
    const sha256 = digest(bytes);
    const target = join(dir, 'task-artifact-versions', digest(ticketId), digest(assignmentId), sha256, name);
    put(target, bytes);
    task.artifacts.push({ path: name });
    task.versions.push({ path: name, assignmentId, version: { path: name, sha256, size: Buffer.byteLength(bytes) } });
    saveTask();
    return target;
  }
  const saved = snapshot('report.txt', 'complete');
  const context = { db, dataRoot, stateDir, mainRepo, runId: 'migration-1' };
  const binding = { ticketId, instanceId, workRef };
  const api = new WorkspaceReclaimer(context);
  return { base, context, binding, path, task, dir, workspace, core, ticket, api, db, saveTicket, saveTask, snapshot, saved };
}

function failed(result) {
  assert.equal(result.checks.length, 11);
  assert.equal(result.ok, false);
  return result.checks.filter(check => !check.ok).map(check => check.id);
}
function pending(db, ref, state) {
  db.prepare(`INSERT INTO external_operations(operationId,idempotencyKey,kind,orgId,workRef,runId,assignmentId,repoId,
    targetRef,expectedBeforeJson,expectedAfterJson,authorityRevision,executionEpoch,state,issuedAt,submittedAt)
    VALUES(?,?,'git_push','dev',?,'run','a-1','repo','main','{}','{}',1,1,?,10,11)`).run(ref, ref, ref, state);
}

test('迁移只隔离已核实的副本，重试沿用原记录，撤销不覆盖新文件', async t => {
  const { context, db, path, api, saved } = fixture(t);
  const preview = await reclaimLegacyWorkspaces({ ...context, dryRun: true });
  assert.equal(preview.eligible.length, 1, JSON.stringify(preview));
  assert.equal(preview.eligible[0].checks.length, 11);
  assert.equal(db.prepare('SELECT count(*) n FROM trash_queue').get().n, 0);
  assert.ok(existsSync(path));
  const result = await reclaimLegacyWorkspaces(context);
  assert.equal(result.queued.length, 1, JSON.stringify(result));
  const [item] = result.queued;
  assert.equal(item.originalPath, path);
  assert.equal(existsSync(path), false);
  assert.equal(git(item.trashPath, 'rev-parse', 'HEAD'), git(context.mainRepo, 'rev-parse', 'HEAD'));
  assert.equal(readFileSync(saved, 'utf8'), 'complete');
  assert.equal((await reclaimLegacyWorkspaces(context)).queued[0].id, item.id);
  assert.equal(db.prepare('SELECT deleteAfter-movedAt duration FROM trash_queue').get().duration, 72 * 3600 * 1000);
  put(join(path, 'important'), 'user');
  await assert.rejects(api.undo(item.id));
  assert.equal(readFileSync(join(path, 'important'), 'utf8'), 'user');
  renameSync(path, join(dirname(path), 'user-copy'));
  assert.equal(await api.undo(item.id), path);
  assert.equal(readFileSync(join(path, 'readme'), 'utf8'), 'first version');
  assert.equal(existsSync(item.trashPath), false);
  assert.deepEqual(await restoreReclaimedWorkspaces({ ...context, expected: result.queued }), [path]);
  assert.deepEqual(verifyRestoredWorkspaces(context, result.queued), [path]);
  put(join(path, 'readme'), 'modified during restart');
  await assert.rejects(restoreReclaimedWorkspaces({ ...context, expected: result.queued }));
});

test('宽限期结束前不删除，过期后仍核对外部操作和文件内容，已恢复的任务不再删除', async t => {
  const { path, api, binding, db, context } = fixture(t);
  const result = await api.quarantine(path, binding);
  assert.ok(result.ok, JSON.stringify(result.checks));
  const { id, expiresAt, trashPath } = result;
  assert.deepEqual((await api.purgeExpiredTrashQueue(expiresAt - 1)).deleted, []);
  assert.ok(existsSync(trashPath));
  pending(db, binding.workRef, 'unknown');
  assert.equal((await api.purgeExpiredTrashQueue(expiresAt)).skipped[0].id, id);
  assert.ok(existsSync(trashPath));
  db.exec("UPDATE external_operations SET state='not_applied',observedAt=12");
  const report = await api.purgeExpiredTrashQueue(expiresAt);
  assert.deepEqual(report.deleted, [id]);
  assert.ok(report.releasedBytes > 0);
  assert.equal(existsSync(trashPath), false);
  assert.equal(db.prepare('SELECT count(*) n FROM trash_queue').get().n, 0);
  await assert.rejects(restoreReclaimedWorkspaces({ ...context, expected: [result] }));
});

async function mixedTrash({ path, workspace, context, api, binding }) {
  const other = join(workspace, 'second');
  git(workspace, 'clone', '-q', '--no-hardlinks', context.mainRepo, other);
  const expired = await api.quarantine(path, { ...binding, graceMs: 1 });
  const protectedItem = await api.quarantine(other, binding);
  assert.ok(expired.ok && protectedItem.ok, JSON.stringify([expired.checks, protectedItem.checks]));
  assert.ok(expired.expiresAt <= Date.now() && protectedItem.expiresAt > Date.now());
  return { expired, protectedItem };
}

test('恢复前先检查整批目录，任一原位置被占用时不移动其他副本', async t => {
  const data = fixture(t);
  const { expired, protectedItem } = await mixedTrash(data);
  const context = { ...data.context, expected: [expired, protectedItem] };
  assert.equal(verifyWorkspaceRestorePlan(context).length, 2);
  put(join(expired.originalPath, 'new-file'), 'new data');
  assert.throws(() => verifyWorkspaceRestorePlan(context));
  await assert.rejects(restoreReclaimedWorkspaces(context));
  assert.equal(readFileSync(join(expired.originalPath, 'new-file'), 'utf8'), 'new data');
  assert.ok(existsSync(expired.trashPath) && existsSync(protectedItem.trashPath));
  assert.equal(existsSync(protectedItem.originalPath), false);
  assert.equal(data.db.prepare("SELECT count(*) n FROM workspace_reclaims WHERE phase='quarantined'").get().n, 2);
});

test('回收站清理要核对当前用户并再次确认，只删除已过保护期且仍可清理的副本', async t => {
  const { JSDOM } = await import('jsdom');
  const { SystemControl } = await import('./process-runtime/control.mjs');
  let control, dom;
  t.after(async () => {
    dom?.window.close();
    await control?.close();
  });
  const data = fixture(t);
  const { expired, protectedItem } = await mixedTrash(data);
  const { context, api } = data;
  const rootDir = context.stateDir, file = join(rootDir, 'system-config.json');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  const model = { provider: 'controlled', model: 'test' };
  const identities = { ...original.identities, root: join(rootDir, 'workspaces', 'root') };
  put(file, JSON.stringify({ version: 1, revision: 1, identities, nodes: [
    { id: 'root', name: '集团', parent: null, kind: 'root', model, workspace: identities.root },
    { id: 'dev', name: '开发', parent: 'root', kind: 'instance', model, workspace: identities.dev },
  ] }));
  control = new SystemControl({}, { rootDir, defaultModel: model, managerOptions: { nativeFactory: () => null } });
  await control.initialization;
  control.manager.workspaceRuntime = { workspaceHub: context, openWorkspaceHub: () => context };
  const input = { purgeExpiredWorkspaceTrash: true, confirmedPurge: true };
  const owner = { requireOwner: async () => true };
  await assert.rejects(control.save(input), { status: 403 });
  await assert.rejects(control.save(input, { requireOwner: async () => false }), { status: 403 });
  control.manager.workspaceRuntime.isDraining = () => true;
  await assert.rejects(control.save(input, owner), { status: 409 });
  control.manager.workspaceRuntime.isDraining = () => false;
  let allowed = true;
  await assert.rejects(control.save(input, { requireOwner: async () => {
    const current = allowed;
    allowed = false;
    return current;
  } }), { status: 403 });
  for (const invalid of [{ purgeExpiredWorkspaceTrash: true }, { ...input, confirmedPurge: 1 },
    { ...input, now: protectedItem.expiresAt }, { ...input, path: protectedItem.trashPath }]) {
    await assert.rejects(control.save(invalid, owner), { status: 400 });
  }
  assert.ok(existsSync(expired.trashPath));

  dom = new JSDOM('<section id="projects-page"><main id="ph-root"></main></section>',
    { runScripts: 'outside-only', url: 'http://localhost/jarvis/#projects' });
  const w = dom.window, doc = w.document, writes = [], confirmations = [];
  let outcome;
  w.jarvisProjectsMatters = { getState: () => ({ projects: [], matters: [], trash: [], loaded: true }),
    getWorkspace: () => ({ projectEditor: () => null }) };
  w.confirm = message => { confirmations.push(message); return confirmations.length === 2; };
  w.jarvis = { api: (url, method, body) => {
    if (url === '/api/system?view=topology') return control.get({ view: 'topology' });
    writes.push([url, method, JSON.parse(JSON.stringify(body))]);
    return outcome = control.save(body, owner);
  } };
  w.eval(readFileSync(new URL('./public/project-hub.js', import.meta.url), 'utf8'));
  w.projectHubUI.enter('#projects');
  doc.getElementById('ph-trash-btn').click();
  await delay(0);
  const button = () => doc.getElementById('ph-purge-expired-workspace-trash');
  assert.equal(button().textContent, '清理已过保护期的旧目录');
  button().click();
  assert.match(confirmations[0], /无法还原/);
  assert.deepEqual(writes, []);
  assert.ok(existsSync(expired.trashPath));
  button().click();
  assert.equal(button().disabled, true);
  button().click();
  const report = await outcome;
  await delay(0);
  assert.deepEqual(writes, [['/api/system', 'PUT', input]]);
  assert.deepEqual(report.deleted, [expired.id]);
  assert.ok(report.releasedBytes > 0);
  assert.equal(button(), null);
  assert.equal(doc.querySelector('[data-restore-workspace]').dataset.restoreWorkspace, protectedItem.id);
  assert.equal(existsSync(expired.trashPath), false);
  assert.ok(existsSync(protectedItem.trashPath));
  assert.deepEqual(api.list().map(row => row.id), [protectedItem.id]);
});

test('命令行清理必须同时给出 --purge-expired 和 --confirm，保留保护期内的目录', async t => {
  const data = fixture(t, true);
  const { expired, protectedItem } = await mixedTrash(data);
  const run = (...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/migrate-v2-architecture.mjs', import.meta.url)),
    '--state-dir', data.base, '--data-root', data.context.dataRoot, '--purge-expired', ...args,
  ], { encoding: 'utf8', timeout: 30_000 });
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--confirm/);
  assert.equal(run('--confirm', '--rollback').status, 1);
  assert.ok(existsSync(expired.trashPath));
  const result = run('--confirm');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { deleted: [expired.id], skipped: [], releasedBytes: expired.bytes });
  assert.equal(existsSync(expired.trashPath), false);
  assert.ok(existsSync(protectedItem.trashPath));
  assert.deepEqual(data.api.list().map(row => row.id), [protectedItem.id]);
});

test('目录归属需要真实的配置和工单。主仓库、链接、共用目录和并列工作树不能回收', async t => {
  const { path, context, binding, api, workspace, db } = fixture(t);
  const options = { ...context, ...binding };
  const link = join(workspace, 'link');
  symlinkSync(path, link, 'dir');
  assert.ok(failed(verifyReclaimChecks(link, options)).includes('path'));
  assert.ok(failed(verifyReclaimChecks(context.mainRepo, options)).includes('path'));
  assert.ok(failed(verifyReclaimChecks(path, { ...options, mainRepo: path })).includes('path'));
  assert.ok(failed(verifyReclaimChecks(path, { ...options, bareHub: path })).includes('path'));
  assert.ok(failed(verifyReclaimChecks(path, { ...options, workRef: 'wrong' })).includes('path'));
  const linked = join(workspace, 'linked-checkout');
  git(path, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  db.prepare("INSERT INTO slot_checkpoints(projectKey,workRef,wipRef,initialSha,wipCommitSha) VALUES('repo',?,'ref','a','b')").run(binding.workRef);
  for (const candidate of [linked, path]) {
    const denied = failed(await api.quarantine(candidate, binding));
    assert.ok(denied.includes('ownership'));
    assert.ok(denied.includes('leases'));
    assert.ok(existsSync(candidate));
  }
  assert.equal(db.prepare('SELECT count(*) n FROM trash_queue').get().n, 0);
});

test('所有十一项均返回结果，拒绝未结束、未提交、未保存、未推送、临时改动、未完成的操作和损坏的成果', async t => {
  const { path, api, binding, ticket, db, saved, saveTicket } = fixture(t);
  git(path, 'checkout', '-qb', 'unsent');
  put(join(path, 'local.txt'), 'only copy');
  git(path, 'add', 'local.txt');
  git(path, 'commit', '-qm', 'private branch');
  git(path, 'checkout', '-q', 'main');
  put(join(path, 'readme'), 'save for later');
  git(path, 'stash', 'push', '-q');
  put(join(path, 'readme'), 'staged');
  git(path, 'add', 'readme');
  put(join(path, '.gitignore'), 'unstaged');
  put(join(path, '.env'), 'ignored user data');
  put(join(path, 'notes'), 'not committed');
  put(saved, 'broken!!');
  delete ticket.ended;
  saveTicket();
  pending(db, binding.workRef, 'submitted');
  db.prepare(`INSERT INTO slot_leases(slotId,projectKey,slotIndex,slotPath,leaseId,workRef,pid,expiresAt,status,lastUsedAt)
    VALUES('s1','repo',1,?,'lease',?,?,0,'leased',1)`).run(path, binding.workRef.toLowerCase(), process.pid);
  const blocked = await api.quarantine(path, binding);
  assert.deepEqual(failed(blocked), ['ticket', 'leases', 'changes', 'untracked', 'unpushed', 'stash', 'artifacts', 'operations']);
  assert.equal(readFileSync(join(path, 'notes'), 'utf8'), 'not committed');
  git(path, 'restore', '--staged', '--worktree', '.');
  git(path, 'update-index', '--assume-unchanged', 'readme');
  put(join(path, 'readme'), 'hidden by assume-unchanged');
  assert.ok(failed(api.verifyReclaimChecks(path, binding)).includes('changes'));
});

test('真实文件被打开时不能移动，检查并列分支中的子模块提交', t => {
  const { path, binding, api, base } = fixture(t);
  const sub = join(base, 'lib');
  git(base, 'init', '-q', '-b', 'main', sub);
  put(join(sub, 'file'), 'v1');
  git(sub, 'add', '.');
  git(sub, 'commit', '-qm', 'init');
  git(path, 'submodule', 'add', '-q', sub, 'lib');
  git(path, 'commit', '-qm', 'submodule');
  const nested = join(path, 'lib');
  git(nested, 'checkout', '-qb', 'unpublished');
  put(join(nested, 'file'), 'v2');
  git(nested, 'commit', '-qam', 'local version');
  git(nested, 'checkout', '-q', 'main');
  const fd = openSync(join(path, 'readme'), 'r');
  try {
    const errors = failed(api.verifyReclaimChecks(path, binding));
    assert.ok(errors.includes('leases'));
    assert.ok(errors.includes('submodules'));
  } finally { closeSync(fd); }
});

test('旧 .git.tar 必须有逐字节核对的独立成果副本，迁移中断后可恢复', async t => {
  const { path, workspace, context, binding, db, api, snapshot, core } = fixture(t);
  const archive = join(workspace, 'repo.git.tar');
  execFileSync('tar', ['-cf', archive, '-C', path, '.git'], { env: { ...process.env, LC_ALL: 'C' } });
  core.prepare("INSERT INTO kv VALUES(?,'{}')").run('process-task-files:publish:' + binding.ticketId);
  db.prepare("INSERT INTO hub_operations VALUES('id','publish',?,?,1)").run(binding.workRef, process.pid);
  assert.ok(failed(api.verifyReclaimChecks(archive, binding)).includes('artifacts'));
  core.exec('DELETE FROM kv');
  const missingSnapshot = failed(api.verifyReclaimChecks(archive, binding));
  assert.ok(missingSnapshot.includes('ownership') && missingSnapshot.includes('artifacts'));
  db.exec('DELETE FROM hub_operations');
  const copy = snapshot('repo.git.tar', readFileSync(archive));
  const result = await api.quarantine(archive, binding);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(existsSync(archive), false);
  db.exec("UPDATE workspace_reclaims SET phase='moving'");
  assert.deepEqual(await restoreReclaimedWorkspaces(context), [archive]);
  assert.deepEqual(readFileSync(archive), readFileSync(copy));
  assert.equal(existsSync(path), true);
});

test('宽限期里的新文件、同名目录替换和不属于本次迁移的记录不会被删除', async t => {
  const { context, api, db, path, binding } = fixture(t);
  const item = await api.quarantine(path, binding);
  assert.equal(item.ok, true);
  assert.deepEqual(await restoreReclaimedWorkspaces({ ...context, runId: 'other' }), []);
  put(join(item.trashPath, 'new-file'), 'after move');
  const result = await api.purgeExpiredTrashQueue(item.expiresAt);
  assert.deepEqual(result.deleted, []);
  assert.equal(result.skipped[0].id, item.id);
  assert.equal(readFileSync(join(item.trashPath, 'new-file'), 'utf8'), 'after move');
  renameSync(item.trashPath, item.trashPath + '.saved');
  put(join(item.trashPath, 'innocent'), 'another directory');
  await assert.rejects(api.restore(item.id));
  assert.equal(readFileSync(join(item.trashPath, 'innocent'), 'utf8'), 'another directory');
  assert.equal(db.prepare('SELECT count(*) n FROM trash_queue').get().n, 1);
});

test('试运行只打开隔离的数据库，映射不全时不读取现场或创建辅助文件', async t => {
  const { context, path, binding, db, core, ticket, dir, base, saveTicket } = fixture(t);
  const source = core.location(), gateway = join(dir, 'jarvis-gateway.sqlite');
  const orgFiles = new Map([[source, join(base, 'ticket-copy.sqlite')], [gateway, join(base, 'gateway-copy.sqlite')]]);
  await backup(core, orgFiles.get(source));
  delete ticket.ended;
  saveTicket();
  core.close();
  const live = new DatabaseSync(gateway);
  live.exec('PRAGMA journal_mode=WAL; CREATE TABLE work_links (work_ref TEXT, value TEXT)');
  live.prepare('INSERT INTO work_links VALUES (?,?)').run(binding.workRef, JSON.stringify({ ticketId: binding.ticketId }));
  await backup(live, orgFiles.get(gateway));
  live.exec("UPDATE work_links SET work_ref='wrong'");
  live.close();
  const before = readdirSync(dir);
  const result = await reclaimLegacyWorkspaces({ ...context, orgFiles, dryRun: true });
  assert.equal(result.eligible[0]?.path, path, JSON.stringify(result));
  orgFiles.delete(gateway);
  const incomplete = await reclaimLegacyWorkspaces({ ...context, orgFiles, dryRun: true });
  assert.ok(failed(incomplete.skipped[0]).includes('path'));
  assert.deepEqual(readdirSync(dir), before);
  assert.ok(existsSync(path));
  assert.equal(db.prepare('SELECT count(*) n FROM trash_queue').get().n, 0);
});

test('项目回收站只显示当前工作区的副本，一次点击按编号还原，不发送目录或绕过权限', async t => {
  const { JSDOM } = await import('jsdom');
  const { undoWorkspaceReclaim } = await import('./workspace-hub/workspace-reclaimer.mjs');
  const { context, path, api } = fixture(t);
  const { queued: [item] } = await reclaimLegacyWorkspaces(context);
  const control = { rootDir: context.stateDir, assertExecutionAllowed() {},
    manager: { workspaceRuntime: { openWorkspaceHub: () => context } } };
  const input = { restoreWorkspace: item.id };
  await assert.rejects(undoWorkspaceReclaim(control, input, {}), { status: 403 });
  await assert.rejects(undoWorkspaceReclaim(control, { ...input, path }, { requireOwner: () => true }), { status: 400 });
  const [publicItem] = api.list();
  assert.deepEqual(Object.keys(publicItem).sort(), ['bytes', 'expiresAt', 'id', 'kind', 'workRef']);
  assert.equal(existsSync(path), false);
  const dom = new JSDOM('<section id="projects-page"><main id="ph-root"></main></section>',
    { runScripts: 'outside-only', url: 'http://localhost/jarvis/#projects' });
  t.after(() => dom.window.close());
  const w = dom.window, doc = w.document, completed = Promise.withResolvers();
  w.jarvisProjectsMatters = { getState: () => ({ projects: [], matters: [], trash: [], loaded: true }),
    getWorkspace: () => ({ projectEditor: () => null }) };
  w.jarvis = { api: async (url, method, body) => {
    if (url === '/api/system?view=topology') return { workspaceTrash: api.list() };
    try {
      assert.equal(url, '/api/system');
      assert.equal(method, 'PUT');
      assert.deepEqual(JSON.parse(JSON.stringify(body)), input);
      const result = await undoWorkspaceReclaim(control, body, { requireOwner: () => true });
      completed.resolve(result);
      return result;
    } catch (error) { completed.reject(error); throw error; }
  } };
  w.eval(readFileSync(new URL('./public/project-hub.js', import.meta.url), 'utf8'));
  w.projectHubUI.enter('#projects');
  doc.getElementById('ph-trash-btn').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!doc.body.textContent.includes(context.stateDir));
  doc.querySelector('[data-restore-workspace]').click();
  assert.deepEqual(await completed.promise, { restoredWorkspace: item.id });
  assert.equal(existsSync(path), true);
  assert.deepEqual(api.list(), []);
});

test('迁移实际移动已核实的仓库副本，恢复备份时按同一批记录还原并核对内容', async t => {
  const { Store } = await import('./store.mjs');
  const { migrateV2 } = await import('../scripts/migrate-v2-architecture.mjs');
  const { base: stateDir, context: { dataRoot }, path, core, db, saved } = fixture(t, true);
  core.close();
  db.close();
  new Store(join(stateDir, 'jarvis-dsh.sqlite')).close();
  const result = await migrateV2({ stateDir, dataRoot });
  assert.equal(result.reclaim.queued.length, 1, JSON.stringify(result.reclaim.skipped));
  const [queued] = result.reclaim.queued;
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(join(queued.trashPath, 'readme'), 'utf8'), 'first version');
  const rollback = await migrateV2({ stateDir, dataRoot, rollback: true });
  assert.equal(rollback.phase, 'rolled_back');
  assert.equal(existsSync(queued.trashPath), false);
  assert.equal(readFileSync(join(path, 'readme'), 'utf8'), 'first version');
  assert.equal(readFileSync(saved, 'utf8'), 'complete');
});

test('R21-P1-3 Unicode and NFD workRef case-folding blocks reclaim across reservations and external operations', async t => {
  const data = fixture(t);
  const { db, context, binding, path, workspace, saveTask, core, ticket } = data;
  const hubPath = join(context.dataRoot, 'hub.sqlite');
  const checkBlocked = (expectedIds, ticketRef, label) => {
    const readOnlyHub = new DatabaseSync(hubPath, { readOnly: true });
    try {
      readOnlyHub.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
      const report = verifyReclaimChecks(path, { ...context, ...binding, workRef: ticketRef, db: readOnlyHub });
      assert.equal(report.ok, false, `${label} should be blocked`);
      const failedIds = failed(report);
      for (const id of expectedIds) {
        assert.equal(failedIds.includes(id), true, `expected failed check ${id} for ${label}, got ${JSON.stringify(failedIds)}`);
      }
      assert.deepEqual(failedIds, expectedIds, `only expected ${JSON.stringify(expectedIds)} to fail for ${label}`);
    } finally {
      readOnlyHub.close();
    }
  };
  for (const [ticketRef, activeRef] of [
    ['JW-café', 'JW-CAFÉ'],
    ['jw-cafe\u0301', 'JW-CAFÉ'],
    ['JW-straße', 'JW-STRASSE'],
  ]) {
    db.exec('DELETE FROM candidate_publication; DELETE FROM external_operations; DELETE FROM hub_operations; DELETE FROM runtime_runs; DELETE FROM slot_leases;');
    db.prepare('INSERT OR REPLACE INTO ticket_workspaces(ticketDir,instanceId,ticketId,workRef) VALUES(?,?,?,?)')
      .run(workspace, binding.instanceId, binding.ticketId, ticketRef);
    core.prepare('INSERT OR REPLACE INTO ticket VALUES(?,?)').run(ticket.id, JSON.stringify(ticket));
    saveTask();
    // 1. slot_leases active entry with different Unicode/NFD casing
    db.prepare("INSERT INTO slot_leases(slotId,projectKey,slotIndex,slotPath,lastUsedAt,status,workRef) VALUES('s-u','proj',1,?,10,'leased',?)")
      .run(join(context.dataRoot, 'pool', 's-u'), activeRef);
    checkBlocked(['leases'], ticketRef, `slot_leases ${ticketRef} vs ${activeRef}`);
    db.exec('DELETE FROM slot_leases');

    // 2. runtime_runs reservation with different Unicode/NFD casing
    db.prepare('INSERT INTO runtime_runs(runToken,workRef,slotId,pid,pgid,ports,startedAt) VALUES(?,?,NULL,99999,NULL,?,?)')
      .run('r-1-' + ticketRef, activeRef, '[]', Date.now());
    checkBlocked(['leases'], ticketRef, `runtime_runs ${ticketRef} vs ${activeRef}`);
    db.exec('DELETE FROM runtime_runs');

    // 3. hub_operations reservation with different Unicode/NFD casing
    db.prepare('INSERT INTO hub_operations(id,kind,workRef,pid,startedAt) VALUES(?,?,?,?,?)')
      .run('op-1-' + ticketRef, 'mount', activeRef, 99999, Date.now());
    checkBlocked(['leases'], ticketRef, `hub_operations ${ticketRef} vs ${activeRef}`);
    db.exec('DELETE FROM hub_operations');

    // 4. candidate_publication staged entry with different Unicode/NFD casing
    db.prepare(`INSERT INTO candidate_publication(candidateId,mountId,ticketDir,instanceId,ticketId,assignmentId,workRef,
      coordinates,checkpoints,revisions,state) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run('cand-' + ticketRef, 'm-' + ticketRef, workspace, binding.instanceId, binding.ticketId, 'a-1',
        activeRef, '[]', '[]', '[]', 'staged');
    checkBlocked(['leases'], ticketRef, `candidate_publication ${ticketRef} vs ${activeRef}`);
    db.exec('DELETE FROM candidate_publication');

    // 5. external_operations unresolved entry with different Unicode/NFD casing
    pending(db, activeRef, 'unknown');
    checkBlocked(['operations'], ticketRef, `external_operations ${ticketRef} vs ${activeRef}`);
    db.exec('DELETE FROM external_operations');

    // Clean state with the ticket's Unicode/NFD workRef should pass all 11 checks
    const clean = verifyReclaimChecks(path, { ...context, ...binding, db, workRef: ticketRef });
    assert.equal(clean.ok, true, `${ticketRef} clean check failed: ${JSON.stringify(clean.checks)}`);
  }
});
