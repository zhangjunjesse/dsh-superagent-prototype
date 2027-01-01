/** Read-only checks. Use normalized server-owned nodes, execution settings and
 * live registry/permit snapshots, never booleans supplied by a browser/model.
 * These checks do not grant permissions or replace the lifecycle commit guards. */
import { accessSync, closeSync, constants, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { loadVersionedSkills, WORKER_TOOL_NAMES } from '../../lib/process-runtime.js';
import { normalizeDefaultBranch } from '../projects-matters.mjs';
import { gitRun } from '../workspace-hub/bare-hub.mjs';
import { evaluateRepoPermission, resolveEffectiveOrgRepos } from '../workspace-hub/repo-registry.mjs';
import { WORKSPACE_MARKER } from './workspace-boundary.mjs';

const installedRoles = fileURLToPath(new URL('../../skills/sj-roles', import.meta.url));
const roleNames = { jarvis: '贾维斯', router: '任务分派', worker: '任务执行' };
const repoRoles = ['none', 'read-verify', 'branch-write', 'release-merge'];
const text = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
const names = values => Array.isArray(values) && values.every(text) && new Set(values).size === values.length;
const identity = node => node?.id ?? node?.instanceId;
const safeKey = value => text(value) && value.length <= 200 && !/[\\/:]/.test(value) && !/^\.{1,2}$/.test(value);
const fileStat = path => lstatSync(path, { throwIfNoEntry: false });
const direct = path => isAbsolute(path) && !relative(path, realpathSync.native(path));
const directory = path => direct(path) && fileStat(path)?.isDirectory();
function regular(path) {
  const info = fileStat(path);
  return info?.isFile() && info.nlink === 1 && direct(path);
}

function report(stage, signal) {
  const checks = [];
  function add(code, ok, message, details = {}) {
    signal?.throwIfAborted();
    checks.push({ code, ok: !!ok, ...details, ...(!ok && { message }) });
  }
  async function attempt(code, work, message, details) {
    signal?.throwIfAborted();
    let ok = false;
    try { ok = await work() === true; }
    catch { signal?.throwIfAborted(); } // Never disclose provider or local storage exceptions.
    add(code, ok, !ok && typeof message === 'function' ? message() : message, details);
    return ok;
  }
  function result() {
    const issues = checks.filter(check => !check.ok);
    const diagnostics = [...new Set(issues.map(issue => issue.message))];
    return { ok: issues.length === 0, stage, checks, issues, diagnostics, message: diagnostics.join(' ') };
  }
  return { add, attempt, result };
}

function validTree(nodes) {
  if (!Array.isArray(nodes) || !nodes.length || !names(nodes.map(node => node?.id))) return false;
  const all = new Map(nodes.map(node => [node.id, node]));
  if (all.get('root')?.parent !== null) return false;
  const visited = new Set(['root']);
  for (const node of nodes) {
    if (node.kind !== undefined && node.kind !== (node.id === 'root' ? 'root' : 'instance')) return false;
    if (node.children !== undefined && (!names(node.children) ||
        node.children.some(id => all.get(id)?.parent !== node.id))) return false;
    const path = new Set();
    let current = node;
    while (!visited.has(current.id)) {
      if (path.has(current.id)) return false;
      path.add(current.id);
      const parent = all.get(current.parent);
      if (!parent || parent.children !== undefined && (!names(parent.children) || !parent.children.includes(current.id))) return false;
      current = parent;
    }
    for (const id of path) visited.add(id);
  }
  return true;
}

function refs(node, execution = node.execution) {
  return { jarvis: node.model,
    router: execution && Object.hasOwn(execution, 'evalModel') ? execution.evalModel : node.roleModels?.router,
    worker: execution && Object.hasOwn(execution, 'workerModel') ? execution.workerModel : node.roleModels?.worker };
}

function inCatalog(catalog, ref) {
  if (!text(ref?.provider) || !text(ref?.model) || Object.keys(ref).some(k => !['model','provider','reasoningEffort'].includes(k))) return false;
  const groups = catalog.groups.filter(group => group.id === ref.provider);
  if (groups.length !== 1 || groups[0].available === false || !Array.isArray(groups[0].models)) return false;
  if (catalog.failures?.some(f => (f.provider ?? f.id) === ref.provider)) return false;
  const found = groups[0].models.filter(model => model.id === ref.model);
  if (found.length !== 1 || found[0].available === false || found[0].disabled === true) return false;
  return ref.reasoningEffort === undefined || found[0].reasoning?.efforts?.some(e => e.id === ref.reasoningEffort);
}

// One catalog snapshot for the whole save. The existing resolver is an
// additional check; it can accept provider-specific arbitrary model names.
async function checkModels(output, options, selections, startup) {
  if (!selections.length) return;
  const { signal, modelCatalog, validateModel, probeModel } = options;
  let catalog;
  try { catalog = typeof modelCatalog === 'function' ? await modelCatalog({ signal }) : modelCatalog; }
  catch { signal?.throwIfAborted(); }
  const available = Array.isArray(catalog?.groups) && catalog.available !== false;
  output.add('model-catalog', available, '暂时读不到模型列表。请检查模型服务连接，刷新后重试。');
  if (!available) return;
  const resolved = new Map();
  for (const { role, ref, orgId } of selections) {
    const name = roleNames[role], info = { role, orgId };
    const key = JSON.stringify(ref);
    const model = text(ref?.model) && /^[a-z0-9_.:/-]{1,120}$/i.test(ref.model) ? '“' + ref.model + '”' : '';
    const valid = await output.attempt('model-reference', async () => {
      if (!inCatalog(catalog, ref)) return false;
      if (!validateModel) return true;
      if (!resolved.has(key)) resolved.set(key, Promise.resolve().then(() => validateModel(structuredClone(ref), signal)));
      const result = await resolved.get(key);
      return result !== false && result?.ok !== false;
    }, name + '所选的模型' + model + '或思考级别已不可用，请重新选择。', info);
    if (startup && valid) {
      // The host supplies an authorized reachability probe, separate from
      // resolving the saved reference. A missing probe cannot prove readiness.
      await output.attempt('model-reachable', async () => {
        const result = await probeModel(structuredClone(ref), { role, orgId, signal });
        return result === true || result?.ok === true && result.reachable !== false;
      }, name + '暂时连不上所选模型，请检查服务地址和账号后重试。', info);
    }
  }
}

async function workerReady(node, options) {
  const configured = node.workerTools;
  const required = typeof options.requiredWorkerTools === 'function'
    ? await options.requiredWorkerTools(node) : options.requiredWorkerTools ?? [];
  const requirements = [required, node.requiredWorkerTools ?? [], node.requiredTools ?? []];
  if (!names(configured) || !configured.length ||
      !requirements.every(tools => names(tools) && tools.every(tool => configured.includes(tool))) ||
      !configured.every(tool => WORKER_TOOL_NAMES.includes(tool))) return false;
  if (options.capabilityCatalog) {
    const catalog = await options.capabilityCatalog(node.execution?.directory ?? node.workspace, node.workspace);
    return configured.every(tool => catalog.tools.some(item => item.name === tool && item.available === true));
  }
  return true;
}

function policyList(node) {
  if (node.policies !== undefined) return node.policies;
  if (node.repoPolicy !== undefined) return [node.repoPolicy];
  if (node.repoAccessRole === undefined) return [];
  const { projectId, repoAccessRole, protectedBranches, boundRepoIds, draftOnly, allowPush,
    allowedActions, headBranch, taskBranch, boundPrBranch, baseBranch } = node;
  return [{ projectId, repoAccessRole, protectedBranches, boundRepoIds, draftOnly, allowPush,
    allowedActions, headBranch, taskBranch, boundPrBranch, baseBranch }];
}

function relevantPolicies(node, registry) {
  const proposed = policyList(node);
  if (!registry || proposed.length || node.policies !== undefined) return proposed;
  // SystemControl persists organization identity separately from the registry.
  // Validate existing bindings on a move, but never walk unrelated projects.
  if (node.projectId) return [registry.getOrgRepoPolicy(node.id, node.projectId)].filter(Boolean);
  if (!registry.db) return [];
  return registry.db.prepare('SELECT projectId FROM org_repo_policies WHERE orgId=?').all(node.id)
    .map(row => registry.getOrgRepoPolicy(node.id, row.projectId));
}

// Run proposed rules through the same project and ancestry intersection as
// dispatch. Never commit a trial rule to the registry or infer a write grant.
function validPolicy(policy, node, options) {
  const { projectId, repoAccessRole, boundRepoIds, protectedBranches } = policy;
  if (!text(projectId) || policy.orgId != null && policy.orgId !== node.id || !repoRoles.includes(repoAccessRole) ||
      policy.role !== undefined && policy.role !== repoAccessRole ||
      boundRepoIds != null && !names(boundRepoIds) ||
      protectedBranches != null && !names(protectedBranches)) return false;
  const registry = options.repoRegistry;
  const repositories = registry ? registry.listProjectRepositories(projectId)
    : (options.repositories ?? options.nodes.flatMap(n => n.repositories ?? [])).filter(r => r.projectId === projectId);
  const wanted = boundRepoIds ?? repositories.map(r => r.repoId);
  if (wanted.some(id => !repositories.some(repo => repo.repoId === id && repo.projectId === projectId))) return false;
  const byId = new Map(options.nodes.map(n => [n.id, n]));
  const ancestors = [];
  for (let current = node; current; current = byId.get(current.parent)) ancestors.push(current);
  const tree = ancestors.map(n => {
    const explicit = policyList(n).filter(p => p.projectId === projectId);
    const inherited = explicit.length ? explicit : registry?.getOrgRepoPolicy(n.id, projectId);
    return { id: n.id, parent: n.parent, projectId: n.projectId, policies: n === node ? [policy]
      : !inherited ? [] : Array.isArray(inherited) ? inherited : [inherited], repositories };
  });
  if (repoAccessRole === 'none' || !wanted.length) {
    // Disabled scope may intentionally have no repos; still validate constraints.
    return !['allowPush','draftOnly'].some(k => policy[k] !== undefined && typeof policy[k] !== 'boolean') &&
      (policy.allowedActions === undefined || names(policy.allowedActions)) &&
      ['headBranch','taskBranch','boundPrBranch','baseBranch'].every(k =>
        policy[k] === undefined || text(policy[k]) && !!normalizeDefaultBranch(policy[k])) &&
      (repoAccessRole === 'none' || Array.isArray(boundRepoIds));
  }
  const effective = resolveEffectiveOrgRepos(node.id, tree);
  // An inherited (null) list means every repository still allowed by the
  // parent, not an explicit claim to the entire project.
  if (boundRepoIds == null) return effective.length > 0 && effective.every(repo => repo.repoAccessRole === repoAccessRole);
  return wanted.every(id => effective.some(repo => repo.repoId === id && repo.repoAccessRole === repoAccessRole));
}

async function skillsReady(node, options) {
  const { roleSkillsDir = installedRoles, roleSkills = [], capabilityCatalog } = options;
  const { workspace, workerSkills = [] } = node;
  if (!directory(roleSkillsDir) || !Array.isArray(workerSkills) || !Array.isArray(roleSkills)) return false;
  // The manager's list can contain only sj-* names. Keep the original paths and custom selections too.
  const roles = new Set(roleSkills);
  if (node.roleSkill !== undefined) roles.add(node.roleSkill);
  const selected = new Set([...roles, ...workerSkills]);
  if (!selected.size) return readdirSync(roleSkillsDir, { withFileTypes: true })
    .some(entry => entry.isDirectory() && entry.name.startsWith('sj-'));
  const skillDirectory = options.execution?.directory ?? node.execution?.directory;
  // A source checkout can still be using the previous compiled runtime until its next build.
  const resolve = loadVersionedSkills.resolveSkillFiles ?? (await import('../../src/app/skill-files.ts')).resolveSkillFiles;
  const { missing } = resolve(selected, { roleSkillsDir, workspace, skillDirectory });
  let catalog;
  for (const value of missing) {
    // Non-role worker skills may also come from the host's complete, trusted catalog.
    if (roles.has(value) || value.startsWith('sj-') || !safeKey(value) || !capabilityCatalog) return false;
    catalog ??= await capabilityCatalog(skillDirectory ?? workspace, workspace);
    if (!catalog?.complete || !catalog.skills.some(item => item.name === value && item.available !== false)) return false;
  }
  return true;
}

function checkRoleSkills(output, node, options) {
  return output.attempt('role-skills', () => skillsReady(node, options),
    '找不到这个部门的岗位技能，或技能文件有问题。请检查技能名称、文件和引用的资料。', { orgId: identity(node) });
}

// WAL mode must be recorded in the file header. SQLite reports "delete" for
// immutable connections even when the file is a checkpointed WAL database.
function headerOf(path, bytes) {
  const block = Buffer.alloc(bytes), fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (readSync(fd, block, 0, bytes, 0) !== bytes) throw Error('Incomplete database header');
    return block;
  } finally { closeSync(fd); }
}

function sqliteReady(path, kind) {
  if (!regular(path) || fileStat(path + '-journal')) return false;
  const wal = fileStat(path + '-wal'), shm = fileStat(path + '-shm');
  if (Boolean(wal) !== Boolean(shm) || wal && (!regular(path + '-wal') || !regular(path + '-shm'))) return false;
  const header = headerOf(path, 20);
  if (header[18] !== 2 || header[19] !== 2) return false;
  if (wal?.size) {
    // SQLite may ignore unreadable WAL bytes and silently show an older
    // checkpoint. Reject an unrecognizable or partial frame before opening.
    const log = headerOf(path + '-wal', 32), pageSize = header.readUInt16BE(16);
    const size = pageSize === 1 ? 65536 : pageSize;
    if (![0x377f0682, 0x377f0683].includes(log.readUInt32BE(0)) || log.readUInt32BE(4) !== 3007000 ||
        log.readUInt32BE(8) !== size || (wal.size - 32) % (24 + size) !== 0) return false;
  }
  const db = new DatabaseSync(pathToFileURL(path).href + (wal ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN');
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
        wal && db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') return false;
    if (kind === 'hub') {
      db.prepare('SELECT slotPath,leaseId,status,fence,projectKey FROM slot_leases LIMIT 0').all();
      db.prepare('SELECT workRef,revName,kind FROM revisions LIMIT 0').all();
      db.prepare('SELECT projectKey,wipRef FROM slot_checkpoints LIMIT 0').all();
      db.prepare('SELECT id FROM trash_queue LIMIT 0').all();
    } else {
      if (db.prepare("SELECT value FROM kv WHERE key='schema'").get()?.value !== '12') return false;
      db.prepare('SELECT id,value,open,active FROM ticket LIMIT 0').all();
      db.prepare('SELECT kind,key,generation FROM effect LIMIT 0').all();
      db.prepare('SELECT id,value FROM disposition LIMIT 0').all();
    }
    return true;
  } finally { db.close(); }
}

async function bareReady(dataRoot, key, repo, signal) {
  if (!safeKey(key)) return false;
  const path = join(dataRoot, 'repos', key + '.git');
  if (repo.bareHubPath && relative(path, repo.bareHubPath) ||
      !directory(path) || !regular(join(path, 'HEAD')) || !directory(join(path, 'objects')) ||
      fileStat(join(path, 'objects/info/alternates'))) return false;
  const run = args => gitRun(path, ['--git-dir=.', ...args], { signal, timeoutMs: 5000 });
  if ((await run(['rev-parse','--is-bare-repository'])).trim() !== 'true') return false;
  if (repo.commitSha !== undefined) {
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(repo.commitSha)) return false;
    await run(['cat-file', '-e', repo.commitSha + '^{commit}']);
  }
  return true;
}

function poolReady(pool, store, key) {
  if (!safeKey(key) || !pool || !store || pool.store !== store || typeof pool.acquireSlot !== 'function' ||
      !Number.isSafeInteger(pool.maxSlots) || pool.maxSlots < 1 || !(pool.leaseMs > 0)) return false;
  const root = join(store.dataRoot, 'pool'), dir = join(root, key);
  if (!directory(root) || fileStat(dir) && !directory(dir)) return false;
  accessSync(fileStat(dir) ? dir : root, constants.R_OK | constants.W_OK | constants.X_OK);
  const location = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (location !== join(store.dataRoot, 'hub.sqlite')) return false;
  const slots = store.db.prepare('SELECT * FROM slot_leases WHERE projectKey=?').all(key);
  return slots.every(slot => {
    if (!['leased','available'].includes(slot.status) || (slot.status === 'leased') !== !!slot.leaseId ||
        !Number.isSafeInteger(slot.slotIndex) || slot.slotIndex < 0 ||
        slot.slotPath !== join(dir, 'slot-' + slot.slotIndex)) return false;
    if (slot.removing) return false;
    if (!slot.directoryId) return slot.status === 'leased' && !fileStat(slot.slotPath);
    if (!directory(slot.slotPath)) return false;
    const info = lstatSync(slot.slotPath, { bigint: true });
    if ([info.dev, info.ino, info.birthtimeNs].join(':') !== slot.directoryId) return false;
    // The no-options form only verifies the registered Git link, without
    // initializing a worktree, updating a baseline or requesting recovery.
    if (slot.leaseId) store.verifySlot(slot.leaseId);
    return true;
  });
}

/** Optional dependencies are host functions (modelCatalog, validateModel,
 * probeModel, requiredWorkerTools, capabilityCatalog) and the live repoRegistry,
 * workspaceHub and warmSlotPool. Pass only the repositories needed by this job. */
export class HealthInspector {
  constructor(options = {}) { this.options = options; }

  async checkSave(input = {}) {
    const options = { ...this.options, ...input };
    const { nodes, previousNodes, signal } = options;
    const output = report('save', signal);
    const tree = validTree(nodes);
    output.add('topology', tree, '请保留一个集团，检查每个部门的直属上级，避免重复、遗漏或互为上级。');
    if (!tree) return output.result();
    const selections = [], changedPolicies = new Set();
    const byId = new Map(nodes.map(node => [node.id, node]));
    const previousById = new Map(previousNodes?.map(n => [n.id, n]));
    for (const node of nodes) {
      const previous = previousById.get(node.id);
      if (!previous || !isDeepStrictEqual(policyList(previous), policyList(node)) ||
          previous.parent !== node.parent || previous.projectId !== node.projectId ||
          !isDeepStrictEqual(node.workerTools, previous.workerTools)) changedPolicies.add(node.id);
    }
    for (const node of nodes) {
      const previous = previousById.get(node.id);
      const current = refs(node), prior = previous && refs(previous);
      for (const [role, ref] of Object.entries(current)) {
        if (!prior || !isDeepStrictEqual(prior[role], ref)) selections.push({ role, ref, orgId: node.id });
      }
      if (!previous || ['workerTools','requiredWorkerTools','requiredTools','roleSkill','workspace'].some(k => !isDeepStrictEqual(previous[k], node[k]))) {
        await output.attempt('worker-tools', () => workerReady(node, options),
          '请为这个部门选择能完成职责的执行工具，并检查这些工具是否可用。', { orgId: node.id });
      }
      if (!previous || ['roleSkill','workerSkills','workspace'].some(k => !isDeepStrictEqual(previous[k], node[k])) ||
          previous.execution?.directory !== node.execution?.directory)
        await checkRoleSkills(output, node, options);
      let ancestor = node;
      while (ancestor && !changedPolicies.has(ancestor.id)) ancestor = byId.get(ancestor.parent);
      if (ancestor) {
        await output.attempt('repo-policy', () => {
          const policies = relevantPolicies(node, options.repoRegistry);
          return Array.isArray(policies) && new Set(policies.map(p => p.projectId)).size === policies.length &&
            policies.every(policy => validPolicy(policy, node, options));
        }, '仓库范围或操作权限与项目、上级设置不一致，请核对仓库和分支。', { orgId: node.id });
      }
    }
    await checkModels(output, options, selections, false);
    return output.result();
  }

  async checkStartup(input = {}) {
    const options = { ...this.options, ...input };
    const { node, signal, warmSlotPool, workspaceHub = warmSlotPool?.store } = options;
    const output = report('startup', signal);
    const orgId = identity(node);
    if (!orgId) {
      output.add('organization', false, '找不到要启动的部门，请刷新组织列表。');
      return output.result();
    }
    const { workspace, stateDir } = node;
    await output.attempt('workspace', () => directory(workspace) && regular(join(workspace, WORKSPACE_MARKER)),
      '找不到这个部门的工作目录标记，或目录指向了别处。请检查工作目录后重试。', { orgId });
    await output.attempt('sqlite', () => directory(stateDir) && sqliteReady(join(stateDir, 'orchestrator.sqlite'), 'core'),
      '部门记录不完整或仍需恢复。请先检查数据库和备份，再重新启动。', { orgId });
    await checkRoleSkills(output, node, options);
    const repos = options.repositories ?? [];
    if (!Array.isArray(repos)) output.add('repositories', false, '请核对这个部门要用的仓库。', { orgId });
    else if (repos.length) {
      const root = workspaceHub?.dataRoot;
      await output.attempt('hub-sqlite', () => directory(root) && sqliteReady(join(root, 'hub.sqlite'), 'hub'),
        '工作目录记录不完整，请先检查项目数据和备份。', { orgId });
      for (const repo of repos) {
        const key = repo?.repoKey ?? repo?.repoId ?? repo?.projectKey;
        const details = { orgId, repoId: key };
        await output.attempt('bare-hub', () => bareReady(root, key, repo, signal),
          '找不到这个项目的仓库或指定提交，请核对仓库并重新同步。', details);
        await output.attempt('warm-slot-pool', () => poolReady(warmSlotPool, workspaceHub, key),
          '这个项目的工作目录暂时不可用，请检查目录权限和待恢复的文件。', details);
      }
    }
    const selections = Object.entries(refs(node, options.execution)).map(([role, ref]) => ({ orgId, role, ref }));
    await checkModels(output, options, selections, true);
    return output.result();
  }

  async checkDispatch(input = {}) {
    const options = { ...this.options, ...input };
    const { source, target, request, signal, repoRegistry, nodes } = options;
    const output = report('dispatch', signal), parent = source?.config, child = target?.config;
    const orgId = identity(child), parentId = identity(parent);
    const grant = parent?.delegationTargets?.find(t => t.instanceId === orgId);
    output.add('target-ready', !!orgId && target.phase === 'running' && !!target.peer && !target.peer.closed &&
      !target.cleanupPending && !target.explicitlyStopped && !target.executionHeld && !target.error &&
      (!target.startup || target.startup.state === 'ready' && target.startup.generation === target.generation),
    '接手的部门还没准备好，请查看启动状态，等它可以工作后再试。', { orgId });
    output.add('direct-child', !!parentId && parentId !== orgId && orgId === request?.targetInstanceId &&
      request?.path?.at(-1) === parentId && !!grant && child?.allowedParents?.includes(parentId),
    '部门的上下级关系已变化，请刷新后重新选择直属部门。', { orgId });
    await output.attempt('capabilities', () => names(request.tools) && request.tools.length > 0 &&
      request.tools.every(tool => WORKER_TOOL_NAMES.includes(tool) && parent.workerTools.includes(tool) &&
        child.workerTools.includes(tool) && grant.tools.includes(tool)),
    '双方没有共同获准使用的全部工具，请核对任务所需工具和两个部门的设置。', { orgId });
    // Requests are built by the host for the bound work, not taken from the model.
    // Re-resolve the live org policy independently of the task and birth grants.
    const repos = options.repoRequests ?? [];
    if (!Array.isArray(repos) || options.requiresRepository && !repos.length)
      output.add('repo-grant', false, '这项任务缺少仓库授权，请核对项目和任务范围。', { orgId });
    else for (const scope of repos) {
      let problem = '仓库授权已变化或不适用于这项任务，请核对仓库、分支和允许的操作。';
      await output.attempt('repo-grant', () => {
        if (!text(scope.repoId) || !text(scope.projectId) || !text(scope.workRef) ||
            scope.orgId !== orgId || options.workRef && options.workRef !== scope.workRef) return false;
        const policy = repoRegistry.resolveEffectiveOrgRepos(orgId, nodes).find(repo => repo.repoId === scope.repoId &&
          repo.projectId === scope.projectId && repo.orgId === orgId);
        if (!policy) {
          problem = '这个仓库未授权给该部门，请检查项目和部门的仓库权限。';
          return false;
        }
        if (!request.tools.includes('read')) return false;
        const profile = policy.credentialId && repoRegistry.getCredentialProfile(policy.credentialId);
        if ((policy.credentialId || scope.required) && !profile?.verifiedPull) {
          problem = '这个仓库缺少已验证的访问凭据，请检查连接账号并重新验证读取权限。';
          return false;
        }
        const chain = [policy.parentChainGrant];
        // Match the workspace allocator: an organization role cannot give a
        // read-only delegation or a read-only account remote write access.
        if (!request.tools.some(name => name === 'edit' || name === 'write') || profile && !profile.verifiedPush ||
            scope.writePolicy === 'readonly-link' || ['read-only','read'].includes(scope.accessMode) ||
            ['none','read-verify'].includes(scope.defaultRole)) chain.push('read-verify');
        if (scope.parentChainGrant !== undefined) chain.push(...[scope.parentChainGrant].flat());
        if (scope.orgRepoPolicy !== undefined) {
          if (scope.orgRepoPolicy.orgId !== undefined && scope.orgRepoPolicy.orgId !== orgId) return false;
          chain.push(scope.orgRepoPolicy);
        }
        const permit = Object.hasOwn(scope, 'activeOperationPermit') ? scope.activeOperationPermit : options.revisions;
        const current = Object.hasOwn(scope, 'current') ? scope.current : options.revisions;
        return evaluateRepoPermission({ ...scope, current, activeOperationPermit: permit,
          orgRepoPolicy: policy, parentChainGrant: chain }).allowed;
      }, () => problem, { orgId, repoId: scope?.repoId });
    }
    return output.result();
  }

  inspectSaveHealth(input) { return this.checkSave(input); }
  inspectStartupHealth(input) { return this.checkStartup(input); }
  inspectDispatchHealth(input) { return this.checkDispatch(input); }
}

export const inspectSaveHealth = (input, options) => new HealthInspector(options).checkSave(input);
export const inspectStartupHealth = (input, options) => new HealthInspector(options).checkStartup(input);
export const inspectDispatchHealth = (input, options) => new HealthInspector(options).checkDispatch(input);
export { inspectSaveHealth as checkSave, inspectStartupHealth as checkStartup, inspectDispatchHealth as checkDispatch };
