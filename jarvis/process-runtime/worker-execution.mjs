import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, statSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { scopeOf } from '@deepseek-ai/dsh-scope';

const within = (root, path) => { const part = relative(root, path); return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)); };

// Only a host which performed the mount can confer access. In particular the
// JSON file in a Worker-writable directory is never a source of authority.
const tickets = new Map();
export const leaseFile = '.sj-workspace-lease.json';

// The call event retains the user's spelling. Remember the canonical
// filename actually passed to the tool as well, including failed writes.
// Keep it private to this live agent. Nothing is added to model results.
const fileTargets = new WeakMap();
const shellTargets = new WeakMap();

const transformTools = new Set([
  'resize', 'crop', 'image_resize', 'resize_image', 'crop_image', 'convert_image', 'transform_image',
  'vectorize_image', 'compress_image', 'watermark_image', 'transcode_media', 'transform_document',
]);

// Launch and replay must use the same operand names, including older tool schemas.
export function structuredConversion(name, args) {
  if (!transformTools.has(name)) return;
  const inputs = ['input_path', 'inputPath', 'input', 'source', 'source_path', 'image_path'].filter(key => args[key] != null);
  const outputs = ['output_path', 'outputPath', 'output_file', 'output', 'destination', 'destination_path',
    'dest', 'target_path'].filter(key => args[key] != null);
  if (inputs.length !== 1 || outputs.length !== 1) return { ambiguous: true };
  return { inputKey: inputs[0], outputKey: outputs[0], input: args[inputs[0]], output: args[outputs[0]] };
}

function identityOf(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}

function directoryIdentity(directory) {
  try {
    const path = realpathSync.native(directory);
    const stat = lstatSync(path, { bigint: true });
    if (stat.isDirectory()) return Object.freeze({ path, ...identityOf(stat) });
  } catch { return; }
}

// Each pass shares the inspection limits across all named operands. The
// directory scan and read-only tools never spend this budget on file data.
function fileBudget() {
  return { bytes: 64 * 1024 * 1024, deadline: performance.now() + 2000 };
}

const fileFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const missingFile = Object.freeze({ exists: false });

function fileIdentity(path, stat, budget) {
  const file = { exists: true };
  for (const key of fileFields) file[key] = String(stat[key]);
  if (!budget) return Object.freeze(file);
  // A command token is only a hint. Never read through a link, a mounted
  // alias, a hard link or a descriptor that changed since the initial stat.
  if (stat.nlink !== 1n || stat.size > budget.bytes || performance.now() > budget.deadline ||
      relative(path, realpathSync.native(path)) !== '') return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const matches = current => current.isFile() && current.nlink === 1n &&
      fileFields.every(key => current[key] === stat[key]);
    if (!matches(fstatSync(fd, { bigint: true }))) return;
    const size = Number(stat.size), hash = createHash('sha256');
    budget.bytes -= size;
    const buffer = budget.buffer ??= Buffer.allocUnsafe(65536);
    for (let offset = 0; offset < size;) {
      if (performance.now() > budget.deadline) return;
      const count = readSync(fd, buffer, 0, Math.min(size - offset, buffer.length), offset);
      if (!count) return;
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    if (!matches(fstatSync(fd, { bigint: true })) || !matches(lstatSync(path, { bigint: true })) ||
        performance.now() > budget.deadline) return;
    return Object.freeze({ ...file, sha256: hash.digest('hex') });
  } finally { closeSync(fd); }
}

function pathIdentity(path, budget) {
  try {
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!entry) return Object.freeze({ path, missingAtLaunch: true });
    const link = entry.isSymbolicLink();
    const target = link ? statSync(path, { bigint: true }) : entry;
    const file = !link && target.isFile() ? fileIdentity(path, target, budget) : undefined;
    return Object.freeze({ path, link, ...identityOf(entry), directory: target.isDirectory(),
      targetDev: String(target.dev), targetIno: String(target.ino), targetBirthtimeNs: String(target.birthtimeNs),
      ...(file && { file }) });
  } catch { return Object.freeze({ path, unsafe: true }); }
}

export function sameWorkerEntry(prior, current = pathIdentity(prior.path)) {
  if (prior.unsafe || current.unsafe) return false;
  if (prior.missingAtLaunch && !prior.createdDuringCall) return !!current.missingAtLaunch;
  if (prior.file && (!current.file || fileFields.some(key => prior.file[key] !== current.file[key]) ||
      current.file.sha256 && prior.file.sha256 && current.file.sha256 !== prior.file.sha256)) return false;
  return prior.link === current.link && prior.dev === current.dev && prior.ino === current.ino &&
    prior.birthtimeNs === current.birthtimeNs && prior.targetDev === current.targetDev &&
    prior.targetIno === current.targetIno && prior.targetBirthtimeNs === current.targetBirthtimeNs;
}

// Existing directories must survive the invocation. Only a missing suffix
// can be created, and a newly introduced link cannot establish its identity.
function settledIdentity(before, budget) {
  if (before.unsafe) return before;
  const after = pathIdentity(before.path, budget);
  const created = before.missingAtLaunch && !after.missingAtLaunch && !after.unsafe && !after.link;
  if (!created && (before.directory || before.link || before.missingAtLaunch) && !sameWorkerEntry(before, after))
    return Object.freeze({ ...before, unsafe: true });
  const entry = created ? { ...after, missingAtLaunch: true, createdDuringCall: true } : after;
  if (!budget || after.directory) return Object.freeze(entry);
  const beforeFile = before.missingAtLaunch ? missingFile : before.file;
  const afterFile = after.missingAtLaunch ? missingFile : after.file;
  const produced = !!afterFile?.sha256 && (beforeFile === missingFile || !!beforeFile?.sha256 &&
    fileFields.some(key => beforeFile[key] !== afterFile[key]) &&
    (beforeFile.sha256 !== afterFile.sha256 || beforeFile.mtimeNs !== afterFile.mtimeNs));
  return Object.freeze({ ...entry, beforeFile, afterFile, produced });
}

function directoryChain(workspace, ...directories) {
  const paths = new Set();
  for (const directory of directories) {
    for (let cur = directory; ; cur = dirname(cur)) {
      paths.add(cur);
      if (cur === workspace || cur === dirname(cur)) break;
    }
  }
  return Object.freeze([...paths].reverse().map(path => pathIdentity(path)));
}

function settlement(value) {
  const hashes = [value, value?.meta, value?.data].flatMap(row =>
    [row?.outputHash, row?.outputSha256, row?.sha256].filter(hash => hash !== undefined));
  return { finishedAt: Date.now(), outputDigests: Object.freeze(hashes) };
}

const shellEntryLimit = 4096, prefixLimit = 256, depthLimit = 16;

// These are lookup hints only. Never expand a shell expression or inspect
// an arbitrary absolute path outside the authorized working directory.
function* namedShellPrefixes(workdir, { command, workdir: requested }) {
  const prefix = workdir.replaceAll('\\', '/').replace(/\/?$/, '/');
  function* children(value) {
    if (!value || value.includes('\0')) return;
    const raw = value.replaceAll('\\', '/');
    // A shell can follow the first link before processing a later "..".
    const literal = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const local = relative(workdir, resolve(workdir, raw));
    for (const spelling of [literal, local.split(sep).join('/')]) {
      if (isAbsolute(spelling)) continue;
      const chain = [];
      for (const part of spelling.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..' || chain.length >= depthLimit) break;
        chain.push(part);
        yield chain.join('/');
      }
    }
  }
  yield* children(requested);
  if (typeof command !== 'string') return;
  const tokens = /(?:'[^']*'|"[^"]*"|[^\s"'=;&|><(),{}])+/g;
  for (const [token] of command.matchAll(tokens)) {
    yield* children(token.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
  }
}

// Pin explicit operands before scanning, so a large directory cannot crowd
// out the identities required for this particular launch.
function shellDirectoryEntries(workdir, args) {
  const entries = new Map(), named = new Map(), prefixes = new Map();
  const budget = fileBudget();
  const result = entriesComplete => ({ entries, named, prefixes, entriesComplete });
  for (const name of namedShellPrefixes(workdir, args)) {
    if (prefixes.has(name)) continue;
    if (prefixes.size === prefixLimit) break;
    const path = resolve(workdir, name);
    if (path === workdir || !within(workdir, path)) continue;
    const row = pathIdentity(path, budget);
    prefixes.set(name, row);
    if (name.includes('/') || row.missingAtLaunch) continue;
    if (row.unsafe) { named.set(name, null); continue; }
    entries.set(name, Object.freeze({ link: row.link, dev: row.dev, ino: row.ino }));
    named.set(name, Object.freeze({ dev: row.targetDev, ino: row.targetIno }));
  }
  try {
    const directory = opendirSync(workdir);
    try {
      for (let count = 0; count < shellEntryLimit; count++) {
        const child = directory.readSync();
        if (!child) return result(true);
        if (entries.has(child.name)) continue;
        const stat = lstatSync(resolve(workdir, child.name), { bigint: true });
        entries.set(child.name, Object.freeze({
          link: stat.isSymbolicLink(), dev: String(stat.dev), ino: String(stat.ino),
        }));
      }
      return result(!directory.readSync());
    } finally { directory.closeSync(); }
  } catch {
    // An unreadable or changing directory cannot prove a missing entry.
    return result(false);
  }
}

function nearestExistingDirectoryIdentity(directory) {
  try {
    for (let cur = directory; ; cur = dirname(cur)) {
      const stat = lstatSync(cur, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isDirectory() || stat.isSymbolicLink()) return;
        const identity = directoryIdentity(cur);
        if (identity) return Object.freeze({ requestedDir: cur, ...identity });
        return;
      }
      if (cur === dirname(cur)) return;
    }
  } catch { return; }
}

// Only a missing suffix can legitimately appear during a write. Walk it
// from the pinned ancestor so an intermediate link is never followed.
export function workerParentState({ path, anchor }) {
  const directory = dirname(path);
  let cur = anchor?.requestedDir;
  if (!cur || !within(cur, directory)) return 'unsafe';
  try {
    if (cur === directory) return 'directory';
    for (const part of relative(cur, directory).split(sep)) {
      cur = resolve(cur, part);
      const stat = lstatSync(cur, { throwIfNoEntry: false });
      if (!stat) return 'missing';
      if (stat.isSymbolicLink() || !stat.isDirectory()) return 'unsafe';
    }
    return 'directory';
  } catch { return 'unsafe'; }
}

function rememberTarget(targets, execution, identity, target) {
  const { agent, callId } = execution ?? {};
  if (!agent || typeof agent !== 'object' || !callId || !identity.assignmentId || !identity.ticketId) return;
  let calls = targets.get(agent);
  if (!calls) targets.set(agent, calls = new Map());
  const { ticketId, assignmentId } = identity;
  const row = Object.freeze({ ticketId, assignmentId, ...target });
  calls.set(callId, row);
  return row;
}

function rememberFileTarget(execution, identity, name, requested, path, input) {
  const directory = dirname(path);
  const anchor = nearestExistingDirectoryIdentity(directory);
  const parent = anchor?.requestedDir === directory ? anchor : undefined;
  const ancestors = directoryChain(identity.workspace, dirname(resolve(identity.workspace, requested)), directory);
  const before = name === 'read' || name === 'read_image' ? undefined : pathIdentity(path, fileBudget());
  return rememberTarget(fileTargets, execution, identity, { name, requested, path, anchor, parent, ancestors, input,
    before, beforeFile: before?.missingAtLaunch ? missingFile : before?.file });
}

function finishFileTarget(execution, target, value) {
  if (!target) return;
  const calls = fileTargets.get(execution.agent);
  if (calls?.get(execution.callId) !== target) return;
  const result = settlement(value);
  const state = workerParentState(target);
  const postParent = state === 'directory' && directoryIdentity(dirname(target.path));
  const ancestors = Object.freeze(target.ancestors.map(entry => settledIdentity(entry)));
  const output = target.before ? settledIdentity(target.before, fileBudget()) : pathIdentity(target.path);
  // An unsafe suffix at settlement stays unsafe even if it disappears before reporting.
  if (postParent) result.postParent = postParent;
  else if (state !== 'missing') result.parentChanged = true;
  calls.set(execution.callId, Object.freeze({ ...target, ...result, ancestors,
    afterFile: output.afterFile, produced: output.produced, outputFile: output.file,
    outputUnsafe: !!(output.link || output.unsafe) }));
}

function finishShellTarget(execution, target, value) {
  if (!target) return;
  const calls = shellTargets.get(execution.agent);
  if (calls?.get(execution.callId) !== target) return;
  const result = settlement(value);
  const prefixes = new Map(), budget = fileBudget();
  for (const [name, entry] of target.prefixes) prefixes.set(name, settledIdentity(entry, budget));
  calls.set(execution.callId, Object.freeze({ ...target, ...result, prefixes,
    ancestors: Object.freeze(target.ancestors.map(entry => settledIdentity(entry))) }));
}

function boundTarget(targets, agent, ticketId, assignmentId, callId) {
  const row = targets.get(agent)?.get(callId);
  return row && row.ticketId === ticketId && row.assignmentId === assignmentId ? row : undefined;
}

export function workerFileTarget(agent, ticketId, assignmentId, callId) {
  return boundTarget(fileTargets, agent, ticketId, assignmentId, callId);
}

export function workerShellTarget(agent, ticketId, assignmentId, callId) {
  const target = boundTarget(shellTargets, agent, ticketId, assignmentId, callId);
  // Freezing the record alone would still let callers mutate the stored map.
  return target && Object.freeze({ ...target, entries: new Map(target.entries), named: new Map(target.named),
    prefixes: new Map(target.prefixes) });
}

export function registerTicketWorkspace({ ticketDir, instanceId, ticketId, assignmentId, leases, verify }) {
  if (tickets.has(ticketDir)) throw new Error('这个工单的工作目录仍在使用。');
  const binding = { instanceId, ticketId, assignmentId, leases, verify, pending: new Set() };
  tickets.set(ticketDir, binding);
  return async () => {
    if (tickets.get(ticketDir) === binding) tickets.delete(ticketDir);
    // A native file call can still hold a resolved absolute path. Do not lend
    // that directory to anyone else before the last such call has settled.
    await Promise.all(binding.pending);
  };
}

function workspaceAccess({ workspace, instanceId, ticketId, assignmentId }, requested, path, write) {
  const binding = tickets.get(workspace);
  const logical = resolve(workspace, requested);
  const mountName = relative(workspace, logical).split(sep)[0].toLowerCase();
  const manifest = resolve(workspace, leaseFile);
  if (write && [path, logical].some(file => within(manifest, file))) throw new Error('工单的工作目录记录只能由系统更新。');
  const managed = binding || lstatSync(manifest, { throwIfNoEntry: false });
  const mounted = managed && ['repo', 'repos'].includes(mountName);
  const lease = binding?.leases.find(item => within(item.slotPath, path));
  const denied = () => { throw new Error('工单的仓库已移除或使用权限已改变，请重新打开工单。'); };
  if (mounted && !lease && !(binding && !write && path === resolve(workspace, 'repos') && binding.leases.length > 1)) denied();
  if (!binding) return { check() {}, finish() {} };
  if (binding.instanceId !== instanceId || binding.ticketId !== ticketId || binding.assignmentId !== assignmentId) denied();
  if (lease && write && lease.repoAccessRole === 'read-verify') throw new Error('这个工单只能读取仓库文件。');
  const check = () => {
    if (tickets.get(workspace) !== binding || !binding.verify(lease)) denied();
  };
  check();
  const { promise, resolve: done } = Promise.withResolvers();
  binding.pending.add(promise);
  return { lease, fallback: binding.leases[0], check, finish() { binding.pending.delete(promise); done(); } };
}

export function workerShellAccess({ workspace, args, instanceId, ticketId, assignmentId }) {
  const requested = args?.workdir ?? '.';
  if (typeof requested !== 'string' || !requested.trim()) throw new Error('Invalid command working directory');
  if (!tickets.has(workspace) && lstatSync(resolve(workspace, leaseFile), { throwIfNoEntry: false }))
    throw new Error('工单已归还仓库，请在恢复工作后再运行命令。');
  const workdir = realpathSync.native(resolve(workspace, requested));
  const access = workspaceAccess({ workspace, instanceId, ticketId, assignmentId }, requested, workdir, false);
  if (!within(workspace, workdir) && !access.lease) {
    access.finish();
    throw new Error('Command working directory is outside this instance workspace');
  }
  try {
    const lease = access.lease ?? access.fallback;
    const permit = lease?.brokerPermit;
    if (permit && permit.expiresAt - Date.now() <= 60_000) permit.renew();
    const env = permit ? permit.environment(lease, access.lease) : lease?.shellEnv ?? {};
    return { workdir, env, check: access.check, finish: access.finish };
  } catch (error) {
    access.finish();
    throw error;
  }
}

/** Snapshot selected instruction bodies before a Worker turn; skills cannot add native tools. */
export async function loadWorkerSkills(scope, cwd, names) {
  const skills = [];
  for (const name of names) {
    const registry = typeof scope.get === 'function' ? scope.get('skills') : scope.skills;
    const skill = await registry?.get(name, { cwd, scope: scopeOf(scope), signal: AbortSignal.timeout(8000) });
    if (!skill?.invocation.modelInvocable) throw new Error(`Worker skill ${name} is unavailable`);
    skills.push({ name, content: skill.content, ...(skill.resourceBase?.kind === 'directory' ? { directory: await realpath(skill.resourceBase.path) } : {}) });
  }
  if (JSON.stringify(skills).length > 120000) throw new Error('Selected Worker skills exceed the instruction size limit');
  return skills;
}

async function filePath(workspace, requested, create) {
  if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0')) throw new Error('Invalid file tool path');
  let path = resolve(workspace, requested), tail = [];
  if (process.platform === 'win32' && path.slice(2).includes(':')) throw new Error('Alternate data stream paths are not allowed');
  while (true) {
    try { return resolve(await realpath(path), ...tail); }
    catch (error) {
      if (!create || error.code !== 'ENOENT' || dirname(path) === path) throw error;
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('File path points to a missing target');
      tail.unshift(basename(path)); path = dirname(path);
    }
  }
}

async function readablePath(workspace, requested, readRoots) {
  try { return await filePath(workspace, requested, false); }
  catch (original) {
    if (original.code !== 'ENOENT' || typeof requested !== 'string' || isAbsolute(requested)) throw original;
    // Existing organization inputs remain readable by name after tasks get their own output directories.
    for (const root of readRoots) {
      if (!within(root, resolve(root, requested))) continue;
      try {
        const path = await filePath(root, requested, false);
        if (!within(root, path)) throw new Error('Shared input path is outside the organization workspace');
        return path;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    throw original;
  }
}

function imagePathKey(parameters, args) {
  const keys = ['file_path', 'path'];
  const declared = [parameters, parameters?.properties].flatMap(fields =>
    fields && typeof fields === 'object' && !Array.isArray(fields) ? keys.filter(key => Object.hasOwn(fields, key))
      .map(key => ({ key, schema: fields[key] })) : []);
  const [field] = declared;
  if (declared.length !== 1 || !field.schema || typeof field.schema !== 'object' || field.schema.type !== 'string'
    || !args || typeof args !== 'object' || !Object.hasOwn(args, field.key) || keys.some(key => key !== field.key && Object.hasOwn(args, key)))
    throw new Error('read_image requires exactly one declared image path');
  return field.key;
}

function imageIdentity(path) {
  const state = lstatSync(path, { bigint: true });
  if (!state.isFile() || relative(path, realpathSync.native(path)) !== '') throw new Error('Image path changed or linked');
  return [state.dev, state.ino, state.size, state.ctimeNs, state.mtimeNs].join('/');
}

// Never pass a material directory to a content reader. Even another pull in this
// ticket may belong to a superseded assignment, or still be under construction.
async function* materialCandidates(path, check) {
  check();
  if (relative(path, realpathSync.native(path)) !== '') throw new Error('Material directory changed');
  for (const entry of await readdir(path, { withFileTypes: true })) {
    check();
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) yield* materialCandidates(child, check);
    else if (entry.isFile()) yield child;
  }
}

function materialGlob(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.startsWith('!') || pattern.includes('\0')
    || isAbsolute(pattern) || pattern.split(/[/\\]/).includes('..'))
    throw new Error('Use a single positive material file glob');
  // DSH includes hidden files. Node's matchesGlob has no dot option, so give
  // each component a common literal prefix for matching only. Keep ** recursive.
  const visible = pattern.split('/').map(part => part === '**' ? part : '_' + part).join('/');
  return candidate => matchesGlob(candidate, pattern)
    || matchesGlob(candidate.split(sep).map(part => '_' + part).join('/'), visible);
}

async function searchMaterials({ name, args, path, materialRoot, execution, definition, authorizeMaterial, check, launch }) {
  const directory = lstatSync(path).isDirectory();
  if (typeof args.pattern !== 'string' || !args.pattern.length || (name === 'glob' && !directory))
    throw new Error('Search registered material files with a pattern');
  const pattern = name === 'glob' ? args.pattern : args.include;
  const accepts = pattern === undefined ? undefined : materialGlob(pattern);
  // This is a traversal bound only. The live owner still checks every exact file.
  let start = path;
  const session = execution.agent?.id;
  if (session?.startsWith('worker-')) {
    const ticketRoot = resolve(materialRoot, createHash('sha256').update(session.slice(7)).digest('hex'));
    if (path === materialRoot) start = ticketRoot;
    else if (!within(ticketRoot, path)) throw new Error('Material belongs to a different ticket');
  }
  const paths = [], matches = [];
  for await (const file of directory ? materialCandidates(start, check) : [path]) {
    const local = relative(path, file) || basename(file);
    // The hidden storage directory is not part of the original artifact name.
    const parts = local.split(sep), slot = parts.indexOf('.handoff');
    const logical = slot < 0 ? local : parts.slice(slot + 2).join(sep);
    if (accepts && !accepts(pattern.includes('/') ? logical : basename(file)) && !accepts(local)) continue;
    const state = lstatSync(file, { bigint: true });
    if (!state.isFile() || state.nlink !== 1n || relative(file, realpathSync.native(file)) !== '') continue;
    const before = imageIdentity(file);
    try { await authorizeMaterial(file); }
    catch (error) {
      check();
      // Expected for staged files and other assignments. A revoked grant or
      // unavailable owner must not be misreported as an empty search result.
      if (!directory || !String(error?.message).includes('Material not found or not authorized for this Worker')) throw error;
      continue;
    }
    check();
    if (imageIdentity(file) !== before) throw new Error('Material changed during search');
    if (name === 'glob') paths.push({ file, mtime: state.mtimeNs });
    else {
      // Use the original ripgrep tool, including its regex dialect, output format and cancellation.
      const result = await launch(() => {
        if (imageIdentity(file) !== before) throw new Error('Material changed during search');
        return definition.execute({ ...args, path: file }, execution);
      });
      check();
      if (imageIdentity(file) !== before) throw new Error('Material changed during search');
      for (const match of result.matches) if (match.path === file) matches.push(match);
    }
  }
  check();
  paths.sort((a, b) => Number(b.mtime - a.mtime));
  return name === 'glob' ? { root: path, paths: paths.map(item => item.file) } : { matches };
}

/** Adapt supported native calls without exposing host-wide tools or detached background execution. */
export async function executeWorkerTool(input) {
  const { operationGate, authorizeOperation, sessionId, ticketId, assignmentId, execution, name, check } = input;
  if (!operationGate) return runWorkerTool(input, start => start());
  const open = () => operationGate.open({ sessionId, ticketId, assignmentId, tool: name, signal: execution.signal });
  // Pin revisions before the first await. Never reopen a stale invocation under a fresh epoch.
  const permit = open();
  const accept = async current => {
    if (!current?.id || typeof authorizeOperation !== 'function') throw new Error('Missing Worker operation authorization');
    current.accept(await authorizeOperation(current.id));
  };
  try {
    await accept(permit);
    const current = () => {
      execution.signal?.throwIfAborted();
      check();
      if (permit.check(true) === false) throw new Error('Worker operation is obsolete');
    };
    let started = false;
    const launch = async start => {
      current();
      // A directory search can launch ripgrep once for each authorized file.
      const next = started ? open() : permit;
      started = true;
      try {
        if (next !== permit) await accept(next);
        return await next.lock(() => { current(); return start(); });
      } finally { if (next !== permit) next?.finish(); }
    };
    const value = await runWorkerTool({ ...input, check: current }, launch);
    current();
    return value;
  } finally { permit?.finish(); }
}

async function runWorkerTool({ scope, definition, name, args, execution, workspace, instanceId, ticketId, assignmentId, skills = [], readRoots = [], check, authorizeImage, materialRoot, authorizeMaterial, startShell, maxTimeoutMs = 30000, defaultTimeoutMs = 30000 }, launch) {
  const identity = { workspace, instanceId, ticketId, assignmentId };
  if (['bash', 'pwsh'].includes(name)) {
    if (args.run_in_background) throw new Error('Detached commands are not supported in a Worker turn');
    const { workdir, check: verify, finish } = workerShellAccess({ ...identity, args });
    try {
      check();
      verify();
      const limitMs = Number.isInteger(maxTimeoutMs) && maxTimeoutMs > 0 ? maxTimeoutMs : 30000;
      const fallbackMs = Math.min(Number.isInteger(defaultTimeoutMs) && defaultTimeoutMs > 0 ? defaultTimeoutMs : 30000, limitMs);
      const checked = { ...args, workdir, timeoutMs: Math.min(Math.max(Number(args.timeoutMs) || fallbackMs, 1), limitMs), run_in_background: false };
      let attempt, value;
      try {
        value = await launch(async () => {
          verify();
          attempt = startShell?.(checked);
          const target = rememberTarget(shellTargets, execution, identity, {
            name, command: checked.command, path: workdir, ...directoryIdentity(workdir), ...shellDirectoryEntries(workdir, args),
            ancestors: directoryChain(workspace, resolve(workspace, args.workdir ?? '.'), workdir),
          });
          let result;
          try {
            result = await definition.execute(checked, execution);
            return result;
          }
          finally { finishShellTarget(execution, target, result); }
        });
      }
      catch (error) { attempt?.result(undefined, true); throw error; }
      attempt?.result(value);
      if (value?.kind === 'promoted' || value?.kind === 'background') {
        const jobs = typeof scope.get === 'function' ? scope.get('jobs') : scope.jobs;
        attempt?.stopRequested();
        jobs.kill(value.jobId, execution.agent.id, 'Worker foreground command timed out');
        const settled = await jobs.wait(value.jobId, 5000, execution.agent.id);
        attempt?.waitResult(settled);
        if (!['completed', 'failed', 'killed'].includes(settled?.status) || settled.producerReported === false)
          throw new Error('Command cancellation is pending; do not repeat the command');
        jobs.remove(value.jobId, execution.agent.id);
        throw new Error(`Command exceeded ${Math.round(checked.timeoutMs / 1000)} seconds; job registry reports ${settled.status}. Inspect its effects before retrying`);
      }
      verify();
      return value;
    } finally { finish(); }
  }
  if (['web_search', 'web_fetch'].includes(name)) { check(); return launch(() => definition.execute(args, execution)); }
  const transform = structuredConversion(name, args);
  if (transform?.ambiguous) throw new Error('A conversion requires one input and one output');
  const key = transform?.outputKey ?? (['read', 'write', 'edit'].includes(name) ? 'file_path'
    : name === 'read_image' ? imagePathKey(definition.parameters, args) : 'path');
  const readOnly = ['read', 'read_image', 'glob', 'grep'].includes(name);
  const requested = args?.[key] ?? (['glob', 'grep'].includes(name) ? '.' : undefined);
  const path = readOnly ? await readablePath(workspace, requested, readRoots)
    : await filePath(workspace, requested, name === 'write' || !!transform?.outputKey);
  // Immutable snapshots may live in another instance's state directory. MaterialFetch
  // authorizes the exact canonical name; the directory itself is never a read root.
  const snapshot = file => file.split(sep).some(part => part.toLowerCase() === 'task-artifact-versions');
  const direct = snapshot(path);
  const material = direct || materialRoot && within(materialRoot, path);
  if (snapshot(resolve(workspace, requested)) && !direct) throw new Error('Material path was redirected');
  if (materialRoot && within(materialRoot, resolve(workspace, requested)) && !material)
    throw new Error('Material path was redirected');
  if (material && (!authorizeMaterial || !readOnly
    || typeof requested !== 'string' || !isAbsolute(requested) || relative(resolve(requested), path) !== ''))
    throw new Error('Only a registered, exact material file can be read');
  const authorize = async file => {
    const result = await authorizeMaterial(file);
    if (result !== undefined && result !== true && result?.materialRead !== true) throw new Error('Material read was refused');
  };
  if (direct) {
    const state = lstatSync(path);
    if (!state.isFile() || state.nlink !== 1 || state.mode & 0o222 || name === 'glob')
      throw new Error('Only a registered immutable material file can be read');
  } else if (material && (name === 'glob' || name === 'grep')) {
    return launch(() => searchMaterials({ name, args, path, materialRoot, execution, definition, authorizeMaterial: authorize, check, launch }));
  }
  const access = workspaceAccess(identity, requested, path, !readOnly);
  const executeFile = async (operands = args) => {
    const target = rememberFileTarget(execution, identity, name, requested, path, transform && operands[transform.inputKey]);
    let value;
    try {
      value = await definition.execute({ ...operands, [key]: path }, execution);
      return value;
    }
    finally { finishFileTarget(execution, target, value); }
  };
  try {
    if (!material && !access.lease && !within(workspace, path) && !(readOnly && (readRoots.some(root => within(root, path)) || skills.some(skill => skill.directory && within(skill.directory, path))))) throw new Error('File tool path is outside this instance workspace or assigned task directory');
    if (name === 'read_image' || material) {
      const before = imageIdentity(path);
      // TaskFiles publishes read-only files. Keep both checks on legacy writable inputs.
      const fixed = material && (lstatSync(path).mode & 0o222) === 0;
      const confirm = async (after = false) => {
        if (material && (direct || !after || !fixed)) await authorize(path);
        if (name === 'read_image') await authorizeImage?.();
        check();
        access.check();
        if (imageIdentity(path) !== before) throw new Error('Image changed during authorized read');
      };
      await confirm();
      // The original tool enforces the routed model's image input capability and attachment limits.
      const value = await launch(() => {
        access.check();
        if (imageIdentity(path) !== before) throw new Error('Material changed before authorized read');
        return executeFile();
      });
      await confirm(true);
      return value;
    }
    if (transform?.outputKey) {
      const input = await readablePath(workspace, transform.input, readRoots);
      const logical = resolve(workspace, transform.input);
      const immutable = snapshot(input);
      const registered = immutable || materialRoot && within(materialRoot, input);
      if (snapshot(logical) && !immutable || materialRoot && within(materialRoot, logical) && !registered)
        throw new Error('Material path was redirected');
      const inputAccess = workspaceAccess(identity, transform.input, input, false);
      try {
        if (registered) {
          if (!authorizeMaterial || !isAbsolute(transform.input) || relative(resolve(transform.input), input) !== '')
            throw new Error('Only a registered, exact material file can be read');
          const stat = lstatSync(input);
          if (immutable && (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o222))
            throw new Error('Only a registered immutable material file can be read');
          await authorize(input);
        } else if (!within(workspace, input) && !inputAccess.lease && !readRoots.some(root => within(root, input))) {
          throw new Error('File tool path is outside this instance workspace or assigned task directory');
        }
        const before = imageIdentity(input);
        const confirm = () => {
          check();
          access.check();
          inputAccess.check();
          if (imageIdentity(input) !== before) throw new Error('Material changed during conversion');
        };
        const value = await launch(() => {
          confirm();
          return executeFile({ ...args, [transform.inputKey]: input });
        });
        if (registered) await authorize(input);
        confirm();
        return value;
      } finally { inputAccess.finish(); }
    }
    check();
    access.check();
    const value = await launch(() => {
      access.check();
      if (name === 'read' || name === 'write' || name === 'edit') return executeFile();
      return definition.execute({ ...args, [key]: path }, execution);
    });
    access.check();
    return value;
  } finally { access.finish(); }
}
