import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WORKSPACE_MARKER = '.jarvis-workspace-root';

// The native DSH discovery walk stops at the nearest marker, including a nested
// repository's own .git. Never truncate an existing file or follow a marker link.
export function ensureWorkspaceBoundary(workspace) {
  const marker = join(workspace, WORKSPACE_MARKER);
  let info = lstatSync(marker, { throwIfNoEntry: false });
  if (!info) {
    try { writeFileSync(marker, '', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    info = lstatSync(marker);
  }
  if (!info.isFile()) throw new Error(`Invalid workspace boundary: ${marker}`);
}

function contains(root, target) {
  const path = relative(root, target);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

// Original executor settings and adopted tickets can place a Worker outside
// the managed tree. Only the verified ticket cwd belongs to that Worker there.
export function workerBoundary(workspace, cwd) {
  if (relative(cwd, realpathSync.native(cwd))) throw new Error('Worker directory changed');
  const root = contains(workspace, cwd) ? workspace : cwd;
  if (root === workspace || !existsSync(join(root, '.git'))) ensureWorkspaceBoundary(root);
  return root;
}

// Native markers cap discovery. Before admitting a new instruction frame,
// also reject project files that physically resolve through a link outside it.
export async function checkInstructionPaths(root, cwd, source, claimed = false) {
  let project = cwd;
  while (project !== root && !existsSync(join(project, '.git')) && !existsSync(join(project, WORKSPACE_MARKER))) {
    const parent = dirname(project);
    if (parent === project) throw new Error('Worker instruction root is unavailable');
    project = parent;
  }
  if (source.baselineIdentity && relative(project, resolve(cwd, JSON.parse(source.baselineIdentity).projectRoot))) {
    return false;
  }
  for (const change of source.changes ?? []) {
    if (change.action === 'remove' || /^(user-global|agents-global)\0/.test(change.scope)) continue;
    const file = resolve(project, change.path);
    try {
      if (!contains(project, file) || !contains(project, realpathSync.native(file))) return false;
      // Dynamic updates queued by an older preset have no project identity.
      // Recheck the native source digest only on replay, bounded by DSH's source cap.
      if (claimed && !source.baselineIdentity) {
        if (!statSync(file).isFile()) return false;
        const hash = createHash('sha1');
        let size = 0;
        for await (const chunk of createReadStream(file)) {
          size += chunk.length;
          if (size > 1048576) return false;
          hash.update(chunk);
        }
        if (hash.digest('hex') !== change.digest) return false;
      }
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  }
  return true;
}
