import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const hash = data => createHash('sha256').update(data).digest('hex');
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const invalid = () => Object.assign(new Error('共享依赖的文件或位置已改变，请检查后重新准备版本。'), { status: 409 });
const safeId = id => typeof id === 'string' && /^(?!\.\.?$)[a-zA-Z0-9._-]{1,80}$/.test(id);
const isKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);

function inside(root, path) {
  const name = relative(root, path);
  return name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
}

function directory(dir, create = false) {
  if (create && !stat(dir)) mkdirSync(dir, { mode: 0o700 });
  if (!stat(dir)?.isDirectory() || realpathSync(dir) !== dir) throw invalid();
  return dir;
}

function snapshot(rootDir, releaseId) {
  if (!safeId(releaseId)) throw invalid();
  return join(rootDir, 'releases', releaseId, 'snapshot');
}

// Hash actual bytes, not mtimes. Never follow an installed link outside this
// store, including absolute junctions left by a Windows package manager.
function digestTree(dir, boundary, absoluteLinks) {
  const digest = createHash('sha256');
  function add(path) {
    const file = join(dir, path);
    const info = lstatSync(file);
    if (info.isDirectory()) {
      for (const name of readdirSync(file).sort()) add(join(path, name));
    } else if (info.isFile()) {
      digest.update(JSON.stringify([path, info.mode & 0o111, hash(readFileSync(file))]));
    } else if (info.isSymbolicLink() && inside(boundary, realpathSync(file))) {
      const target = readlinkSync(file);
      digest.update(JSON.stringify([path, target]));
      if (absoluteLinks && isAbsolute(target)) {
        const dest = realpathSync(file);
        absoluteLinks.push({ path, dest: relative(boundary, dest), directory: stat(dest).isDirectory() });
      }
    } else throw invalid();
  }
  add('');
  return digest.digest('hex');
}

function inputFiles(path, pkg) {
  const files = new Map();
  for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.pnpm?.patchedDependencies]) {
    for (const value of Object.values(deps ?? {})) {
      if (typeof value !== 'string') continue;
      const name = deps === pkg.pnpm?.patchedDependencies ? value : /^(?:file|link):(.+)$/.exec(value)?.[1];
      if (!name) continue;
      const source = resolve(path, name);
      if (!inside(path, source) || realpathSync(source) !== source) throw invalid();
      files.set(relative(path, source), digestTree(source, path));
    }
  }
  return [...files].sort(([a], [b]) => a.localeCompare(b));
}

function dependencyInputs(path, runtime) {
  const pkg = read(join(path, 'package.json'));
  const lockHash = hash(readFileSync(join(path, 'pnpm-lock.yaml')));
  const { platform = process.platform, arch = process.arch, nodeAbi = process.versions.modules,
    packageManager = pkg.packageManager } = runtime;
  if (![platform, arch, nodeAbi, packageManager].every(value => typeof value === 'string' && value.length)) throw invalid();
  const local = inputFiles(path, pkg);
  const identity = { lockHash, platform, arch, nodeAbi, packageManager };
  // A file: dependency can change contents without changing the lockfile.
  // Include it and the dependency declarations, never unrelated release metadata.
  const declarations = {};
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'pnpm']) {
    declarations[key] = Object.entries(pkg[key] ?? {}).sort(([a], [b]) => a.localeCompare(b));
  }
  const key = hash(JSON.stringify([identity, declarations, local]));
  return { pkg, local, key, identity };
}

function leaseDatabase(store) {
  const file = join(store, 'leases.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = stat(file + suffix);
    if (info && (!info.isFile() || info.nlink !== 1)) throw invalid();
  }
  return file;
}

// SQLite serializes install/link and GC across staging processes and releases
// the writer on process death, even during a slow frozen install.
export function ensureSharedDependencyStore(rootDir, fn = (_db, store) => store, { gc = false } = {}) {
  rootDir = directory(resolve(rootDir));
  const store = join(rootDir, 'dependencies');
  if (gc && !stat(store)) return;
  directory(store, true);
  const db = new DatabaseSync(leaseDatabase(store), { timeout: gc ? 0 : 620_000 });
  let undo;
  try {
    db.exec(`BEGIN ${gc ? 'EXCLUSIVE' : 'IMMEDIATE'};
      CREATE TABLE IF NOT EXISTS dependencies(
        key TEXT PRIMARY KEY, identity TEXT NOT NULL, digest TEXT NOT NULL,
        referenceCount INTEGER NOT NULL DEFAULT 0 CHECK (referenceCount >= 0)
      );
      CREATE TABLE IF NOT EXISTS dependencyLeases(
        releaseId TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES dependencies(key)
      );
      CREATE TRIGGER IF NOT EXISTS acquire_lease AFTER INSERT ON dependencyLeases
      BEGIN UPDATE dependencies SET referenceCount = referenceCount + 1 WHERE key = NEW.key; END;
      CREATE TRIGGER IF NOT EXISTS release_lease AFTER DELETE ON dependencyLeases
      BEGIN UPDATE dependencies SET referenceCount = referenceCount - 1 WHERE key = OLD.key; END;`);
    const result = fn(db, store, rollback => { undo = rollback; });
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // A deferred constraint can fail at COMMIT. Undo publication while we
    // still own the writer. SQLite can also roll itself back (e.g. on disk
    // errors). In that case recheck for other owners under a new lock.
    if (db.isTransaction) {
      try { undo?.(); } finally { db.exec('ROLLBACK'); }
    } else if (undo) {
      ensureSharedDependencyStore(rootDir, (journal, dir) => collectOrphans(journal, rootDir, dir), { gc: true });
    }
    // An installer holding the only writer will finish independently. Never
    // delay activation or try an unlocked cleanup when there is contention.
    if (gc && error.errcode === 5) return;
    throw error;
  } finally { db.close(); }
}

function validatePackages(entry, pkg, absoluteLinks) {
  const modules = directory(join(entry, 'node_modules'));
  for (const [name, requested] of Object.entries(pkg.dependencies ?? {})) {
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || name.includes('..')) throw invalid();
    const file = realpathSync(join(modules, name, 'package.json'));
    if (!inside(entry, file)) throw invalid();
    const installed = read(file);
    if (installed.name !== name || !installed.version ||
        (/^\d+\.\d+\.\d+(?:-.+)?$/.test(requested) && installed.version !== requested)) throw invalid();
  }
  return digestTree(entry, entry, absoluteLinks);
}

export function dependencyLinkType(platform = process.platform) {
  return platform === 'win32' ? 'junction' : 'dir';
}

// Called only inside the install/GC transaction. No other installer can
// still be writing a staging directory, even if its PID has been reused.
function collectOrphans(db, rootDir, store) {
  const inUse = new Set();
  const releases = join(rootDir, 'releases');
  if (stat(releases)) {
    for (const id of readdirSync(directory(releases))) {
      if (!safeId(id) || !stat(join(releases, id))?.isDirectory()) continue;
      const link = join(snapshot(rootDir, id), 'node_modules');
      if (existsSync(link)) {
        const target = realpathSync(link);
        if (inside(store, target)) inUse.add(relative(store, target).split(sep)[0]);
      }
    }
  }
  const recorded = new Set(db.prepare('SELECT key FROM dependencies UNION SELECT key FROM dependencyLeases')
    .all().map(row => row.key));
  for (const item of readdirSync(store, { withFileTypes: true })) {
    if (!item.isDirectory() || recorded.has(item.name) || inUse.has(item.name)) continue;
    if (!isKey(item.name) && !/^(?:[a-f0-9]{64})?\.staging-\d+-[\w-]+$/.test(item.name)) continue;
    rmSync(directory(join(store, item.name)), { recursive: true });
  }
  return inUse;
}

export function acquireDependencyLease({ rootDir, releaseId, runtime = {}, install }) {
  const path = directory(snapshot(rootDir, releaseId));
  const { pkg, local, key, identity } = dependencyInputs(path, runtime);
  const link = join(path, 'node_modules');
  const modules = join(rootDir, 'dependencies', key, 'node_modules');
  const result = ensureSharedDependencyStore(rootDir, (db, store, onRollback) => {
    collectOrphans(db, rootDir, store);
    const entry = join(store, key);
    const lease = db.prepare('SELECT key FROM dependencyLeases WHERE releaseId = ?').get(releaseId);
    if (lease && lease.key !== key) throw invalid();
    if (stat(link) && (!stat(link).isSymbolicLink() || realpathSync(link) !== modules)) throw invalid();
    const prior = db.prepare('SELECT digest FROM dependencies WHERE key = ?').get(key);
    if (!prior) {
      // A linked but unrecorded store may still serve a running release.
      if (stat(entry)) throw invalid();
      const staging = entry + '.staging-' + process.pid + '-' + randomUUID();
      mkdirSync(staging, { mode: 0o700 });
      let owned = staging;
      onRollback(() => rmSync(owned, { recursive: true, force: true }));
      for (const file of ['package.json', 'pnpm-lock.yaml']) copyFileSync(join(path, file), join(staging, file));
      for (const [file] of local) cpSync(join(path, file), join(staging, file), { recursive: true, errorOnExist: true, force: false });
      if (install(staging)?.then) throw new Error('请等待依赖安装完成后再准备版本。');
      if (dependencyInputs(directory(staging), runtime).key !== key || stat(entry)) throw invalid();
      const absoluteLinks = [];
      let digest = validatePackages(staging, pkg, absoluteLinks);
      // Windows junctions (and absolute local package links) otherwise
      // keep pointing to a non-existent staging path after the rename.
      for (const item of absoluteLinks) {
        const file = join(staging, item.path);
        unlinkSync(file);
        symlinkSync(join(entry, item.dest), file, item.directory ? dependencyLinkType() : 'file');
      }
      renameSync(staging, entry);
      owned = entry;
      if (absoluteLinks.length) digest = validatePackages(entry, pkg);
      db.prepare('INSERT INTO dependencies(key, identity, digest) VALUES (?, ?, ?)').run(key, JSON.stringify(identity), digest);
    } else if (validatePackages(directory(entry), pkg) !== prior.digest) throw invalid();
    if (!lease) db.prepare('INSERT INTO dependencyLeases VALUES (?, ?)').run(releaseId, key);
    const { digest, referenceCount } = db.prepare('SELECT * FROM dependencies WHERE key = ?').get(key);
    return { dependencyKey: key, dependencyIdentity: identity, dependencyDigest: digest,
      dependencyMode: prior ? 'shared' : 'installed', referenceCount };
  });
  // Publish the snapshot link only after COMMIT. A crash before COMMIT
  // leaves no linked orphan. A crash after it leaves a repairable lease
  // that GC protects for as long as this snapshot exists.
  if (!stat(link)) {
    try { symlinkSync(modules, link, dependencyLinkType()); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!stat(link)?.isSymbolicLink() || realpathSync(link) !== modules) throw invalid();
  return result;
}

export function verifyDependencyLease(rootDir, release) {
  if (!release.dependencyKey) {
    // A pre-store snapshot cannot acquire an unrecorded reference to the store.
    const link = join(release.snapshotPath, 'node_modules');
    if (release.dependencyDigest || release.dependencyIdentity ||
        (stat(link)?.isSymbolicLink() && inside(join(rootDir, 'dependencies'), realpathSync(link)))) throw invalid();
    return;
  }
  const path = directory(snapshot(rootDir, release.releaseId));
  const { key, pkg, identity } = dependencyInputs(path, release.dependencyIdentity ?? {});
  if (path !== release.snapshotPath || key !== release.dependencyKey ||
      identity.platform !== process.platform || identity.arch !== process.arch ||
      identity.nodeAbi !== process.versions.modules ||
      (pkg.packageManager && identity.packageManager !== pkg.packageManager)) throw invalid();
  const store = directory(join(rootDir, 'dependencies'));
  const db = new DatabaseSync(leaseDatabase(store), { readOnly: true, timeout: 5_000 });
  try {
    const lease = db.prepare(`SELECT d.* FROM dependencies d JOIN dependencyLeases l USING(key)
      WHERE l.releaseId=? AND d.key=? AND d.referenceCount>0
        AND d.referenceCount=(SELECT COUNT(*) FROM dependencyLeases WHERE key=d.key)`).get(release.releaseId, key);
    if (!lease || lease.digest !== release.dependencyDigest || lease.identity !== JSON.stringify(identity)) throw invalid();
  } finally { db.close(); }
  const entry = directory(join(store, key));
  const link = join(path, 'node_modules');
  if (!stat(link)?.isSymbolicLink() || realpathSync(link) !== join(entry, 'node_modules') ||
      validatePackages(entry, pkg) !== release.dependencyDigest) throw invalid();
  return identity;
}

export function pruneDependencyStore(rootDir, protectedIds = new Set(), failedRelease) {
  const retired = ensureSharedDependencyStore(rootDir, (db, store) => {
    const inUse = collectOrphans(db, rootDir, store);
    const removed = new Set();
    let changed = false;
    for (const { releaseId, key } of db.prepare('SELECT releaseId, key FROM dependencyLeases').all()) {
      if (failedRelease && failedRelease !== releaseId) continue;
      if (protectedIds.has(releaseId) || stat(snapshot(rootDir, releaseId))) continue;
      db.prepare('DELETE FROM dependencyLeases WHERE releaseId = ?').run(releaseId);
      removed.add(key);
    }
    for (const { key } of db.prepare(`SELECT key FROM dependencies WHERE referenceCount=0
        AND NOT EXISTS(SELECT 1 FROM dependencyLeases l WHERE l.key=dependencies.key)`).all()) {
      if (failedRelease && !removed.has(key)) continue;
      if (!isKey(key)) throw invalid();
      const entry = join(store, key);
      if (inUse.has(key)) continue;
      if (stat(entry)) directory(entry);
      db.prepare('DELETE FROM dependencies WHERE key = ?').run(key);
      changed = true;
    }
    return changed;
  }, { gc: true });
  // Commit retirement before deleting files. A failed commit retains a
  // usable lease, and a crash after commit leaves only a normal orphan.
  if (retired) ensureSharedDependencyStore(rootDir, (db, store) => collectOrphans(db, rootDir, store), { gc: true });
}
