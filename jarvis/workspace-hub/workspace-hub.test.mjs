import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { WorkspaceAllocator } from '../process-runtime/slot-workspace-mount.mjs';
import {
  SharedTaskStore, WarmSlotPool, allocateSlotRuntimeEnv, detectProjectSource, diffFolderRevision,
  ensureBareHub, getDiskFreeBytes, gitRun, inspectDirtyAndCommit, inspectGitWorktreeState, landRevision, normalizeNfcPath,
  pinRevisionRef, prepareFolderOverlay, resolveRipgrepBinary, searchProjectFiles, syncLocalRepo,
  syncRemoteRepo, undoLanding, undoWriteback, verifyUndoneMarker, withFileLock, writebackThreeWay,
} from './index.mjs';

const exec = promisify(execFile);
const entry = new URL('./index.mjs', import.meta.url).href;
const text = path => readFileSync(path, 'utf8');
const read = (dir, name = 'source.txt') => text(join(dir, name));
const put = (dir, name, value) => {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
};
const git = async (dir, ...args) => (await gitRun(dir, args)).trim();
const head = dir => git(dir, 'rev-parse', 'HEAD');
const ms = n => Number(n.toFixed(2));
const windows = process.platform === 'win32';
const posixPurge = { skip: windows && '该测试需要 POSIX 权限和 lsof，Windows 会保留到期目录' };

// Windows cannot prove that no process holds an open handle. Check the
// decision and the on-disk result even for completely unchanged directories.
function checkExpiry(check, gc, clean, retained = []) {
  const ids = items => items.map(item => item.id).sort();
  check.deepEqual([...gc.deleted].sort(), windows ? [] : ids(clean));
  check.deepEqual([...gc.skipped].sort(), ids(windows ? [...clean, ...retained] : retained));
  for (const item of clean) check.equal(existsSync(item.trashPath), windows);
  for (const item of retained) check.ok(existsSync(item.trashPath));
}

function files(dir, includeStat = false) {
  const result = {};
  for (const name of readdirSync(dir, { recursive: true }).sort()) {
    const path = join(dir, name), info = lstatSync(path, { bigint: true });
    const content = info.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'dir';
    result[normalizeNfcPath(name)] = includeStat ? [content, info.mtimeNs, info.ino] : content;
  }
  return result;
}

// All writes (including package manager caches) stay under this suite's own directory.
// Only the pre-installed Corepack distribution is read from the machine.
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(import.meta.dirname, '.case-')));
  const dataRoot = join(root, 'data');
  const original = process.env;
  process.env = {
    ...original, PATH: dirname(process.execPath) + delimiter + original.PATH,
    HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root,
    XDG_DATA_HOME: join(root, 'xdg'), XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
    COREPACK_HOME: original.COREPACK_HOME ?? join(homedir(), '.cache/node/corepack'), COREPACK_ENABLE_NETWORK: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_AUTHOR_NAME: 'Workspace Test', GIT_COMMITTER_NAME: 'Workspace Test',
    GIT_AUTHOR_EMAIL: 'test@localhost', GIT_COMMITTER_EMAIL: 'test@localhost',
    SUPERJARVIS_DATA_DIR: dataRoot, CI: 'true',
  };
  const store = new SharedTaskStore({ tmutil: false });
  const pool = new WarmSlotPool({ store });
  const leases = new Set();
  const acquire = async options => {
    const lease = await pool.acquireSlot(options);
    leases.add(lease.leaseId);
    return lease;
  };
  const release = async (lease, options) => {
    const ok = await pool.releaseSlot(lease.leaseId, options);
    leases.delete(lease.leaseId);
    return ok;
  };
  let checks = 0;
  const check = new Proxy(assert, {
    get: (target, property) => (...args) => { checks++; return target[property](...args); },
  });
  t.after(async () => {
    try {
      for (const id of leases) await pool.releaseSlot(id);
      pool.close();
      store.close();
    } finally {
      process.env = original;
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      t.diagnostic(`断言调用 ${checks} 次`);
    }
  });
  return { root, dataRoot, store, pool, acquire, release, check };
}

async function project(root, name = 'ide', pnpm = false) {
  const ide = join(root, name);
  mkdirSync(ide);
  await git(ide, 'init', '-b', 'main');
  put(ide, 'source.txt', 'initial\n');
  put(ide, '.gitignore', 'node_modules/\n.env*\n.venv/\n*.tsbuildinfo\ntarget/\n');
  if (pnpm) {
    put(ide, 'package.json', JSON.stringify({ name: 'local-test', version: '1.0.0', packageManager: 'pnpm@11.7.0' }));
    // Use pnpm's canonical layout. Even a frozen install can reformat a
    // hand-written lockfile, which correctly prevents reuse of that checkout.
    put(ide, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n");
  }
  await git(ide, 'add', '-A');
  await git(ide, 'commit', '-m', 'initial');
  return ide;
}

async function setup(f, projectKey = 'demo') {
  const ide = await project(f.root, projectKey);
  const hubDir = await ensureBareHub(f.dataRoot, projectKey);
  const { headSha } = await syncLocalRepo(hubDir, ide);
  return { ide, hubDir, projectKey, workRef: 'JW-100', commitSha: headSha };
}

const commit = (dir, message) => inspectDirtyAndCommit(dir, { commit: true, message, includeUntracked: true });

test('本地未推送与未提交改动、独立裸仓、真实 pnpm 离线安装和原位复用', async t => {
  const f = fixture(t), { root, dataRoot, store, acquire, release, check } = f;
  const ide = await project(root, 'ide', true);
  const remote = join(root, 'upstream.git');
  await git(root, 'clone', '--bare', ide, remote);
  await git(ide, 'remote', 'add', 'origin', remote);
  put(ide, 'source.txt', 'unpushed\n');
  await git(ide, 'commit', '-am', 'unpushed');
  const unpublished = await head(ide);
  check.notEqual(unpublished, await head(remote));
  put(ide, 'staged.txt', 'staged only\n');
  await git(ide, 'add', 'staged.txt');
  put(ide, 'source.txt', 'IDE dirty\n');
  put(ide, '.env.local', 'TEST_VALUE=one\n');
  const before = files(join(ide, '.git'), true);
  const source = await detectProjectSource(ide);
  check.equal(source.kind, 'git');
  check.equal(source.defaultBranch, 'main');
  check.equal(source.pkgManager, 'pnpm');
  check.deepEqual(source.envFiles, ['.env.local']);
  const local = await store.preflight([{ kind: 'git', localPath: ide }]);
  check.equal(local.ok, true);
  check.ok(local.durationMs < 500);
  const hubDir = await ensureBareHub(dataRoot, 'main');
  const clean = await syncLocalRepo(hubDir, ide);
  check.equal(clean.headSha, unpublished);
  const synced = await syncLocalRepo(hubDir, ide, { includeDirtyStash: true });
  check.equal(synced.baseSha, unpublished);
  check.equal(synced.headSha, synced.dirtySha);
  check.notEqual(synced.headSha, unpublished);
  check.equal(await git(hubDir, 'show', synced.headSha + ':source.txt'), 'IDE dirty');
  check.equal(await git(hubDir, 'show', synced.headSha + ':staged.txt'), 'staged only');
  check.equal(await git(hubDir, 'config', 'remote.origin.fetch'), '+refs/heads/*:refs/sj-upstream/*');
  check.equal(existsSync(join(hubDir, 'objects/info/alternates')), false);
  check.deepEqual(files(join(ide, '.git'), true), before);

  const opts = { hubDir, projectKey: 'main', commitSha: synced.headSha, workRef: 'JW-1', userLocalPath: ide };
  const cold = await acquire(opts);
  check.equal(cold.depsInstalled, true);
  check.equal(read(cold.slotPath, '.env.local'), 'TEST_VALUE=one\n');
  check.equal(await git(cold.slotPath, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  check.equal(realpathSync(await git(cold.slotPath, 'rev-parse', '--path-format=absolute', '--git-common-dir')), hubDir);
  check.ok(Number(cold.env.SJ_PORT_BASE) > 4318);
  check.equal(cold.env.PORT, '0');
  check.ok(cold.env.SUPERJARVIS_DATA_DIR.startsWith(cold.slotPath));
  check.notEqual(cold.env.TEST_DATA_DIR, cold.env.TMPDIR);
  check.equal(read(cold.slotPath, '.sj-env-key'), cold.envKey);
  for (const name of ['node_modules/witness', '.venv/item']) {
    put(cold.slotPath, name, 'keep');
  }
  // Only the lease's private temporary files are disposable. Untracked
  // source files are covered separately by the recovery tests.
  put(cold.env.TMPDIR, 'discard.txt', 'temporary');
  put(ide, '.env.local', 'TEST_VALUE=two\n');
  check.ok(await release(cold));
  check.equal(await git(cold.slotPath, 'status', '--porcelain=v1', '-uall'), '', await git(cold.slotPath, 'diff'));
  const hot = await acquire(opts);
  check.equal(hot.slotPath, cold.slotPath);
  check.notEqual(hot.leaseId, cold.leaseId);
  check.equal(hot.envKey, cold.envKey);
  check.equal(hot.depsInstalled, false);
  check.equal(hot.installDurationMs, 0);
  check.equal(existsSync(join(cold.env.TMPDIR, 'discard.txt')), false);
  for (const name of ['node_modules/witness', '.venv/item']) {
    check.equal(read(hot.slotPath, name), 'keep');
  }
  check.equal(read(hot.slotPath, '.env.local'), 'TEST_VALUE=two\n');
  put(hot.slotPath, 'patches/first.patch', 'test input');
  const next = await commit(hot.slotPath, 'new patch');
  check.equal(next.committed, true);
  await store.publishRevision({ kind: 'git-tree', repoKey: opts.projectKey, workRef: opts.workRef, ...next });
  await release(hot);
  const changed = await acquire({ ...opts, commitSha: next.headSha, copyEnvFiles: false });
  check.equal(changed.slotPath, hot.slotPath);
  check.notEqual(changed.envKey, hot.envKey);
  check.equal(changed.depsInstalled, true);
  check.equal(existsSync(join(changed.slotPath, '.env.local')), false);
  check.ok(await release(changed, { remove: true }));
  check.equal(existsSync(changed.slotPath), false);
  check.deepEqual(files(join(ide, '.git'), true), before);
  check.equal(read(ide), 'IDE dirty\n');
  t.diagnostic(JSON.stringify({ preflightMs: ms(local.durationMs), coldMs: ms(cold.durationMs),
    hotMs: ms(hot.durationMs), hitInstallMs: hot.installDurationMs, reinstallMs: ms(changed.installDurationMs) }));
});

test('研发原位发布 r2 时测试与质审仍读取 r1，提交检查拦截漏选源码和大文件', async t => {
  const f = fixture(t), { acquire, release, check, store, dataRoot } = f;
  const opts = await setup(f), { workRef, hubDir } = opts;
  const dev = await acquire(opts);
  const path = dev.slotPath;
  put(path, 'source.txt', 'v1\n');
  put(path, 'new.js', 'export default 1\n');
  const pending = await inspectDirtyAndCommit(path, { message: 'check', commit: true });
  check.deepEqual(pending.untracked, ['new.js']);
  check.equal(pending.committed, false);
  const blocked = ['huge.bin', 'db.sqlite-wal', 'playwright-report/index.htm', 'test-results/a.bin', 'nested/node_modules/a'];
  for (const name of blocked) put(path, name, 'x');
  truncateSync(join(path, 'huge.bin'), 20 * 1024 * 1024 + 1);
  await git(path, 'add', '-f', 'nested/node_modules/a');
  const rejected = await commit(path, 'must not commit');
  check.deepEqual(rejected.blocked.map(x => x.path).sort(), [...blocked].sort());
  check.equal(await head(path), opts.commitSha);
  await git(path, 'reset', '--', 'nested/node_modules/a');
  for (const name of blocked) rmSync(join(path, name));
  const first = await commit(path, 'r1');
  const input = { kind: 'git-tree', repoKey: opts.projectKey, workRef, docs: ['a.md'], media: ['b.png'] };
  const publish = store.publishRevision({ ...input, ...first });
  check.ok(store.getActiveBlockingWork().some(x => x.kind === 'publish'));
  const r1 = await publish;
  check.equal(r1.revName, 'r1');
  check.equal(r1.treeSha, first.treeSha);
  check.equal(r1.snapshotDir, null);
  check.equal(await git(hubDir, 'rev-parse', 'refs/sj/tasks/' + workRef + '/r1'), first.headSha);
  const [qa, review] = await Promise.all(['test', 'review'].map(role => acquire({ ...opts, role, commitSha: r1.headSha })));
  check.equal(new Set([dev, qa, review].map(s => s.env.SJ_PORT_BASE)).size, 3);
  check.equal(new Set([dev, qa, review].map(s => s.env.TEST_DATA_DIR)).size, 3);
  await check.rejects(acquire(opts), /使用中/);
  put(path, 'source.txt', 'v2\n');
  const [r2, tested, reviewed] = await Promise.all([
    commit(path, 'r2').then(result => store.publishRevision({ ...input, ...result })),
    git(qa.slotPath, 'show', 'HEAD:source.txt'), git(review.slotPath, 'show', 'HEAD:source.txt'),
  ]);
  check.equal(tested, 'v1');
  check.equal(reviewed, 'v1');
  for (const consumer of [qa, review]) {
    check.equal(read(consumer.slotPath), 'v1\n');
    check.equal(await head(consumer.slotPath), r1.headSha);
  }
  check.equal(await head(path), r2.headSha);
  check.equal(r2.baseSha, first.headSha);
  await check.rejects(pinRevisionRef(hubDir, workRef, 'r1', r2.headSha), /不能覆盖/);
  await check.rejects(store.publishRevision({ ...input, ...first, revName: 'r1' }), /r3/);
  check.throws(() => store.db.exec("UPDATE revisions SET revName='r9'"), /不能修改/);
  check.throws(() => store.db.exec('INSERT OR REPLACE INTO revisions SELECT * FROM revisions'), /不能替换/);
  check.deepEqual(store.listRevisions(workRef), [r1, r2]);
  const diff = await store.diffRevisions(workRef, 'r1', 'r2');
  check.deepEqual(diff.changes, [{ status: 'M', path: 'source.txt' }]);
  check.match(diff.unifiedDiff, /-v1\n\+v2/);
  const view = join(dataRoot, 'tasks', workRef, 'state.view.json');
  check.deepEqual(JSON.parse(text(view)).revisions, [r1, r2]);
  check.ok(!text(view).includes(path));
  check.equal(statSync(view).mode & 0o222, 0);
  await Promise.all([release(qa), release(review), release(dev)]);
  await git(hubDir, 'gc', '--prune=now');
  const restored = await acquire({ ...opts, commitSha: r1.headSha });
  check.equal(read(restored.slotPath), 'v1\n');
  t.diagnostic(JSON.stringify({ ports: [dev, qa, review].map(x => x.portBase), changedFiles: diff.changedFiles,
    r1: r1.headSha.slice(0, 10), r2: r2.headSha.slice(0, 10) }));
});

for (const publish of [false, true]) {
  test(`同一任务并行${publish ? '发布版本' : '只读验证'}时，另一目录能保存改动、归还并立即复用`, async t => {
    const f = fixture(t), { store, pool, acquire, release, check } = f;
    const cfg = await setup(f), { workRef, projectKey, hubDir } = cfg;
    const first = await acquire({ ...cfg, role: publish ? 'dev' : 'qa' });
    const sibling = await acquire({ ...cfg, role: 'quality' });
    check.deepEqual([first.slotIndex, sibling.slotIndex], [0, 1]);
    const revisions = [];
    if (publish) {
      put(first.slotPath, 'source.txt', 'delivery\n');
      const change = await commit(first.slotPath, 'delivery');
      revisions.push(await store.publishRevision({ ...change, workRef, repoKey: projectKey, kind: 'git-tree', stageOnly: true }));
    }

    // Hold the first verification open until the sibling has returned its
    // directory and another borrower has checked out the same slot.
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
    const promoted = [];
    const record = role => db => {
      check.ok(db.isTransaction);
      promoted.push(role);
    };
    const pending = store.promoteWorkspaceRevisions(workRef, revisions, async () => {
      entered.resolve();
      await proceed.promise;
    }, record('first'));
    try {
      await Promise.race([entered.promise, pending]);
      const publishes = () => store.getActiveBlockingWork().filter(w => w.kind === 'publish').map(w => w.workRef);
      check.deepEqual(publishes(), publish ? [workRef] : []);
      put(sibling.slotPath, 'review.log', 'private review\n');
      const saved = await pool.saveSlotWip(sibling.leaseId, 'refs/sj/wip/' + workRef + '/quality');
      await store.promoteWorkspaceRevisions(workRef, [],
        () => pool.verifySlotWip(sibling.leaseId, saved, sibling.fence), record('quality'));
      await release(sibling, { saved });
      const next = await acquire(cfg);
      check.equal(next.slotId, sibling.slotId);
      check.notEqual(next.leaseId, sibling.leaseId);
      check.equal(existsSync(join(next.slotPath, 'review.log')), false);
      check.equal(await git(hubDir, 'show', saved.wipRef + ':review.log'), 'private review');
      check.deepEqual(publishes(), publish ? [workRef] : []);
      check.deepEqual(promoted, ['quality']);
      check.deepEqual(store.listRevisions(workRef), []);
      await release(next);
    } finally {
      proceed.resolve();
      await pending;
    }
    check.deepEqual(promoted, ['quality', 'first']);
    check.deepEqual(store.listRevisions(workRef).map(r => r.headSha), revisions.map(r => r.headSha));
    await release(first);
    check.deepEqual(store.listRecoveryRequired(), []);
    check.deepEqual(store.getActiveBlockingWork(), []);
  });
}

test('运行中的程序阻止归还，空闲目录只受明确使用该目录的程序影响', async t => {
  const f = fixture(t), { store, acquire, release, check } = f;
  const cfg = await setup(f), { workRef } = cfg;
  const slot = await acquire(cfg);
  const bound = store.registerRuntimeRun({ workRef, leaseId: slot.leaseId, pid: process.pid });
  try {
    check.throws(() => store.beginSlotRemoval(slot.leaseId), /运行/);
    check.throws(() => store.releaseLease(slot.leaseId), /运行/);
    await check.rejects(release(slot, { killSubprocesses: false }), /运行/);
  } finally { store.finishRuntimeRun(bound); }
  await release(slot);

  // A restored database can still point a live run at an idle directory.
  const lingering = store.registerRuntimeRun({ workRef, pid: process.pid });
  try {
    store.db.prepare('UPDATE runtime_runs SET slotId=? WHERE runToken=?').run(slot.slotId, lingering);
    check.throws(() => store.reserveSlot({ ...cfg, role: 'qa', maxSlots: 1, leaseMs: 60_000 }), { code: 'SLOT_POOL_BUSY' });
  } finally { store.finishRuntimeRun(lingering); }

  const unbound = store.registerRuntimeRun({ workRef: workRef.toLowerCase(), pid: process.pid });
  try {
    const next = await acquire(cfg);
    check.equal(next.slotId, slot.slotId);
    check.throws(() => store.beginSlotRemoval(next.leaseId, { checkpoint: true }), /运行/);
    check.throws(() => store.releaseLease(next.leaseId), /运行/);
    check.throws(() => store.releaseLease(next.leaseId, { failed: true }), /运行/);
  } finally { store.finishRuntimeRun(unbound); }
  check.deepEqual(store.listRecoveryRequired(), []);
});

test('R19-20 归还期间拒绝同一任务的新进程，移除前再次核对进程和挂载', async t => {
  const f = fixture(t), { store, dataRoot, acquire, release, check } = f;
  const slot = await acquire(await setup(f));
  const { leaseId, slotId, workRef } = slot;
  const peer = new SharedTaskStore({ dataRoot, tmutil: false });
  const removing = () => peer.db.prepare('SELECT removing FROM slot_leases WHERE leaseId=?').get(leaseId)?.removing;
  const blocked = { message: '任务还在运行，请等后台服务结束后再移除工作目录' };
  try {
    check.ok(store.beginSlotRemoval(leaseId));
    check.throws(() => peer.registerRuntimeRun({ workRef: workRef.toLowerCase(), pid: process.pid }),
      { message: '任务还在归还或移除工作目录，请稍后再启动进程' });
    check.throws(() => peer.registerRuntimeRun({ workRef, leaseId, pid: process.pid }), /不匹配/);
    check.equal(peer.db.prepare('SELECT count(*) AS n FROM runtime_runs').get().n, 0);
    const other = peer.registerRuntimeRun({ workRef: 'JW-other', pid: process.pid });
    check.ok(peer.finishRuntimeRun(other));

    // Simulate an older writer that registered after the removal began.
    for (const binding of [null, slotId]) {
      peer.db.prepare(`INSERT INTO runtime_runs(runToken,workRef,slotId,pid,ports,startedAt)
        VALUES ('late',?,?,?,'[]',?)`).run(workRef.toLowerCase(), binding, process.pid, Date.now());
      try {
        check.throws(() => store.endSlotRemoval(leaseId, true), blocked);
        check.equal(removing(), 1);
      } finally { peer.finishRuntimeRun('late'); }
    }
    check.ok(store.endSlotRemoval(leaseId, false));
    // A checkpoint can start after unlinking, while the mount is still pinned.
    peer.pinTicketLink('checkpoint', join(f.root, 'removed-link'), slot);
    check.ok(store.beginSlotRemoval(leaseId, { checkpoint: true }));
    check.throws(() => store.endSlotRemoval(leaseId, true), blocked);
    check.equal(removing(), 1);
    check.ok(store.endSlotRemoval(leaseId, false));
    check.equal(removing(), 0);
  } finally {
    peer.db.prepare("DELETE FROM ticket_slot_links WHERE mountId='checkpoint'").run();
    peer.close();
    store.endSlotRemoval(leaseId, false);
  }
  await release(slot, { remove: true });
  check.equal(store.endSlotRemoval(leaseId, true), false);
  check.equal(store.db.prepare('SELECT 1 FROM slot_leases WHERE slotId=?').get(slotId), undefined);
});

test('R19-21 保存或归还被拒绝时保留原租约和其他调用者的移除状态', async t => {
  const f = fixture(t), { store, pool, acquire, release, check } = f;
  const slot = await acquire(await setup(f));
  const { workRef, leaseId, slotId } = slot;
  const wipRef = 'refs/sj/wip/' + workRef + '/retry';
  put(slot.slotPath, 'review.log', 'keep this draft');
  const quarantine = t.mock.method(pool, 'quarantineSlot');
  const state = () => store.db.prepare(`SELECT leaseId,fence,status,removing,recoveryLeaseId
    FROM slot_leases WHERE slotId=?`).get(slotId);
  const expectBusy = async removing => {
    const before = state();
    check.equal(before.leaseId, leaseId);
    check.equal(before.removing, removing);
    for (const attempt of [() => pool.releaseSlot(leaseId), () => pool.saveSlotWip(leaseId, wipRef)]) {
      await check.rejects(attempt(), /运行/);
      check.equal(quarantine.mock.callCount(), 0);
      check.deepEqual(state(), before);
    }
  };
  for (const binding of [undefined, leaseId]) {
    const token = store.registerRuntimeRun({ workRef, leaseId: binding, pid: process.pid });
    try { await expectBusy(0); }
    finally { store.finishRuntimeRun(token); }
  }
  check.ok(store.beginSlotRemoval(leaseId));
  try { await expectBusy(1); }
  finally { store.endSlotRemoval(leaseId, false); }
  const link = join(f.root, 'mounted-repo');
  mkdirSync(link);
  store.pinTicketLink('mounted', link, slot);
  try { await expectBusy(0); }
  finally { store.db.prepare("DELETE FROM ticket_slot_links WHERE mountId='mounted'").run(); }

  check.ok(store.isSlotActive(slot));
  const saved = await pool.saveSlotWip(leaseId, wipRef);
  check.equal(await git(slot.slotPath, 'show', saved.wipCommitSha + ':review.log'), 'keep this draft');
  await release(slot, { saved });
  check.equal(state().status, 'available');
  check.equal(quarantine.mock.callCount(), 0);
});

test('R20-19 任务编号的重音和大小写写法不同也不能绕过进程占用检查', async t => {
  const f = fixture(t), { store, acquire, release, check } = f;
  const workRef = 'JW-café', decomposed = 'JW-cafe\u0301';
  const slot = await acquire({ ...await setup(f), workRef });
  const { leaseId } = slot;
  check.ok(store.beginSlotRemoval(leaseId));
  try {
    for (const ref of [workRef, decomposed, 'jw-CAFÉ']) {
      check.throws(() => store.registerRuntimeRun({ workRef: ref, pid: process.pid }), /还在归还或移除/);
    }
    // An older writer may have stored the decomposed spelling verbatim.
    store.db.prepare(`INSERT INTO runtime_runs(runToken,workRef,pid,ports,startedAt)
      VALUES ('legacy',?,?,'[]',?)`).run(decomposed, process.pid, Date.now());
    try { check.throws(() => store.endSlotRemoval(leaseId, true), /还在运行/); }
    finally { store.finishRuntimeRun('legacy'); }
  } finally { check.ok(store.endSlotRemoval(leaseId, false)); }
  const token = store.registerRuntimeRun({ workRef: decomposed, pid: process.pid });
  try { check.throws(() => store.beginSlotRemoval(leaseId), { code: 'SLOT_BUSY' }); }
  finally { store.finishRuntimeRun(token); }
  await release(slot);
  const normalize = store.db.prepare('SELECT ref_key(?) AS value');
  for (const ref of [workRef, decomposed, 'jw-άλφα', 'jw-привет', 'JW-straße', 'jw-123', '任务-测试']) {
    check.equal(normalize.get(ref).value, ref.normalize('NFC').toUpperCase());
  }
});

test('R20-20 重试归还不会隔离仍有进程或正由其他调用者移除的工作目录', async t => {
  const f = fixture(t), { store, pool, root, check } = f;
  const mounts = new WorkspaceAllocator({ pool });
  const ticketDir = join(root, 'ticket'), cfg = await setup(f);
  const { leases: [lease] } = await mounts.mountTicketSlots({ ...cfg, ticketDir, ticketId: 'qa', instanceId: 'dept' });
  const { leaseId } = lease;
  const current = () => store.db.prepare('SELECT leaseId,status,removing,fence FROM slot_leases WHERE slotPath=?')
    .get(lease.slotPath);
  const quarantine = t.mock.method(pool, 'quarantineSlot');
  const retry = async removing => {
    const before = current();
    check.equal(before.leaseId, leaseId);
    check.equal(before.status, 'leased');
    check.equal(before.removing, removing);
    const calls = quarantine.mock.callCount();
    for (let i = 0; i < 5; i++) {
      await check.rejects(mounts.unmountTicketSlots(ticketDir), { code: 'SLOT_BUSY' });
      check.equal(quarantine.mock.callCount(), calls);
      check.deepEqual(current(), before);
    }
    check.equal(pool.quarantineSlot(leaseId), false);
    check.deepEqual(current(), before);
    check.throws(() => pool.close(), /仍在使用/);
  };
  const token = store.registerRuntimeRun({ workRef: cfg.workRef, pid: process.pid });
  try {
    try { await retry(0); }
    finally { store.finishRuntimeRun(token); }
    // The first attempt detached the ticket link. A separate caller can now
    // own the removal fence until it explicitly gives the lease back.
    check.ok(store.beginSlotRemoval(leaseId));
    try { await retry(1); }
    finally { check.ok(store.endSlotRemoval(leaseId, false)); }
    check.equal((await mounts.unmountTicketSlots(ticketDir)).managed, true);
    check.equal(current().status, 'available');
    check.deepEqual(store.listRecoverySlots(), []);
  } finally { await mounts.releaseInstance('dept'); }
});

test('R20-20 交付后的保存因进程占用反复等待，进程退出后仍能完成归还', async t => {
  const f = fixture(t), { store, pool, root, check } = f;
  const mounts = new WorkspaceAllocator({ pool });
  const input = { ...await setup(f), ticketDir: join(root, 'ticket'), ticketId: 'qa',
    instanceId: 'dept', assignmentId: 'review' };
  const { leases: [lease] } = await mounts.mountTicketSlots(input);
  try {
    await check.rejects(pool.releaseSlot(lease.leaseId), { code: 'SLOT_BUSY' });
    check.throws(() => store.releaseLease(lease.leaseId), { code: 'SLOT_BUSY' });
    const candidate = await mounts.stageTicketWorkspacePublication(input);
    const token = store.registerRuntimeRun({ workRef: input.workRef, pid: process.pid });
    try {
      for (let i = 0; i < 5; i++) {
        await check.rejects(mounts.commitTicketWorkspacePublication(candidate), { code: 'SLOT_BUSY' });
        check.ok(store.isSlotActive({ ...lease, workRef: input.workRef, projectKey: input.projectKey }));
      }
    } finally { store.finishRuntimeRun(token); }
    check.equal((await mounts.commitTicketWorkspacePublication(candidate)).released, true);
    check.deepEqual(store.listRecoverySlots(), []);
  } finally { await mounts.releaseInstance('dept'); }
});

test('同一任务写回期间保护待确认、已过期和可回收目录，原使用者仍能重试保存', async t => {
  const f = fixture(t), { store, pool, acquire, release, check } = f;
  const cfg = await setup(f), { workRef } = cfg;
  const recover = await acquire(cfg), stale = await acquire(cfg), idle = await acquire(cfg);
  check.ok(pool.quarantineSlot(recover.leaseId));
  await release(stale);
  await release(idle);
  const expired = store.reserveSlot({ ...cfg, role: 'qa', maxSlots: 3, leaseMs: 60_000 });
  check.equal(expired.slotId, stale.slotId);
  store.db.prepare('UPDATE slot_leases SET expiresAt=0,ownerStartedAt=1 WHERE leaseId=?').run(expired.leaseId);
  const gc = () => store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER });
  store.db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)')
    .run('active', 'writeback', workRef.toLowerCase(), process.pid, Date.now());
  try {
    const active = store.getActiveBlockingWork();
    check.ok(active.some(w => w.kind === 'writeback' && w.id === 'active' && w.ownerAlive));
    check.ok(active.some(w => w.kind === 'slot' && w.id === expired.leaseId));
    check.equal(store.acknowledgeRecoveredSlot(recover.slotPath), false);
    const blocked = await gc();
    check.deepEqual(blocked.queued, []);
    check.deepEqual(blocked.skipped.sort(), [recover.slotId, expired.slotId, idle.slotId].sort());
    const run = store.registerRuntimeRun({ workRef, pid: process.pid });
    try { check.equal(store.retryQuarantinedSlot(recover.leaseId), false); }
    finally { store.finishRuntimeRun(run); }
    check.ok(store.retryQuarantinedSlot(recover.leaseId));
    check.ok(pool.quarantineSlot(recover.leaseId));
  } finally { store.db.prepare('DELETE FROM hub_operations WHERE id=?').run('active'); }
  check.deepEqual(store.getActiveBlockingWork(), []);
  check.ok(store.acknowledgeRecoveredSlot(recover.slotPath));
  check.deepEqual((await gc()).queued.map(q => q.originalPath).sort(), [recover, stale, idle].map(s => s.slotPath).sort());
});

test('合并、补丁和独立分支均可撤回，主分支前进或用户继续编辑时保留原件', async t => {
  const f = fixture(t), { acquire, check } = f;
  const opts = await setup(f), { hubDir, ide, workRef } = opts;
  const dev = await acquire(opts);
  put(dev.slotPath, 'source.txt', 'agent\n');
  put(dev.slotPath, '图.bin', Buffer.from([0, 2, 3, 4]));
  const info = await commit(dev.slotPath, 'agent work');
  await pinRevisionRef(hubDir, workRef, 'r1', info.headSha);
  const land = mode => landRevision(hubDir, ide, { ...info, workRef, revName: 'r1', mode, targetBranch: 'main' });
  const undo = receipt => undoLanding(hubDir, ide, JSON.parse(JSON.stringify(receipt)));
  for (const mode of ['merge', 'patch', 'branch']) {
    const receipt = await land(mode);
    check.equal(receipt.ok, true);
    check.equal(receipt.beforeHead, opts.commitSha);
    if (mode === 'branch') {
      check.equal(await git(ide, 'rev-parse', 'sj/' + workRef), info.headSha);
      check.equal(read(ide), 'initial\n');
      check.equal((await land(mode)).ok, false);
    } else {
      check.equal(read(ide), 'agent\n');
      check.equal(await head(ide), mode === 'merge' ? info.headSha : opts.commitSha);
      if (mode === 'patch') {
        check.ok(existsSync(receipt.patchPath));
        await git(ide, 'switch', '-c', 'temporary');
        check.equal((await undo(receipt)).ok, false);
        check.equal(read(ide), 'agent\n');
        await git(ide, 'switch', 'main');
        await git(ide, 'add', 'source.txt');
        check.equal((await undo(receipt)).ok, false);
        await git(ide, 'restore', '--staged', 'source.txt');
        put(ide, 'source.txt', 'new user edit\n');
        check.deepEqual((await undo(receipt)).conflicts, ['source.txt']);
        check.equal(read(ide), 'new user edit\n');
        put(ide, 'source.txt', 'agent\n');
      }
    }
    check.equal((await undo(receipt)).undone, true);
    check.equal(await head(ide), opts.commitSha);
    check.equal(await git(ide, 'status', '--porcelain'), '');
    check.equal(read(ide), 'initial\n');
    check.equal(await git(ide, 'branch', '--list', 'sj/' + workRef), '');
  }
  put(ide, 'other.txt', 'advance\n');
  await git(ide, 'add', 'other.txt');
  await git(ide, 'commit', '-m', 'advance');
  const advanced = await head(ide);
  const merged = await land('merge');
  check.equal(merged.ok, true);
  check.equal(merged.beforeHead, advanced);
  check.equal(read(ide, 'other.txt'), 'advance\n');
  check.equal((await undo(merged)).undone, true);
  check.equal(await head(ide), advanced);
  put(ide, 'source.txt', 'user\n');
  await git(ide, 'commit', '-am', 'conflict');
  const current = await head(ide);
  for (const mode of ['merge', 'patch']) {
    const conflict = await land(mode);
    check.equal(conflict.ok, false);
    check.deepEqual(conflict.conflicts, ['source.txt']);
    check.equal(await head(ide), current);
    check.equal(read(ide), 'user\n');
    check.equal(await git(ide, 'status', '--porcelain'), '');
  }
});

test('文件夹三档、文本差异、冲突另存、删除备份和完整撤销', async t => {
  const { root, store, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task');
  const base = { originalDir, taskDir, revName: 'r1' };
  for (const name of ['shared.txt', 'unchanged.txt', 'local.txt', 'delete.txt', 'cafe\u0301.txt',
    '.DS_Store', '._doc', '~$doc', 'node_modules/file']) put(originalDir, name, 'before\n');
  const link = await prepareFolderOverlay({ ...base, alias: 'taoxi-grove', privateAsset: true });
  check.equal(link.mode, 'readonly-link');
  check.equal(realpathSync(link.linkPath), originalDir);
  check.deepEqual(readdirSync(link.overlayDir), []);
  await check.rejects(writebackThreeWay({ ...base, ...link, backupDir: join(root, 'skip') }), /仅供查看/);

  const small = await prepareFolderOverlay({ ...base, alias: 'docs' });
  check.equal(small.mode, 'small-snapshot');
  check.equal(small.baseManifest.entries.length, 5);
  check.ok(small.baseManifest.entries.some(file => file.relPath === 'café.txt'));
  const { overlayDir, baseManifest } = small;
  put(overlayDir, 'café.txt', 'after\n');
  put(overlayDir, 'shared.txt', 'agent\n');
  put(overlayDir, 'new/page.md', '# new\n');
  rmSync(join(overlayDir, 'delete.txt'));
  put(originalDir, 'local.txt', 'user only\n');
  put(originalDir, 'shared.txt', 'user and agent\n');
  const before = files(originalDir);
  const wrong = join(root, 'empty');
  mkdirSync(wrong);
  await check.rejects(writebackThreeWay({ ...small, originalDir, overlayDir: wrong, backupDir: join(root, 'bad') }));
  check.deepEqual(files(originalDir), before);
  const diff = diffFolderRevision(baseManifest, overlayDir, []);
  check.deepEqual(diff.added, ['new/page.md']);
  check.deepEqual(diff.modified.sort(), ['café.txt', 'shared.txt']);
  check.deepEqual(diff.deleted, ['delete.txt']);
  check.match(diff.unifiedDiff, /@@ -1 \+1 @@\n-before\n\+after/);
  check.equal(read(small.snapshotDir, 'shared.txt'), 'before\n');
  check.deepEqual(files(originalDir), before);
  const pending = store.writebackThreeWay({ ...base, ...small, workRef: 'JW-4', backupDir: join(taskDir, 'backups') });
  check.ok(store.getActiveBlockingWork().some(w => w.kind === 'writeback'));
  const receipt = await pending;
  check.equal(receipt.conflicts.length, 1);
  check.equal(receipt.conflicts[0].savedAs, 'shared.sj-r1.txt');
  check.equal(read(originalDir, 'shared.txt'), 'user and agent\n');
  check.equal(read(originalDir, 'shared.sj-r1.txt'), 'agent\n');
  check.equal(read(originalDir, 'local.txt'), 'user only\n');
  check.equal(read(originalDir, 'cafe\u0301.txt'), 'after\n');
  check.equal(read(originalDir, 'new/page.md'), '# new\n');
  check.equal(read(receipt.backupDir, 'trash/delete.txt'), 'before\n');
  check.equal(read(receipt.backupDir, 'originals/café.txt'), 'before\n');
  check.equal(existsSync(join(originalDir, 'delete.txt')), false);
  put(originalDir, 'new/page.md', 'user edited again\n');
  const refused = await store.undoWriteback(receipt);
  check.equal(refused.ok, false);
  check.equal(refused.preWrite, true);
  check.equal(refused.recoveryRequired, false);
  check.deepEqual(refused.restored, []);
  check.equal(read(originalDir, 'new/page.md'), 'user edited again\n');
  check.equal(read(originalDir, 'shared.sj-r1.txt'), 'agent\n');
  put(originalDir, 'new/page.md', '# new\n');
  check.equal((await store.undoWriteback(JSON.parse(JSON.stringify(receipt)))).ok, true);
  check.deepEqual(files(originalDir), before);
  check.deepEqual(store.getActiveBlockingWork(), []);

  const big = join(root, 'big');
  put(big, 'movie.mp4', '');
  truncateSync(join(big, 'movie.mp4'), 501_000_000);
  put(big, 'notes.txt', 'original\n');
  put(big, 'remove.txt', 'remove\n');
  put(big, 'keep.txt', 'old\n');
  const sparse = await prepareFolderOverlay({ ...base, alias: 'media', originalDir: big });
  check.equal(sparse.mode, 'sparse-overlay');
  check.equal(sparse.snapshotDir, null);
  check.ok(sparse.baseManifest.entries.every(item => !item.sha256 && item.mtimeNs));
  check.deepEqual(readdirSync(sparse.overlayDir), []);
  put(sparse.overlayDir, 'notes.txt', 'changed\n');
  put(sparse.overlayDir, 'added.txt', 'added\n');
  const tombstones = ['remove.txt', 'keep.txt'];
  const delta = diffFolderRevision(sparse.baseManifest, sparse.overlayDir, tombstones);
  check.deepEqual(delta.deleted.sort(), ['keep.txt', 'remove.txt']);
  check.deepEqual(delta.added, ['added.txt']);
  check.deepEqual(delta.modified, ['notes.txt']);
  put(big, 'keep.txt', 'local change\n');
  const result = await writebackThreeWay({ ...sparse, originalDir: big, tombstones, backupDir: join(root, 'backup') });
  check.equal(read(big, 'keep.txt'), 'local change\n');
  check.equal(result.conflicts[0].path, 'keep.txt');
  check.equal(read(big, 'notes.txt'), 'changed\n');
  check.equal(existsSync(join(big, 'remove.txt')), false);
  check.equal((await undoWriteback(result)).ok, true);
  check.equal(read(big, 'notes.txt'), 'original\n');
  check.equal(read(big, 'remove.txt'), 'remove\n');
  check.equal(existsSync(join(big, 'added.txt')), false);
  check.equal(statSync(join(big, 'movie.mp4')).size, 501_000_000);
  t.diagnostic(JSON.stringify({ smallDiffs: diff.textDiffs.length, actions: receipt.operations.length,
    conflict: receipt.conflicts[0].savedAs, sparseBytes: 501_000_000 }));
});

test('扫描快照和改动目录时只排除名称完全匹配的旧锁目录', async t => {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task');
  const released = '.sj-lock-release-efa00000-bbbb-4ccc-8ddd-0123456789ab';
  const regular = '.sj-lock-release-efa00000-bbbb-4ccc-8ddd-0123456789ac';
  const keep = [regular, released + '.old/data', '.sj-lock-release-not-a-uuid/draft', 'note'];
  for (const name of keep) put(originalDir, name, 'user');
  put(originalDir, released + '/draft', 'preserve');
  put(originalDir, 'sub/' + released.toUpperCase() + '/owner.json', 'private');
  for (const mode of ['small-snapshot', 'sparse-overlay']) {
    const { baseManifest, overlayDir } = await prepareFolderOverlay({ originalDir, taskDir, alias: mode, mode });
    check.deepEqual(baseManifest.entries.map(e => e.relPath), [...keep].sort());
    check.equal(existsSync(join(overlayDir, released)), false);
    put(overlayDir, released + '/hidden', 'ignore');
    put(overlayDir, 'sub/' + released.toUpperCase() + '/hidden', 'ignore');
    put(overlayDir, released + '-extra/draft', 'visible');
    const diff = diffFolderRevision(baseManifest, overlayDir);
    check.deepEqual(diff.added, [released + '-extra/draft']);
    check.deepEqual(diff.modified, []);
    check.deepEqual(diff.deleted, []);
  }
  check.equal(read(originalDir, released + '/draft'), 'preserve');
  check.equal(read(originalDir, regular), 'user');
});

test('获取锁时只清理同级空的旧锁目录或仅含已退出进程属主记录的目录', async t => {
  const { root, check } = fixture(t);
  const dir = join(root, 'assets'), lock = join(dir, '.sj-writeback.lock');
  const name = n => '.sj-lock-release-efa00000-bbbb-4ccc-8ddd-' + String(n).padStart(12, '0');
  const file = 'owner-ef6c4d1a-4f39-4a98-8523-de54926d87b4.json';
  const child = await exec(process.execPath, ['-p', 'process.pid'], { cwd: root, env: process.env });
  const createdAt = Date.now() - 600_000;
  const dead = JSON.stringify({ pid: Number(child.stdout), createdAt });
  const empty = join(dir, name(1)), expired = join(dir, name(2).toUpperCase());
  mkdirSync(empty, { recursive: true });
  put(expired, file, dead);
  put(dir, name(3) + '/draft.ts', 'draft');
  put(dir, name(3) + '/' + file, dead);
  put(dir, name(4) + '/' + file, JSON.stringify({ pid: process.pid, createdAt }));
  put(dir, name(5) + '/' + file, 'invalid');
  put(dir, name(6) + '/owner-bad.json', dead);
  put(dir, name(7), 'regular file');
  put(dir, name(8) + '.old/' + file, dead);
  put(dir, name(9) + '/draft', 'only user data');
  put(dir, 'sub/' + name(10) + '/' + file, dead);
  if (!windows) {
    const { symlinkSync } = await import('node:fs');
    const other = join(root, 'other');
    put(other, file, dead);
    symlinkSync(other, join(dir, name(11)), 'dir');
    mkdirSync(join(dir, name(12)));
    symlinkSync(join(other, file), join(dir, name(12), file));
  }
  const before = files(dir, true);
  delete before[name(1)];
  delete before[name(2).toUpperCase()];
  delete before[name(2).toUpperCase() + '/' + file];
  const run = () => withFileLock(lock, () => 'ok', { directoryOnly: true, timeoutMs: 0 });
  check.equal(await run(), 'ok');
  check.equal(existsSync(empty), false);
  check.equal(existsSync(expired), false);
  check.deepEqual(files(dir, true), before);
  check.equal(await run(), 'ok');
  check.deepEqual(files(dir, true), before);
  if (!windows) check.equal(read(join(root, 'other'), file), dead);
});

test('清理旧目录里的 reaping 记录时，清理者和原属主都已退出才可移除', async t => {
  const { root, check } = fixture(t);
  const childPid = async () => Number((await exec(process.execPath, ['-p', 'process.pid'], { cwd: root })).stdout);
  const [owner, reaper] = await Promise.all([childPid(), childPid()]);
  const record = pid => JSON.stringify({ pid, createdAt: Date.now() - 600_000 });
  const stamp = pid => 'reaping-' + pid + '-ef6c4d1a-4f39-4a98-8523-de54926d87b4.json';
  const name = n => '.sj-lock-release-efa00000-bbbb-4ccc-8ddd-' + String(n).padStart(12, '0');
  const dir = join(root, 'assets'), lock = join(dir, '.sj-writeback.lock');
  put(dir, name(1) + '/' + stamp(process.pid), record(owner));
  put(dir, name(2) + '/' + stamp(reaper), record(process.pid));
  put(dir, name(3) + '/' + stamp(reaper), record(owner));
  put(dir, name(3) + '/draft.txt', 'keep');
  put(dir, name(4) + '/' + stamp(reaper), 'broken');
  put(dir, name(5) + '/reaping-' + reaper + '-bad.json', record(owner));
  const before = files(dir, true), expired = join(dir, name(6));
  put(expired, stamp(reaper), record(owner));
  check.equal(await withFileLock(lock, () => 'ok', { directoryOnly: true, timeoutMs: 0 }), 'ok');
  check.equal(existsSync(expired), false);
  check.deepEqual(files(dir, true), before);
  check.equal(read(dir, name(3) + '/draft.txt'), 'keep');
});

test('同名普通文件阻止写回和撤销时标明尚未写入，移开后可以正常重试', async t => {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task');
  const lock = join(originalDir, '.sj-writeback.lock');
  put(originalDir, 'source.txt', 'before');
  const prepared = await prepareFolderOverlay({ originalDir, taskDir, alias: 'docs', revName: 'r1' });
  put(prepared.overlayDir, 'source.txt', 'after');
  const options = { ...prepared, originalDir, backupDir: join(taskDir, 'backup') };
  const blocked = async fn => {
    writeFileSync(lock, 'user file');
    const before = files(originalDir, true);
    await check.rejects(fn(), error => error.preWrite === true && error.recoveryRequired === false &&
      error.message.includes('.sj-writeback.lock'));
    check.deepEqual(files(originalDir, true), before);
    rmSync(lock);
  };
  await blocked(() => writebackThreeWay(options));
  check.equal(existsSync(options.backupDir), false);
  const receipt = await writebackThreeWay(options);
  check.equal(read(originalDir), 'after');
  const backup = files(receipt.backupDir, true);
  await blocked(() => undoWriteback(receipt));
  // The directory lock is real. Advance only its timeout clock so the
  // asynchronous acquisition rejection does not cost a 30-second wait.
  await withFileLock(lock, async () => {
    let elapsed = 0;
    const clock = t.mock.method(performance, 'now', () => elapsed += 31_000);
    try {
      await check.rejects(undoWriteback(receipt), { code: 'ETIMEDOUT', preWrite: true, recoveryRequired: false });
    } finally { clock.mock.restore(); }
  });
  check.equal(read(originalDir), 'after');
  check.deepEqual(files(receipt.backupDir, true), backup);
  check.equal((await undoWriteback(receipt)).ok, true);
  check.equal(read(originalDir), 'before');
});

test('等待写回锁时用户放入过期的同名普通文件，停止撤销并保留原件', async t => {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task');
  const lock = join(originalDir, '.sj-writeback.lock');
  put(originalDir, 'source.txt', 'before');
  const prepared = await prepareFolderOverlay({ originalDir, taskDir, alias: 'docs', revName: 'r1' });
  put(prepared.overlayDir, 'source.txt', 'after');
  const receipt = await writebackThreeWay({ ...prepared, originalDir, backupDir: join(taskDir, 'backup') });
  let waiting;
  await withFileLock(lock, () => {
    waiting = undoWriteback(receipt);
    // The contender created its candidate and is suspended on its retry timer.
    check.ok(readdirSync(originalDir).some(name => name.startsWith('.sj-writeback.lock.')));
  });
  // This continuation runs before the timer, with the first owner gone.
  const bytes = Buffer.from([0, 1, 0xff, 0x7f, 10]);
  writeFileSync(lock, bytes, { flag: 'wx' });
  const old = Date.now() / 1000 - 600;
  utimesSync(lock, old, old);
  const original = statSync(lock);
  await check.rejects(waiting, error => error.preWrite === true && error.recoveryRequired === false &&
    error.message.includes('.sj-writeback.lock'));
  check.deepEqual(readFileSync(lock), bytes);
  check.equal(statSync(lock).ino, original.ino);
  check.equal(read(originalDir), 'after');
  check.equal(existsSync(join(receipt.backupDir, 'undone.json')), false);
  rmSync(lock);
  check.equal((await undoWriteback(receipt)).ok, true);
  check.equal(read(originalDir), 'before');
});

for (const stale of [false, true]) {
  test((stale ? '回收过期目录锁' : '释放目录锁') + '时删除空目录遇到 EBUSY 或进程退出，下一次仍可立即加锁', async t => {
    const { root, check } = fixture(t);
    const lock = join(root, '.sj-writeback.lock');
    const options = { directoryOnly: true, timeoutMs: 0 };
    const child = body => exec(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { dirname } from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      import { withFileLock } from ${JSON.stringify(entry)};
      const lock = ${JSON.stringify(lock)}, options = ${JSON.stringify(options)};
      ${body}
    `], { cwd: root, env: process.env });
    for (const crash of [false, true]) {
      if (stale) {
        // Leave the real lock and its unique owner stamp behind.
        await check.rejects(child('await withFileLock(lock, () => process.exit(71), options);'), { code: 71 });
        check.equal(readdirSync(lock).length, 1);
      }
      const result = await child(`
        const { unlinkSync, rmdirSync } = fs;
        const events = [];
        fs.unlinkSync = path => {
          events.push(['unlink', dirname(path), fs.existsSync(lock)]);
          unlinkSync(path);
        };
        fs.rmdirSync = path => {
          if (events.length !== 1) return rmdirSync(path);
          events.push(['rmdir', path, fs.existsSync(lock)]);
          fs.writeSync(1, JSON.stringify(events));
          if (${crash}) process.exit(72);
          throw Object.assign(Error('busy'), { code: 'EBUSY' });
        };
        syncBuiltinESMExports();
        const value = await withFileLock(lock, () => 'done', options);
        if (value !== 'done') process.exit(73);
      `).catch(error => {
        if (crash && error.code === 72) return error;
        throw error;
      });
      check.equal(result.code, crash ? 72 : undefined);
      const events = JSON.parse(result.stdout), released = events[0][1];
      check.equal(dirname(released), root);
      check.ok(released.startsWith(join(root, '.sj-lock-release-')));
      check.deepEqual(events, [['unlink', released, false], ['rmdir', released, false]]);
      check.deepEqual(readdirSync(released), []);
      check.equal(existsSync(lock), false);
      check.equal(await withFileLock(lock, () => 'next', options), 'next');
      check.equal(existsSync(lock), false);
    }
  });
}

// Isolate rename faults to the release of this exact directory. All lock
// owners, candidates, replacements and subsequent acquisitions are real.
async function probeLockRelease(root, body) {
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { withFileLock } from ${JSON.stringify(entry)};
    const root = ${JSON.stringify(root)}, lock = join(root, '.sj-writeback.lock');
    const options = { directoryOnly: true, timeoutMs: 0 };
    const { renameSync } = fs;
    let attempts = 0, faults = [], blocked = false;
    fs.renameSync = (from, to) => {
      if (from === lock && to.startsWith(join(root, '.sj-lock-release-'))) {
        attempts++;
        const code = blocked ? 'EBUSY' : faults.shift();
        if (code) throw Object.assign(Error(code), { code });
      }
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
    const take = async (fn, path = lock, sync = false) => {
      try { return await withFileLock(path, fn, { ...options, sync }); }
      catch (error) { return error.code; }
    };
    const identity = path => {
      const [name] = fs.readdirSync(path), file = join(path, name);
      return { dirId: fs.statSync(path).ino, name, ownerId: fs.statSync(file).ino,
        bytes: fs.readFileSync(file, 'hex') };
    };
    ${body}
  `], { cwd: root, env: process.env, timeout: 10_000 });
  return JSON.parse(stdout);
}

test('移走写回锁遇到短暂的 EBUSY、EPERM 和 EACCES 时重试且不重复执行回调', async t => {
  const { root, check } = fixture(t);
  const results = await probeLockRelease(root, `
    const results = [];
    for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
      let calls = 0;
      attempts = 0;
      faults = [code, code];
      const result = await take(() => ++calls, lock, code === 'EPERM');
      results.push({ code, result, calls, attempts, held: fs.existsSync(lock) });
    }
    console.log(JSON.stringify(results));
  `);
  check.deepEqual(results, ['EBUSY', 'EPERM', 'EACCES'].map(code =>
    ({ code, result: 1, calls: 1, attempts: 3, held: false })));
});

test('遗弃的写回锁可在同一进程立即恢复，其他活跃锁保持独占', async t => {
  const { root, check } = fixture(t);
  const result = await probeLockRelease(root, `
    const active = join(root, 'active.lock'), callbacks = [];
    const result = await withFileLock(active, async () => {
      const before = identity(active);
      blocked = true;
      const first = await take(() => callbacks.push(1));
      const failed = attempts, abandoned = identity(lock);
      blocked = false;
      const second = await take(async () => {
        callbacks.push(2);
        const current = identity(lock);
        const busy = await take(() => callbacks.push(3), active);
        const reentry = await take(() => callbacks.push(4));
        return { busy, reentry, newOwner: current.name !== abandoned.name };
      });
      return { before, after: identity(active), first, failed, second, callbacks };
    }, options);
    console.log(JSON.stringify({ ...result, held: [lock, active].map(path => fs.existsSync(path)) }));
  `);
  check.equal(result.first, 'EBUSY');
  check.deepEqual(result.second, { busy: 'ETIMEDOUT', reentry: 'ETIMEDOUT', newOwner: true });
  check.equal(result.failed, 6);
  check.deepEqual(result.callbacks, [1, 2]);
  check.deepEqual(result.after, result.before);
  check.deepEqual(result.held, [false, false]);
});

test('过期锁改名后首次读取 reaping 标记遇到 EACCES，重试同一标记且只执行一次回调', async t => {
  const { root, check } = fixture(t);
  const { stdout } = await exec(process.execPath, ['-p', 'process.pid'], { cwd: root });
  const result = await probeLockRelease(root, `
    fs.mkdirSync(lock);
    const file = join(lock, 'owner-f60b2c31-35a0-4129-93f5-bccddeb16f0d.json');
    fs.writeFileSync(file, JSON.stringify({ pid: ${Number(stdout)}, createdAt: Date.now() - 600_000 }));
    const { lstatSync } = fs;
    let claimed, reads = 0, calls = 0, claims = 0;
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (to.startsWith(join(lock, 'reaping-'))) { claimed = to; claims++; }
    };
    fs.lstatSync = (path, opts) => {
      if (path === claimed && ++reads === 1) throw Object.assign(Error('busy'), { code: 'EACCES' });
      return lstatSync(path, opts);
    };
    syncBuiltinESMExports();
    const value = await take(() => ++calls);
    console.log(JSON.stringify({ value, reads, calls, claims, held: fs.existsSync(lock) }));
  `);
  check.equal(result.value, 1);
  check.ok(result.reads >= 2);
  check.equal(result.calls, 1);
  check.equal(result.claims, 1);
  check.equal(result.held, false);
});

test('过期锁移走和回滚均遇到 EPERM，同进程只恢复遗弃的 reaping 锁', t => checkAbandonedReaper(t, false));
test('过期锁改名后读取 reaping 标记持续遇到 EACCES，同进程重试时另一把活跃锁保持独占',
  t => checkAbandonedReaper(t, true));

async function checkAbandonedReaper(t, failStat) {
  const { root, check } = fixture(t);
  const { stdout } = await exec(process.execPath, ['-p', 'process.pid'], { cwd: root });
  const result = await probeLockRelease(root, `
    const original = JSON.stringify({ pid: ${Number(stdout)}, createdAt: Date.now() - 600_000 });
    const active = join(root, 'active.lock'), callbacks = [];
    const id = 'ef6c4d1a-4f39-4a98-8523-de54926d87b4.json';
    for (const dir of [active, lock]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(join(dir, 'owner-' + id), original);
    }
    const expired = identity(lock);
    const { lstatSync } = fs;
    let rollback = 0, denied = 0;
    fs.lstatSync = (path, opts) => {
      if (${failStat} && path.startsWith(join(lock, 'reaping-'))) {
        denied++;
        throw Object.assign(Error('stat denied'), { code: 'EACCES' });
      }
      return lstatSync(path, opts);
    };
    fs.renameSync = (from, to) => {
      if (from === lock && to.startsWith(join(root, '.sj-lock-release-'))) attempts++;
      else if (from.startsWith(join(lock, 'reaping-')) && to.startsWith(join(lock, 'owner-'))) rollback++;
      else return renameSync(from, to);
      throw Object.assign(Error('busy'), { code: 'EPERM' });
    };
    syncBuiltinESMExports();
    const first = await take(() => callbacks.push('unexpected'));
    fs.lstatSync = lstatSync;
    const abandoned = identity(lock);
    // Pause a second real reaper immediately before it moves its directory.
    // Reacquire the abandoned lock while the same PID still owns this other claim.
    let second, before, after;
    fs.renameSync = (from, to) => {
      if (from === active && !before) {
        before = identity(active);
        second = withFileLock(lock, () => {
          callbacks.push('recovered');
          let busy;
          try { withFileLock(active, () => callbacks.push('stolen'), { ...options, sync: true }); }
          catch (error) { busy = error.code; }
          return { busy, held: identity(lock) };
        }, { ...options, sync: true });
        after = identity(active);
      }
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
    const other = await take(() => 'active', active);
    console.log(JSON.stringify({ pid: process.pid, attempts, rollback, denied, first, second, expired, abandoned,
      callbacks, before, after, other, released: !fs.existsSync(lock) && !fs.existsSync(active) }));
  `);
  check.equal(result.first, failStat ? 'EACCES' : 'EPERM');
  check.equal(result.denied, failStat ? 6 : 0);
  check.equal(result.attempts, failStat ? 0 : 6);
  if (failStat) check.equal(result.rollback, 0); // Never roll back an unverified claim.
  else check.ok(result.rollback > 0);
  check.ok(result.abandoned.name.startsWith('reaping-' + result.pid + '-'));
  check.equal(result.abandoned.dirId, result.expired.dirId);
  check.equal(result.abandoned.ownerId, result.expired.ownerId);
  check.equal(result.abandoned.bytes, result.expired.bytes);
  check.equal(result.other, 'active');
  check.ok(result.before.name.startsWith('reaping-' + result.pid + '-'));
  check.deepEqual(result.callbacks, ['recovered']);
  check.equal(result.second.busy, 'ETIMEDOUT');
  check.match(result.second.held.name, /^owner-/);
  check.deepEqual(result.after, result.before);
  check.equal(result.released, true);
}

test('过期锁改名后 reaping 标记被同名同内容的新文件替换，不能回滚或清理新文件', async t => {
  const { root, check } = fixture(t);
  const { stdout } = await exec(process.execPath, ['-p', 'process.pid'], { cwd: root });
  const result = await probeLockRelease(root, `
    fs.mkdirSync(lock);
    const file = join(lock, 'owner-61e6da9b-f19d-46cd-9aaa-000000000000.json');
    fs.writeFileSync(file, JSON.stringify({ pid: ${Number(stdout)}, createdAt: Date.now() - 600_000 }));
    const saved = join(root, 'original'), original = identity(lock);
    let replaced, calls = 0;
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (from !== file || replaced) return;
      renameSync(to, saved);
      fs.copyFileSync(saved, to);
      replaced = identity(lock);
    };
    syncBuiltinESMExports();
    const first = await take(() => ++calls, lock, true);
    const second = await take(() => ++calls);
    console.log(JSON.stringify({ first, second, calls, original, replaced, after: identity(lock) }));
  `);
  check.match(result.replaced.name, /^reaping-/);
  check.equal(result.replaced.bytes, result.original.bytes);
  check.notEqual(result.replaced.ownerId, result.original.ownerId);
  check.equal(result.first, 'ETIMEDOUT');
  check.equal(result.second, 'ETIMEDOUT');
  check.equal(result.calls, 0);
  check.deepEqual(result.after, result.replaced);
});

test('遗弃锁的目录或属主文件被替换后，即使文件名和进程号相同也不能清理', async t => {
  const { root, check } = fixture(t);
  const results = await probeLockRelease(root, `
    const results = [];
    for (const change of ['owner', 'directory']) {
      blocked = true;
      const first = await take(() => 'first');
      blocked = false;
      const original = identity(lock), file = join(lock, original.name);
      const saved = join(root, 'saved-' + change);
      if (change === 'owner') {
        renameSync(file, saved);
        fs.copyFileSync(saved, file);
      } else {
        renameSync(lock, saved);
        fs.mkdirSync(lock);
        renameSync(join(saved, original.name), file);
      }
      const replaced = identity(lock);
      const second = await take(() => 'unexpected');
      const after = fs.existsSync(lock) ? identity(lock) : null;
      results.push({ change, first, second, original, replaced, after });
      if (after) renameSync(lock, join(root, 'kept-' + change));
    }
    console.log(JSON.stringify(results));
  `);
  check.equal(results.length, 2);
  for (const { change, first, second, original, replaced, after } of results) {
    check.equal(first, 'EBUSY');
    check.equal(replaced.dirId === original.dirId, change === 'owner');
    check.equal(replaced.ownerId === original.ownerId, change === 'directory');
    check.equal(replaced.name, original.name);
    check.equal(replaced.bytes, original.bytes);
    check.equal(second, 'ETIMEDOUT');
    check.deepEqual(after, replaced);
  }
});

test('两次清理同一把过期锁时，后到的操作不能移走刚取得的新锁', async t => {
  const { root, check } = fixture(t);
  const lock = join(root, '.sj-writeback.lock');
  const run = body => exec(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { withFileLock } from ${JSON.stringify(entry)};
    const lock = ${JSON.stringify(lock)}, options = { directoryOnly: true, timeoutMs: 0 };
    ${body}
  `], { cwd: root, env: process.env });
  await check.rejects(run('await withFileLock(lock, () => process.exit(71), options);'), { code: 71 });
  const { stdout } = await run(`
    let second, injected = false, finish;
    const events = [], release = new Promise(resolve => { finish = resolve; });
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      if (!injected && from === lock) {
        injected = true;
        // Start the second acquisition after the last stat but before the real rename.
        second = withFileLock(lock, () => { events.push('second'); return release; }, options)
          .catch(error => events.push(error.code));
      }
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
    await withFileLock(lock, () => { events.push('first'); }, options);
    finish();
    await second;
    console.log(JSON.stringify(events.sort()));
  `);
  check.deepEqual(JSON.parse(stdout), ['ETIMEDOUT', 'first']);
  check.equal(existsSync(lock), false);
  // A crash after claiming the expired stamp must not leave a permanent lock.
  await check.rejects(run('await withFileLock(lock, () => process.exit(71), options);'), { code: 71 });
  await check.rejects(run(`
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      if (from === lock) process.exit(72);
      return renameSync(from, to);
    };
    syncBuiltinESMExports();
    await withFileLock(lock, () => process.exit(73), options);
  `), { code: 72 });
  check.equal(await withFileLock(lock, () => 'next', { directoryOnly: true, timeoutMs: 0 }), 'next');
  check.equal(existsSync(lock), false);
});

test('目录锁不回收未知内容，也不会把符号链接当作锁目录', async t => {
  const { root, check } = fixture(t);
  const lock = join(root, '.sj-writeback.lock');
  const options = { directoryOnly: true, timeoutMs: 0, staleMs: 0 };
  const attempt = () => withFileLock(lock, () => check.fail('未知锁不应被替换'), options);
  mkdirSync(lock);
  await check.rejects(attempt(), { code: 'ETIMEDOUT' });
  const name = 'owner-ef6c4d1a-4f39-4a98-8523-de54926d87b4.json';
  put(lock, name, 'user file');
  await check.rejects(attempt(), { code: 'ETIMEDOUT' });
  check.equal(read(lock, name), 'user file');
  const { stdout } = await exec(process.execPath, ['-p', 'process.pid'], { cwd: root, env: process.env });
  put(lock, name, JSON.stringify({ pid: Number(stdout), createdAt: Date.now() - 600_000 }));
  put(lock, 'draft', 'keep');
  await check.rejects(attempt(), { code: 'ETIMEDOUT' });
  check.equal(read(lock, 'draft'), 'keep');
  check.equal(existsSync(join(lock, name)), true);
  const otherLock = join(root, 'replaced.lock');
  let replacement;
  await withFileLock(otherLock, () => {
    replacement = join(otherLock, readdirSync(otherLock)[0]);
    renameSync(replacement, join(root, 'stamp'));
    writeFileSync(replacement, 'new owner file');
  }, options);
  check.equal(text(replacement), 'new owner file');
  if (!windows) {
    const { symlinkSync } = await import('node:fs');
    const moved = join(root, 'other');
    renameSync(lock, moved);
    symlinkSync(moved, lock);
    await check.rejects(attempt(), { preWrite: true, recoveryRequired: false });
    check.ok(lstatSync(lock).isSymbolicLink());
    check.equal(read(moved, 'draft'), 'keep');
    const fifo = join(root, 'pipe.lock');
    await exec('mkfifo', [fifo], { cwd: root, env: process.env });
    check.throws(() => withFileLock(fifo, () => {}, { ...options, sync: true }),
      { preWrite: true, recoveryRequired: false });
    check.ok(lstatSync(fifo).isFIFO());
  }
});

test('撤销前上级目录被换成文件时不写入，恢复目录后可继续撤销', async t => {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task');
  put(originalDir, 'sub/note', 'before');
  const prepared = await prepareFolderOverlay({ originalDir, taskDir, alias: 'docs', revName: 'r1' });
  put(prepared.overlayDir, 'sub/note', 'after');
  const receipt = await writebackThreeWay({ ...prepared, originalDir, backupDir: join(taskDir, 'backup') });
  const sub = join(originalDir, 'sub'), saved = join(root, 'saved');
  renameSync(sub, saved);
  writeFileSync(sub, 'user file');
  await check.rejects(undoWriteback(receipt), error => error.preWrite === true && error.recoveryRequired === false &&
    error.message.includes('sub/note'));
  check.equal(text(sub), 'user file');
  check.equal(read(saved, 'note'), 'after');
  check.equal(existsSync(join(receipt.backupDir, 'undone.json')), false);
  rmSync(sub);
  renameSync(saved, sub);
  check.equal((await undoWriteback(receipt)).ok, true);
  check.equal(read(originalDir, 'sub/note'), 'before');
});

test('撤销已经替换文件后发生异常，保留需要恢复的标记', async t => {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task');
  put(originalDir, 'source.txt', 'before');
  const prepared = await prepareFolderOverlay({ originalDir, taskDir, alias: 'docs', revName: 'r1' });
  put(prepared.overlayDir, 'source.txt', 'after');
  const receipt = await writebackThreeWay({ ...prepared, originalDir, backupDir: join(taskDir, 'backup') });
  const child = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { undoWriteback } from ${JSON.stringify(entry)};
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(join(originalDir, 'source.txt'))}) throw Object.assign(new Error('I/O'), { code: 'EIO' });
    };
    syncBuiltinESMExports();
    try { await undoWriteback(${JSON.stringify(receipt)}); }
    catch (error) { console.log(JSON.stringify({ code: error.code, preWrite: error.preWrite,
      recoveryRequired: error.recoveryRequired })); }
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', child], { cwd: root, env: process.env });
  check.deepEqual(JSON.parse(stdout), { code: 'EIO', recoveryRequired: true });
  check.equal(read(originalDir), 'before');
  check.equal(existsSync(join(receipt.backupDir, 'undone.json')), false);
  check.equal((await undoWriteback(receipt)).ok, true);
});

async function markerFixture(t) {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task');
  put(originalDir, 'source.txt', 'before');
  const prepared = await prepareFolderOverlay({ originalDir, taskDir, alias: 'docs', revName: 'r2' });
  put(prepared.overlayDir, 'source.txt', 'after');
  const receipt = await writebackThreeWay({ ...prepared, originalDir, backupDir: join(taskDir, 'backup'), revName: 'r2' });
  const { backupDir, revName } = receipt;
  const marker = { ok: true, restored: ['source.txt'], conflicts: [], backupDir, originalDir, revName };
  return { root, check, receipt, marker, done: join(backupDir, 'undone.json') };
}

test('撤销完成记录是目录、链接、无效 JSON 或不属于这次写回时拒绝操作并保留原件', async t => {
  const { root, check, receipt, marker, done } = await markerFixture(t);
  const before = files(receipt.originalDir, true);
  const reject = async () => {
    const backup = files(receipt.backupDir, true);
    await check.rejects(undoWriteback(receipt), error =>
      error.message === '撤销完成记录已损坏，请核对原目录和备份。' &&
      error.preWrite !== true && error.recoveryRequired === true);
    check.deepEqual(files(receipt.originalDir, true), before);
    check.deepEqual(files(receipt.backupDir, true), backup);
  };
  mkdirSync(done);
  await reject();
  rmSync(done, { recursive: true });
  if (!windows) {
    const { symlinkSync } = await import('node:fs');
    const target = join(root, 'elsewhere');
    writeFileSync(target, JSON.stringify(marker));
    symlinkSync(target, done);
    await reject();
    check.ok(lstatSync(done).isSymbolicLink());
    rmSync(done);
  }
  writeFileSync(done, '{"ok":');
  await reject();
  const corrupted = Buffer.from(JSON.stringify(marker));
  corrupted[corrupted.indexOf('source.txt')] = 0xff;
  writeFileSync(done, corrupted);
  await reject();
  for (const invalid of [
    null, { ok: true, restored: [], conflicts: [] },
    ...[{ ok: 1 }, { restored: null }, { conflicts: {} }, { conflicts: ['source.txt'] },
      { backupDir: root }, { originalDir: root }, { revName: 'r1' }].map(change => ({ ...marker, ...change })),
  ]) {
    writeFileSync(done, JSON.stringify(invalid));
    await reject();
  }
  rmSync(done);
  check.equal((await undoWriteback(receipt)).ok, true);
  check.equal(read(receipt.originalDir), 'before');
});

test('撤销完成记录标明中断、需要恢复或列出无效路径时，检查和撤销都拒绝且不动文件', async t => {
  const { check, receipt, marker, done } = await markerFixture(t);
  const original = files(receipt.originalDir, true);
  let attempts = 0;
  const observed = {
    ...receipt,
    operations: [...receipt.operations, { action: 'skipped', raw: 'skipped.txt' }],
    // Only the actual undo reads the list of directories it may remove.
    get createdDirs() { attempts++; return receipt.createdDirs; },
  };
  const invalid = error => error.message === '撤销完成记录已损坏，请核对原目录和备份。' &&
    error.recoveryRequired === true && error.preWrite !== true;
  for (const change of [
    { interrupted: true }, { recoveryRequired: true }, { interrupted: 'yes' }, { recoveryRequired: 1 },
    { restored: [null] }, { restored: [42] }, { restored: [''] }, { restored: ['different.txt'] },
    { restored: ['skipped.txt'] }, { restored: ['source.txt', 'source.txt'] },
  ]) {
    writeFileSync(done, JSON.stringify({ ...marker, ...change }));
    const backup = files(receipt.backupDir, true);
    await check.rejects(undoWriteback(observed), invalid);
    check.throws(() => verifyUndoneMarker(done, observed), invalid);
    check.deepEqual(files(receipt.originalDir, true), original);
    check.deepEqual(files(receipt.backupDir, true), backup);
  }
  check.equal(attempts, 0);
  rmSync(done);
  check.deepEqual(await undoWriteback(observed), { ok: true, restored: ['source.txt'], conflicts: [] });
  check.equal(attempts, 1);
  check.equal(read(receipt.originalDir), 'before');
});

test('撤销完成记录与写回清单中出现相同的非法相对路径时仍拒绝撤销', async t => {
  const { check, receipt, marker, done } = await markerFixture(t);
  const before = files(receipt.originalDir, true);
  const invalid = error => error.message === '撤销完成记录已损坏，请核对原目录和备份。' &&
    error.recoveryRequired === true && error.preWrite !== true;
  for (const raw of ['../note', '/absolute', 'sub//name', '.', 'a\0b', '..', 'sub/../note', 'sub/./note',
    'sub/', '\\absolute', 'sub\\name', 'C:/note', 'd:note', '']) {
    const corrupted = { ...receipt, operations: [{ ...receipt.operations[0], raw }] };
    writeFileSync(done, JSON.stringify({ ...marker, restored: [raw] }));
    check.throws(() => verifyUndoneMarker(done, corrupted), invalid, JSON.stringify(raw));
    await check.rejects(undoWriteback(corrupted), invalid, JSON.stringify(raw));
  }
  check.deepEqual(files(receipt.originalDir, true), before);
  const raw = 'sub/文档/笔记.txt';
  const valid = { ...marker, restored: [raw] };
  writeFileSync(done, JSON.stringify(valid));
  check.deepEqual(verifyUndoneMarker(done, { ...receipt, operations: [{ ...receipt.operations[0], raw }] }), valid);
});

test('写回、首次撤销和完成记录校验都拒绝带盘符的相对路径 d:note', async t => {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'assets'), taskDir = join(root, 'task'), backupDir = join(taskDir, 'backup');
  const raw = 'd:note';
  put(originalDir, 'source.txt', 'before');
  const prepared = await prepareFolderOverlay({ originalDir, taskDir });
  put(prepared.overlayDir, 'source.txt', 'after');
  const options = { ...prepared, originalDir, backupDir };
  const before = files(originalDir, true);
  if (!windows) {
    put(prepared.overlayDir, raw, 'new');
    await check.rejects(writebackThreeWay(options), /文件名无效/);
    rmSync(join(prepared.overlayDir, raw));
  }
  await check.rejects(writebackThreeWay({ ...options, tombstones: [raw] }), /文件名无效/);
  check.deepEqual(files(originalDir, true), before);
  check.equal(existsSync(backupDir), false);

  const receipt = await writebackThreeWay(options);
  const after = files(originalDir, true), done = join(backupDir, 'undone.json');
  const corrupted = { ...receipt, operations: [{ ...receipt.operations[0], raw }] };
  for (const invalid of [corrupted, { ...receipt, createdDirs: [raw] }]) {
    await check.rejects(undoWriteback(invalid), { preWrite: true, recoveryRequired: false });
    check.deepEqual(files(originalDir, true), after);
    check.equal(existsSync(done), false);
  }
  writeFileSync(done, JSON.stringify({ ok: true, restored: [raw], conflicts: [], originalDir, backupDir, revName: receipt.revName }));
  check.throws(() => verifyUndoneMarker(done, corrupted), { recoveryRequired: true });
  await check.rejects(undoWriteback(corrupted), { recoveryRequired: true });
  check.deepEqual(files(originalDir, true), after);
  rmSync(done);
  check.deepEqual((await undoWriteback(receipt)).restored, ['source.txt']);
  check.deepEqual((await undoWriteback(receipt)).restored, []);
  check.equal(read(originalDir), 'before');
});

test('撤销完成记录允许空清单，只认写回实际使用的路径', async t => {
  const { check, receipt, marker, done } = await markerFixture(t);
  const empty = { ...marker, restored: [], interrupted: false, recoveryRequired: false };
  writeFileSync(done, JSON.stringify(empty));
  check.deepEqual(verifyUndoneMarker(done, receipt), empty);
  check.deepEqual(await undoWriteback(receipt), { ok: true, restored: [], conflicts: [] });
  check.equal(read(receipt.originalDir), 'after');
  const copied = { ...receipt, operations: [
    { action: 'conflict-copy', path: 'source.txt', raw: 'source.sj-r2.txt' },
  ] };
  writeFileSync(done, JSON.stringify(marker));
  check.throws(() => verifyUndoneMarker(done, copied), { recoveryRequired: true });
  const valid = { ...marker, restored: ['source.sj-r2.txt'] };
  writeFileSync(done, JSON.stringify(valid));
  check.deepEqual(verifyUndoneMarker(done, copied), valid);
});

test('撤销完成记录绑定原目录、备份和版本，重复撤销保留后来修改的文件', async t => {
  const { root, check, receipt, marker, done } = await markerFixture(t);
  check.equal(verifyUndoneMarker(done, receipt), null);
  check.deepEqual(await undoWriteback(receipt), { ok: true, restored: ['source.txt'], conflicts: [] });
  check.deepEqual(JSON.parse(text(done)), marker);
  check.deepEqual(verifyUndoneMarker(done, receipt), marker);
  if (!windows) {
    const { symlinkSync } = await import('node:fs');
    const alias = join(root, 'backup-link');
    symlinkSync(receipt.backupDir, alias, 'dir');
    check.throws(() => verifyUndoneMarker(join(alias, 'undone.json'), receipt), { recoveryRequired: true });
  }
  put(receipt.originalDir, 'source.txt', 'user draft');
  const before = files(receipt.originalDir, true), backup = files(receipt.backupDir, true);
  check.deepEqual(await undoWriteback(receipt), { ok: true, restored: [], conflicts: [] });
  check.deepEqual(files(receipt.originalDir, true), before);
  check.deepEqual(files(receipt.backupDir, true), backup);
});

test('跨项目同名 main、临时挂载、进程并发写入、活跃租约与两阶段回收', async t => {
  const f = fixture(t), { root, dataRoot, store, acquire, release, check } = f;
  const [a, b] = await Promise.all([setup(f, 'projectA'), setup(f, 'projectB')]);
  const scopes = [a, b].map(({ projectKey, ide }, i) => {
    store.saveProjectAssets({ projectKey, sources: [{ alias: 'main', kind: 'git', localPath: ide }] });
    return { projectKey, alias: 'main', matterId: 'matter-' + i };
  });
  const assets = store.setWorkScopes('JW-cross', scopes);
  check.equal(new Set(assets.scopes.map(scope => scope.scopeId)).size, 2);
  check.deepEqual(store.getWorkAssets('JW-cross').scopes.map(scope => store.getProjectAssets(scope.projectKey).sources[0].localPath),
    [a.ide, b.ide]);
  check.equal((await store.preflight(assets.scopes)).ok, true);
  const mount = { alias: 'report', kind: 'folder', localPath: join(root, 'one.xlsx') };
  put(root, 'one.xlsx', 'temporary');
  store.mountAdHoc('JW-temp', mount);
  const temporary = store.getWorkAssets('JW-temp').scopes;
  check.equal(temporary[0].projectKey, undefined);
  check.deepEqual(temporary[0].sources, [mount]);
  check.equal((await store.preflight(temporary)).ok, true);
  check.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  check.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  const workers = 5, perWorker = 30;
  const init = performance.now();
  await Promise.all(Array.from({ length: workers }, (_, worker) => {
    const code = `import { SharedTaskStore } from ${JSON.stringify(entry)};
      const store = new SharedTaskStore({dataRoot:process.env.SUPERJARVIS_DATA_DIR,tmutil:false});
      for(let i=0;i<${perWorker};i++) store.addWorkScope('JW-many',{alias:'w${worker}-'+i});
      store.close();`;
    return exec(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env: process.env });
  }));
  const writeMs = performance.now() - init;
  const written = store.getWorkAssets('JW-many').scopes;
  check.equal(written.length, workers * perWorker);
  check.equal(new Set(written.map(s => s.alias)).size, workers * perWorker);

  const [held, idle] = await Promise.all([acquire(a), acquire(b)]);
  check.notEqual(held.slotPath, idle.slotPath);
  check.notEqual(held.portBase, idle.portBase);
  check.throws(() => store.registerRuntimeRun({ workRef: a.workRef, leaseId: held.leaseId, pid: process.pid, ports: [4318] }));
  check.throws(() => store.registerRuntimeRun({ workRef: a.workRef, leaseId: held.leaseId, pid: process.pid, ports: [idle.portBase] }));
  const token = store.registerRuntimeRun({ workRef: a.workRef, leaseId: held.leaseId, pid: process.pid, ports: [held.portBase] });
  let expiredItem;
  try {
    check.ok(store.getActiveBlockingWork().some(w => w.kind === 'runtime' && w.id === token));
    await check.rejects(release(held), /运行/);
    check.ok(await release(idle));
    put(held.slotPath, 'node_modules/busy.bin', Buffer.alloc(8192));
    const gc = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: 4096, graceMs: 0 });
    check.deepEqual(gc.skipped, [held.slotId]);
    check.equal(gc.queued.length, 1);
    check.equal(gc.queued[0].originalPath, idle.slotPath);
    expiredItem = gc.queued[0];
    check.equal(existsSync(idle.slotPath), false);
    check.equal(existsSync(gc.queued[0].trashPath), true);
    check.equal(read(held.slotPath), 'initial\n');
    check.deepEqual(gc.deleted, []);
  } finally { store.finishRuntimeRun(token); }
  await release(held);
  const second = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER });
  checkExpiry(check, second, [expiredItem]);
  check.equal(second.queued.length, 1);
  check.ok(second.queued[0].deleteAfter >= Date.now() + 86_390_000);
  const again = await acquire(a);
  check.equal(again.slotPath, held.slotPath);
  check.equal(read(again.slotPath), 'initial\n');
  check.equal((await store.runWatermarkGc()).deleted.length, 0);
  const legacy = join(root, 'workspaces');
  for (const name of ['JW-100', 'JW-keep', 'JW-cold', 'org/.dsh']) put(legacy, name + '/info', 'test');
  const options = { activeWorkRefs: ['JW-keep'] };
  check.equal(store.inspectLegacyWorkspaces(legacy).totalBytes, 12);
  check.equal(store.cleanupLegacyWorkspaces(legacy, options).queued.length, 0);
  check.equal(store.cleanupLegacyWorkspaces(legacy, { ...options, dryRun: false }).queued.length, 1);
  check.equal(existsSync(join(legacy, 'JW-cold')), false);
  for (const name of ['JW-100', 'JW-keep', 'org/.dsh']) check.ok(existsSync(join(legacy, name, 'info')));
  check.ok(existsSync(join(dataRoot, '.trash/.metadata_never_index')));
  t.diagnostic(JSON.stringify({ processes: workers, writes: written.length, lost: workers * perWorker - written.length,
    writeMs: ms(writeMs), deletedAfterGrace: second.deleted.length, retained: second.queued.length }));
});

test('本地与 file:// 远端探测、离线回退、环境隔离、缺少 rg 和锁恢复', async t => {
  const { root, dataRoot, store, check } = fixture(t);
  const ide = await project(root, 'remote');
  const remoteUrl = pathToFileURL(ide).href;
  const info = await detectProjectSource(remoteUrl);
  check.equal(info.defaultBranch, 'main');
  check.equal(info.remoteUrl, remoteUrl);
  const hubDir = await ensureBareHub(dataRoot, 'mirror');
  const fresh = await syncRemoteRepo(hubDir, remoteUrl, { branch: 'main' });
  check.equal(fresh.headSha, await head(ide));
  check.equal(fresh.synced, true);
  const source = { kind: 'git', remoteUrl };
  const repos = join(dataRoot, 'repos');
  const before = readdirSync(repos);
  const mounted = await store.preflight([source]);
  check.equal(mounted.ok, true);
  check.equal(mounted.sources[0].headSha, fresh.headSha);
  check.deepEqual(readdirSync(repos), before);
  const saved = { projectId: 'saved', sources: [source] };
  check.equal((await store.preflight([saved])).ok, true);
  check.ok(existsSync(join(repos, 'saved.git')));
  renameSync(ide, join(root, 'disconnected'));
  const fallback = await syncRemoteRepo(hubDir, remoteUrl, { branch: 'main', timeoutMs: 1000 });
  check.equal(fallback.synced, false);
  check.equal(fallback.offlineFallback, true);
  check.equal(fallback.headSha, fresh.headSha);
  check.ok(fallback.warning);
  const draft = await store.preflight([source]);
  check.equal(draft.ok, false);
  check.ok(draft.sources[0].error);
  check.equal(readdirSync(repos).some(name => name.startsWith('source-')), false);
  const disconnected = await store.preflight([saved]);
  check.equal(disconnected.ok, true);
  check.equal(disconnected.warnings.length, 1);
  check.equal(disconnected.sources[0].headSha, fresh.headSha);
  const differentUrl = pathToFileURL(join(root, 'other-missing')).href;
  const different = await syncRemoteRepo(hubDir, differentUrl, { branch: 'main', timeoutMs: 1000 });
  check.equal(different.offlineFallback, true);
  check.equal(different.headSha, null);
  const replaced = await store.preflight([{ projectKey: 'saved', kind: 'git', remoteUrl: differentUrl }]);
  check.equal(replaced.ok, false);
  check.equal(replaced.sources[0].headSha, null);
  check.equal((await store.preflight([{ kind: 'folder', localPath: ide }])).ok, false);
  check.equal((await store.preflight([], { minFreeBytes: Number.MAX_SAFE_INTEGER })).ok, false);
  check.ok(getDiskFreeBytes(root) > 0);

  const folder = join(root, 'local');
  put(folder, 'cafe\u0301.txt', 'hello\nneedle\n');
  put(folder, 'node_modules/ignored', 'needle');
  check.equal((await detectProjectSource(folder)).kind, 'folder');
  const none = resolveRipgrepBinary({ path: '', bundled: false });
  check.equal(none, null);
  const matches = await searchProjectFiles(folder, 'needle', { binary: none });
  check.deepEqual(matches, [{ path: 'café.txt', line: 2, text: 'needle' }]);
  check.deepEqual(await searchProjectFiles(folder, 'needle'), matches);
  const production = join(root, 'production');
  const env = allocateSlotRuntimeEnv(folder, 0, { env: { DSH_HOME: production, PORT: '4318',
    ENDPOINT: 'http://localhost:4318', PLAYWRIGHT_BROWSERS_PATH: join(root, 'browsers') } });
  check.equal(env.PLAYWRIGHT_BROWSERS_PATH, join(root, 'browsers'));
  check.equal(env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1');
  check.equal(env.ENDPOINT, undefined);
  check.equal(env.PORT, '0');
  check.equal(existsSync(production), false);
  check.throws(() => allocateSlotRuntimeEnv(folder, 0, { portBase: 4300 }));
  check.throws(() => allocateSlotRuntimeEnv(folder, 0, { runtimeDir: production, productionDataDir: production }));
  const lock = join(root, 'fetch.lock');
  const child = await exec(process.execPath, ['-e', 'console.log(process.pid)'], { cwd: root });
  writeFileSync(lock, JSON.stringify({ pid: Number(child.stdout) }));
  await withFileLock(lock, async () => {
    await check.rejects(withFileLock(lock, () => {}, { timeoutMs: 25, staleMs: 1 }));
  });
  check.equal(existsSync(lock), false);
  writeFileSync(lock, 'interrupted');
  check.equal(await withFileLock(lock, () => 'recovered', { staleMs: 0 }), 'recovered');
});

test('普通文件和目录发布后与原件隔离，同一任务并发发布不丢版本', async t => {
  const { root, dataRoot, store, check } = fixture(t);
  const sourcePath = join(root, 'draft');
  put(sourcePath, 'notes.md', 'alpha\n');
  put(sourcePath, 'media/图.png', Buffer.from([0, 1, 2]));
  const input = { kind: 'directory', workRef: 'JW-dir', sourcePath, docs: ['notes.md'], media: ['media/图.png'] };
  const r1 = await store.publishRevision(input);
  check.equal(r1.manifestDigest.length, 64);
  put(sourcePath, 'notes.md', 'beta\n');
  put(sourcePath, 'new.md', 'new\n');
  const r2 = await store.publishRevision(input);
  check.equal(read(r1.snapshotDir, 'notes.md'), 'alpha\n');
  check.equal(read(r2.snapshotDir, 'notes.md'), 'beta\n');
  check.notEqual(r1.manifestDigest, r2.manifestDigest);
  const diff = await store.diffRevisions(input.workRef, 'r1', 'r2');
  check.deepEqual(diff.changedFiles.sort(), ['new.md', 'notes.md']);
  check.match(diff.unifiedDiff, /-alpha\n\+beta/);
  const file = { kind: 'file', workRef: 'JW-file', filePath: join(sourcePath, 'notes.md') };
  const second = new SharedTaskStore({ dataRoot, tmutil: false });
  try {
    const versions = await Promise.all([store.publishRevision(file), second.publishRevision(file)]);
    check.deepEqual(versions.map(v => v.revName).sort(), ['r1', 'r2']);
    check.equal(second.listRevisions(file.workRef).length, 2);
    put(sourcePath, 'notes.md', 'changed after delivery');
    for (const v of versions) check.equal(read(v.snapshotDir, 'notes.md'), 'beta\n');
    check.equal(JSON.parse(read(join(dataRoot, 'tasks', file.workRef), 'state.view.json')).revisions.length, 2);
  } finally { second.close(); }
});

test('以磁盘上的实际名称区分项目和任务，禁止同一物理目录重复借用', async t => {
  const f = fixture(t), { check, acquire, dataRoot, store } = f;
  const opts = await setup(f, 'CaseDemo');
  const otherKey = 'casedemo';
  const caseInsensitive = existsSync(join(dataRoot, 'repos', otherKey + '.git'));
  const other = { ...opts, projectKey: otherKey };
  if (caseInsensitive) {
    await check.rejects(ensureBareHub(dataRoot, otherKey), /大小写/);
    await check.rejects(acquire(other), /大小写/);
  }
  const held = await acquire(opts);
  put(held.slotPath, 'user.txt', 'do not clean');
  if (caseInsensitive) {
    await check.rejects(acquire(other), /大小写/);
    await check.rejects(acquire({ ...opts, workRef: 'jw-100' }), /大小写/);
    check.equal(store.getActiveBlockingWork().length, 1);
  } else {
    // On case-sensitive volumes these are distinct, valid repositories.
    const second = await setup(f, otherKey);
    const active = await acquire(second);
    check.notEqual(realpathSync.native(active.slotPath), realpathSync.native(held.slotPath));
    check.equal(store.getActiveBlockingWork().length, 2);
  }
  check.equal(read(held.slotPath, 'user.txt'), 'do not clean');
  check.equal(await head(held.slotPath), opts.commitSha);
  t.diagnostic(JSON.stringify({ caseInsensitive, project: opts.projectKey, otherKey }));
});

test('借槽失败、工作目录被替换及回收目录被替换时保留陌生文件', async t => {
  const f = fixture(t), { root, store, check, dataRoot, acquire, release } = f;
  const opts = await setup(f, 'guard');
  const path = join(dataRoot, 'pool', 'guard', 'slot-0');
  const gc = () => store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, maxPoolBytes: 0, graceMs: 0 });
  put(path, 'user.txt', 'unmanaged');
  const healthy = await acquire(opts);
  check.equal(healthy.slotIndex, 1);
  check.ok(await release(healthy, { remove: true }));
  check.deepEqual(store.getActiveBlockingWork(), []);
  check.deepEqual(store.listRecoveryRequired().map(row => row.slotPath), [path]);
  check.throws(() => store.acknowledgeRecoveredSlot(path), { status: 409 });
  check.equal((await gc()).queued.length, 0);
  check.equal((await gc()).deleted.length, 0);
  check.equal(read(path, 'user.txt'), 'unmanaged');
  renameSync(path, join(root, 'user-folder'));
  check.ok(store.acknowledgeRecoveredSlot(path));

  // Failure after the SQL reservation but before Git creates a worktree.
  await check.rejects(acquire({ ...opts, commitSha: 'not-a-commit' }), /提交编号/);
  check.equal(store.db.prepare('SELECT count(*) AS n FROM slot_leases').get().n, 0);
  const slot = await acquire(opts);
  const saved = join(root, 'actual-slot');
  renameSync(path, saved);
  put(path, 'user.txt', 'replacement');
  put(path, '.git', read(saved, '.git'));
  await check.rejects(release(slot, { remove: true }), /已保留/);
  check.equal(read(path, 'user.txt'), 'replacement');
  check.ok(await release(slot));
  const alternate = await acquire(opts);
  check.notEqual(alternate.slotPath, path);
  check.ok(await release(alternate, { remove: true }));
  check.throws(() => store.acknowledgeRecoveredSlot(path), { status: 409 });
  const refused = await gc();
  check.deepEqual(refused.skipped, [slot.slotId]);
  check.equal(refused.queued.length, 0);
  check.equal(read(path, 'user.txt'), 'replacement');

  renameSync(path, join(root, 'replacement'));
  renameSync(saved, path);
  check.ok(store.acknowledgeRecoveredSlot(path));
  const moved = await gc();
  check.equal(moved.queued.length, 1);
  const item = moved.queued[0];
  renameSync(item.trashPath, join(root, 'old-trash'));
  put(item.trashPath, 'user.txt', 'new contents');
  const guarded = await gc();
  check.ok(guarded.skipped.includes(item.id));
  check.deepEqual(guarded.deleted, []);
  check.equal(read(item.trashPath, 'user.txt'), 'new contents');
  check.equal(read(join(root, 'user-folder'), 'user.txt'), 'unmanaged');
});

test('离线 pip 安装同版本项目时只改源码也会更新，原提交再次借用时直接复用', async t => {
  const f = fixture(t), { check, root, acquire, release } = f;
  const opts = await setup(f, 'python'), { ide, hubDir } = opts;
  put(root, 'metadata/pyproject.toml', '[project]\nname="local-project"\nversion="1.0"\n');
  check.equal((await detectProjectSource(join(root, 'metadata'))).pkgManager, 'pip');
  put(root, 'metadata/uv.lock', 'version = 1\n');
  check.equal((await detectProjectSource(join(root, 'metadata'))).pkgManager, 'uv');
  process.env.PIP_NO_INDEX = '1';
  process.env.PIP_DISABLE_PIP_VERSION_CHECK = '1';
  process.env.PYTHONDONTWRITEBYTECODE = '1';
  put(ide, '.gitignore', '.venv/\nbuild/\n*.egg-info/\n__pycache__/\n');
  put(ide, 'setup.py', "from setuptools import setup\nsetup(name='sjexample', version='1.0', py_modules=['sjexample'])\n");
  const results = [];
  for (const [step, value] of ['first', 'later', 'later'].entries()) {
    if (step < 2) {
      put(ide, 'sjexample.py', "value = '" + value + "'\n");
      await git(ide, 'add', '-A');
      await git(ide, 'commit', '-m', value);
      if (step === 1) check.equal(await git(ide, 'diff', '--name-only', 'HEAD^', 'HEAD'), 'sjexample.py');
    }
    const { headSha: commitSha } = await syncLocalRepo(hubDir, ide);
    const lease = await acquire({ ...opts, commitSha });
    const { slotPath, env, envKey, depsInstalled, installDurationMs } = lease;
    if (step === 0) check.ok(inspectGitWorktreeState(slotPath).ignoredPaths.includes('.venv'));
    const python = join(slotPath, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    // Isolated mode excludes the checkout from sys.path. Only installed code can pass.
    const result = await exec(python, ['-I', '-c', 'import sjexample; print(sjexample.value)'], { cwd: slotPath, env });
    check.equal(result.stdout.trim(), value);
    check.equal(depsInstalled, step < 2);
    if (step === 0) put(slotPath, '.venv/keep.txt', 'same environment');
    else {
      check.equal(read(slotPath, '.venv/keep.txt'), 'same environment');
      check.equal(envKey === results[step - 1].envKey, step === 2);
    }
    if (step === 2) check.equal(installDurationMs, 0);
    results.push({ envKey, installMs: ms(installDurationMs), installedValue: result.stdout.trim() });
    await release(lease);
  }
  t.diagnostic(JSON.stringify(results.map(({ installMs, installedValue }) => ({ installMs, installedValue }))));
});

test('运行数据外置支持嵌套备份目录、指定临时目录和自动选择，进程标识不传给子任务', async t => {
  const f = fixture(t), { root, check } = f;
  const stateDir = join(root, 'production'), dataRoot = join(stateDir, 'backup', 'data');
  const runtimeTmpRoot = join(root, 'isolated');
  const opts = await setup({ root, dataRoot }, 'nested');
  const env = { ...process.env, SUPERJARVIS_DATA_DIR: dataRoot, SUPERJARVIS_RUN_ID: 'parent-run',
    SUPERJARVIS_RUN_TOKEN: 'parent-token', superjarvis_run_token: 'parent-token' };
  const custom = new SharedTaskStore({ dataRoot, stateDir, runtimeTmpRoot, tmutil: false });
  const pools = [
    new WarmSlotPool({ store: custom, env }),
    new WarmSlotPool({ dataRoot, productionDataDir: stateDir, env, tmutil: false }),
    new WarmSlotPool({ dataRoot, stateDir, runtimeTmpRoot, env, tmutil: false }),
  ];
  const paths = new Set();
  try {
    for (const [index, pool] of pools.entries()) {
      const lease = await pool.acquireSlot(opts);
      const isolated = lease.env;
      try {
        check.ok(lease.slotPath.startsWith(dataRoot));
        check.equal(isolated.SUPERJARVIS_RUN_ID, undefined);
        check.equal(isolated.SUPERJARVIS_RUN_TOKEN, undefined);
        check.equal(isolated.superjarvis_run_token, undefined);
        for (const key of ['TMPDIR', 'TEST_DATA_DIR', 'PLAYWRIGHT_USER_DATA_DIR', 'SUPERJARVIS_DATA_DIR', 'DSH_HOME']) {
          check.ok(existsSync(isolated[key]));
          check.ok(!isolated[key].startsWith(stateDir));
          check.equal(isolated[key].startsWith(runtimeTmpRoot), index !== 1);
        }
        paths.add(isolated.TMPDIR);
      } finally { await pool.releaseSlot(lease.leaseId); }
      check.equal(existsSync(isolated.TMPDIR), false);
    }
    check.equal(paths.size, pools.length);
    check.equal(existsSync(join(dataRoot, 'pool', 'nested', 'slot-0', '.sj-runtime')), false);
  } finally {
    for (const pool of pools) pool.close();
    custom.close();
  }
});

test('Git 交付竞态中止、撤销中切换分支、原子引用更新和 Git 拒绝操作后的恢复', async t => {
  const f = fixture(t), { check } = f;
  const opts = await setup(f), { ide, hubDir, workRef, commitSha: start } = opts;
  const dev = await f.acquire(opts);
  put(dev.slotPath, 'source.txt', 'delivery\n');
  const change = await commit(dev.slotPath, 'deliver');
  await pinRevisionRef(hubDir, workRef, 'r1', change.headSha);
  const land = (targetBranch = 'main') => landRevision(hubDir, ide, { ...change, workRef, revName: 'r1', mode: 'merge', targetBranch });
  const undo = receipt => undoLanding(hubDir, ide, receipt);
  const ref = name => git(ide, 'rev-parse', 'refs/heads/' + name);
  // Hold the real next lock so the branch changes after the original head
  // was captured but before any update. No Git commands are stubbed.
  const interrupt = async (lock, action, switchBranch) => {
    let pending;
    await withFileLock(lock, async () => {
      pending = action();
      const deadline = Date.now() + 10_000;
      while (!existsSync(join(hubDir, 'land.lock'))) {
        if (Date.now() >= deadline) throw new Error('没有等到 Git 开始处理版本');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await switchBranch();
    });
    const result = await pending;
    check.equal(result.ok, false);
    check.equal(result.status, 409);
  };
  const fetching = join(hubDir, 'fetch.lock');
  await interrupt(fetching, () => land(), () => git(ide, 'switch', '-c', 'during-land'));
  check.equal(await ref('main'), start);
  check.equal(await ref('during-land'), start);
  check.equal(read(ide), 'initial\n');
  await git(ide, 'switch', 'main');

  await git(ide, 'branch', 'other');
  const userCommit = await git(ide, 'commit-tree', 'HEAD^{tree}', '-p', start, '-m', 'independent update');
  await interrupt(fetching, () => land('other'), () => git(ide, 'update-ref', 'refs/heads/other', userCommit, start));
  check.equal(await ref('other'), userCommit);
  check.equal(await head(ide), start);
  await git(ide, 'branch', 'target');
  const elsewhere = await land('target');
  check.equal(elsewhere.ok, true);
  check.equal(await ref('target'), change.headSha);
  check.equal(await head(ide), start);
  check.equal(read(ide), 'initial\n');
  check.equal((await undo(elsewhere)).undone, true);
  check.equal(await ref('target'), start);

  const hook = join(ide, '.git/hooks/reference-transaction');
  const refuse = () => writeFileSync(hook, '#!/bin/sh\nif test "$1" = prepared; then\n  echo refused >> .git/refused\n  exit 1\nfi\nexit 0\n',
    { mode: 0o755 });
  refuse();
  const rejected = await land();
  check.equal(rejected.ok, false);
  check.equal(rejected.status, 409);
  check.equal(rejected.recoveryRequired, true);
  check.equal(Object.hasOwn(rejected, 'preWrite'), false);
  check.equal(await ref('main'), start);
  check.equal(read(ide), 'initial\n');
  check.equal(await git(ide, 'status', '--porcelain'), '');
  check.ok(existsSync(join(ide, '.git/refused')));
  rmSync(hook);
  const receipt = await land();
  check.equal(receipt.ok, true);
  await interrupt(join(ide, '.git/sj-land.lock'), () => undo(receipt), () => git(ide, 'switch', '-c', 'during-undo'));
  check.equal(await ref('main'), change.headSha);
  check.equal(await ref('during-undo'), change.headSha);
  check.equal(read(ide), 'delivery\n');
  await git(ide, 'switch', 'main');
  refuse();
  check.equal((await undo(receipt)).status, 409);
  check.equal(await ref('main'), change.headSha);
  check.equal(read(ide), 'delivery\n');
  check.equal(await git(ide, 'status', '--porcelain'), '');
  rmSync(hook);
  check.equal((await undo(receipt)).undone, true);
  check.equal(await head(ide), start);
  check.equal(await ref('during-undo'), change.headSha);
  check.equal(read(ide), 'initial\n');
});

test('撤销补丁时区分写入前冲突、实际应用后的分支变化和 Git 异常退出', async t => {
  const f = fixture(t), { root, check } = f;
  const opts = await setup(f), { ide, hubDir, workRef } = opts;
  const { slotPath } = await f.acquire(opts);
  put(slotPath, 'source.txt', 'delivery\n');
  const change = await commit(slotPath, 'deliver patch');
  const land = () => landRevision(hubDir, ide, { ...change, workRef, revName: 'r1', mode: 'patch' });
  await git(ide, 'branch', 'alternate');
  const bin = join(root, 'bin');
  // Run real git apply first. The fixture emulates a non-cooperating editor
  // that changes HEAD despite HEAD.lock, or a process failing after a write.
  put(bin, 'git', `#!/bin/sh
export PATH="$TEST_GIT_PATH"
if test "$1" = apply && test "$3" = --reverse && test "$4" != --check; then
  git "$@" || exit $?
  if test "$TEST_AFTER_APPLY" = switch; then
    printf 'ref: refs/heads/alternate\\n' > .git/HEAD
  else
    exit 128
  fi
  exit 0
fi
exec git "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  process.env.TEST_GIT_PATH = process.env.PATH;
  process.env.PATH = bin + delimiter + process.env.PATH;
  for (const action of ['switch', 'exit']) {
    const receipt = await land();
    check.equal(receipt.ok, true);
    process.env.TEST_AFTER_APPLY = action;
    const undo = () => undoLanding(hubDir, ide, receipt);
    put(ide, 'source.txt', 'user edit\n');
    const before = await undo();
    check.equal(before.ok, false);
    check.equal(before.preWrite, true);
    check.equal(before.recoveryRequired, false);
    check.deepEqual(before.conflicts, ['source.txt']);
    check.equal(read(ide), 'user edit\n');
    put(ide, 'source.txt', 'delivery\n');
    const after = await undo();
    check.equal(after.ok, false);
    check.equal(after.recoveryRequired, true);
    check.equal(Object.hasOwn(after, 'preWrite'), false);
    check.equal(read(ide), 'initial\n');
    check.equal(await git(ide, 'branch', '--show-current'), action === 'switch' ? 'alternate' : 'main');
    check.equal(existsSync(join(ide, '.git/HEAD.lock')), false);
    check.equal(existsSync(join(ide, '.git/index.lock')), false);
    if (action === 'switch') await git(ide, 'switch', 'main');
  }
});

test('撤销合并和独立分支时区分写入前拒绝与 read-tree、update-ref 异常退出', async t => {
  const f = fixture(t), { root, check } = f;
  const opts = await setup(f), { ide, hubDir, workRef } = opts;
  const { slotPath } = await f.acquire(opts);
  put(slotPath, 'source.txt', 'delivery\n');
  const change = await commit(slotPath, 'deliver branch');
  const land = mode => landRevision(hubDir, ide, { ...change, workRef, revName: 'r1', mode });
  const bin = join(root, 'bin');
  put(bin, 'git', `#!/bin/sh
export PATH="$TEST_GIT_PATH"
if test "$1" = "$TEST_GIT_FAIL"; then exit 128; fi
exec git "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  process.env.TEST_GIT_PATH = process.env.PATH;
  process.env.PATH = bin + delimiter + process.env.PATH;
  for (const mode of ['merge', 'branch']) {
    const receipt = await land(mode);
    check.equal(receipt.ok, true);
    const undo = () => undoLanding(hubDir, ide, receipt);
    if (mode === 'merge') put(ide, 'source.txt', 'user edit\n');
    else await git(ide, 'switch', receipt.targetBranch);
    const before = await undo();
    check.equal(before.ok, false);
    check.equal(before.preWrite, true);
    check.equal(before.recoveryRequired, false);
    if (mode === 'merge') put(ide, 'source.txt', 'delivery\n');
    else await git(ide, 'switch', 'main');
    process.env.TEST_GIT_FAIL = mode === 'merge' ? 'status' : 'worktree';
    await check.rejects(undo(), error => error.code === 128 && error.preWrite === true && error.recoveryRequired === false);
    process.env.TEST_GIT_FAIL = mode === 'merge' ? 'read-tree' : 'update-ref';
    const after = await undo();
    delete process.env.TEST_GIT_FAIL;
    check.equal(after.ok, false);
    check.equal(after.recoveryRequired, true);
    check.equal(Object.hasOwn(after, 'preWrite'), false);
    check.equal(await git(ide, 'rev-parse', receipt.targetBranch), change.headSha);
    check.equal((await undo()).undone, true);
  }
});

test('Git 交付文件清单覆盖三种模式，r2 对 r0 应用累计改动，对 r1 只应用增量', async t => {
  const f = fixture(t), { check } = f;
  const opts = await setup(f), { ide, hubDir, workRef, commitSha: taskBaseSha } = opts;
  const { slotPath } = await f.acquire(opts);
  put(slotPath, 'added.txt', 'first delivery\n');
  const first = await commit(slotPath, 'first');
  await pinRevisionRef(hubDir, workRef, 'r1', first.headSha);
  put(slotPath, 'source.txt', 'second delivery\n');
  const second = await commit(slotPath, 'second');
  await pinRevisionRef(hubDir, workRef, 'r2', second.headSha);
  const land = mode => landRevision(hubDir, ide, {
    ...second, workRef, revName: 'r2', taskBaseSha, parentRevSha: first.headSha, mode, targetBranch: 'main',
  });
  for (const initial of [taskBaseSha, first.headSha]) {
    if (initial === first.headSha) {
      const result = await landRevision(hubDir, ide, {
        ...first, workRef, revName: 'r1', taskBaseSha, mode: 'merge', targetBranch: 'main',
      });
      check.equal(result.ok, true);
      check.deepEqual(result.changedFiles, ['added.txt']);
    }
    const expected = initial === taskBaseSha ? ['added.txt', 'source.txt'] : ['source.txt'];
    for (const mode of ['patch', 'merge', 'branch']) {
      const result = await land(mode);
      check.equal(result.ok, true);
      check.equal(result.baseSha, initial);
      check.deepEqual(result.changedFiles, expected);
      if (mode === 'branch') {
        check.equal(await git(ide, 'show', result.targetBranch + ':added.txt'), 'first delivery');
        check.equal(await git(ide, 'show', result.targetBranch + ':source.txt'), 'second delivery');
      } else {
        check.equal(read(ide, 'added.txt'), 'first delivery\n');
        check.equal(read(ide), 'second delivery\n');
      }
      check.equal((await undoLanding(hubDir, ide, result)).undone, true);
      check.equal(await head(ide), initial);
      check.equal(await git(ide, 'status', '--porcelain'), '');
    }
  }
});

test('旧库升级、版本与来源信息一次写入、恢复旧库后跳过已占用的快照和 Git 版本号', async t => {
  const f = fixture(t), { root, store, dataRoot, acquire, check } = f;
  const legacy = join(root, 'old-db');
  mkdirSync(legacy);
  const db = new DatabaseSync(join(legacy, 'hub.sqlite'));
  db.exec(`
    CREATE TABLE revisions (
      workRef TEXT, revName TEXT, ordinal INTEGER, kind TEXT, repoKey TEXT, baseSha TEXT, headSha TEXT, treeSha TEXT,
      snapshotDir TEXT, manifestDigest TEXT, docsJson TEXT, mediaJson TEXT, createdAt INTEGER,
      PRIMARY KEY(workRef,revName), UNIQUE(workRef,ordinal));
    INSERT INTO revisions VALUES ('JW-old','r1',1,'file',NULL,NULL,NULL,NULL,'snapshot','digest','[]','[]',1);
    INSERT INTO revisions VALUES ('JW-history','r1',1,'git-tree','main','original','first','tree1',NULL,NULL,'[]','[]',1);
    INSERT INTO revisions VALUES ('JW-history','r2',2,'git-tree','main','first','second','tree2',NULL,NULL,'[]','[]',2);
    CREATE TABLE slot_leases (
      slotId TEXT PRIMARY KEY, projectKey TEXT, slotIndex INTEGER, slotPath TEXT, leaseId TEXT, workRef TEXT, role TEXT,
      pid INTEGER, heartbeatAt INTEGER, expiresAt INTEGER, portBase INTEGER, lastUsedAt INTEGER, removing INTEGER DEFAULT 0,
      directoryId TEXT);
  `);
  db.close();
  const migrated = new SharedTaskStore({ dataRoot: legacy, tmutil: false });
  try {
    const old = migrated.getRevision('JW-old', 'r1');
    check.deepEqual(old.changedFiles, []);
    check.equal(old.changedFileCount, 0);
    const history = migrated.getRevision('JW-history', 'r2');
    check.equal(history.taskBaseSha, 'original');
    check.equal(history.parentRevSha, 'first');
    for (const name of ['summary', 'taskBaseSha', 'parentRevSha', 'sourceBinding']) check.equal(old[name], null);
    check.ok(migrated.db.prepare('PRAGMA table_info(slot_leases)').all().some(c => c.name === 'ownerStartedAt'));
    put(root, 'old.txt', 'new');
    const r2 = await migrated.publishRevision({ workRef: 'JW-old', kind: 'file', filePath: join(root, 'old.txt') });
    check.equal(r2.revName, 'r2');
    check.deepEqual(r2.changedFiles, ['old.txt']);
  } finally { migrated.close(); }

  const cfg = await setup(f, 'versioned'), { workRef, projectKey, hubDir } = cfg;
  const dev = await acquire(cfg);
  put(dev.slotPath, 'new.txt', 'new');
  const first = await commit(dev.slotPath, 'first');
  const binding = { source: { alias: 'main', projectKey, kind: 'git' }, destination: { path: cfg.ide } };
  const input = { workRef, repoKey: projectKey, kind: 'git-tree', baseSha: first.baseSha, headSha: first.headSha,
    summary: '第一次改动', sourceBinding: binding };
  // The trigger sees the inserted row before COMMIT. A later update cannot satisfy it.
  store.db.exec(`CREATE TEMP TRIGGER complete_revision BEFORE INSERT ON revisions
    WHEN NEW.summary='第一次改动' AND (NEW.sourceBinding IS NULL OR NEW.changedFiles!='["new.txt"]'
      OR NEW.changedFileCount!=1 OR NEW.taskBaseSha IS NULL OR NEW.parentRevSha IS NULL)
    BEGIN SELECT RAISE(ABORT,'missing metadata'); END`);
  const r1 = await store.publishRevision(input);
  check.equal(r1.taskBaseSha, cfg.commitSha);
  check.equal(r1.parentRevSha, cfg.commitSha);
  check.deepEqual(r1.sourceBinding, binding);
  check.deepEqual(r1.changedFiles, ['new.txt']);
  check.equal(r1.changedFileCount, 1);
  check.equal(r1.summary, '第一次改动');
  const snap = join(dataRoot, 'tasks', workRef, 'snapshots', 'r4');
  put(snap, 'keep.txt', 'cold backup');
  await pinRevisionRef(hubDir, workRef, 'r7', r1.headSha);
  await git(hubDir, 'pack-refs', '--all');
  put(dev.slotPath, 'source.txt', 'new content');
  const next = await commit(dev.slotPath, 'next');
  const r8 = await store.publishRevision({ ...input, ...next, changedFiles: ['source.txt'], changedFileCount: 1,
    taskBaseSha: cfg.commitSha, parentRevSha: first.headSha, summary: '再改一次' });
  check.equal(r8.revName, 'r8');
  check.equal(r8.parentRevSha, r1.headSha);
  check.equal(r8.taskBaseSha, cfg.commitSha);
  check.deepEqual(store.listRevisions(workRef), [r1, r8]);
  check.equal(read(snap, 'keep.txt'), 'cold backup');
  const file = join(root, 'old.txt');
  mkdirSync(join(dataRoot, 'tasks', workRef, 'snapshots', 'r10'));
  check.equal((await store.publishRevision({ kind: 'file', filePath: file, workRef })).revName, 'r11');
  store.db.exec(`CREATE TEMP TRIGGER fail_binding AFTER INSERT ON revisions
    WHEN NEW.summary='取消' BEGIN SELECT RAISE(ABORT,'injected rollback'); END`);
  await check.rejects(store.publishRevision({ workRef, kind: 'file', filePath: file, sourceBinding: binding,
    summary: '取消' }), /injected rollback/);
  check.equal(store.getRevision(workRef, 'r12'), null);
  check.equal(existsSync(join(dataRoot, 'tasks', workRef, 'snapshots', 'r12')), false);
});

test('文件夹发布自动算新增、改动和删除，稀疏文件撤销后重开仍能再次写回', async t => {
  const { root, store, check } = fixture(t);
  for (const mode of ['small-snapshot', 'sparse-overlay']) {
    const workRef = 'JW-' + mode;
    const taskDir = join(store.dataRoot, 'tasks', workRef), originalDir = join(root, mode);
    for (const name of ['same', 'update', 'removed']) put(originalDir, name, 'original');
    const prepare = revName => prepareFolderOverlay({ mode, taskDir, originalDir, alias: 'main', revName });
    const overlay = await prepare('r1');
    put(overlay.overlayDir, 'update', 'edited');
    put(overlay.overlayDir, 'new', 'created');
    if (mode === 'small-snapshot') rmSync(join(overlay.overlayDir, 'removed'));
    const tombstones = mode === 'sparse-overlay' ? ['removed'] : [];
    const version = await store.publishRevision({ workRef, kind: 'directory', sourcePath: overlay.overlayDir,
      sourceBinding: { source: { alias: 'main' }, tombstones } });
    check.deepEqual(version.changedFiles, ['new', 'removed', 'update']);
    check.equal(version.changedFileCount, 3);
    check.equal(version.summary, null);
    if (mode !== 'sparse-overlay') continue;
    const write = (prepared, name) => store.writebackThreeWay({ ...prepared, originalDir, workRef,
      revName: 'r1', tombstones, backupDir: join(taskDir, 'backups', name) });
    for (const step of ['once', 'twice']) {
      const current = await prepare(step);
      put(current.overlayDir, 'update', 'edited');
      const receipt = await write(current, step);
      check.deepEqual(receipt.conflicts, []);
      check.equal(read(originalDir, 'update'), 'edited');
      check.equal(existsSync(join(originalDir, 'removed')), false);
      check.equal((await store.undoWriteback(receipt)).ok, true);
      for (const name of ['update', 'removed']) check.equal(read(originalDir, name), 'original');
    }
    put(originalDir, 'update', 'personal');
    const conflict = await write(overlay, 'conflict');
    check.equal(conflict.conflicts[0].path, 'update');
    check.equal(read(originalDir, 'update'), 'personal');
    check.equal(read(originalDir, 'update.sj-r1'), 'edited');
  }
});

test('git diff --no-index 只容忍有输出且仅有 Git 警告的退出码 1', async t => {
  const { root, store, check } = fixture(t);
  const workRef = 'JW-warnings';
  const filePath = join(root, 'warning.txt');
  for (const word of ['before', 'after']) {
    writeFileSync(filePath, word + '\n');
    await store.publishRevision({ workRef, kind: 'file', filePath });
  }
  // Inject the macOS diagnostic at the executable boundary while retaining
  // real Git for all diff data and exit codes.
  const bin = join(root, 'bin'), wrapper = join(bin, 'git');
  const originalPath = process.env.PATH;
  put(bin, 'git', `#!/bin/sh
export PATH="$TEST_GIT_PATH"
echo "git: warning: confstr() failed" >&2
if test "$TEST_GIT_WARNING" = fatal; then echo "fatal: invalid input" >&2; fi
if test "$TEST_GIT_WARNING" = empty; then exit 1; fi
exec git "$@"
`);
  chmodSync(wrapper, 0o755);
  process.env.TEST_GIT_PATH = originalPath;
  process.env.PATH = bin + delimiter + originalPath;
  const diff = () => store.diffRevisions(workRef, 'r1', 'r2');
  try {
    const result = await diff();
    check.deepEqual(result.changedFiles, ['warning.txt']);
    check.match(result.unifiedDiff, /-before\n\+after/);
    process.env.TEST_GIT_WARNING = 'fatal';
    await check.rejects(diff(), /fatal: invalid input/);
    process.env.TEST_GIT_WARNING = 'empty';
    await check.rejects(diff(), /warning: confstr/);
  } finally { process.env.PATH = originalPath; }
});

test('真实进程退出后保护脏文件、未发布提交和未完成创建，区分复用的 PID 与健康租约', async t => {
  const f = fixture(t), { root, store, check } = f;
  const cfg = await setup(f, 'recover');
  store.db.exec(`CREATE TABLE workspace_operations (id TEXT PRIMARY KEY, expected TEXT NOT NULL);
    CREATE TRIGGER workspace_operation_finished AFTER DELETE ON hub_operations
      WHEN NOT EXISTS(SELECT 1 FROM interrupted_operations WHERE id=OLD.id)
      BEGIN DELETE FROM workspace_operations WHERE id=OLD.id; END;`);
  const code = `
    import { SharedTaskStore, WarmSlotPool, inspectDirtyAndCommit } from ${JSON.stringify(entry)};
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const cfg = ${JSON.stringify(cfg)};
    const store = new SharedTaskStore({ tmutil: false });
    const pool = new WarmSlotPool({ store, maxSlots: 5 });
    const slots = [];
    for (const workRef of ['JW-dirty','JW-commit','JW-clean','JW-reused','JW-creating']) {
      const slot = workRef === 'JW-creating'
        ? store.reserveSlot({ ...cfg, workRef, role:'dev', maxSlots:5, leaseMs:60000 })
        : await pool.acquireSlot({ ...cfg, workRef });
      if (workRef === 'JW-dirty') {
        writeFileSync(join(slot.slotPath,'source.txt'), 'uncommitted');
        writeFileSync(join(slot.slotPath,'untracked.txt'), 'new');
      }
      if (workRef === 'JW-commit') {
        writeFileSync(join(slot.slotPath,'source.txt'), 'not published');
        await inspectDirtyAndCommit(slot.slotPath, { message:'local only', commit:true });
      }
      if (workRef === 'JW-reused') writeFileSync(join(slot.slotPath, 'unsaved.txt'), 'keep');
      slots.push([slot.slotId,slot.slotPath,slot.leaseId]);
    }
    for(const kind of ['read','cleanup-legacy','publish','writeback','land','undo']){
      store.db.prepare('INSERT INTO hub_operations VALUES(?,?,?,?,?)').run(kind,kind,'JW-old',process.pid,Date.now());
      store.db.prepare('INSERT INTO workspace_operations VALUES(?,?)').run(kind,JSON.stringify({kind}));
    }
    store.registerRuntimeRun({ workRef:'JW-gone', pid:process.pid });
    console.log(JSON.stringify(slots));
    // Deliberately exit without releasing leases or closing the store.
  `;
  const child = await exec(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env: process.env });
  const [dirty, unpublished, clean, reused, creating] = JSON.parse(child.stdout.trim());
  const rows = store.db.prepare('SELECT * FROM slot_leases').all();
  check.ok(rows.every(row => row.ownerStartedAt > 0 && row.status === 'leased'));
  // Expire the real abandoned leases without a minute-long clock wait. Use
  // this live PID with the previous owner's start time to exercise PID reuse.
  store.db.prepare('UPDATE slot_leases SET expiresAt=0').run();
  store.db.prepare('UPDATE slot_leases SET pid=?,ownerStartedAt=1 WHERE slotId=?').run(process.pid, reused[0]);
  check.deepEqual(store.getActiveBlockingWork(), []);
  const recovery = store.listRecoveryRequired();
  const preserved = recovery.filter(r => r.kind === 'slot');
  check.deepEqual(preserved.map(r => r.slotId).sort(), [dirty, unpublished, reused, creating].map(item => item[0]).sort());
  check.deepEqual(recovery.filter(r => r.kind !== 'slot').map(r => r.kind).sort(), ['land','publish','undo','writeback']);
  check.deepEqual(store.db.prepare('SELECT expected FROM workspace_operations ORDER BY id').all()
    .map(row => JSON.parse(row.expected).kind), ['land','publish','undo','writeback']);
  check.ok(preserved.every(r => r.status === 'recovery-required' && r.recoveryReason));
  check.equal(store.db.prepare('SELECT status FROM slot_leases WHERE slotId=?').get(clean[0]).status, 'available');
  check.equal(store.releaseLease(dirty[2]), false);
  const pool = new WarmSlotPool({ store, maxSlots: 1 });
  const next = await pool.acquireSlot({ ...cfg, workRef: 'JW-next' });
  try {
    check.equal(next.slotId, clean[0]);
    store.db.prepare('UPDATE slot_leases SET expiresAt=0 WHERE leaseId=?').run(next.leaseId);
    check.equal(store.getActiveBlockingWork().length, 1);
    const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
    check.equal(gc.queued.length, 0);
    check.equal(read(dirty[1]), 'uncommitted');
    check.equal(read(dirty[1], 'untracked.txt'), 'new');
    check.equal(read(unpublished[1]), 'not published');
    check.notEqual(await head(unpublished[1]), cfg.commitSha);
    check.equal(read(reused[1], 'unsaved.txt'), 'keep');
  } finally { await pool.releaseSlot(next.leaseId); pool.close(); }
  const checkStore = new SharedTaskStore({ dataRoot: store.dataRoot, tmutil: false });
  try { check.equal(checkStore.listRecoveryRequired().length, 8); }
  finally { checkStore.close(); }
  t.diagnostic(JSON.stringify({ preserved: preserved.length, cleanReused: next.slotId, interruptedWrites: recovery.length - preserved.length }));
});

test('旧目录清理共用锁，保护大小写不同的活跃任务、Git 克隆和嵌套工作树', async t => {
  const { root, dataRoot, store, check } = fixture(t);
  const dir = join(root, 'legacy');
  mkdirSync(dir);
  const repo = await project(dir, 'JW-clone');
  put(dir, 'JW-running/file', 'running');
  put(dir, 'jw-other/file', 'other');
  put(dir, 'JW-tree/.git', 'gitdir: elsewhere');
  put(dir, 'JW-deep/nested/repo/.git/config', 'kept');
  put(dir, 'team/.git', 'gitdir: elsewhere');
  put(dir, 'team/JW-team/file', 'team');
  put(dir, 'JW-free/file', 'free');
  const run = store.registerRuntimeRun({ workRef: 'jw-RUNNING', pid: process.pid });
  const cleanup = () => store.cleanupLegacyWorkspaces(dir, { dryRun: false, activeWorkRefs: ['JW-OTHER'], graceMs: 0 });
  try {
    await withFileLock(join(dataRoot, 'gc.lock'), () => {
      check.throws(cleanup, error => error.status === 409);
      check.equal(read(dir, 'JW-free/file'), 'free');
    });
    const report = cleanup();
    check.deepEqual(report.queued.map(q => q.originalPath), [join(dir, 'JW-free')]);
    check.equal(await git(repo, 'status', '--porcelain'), '');
    for (const rel of ['JW-running/file','jw-other/file','JW-tree/.git','JW-deep/nested/repo/.git/config','team/JW-team/file']) {
      check.ok(existsSync(join(dir, rel)));
    }
    const expiry = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
    check.equal(expiry.poolBytes, null);
    checkExpiry(check, expiry, report.queued);
    check.ok(expiry.freeBytes > 0);
  } finally { store.finishRuntimeRun(run); }
});

test('Windows 分支在无法核实打开句柄时保留未改动的过期目录和队列记录', async t => {
  const { root, store, check } = fixture(t), legacy = join(root, 'legacy');
  put(legacy, 'JW-win/file', 'keep');
  const { queued: [item] } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const before = store.db.prepare('SELECT * FROM trash_queue').get();
  // On POSIX exercise the Windows decision only in an isolated child.
  // Use the native file system and SQLite on either host.
  const code = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { SharedTaskStore } from ${JSON.stringify(entry)};
    const store = new SharedTaskStore({ tmutil: false });
    if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { value: 'win32' });
    const spawn = cp.spawnSync;
    let probes = 0;
    cp.spawnSync = (cmd, ...args) => {
      if (cmd === 'lsof') probes++;
      return spawn(cmd, ...args);
    };
    syncBuiltinESMExports();
    const { deleted, skipped } = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
    store.close();
    console.log(JSON.stringify({ deleted, skipped, probes }));
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env: process.env });
  check.deepEqual(JSON.parse(stdout), { deleted: [], skipped: [item.id], probes: 0 });
  check.deepEqual(store.db.prepare('SELECT * FROM trash_queue').get(), before);
  check.equal(read(item.trashPath, 'file'), 'keep');
  check.deepEqual(readdirSync(dirname(item.trashPath)).filter(name => name.startsWith('.purge-')), []);
});

test('仅清理过期垃圾时跳过全池扫描，低水位回收受批次上限约束', async t => {
  const f = fixture(t), { store, check, acquire, release } = f;
  const cfg = await setup(f, 'gc');
  const leases = await Promise.all(['one','two','three'].map(workRef => acquire({ ...cfg, workRef })));
  for (const slot of leases) await release(slot);
  const first = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0, batchSize: 1 });
  check.equal(first.queued.length, 1);
  check.equal(leases.filter(slot => existsSync(slot.slotPath)).length, 2);
  const second = await store.runWatermarkGc({ minFreeBytes: -1, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  checkExpiry(check, second, first.queued);
  check.equal(second.poolBytes, null);
  check.deepEqual(second.queued, []);
  check.equal(leases.filter(slot => existsSync(slot.slotPath)).length, 2);
});

test('写回进程中途退出时保留完整撤销方案，最后一个文件成功后才标记完成', async t => {
  const { root, check } = fixture(t);
  const originalDir = join(root, 'documents'), taskDir = join(root, 'writeback-task');
  for (const name of ['a.txt', 'b.txt']) put(originalDir, name, 'before');
  const before = files(originalDir);
  const prepared = await prepareFolderOverlay({ originalDir, taskDir, alias: 'docs', revName: 'r1' });
  for (const name of ['a.txt', 'b.txt']) put(prepared.overlayDir, name, 'after');
  const options = { originalDir, ...prepared, backupDir: join(taskDir, 'interrupted') };
  // Exit immediately after the first real replacement, without running the
  // usual exception handler, lock cleanup or any further filesystem writes.
  const child = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    import { writebackThreeWay } from ${JSON.stringify(entry)};
    const options = ${JSON.stringify(options)};
    const targets = new Set(['a.txt','b.txt'].map(name => join(options.originalDir, name)));
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (targets.has(to)) process.exit(73);
    };
    syncBuiltinESMExports();
    await writebackThreeWay(options);
  `;
  await check.rejects(exec(process.execPath, ['--input-type=module', '-e', child],
    { cwd: root, env: process.env }), error => error.code === 73);
  const interrupted = JSON.parse(read(options.backupDir, 'receipt.json'));
  check.equal(interrupted.phase, 'writing');
  check.equal(interrupted.operations.length, 2);
  check.deepEqual(['a.txt', 'b.txt'].map(name => read(originalDir, name)).sort(), ['after', 'before']);
  const undo = await undoWriteback(interrupted);
  check.equal(undo.ok, true);
  check.equal(undo.restored.length, 1);
  check.equal(JSON.parse(read(options.backupDir, 'undone.json')).ok, true);
  check.deepEqual(files(originalDir), before);
  const completed = await writebackThreeWay({ ...options, backupDir: join(taskDir, 'completed') });
  check.equal(completed.phase, 'completed');
  check.deepEqual(JSON.parse(read(completed.backupDir, 'receipt.json')), completed);
  check.deepEqual(['a.txt', 'b.txt'].map(name => read(originalDir, name)), ['after', 'after']);
  check.equal((await undoWriteback(completed)).ok, true);
  check.deepEqual(files(originalDir), before);
});

test('旧工作区在预览、移入回收目录前和到期删除前都能识别嵌套裸仓库', async t => {
  const { root, store, check } = fixture(t);
  const { containsGitRepository } = await import('./index.mjs');
  const { symlinkSync } = await import('node:fs');
  const dir = join(root, 'legacy'), path = rel => join(dir, rel);
  const source = await project(root), mirror = path('JW-mirror/vendor/mirror.git');
  await git(root, 'clone', '--bare', source, mirror);
  const saved = files(mirror);
  await git(root, 'init', '--bare', path('team'));
  put(dir, 'team/JW-child/data', 'inside bare repository');
  for (const name of ['JW-pointer', 'JW-broken']) {
    put(dir, name + '/sub/data', 'keep');
    symlinkSync(path('missing'), path(name + '/sub/' + (name === 'JW-pointer' ? '.git' : 'broken')), 'file');
  }
  for (const name of ['JW-free', 'JW-arrival', 'JW-expiry']) put(dir, name + '/HEAD', 'ordinary');
  check.equal(containsGitRepository(mirror), true);
  check.equal(containsGitRepository(path('JW-mirror')), true);
  check.equal(containsGitRepository(path('JW-free')), false);
  check.equal(containsGitRepository(path('missing')), true);
  const preview = store.inspectLegacyWorkspaces(dir);
  check.deepEqual(preview.entries.filter(e => e.gitProtected).map(e => e.workRef).sort(),
    ['JW-broken', 'JW-child', 'JW-mirror', 'JW-pointer']);
  check.deepEqual(store.cleanupLegacyWorkspaces(dir).candidates.map(e => e.workRef).sort(),
    ['JW-arrival', 'JW-expiry', 'JW-free']);

  // Install another real mirror after inspection, when the queue intent is recorded.
  const staged = join(root, 'staged');
  await git(root, 'clone', '--bare', source, staged);
  store.db.function('deliver_mirror', () => {
    renameSync(staged, path('JW-arrival/mirror'));
    return 1;
  });
  store.db.exec(`CREATE TEMP TRIGGER deliver_after_preview AFTER INSERT ON trash_queue
    WHEN NEW.workRef='JW-arrival' BEGIN SELECT deliver_mirror(); END`);
  const { queued } = store.cleanupLegacyWorkspaces(dir, { dryRun: false, graceMs: 0 });
  check.deepEqual(queued.map(e => e.originalPath).sort(), [path('JW-expiry'), path('JW-free')]);
  const old = queued.find(e => e.originalPath === path('JW-expiry'));
  const late = join(old.trashPath, 'vendor', 'mirror.git');
  await git(root, 'clone', '--bare', source, late);
  const gc = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  checkExpiry(check, gc, queued.filter(e => e !== old), [old]);
  check.deepEqual(store.db.prepare('SELECT id FROM trash_queue ORDER BY id').all().map(row => row.id), gc.skipped.sort());
  check.deepEqual(files(mirror), saved);
  for (const repo of [mirror, path('JW-arrival/mirror'), late]) {
    check.equal(await head(repo), await head(source));
    check.equal(await git(repo, 'show', 'HEAD:source.txt'), 'initial');
  }
  check.equal(read(dir, 'team/JW-child/data'), 'inside bare repository');
  for (const name of ['JW-pointer', 'JW-broken']) check.equal(read(dir, name + '/sub/data'), 'keep');
});

test('固定 Git 目标在工作树锁内逐项核对分支、提交与检出状态', async t => {
  const f = fixture(t), { check } = f;
  const opts = await setup(f), { hubDir, ide, workRef, commitSha } = opts;
  const { slotPath } = await f.acquire(opts);
  put(slotPath, 'source.txt', 'delivered\n');
  const change = await commit(slotPath, 'delivered');
  const land = options => landRevision(hubDir, ide, {
    ...change, workRef, revName: 'r1', mode: 'merge', targetBranch: 'main',
    expectedBranch: 'main', expectedHead: commitSha, expectedCheckedOut: true, ...options,
  });
  for (const changeToTarget of [
    { expectedBranch: 'different' }, { expectedHead: change.headSha }, { expectedHead: null },
    { expectedCheckedOut: false }, { mode: 'patch', expectedHead: change.headSha },
    { mode: 'branch', expectedBranch: 'sj/' + workRef, expectedCheckedOut: false, expectedHead: commitSha },
  ]) {
    const result = await land(changeToTarget);
    check.equal(result.status, 409);
    check.equal(result.ok, false);
    check.equal(await head(ide), commitSha);
    check.equal(read(ide), 'initial\n');
    check.equal(await git(ide, 'branch', '--list', 'sj/' + workRef), '');
  }
  // Change only the checkout while the writer waits for the worktree lock.
  // The target ref and its commit remain unchanged, even across the switch.
  let pending;
  await withFileLock(join(ide, '.git/sj-land.lock'), async () => {
    pending = land({});
    const deadline = Date.now() + 10_000;
    while (!existsSync(join(hubDir, 'land.lock'))) {
      if (Date.now() >= deadline) throw new Error('没有等到 Git 开始处理版本。');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await git(ide, 'switch', '-c', 'elsewhere');
  });
  check.equal((await pending).status, 409);
  check.equal(await git(ide, 'rev-parse', 'main'), commitSha);
  check.equal(await git(ide, 'branch', '--show-current'), 'elsewhere');
  check.equal(read(ide), 'initial\n');
  // The expected commit refers to the target even if HEAD is somewhere else.
  await git(ide, 'commit', '--allow-empty', '-m', 'separate head');
  const result = await land({ expectedCheckedOut: false });
  check.equal(result.ok, true);
  check.equal(await git(ide, 'rev-parse', 'main'), change.headSha);
  check.equal((await undoLanding(hubDir, ide, result)).undone, true);
});

test('未检出分支更新后被另一工作树检出，保留分支及文件并明确提示恢复', async t => {
  const f = fixture(t), { check, root } = f;
  const opts = await setup(f), { hubDir, ide, workRef, commitSha } = opts;
  const { slotPath } = await f.acquire(opts);
  put(slotPath, 'source.txt', 'delivered\n');
  const change = await commit(slotPath, 'delivered');
  const other = join(root, 'second-worktree');
  await git(ide, 'worktree', 'add', '--detach', other, commitSha);
  await git(ide, 'branch', 'target');
  await git(ide, 'branch', 'reverse');
  const land = (mode, branch) => landRevision(hubDir, ide, {
    ...change, workRef, revName: 'r1', mode, targetBranch: branch, expectedBranch: branch,
    expectedHead: mode === 'branch' ? null : commitSha, expectedCheckedOut: false,
  });
  const receipt = await land('merge', 'reverse');
  check.equal(receipt.ok, true);
  // The "committed" hook runs strictly after Git installed the new ref and
  // before update-ref returns. Use another real worktree to win that race.
  const hook = join(ide, '.git/hooks/reference-transaction');
  process.env.SJ_TEST_WORKTREE = other;
  writeFileSync(hook, [
    '#!/bin/sh',
    'test "$1" = committed || exit 0',
    'grep -Fq " refs/heads/$SJ_TEST_BRANCH" || exit 0',
    'unset GIT_DIR GIT_COMMON_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX',
    'git -C "$SJ_TEST_WORKTREE" -c core.hooksPath=/dev/null switch "$SJ_TEST_BRANCH"',
  ].join('\n') + '\n', { mode: 0o755 });
  for (const [mode, branch] of [['merge', 'target'], ['branch', 'sj/' + workRef], ['undo', 'reverse']]) {
    process.env.SJ_TEST_BRANCH = branch;
    const result = mode === 'undo' ? await undoLanding(hubDir, ide, receipt) : await land(mode, branch);
    const expected = mode === 'undo' ? commitSha : change.headSha;
    const previous = mode === 'branch' ? null : mode === 'undo' ? change.headSha : commitSha;
    check.equal(result.ok, false);
    check.equal(result.status, 409);
    check.equal(result.recoveryRequired, true);
    check.equal(Object.hasOwn(result, 'preWrite'), false);
    check.match(result.reason, /检出/);
    check.equal(result.refUpdated, true);
    check.equal(result.beforeHead, previous);
    check.equal(result.afterHead, expected);
    check.equal(result.updatedHead, expected);
    check.equal(await git(ide, 'rev-parse', branch), expected);
    check.equal(await git(other, 'branch', '--show-current'), branch);
    check.equal(await head(other), expected);
    check.equal(read(other), mode === 'undo' ? 'initial\n' : 'delivered\n');
    check.equal(await git(other, 'status', '--porcelain'), '');
    check.equal(await head(ide), commitSha);
    check.equal(read(ide), 'initial\n');

    // Reopen the serialized record. Only the real post-write conflict may
    // be undone, and only while no checkout depends on the recorded value.
    process.env.SJ_TEST_BRANCH = 'disabled';
    const saved = { ...JSON.parse(JSON.stringify(result)), interrupted: true, warning: '先前的提示' };
    const undo = record => undoLanding(hubDir, ide, record);
    await check.rejects(undo({ ...saved, refUpdated: false }), /请提供/);
    await check.rejects(undo({ ...saved, updatedHead: previous }), /不完整/);
    const busy = await undo(saved);
    check.equal(busy.ok, false);
    check.equal(busy.status, 409);
    check.equal(busy.preWrite, true);
    check.equal(busy.recoveryRequired, false);
    check.equal(Object.hasOwn(busy, 'interrupted'), false);
    check.match(busy.warning, /工作区使用/);
    check.match(busy.reason, /工作区使用/);
    check.equal(saved.recoveryRequired, true);
    check.equal(saved.interrupted, true);
    check.equal(saved.warning, '先前的提示');
    check.equal(await head(other), expected);
    check.equal(await git(other, 'status', '--porcelain'), '');
    await git(other, 'switch', '--detach', expected);
    const ref = 'refs/heads/' + branch;
    const advanced = await git(ide, 'commit-tree', expected + '^{tree}', '-p', expected, '-m', 'independent');
    await git(ide, 'update-ref', ref, advanced, expected);
    const moved = await undo(saved);
    check.equal(moved.ok, false);
    check.equal(moved.status, 409);
    check.equal(moved.preWrite, true);
    check.equal(moved.recoveryRequired, false);
    check.equal(Object.hasOwn(moved, 'interrupted'), false);
    check.match(moved.warning, /分支已变化/);
    check.match(moved.reason, /分支已变化/);
    check.equal(await git(ide, 'rev-parse', ref), advanced);
    await git(ide, 'update-ref', ref, expected, advanced);
    const restored = await undo(saved);
    check.equal(restored.ok, true);
    check.equal(restored.undone, true);
    check.equal(restored.recoveryRequired, false);
    check.equal(Object.hasOwn(restored, 'interrupted'), false);
    check.equal(Object.hasOwn(restored, 'warning'), false);
    check.equal(restored.status, undefined);
    if (previous === null) check.equal(await git(ide, 'branch', '--list', branch), '');
    else check.equal(await git(ide, 'rev-parse', ref), previous);
    check.equal(await head(other), expected);
    check.equal(await head(ide), commitSha);
    check.equal(read(ide), 'initial\n');
  }
});

test('Git 中断检查识别私有索引 read-tree 改写、未跟踪文件和独立工作树索引锁', async t => {
  const f = fixture(t), { check, root } = f;
  const ide = await project(root);
  const start = await head(ide);
  put(ide, 'source.txt', 'next\n');
  await git(ide, 'commit', '-am', 'next');
  const next = await head(ide);
  await git(ide, 'switch', '-c', 'original', start);
  const clean = { branch: 'original', head: start, dirty: false, hasIndexLock: false, ignoredPaths: [], registeredSubmodules: [] };
  check.deepEqual(inspectGitWorktreeState(ide), clean);
  const lock = join(ide, '.git/index.lock');
  writeFileSync(lock, readFileSync(join(ide, '.git/index')));
  const env = { GIT_INDEX_FILE: lock };
  check.deepEqual(inspectGitWorktreeState(ide), { ...clean, hasIndexLock: true });
  await gitRun(ide, ['update-index', '--refresh'], { env });
  await gitRun(ide, ['read-tree', '-m', '-u', start, next], { env });
  check.equal(read(ide), 'next\n');
  check.deepEqual(inspectGitWorktreeState(ide), { ...clean, dirty: true, hasIndexLock: true });
  rmSync(lock);
  check.deepEqual(inspectGitWorktreeState(ide), { ...clean, dirty: true });
  await git(ide, 'restore', 'source.txt');
  put(ide, 'untracked/notes.txt', 'draft');
  check.deepEqual(inspectGitWorktreeState(ide), { ...clean, dirty: true });
  const linked = join(root, 'linked');
  await git(ide, 'worktree', 'add', '--detach', linked, start);
  put(await git(linked, 'rev-parse', '--absolute-git-dir'), 'index.lock', '');
  check.deepEqual(inspectGitWorktreeState(linked), { ...clean, branch: null, hasIndexLock: true });
  check.equal(inspectGitWorktreeState(ide).hasIndexLock, false);
});

test('实际还原旧 hub.sqlite 后，借槽和回收都保留未提交、未跟踪、未发布和未登记的工作树', async t => {
  const { root, check } = fixture(t);
  const dataRoot = join(root, 'restored'), file = join(dataRoot, 'hub.sqlite'), backup = join(root, 'old.sqlite');
  const cfg = await setup({ root, dataRoot }, 'restore');
  const open = () => new SharedTaskStore({ dataRoot, tmutil: false });
  const old = open(), originalPool = new WarmSlotPool({ store: old });
  const slots = [];
  try {
    for (let i = 0; i < 3; i++) slots.push(await originalPool.acquireSlot(cfg));
    for (const slot of slots) await originalPool.releaseSlot(slot.leaseId);
    old.db.prepare('VACUUM INTO ?').run(backup);
  } finally { originalPool.close(); old.close(); }

  // The newer process leaves four leases, including one created after the
  // backup. Close SQLite to checkpoint the WAL, then exit without releasing.
  const child = `
    import { SharedTaskStore, WarmSlotPool, inspectDirtyAndCommit } from ${JSON.stringify(entry)};
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const store = new SharedTaskStore({dataRoot: ${JSON.stringify(dataRoot)}, tmutil:false});
    const pool = new WarmSlotPool({store, maxSlots:4});
    const paths = [];
    for (let i=0; i<4; i++) paths.push((await pool.acquireSlot(${JSON.stringify(cfg)})).slotPath);
    writeFileSync(join(paths[0], 'source.txt'), 'edited since backup');
    writeFileSync(join(paths[1], 'new.txt'), 'untracked since backup');
    writeFileSync(join(paths[2], 'source.txt'), 'committed since backup');
    const { headSha } = await inspectDirtyAndCommit(paths[2], {commit:true, message:'unpublished'});
    writeFileSync(join(paths[3], 'unregistered.txt'), 'not in backup');
    store.close();
    console.log(JSON.stringify({paths, headSha}));
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', child], { cwd: root, env: process.env });
  const { paths, headSha } = JSON.parse(stdout);
  check.deepEqual(paths.slice(0, 3), slots.map(s => s.slotPath));
  check.notEqual(headSha, cfg.commitSha);
  const newer = new DatabaseSync(file);
  check.equal(newer.prepare("SELECT count(*) AS n FROM slot_leases WHERE status='leased'").get().n, 4);
  newer.close();
  const contents = paths.map(path => files(path));
  const gcOptions = { minFreeBytes: Number.MAX_SAFE_INTEGER, maxPoolBytes: 0, graceMs: 0, batchSize: 10 };
  for (const first of ['gc', 'acquire']) {
    check.equal(existsSync(file + '-wal'), false);
    check.equal(existsSync(file + '-shm'), false);
    copyFileSync(backup, file);
    check.deepEqual(readFileSync(file), readFileSync(backup));
    const store = open(), pool = new WarmSlotPool({ store, maxSlots: 1 });
    let leased;
    try {
      const rows = store.db.prepare('SELECT * FROM slot_leases ORDER BY slotIndex').all();
      check.equal(rows.length, 3);
      check.ok(rows.every(r => r.status === 'available' && !r.leaseId && r.initialSha === cfg.commitSha));
      if (first === 'gc') {
        const gc = await store.runWatermarkGc(gcOptions);
        check.deepEqual(gc.queued, []);
        check.deepEqual(gc.skipped.sort(), ['restore:0', 'restore:1', 'restore:2', 'restore:3']);
      } else {
        leased = await pool.acquireSlot({ ...cfg, workRef: 'JW-next' });
        check.equal(leased.slotIndex, 4);
        check.equal(read(leased.slotPath), 'initial\n');
        check.equal(store.acknowledgeRecoveredSlot(leased.slotPath), false);
      }
      const pending = store.listRecoveryRequired();
      check.deepEqual(pending.map(row => row.slotPath).sort(), paths);
      check.ok(pending.every(row => row.status === 'recovery-required' && !row.leaseId && row.recoveryReason));
      check.equal(pending.find(row => row.slotIndex === 3).directoryId, null);
      const retry = await store.runWatermarkGc(gcOptions);
      check.deepEqual(retry.queued, []);
      check.deepEqual(retry.deleted, []);
      check.deepEqual(paths.map(path => files(path)), contents);
      check.equal(await head(paths[2]), headSha);
      check.equal(read(paths[0]), 'edited since backup');
      check.equal(read(paths[1], 'new.txt'), 'untracked since backup');
      check.equal(read(paths[3], 'unregistered.txt'), 'not in backup');
      if (first === 'gc') continue;
      for (const path of paths) check.throws(() => store.acknowledgeRecoveredSlot(path), { status: 409 });
      check.deepEqual(paths.map(path => files(path)), contents);
      await pool.releaseSlot(leased.leaseId, { remove: true });
      leased = null;
      // Deliver the original work, then explicitly acknowledge it. Another
      // user's next checkout must not erase the published revision.
      const saved = await commit(paths[0], 'recover draft');
      const published = await store.publishRevision({ ...saved, kind: 'git-tree', repoKey: cfg.projectKey, workRef: cfg.workRef });
      check.equal(pool.acknowledgeRecoveredSlot(paths[0]), true);
      check.equal(store.acknowledgeRecoveredSlot(paths[0]), false);
      check.equal(store.listRecoveryRequired().length, 3);
      leased = await pool.acquireSlot({ ...cfg, workRef: 'JW-after' });
      check.equal(leased.slotPath, paths[0]);
      check.equal(read(leased.slotPath), 'initial\n');
      check.equal(await git(cfg.hubDir, 'show', published.headSha + ':source.txt'), 'edited since backup');
      check.deepEqual(paths.slice(1).map(path => files(path)), contents.slice(1));
    } finally {
      if (leased) await pool.releaseSlot(leased.leaseId);
      pool.close();
      store.close();
    }
  }
  t.diagnostic(JSON.stringify({ restoredDatabaseCopies: 2, staleAvailable: 3, unregistered: 1, preservedPerPass: 4 }));
});


test('租约已分配或回收已登记后才出现的新改动也会被保留', async t => {
  const f = fixture(t), { check, store, acquire, release } = f;
  const cfg = await setup(f, 'late');
  const first = await acquire(cfg);
  await release(first);
  // Write between the reservation's read-only check and the checkout, then
  // repeat at the boundary between measuring and moving an eviction victim.
  store.db.function('late_edit', (dir, name) => {
    put(dir, name, 'changed after first check');
    return 1;
  });
  store.db.exec(`CREATE TEMP TRIGGER late_lease AFTER UPDATE OF status ON slot_leases
    WHEN OLD.status='available' AND NEW.status='leased'
    BEGIN SELECT late_edit(NEW.slotPath, 'source.txt'); END`);
  const next = await acquire(cfg);
  check.equal(next.slotIndex, 1);
  check.equal(read(first.slotPath), 'changed after first check');
  check.equal(read(next.slotPath), 'initial\n');
  check.deepEqual(store.listRecoveryRequired().map(r => r.slotId), [first.slotId]);
  await release(next);
  store.db.exec(`CREATE TEMP TRIGGER late_gc AFTER INSERT ON trash_queue WHEN NEW.kind='slot'
    BEGIN SELECT late_edit(NEW.originalPath, 'extra.txt'); END`);
  const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
  check.deepEqual(gc.queued, []);
  check.deepEqual(gc.skipped.sort(), [first.slotId, next.slotId]);
  check.deepEqual(store.listRecoveryRequired().map(r => r.slotId).sort(), [first.slotId, next.slotId]);
  check.equal(store.db.prepare('SELECT count(*) AS n FROM trash_queue').get().n, 0);
  check.equal(read(next.slotPath, 'extra.txt'), 'changed after first check');
  check.equal(read(first.slotPath), 'changed after first check');
  check.deepEqual(store.getActiveBlockingWork(), []);
});

test('Git 状态检查遇到未读目录警告时保留槽位，即使命令返回成功', async t => {
  const f = fixture(t), { root, check, store, acquire, release } = f;
  const cfg = await setup(f, 'unreadable');
  const saved = await acquire(cfg);
  await release(saved);
  const bin = join(root, 'bin');
  // Inject just the diagnostic, using the original Git for every command.
  put(bin, 'git', `#!/bin/sh
export PATH="$TEST_GIT_PATH"
if test "$1" = status; then echo "$TEST_STATUS_DIAGNOSTIC" >&2; fi
exec git "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  process.env.TEST_GIT_PATH = process.env.PATH;
  process.env.PATH = bin + delimiter + process.env.PATH;
  process.env.TEST_STATUS_DIAGNOSTIC = 'git: warning: confstr() failed';
  check.equal(inspectGitWorktreeState(saved.slotPath).dirty, false);
  process.env.TEST_STATUS_DIAGNOSTIC = "warning: could not open directory 'draft/': Permission denied";
  check.throws(() => inspectGitWorktreeState(saved.slotPath), { status: 409 });
  const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
  check.deepEqual(gc.queued, []);
  check.deepEqual(store.listRecoveryRequired().map(row => row.slotId), [saved.slotId]);
  check.equal(read(saved.slotPath), 'initial\n');
  process.env.PATH = process.env.TEST_GIT_PATH;
  check.equal(store.acknowledgeRecoveredSlot(saved.slotPath), true);
  check.equal((await acquire(cfg)).slotPath, saved.slotPath);
});


test('按编号列出和确认待恢复的工作目录，拒绝无效编号、丢失的记录、未保存改动和并发确认', async t => {
  const f = fixture(t), { root, dataRoot, store, check, acquire, release } = f;
  const cfg = await setup(f, 'by-id');
  const slot = await acquire(cfg);
  const confirm = id => store.acknowledgeRecoveredSlotById(id);
  check.deepEqual(store.listRecoverySlots(), []);
  for (const id of [null, 0, {}, '', '  ']) check.throws(() => confirm(id), { status: 400 });
  check.throws(() => confirm('missing'), { status: 404, message: /找不到/ });
  check.throws(() => confirm(slot.slotId), { status: 404 });
  put(slot.slotPath, 'draft.txt', 'unsaved');
  await release(slot);
  const missing = join(dirname(slot.slotPath), 'slot-1');
  put(missing, 'notes.txt', 'unregistered');
  const healthy = await acquire(cfg);
  check.equal(healthy.slotIndex, 2);
  store.db.exec(`UPDATE slot_leases SET lastUsedAt=100+slotIndex WHERE status='recovery-required';
    INSERT INTO interrupted_operations VALUES ('write-1','writeback','JW-old',10,99)`);
  const pending = store.listRecoverySlots();
  check.deepEqual(pending, [
    { slotId: 'by-id:1', projectKey: cfg.projectKey, slotIndex: 1, workRef: null,
      status: 'recovery-required', recoveryReason: pending[0].recoveryReason, lastUsedAt: 101 },
    { slotId: slot.slotId, projectKey: cfg.projectKey, slotIndex: 0, workRef: cfg.workRef,
      status: 'recovery-required', recoveryReason: pending[1].recoveryReason, lastUsedAt: 100 },
  ]);
  check.ok(pending.every(row => typeof row.recoveryReason === 'string' && row.recoveryReason.length > 0));
  check.throws(() => confirm(slot.slotId), { status: 409 });
  check.throws(() => confirm('by-id:1'), { status: 409 });
  check.deepEqual(store.listRecoverySlots(), pending);
  renameSync(join(slot.slotPath, 'draft.txt'), join(root, 'draft.txt'));
  check.deepEqual(confirm(slot.slotId), { acknowledged: true, slotId: slot.slotId });
  check.equal(read(root, 'draft.txt'), 'unsaved');
  check.throws(() => confirm(slot.slotId), { status: 404 });
  renameSync(missing, join(root, 'saved'));
  // Complete a real second confirmation between the ID lookup and the
  // guarded path check on the first connection.
  class ConcurrentStore extends SharedTaskStore {
    acknowledgeRecoveredSlot(path) {
      check.equal(path, missing);
      check.deepEqual(confirm('by-id:1'), { acknowledged: true, slotId: 'by-id:1' });
      return super.acknowledgeRecoveredSlot(path);
    }
  }
  const other = new ConcurrentStore({ dataRoot, tmutil: false });
  try { check.throws(() => other.acknowledgeRecoveredSlotById('by-id:1'), { status: 409 }); }
  finally { other.close(); }
  check.equal(read(root, 'saved/notes.txt'), 'unregistered');
  check.deepEqual(store.listRecoverySlots(), []);
  check.deepEqual(store.listRecoveryRequired().map(item => item.id), ['write-1']);
  check.equal((await acquire(cfg)).slotId, slot.slotId);
});

test('裸仓缺少 config 仍受保护，旧工作区预览和清理均保留全部对象', async t => {
  const { root, check, store } = fixture(t);
  const { containsGitRepository } = await import('./index.mjs');
  const ide = await project(root);
  const legacy = join(root, 'legacy'), ticket = join(legacy, 'JW-restoring');
  const mirror = join(ticket, 'vendor', 'mirror.git');
  await git(root, 'clone', '--bare', ide, mirror);
  rmSync(join(mirror, 'config'));
  const before = files(mirror);
  check.ok(containsGitRepository(mirror));
  check.ok(containsGitRepository(ticket));
  check.equal(store.inspectLegacyWorkspaces(legacy).entries[0].gitProtected, true);
  check.deepEqual(store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 }).queued, []);
  check.deepEqual(files(mirror), before);
  check.equal(await head(mirror), await head(ide));
});

test('实际还原空闲槽位数据库后，复用和 GC 都保留被忽略的草稿、裸仓和依赖目录中的仓库', async t => {
  const { root, check } = fixture(t);
  const dataRoot = join(root, 'restored'), file = join(dataRoot, 'hub.sqlite'), backup = join(root, 'idle.sqlite');
  const cfg = await setup({ root, dataRoot }, 'ignored');
  put(cfg.ide, '.gitignore', read(cfg.ide, '.gitignore') + '.artifacts/\nvendor/mirror.git/\n');
  await git(cfg.ide, 'commit', '-am', 'ignore local artifacts and mirrors');
  cfg.commitSha = (await syncLocalRepo(cfg.hubDir, cfg.ide)).headSha;
  const open = () => new SharedTaskStore({ dataRoot, tmutil: false });
  const store = open(), pool = new WarmSlotPool({ store });
  const slots = [];
  try {
    for (let i = 0; i < 3; i++) slots.push(await pool.acquireSlot(cfg));
    for (const slot of slots) await pool.releaseSlot(slot.leaseId);
    store.db.prepare('VACUUM INTO ?').run(backup);
    for (const slot of slots) {
      const reserved = store.reserveSlot({ ...cfg, role: 'dev', maxSlots: 3, leaseMs: 60_000 });
      check.equal(reserved.slotPath, slot.slotPath);
    }
    check.equal(store.getActiveBlockingWork().length, 3);
  } finally { pool.close(); store.close(); }

  const paths = slots.map(slot => slot.slotPath);
  const mirror = join(paths[1], 'vendor/mirror.git'), cached = join(paths[2], 'node_modules/dep/cache');
  put(paths[0], '.artifacts/draft.ts', 'export const draft = true;\n');
  await git(root, 'clone', '--bare', cfg.ide, mirror);
  await git(root, 'clone', '--bare', cfg.ide, cached);
  rmSync(join(cached, 'config'));
  const before = paths.map(path => files(path));
  for (const [i, name] of ['.artifacts', 'vendor/mirror.git', 'node_modules'].entries()) {
    const state = inspectGitWorktreeState(paths[i]);
    check.equal(state.dirty, false);
    check.ok(state.ignoredPaths.includes(name));
  }
  for (const first of ['gc', 'acquire']) {
    check.equal(existsSync(file + '-wal'), false);
    copyFileSync(backup, file);
    check.deepEqual(readFileSync(file), readFileSync(backup));
    const restored = open(), nextPool = new WarmSlotPool({ store: restored, maxSlots: 1 });
    let next;
    try {
      check.equal(restored.db.prepare("SELECT count(*) AS n FROM slot_leases WHERE status='available'").get().n, 3);
      const gc = () => restored.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, maxPoolBytes: 0, graceMs: 0 });
      if (first === 'gc') {
        const result = await gc();
        check.deepEqual(result.queued, []);
        check.deepEqual(result.skipped.sort(), slots.map(s => s.slotId));
      } else {
        next = await nextPool.acquireSlot({ ...cfg, workRef: 'JW-other' });
        check.equal(next.slotIndex, 3);
      }
      const pending = restored.listRecoverySlots().sort((a, b) => a.slotIndex - b.slotIndex);
      check.deepEqual(pending.map(r => r.slotId), slots.map(s => s.slotId));
      check.ok(pending.every(r => r.status === 'recovery-required'));
      check.match(pending[0].recoveryReason, /忽略.*\.artifacts/);
      for (const entry of pending.slice(1)) check.match(entry.recoveryReason, /嵌套.*Git/);
      for (const entry of pending) check.throws(() => restored.acknowledgeRecoveredSlotById(entry.slotId), { status: 409 });
      const again = await gc();
      check.deepEqual(again.queued, []);
      check.deepEqual(again.deleted, []);
      check.deepEqual(paths.map(path => files(path)), before);
      check.equal(read(paths[0], '.artifacts/draft.ts'), 'export const draft = true;\n');
      for (const repo of [mirror, cached]) check.equal(await head(repo), cfg.commitSha);
    } finally {
      if (next) await nextPool.releaseSlot(next.leaseId);
      nextPool.close();
      restored.close();
    }
  }
});

test('已移入回收目录的槽位在到期前出现嵌套裸仓时，保留目录和回收记录', async t => {
  const f = fixture(t), { check, root, store, acquire, release } = f;
  const cfg = await setup(f, 'late-mirror');
  const victim = await acquire(cfg);
  await release(victim);
  const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
  check.equal(gc.queued.length, 1);
  const { trashPath, id } = gc.queued[0];
  const repo = join(trashPath, 'node_modules/pkg/mirror.git');
  await git(root, 'clone', '--bare', cfg.ide, repo);
  rmSync(join(repo, 'config'));
  const before = files(trashPath);
  const expire = () => store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  const result = await expire();
  check.deepEqual(result.skipped, [id]);
  check.deepEqual(result.deleted, []);
  check.equal(store.db.prepare('SELECT count(*) AS n FROM trash_queue WHERE id=?').get(id).n, 1);
  check.deepEqual(files(trashPath), before);
  check.equal(await head(repo), cfg.commitSha);
  renameSync(repo, join(root, 'saved.git'));
  // Removing the repository does not authorize deleting the new parent
  // directories. They were not present in the original trash entry.
  check.deepEqual((await expire()).skipped, [id]);
  check.equal(existsSync(join(trashPath, 'node_modules/pkg')), true);
  check.equal(await head(join(root, 'saved.git')), cfg.commitSha);
});


test('忽略清单保留特殊路径和 NFC，区分改名来源、普通改动及被忽略的文件', async t => {
  const { root, check } = fixture(t);
  const ide = await project(root);
  put(ide, '.gitignore', read(ide, '.gitignore') + '*.draft\n');
  put(ide, '!! misleading', 'source\n');
  await git(ide, 'add', '-A');
  await git(ide, 'commit', '-m', 'special paths');
  const name = 'Cafe\u0301  a\nb.draft';
  put(ide, name, 'draft');
  const ignored = inspectGitWorktreeState(ide);
  check.equal(ignored.dirty, false);
  check.deepEqual(ignored.ignoredPaths, [name.normalize('NFC')]);
  await git(ide, 'mv', '!! misleading', 'renamed');
  const changed = inspectGitWorktreeState(ide);
  check.equal(changed.dirty, true);
  check.deepEqual(changed.ignoredPaths, ignored.ignoredPaths);
});

test('仅自动生成的缓存和可同步的环境文件允许复用，其他忽略项与符号链接需要确认', async t => {
  const { symlinkSync } = await import('node:fs');
  const f = fixture(t), { root, store, check, acquire, release } = f;
  const cfg = await setup(f, 'allowlist');
  put(cfg.ide, '.gitignore', read(cfg.ide, '.gitignore') + '.pnp.cjs\n.yarn/install-state.gz\n.DS_Store\n');
  await git(cfg.ide, 'commit', '-am', 'dependency caches');
  cfg.commitSha = (await syncLocalRepo(cfg.hubDir, cfg.ide)).headSha;
  cfg.userLocalPath = cfg.ide;
  for (const name of ['.env', '.env.local', '.env.development']) put(cfg.ide, name, 'SYNC=yes\n');
  const cold = await acquire(cfg);
  const { slotPath, slotId } = cold;
  const outputs = ['.pnp.cjs', '.yarn/install-state.gz', '.DS_Store', 'node_modules/witness', '.venv/witness'];
  for (const name of outputs) put(slotPath, name, 'reusable');
  await release(cold);
  const clean = inspectGitWorktreeState(slotPath);
  check.equal(clean.dirty, false);
  for (const name of ['.sj-env-key', '.pnp.cjs', '.yarn/install-state.gz', '.DS_Store', '.env', '.env.local',
    '.env.development', 'node_modules', '.venv']) check.ok(clean.ignoredPaths.includes(name));
  const hot = await acquire(cfg);
  check.equal(hot.slotId, slotId);
  check.equal(hot.installDurationMs, 0);
  for (const name of outputs) check.equal(read(slotPath, name), 'reusable');
  await release(hot);
  const protectedItem = async (name, expected) => {
    const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
    check.deepEqual(gc.queued, []);
    check.deepEqual(gc.skipped, [slotId]);
    const [pending] = store.listRecoverySlots();
    check.equal(pending.slotId, slotId);
    check.match(pending.recoveryReason, expected);
    check.throws(() => store.acknowledgeRecoveredSlotById(slotId), { status: 409 });
    const saved = join(root, 'kept', name);
    mkdirSync(dirname(saved), { recursive: true });
    renameSync(join(slotPath, name), saved);
    check.deepEqual(store.acknowledgeRecoveredSlotById(slotId), { acknowledged: true, slotId });
    return saved;
  };
  // Build products that the slot itself cannot rebuild are retained too.
  for (const name of ['target/item', 'index.tsbuildinfo', '.env.production', '.sj-runtime/draft.ts']) {
    put(slotPath, name, 'private');
    const path = name === 'target/item' ? 'target' : name;
    await protectedItem(path, /忽略/);
    check.equal(read(join(root, 'kept'), name), 'private');
  }
  rmSync(join(slotPath, '.env'));
  symlinkSync(join(cfg.ide, '.env'), join(slotPath, '.env'));
  const link = await protectedItem('.env', /忽略/);
  check.ok(lstatSync(link).isSymbolicLink());
  check.equal(read(cfg.ide, '.env'), 'SYNC=yes\n');
  put(slotPath, '.venv/project/.git', 'gitdir: elsewhere');
  await protectedItem('.venv/project', /嵌套.*Git/);
  check.equal(read(join(root, 'kept'), '.venv/project/.git'), 'gitdir: elsewhere');

  const active = await acquire(cfg);
  check.equal(active.slotId, slotId);
  const mirror = join(active.env.TMPDIR, 'mirror.git');
  await git(root, 'clone', '--bare', cfg.ide, mirror);
  await release(active);
  check.equal(await head(mirror), cfg.commitSha);
  const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
  check.deepEqual(gc.queued, []);
  check.match(store.listRecoverySlots()[0].recoveryReason, /嵌套.*Git/);
  check.equal(await head(mirror), cfg.commitSha);
});


test('两层已登记子模块可原位复用，改动、忽略项、额外仓库和外部指针均需先恢复', async t => {
  const { containsGitRepository } = await import('./index.mjs');
  const f = fixture(t), { root, check, store, acquire, release } = f;
  // Only these isolated fixture processes may clone the local repositories.
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  const cfg = await setup(f, 'modules');
  const core = await project(root, 'core'), leaf = await project(root, 'leaf');
  const first = 'deps/core lib', second = 'vendor/leaf', nested = first + '/' + second;
  put(leaf, '.gitignore', read(leaf, '.gitignore') + '.artifacts/\n');
  await git(leaf, 'commit', '-am', 'ignore local drafts');
  // A registered name need not equal its checkout path.
  await git(core, 'submodule', 'add', '--name', 'leaf-alias', leaf, second);
  await git(core, 'commit', '-m', 'register child');
  await git(cfg.ide, 'submodule', 'add', '--name', 'core-alias', core, first);
  await git(cfg.ide, 'commit', '-m', 'register parent');
  cfg.commitSha = (await syncLocalRepo(cfg.hubDir, cfg.ide)).headSha;
  cfg.userLocalPath = cfg.ide;
  const cold = await acquire(cfg), { slotPath, slotId } = cold;
  const parent = join(slotPath, first), child = join(slotPath, nested);
  const admin = await git(slotPath, 'rev-parse', '--absolute-git-dir');
  const parentAdmin = join(admin, 'modules', 'core-alias');
  check.equal(await head(parent), await head(core));
  check.equal(await head(child), await head(leaf));
  check.equal(await git(parent, 'rev-parse', '--absolute-git-dir'), parentAdmin);
  check.equal(await git(child, 'rev-parse', '--absolute-git-dir'), join(parentAdmin, 'modules', 'leaf-alias'));
  const clean = inspectGitWorktreeState(slotPath);
  check.equal(clean.dirty, false);
  check.deepEqual(clean.registeredSubmodules.slice().sort(), [first, nested]);
  const allowed = { skipRoot: true, allowedSubmodules: new Set(clean.registeredSubmodules) };
  check.equal(containsGitRepository(slotPath, { skipRoot: true }), true);
  check.equal(containsGitRepository(slotPath, allowed), false);
  await release(cold);
  const hot = await acquire(cfg);
  check.equal(hot.slotId, slotId);
  check.equal(hot.slotPath, slotPath);
  check.deepEqual(store.listRecoverySlots(), []);
  check.equal(read(child), 'initial\n');
  await release(hot);

  const protect = async () => {
    const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
    check.deepEqual(gc.queued, []);
    check.deepEqual(gc.skipped, [slotId]);
    check.deepEqual(store.listRecoverySlots().map(row => row.slotId), [slotId]);
    check.throws(() => store.acknowledgeRecoveredSlot(slotPath), { status: 409 });
  };
  const restored = () => {
    check.equal(store.acknowledgeRecoveredSlot(slotPath), true);
    check.deepEqual(store.listRecoverySlots(), []);
  };
  put(child, 'source.txt', 'local edit\n');
  await protect();
  check.equal(read(child), 'local edit\n');
  await git(child, 'restore', 'source.txt');
  restored();

  put(child, '.artifacts/draft.ts', 'private draft');
  check.equal(await git(slotPath, 'status', '--porcelain=v1', '--ignore-submodules=none'), '');
  check.ok(!inspectGitWorktreeState(slotPath).registeredSubmodules.includes(nested));
  await protect();
  check.equal(read(child, '.artifacts/draft.ts'), 'private draft');
  renameSync(join(child, '.artifacts'), join(root, 'saved-draft'));
  restored();

  // Even an otherwise reusable dependency cache must not hide a new repository.
  const mirror = join(child, 'node_modules/cache/mirror.git');
  await git(root, 'clone', '--bare', leaf, mirror);
  check.equal(await git(slotPath, 'status', '--porcelain=v1', '--ignore-submodules=none'), '');
  check.equal(containsGitRepository(slotPath, allowed), true);
  await protect();
  check.equal(await head(mirror), await head(leaf));
  renameSync(join(child, 'node_modules'), join(root, 'saved-dependencies'));
  restored();

  // The foreign repository has exactly the desired HEAD. It is still not
  // owned by this linked worktree, so checking only the gitlink SHA is unsafe.
  const pointer = read(child, '.git');
  await git(leaf, 'switch', '--detach');
  const foreign = 'gitdir: ' + join(leaf, '.git') + '\n';
  put(child, '.git', foreign);
  await protect();
  check.equal(read(child, '.git'), foreign);
  check.equal(read(leaf), 'initial\n');
  put(child, '.git', pointer);
  restored();
  const next = await acquire(cfg);
  check.equal(next.slotPath, slotPath);
  check.equal(await head(child), await head(leaf));
  await release(next);
  const moved = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 0 });
  check.equal(moved.queued.length, 1);
  const [{ trashPath }] = moved.queued;
  check.equal(read(join(trashPath, nested)), 'initial\n');
  const expired = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  checkExpiry(check, expired, moved.queued);
  check.equal(read(leaf), 'initial\n');
});

test('槽位与旧目录到期前新增草稿或等长原地改写时保留现场，只删除未改动的目录', async t => {
  const { symlinkSync } = await import('node:fs');
  const f = fixture(t), { root, store, acquire, release, check } = f;
  const cfg = await setup(f, 'fingerprint');
  const slots = await Promise.all(['add', 'edit', 'clean'].map(workRef => acquire({ ...cfg, workRef })));
  for (const slot of slots) await release(slot);
  const gc = await store.runWatermarkGc({ minFreeBytes: Number.MAX_SAFE_INTEGER, graceMs: 60_000 });
  check.equal(gc.queued.length, 3);
  const legacy = join(root, 'legacy'), external = join(root, 'outside.txt');
  put(root, 'outside.txt', 'original');
  for (const name of ['JW-add', 'JW-edit', 'JW-clean', 'JW-link', 'JW-null', 'JW-mode']) {
    put(legacy, name + '/source.txt', 'initial\n');
  }
  symlinkSync(external, join(legacy, 'JW-clean', 'link'));
  symlinkSync(external, join(legacy, 'JW-link', 'link'));
  const old = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 60_000 });
  check.equal(old.queued.length, 6);
  const lookup = store.db.prepare('SELECT * FROM trash_queue WHERE id=?');
  const slot = i => gc.queued.find(item => item.originalPath === slots[i].slotPath);
  const ticket = name => old.queued.find(item => item.originalPath === join(legacy, 'JW-' + name));
  for (const item of [...gc.queued, ...old.queued]) {
    const record = lookup.get(item.id);
    check.match(record.contentDigest, /^[a-f0-9]{64}$/);
    check.equal(record.pendingPid, null);
  }
  const additions = [slot(0), ticket('add')], edits = [slot(1), ticket('edit')];
  for (const { trashPath } of additions) put(trashPath, '.artifacts/draft.ts', 'keep me');
  for (const { trashPath } of edits) {
    const file = join(trashPath, 'source.txt'), previous = statSync(file, { bigint: true });
    writeFileSync(file, 'changed\n');
    utimesSync(file, Number(previous.atimeNs) / 1e9, Number(previous.mtimeNs) / 1e9);
    const now = statSync(file, { bigint: true });
    check.equal(now.ino, previous.ino);
    check.equal(now.size, previous.size);
  }
  // Changing the target of a symlink outside the tree is harmless. Replacing
  // the link itself or changing an entry's permissions must block deletion.
  put(root, 'outside.txt', 'changed outside');
  put(root, 'other.txt', 'different');
  const link = join(ticket('link').trashPath, 'link');
  rmSync(link);
  symlinkSync(join(root, 'other.txt'), link);
  chmodSync(join(ticket('mode').trashPath, 'source.txt'), 0o400);
  store.db.prepare('UPDATE trash_queue SET contentDigest=NULL WHERE id=?').run(ticket('null').id);
  store.db.exec('UPDATE trash_queue SET deleteAfter=0');
  const retained = [...additions, ...edits, ticket('null'), ticket('mode'), ticket('link')];
  const pristine = [slot(2), ticket('clean')];
  const survivors = windows ? [...retained, ...pristine] : retained;
  const before = survivors.map(item => lookup.get(item.id));
  const expire = () => store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  const result = await expire();
  checkExpiry(check, result, pristine, retained);
  checkExpiry(check, await expire(), [], survivors);
  check.deepEqual(survivors.map(item => lookup.get(item.id)), before);
  if (!windows) for (const item of pristine) check.equal(lookup.get(item.id), undefined);
  for (const { trashPath } of additions) check.equal(read(trashPath, '.artifacts/draft.ts'), 'keep me');
  for (const { trashPath } of edits) check.equal(read(trashPath), 'changed\n');
  check.equal(read(ticket('null').trashPath), 'initial\n');
  check.equal(read(ticket('mode').trashPath), 'initial\n');
  check.equal(text(link), 'different');
  check.equal(text(external), 'changed outside');
  t.diagnostic(JSON.stringify({ retained: result.skipped.length, deleted: result.deleted.length }));
});

test('旧回收队列升级后缺失的指纹保持为空，重启和再次回收都不会补签或删除', async t => {
  const { root, check } = fixture(t);
  const dataRoot = join(root, 'old-hub'), legacy = join(root, 'legacy');
  put(legacy, 'JW-old/file.txt', 'old data');
  const first = new SharedTaskStore({ dataRoot, tmutil: false });
  let item;
  try {
    [item] = first.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 }).queued;
    // Recreate the on-disk schema of the previous release with a real,
    // already expired directory. No old baseline can be reconstructed.
    first.db.exec('ALTER TABLE trash_queue DROP COLUMN contentDigest; ALTER TABLE trash_queue DROP COLUMN submodulesJson;');
  } finally { first.close(); }
  for (let pass = 0; pass < 2; pass++) {
    const restored = new SharedTaskStore({ dataRoot, tmutil: false });
    try {
      const columns = restored.db.prepare('PRAGMA table_info(trash_queue)').all();
      check.equal(columns.filter(c => c.name === 'contentDigest' && c.type === 'TEXT').length, 1);
      const result = await restored.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
      check.deepEqual(result.skipped, [item.id]);
      check.deepEqual(result.deleted, []);
      check.equal(restored.db.prepare('SELECT contentDigest FROM trash_queue WHERE id=?').get(item.id).contentDigest, null);
      check.equal(read(item.trashPath, 'file.txt'), 'old data');
    } finally { restored.close(); }
  }
});

test('移动期间写入的新内容不能成为可信指纹，原目录与改动均保留', async t => {
  const { root, store, check } = fixture(t);
  const dir = join(root, 'legacy');
  put(dir, 'JW-writing/file.txt', 'before');
  store.db.function('edit_between_checks', path => {
    put(path, '.artifacts/draft.ts', 'arrived during cleanup');
    return 1;
  });
  store.db.exec('CREATE TEMP TRIGGER late_write AFTER INSERT ON trash_queue BEGIN SELECT edit_between_checks(NEW.originalPath); END;');
  const report = store.cleanupLegacyWorkspaces(dir, { dryRun: false, graceMs: 0 });
  check.deepEqual(report.queued, []);
  check.equal(read(dir, 'JW-writing/file.txt'), 'before');
  check.equal(read(dir, 'JW-writing/.artifacts/draft.ts'), 'arrived during cleanup');
  check.equal(store.db.prepare('SELECT count(*) AS n FROM trash_queue').get().n, 0);
  const result = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  check.deepEqual(result.deleted, []);
});


test('大文件越过 1 MiB 前后均可正常回收，失去读权限或尾字节被等长改写时保留', async t => {
  const { openSync, closeSync, writeSync } = await import('node:fs');
  const { root, store, check } = fixture(t);
  const legacy = join(root, 'legacy'), sizes = [1_048_575, 1_048_576, 1_048_577];
  for (const size of sizes) put(legacy, 'JW-clean/' + size, Buffer.alloc(size, 0x61));
  const content = Buffer.alloc(sizes[2], 0x62);
  for (const name of ['JW-denied', 'JW-edited']) put(legacy, name + '/large.bin', content);
  const { queued } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  check.equal(queued.length, 3);
  const ticket = name => queued.find(item => item.originalPath === join(legacy, name));
  const clean = ticket('JW-clean'), denied = ticket('JW-denied'), edited = ticket('JW-edited');
  for (const size of sizes) check.equal(statSync(join(clean.trashPath, String(size))).size, size);
  const locked = join(denied.trashPath, 'large.bin'), changed = join(edited.trashPath, 'large.bin');
  const before = statSync(changed, { bigint: true }), fd = openSync(changed, 'r+');
  try { check.equal(writeSync(fd, Buffer.from([0x63]), 0, 1, content.length - 1), 1); }
  finally { closeSync(fd); }
  const after = statSync(changed, { bigint: true });
  check.equal(after.size, before.size);
  check.equal(after.ino, before.ino);
  chmodSync(locked, 0o000);
  try {
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      check.throws(() => readFileSync(locked), error => ['EACCES', 'EPERM'].includes(error.code));
    }
    const result = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
    checkExpiry(check, result, [clean], [denied, edited]);
    check.deepEqual(store.db.prepare('SELECT id FROM trash_queue ORDER BY id').all().map(row => row.id), result.skipped.sort());
    check.ok(existsSync(locked));
  } finally { if (existsSync(locked)) chmodSync(locked, 0o600); }
  check.ok(readFileSync(locked).equals(content));
  content[content.length - 1] = 0x63;
  check.ok(readFileSync(changed).equals(content));
  t.diagnostic(JSON.stringify({ sizes, retained: ['unreadable', 'last-byte-changed'] }));
});

test('大文件最后一字节前提前读到 EOF 时关闭文件并保留，特殊文件不进入回收队列', async t => {
  const { root, store, check } = fixture(t), legacy = join(root, 'legacy');
  put(legacy, 'JW-short/data.bin', Buffer.alloc(1_048_577, 0x5a));
  const fifo = join(legacy, 'JW-pipe', 'pipe');
  if (process.platform !== 'win32') {
    mkdirSync(dirname(fifo));
    await exec('mkfifo', [fifo], { cwd: root, env: process.env });
  }
  const { queued } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  check.equal(queued.length, 1);
  check.equal(queued[0].originalPath, join(legacy, 'JW-short'));
  if (process.platform !== 'win32') check.ok(lstatSync(fifo).isFIFO());

  // Isolate the injected premature EOF in a child. The first 16 chunks
  // are real disk reads, and the on-disk file and timestamps stay intact.
  const code = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { SharedTaskStore } from ${JSON.stringify(entry)};
    const store = new SharedTaskStore({ tmutil: false });
    const { readSync, closeSync } = fs;
    let bytes = 0, scratch, reused = true, failedFd, closed = false;
    fs.readSync = (fd, buffer, ...args) => {
      if (fs.fstatSync(fd).size !== 1_048_577) return readSync(fd, buffer, ...args);
      scratch ??= buffer;
      reused = reused && scratch === buffer;
      if (bytes === 1_048_576) {
        failedFd = fd;
        return 0;
      }
      const count = readSync(fd, buffer, ...args);
      bytes += count;
      return count;
    };
    fs.closeSync = fd => {
      closeSync(fd);
      if (fd === failedFd) closed = true;
    };
    syncBuiltinESMExports();
    const gc = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
    console.log(JSON.stringify({ bytes, bufferSize: scratch?.length, reused, closed, skipped: gc.skipped, deleted: gc.deleted }));
    store.close();
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env: process.env });
  check.deepEqual(JSON.parse(stdout), {
    ...(windows ? { bytes: 0, closed: false } : { bytes: 1_048_576, bufferSize: 65_536, closed: true }),
    reused: true, skipped: [queued[0].id], deleted: [],
  });
  check.equal(statSync(join(queued[0].trashPath, 'data.bin')).size, 1_048_577);
  const retry = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  checkExpiry(check, retry, queued);
});

// Keep the read observer in an isolated child. A second process attempts
// the actual open/write, after lsof and exactly while z is being scanned.
async function interleaveTrashWrite(root, item, pass, action) {
  const writer = `
    const fs = require('node:fs');
    const [a, action] = process.argv.slice(1);
    const mode = () => fs.statSync(a).mode & 0o777;
    const frozen = mode();
    let error = null;
    if (action !== 'ordinary') fs.chmodSync(a, frozen | 0o200);
    if (action !== 'mode') {
      try {
        const fd = fs.openSync(a, 'r+');
        try {
          fs.writeSync(fd, Buffer.from('latest'), 0, 6, 0);
          fs.futimesSync(fd, 1700000000, 1700000000);
          fs.fchmodSync(fd, frozen);
        } finally { fs.closeSync(fd); }
      } catch (e) { error = e.code; }
    }
    console.log(JSON.stringify({ frozen, mode: mode(), error, content: fs.readFileSync(a, 'utf8') }));
  `;
  const reader = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { spawnSync } from 'node:child_process';
    import { dirname, join } from 'node:path';
    import { SharedTaskStore } from ${JSON.stringify(entry)};
    const store = new SharedTaskStore({ tmutil: false });
    const path = ${JSON.stringify(item.trashPath)}, trash = dirname(path);
    const { readSync, fstatSync, statSync } = fs;
    const names = new Map(['a', 'z'].map(name => [statSync(join(path, name)).ino, name]));
    const phase = store.db.prepare('SELECT purgeStage FROM trash_queue WHERE trashPath=?');
    const reads = [];
    let seen = 0, attempt;
    fs.readSync = (fd, buffer, ...args) => {
      const count = readSync(fd, buffer, ...args);
      const name = names.get(fstatSync(fd).ino);
      // The pre-freeze baseline scan must not count as a frozen pass.
      if (!name || !count || phase.get(path)?.purgeStage !== 'freezing') return count;
      reads.push([name, buffer.toString('utf8', 0, count)]);
      if (name === 'z' && ++seen === ${pass}) {
        const parent = fs.readdirSync(trash).find(s => s.startsWith('.purge-'));
        const a = join(trash, parent, ${JSON.stringify(item.id)}, 'a');
        const write = spawnSync(process.execPath, ['-e', ${JSON.stringify(writer)}, a, ${JSON.stringify(action)}],
          { timeout: 5000, encoding: 'utf8' });
        if (write.status !== 0) throw Error(write.stderr);
        attempt = JSON.parse(write.stdout);
      }
      return count;
    };
    syncBuiltinESMExports();
    const gc = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
    console.log(JSON.stringify({ reads, attempt, skipped: gc.skipped, deleted: gc.deleted }));
    store.close();
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', reader],
    { cwd: root, env: process.env, timeout: 15_000 });
  return JSON.parse(stdout);
}

function interleavedTicket(root, store) {
  const legacy = join(root, 'legacy');
  put(legacy, 'JW-interleaved/a', 'before');
  put(legacy, 'JW-interleaved/z', 'last');
  const a = join(legacy, 'JW-interleaved/a');
  chmodSync(a, 0o640);
  utimesSync(a, 1_700_000_000, 1_700_000_000);
  return store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 }).queued[0];
}

test('第一遍读取 z 时另一进程恢复写权限并等长改写 a，第二遍仍能保护新内容', posixPurge, async t => {
  const { root, store, check } = fixture(t), item = interleavedTicket(root, store);
  const file = join(item.trashPath, 'a');
  const before = statSync(file, { bigint: true });
  const row = () => store.db.prepare('SELECT * FROM trash_queue WHERE id=?').get(item.id);
  const original = row();
  const result = await interleaveTrashWrite(root, item, 1, 'overwrite');
  check.deepEqual(result.attempt, { frozen: 0o440, mode: 0o440, error: null, content: 'latest' });
  check.deepEqual(result.reads.slice(0, 3), [['a', 'before'], ['z', 'last'], ['a', 'latest']]);
  check.deepEqual(result.skipped, [item.id]);
  check.deepEqual(result.deleted, []);
  const saved = row();
  check.deepEqual({ ...saved }, { ...original, purgePath: saved.purgePath, purgeStage: 'freezing' });
  check.equal(existsSync(item.trashPath), false);
  const preserved = join(saved.purgePath, 'a');
  const after = statSync(preserved, { bigint: true });
  check.equal(after.ino, before.ino);
  check.equal(after.size, before.size);
  check.equal(after.mtimeNs, before.mtimeNs);
  check.equal(Number(after.mode & 0o777n), 0o440);
  check.equal(text(preserved), 'latest');
  check.equal(read(saved.purgePath, 'z'), 'last');
  const entry = freezeRows(store, item.id).find(r => r.entryId === treeIdentity(preserved));
  check.equal(entry.state, 'pending');
  check.notEqual(entry.frozenCtimeNs, String(after.ctimeNs));
  t.diagnostic(JSON.stringify({ interleavedReads: result.reads, mtimeRestored: true }));
});

test('子进程持有可写文件时暂停删除，关闭后只删除没有被改写的目录', async t => {
  const { spawn, spawnSync } = await import('node:child_process');
  const { once } = await import('node:events');
  const { root, store, check } = fixture(t), legacy = join(root, 'legacy');
  put(legacy, 'JW-held/a', 'before');
  put(legacy, 'JW-written/a', 'before');
  const { queued } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const [held, written] = ['JW-held', 'JW-written'].map(name => queued.find(q => q.originalPath === join(legacy, name)));
  const expire = () => store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  const inspect = () => spawnSync('lsof', ['+D', held.trashPath], {
    timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  });
  const code = `
    const fs = require('node:fs');
    const files = process.argv.slice(1).map(path => fs.openSync(path, 'r+'));
    process.stdin.once('data', () => {
      fs.writeSync(files[1], Buffer.from('latest'), 0, 6, 0);
      for (const fd of files) fs.closeSync(fd);
    });
    process.stdout.write('ready');
  `;
  const child = spawn(process.execPath, ['-e', code, join(held.trashPath, 'a'), join(written.trashPath, 'a')],
    { cwd: root, env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  try {
    const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
    check.equal(ready.toString(), 'ready');
    const open = windows ? null : inspect();
    if (open && ['ENOENT', 'EACCES', 'EPERM'].includes(open.error?.code)) {
      t.skip('当前环境没有可用的 lsof，无法观测其他进程的文件句柄');
      return;
    }
    const visible = open?.stdout?.includes(String(child.pid));
    if (open) check.ok(visible, 'lsof 应列出仍持有可写文件的子进程');
    const blocked = await expire();
    check.deepEqual(blocked.skipped.sort(), [held.id, written.id].sort());
    check.deepEqual(blocked.deleted, []);
    check.equal(child.exitCode, null);
    check.equal(read(held.trashPath, 'a'), 'before');
    check.equal(read(written.trashPath, 'a'), 'before');
    check.equal(store.db.prepare('SELECT count(*) AS n FROM trash_queue').get().n, 2);
    child.stdin.end('write');
    check.deepEqual(await closed, [0, null]);
    const released = windows ? null : inspect();
    if (released) check.equal(released.stdout.trim(), '');
    const after = await expire();
    checkExpiry(check, after, [held], [written]);
    check.equal(read(written.trashPath, 'a'), 'latest');
    check.deepEqual(store.db.prepare('SELECT id FROM trash_queue ORDER BY id').all().map(row => row.id), after.skipped.sort());
    if (open) t.diagnostic(JSON.stringify({ lsofHeld: { status: open.status, childListed: visible, stderr: open.stderr.trim() },
      lsofClosed: { status: released.status, stdout: released.stdout.trim(), stderr: released.stderr.trim() } }));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
});

test('独立连接遇到归档被忽略时保留中断的撤销操作，归档成功后才移除', async t => {
  const { root, dataRoot, store, check } = fixture(t);
  const { stdout } = await exec(process.execPath, ['-p', 'process.pid'], { cwd: root });
  const pid = Number(stdout);
  check.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  store.db.exec(`CREATE TRIGGER no_archive BEFORE INSERT ON interrupted_operations
      BEGIN SELECT RAISE(IGNORE); END;
    CREATE TEMP TRIGGER host_guard BEFORE DELETE ON hub_operations
      WHEN NOT EXISTS(SELECT 1 FROM interrupted_operations WHERE id=OLD.id)
      BEGIN SELECT RAISE(ABORT,'未归档'); END;`);
  store.db.prepare('INSERT INTO hub_operations VALUES(?,?,?,?,?)').run('undo-1', 'undo', 'JW-stopped', pid, Date.now());
  const active = () => store.db.prepare('SELECT * FROM hub_operations').all();
  const archived = () => store.db.prepare('SELECT * FROM interrupted_operations').all();
  const original = active();
  const other = new SharedTaskStore({ dataRoot, tmutil: false });
  try {
    check.equal(other.db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='host_guard'").get(), undefined);
    check.deepEqual(other.getActiveBlockingWork(), [
      { id: 'undo-1', kind: 'undo', workRef: 'JW-stopped', pid, ownerAlive: false },
    ]);
    check.deepEqual(active(), original);
    check.deepEqual(archived(), []);
    store.db.exec('DROP TRIGGER no_archive');
    check.deepEqual(other.getActiveBlockingWork(), []);
    check.deepEqual(active(), []);
    check.deepEqual(archived(), original);
  } finally { other.close(); }
});

test('找不到 lsof、检查异常或文件被占用时保留回收记录并恢复原目录和各级权限', async t => {
  const { root, store, check } = fixture(t), legacy = join(root, 'legacy');
  const original = join(legacy, 'JW-check');
  put(original, 'nested/file', 'keep');
  const modes = [0o751, 0o730, 0o646];
  const paths = ['', 'nested', 'nested/file'];
  paths.forEach((path, i) => chmodSync(join(original, path), modes[i]));
  const { queued: [item] } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const rows = () => store.db.prepare('SELECT * FROM trash_queue').all();
  const before = rows();
  const names = readdirSync(dirname(item.trashPath)).sort();
  const originalModes = paths.map(path => statSync(join(item.trashPath, path)).mode & 0o777);
  // PATH is empty in this child only. The first probe really fails to spawn.
  // Subsequent probes inject unusual OS results at the child_process boundary.
  const code = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { readdirSync, statSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import { SharedTaskStore } from ${JSON.stringify(entry)};
    const store = new SharedTaskStore({ tmutil: false });
    const path = ${JSON.stringify(item.trashPath)};
    const modes = dir => ${JSON.stringify(paths)}.map(p => statSync(join(dir, p)).mode & 0o777);
    const cases = {
      ENOENT: null, EPERM: { error: { code: 'EPERM' } }, timeout: { error: { code: 'ETIMEDOUT' } },
      signal: { signal: 'SIGTERM' }, warning: { stderr: 'permission denied' },
      unexpected: { status: 2 }, busy: { status: 0 }, listed: { stdout: 'COMMAND PID' },
    };
    const spawn = cp.spawnSync, output = [];
    let probe, injected;
    cp.spawnSync = (cmd, args, options) => {
      if (cmd !== 'lsof') return spawn(cmd, args, options);
      const result = injected ? { status: 1, stdout: '', stderr: '', ...injected } : spawn(cmd, args, options);
      probe = { error: result.error?.code, frozen: modes(args[1]), parent: statSync(dirname(args[1])).mode & 0o777,
        staged: args[0] === '+D' && args[1] !== path && dirname(dirname(args[1])) === dirname(path) };
      return result;
    };
    syncBuiltinESMExports();
    for (const [name, result] of Object.entries(cases)) {
      probe = undefined;
      injected = result;
      const { deleted, skipped } = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
      output.push({ name, probe, deleted, skipped, restored: modes(path), remaining: readdirSync(dirname(path)) });
    }
    store.close();
    console.log(JSON.stringify(output));
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', code],
    { cwd: root, env: { ...process.env, PATH: '' }, timeout: 15_000 });
  const results = JSON.parse(stdout);
  check.equal(results.length, 8);
  for (const { name, probe, deleted, skipped, restored, remaining } of results) {
    if (process.platform !== 'win32') {
      check.ok(probe?.staged, name);
      check.equal(probe.parent, 0o700, name);
      check.deepEqual(probe.frozen, modes.map(mode => mode & ~0o222), name);
      if (name === 'ENOENT') check.equal(probe.error, 'ENOENT');
    }
    check.deepEqual({ deleted, skipped }, { deleted: [], skipped: [item.id] }, name);
    check.deepEqual(restored, originalModes, name);
    check.deepEqual(remaining.sort(), names, name);
  }
  check.equal(read(item.trashPath, 'nested/file'), 'keep');
  check.deepEqual(rows(), before);
});

test('第二遍核对 z 时内核拒绝用 r+ 打开已冻结的 a', posixPurge, async t => {
  const { root, store, check } = fixture(t), item = interleavedTicket(root, store);
  const result = await interleaveTrashWrite(root, item, 2, 'ordinary');
  check.deepEqual(result.reads, [['a', 'before'], ['z', 'last'], ['a', 'before'], ['z', 'last']]);
  check.deepEqual(result.attempt, { frozen: 0o440, mode: 0o440, error: 'EACCES', content: 'before' });
  check.deepEqual(result.skipped, []);
  check.deepEqual(result.deleted, [item.id]);
  check.equal(existsSync(item.trashPath), false);
  t.diagnostic(JSON.stringify(result.attempt));
});

for (const action of ['overwrite', 'mode']) {
  test('第二遍核对 z 时其他进程' + (action === 'mode' ? '改回 a 的原权限，立即停止自动恢复' :
    '改写 a 后恢复时间和只读权限，保留现场且不放宽权限'), posixPurge, async t => {
    const { root, store, check } = fixture(t), item = interleavedTicket(root, store);
    const modes = dir => ['', 'a', 'z'].map(name => statSync(join(dir, name)).mode);
    const original = modes(item.trashPath), before = statSync(join(item.trashPath, 'a'), { bigint: true });
    const result = await interleaveTrashWrite(root, item, 2, action);
    const content = action === 'mode' ? 'before' : 'latest';
    check.deepEqual(result.reads, [['a', 'before'], ['z', 'last'], ['a', 'before'], ['z', 'last']]);
    check.deepEqual(result.attempt, { frozen: 0o440, mode: action === 'mode' ? 0o640 : 0o440, error: null, content });
    check.deepEqual(result.skipped, [item.id]);
    check.deepEqual(result.deleted, []);
    const saved = store.db.prepare('SELECT * FROM trash_queue').get();
    check.equal(saved.id, item.id);
    const dir = saved.purgePath;
    check.equal(saved.purgeStage, 'freezing');
    check.equal(existsSync(item.trashPath), false);
    check.equal(freezeRows(store, item.id).find(r => r.entryId === treeIdentity(join(dir, 'a'))).state, 'pending');
    const a = join(dir, 'a');
    check.deepEqual(modes(dir), [original[0], action === 'mode' ? original[1] : original[1] & ~0o222, original[2]]);
    check.equal(text(a), content);
    check.equal(read(dir, 'z'), 'last');
    const after = statSync(a, { bigint: true });
    check.equal(after.ino, before.ino);
    check.equal(after.size, before.size);
    check.equal(after.mtimeNs, before.mtimeNs);
    const trash = dirname(item.trashPath);
    check.deepEqual(readdirSync(trash).filter(s => s.startsWith('.purge-')).map(name => join(trash, name)),
      [dirname(dir)]);
  });
}

test('清理进程在冻结后退出，另一连接恢复原路径与原权限，当轮绝不删除', posixPurge, async t => {
  const { root, dataRoot, store, check } = fixture(t);
  const legacy = join(root, 'legacy'), dir = join(legacy, 'JW-crash');
  put(dir, 'nested/draft', 'keep me');
  put(dir, 'read-only', 'immutable');
  const paths = ['', 'nested', 'nested/draft', 'read-only'];
  const modes = [0o750, 0o731, 0o640, 0o400];
  paths.forEach((path, i) => chmodSync(join(dir, path), modes[i]));
  const permissions = parent => paths.map(path => lstatSync(join(parent, path)).mode & 0o777);
  const { queued: [item] } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const trash = dirname(item.trashPath);
  const before = store.db.prepare('SELECT * FROM trash_queue').get();
  // Exit with the real gc.lock, staged tree and chmod changes still in place.
  const code = `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { SharedTaskStore } from ${JSON.stringify(entry)};
    const store = new SharedTaskStore({ tmutil: false });
    const spawn = cp.spawnSync;
    cp.spawnSync = (cmd, ...args) => {
      if (cmd === 'lsof') process.exit(75);
      return spawn(cmd, ...args);
    };
    syncBuiltinESMExports();
    await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  `;
  await check.rejects(exec(process.execPath, ['--input-type=module', '-e', code],
    { cwd: root, env: { ...process.env, SUPERJARVIS_DATA_DIR: dataRoot } }), { code: 75 });
  check.equal(existsSync(item.trashPath), false);
  const parents = readdirSync(trash).filter(s => s.startsWith('.purge-'));
  check.equal(parents.length, 1);
  const parent = join(trash, parents[0]), staged = join(parent, item.id);
  check.equal(statSync(parent).mode & 0o777, 0o700);
  check.deepEqual(permissions(staged), modes.map(mode => mode & ~0o222));
  const journal = freezeRows(store, item.id);
  check.ok(journal.every(r => r.state === 'frozen' && r.frozenMode === (r.originalMode & ~0o222)));
  check.equal(store.db.prepare('SELECT frozenModesJson FROM trash_queue').get().frozenModesJson, null);
  const logged = new Map(journal.map(r => [r.entryId, r.originalMode]));
  check.deepEqual(logged, new Map(JSON.parse(before.originalModesJson).filter(([, mode]) => mode & 0o222)));
  check.equal(logged.size, 3);
  const next = new SharedTaskStore({ dataRoot, tmutil: false });
  try {
    const gc = await next.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
    check.deepEqual(gc.deleted, []);
    check.deepEqual(gc.skipped, [item.id]);
    check.equal(existsSync(parent), false);
    check.deepEqual(permissions(item.trashPath), modes);
    check.equal(read(item.trashPath, 'nested/draft'), 'keep me');
    check.equal(read(item.trashPath, 'read-only'), 'immutable');
    check.deepEqual(next.db.prepare('SELECT * FROM trash_queue').get(), before);
    check.deepEqual(freezeRows(next, item.id), []);
    put(item.trashPath, 'nested/draft', 'recovered');
    check.equal(read(item.trashPath, 'nested/draft'), 'recovered');
  } finally { next.close(); }
});

test('冻结途中遇到外部硬链接时保留两处文件并恢复已冻结的权限', posixPurge, async t => {
  const { linkSync } = await import('node:fs');
  const { root, store, check } = fixture(t);
  const legacy = join(root, 'legacy'), dir = join(legacy, 'JW-linked');
  put(dir, 'a', 'first');
  put(root, 'outside', 'shared');
  chmodSync(join(dir, 'a'), 0o640);
  chmodSync(join(root, 'outside'), 0o604);
  linkSync(join(root, 'outside'), join(dir, 'z'));
  const { queued: [item] } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const gc = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
  check.deepEqual(gc.skipped, [item.id]);
  check.deepEqual(gc.deleted, []);
  check.equal(statSync(join(item.trashPath, 'a')).mode & 0o777, 0o640);
  check.equal(statSync(join(root, 'outside')).mode & 0o777, 0o604);
  check.equal(read(item.trashPath, 'z'), 'shared');
  check.equal(read(root, 'outside'), 'shared');
});

test('子目录不可读时归还整棵目录，保留原权限和无关的空目录', posixPurge, async t => {
  const { root, store, check } = fixture(t), legacy = join(root, 'legacy');
  put(legacy, 'JW-denied/a/source', 'before');
  put(legacy, 'JW-denied/z/draft', 'private');
  const { queued: [item] } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const trash = dirname(item.trashPath), z = join(item.trashPath, 'z');
  const a = join(item.trashPath, 'a/source'), original = statSync(a).mode;
  mkdirSync(join(trash, '.purge-personal'));
  const names = readdirSync(trash).sort();
  chmodSync(z, 0);
  try {
    const gc = await store.runWatermarkGc({ minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER });
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.deepEqual(readdirSync(trash).sort(), names);
    check.equal(statSync(z).mode & 0o777, 0);
    check.equal(statSync(a).mode, original);
    check.equal(text(a), 'before');
  } finally { if (existsSync(z)) chmodSync(z, 0o700); }
  check.equal(read(z, 'draft'), 'private');
});

const expiryOnly = { minFreeBytes: 0, maxPoolBytes: Number.MAX_SAFE_INTEGER };

function purgeFixture(t) {
  const f = fixture(t);
  const legacy = join(f.root, 'legacy'), original = join(legacy, 'JW-purge');
  put(original, 'nested/a', 'verified');
  chmodSync(join(original, 'nested/a'), 0o640);
  const { queued: [item] } = f.store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const row = () => f.store.db.prepare('SELECT * FROM trash_queue WHERE id=?').get(item.id);
  return { ...f, item, row };
}

// An independent read-only connection witnesses the committed phase at each
// OS call. Fault injection is confined to the child, including abrupt exits.
async function purgeChild({ root, dataRoot, item }, hook, extraEnv = {}) {
  const code = `
    import fs from 'node:fs';
    import { join, dirname } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    import { SharedTaskStore } from ${JSON.stringify(entry)};
    const store = new SharedTaskStore({ dataRoot: ${JSON.stringify(dataRoot)}, tmutil: false });
    const db = new DatabaseSync(join(store.dataRoot, 'hub.sqlite'), { readOnly: true });
    const item = ${JSON.stringify(item)};
    const row = () => db.prepare('SELECT * FROM trash_queue WHERE id=?').get(item.id);
    const journal = () => db.prepare('SELECT * FROM trash_frozen_modes WHERE trashId=?').all(item.id);
    const events = [];
    const { renameSync, fchmodSync, unlinkSync, rmdirSync } = fs;
    ${hook}
    syncBuiltinESMExports();
    const result = await store.runWatermarkGc(${JSON.stringify(expiryOnly)});
    console.log(JSON.stringify({ events, ...result }));
    db.close();
    store.close();
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', code],
    { cwd: root, env: { ...process.env, ...extraEnv }, timeout: 15_000 });
  return JSON.parse(stdout);
}

for (const lastInstant of [false, true]) {
  const name = lastInstant ? '非递归删除在最后一刻遇到新草稿，内核返回 ENOTEMPTY' : '删除子目录时根目录出现草稿，重启后不重试删除';
  test(name, posixPurge, async t => {
    const f = purgeFixture(t), { item, row, store, check } = f;
    const gc = await purgeChild(f, `
      const lastInstant = ${lastInstant};
      fs.unlinkSync = path => {
        const state = row();
        if (state?.purgePath && path.startsWith(dirname(state.purgePath) + '/')) {
          const sink = dirname(path);
          events.push(['unlink', state.purgeStage, fs.statSync(state.purgePath).mode & 0o222,
            sink.startsWith(join(dirname(state.purgePath), '.sink-')), fs.statSync(sink).mode & 0o777]);
        }
        return unlinkSync(path);
      };
      fs.rmdirSync = path => {
        const root = row()?.purgePath;
        if (root && path === (lastInstant ? root : join(root, 'nested'))) {
          const mode = fs.statSync(root).mode & 0o777;
          events.push(['draft', fs.readdirSync(path), fs.statSync(path).mode & 0o222]);
          // Simulate an owner writing even after the final empty check.
          if (lastInstant) fs.chmodSync(root, mode | 0o200);
          fs.writeFileSync(join(root, 'draft.ts'), 'late draft', { flag: 'wx' });
          if (lastInstant) fs.chmodSync(root, mode);
        }
        try { return rmdirSync(path); }
        catch (error) {
          if (path === root) events.push(['rmdir', error.code]);
          throw error;
        }
      };
    `);
    const saved = row();
    try {
      const expected = [['unlink', 'unlinking', 0, true, 0o700], ['draft', [], 0]];
      if (lastInstant) expected.push(['rmdir', 'ENOTEMPTY']);
      check.deepEqual(gc.events, expected);
      check.deepEqual(gc.skipped, [item.id]);
      check.deepEqual(gc.deleted, []);
      check.equal(saved.purgeStage, 'unlinking');
      check.equal(existsSync(item.trashPath), false);
      check.deepEqual(readdirSync(saved.purgePath), ['draft.ts']);
      check.equal(read(saved.purgePath, 'draft.ts'), 'late draft');
      const next = await store.runWatermarkGc(expiryOnly);
      check.deepEqual(next.deleted, []);
      check.deepEqual(next.skipped, [item.id]);
      check.deepEqual(row(), saved);
      check.equal(read(saved.purgePath, 'draft.ts'), 'late draft');
      t.diagnostic(JSON.stringify(gc.events));
    } finally {
      if (saved?.purgePath && existsSync(saved.purgePath)) chmodSync(saved.purgePath, 0o700);
    }
  });
}

function sinkEntries(store, id) {
  return store.db.prepare('SELECT * FROM trash_sink_entries WHERE trashId=? ORDER BY sinkName').all(id)
    .map(row => ({ ...row }));
}

for (const [timing, title] of [
  ['free', '最后一次核对后文件被替换，归还成功仍保留私有目录内的原件和映射'],
  ['occupied', '最后一次核对后文件被替换，原路径又被占用时保留两份文件'],
  ['before-link', '归还时用户刚保存另一份草稿，link 返回 EEXIST 并保留两份文件'],
  ['after-link', '归还时硬链接刚建好就被另一份草稿替换，保留两份文件且从不删除原件'],
  ['after-gc', '归还后清理进程已经退出，再保存草稿仍可从记录中找到之前的文件'],
]) {
  test(title, posixPurge, async t => {
    const occupied = timing !== 'free' && timing !== 'after-gc';
    const f = fixture(t), { root, store, check } = f;
    const legacy = join(root, 'legacy'), a = join(legacy, 'JW-race/nested/a'), replacement = join(root, 'replacement');
    put(legacy, 'JW-race/nested/a', 'verified');
    put(root, 'replacement', 'replaced');
    // Match size, timestamp and frozen mode so the inode alone distinguishes the replacement.
    for (const file of [a, replacement]) utimesSync(file, 1700000000, 1700000000);
    chmodSync(a, 0o640);
    chmodSync(replacement, 0o440);
    const original = statSync(a), foreign = statSync(replacement);
    check.notEqual(original.ino, foreign.ino);
    const { queued: [item] } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
    const row = () => store.db.prepare('SELECT * FROM trash_queue WHERE id=?').get(item.id);
    const gc = await purgeChild({ ...f, item }, `
      const { lstatSync, linkSync } = fs;
      const timing = ${JSON.stringify(timing)};
      let target, last, movedTo, inspected = false;
      const saveDraft = () => {
        fs.writeFileSync(target, 'another draft', { flag: 'wx' });
        events.push(['draft', lstatSync(target).ino]);
      };
      fs.lstatSync = (path, options) => {
        const info = lstatSync(path, options);
        if (path === target && row()?.purgeStage === 'unlinking') {
          if (!movedTo && (fs.statSync(dirname(path)).mode & 0o200)) last = info;
        }
        if (path === movedTo && !inspected) {
          inspected = true;
          events.push(['checked', Number(info.ino)]);
        }
        return info;
      };
      fs.renameSync = (from, to) => {
        if (from === item.trashPath) target = join(to, 'nested/a');
        if (from === movedTo && to === target) {
          if (timing === 'before-link') saveDraft();
          events.push(['unexpected rename']);
        }
        if (from !== target) return renameSync(from, to);
        const source = ${JSON.stringify(replacement)};
        const fresh = lstatSync(source, { bigint: true });
        events.push(['swap', Number(last.ino), last.size === fresh.size && last.mtimeNs === fresh.mtimeNs &&
          last.mode === fresh.mode && last.dev === fresh.dev]);
        // Replace the name in the exact gap between the last lstat and the real rename.
        renameSync(source, from);
        movedTo = to;
        renameSync(from, to);
        if (timing === 'occupied') saveDraft();
      };
      fs.linkSync = (from, to) => {
        if (from !== movedTo || to !== target) return linkSync(from, to);
        // Save B at the syscall boundary, even if the caller just checked
        // that the destination was vacant. The kernel must refuse the link.
        if (timing === 'before-link') saveDraft();
        try { linkSync(from, to); }
        catch (error) { events.push(['link', error.code]); throw error; }
        events.push(['link', lstatSync(to).ino]);
        if (timing === 'after-link') {
          const other = join(store.dataRoot, 'other');
          fs.writeFileSync(other, 'another draft', { flag: 'wx' });
          renameSync(other, to);
          events.push(['draft', lstatSync(to).ino]);
        }
      };
      fs.unlinkSync = path => {
        if (path === target) events.push(['unexpected unlink']);
        if (path === movedTo) events.push(['unexpected sink unlink']);
        return unlinkSync(path);
      };
    `);
    const saved = row();
    try {
      const target = join(saved.purgePath, 'nested/a');
      const expected = [['swap', original.ino, true]];
      if (timing === 'occupied') expected.push(['draft', statSync(target).ino]);
      expected.push(['checked', foreign.ino]);
      if (!occupied || timing === 'after-link') expected.push(['link', foreign.ino]);
      if (timing === 'before-link' || timing === 'after-link') expected.push(['draft', statSync(target).ino]);
      if (timing === 'before-link' || timing === 'occupied') expected.push(['link', 'EEXIST']);
      check.deepEqual(gc.events, expected);
      check.deepEqual(gc.skipped, [item.id]);
      check.deepEqual(gc.deleted, []);
      check.equal(saved.purgeStage, 'unlinking');
      check.equal(saved.sinkId, treeIdentity(saved.sinkPath));
      const parent = dirname(saved.purgePath);
      const sinks = readdirSync(parent).filter(name => name.startsWith('.sink-'));
      check.equal(sinks.length, 1);
      const sink = join(parent, sinks[0]), names = readdirSync(sink);
      check.equal(saved.sinkPath, sink);
      check.equal(names.length, 1);
      const preserved = join(sink, names[0]);
      const mapping = [{ trashId: item.id, sinkName: names[0], originalRelPath: 'nested/a' }];
      check.deepEqual(sinkEntries(store, item.id), mapping);
      if (occupied) {
        check.equal(text(target), 'another draft');
        check.notEqual(statSync(target).ino, foreign.ino);
      } else {
        check.equal(statSync(target).ino, foreign.ino);
        check.equal(statSync(target).nlink, 2);
        check.equal(text(target), 'replaced');
      }
      if (timing === 'after-gc') {
        const mode = statSync(dirname(target)).mode & 0o777;
        chmodSync(dirname(target), mode | 0o200);
        put(root, 'draft', 'another draft');
        renameSync(join(root, 'draft'), target);
        chmodSync(dirname(target), mode);
        check.notEqual(statSync(target).ino, foreign.ino);
      }
      check.equal(statSync(preserved).ino, foreign.ino);
      check.equal(text(preserved), 'replaced');
      check.deepEqual((await store.runWatermarkGc(expiryOnly)).skipped, [item.id]);
      check.deepEqual(row(), saved);
      check.deepEqual(sinkEntries(store, item.id), mapping);
      check.equal(statSync(preserved).ino, foreign.ino);
      check.equal(text(preserved), 'replaced');
      check.equal(text(target), timing === 'free' ? 'replaced' : 'another draft');
      t.diagnostic(JSON.stringify(gc.events));
    } finally {
      if (saved?.purgePath && existsSync(saved.purgePath)) {
        chmodSync(saved.purgePath, 0o700);
        chmodSync(join(saved.purgePath, 'nested'), 0o700);
      }
    }
  });
}

// Observe transitions as well as the final row: a rollback to NULL alone
// cannot prove that a mismatched tree never reached 'freezing'.
const traceFreeze = `
  store.db.function('observe_stage', stage => { events.push(stage); return 0; });
  store.db.exec("CREATE TEMP TRIGGER trace_stage AFTER UPDATE OF purgeStage ON trash_queue " +
    "BEGIN SELECT observe_stage(NEW.purgeStage); END;");
  fs.fchmodSync = (fd, mode) => { events.push(['chmod', mode]); return fchmodSync(fd, mode); };
`;

for (const change of ['mode', 'content']) {
  test('冻结前发现' + (change === 'mode' ? '用户已把 0640 改成 0440' : '内容被等长覆盖') +
    '，在 staged 阶段归还且不改权限', posixPurge, async t => {
    const f = purgeFixture(t), { item, row, check } = f;
    const file = join(item.trashPath, 'nested/a'), original = row();
    if (change === 'mode') chmodSync(file, 0o440);
    else writeFileSync(file, 'modified');
    const before = treeIdentity(file);
    const gc = await purgeChild(f, traceFreeze);
    check.deepEqual(gc.events, ['staged', null]);
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.deepEqual(row(), original);
    check.deepEqual(treeIdentity(file), before);
    check.equal(text(file), change === 'mode' ? 'verified' : 'modified');
    check.equal(statSync(file).mode & 0o777, change === 'mode' ? 0o440 : 0o640);
  });
}

function treeIdentity(path) {
  const info = lstatSync(path, { bigint: true });
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}

function freezeRows(store, id) {
  return store.db.prepare('SELECT * FROM trash_frozen_modes WHERE trashId=? ORDER BY entryId').all(id)
    .map(row => ({ ...row }));
}

test('刚进入 freezing 时退出且没有冻结记录，恢复和下次清理都保留用户的 0440', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, check } = f;
  const original = row();
  // Exit at the first lstat after the phase commit, before any chmod.
  await check.rejects(purgeChild(f, `
    const stat = fs.lstatSync;
    fs.lstatSync = (path, ...args) => {
      const state = row();
      if (state?.purgeStage === 'freezing' && path === state.purgePath) process.exit(84);
      return stat(path, ...args);
    };
  `), { code: 84 });
  const saved = row();
  check.equal(saved.purgeStage, 'freezing');
  check.deepEqual(freezeRows(f.store, item.id), []);
  const path = join(saved.purgePath, 'nested/a');
  check.equal(statSync(path).mode & 0o777, 0o640);
  chmodSync(path, 0o440);
  const restored = await purgeChild(f, traceFreeze);
  check.deepEqual(restored.events, [null]);
  check.deepEqual(restored.skipped, [item.id]);
  check.deepEqual(row(), original);
  const file = join(item.trashPath, 'nested/a');
  check.equal(statSync(file).mode & 0o777, 0o440);
  const retry = await purgeChild(f, traceFreeze);
  check.deepEqual(retry.events, ['staged', null]);
  check.deepEqual(retry.skipped, [item.id]);
  check.deepEqual(retry.deleted, []);
  check.equal(statSync(file).mode & 0o777, 0o440);
  check.equal(text(file), 'verified');
});

for (const changed of [false, true]) {
  test('pending 阶段在 chmod ' + (changed ? '后' : '前') + '退出，重启不重置 0440 或继续删除', posixPurge, async t => {
    const f = purgeFixture(t), { item, row, store, check } = f;
    const file = join(item.trashPath, 'nested/a'), id = treeIdentity(file), originalMode = statSync(file).mode;
    await check.rejects(purgeChild(f, `
      fs.fchmodSync = (fd, mode) => {
        if (!fs.fstatSync(fd).isFile() || mode !== 0o440 || journal()[0]?.state !== 'pending') process.exit(89);
        if (${changed}) fchmodSync(fd, mode);
        process.exit(90);
      };
    `), { code: 90 });
    const saved = row(), path = join(saved.purgePath, 'nested/a');
    check.equal(saved.purgeStage, 'freezing');
    check.equal(statSync(path).mode & 0o777, changed ? 0o440 : 0o640);
    if (!changed) chmodSync(path, 0o440); // The user independently chose this mode.
    const pending = freezeRows(store, item.id);
    check.deepEqual(pending, [
      { trashId: item.id, entryId: id, originalMode, frozenMode: originalMode & ~0o222, state: 'pending',
        frozenCtimeNs: null, frozenMtimeNs: null },
    ]);
    const gc = await purgeChild(f, traceFreeze);
    check.deepEqual(gc.events, []);
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.deepEqual(row(), saved);
    check.deepEqual(freezeRows(store, item.id), pending);
    check.equal(treeIdentity(path), id);
    check.equal(statSync(path).mode & 0o777, 0o440);
    check.equal(text(path), 'verified');
  });
}

test('SQLite 阻止撤销自动恢复后，权限改回 0440 仍可通过冻结时间识别改动', posixPurge, async t => {
  const f = purgeFixture(t), { store, item, row, check } = f;
  const id = treeIdentity(join(item.trashPath, 'nested/a'));
  const gc = await purgeChild(f, `
    const cp = (await import('node:child_process')).default, spawn = cp.spawnSync;
    store.db.function('observe_revoke', id => { events.push(['revoke', id]); return 0; });
    store.db.exec("CREATE TEMP TRIGGER block_revoke BEFORE UPDATE OF state ON trash_frozen_modes " +
      "WHEN OLD.state='frozen' AND NEW.state='pending' BEGIN SELECT observe_revoke(OLD.entryId); " +
      "SELECT RAISE(ABORT, 'simulated journal failure'); END;");
    cp.spawnSync = (cmd, args, options) => {
      if (cmd !== 'lsof') return spawn(cmd, args, options);
      const file = join(args[1], 'nested/a'), snap = fs.statSync(file, { bigint: true });
      events.push(['freeze', Number(snap.mode & 0o777n), String(snap.ctimeNs), String(snap.mtimeNs)]);
      fs.chmodSync(file, 0o400);
      return { status: 0, stdout: 'busy', stderr: '' };
    };
  `);
  check.deepEqual(gc.skipped, [item.id]);
  check.deepEqual(gc.deleted, []);
  check.equal(gc.recoveryErrors[0].id, item.id);
  check.deepEqual(gc.events[1], ['revoke', id]);
  const staged = row().purgePath, file = join(staged, 'nested/a');
  const frozen = freezeRows(store, item.id).find(entry => entry.entryId === id);
  check.equal(frozen.state, 'frozen');
  check.equal(statSync(file).mode & 0o777, 0o400);
  chmodSync(file, 0o440);
  const current = statSync(file, { bigint: true });
  const retry = await purgeChild(f, traceFreeze);
  check.deepEqual(retry.events, []);
  check.deepEqual(retry.skipped, [item.id]);
  check.deepEqual(retry.deleted, []);
  check.deepEqual(gc.events[0], ['freeze', 0o440, frozen.frozenCtimeNs, frozen.frozenMtimeNs]);
  check.notEqual(String(current.ctimeNs), frozen.frozenCtimeNs);
  check.equal(String(current.mtimeNs), frozen.frozenMtimeNs);
  check.equal(row().purgePath, staged);
  check.equal(statSync(file).mode & 0o777, 0o440);
  check.equal(text(file), 'verified');
  check.equal(freezeRows(store, item.id).find(entry => entry.entryId === id).state, 'pending');
  check.deepEqual((await purgeChild(f, traceFreeze)).events, []);
  check.equal(statSync(file).mode & 0o777, 0o440);
});

test('冻结后用户把 0440 收紧到 0400，撤销自动恢复后改回 0440 也不再放宽权限', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, store, check } = f;
  const id = treeIdentity(join(item.trashPath, 'nested/a'));
  const result = await purgeChild(f, `
    const cp = (await import('node:child_process')).default, spawn = cp.spawnSync;
    cp.spawnSync = (cmd, args, opts) => {
      if (cmd !== 'lsof') return spawn(cmd, args, opts);
      const path = join(args[1], 'nested/a');
      events.push([journal().find(r => r.entryId === ${JSON.stringify(id)}).state, fs.statSync(path).mode & 0o777]);
      fs.chmodSync(path, 0o400);
      return { status: 0, stdout: 'busy', stderr: '' };
    };
  `);
  check.deepEqual(result.events, [['frozen', 0o440]]);
  check.deepEqual(result.skipped, [item.id]);
  check.deepEqual(result.deleted, []);
  const saved = row(), file = join(saved.purgePath, 'nested/a');
  check.equal(saved.purgeStage, 'freezing');
  check.equal(statSync(file).mode & 0o777, 0o400);
  check.equal(treeIdentity(file), id);
  const journal = freezeRows(store, item.id);
  check.equal(journal.find(r => r.entryId === id).state, 'pending');
  const retry = await purgeChild(f, traceFreeze);
  check.deepEqual(retry.events, []);
  check.deepEqual(retry.skipped, [item.id]);
  check.deepEqual(row(), saved);
  check.equal(statSync(file).mode & 0o777, 0o400);
  check.equal(text(file), 'verified');
  check.deepEqual(freezeRows(store, item.id), journal);
  chmodSync(file, 0o440);
  const later = await purgeChild(f, traceFreeze);
  check.deepEqual(later.events, []);
  check.deepEqual(later.skipped, [item.id]);
  check.deepEqual(later.deleted, []);
  check.deepEqual(row(), saved);
  check.deepEqual(freezeRows(store, item.id), journal);
  check.equal(statSync(file).mode & 0o777, 0o440);
  check.equal(treeIdentity(file), id);
  check.equal(text(file), 'verified');
});

function mixedFreezeFixture(t, legacy) {
  const f = purgeFixture(t), { store, item } = f;
  const parent = join(dirname(item.trashPath), '.purge-00000000-0000-4000-8000-000000000003');
  const staged = join(parent, item.id), a = join(staged, 'nested/a'), b = join(staged, 'nested/b');
  mkdirSync(parent, { mode: 0o700 });
  renameSync(item.trashPath, staged);
  put(staged, 'nested/b', 'pending');
  chmodSync(b, 0o640);
  const mode = statSync(a).mode, frozen = mode & ~0o222;
  const keyA = treeIdentity(a), keyB = treeIdentity(b);
  if (legacy) store.db.exec(`DROP TABLE trash_frozen_modes;
    CREATE TABLE trash_frozen_modes (
      trashId TEXT NOT NULL REFERENCES trash_queue(id) ON DELETE CASCADE,
      entryId TEXT NOT NULL, originalMode INTEGER NOT NULL, frozenMode INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','frozen')),
      PRIMARY KEY(trashId,entryId)
    ) WITHOUT ROWID;`);
  store.db.prepare("UPDATE trash_queue SET purgeStage='freezing',purgePath=? WHERE id=?").run(staged, item.id);
  const insert = store.db.prepare(`INSERT INTO trash_frozen_modes
    (trashId,entryId,originalMode,frozenMode,state) VALUES (?,?,?,?,?)`);
  insert.run(item.id, keyA, mode, frozen, 'frozen');
  insert.run(item.id, keyB, mode, frozen, 'pending');
  chmodSync(a, 0o440);
  chmodSync(b, 0o440);
  if (!legacy) {
    const frozenInfo = statSync(a, { bigint: true });
    store.db.prepare('UPDATE trash_frozen_modes SET frozenCtimeNs=?, frozenMtimeNs=? WHERE trashId=? AND entryId=?')
      .run(String(frozenInfo.ctimeNs), String(frozenInfo.mtimeNs), item.id, keyA);
  }
  return { ...f, staged, a, b, keyA, keyB, mode, frozen };
}

test('旧四态表没有冻结时间，升级后不根据当前文件补写时间或恢复权限', posixPurge, async t => {
  const f = mixedFreezeFixture(t, false), { store, item, row, check, a, keyA } = f;
  store.db.exec(`ALTER TABLE trash_frozen_modes DROP COLUMN frozenCtimeNs;
    ALTER TABLE trash_frozen_modes DROP COLUMN frozenMtimeNs;`);
  const original = freezeRows(store, item.id), saved = row();
  check.equal(original.find(r => r.entryId === keyA).state, 'frozen');
  const expected = original.map(r => ({ ...r, state: 'pending', frozenCtimeNs: null, frozenMtimeNs: null }));
  for (let n = 0; n < 2; n++) {
    const gc = await purgeChild(f, traceFreeze);
    check.deepEqual(gc.events, []);
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.deepEqual(row(), saved);
    check.deepEqual(freezeRows(store, item.id), expected);
    check.equal(statSync(a).mode & 0o777, 0o440);
  }
  const columns = store.db.prepare('PRAGMA table_info(trash_frozen_modes)').all();
  for (const name of ['frozenCtimeNs', 'frozenMtimeNs']) check.equal(columns.find(c => c.name === name)?.type, 'TEXT');
});

test('只差一纳秒的文件修改时间也会阻止自动恢复', posixPurge, async t => {
  const f = mixedFreezeFixture(t, false), { store, item, check, a, keyA } = f;
  const snap = statSync(a, { bigint: true });
  store.db.prepare('UPDATE trash_frozen_modes SET frozenMtimeNs=? WHERE trashId=? AND entryId=?')
    .run(String(snap.mtimeNs + 1n), item.id, keyA);
  const gc = await purgeChild(f, traceFreeze);
  check.deepEqual(gc.events, []);
  check.deepEqual(gc.skipped, [item.id]);
  const record = freezeRows(store, item.id).find(r => r.entryId === keyA);
  check.equal(record.state, 'pending');
  check.equal(record.frozenCtimeNs, String(snap.ctimeNs));
  check.equal(record.frozenMtimeNs, String(snap.mtimeNs + 1n));
  check.equal(statSync(a).mode & 0o777, 0o440);
});

test('记录恢复状态时文件权限来回变化，修改权限前再次核对打开的文件', posixPurge, async t => {
  const f = mixedFreezeFixture(t, false), { store, item, check, a, keyA } = f;
  const before = statSync(a, { bigint: true });
  const gc = await purgeChild(f, `
    const file = ${JSON.stringify(a)};
    store.db.function('change_mode', () => {
      fs.chmodSync(file, 0o400);
      fs.chmodSync(file, 0o440);
      events.push('changed');
      return 0;
    });
    store.db.exec("CREATE TEMP TRIGGER interleave_restore AFTER UPDATE OF state ON trash_frozen_modes " +
      "WHEN NEW.state='restoring' BEGIN SELECT change_mode(); END;");
    fs.fchmodSync = (fd, mode) => { events.push(['chmod', mode]); return fchmodSync(fd, mode); };
  `);
  check.deepEqual(gc.events, ['changed']);
  check.deepEqual(gc.skipped, [item.id]);
  check.deepEqual(gc.deleted, []);
  const after = statSync(a, { bigint: true });
  check.equal(after.mode, before.mode);
  check.equal(after.mtimeNs, before.mtimeNs);
  check.notEqual(after.ctimeNs, before.ctimeNs);
  check.equal(freezeRows(store, item.id).find(r => r.entryId === keyA).state, 'pending');
  check.deepEqual((await purgeChild(f, traceFreeze)).events, []);
  check.equal(statSync(a).mode & 0o777, 0o440);
});

test('恢复时打开文件才发现用户收紧权限，改回冻结值后也不再尝试恢复', posixPurge, async t => {
  const f = mixedFreezeFixture(t, false);
  const { store, item, check, a, keyA } = f;
  const gc = await purgeChild(f, `
    const open = fs.openSync;
    fs.openSync = (path, ...args) => {
      if (path === ${JSON.stringify(a)}) {
        events.push(fs.statSync(path).mode & 0o777);
        fs.chmodSync(path, 0o400);
      }
      return open(path, ...args);
    };
  `);
  check.deepEqual(gc.events, [0o440]);
  check.deepEqual(gc.skipped, [item.id]);
  check.equal(statSync(a).mode & 0o777, 0o400);
  const journal = freezeRows(store, item.id);
  check.equal(journal.find(r => r.entryId === keyA).state, 'pending');
  chmodSync(a, 0o440);
  const retry = await purgeChild(f, traceFreeze);
  check.deepEqual(retry.events, []);
  check.deepEqual(retry.skipped, [item.id]);
  check.deepEqual(freezeRows(store, item.id), journal);
  check.equal(statSync(a).mode & 0o777, 0o440);
  check.equal(text(a), 'verified');
});

test('旧版两态表的 frozen 一律迁为 pending，升级前收紧至 0440 的文件不再改动', posixPurge, async t => {
  const f = mixedFreezeFixture(t, true);
  const { store, item, row, check, dataRoot, staged, a, b, keyA, keyB, frozen } = f;
  // v9 could have finished restoring A without updating its journal.
  chmodSync(a, 0o640);
  chmodSync(a, 0o440);
  const before = freezeRows(store, item.id);
  check.deepEqual(new Map(before.map(r => [r.entryId, r.state])), new Map([[keyA, 'frozen'], [keyB, 'pending']]));
  const migrated = before.map(r => ({ ...r, state: 'pending', frozenCtimeNs: null, frozenMtimeNs: null }));
  const reopened = new SharedTaskStore({ dataRoot, tmutil: false });
  try {
    check.deepEqual(freezeRows(reopened, item.id), migrated);
    check.throws(() => reopened.db.prepare("UPDATE trash_frozen_modes SET state='other'").run(), /CHECK/);
    check.equal(statSync(a).mode & 0o777, 0o440);
  } finally { reopened.close(); }
  for (let i = 0; i < 2; i++) {
    const gc = await purgeChild(f, traceFreeze);
    check.deepEqual(gc.events, []);
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.equal(row().purgePath, staged);
    check.deepEqual(freezeRows(store, item.id), migrated);
    check.equal(statSync(a).mode, frozen);
    check.equal(statSync(b).mode, frozen);
    check.equal(text(a), 'verified');
    check.equal(text(b), 'pending');
  }
});

test('现行四态表中待核实的 B 不会导致已恢复的 A 在重启时再次放宽权限', posixPurge, async t => {
  const f = mixedFreezeFixture(t, false);
  const { store, item, row, check, staged, a, b, keyA, keyB, mode, frozen } = f;
  const observe = `
    fs.fchmodSync = (fd, mode) => {
      events.push([fs.fstatSync(fd).ino, mode, journal().find(r => r.entryId === ${JSON.stringify(keyA)}).state]);
      fchmodSync(fd, mode);
    };
  `;
  const first = await purgeChild(f, observe);
  check.deepEqual(first.events, [[statSync(a).ino, 0o640, 'restoring']]);
  check.deepEqual(first.skipped, [item.id]);
  check.equal(statSync(a).mode, mode);
  check.equal(statSync(b).mode, frozen);
  const journal = freezeRows(store, item.id);
  check.deepEqual(new Map(journal.map(r => [r.entryId, r.state])), new Map([[keyA, 'restored'], [keyB, 'pending']]));
  check.equal(row().purgePath, staged);
  check.throws(() => store.db.prepare("UPDATE trash_frozen_modes SET state='other'").run(), /CHECK/);
  chmodSync(a, 0o440);
  const next = await purgeChild(f, observe);
  check.deepEqual(next.events, []);
  check.deepEqual(next.skipped, [item.id]);
  check.deepEqual(next.deleted, []);
  check.deepEqual(freezeRows(store, item.id), journal);
  check.equal(row().purgePath, staged);
  check.equal(statSync(a).mode, frozen);
  check.equal(statSync(b).mode, frozen);
  check.equal(text(a), 'verified');
  check.equal(text(b), 'pending');
});

for (const applied of [false, true]) {
  test('恢复权限在 chmod ' + (applied ? '后' : '前') + '中断，重启不再修改 restoring 条目', posixPurge, async t => {
    const f = purgeFixture(t), { item, row, store, check } = f;
    const id = treeIdentity(join(item.trashPath, 'nested/a'));
    await check.rejects(purgeChild(f, `
      fs.fchmodSync = (fd, mode) => {
        if (fs.fstatSync(fd).isFile() && mode === 0o640) {
          if (journal().find(r => r.entryId === ${JSON.stringify(id)}).state !== 'restoring') process.exit(91);
          if (${applied}) fchmodSync(fd, mode);
          process.exit(92);
        }
        return fchmodSync(fd, mode);
      };
    `, { PATH: '' }), { code: 92 });
    const saved = row(), file = join(saved.purgePath, 'nested/a');
    const journal = freezeRows(store, item.id);
    check.equal(journal.find(r => r.entryId === id).state, 'restoring');
    check.equal(statSync(file).mode & 0o777, applied ? 0o640 : 0o440);
    if (applied) chmodSync(file, 0o440);
    const retry = await purgeChild(f, traceFreeze);
    check.deepEqual(retry.events, []);
    check.deepEqual(retry.skipped, [item.id]);
    check.deepEqual(retry.deleted, []);
    check.deepEqual(row(), saved);
    check.deepEqual(freezeRows(store, item.id), journal);
    check.equal(statSync(file).mode & 0o777, 0o440);
    check.equal(text(file), 'verified');
  });
}

test('升级旧版文件路径映射后可按独立记录找到原件，重复打开不丢失', posixPurge, async t => {
  const f = purgeFixture(t), { store, item, row, check } = f;
  const parent = join(dirname(item.trashPath), '.purge-00000000-0000-4000-8000-000000000004');
  const staged = join(parent, item.id), sink = join(parent, '.sink-abc'), saved = join(sink, 'saved-a');
  mkdirSync(sink, { recursive: true, mode: 0o700 });
  renameSync(item.trashPath, staged);
  renameSync(join(staged, 'nested/a'), saved);
  store.db.exec('DROP TABLE trash_sink_entries');
  store.db.prepare(`UPDATE trash_queue SET purgeStage='unlinking',purgePath=?,sinkPath=?,sinkId=?,sinkRelMapJson=?
    WHERE id=?`).run(staged, sink, treeIdentity(sink), JSON.stringify([{ sinkPath: saved, originalRelPath: 'nested/a' }]), item.id);
  for (let attempt = 0; attempt < 2; attempt++) {
    const gc = await purgeChild(f, '');
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.equal(row().sinkRelMapJson, null);
    check.deepEqual(sinkEntries(store, item.id), [{ trashId: item.id, sinkName: 'saved-a', originalRelPath: 'nested/a' }]);
    check.equal(text(saved), 'verified');
  }
});

test('旧库只有改权限前的记录，升级后保留为 pending', posixPurge, async t => {
  const { store, dataRoot, item, row, check } = purgeFixture(t);
  const parent = join(dirname(item.trashPath), '.purge-00000000-0000-4000-8000-000000000002');
  const staged = join(parent, item.id), file = join(staged, 'nested/a');
  mkdirSync(parent, { mode: 0o700 });
  renameSync(item.trashPath, staged);
  const id = treeIdentity(file), mode = statSync(file).mode;
  chmodSync(file, 0o440);
  store.db.exec('DROP TABLE trash_frozen_modes');
  store.db.prepare("UPDATE trash_queue SET purgeStage='freezing',purgePath=?,frozenModesJson=? WHERE id=?")
    .run(staged, JSON.stringify([[id, mode]]), item.id);
  const reopened = new SharedTaskStore({ dataRoot, tmutil: false });
  try {
    check.deepEqual(freezeRows(reopened, item.id), [
      { trashId: item.id, entryId: id, originalMode: mode, frozenMode: mode & ~0o222, state: 'pending',
        frozenCtimeNs: null, frozenMtimeNs: null },
    ]);
    check.deepEqual((await reopened.runWatermarkGc(expiryOnly)).skipped, [item.id]);
    check.equal(row().frozenModesJson, null);
    check.equal(row().purgePath, staged);
    check.equal(statSync(file).mode & 0o777, 0o440);
    check.equal(text(file), 'verified');
  } finally { reopened.close(); }
});

test('移出文件时用户收紧目录权限，清理结束和再次清理都不会放宽权限', posixPurge, async t => {
  const f = fixture(t), { root, store, check } = f;
  const legacy = join(root, 'legacy');
  put(legacy, 'JW-directory/nested/a', 'before');
  chmodSync(join(legacy, 'JW-directory/nested'), 0o755);
  const { queued: [item] } = store.cleanupLegacyWorkspaces(legacy, { dryRun: false, graceMs: 0 });
  const gc = await purgeChild({ ...f, item }, `
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      const state = row();
      if (state?.purgeStage === 'unlinking' && from === join(state.purgePath, 'nested/a')) {
        events.push(fs.statSync(dirname(from)).mode & 0o777);
        fs.chmodSync(dirname(from), 0o500);
      }
    };
  `);
  const state = store.db.prepare('SELECT * FROM trash_queue WHERE id=?').get(item.id);
  try {
    check.deepEqual(gc.events, [0o755]);
    check.deepEqual(gc.skipped, [item.id]);
    check.equal(state.purgeStage, 'unlinking');
    const nested = join(state.purgePath, 'nested');
    check.equal(statSync(nested).mode & 0o777, 0o500);
    check.deepEqual((await store.runWatermarkGc(expiryOnly)).skipped, [item.id]);
    check.equal(statSync(nested).mode & 0o777, 0o500);
  } finally {
    if (state?.purgePath && existsSync(state.purgePath)) chmodSync(state.purgePath, 0o700);
  }
});

test('仅冻结了子文件就退出，重启只恢复有记录的文件，不改父目录权限', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, check, store } = f;
  const file = join(item.trashPath, 'nested/a'), id = treeIdentity(file), mode = statSync(file).mode;
  const original = row();
  // A separate connection sees pending at the OS call, then frozen before
  // the descriptor is closed, with no permission changes to the parent yet.
  await check.rejects(purgeChild(f, `
    const { closeSync } = fs;
    let changed;
    fs.fchmodSync = (fd, mode) => {
      const state = row();
      if (!fs.fstatSync(fd).isFile() || mode !== 0o440 || state.purgeStage !== 'freezing') process.exit(85);
      const records = journal();
      if (records.length !== 1 || records[0].state !== 'pending' || records[0].entryId !== ${JSON.stringify(id)}
          || records[0].originalMode !== ${mode}) process.exit(86);
      fchmodSync(fd, mode);
      changed = fd;
    };
    fs.closeSync = fd => {
      closeSync(fd);
      if (fd === changed) process.exit(journal()[0].state === 'frozen' ? 87 : 88);
    };
  `), { code: 87 });
  const saved = row();
  const frozenInfo = statSync(join(saved.purgePath, 'nested/a'), { bigint: true });
  check.deepEqual(freezeRows(store, item.id), [
    { trashId: item.id, entryId: id, originalMode: mode, frozenMode: mode & ~0o222, state: 'frozen',
      frozenCtimeNs: String(frozenInfo.ctimeNs), frozenMtimeNs: String(frozenInfo.mtimeNs) },
  ]);
  const nested = join(saved.purgePath, 'nested');
  check.equal(statSync(join(nested, 'a')).mode & 0o777, 0o440);
  const parentMode = statSync(nested).mode & 0o777;
  const readOnly = parentMode & ~0o222;
  chmodSync(nested, readOnly);
  try {
    const gc = await store.runWatermarkGc(expiryOnly);
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.deepEqual(row(), original);
    check.deepEqual(freezeRows(store, item.id), []);
    check.equal(statSync(file).mode, mode);
    check.equal(statSync(dirname(file)).mode & 0o777, readOnly);
    check.equal(text(file), 'verified');
  } finally {
    chmodSync(existsSync(nested) ? nested : dirname(file), parentMode);
  }
});

test('符号链接替换了目标文件，保留链接和原相对路径，不尝试归还或删除', posixPurge, async t => {
  const { readlinkSync } = await import('node:fs');
  const f = purgeFixture(t), { root, store, item, row, check } = f;
  const outside = join(root, 'outside');
  put(root, 'outside', 'kept');
  const gc = await purgeChild(f, `
    const { linkSync } = fs;
    let moved;
    fs.renameSync = (from, to) => {
      const state = row();
      if (from === moved) events.push('unexpected rename');
      if (state?.purgeStage === 'unlinking' && from === join(state.purgePath, 'nested/a')) {
        const link = join(store.dataRoot, 'replacement');
        fs.symlinkSync(${JSON.stringify(outside)}, link);
        renameSync(link, from);
        moved = to;
        events.push('swap');
      }
      return renameSync(from, to);
    };
    fs.linkSync = (from, to) => {
      if (from === moved) events.push('unexpected link');
      return linkSync(from, to);
    };
    fs.unlinkSync = path => {
      if (path === moved) events.push('unexpected unlink');
      return unlinkSync(path);
    };
  `);
  const saved = row();
  try {
    check.deepEqual(gc.events, ['swap']);
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.equal(lstatSync(join(saved.purgePath, 'nested/a'), { throwIfNoEntry: false }), undefined);
    const [name] = readdirSync(saved.sinkPath);
    const preserved = join(saved.sinkPath, name);
    const mapping = [{ trashId: item.id, sinkName: name, originalRelPath: 'nested/a' }];
    check.deepEqual(sinkEntries(store, item.id), mapping);
    check.ok(lstatSync(preserved).isSymbolicLink());
    check.equal(readlinkSync(preserved), outside);
    check.deepEqual((await store.runWatermarkGc(expiryOnly)).skipped, [item.id]);
    check.deepEqual(row(), saved);
    check.deepEqual(sinkEntries(store, item.id), mapping);
    check.equal(readlinkSync(preserved), outside);
    check.equal(text(outside), 'kept');
  } finally {
    if (saved?.purgePath && existsSync(saved.purgePath)) {
      chmodSync(saved.purgePath, 0o700);
      chmodSync(join(saved.purgePath, 'nested'), 0o700);
    }
  }
});

test('移入私有目录后崩溃，恢复清理不会删除目录中的文件', posixPurge, async t => {
  const f = purgeFixture(t), { root, store, item, row, check } = f;
  const ino = statSync(join(item.trashPath, 'nested/a')).ino;
  await check.rejects(purgeChild(f, `
    fs.renameSync = (from, to) => {
      const state = row();
      renameSync(from, to);
      if (state?.purgeStage === 'unlinking' && from === join(state.purgePath, 'nested/a')) process.exit(83);
    };
  `), { code: 83 });
  const saved = row(), parent = dirname(saved.purgePath);
  const sinkName = readdirSync(parent).find(name => name.startsWith('.sink-'));
  check.equal(saved.purgeStage, 'unlinking');
  check.ok(sinkName);
  const sink = join(parent, sinkName), names = readdirSync(sink);
  check.equal(names.length, 1);
  const preserved = join(sink, names[0]);
  // The private directory alone must prevent final cleanup even when the old
  // and staged names have both disappeared.
  const moved = join(root, 'moved');
  chmodSync(saved.purgePath, 0o700); // Moving the directory also updates its '..' entry.
  renameSync(saved.purgePath, moved);
  chmodSync(join(moved, 'nested'), 0o700);
  check.equal(saved.sinkPath, sink);
  check.equal(saved.sinkId, treeIdentity(sink));
  const mapping = [{ trashId: item.id, sinkName: names[0], originalRelPath: 'nested/a' }];
  check.deepEqual(sinkEntries(store, item.id), mapping);
  check.deepEqual((await store.runWatermarkGc(expiryOnly)).skipped, [item.id]);
  check.deepEqual(row(), saved);
  check.deepEqual(sinkEntries(store, item.id), mapping);
  check.equal(statSync(preserved).ino, ino);
  check.equal(text(preserved), 'verified');
});

test('正常删除时文件移入前已单独记录路径，清理队列记录时一并移除残留映射', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, store, check } = f;
  const gc = await purgeChild(f, `
    // Keep a stale mapping until deletion of the queue row to exercise ON DELETE CASCADE.
    store.db.exec("CREATE TEMP TRIGGER keep_mapping AFTER DELETE ON trash_sink_entries " +
      "WHEN EXISTS (SELECT 1 FROM trash_queue WHERE id=OLD.trashId) BEGIN " +
      "INSERT INTO trash_sink_entries VALUES (OLD.trashId, OLD.sinkName, OLD.originalRelPath); END;");
    store.db.exec("CREATE TEMP TRIGGER reject_json BEFORE UPDATE OF sinkRelMapJson ON trash_queue " +
      "BEGIN SELECT RAISE(ABORT, 'legacy mapping update'); END;");
    const entries = () => db.prepare('SELECT * FROM trash_sink_entries WHERE trashId=?').all(item.id);
    fs.renameSync = (from, to) => {
      const state = row();
      if (state?.purgeStage === 'unlinking' && from === join(state.purgePath, 'nested/a')) {
        events.push([to.slice(state.sinkPath.length + 1), entries()]);
      }
      return renameSync(from, to);
    };
    fs.rmdirSync = path => {
      const state = row();
      if (path === state?.sinkPath) events.push(entries());
      return rmdirSync(path);
    };
  `);
  const expected = [{ trashId: item.id, sinkName: gc.events[0][0], originalRelPath: 'nested/a' }];
  check.deepEqual(gc.events, [[expected[0].sinkName, expected], expected]);
  check.deepEqual(gc.deleted, [item.id]);
  check.deepEqual(gc.skipped, []);
  check.equal(row(), undefined);
  check.deepEqual(sinkEntries(store, item.id), []);
});

for (const replaced of [false, true]) {
  test('删除暂存根目录后退出，' + (replaced ? '保留同名但身份不同的空目录' : '重启清理已核实的空目录和队列记录'),
    posixPurge, async t => {
      const f = purgeFixture(t), { root, store, item, row, check } = f;
      await check.rejects(purgeChild(f, `
        fs.rmdirSync = path => {
          const state = row();
          rmdirSync(path);
          if (state?.purgeStage === 'unlinking' && path === state.purgePath) process.exit(88);
        };
      `), { code: 88 });
      const saved = row(), parent = dirname(saved.purgePath);
      check.equal(saved.purgeStage, 'unlinking');
      check.equal(existsSync(item.trashPath), false);
      check.equal(existsSync(saved.purgePath), false);
      check.equal(dirname(saved.sinkPath), parent);
      check.equal(saved.sinkId, treeIdentity(saved.sinkPath));
      check.deepEqual(readdirSync(saved.sinkPath), []);
      const tracked = () => store.db.prepare('SELECT count(*) AS n FROM trash_frozen_modes WHERE trashId=?').get(item.id).n;
      const before = tracked();
      check.ok(before > 0);
      if (replaced) {
        renameSync(saved.sinkPath, join(root, 'moved-sink'));
        mkdirSync(saved.sinkPath, { mode: 0o700 });
        check.notEqual(treeIdentity(saved.sinkPath), saved.sinkId);
      }
      const gc = await store.runWatermarkGc(expiryOnly);
      check.deepEqual(gc.skipped, replaced ? [item.id] : []);
      check.equal(existsSync(saved.sinkPath), replaced);
      check.equal(existsSync(parent), replaced);
      check.deepEqual(row(), replaced ? saved : undefined);
      check.equal(tracked(), replaced ? before : 0);
    });
}

test('恢复权限遇到 EIO 保留 freezing 和原路径记录，重试完整恢复后才归还', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, store, check } = f;
  const original = row();
  const fault = `
    fs.fchmodSync = (fd, mode) => {
      if (fs.fstatSync(fd).isFile() && mode === 0o640) {
        events.push([row().purgeStage, fs.fstatSync(fd).mode & 0o777]);
        throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
      }
      return fchmodSync(fd, mode);
    };
  `;
  // ENOENT on lsof triggers the normal return path, before any unlink.
  const first = await purgeChild(f, fault, { PATH: '' });
  check.deepEqual(first.events, [['freezing', 0o440]]);
  check.deepEqual(first.deleted, []);
  check.deepEqual(first.skipped, [item.id]);
  check.equal(first.recoveryErrors[0].id, item.id);
  const saved = row();
  check.equal(saved.purgeStage, 'freezing');
  check.equal(existsSync(item.trashPath), false);
  check.equal(statSync(join(saved.purgePath, 'nested/a')).mode & 0o777, 0o440);
  const failedRetry = await purgeChild(f, fault);
  check.deepEqual(failedRetry.events, [['freezing', 0o440]]);
  check.deepEqual(row(), saved);
  check.equal(existsSync(item.trashPath), false);
  const recovered = await store.runWatermarkGc(expiryOnly);
  check.deepEqual(recovered.deleted, []);
  check.deepEqual(recovered.skipped, [item.id]);
  check.deepEqual(row(), original);
  check.equal(existsSync(dirname(saved.purgePath)), false);
  check.equal(statSync(join(item.trashPath, 'nested/a')).mode & 0o777, 0o640);
  check.equal(read(item.trashPath, 'nested/a'), 'verified');
});

test('移动后首次冻结前退出，恢复 staged 不碰用户改成 0440 的文件', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, store, check } = f;
  const original = row();
  chmodSync(join(item.trashPath, 'nested/a'), 0o440);
  await check.rejects(purgeChild(f, `
    fs.renameSync = (from, to) => {
      if (from !== item.trashPath) return renameSync(from, to);
      const state = row();
      if (state.purgeStage !== 'staged' || state.purgePath !== to) process.exit(80);
      renameSync(from, to);
      process.exit(81);
    };
  `), { code: 81 });
  const saved = row();
  check.equal(saved.purgeStage, 'staged');
  check.equal(statSync(join(saved.purgePath, 'nested/a')).mode & 0o777, 0o440);
  const gc = await purgeChild(f, `
    fs.fchmodSync = (fd, mode) => { events.push(mode); return fchmodSync(fd, mode); };
  `);
  check.deepEqual(gc.events, []);
  check.deepEqual(gc.skipped, [item.id]);
  check.deepEqual(row(), original);
  check.equal(statSync(join(item.trashPath, 'nested/a')).mode & 0o777, 0o440);
  const retry = await store.runWatermarkGc(expiryOnly);
  check.deepEqual(retry.skipped, [item.id]);
  check.deepEqual(retry.deleted, []);
  check.equal(statSync(join(item.trashPath, 'nested/a')).mode & 0o777, 0o440);
  check.equal(read(item.trashPath, 'nested/a'), 'verified');
});

test('删除空暂存父目录后进程退出，下次清理只移除已完成的 unlinking 记录', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, store, check } = f;
  await check.rejects(purgeChild(f, `
    fs.rmdirSync = path => {
      const state = row();
      rmdirSync(path);
      if (state?.purgeStage === 'unlinking' && path === dirname(state.purgePath)) process.exit(82);
    };
  `), { code: 82 });
  const saved = row();
  check.equal(saved.purgeStage, 'unlinking');
  check.equal(existsSync(dirname(saved.purgePath)), false);
  check.equal(existsSync(item.trashPath), false);
  const gc = await store.runWatermarkGc(expiryOnly);
  check.deepEqual(gc.skipped, []);
  check.equal(row(), undefined);
  check.equal(store.db.prepare('SELECT count(*) AS n FROM trash_queue').get().n, 0);
});

test('旧库增加清理记录和冻结索引，找回目录时不猜测用户原权限', posixPurge, async t => {
  const f = purgeFixture(t), { item, row, store, dataRoot, check } = f;
  const before = row();
  const parent = join(dirname(item.trashPath), '.purge-00000000-0000-4000-8000-000000000001');
  mkdirSync(parent, { mode: 0o700 });
  const staged = join(parent, item.id);
  chmodSync(join(item.trashPath, 'nested/a'), 0o440);
  renameSync(item.trashPath, staged);
  store.db.exec(`DROP TABLE trash_frozen_modes;
    ALTER TABLE trash_queue DROP COLUMN sinkPath;
    ALTER TABLE trash_queue DROP COLUMN sinkId;
    ALTER TABLE trash_queue DROP COLUMN sinkRelMapJson;
    ALTER TABLE trash_queue DROP COLUMN purgeStage;
    ALTER TABLE trash_queue DROP COLUMN purgePath;
    ALTER TABLE trash_queue DROP COLUMN frozenModesJson;`);
  const reopened = new SharedTaskStore({ dataRoot, tmutil: false });
  try {
    const columns = reopened.db.prepare('PRAGMA table_info(trash_queue)').all();
    for (const name of ['purgeStage', 'purgePath', 'frozenModesJson', 'sinkPath', 'sinkId', 'sinkRelMapJson']) {
      check.equal(columns.find(c => c.name === name).type, 'TEXT');
    }
    const journal = reopened.db.prepare('PRAGMA table_info(trash_frozen_modes)').all();
    check.deepEqual(journal.filter(c => c.pk).map(c => [c.name, c.pk]), [['trashId', 1], ['entryId', 2]]);
    const gc = await reopened.runWatermarkGc(expiryOnly);
    check.deepEqual(gc.skipped, [item.id]);
    check.deepEqual(gc.deleted, []);
    check.equal(existsSync(parent), false);
    check.equal(read(item.trashPath, 'nested/a'), 'verified');
    check.equal(statSync(join(item.trashPath, 'nested/a')).mode & 0o777, 0o440);
    check.deepEqual(row(), before);
  } finally { reopened.close(); }
});

for (const edit of ['add', 'replace']) {
  test('解冻后发现' + (edit === 'add' ? '未核对的文件名' : '同名替换的文件') + '，保留新文件且不继续删除',
    posixPurge, async t => {
      const f = purgeFixture(t), { item, row, store, check } = f;
      const gc = await purgeChild(f, `
        fs.fchmodSync = (fd, mode) => {
          fchmodSync(fd, mode);
          if (!(mode & 0o200) || !fs.fstatSync(fd).isDirectory()) return;
          const state = row();
          if (state?.purgeStage !== 'unlinking') return;
          const dir = join(state.purgePath, 'nested');
          if (fs.fstatSync(fd).ino !== fs.statSync(dir).ino) return;
          const replace = ${edit === 'replace'};
          if (replace) renameSync(join(dir, 'a'), join(store.dataRoot, 'kept'));
          fs.writeFileSync(join(dir, replace ? 'a' : 'draft.ts'), 'new file', { flag: 'wx' });
          events.push('injected');
        };
        fs.unlinkSync = path => {
          if (row()?.purgePath && path.startsWith(row().purgePath)) events.push('unexpected unlink');
          return unlinkSync(path);
        };
      `);
      const saved = row();
      try {
        check.deepEqual(gc.events, ['injected']);
        check.deepEqual(gc.skipped, [item.id]);
        check.equal(saved.purgeStage, 'unlinking');
        const file = edit === 'add' ? 'nested/draft.ts' : 'nested/a';
        check.equal(read(saved.purgePath, file), 'new file');
        if (edit === 'add') check.equal(read(saved.purgePath, 'nested/a'), 'verified');
        check.deepEqual((await store.runWatermarkGc(expiryOnly)).skipped, [item.id]);
        check.equal(read(saved.purgePath, file), 'new file');
      } finally {
        if (saved?.purgePath && existsSync(saved.purgePath)) {
          chmodSync(saved.purgePath, 0o700);
          chmodSync(join(saved.purgePath, 'nested'), 0o700);
        }
      }
    });
}

