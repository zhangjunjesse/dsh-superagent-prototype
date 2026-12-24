import { realpathSync, lstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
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
  if (material && (!authorizeMaterial || !['read', 'read_image'].includes(name)
    || typeof requested !== 'string' || !isAbsolute(requested) || relative(resolve(requested), path) !== ''))
    throw new Error('Only a registered, exact material file can be read');
  if (!material && !within(workspace, path) && !(readOnly && (readRoots.some(root => within(root, path)) || skills.some(skill => skill.directory && within(skill.directory, path))))) throw new Error('File tool path is outside this instance workspace or assigned task directory');
  if (name === 'read_image' || material) {
    const before = imageIdentity(path);
    const confirm = async () => {
      if (material) await authorizeMaterial(path);
      if (name === 'read_image') await authorizeImage?.();
      check();
      if (imageIdentity(path) !== before) throw new Error('Image changed during authorized read');
    };
    await confirm();
    // The original tool enforces the routed model's image input capability and attachment limits.
    const value = await definition.execute({ ...args, [key]: path }, execution);
    await confirm();
    return value;
  }
  check();
  return definition.execute({ ...args, [key]: path }, execution);
}
