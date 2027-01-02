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
import { MaterialGrantStore, intersectMaterialVisibility } from './material-grant-store.mjs';

export { containsGitRepository };

const DAY = 86_400_000;
const GiB = 1024 ** 3;
// This is not a valid organization id. A Worker RPC can only act as its
// authenticated instance, never as the conversation reading its own result.
const browserReader = '@conversation';

// A bundle may cover several sources. Sharing on just one of them does not
// make unclassified siblings public to their project.
function bundleVisibility(tiers) {
  return intersectMaterialVisibility(...tiers,
    tiers.includes(undefined) && tiers.includes('project_shared') ? 'matter_lineage' : undefined);
}

function assetVisibility(asset, inherited) {
  const tier = intersectMaterialVisibility(inherited, asset?.materialVisibility, asset?.metadata?.materialVisibility);
  const sources = asset?.sources ?? (asset?.source ? [asset.source] : []);
  if (!sources.length) return tier;
  const tiers = sources.map(source => intersectMaterialVisibility(tier,
    source?.materialVisibility, source?.metadata?.materialVisibility));
  return bundleVisibility(tiers);
}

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
  CREATE TABLE IF NOT EXISTS slot_waiters (
    id INTEGER PRIMARY KEY AUTOINCREMENT, projectKey TEXT NOT NULL, pid INTEGER NOT NULL,
    ownerStartedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS slot_fifo ON slot_waiters(projectKey,id);
  CREATE TABLE IF NOT EXISTS slot_preparations (
    leaseId TEXT NOT NULL, commitSha TEXT NOT NULL, prepareDigest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
    startedAt INTEGER NOT NULL, completedAt INTEGER,
    PRIMARY KEY(leaseId,commitSha,prepareDigest)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS slot_checkpoints (
    projectKey TEXT NOT NULL, workRef TEXT NOT NULL, wipRef TEXT NOT NULL,
    initialSha TEXT NOT NULL, wipCommitSha TEXT NOT NULL,
    PRIMARY KEY(projectKey,wipRef)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS slot_checkpoint_intents (
    projectKey TEXT NOT NULL, wipRef TEXT NOT NULL, leaseId TEXT NOT NULL,
    workRef TEXT NOT NULL, intent TEXT NOT NULL, PRIMARY KEY(projectKey,wipRef)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS slot_file_baselines (
    leaseId TEXT PRIMARY KEY, manifest TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ticket_workspaces (
    ticketDir TEXT PRIMARY KEY, instanceId TEXT NOT NULL, ticketId TEXT NOT NULL, workRef TEXT NOT NULL,
    mountId TEXT UNIQUE, ownerPid INTEGER, ownerStartedAt INTEGER, checkpoint TEXT, UNIQUE(instanceId,ticketId,workRef)
  );
  CREATE TABLE IF NOT EXISTS ticket_suspend_journal (
    mountId TEXT PRIMARY KEY, ticketDir TEXT UNIQUE NOT NULL REFERENCES ticket_workspaces(ticketDir),
    wipRef TEXT NOT NULL, leases TEXT NOT NULL, checkpoints TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS candidate_publication (
    candidateId TEXT PRIMARY KEY, mountId TEXT NOT NULL, ticketDir TEXT NOT NULL REFERENCES ticket_workspaces(ticketDir),
    instanceId TEXT NOT NULL, ticketId TEXT NOT NULL, assignmentId TEXT NOT NULL, workRef TEXT NOT NULL,
    coordinates TEXT NOT NULL, checkpoints TEXT NOT NULL, revisions TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('staged','committed'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_staged_publication ON candidate_publication(mountId) WHERE state='staged';
  CREATE TABLE IF NOT EXISTS work_repo_grants (
    workRef TEXT NOT NULL, repoId TEXT NOT NULL, originId TEXT NOT NULL,
    userOriginGrant TEXT NOT NULL CHECK(userOriginGrant IN ('read-verify','branch-write','release-merge')),
    PRIMARY KEY(workRef,repoId)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ticket_birth_grants (
    instanceId TEXT NOT NULL, ticketId TEXT NOT NULL, repoId TEXT NOT NULL, workRef TEXT NOT NULL,
    birthRepoGrant TEXT NOT NULL CHECK(birthRepoGrant IN ('read-verify','branch-write','release-merge')),
    PRIMARY KEY(instanceId,ticketId,repoId),
    FOREIGN KEY(workRef,repoId) REFERENCES work_repo_grants(workRef,repoId)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS immutable_ticket_birth_grant BEFORE UPDATE ON ticket_birth_grants
    BEGIN SELECT RAISE(ABORT, '不能更改工单创建时的仓库权限'); END;
  CREATE TRIGGER IF NOT EXISTS immutable_work_repo_grant BEFORE UPDATE ON work_repo_grants
    BEGIN SELECT RAISE(ABORT, '不能更改交办时的仓库权限'); END;
  CREATE TABLE IF NOT EXISTS ticket_slot_links (
    linkPath TEXT PRIMARY KEY, mountId TEXT NOT NULL, leaseId TEXT NOT NULL, fence INTEGER NOT NULL, slotId TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mounted_slots ON ticket_slot_links(slotId);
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
  slot_checkpoints: { ignoredTree: 'TEXT', submodulesJson: 'TEXT', repoId: 'TEXT' },
  work_repo_grants: { remoteGrant: 'TEXT' },
  ticket_workspaces: { checkpointMountId: 'TEXT' },
  ticket_suspend_journal: { releasing: 'INTEGER NOT NULL DEFAULT 0' },
  ticket_birth_grants: { remoteGrant: 'TEXT' },
  slot_leases: {
    recoveryLeaseId: 'TEXT',
    status: "TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','leased','recovery-required'))",
    ownerStartedAt: 'INTEGER', initialSha: 'TEXT', recoveryReason: 'TEXT', fence: 'INTEGER NOT NULL DEFAULT 0',
  },
};
const startedAt = Math.trunc(performance.timeOrigin);

// A mount can own several successive snapshots. Neither its id nor the
// repository name alone identifies which draft was actually delivered.
function unpublishedCheckpoints(saved, published) {
  return saved.filter(item => !published.some(version =>
    version.repoId === item.repoId && version.projectKey === item.projectKey &&
    version.wipRef === item.wipRef && version.wipCommitSha === item.wipCommitSha));
}

// A read-only coordinate describes the input commit, even if the reviewer
// wrote files locally. Only the Git tree actually delivered can replace WIP.
export function deliveredCheckpoints(snapshots, codeCoordinates) {
  const coordinate = item => codeCoordinates.find(c => c.repoId === item.repoId && c.headSha &&
    (!c.alias || c.alias === item.alias));
  if (!snapshots.every(coordinate)) return [];
  return snapshots.filter(item => {
    const delivered = coordinate(item);
    return ['branch-write', 'release-merge'].includes(item.repoAccessRole) &&
      !!item.treeSha && delivered.treeSha === item.treeSha &&
      (delivered.headSha === item.wipCommitSha || delivered.headSha === item.headSha);
  });
}

const remoteRoles = ['read-verify', 'branch-write', 'release-merge'];
const branchActions = ['git_push', 'gh_pr_create', 'gh_pr_edit', 'gh_pr_comment', 'gh_pr_ready', 'gh_pr_close'];
const releaseActions = [...branchActions, 'git_tag', 'gh_pr_merge', 'gh_release', 'prod_deploy'];

// Only authenticated callers may supply a grant. Project defaults and local
// edit tools are ceilings, never a source of remote authority.
export function remoteGrantScope(value) {
  const input = typeof value === 'string' ? { role: value } : value ?? {};
  const role = input.role ?? input.repoAccessRole ?? 'read-verify';
  if (!remoteRoles.includes(role)) throw new Error('请核对仓库的远程操作权限。');
  if (role === 'read-verify') return { role, allowPush: false, allowedActions: [], draftOnly: false };
  if (['allowPush', 'draftOnly', 'draft'].some(key => input[key] !== undefined && typeof input[key] !== 'boolean'))
    throw new Error('请核对允许的仓库操作。');
  const draftOnly = input.draftOnly === true || input.draft === true;
  const headBranch = input.headBranch ?? input.head ?? input.boundPrBranch;
  const baseBranch = input.baseBranch ?? input.base;
  for (const branch of [headBranch, baseBranch]) {
    if (branch !== undefined && (typeof branch !== 'string' || !branch || branch.trim() !== branch ||
        /[\s~^:?*\\\[]|\.\.|@\{|^[-/]|[/.]$/.test(branch))) throw new Error('请核对授权的仓库分支。');
  }
  if (draftOnly && (!headBranch || !baseBranch)) throw new Error('请指定草稿合并请求的来源分支和目标分支。');
  if (input.allowedActions !== undefined && !Array.isArray(input.allowedActions)) throw new Error('请核对允许的仓库操作。');
  const actions = role === 'release-merge' ? releaseActions : branchActions;
  const allowedActions = actions.filter(action => (input.allowedActions === undefined
    ? action !== 'prod_deploy' : input.allowedActions.includes(action)) &&
    (!draftOnly || ['git_push', 'gh_pr_create', 'gh_pr_edit', 'gh_pr_comment', 'gh_pr_close'].includes(action)) &&
    (!['git_push', 'git_tag'].includes(action) || input.allowPush !== false));
  return { role, allowPush: allowedActions.includes('git_push'), allowedActions, draftOnly,
    ...(headBranch && { headBranch }), ...(baseBranch && { baseBranch }) };
}

export function restrictRemoteGrant(...bounds) {
  // A bare role limits an explicit order but cannot itself authorize deployment.
  // Keep explicit action lists (including empty lists) authoritative on every pass.
  const deploy = bounds.some(value => Array.isArray(value?.allowedActions) && value.allowedActions.includes('prod_deploy'));
  const scopes = bounds.filter(value => value != null).map(value => {
    if (!deploy || value.allowedActions !== undefined) return remoteGrantScope(value);
    return remoteGrantScope({ ...(typeof value === 'string' ? { role: value } : value), allowedActions: releaseActions });
  });
  if (!scopes.length) return remoteGrantScope();
  const role = remoteRoles[Math.min(...scopes.map(grant => remoteRoles.indexOf(grant.role)))];
  if (role === 'read-verify') return remoteGrantScope();
  const branch = key => {
    const names = new Set(scopes.map(grant => grant[key]).filter(Boolean));
    if (names.size > 1) throw new Error('仓库分支与最初授权不符，请核对后重试。');
    return [...names][0];
  };
  return remoteGrantScope({ role, headBranch: branch('headBranch'), baseBranch: branch('baseBranch'),
    draftOnly: scopes.some(grant => grant.draftOnly),
    allowedActions: scopes[0].allowedActions.filter(action => scopes.every(grant => grant.allowedActions.includes(action))) });
}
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
export function rebuildable(slot, path) {
  const file = join(slot, path);
  const info = lstatSync(file);
  if (['node_modules', '.venv', 'venv', '.pnpm-store'].includes(basename(path))) return info.isDirectory();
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

// The same incremental diff can be reissued with a corrected task base.
// Compare the resolved legacy values at both staging and promotion.
export function hasWorkspaceRevision(rows, { repoKey, headSha, baseSha, taskBaseSha }) {
  return rows.some(row => row.repoKey === repoKey && row.headSha === headSha &&
    row.baseSha === baseSha && row.taskBaseSha === taskBaseSha);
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

function migrateMaterialVersions(db) {
  // The grant store owns the immutable rows. The workspace reclaimer also
  // needs their snapshot identity, including rows finalized before upgrade.
  const columns = new Set(db.prepare('PRAGMA table_xinfo(artifact_versions)').all().map(row => row.name));
  for (const [name, expression] of [
    ['snapshotPath', 'TEXT GENERATED ALWAYS AS (immutablePath) VIRTUAL'],
    ['size', "INTEGER GENERATED ALWAYS AS (json_extract(artifact,'$.version.size')) VIRTUAL"],
    ['sha256', "TEXT GENERATED ALWAYS AS (json_extract(artifact,'$.version.sha256')) VIRTUAL"],
  ]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE artifact_versions ADD COLUMN ${name} ${expression}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_work_bindings (
      instanceId TEXT NOT NULL, ticketId TEXT NOT NULL, assignmentId TEXT NOT NULL,
      workRef TEXT NOT NULL, PRIMARY KEY(instanceId,ticketId,assignmentId)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS material_bindings_by_work ON material_work_bindings(workRef);
    CREATE TABLE IF NOT EXISTS material_bound_projects (
      workRef TEXT PRIMARY KEY, projectKey TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS material_bindings_by_project ON material_bound_projects(projectKey,workRef);
    CREATE INDEX IF NOT EXISTS artifact_snapshot_by_ticket ON artifact_versions(ticketId,workRef);
    CREATE TRIGGER IF NOT EXISTS check_artifact_binding BEFORE INSERT ON artifact_versions
      WHEN json_extract(NEW.artifact,'$.instanceId') IS NOT NEW.instanceId
        OR json_extract(NEW.artifact,'$.ticketId') IS NOT NEW.ticketId
        OR json_extract(NEW.artifact,'$.assignmentId') IS NOT NEW.assignmentId
        OR json_extract(NEW.artifact,'$.version.bundle') IS NOT NEW.bundle
        OR json_extract(NEW.artifact,'$.version.path') IS NOT NEW.path
      BEGIN SELECT RAISE(ABORT,'成果文件与提交记录不一致，请重新核实。'); END;
  `);
}

export class SharedTaskStore {
  #report;
  #consumer;
  #browser;
  #workScopes;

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
      this.db.function('ref_key', { deterministic: true }, value => typeof value === 'string' ? refKey(value) : '');
      this.db.exec(schema);
      this.transaction(migrate);
      this.#browser = options.browserStore;
      this.#consumer = options.resolveConsumer;
      this.materialGrants = new MaterialGrantStore({
        dataRoot: this.dataRoot, db: this.db, hostKey: options.hostKey,
        resolveProducer: options.resolveProducer ?? (binding => this.#reportProducer(binding)),
        resolveVisibility: workRef => this.materialVisibility(workRef),
        checkWorkProfile: ref => this.checkWorkProfile?.(ref),
        resolveScope: binding => {
          const workRef = this.materialWorkRef(binding);
          return workRef && this.materialScope(workRef);
        },
        resolveConsumer: binding => binding.receiver === browserReader
          ? this.#browserAccess(binding.ticketId, binding.assignmentId)?.authority : this.#consumer?.(binding),
        resolveBrowser: artifact => {
          const { instanceId, ticketId, assignmentId, version: { bundle, path } } = artifact;
          const row = this.resolveFinalizedArtifact({ instanceId, ticketId, assignmentId, bundle, path });
          return this.#browserAccess(row.originWorkRef)?.binding;
        },
        // A pinned or explicitly constrained assignment still requires a
        // valid host attestation, even if its resolver is no longer present.
        resolveConstraints: options.resolveConstraints ?? (options.hostKey ? undefined : () => null),
      });
      this.transaction(migrateMaterialVersions);
    }
    catch (error) { this.close(); throw error; }
  }

  close() {
    this.#consumer = undefined;
    this.#browser = undefined;
    try { this.materialGrants?.close(); }
    finally { this.db.close(); }
  }

  // The child cannot choose the recipient, work or project via a tool argument.
  // Keep the authenticated origin even for assignments with no Git checkout.
  bindMaterialWork({ instanceId, ticketId, assignmentId, workRef }) {
    this.checkWorkProfile?.(workRef, true);
    this.db.prepare(`INSERT INTO material_work_bindings(instanceId,ticketId,assignmentId,workRef)
      VALUES(?,?,?,?) ON CONFLICT(instanceId,ticketId,assignmentId) DO NOTHING`)
      .run(instanceId, ticketId, assignmentId, key(workRef));
    if (this.materialWorkRef({ instanceId, ticketId, assignmentId }) !== workRef)
      throw new Error('这次派工已关联其他任务，请核对成果来源。');
    // Binding is called after verifying the incoming assignment, including
    // handoffs without a repository. A repeat cannot restore a revoked grant.
    if (this.#consumer) this.issueBoundMaterialGrants({ instanceId, ticketId, assignmentId });
  }

  materialWorkRef({ instanceId, ticketId, assignmentId }) {
    const row = this.db.prepare(`SELECT workRef FROM material_work_bindings
      WHERE instanceId=? AND ticketId=? AND assignmentId=?`).get(instanceId, ticketId, assignmentId);
    if (row) this.checkWorkProfile?.(row.workRef);
    return row?.workRef;
  }

  bindMaterialConsumer(resolveConsumer) {
    if (typeof resolveConsumer !== 'function') throw new TypeError('无法核实材料的接收人。');
    this.#consumer = resolveConsumer;
  }

  bindMaterialBrowser(store) { this.#browser = store; }

  #workOwner(workRef, conversationId, expectedId) {
    const store = this.#browser;
    if (store.matterRecordsForWork) {
      const owners = store.matterRecordsForWork(workRef, conversationId);
      const matter = expectedId ? owners.find(row => row.id === expectedId) : owners.length === 1 && owners[0];
      return { count: owners.length, matter };
    }
    // Older adapters may only know the IDs. Never open an arbitrary member
    // of a batch, and distinguish an ambiguous link from no link at all.
    const ids = store.mattersForWork(workRef, conversationId);
    const id = expectedId ?? (ids.length === 1 ? ids[0] : undefined);
    const matter = id && ids.includes(id) && store.setting('projects-matters').value.matters.find(row => row.id === id);
    return { count: ids.length, matter };
  }

  #browserAccess(workRef, expected) {
    const store = this.#browser;
    if (!store?.sessionBinding || !store.mattersForWork) return;
    const active = store.sessionBinding();
    if (active?.status !== 'ready' || !active.conversationId || !active.dshSessionId) return;
    const scope = this.materialScope(workRef);
    const { matter } = this.#workOwner(workRef, active.conversationId, scope.matterId);
    if (matter?.conversationId !== active.conversationId || matter.projectId !== scope.projectKey) return;
    const assignmentId = createHash('sha256').update(JSON.stringify([active.conversationId, scope.projectKey,
      scope.matterId, matter.createdAt])).digest('hex');
    if (expected !== undefined && assignmentId !== expected) return;
    return { binding: { receiver: browserReader, ticketId: workRef, assignmentId },
      authority: { ...scope, canRead: true, canCopy: false, authorityRevision: 0 } };
  }

  materialScope(workRef) {
    return this.#materialScope(workRef, this.getWorkAssets(workRef).scopes);
  }

  #materialScope(workRef, scopes) {
    const projectKey = row => row.projectKey ?? row.projectId;
    // A workspace without a mounted repository may still belong to a single
    // authenticated matter. Never pick an arbitrary member of a batch.
    if ((!scopes.length || scopes.every(row => !row.matterId)) && this.#browser?.mattersForWork) {
      const { count, matter } = this.#workOwner(workRef);
      const matches = project => scopes.every(row => projectKey(row) === project);
      if (matter?.projectId && matches(matter.projectId)) return { projectKey: matter.projectId, matterId: matter.id, workRef };
      if (count === 0 && this.#browser.resolveMaterialConstraints) {
        const active = this.materialGrants.attestedWorkScope(workRef);
        if (active && matches(active.projectKey)) return active;
      }
    }
    // Never widen an unbound or multi-project report to an arbitrary project.
    let local;
    const unique = select => {
      const value = scopes.length && select(scopes[0]);
      if (value && scopes.every(row => select(row) === value)) return value;
      return local ??= 'work:' + createHash('sha256').update(workRef).digest('hex');
    };
    return { projectKey: unique(projectKey), matterId: unique(row => row.matterId), workRef };
  }

  materialVisibility(workRef, report = {}) {
    const { scopes } = this.getWorkAssets(workRef);
    const { projectKey, matterId } = this.#materialScope(workRef, scopes);
    const store = this.#browser;
    const { project, matter } = store?.projectAndMatter
      ? store.projectAndMatter(projectKey, matterId)
      : this.#visibilityRecords(store?.setting?.('projects-matters')?.value, projectKey, matterId);
    const assets = projectKey.startsWith('work:') ? undefined : this.getProjectAssets(projectKey);
    const inherited = intersectMaterialVisibility(report.visibility, report.materialVisibility,
      report.metadata?.materialVisibility, project?.materialVisibility, project?.metadata?.materialVisibility,
      matter?.materialVisibility, assetVisibility(project?.assets), assetVisibility(assets));
    const tiers = scopes.map(item => assetVisibility(item, assetVisibility(item.assets, inherited)));
    return tiers.length ? bundleVisibility(tiers) : inherited;
  }

  #visibilityRecords(value, projectKey, matterId) {
    return { project: value?.projects?.find(row => row.id === projectKey),
      matter: value?.matters?.find(row => row.id === matterId && row.projectId === projectKey) };
  }

  issueBoundMaterialGrants({ instanceId, ticketId, assignmentId }, options) {
    const workRef = this.materialWorkRef({ instanceId, ticketId, assignmentId });
    if (!workRef || !this.#consumer) return [];
    const binding = { receiver: instanceId, ticketId, assignmentId };
    const { projectKey } = this.materialScope(workRef);
    // This index only narrows the search at publication. Each grant still resolves
    // the live consumer's exact project, scope, revision and authority.
    this.db.prepare(`INSERT INTO material_bound_projects(workRef,projectKey) VALUES(?,?)
      ON CONFLICT(workRef) DO UPDATE SET projectKey=excluded.projectKey WHERE projectKey<>excluded.projectKey`)
      .run(workRef, projectKey);
    try { return this.materialGrants.issueBoundMaterialGrants(binding, { ...options, workRef }); }
    catch (error) { if (error.code === 'MATERIAL_DENIED') return []; throw error; }
  }

  #grantReport(workRef, artifacts) {
    // Only notify assignments bound by this host. Each recipient's authority
    // is resolved independently, including its predecessor lineage and operation.
    if (!artifacts.length) return artifacts;
    const recipients = this.db.prepare(`SELECT instanceId,ticketId,assignmentId FROM material_work_bindings
      WHERE workRef=? OR workRef IN (SELECT workRef FROM material_bound_projects WHERE projectKey=?)`)
      .all(workRef, this.materialScope(workRef).projectKey);
    for (const binding of recipients) {
      try { this.issueBoundMaterialGrants(binding, { artifacts }); }
      catch (error) {
        // A stopped or inaccessible recipient cannot suppress publication for
        // the remaining consumers. Its next dispatch will recheck all versions.
        if (error.code?.startsWith('ERR_SQLITE')) throw error;
      }
    }
    const browser = this.#browserAccess(workRef);
    if (browser) this.materialGrants.issueBoundMaterialGrants(browser.binding, { artifacts });
    return artifacts;
  }

  #reportProducer({ instanceId, ticketId, assignmentId }) {
    const report = this.#report;
    if (!report || instanceId !== report.instanceId || ticketId !== report.ticketId || assignmentId !== report.assignmentId)
      throw new Error('无法确认成果来自哪个任务，请重新核实。');
    const { stateDir, workRef, constraintsRequired } = report;
    const visibility = this.materialVisibility(workRef, report);
    const scope = this.materialScope(workRef);
    if (report.projectKey !== undefined && report.projectKey !== scope.projectKey ||
        report.matterId !== undefined && report.matterId !== scope.matterId)
      throw new Error('任务与成果来源不一致。');
    return { ...scope, stateDir, visibility, constraintsRequired };
  }

  // Synchronous host callback, only after TaskFiles has published the committed
  // report index. MaterialGrantStore rechecks both the owner DB and index
  // inside its own transaction after hashing the immutable snapshots.
  finalizeReportedArtifacts(report) {
    const { instanceId, ticketId, assignmentId, stateDir, constraintsRequired } = report;
    const file = join(stateDir, 'task-files.json');
    if (!existsSync(file)) return [];
    const index = JSON.parse(readFileSync(file, 'utf8'));
    if (index.version !== 1 || !index.tasks) throw new Error('无法读取成果清单，请检查后重试。');
    const task = Object.hasOwn(index.tasks, ticketId) && index.tasks[ticketId];
    if (!task?.currentBundle || task.currentBundle.assignmentId !== assignmentId || task.artifacts.length === 0) return [];
    // An offline export is for the user only. Never issue an internal grant
    // for that bundle or silently change its digest by dropping a file.
    if (task.versions?.some(row => row.assignmentId === assignmentId &&
      row.version?.bundle === task.currentBundle.bundle && row.externalSourceExport)) return [];
    if (this.#report) throw new Error('还有一份成果正在保存，请稍后重试。');
    const bound = this.materialWorkRef(report);
    if (bound && report.workRef && bound !== report.workRef) throw new Error('任务与成果来源不一致。');
    // Publication recovery and the successful tool reply can both observe
    // this commit. A whole bundle was inserted in one transaction. Replaying
    // that notification must not rehash files or depend on a still-live owner.
    const existing = this.db.prepare(`SELECT artifact FROM artifact_versions
      WHERE instanceId=? AND ticketId=? AND assignmentId=? AND workRef=? AND bundle=? ORDER BY rowid`)
      .all(instanceId, ticketId, assignmentId, bound ?? report.workRef, task.currentBundle.bundle);
    if (existing.length) {
      if (existing.length !== task.artifacts.length) throw new Error('已保存的成果与本次清单不一致。');
      return this.#grantReport(bound ?? report.workRef, existing.map(row => JSON.parse(row.artifact)));
    }
    this.#report = { ...report, workRef: bound ?? report.workRef };
    try {
      const artifacts = this.materialGrants.finalizeArtifacts({ instanceId, ticketId, assignmentId, constraintsRequired });
      return this.#grantReport(this.#report.workRef, artifacts);
    }
    finally { this.#report = undefined; }
  }

  finalizeArtifacts(input) { return this.materialGrants.finalizeArtifacts(input); }
  issueMaterialGrant(input) { return this.materialGrants.issueMaterialGrant(input); }
  revokeMaterialGrant(grantId) { return this.materialGrants.revokeMaterialGrant(grantId); }
  authorizeMaterialGrant(input) { return this.materialGrants.authorizeMaterialGrant(input); }
  listFinalizedArtifacts(binding) { return this.materialGrants.listFinalizedArtifacts(binding); }
  resolveArtifactVersion(input) { return this.materialGrants.resolveArtifactVersion(input); }
  resolveFinalizedArtifact(input) { return this.materialGrants.resolveFinalizedArtifact(input); }
  verificationOutputs(input) { return this.materialGrants.verificationOutputs(input); }
  materialPolicy(input) { return this.materialGrants.materialPolicy(input); }
  verifyHostAttestedConstraints(input) { return this.materialGrants.verifyHostAttestedConstraints(input); }

  // The registry normalizes a guessed HEAD to main during the upsert. A
  // refresh of identical settings must not invalidate an in-flight GitHub
  // read. Compare the normalized values, including NULLs and case-only edits.
  // Scope the trigger to this connection and the synchronous owner refresh.
  refreshRepositoryOwners(refresh) {
    if (!this.repoRegistry) return refresh();
    const fields = this.db.prepare("PRAGMA main.table_info('project_repositories')").all()
      .filter(({ name }) => name !== 'updatedAt').map(({ name }) => '"' + name.replaceAll('"', '""') + '"');
    const unchanged = fields.map(field => 'OLD.' + field + ' COLLATE BINARY IS NEW.' + field).join(' AND ');
    this.db.exec(`CREATE TEMP TRIGGER preserve_unchanged_repo_stamp
      BEFORE UPDATE OF updatedAt ON main.project_repositories
      WHEN OLD.defaultBranchSource='guessed' AND ${unchanged}
      BEGIN SELECT RAISE(IGNORE); END`);
    try { return refresh(); }
    finally { this.db.exec('DROP TRIGGER temp.preserve_unchanged_repo_stamp'); }
  }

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
      sourcesJson=excluded.sourcesJson,updatedAt=excluded.updatedAt
      WHERE assetsJson IS NOT excluded.assetsJson OR sourcesJson IS NOT excluded.sourcesJson`)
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
    // Most policy checks have zero or one scope. Keep insertion order for
    // batches without constructing a temporary SQLite sort tree on every read.
    if (!this.#workScopes) {
      this.#workScopes = this.db.prepare('SELECT rowid,scopeJson FROM work_scopes WHERE workRef=?');
      this.#workScopes.setReadBigInts(true);
    }
    const rows = this.#workScopes.all(key(workRef));
    if (rows.length > 1) rows.sort((a, b) => a.rowid < b.rowid ? -1 : 1);
    const scopes = rows.map(row => JSON.parse(row.scopeJson));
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
          const ref = branch ? 'refs/heads/' + branch.replace(/^refs\/heads\//, '') : 'HEAD';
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
    let last = this.db.prepare('SELECT coalesce(max(ordinal),0) AS n FROM revisions WHERE ref_key(workRef)=?')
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

  // Staged Git trees already have private checkpoint refs. Allocate public
  // version names only on promotion, under the same lock as direct publishers.
  // No await occurs between the final fence check and the SQLite commit.
  async promoteWorkspaceRevisions(workRef, revisions, verify, promote) {
    const task = this.#task(workRef);
    // Read-only reviews have no public refs or version numbers to serialize.
    if (revisions.length === 0) {
      await verify();
      return this.transaction(db => promote(db));
    }
    return this.#track('publish', workRef, () => withFileLock(join(task, 'publish.lock'), async () => {
      const rows = [];
      const published = this.listRevisions(workRef);
      let ordinal = await this.#nextOrdinal(workRef, task);
      for (const revision of revisions) {
        const { repoKey, headSha, treeSha } = revision;
        if (revision.workRef !== workRef || revision.kind !== 'git-tree') throw new Error('无法确认仓库版本。');
        const hub = this.#hub(repoKey);
        const tree = (await gitRun(hub, ['rev-parse', headSha + '^{tree}'])).trim();
        if (tree !== treeSha) throw new Error('仓库版本已改变，请重新提交。');
        if (hasWorkspaceRevision(published, revision)) continue;
        const revName = 'r' + ordinal;
        await pinRevisionRef(hub, workRef, revName, headSha);
        rows.push({ ...revision, ordinal, revName });
        ordinal++;
      }
      await verify();
      this.transaction(db => {
        const insert = db.prepare(`INSERT INTO revisions
          (workRef,revName,ordinal,kind,repoKey,baseSha,headSha,treeSha,docsJson,mediaJson,createdAt,
           changedFiles,changedFileCount,taskBaseSha,parentRevSha,sourceBinding)
          VALUES (?,?,?,'git-tree',?,?,?,?,'[]','[]',?,?,?,?,?,?)`);
        for (const row of rows) insert.run(workRef, row.revName, row.ordinal, row.repoKey, row.baseSha, row.headSha,
          row.treeSha, Date.now(), JSON.stringify(row.changedFiles), row.changedFiles.length, row.taskBaseSha,
          row.parentRevSha, JSON.stringify(row.sourceBinding));
        return promote(db);
      });
    }));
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
        if (input.stageOnly === true) return { workRef, kind, repoKey, baseSha, headSha, treeSha, changedFiles,
          taskBaseSha, parentRevSha, sourceBinding };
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
      if (!leaseId && db.prepare('SELECT 1 FROM slot_leases WHERE ref_key(workRef)=? AND removing=1 LIMIT 1').get(refKey(workRef))) {
        throw new Error('任务还在归还或移除工作目录，请稍后再启动进程');
      }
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

  // The queue is shared by all organization processes using this database.
  // Never let an unqueued caller steal a slot from an earlier waiter.
  #purgeWaiters(projectKey) {
    this.db.prepare('DELETE FROM slot_waiters WHERE expiresAt <= ?').run(Date.now());
    const owners = this.db.prepare(`SELECT DISTINCT w.pid,w.ownerStartedAt,p.ownerStartedAt AS currentStart
      FROM slot_waiters w LEFT JOIN process_owners p ON p.pid=w.pid WHERE w.projectKey=?`).all(projectKey);
    const remove = this.db.prepare('DELETE FROM slot_waiters WHERE projectKey=? AND pid=? AND ownerStartedAt=?');
    for (const { pid, ownerStartedAt, currentStart } of owners) {
      if (currentStart !== ownerStartedAt || pid <= 0 || !alive(pid)) remove.run(projectKey, pid, ownerStartedAt);
    }
  }

  #queueHead(projectKey) {
    this.#purgeWaiters(projectKey);
    return this.db.prepare('SELECT id FROM slot_waiters WHERE projectKey=? ORDER BY id LIMIT 1').get(projectKey)?.id;
  }

  queueSlot(projectKey, expiresAt, capacity) {
    projectKey = key(projectKey);
    const waiter = this.transaction(db => {
      this.#purgeWaiters(projectKey);
      const count = db.prepare('SELECT count(*) AS n FROM slot_waiters WHERE projectKey=?').get(projectKey).n;
      if (count >= capacity) return null;
      const id = db.prepare('INSERT INTO slot_waiters(projectKey,pid,ownerStartedAt,expiresAt) VALUES (?,?,?,?)')
        .run(projectKey, process.pid, startedAt, expiresAt).lastInsertRowid;
      return { id, position: count + 1 };
    });
    // Even a full queue must commit expiry of stale waiters.
    if (!waiter) throw Object.assign(new Error('等待工作目录的任务太多，请稍后再试'), { code: 'SLOT_QUEUE_FULL' });
    return waiter;
  }

  cancelSlotWait(id) {
    this.db.prepare('DELETE FROM slot_waiters WHERE id=? AND pid=? AND ownerStartedAt=?').run(id, process.pid, startedAt);
  }

  slotWaitPosition(projectKey, id) {
    projectKey = key(projectKey);
    this.#purgeWaiters(projectKey);
    return this.db.prepare('SELECT count(*) AS n FROM slot_waiters WHERE projectKey=? AND id<=?').get(projectKey, id).n;
  }

  reserveSlot({ projectKey, workRef, role, maxSlots, leaseMs, commitSha = null, waiterId }) {
    projectKey = key(projectKey);
    const full = () => Object.assign(new Error('所有工作目录都在使用中，请稍后再试'), { code: 'SLOT_POOL_BUSY' });
    if (this.#queueHead(projectKey) !== waiterId) throw full();
    const hub = this.#hub(projectKey);
    if (!directoryId(hub) || normalizeNfcPath(basename(realpathSync.native(hub))) !== projectKey + '.git') {
      throw new Error('找不到本项目的独立仓库，请核对编号的大小写');
    }
    const poolDir = uniqueDirectory(join(this.dataRoot, 'pool'), projectKey);
    this.#task(workRef);
    this.#reapExpired();
    this.#discoverSlots(projectKey);
    const list = this.db.prepare('SELECT * FROM slot_leases WHERE projectKey=? ORDER BY slotIndex');
    const idle = rows => {
      if (this.#queueHead(projectKey) !== waiterId || rows.filter(r => r.leaseId).length >= maxSlots) throw full();
      // An idle slot's workRef belongs to its previous borrower.
      return rows.find(r => r.status === 'available' && r.leaseId == null && !r.removing && !this.#hasSlotRuns(r.slotId));
    };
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
        if (!cached && healthy.length >= maxSlots) throw full();
        const slotPath = join(poolDir, 'slot-' + slotIndex);
        if (!cached && this.#recordUnknown(projectKey, slotIndex, slotPath)) return;
        if (waiterId) this.cancelSlotWait(waiterId);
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
    const { fence } = db.prepare(`INSERT INTO slot_leases (slotId,projectKey,slotIndex,slotPath,leaseId,workRef,role,pid,
      heartbeatAt,expiresAt,portBase,lastUsedAt,status,ownerStartedAt,initialSha,fence)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'leased',?,?,1)
      ON CONFLICT(slotId) DO UPDATE SET leaseId=excluded.leaseId,workRef=excluded.workRef,role=excluded.role,
      pid=excluded.pid,heartbeatAt=excluded.heartbeatAt,expiresAt=excluded.expiresAt,portBase=excluded.portBase,
      status=excluded.status,ownerStartedAt=excluded.ownerStartedAt,initialSha=excluded.initialSha,recoveryLeaseId=NULL,
      lastUsedAt=excluded.lastUsedAt,fence=slot_leases.fence+1 RETURNING fence`).get(slotId, projectKey, slotIndex, slotPath, leaseId, key(workRef), role,
        process.pid, now, now + leaseMs, portBase, now, startedAt, initialSha);
    return { slotId, slotPath, leaseId, slotIndex, portBase, fence };
  }

  // The work ceiling comes from the original authenticated order. A child
  // ticket can only narrow it. Neither an assignment retry nor a new process
  // may replace the first snapshot with the latest organization policy.
  workRepoGrant(workRef, repoId, originId) {
    const row = this.db.prepare('SELECT originId,userOriginGrant,remoteGrant FROM work_repo_grants WHERE workRef=? AND repoId=?')
      .get(workRef, repoId);
    if (!row) return;
    if (row.originId !== originId) throw new Error('无法确认最初交办的任务，请核对工单。');
    // A pre-migration role may have been inferred from the work type alone.
    if (!row.remoteGrant) return remoteGrantScope();
    return restrictRemoteGrant(row.userOriginGrant, JSON.parse(row.remoteGrant));
  }

  recordWorkRepoGrant({ workRef, repoId, originId, userOriginGrant, remoteGrant }) {
    const grant = restrictRemoteGrant(userOriginGrant, remoteGrant);
    this.db.prepare(`INSERT INTO work_repo_grants(workRef,repoId,originId,userOriginGrant,remoteGrant) VALUES (?,?,?,?,?)
      ON CONFLICT(workRef,repoId) DO NOTHING`).run(workRef, repoId, originId, grant.role, JSON.stringify(grant));
    return this.workRepoGrant(workRef, repoId, originId).role;
  }

  snapshotRepoGrants({ instanceId, ticketId, repoId, workRef, originId, userOriginGrant, remoteGrant, birthRepoGrant = 'read-verify' }) {
    return this.transaction(db => {
      this.recordWorkRepoGrant({ workRef, repoId, originId, userOriginGrant, remoteGrant });
      const original = this.workRepoGrant(workRef, repoId, originId);
      const birth = restrictRemoteGrant(original, birthRepoGrant, remoteGrant, userOriginGrant);
      db.prepare(`INSERT INTO ticket_birth_grants(instanceId,ticketId,repoId,workRef,birthRepoGrant,remoteGrant) VALUES (?,?,?,?,?,?)
        ON CONFLICT(instanceId,ticketId,repoId) DO NOTHING`).run(instanceId, ticketId, repoId, workRef, birth.role, JSON.stringify(birth));
      const ticket = db.prepare('SELECT workRef,birthRepoGrant,remoteGrant FROM ticket_birth_grants WHERE instanceId=? AND ticketId=? AND repoId=?')
        .get(instanceId, ticketId, repoId);
      if (ticket.workRef !== workRef) throw new Error('仓库权限与原工单不符，请重新核对。');
      const snapshot = ticket.remoteGrant ? restrictRemoteGrant(ticket.birthRepoGrant, JSON.parse(ticket.remoteGrant)) : remoteGrantScope();
      return { userOriginGrant: original.role, birthRepoGrant: snapshot.role,
        remoteGrant: restrictRemoteGrant(original, snapshot, remoteGrant, userOriginGrant) };
    });
  }

  // A committed report can be read-only and carry no Git revisions. Only
  // retire snapshots when the durable handoff covers the entire mount. An
  // incomplete set cannot reconstruct siblings on the next checkout.
  #deliveredCheckpoints(candidateId, mountId) {
    if (!candidateId) return [];
    const row = this.db.prepare(`SELECT c.checkpoints,h.coordinates FROM candidate_publication c
      JOIN workspace_code_handoffs h USING(workRef,instanceId,ticketId,assignmentId)
      WHERE c.candidateId=? AND c.mountId=? AND c.state='committed' AND h.coordinates=c.coordinates`)
      .get(candidateId, mountId);
    if (!row) return [];
    const snapshots = JSON.parse(row.checkpoints);
    const { codeCoordinates } = JSON.parse(row.coordinates);
    return deliveredCheckpoints(snapshots, codeCoordinates);
  }

  // Called inside the promotion transaction. A lost host may have left both
  // physical links and SQLite pins. Never unpin a different mount or take a
  // checkout away from a process that can still write to it.
  retirePublicationMount(candidate, checkpoints, detach, keepCheckpoint) {
    const { ticketDir, instanceId, ticketId, workRef, mountId } = candidate;
    const db = this.db;
    if (!db.isTransaction) throw new Error('请在保存仓库版本时归还工作目录。');
    const current = db.prepare(`SELECT * FROM ticket_workspaces WHERE ticketDir=?
      AND instanceId=? AND ticketId=? AND workRef=?`).get(ticketDir, instanceId, ticketId, workRef);
    if (!current) throw new Error('找不到交付时的工单，请核对后重试。');
    const orphaned = [];
    if (current.mountId && current.mountId !== mountId) return orphaned;
    // A suspension in progress must first finish its own checkpoint. Its
    // journal and pins may be the only way to recover a newer draft.
    if (current.mountId && db.prepare('SELECT 1 FROM ticket_suspend_journal WHERE mountId=?').get(mountId))
      return orphaned;
    const previous = current.checkpointMountId === mountId ? JSON.parse(current.checkpoint ?? '[]') : [];
    const delivered = this.#deliveredCheckpoints(candidate.candidateId, mountId);
    // Older hosts removed the journal before scrubbing. Keep the candidate's
    // lease identity but use the last saved bytes of this exact mount.
    const after = db.prepare(`SELECT wipRef,wipCommitSha FROM slot_checkpoints WHERE workRef=?
      AND projectKey=? AND initialSha=? AND repoId=? AND wipRef=?`);
    const latest = current.mountId ? checkpoints.map(item => {
      const saved = previous.find(row => row.repoId === item.repoId && row.projectKey === item.projectKey &&
        row.alias === item.alias && row.commitSha === item.commitSha) ??
        after.get(workRef, item.projectKey, item.commitSha, item.repoId, 'refs/sj/wip/' + workRef + '/after-' + candidate.candidateId);
      if (!saved) return item;
      return { ...item, wipRef: saved.wipRef, wipCommitSha: saved.wipCommitSha };
    }) : previous;
    const remaining = keepCheckpoint ? latest : unpublishedCheckpoints(latest, delivered);
    if (current.mountId) {
      const owner = db.prepare('SELECT ownerStartedAt FROM process_owners WHERE pid=?').get(current.ownerPid);
      if (current.ownerPid && alive(current.ownerPid) && (!owner || owner.ownerStartedAt === current.ownerStartedAt))
        throw new Error('另一轮工作仍在使用这个目录，请稍后再试。');
      const links = new Map();
      for (const pin of db.prepare('SELECT * FROM ticket_slot_links WHERE mountId=?').all(mountId)) {
        const item = checkpoints.find(row => row.leaseId === pin.leaseId && row.fence === pin.fence);
        const slot = db.prepare('SELECT * FROM slot_leases WHERE slotId=?').get(pin.slotId);
        if (!item || !slot || slot.fence !== item.fence || slot.workRef !== workRef ||
            slot.projectKey !== item.projectKey || slot.initialSha !== item.commitSha ||
            (slot.leaseId ?? slot.recoveryLeaseId) !== item.leaseId ||
            ![join(ticketDir, 'repo'), join(ticketDir, 'repos', item.alias)].includes(pin.linkPath))
          throw new Error('原来的仓库目录已改变，已保留文件，请核对后重试。');
        links.set(pin.linkPath, slot.slotPath);
      }
      // Reserve surviving checkouts for verification after the publication
      // transaction. They may have changed since staging. No Worker can use
      // these leases, even if the original lease expiry is still in the future.
      for (const checkpoint of latest) {
        const { leaseId, fence, projectKey, commitSha } = checkpoint;
        const slot = db.prepare(`SELECT * FROM slot_leases WHERE (leaseId=? OR recoveryLeaseId=?)
          AND fence=? AND projectKey=? AND initialSha=? AND workRef=?`)
          .get(leaseId, leaseId, fence, projectKey, commitSha, workRef);
        if (!slot) continue;
        const incarnation = db.prepare('SELECT ownerStartedAt FROM process_owners WHERE pid=?').get(slot.pid);
        if (slot.pid && alive(slot.pid) && (!incarnation || incarnation.ownerStartedAt === slot.ownerStartedAt))
          throw new Error('原工作目录仍在使用中，请稍后再试。');
        if (slot.leaseId) this.#requireRecovery(slot, '服务中断，正在核对已保存的文件。');
        db.prepare(`UPDATE slot_leases SET pid=?,ownerStartedAt=? WHERE slotId=? AND recoveryLeaseId=?`)
          .run(process.pid, startedAt, slot.slotId, leaseId);
        orphaned.push(checkpoint);
      }
      detach(links);
      db.prepare('DELETE FROM ticket_slot_links WHERE mountId=?').run(mountId);
      const retained = remaining.length ? JSON.stringify(remaining) : null;
      db.prepare(`UPDATE ticket_workspaces SET mountId=NULL,ownerPid=NULL,ownerStartedAt=NULL,
        checkpoint=?,checkpointMountId=? WHERE ticketDir=? AND mountId=?`)
        .run(retained, retained ? mountId : null, ticketDir, mountId);
    }
    if (!keepCheckpoint && !current.mountId && previous.length !== remaining.length)
      db.prepare(`UPDATE ticket_workspaces SET checkpoint=?,checkpointMountId=?
        WHERE ticketDir=? AND checkpointMountId=? AND mountId IS NULL`)
        .run(remaining.length ? JSON.stringify(remaining) : null, remaining.length ? mountId : null, ticketDir, mountId);
    return orphaned;
  }

  // Pool-only checkpoints have no ticket binding. Pin the authorized repo
  // alongside the candidate or suspension, never from a worker manifest.
  bindTicketCheckpoints(workRef, checkpoints) {
    const bind = this.db.prepare(`UPDATE slot_checkpoints SET repoId=?
      WHERE projectKey=? AND workRef=? AND wipRef=? AND wipCommitSha=? AND (repoId IS NULL OR repoId=?)`);
    for (const item of checkpoints) {
      const result = bind.run(item.repoId, item.projectKey, workRef, item.wipRef, item.wipCommitSha, item.repoId);
      if (!result.changes) throw new Error('仓库与保存的改动不符，请检查后重试。');
    }
  }

  // Scrubbing still needs the archived index and submodule map. Remove a
  // checkpoint only after release and only for its committed repo binding.
  retirePublishedCheckpoints(candidateId) {
    this.transaction(db => {
      const candidate = db.prepare("SELECT * FROM candidate_publication WHERE candidateId=? AND state='committed'").get(candidateId);
      if (!candidate) return;
      const current = db.prepare('SELECT mountId,checkpoint FROM ticket_workspaces WHERE ticketDir=?').get(candidate.ticketDir);
      if (!current || current.mountId === candidate.mountId) return;
      const saved = JSON.parse(current.checkpoint ?? '[]');
      const remove = db.prepare(`DELETE FROM slot_checkpoints
        WHERE repoId=? AND projectKey=? AND workRef=? AND wipRef=? AND wipCommitSha=?
        AND NOT EXISTS (SELECT 1 FROM slot_leases WHERE leaseId=? OR recoveryLeaseId=?)`);
      for (const item of this.#deliveredCheckpoints(candidateId, candidate.mountId)) {
        if (saved.some(row => row.repoId === item.repoId && row.wipRef === item.wipRef)) continue;
        remove.run(item.repoId, item.projectKey, candidate.workRef, item.wipRef, item.wipCommitSha, item.leaseId, item.leaseId);
      }
    });
  }

  reserveTicketDirectory({ ticketDir, instanceId, ticketId, workRef, mountId }) {
    const prior = this.db.prepare('SELECT * FROM ticket_workspaces WHERE ticketDir=?').get(ticketDir);
    if (prior) {
      const owner = this.db.prepare('SELECT ownerStartedAt FROM process_owners WHERE pid=?').get(prior.ownerPid);
      const live = prior.mountId && prior.ownerPid && alive(prior.ownerPid) && (!owner || owner.ownerStartedAt === prior.ownerStartedAt);
      if (prior.instanceId !== instanceId || prior.ticketId !== ticketId || prior.workRef !== workRef || live ||
          this.db.prepare('SELECT 1 FROM ticket_slot_links WHERE mountId=?').get(prior.mountId) ||
          this.db.prepare('SELECT 1 FROM ticket_suspend_journal WHERE ticketDir=?').get(ticketDir))
        throw new Error('这个目录仍属于另一轮工作，请先检查尚未归还的仓库。');
    }
    this.db.prepare(`INSERT INTO ticket_workspaces(ticketDir,instanceId,ticketId,workRef,mountId,ownerPid,ownerStartedAt)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(ticketDir) DO UPDATE SET mountId=excluded.mountId,
      ownerPid=excluded.ownerPid,ownerStartedAt=excluded.ownerStartedAt`)
      .run(ticketDir, instanceId, ticketId, workRef, mountId, process.pid, startedAt);
    return prior;
  }

  // The journal contains only host-selected bindings. Keep the link pins
  // until the entire set is durable, including across process restarts.
  beginTicketSuspend(ticketDir, mountId, wipRef, leases) {
    const result = this.db.prepare(`INSERT INTO ticket_suspend_journal(mountId,ticketDir,wipRef,leases)
      SELECT mountId,ticketDir,?,? FROM ticket_workspaces WHERE ticketDir=? AND mountId=?
        AND ownerPid=? AND ownerStartedAt=?`)
      .run(wipRef, JSON.stringify(leases), ticketDir, mountId, process.pid, startedAt);
    if (!result.changes) throw new Error('工作目录已改变，无法保存改动。');
  }

  claimTicketSuspend({ ticketDir, ticketId, instanceId, workRef }, repos, expectedMountId) {
    return this.transaction(db => {
      const row = db.prepare(`SELECT w.*,j.leases,j.wipRef,j.checkpoints,j.releasing FROM ticket_suspend_journal j
        JOIN ticket_workspaces w USING(ticketDir,mountId) WHERE j.ticketDir=?`).get(ticketDir);
      if (!row || expectedMountId && row.mountId !== expectedMountId) return;
      const owner = db.prepare('SELECT ownerStartedAt FROM process_owners WHERE pid=?').get(row.ownerPid);
      if (row.instanceId !== instanceId || row.ticketId !== ticketId || row.workRef !== workRef ||
          row.ownerPid && alive(row.ownerPid) && (!owner || owner.ownerStartedAt === row.ownerStartedAt))
        throw new Error('另一轮工作仍在保存仓库，请稍后再试。');
      const leases = JSON.parse(row.leases);
      if (leases.length !== repos.length || leases.some(lease => !repos.some(repo => repo.repoId === lease.repoId &&
          repo.projectKey === lease.projectKey && repo.alias === lease.alias)))
        throw new Error('仓库与暂停时不同，已保留原文件。');
      const links = new Map();
      const saved = new Map(JSON.parse(row.checkpoints).map(item => [item.leaseId, item]));
      const released = new Set();
      const checkpoints = [];
      for (const lease of leases) {
        if (row.releasing) {
          const { leaseId, repoId, projectKey, alias, commitSha } = lease;
          const snapshot = saved.get(leaseId);
          if (!snapshot || !db.prepare(`SELECT 1 FROM slot_checkpoints WHERE projectKey=? AND repoId=?
              AND workRef=? AND initialSha=? AND wipRef=? AND wipCommitSha=?`)
            .get(projectKey, repoId, workRef, commitSha, snapshot.wipRef, snapshot.wipCommitSha))
            throw new Error('无法核对归还前保存的改动，已保留原文件。');
          checkpoints.push({ projectKey, commitSha, repoId, alias,
            wipRef: snapshot.wipRef, wipCommitSha: snapshot.wipCommitSha });
          // A sibling may have completed its release before the host exited.
          // Never reclaim a checkout by path after its old lease is gone.
          if (!db.prepare(`SELECT 1 FROM slot_leases WHERE leaseId=? OR
              (status='recovery-required' AND recoveryLeaseId=?)`).get(leaseId, leaseId)) {
            released.add(leaseId);
            continue;
          }
        }
        const slot = db.prepare(`SELECT * FROM slot_leases WHERE slotPath=? AND fence=? AND projectKey=? AND workRef=?
          AND ((status='leased' AND leaseId=?) OR (status='recovery-required' AND recoveryLeaseId=?))`)
          .get(lease.slotPath, lease.fence, lease.projectKey, workRef, lease.leaseId, lease.leaseId);
        if (!slot?.directoryId || slot.initialSha !== lease.commitSha ||
            worktreeId(slot, this.#hub(slot.projectKey)) !== slot.directoryId)
          throw new Error('无法确认暂停时的仓库目录，已保留原文件。');
        const pins = db.prepare(`SELECT linkPath FROM ticket_slot_links
          WHERE mountId=? AND slotId=? AND leaseId=? AND fence=?`).all(row.mountId, slot.slotId, lease.leaseId, lease.fence);
        if (row.releasing ? this.#mounted(slot) : !pins.length)
          throw new Error('仓库与原工单的对应关系已改变，请检查原文件。');
        // Scrubbing can finish immediately before the lease update.
        if (row.releasing && slot.removing && slot.leaseId && !this.#busy(slot) &&
            !this.#inspectSlot(slot, slot.initialSha).reason) {
          this.#release(lease.leaseId);
          released.add(lease.leaseId);
          continue;
        }
        for (const pin of pins) links.set(pin.linkPath, slot.slotPath);
        // No active Worker can use a recovery reservation, even if it retained
        // the old fence. It exists only to finish the interrupted checkpoint.
        db.prepare(`UPDATE slot_leases SET status='leased',leaseId=?,pid=?,ownerStartedAt=?,expiresAt=0,
          recoveryLeaseId=NULL,recoveryReason=NULL,removing=0 WHERE slotId=?`)
          .run(lease.leaseId, process.pid, startedAt, slot.slotId);
      }
      db.prepare('UPDATE ticket_workspaces SET ownerPid=?,ownerStartedAt=? WHERE mountId=?')
        .run(process.pid, startedAt, row.mountId);
      return { ticketId, instanceId, workRef, leases, links, mountId: row.mountId, wipRef: row.wipRef,
        saved, released, checkpoints: row.releasing ? checkpoints : undefined };
    });
  }

  recordTicketCheckpoint(mountId, checkpoints) {
    const changed = this.db.prepare(`UPDATE ticket_suspend_journal SET checkpoints=? WHERE mountId=?
      AND EXISTS (SELECT 1 FROM ticket_workspaces WHERE mountId=? AND ownerPid=? AND ownerStartedAt=?)`)
      .run(JSON.stringify(checkpoints), mountId, mountId, process.pid, startedAt);
    if (!changed.changes) throw new Error('无法确认暂停记录，请检查原文件。');
  }

  finishTicketCheckpoint(ticketDir, mountId, checkpoints, candidateId) {
    this.transaction(db => {
      const journal = db.prepare('SELECT * FROM ticket_suspend_journal WHERE mountId=?').get(mountId);
      if (journal && (JSON.parse(journal.leases).length !== checkpoints.length ||
          JSON.parse(journal.checkpoints).length !== checkpoints.length))
        throw new Error('还有仓库改动没有保存完。');
      const workspace = db.prepare('SELECT workRef FROM ticket_workspaces WHERE ticketDir=? AND mountId=?').get(ticketDir, mountId);
      if (!workspace) throw new Error('工单的工作目录已改变，无法确认保存结果。');
      this.bindTicketCheckpoints(workspace.workRef, checkpoints);
      const remaining = unpublishedCheckpoints(checkpoints, this.#deliveredCheckpoints(candidateId, mountId));
      const changed = db.prepare(`UPDATE ticket_workspaces SET checkpoint=?,checkpointMountId=? WHERE ticketDir=? AND mountId=?
        AND ownerPid=? AND ownerStartedAt=?`).run(remaining.length ? JSON.stringify(remaining) : null,
          remaining.length ? mountId : null, ticketDir, mountId, process.pid, startedAt);
      if (!changed.changes) throw new Error('工单的工作目录已改变，无法确认保存结果。');
      db.prepare('DELETE FROM ticket_slot_links WHERE mountId=?').run(mountId);
      // Keep the per-lease refs until every checkout has finished scrubbing.
      db.prepare('UPDATE ticket_suspend_journal SET releasing=1 WHERE mountId=?').run(mountId);
    });
  }

  pinTicketLink(mountId, linkPath, lease) {
    const result = this.db.prepare(`INSERT INTO ticket_slot_links(linkPath,mountId,leaseId,fence,slotId)
      SELECT ?,?,leaseId,fence,slotId FROM slot_leases WHERE leaseId=? AND fence=? AND slotPath=?
      AND status='leased' AND removing=0 AND pid=? AND ownerStartedAt=?`)
      .run(linkPath, mountId, lease.leaseId, lease.fence, lease.slotPath, process.pid, startedAt);
    if (!result.changes) throw new Error('工作目录已归还，请重新申请。');
  }

  #mounted(row) {
    return !!this.db.prepare('SELECT 1 FROM ticket_slot_links WHERE slotId=?').get(row.slotId);
  }

  isSlotActive({ leaseId, slotPath, fence, workRef, projectKey }) {
    if (!leaseId || !slotPath || !Number.isSafeInteger(fence) || !workRef || !projectKey) return false;
    const row = this.db.prepare(`SELECT * FROM slot_leases WHERE leaseId=? AND fence=? AND slotPath=?
      AND workRef=? AND projectKey=? AND removing=0 AND status='leased' AND expiresAt>?`)
      .get(leaseId, fence, slotPath, workRef, projectKey, Date.now());
    return !!row?.directoryId && row.directoryId === worktreeId(row, this.#hub(row.projectKey));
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

  // An unbound run can occupy any current lease for its task. A task-level
  // hub operation owns no checkout, but still protects recovery and GC.
  #hasSlotRuns(slotId, workRef) {
    return Boolean(this.db.prepare(`SELECT 1 FROM runtime_runs
      WHERE slotId=? OR (slotId IS NULL AND ref_key(workRef)=?) LIMIT 1`)
      .get(slotId, workRef == null ? null : refKey(workRef)));
  }

  #busy(slot) {
    return slot.status === 'recovery-required' || this.#inUse(slot);
  }

  #inUse(slot) {
    return this.#hasSlotRuns(slot.slotId, slot.workRef) ||
      Boolean(this.db.prepare('SELECT 1 FROM hub_operations WHERE ref_key(workRef)=? LIMIT 1').get(refKey(slot.workRef ?? '')));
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
          WHERE ref_key(workRef)=? AND repoKey=? AND headSha=?`).get(refKey(row.workRef ?? ''), row.projectKey, head)) {
        return { reason: '无法确认当前提交已经发布，请先检查工作目录' };
      }
      return { head, registeredSubmodules };
    } catch {
      return { reason: '无法核实工作目录的 Git 状态，请先检查原文件' };
    }
  }

  #requireRecovery(row, reason) {
    this.db.prepare(`UPDATE slot_leases SET status='recovery-required',recoveryReason=?,recoveryLeaseId=leaseId,leaseId=NULL,
      heartbeatAt=NULL,expiresAt=NULL,portBase=NULL,removing=0 WHERE slotId=? AND status=? AND leaseId IS ? AND lastUsedAt=?
      AND directoryId IS ?`).run(reason, row.slotId, row.status, row.leaseId, row.lastUsedAt, row.directoryId);
  }

  quarantineSlot(leaseId, reason, { allowRemoving = false } = {}) {
    return this.transaction(db => {
      const row = db.prepare("SELECT * FROM slot_leases WHERE leaseId=? AND pid=? AND ownerStartedAt=? AND status='leased'")
        .get(leaseId, process.pid, startedAt);
      if (!row || (!allowRemoving && (row.removing || this.#hasSlotRuns(row.slotId, row.workRef)))) return false;
      this.#requireRecovery(row, reason);
      return true;
    });
  }

  // A failed explicit save may be retried only by its original owner. This
  // temporary reservation is for saving/releasing, never for Worker access.
  retryQuarantinedSlot(leaseId) {
    return this.transaction(db => {
      const row = db.prepare(`SELECT * FROM slot_leases WHERE recoveryLeaseId=? AND pid=? AND ownerStartedAt=?
        AND status='recovery-required' AND leaseId IS NULL`).get(leaseId, process.pid, startedAt);
      if (!row || this.#mounted(row) || this.#hasSlotRuns(row.slotId, row.workRef) || !row.directoryId ||
          worktreeId(row, this.#hub(row.projectKey)) !== row.directoryId) return false;
      db.prepare(`UPDATE slot_leases SET leaseId=recoveryLeaseId,recoveryLeaseId=NULL,status='leased',
        recoveryReason=NULL,expiresAt=0 WHERE slotId=?`).run(row.slotId);
      return true;
    });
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
      if (this.#mounted(current)) {
        if (db.prepare(`SELECT 1 FROM ticket_slot_links JOIN ticket_suspend_journal USING(mountId) WHERE slotId=?`).get(current.slotId))
          throw Object.assign(new Error('这项任务还有仓库改动没有保存完，请先恢复任务。'), { status: 409 });
        const links = db.prepare('SELECT linkPath FROM ticket_slot_links WHERE slotId=?').all(current.slotId);
        if (links.some(({ linkPath }) => lstatSync(linkPath, { throwIfNoEntry: false })))
          throw Object.assign(new Error('请先移除旧工单中的仓库链接，再确认恢复。'), { status: 409 });
        db.prepare('DELETE FROM ticket_slot_links WHERE slotId=?').run(current.slotId);
      }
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
        if (this.#mounted(current)) {
          this.#requireRecovery(current, '旧工单仍有仓库链接，请先移除链接并检查原文件。');
          return;
        }
        if (!reason) return this.#release(row.leaseId);
        this.#requireRecovery(current, reason);
      });
    }
  }

  beginSlotRemoval(leaseId, { checkpoint = false } = {}) {
    return this.transaction(db => {
      const row = db.prepare('SELECT * FROM slot_leases WHERE leaseId=?').get(leaseId);
      if (!row) return null;
      const links = db.prepare('SELECT linkPath,leaseId,fence FROM ticket_slot_links WHERE slotId=?').all(row.slotId);
      if (row.removing || row.status === 'recovery-required' || this.#hasSlotRuns(row.slotId, row.workRef) ||
          links.some(link => !checkpoint || link.leaseId !== leaseId || link.fence !== row.fence ||
            lstatSync(link.linkPath, { throwIfNoEntry: false })))
        throw Object.assign(new Error('任务还在运行或工作目录还在移除中'), { code: 'SLOT_BUSY' });
      db.prepare('UPDATE slot_leases SET removing=1 WHERE leaseId=?').run(leaseId);
      return row;
    });
  }

  endSlotRemoval(leaseId, success) {
    return this.transaction(db => {
      if (!success) {
        return db.prepare('UPDATE slot_leases SET removing=0 WHERE leaseId=? AND removing=1').run(leaseId).changes === 1;
      }
      const row = db.prepare('SELECT slotId,workRef FROM slot_leases WHERE leaseId=? AND removing=1').get(leaseId);
      if (!row) return false;
      if (this.#hasSlotRuns(row.slotId, row.workRef) || this.#mounted(row)) {
        throw new Error('任务还在运行，请等后台服务结束后再移除工作目录');
      }
      return db.prepare('DELETE FROM slot_leases WHERE leaseId=? AND removing=1').run(leaseId).changes === 1;
    });
  }

  releaseLease(leaseId, { failed = false, releasing = false, recoveryReason } = {}) {
    return this.transaction(db => {
      const row = db.prepare('SELECT * FROM slot_leases WHERE leaseId=?').get(leaseId);
      if (!row) return false;
      // Failed preparation can still quarantine a directory while an unbound
      // run exists. Quarantine neither removes the directory nor lends it out.
      const quarantine = failed && recoveryReason;
      if (!!row.removing !== releasing || this.#mounted(row) || row.status === 'recovery-required' ||
          this.#hasSlotRuns(row.slotId, quarantine ? null : row.workRef)) {
        throw Object.assign(new Error('任务还在运行，请先停止使用这个工作目录的程序'), { code: 'SLOT_BUSY' });
      }
      if (quarantine) {
        this.#requireRecovery(row, recoveryReason);
      } else if (failed && !row.directoryId) {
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
        if (db.prepare('SELECT 1 FROM artifact_versions WHERE instr(immutablePath,?)=1 LIMIT 1').get(path + sep)) return false;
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
