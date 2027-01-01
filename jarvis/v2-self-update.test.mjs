import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  acquireDependencyLease, dependencyLinkType, pruneDependencyStore, verifyDependencyLease,
} from './dsh/dependency-store.mjs';
import {
  atomicSwitchReleaseLink, computeSnapshotIntegrity, createPrecisionBackup, createTransaction, detectRunningRelease,
  pruneOldReleasesAndBackups, readJson, readSelfUpdateState, recoverInterruptedUpdate, registerStagedRelease,
  resolveSelfUpdatePaths, restorePrecisionBackup, verifyPrecisionBackup, verifySnapshotIntegrity, writeJsonAtomic,
} from './dsh/self-update.mjs';
import { SelfUpdateService } from './dsh/self-update-service.mjs';
import { assembleSnapshot, checkLiveHomeCompatibility } from './dsh/self-update-stage.mjs';
import { runUpdateTransaction, verifyService } from './dsh/self-update-worker.mjs';
import { mutateMatter } from './projects-matters.mjs';
import { Store } from './store.mjs';

function temporary(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sj-update-v2-')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}

function database(file, fn) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
}

function setData(file, value) {
  database(file, db => {
    db.exec('CREATE TABLE IF NOT EXISTS data(value TEXT); DELETE FROM data');
    db.prepare('INSERT INTO data(rowid, value) VALUES(42, ?)').run(value);
  });
}
const data = file => database(file, db => db.prepare('SELECT value FROM data WHERE rowid=42').get().value);

test('the repository release manifest covers the migration command and its complete TypeScript source tree', async t => {
  const source = realpathSync(new URL('../', import.meta.url));
  const snapshot = join(temporary(t), 'candidate');
  const script = 'scripts/migrate-v2-architecture.mjs';
  const pattern = 'src/**/*.ts';
  const pkg = readJson(join(source, 'package.json'));
  assert.ok(pkg.files.includes(script) && pkg.files.includes(pattern));
  const manifest = assembleSnapshot(source, snapshot, { snapshotPath: source }, process.execPath);
  assert.deepEqual(readJson(join(snapshot, 'package.json')).files, pkg.files);
  const expected = globSync(pattern, { cwd: source }).map(path => path.replaceAll('\\', '/')).sort();
  assert.ok(expected.includes('src/index.ts') && expected.includes('src/app/tools/main.ts'));
  assert.deepEqual(manifest.files.filter(path => path.startsWith('src/')), expected);
  assert.ok(manifest.files.includes(script));
  assert.deepEqual(manifest.files, [...new Set(manifest.files)].sort());
  // Derive the digest independently from the manifest and the original
  // bytes. A missing path, added file or changed copy must fail this check.
  const entries = manifest.files.map(path => [path,
    createHash('sha256').update(readFileSync(join(source, path))).digest('hex')]);
  assert.equal(createHash('sha256').update(JSON.stringify(entries)).digest('hex'), manifest.integritySha256);
  assert.ok(verifySnapshotIntegrity(snapshot, manifest.integritySha256));
  const { migrationServices } = await import(pathToFileURL(join(snapshot, script)));
  const services = await migrationServices();
  assert.equal(typeof services.Store, 'function');
  assert.equal(typeof services.Prompts, 'function');
  for (const name of [script, 'scripts/recover-planning-handoff.mjs', 'src/app/prompts.ts']) {
    const file = join(snapshot, name);
    rmSync(file);
    assert.throws(() => verifySnapshotIntegrity(snapshot, manifest.integritySha256), /完整性/);
    writeFileSync(file, 'changed');
    assert.throws(() => verifySnapshotIntegrity(snapshot, manifest.integritySha256), /完整性/);
    writeFileSync(file, readFileSync(join(source, name)));
    assert.ok(verifySnapshotIntegrity(snapshot, manifest.integritySha256));
  }
});

test('snapshot assembly accepts the repository release manifest with isolated dependencies', t => {
  const home = temporary(t), source = join(home, 'source'), snapshot = join(home, 'snapshot');
  const { name, files } = readJson(new URL('../package.json', import.meta.url));
  writeJsonAtomic(join(source, 'package.json'), { name, files });
  mkdirSync(join(source, 'node_modules'));
  // Give each directory and glob one matching file. Use literal manifest paths as-is.
  const samples = new Map([
    ['lib', 'lib/index.js'], ['locale/*.json', 'locale/en.json'], ['prompts', 'prompts/main.md'],
    ['skills', 'skills/example/SKILL.md'], ['src/**/*.ts', 'src/app/main.ts'],
    ['jarvis/dsh', 'jarvis/dsh/index.mjs'], ['jarvis/model-test', 'jarvis/model-test/index.mjs'],
    ['jarvis/process-runtime', 'jarvis/process-runtime/index.mjs'], ['jarvis/operation-logs', 'jarvis/operation-logs/index.mjs'],
    ['jarvis/workspace-hub', 'jarvis/workspace-hub/index.mjs'], ['jarvis/public', 'jarvis/public/index.html'],
  ]);
  const expected = ['package.json'];
  for (const entry of [...files, 'pnpm-lock.yaml']) {
    if (entry.startsWith('!')) continue;
    const path = samples.get(entry) ?? entry;
    assert.match(path, /^(?:[\w-]+\/)*[\w-][\w.-]*$/);
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), path);
    expected.push(path);
  }
  const manifest = assembleSnapshot(source, snapshot, { snapshotPath: source }, process.execPath);
  assert.equal(manifest.dependencyMode, 'shared');
  assert.deepEqual(manifest.files, expected.sort());
  for (const script of ['scripts/migrate-v2-architecture.mjs', 'scripts/recover-planning-handoff.mjs']) {
    assert.ok(manifest.files.includes(script), script);
    assert.equal(readFileSync(join(snapshot, script), 'utf8'), script);
  }
});

test('source expansion limits files to the declared tree and refuses traversal, broader globs and linked directories', t => {
  const home = temporary(t), source = join(home, 'source');
  const pattern = 'src/**/*.ts';
  let n = 0;
  const assemble = files => {
    writeJsonAtomic(join(source, 'package.json'), { name: 'dsh-superagent', files });
    return assembleSnapshot(source, join(home, 'snapshot-' + ++n), { snapshotPath: source }, process.execPath);
  };
  for (const name of ['src/main.ts', 'src/nested/data.json', 'src/nested/deep/module.ts', 'src/omit.ts',
    'src/node_modules/unrelated.ts', 'other/outside.ts', 'scripts/self-update-stage.mjs', 'scripts/self-update-control.mjs']) {
    mkdirSync(dirname(join(source, name)), { recursive: true });
    writeFileSync(join(source, name), name);
  }
  mkdirSync(join(source, 'node_modules'));
  const { files } = assemble([pattern, '!src/omit.ts']);
  assert.deepEqual(files.filter(path => path.startsWith('src/')), ['src/main.ts', 'src/nested/deep/module.ts']);
  for (const name of ['../other', 'src/../other/**/*.ts', 'src\\..\\other\\**\\*.ts',
    'src/**/*', 'scripts/*.mjs', 'scripts/other.mjs', 'scripts/../scripts/migrate-v2-architecture.mjs',
    'scripts/../scripts/recover-planning-handoff.mjs']) {
    assert.throws(() => assemble([name]), /未核对的路径/, name);
  }
  symlinkSync(join(source, 'other'), join(source, 'src/nested/link'), dependencyLinkType());
  assert.throws(() => assemble([pattern]), /链接/);
  const recovery = 'scripts/recover-planning-handoff.mjs';
  assert.throws(() => assemble([recovery, '!' + recovery]), /发布包缺少恢复脚本/);
  mkdirSync(join(source, recovery));
  assert.throws(() => assemble([recovery]), /恢复脚本必须是普通文件/);
  rmSync(join(source, recovery), { recursive: true });
  for (const script of ['scripts/migrate-v2-architecture.mjs', recovery]) {
    symlinkSync(join(source, 'other'), join(source, script), dependencyLinkType());
    assert.throws(() => assemble([script]), /链接/);
  }
});

test('managed staging installs a real frozen local dependency once, keeps the rollback owner and collects only unused entries', t => {
  const home = temporary(t);
  const { rootDir, releasesDir, stateFile } = resolveSelfUpdatePaths(home);
  const source = join(home, 'source');
  const { packageManager } = readJson(new URL('../package.json', import.meta.url));
  writeJsonAtomic(join(source, 'package.json'), { name: 'dsh-superagent', files: ['lib'], packageManager,
    dependencies: { 'local-package': 'file:lib/local-package' } });
  writeJsonAtomic(join(source, 'lib/local-package/package.json'), { name: 'local-package', version: '1.0.0' });
  mkdirSync(join(source, 'scripts'));
  for (const name of ['self-update-stage.mjs', 'self-update-control.mjs']) writeFileSync(join(source, 'scripts', name), 'export {};');
  execFileSync('pnpm', ['install', '--lockfile-only', '--offline'], { cwd: source,
    env: { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH } });
  function stage(releaseId) {
    const snapshotPath = join(releasesDir, releaseId, 'snapshot');
    mkdirSync(dirname(snapshotPath), { recursive: true });
    const lease = assembleSnapshot(source, snapshotPath, null, process.execPath, { rootDir, releaseId });
    const release = { releaseId, snapshotPath, ...lease };
    verifyDependencyLease(rootDir, release);
    writeJsonAtomic(join(dirname(snapshotPath), 'release-manifest.json'), release);
    return release;
  }
  const one = stage('one'), two = stage('two'), three = stage('three');
  assert.deepEqual([one.dependencyMode, two.dependencyMode, three.dependencyMode], ['installed', 'shared', 'shared']);
  const cache = join(rootDir, 'dependencies', one.dependencyKey, 'node_modules');
  for (const release of [one, two, three]) {
    assert.equal(realpathSync(join(release.snapshotPath, 'node_modules')), cache);
    assert.equal(readJson(join(cache, 'local-package/package.json')).version, '1.0.0');
    assert.equal(release.dependencyIdentity.nodeAbi, process.versions.modules);
  }
  assert.equal(three.referenceCount, 3);
  const count = () => database(join(rootDir, 'dependencies/leases.sqlite'), db =>
    db.prepare('SELECT referenceCount FROM dependencies WHERE key=?').get(one.dependencyKey)?.referenceCount);
  writeJsonAtomic(stateFile, { current: three, previous: two, staged: [] });
  pruneOldReleasesAndBackups(home, { keepReleases: 0 });
  assert.equal(existsSync(one.snapshotPath), false);
  assert.equal(count(), 2);
  verifyDependencyLease(rootDir, two);
  verifyDependencyLease(rootDir, three);
  writeJsonAtomic(stateFile, { staged: [] });
  pruneOldReleasesAndBackups(home, { keepReleases: 0 });
  assert.equal(count(), undefined);
  assert.equal(existsSync(cache), false);
});

test('dependency leases are idempotent, bind all five inputs, reject damaged or redirected contents and preserve live links', t => {
  const { rootDir, releasesDir } = resolveSelfUpdatePaths(temporary(t));
  const create = (releaseId, runtime = {}, lock = 'a') => {
    const snapshotPath = join(releasesDir, releaseId, 'snapshot');
    writeJsonAtomic(join(snapshotPath, 'package.json'), { name: 'test', packageManager: 'pnpm@11.7.0' });
    writeFileSync(join(snapshotPath, 'pnpm-lock.yaml'), lock);
    const lease = acquireDependencyLease({ rootDir, releaseId, runtime, install: entry => {
      mkdirSync(join(entry, 'node_modules'));
      writeFileSync(join(entry, 'node_modules/durable'), 'verified');
    } });
    return { releaseId, snapshotPath, ...lease };
  };
  const original = create('one');
  assert.equal(create('one').referenceCount, 1);
  const variants = [create('lock', {}, 'b'), ...['platform', 'arch', 'nodeAbi', 'packageManager']
    .map(field => create(field, { [field]: 'changed' }))];
  assert.equal(new Set([original, ...variants].map(item => item.dependencyKey)).size, 6);
  for (const variant of variants.slice(1)) assert.throws(() => verifyDependencyLease(rootDir, variant), /共享依赖/);
  assert.equal(dependencyLinkType('win32'), 'junction');
  assert.equal(dependencyLinkType('darwin'), 'dir');
  assert.equal(dependencyLinkType('linux'), 'dir');
  const link = join(original.snapshotPath, 'node_modules');
  const modules = realpathSync(link);
  database(join(rootDir, 'dependencies/leases.sqlite'), db => db.prepare('DELETE FROM dependencyLeases WHERE releaseId=?').run('one'));
  pruneDependencyStore(rootDir);
  assert.ok(existsSync(modules));
  assert.throws(() => verifyDependencyLease(rootDir, original), /共享依赖/);
  assert.equal(create('one').referenceCount, 1);
  writeFileSync(join(modules, 'durable'), 'changed');
  assert.throws(() => verifyDependencyLease(rootDir, original), /共享依赖/);
  assert.throws(() => create('later'), /共享依赖/);
  rmSync(link);
  symlinkSync(join(variants[0].snapshotPath, 'node_modules'), link, dependencyLinkType());
  assert.throws(() => verifyDependencyLease(rootDir, original), /共享依赖/);
});

function profile(home, hub = join(home, 'hub')) {
  const stateDir = join(home, 'jarvis-state');
  const paths = resolveSelfUpdatePaths(home);
  writeJsonAtomic(join(home, 'launch.json'), { profile: 'jarvis', port: 41827, nodePath: process.execPath,
    dshPackage: join(home, 'dsh') });
  writeJsonAtomic(join(home, 'profiles/jarvis/cordis.patch.yml'), [{ id: 'jarvis', config: { stateDir, dataRoot: hub } }]);
  const state = join(stateDir, 'jarvis-dsh.sqlite'), file = join(hub, 'hub.sqlite');
  const processes = join(stateDir, 'superjarvis/processes.json');
  setData(state, 'original messages');
  setData(file, 'original hub');
  return { state, file, paths, processes };
}

test('cold SQLite backup folds committed WAL rows into hub.sqlite and checks every database before restore', t => {
  const home = temporary(t);
  const { file, state, paths } = profile(home);
  const pending = database(file, db => {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE data SET value='committed WAL'");
    return ['', '-shm', '-wal'].map(suffix => [suffix, readFileSync(file + suffix)]);
  });
  for (const [suffix, bytes] of pending) writeFileSync(file + suffix, bytes);
  const saved = createPrecisionBackup(home, 'cold');
  assert.deepEqual(saved.workspaceHub, { path: 'hub/hub.sqlite', present: true, method: 'sqlite-backup' });
  assert.deepEqual(saved.files.filter(row => row.path.startsWith('hub/')).map(row => row.path), ['hub/hub.sqlite']);
  for (const [suffix, bytes] of pending) assert.deepEqual(readFileSync(file + suffix), bytes);
  verifyPrecisionBackup(home, 'cold');
  setData(file, 'changed hub');
  setData(state, 'changed state');
  restorePrecisionBackup(home, 'cold');
  assert.equal(data(file), 'committed WAL');
  assert.equal(data(state), 'original messages');
  const dir = join(paths.backupsDir, 'cold');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  // Even a checksum-consistent but damaged database must fail quick_check.
  const row = saved.files.find(item => item.path === saved.workspaceHub.path);
  const corrupt = Buffer.alloc(row.size, 0x61);
  writeFileSync(join(dir, row.path), corrupt);
  row.sha256 = digest(corrupt);
  const manifest = join(dir, 'backup-manifest.json');
  writeJsonAtomic(manifest, saved);
  writeFileSync(join(dir, 'backup-manifest.sha256'), digest(readFileSync(manifest)));
  setData(state, 'newer state');
  assert.throws(() => verifyPrecisionBackup(home, 'cold'), /数据库检查失败.*hub.sqlite/);
  assert.throws(() => restorePrecisionBackup(home, 'cold'), /数据库检查失败/);
  assert.equal(data(state), 'newer state');
});

test('a separate configured database is the only external target and a second profile prevents replacement', t => {
  const dir = temporary(t), home = join(dir, 'home');
  const { state, file } = profile(home, join(dir, 'separate'));
  const unrelated = join(dir, 'separate/elsewhere.sqlite');
  setData(unrelated, 'unrelated');
  const saved = createPrecisionBackup(home, 'cold');
  assert.deepEqual(saved.files.filter(row => row.path.startsWith('@external/')).map(row => row.path), ['@external/hub/hub.sqlite']);
  verifyPrecisionBackup(home, 'cold');
  setData(file, 'new hub');
  restorePrecisionBackup(home, 'cold');
  assert.equal(data(file), 'original hub');
  assert.equal(data(unrelated), 'unrelated');
  setData(state, 'new state');
  database(file, db => db.exec("CREATE TABLE workspace_owners(profile TEXT); INSERT INTO workspace_owners VALUES('someone else')"));
  assert.throws(() => restorePrecisionBackup(home, 'cold'), /其他工作区/);
  assert.equal(data(state), 'new state');
  assert.equal(existsSync(resolveSelfUpdatePaths(home).restoreJournalFile), false);
});

function child(instanceId, state = 'ready') {
  return { instanceId, phase: 'running', startup: { state } };
}

test('a rollback checks committed operations in the live WAL without modifying either database or their sidecars', t => {
  const home = temporary(t), { state, file, paths } = profile(home);
  database(file, db => db.exec(`
    CREATE TABLE external_operations(operationId TEXT PRIMARY KEY, idempotencyKey TEXT, kind TEXT, state TEXT);
    INSERT INTO external_operations VALUES('one','key','gh_pr_create','submitted');
  `));
  createPrecisionBackup(home, 'previous');
  setData(state, 'after upgrade');
  const wal = database(file, db => {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      UPDATE external_operations SET state='observed' WHERE operationId='one';
    `);
    return ['', '-wal', '-shm'].map(suffix => [file + suffix, readFileSync(file + suffix)]);
  });
  for (const [path, bytes] of wal) writeFileSync(path, bytes);
  assert.throws(() => restorePrecisionBackup(home, 'previous'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
  assert.equal(existsSync(paths.restoreJournalFile), false);
  for (const [path, bytes] of wal) assert.deepEqual(readFileSync(path), bytes);
  assert.equal(data(state), 'after upgrade');
  assert.equal(database(file, db => db.prepare('SELECT state FROM external_operations').get().state), 'observed');
  verifyPrecisionBackup(home, 'previous');
});

for (const [name, table, definition, insert, change] of [
  ['jarvis-dsh.sqlite', 'turns', 'seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, value TEXT',
    "(1,'m1','pending')", "UPDATE turns SET value='completed'"],
  ['jarvis.sqlite', 'turns', 'seq INTEGER PRIMARY KEY, id TEXT UNIQUE, value TEXT',
    "(1,'m1','first')", "INSERT INTO turns VALUES(2,'m2','new question')"],
  ['organization-gateway.sqlite', 'conversations', 'id TEXT PRIMARY KEY, cursor INTEGER NOT NULL',
    "('c1',1)", "UPDATE conversations SET cursor=2"],
  ['jarvis.sqlite', 'release_approvals', 'id TEXT PRIMARY KEY, decision TEXT',
    "('r1','approved')", "UPDATE release_approvals SET decision='revoked'"],
  ['departments/alpha/custom.sqlite', 'release_approvals', 'id TEXT PRIMARY KEY, decision TEXT',
    "('r1','approved')", "INSERT INTO release_approvals VALUES('r2','declined')"],
  ['jarvis-dsh.sqlite', 'matter_authorizations', 'message_id TEXT PRIMARY KEY, message_digest TEXT, matter_id TEXT, created_at TEXT, scope_hash TEXT',
    "('m1','digest','work','today','original')", "UPDATE matter_authorizations SET scope_hash='revised'"],
]) {
  test('a changed ' + table + ' record in ' + name + ' prevents the entire rollback', t => {
    const home = temporary(t), { state, file, paths } = profile(home);
    const daily = join(dirname(state), name);
    database(daily, db => db.exec(`CREATE TABLE ${table}(${definition}); INSERT INTO ${table} VALUES${insert}`));
    createPrecisionBackup(home, 'previous');
    database(daily, db => db.exec(change));
    setData(file, 'keep live hub');
    const before = readFileSync(daily);
    assert.throws(() => restorePrecisionBackup(home, 'previous'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
    assert.equal(existsSync(paths.restoreJournalFile), false);
    assert.deepEqual(readFileSync(daily), before);
    assert.equal(data(file), 'keep live hub');
  });
}

for (const [table, definition, rows, deletion] of [
  ['turns', 'seq INTEGER PRIMARY KEY, id TEXT UNIQUE, value TEXT', "(1,'a','first'),(2,'b','second')", 'WHERE seq=1'],
  ['external_operations', 'operationId TEXT PRIMARY KEY, kind TEXT, state TEXT',
    "('first','git_push','observed'),('second','prod_deploy','submitted')", "WHERE operationId='second'"],
  ['conversations', 'id TEXT PRIMARY KEY, cursor INTEGER', "('c1',1)", ''],
  ['matter_authorizations', 'message_id TEXT PRIMARY KEY, matter_id TEXT', "('a','m'),('b','m')", "WHERE message_id='a'"],
  ['autonomy_grants', 'grant_id TEXT PRIMARY KEY, revoked INTEGER', "('a',0)", ''],
  ['autonomy_charges', 'command_id TEXT PRIMARY KEY, grant_id TEXT', "('a','g'),('b','g')", "WHERE command_id='b'"],
  ['session_switches', 'id TEXT PRIMARY KEY, phase TEXT', "('s','done')", ''],
  ['work_control_outbox', 'request_id TEXT PRIMARY KEY, state TEXT', "('c','pending')", ''],
]) {
  test('rollback refuses deleted ' + table + ' rows even when no replacement was inserted', t => {
    const home = temporary(t), { state, file, paths } = profile(home);
    const [target, other] = table === 'external_operations' ? [file, state] : [state, file];
    database(target, db => db.exec(`CREATE TABLE ${table}(${definition}); INSERT INTO ${table} VALUES${rows}`));
    createPrecisionBackup(home, 'previous');
    database(target, db => db.exec(`DELETE FROM ${table} ${deletion}`));
    const contents = readFileSync(target);
    setData(other, 'keep current');
    assert.throws(() => restorePrecisionBackup(home, 'previous'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
    assert.equal(existsSync(paths.restoreJournalFile), false);
    assert.deepEqual(readFileSync(target), contents);
    assert.equal(data(other), 'keep current');
  });
}

test('a deleted history table or removed database cannot be repopulated from the backup', t => {
  const home = temporary(t), { state } = profile(home);
  const file = join(dirname(state), 'jarvis.sqlite');
  database(file, db => db.exec("CREATE TABLE turns(id); INSERT INTO turns VALUES('removed')"));
  createPrecisionBackup(home, 'previous');
  database(file, db => db.exec('DROP TABLE turns'));
  assert.throws(() => restorePrecisionBackup(home, 'previous'), { code: 'SELF_UPDATE_NEWER_RECORDS' });
  rmSync(file);
  assert.throws(() => restorePrecisionBackup(home, 'previous'), { code: 'SELF_UPDATE_NEWER_RECORDS' });
  assert.equal(existsSync(file), false);
});

test('a null schema addition and unrelated changes allow a verified restore of unchanged protected rows', t => {
  const home = temporary(t), { file } = profile(home);
  database(file, db => db.exec(`
    CREATE TABLE external_operations(operationId TEXT PRIMARY KEY, idempotencyKey TEXT, kind TEXT, issuedAt INTEGER);
    INSERT INTO external_operations VALUES('one','key','git_push',9007199254740993);
  `));
  createPrecisionBackup(home, 'previous');
  database(file, db => db.exec('ALTER TABLE external_operations ADD COLUMN sendingUntil INTEGER'));
  setData(file, 'changed settings');
  restorePrecisionBackup(home, 'previous');
  assert.equal(data(file), 'original hub');
  assert.equal(database(file, db => db.prepare('SELECT CAST(issuedAt AS TEXT) AS ts FROM external_operations').get().ts),
    '9007199254740993');
});

test('an interrupted restore tolerates an exact intermediate main file, never a detached WAL or a later write', t => {
  const home = temporary(t), { state, paths } = profile(home);
  const group = database(state, db => {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE turns(seq INTEGER PRIMARY KEY, id TEXT UNIQUE, value TEXT);
      INSERT INTO turns VALUES(1,'m1','pending');
      PRAGMA wal_checkpoint(TRUNCATE);
      UPDATE turns SET value='completed';
    `);
    return ['', '-wal', '-shm'].map(suffix => [suffix, readFileSync(state + suffix)]);
  });
  for (const [suffix, bytes] of group) writeFileSync(state + suffix, bytes);
  createPrecisionBackup(home, 'previous');
  rmSync(state);
  assert.throws(() => restorePrecisionBackup(home, 'previous'), /无法核对新记录/);
  assert.deepEqual(readFileSync(state + '-wal'), group[1][1]);
  // The main file has already been renamed, its WAL has not.
  for (const suffix of ['-wal', '-shm']) rmSync(state + suffix);
  writeFileSync(state, group[0][1]);
  const journal = { status: 'restoring', backupId: 'previous' };
  writeJsonAtomic(paths.restoreJournalFile, journal);
  restorePrecisionBackup(home, 'previous');
  assert.equal(existsSync(paths.restoreJournalFile), false);
  database(state, db => {
    assert.equal(db.prepare('SELECT value FROM turns').get().value, 'completed');
    db.exec("INSERT INTO turns VALUES(2,'m2','later')");
  });
  writeJsonAtomic(paths.restoreJournalFile, journal);
  assert.throws(() => restorePrecisionBackup(home, 'previous'), { code: 'SELF_UPDATE_NEWER_RECORDS' });
  assert.equal(database(state, db => db.prepare('SELECT value FROM turns WHERE seq=2').get().value), 'later');
  assert.deepEqual(readJson(paths.restoreJournalFile), journal);
});

test('an incomplete SQLite header in a custom store blocks recovery before touching other data', t => {
  const home = temporary(t), { state, file, paths } = profile(home);
  const custom = join(dirname(state), 'custom.sqlite');
  database(custom, db => db.exec("CREATE TABLE turns(id TEXT PRIMARY KEY, value TEXT); INSERT INTO turns VALUES('1','first')"));
  createPrecisionBackup(home, 'previous');
  setData(file, 'keep current');
  const bytes = readFileSync(custom);
  for (const size of [0, 10, 500]) {
    writeFileSync(custom, bytes.subarray(0, size));
    assert.throws(() => restorePrecisionBackup(home, 'previous'), /无法核对新记录/);
    assert.equal(existsSync(paths.restoreJournalFile), false);
    assert.equal(data(file), 'keep current');
    assert.deepEqual(readFileSync(custom), bytes.subarray(0, size));
  }
});

function updateFixture(t) {
  const home = temporary(t), { state, file, paths } = profile(home);
  const original = join(home, 'legacy'), snapshotPath = join(paths.releasesDir, 'candidate/snapshot');
  for (const dir of [original, snapshotPath]) writeJsonAtomic(join(dir, 'package.json'), { name: 'dsh-superagent' });
  atomicSwitchReleaseLink(home, original);
  const fromReleaseId = detectRunningRelease(home).releaseId;
  const manifest = { releaseId: 'candidate', stagedFromReleaseId: fromReleaseId,
    snapshotPath, integritySha256: computeSnapshotIntegrity(snapshotPath) };
  writeJsonAtomic(join(dirname(snapshotPath), 'release-manifest.json'), manifest);
  registerStagedRelease(home, manifest);
  const runtime = join(home, 'runtime.json');
  let pid = 100, alive = true;
  writeJsonAtomic(runtime, { pid });
  const ops = {
    nodePath: process.execPath, minSoakMs: 0, pollMs: 1, verifyTimeoutMs: 1000,
    isPidAlive: id => alive && id === pid,
    inspectState: async () => ({ status: alive ? 'running' : 'stopped', pid }),
    stopService: async () => { alive = false; rmSync(runtime); return { status: 'stopped' }; },
    startService: async (_, { onSpawn }) => {
      alive = true;
      onSpawn({ pid: ++pid, kill() { alive = false; rmSync(runtime, { force: true }); } });
      writeJsonAtomic(runtime, { pid });
      return { status: 'started', pid };
    },
    fetchImpl: async url => url.endsWith('api/health')
      ? Response.json({ ready: true, pid, releaseId: detectRunningRelease(home).releaseId })
      : new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
  };
  const run = (options, overrides) => {
    const tx = createTransaction(home, { mode: 'immediate', ...options });
    return runUpdateTransaction(home, tx.id, { ...ops, ...overrides });
  };
  const apply = overrides => run({ fromReleaseId, targetReleaseId: 'candidate' }, overrides);
  const rollback = (restoreBackup, overrides) => run({ action: 'rollback', restoreBackup }, overrides);
  return { home, state, file, paths, original, snapshotPath, ops, apply, rollback };
}

async function pausedApply(t, { legacy = false, configured = false } = {}) {
  const f = updateFixture(t);
  if (configured) {
    const patch = join(f.home, 'profiles/jarvis/cordis.patch.yml');
    const entries = readJson(patch);
    const rootDir = join(f.home, 'custom-organizations');
    entries[0].config.systemManagement = { rootDir };
    writeJsonAtomic(patch, entries);
    writeJsonAtomic(join(rootDir, 'system-config.json'), { nodes: [] });
  }
  if (!legacy) assert.equal((await f.apply()).phase, 'completed');
  const { home, paths } = f;
  const fromReleaseId = detectRunningRelease(home).releaseId;
  const stage = releaseId => {
    const snapshotPath = join(paths.releasesDir, releaseId, 'snapshot');
    writeJsonAtomic(join(snapshotPath, 'package.json'), { name: releaseId, packageManager: 'pnpm@11.7.0' });
    writeFileSync(join(snapshotPath, 'pnpm-lock.yaml'), 'lock');
    const lease = acquireDependencyLease({ rootDir: paths.rootDir, releaseId, install: entry => {
      mkdirSync(join(entry, 'node_modules'));
      writeFileSync(join(entry, 'node_modules/durable'), 'verified');
    } });
    const manifest = { releaseId, snapshotPath, ...lease, stagedFromReleaseId: fromReleaseId,
      integritySha256: computeSnapshotIntegrity(snapshotPath), requiresUpdaterBootstrap: false,
      checks: { typecheck: true, build: true, plainLanguage: true, packageHealth: true, smoke: true,
        runningUpdater: legacy ? 'skipped' : true, liveCompatibility: true, chrome: 'passed' } };
    writeJsonAtomic(join(dirname(snapshotPath), 'release-manifest.json'), manifest);
    return registerStagedRelease(home, manifest);
  };
  stage('broken');
  const tx = createTransaction(home, { mode: 'immediate', targetReleaseId: 'broken' });
  const backupId = 'original-' + tx.id;
  createPrecisionBackup(home, backupId, { fromReleaseId, isPidAlive: () => false });
  setData(f.file, 'newer records');
  const result = { txId: tx.id, status: 'failed', code: 'SELF_UPDATE_NEWER_RECORDS', needsRecovery: true };
  const failed = { ...tx, backupId, phase: 'failed', interruptedPhase: 'rolling_back', candidateStartAttempted: true, result };
  writeJsonAtomic(paths.transactionFile, failed);
  writeJsonAtomic(paths.stateFile, { ...readJson(paths.stateFile), needsRecovery: true,
    lastResult: { action: 'recover', status: 'failed', needsRecovery: true } });
  const repair = stage('repair');
  const recover = overrides => recoverInterruptedUpdate(home, { ...f.ops, keepCurrentData: true, repairReleaseId: 'repair', ...overrides });
  return { ...f, tx: failed, repair, recover, links: [paths.currentLink, join(home, 'profiles/jarvis/node_modules/dsh-superagent')] };
}

test('recover --repair-release requires --keep-current-data and only accepts the option once on recover', t => {
  const home = temporary(t);
  const cli = (...args) => spawnSync(process.execPath, ['scripts/self-update-control.mjs', ...args, '--home', home, '--json'],
    { encoding: 'utf8' });
  const flag = ['--repair-release', 'repair'];
  assert.match(JSON.parse(cli('recover', ...flag).stderr).error, /--keep-current-data/);
  for (const args of [['status'], ['apply', '--release', 'repair'], ['rollback'], ['recover', '--keep-current-data', ...flag]]) {
    const result = cli(...args, ...flag);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stderr).error, /--repair-release/);
  }
  assert.equal(JSON.parse(cli('recover', '--keep-current-data', '--repair-release', '../outside').stderr).status, 400);
  const missing = cli('recover', '--keep-current-data', ...flag);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.equal(JSON.parse(missing.stderr).status, 409);
  const status = cli('status');
  assert.equal(status.status, 0);
  assert.equal(status.stderr, '');
  assert.equal(JSON.parse(status.stdout).available, true);
});

test('repair CLI emits one JSON error even after a SQLite backup worker runs', async t => {
  const f = await pausedApply(t);
  rmSync(join(f.home, 'runtime.json'));
  // Exercise the real CLI, locks, backup and link switching. Replace just
  // the platform launcher so this process never opens a service port.
  const launcher = `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const source = next(url, context);
      if (url.endsWith('/macos-control.mjs')) source.source += \`
        inspectState = () => ({ status: 'stopped' });
        resolveNode24Executable = () => process.execPath;
        startService = async () => {
          await new Promise(resolve => setImmediate(resolve));
          throw new Error('启动检查失败 token=hidden');
        };
      \`;
      return source;
    } });
  `;
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(launcher),
    'scripts/self-update-control.mjs', 'recover', '--home', f.home, '--keep-current-data',
    '--repair-release', 'repair', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  const { error } = JSON.parse(result.stderr);
  assert.match(error, /启动检查失败/);
  assert.doesNotMatch(error, /hidden/);
  assert.ok(readJson(f.paths.stateFile).recovery.repairBackupId);
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
});

test('repair rejects invalid options, unrelated interruptions, and any restore already in progress', async t => {
  const f = await pausedApply(t);
  const { tx, paths } = f;
  const state = readJson(paths.stateFile);
  for (const repairReleaseId of [null, true, 1, '', '../bad', ['repair']]) {
    await assert.rejects(f.recover({ repairReleaseId }), { status: 400 });
  }
  for (const keepCurrentData of [false, 'true', 1]) {
    await assert.rejects(f.recover({ keepCurrentData }), { status: 400 });
  }
  for (const change of [
    { phase: 'completed' }, { action: 'rollback' }, { interruptedPhase: 'stopping' },
    { result: { ...tx.result, code: 'OTHER' } }, { result: { ...tx.result, txId: 'other-tx' } },
    { restoredBackupId: tx.backupId },
  ]) {
    writeJsonAtomic(paths.transactionFile, { ...tx, ...change });
    await assert.rejects(f.recover(), { status: 409 });
  }
  writeJsonAtomic(paths.transactionFile, tx);
  writeJsonAtomic(paths.stateFile, { ...state, recovery: { releaseId: tx.fromReleaseId, txId: tx.id,
    backupId: tx.backupId, dataRestored: true } });
  await assert.rejects(f.recover(), { status: 409 });
  writeJsonAtomic(paths.stateFile, state);
  const journal = { status: 'restoring', backupId: tx.backupId };
  writeJsonAtomic(paths.restoreJournalFile, journal);
  await assert.rejects(f.recover(), { status: 409 });
  assert.deepEqual(readJson(paths.restoreJournalFile), journal);
  assert.equal(data(f.file), 'newer records');
  assert.equal(f.ops.isPidAlive(101), true);
});

test('repair checks the staged baseline, all required checks, snapshot and dependency lease before stopping', async t => {
  const f = await pausedApply(t);
  const { paths, repair } = f;
  const state = readJson(paths.stateFile);
  await assert.rejects(f.recover({ repairReleaseId: 'broken' }), { status: 404 }); // manifest exists but is no longer staged
  for (const change of [
    { isLegacyBaseline: true }, { stagedFromReleaseId: 'other' }, { stagedFromReleaseId: undefined },
    { staging: true }, ...Object.keys(repair.checks).map(key => ({ checks: { ...repair.checks, [key]: 'skipped' } })),
  ]) {
    writeJsonAtomic(paths.stateFile, { ...state, staged: [{ ...repair, ...change }] });
    await assert.rejects(f.recover(), { status: 409 }, JSON.stringify(change));
  }
  writeJsonAtomic(paths.stateFile, { ...state, staged: [{ ...state.current, stagedFromReleaseId: 'candidate', checks: repair.checks }] });
  await assert.rejects(f.recover({ repairReleaseId: 'candidate' }), { status: 409 });
  writeJsonAtomic(paths.stateFile, state);
  const extra = join(repair.snapshotPath, 'changed');
  writeFileSync(extra, 'tampered');
  await assert.rejects(f.recover(), /完整性/);
  rmSync(extra);
  const manifest = join(dirname(repair.snapshotPath), 'release-manifest.json');
  writeJsonAtomic(manifest, { ...repair, integritySha256: '0'.repeat(64) });
  await assert.rejects(f.recover(), /清单/);
  writeJsonAtomic(manifest, repair);
  database(join(paths.rootDir, 'dependencies/leases.sqlite'), db =>
    db.prepare('DELETE FROM dependencyLeases WHERE releaseId=?').run('repair'));
  await assert.rejects(f.recover(), /共享依赖/);
  assert.equal(f.ops.isPidAlive(101), true);
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
});

function setRepairCompatibility({ paths, repair }, liveCompatibility) {
  const staged = { ...repair, checks: { ...repair.checks, liveCompatibility } };
  writeJsonAtomic(join(dirname(repair.snapshotPath), 'release-manifest.json'), staged);
  writeJsonAtomic(paths.stateFile, { ...readJson(paths.stateFile), staged: [staged] });
}

for (const configured of [false, true]) {
  test('repair requires a valid compatibility result ' + (configured ? 'with' : 'without') + ' system-config.json', async t => {
    const f = await pausedApply(t, { configured });
    for (const value of [false, 'failed', undefined, null, 'true', ...(configured ? ['skipped'] : [])]) {
      setRepairCompatibility(f, value);
      await assert.rejects(f.recover(), { status: 409, message: /尚未通过全部检查/ }, String(value));
      assert.equal(f.ops.isPidAlive(101), true);
      for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
    }
    const result = configured ? true : checkLiveHomeCompatibility(f.home, f.repair.snapshotPath).status;
    if (!configured) assert.equal(result, 'skipped');
    setRepairCompatibility(f, result);
    assert.equal((await f.recover()).activeReleaseId, f.repair.releaseId);
    assert.equal(data(f.file), 'newer records');
  });
}

test('repair rechecks skipped compatibility if an organization config appears before switching', async t => {
  const f = await pausedApply(t);
  setRepairCompatibility(f, 'skipped');
  const config = join(dirname(f.state), 'superjarvis/system-config.json');
  await assert.rejects(f.recover({
    createPrecisionBackup(...args) {
      const saved = createPrecisionBackup(...args);
      writeJsonAtomic(config, { nodes: [{ id: 'root' }] });
      return saved;
    },
  }), { status: 409, message: /尚未通过全部检查/ });
  assert.equal(existsSync(config), true);
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
  assert.equal(data(f.file), 'newer records');
});

test('repair checks must agree with the whole manifest and reject invalid browser and updater results', async t => {
  const f = await pausedApply(t);
  const { paths, repair } = f;
  const state = readJson(paths.stateFile);
  const manifest = join(dirname(repair.snapshotPath), 'release-manifest.json');
  for (const change of [
    { chrome: false }, { chrome: 'failed' }, { chrome: undefined },
    { runningUpdater: false }, { runningUpdater: 'skipped' },
  ]) {
    const invalid = { ...repair, checks: { ...repair.checks, ...change } };
    writeJsonAtomic(paths.stateFile, { ...state, staged: [invalid] });
    writeJsonAtomic(manifest, invalid);
    await assert.rejects(f.recover(), { status: 409 }, JSON.stringify(change));
  }
  writeJsonAtomic(paths.stateFile, state);
  for (const change of [{ chrome: 'skipped' }, { liveCompatibility: undefined }, { extra: true }]) {
    writeJsonAtomic(manifest, { ...repair, checks: { ...repair.checks, ...change } });
    await assert.rejects(f.recover(), /清单/, JSON.stringify(change));
  }
  assert.equal(f.ops.isPidAlive(101), true);
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
});

test('repair accepts a skipped updater check only on a legacy installation without that updater', async t => {
  const f = await pausedApply(t, { legacy: true });
  const repair = { ...f.repair, checks: { ...f.repair.checks, chrome: 'unavailable' } };
  writeJsonAtomic(join(dirname(repair.snapshotPath), 'release-manifest.json'), repair);
  writeJsonAtomic(f.paths.stateFile, { ...readJson(f.paths.stateFile), staged: [repair] });
  const result = await f.recover();
  assert.equal(result.activeReleaseId, repair.releaseId);
  assert.equal(result.restoredReleaseId, f.tx.fromReleaseId);
  assert.equal(readJson(f.paths.stateFile).previous.isLegacyBaseline, true);
  assert.equal(data(f.file), 'newer records');
});

test('a repair cannot drop its registered dependencies and fall back to pre-store checks', async t => {
  const f = await pausedApply(t);
  const { paths, repair } = f;
  const stripped = { ...repair, dependencyKey: undefined, dependencyDigest: undefined, dependencyIdentity: undefined };
  rmSync(join(repair.snapshotPath, 'node_modules'));
  writeJsonAtomic(join(dirname(repair.snapshotPath), 'release-manifest.json'), stripped);
  writeJsonAtomic(paths.stateFile, { ...readJson(paths.stateFile), staged: [stripped] });
  await assert.rejects(f.recover(), /依赖/);
  assert.equal(f.ops.isPidAlive(101), true);
});

test('repair checks the complete dependency identity against the manifest and lease before stopping', async t => {
  const f = await pausedApply(t);
  const { paths, repair } = f;
  const state = readJson(paths.stateFile);
  const manifest = join(dirname(repair.snapshotPath), 'release-manifest.json');
  const identity = repair.dependencyIdentity;
  for (const invalid of [undefined, null, { ...identity, nodeAbi: 'wrong' }, { ...identity, nodeAbi: undefined },
    { ...identity, lockHash: '0'.repeat(64) }]) {
    for (const [disk, staged] of [[invalid, identity], [identity, invalid], [invalid, invalid]]) {
      writeJsonAtomic(manifest, { ...repair, dependencyIdentity: disk });
      writeJsonAtomic(paths.stateFile, { ...state, staged: [{ ...repair, dependencyIdentity: staged }] });
      await assert.rejects(f.recover(), { status: 409 });
      assert.equal(f.ops.isPidAlive(101), true);
      for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
    }
  }
});

test('a failed repair preserves the interruption code when only the original result recorded it', async t => {
  const f = await pausedApply(t);
  const { paths, tx } = f;
  const original = { ...tx, result: { ...tx.result, code: undefined } };
  writeJsonAtomic(paths.transactionFile, original);
  writeJsonAtomic(paths.stateFile, { ...readJson(paths.stateFile), lastResult: tx.result });
  await assert.rejects(f.recover({ startService() { throw new Error('startup interrupted'); } }), /startup interrupted/);
  const failed = readJson(paths.stateFile);
  assert.equal(failed.needsRecovery, true);
  writeJsonAtomic(paths.stateFile, { ...failed, recovery: { ...failed.recovery, txId: 'unrelated' } });
  await assert.rejects(f.recover(), { status: 409 });
  writeJsonAtomic(paths.stateFile, failed);
  assert.equal((await f.recover()).activeReleaseId, 'repair');
});

test('recovery boots the staged repair, keeps the original evidence and can restore the fresh backup on rollback', async t => {
  const f = await pausedApply(t);
  const { home, paths, tx, repair } = f;
  const handovers = [];
  const result = await f.recover({
    atomicSwitchReleaseLink(home, target, options) {
      assert.equal(readJson(join(home, 'runtime.json')), null);
      const { repairBackupId } = readJson(paths.stateFile).recovery;
      assert.notEqual(repairBackupId, tx.backupId);
      assert.equal(verifyPrecisionBackup(home, repairBackupId).fromReleaseId, 'candidate');
      return atomicSwitchReleaseLink(home, target, options);
    },
    fetchImpl: async url => {
      if (url.endsWith('api/health')) handovers.push([readJson(paths.transactionFile), readJson(paths.stateFile)]);
      return f.ops.fetchImpl(url);
    },
  });
  assert.equal(result.activeReleaseId, 'repair');
  assert.ok(handovers.length >= 3);
  for (const [check, state] of handovers) {
    assert.equal(check.action, 'recover');
    assert.equal(check.phase, 'releasing');
    assert.equal(check.targetReleaseId, 'repair');
    assert.deepEqual(check.previousTransaction, tx);
    assert.ok(!state.needsRecovery && !state.lastResult.needsRecovery);
  }
  assert.notEqual(result.backupId, tx.backupId);
  assert.deepEqual(result, { id: result.id, resultId: result.id, status: 'recovered', action: 'recover',
    activeReleaseId: 'repair', restoredReleaseId: 'candidate', repairedReleaseId: 'repair', backupId: result.backupId,
    keptCurrentData: true, needsRecovery: false, finishedAt: result.finishedAt, dismissed: false });
  for (const link of f.links) assert.equal(realpathSync(link), repair.snapshotPath);
  const state = readJson(paths.stateFile);
  assert.equal(state.recoveredTxId, tx.id);
  assert.equal(state.previousReleaseId, 'candidate');
  assert.equal(state.previous.releaseId, 'candidate');
  assert.equal(state.previous.backupId, result.backupId);
  assert.equal(state.currentReleaseId, 'repair');
  assert.equal(state.current.appliedAt, result.finishedAt);
  assert.deepEqual(state.staged, []);
  assert.equal(state.recovery, null);
  assert.equal(state.history.at(-1).releaseId, 'repair');
  assert.deepEqual(state.lastResult, result);
  assert.deepEqual(readJson(paths.transactionFile), tx);
  assert.equal(readSelfUpdateState(home).needsRecovery, false);
  assert.equal(existsSync(paths.restoreJournalFile), false);
  assert.equal(data(f.file), 'newer records');
  assert.equal(verifyPrecisionBackup(home, result.backupId).fromReleaseId, 'candidate');
  assert.equal(data(join(paths.backupsDir, result.backupId, 'hub/hub.sqlite')), 'newer records');
  assert.equal(data(join(paths.backupsDir, tx.backupId, 'hub/hub.sqlite')), 'original hub');
  await assert.rejects(f.recover(), { status: 409 });
  assert.deepEqual(readJson(paths.stateFile), state);
  setData(f.file, 'after repair');
  const rollback = await f.rollback(true);
  assert.equal(rollback.phase, 'completed', rollback.error);
  assert.equal(data(f.file), 'newer records');
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
});

test('a failed repair restores both links, stops the candidate and retries against the latest data', async t => {
  const f = await pausedApply(t);
  const { home, paths, repair, tx } = f;
  const stopped = [];
  const stopService = async () => {
    stopped.push([readJson(join(home, 'runtime.json')).pid, detectRunningRelease(home).releaseId]);
    return f.ops.stopService();
  };
  await assert.rejects(f.recover({ stopService, atomicSwitchReleaseLink(home, target, options) {
    if (target !== repair.snapshotPath) return atomicSwitchReleaseLink(home, target, options);
    rmSync(paths.currentLink);
    symlinkSync(target, paths.currentLink, dependencyLinkType());
    throw new Error('partial switch');
  } }), /partial switch/);
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
  await assert.rejects(f.recover({
    stopService, fetchImpl: async () =>
      Response.json({ ready: false, releaseId: 'repair', pid: 102, verificationState: 'failed' }, { status: 503 }),
  }), /服务未能恢复/);
  assert.deepEqual(stopped, [[101, 'candidate'], [102, 'repair']]);
  assert.equal((await f.ops.inspectState()).status, 'stopped');
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
  const state = readJson(paths.stateFile);
  assert.equal(state.needsRecovery, true);
  assert.equal(state.recovery.releaseId, 'candidate');
  assert.equal(state.lastResult.failedPhase, 'recovering');
  assert.deepEqual(readJson(paths.transactionFile), tx);
  assert.equal(existsSync(paths.restoreJournalFile), false);
  assert.equal(data(f.file), 'newer records');
  setData(f.file, 'before retry');
  const retired = join(dirname(f.state), 'retired');
  mkdirSync(retired);
  writeFileSync(join(retired, 'unrelated.sqlite'), 'workspace file');
  writeJsonAtomic(paths.transactionFile, { ...tx, workspaceDirs: [retired] });
  const result = await f.recover();
  assert.equal(result.activeReleaseId, 'repair');
  assert.notEqual(result.backupId, state.recovery.repairBackupId);
  const saved = verifyPrecisionBackup(home, result.backupId);
  assert.ok(saved.workspaceDirs.includes(retired));
  assert.ok(!saved.files.some(item => item.path.includes('unrelated.sqlite')));
  assert.equal(readFileSync(join(retired, 'unrelated.sqlite'), 'utf8'), 'workspace file');
  assert.equal(data(join(paths.backupsDir, result.backupId, 'hub/hub.sqlite')), 'before retry');
  assert.deepEqual(readJson(paths.transactionFile), { ...tx, workspaceDirs: [retired] });
});

test('repair retry keeps the previous verified backup through creation, verification and pruning', async t => {
  const f = await pausedApply(t);
  const { home, paths } = f;
  await assert.rejects(f.recover({ startService() { throw new Error('launch failed'); } }), /launch failed/);
  const prior = readJson(paths.stateFile).recovery.repairBackupId;
  const prune = () => pruneOldReleasesAndBackups(home, { keepBackups: 0 });
  const checkPrior = () => {
    prune();
    assert.equal(readJson(paths.stateFile).recovery.repairBackupId, prior);
    assert.equal(verifyPrecisionBackup(home, prior).fromReleaseId, 'candidate');
    assert.equal(data(join(paths.backupsDir, prior, 'hub/hub.sqlite')), 'newer records');
  };
  checkPrior();
  setData(f.file, 'next retry');
  const originalHash = join(paths.backupsDir, f.tx.backupId, 'backup-manifest.sha256');
  const hash = readFileSync(originalHash);
  writeFileSync(originalHash, 'corrupt');
  await assert.rejects(f.recover(), /备份清单校验失败/);
  checkPrior();
  writeFileSync(originalHash, hash);
  await assert.rejects(f.recover({ createPrecisionBackup() { throw new Error('backup I/O failure'); } }), /backup I\/O failure/);
  checkPrior();
  await assert.rejects(f.recover({ createPrecisionBackup(home, id, options) {
    createPrecisionBackup(home, id, options);
    checkPrior();
    verifyPrecisionBackup(home, id);
    writeFileSync(join(paths.backupsDir, id, 'backup-manifest.sha256'), 'corrupt');
  } }), /备份清单校验失败/);
  checkPrior();
  const result = await f.recover();
  prune();
  assert.notEqual(result.backupId, prior);
  assert.equal(existsSync(join(paths.backupsDir, prior)), false);
  assert.equal(data(join(paths.backupsDir, result.backupId, 'hub/hub.sqlite')), 'next retry');
});

test('repair retains verified backups across failed state writes and later disk failures until replacement', async t => {
  const f = await pausedApply(t);
  const { home, paths } = f;
  const prune = () => pruneOldReleasesAndBackups(home, { keepBackups: 0 });
  const pending = () => readJson(paths.stateFile).recovery.pendingRepairBackupId;
  const retained = [];
  const rename = fs.renameSync;
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === paths.stateFile && readJson(from).recovery?.repairBackupId) throw new Error('EIO');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    for (const value of ['first repair', 'second repair']) {
      setData(f.file, value);
      await assert.rejects(f.recover(), /EIO/);
      retained.push(pending());
      prune();
      assert.equal(verifyPrecisionBackup(home, pending()).fromReleaseId, 'candidate');
      assert.equal(data(join(paths.backupsDir, pending(), 'hub/hub.sqlite')), value);
      await assert.rejects(f.recover({ createPrecisionBackup() { throw new Error('disk full'); } }), /disk full/);
      prune();
      assert.equal(existsSync(join(paths.backupsDir, pending())), false);
      for (const id of retained) assert.equal(verifyPrecisionBackup(home, id).fromReleaseId, 'candidate');
    }
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(f.recover({ startService() { throw new Error('launch failed'); } }), /launch failed/);
  prune();
  const replacement = readJson(paths.stateFile).recovery.repairBackupId;
  assert.equal(verifyPrecisionBackup(home, replacement).fromReleaseId, 'candidate');
  for (const id of retained) assert.equal(existsSync(join(paths.backupsDir, id)), false);
});

test('repair refuses to switch while a tracked writer is live or the fresh backup cannot be verified', async t => {
  const f = await pausedApply(t);
  const { paths, tx } = f;
  writeJsonAtomic(paths.transactionFile, { ...tx, trackedPids: [200] });
  await assert.rejects(f.recover({ writerGraceMs: 0, isPidAlive: id => id === 200 || f.ops.isPidAlive(id),
    readPsCommand: () => '', readPsStartedAt: () => '' }), /200/);
  assert.equal((await f.ops.inspectState()).status, 'stopped');
  const noSwitch = () => assert.fail('cannot switch before a verified backup');
  await assert.rejects(f.recover({ atomicSwitchReleaseLink: noSwitch,
    createPrecisionBackup() { throw new Error('backup failed'); } }), /backup failed/);
  writeFileSync(f.state, 'not a SQLite database');
  await assert.rejects(f.recover({ atomicSwitchReleaseLink: noSwitch }), /数据库/);
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
  assert.equal((await f.ops.inspectState()).status, 'stopped');
  assert.equal(readJson(paths.stateFile).needsRecovery, true);
  assert.equal(existsSync(paths.restoreJournalFile), false);
});

test('failed recovery signals its own child when startup fails before runtime.json is published', async t => {
  const f = await pausedApply(t);
  const signals = [];
  let alive = false;
  await assert.rejects(f.recover({
    isPidAlive: id => id === 200 ? alive : f.ops.isPidAlive(id),
    startService: async (_, { onSpawn }) => {
      alive = true;
      onSpawn({ pid: 200, kill(signal) { signals.push(signal); alive = false; } });
      throw new Error('startup interrupted');
    },
  }), /startup interrupted/);
  assert.deepEqual(signals, ['SIGTERM']);
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
});

for (const mode of ['completed update', 'failed update', 'initial read error', 'summary read error']) {
  test('recovery releases the new service exactly once after restoring the transaction: ' + mode, async t => {
    const ordinary = mode === 'completed update';
    const f = ordinary ? updateFixture(t) : await pausedApply(t);
    if (ordinary) {
      assert.equal((await f.apply()).phase, 'completed');
      await f.ops.stopService();
    }
    const original = readJson(f.paths.transactionFile);
    let service, check;
    const sync = t.mock.fn();
    const failOnce = method => t.mock.method(service, method, () => { throw new Error('EIO'); }, { times: 1 });
    const ops = {
      ...f.ops,
      // Advance verification independently of the service's polling clock.
      delay: () => new Promise(resolve => setImmediate(resolve)),
      async startService(...args) {
        const owner = await f.ops.startService(...args);
        service = new SelfUpdateService({ homePath: f.home, deferInspection: true });
        t.after(() => service.close());
        if (mode === 'initial read error') failOnce('resultRecord');
        assert.equal(service.isWriteFrozen(), true);
        return owner;
      },
      async fetchImpl(url) {
        // Ordinary recovery probes the stopped host before starting a new one.
        if (!service) throw new Error('ECONNREFUSED');
        if (!check) {
          check = readJson(f.paths.transactionFile);
          t.mock.timers.enable({ apis: ['setTimeout'] });
          if (mode === 'summary read error') failOnce('transactionRecord');
          service.startInspection();
          service.onVerificationReleased(() => {}, undefined, sync);
          await service.releasing;
        }
        return f.ops.fetchImpl(url);
      },
    };
    const result = await (ordinary ? recoverInterruptedUpdate(f.home, ops) : f.recover(ops));
    assert.equal(check.action, 'recover');
    assert.equal(check.previousTransaction.id, original.id);
    assert.equal(result.status, 'recovered');
    assert.equal(readJson(f.paths.transactionFile).id, original.id);
    assert.equal(readJson(f.paths.stateFile).recoveredTxId, original.id);
    assert.equal(sync.mock.callCount(), 0);
    t.mock.timers.tick(500);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sync.mock.callCount(), 1);
    assert.equal(service.isWriteFrozen(), false);
    assert.equal(service.verificationTimer, undefined);
  });
}

async function readCliStatus(home) {
  // Run the same entry point against the recovery fixture, including when
  // the filesystem is local to this process.
  const { argv, exitCode } = process, log = console.log;
  const output = [];
  try {
    process.argv = [process.execPath, 'self-update-control.mjs', 'status', '--home', home, '--json'];
    console.log = line => output.push(line);
    await import('../scripts/self-update-control.mjs?status=' + encodeURIComponent(home));
    assert.equal(output.length, 1);
    return JSON.parse(output[0]);
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    console.log = log;
  }
}

for (const [kind, message, expected] of [
  ['token', 'start token=TEST_A', 'start token=<REDACTED>'],
  ['raw header', 'start Authorization: Basic TEST_A', 'start Authorization: <REDACTED>'],
  ['partial authorization', 'start Authorization:[REDACTED AUTHORIZATION] TEST_B', 'start Authorization:<REDACTED>'],
  ['partial folded cookie', 'start Cookie:[REDACTED] \r\n  sid=TEST_B', 'start Cookie:<REDACTED>\r\n<REDACTED>'],
  ['quoted folded cookie', 'Error "Cookie": [REDACTED] \r\n  sid=TEST_B', 'Error "Cookie": <REDACTED>\r\n<REDACTED>'],
  ['quoted folded authorization', 'Error "Authorization":[REDACTED AUTHORIZATION]\r\n  TEST_B',
    'Error "Authorization":<REDACTED>\r\n<REDACTED>'],
  ['quoted cookie placeholder', 'Error "Cookie": "[REDACTED]" \r\n  sid=TEST_B',
    'Error "Cookie": <REDACTED>\r\n<REDACTED>'],
  ['quoted authorization placeholder', 'Error "Authorization":"[REDACTED AUTHORIZATION]" \r\n  TEST_B',
    'Error "Authorization":<REDACTED>\r\n<REDACTED>'],
  ['prose in a cookie', 'Cookie: [REDACTED] 登录失败。sid=TEST_B', 'Cookie: <REDACTED>'],
  ['prose before a cookie pair', 'Cookie: [REDACTED] 登录失败。; sid=TEST_B', 'Cookie: <REDACTED>'],
  ['joined shell word', "password='foo'bar token='TEST_B'", 'password=<REDACTED> token=<REDACTED>'],
  ['joined exported shell word', "export password='foo'TEST_A GITHUB_TOKEN='TEST_B'",
    'export password=<REDACTED> GITHUB_TOKEN=<REDACTED>'],
  ['possessive before Bearer', "Error user1's request: Bearer 'TEST_B' next", "Error user1's request: <REDACTED> next"],
  ['possessive before Basic', "Error user1's request: Basic 'TEST_B' next", "Error user1's request: <REDACTED> next"],
  ['possessive before JSON', `Error user1's request: {"message":"Missing Bearer ","status":503} retry`,
    `Error user1's request: {"message":"Missing Bearer ","status":503} retry`],
  ['contraction before a credential', "Can't connect: Bearer ',TEST_B' next", "Can't connect: <REDACTED> next"],
  ['contraction before JSON', `Can't connect: {"message":"Missing Bearer ","status":503} retry`,
    `Can't connect: {"message":"Missing Bearer ","status":503} retry`],
  ['empty scheme before retry', 'Error "Missing Bearer " retry\nOk: 1', 'Error "Missing Bearer " retry\nOk: 1'],
  ['header ending in newline', 'start Authorization: Basic TEST_B\n', 'start Authorization: <REDACTED>\n'],
  ['cookie on next line', 'start Cookie:\r\n sid=TEST_B', 'start Cookie:<REDACTED>\r\n <REDACTED>'],
  ['escaped Lark ticket', 'start {"lark-app-ticket":["Bearer a\\" ] TEST_B",\n"TEST_C"],"status":503} retry',
    'start {"lark-app-ticket":<REDACTED>\n<REDACTED>,"status":503} retry'],
  ['doubled quote', 'start password="first""TEST_B" done', 'start password=<REDACTED> done'],
  ['escaped quote', 'start $env:GITHUB_TOKEN = "foo\x60" TEST_A"; echo done', 'start $env:GITHUB_TOKEN = <REDACTED>; echo done'],
  ['JSON header', 'start {"authorization":"x","status":503} retry', 'start {"authorization":<REDACTED>,"status":503} retry'],
  ['null header', 'start {"authorization":null,"status":503} retry', 'start {"authorization":<REDACTED>,"status":503} retry'],
  ['null followed by cookie', 'start {"authorization":null,"cookie":\n"TEST_B","status":503} retry',
    'start {"authorization":<REDACTED>,"cookie":<REDACTED>\n<REDACTED>,"status":503} retry'],
  ['partial cookie', 'start Cookie: [REDACTED]; sid=TEST_A', 'start Cookie: <REDACTED>'],
  ['quoted cookie', 'start "Cookie":\n a=1; sid=TEST_B', 'start "Cookie":<REDACTED>\n <REDACTED>'],
  ['folded cookie', 'start Cookie: a=1;\r\n  sid=TEST_C', 'start Cookie: <REDACTED>\r\n<REDACTED>'],
  ['array containing a scheme', 'start {"token":["Bearer a\\" ] TEST_A","TEST_B"],"status":503} retry',
    'start {"token":<REDACTED>,"status":503} retry'],
  ['app ticket', 'start {"app_ticket":["x",\n"TEST_A"],"status":503} retry',
    'start {"app_ticket":<REDACTED>\n<REDACTED>,"status":503} retry'],
  ['Bearer assignment', 'start token=Bearer "with spaces TEST_A" next', 'start token=<REDACTED> next'],
  ['multiline array', 'start {"token":["x",\n"TEST_C"],"status":503} retry',
    'start {"token":<REDACTED>\n<REDACTED>,"status":503} retry'],
]) {
  test('repair cleanup redacts the aggregate, nested errors, cause and stored result for ' + kind, async t => {
    const f = await pausedApply(t);
    await assert.rejects(f.recover({
      async startService(...args) {
        await f.ops.startService(...args);
        throw new Error(message, { cause: new Error('token=TEST_C') });
      },
      stopService() {
        if (f.ops.isPidAlive(102)) throw new Error('stop token=TEST_B');
        return f.ops.stopService();
      },
    }), error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, expected + ' 未能正常停止服务。stop token=<REDACTED>');
      assert.equal(error.cause.message, expected);
      assert.equal(error.errors[0].message, expected);
      for (const failure of [error, ...error.errors, error.cause]) {
        assert.doesNotMatch(failure.message, /TEST_[ABC]/);
        assert.doesNotMatch(failure.stack, /TEST_[ABC]/);
        assert.doesNotMatch(failure.cause?.message ?? '', /TEST_[ABC]/);
      }
      assert.equal(readJson(f.paths.stateFile).lastResult.error, error.message);
      return true;
    });
    const status = await readCliStatus(f.home);
    assert.doesNotMatch(status.lastResult.error, /TEST_[ABC]/);
    if (message === expected) assert.ok(status.lastResult.error.startsWith(expected));
    assert.match(status.lastResult.error, /未能正常停止服务。stop token=(?:<REDACTED>|\[REDACTED\])$/);
    if (message.includes('"status":503')) assert.match(status.lastResult.error, /"status":503} retry/);
  });
}

for (const [kind, reason] of [
  ['identity', '无法确认原服务进程身份，操作已中止。'],
  ['safe shutdown timeout', '原服务（PID 102）尚未确认安全停止，已保留进程及运行记录，请查看状态后重试。'],
  ['restart timeout', '原服务（PID 102）尚未退出，已中止重启，请稍后重试。'],
  ['exit timeout', '服务（PID 102）尚未确认退出，请核查运行状态。'],
  ['port conflict', '4318 端口被非 SuperJarvis 进程占用，已拒绝停止外部进程。'],
]) {
  test('repair cleanup keeps the stop ' + kind + ' error after a masked cookie in storage and CLI status', async t => {
    const f = await pausedApply(t);
    const diagnostic = ' 未能正常停止服务。' + reason;
    const expected = 'Error "Cookie": <REDACTED>' + diagnostic;
    await assert.rejects(f.recover({
      async startService(...args) {
        await f.ops.startService(...args);
        throw new Error('Error "Cookie": "[REDACTED]" 登录失败。; sid=TEST_B');
      },
      stopService() {
        if (f.ops.isPidAlive(102)) throw new Error(reason);
        return f.ops.stopService();
      },
    }), { name: 'AggregateError', message: expected });
    assert.equal(readJson(f.paths.stateFile).lastResult.error, expected);
    assert.equal((await readCliStatus(f.home)).lastResult.error, 'Error "Cookie": [REDACTED]' + diagnostic);
  });
}

test('repair cleanup still returns both links when writing the failure progress temporarily fails', async t => {
  const f = await pausedApply(t);
  let saved;
  await assert.rejects(f.recover({
    fetchImpl() {
      saved = readJson(f.paths.stateFile);
      writeFileSync(f.paths.stateFile, '{');
      return Response.json({ pid: 102, releaseId: 'repair', verificationState: 'failed' }, { status: 503 });
    },
    stopService() {
      if (saved) writeJsonAtomic(f.paths.stateFile, saved);
      return f.ops.stopService();
    },
  }), /未能恢复正常运行.*无法记录恢复进度/);
  assert.match(readJson(f.paths.stateFile).lastResult.error, /无法记录恢复进度/);
  assert.equal((await f.ops.inspectState()).status, 'stopped');
  for (const link of f.links) assert.equal(realpathSync(link), f.snapshotPath);
  assert.equal(readJson(f.paths.stateFile).needsRecovery, true);
});

for (const mode of ['read once', 'stop error', 'persistent read error']) {
  test('repair cleanup preserves the failure and switches back only after confirming writers stopped: ' + mode, async t => {
    const f = await pausedApply(t);
    const { home, paths } = f;
    const processes = join(dirname(f.state), 'superjarvis/processes.json');
    const read = fs.readFileSync;
    let failed = false, reads = 0, stopAttempts = 0;
    const hook = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (failed && file === processes && mode !== 'stop error') {
        reads++;
        if (mode === 'persistent read error' || reads === 1) throw new Error('EIO token=secretRead');
      }
      return read(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.recover({
        fetchImpl() {
          failed = true;
          return Response.json({ pid: 102, releaseId: 'repair', verificationState: 'failed' }, { status: 503 });
        },
        stopService() {
          if (failed) {
            stopAttempts++;
            if (mode === 'stop error') throw new Error('stop failed token=secretStop');
          }
          return f.ops.stopService();
        },
      }), error => {
        assert.match(error.message, /服务未能恢复正常运行/);
        assert.match(error.message, mode === 'stop error' ? /stop failed/ : /EIO/);
        assert.ok(error instanceof AggregateError);
        for (const failure of [error, ...error.errors]) assert.doesNotMatch(failure.message, /secretRead|secretStop/);
        if (mode === 'persistent read error') assert.match(error.message, /恢复清理未完成/);
        assert.equal(readJson(paths.stateFile).lastResult.error, error.message);
        return true;
      });
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(stopAttempts, 1);
    assert.equal((await f.ops.inspectState()).status, 'stopped');
    if (mode !== 'stop error') assert.ok(reads >= 2);
    const expected = mode === 'persistent read error' ? f.repair.snapshotPath : f.snapshotPath;
    for (const link of f.links) assert.equal(realpathSync(link), expected);
    assert.equal(readJson(paths.stateFile).needsRecovery, true);
    assert.equal(data(f.file), 'newer records');
    assert.equal(existsSync(join(home, 'runtime.json')), false);
  });
}

test('a replacement owner blocks repair rollback and never receives a stop for the failed launch', async t => {
  for (const replaced of ['before launch', 'same PID']) {
    const f = await pausedApply(t);
    const runtime = join(f.home, 'runtime.json'), stopped = [];
    let replacement;
    const replace = () => {
      replacement = { pid: 102, startedAt: '2026-12-31T20:01:00Z' };
      writeJsonAtomic(runtime, replacement);
    };
    await assert.rejects(f.recover({
      writerGraceMs: 0, candidateGraceMs: 0,
      isPidAlive: id => id === 102 || f.ops.isPidAlive(id),
      stopService() {
        stopped.push(readJson(runtime).pid);
        return f.ops.stopService();
      },
      startService(home, options) {
        if (replaced === 'before launch') {
          replace();
          return { status: 'already-running', pid: 102 };
        }
        const child = { pid: 102, kill(signal) { stopped.push(signal); } };
        options.onSpawn(child);
        writeJsonAtomic(runtime, { pid: 102, startedAt: '2026-12-31T20:00:00Z' });
        return { status: 'started', pid: 102 };
      },
      fetchImpl() {
        replace();
        return Response.json({ ...replacement, ready: true, releaseId: 'repair' });
      },
    }), /其他程序启动|服务身份/);
    assert.deepEqual(stopped, [101]);
    assert.deepEqual(readJson(runtime), replacement);
    for (const link of f.links) assert.equal(realpathSync(link), f.repair.snapshotPath);
    assert.equal(readJson(f.paths.stateFile).needsRecovery, true);
  }
});

test('failed ordinary recovery stops its own server and spares a running owner it did not start', async t => {
  const f = await pausedApply(t);
  const stopped = [];
  const stopService = async (home, options) => {
    stopped.push(readJson(join(home, 'runtime.json')).pid);
    assert.equal(options.graceMs, 30_000);
    assert.equal(options.restarting, true);
    return f.ops.stopService();
  };
  const fetchImpl = async url => {
    const res = await f.ops.fetchImpl(url);
    return url.endsWith('api/health') ? Response.json({ ...await res.json(), verificationState: 'failed' }) : res;
  };
  await assert.rejects(f.recover({ repairReleaseId: undefined, stopService, fetchImpl }), /服务未能恢复/);
  assert.deepEqual(stopped, [101, 102]);
  assert.equal((await f.ops.inspectState()).status, 'stopped');
  assert.equal(readJson(f.paths.stateFile).needsRecovery, true);
  const healthy = updateFixture(t);
  assert.equal((await healthy.apply()).phase, 'completed');
  await assert.rejects(recoverInterruptedUpdate(healthy.home, { ...healthy.ops, stopService,
    fetchImpl: async () => Response.json({ ready: true, pid: 101, releaseId: 'other' }) }), /版本/);
  assert.deepEqual(stopped, [101, 102]);
  assert.equal((await healthy.ops.inspectState()).status, 'running');
});

test('Store.clear() after switching blocks the final restore and interrupted recovery', async t => {
  const f = updateFixture(t);
  const store = new Store(f.state);
  try { store.addTurn({ id: 'old', user: '清空后不应再出现' }); } finally { store.close(); }
  assert.equal((await f.apply()).phase, 'completed');
  const result = await f.rollback(true, {
    atomicSwitchReleaseLink(...args) {
      atomicSwitchReleaseLink(...args);
      const live = new Store(f.state);
      try { live.clear(); } finally { live.close(); }
    },
  });
  assert.equal(result.phase, 'failed');
  assert.equal(result.result.code, 'SELF_UPDATE_NEWER_RECORDS');
  assert.equal(result.result.needsRecovery, true);
  await assert.rejects(recoverInterruptedUpdate(f.home, f.ops), { code: 'SELF_UPDATE_NEWER_RECORDS' });
  assert.equal(database(f.state, db => db.prepare('SELECT count(*) AS n FROM turns').get().n), 0);
});

test('a new matter without approvals blocks a manual restore before either release link changes', async t => {
  const f = updateFixture(t);
  new Store(f.state).close();
  assert.equal((await f.apply()).phase, 'completed');
  const store = new Store(f.state);
  try {
    assert.equal(store.setting('projects-matters').value.matters.length, 0);
    await mutateMatter(store, { action: 'create', revision: 0, id: 'm-new', title: '升级后新增的事项' });
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM release_approvals').get().n, 0);
  } finally { store.close(); }
  const result = await f.rollback(true, { atomicSwitchReleaseLink: () => assert.fail('must refuse before switching') });
  assert.equal(result.phase, 'failed');
  assert.equal(result.result.code, 'SELF_UPDATE_NEWER_RECORDS');
  assert.equal(result.result.failedPhase, 'backing_up');
  assert.equal(realpathSync(f.paths.currentLink), f.snapshotPath);
  const live = new Store(f.state);
  try { assert.equal(live.setting('projects-matters').value.matters[0].title, '升级后新增的事项'); }
  finally { live.close(); }
});

test('a matter title change committed only in the live WAL blocks restore without disturbing the sidecars', async t => {
  const home = temporary(t), { state, file, paths } = profile(home);
  const first = new Store(state);
  try { await mutateMatter(first, { action: 'create', revision: 0, id: 'm-first', title: '初始标题' }); }
  finally { first.close(); }
  createPrecisionBackup(home, 'previous');
  setData(file, 'keep live');
  const live = new Store(state);
  let wal;
  try {
    live.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    const main = readFileSync(state);
    const { revision } = live.setting('projects-matters');
    await mutateMatter(live, { action: 'update', revision, id: 'm-first', title: '修改后的标题' });
    assert.equal(live.setting('projects-matters').value.matters[0].title, '修改后的标题');
    assert.deepEqual(readFileSync(state), main);
    wal = ['', '-wal', '-shm'].map(suffix => [state + suffix, readFileSync(state + suffix)]);
  } finally { live.close(); }
  for (const [path, bytes] of wal) writeFileSync(path, bytes);
  assert.throws(() => restorePrecisionBackup(home, 'previous'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
  assert.equal(existsSync(paths.restoreJournalFile), false);
  for (const [path, bytes] of wal) assert.deepEqual(readFileSync(path), bytes);
  assert.equal(data(file), 'keep live');
});

test('the entire projects-matters setting is protected even without a new revision or release approval', async t => {
  const home = temporary(t), { state, file } = profile(home);
  const daily = join(dirname(state), 'jarvis.sqlite');
  const store = new Store(daily);
  try { await mutateMatter(store, { action: 'create', revision: 0, id: 'm-first', title: '初始标题' }); }
  finally { store.close(); }
  createPrecisionBackup(home, 'previous');
  setData(file, 'keep live');
  const saved = database(daily, db => db.prepare("SELECT * FROM settings WHERE id='projects-matters'").get());
  for (const change of [
    "UPDATE settings SET value=json_set(value,'$.matters[0].title','新标题')",
    "UPDATE settings SET value=json_set(value,'$.matters[0].status','blocked')",
    "UPDATE settings SET value=json_set(value,'$.projects',json('[{\"id\":\"another\"}]'))",
    'UPDATE settings SET revision=revision+1',
    'DELETE FROM settings',
  ]) {
    database(daily, db => {
      db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?,?)').run(saved.id, saved.revision, saved.value);
      db.exec(change + " WHERE id='projects-matters'");
    });
    const bytes = readFileSync(daily);
    assert.throws(() => restorePrecisionBackup(home, 'previous'), { code: 'SELF_UPDATE_NEWER_RECORDS' }, change);
    assert.deepEqual(readFileSync(daily), bytes);
    assert.equal(data(file), 'keep live');
  }
  database(daily, db => {
    db.prepare('INSERT INTO settings VALUES (?,?,?)').run(saved.id, saved.revision, saved.value);
    db.exec("UPDATE settings SET revision=revision+1 WHERE id='basic'");
  });
  restorePrecisionBackup(home, 'previous');
  assert.equal(data(file), 'original hub');
});

function pendingRelease(file) {
  const store = new Store(file);
  try {
    const { conversationId, generation } = store.initializeSessionBinding();
    const { revision, value } = store.setting('projects-matters');
    const matterId = 'm-1', requestId = 'confirm-deploy', workRef = 'JW-abc000000001';
    value.matters.push({ id: matterId, createdAt: new Date().toISOString(), conversationId, workRefs: [workRef] });
    store.save('projects-matters', revision, value);
    const approval = { requestId, matterId, workRef, conversationId, generation, manual: true, source: 'user',
      userId: 'local-user', repository: 'org/repo', action: 'deploy', prNumber: 12, baseRef: 'main',
      baseSha: '1'.repeat(40), headSha: '2'.repeat(40), candidateTreeSha: '3'.repeat(40), acceptanceSpecDigest: '4'.repeat(64) };
    store.enqueueMatterControl({ requestId, matterId, action: 'resume', payload: { workRef, input: { confirmedRelease: true } } });
    store.recordReleaseApproval(approval);
    assert.ok(store.findReleaseApproval(approval));
    return approval;
  } finally { store.close(); }
}

function assertInvalidated(file, approval, state) {
  const store = new Store(file);
  try {
    assert.equal(store.db.prepare('SELECT state FROM work_control_outbox WHERE request_id=?').get(approval.requestId).state, state);
    assert.equal(store.findReleaseApproval(approval), undefined);
  } finally { store.close(); }
}

test('manual rollback cannot resurrect a failed deployment confirmation by restoring a pending control request', async t => {
  const f = updateFixture(t), approval = pendingRelease(f.state);
  const approvals = () => database(f.state, db => db.prepare('SELECT * FROM release_approvals').all());
  const before = approvals();
  const applied = await f.apply();
  assert.equal(applied.phase, 'completed');
  database(f.state, db => db.prepare("UPDATE work_control_outbox SET state='failed' WHERE request_id=?").run(approval.requestId));
  assert.deepEqual(approvals(), before);
  assertInvalidated(f.state, approval, 'failed');
  setData(f.file, 'keep live hub');
  const result = await f.rollback(true, { atomicSwitchReleaseLink: () => assert.fail('must reject before switching') });
  assert.equal(result.phase, 'failed');
  assert.equal(result.result.failedPhase, 'backing_up');
  assert.equal(result.result.code, 'SELF_UPDATE_NEWER_RECORDS');
  assert.equal(realpathSync(f.paths.currentLink), f.snapshotPath);
  assert.equal(existsSync(f.paths.restoreJournalFile), false);
  assert.equal(data(f.file), 'keep live hub');
  await f.ops.stopService();
  assert.throws(() => restorePrecisionBackup(f.home, applied.backupId), { code: 'SELF_UPDATE_NEWER_RECORDS' });
  assertInvalidated(f.state, approval, 'failed');
});

test('a superseded request after the switch blocks both the final restore and automatic recovery', async t => {
  const f = updateFixture(t), approval = pendingRelease(f.state);
  assert.equal((await f.apply()).phase, 'completed');
  const result = await f.rollback(true, {
    atomicSwitchReleaseLink(...args) {
      atomicSwitchReleaseLink(...args);
      database(f.state, db => db.exec("UPDATE work_control_outbox SET state='superseded'"));
    },
  });
  assert.equal(result.phase, 'failed');
  assert.equal(result.result.needsRecovery, true);
  assert.equal(result.result.code, 'SELF_UPDATE_NEWER_RECORDS');
  await assert.rejects(recoverInterruptedUpdate(f.home, f.ops), { code: 'SELF_UPDATE_NEWER_RECORDS' });
  assertInvalidated(f.state, approval, 'superseded');
});

test('completed or cancelled control requests stay settled even if their approvals are unchanged', t => {
  const home = temporary(t), { state } = profile(home);
  const { requestId } = pendingRelease(state);
  createPrecisionBackup(home, 'previous');
  for (const outcome of ['done', 'cancelled']) {
    database(state, db => db.prepare('UPDATE work_control_outbox SET state=? WHERE request_id=?').run(outcome, requestId));
    assert.throws(() => restorePrecisionBackup(home, 'previous'), { code: 'SELF_UPDATE_NEWER_RECORDS' });
    assert.equal(database(state, db => db.prepare('SELECT state FROM work_control_outbox').get().state), outcome);
  }
});

for (const [reason, change] of [
  ['deleted approval', 'DELETE FROM release_approvals'],
  ['removed conversation', 'DELETE FROM session_binding'],
  ['replaced matter', "UPDATE settings SET value=json_set(value,'$.matters[0].createdAt','replacement') WHERE id='projects-matters'"],
]) {
  test('a stale backup cannot restore deployment authority after a ' + reason, t => {
    const home = temporary(t), { state } = profile(home), approval = pendingRelease(state);
    createPrecisionBackup(home, 'previous');
    database(state, db => db.exec(change));
    assertInvalidated(state, approval, 'pending');
    assert.throws(() => restorePrecisionBackup(home, 'previous'), { code: 'SELF_UPDATE_NEWER_RECORDS' });
    assertInvalidated(state, approval, 'pending');
  });
}

test('manual restore refuses a newly created hub before switching either link, then code-only rollback keeps every operation', async t => {
  const f = updateFixture(t);
  rmSync(f.file);
  assert.equal((await f.apply()).phase, 'completed');
  const kinds = ['gh_pr_create', 'gh_pr_merge', 'prod_deploy', 'git_push'];
  let switches = 0;
  const result = await f.rollback(true, {
    stopService: async () => {
      // The outgoing service can finish a write after the rollback was queued.
      database(f.file, db => {
        db.exec('CREATE TABLE external_operations(operationId TEXT PRIMARY KEY, idempotencyKey TEXT UNIQUE, kind TEXT)');
        for (const kind of kinds) db.prepare('INSERT INTO external_operations VALUES(?,?,?)').run(kind, 'key-' + kind, kind);
      });
      return f.ops.stopService();
    },
    atomicSwitchReleaseLink: (...args) => { switches++; return atomicSwitchReleaseLink(...args); },
  });
  assert.equal(result.phase, 'failed');
  assert.equal(result.result.failedPhase, 'backing_up');
  assert.match(result.error, /外部操作/);
  assert.equal(!!result.result.needsRecovery, false);
  assert.equal(switches, 0);
  assert.equal(realpathSync(f.paths.currentLink), f.snapshotPath);
  assert.equal(realpathSync(join(f.home, 'profiles/jarvis/node_modules/dsh-superagent')), f.snapshotPath);
  assert.equal(existsSync(f.paths.restoreJournalFile), false);
  assert.equal((await f.rollback(false)).phase, 'completed');
  assert.equal(realpathSync(f.paths.currentLink), f.original);
  assert.deepEqual(database(f.file, db => db.prepare('SELECT idempotencyKey FROM external_operations ORDER BY rowid')
    .all().map(row => row.idempotencyKey)), kinds.map(kind => 'key-' + kind));
});

test('failed startup and later recovery both refuse to overwrite a post-upgrade turn', async t => {
  const f = updateFixture(t);
  const result = await f.apply({
    startService: async (...args) => {
      await f.ops.startService(...args);
      database(f.state, db => db.exec(`
        CREATE TABLE turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
        INSERT INTO turns(id,value) VALUES ('m1','private conversation');
      `));
      throw new Error('candidate failed after writing');
    },
  });
  assert.equal(result.phase, 'failed');
  assert.equal(result.result.needsRecovery, true);
  assert.match(result.error, /对话/);
  assert.doesNotMatch(result.error, /private conversation/);
  assert.equal(realpathSync(f.paths.currentLink), f.snapshotPath);
  await assert.rejects(recoverInterruptedUpdate(f.home, f.ops), { code: 'SELF_UPDATE_NEWER_RECORDS' });
  assert.equal(realpathSync(f.paths.currentLink), f.snapshotPath);
  assert.equal(existsSync(f.paths.restoreJournalFile), false);
  assert.equal(database(f.state, db => db.prepare('SELECT value FROM turns').get().value), 'private conversation');
});

test('the restore checks again for new approvals after the locked switch and before replacing any data', async t => {
  const f = updateFixture(t);
  assert.equal((await f.apply()).phase, 'completed');
  setData(f.file, 'outgoing hub');
  let locked;
  const result = await f.rollback(true, {
    atomicSwitchReleaseLink: async (...args) => {
      await new Promise(resolve => setImmediate(resolve));
      locked = [dirname(f.file), dirname(f.state)].every(dir => existsSync(dir + '.lock'));
      atomicSwitchReleaseLink(...args);
      database(f.state, db => db.exec(`
        CREATE TABLE release_approvals(id TEXT PRIMARY KEY, decision TEXT);
        INSERT INTO release_approvals VALUES('r1','approved');
      `));
    },
  });
  assert.equal(locked, true);
  assert.equal(result.phase, 'failed');
  assert.equal(result.result.needsRecovery, true);
  assert.match(result.error, /发布确认/);
  assert.equal(data(f.file), 'outgoing hub');
  assert.equal(database(f.state, db => db.prepare('SELECT decision FROM release_approvals').get().decision), 'approved');
  assert.equal(existsSync(f.paths.restoreJournalFile), false);
});

test('a stale or incomplete process list cannot turn a managed update into a root-only health check', async t => {
  const home = temporary(t);
  const { paths, processes } = profile(home);
  const old = join(home, 'legacy'), snapshotPath = join(paths.releasesDir, 'candidate/snapshot');
  for (const dir of [old, snapshotPath]) writeJsonAtomic(join(dir, 'package.json'), { name: 'dsh-superagent' });
  atomicSwitchReleaseLink(home, old);
  const fromReleaseId = detectRunningRelease(home).releaseId;
  const manifest = { releaseId: 'candidate', stagedFromReleaseId: fromReleaseId,
    snapshotPath, integritySha256: computeSnapshotIntegrity(snapshotPath) };
  writeJsonAtomic(join(dirname(snapshotPath), 'release-manifest.json'), manifest);
  registerStagedRelease(home, manifest);
  writeJsonAtomic(join(dirname(processes), 'system-config.json'), { nodes: [{ id: 'root' }, { id: 'child' }] });
  writeJsonAtomic(join(home, 'runtime.json'), { pid: 100, startedAt: '2026-01-01T00:00:00.000Z' });
  const at = '2026-01-01T00:00:01.000Z';
  const instances = [child('root'), { instanceId: 'child', phase: 'stopped' }];
  for (const record of [{ hostPid: 100, at, instances: [child('root')] },
    { hostPid: 99, at, instances }, { hostPid: 100, at: '2025-12-31T23:59:59.000Z', instances }]) {
    writeJsonAtomic(processes, record);
    const tx = createTransaction(home, { mode: 'immediate', fromReleaseId, targetReleaseId: 'candidate' });
    const result = await runUpdateTransaction(home, tx.id, { nodePath: process.execPath, isPidAlive: id => id === 100,
      stopService: async () => assert.fail('an ambiguous inventory cannot authorize a stop') });
    assert.equal(result.phase, 'failed');
    assert.equal(result.result.failedPhase, 'queued');
    assert.match(result.error, /无法确认更新前/);
    assert.equal(realpathSync(paths.currentLink), old);
  }
});

test('a healthy root cannot substitute for a missing, held, stale, or unconfirmed child', async t => {
  const home = temporary(t);
  const { processes } = profile(home);
  let clock = 0;
  const verify = () => verifyService(home, { releaseId: 'next' }, { pid: 100 }, true, {
    isPidAlive: () => true, minSoakMs: 0, pollMs: 10, verifyTimeoutMs: 100,
    now: () => clock, delay: async ms => { clock += ms; }, expectedChildren: ['a', 'b'],
    fetchImpl: async url => url.endsWith('api/health')
      ? Response.json({ pid: 100, ready: true, releaseId: 'next' })
      : new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
  });
  for (const row of [null, { ...child('b'), executionHeld: true }, { ...child('b'), startup: {} }, child('b', 'starting')]) {
    writeJsonAtomic(processes, { hostPid: 100, instances: [child('root'), child('a'), ...(row ? [row] : [])] });
    await assert.rejects(verify(), /验证超时.*b/);
  }
  writeJsonAtomic(processes, { hostPid: 99, instances: [child('root'), child('a'), child('b')] });
  await assert.rejects(verify(), /验证超时/);
  writeJsonAtomic(processes, { hostPid: 100, instances: [child('root'), child('a'), child('b', 'blocked')] });
  await assert.rejects(verify(), /部门 b 启动失败/);
  writeJsonAtomic(processes, { hostPid: 100, instances: [child('root'), child('a'), child('b')] });
  await verify();
});

// Service processes and HTTP are controlled. Transaction, links, locks, child
// records and both databases exercise the real updater on an isolated profile.
for (const outcome of ['ready', 'blocked', 'missing', 'rollback also blocked']) {
  test('child readiness through release and rollback: ' + outcome, async t => {
    const home = temporary(t);
    const { state, file, paths, processes } = profile(home);
    const old = join(home, 'legacy'), snapshotPath = join(paths.releasesDir, 'candidate/snapshot');
    for (const dir of [old, snapshotPath]) writeJsonAtomic(join(dir, 'package.json'), { name: 'dsh-superagent' });
    atomicSwitchReleaseLink(home, old);
    const fromReleaseId = detectRunningRelease(home).releaseId;
    const manifest = { releaseId: 'candidate', stagedFromReleaseId: fromReleaseId,
      snapshotPath, integritySha256: computeSnapshotIntegrity(snapshotPath) };
    writeJsonAtomic(join(dirname(snapshotPath), 'release-manifest.json'), manifest);
    registerStagedRelease(home, manifest);
    const tx = createTransaction(home, { mode: 'immediate', fromReleaseId, targetReleaseId: 'candidate' });
    const runtime = join(home, 'runtime.json');
    writeJsonAtomic(runtime, { pid: 100 });
    writeJsonAtomic(join(dirname(processes), 'root-runtime-intent.json'), { desiredRunning: true, confirmed: true });
    writeJsonAtomic(processes, { hostPid: 100, instances: [child('root'), child('b'), child('a'),
      { instanceId: 'sleep', phase: 'stopped', sleepReason: 'idle' }] });
    let pid = 100, alive = true, clock = 0, releaseChecks = 0;
    const result = await runUpdateTransaction(home, tx.id, {
      nodePath: process.execPath, now: () => clock, delay: async ms => { clock += ms; },
      minSoakMs: 0, pollMs: 10, verifyTimeoutMs: 100, releaseTimeoutMs: 50,
      isPidAlive: id => id === pid && alive,
      stopService: async () => {
        assert.deepEqual(readJson(paths.transactionFile).expectedChildren, ['a', 'b']);
        alive = false;
        rmSync(runtime);
        writeJsonAtomic(processes, { instances: [] });
        return { status: 'stopped' };
      },
      startService: async (_, { onSpawn }) => {
        alive = true;
        pid++;
        onSpawn({ pid, kill() { alive = false; } });
        writeJsonAtomic(runtime, { pid });
        if (pid === 101) {
          setData(file, 'candidate hub');
          setData(state, 'candidate messages');
        }
        return { status: 'started', pid };
      },
      fetchImpl: async url => {
        if (!url.endsWith('/api/health')) return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
        const releasing = readJson(paths.transactionFile).phase === 'releasing';
        const instances = [child('root')];
        if (pid === 102) instances.push(child('a'), child('b', outcome === 'rollback also blocked' ? 'blocked' : 'ready'));
        else if (releasing) {
          instances.push(child('a'));
          if (outcome !== 'missing') instances.push(child('b', outcome === 'ready' ? (releaseChecks ? 'ready' : 'starting') : 'blocked'));
          releaseChecks++;
        }
        writeJsonAtomic(processes, { hostPid: pid, instances });
        return Response.json({ ready: true, pid, ...(pid === 101 && { releaseId: 'candidate',
          verificationState: releasing ? 'ready' : 'verifying' }) });
      },
    });
    const success = outcome === 'ready', unrecovered = outcome === 'rollback also blocked';
    assert.equal(result.phase, success ? 'completed' : unrecovered ? 'failed' : 'rolled_back', result.error);
    assert.equal(!!result.result.needsRecovery, unrecovered);
    assert.equal(realpathSync(paths.currentLink), success ? snapshotPath : old);
    assert.equal(data(state), success ? 'candidate messages' : 'original messages');
    assert.equal(data(file), success ? 'candidate hub' : 'original hub');
    assert.equal(releaseChecks, success ? 2 : outcome === 'missing' ? 5 : 1);
  });
}

test('rollback allows deterministic pre-v2 Store schema init and backfill while rejecting later writes and attestation key rotation', t => {
  const decisionId = 'dec-' + createHash('sha256').update(JSON.stringify([
    'worker-decision', 'dev', 't1', 'a1', '采用流式写入', '需要低延迟',
    JSON.stringify(['流式', '批量']), '流式', '更快', 'bench.json',
  ])).digest('hex').slice(0, 32);
  const workRef = 'JW-1234567890ab';
  const legacyMatters = {
    projects: [{ id: 'p1', name: 'SuperJarvis' }],
    matters: [{
      id: 'm1', title: '遗留事项', projectId: 'p1', conversationId: 'conv-1', createdAt: '2026-12-28T00:00:00Z',
      workRefs: [workRef],
      decisions: [{
        id: decisionId, at: '2026-12-28T01:00:00Z', tier: 'L1', actorName: '研发部', actorRole: 'department',
        title: '采用流式写入', situation: '需要低延迟', options: ['流式', '批量'], chosen: '流式',
        rationale: '更快', evidence: 'bench.json', workRef,
        producer: { instanceId: 'dev', ticketId: 't1', assignmentId: 'a1' },
      }],
    }],
  };
  const setupPreV2 = () => {
    const h = temporary(t), { state } = profile(h);
    const daily = join(dirname(state), 'jarvis-dsh.sqlite');
    const store = new Store(daily);
    const prev = store.setting('projects-matters');
    store.db.prepare('UPDATE settings SET revision=?, value=? WHERE id=?').run(prev.revision + 1, JSON.stringify({ ...prev.value, ...legacyMatters }), 'projects-matters');
    store.close();
    database(daily, db => {
      for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('settings','turns','session_binding','session_switches') AND name NOT LIKE 'sqlite_%'").all()) {
        db.exec(`DROP TABLE "${row.name}"`);
      }
    });
    createPrecisionBackup(h, 'pre-v2');
    return { home: h, daily };
  };

  // Opening with v2 Store creates matter_attestation_key + backfills links/decisions cleanly.
  const first = setupPreV2();
  new Store(first.daily).close();
  database(first.daily, db => {
    for (const table of ['work_matter_links', 'worker_decision_events', 'matter_decisions_projection']) {
      assert.equal(db.prepare(`SELECT count(*) AS c FROM ${table}`).get().c, 1, table);
    }
  });
  restorePrecisionBackup(first.home, 'pre-v2');
  assert.equal(database(first.daily, db => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='matter_attestation_key'").get()), undefined);

  // Extra non-deterministic decision events or deleting/modifying backfilled links/projections block rollback.
  new Store(first.daily).close();
  database(first.daily, db => db.exec("INSERT INTO worker_decision_events VALUES('JW-2','conv-1','d2','{\"extra\":true}')"));
  assert.throws(() => restorePrecisionBackup(first.home, 'pre-v2'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  database(first.daily, db => db.exec("DELETE FROM worker_decision_events WHERE decision_id='d2'"));
  database(first.daily, db => db.exec('DELETE FROM work_matter_links'));
  assert.throws(() => restorePrecisionBackup(first.home, 'pre-v2'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
  database(first.daily, db => db.exec('DELETE FROM worker_decision_events; DELETE FROM matter_decisions_projection'));
  new Store(first.daily).close();
  database(first.daily, db => db.exec("UPDATE matter_decisions_projection SET instance_id='other'"));
  assert.throws(() => restorePrecisionBackup(first.home, 'pre-v2'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Reset cleanly via Store, snapshot v2 baseline, and verify key rotation is blocked.
  const third = setupPreV2();
  new Store(third.daily).close();
  createPrecisionBackup(third.home, 'v2-baseline');
  database(third.daily, db => db.exec('UPDATE matter_attestation_key SET value=randomblob(32)'));
  assert.throws(() => restorePrecisionBackup(third.home, 'v2-baseline'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Invalid pre-v2 matter_attestation_key (count > 1, wrong id type/value, wrong blob length, or missing table without backup settings) fails closed.
  for (const mutation of [
    "INSERT INTO matter_attestation_key VALUES(1, randomblob(32))",
    "DROP TABLE matter_attestation_key; CREATE TABLE matter_attestation_key(id, value); INSERT INTO matter_attestation_key VALUES(1.0, randomblob(32))",
    "DROP TABLE matter_attestation_key; CREATE TABLE matter_attestation_key(id, value); INSERT INTO matter_attestation_key VALUES(2, randomblob(32))",
    "UPDATE matter_attestation_key SET value=randomblob(8) WHERE id=1",
  ]) {
    const kHome = setupPreV2();
    new Store(kHome.daily).close();
    database(kHome.daily, db => db.exec(mutation === "INSERT INTO matter_attestation_key VALUES(1, randomblob(32))"
      ? "DROP TABLE matter_attestation_key; CREATE TABLE matter_attestation_key(id INT, value BLOB); INSERT INTO matter_attestation_key VALUES(1, randomblob(32)),(2, randomblob(32))"
      : mutation));
    assert.throws(() => restorePrecisionBackup(kHome.home, 'pre-v2'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' }, mutation);
  }
  const noSettingsHome = temporary(t), noSettingsState = profile(noSettingsHome).state;
  const noSettingsDaily = join(dirname(noSettingsState), 'jarvis-dsh.sqlite');
  database(noSettingsDaily, db => db.exec('CREATE TABLE turns(seq INTEGER PRIMARY KEY, id TEXT, value TEXT)'));
  createPrecisionBackup(noSettingsHome, 'empty');
  database(noSettingsDaily, db => {
    db.exec('CREATE TABLE worker_decision_events(work_ref TEXT, conversation_id TEXT, decision_id TEXT, value TEXT)');
    db.exec("INSERT INTO worker_decision_events VALUES('JW-1','c1','d1','{}')");
  });
  assert.throws(() => restorePrecisionBackup(noSettingsHome, 'empty'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // A dependent table write (e.g. matter_constraints) blocks pre-v2 attestation exemption too.
  const second = setupPreV2();
  new Store(second.daily).close();
  database(second.daily, db => db.exec("INSERT INTO matter_constraints(matter_id,created_at,digest,value,signature) VALUES('m1','2026-12-28T00:00:00Z','d1','{}','s1')"));
  assert.throws(() => restorePrecisionBackup(second.home, 'pre-v2'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
});

test('rollback ignores native-host startup session/title events while blocking real events, malformed/NULL JSON and gateway events table edits', t => {
  const home = temporary(t), { state } = profile(home);
  const nativeDb = join(dirname(state), 'superjarvis/instances/root/state/native-host.sqlite');
  const gatewayDb = join(dirname(state), 'organization-gateway.sqlite');
  database(nativeDb, db => {
    db.exec('CREATE TABLE events(seq INTEGER, value TEXT);');
    db.prepare('INSERT INTO events VALUES(?, ?)').run(1, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'turn/start' } }));
  });
  database(gatewayDb, db => {
    db.exec('CREATE TABLE events(id TEXT PRIMARY KEY, semantic_key TEXT, value TEXT NOT NULL);');
  });
  createPrecisionBackup(home, 'before-startup');

  // Native host startup records a realistic non-empty 'restored' envelope (including nested source.kind/content[].type) and 'session/title' event -> rollback succeeds.
  database(nativeDb, db => {
    db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({
      kind: 'restored',
      sessionId: 'orch-1',
      status: 'idle',
      events: [
        { kind: 'event', type: 'turn/start', source: { kind: 'user' }, content: [{ type: 'text', text: '"kind":"x","type":"y"' }] },
        { kind: 'event', type: 'user/message', reason: { kind: 'replay' }, content: [{ type: 'output_text', text: 'ok' }] },
      ],
    }));
    db.prepare('INSERT INTO events VALUES(?, ?)').run(3, JSON.stringify({
      kind: 'event',
      sessionId: 'orch-1',
      event: { type: 'session/title', data: { title: 'dsh "kind": "x", "type": "y"' } },
    }));
  });
  restorePrecisionBackup(home, 'before-startup');
  assert.equal(database(nativeDb, db => db.prepare('SELECT count(*) AS c FROM events').get().c), 1);

  // Real events, missing/null kind/type, scalar/malformed JSON, duplicate JSON keys (including \uXXXX escapes), and non-integer/NULL seq all fail closed with SELF_UPDATE_NEWER_RECORDS.
  for (const [seqVal, raw] of [
    [2, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'user/message' } })],
    [2, JSON.stringify({ sessionId: 'orch-1', event: { type: 'user/message' } })],
    [2, JSON.stringify({ kind: null, sessionId: 'orch-1', event: { type: 'user/message' } })],
    [2, JSON.stringify({ kind: 'event', sessionId: 'orch-1' })],
    [2, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: null } })],
    [2, '123'],
    [2, '{bad'],
    [2, '{"kind":"restored","sessionId":"orch-1","events":[],"kind":"event","event":{"type":"user/message"}}'],
    [2, '{"kind":"restored","sessionId":"orch-1","events":[],"event":{"type":"session/title"},"event":{"type":"user/message"}}'],
    [2, '{"kind":"event","sessionId":"orch-1","event":{"type":"session/title","\\u0074ype":"user/message"}}'],
    [1.5, JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] })],
    ['abc', JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] })],
    [null, JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] })],
  ]) {
    database(nativeDb, db => {
      db.exec("DELETE FROM events WHERE seq IS NULL OR typeof(seq) != 'integer' OR seq > 1");
      db.prepare('INSERT INTO events VALUES(?, ?)').run(seqVal, raw);
    });
    assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' }, String(raw));
  }

  // Gateway events(id, semantic_key, ...) has no seq or fails native shape guard and remains strictly protected against any insert.
  database(nativeDb, db => db.exec("DELETE FROM events WHERE seq IS NULL OR typeof(seq) != 'integer' OR seq > 1"));
  database(gatewayDb, db => db.prepare('INSERT INTO events VALUES(?,?,?)').run('evt-1', 'sk-1', JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'session/title' } })));
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Schema mismatch between empty gateway events(id, semantic_key, value) in backup and native events(seq, value) startup-only row in live fails closed.
  database(gatewayDb, db => {
    db.exec('DROP TABLE events; CREATE TABLE events(seq INTEGER PRIMARY KEY, value TEXT NOT NULL);');
    db.prepare('INSERT INTO events VALUES(?, ?)').run(1, JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] }));
  });
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
});

test('rollback verifies sibling native-host startup events when orchestrator transport cursor advances', t => {
  const home = temporary(t);
  const { state } = profile(home);
  const rootDir = join(dirname(state), 'superjarvis/instances/root/state');
  const orchDb = join(rootDir, 'orchestrator.sqlite');
  const nativeDb = join(rootDir, 'native-host.sqlite');
  const unconsumedDir = join(dirname(state), 'superjarvis/instances/unconsumed/state');
  const unconsumedOrch = join(unconsumedDir, 'orchestrator.sqlite');
  const unconsumedNative = join(unconsumedDir, 'native-host.sqlite');
  const standaloneDb = join(dirname(state), 'superjarvis/instances/lonely/state/orchestrator.sqlite');

  database(orchDb, db => {
    db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO kv VALUES(?, ?)').run('native-transport:events:root', '1');
    db.prepare('INSERT INTO kv VALUES(?, ?)').run('other-key', '"keep"');
  });
  database(nativeDb, db => {
    db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO events VALUES(?, ?)').run(1, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'user/message' } }));
  });
  database(unconsumedOrch, db => {
    db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO kv VALUES(?, ?)').run('native-transport:events:unconsumed', '1');
  });
  database(unconsumedNative, db => {
    db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO events VALUES(?, ?)').run(1, JSON.stringify({ kind: 'event', sessionId: 'orch-u', event: { type: 'user/message' } }));
    db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({ kind: 'restored', sessionId: 'orch-u', events: [] }));
  });
  database(standaloneDb, db => {
    db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO kv VALUES(?, ?)').run('native-transport:events:lonely', '1');
  });
  createPrecisionBackup(home, 'before-startup');

  // Positive: cursor 1 -> 3 backed by contiguous seq 2 (non-empty restored) and seq 3 (session/title) in sibling native-host.sqlite restores cleanly.
  database(nativeDb, db => {
    db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({
      kind: 'restored',
      sessionId: 'orch-1',
      events: [{ type: 'turn/start', source: { kind: 'user' }, content: [{ type: 'text', text: 'ok' }] }],
    }));
    db.prepare('INSERT INTO events VALUES(?, ?)').run(3, JSON.stringify({
      kind: 'event',
      sessionId: 'orch-1',
      event: { type: 'session/title', data: { title: 'dsh' } },
    }));
  });
  database(orchDb, db => {
    db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('3', 'native-transport:events:root');
  });
  restorePrecisionBackup(home, 'before-startup');
  assert.equal(database(orchDb, db => db.prepare("SELECT value FROM kv WHERE key = 'native-transport:events:root'").get().value), '1');
  assert.equal(database(nativeDb, db => db.prepare('SELECT count(*) AS c FROM events').get().c), 1);

  const resetRoot = () => {
    database(nativeDb, db => db.exec('DELETE FROM events WHERE seq > 1'));
    database(orchDb, db => {
      db.exec("DELETE FROM kv WHERE key NOT IN ('native-transport:events:root', 'other-key')");
      db.prepare('INSERT OR REPLACE INTO kv VALUES(?, ?)').run('native-transport:events:root', '1');
      db.prepare('INSERT OR REPLACE INTO kv VALUES(?, ?)').run('other-key', '"keep"');
    });
  };

  // Negative 1: cursor jumps past available events (1 -> 4 when only seq 2..3 exist).
  database(nativeDb, db => {
    db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] }));
    db.prepare('INSERT INTO events VALUES(?, ?)').run(3, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'session/title' } }));
  });
  database(orchDb, db => db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('4', 'native-transport:events:root'));
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Negative 2: event seq 2 is a real user/message while cursor moves 1 -> 2.
  resetRoot();
  database(nativeDb, db => db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'user/message' } })));
  database(orchDb, db => db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('2', 'native-transport:events:root'));
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Negative 3: cursor backwards ('0'), non-canonical ('03', '3.0', 'abc'), or cursor row deleted.
  resetRoot();
  database(nativeDb, db => {
    db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] }));
    db.prepare('INSERT INTO events VALUES(?, ?)').run(3, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'session/title' } }));
  });
  for (const badVal of ['0', '03', '3.0', 'abc']) {
    database(orchDb, db => db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(badVal, 'native-transport:events:root'));
    assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' }, badVal);
  }
  database(orchDb, db => db.exec("DELETE FROM kv WHERE key = 'native-transport:events:root'"));
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Negative 4: unrelated kv row modified alongside valid cursor advance 1 -> 3.
  resetRoot();
  database(nativeDb, db => {
    db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] }));
    db.prepare('INSERT INTO events VALUES(?, ?)').run(3, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'session/title' } }));
  });
  database(orchDb, db => {
    db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('3', 'native-transport:events:root');
    db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('"mutated"', 'other-key');
  });
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Negative 5: extra rogue cursor key injected alongside root cursor advance.
  resetRoot();
  database(nativeDb, db => {
    db.prepare('INSERT INTO events VALUES(?, ?)').run(2, JSON.stringify({ kind: 'restored', sessionId: 'orch-1', events: [] }));
    db.prepare('INSERT INTO events VALUES(?, ?)').run(3, JSON.stringify({ kind: 'event', sessionId: 'orch-1', event: { type: 'session/title' } }));
  });
  database(orchDb, db => {
    db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('3', 'native-transport:events:root');
    db.prepare('INSERT INTO kv VALUES(?, ?)').run('native-transport:events:rogue', '3');
  });
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Negative 6: backup already had unconsumed seq 2 in sibling native-host.sqlite when cursor advances 1 -> 2.
  resetRoot();
  database(unconsumedOrch, db => db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('2', 'native-transport:events:unconsumed'));
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });

  // Negative 7: standalone orchestrator.sqlite without sibling native-host.sqlite advances cursor 1 -> 2.
  database(unconsumedOrch, db => db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('1', 'native-transport:events:unconsumed'));
  database(standaloneDb, db => db.prepare('UPDATE kv SET value = ? WHERE key = ?').run('2', 'native-transport:events:lonely'));
  assert.throws(() => restorePrecisionBackup(home, 'before-startup'), { status: 409, code: 'SELF_UPDATE_NEWER_RECORDS' });
});

test('managed update succeeds when idle pre-update running children remain stopped, and rolls back when restorable child fails', async t => {
  for (const scenario of ['idle-stays-stopped', 'restorable-child-blocked']) {
    const f = updateFixture(t);
    const processes = join(dirname(f.state), 'superjarvis/processes.json');
    const rootDir = dirname(processes);
    const nodes = [
      { id: 'root', parent: null, kind: 'root' },
      { id: 'parent', parent: 'root', kind: 'instance' },
      { id: 'busy', parent: 'parent', kind: 'instance' },
      { id: 'idle', parent: 'root', kind: 'instance' },
    ];
    for (const { id } of nodes.slice(1)) {
      const stateDir = join(rootDir, 'instances', id, 'state');
      writeJsonAtomic(join(stateDir, 'child-runtime-intent.json'), {
        version: 1, instanceId: id, explicitlyStopped: false, at: '2026-12-30T00:00:00Z',
      });
      database(join(stateDir, 'orchestrator.sqlite'), db => {
        db.exec('CREATE TABLE IF NOT EXISTS ticket(id TEXT PRIMARY KEY, open INTEGER); CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT);');
        if (id === 'busy') db.prepare('INSERT OR REPLACE INTO ticket VALUES(?, 1)').run('t-busy');
      });
    }
    writeJsonAtomic(join(rootDir, 'system-config.json'), { nodes });
    writeJsonAtomic(join(rootDir, 'root-runtime-intent.json'), {
      version: 1, instanceId: 'root', desiredRunning: true, confirmed: true, at: '2026-12-30T00:00:00Z',
    });
    let pid = 100, alive = true, clock = 0;
    const runtime = join(f.home, 'runtime.json');
    const writeProcs = (instances, hostPid = readJson(runtime)?.pid ?? pid) => writeJsonAtomic(processes, { hostPid, instances });
    writeProcs(nodes.map(n => child(n.id)));
    const result = await runUpdateTransaction(f.home, createTransaction(f.home, {
      mode: 'immediate', fromReleaseId: detectRunningRelease(f.home).releaseId, targetReleaseId: 'candidate',
    }).id, {
      nodePath: process.execPath, now: () => clock, delay: async ms => { clock += ms; },
      minSoakMs: 0, pollMs: 1, verifyTimeoutMs: 50, releaseTimeoutMs: 40,
      isPidAlive: id => alive && id === pid,
      stopService: async () => {
        alive = false;
        rmSync(runtime, { force: true });
        writeProcs([]);
        return { status: 'stopped' };
      },
      startService: async (_, { onSpawn }) => {
        alive = true;
        onSpawn({ pid: ++pid, kill() { alive = false; } });
        writeJsonAtomic(runtime, { pid });
        return { status: 'started', pid };
      },
      fetchImpl: async url => {
        if (!url.endsWith('api/health')) return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
        const releasing = readJson(f.paths.transactionFile).phase === 'releasing';
        if (pid === 101 && releasing) {
          if (scenario === 'idle-stays-stopped') {
            writeProcs([child('root'), child('parent'), child('busy'), { instanceId: 'idle', phase: 'stopped', sleepReason: 'idle' }]);
          } else {
            writeProcs([child('root'), child('parent'), child('busy', 'blocked'), { instanceId: 'idle', phase: 'stopped' }]);
          }
        } else {
          writeProcs([child('root'), child('parent'), child('busy'), { instanceId: 'idle', phase: 'stopped', sleepReason: 'idle' }]);
        }
        return Response.json({ ready: true, pid, ...(pid === 101 && { releaseId: 'candidate', verificationState: releasing ? 'ready' : 'verifying' }) });
      },
    });
    assert.equal(result.phase, scenario === 'idle-stays-stopped' ? 'completed' : 'rolled_back', result.error);
    if (scenario === 'restorable-child-blocked') assert.match(result.error, /部门 busy 启动失败/);
  }
});

test('recoverInterruptedUpdate handles persisted, tx, and in-memory releaseFailed needsRestart triggers independently while sparing healthy or legacy owners', async t => {
  for (const mode of ['state-needs-recovery', 'last-result-needs-recovery', 'tx-result-needs-recovery', 'in-memory-release-failed', 'wrong-pid-failed-probe', 'healthy-split-false', 'legacy-needs-recovery']) {
    const f = updateFixture(t);
    const processes = join(dirname(f.state), 'superjarvis/processes.json');
    const rootDir = dirname(processes);
    const nodes = [
      { id: 'root', parent: null, kind: 'root' },
      { id: 'busy', parent: 'root', kind: 'instance' },
      { id: 'idle', parent: 'root', kind: 'instance' },
    ];
    for (const { id } of nodes.slice(1)) {
      const stateDir = join(rootDir, 'instances', id, 'state');
      writeJsonAtomic(join(stateDir, 'child-runtime-intent.json'), {
        version: 1, instanceId: id, explicitlyStopped: false, at: '2026-12-30T00:00:00Z',
      });
      database(join(stateDir, 'orchestrator.sqlite'), db => {
        db.exec('CREATE TABLE IF NOT EXISTS ticket(id TEXT PRIMARY KEY, open INTEGER); CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT);');
        if (id === 'busy') db.prepare('INSERT OR REPLACE INTO ticket VALUES(?, 1)').run('t-busy');
      });
    }
    writeJsonAtomic(join(rootDir, 'system-config.json'), { nodes });
    writeJsonAtomic(join(rootDir, 'root-runtime-intent.json'), {
      version: 1, instanceId: 'root', desiredRunning: true, confirmed: true, at: '2026-12-30T00:00:00Z',
    });

    let pid = 100, alive = true, stopCalls = 0, startCalls = 0, healthCalls = 0;
    const runtime = join(f.home, 'runtime.json');
    const writeProcs = (instances, hostPid = readJson(runtime)?.pid ?? pid) => writeJsonAtomic(processes, { hostPid, instances });
    writeProcs([child('root'), child('busy'), { instanceId: 'idle', phase: 'stopped', sleepReason: 'idle' }]);

    let currentReleaseId;
    if (mode !== 'legacy-needs-recovery') {
      const applied = await f.apply({
        fetchImpl: async url => {
          writeProcs([child('root'), child('busy'), { instanceId: 'idle', phase: 'stopped', sleepReason: 'idle' }]);
          return f.ops.fetchImpl(url);
        },
      });
      assert.equal(applied.phase, 'completed', applied.error);
      pid = readJson(runtime).pid;
      currentReleaseId = 'candidate';
      const snap2 = join(f.paths.releasesDir, 'candidate-2/snapshot');
      writeJsonAtomic(join(snap2, 'package.json'), { name: 'dsh-superagent' });
      const manifest2 = {
        releaseId: 'candidate-2', stagedFromReleaseId: 'candidate', snapshotPath: snap2,
        integritySha256: computeSnapshotIntegrity(snap2),
      };
      writeJsonAtomic(join(dirname(snap2), 'release-manifest.json'), manifest2);
      registerStagedRelease(f.home, manifest2);
    } else {
      currentReleaseId = detectRunningRelease(f.home).releaseId;
    }

    const backupId = 'backup-managed-recover';
    createPrecisionBackup(f.home, backupId, { fromReleaseId: currentReleaseId });
    const tx = createTransaction(f.home, {
      mode: 'immediate', fromReleaseId: currentReleaseId,
      targetReleaseId: mode === 'legacy-needs-recovery' ? 'candidate' : 'candidate-2',
    });
    const interruptedTx = {
      ...tx,
      phase: 'failed',
      interruptedPhase: 'releasing',
      backupId,
      restoredBackupId: backupId,
      expectedChildren: ['busy', 'idle'],
      result: { txId: tx.id, status: 'failed', needsRecovery: mode === 'tx-result-needs-recovery' },
    };
    writeJsonAtomic(f.paths.transactionFile, interruptedTx);
    const savedState = readJson(f.paths.stateFile);
    writeJsonAtomic(f.paths.stateFile, {
      ...savedState,
      currentReleaseId,
      needsRecovery: mode === 'state-needs-recovery' || mode === 'legacy-needs-recovery',
      ...(mode === 'last-result-needs-recovery'
        ? { lastResult: { txId: tx.id, status: 'failed', needsRecovery: true } }
        : { lastResult: { txId: tx.id, status: 'failed', needsRecovery: false } }),
    });

    const recovered = await recoverInterruptedUpdate(f.home, {
      nodePath: process.execPath,
      minSoakMs: 0,
      pollMs: 1,
      verifyTimeoutMs: 100,
      isPidAlive: id => alive && id === pid,
      inspectState: async () => ({ status: alive ? 'running' : 'stopped', pid }),
      stopService: async () => {
        stopCalls++;
        alive = false;
        rmSync(runtime, { force: true });
        writeProcs([]);
        return { status: 'stopped' };
      },
      startService: async (_, { onSpawn }) => {
        startCalls++;
        alive = true;
        onSpawn({ pid: ++pid, kill() { alive = false; } });
        writeJsonAtomic(runtime, { pid });
        writeProcs([child('root'), child('busy'), { instanceId: 'idle', phase: 'stopped', sleepReason: 'idle' }]);
        return { status: 'started', pid };
      },
      fetchImpl: async url => {
        if (!url.endsWith('api/health')) return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
        healthCalls++;
        if (stopCalls === 0 && mode === 'in-memory-release-failed') {
          return Response.json({ ready: true, pid, releaseId: currentReleaseId, verificationState: 'failed', needsRecovery: true });
        }
        if (healthCalls === 1 && mode === 'wrong-pid-failed-probe') {
          return Response.json({ ready: true, pid: pid + 999, releaseId: currentReleaseId, verificationState: 'failed', needsRecovery: true });
        }
        if (mode === 'healthy-split-false') {
          // Simulate real SelfUpdateService reading persisted state.json; pre-probe must run before state.needsRecovery = true is written.
          const currentState = readJson(f.paths.stateFile);
          const rec = currentState?.needsRecovery === true || currentState?.lastResult?.needsRecovery === true;
          return Response.json({ ready: true, pid, releaseId: currentReleaseId, verificationState: rec ? 'failed' : 'ready', needsRecovery: rec });
        }
        return Response.json({ ready: true, pid, releaseId: currentReleaseId, verificationState: 'ready', needsRecovery: false });
      },
    });
    const expectsRestart = !['healthy-split-false', 'wrong-pid-failed-probe', 'legacy-needs-recovery'].includes(mode);
    assert.equal(stopCalls, expectsRestart ? 1 : 0, mode);
    assert.equal(startCalls, expectsRestart ? 1 : 0, mode);
    assert.equal(recovered.status, 'recovered', mode);
    assert.equal(recovered.needsRecovery, false, mode);
    assert.equal(readJson(f.paths.stateFile).needsRecovery, false, mode);
  }
});
