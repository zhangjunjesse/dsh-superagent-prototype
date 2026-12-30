/**
 * Offline collection of verified duplicate checkouts. A normal pool slot is
 * always owned by WarmSlotPool, even if its lease has already expired.
 * The caller supplies an open hub.sqlite and the system root (stateDir).
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { withFileLock } from './platform-ops.mjs';
import { gitRoot } from './bare-hub.mjs';

const grace = 72 * 60 * 60 * 1000;
const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const identity = info => [info.dev, info.ino, info.birthtimeNs].join(':');
const sha = data => createHash('sha256').update(data).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const physical = file => realpathSync.native(file).normalize('NFC');
const canonical = path => isAbsolute(path) && resolve(path) === path && physical(path) === path.normalize('NFC');
const has = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const refKey = value => (typeof value === 'string' ? value.normalize('NFC').toUpperCase() : '');
const refKeyDbs = new WeakSet();
function withRefKey(db) {
  if (!refKeyDbs.has(db)) {
    db.function('ref_key', { deterministic: true }, value => (value == null ? null : refKey(String(value))));
    refKeyDbs.add(db);
  }
  return db;
}
const requireProof = value => { if (!value) throw new Error('无法核实文件归属，已保留原文件。'); };
const within = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
const overlaps = (a, b) => within(a, b) || within(b, a);
const idPart = value => typeof value === 'string' && !!value && !/[\\/\0]/.test(value) && !['.', '..'].includes(value);
const safeChild = value => typeof value === 'string' && value.split('/').every(idPart);
const same = (a, b) => a && b && identity(a) === identity(b) && a.mode === b.mode && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

function fileDigest(file, info, algorithm = 'sha256', header = '') {
  requireProof(info?.isFile());
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    requireProof(same(info, fstatSync(fd, { bigint: true })));
    const hash = createHash(algorithm).update(header), buffer = Buffer.allocUnsafe(128 * 1024);
    let bytes = 0n;
    for (let count; (count = readSync(fd, buffer));) {
      hash.update(buffer.subarray(0, count));
      bytes += BigInt(count);
    }
    requireProof(bytes === info.size && same(info, fstatSync(fd, { bigint: true })));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

// Keep exact names, file identities and bytes. Never use recursive removal
// on a tree which another process might have modified during the grace period.
function manifest(root) {
  const entries = [], rootInfo = stat(root);
  let bytes = 0;
  function visit(path, name) {
    const info = stat(path);
    requireProof(info.dev === rootInfo.dev && (info.isFile() || info.isDirectory()));
    const entry = { name, id: identity(info), mode: Number(info.mode) };
    entries.push(entry);
    if (info.isDirectory()) {
      for (const raw of readdirSync(path, { encoding: 'buffer' }).sort(Buffer.compare)) {
        const part = raw.toString();
        requireProof(idPart(part) && Buffer.from(part).equals(raw));
        visit(join(path, part), name ? name + '/' + part : part);
      }
    } else {
      entry.digest = fileDigest(path, info);
      bytes += Number(info.size);
    }
    requireProof(same(info, stat(path)));
  }
  visit(root, '');
  return { entries, bytes, digest: sha(JSON.stringify(entries)), id: identity(rootInfo) };
}

function readJson(file) {
  const before = stat(file);
  requireProof(before?.isFile() && canonical(file));
  const result = JSON.parse(readFileSync(file, 'utf8'));
  requireProof(same(before, stat(file)));
  return result;
}

function readDb(source, context, action) {
  let file = source;
  if (context.orgFiles != null) {
    // Even SQLite readOnly can create WAL sidecars. Shadow runs must use
    // only the isolated, verified snapshots. Missing mappings never fall
    // back to a live database or authorize a real quarantine.
    requireProof(context.dryRun === true && context.orgFiles instanceof Map);
    file = context.orgFiles.get(source);
    requireProof(file && file !== source && stat(file)?.nlink === 1n);
  }
  requireProof(stat(file)?.isFile() && canonical(file));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    return action(db);
  } finally { db.close(); }
}

function workspaceRoot({ stateDir, instanceId }) {
  requireProof(canonical(stateDir) && idPart(instanceId));
  const file = join(stateDir, 'system-config.json');
  const config = stat(file) ? readJson(file) : {};
  const workspace = config.nodes?.find(node => node.id === instanceId)?.workspace;
  const saved = Object.hasOwn(config.identities ?? {}, instanceId) && config.identities[instanceId];
  const root = resolve(stateDir, saved || workspace || join('workspaces', instanceId));
  requireProof(root !== stateDir && within(stateDir, root) && !overlaps(join(stateDir, 'instances'), root) &&
    (!workspace || resolve(stateDir, workspace) === root) && canonical(root) && stat(root).isDirectory());
  return root;
}

function protectedLocations({ db, dataRoot, mainRepo, bareHub, stateDir }, path) {
  const protectedPaths = [mainRepo, bareHub, join(stateDir, 'instances'),
    ...['pool', 'repos', 'tasks', 'deps', '.trash'].map(name => join(dataRoot, name))];
  if (has(db, 'project_repositories')) {
    for (const row of db.prepare('SELECT localCheckoutPath, bareHubPath FROM project_repositories').all())
      protectedPaths.push(row.localCheckoutPath, row.bareHubPath);
  }
  if (has(db, 'project_assets')) {
    for (const row of db.prepare('SELECT sourcesJson FROM project_assets').all())
      for (const source of JSON.parse(row.sourcesJson)) protectedPaths.push(source.localPath);
  }
  return protectedPaths.filter(Boolean).some(p => overlaps(path, stat(p) ? physical(p) : resolve(p))) ||
    within(path, process.cwd()) || within(path, dataRoot);
}

// Read exactly the durable TaskFiles owner. Running its constructor here
// would publish pending reports, which is forbidden during inspection.
function ownerOf(original, context) {
  const { db, stateDir, instanceId, ticketId } = context;
  const root = workspaceRoot(context);
  requireProof(typeof ticketId === 'string' && ticketId && isAbsolute(original) && resolve(original) === original &&
    within(root, original) && original !== root && canonical(dirname(original)) && !protectedLocations(context, original));
  const dir = join(stateDir, 'instances', instanceId, 'state');
  const marker = join(dir, 'process-instance.json');
  if (stat(marker)) {
    const owner = readJson(marker);
    requireProof(owner.instanceId === instanceId && owner.workspace === root);
  }
  const index = readJson(join(dir, 'task-files.json'));
  requireProof(index.version === 1 && Object.hasOwn(index.tasks, ticketId));
  const task = index.tasks[ticketId], workspace = task.workspace;
  requireProof(isAbsolute(workspace) && workspace === resolve(workspace) && workspace !== root &&
    within(root, workspace) && within(workspace, original));
  for (let ancestor = dirname(original); within(root, ancestor); ancestor = dirname(ancestor))
    requireProof(!stat(join(ancestor, '.git')));
  for (const [id, other] of Object.entries(index.tasks))
    if (id !== ticketId) requireProof(!overlaps(original, other.workspace));
  const file = join(dir, 'orchestrator.sqlite');
  const { ticket, pending, fromTrigger } = readDb(file, context, core => {
    const ticket = JSON.parse(core.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId).value);
    requireProof(ticket.id === ticketId && ticket.execution?.directory === workspace);
    const pending = core.prepare('SELECT 1 FROM kv WHERE key=?').get('process-task-files:publish:' + ticketId);
    const fromTrigger = ticket.origin?.triggerId && has(core, 'trigger') &&
      core.prepare("SELECT value ->> '$.meta.workRef' AS ref FROM trigger WHERE id=?").get(ticket.origin.triggerId)?.ref;
    return { ticket, pending, fromTrigger };
  });
  const references = new Set();
  if (fromTrigger) references.add(fromTrigger);
  const gateway = join(dir, 'jarvis-gateway.sqlite');
  if (stat(gateway) || context.orgFiles?.has(gateway)) readDb(gateway, context, ledger => {
    for (const row of ledger.prepare("SELECT work_ref FROM work_links WHERE value ->> '$.ticketId'=?").all(ticketId))
      references.add(row.work_ref);
  });
  const binding = db.prepare('SELECT * FROM ticket_workspaces WHERE ticketDir=?').get(workspace);
  if (binding) {
    requireProof(binding.ticketId === ticketId && binding.instanceId === instanceId);
    references.add(binding.workRef);
  }
  requireProof(references.size === 1);
  const [workRef] = references;
  requireProof(typeof workRef === 'string' && workRef && (!context.workRef || context.workRef === workRef));
  return { workRef, ticket, task, dir, binding, pending, workspace };
}

function terminal({ ticket, pending, binding }, now) {
  return !pending && !binding?.mountId && !binding?.ownerPid &&
    ['completed', 'closed', 'merged', 'stopped', 'dropped'].includes(ticket.ended?.outcome) &&
    Date.parse(ticket.ended.at) <= now && !ticket.undelivered?.length &&
    ticket.assignments.every(a => a.state === 'ended' && (a.lease?.expiresAt == null || a.lease.expiresAt <= now));
}

function noReservations({ db }, { binding, workspace, workRef }, path) {
  if (binding?.checkpoint && JSON.parse(binding.checkpoint).length !== 0) return false;
  const target = refKey(workRef);
  withRefKey(db);
  for (const row of db.prepare('SELECT * FROM slot_leases').all()) {
    if (overlaps(path, row.slotPath) || refKey(row.workRef) === target &&
      (row.status !== 'available' || row.pid || row.leaseId || row.removing || row.recoveryLeaseId)) return false;
  }
  for (const table of ['slot_checkpoints', 'slot_checkpoint_intents', 'runtime_runs', 'hub_operations', 'interrupted_operations']) {
    if (has(db, table) && db.prepare('SELECT 1 FROM ' + table + ' WHERE ref_key(workRef)=? LIMIT 1').get(target)) return false;
  }
  if (has(db, 'ticket_suspend_journal') && db.prepare('SELECT 1 FROM ticket_suspend_journal WHERE ticketDir=?').get(workspace)) return false;
  if (has(db, 'candidate_publication') &&
    db.prepare("SELECT 1 FROM candidate_publication WHERE ref_key(workRef)=? AND state='staged' LIMIT 1").get(target)) return false;
  return true;
}

function noHandles(path) {
  if (process.platform === 'win32') return false;
  const { error, signal, status, stdout, stderr } = spawnSync('lsof',
    ['-nPl', '-Fp', ...(stat(path).isDirectory() ? ['+D', path] : ['--', path])],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  // Sandboxed macOS can report status 1 even when it printed a PID.
  return !error && !signal && status === 1 && !stdout.trim() && !stderr.trim();
}

function noUnresolved({ db }, { workRef }) {
  // Do not instantiate ExternalOperationLedger during a read-only probe:
  // its constructor may migrate the database.
  return !withRefKey(db).prepare(`SELECT 1 FROM external_operations WHERE ref_key(workRef)=?
    AND state IN ('prepared','submitted','unknown','conflict') LIMIT 1`).get(refKey(workRef));
}

function verifySnapshots({ db }, { ticket, task, dir, pending, workRef }, original, archive) {
  requireProof(!pending && Array.isArray(task.artifacts));
  const versions = [...task.versions ?? []].map(item => {
    requireProof(item.path === item.version.path && hashPattern.test(item.version.sha256));
    return { ...item.version, assignmentId: item.assignmentId,
      snapshot: join(dir, 'task-artifact-versions', sha(ticket.id), sha(item.assignmentId), item.version.sha256, item.path) };
  });
  if (has(db, 'artifact_versions')) {
    const rows = db.prepare('SELECT * FROM artifact_versions WHERE ticketId=?').all(ticket.id);
    for (const row of rows) {
      if (row.workRef != null && refKey(row.workRef) !== refKey(workRef)) continue;
      requireProof(within(join(dir, 'task-artifact-versions'), resolve(row.snapshotPath)));
      versions.push({ ...row, snapshot: row.snapshotPath });
    }
  }
  let archived = false;
  for (const item of versions) {
    const file = item.snapshot, info = stat(file);
    requireProof(safeChild(item.path) && ticket.assignments.some(a => a.id === item.assignmentId) &&
      canonical(file) && !within(original, file) && info.isFile() && info.nlink === 1n && info.size === BigInt(item.size) &&
      hashPattern.test(item.sha256) && fileDigest(file, info) === item.sha256);
    if (archive && join(task.workspace, item.path) === original && fileDigest(archive, stat(archive)) === item.sha256)
      archived = true;
  }
  const current = task.currentBundle;
  for (const artifact of task.artifacts) {
    requireProof(safeChild(artifact.path) && versions.some(v => v.path === artifact.path &&
      (!current || v.assignmentId === current.assignmentId && v.bundle === current.bundle)));
  }
  requireProof(!current || versions.some(v => v.assignmentId === current.assignmentId && v.bundle === current.bundle));
  return { archived };
}

function git(root, ...args) {
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' };
  const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=' + env.GIT_CONFIG_GLOBAL, ...args], {
    cwd: root, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env,
  });
  requireProof(!result.error && result.status === 0 &&
    result.stderr.split('\n').every(line => !line.trim() || /^git: warning: confstr\(\)/.test(line)));
  return args.includes('-z') ? result.stdout : result.stdout.trim();
}

function published(root, context, admin) {
  const origin = git(root, 'config', '--get', 'remote.origin.url');
  const local = origin.startsWith('file:') ? fileURLToPath(origin) : origin;
  let upstream;
  if (isAbsolute(local)) {
    upstream = physical(local);
    requireProof(!overlaps(root, upstream) && stat(upstream).isDirectory());
  } else {
    const registered = has(context.db, 'project_repositories') &&
      context.db.prepare('SELECT * FROM project_repositories WHERE remoteUrl=?').get(origin);
    requireProof(registered || context.remoteUrl === origin);
    upstream = registered?.bareHubPath ?? context.bareHub;
  }
  const branches = git(root, 'for-each-ref', '--format=%(refname)', 'refs').split('\n');
  if (!branches.every(ref => /^refs\/(heads\/|tags\/|remotes\/origin\/|stash$)/.test(ref))) return false;
  if (git(root, 'rev-list', '-1', 'HEAD', '--branches', '--tags', '--not', '--remotes=origin')) return false;
  if (upstream) {
    // A local tracking ref alone must not bless an old, force-deleted branch.
    requireProof(canonical(upstream) && !overlaps(admin, upstream));
    const commits = new Set(['HEAD', ...branches.filter(ref => /^refs\/(heads|tags)\//.test(ref))]
      .map(ref => git(root, 'rev-parse', '--verify', ref + '^{commit}')));
    for (const commit of commits)
      if (!git(upstream, 'for-each-ref', '--count=1', '--contains=' + commit,
        '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/sj-upstream', 'refs/remotes')) return false;
  }
  return true;
}

// Compare bytes against HEAD, independently of the stat cache, .gitignore,
// assume-unchanged, git filters, or an external diff driver. A conversion
// (including line-ending conversion) that cannot be verified keeps the file.
function inspectClone(root, context, parentAdmin, expected) {
  const pointer = join(root, '.git');
  requireProof(canonical(root) && stat(root).isDirectory() && canonical(pointer));
  if (parentAdmin) {
    requireProof(stat(pointer).isFile());
    const dest = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(pointer, 'utf8'));
    requireProof(dest && within(join(parentAdmin, 'modules'), resolve(root, dest[1])));
  } else requireProof(stat(pointer).isDirectory());
  const [top, admin, common] = git(root, 'rev-parse', '--path-format=absolute', '--show-toplevel',
    '--git-dir', '--git-common-dir').split('\n');
  requireProof(top === root && canonical(admin) && common === admin &&
    (parentAdmin ? within(join(parentAdmin, 'modules'), admin) : admin === pointer) &&
    !stat(join(admin, 'commondir')) && !stat(join(admin, 'worktrees')) && !stat(join(admin, 'index.lock')) &&
    !stat(join(admin, 'objects', 'info', 'alternates')) && !stat(join(admin, 'shallow')) &&
    !stat(join(admin, 'rebase-merge')) && !stat(join(admin, 'rebase-apply')) &&
    !['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START', 'sequencer'].some(name => stat(join(admin, name))));
  const head = git(root, 'rev-parse', '--verify', 'HEAD');
  const result = {
    clean: (!expected || head === expected) && !git(root, 'diff', '--cached', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--name-only', '--ignore-submodules=none', 'HEAD', '--'),
    untracked: true, published: false, stash: !git(root, 'for-each-ref', '--format=%(objectname)', 'refs/stash'),
    modules: true,
  };
  try { result.published = published(root, context, admin); } catch { /* No independent remote proof. */ }
  const tracked = new Set(), folders = new Set(), modules = new Set(), moduleAdmins = new Set();
  for (const item of git(root, 'ls-tree', '-r', '-z', 'HEAD').split('\0').filter(Boolean)) {
    const [, mode, type, oid, name] = /^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/.exec(item);
    requireProof(safeChild(name));
    const path = join(root, name), info = stat(path);
    tracked.add(path);
    for (let dir = dirname(path); dir !== root; dir = dirname(dir)) folders.add(dir);
    if (type === 'commit') {
      modules.add(path);
      if (info && (!info.isDirectory() || readdirSync(path).length)) {
        try {
          const child = inspectClone(path, context, admin, oid);
          if (!Object.values(child).every(Boolean)) result.modules = false;
          moduleAdmins.add(git(path, 'rev-parse', '--absolute-git-dir'));
        } catch { result.modules = false; }
      }
    } else if (!info?.isFile() || !canonical(path) || !['100755', '100644'].includes(mode) ||
      !!(info.mode & 0o100n) !== (mode === '100755') ||
      fileDigest(path, info, oid.length === 40 ? 'sha1' : 'sha256', 'blob ' + info.size + '\0') !== oid) result.clean = false;
  }
  // A deinitialized module can still contain a private branch or stash.
  function checkModules(dir) {
    if (moduleAdmins.delete(dir)) return;
    requireProof(stat(dir).isDirectory());
    for (const entry of readdirSync(dir)) checkModules(join(dir, entry));
  }
  try {
    if (stat(join(admin, 'modules'))) checkModules(join(admin, 'modules'));
    requireProof(!moduleAdmins.size);
  } catch { result.modules = false; }
  function inspectFiles(dir, cache) {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (dir !== root && gitRoot(entries)) result.untracked = false;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (path === pointer || modules.has(path)) continue;
      if (entry.isDirectory()) {
        const generated = cache || ['node_modules', '.pnpm-store', '__pycache__'].includes(entry.name);
        if (!generated && !folders.has(path)) result.untracked = false;
        inspectFiles(path, generated);
      } else if (!entry.isFile() || !tracked.has(path) && !cache && entry.name !== '.DS_Store') result.untracked = false;
    }
  }
  inspectFiles(root, false);
  return result;
}

const reasons = [
  ['path', '无法核实这个目录的来源。请确认它是任务里的仓库副本。'],
  ['ticket', '任务还没结束或仍在使用。请等任务完全结束。'],
  ['leases', '目录仍在使用或有待恢复的工作。请先关闭文件并检查恢复记录。'],
  ['ownership', '无法确认仓库独立，可能与其他目录共用文件。请检查仓库位置。'],
  ['changes', '文件有改动或无法核实。请先保存并提交。'],
  ['untracked', '有未保存到仓库的文件或无法核实。请先备份。'],
  ['unpushed', '有提交尚未推送或无法核实。请先检查远端分支。'],
  ['stash', '有临时保存的改动或无法核实。请先备份。'],
  ['submodules', '无法确认子模块中的工作已保存。请检查各子模块的分支和文件。'],
  ['artifacts', '无法确认成果已有完整副本。请先备份并核对内容。'],
  ['operations', '外部操作可能还没有结束。请先核对实际结果。'],
];

function measureChecks(original, path, context, now) {
  const passed = new Set();
  function check(id, fn) {
    try { if (fn()) passed.add(id); } catch { /* Missing evidence always blocks collection. */ }
  }
  let owner, contents, inspection, snapshots;
  const archive = original.endsWith('.git.tar');
  check('path', () => {
    owner = ownerOf(original, context);
    requireProof(canonical(path) && (archive ? stat(path).isFile() :
      stat(path).isDirectory() && !stat(join(path, '.jarvis-workspace-root'))));
    contents = manifest(path);
    return true;
  });
  check('ticket', () => terminal(owner, now));
  check('leases', () => contents && noReservations(context, owner, original) && noHandles(path));
  check('artifacts', () => {
    snapshots = verifySnapshots(context, owner, original, archive ? path : null);
    return !archive || snapshots.archived;
  });
  check('ownership', () => {
    requireProof(contents);
    // An opaque archive is never expanded. Only a second, immutable,
    // SHA-256-verified copy of the *entire* archive proves preservation
    // of every Git object, index, stash, submodule and private file inside.
    if (archive) return snapshots?.archived;
    inspection = inspectClone(path, context);
    return true;
  });
  for (const [id, key] of [['changes', 'clean'], ['untracked', 'untracked'], ['unpushed', 'published'],
    ['stash', 'stash'], ['submodules', 'modules']]) check(id, () => archive ? snapshots?.archived : inspection?.[key]);
  check('operations', () => noUnresolved(context, owner));
  const checks = reasons.map(([id, reason]) => passed.has(id) ? { id, ok: true } : { id, ok: false, reason });
  const ok = checks.length === 11 && checks.every(check => check.ok);
  return { ok, checks, path: original, workRef: owner?.workRef, bytes: contents?.bytes, digest: contents?.digest };
}

/** context = {db, dataRoot, stateDir, instanceId, ticketId, workRef?, mainRepo?, bareHub?}. */
export function verifyReclaimChecks(candidatePath, context) {
  return measureChecks(candidatePath, candidatePath, context, Date.now());
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// Keep the hub's deleteAfter and directoryId columns intact. The generic
// watermark collector intentionally ignores rows without its own mode map.
// Only this journal can authorize purging a verified legacy repository.
function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_reclaims (
    id TEXT PRIMARY KEY REFERENCES trash_queue(id) ON DELETE CASCADE,
    runId TEXT NOT NULL, instanceId TEXT NOT NULL, ticketId TEXT NOT NULL,
    parentId TEXT NOT NULL, digest TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('moving','quarantined','restoring','restored','purging')),
    plan TEXT, sinkId TEXT
  ) STRICT`);
}

function rows(db, runId) {
  if (!has(db, 'workspace_reclaims')) return [];
  const sql = `SELECT q.*,r.runId,r.instanceId,r.ticketId,r.parentId,r.digest,r.expiresAt,r.phase,r.plan,r.sinkId
    FROM trash_queue q JOIN workspace_reclaims r USING(id) WHERE q.kind IN ('legacy-clone','legacy-archive')`;
  return runId == null ? db.prepare(sql).all() : db.prepare(sql + ' AND r.runId=?').all(runId);
}

function moveTo(db, item, phase) {
  requireProof(db.prepare('UPDATE workspace_reclaims SET phase=? WHERE id=? AND phase=?')
    .run(phase, item.id, item.phase).changes === 1);
  item.phase = phase;
}

function checkNames(context, item) {
  requireProof(/^reclaim-[\da-f-]{36}$/.test(item.id) &&
    item.trashPath === join(context.dataRoot, '.trash', item.id) &&
    item.deleteAfter === item.expiresAt && item.expiresAt > item.movedAt &&
    !item.pendingPid && !item.purgeStage && !item.purgePath && canonical(dirname(item.trashPath)) &&
    canonical(dirname(item.originalPath)) && identity(stat(dirname(item.originalPath))) === item.parentId &&
    within(workspaceRoot({ ...context, instanceId: item.instanceId }), item.originalPath));
}

function confirmed(path, item) {
  const value = manifest(path);
  requireProof(value.id === item.directoryId && value.digest === item.digest);
  return value;
}

function restoreItem(context, item) {
  checkNames(context, item);
  const { db } = context;
  requireProof(item.phase !== 'purging');
  if (item.phase === 'restored') return;
  if (item.phase === 'moving' && !stat(item.trashPath) &&
    identity(stat(item.originalPath)) === item.directoryId) {
    // If a writer edited the original before rename, preserve its new bytes.
    moveTo(db, item, 'restored');
    return;
  }
  if (item.phase !== 'restoring') moveTo(db, item, 'restoring');
  if (stat(item.trashPath)) {
    confirmed(item.trashPath, item);
    requireProof(!stat(item.originalPath));
    renameSync(item.trashPath, item.originalPath);
  }
  confirmed(item.originalPath, item);
  moveTo(db, item, 'restored');
}

function recover(context, item) {
  if (item.phase === 'restoring') restoreItem(context, item);
  if (item.phase !== 'moving') return;
  checkNames(context, item);
  if (stat(item.trashPath)) {
    requireProof(!stat(item.originalPath));
    confirmed(item.trashPath, item);
    moveTo(context.db, item, 'quarantined');
  } else {
    // A crash before rename left no side effect. Require a fresh inspection.
    restoreItem(context, item);
  }
}

function locked(context, action) {
  const { db, dataRoot } = context;
  requireProof(canonical(dataRoot) && canonical(db.location()) && db.location() === join(dataRoot, 'hub.sqlite') &&
    !db.isTransaction && has(db, 'trash_queue'));
  return withFileLock(join(dataRoot, 'gc.lock'), () => {
    const trash = join(dataRoot, '.trash');
    if (!stat(trash)) mkdirSync(trash, { mode: 0o700 });
    requireProof(canonical(trash) && stat(trash).isDirectory());
    return action();
  });
}

function liveChecks(context, originalPath, workRef, now) {
  const owner = ownerOf(originalPath, context);
  requireProof(owner.workRef === workRef && terminal(owner, now) && noReservations(context, owner, originalPath) &&
    noUnresolved(context, owner));
  return owner;
}

function queue(path, context) {
  const report = verifyReclaimChecks(path, context);
  if (!report.ok || context.dryRun) return report;
  const { db, instanceId, ticketId, runId, dataRoot, graceMs = grace } = context;
  requireProof(typeof runId === 'string' && runId && Number.isSafeInteger(graceMs) && graceMs > 0);
  const id = 'reclaim-' + randomUUID(), trashPath = join(dataRoot, '.trash', id);
  const movedAt = Date.now(), expiresAt = movedAt + graceMs;
  requireProof(Number.isSafeInteger(expiresAt) && !stat(trashPath));
  const kind = path.endsWith('.git.tar') ? 'legacy-archive' : 'legacy-clone';
  const directoryId = identity(stat(path)), parentId = identity(stat(dirname(path)));
  initialize(db);
  transaction(db, () => {
    db.prepare(`INSERT INTO trash_queue (id,kind,originalPath,trashPath,workRef,bytes,movedAt,deleteAfter,directoryId)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, kind, path, trashPath, report.workRef, report.bytes, movedAt, expiresAt, directoryId);
    db.prepare(`INSERT INTO workspace_reclaims (id,runId,instanceId,ticketId,parentId,digest,expiresAt,phase)
      VALUES (?,?,?,?,?,?,?,'moving')`).run(id, runId, instanceId, ticketId, parentId, report.digest, expiresAt);
  });
  const item = rows(db, runId).find(row => row.id === id);
  transaction(db, () => {
    checkNames(context, item);
    const owner = liveChecks(context, path, report.workRef, Date.now());
    const archive = kind === 'legacy-archive' && path;
    const snapshots = verifySnapshots(context, owner, path, archive);
    requireProof(!archive || snapshots.archived);
    confirmed(path, item);
    requireProof(!stat(trashPath));
    renameSync(path, trashPath);
    confirmed(trashPath, item);
    moveTo(db, item, 'quarantined');
  });
  return { ...report, id, originalPath: path, trashPath, expiresAt, phase: 'quarantined' };
}

function* candidates(context) {
  const instances = join(context.stateDir, 'instances');
  if (!stat(instances)) return;
  requireProof(canonical(instances));
  for (const entry of readdirSync(instances, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const instanceId = entry.name, file = join(instances, instanceId, 'state', 'task-files.json');
    if (!stat(file)) continue;
    const index = readJson(file);
    requireProof(index.version === 1 && index.tasks && !Array.isArray(index.tasks));
    const tasks = Object.entries(index.tasks);
    if (!tasks.length) continue;
    const root = workspaceRoot({ ...context, instanceId });
    function* visit(path, ticketId) {
      if (!stat(path)?.isDirectory() || !canonical(path)) return;
      const entries = readdirSync(path, { withFileTypes: true });
      if (gitRoot(entries)) {
        yield { path, instanceId, ticketId };
        return;
      }
      for (const child of entries) {
        const location = join(path, child.name);
        if (child.isDirectory() && !['node_modules', '.dsh', '.pnpm-store'].includes(child.name))
          yield* visit(location, ticketId);
        else if (child.isFile() && child.name.endsWith('.git.tar')) yield { path: location, instanceId, ticketId };
      }
    }
    for (const [ticketId, task] of tasks) {
      if (!isAbsolute(task.workspace) || task.workspace === root || !within(root, task.workspace)) continue;
      yield* visit(task.workspace, ticketId);
    }
  }
}

export async function reclaimLegacyWorkspaces(context) {
  const { db, runId = randomUUID(), dryRun = false } = context;
  const result = { runId, queued: [], skipped: [], eligible: [] };
  const run = () => {
    const queued = new Set();
    for (const item of rows(db, runId)) {
      if (!dryRun) recover(context, item);
      if (item.phase === 'quarantined') {
        checkNames(context, item);
        confirmed(item.trashPath, item);
        queued.add(item.originalPath);
        result.queued.push(item);
      }
    }
    for (const candidate of candidates(context)) {
      if (queued.has(candidate.path)) continue;
      const report = queue(candidate.path, { ...context, ...candidate, runId });
      if (!report.ok) result.skipped.push(report);
      else {
        result.eligible.push(report);
        if (report.id) result.queued.push(report);
      }
    }
    return result;
  };
  if (!has(db, 'trash_queue')) {
    result.skipped.push({ reason: '找不到工作区回收记录。请先检查工作区数据库。' });
    return result;
  }
  return dryRun ? run() : locked(context, run);
}

// The migration journal is independent of hub.sqlite. A missing queue row
// (e.g. after a confirmed purge) must never count as a successful undo.
function restorePlan(context, expected) {
  const { db, runId } = context;
  requireProof(typeof runId === 'string' && runId && Array.isArray(expected));
  const items = rows(db, runId);
  const byId = new Map(items.map(item => [item.id, item]));
  for (const saved of expected) {
    const item = byId.get(saved.id);
    requireProof(item && item.originalPath === saved.originalPath && item.trashPath === saved.trashPath &&
      item.digest === saved.digest && item.workRef === saved.workRef && item.bytes === saved.bytes &&
      item.expiresAt === saved.expiresAt);
  }
  requireProof(items.every(item => item.phase !== 'purging'));
  return items;
}

export function verifyRestoredWorkspaces(context, expected = context.expected ?? []) {
  const restored = [];
  for (const item of restorePlan(context, expected)) {
    checkNames(context, item);
    requireProof(item.phase === 'restored' && !stat(item.trashPath) && canonical(item.originalPath));
    confirmed(item.originalPath, item);
    restored.push(item.originalPath);
  }
  return restored;
}

// Check the entire batch before restoring even one directory. Migration can
// also run this on its read-only connection before changing any other store.
export function verifyWorkspaceRestorePlan(context) {
  const items = restorePlan(context, context.expected ?? []);
  for (const item of items) {
    checkNames(context, item);
    const original = stat(item.originalPath), trash = stat(item.trashPath);
    requireProof(Boolean(original) !== Boolean(trash));
    if (trash) {
      requireProof(item.phase !== 'restored');
      confirmed(item.trashPath, item);
    } else if (item.phase === 'moving') {
      // A crash before rename leaves the user's original in place.
      requireProof(identity(original) === item.directoryId);
    } else {
      requireProof(item.phase === 'restoring' || item.phase === 'restored');
      confirmed(item.originalPath, item);
    }
  }
  return items;
}

export async function restoreReclaimedWorkspaces(context) {
  const expected = context.expected ?? [];
  if (!has(context.db, 'workspace_reclaims')) return verifyRestoredWorkspaces(context, expected);
  return locked(context, () => {
    for (const item of verifyWorkspaceRestorePlan(context).reverse()) restoreItem(context, item);
    return verifyRestoredWorkspaces(context, expected);
  });
}

function deleteRecorded(db, item, now) {
  transaction(db, () => {
    requireProof(db.prepare('DELETE FROM workspace_reclaims WHERE id=? AND expiresAt<=? AND phase=?')
      .run(item.id, now, item.phase).changes === 1);
    const expiresAt = item.expiresAt;
    requireProof(db.prepare('DELETE FROM trash_queue WHERE id=? AND deleteAfter=? AND deleteAfter<=?')
      .run(item.id, expiresAt, now).changes === 1);
  });
}

function purge(context, item, now) {
  const { db, dataRoot } = context;
  requireProof(now >= item.expiresAt);
  if (item.phase === 'restored') {
    requireProof(!stat(item.trashPath));
    deleteRecorded(db, item, now);
    return false;
  }
  checkNames(context, item);
  requireProof(item.phase === 'quarantined' || item.phase === 'purging');
  const current = { ...context, instanceId: item.instanceId, ticketId: item.ticketId, workRef: item.workRef };
  const sink = join(dataRoot, '.trash', '.unlink-' + item.id);
  // The plan is committed before unlinking anything. A crash may leave a
  // suffix missing, but can never authorize removing new names or new inodes.
  if (item.phase === 'quarantined') {
    const report = measureChecks(item.originalPath, item.trashPath, current, Date.now());
    requireProof(report.ok && report.digest === item.digest);
    const plan = JSON.stringify(confirmed(item.trashPath, item).entries);
    mkdirSync(sink, { mode: 0o700 });
    item.sinkId = identity(stat(sink));
    item.plan = plan;
    requireProof(db.prepare(`UPDATE workspace_reclaims SET phase='purging',plan=?,sinkId=?
      WHERE id=? AND phase='quarantined' AND expiresAt<=?`).run(plan, item.sinkId, item.id, now).changes === 1);
    item.phase = 'purging';
  } else {
    if (stat(item.trashPath)) requireProof(noHandles(item.trashPath));
    if (stat(sink)) requireProof(noHandles(sink));
  }
  requireProof(sha(item.plan) === item.digest);
  const plan = JSON.parse(item.plan);
  transaction(db, () => {
    liveChecks(current, item.originalPath, item.workRef, Date.now());
    if (stat(item.trashPath)) {
      requireProof(identity(stat(item.trashPath)) === item.directoryId);
      const expected = new Map(plan.map(e => [e.name, e]));
      for (const entry of manifest(item.trashPath).entries)
        requireProof(JSON.stringify(entry) === JSON.stringify(expected.get(entry.name)));
    }
    const verifySink = () => requireProof(canonical(sink) && identity(stat(sink)) === item.sinkId);
    for (let i = plan.length - 1; i >= 0; i--) {
      const entry = plan[i];
      requireProof(!entry.name || safeChild(entry.name));
      const path = join(item.trashPath, entry.name), staged = join(sink, String(i));
      if (stat(path)) {
        requireProof(canonical(path) && identity(stat(path)) === entry.id);
        if (!entry.digest) {
          rmdirSync(path); // fails atomically if a new child appeared
          continue;
        }
        verifySink();
        requireProof(!stat(staged));
        renameSync(path, staged);
      }
      if (stat(staged)) {
        verifySink();
        const info = stat(staged);
        requireProof(identity(info) === entry.id && fileDigest(staged, info) === entry.digest && same(info, stat(staged)));
        unlinkSync(staged);
      }
    }
    if (stat(sink)) { verifySink(); rmdirSync(sink); }
    requireProof(!stat(item.trashPath));
  });
  deleteRecorded(db, item, now);
  return true;
}

// An explicit confirmation invokes this operation. Migration only quarantines.
export async function purgeExpiredTrashQueue(now, context) {
  requireProof(Number.isSafeInteger(now) && now >= 0);
  const result = { deleted: [], skipped: [], releasedBytes: 0 };
  if (!has(context.db, 'workspace_reclaims')) return result;
  return locked(context, async () => {
    await context.guard?.();
    for (const item of rows(context.db, context.runId)) {
      if (now < item.expiresAt) continue;
      try {
        recover(context, item);
        if (purge(context, item, now)) {
          result.deleted.push(item.id);
          result.releasedBytes += item.bytes;
        }
      } catch { result.skipped.push({ id: item.id, reason: '文件或使用情况有变化，请检查回收记录。' }); }
    }
    return result;
  });
}

export class WorkspaceReclaimer {
  constructor(context) { this.context = context; }
  // The project page only needs a stable id, a work reference and a deadline.
  // Never pass filesystem locations or another profile's rows to a browser.
  list() {
    return rows(this.context.db, this.context.runId).flatMap(item => {
      if (!['quarantined', 'restoring'].includes(item.phase)) return [];
      try { checkNames(this.context, item); } catch { return []; }
      const { id, kind, workRef, bytes, expiresAt } = item;
      return [{ id, kind, workRef, bytes, expiresAt }];
    });
  }
  verifyReclaimChecks(path, binding) { return verifyReclaimChecks(path, { ...this.context, ...binding }); }
  async quarantine(path, binding) {
    const options = { runId: randomUUID(), ...this.context, ...binding };
    return options.dryRun ? queue(path, options) : locked(options, () => queue(path, options));
  }
  async restore(id, guard) {
    return locked(this.context, () => {
      guard?.();
      const item = rows(this.context.db, this.context.runId).find(entry => entry.id === id);
      requireProof(item);
      restoreItem(this.context, item);
      requireProof(!stat(item.trashPath));
      confirmed(item.originalPath, item);
      return item.originalPath;
    });
  }
  async undo(id, guard) { return this.restore(id, guard); }
  async purgeExpiredTrashQueue(now = Date.now()) { return purgeExpiredTrashQueue(now, this.context); }
}

/** Call inside the authenticated system save path. Accept no client-provided path or profile. */
export async function undoWorkspaceReclaim(control, input, { requireOwner, signal } = {}) {
  const guard = () => {
    control.assertExecutionAllowed();
    signal?.throwIfAborted();
    if (typeof requireOwner !== 'function' || requireOwner('请从当前工作区的浏览器页面还原工作目录。') === false) {
      throw Object.assign(new Error('你没有权限还原这个工作目录。'), { status: 403 });
    }
  };
  guard();
  if (!input || Object.keys(input).length !== 1 || !/^reclaim-[\da-f-]{36}$/.test(input.restoreWorkspace)) {
    throw Object.assign(new Error('请刷新回收站后重新选择。'), { status: 400 });
  }
  const hub = control.manager.workspaceRuntime.openWorkspaceHub();
  const reclaimer = new WorkspaceReclaimer({ db: hub.db, dataRoot: hub.dataRoot, stateDir: control.rootDir });
  await reclaimer.undo(input.restoreWorkspace, guard);
  return { restoredWorkspace: input.restoreWorkspace };
}
