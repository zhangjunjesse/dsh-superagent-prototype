import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  acquireDependencyLease, dependencyLinkType, ensureSharedDependencyStore,
  pruneDependencyStore, verifyDependencyLease,
} from './dsh/dependency-store.mjs';
import { assembleSnapshot } from './dsh/self-update-stage.mjs';
import {
  atomicSwitchReleaseLink, computeSnapshotIntegrity, createTransaction, detectRunningRelease,
  finishTransaction, pruneOldReleasesAndBackups, readJson, readSelfUpdateState,
  registerStagedRelease, resolveSelfUpdatePaths, writeJsonAtomic,
} from './dsh/self-update.mjs';

const { packageManager } = readJson(new URL('../package.json', import.meta.url));
const pkg = 'sj-dependency-probe';
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const modules = release => join(release.snapshotPath, 'node_modules');
const run = release => execFileSync(process.execPath, [join(release.snapshotPath, 'lib/main.cjs')], {
  encoding: 'utf8', timeout: 30_000,
});
const pnpm = (cwd, flag) => execFileSync('pnpm', ['install', '--offline', flag], {
  cwd, timeout: 60_000, env: { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH },
});

function repository(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sj-shared-deps-')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  for (const [name, value] of Object.entries({ CI: 'true', pnpm_config_offline: 'true', NO_UPDATE_NOTIFIER: '1' })) {
    const prior = process.env[name];
    process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
  const { rootDir, releasesDir } = resolveSelfUpdatePaths(home);
  const source = join(home, 'source');
  const local = join(source, 'lib', pkg);
  const lock = join(source, 'pnpm-lock.yaml');
  const sourceBody = join(local, 'index.cjs');
  mkdirSync(releasesDir, { recursive: true });
  const store = ensureSharedDependencyStore(rootDir);
  const cache = release => join(store, release.dependencyKey);
  const snapshot = id => join(releasesDir, id, 'snapshot');
  mkdirSync(join(source, 'scripts'), { recursive: true });
  for (const name of ['self-update-stage.mjs', 'self-update-control.mjs']) {
    copyFileSync(new URL('../scripts/' + name, import.meta.url), join(source, 'scripts', name));
  }
  writeJsonAtomic(join(local, 'package.json'), { name: pkg, version: '1.0.0', main: 'index.cjs' });
  writeFileSync(sourceBody, "module.exports = 'alpha';");
  writeFileSync(join(source, 'package.json'), JSON.stringify({
    name: 'dsh-superagent', version: '1.0.0', files: ['lib'], packageManager,
    dependencies: { [pkg]: 'file:lib/' + pkg },
    scripts: { postinstall: 'node lib/' + pkg + '/record-install.cjs' },
  }));
  // Count actual installs outside the hashed entry. A cache hit must not run
  // the installer again, regardless of how fast the machine happens to be.
  writeFileSync(join(local, 'record-install.cjs'), [
    "const { basename, join } = require('node:path');",
    "require('node:fs').appendFileSync(join(process.cwd(), '..', 'installs.log'), basename(process.cwd()) + '\\n');",
  ].join('\n'));
  const installs = () => readFileSync(join(store, 'installs.log'), 'utf8').trim().split('\n').map(name => {
    assert.match(name, /^[a-f0-9]{64}\.staging-\d+-[a-f0-9-]+$/);
    return name.slice(0, 64);
  });
  pnpm(source, '--lockfile-only');

  function assemble(releaseId) {
    const snapshotPath = snapshot(releaseId);
    mkdirSync(dirname(snapshotPath));
    writeFileSync(join(source, 'lib/main.cjs'),
      'process.stdout.write(' + JSON.stringify(releaseId + '/') + ' + require("' + pkg + '"));');
    const current = detectRunningRelease(home);
    const info = assembleSnapshot(source, snapshotPath, current, process.execPath, { rootDir, releaseId });
    const integritySha256 = computeSnapshotIntegrity(snapshotPath);
    const release = { releaseId, snapshotPath, ...info, integritySha256,
      stagedFromReleaseId: current?.releaseId ?? null };
    verifyDependencyLease(rootDir, release);
    writeJsonAtomic(join(dirname(snapshotPath), 'release-manifest.json'), release);
    return release;
  }
  // Reopen the journal on each check. The counters returned by earlier
  // assemblies are snapshots and cannot prove that ownership survived GC.
  function owners(release, ids) {
    const db = new DatabaseSync(join(store, 'leases.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT * FROM dependencies WHERE key=?').get(release.dependencyKey);
      const live = db.prepare('SELECT releaseId FROM dependencyLeases WHERE key=? ORDER BY releaseId')
        .all(release.dependencyKey).map(x => x.releaseId);
      assert.deepEqual(live, ids.toSorted());
      assert.equal(existsSync(cache(release)), ids.length > 0);
      if (!ids.length) return assert.equal(row, undefined);
      assert.equal(row.referenceCount, ids.length);
      assert.equal(row.digest, release.dependencyDigest);
      assert.deepEqual(JSON.parse(row.identity), release.dependencyIdentity);
    } finally { db.close(); }
  }
  return { home, rootDir, source, sourceBody, lock, cache, snapshot, assemble, owners, installs };
}

function installFixture(t) {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'sj-crash-install-')));
  t.after(() => rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 }));
  const releaseId = 'retry', snapshotPath = join(rootDir, 'releases', releaseId, 'snapshot');
  writeJsonAtomic(join(snapshotPath, 'package.json'), { name: 'retry', packageManager });
  writeFileSync(join(snapshotPath, 'pnpm-lock.yaml'), 'lock');
  const store = ensureSharedDependencyStore(rootDir);
  const dirs = () => readdirSync(store, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  const install = entry => {
    const final = entry.split('.staging-')[0];
    assert.equal(existsSync(final), false);
    mkdirSync(join(entry, 'node_modules'));
    mkdirSync(join(entry, 'local'));
    writeFileSync(join(entry, 'local/data'), 'complete');
    symlinkSync(join(entry, 'local'), join(entry, 'node_modules/probe'), dependencyLinkType());
  };
  const acquire = () => ({ releaseId, snapshotPath, ...acquireDependencyLease({ rootDir, releaseId, install }) });
  return { rootDir, store, releaseId, snapshotPath, dirs, acquire };
}

test('an installer dying during install and again after rename leaves no lease or link and the same release retries', t => {
  const { rootDir, store, releaseId, snapshotPath, dirs, acquire } = installFixture(t);
  function crash(phase) {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { DatabaseSync } from 'node:sqlite';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { acquireDependencyLease } from ${JSON.stringify(new URL('./dsh/dependency-store.mjs', import.meta.url).href)};
      const [rootDir, releaseId, phase] = process.argv.slice(1);
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (phase === 'commit' && sql === 'COMMIT') process.exit(74);
        return exec.call(this, sql);
      };
      acquireDependencyLease({ rootDir, releaseId, install(entry) {
        mkdirSync(join(entry, 'node_modules'));
        writeFileSync(join(entry, 'node_modules/incomplete'), 'interrupted');
        if (phase === 'install') process.exit(73);
      } });
    `, rootDir, releaseId, phase], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(child.status, phase === 'install' ? 73 : 74, child.stderr);
    assert.equal(lstatSync(join(snapshotPath, 'node_modules'), { throwIfNoEntry: false }), undefined);
    ensureSharedDependencyStore(rootDir, db => {
      for (const table of ['dependencies', 'dependencyLeases']) assert.deepEqual(db.prepare('SELECT * FROM ' + table).all(), []);
    });
  }
  crash('install');
  const [staged] = dirs();
  assert.match(staged, /^[a-f0-9]{64}\.staging-\d+-[a-f0-9-]+$/);
  crash('commit');
  const key = staged.slice(0, 64);
  assert.deepEqual(dirs(), [key]);
  const retry = acquire();
  assert.equal(retry.dependencyKey, key);
  assert.equal(retry.referenceCount, 1);
  assert.equal(retry.dependencyMode, 'installed');
  assert.equal(existsSync(join(modules(retry), 'incomplete')), false);
  assert.equal(realpathSync(join(modules(retry), 'probe')), join(store, key, 'local'));
  verifyDependencyLease(rootDir, retry);
  assert.equal(acquire().dependencyMode, 'shared');
  assert.deepEqual(dirs(), [key]);
});

test('a deferred SQLite failure at commit removes the published install and keeps the snapshot retryable', t => {
  const { rootDir, dirs, snapshotPath, acquire } = installFixture(t);
  ensureSharedDependencyStore(rootDir, db => db.exec(`
    CREATE TABLE rejectLease (absent TEXT REFERENCES dependencies(key) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER rejectInstall AFTER INSERT ON dependencyLeases
      BEGIN INSERT INTO rejectLease VALUES ('missing'); END;`));
  assert.throws(acquire, /FOREIGN KEY constraint failed/);
  assert.deepEqual(dirs(), []);
  assert.equal(lstatSync(join(snapshotPath, 'node_modules'), { throwIfNoEntry: false }), undefined);
  ensureSharedDependencyStore(rootDir, db => {
    assert.deepEqual(db.prepare('SELECT * FROM dependencies').all(), []);
    assert.deepEqual(db.prepare('SELECT * FROM dependencyLeases').all(), []);
    db.exec('DROP TRIGGER rejectInstall; DROP TABLE rejectLease');
  });
  verifyDependencyLease(rootDir, acquire());
});

test('SQLite initiating its own rollback leaves no untracked dependency directory', t => {
  const { rootDir, dirs, acquire } = installFixture(t);
  ensureSharedDependencyStore(rootDir, db => db.exec(`
    CREATE TRIGGER rejectInstall AFTER INSERT ON dependencies
      BEGIN SELECT RAISE(ROLLBACK, 'cancelled install'); END;`));
  assert.throws(acquire, /cancelled install/);
  assert.deepEqual(dirs(), []);
  ensureSharedDependencyStore(rootDir, db => db.exec('DROP TRIGGER rejectInstall'));
  verifyDependencyLease(rootDir, acquire());
});

test('failed retirement keeps the original bytes until the lease deletion commits', t => {
  const { rootDir, dirs, acquire } = installFixture(t);
  const release = acquire();
  rmSync(dirname(release.snapshotPath), { recursive: true });
  ensureSharedDependencyStore(rootDir, db => db.exec(`
    CREATE TRIGGER rejectRetirement AFTER DELETE ON dependencies
      BEGIN SELECT RAISE(ABORT, 'retirement failed'); END;`));
  assert.throws(() => pruneDependencyStore(rootDir), /retirement failed/);
  assert.deepEqual(dirs(), [release.dependencyKey]);
  ensureSharedDependencyStore(rootDir, db => {
    assert.equal(db.prepare('SELECT referenceCount FROM dependencies').get().referenceCount, 1);
    db.exec('DROP TRIGGER rejectRetirement');
  });
  pruneDependencyStore(rootDir);
  assert.deepEqual(dirs(), []);
});

test('prune reclaims only orphan installs under the writer lock and never follows a redirected cache path', t => {
  const { rootDir, store, acquire } = installFixture(t);
  const active = acquire();
  const target = join(rootDir, 'unmanaged'), redirect = join(store, 'd'.repeat(64));
  mkdirSync(target);
  symlinkSync(target, redirect, dependencyLinkType());
  const linked = join(store, 'a'.repeat(64), 'node_modules');
  const snapshot = join(rootDir, 'releases/rollback/snapshot');
  mkdirSync(linked, { recursive: true });
  mkdirSync(snapshot, { recursive: true });
  symlinkSync(linked, join(snapshot, 'node_modules'), dependencyLinkType());
  const leftovers = ['b'.repeat(64), 'c'.repeat(64) + '.staging-881-dead', '.staging-99-crash'];
  for (const name of leftovers) mkdirSync(join(store, name));
  ensureSharedDependencyStore(rootDir, () => pruneDependencyStore(rootDir));
  for (const name of leftovers) assert.ok(existsSync(join(store, name)));
  pruneDependencyStore(rootDir);
  for (const name of leftovers) assert.equal(existsSync(join(store, name)), false);
  assert.ok(existsSync(linked));
  assert.equal(realpathSync(redirect), target);
  verifyDependencyLease(rootDir, active);
  unlinkSync(join(snapshot, 'node_modules'));
  pruneDependencyStore(rootDir);
  assert.equal(existsSync(linked), false);
});

test('staging reuses one frozen install across releases and GC follows the active and rollback links through two rotations', t => {
  const { home, sourceBody, lock, assemble, owners, cache, installs } = repository(t);
  function select(release) {
    registerStagedRelease(home, release);
    const tx = createTransaction(home, { targetReleaseId: release.releaseId });
    atomicSwitchReleaseLink(home, release.snapshotPath);
    finishTransaction(home, tx.id, { status: 'completed' });
    assert.equal(detectRunningRelease(home).releaseId, release.releaseId);
    pruneOldReleasesAndBackups(home, { keepReleases: 0 });
    const state = readSelfUpdateState(home);
    assert.equal(state.current.releaseId, release.releaseId);
    assert.equal(state.previous.releaseId, tx.fromReleaseId);
    assert.deepEqual(state.staged, []);
  }
  const first = assemble('release-a');
  atomicSwitchReleaseLink(home, first.snapshotPath);
  const start = performance.now();
  const second = assemble('release-b');
  t.diagnostic('Warm snapshot assembly (ms) ' + (performance.now() - start).toFixed(2));
  assert.equal(first.dependencyMode, 'installed');
  assert.equal(second.dependencyMode, 'shared');
  assert.notEqual(first.integritySha256, second.integritySha256);
  assert.equal(first.dependencyKey, second.dependencyKey);
  assert.equal(second.referenceCount, 2);
  assert.deepEqual(installs(), [first.dependencyKey]);
  select(second);
  owners(first, ['release-a', 'release-b']);
  for (const item of [first, second]) {
    assert.ok(lstatSync(modules(item)).isSymbolicLink());
    assert.equal(realpathSync(modules(item)), join(cache(first), 'node_modules'));
    assert.equal(run(item), item.releaseId + '/alpha');
  }
  // Local package contents can change independently of the lock and package version.
  writeFileSync(sourceBody, "module.exports = 'bravo';");
  const third = assemble('release-c');
  assert.equal(sha256(lock), first.dependencyIdentity.lockHash);
  assert.deepEqual(third.dependencyIdentity, first.dependencyIdentity);
  assert.notEqual(third.dependencyKey, first.dependencyKey);
  select(third);
  assert.equal(existsSync(first.snapshotPath), false);
  owners(first, ['release-b']);
  owners(third, ['release-c']);
  assert.equal(run(second), 'release-b/alpha');
  assert.equal(run(third), 'release-c/bravo');
  const fourth = assemble('release-d');
  select(fourth);
  owners(first, []);
  owners(third, ['release-c', 'release-d']);
  assert.deepEqual(installs(), [first.dependencyKey, third.dependencyKey]);
  assert.equal(run(third), 'release-c/bravo');
  assert.equal(run(fourth), 'release-d/bravo');
});

test('changing exactly one runtime field or the lock bytes isolates installations and matching inputs reuse each lease', t => {
  const { rootDir, source, lock, snapshot, assemble, owners, installs } = repository(t);
  const base = assemble('original');
  const identity = { lockHash: sha256(lock), platform: process.platform, arch: process.arch,
    nodeAbi: process.versions.modules, packageManager };
  assert.deepEqual(base.dependencyIdentity, identity);
  const variants = {
    nodeAbi: String(Number(identity.nodeAbi) + 1), platform: process.platform === 'linux' ? 'darwin' : 'linux',
    arch: process.arch === 'arm64' ? 'x64' : 'arm64', packageManager: packageManager + '-other', lockHash: null,
  };
  const keys = [base.dependencyKey];
  for (const [field, value] of Object.entries(variants)) {
    const runtime = field === 'lockHash' ? {} : { [field]: value };
    const releases = ['first', 'second'].map(suffix => {
      const releaseId = field + '-' + suffix;
      const snapshotPath = snapshot(releaseId);
      cpSync(source, snapshotPath, { recursive: true });
      if (field === 'lockHash') writeFileSync(join(snapshotPath, 'pnpm-lock.yaml'), '\n# alternate lock\n', { flag: 'a' });
      const lease = acquireDependencyLease({ rootDir, releaseId, runtime,
        install: entry => pnpm(entry, '--frozen-lockfile') });
      assert.deepEqual(lease.dependencyIdentity, { ...identity, [field]: value ?? sha256(join(snapshotPath, 'pnpm-lock.yaml')) });
      const release = { releaseId, snapshotPath, ...lease };
      if (field === 'lockHash') verifyDependencyLease(rootDir, release);
      else assert.throws(() => verifyDependencyLease(rootDir, release), /共享依赖/);
      return release;
    });
    assert.deepEqual(releases.map(item => item.dependencyMode), ['installed', 'shared']);
    assert.equal(realpathSync(modules(releases[0])), realpathSync(modules(releases[1])));
    owners(releases[0], releases.map(item => item.releaseId));
    keys.push(releases[0].dependencyKey);
  }
  assert.equal(new Set(keys).size, 6);
  assert.deepEqual(installs(), keys);
  owners(base, ['original']);
});

test('lease repair recreates a missing link but refuses a redirected link even when its files are identical', t => {
  const { rootDir, home, cache, assemble, owners, installs } = repository(t);
  const release = assemble('linked');
  const link = modules(release);
  assert.equal(dependencyLinkType('win32'), 'junction');
  assert.equal(dependencyLinkType('linux'), 'dir');
  assert.equal(dependencyLinkType('darwin'), 'dir');
  const repair = () => acquireDependencyLease({ rootDir, releaseId: release.releaseId,
    install: () => assert.fail('Link repair attempted to reinstall a valid dependency') });
  unlinkSync(link);
  assert.throws(() => registerStagedRelease(home, release), /共享依赖/);
  assert.equal(repair().referenceCount, 1);
  assert.equal(run(release), 'linked/alpha');
  const redirect = join(home, 'unmanaged');
  cpSync(cache(release), redirect, { recursive: true, dereference: true });
  unlinkSync(link);
  symlinkSync(join(redirect, 'node_modules'), link, dependencyLinkType());
  assert.throws(() => verifyDependencyLease(rootDir, release), /共享依赖/);
  assert.throws(repair, /共享依赖/);
  assert.equal(realpathSync(link), join(redirect, 'node_modules'));
  unlinkSync(link);
  assert.equal(repair().dependencyMode, 'shared');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(realpathSync(link), join(cache(release), 'node_modules'));
  assert.equal(registerStagedRelease(home, release).releaseId, release.releaseId);
  owners(release, ['linked']);
  assert.deepEqual(installs(), [release.dependencyKey]);
});

for (const fault of ['tampered module', 'missing manifest']) {
  test('a ' + fault + ' blocks reuse until the last owner is retired and a clean installation succeeds', t => {
    const { rootDir, home, assemble, owners, installs } = repository(t);
    const release = assemble('damaged');
    const file = realpathSync(join(modules(release), pkg, fault === 'missing manifest' ? 'package.json' : 'index.cjs'));
    // Unlink before replacing a file so an installer hard link cannot affect its source.
    unlinkSync(file);
    if (fault === 'tampered module') writeFileSync(file, "module.exports = 'wrong';");
    const rejected = error => error.code === 'ENOENT' || /共享依赖/.test(error.message);
    assert.throws(() => verifyDependencyLease(rootDir, release), rejected);
    assert.throws(() => registerStagedRelease(home, release), rejected);
    assert.throws(() => assemble('refused'), rejected);
    assert.deepEqual(readSelfUpdateState(home).staged, []);
    pruneDependencyStore(rootDir);
    owners(release, ['damaged']);
    assert.deepEqual(installs(), [release.dependencyKey]);
    // A failed, unregistered candidate may be discarded. GC must still wait
    // while a staging writer has the journal locked.
    rmSync(dirname(release.snapshotPath), { recursive: true });
    ensureSharedDependencyStore(rootDir, () => pruneDependencyStore(rootDir));
    owners(release, ['damaged']);
    pruneDependencyStore(rootDir);
    owners(release, []);
    const recovered = assemble('recovered');
    assert.equal(recovered.dependencyMode, 'installed');
    assert.equal(recovered.dependencyKey, release.dependencyKey);
    assert.deepEqual(installs(), [release.dependencyKey, recovered.dependencyKey]);
    owners(recovered, ['recovered']);
    assert.equal(run(recovered), 'recovered/alpha');
    registerStagedRelease(home, recovered);
    pruneOldReleasesAndBackups(home, { keepReleases: 0 });
    verifyDependencyLease(rootDir, recovered);
  });
}
