import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  accessSync, constants, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, readdirSync,
  closeSync, fchmodSync, fstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync,
  rmdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { chmod, copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  detectPackageManager, excludeFromIndexing, getDiskFreeBytes, normalizeNfcPath, withFileLock,
} from './platform-ops.mjs';
import {
  containsGitRepository, ensureBareHub, gitDiffNoIndex, gitRoot, gitRun, inspectGitWorktreeState, pinRevisionRef, syncRemoteRepo,
} from './bare-hub.mjs';
import { changedFolderFiles, undoWriteback, writebackThreeWay } from './folder-overlay.mjs';

export { containsGitRepository };

const DAY = 86_400_000;
const GiB = 1024 ** 3;
const frozenModesTable = `
  CREATE TABLE IF NOT EXISTS trash_frozen_modes (
    trashId TEXT NOT NULL REFERENCES trash_queue(id) ON DELETE CASCADE,
    entryId TEXT NOT NULL, originalMode INTEGER NOT NULL, frozenMode INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','frozen','restoring','restored')),
    frozenCtimeNs TEXT, frozenMtimeNs TEXT,
    PRIMARY KEY(trashId,entryId)
  ) WITHOUT ROWID;
`;
const schema = `
  PRAGMA busy_timeout=5000;
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  PRAGMA recursive_triggers=ON;
  CREATE TABLE IF NOT EXISTS project_assets (
    projectKey TEXT PRIMARY KEY, assetsJson TEXT NOT NULL, sourcesJson TEXT NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS work_scopes (
    workRef TEXT NOT NULL, scopeId TEXT NOT NULL, projectKey TEXT, matterId TEXT, scopeJson TEXT NOT NULL,
    PRIMARY KEY(workRef,scopeId)
  );
  CREATE TABLE IF NOT EXISTS revisions (
    workRef TEXT NOT NULL, revName TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>0),
    kind TEXT NOT NULL CHECK(kind IN ('file','git-tree','directory')),
    repoKey TEXT, baseSha TEXT, headSha TEXT, treeSha TEXT, snapshotDir TEXT, manifestDigest TEXT,
    docsJson TEXT NOT NULL, mediaJson TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY(workRef,revName), UNIQUE(workRef,ordinal),
    CHECK ((kind='git-tree' AND repoKey IS NOT NULL AND baseSha IS NOT NULL AND headSha IS NOT NULL
              AND treeSha IS NOT NULL AND snapshotDir IS NULL)
       OR (kind<>'git-tree' AND snapshotDir IS NOT NULL AND manifestDigest IS NOT NULL))
  );
  CREATE TRIGGER IF NOT EXISTS immutable_revision BEFORE UPDATE ON revisions
    BEGIN SELECT RAISE(ABORT, '已发布的版本不能修改'); END;
  CREATE TRIGGER IF NOT EXISTS keep_revision BEFORE DELETE ON revisions
    BEGIN SELECT RAISE(ABORT, '已发布的版本不能删除'); END;
  CREATE TRIGGER IF NOT EXISTS no_revision_replacement BEFORE INSERT ON revisions
    WHEN EXISTS(SELECT 1 FROM revisions WHERE workRef=NEW.workRef AND (revName=NEW.revName OR ordinal=NEW.ordinal))
    BEGIN SELECT RAISE(ABORT, '已发布的版本不能替换'); END;
  CREATE TABLE IF NOT EXISTS slot_leases (
    slotId TEXT PRIMARY KEY, projectKey TEXT NOT NULL, slotIndex INTEGER NOT NULL,
    slotPath TEXT NOT NULL UNIQUE, leaseId TEXT UNIQUE, workRef TEXT, role TEXT, pid INTEGER,
    heartbeatAt INTEGER, expiresAt INTEGER, portBase INTEGER UNIQUE, lastUsedAt INTEGER NOT NULL,
    removing INTEGER NOT NULL DEFAULT 0, directoryId TEXT,
    UNIQUE(projectKey,slotIndex)
  );
  CREATE TABLE IF NOT EXISTS runtime_runs (
    runToken TEXT PRIMARY KEY, workRef TEXT NOT NULL, slotId TEXT REFERENCES slot_leases(slotId),
    pid INTEGER NOT NULL, pgid INTEGER, ports TEXT NOT NULL, startedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS hub_operations (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, workRef TEXT NOT NULL, pid INTEGER NOT NULL, startedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS process_owners (
    pid INTEGER PRIMARY KEY, ownerStartedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS interrupted_operations (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, workRef TEXT NOT NULL, pid INTEGER NOT NULL, startedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS trash_queue (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, originalPath TEXT NOT NULL, trashPath TEXT NOT NULL,
    workRef TEXT, projectKey TEXT, bytes INTEGER NOT NULL, movedAt INTEGER NOT NULL, deleteAfter INTEGER NOT NULL,
    pendingPid INTEGER, directoryId TEXT NOT NULL
  );
  ${frozenModesTable}
  CREATE TABLE IF NOT EXISTS trash_sink_entries (
    trashId TEXT NOT NULL REFERENCES trash_queue(id) ON DELETE CASCADE,
    sinkName TEXT NOT NULL, originalRelPath TEXT NOT NULL,
    PRIMARY KEY(trashId,sinkName)
  ) WITHOUT ROWID;
`;

// Keep the five-column hub_operations insert compatible with the host.
// Additive migrations run under BEGIN IMMEDIATE, including the column check.
const additions = {
  trash_frozen_modes: { frozenCtimeNs: 'TEXT', frozenMtimeNs: 'TEXT' },
  trash_queue: {
    contentDigest: 'TEXT', submodulesJson: 'TEXT', originalModesJson: 'TEXT', frozenModesJson: 'TEXT',
    purgeStage: 'TEXT', purgePath: 'TEXT', sinkPath: 'TEXT', sinkId: 'TEXT', sinkRelMapJson: 'TEXT',
  },
  revisions: {
    changedFiles: "TEXT NOT NULL DEFAULT '[]'", changedFileCount: 'INTEGER NOT NULL DEFAULT 0',
    summary: 'TEXT', taskBaseSha: 'TEXT', parentRevSha: 'TEXT', sourceBinding: 'TEXT',
  },
  slot_leases: {
    status: "TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','leased','recovery-required'))",
    ownerStartedAt: 'INTEGER', initialSha: 'TEXT', recoveryReason: 'TEXT',
  },
};
const startedAt = Math.trunc(performance.timeOrigin);
const refKey = value => normalizeNfcPath(value).toUpperCase();

function migrateTrashJournals(db) {
  // SQLite cannot extend a CHECK constraint in place. Rebuild and copy
  // under the same BEGIN IMMEDIATE as the rest of the migration.
  const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='trash_frozen_modes'").get();
  if (!/\brestoring\b/i.test(sql) || !/\brestored\b/i.test(sql)) {
    // The two-state journal did not record completed restores. Even a
    // matching mode may now be a user's independent permission change.
    db.exec(`ALTER TABLE trash_frozen_modes RENAME TO trash_frozen_modes_v9;
      ${frozenModesTable}
      INSERT INTO trash_frozen_modes (trashId,entryId,originalMode,frozenMode,state)
        SELECT trashId,entryId,originalMode,frozenMode,'pending' FROM trash_frozen_modes_v9;
      DROP TABLE trash_frozen_modes_v9;`);
  }
  // Never manufacture a freeze timestamp from an entry observed later.
  db.exec(`UPDATE trash_frozen_modes SET state='pending' WHERE state='frozen' AND
    (frozenCtimeNs IS NULL OR frozenCtimeNs='' OR frozenMtimeNs IS NULL OR frozenMtimeNs='')`);
  // Preserve interrupted moves from the old single-entry JSON log. Never
  // discard an unreadable or conflicting mapping during an upgrade.
  const insert = db.prepare('INSERT OR IGNORE INTO trash_sink_entries VALUES (?,?,?)');
  const find = db.prepare('SELECT originalRelPath FROM trash_sink_entries WHERE trashId=? AND sinkName=?');
  const clear = db.prepare('UPDATE trash_queue SET sinkRelMapJson=NULL WHERE id=?');
  for (const row of db.prepare('SELECT id,sinkPath,sinkRelMapJson FROM trash_queue WHERE sinkRelMapJson IS NOT NULL').all()) {
    let entries;
    try { entries = JSON.parse(row.sinkRelMapJson); } catch { continue; }
    if (!Array.isArray(entries)) continue;
    const migrated = entries.every(entry => {
      if (typeof entry?.sinkPath !== 'string' || dirname(entry.sinkPath) !== row.sinkPath ||
          typeof entry.originalRelPath !== 'string' || !entry.originalRelPath) return false;
      const name = basename(entry.sinkPath);
      insert.run(row.id, name, entry.originalRelPath);
      return find.get(row.id, name)?.originalRelPath === entry.originalRelPath;
    });
    if (migrated) clear.run(row.id);
  }
}

function migrate(db) {
  for (const [table, columns] of Object.entries(additions)) {
    const existing = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name));
    for (const [name, definition] of Object.entries(columns)) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    if (table === 'slot_leases' && !existing.has('status')) {
      db.exec("UPDATE slot_leases SET status='leased' WHERE leaseId IS NOT NULL");
    }
  }
  migrateTrashJournals(db);
  // Legacy entries were logged before fchmod. They cannot prove completion.
  const pending = db.prepare(`INSERT OR IGNORE INTO trash_frozen_modes
    (trashId,entryId,originalMode,frozenMode,state) VALUES (?,?,?,?,'pending')`);
  for (const row of db.prepare(`SELECT id,frozenModesJson FROM trash_queue
    WHERE purgeStage='freezing' AND frozenModesJson IS NOT NULL`).all()) {
    let entries;
    try { entries = JSON.parse(row.frozenModesJson); }
    catch { continue; } // An unreadable legacy journal quarantines its own tree only.
    if (!Array.isArray(entries) || !entries.every(pair => Array.isArray(pair) && pair.length === 2 &&
        typeof pair[0] === 'string' && Number.isSafeInteger(pair[1]))) continue;
    for (const [id, mode] of entries) pending.run(row.id, id, mode, mode & ~0o222);
    db.prepare('UPDATE trash_queue SET frozenModesJson=NULL WHERE id=?').run(row.id);
  }
  db.prepare(`INSERT INTO process_owners VALUES (?,?) ON CONFLICT(pid) DO UPDATE SET
    ownerStartedAt=excluded.ownerStartedAt`).run(process.pid, startedAt);
}

function key(value) {
  if (typeof value === 'string') value = normalizeNfcPath(value);
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(value) || value.endsWith('.')) {
    throw new Error('请使用有效的项目或任务编号');
  }
  return value;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code !== 'ESRCH'; }
}

// SQLite treats case variants as separate keys. A case-insensitive volume
// may map both to one directory. Check the on-disk spelling before leasing.
function uniqueDirectory(parent, name) {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory() || normalizeNfcPath(basename(realpathSync.native(dir))) !== name) {
    throw new Error('已有同名目录，请核对编号的大小写');
  }
  return dir;
}

// A path is reusable. Its previous registration must not authorize operating
// on a new folder that was moved into the same location.
const entryId = info => [info.dev, info.ino, info.birthtimeNs].join(':');
const treeStat = path => lstatSync(path, { bigint: true });
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function directoryId(dir) {
  const info = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory()) return null;
  return entryId(info);
}

function verifyEntry(before, after) {
  if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error('检查期间文件有变化，已停止清理');
  }
}

// chmod changes ctime. Keep it in the live comparisons and move check,
// but bind the durable digest to the original modes and full contents.
function directoryTreeDigest(dir, {
  buffer = Buffer.allocUnsafe(65536), onEntry, recordModes, originalModes, frozen = false,
} = {}) {
  const hash = createHash('sha256'), changes = createHash('sha256');
  const fileDigest = (path, info) => {
    // O_NONBLOCK also prevents a substituted FIFO from blocking open
    // before we can compare the descriptor to the original regular file.
    const fd = openSync(path, readFlags);
    try {
      verifyEntry(info, fstatSync(fd, { bigint: true }));
      const content = createHash('sha256');
      let total = 0n;
      for (;;) {
        const count = readSync(fd, buffer, 0, buffer.length, null);
        if (!count) break;
        total += BigInt(count);
        if (total > info.size || (count < buffer.length && total !== info.size)) {
          throw new Error('读取的文件大小与记录不符，已停止清理');
        }
        content.update(buffer.subarray(0, count));
      }
      if (total !== info.size) throw new Error('未能完整读取文件，已停止清理');
      verifyEntry(info, fstatSync(fd, { bigint: true }));
      return content.digest('hex');
    } finally { closeSync(fd); }
  };
  const visit = (path, rel) => {
    const info = treeStat(path);
    const type = info.isDirectory() ? 'dir' : info.isFile() ? 'file' : info.isSymbolicLink() ? 'symlink' : 'other';
    if (!rel && type !== 'dir') throw new Error('回收目录已被替换');
    if (type === 'other') throw new Error('发现无法安全核对的特殊文件，已停止清理');
    const id = entryId(info);
    const mode = originalModes ? originalModes.get(id) : Number(info.mode);
    const expected = frozen && type !== 'symlink' ? mode & ~0o222 : mode;
    if (mode == null || Number(info.mode) !== expected) {
      throw new Error('文件权限已变化，已停止清理');
    }
    recordModes?.set(id, mode);
    const fields = [rel, type, id, String(info.size), String(info.mtimeNs), mode];
    if (type === 'symlink') fields.push(readlinkSync(path, { encoding: 'buffer' }).toString('base64'));
    if (type === 'file') fields.push(fileDigest(path, info));
    hash.update(JSON.stringify(fields) + '\n');
    if (rel) changes.update(String(info.ctimeNs) + '\n');
    if (type === 'dir') {
      const names = new Map();
      for (const raw of readdirSync(path, { encoding: 'buffer' })) {
        const name = raw.toString('utf8'), nfc = normalizeNfcPath(name);
        if (!Buffer.from(name).equals(raw) || names.has(nfc)) throw new Error('无法唯一识别文件名，已停止清理');
        names.set(nfc, name);
      }
      const sorted = [...names.keys()].sort();
      // Compare exact on-disk spellings as well as normalized paths.
      onEntry?.(path, info, sorted.map(nfc => names.get(nfc)));
      for (const nfc of sorted) {
        visit(join(path, names.get(nfc)), rel ? rel + '/' + nfc : nfc);
      }
    } else onEntry?.(path, info);
    verifyEntry(info, treeStat(path));
  };
  visit(dir, '');
  const contentDigest = hash.digest('hex');
  return { contentDigest, moveDigest: changes.update(contentDigest).digest('hex') };
}

function checkOpenHandles(path) {
  if (process.platform === 'win32') return 'unknown';
  const result = spawnSync('lsof', ['+D', path], {
    timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  });
  // Sandboxed macOS can return status 1 even with matching FD rows.
  if (result.error || result.signal) return 'unknown';
  if (result.stdout?.trim() || result.status === 0) return 'busy';
  return result.status === 1 && !result.stderr?.trim() ? 'free' : 'unknown';
}

// Use the verified descriptor for chmod: a replaced path must never change
// permissions on a symlink target or on a file shared with another tree.
function setEntryMode(path, info, mode, journal) {
  if (Number(info.mode) === mode) return;
  if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1n)) {
    throw new Error('文件可能被其他目录共用，已停止清理');
  }
  const fd = openSync(path, readFlags);
  // For a restore, info has already matched the persisted freeze times.
  // Check the same snapshot on the open descriptor on both sides of SQL.
  const verifyDescriptor = state => {
    try { verifyEntry(info, fstatSync(fd, { bigint: true })); }
    catch (error) {
      journal?.revoke?.(entryId(info), state);
      throw error;
    }
  };
  try {
    verifyDescriptor('frozen');
    if (journal) {
      journal.begin(entryId(info), Number(info.mode), mode);
      // Waiting for SQLite must not authorize chmod after an intervening edit.
      verifyDescriptor('restoring');
    }
    try { fchmodSync(fd, mode & 0o7777); }
    catch (error) {
      // Only a failed syscall witnessed on the same unchanged descriptor
      // can be retried. A crash or ambiguous result stays in 'restoring'.
      if (journal?.failed) {
        verifyDescriptor('restoring');
        journal.failed(entryId(info));
      }
      throw error;
    }
    const post = fstatSync(fd, { bigint: true });
    if (Number(post.mode) !== mode) throw new Error('无法确认文件权限');
    journal?.complete(entryId(info), post);
  } finally { closeSync(fd); }
}

// Two independent commits bracket the OS call. Pending entries are never
// evidence that this collector changed the permissions.
function freezeJournal(db, item) {
  const start = db.prepare(`INSERT OR REPLACE INTO trash_frozen_modes
    (trashId,entryId,originalMode,frozenMode,state)
    SELECT id,?,?,?,'pending' FROM trash_queue WHERE id=? AND purgeStage='freezing' AND purgePath=?`);
  const finish = db.prepare(`UPDATE trash_frozen_modes SET state='frozen',frozenCtimeNs=?,frozenMtimeNs=?
    WHERE trashId=? AND entryId=? AND state='pending'`);
  return {
    begin(id, originalMode, frozenMode) {
      if (start.run(id, originalMode, frozenMode, item.id, item.purgePath).changes !== 1) {
        throw new Error('未能保存原权限，已停止清理');
      }
    },
    complete(id, post) {
      if (finish.run(String(post.ctimeNs), String(post.mtimeNs), item.id, id).changes !== 1) {
        throw new Error('未能确认冻结结果，已停止清理');
      }
    },
  };
}

function freezeTree(path, originalModes, journal) {
  const info = treeStat(path), id = entryId(info);
  const mode = originalModes.get(id);
  if (mode !== Number(info.mode)) throw new Error('回收目录的内容或权限已变化');
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) freezeTree(join(path, name), originalModes, journal);
  }
  setEntryMode(path, info, mode & ~0o222, journal);
}

function restoreJournal(db, trashId) {
  const update = db.prepare(`UPDATE trash_frozen_modes SET state=?
    WHERE trashId=? AND entryId=? AND state=?`);
  const transition = (id, from, to) => {
    if (db.isTransaction || update.run(to, trashId, id, from).changes !== 1) {
      throw new Error('权限恢复记录已变化，已停止清理');
    }
  };
  return {
    begin: id => transition(id, 'frozen', 'restoring'),
    complete: id => transition(id, 'restoring', 'restored'),
    failed: id => transition(id, 'restoring', 'frozen'),
    revoke: (id, from = 'frozen') => transition(id, from, 'pending'),
  };
}

// An interrupted bottom-up freeze can leave recorded descendants under
// an unrecorded parent. Walk through it without changing its permissions.
function restoreTree(path, modes, journal) {
  const info = treeStat(path), id = entryId(info), row = modes.get(id);
  if (info.isSymbolicLink()) return;
  if (row?.state === 'frozen') {
    if (typeof row.frozenCtimeNs === 'string' && typeof row.frozenMtimeNs === 'string' &&
        Number(info.mode) === row.frozenMode && String(info.ctimeNs) === row.frozenCtimeNs &&
        String(info.mtimeNs) === row.frozenMtimeNs) {
      setEntryMode(path, info, row.originalMode, journal);
      const restored = treeStat(path);
      if (entryId(restored) !== id || Number(restored.mode) !== row.originalMode) {
        throw new Error('未能恢复原来的文件权限');
      }
      modes.delete(id);
    } else {
      // ctime also protects a later attempt if this revocation cannot commit.
      journal.revoke(id);
      row.state = 'pending';
    }
  }
  if (!info.isDirectory()) return;
  const errors = [];
  for (const name of readdirSync(path)) {
    try { restoreTree(join(path, name), modes, journal); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, '部分文件的权限尚未恢复');
}

// Each transition commits independently before its corresponding disk action.
// A rejected or stale update cannot authorize the next step.
function markPurge(db, item, stage, path) {
  const result = db.prepare(`UPDATE trash_queue SET purgeStage=?,purgePath=?
    WHERE id=? AND directoryId=? AND purgeStage IS ? AND purgePath IS ?`)
    .run(stage, path, item.id, item.directoryId, item.purgeStage, item.purgePath);
  if (result.changes !== 1) throw new Error('回收记录已变化，已停止清理');
  item.purgeStage = stage;
  item.purgePath = path;
}

function returnStaged(db, item) {
  const { purgeStage, purgePath: staged, trashPath, directoryId: expected } = item;
  const parent = dirname(staged);
  if (purgeStage === 'freezing' && item.frozenModesJson != null) return;
  if (lstatSync(staged, { throwIfNoEntry: false })) {
    if (directoryId(staged) !== expected) return;
    if (purgeStage === 'freezing') {
      const rows = db.prepare("SELECT * FROM trash_frozen_modes WHERE trashId=? AND state!='restored'").all(item.id);
      const modes = new Map(rows.map(row => [row.entryId, row]));
      if (rows.some(row => row.state === 'frozen')) restoreTree(staged, modes, restoreJournal(db, item.id));
      // Unknown outcomes, removed inodes and user-changed permissions must
      // survive both same-process rollback and every subsequent restart.
      if (modes.size) return;
    }
    // A crash in 'staged' predates the first chmod. Move it back as is.
    if (directoryId(staged) !== expected || lstatSync(trashPath, { throwIfNoEntry: false })) return;
    renameSync(staged, trashPath);
  }
  // Also covers a crash before the first rename or just after the return.
  if (directoryId(trashPath) !== expected) return;
  if (db.prepare("SELECT 1 FROM trash_frozen_modes WHERE trashId=? AND state!='restored' LIMIT 1").get(item.id)) return;
  if (directoryId(parent) && !readdirSync(parent).length) rmdirSync(parent);
  db.prepare('DELETE FROM trash_frozen_modes WHERE trashId=?').run(item.id);
  markPurge(db, item, null, null);
}

function unchangedTrash(item, staged, originalModes) {
  if (directoryId(staged) !== item.directoryId) return null;
  const buffer = Buffer.allocUnsafe(65536), entries = [];
  const first = directoryTreeDigest(staged, {
    buffer, originalModes, frozen: true,
    onEntry(path, info, names) { entries.push({ path, info, names }); },
  });
  if (first.contentDigest !== item.contentDigest) return null;
  // After worktree prune the original Git admin directory may be gone.
  // Only trust pointers verified before the move, in the unchanged tree.
  const slot = item.kind === 'slot';
  const modules = slot && item.submodulesJson ? JSON.parse(item.submodulesJson) : [];
  if (!Array.isArray(modules) || containsGitRepository(staged,
    { skipRoot: slot, allowedSubmodules: new Set(modules) })) return null;
  if (directoryId(staged) !== item.directoryId) return null;
  let index = 0;
  const second = directoryTreeDigest(staged, {
    buffer, originalModes, frozen: true,
    onEntry(path, info, names) {
      const prior = entries[index++];
      if (prior?.path !== path || prior.names?.length !== names?.length ||
          names?.some((name, i) => name !== prior.names[i])) throw new Error('两次检查的文件不一致');
      verifyEntry(prior.info, info);
    },
  });
  if (directoryId(staged) !== item.directoryId || index !== entries.length ||
      second.contentDigest !== item.contentDigest) return null;
  // A privileged writer could undo chmod on an early file while the second
  // pass is reading a later one. Check even ctime again before thawing.
  for (const { path, info } of entries) verifyEntry(info, treeStat(path));
  return entries;
}

function verifySink(sink) {
  const info = treeStat(sink.path);
  if (!info.isDirectory() || entryId(info) !== sink.id || (info.mode & 0o777n) !== 0o700n) {
    throw new Error('临时目录已变化，已停止清理');
  }
}

function registerSink(db, item, parent) {
  const path = join(parent, '.sink-' + randomUUID());
  mkdirSync(path, { mode: 0o700 });
  const sink = { path, id: directoryId(path) };
  verifySink(sink);
  const registered = db.prepare(`UPDATE trash_queue SET sinkPath=?,sinkId=?
    WHERE id=? AND purgeStage='unlinking' AND purgePath=?`).run(path, sink.id, item.id, item.purgePath);
  if (registered.changes !== 1) throw new Error('未能记录临时目录，已停止清理');
  // Journal before rename. Only a verified removal retires its own mapping.
  const insert = db.prepare(`INSERT INTO trash_sink_entries (trashId,sinkName,originalRelPath)
    SELECT id,?,? FROM trash_queue WHERE id=? AND purgeStage='unlinking' AND sinkPath=? AND sinkId=?`);
  const remove = db.prepare('DELETE FROM trash_sink_entries WHERE trashId=? AND sinkName=?');
  sink.record = (sinkPath, original) => {
    const rel = relative(item.purgePath, original).split(sep).join('/');
    if (insert.run(basename(sinkPath), rel, item.id, path, sink.id).changes !== 1) {
      throw new Error('未能记录文件的原位置，已停止清理');
    }
  };
  sink.retire = sinkPath => {
    if (remove.run(item.id, basename(sinkPath)).changes !== 1) throw new Error('文件原位置记录已变化，已停止清理');
  };
  return sink;
}

// Never unlink by a name in a thawed directory. An editor can replace the
// file between the last lstat and rename, so check the moved inode too.
function unlinkViaSink(dir, child, sink) {
  const sinkPath = join(sink.path, randomUUID());
  sink.record(sinkPath, child.path);
  verifySink(sink);
  verifyEntry(child.info, treeStat(child.path));
  renameSync(child.path, sinkPath);
  const moved = treeStat(sinkPath);
  verifySink(sink);
  // Rename itself can change ctime. No other fingerprint field may differ.
  if (entryId(moved) !== entryId(child.info) || moved.size !== child.info.size ||
      moved.mtimeNs !== child.info.mtimeNs || moved.mode !== child.info.mode) {
    // An editor can replace the returned name even after a successful link.
    // The private name and its journal entry must survive either outcome.
    if (moved.isFile() && directoryId(dir.path) === entryId(dir.info)) {
      try { linkSync(sinkPath, child.path); } catch { /* The private copy remains accessible. */ }
    }
    throw new Error('文件已被替换，已保留新文件并停止清理');
  }
  unlinkSync(sinkPath);
  sink.retire(sinkPath);
}

function removeEmptyDirectory(dir) {
  verifyEntry(dir.info, treeStat(dir.path));
  if (readdirSync(dir.path).length) throw new Error('目录中有新文件，已停止清理');
  rmdirSync(dir.path);
}

// The scan is in preorder. Empty each child first, then remove its empty
// directory entry when the parent alone is writable (POSIX requires this).
// Only the verified list supplies unlink targets, never a fresh directory walk.
function unlinkVerifiedTree(entries, sink) {
  const byPath = new Map(entries.map(entry => [entry.path, entry]));
  for (let i = entries.length - 1; i >= 0; i--) {
    const dir = entries[i];
    if (!dir.info.isDirectory()) continue;
    verifyEntry(dir.info, treeStat(dir.path));
    setEntryMode(dir.path, dir.info, Number(dir.info.mode) | 0o200);
    try {
      const expected = new Set(dir.names), current = readdirSync(dir.path);
      if (current.length !== expected.size || current.some(name => !expected.has(name))) {
        throw new Error('目录中有未核对的文件，已停止清理');
      }
      const children = dir.names.map(name => byPath.get(join(dir.path, name)));
      for (const directories of [true, false]) {
        for (const child of children) {
          if (child.info.isDirectory() !== directories) continue;
          if (directoryId(dir.path) !== entryId(dir.info)) throw new Error('回收目录已被替换');
          if (directories) removeEmptyDirectory(child);
          else unlinkViaSink(dir, child, sink);
        }
      }
    } finally {
      // A child removal changes this directory's size, mtime and ctime.
      // Recheck identity before refreezing it for its parent's rmdir.
      const now = treeStat(dir.path);
      if (entryId(now) !== entryId(dir.info) || now.mode !== (dir.info.mode | 0o200n)) {
        throw new Error('回收目录或权限已变化，已停止清理');
      }
      setEntryMode(dir.path, now, Number(dir.info.mode));
    }
    const closed = treeStat(dir.path);
    if (entryId(closed) !== entryId(dir.info) || closed.mode !== dir.info.mode) throw new Error('回收目录已变化');
    dir.info = closed;
  }
  // Even an insertion after the very last readdir makes rmdir fail atomically.
  removeEmptyDirectory(entries[0]);
}

function finishPurge(db, item) {
  const result = db.prepare(`DELETE FROM trash_queue WHERE id=? AND purgeStage='unlinking' AND purgePath=?`)
    .run(item.id, item.purgePath);
  return result.changes === 1;
}

function purgeExpiredTrash(db, item) {
  if (!item.contentDigest || !item.originalModesJson || item.purgeStage != null || item.purgePath != null ||
      item.sinkRelMapJson != null || db.prepare('SELECT 1 FROM trash_sink_entries WHERE trashId=? LIMIT 1').get(item.id) ||
      db.prepare('SELECT 1 FROM trash_frozen_modes WHERE trashId=? LIMIT 1').get(item.id) ||
      process.platform === 'win32' || db.isTransaction) return false;
  const parent = join(dirname(item.trashPath), '.purge-' + randomUUID());
  const staged = join(parent, item.id);
  let parentId;
  try {
    if (directoryId(item.trashPath) !== item.directoryId) return false;
    const originalModes = new Map(JSON.parse(item.originalModesJson));
    mkdirSync(parent, { mode: 0o700 });
    parentId = directoryId(parent);
    if (!parentId || (treeStat(parent).mode & 0o777n) !== 0o700n) return false;
    markPurge(db, item, 'staged', staged);
    renameSync(item.trashPath, staged);
    if (directoryId(staged) !== item.directoryId ||
        directoryTreeDigest(staged, { originalModes }).contentDigest !== item.contentDigest ||
        directoryId(staged) !== item.directoryId) return false;
    markPurge(db, item, 'freezing', staged);
    freezeTree(staged, originalModes, freezeJournal(db, item));
    if (checkOpenHandles(staged) !== 'free') return false;
    const entries = unchangedTrash(item, staged, originalModes);
    if (!entries || directoryId(parent) !== parentId || directoryId(staged) !== item.directoryId ||
        readdirSync(parent).length !== 1 || lstatSync(item.trashPath, { throwIfNoEntry: false })) return false;
    markPurge(db, item, 'unlinking', staged);
    const sink = registerSink(db, item, parent);
    unlinkVerifiedTree(entries, sink);
    verifySink(sink);
    if (directoryId(parent) !== parentId || readdirSync(sink.path).length !== 0) return false;
    rmdirSync(sink.path);
    if (directoryId(parent) !== parentId || readdirSync(parent).length !== 0) return false;
    rmdirSync(parent);
    return finishPurge(db, item);
  } catch { return false; }
  finally {
    // Once removal has begun the surviving files are the recovery copy.
    // Restoration errors propagate to GC with the durable stage intact.
    if (item.purgeStage !== 'unlinking' && parentId && directoryId(parent) === parentId) {
      if (item.purgeStage) returnStaged(db, item);
      else rmdirSync(parent);
    }
  }
}

// Verify both directions of Git's linked-worktree registration, including
// the common repository. A copied .git file alone is not proof of ownership.
function worktreeId(slot, hub) {
  const path = slot.slotPath;
  const id = directoryId(path);
  if (!id || !directoryId(hub)) return null;
  const pointer = join(path, '.git');
  const physical = p => normalizeNfcPath(realpathSync.native(p));
  const readPointer = file => {
    if (!lstatSync(file).isFile()) throw new Error('无法确认 Git 工作目录的归属');
    return readFileSync(file, 'utf8').trimEnd();
  };
  try {
    if (basename(physical(hub)) !== slot.projectKey + '.git' ||
        basename(physical(path)) !== 'slot-' + slot.slotIndex ||
        basename(dirname(physical(path))) !== slot.projectKey) return null;
    const link = readPointer(pointer);
    if (!link.startsWith('gitdir: ')) return null;
    const admin = physical(resolve(path, link.slice(8)));
    if (dirname(admin) !== join(physical(hub), 'worktrees') ||
        physical(resolve(admin, readPointer(join(admin, 'commondir')))) !== physical(hub) ||
        physical(resolve(admin, readPointer(join(admin, 'gitdir')))) !== physical(pointer)) return null;
    return id;
  } catch { return null; }
}

function inside(root, child) {
  const rel = relative(root, child);
  return !rel || (rel !== '..' && !rel.startsWith('..' + sep) && resolve(root, rel) === resolve(child) && !/^[A-Za-z]:/.test(rel));
}

// Normal release leaves an empty .sj-runtime. A stopped owner can also
// leave the allocator's empty directory structure. Never exempt its data.
function emptyRuntime(dir) {
  const folders = new Set(['tmp', 'test-data', 'browser-profile', 'data', 'home', 'home/jarvis-state', 'vite', 'vitest']);
  return readdirSync(dir, { withFileTypes: true }).every(entry => {
    if (!entry.isDirectory() || !/^sj-runtime-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(entry.name)) return false;
    const root = join(dir, entry.name);
    return readdirSync(root, { recursive: true, withFileTypes: true }).every(child =>
      child.isDirectory() && folders.has(relative(root, join(child.parentPath, child.name)).split(sep).join('/')));
  });
}

// Git can collapse an ignored subtree into one !! record. Check types with
// lstat, never accept a link in place of a cache or an environment file.
function rebuildable(slot, path) {
  const file = join(slot, path);
  const info = lstatSync(file);
  if (path === 'node_modules' || path === '.venv') return info.isDirectory();
  if (path === '.sj-runtime') return info.isDirectory() && emptyRuntime(file);
  if (path === '.yarn') {
    return info.isDirectory() && readdirSync(file, { withFileTypes: true }).every(entry =>
      entry.isFile() && ['install-state.gz', '.DS_Store'].includes(entry.name));
  }
  if (!info.isFile()) return false;
  return basename(path) === '.DS_Store' || ['.env', '.env.local', '.env.development',
    '.sj-env-key', '.pnp.cjs', '.yarn/install-state.gz'].includes(path);
}

// Allocated bytes on cloned volumes can be shared. This is only a logical pool quota.
function measure(dir) {
  let bytes = 0, files = 0;
  const dirs = [dir];
  while (dirs.length) {
    const base = dirs.pop();
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const path = join(base, entry.name);
      if (entry.isDirectory()) dirs.push(path);
      else if (entry.isFile()) {
        bytes += lstatSync(path).size;
        files++;
      }
    }
  }
  return { bytes, files };
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Snapshot content is copied out of the mutable slot. Never link an original inode.
async function snapshot(source, target, kind, files) {
  if (target && !await mkdir(target, { recursive: true })) throw new Error('版本目录已经存在');
  const manifest = [];
  async function copy(path, rel) {
    const entry = lstatSync(path, { bigint: true });
    if (entry.isDirectory()) {
      if (rel) {
        if (target) await mkdir(join(target, rel));
        manifest.push([rel, 'directory']);
      }
      for (const name of (await readdir(path)).sort()) {
        await copy(join(path, name), rel ? rel + '/' + name : name);
      }
    } else if (entry.isFile()) {
      const dest = target ? join(target, rel) : path;
      const mode = Number(entry.mode);
      if (target) {
        await copyFile(path, dest, constants.COPYFILE_EXCL);
        await chmod(dest, mode & 0o555);
      }
      manifest.push([rel, 'file', await digest(dest), mode & 0o111]);
      files?.push(normalizeNfcPath(rel));
    } else throw new Error('快照中不能含链接或设备文件，请先导出文件内容');
    const after = lstatSync(path, { bigint: true });
    if (after.ino !== entry.ino || after.ctimeNs !== entry.ctimeNs) throw new Error('生成快照时来源有改动，请重试');
  }
  const info = lstatSync(source);
  if (kind === 'directory' ? !info.isDirectory() : !info.isFile()) throw new Error('版本类型与文件不一致');
  if (target && inside(realpathSync(source), realpathSync(target))) throw new Error('不能把版本发布到来源目录内');
  await copy(source, kind === 'directory' ? '' : basename(source));
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

// Do not rewrite immutable history during a schema upgrade. Derive the two
// missing Git pointers from the same task and repository for legacy rows.
const revisionSelect = `SELECT r.*,
  CASE WHEN r.repoKey IS NOT NULL AND r.taskBaseSha IS NULL THEN
    (SELECT coalesce(first.taskBaseSha,first.baseSha) FROM revisions first
      WHERE first.workRef=r.workRef AND first.repoKey=r.repoKey ORDER BY first.ordinal LIMIT 1)
  END AS legacyBase,
  CASE WHEN r.repoKey IS NOT NULL AND r.parentRevSha IS NULL THEN
    (SELECT prev.headSha FROM revisions prev WHERE prev.workRef=r.workRef AND prev.repoKey=r.repoKey
      AND prev.ordinal<r.ordinal ORDER BY prev.ordinal DESC LIMIT 1)
  END AS legacyParent FROM revisions r`;

function revision(row) {
  if (!row) return null;
  const { docsJson, mediaJson, changedFiles, sourceBinding, legacyBase, legacyParent, ...data } = row;
  return { ...data, docs: JSON.parse(docsJson), media: JSON.parse(mediaJson),
    changedFiles: JSON.parse(changedFiles), sourceBinding: sourceBinding ? JSON.parse(sourceBinding) : null,
    taskBaseSha: row.taskBaseSha ?? legacyBase ?? row.baseSha, parentRevSha: row.parentRevSha ?? legacyParent ?? row.baseSha };
}

function parseChanges(raw) {
  const parts = raw.split('\0'), changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    changes.push({ status: parts[i], path: normalizeNfcPath(parts[i + 1]) });
  }
  return changes;
}

function installed(command) {
  const windows = process.platform === 'win32';
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of windows ? ['.exe', '.cmd', '.bat'] : ['']) {
      const path = join(dir, command + ext);
      try {
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) return true;
      } catch { /* Try next PATH entry. */ }
    }
  }
  return false;
}

export class SharedTaskStore {
  constructor(options = {}) {
    if (typeof options === 'string') options = { dataRoot: options };
    const root = resolve(options.dataRoot || process.env.SUPERJARVIS_DATA_DIR || join(homedir(), '.superjarvis'));
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.dataRoot = realpathSync(root);
    this.runtimeTmpRoot = options.runtimeTmpRoot;
    this.productionDataDir = options.productionDataDir ?? options.stateDir;
    this.stateDir = options.stateDir;
    for (const name of ['repos', 'pool', 'tasks', 'deps', '.trash']) {
      const dir = join(this.dataRoot, name);
      if (!existsSync(join(dir, '.metadata_never_index'))) {
        mkdirSync(dir, { recursive: true });
        excludeFromIndexing(dir, { tmutil: options.tmutil ?? true });
      }
    }
    this.db = new DatabaseSync(join(this.dataRoot, 'hub.sqlite'));
    try {
      this.db.exec(schema);
      this.transaction(migrate);
    }
    catch (error) { this.db.close(); throw error; }
  }

  close() { this.db.close(); }

  // No async callbacks here. All filesystem/Git preparation precedes the short SQL transaction.
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn(this.db);
      if (value?.then) throw new TypeError('事务中不能等待异步操作');
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  saveProjectAssets({ projectKey, sources, ...assets }) {
    if (!Array.isArray(sources)) throw new TypeError('请提供项目来源列表');
    this.transaction(db => db.prepare(`INSERT INTO project_assets VALUES (?,?,?,?)
      ON CONFLICT(projectKey) DO UPDATE SET assetsJson=excluded.assetsJson,
      sourcesJson=excluded.sourcesJson,updatedAt=excluded.updatedAt`)
      .run(key(projectKey), JSON.stringify(assets), JSON.stringify(sources), Date.now()));
    return this.getProjectAssets(projectKey);
  }

  getProjectAssets(projectKey) {
    const row = this.db.prepare('SELECT * FROM project_assets WHERE projectKey=?').get(key(projectKey));
    return row ? { projectKey: row.projectKey, ...JSON.parse(row.assetsJson), sources: JSON.parse(row.sourcesJson) } : null;
  }

  // Alias uniqueness is scoped to a project AND matter. Ad-hoc sources need neither.
  setWorkScopes(workRef, scopes) {
    if (!Array.isArray(scopes)) throw new TypeError('请提供任务来源列表');
    this.transaction(db => {
      db.prepare('DELETE FROM work_scopes WHERE workRef=?').run(key(workRef));
      for (const scope of scopes) this.#saveScope(workRef, scope, false);
    });
    return this.getWorkAssets(workRef);
  }

  #saveScope(workRef, scope, replace) {
    const { projectKey = null, matterId = null } = scope;
    const scopeId = scope.scopeId ?? JSON.stringify([projectKey, matterId, scope.alias ?? scope.sourceId ?? 'main']);
    this.db.prepare(`INSERT INTO work_scopes VALUES (?,?,?,?,?)
      ${replace ? 'ON CONFLICT(workRef,scopeId) DO UPDATE SET scopeJson=excluded.scopeJson,projectKey=excluded.projectKey,matterId=excluded.matterId' : ''}`)
      .run(key(workRef), scopeId, projectKey, matterId, JSON.stringify({ ...scope, scopeId }));
    return scopeId;
  }

  addWorkScope(workRef, scope) {
    return this.transaction(() => this.#saveScope(workRef, scope, true));
  }

  mountAdHoc(workRef, source) {
    return this.addWorkScope(workRef, { scopeId: randomUUID(), alias: source.alias ?? 'main', adHoc: true, sources: [source] });
  }

  getWorkAssets(workRef) {
    const scopes = this.db.prepare('SELECT scopeJson FROM work_scopes WHERE workRef=? ORDER BY rowid')
      .all(key(workRef)).map(row => JSON.parse(row.scopeJson));
    return { workRef, scopes };
  }

  async preflight(scopes, { minFreeBytes = GiB, timeoutMs = 3000 } = {}) {
    const start = performance.now(), errors = [], warnings = [];
    const freeBytes = getDiskFreeBytes(this.dataRoot);
    if (freeBytes < minFreeBytes) errors.push('可用磁盘空间不足，请先清理磁盘');
    if (Number(process.versions.node.split('.')[0]) < 22 || !existsSync(process.execPath)) errors.push('请安装 Node 22 或更高版本');
    const sources = scopes.flatMap(scope => {
      const project = scope.projectKey ?? scope.projectId;
      const assets = project && this.getProjectAssets(project);
      const list = scope.sources ?? (scope.source && [scope.source]) ?? (scope.kind ? [scope] : assets?.sources) ?? [scope];
      const multiRepo = list.filter(s => s.kind === 'git').length > 1;
      return list.map(source => {
        const projectKey = project ?? source.projectKey ?? source.projectId;
        const repoKey = source.repoKey ?? scope.repoKey ?? (projectKey && !multiRepo ? projectKey :
          'source-' + createHash('sha256').update(JSON.stringify([projectKey, source.alias,
            source.remoteUrl ?? source.url ?? source.localPath ?? source.path])).digest('hex').slice(0, 24));
        return { ...source, projectKey, ...(source.kind === 'git' && { repoKey }) };
      });
    });
    const results = await Promise.all(sources.map(async source => {
      const { localPath = source.path ?? source.userLocalPath, remoteUrl, branch = source.defaultBranch } = source;
      try {
        let pkg = source.pkgManager;
        if (localPath) {
          accessSync(localPath, constants.R_OK);
          if (statSync(localPath).isDirectory()) pkg ??= detectPackageManager(localPath);
        } else if (!remoteUrl && !source.url && !['mcp', 'cloud-doc'].includes(source.kind)) {
          throw new Error('没有找到来源目录或网址');
        }
        if (pkg && !installed(pkg) && !(pkg === 'pip' && installed('pip3'))) throw new Error('找不到 ' + pkg);
        if (source.kind !== 'git') return { ...source, pkgManager: pkg };
        if (!installed('git')) throw new Error('找不到 Git');
        if (localPath) await gitRun(localPath, ['rev-parse', '--git-dir'], { timeoutMs });
        const url = remoteUrl || source.url;
        if (!url) return { ...source, pkgManager: pkg };
        if (!source.projectKey) {
          const ref = branch ? 'refs/heads/' + branch : 'HEAD';
          try {
            const listed = await gitRun(this.dataRoot, ['ls-remote', '--exit-code', '--', url, ref], { timeoutMs });
            const headSha = listed.split('\n').find(line => line.endsWith('\t' + ref))?.split('\t')[0];
            if (!headSha) throw new Error('找不到指定的分支');
            return { ...source, headSha, pkgManager: pkg, offlineFallback: false };
          } catch {
            if (!localPath) throw new Error('无法连接远端仓库，请检查地址、分支和访问权限');
            const headSha = (await gitRun(localPath, ['rev-parse', '--verify', ref], { timeoutMs })).trim();
            warnings.push('无法连接远端仓库，已使用本机目录的提交');
            return { ...source, headSha, pkgManager: pkg, offlineFallback: true };
          }
        }
        const repoKey = source.repoKey ?? source.projectKey;
        const hubDir = await ensureBareHub(this.dataRoot, key(repoKey));
        const result = await syncRemoteRepo(hubDir, url, { branch, timeoutMs });
        if (result.warning) warnings.push(result.warning);
        if (!result.headSha && !localPath) errors.push('远端不可用，尚无可用的本地版本');
        return { ...source, ...result, pkgManager: pkg };
      } catch (e) {
        errors.push(e.message);
        return { ...source, error: e.message };
      }
    }));
    return { ok: !errors.length, errors, warnings, freeBytes, sources: results, durationMs: performance.now() - start };
  }

  async #track(kind, workRef, fn) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO hub_operations VALUES (?,?,?,?,?)').run(id, kind, key(workRef), process.pid, Date.now());
    try { return await fn(); }
    finally { this.db.prepare('DELETE FROM hub_operations WHERE id=?').run(id); }
  }

  writebackThreeWay({ workRef, ...args }) {
    return this.#track('writeback', workRef, async () => ({ ...await writebackThreeWay(args), workRef }));
  }

  undoWriteback(receipt) {
    return this.#track('writeback', receipt.workRef, () => undoWriteback(receipt));
  }

  getRevision(workRef, revName) {
    return revision(this.db.prepare(revisionSelect + ' WHERE r.workRef=? AND r.revName=?').get(key(workRef), revName));
  }

  listRevisions(workRef) {
    return this.db.prepare(revisionSelect + ' WHERE r.workRef=? ORDER BY r.ordinal').all(key(workRef)).map(revision);
  }

  #task(workRef) { return uniqueDirectory(join(this.dataRoot, 'tasks'), key(workRef)); }
  #hub(repoKey) { return join(this.dataRoot, 'repos', key(repoKey) + '.git'); }

  async #nextOrdinal(workRef, task) {
    // A restored database may lag both snapshots and Git's packed or loose refs.
    let last = this.db.prepare('SELECT coalesce(max(ordinal),0) AS n FROM revisions WHERE upper(workRef)=?')
      .get(refKey(workRef)).n;
    const include = name => {
      if (/^r\d+$/i.test(name)) last = Math.max(last, Number(name.slice(1)));
    };
    const dir = join(task, 'snapshots');
    if (existsSync(dir)) for (const name of readdirSync(dir)) include(name);
    const repos = join(this.dataRoot, 'repos');
    for (const repo of readdirSync(repos, { withFileTypes: true })) {
      if (!repo.isDirectory() || !repo.name.endsWith('.git')) continue;
      const hub = join(repos, repo.name);
      if (!existsSync(join(hub, 'HEAD'))) continue;
      const prefix = 'refs/sj/tasks/' + workRef + '/';
      const refs = await gitRun(hub, ['for-each-ref', '--ignore-case', '--format=%(refname)', prefix]);
      for (const ref of refs.split('\n')) if (refKey(ref).startsWith(refKey(prefix))) include(ref.slice(prefix.length));
    }
    if (!Number.isSafeInteger(last + 1)) throw new Error('无法确定下一个版本号，请检查已有版本');
    return last + 1;
  }

  materializeView(workRef) {
    const dir = this.#task(workRef), file = join(dir, 'state.view.json');
    mkdirSync(dir, { recursive: true });
    const temp = file + '.' + randomUUID();
    // Serialize even an explicit repair with the transaction publishing the next version.
    this.transaction(() => {
      const view = { ...this.getWorkAssets(workRef), revisions: this.listRevisions(workRef) };
      try {
        writeFileSync(temp, JSON.stringify(view, null, 2), { flag: 'wx', mode: 0o444, flush: true });
        renameSync(temp, file);
      } finally { rmSync(temp, { force: true }); }
    });
    return file;
  }

  async publishRevision(input) {
    const workRef = key(input.workRef), task = this.#task(workRef);
    const { kind, docs = [], media = [] } = input;
    if (!['git-tree', 'file', 'directory'].includes(kind)) throw new TypeError('请选择交付版本的类型');
    const docsJson = JSON.stringify(docs), mediaJson = JSON.stringify(media);
    const { summary = null, sourceBinding = null, changedFileCount } = input;
    if (input.changedFiles !== undefined && (!Array.isArray(input.changedFiles) ||
        !input.changedFiles.every(name => typeof name === 'string' && name.length))) throw new Error('请提供有效的文件名列表');
    if (changedFileCount !== undefined && (!Number.isSafeInteger(changedFileCount) || changedFileCount < 0)) {
      throw new Error('改动文件数必须为非负整数');
    }
    if (summary !== null && typeof summary !== 'string') throw new Error('请用文字说明这次改动');
    if (sourceBinding !== null && (typeof sourceBinding !== 'object' || Array.isArray(sourceBinding))) {
      throw new Error('请检查版本来源信息');
    }
    const bindingJson = sourceBinding === null ? null : JSON.stringify(sourceBinding);
    let changedFiles = input.changedFiles?.slice();
    return this.#track('publish', workRef, () => withFileLock(join(task, 'publish.lock'), async () => {
      const ordinal = await this.#nextOrdinal(workRef, task);
      const revName = 'r' + ordinal;
      if (input.revName != null && input.revName !== revName) throw new Error('请发布下一个版本 ' + revName);
      let repoKey = null, baseSha = null, headSha = null, treeSha = null, snapshotDir = null, manifestDigest = null;
      let { taskBaseSha = null, parentRevSha = null } = input;
      let ownsSnapshot = false;
      if (kind === 'git-tree') {
        repoKey = key(input.repoKey ?? input.projectKey);
        const hub = this.#hub(repoKey);
        for (const sha of [input.baseSha, input.headSha, taskBaseSha ?? input.baseSha, parentRevSha ?? input.baseSha]) {
          if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('请提供完整的 Git 提交编号');
        }
        [baseSha, headSha] = [input.baseSha, input.headSha];
        const prior = revision(this.db.prepare(revisionSelect +
          ' WHERE r.workRef=? AND r.repoKey=? ORDER BY r.ordinal DESC LIMIT 1').get(workRef, repoKey));
        parentRevSha ??= prior?.headSha ?? baseSha;
        taskBaseSha ??= prior?.taskBaseSha ?? prior?.baseSha ?? baseSha;
        for (const sha of new Set([taskBaseSha, parentRevSha, baseSha])) {
          await gitRun(hub, ['merge-base', '--is-ancestor', sha, headSha]);
        }
        changedFiles ??= (await gitRun(hub, ['diff', '--name-only', '--no-renames', '-z', baseSha, headSha, '--']))
          .split('\0').filter(Boolean).map(normalizeNfcPath);
        treeSha = (await gitRun(hub, ['rev-parse', headSha + '^{tree}'])).trim();
        if (input.treeSha && treeSha !== input.treeSha) throw new Error('交付内容与指定的提交不一致');
        await pinRevisionRef(hub, workRef, revName, headSha);
      } else {
        const source = resolve(input.filePath ?? input.snapshotDir ?? input.sourcePath);
        const root = join(task, 'snapshots');
        const tombstones = input.tombstones ?? sourceBinding?.tombstones ?? [];
        const [alias, version, ...extra] = relative(join(task, 'overlay'), source).split(sep);
        const manifestFile = alias && alias !== '..' && version && !extra.length && join(root, 'folders', alias, 'r0.json');
        const manifest = input.baseManifest ?? (manifestFile && existsSync(manifestFile) && JSON.parse(readFileSync(manifestFile, 'utf8')));
        if (kind === 'directory' && manifest && !changedFiles) {
          changedFiles = changedFolderFiles(manifest, source, tombstones);
        }
        const staging = join(root, '.' + randomUUID());
        try {
          const paths = [];
          manifestDigest = await snapshot(source, staging, kind, paths);
          changedFiles ??= [...new Set([...paths, ...tombstones])].sort();
          if (input.manifestDigest && input.manifestDigest !== manifestDigest) throw new Error('快照内容与清单不一致');
          snapshotDir = join(root, revName);
          if (existsSync(snapshotDir)) {
            // A publisher may have exited between rename and SQL COMMIT.
            // Resume only if every path, file digest and executable bit matches.
            if (await snapshot(snapshotDir, null, 'directory') !== manifestDigest) {
              throw new Error('上次发布中断，已保留内容不同的快照，请核对后再发布');
            }
          } else {
            await rename(staging, snapshotDir);
            ownsSnapshot = true;
          }
        } finally { await rm(staging, { recursive: true, force: true }); }
      }
      try {
        this.transaction(db => db.prepare(`INSERT INTO revisions
          (workRef,revName,ordinal,kind,repoKey,baseSha,headSha,treeSha,snapshotDir,manifestDigest,docsJson,mediaJson,createdAt,
           changedFiles,changedFileCount,summary,taskBaseSha,parentRevSha,sourceBinding)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(workRef, revName, ordinal, kind, repoKey, baseSha, headSha,
            treeSha, snapshotDir, manifestDigest, docsJson, mediaJson, Date.now(), JSON.stringify(changedFiles),
            changedFileCount ?? changedFiles.length, summary, taskBaseSha, parentRevSha, bindingJson));
      } catch (error) {
        if (ownsSnapshot) await rm(snapshotDir, { recursive: true, force: true });
        throw error;
      }
      const published = this.getRevision(workRef, revName);
      try { this.materializeView(workRef); }
      catch (cause) {
        throw Object.assign(new Error('版本已发布，但查看文件未更新，请重新生成查看文件', { cause }), { published });
      }
      return published;
    }));
  }

  async diffRevisions(workRef, fromRev, toRev) {
    const from = this.getRevision(workRef, fromRev), to = this.getRevision(workRef, toRev);
    if (!from || !to || from.kind !== to.kind || from.repoKey !== to.repoKey) throw new Error('请选取同一来源的两个已有版本');
    const git = from.kind === 'git-tree';
    const cwd = git ? this.#hub(from.repoKey) : dirname(from.snapshotDir);
    const args = git ? [from.headSha, to.headSha] : ['--no-index', '--', fromRev, toRev];
    const diff = (...format) => (git ? gitRun : gitDiffNoIndex)(cwd,
      ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-renames', ...format, ...args]);
    const [raw, diffStat, unifiedDiff] = await Promise.all([diff('--name-status', '-z'), diff('--stat'), diff('--patch')]);
    const changes = parseChanges(raw);
    if (!git) for (const change of changes) change.path = change.path.slice(change.path.indexOf('/') + 1);
    return { fromRev, toRev, changes, changedFiles: changes.map(c => c.path), diffStat, unifiedDiff };
  }

  registerRuntimeRun({ runToken = randomUUID(), workRef, leaseId, pid, pgid = null, ports = [] }) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !ports.every(p => Number.isInteger(p) && p > 0 && p < 65536 && p !== 4318)) {
      throw new Error('进程编号或端口无效，不能使用在线服务的端口');
    }
    this.transaction(db => {
      const slot = leaseId && db.prepare('SELECT slotId,workRef FROM slot_leases WHERE leaseId=? AND removing=0').get(leaseId);
      if (leaseId && (!slot || refKey(slot.workRef) !== refKey(workRef))) throw new Error('任务与工作目录不匹配');
      const blocks = db.prepare('SELECT slotId,portBase FROM slot_leases WHERE portBase IS NOT NULL').all();
      if (blocks.some(b => b.slotId !== slot?.slotId && ports.some(p => p >= b.portBase && p < b.portBase + 100))) {
        throw new Error('端口已分给其他工作目录');
      }
      const busy = new Set(db.prepare('SELECT ports FROM runtime_runs').all().flatMap(r => JSON.parse(r.ports)));
      if (ports.some(port => busy.has(port))) throw new Error('端口已被其他任务占用');
      db.prepare('INSERT INTO runtime_runs VALUES (?,?,?,?,?,?,?)')
        .run(runToken, key(workRef), slot?.slotId ?? null, pid, pgid, JSON.stringify(ports), Date.now());
    });
    return runToken;
  }

  finishRuntimeRun(runToken) {
    return this.db.prepare('DELETE FROM runtime_runs WHERE runToken=?').run(runToken).changes === 1;
  }

  getActiveBlockingWork() {
    if (!this.db.isTransaction) this.#reapExpired();
    return this.db.prepare(`SELECT 'slot' AS kind,workRef,leaseId AS id,pid FROM slot_leases WHERE leaseId IS NOT NULL
      UNION ALL SELECT kind,workRef,id,pid FROM hub_operations
      UNION ALL SELECT 'runtime',workRef,runToken,pid FROM runtime_runs`).all()
      .map(row => ({ ...row, ownerAlive: alive(row.pid) }));
  }

  // Interrupted writes need inspection, but no longer represent a running
  // process. In particular they cannot permanently prevent a host restart.
  listRecoveryRequired() {
    return [
      ...this.db.prepare("SELECT * FROM slot_leases WHERE status='recovery-required'").all()
        .map(row => ({ ...row, kind: 'slot' })),
      ...this.db.prepare('SELECT * FROM interrupted_operations').all()
        .map(row => ({ ...row, status: 'recovery-required' })),
    ];
  }

  listRecoverySlots() {
    return this.db.prepare(`SELECT slotId,projectKey,slotIndex,workRef,status,recoveryReason,lastUsedAt
      FROM slot_leases WHERE status='recovery-required' ORDER BY lastUsedAt DESC,slotId`)
      .all().map(row => ({ ...row }));
  }

  // A restored database can predate a whole worktree. Never adopt the
  // identity (or the HEAD) of a directory discovered by enumerating the pool.
  #discoverSlots(projectKey) {
    const dir = join(this.dataRoot, 'pool', projectKey);
    const known = new Set(this.db.prepare('SELECT slotIndex FROM slot_leases WHERE projectKey=?')
      .all(projectKey).map(row => row.slotIndex));
    for (const name of readdirSync(dir)) {
      if (!/^slot-(0|[1-9]\d*)$/.test(name)) continue;
      const index = Number(name.slice(5));
      if (!Number.isSafeInteger(index) || known.has(index)) continue;
      this.transaction(() => this.#recordUnknown(projectKey, index, join(dir, name)));
    }
  }

  #recordUnknown(projectKey, index, slotPath) {
    if (!lstatSync(slotPath, { throwIfNoEntry: false })) return false;
    this.db.prepare(`INSERT INTO slot_leases
      (slotId,projectKey,slotIndex,slotPath,lastUsedAt,status,recoveryReason)
      VALUES (?,?,?,?,?,'recovery-required',?) ON CONFLICT(projectKey,slotIndex) DO NOTHING`)
      .run(projectKey + ':' + index, projectKey, index, slotPath,
      Date.now(), '磁盘上有未登记的工作目录，请先确认其中的文件已保存');
    return true;
  }

  reserveSlot({ projectKey, workRef, role, maxSlots, leaseMs, commitSha = null }) {
    projectKey = key(projectKey);
    const hub = this.#hub(projectKey);
    if (!directoryId(hub) || normalizeNfcPath(basename(realpathSync.native(hub))) !== projectKey + '.git') {
      throw new Error('找不到本项目的独立仓库，请核对编号的大小写');
    }
    const poolDir = uniqueDirectory(join(this.dataRoot, 'pool'), projectKey);
    this.#task(workRef);
    this.#reapExpired();
    this.#discoverSlots(projectKey);
    const list = this.db.prepare('SELECT * FROM slot_leases WHERE projectKey=? ORDER BY slotIndex');
    const idle = rows => rows.find(r => r.status === 'available' && !r.leaseId && !r.removing && !this.#busy(r));
    // Run Git without holding the database writer lock. Recheck ownership
    // inside the transaction and bind the verified HEAD to this reservation.
    for (;;) {
      const candidate = idle(list.all(projectKey));
      const state = candidate && this.#inspectSlot(candidate);
      const lease = this.transaction(() => {
        const rows = list.all(projectKey);
        const cached = idle(rows);
        if (candidate?.slotId !== cached?.slotId || (cached && !this.#sameSlot(candidate, cached))) return;
        if (cached && state.reason) {
          this.#requireRecovery(cached, state.reason);
          return;
        }
        const healthy = rows.filter(r => r.status !== 'recovery-required');
        let slotIndex = cached?.slotIndex ?? 0;
        if (!cached) while (rows.some(r => r.slotIndex === slotIndex)) slotIndex++;
        if (!cached && healthy.length >= maxSlots) throw new Error('所有工作目录都在使用中，请稍后再试');
        const slotPath = join(poolDir, 'slot-' + slotIndex);
        if (!cached && this.#recordUnknown(projectKey, slotIndex, slotPath)) return;
        return this.#leaseSlot({ projectKey, slotIndex, slotPath, workRef, role, leaseMs, initialSha: state?.head ?? commitSha });
      });
      if (lease) return { ...lease, previousHead: state?.head ?? null };
    }
  }

  #leaseSlot({ projectKey, slotIndex, slotPath, workRef, role, leaseMs, initialSha }) {
    const db = this.db;
    const now = Date.now();
    const slotId = projectKey + ':' + slotIndex, leaseId = randomUUID();
    const used = new Set(db.prepare('SELECT portBase FROM slot_leases WHERE portBase IS NOT NULL').all().map(r => r.portBase));
    for (const run of db.prepare('SELECT ports FROM runtime_runs').all()) {
      for (const port of JSON.parse(run.ports)) used.add(Math.floor(port / 100) * 100);
    }
    let portBase = 12000;
    while (used.has(portBase)) portBase += 100;
    if (portBase > 64900) throw new Error('没有可用的端口，请先停止闲置服务');
    db.prepare(`INSERT INTO slot_leases (slotId,projectKey,slotIndex,slotPath,leaseId,workRef,role,pid,
      heartbeatAt,expiresAt,portBase,lastUsedAt,status,ownerStartedAt,initialSha)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'leased',?,?)
      ON CONFLICT(slotId) DO UPDATE SET leaseId=excluded.leaseId,workRef=excluded.workRef,role=excluded.role,
      pid=excluded.pid,heartbeatAt=excluded.heartbeatAt,expiresAt=excluded.expiresAt,portBase=excluded.portBase,
      status=excluded.status,ownerStartedAt=excluded.ownerStartedAt,initialSha=excluded.initialSha,
      lastUsedAt=excluded.lastUsedAt`).run(slotId, projectKey, slotIndex, slotPath, leaseId, key(workRef), role,
        process.pid, now, now + leaseMs, portBase, now, startedAt, initialSha);
    return { slotId, slotPath, leaseId, slotIndex, portBase };
  }

  // Called immediately after a successful worktree add, never on discovering
  // an existing path. All reuse and removal passes through the same check.
  verifySlot(leaseId, { created = false, expectedHead, checkedOut = false } = {}) {
    const row = this.db.prepare('SELECT * FROM slot_leases WHERE leaseId=?').get(leaseId);
    if (row && expectedHead) {
      const { reason } = this.#inspectSlot(row, expectedHead);
      if (reason) {
        this.#requireRecovery(row, reason);
        throw Object.assign(new Error(reason + '，已保留原文件'), { code: 'SLOT_RECOVERY_REQUIRED' });
      }
      // Only advance the baseline after the checkout succeeded. A failed
      // checkout must not authorize a new, unverified HEAD after restart.
      if (checkedOut && row.initialSha !== expectedHead) {
        const changed = this.db.prepare("UPDATE slot_leases SET initialSha=? WHERE leaseId=? AND status='leased'")
          .run(expectedHead, leaseId).changes;
        if (!changed) throw new Error('工作目录已释放，已停止操作');
      }
      return;
    }
    const id = row && worktreeId(row, this.#hub(row.projectKey));
    if (!id || (created ? row.directoryId : id !== row.directoryId)) throw new Error('无法确认工作目录的归属，已保留原文件');
    if (created) {
      const result = this.db.prepare('UPDATE slot_leases SET directoryId=? WHERE leaseId=? AND removing=0').run(id, leaseId);
      if (!result.changes) throw new Error('工作目录已释放，已停止操作');
    }
  }

  heartbeatSlot(leaseId, leaseMs) {
    const now = Date.now();
    return this.db.prepare("UPDATE slot_leases SET heartbeatAt=?,expiresAt=? WHERE leaseId=? AND pid=? AND ownerStartedAt=? AND status='leased'")
      .run(now, now + leaseMs, leaseId, process.pid, startedAt).changes === 1;
  }

  #busy(slot) {
    return slot.status === 'recovery-required' || this.#inUse(slot);
  }

  #inUse(slot) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM runtime_runs WHERE slotId=? OR (slotId IS NULL AND upper(workRef)=?)
      UNION ALL SELECT 1 FROM hub_operations WHERE upper(workRef)=? LIMIT 1`)
      .get(slot.slotId, refKey(slot.workRef ?? ''), refKey(slot.workRef ?? '')));
  }

  #release(leaseId) {
    this.db.prepare(`UPDATE slot_leases SET leaseId=NULL,role=NULL,pid=NULL,heartbeatAt=NULL,expiresAt=NULL,removing=0,
      status='available',ownerStartedAt=NULL,portBase=NULL,lastUsedAt=? WHERE leaseId=?`).run(Date.now(), leaseId);
  }

  #sameSlot(a, b) {
    return a.directoryId === b.directoryId && a.slotPath === b.slotPath && a.lastUsedAt === b.lastUsedAt &&
      a.workRef === b.workRef && a.initialSha === b.initialSha && a.status === b.status && a.leaseId === b.leaseId;
  }

  #inspectSlot(row, expectedHead) {
    try {
      const path = join(this.dataRoot, 'pool', row.projectKey, 'slot-' + row.slotIndex);
      if (!row.directoryId || path !== row.slotPath ||
          worktreeId(row, this.#hub(row.projectKey)) !== row.directoryId) {
        return { reason: '未能确认工作目录的归属，请先检查原文件' };
      }
      const { branch, head, dirty, hasIndexLock, ignoredPaths, registeredSubmodules } = inspectGitWorktreeState(path);
      if (hasIndexLock || branch !== null || !head) return { reason: '工作目录正被 Git 使用或检出了分支，请先检查' };
      // Include ignored caches, tracked directories and submodules. The
      // status listing alone cannot reveal a bare clone inside node_modules.
      if (containsGitRepository(path, { skipRoot: true, allowedSubmodules: new Set(registeredSubmodules) })) {
        return { reason: '工作目录中有嵌套的 Git 仓库，或部分目录无法读取，已保留原文件' };
      }
      const unknown = ignoredPaths.find(name => !rebuildable(path, name));
      if (unknown) return { reason: 'Git 忽略了「' + unknown + '」，无法确认能否重新生成，已保留原文件' };
      if (dirty) return { reason: '有未提交的改动或未跟踪的文件，请先保存' };
      if (expectedHead) {
        if (head !== expectedHead) return { reason: '检查期间提交有变化，请先核对' };
      } else if (head !== row.initialSha && !this.db.prepare(`SELECT 1 FROM revisions
          WHERE upper(workRef)=? AND repoKey=? AND headSha=?`).get(refKey(row.workRef ?? ''), row.projectKey, head)) {
        return { reason: '无法确认当前提交已经发布，请先检查工作目录' };
      }
      return { head, registeredSubmodules };
    } catch {
      return { reason: '无法核实工作目录的 Git 状态，请先检查原文件' };
    }
  }

  #requireRecovery(row, reason) {
    this.db.prepare(`UPDATE slot_leases SET status='recovery-required',recoveryReason=?,leaseId=NULL,
      expiresAt=NULL,portBase=NULL,removing=0 WHERE slotId=? AND status=? AND leaseId IS ? AND lastUsedAt=?
      AND directoryId IS ?`).run(reason, row.slotId, row.status, row.leaseId, row.lastUsedAt, row.directoryId);
  }

  acknowledgeRecoveredSlotById(slotId) {
    if (typeof slotId !== 'string' || !slotId.trim()) {
      throw Object.assign(new Error('请提供工作目录编号。'), { status: 400 });
    }
    const row = this.db.prepare("SELECT slotPath FROM slot_leases WHERE slotId=? AND status='recovery-required'").get(slotId);
    if (!row) throw Object.assign(new Error('找不到需要恢复的工作目录，请刷新列表。'), { status: 404 });
    if (!this.acknowledgeRecoveredSlot(row.slotPath)) {
      throw Object.assign(new Error('工作目录的状态已变化，请刷新列表后重试。'), { status: 409 });
    }
    return { acknowledged: true, slotId };
  }

  // Explicit acknowledgement only releases a verified clean worktree, or a
  // vacant path after the operator has moved the files to safety. Never reset,
  // delete, or adopt a stranger's files in response to an acknowledgement.
  acknowledgeRecoveredSlot(slotPath) {
    const lookup = this.db.prepare("SELECT * FROM slot_leases WHERE slotPath=? AND status='recovery-required'");
    const path = resolve(slotPath);
    const row = lookup.get(path);
    if (!row || row.leaseId || this.#inUse(row)) return false;
    const present = !!lstatSync(path, { throwIfNoEntry: false });
    if (present) {
      const { reason } = this.#inspectSlot(row);
      if (reason) throw Object.assign(new Error(reason + '，请先保存并移走改动或恢复原目录'), { status: 409 });
    }
    return this.transaction(db => {
      const current = lookup.get(path);
      if (!current || !this.#sameSlot(row, current) || this.#inUse(current)) return false;
      if (present) {
        if (worktreeId(current, this.#hub(current.projectKey)) !== current.directoryId) return false;
        db.prepare(`UPDATE slot_leases SET status='available',recoveryReason=NULL,pid=NULL,ownerStartedAt=NULL,
          role=NULL,heartbeatAt=NULL,lastUsedAt=? WHERE slotId=?`).run(Date.now(), current.slotId);
      } else {
        if (lstatSync(path, { throwIfNoEntry: false })) return false;
        db.prepare('DELETE FROM slot_leases WHERE slotId=?').run(current.slotId);
      }
      return true;
    });
  }

  #reapExpired() {
    const atomic = fn => this.db.isTransaction ? fn() : this.transaction(fn);
    const owner = pid => this.db.prepare('SELECT ownerStartedAt FROM process_owners WHERE pid=?').get(pid)?.ownerStartedAt;
    const running = (pid, time) => alive(pid) && !(owner(pid) > time);
    for (const run of this.db.prepare('SELECT runToken,pid,startedAt FROM runtime_runs').all()) {
      if (!running(run.pid, run.startedAt)) this.db.prepare(
        'DELETE FROM runtime_runs WHERE runToken=? AND pid=? AND startedAt=?').run(run.runToken, run.pid, run.startedAt);
    }
    const transient = new Set(['preflight', 'detect', 'read', 'inspect', 'history', 'status', 'cleanup-legacy', 'gc']);
    for (const op of this.db.prepare('SELECT * FROM hub_operations').all()) {
      if (running(op.pid, op.startedAt)) continue;
      atomic(() => {
        // The host's deletion trigger keeps the reversal plan only if this
        // operation has already been archived when the active row disappears.
        if (!transient.has(op.kind)) {
          this.db.prepare(`INSERT OR IGNORE INTO interrupted_operations
            SELECT * FROM hub_operations WHERE id=? AND pid=? AND startedAt=?`).run(op.id, op.pid, op.startedAt);
          // A persistent trigger can ignore the insert even on a connection
          // without the host's TEMP trigger protecting DELETE.
          if (!this.db.prepare('SELECT 1 FROM interrupted_operations WHERE id=?').get(op.id)) return;
        }
        this.db.prepare('DELETE FROM hub_operations WHERE id=? AND pid=? AND startedAt=?').run(op.id, op.pid, op.startedAt);
      });
    }
    const expired = this.db.prepare("SELECT * FROM slot_leases WHERE status='leased' AND expiresAt<=?").all(Date.now());
    for (const row of expired) {
      const incarnation = owner(row.pid);
      const sameOwner = row.ownerStartedAt == null ? !(incarnation > row.heartbeatAt) : incarnation === row.ownerStartedAt;
      if (alive(row.pid) && (!incarnation || sameOwner)) continue;
      if (this.#busy(row)) continue;
      const { reason } = this.#inspectSlot(row);
      atomic(() => {
        const current = this.db.prepare("SELECT * FROM slot_leases WHERE leaseId=? AND status='leased' AND expiresAt<=?")
          .get(row.leaseId, Date.now());
        if (!current || current.heartbeatAt !== row.heartbeatAt || this.#busy(current)) return;
        if (!reason) return this.#release(row.leaseId);
        this.#requireRecovery(current, reason);
      });
    }
  }

  beginSlotRemoval(leaseId) {
    return this.transaction(db => {
      const row = db.prepare('SELECT * FROM slot_leases WHERE leaseId=?').get(leaseId);
      if (!row) return null;
      if (row.removing || this.#busy(row)) throw new Error('工作目录还在使用或移除中');
      db.prepare('UPDATE slot_leases SET removing=1 WHERE leaseId=?').run(leaseId);
      return row;
    });
  }

  endSlotRemoval(leaseId, success) {
    return this.db.prepare(success ? 'DELETE FROM slot_leases WHERE leaseId=? AND removing=1' :
      'UPDATE slot_leases SET removing=0 WHERE leaseId=? AND removing=1').run(leaseId).changes === 1;
  }

  releaseLease(leaseId, { failed = false } = {}) {
    return this.transaction(db => {
      const row = db.prepare('SELECT * FROM slot_leases WHERE leaseId=?').get(leaseId);
      if (!row) return false;
      if (row.removing || (!failed && this.#busy(row)) ||
        db.prepare('SELECT 1 FROM runtime_runs WHERE slotId=?').get(row.slotId)) {
        throw new Error('任务还在运行，请等发布、写回或后台服务结束');
      }
      if (failed && !row.directoryId) {
        if (lstatSync(row.slotPath, { throwIfNoEntry: false })) this.#requireRecovery(row, '工作目录创建中断，请先检查原文件');
        else db.prepare('DELETE FROM slot_leases WHERE leaseId=?').run(leaseId);
      } else this.#release(leaseId);
      return true;
    });
  }

  // Record intent first. A crash either leaves the original or a recoverable
  // trash entry. A slot row is removed only after the rename succeeds.
  #queue(path, { kind, workRef = null, projectKey = null, bytes, graceMs, slot, originalId }) {
    const id = randomUUID(), movedAt = Date.now(), trashPath = join(this.dataRoot, '.trash', id);
    const identity = directoryId(path);
    if (!identity || (originalId && originalId !== identity)) return null;
    let before;
    try { before = directoryTreeDigest(path); }
    catch { return null; }
    // An interrupted move has no trusted baseline. Recovery may finish
    // recording its location, but must never bless the contents it finds.
    this.db.prepare(`INSERT INTO trash_queue
      (id,kind,originalPath,trashPath,workRef,projectKey,bytes,movedAt,deleteAfter,pendingPid,directoryId)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, kind, path, trashPath, workRef, projectKey, bytes, movedAt, movedAt + graceMs, process.pid, identity);
    try {
      // Disk measurement and the wait for meta.lock can both be lengthy.
      // Validate again after recording intent, before committing the move.
      const state = slot && this.#inspectSlot(slot);
      const moved = this.transaction(db => {
        if (slot) {
          const row = db.prepare('SELECT * FROM slot_leases WHERE slotId=?').get(slot.slotId);
          if (!row || row.leaseId || row.removing || !this.#sameSlot(slot, row) || this.#busy(row)) return false;
          if (state.reason || row.directoryId !== identity || worktreeId(row, this.#hub(row.projectKey)) !== identity) {
            this.#requireRecovery(row, state.reason ?? '工作目录已经换过，请检查原文件');
            return false;
          }
        } else if (this.#protectedRefs().has(refKey(workRef)) || containsGitRepository(path)) return false;
        if (directoryId(path) !== identity || lstatSync(trashPath, { throwIfNoEntry: false })) return false;
        renameSync(path, trashPath);
        // A process may die after any chmod. Persist inode-bound permissions
        // with the fingerprint, before a future collector can start moving it.
        const recordModes = new Map();
        let after;
        try { after = directoryTreeDigest(trashPath, { recordModes }); }
        catch { after = null; }
        if (before.moveDigest !== after?.moveDigest || directoryId(trashPath) !== identity) {
          // Restore the original only if its name is still vacant. Otherwise
          // retain both locations and leave the queue entry non-deletable.
          if (directoryId(trashPath) === identity && !lstatSync(path, { throwIfNoEntry: false })) {
            renameSync(trashPath, path);
          } else {
            db.prepare('UPDATE trash_queue SET pendingPid=NULL WHERE id=?').run(id);
          }
          if (slot) this.#requireRecovery(slot, '移入回收目录期间文件有变化，已停止清理');
          return false;
        }
        if (slot) db.prepare('DELETE FROM slot_leases WHERE slotId=?').run(slot.slotId);
        db.prepare('UPDATE trash_queue SET pendingPid=NULL,contentDigest=?,submodulesJson=?,originalModesJson=? WHERE id=?')
          .run(after.contentDigest, slot ? JSON.stringify(state.registeredSubmodules) : null, JSON.stringify([...recordModes]), id);
        return true;
      });
      return moved ? { id, originalPath: path, trashPath, bytes, deleteAfter: movedAt + graceMs } : null;
    } finally {
      if (!existsSync(trashPath)) this.db.prepare('DELETE FROM trash_queue WHERE id=?').run(id);
    }
  }

  #recoverMoves(recoveryErrors) {
    const trash = join(this.dataRoot, '.trash'), recovered = new Set();
    // Older collectors staged a tree without journaling the phase. Rely
    // only on its recorded identity, never guess which modes they changed.
    const legacy = this.db.prepare(`SELECT * FROM trash_queue WHERE id=? AND pendingPid IS NULL
      AND purgeStage IS NULL AND purgePath IS NULL`);
    for (const entry of readdirSync(trash, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\.purge-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(entry.name)) continue;
      const parent = join(trash, entry.name);
      try {
        if (!directoryId(parent)) continue;
        for (const id of readdirSync(parent)) {
          if (id.startsWith('.sink-')) continue; // A moved file may not have passed its identity check.
          const item = legacy.get(id), staged = join(parent, id);
          if (item && item.trashPath === join(trash, id) && !lstatSync(item.trashPath, { throwIfNoEntry: false }) &&
              directoryId(staged) === item.directoryId) markPurge(this.db, item, 'staged', staged);
        }
      } catch (error) {
        recoveryErrors.push({ directory: entry.name, reason: error.message });
      }
    }
    const interrupted = this.db.prepare(
      'SELECT * FROM trash_queue WHERE purgeStage IS NOT NULL OR purgePath IS NOT NULL').all();
    for (const item of interrupted) {
      recovered.add(item.id);
      try {
        const { id, trashPath, purgeStage, purgePath } = item;
        if (!purgePath || !id || id !== basename(id) || id === '.' || id === '..' || trashPath !== join(trash, id)) continue;
        const parent = dirname(purgePath);
        if (dirname(parent) !== trash || !basename(parent).startsWith('.purge-') || purgePath !== join(parent, id)) continue;
        const parentInfo = lstatSync(parent, { throwIfNoEntry: false });
        if (parentInfo && !parentInfo.isDirectory()) continue;
        if (purgeStage === 'unlinking') {
          // Never replay a partial removal. Only remove the recorded, empty
          // sink after both names have gone. Unregistered siblings stay put.
          if (item.sinkRelMapJson != null || lstatSync(purgePath, { throwIfNoEntry: false }) ||
              lstatSync(trashPath, { throwIfNoEntry: false })) continue;
          if (parentInfo) {
            const { sinkPath, sinkId } = item;
            if (sinkPath != null || sinkId != null) {
              if (!sinkPath || !sinkId || dirname(sinkPath) !== parent || !basename(sinkPath).startsWith('.sink-')) continue;
              if (lstatSync(sinkPath, { throwIfNoEntry: false })) {
                if (directoryId(sinkPath) !== sinkId || readdirSync(sinkPath).length) continue;
                rmdirSync(sinkPath);
              }
            }
            if (readdirSync(parent).length) continue;
            rmdirSync(parent);
          }
          finishPurge(this.db, item);
        } else if (purgeStage === 'staged' || purgeStage === 'freezing') {
          returnStaged(this.db, item);
        }
      } catch (error) {
        recoveryErrors.push({ id: item.id, reason: error.message });
      }
    }
    for (const item of this.db.prepare('SELECT * FROM trash_queue WHERE pendingPid IS NOT NULL').all()) {
      if (alive(item.pendingPid)) continue;
      this.transaction(db => {
        if (directoryId(item.trashPath) === item.directoryId) {
          if (item.kind === 'slot' && !existsSync(item.originalPath)) {
            db.prepare("DELETE FROM slot_leases WHERE slotPath=? AND leaseId IS NULL AND status='available' AND directoryId=?")
              .run(item.originalPath, item.directoryId);
          }
          db.prepare('UPDATE trash_queue SET pendingPid=NULL WHERE id=?').run(item.id);
        } else if (!existsSync(item.trashPath) && directoryId(item.originalPath) === item.directoryId) {
          db.prepare('DELETE FROM trash_queue WHERE id=?').run(item.id);
        }
      });
    }
    return recovered;
  }

  #protectedRefs() {
    return new Set([...this.getActiveBlockingWork(), ...this.listRecoveryRequired()]
      .filter(w => w.workRef).map(w => refKey(w.workRef)));
  }

  async runWatermarkGc({ minFreeBytes = 4 * GiB, maxPoolBytes = 12 * GiB, graceMs = DAY, batchSize = 3 } = {}) {
    if (!Number.isFinite(minFreeBytes) || !Number.isSafeInteger(batchSize) || batchSize < 1 ||
        ![maxPoolBytes, graceMs].every(n => Number.isFinite(n) && n >= 0)) {
      throw new RangeError('磁盘和保留时间设置无效');
    }
    return withFileLock(join(this.dataRoot, 'gc.lock'), async () => {
      const queued = [], deleted = [], skipped = [], recoveryErrors = [];
      const freeBefore = getDiskFreeBytes(this.dataRoot);
      const recovered = this.#recoverMoves(recoveryErrors);
      const active = this.#protectedRefs();
      const expired = this.db.prepare('SELECT * FROM trash_queue WHERE pendingPid IS NULL AND deleteAfter<=?').all(Date.now());
      for (const item of expired) {
        if (item.id !== basename(item.id) || item.id === '.' || item.id === '..' ||
            item.trashPath !== join(this.dataRoot, '.trash', item.id)) throw new Error('回收目录记录不匹配');
        if (recovered.has(item.id) || (item.workRef && active.has(refKey(item.workRef)))) {
          skipped.push(item.id);
          continue;
        }
        try {
          if (purgeExpiredTrash(this.db, item)) deleted.push(item.id);
          else skipped.push(item.id);
        } catch (error) {
          recoveryErrors.push({ id: item.id, reason: error.message });
          skipped.push(item.id);
        }
      }
      const freeBytes = getDiskFreeBytes(this.dataRoot);
      const report = { freeBefore, freeBytes, queued, deleted, skipped };
      if (recoveryErrors.length) report.recoveryErrors = recoveryErrors;
      if (minFreeBytes <= 0 && maxPoolBytes >= Number.MAX_SAFE_INTEGER) {
        return { ...report, poolBytes: null, idlePoolBytes: null };
      }
      for (const project of readdirSync(join(this.dataRoot, 'pool'), { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const name = normalizeNfcPath(project.name);
        try { key(name); } catch { continue; }
        this.#discoverSlots(name);
      }
      const rows = this.db.prepare('SELECT * FROM slot_leases ORDER BY lastUsedAt,slotId').all();
      let poolBytes = 0, idlePoolBytes = 0;
      for (const row of rows) {
        const busy = row.leaseId || row.removing || this.#busy(row);
        if (row.status === 'recovery-required') {
          skipped.push(row.slotId);
          continue;
        }
        if (!busy) {
          const { reason } = this.#inspectSlot(row);
          if (reason) {
            this.#requireRecovery(row, reason);
            skipped.push(row.slotId);
            continue;
          }
        }
        if (busy) skipped.push(row.slotId);
        if (!lstatSync(row.slotPath, { throwIfNoEntry: false })?.isDirectory()) continue;
        try { row.bytes = measure(row.slotPath).bytes; }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          continue;
        }
        poolBytes += row.bytes;
        if (busy) row.bytes = null;
        else idlePoolBytes += row.bytes;
      }
      for (const slot of rows) {
        if (queued.length >= batchSize) break;
        if (slot.bytes == null) continue;
        if (freeBytes >= minFreeBytes && poolBytes <= maxPoolBytes) break;
        const hub = this.#hub(slot.projectKey);
        await withFileLock(join(hub, 'meta.lock'), async () => {
          const entry = this.#queue(slot.slotPath, { kind: 'slot', workRef: slot.workRef,
            projectKey: slot.projectKey, bytes: slot.bytes, graceMs, slot });
          if (!entry) {
            skipped.push(slot.slotId);
            return;
          }
          queued.push(entry);
          poolBytes -= slot.bytes;
          idlePoolBytes -= slot.bytes;
          await gitRun(hub, ['worktree', 'prune', '--expire', 'now']);
        });
      }
      return { ...report, freeBytes: getDiskFreeBytes(this.dataRoot), idlePoolBytes, poolBytes };
    });
  }

  // The historical workspaces root can also contain whole organizations,
  // credentials, skills and hashed directories. Only identified ticket folders
  // can be moved. Supply bindings for legacy executor names and hashed tickets.
  inspectLegacyWorkspaces(legacyWorkspacesDir, { bindings = {} } = {}) {
    const root = realpathSync(legacyWorkspacesDir), entries = [], skipped = [];
    if (inside(this.dataRoot, root) && root !== join(this.dataRoot, 'workspaces')) {
      throw new Error('不能把当前使用的数据目录当作旧工作区');
    }
    const visit = (dir, depth, ancestorGit = false) => {
      const children = readdirSync(dir, { withFileTypes: true });
      const git = ancestorGit || gitRoot(children);
      for (const entry of children) {
        const path = join(dir, entry.name), rel = relative(root, path);
        if (!entry.isDirectory() || entry.name.startsWith('.') || inside(path, this.dataRoot)) {
          skipped.push(rel);
          continue;
        }
        const workRef = Object.hasOwn(bindings, rel) ? bindings[rel] : /^JW-[\w-]+$/i.test(entry.name) ? entry.name : null;
        if (workRef && !existsSync(join(path, '.dsh'))) {
          const originalId = directoryId(path);
          const gitProtected = git || containsGitRepository(path);
          let info;
          try { info = measure(path); }
          catch {
            skipped.push(rel);
            continue;
          }
          entries.push({ path, workRef: key(workRef), originalId, ...info, gitProtected });
        } else if (depth < 2 && (depth === 0 || entry.name === 'tasks')) visit(path, depth + 1, git);
        else skipped.push(rel);
      }
    };
    visit(root, 0);
    return { root, entries, skipped, totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) };
  }

  cleanupLegacyWorkspaces(dir, options = {}) {
    return withFileLock(join(this.dataRoot, 'gc.lock'), () => this.#cleanupLegacy(dir, options), { sync: true });
  }

  #cleanupLegacy(dir, { activeWorkRefs = [], dryRun = true, batchSize = 10, bindings, graceMs = DAY }) {
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0 || !Number.isFinite(graceMs) || graceMs < 0) {
      throw new Error('清理数量或保留时间无效');
    }
    const report = this.inspectLegacyWorkspaces(dir, { bindings });
    const active = this.#protectedRefs();
    for (const ref of activeWorkRefs) active.add(refKey(ref));
    const candidates = report.entries.filter(e => !e.gitProtected && !active.has(refKey(e.workRef))).slice(0, batchSize);
    const queued = [];
    if (dryRun === false) for (const e of candidates) {
      const moved = this.#queue(e.path, { ...e, kind: 'legacy', graceMs });
      if (moved) queued.push(moved);
    }
    return { ...report, dryRun, candidates, queued };
  }
}
