/** Real DSH capabilities for the original Superagent application running in one independent business process. */
import { existsSync, realpathSync, lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope';
import * as original from '../../lib/process-runtime.js';
import { workerBoundary, checkInstructionPaths } from './workspace-boundary.mjs';
import { shellRecovery, nativeShellJournal, workerProcesses, workerShellEnvironment } from './shell-recovery.mjs';
import { NativeWire } from './native-wire.mjs';
import { workerQueueDenied } from './native-transport.mjs';
import { NativeJournal, nativeHash } from './native-journal.mjs';
import { executeWithCredentials } from './credential-execution.mjs';
import { decodeEnvironment, scopedSubprocessEnvironment } from './native-environment.mjs';
import { executeWorkerTool, workerShellAccess } from './worker-execution.mjs';
import { readOriginalAdoption } from './original-adoption.mjs';

const deliveries = new WeakMap();
const promptWorkspaces = new WeakMap();
const workspaceChanged = '仓库或权限已变化，请重新核对本次改动。';
const runbookDenied = '项目、仓库或发布权限已经变化，请重新核对操作手册。';
const routerActivityIntervalMs = 5_000;

const staticReviewDenied = '质量审核部仅执行只读静态差异审查，禁止克隆仓库、构建或运行测试套件与浏览器；需动态验证的场景请写入 verification/quality.json 的 dynamicCases 交由独立测试部执行。';
const reviewShellLead = String.raw`(?:^|[;\n|&(\`])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|\S*)\s+|(?:env|exec|nohup|command)\s+|timeout\s+(?:-\S+\s+)*\S+\s+)*)`;
const reviewExePrefix = String.raw`(?:['"]?(?:[^\s"';|&()]*[/\\])?)`;
const forbiddenStaticReviewShell = new RegExp(
  `${reviewShellLead}(?:` +
    `${reviewExePrefix}(?:pnpm|npm|npx|yarn|vitest|jest|mocha|playwright|puppeteer|chromium|google-chrome|chrome|tsx|ts-node|bun|deno|vite|tsc)(?:\\.cmd|\\.exe)?['"]?(?=\\s|$|[;|&)\`])` +
    `|${reviewExePrefix}node(?:\\.exe)?['"]?\\s+(?:(?:--?(?!(?:test|e|eval|p|print)\\b)[A-Za-z0-9_-]+(?:=\\S+)?\\s+)*(?:--?test\\b|--?eval\\b|--?print\\b|-[ep]\\b)|[^\\n;|&]*\\.(?:m?js|cjs|ts)\\b)` +
    `|(?:Start-Process|saps|start)\\s+[^\\n;|&]*\\b(?:node|pnpm|npm|npx|vitest|jest|mocha|playwright|chrome|chromium|tsx|ts-node|bun|deno|vite|tsc)\\b` +
    `|${reviewExePrefix}git(?:\\.exe)?['"]?(?:\\s+-(?:[Cc](?=\\s)\\s+\\S+|(?![Cc]\\s)[^\\s;|&]+))*(?=\\s)\\s+(?:clone|archive|worktree)\\b` +
    `|['"]?[^\\n;|&]*\\.app[/\\\\]Contents[/\\\\]MacOS[/\\\\][^\\n;|&]*(?:Chrome|Chromium)[^"'\\s]*(?:['"]|(?=\\s|$|[;|&)\`]))` +
  `)`,
  'i',
);

/** Enforce static-diff-only boundary at the tool-execution guard for quality reviewers. */
export function staticReviewShellGuard(command) {
  if (typeof command !== 'string') return;
  const normalized = command.replace(/\\\r?\n/g, ' ');
  if (forbiddenStaticReviewShell.test(normalized)) return staticReviewDenied;
}

// The manager owns the live registry and mount fences. A context may host
// multiple managers, and a restarted business process replaces its NativeHost.
export function registerPromptWorkspace(manager) {
  if (!manager?.ctx) return () => {};
  const owners = promptWorkspaces.get(manager.ctx) ?? new Set();
  promptWorkspaces.set(manager.ctx, owners);
  owners.add(manager);
  return () => owners.delete(manager);
}

/** Pin the workspace runtime, store and allocators before the request first yields. */
function capturePromptOwner(host) {
  const instanceId = host?.config?.instanceId;
  const manager = host?.ctx && instanceId
    ? [...(promptWorkspaces.get(host.ctx) ?? [])].find(owner =>
        owner.instances.get(instanceId)?.native === host && !owner.closing)
    : undefined;
  const runtime = manager?.workspaceRuntime, allocator = manager?.workspaceAllocator;
  return { manager: manager ?? null, runtime, hub: runtime?.workspaceHub ?? allocator?.store,
    allocator, hostAllocator: host?.workspaceAllocator };
}

// Only the host's active link pins and original grants identify repositories.
// A writable local slot, a branch name or a skill never proves remote access.
async function promptWorkspace(host, input, workRef, signal, entryOwner, preparedResult) {
  const { ticketId, ticketDir } = input;
  const { instanceId } = host.config;
  const { manager, runtime: entryRuntime, hub: entryHub, allocator: entryAllocator, hostAllocator } =
    entryOwner ?? capturePromptOwner(host);
  const rejectChange = () => {
    if (workRef) throw new Error(workspaceChanged);
    return { workspace: { repoScopes: [] }, verify: () => { throw new Error(runbookDenied); } };
  };
  if (!manager) {
    if (entryOwner && capturePromptOwner(host).manager !== null) return rejectChange();
    return { workspace: {} };
  }
  // Only checkout preparation may open the original runtime's hub and allocator.
  const lazyHub = !!workRef && entryHub === undefined && manager.workspaceRuntime === entryRuntime &&
    !!entryRuntime?.workspaceHub;
  const hub = lazyHub ? entryRuntime.workspaceHub : entryHub;
  const lazyInit = !!workRef && entryAllocator === undefined &&
    typeof hostAllocator?.isMountedWorkspaceActive !== 'function' &&
    typeof manager.workspaceAllocator?.isMountedWorkspaceActive === 'function' &&
    !!manager.workspaceRuntime?.workspaceHub &&
    manager.workspaceAllocator.store === manager.workspaceRuntime.workspaceHub;
  const allocator = lazyInit ? manager.workspaceAllocator : entryAllocator;
  // A standalone host can own the checkout directly. A manager proxy cannot
  // vouch for a different allocator's result, even on the same hub.
  const owner = typeof allocator?.isMountedWorkspaceActive === 'function' ? allocator : hostAllocator;
  const preparedInput = workRef && (lazyInit || preparedResult !== undefined)
    ? { ...input, instanceId, workRef } : undefined;
  const detached = () => !promptWorkspaces.get(host.ctx)?.has(manager);
  // A detached manager can register again behind its successor.
  const managerChanged = () => manager.closing || manager.instances.get(instanceId)?.native !== host ||
    manager.topologyTransitions?.has(instanceId) || capturePromptOwner(host).manager !== manager;
  const allocatorChanged = () => manager.workspaceAllocator !== allocator || host.workspaceAllocator !== hostAllocator;
  const ownerChanged = () => detached() || managerChanged() || allocatorChanged() ||
    manager.workspaceRuntime !== entryRuntime || (manager.workspaceRuntime?.workspaceHub ?? allocator?.store) !== hub ||
    (preparedInput && (typeof owner?.ownsPreparedWorkspace !== 'function' ||
      !owner.ownsPreparedWorkspace(preparedResult, preparedInput)));
  if (ownerChanged()) return rejectChange();
  if (!hub?.db || !ticketId || !ticketDir) return { workspace: {}, verify: () => {
    if (ownerChanged()) throw new Error(workRef ? workspaceChanged : runbookDenied);
  } };
  const { restrictRemoteGrant } = await import('../workspace-hub/shared-task-store.mjs');
  if (ownerChanged()) return rejectChange();
  const read = () => {
    signal?.throwIfAborted();
    host.active();
    if (managerChanged()) throw new Error(workRef ? '组织已变化，请重新核对项目。' : runbookDenied);
    const registry = hub.repositories?.registryFor(instanceId) ?? manager.workspaceRuntime?.repoRegistry ?? hub.repoRegistry ??
      manager.workspaceAllocator?.broker?.registry;
    if (!registry) return [];
    const tree = [...manager.instances.values()].map(({ config }) => ({ id: config.instanceId, parent: config.allowedParents[0] }));
    const permitted = registry.resolveEffectiveOrgRepos(instanceId, tree);
    // An inherited Git account caps remote actions. Local edits depend on the
    // active checkout and the current policy of the entire organization chain.
    const tools = manager.instances.get(instanceId).config.workerTools;
    const canEdit = Array.isArray(tools) && tools.some(tool => tool === 'write' || tool === 'edit');
    const localRegistry = hub.repoRegistry ?? manager.workspaceRuntime?.repoRegistry ?? registry;
    const localRepos = localRegistry === registry ? permitted : localRegistry.resolveEffectiveOrgRepos(instanceId, tree);
    const pins = hub.db.prepare(`SELECT DISTINCT s.projectKey,s.leaseId,s.fence,s.slotPath,s.workRef,s.role,s.initialSha,
      b.birthRepoGrant,b.remoteGrant,g.userOriginGrant,g.remoteGrant AS originalGrant
      FROM ticket_workspaces w JOIN ticket_slot_links l USING(mountId)
      JOIN slot_leases s ON s.slotId=l.slotId AND s.leaseId=l.leaseId AND s.fence=l.fence AND s.workRef=w.workRef
      LEFT JOIN ticket_birth_grants b ON b.instanceId=w.instanceId AND b.ticketId=w.ticketId AND b.workRef=w.workRef AND b.repoId=s.projectKey
      LEFT JOIN work_repo_grants g ON g.workRef=w.workRef AND g.repoId=b.repoId
      WHERE w.instanceId=? AND w.ticketId=? AND w.ticketDir=? AND w.ownerPid=? AND w.ownerStartedAt=?
      ORDER BY s.projectKey`).all(instanceId, ticketId, ticketDir, process.pid, Math.trunc(performance.timeOrigin));
    const selected = [];
    for (const pin of pins) {
      const repo = permitted.find(item => item.repoId === pin.projectKey);
      // Never turn a partial match on a multi-repository task into a unique binding.
      if (!repo || !pin.birthRepoGrant || !pin.userOriginGrant || workRef && pin.workRef !== workRef || !hub.isSlotActive(pin)) return [];
      const grant = restrictRemoteGrant(repo, pin.role, pin.birthRepoGrant, pin.userOriginGrant,
        pin.originalGrant ? JSON.parse(pin.originalGrant) : 'read-verify',
        pin.remoteGrant ? JSON.parse(pin.remoteGrant) : 'read-verify');
      const local = localRepos.find(item => item.repoId === pin.projectKey && item.projectId === repo.projectId);
      const writable = canEdit && pin.role === 'branch-write' && local?.writePolicy !== 'readonly-link' &&
        ['branch-write', 'release-merge'].includes(local?.repoAccessRole);
      const repoRole = grant.role === 'release-merge' && grant.allowedActions.some(a => a === 'gh_pr_merge' || a === 'prod_deploy') ? 'release-merge'
        : writable ? 'branch-write' : 'read-verify';
      selected.push({ scope: { projectId: repo.projectId, repoId: repo.repoId, repoRole },
        leaseId: pin.leaseId, fence: pin.fence, headSha: pin.initialSha, workRef: pin.workRef });
    }
    return selected;
  };
  const mounted = read(), repoScopes = mounted.map(item => item.scope);
  // Several repositories can share project instructions. Keep every grant
  // separate and never choose one repository's revision for the whole set.
  const common = repoScopes[0]?.projectId;
  const workspace = common && repoScopes.every(scope => scope.projectId === common)
    ? { projectId: common, repoScopes } : { repoScopes };
  const mount = { ticketDir, instanceId, ticketId, assignmentId: input.assignmentId };
  const changed = () => ownerChanged() || nativeHash(read()) !== nativeHash(mounted);
  if (!workRef) {
    // Runbook selection has no caller-supplied work reference. The live
    // assignment must still own the work identified by all database links.
    const activeWorkRef = mounted.length && mounted.every(item => item.workRef === mounted[0].workRef)
      ? mounted[0].workRef : undefined;
    const invalid = () => changed() ||
      (mounted.length && typeof owner?.isMountedWorkspaceActive === 'function' &&
        (!input.assignmentId || !activeWorkRef || !owner.isMountedWorkspaceActive({ ...mount, workRef: activeWorkRef })));
    const verify = () => {
      if (invalid()) throw new Error(runbookDenied);
    };
    return { workspace: invalid() ? { repoScopes: [] } : workspace, verify };
  }
  // Revocation precedes removal of the database links. Check both the live
  // mount and the original lease fences and grants after each async read.
  const verify = () => {
    if (changed() || (!preparedInput && typeof owner?.isMountedWorkspaceActive === 'function' &&
        !owner.isMountedWorkspaceActive({ ...mount, workRef })))
      throw new Error(workspaceChanged);
  };
  const prepared = { workspace, verify };
  if (mounted.length !== 1) return prepared;
  const [{ scope: { projectId, repoId }, headSha }] = mounted;
  // A head can have multiple task bases. The manager owns the live pin;
  // only standalone hosts without that API can use request coordinates.
  const valid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
  let resolvedBaseSha;
  if (typeof allocator?.resolveMountedBaseSha === 'function') {
    resolvedBaseSha = await allocator.resolveMountedBaseSha({ ...mount, repoId, headSha });
    verify();
    if (resolvedBaseSha === null) return prepared;
  } else {
    const coords = typeof allocator?.mountedCoordinates === 'function'
      ? allocator.mountedCoordinates(mount)
      : Array.isArray(input.codeCoordinates) ? input.codeCoordinates : undefined;
    const repoCoord = coords?.find(c => c.repoId === repoId);
    if (repoCoord) {
      if (repoCoord.headSha && repoCoord.headSha !== headSha || !valid(repoCoord.baseSha)) return prepared;
      resolvedBaseSha = repoCoord.baseSha;
    }
  }
  const revisions = hub.listRevisions(workRef).filter(row => row.kind === 'git-tree' && row.repoKey === repoId &&
    row.headSha === headSha && row.sourceBinding?.projectId === projectId && row.sourceBinding.repoId === repoId);
  const revision = resolvedBaseSha === undefined
    ? revisions.at(-1)
    : revisions.findLast(row => (row.taskBaseSha ?? row.baseSha) === resolvedBaseSha);
  if (!revision) return prepared;
  // A later hand-off can describe just the last commit. Recompute the full
  // comparison in the host's bare repository, including both sides of renames.
  const baseSha = revision.taskBaseSha ?? revision.baseSha;
  if (!valid(headSha) || !valid(baseSha) || basename(repoId) !== repoId) return prepared;
  const { gitRun } = await import('../workspace-hub/bare-hub.mjs');
  const changedFiles = (await gitRun(join(hub.dataRoot, 'repos', repoId + '.git'),
    ['diff', '--name-only', '--no-renames', '-z', baseSha, headSha, '--'], { signal })).split('\0').filter(Boolean);
  verify();
  workspace.projectRevision = { kind: 'git-tree', sourceBinding: { projectId, repoId }, headSha,
    baseSha, taskBaseSha: baseSha, changedFiles, changedFileCount: changedFiles.length };
  return prepared;
}

// Always include a parent of each possible starting directory. Git only
// compares ceilings as it moves upward; a ceiling at cwd alone is ineffective.
export function workspaceGitEnvironment({ stateDir, workspace, workspacesRoot, dataRoot, cwd }, environment = {}) {
  const roots = [stateDir, stateDir && dirname(stateDir), workspacesRoot, workspace && dirname(workspace),
    cwd && dirname(cwd), dataRoot, dataRoot && dirname(dataRoot)].filter(Boolean);
  const ceilings = new Set(roots.map(root => realpathSync.native(root)));
  for (const path of (environment.GIT_CEILING_DIRECTORIES ?? process.env.GIT_CEILING_DIRECTORIES ?? '').split(delimiter)) {
    if (path) ceilings.add(path);
  }
  return { ...environment, GIT_CEILING_DIRECTORIES: [...ceilings].join(delimiter) };
}

// Skill directories can be created after the Agent starts. Pin the physical
// location of the existing prefix so a later link cannot move the boundary.
function physicalSkillRoot(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(physicalSkillRoot(dirname(path)), basename(path));
  }
}

// Each Agent gets its own provider. Adding organization paths to the common
// preset would advertise one team's skills in every other team's Session.
export function organizationSkillConfig({ workspace, skillDirectory, customSkillDirs = [], bundledSkillDir, includeRoleSkills = false }) {
  const roles = fileURLToPath(new URL('../../skills/sj-roles', import.meta.url));
  const directories = new Set();
  for (const base of [workspace, skillDirectory].filter(Boolean)) {
    for (const kind of ['.dsh', '.agents']) {
      const root = resolve(base, kind, 'skills');
      if (relative(physicalSkillRoot(root), join(physicalSkillRoot(resolve(base)), kind, 'skills')))
        throw new Error('组织技能目录不能通过链接指向其他位置。');
      directories.add(root);
    }
  }
  if (includeRoleSkills && existsSync(roles)) directories.add(roles);
  for (const path of [...customSkillDirs, bundledSkillDir, process.env.DSH_BUNDLED_SKILL_DIR]) if (path) directories.add(resolve(path));
  return { includeDefaultRoots: false, customSkillDirs: [...directories], watchFollowSymlinks: false,
    ...(process.platform === 'darwin' && { watchUsePolling: true, watchPollIntervalMs: 1000 }) };
}

export function organizationSkillProvider(scope, control, config, watch = true, reserved = new Set()) {
  const anchor = scope.get('profileContext')?.installAnchor ??
    (process.env.JARVIS_DSH_PACKAGE ? join(process.env.JARVIS_DSH_PACKAGE, 'package.json') : import.meta.url);
  const { FileSystemSkillProvider } = createRequire(anchor)('@deepseek-ai/dsh-skill-filesystem');
  const settings = organizationSkillConfig(config);
  const roots = settings.customSkillDirs.map(physicalSkillRoot);
  const contains = (root, path) => {
    const part = relative(root, path);
    return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
  };
  // DSH follows links during discovery and loading even when its watchers
  // don't. Check both the skill body and the resource directory it grants.
  function allowed(candidate, skill = candidate) {
    if (reserved.has(candidate.name) || reserved.has(skill.name)) return false;
    const paths = new Set([candidate.locator?.path, candidate.locator?.directory, skill.path, skill.resourceBase?.path]);
    try {
      const physical = [...paths].map(path => realpathSync.native(path));
      return roots.some(root => physical.every(path => contains(root, path)));
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return false;
      throw error;
    }
  }
  class OrganizationSkillProvider extends FileSystemSkillProvider {
    async list(options) {
      const result = await super.list(options);
      const candidates = (Array.isArray(result) ? result : result.candidates).filter(candidate => allowed(candidate));
      return Array.isArray(result) ? candidates : { ...result, candidates };
    }
    async get(candidate, options) {
      if (!allowed(candidate)) return;
      const skill = await super.get(candidate, options);
      if (skill && allowed(candidate, skill)) return skill;
    }
  }
  return new OrganizationSkillProvider(scope, control, { ...settings, providerName: 'superjarvis-organization', watch });
}

// DSH reports instruction changes for paths touched by read/write/edit. The
// ordinary workspace rule rejects *all* outgoing links, including repo/. For
// a verified mount, apply the same digest and link checks in its physical tree.
async function checkedInstructions(boundary, binding, instanceId, source, claimed) {
  const { cwd, assignmentId, policy: { ticketId } } = binding;
  if (await checkInstructionPaths(boundary, cwd, source, claimed)) return true;
  if (!ticketId || !source.changes?.length || !await checkInstructionPaths(boundary, cwd, { ...source, changes: [] })) return false;
  const project = source.baselineIdentity ? resolve(cwd, JSON.parse(source.baselineIdentity).projectRoot) : boundary;
  for (const change of source.changes) {
    if (await checkInstructionPaths(boundary, cwd, { ...source, changes: [change] }, claimed)) continue;
    const file = resolve(project, change.path);
    if (!['repo', 'repos'].includes(relative(cwd, file).split(sep)[0])) return false;
    let access;
    try {
      access = workerShellAccess({ workspace: cwd, instanceId, ticketId, assignmentId, args: { workdir: dirname(file) } });
      if (!access.env.SUPERJARVIS_SLOT_LEASE_ID || !await checkInstructionPaths(access.workdir, access.workdir,
        { changes: [{ ...change, path: basename(file) }] }, true)) return false;
      access.check();
    } catch { return false; }
    finally { access?.finish(); }
  }
  return true;
}
const nativeOwners = new WeakMap();
const lifecycleGuards = new WeakMap();
const { WORKER_PRESET, ROUTER_PRESET, SOURCE_SKILL_NAMESPACE: namespace } = original;
const skillPrefix = namespace + '-';
const preparedAssembly = Symbol(namespace + '-native-assembly');
const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const skillKey = name => name.startsWith(skillPrefix) ? name.slice(skillPrefix.length) : name;
// Translate only installed role identifiers. A workspace path remains a path,
// and cannot confer a built-in role by sharing the card's filename.
const roleAliases = new Map([
  ['sj-independent-test', 'sj-qa-verifier'], ['sj-quality-review', 'sj-quality-reviewer'],
  ['sj-development', 'sj-developer'], ['sj-ops', 'sj-release-ops'], ['sj-release', 'sj-release-ops'],
  ['sj-group-intake', 'sj-coordinator'], ['sj-rd-management', 'sj-coordinator'],
  ['sj-requirements', 'sj-requirements'],
]);
for (const name of roleAliases.values()) roleAliases.set(name, name);
export function canonicalWorkerSkill(name) {
  return typeof name === 'string' ? roleAliases.get(skillKey(name)) ?? name : name;
}
const skillAllowed = (policy, name) => !policy.reserved.has(name) || policy.skills.some(skill => skill.name === name);

/**
 * Select the session's saved cards and their packaged reference directories.
 * Neither an external name nor a workspace file can opt a different project
 * into a card. Pass the live runbook check only to the local caller.
 * @param {NativeHost | null} host Owner of the workspace for a project runbook.
 * @param {object} policy Original session policy.
 * @param {(verify: () => void) => void} [onVerify] Receives the synchronous check for the caller's return boundary.
 * @param {ReturnType<typeof capturePromptOwner>} [entryOwner] Workspace owner captured before requesting the policy.
 */
export async function sessionSkills(host, policy, onVerify, entryOwner) {
  const context = policy.skillContext;
  const requirements = policy.role === 'worker' && policy.selectedSkills?.some(name => canonicalWorkerSkill(name) === 'sj-requirements');
  const catalog = context || requirements ? original.loadVersionedSkills() : new Map();
  const selected = new Set();
  const role = canonicalWorkerSkill(context?.roleSkill);
  if (role && catalog.get(role)?.kind === 'role') selected.add(role);
  if (requirements) {
    if (catalog.get('sj-requirements')?.kind !== 'role') throw new Error('找不到需求分析手册，请检查安装文件。');
    selected.add('sj-requirements');
  }
  let verifyRunbook;
  if (context?.runbook) {
    const { workspace: { repoScopes }, verify } = await promptWorkspace(host, {
      ticketId: policy.ticketId, ticketDir: policy.cwd, assignmentId: policy.assignmentId,
    }, undefined, undefined, entryOwner);
    verify?.();
    const [scope] = repoScopes ?? [];
    if (!policy.assignmentId || policy.role !== 'worker' || context.repoRole !== 'release-merge' ||
        catalog.get(context.runbook)?.kind !== 'runbook' ||
        repoScopes?.length !== 1 || scope.repoRole !== 'release-merge' ||
        scope.projectId !== context.projectId || scope.repoId !== context.repoId)
      throw new Error(runbookDenied);
    verifyRunbook = verify;
    selected.add(context.runbook);
  }
  const seen = new Map();
  for (const skill of policy.skills) {
    const name = canonicalWorkerSkill(skillKey(skill.name)), card = catalog.get(name);
    if (card && !selected.has(name)) continue;
    if (seen.has(name)) continue;
    seen.set(name, card ? { ...skill, name, resourceDirectory: card.resourceDirectory } : skill);
  }
  for (const name of selected) {
    const { description, content, resourceDirectory } = catalog.get(name);
    if (!seen.has(name)) seen.set(name, { name, description, content, resourceDirectory });
  }
  const reserved = new Set();
  for (const name of [...catalog.keys(), ...seen.keys(), ...[...roleAliases.keys()].filter(key => catalog.has(canonicalWorkerSkill(key)))]) {
    reserved.add(name); reserved.add(skillPrefix + name);
  }
  const selectedSkills = [...new Set(policy.selectedSkills ?? [])].filter(name => !reserved.has(name)).sort();
  verifyRunbook?.();
  if (verifyRunbook && typeof onVerify === 'function') onVerify(verifyRunbook);
  return { skills: [...seen.values()].sort(byName), selectedSkills, reserved };
}

// Only the shell journal can produce a notice. Discard any stale or duplicated
// proposal in the inbox, then take the current state once at the real step.
function appendShellEvidence(binding, shell, messages, step) {
  if (binding.role !== 'worker' || !messages.length && step <= 1) return;
  const ids = new Set(messages.map(message => message.id));
  for (const message of shell.annotations(binding.id)) {
    if (ids.has(message.id)) continue;
    messages.push(message);
    ids.add(message.id);
  }
}
const ownerReasons = new Set(['review_required', 'cancelled', 'pending_messages', 'pending_delivery', 'pending_followup', 'pending_help']);
const dispatchDecisions = new Set(['accept', 'ignore', 'reopen', 'stop', 'unavailable']);

// The owner returns business values, including ordinary per-item refusals.
// DSH treats an error flag inside a returned object as ordinary data.
function successfulReceipt(value) {
  return value && typeof value === 'object' && !value.isError && !value.error && !Object.hasOwn(value, 'refused') &&
    value.ok !== false && value.success !== false && !value.failed && value.status !== 'failed';
}

// Pin the three scalar identities before any registration or IPC await.
function routerRequestMatcher({ routerRequestSeq, routerRequestId, routerNativeRequestId }) {
  return policy => policy.routerRequestSeq === routerRequestSeq && policy.routerRequestId === routerRequestId &&
    policy.routerNativeRequestId === routerNativeRequestId;
}

function terminalRouterReceipt(name, args, result) {
  if (!args || !successfulReceipt(result)) return false;
  switch (name) {
    case 'orchestrator_resolve_help':
      // Material policy can override the proposed action. An unavailable
      // source is itself a recorded decision with a failure explanation.
      return !!args.request_id && result.request_id === args.request_id &&
        ['source', 'delegate', 'escalate', 'unavailable'].includes(result.action);
    case 'orchestrator_route':
      // Items commit independently. A later refusal can even name the
      // earlier decision that already handled its trigger.
      return Array.isArray(args.decisions) && args.decisions.length > 0 && Array.isArray(result.results) &&
        result.results.some((row, i) => {
          const item = args.decisions[i];
          return successfulReceipt(row) && !!item?.trigger_id && row.trigger_id === item.trigger_id && row.kind === item.kind &&
            (item.kind === 'attach' ? !!item.ticket_id && row.ticket?.ticket_id === item.ticket_id : dispatchDecisions.has(row.decision));
        });
    case 'orchestrator_eval_decide':
      return !!args.trigger_id && dispatchDecisions.has(result.decision);
    case 'orchestrator_department_wait':
    case 'orchestrator_department_defer':
      return !!result.id && !!args.ticket_id && result.ticketId === args.ticket_id && !!args.assignment_id &&
        result.assignmentId === args.assignment_id;
    case 'orchestrator_department_resume':
      return !!args.ticket_id && result.id === args.ticket_id;
    case 'orchestrator_result_review':
      // Waiting for confirmation returns only a top-level ticket_id, before
      // resolve(). The owner can also redirect an acceptance to more work.
      return !!args.ticket_id && result.ticket?.ticket_id === args.ticket_id &&
        (args.decision?.kind === 'continue' || Boolean(result.dynamicReviewRequest) ||
          args.decision?.kind === 'accept' && result.reply_channel !== true);
    case 'orchestrator_reply':
      // Queuing records the result reply. The outbox owns any remaining delivery attempts.
      return args.purpose === 'result' && !!args.ticket_id && (result.status === 'sent' || result.status === 'pending');
    default:
      return false;
  }
}

// A result reply can also be sent for a ready ticket before a routing decision.
// Require the matching successful acceptance in this turn, never an older relay.
function acceptedReview(events, turn, ticketId) {
  const call = events.findLast(e => e.type === 'tool/call' && e.data.turn === turn && e.data.name === 'orchestrator_result_review');
  if (!call) return false;
  const receipt = events.findLast(e => e.type === 'tool/result' && e.data.turn === turn &&
    e.data.message.toolCallId === call.data.callId && e.sourceEventSeqs?.includes(call.seq));
  if (!receipt || receipt.data.error || receipt.data.message.isError) return false;
  try {
    const args = JSON.parse(call.data.arguments);
    const result = JSON.parse(receipt.data.message.content[0].text);
    return args.ticket_id === ticketId && args.decision?.kind === 'accept' && successfulReceipt(result) &&
      result.reply_channel === true && !result.dynamicReviewRequest && result.ticket?.ticket_id === ticketId;
  } catch { return false; }
}

const toolOutput = Object.freeze({
  schema: Object.freeze({ type: 'object', additionalProperties: true }),
  render: (_args, value) => {
    const text = { type: 'text', text: JSON.stringify(value) };
    return value?.image ? [text, { type: 'image', attachment: value.image }] : [text];
  },
});
// Copy only wire data. No service, permission, execution callback or credential value is cached.
function immutableDescriptor(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(immutableDescriptor));
  if (!value || typeof value !== 'object') return value;
  return Object.freeze(Object.fromEntries(Object.keys(value).sort().map(key => [key, immutableDescriptor(value[key])])));
}
function compiledSurface(binding, policy, externalSkills) {
  const digest = nativeHash([policy.skillContext, policy.skills, policy.skillDirectory, externalSkills]);
  const signature = nativeHash([policy.role, policy.promptRevision, digest, [...policy.allowedTools].sort(), policy.tools]);
  if (binding.surface?.signature === signature) return binding.surface;
  return Object.freeze({ signature,
    skillText: externalSkills.map(skill => `## Skill: ${skill.name}\n${skill.content}`).join('\n\n'),
    tools: Object.freeze(policy.tools.map(tool => Object.freeze({ ...immutableDescriptor(tool), output: toolOutput }))),
  });
}
const fileTools = new Set(['read', 'read_image', 'glob', 'grep', 'write', 'edit']);
// Report only a ticket-relative target to the constraint resolver. Keep the
// managed repo mount name, but never rely on a user-created alias below it.
// An ambiguous path carries no proof and is refused by must_not_touch.
function protectedWritePath(workspace, requested) {
  if (typeof requested !== 'string' || !requested) return;
  const logical = resolve(workspace, requested), local = relative(workspace, logical);
  if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return;
  const parts = local.split(sep);
  const mount = parts[0].toLowerCase() === 'repos' ? 2 : parts[0].toLowerCase() === 'repo' ? 1 : 0;
  if (mount >= parts.length) return;
  const root = resolve(workspace, ...parts.slice(0, mount));
  const canonical = resolve(physicalSkillRoot(root), ...parts.slice(mount));
  if (relative(canonical, physicalSkillRoot(logical))) return;
  return parts.join('/');
}
// Check both the requested name and every physical component before each file operation.
export function checkDocumentWrite(workspace, requested) {
  const path = protectedWritePath(workspace, requested);
  const denied = () => new Error('方案文档只能保存在本次任务目录中，不能写入仓库、链接或验证目录。');
  if (!path || !original.documentPath(path)) throw denied();
  let current = workspace;
  for (const part of path.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) throw denied();
  }
  return path;
}
const deployDenied = () => new Error('生产发布需要用 jarvis_prod_deploy 单独运行。请先确认仓库、拉取请求和要发布的版本。');
// The shim can request only an exact candidate. The broker independently
// checks both proofs and records the submitted operation before the send.
export function productionCommand(args, policy) {
  const command = args?.command;
  if (typeof command !== 'string') return;
  const plain = command.normalize('NFKC').replace(/['"`^]|\\\r?\n/gu, '');
  const remote = /(?:^|[^\w-])(?:ssh|scp|sftp|rsync|plink|pscp|sshpass)(?:\.exe)?(?=\s|$)/i;
  if (remote.test(plain) && (policy?.skillContext?.repoRole === 'release-merge' ||
      /(?:^|[^a-z0-9])prod(?:uction)?(?:[^a-z0-9]|$)/i.test(plain))) throw deployDenied();
  if (!/\bjarvis_prod_deploy\b/i.test(plain)) return;
  const exact = /^jarvis_prod_deploy[ \t]+--repo-id[ \t]+([\p{L}\p{N}_.-]{1,200})[ \t]+--pr[ \t]+([1-9]\d*)[ \t]+--revision[ \t]+((?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64}))$/u.exec(command.trim());
  if (!exact || !Number.isSafeInteger(Number(exact[2])) || args.run_in_background) throw deployDenied();
  return { repoId: exact[1], prNumber: Number(exact[2]), revision: exact[3] };
}
const samePath = (a, b) => {
  const canonical = value => { const path = realpathSync.native(value); return process.platform === 'win32' ? path.toLowerCase() : path; };
  return canonical(a) === canonical(b);
};
const errorValue = error => {
  if (error instanceof Error) {
    const status = typeof error.status === 'number' && Number.isFinite(error.status) ? error.status
      : typeof error.statusCode === 'number' && Number.isFinite(error.statusCode) ? error.statusCode : undefined;
    return {
      name: error.name,
      message: error.message,
      ...(error.code !== undefined && error.code !== null && String(error.code) ? { code: String(error.code) } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  }
  return error;
};
const admissionAuthority = policy => ({ role: policy.role, ...(policy.ticketId ? { ticketId: policy.ticketId } : {}), ...(policy.assignmentId ? { assignmentId: policy.assignmentId } : {}) });
function verifyRouterDelivery(policy, input) {
  if (policy.routerRequestSeq !== undefined && (input.mode !== 'steer' || input.requestId !== policy.routerNativeRequestId))
    throw new Error('分派请求已变化，已停止发送之前的消息。');
}
const activityFingerprint = work => nativeHash(work.map(item => [item.kind, item.id]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
const acknowledgedContext = (message, rows) => rows.some(row => row.state === 'acknowledged' && row.hash === nativeHash(row.input) &&
  typeof row.input.mode === 'object' && typeof row.input.mode?.inject === 'string' && original.messageId(row.input.requestId) === message.id &&
  message.role === 'user' && message.source?.kind === namespace && message.source.form === 'notice' &&
  message.source.summary === row.input.mode.inject && Object.keys(message.source).length === 3 &&
  message.content?.length === 1 && message.content[0].type === 'text' && message.content[0].text === row.input.text);

/** Keep persisted organization Sessions fenced even without a running business host. */
export function installNativeLifecycleGuard(ctx, instances) {
  if (typeof ctx.on !== 'function' || !ctx.agents) return;
  let guard = lifecycleGuards.get(ctx);
  if (!guard) {
    const configurations = new Map(), owners = new Map(), guarded = new WeakSet();
    const refresh = () => {
      for (const config of configurations.values()) {
        const identity = { instanceId: config.instanceId, stateDir: realpathSync.native(config.stateDir), workspace: realpathSync.native(config.workspace) };
        const file = join(config.stateDir, 'native-host.sqlite');
        let rows = [];
        if (existsSync(file)) {
          const journal = new NativeJournal(file, identity, { readOnly: true });
          try { rows = journal.sessions(); } finally { journal.close(); }
        }
        const adopted = readOriginalAdoption(config.stateDir, config.instanceId)?.sessions ?? [];
        for (const id of [...rows.map(row => row.id), ...adopted.map(row => row.sessionId)]) {
          const previous = owners.get(id);
          if (previous && previous !== identity.stateDir) throw new Error('Native Session has conflicting persistent organization owners');
          owners.set(id, identity.stateDir);
        }
      }
    };
    const ancestryOwner = async agent => {
      const path = [agent.id], seen = new Set(path);
      let header = agent.session.header;
      // Legacy subagents can predate native journal registration. Their DSH
      // Session headers retain the original parent chain even when no ancestor
      // Agent is loaded in this Context. Only a validated persistent owner at
      // the end of that chain establishes organization ownership.
      for (let depth = 0; depth < 64; depth++) {
        const parent = header.parentSession;
        if (parent === undefined) return undefined;
        if (typeof parent !== 'string' || !parent || parent.includes('\0') || seen.has(parent)) throw new Error('Native Session ancestry is invalid');
        const owner = owners.get(parent);
        if (owner) {
          for (const id of path) {
            const previous = owners.get(id);
            if (previous && previous !== owner) throw new Error('Native Session has conflicting ancestry owners');
            owners.set(id, owner);
          }
          return owner;
        }
        seen.add(parent); path.push(parent);
        const live = ctx.agents.get(parent), stored = await ctx.sessionPersistence?.stat(parent);
        const inherited = stored?.header ?? live?.session.header;
        if (!inherited) throw new Error('Native Session ancestry source is unavailable');
        if (inherited.id !== parent || stored?.header && live && stored.header.parentSession !== live.session.header.parentSession) throw new Error('Native Session ancestry identity changed');
        header = inherited;
      }
      throw new Error('Native Session ancestry exceeds the verification limit');
    };
    const bind = agent => {
      if (guarded.has(agent) || !owners.has(agent.id) && agent.session.header.parentSession === undefined) return;
      guarded.add(agent);
      const activeOwner = () => {
        if (!owners.has(agent.id)) return undefined;
        const host = nativeOwners.get(agent)?.host;
        if (!host || host.managementOnly || host.closed || host.closing || host.lifecycleStopping || !host.isCurrent()
          || realpathSync.native(host.config.stateDir) !== owners.get(agent.id) || host.bindings.get(agent.id)?.agent !== agent) {
          throw new Error('The owning organization instance is stopped; native execution is unavailable');
        }
        host.capabilityAdmission(); return host;
      };
      let checking;
      const ownerFor = () => {
        if (owners.has(agent.id)) return activeOwner();
        const previous = nativeOwners.get(agent)?.host;
        checking ??= ancestryOwner(agent).finally(() => { checking = undefined; });
        return checking.then(() => {
          // An initially unowned Session can be claimed while persistence yields.
          if (nativeOwners.get(agent)?.host !== previous) throw new Error('Native ancestry verification belongs to an obsolete organization owner');
          return activeOwner();
        });
      };
      agent.ctx.tools.guard(() => { try { activeOwner(); } catch (error) { return error.message; } });
      for (const event of ['agent/request', 'tools/pre-execute']) agent.ctx.on(event, async (input, next) => {
        const proposed = ownerFor(), owner = proposed instanceof Promise ? await proposed : proposed;
        if (owner && event === 'tools/pre-execute') input.signal = AbortSignal.any([input.signal, owner.lifetime.signal].filter(Boolean));
        const result = await next();
        const fresh = ownerFor();
        if ((fresh instanceof Promise ? await fresh : fresh) !== owner) throw new Error('Native invocation belongs to an obsolete organization owner');
        input.signal?.throwIfAborted(); return result;
      }, { prepend: true });
      agent.ctx.on('agent/pre-step', async (_input, next) => {
        let owner;
        try { const proposed = ownerFor(); owner = proposed instanceof Promise ? await proposed : proposed; } catch { return { kind: 'reject' }; }
        const result = await next();
        try { const fresh = ownerFor(); return (fresh instanceof Promise ? await fresh : fresh) === owner ? result : { kind: 'reject' }; } catch { return { kind: 'reject' }; }
      }, { prepend: true });
    };
    guard = { configurations, refresh, bind }; lifecycleGuards.set(ctx, guard);
    ctx.on('agent/created', ({ agent }) => { refresh(); bind(agent); });
    // agent/request only selects the model. DSH awaits prepareCall afterwards.
    // Run the final check after any asynchronous request or credential middleware,
    // when the adapter iterator is first advanced, never merely when it is built.
    ctx.on('llm/stream', async function* (options, next) {
      const agent = options.sessionId && ctx.agents.get(options.sessionId);
      const host = agent && nativeOwners.get(agent)?.host;
      const binding = host?.bindings.get(options.sessionId);
      if (!host?.operationGate && !binding?.pendingRequest) {
        if (!host && owners.has(options.sessionId)) throw new Error('原任务已停止，无法继续发送请求。');
        yield* next();
        return;
      }
      if (!binding || binding.agent !== agent) throw new Error('原任务已变化，无法继续发送请求。');
      yield* host.sendRequest(binding, options, next);
    });
  }
  for (const config of instances) guard.configurations.set(realpathSync.native(config.stateDir), config);
  guard.refresh();
  for (const agent of ctx.agents.list()) guard.bind(agent);
}

export class NativeHost {
  constructor(ctx, config, peer, { managementOnly = false, isCurrent = () => true, adoption, capabilityHold, modelCatalog, operationGate, credentials, workspaceAllocator, dataRoot } = {}) {
    this.workspaceAllocator = workspaceAllocator;
    this.workspaceRoots = { ...config, dataRoot: dataRoot ?? config.dataRoot };
    this.credentials = credentials;
    this.ctx = ctx; this.config = config; this.managementOnly = managementOnly; this.isCurrent = isCurrent;
    this.modelCatalog = modelCatalog;
    this.bindings = new Map(); this.closed = false; this.closing = false; this.attached = false; this.cursor = 0;
    this.routerActivity = new Map();
    this.ensuring = new Map();
    this.executionTasks = new Set();
    this.nativeInvocations = new Map();
    this.operationGate = operationGate;
    this.pendingShellLaunches = new Map();
    this.backgroundServices = new Map([['jobs', new Set()], ['subagents', new Set()]]);
    this.drainTimeoutMs = 15000;
    this.capabilityHold = capabilityHold ? { ...capabilityHold } : undefined; this.capabilitySnapshots = new Map(); this.invocationSequence = 0;
    this.lifetime = new AbortController(); this.disposers = []; this.retry = undefined; this.pumping = undefined;
    this.trusted = new Map((adoption?.sessions ?? []).map(session => [session.sessionId, session]));
    this.adoptedAt = Date.parse(adoption?.completedAt ?? '');
    this.environment = scopedSubprocessEnvironment(ctx.subprocess);
    this.executor = original.localExecutorNative(ctx, id => Boolean(this.journal?.session(id)),
      () => this.lifecycleStopping || this.closing);
    this.wire = new NativeWire(peer, 'native.host', 'native.owner', (method, input, signal) => this.dispatch(method, input, signal));
    const identity = { instanceId: config.instanceId, stateDir: realpathSync.native(config.stateDir), workspace: realpathSync.native(config.workspace) };
    installNativeLifecycleGuard(ctx, [config]);
    if (managementOnly && existsSync(join(config.stateDir, 'native-host.sqlite'))) this.journal = new NativeJournal(join(config.stateDir, 'native-host.sqlite'), identity, { readOnly: true });
    if (!managementOnly) {
      const subprocess = ctx.inject(['subprocess'], scope => {
        this.environment = scopedSubprocessEnvironment(scope.subprocess);
      });
      this.disposers.push(() => subprocess.dispose());
      for (const [name, services] of this.backgroundServices) {
        const observer = ctx.inject([name], scope => { services.add(scope.get(name)); });
        this.disposers.push(() => observer.dispose());
      }
      this.journal = new NativeJournal(join(config.stateDir, 'native-host.sqlite'), identity);
      this.shell = shellRecovery(nativeShellJournal(this.journal.db),
        () => new Set([...this.backgroundServices.get('jobs'), this.ctx.get('jobs')].filter(Boolean)));
      let delivery = deliveries.get(ctx);
      if (!delivery) { delivery = new original.AgentDelivery(ctx); deliveries.set(ctx, delivery); }
      this.delivery = delivery;
      this.disposers.push(this.executor.listen(event => this.record(event)));
      this.disposers.push(ctx.on('agent/created', ({ agent }) => this.decoratePublished(agent)));
      this.disposers.push(ctx.on('agent/disposed', async ({ agent }) => {
        const binding = this.bindings.get(agent.id);
        if (binding?.agent === agent) await this.disposeBinding(binding, false);
      }));
      this.disposers.push(ctx.on('agent-preset/selected', (sessionId, preset) => {
        const record = this.journal.session(sessionId) ?? this.trusted.get(sessionId), agent = ctx.agents.get(sessionId);
        if (!record || record.parent || !agent) return;
        const ours = record.role === 'worker' ? WORKER_PRESET : ROUTER_PRESET;
        if (preset !== ours) return ctx.agentPresets.select(agent, ours).catch(() => {});
      }));
    }
    if (this.journal) this.processes = workerProcesses(this.journal.db, config.instanceId, managementOnly);
  }
  active() {
    if (this.closed || this.closing || !this.isCurrent()) throw new Error('Native instance generation is no longer active');
  }
  async setLifecycleStopping(stopping = true, ownerFence) {
    if (!stopping || this.lifecycleStopping) return;
    // Mark this owner before *any* abort listener can emit a synchronous idle.
    // New work is denied immediately, including while the child confirms its fence.
    this.lifecycleStopping = true;
    this.clearRouterActivity();
    if (ownerFence) await ownerFence;
    this.lifetime.abort(new Error('Native instance is stopping'));
    for (const binding of this.bindings.values()) {
      if (!binding.parent) binding.agent.cancel({ kind: 'user' }, { keepInbox: true });
      this.release(binding);
    }
  }
  lifecycleAdmission() {
    this.active();
    if (this.lifecycleStopping) throw new Error('Native instance is stopping; new execution is closed');
    if (this.uncertainBackground().length) throw new Error('Native background producer termination is unconfirmed; execution remains closed');
  }
  async trackExecution(work) {
    const done = Promise.withResolvers(); this.executionTasks.add(done.promise);
    try { return await work(); }
    finally { this.executionTasks.delete(done.promise); done.resolve(); }
  }
  setCapabilityHold(hold) { this.capabilityHold = hold ? { ...hold } : undefined; }
  capabilityAdmission() {
    this.lifecycleAdmission();
    if (this.capabilityHold?.frozen) throw new Error('Worker capability application has frozen new native work');
  }
  adoptedContext(binding, message, rows) {
    // The former in-process owner injected passive notices before the native
    // admission journal existed. Accept only their exact pre-adoption evidence.
    if (this.trusted.get(binding.id)?.role !== 'orchestrator' || !Number.isFinite(this.adoptedAt)
      || typeof message.id !== 'string' || !message.id.startsWith(original.messageId('notice:'))
      || message.role !== 'user' || message.source?.kind !== namespace || message.source.form !== 'notice'
      || typeof message.source.summary !== 'string' || Object.keys(message.source).length !== 3
      || message.content?.length !== 1 || message.content[0].type !== 'text' || typeof message.content[0].text !== 'string'
      || rows.some(row => original.messageId(row.input.requestId) === message.id)) return false;
    const event = binding.agent.session.snapshotEvents().findLast(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted?.some(item => item.id === message.id));
    return event?.data.target === 'next-step' && Number.isFinite(event.time) && event.time < this.adoptedAt
      && event.data.inserted.some(item => item.id === message.id && nativeHash(item) === nativeHash(message));
  }
  // An acknowledged injection is passive context for the next step. It will
  // not start a turn on its own. Never consume it here or infer trust from a
  // notice label, an unrelated receipt, or a historical adoption alone.
  passiveReviewInbox(binding) {
    const { agent, inFlightInputs } = binding;
    if (binding.role !== 'orchestrator' || agent.status !== 'idle' || inFlightInputs.size ||
      agent.inbox.nextTurn.length || !agent.inbox.nextStep.length) return false;
    const rows = this.journal.deliveries(binding.id);
    return agent.inbox.nextStep.every(message => acknowledgedContext(message, rows));
  }
  capabilityInboxWork(binding) {
    if (!binding.agent.inbox.nextTurn.length && !binding.agent.inbox.nextStep.length) return [];
    const work = [], rows = this.journal.deliveries(binding.id);
    for (const [target, messages] of [['nextTurn', binding.agent.inbox.nextTurn], ['nextStep', binding.agent.inbox.nextStep]]) for (const message of messages) {
      // AgentDelivery.inject is durable context for a later request and does not
      // wake DSH. Require its exact acknowledgement or verified pre-adoption insertion.
      if (target === 'nextStep' && (acknowledgedContext(message, rows) || this.adoptedContext(binding, message, rows))) continue;
      if (typeof message.id !== 'string' || !message.id) throw new Error('Native pending input has no verifiable identity');
      const inputHash = nativeHash({ target, message });
      work.push({ id: `native-input:${binding.id}:${message.id}:${inputHash}`, kind: 'native-input', sessionId: binding.id,
        messageId: message.id, inboxTarget: target, inputHash, title: message.source?.summary ?? '等待执行的会话输入', status: 'queued' });
    }
    return work;
  }
  uncertainBackground(ids) {
    this.backgroundEvidence ??= { cursor: 0, jobs: new Map() };
    const evidence = this.backgroundEvidence;
    for (;;) {
      const page = this.journal?.events(evidence.cursor) ?? [];
      if (!page.length) break;
      for (const row of page) {
        const { event } = row;
        for (const item of event.kind === 'restored' ? event.events : event.kind === 'event' ? [event.event] : []) {
          if (item.type !== 'job/settled') continue;
          const value = item.data, key = `${event.sessionId}:${value.jobId}`;
          // DSH's first-wins teardown record can say "failed" and drop the job
          // without its producer reporting an end. Keep that original durable
          // uncertainty across retries/hosts instead of treating absence as idle.
          if (value.cause === 'teardown' && value.producerReported === false) evidence.jobs.set(key, { sessionId: event.sessionId, jobId: value.jobId });
          else if (value.producerReported === true) evidence.jobs.delete(key);
        }
        evidence.cursor = row.seq;
      }
    }
    return [...evidence.jobs.values()].filter(job => !ids || ids.has(job.sessionId));
  }
  async capabilityActivity() {
    const work = [];
    for (const [id] of this.ensuring) work.push({ id: `native-ensure:${id}`, title: '正在建立执行会话', kind: 'native-admission' });
    for (const invocation of this.nativeInvocations.values()) work.push({ id: `native-invocation:${invocation.id}`, title: invocation.name,
      kind: 'native-tool', sessionId: invocation.sessionId, status: 'running' });
    for (const binding of this.bindings.values()) {
      const agent = binding.agent;
      if (agent.status !== 'idle') work.push({ id: `native-session:${binding.id}`, kind: binding.parent ? 'subagent' : 'native-session',
        title: agent.session.header.title ?? (binding.parent ? '执行子会话' : binding.role === 'orchestrator' ? '组织任务路由' : 'Worker 执行会话'), status: agent.status,
        sessionId: binding.id, ...(binding.assignmentId ? { assignmentId: binding.assignmentId } : {}) });
      work.push(...this.capabilityInboxWork(binding));
      const jobs = await this.executor.runningJobs(binding.id, new Set());
      work.push(...jobs.map(job => ({ id: `native-job:${binding.id}:${job.id}`, title: job.name, kind: 'job', sessionId: binding.id, jobId: job.id, status: 'running' })));
      for (const [id, name] of binding.toolInvocations ?? []) work.push({ id: `native-tool:${binding.id}:${id}`, title: name, kind: 'native-tool', sessionId: binding.id, status: 'running' });
      for (const row of this.journal.deliveries(binding.id)) if (!['acknowledged', 'revoked'].includes(row.state)) {
        work.push({ id: `native-delivery:${row.id}`, deliveryId: row.id, deliveryHash: row.hash, title: '等待组织确认的会话输入', kind: 'native-admission', sessionId: binding.id, status: row.state });
      }
    }
    const seen = new Set(work.map(item => item.id)), registries = new Set([...this.backgroundServices.get('jobs'), this.ctx.get('jobs')].filter(Boolean));
    for (const session of this.journal?.sessions() ?? []) for (const registry of registries) for (const job of registry.list(session.id)) {
      const id = `native-job:${session.id}:${job.id}`;
      if (job.owner !== session.id || !['running', 'stopping'].includes(job.status) || seen.has(id)) continue;
      seen.add(id); work.push({ id, title: job.label?.split('\n')[0]?.trim() || job.id, kind: 'job', sessionId: session.id, jobId: job.id, status: job.status });
    }
    for (const job of this.uncertainBackground()) {
      const id = `native-job:${job.sessionId}:${job.jobId}`;
      if (!seen.has(id)) work.push({ id, title: '后台任务停止结果未确认', kind: 'job', ...job, status: 'unknown' });
    }
    const activity = { busy: work.length > 0, work, fingerprint: activityFingerprint(work) };
    this.capabilitySnapshots.set(activity.fingerprint, activity);
    if (this.capabilitySnapshots.size > 32) this.capabilitySnapshots.delete(this.capabilitySnapshots.keys().next().value);
    return activity;
  }
  async cancelCapabilityWork(operationId, expected) {
    if (this.capabilityHold?.operationId !== operationId || !this.capabilityHold.frozen) throw new Error('Native capability stop requires its frozen maintenance owner');
    const activity = await this.capabilityActivity();
    const confirmed = typeof expected === 'string' ? this.capabilitySnapshots.get(expected) : expected;
    if (!confirmed || activity.work.some(item => !confirmed.work.some(work => work.id === item.id && work.kind === item.kind))) throw Object.assign(new Error('Native capability work changed; confirmation is required'), { status: 409 });
    // Recheck inboxes after the asynchronous job observations. A newly arrived
    // input must remain intact and require its own explicit confirmation.
    let pending = [...this.bindings.values()].flatMap(binding => this.capabilityInboxWork(binding));
    if (pending.some(item => !confirmed.work.some(work => work.id === item.id && work.kind === item.kind))) throw Object.assign(new Error('Native pending inputs changed; confirmation is required'), { status: 409 });
    for (const work of confirmed.work.filter(item => item.kind === 'native-admission' && item.deliveryId)) {
      const row = this.journal.delivery(work.deliveryId);
      if (!row || work.id !== `native-delivery:${row.id}` || work.deliveryHash !== row.hash) throw Object.assign(new Error('Native delivery admission no longer matches its confirmation'), { status: 409 });
      if (row.state === 'acknowledged' || row.capabilityStop) continue;
      const receipt = await this.owner('stopDelivery', { operationId, id: row.id, hash: row.hash });
      this.recordStoppedDelivery(row, receipt);
    }
    pending = [...this.bindings.values()].flatMap(binding => this.capabilityInboxWork(binding));
    if (pending.some(item => !confirmed.work.some(work => work.id === item.id && work.kind === item.kind))) throw Object.assign(new Error('Native pending inputs changed during delivery settlement; confirmation is required'), { status: 409 });
    const removals = [];
    for (const binding of this.bindings.values()) {
      const ids = pending.filter(item => item.sessionId === binding.id).map(item => item.messageId);
      if (ids.length) removals.push(this.executor.removePending(binding.id, ids));
    }
    await Promise.all(removals);
    // Admission and invocation guards are already frozen. Cancel only this
    // organization's actual bindings; another organization's Sessions stay live.
    for (const binding of this.bindings.values()) if (!binding.parent) binding.agent.cancel({ kind: 'user' }, { keepInbox: true });
    for (const session of this.journal.sessions()) if (!session.parent) await this.drainBackground(session.id, 'Worker capabilities are being applied', true);
    await Promise.all([...this.bindings.values()].map(binding => binding.agent.whenIdle()));
    await Promise.allSettled([...this.executionTasks]);
    for (const session of this.journal.sessions()) if (!session.parent) await this.drainBackground(session.id, 'Worker capabilities are being applied', true);
    await this.ctx.sessionPersistence.flush();
    return this.capabilityActivity();
  }
  async owner(method, input, signal) {
    this.active();
    if (method === 'activity') return this.wire.call(method, input, signal, routerActivityIntervalMs);
    const workspaceOperation = method === 'tool' && input.name === 'orchestrator_report'
      || method === 'authorize' && input.operation === 'request';
    return this.wire.call(method, input, signal, workspaceOperation ? 900_000 : undefined);
  }
  async policy(sessionId, bind = false, queueRequestId) {
    const entryOwner = capturePromptOwner(this);
    const policy = await this.owner('policy', { sessionId, bind, ...(queueRequestId && { queueRequestId }) });
    if (!policy || policy.sessionId !== sessionId || !['orchestrator', 'worker'].includes(policy.role) || !isAbsolute(policy.cwd || '') || !isAbsolute(policy.skillDirectory || '') ||
      typeof policy.prompt !== 'string' || !Number.isSafeInteger(policy.promptRevision) || policy.promptRevision < 0 ||
      policy.complete !== (policy.role === 'orchestrator') || !Array.isArray(policy.skills) || !Array.isArray(policy.tools) || !Array.isArray(policy.allowedTools)) throw new Error('Invalid original Session policy');
    const tools = [...policy.tools];
    if (this.credentials && !policy.documentOnly) {
      const { tool } = this.credentials;
      if (tools.some(t => t.name === tool.name) || policy.allowedTools.includes(tool.name)) throw new Error('Reserved credential tool name');
      tools.push(tool);
    }
    if (policy.routerRequestSeq !== undefined && (policy.role !== 'orchestrator' ||
        !Number.isSafeInteger(policy.routerRequestSeq) || policy.routerRequestSeq < 1 ||
        typeof policy.routerRequestId !== 'string' || !policy.routerRequestId ||
        typeof policy.routerNativeRequestId !== 'string' || !policy.routerNativeRequestId))
      throw new Error('无法确认当前分派请求，请刷新后重试。');
    if (policy.routerStopCandidate !== undefined &&
        (policy.routerStopCandidate !== true || policy.role !== 'orchestrator' || policy.routerRequestSeq === undefined))
      throw new Error('Invalid original Session policy');
    let verifySkills;
    const prepared = { ...policy, tools: tools.sort(byName),
      ...await sessionSkills(this, policy, fn => { verifySkills = fn; }, entryOwner),
      environment: workspaceGitEnvironment({ ...this.workspaceRoots, cwd: policy.cwd }, decodeEnvironment(policy.environment)) };
    // The compatibility callback carries a Router invocation token in the
    // assignment slot. It is not a Worker assignment or delivery authority.
    if (policy.routerRequestSeq !== undefined && policy.assignmentId !== undefined) {
      if (policy.assignmentId !== 'router-request:' + policy.routerRequestSeq) throw new Error('分派请求编号不一致。');
      delete prepared.assignmentId;
    }
    verifySkills?.();
    return prepared;
  }
  binding(id) {
    const binding = this.bindings.get(id);
    if (!binding || this.ctx.agents.get(id) !== binding.agent) throw new Error('Native Session is not owned by this instance');
    return binding;
  }
  gated(sessionId) { return this.journal.hasPending(sessionId); }
  async admitted(binding, signal) {
    this.lifecycleAdmission();
    while (this.gated(binding.id)) {
      await new Promise((resolve, reject) => {
        const aborted = () => { binding.waiters.delete(done); reject(signal?.reason ?? new Error('Native owner stopped before admission')); };
        const done = () => { signal?.removeEventListener('abort', aborted); this.lifetime.signal.removeEventListener('abort', aborted); resolve(); };
        binding.waiters.add(done);
        signal?.addEventListener('abort', aborted, { once: true });
        this.lifetime.signal.addEventListener('abort', aborted, { once: true });
        if (signal?.aborted || this.lifetime.signal.aborted) aborted();
      });
      this.lifecycleAdmission();
    }
  }
  release(binding) { for (const resolve of binding.waiters) resolve(); binding.waiters.clear(); }
  ensure(input) {
    this.lifecycleAdmission();
    if (!this.journal?.session(input.sessionId) && !this.trusted.has(input.sessionId)) this.capabilityAdmission();
    const pending = this.ensuring.get(input.sessionId);
    if (pending) return pending;
    const task = this.performEnsure(input).finally(() => this.ensuring.delete(input.sessionId));
    this.ensuring.set(input.sessionId, task); return task;
  }
  async performEnsure(input) {
    this.active();
    const policy = await this.policy(input.sessionId);
    await this.owner('authorize', { sessionId: input.sessionId, operation: 'request' });
    this.lifecycleAdmission();
    if (input.role !== policy.role || !samePath(input.cwd, policy.cwd)) throw new Error('Native Session directory or role does not match its actual owner');
    const live = this.ctx.agents.get(input.sessionId);
    const persisted = await this.ctx.sessionPersistence.stat(input.sessionId);
    const trusted = this.trusted.get(input.sessionId), previous = this.journal.session(input.sessionId);
    const recovery = input.recoverAssignmentId;
    if (recovery !== undefined) {
      this.capabilityAdmission();
      if (!previous || previous.parent || previous.role !== 'worker' || !persisted || policy.role !== 'worker')
        throw new Error('Research recovery requires the original existing Worker');
      if (!recovery || policy.assignmentId !== recovery) throw new Error('Obsolete research recovery assignment');
      if (!['read', 'write'].every(name => policy.allowedTools.includes(name))) throw new Error('Research file permission changed');
    }
    if ((persisted || live) && !trusted && !previous) throw new Error('Persisted DSH Session has no verified instance ownership');
    if (trusted && (trusted.role !== policy.role || !samePath(trusted.cwd, policy.cwd) || trusted.ticketId !== policy.ticketId)) throw new Error('Original Session ownership does not match the adoption manifest');
    if (persisted?.header?.cwd && !samePath(persisted.header.cwd, input.cwd)) throw new Error('Persisted native Session has a different workspace');
    if (policy.role === 'worker') workerBoundary(this.config.workspace, realpathSync.native(policy.cwd));
    this.journal.bind({ id: input.sessionId, role: input.role, cwd: realpathSync.native(input.cwd) });
    const preset = input.role === 'worker' ? WORKER_PRESET : ROUTER_PRESET;
    // Use the same workspace placement and Session controller as original
    // Sessions.ensure. Direct agents.create omits the durable workspace account
    // and controller-owned model selection used by DSH's ordinary Session UI.
    const workspace = await this.ctx.workspaceRegistry.create(input.cwd);
    this.lifecycleAdmission();
    let result = await this.ctx.sessionController.resolveAgent(input.sessionId);
    this.lifecycleAdmission();
    if ('error' in result && result.error.code === 'session/not-found') {
      if (recovery !== undefined) throw new Error('Original research Worker is unavailable');
      const created = await this.ctx.sessionController.create({ sessionId: input.sessionId, workspaceId: workspace.id, agentPreset: preset });
      if (created.sessionId !== input.sessionId) throw new Error('DSH created a different Session identity');
      result = await this.ctx.sessionController.resolveAgent(input.sessionId);
    }
    this.lifecycleAdmission();
    if ('error' in result) throw result.error;
    if (result.agent.id !== input.sessionId || !samePath(result.agent.session.header.cwd, policy.cwd)) throw new Error('Resolved native Session has a different identity or workspace');
    const claim = nativeOwners.get(result.agent);
    if (claim && claim.host !== this && !claim.host.closed) throw new Error('DSH Session still belongs to another active native owner');
    const previousBinding = this.bindings.get(input.sessionId);
    if (previousBinding && previousBinding.agent !== result.agent) throw new Error('Native Session binding no longer matches its live Agent');
    // Older native-created Sessions may have a valid cwd but no workspace
    // account. The original registry validates the actual header before attach.
    await workspace.attachSession(input.sessionId);
    await original.initializeRoleModel(this.ctx, result.agent, input.model, { syncExisting: input.role === 'orchestrator' });
    await this.decoratePublished(result.agent);
    const binding = this.bindings.get(input.sessionId);
    if (!binding || binding.agent !== result.agent) throw new Error('DSH Session still belongs to another active owner');
    if (recovery !== undefined) {
      this.capabilityAdmission();
      if (binding.assignmentId !== recovery || binding.parent || !binding.nativeFileAccess?.())
        throw new Error('Original research Worker lacks file access');
      await this.owner('authorize', { sessionId: binding.id, operation: 'tool', toolName: 'read',
        fileInvocation: { assignmentId: recovery, nativeFileAccess: true } });
      return { id: binding.id, status: binding.agent.status };
    }
    this.ctx.permissionPresets.set(binding.agent.session, 'danger-full-access');
    await this.ctx.sessionController.rename({ sessionId: input.sessionId, title: input.title });
    await this.ctx.sessionPersistence.flush();
    await this.reconcileAdmissions(binding);
    // A previous drain can be finishing when this binding appends its restore
    // record. Retry that completed drain once, then require a real owner ack.
    if (this.cursor < binding.restoredSeq) await this.pump();
    if (this.cursor < binding.restoredSeq) await this.pump();
    if (this.cursor < binding.restoredSeq) throw new Error('Native Session restoration was not acknowledged by its owner');
    return { id: binding.id, status: binding.agent.status };
  }
  async decorate(binding, descendant = false) {
    const { scope, agent } = binding;
    // Capture ownership before any native permission or pre-execution await.
    // A delayed call must never borrow a later host's guards for the same Session.
    binding.disposers.push(scope.on('tools/pre-execute', async (execution, next) => {
      this.capabilityAdmission();
      const done = Promise.withResolvers(); this.executionTasks.add(done.promise);
      const finish = () => { this.nativeInvocations.delete(execution); this.executionTasks.delete(done.promise); done.resolve(); };
      this.nativeInvocations.set(execution, { id: ++this.invocationSequence, name: execution.name, sessionId: binding.id, finish });
      execution.signal = AbortSignal.any([execution.signal, this.lifetime.signal].filter(Boolean));
      try { const result = await next(); this.capabilityAdmission(); execution.signal.throwIfAborted(); return result; }
      catch (error) { finish(); throw error; }
    }, { prepend: true }));
    binding.disposers.push(scope.on('tools/result', execution => this.nativeInvocations.get(execution)?.finish()));
    binding.disposers.push(scope.tools.guard(execution => {
      if (this.lifecycleStopping || this.closed || this.closing || !this.isCurrent() || execution.agent !== agent || this.bindings.get(binding.id) !== binding) return 'Native instance request is no longer active';
      if (!binding.effective?.has(execution.name)) return 'Tool is outside this Session role or organization capability';
      // A shared DSH preset can also publish role names. Do not load a
      // shadowed disk card or a card belonging to another assignment.
      if (execution.name === 'skill' && !skillAllowed(binding.policy, execution.arguments?.name)) return '这项技能不属于当前任务。';
      if (binding.role === 'worker' && ['bash', 'pwsh'].includes(execution.name)
        && binding.policy.skillContext?.roleSkill === 'sj-quality-reviewer') {
        const command = execution.arguments?.command ?? execution.arguments?.script;
        const denial = staticReviewShellGuard(command);
        if (denial) return denial;
      }
      if (this.capabilityHold?.frozen) return 'Worker capability application has frozen native tool invocations';
      return binding.role === 'orchestrator' ? original.noWait(execution, () => this.routed(agent)) : undefined;
    }));
    binding.disposers.push(scope.on('tools/execute', async (execution, next) => {
      this.lifecycleAdmission();
      execution.signal = AbortSignal.any([execution.signal, this.lifetime.signal].filter(Boolean));
      return this.trackExecution(async () => {
        const command = ['bash', 'pwsh'].includes(execution.name);
        const shell = binding.role === 'worker' && command;
        const args = execution.arguments;
        const commandName = execution.name, commandText = args?.command, background = args?.run_in_background;
        const deploy = command && productionCommand(args, binding.policy);
        const checkCommand = () => {
          if (execution.name !== commandName || command && (execution.arguments?.command !== commandText ||
              execution.arguments?.run_in_background !== background)) throw new Error('要运行的命令已变化，请重新确认。');
        };
        const gate = this.operationGate, ticketId = binding.policy.ticketId, assignmentId = binding.assignmentId;
        if (deploy && (!shell || !gate || !this.environment.synchronousSpawn || binding.parent)) throw deployDenied();
        const operation = shell && gate && this.environment.synchronousSpawn ? this.shellOperation(binding, execution) : undefined;
        let id, result, access, deployment, registered;
        try {
          // The shell spawn and the later broker dispatch are two separate
          // launches. Pin both snapshots before either owner authorization.
          if (deploy) {
            deployment = gate.open({ sessionId: binding.id, ticketId, assignmentId, tool: execution.name,
              signal: execution.signal, deployment: true });
            if (!operation || !deployment?.deploymentSignal || !deployment.consumePermit) throw deployDenied();
          }
          await this.verifyInvocation(binding, 'tool', execution.name, execution.signal, operation?.id, operation);
          this.capabilityAdmission();
          checkCommand();
          operation?.check(false);
          id = execution.callId ?? ++this.invocationSequence;
          binding.toolInvocations ??= new Map(); binding.toolInvocations.set(id, execution.name);
          let attempt;
          if (shell) access = workerShellAccess({ workspace: binding.cwd, args: execution.arguments,
            instanceId: this.config.instanceId, ticketId: binding.policy.ticketId, assignmentId: binding.assignmentId });
          const environment = shell ? { ...workerShellEnvironment(binding.policy.environment, this.config.instanceId, binding.id), ...access.env }
            : binding.policy.environment;
          if (deployment) {
            const tool = execution.name;
            await this.verifyInvocation(binding, 'tool', tool, execution.signal, deployment.id, deployment);
            const { registerDeploymentPermit } = await import('./host-repo-broker.mjs');
            const check = () => {
              this.capabilityAdmission();
              checkCommand();
              execution.signal.throwIfAborted();
              access.check();
              if (this.operationGate !== gate || this.bindings.get(binding.id) !== binding ||
                  binding.assignmentId !== assignmentId || binding.policy.ticketId !== ticketId ||
                  !binding.effective.has(tool) || binding.toolInvocations.get(id) !== tool) throw deployDenied();
            };
            check();
            deployment.check(true);
            registered = registerDeploymentPermit({ ...deploy, instanceId: this.config.instanceId, ticketId,
              assignmentId, leaseToken: access.env.SJ_REPO_LEASE, signal: deployment.deploymentSignal,
              launch: start => deployment.consumePermit(() => { check(); return start(); }) });
            environment.SJ_PROD_PERMIT = registered.id;
          }
          // Missing credentials and invalid references have no command to recover.
          // Record the attempt only when we actually enter the DSH dispatcher.
          const dispatch = () => {
            checkCommand();
            if (shell && typeof execution.arguments?.command === 'string') {
              attempt = this.shell.start({ sessionId: binding.id, rootSession: binding.parent ?? binding.id, ticketId: binding.policy.ticketId,
                assignmentId: binding.assignmentId, authority: [admissionAuthority(binding.policy), binding.policy.allowedTools, binding.policy.environment],
                cwd: binding.cwd, execution, name: execution.name, args: execution.arguments, sweep: true });
              environment.SUPERJARVIS_RUN_ID = attempt.id;
              // Resolve the logical mount only once. Persist the original
              // ticket-relative request, never a path that could be reused.
              execution.arguments = { ...args, workdir: access.workdir };
            }
            return next();
          };
          try {
            const assignment = binding.assignmentId, ticket = binding.policy.ticketId;
            const run = () => executeWithCredentials(scope, this.credentials, execution, dispatch, () => {
              this.lifecycleAdmission(); this.capabilityAdmission(); execution.signal.throwIfAborted();
              if (this.bindings.get(binding.id) !== binding || binding.assignmentId !== assignment || binding.policy.ticketId !== ticket ||
                  !binding.effective.has(execution.name)) throw new Error('Credential command ownership changed');
            }, () => attempt?.deniedBeforeSpawn());
            result = await this.environment.run(environment, run, shell ? (start, method) => {
              const checkedStart = () => { checkCommand(); access.check(); return start(); };
              const launch = () => operation ? operation.launch(checkedStart, method, attempt) : checkedStart();
              return attempt ? this.processes.launch(attempt, launch) : launch();
            } : undefined);
          }
          catch (error) { attempt?.result(undefined, true); throw error; }
          attempt?.result(result?.value, result?.isError === true);
          return result;
        } finally {
          registered?.finish();
          deployment?.finish();
          if (access) execution.arguments = args;
          access?.finish();
          if (id !== undefined) binding.toolInvocations.delete(id);
          operation?.complete(result);
        }
      });
    }, { prepend: true }));
    binding.disposers.push(scope.on('agent/inbox/claimed', ({ message }) => binding.inFlightInputs.add(message.id)));
    binding.disposers.push(scope.on('agent/pre-step', async (payload, next) => {
      if (this.lifecycleStopping) return { kind: 'reject' };
      const boundary = binding.role === 'worker' ? workerBoundary(this.config.workspace, binding.cwd) : null;
      const result = await next();
      if (this.lifecycleStopping) return { kind: 'reject' };
      if (result.kind !== 'enter') return result;
      const messages = [];
      for (const message of result.messages) {
        if (message.source?.kind === 'superjarvis-shell' || message.id?.startsWith('sj-shell:')) continue;
        if (message.source?.kind === 'skill-invocation' && !skillAllowed(binding.policy, message.source.name)) continue;
        // A restored inbox can still contain an update from the old preset.
        if (message.source?.kind === 'agent-instructions' && (!boundary ||
          !await checkedInstructions(boundary, binding, this.config.instanceId, message.source, payload.messages.some(item => item.id === message.id)))) continue;
        messages.push(message);
      }
      if (this.lifecycleStopping) return { kind: 'reject' };
      const revoked = new Set(this.journal.revokedRequests(binding.id).map(id => original.messageId(id)));
      if (payload.messages.length && payload.messages.every(message => revoked.has(message.id))) return { kind: 'reject' };
      const admitted = messages.filter(message => !revoked.has(message.id));
      // Join the next real step without waking an idle Worker or changing
      // the static prompt. The Session event acknowledges committed notices.
      if (this.bindings.get(binding.id) !== binding || !this.isCurrent()) return { kind: 'reject' };
      appendShellEvidence(binding, this.shell, admitted, payload.step);
      return { ...result, messages: admitted };
    }, { prepend: true }));
    if (!descendant) {
      binding.disposers.push(scope.systemPrompt.section({ name: namespace + '-policy', order: 9999, interpolate: false,
        text: context => (context[preparedAssembly]?.policy ?? binding.policy).prompt }));
      binding.disposers.push(scope.systemPrompt.section({ name: namespace + '-assigned-skills', order: 9998, interpolate: false,
        text: context => (context[preparedAssembly]?.surface ?? binding.surface)?.skillText ?? '' }));
    }
    binding.disposers.push(scope.on('system-prompt/assemble', async (_assembly, context, next) => {
      if (context[preparedAssembly]?.binding === binding) return next();
      if (context.signal) await this.admitted(binding, context.signal);
      const policy = await this.policy(binding.parent ?? binding.id, !descendant && context.signal !== undefined);
      if (!samePath(policy.cwd, binding.cwd) && !descendant) throw new Error('Session workspace changed');
      let surface;
      if (context.signal === undefined) {
        const externalSkills = !descendant && policy.role === 'worker' ? await this.loadSelectedSkills(binding.skillScope, policy) : binding.externalSkills;
        surface = compiledSurface(binding, policy, externalSkills);
      } else {
        const turn = agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')?.data.turn;
        if (descendant && binding.assignmentId !== policy.assignmentId || !descendant && binding.requestTurn === turn && binding.assignmentId !== policy.assignmentId) throw new Error('Worker request belongs to an obsolete assignment');
        binding.requestTurn = turn; binding.assignmentId = policy.assignmentId;
        binding.policy = policy;
        await this.refresh(binding, descendant);
        surface = binding.surface;
      }
      // DSH resolves synchronous section/tool providers before this waterfall.
      // Native policy is asynchronous: collect them again only after the real
      // owner snapshot and registrations are ready, using DSH's public assembly
      // path so native tool presentation and ordering are retained. The private
      // per-call snapshot prevents previews from changing a running request.
      const assembly = await scope.systemPrompt.assemble({ ...context, [preparedAssembly]: { binding, policy, surface } });
      const allowed = context.signal === undefined ? new Set([...policy.allowedTools, ...(descendant ? [] : policy.tools).map(tool => tool.name)]) : binding.effective;
      if (context.signal === undefined && !binding.nativeFileAccess?.()) allowed.delete('research_propose_candidate');
      return { ...assembly,
        // A registered complete section would restore the pre-waterfall text.
        // Enforce the same sole-section semantics after asynchronous sampling.
        sections: !descendant && policy.complete ? [{ name: namespace + '-policy',
          text: policy.prompt, interpolate: false }] : assembly.sections,
        tools: assembly.tools.filter(tool => allowed.has(tool.name)).sort(byName).map(tool => binding.role === 'orchestrator' && tool.name === 'job_output'
          ? { ...tool, description: tool.description + ' Inspect with wait: false or omit wait. For a brief wait set timeout_ms <= 5000. Completion arrives automatically. End the turn instead of polling.' }
          : tool) };
    }, { prepend: true }));
    binding.disposers.push(scope.on('agent/request', ({ signal }, next) =>
      this.prepareRequest(binding, signal, next), { prepend: true }));
    const skills = scope.inject(['skills'], child => { binding.skillScope = child; binding.skillSignature = undefined; this.refreshSkills(binding); });
    binding.disposers.push(() => skills.dispose()); await skills;
    await this.refresh(binding, descendant);
  }
  routed(agent) {
    try {
      const presets = this.ctx.get('agentPresets'), projections = this.ctx.get('sessionProjections');
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session) : projections?.stateOf?.(agent.session, 'agentPreset');
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET;
    } catch { return false; }
  }
  async authorizeRequest(binding, signal) {
    this.capabilityAdmission();
    const gate = this.operationGate, policy = binding.policy, assignment = binding.assignmentId;
    if (policy.routerStopCandidate !== undefined &&
        (policy.routerStopCandidate !== true || binding.role !== 'orchestrator' ||
          !Number.isSafeInteger(policy.routerRequestSeq) || policy.routerRequestSeq < 1 ||
          typeof policy.routerRequestId !== 'string' || !policy.routerRequestId ||
          typeof policy.routerNativeRequestId !== 'string' || !policy.routerNativeRequestId))
      throw new Error('无法确认本次模型请求的授权。');
    const stopCandidate = binding.role === 'orchestrator' && policy.routerStopCandidate === true;
    // A scoped Router stop candidate still records attribution on logs/tools, but must not bind the target ticket's stop fence as its own model-request lock.
    const ticketId = stopCandidate ? undefined : (policy.ticketId ?? policy.attribution?.ticketId);
    const assignmentId = stopCandidate ? undefined : (assignment ?? policy.attribution?.assignmentId);
    const sessionId = binding.parent ?? binding.id;
    const check = () => {
      this.capabilityAdmission();
      signal?.throwIfAborted();
      if (gate !== this.operationGate || this.bindings.get(binding.id) !== binding ||
          binding.assignmentId !== assignment || binding.policy !== policy ||
          binding.parent && this.bindings.get(binding.parent)?.assignmentId !== assignment)
        throw new Error('任务已变化，未发送模型请求。');
    };
    // Capture all four revisions before waiting for delivery, policy or owner IPC.
    const permit = gate?.openRequest({ sessionId, ticketId, assignmentId, role: binding.role, signal });
    try {
      if (gate && (!permit?.id || !permit.consumePermit)) throw new Error('无法核实本次模型请求的授权。');
      await this.admitted(binding, signal);
      check();
      await this.verifyInvocation(binding, 'request', undefined, signal, permit?.id, permit);
      check();
      permit?.check(true);
      if (permit) return { signal, permit, check };
    } catch (error) { permit?.finish(); throw error; }
  }
  async prepareRequest(binding, signal, next) {
    binding.pendingRequest?.permit.finish();
    binding.pendingRequest = undefined;
    const request = await this.authorizeRequest(binding, signal);
    try {
      const result = await next();
      this.capabilityAdmission();
      request?.check();
      request?.permit.check(true);
      if (request) binding.pendingRequest = request;
      return result;
    } catch (error) { request?.permit.finish(); throw error; }
  }
  async *sendRequest(binding, options, next) {
    // Auxiliary calls don't go through agent/request and must never borrow a
    // prepared model send. Every retry must obtain its own authorization.
    const request = options.purpose ? await this.authorizeRequest(binding, options.signal) : binding.pendingRequest;
    if (!request) throw new Error('无法确认本次模型请求属于当前任务。');
    if (binding.pendingRequest === request) binding.pendingRequest = undefined;
    let iterator, done = false;
    try {
      if (request.signal !== options.signal || options.sessionId !== binding.id)
        throw new Error('无法确认本次模型请求属于当前任务。');
      const first = request.permit.consumePermit(() => {
        request.check();
        iterator = next()[Symbol.asyncIterator]();
        return iterator.next();
      });
      for (let step = await first; !(done = step.done); step = await iterator.next()) yield step.value;
    } finally {
      request.permit.finish();
      if (!done) await iterator?.return?.();
    }
  }
  // An explicit background job may return its id before the shell finishes
  // preparation. Retain admission only for that live job until spawn or settlement.
  shellOperation(binding, execution) {
    const { assignmentId, policy: { ticketId } } = binding;
    const environment = this.environment;
    const { name: tool, signal } = execution;
    const permit = this.operationGate.open({ sessionId: binding.parent ?? binding.id, ticketId, assignmentId, tool, signal });
    if (!permit) return;
    if (typeof permit.id !== 'string' || !permit.id) {
      permit.finish();
      throw new Error('Invalid Worker shell operation identity');
    }
    let closed = false, attempted = false, pending;
    const finish = () => {
      if (closed) return;
      closed = true;
      if (pending) {
        this.pendingShellLaunches.delete(pending);
        signal.removeEventListener('abort', finish);
      }
      permit.finish();
    };
    const check = starting => {
      signal.throwIfAborted();
      if (closed || this.environment !== environment || this.bindings.get(binding.id) !== binding || binding.assignmentId !== assignmentId ||
          binding.policy.ticketId !== ticketId || !binding.effective.has(tool))
        throw new Error('Native shell operation no longer belongs to the current Worker');
      const result = permit.check(starting);
      if (result && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new Error('Native shell admission must be synchronous');
      }
      if (result === false) throw new Error('Native shell operation was refused');
    };
    return {
      id: permit.id,
      fullPolicy: permit.fullPolicy,
      accept: permit.accept,
      check,
      launch: (start, method, attempt) => {
        // Consume the single attempt before calling into a potentially
        // reentrant provider. A repeat cannot certify the first never ran.
        if (attempted) throw new Error('Native shell startup was already attempted');
        attempted = true;
        try {
          let starting = false;
          try {
            // spawnTerminal returns a promise. A changed route cannot borrow
            // an ordinary shell permit or request a second authorization.
            if (method !== 'spawn') throw new Error('Native shell operation cannot switch to an asynchronous terminal');
            this.capabilityAdmission();
            const launch = () => {
              check(true);
              starting = true;
              return start();
            };
            return permit.lock ? permit.lock(launch) : launch();
          }
          catch (error) { if (!starting) attempt?.deniedBeforeSpawn(); throw error; }
        } finally { finish(); }
      },
      complete: result => {
        if (closed) return;
        const value = result?.value;
        try {
          if (signal.aborted || result?.isError || value?.kind !== 'background' || !value.jobId) return;
          const registration = binding.agent.session.snapshotEvents().findLast(event => event.type === 'job/registered'
            && event.data.owner === binding.id && event.data.jobId === value.jobId)?.data;
          if (registration?.kind !== tool || !registration.toolCall || registration.toolCall.callId !== execution.callId ||
              registration.toolCall.rootCallId !== execution.rootCallId) return;
          const key = JSON.stringify([binding.id, value.jobId, registration.startedAt]);
          const registry = this.ctx.get('jobs');
          if (this.pendingShellLaunches.has(key) || !registry?.list(binding.id).some(job =>
            job.owner === binding.id && job.id === value.jobId && job.startedAt === registration.startedAt &&
            job.kind === tool && job.status === 'running')) return;
          pending = key;
          this.pendingShellLaunches.set(key, finish);
          signal.addEventListener('abort', finish, { once: true });
        } finally { if (!pending) finish(); }
      },
    };
  }
  async verifyInvocation(binding, operation, toolName, signal, operationId, shell) {
    const sessionId = binding.parent ?? binding.id;
    const assignment = binding.assignmentId;
    const matchesRequest = routerRequestMatcher(binding.policy);
    const assertRouter = policy => {
      if (!matchesRequest(policy))
        throw new Error('分派请求已变化，已停止处理之前的请求。');
    };
    if (operationId && !shell?.fullPolicy) {
      // Only native Worker shells can use this lookup. A full policy from an
      // older owner cannot be mistaken for a response to this invocation.
      const fresh = await this.owner('policy', { sessionId, bind: false, operationId, toolName }, signal);
      if (fresh?.operationId !== operationId || fresh.sessionId !== sessionId || fresh.role !== 'worker' ||
          fresh.ticketId !== binding.policy.ticketId || fresh.assignmentId !== assignment || !Array.isArray(fresh.allowedTools))
        throw new Error('Worker request belongs to an obsolete assignment');
      if (!fresh.allowedTools.includes(toolName)) throw new Error('Tool is outside the current organization or delegated capability');
    } else {
      const fresh = await this.policy(sessionId);
      assertRouter(fresh);
      if (binding.role === 'worker' && binding.assignmentId !== fresh.assignmentId) throw new Error('Worker request belongs to an obsolete assignment');
      if (toolName && !fresh.allowedTools.includes(toolName) && !fresh.tools.some(tool => tool.name === toolName && (!binding.parent || toolName === this.credentials?.tool.name))) throw new Error('Tool is outside the current organization or delegated capability');
    }
    // For gated file tools, check the file boundary here. The operation check
    // needs the single-use id opened by executeWorkerTool for each launch.
    const gatedFile = this.operationGate && operation === 'tool' && binding.fileDefinitions?.has(toolName);
    const receipt = await this.owner('authorize', { sessionId, operation, toolName, ...(assignment && { invocationAssignment: assignment }),
      ...(gatedFile && { fileInvocation: { assignmentId: assignment, nativeFileAccess: binding.nativeFileAccess() } }),
      ...(operationId && { operationId }) }, signal);
    shell?.accept?.(receipt);
    signal?.throwIfAborted();
    assertRouter(binding.policy);
    if (binding.role === 'worker' && (binding.assignmentId !== assignment || this.bindings.get(binding.id) !== binding ||
        toolName && !binding.effective.has(toolName))) throw new Error('Worker authorization changed during admission');
  }
  refreshSkills(binding) {
    const reserved = [...(binding.policy.reserved ?? [])].sort();
    const signature = nativeHash([binding.policy.promptRevision, binding.policy.skillContext, binding.policy.skills, binding.policy.skillDirectory, reserved]);
    if (!binding.skillScope || binding.skillSignature === signature) return;
    binding.skillSignature = undefined;
    for (const dispose of binding.skills.splice(0)) dispose();
    binding.skills.push(binding.skillScope.skills.registerProvider(control => organizationSkillProvider(binding.skillScope, control,
      { ...this.config, skillDirectory: binding.policy.skillDirectory }, true, binding.policy.reserved)));
    for (const skill of binding.parent ? [] : binding.policy.skills) binding.skills.push(binding.skillScope.skills.register({ name: skill.name,
      description: skill.description, content: skill.content, source: 'runtime',
      ...(skill.resourceDirectory ? { resourceBase: { kind: 'directory', path: skill.resourceDirectory } } : {}) }));
    binding.skillSignature = signature;
  }
  async loadSelectedSkills(scope, policy) {
    const result = [];
    for (const name of [...(policy.selectedSkills ?? [])].sort()) {
      const skill = await scope.skills.get(name, { cwd: policy.skillDirectory, scope: scopeOf(scope), signal: this.lifetime.signal });
      if (!skill?.invocation.modelInvocable) throw new Error(`Worker skill ${name} is unavailable`);
      result.push({ name, content: skill.content, ...(skill.resourceBase?.kind === 'directory' ? { directory: realpathSync.native(skill.resourceBase.path) } : {}) });
    }
    return result;
  }
  concludeReport(binding, assignmentId, execution, result) {
    const completed = result?.terminal_completion, { agent, policy, id } = binding;
    if (execution.signal.aborted || completed?.outcome === 'stopped') return 'cancelled';
    if (result?.isError || result?.reported !== true) return 'not_reported';
    if (!completed && ownerReasons.has(result.concludeSkippedReason)) return result.concludeSkippedReason;
    if (result.department_wait) return 'department_wait';
    if (result.attention) return 'attention_required';
    if (!completed || completed.outcome !== 'completed' || execution.arguments.state !== 'ready') return 'non_terminal';
    if (execution.parent || execution.agent !== agent || binding.parent || binding.role !== 'worker' ||
        this.bindings.get(id) !== binding) return 'invalid_worker';
    if (!assignmentId || !policy.ticketId || completed.ticket_id !== policy.ticketId || assignmentId !== completed.assignment_id ||
        assignmentId !== binding.assignmentId || policy.assignmentId !== assignmentId) return 'assignment_mismatch';
    return this.concludeToolTurn(binding, execution, 'orchestrator_report');
  }
  concludeToolTurn(binding, execution, name) {
    const { agent, id } = binding;
    if (binding.toolInvocations?.get(execution.callId) !== name) return 'invalid_invocation';
    if (this.lifecycleStopping || this.closed || this.closing || !this.isCurrent()) return 'inactive_host';
    if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length) return 'pending_messages';
    if (typeof execution.concludeTurn !== 'function') return 'conclude_unavailable';
    const events = agent.session.snapshotEvents();
    const index = events.findLastIndex(event => ['assistant/message', 'turn/end', 'step/end', 'step/start'].includes(event.type));
    const response = events[index];
    if (response?.type !== 'assistant/message') return 'missing_response';
    if (response.data.interrupted) return 'cancelled';
    const calls = response.data.message.content.filter(block => block.type === 'tool-call');
    if (binding.role === 'worker') {
      // Worker completion requires a quiet workspace, including lazily scheduled siblings.
      const last = calls.at(-1);
      if (binding.toolInvocations.size !== 1 || last?.id !== execution.callId || last.name !== name) return 'pending_same_batch';
      const settled = new Set(events.slice(index + 1).filter(event => event.type === 'tool/result').map(event => event.data.message.toolCallId));
      if (calls.slice(0, -1).some(call => !settled.has(call.id))) return 'pending_same_batch';
    } else {
      if (response.data.turn !== binding.requestTurn ||
          !calls.some(call => call.id === execution.callId && call.name === name)) return 'invalid_invocation';
      if (name === 'orchestrator_reply' && !acceptedReview(events, response.data.turn, execution.arguments.ticket_id))
        return 'non_terminal';
    }
    // Claimed inputs remain in the deduplication set after their user messages have been committed.
    const claimed = new Set(binding.inFlightInputs);
    for (let i = index - 1; i >= 0 && claimed.size; i--) if (events[i].type === 'user/message') claimed.delete(events[i].data.id);
    if (claimed.size || this.journal.deliveries(id).some(row => !['acknowledged', 'revoked'].includes(row.state))) return 'pending_messages';
    const owners = this.backgroundOwners(id);
    for (const child of this.bindings.values()) if (child.parent === id) {
      if (child.agent.status !== 'idle' || child.agent.inbox.nextStep.length || child.agent.inbox.nextTurn.length) return 'active_child';
      owners.add(child.id);
    }
    if (this.uncertainBackground(owners).length) return 'uncertain_background_job';
    for (const registry of new Set([...this.backgroundServices.get('jobs'), this.ctx.get('jobs')].filter(Boolean))) {
      for (const owner of owners) if (registry.list(owner).some(job => job.owner === owner && ['running', 'stopping'].includes(job.status))) return 'active_background_job';
    }
    // DSH snapshots this marker on the producing execution's successful result.
    // Its loop holds it pending until ALL siblings settle, even if the last read
    // fails. A blocked result loses the marker. Marking a finished call is too late.
    execution.concludeTurn();
  }
  async refresh(binding, descendant = false) {
    const { scope, agent, policy } = binding;
    try {
      this.refreshSkills(binding);
      // Keep the existing restriction during discovery. Resolve actual tool identities and
      // replace their registrations synchronously only after the last asynchronous lookup.
      const skillScope = binding.skillScope;
      const externalSkills = binding.role === 'worker' && !descendant ? await this.loadSelectedSkills(skillScope, policy) : binding.externalSkills;
      if (binding.policy !== policy || this.bindings.get(binding.id) !== binding || binding.skillScope !== skillScope)
        throw new Error('Session changed while resolving skills');
      binding.externalSkills = externalSkills;
      const surface = binding.surface = compiledSurface(binding, policy, externalSkills);
      binding.restriction?.(); binding.restriction = undefined;
      const inherited = new Map(policy.allowedTools.flatMap(name => {
        const definition = scope.tools.get(name, scopeParentOf(agent)); return definition ? [[name, definition]] : [];
      }));
      // DSH registers subagent and some other capabilities on the Agent itself.
      // restrict() can name inherited tools only; a local tool needs the same
      // role ceiling at the schema and execution boundaries without inventing
      // a registry entry or treating our file aliases as additional authority.
      const local = new Map(policy.allowedTools.flatMap(name => {
        if (binding.ownedToolNames?.has(name)) return [];
        const definition = scope.tools.get(name, agent);
        return definition && definition !== inherited.get(name) ? [[name, definition]] : [];
      }));
      const available = new Map([...inherited, ...local]);
      const nativeFiles = binding.role === 'worker' ? [...inherited].filter(([name]) => fileTools.has(name)) : [];
      const hasFilePair = ['read', 'write'].every(name => nativeFiles.some(([file]) => file === name));
      const business = surface.tools.filter(tool => descendant ? tool.name === this.credentials?.tool.name : tool.name !== 'research_propose_candidate' || hasFilePair);
      binding.effective = new Set([...available.keys(), ...business.map(tool => tool.name)]);
      const assignmentId = policy.assignmentId;
      const { routerRequestSeq, routerRequestId, routerNativeRequestId, attribution } = policy;
      const signature = nativeHash([surface.signature, [...available.keys()].sort(), nativeFiles.map(([name]) => name).sort(),
        assignmentId, routerRequestSeq, routerRequestId, routerNativeRequestId, attribution]);
      if (signature !== binding.toolSignature || nativeFiles.some(([name, definition]) => binding.fileDefinitions?.get(name) !== definition)) {
        const matchesRequest = routerRequestMatcher(policy);
        binding.toolSignature = undefined;
        for (const dispose of [...binding.toolDisposers.splice(0), ...binding.fileDisposers.splice(0)]) dispose();
        binding.ownedToolNames = new Set([...business.map(tool => tool.name), ...nativeFiles.map(([name]) => name)]);
        const nativeFileAccess = () => !!assignmentId && assignmentId === binding.assignmentId
          && !binding.parent && ['read', 'write'].every(name => nativeFiles.some(([file]) => file === name)
            && scope.tools.get(name, scopeParentOf(agent)));
        binding.nativeFileAccess = nativeFileAccess;
        for (const definition of business) binding.toolDisposers.push(scope.tools.register({ ...definition,
          execute: async (args, execution) => { this.capabilityAdmission(); execution.signal?.throwIfAborted();
            if (definition.name === this.credentials?.tool.name) {
              this.lifecycleAdmission();
              if (this.bindings.get(binding.id) !== binding || binding.assignmentId !== assignmentId || execution.agent !== agent ||
                  !binding.effective.has(definition.name) || binding.toolInvocations?.get(execution.callId) !== definition.name)
                throw new Error('Credential lookup requires the current invocation');
              return this.credentials.lookup(args);
            }
            if (definition.name === 'run_model_verification') {
              const tool = definition.name, ticketId = binding.policy.ticketId;
              const assertCurrent = () => {
                this.lifecycleAdmission(); this.capabilityAdmission(); execution.signal.throwIfAborted();
                if (binding.parent || binding.role !== 'worker' || this.bindings.get(binding.id) !== binding ||
                    binding.assignmentId !== assignmentId || binding.policy.ticketId !== ticketId ||
                    !binding.effective.has(tool) || execution.agent !== agent || binding.toolInvocations?.get(execution.callId) !== tool)
                  throw new Error('Model verification Worker changed');
              };
              assertCurrent();
              const permit = this.operationGate?.open({ sessionId: binding.id, ticketId, assignmentId, tool,
                signal: execution.signal, acceptanceId: args?.acceptance_id, assertCurrent });
              if (!permit) throw new Error('Model verification requires the current host protocol');
              try {
                return await this.owner('tool', { sessionId: binding.id, name: tool, args, assignmentId, operationId: permit.id }, execution.signal);
              } finally { permit.finish(); }
            }
            const draft = definition.name === 'research_propose_candidate';
            if (!matchesRequest(binding.policy))
              throw new Error('分派请求已经变化，请重新核对。');
            // Preserve the existing owner callback's invocation token slot.
            // Diagnostic attribution never substitutes for the live sequence.
            const invocation = routerRequestSeq === undefined ? assignmentId && { assignmentId }
              : { assignmentId: 'router-request:' + routerRequestSeq, routerRequestSeq, routerRequestId, attribution };
            const turn = binding.requestTurn;
            const result = await this.owner('tool', { sessionId: binding.id, name: definition.name, args, ...invocation,
              ...((draft || definition.name === 'orchestrator_report') && nativeFileAccess() && { nativeFileAccess: true }) }, execution.signal);
            if (definition.name === 'orchestrator_report') {
              const concludeSkippedReason = this.concludeReport(binding, assignmentId, execution, result);
              if (concludeSkippedReason) return { ...result, concludeSkippedReason };
            } else if (binding.role === 'orchestrator' && binding.id.startsWith('router/') &&
                !binding.parent && !execution.parent && execution.agent === agent && !execution.signal.aborted &&
                this.bindings.get(binding.id) === binding && routerRequestSeq !== undefined &&
                binding.requestTurn === turn && matchesRequest(binding.policy) &&
                terminalRouterReceipt(definition.name, args, result)) {
              this.concludeToolTurn(binding, execution, definition.name);
            }
            if (draft) {
              this.capabilityAdmission(); execution.signal?.throwIfAborted();
              if (!nativeFileAccess()) throw new Error('Research draft Worker file access changed');
            }
            return result; } }));
        for (const [name, definition] of nativeFiles) binding.fileDisposers.push(scope.tools.register({ ...definition,
          execute: async (args, execution) => {
            this.capabilityAdmission(); execution.signal?.throwIfAborted();
            const sessionId = binding.parent ?? binding.id, ticketId = binding.policy.ticketId;
            const gate = this.operationGate;
            const write = name === 'write' || name === 'edit';
            const document = binding.policy.documentOnly;
            const path = document && write ? checkDocumentWrite(binding.cwd, args?.file_path)
              : gate && write ? protectedWritePath(binding.cwd, args?.file_path) : undefined;
            const operationGate = gate && write ? { open: input => gate.open({ ...input, path }) } : gate;
            const authorize = () => this.owner('authorize', { sessionId, operation: 'tool', toolName: name,
              fileInvocation: { assignmentId, nativeFileAccess: nativeFileAccess() } }, execution.signal);
            if (!operationGate) await authorize();
            this.capabilityAdmission(); execution.signal?.throwIfAborted();
            if (!scope.tools.get(name, scopeParentOf(agent))) throw new Error('Native tool is restricted outside this instance');
            return executeWorkerTool({ scope, definition, name, args, execution, workspace: binding.cwd,
              instanceId: this.config.instanceId, ticketId, assignmentId, sessionId, operationGate,
              authorizeOperation: operationId => this.owner('authorize', { sessionId, operation: 'tool', toolName: name,
                invocationAssignment: assignmentId, operationId }, execution.signal),
              readRoots: [binding.policy.skillDirectory, ...binding.policy.skills.flatMap(skill => skill.resourceDirectory ? [skill.resourceDirectory] : [])],
              materialRoot: join(this.config.stateDir, 'task-material-pulls'),
              authorizeMaterial: async materialPath => {
                if (binding.parent || !assignmentId || binding.assignmentId !== assignmentId || !binding.effective.has('orchestrator_fetch')
                  || !binding.effective.has(name) || scope.tools.get(name, scopeParentOf(agent)) !== definition)
                  throw new Error('Native material read requires the original Worker');
                const permission = await this.owner('authorize', { sessionId: binding.id, operation: 'tool', toolName: name,
                  fileInvocation: { assignmentId, materialPath, nativeFileAccess: nativeFileAccess() } }, execution.signal);
                if (permission?.materialRead !== true || assignmentId !== binding.assignmentId || !binding.effective.has(name)
                  || scope.tools.get(name, scopeParentOf(agent)) !== definition) throw new Error('Current material read was not confirmed');
              },
              skills: binding.externalSkills, authorizeImage: authorize, check: () => {
                this.capabilityAdmission(); execution.signal?.throwIfAborted();
                if (document !== binding.policy.documentOnly || document && write && checkDocumentWrite(binding.cwd, args?.file_path) !== path)
                  throw new Error('这次文档工作的目录或权限已变化。');
                if (gate && (this.operationGate !== gate || this.bindings.get(binding.id) !== binding ||
                    write && path !== protectedWritePath(binding.cwd, args?.file_path) ||
                    binding.policy.ticketId !== ticketId || binding.assignmentId !== assignmentId ||
                    !binding.effective.has(name) || scope.tools.get(name, scopeParentOf(agent)) !== definition))
                  throw new Error('Native file operation no longer belongs to the current Worker');
                if (name === 'read_image' && (!assignmentId || binding.assignmentId !== assignmentId
                  || !binding.effective.has(name) || scope.tools.get(name, scopeParentOf(agent)) !== definition))
                  throw new Error('Current assignment or native image permission changed');
              } });
          } }));
        binding.fileDefinitions = new Map(nativeFiles);
        binding.toolSignature = signature;
      }
      binding.restriction = scope.tools.restrict({ allow: [...inherited.keys()].filter(name => !nativeFiles.some(([file]) => file === name)) });
    } catch (error) {
      if (binding.policy === policy && this.bindings.get(binding.id) === binding) {
        binding.effective = new Set();
        binding.restriction?.();
        binding.restriction = scope.tools.restrict({ allow: [] });
      }
      throw error;
    }
  }
  async decorateDescendant(agent) {
    if (this.bindings.has(agent.id)) return;
    let id = agent.session.header.parentSession, owner;
    for (let depth = 0; id && depth < 8; depth++) {
      const binding = this.bindings.get(id);
      if (binding?.role === 'worker') { owner = binding; break; }
      id = this.ctx.agents.get(id)?.session.header.parentSession;
    }
    if (!owner) return;
    const cwd = agent.session.header.cwd ?? owner.cwd;
    if (!samePath(cwd, owner.cwd)) throw new Error('Subagent workspace differs from its owning Worker Session');
    const binding = { id: agent.id, parent: owner.parent ?? owner.id, role: 'worker', cwd: agent.session.header.cwd ?? owner.cwd,
      agent, scope: agent.ctx, policy: owner.policy, waiters: new Set(), inFlightInputs: new Set(), disposers: [], toolDisposers: [], fileDisposers: [], ownedToolNames: new Set(), skills: [], externalSkills: owner.externalSkills };
    binding.assignmentId = this.journal.session(agent.id)?.assignmentId ?? owner.assignmentId;
    this.journal.bind({ id: binding.id, role: binding.role, cwd: realpathSync.native(cwd), parent: binding.parent, assignmentId: binding.assignmentId });
    this.bindings.set(agent.id, binding);
    nativeOwners.set(agent, { host: this });
    await this.decorate(binding, true);
  }
  async decoratePublished(agent) {
    const existing = this.bindings.get(agent.id);
    if (existing?.agent === agent) return;
    if (existing) await this.disposeBinding(existing, false);
    const previous = this.journal.session(agent.id), trusted = this.trusted.get(agent.id);
    if (!previous && !trusted) return this.decorateDescendant(agent);
    const claim = nativeOwners.get(agent);
    if (claim && claim.host !== this && !claim.host.closed) throw new Error('DSH Session still belongs to another active native owner');
    if (previous?.parent) {
      const parent = this.journal.session(previous.parent) ?? this.trusted.get(previous.parent);
      const lineage = agent.session.header.parentSession;
      if (!parent || parent.role !== 'worker' || parent.parent ||
        lineage !== previous.parent && this.journal.session(lineage)?.parent !== previous.parent) throw new Error('Persisted subagent has no verified Worker ancestry');
      const policy = await this.policy(previous.parent);
      if (policy.role !== 'worker' || !samePath(previous.cwd, policy.cwd) || !samePath(agent.session.header.cwd, previous.cwd)) throw new Error('Persisted subagent does not match its actual Worker owner');
      const binding = { id: agent.id, parent: previous.parent, role: 'worker', cwd: previous.cwd, agent, scope: agent.ctx, policy,
        assignmentId: previous.assignmentId, waiters: new Set(), inFlightInputs: new Set(), disposers: [], toolDisposers: [], fileDisposers: [], ownedToolNames: new Set(), skills: [], externalSkills: [] };
      this.bindings.set(agent.id, binding); nativeOwners.set(agent, { host: this });
      try {
        await this.decorate(binding, true);
        // Descendants have their own Session histories but do not send a
        // restored event to the parent ticket's owner.
        this.shell.restore(agent.id, agent.session.snapshotEvents());
        claim?.release?.();
      }
      catch (error) { this.bindings.delete(agent.id); throw error; }
      return;
    }
    const policy = await this.policy(agent.id);
    const record = previous ?? trusted;
    if (record.role !== policy.role || !samePath(record.cwd, policy.cwd) || !samePath(agent.session.header.cwd, policy.cwd) ||
      trusted && trusted.ticketId !== policy.ticketId) throw new Error('Published Session does not match its verified organization owner');
    const binding = { id: agent.id, role: policy.role, cwd: realpathSync.native(policy.cwd), agent, scope: agent.ctx, policy,
      assignmentId: policy.assignmentId, waiters: new Set(), inFlightInputs: new Set(), disposers: [], toolDisposers: [], fileDisposers: [], ownedToolNames: new Set(), skills: [], externalSkills: [] };
    this.journal.bind({ id: binding.id, role: binding.role, cwd: binding.cwd });
    this.bindings.set(agent.id, binding); nativeOwners.set(agent, { host: this });
    try {
      await this.decorate(binding); claim?.release?.();
      // Preserve original Sessions' activation-time RetryHealth restoration on
      // the same durable sequence as subsequent native events. Capture and
      // append synchronously; the owner excludes descendant Sessions.
      binding.restoredSeq = this.record({ kind: 'restored', sessionId: agent.id, status: agent.status,
        inboxEmpty: !agent.inbox.nextStep.length && !agent.inbox.nextTurn.length && !binding.inFlightInputs.size,
        ...(binding.role === 'orchestrator' && agent.status === 'idle' && !binding.inFlightInputs.size &&
          (agent.inbox.nextStep.length || agent.inbox.nextTurn.length) && { inboxClaimsEmpty: true }),
        ...(this.passiveReviewInbox(binding) && { passiveReviewInbox: true }),
        events: agent.session.snapshotEvents() });
    }
    catch (error) { this.bindings.delete(agent.id); throw error; }
  }
  clearRouterActivity(sessionId) {
    for (const id of sessionId === undefined ? this.routerActivity.keys() : [sessionId]) {
      clearTimeout(this.routerActivity.get(id)?.timer);
      this.routerActivity.delete(id);
    }
  }
  recordRouterActivity(sessionId) {
    if (!this.attached || this.closed || this.closing || this.lifecycleStopping || !this.isCurrent() ||
        typeof sessionId !== 'string' || !sessionId.startsWith('router/')) return;
    const now = performance.now(), previous = this.routerActivity.get(sessionId);
    if (previous && now < previous.next) {
      // Keep one trailing ping for the whole burst, even if no further frames arrive.
      if (!previous.timer) {
        previous.timer = setTimeout(() => {
          previous.timer = undefined;
          this.recordRouterActivity(sessionId);
        }, Math.ceil(previous.next - now));
        previous.timer.unref();
      }
      return;
    }
    // An arriving frame can beat a due timer on a busy event loop.
    clearTimeout(previous?.timer);
    if (this.journal?.session(sessionId)?.role !== 'orchestrator') return;
    this.routerActivity.set(sessionId, { next: now + routerActivityIntervalMs });
    void this.owner('activity', { sessionId }).catch(() => {});
  }
  record(event) {
    // Progress is useful only to the current watchdog. Never queue it for replay.
    if (event.kind === 'activity') return this.recordRouterActivity(event.sessionId);
    if (this.closed || !this.journal?.session(event.sessionId)) return;
    if (event.kind === 'disposed') this.clearRouterActivity(event.sessionId);
    if (event.kind === 'status' && event.status === 'idle') {
      const binding = this.bindings.get(event.sessionId);
      if (binding?.pendingRequest) {
        binding.pendingRequest.permit.finish();
        binding.pendingRequest = undefined;
      }
    }
    if (event.kind === 'status' && event.status === 'running') {
      const deliveryMessageId = this.bindings.get(event.sessionId)?.inserting;
      if (deliveryMessageId) event = { ...event, deliveryMessageId };
    }
    if (event.kind === 'event' && event.event.type === 'job/settled' && event.event.data.owner === event.sessionId)
      this.pendingShellLaunches.get(JSON.stringify([event.sessionId, event.event.data.jobId, event.event.data.startedAt]))?.();
    const seq = this.journal.append(event.kind === 'error' ? { ...event, error: errorValue(event.error) } : event);
    if (event.kind === 'restored') this.shell?.restore(event.sessionId, event.events);
    if (event.kind === 'event') this.shell?.observe(event.sessionId, [event.event]);
    void this.pump();
    return seq;
  }
  async pump() {
    if (!this.attached || this.closed || this.pumping) return this.pumping;
    this.pumping = (async () => {
      for (;;) {
        const page = this.journal.events(this.cursor);
        if (!page.length) return;
        for (const row of page) {
          const ack = await this.owner('event', row);
          if (ack?.cursor < row.seq) throw new Error('Native event was not committed by its owner');
          this.cursor = row.seq;
        }
      }
    })().catch(() => {
      if (!this.closed && this.isCurrent()) { clearTimeout(this.retry); this.retry = setTimeout(() => { void this.pump(); }, 1000); this.retry.unref?.(); }
    }).finally(() => { this.pumping = undefined; });
    return this.pumping;
  }
  async stageDelivery({ id, input }) {
    this.capabilityAdmission();
    const binding = this.binding(input.sessionId);
    await this.reconcileAdmissions(binding);
    const policy = await this.policy(input.sessionId);
    this.capabilityAdmission();
    if (this.journal.delivery(id)?.state !== 'acknowledged') verifyRouterDelivery(policy, input);
    const row = this.journal.stage(id, input, admissionAuthority(policy));
    if (row.state === 'revoked') throw new Error('Native delivery was revoked');
    if (row.state === 'acknowledged') return row;
    if (row.state === 'awaiting-owner') return row;
    await this.owner('authorize', { sessionId: input.sessionId, operation: 'delivery' });
    // AgentDelivery's two synchronous callbacks bracket the actual steer/followup,
    // not its history read or persistence flush. Only this call can claim its wake.
    const message = original.messageId(input.requestId);
    const clear = () => { if (binding.inserting === message) delete binding.inserting; };
    try {
      await this.delivery.send(binding.agent, input.requestId, input.text, input.mode, this.lifetime.signal, () => {
        this.active(); this.capabilityAdmission(); binding.inserting = message;
      }, clear);
    } finally { clear(); }
    const latest = this.journal.delivery(id);
    if (['acknowledged', 'revoked'].includes(latest.state)) return latest;
    const staged = { ...row, state: 'awaiting-owner' }; this.journal.saveDelivery(staged); return staged;
  }
  recordStoppedDelivery(row, receipt) {
    const latest = this.journal.delivery(row.id);
    if (!latest || latest.hash !== row.hash || receipt?.id !== row.id || receipt.hash !== row.hash || receipt.state !== 'cancelled' ||
      typeof receipt.operationId !== 'string' || !receipt.operationId ||
      latest.capabilityStop?.operationId !== receipt.operationId && (this.capabilityHold?.operationId !== receipt.operationId || !this.capabilityHold.frozen)) throw new Error('Native capability cancellation has no matching frozen owner receipt');
    if (!latest.capabilityStop) this.journal.saveDelivery({ ...latest, state: 'revoked', revokedAt: new Date().toISOString(), capabilityStop: receipt });
    const binding = this.bindings.get(latest.input.sessionId); if (binding) this.release(binding);
    return { accepted: true, cancelled: true };
  }
  async commitDelivery({ id, hash }) {
    const row = this.journal.delivery(id);
    if (!row || row.hash !== hash) throw new Error('Unknown native delivery admission');
    if (row.state === 'revoked' && !row.capabilityStop) throw new Error('Unknown native delivery admission');
    if (row.state === 'acknowledged') return { accepted: true };
    const accepted = await this.owner('receipt', { id });
    if (accepted?.state === 'cancelled') return this.recordStoppedDelivery(row, accepted);
    if (!accepted || accepted.hash !== hash || accepted.state !== 'accepted') throw new Error('Owning application did not commit delivery acceptance');
    const eligible = async () => {
      const policy = await this.policy(row.input.sessionId, false, row.input.mode === 'queue' ? row.input.requestId : undefined);
      verifyRouterDelivery(policy, row.input);
      if (row.authority && nativeHash(row.authority) !== nativeHash(admissionAuthority(policy))) {
        await this.revokeDelivery({ id, hash });
        throw new Error('Native input belongs to an obsolete assignment');
      }
      if (!workerQueueDenied(row.input, policy)) return true;
      await this.revokeDelivery({ id, hash });
      return false;
    };
    if (!await eligible()) return { accepted: true, cancelled: true };
    await this.owner('authorize', { sessionId: row.input.sessionId, operation: 'delivery' });
    const binding = this.binding(row.input.sessionId);
    const held = await this.delivery.holds(binding.agent, row.input.requestId);
    // Both history inspection and queue restoration yield to the owner. Its earlier receipt
    // cannot override a cancellation, a new blocker or a revoked mandate during either await.
    const recheck = binding.role === 'worker' && row.input.mode === 'queue' || binding.policy.routerRequestSeq !== undefined;
    if (recheck && !await eligible()) return { accepted: true, cancelled: true };
    if (!held) {
      const current = this.journal.delivery(id);
      if (current.state === 'revoked') {
        if (current.capabilityStop) return this.recordStoppedDelivery(current, await this.owner('receipt', { id }));
        throw new Error('Native delivery was revoked before recovery');
      }
      const messageId = original.messageId(row.input.requestId);
      if (!binding.inFlightInputs.has(messageId)) {
        // A cold-resumed turn may have claimed its inbox just before the crash,
        // before any user/message or model request. Only the actual owner's
        // durable acceptance authorizes restoring that exact immutable input.
        await this.delivery.send(binding.agent, row.input.requestId, row.input.text, row.input.mode, this.lifetime.signal, () => {
          this.active(); this.capabilityAdmission();
          if (this.journal.delivery(id).state === 'revoked') throw new Error('Native delivery was revoked before recovery enqueue');
        });
        if (recheck && !await eligible()) return { accepted: true, cancelled: true };
      }
      const enqueued = binding.agent.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced' &&
        event.data.inserted.some(message => message.id === messageId));
      if (!enqueued) throw new Error('Accepted native delivery has no persisted Session evidence; outcome is unknown');
    }
    const latest = this.journal.delivery(id);
    if (latest.state === 'revoked') {
      if (latest.capabilityStop) return this.recordStoppedDelivery(latest, await this.owner('receipt', { id }));
      throw new Error('Native delivery was revoked before acknowledgement');
    }
    this.journal.saveDelivery({ ...latest, state: 'acknowledged' }); this.release(binding); void this.pump();
    return { accepted: true };
  }
  async revokeDelivery({ id, hash }) {
    const row = this.journal.delivery(id);
    if (!row) return { revoked: false };
    if (row.hash !== hash || row.state === 'acknowledged') throw new Error('Native admission cannot be revoked');
    if (row.state === 'revoked') return { revoked: true };
    const receipt = await this.owner('receipt', { id });
    if (receipt?.state === 'cancelled') { this.recordStoppedDelivery(row, receipt); return { revoked: true }; }
    if (!receipt && this.capabilityHold?.frozen) throw new Error('Unaccepted native admission remains staged while capability execution is frozen');
    if (receipt && receipt.state !== 'revoked') {
      const policy = await this.policy(row.input.sessionId, false, row.input.mode === 'queue' ? row.input.requestId : undefined);
      if (!row.authority || !workerQueueDenied(row.input, policy) && nativeHash(row.authority) === nativeHash(admissionAuthority(policy))) throw new Error('Native admission already has an owner receipt');
    }
    const binding = this.bindings.get(row.input.sessionId), messageId = original.messageId(row.input.requestId);
    const events = binding ? binding.agent.session.snapshotEvents() : (await this.ctx.sessionController.inspect(row.input.sessionId)).events;
    if (events.some(event => event.type === 'user/message' && event.data.id === messageId)) throw new Error('Native input was already read; outcome requires recovery');
    const decision = await this.owner('revokeDelivery', { id, hash, sessionId: row.input.sessionId, ...(row.authority ? { authority: row.authority } : {}),
      ...(receipt?.state === 'accepted' && row.input.mode === 'queue' && { queuedInput: row.input }) });
    if (!decision?.revoked) {
      if (decision?.receipt?.state === 'cancelled') { this.recordStoppedDelivery(row, decision.receipt); return { revoked: true }; }
      throw new Error('Native admission already has an owner receipt');
    }
    if (decision.receipt?.id !== id || decision.receipt.hash !== hash || decision.receipt.state !== 'revoked') throw new Error('Native delivery revocation has no matching owner receipt');
    binding?.agent.inbox.remove(messageId);
    await this.ctx.sessionPersistence.flush();
    const latest = this.journal.delivery(id);
    if (latest.state === 'acknowledged') throw new Error('Native admission was acknowledged before revocation');
    if (latest.state !== 'revoked') this.journal.saveDelivery({ ...latest, state: 'revoked', revokedAt: new Date().toISOString() });
    if (binding) this.release(binding);
    return { revoked: true };
  }
  async reconcileAdmissions(binding) {
    const policy = await this.policy(binding.id);
    for (const row of this.journal.deliveries(binding.id)) {
      if (['acknowledged', 'revoked'].includes(row.state) || !row.authority) continue;
      if (nativeHash(row.authority) !== nativeHash(admissionAuthority(policy))) {
        await this.revokeDelivery({ id: row.id, hash: row.hash });
      } else if (binding.role === 'worker' && row.state === 'awaiting-owner') {
        // The owner may have durably removed the input before the commit RPC
        // arrived. Only its exact receipt can release this Session's admission.
        const receipt = await this.owner('receipt', { id: row.id });
        if (!receipt) continue;
        this.lifecycleAdmission(); this.capabilityAdmission();
        if (receipt.id !== row.id || receipt.hash !== row.hash) throw new Error('Native delivery receipt identity changed');
        if (receipt.state === 'revoked') await this.revokeDelivery({ id: row.id, hash: row.hash });
        else await this.commitDelivery({ id: row.id, hash: row.hash });
      }
    }
  }
  async sourceImage({ sessionId, input }, signal) {
    const binding = this.binding(sessionId);
    await this.owner('authorize', { sessionId, operation: 'tool', toolName: 'orchestrator_eval_read' }, signal);
    const source = await this.owner('sourceContext', { sessionId, triggerId: input.trigger.id }, signal);
    this.capabilityAdmission(); signal?.throwIfAborted();
    if (nativeHash(source.trigger) !== nativeHash(input.trigger) || !samePath(source.deployment.stateDir, input.stateDir)) throw new Error('Source image context does not match its actual owner');
    const registry = new original.SourceRegistry(() => source.settings), releases = [];
    try {
      releases.push(registry.register(original.githubKind), registry.register(original.feishuKind));
      const context = registry.threadContext(source.trigger);
      if (!context) throw new Error('Source image reader is unavailable');
      const commands = new original.Commands(() => source.deployment, decodeEnvironment(source.environment), signal);
      return await context.image(binding.agent, commands, input.message, input.imageKey, input.stateDir, signal);
    } finally { for (const release of releases.reverse()) release(); }
  }
  async dispatch(method, input, signal) {
    this.active();
    // Keep receipts, cancellation and persistence callable while the business
    // owner drains; a stopping generation cannot start another execution.
    if (['ensure', 'deliver', 'reconcileDeliveries', 'probe', 'runPrepare', 'prepareTicketWorkspace', 'readSourceImage'].includes(method)) {
      this.lifecycleAdmission(); signal = AbortSignal.any([signal, this.lifetime.signal].filter(Boolean));
    }
    if (this.lifecycleStopping && method === 'delegate' && !['query', 'stop'].includes(input?.operation)) this.lifecycleAdmission();
    if (method === 'modelCatalog') return this.modelCatalog ? this.modelCatalog() : this.ctx.sessionController.modelCatalog();
    if (method === 'resolveModel') return original.resolveRoleModel(this.ctx, input.model);
    if (method === 'probe') return this.trackExecution(() => original.runAsWorker(this.ctx.subprocess, input.argv, input.cwd, signal,
      workspaceGitEnvironment(this.workspaceRoots, decodeEnvironment(input.environment))));
    if (method === 'flush') return this.ctx.sessionPersistence.flush();
    if (method === 'inspect') {
      if (!this.journal?.session(input.sessionId) && !this.trusted.has(input.sessionId)) throw new Error('Session history does not belong to this organization');
      const binding = this.bindings.get(input.sessionId);
      return binding ? binding.agent.session.snapshotEvents() : (await this.ctx.sessionController.inspect(input.sessionId)).events;
    }
    if (this.managementOnly && method === 'stopBackground' && input.keepInbox === false && input.sessionId?.startsWith('worker-')) {
      const id = input.sessionId, owned = this.journal?.session(id) ?? this.trusted.get(id);
      const active = this.ctx.agents.get(id);
      if (!owned) {
        if (active || this.ctx.get('jobs')?.list(id).some(job => job.owner === id && ['running','stopping'].includes(job.status))) throw new Error('Cannot verify ownership of active Worker during cleanup');
        return;
      }
      if (owned.role !== 'worker' || owned.parent || !this.journal) throw new Error('Persisted Worker cleanup ownership is unavailable');
      if (active && active.status !== 'idle') await this.executor.cancel(id, false);
      await this.drainBackground(id, input.reason, false);
      if (active) {
        await active.whenIdle();
        if (active.status !== 'idle') throw new Error('Bound Worker has not confirmed stop');
      }
      return;
    }
    if (this.managementOnly) throw new Error('Management-only instance cannot start native Sessions or execute work');
    if (method === 'prepareTicketWorkspace') {
      this.capabilityAdmission(); signal.throwIfAborted();
      const entryOwner = capturePromptOwner(this);
      const { result, prompt } = await this.trackExecution(async () => {
        const result = await this.workspaceAllocator?.prepareTicketWorkspace(input, signal);
        if (!result?.managed || !result.workRef) return { result: result ?? { managed: false } };
        return { result, prompt: await promptWorkspace(this, input, result.workRef, signal, entryOwner, result) };
      });
      // Execution tracking also yields. Keep the final check synchronous
      // with returning the response, and keep the verifier local to the host.
      prompt?.verify?.();
      return prompt ? { ...result, ...prompt.workspace } : result;
    }
    if (method === 'releaseTicketWorkspace') {
      return this.trackExecution(() => this.workspaceAllocator?.releaseTicketWorkspace(input, signal) ?? { managed: false });
    }
    if (method === 'modelVerification') {
      this.lifecycleAdmission(); this.capabilityAdmission(); signal.throwIfAborted();
      if (!this.operationGate?.verifyModel) throw new Error('Model verification is unavailable');
      return this.operationGate.verifyModel(input, signal);
    }
    if (method === 'assertResearchDraftAccess') {
      this.capabilityAdmission(); signal.throwIfAborted();
      const binding = this.bindings.get(input.sessionId);
      if (!binding || binding.parent || binding.role !== 'worker' || !input.assignmentId || binding.assignmentId !== input.assignmentId ||
          !binding.nativeFileAccess?.() || ![...binding.toolInvocations?.values() ?? []].includes('research_propose_candidate'))
        throw new Error('Original research Worker no longer has active native file access');
      return;
    }
    if (method === 'delegate') {
      const handler = this.wire.peer.handlers['delegation.send'];
      if (!handler) throw new Error('Delegation manager is unavailable');
      return handler(input);
    }
    if (method === 'attach') {
      if (!Number.isSafeInteger(input.cursor) || input.cursor < 0 || input.cursor > this.journal.sequence()) throw new Error('Invalid native event cursor');
      this.cursor = input.cursor; this.attached = true; queueMicrotask(() => { void this.pump(); });
      for (const agent of this.ctx.agents.list()) await this.decoratePublished(agent);
      return { sessions: [...this.bindings.values()].filter(binding => !binding.parent).map(binding => ({ id: binding.id, status: binding.agent.status })) };
    }
    if (method === 'ensure') return this.ensure(input);
    if (method === 'reconcileDeliveries') {
      if (!this.gated(input.sessionId)) return true;
      if (!this.bindings.has(input.sessionId)) return false;
      await this.reconcileAdmissions(this.binding(input.sessionId));
      return true;
    }
    if (method === 'deliver') return this.stageDelivery(input);
    if (method === 'commitDelivery') return this.commitDelivery(input);
    if (method === 'revokeDelivery') return this.revokeDelivery(input);
    if (method === 'readSourceImage') return this.trackExecution(() => this.sourceImage(input, signal));
    if (method === 'runPrepare') return this.trackExecution(() => this.executor.runPrepare(input.command, input.cwd,
      workspaceGitEnvironment({ ...this.workspaceRoots, cwd: input.cwd }, decodeEnvironment(input.environment)), signal));
    if (method === 'verifyDirectory') return this.executor.verifyDirectory(input.directory, signal,
      workspaceGitEnvironment({ ...this.workspaceRoots, cwd: input.directory }, decodeEnvironment(input.environment)));
    if (method === 'stopBackground') {
      if (!this.journal.session(input.sessionId) && !this.trusted.has(input.sessionId)) return;
      return this.drainBackground(input.sessionId, input.reason, input.keepInbox);
    }
    if (method === 'holds' && !this.bindings.has(input.sessionId)) {
      // Recovery queries must not create, resume or wake a Router. An unread
      // claim still owns a request, and an invalid or racing read is unknown.
      const { sessionId, requestId } = input;
      const owner = this.journal.session(sessionId) ?? this.trusted.get(sessionId);
      if (owner?.role !== 'orchestrator' || owner.parent || !requestId || this.ctx.agents.get(sessionId))
        throw new Error('无法确认之前的分派请求。');
      const { meta, events } = await this.ctx.sessionController.inspect(sessionId);
      this.active();
      if (meta?.id !== sessionId || meta.parentSession || !samePath(owner.cwd, meta.cwd) ||
          this.bindings.has(sessionId) || this.ctx.agents.get(sessionId))
        throw new Error('分派会话已变化，请重新核对。');
      return original.routerInboxOwns(events, requestId);
    }
    const binding = this.binding(input.sessionId);
    if (method === 'holds') return this.delivery.holds(binding.agent, input.requestId);
    if (method === 'inspect') return this.executor.events(binding.id);
    if (method === 'cancel') return this.executor.cancel(binding.id, input.keepInbox);
    if (method === 'whenIdle') return this.executor.whenIdle(binding.id);
    if (method === 'removePending') return this.executor.removePending(binding.id, input.messageIds);
    if (method === 'stopSubagents') return this.executor.stopSubagents(binding.id, input.keepInbox);
    if (method === 'runningJobs') return this.executor.runningJobs(binding.id, new Set(input.except));
    if (method === 'collectJob') {
      const ended = await this.executor.collectJob(binding.id, input.job, signal);
      if (!ended || !binding.policy.ticketId) return ended;
      // A registry result alone cannot settle an interrupted shell. Only
      // suppress the generic job notice when the same journal owns the event.
      const tracked = this.journal.db.prepare(`SELECT 1 FROM shell_attempts_v1 WHERE session=?
        AND json_extract(value,'$.ticketId')=? AND json_extract(value,'$.job.id')=?
        AND (pending=1 OR json_extract(value,'$.job.settled.status')=?)`).get(binding.id, binding.policy.ticketId, input.job.id, ended.status);
      return tracked ? { ...ended, shellEvidence: true } : ended;
    }
    if (method === 'untilQuiet') return this.executor.untilQuiet(binding.id, signal, new Set(input.except));
    if (method === 'pendingShell') {
      if (binding.parent || binding.role !== 'worker' || !binding.policy.ticketId) throw new Error('Unknown Worker shell owner');
      return this.shell.pending(binding.policy.ticketId) || this.uncertainBackground(this.backgroundOwners(binding.id)).length > 0;
    }
    if (method === 'killJobs') return this.executor.killJobs(binding.id, input.reason, new Set(input.except));
    throw new Error('Unsupported native host operation');
  }
  backgroundOwners(sessionId) {
    // The persistent native ownership catalog includes descendants disposed by
    // drainChildren. Their shell jobs still require their exact owner's cleanup.
    return new Set([sessionId, ...this.journal.sessions().filter(row => row.parent === sessionId).map(row => row.id)]);
  }
  async drainBackground(sessionId, reason, keepInbox) {
    const ids = this.backgroundOwners(sessionId);
    const failures = [];
    try { await this.drainJobs(sessionId, ids, reason, keepInbox); } catch (error) { failures.push(error); }
    try { await this.processes?.drain(ids, !failures.length); } catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Native background cleanup has not completed');
  }
  async drainJobs(sessionId, ids, reason, keepInbox) {
    const agents = [...ids].map(id => this.ctx.agents.get(id)).filter(Boolean), failures = [];
    const registries = new Set([...this.backgroundServices.get('jobs'), this.ctx.get('jobs')].filter(Boolean));
    // A native child disposal also releases its jobs registry. If cancellation
    // fails there, DSH can drop an uncertain producer's row. Finish every owned
    // job first, before any parent is allowed to dispose a child, so retries
    // retain the original registration and cannot mistake absence for success.
    for (const registry of registries) {
      const executor = original.localExecutorNative({ agents: this.ctx.agents, get: name => name === 'jobs' ? registry : undefined });
      const kills = await Promise.allSettled([...ids].map(id => executor.killJobs(id, reason, new Set())));
      for (const result of kills) if (result.status === 'rejected') failures.push(result.reason);
      for (const id of ids) try {
        if (registry.list(id).some(job => job.owner === id && ['running', 'stopping'].includes(job.status))) {
          failures.push(new Error(`Native Session ${id} still owns running background jobs`));
        }
      } catch (error) { failures.push(error); }
    }
    if (this.uncertainBackground(ids).length) failures.push(new Error('Native background producer termination is unconfirmed after provider teardown'));
    if (failures.length) throw new AggregateError(failures, 'Native background cleanup has not completed');
    for (const agent of agents) if (agent.id !== sessionId) agent.cancel({ kind: 'user' }, { keepInbox });
    await Promise.all(agents.filter(agent => agent.id !== sessionId).map(agent => agent.whenIdle()));
    for (const registry of registries) for (const id of ids) if (registry.list(id).some(job => job.owner === id && ['running', 'stopping'].includes(job.status))) {
      failures.push(new Error(`Native Session ${id} still owns running background jobs`));
    }
    if (this.uncertainBackground(ids).length) failures.push(new Error('Native background producer termination is unconfirmed after provider teardown'));
    if ([...this.nativeInvocations.values()].some(invocation => ids.has(invocation.sessionId))) failures.push(new Error('Native tool execution has not settled'));
    if (failures.length) throw new AggregateError(failures, 'Native background cleanup has not completed');
    const results = await Promise.allSettled([...ids].map(id => this.executor.stopBackground(id, reason, keepInbox)));
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
    for (const [name, services] of this.backgroundServices) for (const service of services) if (service !== this.ctx.get(name)) {
      const previous = original.localExecutorNative({ agents: this.ctx.agents, get: requested => requested === name ? service : undefined });
      for (const id of ids) try { await previous.stopBackground(id, reason, keepInbox); } catch (error) { failures.push(error); }
    }
    for (const id of ids) {
      try {
        for (const registry of new Set([...registries, ...this.backgroundServices.get('jobs'), this.ctx.get('jobs')].filter(Boolean))) if (registry.list(id).some(job => job.owner === id && ['running', 'stopping'].includes(job.status))) {
          failures.push(new Error(`Native Session ${id} still owns running background jobs`));
        }
      } catch (error) { failures.push(error); }
    }
    for (const agent of agents) if (agent.id !== sessionId && agent.status !== 'idle') failures.push(new Error(`Native descendant ${agent.id} is still executing`));
    if ([...this.nativeInvocations.values()].some(invocation => ids.has(invocation.sessionId))) failures.push(new Error('Native tool execution has not settled'));
    if (this.uncertainBackground(ids).length) failures.push(new Error('Native background producer termination is unconfirmed after provider teardown'));
    if (failures.length) throw new AggregateError(failures, 'Native background cleanup has not completed');
  }
  async disposeBinding(binding, markStopped = true) {
    binding.pendingRequest?.permit.finish();
    if (this.bindings.get(binding.id) === binding) {
      this.clearRouterActivity(binding.id);
      this.bindings.delete(binding.id);
    }
    if (markStopped && !binding.handle && binding.agent && binding.scope && this.ctx.agents.get(binding.id) === binding.agent) {
      const denial = 'The owning organization runtime is stopped';
      const disposers = [binding.scope.tools.guard(() => denial), binding.scope.on('agent/request', () => { throw new Error(denial); }, { prepend: true })];
      nativeOwners.set(binding.agent, { host: this, release: () => disposers.forEach(dispose => dispose()) });
    }
    for (const dispose of [...binding.skills.splice(0), ...binding.fileDisposers.splice(0), ...binding.toolDisposers.splice(0), ...binding.disposers.splice(0).reverse()]) await dispose();
    binding.restriction?.();
    await binding.handle?.dispose();
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    // A timeout closes no ownership records. Retrying waits on the same real
    // shutdown; an actual cleanup failure may be retried from retained bindings.
    this.shutdownWork ??= this.shutdown().catch(error => { this.shutdownWork = undefined; throw error; });
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Native instance cleanup timed out; ownership is retained')), this.drainTimeoutMs); });
    this.closePromise = Promise.race([this.shutdownWork, deadline]).finally(() => clearTimeout(timer)).catch(error => { this.closePromise = undefined; throw error; });
    return this.closePromise;
  }
  // A retired reader no longer serves requests. Release its handles separately
  // from acknowledging persistence, which can still be retried by close().
  releaseManagementReader() {
    if (!this.managementOnly) return;
    this.wire.close();
    if (this.journal?.db.isOpen) this.journal.close();
  }
  async shutdown() {
    if (this.closed) return;
    this.closing = true; this.clearRouterActivity();
    this.lifetime.abort(new Error('Native instance stopped')); clearTimeout(this.retry);
    for (const binding of this.bindings.values()) if (!binding.parent) binding.agent.cancel({ kind: 'user' }, { keepInbox: true });
    await Promise.allSettled([...this.ensuring.values()]);
    await Promise.allSettled([...this.executionTasks]);
    this.cleanupBindings ??= new Map();
    for (const binding of this.bindings.values()) this.cleanupBindings.set(binding.id, binding);
    const owned = [...this.cleanupBindings.values()];
    const results = await Promise.allSettled(owned.map(async binding => {
      await this.drainBackground(binding.id, 'Organization runtime stopped', true); await binding.agent.whenIdle();
    }));
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    // Disposed descendants and expired bindings still have durable run IDs.
    if (!this.managementOnly) try { await this.processes.drain(undefined, !failures.length); } catch (error) { failures.push(error); }
    // The original stop bounds its waits and may return with a job still running.
    // Retain pre-drain child identities: disposal must not hide surviving work.
    for (const binding of new Set([...owned, ...this.bindings.values()])) {
      if (binding.agent.status !== 'idle') failures.push(new Error(`Native Session ${binding.id} is still executing`));
    }
    if (failures.length) throw new AggregateError(failures, 'Native instance execution cleanup has not completed');
    for (const binding of [...this.bindings.values()]) await this.disposeBinding(binding);
    await this.ctx.sessionPersistence.flush();
    if (this.managementOnly) {
      this.releaseManagementReader();
      this.closed = true;
      return;
    }
    for (const dispose of this.disposers.splice(0)) dispose();
    this.wire.close(); this.closed = true; await this.pumping; this.journal?.close();
  }
}
