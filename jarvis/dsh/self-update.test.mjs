import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { lockSync } from 'proper-lockfile';
import {
  acquireStorageLocks, acquireUpdateLock, atomicSwitchReleaseLink, cancelTransaction, clearDrainProbe, collectRuntimeWriterPids,
  computeDependencyHash, computeSnapshotIntegrity, createPrecisionBackup, createTransaction,
  detectRunningRelease, dismissLastResult, finishTransaction, mutateTransaction, pruneOldReleasesAndBackups,
  readJson, readScreenshotAsset, readSelfUpdateState, readSelfUpdateSummary, registerStagedRelease,
  recoverInterruptedUpdate, resolveNode24Executable, resolveRuntimePaths, resolveSelfUpdatePaths, restorePrecisionBackup, spawnUpdateWorker,
  updateTransactionMode, UPDATER_PROTECTED_FILES, verifyPrecisionBackup, verifySnapshotIntegrity, waitForRuntimeWriters, writeDrainProbe, writeJsonAtomic,
} from './self-update.mjs';
import {
  assembleSnapshot, checkLiveHomeCompatibility, chromeLaunchArgs, collectReleaseMetadata, createChromeDiagnostics,
  stageRelease, startWithRunningUpdater,
} from './self-update-stage.mjs';
import { checkStoredStartupPrompts } from '../../lib/process-runtime.js';

function workspace(t) {
  const home = mkdtempSync(join(tmpdir(), 'superjarvis-update-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function put(root, path, value = path) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
  return file;
}

function sqliteFixture(t, value, wal = false) {
  const file = join(workspace(t), 'fixture.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(wal ? 'PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;' : 'PRAGMA journal_mode = PERSIST;');
    db.exec('CREATE TABLE messages (text TEXT)');
    db.prepare('INSERT INTO messages VALUES (?)').run(value);
    // Capture a real outstanding WAL and index before SQLite closes and checkpoints them.
    return { main: readFileSync(file), ...(wal ? { wal: readFileSync(file + '-wal'), shm: readFileSync(file + '-shm') }
      : { journal: readFileSync(file + '-journal') }) };
  } finally { db.close(); }
}

function message(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT text FROM messages').get().text; }
  finally { db.close(); }
}

function managedFixture(t, paths, workspaces) {
  const normal = sqliteFixture(t, 'original'), pending = sqliteFixture(t, 'pending', true);
  const config = { nodes: workspaces.map((workspace, i) => ({ id: 'org' + i, workspace })) };
  return path => {
    if (path.endsWith('system-config.json')) return JSON.stringify(config);
    if (path.endsWith('processes.json')) return '{"instances":[]}';
    if (path.endsWith('.yml')) return '[]';
    if (path.endsWith('.sqlite')) return paths.includes(path + '-wal') ? pending.main : normal.main;
    if (path.endsWith('.sqlite-wal')) return pending.wal;
    if (path.endsWith('.sqlite-shm')) return pending.shm;
    if (path.endsWith('.sqlite-journal')) return normal.journal;
    return 'before ' + path;
  };
}

function release(home, releaseId = 'release-next') {
  const { releasesDir } = resolveSelfUpdatePaths(home);
  const snapshotPath = join(releasesDir, releaseId, 'snapshot');
  put(snapshotPath, 'lib/index.js', releaseId);
  const manifest = { releaseId, snapshotPath, commit: 'a'.repeat(40), integritySha256: computeSnapshotIntegrity(snapshotPath) };
  writeJsonAtomic(join(dirname(snapshotPath), 'release-manifest.json'), manifest);
  writeJsonAtomic(join(releasesDir, releaseId + '-meta/release-manifest.json'), manifest);
  return manifest;
}

function installed(t) {
  const home = workspace(t);
  const legacy = join(home, 'old/clean');
  mkdirSync(legacy, { recursive: true });
  writeJsonAtomic(join(home, 'launch.json'), {
    profile: 'test-profile', nodePath: process.execPath, port: 45261,
    dshPackage: process.env.JARVIS_DSH_PACKAGE ?? join(home, 'dsh'),
  });
  atomicSwitchReleaseLink(home, legacy);
  const candidate = registerStagedRelease(home, release(home));
  const args = { action: 'apply', mode: 'drain', targetReleaseId: candidate.releaseId,
    fromReleaseId: detectRunningRelease(home).releaseId, packageRoot: legacy };
  return { home, legacy, candidate, args, ...resolveSelfUpdatePaths(home) };
}

// PR #60 waited for a tokenized login line in server.log. The staging copy must be
// started by the running updater's own startService so such a mismatch is caught
// while staging, not by a rollback during the real switch.
test('the running updater starts the staging copy itself, and any failure or tampered code is caught', async t => {
  const root = workspace(t);
  const snapshot = (name, code) => {
    const file = put(root, name + '/snapshot/jarvis/dsh/macos-control.mjs', code);
    const snapshotPath = dirname(dirname(dirname(file)));
    return { snapshotPath, integritySha256: computeSnapshotIntegrity(snapshotPath) };
  };
  const calls = [];
  globalThis.__runningUpdaterCalls = calls;
  t.after(() => { delete globalThis.__runningUpdaterCalls; });
  const deps = { nodePath: '/node', onSpawn() {}, spawnImpl() {} };
  const works = snapshot('works', `export async function startService(home, deps) {
    globalThis.__runningUpdaterCalls.push([home, deps.nodePath]); return { pid: 7 }; }`);
  assert.deepEqual(await startWithRunningUpdater(works, '/stage', deps), { compatible: true, started: { pid: 7 } });
  assert.deepEqual(calls, [['/stage', '/node']]);
  const timeout = snapshot('timeout', `export async function startService() {
    throw Object.assign(new Error('SuperJarvis 仍在启动中'), { code: 'start-timeout' }); }`);
  const refused = await startWithRunningUpdater(timeout, '/stage', deps);
  assert.equal(refused.compatible, false);
  assert.equal(refused.error.code, 'start-timeout');
  assert.equal((await startWithRunningUpdater(snapshot('no-export', 'export const other = 1;'), '/stage', deps)).compatible, false);
  assert.equal((await startWithRunningUpdater(snapshot('broken', 'export const = ;'), '/stage', deps)).compatible, false);
  assert.deepEqual(await startWithRunningUpdater(null, '/stage', deps), { compatible: 'skipped' });
  assert.deepEqual(await startWithRunningUpdater({ snapshotPath: join(root, 'absent') }, '/stage', deps), { compatible: 'skipped' });
  assert.deepEqual(await startWithRunningUpdater({ ...works, isLegacyBaseline: true }, '/stage', deps), { compatible: 'skipped' });
  // Changed running code or a link out of the running snapshot is never loaded.
  put(works.snapshotPath, 'jarvis/dsh/macos-control.mjs', 'globalThis.__runningUpdaterCalls.push("loaded");');
  await assert.rejects(startWithRunningUpdater(works, '/stage', deps));
  const outside = put(root, 'outside/macos-control.mjs', 'globalThis.__runningUpdaterCalls.push("loaded");');
  const linked = join(root, 'linked/snapshot');
  mkdirSync(join(linked, 'jarvis/dsh'), { recursive: true });
  symlinkSync(outside, join(linked, 'jarvis/dsh/macos-control.mjs'));
  await assert.rejects(startWithRunningUpdater({ snapshotPath: linked, integritySha256: 'x' }, '/stage', deps), /不在版本目录里/);
  const dangling = join(root, 'dangling/snapshot');
  mkdirSync(join(dangling, 'jarvis/dsh'), { recursive: true });
  symlinkSync(join(root, 'missing-target.mjs'), join(dangling, 'jarvis/dsh/macos-control.mjs'));
  await assert.rejects(startWithRunningUpdater({ snapshotPath: dangling, integritySha256: 'x' }, '/stage', deps));
  assert.deepEqual(calls, [['/stage', '/node']]);
});

test('snapshot hashes are stable, bind names and content, and reject escaping links', t => {
  const home = workspace(t);
  const first = join(home, 'snapshot'), second = join(home, 'other');
  for (const path of ['z', 'a/b', 'nested/node_modules/file', '汉字']) put(first, path);
  for (const path of ['汉字', 'nested/node_modules/file', 'a/b', 'z']) put(second, path);
  const digest = computeSnapshotIntegrity(first);
  assert.match(digest, /^[a-f0-9]{64}$/);
  put(second, '.git/HEAD');
  symlinkSync(home, join(second, 'node_modules'), 'dir');
  assert.equal(computeSnapshotIntegrity(second), digest);
  put(first, 'nested/node_modules/file', 'changed');
  assert.throws(() => verifySnapshotIntegrity(first, digest), /完整性/);
  renameSync(join(second, 'z'), join(second, 'Z2'));
  assert.throws(() => verifySnapshotIntegrity(second, digest), /校验/);
  symlinkSync(join(first, 'a/b'), join(second, 'leak'));
  assert.throws(() => verifySnapshotIntegrity(second, digest), /目录之外/);
});

test('dependency hash ignores unrelated settings and key order, tracks dependencies and lockfile', t => {
  const home = workspace(t);
  const file = join(home, 'package.json');
  writeJsonAtomic(file, { version: '1', dependencies: { b: '2', a: '1' } });
  const first = computeDependencyHash(home);
  writeJsonAtomic(file, { version: '2', dependencies: { a: '1', b: '2' } });
  assert.equal(computeDependencyHash(home), first);
  writeJsonAtomic(file, { dependencies: { a: '2', b: '2' } });
  const second = computeDependencyHash(home);
  assert.notEqual(first, second);
  put(home, 'pnpm-lock.yaml', 'lockfileVersion: 9');
  assert.notEqual(computeDependencyHash(home), second);
});

test('Node selection verifies the configured runtime and falls back in priority order', t => {
  const home = workspace(t), link = join(home, 'configured-node');
  symlinkSync(process.execPath, link);
  writeJsonAtomic(join(home, 'launch.json'), { nodePath: link });
  assert.equal(resolveNode24Executable(home), link);
  writeJsonAtomic(join(home, 'launch.json'), { nodePath: '/no-such-node' });
  assert.equal(resolveNode24Executable(home, { env: { SUPERJARVIS_NODE24: link } }), link);
  assert.equal(resolveNode24Executable(home, { env: {} }), process.execPath);
  assert.throws(() => resolveNode24Executable(home, { env: {}, currentExecPath: '/no-such-node' }), /Node.js 24/);
});

test('precision backup and restore keep only selected state, never the 74 GB workspaces tree', t => {
  const home = workspace(t), root = 'jarvis-state/superjarvis';
  const selected = [
    'jarvis-state/messages.sqlite', 'jarvis-state/messages.sqlite-wal', 'jarvis-state/messages.sqlite-shm',
    'jarvis-state/chat.sqlite', root + '/system-config.json', root + '/processes.json',
    root + '/root-runtime-intent.json', root + '/operation-launch.sqlite', root + '/operation-launch.sqlite-wal',
    root + '/adoption/attempts/record.json', root + '/instances/registry.json', root + '/instances/research/state/tasks.sqlite',
    root + '/instances/root/team/prompts.json', 'profiles/local/cordis.patch.yml', root + '/unrelated.sqlite',
  ];
  const initial = managedFixture(t, selected, [join(home, root, 'instances/root/workspaces')]);
  for (const path of selected) put(home, path, initial(path));
  writeJsonAtomic(join(home, 'launch.json'), { profile: 'local', port: 38129 });
  const huge = put(home, root + '/workspaces/business/large.bin', '');
  truncateSync(huge, 74 * 1024 ** 3);
  const excluded = [
    'jarvis-state/messages.sqlite.old', 'jarvis-state/log',
    root + '/instances/root/team/cache.lock', root + '/instances/root/node_modules/m',
    root + '/instances/root/repo/.git/config', root + '/instances/root/workspaces/data',
    'profiles/other/cordis.patch.yml', 'server.log',
  ];
  for (const path of excluded) put(home, path);
  const { files } = createPrecisionBackup(home, 'backup-one', { fromReleaseId: 'version-a' });
  assert.deepEqual(files.map(item => item.path), [...selected, 'launch.json'].sort());
  assert.ok(files.every(item => item.size > 0 && /^[a-f0-9]{64}$/.test(item.sha256)));
  const backup = join(resolveSelfUpdatePaths(home).backupsDir, 'backup-one');
  assert.equal(existsSync(join(backup, root, 'workspaces')), false);
  assert.equal(readJson(join(backup, 'backup-manifest.json')).fromReleaseId, 'version-a');
  for (const path of [...selected, ...excluded]) {
    put(home, path, path.endsWith('processes.json') ? '{"instances":[],"at":1}' : path.endsWith('system-config.json') ? '{}' : 'new');
  }
  put(home, 'jarvis-state/chat.sqlite-wal', 'stale');
  put(home, 'jarvis-state/chat.sqlite-shm', 'stale');
  rmSync(join(home, root, 'adoption'), { recursive: true });
  restorePrecisionBackup(home, 'backup-one');
  for (const path of selected) assert.deepEqual(readFileSync(join(home, path)), Buffer.from(initial(path)), path);
  assert.equal(message(join(home, 'jarvis-state/messages.sqlite')), 'pending');
  for (const path of excluded) assert.equal(readFileSync(join(home, path), 'utf8'), 'new');
  for (const suffix of ['-wal', '-shm']) assert.equal(existsSync(join(home, 'jarvis-state/chat.sqlite' + suffix)), false);
  assert.equal(statSync(huge).size, 74 * 1024 ** 3);
  assert.throws(() => createPrecisionBackup(home, 'backup-one'), { status: 409 });
});

test('restore checks the entire manifest and all files before removing live WALs or overwriting data', t => {
  const home = workspace(t);
  const db = put(home, 'jarvis-state/a.sqlite', 'original');
  put(home, 'jarvis-state/z.sqlite', 'original');
  createPrecisionBackup(home, 'backup-test');
  const backup = join(resolveSelfUpdatePaths(home).backupsDir, 'backup-test');
  writeFileSync(db, 'after');
  writeFileSync(db + '-wal', 'pending');
  put(backup, 'jarvis-state/z.sqlite', 'corrupted');
  assert.throws(() => restorePrecisionBackup(home, 'backup-test'), /校验/);
  assert.equal(readFileSync(db, 'utf8'), 'after');
  assert.equal(readFileSync(db + '-wal', 'utf8'), 'pending');
  writeJsonAtomic(join(backup, 'backup-manifest.json'), { files: [] });
  assert.throws(() => restorePrecisionBackup(home, 'backup-test'), /清单校验/);
  assert.throws(() => restorePrecisionBackup(home, '../outside'), { status: 400 });
});

test('backup and restore refuse redirected state directories', t => {
  const home = workspace(t);
  put(home, 'jarvis-state/example.sqlite');
  createPrecisionBackup(home, 'first');
  renameSync(join(home, 'jarvis-state'), join(home, 'outside'));
  symlinkSync(join(home, 'outside'), join(home, 'jarvis-state'), 'dir');
  assert.throws(() => createPrecisionBackup(home, 'second'), /链接/);
  assert.throws(() => restorePrecisionBackup(home, 'first'), /链接/);
});

test('screenshots require a simple PNG name and cannot escape through files or parent links', t => {
  const home = workspace(t), { releasesDir } = resolveSelfUpdatePaths(home);
  const dir = join(releasesDir, 'rel-meta/screenshots');
  put(dir, 'workbench.png', Buffer.from([1, 2, 3]));
  assert.deepEqual(readScreenshotAsset(home, 'rel', 'workbench.png'), { bytes: Buffer.from([1, 2, 3]), contentType: 'image/png' });
  for (const [id, name] of [['../rel', 'ok.png'], ['rel', '../a.png'], ['rel', 'a.jpg'], ['rel', 'a'.repeat(81) + '.png']]) {
    assert.throws(() => readScreenshotAsset(home, id, name), { status: 400 });
  }
  assert.throws(() => readScreenshotAsset(home, 'rel', 'missing.png'), { status: 404 });
  symlinkSync(put(home, 'outside.png'), join(dir, 'leak.png'));
  assert.throws(() => readScreenshotAsset(home, 'rel', 'leak.png'), { status: 400 });
  symlinkSync(dir, join(releasesDir, 'bad-meta'), 'dir');
  assert.throws(() => readScreenshotAsset(home, 'bad', 'workbench.png'), { status: 400 });
});

test('legacy path identity survives symlinks, cutover selects both managed links and refuses ordinary directories', t => {
  const { home, legacy, currentLink, candidate } = installed(t);
  const plugin = join(home, 'profiles/test-profile/node_modules/dsh-superagent');
  const baseline = detectRunningRelease(home);
  assert.equal(baseline.isLegacyBaseline, true);
  assert.match(baseline.releaseId, /^baseline-[a-f0-9]+$/);
  assert.equal(detectRunningRelease(home, plugin).releaseId, detectRunningRelease(home, legacy).releaseId);
  atomicSwitchReleaseLink(home, candidate.snapshotPath);
  assert.equal(realpathSync(currentLink), candidate.snapshotPath);
  assert.equal(realpathSync(plugin), candidate.snapshotPath);
  assert.equal(detectRunningRelease(home).releaseId, candidate.releaseId);
  rmSync(plugin);
  assert.equal(detectRunningRelease(home).releaseId, candidate.releaseId);
  mkdirSync(plugin);
  assert.throws(() => atomicSwitchReleaseLink(home, legacy), /安全切换/);
  assert.equal(realpathSync(currentLink), candidate.snapshotPath);
});

test('one active update, cancellation, immutable stopping phase, dismissal and drain probe lifecycle', t => {
  const { home, args, drainProbeFile } = installed(t);
  const tx = createTransaction(home, args);
  assert.equal(tx.phase, 'queued');
  assert.equal(tx.confirmBusy, true);
  assert.throws(() => createTransaction(home, args), { status: 409 });
  const view = readSelfUpdateSummary(home);
  assert.equal(view.pendingCount, 1);
  assert.equal(view.needsRecovery, false);
  assert.equal(view.activeTxId, tx.id);
  assert.equal(view.currentReleaseId, args.fromReleaseId);
  assert.equal(updateTransactionMode(home, tx.id, 'immediate').mode, 'immediate');
  assert.throws(() => cancelTransaction(home, 'different'), { status: 409 });
  writeDrainProbe(home, { txId: tx.id, blockingCount: 1 });
  assert.equal(readJson(drainProbeFile).blockingCount, 1);
  clearDrainProbe(home);
  assert.equal(existsSync(drainProbeFile), false);
  assert.equal(cancelTransaction(home, tx.id).phase, 'cancelled');
  assert.throws(() => dismissLastResult(home, 'wrong-id'), { status: 409 });
  dismissLastResult(home, readSelfUpdateSummary(home).lastResult.id);
  assert.equal(readSelfUpdateSummary(home).lastResult, null);
  assert.equal(readSelfUpdateState(home).lastResult.dismissed, true);
  const next = createTransaction(home, args);
  mutateTransaction(home, next.id, current => ({ ...current, phase: 'stopping' }));
  assert.throws(() => cancelTransaction(home, next.id), { status: 409 });
  assert.throws(() => updateTransactionMode(home, next.id, 'immediate'), { status: 409 });
});

test('only an explicit change from drain to immediate grants permission to interrupt work', t => {
  const { home, args, transactionFile } = installed(t);
  assert.throws(() => createTransaction(home, { ...args, confirmBusy: 'false' }), { status: 400 });
  for (const mode of ['immediate', 'drain']) {
    const tx = createTransaction(home, { ...args, mode, confirmBusy: false });
    assert.equal(readJson(transactionFile).confirmBusy, false);
    updateTransactionMode(home, tx.id, 'immediate');
    assert.equal(readJson(transactionFile).confirmBusy, mode === 'drain');
    cancelTransaction(home, tx.id);
  }
});

test('dead worker waits for the lock owner, then becomes failed and a stale lock can be reclaimed', t => {
  const { home, args, transactionFile, lockFile } = installed(t);
  const tx = createTransaction(home, args);
  const releaseLock = acquireUpdateLock(home);
  assert.throws(() => acquireUpdateLock(home), { status: 409 });
  writeJsonAtomic(transactionFile, { ...tx, workerPid: 99999999, phase: 'draining' });
  assert.equal(readSelfUpdateState(home).transaction.phase, 'draining');
  releaseLock();
  writeJsonAtomic(lockFile, { pid: 99999999 });
  const summary = readSelfUpdateSummary(home);
  assert.equal(summary.activeTxId, null);
  assert.equal(summary.lastResult.status, 'failed');
  assert.equal(summary.lastResult.failedPhase, 'draining');
  assert.match(summary.lastResult.error, /意外退出/);
  assert.equal(readSelfUpdateState(home).transaction.phase, 'failed');
  const next = createTransaction(home, args);
  writeJsonAtomic(transactionFile, { ...next, phase: 'switching', workerPid: 99999999 });
  assert.equal(readSelfUpdateState(home).lastResult.needsRecovery, true);
  assert.equal(readSelfUpdateSummary(home).needsRecovery, true);
  assert.equal(readSelfUpdateSummary(home).lastResult.failedPhase, 'switching');
  assert.throws(() => createTransaction(home, args), /尚未确认恢复/);
});

test('a crash between terminal state and transaction renames preserves the committed result', t => {
  const { home, args, transactionFile } = installed(t);
  const tx = createTransaction(home, args);
  cancelTransaction(home, tx.id);
  writeJsonAtomic(transactionFile, { ...tx, workerPid: 99999999 });
  const state = readSelfUpdateState(home);
  assert.equal(state.transaction.phase, 'cancelled');
  assert.equal(state.lastResult.status, 'cancelled');
});

test('managed update fails before queueing a missing or corrupted release', t => {
  const { home, args, candidate, transactionFile } = installed(t);
  assert.throws(() => createTransaction(home, { ...args, targetReleaseId: 'absent' }), { status: 404 });
  put(candidate.snapshotPath, 'lib/index.js', 'changed');
  assert.throws(() => createTransaction(home, args), /校验/);
  assert.equal(existsSync(transactionFile), false);
});

test('real detached worker records its PID, rejects a changed snapshot and exits before stopping', { timeout: 15000 }, async t => {
  const { home, args, candidate, transactionFile, workerLogFile, lockFile } = installed(t);
  const tx = createTransaction(home, args);
  put(candidate.snapshotPath, 'lib/index.js', 'changed after queuing');
  const { pid } = spawnUpdateWorker(home, tx.id);
  assert.ok(pid > 0 && pid !== process.pid);
  assert.equal(readJson(transactionFile).workerPid, pid);
  assert.throws(() => spawnUpdateWorker(home, tx.id), { status: 409 });
  for (let i = 0; i < 200; i++) {
    if (readJson(transactionFile).phase === 'failed' && !existsSync(lockFile) && readFileSync(workerLogFile, 'utf8').includes(tx.id)) break;
    await delay(40);
  }
  const result = readSelfUpdateState(home);
  assert.equal(result.transaction.phase, 'failed');
  assert.match(result.lastResult.error, /校验/);
  assert.ok(readFileSync(workerLogFile, 'utf8').includes(tx.id));
  assert.equal(existsSync(lockFile), false);
  assert.equal(detectRunningRelease(home).releaseId, args.fromReleaseId);
});

test('pruning protects both links, current, previous, staged, transaction, shared modules and the previous data backup', t => {
  const home = workspace(t);
  const { releasesDir, backupsDir, stateFile, transactionFile } = resolveSelfUpdatePaths(home);
  const ids = ['current', 'previous', 'staged', 'target', 'source', 'owner', 'mounted', 'building', 'obsolete'];
  for (const id of ids) release(home, id);
  const modules = join(releasesDir, 'owner/snapshot/node_modules');
  mkdirSync(modules);
  symlinkSync(modules, join(releasesDir, 'current/snapshot/node_modules'), 'dir');
  atomicSwitchReleaseLink(home, join(releasesDir, 'mounted/snapshot'));
  writeJsonAtomic(join(releasesDir, 'building/.staging.json'), { pid: process.pid });
  writeJsonAtomic(stateFile, { currentReleaseId: 'current', previousReleaseId: 'previous',
    previous: { releaseId: 'previous', backupId: 'saved' }, staged: [{ releaseId: 'staged' }] });
  writeJsonAtomic(transactionFile, { phase: 'draining', targetReleaseId: 'target', fromReleaseId: 'source', backupId: 'pending' });
  for (const id of ['obsolete', 'saved', 'pending']) createPrecisionBackup(home, id);
  pruneOldReleasesAndBackups(home, { keepReleases: 0, keepBackups: 0 });
  for (const id of ids) {
    assert.equal(existsSync(join(releasesDir, id)), id !== 'obsolete', id);
    assert.equal(existsSync(join(releasesDir, id + '-meta')), id !== 'obsolete', id);
  }
  assert.equal(existsSync(join(backupsDir, 'obsolete')), false);
  assert.ok(existsSync(join(backupsDir, 'saved')) && existsSync(join(backupsDir, 'pending')));
});

test('an unregistered manifest cannot authorize apply, and a replaced fallback must pass its own saved hash', t => {
  const { home, args, stateFile } = installed(t);
  const unregistered = release(home, 'not-staged');
  assert.throws(() => createTransaction(home, { ...args, targetReleaseId: unregistered.releaseId }), { status: 404 });
  const current = release(home, 'current-test');
  atomicSwitchReleaseLink(home, current.snapshotPath);
  writeJsonAtomic(stateFile, { ...readJson(stateFile), current, currentReleaseId: current.releaseId });
  put(current.snapshotPath, 'lib/index.js', 'altered');
  writeJsonAtomic(join(dirname(current.snapshotPath), 'release-manifest.json'), {
    ...current, integritySha256: computeSnapshotIntegrity(current.snapshotPath),
  });
  assert.throws(() => createTransaction(home, { ...args, fromReleaseId: current.releaseId, packageRoot: current.snapshotPath }), /清单已经改变/);
});

test('interrupted cancellation wins even if a live worker has not yet observed the terminal transaction', t => {
  const { home, args, transactionFile } = installed(t);
  const tx = createTransaction(home, args);
  const unlock = acquireUpdateLock(home);
  try {
    cancelTransaction(home, tx.id);
    writeJsonAtomic(transactionFile, { ...tx, phase: 'draining', workerPid: process.pid });
    assert.throws(() => mutateTransaction(home, tx.id, item => ({ ...item, phase: 'stopping' })), { status: 409 });
    assert.equal(readJson(transactionFile).phase, 'cancelled');
  } finally { unlock(); }
});

test('staging A, B, C retires earlier choices and rejects a reused number with different contents', t => {
  const { home, args, stateFile } = installed(t);
  const stage = id => registerStagedRelease(home, { ...release(home, id), stagedFromReleaseId: args.fromReleaseId });
  stage('A');
  stage('B');
  const last = stage('C');
  assert.deepEqual(readJson(stateFile).staged, [last]);
  assert.equal(readSelfUpdateSummary(home).pendingCount, 1);
  assert.throws(() => createTransaction(home, { targetReleaseId: 'B' }), { status: 404 });
  assert.throws(() => registerStagedRelease(home, { ...last, commit: 'c'.repeat(40) }), { status: 409 });
  assert.throws(() => registerStagedRelease(home, { ...last, requiresUpdaterBootstrap: true }), { status: 409 });
  assert.deepEqual(readJson(stateFile).staged, [last]);
});

test('staging protects an in-flight apply through the link switch until completion retires both choices', t => {
  const { home, args, stateFile } = installed(t);
  const stage = id => registerStagedRelease(home, { ...release(home, id), stagedFromReleaseId: args.fromReleaseId });
  const a = stage('A');
  const tx = createTransaction(home, { targetReleaseId: 'A' });
  const b = stage('B');
  assert.deepEqual(readJson(stateFile).staged, [b, a]);
  assert.equal(readSelfUpdateSummary(home).pendingCount, 2);
  const other = release(home, 'copy');
  put(other.snapshotPath, 'lib/index.js', 'A');
  assert.throws(() => registerStagedRelease(home, { ...other, stagedFromReleaseId: args.fromReleaseId,
    integritySha256: a.integritySha256, requiresUpdaterBootstrap: true }),
    { status: 409, message: '正在切换到这个版本，请等待本次更新结束后再重新准备。' });
  assert.deepEqual(readJson(stateFile).staged, [b, a]);
  mutateTransaction(home, tx.id, next => ({ ...next, phase: 'verifying', workerPid: process.pid }));
  atomicSwitchReleaseLink(home, a.snapshotPath);
  assert.deepEqual(readSelfUpdateState(home).staged, [a]);
  assert.equal(readSelfUpdateSummary(home).pendingCount, 1);
  assert.throws(() => registerStagedRelease(home, { ...release(home, 'C'), stagedFromReleaseId: 'A' }),
    { status: 409 });
  pruneOldReleasesAndBackups(home, { keepReleases: 0 });
  // The new links are visible, but a failed health check could still bring the old baseline back.
  assert.deepEqual(readJson(stateFile).staged, [b, a]);
  assert.ok(existsSync(a.snapshotPath));
  assert.ok(existsSync(b.snapshotPath));
  finishTransaction(home, tx.id, { status: 'completed' });
  assert.deepEqual(readJson(stateFile).staged, []);
});

test('pruning protects an unpublished backup and retryable choices until rollback, then frees a superseded target', t => {
  const { home, args, candidate, legacy } = installed(t);
  const tx = createTransaction(home, args);
  const phase = phase => mutateTransaction(home, tx.id, next => ({ ...next, phase, workerPid: process.pid }));
  phase('backing_up');
  const backupId = 'backup-' + tx.id;
  createPrecisionBackup(home, backupId, { fromReleaseId: tx.fromReleaseId });
  const next = registerStagedRelease(home, { ...release(home, 'B'), stagedFromReleaseId: tx.fromReleaseId });
  pruneOldReleasesAndBackups(home, { keepBackups: 0 });
  assert.equal(verifyPrecisionBackup(home, backupId).fromReleaseId, tx.fromReleaseId);
  phase('verifying');
  atomicSwitchReleaseLink(home, candidate.snapshotPath);
  pruneOldReleasesAndBackups(home, { keepReleases: 0 });
  atomicSwitchReleaseLink(home, legacy);
  finishTransaction(home, tx.id, { status: 'rolled_back' });
  assert.deepEqual(readSelfUpdateState(home).staged, [next, candidate]);
  registerStagedRelease(home, next);
  pruneOldReleasesAndBackups(home, { keepReleases: 0 });
  assert.equal(existsSync(candidate.snapshotPath), false);
  assert.equal(createTransaction(home, { targetReleaseId: next.releaseId }).phase, 'queued');
});

function staleChoices(t) {
  const home = workspace(t), paths = resolveSelfUpdatePaths(home);
  const current = { ...release(home, 'installed'), appliedAt: '2026-12-30T00:00:00Z' };
  atomicSwitchReleaseLink(home, current.snapshotPath);
  const staged = [
    { ...release(home, 'old-a'), stagedFromReleaseId: 'old', createdAt: '2027-01-01T00:00:00Z' },
    { ...release(home, 'old-b'), stagedFromReleaseId: 'even-older' },
    { ...release(home, 'legacy'), stagedAt: current.appliedAt },
  ];
  writeJsonAtomic(paths.stateFile, { current, currentReleaseId: current.releaseId, staged });
  return { home, current, staged, ...paths };
}

test('invalid creation times cannot mask an expired legacy staging time on read, apply or prune', t => {
  const { home, current, stateFile } = staleChoices(t);
  const expired = ['', 'bad', ' ', false, [], null].map((createdAt, i) => ({
    ...release(home, 'old-' + i), createdAt, stagedAt: i % 2 ? current.appliedAt : '2025-01-01',
  }));
  const kept = [
    { ...release(home, 'fresh'), createdAt: 'bad', stagedAt: '2027-01-01' },
    { ...release(home, 'unknown'), createdAt: '', stagedAt: false },
  ];
  writeJsonAtomic(stateFile, { ...readJson(stateFile), staged: [...expired, ...kept] });
  assert.deepEqual(readSelfUpdateState(home).staged, kept);
  assert.equal(readSelfUpdateSummary(home).pendingCount, kept.length);
  for (const { releaseId } of expired) {
    assert.throws(() => createTransaction(home, { targetReleaseId: releaseId }), { status: 409 });
  }
  pruneOldReleasesAndBackups(home, { keepReleases: 0 });
  assert.deepEqual(readJson(stateFile).staged, kept);
  for (const entry of expired) assert.equal(existsSync(entry.snapshotPath), false);
});

test('expired registrations cannot replace the current choice even with an empty baseline', t => {
  const { home, current, stateFile } = staleChoices(t);
  const valid = registerStagedRelease(home, { ...release(home, 'valid'), stagedFromReleaseId: current.releaseId });
  const before = readFileSync(stateFile);
  for (const [i, stagedFromReleaseId] of [null, ' ', undefined].entries()) {
    const stale = { ...release(home, 'expired-' + i), stagedFromReleaseId,
      createdAt: ['2025-01-01', '', 'bad'][i], stagedAt: current.appliedAt };
    assert.throws(() => registerStagedRelease(home, stale), {
      status: 409, message: '这个待更新版本已过期，不再适用于当前运行版本。请重新准备新版本。',
    });
    assert.deepEqual(readFileSync(stateFile), before);
    assert.deepEqual(readSelfUpdateState(home).staged, [valid]);
  }
});

test('registration order survives a clock reversal and cancellation of a draining apply', t => {
  const { home, current, stateFile } = staleChoices(t);
  const stage = (id, createdAt) => registerStagedRelease(home, {
    ...release(home, id), stagedFromReleaseId: current.releaseId, createdAt,
  });
  const a = stage('A', '2027-02-01');
  const tx = createTransaction(home, { targetReleaseId: a.releaseId, mode: 'drain' });
  mutateTransaction(home, tx.id, next => ({ ...next, phase: 'draining', workerPid: process.pid }));
  const b = stage('B', '2027-01-01');
  cancelTransaction(home, tx.id);
  assert.deepEqual(readJson(stateFile).staged, [b, a]);
  const detail = readSelfUpdateState(home);
  assert.equal(detail.stagedOrder, 'registration');
  assert.deepEqual(detail.staged, [b, a]);
});

test('split links protect confirmed choices before the recovery health probe finishes', async t => {
  for (const [changed, missing] of [['plugin'], ['current'], ['both'], ['plugin', 'manifest'],
    ['plugin', 'snapshot'], ['current', 'snapshot']]) {
    const f = installed(t);
    const current = release(f.home, 'confirmed'), temporary = release(f.home, 'temporary');
    atomicSwitchReleaseLink(f.home, current.snapshotPath);
    writeJsonAtomic(f.stateFile, { current, currentReleaseId: current.releaseId });
    const valid = registerStagedRelease(f.home, { ...f.candidate, stagedFromReleaseId: current.releaseId });
    const plugin = join(f.home, 'profiles/test-profile/node_modules/dsh-superagent');
    for (const link of changed === 'both' ? [plugin, f.currentLink] : [changed === 'plugin' ? plugin : f.currentLink]) {
      rmSync(link);
      symlinkSync(temporary.snapshotPath, link, 'dir');
    }
    if (missing === 'manifest') rmSync(join(dirname(temporary.snapshotPath), 'release-manifest.json'));
    if (missing === 'snapshot') rmSync(temporary.snapshotPath, { recursive: true });
    const deps = recoveryChecks(f, current.releaseId);
    let probe;
    await recoverInterruptedUpdate(f.home, { ...deps, fetchImpl: async url => {
      if (!probe) {
        probe = { recovery: readJson(f.stateFile).recovery };
        try {
          registerStagedRelease(f.home, release(f.home, 'other'));
        } catch (error) { probe.error = { status: error.status, message: error.message }; }
        pruneOldReleasesAndBackups(f.home, { keepReleases: 0 });
        probe.kept = [current, temporary, valid].map(item => existsSync(dirname(item.snapshotPath)));
        probe.staged = readJson(f.stateFile).staged;
      }
      return deps.fetchImpl(url);
    } });
    assert.equal(probe.recovery, undefined);
    assert.deepEqual(probe.kept, [true, true, true], changed);
    assert.deepEqual(probe.staged, [valid]);
    assert.deepEqual(probe.error, { status: 409, message: '正在确认切换后的版本，请等本次更新结束后再准备新版本。' });
    assert.deepEqual(readSelfUpdateState(f.home).staged, [valid]);
    assert.equal(realpathSync(plugin), realpathSync(current.snapshotPath));
    assert.equal(realpathSync(f.currentLink), realpathSync(current.snapshotPath));
  }
});

test('stale choices disappear on read without rewriting history, then pruning removes only their snapshots', t => {
  const { home, current, staged, stateFile, releasesDir } = staleChoices(t);
  const before = readFileSync(stateFile);
  assert.deepEqual(readSelfUpdateState(home).staged, []);
  assert.equal(readSelfUpdateSummary(home).pendingCount, 0);
  assert.deepEqual(readFileSync(stateFile), before);
  for (let pass = 0; pass < 2; pass++) {
    pruneOldReleasesAndBackups(home, { keepReleases: 0 });
    assert.deepEqual(readJson(stateFile).staged, []);
    assert.ok(existsSync(current.snapshotPath));
    for (const { releaseId } of staged) {
      for (const suffix of ['', '-meta']) assert.ok(!existsSync(join(releasesDir, releaseId + suffix)));
    }
  }
});

test('stale choices cannot start apply even with a valid snapshot or a missing snapshot', t => {
  const { home, staged, transactionFile } = staleChoices(t);
  rmSync(staged[1].snapshotPath, { recursive: true });
  for (const { releaseId } of staged) {
    assert.throws(() => createTransaction(home, { action: 'apply', targetReleaseId: releaseId }),
      { status: 409, message: '这个待更新版本已过期，不再适用于当前运行版本。请重新准备新版本。' });
  }
  assert.equal(existsSync(transactionFile), false);
});

test('staging rejects the running version and a package prepared against a different version', t => {
  const { home, current, stateFile, staged } = staleChoices(t);
  assert.throws(() => registerStagedRelease(home, staged[0]),
    { status: 409, message: '当前运行的版本已改变，请基于当前版本重新准备更新。' });
  assert.throws(() => registerStagedRelease(home, current), { status: 409, message: '这个版本已经在使用。' });
  assert.deepEqual(readJson(stateFile).staged, staged);
  const legacy = installed(t);
  assert.throws(() => registerStagedRelease(legacy.home, detectRunningRelease(legacy.home)), { status: 409 });
});

test('the last confirmed activation overrides a previous appliedAt in the same snapshot manifest', t => {
  const { home, current, stateFile, staged } = staleChoices(t);
  writeJsonAtomic(join(dirname(current.snapshotPath), 'release-manifest.json'), { ...current, appliedAt: '2024-01-01T00:00:00Z' });
  const legacy = { ...staged[2], stagedAt: '2025-01-01T00:00:00Z' };
  writeJsonAtomic(stateFile, { ...readJson(stateFile), staged: [legacy] });
  assert.equal(readSelfUpdateState(home).current.appliedAt, current.appliedAt);
  assert.equal(readSelfUpdateSummary(home).pendingCount, 0);
  assert.throws(() => createTransaction(home, { targetReleaseId: legacy.releaseId }), { status: 409 });
});

test('explicit baseline wins over clock skew, and unknown legacy dates remain eligible', t => {
  const { home, current, stateFile } = staleChoices(t);
  const old = '2020-01-01T00:00:00Z';
  const valid = [
    { ...release(home, 'skew'), createdAt: old, stagedFromReleaseId: current.releaseId },
    { ...release(home, 'unknown'), stagedAt: 'invalid' }, release(home, 'undated'),
    { ...release(home, 'new'), stagedAt: '2027-01-01T00:00:00Z' },
  ];
  writeJsonAtomic(stateFile, { ...readJson(stateFile), staged: [
    current, {}, { releaseId: 'past', stagedFromReleaseId: ' ', createdAt: old, stagedAt: '2027-01-01T00:00:00Z' }, ...valid,
  ] });
  assert.deepEqual(readSelfUpdateState(home).staged, valid);
  assert.equal(readSelfUpdateSummary(home).pendingCount, valid.length);
  pruneOldReleasesAndBackups(home, { keepReleases: 0 });
  assert.deepEqual(readJson(stateFile).staged, valid);
  const tx = createTransaction(home, { targetReleaseId: 'skew' });
  cancelTransaction(home, tx.id);
  assert.deepEqual(readJson(stateFile).staged, valid);
});

test('staging after a worker exits preserves the interruption and requires recovery', t => {
  const { home, args, transactionFile, stateFile } = installed(t);
  const tx = createTransaction(home, args);
  writeJsonAtomic(transactionFile, { ...tx, phase: 'starting', workerPid: 99_999_999 });
  registerStagedRelease(home, release(home, 'another'));
  const state = readJson(stateFile);
  assert.equal(state.needsRecovery, true);
  assert.equal(state.lastResult.txId, tx.id);
  assert.equal(state.lastResult.status, 'failed');
});

test('duplicate staging reuses a verified copy but replaces one with a different baseline or corrupt contents', t => {
  const { home, candidate, args } = installed(t);
  function identical(id, base) {
    const item = release(home, id);
    put(item.snapshotPath, 'lib/index.js', candidate.releaseId);
    item.integritySha256 = computeSnapshotIntegrity(item.snapshotPath);
    item.stagedFromReleaseId = base;
    for (const suffix of ['', '-meta']) {
      writeJsonAtomic(join(resolveSelfUpdatePaths(home).releasesDir, id + suffix, 'release-manifest.json'), item);
    }
    return registerStagedRelease(home, item);
  }
  assert.equal(identical('another').releaseId, candidate.releaseId);
  put(candidate.snapshotPath, 'lib/index.js', 'corrupt');
  assert.equal(identical('replacement').releaseId, 'replacement');
  assert.equal(identical('new-base', args.fromReleaseId).releaseId, 'new-base');
  assert.deepEqual(readSelfUpdateState(home).staged.map(item => item.releaseId), ['new-base']);
  // A copy staged before the running updater check, or one this updater can start,
  // must not stand in for a copy that only a newer updater can switch to.
  const bootstrap = identical('bootstrap', args.fromReleaseId);
  assert.equal(bootstrap.releaseId, 'new-base');
  const item = release(home, 'needs-bootstrap');
  put(item.snapshotPath, 'lib/index.js', candidate.releaseId);
  Object.assign(item, { integritySha256: computeSnapshotIntegrity(item.snapshotPath), stagedFromReleaseId: args.fromReleaseId,
    checks: { runningUpdater: false }, requiresUpdaterBootstrap: true });
  for (const suffix of ['', '-meta']) writeJsonAtomic(join(resolveSelfUpdatePaths(home).releasesDir, 'needs-bootstrap' + suffix, 'release-manifest.json'), item);
  const registered = registerStagedRelease(home, item);
  assert.equal(registered.releaseId, 'needs-bootstrap');
  assert.equal(registered.requiresUpdaterBootstrap, true);
  assert.deepEqual(readSelfUpdateState(home).staged.map(entry => [entry.releaseId, !!entry.requiresUpdaterBootstrap]), [['needs-bootstrap', true]]);
});

function stagingSource(t) {
  const home = workspace(t), sourceDir = join(home, 'source'), snapshotPath = join(home, 'old');
  const pkg = { name: 'dsh-superagent', dependencies: {}, files: ['lib', 'jarvis/dsh', 'jarvis/public', 'jarvis/store.mjs'] };
  for (const path of [sourceDir, snapshotPath]) {
    writeJsonAtomic(join(path, 'package.json'), pkg);
    put(path, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
    for (const file of UPDATER_PROTECTED_FILES) put(path, file, 'export {};');
  }
  mkdirSync(join(snapshotPath, 'node_modules'));
  atomicSwitchReleaseLink(home, snapshotPath);
  for (const file of [
    'lib/index.js', 'jarvis/public/view.js', 'jarvis/store.mjs', 'jarvis/unused.mjs',
    'jarvis/dsh/nested/entry.test.mjs', 'jarvis/dsh/native-fixture.mjs',
    'scripts/rsi-package-health.mjs', 'scripts/rsi-verify.mjs', 'scripts/rsi-package.test.mjs',
  ]) put(sourceDir, file);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: sourceDir, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = () => { git('add', '.'); git('commit', '-qm', 'test'); return git('rev-parse', 'HEAD'); };
  const base = commit();
  return { home, sourceDir, current: { snapshotPath, commit: base }, commit };
}

test('staging survives pruning before and after publication and cleans up failed attempts', async t => {
  const { home, sourceDir } = stagingSource(t);
  const { releasesDir } = resolveSelfUpdatePaths(home);
  const options = { sourceDir, homePath: home, allowDirty: true, skipChecks: true, skipStagingBoot: true };
  // Fail snapshot assembly after publishing, before installing dependencies.
  const pkg = join(sourceDir, 'package.json');
  writeJsonAtomic(pkg, { ...readJson(pkg), files: ['unexpected-path'] });
  const rename = fs.renameSync;
  let failure, existing, published;
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === join(dirname(to), '.staging.json')) {
      if (failure === 'marker') throw new Error('marker write failed');
      pruneOldReleasesAndBackups(home, { keepReleases: 0 });
      assert.ok(existsSync(from), 'pruning removed the in-progress marker');
    }
    if (dirname(to) !== releasesDir) return rename(from, to);
    if (failure === 'collision') existing = put(to, 'other-release', 'preserve');
    rename(from, to);
    pruneOldReleasesAndBackups(home, { keepReleases: 0 });
    published = readJson(join(to, '.staging.json'))?.pid;
  });
  syncBuiltinESMExports();
  try {
    failure = 'marker';
    await assert.rejects(stageRelease(options), /marker write failed/);
    assert.deepEqual(fs.readdirSync(releasesDir), []);
    failure = null;
    await assert.rejects(stageRelease(options), /unexpected-path/);
    assert.equal(published, process.pid);
    assert.deepEqual(fs.readdirSync(releasesDir), []);
    failure = 'collision';
    await assert.rejects(stageRelease(options), { code: /^(ENOTEMPTY|EEXIST|EPERM)$/ });
    assert.equal(readFileSync(existing, 'utf8'), 'preserve');
    assert.equal(fs.readdirSync(releasesDir).length, 1);
    assert.equal(readSelfUpdateSummary(home).pendingCount, 0);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('pruning continues when a failed stage removes its own directory during the scan', t => {
  for (const method of ['readdirSync', 'lstatSync']) {
    const home = workspace(t), { releasesDir } = resolveSelfUpdatePaths(home);
    const failed = join(releasesDir, 'failed-stage');
    put(failed, '.staging.json', JSON.stringify({ pid: process.pid }));
    const old = release(home, 'obsolete');
    const original = fs[method];
    let removed = false;
    const hook = t.mock.method(fs, method, (path, ...options) => {
      const result = original(path, ...options);
      if (!removed && path === (method === 'readdirSync' ? releasesDir : failed)) {
        removed = true;
        rmSync(failed, { recursive: true });
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      pruneOldReleasesAndBackups(home, { keepReleases: 0 });
      assert.ok(removed);
      assert.equal(existsSync(old.snapshotPath), false);
      assert.deepEqual(fs.readdirSync(releasesDir), []);
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('staging compares Git revisions, detects dirty paths and blocks every protected edit unless explicitly authorized', async t => {
  const { home, sourceDir, current, commit } = stagingSource(t);
  put(sourceDir, 'jarvis/public/view.js', 'updated');
  commit();
  put(sourceDir, 'lib/index.js', 'updated');
  const last = commit();
  const metadata = collectReleaseMetadata(sourceDir, current);
  assert.equal(metadata.commit, last);
  assert.equal(metadata.baseCommit, current.commit);
  assert.equal(metadata.hasDependencyChanges, false);
  assert.equal(metadata.hasUiChanges, true);
  assert.deepEqual(metadata.changedFiles, ['jarvis/public/view.js', 'lib/index.js']);
  assert.deepEqual(collectReleaseMetadata(sourceDir).changedFiles, ['lib/index.js']);
  put(sourceDir, 'pnpm-lock.yaml', 'changed');
  assert.throws(() => collectReleaseMetadata(sourceDir, current), { code: 'DIRTY_WORKTREE' });
  assert.ok(collectReleaseMetadata(sourceDir, current, { allowDirty: true }).hasDependencyChanges);
  for (const name of UPDATER_PROTECTED_FILES) put(sourceDir, name, 'export const changed = true;');
  commit();
  await assert.rejects(stageRelease({ sourceDir, homePath: home, skipChecks: true, skipStagingBoot: true }),
    { code: 'UPDATER_SELF_EDIT_BLOCKED' });
  assert.deepEqual(collectReleaseMetadata(sourceDir, current, { allowUpdaterSelfEdit: true }).protectedChanges, UPDATER_PROTECTED_FILES);
  const cli = fileURLToPath(new URL('../../scripts/self-update-stage.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--home', home, '--source', sourceDir, '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr).code, 'UPDATER_SELF_EDIT_BLOCKED');
  assert.equal(readSelfUpdateSummary(home).pendingCount, 0);
});

test('snapshot assembly uses package runtime paths, excludes fixtures and links the matching dependency owner', t => {
  const { home, sourceDir, current } = stagingSource(t);
  const snapshot = join(home, 'candidate');
  const info = assembleSnapshot(sourceDir, snapshot, current, process.execPath);
  assert.equal(info.dependencyMode, 'shared');
  assert.equal(realpathSync(join(snapshot, 'node_modules')), join(current.snapshotPath, 'node_modules'));
  for (const file of [
    'lib/index.js', 'jarvis/public/view.js', 'jarvis/store.mjs', 'package.json', 'pnpm-lock.yaml',
    'scripts/rsi-package-health.mjs', 'scripts/rsi-verify.mjs', 'scripts/self-update-stage.mjs', ...UPDATER_PROTECTED_FILES,
  ]) {
    assert.ok(existsSync(join(snapshot, file)), file);
    assert.equal(statSync(join(snapshot, file)).mode & 0o222, 0);
  }
  for (const file of ['jarvis/unused.mjs', 'jarvis/dsh/nested/entry.test.mjs', 'jarvis/dsh/native-fixture.mjs', 'scripts/rsi-package.test.mjs']) {
    assert.equal(existsSync(join(snapshot, file)), false, file);
  }
  symlinkSync(join(home, 'old'), join(sourceDir, 'jarvis/dsh/redirect'));
  assert.throws(() => assembleSnapshot(sourceDir, join(home, 'another'), current, process.execPath), /链接/);
});

test('a dependency change installs the frozen lock into the new snapshot, leaving the old owner untouched', t => {
  const { home, sourceDir, current } = stagingSource(t);
  const packageFile = join(sourceDir, 'package.json');
  const { packageManager } = readJson(fileURLToPath(new URL('../../package.json', import.meta.url)));
  writeJsonAtomic(packageFile, {
    ...readJson(packageFile), packageManager, dependencies: { 'local-package': 'file:lib/local-package' },
  });
  writeJsonAtomic(join(sourceDir, 'lib/local-package/package.json'), { name: 'local-package', version: '1.0.0' });
  rmSync(join(sourceDir, 'pnpm-lock.yaml'));
  execFileSync('pnpm', ['install', '--lockfile-only', '--offline'], {
    cwd: sourceDir, timeout: 30_000, env: { ...process.env, PATH: dirname(process.execPath) + ':' + process.env.PATH },
  });
  const snapshot = join(home, 'installed');
  const info = assembleSnapshot(sourceDir, snapshot, current, process.execPath);
  assert.equal(info.dependencyMode, 'installed');
  assert.equal(realpathSync(join(snapshot, 'node_modules')), join(snapshot, 'node_modules'));
  assert.equal(readJson(join(snapshot, 'node_modules/local-package/package.json')).version, '1.0.0');
  assert.ok(!existsSync(join(current.snapshotPath, 'node_modules/local-package')));
  assert.equal(computeDependencyHash(snapshot), computeDependencyHash(sourceDir));
});

test('a changed baseline requires renewed authorization of protected file edits', t => {
  const { home, legacy, args } = installed(t);
  put(legacy, 'jarvis/dsh/launch-local.mjs', 'export {};');
  assert.throws(() => createTransaction(home, args), { code: 'UPDATER_SELF_EDIT_BLOCKED' });
});

test('an unsafe SQLite sidecar cannot cause a partial removal of other sidecars', t => {
  const home = workspace(t);
  put(home, 'jarvis-state/a.sqlite', sqliteFixture(t, 'a').main);
  put(home, 'jarvis-state/z.sqlite', sqliteFixture(t, 'z').main);
  createPrecisionBackup(home, 'sidecar');
  const wal = put(home, 'jarvis-state/a.sqlite-wal', 'pending');
  symlinkSync(wal, join(home, 'jarvis-state/z.sqlite-shm'));
  assert.throws(() => restorePrecisionBackup(home, 'sidecar'), /链接/);
  assert.equal(readFileSync(wal, 'utf8'), 'pending');
});

test('Chrome ignores only the network favicon and reports bounded redacted console, page and CSP details', () => {
  const diagnostics = createChromeDiagnostics();
  const record = (method, params) => diagnostics.record({ method, params });
  const log = (url, source = 'network') => record('Log.entryAdded', {
    entry: { level: 'error', source, url, text: 'HTTP 404' },
  });
  log('http://127.0.0.1:44444/favicon.ico?cache=1');
  diagnostics.assertClean();
  log('http://127.0.0.1:44444/jarvis/favicon.ico?token=hiddenToken');
  record('Runtime.exceptionThrown', { exceptionDetails: {
    text: 'Uncaught', exception: { description: 'startup failed token=hiddenToken' },
  } });
  record('Runtime.bindingCalled', { name: 'reportJarvisCsp', payload: 'script-src /blocked?token=hiddenToken' });
  record('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'client failed Bearer hiddenToken' }] });
  log('malformed/favicon.ico');
  log('http://127.0.0.1:44444/favicon.ico', 'javascript');
  log('http://127.0.0.1:44444/jarvis/api/state');
  log('http://127.0.0.1:44444/other');
  record('Runtime.consoleAPICalled', { type: 'assert', args: [{ value: 'late message' }] });
  assert.deepEqual(diagnostics.counts, { consoleErrors: 7, pageErrors: 1, cspViolations: 1 });
  assert.equal(diagnostics.details.length, 5);
  assert.throws(diagnostics.assertClean, error => {
    for (const text of ['/jarvis/favicon.ico', 'startup failed', 'script-src', 'client failed', 'malformed/favicon.ico', '<REDACTED>']) {
      assert.ok(error.message.includes(text), error.message);
    }
    assert.doesNotMatch(error.message, /hiddenToken|late message/);
    return true;
  });
});

test('both update commands are protected individually and cannot be omitted by the package exclusions', t => {
  const { sourceDir, current, home } = stagingSource(t);
  const scripts = ['scripts/self-update-stage.mjs', 'scripts/self-update-control.mjs'];
  const pkg = join(sourceDir, 'package.json');
  const original = readJson(pkg);
  writeJsonAtomic(pkg, { ...original, files: [...original.files, ...scripts] });
  const snapshot = join(home, 'with-cli');
  assembleSnapshot(sourceDir, snapshot, current, process.execPath);
  for (const [index, file] of scripts.entries()) {
    assert.ok(UPDATER_PROTECTED_FILES.includes(file));
    assert.ok(existsSync(join(snapshot, file)));
    put(sourceDir, file, 'export const changed = true;');
    assert.throws(() => collectReleaseMetadata(sourceDir, current, { allowDirty: true }),
      { code: 'UPDATER_SELF_EDIT_BLOCKED', files: [file] });
    put(sourceDir, file, 'export {};');
    writeJsonAtomic(pkg, { ...original, files: [...original.files, '!' + file] });
    assert.throws(() => assembleSnapshot(sourceDir, join(home, 'excluded-' + index), current, process.execPath),
      /缺少更新命令/);
  }
});

function operator(home, ...args) {
  const cli = fileURLToPath(new URL('../../scripts/self-update-control.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, ...args, '--home', home], { encoding: 'utf8', timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('operator status describes releasing without changing the machine-readable phase', t => {
  const { home, transactionFile } = installed(t);
  writeJsonAtomic(transactionFile, { id: 'active-check', phase: 'releasing', workerPid: process.pid });
  const status = operator(home, 'status');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /更新进度\s+正在恢复数据访问\s+active-check/);
  assert.equal(JSON.parse(operator(home, 'status', '--json').stdout).transaction.phase, 'releasing');
});

test('operator status, apply --wait and recover use the persisted transaction and distinguish failed and verified recovery', async t => {
  const { home, candidate, args, transactionFile, currentLink, legacy } = installed(t);
  const launchFile = join(home, 'launch.json'), config = readJson(launchFile);
  // A deliberately invalid port stops the real detached worker before it can contact any listener.
  writeJsonAtomic(launchFile, { ...config, port: 0 });
  const status = () => JSON.parse(operator(home, 'status', '--json').stdout);
  assert.equal(status().current.releaseId, args.fromReleaseId);
  assert.equal(status().staged[0].releaseId, candidate.releaseId);
  for (const invalid of [['apply'], ['status', '--wait'], ['apply', '--release', candidate.releaseId, '--restore-backup'],
    ['apply', '--release', candidate.releaseId, '--mode', 'other']]) {
    const result = operator(home, ...invalid, '--json');
    assert.equal(result.status, 1);
    assert.ok(JSON.parse(result.stderr).error);
    assert.ok(!existsSync(transactionFile));
  }
  const attempt = operator(home, 'apply', '--release', candidate.releaseId, '--mode', 'immediate', '--wait', '--json');
  assert.equal(attempt.status, 1, attempt.stdout);
  const failed = JSON.parse(attempt.stdout), tx = readJson(transactionFile);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /启动配置无效/);
  assert.equal(failed.txId, tx.id);
  assert.equal(tx.action, 'apply');
  assert.equal(tx.phase, 'failed');
  assert.ok(tx.workerPid > 0);
  assert.equal(realpathSync(currentLink), legacy);
  const recovery = operator(home, 'recover', '--json');
  assert.equal(recovery.status, 1);
  assert.match(JSON.parse(recovery.stderr).error, /启动配置无效/);
  assert.equal(status().needsRecovery, true);
  assert.match(operator(home, 'status').stdout, /尚未确认恢复.*recover/);
  writeJsonAtomic(launchFile, config);
  await recoverInterruptedUpdate(home, {
    inspectState: async () => ({ status: 'running', pid: process.pid }),
    fetchImpl: async url => url.endsWith('api/health') ? Response.json({ ready: true, pid: process.pid })
      : new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    minSoakMs: 0, pollMs: 1,
  });
  const restored = status();
  assert.equal(restored.needsRecovery, false);
  assert.equal(restored.transaction.phase, 'failed');
  assert.equal(restored.lastResult.status, 'recovered');
  const display = operator(home, 'status').stdout;
  assert.match(display, /恢复完成/);
  assert.doesNotMatch(display, /更新失败|尚未确认恢复/);
});

test('operator rollback selects only the previous release and restores a backup only on explicit request', t => {
  const { home, stateFile, transactionFile, legacy, currentLink } = installed(t);
  const launch = join(home, 'launch.json');
  writeJsonAtomic(launch, { ...readJson(launch), port: 0 });
  const previous = release(home, 'release-previous');
  previous.backupId = 'previous-data';
  createPrecisionBackup(home, previous.backupId, { fromReleaseId: previous.releaseId });
  writeJsonAtomic(stateFile, { ...readJson(stateFile), previous, previousReleaseId: previous.releaseId });
  assert.equal(operator(home, 'rollback', '--release', 'not-previous', '--json').status, 1);
  assert.ok(!existsSync(transactionFile));
  for (const restore of [false, true]) {
    const flags = restore ? ['--release', previous.releaseId, '--restore-backup'] : [];
    const result = operator(home, 'rollback', ...flags, '--mode', 'immediate', '--wait', '--json');
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /启动配置无效/);
    const tx = readJson(transactionFile);
    assert.equal(tx.action, 'rollback');
    assert.equal(tx.targetReleaseId, previous.releaseId);
    assert.equal(tx.restoreBackup, restore);
    assert.equal(tx.restoreBackupId, restore ? previous.backupId : null);
    assert.equal(realpathSync(currentLink), legacy);
  }
});

function interruptedUpdate(t, { phase = 'rolling_back', journal = true } = {}) {
  const f = installed(t);
  const tx = createTransaction(f.home, f.args);
  const db = put(f.home, 'jarvis-state/main.sqlite', sqliteFixture(t, 'confirmed').main);
  const backupId = 'backup-' + tx.id;
  createPrecisionBackup(f.home, backupId, { fromReleaseId: tx.fromReleaseId });
  writeFileSync(db, sqliteFixture(t, 'partial').main);
  rmSync(f.currentLink);
  symlinkSync(f.candidate.snapshotPath, f.currentLink, 'dir');
  writeJsonAtomic(f.transactionFile, { ...tx, workerPid: 99_999_999, phase, backupId });
  if (journal) writeJsonAtomic(f.restoreJournalFile, { backupId, status: 'restoring', startedAt: new Date().toISOString() });
  return { ...f, db, tx, backupId, plugin: join(f.home, 'profiles/test-profile/node_modules/dsh-superagent') };
}

function recoveryChecks(f, expected = f.args.fromReleaseId) {
  const pid = 678921;
  const checks = { samples: 0, starts: 0 };
  return {
    checks, writerGraceMs: 0, minSoakMs: 0, pollMs: 1, verifyTimeoutMs: 1000,
    isPidAlive: value => value === pid,
    inspectState: async () => ({ status: 'stopped' }),
    startService: async (home, options) => {
      assert.equal(home, f.home);
      assert.equal(readJson(join(home, 'launcher.lock')).lockId, options.launcherLockId);
      assert.equal(readJson(f.stateFile).needsRecovery, true);
      assert.equal(existsSync(f.restoreJournalFile), false);
      assert.throws(() => acquireUpdateLock(home), { status: 409 });
      checks.starts++;
      return { status: 'started', pid };
    },
    fetchImpl: async url => {
      if (url.endsWith('api/health')) {
        checks.samples++;
        checks.duringSoak = readJson(f.stateFile).needsRecovery;
        return Response.json({ ready: true, pid, releaseId: expected });
      }
      return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    },
  };
}

test('recovery repairs split links, resumes a journal and clears the recovery flag only after healthy samples', async t => {
  const f = interruptedUpdate(t);
  assert.equal(readSelfUpdateState(f.home).transaction.interruptedPhase, 'rolling_back');
  assert.throws(() => createTransaction(f.home, f.args), { status: 409 });
  const deps = recoveryChecks(f);
  const result = await recoverInterruptedUpdate(f.home, deps);
  assert.equal(result.status, 'recovered');
  assert.equal(result.activeReleaseId, f.tx.fromReleaseId);
  assert.equal(result.backupId, f.backupId);
  assert.deepEqual(deps.checks, { starts: 1, samples: 3, duringSoak: true });
  for (const link of [f.plugin, f.currentLink]) assert.equal(realpathSync(link), f.legacy);
  assert.equal(message(f.db), 'confirmed');
  assert.equal(readSelfUpdateState(f.home).needsRecovery, false);
  assert.equal(readJson(f.stateFile).lastResult.status, 'recovered');
  for (const file of [f.restoreJournalFile, f.lockFile, join(f.home, 'launcher.lock')]) assert.ok(!existsSync(file));
});

test('interruption during release retains the failure phase and restores the last confirmed database', async t => {
  const f = interruptedUpdate(t, { phase: 'releasing', journal: false });
  atomicSwitchReleaseLink(f.home, f.candidate.snapshotPath);
  const summary = readSelfUpdateSummary(f.home);
  assert.equal(summary.needsRecovery, true);
  assert.equal(summary.lastResult.failedPhase, 'releasing');
  dismissLastResult(f.home, summary.lastResult.id);
  assert.equal(readSelfUpdateSummary(f.home).needsRecovery, true);
  pruneOldReleasesAndBackups(f.home, { keepReleases: 0, keepBackups: 0 });
  await recoverInterruptedUpdate(f.home, recoveryChecks(f));
  assert.deepEqual(readSelfUpdateState(f.home).staged, [f.candidate]);
  assert.equal(message(f.db), 'confirmed');
  assert.equal(readSelfUpdateSummary(f.home).needsRecovery, false);
});

test('recovery preserves the interrupted phase across a failed terminal rename and never replays data after a failed health check', async t => {
  const f = interruptedUpdate(t, { phase: 'verifying', journal: false });
  writeJsonAtomic(f.stateFile, { ...readJson(f.stateFile), needsRecovery: true,
    lastResult: { txId: f.tx.id, status: 'failed', needsRecovery: true } });
  await assert.rejects(recoverInterruptedUpdate(f.home, recoveryChecks(f, 'wrong')), /版本/);
  assert.equal(readJson(f.transactionFile).interruptedPhase, 'verifying');
  assert.equal(message(f.db), 'confirmed');
  assert.equal(readJson(f.stateFile).needsRecovery, true);
  assert.equal(readJson(f.stateFile).lastResult.status, 'failed');
  assert.equal(readJson(f.stateFile).lastResult.failedPhase, 'recovering');
  writeFileSync(f.db, sqliteFixture(t, 'newer').main);
  await recoverInterruptedUpdate(f.home, recoveryChecks(f));
  assert.equal(message(f.db), 'newer');
  assert.equal(readJson(f.stateFile).needsRecovery, false);
});

test('recovery uses the committed current release when completion was saved before the final transaction rename', async t => {
  const f = interruptedUpdate(t, { phase: 'verifying', journal: false });
  writeJsonAtomic(f.stateFile, { ...readJson(f.stateFile), current: f.candidate, currentReleaseId: f.candidate.releaseId,
    lastResult: { txId: f.tx.id, status: 'completed' } });
  const deps = recoveryChecks(f, f.candidate.releaseId);
  const valid = { ...release(f.home, 'during-recovery'), stagedFromReleaseId: f.candidate.releaseId };
  const result = await recoverInterruptedUpdate(f.home, { ...deps, startService: async (...args) => {
    const owner = await deps.startService(...args);
    writeJsonAtomic(f.stateFile, { ...readJson(f.stateFile), staged: [valid, f.candidate] });
    return owner;
  } });
  assert.deepEqual(readJson(f.stateFile).staged, [valid]);
  assert.equal(result.activeReleaseId, f.candidate.releaseId);
  assert.equal(readJson(f.transactionFile).phase, 'completed');
  assert.equal(message(f.db), 'partial');
  for (const link of [f.plugin, f.currentLink]) assert.equal(realpathSync(link), f.candidate.snapshotPath);
});

function managedRecovery(t) {
  const f = installed(t);
  atomicSwitchReleaseLink(f.home, f.candidate.snapshotPath);
  writeJsonAtomic(f.stateFile, { current: f.candidate, currentReleaseId: f.candidate.releaseId,
    needsRecovery: true, lastResult: { status: 'failed', needsRecovery: true } });
  return { ...f, deps: recoveryChecks(f, f.candidate.releaseId) };
}

test('managed recovery never reports success while health is pending, failed or still requires recovery', async t => {
  for (const status of ['verifying', 'releasing', 'failed', 'needsRecovery']) {
    const f = managedRecovery(t);
    let time = 0;
    await assert.rejects(recoverInterruptedUpdate(f.home, {
      ...f.deps, verifyTimeoutMs: 30, pollMs: 5, now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async url => {
        const response = await f.deps.fetchImpl(url);
        if (!url.endsWith('api/health')) return response;
        const flags = status === 'needsRecovery' ? { needsRecovery: true } : { verificationState: status };
        return Response.json({ ...await response.json(), ...flags });
      },
    }), /未能恢复正常运行|验证超时/);
    const state = readSelfUpdateState(f.home);
    assert.equal(state.needsRecovery, true);
    assert.equal(state.lastResult.status, 'failed');
    assert.equal(state.transaction, null);
    assert.equal(time, ['failed', 'needsRecovery'].includes(status) ? 0 : 30);
  }
});

test('managed recovery keeps writes frozen until the service confirms it has resumed', async t => {
  const { SelfUpdateService } = await import('./self-update-service.mjs');
  const f = managedRecovery(t);
  const samples = new Set();
  let service, resumed = false;
  t.after(() => service?.close());
  const result = await recoverInterruptedUpdate(f.home, {
    ...f.deps, verifyTimeoutMs: 3000, pollMs: 20,
    startService: async (...args) => {
      const owner = await f.deps.startService(...args);
      service = new SelfUpdateService({ homePath: f.home, packageRoot: f.candidate.snapshotPath, deferInspection: true });
      service.onVerificationReleased(async () => { resumed = true; });
      return owner;
    },
    fetchImpl: async url => {
      const response = await f.deps.fetchImpl(url);
      if (!url.endsWith('api/health')) return response;
      assert.ok(service.isWriteFrozen());
      assert.ok(readSelfUpdateSummary(f.home).needsRecovery);
      const verificationState = service.verificationState();
      samples.add(verificationState);
      return Response.json({ ...await response.json(), verificationState, needsRecovery: service.needsRecovery() });
    },
  });
  assert.deepEqual([...samples], ['releasing', 'ready']);
  assert.equal(resumed, true);
  assert.equal(result.status, 'recovered');
  assert.equal(readSelfUpdateSummary(f.home).needsRecovery, false);
  assert.equal(service.isWriteFrozen(), false);
});

test('an interrupted recovery check preserves the original transaction and blocks unverified updates', t => {
  const f = managedRecovery(t);
  const previousTransaction = { id: 'original', phase: 'failed', backupId: 'before-update' };
  writeJsonAtomic(f.transactionFile, { id: 'check', action: 'recover', phase: 'releasing',
    workerPid: 99_999_999, previousTransaction });
  writeJsonAtomic(f.stateFile, { current: f.candidate, currentReleaseId: f.candidate.releaseId,
    recovery: { txId: previousTransaction.id, backupId: previousTransaction.backupId } });
  const state = readSelfUpdateState(f.home);
  assert.equal(state.needsRecovery, true);
  assert.deepEqual(state.transaction, previousTransaction);
  assert.equal(readJson(f.stateFile).needsRecovery, true);
  assert.throws(() => createTransaction(f.home, f.args), /尚未确认恢复/);
});

test('recovery rejects an active worker, unknown writers, unrelated journals and contradictory release records', async t => {
  const f = interruptedUpdate(t);
  const active = acquireUpdateLock(f.home);
  await assert.rejects(recoverInterruptedUpdate(f.home, recoveryChecks(f)), { status: 409 });
  active();
  const deps = recoveryChecks(f);
  const record = join(f.home, 'jarvis-state/superjarvis/processes.json');
  writeJsonAtomic(record, { instances: [{ managementPid: 678921 }] });
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...deps, readPsCommand: () => 'other',
    killPid: () => assert.fail('unverified process') }), /无法确认进程/);
  assert.equal(readJson(f.restoreJournalFile).backupId, f.backupId);
  rmSync(record);
  writeJsonAtomic(f.restoreJournalFile, { status: 'restoring', backupId: 'unrelated' });
  await assert.rejects(recoverInterruptedUpdate(f.home, deps), /备份不一致/);
  writeJsonAtomic(f.restoreJournalFile, { status: 'unknown' });
  await assert.rejects(recoverInterruptedUpdate(f.home, deps), /恢复记录不完整/);
  rmSync(f.restoreJournalFile);
  writeJsonAtomic(f.stateFile, { ...readJson(f.stateFile), currentReleaseId: f.candidate.releaseId });
  await assert.rejects(recoverInterruptedUpdate(f.home, deps), /版本不一致/);
  assert.equal(readJson(f.stateFile).needsRecovery, true);
  assert.equal(message(f.db), 'partial');
  assert.equal(deps.checks.starts, 0);
  assert.ok(!existsSync(f.lockFile));
});

function configuredData(t, external) {
  const home = workspace(t), profile = 'custom';
  const stateDir = join(external ? workspace(t) : home, '聊天 数据');
  const rootDir = join(external ? workspace(t) : home, '组织 数据');
  const patch = 'profiles/' + profile + '/cordis.patch.yml';
  writeJsonAtomic(join(home, 'launch.json'), { profile, port: 45261, dshPackage: process.env.JARVIS_DSH_PACKAGE });
  // Exercise the installed Cordis YAML dialect, not the JSON shortcut.
  const yaml = [
    '- insert:', '    - id: custom-jarvis', '      name: dsh-superagent/jarvis', '      config:',
    '        stateDir: ' + JSON.stringify(stateDir), '        systemManagement:',
    '          rootDir: ' + JSON.stringify(rootDir), '',
  ].join('\n');
  put(home, patch, yaml);
  return { home, profile, stateDir, rootDir, patch, yaml };
}

for (const external of [false, true]) {
  test('YAML-configured ' + (external ? 'external' : 'home-relative') + ' state and organization roots restore only managed data', t => {
    const { home, profile, stateDir, rootDir, patch } = configuredData(t, external);
    assert.deepEqual(resolveRuntimePaths(home), { profile, stateDir, rootDir });
    const managed = [
      [stateDir, 'jarvis-dsh.sqlite'], [stateDir, 'jarvis-dsh.sqlite-wal'], [stateDir, 'jarvis-dsh.sqlite-shm'],
      [stateDir, 'catalog/nested/data.sqlite'], [stateDir, 'settings.json'],
      [rootDir, 'system-config.json'], [rootDir, 'root-runtime-intent.json'], [rootDir, 'operation-launch.sqlite'],
      [rootDir, 'operation-launch.sqlite-journal'], [rootDir, 'adoption/old/receipt.dat'],
      [rootDir, 'operation-stops.sqlite'], [rootDir, 'github-draft-attempts.sqlite'], [rootDir, 'github-draft-attempts.sqlite-wal'],
      [stateDir, 'organization-gateway.sqlite'], [stateDir, 'organization-feedback.sqlite'],
      [stateDir, 'project-model-tests.sqlite'], [stateDir, 'operation-logs.sqlite'],
      [rootDir, 'instances/alpha/state/prompts.txt'], [rootDir, 'instances/alpha/state/tasks.sqlite'],
      [rootDir, 'instances/alpha/state/tasks.sqlite-wal'], [rootDir, 'nested/other.sqlite'],
    ];
    const excluded = [
      [home, 'jarvis-state/not-active.sqlite'], [home, 'profiles/other/cordis.patch.yml'],
      [stateDir, 'workspaces/task/state.sqlite'], [stateDir, 'cache.lock/ignore.sqlite'],
      [rootDir, 'workspaces/alpha/project.sqlite'], [rootDir, 'adoption/old/node_modules/ignore.json'],
      [rootDir, 'adoption/old/ttjf-mirror.git/git.sqlite'], [rootDir, 'adoption/old/tools.lock'],
      [rootDir, 'adoption/old/workspaces/ignore.sqlite'], [rootDir, 'adoption/old/.git/config'],
      [rootDir, 'instances/alpha/workspaces/nested/data.sqlite'], [rootDir, 'instances/alpha/state/server.lock'],
      [rootDir, 'instances/alpha/state/cache.git/config.json'], [rootDir, 'instances/alpha/state/.git/config'],
    ];
    const before = managedFixture(t, managed.map(([, path]) => path), [
      join(stateDir, 'workspaces'), join(rootDir, 'adoption/old/workspaces'), join(rootDir, 'instances/alpha/workspaces'),
    ]);
    for (const [dir, path] of [...managed, ...excluded]) put(dir, path, before(path));
    const backup = createPrecisionBackup(home, 'configured');
    assert.deepEqual(backup.runtimePaths, { profile, stateDir, rootDir });
    assert.equal(backup.files.length, managed.length + 2);
    assert.ok(backup.files.some(file => file.path === patch));
    assert.ok(backup.files.every(file => !file.path.startsWith('/') && !file.path.split('/').includes('..')));
    for (const [dir, path] of [...managed, ...excluded]) put(dir, path, path === 'system-config.json' ? '{}' : 'after');
    const extra = [
      put(stateDir, 'catalog/nested/new.sqlite'), put(stateDir, 'catalog/nested/new.sqlite-wal'),
      put(rootDir, 'instances/alpha/state/tasks.sqlite-shm'), put(rootDir, 'adoption/new/migration.sqlite'),
      put(rootDir, 'nested/other.sqlite-wal'), put(rootDir, 'nested/other.sqlite-shm'),
    ];
    const untouched = put(rootDir, 'workspaces/alpha/created.sqlite', 'not a managed database');
    restorePrecisionBackup(home, 'configured');
    for (const [dir, path] of managed) assert.deepEqual(readFileSync(join(dir, path)), Buffer.from(before(path)), path);
    for (const [dir, path] of excluded) assert.equal(readFileSync(join(dir, path), 'utf8'), 'after');
    for (const path of extra) assert.equal(existsSync(path), false, path);
    assert.equal(readFileSync(untouched, 'utf8'), 'not a managed database');
  });
}

test('a later Cordis config replaces the entire custom Jarvis row including an omitted organization directory', t => {
  const { home, profile, rootDir, stateDir, yaml, patch } = configuredData(t, true);
  const replacement = join(home, 'new-state');
  put(home, patch, yaml + '- id: custom-jarvis\n  config:\n    stateDir: ' + JSON.stringify(replacement) + '\n');
  assert.deepEqual(resolveRuntimePaths(home), { profile, stateDir: replacement, rootDir: join(replacement, 'superjarvis') });
  const first = put(stateDir, 'old.sqlite'), second = put(rootDir, 'old.sqlite');
  const active = put(replacement, 'new.sqlite', sqliteFixture(t, 'new.sqlite').main);
  createPrecisionBackup(home, 'replaced');
  for (const path of [first, second, active]) writeFileSync(path, 'later');
  restorePrecisionBackup(home, 'replaced');
  assert.equal(message(active), 'new.sqlite');
  for (const path of [first, second]) assert.equal(readFileSync(path, 'utf8'), 'later');
});

test('a dropped writer PID prevents backup and restore, including reclamation of an old manager lock', async t => {
  const { utimesSync } = await import('node:fs');
  const { home, rootDir, stateDir } = configuredData(t, true);
  const file = put(stateDir, 'chat.sqlite', sqliteFixture(t, 'before').main), record = join(rootDir, 'processes.json');
  writeJsonAtomic(record, { instances: [] });
  createPrecisionBackup(home, 'clean');
  writeFileSync(file, 'latest');
  writeJsonAtomic(record, { hostPid: 51001, instances: [{ instanceId: 'root', pid: 51002, managementPid: 51003 }] });
  const trackedPids = collectRuntimeWriterPids(home);
  assert.deepEqual(new Set(trackedPids.map(writer => writer.pid)), new Set([51001, 51002, 51003]));
  writeJsonAtomic(record, { instances: [] });
  const lock = rootDir + '.lock';
  const busy = { status: 409, needsRecovery: true };
  const options = { trackedPids, isPidAlive: pid => pid === 51003 };
  assert.throws(() => createPrecisionBackup(home, 'busy', options), busy);
  assert.throws(() => restorePrecisionBackup(home, 'clean', options), busy);
  mkdirSync(lock);
  assert.throws(() => restorePrecisionBackup(home, 'clean'), busy);
  utimesSync(lock, 1, 1);
  assert.throws(() => restorePrecisionBackup(home, 'clean', options), busy);
  assert.equal(existsSync(lock), true);
  assert.equal(readFileSync(file, 'utf8'), 'latest');
  restorePrecisionBackup(home, 'clean', { trackedPids, isPidAlive: () => false });
  assert.equal(existsSync(lock), false);
  assert.equal(message(file), 'before');
});

test('an actual process exit after one database rename retains the journal until a verified restore finishes', t => {
  const { home, args, restoreJournalFile } = installed(t);
  const first = put(home, 'jarvis-state/a.sqlite', sqliteFixture(t, 'old-a').main);
  const second = put(home, 'jarvis-state/z.sqlite', sqliteFixture(t, 'old-z').main);
  createPrecisionBackup(home, 'interrupted', { fromReleaseId: args.fromReleaseId });
  const { rootDir } = resolveRuntimePaths(home);
  const project = put(rootDir, 'projects/new/local.sqlite', 'project data');
  const config = join(rootDir, 'system-config.json');
  writeJsonAtomic(config, { nodes: [{ id: 'new', workspace: dirname(project) }] });
  writeFileSync(first, 'new-a');
  writeFileSync(second, 'new-z');
  // Inject only the crash boundary in a separate process. All copies, hashes,
  // journal writes and the first replacement use the real filesystem.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const [api, home, first] = process.argv.slice(1);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === first) process.exit(73);
    };
    syncBuiltinESMExports();
    const { restorePrecisionBackup } = await import(api);
    restorePrecisionBackup(home, 'interrupted');
  `, new URL('./self-update.mjs', import.meta.url).href, home, first], { cwd: home, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 73, result.stderr);
  assert.equal(message(first), 'old-a');
  assert.equal(readFileSync(second, 'utf8'), 'new-z');
  assert.equal(readJson(restoreJournalFile).backupId, 'interrupted');
  assert.equal(readJson(restoreJournalFile).status, 'restoring');
  assert.equal(existsSync(config), false);
  assert.ok(readJson(restoreJournalFile).workspaceDirs.includes(dirname(project)));
  assert.throws(() => createTransaction(home, args), { status: 409 });
  assert.throws(() => restorePrecisionBackup(home, 'interrupted', { trackedPids: [process.pid] }), { needsRecovery: true });
  assert.equal(readJson(restoreJournalFile).backupId, 'interrupted');
  restorePrecisionBackup(home, 'interrupted');
  assert.equal(message(first), 'old-a');
  assert.equal(message(second), 'old-z');
  assert.equal(readFileSync(project, 'utf8'), 'project data');
  assert.equal(existsSync(restoreJournalFile), false);
});

test('recover on a pristine legacy installation does not freeze the first upgrade', async t => {
  const f = installed(t);
  await assert.rejects(recoverInterruptedUpdate(f.home, recoveryChecks(f)), /没有需要恢复/);
  assert.equal(readSelfUpdateState(f.home).needsRecovery, false);
  assert.equal(createTransaction(f.home, f.args).phase, 'queued');
});

test('a second interrupted recovery remembers the new PID before runtime.json and refuses duplicate startup', async t => {
  const f = interruptedUpdate(t);
  const deps = recoveryChecks(f);
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...deps, startService: async (home, options) => {
    options.onSpawn({ pid: 678921 });
    throw new Error('no runtime yet');
  } }), /no runtime yet/);
  assert.deepEqual(readJson(f.stateFile).recovery.trackedPids,
    [{ pid: 678921, role: 'host', instanceId: null, startedAt: null }]);
  assert.equal(readJson(f.stateFile).recovery.dataRestored, true);
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...deps, readPsCommand: () => '' }), /无法确认进程/);
  assert.equal(deps.checks.starts, 0);
  assert.equal(readSelfUpdateState(f.home).needsRecovery, true);
});

test('writer records keep distinct host, child and management identities including their original start times', t => {
  const home = workspace(t), paths = resolveRuntimePaths(home);
  const hostAt = '2026-01-01T00:00:00.125Z', childAt = '2026-01-01T00:00:05.600Z';
  const managementAt = '2026-01-01T00:01:11.000Z';
  writeJsonAtomic(join(home, 'runtime.json'), { pid: 81201, startedAt: hostAt });
  writeJsonAtomic(join(paths.rootDir, 'processes.json'), { hostPid: 81201, at: '2026-01-01T00:05:00Z', instances: [
    { instanceId: 'alpha', pid: 81202, startedAt: childAt, managementPid: 81203, managementStartedAt: managementAt },
    { instanceId: 'beta', childPids: [81204] },
  ] });
  const captured = collectRuntimeWriterPids(home, paths, {
    isPidAlive: () => true,
    readPsStartedAt(pid) { assert.equal(pid, 81204); return '2026-01-01T00:04:59Z'; },
  });
  assert.deepEqual(captured, [
    { pid: 81201, role: 'host', instanceId: null, startedAt: hostAt },
    { pid: 81202, role: 'child', instanceId: 'alpha', startedAt: childAt },
    { pid: 81203, role: 'management', instanceId: 'alpha', startedAt: managementAt },
    { pid: 81204, role: 'child', instanceId: 'beta', startedAt: '2026-01-01T00:04:59.000Z' },
  ]);
});

test('reused, unverified and wrong-role writer PIDs never receive a signal, including before escalation', async t => {
  const home = workspace(t), { rootDir } = resolveRuntimePaths(home);
  const pid = 82001, startedAt = '2026-01-01T00:00:00.012Z', later = '2026-01-01T00:00:15.000Z';
  const script = process.execPath + ' ' + join(home, 'snapshot/jarvis/process-runtime/child.mjs');
  const host = process.execPath + ' ' + join(home, 'snapshot/jarvis/dsh/launch-local.mjs') + ' ' + home;
  for (const reason of ['host', 'role', 'earlier PID', 'new PID', 'missing time', 'changed after TERM']) {
    const signals = [];
    const item = { instanceId: 'alpha', managementPid: pid, managementStartedAt: startedAt };
    writeJsonAtomic(join(rootDir, 'processes.json'), reason === 'host'
      ? { hostPid: pid, hostStartedAt: startedAt, instances: [] } : { instances: [item] });
    await assert.rejects(waitForRuntimeWriters(home, {
      isPidAlive: id => id === pid, terminateChildren: true, writerGraceMs: 0, childGraceMs: 0,
      readPsCommand: () => reason === 'role' ? host : script,
      readPsStartedAt: () => {
        if (reason === 'missing time') return null;
        if (reason === 'earlier PID') return '2025-12-01T00:00:00Z';
        if (reason === 'new PID' || signals.length) return later;
        return '2026-01-01T00:00:00Z';
      },
      killPid: (target, signal) => signals.push([target, signal]),
    }), { status: 409, needsRecovery: true });
    assert.deepEqual(signals, reason === 'changed after TERM' ? [[pid, 'SIGTERM']] : [], reason);
  }
  // The real manager may omit per-child startedAt. A PID newer than
  // processes.json cannot be that child, even if its command is identical.
  writeJsonAtomic(join(rootDir, 'processes.json'), { at: startedAt, instances: [{ instanceId: 'root', pid }] });
  await assert.rejects(waitForRuntimeWriters(home, {
    isPidAlive: () => true, terminateChildren: true, writerGraceMs: 0, childGraceMs: 0,
    readPsCommand: () => script, readPsStartedAt: () => later,
    killPid: () => assert.fail('A reused PID received a signal'),
  }), { needsRecovery: true });
});

test('adoption source and organization state locks block backup, restore and the shutdown waiter', async t => {
  const home = workspace(t), { rootDir } = resolveRuntimePaths(home);
  const stores = ['adoption/alpha/core', 'adoption/alpha/gateway', 'instances/alpha/state', 'instances/workspaces/state'];
  for (const dir of stores) mkdirSync(join(rootDir, dir), { recursive: true });
  createPrecisionBackup(home, 'before-adoption');
  const busy = { status: 409, needsRecovery: true };
  for (const dir of stores) {
    const release = lockSync(join(rootDir, dir), { stale: 30_000 });
    try {
      assert.throws(() => createPrecisionBackup(home, 'busy'), busy);
      assert.throws(() => restorePrecisionBackup(home, 'before-adoption'), busy);
      await assert.rejects(waitForRuntimeWriters(home, { writerGraceMs: 0, lockStaleMs: 0 }), busy);
      assert.ok(existsSync(join(rootDir, dir + '.lock')));
    } finally { release(); }
  }
  const file = put(rootDir, 'instances/alpha/state.lock', 'owner');
  assert.throws(() => createPrecisionBackup(home, 'blocked'), busy);
  rmSync(file);
  await waitForRuntimeWriters(home, { writerGraceMs: 0, lockStaleMs: 0 });
});

test('the manager and adoption cannot acquire any store while a backup or restore publishes files', t => {
  const home = workspace(t), paths = resolveRuntimePaths(home);
  const { stateDir, rootDir } = paths;
  const stores = [stateDir, rootDir, join(rootDir, 'instances/alpha/state'), join(rootDir, 'instances/new/state'),
    join(rootDir, 'adoption/alpha/core'), join(rootDir, 'adoption/alpha/custom-gateway')];
  for (const store of stores) if (store !== stores[3]) mkdirSync(store, { recursive: true });
  writeJsonAtomic(join(rootDir, 'system-config.json'), { nodes: [{ id: 'alpha' }, { id: 'new' }] });
  const live = put(stores[2], 'main.sqlite', sqliteFixture(t, 'previous').main);
  const { backupsDir, restoreJournalFile } = resolveSelfUpdatePaths(home);
  function assertHeld() {
    assert.ok(existsSync(join(rootDir, 'superjarvis.lock')));
    for (const dir of stores) {
      assert.throws(() => lockSync(dir, { stale: 30_000, realpath: existsSync(dir) }), { code: 'ELOCKED' }, dir);
    }
  }
  function assertReleased() {
    for (const dir of stores) assert.equal(existsSync(dir + '.lock'), false, dir);
    assert.equal(existsSync(join(rootDir, 'superjarvis.lock')), false);
  }
  const original = fs.renameSync;
  const observations = [];
  let fail;
  // Observe the actual publication points, including failures after the
  // copies have been prepared, without replacing filesystem lock operations.
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (dirname(to) === backupsDir || to === restoreJournalFile || to === live) {
      assertHeld();
      observations.push(to);
      if (to === fail) throw new Error('injected rename failure');
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    fail = join(backupsDir, 'failed');
    assert.throws(() => createPrecisionBackup(home, 'failed'), /injected rename failure/);
    assertReleased();
    createPrecisionBackup(home, 'valid');
    assertReleased();
    rmSync(stores[2], { recursive: true });
    fail = live;
    assert.throws(() => restorePrecisionBackup(home, 'valid'), /injected rename failure/);
    assertReleased();
    fail = undefined;
    restorePrecisionBackup(home, 'valid');
    assertReleased();
    assert.equal(message(live), 'previous');
    assert.deepEqual(observations, [join(backupsDir, 'failed'), join(backupsDir, 'valid'),
      restoreJournalFile, live, restoreJournalFile, live]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a lost storage lock aborts publication without removing its new owner’s lock', t => {
  const home = workspace(t), paths = resolveRuntimePaths(home);
  const release = acquireStorageLocks(home, paths);
  const file = paths.rootDir + '.lock';
  renameSync(file, file + '.old');
  const other = lockSync(paths.rootDir, { stale: 30_000 });
  try {
    assert.throws(release.check, { needsRecovery: true });
    assert.throws(release, { needsRecovery: true });
    assert.ok(existsSync(file));
    assert.ok(!existsSync(paths.stateDir + '.lock'));
  } finally { other(); }
});

test('after all writers exit the manager lock gets a separate stale-lock wait without deleting a fresh lock', async t => {
  const { utimesSync } = await import('node:fs');
  const home = workspace(t), { rootDir } = resolveRuntimePaths(home), lock = rootDir + '.lock';
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(lock);
  let polls = 0;
  await waitForRuntimeWriters(home, {
    writerGraceMs: 0, writerPollMs: 5, lockStaleMs: 500,
    delay: async () => {
      assert.equal(existsSync(lock), true);
      if (++polls === 2) utimesSync(lock, 1, 1);
    },
  });
  assert.equal(polls, 2);
  assert.equal(existsSync(lock), false);
  mkdirSync(lock);
  await assert.rejects(waitForRuntimeWriters(home, { writerGraceMs: 0, lockStaleMs: 5 }), { needsRecovery: true });
  assert.equal(existsSync(lock), true);
});

test('headless staging uses a dedicated browser profile without a macOS keychain prompt', t => {
  const home = workspace(t);
  const args = chromeLaunchArgs(home);
  assert.ok(args.includes('--use-mock-keychain'));
  assert.ok(args.includes('--password-store=basic'));
  assert.ok(args.includes('--user-data-dir=' + join(home, 'chrome')));
  assert.ok(args.includes('--remote-debugging-pipe'));
});

test('Cordis recognizes both Jarvis IDs, renamed entries and a standalone gateway in a different state directory', t => {
  const { home, patch, profile, stateDir, rootDir } = configuredData(t, true);
  const gatewayStateDir = join(workspace(t), 'gateway');
  const config = { stateDir, systemManagement: { rootDir } };
  for (const entry of [
    { id: 'jarvis' }, { id: 'dsh-superagent-jarvis' }, { id: 'custom', name: 'vendor/jarvis' },
  ]) {
    writeJsonAtomic(join(home, patch), [{ insert: [{ ...entry, config }] },
      { id: 'dsh-superagent-jarvis-gateway', config: { stateDir: gatewayStateDir } }]);
    assert.deepEqual(resolveRuntimePaths(home), { profile, stateDir, rootDir, gatewayStateDir });
  }
  put(home, patch, [
    '- id: dsh-superagent-jarvis', '  config:', '    stateDir: ' + stateDir, '    systemManagement:',
    '      rootDir: ' + rootDir, '- insert:', '    - id: custom-gateway', '      name: dsh-superagent/jarvis-gateway',
    '- id: custom-gateway', '  config:', '    stateDir: ' + gatewayStateDir,
  ].join('\n'));
  const gateway = put(gatewayStateDir, 'jarvis-gateway.sqlite', sqliteFixture(t, 'gateway').main);
  const main = put(stateDir, 'jarvis-dsh.sqlite', sqliteFixture(t, 'main').main);
  const other = put(gatewayStateDir, 'unrelated.sqlite', 'outside the gateway');
  const saved = createPrecisionBackup(home, 'gateway');
  assert.equal(saved.runtimePaths.gatewayStateDir, gatewayStateDir);
  assert.ok(saved.files.some(file => file.path === '@external/gateway/jarvis-gateway.sqlite'));
  for (const file of [gateway, main, other]) writeFileSync(file, 'changed');
  put(gatewayStateDir, 'jarvis-gateway.sqlite-wal', 'stray');
  restorePrecisionBackup(home, 'gateway');
  assert.equal(message(gateway), 'gateway');
  assert.equal(message(main), 'main');
  assert.ok(!existsSync(gateway + '-wal'));
  assert.equal(readFileSync(other, 'utf8'), 'changed');
});

test('only configured workspaces are excluded, even through aliases and after a candidate changes the organization list', t => {
  const home = workspace(t), { rootDir } = resolveRuntimePaths(home);
  const config = join(rootDir, 'system-config.json');
  const original = put(rootDir, 'projects/alpha/data.sqlite', 'personal');
  const retired = put(rootDir, 'projects/retired/document.json', 'archived');
  const mirrored = put(rootDir, 'projects/default/notes.sqlite', 'personal');
  const state = put(rootDir, 'instances/workspaces/state/orchestrator.sqlite', sqliteFixture(t, 'org').main);
  const sibling = put(rootDir, 'projects/alpha-extra/main.sqlite', sqliteFixture(t, 'neighbor').main);
  symlinkSync(join(rootDir, 'projects/default'), join(rootDir, 'workspaces'), 'dir');
  symlinkSync(join(rootDir, 'projects/alpha'), join(rootDir, 'custom-alias'), 'dir');
  writeJsonAtomic(config, { nodes: [{ id: 'alpha', workspace: join(rootDir, 'custom-alias') },
    { id: 'workspaces', workspace: join(rootDir, 'projects/beta') }], identities: { retired: join(rootDir, 'projects/retired') } });
  const backup = createPrecisionBackup(home, 'selected');
  assert.ok(backup.files.some(file => file.path.endsWith('/instances/workspaces/state/orchestrator.sqlite')));
  assert.ok(backup.files.every(file => !/projects\/(alpha|retired|default)\//.test(file.path)));
  const current = put(rootDir, 'projects/candidate/new.sqlite', 'personal');
  writeJsonAtomic(config, { nodes: [{ id: 'gamma', workspace: join(rootDir, 'projects/candidate') }] });
  for (const file of [state, sibling, original, retired, mirrored, current]) writeFileSync(file, 'newer');
  restorePrecisionBackup(home, 'selected');
  assert.equal(message(state), 'org');
  assert.equal(message(sibling), 'neighbor');
  for (const file of [original, retired, mirrored, current]) assert.equal(readFileSync(file, 'utf8'), 'newer');
});

test('restore removes only candidate-created managed config files and keeps the verified original configuration', t => {
  const home = workspace(t), { rootDir } = resolveRuntimePaths(home);
  const before = createPrecisionBackup(home, 'absent');
  assert.deepEqual(before.configPresence, {
    'system-config.json': false, 'root-runtime-intent.json': false, 'processes.json': false,
  });
  const createConfigs = () => {
    writeJsonAtomic(join(rootDir, 'system-config.json'), { nodes: [] });
    writeJsonAtomic(join(rootDir, 'root-runtime-intent.json'), { desiredRunning: true, confirmed: true });
    writeJsonAtomic(join(rootDir, 'processes.json'), { instances: [] });
  };
  createConfigs();
  const unrelated = put(rootDir, 'other.json', '{}');
  restorePrecisionBackup(home, 'absent');
  for (const name of Object.keys(before.configPresence)) assert.ok(!existsSync(join(rootDir, name)), name);
  assert.ok(existsSync(unrelated));
  createConfigs();
  const present = createPrecisionBackup(home, 'present');
  for (const name of Object.keys(present.configPresence)) {
    assert.equal(present.configPresence[name], true);
    rmSync(join(rootDir, name));
  }
  restorePrecisionBackup(home, 'present');
  assert.equal(readJson(join(rootDir, 'root-runtime-intent.json')).confirmed, true);
  assert.deepEqual(readJson(join(rootDir, 'processes.json')), { instances: [] });
  assert.deepEqual(readJson(join(rootDir, 'system-config.json')), { nodes: [] });
});

test('orphan WAL and SHM files abort backup and restore before any live database changes', t => {
  for (const suffix of ['-wal', '-shm']) {
    const home = workspace(t), paths = resolveSelfUpdatePaths(home);
    const name = 'jarvis-state/chat.sqlite', pending = sqliteFixture(t, 'pending', true);
    put(home, name + suffix, pending[suffix.slice(1)]);
    assert.throws(() => createPrecisionBackup(home, 'orphan'), /缺少.*数据库.*chat\.sqlite-/);
    assert.equal(existsSync(join(paths.backupsDir, 'orphan')), false);
    assert.deepEqual(readFileSync(join(home, name + suffix)), pending[suffix.slice(1)]);
    const file = put(home, name, pending.main);
    const manifest = createPrecisionBackup(home, 'before');
    const dir = join(paths.backupsDir, 'before');
    const manifestPath = join(dir, 'backup-manifest.json');
    manifest.files = manifest.files.filter(entry => entry.path !== name);
    assert.deepEqual(manifest.files.map(row => row.path), [name + suffix]);
    writeJsonAtomic(manifestPath, manifest);
    put(dir, 'backup-manifest.sha256', createHash('sha256').update(readFileSync(manifestPath)).digest('hex'));
    rmSync(join(dir, name));
    const live = sqliteFixture(t, 'current').main;
    writeFileSync(file, live);
    writeFileSync(file + suffix, 'current sidecar');
    for (const verify of [verifyPrecisionBackup, restorePrecisionBackup]) {
      assert.throws(() => verify(home, 'before'), /缺少.*数据库/);
      assert.deepEqual(readFileSync(file), live);
      assert.equal(readFileSync(file + suffix, 'utf8'), 'current sidecar');
      assert.equal(existsSync(paths.restoreJournalFile), false);
    }
  }
});

test('quick_check reads committed WAL rows on an isolated copy and then checks the restored live database', t => {
  const home = workspace(t), name = 'jarvis-state/chat.sqlite';
  const { main, wal, shm } = sqliteFixture(t, 'uncheckpointed', true);
  const live = put(home, name, main);
  put(home, name + '-wal', wal);
  put(home, name + '-shm', shm);
  const saved = createPrecisionBackup(home, 'wal-check');
  const dir = join(resolveSelfUpdatePaths(home).backupsDir, 'wal-check');
  const before = sqliteFixture(t, 'candidate').main;
  writeFileSync(live, before);
  rmSync(live + '-wal');
  rmSync(live + '-shm');
  const seen = [];
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
    if (/^PRAGMA quick_check/i.test(sql)) {
      seen.push(this.location());
      assert.equal(prepare.call(this, 'SELECT text FROM messages').get().text, 'uncheckpointed');
      if (seen.length === 1) assert.deepEqual(readFileSync(live), before);
    }
    return prepare.call(this, sql, ...args);
  });
  restorePrecisionBackup(home, 'wal-check');
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], live);
  assert.notEqual(seen[0], join(dir, name));
  assert.ok(!existsSync(dirname(seen[0])));
  assert.equal(seen[1], live);
  for (const { path, sha256 } of saved.files) {
    assert.equal(createHash('sha256').update(readFileSync(join(dir, path))).digest('hex'), sha256);
  }
});

test('quick_check rejects an internally corrupt SQLite file even when its backup checksum is correct', t => {
  const home = workspace(t), paths = resolveSelfUpdatePaths(home);
  const broken = sqliteFixture(t, 'damaged').main;
  const pageSize = broken.readUInt16BE(16);
  assert.ok(pageSize > 1 && pageSize < broken.length);
  broken[pageSize] = 0xff; // Corrupt the second b-tree page, leaving the SQLite header intact.
  const file = put(home, 'jarvis-state/superjarvis/instances/root/state/chat.sqlite', broken);
  createPrecisionBackup(home, 'bad-sqlite');
  const live = sqliteFixture(t, 'other').main;
  writeFileSync(file, live);
  const stray = put(home, 'jarvis-state/candidate.sqlite', 'must survive preflight');
  assert.throws(() => verifyPrecisionBackup(home, 'bad-sqlite'), /数据库检查失败.*chat\.sqlite/);
  assert.throws(() => restorePrecisionBackup(home, 'bad-sqlite'), /数据库检查失败.*chat\.sqlite/);
  assert.deepEqual(readFileSync(file), live);
  assert.equal(readFileSync(stray, 'utf8'), 'must survive preflight');
  assert.equal(existsSync(paths.restoreJournalFile), false);
  assert.equal(readSelfUpdateState(home).needsRecovery, false);
});

test('pre-switch recovery tolerates a legacy planned backup ID but never boots a candidate that lacks its backup', async t => {
  for (const scenario of ['intact', 'split', 'already-started', 'corrupt']) {
    const f = installed(t), tx = createTransaction(f.home, f.args);
    const db = put(f.home, 'jarvis-state/main.sqlite', scenario === 'corrupt' ? 'not sqlite' : sqliteFixture(t, 'latest').main);
    writeJsonAtomic(f.transactionFile, { ...tx, workerPid: 99_999_999, phase: 'rolling_back', backupId: 'planned-only',
      ...(scenario === 'intact' && { action: 'rollback', restoreBackup: true }),
      ...(scenario === 'already-started' && { candidateStartAttempted: true }) });
    if (scenario === 'split') {
      rmSync(f.currentLink);
      symlinkSync(f.candidate.snapshotPath, f.currentLink, 'dir');
    }
    const deps = recoveryChecks(f);
    if (scenario === 'already-started' || scenario === 'corrupt') {
      await assert.rejects(recoverInterruptedUpdate(f.home, deps), scenario === 'corrupt' ? /数据库检查失败/ : /备份|ENOENT/);
      assert.equal(deps.checks.starts, 0);
      assert.equal(readJson(f.stateFile).needsRecovery, true);
    } else {
      const result = await recoverInterruptedUpdate(f.home, deps);
      assert.equal(result.status, 'recovered');
      assert.equal(result.backupId, undefined);
      assert.equal(realpathSync(f.currentLink), f.legacy);
      assert.equal(message(db), 'latest');
      assert.equal(readJson(f.stateFile).needsRecovery, false);
    }
  }
});

test('after candidate config removal a recovery retry does not check or touch that organization’s project databases', async t => {
  const f = interruptedUpdate(t);
  const { rootDir } = resolveRuntimePaths(f.home);
  const file = put(rootDir, 'projects/new/local.sqlite', 'private project');
  const config = join(rootDir, 'system-config.json');
  writeJsonAtomic(config, { nodes: [{ id: 'new', workspace: dirname(file) }] });
  await assert.rejects(recoverInterruptedUpdate(f.home, recoveryChecks(f, 'wrong-version')), /版本/);
  assert.ok(!existsSync(config));
  assert.equal(readJson(f.stateFile).recovery.dataRestored, true);
  assert.ok(readJson(f.stateFile).recovery.workspaceDirs.includes(dirname(file)));
  await recoverInterruptedUpdate(f.home, recoveryChecks(f));
  assert.equal(readFileSync(file, 'utf8'), 'private project');
  assert.equal(readJson(f.stateFile).needsRecovery, false);
});

test('Cordis applies later enable, disable and configuration patches before selecting stores', t => {
  const home = workspace(t), patch = join(home, 'profiles/jarvis/cordis.patch.yml');
  const stateDir = join(home, 'active'), gatewayStateDir = join(home, 'gateway');
  const entries = [
    { insert: [
      { id: 'assistant', name: 'dsh-superagent/jarvis', disabled: true, config: { stateDir: 'obsolete' } },
      { id: 'remote', name: 'dsh-superagent/jarvis-gateway', enabled: false, config: { stateDir: gatewayStateDir } },
    ] },
    { id: 'assistant', disabled: false, config: { stateDir } }, { id: 'remote', enabled: true },
  ];
  writeJsonAtomic(patch, entries);
  assert.deepEqual(resolveRuntimePaths(home), { profile: 'jarvis', stateDir, rootDir: join(stateDir, 'superjarvis'), gatewayStateDir });
  const group = { id: 'group', group: true, config: entries[0].insert };
  writeJsonAtomic(patch, [{ insert: [group] }, ...entries.slice(1)]);
  assert.deepEqual(resolveRuntimePaths(home), { profile: 'jarvis', stateDir, rootDir: join(stateDir, 'superjarvis'), gatewayStateDir });
  writeJsonAtomic(patch, [...entries, { id: 'assistant', disabled: true }, { id: 'remote', enabled: false }]);
  const fallback = join(home, 'jarvis-state');
  assert.deepEqual(resolveRuntimePaths(home), { profile: 'jarvis', stateDir: fallback, rootDir: join(fallback, 'superjarvis') });
});

test('Cordis skips disabled plugins and requires unambiguous absolute state directories for active plugins', t => {
  const home = workspace(t), patch = join(home, 'profiles/jarvis/cordis.patch.yml');
  const stateDir = join(home, 'active'), gatewayStateDir = join(home, 'gateway');
  const jarvis = { id: 'dsh-superagent-jarvis', config: { stateDir } };
  const gateway = { id: 'jarvis-gateway', config: { stateDir: gatewayStateDir } };
  for (const flags of [{ disabled: true }, { enabled: false }]) {
    writeJsonAtomic(patch, [{ insert: [jarvis, gateway,
      { id: 'jarvis', ...flags, config: { stateDir: join(home, 'inactive') } },
      { ...jarvis, ...flags, config: { stateDir: join(home, 'disabled') } },
      { ...gateway, ...flags, config: { stateDir: join(home, 'disabled-gateway') } },
      { id: 'inactive', name: 'custom/jarvis', ...flags },
    ] }, { id: 'inactive', config: { stateDir: 42 } },
    { id: 'dsh-superagent-jarvis-gateway', ...flags, config: { stateDir: 42 } }]);
    assert.deepEqual(resolveRuntimePaths(home), { profile: 'jarvis', stateDir, rootDir: join(stateDir, 'superjarvis'), gatewayStateDir });
  }
  for (const config of [{}, { workspace: home }, { stateDir: '' }, { stateDir: 'jarvis-state' }, { stateDir: './jarvis-state' },
    { stateDir: 'custom' }, { stateDir: null }, { stateDir: 42 }, { stateDir: [] }]) {
    writeJsonAtomic(patch, [{ id: 'jarvis', config }]);
    assert.throws(() => resolveRuntimePaths(home), /数据目录/);
  }
  writeJsonAtomic(patch, [jarvis, { id: 'jarvis', config: { stateDir: join(home, 'other') } }]);
  assert.throws(() => resolveRuntimePaths(home), /数据目录/);
});

test('a standalone gateway inside an organization workspace keeps its database and WAL without copying unrelated files', t => {
  const home = workspace(t), { rootDir } = resolveRuntimePaths(home);
  const project = join(rootDir, 'projects/alpha'), gateway = join(project, 'storage');
  writeJsonAtomic(join(rootDir, 'system-config.json'), { nodes: [{ id: 'alpha', workspace: project }] });
  writeJsonAtomic(join(home, 'profiles/jarvis/cordis.patch.yml'), [
    { id: 'dsh-superagent-jarvis-gateway', config: { stateDir: gateway } },
  ]);
  const { main, wal, shm } = sqliteFixture(t, 'gateway', true);
  const file = put(gateway, 'jarvis-gateway.sqlite', main);
  put(gateway, 'jarvis-gateway.sqlite-wal', wal);
  put(gateway, 'jarvis-gateway.sqlite-shm', shm);
  const unrelated = [
    put(project, 'project.sqlite'), put(gateway, 'other.sqlite'), put(gateway, 'nested/settings.json'),
    put(gateway, 'jarvis-gateway.sqlite-export'),
  ];
  const backup = createPrecisionBackup(home, 'workspace-gateway');
  assert.ok(backup.files.every(row => !row.path.includes('projects/')));
  assert.deepEqual(backup.files.filter(row => row.path.startsWith('@external/gateway/')).map(row => row.path),
    ['', '-shm', '-wal'].map(suffix => '@external/gateway/jarvis-gateway.sqlite' + suffix));
  for (const path of [file, file + '-wal', file + '-shm', ...unrelated]) writeFileSync(path, 'later');
  restorePrecisionBackup(home, 'workspace-gateway');
  assert.equal(message(file), 'gateway');
  for (const path of unrelated) assert.equal(readFileSync(path, 'utf8'), 'later');
});

test('registering a surrounding workspace does not move or duplicate gateway backup files', t => {
  const home = workspace(t), { rootDir } = resolveRuntimePaths(home);
  const project = join(rootDir, 'projects/alpha'), gateway = join(project, 'storage');
  writeJsonAtomic(join(home, 'profiles/jarvis/cordis.patch.yml'), [{ id: 'jarvis-gateway', config: { stateDir: gateway } }]);
  const file = put(gateway, 'jarvis-gateway.sqlite', sqliteFixture(t, 'before').main);
  const backup = createPrecisionBackup(home, 'gateway-before');
  assert.deepEqual(backup.files.filter(row => row.path.endsWith('.sqlite')).map(row => row.path),
    ['@external/gateway/jarvis-gateway.sqlite']);
  writeJsonAtomic(join(rootDir, 'system-config.json'), { nodes: [{ id: 'alpha', workspace: project }] });
  const sibling = put(gateway, 'project.sqlite', 'personal');
  writeFileSync(file, sqliteFixture(t, 'candidate').main);
  put(gateway, 'jarvis-gateway.sqlite-shm', 'stale');
  restorePrecisionBackup(home, 'gateway-before');
  assert.equal(message(file), 'before');
  assert.equal(existsSync(file + '-shm'), false);
  assert.equal(readFileSync(sibling, 'utf8'), 'personal');
});

test('live compatibility preflight skips unconfigured homes, blocks on broken skill/root prompts and passes valid layouts', async t => {
  const home = workspace(t), snap = process.cwd();
  assert.deepEqual(checkLiveHomeCompatibility(home, snap), { status: 'skipped', warnings: [] });

  const { rootDir } = resolveRuntimePaths(home);
  const rootWs = join(rootDir, 'workspaces', 'root'), rootState = join(rootDir, 'instances', 'root', 'state');
  mkdirSync(join(rootWs, '.dsh/skills/sj-group-intake/references/nested'), { recursive: true });
  mkdirSync(rootState, { recursive: true });
  writeFileSync(join(rootWs, '.jarvis-workspace-root'), '');
  writeFileSync(join(rootWs, '.dsh/skills/sj-group-intake/references/nested/guide.md'), '# 指南\n');
  writeFileSync(join(rootWs, '.dsh/skills/sj-group-intake/SKILL.md'),
    '---\nname: sj-group-intake\ndescription: 协调\n---\n\n[指南](references/nested/guide.md)\n');
  const safeCfg = { communication: 'c', scope: 's', delivery: 'd', skills: { 'sj-group-intake': '- **PR及发布**：获准创建/更新PR才外发' } };
  const seedDb = (stateDir, cfg) => {
    mkdirSync(stateDir, { recursive: true });
    const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT, open INT, active INT); CREATE TABLE IF NOT EXISTS effect (kind TEXT, key TEXT, generation INT); CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run('schema', '12');
    db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run('prompt-revision', '1');
    db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run('prompt-version:1', JSON.stringify({ revision: 1, previousRevision: 0, savedAt: '2026-12-30T00:00:00Z', source: 'panel', config: cfg }));
    db.close();
  };
  seedDb(rootState, safeCfg);
  const qaWs = join(rootDir, 'workspaces', 'qa'), qaState = join(rootDir, 'instances', 'qa', 'state');
  mkdirSync(qaWs, { recursive: true });
  writeFileSync(join(qaWs, '.jarvis-workspace-root'), '');
  seedDb(qaState, { communication: 'c', scope: 's', delivery: 'd', skills: {} });
  writeJsonAtomic(join(rootDir, 'system-config.json'), {
    nodes: [
      { id: 'root', name: '集团中枢', parent: null, workspace: rootWs, workerSkills: ['sj-group-intake'] },
      { id: 'qa', name: '测试验收部', parent: 'root', workspace: qaWs, workerSkills: ['sj-qa-verifier'] },
    ],
  });
  assert.deepEqual(checkLiveHomeCompatibility(home, snap), { status: 'passed', warnings: [] });

  // Stopped child with custom prompt conflict surfaces redacted non-blocking warning; running child blocks.
  const warnDb = new DatabaseSync(join(qaState, 'orchestrator.sqlite'));
  warnDb.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run('prompt-version:1', JSON.stringify({
    revision: 1, previousRevision: 0, savedAt: '2026-12-30T00:00:00Z', source: 'panel',
    config: { communication: 'c', scope: 's', delivery: '立即执行 git push origin HEAD ?token=' + 't'.repeat(43), skills: {} },
  }));
  warnDb.close();
  const withWarn = checkLiveHomeCompatibility(home, snap);
  assert.equal(withWarn.status, 'passed');
  assert.equal(withWarn.warnings.length, 1);
  assert.equal(withWarn.warnings[0].orgId, 'qa');
  assert.doesNotMatch(withWarn.warnings[0].message, /t{20}/);

  writeJsonAtomic(join(rootDir, 'processes.json'), {
    instances: [{ instanceId: 'root', phase: 'running' }, { instanceId: 'qa', phase: 'running' }],
  });
  assert.throws(() => checkLiveHomeCompatibility(home, snap), err =>
    err.code === 'LIVE_COMPATIBILITY_FAILED' && err.issues.some(i => i.orgId === 'qa' && i.code === 'startup-prompt'));
  rmSync(join(rootDir, 'processes.json'));
  seedDb(qaState, { communication: 'c', scope: 's', delivery: 'd', skills: {} });

  // Broken root prompt (unguarded git push) blocks compatibility preflight.
  const badDb = new DatabaseSync(join(rootState, 'orchestrator.sqlite'));
  badDb.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run('prompt-version:1', JSON.stringify({
    revision: 1, previousRevision: 0, savedAt: '2026-12-30T00:00:00Z', source: 'panel',
    config: { ...safeCfg, skills: { 'sj-group-intake': '立即执行 git push origin HEAD。' } },
  }));
  badDb.close();
  assert.throws(() => checkLiveHomeCompatibility(home, snap), err => err.code === 'LIVE_COMPATIBILITY_FAILED' && /startup-prompt/.test(err.message));

  // Unrecovered half-WAL DB fails sqlite check without running checkStoredStartupPrompts on it.
  writeFileSync(join(rootState, 'orchestrator.sqlite-wal'), 'partial-wal');
  assert.throws(() => checkLiveHomeCompatibility(home, snap), err =>
    err.code === 'LIVE_COMPATIBILITY_FAILED' &&
    err.issues.some(i => i.orgId === 'root' && i.code === 'sqlite') &&
    !err.issues.some(i => i.code === 'startup-prompt'));
  rmSync(join(rootState, 'orchestrator.sqlite-wal'));

  // Corrupted original-adoption.json blocks cleanly.
  writeFileSync(join(rootState, 'original-adoption.json'), '{not-json');
  assert.throws(() => checkLiveHomeCompatibility(home, snap), err =>
    err.code === 'LIVE_COMPATIBILITY_FAILED' && err.issues.some(i => i.code === 'original-adoption'));
  rmSync(join(rootState, 'original-adoption.json'));

  // Direct checkStoredStartupPrompts rejects symlinked DBs, -journal, and half-WAL sidecars.
  const isolated = join(home, 'direct-db-guards');
  seedDb(isolated, safeCfg);
  writeFileSync(join(isolated, 'orchestrator.sqlite-wal'), 'partial-wal');
  assert.throws(() => checkStoredStartupPrompts(isolated, ['sj-group-intake']), /recovery/);
  rmSync(join(isolated, 'orchestrator.sqlite-wal'));
  writeFileSync(join(isolated, 'orchestrator.sqlite-journal'), 'journal');
  assert.throws(() => checkStoredStartupPrompts(isolated, ['sj-group-intake']), /recovery/);
  rmSync(join(isolated, 'orchestrator.sqlite-journal'));
  const symDir = join(home, 'sym-db');
  mkdirSync(symDir, { recursive: true });
  symlinkSync(join(isolated, 'orchestrator.sqlite'), join(symDir, 'orchestrator.sqlite'));
  assert.throws(() => checkStoredStartupPrompts(symDir, ['sj-group-intake']), /Unexpected organization database/);

  // Invalid node.id is rejected cleanly before constructing instance state path.
  const sysPath = join(rootDir, 'system-config.json');
  const prevCfg = readFileSync(sysPath, 'utf8');
  writeJsonAtomic(sysPath, { nodes: [{ id: '../evil', name: '非法', parent: null, workspace: rootWs }] });
  assert.throws(() => checkLiveHomeCompatibility(home, snap), err =>
    err.code === 'LIVE_COMPATIBILITY_FAILED' && err.issues.some(i => i.code === 'node-id'));
  writeFileSync(sysPath, prevCfg);

  // Restore safe prompt, then remove workspace marker -> blocked by HealthInspector workspace check.
  const okDb = new DatabaseSync(join(rootState, 'orchestrator.sqlite'));
  okDb.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run('prompt-version:1', JSON.stringify({
    revision: 1, previousRevision: 0, savedAt: '2026-12-30T00:00:00Z', source: 'panel', config: safeCfg,
  }));
  okDb.close();
  rmSync(join(rootWs, '.jarvis-workspace-root'));
  assert.throws(() => checkLiveHomeCompatibility(home, snap), err => err.code === 'LIVE_COMPATIBILITY_FAILED' && /workspace/.test(err.message));
});

test('recoverInterruptedUpdate keepCurrentData preserves newer live SQLite records only for paused SELF_UPDATE_NEWER_RECORDS applies', async t => {
  const f = installed(t);
  const plugin = join(f.home, 'profiles/test-profile/node_modules/dsh-superagent');
  const dbPath = join(f.home, 'jarvis-state/main.sqlite');
  mkdirSync(dirname(dbPath), { recursive: true });
  let hdb = new DatabaseSync(dbPath);
  hdb.exec('PRAGMA journal_mode = PERSIST; CREATE TABLE turns (id TEXT PRIMARY KEY); INSERT INTO turns VALUES (\'before\');');
  hdb.close();
  const tx = createTransaction(f.home, f.args);
  const backupId = 'backup-' + tx.id;
  createPrecisionBackup(f.home, backupId, { fromReleaseId: tx.fromReleaseId });
  hdb = new DatabaseSync(dbPath);
  hdb.exec("INSERT INTO turns VALUES ('after');");
  hdb.close();
  rmSync(f.currentLink);
  symlinkSync(f.candidate.snapshotPath, f.currentLink, 'dir');

  const newerTx = { ...tx, workerPid: 99_999_999, phase: 'failed', interruptedPhase: 'releasing', action: 'apply',
    backupId, switchAttempted: true, candidateStartAttempted: true, candidatePid: 99_999_991,
    code: 'SELF_UPDATE_NEWER_RECORDS', result: { code: 'SELF_UPDATE_NEWER_RECORDS', status: 'failed' } };
  writeJsonAtomic(f.transactionFile, newerTx);
  writeJsonAtomic(f.stateFile, { ...readJson(f.stateFile), needsRecovery: true,
    lastResult: { txId: tx.id, action: 'apply', status: 'failed', code: 'SELF_UPDATE_NEWER_RECORDS', needsRecovery: true } });

  // CLI option is strictly limited to `recover`.
  assert.equal(operator(f.home, 'apply', '--release', f.candidate.releaseId, '--keep-current-data', '--json').status, 1);

  // Default recovery (without keepCurrentData) still refuses with SELF_UPDATE_NEWER_RECORDS.
  const rf = { ...f, db: dbPath, tx, backupId, plugin };
  await assert.rejects(recoverInterruptedUpdate(f.home, recoveryChecks(rf)), { code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Rejected when restore-journal.json exists, when code differs, or when tx action is rollback.
  writeJsonAtomic(f.restoreJournalFile, { backupId, status: 'restoring', startedAt: new Date().toISOString() });
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...recoveryChecks(rf), keepCurrentData: true }), { status: 409 });
  rmSync(f.restoreJournalFile);

  writeJsonAtomic(f.transactionFile, { ...newerTx, action: 'rollback' });
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...recoveryChecks(rf), keepCurrentData: true }), { status: 409 });

  writeJsonAtomic(f.transactionFile, { ...newerTx, code: 'OTHER_ERR', result: { code: 'OTHER_ERR', status: 'failed' } });
  writeJsonAtomic(f.stateFile, { ...readJson(f.stateFile), needsRecovery: true,
    lastResult: { txId: tx.id, action: 'apply', status: 'failed', code: 'OTHER_ERR', needsRecovery: true } });
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...recoveryChecks(rf), keepCurrentData: true }), { status: 409 });

  // Restore exact SELF_UPDATE_NEWER_RECORDS failure state and verify keepCurrentData recovers cleanly while keeping live records.
  writeJsonAtomic(f.transactionFile, newerTx);
  writeJsonAtomic(f.stateFile, { ...readJson(f.stateFile), needsRecovery: true,
    lastResult: { txId: tx.id, action: 'apply', status: 'failed', code: 'SELF_UPDATE_NEWER_RECORDS', needsRecovery: true } });
  const deps = recoveryChecks(rf);
  const result = await recoverInterruptedUpdate(f.home, { ...deps, keepCurrentData: true });
  assert.equal(result.status, 'recovered');
  assert.equal(result.activeReleaseId, tx.fromReleaseId);
  assert.equal(result.keptCurrentData, true);
  assert.equal(readSelfUpdateState(f.home).needsRecovery, false);
  for (const link of [plugin, f.currentLink]) assert.equal(realpathSync(link), f.legacy);
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  assert.deepEqual(checkDb.prepare('SELECT id FROM turns ORDER BY id').all().map(r => r.id), ['after', 'before']);
  checkDb.close();
});

test('recoverInterruptedUpdate keepCurrentData preserves WAL sidecars, prints clear CLI summary, stops running owner, and enforces strict preconditions', { timeout: 45_000 }, async t => {
  const { createServer } = await import('node:http');
  const f = installed(t);
  const plugin = join(f.home, 'profiles/test-profile/node_modules/dsh-superagent');
  const dbPath = join(f.home, 'jarvis-state/main.sqlite');
  mkdirSync(dirname(dbPath), { recursive: true });
  let db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE turns (id TEXT PRIMARY KEY); INSERT INTO turns VALUES ('before');");
  db.close();
  const tx = createTransaction(f.home, f.args);
  const backupId = 'backup-' + tx.id;
  createPrecisionBackup(f.home, backupId, { fromReleaseId: tx.fromReleaseId });
  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO turns VALUES ('after');");
  const walBefore = existsSync(dbPath + '-wal');
  db.close();
  assert.equal(walBefore, true);

  rmSync(f.currentLink);
  symlinkSync(f.candidate.snapshotPath, f.currentLink, 'dir');

  const newerTx = { ...tx, workerPid: 99_999_999, phase: 'failed', interruptedPhase: 'releasing', action: 'apply',
    backupId, switchAttempted: true, candidateStartAttempted: true, candidatePid: 99_999_991,
    code: 'SELF_UPDATE_NEWER_RECORDS', result: { txId: tx.id, code: 'SELF_UPDATE_NEWER_RECORDS', status: 'failed' } };
  const newerState = { ...readJson(f.stateFile), needsRecovery: true,
    lastResult: { txId: tx.id, action: 'apply', status: 'failed', code: 'SELF_UPDATE_NEWER_RECORDS', needsRecovery: true } };
  writeJsonAtomic(f.transactionFile, newerTx);
  writeJsonAtomic(f.stateFile, newerState);

  // CLI strictness: --keep-current-data only allowed once on recover.
  for (const args of [
    ['status', '--keep-current-data', '--json'],
    ['rollback', '--keep-current-data', '--json'],
    ['recover', '--keep-current-data', '--keep-current-data', '--json'],
  ]) {
    assert.equal(operator(f.home, ...args).status, 1);
  }

  // Non-boolean keepCurrentData rejects with 400.
  const rf = { ...f, db: dbPath, tx, backupId, plugin };
  const baseChecks = recoveryChecks(rf);
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...baseChecks, keepCurrentData: 'yes' }), { status: 400 });

  // Mismatched state.lastResult.txId with empty tx code rejects cleanly with 409.
  writeJsonAtomic(f.transactionFile, { ...newerTx, code: undefined, result: { status: 'failed' } });
  writeJsonAtomic(f.stateFile, { ...newerState, lastResult: { ...newerState.lastResult, txId: 'other-tx' } });
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...baseChecks, keepCurrentData: true }), { status: 409 });

  // restoredBackupId or recorded recovery.dataRestored: true rejects with 409.
  writeJsonAtomic(f.transactionFile, { ...newerTx, restoredBackupId: backupId });
  writeJsonAtomic(f.stateFile, newerState);
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...baseChecks, keepCurrentData: true }), { status: 409 });

  writeJsonAtomic(f.transactionFile, newerTx);
  writeJsonAtomic(f.stateFile, { ...newerState, recovery: { releaseId: tx.fromReleaseId, txId: tx.id, backupId, dataRestored: true } });
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...baseChecks, keepCurrentData: true }), { status: 409 });

  // Non-undo interruptedPhase ('stopping') rejects with 409.
  writeJsonAtomic(f.transactionFile, { ...newerTx, interruptedPhase: 'stopping' });
  writeJsonAtomic(f.stateFile, newerState);
  await assert.rejects(recoverInterruptedUpdate(f.home, { ...baseChecks, keepCurrentData: true }), { status: 409 });

  // Restore valid tx/state, simulate running owner needing stopService, and verify WAL rows survive recovery.
  writeJsonAtomic(f.transactionFile, newerTx);
  writeJsonAtomic(f.stateFile, newerState);
  writeJsonAtomic(join(f.home, 'runtime.json'), { pid: 88_888_888, startedAt: new Date().toISOString() });
  let stopped = false, stopCalls = 0;
  const recovered = await recoverInterruptedUpdate(f.home, {
    ...recoveryChecks(rf),
    inspectState: async () => stopped
      ? { status: 'stopped', processes: [] }
      : { status: 'running', pid: 88_888_888, processes: [{ pid: 88_888_888 }] },
    stopService: async () => { stopCalls++; stopped = true; rmSync(join(f.home, 'runtime.json'), { force: true }); return { status: 'stopped' }; },
    keepCurrentData: true,
  });
  assert.equal(stopCalls, 1);
  assert.equal(recovered.status, 'recovered');
  assert.equal(recovered.keptCurrentData, true);
  assert.equal(readSelfUpdateState(f.home).needsRecovery, false);
  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = readDb.prepare('SELECT id FROM turns ORDER BY id').all().map(row => row.id);
    assert.deepEqual(rows, ['after', 'before']);
  } finally {
    readDb.close();
  }

  // Real CLI non-JSON output test with lightweight mock DSH HTTP server.
  const cliFixture = installed(t);
  const dshDir = join(cliFixture.home, 'mock-dsh');
  mkdirSync(join(dshDir, 'lib'), { recursive: true });
  writeJsonAtomic(join(dshDir, 'package.json'), { name: 'mock-dsh', type: 'module' });
  const srv = createServer((_, res) => res.end('ok'));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const freePort = srv.address().port;
  await new Promise(resolve => srv.close(resolve));
  writeJsonAtomic(join(cliFixture.home, 'launch.json'), {
    profile: 'test-profile', nodePath: process.execPath, port: freePort, dshPackage: dshDir,
  });
  writeFileSync(join(dshDir, 'lib/bin.js'), [
    "import { existsSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { createServer } from 'node:http';",
    'export function runCli() {',
    '  const home = process.env.DSH_HOME;',
    "  const { port } = JSON.parse(readFileSync(join(home, 'launch.json'), 'utf8'));",
    "  const token = 'A'.repeat(43);",
    '  const server = createServer((req, res) => {',
    "    if (req.url?.startsWith('/?token=')) {",
    "      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-test=ok; Path=/' });",
    '      return res.end();',
    '    }',
    "    if (req.url?.startsWith('/jarvis/api/health')) {",
    "      const rtFile = join(home, 'runtime.json');",
    "      const rt = existsSync(rtFile) ? JSON.parse(readFileSync(rtFile, 'utf8')) : null;",
    "      res.writeHead(200, { 'content-type': 'application/json' });",
    "      return res.end(JSON.stringify({ ok: true, app: 'jarvis', runtime: 'dsh', ready: true, pid: process.pid, startedAt: rt?.startedAt, releaseId: null, verificationState: 'ready', needsRecovery: false }));",
    '    }',
    "    if (req.url?.startsWith('/jarvis/api/system')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ nodes: [], processes: { instances: [] } })); }",
    "    if (req.url?.startsWith('/jarvis/api/state')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ csrf: 'test' })); }",
    "    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });",
    "    res.end('<!doctype html><html><body>ok</body></html>');",
    '  });',
    "  server.listen(port, '127.0.0.1', () => console.log('dsh web: http://127.0.0.1:' + port + '/?token=' + token));",
    "  return new Promise(resolve => process.once('SIGTERM', () => server.close(() => { resolve(); process.exit(0); })));",
    '}',
  ].join('\n'));
  t.after(() => {
    try {
      const rt = join(cliFixture.home, 'runtime.json');
      if (existsSync(rt)) process.kill(readJson(rt).pid, 'SIGTERM');
    } catch {}
  });
  const cliDb = join(cliFixture.home, 'jarvis-state/main.sqlite');
  mkdirSync(dirname(cliDb), { recursive: true });
  const initCliDb = new DatabaseSync(cliDb);
  initCliDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('a');");
  initCliDb.close();
  const cliTx = createTransaction(cliFixture.home, cliFixture.args);
  const cliBackupId = 'backup-' + cliTx.id;
  createPrecisionBackup(cliFixture.home, cliBackupId, { fromReleaseId: cliTx.fromReleaseId });
  const mutCliDb = new DatabaseSync(cliDb);
  mutCliDb.exec("INSERT INTO t VALUES ('b');");
  mutCliDb.close();
  rmSync(cliFixture.currentLink);
  symlinkSync(cliFixture.candidate.snapshotPath, cliFixture.currentLink, 'dir');
  writeJsonAtomic(cliFixture.transactionFile, { ...cliTx, workerPid: 99_999_999, phase: 'failed', interruptedPhase: 'releasing',
    action: 'apply', backupId: cliBackupId, switchAttempted: true, candidateStartAttempted: true, candidatePid: 99_999_991,
    code: 'SELF_UPDATE_NEWER_RECORDS', result: { txId: cliTx.id, code: 'SELF_UPDATE_NEWER_RECORDS', status: 'failed' } });
  writeJsonAtomic(cliFixture.stateFile, { ...readJson(cliFixture.stateFile), needsRecovery: true,
    lastResult: { txId: cliTx.id, action: 'apply', status: 'failed', code: 'SELF_UPDATE_NEWER_RECORDS', needsRecovery: true } });

  const cliOut = spawnSync(process.execPath, [
    fileURLToPath(new URL('../../scripts/self-update-control.mjs', import.meta.url)),
    'recover', '--keep-current-data', '--home', cliFixture.home,
  ], { encoding: 'utf8', timeout: 35_000 });
  assert.ifError(cliOut.error);
  assert.equal(cliOut.status, 0, cliOut.stderr);
  assert.match(cliOut.stdout, /恢复完成/);
  assert.match(cliOut.stdout, /已保留备份后写入的当前数据/);
});
