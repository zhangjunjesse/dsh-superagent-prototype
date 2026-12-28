import { realpathSync, lstatSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { scopeOf } from '@deepseek-ai/dsh-scope';

const within = (root, path) => { const part = relative(root, path); return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)); };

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

async function searchMaterials({ name, args, path, materialRoot, execution, definition, authorizeMaterial, check }) {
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
      const result = await definition.execute({ ...args, path: file }, execution);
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
export async function executeWorkerTool({ scope, definition, name, args, execution, workspace, skills, readRoots = [], check, authorizeImage, materialRoot, authorizeMaterial, startShell, maxTimeoutMs = 30000, defaultTimeoutMs = 30000 }) {
  if (['bash', 'pwsh'].includes(name)) {
    if (args.run_in_background) throw new Error('Detached commands are not supported in a Worker turn');
    const workdir = await filePath(workspace, args.workdir ?? '.', false);
    if (!within(workspace, workdir)) throw new Error('Command working directory is outside this instance workspace');
    check();
    const limitMs = Number.isInteger(maxTimeoutMs) && maxTimeoutMs > 0 ? maxTimeoutMs : 30000;
    const fallbackMs = Math.min(Number.isInteger(defaultTimeoutMs) && defaultTimeoutMs > 0 ? defaultTimeoutMs : 30000, limitMs);
    const checked = { ...args, workdir, timeoutMs: Math.min(Math.max(Number(args.timeoutMs) || fallbackMs, 1), limitMs), run_in_background: false };
    const attempt = startShell?.(checked);
    let value;
    try { value = await definition.execute(checked, execution); }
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
    return value;
  }
  if (['web_search', 'web_fetch'].includes(name)) { check(); return definition.execute(args, execution); }
  const key = ['read', 'write', 'edit'].includes(name) ? 'file_path' : name === 'read_image' ? imagePathKey(definition.parameters, args) : 'path';
  const readOnly = ['read', 'read_image', 'glob', 'grep'].includes(name);
  const requested = args?.[key] ?? (['glob', 'grep'].includes(name) ? '.' : undefined);
  const path = readOnly ? await readablePath(workspace, requested, readRoots) : await filePath(workspace, requested, name === 'write');
  const material = materialRoot && within(materialRoot, path);
  if (materialRoot && within(materialRoot, resolve(workspace, requested)) && !material)
    throw new Error('Material path was redirected');
  if (material && (!authorizeMaterial || !readOnly
    || typeof requested !== 'string' || !isAbsolute(requested) || relative(resolve(requested), path) !== ''))
    throw new Error('Only a registered, exact material file can be read');
  if (material && (name === 'glob' || name === 'grep'))
    return searchMaterials({ name, args, path, materialRoot, execution, definition, authorizeMaterial, check });
  if (!material && !within(workspace, path) && !(readOnly && (readRoots.some(root => within(root, path)) || skills.some(skill => skill.directory && within(skill.directory, path))))) throw new Error('File tool path is outside this instance workspace or assigned task directory');
  if (name === 'read_image' || material) {
    const before = imageIdentity(path);
    // TaskFiles publishes read-only files. Keep both checks on legacy writable inputs.
    const fixed = material && (lstatSync(path).mode & 0o222) === 0;
    const confirm = async (after = false) => {
      if (material && (!after || !fixed)) await authorizeMaterial(path);
      if (name === 'read_image') await authorizeImage?.();
      check();
      if (imageIdentity(path) !== before) throw new Error('Image changed during authorized read');
    };
    await confirm();
    // The original tool enforces the routed model's image input capability and attachment limits.
    const value = await definition.execute({ ...args, [key]: path }, execution);
    await confirm(true);
    return value;
  }
  check();
  return definition.execute({ ...args, [key]: path }, execution);
}
