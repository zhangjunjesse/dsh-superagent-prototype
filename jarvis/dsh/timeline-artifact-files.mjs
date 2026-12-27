import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { artifactTitle, parseArtifactUrl } from '../operation-logs/timeline-artifacts.mjs';

const MAX_INDEX_BYTES = 4n * 1024n * 1024n;
const MAX_ENTRIES = 256;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const within = (root, path) => {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
};
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
function remember(cache, key, value, limit) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
}

// Read the same owner and published index as artifact-http. Constructing TaskFiles
// would flush pending reports. Cache only data, never a ticket or an access decision.
export function readArtifactIndex(cache, system, source) {
  try {
    const { config } = system.manager.instance(source.id);
    const stateDir = realpathSync(config.stateDir);
    if (relative(join(stateDir, 'orchestrator.sqlite'), source.core.location()) !== '') return null;
    const file = join(stateDir, 'task-files.json'), stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size > MAX_INDEX_BYTES || relative(file, realpathSync(file)) !== '') return null;
    const signature = stamp(stat);
    let index = cache.get(file);
    if (index?.signature !== signature) {
      const text = readFileSync(file, 'utf8');
      if (signature !== stamp(lstatSync(file, { bigint: true }))) return null;
      let data;
      try { data = JSON.parse(text); } catch { /* A broken index stays unavailable until replaced. */ }
      const tasks = data?.version === 1 && data.tasks && typeof data.tasks === 'object' && !Array.isArray(data.tasks)
        ? data.tasks : null;
      index = { signature, tasks, verified: index?.verified ?? new Map() };
    }
    remember(cache, file, index, 64);
    return index.tasks ? { ...index, stateDir, root: realpathSync(config.workspace) } : null;
  } catch { return null; }
}

function directory(path, versioned) {
  try { return realpathSync(path); }
  catch (error) {
    // An immutable version can outlive its original checkout.
    if (versioned && error.code === 'ENOENT') return resolve(path);
    throw error;
  }
}

function ownedWorkspace(root, task, ticket, versioned) {
  if (typeof task.workspace !== 'string' || !isAbsolute(task.workspace)) return null;
  const workspace = directory(task.workspace, versioned);
  // Every version needs its original execution record, even inside the current
  // root. Legacy files outside that root require the same ownership proof.
  if (versioned || !within(root, workspace)) {
    const execution = ticket.execution?.directory;
    if (typeof execution !== 'string' || !isAbsolute(execution) || relative(directory(execution, versioned), workspace) !== '') return null;
  }
  return workspace;
}

// Polling only checks metadata. The serving route hashes immutable bytes
// before returning them, including changes that preserve the file size.
function verifiedFile(cache, root, path, version) {
  try {
    const expected = resolve(root, path), file = realpathSync(expected);
    if (!within(root, file) || version && relative(expected, file) !== '') return false;
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile() || version && stat.size !== BigInt(version.size)) return false;
    const signature = stamp(stat);
    if (cache.get(file) !== signature) accessSync(file, constants.R_OK);
    remember(cache, file, signature, MAX_ENTRIES);
    return true;
  } catch { return false; }
}

// The serving route's find/some lookup cannot reach any entry past a null row.
function searchableRows(rows) {
  const end = rows.indexOf(null);
  return end < 0 ? rows : rows.slice(0, end);
}

function publishedVersions(versions, assignments, current) {
  // TaskFiles appends newly published bundles. Keep the current pointer
  // authoritative even if it reuses a previously published bundle.
  const items = searchableRows(versions.slice(-MAX_ENTRIES));
  const latest = new Map(), active = [], earlier = [];
  for (const item of items) {
    if (item.version?.bundle != null) latest.set(item.assignmentId, item.version.bundle);
  }
  for (const item of items) {
    const { assignmentId, version } = item;
    if (current && assignmentId === current.assignmentId) {
      if ((version?.bundle ?? version?.sha256) === current.bundle) active.push(item);
    } else if ((!current || assignments.get(assignmentId) < assignments.get(current.assignmentId))
      && version?.bundle === latest.get(assignmentId)) earlier.push(item);
  }
  return active.concat(earlier);
}

export function* registeredArtifacts(index, source, ticket) {
  if (!Object.hasOwn(index?.tasks ?? {}, ticket.id) || !ticket.id.isWellFormed()) return;
  const task = index.tasks[ticket.id], current = task?.currentBundle;
  if (task?.versions != null && !Array.isArray(task.versions)) return;
  const versioned = Boolean(task?.versions?.length);
  if (!versioned && (current || !Array.isArray(task?.artifacts))) return;
  const assignments = new Map(searchableRows(ticket.assignments).map((entry, position) => [entry.id, position]));
  if (current && (typeof current.assignmentId !== 'string' || !current.assignmentId
    || !assignments.has(current.assignmentId) || !validDigest(current.bundle))) return;
  let workspace;
  try { workspace = ownedWorkspace(index.root, task, ticket, versioned); }
  catch { return; }
  if (!workspace) return;

  const prefix = '/jarvis/api/system/' + encodeURIComponent(source.id) + '/artifacts/' + encodeURIComponent(ticket.id) + '/';
  const versionsRoot = versioned && resolve(index.stateDir, 'task-artifact-versions', sha256(ticket.id));
  const ordered = versioned ? publishedVersions(task.versions, assignments, current)
    : searchableRows(task.artifacts.slice(0, MAX_ENTRIES));
  const seen = new Set();
  for (const item of ordered) {
    const path = item?.path;
    if (typeof path !== 'string' || !path.isWellFormed() || /[\0\\:]/.test(path)
      || path.split('/').some(part => !part || part === '.' || part === '..')) continue;
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const { assignmentId } = item, version = versioned ? item.version : null;
    let url = prefix + encoded, root = workspace;
    if (versioned) {
      if (typeof assignmentId !== 'string' || !assignmentId.isWellFormed() || !assignments.has(assignmentId)
        || version?.path !== path || !validDigest(version.bundle ?? version.sha256)) continue;
      url = prefix + '@version/' + encodeURIComponent(assignmentId) + '/' + (version.bundle ?? version.sha256) + '/' + encoded;
    }
    // The HTTP handler looks up the first registration of a given URL.
    if (seen.has(url)) continue;
    seen.add(url);
    const parsed = parseArtifactUrl(url);
    if (!parsed) continue;
    if (versioned) {
      if (!validDigest(version.sha256) || !Number.isSafeInteger(version.size) || version.size < 0) continue;
      root = resolve(versionsRoot, sha256(assignmentId), version.sha256);
    }
    if (!verifiedFile(index.verified, root, path, version)) continue;
    const assignment = versioned ? ticket.assignments[assignments.get(assignmentId)] : null;
    const artifact = { ...parsed, title: artifactTitle(item.title, parsed.name), size: version?.size ?? null,
      url, downloadUrl: url + '?download=1' };
    yield { artifact, assignment };
  }
}
